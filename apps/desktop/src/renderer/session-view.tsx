import React,{createContext,useContext,useEffect,useRef} from "react";
import {desktop,type DesktopBridge} from "./bridge.ts";
import type {WorkRef} from "@hetu/plugin-sdk";

const SessionView=createContext<DesktopBridge["agentSession"]>(desktop.agentSession);
export const useSessionView=()=>useContext(SessionView);

/** 子控件使用固定窗格绑定，异步回包不能借用后来标签的输入权。 */
export function SessionViewProvider({id,work,children}:{id:string;work?:WorkRef;children:React.ReactNode}){
  const instance=useRef(crypto.randomUUID());
  const live=useRef(true),binding=useRef<{view_id:string;view_generation:number;view_instance:string;session_id:string}>();
  const scope=work?{work_ref:work}:{scope:"library"};
  useEffect(()=>{live.current=true;return()=>{live.current=false;const fixed=binding.current;binding.current=undefined;if(fixed)void desktop.agentSession("view_release",{...scope,...fixed}).catch(()=>{});};},[id]);
  const invoke=useRef<DesktopBridge["agentSession"]>();
  const transitions=useRef<Promise<unknown>>(Promise.resolve());
  const execute:DesktopBridge["agentSession"]=async(method,input={})=>{
    const previous=binding.current;
    if(!live.current)throw Error("会话窗格已关闭，旧请求未发送。");
    if(method==="view_release"&&!input.view_id){
      if(!previous||input.session_id&&input.session_id!==previous.session_id)return;
      binding.current={...previous,view_generation:-1};return desktop.agentSession("view_release",{...scope,...previous});
    }
    if(method==="terminal_resize"&&(previous?.view_generation??0)<0)return;
    if(previous&&input.session_id&&input.session_id!==previous.session_id&&!["get","select","new","runtime","runtime_results"].includes(method))throw Error("会话窗格已切换，旧请求未发送。");
    if(method==="select"||method==="get"&&!input.session_id&&(!previous||previous.view_generation<0)||method==="new"||method==="remove"){
      let value;
      if(method==="select")value=await desktop.agentSession("get",{...scope,...input});
      else try{value=await desktop.agentSession(method,{...scope,...input,...(previous&&previous.view_generation>=0&&["new","remove"].includes(method)?previous:{})});}
      catch(error){
        if(method!=="remove"||!previous||!live.current)throw error;
        // 移除已完成但回执丢失时，仅读取本窗格已经转移的绑定，不再次移除。
        const recovered=await desktop.agentSession("view_status",{...scope,view_id:id,view_instance:instance.current});
        if(!recovered.binding||recovered.binding.session_id===previous.session_id)throw error;
        value=await desktop.agentSession("get",{...scope,session_id:recovered.binding.session_id});
        if(!value.placeholder)throw error;
      }
      if(!live.current)throw Error("会话窗格已关闭，请从侧栏打开原会话。");
      if(method==="select"||!previous||previous.view_generation<0||previous.session_id!==value.session_id){
        let result;
        try{result=await desktop.agentSession("view_bind",{...scope,view_id:id,view_instance:instance.current,session_id:value.session_id});}
        catch(error){const recovered=await desktop.agentSession("view_status",{...scope,view_id:id,view_instance:instance.current});if(recovered.binding?.session_id!==value.session_id)throw error;result=recovered;}
        const fixed={...result.binding,session_id:value.session_id};
        if(!live.current){await desktop.agentSession("view_release",{...scope,...fixed});throw Error("会话窗格已关闭。");}
        binding.current=fixed;
      }
      if(method==="select"){
        const fixed=binding.current;
        try{return await desktop.agentSession("select",{...scope,...input,...fixed});}
        catch(error){
          // 绑定已经转移而选择回执失败时，先恢复本窗格，才能交回原窗格输入权。
          if(live.current&&binding.current===fixed&&fixed){
            try{
              if(previous&&previous.view_generation>=0){const restored=await desktop.agentSession("view_bind",{...scope,view_id:id,view_instance:instance.current,session_id:previous.session_id});binding.current={...restored.binding,session_id:previous.session_id};}
              else{await desktop.agentSession("view_release",{...scope,...fixed});binding.current=undefined;}
            }catch(recovery){binding.current={...fixed,view_generation:-1};throw Error((error as Error).message+"；原窗格绑定未恢复："+(recovery as Error).message);}
          }
          throw error;
        }
      }
      return value;
    }
    try{return await desktop.agentSession(method,{...scope,...input,...(previous&&(!input.session_id||input.session_id===previous.session_id)?previous:{})});}
    catch(error){
      const current=binding.current;
      // 关闭／转移后的旧几何已失去显示用途；输入和其他写操作仍保留原错误。
      if(method==="terminal_resize"&&previous&&(!current||current.view_generation!==previous.view_generation||current.view_instance!==previous.view_instance||current.session_id!==previous.session_id))return;
      throw error;
    }
  };
  if(!invoke.current)invoke.current=(method,input={})=>{
    if(["select","new","remove","view_release"].includes(method)||method==="get"&&!input.session_id){const pending=transitions.current.catch(()=>{}).then(()=>execute(method,input));transitions.current=pending;return pending;}
    return execute(method,input);
  };
  return <SessionView.Provider value={invoke.current}>{children}</SessionView.Provider>;
}
