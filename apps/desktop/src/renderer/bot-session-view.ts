import {useEffect,useRef} from "react";
import type {WorkRef} from "@hetu/plugin-sdk";
import {desktop} from "./bridge.ts";

export type BotViewBinding={view_id:string;view_generation:number;view_instance:string;session_id:string};
export type BotRequest=(input:Record<string,unknown>,binding?:BotViewBinding,active?:()=>boolean)=>Promise<any>;

/** 窗格只绑定原Bot机器会话，所有业务仍走Core固定角色与范围核验。 */
export function useBotSessionView(id:string,work:WorkRef|undefined,request:BotRequest){
  const instance=useRef(crypto.randomUUID());
  const binding=useRef(0);
  const live=useRef(true),current=useRef<BotViewBinding>(),latest=useRef(request);latest.current=request;
  const scope=work?{work_ref:work}:{scope:"library"};
  const release=async()=>{const fixed=current.current;current.current=undefined;if(fixed)await desktop.agentSession("runtime_view_release",{...scope,...fixed});};
  useEffect(()=>{live.current=true;return()=>{live.current=false;void release().catch(()=>{});};},[id]);
  const bindSession=async(session_id:string)=>{
    if(!live.current)throw Error("Bot窗格已关闭，原聊天保留。");
    const previous=current.current;
    let result;
    try{result=await desktop.agentSession("runtime_view_bind",{...scope,view_id:id,view_instance:instance.current,session_id});}
    catch(error){const recovered=await desktop.agentSession("runtime_view_status",{...scope,view_id:id,view_instance:instance.current});if(recovered.binding?.session_id!==session_id)throw error;result=recovered;}
    const fixed={...result.binding,session_id};current.current=fixed;
    if(!live.current){await release();throw Error("Bot窗格已关闭。");}
    return async()=>{
      if(current.current!==fixed)return;
      if(previous){const restored=await desktop.agentSession("runtime_view_bind",{...scope,view_id:id,view_instance:instance.current,session_id:previous.session_id});current.current={...restored.binding,session_id:previous.session_id};}
      else await release();
    };
  };
  const invoke:BotRequest=async(input)=>{
    const fixed=current.current;
    if(!live.current||!fixed||input.session_id!==fixed.session_id)throw Error("Bot窗格已切换或关闭，旧请求未发送。");
    return latest.current(input,fixed,()=>live.current&&current.current===fixed);
  };
  const bind=async(session_id:string)=>{
    binding.current++;
    try{return await bindSession(session_id);}finally{binding.current--;}
  };
  const canObserve=(sessionId:string)=>live.current&&!binding.current&&current.current?.session_id===sessionId;
  return {bind,release,request:invoke,canObserve};
}
