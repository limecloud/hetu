import React,{useEffect,useMemo,useRef,useState} from "react";
import type {ContextMenuItem} from "@hetu/workbench-ui";
import type {SessionSnapshot} from "../agent-session-contract.ts";
import {CodexTerminal,type TerminalTransport} from "./codex-terminal.tsx";
import {TerminalWriteQueue} from "./external-terminal-write-queue.ts";
import type { TerminalContinuation } from "./terminal-renderer.ts";
import type {AgentQuickPrompt} from "../shared/terminal-quick-commands.ts";

type Request=(input:Record<string,unknown>)=>Promise<any>;
type TerminalStatus = Pick<SessionSnapshot, "state" | "terminal_connected" | "terminal_observation" | "terminal_quote_ready"> & {terminal_waiting: boolean};
const project=(value:any,output=value.output??""):SessionSnapshot&{total_units:number;terminal_waiting?:true}=>({...value,messages:[],updated_at:new Date().toISOString(),terminal_replay:output});
const outputChanged=(error:unknown)=>error instanceof Error&&/原(?:会话|终端)输出已变化|原终端检查点已变化/.test(error.message);

/** 沿公开Bot会话读取同一PTY；原序列缺段交给既有TerminalStream回读，不另启进程。 */
export function BotTerminal({session,request,canObserve,preferences,notify,enabled,registerFlush,toolbarTarget,onStatus,paneActions,chatDraftTargets,onContinue,onQuickPrompt,quickPromptClient,visible=true,paneActive=true}:{canObserve(id:string):boolean;visible?:boolean;paneActive?:boolean;paneActions:ContextMenuItem[];chatDraftTargets?(readQuote:()=>string,sourceId?:string):ContextMenuItem[];onContinue?(source:TerminalContinuation):void;onQuickPrompt?(command:AgentQuickPrompt,check:()=>void):Promise<void>;quickPromptClient?:string;session:any;request:Request;preferences:any;notify(message:string):void;enabled:boolean;registerFlush(value:TerminalWriteQueue["flush"]|undefined):void;toolbarTarget?:HTMLElement|null;onStatus(value:{session_id:string;generation:number},status:TerminalStatus):void}){
  const [snapshot,setSnapshot]=useState(()=>project(session)),[readError,setReadError]=useState(false),latest=useRef(request),errors=useRef(notify);latest.current=request;errors.current=notify;
  const status=useRef(onStatus);status.current=onStatus;
  const channel=useMemo(()=>{
    const writes=new TerminalWriteQueue(input=>latest.current(input),()=>setReadError(true));
    const fetchPage=(offset:number,fixed?:Pick<SessionSnapshot,"generation"|"terminal_sequence">)=>latest.current({
      method:"session_read",session_id:session.session_id,offset,limit:8000,
      ...(fixed?{expected_generation:fixed.generation,expected_sequence:fixed.terminal_sequence}:{}),
    });
    const readPages=async(first:any,start:number)=>{
      const initial=start===0?first:await fetchPage(start,first);
      let text=initial.output,next=initial.next_offset,pages=1;
      while(next!==null&&next!==undefined){
        if(++pages>128)throw Error("终端回放超过读取预算，请核对原会话。");
        const page=await fetchPage(next,first);
        if(page.next_offset!==null&&page.next_offset<=next)throw Error("终端回放游标没有推进。");text+=page.output;next=page.next_offset;
      }
      return text;
    };
    const read=async(first:Awaited<ReturnType<typeof fetchPage>>)=>{
      const start=first.terminal_tail_offset??0;
      return project(first,await readPages(first,start));
    };
    const readCheckpoint=async()=>{
      const first=await fetchPage(0);
      if(!first.terminal_checkpoint_available)return read(first);
      const fixed={method:"session_read",session_id:session.session_id,format:"terminal_checkpoint",expected_generation:first.generation,expected_sequence:first.terminal_sequence};
      let checkpoint="",offset=0,cursor:string|undefined;
      for(let page=0;page<256;page++){
        const result=await latest.current({...fixed,offset,...(cursor?{cursor}:{})});
        if(!result.output&&offset===0&&result.next_offset===null)return read(first);
        if(typeof result.output!=="string"||result.offset!==offset||typeof result.cursor!=="string"||cursor&&result.cursor!==cursor)
          throw Error("原终端检查点不完整。");
        checkpoint+=result.output;
        if(result.next_offset===null){
          const parsed=JSON.parse(checkpoint);
          const end=first.terminal_output_end;
          const retainedStart=end-first.total_units;
          if(!Number.isSafeInteger(parsed?.offset)||parsed.offset<retainedStart||parsed.offset>end)
            throw Error("终端检查点与原输出不连续。");
          const start=Math.min(first.terminal_tail_offset??0,parsed.offset-retainedStart);
          return {...project(first,await readPages(first,start)),terminal_checkpoint:parsed};
        }
        if(result.next_offset!==checkpoint.length||result.next_offset<=offset)throw Error("原终端检查点游标没有推进。");
        offset=result.next_offset;
        cursor=result.cursor;
      }
      throw Error("原终端检查点超过读取预算。");
    };
    const recover=async()=>{
      for(let attempt=0;attempt<3;attempt++){
        try{return await readCheckpoint();}
        catch(error){if(!outputChanged(error)||attempt===2)throw error;}
      }
      throw Error("终端输出尚未同步，请核对原线程后再输入。");
    };
    const transport: TerminalTransport = {
      read: recover,
      readContinuation: ({session_id,generation,thread_id}) => latest.current({
        method:"session_read",format:"terminal_continuation",session_id,expected_generation:generation,thread_id,
      }),
      input: value => writes.enqueue({method: "session_input", ...value}),
      resize: value => writes.enqueue({method: "session_resize", ...value}),
      clear: value => writes.enqueue({method: "session_terminal_clear", ...value}),
      reset: value => writes.enqueue({method: "session_terminal_reset", ...value}),
      subscribe: listener => {
      let active=true,timer:ReturnType<typeof setTimeout>,previous:SessionSnapshot|undefined;
      const poll=async()=>{
        if(!active)return;
        // 切换期间旧终端仍挂载，只有恢复原绑定后才继续观察。
        if(!canObserve(session.session_id)){timer=setTimeout(()=>void poll(),500);return;}
        try{
          const first=await fetchPage(0);
          if(!active)return;
          if(!canObserve(session.session_id)){timer=setTimeout(()=>void poll(),500);return;}
          // 状态取自同一页，持续输出造成回放重读时仍可显示当前活动。
          const {session_id,generation}=first;
          if(session_id&&generation!==undefined&&session_id===session.session_id&&generation===session.generation)
            status.current({session_id,generation},{
              state: first.state,
              terminal_connected: first.terminal_connected,
              terminal_quote_ready: first.terminal_quote_ready,
              terminal_waiting: first.terminal_waiting === true,
              terminal_observation: first.terminal_connected ? first.terminal_observation : undefined,
            });
          const sameOutput=previous?.generation===generation&&previous?.terminal_sequence===first.terminal_sequence&&
            previous?.terminal_clear_sequence===first.terminal_clear_sequence&&previous?.terminal_output_end===first.terminal_output_end;
          const current=previous&&sameOutput?project(first,previous.terminal_replay):await read(first);
          if(!active)return;
          setSnapshot(current);
          if(!sameOutput)listener({type:"terminal_snapshot",snapshot:current});
          previous=current;
        }catch(error){
          if(canObserve(session.session_id)&&!outputChanged(error)){
            if(active){setReadError(true);errors.current((error as Error).message+" 请关闭重开原会话后核对。");}
            return;
          }
        }
        if(active)timer=setTimeout(()=>void poll(),500);
      };
      void poll();return()=>{active=false;clearTimeout(timer);};
      }
    };
    return {transport,flush:(scope?:"input")=>writes.flush(scope)};
  },[session.session_id,session.generation]);
  useEffect(()=>{registerFlush(channel.flush);return()=>registerFlush(undefined);},[channel]);
  const conversation = session.session_id===snapshot.session_id && session.generation===snapshot.generation && session.thread_id===snapshot.thread_id
    ? session.conversation : undefined;
  return <div className="external-bot-terminal"><CodexTerminal visible={visible} paneActive={paneActive} paneActions={paneActions} chatDraftTargets={chatDraftTargets} onContinue={onContinue} onQuickPrompt={onQuickPrompt} quickPromptClient={quickPromptClient} snapshot={{...snapshot,messages:conversation?.messages??[]}} transport={channel.transport} preferences={preferences} notify={notify} readOnly={!enabled||readError} toolbarTarget={toolbarTarget}/></div>;
}
