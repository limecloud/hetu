import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {snapshotHistory} from "./external-history.ts";
import type {ExternalMessage} from "../../shared/external-session.ts";
import {JsonLineProcess} from "./json-line-process.ts";
import {clipSessionText} from "../../shared/external-message.ts";
import type {ConversationEvent,ExternalConversationDriver} from "./external-conversation-driver.ts";
import {boundedExternalQuestions,type ExternalAnswers,type ExternalModel} from "../../shared/external-session.ts";
import type {ExternalImageAttachment} from "../../shared/external-attachment.ts";
import type {ReportedSkill,ReportedSkillCatalog} from "../../shared/bot-resources.ts";
import {validSkillName} from "../../shared/agent-skills.ts";

function piText(content:unknown):string{
  if(typeof content==="string")return content;
  if(!Array.isArray(content))return "";
  return content.flatMap(block=>block?.type==="text"&&typeof block.text==="string"?[block.text]:[]).join("\n");
}

function* piHistoryMessages(rows:any[]):Generator<ExternalMessage>{
  for(const [index,row] of rows.entries()){
    const id=`history-${index+1}`,text=piText(row?.content);
    if(row?.role==="user"||row?.role==="assistant")yield {id,role:row.role,text};
    else if(row?.role==="toolResult"&&typeof row.toolName==="string"&&row.toolName)
      yield {id,role:"tool",text,tool:{kind:"dynamic",name:row.toolName,status:row.isError?"failed":"completed"}};
  }
}

export class PiConversationDriver implements ExternalConversationDriver {
  #connection?:JsonLineProcess;#sessionId?:string;#models:ExternalModel[]=[];#modelKeys=new Map<string,{provider:string;modelId:string}>();#selectedModel?:string;#selectedEffort?:string;#message=0;#messageId="";#idleCheck=0;
  #questions=new Map<string,{id:string|number;method:string}>();#interrupted=false;
  #skills: ReportedSkillCatalog = {revision:0};
  readonly capabilities={questions:true,context:false,compact:true,images:true,history:true};
  private options:{binary:string;args:string[];cwd:string;env:NodeJS.ProcessEnv;reportPiSkills?:true;event(value:ConversationEvent):void};
  constructor(options:PiConversationDriver["options"]){this.options=options;}
  get connected(){return this.#connection?.connected??false;}
  get processId(){return this.#connection?.processId;}
  get sessionId(){return this.#sessionId;}
  get models(){return this.#models;}
  get reportedSkills(){return this.connected && this.options.reportPiSkills ? this.#skills : undefined;}
  #verifyState(state:any){
    if(typeof state?.sessionId!=="string"||this.#sessionId&&state.sessionId!==this.#sessionId||typeof state.sessionFile!=="string"||path.resolve(state.sessionFile)!==path.join(this.options.cwd,"provider-session.jsonl"))throw Error("Pi状态不属于原会话身份或文件。");
    return state;
  }
  async open(resumeId?:string){
    const file=path.join(this.options.cwd,"provider-session.jsonl");
    this.#connection=new JsonLineProcess({...this.options,args:[...this.options.args,"--session",file],message:value=>this.#messageEvent(value),closed:error=>this.options.event({type:"closed",error:error?.message})});
    try{
      const state=this.#verifyState(await this.#connection.request("get_state",{},30000,"pi"));
      if(typeof state.sessionId!=="string"||path.resolve(state.sessionFile??"")!==file||resumeId&&state.sessionId!==resumeId)throw Error("Pi没有返回固定会话文件与身份，没有另开会话。");
      if(state.model?.provider==="unknown")throw Error("Pi尚未配置可用提供方，请先在CLI完成配置。");
      this.#sessionId=state.sessionId;this.options.event({type:"identity",id:this.#sessionId!});
      const listing=await this.#connection.request("get_available_models",{},10000,"pi");
      this.#models=(listing.models??[]).filter((row:any)=>typeof row.id==="string"&&typeof row.provider==="string"&&row.id.length+row.provider.length<255&&!row.provider.includes("/")).slice(0,128).map((row:any)=>{
        const id=row.provider+"/"+row.id;this.#modelKeys.set(id,{provider:row.provider,modelId:row.id});
        const efforts=row.reasoning===true?["off","minimal","low","medium","high","xhigh","max"].filter(level=>row.thinkingLevelMap?.[level]!==null&&(!["xhigh","max"].includes(level)||typeof row.thinkingLevelMap?.[level]==="string")).map(id=>({id,label:id})):[];
        return {id,label:String(row.name??id).slice(0,128),...(efforts.length?{efforts}:{})};
      });
      this.#selectedModel=state.model?.provider&&state.model?.id?state.model.provider+"/"+state.model.id:undefined;this.#selectedEffort=state.thinkingLevel;
      if(resumeId)this.options.event({type:"history",page:await this.#readHistory(undefined,true)});
      if (this.options.reportPiSkills) await this.#readSkills();
    }catch(error){await this.close();throw error;}
  }
  history(cursor?:string){return this.#readHistory(cursor,false);}
  async #readHistory(cursor:string|undefined,recent:boolean){
    const connection=this.#connection;
    if(!connection?.connected||!this.#sessionId)throw Error("Pi 会话未连接。");
    const state=this.#verifyState(await connection.request("get_state",{},10000,"pi"));
    const {messages}=await connection.request("get_messages",{},30000,"pi");
    this.#verifyState(await connection.request("get_state",{},10000,"pi"));
    if(connection!==this.#connection||!connection.connected||!Array.isArray(messages))throw Error("Pi 历史响应无效。");
    const digest=createHash("sha256").update(JSON.stringify([state.sessionFile,state.sessionId,messages])).digest("hex");
    return snapshotHistory(piHistoryMessages(messages),digest,cursor,recent);
  }
  async #readSkills() {
    this.#skills = {revision:this.#skills.revision+1};
    const connection = this.#connection!;
    const result = await connection.request("get_commands",{},2000,"pi").catch(()=>undefined);
    if (connection !== this.#connection || !connection.connected || !Array.isArray(result?.commands) || result.commands.length>4096) return;
    const skills = new Map<string,ReportedSkill>();
    for (const command of result.commands) {
      if (command?.source !== "skill" || typeof command.name !== "string" || !command.name.startsWith("skill:")) continue;
      const name = command.name.slice(6);
      if (!validSkillName(name)) continue;
      const location = command.sourceInfo?.path;
      const description = typeof command.description === "string" ? clipSessionText(command.description.replace(/[\u0000-\u0020\u007f]+/g," ").trim(),600) : "";
      skills.set(name,{name,...(description ? {description} : {}),
        ...(typeof location==="string" && location.length<=4096 && path.isAbsolute(location) && !/[\u0000-\u001f\u007f]/.test(location) ? {path:location} : {})});
    }
    this.#skills = {revision:this.#skills.revision+1,skills:[...skills.values()]};
  }
  #wholeMessage(message:any){const text=piText(message?.content);if(text&&["user","assistant"].includes(message.role))this.options.event({type:"message",message:{id:this.#messageId||"message-"+(++this.#message),role:message.role,text}});}
  #messageEvent(value:any){
    if(value.type==="message_start")this.#messageId="message-"+(++this.#message);
    if(value.type==="message_update"&&value.assistantMessageEvent?.type==="text_delta")this.options.event({type:"delta",id:this.#messageId||(this.#messageId="message-"+(++this.#message)),text:value.assistantMessageEvent.delta??""});
    if(value.type==="message_end")this.#wholeMessage(value.message);
    if(["tool_execution_start","tool_execution_end"].includes(value.type)&&typeof value.toolCallId==="string")this.options.event({type:"message",message:{id:value.toolCallId,role:"tool",text:String(value.toolName??"工具")+(value.type.endsWith("end")?(value.isError?"：失败":"：完成"):"：运行中")}});
    if(value.type==="extension_ui_request"){
      const id=String(value.id);
      if(["confirm","select","input","editor"].includes(value.method)&&this.#questions.size<16){
        try{
          const options=value.method==="confirm"?[{id:"true",label:"确认"},{id:"false",label:"拒绝"}]:value.method==="select"?(value.options??[]).map((option:unknown)=>({id:option,label:option})):[];
          const request=boundedExternalQuestions({id,title:value.title,questions:[{id:"value",title:value.title,prompt:value.message||value.title,allow_other:["input","editor"].includes(value.method),options}]});
          this.#questions.set(id,{id:value.id,method:value.method});this.options.event({type:"question",request});
        }catch{this.#connection?.send({type:"extension_ui_response",id:value.id,cancelled:true});}
      }else this.#connection?.send({type:"extension_ui_response",id:value.id,cancelled:true});
    }
    if(value.type==="agent_end"||value.type==="agent_settled"){
      const check=++this.#idleCheck;void this.#connection?.request("get_state",{},10000,"pi").then(value=>{const state=this.#verifyState(value);if(check===this.#idleCheck&&!state.isStreaming&&!state.isCompacting&&(state.pendingMessageCount??0)===0){this.#questions.clear();this.options.event({type:"complete",outcome:this.#interrupted?"interrupted":"completed"});}}).catch(()=>this.options.event({type:"closed",error:"Pi运行结束状态待核对。"}));
    }
  }
  async send(text:string,model?:string,effort?:string,images:ExternalImageAttachment[]=[],inputId?:string){
    if(!this.#connection)throw Error("Pi会话未连接。");
    if(model&&model!==this.#selectedModel){
      const value=this.#modelKeys.get(model);if(!value)throw Error("Pi模型不可选。");await this.#connection.request("set_model",{provider:value.provider,modelId:value.modelId},30000,"pi");
      const state=this.#verifyState(await this.#connection.request("get_state",{},10000,"pi"));if(state.model?.provider!==value.provider||state.model?.id!==value.modelId)throw Error("Pi实际模型与选择不一致，没有发送请求。");this.#selectedModel=model;this.#selectedEffort=state.thinkingLevel;
    }
    if(effort){
      if(!this.#models.find(option=>option.id===(model??this.#selectedModel))?.efforts?.some(option=>option.id===effort))throw Error("Pi思考选项不在当前模型目录中。");
      if(effort!==this.#selectedEffort){await this.#connection.request("set_thinking_level",{level:effort},30000,"pi");const state=this.#verifyState(await this.#connection.request("get_state",{},10000,"pi"));if(state.thinkingLevel!==effort)throw Error("Pi实际思考选项与选择不一致，没有发送请求。");this.#selectedEffort=effort;}
    }
    const turn=inputId??(images.length?"pi-turn-"+randomUUID():undefined);
    if(turn)this.options.event({type:"turn",id:turn});
    this.#idleCheck++;this.#interrupted=false;
    await this.#connection.request("prompt",{message:text,...(images.length?{images:images.map(image=>({type:"image",data:image.data,mimeType:image.mime_type}))}:{})},30000,"pi",
      ()=>{if(turn)this.options.event({type:"input_accepted",turn_id:turn});});
  }
  async interrupt(){if(!this.#connection)throw Error("Pi会话未连接。");this.#interrupted=true;await this.#connection.request("abort",{},30000,"pi");}
  async approve(){throw Error("Pi工具权限由提供方执行，宿主不冒充其批准入口。");}
  async answer(id:string,answers:ExternalAnswers){const request=this.#questions.get(id);if(!request)throw Error("Pi问题请求已变化。");this.#connection!.send({type:"extension_ui_response",id:request.id,...(request.method==="confirm"?{confirmed:answers.value[0]==="true"}:{value:answers.value[0]})});this.#questions.delete(id);}
  async compact(){
    if(!this.#connection)throw Error("Pi会话未连接。");this.#interrupted=false;
    void this.#connection.request("compact",{},600000,"pi").then(async()=>{
      const state=this.#verifyState(await this.#connection!.request("get_state",{},10000,"pi"));
      if(state.isStreaming||state.isCompacting)throw Error("Pi压缩后的空闲状态待核对。");
      this.options.event({type:"complete",outcome:"completed"});
    }).catch(()=>this.options.event({type:"closed",error:"Pi压缩结果待核对，没有自动重发。"}));
  }
  async close(){this.#idleCheck++;this.#questions.clear();await this.#connection?.close();}
}
