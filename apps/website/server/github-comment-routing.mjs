import { all, sha } from './storage.mjs';

export const githubPublicHandlePattern = /^bot-[a-f0-9]{20}$/;

const current = 'policy.sequence=(SELECT MAX(latest.sequence) FROM github_bot_policy_operations latest WHERE ' +
  'latest.owner=policy.owner AND latest.app_id=policy.app_id AND latest.client_id=policy.client_id AND latest.bot_id=policy.bot_id)';
const visible = 'EXISTS (SELECT 1 FROM github_account_links link JOIN json_each(link.installations) item ' +
  'WHERE link.owner=policy.owner AND link.app_id=policy.app_id AND link.client_id=policy.client_id AND link.removed_at IS NULL ' +
  "AND json_extract(item.value,'$.id')=?) AND NOT EXISTS(SELECT 1 FROM json_each(policy.excluded_installations) WHERE value=?)";

// Joined to a github_comment_deliveries row named delivery. Settings mutations use the same
// pinned authorization that hosts must prove immediately before reading a pending comment.
export const githubDeliveryAuthorized = 'EXISTS(SELECT 1 FROM github_bot_policy_operations policy WHERE ' +
  'policy.owner=delivery.owner AND policy.app_id=delivery.app_id AND policy.client_id=delivery.client_id ' +
  'AND policy.bot_id=delivery.bot_id AND policy.host_key=delivery.host_key AND policy.revision=delivery.policy_revision ' +
  'AND policy.enabled=1 AND NOT EXISTS(SELECT 1 FROM json_each(policy.excluded_installations) ' +
  'WHERE value=delivery.installation_id) AND NOT EXISTS(SELECT 1 FROM github_bot_policy_operations newer ' +
  'WHERE newer.owner=policy.owner AND newer.app_id=policy.app_id AND newer.client_id=policy.client_id ' +
  'AND newer.bot_id=policy.bot_id AND newer.sequence>policy.sequence AND (newer.enabled=0 OR ' +
  "(newer.action='remove_installation' AND newer.installation_id=delivery.installation_id)))) " +
  'AND EXISTS (SELECT 1 FROM github_account_links scope JOIN json_each(scope.installations) item ' +
  'WHERE scope.owner=delivery.owner AND scope.app_id=delivery.app_id AND scope.client_id=delivery.client_id ' +
  "AND scope.removed_at IS NULL AND json_extract(item.value,'$.id')=delivery.installation_id) AND (" +
  'delivery.link_revision IS NOT NULL AND EXISTS(SELECT 1 FROM github_account_links identity JOIN json_each(identity.installations) item ' +
  'WHERE identity.owner=delivery.owner AND identity.app_id=delivery.app_id AND identity.client_id=delivery.client_id ' +
  'AND identity.user_id=delivery.sender_id AND identity.sequence=delivery.link_revision AND identity.removed_at IS NULL ' +
  "AND json_extract(item.value,'$.id')=delivery.installation_id) OR delivery.link_revision IS NULL AND " +
  'EXISTS(SELECT 1 FROM github_bot_members member WHERE member.owner=delivery.owner AND member.app_id=delivery.app_id ' +
  'AND member.client_id=delivery.client_id AND member.bot_id=delivery.bot_id AND member.installation_id=delivery.installation_id ' +
  'AND member.user_id=delivery.sender_id AND member.revision=delivery.member_revision AND member.login IS NOT NULL))';

export function pruneGitHubCommentDeliveries(db, scope) {
  return db.prepare('UPDATE github_comment_deliveries AS delivery SET message_box=NULL ' +
    'WHERE owner=? AND app_id=? AND client_id=? AND message_box IS NOT NULL AND ' +
    '(expires_at<=unixepoch() OR NOT ('+githubDeliveryAuthorized+'))').bind(...scope);
}

export async function githubPublicHandle(client, owner, botId) {
  const digest = await sha(JSON.stringify([client.appId,client.clientId,owner,botId]));
  return 'bot-'+digest.slice(0,20);
}

export async function githubRouteCandidates(db, client, comment) {
  const {appId,clientId} = client;
  const {installationId, senderId} = comment;
  const rows = await all(db, 'SELECT policy.owner,policy.bot_id,policy.host_key,policy.revision,alias.handle,' +
    'identity.sequence AS link_revision, member.revision AS member_revision, preferred.revision AS default_revision ' +
    'FROM github_bot_policy_operations policy ' +
    'LEFT JOIN github_bot_handles alias ON alias.owner=policy.owner AND alias.app_id=policy.app_id ' +
    'AND alias.client_id=policy.client_id AND alias.bot_id=policy.bot_id ' +
    'LEFT JOIN github_account_links identity ON identity.owner=policy.owner AND identity.app_id=policy.app_id ' +
    'AND identity.client_id=policy.client_id AND identity.user_id=? AND identity.removed_at IS NULL ' +
    "AND EXISTS(SELECT 1 FROM json_each(identity.installations) WHERE json_extract(value,'$.id')=?) " +
    'LEFT JOIN github_bot_members member ON member.owner=policy.owner AND member.app_id=policy.app_id ' +
    'AND member.client_id=policy.client_id AND member.bot_id=policy.bot_id AND member.installation_id=? ' +
    'AND member.user_id=? AND member.login IS NOT NULL ' +
    'LEFT JOIN github_bot_defaults preferred ON preferred.owner=identity.owner AND preferred.app_id=identity.app_id ' +
    'AND preferred.client_id=identity.client_id AND preferred.user_id=identity.user_id AND preferred.bot_id=policy.bot_id ' +
    'WHERE policy.app_id=? AND policy.client_id=? AND policy.enabled=1 AND ' + current + ' AND ' + visible,
  senderId,installationId,installationId,senderId,appId,clientId,installationId,installationId);
  return Promise.all(rows.map(async row=>({...row,public_handle:await githubPublicHandle(client,row.owner,row.bot_id)})));
}

export function chooseGitHubCommentRoute(candidates, text) {
  const authorized = candidates.filter(row=>row.link_revision !== null || row.member_revision !== null);
  const handle = text.match(/^([a-z][a-z0-9-]{1,31})(?:[ \t]+|$)/i);
  if (handle) {
    const name = handle[1].toLowerCase();
    const exact = candidates.filter(row=>row.public_handle === name);
    const matches = exact.length ? exact : candidates.filter(row=>row.handle === name);
    if (matches.length) {
      const allowed = matches.filter(row=>authorized.includes(row));
      const prompt = text.slice(handle[0].length).trim();
      if (allowed.length === 1 && prompt) return {target:allowed[0],prompt,preferred:false,handle:allowed[0].handle};
      return allowed.length > 1 && prompt ? {options:allowed,prompt} : null;
    }
    if (githubPublicHandlePattern.test(name)) return null;
  }
  const defaults = authorized.filter(row=>row.default_revision !== null);
  if (defaults.length === 1) return {target:defaults[0],prompt:text,preferred:true};
  if (!defaults.length && authorized.length === 1) return {target:authorized[0],prompt:text,preferred:false};
  return authorized.length > 1 ? {options:defaults.length ? defaults : authorized,prompt:text} : null;
}

export function githubCurrentCommentRoute(client, comment, route) {
  const {target,preferred,handle} = route;
  const {installationId,senderId} = comment;
  const filter = 'SELECT 1 FROM github_bot_policy_operations policy WHERE policy.owner=? AND policy.app_id=? ' +
    'AND policy.client_id=? AND policy.bot_id=? AND policy.host_key=? AND policy.revision=? AND policy.enabled=1 AND ' +
    current + ' AND ' + visible + (handle ? ' AND EXISTS(SELECT 1 FROM github_bot_handles alias ' +
      'WHERE alias.owner=policy.owner AND alias.app_id=policy.app_id AND alias.client_id=policy.client_id ' +
      'AND alias.bot_id=policy.bot_id AND alias.handle=?)' : '');
  const args = [target.owner,client.appId,client.clientId,target.bot_id,target.host_key,target.revision,installationId,installationId];
  if (handle) args.push(handle);
  if (target.link_revision !== null) {
    const identity = ' AND EXISTS(SELECT 1 FROM github_account_links identity WHERE identity.owner=policy.owner ' +
      'AND identity.app_id=policy.app_id AND identity.client_id=policy.client_id AND identity.user_id=? AND identity.sequence=? ' +
      "AND identity.removed_at IS NULL AND EXISTS(SELECT 1 FROM json_each(identity.installations) WHERE json_extract(value,'$.id')=?))";
    const preference = preferred ? ' AND EXISTS(SELECT 1 FROM github_bot_defaults chosen WHERE chosen.owner=policy.owner ' +
      'AND chosen.app_id=policy.app_id AND chosen.client_id=policy.client_id AND chosen.user_id=? AND chosen.bot_id=policy.bot_id AND chosen.revision=?)' : '';
    return {sql:filter + identity + preference,args:[...args,senderId,target.link_revision,installationId,
      ...(preferred ? [senderId,target.default_revision] : [])]};
  }
  return {sql:filter + ' AND EXISTS(SELECT 1 FROM github_bot_members member WHERE member.owner=policy.owner ' +
    'AND member.app_id=policy.app_id AND member.client_id=policy.client_id AND member.bot_id=policy.bot_id ' +
    'AND member.installation_id=? AND member.user_id=? AND member.revision=? AND member.login IS NOT NULL)',
    args:[...args,installationId,senderId,target.member_revision]};
}
