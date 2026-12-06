import type { WorkRef } from "@hetu/plugin-sdk";
import { impactClipKey, maxAdditionalImpactSources, type ImpactClip } from "../writing-prompts.ts";

export type StagedImpactClip = {reference: ImpactClip; title: string; seconds: [number, number]};
const impactClips = new Map<string, StagedImpactClip[]>();
export function stagedImpactClips(work: WorkRef) {
  return impactClips.get(work.workspace_id) ?? [];
}
export function stageImpactClip(work: WorkRef, clip: StagedImpactClip) {
  const current = stagedImpactClips(work);
  const key = impactClipKey(clip.reference);
  if (current.some(item => impactClipKey(item.reference) === key)) return "existing";
  if (current.length >= maxAdditionalImpactSources) return "full";
  impactClips.set(work.workspace_id, [...current, clip]);
  return "added";
}
export function removeStagedImpactClip(work: WorkRef, key: string) {
  const remaining = stagedImpactClips(work).filter(item => impactClipKey(item.reference) !== key);
  if (remaining.length) impactClips.set(work.workspace_id, remaining);
  else impactClips.delete(work.workspace_id);
  return remaining;
}

export const documentSelectionKey = (work: WorkRef) =>
 "hetu-document:" + work.workspace_id + ":" + work.kind + ":" + work.object_id;

/** 阅读位置属于当前视图会话；MCP沙箱无Web Storage时保留在同一视图内存。 */
const positions=new Map<string,string>();
export const viewStorage={
 getItem(key:string){try{return sessionStorage.getItem(key)??positions.get(key)??null;}catch{return positions.get(key)??null;}},
 setItem(key:string,value:string){positions.set(key,value);try{sessionStorage.setItem(key,value);}catch{/* 无同源存储的MCP沙箱使用当前视图会话。 */}},
};
