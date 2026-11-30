import React from "react";
import {Icon} from "@hetu/workbench-ui";

export type AgentChatPersona={name:string;subtitle:string;icon?:React.ReactNode};

/** 空状态只介绍当前会话，不创建任务或启动引擎。 */
export function AgentChatEmpty({name,subtitle,icon}:AgentChatPersona){
 return <div className="agent-chat-empty"><div className="agent-chat-empty-content">
  <div className="agent-chat-empty-icon" aria-hidden>{icon??<Icon name="comment" size={24}/>}</div>
  <p className="agent-chat-empty-title">开始与 {name} 聊天</p>
  <p className="agent-chat-empty-subtitle">{subtitle}</p>
 </div></div>;
}
