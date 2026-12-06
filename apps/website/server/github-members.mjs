import { body, check, json } from './config.mjs';
import { all, first, random } from './storage.mjs';
import { authenticateConnectorHost } from './slack-host-proof.mjs';
import { pruneGitHubCommentDeliveries } from './github-comment-routing.mjs';

const githubId = /^[1-9][0-9]{0,19}$/;
const githubLogin = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const ownerScope = 'owner=? AND app_id=? AND client_id=?';
const memberScope = ownerScope + ' AND bot_id=? AND installation_id=?';

// An installation remains available while any of its author's active GitHub links can see it.
function available(owner, installation) {
  return 'EXISTS (SELECT 1 FROM github_account_links link JOIN json_each(link.installations) item ' +
    'WHERE link.owner=' + owner + '.owner AND link.app_id=' + owner + '.app_id AND link.client_id=' + owner + '.client_id ' +
    "AND link.removed_at IS NULL AND json_extract(item.value,'$.id')=" + installation + ') AND NOT EXISTS (' +
    'SELECT 1 FROM json_each(policy.excluded_installations) excluded WHERE excluded.value=' + installation + ')';
}
const activePolicy = 'policy.enabled=1 AND policy.sequence=(SELECT MAX(latest.sequence) FROM github_bot_policy_operations latest ' +
  'WHERE latest.owner=policy.owner AND latest.app_id=policy.app_id AND latest.client_id=policy.client_id AND latest.bot_id=policy.bot_id)';
const policyScope = 'policy.owner=? AND policy.app_id=? AND policy.client_id=? AND policy.bot_id=?';

export function pruneGitHubMembers(db, scope) {
  return db.prepare('UPDATE github_bot_members AS member SET login=NULL,revision=lower(hex(randomblob(32))) WHERE ' +
    ownerScope + ' AND login IS NOT NULL AND NOT EXISTS (' +
    'SELECT 1 FROM github_bot_policy_operations policy WHERE policy.owner=member.owner AND policy.app_id=member.app_id ' +
    'AND policy.client_id=member.client_id AND policy.bot_id=member.bot_id AND ' + activePolicy + ' AND ' +
    available('member', 'member.installation_id') + ')').bind(...scope);
}

async function findUser(login) {
  const response = await fetch('https://api.github.com/users/' + encodeURIComponent(login), {
    redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'Hetu-GitHub-Connector', 'x-github-api-version': '2022-11-28' },
  });
  if (response.status === 404) return null;
  check(response.ok, 'github_user_unavailable', 502);
  const user = await response.json();
  if (user.type !== 'User') return null;
  check(Number.isSafeInteger(user.id) && user.id > 0 && typeof user.login === 'string' && githubLogin.test(user.login),
    'github_user_unavailable', 502);
  return user.login.toLowerCase() === login.toLowerCase() ? { user_id: String(user.id), login: user.login } : null;
}

export async function githubMembers(env, session, client, botId, installationId, url) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const query = url.searchParams.get('q');
  check([...url.searchParams.keys()].every(key => key === 'q') && url.searchParams.getAll('q').length <= 1 &&
    (query === null || githubLogin.test(query)), 'invalid_input');
  const db = env.HETU_CLOUD_DB;
  const scope = [session.owner, client.appId, client.clientId, botId];
  const current = () => first(db, 'SELECT policy.revision FROM github_bot_policy_operations policy WHERE ' +
    policyScope + ' AND ' + activePolicy + ' AND ' + available('policy', '?'), ...scope, installationId, installationId);
  const policy = await current();
  check(policy, 'github_installation_unavailable', 409);
  const match = query ? await findUser(query) : null;
  const [members, previous] = await Promise.all([
    all(db, 'SELECT user_id,login,revision FROM github_bot_members WHERE ' + memberScope +
      ' AND login IS NOT NULL ORDER BY login COLLATE NOCASE,user_id LIMIT 100', ...scope, installationId),
    match && first(db, 'SELECT revision FROM github_bot_members WHERE ' + memberScope + ' AND user_id=?',
      ...scope, installationId, match.user_id),
  ]);
  check((await current())?.revision === policy.revision, 'github_member_changed', 409);
  if (match) match.revision = previous?.revision ?? null;
  return json({ installation_id: installationId, policy_revision: policy.revision, members, match });
}

export async function changeGitHubMember(request, env, session, client, botId, installationId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const input = await body(request, 1536);
  check(input && Object.keys(input).sort().join(',') === 'expected_revision,host_proof,login,operation_key,policy_revision,user_id' &&
    typeof input.operation_key === 'string' && /^[a-f0-9]{32}$/.test(input.operation_key) &&
    typeof input.user_id === 'string' && githubId.test(input.user_id) &&
    typeof input.policy_revision === 'string' && revisionPattern.test(input.policy_revision) &&
    (input.expected_revision === null || typeof input.expected_revision === 'string' && revisionPattern.test(input.expected_revision)) &&
    (input.login === null ? input.expected_revision !== null : typeof input.login === 'string' && githubLogin.test(input.login)),
  'invalid_input');
  const {operation_key: operation, user_id: user, policy_revision: policyRevision,
    expected_revision: expected, login} = input;
  const target = [botId, installationId, operation, user, policyRevision, expected, login];
  const host = await authenticateConnectorHost(env, session, input.host_proof, 'member', target, 'github');
  const db = env.HETU_CLOUD_DB;
  const scope = [session.owner, client.appId, client.clientId];
  const member = [...scope, botId, installationId, user];
  const operationScope = [...scope, operation];
  const read = () => first(db, 'SELECT * FROM github_bot_member_operations WHERE ' + ownerScope + ' AND operation_key=?', ...operationScope);
  const requestKey = JSON.stringify(target);
  const receipt = row => {
    check(row.host_key === host && row.request === requestKey, 'github_operation_conflict', 409);
    return json({ operation_key: operation, user_id: user, login: row.login, revision: row.revision });
  };
  const saved = await read();
  if (saved) return receipt(saved);
  const verified = login ? await findUser(login) : null;
  check(!login || verified?.user_id === user, 'github_member_changed', 409);
  const revision = random();
  await db.batch([
    db.prepare('INSERT INTO github_bot_member_operations (owner,app_id,client_id,operation_key,request,host_key,login,revision) ' +
      'SELECT ?,?,?,?,?,?,?,? FROM github_bot_policy_operations policy WHERE ' + policyScope +
      ' AND policy.revision=? AND policy.host_key=? AND ' + activePolicy + ' AND ' + available('policy', '?') +
      ' AND (SELECT revision FROM github_bot_members WHERE ' +
      memberScope + ' AND user_id=?) IS ? ' +
      (login ? 'AND (SELECT COUNT(*) FROM github_bot_members WHERE ' + memberScope + ' AND login IS NOT NULL)<100 ' +
        'AND NOT EXISTS (SELECT 1 FROM github_account_links WHERE ' + ownerScope + ' AND user_id=? AND removed_at IS NULL) ' : '') +
      'AND EXISTS (SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id WHERE d.id=? AND d.expires>unixepoch() AND s.expires>unixepoch()) ' +
      'ON CONFLICT(owner,app_id,client_id,operation_key) DO NOTHING')
      .bind(...operationScope, requestKey, host, verified?.login ?? null, revision,
        ...scope, botId, policyRevision, host, installationId, installationId, ...member, expected,
        ...(login ? [...scope,botId,installationId,...scope,user] : []), session.deviceID),
    db.prepare('INSERT INTO github_bot_members (owner,app_id,client_id,bot_id,installation_id,user_id,login,revision) ' +
      'SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM github_bot_member_operations WHERE ' + ownerScope +
      ' AND operation_key=? AND revision=?) ON CONFLICT(owner,app_id,client_id,bot_id,installation_id,user_id) DO UPDATE SET ' +
      'login=excluded.login,revision=excluded.revision')
      .bind(...member, verified?.login ?? null, revision, ...operationScope, revision),
    pruneGitHubCommentDeliveries(db,scope),
  ]);
  const settled = await read();
  check(settled, 'github_member_changed', 409);
  return receipt(settled);
}
