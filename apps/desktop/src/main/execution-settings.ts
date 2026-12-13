import path from "node:path";
import {homedir} from "node:os";
import type {BotRunNotice,BotRunNoticeDetails} from "../shared/bot-notifications.ts";
import {lstat,realpath,stat} from "node:fs/promises";
import {isDeepStrictEqual} from "node:util";
import {sameWork,type WorkRef} from "@hetu/plugin-sdk";
import {EngineCatalog,discoverEngines} from "./agent/engines.ts";
import {externalExecution} from "./external-execution.ts";
import {BotResourceJournal} from "./bot-resource-journal.ts";
import {BotItemDrafts,type PublishItemAttachments} from "./bot-item-drafts.ts";
import {SessionAttachments} from "./agent/session-attachments.ts";
import {BotItemAnswers} from "./bot-item-answers.ts";
import {readBotSkillConfiguration,scanBotSkillProject} from "./agent/bot-skills.ts";
import {ComputerSettings,computerHelperPath} from "./computer-settings.ts";
import {RecoveryStore} from "./recovery.ts";
import {validateLaunchChoices} from "../shared/agent-model.ts";
import {isAgentPermissionMode} from "../shared/agent-permissions.ts";
import {validBotHomeRef,validBotHomePath,type BotHomeOpen} from "../shared/bot-home.ts";
import {BotUpkeepService} from "./bot-upkeep-service.ts";
import {BotShares} from "./bot-share.ts";
import {BotSharePublication} from "./bot-share-publication.ts";
import {BotShareReception} from "./bot-share-reception.ts";
import {SkillShareCandidates} from "./skill-share.ts";
import {SkillSharePublication} from "./skill-share-publication.ts";
import {SkillShareReception} from "./skill-share-reception.ts";
import {SkillShareInstall} from "./skill-share-install.ts";
import {engineSearchEnvironment} from "./agent/command-resolution.ts";
import {readBotComputer} from "./bot-computer.ts";
import {validLookSetting} from "../shared/bot-look-around.ts";
import {validBotNotifications} from "../shared/bot-notifications.ts";
import {validAttachmentOwner,validateAttachments} from "../shared/session-attachments.ts";

export type ExecutionSettingsMethod="bots"|"bot_items"|"computer"|"computer_skill"|"runtime_catalog"|"runtime_models"|"skill_share";
export function isExecutionSettings(method:string):method is ExecutionSettingsMethod{return ["bots","bot_items","computer","computer_skill","runtime_catalog","runtime_models","skill_share"].includes(method);}

const botChanges=["update","pause","resume","archive","restore"];
const toolChanges=["tools_put","tools_remove"];
const skillChanges=["skills_put","skills_project_put","skills_remove"];
const homeChanges=["home_write","home_archive","memory_edit","memory_forget","memory_undo","memory_apply"];
const itemChanges=["items_set","items_set_many","items_comment","items_reply","items_snooze","items_snooze_many","items_seen"];
const itemChange=(input:any)=>record(input)&&itemChanges.includes(input.method)&&typeof input.bot_id==="string"&&/^bot_[a-f0-9-]{36}$/.test(input.bot_id)&&typeof input.operation_key==="string"&&!!input.operation_key&&only(input,["method","bot_id","expected_item_ref","expected_item_refs","patch","text","reply_to","draft_text","draft_attachments","attachments","until_ms","through_event_id","expected_catalog_revision","operation_key"]);

const record=(value:any)=>!!value&&typeof value==="object"&&!Array.isArray(value);
const only=(value:any,keys:string[])=>record(value)&&Object.keys(value).every(key=>keys.includes(key));
const botExecution=(value:any)=>{
  if(!only(value,["provider_id","surface","model_id","reasoning_effort","service_tier"])||!["provider_id","surface","model_id"].every(key=>typeof value[key]==="string"))return false;
  try{validateLaunchChoices({client:value.provider_id,surface:value.surface,model:value.model_id,reasoning_effort:value.reasoning_effort,service_tier:value.service_tier});return true;}catch{return false;}
};
const botChange=(input:any)=>only(input,["method","expected_ref","patch","operation_key"])&&botChanges.includes(input.method)&&typeof input.operation_key==="string"&&input.operation_key.length>0&&
  only(input.expected_ref,["bot_id","revision","sha256"])&&typeof input.expected_ref.bot_id==="string"&&Number.isSafeInteger(input.expected_ref.revision)&&input.expected_ref.revision>0&&/^[a-f0-9]{64}$/.test(input.expected_ref.sha256)&&
  (input.method==="update"?only(input.patch,["name","purpose","execution","permission_mode","memory_upkeep","look_around","notifications"])&&Object.keys(input.patch).length>0&&Object.entries(input.patch).every(([key,value])=>key==="execution"?botExecution(value):key==="permission_mode"?value===null||isAgentPermissionMode(value):key==="look_around"?validLookSetting(value):key==="notifications"?validBotNotifications(value):key==="memory_upkeep"?only(value,["enabled","every"])&&typeof(value as any).enabled==="boolean"&&["night","week"].includes((value as any).every):typeof value==="string"):input.patch===undefined);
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
  #items:BotResourceJournal;
  #itemDrafts:BotItemDrafts;
  #itemAnswers:BotItemAnswers;
  #upkeep:BotUpkeepService;
  #look:BotUpkeepService;
  #shares:BotShares;
  #publication:BotSharePublication;
  #reception:BotShareReception;
  #skillShares:SkillShareCandidates;
  #skillPublication:SkillSharePublication;
  #skillReception:SkillShareReception;
  #skillInstall:SkillShareInstall;
  #botMachineRequest:(input:Record<string,any>)=>Promise<any>;
  constructor(private options:{catalog?:EngineCatalog;profile:string;runtimeDirectory:string;desktopDist:string;cliBinary:string;request(method:string,input:Record<string,unknown>):Promise<any>;inspectConnection():Promise<any>;open(url:string):Promise<unknown>;openSkillFolder?(directory:string):Promise<void>;confirm(message:string,detail:string):Promise<boolean>;works():{work_ref:WorkRef;title:string}[];projects?():{id:string;label:string;root:string}[];chooseSkillFolders?():Promise<string[]>;changed?(botRef:any):void;activity?(botId:string,kind:"look-around"|"memory-upkeep"|"items"):void;openBotFile?(request:BotHomeOpen):Promise<void>;botRunFailure?(notice:BotRunNotice):Promise<void>}){
    this.#skillShares = new SkillShareCandidates(options.chooseSkillFolders ?? (async () => { throw Error("当前宿主无法选择技能目录。"); }));
    this.#skillPublication = new SkillSharePublication(path.join(options.profile, "skill-share-recovery"), this.#recovery,
      this.#skillShares, input => options.request("local_settings/host", { method: "skill_share", input }));
    this.#skillReception = new SkillShareReception(input => options.request("local_settings/host", { method: "skill_share", input }));
    this.#skillInstall = new SkillShareInstall({
      journal: path.join(options.profile, "skill-share-install", "operation.json"), recovery: this.#recovery,
      reception: this.#skillReception, home: homedir(), projects: () => options.projects?.() ?? [],
      providerEnvironment: async () => {
        const engines = await discoverEngines(options.runtimeDirectory);
        const { env } = await engineSearchEnvironment(options.runtimeDirectory);
        return { env, available: new Set(engines.filter(engine => engine.available).map(engine => engine.id)) };
      },
      publish: input => options.request("local_settings/host", { method: "skill_install_publish", input }),
    });
    this.#shares = new BotShares(input => options.request("local_settings/host", { method: "bots", input }),
      () => options.projects?.() ?? []);
    this.#publication = new BotSharePublication(options.profile, this.#recovery, this.#shares,
      input => options.request("local_settings/host", { method: "bot_share", input }));
    this.#reception = new BotShareReception(options.profile, this.#recovery,
      input => options.request("local_settings/host", { method: "bot_share", input }));
    const resourceRequest=(input:Record<string,any>)=>options.request("local_settings/host",{method:"bots",input});
    this.#tools=new BotResourceJournal({profile:options.profile,kind:"tools",label:"工具",budget:1024*1024,valid:toolChange,request:resourceRequest});
    this.#skills=new BotResourceJournal({profile:options.profile,kind:"skills",label:"技能来源",budget:4*1024*1024,valid:skillChange,request:resourceRequest});
    this.#home=new BotResourceJournal({profile:options.profile,kind:"home",label:"Bot资料",budget:2*1024*1024,valid:homeChange,request:resourceRequest});
    const verifyItem=(bot_id:string,item_id:string)=>options.request("local_settings/host",{method:"bot_items",input:{method:"items_get",bot_id,item_id}});
    const publishItem:PublishItemAttachments=async(bot_id,item_id,groups,save)=>{
      const scope=await options.request("attachments/item-scope",{bot_id,item_id});
      if(typeof scope?.profile!=="string"||!path.isAbsolute(scope.profile)||!validAttachmentOwner(scope.owner)
          ||!("item_id" in scope.owner)||scope.owner.bot_id!==bot_id||scope.owner.item_id!==item_id)
        throw Error("原事项附件宿主无法核对，输入尚未保存。");
      await new SessionAttachments(scope.profile).publishItem(scope.owner,groups,options.profile,save);
    };
    this.#itemDrafts=new BotItemDrafts(options.profile,verifyItem,publishItem);
    this.#itemAnswers=new BotItemAnswers(options.profile,verifyItem,publishItem);
    this.#items=new BotResourceJournal({
      profile:options.profile,kind:"items",label:"事项",budget:128*1024,valid:itemChange,
      publishRecord:async(input,save)=>{
        if(input.method!=="items_reply")return save();
        const attachments=validateAttachments(input.attachments);
        const draft=validateAttachments(input.draft_attachments);
        if(attachments.length||draft.length)return publishItem(input.bot_id,input.expected_item_ref?.item_id,[attachments,draft],save);
        await save();
      },
      botId:input=>input.bot_id,
      operationInput:input=>({method:"operation",bot_id:input.bot_id,operation_key:input.operation_key}),
      settled:async(input,receipt)=>{await this.#itemDrafts.submitted(input,receipt);await this.#itemAnswers.submitted(input,receipt);},
      request:async input=>{
        const value=await options.request("local_settings/host",{method:"bot_items",input});
        if(itemChanges.includes(input.method)&&value.state==="succeeded")options.activity?.(input.bot_id,"items");
        return value;
      },
    });
    this.#botMachineRequest=async input=>{const location=await options.request("collaboration/directory",{}),result=await externalExecution(options.cliBinary,location.directory,"hetu.bots.request",input);if(result.status!=="succeeded")throw Object.assign(Error(result.error?.message??"后台运行回执待核对。"),{code:result.error?.code});return result.data;};
    const upkeepOptions={list:async()=>{
      const rows:any[]=[];let offset=0,revision:number|undefined;
      do{const page=await resourceRequest({method:"list",offset,limit:128,...(revision?{expected_catalog_revision:revision}:{})});rows.push(...page.bots);revision=page.catalog_revision;if(page.next_offset===null)return rows;offset=page.next_offset;}while(offset<4096);
      throw Error("Bot目录超过计划读取预算。");
    },request:this.#botMachineRequest,failure:async (notice:BotRunNotice)=>{
      if(!options.botRunFailure||!/^bot_[a-f0-9-]{36}$/.test(notice.bot_id))return;
      const file=path.join(options.profile,"bot-run-notifications",notice.kind,notice.bot_id+".json");
      if(await this.#recovery.read(file)===notice.run_id)return;
      // Fix the claimed run before requesting native presentation, even if the app quits during delivery.
      await this.#recovery.write(file,notice.run_id,128);
      await options.botRunFailure(notice);
    }};
    this.#upkeep=new BotUpkeepService({...upkeepOptions,changed:botId=>options.activity?.(botId,"memory-upkeep")});
    this.#look=new BotUpkeepService({...upkeepOptions,kind:"look-around",changed:botId=>options.activity?.(botId,"look-around")});
    this.#catalog=options.catalog??new EngineCatalog({directory:path.join(options.profile,"agent-sessions","catalog"),runtimeDirectory:options.runtimeDirectory});
    this.#computer=new ComputerSettings({
      read:async method=>{const location=await options.request("collaboration/directory",{});const value=await externalExecution(options.cliBinary,location.directory,"hetu.computer.request",{method});if(value.status!=="succeeded")throw Error(value.error?.message??"无法读取电脑权限。");return value.data;},
      helper:()=>computerHelperPath(options.runtimeDirectory,options.desktopDist),open:options.open,confirm:options.confirm,
    });
  }
  async readBotRunNotice(notice: BotRunNotice): Promise<BotRunNoticeDetails> {
    const run = await this.#botMachineRequest({method:notice.kind==="look-around"?"look_run_read":"memory_run_read",
      bot_id:notice.bot_id,run_id:notice.run_id});
    if(run.bot_ref?.bot_id!==notice.bot_id||run.run_ref?.run_id!==notice.run_id||run.kind!==notice.kind||
       run.phase!=="failed"||run.execution_stopped!==true||run.failure_notice!==notice.notice||!Number.isSafeInteger(run.finished_ms))
      throw Error("原 Bot 运行回执无法核对。");
    return {...notice,finished_ms:run.finished_ms,...(typeof run.failure==="string"?{failure:run.failure}:{})};
  }
  async #pendingBot(){
    const input=await this.#recovery.read(path.join(this.options.profile,"bot-settings-journal.json"));
    if(input!==null&&!botChange(input))throw Error("原Bot配置恢复记录无效，请保留文件检查。");
    return input as Record<string,any>|null;
  }
  #saveBot(input:Record<string,any>|null){return this.#recovery.write(path.join(this.options.profile,"bot-settings-journal.json"),input,32*1024);}
  async #botRequest(input:Record<string,any>){
    if (["share_prepare", "share_view", "share_release"].includes(input.method)) return this.#shares.request(input);
    if (input.method === "share_list") return this.#publication.list(input.after);
    if (["share_status", "share_recover", "share_change"].includes(input.method)) return this.#publication.request(input);
    if (typeof input.method === "string" && input.method.startsWith("share_receive_")) return this.#reception.request(input);
    if (input.method === "share_source") throw Error("请从 Bot 设置准备分享预览。");
    if (input.method?.startsWith("access_")) {
      const method = input.method.slice("access_".length);
      if (method === "slack_token_page") {
        await this.options.open("https://api.slack.com/apps");
        return {opened:true};
      }
      const copyLinearLink = method === "linear_admin_link";
      const installGitHub = method === "github_install";
      const result = await this.options.request("local_settings/host", {method:"bot_access",
        input:{...input,method:copyLinearLink?"linear_connect":installGitHub?"github_list":method}});
      if (installGitHub || method === "github_connect") {
        if (!installGitHub && result.phase !== "prepared") return result;
        if (installGitHub && !result.configured) throw Error("当前河图服务未配置 GitHub。");
        const {authorization_url, ...receipt} = result;
        const url = new URL(installGitHub ? result.install_url : authorization_url);
        const pathMatches = installGitHub
          ? /^\/apps\/[a-z0-9][a-z0-9-]{0,99}\/installations\/new$/.test(url.pathname) && !url.search
          : url.pathname === "/login/oauth/authorize";
        if (url.origin !== "https://github.com" || !pathMatches || url.username || url.password || url.hash) {
          throw Error("GitHub 授权地址无法核对。");
        }
        await this.options.open(url.href);
        return installGitHub ? {opened:true} : receipt;
      }
      if (method === "linear_connect" || copyLinearLink) {
        if (result.phase !== "prepared") return result;
        const url = new URL(result.authorization_url);
        if (url.origin !== "https://linear.app" || url.pathname !== "/oauth/authorize" ||
            url.username || url.password || url.hash) throw Error("Linear 授权地址无法核对。");
        if (copyLinearLink) {
          if (result.actor !== "app") throw Error("需要确切的 Linear 工作区。");
          return result;
        }
        await this.options.open(url.href);
        return {phase:result.phase,operation_key:result.operation_key,actor:result.actor,workspace_id:result.workspace_id};
      }
      if (method !== "slack_connect") return result;
      const url = new URL(result.authorization_url);
      if (url.origin !== "https://slack.com" || url.pathname !== "/oauth/v2/authorize" || url.username || url.password || url.hash)
        throw Error("Slack 授权地址无法核对。");
      await this.options.open(url.href);
      return {opened:true};
    }
    if(["look_read","look_now","look_stop","look_decide"].includes(input.method)){
      if(input.method==="look_decide"){
        if(!only(input,["method","bot_id","expected_revision","suggestion_id","decision","operation_key","start_operation_key"])||typeof input.bot_id!=="string"||!Number.isSafeInteger(input.expected_revision)||input.expected_revision<1||typeof input.suggestion_id!=="string"||!["start","dismiss","placed"].includes(input.decision)||typeof input.operation_key!=="string"||!input.operation_key)throw Error("建议决定需要原Bot、列表修订和操作键。");
        return this.#botMachineRequest(input);
      }
      if(!only(input,["method","bot_id","operation_key"])||typeof input.bot_id!=="string"||input.method==="look_now"&&(typeof input.operation_key!=="string"||!input.operation_key))throw Error("巡视需要原Bot与操作键。");
      if(input.method==="look_now")return this.#look.manual(input.bot_id,input.operation_key);
      return input.method==="look_stop"?this.#look.stop(input.bot_id):this.#look.read(input.bot_id);
    }
    if(input.method==="computer"){
      if(!only(input,["method","bot_id"])||typeof input.bot_id!=="string"||!/^bot_[a-f0-9-]{36}$/.test(input.bot_id))throw Error("电脑资料需要确切Bot，不接受路径。");
      const original=await this.options.request("local_settings/host",{method:"bots",input}),location=await this.options.request("collaboration/directory",{});
      const value=await readBotComputer(location.directory,original);
      const latest=await this.options.request("local_settings/host",{method:"bots",input});
      if(!isDeepStrictEqual(original,latest))throw Error("Bot或原主聊天已变化，请重新读取电脑资料。");
      return value;
    }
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
    if(input.method==="skills_view"||input.method==="skills_open_folder"){
      const opening=input.method==="skills_open_folder";
      const keys=opening?["method","bot_id","source_id","expected_skills_ref","expected_inventory_sha256"]:["method","bot_id"];
      if(!only(input,keys)||typeof input.bot_id!=="string")throw Error("技能来源需要确切Bot。");
      const value=await this.options.request("local_settings/host",{method:"bots",input:{method:"get",bot_id:input.bot_id}}),location=await this.options.request("collaboration/directory",{});
      const configuration=await readBotSkillConfiguration(location.directory,{bot_ref:value.bot_ref,name:value.bot.config.name,purpose:value.bot.config.purpose},value.bot.work_ref??undefined,true);
      const inventory=configuration!.inventory;
      if(!opening)return inventory;
      if(!this.options.openSkillFolder)throw Error("当前宿主无法打开技能目录。");
      if(!isDeepStrictEqual(input.expected_skills_ref,inventory.skills_ref)||input.expected_inventory_sha256!==inventory.inventory_sha256)
        throw Error("技能来源已变化，请重新读取。");
      const source=inventory.sources.find(row=>row.source_id===input.source_id&&row.status==="ready");
      if(!source?.skills_dir)throw Error("原技能目录已不可用，请重新读取。");
      const directory=await realpath(source.skills_dir);
      if(!(await stat(directory)).isDirectory())throw Error("原技能目录已不可用，请重新读取。");
      await this.options.openSkillFolder(directory);
      return {opened:true};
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
    if (method === "skill_share") {
      if (input.method === "prepare") return this.#skillShares.prepare(input);
      if (input.method === "view") return this.#skillShares.view(input);
      if (input.method === "release") return this.#skillShares.release(input.candidate_id);
      if (typeof input.method === "string" && input.method.startsWith("publication_")) return this.#skillPublication.request(input);
      if (typeof input.method === "string" && input.method.startsWith("receive_")) return this.#skillReception.request(input);
      if (typeof input.method === "string" && input.method.startsWith("install_")) return this.#skillInstall.request(input);
      throw Error("未知的技能分享操作。");
    }
    if(method==="bot_items"){
      if(input.method==="items_attachment_begin")return this.options.request("attachments/item-begin",input);
      if(input.method?.startsWith("items_attachment_"))return this.options.request("local_settings/host",{method:"bot_items",input});
      if(["items_list","items_get","items_events","items_text","items_links","items_seen"].includes(input.method))return this.options.request("local_settings/host",{method:"bot_items",input});
      if(["items_draft_get","items_draft_put"].includes(input.method)){const result=this.#botQueue.catch(()=>{}).then(()=>this.#itemDrafts.request(input));this.#botQueue=result;return result;}
      if(["items_answers_get","items_answers_put"].includes(input.method)){const result=this.#botQueue.catch(()=>{}).then(()=>this.#itemAnswers.request(input));this.#botQueue=result;return result;}
      const result=this.#botQueue.catch(()=>{}).then(()=>this.#items.request(input));this.#botQueue=result;return result;
    }
    if(method==="bots"){
      if(input.method==="pending"||input.method==="computer"||input.method==="resources"||input.method==="skills_view"||input.method==="skills_projects"||input.method?.startsWith("memory_upkeep_")||input.method?.startsWith("look_")||input.method?.startsWith("access_"))return this.#botRequest(input);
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
  startUpkeep(){this.#upkeep.start();this.#look.start();}
  suspendUpkeep(){return Promise.all([this.#upkeep.suspend(),this.#look.suspend()]);}
  resumeUpkeep(){this.#upkeep.resume();this.#look.resume();}
  close(){return Promise.all([this.#upkeep.close(),this.#look.close()]);}
}
