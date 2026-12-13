import {lstat,mkdir,readFile,stat} from "node:fs/promises";
import {createHash} from "node:crypto";
import {atomicJson} from "./session-storage.ts";
import {verifyCodexIdentity,validIdentityBinding} from "./codex-identity.ts";
import {execFile} from "node:child_process";
import {stripVTControlCharacters} from "node:util";
import path from "node:path";
import {engineSearchEnvironment,runnableCommand,executableCandidates,providerSearchPaths} from "./command-resolution.ts";
import {loginShell,readLoginShellEnvironment} from "./shell-environment.ts";
import type {AgentEngine,AgentEngineId,AgentModel,SessionLaunch} from "../../agent-session-contract.ts";
import {resolveCodexCommand} from "./codex-command.ts";
import {CodexRpc,readCodexModels} from "./codex-rpc.ts";
import desktopPackage from "../../../package.json" with {type:"json"};
import {externalProviders,externalProvider} from "../../shared/external-ai.ts";
import {hasExternalProtocol} from "./external-conversation-registry.ts";
import {codexModelOptions,validateLaunchChoices,validateModelChoices} from "../../shared/agent-model.ts";

const definitions:AgentEngine[]=[
  {id:"shell",name:"终端",available:false,chat:false,models:false},
  ...externalProviders.map(provider=>({id:provider.id,name:provider.label,available:false,chat:provider.id==="codex"||hasExternalProtocol(provider.structured?.protocol),models:provider.id==="codex"||provider.id==="qoder-cn",...(provider.structured?{protocol:provider.structured.protocol,minimum_versions:provider.structured.minimumVersions?[...provider.structured.minimumVersions]:undefined}:{})})),
];
export function validEngineId(id:unknown):id is AgentEngineId{return typeof id==="string"&&definitions.some(item=>item.id===id);}
export const engineName=(id:string)=>definitions.find(item=>item.id===id)?.name??"终端";
export const machineClient=(id:string)=>id==="codex"?"codex":["claude-code","claude-agent-teams"].includes(id)?"claude-code":"generic";

function shellCommands() {
  if (process.platform !== "win32") return [process.env.SHELL || loginShell()];
  const commands = ["pwsh.exe", "powershell.exe"];
  if (process.env.SystemRoot)
    commands.push(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  const commandPrompt = process.env.ComSpec || process.env.COMSPEC;
  if (commandPrompt) commands.push(commandPrompt);
  return [...commands, "cmd.exe"];
}

/** 复用登录Shell寻址，只解析已安装入口，不修改全局配置或自动安装。 */
export async function resolveEngine(id:AgentEngineId,runtimeDirectory?:string,surface:SessionLaunch["surface"]="tui"){
  if(!definitions.some(item=>item.id===id))throw Error("请选择有效的终端引擎。");
  if(id==="codex")return resolveCodexCommand(runtimeDirectory);
  const {paths,env}=await engineSearchEnvironment(runtimeDirectory);
  const override=process.env["HETU_"+id.replaceAll("-","_").toUpperCase()+"_BIN"];
  const provider=id==="shell"?undefined:externalProvider(id);
  const dedicated=surface==="gui"?provider?.structured?.command:undefined;
  const commands = dedicated?[dedicated]:override?[override]:provider?.commands??shellCommands();
  const search=providerSearchPaths(id,paths,env);
  for(const command of commands)for(const candidate of executableCandidates(command,search)){
    if(await runnableCommand(candidate)){
      for(const required of provider?.requiredCommands??[])if(required!==dedicated&&!(await Promise.all(executableCandidates(required,search).map(candidate=>runnableCommand(candidate)))).some(Boolean))throw Error(engineName(id)+"缺少必需命令。");
      return {binary:candidate,env:{...env,PATH:[path.dirname(candidate),...search].join(path.delimiter)}};
    }
  }
  throw Error("未找到"+engineName(id)+"，请先安装对应客户端。");
}
export async function discoverEngines(runtimeDirectory?:string):Promise<AgentEngine[]>{
  await readLoginShellEnvironment(true);
  return Promise.all(definitions.map(async definition=>{
    const available=!!await resolveEngine(definition.id,runtimeDirectory).catch(()=>undefined);
    if(!available&&definition.id!=="shell"&&externalProvider(definition.id).structured?.command&&await resolveEngine(definition.id,runtimeDirectory,"gui").catch(()=>undefined))return {...definition,available:true,terminal:false};
    return {...definition,available};
  }));
}

function qoderModels(output:string):AgentModel[]{
  const models=new Map<string,AgentModel>();
  for(const raw of stripVTControlCharacters(output).split(/\r?\n/)){
    const line=raw.trim();
    if(!line||line==="MODEL"||/[\u0000-\u001f\u007f]/.test(line))continue;
    const match=/^(.+\S|\S)\s+\(([^()\s]+)\)$/.exec(line);
    const id=match?.[2]??line;
    if(id.length>255||/^-|[()\s]|[…:.,;]$/.test(id)||models.has(id))continue;
    models.set(id,{id,name:match?.[1]??id,efforts:[]});
    if(models.size>500)throw Error("模型目录超过显示预算。");
  }
  return [...models.values()];
}

const catalogLifetime=6*60*60*1000;
const catalogBudget=1024*1024;
async function configStamp(env:NodeJS.ProcessEnv,cwd:string,name:string){
  const home=process.platform==="win32"?env.USERPROFILE:env.HOME;
  const root=env.CODEX_HOME||(home&&path.join(home,".codex"));
  if(!root)return null;
  const config=path.resolve(cwd,root,name);
  try{
    const file=await stat(config,{bigint:true});
    return file.isFile()?[config,...[file.dev,file.ino,file.size,file.mtimeNs,file.ctimeNs].map(String)]:null;
  }catch(error){return (error as NodeJS.ErrnoException).code==="ENOENT"?[config]:null;}
}

async function savedCatalog(file:string,stamp:string){
  try{
    const info=await lstat(file);
    if(!info.isFile()||info.size>catalogBudget)return;
    const row=JSON.parse(await readFile(file,"utf8"));
    if(row.version!==1||row.stamp!==stamp||!validIdentityBinding(row.binding)||!Number.isSafeInteger(row.time)||row.time>Date.now()||Date.now()-row.time>=catalogLifetime)return;
    if(!Array.isArray(row.models)||!row.models.length||row.models.length>500)return;
    for(const model of row.models){
      if(typeof model.id!=="string"||typeof model.name!=="string"||!Array.isArray(model.efforts)||!model.efforts.every((item:unknown)=>typeof item==="string"))return;
      if(!Array.isArray(model.service_tiers)||!model.service_tiers.every((tier:any)=>typeof tier.id==="string"&&typeof tier.name==="string"&&typeof tier.description==="string"))return;
      if(!model.effort_descriptions||Object.values(model.effort_descriptions).some(item=>typeof item!=="string"))return;
      if([model.description,model.default_effort,model.default_service_tier??undefined].some(item=>item!==undefined&&typeof item!=="string"))return;
    }
    return row;
  }catch{return;}
}

/** 只探测模型目录，不创建线程或提交模型轮次。 */
export class EngineCatalog {
  #models?:{stamp:string;expires:number;result:Promise<{models:AgentModel[];time:number}>};
  private options:{directory:string;runtimeDirectory?:string};
  constructor(options:{directory:string;runtimeDirectory?:string}){this.options=options;}
  async models(client:AgentEngineId):Promise<AgentModel[]>{
    if(client==="qoder-cn"){
      const {binary,env}=await resolveEngine(client,this.options.runtimeDirectory);
      const cwd=this.options.directory;
      await mkdir(cwd,{recursive:true,mode:0o700});
      const output=await new Promise<string>((resolve,reject)=>{
        execFile(binary,["--list-models"],{cwd,env,timeout:5000,killSignal:"SIGKILL",maxBuffer:128*1024,windowsHide:true},
          (error,stdout)=>error?reject(Error("无法读取 Qoder CLI China 模型目录。")):resolve(stdout)).stdin?.end();
      });
      return qoderModels(output);
    }
    if(client!=="codex")return [];
    const command=await resolveEngine("codex",this.options.runtimeDirectory);
    const [file,config,account]=await Promise.all([stat(command.binary),configStamp(command.env,this.options.directory,"config.toml"),configStamp(command.env,this.options.directory,"auth.json")]);
    if(!config||!account){this.#models=undefined;return (await this.#read(command)).models;}
    const stamp=createHash("sha256").update(JSON.stringify([command.binary,command.env.CODEX_HOME,command.env.HOME,config,account,file.dev,file.ino,file.size,file.mtimeMs,file.ctimeMs])).digest("hex");
    if(this.#models?.stamp===stamp&&Date.now()<this.#models.expires)return (await this.#models.result).models;
    const entry={stamp,expires:Infinity,result:this.#read(command,stamp)};
    this.#models=entry;
    try{
      const {models,time}=await entry.result;
      if(models.length)entry.expires=time+catalogLifetime;
      return models;
    }finally{
      if(entry.expires===Infinity&&this.#models===entry)this.#models=undefined;
    }
  }
  async #read(command:Awaited<ReturnType<typeof resolveCodexCommand>>,stamp?:string):Promise<{models:AgentModel[];time:number}>{
    await mkdir(this.options.directory,{recursive:true,mode:0o700});
    const rpc=new CodexRpc({...command,args:["app-server"],cwd:this.options.directory,message:()=>{},disconnected:()=>{}});
    try{
      await rpc.open();await rpc.request("initialize",{clientInfo:{name:"hetu-model-catalog",version:desktopPackage.version},capabilities:{experimentalApi:true}});rpc.write({method:"initialized",params:{}});
      const file=path.join(this.options.directory,"codex-models.json");
      const cached=stamp?await savedCatalog(file,stamp):undefined;
      // 只在本次探测中复用身份回包，账号切换后按新身份重建摘要。
      const replies=new Map<string,Promise<any>>();
      const request=(method:string,params:unknown)=>{
        if(!replies.has(method))replies.set(method,rpc.request(method,params));
        return replies.get(method)!;
      };
      if(cached){
        const verified=await verifyCodexIdentity(request,stamp!,cached.binding).catch(()=>undefined);
        if(verified?.resetScope&&Date.now()-cached.time<catalogLifetime)return {models:cached.models,time:cached.time};
      }
      const identity=stamp?await verifyCodexIdentity(request,stamp).catch(()=>undefined):undefined;
      const models=codexModelOptions((await readCodexModels(rpc)).data),time=Date.now();
      if(identity?.resetScope&&models.length&&this.#models?.stamp===stamp){
        const row={version:1,stamp,time,binding:identity.binding,models};
        if(Buffer.byteLength(JSON.stringify(row))<catalogBudget)await atomicJson(file,row).catch(()=>{});
      }
      return {models,time};
    }finally{await rpc.close();}
  }
  async validate(input:unknown):Promise<SessionLaunch>{
    const value=input as SessionLaunch;
    if(!value||!definitions.some(item=>item.id===value.client)||!["gui","tui"].includes(value.surface))throw Error("会话配置无效。");
    validateLaunchChoices(value);
    if(value.surface==="gui"&&!definitions.find(item=>item.id===value.client)?.chat)throw Error("此引擎使用原生终端。");
    if(value.title!==undefined&&(typeof value.title!=="string"||value.title.trim().length>100))throw Error("会话名称最多100字。");
    await resolveEngine(value.client,this.options.runtimeDirectory,value.surface);
    if(value.model){
      if(typeof value.model!=="string"||value.model.length>255||/[\u0000-\u001f\u007f]/.test(value.model))throw Error("模型标识无效。");
      if(value.client==="codex"){
        validateModelChoices(await this.models(value.client),value);
      }else if(value.surface!=="gui")throw Error("此引擎在创建时模型选择不可用，请使用原生终端。");
    }else if(value.reasoning_effort)throw Error("请先选择对应模型。");
    return {client:value.client,surface:value.surface,...(value.title?.trim()?{title:value.title.trim()}:{}),...(value.model?{model:value.model}:{}),...(value.reasoning_effort?{reasoning_effort:value.reasoning_effort}:{}),...(value.service_tier!==undefined?{service_tier:value.service_tier}:{})};
  }
}
