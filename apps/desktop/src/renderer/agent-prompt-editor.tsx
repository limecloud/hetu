import React,{forwardRef,useImperativeHandle,useLayoutEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {Extension,Node as TiptapNode,type Editor} from "@tiptap/core";
import {EditorContent,NodeViewWrapper,ReactNodeViewRenderer,type NodeViewProps} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {closeHistory} from "@tiptap/pm/history";
import {Slice,type Node as DocumentNode} from "@tiptap/pm/model";
import {Plugin,PluginKey,TextSelection,type Transaction} from "@tiptap/pm/state";
import {Decoration,DecorationSet,type EditorView} from "@tiptap/pm/view";
import {insidePromptPath,mapPromptBlocks,promptBlocks,promptLineStyles,type PromptBlocks} from "./prompt-markdown.ts";
import {classHighlighter,highlightTree} from "@lezer/highlight";
import {scriptParser} from "./code-syntax.ts";
import {contextText,Icon,useContextMenu,type ContextKey,type ContextMenuItem} from "@hetu/workbench-ui";
import {validateSkillRefs,type AgentSkillRef} from "../shared/agent-skills.ts";
import type {AgentPromptInput} from "./agent-prompt-input.ts";
import {promptContent,promptLeafText,promptSkillRefs,promptText,promptTextOffset,promptTextPosition,skillLabel,SKILL_NODE} from "./agent-prompt-document.ts";
import {desktop} from "./bridge.ts";
import {cleanPromptPaste} from "./prompt-paste.ts";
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
const promptStyles=new Map(Object.entries({StrongEmphasis:"strong",Emphasis:"emphasis",Strikethrough:"strike",StrikethroughMark:"marker",InlineCode:"code",CodeText:"code",Link:"link",QuoteMark:"marker",ListMark:"marker",CodeMark:"marker",CodeInfo:"marker",HeaderMark:"marker",EmphasisMark:"marker"}));
type CodeRanges=[number,number,string][];
type PaintedBlock={tree:ReturnType<typeof promptBlocks>[number]["tree"];end:number;count:number;id:symbol;code?:{before:number;after:number;keys:string[]}};
type PromptStyles={styles:DecorationSet;painted:Map<number,PaintedBlock>;lineStyles:boolean};
function editMarker(view:EditorView,from:number,original:string,value:string){
 if(view.isDestroyed||view.composing||!view.editable||!markdownKey.getState(view.state))return;
 const to=from+original.length;
 if(to>view.state.doc.content.size||view.state.doc.textBetween(from,to,"\n","\ufffc")!==original)return;
 view.dispatch(closeHistory(view.state.tr).insertText(value,from,to));
 view.dispatch(closeHistory(view.state.tr));view.focus();
}
const languageNames=new Map(Object.entries({bash:"Bash",c:"C",carousel:"carousel",cpp:"C++",css:"CSS",diff:"Diff",go:"Go",graphql:"GraphQL",html:"HTML",java:"Java",js:"JavaScript",json:"JSON",jsx:"JSX",kotlin:"Kotlin",markdown:"Markdown",mermaid:"Mermaid",powershell:"PowerShell",python:"Python",ruby:"Ruby",rust:"Rust",scss:"SCSS",shell:"Shell",sql:"SQL",swift:"Swift",ts:"TypeScript",tsx:"TSX",xml:"XML",yaml:"YAML"}));
const languageAliases=new Map(Object.entries({javascript:"js",typescript:"ts",py:"python",rb:"ruby",rs:"rust",sh:"shell",zsh:"shell",yml:"yaml",md:"markdown"}));
type LanguageRequest={anchor:HTMLButtonElement;doc:DocumentNode;at:number;language:string;plain:string};
function languagePicker(at:number,language:string,hasParameters:boolean,id:symbol){
 return Decoration.widget(at,(view,getPos)=>{
  const anchor=document.createElement("button");
  anchor.type="button";anchor.className="prompt-md-language";anchor.title="代码语言";
  anchor.setAttribute("aria-label",anchor.title);anchor.setAttribute("aria-haspopup","listbox");
  const plain=hasParameters||language==="text"?"text":"";
  const selected=languageAliases.get(language.toLowerCase())??language.toLowerCase();
  const label=selected===plain?"纯文本":languageNames.get(selected)??language;
  // 标签不进入段落原文或复制内容。
  anchor.dataset.label=label;anchor.setAttribute("aria-description",label);
  anchor.onclick=()=>{
   const pos=getPos();if(pos===undefined||view.composing||!view.editable)return;
   view.dom.dispatchEvent(new CustomEvent<LanguageRequest>("prompt-language",{detail:{anchor,at:pos,doc:view.state.doc,language,plain}}));
  };
  return anchor;
 },{id,key:`language:${language}:${hasParameters}`,side:-1,stopEvent:()=>true});
}
function LanguageMenu({request,close,pick}:{request:LanguageRequest;close():void;pick(value:string):void}){
 const {anchor,language,plain}=request,selected=languageAliases.get(language.toLowerCase())??language.toLowerCase();
 const id=React.useId(),root=useRef<HTMLDivElement>(null);
 const [query,search]=useState(""),[index,highlight]=useState(0);
 const term=query.trim().toLowerCase(),alias=languageAliases.get(term);
 const rows=[[plain,"纯文本"],...languageNames].filter(([key,label])=>key===alias||key.includes(term)||label.toLowerCase().includes(term));
 useLayoutEffect(()=>{
  const menu=root.current!;
  const place=()=>{
   const rect=anchor.getBoundingClientRect();
   if(!anchor.isConnected||!rect.width){close();return;}
   const above=rect.top>innerHeight-rect.bottom;
   menu.style.maxHeight=Math.min(300,(above?rect.top:innerHeight-rect.bottom)-12)+"px";
   menu.style.left=Math.max(8,Math.min(innerWidth-8,rect.right)-menu.offsetWidth)+"px";
   menu.style[above?"bottom":"top"]=(above?innerHeight-rect.top:rect.bottom)+4+"px";
   menu.style[above?"top":"bottom"]="auto";
  };
  const outside=(event:Event)=>{if(!menu.contains(event.target as Node))close();};
  anchor.setAttribute("aria-expanded","true");place();menu.querySelector("input")?.focus({preventScroll:true});
  window.addEventListener("resize",place);document.addEventListener("scroll",place,true);
  document.addEventListener("pointerdown",outside,true);document.addEventListener("focusin",outside,true);
  return ()=>{anchor.removeAttribute("aria-expanded");window.removeEventListener("resize",place);document.removeEventListener("scroll",place,true);document.removeEventListener("pointerdown",outside,true);document.removeEventListener("focusin",outside,true);};
 },[anchor]);
 useLayoutEffect(()=>{root.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest"});},[query,index]);
 return createPortal(<div ref={root} className="agent-composer-menu prompt-language-menu" data-chat-keyboard-owner onKeyDown={event=>{
  event.stopPropagation();if(event.nativeEvent.isComposing||event.keyCode===229)return;
  if(event.key==="Escape"){event.preventDefault();close();anchor.focus({preventScroll:true});}
  if(event.key==="Enter"){event.preventDefault();if(rows[index])pick(rows[index][0]);}
  if(event.key==="ArrowDown"||event.key==="ArrowUp"){event.preventDefault();highlight((index+(event.key==="ArrowDown"?1:-1)+rows.length)%Math.max(1,rows.length));}
 }}>
  <input role="combobox" aria-label="搜索代码语言" placeholder="搜索语言" aria-expanded="true" aria-autocomplete="list" aria-controls={id} aria-activedescendant={rows[index]?id+index:undefined} value={query} onChange={event=>{search(event.target.value);highlight(0);}}/>
  <div role="listbox" id={id} aria-label="代码语言列表">{rows.map(([key,label],i)=><button type="button" role="option" key={key} id={id+i} tabIndex={-1} aria-selected={i===index} aria-current={key===selected} onPointerMove={()=>highlight(i)} onMouseDown={event=>event.preventDefault()} onClick={()=>pick(key)}>{label}{key===selected&&<Icon name="check" size={14}/>}</button>)}</div>
  {!rows.length&&<p role="status">没有匹配的语言</p>}
 </div>,document.body);
}
function promptDecorations(doc:DocumentNode,cache:Map<string,CodeRanges>,blocks:PromptBlocks,previous?:PromptStyles):PromptStyles{
 const used=new Set<string>();
 // 用段落的真实起点区分段间分隔和段内换行。技能只占一个位置。
 let text="";
 const starts:number[]=[];
 doc.forEach((block,_,index)=>{
  if(index)text+="\n";
  const line=block.textBetween(0,block.content.size,"",node=>node.type.name===SKILL_NODE?"\ufffc":"\n");
  starts.push(text.length);
  text+=line;
 });
 function position(at:number){
  let low=0,high=starts.length;
  while(low<high){const mid=(low+high)>>>1;if(starts[mid]<=at)low=mid+1;else high=mid;}
  return at+low;
 }
 const marks:Decoration[]=[];
 const painted=new Map<number,PaintedBlock>();
 const chunks=promptBlocks(text,blocks),lineStyles=promptLineStyles(chunks,doc.childCount,text);
 const reusable=previous?.lineStyles===lineStyles?previous.painted:undefined;
 const retained=new Set<symbol>();
 const mapped=previous?.styles??DecorationSet.empty;
 let budget=4096,count=0;
 for(const {offset,tree} of chunks){
  if(count>=8192)break;
  const start=position(offset),end=position(offset+tree.length),old=reusable?.get(start);
  if(old?.tree===tree&&old.end===end&&(!old.code||old.code.before===budget)){
   if(old.code){budget=old.code.after;for(const key of old.code.keys)used.add(key);}
   painted.set(start,old);retained.add(old.id);count+=old.count;continue;
  }
  const id=Symbol();
  const before=marks.length;
  const initialBudget=budget,keys:string[]=[];
  let fenced=false;
  tree.iterate({enter({name,from,to,node}){
  if(name==="FencedCode"){
   fenced=true;
   const open=node.getChild("CodeMark"),info=node.getChild("CodeInfo");
   const description=info?text.slice(offset+info.from,offset+info.to).trimEnd():"";
   const language=description.match(/^\S+/)?.[0]??"";
   const first=doc.resolve(position(offset+from)).index(0),last=doc.resolve(position(offset+to)).index(0);
   if(last-first>=200)return false;
   const closed=node.getChildren("CodeMark").length===2;
   for(let i=first;lineStyles&&i<=last;i++){
    const line=starts[i]+i;
    const edge=i===first||i===last&&closed;
    const classes=["prompt-md-line",i===first&&"first",i===last&&"last",edge&&"fence"].filter(Boolean).join(" ");
    marks.push(Decoration.node(line,line+doc.child(i).nodeSize,{class:classes},{id,edge}));
   }
   if(lineStyles&&open&&!language.includes("\ufffc"))marks.push(languagePicker(position(offset+(info?.from??open.to)),language,description.length>language.length,id));
  }
  from+=offset;to+=offset;
  if(name==="StrongEmphasis"||name==="Emphasis"||name==="Strikethrough"){
   const open=node.firstChild,close=node.lastChild;
   if(open&&close&&(insidePromptPath(text,from,offset+open.to)||insidePromptPath(text,offset+close.from,to)))return false;
  }
  const heading=/^(?:ATX|Setext)Heading(\d)$/.exec(name);
  const bullet=name==="ListMark"&&to-from===1;
  if(lineStyles&&(heading||bullet||name==="Blockquote"||name==="HorizontalRule")){
   const first=doc.resolve(position(from)).index(0),last=doc.resolve(position(to)).index(0);
   const style=heading?`heading prompt-md-h${Math.min(3,Number(heading[1]))}`:bullet?"item":name==="Blockquote"?"quote":"rule";
   const finish=name.startsWith("Setext")?last-1:last;
   for(let i=first;i<=finish;i++){
    const line=starts[i]+i;
    marks.push(Decoration.node(line,line+doc.child(i).nodeSize,{class:`prompt-md-${style}`},{id,edge:true}));
   }
  }
  if(lineStyles&&(bullet||name==="QuoteMark"||name==="HeaderMark"&&node.parent?.name.startsWith("ATX")||name==="HorizontalRule")){
   const marker=bullet?"bullet":name==="HorizontalRule"?"separator":"prefix";
   if(marker==="prefix")while(to<offset+tree.length&&/[ \t]/.test(text[to]))to++;
   const blank=marker==="prefix"&&(to===offset+tree.length||text[to]==="\n");
   marks.push(Decoration.inline(position(from),position(to),{class:`prompt-md-${marker}${blank?" prompt-md-blank":""}`},{id}));
   return;
  }
  if(name==="TaskMarker"){
   const checked=text[from+1]!==" ";
   marks.push(Decoration.inline(position(from),position(to),{class:`prompt-md-task${checked?" checked":""}`,title:checked?"取消勾选":"勾选"},{id,task:true}));
  }
  const style=promptStyles.get(name);
  const hidden=name==="EmphasisMark"||name==="StrikethroughMark"||name==="CodeMark"&&node.parent?.name==="InlineCode";
  const run=name==="StrongEmphasis"||name==="Emphasis"||name==="InlineCode"||name==="Strikethrough";
  if(style&&from<to)marks.push(Decoration.inline(position(from),position(to),{class:`prompt-md-${style}${hidden?" prompt-md-delimiter":""}`},{id,run}));
  if(name!=="CodeText"||to-from>budget||node.parent?.name!=="FencedCode")return;
  const info=node.parent.getChild("CodeInfo");
  if(!info)return;
  const language=text.slice(offset+info.from,offset+info.to).trim().split(/\s+/,1)[0].toLowerCase();
  const parser=scriptParser(language);
  if(!parser)return;
  budget-=to-from;
  const code=text.slice(from,to),key=language+"\n"+code;
  used.add(key);keys.push(key);
  let ranges=cache.get(key);
  if(!ranges){
   const parsed:CodeRanges=[];
   highlightTree(parser.parse(code),classHighlighter,(start,end,token)=>parsed.push([start,end,token]));
   cache.set(key,parsed);ranges=parsed;
  }
  for(const [start,end,token] of ranges){
   marks.push(Decoration.inline(position(from+start),position(from+end),{class:token},{id}));
  }
 }});
  count+=marks.length-before;
  painted.set(start,{tree,end,count:marks.length-before,id,code:fenced?{before:initialBudget,after:budget,keys}:undefined});
 }
 for(const key of cache.keys())if(!used.has(key))cache.delete(key);
 if(!retained.size)return {styles:DecorationSet.create(doc,marks),painted,lineStyles};
 const stale=mapped.find(undefined,undefined,spec=>!retained.has(spec.id));
 return {styles:mapped.remove(stale).add(doc,marks),painted,lineStyles};
}
const markdownKey=new PluginKey<PromptStyles|null>("promptMarkdown");
const PlainPromptKeys=Extension.create({
 name:"agentPlainPromptKeys",priority:1000,
 addKeyboardShortcuts(){return Object.fromEntries((["Backspace","Delete","ArrowLeft","ArrowRight"] as const).map(key=>[key,()=>pillKey(this.editor.view,key)]));},
 addProseMirrorPlugins(){
 const cache=new Map<string,CodeRanges>();
 const blocks:PromptBlocks=new Map();
 let composing=false;
 return [new Plugin<PromptStyles|null>({
  key:markdownKey,
  state:{init:(_,state)=>promptDecorations(state.doc,cache,blocks),apply:(tr,previous)=>{
   const meta=tr.getMeta(markdownKey);
   if(meta===false){cache.clear();blocks.clear();return null;}
   if(!previous)return meta===true?promptDecorations(tr.doc,cache,blocks):null;
   if(!tr.docChanged&&meta!=="composed")return previous;
   const mapped=tr.docChanged?{...previous,styles:previous.styles.map(tr.mapping,tr.doc),painted:mapPromptBlocks(previous.painted,tr.mapping)}:previous;
   return composing?mapped:promptDecorations(tr.doc,cache,blocks,mapped);
  }},
  props:{decorations(state){
   const styles=this.getState(state)?.styles;if(!styles||composing)return styles;
   const {from,to}=state.selection;
   const touched=styles.find(Math.max(0,from-1),to,s=>s.task||s.run||s.edge).filter(mark=>mark.spec.task||mark.to>=from);
   return styles.add(state.doc,touched.map(mark=>mark.spec.edge?Decoration.node(mark.from,mark.to,{class:"prompt-md-reveal"}):Decoration.inline(mark.from,mark.to,{class:"prompt-md-reveal"})));
  },handleDOMEvents:{
   mousedown(view,event){
    if(composing||view.composing||event.button!==0||!(event.target instanceof Element))return false;
    const box=event.target.closest(".prompt-md-task");
    if(!box||view.hasFocus()&&box.classList.contains("prompt-md-reveal"))return false;
    const pos=view.posAtDOM(box,0),raw=view.state.doc.textBetween(pos,pos+3);
    if(!/^\[[ xX]\]$/.test(raw))return false;
    event.preventDefault();editMarker(view,pos+1,raw[1],raw[1]===" "?"x":" ");return true;
   },
   compositionstart(){composing=true;return false;},
   compositionend(view){
    composing=false;
    requestAnimationFrame(()=>{
     if(!view.isDestroyed&&!composing&&markdownKey.getState(view.state))
      view.dispatch(view.state.tr.setMeta(markdownKey,"composed").setMeta("addToHistory",false));
    });
    return false;
   },
  }},
 }),new Plugin({appendTransaction(transactions,_old,state){
  if(!transactions.some(tr=>tr.docChanged))return null;
  const breaks:number[]=[];state.doc.descendants((node,pos)=>{if(node.type.name==="hardBreak")breaks.push(pos);});if(!breaks.length)return null;
  const tr=state.tr;for(const pos of breaks.toReversed())tr.delete(pos,pos+1).split(pos);return tr;
 }})];},
});

function pastePrompt(view:Editor["view"],text:string,notify:(message:string)=>void){
 const clean=cleanPromptPaste(text,notify);
 if(!clean)return;
 const content=view.state.schema.nodeFromJSON(promptContent(clean.replace(/\r\n?/g,"\n")));
 view.dispatch(closeHistory(view.state.tr).replaceSelection(new Slice(content.content,1,1)).scrollIntoView());view.dispatch(closeHistory(view.state.tr));
}
function selection(editor:Editor){return {from:promptTextOffset(editor.state.doc,editor.state.selection.from),to:promptTextOffset(editor.state.doc,editor.state.selection.to)};}
function select(editor:Editor,from:number,to=from){
 const doc=editor.state.doc;editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc,promptTextPosition(doc,from),promptTextPosition(doc,to,from===to?"before":"after"))));
}
const sameRefs=(a:readonly AgentSkillRef[],b:readonly AgentSkillRef[])=>a.length===b.length&&a.every(skill=>b.some(other=>skill.name===other.name&&skill.path===other.path));
type Props={quickCommandItems?():ContextMenuItem[];scope:string;connectedScope?:string;value:string;skills?:readonly AgentSkillRef[];label:string;placeholder:string;onChange(text:string,skills:AgentSkillRef[]):void;onSelect():void;onFocus():void;onBlur():void;onKeyDown(event:React.KeyboardEvent):void;onCompositionStart():void;onCompositionEnd():void;onError(message:string):void;"aria-autocomplete"?:"list";"aria-controls"?:string;"aria-activedescendant"?:string};

/** 使用 Tiptap 纯文字模型；私有草稿仍只保存原文及确切技能路径。 */
export const AgentPromptEditor=forwardRef<AgentPromptInput,Props & {markdown?:boolean}>(function AgentPromptEditor(props,inputRef){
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
    pastePrompt(view,text,live.current.onError);return true;
   },
   clipboardTextSerializer:slice=>slice.content.textBetween(0,slice.content.size,"\n",promptLeafText),
  },
  onUpdate({editor}){const text=promptText(editor.state.doc);editor.view.dom.dataset.empty=text?"false":"true";live.current.onChange(text,promptSkillRefs(editor.state.doc));},
  onSelectionUpdate(){live.current.onSelect();},
  onFocus(){live.current.onFocus();live.current.onSelect();},
  onBlur(){live.current.onBlur();},
 },props.connectedScope);
 const {editor,mounted}=owned;
 const [language,setLanguage]=useState<LanguageRequest>();
 useLayoutEffect(()=>{
  const dom=editor.view.dom;
  const open=(event:Event)=>setLanguage((event as CustomEvent<LanguageRequest>).detail);
  dom.addEventListener("prompt-language",open);
  return ()=>dom.removeEventListener("prompt-language",open);
 },[editor]);
 useLayoutEffect(()=>{
  if(!language)return;
  const check=()=>{if(editor.state.doc!==language.doc||!editor.view.dom.contains(language.anchor)||props.markdown===false)setLanguage(undefined);};
  check();editor.on("transaction",check);
  return ()=>{editor.off("transaction",check);};
 },[editor,language,props.markdown]);
 useLayoutEffect(()=>{
  if(!mounted()||editor.view.composing)return;
  const enabled=props.markdown!==false;
  if((markdownKey.getState(editor.state)!==null)!==enabled)
   editor.view.dispatch(editor.state.tr.setMeta(markdownKey,enabled).setMeta("addToHistory",false));
 },[editor,props.markdown,composition]);
 const adopted=useRef<{text:string;skills:readonly AgentSkillRef[]}>({text:promptText(editor.state.doc),skills:promptSkillRefs(editor.state.doc)});
 useImperativeHandle(inputRef,()=>({
  get element(){return editor.view.dom;},text:()=>promptText(editor.state.doc),skills:()=>promptSkillRefs(editor.state.doc),selection:()=>selection(editor),
  focus(){if(mounted())editor.view.focus();},select:(from,to)=>{if(mounted())select(editor,from,to);},
  replace(text,skills=[]){
   if(!mounted()||editor.view.composing)return;
   editor.view.dispatch(closeHistory(editor.state.tr));editor.commands.setContent(promptContent(text,skills));select(editor,text.length);editor.view.dispatch(closeHistory(editor.state.tr));
  },
  insertText(text,changes=[]){
   if(!mounted()||editor.view.composing)return false;
   const tr=editor.state.tr;
   // 从后向前只修改编号和缩进，保留技能原子节点与单次撤销。
   for(let i=changes.length-1;i>=0;i--){
    const change=changes[i];
    tr.insertText(change.text,promptTextPosition(editor.state.doc,change.start),promptTextPosition(editor.state.doc,change.end));
   }
   if(text!==null){
    const doc=editor.schema.nodeFromJSON(promptContent(text));
    tr.replaceSelection(new Slice(doc.content,1,1));
   }
   editor.view.dispatch(tr.scrollIntoView());return true;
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
   {id:"paste",label:t("paste"),shortcut:contextShortcut("V"),action:async()=>{const text=await desktop.paste();requireCurrent();pastePrompt(editor.view,text,live.current.onError);}},
   {id:"delete",label:t("delete"),disabled:selection.empty,action:()=>{requireCurrent();editor.commands.deleteSelection();}},
   {id:"clipboard",separator:true},
   {id:"select-all",label:t("select_all"),shortcut:contextShortcut("A"),action:()=>{requireCurrent();editor.commands.selectAll();}},
   ...(commands.length ? [{id:"quick-command-separator",separator:true} as const,
     {id:"quick-commands",label:"快捷命令",icon:"zap",children:commands} as const] : []),
  ],{onDismiss:()=>{if(current())editor.view.focus();},onError:error=>live.current.onError(error.message)});
 }
 return <><AgentPromptView owned={owned}/><EditorContent editor={editor} className="agent-prompt-host" onContextMenu={openMenu} onKeyDownCapture={event=>{
  if(event.target instanceof HTMLButtonElement)return;
  props.onKeyDown(event);if(contextKey(event))openMenu(event);
 }} onCompositionStart={props.onCompositionStart} onCompositionEnd={()=>{props.onCompositionEnd();setComposition(value=>value+1);}}/>
 {language&&props.markdown!==false&&<LanguageMenu request={language} close={()=>setLanguage(undefined)} pick={value=>{
  setLanguage(undefined);
  if(mounted()&&editor.state.doc===language.doc&&editor.view.dom.contains(language.anchor))editMarker(editor.view,language.at,language.language,value);
 }}/>}
 </>;
});
