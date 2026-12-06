import { body, check, json } from './config.mjs';
import { first } from './storage.mjs';

// c is the fixed bot_slack_connectors row. Original connections have their own id as generation key.
export const slackConnectionKey = `COALESCE(
  (SELECT connection_key FROM slack_connector_generations WHERE connector_id=c.id),c.id)`;
export const activeSlackConnection = `NOT EXISTS (
  SELECT 1 FROM slack_connector_disconnects WHERE connector_id=c.id AND connection_key=${slackConnectionKey})`;

export async function disconnectSlack(request, env, session, botId, connectorId) {
  check(session.deviceID,'desktop_connection_required',403);
  const input=await body(request,512);
  check(input && Object.keys(input).length===1 && typeof input.connection_key==='string'
    && /^[a-f0-9]{64}$/.test(input.connection_key),'invalid_input');
  const db=env.HETU_CLOUD_DB;
  const args=[connectorId,input.connection_key,session.owner,botId];
  const joined=`FROM slack_connector_disconnects d JOIN bot_slack_connectors c ON c.id=d.connector_id`;
  const scope=`WHERE d.connector_id=? AND d.connection_key=? AND c.owner=? AND c.bot_id=?`;
  const prior=`${joined} ${scope}`;
  const exact=`${prior} AND ${slackConnectionKey}=d.connection_key`;
  const receipt=()=>first(db,`SELECT c.id,c.workspace_id,d.connection_key,d.disconnected_at ${prior}`,...args);
  const previous=await receipt();
  if(previous)return json({connection:previous});
  await db.batch([
    db.prepare(`INSERT INTO slack_connector_disconnects(connector_id,connection_key,disconnected_at)
      SELECT c.id,?,unixepoch() FROM bot_slack_connectors c
      WHERE c.id=? AND c.owner=? AND c.bot_id=? AND ${slackConnectionKey}=?
      ON CONFLICT(connector_id,connection_key) DO NOTHING`)
      .bind(input.connection_key,connectorId,session.owner,botId,input.connection_key),
    db.prepare(`INSERT INTO slack_disconnected_requests(request_id,disconnected_at)
      SELECT r.id,d.disconnected_at ${joined} JOIN bot_access_requests r ON r.connector_id=c.id
        ${scope} AND ${slackConnectionKey}=d.connection_key
      ON CONFLICT(request_id) DO NOTHING`).bind(...args),
    db.prepare(`INSERT INTO bot_access_revocations(request_id,revoked_at)
      SELECT r.id,disconnected.disconnected_at FROM bot_access_requests r
      JOIN slack_disconnected_requests disconnected ON disconnected.request_id=r.id
      WHERE r.connector_id=? AND r.decision='granted' AND EXISTS(SELECT 1 ${exact})
      ON CONFLICT(request_id) DO NOTHING`).bind(connectorId,...args),
    db.prepare(`UPDATE slack_question_deliveries SET message_box=NULL
      WHERE connector_id=? AND EXISTS(SELECT 1 ${exact})`).bind(connectorId,...args),
    db.prepare(`DELETE FROM bot_slack_app_installations WHERE connector_id=? AND EXISTS(SELECT 1 ${exact})`).bind(connectorId,...args),
    db.prepare(`DELETE FROM slack_connector_hosts WHERE connector_id=? AND EXISTS(SELECT 1 ${exact})`).bind(connectorId,...args)
  ]);
  const saved=await receipt();
  check(saved,'slack_connection_changed',409);
  return json({connection:saved});
}
