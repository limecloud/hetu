import {terminalReplayTail} from "../shared/terminal-replay.ts";
import type {AgentSessionEvent,SessionSnapshot} from "../agent-session-contract.ts";
type OutputEvent=Extract<AgentSessionEvent,{type:"terminal"}>;
export type TerminalSnapshotEvent={type:"terminal_snapshot";snapshot:SessionSnapshot};
type StreamEvent=OutputEvent|TerminalSnapshotEvent;
type Options={read():Promise<SessionSnapshot>;reset(replay:string,snapshot:SessionSnapshot):Promise<void>;write(data:string):void;flush?():Promise<void>;error(error:Error):void;inputStatus?(ready:boolean):void};

function validPosition(snapshot:SessionSnapshot){
  const end=snapshot.terminal_output_end;
  return end===undefined||Number.isSafeInteger(end)&&end>=snapshot.terminal_replay!.length;
}

function appendedOutput(current:SessionSnapshot,next:SessionSnapshot){
  const previous=current.terminal_replay!,incoming=next.terminal_replay!;
  const before=current.terminal_output_end,after=next.terminal_output_end;
  if(before===undefined||after===undefined)return incoming.startsWith(previous)?incoming.slice(previous.length):undefined;
  const start=after-incoming.length,oldStart=before-previous.length;
  if(after<=before||start>before||start<oldStart)return undefined;
  const overlap=before-start;
  if(incoming.slice(0,overlap)!==previous.slice(start-oldStart))return undefined;
  return incoming.slice(overlap);
}

/** 固定输入代次，回放与实时数据按游标消重；缺段只回读原宿主。 */
export class TerminalStream {
  #current?:SessionSnapshot;
  #sequence=0;
  #pending:StreamEvent[]=[];
  #sync?:Promise<void>;
  #synced=false;
  #closed=false;
  private options:Options;
  constructor(options:Options){this.options=options;}
  get acceptsInput(){return !this.#closed&&this.#synced&&!!this.#current?.terminal_connected&&!this.#sync;}
  dispose(){this.#closed=true;this.#pending=[];this.options.inputStatus?.(false);}
  receive(event:StreamEvent){
    if(this.#closed)return;
    if(this.#sync){this.#pending.push(event);return;}
    if(!this.#synced||!this.#apply(event)){this.#pending.push(event);void this.sync().catch(error=>{if(!this.#closed)this.options.error(error);});}
  }
  #apply(event:StreamEvent,queuedBeforeRead=false){
    const current=this.#current!;
    if(event.type==="terminal_snapshot"){
      const next=event.snapshot;
      if(!Number.isSafeInteger(next.terminal_sequence)||!Number.isSafeInteger(next.generation)||typeof next.terminal_replay!=="string"||!validPosition(next))return false;
      if(next.session_id!==current.session_id||next.generation! < current.generation!||next.generation===current.generation&&next.terminal_sequence! < this.#sequence)return true;
      if(next.generation!==current.generation)return false;
      // 同序号可能经历多次断开与接回，宿主重读覆盖已排队的连接状态。
      if(next.terminal_connected!==current.terminal_connected&&!(queuedBeforeRead&&next.terminal_sequence===this.#sequence))return false;
      if(next.terminal_clear_sequence!==current.terminal_clear_sequence)return false;
      if(next.terminal_sequence===this.#sequence){
        if(next.terminal_output_end!==current.terminal_output_end)return false;
        if(next.terminal_output_end===undefined)return next.terminal_replay===current.terminal_replay;
        // 同一序号的轮询尾部可能短于检查点恢复读取。核对共同尾部即可，不重置已恢复的画面。
        const overlap=Math.min(next.terminal_replay.length,current.terminal_replay!.length);
        return next.terminal_replay.slice(next.terminal_replay.length-overlap)===current.terminal_replay!.slice(current.terminal_replay!.length-overlap);
      }
      const delta=appendedOutput(current,next);
      if(delta===undefined)return false;
      // 轮询快照包含已核对的中间字节，序号跳跃不表示缺段，也不暂停正在输入的作者。
      this.#current=next;this.#sequence=next.terminal_sequence!;this.options.write(delta);return true;
    }
    if(event.session_id!==current.session_id||event.generation<current.generation!||event.generation===current.generation&&event.sequence<=this.#sequence)return true;
    if(event.generation!==current.generation||event.sequence!==this.#sequence+1)return false;
    if(event.cleared)return false;
    const end=current.terminal_output_end;
    this.#sequence=event.sequence;
    this.#current={...current,terminal_sequence:event.sequence,terminal_replay:terminalReplayTail(current.terminal_replay!+event.data),terminal_output_end:end===undefined?undefined:end+event.data.length};
    this.options.write(event.data);return true;
  }
  sync():Promise<void>{
    if(this.#closed)return Promise.resolve();
    if(this.#sync)return this.#sync;
    this.#synced=false;
    this.options.inputStatus?.(false);
    this.#sync=Promise.resolve().then(async()=>{
      for(let attempt=0;attempt<3;attempt++){
        let beforeRead=this.#pending.length;
        const snapshot=await this.options.read();
        if(this.#closed)return;
        if(!Number.isSafeInteger(snapshot.terminal_sequence)||!Number.isSafeInteger(snapshot.generation)||typeof snapshot.terminal_replay!=="string"||!validPosition(snapshot))throw Error("终端回放信息不完整，请核对当前会话。");
        // 重连期间原连接的迟到快照不能覆盖已显示的输出。新代次可以重置序号。
        const current=this.#current;
        if(current){
          if(snapshot.session_id!==current.session_id)throw Error("终端回放不属于原会话。");
          if(snapshot.generation!<current.generation!||snapshot.generation===current.generation&&snapshot.terminal_sequence!<this.#sequence)continue;
        }
        await this.options.reset(snapshot.terminal_replay,snapshot);
        if(this.#closed)return;
        this.#current=snapshot;this.#sequence=snapshot.terminal_sequence!;
        while(this.#pending.length){
          const queued=this.#pending;this.#pending=[];
          for(const [index,event] of queued.entries())if(!this.#apply(event,index<beforeRead))this.#pending.push(event);
          beforeRead=0;
          if(this.#pending.length)break;
          if(this.options.flush)await this.options.flush();
          if(this.#closed)return;
        }
        if(!this.#pending.length){this.#synced=true;return;}
      }
      throw Error("终端输出尚未同步，请核对原线程后再输入。");
    }).finally(()=>{this.#sync=undefined;this.options.inputStatus?.(this.acceptsInput);});
    return this.#sync;
  }
}
