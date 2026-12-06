import { check } from './config.mjs';

const keyFormat = /^[A-Za-z0-9_-]{43}$/;
const signatureFormat = /^[A-Za-z0-9_-]{86}$/;
const nonceFormat = /^[a-f0-9]{32}$/;
const encoder = new TextEncoder();

function decode(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0));
}

export async function authenticateSlackHost(env, session, proof, action, target) {
  return authenticateConnectorHost(env, session, proof, action, target, 'slack');
}

export async function authenticateConnectorHost(env, session, proof, action, target, provider) {
  check(['slack', 'linear', 'github'].includes(provider), 'invalid_connector_host', 403);
  const ns = 'hetu-' + provider + '-host/v1';
  const invalid = 'invalid_' + provider + '_host';
  const replay = provider + '_host_replay';
  const nonces = provider + '_host_nonces';
  const current = Math.floor(Date.now() / 1000);
  check(session.deviceID && proof && Object.keys(proof).length === 4 &&
    keyFormat.test(proof.public_key) && signatureFormat.test(proof.signature) &&
    nonceFormat.test(proof.nonce) && Number.isSafeInteger(proof.signed_at) &&
    Math.abs(current - proof.signed_at) <= 60, invalid, 403);
  let valid = false;
  try {
    const key = await crypto.subtle.importKey('raw', decode(proof.public_key), 'Ed25519', false, ['verify']);
    const message = [ns,session.owner,action,target,proof.public_key,proof.nonce,proof.signed_at];
    valid = await crypto.subtle.verify('Ed25519', key, decode(proof.signature), encoder.encode(JSON.stringify(message)));
  } catch { /* Invalid host key or signature. */ }
  check(valid, invalid, 403);
  const db = env.HETU_CLOUD_DB;
  const [, registered] = await db.batch([
    db.prepare('DELETE FROM '+nonces+' WHERE expires_at<=?').bind(current),
    db.prepare('INSERT INTO '+nonces+'(public_key,nonce,expires_at) VALUES(?,?,?) '+
      'ON CONFLICT(public_key,nonce) DO NOTHING').bind(proof.public_key,proof.nonce,proof.signed_at+61)
  ]);
  check(registered.meta.changes === 1, replay, 403);
  return proof.public_key;
}
