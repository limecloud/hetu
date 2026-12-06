import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

type ArchiveFile = { path: string; bytes: Buffer; executable: boolean };
const blockSize = 512;
const compress = promisify(gzip);
const decompress = promisify(gunzip);

function header(path: string, size: number, executable: boolean, type: "0" | "x") {
  const header = Buffer.alloc(blockSize);
  const octal = (value: number, offset: number, length: number) =>
    header.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, length, "ascii");
  header.write(path, 0, 100, "ascii");
  octal(executable ? 0o755 : 0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

function paxPath(path: string) {
  const body = Buffer.from(" path=" + path + "\n");
  let length = body.length + 1;
  while (length !== body.length + String(length).length) length = body.length + String(length).length;
  return Buffer.concat([Buffer.from(String(length)), body]);
}

/** Archive only the validated snapshot. Portable names and modes are fixed in the USTAR/PAX headers. */
export async function archiveSkillShare(files: ArchiveFile[]) {
  const blocks: Buffer[] = [];
  const entry = (name: string, bytes: Buffer, executable: boolean, type: "0" | "x") => {
    blocks.push(header(name, bytes.length, executable, type), bytes);
    if (bytes.length % blockSize) blocks.push(Buffer.alloc(blockSize - bytes.length % blockSize));
  };
  files.forEach(({ path, bytes, executable }, index) => {
    if (path.length <= 100 && /^[\x20-\x7e]+$/.test(path)) {
      entry(path, bytes, executable, "0");
    } else {
      const name = "PaxHeaders/" + index;
      entry(name, paxPath(path), false, "x");
      entry(name, bytes, executable, "0");
    }
  });
  blocks.push(Buffer.alloc(blockSize * 2));
  return compress(Buffer.concat(blocks), { level: 6 });
}

/** Decodes the USTAR/PAX subset emitted by the publisher without touching the filesystem. */
export async function readSkillShareArchive(archive: Buffer) {
  const limit = 40 * 1024 * 1024;
  if (archive.length > limit) throw Error("技能包超过接收容量。");
  const raw = await decompress(archive, { maxOutputLength: limit });
  const files: ArchiveFile[] = [];
  const paths = new Set<string>();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let offset = 0;
  let extendedPath: string | undefined;
  for (; offset + blockSize <= raw.length;) {
    const block = raw.subarray(offset, offset + blockSize);
    if (block.every(byte => byte === 0)) break;
    const sizeField = block.subarray(124, 135).toString("ascii");
    const type = String.fromCharCode(block[156]);
    if (!/^[0-7]{11}$/.test(sizeField) || (type !== "0" && type !== "x")) throw Error("技能包包含无法安装的归档条目。");
    const size = Number.parseInt(sizeField, 8);
    const name = block.subarray(0, 100).toString("ascii").replace(/\0.*$/, "");
    const executable = block.subarray(100, 107).toString("ascii") === "0000755";
    if (!block.equals(header(name, size, executable, type))) throw Error("技能包归档头无法核对。");
    const start = offset + blockSize;
    offset = start + Math.ceil(size / blockSize) * blockSize;
    if (offset > raw.length || raw.subarray(start + size, offset).some(byte => byte !== 0)) throw Error("技能包归档长度无效。");
    const bytes = raw.subarray(start, start + size);
    if (type === "x") {
      if (extendedPath !== undefined || size > 1040) throw Error("技能包扩展路径无效。");
      const match = /^(\d+) path=(.+)\n$/u.exec(utf8.decode(bytes));
      if (!match || Number(match[1]) !== bytes.length || !paxPath(match[2]).equals(bytes)) throw Error("技能包扩展路径无效。");
      extendedPath = match[2];
      continue;
    }
    const path = extendedPath ?? name;
    extendedPath = undefined;
    const folded = path.toLowerCase();
    if (!path || paths.has(folded) || files.length >= 8193 || size > 4 * 1024 * 1024) throw Error("技能包文件清单无效。");
    files.push({ path, bytes, executable });
    paths.add(folded);
  }
  if (extendedPath !== undefined || raw.length - offset !== blockSize * 2 ||
      raw.subarray(offset).some(byte => byte !== 0)) throw Error("技能包归档结束位置无效。");
  return files;
}
