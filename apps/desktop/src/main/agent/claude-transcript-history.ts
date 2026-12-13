import path from "node:path";
import os from "node:os";
import {constants,type Stats} from "node:fs";
import {open,lstat,realpath,readdir,type FileHandle} from "node:fs/promises";
import {createHash} from "node:crypto";
import {boundedExternalHistory, terminalContinuationBudget, terminalContinuationMessage, terminalContinuationText} from "./external-history.ts";
import type {ExternalMessage,ExternalHistoryPage} from "../../shared/external-session.ts";
import type {SessionAttachment} from "../../shared/session-attachments.ts";

/** 仅隐藏恢复占位正文，保留同条工具块和原始父链。 */
export function claudeRepairText(row:any):boolean {
  const message=row.message;
  if(row.type!=="assistant"||message?.role!=="assistant"||message.model!=="<synthetic>"||
    row.subtype==="local_command"||row.isApiErrorMessage||row.is_api_error_message||row.isAbortedMidStream||
    row.error||row.apiError||row.api_error||row.apiErrorStatus!=null||row.api_error_status!=null||
    row.local_command_source!=null||row.local_command_run!=null||row.commandRun!=null)return false;
  if(message.stop_reason!=null&&!["end_turn","stop_sequence"].includes(message.stop_reason)||
    message.stop_sequence!=null&&message.stop_sequence!=="")return false;
  const usage=message.usage;
  if(usage!=null&&(typeof usage!=="object"||Array.isArray(usage)||
    ["input_tokens","output_tokens","cache_read_input_tokens","cache_creation_input_tokens"].some(key=>usage[key]!=null&&usage[key]!==0)))return false;
  const content=message.content;
  const texts=Array.isArray(content)?content.filter(part=>part?.type==="text").map(part=>part.text):[content];
  if(!texts.length||texts.some(text=>typeof text!=="string"))return false;
  const text=texts.join("\n").trim();
  return text==="No response requested."||row.closesQuietTurn===true&&!text;
}

export function claudeCompactionText(frame:{compact_metadata?:{pre_tokens?:number;post_tokens?:number};compactMetadata?:{preTokens?:number;postTokens?:number}}){
  const before=frame.compact_metadata?.pre_tokens??frame.compactMetadata?.preTokens;
  const after=frame.compact_metadata?.post_tokens??frame.compactMetadata?.postTokens;
  if(before===undefined||after===undefined||!Number.isSafeInteger(before)||!Number.isSafeInteger(after)||before<0||after<0)return "外部会话上下文已压缩。";
  return `上下文已压缩，${before} → ${after} tokens`;
}

export function claudeCompactionMessage(frame:any,id:string):ExternalMessage|undefined {
  if(frame.type!=="system"||frame.subtype!=="compact_boundary"||frame.isSidechain===true||frame.parent_tool_use_id!=null)return;
  if(frame.compact_result==="failed")return {id,role:"system",text:"上下文压缩未完成。"};
  return {id,role:"system",text:claudeCompactionText(frame),presentation:"compaction"};
}

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILE=512*1024*1024,MAX_LINE=2*1024*1024,MAX_ROWS=100000;
type Entry={id:string;parent?:string;offset:number;bytes:number;contentSha:string;prompt:boolean;caveat:boolean;conversation:boolean;command?:boolean;output?:boolean};
type Index={file:string;stamp:string;sha:string;contextSha:string;entries:Entry[]};
type TerminalObservation={resolved:Set<string>;interrupted:boolean;completed:Map<string,number>;taskNotifications:Set<string>;waitingForBackground?:string};
export type ClaudeHistoryCheckpoint={sha:string;context_sha:string;through:string|null;prefix:[string,string][];excluded:string[]};
const stamp=(s:{dev:number;ino:number;size:number;mtimeMs:number;ctimeMs:number})=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(":");
const stableValue=(value:any):any=>Array.isArray(value)?value.map(stableValue):value&&typeof value==="object"?Object.keys(value).sort().map(key=>[key,stableValue(value[key])]):value;
// 原生分支会改写运行目录和会话ID；逐条核对实际内容，不把这些运输字段当作正文。
const contentSha=(row:any)=>createHash("sha256").update(JSON.stringify(stableValue(Object.fromEntries(["type","subtype","message","attachment","rendered","isMeta"].filter(key=>Object.hasOwn(row,key)).map(key=>[key,row[key]]))))).digest("hex");
const caveat=(row:any)=>row.type==="user"&&row.isMeta===true&&typeof row.message?.content==="string"&&row.message.content.startsWith("<local-command-caveat>");
const prompt=(row:any)=>row.type==="user"&&row.isMeta!==true&&row.parent_tool_use_id==null&&(typeof row.message?.content==="string"||Array.isArray(row.message?.content)&&row.message.content.length>0&&row.message.content.every((part:any)=>part?.type==="text"||part?.type==="image"));
const taskNotification = (row: any) => row.origin?.kind === "task-notification" && row.turnOrigin === "task_notification";
const taskHeader = /^<task-notification>\s*<task-id>([a-zA-Z0-9_-]{1,128})<\/task-id>\s*<tool-use-id>([a-zA-Z0-9_-]{1,128})<\/tool-use-id>/;
type IdleTeammates = ReadonlyMap<string, ReadonlyMap<string, number>>;

function teammateIdleMessage(row: any) {
  const content = row.message?.content;
  if (row.rowSource !== "recorded" || row.origin !== undefined || typeof content !== "string" ||
      !content.startsWith("Another Claude session sent a message:\n")) return;
  const match = /\n<teammate-message teammate_id="([a-zA-Z0-9_-]+)"[^\n>]*>\n([^\n]+)\n<\/teammate-message>/.exec(content);
  if (!match) return;
  try {
    const notice = JSON.parse(match[2]);
    if (notice?.type === "idle_notification" && notice.from === match[1] && notice.idleReason === "available")
      return match[1];
  } catch { /* 只认 CLI 自身转录中可解析的原生收件事件。 */ }
}
const textContent=(content:any):string=>typeof content==="string"?content:Array.isArray(content)?content.map(part=>{
  if(part?.type==="text")return typeof part.text==="string"?part.text:"";
  if(part?.type==="image")return "[图片]";
  if(part?.type==="tool_use")return "[工具调用："+String(part.name??"工具")+"]\n"+JSON.stringify(part.input??{});
  if(part?.type==="tool_result")return "[工具结果"+(part.is_error?"：失败":"")+"]\n"+textContent(part.content);
  if(part?.type==="thinking")return "[提供方思考记录]";
  return "[提供方内容："+String(part?.type??"未知")+"]";
}).join("\n"):"";

/** 只读取固定UUID的提供方日志；文件仍由Claude持有，宿主不复制第二份会话正文。 */
export class ClaudeTranscriptHistory {
  #index?:Index;
  #terminalObservation?: {revision:string; value:TerminalObservation};
  private cwd:string;private configRoot:string;private sessionId:string;
  constructor(cwd:string,env:NodeJS.ProcessEnv,sessionId:string){
    if(!uuid.test(sessionId)||!path.isAbsolute(cwd)||env.CLAUDE_CONFIG_DIR!==undefined&&!path.isAbsolute(env.CLAUDE_CONFIG_DIR))throw Error("Claude历史范围或会话身份无效。");
    this.cwd=cwd;this.sessionId=sessionId;this.configRoot=env.CLAUDE_CONFIG_DIR??path.join(os.homedir(),".claude");
  }
  get revision(){return this.#index?.sha;}
  get contextRevision(){return this.#index?.contextSha;}
  async confirmManagedInput(id:string,textDigest:string,attachments:SessionAttachment[]){
    if(!uuid.test(id))return false;
    const file=await this.#resolve();
    if(!file)return false;
    const {handle,stat}=await this.#open(file);
    try{
      const index=this.#index?.file===file&&this.#index.stamp===stamp(stat)?this.#index:await this.#scan(file,handle,stat);
      const entry=index.entries.find(row=>row.id===id&&row.prompt);
      if(!entry)return false;
      const bytes=Buffer.alloc(entry.bytes);
      const {bytesRead}=await handle.read(bytes,0,bytes.length,entry.offset);
      if(bytesRead!==bytes.length||stamp(await handle.stat())!==index.stamp)return false;
      const row=JSON.parse(bytes.toString("utf8"));
      if(row.uuid!==id||row.sessionId!==this.sessionId||!prompt(row)||!Array.isArray(row.message.content))return false;
      const blocks=row.message.content;
      const hasText=blocks[0]?.type==="text";
      const text=hasText?blocks[0].text:"";
      const images=hasText?blocks.slice(1):blocks;
      if(typeof text!=="string"||createHash("sha256").update(text).digest("hex")!==textDigest||images.length!==attachments.length)return false;
      return attachments.every((ref,i)=>{
        const image=images[i];
        if(image.type!=="image"||image.source?.type!=="base64"||image.source.media_type!==ref.mime_type||typeof image.source.data!=="string")return false;
        const data=Buffer.from(image.source.data,"base64");
        return data.length===ref.byte_length&&data.toString("base64")===image.source.data&&createHash("sha256").update(data).digest("hex")===ref.sha256;
      });
    }finally{await handle.close();}
  }
  async beforePrompt(before:string,expectedContext?:string):Promise<ClaudeHistoryCheckpoint>{
    if(!uuid.test(before))throw Error("Claude回退请求身份无效。");
    await this.page();const index=this.#index;
    if(!index||expectedContext&&expectedContext!==index.contextSha)throw Error("Claude会话内容或父链已由其他入口变化，请重新读取。");
    const position=index.entries.findIndex(entry=>entry.id===before);
    if(position<0||!index.entries[position].prompt)throw Error("Claude回退只能选择当前父链的用户请求。");
    let boundary=position+1;while(index.entries[boundary]?.caveat)boundary++;
    return {sha:index.sha,context_sha:index.contextSha,through:index.entries[boundary]?.id??null,prefix:index.entries.slice(boundary).map(entry=>[entry.id,entry.contentSha]),excluded:index.entries.slice(0,boundary).map(entry=>entry.id)};
  }
  async checkpoint(through:string,expectedSha?:string):Promise<ClaudeHistoryCheckpoint>{
    if(!uuid.test(through))throw Error("Claude分支消息身份无效。");
    await this.page();const index=this.#index;
    if(!index||expectedSha&&expectedSha!==index.sha)throw Error("Claude历史已由其他入口变化，请重新读取。");
    const position=index.entries.findIndex(entry=>entry.id===through);
    if(position<0)throw Error("Claude分支消息不在当前父链中。");
    const {handle}=await this.#open(index.file);
    try{
      const entry=index.entries[position],bytes=Buffer.alloc(entry.bytes);await handle.read(bytes,0,bytes.length,entry.offset);
      const row=JSON.parse(bytes.toString("utf8"));
      if(row.uuid!==through||row.type!=="assistant"||stamp(await handle.stat())!==index.stamp)throw Error("Claude分支必须固定当前父链的AI回复。");
    }finally{await handle.close();}
    return {sha:index.sha,context_sha:index.contextSha,through,prefix:index.entries.slice(position).map(entry=>[entry.id,entry.contentSha]),excluded:index.entries.slice(0,position).map(entry=>entry.id)};
  }
  async verifyFork(checkpoint:ClaudeHistoryCheckpoint){
    await this.page();const entries=this.#index?.entries,position=entries?.findIndex(entry=>entry.id===checkpoint.through),excluded=new Set(checkpoint.excluded);
    if(checkpoint.through===null){
      if(!entries||checkpoint.prefix.length||entries.some(entry=>entry.conversation||excluded.has(entry.id)))throw Error("Claude尚未确认回退到首轮请求之前。");return;
    }
    if(!entries||position===undefined||position<0||JSON.stringify(entries.slice(position).map(entry=>[entry.id,entry.contentSha]))!==JSON.stringify(checkpoint.prefix)||entries.some(entry=>excluded.has(entry.id)))throw Error("Claude原生分支未保留指定消息内容、父链或截断位置，请核对原操作。");
  }
  async exists(){return !!await this.#resolve();}
  async terminalContinuation() {
    const file = await this.#resolve();
    if (!file) return terminalContinuationText([]);
    const {handle, stat} = await this.#open(file);
    try {
      const index = this.#index?.file === file && this.#index.stamp === stamp(stat)
        ? this.#index : await this.#scan(file, handle, stat);
      this.#index = index;
      const messages: string[] = [];
      let size = 0;
      for (const entry of index.entries) {
        if (!entry.conversation) continue;
        const bytes = Buffer.alloc(entry.bytes);
        const {bytesRead} = await handle.read(bytes, 0, bytes.length, entry.offset);
        if (bytesRead !== bytes.length) throw Error("Claude 历史条目已变化。");
        const row = JSON.parse(bytes.toString("utf8"));
        if (row.uuid !== entry.id || row.sessionId !== this.sessionId) throw Error("Claude 历史条目身份已变化。");
        if (row.isMeta === true || row.isApiErrorMessage || taskNotification(row) || claudeRepairText(row)) continue;
        const content = row.message?.content;
        const text = typeof content === "string" ? content : Array.isArray(content) ?
          content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n") : "";
        const message = terminalContinuationMessage(entry.prompt ? "user" : "assistant", text);
        if (!message) continue;
        size += Buffer.byteLength(message) + (messages.length ? 2 : 0);
        messages.push(message);
        if (size > terminalContinuationBudget) break;
      }
      if (stamp(await handle.stat()) !== index.stamp || await this.#resolve() !== file ||
          stamp(await lstat(file)) !== index.stamp) throw Error("Claude 历史在读取期间已变化，请重新打开接续。");
      return terminalContinuationText(messages.reverse());
    } finally { await handle.close(); }
  }
  async terminalTurns(promptId: string | undefined, stopped: string[], idleTeammates?: IdleTeammates) {
    if (promptId !== undefined && !uuid.test(promptId) || !promptId && !stopped.length) return;
    const file = await this.#resolve();
    if (!file) return;
    const { handle, stat } = await this.#open(file);
    try {
      const idleIdentity = idleTeammates && [...idleTeammates].map(([id, names]) => [id, [...names]]);
      const revision = JSON.stringify([file, stamp(stat), promptId, stopped, idleIdentity]);
      if (this.#terminalObservation?.revision === revision) return this.#terminalObservation.value;
      const candidates = new Set(stopped);
      let observation = await this.#observeTerminalTail(handle, stat.size, 512 * 1024, promptId, candidates, idleTeammates);
      if (observation.needsEarlier && observation.completed.size < candidates.size) {
        // MCP 与长上下文的原生快照可能将同一轮父链推到常规读取范围外。
        observation = await this.#observeTerminalTail(handle, stat.size, 8 * 1024 * 1024, promptId, candidates, idleTeammates);
      }
      const { resolved, interrupted, completed, taskNotifications, waitingForBackground } = observation;
      const value = { resolved, interrupted, completed, taskNotifications, waitingForBackground };
      if (stamp(await handle.stat()) === stamp(stat)) this.#terminalObservation = { revision, value };
      return value;
    } finally { await handle.close(); }
  }
  async #observeTerminalTail(handle: FileHandle, size: number, budget: number, promptId: string | undefined,
    candidates: Set<string>, idleTeammates?: IdleTeammates) {
    const start = Math.max(0, size - budget);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    lines.pop();
    if (start) lines.shift();
    const history = new Map<string, any>();
    const resolved = new Set<string>();
    let interrupted = false;
    let needsEarlier = false;
    const completed = new Map<string, number>();
    const taskNotifications = new Set<string>();
    const backgroundCounts = new Map<string, number>();
    const backgroundLaunches = new Map<string, Map<string, string>>();
    const backgroundReceipts = new Map<string, { tool: string; finished: number }>();
    const teammateReceipts = new Map<string, Set<string>>();
    for (const line of lines) {
      let row: any;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.sessionId !== this.sessionId || row.isSidechain === true || !uuid.test(String(row.uuid))) continue;
      history.set(row.uuid, row);
      if (row.type === "user" && candidates.size) {
        const result = row.toolUseResult;
        if (result?.isAsync === true && result.status === "async_launched" && typeof result.agentId === "string" &&
            candidates.has(row.promptId) && Array.isArray(row.message?.content)) {
          const tool = row.message.content.find((part: any) => part?.type === "tool_result")?.tool_use_id;
          if (typeof tool === "string") {
            const launches = backgroundLaunches.get(row.promptId) ?? new Map<string, string>();
            launches.set(result.agentId, tool);
            backgroundLaunches.set(row.promptId, launches);
          }
        }
        if (taskNotification(row) && typeof row.message?.content === "string") {
          const header = row.message.content.slice(0, 2048).split("<summary>", 1)[0];
          const task = taskHeader.exec(header);
          const finished = Date.parse(row.timestamp);
          if (task && /<status>(?:completed|failed|stopped)<\/status>/.test(header) && Number.isFinite(finished))
            backgroundReceipts.set(task[1], { tool: task[2], finished });
        }
      }
      if (row.type === "user" && row.promptId === promptId) {
        if (row.rowSource === "harness" && typeof row.interruptedMessageId === "string") interrupted = true;
        if (Array.isArray(row.message?.content)) for (const part of row.message.content) {
          if (part.type !== "tool_result" || typeof part.tool_use_id !== "string") continue;
          resolved.add(part.tool_use_id);
          if (row.toolDenialKind === "user-rejected") interrupted = true;
        }
      }
      if (!candidates.size || row.type !== "system") continue;
      const teammateStop = !!idleTeammates?.size && row.subtype === "stop_hook_summary" && row.preventedContinuation === false;
      if (row.subtype !== "turn_duration" && !teammateStop) continue;
      const summary = teammateStop ? row : history.get(row.parentUuid);
      if (!summary && start > 0 && uuid.test(String(row.parentUuid))) needsEarlier = true;
      if (summary?.subtype !== "stop_hook_summary") continue;
      let parent = summary.parentUuid;
      // 汇总与轮次标识之间的父链可能经过原生附件和工具结果。
      let success = false;
      for (let depth = 0; parent && depth < 1024; depth++) {
        const previous = history.get(parent);
        if (!previous) {
          if (start > 0 && uuid.test(String(parent))) needsEarlier = true;
          break;
        }
        if (previous.uuid === row.uuid) break;
        if (previous.type === "assistant" && previous.message?.stop_reason === "end_turn" &&
            !previous.isApiErrorMessage && !previous.isAbortedMidStream && !claudeRepairText(previous)) success = true;
        if (prompt(previous) && previous.promptId) {
          const ended = Date.parse(row.timestamp);
          if (success && candidates.has(previous.promptId) && Number.isFinite(ended)) {
            const expected = idleTeammates?.get(previous.promptId);
            if (teammateStop) {
              const name = expected?.size ? teammateIdleMessage(previous) : undefined;
              const idleAt = name ? expected?.get(name) : undefined;
              const receivedAt = Date.parse(previous.timestamp);
              if (!name || idleAt === undefined || !Number.isFinite(receivedAt) || receivedAt < idleAt) break;
              const receipts = teammateReceipts.get(previous.promptId) ?? new Set<string>();
              receipts.add(name);
              teammateReceipts.set(previous.promptId, receipts);
              // 命名队友处理空闲消息的父轮没有 turn_duration。按原轮的每位队友确认收件后结算。
              if (receipts.size === expected?.size) completed.set(previous.promptId, ended);
              break;
            }
            if (expected?.size) break;
            completed.set(previous.promptId, ended);
            if (taskNotification(previous)) taskNotifications.add(previous.promptId);
            if (Number.isSafeInteger(row.pendingBackgroundAgentCount) && row.pendingBackgroundAgentCount > 0)
              backgroundCounts.set(previous.promptId, row.pendingBackgroundAgentCount);
            else backgroundCounts.delete(previous.promptId);
          }
          break;
        }
        parent = previous.parentUuid;
      }
    }
    let waitingForBackground: string | undefined;
    for (const [id, count] of backgroundCounts) {
      const ended = completed.get(id)!;
      const launches = [...(backgroundLaunches.get(id) ?? [])];
      const receipts = launches.flatMap(([agent, tool]) => {
        const receipt = backgroundReceipts.get(agent);
        return receipt?.tool === tool ? [receipt.finished] : [];
      });
      if (receipts.length === launches.length && receipts.filter(finished => finished >= ended).length >= count) {
        completed.set(id, Math.max(ended, ...receipts));
      } else {
        completed.delete(id);
        waitingForBackground = id;
        if (start > 0 && launches.length < count) needsEarlier = true;
      }
    }
    return { resolved, interrupted, completed, taskNotifications, waitingForBackground, needsEarlier };
  }
  async #resolve(){
    const root=await realpath(this.configRoot).catch(error=>{if(error.code==="ENOENT")return undefined;throw error;});if(!root)return undefined;
    const projects=path.join(root,"projects");let info;
    try{info=await lstat(projects);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}
    if(!info.isDirectory()||info.isSymbolicLink())throw Error("Claude历史目录不是固定普通目录。");
    const canonicalCwd=await realpath(this.cwd),keys=[...new Set([this.cwd,canonicalCwd].map(value=>value.replace(/[^a-zA-Z0-9]/g,"-")))];
    const candidate=async(name:string)=>{
      const directory=path.join(projects,name),file=path.join(directory,this.sessionId+".jsonl");
      try{
        const parent=await lstat(directory);if(!parent.isDirectory()||parent.isSymbolicLink())throw Error("Claude历史项目不是固定普通目录。");
        const stat=await lstat(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error("Claude固定历史不是普通文件。");return file;
      }catch(error){if(["ENOENT","ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code??""))return undefined;throw error;}
    };
    for(const key of keys){const file=await candidate(key);if(file)return file;}
    // 不枚举会话内容；较长目录的提供方编码可变，只按本次UUID查普通项目目录。
    const directories=await readdir(projects,{withFileTypes:true});if(directories.length>4096)throw Error("Claude项目目录超出本次身份查找预算。");
    const matches:string[]=[];
    for(const directory of directories){if(!directory.isDirectory()||keys.includes(directory.name))continue;const file=await candidate(directory.name);if(file)matches.push(file);}
    if(matches.length>1)throw Error("Claude原会话存在多个历史位置，请核对账户和目录。");return matches[0];
  }
  async #open(file:string){
    const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{const stat=await handle.stat();if(!stat.isFile()||stat.size>MAX_FILE)throw Error("Claude历史不是普通文件或超过512MiB预算。");return {handle,stat};}catch(error){await handle.close();throw error;}
  }
  async #scan(file:string,handle:FileHandle,initial:Stats):Promise<Index>{
    const entries=new Map<string,Entry>(),digest=createHash("sha256"),canonicalCwd=await realpath(this.cwd);
    let position=0,start=0,pending=Buffer.alloc(0),leaf:string|undefined,scopeSeen=false;
    const row=(line:Buffer,offset:number,bytes:number)=>{
      if(line.length>MAX_LINE)throw Error("Claude历史单行超过2MiB预算。");if(!line.toString("utf8").trim())return;
      let value:any;try{value=JSON.parse(line.toString("utf8"));}catch{throw Error("Claude历史包含未完成或无效记录，请稍后读取。");}
      if(!value||typeof value!=="object"||Array.isArray(value))throw Error("Claude历史记录格式无效。");
      if(value.sessionId!==undefined&&value.sessionId!==this.sessionId)throw Error("Claude历史记录属于不同会话。");
      if(value.cwd!==undefined){if(typeof value.cwd!=="string"||path.resolve(value.cwd)!==canonicalCwd&&path.resolve(value.cwd)!==path.resolve(this.cwd))throw Error("Claude历史目录与固定范围不同。");scopeSeen=true;}
      if(value.type==="last-prompt"&&Object.hasOwn(value,"leafUuid")){
        if(value.leafUuid!==null&&(typeof value.leafUuid!=="string"||!uuid.test(value.leafUuid)))throw Error("Claude历史末端身份无效。");leaf=value.leafUuid??undefined;return;
      }
      if(value.isSidechain===true||typeof value.uuid!=="string"||!("parentUuid" in value)&&!['user','assistant','system'].includes(value.type))return;
      if(!uuid.test(value.uuid))throw Error("Claude历史条目身份无效。");
      const parent=value.logicalParentUuid??value.parentUuid;
      if(parent!==null&&parent!==undefined&&(typeof parent!=="string"||!uuid.test(parent)))throw Error("Claude历史父条目身份无效。");
      const text=value.type==="user"&&typeof value.message?.content==="string"?value.message.content:"";
      const command=/^\s*<command-name>\/[^<>\s]+<\/command-name>\s*<command-message>[^<>]*<\/command-message>\s*<command-args>[\s\S]*<\/command-args>\s*$/.test(text);
      const output=/^\s*<local-command-(stdout|stderr)>[\s\S]*<\/local-command-\1>\s*$/.test(text);
      const input=prompt(value)&&!value.isCompactSummary;
      entries.set(value.uuid,{id:value.uuid,parent:parent??undefined,offset,bytes,contentSha:contentSha(value),prompt:input,caveat:caveat(value),conversation:input||value.type==="assistant",command,output});leaf=value.uuid;
      if(entries.size>MAX_ROWS)throw Error("Claude历史索引超过十万条预算。");
    };
    const buffer=Buffer.alloc(64*1024);
    while(position<initial.size){
      const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,initial.size-position),position);if(!bytesRead)throw Error("Claude历史在读取期间被截断。");
      digest.update(buffer.subarray(0,bytesRead));pending=Buffer.concat([pending,buffer.subarray(0,bytesRead)]);position+=bytesRead;
      let end:number;while((end=pending.indexOf(10))>=0){row(pending.subarray(0,end),start,end+1);start+=end+1;pending=pending.subarray(end+1);}
      if(pending.length>MAX_LINE)throw Error("Claude历史单行超过2MiB预算。");
    }
    if(pending.length)row(pending,start,pending.length);
    if(stamp(await handle.stat())!==stamp(initial))throw Error("Claude历史在扫描期间已变化，请刷新。");
    if(entries.size&&!scopeSeen)throw Error("Claude历史缺少可核验的固定工作目录。");
    const chain:Entry[]=[],seen=new Set<string>();
    while(leaf){if(seen.has(leaf))throw Error("Claude历史父链存在循环。");seen.add(leaf);const entry=entries.get(leaf);if(!entry)throw Error("Claude历史父链不完整，请在原生CLI核对。");chain.push(entry);leaf=entry.parent;}
    // 单独粘贴的输出标签仍是作者输入，只有直接父记录为命令时才归入输出。
    for(const entry of chain){
      if(entry.command)entry.conversation=false;
      if(entry.output&&entry.parent&&entries.get(entry.parent)?.command)entry.prompt=entry.conversation=false;
    }
    const contextSha=createHash("sha256").update(JSON.stringify(chain.map(entry=>[entry.id,entry.parent,entry.contentSha]))).digest("hex");
    return {file,stamp:stamp(initial),sha:digest.digest("hex"),contextSha,entries:chain};
  }
  async page(cursor?:string):Promise<ExternalHistoryPage>{
    const file=await this.#resolve();if(!file){if(cursor)throw Error("Claude原历史已不可用。");return {messages:[],truncated:false};}
    const {handle,stat}=await this.#open(file);
    try{
      if(!this.#index||this.#index.file!==file||this.#index.stamp!==stamp(stat)){
        if(cursor)throw Error("Claude历史文件已变化，请从第一页读取。");this.#index=await this.#scan(file,handle,stat);
      }
      const index=this.#index;let offset=0;
      if(cursor){
        if(typeof cursor!=="string"||cursor.length>8192||!/^[a-zA-Z0-9_-]+$/.test(cursor))throw Error("Claude历史游标无效或超过预算。");
        let value:any;try{value=JSON.parse(Buffer.from(cursor,"base64url").toString("utf8"));}catch{throw Error("Claude历史游标无效。");}
        if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).sort().join(",")!=="offset,session,sha"||value.session!==this.sessionId||value.sha!==index.sha||!Number.isSafeInteger(value.offset)||value.offset<0||value.offset>=index.entries.length)throw Error("Claude历史游标不属于原会话或快照。");offset=value.offset;
      }
      const messages:ExternalMessage[]=[];let end=offset;
      while(end<index.entries.length&&messages.length<8){
        const entry=index.entries[end++],bytes=Buffer.alloc(entry.bytes);const read=await handle.read(bytes,0,bytes.length,entry.offset);if(read.bytesRead!==bytes.length)throw Error("Claude历史条目已变化。");
        const value=JSON.parse(bytes.toString("utf8"));if(value.uuid!==entry.id||value.sessionId!==undefined&&value.sessionId!==this.sessionId)throw Error("Claude历史条目身份已变化。");
        if(claudeRepairText(value)){
          const blocks=value.message.content;
          if(!Array.isArray(blocks))continue;
          value.message.content=blocks.filter(part=>part?.type!=="text");
          if(!value.message.content.length)continue;
        }
        if(value.type==="system"&&value.subtype==="compact_boundary"){
          const boundary=claudeCompactionMessage(value,entry.id);
          if(boundary)messages.push(boundary);
          continue;
        }
        const content=textContent(value.message?.content);
        const toolResult=Array.isArray(value.message?.content)&&value.message.content.length>0&&value.message.content.every((part:any)=>part.type==="tool_result");
        if(content)messages.push({id:entry.id,role:toolResult?"tool":value.type==="assistant"?"assistant":value.type==="system"||value.isMeta===true||value.isCompactSummary===true||entry.output&&!entry.prompt?"system":"user",text:content,...(value.type==="assistant"||entry.prompt?{turn_id:entry.id}:{})});
        else if(value.type==="attachment")messages.push({id:entry.id,role:"system",text:"[会话附件："+String(value.attachment?.type??"未知")+"]\n"+(typeof value.rendered==="string"?value.rendered:JSON.stringify(value.attachment??{}))});
        else messages.push({id:entry.id,role:"system",text:"[提供方记录："+String(value.subtype??value.type)+"]",truncated:true});
      }
      if(stamp(await handle.stat())!==index.stamp)throw Error("Claude历史在分页期间已变化，请刷新。");
      const next=end<index.entries.length?Buffer.from(JSON.stringify({session:this.sessionId,sha:index.sha,offset:end})).toString("base64url"):undefined;
      return boundedExternalHistory(messages.reverse(),next);
    }finally{await handle.close();}
  }
}
