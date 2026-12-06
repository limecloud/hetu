import { check, json } from './config.mjs';
import { first, run, sha } from './storage.mjs';
import { linearInstallation } from './linear-credentials.mjs';
import { linearDeliveryJoins, linearDeliveryGrants } from './linear-delivery-access.mjs';

const remoteType = {
  response:'AgentActivityResponseContent', error:'AgentActivityErrorContent', thought:'AgentActivityThoughtContent',
};
const activityFields = 'id user { id } agentSession { id appUser { id organization { id } } } ' +
  'content { __typename ... on AgentActivityResponseContent { body } ... on AgentActivityErrorContent { body } ' +
  '... on AgentActivityThoughtContent { body } }';
const mutation = 'mutation HetuLinearReply($input:AgentActivityCreateInput!) {' +
  ' agentActivityCreate(input:$input) { success agentActivity { '+activityFields+' } } }';
const acknowledgeMutation = mutation.replace('HetuLinearReply', 'HetuLinearAcknowledge');
const query = 'query HetuLinearReplyStatus($id:String!) { agentActivity(id:$id) { '+activityFields+' } }';

export async function linearGraph(token, operation, variables, timeout = 8000) {
  const response = await fetch('https://api.linear.app/graphql',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(timeout),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({query:operation,variables}),
  });
  if (!response.ok) return { status:response.status };
  const payload = await response.json();
  return { status:response.status,data:payload.errors?.length?undefined:payload.data };
}

async function matches(activity, route, reply) {
  return activity?.id===reply.activity_id && activity.user?.id===route.app_user_id &&
    activity.agentSession?.id===route.session_id && activity.agentSession.appUser?.id===route.app_user_id &&
    activity.agentSession.appUser.organization?.id===route.workspace_id &&
    activity.content?.__typename===remoteType[reply.kind] && typeof activity.content.body==='string' &&
    await sha(activity.content.body)===reply.answer_sha256;
}

const acknowledgement = '河图已收到请求，正在等待执行设备接手。';
const acknowledgementRoute = linearDeliveryJoins +
  "WHERE d.id=? AND d.kind='created' AND json_extract(b.value,'$.host_key') IS NOT NULL " +
  linearDeliveryGrants;

export function scheduleLinearAcknowledgement(env, waitUntil, id, deadline = 0) {
  if (waitUntil) waitUntil(acknowledgeLinearSession(env, id, deadline).catch(() => {}));
}

export async function acknowledgeLinearSession(env, id, deadline) {
  const db = env.HETU_CLOUD_DB;
  const read = () => first(db, "SELECT activity_id,answer_sha256,state,'thought' AS kind " +
    'FROM linear_agent_acknowledgements WHERE delivery_id=?', id);
  let receipt = await read();
  if (receipt && receipt.state !== 'unknown' || !receipt && Date.now() >= deadline) return;
  const route = await first(db, 'SELECT d.client_id,d.workspace_id,d.session_id,s.app_user_id,i.credential_box ' +
    acknowledgementRoute, id);
  if (!route) return;
  const token = await linearInstallation(env, route, false, 0);
  const settle = (state, activityId) => run(db,
    "UPDATE linear_agent_acknowledgements SET state=? WHERE delivery_id=? AND activity_id=? AND state='unknown'",
    state, id, activityId);
  const recover = async original => {
    const response = await linearGraph(token.access_token, query, {id:original.activity_id});
    if (await matches(response.data?.agentActivity, route, original)) {
      await settle('posted', original.activity_id);
    }
  };
  if (receipt) {
    await recover(receipt);
    return;
  }

  const hash = await sha(acknowledgement);
  if (Date.now() >= deadline) return;
  const activityId = crypto.randomUUID();
  const inserted = await run(db, 'INSERT INTO linear_agent_acknowledgements ' +
    "(delivery_id,activity_id,answer_sha256,state,attempted_at) SELECT d.id,?,?,'unknown',unixepoch() " +
    acknowledgementRoute + 'AND d.message_box IS NOT NULL AND d.expires_at>unixepoch() ' +
    'AND i.credential_box=? AND NOT EXISTS ' +
    '(SELECT 1 FROM linear_agent_replies reply WHERE reply.delivery_id=d.id) ' +
    'ON CONFLICT(delivery_id) DO NOTHING', activityId, hash, id, token.credential_box);
  if (!inserted.meta.changes) return;
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    await settle('refused', activityId);
    return;
  }
  receipt = {activity_id:activityId, answer_sha256:hash, kind:'thought'};
  let response;
  try {
    response = await linearGraph(token.access_token, acknowledgeMutation, {
      input:{id:activityId,agentSessionId:route.session_id,ephemeral:true,content:{type:'thought',body:acknowledgement}},
    }, Math.min(8000, remaining));
  } catch { /* Linear may have already written the activity. */ }
  const result = response?.data?.agentActivityCreate;
  if (result?.success === true && await matches(result.agentActivity, route, receipt)) {
    await settle('posted', activityId);
  } else if (response?.status === 401 || response?.status === 403 || result?.success === false) {
    await settle('refused', activityId);
  } else {
    await recover(receipt);
  }
}

export async function linearActivity(env, session, host, id, action, input, source, args) {
  const db = env.HETU_CLOUD_DB;
  const sending = action==='reply';
  const hash = sending ? await sha(input.text) : null;
  const read = () => first(db, 'SELECT reply.activity_id,reply.answer_sha256,reply.kind,reply.state ' +
    'FROM linear_agent_pickups pickup LEFT JOIN linear_agent_replies reply ON reply.delivery_id=pickup.delivery_id ' +
    'WHERE pickup.delivery_id=? AND pickup.owner=? AND pickup.public_key=? AND pickup.received_at IS NOT NULL',
  id,session.owner,host);
  const readRoute = () => first(db,'SELECT d.client_id,d.workspace_id,d.session_id,s.app_user_id,i.credential_box '+
    source+'AND d.id=? AND r.received_at IS NOT NULL',...args,id);
  const project = value => json({id,state:value.state??'none',activity_id:value.state==='posted'?value.activity_id:null});
  let saved = await read();
  check(saved,'linear_delivery_unavailable',404);
  if (sending && saved.state) {
    check(saved.answer_sha256===hash && saved.kind===input.kind,'linear_reply_conflict',409);
  }
  if (saved.state==='posted' || saved.state==='refused' || !sending && !saved.state) {
    return project(saved);
  }

  const route = await readRoute();
  if (!route && saved.state) return project(saved);
  check(route,'linear_delivery_unavailable',404);
  if (saved.state==='unknown') {
    try {
      let token = await linearInstallation(env,route);
      let response = await linearGraph(token.access_token,query,{id:saved.activity_id});
      if (response.status===401 || response.status===403) {
        const latest = await readRoute();
        if (!latest) return project(saved);
        token = await linearInstallation(env,latest,latest.credential_box===token.credential_box);
        response = await linearGraph(token.access_token,query,{id:saved.activity_id});
      }
      if (await matches(response.data?.agentActivity,route,saved)) {
        await run(db,"UPDATE linear_agent_replies SET state='posted' WHERE delivery_id=? AND activity_id=? AND state='unknown'",
          id,saved.activity_id);
      }
    } catch { /* A read failure leaves the original activity unsettled. */ }
    return project(await read());
  }

  const token = await linearInstallation(env,route);
  const activityId = crypto.randomUUID();
  const inserted = await run(db, 'INSERT INTO linear_agent_replies (delivery_id,activity_id,answer_sha256,kind,state,attempted_at) ' +
    "SELECT d.id,?,?,?,'unknown',unixepoch() "+source+'AND d.id=? AND r.received_at IS NOT NULL AND i.credential_box=? ' +
    'ON CONFLICT(delivery_id) DO NOTHING',activityId,hash,input.kind,...args,id,token.credential_box);
  saved = await read();
  check(saved?.state,'linear_delivery_unavailable',404);
  check(saved.answer_sha256===hash && saved.kind===input.kind,'linear_reply_conflict',409);
  if (!inserted.meta.changes) return project(saved);
  try {
    const variables = {
      input:{id:activityId,agentSessionId:route.session_id,content:{type:input.kind,body:input.text}},
    };
    let response = await linearGraph(token.access_token,mutation,variables);
    if (response.status===401) {
      // HTTP 401 settles the first write as unauthenticated. Any second write keeps the original UUID.
      let replacement;
      try {
        const latest = await readRoute();
        if (latest) {
          replacement = await linearInstallation(env,latest,latest.credential_box===token.credential_box);
        }
      } catch { /* Leave the original 401 available for settlement. */ }
      if (replacement) {
        const authorized = await readRoute();
        if (authorized?.credential_box===replacement.credential_box) {
          response = await linearGraph(replacement.access_token,mutation,variables);
        }
      }
    }
    const receipt = response.data?.agentActivityCreate;
    const state = receipt?.success===true && await matches(receipt.agentActivity,route,saved) ? 'posted'
      : response.status===401 || response.status===403 || receipt?.success===false ? 'refused' : null;
    if (state) {
      await run(db,"UPDATE linear_agent_replies SET state=? WHERE delivery_id=? AND activity_id=? AND state='unknown'",
        state,id,activityId);
    }
  } catch { /* A lost response is reconciled by activity UUID. */ }
  return project(await read());
}
