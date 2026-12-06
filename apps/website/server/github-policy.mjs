import { body, check, json } from './config.mjs';
import { all, first, random } from './storage.mjs';
import { authenticateConnectorHost } from './slack-host-proof.mjs';
import { pruneGitHubDefaults } from './github-default.mjs';
import { pruneGitHubMembers } from './github-members.mjs';
import { githubPublicHandle, githubPublicHandlePattern, pruneGitHubCommentDeliveries } from './github-comment-routing.mjs';

const actions = ['enable', 'disable', 'remove_installation', 'restore_installation','set_handle'];
const empty = { revision: null, enabled: false, excluded_installations: [] };
const currentPolicy = 'SELECT * FROM github_bot_policy_operations WHERE owner=? AND app_id=? AND client_id=? AND bot_id=? ORDER BY sequence DESC LIMIT 1';
const accountsQuery = 'SELECT sequence,installations FROM github_account_links WHERE owner=? AND app_id=? AND client_id=? ' +
  'AND removed_at IS NULL ORDER BY sequence';

function state(row) {
  return row ? {
    revision: row.revision,
    enabled: row.enabled === 1,
    excluded_installations: JSON.parse(row.excluded_installations),
  } : empty;
}

export async function githubPolicy(db, owner, client, botId) {
  const scope = [owner,client.appId,client.clientId,botId];
  const [policy,alias] = await Promise.all([
    first(db,currentPolicy,...scope),
    first(db,'SELECT handle FROM github_bot_handles WHERE owner=? AND app_id=? AND client_id=? AND bot_id=?',...scope),
  ]);
  return {...state(policy),handle:alias?.handle ?? null,public_handle:await githubPublicHandle(client,owner,botId)};
}

export async function changeGitHubPolicy(request, env, session, client, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const input = await body(request, 1536);
  const setHandle = input?.action === 'set_handle';
  const fields = setHandle ? 'action,expected_revision,handle,host_proof,installation_id,operation_key'
    : 'action,expected_revision,host_proof,installation_id,operation_key';
  check(input && Object.keys(input).sort().join(',') === fields &&
    typeof input.operation_key === 'string' && /^[a-f0-9]{32}$/.test(input.operation_key) &&
    (input.expected_revision === null ||
      typeof input.expected_revision === 'string' && /^[a-f0-9]{64}$/.test(input.expected_revision)) &&
    actions.includes(input.action) && (input.action.endsWith('_installation')
      ? typeof input.installation_id === 'string' && /^[1-9][0-9]{0,19}$/.test(input.installation_id)
      : input.installation_id === null) &&
    (!setHandle || typeof input.handle === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(input.handle)), 'invalid_input');
  const {action, expected_revision: expected, installation_id: installationId, operation_key: operation} = input;
  const host = await authenticateConnectorHost(env, session, input.host_proof, 'policy',
    [botId, action, operation, expected, installationId, ...(setHandle ? [input.handle] : [])], 'github');
  const db = env.HETU_CLOUD_DB;
  const accountScope = [session.owner, client.appId, client.clientId];
  const scope = [...accountScope, botId];
  const readReceipt = () => first(db, 'SELECT * FROM github_bot_policy_operations WHERE owner=? AND app_id=? AND client_id=? AND operation_key=?',
    ...accountScope, operation);
  const receipt = async row => {
    check(row.bot_id === botId && row.action === action && row.expected_revision === expected &&
      row.installation_id === installationId && row.host_key === host, 'github_operation_conflict', 409);
    const savedHandle = setHandle && await first(db,'SELECT handle FROM github_bot_handle_operations WHERE revision=?',row.revision);
    check(!setHandle || savedHandle?.handle === input.handle, 'github_operation_conflict', 409);
    return json({operation_key:operation,...state(row),...(setHandle?{handle:savedHandle.handle}:{})});
  };
  const saved = await readReceipt();
  if (saved) return receipt(saved);
  const [current, accounts] = await Promise.all([first(db, currentPolicy, ...scope), all(db, accountsQuery, ...accountScope)]);
  const before = state(current);
  if (before.revision !== expected) {
    const original = await readReceipt();
    if (original) return receipt(original);
    check(false, 'github_policy_changed', 409);
  }
  check(!current || current.host_key === host, 'github_host_bound', 409);
  if (setHandle) check(!githubPublicHandlePattern.test(input.handle),'github_reserved_handle',409);
  const available = new Set(accounts.flatMap(account => JSON.parse(account.installations).map(entry => entry.id)));
  let enabled = before.enabled;
  const excluded = new Set(before.excluded_installations);
  if (action === 'enable') {
    check(available.size, 'github_installation_unavailable', 409);
    enabled = true;
  } else if (action === 'disable') {
    enabled = false;
    excluded.clear();
  } else if (setHandle) {
    check(enabled,'github_installation_unavailable',409);
  } else {
    check(enabled && available.has(installationId), 'github_installation_unavailable', 409);
    if (action === 'restore_installation') excluded.delete(installationId);
    else excluded.add(installationId);
    if (![...available].some(id => !excluded.has(id))) {
      enabled = false;
      excluded.clear();
    }
  }
  check(excluded.size <= 1000, 'github_installation_unavailable', 409);
  const revision = random();
  const sequenceList = accounts.map(account => account.sequence).join(',');
  const save = db.prepare('INSERT INTO github_bot_policy_operations (owner,app_id,client_id,bot_id,operation_key,revision,' +
    'expected_revision,action,installation_id,host_key,enabled,excluded_installations) SELECT ?,?,?,?,?,?,?,?,?,?,?,? ' +
    'WHERE (SELECT revision FROM github_bot_policy_operations WHERE owner=? AND app_id=? AND client_id=? AND bot_id=? ' +
    'ORDER BY sequence DESC LIMIT 1) IS ? AND COALESCE((SELECT group_concat(sequence) FROM (' + accountsQuery + ")), '')=? " +
    'AND EXISTS (SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id ' +
    'WHERE d.id=? AND d.expires>unixepoch() AND s.expires>unixepoch()) ' +
    (setHandle ? 'AND NOT EXISTS(SELECT 1 FROM github_bot_handles WHERE owner=? AND app_id=? AND client_id=? AND handle=? AND bot_id<>?) ' : '') +
    'ON CONFLICT(owner,app_id,client_id,operation_key) DO NOTHING')
    .bind(...scope, operation, revision, expected, action, installationId, host, enabled ? 1 : 0, JSON.stringify([...excluded].sort()),
      ...scope, expected, ...accountScope, sequenceList, session.deviceID,
      ...(setHandle ? [...accountScope,input.handle,botId] : []));
  const statements=[save,pruneGitHubDefaults(db,accountScope),pruneGitHubMembers(db,accountScope),
    pruneGitHubCommentDeliveries(db,accountScope)];
  if (setHandle) {
    statements.push(db.prepare('INSERT INTO github_bot_handle_operations(revision,handle) SELECT ?,? WHERE EXISTS ('+
      'SELECT 1 FROM github_bot_policy_operations WHERE owner=? AND app_id=? AND client_id=? AND operation_key=? AND revision=?)')
      .bind(revision,input.handle,...accountScope,operation,revision));
    statements.push(db.prepare('INSERT INTO github_bot_handles (owner,app_id,client_id,bot_id,handle) ' +
      'SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM github_bot_handle_operations WHERE revision=?) ' +
      'ON CONFLICT(owner,app_id,client_id,bot_id) DO UPDATE SET handle=excluded.handle')
      .bind(...scope,input.handle,revision));
  }
  await db.batch(statements);
  const result = await readReceipt();
  check(result, 'github_policy_changed', 409);
  return receipt(result);
}
