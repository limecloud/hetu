import { check, json } from './config.mjs';
import { first } from './storage.mjs';
import { linearInstallation } from './linear-credentials.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const memberQuery = 'query HetuLinearMembers($filter: UserFilter!, $after: String) {' +
  ' viewer { id app } organization { id } users(first: 20, after: $after, filter: $filter) {' +
  ' nodes { id displayName active app guest } pageInfo { hasNextPage endCursor } } }';

export async function findLinearMembers(env, session, clientId, workspaceId, { query, cursor, memberId }) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const db = env.HETU_CLOUD_DB;
  const read = () => first(db, 'SELECT l.user_id,i.client_id,i.workspace_id,i.app_user_id,i.credential_box FROM linear_workspace_links l ' +
    'JOIN linear_app_installations i ON i.client_id=? AND i.workspace_id=l.workspace_id ' +
    'WHERE l.owner=? AND l.workspace_id=?', clientId, session.owner, workspaceId);
  const installation = await read();
  check(installation, 'linear_workspace_unlinked', 409);
  const filter = { active: { eq: true }, app: { eq: false } };
  if (memberId) filter.id = { eq: memberId };
  if (query) filter.or = [{ displayName: { containsIgnoreCase: query } }, { name: { containsIgnoreCase: query } }];
  const lookup = credential => fetch('https://api.linear.app/graphql', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { authorization: 'Bearer ' + credential.access_token, 'content-type': 'application/json' },
    body: JSON.stringify({ query: memberQuery, variables: { filter, after: cursor ?? null } }),
  });
  let credential = await linearInstallation(env, installation);
  let response = await lookup(credential);
  if (response.status === 401 || response.status === 403) {
    const latest = await read();
    check(latest?.user_id === installation.user_id && latest.app_user_id === installation.app_user_id,
      'linear_policy_changed', 409);
    credential = await linearInstallation(env, latest, latest.credential_box === credential.credential_box);
    response = await lookup(credential);
  }
  check(response.status !== 401 && response.status !== 403, 'linear_installation_expired', 409);
  check(response.ok, 'linear_upstream_unavailable', 502);
  const { data, errors } = await response.json();
  const nodes = data?.users?.nodes;
  const page = data?.users?.pageInfo;
  check(!errors?.length && data?.viewer?.id === installation.app_user_id && data.viewer.app === true &&
    data.organization?.id === workspaceId && Array.isArray(nodes) && nodes.length <= 20 &&
    typeof page?.hasNextPage === 'boolean' && (!page.hasNextPage || validCursor(page.endCursor)),
  'linear_identity_unavailable', 502);
  const latest = await read();
  check(latest?.user_id === installation.user_id && latest.credential_box === credential.credential_box,
    'linear_policy_changed', 409);
  const members = nodes.filter(person => typeof person?.id === 'string' && uuid.test(person.id) &&
    person.id !== installation.user_id && person.active === true && person.app === false &&
    typeof person.displayName === 'string' && person.displayName.length <= 200 && typeof person.guest === 'boolean')
    .map(person => ({ id: person.id, name: person.displayName, guest: person.guest }));
  return { members, next_cursor: page.hasNextPage ? page.endCursor : null };
}

function validCursor(cursor) {
  return typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 512;
}

export async function listLinearMembers(env, session, clientId, workspaceId, url) {
  const query = (url.searchParams.get('q') ?? '').trim();
  const cursor = url.searchParams.get('after');
  check(uuid.test(workspaceId) && query.length <= 120 && (cursor === null || validCursor(cursor)) &&
    url.searchParams.getAll('q').length <= 1 && url.searchParams.getAll('after').length <= 1, 'invalid_input');
  return json(await findLinearMembers(env, session, clientId, workspaceId, { query, cursor }));
}
