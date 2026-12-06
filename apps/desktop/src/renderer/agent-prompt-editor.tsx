import React,{forwardRef,useImperativeHandle,useLayoutEffect,useRef,useState} from "react";
import {Extension,Node as TiptapNode,type Editor} from "@tiptap/core";
import {EditorContent,NodeViewWrapper,ReactNodeViewRenderer,type NodeViewProps} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {closeHistory} from "@tiptap/pm/history";
import {Slice,type Node as DocumentNode} from "@tiptap/pm/model";
import {Plugin,TextSelection} from "@tiptap/pm/state";
import type {EditorView} from "@tiptap/pm/view";
import {contextText,Icon,useContextMenu,type ContextKey,type ContextMenuItem} from "@hetu/workbench-ui";
import {validateSkillRefs,type AgentSkillRef} from "../shared/agent-skills.ts";
import type {AgentPromptInput} from "./agent-prompt-input.ts";
import {promptContent,promptLeafText,promptSkillRefs,promptText,promptTextOffset,promptTextPosition,skillLabel,SKILL_NODE} from "./agent-prompt-document.ts";
import {desktop} from "./bridge.ts";
import {contextKey,contextShortcut} from "./text-context-menus.tsx";
import {AgentPromptView,useOwnedPromptEditor} from "./agent-prompt-owner.tsx";

function SkillPill({node,selected}:NodeViewProps){
 const token=String(node.attrs.token),label=skillLabel(token);
 return <NodeViewWrapper as="span" className="agent-prompt-skill-wrap" contentEditable={false} data-agent-skill-token={token} data-agent-skill-path={node.attrs.path}>
  <span className="agent-prompt-skill" data-selected={selected} title={String(node.attrs.path)}><span className="agent-prompt-skill-spoken">技能：{label}</span><Icon name="package" size={12}/><span aria-hidden="true">{label}</span></span>
 </NodeViewWrapper>;
}
const Skill=TiptapNode.create({
 name:SKILL_NODE,group:"inline",inline:true,atom:true,selectable:true,
 addAttributes:()=>({token:{default:""},path:{default:""}}),
 addNodeView:()=>ReactNodeViewRenderer(SkillPill),
 renderText:({node})=>String(node.attrs.token),
 // 不注册HTML解析规则，外部HTML不能声明可信技能引用。
 renderHTML:({node})=>["span",{"data-agent-skill-token":node.attrs.token,contenteditable:"false"},skillLabel(String(node.attrs.token))],
});
const isPill=(node:DocumentNode|null|undefined):node is DocumentNode=>!!(node?.isInline&&node.isAtom&&!node.isText&&node.type.spec.selectable);
function pillKey(view:EditorView,key:"Backspace"|"Delete"|"ArrowLeft"|"ArrowRight"):boolean{
 const {state}=view;if(view.composing||!state.selection.empty)return false;
 const arrow=key==="ArrowLeft"||key==="ArrowRight";
 if(arrow&&(/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u.test(state.selection.$from.parent.textContent)||getComputedStyle(view.dom).direction==="rtl"))return false;
 const before=key==="Backspace"||key==="ArrowLeft",pill=before?state.selection.$from.nodeBefore:state.selection.$from.nodeAfter;if(!isPill(pill))return false;
 const at=state.selection.from,from=before?at-pill.nodeSize:at,to=before?at:at+pill.nodeSize;
 view.dispatch(arrow?state.tr.setSelection(TextSelection.create(state.doc,before?from:to)).scrollIntoView():state.tr.delete(from,to).scrollIntoView());return true;
}
const PlainPromptKeys=Extension.create({
 name:"agentPlainPromptKeys",priority:1000,
 addKeyboardShortcuts(){return Object.fromEntries((["Backspace","Delete","ArrowLeft","ArrowRight"] as const).map(key=>[key,()=>pillKey(this.editor.view,key)]));},
 addProseMirrorPlugins(){return [new Plugin({appendTransaction(transactions,_old,state){
  if(!transactions.some(tr=>tr.docChanged))return null;
  const breaks:number[]=[];state.doc.descendants((node,pos)=>{if(node.type.name==="hardBreak")breaks.push(pos);});if(!breaks.length)return null;
  const tr=state.tr;for(const pos of breaks.toReversed())tr.delete(pos,pos+1).split(pos);return tr;
 }})];},
});

function selection(editor:Editor){return {from:promptTextOffset(editor.state.doc,editor.state.selection.from),to:promptTextOffset(editor.state.doc,editor.state.selection.to)};}
function select(editor:Editor,from:number,to=from){
 const doc=editor.state.doc;editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc,promptTextPosition(doc,from),promptTextPosition(doc,to,from===to?"before":"after"))));
}
const sameRefs=(a:readonly AgentSkillRef[],b:readonly AgentSkillRef[])=>a.length===b.length&&a.every(skill=>b.some(other=>skill.name===other.name&&skill.path===other.path));
type Props={quickCommandItems?():ContextMenuItem[];scope:string;connectedScope?:string;value:string;skills?:readonly AgentSkillRef[];label:string;placeholder:string;onChange(text:string,skills:AgentSkillRef[]):void;onSelect():void;onFocus():void;onBlur():void;onKeyDown(event:React.KeyboardEvent):void;onCompositionStart():void;onCompositionEnd():void;onError(message:string):void;"aria-autocomplete"?:"list";"aria-controls"?:string;"aria-activedescendant"?:string};

/** 使用 Tiptap 纯文字模型；私有草稿仍只保存原文及确切技能路径。 */
export const AgentPromptEditor=forwardRef<AgentPromptInput,Props>(function AgentPromptEditor(props,inputRef){
 const live=useRef(props);live.current=props;
 const showMenu=useContextMenu();
 const [initial]=useState(()=>promptContent(props.value,props.skills)),[composition,setComposition]=useState(0);
 const owned=useOwnedPromptEditor(props.scope,{
  extensions:[StarterKit.configure({blockquote:false,bold:false,bulletList:false,code:false,codeBlock:false,dropcursor:false,gapcursor:false,heading:false,horizontalRule:false,italic:false,link:false,listItem:false,orderedList:false,strike:false,underline:false,trailingNode:false}),Skill,PlainPromptKeys],
  content:initial,
  editorProps:{
   attributes:{class:"agent-prompt-editor",role:"textbox","aria-multiline":"true","aria-label":props.label,"data-placeholder":props.placeholder,"data-empty":props.value?"false":"true",spellcheck:"true"},
   // 交给输入法原生处理，不能继续落到ProseMirror的Enter或标签键位。
   handleDOMEvents:{keydown:(view,event)=>view.composing||event.isComposing||event.keyCode===229},
   handlePaste(view,event){
    if(event.defaultPrevented)return true;
    const text=event.clipboardData?.getData("text/plain");if(text===undefined)return false;
    const content=view.state.schema.nodeFromJSON(promptContent(text.replace(/\r\n?/g,"\n")));
    view.dispatch(closeHistory(view.state.tr).replaceSelection(new Slice(content.content,1,1)).scrollIntoView());view.dispatch(closeHistory(view.state.tr));return true;
   },
   clipboardTextSerializer:slice=>slice.content.textBetween(0,slice.content.size,"\n",promptLeafText),
  },
  onUpdate({editor}){editor.view.dom.dataset.empty=promptText(editor.state.doc)?"false":"true";live.current.onChange(promptText(editor.state.doc),promptSkillRefs(editor.state.doc));},
  onSelectionUpdate(){live.current.onSelect();},
  onFocus(){live.current.onFocus();live.current.onSelect();},
  onBlur(){live.current.onBlur();},
 },props.connectedScope);
 const {editor,mounted}=owned;
 const adopted=useRef<{text:string;skills:readonly AgentSkillRef[]}>({text:promptText(editor.state.doc),skills:promptSkillRefs(editor.state.doc)});
 useImperativeHandle(inputRef,()=>({
  get element(){return editor.view.dom;},text:()=>promptText(editor.state.doc),skills:()=>promptSkillRefs(editor.state.doc),selection:()=>selection(editor),
  focus(){if(mounted())editor.view.focus();},select:(from,to)=>{if(mounted())select(editor,from,to);},
  replace(text,skills=[]){
   if(!mounted()||editor.view.composing)return;
   editor.view.dispatch(closeHistory(editor.state.tr));editor.commands.setContent(promptContent(text,skills));select(editor,text.length);editor.view.dispatch(closeHistory(editor.state.tr));
  },
  insertText(text){
   if(!mounted()||editor.view.composing)return false;
   const doc=editor.schema.nodeFromJSON(promptContent(text));editor.view.dispatch(editor.state.tr.replaceSelection(new Slice(doc.content,1,1)).scrollIntoView());return true;
  },
  insertSkill(skill,from,to){
   if(!mounted()||editor.view.composing)return false;
   const refs=promptSkillRefs(editor.state.doc),same=refs.find(other=>other.name===skill.name);
   if(same&&same.path!==skill.path)throw Error("同名技能已引用其他文件，请先移除原标签。");
   validateSkillRefs(same?refs:[...refs,{name:skill.name,path:skill.path}]);
   editor.view.dispatch(closeHistory(editor.state.tr));
   const doc=editor.state.doc;editor.chain().insertContentAt({from:promptTextPosition(doc,from),to:promptTextPosition(doc,to,"after")},[{type:SKILL_NODE,attrs:{token:"$"+skill.name,path:skill.path}},{type:"text",text:" "}]).run();
   editor.view.dispatch(closeHistory(editor.state.tr));return true;
  },
  atVisualEdge(edge){
   if(!mounted())return false;
   const {doc,selection}=editor.state;if(!selection.empty)return false;
   const before=promptText(doc,0,selection.from),after=promptText(doc,selection.from);if(!before&&!after)return true;
   return !(edge==="start"?before:after).includes("\n")&&editor.view.endOfTextblock(edge==="start"?"up":"down");
  },
 }),[editor]);
 useLayoutEffect(()=>{if(mounted()){editor.view.dom.scrollTop=owned.entry.scroll.top;editor.view.dom.scrollLeft=owned.entry.scroll.left;}},[editor]);
 useLayoutEffect(()=>{
  if(!mounted())return;
  editor.setOptions({editorProps:{...editor.options.editorProps,attributes:{...editor.options.editorProps.attributes,"aria-label":props.label,"aria-autocomplete":props["aria-autocomplete"]??"none","aria-controls":props["aria-controls"]??"","aria-activedescendant":props["aria-activedescendant"]??"","data-placeholder":props.placeholder}}});
 },[editor,props.label,props.placeholder,props["aria-controls"],props["aria-activedescendant"]]);
 useLayoutEffect(()=>{
  if(!mounted()||editor.view.composing)return;
  const refs=props.skills??[];
  // NodeView可同步刷新React；相同草稿的重复投影不能回写正在进行的编辑事务。
  if(adopted.current.text===props.value&&sameRefs(adopted.current.skills,refs))return;
  adopted.current={text:props.value,skills:refs};
  if(promptText(editor.state.doc)===props.value&&sameRefs(promptSkillRefs(editor.state.doc),refs))return;
  const range=selection(editor),content=editor.schema.nodeFromJSON(promptContent(props.value,refs)),tr=editor.state.tr.replaceWith(0,editor.state.doc.content.size,content.content).setMeta("addToHistory",false).setMeta("preventUpdate",true);
  tr.setSelection(TextSelection.create(tr.doc,promptTextPosition(tr.doc,range.from),promptTextPosition(tr.doc,range.to,"after")));editor.view.dispatch(tr);editor.view.dom.dataset.empty=props.value?"false":"true";
 },[editor,props.value,props.skills,composition]);
 function openMenu(event:React.MouseEvent|React.KeyboardEvent){
  if(!editor||event.defaultPrevented||editor.view.composing)return;
  const {doc,selection}=editor.state,text=promptText(doc,selection.from,selection.to),t=(key:string)=>contextText("context."+key as ContextKey);
  const current=()=>mounted()&&!editor.view.composing&&editor.state.doc.eq(doc)&&editor.state.selection.eq(selection);
  const requireCurrent=()=>{if(!current())throw Error("输入已变化，请重新打开菜单。");editor.view.focus();};
  const commands=live.current.quickCommandItems?.()??[];
  showMenu(event,t("input"),[
   {id:"undo",label:t("undo"),shortcut:contextShortcut("Z"),disabled:!editor.can().undo(),action:()=>{requireCurrent();editor.commands.undo();}},
   {id:"redo",label:t("redo"),shortcut:contextShortcut("Z",true),disabled:!editor.can().redo(),action:()=>{requireCurrent();editor.commands.redo();}},
   {id:"history",separator:true},
   {id:"cut",label:t("cut"),shortcut:contextShortcut("X"),disabled:!text,action:async()=>{await desktop.copy(text);requireCurrent();editor.commands.deleteSelection();}},
   {id:"copy",label:t("copy"),shortcut:contextShortcut("C"),disabled:!text,action:()=>desktop.copy(text)},
   {id:"paste",label:t("paste"),shortcut:contextShortcut("V"),action:async()=>{const text=await desktop.paste();requireCurrent();const content=editor.schema.nodeFromJSON(promptContent(text.replace(/\r\n?/g,"\n")));editor.view.dispatch(closeHistory(editor.state.tr).replaceSelection(new Slice(content.content,1,1)));editor.view.dispatch(closeHistory(editor.state.tr));}},
   {id:"delete",label:t("delete"),disabled:selection.empty,action:()=>{requireCurrent();editor.commands.deleteSelection();}},
   {id:"clipboard",separator:true},
   {id:"select-all",label:t("select_all"),shortcut:contextShortcut("A"),action:()=>{requireCurrent();editor.commands.selectAll();}},
   ...(commands.length ? [{id:"quick-command-separator",separator:true} as const,
     {id:"quick-commands",label:"快捷命令",icon:"zap",children:commands} as const] : []),
  ],{onDismiss:()=>{if(current())editor.view.focus();},onError:error=>live.current.onError(error.message)});
 }
 return <><AgentPromptView owned={owned}/><EditorContent editor={editor} className="agent-prompt-host" onContextMenu={openMenu} onKeyDownCapture={event=>{props.onKeyDown(event);if(contextKey(event))openMenu(event);}} onCompositionStart={props.onCompositionStart} onCompositionEnd={()=>{props.onCompositionEnd();setComposition(value=>value+1);}}/></>;
});
