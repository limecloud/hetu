import path from "node:path";
import {lstat} from "node:fs/promises";
import {isDeepStrictEqual} from "node:util";
import {sameWork,type WorkRef} from "@hetu/plugin-sdk";
import {EngineCatalog,discoverEngines} from "./agent/engines.ts";
import {externalExecution} from "./external-execution.ts";
import {BotResourceJournal} from "./bot-resource-journal.ts";
import {readBotSkillConfiguration,scanBotSkillProject} from "./agent/bot-skills.ts";
import {ComputerSettings,computerHelperPath} from "./computer-settings.ts";
import {RecoveryStore} from "./recovery.ts";
import {validateLaunchChoices} from "../shared/agent-model.ts";
import {isAgentPermissionMode} from "../shared/agent-permissions.ts";
import {validBotHomeRef,validBotHomePath,type BotHomeOpen} from "../shared/bot-home.ts";
import {BotUpkeepService} from "./bot-upkeep-service.ts";

export type ExecutionSettingsMethod="bots"|"computer"|"computer_skill"|"runtime_catalog"|"runtime_models";
export function isExecutionSettings(method:string):method is ExecutionSettingsMethod{return ["bots","computer","computer_skill","runtime_catalog","runtime_models"].includes(method);}

const botChanges=["update","pause","resume","archive","restore"];
const toolChanges=["tools_put","tools_remove"];
const skillChanges=["skills_put","skills_project_put","skills_remove"];
const homeChanges=["home_write","home_archive","memory_edit","memory_forget","memory_undo","memory_apply"];

const record=(value:any)=>!!value&&typeof value==="object"&&!Array.isArray(value);
const only=(value:any,keys:string[])=>record(value)&&Object.keys(value).every(key=>keys.includes(key));
const botExecution=(value:any)=>{
  if(!only(value,["provider_id","surface","model_id","reasoning_effort","service_tier"])||!["provider_id","surface","model_id"].every(key=>typeof value[key]==="string"))return false;
  try{validateLaunchChoices({client:value.provider_id,surface:value.surface,model:value.model_id,reasoning_effort:value.reasoning_effort,service_tier:value.service_tier});return true;}catch{return false;}
};
const botChange=(input:any)=>only(input,["method","expected_ref","patch","operation_key"])&&botChanges.includes(input.method)&&typeof input.operation_key==="string"&&input.operation_key.length>0&&
  only(input.expected_ref,["bot_id","revision","sha256"])&&typeof input.expected_ref.bot_id==="string"&&Number.isSafeInteger(input.expected_ref.revision)&&input.expected_ref.revision>0&&/^[a-f0-9]{64}$/.test(input.expected_ref.sha256)&&
  (input.method==="update"?only(input.patch,["name","purpose","execution","permission_mode","memory_upkeep"])&&Object.keys(input.patch).length>0&&Object.entries(input.patch).every(([key,value])=>key==="execution"?botExecution(value):key==="permission_mode"?value===null||isAgentPermissionMode(value):key==="memory_upkeep"?only(value,["enabled","every"])&&typeof(value as any).enabled==="boolean"&&["night","week"].includes((value as any).every):typeof value==="string"):input.patch===undefined);
const toolChange=(input:any)=>only(input,["method","expected_ref","expected_tools_ref","name","previous_name","server","operation_key"])&&toolChanges.includes(input.method)&&typeof input.operation_key==="string"&&!!input.operation_key&&typeof input.name==="string"&&record(input.expected_ref)&&record(input.expected_tools_ref)&&(input.method==="tools_remove"?input.server===undefined&&input.previous_name===undefined:record(input.server)&&(input.previous_name===undefined||typeof input.previous_name==="string"));

const skillChange=(input:any)=>only(input,["method","expected_ref","expected_skills_ref","source_id","label","root","files","package_sha256","operation_key"])&&skillChanges.includes(input.method)&&record(input.expected_ref)&&record(input.expected_skills_ref)&&typeof input.source_id==="string"&&typeof input.operation_key==="string"&&!!input.operation_key&&(input.method==="skills_remove"||typeof input.label==="string"&&(input.method==="skills_project_put"?typeof input.root==="string":Array.isArray(input.files)&&typeof input.package_sha256==="string"));
const homeChange=(input:any)=>{
  if(input?.method==="memory_apply")return only(input,["method","expected_ref","expected_home_revision","changes","operation_key"])&&record(input.expected_ref)&&Number.isSafeInteger(input.expected_home_revision)&&input.expected_home_revision>0&&typeof input.operation_key==="string"&&!!input.operation_key&&Array.isArray(input.changes)&&input.changes.length>0&&input.changes.length<=16&&input.changes.every((row:any)=>only(row,["expected_file_ref","content"])&&validBotHomeRef(row.expected_file_ref,input.expected_ref.bot_id)&&typeof row.content==="string");
  return only(input,["method","expected_ref","expected_file_ref","content","text","fact_ref","history_id","operation_key"])&&homeChanges.includes(input.method)&&record(input.expected_ref)&&validBotHomeRef(input.expected_file_ref,input.expected_ref.bot_id)&&typeof input.operation_key==="string"&&!!input.operation_key&&(input.method!=="home_write"||typeof input.content==="string")&&(input.method!=="memory_edit"||typeof input.text==="string")&&(!["memory_forget","memory_edit"].includes(input.method)||input.fact_ref===undefined&&input.method==="memory_edit"||only(input.fact_ref,["line","sha256"])&&Number.isSafeInteger(input.fact_ref.line)&&input.fact_ref.line>=0&&typeof input.fact_ref.sha256==="string"&&/^[a-f0-9]{64}$/.test(input.fact_ref.sha256))&&(input.method!=="memory_undo"||typeof input.history_id==="string");
};

/** 独立桌面的执行设置；作者配置入口不建立机器作品连接。 */
export class ExecutionSettings {
  #catalog:EngineCatalog;
  #computer:ComputerSettings;
  #recovery=new RecoveryStore();
  #botQueue:Promise<unknown>=Promise.resolve();
  #tools:BotResourceJournal;
  #skills:BotResourceJournal;
  #home:BotResourceJournal;
  #upkeep:BotUpkeepService;
  constructor(private options:{profile:string;runtimeDirectory:string;desktopDist:string;cliBinary:string;request(method:string,input:Record<string,unknown>):Promise<any>;inspectConnection():Promise<any>;open(url:string):Promise<unknown>;confirm(message:string,detail:string):Promise<boolean>;works():{work_ref:WorkRef;title:string}[];projects?():{id:string;label:string;root:string}[];changed?(botRef:any):void;openBotFile?(request:BotHomeOpen):Promise<void>}){
    const resourceRequest=(input:Record<string,any>)=>options.request("local_settings/host",{method:"bots",input});
    this.#tools=new BotResourceJournal({profile:options.profile,kind:"tools",label:"工具",budget:1024*1024,valid:toolChange,request:resourceRequest});
    this.#skills=new BotResourceJournal({profile:options.profile,kind:"skills",label:"技能来源",budget:4*1024*1024,valid:skillChange,request:resourceRequest});
    this.#home=new BotResourceJournal({profile:options.profile,kind:"home",label:"Bot资料",budget:2*1024*1024,valid:homeChange,request:resourceRequest});
    this.#upkeep=new BotUpkeepService({list:async()=>{
      const rows:any[]=[];let offset=0,revision:number|undefined;
      do{const page=await resourceRequest({method:"list",offset,limit:128,...(revision?{expected_catalog_revision:revision}:{})});rows.push(...page.bots);revision=page.catalog_revision;if(page.next_offset===null)return rows;offset=page.next_offset;}while(offset<4096);
      throw Error("Bot目录超过计划读取预算。");
    },request:async input=>{const location=await options.request("collaboration/directory",{}),result=await externalExecution(options.cliBinary,location.directory,"hetu.bots.request",input);if(result.status!=="succeeded")throw Object.assign(Error(result.error?.message??"记忆计划回执待核对。"),{code:result.error?.code});return result.data;},changed:()=>options.changed?.(undefined)});
    this.#catalog=new EngineCatalog({directory:path.join(options.profile,"agent-sessions","catalog"),runtimeDirectory:options.runtimeDirectory});
    this.#computer=new ComputerSettings({
      read:async method=>{const location=await options.request("collaboration/directory",{});const value=await externalExecution(options.cliBinary,location.directory,"hetu.computer.request",{method});if(value.status!=="succeeded")throw Error(value.error?.message??"无法读取电脑权限。");return value.data;},
      helper:()=>computerHelperPath(options.runtimeDirectory,options.desktopDist),open:options.open,confirm:options.confirm,
    });
  }
  async #pendingBot(){
    const input=await this.#recovery.read(path.join(this.options.profile,"bot-settings-journal.json"));
    if(input!==null&&!botChange(input))throw Error("原Bot配置恢复记录无效，请保留文件检查。");
    return input as Record<string,any>|null;
  }
  #saveBot(input:Record<string,any>|null){return this.#recovery.write(path.join(this.options.profile,"bot-settings-journal.json"),input,32*1024);}
  async #botRequest(input:Record<string,any>){
    if(["memory_upkeep_read","memory_upkeep_now","memory_upkeep_stop"].includes(input.method)){
      if(!only(input,["method","bot_id","operation_key"])||typeof input.bot_id!=="string"||input.method==="memory_upkeep_now"&&(typeof input.operation_key!=="string"||!input.operation_key))throw Error("记忆计划需要原Bot及操作键。");
      if(input.method==="memory_upkeep_now")return this.#upkeep.manual(input.bot_id,input.operation_key);
      return input.method==="memory_upkeep_stop"?this.#upkeep.stop(input.bot_id):this.#upkeep.read(input.bot_id);
    }
    if(input.method==="home_open"){
      if(!only(input,["method","bot_id","path"])||!validBotHomePath(input.path)||typeof input.bot_id!=="string"||!this.options.openBotFile)throw Error("当前宿主无法打开Bot资料标签。");
      const value=await this.options.request("local_settings/host",{method:"bots",input:{method:"get",bot_id:input.bot_id}});
      await this.options.request("local_settings/host",{method:"bots",input:{method:"home_get",bot_id:input.bot_id,path:input.path,limit:1}});
      const request:BotHomeOpen={request_id:crypto.randomUUID(),bot_id:value.bot_ref.bot_id,path:input.path,...(value.bot.work_ref?{work_ref:value.bot.work_ref}:{})};await this.options.openBotFile(request);return {opened:true};
    }
    if(homeChanges.includes(input.method)||["home_pending","home_recover","home_acknowledge"].includes(input.method))return this.#home.request(input);
    if(["skills_pending","skills_recover","skills_acknowledge"].includes(input.method))return this.#skills.request(input);
    if(input.method==="skills_project_put"){
      if(!only(input,["method","expected_ref","expected_skills_ref","project_id","operation_key"])||typeof input.project_id!=="string")throw Error("请从已登记项目选择技能来源。");
      const project=this.options.projects?.().find(row=>row.id===input.project_id);if(!project)throw Error("原项目已不在创作库中，请重新选择。");
      let label="";for(const character of project.label){if(Buffer.byteLength(label+character)>200)break;label+=character;}
      return this.#skills.request({method:input.method,expected_ref:input.expected_ref,expected_skills_ref:input.expected_skills_ref,source_id:"project-"+project.id,label,root:project.root,operation_key:input.operation_key});
    }
    if(skillChanges.includes(input.method))return this.#skills.request(input);
    if(input.method==="skills_view"){
      if(!only(input,["method","bot_id"])||typeof input.bot_id!=="string")throw Error("技能来源需要确切Bot。");
      const value=await this.options.request("local_settings/host",{method:"bots",input:{method:"get",bot_id:input.bot_id}}),location=await this.options.request("collaboration/directory",{});
      const configuration=await readBotSkillConfiguration(location.directory,{bot_ref:value.bot_ref,name:value.bot.config.name,purpose:value.bot.config.purpose},value.bot.work_ref??undefined,true);return configuration!.inventory;
    }
    if(input.method==="skills_projects"){
      if(!only(input,["method","query","offset","limit"])||input.query!==undefined&&(typeof input.query!=="string"||input.query.length>200))throw Error("项目目录不接受路径。");
      const rows=(this.options.projects?.()??[]).filter(row=>!input.query||row.label.toLowerCase().includes(input.query.toLowerCase())),offset=input.offset??0,limit=input.limit??32;
      if(!Number.isSafeInteger(offset)||offset<0||offset>rows.length||!Number.isSafeInteger(limit)||limit<1||limit>64)throw Error("项目目录分页无效。");
      const selected=rows.slice(offset,offset+limit),projects=[];for(let index=0;index<selected.length;index+=4)projects.push(...await Promise.all(selected.slice(index,index+4).map(async project=>{try{await lstat(project.root);const value=await scanBotSkillProject(project.root);return {id:project.id,label:project.label,status:value.skills.length?"ready":"empty",skills:value.skills.length};}catch(error){return {id:project.id,label:project.label,status:(error as NodeJS.ErrnoException).code==="ENOENT"?"missing":"invalid",skills:0};}})));
      return {projects,total:rows.length,next_offset:offset+limit<rows.length?offset+limit:null};
    }
    if(toolChanges.includes(input.method)||["tools_pending","tools_recover","tools_acknowledge"].includes(input.method))return this.#tools.request(input);
    if(input.method==="pending"){
      if(Object.keys(input).length!==1)throw Error("原配置查询不接受额外参数。");
      return this.#pendingBot();
    }
    if(input.method==="acknowledge"){
      if(Object.keys(input).length!==2||typeof input.operation_key!=="string")throw Error("原配置回执确认参数无效。");
      const pending=await this.#pendingBot();
      if(!pending)return {acknowledged:true};
      if(pending.operation_key!==input.operation_key)throw Error("原配置操作键不匹配，恢复记录仍保留。");
      const result=await this.options.request("local_settings/host",{method:"bots",input:{method:"operation",operation_key:input.operation_key}});
      if(!["succeeded","rejected"].includes(result.state))throw Error("原配置操作仍待核对，恢复记录仍保留。");
      await this.#saveBot(null);return {acknowledged:true};
    }
    const writing=botChanges.includes(input.method);
    if(writing){
      if(!botChange(input))return {state:"rejected",operation_key:input.operation_key,error:{code:"invalid_input",message:"Bot设置只接受已有配置及固定引用。"}};
      const pending=await this.#pendingBot();
      if(pending&&!isDeepStrictEqual(pending,input))throw Error("原Bot配置操作结果待核对，请先查询或继续原操作。");
      // 固定输入先落盘；窗口关闭或进程重启后仍只查询、继续原键。
      await this.#saveBot(input);
    }
    let value;
    try{value=await this.options.request("local_settings/host",{method:"bots",input});}
    catch(error){
      const fault=error as Error&{code?:string};
      if(writing&&["revision_conflict","invalid_input","unsupported_capability","operation_conflict","forbidden","hetu.budget_exceeded"].includes(fault.code??"")){
        await this.#saveBot(null);
        return {state:"rejected",operation_key:input.operation_key,error:{code:fault.code,message:fault.message}};
      }
      throw error;
    }
    if(writing||input.method==="operation"){
      // Core已完成不代表页面收到回执；页面核对后另行确认并清除恢复记录。
      if(value.state==="succeeded")this.options.changed?.(value.bot_ref);
    }
    const title=(bot:any)=>bot.work_ref?this.options.works().find(work=>sameWork(work.work_ref,bot.work_ref))?.title??"未登记作品":"创作库筹备";
    if(value.bots)value.bots=value.bots.map((row:any)=>({...row,work_title:title(row.bot)}));
    if(value.bot)value.work_title=title(value.bot);
    return value;
  }
  async request(method:ExecutionSettingsMethod,input:Record<string,any>={}){
    if(!input||typeof input!=="object"||Array.isArray(input))throw Error("执行设置参数无效。");
    if(method==="bots"){
      if(input.method==="pending"||input.method==="resources"||input.method==="skills_view"||input.method==="skills_projects"||input.method?.startsWith("memory_upkeep_"))return this.#botRequest(input);
      const result=this.#botQueue.catch(()=>{}).then(()=>this.#botRequest(input));
      this.#botQueue=result;return result;
    }
    if(method==="computer")return this.#computer.request(input);
    if(method==="runtime_models"){
      if(Object.keys(input).length!==1||typeof input.client!=="string")throw Error("模型发现需要明确的引擎。");
      return this.#catalog.models(input.client);
    }
    if(Object.keys(input).length)throw Error("此设置读取不接受参数。");
    if(method==="runtime_catalog")return discoverEngines(this.options.runtimeDirectory);
    return this.options.inspectConnection();
  }
  startUpkeep(){this.#upkeep.start();}
  suspendUpkeep(){return this.#upkeep.suspend();}
  resumeUpkeep(){this.#upkeep.resume();}
  close(){return this.#upkeep.close();}
}
