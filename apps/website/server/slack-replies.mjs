import { body, check, json } from './config.mjs';
import { first, random, run, sha, unseal } from './storage.mjs';
import { authenticateSlackHost } from './slack-host-proof.mjs';
import { activeSlackConnection } from './slack-connection.mjs';

const messageTime = /^\d{10}\.\d{6}$/;
const referenceFormat = /^[a-f0-9]{64}$/;
const liveRoute = `FROM slack_delivery_routes route
  JOIN slack_delivery_receipts receipt ON receipt.delivery_id=route.delivery_id AND receipt.received_at IS NOT NULL
  JOIN bot_slack_connectors c ON c.id=route.connector_id
  JOIN bot_slack_app_installations i ON i.connector_id=c.id AND i.app_id=route.app_id AND i.bot_user_id=route.bot_user_id
  JOIN slack_connector_hosts h ON h.connector_id=c.id AND h.app_id=i.app_id AND h.public_key=receipt.public_key
  JOIN bot_access_requests grant_record ON grant_record.id=route.grant_id AND grant_record.connector_id=c.id
  WHERE route.delivery_id=? AND receipt.owner=? AND c.owner=receipt.owner AND receipt.public_key=?
    AND grant_record.decision='granted' AND grant_record.applied_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM bot_access_revocations WHERE request_id=route.grant_id)
    AND ${activeSlackConnection}`;

export async function observeSlackReply(env, app, event) {
  const metadata = event.metadata;
  const payload = metadata?.event_payload;
  if (event.app_id !== app.app_id || typeof event.bot_id !== 'string' || !/^B[A-Z0-9]{2,31}$/.test(event.bot_id) ||
    metadata?.event_type !== 'hetu_bot_reply' || !referenceFormat.test(payload?.delivery_id) ||
    !referenceFormat.test(payload?.attempt_ref) || !messageTime.test(event.message_ts)) return;
  await run(env.HETU_CLOUD_DB, `UPDATE slack_delivery_replies SET state='posted',message_ts=?
    WHERE delivery_id=? AND attempt_ref=? AND state='unknown' AND attempted_at<=?
      AND EXISTS (SELECT 1 FROM slack_delivery_routes route
        JOIN bot_slack_connectors c ON c.id=route.connector_id WHERE route.delivery_id=slack_delivery_replies.delivery_id
          AND c.owner=? AND c.bot_id=? AND c.workspace_id=? AND route.app_id=?
          AND route.channel_id=? AND route.bot_user_id=?)`,
    event.message_ts, payload.delivery_id, payload.attempt_ref, Number(event.message_ts.slice(0,10)),
    app.owner, app.bot_id, app.workspace_id, app.app_id, event.channel_id ?? null, event.user_id ?? null);
}

export async function slackReply(request, env, session, id, action, provisioned) {
  const input = await body(request, action === 'reply' ? 66000 : 2048);
  const sending = action === 'reply';
  check(input && Object.keys(input).length === (sending ? 2 : 1) && input.proof, 'invalid_input');
  const text = input.text;
  check(!sending || typeof text === 'string' && text.trim() && new TextEncoder().encode(text).length <= 10000, 'invalid_input');
  const hash = sending ? await sha(text) : null;
  const publicKey = await authenticateSlackHost(env, session, input.proof, action, sending ? [id,hash] : id);
  const db = env.HETU_CLOUD_DB;
  const read = () => first(db, `SELECT reply.state,reply.message_ts,reply.answer_sha256
    FROM slack_delivery_receipts receipt
    LEFT JOIN slack_delivery_replies reply ON reply.delivery_id=receipt.delivery_id
    WHERE receipt.delivery_id=? AND receipt.owner=? AND receipt.public_key=? AND receipt.received_at IS NOT NULL`,
    id, session.owner, publicKey);
  const project = row => json({id,state:row.state ?? 'none',message_ts:row.message_ts});
  const saved = await read();
  check(saved, 'slack_delivery_unavailable', 404);
  if (action === 'reply-status') return project(saved);
  if (saved.state !== null && sending) {
    check(saved.answer_sha256 === hash, 'slack_reply_conflict', 409);
    return project(saved);
  }
  const args = [id, session.owner, publicKey];
  const route = await first(db, `SELECT route.*,c.bot_id,c.workspace_id,i.token_box ${liveRoute}`, ...args);
  check(route && provisioned(route), 'slack_delivery_unavailable', 404);
  if (action === 'authorize') {
    check(route.expires_at > Math.floor(Date.now()/1000), 'slack_delivery_unavailable', 404);
    return json({id,authorized:true});
  }

  const credential = await unseal(route.token_box, env.HETU_CLOUD_ENCRYPTION_KEY);
  check(credential.owner === session.owner && credential.bot_id === route.bot_id && credential.app_id === route.app_id &&
    credential.workspace_id === route.workspace_id && credential.bot_user_id === route.bot_user_id &&
    typeof credential.token === 'string' && /^xoxb-[A-Za-z0-9-]{8,512}$/.test(credential.token),
    'slack_delivery_corrupt', 503);
  // Commit the single attempt before calling Slack. A disconnected request can recover this result by id.
  const attempt = random();
  const reserved = await run(db, `INSERT INTO slack_delivery_replies(delivery_id,answer_sha256,state,attempted_at,attempt_ref)
    SELECT route.delivery_id,?,'unknown',unixepoch(),? ${liveRoute} AND i.token_box=?
    ON CONFLICT(delivery_id) DO NOTHING`, hash, attempt, ...args, route.token_box);
  if (!reserved.meta.changes) {
    const previous = await read();
    check(previous?.state, 'slack_delivery_unavailable', 404);
    check(previous.answer_sha256 === hash, 'slack_reply_conflict', 409);
    return project(previous);
  }

  let result;
  try {
    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{authorization:`Bearer ${credential.token}`,'content-type':'application/json'},
      body:JSON.stringify({channel:route.channel_id,...(route.thread_ts ? {thread_ts:route.thread_ts} : {}),
        text,mrkdwn:false,unfurl_links:false,unfurl_media:false,
        metadata:{event_type:'hetu_bot_reply',event_payload:{delivery_id:id,attempt_ref:attempt}}})
    });
    if (response.ok) result = await response.json();
  } catch { /* Preserve the original attempt when Slack did not return a usable response. */ }
  const posted = result?.ok === true && result.channel === route.channel_id && messageTime.test(result.ts);
  if (posted || result?.ok === false) {
    await run(db, `UPDATE slack_delivery_replies SET state=?,message_ts=?
      WHERE delivery_id=? AND answer_sha256=? AND state='unknown'`,
      posted ? 'posted' : 'refused', posted ? result.ts : null, id, hash);
  }
  return project(await read());
}
