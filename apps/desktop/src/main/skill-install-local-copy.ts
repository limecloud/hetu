import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";

function sameEntry(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode && before.nlink === after.nlink &&
    before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** Local bytes stay on this machine. The plan holds the identity of the exact tree the author reviewed. */
export async function snapshotLocalSkill(root: string) {
  const entries = new Map<string, (string | number)[]>();
  const rootInfo = await lstat(root, { bigint: true });
  let files = 0;
  let bytes = 0;

  async function visit(location: string, relative: string, info: BigIntStats, depth: number) {
    if (depth > 16 || entries.size >= 1024) throw Error("本地技能超出核对范围。");
    const identity = [`${info.dev}:${info.ino}`, Number(info.mode & 0o7777n), info.mtimeNs.toString()];
    if (info.isDirectory()) {
      if (await realpath(location) !== location) throw Error("本地技能包含链接。");
      entries.set(relative, ["directory", ...identity]);
      const folder = await opendir(location);
      for await (const item of folder) {
        const child = path.join(location, item.name);
        await visit(child, relative ? relative + "/" + item.name : item.name, await lstat(child, { bigint: true }), depth + 1);
      }
    } else {
      if (!info.isFile() || info.nlink !== 1n) throw Error("本地技能含有链接或特殊文件。");
      const size = Number(info.size);
      bytes += size;
      if (++files > 512 || size > 4 * 1024 * 1024 || bytes > 32 * 1024 * 1024) throw Error("本地技能超出核对范围。");
      const file = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!sameEntry(info, await file.stat({ bigint: true }))) throw Error("本地技能已变化。");
        const content = Buffer.alloc(size + 1);
        const { bytesRead } = await file.readv([content], 0);
        if (bytesRead !== size || !sameEntry(info, await file.stat({ bigint: true }))) throw Error("本地技能已变化。");
        entries.set(relative, ["file", ...identity, size, createHash("sha256").update(content.subarray(0, size)).digest("hex")]);
      } finally { await file.close(); }
    }
    if (!sameEntry(info, await lstat(location, { bigint: true }))) throw Error("本地技能已变化。");
  }

  if (!rootInfo.isDirectory()) throw Error("本地技能不是独立目录。");
  await visit(root, "", rootInfo, 0);
  const paths = [...entries.keys()].sort();
  const digest = createHash("sha256").update(JSON.stringify(paths.map(name => [name, entries.get(name)]))).digest("hex");
  return { digest, files, bytes, identity: `${rootInfo.dev}:${rootInfo.ino}` };
}
