import React,{useState} from "react";
import {pastePromptField} from "./prompt-paste.ts";

type Props={client:string;busy:boolean;options:ReadonlyArray<{id:string;label:string}>;answer(input:{option_id:string;feedback?:string}):void};

export function ExternalApprovalActions({client,busy,options,answer}:Props){
  const [reason,setReason]=useState<string>(),[warning,setWarning]=useState("");
  const canExplain=client==="claude-code"&&options.some(option=>option.id==="deny");
  if(canExplain&&reason!==undefined)return <div className="external-elicitation-actions">
    <textarea autoFocus aria-label="拒绝说明" maxLength={16384} disabled={busy} value={reason} rows={3}
      onChange={event=>setReason(event.target.value)} onPaste={event=>pastePromptField(event,setWarning)}/>
    {warning&&<span role="alert">{warning}</span>}
    <button type="button" disabled={busy} onClick={()=>{setWarning("");setReason(undefined);}}>取消</button>
    <button type="button" disabled={busy||!reason.trim()} onClick={()=>answer({option_id:"deny",feedback:reason})}>拒绝并发送说明</button>
  </div>;
  return <div className="external-elicitation-actions">
    {options.map(option=><button type="button" key={option.id} disabled={busy} onClick={()=>answer({option_id:option.id})}>{option.label}</button>)}
    {canExplain&&<button type="button" disabled={busy} onClick={()=>setReason("")}>说明原因并拒绝</button>}
  </div>;
}
