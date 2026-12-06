import { body, check, json } from './config.mjs';
import { all, first, run, seal, sha, unseal } from './storage.mjs';

const appFormat = /^A[A-Z0-9]{2,31}$/;
const teamFormat = /^[TE][A-Z0-9]{2,31}$/;
const operationFormat = /^[a-f0-9]{32}$/;
const refreshFormat = /^xoxe-[A-Za-z0-9_-]{12,2043}$/;
const configFormat = /^xoxe\.xoxp-[A-Za-z0-9_.-]{12,2040}$/;
export const slackPath = '/api/hetu/connectors/slack';
export const slackBotScopes = ['commands','app_mentions:read','im:history','chat:write','metadata.message:read'];

function manifest(origin, name, appId) {
  return {
    display_information:{name},
    features:{bot_user:{display_name:name,always_online:false},
      slash_commands:[{command:'/hetu-access',url:origin+slackPath+'/access',
        description:'申请访问此 Bot',usage_hint:'连接标识',should_escape:false}]},
    oauth_config:{redirect_urls:[origin+slackPath+'/callback'],scopes:{bot:slackBotScopes}},
    settings:{socket_mode_enabled:false,token_rotation_enabled:false,
      ...(appId?{event_subscriptions:{request_url:origin+slackPath+'/events/'+appId,
        bot_events:['app_mention','message.im','message_metadata_posted']}}:{})}
  };
}

async function slackApi(method, fields, authorization) {
  const response = await fetch(`https://slack.com/api/${method}`,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(9000),
    headers:authorization ? {authorization:`Bearer ${authorization}`} : {},
    body:new URLSearchParams(fields)
  });
  if (!response.ok) return null;
  return response.json();
}

async function decodeApp(row, env) {
  const credentials = await unseal(row.credentials_box,env.HETU_CLOUD_ENCRYPTION_KEY);
  check(credentials.app_id === row.app_id && credentials.owner === row.owner && credentials.bot_id === row.bot_id &&
    credentials.workspace_id === row.workspace_id, 'slack_delivery_corrupt', 503);
  return {owner:row.owner,bot_id:row.bot_id,workspace_id:row.workspace_id,workspace_name:row.workspace_id,
    app_id:row.app_id,client_id:credentials.client_id,client_secret:credentials.client_secret,signing_secret:credentials.signing_secret};
}

export async function managedSlackApps(env, {owner=null,botId=null,appId=null,verification=false}) {
  const rows = await all(env.HETU_CLOUD_DB,`SELECT * FROM slack_managed_apps
    WHERE (? IS NULL OR owner=?) AND (? IS NULL OR bot_id=?) AND (? IS NULL OR app_id=?)
      AND (state='ready' OR ?=1 AND state='configuring') ORDER BY workspace_id`,
    owner,owner,botId,botId,appId,appId,verification?1:0);
  return Promise.all(rows.map(row=>decodeApp(row,env)));
}

export function slackSetupOperations(env, owner, botId) {
  return all(env.HETU_CLOUD_DB,`SELECT op.operation_key,op.workspace_id,op.state
    FROM slack_app_setup_operations op WHERE owner=? AND bot_id=?
    ORDER BY created_at DESC,rowid DESC LIMIT 10`,owner,botId);
}

export async function setupSlackApp(request, env, config, session, botId, isRegistered) {
  check(session.deviceID,'desktop_connection_required',403);
  const input = await body(request,4096);
  check(input && Object.keys(input).every(key=>['operation_key','refresh_token','name'].includes(key)) &&
    typeof input.operation_key === 'string' && operationFormat.test(input.operation_key) &&
    (input.refresh_token === undefined || typeof input.refresh_token === 'string' && refreshFormat.test(input.refresh_token)) &&
    (input.name === undefined || typeof input.name === 'string' && input.name.trim().length>0 && [...input.name].length<=35),
    'invalid_input');
  const db = env.HETU_CLOUD_DB;
  const operation = [session.owner,botId,input.operation_key];
  const read = () => first(db,`SELECT * FROM slack_app_setup_operations WHERE owner=? AND bot_id=? AND operation_key=?`,...operation);
  const appAt = workspace => first(db,`SELECT * FROM slack_managed_apps WHERE owner=? AND bot_id=? AND workspace_id=?`,session.owner,botId,workspace);
  const status = (state,workspace=null) => json({operation_key:input.operation_key,workspace_id:workspace,state});
  const setOperation = (state,workspace=null) => run(db,`UPDATE slack_app_setup_operations SET state=?,workspace_id=?
    WHERE owner=? AND bot_id=? AND operation_key=?`,state,workspace,...operation);
  let previous = await read();
  if (previous && input.refresh_token !== undefined)
    check(previous.token_hash === await sha(input.refresh_token),'slack_setup_conflict',409);
  if (!previous) {
    check(input.refresh_token && input.name,'slack_setup_token_required',400);
    const tokenHash = await sha(input.refresh_token);
    const created = await run(db,`INSERT INTO slack_app_setup_operations
      (owner,bot_id,operation_key,token_hash,state,created_at) VALUES(?,?,?,?,'rotating',unixepoch())
      ON CONFLICT DO NOTHING`,...operation,tokenHash);
    if (!created.meta.changes) {
      previous=await read();
      check(previous && previous.token_hash===tokenHash,'slack_setup_conflict',409);
    }
  }
  if (previous) {
    if (previous.state !== 'configuring') return status(previous.state,previous.workspace_id);
    const row = await appAt(previous.workspace_id);
    check(row?.app_id && row.credentials_box && row.config_box,'slack_setup_conflict',409);
    return configure(row);
  }

  let grant;
  try { grant = await slackApi('tooling.tokens.rotate',{refresh_token:input.refresh_token}); }
  catch { /* The original token may have been exchanged. */ }
  if (grant?.ok !== true || !configFormat.test(grant.token) || !teamFormat.test(grant.team_id) ||
    !Number.isSafeInteger(grant.exp) || grant.exp <= Math.floor(Date.now()/1000)) {
    const state = grant?.ok === false ? 'refused' : 'unknown';
    await setOperation(state);
    return status(state);
  }
  const workspace = grant.team_id;
  if (isRegistered(workspace)) {
    await setOperation('ready',workspace);
    return status('ready',workspace);
  }
  const configBox = await seal({token:grant.token,exp:grant.exp,workspace_id:workspace},env.HETU_CLOUD_ENCRYPTION_KEY);
  const reserved = await run(db,`INSERT INTO slack_managed_apps(owner,bot_id,workspace_id,state,display_name,config_box,operation_key)
    VALUES(?,?,?,'creating',?,?,?) ON CONFLICT(owner,bot_id,workspace_id) DO UPDATE
    SET state='creating',display_name=excluded.display_name,config_box=excluded.config_box,operation_key=excluded.operation_key
      WHERE slack_managed_apps.state='refused' AND slack_managed_apps.app_id IS NULL`,
    session.owner,botId,workspace,input.name,configBox,input.operation_key);
  if (!reserved.meta.changes) {
    const original = await appAt(workspace);
    const state=original.state==='creating'?'unknown':original.state;
    if (state==='configuring') {
      await run(db,`UPDATE slack_managed_apps SET config_box=? WHERE owner=? AND bot_id=? AND workspace_id=? AND state='configuring'`,
        configBox,session.owner,botId,workspace);
      await setOperation(state,workspace);
      return configure({...original,config_box:configBox});
    }
    await setOperation(state,workspace);
    return status(state,workspace);
  }
  await setOperation('creating',workspace);
  let made;
  try { made=await slackApi('apps.manifest.create',{team_id:workspace,
    manifest:JSON.stringify(manifest(config.site_origin,input.name))},grant.token); }
  catch { /* A creation without a response must not be submitted again. */ }
  const credentials=made?.credentials;
  const usable=made?.ok===true && appFormat.test(made.app_id) && made.app_id!==env.HETU_SLACK_APP_ID &&
    typeof credentials?.client_id==='string' && /^[0-9]+\.[0-9]+$/.test(credentials.client_id) &&
    typeof credentials.client_secret==='string' && credentials.client_secret.length>=16 &&
    typeof credentials.signing_secret==='string' && credentials.signing_secret.length>=16;
  if (!usable) {
    const state=made?.ok===false?'refused':'unknown';
    await run(db,`UPDATE slack_managed_apps SET state=?,config_box=NULL WHERE owner=? AND bot_id=? AND workspace_id=?`,
      state,session.owner,botId,workspace);
    await setOperation(state,workspace);
    return status(state,workspace);
  }
  const box=await seal({app_id:made.app_id,owner:session.owner,bot_id:botId,workspace_id:workspace,
    client_id:credentials.client_id,client_secret:credentials.client_secret,signing_secret:credentials.signing_secret},
  env.HETU_CLOUD_ENCRYPTION_KEY);
  await db.batch([
    db.prepare(`UPDATE slack_managed_apps SET app_id=?,credentials_box=?,state='configuring'
      WHERE owner=? AND bot_id=? AND workspace_id=? AND operation_key=? AND state='creating'`)
      .bind(made.app_id,box,session.owner,botId,workspace,input.operation_key),
    db.prepare(`UPDATE slack_app_setup_operations SET state='configuring' WHERE owner=? AND bot_id=? AND operation_key=?`).bind(...operation)
  ]);
  return configure(await appAt(workspace));

  async function configure(row) {
    if (row.state==='ready') { await setOperation('ready',row.workspace_id); return status('ready',row.workspace_id); }
    const grant=await unseal(row.config_box,env.HETU_CLOUD_ENCRYPTION_KEY);
    if (grant.workspace_id!==row.workspace_id || grant.exp<=Math.floor(Date.now()/1000))
      return status('configuring',row.workspace_id);
    let updated;
    try { updated=await slackApi('apps.manifest.update',{app_id:row.app_id,
      manifest:JSON.stringify(manifest(config.site_origin,row.display_name,row.app_id))},grant.token); }
    catch { /* The same manifest can be used to resume configuration. */ }
    if (updated?.ok!==true || updated.app_id!==row.app_id) return status('configuring',row.workspace_id);
    await db.batch([
      db.prepare(`UPDATE slack_managed_apps SET state='ready',config_box=NULL
        WHERE owner=? AND bot_id=? AND workspace_id=? AND app_id=? AND state='configuring'`)
        .bind(session.owner,botId,row.workspace_id,row.app_id),
      db.prepare(`UPDATE slack_app_setup_operations SET state='ready' WHERE owner=? AND bot_id=? AND workspace_id=? AND state='configuring'`)
        .bind(session.owner,botId,row.workspace_id)
    ]);
    return status('ready',row.workspace_id);
  }
}
