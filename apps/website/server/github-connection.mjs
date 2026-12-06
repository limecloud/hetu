import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi';
import { body, check, json, ServiceError } from './config.mjs';
import { all, first, random, run, seal, unseal } from './storage.mjs';
import { changeGitHubPolicy, githubPolicy } from './github-policy.mjs';
import { changeGitHubDefault, githubDefaultChoices, pruneGitHubDefaults } from './github-default.mjs';
import { changeGitHubMember, githubMembers, pruneGitHubMembers } from './github-members.mjs';
import { pruneGitHubCommentDeliveries } from './github-comment-routing.mjs';

const callbackPath = '/api/hetu/connectors/github/callback';
const operationKey = /^[a-f0-9]{32}$/;
const githubId = /^[1-9][0-9]{0,19}$/;
const githubLogin = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const appSlug = /^[a-z0-9][a-z0-9-]{0,99}$/;
const repositoryName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const repositoryPageSize = 50;
const liveDevice = 'EXISTS (SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id ' +
  'WHERE d.id=github_oauth_flows.device_id AND d.expires>unixepoch() AND s.expires>unixepoch())';

export { credentials as githubCredentials };

function credentials(env) {
  const { HETU_GITHUB_APP_ID: appId, HETU_GITHUB_APP_SLUG: slug,
    HETU_GITHUB_CLIENT_ID: clientId, HETU_GITHUB_CLIENT_SECRET: secret } = env;
  return githubId.test(appId ?? '') && appSlug.test(slug ?? '') && clientId && secret
    ? { appId, slug, clientId, secret } : null;
}

function project(row) {
  const expired = row.expires <= Math.floor(Date.now() / 1000);
  const phase = expired && ['prepared', 'ready'].includes(row.phase) ? 'expired'
    : expired && row.phase === 'exchanging' ? 'unknown' : row.phase;
  return { operation_key: row.operation_key, phase, user_id: row.user_id, login: row.login,
    expected_user_id: row.expected_user_id };
}

export async function githubDirectory(env, session, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const client = credentials(env);
  if (!client) return json({ configured: false, accounts: [], operations: [] });
  const db = env.HETU_CLOUD_DB;
  const scope = [session.owner, client.appId, client.clientId];
  const [accounts, operations, policy, choices] = await Promise.all([
    all(db, 'SELECT link.user_id,link.login,link.installations,link.checked_at,link.sequence AS revision,' +
      'preferred.bot_id AS default_bot_id,preferred.revision AS default_revision FROM github_account_links link ' +
      'LEFT JOIN github_bot_defaults preferred ON preferred.owner=link.owner AND preferred.app_id=link.app_id ' +
      'AND preferred.client_id=link.client_id AND preferred.user_id=link.user_id ' +
      'WHERE link.owner=? AND link.app_id=? AND link.client_id=? AND link.removed_at IS NULL ' +
      'ORDER BY link.sequence LIMIT 100', ...scope),
    all(db, 'SELECT operation_key,phase,expires,user_id,login,expected_user_id FROM github_oauth_flows ' +
      'WHERE owner=? AND device_id=? AND bot_id=? AND app_id=? AND client_id=? ORDER BY rowid DESC LIMIT 20',
    session.owner, session.deviceID, botId, client.appId, client.clientId),
    githubPolicy(db, session.owner, client, botId),
    githubDefaultChoices(db, scope),
  ]);
  return json({ configured: true, mention: '@' + client.slug,
    install_url: 'https://github.com/apps/' + client.slug + '/installations/new',
    accounts: accounts.map(row => ({ ...row, default_choices: choices.filter(choice => choice.user_id === row.user_id)
      .map(choice => choice.bot_id), installations: JSON.parse(row.installations).map(installation => ({
      id: installation.id, account: installation.account, selection: installation.selection,
      repository_count: installation.repository_count ?? null,
    })) })),
    operations: operations.map(project), policy });
}

export async function githubPolicyRequest(request, env, session, botId) {
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  return changeGitHubPolicy(request, env, session, client, botId);
}

export async function githubDefaultRequest(request, env, session, botId) {
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  return changeGitHubDefault(request, env, session, client, botId);
}

export function githubMembersRequest(request, env, session, botId, installationId, url) {
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  return request.method === 'GET' ? githubMembers(env, session, client, botId, installationId, url)
    : changeGitHubMember(request, env, session, client, botId, installationId);
}

export async function githubRepositories(env, session, installationId, url) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  const {searchParams} = url;
  const user = searchParams.get('user_id'), revision = Number(searchParams.get('revision'));
  const offset = Number(searchParams.get('offset'));
  check([...searchParams.keys()].sort().join(',') === 'offset,revision,user_id' && githubId.test(user ?? '') &&
    /^[1-9][0-9]*$/.test(searchParams.get('revision') ?? '') && Number.isSafeInteger(revision) &&
    /^(0|[1-9][0-9]*)$/.test(searchParams.get('offset') ?? '') && Number.isSafeInteger(offset) &&
    offset % repositoryPageSize === 0, 'invalid_input');
  const row = await first(env.HETU_CLOUD_DB, 'SELECT installations FROM github_account_links ' +
    'WHERE owner=? AND app_id=? AND client_id=? AND user_id=? AND sequence=? AND removed_at IS NULL',
  session.owner, client.appId, client.clientId, user, revision);
  const installation = row && JSON.parse(row.installations).find(entry => entry.id === installationId);
  check(installation?.selection === 'selected' && Array.isArray(installation.repository_pages),
    'github_identity_changed', 409);
  const count = installation.repository_count;
  check(offset === 0 || offset < count, 'invalid_input');
  const repositories = count ? await unseal(installation.repository_pages[offset / repositoryPageSize],
    env.HETU_CLOUD_ENCRYPTION_KEY) : [];
  check(Array.isArray(repositories) && repositories.length === Math.min(repositoryPageSize, count - offset),
    'github_repository_unavailable', 502);
  return json({ user_id: user, installation_id: installationId, revision, offset,
    repositories, next_offset: offset + repositoryPageSize < count ? offset + repositoryPageSize : null });
}

export async function githubLink(request, env, config, session, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  const input = await body(request, 512);
  const user = input?.user_id ?? null;
  check(typeof input?.operation_key === 'string' && operationKey.test(input.operation_key) &&
    (Object.keys(input).length === 1 || Object.keys(input).length === 2 &&
      typeof user === 'string' && githubId.test(user)), 'invalid_input');
  const db = env.HETU_CLOUD_DB;
  const read = () => first(db, 'SELECT * FROM github_oauth_flows WHERE owner=? AND operation_key=?',
    session.owner, input.operation_key);
  let row = await read();
  if (!row) {
    if (user) {
      check(await first(db, 'SELECT user_id FROM github_account_links WHERE owner=? AND app_id=? AND client_id=? AND user_id=? AND removed_at IS NULL',
        session.owner, client.appId, client.clientId, user), 'github_identity_changed', 409);
    }
    await run(db, 'INSERT INTO github_oauth_flows (owner,operation_key,state,device_id,bot_id,app_id,client_id,' +
      "site_origin,expected_user_id,verifier_box,expires,phase) VALUES (?,?,?,?,?,?,?,?,?,?,unixepoch()+600,'prepared') " +
      'ON CONFLICT(owner,operation_key) DO NOTHING', session.owner, input.operation_key, random(),
    session.deviceID, botId, client.appId, client.clientId, config.site_origin, user,
    await seal(generateRandomCodeVerifier(), env.HETU_CLOUD_ENCRYPTION_KEY));
    row = await read();
  }
  check(row.device_id === session.deviceID && row.bot_id === botId && row.app_id === client.appId &&
    row.client_id === client.clientId && row.site_origin === config.site_origin && row.expected_user_id === user,
  'github_operation_conflict', 409);
  const result = project(row);
  if (result.phase !== 'prepared') return json(result);
  const verifier = await unseal(row.verifier_box, env.HETU_CLOUD_ENCRYPTION_KEY);
  const target = new URL('https://github.com/login/oauth/authorize');
  target.search = new URLSearchParams({
    client_id: client.clientId, redirect_uri: config.site_origin + callbackPath, state: row.state,
    code_challenge: await calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
  });
  return json({ ...result, authorization_url: target.href });
}

function resultPage(phase) {
  const messages = {
    ready: '请返回河图确认 GitHub 账号。',
    confirmed: 'GitHub 账号已关联。请返回河图。',
    refused: 'GitHub 授权未完成。请返回河图核对。',
    expired: 'GitHub 授权已过期。请返回河图。',
  };
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>GitHub 授权</title><p>' +
    (messages[phase] ?? 'GitHub 授权结果待核对。请返回河图。') + '</p></html>', { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff',
  } });
}

function numericId(value) {
  return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

async function selectedRepositories(get, installation, secret) {
  const repositories = new Map();
  let expected;
  for (let page = 1; ; page++) {
    const data = await get('/user/installations/' + installation.id + '/repositories?per_page=100&page=' + page);
    check(Number.isSafeInteger(data.total_count) && data.total_count >= 0 && data.total_count <= 5000 &&
      (expected === undefined || expected === data.total_count) && Array.isArray(data.repositories) &&
      data.repositories.length === Math.min(100, data.total_count - repositories.size), 'github_repository_unavailable', 502);
    expected = data.total_count;
    for (const repository of data.repositories) {
      const id = numericId(repository.id), name = repository.full_name;
      check(id && typeof name === 'string' && repositoryName.test(name) &&
        name.split('/')[0].toLowerCase() === installation.account.toLowerCase() && !repositories.has(id),
      'github_repository_unavailable', 502);
      repositories.set(id, name);
    }
    if (repositories.size === expected) break;
  }
  const names = [...repositories.values()].sort();
  check(new Set(names.map(name => name.toLowerCase())).size === names.length, 'github_repository_unavailable', 502);
  const pages = [];
  for (let offset = 0; offset < names.length; offset += repositoryPageSize) {
    pages.push(await seal(names.slice(offset, offset + repositoryPageSize), secret));
  }
  return { repository_count: names.length, repository_pages: pages };
}

async function githubIdentity(client, config, row, verifier, code, secret) {
  const exchange = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/json' },
    body: new URLSearchParams({ client_id: client.clientId, client_secret: client.secret,
      code, code_verifier: verifier, redirect_uri: config.site_origin + callbackPath }),
  });
  check(exchange.ok, 'github_upstream_unavailable', 502);
  const token = await exchange.json();
  check(!['bad_verification_code', 'access_denied'].includes(token.error), 'github_oauth_refused', 400);
  check(typeof token.access_token === 'string' && token.access_token.length <= 1024 &&
    /^[A-Za-z0-9_]+$/.test(token.access_token), 'github_upstream_unavailable', 502);
  async function get(path) {
    const response = await fetch('https://api.github.com' + path, {
      redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token.access_token,
        'x-github-api-version': '2022-11-28', 'user-agent': 'Hetu-GitHub-Connector' },
    });
    check(response.ok, 'github_upstream_unavailable', 502);
    return response.json();
  }
  const user = await get('/user');
  const id = numericId(user.id);
  check(id && typeof user.login === 'string' && githubLogin.test(user.login), 'github_upstream_unavailable', 502);
  check(!row.expected_user_id || row.expected_user_id === id, 'github_oauth_refused', 400);
  const page = await get('/user/installations?per_page=100');
  check(Array.isArray(page.installations) && page.installations.length <= 100 &&
    page.total_count === page.installations.length, 'github_upstream_unavailable', 502);
  const installations = page.installations
    .filter(entry => numericId(entry.app_id) === client.appId && entry.suspended_at === null)
    .map(entry => {
      const installationId = numericId(entry.id);
      check(installationId && typeof entry.account?.login === 'string' && githubLogin.test(entry.account.login) &&
        ['all', 'selected'].includes(entry.repository_selection), 'github_upstream_unavailable', 502);
      return { id: installationId, account: entry.account.login, selection: entry.repository_selection };
    });
  // Keep a failed catalog visibly unverified and let the same account recheck it.
  let snapshotBytes = 0;
  for (const installation of installations) {
    if (installation.selection !== 'selected') continue;
    const verified = await selectedRepositories(get, installation, secret).catch(() => null);
    if (!verified) continue;
    const bytes = verified.repository_pages.reduce((total, page) => total + page.length, 0);
    if (snapshotBytes + bytes <= 768 * 1024) {
      snapshotBytes += bytes;
      Object.assign(installation, verified);
    }
  }
  return { id, login: user.login, installations };
}

export async function finishGitHubLink(env, config, url) {
  const state = url.searchParams.get('state'), code = url.searchParams.get('code');
  const rejected = url.searchParams.has('error');
  check(url.searchParams.getAll('state').length === 1 && /^[a-f0-9]{64}$/.test(state ?? '') &&
    (rejected ? !url.searchParams.has('code') : url.searchParams.getAll('code').length === 1 &&
      code?.length > 0 && code.length <= 2048), 'invalid_input');
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  const db = env.HETU_CLOUD_DB;
  const row = await first(db, 'SELECT rowid AS sequence,* FROM github_oauth_flows WHERE state=?', state);
  check(row && row.site_origin === config.site_origin && row.app_id === client.appId &&
    row.client_id === client.clientId, 'github_oauth_expired', 409);
  if (project(row).phase !== 'prepared') return resultPage(project(row).phase);
  const next = rejected ? 'refused' : 'exchanging';
  const claim = await run(db, "UPDATE github_oauth_flows SET phase=?,verifier_box=NULL WHERE state=? AND phase='prepared' " +
    'AND expires>unixepoch() AND ' + liveDevice, next, state);
  if (!claim.meta.changes) return resultPage('unknown');
  if (rejected) return resultPage('refused');

  let profile;
  try {
    const secret = env.HETU_CLOUD_ENCRYPTION_KEY;
    profile = await githubIdentity(client, config, row, await unseal(row.verifier_box, secret), code, secret);
  } catch (error) {
    const phase = error instanceof ServiceError && error.code === 'github_oauth_refused' ? 'refused' : 'unknown';
    await run(db, "UPDATE github_oauth_flows SET phase=? WHERE state=? AND phase='exchanging'", phase, state);
    return resultPage(phase);
  }
  const completed = await run(db, "UPDATE github_oauth_flows SET phase='ready',user_id=?,login=?,installations=?,checked_at=unixepoch() " +
    "WHERE state=? AND phase='exchanging' AND expires>unixepoch() AND " + liveDevice +
    ' AND NOT EXISTS (SELECT 1 FROM github_account_links link WHERE link.owner=github_oauth_flows.owner ' +
    'AND link.app_id=github_oauth_flows.app_id AND link.client_id=github_oauth_flows.client_id ' +
    'AND link.user_id=? AND link.sequence>=github_oauth_flows.rowid)',
  profile.id, profile.login, JSON.stringify(profile.installations), state, profile.id);
  if (completed.meta.changes) return resultPage('ready');
  const replaced = await first(db, 'SELECT 1 AS replaced FROM github_account_links WHERE owner=? AND app_id=? AND client_id=? ' +
    'AND user_id=? AND sequence>=?', row.owner, row.app_id, row.client_id, profile.id, row.sequence);
  if (replaced) {
    await run(db, "UPDATE github_oauth_flows SET phase='refused' WHERE state=? AND phase='exchanging'", state);
  }
  return resultPage(replaced ? 'refused' : 'unknown');
}

export async function confirmGitHubLink(request, env, config, session, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  const input = await body(request, 512);
  check(input && Object.keys(input).length === 2 && typeof input.operation_key === 'string' &&
    operationKey.test(input.operation_key) && typeof input.user_id === 'string' && githubId.test(input.user_id), 'invalid_input');
  const db = env.HETU_CLOUD_DB;
  const where = 'owner=? AND operation_key=? AND device_id=? AND bot_id=? AND app_id=? AND client_id=? AND site_origin=? AND user_id=?';
  const args = [session.owner, input.operation_key, session.deviceID, botId, client.appId, client.clientId,
    config.site_origin, input.user_id];
  const ready = where + " AND phase='ready' AND expires>unixepoch() AND " + liveDevice;
  await db.batch([
    db.prepare('INSERT INTO github_account_links (owner,app_id,client_id,user_id,login,installations,checked_at,sequence) ' +
      'SELECT owner,app_id,client_id,user_id,login,installations,checked_at,rowid FROM github_oauth_flows WHERE ' + ready +
      ' ON CONFLICT(owner,app_id,client_id,user_id) DO UPDATE SET login=excluded.login,installations=excluded.installations,' +
      'checked_at=excluded.checked_at,sequence=excluded.sequence,removed_at=NULL ' +
      'WHERE excluded.sequence>github_account_links.sequence').bind(...args),
    db.prepare("UPDATE github_oauth_flows SET phase='confirmed',installations=NULL WHERE " + ready +
      ' AND EXISTS (SELECT 1 FROM github_account_links link WHERE link.owner=github_oauth_flows.owner ' +
      'AND link.app_id=github_oauth_flows.app_id AND link.client_id=github_oauth_flows.client_id ' +
      'AND link.user_id=github_oauth_flows.user_id AND link.sequence=github_oauth_flows.rowid AND link.removed_at IS NULL)').bind(...args),
    pruneGitHubDefaults(db, [session.owner, client.appId, client.clientId]),
    pruneGitHubMembers(db, [session.owner, client.appId, client.clientId]),
    pruneGitHubCommentDeliveries(db, [session.owner, client.appId, client.clientId]),
  ]);
  const row = await first(db, 'SELECT * FROM github_oauth_flows WHERE ' + where, ...args);
  check(row?.phase === 'confirmed', 'github_identity_changed', 409);
  return json(project(row));
}

export async function unlinkGitHub(request, env, session, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const client = credentials(env);
  check(client, 'github_unconfigured', 503);
  const input = await body(request, 512);
  check(input && Object.keys(input).length === 3 && typeof input.operation_key === 'string' &&
    operationKey.test(input.operation_key) && typeof input.user_id === 'string' && githubId.test(input.user_id) &&
    Number.isSafeInteger(input.revision) && input.revision > 0, 'invalid_input');
  const db = env.HETU_CLOUD_DB;
  const link = [session.owner, client.appId, client.clientId, input.user_id, input.revision];
  const current = 'owner=? AND app_id=? AND client_id=? AND user_id=? AND sequence=? AND removed_at IS NULL';
  const scope = 'owner=? AND operation_key=? AND device_id=? AND bot_id=? AND app_id=? AND client_id=? AND user_id=? AND revision=?';
  const receipt = [session.owner, input.operation_key, session.deviceID, botId, client.appId, client.clientId,
    input.user_id, input.revision];
  await db.batch([
    db.prepare('INSERT INTO github_unlink_receipts (owner,operation_key,device_id,bot_id,app_id,client_id,user_id,revision,removed_at) ' +
      'SELECT ?,?,?,?,?,?,?,?,unixepoch() FROM github_account_links WHERE ' + current +
      ' ON CONFLICT(owner,operation_key) DO NOTHING').bind(...receipt, ...link),
    db.prepare("UPDATE github_account_links SET installations='[]',removed_at=unixepoch(), " +
      'sequence=(SELECT MAX(rowid) FROM github_oauth_flows) WHERE ' + current +
      ' AND EXISTS (SELECT 1 FROM github_unlink_receipts WHERE ' + scope + ')').bind(...link, ...receipt),
    db.prepare("UPDATE github_oauth_flows SET phase='refused',installations=NULL,verifier_box=NULL " +
      "WHERE owner=? AND app_id=? AND client_id=? AND (user_id=? OR expected_user_id=?) AND phase IN ('prepared','exchanging','ready') " +
      'AND EXISTS (SELECT 1 FROM github_account_links link WHERE link.owner=github_oauth_flows.owner ' +
      'AND link.app_id=github_oauth_flows.app_id AND link.client_id=github_oauth_flows.client_id ' +
      'AND link.user_id=? AND link.sequence>=github_oauth_flows.rowid AND link.removed_at IS NOT NULL) ' +
      'AND EXISTS (SELECT 1 FROM github_unlink_receipts WHERE ' + scope + ')')
      .bind(session.owner, client.appId, client.clientId, input.user_id, input.user_id, input.user_id, ...receipt),
    pruneGitHubDefaults(db, [session.owner, client.appId, client.clientId]),
    pruneGitHubMembers(db, [session.owner, client.appId, client.clientId]),
    pruneGitHubCommentDeliveries(db, [session.owner, client.appId, client.clientId]),
  ]);
  const row = await first(db, 'SELECT operation_key,user_id,revision,removed_at FROM github_unlink_receipts WHERE ' + scope, ...receipt);
  check(row, 'github_identity_changed', 409);
  return json(row);
}
