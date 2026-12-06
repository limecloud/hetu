import { bytesBody, check, json, ServiceError } from './config.mjs';
import { first, sha } from './storage.mjs';
import { linearHandlePattern } from './linear-policy.mjs';
import { linearCredentials } from './linear-connection.mjs';
import { scheduleLinearAcknowledgement } from './linear-activities.mjs';
import { linearInstallation } from './linear-credentials.mjs';

import { chooseLinearRoute, deliverySeconds, persistLinearDelivery, routeKey } from './linear-event-routing.mjs';
import { receiveLinearLabel } from './linear-labels.mjs';
import { acceptLinearSelection, offerLinearSelection, readLinearSelection, scheduleLinearSelection } from './linear-selection.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const encoder = new TextEncoder();
const accepted = () => json({ ok: true });

async function verifyEvent(request, secret) {
  check(typeof secret === 'string' && secret.length > 0, 'linear_unconfigured', 503);
  const signature = request.headers.get('linear-signature');
  check(/^[a-f0-9]{64}$/i.test(signature ?? ''), 'invalid_linear_signature', 401);
  check(request.headers.get('content-type')?.split(';')[0] === 'application/json', 'invalid_content_type', 415);
  const raw = await bytesBody(request, 262144);
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  const digest = Uint8Array.from(signature.match(/../g), byte => Number.parseInt(byte,16));
  check(await crypto.subtle.verify('HMAC', key, digest, raw), 'invalid_linear_signature', 401);
  let event;
  try { event = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(raw)); }
  catch { throw new ServiceError('invalid_json'); }
  check(Number.isSafeInteger(event?.webhookTimestamp) && Math.abs(Date.now()-event.webhookTimestamp) <= 60000,
    'invalid_linear_signature', 401);
  return event;
}

function parseSessionEvent(event) {
  const session = event.agentSession;
  check([event.organizationId,event.appUserId,session?.id].every(id=>typeof id==='string'&&uuid.test(id)) &&
    session.appUserId === event.appUserId && session.organizationId === event.organizationId, 'invalid_input');
  const created = event.action === 'created';
  const activity = event.agentActivity;
  const requester = created ? session.creatorId : activity?.userId;
  if (session.archivedAt || created && (requester == null || requester === event.appUserId)) return null;
  const actorId = created ? session.creator?.id : activity?.user?.id;
  check(typeof requester === 'string' && uuid.test(requester) &&
    (created ? actorId == null || actorId === requester : actorId === requester &&
      activity.agentSessionId === session.id && typeof activity.id === 'string' && uuid.test(activity.id)), 'invalid_input');
  if (!created && (requester === event.appUserId || activity.content?.type !== 'prompt' || activity.archivedAt)) return null;
  const kind = created ? 'created' : activity.signal === 'stop' ? 'stop' : 'prompted';
  const text = kind === 'stop' ? '' : created ? event.promptContext : activity.content.body;
  const occurredAt = Date.parse(created ? session.createdAt : activity.createdAt);
  check(Number.isSafeInteger(occurredAt) && occurredAt <= event.webhookTimestamp + 60000 &&
    typeof text === 'string' && encoder.encode(text).byteLength <= 65536, 'invalid_input');
  if (kind !== 'stop' && !text.trim()) return null;
  return { kind,text,requester,occurredAt,activityId:created?null:activity.id,sessionId:session.id };
}

function mentionHandles(body) {
  // Linear stores mentions as Markdown links. Only accept a leading directive in the triggering comment.
  const directive = body.match(/^\s*(?:@(?:Hetu|河图)|\[@?(?:Hetu|河图)\]\(https:\/\/linear\.app\/[\w-]+\/profiles\/[\w-]+\))[ \t]+(\S+)/iu);
  if (!directive) return undefined;
  const handle = directive[1].replace(/[，。！？、,.!?]+$/u, '').toLowerCase();
  return linearHandlePattern.test(handle) ? handle : null;
}

async function explicitHandle(env, clientId, workspaceId, appUserId, session, requester) {
  const commentId = session.sourceCommentId ?? session.commentId ?? session.comment?.id;
  if (commentId === undefined || commentId === null) return undefined;
  if (typeof commentId !== 'string' || !uuid.test(commentId)) return null;
  const root = session.comment;
  if (root?.id === commentId) {
    if (root.userId !== requester || typeof root.body !== 'string' ||
        session.issueId && root.issueId !== session.issueId) return null;
    return mentionHandles(root.body);
  }
  const row = await first(env.HETU_CLOUD_DB,
    'SELECT client_id,workspace_id,app_user_id,credential_box FROM linear_app_installations ' +
    'WHERE client_id=? AND workspace_id=? AND app_user_id=?', clientId, workspaceId, appUserId);
  if (!row) return null;
  const credential = await linearInstallation(env, row, false, 0);
  const result = await fetch('https://api.linear.app/graphql', {
    method:'POST', redirect:'manual', signal:AbortSignal.timeout(2000),
    headers:{authorization:'Bearer '+credential.access_token,'content-type':'application/json'},
    body:JSON.stringify({query:'query HetuLinearSourceComment($id:String!) { ' +
      'viewer { id app } organization { id } comment(id:$id) { id body user { id } issue { id } } }',
    variables:{id:commentId}}),
  });
  check(result.ok, 'linear_event_retry', 503);
  const {data, errors} = await result.json();
  const comment = data?.comment;
  if (errors?.length || data?.viewer?.id !== appUserId || data.viewer.app !== true ||
      data.organization?.id !== workspaceId || comment?.id !== commentId ||
      comment.user?.id !== requester || typeof comment.body !== 'string' ||
      session.issueId && comment.issue?.id !== session.issueId) return null;
  return mentionHandles(comment.body);
}

export async function receiveLinearEvent(request, env, waitUntil) {
  const event = await verifyEvent(request,env.HETU_LINEAR_WEBHOOK_SECRET);
  if (event.type === 'Issue') return await receiveLinearLabel(env, event, waitUntil);
  if (event.type !== 'AgentSessionEvent' || !['created','prompted'].includes(event.action)) return accepted();
  const clientId = linearCredentials(env).id;
  check(event.oauthClientId === clientId,'invalid_linear_app',403);
  const data = parseSessionEvent(event);
  if (!data || data.occurredAt + deliverySeconds * 1000 <= Date.now()) return accepted();
  const db = env.HETU_CLOUD_DB;
  const workspace = event.organizationId, appUser = event.appUserId;
  const key = [clientId,workspace,data.sessionId];
  const deadline = Math.min(data.occurredAt,event.webhookTimestamp,Date.now()) + 10_000;
  const selection = await readLinearSelection(db,...key);
  const repeatsChoice = selection?.state === 'delivered' && data.kind === 'prompted' &&
    JSON.parse(selection.options).some(option=>option.value===data.text.trim());
  if (selection && (selection.state !== 'delivered' || data.kind === 'created' ||
      selection.choice_activity_id === data.activityId || repeatsChoice)) {
    if (data.kind === 'created' && selection.app_user_id === appUser && selection.requester_id === data.requester) {
      scheduleLinearSelection(env,selection,waitUntil,deadline);
    } else if (data.kind !== 'created') {
      await acceptLinearSelection(env,selection,data,waitUntil,appUser);
    }
    return accepted();
  }
  const id = await sha(JSON.stringify([...key,data.activityId]));
  const seen = () => first(db,'SELECT id FROM linear_agent_deliveries WHERE id=?',id);
  const acknowledge = () => {
    if (data.kind === 'created' && waitUntil) {
      scheduleLinearAcknowledgement(env, waitUntil, id, deadline);
    }
  };
  if (await seen()) {
    acknowledge();
    return accepted();
  }
  const original = await first(db,'SELECT * FROM linear_agent_sessions WHERE '+routeKey,...key);
  const handle = !original && data.kind === 'created'
    ? await explicitHandle(env,clientId,workspace,appUser,event.agentSession,data.requester) : undefined;
  const route = await chooseLinearRoute(db,clientId,workspace,appUser,data,original,handle);
  if (!route) {
    if (!original && data.kind === 'created') {
      await offerLinearSelection(env,clientId,workspace,appUser,data,handle,waitUntil,deadline);
    }
    return accepted();
  }
  await persistLinearDelivery(env,clientId,workspace,appUser,data,original,route,id);
  acknowledge();
  return accepted();
}
