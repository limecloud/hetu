import { lstat, readlink, symlink } from "node:fs/promises";
import path from "node:path";
import type { SkillShareEntry } from "../shared/skill-share.ts";

export type ProviderSkillLink = { root: { path: string; identity: string }; identity: string; target: string };
export type ProviderSkillCopy = { root: ProviderSkillLink["root"]; identity: string; entry: SkillShareEntry };
export type ProviderSkillPlacement = ProviderSkillLink | ProviderSkillCopy;

export async function observeSkillLink(file: string) {
  const stat = await lstat(file, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!stat) return null;
  return { identity: `${stat.dev}:${stat.ino}`, target: stat.isSymbolicLink() ? await readlink(file) : null };
}

export function sameSkillLink(actual: Awaited<ReturnType<typeof observeSkillLink>>, installed: ProviderSkillLink) {
  return actual?.identity === installed.identity && actual.target === installed.target;
}

export async function placeProviderSkill(root: ProviderSkillLink["root"], staging: string, canonical: string, name: string,
  pending: ProviderSkillLink | undefined, publish: (placement: ProviderSkillLink) => Promise<unknown>, createLink = symlink) {
  const source = path.join(staging, name);
  const destination = path.join(root.path, name);
  const windows = process.platform === "win32";
  const target = windows ? canonical : path.relative(root.path, canonical);
  const pointsToCanonical = (value: string | null | undefined) => {
    if (!value) return false;
    const absolute = path.resolve(root.path, value);
    return windows ? path.toNamespacedPath(absolute).toLowerCase() === path.toNamespacedPath(canonical).toLowerCase() : absolute === canonical;
  };
  const current = await observeSkillLink(destination);
  if (pending && sameSkillLink(current, pending)) return { status: "linked", owned: pending } as const;
  let prepared = await observeSkillLink(source);
  if (!current && !prepared) {
    try { await createLink(target, source, windows ? "junction" : "dir"); }
    catch (error) {
      if (["EACCES", "EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        return { status: "copy-required" } as const;
      }
      throw error;
    }
    prepared = await observeSkillLink(source);
  }
  const placement = prepared?.target && pointsToCanonical(prepared.target) ? { root, identity: prepared.identity, target: prepared.target } : undefined;
  if (!current && placement && (!pending || pending.identity === placement.identity)) await publish(placement);
  const final = await observeSkillLink(destination);
  if (placement && sameSkillLink(final, placement)) return { status: "linked", owned: placement } as const;
  if (pointsToCanonical(final?.target)) return { status: "existing" } as const;
  return { status: "preserved" } as const;
}
