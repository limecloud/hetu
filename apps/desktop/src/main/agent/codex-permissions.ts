import {codexPermission,type AgentPermissionMode} from "../../shared/agent-permissions.ts";
import type {CodexWireMessage} from "./codex-rpc.ts";

/** 只固定显式Bot权限；有效沙箱来自原生回包，不重建用户的根目录或网络配置。 */
export class CodexBotPermissions {
  #sandbox?:Record<string,unknown>;
  private mode:()=>AgentPermissionMode|undefined;
  constructor(mode:()=>AgentPermissionMode|undefined){this.mode=mode;}
  thread(){return this.mode()?{...codexPermission(this.mode()!),permissions:null}:{approvalPolicy:"on-request",sandbox:"workspace-write"};}
  observe(result:any){
    const mode=this.mode();if(!mode)return;
    const policy=codexPermission(mode),kind={"read-only":"readOnly","workspace-write":"workspaceWrite","danger-full-access":"dangerFullAccess"}[policy.sandbox];
    if(result?.approvalPolicy!==policy.approvalPolicy||result?.approvalsReviewer!==policy.approvalsReviewer||result?.sandbox?.type!==kind){
      this.#sandbox=undefined;throw Error("Codex未确认Bot固定权限，原会话和草稿已保留，没有发送新轮次。");
    }
    this.#sandbox=structuredClone(result.sandbox);
  }
  turn(){
    const mode=this.mode();if(!mode)return {};
    if(!this.#sandbox)throw Error("Bot有效权限尚未核对，没有发送新轮次。");
    const {approvalPolicy,approvalsReviewer}=codexPermission(mode);
    return {approvalPolicy,approvalsReviewer,sandboxPolicy:structuredClone(this.#sandbox),permissions:null};
  }
  enforce(message:CodexWireMessage,cwd:string){
    if(!this.mode())return;
    if(["config/value/write","config/batchWrite"].includes(message.method??""))throw Error("Bot使用固定配置，请在Bot设置修改新聊天的权限。");
    if(["thread/start","thread/resume","thread/fork"].includes(message.method??""))message.params={...message.params,cwd,...this.thread()};
    if(["turn/start","thread/settings/update"].includes(message.method??""))message.params={...message.params,cwd,...this.turn()};
  }
}
