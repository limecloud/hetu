import type {BotBackgroundRun} from "../../shared/bot-background.ts";
import type {CodexWireMessage} from "./codex-rpc.ts";

const record=(value:any):value is Record<string,any>=>!!value&&typeof value==="object"&&!Array.isArray(value);
const managed=new Set(["legacyManagedConfigTomlFromFile","legacyManagedConfigTomlFromMdm"]);
const features=["plugins","hooks","shell_tool","unified_exec","view_image","image_generation","apps","browser_use","in_app_browser","computer_use","multi_agent","memories"];
const reads=new Set(["initialize","initialized","account/read","account/rateLimits/read","config/read","configRequirements/read","model/list","thread/read","thread/loaded/list","thread/goal/get","thread/name/set","thread/unsubscribe","turn/interrupt"]);

/** 限制属于固定运行，不继承或改写Bot的普通聊天权限。 */
export class CodexBackgroundPolicy{
 #config?:Record<string,unknown>;
 #sandbox?:Record<string,unknown>;
 private run:()=>BotBackgroundRun|undefined;
 private cwd:()=>string;
 constructor(run:()=>BotBackgroundRun|undefined,cwd:()=>string){this.run=run;this.cwd=cwd;}
 get active(){return !!this.run();}
 reset(){this.#config=undefined;this.#sandbox=undefined;}
 async prepare(request:(method:string,params:unknown)=>Promise<any>){
  if(!this.active)return;this.reset();const original=JSON.stringify(this.run());
  const value=await request("config/read",{cwd:this.cwd(),includeLayers:true});
  if(original!==JSON.stringify(this.run()))throw Error("后台运行身份已变化，未恢复执行。");
  if(!record(value?.config)||!record(value.origins)||value.config.mcp_servers!==undefined&&!record(value.config.mcp_servers))throw Error("无法核对后台运行的有效MCP配置，未启动轮次。");
  const servers=value.config.mcp_servers??{},names=Object.keys(servers);
  if(names.some(name=>!/^[-A-Za-z0-9_]+$/.test(name)||managed.has(value.origins[`mcp_servers.${name}.enabled`]?.name?.type)))throw Error("后台运行的MCP配置被上层管理或名称无法核对，未启动轮次。");
  this.#config={web_search:"disabled",...Object.fromEntries(features.map(name=>[`features.${name}`,false])),...Object.fromEntries(names.map(name=>[`mcp_servers.${name}.enabled`,false]))};
 }
 outgoing(value:CodexWireMessage):CodexWireMessage{
  if(!this.active||!value.method)return value;
  const method=value.method,params=value.params;
  if(method==="thread/start"||method==="thread/resume"){
   if(!this.#config)throw Error("后台运行限制尚未核对，未恢复线程。");this.#sandbox=undefined;
   return {...value,params:{...params,cwd:this.cwd(),approvalPolicy:"on-request",approvalsReviewer:"user",sandbox:"read-only",permissions:null,config:{...params?.config,...this.#config}}};
  }
  if(method==="turn/start"){
   if(!this.#config||!this.#sandbox)throw Error("后台运行的原生权限尚未确认，未发送输入。");
   return {...value,params:{...params,cwd:this.cwd(),approvalPolicy:"on-request",approvalsReviewer:"user",sandboxPolicy:structuredClone(this.#sandbox),permissions:null}};
  }
  if(!reads.has(method))throw Error("后台记忆整理仅回复固定输入，不执行此原生命令。");
  return value;
 }
 observe(value:any){
  if(!this.active)return;
  if(value?.approvalPolicy!=="on-request"||value?.approvalsReviewer!=="user"||value?.sandbox?.type!=="readOnly"||value.sandbox.networkAccess===true){this.#sandbox=undefined;throw Error("Codex未确认后台只读限制，原运行保持，没有发送输入。");}
  this.#sandbox=structuredClone(value.sandbox);
 }
 assertInteractive(){if(this.active)throw Error("后台记忆整理使用固定单轮输入，不能修改或切换普通会话配置。");}
 reply(value:CodexWireMessage):CodexWireMessage|undefined{
  if(!this.active||value.id===undefined)return;
  if(["item/commandExecution/requestApproval","item/fileChange/requestApproval"].includes(value.method??""))return {id:value.id,result:{decision:"decline"}};
  if(value.method==="mcpServer/elicitation/request")return {id:value.id,result:{action:"decline",content:null,_meta:null}};
  return {id:value.id,error:{code:-32000,message:"后台记忆整理只回复固定输入，不调用工具或请求人工回答。"}};
 }
 toolEvent(value:CodexWireMessage){
  return this.active&&["item/started","item/completed"].includes(value.method??"")&&!["agentMessage","userMessage","reasoning","contextCompaction"].includes(value.params?.item?.type);
 }
}
