import { body, check, json } from './config.mjs';
import { all, first, run, sha, unseal } from './storage.mjs';
import { githubCredentials } from './github-connection.mjs';
import { githubDeliveryAuthorized } from './github-comment-routing.mjs';
import { authenticateConnectorHost } from './slack-host-proof.mjs';
import { githubReply } from './github-replies.mjs';

const fields = 'delivery.id,delivery.app_id,delivery.installation_id,delivery.repository_id,delivery.repository,' +
  'delivery.thread_number,delivery.event_type,delivery.comment_id,delivery.sender_id,delivery.bot_id,' +
  'delivery.policy_revision,delivery.link_revision,delivery.member_revision,delivery.expires_at,review.root_comment_id';
const owned = ' FROM github_comment_deliveries delivery LEFT JOIN github_comment_pickups pickup ON pickup.delivery_id=delivery.id ' +
  'LEFT JOIN github_comment_review_threads review ON review.delivery_id=delivery.id ' +
  'WHERE delivery.app_id=? AND delivery.client_id=? AND delivery.owner=? AND delivery.host_key=? ' +
  'AND (pickup.delivery_id IS NULL OR pickup.public_key=delivery.host_key)';
const source = owned+' AND delivery.expires_at>unixepoch() AND '+githubDeliveryAuthorized;
const pending = ' AND pickup.received_at IS NULL AND delivery.message_box IS NOT NULL';

export async function githubDeliveries(request, env, session, id, action) {
  const client = githubCredentials(env);
  check(client,'github_unconfigured',503);
  const replying = action === 'reply';
  const input = await body(request,replying ? 400000 : 2048);
  check(input && Object.keys(input).length === (replying?2:1) && input.proof && (!replying ||
    typeof input.text === 'string' && input.text.trim() && new TextEncoder().encode(input.text).byteLength<=64000),
  'invalid_input');
  const target = replying ? [id,await sha(input.text)] : id ?? null;
  const host = await authenticateConnectorHost(env,session,input.proof,action ?? 'list',target,'github');
  const db = env.HETU_CLOUD_DB;
  const scope = [client.appId,client.clientId,session.owner,host];
  if (replying || action === 'reply-status') {
    const where = owned+' AND delivery.id=? AND pickup.received_at IS NOT NULL';
    const args = [...scope,id];
    const delivery = await first(db,'SELECT '+fields+where,...args);
    check(delivery,'github_delivery_unavailable',404);
    const live = {sql:'SELECT 1'+where+' AND pickup.received_at>=unixepoch()-86400 AND '+githubDeliveryAuthorized,args};
    return githubReply(env,client,delivery,live,action,input.text);
  }
  if (!id) {
    return json({deliveries:await all(db,'SELECT '+fields+source+pending+' ORDER BY delivery.expires_at,delivery.id LIMIT 20',...scope)});
  }

  const receipt = () => first(db,'SELECT pickup.delivery_id AS id,pickup.received_at FROM github_comment_pickups pickup ' +
    'JOIN github_comment_deliveries delivery ON delivery.id=pickup.delivery_id WHERE pickup.delivery_id=? ' +
    'AND pickup.public_key=? AND pickup.received_at IS NOT NULL AND delivery.app_id=? AND delivery.client_id=? ' +
    'AND delivery.owner=? AND delivery.host_key=?',id,host,...scope);
  const exact = ' AND delivery.id=?';
  if (action === 'received') {
    const saved = await receipt();
    if (saved) return json(saved);
    await db.batch([
      db.prepare('UPDATE github_comment_pickups SET received_at=unixepoch() WHERE delivery_id=? AND public_key=? ' +
        'AND received_at IS NULL AND EXISTS (SELECT 1'+source+pending+exact+')').bind(id,host,...scope,id),
      db.prepare('UPDATE github_comment_deliveries SET message_box=NULL WHERE id=? AND app_id=? AND client_id=? AND owner=? AND host_key=? ' +
        'AND EXISTS (SELECT 1 FROM github_comment_pickups WHERE delivery_id=? AND public_key=? AND received_at IS NOT NULL)')
        .bind(id,...scope,id,host),
    ]);
    const recorded = await receipt();
    check(recorded,'github_delivery_unavailable',404);
    return json(recorded);
  }
  if (action === 'authorize') {
    const verified = await first(db,'SELECT delivery.id'+source+exact+' AND pickup.received_at IS NOT NULL',...scope,id);
    check(verified,'github_delivery_unavailable',404);
    return json({id,authorized:true});
  }
  await run(db,'INSERT INTO github_comment_pickups (delivery_id,public_key,claimed_at) ' +
    'SELECT delivery.id,delivery.host_key,unixepoch()'+source+pending+exact+' ON CONFLICT(delivery_id) DO NOTHING',...scope,id);
  const record = await first(db,'SELECT '+fields+',delivery.message_box,pickup.claimed_at'+source+pending+exact,...scope,id);
  check(record?.claimed_at != null,'github_delivery_unavailable',404);
  const {message_box,...reference} = record;
  const text = await unseal(message_box,env.HETU_CLOUD_ENCRYPTION_KEY);
  check(typeof text === 'string' && text.trim() && new TextEncoder().encode(text).byteLength <= 16384,'github_delivery_corrupt',503);
  return json({reference,text});
}
