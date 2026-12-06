import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi';
import { body, check, json, ServiceError } from './config.mjs';
import { all, first, random, run, seal, unseal } from './storage.mjs';
import { readPolicy, projectBotPolicy } from './linear-policy.mjs';
import { exchangeLinearToken, linearCredentials, linearRefreshAhead, linearScopes, readLinearIdentity, readLinearTokens,
  writeLinearRefreshSchedule } from './linear-credentials.mjs';

export { linearCredentials };

const callbackPath = '/api/hetu/connectors/linear/callback';
const operationKey = /^[a-f0-9]{32}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const liveDevice = 'EXISTS (SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id ' +
  'WHERE d.id=linear_oauth_flows.device_id AND d.expires>unixepoch() AND s.expires>unixepoch())';
const validFlow = "linear_oauth_flows.phase='exchanging' AND linear_oauth_flows.expires>unixepoch() AND " + liveDevice;
const notUnlinked = 'NOT EXISTS (SELECT 1 FROM linear_workspace_unlink_fences f ' +
  'WHERE f.owner=linear_oauth_flows.owner AND f.workspace_id=? ' +
  'AND COALESCE((SELECT sequence FROM linear_oauth_flow_order WHERE state=linear_oauth_flows.state),0)<=f.before_sequence)';

function projection(row) {
  const expired = row.expires <= Math.floor(Date.now() / 1000);
  const phase = expired && row.phase === 'prepared' ? 'expired'
    : expired && row.phase === 'exchanging' ? 'unknown' : row.phase;
  return {
    operation_key: row.operation_key,
    actor: row.actor,
    workspace_id: row.result_workspace_id ?? row.workspace_id,
    phase,
  };
}

function finishPage(phase) {
  const content = {
    completed: 'Linear 授权已完成。请返回河图刷新。',
    refused: 'Linear 授权未完成。请返回河图核对。',
    unknown: 'Linear 授权结果待核对。请返回河图查看。',
  };
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Linear 授权</title><p>' +
    content[phase] + '</p></html>', { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff',
  } });
}

export async function linearWorkspaces(env, session, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  if (!env.HETU_LINEAR_CLIENT_ID || !env.HETU_LINEAR_CLIENT_SECRET) {
    return json({ configured: false, workspaces: [], operations: [] });
  }
  const { id } = linearCredentials(env);
  const db = env.HETU_CLOUD_DB;
  const workspaces = await all(db, 'SELECT l.workspace_id,l.workspace_name,l.workspace_key,l.user_id,l.user_name,' +
    'i.app_user_id,p.revision,p.configuration FROM linear_workspace_links l LEFT JOIN linear_app_installations i ' +
    'ON i.client_id=? AND i.workspace_id=l.workspace_id LEFT JOIN linear_workspace_policies p ' +
    'ON p.client_id=? AND p.owner=l.owner AND p.workspace_id=l.workspace_id ' +
    'WHERE l.owner=? ORDER BY l.workspace_name,l.workspace_id LIMIT 100',
  id, id, session.owner);
  const operations = await all(db, 'SELECT operation_key,actor,workspace_id,phase,expires,result_workspace_id ' +
    'FROM linear_oauth_flows WHERE owner=? AND device_id=? AND bot_id=? AND client_id=? ' +
    'ORDER BY rowid DESC LIMIT 20', session.owner, session.deviceID, botId, id);
  return json({ configured: true, workspaces: workspaces.map(({configuration, revision, ...workspace}) => ({
    ...workspace, ...projectBotPolicy(readPolicy(configuration), workspace.app_user_id, botId, revision),
  })), operations: operations.map(projection) });
}

export async function beginLinearOAuth(request, env, config, session, botId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const client = linearCredentials(env);
  const input = await body(request, 512);
  check(input && typeof input.operation_key === 'string' && operationKey.test(input.operation_key) &&
    (input.actor === 'user' && Object.keys(input).length === 2 ||
      input.actor === 'app' && Object.keys(input).length === 3 && typeof input.workspace_id === 'string' &&
      uuid.test(input.workspace_id)), 'invalid_input');
  const db = env.HETU_CLOUD_DB;
  const workspace = input.workspace_id ?? null;
  const read = () => first(db, 'SELECT * FROM linear_oauth_flows WHERE owner=? AND operation_key=?',
    session.owner, input.operation_key);
  let saved = await read();
  if (!saved) {
    if (workspace) {
      const linked = await first(db, 'SELECT workspace_id FROM linear_workspace_links WHERE owner=? AND workspace_id=?',
        session.owner, workspace);
      check(linked, 'linear_workspace_unlinked', 409);
    }
    const verifier = generateRandomCodeVerifier();
    const state = random();
    const box = await seal(verifier, env.HETU_CLOUD_ENCRYPTION_KEY);
    await db.batch([
      db.prepare('INSERT INTO linear_oauth_flows (owner,operation_key,state,device_id,bot_id,client_id,site_origin,' +
        "actor,workspace_id,verifier_box,expires,phase) VALUES (?,?,?,?,?,?,?,?,?,?,unixepoch()+600,'prepared') " +
        'ON CONFLICT(owner,operation_key) DO NOTHING')
        .bind(session.owner, input.operation_key, state, session.deviceID,
          botId, client.id, config.site_origin, input.actor, workspace, box),
      db.prepare('INSERT INTO linear_oauth_flow_order (state) SELECT state FROM linear_oauth_flows WHERE state=?')
        .bind(state),
    ]);
    saved = await read();
  }
  check(saved.device_id === session.deviceID && saved.bot_id === botId && saved.actor === input.actor &&
    saved.workspace_id === workspace && saved.client_id === client.id && saved.site_origin === config.site_origin,
  'linear_operation_conflict', 409);
  const result = projection(saved);
  if (result.phase !== 'prepared') return json(result);
  const verifier = await unseal(saved.verifier_box, env.HETU_CLOUD_ENCRYPTION_KEY);
  const target = new URL('https://linear.app/oauth/authorize');
  target.search = new URLSearchParams({
    client_id: client.id, redirect_uri: config.site_origin + callbackPath, response_type: 'code',
    scope: linearScopes(saved.actor).join(','), actor: saved.actor, state: saved.state, prompt: 'consent',
    code_challenge: await calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
  });
  return json({ ...result, authorization_url: target.href });
}

async function linearIdentity(client, config, row, verifier, code) {
  const response = await exchangeLinearToken({
    client_id: client.id, client_secret: client.secret, code, grant_type: 'authorization_code',
    redirect_uri: config.site_origin + callbackPath, code_verifier: verifier,
  });
  check(response.status !== 400 && response.status !== 401 && response.status !== 403, 'linear_oauth_refused', 400);
  check(response.ok, 'linear_upstream_unavailable', 502);
  const tokens = readLinearTokens(await response.json(), row.actor);
  const { user, workspace } = await readLinearIdentity(tokens.access_token);
  check(typeof user?.id === 'string' && uuid.test(user.id) &&
    typeof workspace?.id === 'string' && uuid.test(workspace.id) &&
    [user.name, workspace.name, workspace.urlKey].every(value => typeof value === 'string' && value.length <= 200) &&
    workspace.name.length > 0 && workspace.urlKey.length > 0, 'linear_identity_unavailable', 502);
  check(user.active === true && user.app === (row.actor === 'app') &&
    (!row.workspace_id || workspace.id === row.workspace_id), 'linear_oauth_refused', 400);
  return { user, workspace, tokens };
}

export async function finishLinearOAuth(env, config, url) {
  const state = url.searchParams.get('state'), code = url.searchParams.get('code');
  const rejected = url.searchParams.has('error');
  check(url.searchParams.getAll('state').length === 1 && /^[a-f0-9]{64}$/.test(state ?? '') &&
    (rejected ? url.searchParams.getAll('error').length === 1 && !code
      : url.searchParams.getAll('code').length === 1 && code?.length > 0 && code.length <= 2048), 'invalid_input');
  const client = linearCredentials(env);
  const db = env.HETU_CLOUD_DB;
  const read = () => first(db, 'SELECT * FROM linear_oauth_flows WHERE state=?', state);
  const row = await read();
  check(row && row.site_origin === config.site_origin && row.client_id === client.id, 'linear_oauth_expired', 409);
  if (row.phase !== 'prepared') {
    return finishPage(row.phase === 'exchanging' ? 'unknown' : row.phase);
  }
  const claimed = await run(db, "UPDATE linear_oauth_flows SET phase='exchanging',verifier_box=NULL " +
    "WHERE state=? AND phase='prepared' AND expires>unixepoch() AND " + liveDevice +
    " AND (workspace_id IS NULL OR " + notUnlinked + ")" +
    " AND (actor='user' OR NOT EXISTS (SELECT 1 FROM linear_oauth_flows pending WHERE pending.phase='exchanging'" +
    " AND pending.expires>unixepoch() AND pending.client_id=linear_oauth_flows.client_id" +
    " AND pending.workspace_id=linear_oauth_flows.workspace_id AND pending.actor='app')" +
    " AND NOT EXISTS (SELECT 1 FROM linear_app_refreshes refresh WHERE refresh.client_id=linear_oauth_flows.client_id" +
    " AND refresh.workspace_id=linear_oauth_flows.workspace_id AND refresh.lease_until>unixepoch()))", state, row.workspace_id);
  if (!claimed.meta.changes) {
    const latest = await read();
    check(latest && latest.phase !== 'prepared', 'linear_oauth_unavailable', 409);
    return finishPage(latest.phase === 'exchanging' ? 'unknown' : latest.phase);
  }
  try {
    check(!rejected, 'linear_oauth_refused', 400);
    const verifier = await unseal(row.verifier_box, env.HETU_CLOUD_ENCRYPTION_KEY);
    const { user, workspace, tokens } = await linearIdentity(client, config, row, verifier, code);
    const eligible = 'FROM linear_oauth_flows WHERE state=? AND ' + validFlow + ' AND ' + notUnlinked;
    let save;
    let identityMatch;
    let schedule;
    if (row.actor === 'user') {
      save = db.prepare('INSERT INTO linear_workspace_links (owner,workspace_id,workspace_name,workspace_key,user_id,user_name) ' +
        'SELECT owner,?,?,?,?,? ' + eligible + ' ON CONFLICT(owner,workspace_id) DO UPDATE SET ' +
        'workspace_name=excluded.workspace_name,workspace_key=excluded.workspace_key,user_name=excluded.user_name ' +
        'WHERE linear_workspace_links.user_id=excluded.user_id')
        .bind(workspace.id, workspace.name, workspace.urlKey, user.id, user.name, state, workspace.id);
      identityMatch = db.prepare("UPDATE linear_oauth_flows SET phase='completed',result_workspace_id=? " +
        'WHERE state=? AND ' + validFlow + ' AND ' + notUnlinked + ' AND EXISTS (SELECT 1 FROM linear_workspace_links l ' +
        'WHERE l.owner=linear_oauth_flows.owner AND l.workspace_id=? AND l.user_id=?)')
        .bind(workspace.id, state, workspace.id, workspace.id, user.id);
    } else {
      const expires = Math.floor(Date.now() / 1000) + tokens.expires_in;
      const credential = await seal({
        client_id: client.id, workspace_id: workspace.id, app_user_id: user.id,
        access_token: tokens.access_token, refresh_token: tokens.refresh_token,
        scope: tokens.scope, expires_at: expires,
      }, env.HETU_CLOUD_ENCRYPTION_KEY);
      const linked = 'EXISTS (SELECT 1 FROM linear_workspace_links l WHERE l.owner=linear_oauth_flows.owner ' +
        'AND l.workspace_id=linear_oauth_flows.workspace_id)';
      save = db.prepare('INSERT INTO linear_app_installations (client_id,workspace_id,app_user_id,credential_box,installed_at) ' +
        'SELECT client_id,workspace_id,?,?,unixepoch() ' + eligible + ' AND ' + linked +
        ' ON CONFLICT(client_id,workspace_id) DO UPDATE SET app_user_id=excluded.app_user_id,' +
        'credential_box=excluded.credential_box,installed_at=excluded.installed_at')
        .bind(user.id, credential, state, workspace.id);
      identityMatch = db.prepare("UPDATE linear_oauth_flows SET phase='completed',result_workspace_id=workspace_id " +
        'WHERE state=? AND ' + validFlow + ' AND ' + notUnlinked + ' AND ' + linked)
        .bind(state, workspace.id);
      schedule = writeLinearRefreshSchedule(db,client.id,workspace.id,credential,expires-linearRefreshAhead);
    }
    const [, settled] = await db.batch(schedule ? [save,identityMatch,schedule] : [save,identityMatch]);
    if (!settled.meta.changes) throw new ServiceError('linear_oauth_refused');
  } catch (error) {
    const phase = error instanceof ServiceError && error.code === 'linear_oauth_refused' ? 'refused' : 'unknown';
    await run(db, "UPDATE linear_oauth_flows SET phase=? WHERE state=? AND phase='exchanging'", phase, state);
  }
  return finishPage((await read()).phase);
}
