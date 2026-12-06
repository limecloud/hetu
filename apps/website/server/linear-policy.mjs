import { body, check, json } from './config.mjs';
import { first, random } from './storage.mjs';
import { findLinearMembers } from './linear-members.mjs';
import { authenticateConnectorHost } from './slack-host-proof.mjs';

const keyPattern = /^[a-f0-9]{32}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const workspacePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const actions = new Set(['enable', 'disable', 'set_default', 'clear_default', 'set_handle', 'unlink', 'grant', 'revoke']);
export const linearHandlePattern = /^[a-z][a-z0-9-]{1,31}$/;

export function readPolicy(configuration) {
  return configuration ? JSON.parse(configuration) : { bots: [], default_bot_id: null };
}

export function projectBotPolicy(configuration, appUserId, botId, revision) {
  const enabled = appUserId ? configuration.bots.filter(bot => bot.app_user_id === appUserId) : [];
  const binding = enabled.find(bot => bot.bot_id === botId);
  return {
    revision,
    enabled: !!binding,
    host_bound: !!binding?.host_key,
    handle: binding?.handle ?? null,
    members: (binding?.members ?? []).map(({id,name,guest})=>({id,name,guest})),
    default_bot_id: enabled.some(bot => bot.bot_id === configuration.default_bot_id)
      ? configuration.default_bot_id : null,
  };
}

export async function changeLinearPolicy(request, env, session, clientId, botId, workspaceId) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const input = await body(request, 2048);
  const memberAction = input?.action === 'grant' || input?.action === 'revoke';
  const enable = input?.action === 'enable';
  const setHandle = input?.action === 'set_handle';
  check(input && Object.keys(input).length === (memberAction || enable || setHandle ? 4 : 3) && typeof input.operation_key === 'string' &&
    keyPattern.test(input.operation_key) && actions.has(input.action) &&
    (!enable || input.host_proof) &&
    (!setHandle || typeof input.handle === 'string' && linearHandlePattern.test(input.handle)) &&
    (!memberAction || typeof input.member_id === 'string' && workspacePattern.test(input.member_id)) &&
    (input.expected_revision === null || typeof input.expected_revision === 'string' &&
      revisionPattern.test(input.expected_revision)) && workspacePattern.test(workspaceId), 'invalid_input');

  const db = env.HETU_CLOUD_DB;
  const { action, operation_key: operationKey, expected_revision: expected } = input;
  const hostKey = enable ? await authenticateConnectorHost(env,session,input.host_proof,
    'enable',[botId,workspaceId,operationKey,expected],'linear') : null;
  const original = () => first(db, 'SELECT * FROM linear_policy_operations WHERE client_id=? AND owner=? AND operation_key=?',
    clientId, session.owner, operationKey);
  const receipt = saved => {
    const result = JSON.parse(saved.result);
    check(saved.bot_id === botId && saved.workspace_id === workspaceId && saved.action === action &&
      saved.expected_revision === expected && result.member_id === input.member_id &&
      (setHandle ? result.handle === input.handle : input.handle === undefined) &&
      (result.host_key ?? null) === hostKey, 'linear_operation_conflict', 409);
    const {host_key:_,...publicResult}=result;
    return json(publicResult);
  };
  const saved = await original();
  if (saved) return receipt(saved);

  const current = await first(db, 'SELECT p.revision,p.configuration,i.app_user_id,l.user_id ' +
    'FROM linear_workspace_links l LEFT JOIN linear_workspace_policies p ' +
    'ON p.client_id=? AND p.owner=l.owner AND p.workspace_id=l.workspace_id ' +
    'LEFT JOIN linear_app_installations i ON i.client_id=? AND i.workspace_id=l.workspace_id ' +
    'WHERE l.owner=? AND l.workspace_id=?', clientId, clientId, session.owner, workspaceId);
  if (!current || current.revision !== expected) {
    const raced = await original();
    if (raced) return receipt(raced);
    check(current, 'linear_workspace_unlinked', 409);
    check(false, 'linear_policy_changed', 409);
  }

  const configuration = readPolicy(current.configuration);
  const appUserId = current.app_user_id;
  const before = projectBotPolicy(configuration, appUserId, botId, current.revision);
  // Defaults only refer to a Bot enabled against the current installation.
  configuration.default_bot_id = before.default_bot_id;
  const revision = random();
  const currentBinding = configuration.bots.find(bot => bot.bot_id === botId && bot.app_user_id === appUserId);
  if (enable) {
    check(appUserId, 'linear_app_not_installed', 409);
    check(!currentBinding?.host_key || currentBinding.host_key === hostKey,'linear_host_bound',409);
    if (!currentBinding?.host_key) {
      configuration.bots = configuration.bots.filter(bot => bot.bot_id !== botId);
      check(configuration.bots.length < 100, 'linear_bot_limit_reached', 409);
      configuration.bots.push({ ...currentBinding, bot_id: botId, app_user_id: appUserId,
        generation: revision, enabled_at: Date.now(), host_key:hostKey });
    }
  } else if (action === 'disable') {
    configuration.bots = configuration.bots.filter(bot => bot.bot_id !== botId);
    if (configuration.default_bot_id === botId) configuration.default_bot_id = null;
  } else if (action === 'set_default') {
    check(before.enabled, 'linear_bot_not_enabled', 409);
    if (configuration.default_bot_id !== botId) configuration.default_set_at = Date.now();
    configuration.default_bot_id = botId;
  } else if (action === 'clear_default') {
    check(configuration.default_bot_id === botId, 'linear_policy_changed', 409);
    configuration.default_bot_id = null;
  } else if (setHandle) {
    check(currentBinding?.host_key, 'linear_bot_not_enabled', 409);
    check(!configuration.bots.some(bot => bot.app_user_id === appUserId &&
      bot.bot_id !== botId && bot.handle === input.handle), 'linear_handle_taken', 409);
    if (currentBinding.handle !== input.handle) {
      currentBinding.handle = input.handle;
      currentBinding.handle_set_at = Date.now();
    }
  } else if (action === 'unlink') {
    configuration.bots = [];
    configuration.default_bot_id = null;
  } else if (memberAction) {
    const binding = configuration.bots.find(bot => bot.bot_id === botId && bot.app_user_id === appUserId);
    check(binding && input.member_id !== current.user_id, 'linear_member_unavailable', 409);
    const members = (binding.members ?? []).filter(member => member.id !== input.member_id);
    if (action === 'grant') {
      check(members.length < 100, 'linear_member_limit_reached', 409);
      const directory = await findLinearMembers(env, session, clientId, workspaceId, { memberId: input.member_id });
      const member = directory.members.find(person => person.id === input.member_id);
      check(member, 'linear_member_unavailable', 409);
      const existing = binding.members?.find(person => person.id === member.id);
      members.push({ ...member, generation: existing?.generation ?? revision, granted_at: existing?.granted_at ?? Date.now() });
    }
    binding.members = members;
  }

  const result = {
    operation_key: operationKey, bot_id: botId, workspace_id: workspaceId, action,
    ...(enable ? { host_key: hostKey } : {}),
    ...(memberAction ? { member_id: input.member_id } : {}),
    ...projectBotPolicy(configuration, appUserId, botId, revision),
  };
  // Only the batch that inserted this revision may update the workspace policy.
  const statements = [
    db.prepare('INSERT INTO linear_policy_operations (client_id,owner,operation_key,workspace_id,bot_id,action,' +
      'expected_revision,revision,result) SELECT ?,?,?,?,?,?,?,?,? FROM linear_workspace_links l ' +
      'LEFT JOIN linear_workspace_policies p ON p.client_id=? AND p.owner=l.owner AND p.workspace_id=l.workspace_id ' +
      'LEFT JOIN linear_app_installations i ON i.client_id=? AND i.workspace_id=l.workspace_id ' +
      'WHERE l.owner=? AND l.workspace_id=? AND p.revision IS ? AND i.app_user_id IS ? ' +
      'AND EXISTS (SELECT 1 FROM devices d JOIN sessions s ON s.id=d.session_id ' +
      'WHERE d.id=? AND d.expires>unixepoch() AND s.expires>unixepoch()) ' +
      'ON CONFLICT(client_id,owner,operation_key) DO NOTHING')
      .bind(clientId, session.owner, operationKey, workspaceId, botId, action, expected, revision,
        JSON.stringify(result), clientId, clientId, session.owner, workspaceId, expected, appUserId, session.deviceID),
    db.prepare('INSERT INTO linear_workspace_policies (client_id,owner,workspace_id,revision,configuration) ' +
      'SELECT client_id,owner,workspace_id,revision,? FROM linear_policy_operations ' +
      'WHERE client_id=? AND owner=? AND operation_key=? AND revision=? ' +
      'ON CONFLICT(client_id,owner,workspace_id) DO UPDATE SET revision=excluded.revision,configuration=excluded.configuration')
      .bind(JSON.stringify(configuration), clientId, session.owner, operationKey, revision),
  ];
  const accepted = 'SELECT owner,workspace_id FROM linear_policy_operations ' +
    'WHERE client_id=? AND owner=? AND operation_key=? AND revision=?';
  const args = [clientId, session.owner, operationKey, revision];
  if (['disable','revoke','unlink'].includes(action)) {
    const target = action === 'unlink' ? '' : ' AND route.bot_id=?';
    const member = action === 'revoke' ? ' AND (d.requester_id=? OR route.creator_id=?)' : '';
    statements.push(db.prepare('UPDATE linear_agent_deliveries AS d SET message_box=NULL ' +
      'WHERE d.message_box IS NOT NULL AND d.client_id=? AND d.workspace_id=? AND EXISTS (' +
      'SELECT 1 FROM linear_agent_sessions route WHERE route.client_id=d.client_id ' +
      'AND route.workspace_id=d.workspace_id AND route.session_id=d.session_id AND route.owner=?' +
      target + member + ') AND EXISTS ('+accepted+')')
      .bind(clientId,workspaceId,session.owner,...(target?[botId]:[]),
        ...(member?[input.member_id,input.member_id]:[]),...args));
    statements.push(db.prepare('UPDATE linear_label_requests AS route SET message_box=NULL ' +
      'WHERE route.message_box IS NOT NULL AND route.client_id=? AND route.workspace_id=? AND route.owner=?' +
      target + (member ? ' AND route.requester_id=?' : '') +
      ' AND NOT EXISTS (SELECT 1 FROM linear_label_selection_options offer WHERE offer.request_id=route.id)' +
      ' AND EXISTS ('+accepted+')')
      .bind(clientId,workspaceId,session.owner,...(target?[botId]:[]),
        ...(member?[input.member_id]:[]),...args));
  }
  if (action === 'unlink') {
    statements.push(
      db.prepare('INSERT INTO linear_workspace_unlink_fences (owner,workspace_id,before_sequence) ' +
        'SELECT accepted.owner,accepted.workspace_id,COALESCE((SELECT MAX(sequence) FROM linear_oauth_flow_order),0) ' +
        'FROM (' + accepted + ') accepted WHERE true ON CONFLICT(owner,workspace_id) DO UPDATE SET ' +
        'before_sequence=MAX(linear_workspace_unlink_fences.before_sequence,excluded.before_sequence)').bind(...args),
      db.prepare("UPDATE linear_oauth_flows SET phase='refused',verifier_box=NULL WHERE phase='prepared' " +
        'AND (owner,workspace_id) IN (' + accepted + ')').bind(...args),
      db.prepare('DELETE FROM linear_workspace_links WHERE (owner,workspace_id) IN (' + accepted + ')').bind(...args),
    );
  }
  await db.batch(statements);
  const committed = await original();
  check(committed, 'linear_policy_changed', 409);
  return receipt(committed);
}
