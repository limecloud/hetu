import React,{createContext,useContext,useEffect,useLayoutEffect,useRef,useState} from "react";
import {Editor,type EditorOptions} from "@tiptap/core";

type Options=Partial<EditorOptions>;
type Entry={editor:Editor;disposed:boolean;view?:{token:symbol;options:React.MutableRefObject<Options>};scroll:{top:number;left:number}};
const IDLE_LIMIT=50;

/** 窗口保留编辑状态，工作面只持有一个显示层；不改变Core草稿或输入授权。 */
class PromptEditors{
 private entries=new Map<string,Entry>();
 private generation=0;
 retain(){
  const generation=++this.generation;
  return()=>queueMicrotask(()=>{if(generation!==this.generation)return;for(const entry of this.entries.values())entry.editor.destroy();this.entries.clear();});
 }
 get(scope:string,options:Options,connectedScope?:string):Entry{
  // 首次连接确认原生线程后，沿正式线程键保留原编辑器。
  const key=connectedScope??scope;
  const source=this.entries.has(key)?key:scope;
  const existing=this.entries.get(source);
  if(existing&&!existing.disposed){
   this.entries.delete(source);
   this.entries.set(key,existing);
   return existing;
  }
  const entry:Entry={disposed:false,scroll:{top:0,left:0},editor:new Editor({...options,element:null,
   onUpdate:event=>entry.view?.options.current.onUpdate?.(event),
   onSelectionUpdate:event=>entry.view?.options.current.onSelectionUpdate?.(event),
   onFocus:event=>entry.view?.options.current.onFocus?.(event),
   onBlur:event=>entry.view?.options.current.onBlur?.(event),
  })};
  // Tiptap的isDestroyed也表示已unmount，只有destroy事件才永久释放实例。
  entry.editor.on("destroy",()=>{entry.disposed=true;});this.entries.set(key,entry);return entry;
 }
 mount(entry:Entry,token:symbol,options:React.MutableRefObject<Options>){
  if(entry.disposed||entry.view||!entry.editor.isDestroyed)throw Error("同一会话的输入器已有显示层。");
  entry.view={token,options};entry.editor.setOptions({editorProps:options.current.editorProps});entry.editor.mount(document.createElement("div"));
  this.trim();
  return()=>{
   if(entry.view?.token!==token)return;
   const dom=entry.editor.view.dom;entry.scroll={top:dom.scrollTop,left:dom.scrollLeft};entry.view=undefined;
   // 切换时保留共享样式及完整EditorState，只释放DOM与监听。
   Reflect.set(entry.editor,"css",null);entry.editor.unmount();this.trim();
  };
 }
 private trim(){
  let idle=[...this.entries.values()].filter(entry=>!entry.view).length;
  for(const [scope,entry] of this.entries){if(idle<=IDLE_LIMIT)break;if(entry.view)continue;entry.editor.destroy();this.entries.delete(scope);idle--;}
 }
}
const Owner=createContext<PromptEditors|null>(null);
export function AgentPromptOwner({children}:{children:React.ReactNode}){
 const [owner]=useState(()=>new PromptEditors());useEffect(()=>owner.retain(),[owner]);
 return <Owner.Provider value={owner}>{children}</Owner.Provider>;
}
export function useOwnedPromptEditor(scope:string,options:Options,connectedScope?:string){
 const owner=useContext(Owner);if(!owner)throw Error("Agent输入器需要独立桌面窗口Owner。");
 const token=useRef(Symbol("prompt-view")).current,live=useRef(options);live.current=options;
 const entry=owner.get(scope,options,connectedScope);
 return {owner,entry,token,options:live,editor:entry.editor,mounted:()=>entry.view?.token===token&&!entry.disposed&&!entry.editor.isDestroyed};
}
/** 必须位于EditorContent之前，其layout effect先建立可供采用的显示层。 */
export function AgentPromptView({owned}:{owned:ReturnType<typeof useOwnedPromptEditor>}){
 const {owner,entry,token,options}=owned;useLayoutEffect(()=>owner.mount(entry,token,options),[owner,entry,token,options]);return null;
}
