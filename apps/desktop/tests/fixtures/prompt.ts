import {expect as baseExpect,type Locator} from "@playwright/test";

/** 从实际可编辑DOM读取发送原文；技能显示名称不能冒充其原始token。 */
export async function readPrompt(input:Locator):Promise<string>{
 return input.evaluate(element=>{
  if(!element.matches('[contenteditable="true"][role="textbox"]'))throw Error("目标不是GUI输入器。");
  const text=(node:Node):string=>{
   if(node.nodeType===Node.TEXT_NODE)return node.textContent??"";
   if(!(node instanceof Element))return "";
   const token=node.getAttribute("data-agent-skill-token");if(token!==null)return token;
   if(node.matches(".ProseMirror-separator,.ProseMirror-trailingBreak"))return "";
   if(node.tagName==="BR")return "\n";
   return [...node.childNodes].map(text).join("");
  };
  return [...element.children].map(text).join("\n");
 });
}
export const expect=baseExpect.extend({
 async toHavePromptText(input:Locator,expected:string|RegExp){
  let actual="";const matches=()=>typeof expected==="string"?actual===expected:expected.test(actual);
  try{await baseExpect.poll(async()=>{actual=await readPrompt(input);return matches();}).toBe(!this.isNot);}
  catch{return {pass:this.isNot,message:()=>`GUI输入原文${this.isNot?"不应":"应"}匹配 ${String(expected)}，实际 ${JSON.stringify(actual)}`};}
  return {pass:!this.isNot,message:()=>`GUI输入原文${this.isNot?"不应":"应"}匹配 ${String(expected)}，实际 ${JSON.stringify(actual)}`};
 },
});

/** 仅用于定位光标，真实编辑和撤销仍经用户键盘。 */
export async function selectPrompt(input:Locator,from:number,to=from){
 await input.evaluate((element,{from,to})=>{
  const positions:{node:Node;offset:number;length:number;atom?:boolean}[]=[];
  const walk=(node:Node)=>{
   if(node.nodeType===Node.TEXT_NODE){positions.push({node,offset:0,length:node.textContent?.length??0});return;}
   if(!(node instanceof Element)||node.matches(".ProseMirror-separator,.ProseMirror-trailingBreak"))return;
   const token=node.getAttribute("data-agent-skill-token");if(token!==null){positions.push({node,offset:0,length:token.length,atom:true});return;}
   [...node.childNodes].forEach(walk);
  };
  [...element.children].forEach((child,index)=>{if(index)positions.push({node:child,offset:0,length:1});walk(child);});
  const locate=(offset:number,after=false):[Node,number]=>{
   for(const part of positions){
    if(offset<=part.length){
     if(part.atom){const parent=part.node.parentNode!,index=[...parent.childNodes].indexOf(part.node as ChildNode);return [parent,index+(offset===part.length||after?1:0)];}
     if(part.node.nodeType===Node.TEXT_NODE)return [part.node,offset];
     return [part.node,0];
    }
    offset-=part.length;
   }
   const last=element.lastChild??element;return [last,last.childNodes.length];
  };
  const start=locate(from),end=locate(to,to!==from);
  // 只定位选区，使用Tiptap本身的公开命令；直接改DOM选区会被编辑器Owner恢复。
  const editor=(element as HTMLElement&{editor:{view:{posAtDOM(node:Node,offset:number):number};commands:{setTextSelection(range:{from:number;to:number}):void}}}).editor;
  editor.commands.setTextSelection({from:editor.view.posAtDOM(start[0],start[1]),to:editor.view.posAtDOM(end[0],end[1])});
 },{from,to});
}
