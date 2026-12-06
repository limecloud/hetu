import { body, check, json } from './config.mjs';
import { all, first, random, run, sha } from './storage.mjs';

const chunkBytes = 128 * 1024;
const archiveLimit = 40 * 1024 * 1024;
const uploadLifetime = 24 * 60 * 60 * 1000;
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const packageName = /^[a-z0-9][a-z0-9-]{0,63}$/;
const closed = (input, keys) => input && typeof input === 'object' && !Array.isArray(input)
  && Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));

const packageRow = (db, name) => first(db, 'SELECT * FROM skill_share_packages WHERE name=?', name);
const uploadRow = (db, owner, id) => first(db, 'SELECT * FROM skill_share_uploads WHERE owner=? AND id=?', owner, id);
const countChunks = upload => Math.ceil(upload.archive_size / chunkBytes);
const receipt = upload => ({
  name: upload.name, description: upload.description, release_notes: upload.release_notes,
  digest: upload.candidate_digest, archive_sha256: upload.archive_sha256, archive_size: upload.archive_size,
  version_id: upload.version_id, share_id: upload.share_id,
});

function owned(row, owner) {
  check(!row || row.owner === owner, 'skill_share_name_taken', 409);
  return row;
}

async function uploadStatus(db, upload) {
  if (upload.version_id) return { phase: 'published', receipt: receipt(upload) };
  check(upload.expires_at > Date.now(), 'skill_share_upload_expired', 410);
  const rows = await all(db, 'SELECT part FROM skill_share_chunks WHERE owner=? AND upload_id=? ORDER BY part',
    upload.owner, upload.id);
  return { phase: 'uploading', chunk_size: chunkBytes, received: rows.map(row => row.part) };
}

async function begin(db, owner, id, request) {
  const input = await body(request, 64 * 1024);
  check(closed(input, ['name', 'description', 'release_notes', 'digest', 'archive_sha256', 'archive_size', 'expected_version_id']) &&
    typeof input.name === 'string' && packageName.test(input.name) &&
    typeof input.description === 'string' && input.description.length <= 4096 &&
    typeof input.release_notes === 'string' && input.release_notes.length <= 4000 &&
    typeof input.digest === 'string' && hex.test(input.digest) &&
    typeof input.archive_sha256 === 'string' && hex.test(input.archive_sha256) &&
    Number.isSafeInteger(input.archive_size) && input.archive_size > 0 && input.archive_size <= archiveLimit &&
    (input.expected_version_id === null || typeof input.expected_version_id === 'string' && hex.test(input.expected_version_id)),
    'invalid_skill_share');
  const inputDigest = await sha(JSON.stringify([
    input.name, input.description, input.release_notes, input.digest, input.archive_sha256, input.archive_size, input.expected_version_id,
  ]));
  const reply = async row => {
    check(row?.input_digest === inputDigest, 'skill_share_operation_conflict', 409);
    return json(await uploadStatus(db, row));
  };
  const original = await uploadRow(db, owner, id);
  if (original) return reply(original);
  const slot = owned(await packageRow(db, input.name), owner);
  check((slot?.version_id ?? null) === input.expected_version_id, 'skill_share_version_changed', 409);
  const now = Date.now();
  await db.batch([
    db.prepare(`DELETE FROM skill_share_chunks WHERE owner=? AND upload_id IN
      (SELECT id FROM skill_share_uploads WHERE owner=? AND version_id IS NULL AND expires_at<=?)`).bind(owner, owner, now),
    db.prepare(`INSERT INTO skill_share_uploads
      (owner,id,name,description,release_notes,input_digest,candidate_digest,archive_sha256,archive_size,base_revision,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,id) DO NOTHING`).bind(
      owner, id, input.name, input.description, input.release_notes, inputDigest, input.digest,
      input.archive_sha256, input.archive_size, slot?.revision ?? null, now + uploadLifetime),
  ]);
  return reply(await uploadRow(db, owner, id));
}

async function savePart(db, upload, part, request) {
  check(!upload.version_id && upload.expires_at > Date.now(), 'skill_share_upload_closed', 409);
  check(Number.isSafeInteger(part) && part >= 0 && part < countChunks(upload), 'invalid_skill_share');
  const size = Math.min(chunkBytes, upload.archive_size - part * chunkBytes);
  const input = await body(request, Math.ceil(chunkBytes / 3) * 4 + 256);
  check(closed(input, ['data', 'sha256']) && typeof input.data === 'string' &&
    input.data.length === Math.ceil(size / 3) * 4 && typeof input.sha256 === 'string' && hex.test(input.sha256), 'invalid_skill_share');
  let decoded;
  try { decoded = atob(input.data); } catch { check(false, 'invalid_skill_share'); }
  check(decoded.length === size && btoa(decoded) === input.data &&
    await sha(Uint8Array.from(decoded, char => char.charCodeAt(0))) === input.sha256, 'skill_share_digest_mismatch', 409);
  await run(db, `INSERT INTO skill_share_chunks(owner,upload_id,part,sha256,data)
    SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM skill_share_uploads WHERE owner=? AND id=? AND version_id IS NULL AND expires_at>?)
    ON CONFLICT(owner,upload_id,part) DO NOTHING`, upload.owner, upload.id, part, input.sha256, input.data,
  upload.owner, upload.id, Date.now());
  const saved = await first(db, 'SELECT sha256 FROM skill_share_chunks WHERE owner=? AND upload_id=? AND part=?',
    upload.owner, upload.id, part);
  check(saved?.sha256 === input.sha256, 'skill_share_operation_conflict', 409);
  return json({ part, sha256: saved.sha256 });
}

async function verifyArchive(db, upload) {
  const archive = new Uint8Array(upload.archive_size);
  const parts = countChunks(upload);
  for (let offset = 0; offset < parts; offset += 16) {
    const rows = await all(db, `SELECT part,data FROM skill_share_chunks
      WHERE owner=? AND upload_id=? AND part>=? AND part<? ORDER BY part`, upload.owner, upload.id, offset, offset + 16);
    check(rows.length === Math.min(16, parts - offset), 'skill_share_incomplete', 409);
    for (const row of rows) archive.set(Uint8Array.from(atob(row.data), char => char.charCodeAt(0)), row.part * chunkBytes);
  }
  check(archive[0] === 31 && archive[1] === 139 && archive[2] === 8 &&
    await sha(archive) === upload.archive_sha256, 'skill_share_digest_mismatch', 409);
}

async function finalize(db, upload) {
  if (upload.version_id) return json({ phase: 'published', receipt: receipt(upload) });
  check(upload.expires_at > Date.now(), 'skill_share_upload_expired', 410);
  await verifyArchive(db, upload);
  const version = random(), newLink = random(), { owner, id, name } = upload;
  // Updating the slot and recording the immutable receipt belong to one transaction.
  await db.batch([
    db.prepare(`INSERT INTO skill_share_packages(name,owner,revision,version_id,share_id,upload_id)
      SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM skill_share_uploads
        WHERE owner=? AND id=? AND version_id IS NULL AND expires_at>?)
       AND (SELECT revision FROM skill_share_packages WHERE name=?) IS ?
      ON CONFLICT(name) DO UPDATE SET revision=excluded.revision,version_id=excluded.version_id,
        share_id=CASE WHEN skill_share_packages.version_id IS NULL THEN excluded.share_id ELSE skill_share_packages.share_id END,
        upload_id=excluded.upload_id WHERE skill_share_packages.owner=excluded.owner`).bind(
      name, owner, version, version, newLink, id, owner, id, Date.now(), name, upload.base_revision),
    db.prepare(`UPDATE skill_share_uploads SET version_id=?,
      share_id=(SELECT share_id FROM skill_share_packages WHERE name=?)
      WHERE owner=? AND id=? AND version_id IS NULL AND EXISTS
      (SELECT 1 FROM skill_share_packages WHERE name=? AND owner=? AND version_id=? AND upload_id=?)`).bind(
      version, name, owner, id, name, owner, version, id),
  ]);
  const saved = await uploadRow(db, owner, id);
  check(saved?.version_id, 'skill_share_version_changed', 409);
  return json({ phase: 'published', receipt: receipt(saved) });
}

async function revoke(db, owner, name, request) {
  const input = await body(request, 512);
  check(closed(input, ['operation_id', 'version_id']) && typeof input.operation_id === 'string' &&
    uuid.test(input.operation_id) && typeof input.version_id === 'string' && hex.test(input.version_id), 'invalid_skill_share');
  const revision = random();
  await db.batch([
    db.prepare(`INSERT INTO skill_share_revocations(owner,id,name,version_id,revision)
      SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM skill_share_packages WHERE name=? AND owner=? AND version_id=?)
      ON CONFLICT(owner,id) DO NOTHING`).bind(owner, input.operation_id, name, input.version_id, revision, name, owner, input.version_id),
    db.prepare(`UPDATE skill_share_packages SET revision=?,version_id=NULL,share_id=NULL,upload_id=NULL
      WHERE name=? AND owner=? AND version_id=? AND EXISTS
      (SELECT 1 FROM skill_share_revocations WHERE owner=? AND id=? AND revision=?)`).bind(
      revision, name, owner, input.version_id, owner, input.operation_id, revision),
  ]);
  const saved = await first(db, 'SELECT name,version_id FROM skill_share_revocations WHERE owner=? AND id=?', owner, input.operation_id);
  check(saved, 'skill_share_version_changed', 409);
  check(saved.name === name && saved.version_id === input.version_id, 'skill_share_operation_conflict', 409);
  return json({ revoked: true, version_id: saved.version_id });
}

export async function manageSkillShare(request, env, session, path, url) {
  check(session.deviceID, 'desktop_connection_required', 403);
  const db = env.HETU_CLOUD_DB, owner = session.owner;
  if (path === '/skill-packages' && request.method === 'GET') {
    const after = url.searchParams.get('after') ?? '';
    check(after === '' || packageName.test(after), 'invalid_skill_share');
    const rows = await all(db, `SELECT u.* FROM skill_share_packages p JOIN skill_share_uploads u
      ON p.owner=u.owner AND p.upload_id=u.id WHERE p.owner=? AND p.name>? ORDER BY p.name LIMIT 21`, owner, after);
    return json({ shares: rows.slice(0, 20).map(receipt), next_after: rows.length > 20 ? rows[19].name : null });
  }
  const upload = path.match(/^\/skill-packages\/uploads\/([^/]+)(?:\/(finalize|parts\/(\d+)))?$/);
  if (upload && uuid.test(upload[1])) {
    const [, id, action, part] = upload;
    if (!action && request.method === 'PUT') return begin(db, owner, id, request);
    const found = await uploadRow(db, owner, id);
    check(found, 'skill_share_missing', 404);
    if (!action && request.method === 'GET') return json(await uploadStatus(db, found));
    if (action === 'finalize' && request.method === 'POST') return finalize(db, found);
    if (part !== undefined && request.method === 'PUT') return savePart(db, found, Number(part), request);
  }
  const pkg = path.match(/^\/skill-packages\/([a-z0-9][a-z0-9-]{0,63})(?:\/(revoke))?$/);
  if (pkg && !pkg[2] && request.method === 'GET') {
    const slot = owned(await packageRow(db, pkg[1]), owner);
    const current = slot?.upload_id && await uploadRow(db, owner, slot.upload_id);
    return json({ share: current ? receipt(current) : null });
  }
  if (pkg?.[2] && request.method === 'POST') return revoke(db, owner, pkg[1], request);
  if (pkg?.[2] && request.method === 'GET') {
    const id = url.searchParams.get('operation') ?? '';
    const expected = url.searchParams.get('version') ?? '';
    check(uuid.test(id) && hex.test(expected), 'invalid_skill_share');
    const saved = await first(db, 'SELECT name,version_id FROM skill_share_revocations WHERE owner=? AND id=?', owner, id);
    check(!saved || saved.name === pkg[1] && saved.version_id === expected, 'skill_share_operation_conflict', 409);
    return json({ revoked: !!saved, version_id: expected });
  }
  check(false, 'route_not_found', 404);
}

export async function publicSkillShare(env, link, part, url) {
  const expected = url.searchParams.get('version');
  check(expected === null || hex.test(expected), 'invalid_skill_share');
  const db = env.HETU_CLOUD_DB;
  const upload = await first(db, `SELECT u.* FROM skill_share_packages p JOIN skill_share_uploads u
    ON p.owner=u.owner AND p.upload_id=u.id WHERE p.share_id=? AND p.version_id=u.version_id`, link);
  check(upload, 'skill_share_missing', 404);
  check(!expected || expected === upload.version_id, 'skill_share_version_changed', 409);
  if (part === undefined) return json({ ...receipt(upload), chunk_size: chunkBytes });
  check(expected, 'invalid_skill_share');
  const chunk = await first(db, `SELECT c.part,c.sha256,c.data FROM skill_share_chunks c
    JOIN skill_share_packages p ON p.owner=c.owner AND p.upload_id=c.upload_id
    WHERE p.share_id=? AND p.version_id=? AND c.part=?`, link, expected, Number(part));
  check(chunk, 'skill_share_missing', 404);
  return json(chunk);
}
