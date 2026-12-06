import { check } from './config.mjs';

const encoder = new TextEncoder();
const api = 'https://api.github.com';
const base64Url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '');
const encodedJson = value => base64Url(encoder.encode(JSON.stringify(value)));

export async function githubAppRequest(path, token, input) {
  return fetch(api + path, {
    method: input === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token,
      'x-github-api-version': '2022-11-28', 'user-agent': 'Hetu-GitHub-Connector',
      ...(input === undefined ? {} : {'content-type':'application/json'}) },
    ...(input === undefined ? {} : {body:JSON.stringify(input)}),
  });
}

export async function githubReviewRoot(repo, thread, token, comment) {
  const parent = comment.in_reply_to_id;
  if (parent == null) return String(comment.id);
  if (!Number.isSafeInteger(parent) || parent <= 0 || parent === comment.id) return null;

  const response = await githubAppRequest(repo+'/pulls/comments/'+parent,token);
  if (response.status === 404) return null;
  check(response.ok,'github_event_retry',503);
  const root = await response.json();
  return root?.id === parent && root.in_reply_to_id == null &&
    root.pull_request_url?.toLowerCase() === (api+thread).toLowerCase() ? String(parent) : null;
}

export async function repositoryInstallationToken(env, client, installationId, repositoryId, permissions, alternatePermissions) {
  const secret = env.HETU_GITHUB_APP_PRIVATE_KEY;
  const raw = typeof secret === 'string' && /^-----BEGIN PRIVATE KEY-----\s*([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/.exec(secret.trim());
  check(raw && raw[1].length <= 12000, 'github_events_unconfigured', 503);
  const signing = {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'};
  let key;
  try {
    key = await crypto.subtle.importKey('pkcs8',Uint8Array.from(atob(raw[1]),char => char.charCodeAt(0)),signing,false,['sign']);
  } catch {
    check(false,'github_events_unconfigured',503);
  }
  const now = Math.floor(Date.now()/1000);
  const unsigned = encodedJson({alg:'RS256',typ:'JWT'}) + '.' +
    encodedJson({iat:now-30,exp:now+120,iss:client.clientId});
  const signature = await crypto.subtle.sign(signing,key,encoder.encode(unsigned));
  const jwt = unsigned + '.' + base64Url(new Uint8Array(signature));
  const endpoint = '/app/installations/' + installationId + '/access_tokens';
  const requestToken = requested => githubAppRequest(endpoint,jwt,{
    repository_ids:[Number(repositoryId)],permissions:requested,
  });
  let response = await requestToken(permissions);
  if (response.status === 422 && alternatePermissions) response = await requestToken(alternatePermissions);
  if ([404,422].includes(response.status)) return null;
  check(response.status === 201,'github_event_retry',503);
  const credential = await response.json();
  check(typeof credential.token === 'string' && /^[A-Za-z0-9_]{1,1024}$/.test(credential.token), 'github_event_retry',503);
  return credential.token;
}
