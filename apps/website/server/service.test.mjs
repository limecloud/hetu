import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { execFileSync, fork } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { handle } from './router.mjs';
import linearRefreshWorker from './linear-refresh-worker.mjs';
import { onRequest } from '../functions/api/hetu/[[path]].js';
import { first, run, seal, sha, unseal } from './storage.mjs';

const c = { site_origin:'https://hetu.test',issuer:'https://identity.test',api_origin:'https://api.test',console_url:'https://console.test/orders?application=hetu-test',open_url:'https://open.test',client_id:'hetu-client',application_id:'hetu-test',environment:'sandbox',audience:'models.structured.sandbox',membership_audience:'membership.sandbox',subscription_url:'https://console.test/billing/subscriptions?application=hetu-test&environment=sandbox',media_origins:['https://media.test'] };
const encoder=new TextEncoder();
const textSchema={type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false};
const b64=bytes=>Buffer.from(bytes).toString('base64url');
async function linearHost(owner, namespace='hetu-linear-host/v1') {
  const pair=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']);
  const public_key=b64(await crypto.subtle.exportKey('raw',pair.publicKey));
  return {
    public_key,
    async sign(action,target) {
      const nonce=randomUUID().replaceAll('-',''), signed_at=Math.floor(Date.now()/1000);
      const message=encoder.encode(JSON.stringify([namespace,owner,action,target,public_key,nonce,signed_at]));
      const signature=b64(await crypto.subtle.sign('Ed25519',pair.privateKey,message));
      return {public_key,nonce,signed_at,signature};
    }
  };
}
const response=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
let privateKey,jwk,originalFetch;
before(async()=>{
  originalFetch=globalThis.fetch;
  const pair=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  privateKey=pair.privateKey;jwk={...await crypto.subtle.exportKey('jwk',pair.publicKey),kid:'test',alg:'RS256',use:'sig'};
});
after(()=>{globalThis.fetch=originalFetch;});
async function localD1() {
  if (process.env.HETU_TEST_LOCAL_D1 !== '1') return;
  const { getPlatformProxy, unstable_splitSqlQuery } = await import('wrangler');
  const platform = await getPlatformProxy({
    configPath: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
    envFiles: [], persist: false, remoteBindings: false,
  });
  try {
    const database = platform.env.HETU_CLOUD_DB;
    const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
    await database.batch(unstable_splitSqlQuery(schema).map(sql => database.prepare(sql)));
    return platform;
  } catch (error) {
    await platform.dispose();
    throw error;
  }
}
async function fixture(siteOrigin = c.site_origin, database) {
  const mediaBytes = new Uint8Array(await readFile(new URL('../public/brand/icon-64.png',import.meta.url)));
  const sqlite=database ? undefined : new DatabaseSync(':memory:');
  if (sqlite) sqlite.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
  const db=database ?? {prepare(sql){
    const statement=sqlite.prepare(sql);
    const bound=(args)=>({
      async first(){return statement.get(...args)||null;},
      async all(){return{results:statement.all(...args)};},
      run(){return {meta:{changes:statement.run(...args).changes}};},
    });
    return {...bound([]),bind(...args){return bound(args);}};
  },
    async batch(statements){
      sqlite.exec('BEGIN');
      try { const results=statements.map(statement=>statement.run());sqlite.exec('COMMIT');return results; }
      catch (error) { sqlite.exec('ROLLBACK');throw error; }
    }};
  const env={HETU_CLOUD_CONFIG:JSON.stringify({...c,site_origin:siteOrigin}),HETU_CLOUD_CLIENT_SECRET:'test-secret',HETU_CLOUD_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64'),HETU_CLOUD_DB:db};
  const state={audience:c.audience,authScopes:'openid profile models.read models.generate models.images.read models.images.generate',nonce:'',subject:'person-1',revoked:false,posts:0,tokenPosts:0,unknown:false,price:'12',operations:new Map(),badContext:false,badNonce:false,badSignature:false,mediaBytes,mediaOrigin:'https://media.test',mediaReads:0,corruptMedia:false};
  const billing=kind=>({unit:kind==='image'?'image':'invocation',policy_version:'p1',credits_per_unit:state.price,state:'settled',quantity:1});
  globalThis.fetch=async (input,options={})=>{
    const url=new URL(input instanceof Request?input.url:input),headers=new Headers(options.headers);
    if (url.origin === 'https://api.linear.app') return state.linear(url, options);
    if (url.origin === 'https://api.github.com' || url.href === 'https://github.com/login/oauth/access_token')
      return state.github(url, options);
    if(url.href==='https://slack.com/api/oauth.v2.access'){
      assert.equal(options.redirect,'error');
      assert.equal(options.body.get('redirect_uri'),siteOrigin+'/api/hetu/connectors/slack/callback');
      state.slackExchanges=(state.slackExchanges??0)+1;
      await state.holdSlackExchange?.();
      if(state.dedicatedSlack?.client_id===options.body.get('client_id')){
        assert.equal(options.body.get('client_secret'),state.dedicatedSlack.client_secret);
        return response({ok:true,app_id:state.dedicatedSlack.app_id,
          team:{id:state.dedicatedTeam??state.dedicatedSlack.workspace_id,name:state.dedicatedSlack.workspace_name},
          scope:'commands,app_mentions:read,im:history,chat:write,metadata.message:read',bot_user_id:'UDEDICATED',
          token_type:'bot',access_token:'xoxb-fixture-only',...state.dedicatedResponse});
      }
      return response({ok:true,app_id:state.slackApp??'ATESTAPP',team:{id:'TWORKSPACE',name:'测试工作区'},scope:'commands',access_token:'fixture-slack-token'});
    }
    if(url.href==='https://slack.com/api/tooling.tokens.rotate'){
      state.slackRotations=(state.slackRotations??0)+1;
      assert.equal(options.redirect,'error');
      const refresh=options.body.get('refresh_token');
      assert.match(refresh,/^xoxe-fixture-/);
      const team=refresh.includes('second')?'TSECOND':'TMANAGED';
      return response({ok:true,team_id:team,user_id:'UINSTALLER',
        token:'xoxe.xoxp-fixture-configuration-access',exp:Math.floor(Date.now()/1000)+600});
    }
    if(url.href==='https://slack.com/api/apps.manifest.create'){
      assert.equal(headers.get('authorization'),'Bearer xoxe.xoxp-fixture-configuration-access');
      state.slackCreates=(state.slackCreates??0)+1;
      const manifest=JSON.parse(options.body.get('manifest'));
      assert.deepEqual(manifest.oauth_config.redirect_urls,[siteOrigin+'/api/hetu/connectors/slack/callback']);
      assert.equal(manifest.features.slash_commands[0].command,'/hetu-access');
      assert.equal(manifest.settings.event_subscriptions,undefined);
      if(state.loseAppCreation)throw Error('fixture provider result unknown');
      return response({ok:true,app_id:state.dedicatedSlack.app_id,
        credentials:{client_id:state.dedicatedSlack.client_id,client_secret:state.dedicatedSlack.client_secret,
          signing_secret:state.dedicatedSlack.signing_secret}});
    }
    if(url.href==='https://slack.com/api/apps.manifest.update'){
      assert.equal(headers.get('authorization'),'Bearer xoxe.xoxp-fixture-configuration-access');
      state.slackUpdates=(state.slackUpdates??0)+1;
      const app=state.dedicatedSlack;
      assert.equal(options.body.get('app_id'),app.app_id);
      const manifest=JSON.parse(options.body.get('manifest'));
      const events=manifest.settings.event_subscriptions;
      assert.equal(events.request_url,siteOrigin+'/api/hetu/connectors/slack/events/'+app.app_id);
      assert.deepEqual(events.bot_events,['app_mention','message.im','message_metadata_posted']);
      if(state.loseAppConfiguration)throw Error('fixture configuration result unknown');
      const raw=JSON.stringify({type:'url_verification',challenge:'fixture_setup_challenge'});
      const time=String(Math.floor(Date.now()/1000));
      const signature='v0='+createHmac('sha256',app.signing_secret).update(`v0:${time}:${raw}`).digest('hex');
      const verification=await handle(new Request(events.request_url,{method:'POST',body:raw,
        headers:{'content-type':'application/json','x-slack-request-timestamp':time,'x-slack-signature':signature}}),env);
      assert.equal(verification.status,200);
      assert.deepEqual(await verification.json(),{challenge:'fixture_setup_challenge'});
      return response({ok:true,app_id:app.app_id,permissions_updated:false});
    }
    if(url.href==='https://slack.com/api/chat.postMessage'){
      assert.equal(options.redirect,'error');
      assert.equal(options.method,'POST');
      assert.equal(headers.get('authorization'),'Bearer xoxb-fixture-only');
      const message=JSON.parse(options.body);
      (state.slackPosts??=[]).push(message);
      if(state.lostSlackReply) throw new Error('Slack response lost after submission');
      if(state.refusedSlackReply) return response({ok:false,error:'channel_not_found'});
      return response({ok:true,channel:state.slackReplyChannel??message.channel,ts:state.slackReplyTs??'1796283200.000100'});
    }
    if(state.redirectPath===url.pathname)return new Response(null,{status:302,headers:{location:'https://untrusted.test/redirected'}});
    if(url.pathname==='/.well-known/openid-configuration')return response({issuer:c.issuer,authorization_endpoint:c.issuer+'/authorize',token_endpoint:c.issuer+'/token',userinfo_endpoint:c.issuer+'/userinfo',jwks_uri:c.issuer+'/jwks',response_types_supported:['code'],id_token_signing_alg_values_supported:['RS256'],code_challenge_methods_supported:['S256']});
    if(url.pathname==='/jwks')return response({keys:[jwk]});
    if(url.pathname==='/token'){
      state.tokenPosts++;
      const now=Math.floor(Date.now()/1000),header=b64(JSON.stringify({alg:'RS256',kid:'test'})),payload=b64(JSON.stringify({iss:c.issuer,sub:state.subject,aud:c.client_id,exp:now+600,iat:now,nonce:state.badNonce?'wrong':state.nonce})),signed=header+'.'+payload;
      const sig=await crypto.subtle.sign('RSASSA-PKCS1-v1_5',privateKey,encoder.encode(signed));
      return response({access_token:'access-'+state.subject+(state.audience===c.membership_audience?'-membership':''),token_type:'Bearer',expires_in:600,scope:state.authScopes,id_token:signed+'.'+(state.badSignature?b64(new Uint8Array(256)):b64(sig))});
    }
    if(url.pathname==='/userinfo'){
      if(state.revoked)return response({error:'invalid_token'},401);
      return response({sub:headers.get('authorization').replace('Bearer access-','').replace(/-membership$/,''),name:'Test author',lime_client_id:state.badContext?'other':c.client_id,lime_application_id:c.application_id,lime_environment:c.environment,lime_audiences:[headers.get('authorization').endsWith('-membership')?c.membership_audience:c.audience],lime_authorization_source:'application_product'});
    }
    if(url.origin==='https://media.test'){
      state.mediaReads++;assert.equal(headers.get('authorization'),'Bearer media-private');
      return new Response(state.corruptMedia?new Uint8Array([0,1]):mediaBytes,{headers:{'content-type':'image/png'}});
    }
    assert.equal(url.origin,c.api_origin);
    if(url.pathname.endsWith('/catalog')){
      const image=url.pathname.includes('/images/');
      return response({data:{items:[{id:image?'image-one':'text-one',kind:image?'image':'structured_text',billing:billing(image?'image':'text'),limits:image?{max_prompt_bytes:16384,size:'1024x1024',quality:'standard',count:1,reference_images:false}:{max_input_bytes:32768,max_instruction_bytes:8192,max_schema_bytes:8192,max_output_bytes:65536,max_output_tokens:8192,schema_profile:'structured-json.v1'}}]}});
    }
    if(url.pathname.includes('/commerce/')) {
      assert.equal(headers.get('authorization'),'Bearer access-person-1-membership');
      return response({data:{application_id:state.wrongMembership?'other':c.application_id,environment:c.environment,name:{source:'Member',translations:{'zh-CN':'会员'}},status:'active',paid:false,period_end:'2026-12-01T00:00:00Z',period_granted:'100',period_remaining:'80',period_consumed:'15',period_reserved:'5',pack_remaining:'20',payment_mode:'test'}});
    }
    if(options.method==='POST'){
      state.posts++;const body=JSON.parse(options.body),key=headers.get('idempotency-key');
      const image=url.pathname.includes('/images/');
      if(state.insufficient){
        state.operations.set(key,{id:'balance-rejected',model_id:body.model_id,status:'failed',error_code:'MODELS_CREDITS_INSUFFICIENT',billing:{...billing(image?'image':'text'),state:'released'}});
        return response({error:{code:'MODELS_CREDITS_INSUFFICIENT',message:'upstream-private-message'}},409);
      }
      const value={id:'generation-1',model_id:body.model_id,status:'succeeded',output:image?{asset_id:'asset-1',sha256:await sha(mediaBytes),mime_type:'image/png',size:mediaBytes.length,width:64,height:64}:{text:'生成的参考文字'},billing:billing(image?'image':'text')};
      state.operations.set(key,value);if(state.unknown)throw new Error('response lost');
      return response({data:value});
    }
    if(url.pathname.includes('/operations/')){
      const key=decodeURIComponent(url.pathname.split('/').at(-1)),value=state.operations.get(key);
      return value?response({data:value}):response({error:'not_found'},404);
    }
    if(url.pathname.endsWith('/access'))return response({data:{url:state.mediaOrigin+'/private.png',method:'GET',headers:{authorization:'Bearer media-private'},expires_at:new Date(Date.now()+60000).toISOString()}});
    throw new Error('Unexpected upstream '+url.pathname);
  };
  const req=(path,{method='GET',body,cookie,csrf,token}={})=>handle(new Request(siteOrigin+'/api/hetu'+path,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(cookie?{cookie}:{}),...(csrf?{'x-hetu-csrf':csrf,origin:siteOrigin}:{}),...(token?{authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})}),env);
  async function signIn(){
    state.audience=c.audience;state.authScopes='openid profile models.read models.generate models.images.read models.images.generate';
    const start=await req('/auth/login'),target=new URL(start.headers.get('location'));state.nonce=target.searchParams.get('nonce');
    assert.equal(target.searchParams.get('code_challenge_method'),'S256');
    const callback=await req('/auth/callback?'+new URLSearchParams({state:target.searchParams.get('state'),code:'code',iss:c.issuer}),{cookie:start.headers.get('set-cookie').split(';')[0]});
    if(callback.status!==303 || callback.headers.get('location').includes('connection_error='))return {response:callback};
    const cookie=callback.headers.getSetCookie().find(v=>v.startsWith('__Host-hetu_session=')).split(';')[0];
    const session=await (await req('/session',{cookie})).json();
    return{cookie,csrf:session.csrf};
  }
  async function connect(){
    const auth=await signIn();assert.ok(auth.cookie);
    const pairing=await(await req('/connections',{method:'POST',body:{label:'Hetu test'}})).json();
    const consent=await req('/connections/'+pairing.id,{method:'POST',...auth});assert.equal(consent.status,200);
    const poll=await(await req('/connections/'+pairing.id+'/poll',{method:'POST',body:{secret:pairing.secret}})).json();
    return{...auth,token:poll.token,pairing};
  }
  return{env,sqlite,state,req,signIn,connect};
}
const plan=(extra={})=>({kind:'text',task_sha256:'a'.repeat(64),max_credits:'12',payload:{model_id:'text-one',input:'仅授权的固定输入',output_schema:textSchema,billing_policy_version:'p1'},...extra});

test('Bot 分享沿同一链接更新、撤销与恢复原操作', async () => {
  const platform = await localD1();
  let f;
  try {
    f = await fixture(c.site_origin, platform?.env.HETU_CLOUD_DB);
    const account = await f.connect();
    const bot = '/bots/bot_00000000-0000-4000-8000-000000000001/share';
    const identity = ['夹具 Bot', '整理资料', 'codex'];
    const identityPart = { kind: 'identity', title: '身份', documents: [{ path: '身份', content: identity.join('\n\n') }] };
    const payload = content => JSON.stringify({ version: 1, identity, parts: [
      identityPart, { kind: 'soul', title: '灵魂', documents: [{ path: 'SOUL.md', content }] }
    ] });
    const write = (body, token = account.token) => f.req(bot, {method: 'POST', body, token});
    const fetchShare = (share, version) => f.req('/bot-shares/' + share + (version ? '?version=' + version : ''));
    const operation = async (action, content, expected_version_id) => ({
      action, content, expected_version_id, operation_key: randomUUID(),
      content_sha256: content === null ? null : await sha(content)
    });
    const publish = await operation('publish', payload('初始审阅'), null);
    const duplicated = await Promise.all([write(publish), write(publish)]);
    assert.deepEqual(duplicated.map(result => result.status), [200, 200]);
    const [{ share: firstReceipt }, repeated] = await Promise.all(duplicated.map(result => result.json()));
    assert.deepEqual(firstReceipt, repeated.share);
    assert.equal((await (await fetchShare(firstReceipt.share_id)).json()).content, publish.content);
    assert.equal((await write({...publish, content_sha256: 'a'.repeat(64)})).status, 409);
    const invalid = JSON.parse(publish.content);
    invalid.parts.push({kind:'skills', title:'脚本', documents:[{path:'skills/test/run.sh', content:'fixture'}]});
    assert.equal((await write(await operation('update', JSON.stringify(invalid), firstReceipt.version_id))).status, 400);
    const updates = await Promise.all(['版本 A', '版本 B'].map(async value =>
      write(await operation('update', payload(value), firstReceipt.version_id))));
    assert.deepEqual(updates.map(result => result.status).sort(), [200, 409]);
    const { share: updated } = await updates.find(result => result.ok).json();
    assert.equal(updated.share_id, firstReceipt.share_id);
    assert.notEqual(updated.version_id, firstReceipt.version_id);
    assert.equal((await fetchShare(updated.share_id, firstReceipt.version_id)).status, 409);
    const stop = await operation('revoke', null, updated.version_id);
    const { share: stopped } = await (await write(stop)).json();
    assert.equal(stopped.version_id, null);
    assert.equal((await fetchShare(updated.share_id)).status, 404);
    assert.equal((await write(await operation('update', payload('旧版本'), updated.version_id))).status, 409);
    const recovered = await f.req(bot + '?operation=' + stop.operation_key, {token: account.token});
    assert.deepEqual((await recovered.json()).share, stopped);
    const { share: newShare } = await (await write(await operation('publish', payload('再次发布'), null))).json();
    assert.notEqual(newShare.share_id, updated.share_id);
    assert.deepEqual((await (await write(stop)).json()).share, stopped);
    assert.equal((await fetchShare(newShare.share_id)).status, 200);
    const links = await (await f.req('/bot-shares', {token: account.token})).json();
    assert.deepEqual(links.shares.map(row=>({name:row.name,share_id:row.share_id})), [
      {name:'夹具 Bot',share_id:newShare.share_id}
    ]);
    assert.equal(links.next_after,null);
    f.state.subject = 'person-2';
    const other = await f.connect();
    assert.equal((await (await f.req(bot, {token: other.token})).json()).share, null);
    assert.equal((await (await f.req(bot + '?operation=' + publish.operation_key, {token: other.token})).json()).share, null);
    assert.deepEqual((await (await f.req('/bot-shares', {token: other.token})).json()).shares, []);
    assert.equal((await write(await operation('revoke', null, newShare.version_id), other.token)).status, 409);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Skill 链接保留固定版本、分段回执及原撤销操作', async () => {
  const platform = await localD1();
  let f;
  try {
    f = await fixture(c.site_origin, platform?.env.HETU_CLOUD_DB);
    const owner = await f.connect();
    const req = (path, method = 'GET', body) => f.req(path, { token: owner.token, method, body });
    const firstArchive = gzipSync(crypto.getRandomValues(new Uint8Array(60000)));
    const multi = gzipSync(Buffer.concat(Array.from({ length: 5 }, () => crypto.getRandomValues(new Uint8Array(60000)))));
    const begin = async (archive, expected_version_id = null) => ({
      name: 'shared-skills', description: '测试技能', release_notes: '原版本说明',
      digest: await sha('reviewed'), archive_sha256: await sha(archive), archive_size: archive.length, expected_version_id,
    });
    const upload = async (base, archive) => {
      for (let part = 0; part * 131072 < archive.length; part++) {
        const bytes = archive.subarray(part * 131072, (part + 1) * 131072);
        const body = { data: bytes.toString('base64'), sha256: await sha(bytes) };
        assert.equal((await req(base + '/parts/' + part, 'PUT', body)).status, 200);
      }
    };
    const base = '/skill-packages/uploads/' + randomUUID();
    const input = await begin(multi);
    assert.deepEqual(await (await req(base, 'PUT', input)).json(), { phase: 'uploading', chunk_size: 131072, received: [] });
    assert.equal((await req(base + '/finalize', 'POST')).status, 409);
    assert.equal((await req(base, 'PUT', { ...input, release_notes: '不同说明' })).status, 409);
    await upload(base, multi);
    await upload(base, multi);
    assert.deepEqual(await (await req(base)).json(), { phase: 'uploading', chunk_size: 131072, received: [0, 1, 2] });
    const results = await Promise.all([req(base + '/finalize', 'POST'), req(base + '/finalize', 'POST')]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    const { receipt } = await results[0].json();
    assert.deepEqual((await results[1].json()).receipt, receipt);
    assert.equal(receipt.archive_sha256, await sha(multi));
    const link = '/skill-shares/' + receipt.share_id;
    assert.deepEqual(await (await f.req(link)).json(), { ...receipt, chunk_size: 131072 });
    assert.equal((await f.req(link + '/parts/0')).status, 400);
    const parts = await Promise.all([0, 1, 2].map(async part => {
      const result = await (await f.req(link + '/parts/' + part + '?version=' + receipt.version_id)).json();
      const bytes = Buffer.from(result.data, 'base64');
      assert.equal(await sha(bytes), result.sha256);
      return bytes;
    }));
    assert.deepEqual(Buffer.concat(parts), multi);
    const next = '/skill-packages/uploads/' + randomUUID(), stale = '/skill-packages/uploads/' + randomUUID();
    const nextInput = await begin(firstArchive, receipt.version_id);
    assert.equal((await req(next, 'PUT', nextInput)).status, 200);
    assert.equal((await req(stale, 'PUT', nextInput)).status, 200);
    await upload(next, firstArchive);
    await upload(stale, firstArchive);
    const updated = (await (await req(next + '/finalize', 'POST')).json()).receipt;
    assert.equal(updated.share_id, receipt.share_id);
    assert.equal((await req(stale + '/finalize', 'POST')).status, 409);
    assert.equal((await f.req(link + '/parts/0?version=' + receipt.version_id)).status, 409);
    f.state.subject = 'other-skill-user';
    const other = await f.connect();
    assert.equal((await f.req(next, { token: other.token })).status, 404);
    assert.deepEqual((await (await f.req('/skill-packages', { token: other.token })).json()).shares, []);
    f.state.subject = 'person-1';
    const stop = { operation_id: randomUUID(), version_id: updated.version_id };
    const revoked = await req('/skill-packages/shared-skills/revoke', 'POST', stop);
    assert.equal(revoked.status, 200);
    assert.equal((await f.req(link)).status, 404);
    assert.deepEqual(await (await req('/skill-packages/shared-skills/revoke', 'POST', stop)).json(),
      { revoked: true, version_id: updated.version_id });
    assert.deepEqual((await (await req(next)).json()).receipt, updated);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('GitHub 固定原授权设备及本人确认，回读当前 App 的安装选择范围',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const auth=await f.connect(), secondDevice=await f.connect();
    const route='/bots/bot_12345678-1234-4234-8234-123456789abc/connectors/github';
    const list=async(token=auth.token)=>(await f.req(route,{token})).json();
    const post=(input,suffix='',token=auth.token)=>f.req(route+suffix,{method:'POST',body:input,token});
    assert.deepEqual(await list(),{configured:false,accounts:[],operations:[]});
    Object.assign(f.env,{HETU_GITHUB_APP_ID:'100',HETU_GITHUB_APP_SLUG:'hetu-fixture',
      HETU_GITHUB_CLIENT_ID:'fixture-client',HETU_GITHUB_CLIENT_SECRET:'fixture-secret'});
    assert.equal((await f.req(route,{cookie:auth.cookie})).status,403);
    const challenges=new Map();
    let exchanges=0, providerUser=271, authorizationUnknown=false, repositoryUnavailable=false;
    const repositoryRequests=[];
    const names=Array.from({length:103},(_,index)=>'studio/script-'+String(index).padStart(3,'0'));
    const selected={id:123,app_id:100,suspended_at:null,account:{login:'studio'},repository_selection:'selected'};
    f.state.github=async(url,options)=>{
      assert.equal(options.redirect,'error');
      if(url.pathname==='/login/oauth/access_token'){
        exchanges++;
        assert.equal(options.body.get('client_id'),'fixture-client');
        assert.equal(options.body.get('client_secret'),'fixture-secret');
        assert.equal(options.body.get('redirect_uri'),c.site_origin+'/api/hetu/connectors/github/callback');
        const challenge=b64(await crypto.subtle.digest('SHA-256',encoder.encode(options.body.get('code_verifier'))));
        assert.equal(challenge,challenges.get(options.body.get('code')));
        if(authorizationUnknown)throw new Error('Lost provider receipt');
        return response({access_token:'ghu_fixture',refresh_token:'ghr_fixture'});
      }
      assert.equal(options.headers.authorization,'Bearer ghu_fixture');
      if(url.pathname==='/user')return response({id:providerUser,login:'test-author'});
      if(url.pathname==='/user/installations/123/repositories'){
        const page=Number(url.searchParams.get('page'));
        repositoryRequests.push(page);
        if(repositoryUnavailable)return response({},502);
        const offset=(page-1)*100;
        return response({total_count:names.length,
          repositories:names.slice(offset,offset+100).map((full_name,index)=>({id:offset+index+1,full_name}))});
      }
      assert.equal(url.pathname,'/user/installations');
      return response({total_count:3,installations:[selected,
        {...selected,id:124,app_id:101},{...selected,id:125,suspended_at:'2026-01-01'}]});
    };
    async function begin(key,code,userId) {
      const input={operation_key:key,...(userId?{user_id:userId}:{})};
      const start=await post(input);
      assert.equal(start.status,200);
      const data=await start.json(),url=new URL(data.authorization_url);
      assert.equal(url.origin,'https://github.com');
      assert.equal(url.searchParams.get('code_challenge_method'),'S256');
      assert.equal((await post(input,'',secondDevice.token)).status,409);
      assert.equal((await(await post(input)).json()).authorization_url,data.authorization_url);
      challenges.set(code,url.searchParams.get('code_challenge'));
      return '/connectors/github/callback?'+new URLSearchParams({state:url.searchParams.get('state'),code});
    }
    const key='1'.repeat(32), callback=await begin(key,'first');
    const callbacks=await Promise.all([f.req(callback),f.req(callback)]);
    assert.ok(callbacks.every(result=>result.status===200));
    assert.equal(exchanges,1);
    const pending=await list();
    assert.equal(pending.accounts.length,0);
    assert.deepEqual(pending.operations[0],{operation_key:key,phase:'ready',user_id:'271',
      expected_user_id:null,login:'test-author'});
    assert.deepEqual((await list(secondDevice.token)).operations,[]);
    assert.equal((await post({operation_key:key,user_id:'272'},'/confirm')).status,409);
    assert.equal((await post({operation_key:key,user_id:'271'},'/confirm',secondDevice.token)).status,409);
    const receipt={operation_key:key,user_id:'271'};
    const confirmed=await Promise.all([post(receipt,'/confirm'),post(receipt,'/confirm')]);
    for(const result of confirmed)assert.equal((await result.json()).phase,'confirmed');
    const saved=await list();
    assert.equal(saved.install_url,'https://github.com/apps/hetu-fixture/installations/new');
    assert.equal(saved.accounts.length,1);
    assert.deepEqual(saved.accounts[0].installations,[{id:'123',account:'studio',selection:'selected',repository_count:103}]);
    assert.deepEqual(repositoryRequests,[1,2]);
    const inventory=(offset,revision=saved.accounts[0].revision)=>
      route+'/installations/123/repositories?'+new URLSearchParams({user_id:'271',revision,offset});
    for(const offset of [0,50,100]){
      const page=await(await f.req(inventory(offset),{token:auth.token})).json();
      assert.deepEqual(page,{user_id:'271',installation_id:'123',revision:saved.accounts[0].revision,offset,
        repositories:names.slice(offset,offset+50),next_offset:offset<100?offset+50:null});
    }
    assert.equal((await f.req(inventory(3),{token:auth.token})).status,400);
    assert.equal((await f.req(inventory(0).replace('/123/','/124/'),{token:auth.token})).status,409);
    assert.doesNotMatch((await first(f.env.HETU_CLOUD_DB,
      "SELECT installations FROM github_account_links WHERE user_id='271'")).installations,/script-000/);
    f.state.subject='different-owner';
    const stranger=await f.connect();
    assert.equal((await f.req(inventory(0),{token:stranger.token})).status,409);
    f.state.subject='person-1';
    assert.equal((await first(f.env.HETU_CLOUD_DB,'SELECT verifier_box FROM github_oauth_flows WHERE operation_key=?',key)).verifier_box,null);
    assert.doesNotMatch(JSON.stringify(saved),/gh[ur]_fixture|fixture-secret/);

    providerUser=272;
    assert.equal((await f.req(await begin('2'.repeat(32),'wrong-user','271'))).status,200);
    assert.equal((await list()).operations[0].phase,'refused');
    authorizationUnknown=true;
    const lost=await begin('3'.repeat(32),'lost','271');
    await f.req(lost);
    await f.req(lost);
    assert.equal((await list()).operations[0].phase,'unknown');
    assert.equal(exchanges,3);
    assert.deepEqual((await list()).accounts,saved.accounts);

    authorizationUnknown=false;
    repositoryUnavailable=true;
    await f.req(await begin('4'.repeat(32),'other-identity'));
    assert.equal((await post({operation_key:'4'.repeat(32),user_id:'272'},'/confirm')).status,200);
    const other=(await list()).accounts.find(row=>row.user_id==='272');
    assert.equal(other.installations[0].repository_count,null);
    assert.equal((await f.req(inventory(0,other.revision).replace('user_id=271','user_id=272'),{token:auth.token})).status,409);
    repositoryUnavailable=false;
    providerUser=271;
    await f.req(await begin('5'.repeat(32),'unconfirmed','271'));
    const delayed=await begin('6'.repeat(32),'delayed');
    const unlink={operation_key:'7'.repeat(32),user_id:'271',revision:saved.accounts[0].revision};
    assert.equal((await post(unlink,'/unlink',secondDevice.token)).status,200);
    assert.equal((await f.req(inventory(0),{token:auth.token})).status,409);
    assert.equal((await post(unlink,'/unlink')).status,409);
    const removed=await (await post({...unlink,operation_key:'8'.repeat(32)},'/unlink',secondDevice.token)).json();
    assert.equal(removed.error.code,'github_identity_changed');
    const retry=await (await post(unlink,'/unlink',secondDevice.token)).json();
    assert.equal(retry.user_id,'271');
    assert.equal(retry.revision,unlink.revision);
    assert.equal(typeof retry.removed_at,'number');
    assert.equal((await post({operation_key:'5'.repeat(32),user_id:'271'},'/confirm')).status,409);
    await f.req(delayed);
    assert.equal((await list()).operations.find(row=>row.operation_key==='6'.repeat(32)).phase,'refused');
    assert.deepEqual((await list()).accounts.map(row=>row.user_id),['272']);
    await f.req(await begin('9'.repeat(32),'new-identity'));
    assert.equal((await post({operation_key:'9'.repeat(32),user_id:'271'},'/confirm')).status,200);
    assert.deepEqual(await(await post(unlink,'/unlink',secondDevice.token)).json(),retry);
    assert.equal((await list()).accounts.some(row=>row.user_id==='271'),true);
    assert.equal((await f.req(inventory(0),{token:auth.token})).status,409);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('GitHub Bot 启用和逐安装移除固定原宿主与修订',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const {token}=await f.connect();
    const owner=(await(await f.req('/session',{token})).json()).account_ref;
    Object.assign(f.env,{HETU_GITHUB_APP_ID:'100',HETU_GITHUB_APP_SLUG:'hetu-fixture',
      HETU_GITHUB_CLIENT_ID:'fixture-client',HETU_GITHUB_CLIENT_SECRET:'fixture-secret'});
    const bot='bot_12345678-1234-4234-8234-123456789abc';
    const route='/bots/'+bot+'/connectors/github';
    const host=await linearHost(owner,'hetu-github-host/v1');
    const other=await linearHost(owner,'hetu-github-host/v1');
    const change=async(action,key,revision,installation_id=null,device=host)=>{
      const operation_key=key.repeat(32);
      const proof=await device.sign('policy',[bot,action,operation_key,revision,installation_id]);
      return f.req(route+'/policy',{method:'POST',token,body:{action,operation_key,
        expected_revision:revision,installation_id,host_proof:proof}});
    };
    const prefer=async(key,user,expected=null,target=bot,device=host)=>{
      const operation_key=key.repeat(32),link_revision=1;
      const host_proof=await device.sign('default',[bot,operation_key,user,link_revision,expected,target]);
      return f.req(route+'/default',{method:'POST',token,body:{
        operation_key,user_id:user,link_revision,expected_revision:expected,bot_id:target,host_proof
      }});
    };
    f.state.github=url=>{
      assert.match(url.pathname,/^\/users\//);
      return url.pathname.toLowerCase()==='/users/april'
        ? response({id:501,login:'April',type:'User'})
        : response({},404);
    };
    const members=(installation,q)=>f.req(route+'/installations/'+installation+'/members'+(q?'?q='+q:''),{token});
    const member=async(key,installation,policy,user,login,expected=null,device=host)=>{
      const operation_key=key.repeat(32);
      const host_proof=await device.sign('member',[bot,installation,operation_key,user,policy,expected,login]);
      return f.req(route+'/installations/'+installation+'/members',{method:'POST',token,body:{
        operation_key,user_id:user,login,policy_revision:policy,expected_revision:expected,host_proof
      }});
    };
    assert.equal((await change('enable','1',null)).status,409);
    await run(f.env.HETU_CLOUD_DB,'INSERT INTO github_account_links ' +
      '(owner,app_id,client_id,user_id,login,installations,checked_at,sequence) VALUES (?,?,?,?,?,?,unixepoch(),1)',
    owner,'100','fixture-client','81','studio',JSON.stringify([
      {id:'123',account:'studio',selection:'all'},{id:'124',account:'orchard',selection:'all'}
    ]));
    const enables=await Promise.all([change('enable','1',null),change('enable','1',null)]);
    assert.ok(enables.every(result=>result.status===200));
    const enabled=await enables[0].json();
    assert.deepEqual(await enables[1].json(),enabled);
    assert.equal(enabled.enabled,true);
    assert.equal((await prefer('a','81',null,bot,other)).status,409);
    assert.equal((await prefer('a','82')).status,409);
    const initialDefault=await(await prefer('a','81')).json();
    assert.equal(initialDefault.bot_id,bot);
    const account=(await(await f.req(route,{token})).json()).accounts[0];
    assert.equal(account.default_bot_id,bot);
    assert.deepEqual(account.default_choices,[bot]);
    const clear=await(await prefer('b','81',initialDefault.revision,null)).json();
    assert.equal(clear.bot_id,null);
    assert.equal((await prefer('c','81')).status,409);
    assert.equal((await(await prefer('c','81',clear.revision)).json()).bot_id,bot);
    assert.equal((await change('disable','2',enabled.revision,null,other)).status,409);
    const collisions=await Promise.all([change('remove_installation','3',enabled.revision,'123'),
      change('remove_installation','4',enabled.revision,'124')]);
    assert.deepEqual(collisions.map(result=>result.status).sort(),[200,409]);
    const removed=await collisions.find(result=>result.ok).json();
    assert.equal(removed.enabled,true);
    assert.equal(removed.excluded_installations.length,1);
    const restored=await(await change('restore_installation','5',removed.revision,removed.excluded_installations[0])).json();
    assert.equal(restored.enabled,true);
    assert.deepEqual(restored.excluded_installations,[]);
    assert.deepEqual((await(await members('123','april')).json()).match,{user_id:'501',login:'April',revision:null});
    assert.equal((await(await members('123','apr')).json()).match,null);
    assert.equal((await member('d','123',restored.revision,'502','April')).status,409);
    assert.equal((await member('d','123',restored.revision,'501','April',null,other)).status,409);
    const granted=await(await member('d','123',restored.revision,'501','April')).json();
    assert.equal(granted.login,'April');
    assert.deepEqual((await(await members('124')).json()).members,[]);
    const revoked=await(await member('e','123',restored.revision,'501',null,granted.revision)).json();
    assert.equal(revoked.login,null);
    assert.equal((await member('f','123',restored.revision,'501','April')).status,409);
    const grantedAgain=await(await member('f','123',restored.revision,'501','April',revoked.revision)).json();
    assert.equal(grantedAgain.login,'April');
    assert.deepEqual(await(await member('e','123',restored.revision,'501',null,granted.revision)).json(),revoked);
    assert.equal((await(await members('123')).json()).members.length,1);
    const firstRemoval=await(await change('remove_installation','6',restored.revision,'123')).json();
    const off=await(await change('remove_installation','7',firstRemoval.revision,'124')).json();
    assert.equal(off.enabled,false);
    assert.equal((await members('123')).status,409);
    assert.deepEqual(await(await change('enable','1',null)).json(),enabled);
    const parent=await(await f.req(route,{token})).json();
    assert.equal(parent.policy.revision,off.revision);
    assert.equal(parent.policy.enabled,false);
    assert.equal(parent.accounts[0].default_bot_id,null);
    assert.deepEqual(parent.accounts[0].default_choices,[]);
    assert.deepEqual(await(await prefer('a','81')).json(),initialDefault);
    assert.equal((await(await f.req(route,{token})).json()).accounts[0].default_bot_id,null);
    assert.equal(JSON.stringify(parent).includes(host.public_key),false);
    assert.equal((await change('enable','8',off.revision)).status,200);
    assert.deepEqual((await(await members('123')).json()).members,[]);
    const policy=(await(await f.req(route,{token})).json()).policy;
    const setHandle=async handle=>{
      const operation_key='9'.repeat(32);
      const host_proof=await host.sign('policy',[bot,'set_handle',operation_key,policy.revision,null,handle]);
      return f.req(route+'/policy',{method:'POST',token,body:{action:'set_handle',operation_key,
        expected_revision:policy.revision,installation_id:null,handle,host_proof}});
    };
    const alias=await(await setHandle('script-reviewer')).json();
    assert.equal(alias.handle,'script-reviewer');
    assert.deepEqual(await(await setHandle('script-reviewer')).json(),alias);
    assert.equal((await setHandle('other-bot')).status,409);
    assert.equal((await(await f.req(route,{token})).json()).policy.handle,'script-reviewer');
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('GitHub 评论签名固定原仓库、线程与授权 Bot',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const {token}=await f.connect();
    const owner=(await(await f.req('/session',{token})).json()).account_ref;
    const db=f.env.HETU_CLOUD_DB;
    const appId='100', clientId='fixture-github', secret='github-signature-fixture';
    const pkcs8=Buffer.from(await crypto.subtle.exportKey('pkcs8',privateKey)).toString('base64');
    Object.assign(f.env,{HETU_GITHUB_APP_ID:appId,HETU_GITHUB_APP_SLUG:'hetu-bot',HETU_GITHUB_CLIENT_ID:clientId,
      HETU_GITHUB_CLIENT_SECRET:'fixture-secret',HETU_GITHUB_WEBHOOK_SECRET:secret,
      HETU_GITHUB_APP_PRIVATE_KEY:'-----BEGIN PRIVATE KEY-----\n'+pkcs8+'\n-----END PRIVATE KEY-----'});
    const bot='bot_12345678-1234-4234-8234-123456789abc';
    const second='bot_12345678-1234-4234-8234-123456789abd';
    const host=await linearHost(owner,'hetu-github-host/v1');
    await run(db,'INSERT INTO github_account_links '+
      '(owner,app_id,client_id,user_id,login,installations,checked_at,sequence) VALUES(?,?,?,?,?,?,unixepoch(),1)',
    owner,appId,clientId,'81','creator',JSON.stringify([
      {id:'123',account:'studio',selection:'all'},{id:'124',account:'orchard',selection:'all'}
    ]));
    for(const [index,botId] of [bot,second].entries()){
      await run(db,'INSERT INTO github_bot_policy_operations '+
        '(owner,app_id,client_id,bot_id,operation_key,revision,action,host_key,enabled,excluded_installations) VALUES (?,?,?,?,?,?,?,?,1,?)',
      owner,appId,clientId,botId,String(1+index).repeat(32),String(1+index).repeat(64),'enable',host.public_key,'[]');
      await run(db,'INSERT INTO github_bot_handles VALUES(?,?,?,?,?)',owner,appId,clientId,botId,index?'research':'writer');
    }
    await run(db,'INSERT INTO github_bot_defaults VALUES(?,?,?,?,?,?)',owner,appId,clientId,'81',bot,'a'.repeat(64));
    const endpoint=c.site_origin+'/api/hetu/connectors/github/events';
    const payload=(id,text,{sender=81,review=false,pr=false,parent,number=17}={})=>{
      const person={id:sender,type:'User'};
      const thread={number,...(pr?{pull_request:{}}:{})};
      return {action:'created',installation:{id:123},repository:{id:342,full_name:'studio/script'},
        sender:person,[review?'pull_request':'issue']:thread,
        comment:{id,body:text,user:person,created_at:new Date(Math.floor(Date.now()/1000)*1000).toISOString(),
          ...(parent===undefined?{}:{in_reply_to_id:parent})}};
    };
    const originals=new Map();
    const send=(event,{review=false,signingSecret=secret,waitUntil}={})=>{
      const raw=JSON.stringify(event);
      return handle(new Request(endpoint,{method:'POST',headers:{
        'content-type':'application/json','x-github-event':review?'pull_request_review_comment':'issue_comment',
        'x-github-delivery':randomUUID(),'x-hub-signature-256':'sha256='+createHmac('sha256',signingSecret).update(raw).digest('hex'),
      },body:raw}),f.env,waitUntil);
    };
    const row=id=>first(db,'SELECT * FROM github_comment_deliveries WHERE comment_id=?',String(id));
    const received=async id=>unseal((await row(id)).message_box,f.env.HETU_CLOUD_ENCRYPTION_KEY);
    let installations=0,wrongRepository=false,missingInstallation=false,changedThread=false,beforeLive;
    const posted=[];
    const reviewed=id=>first(db,'SELECT root_comment_id FROM github_comment_review_threads WHERE delivery_id=?',id);
    let losePost=false;
    let hideInlineReply=false;
    let loseSelectionPage=false, hiddenSelectionPage;
    let limitSelectionPage=false, limitedSelectionPosts=0;
    let pullRequestsOnly=false, readOnly=false;
    const permissionRequests=[];
    const jwtKey=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
    f.state.github=async(url,options)=>{
      assert.equal(options.redirect,'error');
      if(url.pathname==='/app/installations/123/access_tokens'){
        installations++;
        const parts=options.headers.authorization.slice(7).split('.');
        assert.equal(JSON.parse(Buffer.from(parts[1],'base64url')).iss,clientId);
        assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5',jwtKey,Buffer.from(parts[2],'base64url'),
          encoder.encode(parts.slice(0,2).join('.'))),true);
        const narrowed=JSON.parse(options.body);
        assert.deepEqual(narrowed.repository_ids,[342]);
        assert.ok(['read','write'].includes(narrowed.permissions.issues??narrowed.permissions.pull_requests));
        assert.equal(Object.keys(narrowed.permissions).length,1);
        permissionRequests.push(narrowed.permissions);
        if(missingInstallation)return response({},404);
        if(pullRequestsOnly&&!narrowed.permissions.pull_requests ||
           readOnly&&Object.values(narrowed.permissions).includes('write'))return response({},422);
        return response({token:'ghs_fixture'},201);
      }
      assert.equal(options.headers.authorization,'Bearer ghs_fixture');
      if(url.pathname==='/repos/studio/script')return response({id:wrongRepository?343:342,full_name:'studio/script'});
      if(url.pathname==='/repos/studio/script/issues/17/comments'||
          url.pathname==='/repos/studio/script/pulls/17/comments/102/replies'){
        if(options.method==='GET')return response(posted.filter(row=>row.issue_url&&row.id!==hiddenSelectionPage));
        const inline=url.pathname.includes('/pulls/');
        const body=JSON.parse(options.body).body;
        if(limitSelectionPage && body.includes('choose 155 1`')){
          limitedSelectionPosts++;
          return new Response('{}',{status:429,headers:{'retry-after':'17','x-ratelimit-remaining':'0',
            'x-ratelimit-reset':String(Math.floor(Date.now()/1000)+30)}});
        }
        const comment={id:2001+posted.length,body,user:{type:'Bot',login:'hetu-bot[bot]'},
          performed_via_github_app:{id:100},...(inline?{pull_request_url:'https://api.github.com/repos/studio/script/pulls/17',
            in_reply_to_id:102}:{issue_url:'https://api.github.com/repos/studio/script/issues/17'})};
        posted.push(comment);
        if(loseSelectionPage&&comment.body.includes('choose 155 2020`')){
          hiddenSelectionPage=comment.id;
          throw Error('fixture later selection page response lost');
        }
        if(losePost)throw new Error('fixture post response lost');
        return response(comment,201);
      }
      if(url.pathname==='/repos/studio/script/pulls/17/comments'){
        const replies=posted.filter(row=>row.pull_request_url);
        if(hideInlineReply){
          const last=replies.at(-1);
          return response([{...last,id:2999,in_reply_to_id:110}]);
        }
        return response(replies);
      }
      const expected=url.pathname.match(/^\/repos\/studio\/script\/(issues|pulls)\/comments\/(\d+)$/);
      assert.ok(expected);
      const original=originals.get(Number(expected[2]));
      await beforeLive?.();
      if(!original)return response({},404);
      return response({...original, [expected[1]==='issues'?'issue_url':'pull_request_url']:
        'https://api.github.com/repos/studio/script/'+expected[1]+'/'+(changedThread||original.id===990?18:17)});
    };
    const ask=(id,message,options)=>{const event=payload(id,message,options);originals.set(id,event.comment);return event;};
    const firstComment=ask(101,'@hetu-bot 请核对设定');
    assert.equal((await send(firstComment,{signingSecret:'wrong'})).status,401);
    assert.equal(await row(101),null);
    await Promise.all([send(firstComment),send(firstComment)]).then(results=>assert.ok(results.every(r=>r.status===200)));
    assert.equal((await row(101)).bot_id,bot);
    assert.equal(await received(101),'请核对设定');
    assert.doesNotMatch((await row(101)).message_box,/核对/);
    const requests=installations;
    await send(firstComment);
    assert.equal(installations,requests);
    const review=ask(102,'@hetu-bot research 核对这一行',{review:true});
    assert.equal((await send(review,{review:true})).status,200);
    assert.equal(await received(102),'核对这一行');
    assert.equal((await row(102)).bot_id,second);
    assert.equal((await row(102)).event_type,'pull_request_review_comment');
    const nested=ask(110,'@hetu-bot research 继续核对这一行',{review:true,parent:102});
    assert.equal((await send(nested,{review:true})).status,200);
    const nestedId=(await row(110)).id;
    assert.equal((await reviewed(nestedId)).root_comment_id,'102');
    ask(990,'另一条 PR 的原评论',{review:true});
    const wrongParent=ask(111,'@hetu-bot research 错误的 PR',{review:true,parent:990});
    assert.equal((await send(wrongParent,{review:true})).status,200);
    assert.equal((await row(111)).message_box,null);
    const nonRoot=ask(112,'@hetu-bot research 父评论也是回复',{review:true,parent:110});
    assert.equal((await send(nonRoot,{review:true})).status,200);
    assert.equal((await row(112)).message_box,null);
    assert.equal((await send(ask(109,'@hetu-bot 核对 PR',{pr:true}))).status,200);
    assert.equal(await received(109),'核对 PR');
    const denied=ask(103,'@hetu-bot research 未授权',{sender:82});
    await send(denied);
    assert.equal((await row(103)).message_box,null);
    await run(db,'INSERT INTO github_bot_members VALUES(?,?,?,?,?,?,?,?)',owner,appId,clientId,second,'123','82','reviewer','b'.repeat(64));
    await send(denied);
    assert.equal((await row(103)).message_box,null);
    assert.equal((await send(ask(104,'@hetu-bot research 现已授权',{sender:82}))).status,200);
    assert.equal(await received(104),'现已授权');
    wrongRepository=true;
    await send(ask(105,'@hetu-bot 核对仓库'));
    assert.equal((await row(105)).message_box,null);
    wrongRepository=false;
    missingInstallation=true;
    const beforeMissingInstallation=permissionRequests.length;
    await send(ask(106,'@hetu-bot 核对安装'));
    assert.equal((await row(106)).message_box,null);
    assert.deepEqual(permissionRequests.slice(beforeMissingInstallation),[{issues:'read'}]);
    missingInstallation=false;
    changedThread=true;
    await send(ask(107,'@hetu-bot 核对评论'));
    assert.equal((await row(107)).message_box,null);
    changedThread=false;
    beforeLive=async()=>{
      const operation_key='6'.repeat(32),policy_revision='2'.repeat(64),expected_revision='b'.repeat(64),user_id='82';
      const host_proof=await host.sign('member',[second,'123',operation_key,user_id,policy_revision,expected_revision,null]);
      const revoked=await f.req('/bots/'+second+'/connectors/github/installations/123/members',{method:'POST',token,
        body:{operation_key,policy_revision,expected_revision,user_id,login:null,host_proof}});
      assert.equal(revoked.status,200);
    };
    await send(ask(108,'@hetu-bot research 迟到授权',{sender:82}));
    assert.equal((await row(108)).message_box,null);
    assert.equal((await row(104)).message_box,null);
    assert.equal(await received(101),'请核对设定');
    const removeInstallation=async(installation_id,expected_revision)=>{
      const action='remove_installation',operation_key=installation_id==='124'?'7'.repeat(32):'8'.repeat(32);
      const host_proof=await host.sign('policy',[bot,action,operation_key,expected_revision,installation_id]);
      const response=await f.req('/bots/'+bot+'/connectors/github/policy',{method:'POST',token,
        body:{action,operation_key,expected_revision,installation_id,host_proof}});
      assert.equal(response.status,200);
      return response.json();
    };
    const partial=await removeInstallation('124','1'.repeat(64));
    assert.equal(await received(101),'请核对设定');
    const numbered=(await row(101)).id;
    const listOrGet=async(action,id=null,device=host)=>{
      const proof=await device.sign(action,id);
      return f.req('/github-deliveries'+(id?'/'+id+'/'+action:''),{method:'POST',token,body:{proof}});
    };
    const foreign=await linearHost(owner,'hetu-github-host/v1');
    assert.deepEqual(await(await listOrGet('list',null,foreign)).json(),{deliveries:[]});
    assert.equal((await listOrGet('claim',numbered,foreign)).status,404);
    const listed=(await(await listOrGet('list')).json()).deliveries.find(delivery=>delivery.id===numbered);
    assert.equal(listed.repository_id,'342');
    assert.equal(listed.text,undefined);
    assert.equal((await listOrGet('authorize',numbered)).status,404);
    const firstPickup=await(await listOrGet('claim',numbered)).json();
    const retriedPickup=await(await listOrGet('claim',numbered)).json();
    assert.deepEqual(retriedPickup,firstPickup);
    assert.equal(firstPickup.text,'请核对设定');
    const receipt=await(await listOrGet('received',numbered)).json();
    assert.equal(receipt.id,numbered);
    assert.ok(receipt.received_at);
    assert.equal((await row(101)).message_box,null);
    assert.ok(!(await(await listOrGet('list')).json()).deliveries.some(delivery=>delivery.id===numbered));
    assert.equal((await listOrGet('claim',numbered)).status,404);
    assert.deepEqual(await(await listOrGet('authorize',numbered)).json(),{id:numbered,authorized:true});
    beforeLive=undefined;
    const reply=async(id,text,device=host)=>{
      const proof=await device.sign('reply',[id,await sha(text)]);
      return f.req('/github-deliveries/'+id+'/reply',{method:'POST',token,body:{proof,text}});
    };
    assert.equal((await reply(numbered,'固定答复',foreign)).status,404);
    assert.equal((await(await listOrGet('reply-status',numbered)).json()).state,'none');
    losePost=true;
    assert.equal((await(await reply(numbered,'固定答复')).json()).state,'unknown');
    assert.equal((await reply(numbered,'另一份答复')).status,409);
    const foundReply=await(await listOrGet('reply-status',numbered)).json();
    assert.deepEqual(foundReply,{id:numbered,state:'posted',comment_id:'2001'});
    assert.deepEqual(await(await reply(numbered,'固定答复')).json(),foundReply);
    assert.equal(posted.length,1);
    losePost=false;
    const inlineId=(await row(102)).id;
    assert.equal((await listOrGet('claim',inlineId)).status,200);
    assert.equal((await listOrGet('received',inlineId)).status,200);
    assert.deepEqual(await(await reply(inlineId,'原行回复')).json(),{id:inlineId,state:'posted',comment_id:'2002'});
    assert.equal(posted[1].in_reply_to_id,102);
    const nestedPickup=await(await listOrGet('claim',nestedId)).json();
    assert.equal(nestedPickup.reference.comment_id,'110');
    assert.equal(nestedPickup.reference.root_comment_id,'102');
    assert.equal((await listOrGet('received',nestedId)).status,200);
    losePost=true;
    assert.equal((await(await reply(nestedId,'同一行内线程的答复')).json()).state,'unknown');
    assert.equal(posted[2].in_reply_to_id,102);
    hideInlineReply=true;
    assert.equal((await(await listOrGet('reply-status',nestedId)).json()).state,'unknown');
    hideInlineReply=false;
    const nestedPosted=await(await listOrGet('reply-status',nestedId)).json();
    assert.deepEqual(nestedPosted,{id:nestedId,state:'posted',comment_id:'2003'});
    assert.deepEqual(await(await reply(nestedId,'同一行内线程的答复')).json(),nestedPosted);
    assert.equal(posted.length,3);
    const pullRequestId=(await row(109)).id;
    assert.equal((await listOrGet('claim',pullRequestId)).status,200);
    assert.equal((await listOrGet('received',pullRequestId)).status,200);
    pullRequestsOnly=true;
    const beforePullRequest=permissionRequests.length;
    assert.equal((await(await reply(pullRequestId,'原 PR 普通回复')).json()).state,'unknown');
    assert.deepEqual(permissionRequests.slice(beforePullRequest),[{issues:'write'},{pull_requests:'write'}]);
    assert.equal(posted[3].issue_url,'https://api.github.com/repos/studio/script/issues/17');
    assert.equal(posted[3].in_reply_to_id,undefined);
    readOnly=true;
    const beforePullRequestRecovery=permissionRequests.length;
    const pullRequestReply=await(await listOrGet('reply-status',pullRequestId)).json();
    assert.deepEqual(pullRequestReply,{id:pullRequestId,state:'posted',comment_id:'2004'});
    assert.deepEqual(permissionRequests.slice(beforePullRequestRecovery),[{issues:'read'},{pull_requests:'read'}]);
    assert.deepEqual(await(await reply(pullRequestId,'原 PR 普通回复')).json(),pullRequestReply);
    assert.equal(posted.length,4);
    pullRequestsOnly=false;
    readOnly=false;
    await run(db,'UPDATE github_bot_defaults SET bot_id=NULL WHERE owner=? AND user_id=?',owner,'81');
    const ambiguous=ask(120,'@hetu-bot 请处理原来的问题');
    await Promise.all([send(ambiguous),send(ambiguous)]);
    const selectionId=(await row(120)).id;
    const selection=()=>first(db,'SELECT * FROM github_comment_bot_selections WHERE delivery_id=?',selectionId);
    assert.equal((await row(120)).message_box,null);
    assert.doesNotMatch((await selection()).message_box,/处理原来的问题/);
    assert.equal(posted.length,5);
    assert.match(posted[4].body,/research：`@hetu-bot choose 120 1`/);
    assert.match(posted[4].body,/writer：`@hetu-bot choose 120 2`/);
    assert.doesNotMatch(posted[4].body,/处理原来的问题/);
    assert.ok(!(await(await listOrGet('list')).json()).deliveries.some(item=>item.id===selectionId));
    await send(ask(121,'@hetu-bot choose 120 1',{sender:82}));
    await send(ask(122,'@hetu-bot choose 120 1',{number:18}));
    const originalBody=originals.get(120);
    originals.set(120,{...originalBody,body:'修改后的问题'});
    await send(ask(123,'@hetu-bot choose 120 1'));
    originals.set(120,originalBody);
    assert.equal((await row(120)).bot_id,null);
    await send(payload(123,'@hetu-bot choose 120 1'));
    assert.equal((await row(120)).bot_id,null);
    await Promise.all([send(ask(125,'@hetu-bot choose 120 1')),send(ask(126,'@hetu-bot choose 120 2'))]);
    const selected=await selection();
    assert.ok(['125','126'].includes(selected.selected_comment_id));
    assert.equal((await row(120)).bot_id,selected.selected_comment_id==='125'?second:bot);
    assert.equal(await received(120),'请处理原来的问题');
    assert.equal(selected.message_box,null);
    assert.equal((await row(125)).message_box,null);
    assert.equal((await row(126)).message_box,null);
    const chosenDelivery=await(await listOrGet('claim',selectionId)).json();
    assert.equal(chosenDelivery.reference.comment_id,'120');
    assert.equal(chosenDelivery.reference.bot_id,(await row(120)).bot_id);
    assert.equal(chosenDelivery.text,'请处理原来的问题');
    assert.equal((await listOrGet('received',selectionId)).status,200);
    await send(ambiguous);
    assert.equal(posted.length,5);

    const inlineQuestion=ask(130,'@hetu-bot 请看这段',{review:true,parent:102});
    const background=[];
    assert.equal((await send(inlineQuestion,{review:true,waitUntil:task=>background.push(task)})).status,200);
    assert.equal(background.length,1);
    await Promise.all(background);
    assert.equal(posted.length,6);
    assert.equal(posted[5].in_reply_to_id,102);
    const inlineSelectionId=(await row(130)).id;
    const inlineSelection=await first(db,'SELECT * FROM github_comment_bot_selections WHERE delivery_id=?',inlineSelectionId);
    assert.equal((await first(db,'SELECT state FROM github_comment_replies WHERE delivery_id=?',inlineSelection.prompt_attempt_id)).state,'unknown');
    await send(ask(131,'@hetu-bot choose 130 1'));
    assert.equal((await row(130)).bot_id,null);
    await send(ask(132,'@hetu-bot choose 130 1',{review:true,parent:102}),{review:true});
    assert.equal((await row(130)).bot_id,second);
    assert.equal(await received(130),'请看这段');
    assert.equal(posted.length,6);
    await send(ask(136,'@hetu-bot 即将过期的问题'));
    const expiredId=(await row(136)).id;
    await run(db,'UPDATE github_comment_bot_selections SET expires_at=unixepoch()-1 WHERE delivery_id=?',expiredId);
    await send(ask(137,'@hetu-bot choose 136 1'));
    assert.equal((await row(136)).bot_id,null);
    const expiredChoice=await first(db,'SELECT message_box,selected_comment_id FROM github_comment_bot_selections WHERE delivery_id=?',
      expiredId);
    assert.equal(expiredChoice.message_box,null);
    assert.equal(expiredChoice.selected_comment_id,null);
    await send(ask(140,'@hetu-bot 核对待撤权的请求'));
    const revokedSelection=(await row(140)).id;
    assert.equal(posted.length,8);
    await removeInstallation('123',partial.revision);
    await send(ask(141,'@hetu-bot choose 140 2'));
    assert.equal((await row(140)).bot_id,null);
    await send(ask(142,'@hetu-bot choose 140 1'));
    assert.equal((await row(140)).bot_id,second);
    assert.equal((await first(db,'SELECT selected_comment_id FROM github_comment_bot_selections WHERE delivery_id=?',
      revokedSelection)).selected_comment_id,'142');
    assert.equal((await row(101)).message_box,null);
    assert.equal((await row(102)).message_box,null);
    assert.equal((await listOrGet('authorize',numbered)).status,404);
    assert.deepEqual(await(await listOrGet('received',numbered)).json(),receipt);
    assert.deepEqual(await(await listOrGet('reply-status',numbered)).json(),foundReply);

    const otherOwner='fixture-other-github-owner';
    const unnamed='bot_12345678-1234-4234-8234-123456789abe';
    const sameName='bot_12345678-1234-4234-8234-123456789abf';
    await run(db,'INSERT INTO github_account_links (owner,app_id,client_id,user_id,login,installations,checked_at,sequence) ' +
      'VALUES(?,?,?,?,?,?,unixepoch(),2)',otherOwner,appId,clientId,'83','another-author',
    JSON.stringify([{id:'123',account:'studio',selection:'all'}]));
    for (const [index,botId] of [unnamed,sameName].entries()) {
      await run(db,'INSERT INTO github_bot_policy_operations '+
        '(owner,app_id,client_id,bot_id,operation_key,revision,action,host_key,enabled,excluded_installations) VALUES (?,?,?,?,?,?,?,?,1,?)',
      otherOwner,appId,clientId,botId,String(3+index).repeat(32),String(3+index).repeat(64),'enable',host.public_key,'[]');
      await run(db,'INSERT INTO github_bot_members VALUES(?,?,?,?,?,?,?,?)',otherOwner,appId,clientId,botId,'123','81','creator',
        String(3+index).repeat(64));
    }
    await run(db,'INSERT INTO github_bot_handles VALUES(?,?,?,?,?)',otherOwner,appId,clientId,sameName,'research');
    const handleFor=async(scope,botId)=>'bot-'+(await sha(JSON.stringify([appId,clientId,scope,botId]))).slice(0,20);
    const unnamedHandle=await handleFor(otherOwner,unnamed);
    const researchHandle=(await(await f.req('/bots/'+second+'/connectors/github',{token})).json()).policy.public_handle;
    assert.equal(researchHandle,await handleFor(owner,second));
    losePost=false;
    await send(ask(150,'@hetu-bot 请审阅新问题'));
    const expanded=(await first(db,'SELECT options FROM github_comment_bot_selections WHERE delivery_id=?',(await row(150)).id));
    const options=JSON.parse(expanded.options);
    assert.equal(options.length,3);
    assert.equal(options.find(row=>row.bot_id===unnamed).label,unnamedHandle);
    assert.equal(options.find(row=>row.bot_id===second).label,`research（${researchHandle}）`);
    assert.equal(options.find(row=>row.bot_id===sameName).label,`research（${await handleFor(otherOwner,sameName)}）`);
    const unnamedOption=options.findIndex(row=>row.bot_id===unnamed)+1;
    await send(ask(151,`@hetu-bot choose 150 ${unnamedOption}`));
    assert.equal((await row(150)).bot_id,unnamed);
    await send(ask(152,`@hetu-bot ${researchHandle} 直接查询原 Bot`));
    assert.equal((await row(152)).bot_id,second);
    assert.equal(await received(152),'直接查询原 Bot');
    await send(ask(153,`@hetu-bot ${await handleFor(owner,bot)} 已撤权的目标`));
    assert.equal((await row(153)).message_box,null);
    const postedBeforeAmbiguousAlias=posted.length;
    await send(ask(154,'@hetu-bot research 同名候选'));
    assert.equal(posted.length,postedBeforeAmbiguousAlias+1);
    assert.equal((await row(154)).bot_id,null);

    const manyBots=JSON.stringify(Array.from({length:2017},(_,index)=>({
      id:'bot_12345678-1234-4234-8234-'+String(100000+index).padStart(12,'0'),
      operation:String(100000+index).padStart(32,'0'),revision:String(100000+index).padStart(64,'0'),
      handle:'long-github-review-helper-'+String(index).padStart(5,'0'),
    })));
    await db.batch([
      db.prepare('INSERT INTO github_bot_policy_operations '+
        '(owner,app_id,client_id,bot_id,operation_key,revision,action,host_key,enabled,excluded_installations) '+
        "SELECT ?,?,?,json_extract(value,'$.id'),json_extract(value,'$.operation'),json_extract(value,'$.revision'),'enable',?,1,'[]' FROM json_each(?)")
        .bind(otherOwner,appId,clientId,host.public_key,manyBots),
      db.prepare("INSERT INTO github_bot_members SELECT ?,?,?,json_extract(value,'$.id'),'123','81','creator',json_extract(value,'$.revision') FROM json_each(?)")
        .bind(otherOwner,appId,clientId,manyBots),
      db.prepare("INSERT INTO github_bot_handles SELECT ?,?,?,json_extract(value,'$.id'),json_extract(value,'$.handle') FROM json_each(?)")
        .bind(otherOwner,appId,clientId,manyBots),
    ]);
    limitSelectionPage=true;
    loseSelectionPage=true;
    const beforeLargeSelection=posted.length;
    const largeRequest=ask(155,'@hetu-bot 从完整候选中选择');
    assert.equal((await send(largeRequest)).status,200);
    const largeId=(await row(155)).id;
    const largeSelection=await first(db,'SELECT * FROM github_comment_bot_selections WHERE delivery_id=?',largeId);
    const largeOptions=JSON.parse(largeSelection.options);
    assert.equal(largeOptions.length,2020);
    assert.equal(limitedSelectionPosts,1);
    assert.equal(posted.length,beforeLargeSelection);
    const rate=await first(db,'SELECT retry_at,retries FROM github_comment_reply_rate_limits WHERE delivery_id=?',
      largeSelection.prompt_attempt_id);
    assert.equal(rate.retries,1);
    assert.ok(rate.retry_at>Math.floor(Date.now()/1000)+17);
    const beforeCooldownReplay=installations;
    await send(largeRequest);
    assert.equal(installations,beforeCooldownReplay);
    assert.equal(posted.length,beforeLargeSelection);
    limitSelectionPage=false;
    await run(db,'UPDATE github_comment_reply_rate_limits SET retry_at=unixepoch()-1 WHERE delivery_id=?',
      largeSelection.prompt_attempt_id);
    await Promise.all([send(largeRequest),send(largeRequest)]);
    const pages=posted.slice(beforeLargeSelection);
    assert.equal(pages.length,5);
    for(const item of pages)assert.ok(Buffer.byteLength(item.body)<=32100);
    assert.deepEqual(pages.flatMap(page=>Array.from(page.body.matchAll(/choose 155 (\d+)/g),match=>Number(match[1]))),
      Array.from({length:2020},(_,i)=>i+1));
    assert.ok(hiddenSelectionPage);
    const endingChoice=ask(156,'@hetu-bot choose 155 2020');
    assert.equal((await send(endingChoice)).status,503);
    assert.equal((await row(155)).bot_id,null);
    hiddenSelectionPage=undefined;
    assert.equal((await send(endingChoice)).status,200);
    assert.equal((await row(155)).bot_id,largeOptions[2019].bot_id);
    assert.equal(await received(155),'从完整候选中选择');
    await send(largeRequest);
    assert.equal(posted.length,beforeLargeSelection+5);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Linear 从原设备授权本人并核对同一工作区的管理员安装',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin, platform?.env.HETU_CLOUD_DB);
    const auth=await f.connect(), other=await f.connect();
    const bot='bot_12345678-1234-4234-8234-123456789abc';
    const route='/bots/'+bot+'/connectors/linear';
    assert.deepEqual(await (await f.req(route,{token:auth.token})).json(),
      {configured:false,workspaces:[],operations:[]});
    f.env.HETU_LINEAR_CLIENT_ID='fixture-client';
    f.env.HETU_LINEAR_CLIENT_SECRET='fixture-secret';
    assert.equal((await f.req(route,{cookie:auth.cookie})).status,403);
    const workspace='12345678-0000-4000-8000-000000000001';
    const wrongWorkspace='12345678-0000-4000-8000-000000000002';
    const user='12345678-0000-4000-8000-000000000003';
    const app='12345678-0000-4000-8000-000000000004';
    const guest='12345678-0000-4000-8000-000000000005';
    const providerTokens=new Map(), challenges=new Map();
    let exchanges=0;
    const reachedToken=Promise.withResolvers(), resumeToken=Promise.withResolvers();
    f.state.linear=async (url,options)=>{
      assert.equal(options.redirect,'manual');
      if (url.pathname==='/oauth/token') {
        exchanges++;
        const code=options.body.get('code'), expected=challenges.get(code);
        assert.equal(options.body.get('redirect_uri'),c.site_origin+'/api/hetu/connectors/linear/callback');
        assert.equal(options.body.get('client_secret'),'fixture-secret');
        const challenge=b64(await crypto.subtle.digest('SHA-256',encoder.encode(options.body.get('code_verifier'))));
        assert.equal(challenge,expected.code_challenge);
        if (code==='lost') throw new Error('upstream return lost');
        if (code==='racing-user') {
          reachedToken.resolve();
          await resumeToken.promise;
        }
        const token='fixture-'+code;
        providerTokens.set(token,expected);
        return response({token_type:'bearer',scope:expected.scope.replaceAll(',',' '),
          access_token:token,refresh_token:'fixture-refresh',expires_in:86400});
      }
      assert.equal(url.pathname,'/graphql');
      assert.match(JSON.parse(options.body).query,/viewer.*organization/);
      const token=options.headers.authorization.replace('Bearer ','');
      const expected=providerTokens.get(token);
      const request=JSON.parse(options.body);
      if(request.query.includes('HetuLinearMembers')) {
        assert.equal(expected.actor,'app');
        assert.deepEqual(request.variables.filter.active,{eq:true});
        assert.deepEqual(request.variables.filter.app,{eq:false});
        const guestRow={id:guest,displayName:'访客甲',active:true,app:false,guest:true};
        const nodes=request.variables.filter.id
          ?[guestRow].filter(row=>row.id===request.variables.filter.id.eq)
          :[guestRow,{id:user,displayName:'本人',active:true,app:false,guest:false},
            {id:app,displayName:'应用',active:true,app:true,guest:false}];
        return response({data:{viewer:{id:app,app:true},organization:{id:workspace},
          users:{nodes,pageInfo:{hasNextPage:false,endCursor:null}}}});
      }
      return response({data:{
        viewer:{id:expected.actor==='app'?app:user,name:expected.actor==='app'?'河图':'测试作者',
          active:true,app:expected.actor==='app'},
        organization:{id:['fixture-wrong','fixture-more'].includes(token)?wrongWorkspace:workspace,
          name:'测试工作区',urlKey:'test-workspace'}
      }});
    };
    const start=(input,token=auth.token)=>f.req(route,{method:'POST',token,body:input});
    const list=async(token=auth.token)=>(await f.req(route,{token})).json();
    const authInput={operation_key:'1'.repeat(32),actor:'user'};
    const installInput={operation_key:'2'.repeat(32),actor:'app',workspace_id:workspace};
    async function redirect(flow,code) {
      const url=new URL(flow.authorization_url);
      assert.equal(url.origin,'https://linear.app');
      assert.equal(url.searchParams.get('prompt'),'consent');
      assert.equal(url.searchParams.get('code_challenge_method'),'S256');
      challenges.set(code,Object.fromEntries(url.searchParams));
      return f.req('/connectors/linear/callback?'+new URLSearchParams({state:url.searchParams.get('state'),code}));
    }
    assert.equal((await start(installInput)).status,409);
    const prepared=await (await start(authInput)).json();
    assert.deepEqual(await (await start(authInput)).json(),prepared);
    assert.equal((await start(authInput,other.token)).status,409);
    assert.deepEqual((await list(other.token)).operations,[]);
    assert.equal((await redirect(prepared,'user')).status,200);
    assert.match(await (await redirect(prepared,'user')).text(),/授权已完成/);
    assert.equal(exchanges,1);
    assert.equal((await list()).workspaces[0].app_user_id,null);
    assert.equal((await list()).workspaces[0].user_id,user);
    const foreign=await (await start(installInput)).json();
    assert.match(await (await redirect(foreign,'wrong')).text(),/未完成/);
    assert.equal((await list()).workspaces[0].app_user_id,null);
    const accepted=await (await start({...installInput,operation_key:'3'.repeat(32)})).json();
    assert.match(await (await redirect(accepted,'app')).text(),/授权已完成/);
    assert.equal((await list()).workspaces[0].app_user_id,app);
    assert.equal((await list()).operations[0].phase,'completed');
    assert.ok(!JSON.stringify(await list()).includes('fixture-refresh'));
    const sealed=(await first(f.env.HETU_CLOUD_DB,'SELECT credential_box FROM linear_app_installations')).credential_box;
    assert.ok(!sealed.includes('fixture-app'));
    assert.equal((await unseal(sealed,f.env.HETU_CLOUD_ENCRYPTION_KEY)).workspace_id,workspace);
    const lost=await (await start({...installInput,operation_key:'4'.repeat(32)})).json();
    await redirect(lost,'lost');
    await redirect(lost,'lost');
    assert.equal(exchanges,4);
    assert.equal((await list()).operations[0].phase,'unknown');
    assert.equal((await list()).workspaces[0].app_user_id,app);
    const revoked=await (await start({...authInput,operation_key:'5'.repeat(32)},other.token)).json();
    assert.equal((await f.req('/auth/logout',{method:'POST',token:other.token})).status,200);
    assert.equal((await redirect(revoked,'expired-device')).status,409);
    assert.equal(exchanges,4);

    const otherBot='bot_12345678-1234-4234-8234-123456789abd';
    const identity=await (await f.req('/session',{token:auth.token})).json();
    const host=await linearHost(identity.account_ref);
    async function change(action,key,expected_revision,selectedBot=bot,value) {
      const operation_key=key.repeat(32);
      const host_proof=action==='enable' ? await host.sign('enable',[selectedBot,workspace,operation_key,expected_revision])
        : undefined;
      return f.req('/bots/'+selectedBot+'/connectors/linear/'+workspace+'/policy',{
        method:'POST',token:auth.token,body:{action,operation_key,expected_revision,
          ...(action==='set_handle'?{handle:value}:{member_id:value}),host_proof}
      });
    }
    assert.equal((await change('set_default','6',null)).status,409);
    const [attemptA,attemptB]=await Promise.all([change('enable','7',null),change('enable','8',null,otherBot)]);
    assert.deepEqual([attemptA.status,attemptB.status].sort(),[200,409]);
    const enabled=await (attemptA.status===200?attemptA:attemptB).json();
    const originalBot=enabled.bot_id, siblingBot=originalBot===bot?otherBot:bot;
    const firstKey=originalBot===bot?'7':'8';
    assert.equal(enabled.enabled,true);
    const extra=await (await change('enable','9',enabled.revision,siblingBot)).json();
    const defaultSet=await (await change('set_default','a',extra.revision,originalBot)).json();
    assert.equal(defaultSet.default_bot_id,originalBot);
    assert.equal((await change('clear_default','b',defaultSet.revision,siblingBot)).status,409);
    const cleared=await (await change('clear_default','b',defaultSet.revision,originalBot)).json();
    assert.equal(cleared.default_bot_id,null);
    assert.equal(cleared.enabled,true);
    const restoredDefault=await (await change('set_default','e',cleared.revision,originalBot)).json();
    const removed=await (await change('disable','c',restoredDefault.revision,originalBot)).json();
    assert.equal(removed.enabled,false);
    assert.equal(removed.default_bot_id,null);
    assert.deepEqual(await (await change('enable',firstKey,null,originalBot)).json(), enabled);
    assert.equal((await change('disable',firstKey,enabled.revision,originalBot)).status,409);
    assert.equal((await change('set_default','d',defaultSet.revision,siblingBot)).status,409);
    const sibling=await (await f.req('/bots/'+siblingBot+'/connectors/linear',{token:auth.token})).json();
    assert.equal(sibling.workspaces[0].enabled,true);
    assert.equal(sibling.workspaces[0].revision,removed.revision);
    assert.equal(sibling.workspaces[0].app_user_id,app);

    const memberRoute='/bots/'+siblingBot+'/connectors/linear/'+workspace+'/members';
    const page=await (await f.req(memberRoute+'?q='+encodeURIComponent('访客'),{token:auth.token})).json();
    assert.deepEqual(page,{members:[{id:guest,name:'访客甲',guest:true}],next_cursor:null});
    assert.equal((await change('grant','0',removed.revision,siblingBot,wrongWorkspace)).status,409);
    const granted=await (await change('grant','0',removed.revision,siblingBot,guest)).json();
    assert.deepEqual(granted.members,page.members);
    assert.equal((await change('grant','0',removed.revision,siblingBot,wrongWorkspace)).status,409);
    const revokedMember=await (await change('revoke','f',granted.revision,siblingBot,guest)).json();
    assert.deepEqual(revokedMember.members,[]);
    assert.deepEqual(await (await change('grant','0',removed.revision,siblingBot,guest)).json(),granted);
    const lateUser=await (await start({...authInput,operation_key:'a'.repeat(32)})).json();
    const lateApp=await (await start({...installInput,operation_key:'b'.repeat(32)})).json();
    const extraWorkspace=await (await start({...authInput,operation_key:'d'.repeat(32)})).json();
    assert.match(await (await redirect(extraWorkspace,'more')).text(),/授权已完成/);
    const racing=await (await start({...authInput,operation_key:'e'.repeat(32)})).json();
    const racingCallback=redirect(racing,'racing-user');
    await Promise.race([reachedToken.promise,racingCallback.then(()=>assert.fail('原 Linear 换码未开始'))]);
    const unlinked=await (await change('unlink','f',revokedMember.revision,originalBot)).json();
    assert.equal(unlinked.error.code,'linear_operation_conflict');
    const unlinkKey='e1'.repeat(16);
    const unlink=()=>f.req(route+'/'+workspace+'/policy',{method:'POST',token:auth.token,
      body:{action:'unlink',operation_key:unlinkKey,expected_revision:revokedMember.revision}});
    let removedLink;
    try { removedLink=await (await unlink()).json(); }
    finally { resumeToken.resolve(); }
    assert.equal(removedLink.enabled,false);
    assert.match(await (await racingCallback).text(),/未完成/);
    assert.deepEqual((await list()).workspaces.map(row=>row.workspace_id),[wrongWorkspace]);
    assert.match(await (await redirect(lateUser,'late-user')).text(),/未完成/);
    assert.match(await (await redirect(lateApp,'late-app')).text(),/未完成/);
    assert.deepEqual((await list()).workspaces.map(row=>row.workspace_id),[wrongWorkspace]);
    const fresh=await (await start({...authInput,operation_key:'c'.repeat(32)})).json();
    assert.match(await (await redirect(fresh,'fresh-user')).text(),/授权已完成/);
    assert.deepEqual(await (await unlink()).json(),removedLink);
    assert.equal((await list()).workspaces[0].app_user_id,app);
    assert.equal((await list()).workspaces[0].enabled,false);
    const reenabled=await (await change('enable','1',removedLink.revision,originalBot)).json();
    const named=await (await change('set_handle','6',reenabled.revision,originalBot,'reviewer')).json();
    assert.equal(named.handle,'reviewer');
    assert.deepEqual(await (await change('set_handle','6',reenabled.revision,originalBot,'reviewer')).json(),named);
    assert.equal((await change('set_handle','6',reenabled.revision,originalBot,'another')).status,409);
    assert.equal((await change('set_handle','7',named.revision,originalBot,'Invalid')).status,400);
    const otherEnabled=await (await change('enable','2',named.revision,siblingBot)).json();
    const taken=await change('set_handle','3',otherEnabled.revision,siblingBot,'reviewer');
    assert.equal((await taken.json()).error.code,'linear_handle_taken');
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Linear 安装凭据刷新共享原租约、恢复丢回包并核对原安装身份',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const {token}=await f.connect();
    const account=await (await f.req('/session',{token})).json();
    const {env}=f, db=env.HETU_CLOUD_DB, client='fixture-client';
    Object.assign(env,{HETU_LINEAR_CLIENT_ID:client,HETU_LINEAR_CLIENT_SECRET:'fixture-only'});
    const workspace=randomUUID(), app=randomUUID(), member=randomUUID(), owner=randomUUID();
    const bot='bot_12345678-1234-4234-8234-123456789abc';
    const route='/bots/'+bot+'/connectors/linear/'+workspace+'/members';
    await run(db,'INSERT INTO linear_workspace_links VALUES (?,?,?,?,?,?)',
      account.account_ref,workspace,'测试工作区','fixture',owner,'作者');
    const source={client_id:client,workspace_id:workspace,app_user_id:app,
      access_token:'expired-fixture-access',refresh_token:'original-fixture-refresh',
      expires_at:Math.floor(Date.now()/1000)-10};
    const original=await seal(source,env.HETU_CLOUD_ENCRYPTION_KEY);
    await run(db,'INSERT INTO linear_app_installations VALUES (?,?,?,?,unixepoch())',client,workspace,app,original);
    const current=async()=>(await first(db,'SELECT credential_box FROM linear_app_installations WHERE workspace_id=?',workspace)).credential_box;
    const attempt=()=>first(db,'SELECT * FROM linear_app_refreshes WHERE workspace_id=?',workspace);
    const lookup=()=>f.req(route,{token});
    const reached=Promise.withResolvers(), resume=Promise.withResolvers();
    const used=[];
    let foreignIdentity=true, refused=false;
    f.state.linear=async (url,options)=>{
      if(url.pathname==='/oauth/token'){
        assert.equal(options.body.get('grant_type'),'refresh_token');
        assert.equal(options.body.get('client_id'),client);
        assert.equal(options.body.has('client_secret'),false);
        used.push(options.body.get('refresh_token'));
        if(used.length===1) {
          reached.resolve();
          await resume.promise;
          throw Error('Linear 已轮换，原刷新回包丢失');
        }
        if(refused)return response({error:'invalid_grant'},400);
        return response({token_type:'Bearer',scope:['read','app:mentionable','app:assignable'],
          access_token:'new-fixture-access',refresh_token:'new-fixture-refresh',expires_in:86400});
      }
      assert.equal(url.pathname,'/graphql');
      const {query}=JSON.parse(options.body);
      if(refused)return response({},401);
      assert.equal(options.headers.authorization,'Bearer new-fixture-access');
      if(query.includes('HetuLinearIdentity'))return response({data:{
        viewer:{id:app,app:true,active:true},organization:{id:foreignIdentity?randomUUID():workspace}
      }});
      return response({data:{viewer:{id:app,app:true},organization:{id:workspace},
        users:{nodes:[{id:member,displayName:'原工作区成员',guest:false,app:false,active:true}],
          pageInfo:{hasNextPage:false,endCursor:null}}}});
    };
    const initial=lookup();
    await Promise.race([reached.promise,initial.then(()=>assert.fail('未开始原凭据刷新'))]);
    try{
      assert.equal((await lookup()).status,503);
      assert.deepEqual(used,['original-fixture-refresh']);
    }finally{resume.resolve();}
    assert.equal((await initial).status,503);
    const started=(await attempt()).started_at;
    assert.equal(await current(),original);
    assert.equal((await lookup()).status,503);
    assert.equal(await current(),original);
    assert.equal((await attempt()).started_at,started);

    foreignIdentity=false;
    const page=await lookup();
    assert.equal(page.status,200);
    assert.deepEqual(await page.json(),{members:[{id:member,name:'原工作区成员',guest:false}],next_cursor:null});
    const recovered=await current();
    const pair=await unseal(recovered,env.HETU_CLOUD_ENCRYPTION_KEY);
    assert.equal(pair.access_token,'new-fixture-access');
    assert.equal(pair.refresh_token,'new-fixture-refresh');
    assert.deepEqual(used,Array(3).fill('original-fixture-refresh'));

    refused=true;
    const rejected=await lookup();
    assert.equal(rejected.status,409);
    assert.equal((await rejected.json()).error.code,'linear_installation_expired');
    assert.equal((await lookup()).status,409);
    assert.deepEqual(used,[...Array(3).fill('original-fixture-refresh'),'new-fixture-refresh']);
    assert.equal((await attempt()).refused,1);
    assert.equal(await current(),recovered);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Linear 定时任务续期闲置绑定，同一安装并发只轮换一次',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const {env}=f, db=env.HETU_CLOUD_DB, client='fixture-client';
    env.HETU_LINEAR_CLIENT_ID=client;
    const now=Math.floor(Date.now()/1000);
    const owner='a'.repeat(64), bot='bot_12345678-1234-4234-8234-123456789abc';
    async function installation(name,{offset=300,linked=true,bound=true,clientId=client}={}){
      const workspace=randomUUID(), app=randomUUID();
      const box=await seal({client_id:clientId,workspace_id:workspace,app_user_id:app,
        access_token:'old-'+name,refresh_token:'refresh-'+name,expires_at:now+offset},env.HETU_CLOUD_ENCRYPTION_KEY);
      await run(db,'INSERT INTO linear_app_installations VALUES (?,?,?,?,unixepoch())',clientId,workspace,app,box);
      if(linked)await run(db,'INSERT INTO linear_workspace_links VALUES (?,?,?,?,?,?)',
        owner,workspace,'隔离工作区','fixture',randomUUID(),'作者');
      await run(db,'INSERT INTO linear_workspace_policies VALUES (?,?,?,?,?)',clientId,owner,workspace,'8'.repeat(64),
        JSON.stringify({bots:[{bot_id:bot,app_user_id:app,generation:'9'.repeat(64),
          ...(bound?{host_key:'fixture-execution-host'}:{})}],default_bot_id:bot}));
      return {workspace,app,box,clientId};
    }
    const [idle,fresh,orphan,unbound,foreign,refused,unknown]=await Promise.all([
      installation('idle'),installation('fresh',{offset:22*3600}),installation('orphan',{linked:false}),
      installation('unbound',{bound:false}),installation('foreign',{clientId:'other-client'}),installation('refused'),
      installation('unknown',{offset:-5}),
    ]);
    const projection=async item=>first(db,'SELECT refresh_at FROM linear_app_refresh_schedule WHERE client_id=? AND workspace_id=?',
      item.clientId,item.workspace);
    const read=async item=>(await first(db,'SELECT credential_box FROM linear_app_installations WHERE client_id=? AND workspace_id=?',
      item.clientId,item.workspace)).credential_box;
    const reached=Promise.withResolvers(), release=Promise.withResolvers();
    const calls=[];
    let recoverUnknown=false;
    f.state.linear=async(url,options)=>{
      if(url.pathname==='/oauth/token'){
        assert.equal(options.body.get('client_id'),client);
        assert.equal(options.body.has('client_secret'),false);
        const refresh=options.body.get('refresh_token');
        calls.push(refresh);
        if(refresh==='refresh-idle'){
          reached.resolve();
          await release.promise;
        }else if(refresh==='refresh-refused'){
          return response({error:'invalid_grant'},400);
        }else{
          assert.equal(refresh,'refresh-unknown');
          if(!recoverUnknown)throw Error('原令牌已轮换，回包丢失');
        }
        return response({token_type:'Bearer',scope:'read app:mentionable app:assignable',
          access_token:'new-'+refresh,refresh_token:'new-token-'+refresh,expires_in:86400});
      }
      assert.match(JSON.parse(options.body).query,/HetuLinearIdentity/);
      const original=options.headers.authorization==='Bearer new-refresh-idle'?idle:unknown;
      return response({data:{viewer:{id:original.app,app:true,active:true},organization:{id:original.workspace}}});
    };
    const invoke=()=>linearRefreshWorker.scheduled({cron:'*/5 * * * *',scheduledTime:Date.now()},env);
    const job=invoke();
    await Promise.race([reached.promise,job.then(()=>assert.fail('到期安装未进入定时任务'))]);
    try{
      await invoke();
      assert.equal(calls.filter(value=>value==='refresh-idle').length,1);
    }finally{release.resolve();await job;}
    assert.equal(calls.filter(value=>value==='refresh-idle').length,1);
    assert.equal(calls.filter(value=>value==='refresh-refused').length,1);
    assert.ok(calls.every(value=>['refresh-idle','refresh-refused','refresh-unknown'].includes(value)));
    assert.equal((await projection(refused)).refresh_at,null);
    assert.ok((await projection(unknown)).refresh_at>now);
    assert.ok((await projection(fresh)).refresh_at>now+20*3600);
    assert.equal((await unseal(await read(idle),env.HETU_CLOUD_ENCRYPTION_KEY)).access_token,'new-refresh-idle');
    for(const untouched of [fresh,orphan,unbound,foreign,refused,unknown])assert.equal(await read(untouched),untouched.box);
    for(const untouched of [orphan,unbound,foreign])assert.equal(await projection(untouched),null);

    const originalAttempts=calls.filter(value=>value==='refresh-unknown').length;
    await invoke();
    assert.equal(calls.filter(value=>value==='refresh-unknown').length,originalAttempts);
    await run(db,'UPDATE linear_app_refresh_schedule SET refresh_at=unixepoch()-1 WHERE client_id=? AND workspace_id=?',
      client,unknown.workspace);
    recoverUnknown=true;
    await invoke();
    assert.equal(calls.filter(value=>value==='refresh-unknown').length,originalAttempts+1);
    assert.equal((await unseal(await read(unknown),env.HETU_CLOUD_ENCRYPTION_KEY)).refresh_token,'new-token-refresh-unknown');
    assert.ok((await projection(unknown)).refresh_at>now+20*3600);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Linear 标签只接收原成员的新增事件，创建回执丢失后沿原工单找回会话',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const {token}=await f.connect();
    const account=await (await f.req('/session',{token})).json();
    const {env}=f, db=env.HETU_CLOUD_DB, client='fixture-client', secret='fixture-webhook-only';
    Object.assign(env,{HETU_LINEAR_CLIENT_ID:client,HETU_LINEAR_CLIENT_SECRET:'fixture-only',HETU_LINEAR_WEBHOOK_SECRET:secret});
    const workspace=randomUUID(), app=randomUUID(), owner=randomUUID(), guest=randomUUID(), label=randomUUID();
    const bot='bot_12345678-1234-4234-8234-123456789abc', generation='2'.repeat(64), grant='3'.repeat(64);
    const host=await linearHost(account.account_ref);
    const foreignHost=await linearHost(account.account_ref);
    const encrypted=await seal({client_id:client,workspace_id:workspace,app_user_id:app,
      access_token:'fixture-agent-token',expires_at:Math.floor(Date.now()/1000)+600},env.HETU_CLOUD_ENCRYPTION_KEY);
    await run(db,'INSERT INTO linear_app_installations VALUES (?,?,?,?,unixepoch())',client,workspace,app,encrypted);
    await run(db,'INSERT INTO linear_workspace_links VALUES (?,?,?,?,?,?)',account.account_ref,workspace,
      '隔离工作区','fixture',owner,'作者');
    const policy=(members,revision)=>run(db,'INSERT INTO linear_workspace_policies VALUES (?,?,?,?,?) ' +
      'ON CONFLICT(client_id,owner,workspace_id) DO UPDATE SET revision=excluded.revision,configuration=excluded.configuration',
    client,account.account_ref,workspace,revision,JSON.stringify({bots:[{bot_id:bot,app_user_id:app,generation,
      handle:'reviewer',host_key:host.public_key,members}],default_bot_id:null}));
    await policy([{id:guest,generation:grant}],'4'.repeat(64));
    const event=()=>({type:'Issue',action:'update',organizationId:workspace,actor:{type:'user',id:guest},
      createdAt:new Date().toISOString(),webhookTimestamp:Date.now(),updatedFrom:{labelIds:[]},
      data:{id:randomUUID(),identifier:'TEST-42',title:'隔离标题',description:'隔离描述',
        labels:[{id:label,name:'bot:reviewer'}],labelIds:[label]}});
    const tasks=[];
    const waitUntil=task=>tasks.push(task);
    const background=()=>Promise.all(tasks.splice(0));
    const submit=(input,key=secret)=> {
      const text=JSON.stringify(input);
      const request=new Request(c.site_origin+'/api/hetu/connectors/linear/events',{
        method:'POST',headers:{'content-type':'application/json','linear-signature':createHmac('sha256',key).update(text).digest('hex')},
        body:text,
      });
      return onRequest({request,env,waitUntil});
    };
    const list=async signedHost=>onRequest({env,waitUntil,request:new Request(c.site_origin+'/api/hetu/linear-deliveries',{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({proof:await signedHost.sign('list',null)}),
    })});
    let mutations=0, lookups=0, confirmedSession, mayRecover=false;
    let allowFirstActivity=false, activityWrites=0;
    let selectionActivity, selectionWrites=0;
    f.state.linear=async (url,options)=>{
      assert.equal(url.pathname,'/graphql');
      assert.equal(options.headers.authorization,'Bearer fixture-agent-token');
      const {query,variables}=JSON.parse(options.body);
      if(query.includes('mutation HetuLinearLabelSession')){
        mutations++;
        assert.match(variables.input.externalUrls[0].url,/\/console\/#linear-[a-f0-9]{64}$/);
        confirmedSession={id:randomUUID(),createdAt:new Date().toISOString(),archivedAt:null,
          appUser:{id:app,organization:{id:workspace}},issue:{id:variables.input.issueId},
          externalLinks:variables.input.externalUrls};
        throw Error('已创建，回包丢失');
      }
      if(query.includes('query HetuLinearLabelSessionStatus')){
        lookups++;
        const wrongIssue={...confirmedSession,id:randomUUID(),issue:{id:randomUUID()}};
        const wrongApp={...confirmedSession,id:randomUUID(),appUser:{id:randomUUID(),organization:{id:workspace}}};
        return response({data:{agentSessions:{nodes:[wrongIssue,wrongApp,...(mayRecover?[confirmedSession]:[])],
          pageInfo:{hasNextPage:false,endCursor:null}}}});
      }
      if(query.includes('mutation HetuLinearBotSelection')){
        selectionWrites++;
        const {id,agentSessionId,signal,signalMetadata,content}=variables.input;
        assert.equal(agentSessionId,confirmedSession.id);
        assert.equal(signal,'select');
        selectionActivity={id,signal,signalMetadata,user:{id:app},
          agentSession:{id:agentSessionId,appUser:{id:app,organization:{id:workspace}}},
          content:{__typename:'AgentActivityElicitationContent',body:content.body}};
        return response({data:{agentActivityCreate:{success:true,agentActivity:selectionActivity}}});
      }
      assert.match(query,/mutation HetuLinearAcknowledge/);
      assert.equal(allowFirstActivity,true);
      activityWrites++;
      const {id,content,agentSessionId}=variables.input;
      assert.equal(agentSessionId,confirmedSession.id);
      return response({data:{agentActivityCreate:{success:true,agentActivity:{id,user:{id:app},
        agentSession:{id:agentSessionId,appUser:{id:app,organization:{id:workspace}}},
        content:{__typename:'AgentActivityThoughtContent',body:content.body}}}}});
    };

    assert.equal((await submit(event(),'wrong')).status,401);
    const unchanged=event();
    unchanged.updatedFrom.labelIds=[label];
    const nonHuman=event();
    nonHuman.actor.type='oauthClient';
    const unauthorized=event();
    unauthorized.actor.id=randomUUID();
    assert.deepEqual((await Promise.all([submit(unchanged),submit(nonHuman),submit(unauthorized)])).map(x=>x.status),[200,200,200]);
    await background();
    assert.equal(mutations,0);
    const signed=event();
    assert.deepEqual((await Promise.all([submit(signed),submit(signed)])).map(x=>x.status),[200,200]);
    await background();
    assert.equal(mutations,1);
    const saved=await first(db,'SELECT * FROM linear_label_requests WHERE issue_id=?',signed.data.id);
    assert.equal(saved.state,'unknown');
    assert.equal(saved.requester_id,guest);
    assert.equal(saved.grant_generation,grant);
    assert.ok(!saved.message_box.includes('隔离标题'));
    assert.equal((await first(db,'SELECT count(*) AS total FROM linear_agent_deliveries')).total,0);

    const readsBefore=lookups;
    await run(db,'UPDATE linear_label_requests SET retry_at=0 WHERE id=?',saved.id);
    assert.deepEqual((await (await list(foreignHost)).json()).deliveries,[]);
    await background();
    assert.equal(lookups,readsBefore);
    mayRecover=true;
    allowFirstActivity=true;
    assert.deepEqual((await (await list(host)).json()).deliveries,[]);
    await background();
    assert.equal(lookups,readsBefore+1);
    assert.equal(mutations,1);
    const session=await first(db,'SELECT * FROM linear_agent_sessions WHERE session_id=?',confirmedSession.id);
    assert.equal(session.bot_id,bot);
    assert.equal(session.creator_id,guest);
    const [ready]=(await (await list(host)).json()).deliveries;
    await background();
    assert.equal(ready.session_id,confirmedSession.id);
    const claim=await f.req('/linear-deliveries/'+ready.id+'/claim',{method:'POST',token,
      body:{proof:await host.sign('claim',ready.id)}});
    assert.equal((await claim.json()).delivery.text,'TEST-42\n\n隔离标题\n\n隔离描述');
    const settled=await first(db,'SELECT state,session_id,message_box FROM linear_label_requests WHERE id=?',saved.id);
    assert.deepEqual({...settled},{state:'created',session_id:confirmedSession.id,message_box:null});
    assert.equal(activityWrites,1);
    await submit(signed);
    await background();
    assert.equal(mutations,1);

    mayRecover=false;
    const second=event();
    await submit(second);
    await background();
    assert.equal(mutations,2);
    const revoke=await f.req('/bots/'+bot+'/connectors/linear/'+workspace+'/policy',{method:'POST',token,
      body:{action:'revoke',operation_key:'5'.repeat(32),expected_revision:'4'.repeat(64),member_id:guest}});
    assert.equal(revoke.status,200);
    assert.equal((await first(db,'SELECT message_box FROM linear_label_requests WHERE issue_id=?',second.data.id)).message_box,null);
    await run(db,'UPDATE linear_label_requests SET retry_at=0 WHERE issue_id=?',second.data.id);
    mayRecover=true;
    await list(host);
    await background();
    assert.equal((await first(db,'SELECT count(*) AS total FROM linear_agent_deliveries')).total,1);

    const sibling='bot_12345678-1234-4234-8234-123456789abd';
    const siblingHost=await linearHost(account.account_ref);
    await run(db,'UPDATE linear_workspace_policies SET revision=?,configuration=? WHERE owner=? AND workspace_id=?',
      '7'.repeat(64),JSON.stringify({bots:[
        {bot_id:bot,app_user_id:app,generation,handle:'reviewer',host_key:host.public_key,members:[{id:guest,generation:grant}]},
        {bot_id:sibling,app_user_id:app,generation:'8'.repeat(64),handle:'planner',host_key:siblingHost.public_key,
          members:[{id:guest,generation:'9'.repeat(64)}]},
      ],default_bot_id:null}),account.account_ref,workspace);
    const multi=event();
    const otherLabel=randomUUID(), unknownLabel=randomUUID();
    multi.data.labelIds.push(otherLabel,unknownLabel);
    multi.data.labels.push({id:otherLabel,name:'bot:planner'},{id:unknownLabel,name:'bot:missing'});
    mayRecover=false;
    await submit(multi);
    await background();
    assert.equal(mutations,3);
    const pendingMulti=await first(db,'SELECT * FROM linear_label_requests WHERE issue_id=?',multi.data.id);
    assert.equal(pendingMulti.state,'unknown');
    const options=await first(db,'SELECT options FROM linear_label_selection_options WHERE request_id=?',pendingMulti.id);
    assert.equal(JSON.parse(options.options).length,2);
    const reversed={...multi,data:{...multi.data,labelIds:[...multi.data.labelIds].reverse(),
      labels:[...multi.data.labels].reverse()}};
    const priorLookups=lookups;
    await run(db,'UPDATE linear_label_requests SET retry_at=0 WHERE id=?',pendingMulti.id);
    mayRecover=true;
    await list(siblingHost);
    await background();
    assert.equal(lookups,priorLookups+1);
    assert.equal(selectionWrites,1);
    assert.deepEqual(selectionActivity.signalMetadata.options.map(option=>option.label),['planner','reviewer']);
    const multiSession=confirmedSession.id;
    const selection=await first(db,'SELECT * FROM linear_bot_selections WHERE session_id=?',multiSession);
    assert.equal(selection.message_box,pendingMulti.message_box);
    assert.equal((await first(db,'SELECT message_box FROM linear_label_requests WHERE id=?',pendingMulti.id)).message_box,null);
    assert.equal((await first(db,'SELECT * FROM linear_agent_sessions WHERE session_id=?',multiSession)),null);
    await submit(reversed);
    await background();
    assert.equal(mutations,3);
    assert.equal(selectionWrites,1);
    const sessionEnvelope={type:'AgentSessionEvent',oauthClientId:client,organizationId:workspace,appUserId:app,
      webhookTimestamp:Date.now(),agentSession:{id:multiSession,organizationId:workspace,appUserId:app,
        createdAt:confirmedSession.createdAt}};
    const choose=(person,value)=>({...sessionEnvelope,action:'prompted',agentActivity:{agentSessionId:multiSession,
      userId:person,user:{id:person},id:randomUUID(),createdAt:new Date().toISOString(),content:{type:'prompt',body:value}}});
    const [planner,reviewer]=selectionActivity.signalMetadata.options;
    assert.equal((await submit({...sessionEnvelope,action:'created',promptContext:'应用生成的会话。'})).status,200);
    await submit(choose(owner,planner.value));
    const revokedCandidate=await f.req('/bots/'+bot+'/connectors/linear/'+workspace+'/policy',{method:'POST',token,
      body:{action:'revoke',operation_key:'6'.repeat(32),expected_revision:'7'.repeat(64),member_id:guest}});
    assert.equal(revokedCandidate.status,200);
    await submit(choose(guest,reviewer.value));
    assert.equal((await first(db,'SELECT * FROM linear_agent_sessions WHERE session_id=?',multiSession)),null);
    const valid=choose(guest,planner.value);
    await Promise.all([submit(valid),submit(valid)]);
    await background();
    const chosen=await first(db,'SELECT * FROM linear_agent_sessions WHERE session_id=?',multiSession);
    assert.equal(chosen.bot_id,sibling);
    assert.equal(chosen.creator_id,guest);
    assert.equal((await first(db,'SELECT count(*) AS total FROM linear_agent_deliveries')).total,2);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Linear 原会话只消费发起人的原选择，并拦截已撤权候选',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const {token}=await f.connect();
    const account=await (await f.req('/session',{token})).json();
    const {env}=f, db=env.HETU_CLOUD_DB, client='fixture-client', secret='fixture-selection-webhook';
    Object.assign(env,{HETU_LINEAR_CLIENT_ID:client,HETU_LINEAR_CLIENT_SECRET:'fixture-only',HETU_LINEAR_WEBHOOK_SECRET:secret});
    const workspace=randomUUID(), app=randomUUID(), owner=randomUUID(), requester=randomUUID(), session=randomUUID();
    const host=await linearHost(account.account_ref);
    const bots=['draft','review'].map(handle=>({bot_id:'bot_'+randomUUID(),handle,app_user_id:app,
      generation:crypto.randomUUID().replaceAll('-','').repeat(2),host_key:host.public_key,
      members:[{id:requester,name:'发起人',guest:false,generation:'5'.repeat(64)}]}));
    const encrypted=await seal({client_id:client,workspace_id:workspace,app_user_id:app,
      access_token:'selection-fixture',expires_at:Math.floor(Date.now()/1000)+600},env.HETU_CLOUD_ENCRYPTION_KEY);
    await run(db,'INSERT INTO linear_app_installations VALUES (?,?,?,?,unixepoch())',client,workspace,app,encrypted);
    await run(db,'INSERT INTO linear_workspace_links VALUES (?,?,?,?,?,?)',account.account_ref,workspace,
      '隔离工作区','fixture',owner,'作者');
    const revision='4'.repeat(64);
    await run(db,'INSERT INTO linear_workspace_policies VALUES (?,?,?,?,?)',client,account.account_ref,workspace,revision,
      JSON.stringify({bots,default_bot_id:null}));
    const created={type:'AgentSessionEvent',action:'created',oauthClientId:client,organizationId:workspace,appUserId:app,
      promptContext:'请核对场次。',agentSession:{id:session,organizationId:workspace,
        appUserId:app,creatorId:requester,creator:{id:requester},createdAt:new Date().toISOString()}};
    const tasks=[];
    const background=()=>Promise.all(tasks.splice(0));
    const submit=event=>{
      const body=JSON.stringify({...event,webhookTimestamp:Date.now()});
      return onRequest({env,waitUntil:task=>tasks.push(task),request:new Request(c.site_origin+'/api/hetu/connectors/linear/events',{
        method:'POST',headers:{'content-type':'application/json','linear-signature':createHmac('sha256',secret).update(body).digest('hex')},body,
      })});
    };
    const answer=(value, person=requester, signal)=>({...created,action:'prompted',
      agentActivity:{id:randomUUID(),agentSessionId:session,userId:person,user:{id:person},signal,
        createdAt:new Date().toISOString(),content:{type:'prompt',body:value}}});
    const read=()=>first(db,'SELECT * FROM linear_bot_selections WHERE session_id=?',session);
    const deliveries=async()=> (await first(db,'SELECT count(*) AS total FROM linear_agent_deliveries')).total;
    let offered, createCalls=0, lookupCalls=0, verified=false;
    f.state.linear=async (url,options)=>{
      assert.equal(url.pathname,'/graphql');
      assert.equal(options.headers.authorization,'Bearer selection-fixture');
      const {query,variables}=JSON.parse(options.body);
      if(query.includes('mutation HetuLinearBotSelection')) {
        createCalls++;
        const {id,agentSessionId,content,signal,signalMetadata}=variables.input;
        assert.equal(agentSessionId,session);
        assert.equal(signal,'select');
        assert.deepEqual(signalMetadata.options.map(option=>option.label),['draft','review']);
        assert.ok(signalMetadata.options.every(option=>/^[a-f0-9-]{36}$/.test(option.value)));
        offered={id,signal,signalMetadata:JSON.stringify(signalMetadata),user:{id:app},
          agentSession:{id:session,appUser:{id:app,organization:{id:workspace}}},
          content:{__typename:'AgentActivityElicitationContent',body:content.body}};
        throw Error('已写入选择活动，回执丢失');
      }
      if(query.includes('query HetuLinearBotSelectionStatus')) {
        lookupCalls++;
        assert.equal(variables.id,offered.id);
        return response({data:{agentActivity:verified?offered:{...offered,user:{id:owner}}}});
      }
      assert.match(query,/mutation HetuLinearAcknowledge/);
      const {id,content}=variables.input;
      assert.equal(variables.input.agentSessionId,session);
      return response({data:{agentActivityCreate:{success:true,agentActivity:{
        id,user:{id:app},agentSession:offered.agentSession,content:{__typename:'AgentActivityThoughtContent',body:content.body}
      }}}});
    };
    assert.deepEqual((await Promise.all([submit(created),submit(created)])).map(result=>result.status),[200,200]);
    await background();
    assert.equal(createCalls,1);
    assert.equal(await deliveries(),0);
    const waiting=await read();
    assert.equal(waiting.state,'unknown');
    const options=JSON.parse(waiting.options);
    const [draft,review]=options;
    for(const bad of [answer('review'),answer(review.value,owner),answer(review.value)]) {
      assert.equal((await submit(bad)).status,200);
    }
    assert.equal(await deliveries(),0);
    assert.equal((await read()).state,'unknown');
    assert.ok(lookupCalls>=2);
    verified=true;
    const revoke=await f.req('/bots/'+draft.bot_id+'/connectors/linear/'+workspace+'/policy',{
      method:'POST',token,body:{action:'revoke',operation_key:'6'.repeat(32),expected_revision:revision,member_id:requester},
    });
    assert.equal(revoke.status,200);
    assert.equal((await submit(answer(draft.value))).status,200);
    assert.equal((await read()).state,'posted');
    assert.equal(await deliveries(),0);
    const choice=answer(review.value);
    assert.deepEqual((await Promise.all([submit(choice),submit(choice)])).map(result=>result.status),[200,200]);
    await background();
    assert.equal(createCalls,1);
    assert.equal(await deliveries(),1);
    const saved=await read();
    assert.equal(saved.state,'delivered');
    assert.equal(saved.message_box,null);
    assert.equal(saved.choice_activity_id,choice.agentActivity.id);
    const routed=await first(db,'SELECT * FROM linear_agent_sessions WHERE session_id=?',session);
    assert.equal(routed.bot_id,review.bot_id);
    const delivered=await first(db,'SELECT * FROM linear_agent_deliveries WHERE session_id=?',session);
    assert.deepEqual(await unseal(delivered.message_box,env.HETU_CLOUD_ENCRYPTION_KEY),{text:created.promptContext});
    assert.equal((await submit(choice)).status,200);
    assert.equal((await submit(answer(review.value))).status,200);
    assert.equal(await deliveries(),1);
    assert.equal((await submit(answer('继续核对。'))).status,200);
    assert.equal(await deliveries(),2);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Linear 签名会话固定原 Bot 并逐次核对成员访问',async()=>{
  const platform=await localD1();
  let f;
  try {
    f=await fixture(c.site_origin,platform?.env.HETU_CLOUD_DB);
    const {token}=await f.connect();
    const account=await (await f.req('/session',{token})).json();
    const {env}=f, db=env.HETU_CLOUD_DB;
    const secret='linear-fixture-webhook', client='fixture-client';
    Object.assign(env,{HETU_LINEAR_CLIENT_ID:client,HETU_LINEAR_CLIENT_SECRET:'fixture-only',
      HETU_LINEAR_WEBHOOK_SECRET:secret});
    const workspace=randomUUID(), app=randomUUID(), user=randomUUID(), guest=randomUUID(), session=randomUUID();
    const bot='bot_12345678-1234-4234-8234-123456789abc';
    const second='bot_12345678-1234-4234-8234-123456789abd';
    const host=await linearHost(account.account_ref);
    const otherHost=await linearHost(account.account_ref);
    const slackHost=await linearHost(account.account_ref,'hetu-slack-host/v1');
    const original={bot_id:bot,app_user_id:app,generation:'2'.repeat(64),host_key:host.public_key};
    const sibling={bot_id:second,app_user_id:app,generation:'3'.repeat(64),host_key:otherHost.public_key};
    const granted={id:guest,name:'隔离访客',generation:'4'.repeat(64)};
    await run(db,'INSERT INTO linear_workspace_links VALUES (?,?,?,?,?,?)',
      account.account_ref,workspace,'隔离 Linear','linear-fixture',user,'作者');
    const credentials=await seal({client_id:client,workspace_id:workspace,app_user_id:app,
      access_token:'fixture-agent-token',expires_at:Math.floor(Date.now()/1000)+600},env.HETU_CLOUD_ENCRYPTION_KEY);
    await run(db,'INSERT INTO linear_app_installations VALUES (?,?,?,?,unixepoch())',client,workspace,app,credentials);
    let revision;
    const configure=(default_bot_id=bot,bots=[{...original,members:[granted]},sibling])=>
      run(db,'INSERT INTO linear_workspace_policies VALUES (?,?,?,?,?) ON CONFLICT(client_id,owner,workspace_id) '+
        'DO UPDATE SET revision=excluded.revision,configuration=excluded.configuration',
      client,account.account_ref,workspace,(revision=randomUUID().replaceAll('-','').repeat(2)),
      JSON.stringify({default_bot_id,bots}));
    await configure();
    const envelope=(sessionId=session)=>({
      type:'AgentSessionEvent',action:'created',oauthClientId:client,organizationId:workspace,
      appUserId:app,webhookTimestamp:Date.now(),promptContext:'原需求：请检查场次说明。',
      agentSession:{id:sessionId,organizationId:workspace,appUserId:app,creatorId:user,
        creator:{id:user},createdAt:new Date().toISOString()},
    });
    const prompt=(actor=user,content='继续处理',id=randomUUID())=>({
      ...envelope(),action:'prompted',agentActivity:{id,agentSessionId:session,userId:actor,user:{id:actor},
        createdAt:new Date().toISOString(),content:{type:'prompt',body:content}},
    });
    const waitUntilTasks=[];
    const submit=(event,{signature,secretOverride=secret,background=false}={})=>{
      const raw=JSON.stringify(event,null,2);
      const sign=signature??createHmac('sha256',secretOverride).update(raw).digest('hex');
      const request=new Request(c.site_origin+'/api/hetu/connectors/linear/events',{
        method:'POST',headers:{'content-type':'application/json','linear-signature':sign},
        body:raw,
      });
      return background ? onRequest({request,env,waitUntil:task=>waitUntilTasks.push(task)}) : handle(request,env);
    };
    const count=async()=>(await first(db,'SELECT count(*) AS total FROM linear_agent_deliveries')).total;
    assert.equal((await submit(envelope(),{secretOverride:'wrong-signature',background:true})).status,401);
    assert.equal(waitUntilTasks.length,0);
    assert.equal((await submit({...envelope(),webhookTimestamp:Date.now()-61000})).status,401);
    assert.equal((await submit({...envelope(),oauthClientId:'different-app'})).status,403);
    const bad=envelope();
    bad.agentSession.organizationId=randomUUID();
    assert.equal((await submit(bad)).status,400);
    assert.equal(await count(),0);

    const created=envelope();
    let acknowledgementWrites=0, acknowledgementReads=0, acknowledgementActivity, correctAcknowledgement=false;
    const writing=Promise.withResolvers(), release=Promise.withResolvers();
    f.state.linear=async (url,options)=>{
      assert.equal(url.pathname,'/graphql');
      assert.equal(options.headers.authorization,'Bearer fixture-agent-token');
      const request=JSON.parse(options.body);
      if(request.query.includes('mutation HetuLinearAcknowledge')){
        acknowledgementWrites++;
        const {id,agentSessionId,ephemeral,content}=request.variables.input;
        assert.equal(agentSessionId,session);
        assert.equal(ephemeral,true);
        assert.deepEqual(content,{type:'thought',body:'河图已收到请求，正在等待执行设备接手。'});
        assert.equal(await count(),1);
        acknowledgementActivity={id,user:{id:app},
          agentSession:{id:session,appUser:{id:app,organization:{id:workspace}}},
          content:{__typename:'AgentActivityThoughtContent',body:content.body}};
        writing.resolve();
        await release.promise;
        throw Error('Linear 已提交首次活动，回复丢失');
      }
      acknowledgementReads++;
      assert.match(request.query,/agentActivity\(id:\$id\)/);
      assert.equal(request.variables.id,acknowledgementActivity.id);
      return response({data:{agentActivity:correctAcknowledgement?acknowledgementActivity:{
        ...acknowledgementActivity,user:{id:guest}
      }}});
    };
    const receipts=Promise.all([submit(created,{background:true}),submit(created,{background:true})]);
    let timeout;
    let received;
    try {
      received=await Promise.race([receipts,new Promise((_,reject)=>{
        timeout=setTimeout(()=>reject(Error('签名事件响应等待了 Linear 活动提交')),5000);
      })]);
      await Promise.race([writing.promise,Promise.all(waitUntilTasks).then(()=>assert.fail('首次活动没有开始'))]);
      assert.equal((await first(db,'SELECT count(*) AS total FROM linear_agent_pickups')).total,0);
      assert.equal((await first(db,'SELECT count(*) AS total FROM linear_agent_replies')).total,0);
    }finally{clearTimeout(timeout);release.resolve();await Promise.all(waitUntilTasks);}
    assert.deepEqual(received.map(result=>result.status),[200,200]);
    assert.equal(await count(),1);
    assert.equal(acknowledgementWrites,1);
    assert.equal((await first(db,'SELECT state FROM linear_agent_acknowledgements')).state,'unknown');
    assert.equal((await submit(created,{background:true})).status,200);
    await Promise.all(waitUntilTasks);
    assert.equal(acknowledgementWrites,1);
    assert.ok(acknowledgementReads>=2);
    assert.equal((await first(db,'SELECT state FROM linear_agent_acknowledgements')).state,'unknown');
    const route=await first(db,'SELECT * FROM linear_agent_sessions WHERE session_id=?',session);
    assert.equal(route.owner,account.account_ref);
    assert.equal(route.bot_id,bot);
    assert.equal(route.generation,original.generation);
    const queued=await first(db,'SELECT * FROM linear_agent_deliveries WHERE session_id=?',session);
    assert.ok(!queued.message_box.includes('原需求'));
    assert.deepEqual(await unseal(queued.message_box,env.HETU_CLOUD_ENCRYPTION_KEY),{text:created.promptContext});
    const deliver=async(provider,action='list',id=null,proof=null)=>f.req('/linear-deliveries'+(id?'/'+id+'/'+action:''),
      {method:'POST',token,body:{proof:proof??await provider.sign(action,id)}});
    assert.equal((await deliver(slackHost)).status,403);
    assert.deepEqual((await (await deliver(otherHost)).json()).deliveries,[]);
    assert.equal((await deliver(otherHost,'claim',queued.id)).status,404);
    const signed=await host.sign('list',null);
    const listed=await (await deliver(host,'list',null,signed)).json();
    assert.equal(listed.deliveries[0].id,queued.id);
    assert.equal(listed.deliveries[0].text,undefined);
    assert.equal((await deliver(host,'list',null,signed)).status,403);
    assert.equal((await deliver(host,'authorize',queued.id)).status,404);
    const claimed=await (await deliver(host,'claim',queued.id)).json();
    assert.equal(claimed.delivery.text,created.promptContext);
    correctAcknowledgement=true;
    const receivedRequest=new Request(c.site_origin+'/api/hetu/linear-deliveries/'+queued.id+'/received',{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({proof:await host.sign('received',queued.id)}),
    });
    const receipt=await (await onRequest({request:receivedRequest,env,waitUntil:task=>waitUntilTasks.push(task)})).json();
    await Promise.all(waitUntilTasks);
    assert.deepEqual({...await first(db,'SELECT activity_id,state FROM linear_agent_acknowledgements')},
      {activity_id:acknowledgementActivity.id,state:'posted'});
    assert.equal(acknowledgementWrites,1);
    assert.equal(receipt.id,queued.id);
    assert.deepEqual(await (await deliver(host,'received',queued.id)).json(),receipt);
    assert.deepEqual((await (await deliver(host)).json()).deliveries,[]);
    assert.equal((await deliver(host,'authorize',queued.id)).status,200);

    let writes=0, reads=0, storedActivity, wrongBody=true;
    f.state.linear=async (url,options)=>{
      assert.equal(url.pathname,'/graphql');
      assert.equal(options.headers.authorization,'Bearer fixture-agent-token');
      const request=JSON.parse(options.body);
      if(request.query.includes('mutation HetuLinearReply')){
        writes++;
        const {id,agentSessionId,content}=request.variables.input;
        assert.match(id,/^[a-f0-9-]{36}$/);
        assert.equal(agentSessionId,session);
        assert.deepEqual(content,{type:'response',body:'原会话的回答。'});
        storedActivity={id,user:{id:app},agentSession:{id:session,appUser:{id:app,organization:{id:workspace}}},
          content:{__typename:'AgentActivityResponseContent',body:content.body}};
        throw Error('Linear 已写入但回包丢失');
      }
      reads++;
      assert.match(request.query,/agentActivity\(id:\$id\)/);
      assert.equal(request.variables.id,storedActivity.id);
      return response({data:{agentActivity:wrongBody?{
        ...storedActivity,content:{...storedActivity.content,body:'与原提交不同'}
      }:storedActivity}});
    };
    async function reply(text='原会话的回答。',kind='response') {
      const id=queued.id;
      const proof=await host.sign('reply',[id,kind,await sha(text)]);
      return f.req('/linear-deliveries/'+id+'/reply',{method:'POST',token,body:{proof,kind,text}});
    }
    const status=()=>deliver(host,'reply-status',queued.id);
    assert.deepEqual(await (await status()).json(),{id:queued.id,state:'none',activity_id:null});
    assert.equal((await (await reply()).json()).state,'unknown');
    assert.equal((await reply('不同回答')).status,409);
    assert.equal((await (await status()).json()).state,'unknown');
    wrongBody=false;
    const posted={id:queued.id,state:'posted',activity_id:storedActivity.id};
    assert.deepEqual(await (await reply()).json(),posted);
    assert.deepEqual(await (await status()).json(),posted);
    assert.equal(writes,1);
    assert.equal(reads,2);

    await configure(second);
    const followup=prompt(guest);
    assert.equal((await submit(followup)).status,200);
    const guestDelivery=await first(db,'SELECT * FROM linear_agent_deliveries WHERE activity_id=?',followup.agentActivity.id);
    assert.equal(guestDelivery.grant_generation,granted.generation);
    assert.equal(guestDelivery.requester_id,guest);
    assert.equal(await count(),2);
    const stillOriginal=await first(db,'SELECT * FROM linear_agent_sessions WHERE session_id=?',session);
    assert.equal(stillOriginal.bot_id,bot);
    await deliver(host,'claim',guestDelivery.id);
    await deliver(host,'received',guestDelivery.id);
    const revokedToken=await seal({client_id:client,workspace_id:workspace,app_user_id:app,
      access_token:'early-revoked',refresh_token:'fixture-renew',expires_at:Math.floor(Date.now()/1000)+86400},
    env.HETU_CLOUD_ENCRYPTION_KEY);
    await run(db,'UPDATE linear_app_installations SET credential_box=? WHERE workspace_id=?',revokedToken,workspace);
    const submissions=[];
    let renewals=0;
    f.state.linear=async (url,options)=>{
      if(url.pathname==='/oauth/token'){
        renewals++;
        assert.equal(options.body.get('refresh_token'),'fixture-renew');
        return response({token_type:'Bearer',scope:'read app:mentionable app:assignable',
          access_token:'new-credential',refresh_token:'new-refresh',expires_in:86400});
      }
      const request=JSON.parse(options.body);
      if(request.query.includes('HetuLinearIdentity'))return response({data:{
        viewer:{id:app,app:true,active:true},organization:{id:workspace}
      }});
      assert.match(request.query,/mutation HetuLinearReply/);
      const {id,agentSessionId,content}=request.variables.input;
      submissions.push(request.variables.input);
      if(options.headers.authorization==='Bearer early-revoked')return response({},401);
      assert.equal(options.headers.authorization,'Bearer new-credential');
      return response({data:{agentActivityCreate:{success:true,agentActivity:{id,user:{id:app},
        agentSession:{id:agentSessionId,appUser:{id:app,organization:{id:workspace}}},
        content:{__typename:'AgentActivityResponseContent',body:content.body}}}}});
    };
    const guestAnswer='继续核对了原需求。';
    const proof=await host.sign('reply',[guestDelivery.id,'response',await sha(guestAnswer)]);
    const guestReply=await f.req('/linear-deliveries/'+guestDelivery.id+'/reply',{
      method:'POST',token,body:{proof,kind:'response',text:guestAnswer}
    });
    assert.equal(guestReply.status,200);
    assert.equal((await guestReply.json()).state,'posted');
    assert.equal(renewals,1);
    assert.equal(submissions.length,2);
    assert.deepEqual(submissions[0],submissions[1]);
    assert.equal((await submit(prompt(randomUUID()))).status,200);
    assert.equal(await count(),2);

    const mismatch=prompt(guest);
    mismatch.agentActivity.user.id=user;
    assert.equal((await submit(mismatch)).status,400);
    const stop=prompt();
    stop.agentActivity.signal='stop';
    stop.agentActivity.content.body='停止当前会话';
    assert.equal((await submit(stop)).status,200);
    assert.equal((await first(db,'SELECT kind FROM linear_agent_deliveries WHERE activity_id=?',stop.agentActivity.id)).kind,'stop');
    const action=(action,operation_key,expected_revision,more={})=>f.req(
      '/bots/'+bot+'/connectors/linear/'+workspace+'/policy',{token,method:'POST',
        body:{action,operation_key,expected_revision,...more}});
    const revoked=await action('revoke','a'.repeat(32),revision,{member_id:guest});
    assert.equal(revoked.status,200);
    assert.equal((await first(db,'SELECT message_box FROM linear_agent_deliveries WHERE id=?',guestDelivery.id)).message_box,null);
    assert.equal((await deliver(host,'claim',guestDelivery.id)).status,404);
    assert.ok((await first(db,'SELECT message_box FROM linear_agent_deliveries WHERE id=?',queued.id)).message_box);
    assert.equal((await submit(followup)).status,200);
    assert.equal((await submit(prompt(guest))).status,200);
    assert.equal(await count(),3);
    const disabled=await action('disable','b'.repeat(32),(await revoked.json()).revision);
    assert.equal(disabled.status,200);
    assert.equal((await deliver(host,'authorize',queued.id)).status,404);
    assert.deepEqual(await (await status()).json(),posted);
    assert.deepEqual(await (await deliver(host,'received',queued.id)).json(),receipt);
    assert.equal((await first(db,'SELECT count(*) AS total FROM linear_agent_deliveries WHERE message_box IS NOT NULL')).total,0);
    await configure(second,[{...original,generation:'9'.repeat(64)},sibling]);
    assert.equal((await submit(prompt(user))).status,200);
    assert.equal(await count(),3);
    await configure(null);
    const taskCount=waitUntilTasks.length;
    assert.equal((await submit(envelope(randomUUID()),{background:true})).status,200);
    assert.equal(await count(),3);
    assert.equal(waitUntilTasks.length,taskCount);
    await configure(second);
    const expiredAcknowledgement=envelope(randomUUID());
    expiredAcknowledgement.webhookTimestamp-=11_000;
    assert.equal((await submit(expiredAcknowledgement,{background:true})).status,200);
    await Promise.all(waitUntilTasks);
    assert.equal(await count(),4);
    assert.equal((await first(db,'SELECT count(*) AS total FROM linear_agent_acknowledgements')).total,1);

    await configure(second,[{...original,handle:'reviewer',members:[granted]},sibling]);
    const explicit= (author,body) => {
      const event=envelope(randomUUID());
      Object.assign(event.agentSession,{creatorId:author,creator:{id:author},issueId:randomUUID(),commentId:randomUUID()});
      const {commentId,issueId}=event.agentSession;
      event.agentSession.comment={id:commentId,issueId,userId:author,body};
      return event;
    };
    const routeFor=event=>first(db,'SELECT bot_id,creator_id FROM linear_agent_sessions WHERE session_id=?',event.agentSession.id);
    const directed=explicit(guest,'[Hetu](https://linear.app/fixture/profiles/hetu) reviewer 核对原稿。');
    assert.equal((await submit(directed)).status,200);
    const directedRoute=await routeFor(directed);
    assert.equal(directedRoute.bot_id,bot);
    assert.equal(directedRoute.creator_id,guest);
    const unknown=explicit(user,'@Hetu missing');
    assert.equal((await submit(unknown)).status,200);
    assert.equal(await routeFor(unknown),null);
    const denied=explicit(randomUUID(),'@Hetu reviewer');
    assert.equal((await submit(denied)).status,200);
    assert.equal(await routeFor(denied),null);
    const context=explicit(user,'请核对原稿。');
    context.promptContext+='\n@Hetu reviewer';
    assert.equal((await submit(context)).status,200);
    assert.equal((await routeFor(context)).bot_id,second);

    const child=explicit(guest,'原评论中的其他内容');
    child.agentSession.sourceCommentId=randomUUID();
    child.agentSession.comment.userId=user;
    let childAuthor=user, childReads=0;
    f.state.linear=async (url,options)=>{
      assert.equal(url.pathname,'/graphql');
      const {query,variables}=JSON.parse(options.body);
      assert.match(query,/HetuLinearSourceComment/);
      assert.equal(variables.id,child.agentSession.sourceCommentId);
      childReads++;
      return response({data:{viewer:{id:app,app:true},organization:{id:workspace},
        comment:{id:variables.id,body:'@Hetu reviewer',user:{id:childAuthor},issue:{id:child.agentSession.issueId}}}});
    };
    assert.equal((await submit(child)).status,200);
    assert.equal(await routeFor(child),null);
    childAuthor=guest;
    assert.equal((await submit(child)).status,200);
    assert.equal((await routeFor(child)).bot_id,bot);
    assert.equal(childReads,2);

    const otherOwner='a'.repeat(64);
    await run(db,'INSERT INTO linear_workspace_links VALUES (?,?,?,?,?,?)',
      otherOwner,workspace,'隔离 Linear','linear-fixture',randomUUID(),'另一作者');
    await run(db,'INSERT INTO linear_workspace_policies VALUES (?,?,?,?,?)',client,otherOwner,workspace,'b'.repeat(64),
      JSON.stringify({bots:[{...sibling,handle:'reviewer',members:[granted]}],default_bot_id:null}));
    const ambiguous=explicit(guest,'@Hetu reviewer');
    assert.equal((await submit(ambiguous)).status,200);
    assert.equal(await routeFor(ambiguous),null);
  } finally {
    f?.sqlite?.close();
    await platform?.dispose();
  }
});

test('Slack 安装绑定原设备和 Bot，签名申请沿同一账号只保存一次决定',async()=>{
  const f=await fixture();
  const owner=await f.connect();
  const prefix='/bots/bot_12345678-1234-4234-8234-123456789abc/connectors/slack';
  try{
    const unconfigured=await f.req(prefix,{method:'POST',token:owner.token});
    assert.equal(unconfigured.status,503);
    const signingSecret='fixture-slack-signing-secret';
    Object.assign(f.env,{HETU_SLACK_APP_ID:'ATESTAPP',HETU_SLACK_CLIENT_ID:'123.456',
      HETU_SLACK_CLIENT_SECRET:'fixture-slack-client-secret',HETU_SLACK_SIGNING_SECRET:signingSecret});
    assert.equal((await f.req(prefix,{method:'POST',cookie:owner.cookie,csrf:owner.csrf})).status,403);
    const pending=await f.req(prefix,{method:'POST',token:owner.token});
    assert.equal(pending.status,201);
    const url=new URL((await pending.json()).authorization_url);
    assert.equal(url.origin,'https://slack.com');
    assert.equal(url.searchParams.get('scope'),'commands');
    const callback='/connectors/slack/callback?'+new URLSearchParams({state:url.searchParams.get('state'),code:'fixture-code'});
    assert.equal((await f.req(callback)).status,200);
    assert.equal((await f.req(callback)).status,200);
    assert.equal(f.state.slackExchanges,1);
    const connectors=(await(await f.req(prefix,{token:owner.token})).json()).connectors;
    assert.equal(connectors.length,1);
    const connector=connectors[0];
    assert.deepEqual(Object.keys(connector).sort(),['id','workspace_id','workspace_name']);
    assert.equal(connector.workspace_id,'TWORKSPACE');

    const slackRequest=(changes={}, options={})=>{
      const raw=new URLSearchParams({api_app_id:'ATESTAPP',team_id:'TWORKSPACE',user_id:'UAPPLICANT',
        command:'/hetu-access',text:connector.id,trigger_id:'trigger-1',...changes}).toString();
      const time=String(Math.floor(Date.now()/1000)-(options.age??0));
      const signature='v0='+createHmac('sha256',signingSecret).update(`v0:${time}:${raw}`).digest('hex');
      return handle(new Request(c.site_origin+'/api/hetu/connectors/slack/access',{
        method:'POST',body:options.tampered?raw+'&extra=1':raw,headers:{'content-type':'application/x-www-form-urlencoded',
          'x-slack-request-timestamp':time,'x-slack-signature':signature}
      }),f.env);
    };
    assert.equal((await slackRequest({},{tampered:true})).status,401);
    assert.equal((await slackRequest({},{age:301})).status,401);
    assert.equal((await slackRequest({team_id:'TOTHER'})).status,404);
    assert.equal((await slackRequest()).status,200);
    assert.equal((await slackRequest()).status,200);
    assert.equal((await slackRequest({trigger_id:'trigger-2'})).status,200);
    const requests='/bot-access-requests';
    const listed=(await(await f.req(requests,{token:owner.token})).json()).requests;
    assert.equal(listed.length,1);
    assert.equal(listed[0].requester_id,'UAPPLICANT');
    const requestPath=requests+'/'+listed[0].id;
    f.state.subject='person-2';
    const other=await f.connect();
    assert.equal((await f.req(requestPath,{token:other.token})).status,404);
    assert.equal((await f.req(requestPath,{method:'POST',token:other.token,body:{decision:'granted'}})).status,404);
    assert.equal((await f.req(requestPath,{method:'POST',cookie:owner.cookie,csrf:owner.csrf,body:{decision:'granted'}})).status,403);
    const decision=await f.req(requestPath,{method:'POST',token:owner.token,body:{decision:'granted'}});
    assert.equal(decision.status,200);
    const original=(await decision.json()).request;
    assert.equal(original.decision,'granted');
    assert.equal(original.applied_at,null);
    assert.equal((await f.req(requestPath,{method:'POST',token:owner.token,body:{decision:'declined'}})).status,409);
    assert.deepEqual((await(await f.req(requestPath,{token:owner.token})).json()).request,original);
    assert.deepEqual((await(await f.req(requestPath,{method:'POST',token:owner.token,body:{decision:'granted'}})).json()).request,original);
    assert.deepEqual((await(await f.req(requests,{token:other.token})).json()).requests,[]);
    const botId=prefix.split('/')[2];
    const appliedPath=requestPath+'/applied?bot_id='+botId;
    assert.equal((await f.req(appliedPath,{method:'POST',token:other.token})).status,404);
    assert.equal((await f.req(requestPath+'/applied',{method:'POST',token:owner.token})).status,400);
    const applied=(await(await f.req(appliedPath,{method:'POST',token:owner.token})).json()).request;
    assert.ok(applied.applied_at);
    assert.deepEqual((await(await f.req(appliedPath,{method:'POST',token:owner.token})).json()).request,applied);
    assert.deepEqual((await(await f.req(requests+'?bot_id='+botId,{token:owner.token})).json()).requests,[]);
    const another={user_id:'UANOTHER'};
    assert.equal((await slackRequest({...another,trigger_id:'first-denied'})).status,200);
    assert.equal((await slackRequest({...another,trigger_id:'duplicate-denied'})).status,200);
    const denied=(await(await f.req(requests,{token:owner.token})).json()).requests[0];
    assert.equal((await f.req(requests+'/'+denied.id,{method:'POST',token:owner.token,body:{decision:'declined'}})).status,200);
    assert.equal((await slackRequest({...another,trigger_id:'duplicate-denied'})).status,200);
    assert.deepEqual((await(await f.req(requests,{token:owner.token})).json()).requests,[]);

    const memberPath='/bot-access-members?bot_id='+botId;
    const readMembers=async(token=owner.token)=>(await(await f.req(memberPath,{token})).json()).members;
    assert.deepEqual((await readMembers()).map(member=>member.id),[original.id]);
    assert.deepEqual(await readMembers(other.token),[]);
    assert.equal((await slackRequest({...another,trigger_id:'other-new'})).status,200);
    const unrelated=(await(await f.req(requests,{token:owner.token})).json()).requests[0];
    const grant=id=>f.req(requests+'/'+id,{method:'POST',token:owner.token,body:{decision:'granted'}});
    assert.equal((await grant(unrelated.id)).status,200);
    const revokePath=requestPath+'/revoke?bot_id='+botId;
    const revoke=(url=revokePath,token=owner.token)=>f.req(url,{method:'POST',token});
    assert.equal((await revoke(revokePath,other.token)).status,404);
    assert.equal((await revoke(requestPath+'/revoke?bot_id=bot_22345678-1234-4234-8234-123456789abc')).status,404);
    assert.equal((await revoke(requests+'/'+denied.id+'/revoke?bot_id='+botId)).status,409);
    const concurrent=await Promise.all([revoke(),revoke()]);
    assert.deepEqual(concurrent.map(result=>result.status),[200,200]);
    const [firstRevoke,secondRevoke]=await Promise.all(concurrent.map(result=>result.json()));
    assert.equal(firstRevoke.request.id,original.id);
    assert.ok(firstRevoke.request.revoked_at);
    assert.deepEqual(secondRevoke,firstRevoke);
    assert.deepEqual(await (await f.req(appliedPath,{method:'POST',token:owner.token})).json(),firstRevoke);
    assert.deepEqual(await (await grant(original.id)).json(),firstRevoke);
    assert.deepEqual((await readMembers()).map(member=>member.id),[unrelated.id]);
    assert.equal((await slackRequest()).status,200);
    assert.equal((await slackRequest({trigger_id:'trigger-2'})).status,200);
    assert.equal((await slackRequest({trigger_id:'new-after-revoke'})).status,200);
    const newRequests=(await(await f.req(requests,{token:owner.token})).json()).requests.filter(row=>row.requester_id==='UAPPLICANT');
    assert.equal(newRequests.length,1);
    assert.notEqual(newRequests[0].id,original.id);
    assert.equal((await grant(newRequests[0].id)).status,200);
    assert.deepEqual(await (await revoke()).json(),firstRevoke);
    assert.deepEqual(new Set((await readMembers()).map(member=>member.id)),new Set([unrelated.id,newRequests[0].id]));
  } finally { f.sqlite.close(); }
});

test('Slack 专用 App 固定工作区和 Bot，升级原连接并隔离签名与安装凭据',async()=>{
  const f=await fixture();
  try {
    const botId='bot_12345678-1234-4234-8234-123456789abc';
    const otherBot='bot_22345678-1234-4234-8234-123456789abc';
    const root='/bots/'+botId+'/connectors/slack';
    const account=await f.connect();
    const headers={token:account.token};
    const owner=(await(await f.req('/session',headers)).json()).account_ref;
    const begin=(body,auth=headers,route=root)=>f.req(route,{...auth,method:'POST',body});
    const authorize=async body=>{
      const result=await begin(body);
      assert.equal(result.status,201);
      return new URL((await result.json()).authorization_url);
    };
    const callback=url=>f.req('/connectors/slack/callback?'+new URLSearchParams({state:url.searchParams.get('state'),code:'fixture-code'}));
    Object.assign(f.env,{HETU_SLACK_APP_ID:'ATESTAPP',HETU_SLACK_CLIENT_ID:'123.456',
      HETU_SLACK_CLIENT_SECRET:'fixture-shared-client-secret',HETU_SLACK_SIGNING_SECRET:'fixture-shared-signing-secret'});
    assert.equal((await callback(await authorize())).status,200);
    const {connectors:[old]}=await(await f.req(root,headers)).json();
    const sign=async (appId,secret,connectorId,trigger,person='UMEMBER',team='TWORKSPACE')=>{
      const raw=new URLSearchParams({api_app_id:appId,team_id:team,user_id:person,
        command:'/hetu-access',text:connectorId,trigger_id:trigger}).toString();
      const time=String(Math.floor(Date.now()/1000));
      return handle(new Request(c.site_origin+'/api/hetu/connectors/slack/access',{method:'POST',body:raw,
        headers:{'content-type':'application/x-www-form-urlencoded','x-slack-request-timestamp':time,
          'x-slack-signature':'v0='+createHmac('sha256',secret).update(`v0:${time}:${raw}`).digest('hex')}}),f.env);
    };
    const signShared=(id,trigger)=>sign(f.env.HETU_SLACK_APP_ID,f.env.HETU_SLACK_SIGNING_SECRET,id,trigger);
    assert.equal((await signShared(old.id,'original-shared')).status,200);
    const {requests:[original]}=await(await f.req('/bot-access-requests',headers)).json();
    assert.equal((await f.req('/bot-access-requests/'+original.id,{...headers,method:'POST',body:{decision:'granted'}})).status,200);

    const app={owner,bot_id:botId,workspace_id:'TWORKSPACE',workspace_name:'测试工作区',app_id:'ADEDICATED',
      client_id:'987.654',client_secret:'fixture-dedicated-client-secret',signing_secret:'fixture-dedicated-signing-secret'};
    const extra={...app,app_id:'AOTHERTEAM',client_id:'123.789',workspace_id:'TOTHER',workspace_name:'另一工作区'};
    f.env.HETU_SLACK_BOT_APPS=JSON.stringify([app,extra]);
    f.state.dedicatedSlack=app;
    const expected=[{workspace_id:'TWORKSPACE',workspace_name:'测试工作区',installed:false},
      {workspace_id:'TOTHER',workspace_name:'另一工作区',installed:false}];
    assert.deepEqual(await(await f.req(root,headers)).json(),{connectors:[old],install_options:expected});
    assert.equal((await begin()).status,400);
    assert.equal((await begin({workspace_id:app.workspace_id},headers,'/bots/'+otherBot+'/connectors/slack')).status,404);
    f.state.subject='person-2';
    const otherAccount=await f.connect();
    assert.equal((await begin({workspace_id:app.workspace_id},{token:otherAccount.token})).status,404);
    f.state.subject='person-1';
    const otherDevice=await f.connect();
    const url=await authorize({workspace_id:app.workspace_id});
    assert.equal(url.searchParams.get('client_id'),app.client_id);
    assert.equal(url.searchParams.get('team'),app.workspace_id);
    assert.deepEqual(new Set(url.searchParams.get('scope').split(',')),new Set(['commands','app_mentions:read','im:history','chat:write','metadata.message:read']));
    assert.equal((await authorize({workspace_id:app.workspace_id})).href,url.href);
    assert.equal((await begin({workspace_id:app.workspace_id},{token:otherDevice.token})).status,409);
    assert.equal((await callback(url)).status,200);
    assert.equal((await callback(url)).status,200);
    assert.equal(f.state.slackExchanges,2);
    expected[0].installed=true;
    assert.deepEqual(await(await f.req(root,headers)).json(),{connectors:[old],install_options:expected});
    const row=f.sqlite.prepare('SELECT * FROM bot_slack_app_installations WHERE connector_id=?').get(old.id);
    assert.equal(row.app_id,app.app_id);
    assert.equal(row.workspace_id,app.workspace_id);
    assert.equal(row.bot_user_id,'UDEDICATED');
    assert.ok(!row.token_box.includes('xoxb-fixture-only'));
    assert.deepEqual(await unseal(row.token_box,f.env.HETU_CLOUD_ENCRYPTION_KEY),
      {token:'xoxb-fixture-only',app_id:app.app_id,workspace_id:app.workspace_id,
        bot_id:botId,owner,bot_user_id:'UDEDICATED'});
    assert.equal((await signShared(old.id,'old-app-after-upgrade')).status,404);
    assert.equal((await sign(app.app_id,f.env.HETU_SLACK_SIGNING_SECRET,old.id,'wrong-key')).status,401);
    assert.equal((await sign(extra.app_id,extra.signing_secret,old.id,'wrong-workspace','UMEMBER','TOTHER')).status,404);
    assert.equal((await sign(app.app_id,app.signing_secret,old.id,'dedicated-application','UNEW')).status,200);
    const {requests}=await(await f.req('/bot-access-requests',headers)).json();
    assert.deepEqual(new Set(requests.map(request=>request.requester_id)),new Set(['UMEMBER','UNEW']));
    assert.ok(requests.some(request=>request.id===original.id&&request.decision==='granted'));

    const eventTime=Math.floor(Date.now()/1000);
    const eventTs=eventTime+'.123456';
    const envelope={type:'event_callback',api_app_id:app.app_id,team_id:app.workspace_id,
      event_time:eventTime,event_id:'EvQUESTION',event:{type:'message',channel_type:'im',
        channel:'DDIRECT',user:'UMEMBER',ts:eventTs,text:'Only for the original Bot'}};
    const events=async(data, routeApp=app, signingSecret=routeApp.signing_secret, tampered=false)=>{
      const raw=JSON.stringify(data);
      const timestamp=String(Math.floor(Date.now()/1000));
      const signature='v0='+createHmac('sha256',signingSecret).update(`v0:${timestamp}:${raw}`).digest('hex');
      return handle(new Request(c.site_origin+'/api/hetu/connectors/slack/events/'+routeApp.app_id,
        {method:'POST',body:raw+(tampered?' ':''),headers:{'content-type':'application/json',
          'x-slack-request-timestamp':timestamp,'x-slack-signature':signature}}),f.env);
    };
    const storedEvent=async id=>f.sqlite.prepare('SELECT * FROM slack_question_deliveries WHERE id=?')
      .get(await sha(JSON.stringify([app.app_id,id])));
    const challenge={type:'url_verification',challenge:'test_challenge'};
    assert.deepEqual(await(await events(challenge)).json(),{challenge:'test_challenge'});
    assert.equal((await events(challenge,app,app.signing_secret,true)).status,401);
    assert.equal((await events(envelope,extra)).status,400);
    assert.equal((await events({...envelope,team_id:'TOTHER'})).status,400);
    assert.equal((await events({...envelope,event_id:'EvLOOP',event:{...envelope.event,bot_id:'BOTHER'}})).status,200);
    assert.equal(await storedEvent('EvLOOP'),undefined);
    assert.equal((await events(envelope)).status,200);
    assert.equal((await storedEvent(envelope.event_id)).message_box,null,'授予尚未应用时只登记重复识别');
    const confirmation='/bot-access-requests/'+original.id+'/applied?bot_id='+botId;
    assert.equal((await f.req(confirmation,{...headers,method:'POST'})).status,200);
    assert.equal((await events(envelope)).status,200);
    assert.equal((await storedEvent(envelope.event_id)).message_box,null,'旧事件保持未入队');
    const admitted={...envelope,event_id:'EvADMITTED'};
    assert.equal((await events(admitted)).status,200);
    const delivery=await storedEvent(admitted.event_id);
    assert.equal(delivery.grant_id,original.id);
    assert.equal(delivery.expires_at,eventTime+300);
    assert.ok(!delivery.message_box.includes(envelope.event.text));
    assert.deepEqual(await unseal(delivery.message_box,f.env.HETU_CLOUD_ENCRYPTION_KEY),{
      event_id:admitted.event_id,app_id:app.app_id,workspace_id:app.workspace_id,
      bot_user_id:'UDEDICATED',requester_id:'UMEMBER',connector_id:old.id,channel_id:'DDIRECT',
      message_ts:eventTs,thread_ts:null,direct:true,text:envelope.event.text
    });
    assert.equal((await events(admitted)).status,200);
    assert.equal((await storedEvent(admitted.event_id)).message_box,delivery.message_box);
    const mention={...envelope,event_id:'EvMENTION',event:{type:'app_mention',user:'UMEMBER',channel:'CCHANNEL',
      ts:eventTs,thread_ts:eventTime+'.001000',text:'<@UDEDICATED> 继续原线程'}};
    assert.equal((await events(mention)).status,200);
    const mentionBox=await unseal((await storedEvent(mention.event_id)).message_box,f.env.HETU_CLOUD_ENCRYPTION_KEY);
    assert.equal(mentionBox.thread_ts,mention.event.thread_ts);
    assert.equal(mentionBox.text,'继续原线程');
    assert.equal((await events({...admitted,event_id:'EvEXPIRED',event_time:eventTime-301})).status,200);
    assert.equal(await storedEvent('EvEXPIRED'),undefined);
    assert.equal((await f.req('/bot-access-requests/'+original.id+'/revoke?bot_id='+botId,{...headers,method:'POST'})).status,200);
    assert.equal((await storedEvent(admitted.event_id)).message_box,null);
    assert.equal((await storedEvent(mention.event_id)).message_box,null);
    assert.equal((await events({...admitted,event_id:'EvAFTERREVOKE'})).status,200);
    assert.equal((await storedEvent('EvAFTERREVOKE')).message_box,null);

    f.state.dedicatedSlack=extra;
    f.state.dedicatedTeam=app.workspace_id;
    const mismatched=await authorize({workspace_id:extra.workspace_id});
    assert.equal((await callback(mismatched)).status,502);
    assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM bot_slack_app_installations').get().count,1);
    f.state.dedicatedTeam=undefined;
    const restarted=await authorize({workspace_id:extra.workspace_id});
    assert.notEqual(restarted.searchParams.get('state'),mismatched.searchParams.get('state'));
    assert.equal((await callback(restarted)).status,200);
  } finally { f.sqlite.close(); }
});

test('Slack 自助配置按原工作区创建并恢复专用 App',async()=>{
  const f=await fixture();
  try {
    const botId='bot_12345678-1234-4234-8234-123456789abc';
    const root='/bots/'+botId+'/connectors/slack';
    const account=await f.connect();
    const options={token:account.token};
    const setup=(body,auth=options)=>f.req(root+'/setup',{...auth,method:'POST',body});
    const input={operation_key:'a'.repeat(32),refresh_token:'xoxe-fixture-normal-refresh',name:'河图 Slack Bot'};
    const app={workspace_id:'TMANAGED',workspace_name:'创作小组',app_id:'ASELFSETUP',client_id:'982.345',
      client_secret:'fixture-dedicated-client-secret',signing_secret:'fixture-dedicated-signing-secret'};
    f.state.dedicatedSlack=app;
    assert.equal((await setup(input,{cookie:account.cookie,csrf:account.csrf})).status,403);
    f.state.loseAppConfiguration=true;
    assert.deepEqual(await(await setup(input)).json(),{operation_key:input.operation_key,workspace_id:app.workspace_id,state:'configuring'});
    const listed=await(await f.req(root,options)).json();
    assert.deepEqual(listed.setup_operations,[{operation_key:input.operation_key,workspace_id:app.workspace_id,state:'configuring'}]);
    assert.equal(listed.install_options,undefined);
    assert.ok(!JSON.stringify(listed).includes('fixture-dedicated'));
    f.state.loseAppConfiguration=false;
    const original={operation_key:input.operation_key};
    assert.deepEqual(await(await setup(original)).json(),{...original,workspace_id:app.workspace_id,state:'ready'});
    assert.deepEqual(await(await setup(original)).json(),{...original,workspace_id:app.workspace_id,state:'ready'});
    assert.equal(f.state.slackRotations,1);
    assert.equal(f.state.slackCreates,1);
    assert.equal(f.state.slackUpdates,2);
    const stored=f.sqlite.prepare('SELECT credentials_box,config_box FROM slack_managed_apps').get();
    assert.equal(stored.config_box,null);
    assert.ok(!stored.credentials_box.includes(app.signing_secret));
    assert.equal((await unseal(stored.credentials_box,f.env.HETU_CLOUD_ENCRYPTION_KEY)).app_id,app.app_id);
    assert.equal((await setup({...input,operation_key:'b'.repeat(32)})).status,409);
    const authorization=await f.req(root,{...options,method:'POST',body:{workspace_id:app.workspace_id}});
    assert.equal(authorization.status,201);
    const url=new URL((await authorization.json()).authorization_url);
    assert.equal(url.searchParams.get('team'),app.workspace_id);
    assert.equal(url.searchParams.get('client_id'),app.client_id);
    const callback=await f.req('/connectors/slack/callback?'+new URLSearchParams({state:url.searchParams.get('state'),code:'fixture-code'}));
    assert.equal(callback.status,200);
    assert.deepEqual((await(await f.req(root,options)).json()).install_options,
      [{workspace_id:app.workspace_id,workspace_name:app.workspace_name,installed:true}]);
    f.state.subject='person-other';
    const other=await f.connect();
    assert.deepEqual((await(await f.req(root,{token:other.token})).json()).connectors,[]);
    assert.equal((await setup(original,{token:other.token})).status,400);
    f.state.loseAppCreation=true;
    const second={operation_key:'c'.repeat(32),refresh_token:'xoxe-fixture-second-refresh',name:input.name};
    assert.equal((await(await setup(second)).json()).state,'unknown');
    assert.equal((await(await setup({operation_key:second.operation_key})).json()).state,'unknown');
    assert.equal((await(await setup({...second,operation_key:'d'.repeat(32),refresh_token:'xoxe-fixture-second-fresh'})).json()).state,'unknown');
    assert.equal(f.state.slackCreates,2);
  } finally { f.sqlite.close(); }
});

test('真实 Core 沿 HTTPS 恢复 Slack 原宿主领取及原线程回复',
  {skip:!process.env.HETU_TEST_BOT_ACCESS_BIN_DIR}, async()=>{
    const bin=process.env.HETU_TEST_BOT_ACCESS_BIN_DIR;
    const root=await mkdtemp(path.join(os.tmpdir(),'hetu-slack-access-'));
    const openssl=(...args)=>execFileSync('openssl',args,{cwd:root,stdio:'ignore'});
    openssl('req','-x509','-newkey','rsa:2048','-nodes','-keyout','ca.key','-out','ca.pem',
      '-subj','/CN=Hetu Slack access test CA','-days','1');
    openssl('req','-newkey','rsa:2048','-nodes','-keyout','server.key','-out','server.csr','-subj','/CN=127.0.0.1');
    await writeFile(path.join(root,'server.ext'),'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n');
    openssl('x509','-req','-in','server.csr','-out','server.pem','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-days','1','-extfile','server.ext');
    let f,core,platform;
    let loseAcknowledgement, lastListProof;
    let revokeOnApply=false;
    const server=createServer({key:await readFile(path.join(root,'server.key')),cert:await readFile(path.join(root,'server.pem'))},
      async(req,res)=>{
        const chunks=[];
        for await(const chunk of req)chunks.push(chunk);
        const payload=Buffer.concat(chunks);
        const url='https://'+req.headers.host+req.url;
        if(req.url==='/api/hetu/slack-deliveries') lastListProof=JSON.parse(payload).proof;
        if(revokeOnApply&&req.url.includes('/applied?')){
          revokeOnApply=false;
          const revoked=await handle(new Request(url.replace('/applied?','/revoke?'),{
            method:'POST',headers:req.headers
          }),f.env);
          assert.equal(revoked.status,200);
        }
        const response=await handle(new Request(url,{
          method:req.method,headers:req.headers,...(payload.length?{body:payload}:{})
        }),f.env);
        if(loseAcknowledgement&&(typeof loseAcknowledgement==='function'
          ? loseAcknowledgement(req) : req.url.includes(loseAcknowledgement))){
          loseAcknowledgement=undefined;
          res.destroy();
          return;
        }
        res.writeHead(response.status,Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const origin='https://127.0.0.1:'+server.address().port;
    const workspace=path.join(root,'work'),collaboration=path.join(root,'collaboration');
    const model=path.join(root,'accounts'),localSettings=path.join(root,'settings');
    const overrides={HETU_MODEL_SERVICE_DIR:model,HETU_LOCAL_SETTINGS_DIR:localSettings,HETU_COLLABORATION_DIR:collaboration,
      SSL_CERT_FILE:path.join(root,'ca.pem')};
    try{
      platform=await localD1();
      f=await fixture(origin, platform?.env.HETU_CLOUD_DB);
      const db=f.env.HETU_CLOUD_DB;
      const auth=await f.connect();
      const session=await(await f.req('/session',{token:auth.token})).json();
      await mkdir(model);
      const saveAccount=token=>writeFile(path.join(model,'connection.json'),JSON.stringify({origin,token,
        account_ref:session.account_ref,environment:session.environment,expires_at:session.expires_at,defaults:{text:'',image:''}}),
      {mode:0o600});
      await saveAccount(auth.token);
      const fixtureBinary=process.env.HETU_TEST_BOT_ACCESS_FIXTURE??path.join(bin,'examples/external_execution_fixture');
      const seeded=JSON.parse(execFileSync(fixtureBinary,[workspace,collaboration],{encoding:'utf8'}));
      const created=JSON.parse(execFileSync(path.join(bin,'hetu'),['--client','generic','--collaboration-dir',collaboration,
        'call','hetu.bots.request','--input','-'],{encoding:'utf8',env:{...process.env,...overrides},input:JSON.stringify({
          method:'create',work_ref:seeded.work_ref,config:{name:'隔离 Bot',purpose:'核对访问申请。',execution:{provider_id:'codex',surface:'gui',model_id:'gpt-6.1-sol'}},operation_key:'slack-access-bot'
        })}));
      assert.equal(created.status,'succeeded',JSON.stringify(created.error));
      const botId=created.data.bot_ref.bot_id;
      const {AppServer}=await import('../../desktop/src/main/rpc.ts');
      const openCore=async()=>{
        const previous=Object.fromEntries(Object.keys(overrides).map(key=>[key,process.env[key]]));
        Object.assign(process.env,overrides);
        try{return await AppServer.open(path.join(bin,'hetu-app-server'));}
        finally{for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;}
      };
      core=await openCore();
      const {BotShares} = await import('../../desktop/src/main/bot-share.ts');
      const {BotSharePublication} = await import('../../desktop/src/main/bot-share-publication.ts');
      const {BotShareReception} = await import('../../desktop/src/main/bot-share-reception.ts');
      const {RecoveryStore} = await import('../../desktop/src/main/recovery.ts');
      const authorSettings = (method, input) => core.request('local_settings/host', {method, input});
      const {SkillShareCandidates} = await import('../../desktop/src/main/skill-share.ts');
      const {SkillSharePublication} = await import('../../desktop/src/main/skill-share-publication.ts');
      const {SkillShareReception} = await import('../../desktop/src/main/skill-share-reception.ts');
      const {SkillShareInstall} = await import('../../desktop/src/main/skill-share-install.ts');
      const skillDirectory = path.join(root, 'isolated-skill');
      await mkdir(skillDirectory);
      await writeFile(path.join(skillDirectory, 'SKILL.md'), '---\nname: isolated-skill\ndescription: 发布恢复夹具\n---\n# 预览后的原始内容\n');
      await writeFile(path.join(skillDirectory, 'data.bin'), randomBytes(300000));
      await writeFile(path.join(skillDirectory, 'example.sh'), '#!/bin/sh\n# 固定样本\n', {mode:0o700});
      const skillCandidates = new SkillShareCandidates(async () => [skillDirectory]);
      const reviewedSkill = await skillCandidates.prepare({ method: 'prepare', name: 'isolated-skill', description: '原技能' });
      const reviewedArchive = skillCandidates.archive(reviewedSkill.candidate_id, reviewedSkill.digest);
      const skillHost = async input => {
        observedSkillCalls.push({method:input.method, upload:input.upload_id, part:input.part});
        return authorSettings('skill_share', input);
      };
      const observedSkillCalls = [];
      const publicationDir = path.join(root, 'skill-share-journal');
      const skillPublisher = () => new SkillSharePublication(publicationDir, new RecoveryStore(), skillCandidates, skillHost);
      const {account_key: skillAccountKey} = await skillPublisher().request({method:'publication_package',name:reviewedSkill.name});
      const publishedSkill = {method:'publication_publish',name:reviewedSkill.name, candidate_id:reviewedSkill.candidate_id,
        digest:reviewedSkill.digest, expected_version_id:null, release_notes:'已固定的版本说明', account_key:skillAccountKey};
      loseAcknowledgement='/parts/0';
      await assert.rejects(skillPublisher().request(publishedSkill), /服务未返回确定结果/);
      skillCandidates.release(reviewedSkill.candidate_id);
      await writeFile(path.join(skillDirectory, 'SKILL.md'), '后来编辑的内容');
      await core.close();
      core=await openCore();
      assert.deepEqual(await skillPublisher().request({method:'publication_pending'}), {action:'publish'});
      assert.deepEqual(await skillPublisher().request({method:'publication_status'}), {pending:true});
      loseAcknowledgement='/finalize';
      await assert.rejects(skillPublisher().request({method:'publication_resume'}), /服务未返回确定结果/);
      const finishedSkill = await skillPublisher().request({method:'publication_status'});
      assert.equal(finishedSkill.share.archive_sha256, reviewedSkill.archive_sha256);
      assert.equal(finishedSkill.share.release_notes, publishedSkill.release_notes);
      assert.equal(new Set(observedSkillCalls.filter(call=>call.upload).map(call=>call.upload)).size,1);
      assert.deepEqual(observedSkillCalls.filter(call=>call.method==='part').map(call=>call.part),[0,1,2]);
      assert.equal(observedSkillCalls.filter(call=>call.method==='finalize').length,1);
      const skillLinkPath='/skill-shares/'+finishedSkill.share.share_id;
      const recoveredParts = await Promise.all([0,1,2].map(async part=>Buffer.from((await (await f.req(
        skillLinkPath+'/parts/'+part+'?version='+finishedSkill.share.version_id)).json()).data,'base64')));
      assert.deepEqual(Buffer.concat(recoveredParts),reviewedArchive);
      const receive = new SkillShareReception(input=>authorSettings('skill_share', input));
      const receivedSkill = await receive.request({method:'receive_review',link:finishedSkill.share.link});
      let activeSkill = finishedSkill.share, activeReview = receivedSkill;
      assert.deepEqual(receivedSkill.skills,reviewedSkill.skills);
      assert.equal(receivedSkill.version_id,finishedSkill.share.version_id);
      const receivedDocument = await receive.request({method:'receive_view',review_id:receivedSkill.review_id,
        skill:'isolated-skill',path:'SKILL.md'});
      assert.match(receivedDocument.text,/预览后的原始内容/);
      if (['darwin','linux'].includes(process.platform)) {
        const installRoot = await mkdtemp(path.join(root, 'skill-install-target-'));
        const aliasRoot = await mkdtemp(path.join(root, 'skill-alias-target-'));
        const claudeProject = await mkdtemp(path.join(root, 'claude-skill-project-'));
        const cleanClaudeProject = await mkdtemp(path.join(root, 'claude-clean-project-'));
        const copyProject = await mkdtemp(path.join(root, 'claude-copy-project-'));
        const codeBuddyProject = await mkdtemp(path.join(root, 'codebuddy-project-'));
        const claudeConfig = path.join(root,'claude-profile');
        let grokConfig = path.join(root,'grok-profile');
        let droidHome;
        let codeBuddyProjectConfig = path.join('config','codebuddy');
        const projects = () => [{id:'work',label:'作品',root:installRoot},{id:'alias',label:'同名项',root:aliasRoot},
          {id:'claude',label:'Claude 作品',root:claudeProject},{id:'claude-clean',label:'Claude 空项目',root:cleanClaudeProject},
          {id:'claude-copy',label:'Claude 副本项目',root:copyProject},{id:'codebuddy',label:'CodeBuddy 项目',root:codeBuddyProject}];
        const installJournal = path.join(root,'local-skill-install','operation.json');
        let lost = false, lostAlias = false, conflictAtPublish = false, editAtExchange = false, editAtRetire = false, nativePublishes = 0, existingInode;
        let lostCopy = false, editCopy = false;
        let stagedReplacement = false, lostStaged = false, editStaged = false, editRestored = false;
        const installer = () => new SkillShareInstall({journal:installJournal,recovery:new RecoveryStore(),reception:receive,
          home:root,projects,providerEnvironment:async()=>({available:new Set(["claude-code","droid","grok","codebuddy"]),
            env:{CLAUDE_CONFIG_DIR:claudeConfig,GROK_HOME:grokConfig,FACTORY_HOME_OVERRIDE:droidHome,
              CODEBUDDY_CONFIG_DIR:path.join(root,'codebuddy-profile'),CODEBUDDY_PROJECT_CONFIG_DIR:codeBuddyProjectConfig}}),
          exchangeWithoutSwap:stagedReplacement,
          createProviderLink:async (target,file,type)=>{
            if (file.includes('claude-copy-project-')) throw Object.assign(Error('系统不支持符号链接'),{code:'ENOTSUP'});
            await symlink(target,file,type);
          },
          publish:async input => {
            nativePublishes++;
            if (conflictAtPublish) {
              const concurrent = path.join(input.directory,input.skill);
              await mkdir(concurrent);
              existingInode = (await stat(concurrent)).ino;
            }
            if (editAtExchange) {
              assert.ok(input.replace_identity);
              editAtExchange = false;
              await writeFile(path.join(input.directory,input.skill,'SKILL.md'),'写入时发生本机编辑');
            }
            if (editAtRetire) {
              assert.equal(input.retire,true);
              editAtRetire = false;
              await writeFile(path.join(input.directory,input.skill,'SKILL.md'),'移除时发生本机编辑');
            }
            if (input.provider_copy && editCopy) {
              editCopy = false;
              await writeFile(path.join(input.directory,input.skill,'SKILL.md'),'本地编辑 Claude 独立副本');
            }
            if (editStaged && input.staging_bucket && input.retire) {
              editStaged = false;
              await writeFile(path.join(input.directory,input.skill,'SKILL.md'),'分步更新时的本地修改');
            }
            const reply = await authorSettings('skill_install_publish',input);
            if (editRestored && input.staging_bucket && !input.retire) {
              editRestored = false;
              await writeFile(path.join(input.directory,input.skill,'SKILL.md'),'恢复时保存的本机编辑');
            }
            if (stagedReplacement && lostStaged === (input.staging_bucket && input.retire ? 'retire' : !input.staging_bucket ? 'publish' : 'restore')) {
              throw Error('分步更新回执丢失');
            }
            if (input.alias && lostAlias === (input.retire ? 'remove' : 'install')) throw Error('链接操作后回执丢失');
            if (input.provider_copy && lostCopy) throw Error('Claude 副本操作回执丢失');
            if (lost) throw Error('写入成功后回执丢失');
            return reply;
          }});
        const local = installer();
        const prepare = (target_id, claude) => local.request({method:'install_prepare',review_id:activeReview.review_id,
          selected:['isolated-skill'],target_id,...(claude ? {claude:true} : {})});
        const target = path.join(installRoot,'.agents','skills');
        const skill = path.join(target,'isolated-skill');
        await mkdir(target,{recursive:true});
        const conflict = await prepare('project:work');
        assert.equal(conflict.directory,await realpath(target));
        conflictAtPublish = true;
        const preserved = await local.request({method:'install_apply',plan_id:conflict.plan_id});
        conflictAtPublish = false;
        assert.deepEqual(preserved.skills,[{name:'isolated-skill',state:'conflict'}]);
        assert.equal((await stat(skill)).ino,existingInode);
        await assert.rejects(readFile(path.join(skill,'SKILL.md')), {code:'ENOENT'});
        assert.equal(nativePublishes,1);
        const stagingWorker = path.join(root,'skill-staging-worker.mjs');
        await writeFile(stagingWorker, `
          import { randomUUID } from 'node:crypto';
          import { writeFile } from 'node:fs/promises';
          import path from 'node:path';
          import { SkillShareInstall } from ${JSON.stringify(new URL('../../desktop/src/main/skill-share-install.ts', import.meta.url).href)};
          import { RecoveryStore } from ${JSON.stringify(new URL('../../desktop/src/main/recovery.ts', import.meta.url).href)};
          process.once('message', async ({journal, home, preview, files}) => {
            const recovery = new RecoveryStore();
            const durableWrite = recovery.write.bind(recovery);
            recovery.write = async (file, value, budget) => {
              await durableWrite(file, value, budget);
              if (file !== journal || !value.preparing) return;
              await writeFile(path.join(value.staging.path, '.file-' + randomUUID()), '半截文件');
              process.send(value.receipt.operation_id);
              await new Promise(resolve => process.once('message', resolve));
            };
            const fixed = {preview, files:new Map(files.map(([key, base64]) => [key, {bytes:Buffer.from(base64,'base64')}]))};
            const worker = new SkillShareInstall({journal, recovery, home, projects:()=>[],
              reception:{fixed:()=>fixed,checkCurrent:()=>fixed},publish:()=>{throw Error('已提前发布');}});
            const plan = await worker.request({method:'install_prepare',review_id:preview.review_id,
              selected:['isolated-skill'],target_id:'home'});
            await worker.request({method:'install_apply',plan_id:plan.plan_id});
          });\n`);
        const frozen = receive.fixed(receivedSkill.review_id);
        const worker = fork(stagingWorker,{execArgv:['--experimental-transform-types']});
        const exited = once(worker,'exit');
        const publishing = once(worker,'message',{signal:AbortSignal.timeout(10000)});
        worker.send({journal:installJournal,home:root,preview:frozen.preview,
          files:[...frozen.files].map(([key,file])=>[key,file.bytes.toString('base64')])});
        let operation_id;
        try {
          [operation_id] = await Promise.race([publishing,exited.then(()=>{throw Error('暂存进程提前退出');})]);
        } finally {
          worker.kill('SIGKILL');
        }
        assert.deepEqual(await exited,[null,'SIGKILL']);
        const beforePublish = installer();
        assert.equal((await beforePublish.request({method:'install_status'})).operation_id,operation_id);
        assert.equal(nativePublishes,1);
        lost = true;
        await assert.rejects(beforePublish.request({method:'install_resume',operation_id}),/写入成功后回执丢失/);
        await core.close();
        core=await openCore();
        const reopened=installer();
        const pending=await reopened.request({method:'install_status'});
        assert.equal(pending.operation_id,operation_id);
        assert.equal(pending.state,'pending');
        const completed=await reopened.request({method:'install_resume',operation_id:pending.operation_id});
        assert.equal(completed.state,'finished');
        assert.deepEqual(completed.skills,[{name:'isolated-skill',state:'installed'}]);
        assert.equal(nativePublishes,2);
        const installed = path.join(completed.directory,'isolated-skill');
        assert.deepEqual(await readFile(path.join(installed,'data.bin')),await readFile(path.join(skillDirectory,'data.bin')));
        assert.equal((await stat(path.join(installed,'example.sh'))).mode & 0o111,0o100);
        assert.match(await readFile(path.join(installed,'SKILL.md'),'utf8'),/预览后的原始内容/);
        assert.deepEqual(await reopened.request({method:'install_status'}),completed);
        const same = await prepare('home');
        assert.deepEqual(same.skills,[{name:'isolated-skill',state:'unchanged'}]);
        const firstInstalled = await readFile(path.join(installed,'SKILL.md'));
        const record = (await readdir(path.join(path.dirname(installJournal),'receipts')))[0];
        const receiptPath = path.join(path.dirname(installJournal),'receipts',record);
        assert.equal(JSON.parse(await readFile(receiptPath,'utf8')).source.version_id,receivedSkill.version_id);
        await writeFile(path.join(installed,'SKILL.md'),'本机修改');
        const edited = (await prepare('home')).skills[0];
        assert.equal(edited.state,'conflict');
        assert.deepEqual(edited.local_copy,{kind:'modified',files:3,bytes:300000+Buffer.byteLength('本机修改')+Buffer.byteLength('#!/bin/sh\n# 固定样本\n')});
        await mkdir(path.join(aliasRoot,'.agents','skills','Isolated-Skill'),{recursive:true});
        const alias = await prepare('project:alias');
        assert.deepEqual(alias.skills,[{name:'isolated-skill',state:'conflict'}]);
        await assert.rejects(local.request({method:'install_apply',plan_id:alias.plan_id,replace:['isolated-skill']}),/逐项核对/);
        await writeFile(path.join(skillDirectory,'SKILL.md'),'---\nname: isolated-skill\ndescription: 固定更新\n---\n# 第二版\n');
        const v2 = await skillCandidates.prepare({method:'prepare', name:reviewedSkill.name, description:'新版本'});
        const next = await skillPublisher().request({...publishedSkill,candidate_id:v2.candidate_id,digest:v2.digest,
          expected_version_id:finishedSkill.share.version_id,release_notes:'第二版'});
        activeSkill = next.share;
        assert.equal(activeSkill.link,finishedSkill.share.link);
        activeReview = await receive.request({method:'receive_review',link:activeSkill.link});
        assert.notEqual(activeReview.version_id,receivedSkill.version_id);
        const protectedEdit = await prepare('home');
        assert.equal(protectedEdit.skills[0].local_copy.kind,'modified');
        await assert.rejects(local.request({method:'install_apply',plan_id:protectedEdit.plan_id}),/没有待写入项/);
        await writeFile(path.join(installed,'SKILL.md'),'预览后再次修改');
        assert.deepEqual((await local.request({method:'install_apply',plan_id:protectedEdit.plan_id,replace:['isolated-skill']})).skills,
          [{name:'isolated-skill',state:'conflict'}]);
        assert.equal(await readFile(path.join(installed,'SKILL.md'),'utf8'),'预览后再次修改');
        await writeFile(path.join(installed,'SKILL.md'),firstInstalled);
        const lateEdit = await prepare('home');
        assert.deepEqual(lateEdit.skills,[{name:'isolated-skill',state:'update'}]);
        editAtExchange = true;
        lost = false;
        const retained = await local.request({method:'install_apply',plan_id:lateEdit.plan_id});
        assert.deepEqual(retained.skills,[{name:'isolated-skill',state:'conflict'}]);
        assert.equal(await readFile(path.join(installed,'SKILL.md'),'utf8'),'写入时发生本机编辑');
        assert.equal(JSON.parse(await readFile(receiptPath,'utf8')).source.version_id,receivedSkill.version_id);
        await writeFile(path.join(installed,'SKILL.md'),firstInstalled);
        const update = await prepare('home');
        assert.deepEqual(update.skills,[{name:'isolated-skill',state:'update'}]);
        lost = true;
        await assert.rejects(local.request({method:'install_apply',plan_id:update.plan_id}),/写入成功后回执丢失/);
        const afterSwap = nativePublishes;
        await core.close();
        core = await openCore();
        const recoveredUpdate = await installer().request({method:'install_resume',operation_id:update.plan_id});
        assert.deepEqual(recoveredUpdate.skills,[{name:'isolated-skill',state:'updated'}]);
        assert.equal(nativePublishes,afterSwap);
        assert.equal(JSON.parse(await readFile(receiptPath,'utf8')).source.version_id,activeSkill.version_id);
        const secondInstalled = await readFile(path.join(installed,'SKILL.md'),'utf8');
        assert.match(secondInstalled,/第二版/);
        const [managed] = await installer().request({method:'install_managed'});
        assert.deepEqual(managed,{id:path.basename(record,'.json'),name:'isolated-skill', package_name:activeSkill.name,
          version_id:activeSkill.version_id,directory:completed.directory,state:'unchanged'});
        const retirePlan = () => local.request({method:'install_remove_prepare',id:managed.id});
        const retire = plan => local.request({method:'install_remove_apply',plan_id:plan.plan_id});
        const guarded = await retirePlan();
        editAtRetire = true;
        lost = false;
        assert.deepEqual((await retire(guarded)).skills,[{name:'isolated-skill',state:'conflict'}]);
        assert.equal(await readFile(path.join(installed,'SKILL.md'),'utf8'),'移除时发生本机编辑');
        assert.equal((await installer().request({method:'install_managed'}))[0].state,'modified');
        await assert.rejects(retirePlan(),/需要核对原技能和目录状态/);
        await writeFile(path.join(installed,'SKILL.md'),secondInstalled);
        const removal = await retirePlan();
        lost = true;
        await assert.rejects(retire(removal),/写入成功后回执丢失/);
        await mkdir(installed);
        await writeFile(path.join(installed,'SKILL.md'),'移除后本机重新创建');
        await core.close();
        core = await openCore();
        const beforeResume = nativePublishes;
        const removed = await installer().request({method:'install_resume',operation_id:removal.plan_id});
        assert.deepEqual(removed.skills,[{name:'isolated-skill',state:'removed'}]);
        assert.equal(nativePublishes,beforeResume);
        assert.equal(await readFile(path.join(installed,'SKILL.md'),'utf8'),'移除后本机重新创建');
        assert.deepEqual(await installer().request({method:'install_managed'}),[]);
        const linkedTarget = path.join(skill,'reference.md');
        await symlink(path.join(installed,'SKILL.md'),linkedTarget,'file');
        const linked = await prepare('project:work');
        assert.deepEqual(linked.skills,[{name:'isolated-skill',state:'conflict'}]);
        await assert.rejects(local.request({method:'install_apply',plan_id:linked.plan_id,replace:['isolated-skill']}),/逐项核对/);
        const concurrentEdit = await prepare('home');
        editAtExchange = true;
        lost = false;
        const kept = await local.request({method:'install_apply',plan_id:concurrentEdit.plan_id,replace:['isolated-skill']});
        assert.deepEqual(kept.skills,[{name:'isolated-skill',state:'conflict'}]);
        assert.equal(await readFile(path.join(installed,'SKILL.md'),'utf8'),'写入时发生本机编辑');
        const unmanaged = await prepare('home');
        assert.deepEqual(unmanaged.skills[0].local_copy,{kind:'unmanaged',files:1,bytes:Buffer.byteLength('写入时发生本机编辑')});
        await assert.rejects(local.request({method:'install_apply',plan_id:unmanaged.plan_id,replace:['outside-plan']}),/逐项核对/);
        lost = true;
        await assert.rejects(local.request({method:'install_apply',plan_id:unmanaged.plan_id,replace:['isolated-skill']}),/写入成功后回执丢失/);
        const beforeReplacementResume = nativePublishes;
        const replacement = await installer().request({method:'install_resume',operation_id:unmanaged.plan_id});
        assert.deepEqual(replacement.skills,[{name:'isolated-skill',state:'replaced'}]);
        assert.equal(nativePublishes,beforeReplacementResume);
        await assert.rejects(installer().request({method:'install_apply',plan_id:unmanaged.plan_id}),/原安装决定已固定/);
        assert.equal(await readFile(path.join(installed,'SKILL.md'),'utf8'),secondInstalled);
        lost = false;
        const custom = await prepare('home', true);
        assert.equal(custom.placements[0].directory, path.join(await realpath(root),'claude-profile','skills'));
        lostAlias = 'install';
        await assert.rejects(local.request({method:'install_apply',plan_id:custom.plan_id}),/链接操作后回执丢失/);
        const savedInstall = JSON.parse(await readFile(installJournal));
        const [{provider:legacyProvider,...legacyPlacement}] = savedInstall.placements;
        assert.equal(legacyProvider.id,'claude-code');
        savedInstall.claude = {...legacyPlacement,unchanged:savedInstall.unchangedForPlacements};
        delete savedInstall.placements;
        delete savedInstall.unchangedForPlacements;
        await writeFile(installJournal,JSON.stringify(savedInstall));
        const creationCalls = nativePublishes;
        const linkedHome = await installer().request({method:'install_resume',operation_id:custom.plan_id});
        assert.equal(nativePublishes,creationCalls);
        assert.deepEqual(linkedHome.skills,[{name:'isolated-skill',state:'unchanged',placements:[{...custom.placements[0],status:'linked'}]}]);
        const personalPlacement = path.join(custom.placements[0].directory,'isolated-skill');
        assert.equal(await realpath(personalPlacement),await realpath(installed));
        const homeManaged = (await installer().request({method:'install_managed'})).find(row=>row.directory===linkedHome.directory);
        const managedPath = path.join(path.dirname(installJournal),'receipts',homeManaged.id+'.json');
        const savedReceipt = JSON.parse(await readFile(managedPath));
        const [{provider:legacyReceiptProvider,...legacyReceipt}] = savedReceipt.placements;
        assert.equal(legacyReceiptProvider.id,'claude-code');
        savedReceipt.claude = [legacyReceipt];
        delete savedReceipt.placements;
        await writeFile(managedPath,JSON.stringify(savedReceipt));
        const retireHome = await local.request({method:'install_remove_prepare',id:homeManaged.id});
        assert.deepEqual(retireHome.placements,custom.placements);
        lostAlias = 'remove';
        await assert.rejects(local.request({method:'install_remove_apply',plan_id:retireHome.plan_id}),/链接操作后回执丢失/);
        const retireCalls = nativePublishes;
        const restoredRemoval = await installer().request({method:'install_resume',operation_id:retireHome.plan_id});
        assert.deepEqual(restoredRemoval.skills,[{name:'isolated-skill',state:'removed',placements:[{...custom.placements[0],status:'removed'}]}]);
        assert.equal(nativePublishes,retireCalls);
        lostAlias = false;
        await assert.rejects(realpath(personalPlacement),{code:'ENOENT'});
        const projectPlan = await prepare('project:claude', true);
        const projectPlacement = path.join(projectPlan.placements[0].directory,'isolated-skill');
        await mkdir(projectPlacement,{recursive:true});
        await writeFile(path.join(projectPlacement,'SKILL.md'),'Claude 已有副本');
        await assert.rejects(local.request({method:'install_apply',plan_id:projectPlan.plan_id}),/Claude Code 技能目录已变化/);
        const approvedProject = await prepare('project:claude', true);
        const linkedProject = await local.request({method:'install_apply',plan_id:approvedProject.plan_id});
        assert.deepEqual(linkedProject.skills,[{name:'isolated-skill',state:'installed',placements:[{...projectPlan.placements[0],status:'preserved'}]}]);
        assert.equal(await readFile(path.join(projectPlacement,'SKILL.md'),'utf8'),'Claude 已有副本');
        const cleanProject = await prepare('project:claude-clean', true);
        const placedProject = await local.request({method:'install_apply',plan_id:cleanProject.plan_id});
        assert.deepEqual(placedProject.skills,[{name:'isolated-skill',state:'installed',placements:[{...cleanProject.placements[0],status:'linked'}]}]);
        const ownedProjectLink = path.join(cleanProject.placements[0].directory,'isolated-skill');
        assert.equal(await realpath(ownedProjectLink),path.join(placedProject.directory,'isolated-skill'));
        const linkIdentity = (await lstat(ownedProjectLink)).ino;
        const copyPlan = await prepare('project:claude-copy', true);
        lostCopy = true;
        await assert.rejects(local.request({method:'install_apply',plan_id:copyPlan.plan_id}),/Claude 副本操作回执丢失/);
        const copyCalls = nativePublishes;
        lostCopy = false;
        const copied = await installer().request({method:'install_resume',operation_id:copyPlan.plan_id});
        assert.deepEqual(copied.skills,[{name:'isolated-skill',state:'installed',placements:[{...copyPlan.placements[0],status:'copied'}]}]);
        assert.equal(nativePublishes,copyCalls);
        const copyFolder = path.join(copyPlan.placements[0].directory,'isolated-skill');
        const copyCanonical = path.join(copied.directory,'isolated-skill');
        assert.equal((await lstat(copyFolder)).isSymbolicLink(),false);
        assert.notEqual((await stat(copyFolder)).ino,(await stat(copyCanonical)).ino);
        const copyDocument = path.join(copyFolder,'SKILL.md');
        const priorCopy = await readFile(copyDocument);
        assert.match(priorCopy.toString(),/第二版/);
        assert.equal((await stat(path.join(copyFolder,'example.sh'))).mode & 0o111,0o100);
        assert.deepEqual(await readFile(path.join(copyFolder,'data.bin')),await readFile(path.join(copyCanonical,'data.bin')));
        await writeFile(path.join(skillDirectory,'SKILL.md'),'---\nname: isolated-skill\ndescription: 固定更新\n---\n# 第三版\n');
        const v3 = await skillCandidates.prepare({method:'prepare',name:reviewedSkill.name,description:'检查已关联位置'});
        activeSkill = (await skillPublisher().request({...publishedSkill,candidate_id:v3.candidate_id,digest:v3.digest,
          expected_version_id:activeSkill.version_id,release_notes:'第三版'})).share;
        activeReview = await receive.request({method:'receive_review',link:activeSkill.link});
        const updateProject = await prepare('project:claude-clean', true);
        assert.deepEqual((await local.request({method:'install_apply',plan_id:updateProject.plan_id})).skills,
          [{name:'isolated-skill',state:'updated',placements:[{...cleanProject.placements[0],status:'existing'}]}]);
        assert.equal((await lstat(ownedProjectLink)).ino,linkIdentity);
        assert.match(await readFile(path.join(ownedProjectLink,'SKILL.md'),'utf8'),/第三版/);
        const guardedCopy = await prepare('project:claude-copy');
        assert.deepEqual(guardedCopy.copy_updates,copyPlan.placements);
        editCopy = true;
        assert.deepEqual((await local.request({method:'install_apply',plan_id:guardedCopy.plan_id})).skills,
          [{name:'isolated-skill',state:'updated',placements:[{...copyPlan.placements[0],status:'preserved'}]}]);
        assert.equal(await readFile(copyDocument,'utf8'),'本地编辑 Claude 独立副本');
        await writeFile(copyDocument,priorCopy);
        const updateCopy = await prepare('project:claude-copy', true);
        lostCopy = true;
        await assert.rejects(local.request({method:'install_apply',plan_id:updateCopy.plan_id}),/Claude 副本操作回执丢失/);
        const updateCalls = nativePublishes;
        lostCopy = false;
        assert.deepEqual((await installer().request({method:'install_resume',operation_id:updateCopy.plan_id})).skills,
          [{name:'isolated-skill',state:'unchanged',placements:[{...copyPlan.placements[0],status:'copied'}]}]);
        assert.equal(nativePublishes,updateCalls);
        assert.match(await readFile(copyDocument,'utf8'),/第三版/);
        const managedCopy = (await installer().request({method:'install_managed'})).find(row=>row.directory===copied.directory);
        const removeCopy = await local.request({method:'install_remove_prepare',id:managedCopy.id});
        lostCopy = true;
        await assert.rejects(local.request({method:'install_remove_apply',plan_id:removeCopy.plan_id}),/Claude 副本操作回执丢失/);
        await mkdir(copyFolder);
        await writeFile(copyDocument,'本机重新创建的 Claude 副本');
        const removeCalls = nativePublishes;
        lostCopy = false;
        assert.deepEqual((await installer().request({method:'install_resume',operation_id:removeCopy.plan_id})).skills,
          [{name:'isolated-skill',state:'removed',placements:[{...copyPlan.placements[0],status:'removed'}]}]);
        assert.equal(nativePublishes,removeCalls);
        assert.equal(await readFile(copyDocument,'utf8'),'本机重新创建的 Claude 副本');
        const canonicalV3 = path.join(placedProject.directory,'isolated-skill');
        const v3Document = path.join(canonicalV3,'SKILL.md');
        const oldContents = await readFile(v3Document);
        const oldVersion = activeSkill.version_id;
        const oldDirectory = (await stat(canonicalV3)).ino;
        await writeFile(path.join(skillDirectory,'SKILL.md'),'---\nname: isolated-skill\ndescription: 固定更新\n---\n# 第四版\n');
        const v4 = await skillCandidates.prepare({method:'prepare',name:reviewedSkill.name,description:'分步更新'});
        activeSkill = (await skillPublisher().request({...publishedSkill,candidate_id:v4.candidate_id,digest:v4.digest,
          expected_version_id:activeSkill.version_id,release_notes:'第四版'})).share;
        activeReview = await receive.request({method:'receive_review',link:activeSkill.link});
        stagedReplacement = true;
        const stagedInstaller = installer();
        const prepareStaged = () => stagedInstaller.request({method:'install_prepare',review_id:activeReview.review_id,
          target_id:'project:claude-clean',selected:['isolated-skill']});
        const guardedStaged = await prepareStaged();
        editStaged = true;
        assert.deepEqual((await stagedInstaller.request({method:'install_apply',plan_id:guardedStaged.plan_id})).skills,
          [{name:'isolated-skill',state:'conflict'}]);
        assert.equal(await readFile(v3Document,'utf8'),'分步更新时的本地修改');
        await writeFile(v3Document,oldContents);
        const stagedPlan = await prepareStaged();
        lostStaged = 'retire';
        await assert.rejects(stagedInstaller.request({method:'install_apply',plan_id:stagedPlan.plan_id}),/分步更新回执丢失/);
        const savedOld = path.join(path.dirname(placedProject.directory),'.hetu-install-'+stagedPlan.plan_id,'.previous','isolated-skill','SKILL.md');
        assert.deepEqual(await readFile(savedOld),oldContents);
        await mkdir(canonicalV3);
        await writeFile(v3Document,'分步间隙新建的同名技能');
        const resumeStaged = () => installer().request({method:'install_resume',operation_id:stagedPlan.plan_id});
        await assert.rejects(resumeStaged(),/原位置已有新内容/);
        assert.equal(await readFile(v3Document,'utf8'),'分步间隙新建的同名技能');
        assert.deepEqual(await readFile(savedOld),oldContents);
        await rename(canonicalV3,path.join(root,'新建副本'));
        const retiredDirectory = path.dirname(savedOld);
        const alternateStaging = path.join(root,'原技能暂存');
        await rename(retiredDirectory,alternateStaging);
        await mkdir(retiredDirectory);
        await writeFile(savedOld,'暂存位置的新目录');
        await assert.rejects(resumeStaged(),/原技能暂存目录已变化/);
        assert.equal(await readFile(savedOld,'utf8'),'暂存位置的新目录');
        await rename(retiredDirectory,path.join(root,'另一个暂存副本'));
        await rename(alternateStaging,retiredDirectory);
        lostStaged = 'restore';
        await assert.rejects(resumeStaged(),/分步更新回执丢失/);
        assert.deepEqual(await readFile(v3Document),oldContents);
        assert.equal((await stat(canonicalV3)).ino,oldDirectory);
        const restoredCalls = nativePublishes;
        lostStaged = false;
        assert.deepEqual((await resumeStaged()).skills,[{name:'isolated-skill',state:'restored'}]);
        assert.deepEqual((await resumeStaged()).skills,[{name:'isolated-skill',state:'restored'}]);
        assert.equal(nativePublishes,restoredCalls);
        const restoredRecord = (await installer().request({method:'install_managed'})).find(row=>row.directory===placedProject.directory);
        assert.equal(restoredRecord.version_id,oldVersion);
        assert.equal(restoredRecord.state,'unchanged');

        const editedRollback = await prepareStaged();
        lostStaged = 'retire';
        await assert.rejects(stagedInstaller.request({method:'install_apply',plan_id:editedRollback.plan_id}),/分步更新回执丢失/);
        lostStaged = false;
        editRestored = true;
        assert.deepEqual((await installer().request({method:'install_resume',operation_id:editedRollback.plan_id})).skills,
          [{name:'isolated-skill',state:'conflict'}]);
        assert.equal(await readFile(v3Document,'utf8'),'恢复时保存的本机编辑');
        await writeFile(v3Document,oldContents);

        const retry = await prepareStaged();
        lostStaged = 'publish';
        await assert.rejects(stagedInstaller.request({method:'install_apply',plan_id:retry.plan_id}),/分步更新回执丢失/);
        const completedCalls = nativePublishes;
        lostStaged = false;
        assert.deepEqual((await installer().request({method:'install_resume',operation_id:retry.plan_id})).skills,
          [{name:'isolated-skill',state:'updated'}]);
        assert.equal(nativePublishes,completedCalls);
        assert.match(await readFile(v3Document,'utf8'),/第四版/);

        const targets = await local.request({method:'install_targets'});
        assert.deepEqual(targets[0].providers.map(({id})=>id),['claude-code','droid','grok','codebuddy']);
        const prepareProviders = (providers, target_id='home') => local.request({method:'install_prepare',
          review_id:activeReview.review_id, target_id, selected:['isolated-skill'], providers});
        await assert.rejects(prepareProviders(['kiro']),/引擎的技能目录不可用/);
        const droidProjectPlan = await prepareProviders(['droid'],'project:work');
        assert.equal(droidProjectPlan.placements[0].directory,path.join(await realpath(installRoot),'.factory','skills'));
        const defaultDroid = await prepareProviders(['droid']);
        assert.equal(defaultDroid.placements[0].directory,path.join(await realpath(root),'.factory','skills'));
        droidHome = path.join(await realpath(root),'droid-profile');
        await assert.rejects(local.request({method:'install_apply',plan_id:defaultDroid.plan_id}),/Droid.*技能目录已变化/);
        assert.equal(await lstat(defaultDroid.placements[0].directory).catch(error=>error.code),'ENOENT');
        assert.equal((await prepareProviders(['droid'],'project:work')).placements[0].directory,droidProjectPlan.placements[0].directory);
        const multi = await prepareProviders(['grok','droid']);
        const [grok,droid] = multi.placements;
        assert.equal(grok.directory,path.join(await realpath(root),'grok-profile','skills'));
        assert.equal(droid.directory,path.join(droidHome,'.factory','skills'));
        grokConfig = path.join(root,'later-grok-profile');
        await assert.rejects(local.request({method:'install_apply',plan_id:multi.plan_id}),/Grok.*技能目录已变化/);
        assert.equal(await lstat(droid.directory).catch(error=>error.code),'ENOENT');
        grokConfig = path.join(root,'grok-profile');
        lostAlias = 'install';
        await assert.rejects(local.request({method:'install_apply',plan_id:multi.plan_id}),/链接操作后回执丢失/);
        const grokSkill = path.join(grok.directory,'isolated-skill');
        const droidSkill = path.join(droid.directory,'isolated-skill');
        const grokIdentity = (await lstat(grokSkill)).ino;
        assert.equal(await lstat(droidSkill).catch(error=>error.code),'ENOENT');
        lostAlias = false;
        const multiDone = await installer().request({method:'install_resume',operation_id:multi.plan_id});
        assert.deepEqual(multiDone.skills[0].placements,[{...grok,status:'linked'},{...droid,status:'linked'}]);
        assert.equal((await lstat(grokSkill)).ino,grokIdentity);
        assert.equal(await realpath(grokSkill),await realpath(droidSkill));
        const multiRecord = (await local.request({method:'install_managed'})).find(row=>row.directory===multi.directory);
        assert.deepEqual(multiRecord.placements,multi.placements);
        const multiRetire = await local.request({method:'install_remove_prepare',id:multiRecord.id});
        assert.deepEqual(multiRetire.placements,multi.placements);
        assert.deepEqual((await local.request({method:'install_remove_apply',plan_id:multiRetire.plan_id})).skills[0].placements,
          [{...grok,status:'removed'},{...droid,status:'removed'}]);
        await assert.rejects(lstat(grokSkill),{code:'ENOENT'});
        await assert.rejects(lstat(droidSkill),{code:'ENOENT'});

        const personalCodeBuddy = await prepareProviders(['codebuddy']);
        assert.equal(personalCodeBuddy.placements[0].directory,path.join(await realpath(root),'codebuddy-profile','skills'));
        codeBuddyProjectConfig = path.join(root,'outside-codebuddy-project');
        await assert.rejects(prepareProviders(['codebuddy'],'project:codebuddy'),/技能配置位置须在所选项目内/);
        codeBuddyProjectConfig = '.';
        const codeBuddyRoot = await prepareProviders(['codebuddy'],'project:codebuddy');
        assert.equal(codeBuddyRoot.placements[0].directory,path.join(await realpath(codeBuddyProject),'skills'));
        codeBuddyProjectConfig = path.join('config','codebuddy');
        const projectCodeBuddy = await prepareProviders(['codebuddy'],'project:codebuddy');
        const codeBuddy = projectCodeBuddy.placements[0];
        assert.equal(codeBuddy.directory,path.join(await realpath(codeBuddyProject),codeBuddyProjectConfig,'skills'));
        assert.equal((await lstat(path.dirname(codeBuddy.directory)).catch(error=>error.code)),'ENOENT');
        const codeBuddyInstall = await local.request({method:'install_apply',plan_id:projectCodeBuddy.plan_id});
        assert.deepEqual(codeBuddyInstall.skills[0].placements,[{...codeBuddy,status:'linked'}]);
        const codeBuddySkill = path.join(codeBuddy.directory,'isolated-skill','SKILL.md');
        assert.match(await readFile(codeBuddySkill,'utf8'),/第四版/);
      }
      assert.deepEqual(await receive.request({method:'receive_release',review_id:activeReview.review_id}),{released:true});
      loseAcknowledgement=req=>req.method==='POST'&&req.url.includes('/isolated-skill/revoke');
      await assert.rejects(skillPublisher().request({method:'publication_revoke',name:reviewedSkill.name,
        version_id:activeSkill.version_id}), /服务未返回确定结果/);
      assert.equal((await f.req(skillLinkPath)).status,404);
      assert.equal((await skillPublisher().request({method:'publication_status'})).revoked,true);
      await assert.rejects(receive.request({method:'receive_review',link:finishedSkill.share.link}), {code:'not_found'});
      const botSettings = input => authorSettings('bots', input);
      const sourceBot = await botSettings({method:'update',expected_ref:created.data.bot_ref,operation_key:'share-fixture-schedule',
        patch:{look_around:{enabled:true,every:'mornings',weekdays_only:true,focus:'共享巡视说明'}}});
      const fixedRef = sourceBot.bot_ref;
      const initialHome = await botSettings({method:'home_list',bot_id:botId});
      await botSettings({method:'home_write',expected_ref:fixedRef,operation_key:'share-fixture-memory',
        expected_file_ref:initialHome.files.find(file=>file.file_ref.path==='MEMORY.md').file_ref,content:'固定的分享记忆'});
      const toolProfile = await botSettings({method:'tools_list',bot_id:botId});
      await botSettings({method:'tools_put',expected_ref:fixedRef,expected_tools_ref:toolProfile.tools_ref,
        operation_key:'share-fixture-tool',name:'docs',server:{url:'https://tools.example.org/mcp',
          headers:[{name:'Authorization',value:'fixture-do-not-share'}]}});
      const skillProfile = await botSettings({method:'skills_list',bot_id:botId});
      const skillFilePath = 'skills/fixtures/SKILL.md', skillText = '---\nname: fixtures\ndescription: fixed demo\nallowed-tools: Bash\n---\n# 固定分享技能';
      const skillDigest = await sha(skillText);
      await botSettings({method:'skills_put',expected_ref:fixedRef,expected_skills_ref:skillProfile.skills_ref,
        operation_key:'share-fixture-skill',source_id:'fixture',label:'固定技能',
        package_sha256:await sha(JSON.stringify({[skillFilePath]:skillDigest})),
        files:[{path:skillFilePath,base64:Buffer.from(skillText).toString('base64'),sha256:skillDigest}]});
      const linkedProject = path.join(root,'fixture-sharing'), externalSkill = path.join(root,'external-skill');
      const linkedSkills = path.join(linkedProject,'.agents','skills');
      await mkdir(linkedSkills,{recursive:true});
      await mkdir(externalSkill);
      await writeFile(path.join(externalSkill,'SKILL.md'),'---\nname: external\ndescription: linked by choice\n---\n# 链接技能文档');
      await symlink(externalSkill,path.join(linkedSkills,'external'),'dir');
      const projectSkills = await botSettings({method:'skills_list',bot_id:botId});
      await botSettings({method:'skills_project_put',expected_ref:fixedRef,expected_skills_ref:projectSkills.skills_ref,
        operation_key:'share-fixture-project',source_id:'project',label:'关联项目',root:linkedProject});
      const previews = new BotShares(input => authorSettings('bots', input), () => [{root:linkedProject}]);
      const firstPublication = new BotSharePublication(root, new RecoveryStore(), previews, input => authorSettings('bot_share', input));
      const prepared = await previews.request({method:'share_prepare',expected_ref:fixedRef,
        selection:{memory:[],excluded:[],note:'由原候选固定的接收说明。'}});
      const status = await firstPublication.request({method:'share_status',bot_id:botId});
      assert.equal(status.link, null);
      const publish = {method:'share_change',bot_id:botId,action:'publish',expected_version_id:null,
        candidate_id:prepared.candidate_id,sha256:prepared.sha256,account_key:status.account_key};
      loseAcknowledgement='/share';
      await assert.rejects(firstPublication.request(publish));
      // The first disconnected response was the read before publication. Lose the write after persistence as well.
      const cloud = input => {
        if (input.method === 'change') loseAcknowledgement = '/share';
        return authorSettings('bot_share', input);
      };
      const restartingPublication = new BotSharePublication(root, new RecoveryStore(), previews, cloud);
      await assert.rejects(restartingPublication.request(publish));
      assert.equal((await firstPublication.request({method:'share_status',bot_id:botId})).pending,true);
      const recovered = await firstPublication.request({method:'share_recover',bot_id:botId});
      assert.equal(recovered.pending,false);
      assert.equal(recovered.share.content_sha256,prepared.sha256);
      const shareURL=new URL(recovered.link);
      assert.equal(shareURL.origin,origin);
      assert.equal(shareURL.pathname,'/share/bot/');
      const shared = await (await f.req('/bot-shares/'+shareURL.hash.slice(1))).json();
      assert.equal(await sha(shared.content),prepared.sha256);
      assert.ok(shared.content.includes('由原候选固定的接收说明'));
      const receptionCore = input => authorSettings('bot_share', input);
      const receiving = new BotShareReception(root, new RecoveryStore(), receptionCore);
      const firstReview = await receiving.request({method:'share_receive_review',link:recovered.link});
      assert.equal(firstReview.source.sha256,prepared.sha256);
      const createFromReview = {method:'share_receive_create',link:recovered.link,source:firstReview.source,name:'分享接收夹具',
        execution:{provider_id:'codex',surface:'gui',model_id:'gpt-6.1-sol'},tools:['docs']};
      const externalOption = prepared.parts.find(part=>part.outside);
      assert.equal(externalOption.selected,false);
      const replaced = await previews.request({method:'share_prepare',expected_ref:fixedRef,
        selection:{memory:['MEMORY.md'],excluded:[],outside:[externalOption.id],note:'更新后的接收说明。'}});
      const updated = await firstPublication.request({...publish,action:'update',expected_version_id:recovered.share.version_id,
        candidate_id:replaced.candidate_id,sha256:replaced.sha256});
      assert.equal(updated.link,recovered.link);
      const lastPicks = await firstPublication.request({method:'share_status',bot_id:botId});
      assert.deepEqual(lastPicks.picks,{note:'更新后的接收说明。',outside:[externalOption.id],parts:[
        {kind:'skills',title:'fixtures'},{kind:'skills',title:'external'},{kind:'automations',title:'巡视'},
        {kind:'tools',title:'docs'},{kind:'memory',title:'MEMORY.md'}
      ]});
      await assert.rejects(receiving.request(createFromReview),error=>error.code==='revision_conflict');
      assert.equal((await receiving.request({method:'share_receive_status'})).pending,false);
      const freshReview = await receiving.request({method:'share_receive_review',link:updated.link});
      const losingReception = new BotShareReception(root,new RecoveryStore(),async input=>{
        const result=await receptionCore(input);
        if(input.method==='receive_create')throw Error('接收回执丢失夹具');
        return result;
      });
      await assert.rejects(losingReception.request({...createFromReview,source:freshReview.source}),/回执丢失/);
      await firstPublication.request({...publish,action:'revoke',expected_version_id:updated.share.version_id});
      assert.equal((await f.req('/bot-shares/'+shareURL.hash.slice(1))).status,404);
      await assert.rejects(receiving.request({method:'share_receive_review',link:updated.link}),error=>error.code==='not_found');
      const importReceipt = (await receiving.request({method:'share_receive_recover'})).result;
      assert.equal(importReceipt.source.version_id,updated.share.version_id);
      assert.equal((await receiving.request({method:'share_receive_recover',continue_original:true})).result.bot_ref.bot_id,importReceipt.bot_ref.bot_id);
      const imported = await authorSettings('bots',{method:'get',bot_id:importReceipt.bot_ref.bot_id});
      assert.equal(imported.bot.config.name,'分享接收夹具');
      assert.equal(imported.bot.work_ref,null);
      assert.equal(imported.bot.config.look_around.enabled,false);
      assert.equal(imported.bot.config.look_around.focus,'共享巡视说明');
      assert.equal(imported.shared_from.note,'更新后的接收说明。');
      assert.equal((await authorSettings('bots',{method:'home_get',bot_id:importReceipt.bot_ref.bot_id,path:'SOUL.md'})).content,'核对访问申请。');
      assert.equal((await botSettings({method:'home_get',bot_id:importReceipt.bot_ref.bot_id,path:'MEMORY.md'})).content,'固定的分享记忆');
      const importedTools = await botSettings({method:'tools_list',bot_id:importReceipt.bot_ref.bot_id});
      assert.deepEqual(importedTools.tools.map(tool=>({name:tool.name,url:tool.url,headers:tool.headers})),
        [{name:'docs',url:'https://tools.example.org/mcp',headers:[]}]);
      const importedPayload = await botSettings({method:'share_source',expected_ref:importReceipt.bot_ref,memory:[]});
      assert.deepEqual(Object.fromEntries(importedPayload.skills.sources[0].documents.map(file=>[file.path,file.content])),{
        'skills/fixtures/SKILL.md':'---\nname: fixtures\ndescription: fixed demo\n---\n# 固定分享技能',
        'skills/external/SKILL.md':'---\nname: external\ndescription: linked by choice\n---\n# 链接技能文档'
      });
      assert.equal((await authorSettings('bots',{method:'list'})).bots.filter(row=>row.bot.config.name==='分享接收夹具').length,1);
      await receiving.request({method:'share_receive_acknowledge',operation_key:importReceipt.operation_key});
      const remoteBot='bot_00000000-0000-4000-8000-123456789001';
      const remoteLink = await (await f.req('/bots/'+remoteBot+'/share',{method:'POST',token:auth.token,
        body:{action:'publish',expected_version_id:null,operation_key:randomUUID(),content:shared.content,
          content_sha256:shared.content_sha256}})).json();
      const sharingDirectory = await firstPublication.list(null);
      assert.deepEqual(sharingDirectory.shares.map(row=>row.bot_id),[remoteBot]);
      await assert.rejects(restartingPublication.request({method:'share_change',bot_id:remoteBot,action:'revoke',
        account_key:sharingDirectory.account_key,expected_version_id:remoteLink.share.version_id}));
      const duringRecovery = await firstPublication.list(null);
      assert.deepEqual(duringRecovery.shares,[]);
      assert.deepEqual(duringRecovery.pending,[remoteBot]);
      assert.equal((await firstPublication.request({method:'share_recover',bot_id:remoteBot})).pending,false);
      assert.deepEqual((await firstPublication.list(null)).pending,[]);
      const access=(method,input={})=>core.request('local_settings/host',{method:'bot_access',input:{method,bot_id:botId,...input}});
      assert.deepEqual(await access('github_list'),{configured:false,install_url:null,accounts:[],operations:[]});
      Object.assign(f.env,{HETU_GITHUB_APP_ID:'100',HETU_GITHUB_APP_SLUG:'hetu-fixture',
        HETU_GITHUB_CLIENT_ID:'fixture-github',HETU_GITHUB_CLIENT_SECRET:'fixture-secret'});
      f.state.github=(url)=>{
        if(url.pathname==='/login/oauth/access_token')return response({access_token:'ghu_fixture'});
        if(url.pathname==='/user')return response({id:271,login:'test-author'});
        if(url.pathname.toLowerCase()==='/users/reader')return response({id:501,login:'Reader',type:'User'});
        if(url.pathname==='/user/installations/334/repositories')
          return response({total_count:1,repositories:[{id:447,full_name:'studio/script'}]});
        assert.equal(url.pathname,'/user/installations');
        return response({total_count:2,installations:[{id:333,app_id:100,suspended_at:null,
          account:{login:'workbench'},repository_selection:'all'},{id:334,app_id:100,suspended_at:null,
          account:{login:'studio'},repository_selection:'selected'}]});
      };
      const githubOperation={operation_key:'1'.repeat(32)};
      const githubStart=await access('github_connect',githubOperation);
      const githubUrl=new URL(githubStart.authorization_url);
      assert.equal(githubUrl.origin,'https://github.com');
      assert.equal((await f.req('/connectors/github/callback?'+new URLSearchParams({
        state:githubUrl.searchParams.get('state'),code:'fixture-github-code'
      }))).status,200);
      const githubPending=await access('github_list');
      assert.deepEqual(githubPending.accounts,[]);
      assert.equal(githubPending.operations[0].phase,'ready');
      assert.equal(githubPending.operations[0].user_id,'271');
      const githubConfirmation={...githubOperation,user_id:'271'};
      loseAcknowledgement='/connectors/github/confirm';
      await assert.rejects(access('github_confirm',githubConfirmation));
      assert.equal((await access('github_confirm',githubConfirmation)).phase,'confirmed');
      assert.deepEqual((await access('github_list')).accounts[0].installations,
        [{id:'333',account:'workbench',selection:'all',repository_count:null},
          {id:'334',account:'studio',selection:'selected',repository_count:1}]);
      const githubAccount=(await access('github_list')).accounts[0];
      assert.deepEqual(await access('github_repositories',{user_id:githubAccount.user_id,installation_id:'334',
        revision:githubAccount.revision,offset:0}),{repositories:['studio/script'],next_offset:null});
      const githubEnable={action:'enable',installation_id:null,expected_revision:null,operation_key:'4'.repeat(32)};
      loseAcknowledgement='/connectors/github/policy';
      await assert.rejects(access('github_policy',githubEnable));
      const githubEnabled=await access('github_policy',githubEnable);
      assert.equal(githubEnabled.enabled,true);
      const githubPolicy=(await access('github_list')).policy;
      assert.equal(githubPolicy.revision,githubEnabled.revision);
      assert.match(githubPolicy.public_handle,/^bot-[a-f0-9]{20}$/);
      await assert.rejects(access('github_policy',{action:'set_handle',installation_id:null,
        expected_revision:githubEnabled.revision,operation_key:'0'.repeat(32),handle:githubPolicy.public_handle}),
        {code:'invalid_input'});
      const githubAlias=await access('github_policy',{action:'set_handle',installation_id:null,
        expected_revision:githubEnabled.revision,operation_key:'8'.repeat(32),handle:'isolated-editor'});
      assert.equal(githubAlias.handle,'isolated-editor');
      assert.equal((await access('github_list')).policy.public_handle,githubPolicy.public_handle);
      assert.equal((await access('github_list')).policy.handle,'isolated-editor');
      const expectedBotChoice=(await access('github_list')).accounts[0].default_choices[0];
      assert.equal(expectedBotChoice.id,botId);
      assert.equal(expectedBotChoice.name,'隔离 Bot');
      const githubDefault={operation_key:'6'.repeat(32),user_id:githubAccount.user_id,
        link_revision:githubAccount.revision,expected_revision:null,target_bot_id:botId};
      loseAcknowledgement='/connectors/github/default';
      await assert.rejects(access('github_default',githubDefault));
      assert.equal((await access('github_default',githubDefault)).bot_id,botId);
      const memberDirectory=await access('github_members',{installation_id:'334',query:'reader'});
      assert.deepEqual(memberDirectory.match,{user_id:'501',login:'Reader',revision:null});
      const githubMember={user_id:memberDirectory.match.user_id,login:memberDirectory.match.login,
        installation_id:'334',policy_revision:memberDirectory.policy_revision,
        expected_revision:null,operation_key:'7'.repeat(32)};
      loseAcknowledgement='/installations/334/members';
      await assert.rejects(access('github_member',githubMember));
      assert.equal((await access('github_member',githubMember)).login,'Reader');
      assert.equal((await access('github_members',{installation_id:'334',query:null})).members.length,1);
      const githubDeliveryId=await sha(JSON.stringify(['100','402','issue_comment','772']));
      const githubLocal=(method,delivery_id)=>core.request('local_settings/host',{
        method:'bot_github_delivery',input:{method,...(delivery_id?{delivery_id}:{})}
      });
      const githubHost=(await first(db,'SELECT host_key FROM github_bot_policy_operations WHERE bot_id=? ORDER BY sequence DESC',botId)).host_key;
      await run(db,'INSERT INTO github_comment_deliveries (id,delivery_id,app_id,client_id,installation_id,'+
        'repository_id,repository,thread_number,event_type,comment_id,sender_id,owner,bot_id,host_key,policy_revision,'+
        'link_revision,message_box,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,unixepoch()+300)',
      githubDeliveryId,randomUUID(),'100','fixture-github','334','402','studio/script',17,'issue_comment','772','271',
      session.account_ref,botId,githubHost,githubAlias.revision,githubAccount.revision,
      await seal('请核对隔离稿件。',f.env.HETU_CLOUD_ENCRYPTION_KEY));
      const githubQueue=await githubLocal('list');
      assert.equal(githubQueue.deliveries[0].reference.id,githubDeliveryId);
      assert.equal(githubQueue.deliveries[0].text,undefined);
      loseAcknowledgement='/github-deliveries/'+githubDeliveryId+'/claim';
      await assert.rejects(githubLocal('claim',githubDeliveryId));
      loseAcknowledgement='/github-deliveries/'+githubDeliveryId+'/received';
      await assert.rejects(githubLocal('claim',githubDeliveryId));
      assert.equal((await githubLocal('get',githubDeliveryId)).received_at,null);
      await core.close();
      core=await openCore();
      assert.equal((await githubLocal('pending')).deliveries[0].id,githubDeliveryId);
      const githubReceipt=await githubLocal('claim',githubDeliveryId);
      assert.equal(githubReceipt.reference.comment_id,'772');
      assert.ok(githubReceipt.received_at);
      assert.equal(githubReceipt.text,undefined);
      assert.deepEqual(await githubLocal('authorize',githubDeliveryId),{id:githubDeliveryId,authorized:true,text:'请核对隔离稿件。'});
      const replyDeliveryId=await sha(JSON.stringify(['100','402','pull_request_review_comment','773']));
      await run(db,'INSERT INTO github_comment_deliveries (id,delivery_id,app_id,client_id,installation_id,'+
        'repository_id,repository,thread_number,event_type,comment_id,sender_id,owner,bot_id,host_key,policy_revision,'+
        'link_revision,message_box,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,unixepoch()+300)',
      replyDeliveryId,randomUUID(),'100','fixture-github','334','402','studio/script',17,'pull_request_review_comment','773','271',
      session.account_ref,botId,githubHost,githubAlias.revision,githubAccount.revision,
      await seal('请回看原行。',f.env.HETU_CLOUD_ENCRYPTION_KEY));
      assert.ok((await githubLocal('claim',replyDeliveryId)).received_at);
      const githubAppKey=Buffer.from(await crypto.subtle.exportKey('pkcs8',privateKey)).toString('base64');
      f.env.HETU_GITHUB_APP_PRIVATE_KEY='-----BEGIN PRIVATE KEY-----\n'+githubAppKey+'\n-----END PRIVATE KEY-----';
      const earlierGithub=f.state.github;
      let originalReply,githubPosts=0;
      const pullRequestUrl='https://api.github.com/repos/studio/script/pulls/17';
      f.state.github=(url,options)=>{
        if(url.pathname==='/app/installations/334/access_tokens')return response({token:'ghs_isolatedfixture'},201);
        if(url.pathname==='/repos/studio/script')return response({id:402,full_name:'studio/script'});
        if(url.pathname==='/repos/studio/script/pulls/comments/773')
          return response({id:773,user:{id:271},pull_request_url:pullRequestUrl});
        if(url.pathname==='/repos/studio/script/pulls/17/comments/773/replies'){
          githubPosts++;
          originalReply={id:2100,user:{type:'Bot',login:'hetu-fixture[bot]'},pull_request_url:pullRequestUrl,
            in_reply_to_id:773,body:JSON.parse(options.body).body};
          throw new Error('GitHub fixture post response lost');
        }
        if(url.pathname==='/repos/studio/script/pulls/17/comments')return response(originalReply?[originalReply]:[]);
        return earlierGithub(url,options);
      };
      const githubAnswer=()=>core.request('local_settings/host',{method:'bot_github_delivery',
        input:{method:'reply',delivery_id:replyDeliveryId,text:'原行复核结束。'}});
      loseAcknowledgement='/github-deliveries/'+replyDeliveryId+'/reply';
      await assert.rejects(githubAnswer());
      await core.close();
      core=await openCore();
      const githubReplyReceipt=await githubLocal('reply-status',replyDeliveryId);
      assert.deepEqual(githubReplyReceipt,{id:replyDeliveryId,state:'posted',comment_id:'2100'});
      assert.deepEqual(await githubAnswer(),githubReplyReceipt);
      assert.equal(githubPosts,1);
      assert.equal((await githubLocal('get',replyDeliveryId)).outcome,'posted');
      const excludeGitHubInstallation=()=>access('github_policy',{action:'remove_installation',installation_id:'334',
        expected_revision:githubAlias.revision,operation_key:'5'.repeat(32)});
      let githubExclude;
      let revokedGitHubId=githubDeliveryId;
      if (process.env.HETU_TEST_GITHUB_DESKTOP) {
        const {AgentSessions}=await import('../../desktop/src/main/agent/session-manager.ts');
        const {GitHubBotService}=await import('../../desktop/src/main/github-bot-service.ts');
        const {prepareCodexModelEngine}=await import('../../desktop/tests/fixtures/codex-model-engine.ts');
        const issueUrl='https://api.github.com/repos/studio/script/issues/17';
        const prompts=new Map([['772','请核对隔离稿件。']]);
        const insert=async(comment,prompt,reviewRoot)=>{
          prompts.set(comment,prompt);
          const event=reviewRoot?'pull_request_review_comment':'issue_comment';
          const id=await sha(JSON.stringify(['100','402',event,comment]));
          await run(db,'INSERT INTO github_comment_deliveries (id,delivery_id,app_id,client_id,installation_id,'+
            'repository_id,repository,thread_number,event_type,comment_id,sender_id,owner,bot_id,host_key,policy_revision,'+
            'link_revision,message_box,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,unixepoch()+300)',
          id,randomUUID(),'100','fixture-github','334','402','studio/script',17,event,comment,'271',
          session.account_ref,botId,githubHost,githubAlias.revision,githubAccount.revision,
          await seal(prompt,f.env.HETU_CLOUD_ENCRYPTION_KEY));
          if(reviewRoot)await run(db,'INSERT INTO github_comment_review_threads VALUES(?,?)',id,reviewRoot);
          return id;
        };
        const replies=[];
        let showReplies=false;
        const beforeDesktopGithub=f.state.github;
        f.state.github=(url,options)=>{
          const comment=url.pathname.match(/^\/repos\/studio\/script\/issues\/comments\/(\d+)$/)?.[1];
          if(comment && prompts.has(comment))return response({id:Number(comment),user:{id:271},issue_url:issueUrl});
          const review=url.pathname.match(/^\/repos\/studio\/script\/pulls\/comments\/(780|781)$/)?.[1];
          if(review)return response({id:Number(review),user:{id:271},pull_request_url:pullRequestUrl,
            ...(review==='781'?{in_reply_to_id:780}:{})});
          const inline=url.pathname==='/repos/studio/script/pulls/17/comments/780/replies';
          if(inline||url.pathname==='/repos/studio/script/issues/17/comments'){
            if(options.method==='POST'){
              const posted={id:2200+replies.length,user:{type:'Bot',login:'hetu-fixture[bot]'},
                ...(inline?{pull_request_url:pullRequestUrl,in_reply_to_id:780}:{issue_url:issueUrl}),
                body:JSON.parse(options.body).body};
              replies.push(posted);
              if(!showReplies)throw Error('GitHub 桌面测试回复已写入，回执丢失');
              return response(posted,201);
            }
            return response(showReplies?replies:[]);
          }
          return beforeDesktopGithub(url,options);
        };
        const profile=path.join(root,'github-desktop');
        await mkdir(profile);
        const engine=await prepareCodexModelEngine(profile);
        const control=path.join(profile,'control.json');
        const oldCodex=process.env.HETU_CODEX_BIN;
        process.env.HETU_CODEX_BIN=engine.binary;
        const settings={skip_initial_retry:true,record_full_params:true,persist_native_turns:true};
        let sessions,service;
        const start=()=>{
          sessions=new AgentSessions({profile,emit:()=>assert.fail('GitHub 会话进入公开桌面事件')});
          service=new GitHubBotService({profile,sessions:async()=>sessions,
            allowed:work=>JSON.stringify(work)===JSON.stringify(seeded.work_ref),
            request:input=>core.request('local_settings/host',{method:'bot_github_delivery',input}),
            bot:bot_id=>core.request('local_settings/host',{method:'bots',input:{method:'get',bot_id}})});
        };
        const wire=async()=>(await readFile(engine.wire,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
        const until=async(predicate)=>{
          for(let attempt=0;attempt<60;attempt++){
            await service.tick();
            if(await predicate())return;
            await new Promise(resolve=>setTimeout(resolve,25));
          }
          assert.fail('原 GitHub 桌面轮次尚未结算');
        };
        try {
          start();
          await writeFile(control,JSON.stringify(settings));
          await service.tick();
          const [firstTurn]=(await wire()).filter(row=>row.method==='turn/start');
          assert.ok(firstTurn?.threadId);
          assert.equal(firstTurn.sandboxPolicy.type,'readOnly');
          assert.match(firstTurn.input[0].text,/请核对隔离稿件。/);
          const launch=(await wire()).find(row=>row.method==='thread/start');
          assert.match(launch.developerInstructions,/原 GitHub 会话/);
          assert.equal(launch.params.config['features.shell_tool'],false);
          assert.equal(launch.params.config.web_search,'disabled');

          const secondId=await insert('774','在同一个工单继续。');
          await service.tick();
          assert.equal((await wire()).filter(row=>row.method==='turn/start').length,1);
          await writeFile(control,JSON.stringify({...settings,action:'complete',
            answer_text:'初次核对完成',answer_phase:'final_answer'}));
          await until(()=>replies.length===1);
          assert.equal((await githubLocal('reply-status',githubDeliveryId)).state,'unknown');
          await service.close();
          await sessions.detachAll();
          await core.close();
          core=await openCore();
          start();
          showReplies=true;
          await until(async()=>(await githubLocal('get',githubDeliveryId)).outcome==='posted');
          await until(async()=>(await wire()).filter(row=>row.method==='turn/start').length===2);
          const [original,continuation]=(await wire()).filter(row=>row.method==='turn/start');
          assert.equal(continuation.threadId,original.threadId);
          assert.match(continuation.input[0].text,/在同一个工单继续。/);
          await writeFile(control,JSON.stringify({...settings,action:'complete',
            answer_text:'同一工单续接完成',answer_phase:'final_answer'}));
          await until(async()=>(await githubLocal('get',secondId)).outcome==='posted');
          assert.equal(replies.length,2);
          assert.match(replies[0].body,/初次核对完成$/);
          assert.match(replies[1].body,/同一工单续接完成$/);
          const rootId=await insert('780','核对原行内评论。','780');
          await until(async()=>(await wire()).filter(row=>row.method==='turn/start').length===3);
          const firstReview=(await wire()).filter(row=>row.method==='turn/start').at(-1);
          assert.notEqual(firstReview.threadId,original.threadId);
          assert.match(firstReview.input[0].text,/核对原行内评论。/);
          await writeFile(control,JSON.stringify({...settings,action:'complete',action_thread_id:firstReview.threadId,
            answer_text:'原行完成',answer_phase:'final_answer'}));
          await until(async()=>(await githubLocal('get',rootId)).outcome==='posted');
          const nestedId=await insert('781','继续同一行内线程。','780');
          await until(async()=>(await wire()).filter(row=>row.method==='turn/start').length===4);
          const nestedReview=(await wire()).filter(row=>row.method==='turn/start').at(-1);
          assert.equal(nestedReview.threadId,firstReview.threadId);
          assert.match(nestedReview.input[0].text,/继续同一行内线程。/);
          await writeFile(control,JSON.stringify({...settings,action:'complete',action_thread_id:nestedReview.threadId,
            answer_text:'原行续接完成',answer_phase:'final_answer'}));
          await until(async()=>(await githubLocal('get',nestedId)).outcome==='posted');
          assert.deepEqual(replies.slice(2).map(row=>row.in_reply_to_id),[780,780]);
          revokedGitHubId=await insert('775','撤权后不得送入原模型。');
          await githubLocal('claim',revokedGitHubId);
          githubExclude=await excludeGitHubInstallation();
          await until(async()=>(await githubLocal('get',revokedGitHubId)).outcome==='revoked');
          assert.equal((await wire()).filter(row=>row.method==='turn/start').length,4);
          assert.equal(replies.length,4);
        } finally {
          await service?.close();
          await sessions?.detachAll();
          if(oldCodex===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=oldCodex;
          f.state.github=beforeDesktopGithub;
        }
      }
      githubExclude??=await excludeGitHubInstallation();
      assert.deepEqual(githubExclude.excluded_installations,['334']);
      await assert.rejects(githubLocal('authorize',revokedGitHubId),{code:'not_found'});
      const finishedGitHub=await core.request('local_settings/host',{method:'bot_github_delivery',
        input:{method:'finish',delivery_id:revokedGitHubId,outcome:'revoked'}});
      assert.equal(finishedGitHub.outcome,'revoked');
      assert.deepEqual(await githubLocal('pending'),{deliveries:[]});
      const githubUnlink={operation_key:'2'.repeat(32),user_id:githubAccount.user_id,revision:githubAccount.revision};
      loseAcknowledgement='/connectors/github/unlink';
      await assert.rejects(access('github_unlink',githubUnlink));
      const githubRemoval=await access('github_unlink',githubUnlink);
      assert.equal(githubRemoval.user_id,githubAccount.user_id);
      assert.deepEqual((await access('github_list')).accounts,[]);
      assert.equal((await access('github_default',githubDefault)).bot_id,botId);
      assert.deepEqual(await access('linear_list'),{configured:false,operations:[],workspaces:[]});
      f.env.HETU_LINEAR_CLIENT_ID='fixture-client';
      f.env.HETU_LINEAR_CLIENT_SECRET='fixture-secret';
      const linearOperation={operation_key:'1'.repeat(32)};
      const linearStart=await access('linear_connect',linearOperation);
      assert.deepEqual(await access('linear_connect',linearOperation),linearStart);
      const linearUrl=new URL(linearStart.authorization_url);
      assert.equal(linearUrl.origin,'https://linear.app');
      const refusedLinear=await f.req('/connectors/linear/callback?'+new URLSearchParams({
        state:linearUrl.searchParams.get('state'),error:'access_denied'
      }));
      assert.equal(refusedLinear.status,200);
      assert.deepEqual(await access('linear_connect',linearOperation),
        {...linearOperation,actor:'user',workspace_id:null,phase:'refused'});
      const linearWorkspace='12345678-0000-4000-8000-000000000011';
      const linearUser='12345678-0000-4000-8000-000000000012';
      const linearApp='12345678-0000-4000-8000-000000000013';
      await run(db,'INSERT INTO linear_workspace_links VALUES (?,?,?,?,?,?)',
        session.account_ref,linearWorkspace,'隔离 Linear','linear-fixture',linearUser,'隔离账号');
      await run(db,'INSERT INTO linear_app_installations VALUES (?,?,?,?,unixepoch())',
        'fixture-client',linearWorkspace,linearApp,await seal({
          client_id:'fixture-client',workspace_id:linearWorkspace,app_user_id:linearApp,
          access_token:'fixture-linear-access',expires_at:Math.floor(Date.now()/1000)+600
        },f.env.HETU_CLOUD_ENCRYPTION_KEY));
      const originalLinear={workspace_id:linearWorkspace,action:'enable',operation_key:'2'.repeat(32),expected_revision:null};
      const enabledLinear=await access('linear_policy',originalLinear);
      assert.equal(enabledLinear.enabled,true);
      const defaultLinear=await access('linear_policy',{...originalLinear,action:'set_default',
        operation_key:'3'.repeat(32),expected_revision:enabledLinear.revision});
      assert.equal(defaultLinear.default_bot_id,botId);
      assert.equal(defaultLinear.host_bound,true);
      assert.deepEqual(await access('linear_policy',originalLinear),enabledLinear);
      const nameInput={...originalLinear,action:'set_handle',operation_key:'1'.repeat(32),
        expected_revision:defaultLinear.revision,handle:'scene-reviewer'};
      const namedLinear=await access('linear_policy',nameInput);
      assert.equal(namedLinear.handle,'scene-reviewer');
      assert.deepEqual(await access('linear_policy',nameInput),namedLinear);
      const [linearWorkspaceView]=(await access('linear_list')).workspaces;
      assert.equal(linearWorkspaceView.default_bot_id,botId);
      assert.equal(linearWorkspaceView.handle,'scene-reviewer');
      const linearSecret='fixture-linear-webhook-key', linearSession=randomUUID(), linearComment=randomUUID();
      f.env.HETU_LINEAR_WEBHOOK_SECRET=linearSecret;
      const linearEvent={type:'AgentSessionEvent',action:'created',oauthClientId:'fixture-client',
        organizationId:linearWorkspace,appUserId:linearApp,webhookTimestamp:Date.now(),promptContext:'读取隔离场次说明。',
        agentSession:{id:linearSession,organizationId:linearWorkspace,appUserId:linearApp,
          commentId:linearComment,comment:{id:linearComment,userId:linearUser,body:'@Hetu scene-reviewer'},
          creatorId:linearUser,creator:{id:linearUser},createdAt:new Date().toISOString()}};
      const submitLinear=async event=>{
        const text=JSON.stringify({...event,webhookTimestamp:Date.now()});
        const result=await handle(new Request(origin+'/api/hetu/connectors/linear/events',{
          method:'POST',headers:{'content-type':'application/json',
            'linear-signature':createHmac('sha256',linearSecret).update(text).digest('hex')},
          body:text}),f.env);
        assert.equal(result.status,200);
      };
      await submitLinear(linearEvent);
      const linearDelivery=(method,input={})=>core.request('local_settings/host',
        {method:'bot_linear_delivery',input:{method,...input}});
      const linearReady=(await linearDelivery('list')).deliveries;
      assert.equal(linearReady.length,1);
      assert.equal(linearReady[0].reference.session_id,linearSession);
      assert.deepEqual(linearReady[0].work_ref,seeded.work_ref);
      assert.equal(linearReady[0].reference.text,undefined);
      const delivery_id=linearReady[0].reference.id;
      loseAcknowledgement='/linear-deliveries/'+delivery_id+'/claim';
      await assert.rejects(linearDelivery('claim',{delivery_id}),{code:'hetu.site_unavailable'});
      const acceptedLinear=()=>linearDelivery('claim',{delivery_id});
      loseAcknowledgement='/linear-deliveries/'+delivery_id+'/received';
      await assert.rejects(acceptedLinear(),{code:'hetu.site_unavailable'});
      const persistedLinear=await linearDelivery('get',{delivery_id});
      assert.equal(persistedLinear.text,'读取隔离场次说明。');
      assert.equal(persistedLinear.received_at,null);
      await core.close();
      core=await openCore();
      const recoveredLinear=await acceptedLinear();
      assert.ok(recoveredLinear.received_at);
      assert.equal(recoveredLinear.reference.id,delivery_id);
      assert.deepEqual(await linearDelivery('authorize',{delivery_id}),{id:delivery_id,authorized:true});
      const linearReplies=new Map();
      let hideLinearReply=true;
      f.state.linear=async (url,options)=>{
        assert.equal(url.pathname,'/graphql');
        assert.equal(options.headers.authorization,'Bearer fixture-linear-access');
        const {query,variables}=JSON.parse(options.body);
        if(query.includes('mutation HetuLinearReply')){
          const {id,agentSessionId,content}=variables.input;
          assert.equal(agentSessionId,linearSession);
          assert.equal(content.type,'response');
          assert.ok(!linearReplies.has(id));
          const activity={id,user:{id:linearApp},agentSession:{id:linearSession,
            appUser:{id:linearApp,organization:{id:linearWorkspace}}},
            content:{__typename:'AgentActivityResponseContent',body:content.body}};
          linearReplies.set(id,activity);
          if(hideLinearReply)throw Error('Linear 原活动已写入，回执丢失');
          return response({data:{agentActivityCreate:{success:true,agentActivity:activity}}});
        }
        assert.match(query,/agentActivity\(id:\$id\)/);
        return response({data:{agentActivity:hideLinearReply?null:linearReplies.get(variables.id)}});
      };
      assert.deepEqual((await linearDelivery('pending')).deliveries.map(row=>row.id),[delivery_id]);
      const replyInput={delivery_id,kind:'response',text:'核对了隔离场次。'};
      assert.equal((await linearDelivery('reply',replyInput)).state,'unknown');
      assert.equal((await linearDelivery('reply-status',{delivery_id})).state,'unknown');
      assert.equal(linearReplies.size,1);
      await core.close();
      core=await openCore();
      hideLinearReply=false;
      const [activityId]=linearReplies.keys();
      assert.deepEqual(await linearDelivery('reply-status',{delivery_id}),
        {id:delivery_id,state:'posted',activity_id:activityId});
      assert.deepEqual((await linearDelivery('pending')).deliveries,[]);
      assert.equal((await linearDelivery('get',{delivery_id})).reply_activity_id,activityId);
      assert.equal(linearReplies.size,1);

      const activity=async (signal, text='继续核对隔离场次。')=>{
        const id=randomUUID();
        await submitLinear({...linearEvent,action:'prompted',agentActivity:{id,agentSessionId:linearSession,
          userId:linearUser,user:{id:linearUser},createdAt:new Date().toISOString(),
          signal,content:{type:'prompt',body:text}}});
        return (await linearDelivery('list')).deliveries.find(row=>row.reference.activity_id===id).reference.id;
      };
      const beforeUnlink=await activity();
      await linearDelivery('claim',{delivery_id:beforeUnlink});
      if (process.env.HETU_TEST_SLACK_DESKTOP) {
        const {AgentSessions}=await import('../../desktop/src/main/agent/session-manager.ts');
        const {LinearBotService}=await import('../../desktop/src/main/linear-bot-service.ts');
        const {prepareCodexModelEngine}=await import('../../desktop/tests/fixtures/codex-model-engine.ts');
        const profile=path.join(root,'linear-desktop');
        await mkdir(profile);
        const engine=await prepareCodexModelEngine(profile);
        const control=path.join(profile,'control.json');
        const oldCodex=process.env.HETU_CODEX_BIN;
        process.env.HETU_CODEX_BIN=engine.binary;
        const sessions=new AgentSessions({profile,emit:()=>assert.fail('Linear 会话进入公开桌面事件')});
        const service=new LinearBotService({profile,sessions:async()=>sessions,
          allowed:work=>JSON.stringify(work)===JSON.stringify(seeded.work_ref),
          request:({method,...input})=>linearDelivery(method,input),
          bot:bot_id=>core.request('local_settings/host',{method:'bots',input:{method:'get',bot_id}})});
        const wire=async()=>(await readFile(engine.wire,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
        const wait=async(check)=>{
          for(let attempt=0;attempt<60;attempt++){
            await service.tick();
            if(await check())return;
            await new Promise(resolve=>setTimeout(resolve,25));
          }
          assert.fail('原 Linear 轮次尚未结算');
        };
        try {
          await writeFile(control,JSON.stringify({skip_initial_retry:true,record_full_params:true,goal_interrupt_complete:true}));
          await service.tick();
          const [running]= (await wire()).filter(row=>row.method==='turn/start');
          assert.ok(running?.threadId);
          assert.equal(running.sandboxPolicy.type,'readOnly');
          const stop=await activity('stop','');
          await wait(async()=>(await linearDelivery('get',{delivery_id:stop})).outcome==='stopped');
          const interrupts=(await wire()).filter(row=>row.method==='turn/interrupt');
          assert.equal(interrupts.length,1);
          assert.deepEqual(interrupts[0].params,{threadId:running.threadId,turnId:'turn-1'});
          assert.equal((await linearDelivery('get',{delivery_id:beforeUnlink})).outcome,'stopped');
          assert.equal(linearReplies.size,1);
          const continuation=await activity(undefined,'在原会话继续。');
          await service.tick();
          await writeFile(control,JSON.stringify({skip_initial_retry:true,record_full_params:true,
            action:'complete',answer_text:'在原会话继续回复',answer_phase:'final_answer'}));
          await wait(async()=>(await linearDelivery('get',{delivery_id:continuation})).outcome==='posted');
          const starts=(await wire()).filter(row=>row.method==='turn/start');
          assert.equal(starts.length,2);
          assert.equal(starts[1].threadId,running.threadId);
          assert.equal(linearReplies.size,2);
        } finally {
          await service.close();
          await sessions.detachAll();
          if(oldCodex===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=oldCodex;
        }
      }
      const revokedLinear=await activity();
      await linearDelivery('claim',{delivery_id:revokedLinear});
      const linearGuest='12345678-0000-4000-8000-000000000014';
      f.state.linear=async (url,options)=>{
        assert.equal(url.pathname,'/graphql');
        assert.equal(options.headers.authorization,'Bearer fixture-linear-access');
        assert.match(JSON.parse(options.body).query,/HetuLinearMembers/);
        return response({data:{viewer:{id:linearApp,app:true},organization:{id:linearWorkspace},
          users:{nodes:[{id:linearGuest,displayName:'原工作区访客',active:true,app:false,guest:true}],
            pageInfo:{hasNextPage:false,endCursor:null}}}});
      };
      const memberPage=await access('linear_members',{workspace_id:linearWorkspace,query:'访客',cursor:null});
      assert.deepEqual(memberPage.members,[{id:linearGuest,name:'原工作区访客',guest:true}]);
      const grantLinear=await access('linear_policy',{...originalLinear,action:'grant',
        operation_key:'4'.repeat(32),member_id:linearGuest,expected_revision:namedLinear.revision});
      assert.deepEqual(grantLinear.members,memberPage.members);
      const unlinkLinear={...originalLinear,action:'unlink',operation_key:'5'.repeat(32),expected_revision:grantLinear.revision};
      const unlinkedLinear=await access('linear_policy',unlinkLinear);
      assert.deepEqual(await access('linear_policy',unlinkLinear),unlinkedLinear);
      assert.deepEqual((await access('linear_list')).workspaces,[]);
      await assert.rejects(linearDelivery('authorize',{delivery_id:revokedLinear}),{code:'not_found'});
      const signingSecret='fixture-slack-signing-secret';
      Object.assign(f.env,{HETU_SLACK_APP_ID:'ATESTAPP',HETU_SLACK_CLIENT_ID:'123.456',
        HETU_SLACK_CLIENT_SECRET:'fixture-slack-client-secret',HETU_SLACK_SIGNING_SECRET:signingSecret});
      const authorization=await access('slack_connect');
      const approval=new URL(authorization.authorization_url);
      const callback='/connectors/slack/callback?'+new URLSearchParams({state:approval.searchParams.get('state'),code:'test-code'});
      assert.equal((await f.req(callback)).status,200);
      const {connectors:[connector]}=await access('slack_list');
      const submitApplication=async (trigger, appId='ATESTAPP', secret=signingSecret, key=connector.id, person='UAPPLICANT')=>{
        const form=new URLSearchParams({api_app_id:appId,team_id:'TWORKSPACE',user_id:person,
          command:'/hetu-access',text:key,trigger_id:trigger}).toString();
        const time=String(Math.floor(Date.now()/1000));
        const signature='v0='+createHmac('sha256',secret).update(`v0:${time}:${form}`).digest('hex');
        const received=await handle(new Request(origin+'/api/hetu/connectors/slack/access',{method:'POST',body:form,
          headers:{'content-type':'application/x-www-form-urlencoded','x-slack-request-timestamp':time,'x-slack-signature':signature}}),f.env);
        return received.status;
      };
      assert.equal(await submitApplication('integration-trigger'),200);
      const {requests:[request]}=await access('list');
      const inbox=await core.request('local_settings/host',{method:'bot_access',input:{method:'inbox'}});
      assert.equal(inbox.requests.length,1);
      assert.deepEqual(inbox.requests[0].request,request);
      assert.deepEqual(inbox.requests[0].work_ref,seeded.work_ref);
      assert.equal(inbox.requests[0].bot_name,'隔离 Bot');
      assert.equal((await access('get',{request_id:request.id})).request.decision,null);
      loseAcknowledgement='/applied?';
      await assert.rejects(access('decide',{request_id:request.id,decision:'granted'}),{code:'hetu.site_unavailable'});
      const result=await access('resume',{request_id:request.id});
      assert.equal(result.request.decision,'granted');
      assert.ok(result.request.applied_at);
      assert.deepEqual((await access('list')).requests,[]);
      assert.deepEqual((await core.request('local_settings/host',{method:'bot_access',input:{method:'inbox'}})).requests,[]);
      assert.deepEqual(await access('resume',{request_id:request.id}),result);
      assert.deepEqual((await access('members')).members,[result.request]);
      loseAcknowledgement='/revoke?';
      await assert.rejects(access('revoke',{request_id:request.id}),{code:'hetu.site_unavailable'});
      const revoked=await access('get',{request_id:request.id});
      assert.ok(revoked.request.revoked_at);
      assert.deepEqual(await access('resume',{request_id:request.id}),revoked);
      assert.deepEqual((await access('members')).members,[]);

      await submitApplication('revoke-during-application');
      const {requests:[inFlight]}=await access('list');
      revokeOnApply=true;
      const interrupted=await access('decide',{request_id:inFlight.id,decision:'granted'});
      assert.ok(interrupted.request.revoked_at);
      assert.equal(interrupted.request.applied_at,null);
      assert.deepEqual(await access('resume',{request_id:inFlight.id}),interrupted);

      await submitApplication('new-after-revocations');
      const {requests:[replacement]}=await access('list');
      const renewed=await access('decide',{request_id:replacement.id,decision:'granted'});
      assert.ok(renewed.request.applied_at);
      assert.deepEqual(await access('revoke',{request_id:request.id}),revoked);
      assert.deepEqual((await access('members')).members,[renewed.request]);
      for(const entry of [revoked.request,interrupted.request]){
        const receipt=JSON.parse(await readFile(path.join(collaboration,'bots','access-revocations',botId,entry.id+'.json'),'utf8'));
        assert.equal(receipt.revoked_at,entry.revoked_at);
        assert.equal(receipt.connection.account_ref,session.account_ref);
      }
      const app={owner:session.account_ref,bot_id:botId,workspace_id:'TWORKSPACE',workspace_name:'测试工作区',
        app_id:'AHTTPSAPP',client_id:'333.789',client_secret:'fixture-dedicated-client-secret',
        signing_secret:'fixture-dedicated-signing-secret'};
      f.state.dedicatedSlack=app;
      f.env.HETU_SLACK_BOT_APPS=JSON.stringify([app]);
      const beforeUpgrade=await access('slack_list');
      assert.deepEqual(beforeUpgrade.install_options,[{workspace_id:app.workspace_id,workspace_name:app.workspace_name,installed:false}]);
      await assert.rejects(access('slack_connect',{workspace_id:'TWRONG'}),{code:'not_found'});
      const direct=new URL((await access('slack_connect',{workspace_id:app.workspace_id})).authorization_url);
      assert.equal(direct.searchParams.get('team'),app.workspace_id);
      assert.equal((await f.req('/connectors/slack/callback?'+new URLSearchParams({state:direct.searchParams.get('state'),code:'test-code'}))).status,200);
      const upgraded=await access('slack_list');
      assert.deepEqual(upgraded,{connectors:beforeUpgrade.connectors,install_options:[{...beforeUpgrade.install_options[0],installed:true}]});
      assert.deepEqual((await access('members')).members,[renewed.request]);

      const hostDelivery=(method,input={})=>core.request('local_settings/host',{method:'bot_slack_delivery',input:{method,...input}});
      const sendSlackEvent=async(eventId,event,eventTime=Math.floor(Date.now()/1000))=>{
        const raw=JSON.stringify({type:'event_callback',api_app_id:app.app_id,team_id:app.workspace_id,event_time:eventTime,
          event_id:eventId,event});
        const time=String(Math.floor(Date.now()/1000));
        const signature='v0='+createHmac('sha256',app.signing_secret).update(`v0:${time}:${raw}`).digest('hex');
        const result=await handle(new Request(origin+'/api/hetu/connectors/slack/events/'+app.app_id,{method:'POST',body:raw,
          headers:{'content-type':'application/json','x-slack-request-timestamp':time,'x-slack-signature':signature}}),f.env);
        assert.equal(result.status,200);
      };
      const ask=async(eventId,age=0)=>{
        const eventTime=Math.floor(Date.now()/1000)-age;
        await sendSlackEvent(eventId,{type:'app_mention',user:'UAPPLICANT',channel:'CCHANNEL',ts:eventTime+'.100000',
          thread_ts:eventTime+'.000010',text:'<@UDEDICATED> 原线程问题'},eventTime);
        return {id:await sha(JSON.stringify([app.app_id,eventId])),threadTs:eventTime+'.000010'};
      };
      const {id,threadTs}=await ask('EvORIGINAL');
      const aged=await ask('EvEXPIRED',301);
      const queue=await hostDelivery('list');
      assert.deepEqual(queue.deliveries.map(delivery=>delivery.id),[id]);
      assert.deepEqual(queue.deliveries[0].work_ref,seeded.work_ref);
      assert.equal(queue.deliveries[0].message,undefined);
      assert.equal(queue.deliveries[0].connector_id,undefined);
      await assert.rejects(hostDelivery('claim',{delivery_id:aged.id}),{code:'not_found'});
      const otherDevice=await f.connect();
      assert.equal((await f.req('/slack-deliveries',{method:'POST',token:otherDevice.token,body:{proof:lastListProof}})).status,403);
      const otherHost=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']);
      const publicKey=b64(await crypto.subtle.exportKey('raw',otherHost.publicKey));
      const signHost=async(action,target)=>{
        const nonce=randomUUID().replaceAll('-',''), signedAt=Math.floor(Date.now()/1000);
        const data=['hetu-slack-host/v1',session.account_ref,action,target,publicKey,nonce,signedAt];
        const signature=b64(await crypto.subtle.sign('Ed25519',otherHost.privateKey,encoder.encode(JSON.stringify(data))));
        return {public_key:publicKey,nonce,signed_at:signedAt,signature};
      };
      const wrongClaim=await f.req('/slack-deliveries/'+id+'/claim',
        {method:'POST',token:otherDevice.token,body:{proof:await signHost('claim',id)}});
      assert.equal(wrongClaim.status,404);
      assert.ok(!(await wrongClaim.text()).includes('原线程问题'));
      const tampered=await signHost('claim',aged.id);
      assert.equal((await f.req('/slack-deliveries/'+id+'/claim',
        {method:'POST',token:otherDevice.token,body:{proof:tampered}})).status,403);
      assert.deepEqual(await(await f.req('/slack-deliveries',
        {method:'POST',token:otherDevice.token,body:{proof:await signHost('list',null)}})).json(),{deliveries:[]});

      loseAcknowledgement='/'+id+'/claim';
      await assert.rejects(hostDelivery('claim',{delivery_id:id}),{code:'hetu.site_unavailable'});
      const receiptRow=()=>first(db,'SELECT * FROM slack_delivery_receipts WHERE delivery_id=?',id);
      const firstClaim=await receiptRow();
      assert.ok(firstClaim.claimed_at);
      assert.equal(firstClaim.received_at,null);
      await core.close();
      await saveAccount(otherDevice.token);
      core=await openCore();
      loseAcknowledgement='/'+id+'/received';
      await assert.rejects(hostDelivery('claim',{delivery_id:id}),{code:'hetu.site_unavailable'});
      const stored=JSON.parse(await readFile(path.join(collaboration,'bots','slack-deliveries',id+'.json'),'utf8'));
      assert.equal(stored.delivery.message.thread_ts,threadTs);
      assert.equal(stored.received_at,null);
      assert.deepEqual(await hostDelivery('get',{delivery_id:id}),stored);
      await run(db,'DELETE FROM slack_question_deliveries WHERE id=?',id);
      const finished=await hostDelivery('claim',{delivery_id:id});
      assert.deepEqual(finished.delivery,stored.delivery);
      assert.deepEqual(await hostDelivery('get',{delivery_id:id}),finished);
      assert.equal(stored.delivery.reference.grant_id,replacement.id);
      assert.equal(stored.delivery.message.text,'原线程问题');
      assert.deepEqual({...await receiptRow()},{...firstClaim,received_at:finished.received_at});
      assert.deepEqual(await hostDelivery('list'),{deliveries:[]});

      assert.deepEqual(await hostDelivery('authorize',{delivery_id:id}),{id,authorized:true});
      assert.deepEqual(await hostDelivery('reply-status',{delivery_id:id}),{id,state:'none',message_ts:null});
      const answer={delivery_id:id,text:'原线程的答复 <@UOTHER> https://example.test'};
      loseAcknowledgement='/'+id+'/reply';
      await assert.rejects(hostDelivery('reply',answer),{code:'hetu.site_unavailable'});
      const posted={id,state:'posted',message_ts:'1796283200.000100'};
      assert.deepEqual(await hostDelivery('reply-status',{delivery_id:id}),posted);
      assert.deepEqual(await hostDelivery('reply',answer),posted);
      assert.equal(f.state.slackPosts.length,1);
      const firstAttempt=f.state.slackPosts[0].metadata.event_payload.attempt_ref;
      assert.match(firstAttempt,/^[a-f0-9]{64}$/);
      assert.deepEqual(f.state.slackPosts[0],{channel:'CCHANNEL',thread_ts:threadTs,text:answer.text,
        mrkdwn:false,unfurl_links:false,unfurl_media:false,
        metadata:{event_type:'hetu_bot_reply',event_payload:{delivery_id:id,attempt_ref:firstAttempt}}});
      await assert.rejects(hostDelivery('reply',{...answer,text:'另一份答复'}),{code:'operation_conflict'});
      await assert.rejects(hostDelivery('reply',{...answer,channel_id:'COTHER'}),{code:'invalid_input'});
      const forgedReply=await f.req('/slack-deliveries/'+id+'/reply',{method:'POST',token:otherDevice.token,
        body:{text:answer.text,proof:await signHost('reply',[id,await sha(answer.text)])}});
      assert.equal(forgedReply.status,404);
      assert.equal(f.state.slackPosts.length,1);

      const ambiguous=await ask('EvAMBIGUOUS');
      await hostDelivery('claim',{delivery_id:ambiguous.id});
      await run(db,'UPDATE slack_delivery_routes SET expires_at=0 WHERE delivery_id=?',ambiguous.id);
      await assert.rejects(hostDelivery('authorize',{delivery_id:ambiguous.id}),{code:'not_found'});
      f.state.lostSlackReply=true;
      const ambiguousAnswer={delivery_id:ambiguous.id,text:'提供方返回未知'};
      const unknown={id:ambiguous.id,state:'unknown',message_ts:null};
      assert.deepEqual(await hostDelivery('reply',ambiguousAnswer),unknown);
      f.state.lostSlackReply=false;
      assert.deepEqual(await hostDelivery('reply-status',{delivery_id:ambiguous.id}),unknown);
      assert.deepEqual(await hostDelivery('reply',ambiguousAnswer),unknown);
      assert.equal(f.state.slackPosts.length,2);
      const slackEvent={type:'message_metadata_posted',app_id:app.app_id,bot_id:'BDEDICATED',
        user_id:'UDEDICATED',channel_id:'CCHANNEL',metadata:f.state.slackPosts[1].metadata,
        message_ts:Math.floor(Date.now()/1000)+'.103100'};
      await sendSlackEvent('EvWRONGCHANNEL',{...slackEvent,channel_id:'COTHER'});
      await sendSlackEvent('EvWRONGAUTHOR',{...slackEvent,user_id:'UOTHER'});
      await sendSlackEvent('EvWRONGATTEMPT',{...slackEvent,metadata:{...slackEvent.metadata,event_payload:{
        delivery_id:ambiguous.id,attempt_ref:firstAttempt}}});
      assert.deepEqual(await hostDelivery('reply-status',{delivery_id:ambiguous.id}),unknown);
      await sendSlackEvent('EvPOSTRECEIPT',slackEvent);
      await sendSlackEvent('EvPOSTRECEIPT',slackEvent);
      const recoveredFromSlack={id:ambiguous.id,state:'posted',message_ts:slackEvent.message_ts};
      assert.deepEqual(await hostDelivery('reply-status',{delivery_id:ambiguous.id}),recoveredFromSlack);
      assert.deepEqual(await hostDelivery('reply',ambiguousAnswer),recoveredFromSlack);
      assert.equal(f.state.slackPosts.length,2);

      const refused=await ask('EvREFUSED');
      await hostDelivery('claim',{delivery_id:refused.id});
      f.state.refusedSlackReply=true;
      assert.deepEqual(await hostDelivery('reply',{delivery_id:refused.id,text:'提供方明确拒绝'}),
        {id:refused.id,state:'refused',message_ts:null});
      assert.equal(f.state.slackPosts.length,3);
      f.state.refusedSlackReply=false;

      if (process.env.HETU_TEST_SLACK_DESKTOP) {
        const {AgentSessions}=await import('../../desktop/src/main/agent/session-manager.ts');
        const {SlackBotService}=await import('../../desktop/src/main/slack-bot-service.ts');
        const {prepareCodexModelEngine}=await import('../../desktop/tests/fixtures/codex-model-engine.ts');
        const pending=await ask('EvDESKTOP');
        const profile=path.join(root,'desktop');
        await mkdir(profile);
        const engine=await prepareCodexModelEngine(profile);
        const control=path.join(profile,'control.json');
        const oldCodex=process.env.HETU_CODEX_BIN;
        process.env.HETU_CODEX_BIN=engine.binary;
        const sessions=new AgentSessions({profile,emit:()=>assert.fail('Slack 会话进入公开桌面事件')});
        const service=new SlackBotService({profile,sessions:async()=>sessions,
          allowed:work=>JSON.stringify(work)===JSON.stringify(seeded.work_ref),
          request:({method,...input})=>hostDelivery(method,input),
          bot:bot_id=>core.request('local_settings/host',{method:'bots',input:{method:'get',bot_id}})});
        try {
          await writeFile(control,JSON.stringify({skip_initial_retry:true,record_full_params:true}));
          await service.tick();
          const wire=async()=>(await readFile(engine.wire,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
          assert.equal((await wire()).filter(row=>row.method==='turn/start').length,1);
          await writeFile(control,JSON.stringify({skip_initial_retry:true,record_full_params:true,action:'complete',
            answer_text:'原 Bot 回应自动送入原 Slack 线程',answer_phase:'final_answer'}));
          for(let attempt=0;attempt<60&&f.state.slackPosts.length<4;attempt++){
            await service.tick();
            if(f.state.slackPosts.length<4)await new Promise(resolve=>setTimeout(resolve,25));
          }
          assert.equal(f.state.slackPosts.length,4);
          assert.equal(f.state.slackPosts[3].thread_ts,pending.threadTs);
          assert.equal(f.state.slackPosts[3].text,'原 Bot 回应自动送入原 Slack 线程');
          assert.equal((await hostDelivery('get',{delivery_id:pending.id})).outcome,'posted');
          await service.tick();
          assert.equal((await wire()).filter(row=>row.method==='turn/start').length,1);
          assert.equal(f.state.slackPosts.length,4);
        } finally {
          await service.close();
          await sessions.detachAll();
          if(oldCodex===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=oldCodex;
        }
      }
      const postsBeforeRevocation=f.state.slackPosts.length;
      const revokedBeforeClaim=await ask('EvREVOKEDWAITING');
      const revokedBeforeReply=await ask('EvREVOKEDREPLY');
      await hostDelivery('claim',{delivery_id:revokedBeforeReply.id});
      // A remote revoke can precede this host reading its local revocation record.
      const remoteRevoke=await f.req('/bot-access-requests/'+replacement.id+'/revoke?bot_id='+botId,
        {method:'POST',token:otherDevice.token});
      assert.equal(remoteRevoke.status,200);
      await assert.rejects(hostDelivery('authorize',{delivery_id:revokedBeforeReply.id}),{code:'not_found'});
      await assert.rejects(hostDelivery('reply',{delivery_id:revokedBeforeReply.id,text:'撤回后不能发布'}),{code:'not_found'});
      assert.equal(f.state.slackPosts.length,postsBeforeRevocation);
      await access('revoke',{request_id:replacement.id});
      await assert.rejects(hostDelivery('claim',{delivery_id:revokedBeforeClaim.id}),{code:'not_found'});
      await assert.rejects(hostDelivery('claim',{delivery_id:id}),{code:'forbidden'});
      await assert.rejects(hostDelivery('get',{delivery_id:id}),{code:'forbidden'});

      const managed={...app,workspace_id:'TMANAGED',workspace_name:'隔离自助安装',app_id:'AHTTPSMANAGED',client_id:'920.447'};
      f.state.dedicatedSlack=managed;
      const setupKey='9'.repeat(32);
      f.state.loseAppConfiguration=true;
      assert.deepEqual(await access('slack_setup',{operation_key:setupKey,refresh_token:'xoxe-fixture-core-refresh'}),
        {operation_key:setupKey,workspace_id:managed.workspace_id,state:'configuring'});
      assert.equal((await access('slack_list')).setup_operations[0].operation_key,setupKey);
      f.state.loseAppConfiguration=false;
      assert.equal((await access('slack_setup',{operation_key:setupKey})).state,'ready');
      const managedInstall=new URL((await access('slack_connect',{workspace_id:managed.workspace_id})).authorization_url);
      assert.equal(managedInstall.searchParams.get('team'),managed.workspace_id);
      assert.equal((await f.req('/connectors/slack/callback?'+new URLSearchParams({state:managedInstall.searchParams.get('state'),code:'test-code'}))).status,200);
      const managedList=await access('slack_list');
      assert.ok(managedList.install_options.some(row=>row.workspace_id===managed.workspace_id&&row.installed===true));
      assert.ok(!JSON.stringify(managedList).includes('fixture-dedicated'));

      f.state.dedicatedSlack=app;
      assert.equal(await submitApplication('before-detach',app.app_id,app.signing_secret),200);
      const before=(await access('list')).requests.find(row=>row.requester_id==='UAPPLICANT');
      await access('decide',{request_id:before.id,decision:'granted'});
      assert.equal(await submitApplication('before-detach-pending',app.app_id,app.signing_secret,connector.id,'UWAITING'),200);
      const waitingRequest=(await access('list')).requests.find(row=>row.requester_id==='UWAITING');
      const beforeDetach=await ask('EvCLAIMDETACH');
      const queuedDetach=await ask('EvQUEUEDETACH');
      assert.ok((await hostDelivery('claim',{delivery_id:beforeDetach.id})).received_at);
      const preDetachInstall=new URL((await access('slack_connect',{workspace_id:app.workspace_id})).authorization_url);
      const callbackFor=url=>'/connectors/slack/callback?'+new URLSearchParams({state:url.searchParams.get('state'),code:'test-code'});
      const exchanging=Promise.withResolvers(), resumeExchange=Promise.withResolvers();
      f.state.holdSlackExchange=async()=>{exchanging.resolve();await resumeExchange.promise;};
      const staleCallback=f.req(callbackFor(preDetachInstall));
      await Promise.race([exchanging.promise,staleCallback.then(()=>assert.fail('原 OAuth 未进入交换阶段'))]);
      const removal={connector_id:connector.id,connection_key:connector.id};
      const otherBotId='bot_22345678-1234-4234-8234-123456789abc';
      assert.equal((await f.req('/bots/'+otherBotId+'/connectors/slack/'+connector.id+'/disconnect',
        {method:'POST',token:otherDevice.token,body:{connection_key:connector.id}})).status,409);
      loseAcknowledgement='/disconnect';
      try {
        await assert.rejects(access('slack_disconnect',removal),{code:'hetu.site_unavailable'});
      } finally {
        f.state.holdSlackExchange=undefined;
        resumeExchange.resolve();
      }
      // The website has fenced this generation even before Core receives its receipt.
      await assert.rejects(hostDelivery('authorize',{delivery_id:beforeDetach.id}),{code:'not_found'});
      await assert.rejects(hostDelivery('reply',{delivery_id:beforeDetach.id,text:'断开后不能发送'}),{code:'not_found'});
      const detach=await access('slack_disconnect',removal);
      assert.ok(detach.connection.disconnected_at);
      assert.equal((await access('slack_list')).connectors.length,1);
      assert.ok((await access('slack_list')).install_options.some(row=>row.workspace_id===managed.workspace_id&&row.installed));
      assert.equal((await first(db,'SELECT message_box FROM slack_question_deliveries WHERE id=?',queuedDetach.id)).message_box,null);
      assert.equal((await staleCallback).status,409);
      await assert.rejects(hostDelivery('get',{delivery_id:beforeDetach.id}),{code:'forbidden'});
      assert.equal((await access('get',{request_id:waitingRequest.id})).request.disconnected_at,detach.connection.disconnected_at);
      assert.equal((await access('resume',{request_id:before.id})).request.revoked_at,detach.connection.disconnected_at);
      await assert.rejects(access('decide',{request_id:waitingRequest.id,decision:'granted'}),{code:'revision_conflict'});
      const renewedInstall=new URL((await access('slack_connect',{workspace_id:app.workspace_id})).authorization_url);
      assert.equal((await f.req(callbackFor(renewedInstall))).status,200);
      const renewedConnector=(await access('slack_list')).connectors.find(row=>row.id===connector.id);
      assert.match(renewedConnector.connection_key,/^[a-f0-9]{64}$/);
      assert.notEqual(renewedConnector.connection_key,connector.id);
      assert.deepEqual(await access('slack_disconnect',removal),detach);
      assert.deepEqual((await access('members')).members,[]);
      assert.equal(await submitApplication('old-key-after-reconnect',app.app_id,app.signing_secret),404);
      assert.equal(await submitApplication('new-key-after-reconnect',app.app_id,app.signing_secret,renewedConnector.connection_key),200);
      const latest=(await access('list')).requests[0];
      assert.notEqual(latest.id,before.id);
      assert.equal(latest.connection_key,renewedConnector.connection_key);
      assert.ok((await access('decide',{request_id:latest.id,decision:'granted'})).request.applied_at);
      const staleEvent=await ask('EvPREVDISCONNECT',3);
      assert.equal(await first(db,'SELECT * FROM slack_question_deliveries WHERE id=?',staleEvent.id),null);
      // A distinct, newly signed request can be accepted for the new generation.
      const newEventTime=detach.connection.disconnected_at+10;
      await sendSlackEvent('EvAFTERCONNECT',{type:'app_mention',user:'UAPPLICANT',channel:'CCHANNEL',
        ts:newEventTime+'.100000',thread_ts:newEventTime+'.000010',text:'<@UDEDICATED> 新连接问题'},newEventTime);
      const newest=(await hostDelivery('list')).deliveries[0];
      assert.ok(newest.id);
      assert.equal((await hostDelivery('claim',{delivery_id:newest.id})).delivery.reference.connection_key,renewedConnector.connection_key);
    } finally {
      await core?.close();
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
      f?.sqlite?.close();
      await platform?.dispose();
    }
  });

test('余额不足返回充值状态；充值后先恢复原操作，再执行唯一新请求',async()=>{
  const f=await fixture(),auth=await f.connect();f.state.insufficient=true;
  const failed=await f.req('/operations/recharge-original',{method:'POST',token:auth.token,body:plan()});
  assert.equal(failed.status,402);
  const failure=await failed.text();assert.equal(JSON.parse(failure).error.code,'credits_insufficient');assert.ok(!failure.includes('upstream-private-message'));
  f.state.insufficient=false;
  const recovered=await(await f.req('/operations/recharge-original',{token:auth.token})).json();
  assert.equal(recovered.operation.status,'failed');assert.equal(recovered.operation.billing.state,'released');assert.equal(f.state.posts,1);
  const resumed=await(await f.req('/operations/recharge-replacement',{method:'POST',token:auth.token,body:plan()})).json();
  assert.equal(resumed.operation.status,'succeeded');assert.equal(f.state.posts,2);
  await f.req('/operations/recharge-replacement',{method:'POST',token:auth.token,body:plan()});
  assert.equal(f.state.posts,2,'重复恢复不重复发送');
});

test('未配置时失败关闭，不访问 Cloud',async()=>{
  const result=await handle(new Request(c.site_origin+'/api/hetu/session'),{});
  assert.equal(result.status,503);assert.equal((await result.json()).error.code,'service_unconfigured');
});
test('OIDC、服务器会话和显式客户端连接；浏览器不收到 Cloud Token',async()=>{
  const f=await fixture(),auth=await f.connect();
  const session=await f.req('/session',{token:auth.token});const serialized=await session.text();
  assert.ok(!serialized.includes('access-person')&&!serialized.includes('csrf'));
  const repeated=await(await f.req('/connections/'+auth.pairing.id+'/poll',{method:'POST',body:{secret:auth.pairing.secret}})).json();assert.equal(repeated.token,auth.token);
  assert.equal((await f.req('/connections/'+auth.pairing.id,{method:'POST',cookie:auth.cookie})).status,403);
  assert.equal((await f.req('/connections/'+auth.pairing.id+'/poll',{method:'POST',body:{secret:'wrong'}})).status,401);
  assert.equal((await f.req('/models/text',{token:auth.token})).status,200);
  f.state.revoked=true;assert.equal((await f.req('/models/text',{token:auth.token})).status,401);assert.equal(f.state.posts,0);
  f.sqlite.close();
});
test('拒绝 nonce、签名和业务上下文不匹配',async()=>{
  for(const field of ['badNonce','badSignature','badContext']){
    const f=await fixture();f.state[field]=true;const login=await f.signIn();assert.equal(login.response.status,303);assert.ok(login.response.headers.get('location').includes('connection_error='));assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM sessions').get().n,0);f.sqlite.close();
  }
});
test('身份及模型上游重定向被拒绝，不创建会话或生成请求',async()=>{
  const discovery=await fixture();discovery.state.redirectPath='/.well-known/openid-configuration';
  const start=await discovery.req('/auth/login');
  assert.equal(new URL(start.headers.get('location')).origin,c.site_origin);
  assert.equal(discovery.state.tokenPosts,0);assert.equal(discovery.sqlite.prepare('SELECT count(*) AS n FROM sessions').get().n,0);discovery.sqlite.close();
  const token=await fixture();token.state.redirectPath='/token';
  const login=await token.signIn();assert.ok(login.response.headers.get('location').includes('connection_error='));
  assert.equal(token.sqlite.prepare('SELECT count(*) AS n FROM sessions').get().n,0);token.sqlite.close();
  const model=await fixture(),auth=await model.connect();
  model.state.redirectPath='/api/v1/business/models/applications/'+c.application_id+'/environments/'+c.environment+'/self/catalog';
  assert.equal((await model.req('/models/text',{token:auth.token})).status,503);
  assert.equal(model.state.posts,0);model.sqlite.close();
});
test('预算、政策和输入外发范围检查先于收费请求',async()=>{
  const f=await fixture(),auth=await f.connect();
  assert.equal((await f.req('/operations/budget-01',{method:'POST',token:auth.token,body:plan({max_credits:'11'})})).status,409);
  const input=plan();input.payload.billing_policy_version='old';assert.equal((await f.req('/operations/policy-01',{method:'POST',token:auth.token,body:input})).status,409);
  const ref=plan({kind:'image'});ref.payload={model_id:'image-one',prompt:'封面',billing_policy_version:'p1',reference:{bytes:'private'}};
  assert.equal((await f.req('/operations/upload-01',{method:'POST',token:auth.token,body:ref})).status,400);
  assert.equal(f.state.posts,0);f.sqlite.close();
});
test('提交丢响应后仅沿原键读取；并发重复提交只调用一次',async()=>{
  const f=await fixture(),auth=await f.connect();f.state.unknown=true;
  const send=()=>f.req('/operations/unknown-01',{method:'POST',token:auth.token,body:plan()});
  assert.equal((await send()).status,503);assert.equal((await send()).status,200);assert.equal(f.state.posts,1);
  const got=await(await f.req('/operations/unknown-01',{token:auth.token})).json();assert.equal(got.operation.output.text,'生成的参考文字');
  const changed=plan();changed.payload.input='changed';assert.equal((await f.req('/operations/unknown-01',{method:'POST',token:auth.token,body:changed})).status,409);
  f.state.unknown=false;await Promise.all([1,2,3].map(()=>f.req('/operations/concurrent-01',{method:'POST',token:auth.token,body:plan()})));assert.equal(f.state.posts,2);
  f.sqlite.close();
});
test('接受 Core 按键排序的闭合文字 Schema，并拒绝扩大输出合同',async()=>{
  const f=await fixture(),auth=await f.connect(),input=plan();
  input.payload.output_schema={additionalProperties:false,properties:{text:{type:'string'}},required:['text'],type:'object'};
  assert.equal((await f.req('/operations/core-schema-01',{method:'POST',token:auth.token,body:input})).status,200);
  input.payload.output_schema.additionalProperties=true;
  assert.equal((await f.req('/operations/core-schema-02',{method:'POST',token:auth.token,body:input})).status,400);assert.equal(f.state.posts,1);f.sqlite.close();
});
test('同账号重连可恢复；不同账号不能读取；退出立即撤销旧客户端',async()=>{
  const f=await fixture(),auth=await f.connect();assert.equal((await f.req('/operations/private-01',{method:'POST',token:auth.token,body:plan()})).status,200);
  const second=await f.connect();assert.equal((await f.req('/operations/private-01',{token:second.token})).status,200);
  f.state.subject='person-2';const other=await f.connect();assert.equal((await f.req('/operations/private-01',{token:other.token})).status,404);
  assert.equal((await f.req('/auth/logout',{method:'POST',cookie:auth.cookie,csrf:auth.csrf})).status,200);
  assert.equal((await f.req('/session',{token:auth.token})).status,401);assert.equal(f.state.posts,1);f.sqlite.close();
});
test('河图控制台沿本人记录分页并只读回查，不返回正文或创建新调用',async()=>{
  const f=await fixture(),auth=await f.connect();
  assert.equal((await f.req('/operations/history-01',{method:'POST',token:auth.token,body:plan()})).status,200);
  const owner=f.sqlite.prepare('SELECT owner FROM model_operations').get().owner;
  for(let i=2;i<=23;i++)f.sqlite.prepare('INSERT INTO model_operations SELECT owner,?,device_id,input_sha256,task_sha256,kind,model_id,policy_version,max_credits,remote_key,? FROM model_operations WHERE operation_key=?').run('history-'+String(i).padStart(2,'0'),i,'history-01');
  const listed=await(await f.req('/console/operations',{cookie:auth.cookie})).json();assert.equal(listed.items.length,20);assert.ok(listed.next_cursor);
  const second=await(await f.req('/console/operations?cursor='+listed.next_cursor,{cookie:auth.cookie})).json();assert.equal(second.items.length,3);assert.equal(second.next_cursor,null);
  assert.equal(new Set([...listed.items,...second.items].map(v=>v.operation_key)).size,23);
  assert.equal((await f.req('/console/operations?cursor=history-02&cursor=history-03',{cookie:auth.cookie})).status,400);
  const got=await(await f.req('/console/operations/history-01',{cookie:auth.cookie})).json();assert.equal(got.status,'succeeded');assert.equal(got.output,undefined);assert.ok(!JSON.stringify(got).includes('生成的参考文字'));
  assert.equal((await f.req('/console/operations',{token:auth.token})).status,403);
  assert.equal((await f.req('/operations/browser-01',{method:'POST',cookie:auth.cookie,csrf:auth.csrf,body:plan()})).status,403);
  f.state.subject='person-2';const other=await f.signIn();assert.deepEqual((await(await f.req('/console/operations',{cookie:other.cookie})).json()).items,[]);
  assert.equal((await f.req('/console/operations/history-01',{cookie:other.cookie})).status,404);
  f.state.revoked=true;assert.equal((await f.req('/console/operations',{cookie:auth.cookie})).status,401);assert.equal(f.state.posts,1);assert.ok(owner);f.sqlite.close();
});
test('图片沿原任务取得并验证摘要；拒绝损坏媒体及未批准的下载 Origin',async()=>{
  const f=await fixture(),auth=await f.connect();
  const input=plan({kind:'image',payload:{model_id:'image-one',prompt:'封面提示',billing_policy_version:'p1'}});
  assert.equal((await f.req('/operations/image-01',{method:'POST',token:auth.token,body:input})).status,200);
  const response=await f.req('/operations/image-01/image',{token:auth.token});assert.equal(response.status,200);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.state.mediaBytes);
  f.state.corruptMedia=true;assert.equal((await f.req('/operations/image-01/image',{token:auth.token})).status,502);
  const previous=f.state.mediaReads;f.state.mediaOrigin='https://untrusted.test';assert.equal((await f.req('/operations/image-01/image',{token:auth.token})).status,502);assert.equal(f.state.mediaReads,previous);assert.equal(f.state.posts,1);f.sqlite.close();
});

async function connectMembership(f, auth) {
  const start = await f.req('/auth/login?resource=membership', {cookie:auth.cookie});
  const target = new URL(start.headers.get('location'));
  assert.equal(target.searchParams.get('audience'),c.membership_audience);
  assert.equal(target.searchParams.get('scope'),'openid profile commerce.membership.read');
  assert.ok(!target.searchParams.get('scope').includes('checkout'));
  f.state.nonce=target.searchParams.get('nonce');f.state.audience=c.membership_audience;f.state.authScopes=target.searchParams.get('scope');
  return f.req('/auth/callback?'+new URLSearchParams({state:target.searchParams.get('state'),code:'member-code',iss:c.issuer}),{cookie:auth.cookie+'; '+start.headers.get('set-cookie').split(';')[0]});
}
test('会员使用独立Audience且绑定同一网站会话；Token不下发浏览器或客户端',async()=>{
  const f=await fixture(),auth=await f.connect();
  assert.equal((await f.req('/membership',{cookie:auth.cookie})).status,401);
  assert.equal((await f.req('/membership',{token:auth.token})).status,403);
  const connected=await connectMembership(f,auth);
  assert.equal(connected.headers.get('location'),c.site_origin+'/console/#billing');
  const result=await f.req('/membership',{cookie:auth.cookie});assert.equal(result.status,200);
  const value=await result.json();assert.equal(value.period_remaining,'80');assert.equal(value.pack_remaining,'20');assert.equal(value.subscription_url,c.subscription_url);
  assert.ok(!JSON.stringify(value).includes('access-person'));
  assert.equal((await f.req('/models/text',{token:auth.token})).status,200);assert.equal(f.state.posts,0);
  const other=await f.signIn();assert.equal((await f.req('/membership',{cookie:other.cookie})).status,401);f.sqlite.close();
});
test('会员响应拒绝错误应用，撤销后不能读取或使用旧授权',async()=>{
  const f=await fixture(),auth=await f.connect();await connectMembership(f,auth);
  f.state.wrongMembership=true;assert.equal((await f.req('/membership',{cookie:auth.cookie})).status,502);
  f.state.revoked=true;assert.equal((await f.req('/membership',{cookie:auth.cookie})).status,401);assert.equal(f.state.posts,0);f.sqlite.close();
});
test('订阅入口必须绑定当前应用环境和Console；不允许调用方提供回跳地址',async()=>{
  const f=await fixture();
  for(const subscription_url of ['https://untrusted.test/billing/subscriptions?application=hetu-test&environment=sandbox','https://console.test/billing/subscriptions?application=other&environment=sandbox',c.subscription_url+'&return_to=https://untrusted.test']){
    f.env.HETU_CLOUD_CONFIG=JSON.stringify({...c,subscription_url});
    assert.equal((await f.req('/session')).status,503);
  }
  assert.equal(f.state.posts,0);f.sqlite.close();
});

test('会员回调不能转移至其他用户或会话，退出后也不能重新激活',async()=>{
  for(const scenario of ['session','subject','logout']){
    const f=await fixture(),auth=await f.signIn();
    const start=await f.req('/auth/login?resource=membership',{cookie:auth.cookie}),target=new URL(start.headers.get('location'));
    let cookie=auth.cookie;
    if(scenario==='session')cookie=(await f.signIn()).cookie;
    if(scenario==='logout')assert.equal((await f.req('/auth/logout',{method:'POST',...auth})).status,200);
    const posts=f.state.tokenPosts;
    f.state.nonce=target.searchParams.get('nonce');f.state.audience=c.membership_audience;f.state.authScopes=target.searchParams.get('scope');
    if(scenario==='subject')f.state.subject='person-2';
    const callback=await f.req('/auth/callback?'+new URLSearchParams({state:target.searchParams.get('state'),code:'member-code',iss:c.issuer}),{cookie:cookie+'; '+start.headers.get('set-cookie').split(';')[0]});
    assert.ok(callback.headers.get('location').includes('connection_error='));
    assert.equal((await f.req('/membership',{cookie})).status,401);
    if(scenario!=='subject')assert.equal(f.state.tokenPosts,posts);
    assert.equal(f.state.posts,0);f.sqlite.close();
  }
});
