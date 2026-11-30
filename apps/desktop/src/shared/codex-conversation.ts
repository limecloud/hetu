import type {SessionSnapshot} from "../agent-session-contract.ts";
import type {ExternalCommand} from "./external-command.ts";

export const CODEX_COMMAND_REVISION=3;
export type CodexConversationCommand="clear"|"compact"|"goal";
export function codexExecutableCommands(snapshot:SessionSnapshot):ExternalCommand[]{
 if(snapshot.client!=="codex")return [];
 return [
  ...(snapshot.capabilities?.conversation?[{name:"clear",description:"清除当前上下文"},...(snapshot.thread_id?[{name:"compact",description:"压缩当前上下文"}]:[])]:[]),
  ...(snapshot.capabilities?.goal?[{name:"goal",description:"设置或管理持续目标",argument_hint:"目标 | pause | resume | clear"}]:[]),
 ];
}
/** GUI只装配适配器已接通的宿主能力，PTY目录仍归原生客户端。 */
export function codexComposerCommands(snapshot:SessionSnapshot):ExternalCommand[]{
 if(snapshot.client!=="codex")return [];
 return [
  ...(snapshot.capabilities?.models&&snapshot.model?[{name:"model",description:"选择模型"},...(snapshot.reasoning_effort?[{name:"effort",description:"选择推理强度"}]:[])]:[]),
  ...(snapshot.capabilities?.mcp?[{name:"mcp",description:"查看和管理MCP服务器"}]:[]),
  ...codexExecutableCommands(snapshot),
 ];
}
