import React,{useEffect,useRef,useState} from "react";
import type {AgentModel,SessionSnapshot} from "../agent-session-contract.ts";
import {desktop} from "./bridge.ts";
import {useSessionView} from "./session-view.tsx";
import {AgentLaunchPicker,engineTitle,type AgentPickerValue} from "./agent-launch-picker.tsx";
import {codexModelOptions} from "../shared/agent-model.ts";

/** 模型控件留在输入底部；选择只调用当前执行端已声明的原生能力。 */
export function AgentModelControl({snapshot,notify}:{snapshot:SessionSnapshot;notify(message:string):void}){
 const agentSession=useSessionView();
 const [models,setModels]=useState<AgentModel[]>([]),[busy,setBusy]=useState(false),changing=useRef(false),external=snapshot.external,reading=useRef(0);
 const owner=useRef("");owner.current=JSON.stringify([snapshot.session_id,snapshot.thread_id,snapshot.generation]);
 const loadedOwner=useRef<string>();
 useEffect(()=>()=>{++reading.current;},[]);
 const ready=snapshot.state==="ready";
 const scope=snapshot.work_ref?{work_ref:snapshot.work_ref}:{scope:"library"};
 const [error,setError]=useState("");
 const supported=!!snapshot.capabilities?.models||!!snapshot.conversation_cleared;
 useEffect(()=>{
  ++reading.current;loadedOwner.current=undefined;setBusy(false);setError("");
  setModels(external?.models.map(model=>({id:model.id,name:model.label,efforts:(model.efforts??[]).map(effort=>effort.id)}))??[]);
 },[owner.current,external?.models,snapshot.conversation_cleared]);
 useEffect(()=>{if(ready&&!external&&supported&&!snapshot.conversation_cleared)void discover();},[owner.current,ready,supported,snapshot.conversation_cleared]);
 const discover=async(force=false)=>{
  if(external||!ready||!supported||!force&&loadedOwner.current===owner.current)return;
  const ticket=++reading.current,key=owner.current;setBusy(true);setError("");
  try{
   const rows=snapshot.conversation_cleared?await agentSession("model_options",{client:snapshot.client}):codexModelOptions((await agentSession("models",{...scope,session_id:snapshot.session_id})).data??[]);
   if(ticket!==reading.current||key!==owner.current)return;
   setModels(rows);
   if(rows.length)loadedOwner.current=key;
   else setError("当前引擎没有返回可用模型。");
  }catch(error){if(ticket===reading.current&&key===owner.current)setError((error as Error).message);}
  finally{if(ticket===reading.current&&key===owner.current)setBusy(false);}
 };
 const change=async(value:AgentPickerValue,serviceTier?:string|null)=>{
  if(changing.current||!value.model||snapshot.state!=="ready")return;changing.current=true;setBusy(true);
  try{
   const fixed={...scope,session_id:snapshot.session_id,generation:snapshot.generation};
   if(external){if(value.model!==external.model)await agentSession("external",{...fixed,external_method:"model",external_input:{model_id:value.model}});if(value.reasoning_effort&&value.reasoning_effort!==external.effort)await agentSession("external",{...fixed,external_method:"effort",external_input:{effort_id:value.reasoning_effort}});}
   else await agentSession("model",{...fixed,model_id:value.model,effort_id:value.reasoning_effort,...(serviceTier!==undefined?{service_tier:serviceTier}:{})});
  }catch(error){notify((error as Error).message);}finally{changing.current=false;setBusy(false);}
 };
 if(!external&&error&&ready)return <button type="button" title={error} disabled={busy} onClick={()=>void discover(true)}>重新读取模型</button>;
 if(!models.length&&!snapshot.model&&!external?.model&&(external||!supported))return null;
 const selection={client:snapshot.client,model:external?.model??snapshot.model,reasoning_effort:external?.effort??snapshot.reasoning_effort};
 return <AgentLaunchPicker existingSession value={selection} onOpen={()=>void discover()} onChange={value=>void change(value)} engines={[{id:snapshot.client,name:engineTitle(snapshot.client),available:true,models:true,chat:true}]} models={models} label="模型" showEngine={false} allowDefault={false} disabled={busy||snapshot.state!=="ready"} speed={!external&&snapshot.client==="codex"?{value:snapshot.service_tier,onChange:tier=>void change(selection,tier)}:undefined}/>;
}
