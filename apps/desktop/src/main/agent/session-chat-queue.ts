import type {ChatQueueCommand, DeliveryState, QueuedChatDraft, SessionSnapshot} from "../../agent-session-contract.ts";
import {validateContextRefs} from "../../agent-context.ts";
import {skillsInText,validateSkillRefs} from "../../shared/agent-skills.ts";
import {validateAttachments} from "../../shared/session-attachments.ts";

const maxDrafts = 16;
const maxTextBytes = 512 * 1024;
const maxQueueBytes = 2 * 1024 * 1024;
const messageId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function validateQueuedChatDrafts(value: unknown): QueuedChatDraft[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxDrafts) throw Error("待发消息记录超出本机预算。");
  const ids = new Set<string>();
  for (const draft of value) {
    if (!draft || typeof draft.id !== "string" || !messageId.test(draft.id) || ids.has(draft.id) ||
        typeof draft.text !== "string" || Buffer.byteLength(draft.text) > maxTextBytes ||
        draft.thread_id !== undefined && (typeof draft.thread_id !== "string" || !draft.thread_id) ||
        !Array.isArray(draft.attachments) || !Array.isArray(draft.skill_refs) || !Array.isArray(draft.context_refs) ||
        !draft.text.trim() && !draft.attachments.length) throw Error("待发消息记录无效。");
    ids.add(draft.id);
    validateAttachments(draft.attachments);
    validateSkillRefs(draft.skill_refs);
    validateContextRefs(draft.context_refs);
  }
  if (Buffer.byteLength(JSON.stringify(value)) > maxQueueBytes) throw Error("待发消息记录超出本机预算。");
  return value;
}

export function pendingChatDrafts(
  record: Pick<SessionSnapshot, "queued_drafts">,
  delivery: (id: string) => DeliveryState | undefined,
) {
  return (record.queued_drafts ?? []).filter(draft => delivery(draft.id) !== "accepted");
}

export function bindChatQueueThread(record: SessionSnapshot, pending: QueuedChatDraft[], id: string) {
  const thread = record.thread_id;
  if (!thread || pending[0]?.id !== id || pending[0].thread_id && pending[0].thread_id !== thread)
    throw Error("待发消息的原会话已变化，草稿已保留。");
  record.queued_drafts = pending.map(draft => draft.thread_id ? draft : {...draft,thread_id:thread});
}

/** Move one fixed input in the same save as its attachment references and composer. */
export function updateChatQueue(
  record: SessionSnapshot,
  command: ChatQueueCommand,
  delivery: (id: string) => DeliveryState | undefined,
) {
  if (record.surface !== "gui" || record.bot_context || record.conversation_cleared ||
      typeof command.id !== "string" || !messageId.test(command.id)) throw Error("请从原聊天处理待发消息。");
  const drafts = pendingChatDrafts(record, delivery);
  const existing = drafts.find(draft => draft.id === command.id);
  const version = record.draft_version ?? 0;
  if (command.action === "enqueue") {
    if (existing || delivery(command.id)) return;
    if (version !== command.draft_version) throw Error("草稿已变化，请核对后重新发送。");
    const input: QueuedChatDraft = {
      id: command.id, text: record.draft ?? "", thread_id: record.thread_id,
      attachments: record.gui_attachments ?? [], skill_refs: record.gui_skill_refs ?? [],
      context_refs: record.context_refs ?? [],
    };
    record.queued_drafts = validateQueuedChatDrafts([...drafts,input]);
    record.draft = record.gui_draft = "";
    record.gui_attachments = [];
    record.gui_skill_refs = [];
    record.context_refs = [];
    record.draft_version = version + 1;
    return;
  }
  if(!existing)throw Error("原待发消息已变化。");
  if(command.action==="move"||command.action==="edit"){
    if(drafts.some(item=>delivery(item.id)))throw Error("请先核对原消息的投递结果。");
    if(command.action==="move"){
      const target=drafts.findIndex(item=>item.id===command.target);
      if(target<0||!Array.isArray(command.order)||command.order.length!==drafts.length||drafts.some((item,i)=>command.order?.[i]!==item.id))throw Error("待发顺序已变化，请重新选择。");
      drafts.splice(drafts.indexOf(existing),1);drafts.splice(target,0,existing);
    }else{
      const text=command.text;
      if(command.original!==existing.text||typeof text!=="string"||text.trimStart().startsWith("/"))throw Error("请核对原消息，命令需从输入框发出。");
      drafts[drafts.indexOf(existing)]={...existing,text,skill_refs:skillsInText(text,existing.skill_refs)};
    }
    record.queued_drafts=validateQueuedChatDrafts(drafts);
    return;
  }
  if(!["restore","discard"].includes(command.action))throw Error("待发操作无效。");
  const state = delivery(command.id);
  if (state && state !== "rejected") throw Error("请先核对原消息的投递结果。");
  if (command.action === "restore") {
    if (version !== command.draft_version || record.draft || record.gui_attachments?.length ||
        record.gui_skill_refs?.length || record.context_refs?.length) throw Error("请先保存并清空当前输入，再恢复待发消息。");
    record.draft = record.gui_draft = existing.text;
    record.gui_attachments = existing.attachments;
    record.gui_skill_refs = existing.skill_refs;
    record.context_refs = existing.context_refs;
    record.draft_version = version + 1;
  }
  record.queued_drafts = drafts.filter(draft => draft.id !== command.id);
}
