import { check } from './config.mjs';
import { all, first, seal } from './storage.mjs';
import { readPolicy } from './linear-policy.mjs';

export const deliverySeconds = 300;
export const routeKey = 'client_id=? AND workspace_id=? AND session_id=?';

export function linearGrant(binding, ownerUser, requester, occurredAt) {
  if (!binding || (binding.enabled_at ?? 0) > occurredAt) return null;
  if (requester === ownerUser) return binding.generation;
  const member = (binding.members ?? []).find(row=>row.id===requester);
  return member && (member.granted_at ?? 0) <= occurredAt ? member.generation ?? binding.generation : null;
}

const policies = 'FROM linear_workspace_policies p JOIN linear_workspace_links l ' +
  'ON l.owner=p.owner AND l.workspace_id=p.workspace_id ' +
  'JOIN linear_app_installations i ON i.client_id=p.client_id AND i.workspace_id=p.workspace_id ' +
  'WHERE p.client_id=? AND p.workspace_id=? AND i.app_user_id=?';

async function routeCandidates(db, clientId, workspace, appUser, data, original, handle, offer = false) {
  if (!original && (data.kind !== 'created' || handle === null)) return [];
  const handles = handle === undefined ? null : Array.isArray(handle) ? handle : [handle];
  const handleFilter = handles && JSON.stringify(handles);
  const candidates = original
    ? await all(db,'SELECT p.*,l.user_id '+policies+' AND p.owner=?',clientId,workspace,appUser,original.owner)
    : handle === undefined && !offer
      ? await all(db,'SELECT p.*,l.user_id '+policies+' AND l.user_id=? LIMIT 2',clientId,workspace,appUser,data.requester)
      : await all(db,'SELECT p.*,l.user_id,l.user_name '+policies+' AND EXISTS (SELECT 1 FROM json_each(p.configuration,\'$.bots\') b ' +
        "WHERE (? IS NULL OR json_extract(b.value,'$.handle') IN (SELECT value FROM json_each(?))) AND json_extract(b.value,'$.app_user_id')=? AND " +
        "(l.user_id=? OR EXISTS (SELECT 1 FROM json_each(b.value,'$.members') m WHERE json_extract(m.value,'$.id')=?))) LIMIT 101",
      clientId,workspace,appUser,handleFilter,handleFilter,appUser,data.requester,data.requester);
  if (candidates.length > 100) return [];
  return candidates.flatMap(row=>{
    const configuration = readPolicy(row.configuration);
    const botId = original?.bot_id ?? configuration.default_bot_id;
    return configuration.bots.flatMap(binding=>{
      if (binding.app_user_id !== appUser) return [];
      if (original || !offer && handle === undefined) {
        if (binding.bot_id !== botId || !original && (configuration.default_set_at ?? 0) > data.occurredAt) return [];
      } else if (!binding.host_key || !binding.handle || (handles && !handles.includes(binding.handle)) ||
          (binding.handle_set_at ?? 0) > data.occurredAt) return [];
      const grant = linearGrant(binding,row.user_id,data.requester,data.occurredAt);
      if (!grant || original && (binding.generation!==original.generation || original.app_user_id!==appUser ||
          linearGrant(binding,row.user_id,original.creator_id,original.created_at)!==original.creator_grant)) return [];
      return [{...row,binding,grant}];
    });
  });
}

export async function chooseLinearRoute(db, clientId, workspace, appUser, data, original, handle) {
  const matches = await routeCandidates(db,clientId,workspace,appUser,data,original,handle);
  return matches.length===1 ? matches[0] : null;
}

export function linearSelectionRoutes(db, clientId, workspace, appUser, data, handle) {
  return routeCandidates(db,clientId,workspace,appUser,data,undefined,handle,true);
}

export async function persistLinearDelivery(env, clientId, workspace, appUser, data, original, route, id) {
  const db = env.HETU_CLOUD_DB;
  const key = [clientId,workspace,data.sessionId];
  const box = await seal({ text:data.text },env.HETU_CLOUD_ENCRYPTION_KEY);
  const binding = route.binding;
  // The checked policy revision and original session route must both hold at commit.
  const policyStillCurrent = 'SELECT 1 '+policies+' AND p.owner=? AND p.revision=? AND l.user_id=?';
  const current = [clientId,workspace,appUser,route.owner,route.revision,route.user_id];
  await db.batch([
    db.prepare('UPDATE linear_agent_deliveries SET message_box=NULL WHERE message_box IS NOT NULL AND expires_at<=unixepoch()'),
    db.prepare('INSERT INTO linear_agent_sessions (client_id,workspace_id,session_id,app_user_id,creator_id,' +
      'creator_grant,owner,bot_id,generation,created_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE ? ' +
      'AND EXISTS ('+policyStillCurrent+') ON CONFLICT(client_id,workspace_id,session_id) DO NOTHING')
      .bind(...key,appUser,data.requester,route.grant,route.owner,binding.bot_id,binding.generation,data.occurredAt,
        data.kind==='created'&&!original?1:0,...current),
    db.prepare('INSERT INTO linear_agent_deliveries (id,client_id,workspace_id,session_id,requester_id,' +
      'grant_generation,activity_id,kind,message_box,occurred_at,expires_at) SELECT ?,?,?,?,?,?,?,?,?,?,? ' +
      'WHERE EXISTS (SELECT 1 FROM linear_agent_sessions WHERE '+routeKey+' AND owner=? AND bot_id=? AND generation=?) ' +
      'AND EXISTS ('+policyStillCurrent+') ON CONFLICT(id) DO NOTHING')
      .bind(id,...key,data.requester,route.grant,data.activityId,data.kind,box,data.occurredAt,
        Math.ceil(data.occurredAt/1000)+deliverySeconds,...key,route.owner,binding.bot_id,binding.generation,...current),
  ]);
  check(await first(db,'SELECT id FROM linear_agent_deliveries WHERE id=?',id),'linear_event_retry',503);
}
