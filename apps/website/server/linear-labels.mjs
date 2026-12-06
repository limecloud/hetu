import { config, json } from './config.mjs';
import { all, first, run, seal, sha, unseal } from './storage.mjs';
import { linearCredentials, linearInstallation } from './linear-credentials.mjs';
import { acknowledgeLinearSession, linearGraph } from './linear-activities.mjs';
import { chooseLinearRoute, deliverySeconds, linearSelectionRoutes, persistLinearDelivery, routeKey } from './linear-event-routing.mjs';
import { prepareLinearSelection, readLinearSelection, sendSelection } from './linear-selection.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const labelName = /^bot:([a-z][a-z0-9-]{1,31})$/;
const clock = () => Math.floor(Date.now() / 1000);
const encoder = new TextEncoder();
const sessionFields = 'id createdAt archivedAt issue { id } appUser { id organization { id } } externalLinks { url }';
const createSession = 'mutation HetuLinearLabelSession($input:AgentSessionCreateOnIssue!) { ' +
  'agentSessionCreateOnIssue(input:$input) { success agentSession { '+sessionFields+' } } }';
const findSessions = 'query HetuLinearLabelSessionStatus($after:String) { ' +
  'agentSessions(first:50,after:$after,orderBy:createdAt) { nodes { '+sessionFields+' } pageInfo { hasNextPage endCursor } } }';

function parseLabelEvent(event) {
  if (event.action !== 'update' || event.actor?.type !== 'user' ||
      ![event.organizationId,event.actor.id,event.data?.id].every(value=>typeof value==='string' && uuid.test(value))) return;
  const issue = event.data;
  const occurredAt = Date.parse(event.createdAt);
  const previous = event.updatedFrom?.labelIds;
  if (issue.archivedAt || issue.trashed || !Number.isSafeInteger(occurredAt) ||
      occurredAt + deliverySeconds * 1000 <= Date.now() || occurredAt > event.webhookTimestamp ||
      ![previous,issue.labelIds,issue.labels].every(list=>Array.isArray(list) && list.length<=100) ||
      ![...previous,...issue.labelIds].every(id=>typeof id==='string' && uuid.test(id))) return;
  const added = new Set(issue.labelIds.filter(id=>!previous.includes(id)));
  const addressed = issue.labels.filter(label=>added.has(label?.id) && typeof label.name==='string' && labelName.test(label.name));
  if (!addressed.length || typeof issue.title!=='string' || !issue.title.trim()) return;
  const labelIds = [...new Set(addressed.map(label=>label.id))].sort();
  const handles = [...new Set(addressed.map(label=>label.name.slice(4)))];
  const text = [issue.identifier,issue.title,issue.description].filter(value=>typeof value==='string' && value.trim()).join('\n\n');
  if (encoder.encode(text).byteLength>65536) return;
  return {workspaceId:event.organizationId, issueId:issue.id, requester:event.actor.id,
    occurredAt, labelIds, handles, text};
}

function installationFor(db, clientId, workspaceId) {
  return first(db,'SELECT client_id,workspace_id,app_user_id,credential_box FROM linear_app_installations ' +
    'WHERE client_id=? AND workspace_id=?',clientId,workspaceId);
}

function requestFor(db, id) {
  return first(db,'SELECT r.*,selection.options FROM linear_label_requests r ' +
    'LEFT JOIN linear_label_selection_options selection ON selection.request_id=r.id WHERE r.id=?',id);
}

function originalRoute(db, request) {
  return chooseLinearRoute(db,request.client_id,request.workspace_id,request.app_user_id,
    {kind:'created',requester:request.requester_id,occurredAt:request.occurred_at}, undefined, request.handle);
}

function matchesRoute(route, request) {
  return route && route.owner===request.owner && route.binding.bot_id===request.bot_id &&
    route.binding.generation===request.generation && route.grant===request.grant_generation;
}

async function currentLabelRoutes(db, request) {
  if (!request.options) {
    const route = await originalRoute(db,request);
    return matchesRoute(route,request) ? [route] : [];
  }
  const options = JSON.parse(request.options);
  const routes = await linearSelectionRoutes(db,request.client_id,request.workspace_id,request.app_user_id,
    {kind:'created',requester:request.requester_id,occurredAt:request.occurred_at},options.map(option=>option.handle));
  return routes.filter(route=>options.some(option=>matchesRoute(route,option)));
}

function matchSession(session, request) {
  const createdAt = Date.parse(session?.createdAt);
  return typeof session?.id==='string' && uuid.test(session.id) && !session.archivedAt &&
    session.issue?.id===request.issue_id && session.appUser?.id===request.app_user_id &&
    session.appUser.organization?.id===request.workspace_id &&
    createdAt>=request.occurred_at && createdAt<request.expires_at*1000 &&
    Array.isArray(session.externalLinks) && session.externalLinks.some(link=>link?.url===request.external_url);
}

async function recoverSession(token, request) {
  let cursor = null;
  for (let page=0;page<4;page++) {
    const {data} = await linearGraph(token,findSessions,{after:cursor},3000);
    const connection = data?.agentSessions;
    if (!Array.isArray(connection?.nodes) || connection.nodes.length>50) return;
    const matches = connection.nodes.filter(session=>matchSession(session,request));
    if (matches.length>1) return;
    if (matches.length===1) return matches[0];
    const next = connection.pageInfo?.endCursor;
    if (connection.pageInfo?.hasNextPage!==true || typeof next!=='string' || !next || next===cursor) return;
    cursor = next;
  }
}

async function advanceLabelRequest(env, request) {
  const db = env.HETU_CLOUD_DB;
  if (request.state==='refused' || request.expires_at<=clock()) return;
  const routes = await currentLabelRoutes(db,request);
  if (!routes.length) return;
  const selectionDeadline = () => Math.min(request.expires_at*1000,Date.now()+8000);
  if (!request.message_box) {
    if (request.options && request.state==='created') {
      const selection = await readLinearSelection(db,request.client_id,request.workspace_id,request.session_id);
      if (selection) await sendSelection(env,selection,selectionDeadline());
    }
    return;
  }
  const installation = await installationFor(db,request.client_id,request.workspace_id);
  if (installation?.app_user_id!==request.app_user_id) return;
  const auth = await linearInstallation(env,installation,false,0);
  const [route] = routes;
  if (request.state==='prepared') {
    const gate = await run(db,"UPDATE linear_label_requests SET state='unknown',retry_at=unixepoch()+10 " +
      "WHERE id=? AND state='prepared' AND message_box IS NOT NULL AND expires_at>unixepoch() " +
      'AND EXISTS (SELECT 1 FROM linear_workspace_policies p JOIN linear_workspace_links l ' +
      'ON l.owner=p.owner AND l.workspace_id=p.workspace_id JOIN linear_app_installations i ' +
      'ON i.client_id=p.client_id AND i.workspace_id=p.workspace_id ' +
      'WHERE p.client_id=? AND p.owner=? AND p.workspace_id=? AND p.revision=? AND i.credential_box=?)',
    request.id,request.client_id,route.owner,request.workspace_id,route.revision,auth.credential_box);
    if (!gate.meta.changes) return;
    try {
      const {status,data} = await linearGraph(auth.access_token,createSession,{input:{
        issueId:request.issue_id,externalUrls:[{label:'河图',url:request.external_url}],
      }});
      const result = data?.agentSessionCreateOnIssue;
      if (result?.success===true && matchSession(result.agentSession,request)) {
        await saveSession(db,request,result.agentSession);
      } else if (status===401 || status===403 || result?.success===false) {
        await run(db,"UPDATE linear_label_requests SET state='refused',message_box=NULL WHERE id=? AND state='unknown'",request.id);
        return;
      }
    } catch { /* A retry can read the session associated with the original external URL. */ }
    request = await requestFor(db,request.id);
  }
  if (request.state==='unknown') {
    const session = await recoverSession(auth.access_token,request);
    if (!session) return;
    await saveSession(db,request,session);
    request = await requestFor(db,request.id);
  }
  if (request.state!=='created' || !request.message_box || request.expires_at<=clock()) return;
  const currentRoutes = await currentLabelRoutes(db,request);
  if (!currentRoutes.length) return;
  if (request.options) {
    const data = {sessionId:request.session_id,requester:request.requester_id,occurredAt:request.occurred_at};
    const selection = await prepareLinearSelection(db,request.client_id,request.workspace_id,request.app_user_id,
      data,currentRoutes,request.message_box,request.id);
    if (selection) await sendSelection(env,selection,selectionDeadline());
    return;
  }
  const [currentRoute] = currentRoutes;
  const key = [request.client_id,request.workspace_id,request.session_id];
  const id = await sha(JSON.stringify([...key,null]));
  const original = await first(db,'SELECT * FROM linear_agent_sessions WHERE '+routeKey,...key);
  if (original && (original.owner!==request.owner || original.bot_id!==request.bot_id ||
      original.generation!==request.generation || original.creator_id!==request.requester_id ||
      original.creator_grant!==request.grant_generation)) return;
  const {text} = await unseal(request.message_box,env.HETU_CLOUD_ENCRYPTION_KEY);
  await persistLinearDelivery(env,request.client_id,request.workspace_id,request.app_user_id,
    {kind:'created',sessionId:request.session_id,activityId:null,requester:request.requester_id,
      occurredAt:request.occurred_at,text},original,currentRoute,id);
  await run(db,"UPDATE linear_label_requests SET message_box=NULL WHERE id=? AND state='created' AND session_id=?",
    request.id,request.session_id);
  await acknowledgeLinearSession(env,id,request.session_created_at+10000);
}

async function saveSession(db, request, session) {
  await run(db,"UPDATE linear_label_requests SET state='created',session_id=?,session_created_at=? WHERE id=? AND state='unknown'",
    session.id,Date.parse(session.createdAt),request.id);
}

export async function recoverLinearLabelRequests(env, clientId, owner, host) {
  const db = env.HETU_CLOUD_DB;
  const rows = await all(db,'SELECT DISTINCT r.*,offer.options FROM linear_label_requests r ' +
    'LEFT JOIN linear_label_selection_options offer ON offer.request_id=r.id ' +
    'LEFT JOIN linear_bot_selections selection ON selection.client_id=r.client_id ' +
    'AND selection.workspace_id=r.workspace_id AND selection.session_id=r.session_id ' +
    "JOIN json_each(COALESCE(offer.options,json_array(json_object('owner',r.owner,'bot_id',r.bot_id,'generation',r.generation)))) option " +
    'JOIN linear_workspace_policies p ON p.client_id=r.client_id ' +
    "AND p.owner=json_extract(option.value,'$.owner') AND p.workspace_id=r.workspace_id " +
    "JOIN json_each(p.configuration,'$.bots') b ON json_extract(b.value,'$.bot_id')=json_extract(option.value,'$.bot_id') " +
    "AND json_extract(b.value,'$.generation')=json_extract(option.value,'$.generation') AND json_extract(b.value,'$.host_key')=? " +
    'WHERE r.client_id=? AND p.owner=? AND r.expires_at>unixepoch() AND r.retry_at<=unixepoch() ' +
    "AND (r.message_box IS NOT NULL OR (offer.request_id IS NOT NULL AND selection.state IN ('prepared','unknown'))) " +
    'ORDER BY r.retry_at,r.occurred_at LIMIT 4',host,clientId,owner);
  await Promise.allSettled(rows.map(async row=>{
    const leased = await run(db,'UPDATE linear_label_requests SET retry_at=unixepoch()+10 ' +
      'WHERE id=? AND retry_at<=unixepoch()',row.id);
    if (leased.meta.changes) await advanceLabelRequest(env,row);
  }));
}

export async function receiveLinearLabel(env, event, waitUntil) {
  const label = parseLabelEvent(event);
  if (!label) return json({ok:true});
  const clientId = linearCredentials(env).id;
  const db = env.HETU_CLOUD_DB;
  const labels = label.labelIds.length===1 ? label.labelIds[0] : label.labelIds;
  const id = await sha(JSON.stringify([clientId,label.workspaceId,label.issueId,label.requester,label.occurredAt,labels]));
  await run(db,'UPDATE linear_label_requests SET message_box=NULL WHERE message_box IS NOT NULL AND expires_at<=unixepoch()');
  let saved = await requestFor(db,id);
  if (!saved) {
    const installation = await installationFor(db,clientId,label.workspaceId);
    if (!installation) return json({ok:true});
    const routes = await linearSelectionRoutes(db,clientId,label.workspaceId,installation.app_user_id,
      {...label,kind:'created'},label.handles);
    if (!routes.length || routes.length>100) return json({ok:true});
    const [route] = routes;
    const handle = route.binding.handle;
    const labelId = event.data.labels.find(item=>label.labelIds.includes(item?.id) && item.name==='bot:'+handle).id;
    const link = new URL('/console/#linear-'+id,config(env).site_origin).href;
    const message = await seal({text:label.text},env.HETU_CLOUD_ENCRYPTION_KEY);
    const statements = [db.prepare('INSERT INTO linear_label_requests (id,client_id,workspace_id,issue_id,label_id,handle,requester_id,app_user_id,' +
      'owner,bot_id,generation,grant_generation,occurred_at,expires_at,external_url,message_box,state) ' +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared') ON CONFLICT(id) DO NOTHING")
      .bind(id,clientId,label.workspaceId,label.issueId,labelId,handle,label.requester,installation.app_user_id,
        route.owner,route.binding.bot_id,route.binding.generation,route.grant,label.occurredAt,
        Math.ceil(label.occurredAt/1000)+deliverySeconds,link,message)];
    if (routes.length>1) {
      const options = routes.map(({binding,owner,grant})=>({owner,handle:binding.handle,bot_id:binding.bot_id,
        generation:binding.generation,grant_generation:grant}));
      statements.push(db.prepare('INSERT INTO linear_label_selection_options (request_id,options) ' +
        'SELECT id,? FROM linear_label_requests WHERE id=? AND message_box=? ON CONFLICT(request_id) DO NOTHING')
        .bind(JSON.stringify(options),id,message));
    }
    await db.batch(statements);
    saved = await requestFor(db,id);
  }
  if (waitUntil && (saved?.message_box || saved?.options)) waitUntil(advanceLabelRequest(env,saved).catch(()=>{}));
  return json({ok:true});
}
