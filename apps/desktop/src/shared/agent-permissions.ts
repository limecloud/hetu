import profiles from "../../../../contracts/agent-permissions.json" with {type:"json"};
import {externalProvider} from "./external-ai.ts";

export type AgentPermissionMode="ask"|"accept-edits"|"auto"|"full-access";
export type CodexPermission={approvalPolicy:"on-request"|"never";approvalsReviewer:"user"|"auto_review";sandbox:"read-only"|"workspace-write"|"danger-full-access"};

export function isAgentPermissionMode(value:unknown):value is AgentPermissionMode {
  return typeof value==="string"&&Object.values(profiles).some(profile=>Object.hasOwn(profile,value));
}
/** 能力目录和启动参数共用；没有实际适配的引擎只保留原启动合同。 */
export function botPermissionModes(client:string):AgentPermissionMode[] {
  const context=externalProvider(client).context,profile=profiles[context as keyof typeof profiles];
  return profile?Object.keys(profile) as AgentPermissionMode[]:[];
}
export function validateBotPermission(client:string,mode:unknown):void {
  if(mode===undefined||mode===null)return;
  if(!isAgentPermissionMode(mode)||!botPermissionModes(client).includes(mode))throw Error("此引擎尚无所选权限模式的启动适配，原配置保持。");
}
export function codexPermission(mode:AgentPermissionMode):CodexPermission {
  validateBotPermission("codex",mode);
  return {...profiles.codex[mode as keyof typeof profiles.codex]} as CodexPermission;
}
export function externalPermissionArgs(client:string,mode?:AgentPermissionMode):string[] {
  validateBotPermission(client,mode);if(!mode)return [];
  if(externalProvider(client).context==="codex"){
    const policy=codexPermission(mode);
    return ["-a",policy.approvalPolicy,"-s",policy.sandbox,"-c","approvals_reviewer="+JSON.stringify(policy.approvalsReviewer)];
  }
  return [...profiles.claude[mode].args];
}
