import {randomUUID} from "node:crypto";
import {realpath} from "node:fs/promises";
import {isDeepStrictEqual} from "node:util";
import {JsonLineProcess} from "./json-line-process.ts";
import {clipSessionText} from "../../shared/external-message.ts";
import type {ConversationEvent,ExternalConversationDriver} from "./external-conversation-driver.ts";
import {boundedExternalQuestions,validExternalForkOrigin,validExternalRewindOrigin,type ExternalAnswers,type ExternalModel,type ExternalForkOrigin,type ExternalRewindOrigin} from "../../shared/external-session.ts";
import type {ExternalImageAttachment} from "../../shared/external-attachment.ts";
import {ClaudeTranscriptHistory,claudeCompactionMessage,claudeRepairText} from "./claude-transcript-history.ts";
import {validSkillName} from "../../shared/agent-skills.ts";
import type {ReportedSkill,ReportedSkillCatalog} from "../../shared/bot-resources.ts";

function claudeRunError(value:any){
  const detail=JSON.stringify([value.result,value.errors]);
  const reason=/not logged|authentication|invalid.{0,20}key|\b401\b|\/login/i.test(detail)?"登录或API认证不可用，请在原生CLI核对账户。":/insufficient|balance|\b402\b|credit|quota/i.test(detail)?"账户额度或配额不可用，请在原生CLI核对。":/model.{0,80}(not found|not supported|unavailable|may not exist|does not exist)|selected model|\b404\b/i.test(detail)?"当前模型不可用，请核对提供方配置或选择其他模型。":"本轮运行失败，请核对原会话。";
  return "Claude"+reason;
}

function claudeModels(value:unknown):ExternalModel[]{
  if(!Array.isArray(value))return [];
  const text=(value:unknown)=>typeof value==="string"&&value.length>0&&value.length<=255&&!/[\x00-\x1f\x7f]/.test(value),seen=new Set<string>();
  return value.filter(row=>row&&text(row.value)&&row.disabled!==true&&!seen.has(row.value)&&!!seen.add(row.value)).slice(0,128).map(row=>({
    id:row.value,label:typeof row.displayName==="string"?clipSessionText(row.displayName,128):row.value,
    ...(row.supportsEffort===true&&Array.isArray(row.supportedEffortLevels)?{efforts:[...new Set<string>(row.supportedEffortLevels.filter(text))].slice(0,16).map(id=>({id,label:id}))}:{}),
  }));
}
function nativeForkSupported(version:unknown){
  const match=typeof version==="string"?/^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(version):null;
  if(!match)return false;const [major,minor,patch]=match.slice(1).map(Number);
  return major>2||major===2&&(minor>1||minor===1&&patch>=330);
}

export class ClaudeConversationDriver implements ExternalConversationDriver {
  #connection?:JsonLineProcess;#sessionId?:string;#models:ExternalModel[]=[];#messageId="";#selectedModel?:string;#selectedEffort?:string;#approvals=new Map<string,{input:unknown}>();
  #questions=new Map<string,{input:Record<string,unknown>;keys:string[]}>();#interrupted=false;
  #running=false;#inputId?:string;#compact?:{boundary?:ReturnType<typeof claudeCompactionMessage>;failed:boolean};#watchdog?:NodeJS.Timeout;
  #history?:ClaudeTranscriptHistory;#tools=new Map<string,string>();#historyOwnChange=false;
  #streamRows=new Set<string>();
  #messageSource?:string;
  #messageFinished=false;
  #awaitingFinal=false;
  #usage?:{model?:string;tokens:number};
  #hourCache?:{model:string;requested:number;tokens:number;inputId?:string};
  #bootstrap?:{id:string;resolve():void;reject(error:Error):void};
  #plannedClose=new WeakSet<JsonLineProcess>();#lifecycle=0;
  readonly capabilities={questions:true,context:true,compact:true,images:true,history:true,fork:false,rewind:false};
  #skillsReloadPending = false;
  #skillCatalog: ReportedSkillCatalog = {revision:0};
  #skillDetails = new Map<string,string>();
  #launchDirectory?: string;
  prepareInput?: () => Promise<void>;
  private options:{binary:string;args:string[];cwd:string;env:NodeJS.ProcessEnv;event(value:ConversationEvent):void;refreshClaudeSkills?:()=>Promise<boolean>};
  constructor(options:ClaudeConversationDriver["options"]){
    this.options=options;
    if (options.refreshClaudeSkills) this.prepareInput = () => this.#refreshSkills();
  }
  get connected(){return this.#connection?.connected??false;}
  get processId(){return this.#connection?.processId;}
  get sessionId(){return this.#sessionId;}
  get models(){return this.#models;}
  get reportedSkills(){return this.connected ? this.#skillCatalog : undefined;}
  async open(resumeId?:string,fork?:ExternalForkOrigin){
    if(this.connected)throw Error("Claude原会话仍连接，没有重复启动。");
    if(fork&&(!validExternalForkOrigin(fork)||!fork.source_directory||!fork.checkpoint_token||fork.checkpoint_id!==fork.turn_id||!fork.target_provider_session_id||fork.target_provider_session_id===fork.provider_session_id||resumeId&&resumeId!==fork.target_provider_session_id))throw Error("Claude分支缺少固定来源、历史快照或独立身份。");
    const source=fork?new ClaudeTranscriptHistory(fork.source_directory!,this.options.env,fork.provider_session_id):undefined;
    const checkpoint=fork?await source!.checkpoint(fork.turn_id,fork.checkpoint_token):undefined;
    const id=resumeId??fork?.target_provider_session_id??randomUUID(),history=new ClaudeTranscriptHistory(this.options.cwd,this.options.env,id);
    if(resumeId&&!await history.exists())throw Error("Claude原会话历史已不可用，没有启动新会话。");
    if(fork&&!resumeId&&await history.exists())throw Error("Claude目标分支已存在，请按原身份恢复，没有再次创建。");
    const args=fork&&!resumeId?["--resume",fork.provider_session_id,"--fork-session","--session-id",id,"--resume-session-at",fork.turn_id]:[resumeId?"--resume":"--session-id",id];
    await this.#connect(id,args,{history:!!resumeId||!!fork,native:!!fork,materialize:!!fork&&!resumeId,...(fork?{verify:async()=>{await source!.checkpoint(fork.turn_id,fork.checkpoint_token);await this.#history!.verifyFork(checkpoint!);}}:{})});
  }
  async #connect(id:string,args:string[],options:{history?:boolean;native?:boolean;materialize?:boolean;verify?():Promise<void>}={}){
    this.#hourCache=undefined;
    this.#sessionId=id;this.#history=new ClaudeTranscriptHistory(this.options.cwd,this.options.env,id);this.#historyOwnChange=false;this.#selectedModel=undefined;this.#selectedEffort=undefined;
    this.#launchDirectory = await realpath(this.options.cwd);
    this.#skillCatalog = {revision:this.#skillCatalog.revision+1};
    this.#skillDetails.clear();
    const connection=new JsonLineProcess({...this.options,args:[...this.options.args,...args],message:value=>{if(this.#connection===connection)this.#message(value);},closed:error=>{
      if(this.#connection!==connection||this.#plannedClose.has(connection))return;
      this.#bootstrap?.reject(error??Error("Claude在会话确认前退出，请核对原身份。"));this.options.event({type:"closed",error:error?.message});
    }});this.#connection=connection;
    try{
      const initialized=await this.#connection.request("initialize",{},30000,"claude");
      this.#skillsReloadPending = false;
      this.#describeSkills(initialized.commands);
      this.#models=claudeModels(initialized.models);this.capabilities.fork=this.capabilities.rewind=nativeForkSupported(initialized.claude_code_version);
      if(options.native&&!this.capabilities.fork)throw Error("当前Claude版本未核验原生分支或回退参数，请升级后重新核对。");
      this.options.event({type:"identity",id});
      // /status由CLI本地处理，使原生会话落盘；没有模型调用或知识目标。
      if(options.materialize)await this.#materializeSession();await options.verify?.();
      const page=options.history?await this.history():{messages:[],truncated:false};
      if(options.history)this.options.event({type:"history",page});return page;
    }catch(error){await this.close();throw error;}
  }
  async #materializeSession(){
    let timer:NodeJS.Timeout|undefined;this.#inputId=randomUUID();const id=this.#inputId;
    try{await new Promise<void>((resolve,reject)=>{this.#bootstrap={id,resolve,reject};timer=setTimeout(()=>reject(Error("Claude原生会话回执超时，请按原身份核对，没有再次创建。")),30000);this.#user("/status");});}
    finally{clearTimeout(timer);this.#bootstrap=undefined;}
  }
  #begin(compact=false,inputId:string=randomUUID()){
    if(!this.#connection||!this.#sessionId||this.#running)throw Error("Claude会话未就绪或原运行尚未结束。");
    this.#running=true;this.#inputId=inputId;this.#interrupted=false;this.#messageId="";
    this.#streamRows.clear();
    this.#usage=undefined;
    this.#messageSource=undefined;this.#messageFinished=false;this.#awaitingFinal=false;
    if(!compact)this.options.event({type:"turn",id:this.#inputId});
    this.#historyOwnChange=true;
    this.#compact=compact?{failed:false}:undefined;
    if(compact)this.#hourCache=undefined;
    clearTimeout(this.#watchdog);this.#watchdog=setTimeout(()=>{if(this.#running)this.options.event({type:"closed",error:"Claude本轮回执超时，请核对原会话，没有自动重发。"});},600000);this.#watchdog.unref();
  }
  #user(text:string,images:ExternalImageAttachment[]=[]){
    this.#connection!.send({type:"user",uuid:this.#inputId,session_id:this.#sessionId,parent_tool_use_id:null,message:{role:"user",content:[...(text?[{type:"text",text}]:[]),...images.map(image=>({type:"image",source:{type:"base64",media_type:image.mime_type,data:image.data}}))]}});
  }
  #beginMessage(source?:string){
    this.#messageId=source&&!this.#streamRows.has(source)?source:randomUUID();
    this.#messageSource=source;this.#messageFinished=false;this.#awaitingFinal=false;
    if(source)this.#streamRows.add(source);
  }
  #observeUsage(message:any){
    const usage=message?.usage;
    if(!usage||message.model==="<synthetic>")return;
    const counts=[usage.input_tokens,usage.cache_creation_input_tokens??0,usage.cache_read_input_tokens??0];
    if(!counts.every(n=>Number.isSafeInteger(n)&&n>=0))return;
    const tokens=counts.reduce((sum,n)=>sum+n,0);
    if(!Number.isSafeInteger(tokens)||!tokens)return;
    const model=typeof message.model==="string"?message.model:this.#usage?.model;
    this.#usage={model,tokens};
    this.options.event({type:"context",usage:{used_tokens:tokens,estimated:true}});
    return this.#usage;
  }
  #startUsage(message:any,latency=0){
    const previous=this.#hourCache;
    this.#hourCache=undefined;this.#usage=undefined;
    const usage=this.#observeUsage(message);
    if(!usage?.model||!Number.isSafeInteger(latency)||latency<0)return;
    const written=message.usage.cache_creation;
    const hour=written?.ephemeral_1h_input_tokens??0;
    if(!Number.isSafeInteger(hour)||hour<0||(written?.ephemeral_5m_input_tokens??0)!==0)return;
    // 纯读取只延续同模型尚未到期的已知缓存。
    const requested=Date.now()-latency;
    if(hour===0&&(!previous||previous.model!==usage.model||requested<previous.requested||
        requested-previous.requested>=3600000||!message.usage.cache_read_input_tokens||message.usage.cache_creation_input_tokens))return;
    this.#hourCache={model:usage.model,requested,tokens:usage.tokens,inputId:this.#inputId};
  }
  #tool(id:string,detail:string){this.options.event({type:"message",message:{id,role:"tool",text:detail}});}
  #message(value:any){
    if(value.session_id&&value.session_id!==this.#sessionId){this.#bootstrap?.reject(Error("Claude返回了不同的分支会话身份。"));this.options.event({type:"closed",error:"Claude返回了不同的会话身份；原运行待核对。"});void this.close();return;}
    const root=value.parent_tool_use_id==null&&value.isSidechain!==true;
    if (value.type === "system" && root &&
        (value.session_id === this.#sessionId || !value.session_id && value.subtype === "commands_changed"))
      this.#observeSkills(value);
    if(this.#bootstrap){
      if(value.type==="result"&&value.session_id===this.#sessionId&&root&&(!value.user_message_uuid||value.user_message_uuid===this.#bootstrap.id)){
        if(value.subtype==="success"&&!value.is_error)this.#bootstrap.resolve();else this.#bootstrap.reject(Error("Claude未确认原生分支成功，请核对原操作。"));
      }
      if(value.type==="control_request")this.#connection?.send({type:"control_response",response:{subtype:"error",request_id:value.request_id,error:"No tools allowed while materializing a conversation fork"}});
      return;
    }
    if(value.type==="control_request"){
      const request=value.request??{},id=value.request_id;
      if(this.#running&&request.subtype==="can_use_tool"&&typeof id==="string"){
        if(this.#approvals.size+this.#questions.size>=16){this.#connection?.send({type:"control_response",response:{subtype:"error",request_id:id,error:"Too many pending requests"}});return;}
        if(request.tool_name==="AskUserQuestion"){
          try{
            const questions=(request.input?.questions??[]).map((question:any,index:number)=>({id:String(index),title:question.header,prompt:question.question,allow_other:true,multiple:question.multiSelect===true,options:(question.options??[]).map((option:any)=>({id:option.label,label:option.label,...(option.description?{description:option.description}:{})}))}));
            const form=boundedExternalQuestions({id,title:"Claude需要你的回答",questions});
            const keys=request.input.questions.map((question:any)=>question.question);
            if(new Set(keys).size!==keys.length)throw Error("重复问题");
            this.#questions.set(id,{input:request.input,keys});this.options.event({type:"question",request:form});
          }catch{this.#connection?.send({type:"control_response",response:{subtype:"error",request_id:id,error:"Invalid question request"}});}
          return;
        }
        this.#approvals.set(id,{input:request.input});this.options.event({type:"approval",approval:{id,title:"Claude请求使用工具："+clipSessionText(String(request.tool_name??"工具"),128),detail:clipSessionText(JSON.stringify(request.input??{}),16000),options:[{id:"allow",label:"允许本次"},{id:"deny",label:"拒绝"}]}});
      }else this.#connection?.send({type:"control_response",response:{subtype:"error",request_id:id,error:"Host capability not implemented"}});
      return;
    }
    if(!this.#running||!root)return;
    if(value.user_message_uuid&&value.user_message_uuid!==this.#inputId)return;
    if(value.type==="system"&&value.session_id===this.#sessionId){
      if(value.subtype==="api_retry"&&this.#inputId&&!this.#compact){
        const {error_status:status,attempt,max_retries:max,retry_delay_ms:delay}=value;
        const http=Number.isInteger(status)&&status>=400&&status<=599?status:undefined;
        const reason=http===429?"请求频率受限":http===529?"服务繁忙":http?`服务返回 HTTP ${http}`:"服务暂时不可用";
        const count=Number.isSafeInteger(attempt)&&attempt>0?`，第 ${attempt} 次重试${Number.isSafeInteger(max)&&max>=attempt?`（最多 ${max} 次）`:""}`:"";
        this.options.event({type:"retry",value:{turn_id:this.#inputId,retrying:true,message:reason+count,http_status:http,
          ...(Number.isSafeInteger(delay)&&delay>0&&delay<=86400000?{retry_at:Date.now()+delay}:{})}});
        return;
      }
      if(this.#compact&&value.compact_result==="failed")this.#compact.failed=true;
      const id=typeof value.uuid==="string"&&value.uuid?value.uuid:this.#compact?this.#inputId+":compact":undefined;
      const boundary=id&&claudeCompactionMessage(value,id);
      if(boundary){
        this.#hourCache=undefined;
        this.#usage=undefined;
        if(this.#compact)this.#compact.boundary=boundary;
        else this.options.event({type:"message",message:boundary});
      }
    }
    if(this.#compact&&["user","assistant","stream_event"].includes(value.type))return;
    if(value.type==="stream_event"){
      const event=value.event??{};
      if(event.type==="message_start"){
        this.#startUsage(event.message,value.ttft_ms);
        // 部分网关每段都返回相同编号，完整帧只修订当前段。
        const source=event.message?.id;
        this.#beginMessage(typeof source==="string"&&source?source:undefined);
      }
      if(event.type==="message_stop")this.#messageFinished=true;
      if(event.type==="content_block_delta"&&event.delta?.type==="text_delta"&&typeof event.delta.text==="string"){
        if(this.#messageFinished||!this.#messageId)this.#beginMessage();
        this.#awaitingFinal=true;
        this.options.event({type:"delta",id:this.#messageId,text:event.delta.text});
      }
    }
    if(value.type==="assistant"){
      this.#observeUsage(value.message);
      const raw=value.message?.content,source=value.message?.id;
      const content=Array.isArray(raw)?raw:typeof raw==="string"?[{type:"text",text:raw}]:[];
      const text=content.filter(row=>row.type==="text").map(row=>row.text).join("\n");
      if(text&&!claudeRepairText(value)){
        const key=typeof source==="string"&&source?source:!this.#awaitingFinal&&typeof value.uuid==="string"?value.uuid:undefined;
        // 结束帧可能早于完整正文，仍需替换该段的增量内容。
        if(!this.#messageId||(this.#messageFinished&&!this.#awaitingFinal)||(key&&this.#messageSource&&key!==this.#messageSource))this.#beginMessage(key);
        else if(key&&!this.#messageSource){this.#messageSource=key;this.#streamRows.add(key);}
        this.#awaitingFinal=false;
        this.options.event({type:"message",message:{id:this.#messageId,role:"assistant",text}});
      }
      for(const tool of content.filter((row:any)=>row.type==="tool_use"&&typeof row.id==="string")){
        const detail=String(tool.name??"工具")+"\n"+clipSessionText(JSON.stringify(tool.input??{}),12000);this.#tools.set(tool.id,detail);this.#tool(tool.id,detail+"\n运行中");
        if(this.#tools.size>128)this.#tools.delete(this.#tools.keys().next().value!);
      }
    }
    if(value.type==="user"&&Array.isArray(value.message?.content))for(const result of value.message.content){
      if(result.type!=="tool_result"||typeof result.tool_use_id!=="string")continue;
      this.#messageFinished=true;this.#awaitingFinal=false;
      const output=typeof result.content==="string"?result.content:JSON.stringify(result.content??[]);
      this.#tool(result.tool_use_id,(this.#tools.get(result.tool_use_id)??"工具")+"\n"+(result.is_error?"失败":"完成")+"\n"+clipSessionText(output,16000));
    }
    if(value.type==="result"){
      clearTimeout(this.#watchdog);this.#watchdog=undefined;this.#running=false;
      this.#approvals.clear();this.#questions.clear();
      // modelUsage 汇总了多次请求和子代理，只取当前主模型的窗口。
      const model=this.#usage?.model;
      const size=model&&value.modelUsage?.[model]?.contextWindow;
      if(this.#hourCache?.inputId!==this.#inputId||this.#hourCache?.model!==model||this.#interrupted||
        value.is_error||value.subtype!=="success"||value.session_id!==this.#sessionId)this.#hourCache=undefined;
      const cache=this.#hourCache;
      const due=cache&&this.#usage&&cache.tokens>=200000&&this.#usage.tokens>=200000
        ?cache.requested+54*60000:undefined;
      const windowTokens=Number.isSafeInteger(size)&&size>0?size:undefined;
      if(this.#usage&&(windowTokens||due))this.options.event({type:"context",usage:{used_tokens:this.#usage.tokens,estimated:true,
        ...(windowTokens?{window_tokens:windowTokens}:{}),...(due?{idle_compact_at:due}:{})}});
      const compact=this.#compact;this.#compact=undefined;
      if(!compact&&!this.#interrupted&&this.#inputId&&value.session_id===this.#sessionId&&!value.is_error&&value.subtype==="success")
        this.options.event({type:"input_accepted",turn_id:this.#inputId});
      if(compact){
        const failed=compact.failed||value.is_error||value.subtype!=="success"||!compact.boundary&&!this.#interrupted;
        if(compact.boundary&&!failed)this.options.event({type:"message",message:compact.boundary});
        this.options.event({type:"complete",outcome:failed?"failed":!compact.boundary&&this.#interrupted?"interrupted":"completed",...(failed?{error:value.is_error||value.subtype!=="success"?claudeRunError(value)+"上下文压缩未完成。":"Claude尚未确认上下文压缩成功，请核对原会话。"}:{})});
      }else if(value.is_error||value.subtype!=="success"){
        this.options.event({type:"complete",outcome:"failed",error:claudeRunError(value)});
      }else this.options.event({type:"complete",outcome:this.#interrupted?"interrupted":"completed"});
    }
  }
  async #refreshSkills() {
    const connection = this.#connection;
    const lifecycle = this.#lifecycle;
    const check = () => {
      if (!connection?.connected || connection !== this.#connection || lifecycle !== this.#lifecycle || this.#running)
        throw Error("原 Claude 会话已变化，技能未刷新。");
    };
    check();
    const changed = await this.options.refreshClaudeSkills!();
    check();
    this.#skillsReloadPending ||= changed;
    if (!this.#skillsReloadPending) return;
    const revision = this.#skillCatalog.revision;
    const result = await connection!.request("reload_plugins", {}, 5000, "claude");
    check();
    if (!Array.isArray(result?.commands)) throw Error("Claude 未回读刷新后的技能目录。");
    this.#describeSkills(result.commands);
    if (this.#skillCatalog.revision === revision && this.#skillCatalog.skills)
      this.#skillCatalog = {revision:revision+1};
    this.#skillsReloadPending = false;
  }

  #describeSkills(commands: unknown) {
    if (!Array.isArray(commands) || commands.length > 4096) return;
    const details = new Map<string,string>();
    for (const command of commands) {
      if (validSkillName(command?.name) && typeof command.description === "string")
        details.set(command.name, clipSessionText(command.description.replace(/[\u0000-\u0020\u007f]+/g," ").trim(),600));
    }
    this.#skillDetails = details;
  }

  #observeSkills(value: any) {
    if (value.subtype !== "init" && value.subtype !== "commands_changed") return;
    if (value.cwd !== undefined && value.cwd !== this.#launchDirectory && value.cwd !== this.options.cwd) return;
    if (value.subtype === "commands_changed") this.#describeSkills(value.commands);
    let skills: ReportedSkill[] | undefined;
    if (Array.isArray(value.skills) && value.skills.length <= 4096 && value.skills.every(validSkillName)) {
      skills = [...new Set<string>(value.skills)].map(name => {
        const description = this.#skillDetails.get(name);
        return {name,...(description ? {description} : {})};
      });
    } else if (value.subtype !== "commands_changed" || !Array.isArray(value.commands)) return;
    if (!isDeepStrictEqual(skills,this.#skillCatalog.skills))
      this.#skillCatalog = {revision:this.#skillCatalog.revision+1,...(skills ? {skills} : {})};
  }
  async send(text:string,model?:string,effort?:string,images:ExternalImageAttachment[]=[],inputId?:string){
    if(!this.#connection||!this.#sessionId||this.#running)throw Error("Claude会话未就绪或原运行尚未结束。");
    if(effort&&!this.#models.find(row=>row.id===model)?.efforts?.some(option=>option.id===effort))throw Error("Claude思考强度不在当前模型提供的选项中。");
    if(model&&model!==this.#selectedModel){await this.#connection.request("set_model",{model},30000,"claude");this.#hourCache=undefined;this.#selectedModel=model;this.#selectedEffort=undefined;}
    if(effort&&effort!==this.#selectedEffort){
      await this.#connection.request("apply_flag_settings",{settings:{effortLevel:effort}},30000,"claude");
      const settings=await this.#connection.request("get_settings",{},30000,"claude");
      if(settings.applied?.effort!==effort)throw Error("Claude未回读到选定的思考强度，本轮目标没有发送。");this.#selectedEffort=effort;
    }
    this.#begin(false,inputId);this.#user(text,images);
  }
  async confirmManagedInput(...input:Parameters<ClaudeTranscriptHistory["confirmManagedInput"]>){
    return !this.#running&&!!this.#history&&await this.#history.confirmManagedInput(...input);
  }
  async compact(){this.#begin(true);this.#user("/compact");}
  async history(cursor?:string){
    if(!this.#history||this.#running)throw Error("Claude历史不可用或原运行尚未结束。");
    const previous=this.#history.revision,page=await this.#history.page(cursor);
    if(previous&&previous!==this.#history.revision&&!this.#historyOwnChange)this.options.event({type:"history_changed"});this.#historyOwnChange=false;return page;
  }
  async prepareFork(turnId:string){
    if(!this.#history||!this.#sessionId||this.#running||!this.capabilities.fork)throw Error("Claude原生分支不可用或原运行尚未结束。");
    await this.history();const checkpoint=await this.#history.checkpoint(turnId,this.#history.revision);
    return {source_directory:this.options.cwd,checkpoint_id:turnId,checkpoint_token:checkpoint.sha,target_provider_session_id:randomUUID()};
  }
  async prepareRewind(beforeTurnId:string):Promise<ExternalRewindOrigin>{
    if(!this.#history||!this.#sessionId||this.#running||!this.capabilities.rewind)throw Error("Claude回退不可用或原运行尚未结束。");
    const checkpoint=await this.#history.beforePrompt(beforeTurnId,this.#historyOwnChange?undefined:this.#history.contextRevision);this.#historyOwnChange=false;
    return {source_provider_session_id:this.#sessionId,target_provider_session_id:randomUUID(),before_turn_id:beforeTurnId,through_entry_id:checkpoint.through,checkpoint_token:checkpoint.context_sha};
  }
  async #rewindCheckpoint(origin:ExternalRewindOrigin){
    if(!validExternalRewindOrigin(origin))throw Error("Claude回退检查点无效。");
    const source=new ClaudeTranscriptHistory(this.options.cwd,this.options.env,origin.source_provider_session_id),checkpoint=await source.beforePrompt(origin.before_turn_id,origin.checkpoint_token);
    if(checkpoint.through!==origin.through_entry_id)throw Error("Claude回退父链位置已变化。");return {source,checkpoint};
  }
  async rewind(beforeTurnId:string,origin?:ExternalRewindOrigin){
    if(!origin||origin.before_turn_id!==beforeTurnId||origin.source_provider_session_id!==this.#sessionId||!this.#connection?.connected||this.#running||!this.capabilities.rewind)throw Error("Claude回退缺少固定意图、原身份或空闲连接。");
    const lifecycle=this.#lifecycle,{source,checkpoint}=await this.#rewindCheckpoint(origin),target=new ClaudeTranscriptHistory(this.options.cwd,this.options.env,origin.target_provider_session_id);
    if(await target.exists())throw Error("Claude回退目标已存在，请核对原操作，没有再次创建。");
    const previous=this.#connection;this.#plannedClose.add(previous);await previous.close();
    if(lifecycle!==this.#lifecycle)throw Error("Claude回退已停止，没有启动目标会话。");
    const args=origin.through_entry_id?["--resume",origin.source_provider_session_id,"--fork-session","--session-id",origin.target_provider_session_id,"--resume-session-at",origin.through_entry_id]:["--session-id",origin.target_provider_session_id];
    return this.#connect(origin.target_provider_session_id,args,{history:true,native:true,materialize:true,verify:async()=>{await source.beforePrompt(origin.before_turn_id,origin.checkpoint_token);await this.#history!.verifyFork(checkpoint);}});
  }
  async recoverRewind(origin:ExternalRewindOrigin){
    if(this.connected)throw Error("原Claude连接仍存在，请先停止再核对回退。");
    const {source,checkpoint}=await this.#rewindCheckpoint(origin),target=new ClaudeTranscriptHistory(this.options.cwd,this.options.env,origin.target_provider_session_id);
    if(!await target.exists())throw Error("Claude原回退目标尚未落盘，没有重新执行回退。");
    return this.#connect(origin.target_provider_session_id,["--resume",origin.target_provider_session_id],{history:true,native:true,verify:async()=>{await source.beforePrompt(origin.before_turn_id,origin.checkpoint_token);await this.#history!.verifyFork(checkpoint);}});
  }
  async interrupt(){if(!this.#connection||!this.#running||!this.#inputId)throw Error("没有已绑定的Claude运行可中断。");this.#interrupted=true;await this.#connection.request("interrupt",{},30000,"claude");}
  async approve(id:string,option:string,feedback?:string){
    const request=this.#approvals.get(id);if(!request||!["allow","deny"].includes(option))throw Error("Claude权限请求或选项已变化。");
    this.#connection!.send({type:"control_response",response:{subtype:"success",request_id:id,response:option==="allow"?{behavior:"allow",updatedInput:request.input}:{behavior:"deny",message:feedback??"用户拒绝本次工具请求。"}}});this.#approvals.delete(id);
  }
  async answer(id:string,answers:ExternalAnswers){
    const request=this.#questions.get(id);if(!request)throw Error("Claude问题请求已变化。");
    const mapped=Object.fromEntries(request.keys.map((question,index)=>[question,answers[String(index)].join(", ")]));
    this.#connection!.send({type:"control_response",response:{subtype:"success",request_id:id,response:{behavior:"allow",updatedInput:{...request.input,answers:mapped}}}});this.#questions.delete(id);
  }
  async close(){this.#lifecycle++;this.#bootstrap?.reject(Error("Claude会话确认已停止，请核对原身份。"));this.#running=false;clearTimeout(this.#watchdog);this.#watchdog=undefined;this.#compact=undefined;this.#approvals.clear();this.#questions.clear();this.#tools.clear();await this.#connection?.close();}
}
