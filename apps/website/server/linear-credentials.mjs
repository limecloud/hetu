import { check, ServiceError } from './config.mjs';
import { first, random, run, seal, sha, unseal } from './storage.mjs';

const tokenUrl = 'https://api.linear.app/oauth/token';
export const linearRefreshAhead = 3600;
const refreshWindow = 30 * 60;
const scopes = { user: ['read'], app: ['read', 'app:mentionable', 'app:assignable'] };
const validToken = token => typeof token === 'string' && token.length > 0 && token.length <= 4096;
const currentTime = () => Math.floor(Date.now() / 1000);

export function linearClientId(env) {
  const id = env.HETU_LINEAR_CLIENT_ID;
  check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id), 'linear_unconfigured', 503);
  return id;
}

export function linearCredentials(env) {
  const secret = env.HETU_LINEAR_CLIENT_SECRET;
  check(typeof secret === 'string' && secret.length > 0, 'linear_unconfigured', 503);
  return { id: linearClientId(env), secret };
}

export function linearScopes(actor) {
  return scopes[actor];
}

export function readLinearTokens(tokens, actor) {
  check(tokens && typeof tokens === 'object', 'linear_oauth_refused', 400);
  const scope = Array.isArray(tokens.scope) ? tokens.scope
    : typeof tokens.scope === 'string' ? tokens.scope.split(/[\s,]+/) : [];
  check(typeof tokens.token_type === 'string' && tokens.token_type.toLowerCase() === 'bearer' &&
    validToken(tokens.access_token) && scope.every(value => typeof value === 'string') &&
    linearScopes(actor).every(value => scope.includes(value)), 'linear_oauth_refused', 400);
  if (actor === 'app') {
    check(validToken(tokens.refresh_token) && Number.isSafeInteger(tokens.expires_in) &&
      tokens.expires_in > 0 && tokens.expires_in <= 172800, 'linear_oauth_refused', 400);
  }
  return { ...tokens, scope };
}

export function exchangeLinearToken(params) {
  return fetch(tokenUrl, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams(params),
  });
}

export async function readLinearIdentity(accessToken) {
  const response = await fetch('https://api.linear.app/graphql', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'query HetuLinearIdentity { viewer { id name active app } organization { id name urlKey } }' }),
  });
  check(response.ok, 'linear_upstream_unavailable', 502);
  const { data, errors } = await response.json();
  check(!errors?.length, 'linear_identity_unavailable', 502);
  return { user: data?.viewer, workspace: data?.organization };
}

const refreshKey = 'client_id=? AND workspace_id=?';
const installed = 'SELECT client_id,workspace_id,app_user_id,credential_box FROM linear_app_installations WHERE ' + refreshKey;
const pendingInstall = "SELECT 1 FROM linear_oauth_flows pending WHERE pending.client_id=? " +
  "AND pending.workspace_id=? AND pending.actor='app' AND pending.phase='exchanging' AND pending.expires>unixepoch()";

export function writeLinearRefreshSchedule(db, clientId, workspaceId, credentialBox, refreshAt) {
  return db.prepare('INSERT INTO linear_app_refresh_schedule (client_id,workspace_id,refresh_at) ' +
    'SELECT client_id,workspace_id,? FROM linear_app_installations WHERE '+refreshKey+' AND credential_box=? ' +
    'ON CONFLICT(client_id,workspace_id) DO UPDATE SET refresh_at=excluded.refresh_at')
    .bind(refreshAt,clientId,workspaceId,credentialBox);
}

export async function linearInstallation(env, installation, force = false, refreshAheadSeconds = linearRefreshAhead) {
  const { client_id, workspace_id, app_user_id, credential_box } = installation;
  const db = env.HETU_CLOUD_DB, key = [client_id, workspace_id];
  const encryptionKey = env.HETU_CLOUD_ENCRYPTION_KEY;
  const original = await unseal(credential_box, encryptionKey);
  check(original.client_id === client_id && original.workspace_id === workspace_id &&
    original.app_user_id === app_user_id && validToken(original.access_token) &&
    Number.isSafeInteger(original.expires_at), 'linear_installation_unavailable', 409);
  const current = () => first(db, installed, ...key);
  const replacement = async () => {
    const latest = await current();
    check(latest?.app_user_id === app_user_id, 'linear_installation_unavailable', 409);
    if (latest.credential_box === credential_box) return null;
    const item = await unseal(latest.credential_box, encryptionKey);
    check(item.client_id === client_id && item.workspace_id === workspace_id &&
      item.app_user_id === app_user_id && validToken(item.access_token) &&
      item.expires_at > currentTime(), 'linear_installation_expired', 409);
    return { access_token: item.access_token, credential_box: latest.credential_box, expires_at: item.expires_at };
  };
  const stillUsable = original.expires_at > currentTime() && !force;
  const existing = { access_token: original.access_token, credential_box, expires_at: original.expires_at };
  if (stillUsable && (original.expires_at > currentTime() + refreshAheadSeconds || !validToken(original.refresh_token))) {
    return existing;
  }
  check(validToken(original.refresh_token), 'linear_installation_expired', 409);
  check(linearClientId(env) === client_id, 'linear_installation_unavailable', 409);

  const hash = await sha(credential_box);
  const attempt = random();
  const acquired = await run(db, 'INSERT INTO linear_app_refreshes ' +
    '(client_id,workspace_id,credential_sha256,attempt_id,started_at,lease_until,refused) ' +
    'SELECT client_id,workspace_id,?,?,unixepoch(),unixepoch()+24,0 FROM linear_app_installations WHERE ' +
    refreshKey + ' AND credential_box=? AND NOT EXISTS (' + pendingInstall + ') ' +
    'ON CONFLICT(client_id,workspace_id) DO UPDATE SET credential_sha256=excluded.credential_sha256,' +
    'attempt_id=excluded.attempt_id,lease_until=excluded.lease_until,refused=0,' +
    'started_at=CASE WHEN credential_sha256=excluded.credential_sha256 THEN started_at ELSE excluded.started_at END ' +
    'WHERE credential_sha256<>excluded.credential_sha256 OR ' +
    '(refused=0 AND lease_until<=unixepoch() AND started_at>unixepoch()-?)',
  hash, attempt, ...key, credential_box, ...key, refreshWindow);
  if (!acquired.meta.changes) {
    const newer = await replacement();
    if (newer) return newer;
    const pending = await first(db, 'SELECT credential_sha256,refused,started_at FROM linear_app_refreshes WHERE '+refreshKey, ...key);
    if (pending?.credential_sha256 === hash) {
      check(!pending.refused && pending.started_at + refreshWindow > currentTime(), 'linear_installation_expired', 409);
    }
    if (stillUsable && original.expires_at > currentTime()) return existing;
    throw new ServiceError('linear_refresh_pending', 503);
  }

  const ownsRefresh = refreshKey + ' AND attempt_id=? AND credential_sha256=?';
  try {
    const response = await exchangeLinearToken({
      client_id, grant_type: 'refresh_token', refresh_token: original.refresh_token,
    });
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      const payload = await response.json().catch(() => null);
      if (payload?.error === 'invalid_grant') {
        await run(db, 'UPDATE linear_app_refreshes SET refused=1,lease_until=0 WHERE '+ownsRefresh, ...key, attempt, hash);
        throw new ServiceError('linear_installation_expired', 409);
      }
    }
    check(response.ok, 'linear_upstream_unavailable', 502);
    const tokens = readLinearTokens(await response.json(), 'app');
    const expires = currentTime() + tokens.expires_in;
    const { user, workspace } = await readLinearIdentity(tokens.access_token);
    check(user?.id === app_user_id && user.active === true && user.app === true &&
      workspace?.id === workspace_id, 'linear_identity_unavailable', 502);
    const next = await seal({ client_id, workspace_id, app_user_id, access_token: tokens.access_token,
      refresh_token: tokens.refresh_token, scope: tokens.scope, expires_at: expires }, encryptionKey);
    const save = db.prepare('UPDATE linear_app_installations SET credential_box=? WHERE ' + refreshKey +
      ' AND credential_box=? AND EXISTS (SELECT 1 FROM linear_app_refreshes WHERE ' + ownsRefresh +
      ' AND lease_until>unixepoch())').bind(next, ...key, credential_box, ...key, attempt, hash);
    const [settled] = await db.batch([save,writeLinearRefreshSchedule(db,...key,next,expires-linearRefreshAhead)]);
    if (settled.meta.changes) return { access_token: tokens.access_token, credential_box: next, expires_at: expires };
    const newer = await replacement();
    check(newer, 'linear_refresh_pending', 503);
    return newer;
  } catch (error) {
    const newer = await replacement();
    if (newer) return newer;
    if (error instanceof ServiceError && error.code === 'linear_installation_expired') throw error;
    if (stillUsable && original.expires_at > currentTime()) return existing;
    throw new ServiceError('linear_refresh_pending', 503);
  } finally {
    await run(db, 'UPDATE linear_app_refreshes SET lease_until=unixepoch() WHERE '+ownsRefresh, ...key, attempt, hash);
  }
}
