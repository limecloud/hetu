export type SkillShareFile = {
  path: string;
  size: number;
  executable: boolean;
  classification: "text" | "binary";
  sha256: string;
  identity_sha256: string;
};

export type SkillShareEntry = {
  name: string;
  description: string;
  sha256: string;
  files: SkillShareFile[];
};

export type SkillSharePreview = {
  candidate_id: string;
  digest: string;
  name: string;
  description: string;
  skills: SkillShareEntry[];
  total_bytes: number;
  compressed_bytes: number;
  archive_sha256: string;
  expires_at: number;
};

export type SkillShareView = { file: SkillShareFile; text: string | null; offset: number; next_offset: number | null };

export type SkillShareReceipt = {
  name: string; description: string; release_notes: string; digest: string;
  archive_sha256: string; archive_size: number; version_id: string; share_id: string;
};
export type SkillSharedLink = SkillShareReceipt & { link: string };
export type SkillShareReview = SkillShareReceipt & { review_id: string; skills: SkillShareEntry[]; total_bytes: number };

export type SkillInstallTarget = { id: string; label: string; providers: { id: string; label: string }[] };
export type SkillProviderDirectory = { id: string; label: string; directory: string };
export type SkillProviderReceipt = SkillProviderDirectory & {
  status: "linked" | "existing" | "copied" | "existing-copy" | "preserved" | "removed";
};
export type SkillInstallPlan = {
  plan_id: string; directory: string; placements?: SkillProviderDirectory[]; copy_updates?: SkillProviderDirectory[];
  skills: { name: string; state: "new" | "update" | "unchanged" | "conflict";
    local_copy?: { kind: "modified" | "unmanaged"; files: number; bytes: number } }[];
};
export type SkillInstallReceipt = {
  operation_id: string; package_name: string; version_id: string; directory: string;
  state: "pending" | "finished";
  action?: "remove";
  skills: { name: string; state: "pending" | "installed" | "updated" | "replaced" | "unchanged" | "conflict" | "restored" | "removed";
    placements?: SkillProviderReceipt[] }[];
};
export type ManagedSkillInstall = {
  id: string; name: string; package_name: string; version_id: string; directory: string;
  state: "unchanged" | "modified" | "missing" | "unavailable";
  placements?: SkillProviderDirectory[];
};
export type SkillRemovalPlan = { plan_id: string; name: string; directory: string; placements?: SkillProviderDirectory[] };
