import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import type {SessionLaunch,SessionSnapshot} from "../agent-session-contract.ts";
import {paneLeaves,splitPane,removePane,sizePane,equalizePanes,paneGeometry,type PaneTree,type PaneDirection} from "./execution-panes.ts";
import {executionViewStorage as viewStorage} from "./execution-view-storage.ts";
import {readExecutionTabDrag,executionTabMime,type ExecutionTabDrag} from "./execution-tabs.tsx";
import "./execution-panes.css";
import {matchesShortcut} from "./workbench-shortcuts.ts";

export type PaneHandle={snapshot:SessionSnapshot;visibleSessionId?:string;open(id:string,connect?:boolean):Promise<void>;detach(id:string):Promise<()=>Promise<void>>;tabIds():string[];closeTab():Promise<void>;rename():void;flush():Promise<void>;focus():void;hasUnsaved():boolean;canClose():Promise<boolean>};
export type ExecutionPane={id:string;initialSessionId?:string;initialLaunch?:SessionLaunch;connectInitial?:boolean;initiallyEmpty:boolean;active:boolean;visible:boolean;split:boolean;expanded:boolean;moving:boolean;targets:{id:string;title:string}[];navigationTarget:HTMLElement|null;overlayTarget:HTMLElement|null;covered:boolean;register(handle:PaneHandle):void;select(id:string):Promise<void>;beforeLeave():Promise<boolean>;assigned(id:string):boolean;onSplit(direction:"right"|"down"):void;onMove(sessionId:string,direction:PaneDirection):Promise<void>;onDrop(value:ExecutionTabDrag,before?:string):Promise<void>;onMoveTo(sessionId:string,target:string):Promise<void>;onExpand():void;onEqualize():void;onClose():void;onRuntime(open:boolean):void;};
type PaneSeed={id:string;initialSessionId?:string;initialLaunch?:SessionLaunch;connectInitial?:boolean;initiallyEmpty:boolean};
function restore(scope:string):{tree:PaneTree;active:string;expanded?:string;seeds:PaneSeed[]}{
  try{
    const value=JSON.parse(viewStorage.getItem("hetu-execution-pane-layout:"+scope)??"null"),seen=new Set<string>();
    const valid=(node:any,depth=0):boolean=>!!node&&depth<16&&typeof node.id==="string"&&!seen.has(node.id)&&!!seen.add(node.id)&&("first" in node?node.id.startsWith("split-pane-")&&["right","down"].includes(node.direction)&&Number.isFinite(node.ratio)&&node.ratio>=.15&&node.ratio<=.85&&valid(node.first,depth+1)&&valid(node.second,depth+1):/^pane-[a-zA-Z0-9-]{1,80}$/.test(node.id));
    if(value&&valid(value.tree)){
      const ids=paneLeaves(value.tree);if(ids.length<=16&&Array.isArray(value.seeds))return {tree:value.tree,active:ids.includes(value.active)?value.active:ids[0],expanded:ids.includes(value.expanded)?value.expanded:undefined,seeds:ids.map(id=>{const saved=value.seeds.find((row:any)=>row.id===id);return {id,initiallyEmpty:!saved?.session_id,initialSessionId:typeof saved?.session_id==="string"&&/^(terminal|codex)-[a-zA-Z0-9-]{16,64}$/.test(saved.session_id)?saved.session_id:undefined};})};
    }
  }catch{/* 无效视图布局不影响原会话事实。 */}
  const id="pane-"+crypto.randomUUID();return {tree:{id},active:id,seeds:[{id,initiallyEmpty:false}]};
}

/** 叶窗格始终使用同一React父节点；改分屏树只改几何，不重建终端或编辑器。 */
export function ExecutionPaneWorkspace({scope,children,notify,onRuntimeChange,homeSessionId}:{scope:string;children(pane:ExecutionPane):React.ReactNode;notify(message:string):void;onRuntimeChange?(open:boolean):void;homeSessionId?:string}){
  const [restored]=useState(()=>restore(scope)),[tree,setTree]=useState<PaneTree>(restored.tree),[seeds,setSeeds]=useState<PaneSeed[]>(restored.seeds),[active,setActive]=useState(restored.active);
  const [expanded,setExpanded]=useState<string|undefined>(restored.expanded),[moving,setMoving]=useState(false);
  const [navigationTarget,setNavigationTarget]=useState<HTMLDivElement|null>(null),[overlayTarget,setOverlayTarget]=useState<HTMLDivElement|null>(null),[runtime,setRuntime]=useState<string>(),[compact,setCompact]=useState(false);
  const host=useRef<HTMLDivElement>(null),handles=useRef(new Map<string,PaneHandle>()),drag=useRef<{id:string;start:number;extent:number;ratio:number}>(),closing=useRef(false),transferring=useRef(false),reconcilingHome=useRef(false),pendingMoves=useRef(new Map<string,{id:string;source:string;resolve():void;reject(error:Error):void}>());
  const [revision,redraw]=useState(0);
  const geometry=paneGeometry(tree),ids=paneLeaves(tree),currentTree=useRef(tree);currentTree.current=tree;
  useEffect(() => window.hetuDesktop?.onBeforeClose?.(async () => {
    for (const id of paneLeaves(currentTree.current)) await handles.current.get(id)?.flush();
  }), []);
  useEffect(()=>{onRuntimeChange?.(!!runtime);},[runtime,onRuntimeChange]);
  useLayoutEffect(()=>{if(host.current)host.current.inert=!!runtime;if(navigationTarget)navigationTarget.inert=!!runtime;},[runtime,navigationTarget]);
  useEffect(()=>{const element=host.current;if(!element)return;const observer=new ResizeObserver(()=>setCompact(element.clientWidth<Math.min(320*ids.length,960)||element.clientHeight<180));observer.observe(element);return()=>observer.disconnect();},[ids.length]);
  useEffect(()=>{viewStorage.setItem("hetu-execution-pane-layout:"+scope,JSON.stringify({tree,active,expanded,seeds:ids.map(id=>({id,session_id:handles.current.get(id)?.visibleSessionId}))}));},[tree,active,expanded,scope,revision]);
  const focusIntent=useRef(0);
  useEffect(()=>{const next=()=>{focusIntent.current++;};window.addEventListener("pointerdown",next,true);window.addEventListener("keydown",next,true);return()=>{window.removeEventListener("pointerdown",next,true);window.removeEventListener("keydown",next,true);};},[]);
  const focus=(id:string,intent=focusIntent.current)=>{setActive(id);setExpanded(previous=>previous?id:undefined);requestAnimationFrame(()=>{
    if(focusIntent.current!==intent)return;
    const restore=()=>{if(focusIntent.current!==intent)return;setActive(id);handles.current.get(id)?.focus();};
    const modal=document.querySelector<HTMLDialogElement>("dialog[open]");
    if(modal)modal.addEventListener("close",()=>requestAnimationFrame(restore),{once:true});else restore();
  });};
  const toggleExpand=(id:string)=>{setExpanded(previous=>previous===id?undefined:id);focus(id);};
  const select=async(paneId:string,sessionId:string)=>{
    const intent=focusIntent.current;
    const owner=[...handles.current.entries()].find(([id,handle])=>ids.includes(id)&&handle.visibleSessionId===sessionId);
    if(owner&&owner[0]!==paneId){await handles.current.get(paneId)?.flush();if(focusIntent.current===intent)focus(owner[0],intent);return;}
    await handles.current.get(paneId)?.open(sessionId);if(focusIntent.current===intent)focus(paneId,intent);
  };
  const split=async(id:string,direction:"right"|"down")=>{
    const handle=handles.current.get(id);await handle?.flush();
    if(!paneLeaves(currentTree.current).includes(id))return;
    const next="pane-"+crypto.randomUUID(),snapshot=handle?.snapshot;
    const initialLaunch=snapshot?.surface==="tui"?{client:snapshot.client,surface:"tui" as const,model:snapshot.model,reasoning_effort:snapshot.reasoning_effort,service_tier:snapshot.service_tier}:undefined;
    setExpanded(undefined);setSeeds(previous=>[...previous,{id:next,initiallyEmpty:true,initialLaunch}]);setTree(previous=>splitPane(previous,id,next,direction));setActive(next);
  };
  const close=async(id:string)=>{
    if(closing.current||ids.length<2)return;closing.current=true;
    try{const handle=handles.current.get(id);if(handle&&!await handle.canClose())return;await handle?.flush();const next=removePane(currentTree.current,id);if(!next)return;if(homeSessionId&&handle?.tabIds().includes(homeSessionId))await transfer(id,paneLeaves(next)[0],homeSessionId);setExpanded(undefined);setTree(next);setSeeds(previous=>previous.filter(seed=>seed.id!==id));handles.current.delete(id);setActive(paneLeaves(next)[Math.max(0,ids.indexOf(id)-1)]);}finally{closing.current=false;}
  };
  const transfer=async(sourceId:string,targetId:string,sessionId:string)=>{
    if(sourceId===targetId||transferring.current)return;if(!paneLeaves(currentTree.current).includes(sourceId)||!paneLeaves(currentTree.current).includes(targetId))throw Error("目标窗格已关闭。");
    const source=handles.current.get(sourceId),target=handles.current.get(targetId);if(!source?.tabIds().includes(sessionId)||!target)throw Error("原标签已变化，请从当前窗格重新移动。");
    transferring.current=true;setMoving(true);
    try{await source.flush();await target.flush();const restore=await source.detach(sessionId);try{await target.open(sessionId,false);focus(targetId);}catch(error){try{await restore();focus(sourceId);}catch(recovery){throw Error((error as Error).message+"；原标签未恢复："+(recovery as Error).message);}throw error;}}
    finally{transferring.current=false;setMoving(false);}
  };
  const moveToSplit=async(sourceId:string,sessionId:string,direction:PaneDirection)=>{
    if(transferring.current)return;const source=handles.current.get(sourceId);if(!source?.tabIds().includes(sessionId))throw Error("原标签已变化。");await source.flush();
    const next="pane-"+crypto.randomUUID();setExpanded(undefined);
    const promise=new Promise<void>((resolve,reject)=>pendingMoves.current.set(next,{id:sessionId,source:sourceId,resolve,reject}));
    setSeeds(previous=>[...previous,{id:next,initiallyEmpty:true,connectInitial:false}]);setTree(previous=>splitPane(previous,sourceId,next,direction));setActive(next);
    return promise;
  };
  const register=(id:string,handle:PaneHandle)=>{
    const old=handles.current.get(id);handles.current.set(id,handle);if(old?.snapshot.title!==handle.snapshot.title||old?.visibleSessionId!==handle.visibleSessionId||old?.tabIds().join()!==handle.tabIds().join())redraw(value=>value+1);
    const pending=pendingMoves.current.get(id);if(pending){pendingMoves.current.delete(id);queueMicrotask(()=>void transfer(pending.source,id,pending.id).then(pending.resolve,error=>{pending.reject(error);setTree(previous=>removePane(previous,id)??previous);setSeeds(previous=>previous.filter(seed=>seed.id!==id));focus(pending.source);}));}
  };
  useEffect(()=>()=>{for(const pending of pendingMoves.current.values())pending.reject(Error("作品已切换，原会话保留。"));pendingMoves.current.clear();},[]);
  useEffect(()=>{
    if(!homeSessionId||transferring.current||reconcilingHome.current)return;
    const ordered=paneLeaves(tree),owners=ordered.filter(id=>handles.current.get(id)?.tabIds().includes(homeSessionId));
    const target=ordered.find(id=>handles.current.get(id)?.tabIds().length);
    if(!target||!owners.length)return;
    // 主页由Bot引用固定到有内容的左上窗格；空分屏仍保留选择入口。
    const source=owners.includes(target)?target:owners[0];
    if(owners.length===1&&source===target)return;
    reconcilingHome.current=true;
    void (async()=>{for(const duplicate of owners.filter(id=>id!==source))await handles.current.get(duplicate)?.detach(homeSessionId);if(source!==target)await transfer(source,target,homeSessionId);})().catch(error=>notify(error.message)).finally(()=>{reconcilingHome.current=false;});
  },[homeSessionId,tree,revision,moving]);
  const beforeLeave=async()=>{for(const id of ids){const handle=handles.current.get(id);if(!handle)continue;if(handle.hasUnsaved()){focus(id);await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));if(!await handle.canClose())return false;}await handle.flush();}focus(active);return true;};
  const end=()=>{drag.current=undefined;};
  return <div className="execution-pane-workspace" data-navigation-open={!!navigationTarget?.children.length} data-covered={!!runtime}>
    <div className="execution-pane-navigation" ref={setNavigationTarget}/>
    <div className="execution-pane-layout" ref={host} data-compact={compact} data-expanded={!!expanded} aria-busy={moving} onKeyDownCapture={event=>{
      if((event.target as HTMLElement).closest(".execution-pane-workspace")!==event.currentTarget.parentElement)return;
      if(event.defaultPrevented||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229||event.repeat||runtime||(event.target as HTMLElement).closest(".execution-tab-rename")||document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"], .popover-menu[open], [data-context-menu]'))return;
      if(matchesShortcut("panes.expand",event)&&ids.length>1){event.preventDefault();event.stopPropagation();toggleExpand(active);return;}
      if(matchesShortcut("tabs.close",event)){
        // 会话和文稿标签各自处理关闭及相邻焦点；窗格仅接管工作面内的快捷键。
        if((event.target as HTMLElement).closest('[role="tab"]'))return;
        event.preventDefault();event.stopPropagation();void handles.current.get(active)?.closeTab().catch(error=>notify(error.message));return;
      }
      if(matchesShortcut("tabs.rename",event)){event.preventDefault();event.stopPropagation();handles.current.get(active)?.rename();return;}
      const right=matchesShortcut("panes.right",event),down=matchesShortcut("panes.down",event);
      if(right||down){event.preventDefault();event.stopPropagation();void split(active,down?"down":"right").catch(error=>notify(error.message));}
    }}>
      {compact&&!expanded&&ids.length>1&&<div className="execution-pane-switcher" role="group" aria-label="分屏窗格">{ids.map((id,index)=><button key={id} aria-pressed={active===id} onClick={()=>focus(id)}>{handles.current.get(id)?.snapshot.title??"窗格 "+(index+1)}</button>)}</div>}
      {seeds.filter(seed=>ids.includes(seed.id)).map(seed=>{
        const box=geometry.leaves.get(seed.id)!;
        const shown=!(expanded?expanded!==seed.id:compact&&active!==seed.id);

        return <div className="execution-pane" key={seed.id} data-pane-id={seed.id} data-active={active===seed.id} data-window-origin={compact||!!expanded||box.x===0&&box.y===0} hidden={!shown} style={compact?undefined:expanded?{inset:0,width:"100%",height:"100%"}:{left:box.x+"%",top:box.y+"%",width:box.width+"%",height:box.height+"%"}} onPointerDownCapture={()=>setActive(seed.id)} onFocusCapture={()=>setActive(seed.id)} onDragOver={event=>{if(event.dataTransfer.types.includes(executionTabMime)){event.preventDefault();event.dataTransfer.dropEffect="move";}}} onDrop={event=>{const value=readExecutionTabDrag(event.dataTransfer.getData(executionTabMime));if(value?.scope===scope){event.preventDefault();event.stopPropagation();void transfer(value.owner,seed.id,value.session_id).catch(error=>notify(error.message));}}}>
          {children({...seed,active:active===seed.id,visible:shown&&!runtime,split:ids.length>1,expanded:expanded===seed.id,moving,targets:ids.filter(id=>id!==seed.id).map(id=>({id,title:handles.current.get(id)?.snapshot.title??"空窗格"})),navigationTarget,overlayTarget,covered:!!runtime,beforeLeave,register:handle=>register(seed.id,handle),assigned:sessionId=>[...handles.current.entries()].some(([id,handle])=>id!==seed.id&&ids.includes(id)&&handle.visibleSessionId===sessionId),select:sessionId=>select(seed.id,sessionId),onMove:(sessionId,direction)=>moveToSplit(seed.id,sessionId,direction),onMoveTo:(sessionId,target)=>transfer(seed.id,target,sessionId),onDrop:async(value)=>{if(value.scope!==scope)throw Error("标签不属于当前作品。");await transfer(value.owner,seed.id,value.session_id);},onExpand:()=>toggleExpand(seed.id),onSplit:direction=>void split(seed.id,direction).catch(error=>notify(error.message)),onEqualize:()=>{setExpanded(undefined);setTree(equalizePanes);},onClose:()=>void close(seed.id).catch(error=>notify(error.message)),onRuntime:open=>setRuntime(previous=>open?seed.id:previous===seed.id?undefined:previous)})}
        </div>;
      })}
      {!compact&&!expanded&&geometry.dividers.map(({tree:branch,box,at})=>{const horizontal=branch.direction==="right";return <div key={branch.id} className="execution-pane-divider" role="separator" aria-label={horizontal?"调整左右窗格":"调整上下窗格"} aria-orientation={horizontal?"vertical":"horizontal"} aria-valuemin={15} aria-valuemax={85} aria-valuenow={Math.round(branch.ratio*100)} tabIndex={0} style={horizontal?{left:`calc(${at}% - 2px)`,top:box.y+"%",height:box.height+"%",width:4}:{top:`calc(${at}% - 2px)`,left:box.x+"%",width:box.width+"%",height:4}}
        onPointerDown={event=>{if(event.button!==0)return;event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);drag.current={id:branch.id,start:horizontal?event.clientX:event.clientY,extent:(horizontal?host.current!.clientWidth*box.width:host.current!.clientHeight*box.height)/100,ratio:branch.ratio};}}
        onPointerMove={event=>{const fixed=drag.current;if(fixed?.id===branch.id)setTree(previous=>sizePane(previous,branch.id,fixed.ratio+((horizontal?event.clientX:event.clientY)-fixed.start)/fixed.extent));}}
        onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onDoubleClick={()=>setTree(previous=>sizePane(previous,branch.id,.5))}
        onKeyDown={event=>{if(!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End"].includes(event.key))return;event.preventDefault();setTree(previous=>sizePane(previous,branch.id,event.key==="Home"?.15:event.key==="End"?.85:branch.ratio+(["ArrowLeft","ArrowUp"].includes(event.key)?-.05:.05)));}}/>;})}
    </div>
    <div className="execution-pane-overlay" ref={setOverlayTarget}/>
  </div>;
}
