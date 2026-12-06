import React,{createContext,useEffect,useLayoutEffect,useRef,useState} from "react";
import {matchesShortcut} from "./workbench-shortcuts.ts";
import {createPortal} from "react-dom";
import {Icon,type ContextMenuItem} from "@hetu/workbench-ui";
import {executionViewStorage} from "./execution-view-storage.ts";
import {desktop} from "./bridge.ts";

export type NavigationTab={id:string;title:string;type:"terminal"|"agent-session"|"document"|"resource";dirty?:boolean};
export type PreviewTabNavigation={
  items:NavigationTab[];
  renderTab(id:string,edge?:"left"|"right"):React.ReactNode;
  activeId?:string;
  select(id:string):void|Promise<void>;
  onSession():void|Promise<void>;
  close(ids:string[],beforeClose:(check?:()=>void)=>Promise<boolean>):Promise<boolean>;
  closedAt:number;
  reopen():Promise<string|undefined>;
};
export const ExecutionTabCloseMenu=createContext<((id:string)=>ContextMenuItem[])|undefined>(undefined);
type Options={scope:string;root:React.RefObject<HTMLElement>;items:NavigationTab[];activeId?:string;disabled?:boolean;order?:string;select(id:string):void|Promise<void>;reopen():Promise<string|undefined>;notify(message:string):void};
type Switcher={scope:string;items:NavigationTab[];index:number;held:{ctrl:boolean;meta:boolean;alt:boolean}};
let closedAt=0;
export const tabClosedTime=()=>closedAt=Math.max(Date.now(),closedAt+1);
const blocked=()=>!!document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"], .popover-menu[open], [data-context-menu], .execution-tab-rename');
function usable(root:HTMLElement|null){
  if(!root?.checkVisibility({visibilityProperty:true})||root.closest('[inert],[aria-hidden="true"]'))return false;
  const pane=root.closest<HTMLElement>(".execution-pane");
  return !pane||pane.dataset.active==="true";
}
function recentIds(key:string){
  try{const value=JSON.parse(executionViewStorage.getItem(key)??"[]");return Array.isArray(value)?[...new Set(value.filter((id):id is string=>typeof id==="string"&&id.length<=1000))].slice(0,80):[];}catch{return [];}
}

/** 预选只改变浮层；提交才交给原标签Owner，异步动作不持有后来窗格的输入权。 */
export function useExecutionTabNavigation(options:Options){
  const current=useRef(options);current.current=options;
  const [switcher,setSwitcher]=useState<Switcher>(),chosen=useRef<Switcher>();
  const [,requestFocus]=useState(0);
  const mounted=useRef(true),pending=useRef(false),focus=useRef<{scope:string;id:string}>(),recent=useRef<{key:string;ids:string[]}>(),lastActive=useRef<{scope:string;id?:string}>();
  const update=(value?:Switcher)=>{chosen.current=value;setSwitcher(value);};
  useLayoutEffect(()=>{
    const key="hetu-execution-tab-recent:"+options.scope;
    if(recent.current?.key!==key)recent.current={key,ids:recentIds(key)};
    // 异步目录与会话尚未装载时保留有界历史，显示时再过滤当前可见标签。
    const available=new Set(options.items.map(item=>item.id)),ids=recent.current.ids;
    if(options.activeId&&available.has(options.activeId)&&(lastActive.current?.scope!==options.scope||lastActive.current?.id!==options.activeId)){
      recent.current.ids=[options.activeId,...ids.filter(id=>id!==options.activeId)].slice(0,80);
      executionViewStorage.setItem(key,JSON.stringify(recent.current.ids));
    }
    lastActive.current={scope:options.scope,id:options.activeId};
    if(chosen.current&&(chosen.current.scope!==options.scope||!usable(options.root.current)))update();
    const fixed=focus.current;
    if(!fixed||options.disabled||fixed.scope!==options.scope||options.activeId!==fixed.id||!usable(options.root.current))return;
    const surface=options.root.current?.closest(".execution-pane,.bot-main"),type=options.items.find(item=>item.id===fixed.id)?.type;
    const selectors=type==="document"?".agent-content-document:not([hidden]) .cm-content,.bot-workspace-document:not([hidden]) textarea":type==="resource"?".agent-content-reading":".agent-chat-find input,.codex-terminal-search input,.xterm-helper-textarea,.agent-prompt-editor";
    const target=[...surface?.querySelectorAll<HTMLElement>(selectors)??[]].find(node=>node.checkVisibility({visibilityProperty:true})&&!node.matches(":disabled"));
    if(target){focus.current=undefined;target.focus({preventScroll:true});}
  });
  const reopen=async()=>{
    const fixed=current.current;if(pending.current||fixed.disabled||!usable(fixed.root.current))return;pending.current=true;
    try{const id=await fixed.reopen();if(id&&mounted.current&&current.current.scope===fixed.scope){focus.current={scope:fixed.scope,id};requestFocus(value=>value+1);}}catch(error){if(mounted.current&&current.current.scope===fixed.scope)fixed.notify((error as Error).message);}finally{pending.current=false;}
  };
  useEffect(()=>{
    mounted.current=true;
    let live=true;
    const consume=(event:KeyboardEvent)=>{event.preventDefault();event.stopPropagation();event.stopImmediatePropagation();};
    const activate=async(id:string)=>{
      const fixed=current.current;if(pending.current||fixed.disabled||!usable(fixed.root.current)||!fixed.items.some(item=>item.id===id))return;
      pending.current=true;
      try{await fixed.select(id);if(live&&current.current.scope===fixed.scope){focus.current={scope:fixed.scope,id};requestFocus(value=>value+1);}}
      catch(error){if(live&&current.current.scope===fixed.scope)fixed.notify((error as Error).message);}
      finally{pending.current=false;}
    };
    const down=(event:KeyboardEvent)=>{
      const fixed=current.current;if(event.defaultPrevented||event.isComposing||event.keyCode===229||!usable(fixed.root.current)||blocked())return;
      if(chosen.current&&event.key==="Escape"){consume(event);update();return;}
      if(matchesShortcut("tabs.recent",event)||matchesShortcut("tabs.reverseRecent",event)){
        consume(event);if(event.repeat||pending.current||fixed.disabled||fixed.items.length<2)return;
        const previous=chosen.current?.scope===fixed.scope?chosen.current:undefined;
        const ids=recent.current?.ids??[],ordered=fixed.order==="sequential"?fixed.items:[...ids.flatMap(id=>{const row=fixed.items.find(item=>item.id===id);return row?[row]:[];}),...fixed.items.filter(item=>!ids.includes(item.id))];
        const active=ordered.findIndex(item=>item.id===fixed.activeId);
        if(fixed.order!=="sequential"&&active>0)ordered.unshift(...ordered.splice(active,1));
        const index=ordered.findIndex(item=>item.id===(previous?.items[previous.index]?.id??fixed.activeId)),direction=matchesShortcut("tabs.reverseRecent",event)?-1:1;
        update({scope:fixed.scope,items:ordered,index:(index+(index<0&&direction<0?0:direction)+ordered.length)%ordered.length,held:{ctrl:event.ctrlKey,meta:event.metaKey,alt:event.altKey}});return;
      }
      let command:"reopen"|"all"|"same"|"terminal"|"index"|undefined,direction=1,index=-1;
      if(matchesShortcut("tabs.reopen",event))command="reopen";
      else if(matchesShortcut("tabs.next",event)||matchesShortcut("tabs.previous",event)){command="all";direction=matchesShortcut("tabs.previous",event)?-1:1;}
      else if(matchesShortcut("tabs.nextType",event)||matchesShortcut("tabs.previousType",event)){command="same";direction=matchesShortcut("tabs.previousType",event)?-1:1;}
      else if(matchesShortcut("tabs.nextTerminal",event)||matchesShortcut("tabs.previousTerminal",event)){command="terminal";direction=matchesShortcut("tabs.previousTerminal",event)?-1:1;}
      else if(matchesShortcut("tabs.number",event)){command="index";index=Number(event.code.slice(5))-1;}
      if(!command)return;consume(event);if(event.repeat||pending.current||fixed.disabled)return;
      update();if(command==="reopen"){void reopen();return;}
      const activeType=fixed.items.find(item=>item.id===fixed.activeId)?.type;
      const rows=command==="same"?fixed.items.filter(item=>item.type===activeType):command==="terminal"?fixed.items.filter(item=>["terminal","agent-session"].includes(item.type)):fixed.items;
      const at=rows.findIndex(item=>item.id===fixed.activeId),next=command==="index"?rows[index]:rows[(at<0?(direction<0?rows.length-1:0):(at+direction+rows.length)%rows.length)];
      if(next&&next.id!==fixed.activeId)void activate(next.id);
    };
    const up=(event:KeyboardEvent)=>{
      const value=chosen.current;if(!value)return;
      if(!(value.held.ctrl&&!event.ctrlKey||value.held.meta&&!event.metaKey||value.held.alt&&!event.altKey))return;
      consume(event);update();const fixed=current.current;
      if(value.scope===fixed.scope&&!blocked()&&usable(fixed.root.current)){const selected=value.items[value.index];if(selected)void activate(selected.id);}
    };
    const cancel=()=>update();
    // 原生窗口失焦不依赖Chromium是否仍把WebContents视为聚焦。
    const unWindow=desktop.onWindowChrome?.(value=>{if(value.blurred&&chosen.current)cancel();});
    window.addEventListener("keydown",down,true);window.addEventListener("keyup",up,true);window.addEventListener("blur",cancel);
    return()=>{live=false;mounted.current=false;unWindow?.();window.removeEventListener("keydown",down,true);window.removeEventListener("keyup",up,true);window.removeEventListener("blur",cancel);chosen.current=undefined;};
  },[]);
  const overlay=switcher&&switcher.scope===options.scope?createPortal(<div className="execution-recent-tabs"><div role="listbox" aria-label="切换标签" aria-activedescendant={"recent-tab-"+switcher.index}>
    <header>切换标签</header><div className="execution-recent-list">{switcher.items.map((item,index)=><div key={item.id} id={"recent-tab-"+index} role="option" aria-selected={index===switcher.index}><Icon name={item.type==="terminal"||item.type==="agent-session"?"terminal":"file"} size={14}/><span>{item.title}</span>{item.dirty&&<i aria-label="有未保存修改"/>}</div>)}</div>
  </div></div>,document.body):null;
  return {overlay,reopen};
}
