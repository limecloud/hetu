import { body, check, json } from './config.mjs';
import { all, first, random } from './storage.mjs';
import { authenticateConnectorHost } from './slack-host-proof.mjs';

const ownerScope = 'owner=? AND app_id=? AND client_id=?';
const visibleInstallation = 'EXISTS (SELECT 1 FROM json_each(link.installations) AS installation ' +
  'WHERE NOT EXISTS (SELECT 1 FROM json_each(policy.excluded_installations) AS excluded ' +
    "WHERE excluded.value=json_extract(installation.value,'$.id')))";
const currentPolicy = 'policy.sequence=(SELECT MAX(latest.sequence) FROM github_bot_policy_operations latest ' +
  'WHERE latest.owner=policy.owner AND latest.app_id=policy.app_id AND latest.client_id=policy.client_id AND latest.bot_id=policy.bot_id)';
const linkedPolicy = 'policy.owner=link.owner AND policy.app_id=link.app_id AND policy.client_id=link.client_id';
const eligiblePolicy = linkedPolicy + ' AND policy.enabled=1 AND ' + currentPolicy + ' AND ' + visibleInstallation;

export function githubDefaultChoices(db, scope) {
  return all(db, 'SELECT link.user_id,policy.bot_id FROM github_account_links link JOIN github_bot_policy_operations policy ON ' +
    eligiblePolicy + ' WHERE link.owner=? AND link.app_id=? AND link.client_id=? AND link.removed_at IS NULL ' +
    'ORDER BY link.user_id,policy.bot_id', ...scope);
}

export function pruneGitHubDefaults(db, scope) {
  return db.prepare('UPDATE github_bot_defaults SET bot_id=NULL,revision=lower(hex(randomblob(32))) WHERE ' +
    ownerScope + ' AND bot_id IS NOT NULL AND NOT EXISTS (' +
    'SELECT 1 FROM github_account_links link JOIN github_bot_policy_operations policy ON ' + eligiblePolicy +
    ' WHERE link.owner=github_bot_defaults.owner AND link.app_id=github_bot_defaults.app_id ' +
    'AND link.client_id=github_bot_defaults.client_id AND link.user_id=github_bot_defaults.user_id ' +
    'AND policy.bot_id=github_bot_defaults.bot_id AND link.removed_at IS NULL)').bind(...scope);
}

export async function changeGitHubDefault(request, env, session, client, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const input = await body(request, 1536);
  check(input && Object.keys(input).sort().join(',') === 'bot_id,expected_revision,host_proof,link_revision,operation_key,user_id' &&
    typeof input.operation_key === 'string' && /^[a-f0-9]{32}$/.test(input.operation_key) &&
    typeof input.user_id === 'string' && /^[1-9][0-9]{0,19}$/.test(input.user_id) &&
    Number.isSafeInteger(input.link_revision) && input.link_revision > 0 &&
    (input.expected_revision === null || typeof input.expected_revision === 'string' && /^[a-f0-9]{64}$/.test(input.expected_revision)) &&
    (input.bot_id === null || input.bot_id === botId), 'invalid_input');
  const {operation_key: operation, user_id: user, link_revision: linkRevision,
    expected_revision: expected, bot_id: target} = input;
  const host = await authenticateConnectorHost(env, session, input.host_proof, 'default',
    [botId, operation, user, linkRevision, expected, target], 'github');
  const db = env.HETU_CLOUD_DB;
  const scope = [session.owner, client.appId, client.clientId];
  const identity = [...scope, user];
  const operationScope = [...scope, operation];
  const read = () => first(db, 'SELECT * FROM github_bot_default_operations WHERE ' + ownerScope + ' AND operation_key=?', ...operationScope);
  const result = row => {
    check(row.user_id === user && row.link_revision === linkRevision && row.expected_revision === expected &&
      row.target_bot === target && row.request_bot === botId && row.host_key === host, 'github_operation_conflict', 409);
    return json({ operation_key: operation, user_id: user, bot_id: row.target_bot,
      revision: row.revision });
  };
  const saved = await read();
  if (saved) return result(saved);
  const revision = random();
  const accepted = 'SELECT 1 FROM github_bot_default_operations WHERE ' + ownerScope + ' AND operation_key=? AND revision=?';
  const write = db.prepare('INSERT INTO github_bot_defaults (owner,app_id,client_id,user_id,bot_id,revision) ' +
    'SELECT ?,?,?,?,?,? WHERE EXISTS (' + accepted + ') ON CONFLICT(owner,app_id,client_id,user_id) DO UPDATE SET ' +
    'bot_id=excluded.bot_id,revision=excluded.revision').bind(...identity, target, revision, ...operationScope, revision);
  await db.batch([
    db.prepare('INSERT INTO github_bot_default_operations (owner,app_id,client_id,operation_key,user_id,link_revision,' +
      'expected_revision,target_bot,request_bot,host_key,revision) SELECT ?,?,?,?,?,?,?,?,?,?,? FROM github_account_links link ' +
      'WHERE link.owner=? AND link.app_id=? AND link.client_id=? AND link.user_id=? AND link.sequence=? AND link.removed_at IS NULL ' +
      'AND (SELECT revision FROM github_bot_defaults WHERE ' + ownerScope + ' AND user_id=?) IS ? ' +
      'AND EXISTS (SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id WHERE d.id=? AND d.expires>unixepoch() AND s.expires>unixepoch()) ' +
      (target ? 'AND EXISTS (SELECT 1 FROM github_bot_policy_operations policy WHERE ' + eligiblePolicy +
        ' AND policy.bot_id=? AND policy.host_key=?) ' : '') + 'ON CONFLICT(owner,app_id,client_id,operation_key) DO NOTHING')
      .bind(...operationScope, user, linkRevision, expected, target, botId, host, revision, ...identity, linkRevision,
        ...identity, expected, session.deviceID, ...(target ? [target, host] : [])),
    write,
  ]);
  const settled = await read();
  check(settled, 'github_default_changed', 409);
  return result(settled);
}
