import React,{useEffect,useRef,useState} from "react";
import {Icon,type IconName} from "@hetu/workbench-ui";
import {botPermissionModes,type AgentPermissionMode} from "../shared/agent-permissions.ts";
import {desktop} from "./bridge.ts";

const labels:Record<AgentPermissionMode,{title:string;detail:string;icon:IconName}>={
  ask:{title:"请求批准",detail:"编辑或执行尚未获准的命令前询问你。",icon:"hand"},
  "accept-edits":{title:"接受编辑",detail:"允许文件编辑和文件命令，其他操作仍询问你。",icon:"file-pen-line"},
  auto:{title:"代我批准",detail:"由引擎审查工具请求，必要时仍询问你。",icon:"shield-check"},
  "full-access":{title:"完全访问",detail:"不再询问即可编辑文件和执行命令。",icon:"shield-alert"},
};
export const botPermissionLabel=(value?:AgentPermissionMode|null)=>value?labels[value].title:"与聊天相同";
export const botPermissionIcon=(value?:AgentPermissionMode|null):IconName=>value?labels[value].icon:"shield-check";

export function BotPermissionSettings({client,value,disabled,busy,onSave,onEditing}:{client:string;value?:AgentPermissionMode|null;disabled?:boolean;busy?:boolean;onSave(patch:Record<string,unknown>):Promise<void>;onEditing?(editing:boolean):void}){
  const [choice,setChoice]=useState(value??null),[saving,setSaving]=useState(false),[error,setError]=useState("");
  const pending=useRef(false),attempted=useRef(false),root=useRef<HTMLDivElement>(null);
  useEffect(()=>{onEditing?.(saving||attempted.current);return()=>onEditing?.(false);},[saving,error,choice,onEditing]);
  useEffect(()=>desktop.onBeforeClose?.(async()=>{if(pending.current)throw Error("Bot权限正在保存，请稍后关闭。");}),[]);
  useEffect(()=>{if(!attempted.current){setChoice(value??null);setError("");}},[client,value]);
  useEffect(()=>{const checked=root.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]');(checked&&!checked.disabled?checked:root.current)?.focus({preventScroll:true});},[]);
  const modes=botPermissionModes(client),options:[AgentPermissionMode|null,...AgentPermissionMode[]]=[null,...modes];
  const choose=async(next:AgentPermissionMode|null)=>{
    if(disabled||busy||pending.current)return;
    setChoice(next);setError("");if(next===(value??null)){attempted.current=false;return;}
    attempted.current=true;
    pending.current=true;setSaving(true);
    try{await onSave({permission_mode:next});attempted.current=false;}catch(error){setError((error as Error).message);}finally{pending.current=false;setSaving(false);}
  };
  return <div ref={root} className="bot-permission-settings" role="radiogroup" aria-label="Bot 权限" tabIndex={-1} aria-busy={saving||busy} onKeyDown={event=>{
    if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229||disabled||saving||busy)return;
    if(!["ArrowDown","ArrowUp","Home","End"].includes(event.key))return;
    event.preventDefault();event.stopPropagation();
    const current=options.indexOf(choice),index=event.key==="Home"?0:event.key==="End"?options.length-1:(current+(event.key==="ArrowDown"?1:-1)+options.length)%options.length;
    root.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();void choose(options[index]);
  }}>
    <section className="bot-inset-group">{options.map(mode=>{
      const item=mode?labels[mode]:undefined,title=botPermissionLabel(mode),detail=mode==="full-access"&&client==="codex"?"不再询问即可编辑任意文件和使用网络。":item?.detail??"沿用新聊天的引擎配置。";
      return <button key={mode??"inherit"} type="button" role="radio" className="bot-setting-row bot-permission-option" aria-checked={choice===mode} aria-disabled={disabled||saving||busy} disabled={disabled} tabIndex={choice===mode?0:-1} onClick={()=>void choose(mode)}>
        <span className="bot-setting-icon" aria-hidden>{item&&<Icon name={item.icon} size={16}/>}</span><span className="bot-permission-copy"><strong>{title}</strong><small>{detail}</small></span><span className="bot-permission-check" aria-hidden>{choice===mode&&<Icon name="checkmark" size={16}/>}</span>
      </button>;
    })}</section>
    <p className="bot-permission-foot">用于新聊天的初始权限，原聊天保留已有权限。</p>
    {!modes.length&&<p className="bot-permission-foot">此引擎沿用原生配置。</p>}
    {choice&&!modes.includes(choice)&&<p className="bot-permission-foot">待核对选择：{botPermissionLabel(choice)}</p>}
    {saving&&<p className="bot-permission-foot" role="status">正在保存权限…</p>}{error&&<p className="bot-permission-error" role="alert">{error}</p>}
  </div>;
}
