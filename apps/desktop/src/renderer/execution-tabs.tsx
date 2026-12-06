import {shortcutLabel} from "./workbench-shortcuts.ts";
import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {Icon, IconButton,useContextMenu,type ContextMenuItem} from "@hetu/workbench-ui";
import type {ExecutionSessionItem} from "./execution-navigation.tsx";
import {executionViewStorage as viewStorage} from "./execution-view-storage.ts";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";
import {ExecutionTabCloseMenu,useExecutionTabNavigation,tabClosedTime,type PreviewTabNavigation} from "./execution-tab-navigation.tsx";

/** 标签关闭只改变视图，保存草稿后才切换；原执行端由既有宿主保留。 */
function savedTabs(key: string): string[] {
  try {const saved = JSON.parse(viewStorage.getItem("hetu-execution-tabs:" + key) ?? "[]"); return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string").slice(-40) : [];} catch {return [];}
}
export const executionTabColors:{id:string;label:string;color?:string}[]=[{id:"none",label:"无"},...[["blue","蓝色"],["purple","紫色"],["pink","粉色"],["red","红色"],["orange","橙色"],["yellow","黄色"],["green","绿色"],["teal","青色"],["gray","灰色"]].map(([id,label])=>({id,label,color:`var(--agent-tab-${id})`}))];
export type ExecutionTabStyle={pinned?:boolean;color?:string};
export type ExecutionTabMenu={leading?:ContextMenuItem[];trailing?:ContextMenuItem[]};
type ClosedTab={id:string;index:number;at:number};
type TabInsertion={id:string;side:"left"|"right"};
function savedMixedOrder(key:string):string[]{
  try {
    const saved:unknown=JSON.parse(viewStorage.getItem(key)??"[]");
    return Array.isArray(saved)?[...new Set(saved.filter((id):id is string=>typeof id==="string"&&id.length>0&&id.length<=1000))].slice(0,160):[];
  } catch {return [];}
}
function savedClosedTabs(key:string):ClosedTab[]{
  try{const rows=JSON.parse(viewStorage.getItem("hetu-execution-closed:"+key)??"[]");return Array.isArray(rows)?rows.filter(row=>row&&typeof row.id==="string"&&row.id.length<=256&&Number.isInteger(row.index)&&row.index>=0&&Number.isSafeInteger(row.at)&&row.at>0).slice(0,30):[];}catch{return [];}
}
function savedStyles(key:string):Record<string,ExecutionTabStyle>{
  try{const value=JSON.parse(viewStorage.getItem(key)??"{}");if(!value||typeof value!=="object"||Array.isArray(value))return {};return Object.fromEntries(Object.entries(value).slice(-1000).flatMap(([id,style]:[string,any])=>typeof style==="object"&&style&&id.length<=256?[[id,{...(style.pinned===true?{pinned:true}:{}),...(executionTabColors.some(option=>option.id===style.color&&option.id!=="none")?{color:style.color}:{})}]]:[]));}catch{return {};}
}
export const executionTabMime="application/x-hetu-session-tab";
export type ExecutionTabDrag={scope:string;owner:string}&({view:string;session_id:string}|{preview_id:string});
export function readExecutionTabDrag(value:string):ExecutionTabDrag|undefined {
  try {
    const row=JSON.parse(value);
    const valid=(field: unknown):field is string=>typeof field==="string"&&field.length>0&&field.length<=1000;
    if(!valid(row?.scope)||!valid(row.owner))return;
    const {scope,owner}=row;
    if(valid(row.preview_id))return {scope,owner,preview_id:row.preview_id};
    if(valid(row.view)&&valid(row.session_id))return {scope,owner,view:row.view,session_id:row.session_id};
  }catch{return;}
}

export function useExecutionTabs(key: string, activeId: string | undefined, flush: () => Promise<void>, select: (id: string,connect?:boolean,reveal?:boolean) => Promise<void>,available:(id:string)=>boolean=()=>true,metadataScope=key,onLastClosed?:()=>Promise<void>,lockedIds:readonly string[]=[],beforeClose?: (ids: string[])=>void|Promise<void>) {
  const [state, setState] = useState(() => ({key, ids: savedTabs(key), closed: viewStorage.getItem("hetu-execution-tabs-closed:"+key)==="true",recentClosed:savedClosedTabs(key)}));
  const metadataKey="hetu-execution-tab-style:"+metadataScope,[styles,setStyles]=useState(()=>savedStyles(metadataKey));
  useEffect(()=>{setStyles(savedStyles(metadataKey));return viewStorage.subscribe(metadataKey,()=>setStyles(savedStyles(metadataKey)));},[metadataKey]);
  if(state.key !== key) setState({key, ids: savedTabs(key), closed: viewStorage.getItem("hetu-execution-tabs-closed:"+key)==="true",recentClosed:savedClosedTabs(key)});
  const current = useRef(state), currentKey = useRef(key), previous = useRef<{key: string; id?: string}>();
  const selected=useRef(activeId);selected.current=activeId;
  current.current = state; currentKey.current = key;
  useEffect(() => {
    if(activeId && (previous.current?.key !== key || previous.current?.id !== activeId)) {
      const restoring=previous.current?.key!==key||!previous.current.id;
      setState(value => value.key !== key || restoring&&value.closed ? value : {...value, ids: value.ids.includes(activeId) ? value.ids : [...value.ids.slice(-39), activeId], closed: false});
    }
    previous.current = {key, id: activeId};
  }, [key, activeId]);
  useEffect(() => {viewStorage.setItem("hetu-execution-tabs:" + state.key, JSON.stringify(state.ids));}, [state.key, state.ids]);
  useEffect(() => {viewStorage.setItem("hetu-execution-tabs-closed:"+state.key,String(state.closed));},[state.key,state.closed]);
  useEffect(()=>{viewStorage.setItem("hetu-execution-closed:"+state.key,JSON.stringify(state.recentClosed));},[state.key,state.recentClosed]);
  const check = () => {if(currentKey.current !== key) throw Error("会话所属作品或Bot已切换，请从当前侧栏重新打开。");};
  const reveal = (id:string) => {check();setState(value => value.key !== key ? value : {...value, ids: value.ids.includes(id) ? value.ids : [...value.ids.slice(-39), id], closed: false});};
  const open = async (id: string,connect?:boolean) => {check(); await select(id,connect); reveal(id);};
  const closeMany = async (closing: string[],force=false,background=false,checkContent?:()=>void) => {
    check();const initialStyles=savedStyles(metadataKey),requested=closing.filter(id=>force||!lockedIds.includes(id)&&!initialStyles[id]?.pinned);if(!requested.length)return;
    await beforeClose?.(requested);
    await flush(); check(); checkContent?.();
    const currentStyles=savedStyles(metadataKey),removing=new Set(requested.filter(id=>force||!lockedIds.includes(id)&&!currentStyles[id]?.pinned)),ordered=[...current.current.ids.filter(id=>lockedIds.includes(id)),...current.current.ids.filter(id=>!lockedIds.includes(id)&&currentStyles[id]?.pinned),...current.current.ids.filter(id=>!lockedIds.includes(id)&&!currentStyles[id]?.pinned)];
    const active=selected.current,index=active?ordered.indexOf(active):0,remaining=ordered.filter(item=>!removing.has(item)&&available(item)),closesActive=!!active&&removing.has(active);
    if(closesActive&&remaining.length)await select(remaining[Math.min(Math.max(0,index),remaining.length-1)],!background,!background);
    if(closesActive&&!remaining.length)await onLastClosed?.();
    const retired=force?[]:ordered.flatMap((id,index)=>removing.has(id)?[{id,index,at:tabClosedTime()}]:[]);
    check();checkContent?.();setState(value=>{
      if(value.key!==key)return value;
      const ids=value.ids.filter(id=>!removing.has(id)&&available(id));
      return {...value,ids,closed:closesActive?!ids.length:value.closed,recentClosed:retired.length?[...retired.reverse(),...value.recentClosed.filter(row=>!removing.has(row.id))].slice(0,30):value.recentClosed};
    });
  };
  const style=(id:string,patch:ExecutionTabStyle)=>{check();if(lockedIds.includes(id)&&patch.pinned===false)return;const saved=savedStyles(metadataKey);saved[id]={...saved[id],...patch};if(!saved[id].color)delete saved[id].color;if(!saved[id].pinned)delete saved[id].pinned;viewStorage.setItem(metadataKey,JSON.stringify(saved));};
  const detach=async(id:string)=>{
    const saved={...current.current,ids:[...current.current.ids]},selected=activeId;
    await closeMany([id],true);
    return async()=>{check();if(selected)await select(selected,false);check();setState(saved);};
  };
  const latestClosed=state.recentClosed.find(row=>!state.ids.includes(row.id)&&available(row.id));
  const reopen=async()=>{
    check();const latest=current.current.recentClosed.find(row=>!current.current.ids.includes(row.id)&&available(row.id));if(!latest)return;
    await flush();check();await select(latest.id);check();
    setState(value=>{if(value.key!==key)return value;const ids=value.ids.filter(id=>id!==latest.id);ids.splice(Math.min(latest.index,ids.length),0,latest.id);return {...value,ids,closed:false,recentClosed:value.recentClosed.filter(row=>row!==latest)};});
    return latest.id;
  };
  const effectiveStyles={...styles};for(const id of lockedIds)effectiveStyles[id]={...styles[id],pinned:true};
  const include=(id:string)=>{check();setState(value=>value.key!==key||value.ids.includes(id)?value:{...value,ids:[...value.ids,id]});};
  const forget=(id:string)=>{check();setState(value=>value.key!==key?value:{...value,ids:value.ids.filter(item=>item!==id),recentClosed:value.recentClosed.filter(item=>item.id!==id)});};
  return {key,ids:state.key===key?[...state.ids.filter(id=>lockedIds.includes(id)),...state.ids.filter(id=>!lockedIds.includes(id)&&styles[id]?.pinned),...state.ids.filter(id=>!lockedIds.includes(id)&&!styles[id]?.pinned)]:[],styles:effectiveStyles,lockedIds,closed:state.key===key&&state.closed,closedId:latestClosed?.id,closedAt:latestClosed?.at??0,reopen,open,reveal,include,forget,detach,close:(id:string)=>closeMany([id]),closeMany,pin:(id:string,pinned:boolean)=>style(id,{pinned}),color:(id:string,color:string)=>style(id,{color:color==="none"?undefined:color})};
}

export function ExecutionTabs({items, activeId, disabled,newDisabled, onSelect, onClose, onClosePane, onNew, children, identity, label = "会话标签",newLabel="新建会话",newControl,panelId,view,menuItems,owner,dragScope,onDrop,notify=()=>{},renaming,onRename,preview,tabOrder}: {
  items: ExecutionSessionItem[]; activeId?: string; disabled?: boolean;newDisabled?:boolean;
  onSelect(id: string): void|Promise<void>; onClose(id: string): void; onNew(): void; children?: React.ReactNode; identity?:React.ReactNode; label?: string;newLabel?:string;newControl?:React.ReactNode;panelId?:string;preview?:PreviewTabNavigation;tabOrder?:string;
  view?:ReturnType<typeof useExecutionTabs>;menuItems?(item:ExecutionSessionItem):ExecutionTabMenu;owner?:string;dragScope?:string;onDrop?(value:ExecutionTabDrag):Promise<boolean|void>;notify?(message:string):void;onRename?(item:ExecutionSessionItem):void;
  onClosePane?(): void;
  renaming?:{id:string;text:string;busy:boolean;error?:string;onChange(text:string):void;onSave(blur?:boolean):void;onCancel():void};
}) {
  const host = useRef<HTMLDivElement>(null),context=useContextMenu(),focusAfterClose=useRef(false),[closeRevision,setCloseRevision]=useState(0),[insertion,setInsertion]=useState<TabInsertion>();
  const orderKey="hetu-execution-mixed-order:"+view?.key;
  const [mixedOrder,setMixedOrder]=useState(()=>view?savedMixedOrder(orderKey):[]);
  useLayoutEffect(()=>{
    if(!view)return;
    const read=()=>setMixedOrder(savedMixedOrder(orderKey));
    read();
    return viewStorage.subscribe(orderKey,read);
  },[orderKey]);
  useEffect(()=>{
    const reset=()=>setInsertion(undefined);
    window.addEventListener("dragend",reset,true);
    return()=>window.removeEventListener("dragend",reset,true);
  },[]);
  const rows=[
    ...items.map(item=>({id:item.session_id,title:item.title,type:item.surface==="tui"?"terminal" as const:"agent-session" as const,session:true as const,pinned:!!view?.styles[item.session_id]?.pinned,item})),
    ...(preview?.items??[]).map(item=>({...item,session:false as const,pinned:false})),
  ];
  const fixed=rows.filter(row=>row.session&&view?.lockedIds.includes(row.id));
  const fixedIds=new Set(fixed.map(tab=>tab.id));
  const positions=new Map(mixedOrder.map((id,index)=>[id,index]));
  const ordered=[...fixed,...rows.filter(row=>!fixedIds.has(row.id)).sort((a,b)=>{
    const offset=Number(b.pinned)-Number(a.pinned);
    return offset||(positions.get(a.id)??positions.size)-(positions.get(b.id)??positions.size);
  })];
  const visibleOrder=ordered.map(tab=>tab.id);
  const closeInProgress=useRef(false);
  const [confirmation,setConfirmation]=useState<{title:string;key?:string;run():Promise<void>}>();
  const confirmDialog=useRef<HTMLDialogElement>(null);
  const closeOwner=useRef({key:view?.key,disabled,view,ordered,preview});
  closeOwner.current={key:view?.key,disabled,view,ordered,preview};
  const activeConfirmation=confirmation?.key===view?.key?confirmation:undefined;
  useLayoutEffect(()=>{
    if(confirmation&&!activeConfirmation)setConfirmation(undefined);
    const dialog=confirmDialog.current;
    if(activeConfirmation&&dialog&&!dialog.open)dialog.showModal();
  },[activeConfirmation,confirmation]);
  const reopen=async()=>{if((preview?.closedAt??0)>(view?.closedAt??0))return preview?.reopen();const id=await view?.reopen();if(id)await preview?.onSession();return id;};
  const navigation=useExecutionTabNavigation({scope:view?.key??label,root:host,items:ordered,activeId:preview?.activeId??activeId,disabled,order:tabOrder,select:async id=>{if(preview?.items.some(item=>item.id===id))await preview.select(id);else await onSelect(id);},reopen,notify});
  const renameInput=useRef<HTMLInputElement>(null),renameComposing=useRef(false);
  useLayoutEffect(()=>{if(!renaming)return;const frame=requestAnimationFrame(()=>{renameInput.current?.focus();renameInput.current?.select();});return()=>cancelAnimationFrame(frame);},[renaming?.id]);
  const restoreFocus=()=>{focusAfterClose.current=true;setCloseRevision(value=>value+1);};
  const close=(ids:string[])=>{if(view)void view.closeMany(ids).then(restoreFocus,error=>notify(error.message));else{ids.forEach(onClose);restoreFocus();}};
  const bulkMenu=(id:string):ContextMenuItem[]=>{
    function selected(scope:"others"|"left"|"right"|"previews"){
      const owner=closeOwner.current;
      const tabs=owner.ordered;
      if(scope==="previews")return tabs.filter(tab=>!tab.session);
      const index=tabs.findIndex(tab=>tab.id===id);
      if(index<0)return [];
      const range=scope==="others"?tabs.filter(tab=>tab.id!==id):
        scope==="left"?tabs.slice(0,index):tabs.slice(index+1);
      return range.filter(tab=>!tab.pinned);
    }
    const command=(scope:Parameters<typeof selected>[0],label:string):ContextMenuItem=>{
      return {id:scope,label,disabled:disabled||!selected(scope).length,action:()=>{
        const element=host.current;
        const valid=()=>!!element?.isConnected&&element===host.current&&closeOwner.current.key===view?.key
          &&element.checkVisibility({visibilityProperty:true})&&!element.closest("[inert]");
        if(closeInProgress.current||closeOwner.current.disabled||!valid())return;
        const requested=new Set(selected(scope).map(tab=>tab.id));
        if(!requested.size)return;
        setConfirmation({title:label+"？",key:view?.key,run:async()=>{
          if(closeInProgress.current||closeOwner.current.disabled||!valid())return;
          const current=selected(scope).filter(tab=>requested.has(tab.id));
          if(!current.length)return;
          const sessions=current.filter(tab=>tab.session).map(tab=>tab.id);
          const previews=current.filter(tab=>!tab.session).map(tab=>tab.id);
          const currentPreview=closeOwner.current.preview;
          closeInProgress.current=true;
          try{
            const closeSessions=async(checkContent?:()=>void)=>{
              if(!valid()||closeOwner.current.disabled)return false;
              checkContent?.();
              if(sessions.length)await closeOwner.current.view?.closeMany(sessions,false,true,checkContent);
              return valid();
            };
            const returnsToSession=currentPreview?.activeId&&currentPreview.items.every(tab=>previews.includes(tab.id));
            if(await (previews.length&&currentPreview?currentPreview.close(previews,closeSessions):closeSessions())&&!returnsToSession)restoreFocus();
          }finally{closeInProgress.current=false;}
        }});
      }};
    };
    return [
      command("others","关闭其他标签"),
      command("left","关闭左侧标签"),
      command("right","关闭右侧标签"),
      ...(preview?.items.some(tab=>tab.id===id)?[command("previews","关闭所有预览")]:[]),
      ...(onClosePane?[{id:"close-pane",label:"关闭窗格",disabled,action:onClosePane}]:[]),
    ];
  };
  const menu=(event:React.MouseEvent|React.KeyboardEvent,item:ExecutionSessionItem)=>{
    const pinned=!!view?.styles[item.session_id]?.pinned,locked=!!view?.lockedIds.includes(item.session_id);
    const standard:ContextMenuItem[]=[...(view?[{id:"pin",label:pinned?"取消固定标签":"固定标签",icon:"pin" as const,disabled:disabled||locked,action:()=>view.pin(item.session_id,!pinned)}]:[]),{id:"copy-tab",label:"复制本机会话标识",icon:"attachment",action:async()=>{await navigator.clipboard.writeText(item.session_id);notify("已复制本机会话标识。");}},{id:"close-separator",separator:true},{id:"close",label:"关闭标签",icon:"close",shortcut:shortcutLabel("tabs.close"),disabled:disabled||pinned,action:()=>close([item.session_id])}];
    if(view)standard.push(...bulkMenu(item.session_id),{id:"all",label:"关闭所有会话标签",disabled:disabled||!items.some(row=>!view.styles[row.session_id]?.pinned),action:()=>close(items.map(row=>row.session_id))});
    standard.push({id:"reopen",label:"重新打开关闭的标签",shortcut:shortcutLabel("tabs.reopen"),disabled:disabled||!((view?.closedAt??0)||(preview?.closedAt??0)),action:()=>navigation.reopen()});
    const extra=menuItems?.(item)??{},commands:ContextMenuItem[]=[...(extra.leading??[]),...(extra.leading?.length?[{id:"standard-separator",separator:true} as ContextMenuItem]:[]),...standard,...(extra.trailing??[])];
    if(view)commands.push({id:"color-separator",separator:true},{id:"colors",label:"标签颜色",palette:{value:view.styles[item.session_id]?.color??"none",options:executionTabColors,onSelect:id=>view.color(item.session_id,id)}});
    context(event,label,commands,{onError:error=>notify(error.message)});
  };
  const insertionAt=(event:React.DragEvent<HTMLDivElement>):TabInsertion|undefined=>{
    const tab=(event.target as Element).closest<HTMLElement>("[data-execution-tab-id]");
    if(!tab||!event.currentTarget.contains(tab)||!tab.dataset.executionTabId)return;
    const bounds=tab.getBoundingClientRect(),id=tab.dataset.executionTabId;
    const side=event.clientX<bounds.left+bounds.width/2&&!fixedIds.has(id)?"left":"right";
    return {id,side};
  };
  const trackDrag=(event:React.DragEvent<HTMLDivElement>)=>{
    if(disabled||!view||!event.dataTransfer.types.includes(executionTabMime))return;
    event.preventDefault();event.dataTransfer.dropEffect="move";
    const next=insertionAt(event);
    setInsertion(previous=>previous?.id===next?.id&&previous?.side===next?.side?previous:next);
  };
  const drop=async(event:React.DragEvent<HTMLDivElement>)=>{
    if(disabled||!view)return;
    const payload=readExecutionTabDrag(event.dataTransfer.getData(executionTabMime));
    if(!payload||payload.scope!==(dragScope??view.key))return;
    event.preventDefault();event.stopPropagation();setInsertion(undefined);
    const placement=insertionAt(event),id="preview_id" in payload?payload.preview_id:payload.session_id;
    const samePane=payload.owner===(owner??view.key);
    const key=view.key;
    if(samePane&&(!visibleOrder.includes(id)||placement?.id===id||fixedIds.has(id)))return;
    try{
      if(!samePane&&(!onDrop||await onDrop(payload)===false))return;
      const current=closeOwner.current;
      if(current.key!==key)return;
      const others=current.ordered.filter(tab=>tab.id!==id);
      const over=others.findIndex(tab=>tab.id===placement?.id);
      const index=over<0?others.length:over+Number(placement?.side==="right");
      const next=others.map(tab=>tab.id);
      next.splice(index,0,id);
      if(samePane&&next.every((tab,index)=>tab===visibleOrder[index]))return;
      // 关闭历史保留其相对位置，只有当前可见标签参与此次插入。
      const visible=new Set(next);
      const previous=savedMixedOrder(orderKey);
      const retained=previous.filter(tab=>!visible.has(tab));
      const merged=[...next];
      for(const tab of retained)merged.splice(Math.min(previous.indexOf(tab),merged.length),0,tab);
      viewStorage.setItem(orderKey,JSON.stringify(merged.slice(0,160)));
    }catch(error){notify((error as Error).message);}
  };
  const finishConfirmation=(accepted:boolean)=>{
    confirmDialog.current?.close();
    setConfirmation(undefined);
    if(accepted&&activeConfirmation)void activeConfirmation.run().catch(error=>notify(error.message));
  };
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const reveal = () => {const selected = element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'); if (!selected) return; const bounds = element.getBoundingClientRect(), tab = selected.parentElement!.getBoundingClientRect(); if(tab.right > bounds.right) element.scrollLeft += tab.right - bounds.right; if(tab.left < bounds.left) element.scrollLeft -= bounds.left - tab.left;};
    reveal();if(focusAfterClose.current&&!disabled){const target=element.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')??element.closest(".execution-tab-strip")?.querySelector<HTMLButtonElement>(":scope > button");if(target&&!target.disabled){focusAfterClose.current=false;target.focus({preventScroll:true});}}const observer = new ResizeObserver(reveal); observer.observe(element); return () => observer.disconnect();
  }, [activeId, preview?.activeId, disabled, closeRevision, visibleOrder.join("\0")]);
  return <div className="execution-tab-strip" role="tablist" aria-label={label} onKeyDownCapture={event=>{
    if(event.nativeEvent.isComposing||!["ArrowLeft","ArrowRight","Home","End"].includes(event.key)||(event.target as HTMLElement).getAttribute("role")!=="tab")return;
    const tabs=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')].filter(tab=>!tab.disabled),index=tabs.indexOf(event.target as HTMLButtonElement);if(!tabs.length)return;
    event.preventDefault();event.stopPropagation();const next=event.key==="Home"?0:event.key==="End"?tabs.length-1:(index+(event.key==="ArrowLeft"?-1:1)+tabs.length)%tabs.length;tabs[next]?.focus();
  }}><div ref={host} className="execution-tab-track" onDragOver={trackDrag} onDragLeave={event=>{
    if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))setInsertion(undefined);
  }} onDrop={event=>void drop(event)}><div className="execution-tabs" role="presentation"><ExecutionTabCloseMenu.Provider value={view?bulkMenu:undefined}>
    {ordered.map(row => {
      const edge=insertion?.id===row.id?insertion.side:undefined;
      if(!row.session)return <React.Fragment key={row.id}>{preview?.renderTab(row.id,edge)}</React.Fragment>;
      const {item}=row;
      return <div className="execution-tab" key={item.session_id} data-execution-tab-id={item.session_id} data-active={activeId === item.session_id} data-session-client={item.client} data-session-id={item.session_id} data-pinned={row.pinned} data-locked={fixedIds.has(row.id)} data-drop-edge={edge} draggable={!disabled&&!!view&&!fixedIds.has(row.id)&&renaming?.id!==item.session_id}
      onContextMenu={event=>{if(!(event.target instanceof HTMLInputElement))menu(event,item);}} onKeyDown={event=>{if(!(event.target instanceof HTMLInputElement)&&!event.nativeEvent.isComposing&&(event.key==="ContextMenu"||event.shiftKey&&event.key==="F10"))menu(event,item);}}
      onDoubleClick={event=>{if(!disabled&&renaming?.id!==item.session_id&&(event.target as HTMLElement).closest('[role="tab"]')){event.stopPropagation();onRename?.(item);}}}
      onMouseDown={event=>{if(event.button===1)event.preventDefault();}} onAuxClick={event=>{if(event.button===1){event.preventDefault();event.stopPropagation();if(!disabled&&renaming?.id!==item.session_id&&!view?.styles[item.session_id]?.pinned)close([item.session_id]);}}}
      onDragStart={event=>{if(!view)return;event.dataTransfer.effectAllowed="move";event.dataTransfer.setData(executionTabMime,JSON.stringify({scope:dragScope??view.key,owner:owner??view.key,view:view.key,session_id:item.session_id} satisfies ExecutionTabDrag));}}
      >
      {renaming?.id===item.session_id?<input ref={renameInput} className="execution-tab-rename" aria-label="会话名称" aria-invalid={!!renaming.error} title={renaming.error??"重命名会话"} maxLength={100} value={renaming.text} disabled={renaming.busy} spellCheck={false} onChange={event=>renaming.onChange(event.target.value)} onBlur={()=>{if(!renameComposing.current)renaming.onSave(true);}} onCompositionStart={()=>{renameComposing.current=true;}} onCompositionEnd={()=>{renameComposing.current=false;}} onKeyDown={event=>{event.stopPropagation();if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==="w")event.preventDefault();if(event.nativeEvent.isComposing||renameComposing.current||event.keyCode===229)return;if(event.key==="Enter"){event.preventDefault();renaming.onSave();}else if(event.key==="Escape"){event.preventDefault();renaming.onCancel();}}}/>:<button type="button" id={"execution-tab-"+item.session_id} role="tab" aria-controls={panelId} aria-selected={activeId === item.session_id} title={item.title} disabled={disabled} tabIndex={activeId === item.session_id ? 0 : -1} onClick={() => onSelect(item.session_id)} onKeyDown={event => {
        if(event.nativeEvent.isComposing) return;
        if((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "w") {event.preventDefault(); event.stopPropagation();if(!view?.styles[item.session_id]?.pinned)close([item.session_id]);}
      }}><span className="execution-tab-identity" aria-hidden>{view?.styles[item.session_id]?.pinned?<Icon name="pin" size={12}/>:identity??(item.client?<AgentProviderIcon client={item.client} size={12}/>:<Icon name="comment" size={12}/>)}</span><span>{item.title}</span>{view?.styles[item.session_id]?.color&&<i className="execution-tab-color" data-tab-color-dot="" aria-hidden style={{background:`var(--agent-tab-${view.styles[item.session_id].color})`}}/>}</button>}
      {!view?.styles[item.session_id]?.pinned&&renaming?.id!==item.session_id&&<IconButton icon="close" label={"关闭标签 " + item.title} title="关闭视图，保留原会话与后台执行" disabled={disabled} onClick={() => close([item.session_id])}/>}
    </div>;})}
  {children}</ExecutionTabCloseMenu.Provider></div></div>{newControl??<IconButton icon="plus" label={newLabel} disabled={disabled||newDisabled} onClick={onNew}/ >}{navigation.overlay}
    {activeConfirmation&&<dialog ref={confirmDialog} className="execution-tab-close-dialog" aria-label={activeConfirmation.title} onCancel={event=>{event.preventDefault();finishConfirmation(false);}}>
      <h2>{activeConfirmation.title}</h2>
      <p>固定标签会保留。</p>
      <footer className="actions">
        <button type="button" autoFocus onClick={()=>finishConfirmation(false)}>取消</button>
        <button type="button" className="primary" onClick={()=>finishConfirmation(true)}>关闭标签</button>
      </footer>
    </dialog>}
  </div>;
}
