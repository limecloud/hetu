import React from "react";
import Markdown from "react-markdown";
import {agentMarkdownPlugins} from "./agent-markdown.ts";
import {desktop} from "./bridge.ts";

/** 只呈现原事项内容；链接沿宿主公开打开用例，不执行原文中的HTML或本机路径。 */
export function BotItemMarkdown({text,onError}:{text:string;onError(message:string):void}){
 return <div className="bot-item-markdown"><Markdown remarkPlugins={agentMarkdownPlugins} skipHtml components={{img:({alt})=><span>{alt||"图片"}</span>,a:({href,children})=><a href={href} onClick={event=>{event.preventDefault();try{const url=new URL(href??"");if(!["https:","http:"].includes(url.protocol))throw Error("此链接不能在事项中打开。");void desktop.agentSession("open_link",{url:url.href}).catch(error=>onError(error.message));}catch(error){onError((error as Error).message);}}}>{children}</a>,table:({children})=><div className="bot-item-table"><table>{children}</table></div>}}>{text}</Markdown></div>;
}
