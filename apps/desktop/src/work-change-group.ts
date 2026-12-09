import type {WorkRef} from "@hetu/plugin-sdk";

export type GroupProposal = {work_ref: WorkRef; proposal_id: string; proposal_sha256: string};
export type ProposalGroup = {work_ref: WorkRef; items: GroupProposal[]};
export type ManagementRoute =
  | {kind: "group"; group: ProposalGroup}
  | {kind: "proposal"; proposal: GroupProposal; group: ProposalGroup};

export type GroupOption = Pick<GroupProposal, "proposal_id" | "proposal_sha256"> & {
  summary: string;
};
export type GroupReview = {
  completed_count: number;
  items: (GroupProposal & {
    summary?: string;
    state: string;
    is_current?: boolean;
    is_expired?: boolean;
    plugin_blocker?: {code: string; message: string};
    change_ref?: {change_id: string; sha256: string};
    restores?: {change_id: string; sha256: string};
  })[];
};
