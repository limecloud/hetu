import { bytesBody, check, json, ServiceError } from './config.mjs';
import { first, seal, sha } from './storage.mjs';
import { githubCredentials } from './github-connection.mjs';
import { githubAppRequest, githubReviewRoot, repositoryInstallationToken } from './github-app.mjs';
import { chooseGitHubCommentRoute, githubCurrentCommentRoute, githubRouteCandidates } from './github-comment-routing.mjs';
import { acceptGitHubSelection, expireGitHubSelections, githubSelectionCommand, githubSelectionOptions,
  offerGitHubSelection, prepareGitHubSelection, readGitHubSelection } from './github-selection.mjs';

const encoder = new TextEncoder();
const deliveryWindow = 300;
const deliveryId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const repositoryName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const commentEvents = new Set(['issue_comment','pull_request_review_comment']);

async function verifiedEvent(request, secret) {
  check(typeof secret === 'string' && secret.length > 0,'github_events_unconfigured',503);
  const signature = request.headers.get('x-hub-signature-256');
  const delivery = request.headers.get('x-github-delivery');
  check(/^sha256=[a-f0-9]{64}$/.test(signature ?? '') && deliveryId.test(delivery ?? ''),'invalid_github_signature',401);
  check(request.headers.get('content-type')?.split(';')[0] === 'application/json','invalid_content_type',415);
  const raw = await bytesBody(request,262144);
  const key = await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  const hash = Uint8Array.from(signature.slice(7).match(/../g),pair=>Number.parseInt(pair,16));
  check(await crypto.subtle.verify('HMAC',key,hash,raw),'invalid_github_signature',401);
  try {
    return {event:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)),
      eventType:request.headers.get('x-github-event'),delivery:delivery.toLowerCase()};
  } catch { throw new ServiceError('invalid_json'); }
}

function readComment(event, eventType, slug) {
  if (event?.action !== 'created' || event.sender?.type !== 'User' || event.comment?.user?.type !== 'User') return null;
  const review = eventType === 'pull_request_review_comment';
  const issue = review ? event.pull_request : event.issue;
  const installation = event.installation?.id, repository = event.repository?.id;
  const {body,created_at:date,id:commentId,in_reply_to_id:parent} = event.comment;
  const sender = event.sender.id;
  const repoName = event.repository?.full_name;
  check([installation,repository,issue?.number,commentId,sender].every(id=>Number.isSafeInteger(id)&&id>0) &&
    event.comment.user.id === sender && repositoryName.test(repoName ?? '') && typeof body === 'string' &&
    (!review || parent == null || Number.isSafeInteger(parent) && parent > 0 && parent !== commentId) &&
    encoder.encode(body).byteLength <= 16384,'invalid_input');
  const created = Date.parse(date);
  const now = Date.now();
  if (!Number.isFinite(created) || created > now+15_000 || created+deliveryWindow*1000 <= now) return null;
  const mention = new RegExp('^\\s*@'+slug+'(?:\\[bot\\])?[ \\t]+','i');
  const found = body.match(mention);
  if (!found) return null;
  const prompt = body.slice(found[0].length).trim();
  if (!prompt) return null;
  return {installationId:String(installation),repositoryId:String(repository),repoName,threadNumber:issue.number,
    commentId:String(commentId),senderId:String(sender),review,parent,isPullRequest:review||!!issue.pull_request,
    created:Math.floor(created/1000),body,prompt};
}

async function verifyLiveComment(env, client, comment) {
  const {installationId,repositoryId,repoName,commentId,threadNumber,review,isPullRequest} = comment;
  const token = await repositoryInstallationToken(env,client,installationId,repositoryId,
    isPullRequest?{pull_requests:'read'}:{issues:'read'},
    review?undefined:isPullRequest?{issues:'read'}:{pull_requests:'read'});
  if (!token) return false;
  const repo = '/repos/'+repoName;
  const repository = await githubAppRequest(repo,token);
  if (repository.status === 404) return false;
  check(repository.ok,'github_event_retry',503);
  const data = await repository.json();
  if (String(data.id) !== repositoryId || data.full_name?.toLowerCase() !== repoName.toLowerCase()) return false;
  const response = await githubAppRequest(repo + (review ? '/pulls/comments/' : '/issues/comments/') + commentId,token);
  if (response.status === 404) return false;
  check(response.ok,'github_event_retry',503);
  const live = await response.json();
  const thread = repo+(review ? '/pulls/' : '/issues/')+threadNumber;
  const liveThread = review ? live.pull_request_url : live.issue_url;
  if (String(live.id) !== commentId || String(live.user?.id) !== comment.senderId ||
      live.user?.type !== 'User' || typeof live.body !== 'string' ||
      (comment.bodyHash ? await sha(live.body) !== comment.bodyHash : live.body !== comment.body) ||
      liveThread?.toLowerCase() !== ('https://api.github.com'+thread).toLowerCase() ||
      Date.parse(live.created_at) !== comment.created*1000) return null;
  if (!review) return {};
  if (comment.parent != null && live.in_reply_to_id !== comment.parent) return null;
  const root = await githubReviewRoot(repo,thread,token,live);
  return root ? {root} : null;
}

export async function receiveGitHubEvent(request, env, waitUntil) {
  const {event,eventType,delivery} = await verifiedEvent(request,env.HETU_GITHUB_WEBHOOK_SECRET);
  if (!commentEvents.has(eventType)) return json({ok:true});
  const client = githubCredentials(env);
  check(client,'github_events_unconfigured',503);
  const comment = readComment(event,eventType,client.slug);
  if (!comment) return json({ok:true});
  const db = env.HETU_CLOUD_DB;
  const key = commentId => sha(JSON.stringify([client.appId,comment.repositoryId,eventType,commentId]));
  const id = await key(comment.commentId);
  const scheduleOffer = async selection => {
    if (!selection || selection.client_id!==client.clientId) return;
    const task = offerGitHubSelection(env,client,selection).catch(()=>{});
    if (waitUntil) waitUntil(task);
    else await task;
  };
  if (await first(db,'SELECT id FROM github_comment_deliveries WHERE id=?',id)) {
    await scheduleOffer(await readGitHubSelection(db,id));
    return json({ok:true});
  }
  const until = comment.created+deliveryWindow;
  // Mark an unassigned comment as observed too, so later access grants cannot replay it.
  const observed = db.prepare('INSERT INTO github_comment_deliveries (id,delivery_id,app_id,client_id,installation_id,repository_id,' +
    'repository,thread_number,event_type,comment_id,sender_id,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
    .bind(id,delivery,client.appId,client.clientId,comment.installationId,comment.repositoryId,comment.repoName,comment.threadNumber,
      eventType,comment.commentId,comment.senderId,until);
  const choice = githubSelectionCommand(comment.prompt);
  if (choice) {
    const original = await readGitHubSelection(db,await key(choice[1]));
    if (original?.sender_id===comment.senderId && original.client_id===client.clientId &&
        original.installation_id===comment.installationId && original.thread_number===comment.threadNumber &&
        original.repository.toLowerCase()===comment.repoName.toLowerCase() &&
        comment.created>=original.expires_at-deliveryWindow && comment.created<original.expires_at) {
      const chosen = await verifyLiveComment(env,client,comment);
      if (chosen && original.root_comment_id===(chosen.root ?? null)) {
        const source = await verifyLiveComment(env,client,{
          ...comment,commentId:original.comment_id,parent:undefined,created:original.expires_at-deliveryWindow,
          bodyHash:original.original_body_sha256,
        });
        if (source && (source.root ?? null)===original.root_comment_id &&
          await acceptGitHubSelection(env,client,original,comment,choice[2],{
            statement:observed,id,eventDeliveryId:delivery,
          },until)) return json({ok:true});
      }
    }
    await db.batch([observed,expireGitHubSelections(db)]);
    return json({ok:true});
  }
  const candidates = await githubRouteCandidates(db,client,comment);
  const route = chooseGitHubCommentRoute(candidates,comment.prompt);
  const options = route?.options && githubSelectionOptions(route.options);
  const accept = (route?.target || options) && await verifyLiveComment(env,client,comment);
  const batch = [db.prepare('UPDATE github_comment_deliveries SET message_box=NULL WHERE expires_at<=unixepoch() AND message_box IS NOT NULL'),
    expireGitHubSelections(db)];
  if (accept && route.target) {
    const {target,preferred,prompt} = route;
    const current = githubCurrentCommentRoute(client,comment,route);
    batch.push(db.prepare('INSERT INTO github_comment_deliveries (id,delivery_id,app_id,client_id,installation_id,' +
      'repository_id,repository,thread_number,event_type,comment_id,sender_id,owner,bot_id,host_key,policy_revision,' +
      'link_revision,member_revision,default_revision,message_box,expires_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? ' +
      'WHERE ?>unixepoch() AND EXISTS ('+current.sql+') ON CONFLICT(id) DO NOTHING')
      .bind(id,delivery,client.appId,client.clientId,comment.installationId,comment.repositoryId,comment.repoName,comment.threadNumber,
        eventType,comment.commentId,comment.senderId,target.owner,target.bot_id,target.host_key,target.revision,target.link_revision,
        target.member_revision,preferred?target.default_revision:null,await seal(prompt,env.HETU_CLOUD_ENCRYPTION_KEY),until,until,
        ...current.args));
    if (accept.root) {
      batch.push(db.prepare('INSERT INTO github_comment_review_threads (delivery_id,root_comment_id) ' +
        'SELECT id,? FROM github_comment_deliveries WHERE id=? AND delivery_id=? AND message_box IS NOT NULL ' +
        'ON CONFLICT(delivery_id) DO NOTHING').bind(accept.root,id,delivery));
    }
  }
  batch.push(observed);
  if (accept && options) batch.push(...await prepareGitHubSelection(env,client,id,delivery,comment,accept.root,route.prompt,options,until));
  await db.batch(batch);
  if (accept && options) await scheduleOffer(await readGitHubSelection(db,id));
  return json({ok:true});
}
