import path from "node:path";
import {mcpIdentityKey,type AgentMcpIdentity,type AgentMcpServer,type AgentMcpStatus} from "../../shared/agent-mcp.ts";

type Request=(method:string,params:unknown)=>Promise<any>;
type Owner={file:string;version:string;enabled:boolean};
export type CodexMcpInventory={servers:AgentMcpServer[];owners:Map<string,Owner>;authenticated:Set<string>};
const record=(v:unknown):v is Record<string,any>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const text=(v:unknown,max=256):v is string=>typeof v==="string"&&v.length>0&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
const runtime:Record<string,AgentMcpStatus>={connected:"connected",notStarted:"not-started",starting:"pending",authenticationRequired:"needs-auth",failed:"failed",cancelled:"failed",disabled:"disabled"};

/** 配置只在主进程解析；向工作面交付有界状态与能力，不交付环境、地址或工具定义。 */
export async function readCodexMcp(request:Request,scope:{cwd:string;home:string;thread?:string;owned?:Set<string>;check():void}):Promise<CodexMcpInventory>{
 const config=await request("config/read",{includeLayers:true,cwd:scope.cwd});scope.check();
 if(!record(config)||!record(config.config))throw Error("MCP配置回包无法核对。");
 const configured=record(config.config.mcp_servers)?config.config.mcp_servers:{};
 if(Object.keys(configured).length>256)throw Error("MCP服务器超过读取预算。");
 const layers=Array.isArray(config.layers)?config.layers:[],owners=new Map<string,Owner>(),sources=new Map<string,AgentMcpServer["source"]>();
 for(const name of Object.keys(configured)){
  if(!text(name,160)||!/^[\w:@/.-]+$/.test(name))throw Error("MCP服务器身份无法核对。");
  const declaring=layers.filter(layer=>record(layer)&&!layer.disabledReason&&record(layer.config?.mcp_servers)&&Object.hasOwn(layer.config.mcp_servers,name));
  const users=declaring.filter(layer=>layer.name?.type==="user"&&!layer.name.profile);
  const overrides=declaring.filter(layer=>layer.name?.type!=="user"||layer.name.profile);
  const user=users.length===1?users[0]:undefined;
  const source=declaring.some(layer=>layer.name?.type==="sessionFlags")?"session":declaring.some(layer=>layer.name?.type==="project")?"project":user?"user":null;
  sources.set(name,source);
  // 默认文件必须与已核验的CODEX_HOME一致，不把profile或更高层覆盖写成另一个用户配置。
  if(user&&!overrides.length&&/^[\w-]+$/.test(name)&&text(user.version)&&typeof user.name?.file==="string"&&path.isAbsolute(user.name.file)&&path.resolve(user.name.file)===path.resolve(scope.home,"config.toml")&&record(user.config.mcp_servers[name]))owners.set(name,{file:user.name.file,version:user.version,enabled:user.config.mcp_servers[name].enabled!==false});
 }
 const rows:AgentMcpServer[]=[],seen=new Set<string>(),authenticated=new Set<string>();
 if(scope.thread){
  const cursors=new Set<string>();let cursor:string|undefined;
  for(let page=0;page<20;page++){
   const reply=await request("mcpServerStatus/list",{threadId:scope.thread,detail:"toolsAndAuthOnly",limit:32,...(cursor?{cursor}:{})});scope.check();
   if(!record(reply)||!Array.isArray(reply.data))throw Error("MCP状态回包无法核对。");
   for(const entry of reply.data){
    if(!record(entry)||!text(entry.name,160)||!/^[\w:@/.-]+$/.test(entry.name)||entry.environmentId!=null&&!text(entry.environmentId))throw Error("MCP注册身份无法核对。");
    const identity:AgentMcpIdentity={name:entry.name,environment_id:entry.environmentId??null},key=mcpIdentityKey(identity);
    if(seen.has(key)||rows.length>=256)throw Error("MCP注册重复或超过读取预算。");seen.add(key);
    const bot=identity.environment_id===null&&!entry.pluginId&&scope.owned?.has(entry.name);
    const own=!bot&&identity.environment_id===null&&!entry.pluginId?owners.get(entry.name):undefined;
    const disabled=identity.environment_id===null&&!entry.pluginId&&configured[entry.name]?.enabled===false;
    const status:AgentMcpStatus=disabled?"disabled":entry.runtimeStatus?runtime[entry.runtimeStatus]??"pending":entry.authStatus==="notLoggedIn"?"needs-auth":entry.toolsError?"failed":"connected";
    if(status==="connected"&&["oAuth","bearerToken"].includes(entry.authStatus))authenticated.add(key);
    rows.push({...identity,status,source:entry.pluginId?"plugin":bot?"bot":sources.get(entry.name)??null,tool_count:status==="connected"&&record(entry.tools)?Object.keys(entry.tools).length:null,can_sign_in:status!=="disabled"&&(entry.authStatus==="notLoggedIn"||entry.authStatus==="oAuth"),can_reconnect:status==="failed",can_toggle:!!own,...(own?{config_version:own.version}:{})});
   }
   if(reply.nextCursor==null)break;
   if(!text(reply.nextCursor,4096)||cursors.has(reply.nextCursor)||page===19)throw Error("MCP分页未结束或游标重复，未使用不完整目录。");
   cursor=reply.nextCursor;cursors.add(cursor);
  }
 }
 for(const name of Object.keys(configured)){
  if(rows.some(row=>row.name===name&&row.environment_id===null))continue;
  const own=owners.get(name);
  rows.push({name,environment_id:null,status:configured[name]?.enabled===false?"disabled":"not-started",source:sources.get(name)??null,tool_count:null,can_sign_in:false,can_reconnect:false,can_toggle:!!own,...(own?{config_version:own.version}:{})});
 }
 if(rows.length>256)throw Error("MCP服务器超过读取预算。");
 return {servers:rows,owners,authenticated};
}

export function mcpWebUrl(value:unknown){
 if(typeof value!=="string"||value.length>8192)return;
 try{const url=new URL(value);if(["https:","http:"].includes(url.protocol)&&!url.username&&!url.password)return url.href;}catch{}
}
export const mcpFailure=(action?:string)=>action==="toggle"?"MCP启停未完成，请核对原设置或原操作。":action==="sign_in"?"MCP登录未完成，请核对原登录或原操作。":action==="reconnect"?"MCP重连未完成，请核对原操作。":"无法读取MCP服务器，请重试原读取。";
