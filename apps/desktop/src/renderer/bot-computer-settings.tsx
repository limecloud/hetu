import React,{useEffect,useRef,useState} from "react";
import {Icon,IconButton,type IconName} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import type {BotComputerInfo} from "../shared/bot-computer.ts";
import {engineTitle} from "./agent-launch-picker.tsx";
import "./bot-computer-settings.css";

export function BotComputerSettings({botId,revision,notify}:{botId:string;revision:string;notify(message:string):void}){
 const [value,setValue]=useState<BotComputerInfo>(),[error,setError]=useState(""),[loading,setLoading]=useState(true),epoch=useRef(0);
 const load=async()=>{
  const ticket=++epoch.current;setLoading(true);setError("");
  try{const current=await desktop.settings("bots",{method:"computer",bot_id:botId});if(ticket===epoch.current)setValue(current);}
  catch(error){if(ticket===epoch.current){setValue(undefined);setError((error as Error).message);}}
  finally{if(ticket===epoch.current)setLoading(false);}
 };
 useEffect(()=>{setValue(undefined);void load();return()=>{++epoch.current;};},[botId,revision]);
 const row=(icon:IconName,title:string,detail:string,path?:string)=><div className="bot-setting-row bot-computer-row"><span className="bot-setting-icon" aria-hidden><Icon name={icon} size={16}/></span><span className="bot-computer-copy"><strong title={title}>{title}</strong><span title={detail}>{detail}</span></span>{path&&<IconButton icon="copy" label={"复制"+title} onClick={()=>void desktop.copy(path).then(()=>notify("已复制"+title)).catch(error=>notify(error.message))}/>}</div>;
 return <section className="bot-computer-settings" aria-label="Bot 电脑" aria-busy={loading}>
  {loading?<p className="bot-computer-note" role="status">正在读取电脑资料…</p>:error?<div className="bot-home-error" role="alert"><p>{error}</p><button type="button" onClick={()=>void load()}>重新读取</button></div>:value&&<>
   <section className="bot-inset-group">
    {row("laptop",value.host.name,"此电脑")}
    {row("user-round","本机账户",value.host.account)}
    {row("folder","资料位置",value.home_path,value.home_path)}
    {row("terminal","主聊天工作目录",value.chat.status==="ready"?value.chat.cwd!:value.chat.status==="no-chat"?"还没有主聊天":"原主聊天记录尚未就绪",value.chat.status==="ready"?value.chat.cwd:undefined)}
   </section>
   <p className="bot-computer-note">工具、技能和资料保存在此电脑。{value.chat.provider_id?<>原主聊天使用 {engineTitle(value.chat.provider_id)}，保留原工作目录。</>:null}</p>
  </>}
 </section>;
}
