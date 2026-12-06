import { body, check, json } from './config.mjs';
import { all, first, run, sha, unseal } from './storage.mjs';
import { authenticateConnectorHost } from './slack-host-proof.mjs';
import { linearActivity } from './linear-activities.mjs';
import { linearDeliveryJoins, linearDeliveryGrants } from './linear-delivery-access.mjs';
import { recoverLinearLabelRequests } from './linear-labels.mjs';

// Match both the creator's original access and the actual activity author's grant.
const source = linearDeliveryJoins +
  'LEFT JOIN linear_agent_pickups r ON r.delivery_id=d.id ' +
  "WHERE s.client_id=? AND s.owner=? AND json_extract(b.value,'$.host_key')=? " +
  'AND (r.owner IS NULL OR r.owner=s.owner AND r.public_key=?) ' + linearDeliveryGrants;
const pending = 'AND d.message_box IS NOT NULL AND d.expires_at>unixepoch() ';
const fields = 'SELECT d.id,d.client_id,d.workspace_id,d.session_id,d.activity_id,d.requester_id,d.grant_generation,' +
  'd.kind,d.occurred_at,d.expires_at,s.app_user_id,s.bot_id,s.generation';

export async function linearDeliveries(request, env, session, clientId, id, action, waitUntil) {
  const sending = action==='reply';
  const input = await body(request,sending?400000:2048);
  check(input && Object.keys(input).length===(sending?3:1) && input.proof && (!sending ||
    ['response','error'].includes(input.kind) && typeof input.text==='string' && input.text.trim() &&
    new TextEncoder().encode(input.text).byteLength<=65536),'invalid_input');
  const target = sending ? [id,input.kind,await sha(input.text)] : id??null;
  const host = await authenticateConnectorHost(env,session,input.proof,action??'list',target,'linear');
  const db = env.HETU_CLOUD_DB;
  const args = [clientId,session.owner,host,host];
  if (sending || action==='reply-status') return await linearActivity(env,session,host,id,action,input,source,args);
  if (!id) {
    if (waitUntil) waitUntil(recoverLinearLabelRequests(env,clientId,session.owner,host).catch(()=>{}));
    const rows = await all(db,fields+' '+source+pending+'AND r.received_at IS NULL ORDER BY d.occurred_at,d.id LIMIT 20',...args);
    return json({deliveries:rows});
  }
  const receipt = () => first(db,'SELECT delivery_id AS id,received_at FROM linear_agent_pickups ' +
    'WHERE delivery_id=? AND owner=? AND public_key=? AND received_at IS NOT NULL',id,session.owner,host);
  if (action === 'received') {
    const saved = await receipt();
    if (saved) return json(saved);
    await run(db,'UPDATE linear_agent_pickups SET received_at=unixepoch() ' +
      'WHERE delivery_id=? AND owner=? AND public_key=? AND received_at IS NULL ' +
      'AND EXISTS (SELECT 1 '+source+pending+'AND d.id=?)',id,session.owner,host,...args,id);
    const recorded = await receipt();
    check(recorded,'linear_delivery_unavailable',404);
    return json(recorded);
  }
  if (action === 'authorize') {
    const current = await first(db,'SELECT d.id '+source+'AND d.id=? AND r.received_at IS NOT NULL ' +
      'AND d.expires_at>unixepoch()',...args,id);
    check(current,'linear_delivery_unavailable',404);
    return json({id,authorized:true});
  }
  await run(db,'INSERT INTO linear_agent_pickups (delivery_id,owner,public_key,claimed_at) ' +
    'SELECT d.id,s.owner,?,unixepoch() '+source+pending+'AND d.id=? ON CONFLICT(delivery_id) DO NOTHING',host,...args,id);
  const record = await first(db,fields+',d.message_box,r.claimed_at,r.received_at '+source+pending+'AND d.id=?',...args,id);
  check(record && record.claimed_at !== null,'linear_delivery_unavailable',404);
  const {message_box,...delivery} = record;
  const message = await unseal(message_box,env.HETU_CLOUD_ENCRYPTION_KEY);
  check(typeof message.text==='string' && new TextEncoder().encode(message.text).byteLength<=65536,
    'linear_delivery_corrupt',503);
  return json({delivery:{...delivery,text:message.text}});
}
