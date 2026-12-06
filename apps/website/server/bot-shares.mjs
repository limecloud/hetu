import { body, check, json } from './config.mjs';
import { all, first, random, sha } from './storage.mjs';

const hex = /^[a-f0-9]{64}$/;
const operation = /^[A-Za-z0-9_-]{16,80}$/;
const byteSize = value => new TextEncoder().encode(value).byteLength;
const contentLimit = 240 * 1024;
const text = (value, limit) => typeof value === 'string' && byteSize(value) <= limit;
const shape = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const skillFile = /^skills\/[a-zA-Z0-9_-]+\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:md|markdown|txt)$/i;

function documentAllowed(kind, { path, content }) {
  if (kind === 'skills') return skillFile.test(path) &&
    !/^skills\/[^/]+\/agents\//i.test(path) && !/(?:^|\/)(?:agents|claude|gemini)\.md$/i.test(path);
  if (kind === 'memory') return path === 'MEMORY.md' || /^memory\/[\p{L}\p{N}_-]{1,80}\.md$/u.test(path);
  if (kind === 'soul') return path === 'SOUL.md';
  if (kind === 'identity') return path === '身份';
  if (kind === 'note') return path === '设置说明';
  if (kind === 'automations') return ['巡视', '记忆整理'].includes(path);
  if (kind !== 'tools' || !/^[A-Za-z0-9_-]{1,64}$/.test(path)) return false;
  const url = URL.parse(content);
  return url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
    /\.[a-z]{2,}$/i.test(url.hostname) && !/\.(?:local|internal|test|invalid|localhost|example)$/i.test(url.hostname);
}

async function validateContent(content, digest) {
  check(text(content, contentLimit) && typeof digest === 'string' && hex.test(digest), 'invalid_share_content');
  check(await sha(content) === digest, 'share_digest_mismatch', 409);
  let payload;
  try { payload = JSON.parse(content); } catch { check(false, 'invalid_share_content'); }
  check(shape(payload, ['version', 'identity', 'parts']) && payload.version === 1 &&
    Array.isArray(payload.identity) && payload.identity.length === 3 &&
    payload.identity.every((value, index) => typeof value === 'string' && Array.from(value).length <= [100, 8000, 80][index]) &&
    Array.isArray(payload.parts) && payload.parts.length <= 256, 'invalid_share_content');
  for (const part of payload.parts) {
    check(shape(part, ['kind', 'title', 'documents']) && text(part.title, 360) &&
      Array.isArray(part.documents) && part.documents.length > 0 && part.documents.length <= 64 &&
      part.documents.every(file => shape(file, ['path', 'content']) && text(file.path, 240) &&
        text(file.content, contentLimit) && documentAllowed(part.kind, file)), 'invalid_share_content');
    if (part.kind === 'identity') {
      check(part.documents.length === 1 && part.documents[0].content === payload.identity.join('\n\n'), 'invalid_share_content');
    }
  }
  check(payload.parts.filter(part => part.kind === 'identity').length === 1 &&
    payload.parts.filter(part => part.kind === 'soul').length === 1, 'invalid_share_content');
}

const receipt = row => ({
  share_id: row.share_id,
  version_id: row.version_id,
  content_sha256: row.content_sha256,
  operation_key: row.operation_key,
  updated_at: row.updated_at
});
const lookup = (db, owner, bot) => first(db, 'SELECT * FROM bot_shares WHERE owner=? AND bot_id=?', owner, bot);
const priorOperation = (db, owner, key) => first(db,
  'SELECT * FROM bot_share_operations WHERE owner=? AND operation_key=?', owner, key);

export async function ownerShares(env, session, url) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const cursor = url.searchParams.get('after');
  check(cursor === null || /^bot_[a-f0-9-]{36}$/.test(cursor), 'invalid_input');
  const rows = await all(env.HETU_CLOUD_DB, `
    SELECT bot_id, share_id, version_id, updated_at, json_extract(content,'$.identity[0]') AS name
    FROM bot_shares WHERE owner=? AND bot_id>? AND version_id IS NOT NULL
    ORDER BY bot_id LIMIT 33
  `, session.owner, cursor ?? '');
  const shares = rows.slice(0, 32);
  return json({ shares, next_after: rows.length > 32 ? shares.at(-1).bot_id : null });
}

export async function ownerShare(request, env, session, bot, url) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const db = env.HETU_CLOUD_DB, owner = session.owner;
  if (request.method === 'GET') {
    const key = url.searchParams.get('operation');
    check(!key || operation.test(key), 'invalid_input');
    const record = key ? await priorOperation(db, owner, key) : await lookup(db, owner, bot);
    check(!record || record.bot_id === bot, 'share_unavailable', 404);
    const share = record ? receipt(record) : null;
    if (key || !record?.version_id) return json({ share });
    const { parts } = JSON.parse(record.content);
    const picks = {
      note: parts.find(part => part.kind === 'note')?.documents[0].content ?? '',
      parts: parts.filter(part => ['skills', 'tools', 'automations', 'memory'].includes(part.kind))
        .map(part => ({ kind: part.kind, title: part.title }))
    };
    return json({ share, picks });
  }
  const input = await body(request, 512 * 1024);
  check(shape(input, ['action', 'operation_key', 'expected_version_id', 'content', 'content_sha256']) &&
    typeof input.operation_key === 'string' && operation.test(input.operation_key) &&
    ['publish', 'update', 'revoke'].includes(input.action), 'invalid_input');
  const { action, operation_key: key, expected_version_id: expected, content, content_sha256: digest } = input;
  check(action === 'publish' ? expected === null : typeof expected === 'string' && hex.test(expected), 'invalid_input');
  if (action === 'revoke') check(content === null && digest === null, 'invalid_input');
  else await validateContent(content, digest);
  const inputDigest = await sha(JSON.stringify([bot, action, expected, digest]));
  const verify = row => {
    check(row?.input_sha256 === inputDigest, 'share_operation_conflict', 409);
    return json({ share: receipt(row) });
  };
  const previous = await priorOperation(db, owner, key);
  if (previous) return verify(previous);
  const current = await lookup(db, owner, bot);
  if ((current?.version_id ?? null) !== expected) {
    const concurrent = await priorOperation(db, owner, key);
    if (concurrent) return verify(concurrent);
    check(false, 'share_version_changed', 409);
  }
  const link = action === 'publish' ? random() : current.share_id;
  const version = action === 'revoke' ? null : random();
  const updated = Date.now();
  const parent = current?.operation_key ?? null;
  const operations = db.prepare(`
    INSERT INTO bot_share_operations(owner,bot_id,operation_key,input_sha256,share_id,version_id,content_sha256,updated_at)
    SELECT ?,?,?,?,?,?,?,?
    WHERE (SELECT operation_key FROM bot_shares WHERE owner=? AND bot_id=?) IS ?
    ON CONFLICT(owner,operation_key) DO NOTHING
  `).bind(owner, bot, key, inputDigest, link, version, digest, updated, owner, bot, parent);
  const share = db.prepare(`
    INSERT INTO bot_shares(owner,bot_id,operation_key,share_id,version_id,content_sha256,content,updated_at)
    SELECT ?,?,?,?,?,?,?,?
    WHERE EXISTS (SELECT 1 FROM bot_share_operations
      WHERE owner=? AND operation_key=? AND input_sha256=? AND share_id=? AND version_id IS ?)
    ON CONFLICT(owner,bot_id) DO UPDATE SET
      operation_key=excluded.operation_key, share_id=excluded.share_id, version_id=excluded.version_id,
      content_sha256=excluded.content_sha256, content=excluded.content, updated_at=excluded.updated_at
    WHERE bot_shares.operation_key IS ?
  `).bind(owner, bot, key, link, version, digest, content, updated, owner, key, inputDigest, link, version, parent);
  await db.batch([operations, share]);
  const saved = await priorOperation(db, owner, key);
  check(saved, 'share_version_changed', 409);
  return verify(saved);
}

export async function publicShare(env, link, url) {
  const expected = url.searchParams.get('version');
  check(expected === null || hex.test(expected), 'invalid_input');
  const row = await first(env.HETU_CLOUD_DB,
    'SELECT share_id,version_id,content_sha256,content,updated_at FROM bot_shares WHERE share_id=? AND version_id IS NOT NULL', link);
  check(row, 'share_unavailable', 404);
  check(!expected || expected === row.version_id, 'share_version_changed', 409);
  return json({
    share_id: row.share_id, version_id: row.version_id, content_sha256: row.content_sha256,
    content: row.content, updated_at: row.updated_at
  });
}
