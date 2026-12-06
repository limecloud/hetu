import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SkillShareCandidates } from "../src/main/skill-share.ts";
import { SkillShareReception } from "../src/main/skill-share-reception.ts";
import { archiveSkillShare, readSkillShareArchive } from "../src/main/skill-share-archive.ts";

const form = { method: "prepare", name: "shared-notes", description: "Reference bundle" };
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function skill(root: string, directory: string, name = directory) {
  const folder = path.join(root, directory);
  await mkdir(folder);
  await writeFile(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Reference notes\n---\n# Original text\n`);
  return folder;
}

test("standalone share freezes exact bytes, binary identity and execution mode across multiple skills", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hetu-skill-share-"));
  const maps = await skill(root, "maps");
  const notes = await skill(root, "notes");
  await mkdir(path.join(notes, "scripts"));
  const script = path.join(notes, "scripts", "example.sh");
  const scriptText = "#!/bin/sh\r\n# Display fixture\r\n";
  const binary = Buffer.from([0, 255, 86]);
  await writeFile(script, scriptText);
  await chmod(script, 0o700);
  await writeFile(path.join(notes, "example.bin"), binary);
  await writeFile(path.join(notes, ".DS_Store"), "ignored");
  const reference = path.join(notes, "reference.md");
  await writeFile(reference, "example\r\nline\r\n");
  const longName = "场景参考".repeat(7) + ".md";
  await writeFile(path.join(maps, longName), "路径可往返");
  const service = new SkillShareCandidates(async () => [notes, maps]);
  const prepared = await service.prepare(form);
  assert.ok(prepared);
  assert.deepEqual(prepared.skills.map(item => item.name), ["maps", "notes"]);
  assert.deepEqual(prepared.skills[1].files.map(file => file.path), ["SKILL.md", "example.bin", "reference.md", "scripts/example.sh"]);
  const [_, image, document, executable] = prepared.skills[1].files;
  assert.equal(executable.executable, true);
  assert.equal(executable.sha256, sha(scriptText));
  assert.equal(executable.identity_sha256, sha(scriptText));
  assert.equal(image.classification, "binary");
  assert.equal(image.sha256, sha(binary));
  assert.equal(document.identity_sha256, sha("example\nline\n"));
  const read = (file: string) => service.view({ candidate_id: prepared.candidate_id, skill: "notes", path: file });
  await writeFile(script, "different");
  assert.equal(read("scripts/example.sh").text, scriptText);
  assert.equal(read("example.bin").text, null);
  const archive = service.archive(prepared.candidate_id, prepared.digest);
  assert.equal(archive.length, prepared.compressed_bytes);
  assert.equal(sha(archive), prepared.archive_sha256);
  const shareId = "a".repeat(64);
  const shareLink = "https://hetu.test/share/skill/#" + shareId;
  const client = (bytes: Buffer, digest: string) => new SkillShareReception(async input => ({
    response: input.method === "receive_info" ? {
      name: prepared.name, description: prepared.description, release_notes: "", digest,
      share_id: shareId, version_id: "b".repeat(64), archive_size: bytes.length,
      archive_sha256: sha(bytes), chunk_size: 131072,
    } : { part: input.part, data: bytes.toString("base64"), sha256: sha(bytes) }
  }));
  const reception = client(archive, prepared.digest);
  const review = await reception.request({ method: "receive_review", link: shareLink });
  assert.deepEqual((review as { skills: unknown }).skills, prepared.skills);
  const received = await reception.request({ method: "receive_view", review_id: (review as { review_id: string }).review_id,
    skill: "maps", path: longName });
  assert.equal((received as { text: string }).text, "路径可往返");
  await assert.rejects(client(archive, "c".repeat(64)).request({ method: "receive_review", link: shareLink }), /清单摘要/);
  const decoded = await readSkillShareArchive(archive);
  decoded.push({ path: "skills/notes/extra.md", bytes: Buffer.from("未列入清单"), executable: false });
  const extraEntry = await archiveSkillShare(decoded);
  await assert.rejects(client(extraEntry, prepared.digest).request({ method: "receive_review", link: shareLink }), /清单之外/);
  if (process.platform !== "win32") {
    const unpack = (name: string) => execFileSync("tar", ["-xzOf", "-", name], { input: archive });
    const manifest = JSON.parse(unpack("hetu-skill-bundle.json").toString("utf8"));
    assert.equal(manifest.digest, prepared.digest);
    assert.deepEqual(manifest.skills, prepared.skills);
    assert.equal(unpack("skills/notes/scripts/example.sh").toString("utf8"), scriptText);
    assert.deepEqual(unpack("skills/notes/example.bin"), binary);
    assert.equal(unpack("skills/maps/" + longName).toString("utf8"), "路径可往返");
    const listing = execFileSync("tar", ["-tzvf", "-"], { input: archive, encoding: "utf8" });
    assert.match(listing, /^-rwxr-xr-x.*skills\/notes\/scripts\/example\.sh$/m);
  }
  assert.throws(() => service.archive(prepared.candidate_id, "0".repeat(64)), /已变化/);
  archive.fill(0);
  assert.equal(sha(service.archive(prepared.candidate_id, prepared.digest)), prepared.archive_sha256);
  assert.equal(service.release(prepared.candidate_id).released, true);
  assert.throws(() => read("scripts/example.sh"), /已过期/);
});

test("preview refuses path arguments, filesystem links, duplicates and invalidates expired candidates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hetu-skill-share-boundary-"));
  const first = await skill(root, "duplicate");
  const second = await skill(root, "another-folder", "duplicate");
  await assert.rejects(new SkillShareCandidates(async () => [first, second]).prepare(form), /同名/);
  let time = 0;
  let calls = 0;
  const service = new SkillShareCandidates(async () => { calls++; return [first]; }, () => time);
  await assert.rejects(service.prepare({ ...form, folders: [first] }), /名称和说明/);
  assert.equal(calls, 0);
  const candidate = await service.prepare(form);
  assert.ok(candidate);
  time = candidate.expires_at;
  assert.throws(() => service.view({ candidate_id: candidate.candidate_id, skill: "duplicate", path: "SKILL.md" }), /已过期/);
  await link(path.join(second, "SKILL.md"), path.join(first, "hardlink.md"));
  await assert.rejects(service.prepare(form), /普通文件/);
  const third = await skill(root, "symlinks");
  if (process.platform !== "win32") {
    await symlink(path.join(second, "SKILL.md"), path.join(third, ".DS_Store"), "file");
    await assert.rejects(new SkillShareCandidates(async () => [third]).prepare(form), /普通文件/);
  }
});
