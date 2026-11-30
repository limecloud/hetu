import {useCallback,useEffect,useRef,useState} from "react";
import type {AgentSkillPage,AgentSkill} from "../shared/agent-skills.ts";

export type ReadAgentSkills=(input:{offset?:number;limit?:number;catalog_revision?:number})=>Promise<AgentSkillPage>;
export type ComposerSkills={state:"idle"|"checking"|"ready"|"error"|"unsupported";items:AgentSkill[];revision?:number;error?:string;onDemand(open:boolean):void;retry():void};

/** 菜单需要时才读取；每页固定原会话、代次及目录修订。 */
export function useAgentSkills(key:string,enabled:boolean,read?:ReadAgentSkills):ComposerSkills|undefined{
 const [result,setResult]=useState<{key:string;state:ComposerSkills["state"];items:AgentSkill[];revision?:number;error?:string}>({key,state:"idle",items:[]});
 const current=useRef(key),latest=useRef(read),live=useRef(true),pending=useRef<{key:string;promise:Promise<void>}>();current.current=key;latest.current=read;
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
 const refresh=useCallback(()=>{
  if(!enabled||!latest.current)return;
  if(pending.current?.key===key)return;
  const reader=latest.current,isCurrent=()=>live.current&&current.current===key;
  setResult(previous=>({key,state:"checking",items:previous.key===key?previous.items:[],revision:previous.key===key?previous.revision:undefined}));
  const promise=(async()=>{
   try{
    const items:AgentSkill[]=[];let offset=0,revision:number|undefined;
    for(let page=0;page<128;page++){
     const value=await reader({offset,limit:32,...(revision!==undefined?{catalog_revision:revision}:{})});
     if(!isCurrent())return;
     if(!Array.isArray(value.skills)||!Number.isSafeInteger(value.revision)||value.total>4096||revision!==undefined&&value.revision!==revision)throw Error("技能目录分页不一致，请重新读取。");
     revision=value.revision;items.push(...value.skills);
     if(value.next_offset===null){
      if(items.length!==value.total)throw Error("技能目录未完整读取，原选择已保留。");
      setResult({key,state:value.state,items,revision,...(value.errors?{error:"部分技能无法读取，请检查引擎设置。"}:{})});return;
     }
     if(!Number.isSafeInteger(value.next_offset)||value.next_offset<=offset)throw Error("技能目录分页没有推进。");
     offset=value.next_offset;
    }
    throw Error("技能目录超过读取范围，原选择已保留。");
   }catch(error){if(isCurrent())setResult(previous=>({key,state:"error",items:previous.key===key?previous.items:[],revision:previous.key===key?previous.revision:undefined,error:(error as Error).message}));}
  })();pending.current={key,promise};void promise.finally(()=>{if(pending.current?.promise===promise)pending.current=undefined;});
 },[key,enabled]);
 const onDemand=useCallback((open:boolean)=>{if(open)refresh();},[refresh]);
 if(!enabled||!read)return;
 const shown=result.key===key?result:{state:"idle" as const,items:[],revision:undefined,error:undefined};
 return {state:shown.state,items:shown.items,revision:shown.revision,error:shown.error,onDemand,retry:refresh};
}
