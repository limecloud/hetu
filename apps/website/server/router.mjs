import { config, check, ServiceError, json, body, cookie, cookieName } from './config.mjs';
import { login, callback, authenticate } from './auth.mjs';
import { first, run, random, sha, seal, unseal } from './storage.mjs';
import { catalog, submit, recover, image, history, inspectHistory } from './models.mjs';
import { membership } from './membership.mjs';
import { beginSlackInstall, botAccess, finishSlackInstall, listBotAccessMembers, listSlackConnectors, provisionSlackApp, receiveSlackAccessRequest, receiveSlackEvents, slackDeliveries } from './bot-access.mjs';
import { disconnectSlack } from './slack-connection.mjs';
import { beginLinearOAuth, finishLinearOAuth, linearCredentials, linearWorkspaces } from './linear-connection.mjs';
import { changeLinearPolicy } from './linear-policy.mjs';
import { listLinearMembers } from './linear-members.mjs';
import { receiveLinearEvent } from './linear-events.mjs';
import { linearDeliveries } from './linear-deliveries.mjs';
import { scheduleLinearAcknowledgement } from './linear-activities.mjs';
import { receiveGitHubEvent } from './github-events.mjs';
import { githubDeliveries } from './github-deliveries.mjs';
import { confirmGitHubLink, finishGitHubLink, githubDefaultRequest, githubDirectory, githubLink, githubMembersRequest, githubPolicyRequest, githubRepositories, unlinkGitHub } from './github-connection.mjs';
import { ownerShare, ownerShares, publicShare } from './bot-shares.mjs';
import { manageSkillShare, publicSkillShare } from './skill-shares.mjs';

export async function handle(request, env, waitUntil) {
  let c;
  try {
    c = config(env);
    const url = new URL(request.url), path = url.pathname.replace(/^\/api\/hetu/, '');
    check(url.origin === c.site_origin, 'wrong_origin', 421);
    const shareLink = path.match(/^\/bot-shares\/([a-f0-9]{64})$/);
    if (shareLink && request.method === 'GET') return await publicShare(env, shareLink[1], url);
    const skillLink = path.match(/^\/skill-shares\/([a-f0-9]{64})(?:\/parts\/(\d+))?$/);
    if (skillLink && request.method === 'GET') return await publicSkillShare(env, skillLink[1], skillLink[2], url);
    if (path === '/auth/login' && request.method === 'GET') return await login(request, env, c);
    if (path === '/auth/callback' && request.method === 'GET') return await callback(request, env, c);
    if (path === '/connectors/github/callback' && request.method === 'GET') return await finishGitHubLink(env, c, url);
    if (path === '/connectors/github/events' && request.method === 'POST') return await receiveGitHubEvent(request, env, waitUntil);
    if (path === '/connectors/linear/callback' && request.method === 'GET') return await finishLinearOAuth(env, c, url);
    if (path === '/connectors/linear/events' && request.method === 'POST') return await receiveLinearEvent(request, env, waitUntil);
    if (path === '/connectors/slack/callback' && request.method === 'GET') return await finishSlackInstall(env, c, url);
    if (path === '/connectors/slack/access' && request.method === 'POST') return await receiveSlackAccessRequest(request, env);
    const slackEvents = path.match(/^\/connectors\/slack\/events\/(A[A-Z0-9]{2,31})$/);
    if (slackEvents && request.method === 'POST') return await receiveSlackEvents(request, env, slackEvents[1]);
    if (path === '/connections' && request.method === 'POST') {
      check(!request.headers.get('cookie') && !request.headers.get('origin'), 'desktop_connection_required', 403);
      const input = await body(request, 512);
      check(typeof input.label === 'string' && input.label.length > 0 && input.label.length <= 80, 'invalid_input');
      const now = Math.floor(Date.now()/1000);
      await run(env.HETU_CLOUD_DB, 'DELETE FROM pairings WHERE expires<=?', now);
      await run(env.HETU_CLOUD_DB, 'DELETE FROM auth_flows WHERE expires<=?', now);
      await run(env.HETU_CLOUD_DB, 'DELETE FROM devices WHERE expires<=?', now);
      await run(env.HETU_CLOUD_DB, 'DELETE FROM sessions WHERE expires<=?', now);
      const capacity = await first(env.HETU_CLOUD_DB, 'SELECT count(*) AS count FROM pairings');
      check(capacity.count < 1000, 'connection_capacity_reached', 429);
      const id = random(), secret = random(), token = random(), expires = Math.floor(Date.now()/1000) + 600;
      await run(env.HETU_CLOUD_DB, 'INSERT INTO pairings(id,secret_hash,token_hash,token_box,label,expires) VALUES(?,?,?,?,?,?)', id, await sha(secret), await sha(token), await seal({ token }, env.HETU_CLOUD_ENCRYPTION_KEY), input.label, expires);
      return json({ id, secret, verification_uri: c.site_origin + '/console/?connect=' + id, verification_code: id.slice(0,8).toUpperCase(), expires_in: 600 });
    }
    const poll = path.match(/^\/connections\/([a-f0-9]{64})\/poll$/);
    if (poll && request.method === 'POST') {
      const input = await body(request, 512), row = await first(env.HETU_CLOUD_DB, 'SELECT * FROM pairings WHERE id=? AND secret_hash=? AND expires>?', poll[1], await sha(String(input.secret)), Math.floor(Date.now()/1000));
      check(row, 'connection_expired', 401);
      if (!row.session_id) return json({ status: 'pending' }, 202);
      const session = await first(env.HETU_CLOUD_DB, 'SELECT expires FROM sessions WHERE id=? AND expires>?', row.session_id, Math.floor(Date.now()/1000));
      check(session, 'login_required', 401);
      const value = await unseal(row.token_box, env.HETU_CLOUD_ENCRYPTION_KEY);
      return json({ status: 'connected', token: value.token, expires_at: session.expires });
    }
    const session = await authenticate(request, env, c, path !== '/auth/logout');
    if (path === '/skill-packages' || path.startsWith('/skill-packages/')) return await manageSkillShare(request, env, session, path, url);
    if (path === '/bot-shares' && request.method === 'GET') return await ownerShares(env, session, url);
    const shareOwner = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/share$/);
    if (shareOwner && (request.method === 'GET' || request.method === 'POST'))
      return await ownerShare(request, env, session, shareOwner[1], url);
    const githubPickup = path.match(/^\/github-deliveries(?:\/([a-f0-9]{64})\/(claim|received|authorize|reply|reply-status))?$/);
    if (githubPickup && request.method === 'POST') {
      return await githubDeliveries(request,env,session,githubPickup[1],githubPickup[2]);
    }
    const githubRepository = path.match(/^\/bots\/bot_[a-f0-9-]{36}\/connectors\/github\/installations\/([1-9][0-9]{0,19})\/repositories$/);
    if (githubRepository && request.method === 'GET') return await githubRepositories(env, session, githubRepository[1], url);
    const githubMember = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/connectors\/github\/installations\/([1-9][0-9]{0,19})\/members$/);
    if (githubMember && (request.method === 'GET' || request.method === 'POST')) {
      return await githubMembersRequest(request, env, session, githubMember[1], githubMember[2], url);
    }
    const github = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/connectors\/github(?:\/(confirm|unlink|policy|default))?$/);
    if (github && !github[2] && request.method === 'GET') return await githubDirectory(env, session, github[1]);
    if (github && request.method === 'POST') {
      if (github[2] === 'unlink') return await unlinkGitHub(request, env, session, github[1]);
      if (github[2] === 'confirm') return await confirmGitHubLink(request, env, c, session, github[1]);
      if (github[2] === 'policy') return await githubPolicyRequest(request, env, session, github[1]);
      if (github[2] === 'default') return await githubDefaultRequest(request, env, session, github[1]);
      return await githubLink(request, env, c, session, github[1]);
    }
    const linearPickup = path.match(/^\/linear-deliveries(?:\/([a-f0-9]{64})\/(claim|received|authorize|reply|reply-status))?$/);
    if (linearPickup && request.method === 'POST') {
      const [, id, action] = linearPickup;
      const response = await linearDeliveries(request,env,session,linearCredentials(env).id,id,action,waitUntil);
      if (response.ok && (action === 'received' || action === 'reply')) {
        scheduleLinearAcknowledgement(env, waitUntil, id);
      }
      return response;
    }
    const linear = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/connectors\/linear$/);
    if (linear && request.method === 'GET') return await linearWorkspaces(env, session, linear[1]);
    if (linear && request.method === 'POST') return await beginLinearOAuth(request, env, c, session, linear[1]);
    const linearPolicy = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/connectors\/linear\/([a-f0-9-]{36})\/policy$/);
    if (linearPolicy && request.method === 'POST')
      return await changeLinearPolicy(request, env, session, linearCredentials(env).id, linearPolicy[1], linearPolicy[2]);
    const linearMembers = path.match(/^\/bots\/bot_[a-f0-9-]{36}\/connectors\/linear\/([a-f0-9-]{36})\/members$/);
    if (linearMembers && request.method === 'GET')
      return await listLinearMembers(env, session, linearCredentials(env).id, linearMembers[1], url);
    const slack = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/connectors\/slack$/);
    const slackSetup = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/connectors\/slack\/setup$/);
    if (slackSetup && request.method === 'POST') return await provisionSlackApp(request,env,c,session,slackSetup[1]);
    const slackDisconnect = path.match(/^\/bots\/(bot_[a-f0-9-]{36})\/connectors\/slack\/([a-f0-9]{64})\/disconnect$/);
    if (slackDisconnect && request.method === 'POST') return await disconnectSlack(request,env,session,slackDisconnect[1],slackDisconnect[2]);
    if (slack && request.method === 'POST') return await beginSlackInstall(request, env, c, session, slack[1]);
    if (slack && request.method === 'GET') return await listSlackConnectors(env, session, slack[1]);
    const slackDelivery = path.match(/^\/slack-deliveries(?:\/([a-f0-9]{64})\/(claim|received|authorize|reply|reply-status))?$/);
    if (slackDelivery && request.method === 'POST') return await slackDeliveries(request, env, session, slackDelivery[1], slackDelivery[2]);
    if (path === '/bot-access-members' && request.method === 'GET') return await listBotAccessMembers(request, env, session);
    const access = path.match(/^\/bot-access-requests(?:\/([a-f0-9]{64})(?:\/(applied|revoke))?)?$/);
    if (access && (request.method === 'GET' && !access[2] || access[1] && request.method === 'POST'))
      return await botAccess(request, env, session, access[1], access[2]);
    if (path === '/session' && request.method === 'GET') return json({ name: session.name, account_ref: session.owner, environment: c.environment, expires_at: session.expires, console_url: c.console_url, open_url: c.open_url, ...(!session.deviceID ? { csrf: session.csrf, subscription_url: c.subscription_url } : {}) });
    if (path === '/membership' && request.method === 'GET') return json(await membership(request, c, session));
    if (path === '/auth/logout' && request.method === 'POST') {
      await run(env.HETU_CLOUD_DB, 'DELETE FROM devices WHERE session_id=?', session.sid);
      await run(env.HETU_CLOUD_DB, 'DELETE FROM sessions WHERE id=?', session.sid);
      return json({ status: 'signed_out' }, 200, { 'set-cookie': cookie(cookieName, '', 0) });
    }
    const connection = path.match(/^\/connections\/([a-f0-9]{64})$/);
    if (connection) {
      check(!session.deviceID, 'browser_session_required', 403);
      const row = await first(env.HETU_CLOUD_DB, 'SELECT * FROM pairings WHERE id=? AND expires>?', connection[1], Math.floor(Date.now()/1000));
      check(row && (!row.session_id || row.session_id === session.sid), 'connection_expired', 401);
      if (request.method === 'GET') return json({ label: row.label, verification_code: row.id.slice(0,8).toUpperCase(), connected: !!row.session_id });
      if (request.method === 'POST') {
        await run(env.HETU_CLOUD_DB, 'UPDATE pairings SET session_id=? WHERE id=? AND session_id IS NULL', session.sid, row.id);
        const current = await first(env.HETU_CLOUD_DB, 'SELECT session_id FROM pairings WHERE id=?', row.id);
        check(current.session_id === session.sid, 'connection_expired', 401);
        await run(env.HETU_CLOUD_DB, 'INSERT INTO devices(id,session_id,expires) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING', row.token_hash, session.sid, session.expires);
        return json({ status: 'connected' });
      }
    }
    const models = path.match(/^\/models\/(text|image)$/);
    if (models && request.method === 'GET') return json(await catalog(c, session, models[1]));
    if (path === '/console/operations' && request.method === 'GET') {
      check(!session.deviceID, 'browser_session_required', 403);
      check(url.searchParams.getAll('cursor').length <= 1, 'invalid_cursor');
      return json(await history(env, session, url.searchParams.get('cursor')));
    }
    const inspected = path.match(/^\/console\/operations\/([A-Za-z0-9_-]{8,100})$/);
    if (inspected && request.method === 'GET') {
      check(!session.deviceID, 'browser_session_required', 403);
      return json(await inspectHistory(env, c, session, inspected[1]));
    }
    const operation = path.match(/^\/operations\/([A-Za-z0-9_-]{8,100})(\/image)?$/);
    if (operation) {
      check(session.deviceID, 'desktop_connection_required', 403);
      if (request.method === 'GET') return operation[2] ? await image(env, c, session, operation[1]) : json(await recover(env, c, session, operation[1]));
      if (!operation[2] && request.method === 'POST') return json(await submit(env, c, session, operation[1], await body(request)));
    }
    throw new ServiceError('route_not_found', 404);
  } catch (error) {
    const known = error instanceof ServiceError;
    const failureCode = typeof error?.code === 'string' && /^[A-Z_]{1,80}$/.test(error.code) ? error.code : error instanceof TypeError ? 'TYPE_ERROR' : 'UNEXPECTED_ERROR';
    if (!known) {
      // 只记录稳定错误类型和阶段；不记录 URL 参数、OAuth 响应或凭据。
      console.error(JSON.stringify({ event: 'hetu_service_failure', stage: ['/api/hetu/auth/login', '/api/hetu/auth/callback'].includes(new URL(request.url).pathname) ? new URL(request.url).pathname.split('/').at(-1) : 'request', name: error instanceof TypeError ? 'TypeError' : error instanceof SyntaxError ? 'SyntaxError' : 'Error', code: failureCode }));
    }
    if (c && request.method === 'GET' && ['/api/hetu/auth/login','/api/hetu/auth/callback'].includes(new URL(request.url).pathname)) {
      return new Response(null, { status: 303, headers: { location: c.site_origin + '/console/?connection_error=' + (known ? error.code : 'login_failed'), 'set-cookie': cookie('__Host-hetu_login','',0), 'cache-control':'no-store', 'referrer-policy':'no-referrer', ...(!known ? { 'x-hetu-failure': failureCode } : {}) } });
    }
    // 不将 OAuth 响应、用户输入或远端异常原文放入日志和响应。
    return json({ error: { code: known ? error.code : 'service_unavailable' } }, known ? error.status : 503);
  }
}
