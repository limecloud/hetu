import { body, check, json, ServiceError, textBody } from './config.mjs';
import { all, first, random, run, seal, sha, unseal } from './storage.mjs';
import { authenticateSlackHost } from './slack-host-proof.mjs';
import { observeSlackReply, slackReply } from './slack-replies.mjs';
import { managedSlackApps, setupSlackApp, slackBotScopes as questionScopes, slackPath as pathBase, slackSetupOperations } from './slack-app-setup.mjs';
import { activeSlackConnection, slackConnectionKey } from './slack-connection.mjs';

const now = () => Math.floor(Date.now() / 1000);
const identity = /^[a-f0-9]{64}$/;
const botIdentity = /^bot_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const slackWorkspace = /^[TE][A-Z0-9]{2,31}$/;
const slackPerson = /^[UW][A-Z0-9]{2,31}$/;
const slackApp = /^A[A-Z0-9]{2,31}$/;
const slackClient = /^[0-9]+\.[0-9]+$/;

function dedicatedSlackApps(env) {
  if (!env.HETU_SLACK_BOT_APPS) return [];
  let apps;
  try { apps = JSON.parse(env.HETU_SLACK_BOT_APPS); }
  catch { throw new ServiceError('slack_unconfigured', 503); }
  check(Array.isArray(apps) && apps.every(entry => entry && identity.test(entry.owner) &&
    botIdentity.test(entry.bot_id) && slackWorkspace.test(entry.workspace_id) &&
    typeof entry.workspace_name === 'string' && entry.workspace_name.trim() && entry.workspace_name.length <= 200 &&
    slackApp.test(entry.app_id) && entry.app_id !== env.HETU_SLACK_APP_ID && slackClient.test(entry.client_id) &&
    typeof entry.client_secret === 'string' && entry.client_secret.length >= 16 &&
    typeof entry.signing_secret === 'string' && entry.signing_secret.length >= 16), 'slack_unconfigured', 503);
  check(new Set(apps.map(entry => entry.app_id)).size === apps.length &&
    new Set(apps.map(entry => [entry.owner, entry.bot_id, entry.workspace_id].join('/'))).size === apps.length,
    'slack_unconfigured', 503);
  return apps;
}

async function appsFor(env, owner, botId=null) {
  const registered = dedicatedSlackApps(env).filter(entry=>entry.owner===owner && (!botId || entry.bot_id===botId));
  const managed = await managedSlackApps(env,{owner,botId});
  const keys = new Set(registered.map(entry=>`${entry.bot_id}/${entry.workspace_id}`));
  return [...registered,...managed.filter(entry=>!keys.has(`${entry.bot_id}/${entry.workspace_id}`))];
}
async function eventApp(env, appId) {
  return dedicatedSlackApps(env).find(entry=>entry.app_id===appId)
    ?? (await managedSlackApps(env,{appId,verification:true}))[0];
}
export function provisionSlackApp(request, env, config, session, botId) {
  check(botIdentity.test(botId),'invalid_input');
  const registered=dedicatedSlackApps(env).filter(entry=>entry.owner===session.owner&&entry.bot_id===botId);
  return setupSlackApp(request,env,config,session,botId,workspace=>registered.some(entry=>entry.workspace_id===workspace));
}
const dedicatedConfig = app => ({appId:app.app_id,clientId:app.client_id,
  clientSecret:app.client_secret,signingSecret:app.signing_secret});

function slackConfig(env) {
  const {HETU_SLACK_APP_ID:appId,HETU_SLACK_CLIENT_ID:clientId,
    HETU_SLACK_CLIENT_SECRET:clientSecret,HETU_SLACK_SIGNING_SECRET:signingSecret} = env;
  check(slackApp.test(appId) && slackClient.test(clientId) &&
    typeof clientSecret === 'string' && clientSecret.length >= 16 &&
    typeof signingSecret === 'string' && signingSecret.length >= 16, 'slack_unconfigured', 503);
  return { appId, clientId, clientSecret, signingSecret };
}

async function rejectSlackInstall(db, state) {
  await db.batch([
    db.prepare(`DELETE FROM slack_install_disconnect_fences WHERE state IN (
      SELECT state FROM slack_bot_installs WHERE state=? AND phase='exchanging')`).bind(state),
    db.prepare(`DELETE FROM slack_install_hosts WHERE state IN (
      SELECT state FROM slack_bot_installs WHERE state=? AND phase='exchanging')`).bind(state),
    db.prepare(`DELETE FROM slack_bot_install_targets WHERE state IN (
      SELECT state FROM slack_bot_installs WHERE state=? AND phase='exchanging')`).bind(state),
    db.prepare("DELETE FROM slack_bot_installs WHERE state=? AND phase='exchanging'").bind(state)
  ]);
  throw new ServiceError('slack_install_failed', 502);
}

export async function beginSlackInstall(request, env, config, session, botId) {
  check(session.deviceID && botIdentity.test(botId), 'desktop_connection_required', 403);
  const input = request.body ? await body(request, 512) : {};
  check(input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(key => ['workspace_id','host_proof'].includes(key)) &&
    (input.workspace_id === undefined || slackWorkspace.test(input.workspace_id)), 'invalid_input');
  const apps = await appsFor(env, session.owner, botId);
  const workspace = input.workspace_id;
  const app = workspace ? apps.find(entry => entry.workspace_id === workspace) : apps.length === 1 ? apps[0] : undefined;
  check(!workspace || app, 'slack_workspace_not_configured', 404);
  check(app || apps.length === 0, 'slack_workspace_required');
  check(input.host_proof === undefined || app, 'slack_workspace_required');
  const publicKey = input.host_proof === undefined ? null :
    await authenticateSlackHost(env, session, input.host_proof, 'install', [botId,app.workspace_id]);
  const slack = app ? dedicatedConfig(app) : slackConfig(env);
  let state = random();
  const db = env.HETU_CLOUD_DB;
  const started = now();
  const activeTarget = `FROM slack_bot_installs s JOIN slack_bot_install_targets t ON t.state=s.state
    WHERE s.owner=? AND s.bot_id=? AND t.workspace_id=? AND s.phase!='connected' AND s.expires>?
      AND NOT EXISTS (SELECT 1 FROM slack_connector_disconnects d JOIN bot_slack_connectors c ON c.id=d.connector_id
        WHERE c.owner=s.owner AND c.bot_id=s.bot_id AND c.workspace_id=t.workspace_id
          AND d.sequence>COALESCE((SELECT sequence FROM slack_install_disconnect_fences WHERE state=s.state),0))`;
  const startedInstall = db.prepare(`INSERT INTO slack_bot_installs(state,owner,device_id,bot_id,site_origin,expires,phase)
    SELECT ?,?,?,?,?,?,'prepared' WHERE
    (SELECT count(*) FROM slack_bot_installs WHERE owner=? AND phase!='connected')<10
    AND (? IS NULL OR NOT EXISTS (SELECT 1 ${activeTarget}))`).bind(
    state, session.owner, session.deviceID, botId, config.site_origin, started + 600, session.owner,
    app?.workspace_id ?? null, session.owner, botId, app?.workspace_id ?? null, started);
  const statements = [
    db.prepare('DELETE FROM slack_install_disconnect_fences WHERE state IN (SELECT state FROM slack_bot_installs WHERE expires<=?)').bind(started),
    db.prepare('DELETE FROM slack_bot_install_targets WHERE state IN (SELECT state FROM slack_bot_installs WHERE expires<=?)').bind(started),
    db.prepare('DELETE FROM slack_install_hosts WHERE state IN (SELECT state FROM slack_bot_installs WHERE expires<=?)').bind(started),
    db.prepare('DELETE FROM slack_bot_installs WHERE expires<=?').bind(started),
    startedInstall,
    db.prepare(`INSERT INTO slack_install_disconnect_fences(state,sequence)
      SELECT ?,COALESCE(MAX(sequence),0) FROM slack_connector_disconnects
      HAVING EXISTS (SELECT 1 FROM slack_bot_installs WHERE state=?)`).bind(state,state)
  ];
  if (app) statements.push(db.prepare(`INSERT INTO slack_bot_install_targets(state,app_id,client_id,workspace_id)
    SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM slack_bot_installs WHERE state=?)`)
    .bind(state, slack.appId, slack.clientId, app.workspace_id, state));
  if (publicKey) statements.push(db.prepare(`INSERT INTO slack_install_hosts(state,public_key)
    SELECT ?,? WHERE EXISTS (SELECT 1 FROM slack_bot_installs WHERE state=?)`).bind(state,publicKey,state));
  const [, , , , saved] = await db.batch(statements);
  if (!saved.meta.changes) {
    const pending = app && await first(db, `SELECT s.state,s.device_id,s.phase,t.app_id,t.client_id,
      (SELECT public_key FROM slack_install_hosts WHERE state=s.state) AS public_key ${activeTarget}`,
      session.owner, botId, app.workspace_id, started);
    check(pending, 'connection_capacity_reached', 429);
    check(pending.device_id === session.deviceID && pending.phase === 'prepared' &&
      pending.app_id === slack.appId && pending.client_id === slack.clientId &&
      pending.public_key === publicKey, 'slack_install_in_progress', 409);
    state = pending.state;
  }
  const target = new URL('https://slack.com/oauth/v2/authorize');
  target.search = new URLSearchParams({client_id:slack.clientId,scope:app ? questionScopes.join(',') : 'commands',state,
    ...(app ? {team:app.workspace_id} : {}),
    redirect_uri:config.site_origin+pathBase+'/callback'}).toString();
  return json({authorization_url:target.toString()}, 201);
}

export async function finishSlackInstall(env, config, url) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  check(identity.test(state) && typeof code === 'string' && code.length > 0 && code.length <= 512 &&
    url.searchParams.getAll('state').length === 1 && url.searchParams.getAll('code').length === 1,
    'slack_install_invalid');
  const db = env.HETU_CLOUD_DB;
  const current = now();
  const original = await first(db, `SELECT s.owner,s.bot_id,s.phase,t.app_id,t.client_id,t.workspace_id
    FROM slack_bot_installs s LEFT JOIN slack_bot_install_targets t ON t.state=s.state
    WHERE s.state=? AND s.site_origin=? AND s.expires>?`, state, config.site_origin, current);
  check(original, 'slack_install_expired', 409);
  if (original.phase === 'connected') {
    // A settled callback acknowledges only its original installation.
    return json({status:'connected'});
  }
  const app = original.app_id && (await appsFor(env, original.owner, original.bot_id)).find(entry =>
    entry.app_id === original.app_id && entry.workspace_id === original.workspace_id && entry.client_id === original.client_id);
  check(!original.app_id || app, 'slack_install_expired', 409);
  const slack = app ? dedicatedConfig(app) : slackConfig(env);
  const install = await first(db, `UPDATE slack_bot_installs SET phase='exchanging'
    WHERE state=? AND site_origin=? AND phase='prepared' AND expires>? AND EXISTS (
      SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id
      WHERE d.id=slack_bot_installs.device_id AND d.expires>? AND s.expires>?
    ) AND NOT EXISTS (SELECT 1 FROM slack_bot_install_targets t
      JOIN bot_slack_connectors c ON c.workspace_id=t.workspace_id
      JOIN slack_connector_disconnects d ON d.connector_id=c.id
      WHERE t.state=slack_bot_installs.state AND c.owner=slack_bot_installs.owner AND c.bot_id=slack_bot_installs.bot_id
        AND d.sequence>COALESCE((SELECT sequence FROM slack_install_disconnect_fences WHERE state=t.state),0))
    RETURNING owner,bot_id`, state, config.site_origin, current, current, current);
  if (!install) {
    const previous = await first(db, "SELECT state FROM slack_bot_installs WHERE state=? AND site_origin=? AND phase='connected' AND expires>?",
      state, config.site_origin, current);
    check(previous, 'slack_install_expired', 409);
    return json({status:'connected'});
  }
  const response = await fetch('https://slack.com/api/oauth.v2.access', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
    body:new URLSearchParams({client_id:slack.clientId,client_secret:slack.clientSecret,code,
      redirect_uri:config.site_origin+pathBase+'/callback'})
  });
  check(response.ok, 'slack_install_failed', 502);
  const result = await response.json();
  const validInstall = result?.ok === true && result.app_id === slack.appId && !result.is_enterprise_install &&
    typeof result.scope === 'string' && result.scope.split(',').includes('commands') &&
    slackWorkspace.test(result.team?.id) && typeof result.team?.name === 'string' &&
    result.team.name.length <= 200;
  if (!validInstall) await rejectSlackInstall(db, state);
  let tokenBox;
  if (app) {
    const scopes = new Set(result.scope.split(','));
    const usableCredential = result.team.id === app.workspace_id && slackPerson.test(result.bot_user_id) &&
      result.token_type === 'bot' && typeof result.access_token === 'string' &&
      /^xoxb-[A-Za-z0-9-]{8,512}$/.test(result.access_token) && !result.refresh_token &&
      scopes.size === questionScopes.length && questionScopes.every(scope => scopes.has(scope));
    if (!usableCredential) await rejectSlackInstall(db, state);
    tokenBox = await seal({token:result.access_token,app_id:app.app_id,workspace_id:app.workspace_id,
      bot_id:install.bot_id,owner:install.owner,bot_user_id:result.bot_user_id}, env.HETU_CLOUD_ENCRYPTION_KEY);
  }
  const committed = now();
  const statements = [
    db.prepare(`UPDATE slack_bot_installs SET phase='connected'
      WHERE state=? AND phase='exchanging' AND expires>? AND EXISTS (
        SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id
        WHERE d.id=slack_bot_installs.device_id AND d.expires>? AND s.expires>?
      ) AND NOT EXISTS (SELECT 1 FROM slack_connector_disconnects d
        JOIN bot_slack_connectors c ON c.id=d.connector_id
        WHERE c.owner=slack_bot_installs.owner AND c.bot_id=slack_bot_installs.bot_id AND c.workspace_id=?
          AND d.sequence>COALESCE((SELECT sequence FROM slack_install_disconnect_fences WHERE state=?),0))`)
      .bind(state, committed, committed, committed,result.team.id,state),
    db.prepare(`INSERT INTO bot_slack_connectors(id,owner,bot_id,workspace_id,workspace_name,created_at)
      SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slack_bot_installs WHERE state=? AND phase='connected')
      ON CONFLICT(owner,bot_id,workspace_id) DO UPDATE SET workspace_name=excluded.workspace_name`
    ).bind(random(), install.owner, install.bot_id, result.team.id, result.team.name, committed, state),
    db.prepare(`INSERT INTO slack_connector_generations(connector_id,connection_key,connected_at)
      SELECT c.id,?,? FROM bot_slack_connectors c WHERE c.owner=? AND c.bot_id=? AND c.workspace_id=?
      AND EXISTS (SELECT 1 FROM slack_bot_installs WHERE state=? AND phase='connected')
      AND NOT (${activeSlackConnection})
      ON CONFLICT(connector_id) DO UPDATE SET connection_key=excluded.connection_key,connected_at=excluded.connected_at`)
      .bind(random(),committed,install.owner,install.bot_id,result.team.id,state)
  ];
  if (app) statements.push(db.prepare(`INSERT INTO bot_slack_app_installations
    (connector_id,app_id,workspace_id,bot_user_id,token_box,installed_at)
    SELECT id,?,workspace_id,?,?,? FROM bot_slack_connectors
    WHERE owner=? AND bot_id=? AND workspace_id=?
      AND EXISTS (SELECT 1 FROM slack_bot_installs WHERE state=? AND phase='connected')
    ON CONFLICT(connector_id) DO UPDATE SET app_id=excluded.app_id,bot_user_id=excluded.bot_user_id,
      token_box=excluded.token_box,installed_at=excluded.installed_at`)
    .bind(app.app_id,result.bot_user_id,tokenBox,committed,install.owner,install.bot_id,app.workspace_id,state));
  if (app) statements.push(db.prepare(`INSERT INTO slack_connector_hosts(connector_id,app_id,public_key)
    SELECT c.id,?,h.public_key FROM bot_slack_connectors c JOIN slack_install_hosts h ON h.state=?
    WHERE c.owner=? AND c.bot_id=? AND c.workspace_id=?
      AND EXISTS (SELECT 1 FROM slack_bot_installs WHERE state=? AND phase='connected')
    ON CONFLICT(connector_id) DO UPDATE SET app_id=excluded.app_id,public_key=excluded.public_key
    WHERE slack_connector_hosts.app_id!=excluded.app_id OR slack_connector_hosts.public_key!=excluded.public_key`)
    .bind(app.app_id,state,install.owner,install.bot_id,app.workspace_id,state));
  const [saved] = await db.batch(statements);
  check(saved.meta.changes === 1, 'slack_install_expired', 409);
  return json({status:'connected'});
}

export async function listSlackConnectors(env, session, botId) {
  check(session.deviceID && botIdentity.test(botId), 'desktop_connection_required', 403);
  const connected = await all(env.HETU_CLOUD_DB, `SELECT id,workspace_id,workspace_name,${slackConnectionKey} AS connection_key
    FROM bot_slack_connectors c WHERE owner=? AND bot_id=? AND ${activeSlackConnection}
    ORDER BY workspace_name,id LIMIT 100`, session.owner, botId);
  const connectors = connected.map(({connection_key,...row})=>connection_key===row.id?row:{...row,connection_key});
  const [apps,setup_operations] = await Promise.all([appsFor(env,session.owner,botId),slackSetupOperations(env,session.owner,botId)]);
  const setup = setup_operations.length ? {setup_operations} : {};
  if (!apps.length) return json({connectors,...setup});
  const installed = await all(env.HETU_CLOUD_DB, `SELECT c.workspace_id,i.app_id
    FROM bot_slack_connectors c JOIN bot_slack_app_installations i ON i.connector_id=c.id
    WHERE c.owner=? AND c.bot_id=?`, session.owner, botId);
  const install_options = apps.map(entry => ({
    workspace_id:entry.workspace_id,
    workspace_name:connectors.find(link=>link.workspace_id===entry.workspace_id)?.workspace_name ?? entry.workspace_name,
    installed:installed.some(link => link.workspace_id === entry.workspace_id && link.app_id === entry.app_id)
  }));
  return json({connectors,install_options,...setup});
}

async function readSlackRequest(request, contentType, maxBytes) {
  const timestamp = request.headers.get('x-slack-request-timestamp');
  const signature = request.headers.get('x-slack-signature');
  const current = now();
  check(/^\d{10}$/.test(timestamp) && Math.abs(current - Number(timestamp)) <= 300 &&
    /^v0=[a-f0-9]{64}$/.test(signature), 'invalid_slack_signature', 401);
  check(request.headers.get('content-type')?.split(';')[0] === contentType, 'invalid_content_type', 415);
  let raw;
  try { raw = await textBody(request, maxBytes); }
  catch (error) { if (error instanceof ServiceError) throw error; throw new ServiceError('invalid_input'); }
  return {timestamp,signature,current,raw};
}

async function verifySlackRequest({timestamp,signature,raw}, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  const bytes = Uint8Array.from(signature.slice(3).match(/../g), pair => Number.parseInt(pair, 16));
  check(await crypto.subtle.verify('HMAC', key, bytes, encoder.encode(`v0:${timestamp}:${raw}`)), 'invalid_slack_signature', 401);
}

export async function receiveSlackEvents(request, env, appId) {
  const app = await eventApp(env, appId);
  check(app, 'connector_not_found', 404);
  const signed = await readSlackRequest(request, 'application/json', 65536);
  await verifySlackRequest(signed, app.signing_secret);
  let envelope;
  try { envelope = JSON.parse(signed.raw); }
  catch { throw new ServiceError('invalid_json'); }
  if (envelope?.type === 'url_verification') {
    check(typeof envelope.challenge === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(envelope.challenge), 'invalid_input');
    return json({challenge:envelope.challenge});
  }

  check(envelope?.type === 'event_callback' && envelope.api_app_id === appId && envelope.team_id === app.workspace_id &&
    /^Ev[A-Z0-9]{3,64}$/.test(envelope.event_id) && Number.isSafeInteger(envelope.event_time) &&
    envelope.event_time <= signed.current + 30, 'invalid_input');
  const event = envelope.event;
  if (event?.type === 'message_metadata_posted') {
    await observeSlackReply(env, app, event);
    return json({ok:true});
  }
  const direct = event?.type === 'message' && event.channel_type === 'im';
  const mention = event?.type === 'app_mention';
  const expires = envelope.event_time + 300;
  const acknowledged = () => json({ok:true});
  if ((!direct && !mention) || event.bot_id || event.bot_profile || event.subtype || expires <= signed.current) return acknowledged();
  const time = /^\d{10}\.\d{6}$/;
  check(slackPerson.test(event.user) && /^[CDG][A-Z0-9]{2,31}$/.test(event.channel) &&
    time.test(event.ts) && (event.thread_ts === undefined || time.test(event.thread_ts)) &&
    typeof event.text === 'string' && new TextEncoder().encode(event.text).length <= 8192, 'invalid_input');

  const id = await sha(JSON.stringify([appId,envelope.event_id]));
  const db = env.HETU_CLOUD_DB;
  const installed = await first(db, `SELECT c.id,i.bot_user_id,${slackConnectionKey} AS connection_key
    FROM bot_slack_connectors c
    JOIN bot_slack_app_installations i ON i.connector_id=c.id
    WHERE c.owner=? AND c.bot_id=? AND c.workspace_id=? AND i.app_id=? AND ${activeSlackConnection}
      AND ?>COALESCE((SELECT connected_at FROM slack_connector_generations WHERE connector_id=c.id),0)`,
    app.owner, app.bot_id, app.workspace_id, appId,envelope.event_time);
  if (!installed || event.user === installed.bot_user_id) return acknowledged();
  const message = mention ? event.text.replaceAll(`<@${installed.bot_user_id}>`, '').trim() : event.text;
  const messageBox = await seal({event_id:envelope.event_id,app_id:appId,workspace_id:app.workspace_id,
    bot_user_id:installed.bot_user_id,requester_id:event.user,connector_id:installed.id,channel_id:event.channel,
    message_ts:event.ts,thread_ts:event.thread_ts ?? (mention ? event.ts : null),direct,text:message},
    env.HETU_CLOUD_ENCRYPTION_KEY);
  await db.batch([
    db.prepare('DELETE FROM slack_question_deliveries WHERE expires_at<=?').bind(signed.current),
    db.prepare(`INSERT INTO slack_question_deliveries(id,connector_id,app_id,grant_id,message_box,expires_at)
      SELECT ?,i.connector_id,i.app_id,r.id,CASE WHEN r.id IS NOT NULL THEN ? END,?
      FROM bot_slack_app_installations i JOIN bot_slack_connectors c ON c.id=i.connector_id
      LEFT JOIN bot_access_requests r ON r.connector_id=i.connector_id AND r.requester_id=?
        AND r.decision='granted' AND r.applied_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM bot_access_revocations WHERE request_id=r.id)
      WHERE i.connector_id=? AND i.app_id=? AND i.bot_user_id=? AND unixepoch()<?
        AND ${slackConnectionKey}=? AND ${activeSlackConnection}
      ON CONFLICT(id) DO NOTHING`)
      .bind(id,messageBox,expires,event.user,installed.id,appId,installed.bot_user_id,expires,installed.connection_key)
  ]);
  return acknowledged();
}

const deliverySource = `FROM slack_question_deliveries d
  JOIN bot_slack_connectors c ON c.id=d.connector_id
  JOIN bot_slack_app_installations i ON i.connector_id=c.id AND i.app_id=d.app_id
  JOIN slack_connector_hosts h ON h.connector_id=c.id AND h.app_id=i.app_id
  JOIN bot_access_requests r ON r.id=d.grant_id AND r.connector_id=c.id
  LEFT JOIN slack_delivery_receipts receipt ON receipt.delivery_id=d.id
  WHERE c.owner=? AND h.public_key=? AND d.message_box IS NOT NULL
    AND d.expires_at>unixepoch() AND r.decision='granted' AND r.applied_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM bot_access_revocations WHERE request_id=r.id)
    AND (receipt.public_key IS NULL OR receipt.public_key=h.public_key)
    AND ${activeSlackConnection}`;

const deliveryProjection = `SELECT d.id,d.connector_id,d.app_id,d.grant_id,c.bot_id,c.workspace_id,${slackConnectionKey} AS connection_key,
  i.bot_user_id,r.requester_id,r.decided_at,d.expires_at`;

export async function slackDeliveries(request, env, session, id, action) {
  const apps = await appsFor(env,session.owner);
  const provisioned = delivery => apps.some(app => app.app_id === delivery.app_id &&
    app.bot_id === delivery.bot_id && app.workspace_id === delivery.workspace_id);
  if (['reply', 'reply-status', 'authorize'].includes(action)) {
    return slackReply(request, env, session, id, action, provisioned);
  }
  const input = await body(request, 2048);
  check(input && Object.keys(input).length === 1 && input.proof, 'invalid_input');
  const publicKey = await authenticateSlackHost(env, session, input.proof, action ?? 'list', id ?? null);
  const db = env.HETU_CLOUD_DB;
  if (!id) {
    const rows = await all(db, deliveryProjection + ` ${deliverySource}
      AND receipt.received_at IS NULL ORDER BY d.expires_at,d.id LIMIT 20`, session.owner, publicKey);
    return json({deliveries:rows.filter(provisioned)});
  }
  const receivedReceipt = () => first(db, `SELECT delivery_id AS id,received_at FROM slack_delivery_receipts
    WHERE delivery_id=? AND owner=? AND public_key=? AND received_at IS NOT NULL`, id, session.owner, publicKey);
  if (action === 'received') {
    const received = await receivedReceipt();
    // A settled pickup remains readable even if the pending payload has expired or been cleared.
    if (received) return json(received);
  }
  const read = () => first(db, deliveryProjection + `,d.message_box,receipt.claimed_at,receipt.received_at ${deliverySource} AND d.id=?`,
    session.owner, publicKey, id);
  const original = await read();
  check(original && provisioned(original), 'slack_delivery_unavailable', 404);
  if (action === 'claim') {
    const {message_box:box,...metadata} = original;
    const message = await unseal(box, env.HETU_CLOUD_ENCRYPTION_KEY);
    check(message.connector_id === metadata.connector_id && message.app_id === metadata.app_id &&
      message.workspace_id === metadata.workspace_id && message.bot_user_id === metadata.bot_user_id &&
      message.requester_id === metadata.requester_id && await sha(JSON.stringify([message.app_id,message.event_id])) === id &&
      /^[CDG][A-Z0-9]{2,31}$/.test(message.channel_id) &&
      (message.thread_ts === null || /^\d{10}\.\d{6}$/.test(message.thread_ts)),
      'slack_delivery_corrupt', 503);
    await db.batch([
      db.prepare(`INSERT INTO slack_delivery_receipts(delivery_id,owner,public_key,claimed_at)
        SELECT d.id,c.owner,h.public_key,unixepoch() ${deliverySource} AND d.id=? AND d.message_box=?
        ON CONFLICT(delivery_id) DO NOTHING`).bind(session.owner,publicKey,id,box),
      db.prepare(`INSERT INTO slack_delivery_routes(delivery_id,connector_id,app_id,bot_user_id,grant_id,channel_id,thread_ts,expires_at)
        SELECT d.id,c.id,i.app_id,i.bot_user_id,r.id,?,?,d.expires_at ${deliverySource}
        AND d.id=? AND d.message_box=? AND receipt.owner=c.owner AND receipt.public_key=h.public_key
        ON CONFLICT(delivery_id) DO NOTHING`).bind(message.channel_id,message.thread_ts,session.owner,publicKey,id,box)
    ]);
    const delivery = await read();
    check(delivery && delivery.claimed_at !== null && delivery.message_box === box, 'slack_delivery_unavailable', 404);
    return json({delivery:{...metadata,claimed_at:delivery.claimed_at,received_at:delivery.received_at,message}});
  }
  await run(db, `UPDATE slack_delivery_receipts SET received_at=unixepoch()
    WHERE delivery_id=? AND owner=? AND public_key=? AND received_at IS NULL
      AND EXISTS (SELECT 1 FROM slack_delivery_routes WHERE delivery_id=?)
      AND EXISTS (SELECT 1 ${deliverySource} AND d.id=?)`, id, session.owner, publicKey, id, session.owner, publicKey, id);
  const received = await receivedReceipt();
  check(received, 'slack_delivery_unavailable', 404);
  return json(received);
}

export async function receiveSlackAccessRequest(request, env) {
  const signed = await readSlackRequest(request, 'application/x-www-form-urlencoded', 8192);
  const {timestamp,current,raw} = signed;
  const form = new URLSearchParams(raw);
  const appId = form.get('api_app_id');
  const workspaceId = form.get('team_id');
  check(form.getAll('api_app_id').length === 1 && slackApp.test(appId), 'invalid_input');
  const app = appId === env.HETU_SLACK_APP_ID ? undefined : await eventApp(env,appId);
  const dedicated = app?.workspace_id === workspaceId ? app : undefined;
  check(dedicated || appId === env.HETU_SLACK_APP_ID, 'invalid_slack_signature', 401);
  const slack = dedicated ? dedicatedConfig(dedicated) : slackConfig(env);
  await verifySlackRequest(signed, slack.signingSecret);
  const personId = form.get('user_id');
  const connectionKey = form.get('text')?.trim();
  const trigger = form.get('trigger_id');
  check(['team_id','user_id','text','trigger_id','command','api_app_id'].every(field => form.getAll(field).length === 1) &&
    form.get('api_app_id') === slack.appId && form.get('command') === '/hetu-access' &&
    slackWorkspace.test(workspaceId) && slackPerson.test(personId) && identity.test(connectionKey) &&
    typeof trigger === 'string' && trigger.length > 0 && trigger.length <= 160, 'invalid_input');
  const db = env.HETU_CLOUD_DB;
  const connector = await first(db, `SELECT c.id,c.owner,c.bot_id,i.app_id FROM bot_slack_connectors c
    LEFT JOIN bot_slack_app_installations i ON i.connector_id=c.id
    WHERE ${slackConnectionKey}=? AND c.workspace_id=? AND ${activeSlackConnection}`, connectionKey,workspaceId);
  check(connector && (dedicated ?
    connector.app_id === appId && connector.owner === dedicated.owner && connector.bot_id === dedicated.bot_id :
    connector.app_id === null), 'connector_not_found', 404);
  const connectorId = connector.id;
  const sourceEvent = await sha(JSON.stringify([workspaceId, trigger]));
  const receipt = random();
  // A request suppressed while another is pending remains acknowledged even if the owner later declines.
  await db.batch([
    db.prepare('DELETE FROM slack_access_events WHERE expires<=?').bind(current),
    db.prepare('INSERT INTO slack_access_events(id,receipt,expires) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING')
      .bind(sourceEvent, receipt, Number(timestamp) + 301),
    db.prepare(`INSERT INTO bot_access_requests(id,connector_id,requester_id,created_at,expires_at,source_event)
      SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slack_access_events WHERE id=? AND receipt=?)
        AND EXISTS (SELECT 1 FROM bot_slack_connectors c LEFT JOIN bot_slack_app_installations i ON i.connector_id=c.id
          WHERE c.id=? AND i.app_id IS ? AND ${slackConnectionKey}=? AND ${activeSlackConnection})
        AND NOT EXISTS (SELECT 1 FROM bot_access_requests r WHERE r.connector_id=? AND r.requester_id=?
          AND (r.decision='granted' OR r.decision IS NULL AND r.expires_at>?)
          AND NOT EXISTS (SELECT 1 FROM bot_access_revocations WHERE request_id=r.id)
          AND NOT EXISTS (SELECT 1 FROM slack_disconnected_requests WHERE request_id=r.id))
      ON CONFLICT(source_event) DO NOTHING`)
      .bind(receipt, connectorId, personId, current, current + 7 * 86400, sourceEvent, sourceEvent, receipt,
        connectorId, dedicated?.app_id ?? null, connectionKey,connectorId,personId,current),
    db.prepare(`INSERT INTO slack_access_request_generations(request_id,connection_key)
      SELECT id,? FROM bot_access_requests WHERE id=? AND connector_id=? ON CONFLICT(request_id) DO NOTHING`)
      .bind(connectionKey,receipt,connectorId)
  ]);
  return json({response_type:'ephemeral',text:'访问申请已登记，可由 Bot 的所有者查看。'});
}

const projection = `SELECT r.id,c.bot_id,c.id AS connector_id,'slack' AS source,c.workspace_id,c.workspace_name,
  r.requester_id,r.created_at,r.expires_at,r.decision,r.decided_at,r.applied_at,v.revoked_at,
  COALESCE(g.connection_key,c.id) AS connection_key,removed.disconnected_at
  FROM bot_access_requests r JOIN bot_slack_connectors c ON c.id=r.connector_id
  LEFT JOIN slack_access_request_generations g ON g.request_id=r.id
  LEFT JOIN slack_disconnected_requests removed ON removed.request_id=r.id
  LEFT JOIN bot_access_revocations v ON v.request_id=r.id`;

export async function listBotAccessMembers(request, env, session) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const params = new URL(request.url).searchParams;
  const botId = params.get('bot_id');
  const after = params.get('after');
  check(params.getAll('bot_id').length === 1 && botIdentity.test(botId) &&
    params.getAll('after').length <= 1 && (after === null || identity.test(after)), 'invalid_input');
  const members = await all(env.HETU_CLOUD_DB, projection + ` WHERE c.owner=? AND c.bot_id=?
    AND r.decision='granted' AND v.request_id IS NULL AND removed.request_id IS NULL
    AND ${activeSlackConnection} AND r.id>? ORDER BY r.id LIMIT 101`,
    session.owner, botId, after ?? '');
  const hasMore = members.length > 100;
  if (hasMore) members.pop();
  return json({members,next_after:hasMore ? members.at(-1).id : null});
}

export async function botAccess(request, env, session, requestId, operation) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const db = env.HETU_CLOUD_DB;
  const params = new URL(request.url).searchParams;
  const botId = params.get('bot_id');
  check(params.getAll('bot_id').length <= 1 && (botId === null || botIdentity.test(botId)), 'invalid_input');
  if (!requestId) {
    const requests = await all(db, projection + ` WHERE c.owner=? AND
      (? IS NULL OR c.bot_id=?) AND v.request_id IS NULL AND removed.request_id IS NULL
      AND ${activeSlackConnection} AND
      (r.decision IS NULL AND r.expires_at>? OR r.decision='granted' AND r.applied_at IS NULL)
      ORDER BY r.created_at DESC,r.id DESC LIMIT 100`, session.owner, botId, botId, now());
    return json({requests});
  }
  const currentRequest = () => first(db, projection + ' WHERE r.id=? AND c.owner=? AND (? IS NULL OR c.bot_id=?)',
    requestId, session.owner, botId, botId);
  if (operation === 'revoke') {
    check(botId, 'invalid_input');
    await db.batch([
      db.prepare(`INSERT INTO bot_access_revocations(request_id,revoked_at)
        SELECT r.id,? FROM bot_access_requests r JOIN bot_slack_connectors c ON c.id=r.connector_id
        WHERE r.id=? AND c.owner=? AND c.bot_id=? AND r.decision='granted'
        ON CONFLICT(request_id) DO NOTHING`).bind(now(), requestId, session.owner, botId),
      db.prepare(`UPDATE slack_question_deliveries SET message_box=NULL WHERE grant_id=?
        AND EXISTS (SELECT 1 FROM bot_access_revocations v
          JOIN bot_access_requests r ON r.id=v.request_id
          JOIN bot_slack_connectors c ON c.id=r.connector_id
          WHERE v.request_id=? AND c.owner=? AND c.bot_id=?)`).bind(requestId, requestId, session.owner, botId)
    ]);
    const current = await currentRequest();
    check(current, 'access_request_not_found', 404);
    check(current.revoked_at !== null, 'access_request_not_granted', 409);
    return json({request:current});
  }
  if (operation === 'applied') {
    check(botId, 'invalid_input');
    await run(db, `UPDATE bot_access_requests SET applied_at=? WHERE id=? AND decision='granted' AND applied_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM bot_access_revocations WHERE request_id=bot_access_requests.id)
      AND NOT EXISTS (SELECT 1 FROM slack_disconnected_requests WHERE request_id=bot_access_requests.id)
      AND connector_id IN (SELECT id FROM bot_slack_connectors WHERE owner=? AND bot_id=?)`,
      now(), requestId, session.owner, botId);
    const current = await currentRequest();
    check(current, 'access_request_not_found', 404);
    check(current.decision === 'granted' && (current.applied_at !== null || current.revoked_at !== null), 'access_request_not_granted', 409);
    return json({request:current});
  }
  if (request.method === 'POST') {
    const input = await body(request, 512);
    check(input && Object.keys(input).length === 1 && ['granted','declined'].includes(input.decision), 'invalid_input');
    const at = now();
    await run(db, `UPDATE bot_access_requests SET decision=?,decided_at=? WHERE id=? AND expires_at>unixepoch() AND decision IS NULL
      AND NOT EXISTS (SELECT 1 FROM slack_disconnected_requests WHERE request_id=bot_access_requests.id)
      AND connector_id IN (SELECT id FROM bot_slack_connectors WHERE owner=? AND (? IS NULL OR bot_id=?))
      AND (?='declined' OR NOT EXISTS (
        SELECT 1 FROM bot_access_requests other LEFT JOIN bot_access_revocations v ON v.request_id=other.id
        WHERE other.connector_id=bot_access_requests.connector_id AND other.requester_id=bot_access_requests.requester_id
          AND other.decision='granted' AND v.request_id IS NULL
      ))`,
      input.decision, at, requestId, session.owner, botId, botId, input.decision);
    const current = await currentRequest();
    check(current, 'access_request_not_found', 404);
    const conflict = current.decision ? 'access_request_already_decided' :
      current.expires_at <= now() ? 'access_request_expired' : 'access_member_already_granted';
    check(current.decision === input.decision, conflict, 409);
    return json({request:current});
  }
  const current = await currentRequest();
  check(current, 'access_request_not_found', 404);
  return json({request:current});
}
