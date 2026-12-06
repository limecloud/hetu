import { check, json } from './config.mjs';
import { first, run, sha } from './storage.mjs';
import { githubAppRequest, githubReviewRoot, repositoryInstallationToken } from './github-app.mjs';

const maxRateLimitRetries = 3;
const clock = () => Math.floor(Date.now()/1000);
const numericHeader = (response,name) => {
  const value = response.headers.get(name);
  return /^\d{1,12}$/.test(value ?? '') ? Number(value) : null;
};

async function rateLimitRetryAt(response, retries) {
  if (response.status!==403 && response.status!==429) return null;
  const now = clock();
  const delay = numericHeader(response,'retry-after');
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
  const reset = exhausted ? numericHeader(response,'x-ratelimit-reset') : null;
  if (delay!==null || reset!==null) return Math.max(now+1,now+(delay ?? 0),reset ?? 0);
  if (response.status===403 && !exhausted) {
    const body = await response.json().catch(()=>null);
    if (typeof body?.message !== 'string' || !/rate limit/i.test(body.message)) return null;
  }
  return now+60*2**retries;
}

function replyTarget(delivery) {
  const repo = '/repos/' + delivery.repository;
  const inline = delivery.event_type === 'pull_request_review_comment';
  const thread = inline ? repo + '/pulls/' + delivery.thread_number : repo + '/issues/' + delivery.thread_number;
  const list = thread + '/comments';
  const original = repo + (inline ? '/pulls/comments/' : '/issues/comments/') + delivery.comment_id;
  return {inline,thread,repo,original,list};
}

function marker(id) {
  return '<!-- hetu-github-reply:'+id+' -->\n';
}

async function matchesComment(comment, attemptId, target, client, hash, root) {
  const thread = target.inline ? comment?.pull_request_url : comment?.issue_url;
  const app = comment?.performed_via_github_app;
  const prefix = marker(attemptId);
  return Number.isSafeInteger(comment?.id) && comment.id > 0 && comment.user?.type === 'Bot' &&
    comment.user.login?.toLowerCase() === client.slug+'[bot]' && (!app || String(app.id) === client.appId) &&
    thread?.toLowerCase() === ('https://api.github.com'+target.thread).toLowerCase() &&
    (!target.inline || String(comment.in_reply_to_id) === root) &&
    typeof comment.body === 'string' && comment.body.startsWith(prefix) && await sha(comment.body.slice(prefix.length)) === hash;
}

async function recoverReply(token, client, delivery, target, attempt) {
  const since = new Date((attempt.attempted_at-3)*1000).toISOString();
  for (let page=1;page<=15;page++) {
    const response = await githubAppRequest(target.list+'?'+new URLSearchParams({since,per_page:'100',page:String(page)}),token);
    if (!response.ok) return null;
    const comments = await response.json();
    if (!Array.isArray(comments) || comments.length>100) return null;
    for (const comment of comments) {
      const root = attempt.root_comment_id ?? delivery.comment_id;
      if (await matchesComment(comment,attempt.delivery_id,target,client,attempt.body_sha256,root)) return String(comment.id);
    }
    if (comments.length<100) return null;
  }
  return null;
}

export async function githubReply(env, client, delivery, live, action, text, attemptId = delivery.id) {
  const db = env.HETU_CLOUD_DB;
  const id = attemptId;
  const target = replyTarget(delivery);
  const read = () => first(db,'SELECT reply.*,review.root_comment_id,throttle.retry_at,throttle.retries FROM github_comment_replies reply ' +
    'LEFT JOIN github_comment_review_threads review ON review.delivery_id=? ' +
    'LEFT JOIN github_comment_reply_rate_limits throttle ON throttle.delivery_id=reply.delivery_id ' +
    'WHERE reply.delivery_id=?',delivery.id,id);
  const project = (row, retryAt = null, state = row?.state ?? 'none') =>
    json({id,state,comment_id:row?.comment_id ?? null},200,
      retryAt===null ? {} : {'retry-after':String(Math.max(0,retryAt-clock()))});
  let saved = await read();
  const hash = action === 'reply' ? await sha(text) : null;
  check(!hash || !saved || saved.body_sha256 === hash,'github_reply_conflict',409);
  if (saved && saved.state !== 'unknown' || !saved && action === 'reply-status') return project(saved);
  const installation = [client.appId,delivery.installation_id];
  const readCooldown = async () => (await first(db,'SELECT MAX(retry_at) AS retry_at FROM github_comment_reply_rate_limits ' +
    'WHERE app_id=? AND installation_id=? AND retry_at>unixepoch()',...installation))?.retry_at;
  const cooldown = await readCooldown();
  if (cooldown) return project(saved,cooldown,'unknown');
  const retryAt = saved?.retry_at ?? null;
  if (retryAt!==null && action==='reply-status') return project(null,retryAt);

  // Recheck the original installation and repository before any external write or reconciliation.
  if (!await first(db,live.sql,...live.args)) {
    check(saved,'github_delivery_unavailable',404);
    return project(saved);
  }
  const permission = saved && retryAt===null ? 'read' : 'write';
  const token = await repositoryInstallationToken(env,client,delivery.installation_id,delivery.repository_id,
    target.inline?{pull_requests:permission}:{issues:permission},
    target.inline?undefined:{pull_requests:permission});
  if (!token) {
    check(saved,'github_delivery_unavailable',404);
    return project(saved);
  }
  const repo = await githubAppRequest(target.repo,token);
  const repository = repo.ok ? await repo.json() : null;
  if (!repository || String(repository.id) !== delivery.repository_id ||
      repository.full_name?.toLowerCase() !== delivery.repository.toLowerCase()) {
    check(saved,'github_delivery_unavailable',404);
    return project(saved);
  }
  if (saved && retryAt===null) {
    const commentId = await recoverReply(token,client,delivery,target,saved);
    if (commentId) await run(db,"UPDATE github_comment_replies SET state='posted',comment_id=? WHERE delivery_id=? AND state='unknown'",commentId,id);
    return project(await read());
  }

  const original = await githubAppRequest(target.original,token);
  const comment = original.ok ? await original.json() : null;
  const thread = target.inline ? comment?.pull_request_url : comment?.issue_url;
  check(comment && String(comment.id) === delivery.comment_id && String(comment.user?.id) === delivery.sender_id &&
    thread?.toLowerCase() === ('https://api.github.com'+target.thread).toLowerCase(),
  'github_delivery_unavailable',404);
  if (delivery.original_body_sha256) {
    check(typeof comment.body === 'string' && await sha(comment.body) === delivery.original_body_sha256,
      'github_delivery_unavailable',404);
  }
  const root = target.inline ? await githubReviewRoot(target.repo,target.thread,token,comment) : null;
  check(!target.inline || root && (delivery.root_comment_id == null || delivery.root_comment_id === root),
    'github_delivery_unavailable',404);
  const statements = [];
  if (root && !saved) {
    // Older deliveries may lack a root. Pin it before the first attempt in the same transaction.
    statements.push(db.prepare('INSERT INTO github_comment_review_threads (delivery_id,root_comment_id) ' +
      'SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM github_comment_replies WHERE delivery_id=?) ' +
      'AND EXISTS ('+live.sql+') ON CONFLICT(delivery_id) DO NOTHING').bind(delivery.id,root,id,...live.args));
  }
  const matchingRoot = root ? ' AND EXISTS (SELECT 1 FROM github_comment_review_threads WHERE delivery_id=? AND root_comment_id=?)' : '';
  const noCooldown = ' AND NOT EXISTS (SELECT 1 FROM github_comment_reply_rate_limits ' +
    'WHERE app_id=? AND installation_id=? AND retry_at>unixepoch())';
  const eligible = 'EXISTS ('+live.sql+')'+matchingRoot+noCooldown;
  const eligibleArgs = [...live.args,...(root?[delivery.id,root]:[]),...installation];
  if (retryAt===null) {
    statements.push(db.prepare("INSERT INTO github_comment_replies (delivery_id,body_sha256,state,attempted_at) " +
      "SELECT ?,?,'unknown',unixepoch() WHERE "+eligible+" ON CONFLICT(delivery_id) DO NOTHING")
      .bind(id,hash,...eligibleArgs));
  } else {
    statements.push(db.prepare('UPDATE github_comment_reply_rate_limits SET retry_at=NULL WHERE delivery_id=? AND retry_at=? ' +
      "AND retry_at<=unixepoch() AND EXISTS (SELECT 1 FROM github_comment_replies WHERE delivery_id=? AND state='unknown') AND "+eligible)
      .bind(id,retryAt,id,...eligibleArgs));
  }
  const recorded = (await db.batch(statements)).at(-1);
  saved = await read();
  if (!recorded.meta.changes) {
    const concurrentCooldown = await readCooldown();
    if (concurrentCooldown) return project(saved,concurrentCooldown,'unknown');
  }
  check(saved,'github_delivery_unavailable',404);
  check(saved.body_sha256 === hash,'github_reply_conflict',409);
  if (!recorded.meta.changes) return project(saved,saved.retry_at ?? null);

  try {
    const post = root ? target.list+'/'+root+'/replies' : target.list;
    const result = await githubAppRequest(post,token,{body:marker(id)+text});
    if (result.status === 201) {
      const sent = await result.json();
      if (await matchesComment(sent,id,target,client,hash,root)) {
        await run(db,"UPDATE github_comment_replies SET state='posted',comment_id=? WHERE delivery_id=? AND state='unknown'",String(sent.id),id);
      }
    } else {
      const next = await rateLimitRetryAt(result,saved.retries ?? 0);
      if (next!==null) {
        const limit = db.prepare('INSERT INTO github_comment_reply_rate_limits (delivery_id,app_id,installation_id,retry_at,retries) ' +
          'VALUES (?,?,?,?,1) ON CONFLICT(delivery_id) DO UPDATE SET retry_at=excluded.retry_at,retries=retries+1')
          .bind(id,...installation,next);
        if ((saved.retries ?? 0)<maxRateLimitRetries) await limit.run();
        else await db.batch([limit,db.prepare("UPDATE github_comment_replies SET state='refused' WHERE delivery_id=? AND state='unknown'").bind(id)]);
      } else if ([400,401,403,404,422,429].includes(result.status)) {
        await run(db,"UPDATE github_comment_replies SET state='refused' WHERE delivery_id=? AND state='unknown'",id);
      }
    }
  } catch { /* The original post may already exist. Only reconcile its marker. */ }
  saved = await read();
  return project(saved,saved.retry_at ?? null);
}
