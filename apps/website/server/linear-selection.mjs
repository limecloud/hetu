import { first, run, seal, sha, unseal } from './storage.mjs';
import { acknowledgeLinearSession, linearGraph } from './linear-activities.mjs';
import { linearInstallation } from './linear-credentials.mjs';
import { chooseLinearRoute, deliverySeconds, linearSelectionRoutes, persistLinearDelivery, routeKey } from './linear-event-routing.mjs';

const prompt = '请选择处理这条请求的河图 Bot。';
const fields = 'id archivedAt signal signalMetadata user { id } agentSession { id appUser { id organization { id } } } ' +
  'content { __typename ... on AgentActivityElicitationContent { body } }';
const post = 'mutation HetuLinearBotSelection($input:AgentActivityCreateInput!) {' +
  ' agentActivityCreate(input:$input) { success agentActivity { '+fields+' } } }';
const lookup = 'query HetuLinearBotSelectionStatus($id:String!) { agentActivity(id:$id) { '+fields+' } }';
const clock = () => Math.floor(Date.now()/1000);

export function readLinearSelection(db, clientId, workspace, session) {
  return first(db,'SELECT * FROM linear_bot_selections WHERE '+routeKey,clientId,workspace,session);
}

async function credential(env, row) {
  const installation = await first(env.HETU_CLOUD_DB,
    'SELECT * FROM linear_app_installations WHERE client_id=? AND workspace_id=? AND app_user_id=?',
    row.client_id,row.workspace_id,row.app_user_id);
  if (installation) return linearInstallation(env,installation,false,0);
}

function matchesActivity(activity, row) {
  if (activity?.id!==row.activity_id || activity.archivedAt || activity.signal!=='select' ||
      activity.user?.id!==row.app_user_id || activity.agentSession?.id!==row.session_id ||
      activity.agentSession.appUser?.id!==row.app_user_id ||
      activity.agentSession.appUser.organization?.id!==row.workspace_id ||
      activity.content?.__typename!=='AgentActivityElicitationContent' || activity.content.body!==prompt) return false;
  let metadata = activity.signalMetadata;
  if (typeof metadata==='string') {
    try { metadata=JSON.parse(metadata); } catch { return false; }
  }
  const expected = JSON.parse(row.options).map(option=>option.value).sort();
  if (!Array.isArray(metadata?.options) || metadata.options.length!==expected.length) return false;
  return JSON.stringify(metadata.options.map(option=>option?.value).sort())===JSON.stringify(expected);
}

async function recoverActivity(db, token, row) {
  const {data} = await linearGraph(token,lookup,{id:row.activity_id},3000);
  if (!matchesActivity(data?.agentActivity,row)) return false;
  await run(db,"UPDATE linear_bot_selections SET state='posted' WHERE id=? AND state='unknown'",row.id);
  return true;
}

export async function sendSelection(env, row, deadline) {
  if (row.expires_at<=clock() || !row.message_box || !['prepared','unknown'].includes(row.state)) return;
  if (row.state==='prepared' && Date.now()>=deadline) return;
  const db = env.HETU_CLOUD_DB, auth = await credential(env,row);
  if (!auth) return;
  if (row.state==='unknown') {
    await recoverActivity(db,auth.access_token,row);
    return;
  }
  const remaining = deadline-Date.now();
  if (remaining<=0) return;
  const claim = await run(db,"UPDATE linear_bot_selections SET state='unknown' WHERE id=? AND state='prepared' " +
    'AND expires_at>unixepoch() AND NOT EXISTS (SELECT 1 FROM linear_agent_sessions WHERE '+routeKey+')',
  row.id,row.client_id,row.workspace_id,row.session_id);
  if (!claim.meta.changes) return;
  const options = JSON.parse(row.options).map(({value,label})=>({value,label}));
  let response;
  try {
    response=await linearGraph(auth.access_token,post,{input:{id:row.activity_id,agentSessionId:row.session_id,
      content:{type:'elicitation',body:prompt},signal:'select',signalMetadata:{options}}},Math.min(remaining,8000));
  } catch { /* Query the original activity after an unknown outcome. */ }
  const result=response?.data?.agentActivityCreate;
  if (result?.success===true && matchesActivity(result.agentActivity,row)) {
    await run(db,"UPDATE linear_bot_selections SET state='posted' WHERE id=? AND state='unknown'",row.id);
  } else if (response?.status===401 || response?.status===403 || result?.success===false) {
    await run(db,"UPDATE linear_bot_selections SET state='refused',message_box=NULL WHERE id=? AND state='unknown'",row.id);
  } else {
    await recoverActivity(db,auth.access_token,row);
  }
}

export async function offerLinearSelection(env, clientId, workspace, appUser, data, handle, waitUntil, deadline) {
  if (!waitUntil || handle===null || Date.now()>=deadline) return;
  const db = env.HETU_CLOUD_DB;
  const routes = await linearSelectionRoutes(db,clientId,workspace,appUser,data,handle);
  if (routes.length<2 || routes.length>100) return;
  const box = await seal({text:data.text},env.HETU_CLOUD_ENCRYPTION_KEY);
  const row = await prepareLinearSelection(db,clientId,workspace,appUser,data,routes,box);
  if (row) scheduleLinearSelection(env,row,waitUntil,deadline);
}

export async function prepareLinearSelection(db, clientId, workspace, appUser, data, routes, box, labelRequestId) {
  const options = routes.map(route=>({
    value:crypto.randomUUID(), label:route.binding.handle,
    owner:route.owner, bot_id:route.binding.bot_id, generation:route.binding.generation, grant:route.grant,
    owner_name:route.user_name,
  })).sort((a,b)=>a.label.localeCompare(b.label)||a.bot_id.localeCompare(b.bot_id));
  const duplicateNames = new Set(options.filter((row,i)=>options[i+1]?.label===row.label || options[i-1]?.label===row.label)
    .map(row=>row.label));
  const projection = options.map(({owner_name,...option},index)=>duplicateNames.has(option.label)
    ? {...option,label:option.label+'（'+(String(owner_name??'').trim().slice(0,80)||'工作区成员')+'，'+(index+1)+'）'} : option);
  const id = await sha(JSON.stringify([clientId,workspace,data.sessionId,'select']));
  await run(db,'UPDATE linear_bot_selections SET message_box=NULL WHERE message_box IS NOT NULL AND expires_at<=unixepoch()');
  const source = labelRequestId
    ? "AND EXISTS (SELECT 1 FROM linear_label_requests WHERE id=? AND state='created' AND session_id=? AND message_box=?) "
    : '';
  const statements = [db.prepare('INSERT INTO linear_bot_selections ' +
    '(id,client_id,workspace_id,session_id,app_user_id,requester_id,activity_id,options,message_box,created_at,expires_at,state) ' +
    "SELECT ?,?,?,?,?,?,?,?,?,?,?,'prepared' WHERE NOT EXISTS (SELECT 1 FROM linear_agent_sessions WHERE "+routeKey+') ' +
    source + 'ON CONFLICT(client_id,workspace_id,session_id) DO NOTHING')
    .bind(id,clientId,workspace,data.sessionId,appUser,data.requester,crypto.randomUUID(),JSON.stringify(projection),box,
      data.occurredAt,Math.ceil(data.occurredAt/1000)+deliverySeconds,clientId,workspace,data.sessionId,
      ...(labelRequestId?[labelRequestId,data.sessionId,box]:[]))];
  if (labelRequestId) {
    statements.push(db.prepare('UPDATE linear_label_requests SET message_box=NULL WHERE id=? AND message_box=? ' +
      'AND EXISTS (SELECT 1 FROM linear_bot_selections WHERE id=? AND message_box=? AND requester_id=?)')
      .bind(labelRequestId,box,id,box,data.requester));
  }
  await db.batch(statements);
  return readLinearSelection(db,clientId,workspace,data.sessionId);
}

export function scheduleLinearSelection(env, row, waitUntil, deadline) {
  if (waitUntil) waitUntil(sendSelection(env,row,deadline).catch(()=>{}));
}

export async function acceptLinearSelection(env, row, data, waitUntil, appUser) {
  if (row.app_user_id!==appUser || row.requester_id!==data.requester ||
      !row.message_box || clock()>=row.expires_at || data.occurredAt<row.created_at || data.occurredAt>=row.expires_at*1000)
    return;
  const db=env.HETU_CLOUD_DB;
  if (data.kind==='stop') {
    await run(db,"UPDATE linear_bot_selections SET state='refused',message_box=NULL WHERE id=? AND state IN ('prepared','unknown','posted')",row.id);
    return;
  }
  if (data.kind!=='prompted') return;
  const option=JSON.parse(row.options).find(item=>item.value===data.text.trim());
  if (!option) return;
  if (row.state==='unknown') {
    const auth=await credential(env,row);
    if (!auth || !await recoverActivity(db,auth.access_token,row)) return;
    row=await readLinearSelection(db,row.client_id,row.workspace_id,row.session_id);
  }
  if (row.state!=='posted' && (row.state!=='selected' || row.choice_activity_id!==data.activityId || row.choice!==option.value))
    return;
  const interval = {kind:'created',sessionId:row.session_id,activityId:null,requester:row.requester_id,occurredAt:row.created_at};
  const original = {owner:option.owner,bot_id:option.bot_id,generation:option.generation,app_user_id:row.app_user_id,
    creator_id:row.requester_id,creator_grant:option.grant,created_at:row.created_at};
  const route=await chooseLinearRoute(db,row.client_id,row.workspace_id,row.app_user_id,interval,original);
  if (!route?.binding.host_key || route.grant!==option.grant) return;
  if (row.state==='posted') {
    const claimed = await run(db,"UPDATE linear_bot_selections SET state='selected',choice=?,choice_activity_id=?,choice_at=? " +
      "WHERE id=? AND state='posted' AND expires_at>unixepoch()",option.value,data.activityId,data.occurredAt,row.id);
    if (!claimed.meta.changes) return;
  }
  const {text} = await unseal(row.message_box,env.HETU_CLOUD_ENCRYPTION_KEY);
  const key=[row.client_id,row.workspace_id,row.session_id];
  const existing=await first(db,'SELECT * FROM linear_agent_sessions WHERE '+routeKey,...key);
  if (existing && (existing.owner!==option.owner || existing.bot_id!==option.bot_id ||
      existing.generation!==option.generation || existing.creator_grant!==option.grant || existing.creator_id!==row.requester_id)) return;
  const id=await sha(JSON.stringify([...key,null]));
  await persistLinearDelivery(env,row.client_id,row.workspace_id,row.app_user_id,{...interval,text},existing,route,id);
  await run(db,"UPDATE linear_bot_selections SET state='delivered',message_box=NULL WHERE id=? AND state='selected' AND choice_activity_id=?",
    row.id,data.activityId);
  if (waitUntil) waitUntil(acknowledgeLinearSession(env,id,Date.now()+10000).catch(()=>{}));
}
