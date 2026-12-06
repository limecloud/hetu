import { check } from './config.mjs';
import { first, run, seal, sha } from './storage.mjs';
import { githubCurrentCommentRoute, githubDeliveryAuthorized } from './github-comment-routing.mjs';
import { githubReply } from './github-replies.mjs';

// The peer advertises up to 20 Bots in the hello and up to 100 further pages of 20 each.
const maxCandidates = 2020;
const pageBudget = 32_000;
const encoder = new TextEncoder();
const promptHeader = '请原发言人在此讨论中发表一条评论，选择处理这条请求的河图 Bot。\n\n';
const selectionFields = 'origin.*,selection.options,selection.original_body_sha256,selection.prompt_attempt_id,review.root_comment_id';
const pendingSelection = ' FROM github_comment_bot_selections selection ' +
  'JOIN github_comment_deliveries origin ON origin.id=selection.delivery_id ' +
  'LEFT JOIN github_comment_review_threads review ON review.delivery_id=origin.id ' +
  'WHERE selection.message_box IS NOT NULL AND selection.expires_at>unixepoch() AND origin.owner IS NULL';

// Project each frozen option onto the same authorization contract used for a delivered comment.
const candidatesStillAuthorized = 'NOT EXISTS (SELECT 1 FROM (SELECT origin.app_id,origin.client_id,origin.installation_id,' +
  "origin.sender_id,json_extract(option.value,'$.owner') AS owner,json_extract(option.value,'$.bot_id') AS bot_id," +
  "json_extract(option.value,'$.host_key') AS host_key,json_extract(option.value,'$.revision') AS policy_revision," +
  "json_extract(option.value,'$.link_revision') AS link_revision,json_extract(option.value,'$.member_revision') AS member_revision," +
  "json_extract(option.value,'$.handle') AS handle FROM json_each(selection.options) option " +
  "WHERE COALESCE(json_extract(option.value,'$.page'),0)=?) delivery WHERE NOT (" +
  githubDeliveryAuthorized + ' AND (SELECT alias.handle FROM github_bot_handles alias WHERE alias.owner=delivery.owner ' +
  'AND alias.app_id=delivery.app_id AND alias.client_id=delivery.client_id AND alias.bot_id=delivery.bot_id) IS delivery.handle))';

export function githubSelectionOptions(candidates) {
  const labels = new Map();
  if (candidates.length < 2 || candidates.length > maxCandidates) return null;
  for (const option of candidates) {
    if (option.handle) labels.set(option.handle,(labels.get(option.handle) ?? 0)+1);
  }
  return candidates.map(option=>{
    const label = !option.handle ? option.public_handle
      : labels.get(option.handle)===1 ? option.handle : option.handle+'（'+option.public_handle+'）';
    return {...option,label};
  }).sort((a,b)=>a.label.localeCompare(b.label)||a.public_handle.localeCompare(b.public_handle));
}

export function githubSelectionCommand(text) {
  return /^choose[ \t]+([1-9][0-9]{0,19})[ \t]+([1-9][0-9]{0,19})$/i.exec(text);
}

function optionLine(slug, commentId, option, index) {
  return `- ${option.label ?? option.handle}：\`@${slug} choose ${commentId} ${index+1}\``;
}

function pageAttempt(attempt, page) {
  return page === 0 ? attempt : sha(JSON.stringify([attempt,page]));
}

export function readGitHubSelection(db, id) {
  return first(db,'SELECT '+selectionFields+pendingSelection+' AND origin.id=?',id);
}

export function expireGitHubSelections(db) {
  return db.prepare('UPDATE github_comment_bot_selections SET message_box=NULL ' +
    'WHERE message_box IS NOT NULL AND expires_at<=unixepoch()');
}

export async function prepareGitHubSelection(env, client, id, eventDeliveryId, comment, root, prompt, options, expires) {
  const db = env.HETU_CLOUD_DB;
  const attempt = await sha(JSON.stringify(['github-bot-selection',id]));
  const box = await seal(prompt,env.HETU_CLOUD_ENCRYPTION_KEY);
  const bodyHash = await sha(comment.body);
  const headerSize = encoder.encode(promptHeader).length;
  let page = 0, pageSize = headerSize;
  const paged = options.map((option,index)=>{
    const lineSize = encoder.encode(optionLine(client.slug,comment.commentId,option,index)).length+1;
    if (pageSize+lineSize>pageBudget) {
      page++;
      pageSize = headerSize;
    }
    pageSize += lineSize;
    return {...option,page};
  });
  const statements = [db.prepare('INSERT INTO github_comment_bot_selections ' +
    '(delivery_id,prompt_attempt_id,options,message_box,original_body_sha256,expires_at) ' +
    'SELECT id,?,?,?,?,? FROM github_comment_deliveries WHERE id=? AND delivery_id=? AND owner IS NULL AND expires_at>unixepoch() ' +
    'ON CONFLICT(delivery_id) DO NOTHING')
    .bind(attempt,JSON.stringify(paged),box,bodyHash,expires,id,eventDeliveryId)];
  if (root) statements.push(db.prepare('INSERT INTO github_comment_review_threads (delivery_id,root_comment_id) ' +
    'SELECT delivery_id,? FROM github_comment_bot_selections WHERE delivery_id=? AND prompt_attempt_id=? ' +
    'ON CONFLICT(delivery_id) DO NOTHING').bind(root,id,attempt));
  return statements;
}

export async function offerGitHubSelection(env, client, row) {
  const db = env.HETU_CLOUD_DB;
  const pages = new Map();
  JSON.parse(row.options).forEach((option,index)=>{
    const page = option.page ?? 0;
    if (!pages.has(page)) pages.set(page,[]);
    pages.get(page).push(optionLine(client.slug,row.comment_id,option,index));
  });
  let refused = 0;
  for (const [page,lines] of pages) {
    const live = {sql:'SELECT 1'+pendingSelection+' AND origin.id=? AND '+candidatesStillAuthorized,args:[row.id,page]};
    const attempt = await pageAttempt(row.prompt_attempt_id,page);
    try {
      const response = await githubReply(env,client,row,live,'reply',promptHeader+lines.join('\n'),attempt);
      if (response.headers.has('retry-after')) return;
      if ((await response.json()).state==='refused') refused++;
    } catch (error) {
      // An unavailable page can coexist with valid pages. Provider failures stop this pass.
      if (error?.code!=='github_delivery_unavailable') return;
    }
  }
  if (refused===pages.size) {
    await run(db,'UPDATE github_comment_bot_selections SET message_box=NULL WHERE delivery_id=?',row.id);
  }
}

export async function acceptGitHubSelection(env, client, row, comment, selection, choice, expires) {
  const db = env.HETU_CLOUD_DB;
  const target = JSON.parse(row.options)[Number(selection)-1];
  if (!target) return;

  const attempt = await pageAttempt(row.prompt_attempt_id,target.page ?? 0);
  const state = await githubReply(env,client,row,{
    sql:'SELECT 1'+pendingSelection+' AND origin.id=?',args:[row.id],
  },'reply-status',undefined,attempt);
  const receipt = (await state.json()).state;
  check(receipt!=='unknown' && !state.headers.has('retry-after'),'github_event_retry',503);
  if (receipt!=='posted') return;
  const current = githubCurrentCommentRoute(client,comment,{target,preferred:false,handle:target.handle});
  await db.batch([
    choice.statement,
    db.prepare('UPDATE github_comment_deliveries SET owner=?,bot_id=?,host_key=?,policy_revision=?,link_revision=?,member_revision=?,' +
      'message_box=(SELECT message_box FROM github_comment_bot_selections WHERE delivery_id=?),expires_at=? ' +
      'WHERE id=? AND owner IS NULL AND EXISTS (SELECT 1 FROM github_comment_deliveries WHERE id=? AND delivery_id=?) ' +
      'AND EXISTS (SELECT 1 FROM github_comment_bot_selections selection ' +
      'JOIN github_comment_replies prompt ON prompt.delivery_id=? ' +
      "WHERE selection.delivery_id=? AND selection.message_box IS NOT NULL AND selection.expires_at>unixepoch() " +
      "AND prompt.state='posted' AND prompt.attempted_at<=?) " +
      'AND EXISTS ('+current.sql+')')
      .bind(target.owner,target.bot_id,target.host_key,target.revision,target.link_revision,target.member_revision,row.id,
        expires,row.id,choice.id,choice.eventDeliveryId,attempt,row.id,comment.created,...current.args),
    db.prepare('UPDATE github_comment_bot_selections SET message_box=NULL,selected_comment_id=? ' +
      'WHERE delivery_id=? AND message_box IS NOT NULL AND EXISTS ' +
      '(SELECT 1 FROM github_comment_deliveries WHERE id=? AND owner=? AND bot_id=? AND message_box IS NOT NULL)')
      .bind(comment.commentId,row.id,row.id,target.owner,target.bot_id)
  ]);
  return true;
}
