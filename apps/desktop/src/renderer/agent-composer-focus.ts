import {useEffect,useRef,type KeyboardEvent as ReactKeyboardEvent,type PointerEvent as ReactPointerEvent,type RefObject} from "react";
import type {AgentPromptInput} from "./agent-prompt-input.ts";

const roots=new Set<HTMLElement>();
const pressable='a[href],button,[role="button"],summary';
const owner='input,select,textarea,[contenteditable]:not([contenteditable="false"]),[role="checkbox"],[role="combobox"],[role="listbox"],[role="menu"],[role="menuitem"],[role="option"],[role="radio"],[role="slider"],[role="switch"],[role="tab"],[role="separator"],[role="textbox"],[data-chat-keyboard-owner]';
const overlay='dialog[open],[role="dialog"][aria-modal="true"],[role="alertdialog"],[data-context-menu],.popover-menu[open],.codex-results-panel';
type Key=Pick<KeyboardEvent,"key"|"metaKey"|"ctrlKey"|"altKey"|"shiftKey"|"keyCode"|"defaultPrevented"|"target"|"preventDefault"|"stopPropagation">&{isComposing?:boolean;nativeEvent?:{isComposing?:boolean}};
const element=(target:EventTarget|null)=>target instanceof Element?target:target instanceof Node?target.parentElement:null;
const visible=(root:HTMLElement)=>root.checkVisibility({visibilityProperty:true})&&!root.closest('[inert],[aria-hidden="true"]');

/** 沿Orca的显示边界恢复当前窗格焦点，用户点击、Tab、浮层和其他文字输入优先。 */
export function useExecutionRevealFocus(root:RefObject<HTMLElement>,focus:()=>void,shown:boolean,active:boolean){
 const current=useRef(focus);current.current=focus;
 useEffect(()=>{
  const host=root.current;if(!shown||!active||!host)return;
  let frame=0,attempts=0,cancelled=false;
  const finish=()=>{cancelled=true;cancelAnimationFrame(frame);document.removeEventListener("pointerdown",finish,true);document.removeEventListener("keydown",navigate,true);window.removeEventListener("blur",finish);};
  const navigate=(event:KeyboardEvent)=>{if(["Tab","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","Enter","Escape"].includes(event.key))finish();};
  const claim=()=>{
   if(cancelled)return;
   const target=document.activeElement instanceof HTMLElement?document.activeElement:null;
   const focusedOwner=target?.closest<HTMLElement>(owner+","+pressable);
   if(!visible(host)||document.querySelector(overlay)||host.contains(target)&&!target?.closest("[hidden],[inert]")||focusedOwner&&visible(focusedOwner)&&!focusedOwner.closest("[hidden]")){finish();return;}
   current.current();
   if(++attempts<6)frame=requestAnimationFrame(claim);else finish();
  };
  document.addEventListener("pointerdown",finish,true);document.addEventListener("keydown",navigate,true);window.addEventListener("blur",finish);
  frame=requestAnimationFrame(claim);return finish;
 },[shown,active]);
}
export function useAgentComposerRevealFocus(root:RefObject<HTMLDivElement>,input:RefObject<AgentPromptInput>,shown:boolean,active:boolean){
 useExecutionRevealFocus(root,()=>input.current?.focus({preventScroll:true}),shown,active);
}

/** 只把未被控件持有的文字交给确切聊天，粘贴与撤销归原编辑器。 */
export function useAgentComposerFocus(root:RefObject<HTMLDivElement>,input:RefObject<AgentPromptInput>,blocked:boolean,enabled=true){
 const route=(event:Key)=>{
  const target=element(event.target),editor=input.current,host=root.current;
  if(!enabled||!host||!editor||blocked||!visible(host)||event.defaultPrevented||event.isComposing||event.nativeEvent?.isComposing||event.keyCode===229||target?.closest(owner)||document.querySelector(overlay))return;
  const mac=/Mac/i.test(navigator.platform);
  if(!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey&&["Backspace","Delete"].includes(event.key)){editor.focus({preventScroll:true});return;}
  const paste=mac?event.metaKey&&!event.ctrlKey&&event.key.toLowerCase()==="v":event.ctrlKey&&!event.metaKey&&event.key.toLowerCase()==="v"||event.shiftKey&&!event.metaKey&&!event.ctrlKey&&event.key==="Insert";
  if(paste&&!event.altKey){editor.focus({preventScroll:true});return;}
  if(event.metaKey||event.ctrlKey||event.altKey&&!mac||event.key.length!==1)return;
  if(event.key===" "&&(target?.closest(pressable)||target===document.activeElement&&target?.matches('[data-chat-scroll], [data-chat-code]')))return;
  editor.focus({preventScroll:true});
  if(editor.insertText(event.key)){event.preventDefault();event.stopPropagation();}
 };
 useEffect(()=>{
  const host=root.current;if(!enabled||!host)return;
  roots.add(host);
  const key=(event:KeyboardEvent)=>{
   if(!(event.target instanceof Node)||event.target===host||!event.target.contains(host))return;
   if([...roots].filter(visible).length===1)route(event);
  };
  document.addEventListener("keydown",key);return()=>{roots.delete(host);document.removeEventListener("keydown",key);};
 },[blocked,enabled]);
 return {
  onKeyDownCapture(event:ReactKeyboardEvent){if(event.target instanceof Node&&root.current?.contains(event.target))route(event);},
  onPointerDownCapture(event:ReactPointerEvent){const host=root.current,target=element(event.target);if(enabled&&!blocked&&!event.defaultPrevented&&event.button===0&&host?.contains(target)&&!target?.closest(pressable+","+owner)&&!document.querySelector(overlay))host.focus({preventScroll:true});},
 };
}
