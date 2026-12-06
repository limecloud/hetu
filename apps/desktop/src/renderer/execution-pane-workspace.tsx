import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import type {SessionLaunch,SessionSnapshot} from "../agent-session-contract.ts";
import {paneLeaves,splitPane,removePane,sizePane,equalizePanes,paneGeometry,paneSplitEdge,paneSiblingAtEdge,type PaneTree,type PaneDirection} from "./execution-panes.ts";
import {executionViewStorage as viewStorage} from "./execution-view-storage.ts";
import {readExecutionTabDrag,executionTabMime,type ExecutionTabDrag} from "./execution-tabs.tsx";
import "./execution-panes.css";
import {matchesShortcut} from "./workbench-shortcuts.ts";
import type {ContextMenuItem} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {createPreviewHost, ExecutionPreviewHost, ExecutionPreviewPortals, type PanePreviewTransfer} from "./execution-preview-portal.tsx";
import type {ExecutionSessionItem} from "./execution-navigation.tsx";

type ChatIdentity = Pick<SessionSnapshot, "session_id" | "surface" | "thread_id" | "generation">;
export type PaneHandle={snapshot:SessionSnapshot;visibleSessionId?:string;pendingSessionId?:string;open(id:string,connect?:boolean):Promise<void>;detach(id:string):Promise<()=>Promise<void>>;tabIds():string[];closeTab():Promise<void>;rename():void;flush():Promise<void>;focus():void;hasUnsaved():boolean;canClose():Promise<boolean>;previews?:React.RefObject<PanePreviewTransfer | undefined>;appendChatDraft?(text:string):Promise<void>;chatTabs?():ExecutionSessionItem[];readChat?(id:string):Promise<ChatIdentity>;newChatDraft?(readQuote:()=>string):void};
type PaneSeed={id:string;initialSessionId?:string;initialLaunch?:SessionLaunch;splitSource?:{session_id:string;generation:number};connectInitial?:boolean;initiallyEmpty:boolean};
export type ExecutionPane=PaneSeed&{active:boolean;visible:boolean;split:boolean;expanded:boolean;moving:boolean;targets:{id:string;title:string}[];navigationTarget:HTMLElement|null;overlayTarget:HTMLElement|null;covered:boolean;register(handle:PaneHandle):void;select(id:string,connect?:boolean):Promise<void>;beforeLeave():Promise<boolean>;assigned(id:string):boolean;onSplit(direction:"right"|"down"):void;onMove(sessionId:string,direction:PaneDirection):Promise<void>;onDrop(value:ExecutionTabDrag):Promise<boolean>;onMoveTo(sessionId:string,target:string):Promise<void>;onExpand():void;onEqualize():void;onClose():void;onRuntime(open:boolean):void;};
export type PreviewPaneActions = {
  activate(): void;
  previewDrag: {scope: string; owner: string};
  previewMenu(id: string, disabled?: boolean): ContextMenuItem[];
};
export type WorkspacePane = ExecutionPane & PreviewPaneActions & {
  chatDraftTargets(readQuote: () => string, sourceId?: string): ContextMenuItem[];
};

export function executionPaneMenu(pane: ExecutionPane, busy: boolean): ContextMenuItem[] {
  const disabled = busy || pane.moving;
  const mac = navigator.platform.includes("Mac");
  const items: ContextMenuItem[] = [
    {id:"split-right", label:"向右分屏", icon:"split-right", disabled, shortcut:mac?"⌘D":"Ctrl+Shift+D", action:()=>pane.onSplit("right")},
    {id:"split-down", label:"向下分屏", disabled, shortcut:mac?"⌘⇧D":"Alt+Shift+D", action:()=>pane.onSplit("down")},
  ];
  if (pane.split) items.push(
    {id:"equalize", label:"平均分配窗格", disabled, action:pane.onEqualize},
    {id:"expand", label:pane.expanded?"还原窗格":"展开窗格", icon:pane.expanded?"restore":"maximize", disabled, shortcut:mac?"⌘⇧Enter":"Ctrl+Shift+Enter", action:pane.onExpand},
    {id:"close-pane", label:"关闭窗格", disabled, action:pane.onClose},
  );
  return items;
}

export function executionIdentityMenu(paneId: string, session: Pick<SessionSnapshot, "session_id" | "thread_id">, notify: (text: string) => void): ContextMenuItem[] {
  const copy = (id: string, label: string, value: string): ContextMenuItem => ({
    id,
    label: "复制" + label,
    action: async () => {
      await desktop.copy(value);
      notify("已复制" + label + "。");
    },
  });
  const items: ContextMenuItem[] = [];
  if (session.thread_id) items.push(copy("copy-provider", "原生会话标识", session.thread_id));
  if (session.session_id) items.push(copy("copy-session", "本机会话标识", session.session_id));
  items.push(copy("copy-pane", "窗格标识", paneId));
  return items;
}

type MovingTab = string | {previewId: string};
const draggedTab=(value: ExecutionTabDrag):MovingTab=>"preview_id" in value?{previewId:value.preview_id}:value.session_id;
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
export type SessionReveal = { session_id: string; connect?: boolean; handled(opened: boolean): void };
export type BeforeWorkspaceLeave = React.MutableRefObject<(() => Promise<boolean>) | undefined>;

export function ExecutionPaneWorkspace({scope,children,notify,onRuntimeChange,homeSessionId,revealSession,beforeLeaveRef}:{scope:string;children(pane:WorkspacePane):React.ReactNode;notify(message:string):void;onRuntimeChange?(open:boolean):void;homeSessionId?:string;revealSession?:SessionReveal;beforeLeaveRef?:BeforeWorkspaceLeave}){
  const [restored]=useState(()=>restore(scope)),[tree,setTree]=useState<PaneTree>(restored.tree),[seeds,setSeeds]=useState<PaneSeed[]>(restored.seeds),[active,setActive]=useState(restored.active);
  const [skipInitialConnect]=useState(!!revealSession);
  const [expanded,setExpanded]=useState<string|undefined>(restored.expanded),[moving,setMoving]=useState(false);
  const [navigationTarget,setNavigationTarget]=useState<HTMLDivElement|null>(null),[overlayTarget,setOverlayTarget]=useState<HTMLDivElement|null>(null),[runtime,setRuntime]=useState<string>(),[compact,setCompact]=useState(false);
  const host=useRef<HTMLDivElement>(null),handles=useRef(new Map<string,PaneHandle>()),drag=useRef<{id:string;start:number;extent:number;ratio:number}>(),closing=useRef(false),transferring=useRef(false),reconcilingHome=useRef(false),pendingMoves=useRef(new Map<string,{tab:MovingTab;source:string;resolve():void;reject(error:Error):void}>());
  const [previewHost] = useState(createPreviewHost);
  const draggingTab = useRef<ExecutionTabDrag>();
  const [dropPreview,setDropPreview] = useState<{id:string;direction:PaneDirection}>();
  const [revision,redraw]=useState(0);
  const geometry=paneGeometry(tree),ids=paneLeaves(tree),currentTree=useRef(tree);currentTree.current=tree;
  useEffect(() => window.hetuDesktop?.onBeforeClose?.(async () => {
    for (const id of paneLeaves(currentTree.current)) await handles.current.get(id)?.flush();
  }), []);
  useEffect(()=>{onRuntimeChange?.(!!runtime);},[runtime,onRuntimeChange]);
  useLayoutEffect(()=>{if(host.current)host.current.inert=!!runtime;if(navigationTarget)navigationTarget.inert=!!runtime;},[runtime,navigationTarget]);
  useEffect(()=>{const element=host.current;if(!element)return;const observer=new ResizeObserver(()=>setCompact(element.clientWidth<Math.min(320*ids.length,960)||element.clientHeight<180));observer.observe(element);return()=>observer.disconnect();},[ids.length]);
  useEffect(()=>{viewStorage.setItem("hetu-execution-pane-layout:"+scope,JSON.stringify({tree,active,expanded,seeds:ids.map(id=>{const handle=handles.current.get(id);return {id,session_id:handle?.visibleSessionId??handle?.pendingSessionId};})}));},[tree,active,expanded,scope,revision]);
  const focusIntent=useRef(0);
  useEffect(()=>{const next=()=>{focusIntent.current++;};window.addEventListener("pointerdown",next,true);window.addEventListener("keydown",next,true);return()=>{window.removeEventListener("pointerdown",next,true);window.removeEventListener("keydown",next,true);};},[]);
  const focus=(id:string,intent=focusIntent.current)=>{setActive(id);setExpanded(previous=>previous?id:undefined);requestAnimationFrame(()=>{
    if(focusIntent.current!==intent)return;
    const restore=()=>{if(focusIntent.current!==intent)return;setActive(id);handles.current.get(id)?.focus();};
    const modal=document.querySelector<HTMLDialogElement>("dialog[open]");
    if(modal)modal.addEventListener("close",()=>requestAnimationFrame(restore),{once:true});else restore();
  });};
  const toggleExpand=(id:string)=>{setExpanded(previous=>previous===id?undefined:id);focus(id);};
  const select=async(paneId:string,sessionId:string,connect?:boolean,reveal=false)=>{
    const intent=focusIntent.current;
    const owner=[...handles.current.entries()].find(([id,handle])=>ids.includes(id)&&handle.visibleSessionId===sessionId);
    if(owner&&owner[0]!==paneId){await handles.current.get(paneId)?.flush();if(connect||reveal)await owner[1].open(sessionId,connect);if(focusIntent.current===intent)focus(owner[0],intent);return;}
    await handles.current.get(paneId)?.open(sessionId,connect);if(focusIntent.current===intent)focus(paneId,intent);
  };
  const chatDraftTargets = (readQuote: () => string, sourceId?: string): ContextMenuItem[] => {
    const owners = new Map<string, string>();
    for (const id of ids) {
      const sessionId = handles.current.get(id)?.visibleSessionId;
      if (sessionId) owners.set(sessionId, id);
    }
    const listed = new Set<string>();
    const targets = ids.flatMap(id => {
      const handle = handles.current.get(id);
      if (!handle?.chatTabs) return [];
      return handle.chatTabs().flatMap(tab => {
        const sessionId = tab.session_id;
        if (sessionId === sourceId || listed.has(sessionId) || (owners.has(sessionId) && owners.get(sessionId) !== id)) return [];
        const fixed = handle.visibleSessionId === sessionId ? handle.snapshot : undefined;
        if (fixed && !handle.appendChatDraft) return [];
        listed.add(sessionId);
        return [{
          id: sessionId,
          label: fixed?.title || tab.title,
          action: async () => {
            const intent = focusIntent.current;
            const changed = () => Error("目标聊天已变化，请重新选择。");
            const resolve = () => {
              const current = handles.current.get(id);
              if (!host.current?.isConnected || host.current.inert || closing.current || transferring.current ||
                  !paneLeaves(currentTree.current).includes(id) || !current || focusIntent.current !== intent ||
                  !current.chatTabs?.().some(row => row.session_id === sessionId) ||
                  [...handles.current.entries()].some(([owner, pane]) => owner !== id && pane.visibleSessionId === sessionId))
                throw changed();
              return current;
            };
            const matches = (current: PaneHandle, expected: ChatIdentity) =>
              current.visibleSessionId === sessionId && current.snapshot.surface === expected.surface &&
              current.snapshot.generation === expected.generation && current.snapshot.thread_id === expected.thread_id;
            let current = resolve();
            if (fixed && (!matches(current, fixed) || !current.appendChatDraft)) throw changed();
            const quote = readQuote();
            const target = fixed ?? await current.readChat?.(sessionId);
            if (!target || target.session_id !== sessionId || target.surface !== tab.surface ||
                (!fixed && tab.thread_id !== undefined && target.thread_id !== tab.thread_id)) throw changed();
            if (!fixed) {
              await resolve().open(sessionId, false);
              for (let attempt = 0; attempt < 6 && resolve().visibleSessionId !== sessionId; attempt++)
                await new Promise<void>(done => requestAnimationFrame(() => done()));
            }
            current = resolve();
            if (!matches(current, target) || !current.appendChatDraft) throw changed();
            await current.appendChatDraft(quote);
            if (focusIntent.current !== intent) return;
            const latest = handles.current.get(id);
            if (!latest || !matches(latest, target)) return;
            if (fixed) await latest.open(sessionId, false);
            if (focusIntent.current === intent) focus(id, intent);
          },
        }];
      });
    });
    const sourcePane = sourceId && owners.get(sourceId);
    if (sourcePane && handles.current.get(sourcePane)?.newChatDraft) targets.push({
      id: "new-chat-draft",
      label: "新建聊天…",
      action: async () => {
        const current = handles.current.get(sourcePane);
        if (!current || current.visibleSessionId !== sourceId || !current.newChatDraft)
          throw Error("原终端已变化，请重新打开菜单。");
        readQuote();
        current.newChatDraft(readQuote);
      },
    });
    return targets;
  };
  const split=async(id:string,direction:"right"|"down")=>{
    const handle=handles.current.get(id);await handle?.flush();
    if(!paneLeaves(currentTree.current).includes(id))return;
    const next="pane-"+crypto.randomUUID(),snapshot=handle?.snapshot;
    const initialLaunch=snapshot?.surface==="tui"?{client:snapshot.client,surface:"tui" as const,model:snapshot.model,reasoning_effort:snapshot.reasoning_effort,service_tier:snapshot.service_tier}:undefined;
    const splitSource = snapshot?.client === "shell" && snapshot.terminal_connected && snapshot.session_id && snapshot.generation !== undefined
      ? { session_id: snapshot.session_id, generation: snapshot.generation } : undefined;
    setExpanded(undefined);setSeeds(previous=>[...previous,{id:next,initiallyEmpty:true,initialLaunch,splitSource}]);setTree(previous=>splitPane(previous,id,next,direction));setActive(next);
  };
  const close=async(id:string)=>{
    if(closing.current||ids.length<2)return;closing.current=true;
    try{const handle=handles.current.get(id);if(handle&&!await handle.canClose())return;await handle?.flush();const next=removePane(currentTree.current,id);if(!next)return;if(homeSessionId&&handle?.tabIds().includes(homeSessionId))await transfer(id,paneLeaves(next)[0],homeSessionId);setExpanded(undefined);setTree(next);setSeeds(previous=>previous.filter(seed=>seed.id!==id));handles.current.delete(id);setActive(paneLeaves(next)[Math.max(0,ids.indexOf(id)-1)]);}finally{closing.current=false;}
  };
  const transfer=async(sourceId:string,targetId:string,tab:MovingTab,collapseSource=false)=>{
    if(sourceId===targetId||transferring.current)return false;if(!paneLeaves(currentTree.current).includes(sourceId)||!paneLeaves(currentTree.current).includes(targetId))throw Error("目标窗格已关闭。");
    const source=handles.current.get(sourceId),target=handles.current.get(targetId);
    const finish=()=>{
      const current=handles.current.get(sourceId);
      const hasOtherTabs=current?.tabIds().some(id=>id!==tab)||current?.previews?.current?.ids().some(id=>typeof tab==="string"||id!==tab.previewId);
      if(collapseSource&&current&&!hasOtherTabs){
        setExpanded(undefined);
        setTree(previous=>removePane(previous,sourceId)??previous);
        setSeeds(previous=>previous.filter(seed=>seed.id!==sourceId));
        handles.current.delete(sourceId);
      }
      focus(targetId);
      return true;
    };
    if(typeof tab!=="string"){
      const from = source?.previews?.current, to = target?.previews?.current;
      if(closing.current || !from || !to) throw Error("请选择当前可用的目标窗格。");
      from.move(tab.previewId, to);
      return finish();
    }
    const sessionId=tab;if(!source?.tabIds().includes(sessionId)||!target)throw Error("原标签已变化，请从当前窗格重新移动。");
    transferring.current=true;setMoving(true);
    try{await source.flush();await target.flush();const restore=await source.detach(sessionId);try{await target.open(sessionId,false);return finish();}catch(error){try{await restore();focus(sourceId);}catch(recovery){throw Error((error as Error).message+"；原标签未恢复："+(recovery as Error).message);}throw error;}}
    finally{transferring.current=false;setMoving(false);}
  };
  const dropIntoPane=(payload:ExecutionTabDrag,id:string)=>{
    if(payload.scope!==scope)throw Error("标签不属于当前作品。");
    if(closing.current||runtime||("session_id" in payload&&payload.session_id===homeSessionId))return Promise.resolve(false);
    return transfer(payload.owner,id,draggedTab(payload),true);
  };
  const moveToSplit=async(sourceId:string,tab:MovingTab,direction:PaneDirection,anchorId=sourceId)=>{
    if(transferring.current || pendingMoves.current.size)return;
    const source=handles.current.get(sourceId);
    if(typeof tab==="string"){
      if(!source?.tabIds().includes(tab))throw Error("原标签已变化。");
      await source.flush();
    }else if(closing.current || !source?.previews?.current?.ids().includes(tab.previewId)){
      throw Error("原标签已变化。");
    }
    if(closing.current || transferring.current || pendingMoves.current.size)return;
    const paneIds = paneLeaves(currentTree.current);
    if(!paneIds.includes(sourceId)||!paneIds.includes(anchorId))throw Error("源窗格或目标窗格已关闭。");
    const next="pane-"+crypto.randomUUID();setExpanded(undefined);
    const promise=new Promise<void>((resolve,reject)=>pendingMoves.current.set(next,{tab,source:sourceId,resolve,reject}));
    setSeeds(previous=>[...previous,{id:next,initiallyEmpty:true,connectInitial:false}]);setTree(previous=>splitPane(previous,anchorId,next,direction));setActive(next);
    return promise;
  };
  const clearTabDrag = () => {
    draggingTab.current = undefined;
    setDropPreview(undefined);
  };
  const tabDropTarget = (event: React.DragEvent<HTMLDivElement>) => {
    const payload = draggingTab.current;
    const origin = (event.target as Element).closest<HTMLElement>(".execution-pane");
    const id = origin?.dataset.paneId;
    if (!payload || payload.scope !== scope || !event.dataTransfer.types.includes(executionTabMime)) return;
    if (!origin || !id || origin.parentElement !== event.currentTarget || runtime || closing.current || transferring.current || pendingMoves.current.size) return;
    const source = handles.current.get(payload.owner);
    const sessionIds = source?.tabIds() ?? [];
    const previewIds = source?.previews?.current?.ids() ?? [];
    const canMove = "session_id" in payload
      ? payload.session_id !== homeSessionId && sessionIds.includes(payload.session_id)
      : previewIds.includes(payload.preview_id);
    if (!canMove || (event.target as Element).closest(".codex-session-header, .execution-tab-strip")) return;
    const bounds = origin.getBoundingClientRect();
    const header = origin.querySelector(".codex-session-header, .execution-tab-strip");
    const bodyTop = header?.getBoundingClientRect().bottom ?? bounds.top;
    const direction = paneSplitEdge({x:bounds.left,y:bodyTop,width:bounds.width,height:bounds.bottom-bodyTop},event.clientX,event.clientY);
    const singleTab = sessionIds.length + previewIds.length === 1;
    if (direction && singleTab && (payload.owner === id || paneSiblingAtEdge(currentTree.current,id,direction) === payload.owner)) return;
    if (!direction && payload.owner === id) return;
    return {id,direction,payload,singleTab};
  };
  const moveDroppedTab = (event: React.DragEvent<HTMLDivElement>) => {
    const target = tabDropTarget(event);
    clearTabDrag();
    if (!target) return;
    event.preventDefault();
    const {payload,id,direction,singleTab} = target;
    const tab = draggedTab(payload);
    if (!direction) {
      void dropIntoPane(payload,id).catch(error=>notify(error.message));
    } else if (singleTab) {
      // 移动仅含此标签的整块窗格，保留编辑器、终端和窗格绑定。
      setExpanded(undefined);
      setTree(previous=>splitPane(removePane(previous,payload.owner)??previous,id,payload.owner,direction));
      focus(payload.owner);
    } else {
      void moveToSplit(payload.owner,tab,direction,id).catch(error=>notify(error.message));
    }
  };
  const previewMenu = (source: string, previewId: string, disabled = false): ContextMenuItem[] => {
    const handle = handles.current.get(source);
    const count = (handle?.tabIds().length ?? 0) + (handle?.previews?.current?.ids().length ?? 0);
    const tab = {previewId};
    const directions: {id: PaneDirection; label: string}[] = [
      {id:"right",label:"向右"}, {id:"left",label:"向左"}, {id:"down",label:"向下"}, {id:"up",label:"向上"},
    ];
    const targets = ids.filter(id => id !== source && handles.current.get(id)?.previews?.current);
    return [
      ...(count > 1 ? [{id:"move-split",label:"移动标签到分屏",icon:"split-right" as const,disabled:disabled||moving,
        children:directions.map(({id,label}) => ({id,label,action:() => moveToSplit(source,tab,id)}))}] : []),
      ...(targets.length ? [{id:"move-pane",label:"移动到已有窗格",disabled:disabled||moving,
        children:targets.map(id => ({id,label:"窗格 "+(ids.indexOf(id)+1)+" "+(handles.current.get(id)?.snapshot.title??"空窗格"),
          action:async() => {await transfer(source,id,tab);}}))}] : []),
    ];
  };
  const register=(id:string,handle:PaneHandle)=>{
    const old=handles.current.get(id);handles.current.set(id,handle);if(old?.snapshot.title!==handle.snapshot.title||old?.visibleSessionId!==handle.visibleSessionId||old?.pendingSessionId!==handle.pendingSessionId||old?.tabIds().join()!==handle.tabIds().join())redraw(value=>value+1);
    const pending=pendingMoves.current.get(id);if(pending){pendingMoves.current.delete(id);queueMicrotask(()=>void transfer(pending.source,id,pending.tab).then(pending.resolve,error=>{pending.reject(error);setTree(previous=>removePane(previous,id)??previous);setSeeds(previous=>previous.filter(seed=>seed.id!==id));focus(pending.source);}));}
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
  const beforeLeave=async(restoreFocus=true)=>{for(const id of ids){const handle=handles.current.get(id);if(!handle)continue;if(handle.hasUnsaved()){focus(id);await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));if(!await handle.canClose())return false;}await handle.flush();}if(restoreFocus)focus(active);return true;};
  useLayoutEffect(()=>{
    if(!beforeLeaveRef)return;
    beforeLeaveRef.current=()=>beforeLeave(false);
    return()=>{beforeLeaveRef.current=undefined;};
  });
  const revealed=useRef<SessionReveal>();
  useEffect(()=>{
    if(!revealSession||revealed.current===revealSession)return;
    revealed.current=revealSession;
    void select(active,revealSession.session_id,revealSession.connect??false,true).then(
      () => revealSession.handled(true),
      error => { notify((error as Error).message); revealSession.handled(false); },
    );
  },[revealSession]);
  const end=()=>{drag.current=undefined;};
  return <ExecutionPreviewHost.Provider value={previewHost}><div className="execution-pane-workspace" data-navigation-open={!!navigationTarget?.children.length} data-covered={!!runtime}>
    <div className="execution-pane-navigation" ref={setNavigationTarget}/>
    <div className="execution-pane-layout" ref={host} data-compact={compact} data-expanded={!!expanded} aria-busy={moving}
      onDragStart={event=>{
        const payload = readExecutionTabDrag(event.dataTransfer.getData(executionTabMime));
        if (payload?.scope === scope && handles.current.has(payload.owner)) draggingTab.current = payload;
      }}
      onDragEndCapture={clearTabDrag}
      onDragLeave={event=>{
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropPreview(undefined);
      }}
      onDragOver={event=>{
        if (!draggingTab.current) return;
        const target = tabDropTarget(event);
        if (target) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        }
        const id = target?.id, direction = target?.direction;
        setDropPreview(previous=>{
          if (!id || !direction) return undefined;
          return previous?.id === id && previous.direction === direction ? previous : {id,direction};
        });
      }}
      onDrop={moveDroppedTab}
      onKeyDownCapture={event=>{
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

        return <div className="execution-pane" key={seed.id} data-pane-id={seed.id} data-active={active===seed.id} data-window-origin={compact||!!expanded||box.x===0&&box.y===0} hidden={!shown} style={compact?undefined:expanded?{inset:0,width:"100%",height:"100%"}:{left:box.x+"%",top:box.y+"%",width:box.width+"%",height:box.height+"%"}} onPointerDownCapture={()=>setActive(seed.id)} onFocusCapture={()=>setActive(seed.id)}>
          {children({...seed,connectInitial:skipInitialConnect&&restored.seeds.some(original=>original.id===seed.id)?false:seed.connectInitial,active:active===seed.id,visible:shown&&!runtime,split:ids.length>1,expanded:expanded===seed.id,moving,targets:ids.filter(id=>id!==seed.id).map(id=>({id,title:handles.current.get(id)?.snapshot.title??"空窗格"})),navigationTarget,overlayTarget,covered:!!runtime,beforeLeave,register:handle=>register(seed.id,handle),assigned:sessionId=>[...handles.current.entries()].some(([id,handle])=>id!==seed.id&&ids.includes(id)&&handle.visibleSessionId===sessionId),select:(sessionId,connect)=>select(seed.id,sessionId,connect),onMove:(sessionId,direction)=>moveToSplit(seed.id,sessionId,direction),onMoveTo:async(sessionId,target)=>{await transfer(seed.id,target,sessionId);},onDrop:value=>dropIntoPane(value,seed.id),onExpand:()=>toggleExpand(seed.id),onSplit:direction=>void split(seed.id,direction).catch(error=>notify(error.message)),onEqualize:()=>{setExpanded(undefined);setTree(equalizePanes);},onClose:()=>void close(seed.id).catch(error=>notify(error.message)),onRuntime:open=>setRuntime(previous=>open?seed.id:previous===seed.id?undefined:previous),activate:()=>setActive(seed.id),previewDrag:{scope,owner:seed.id},previewMenu:(id,disabled)=>previewMenu(seed.id,id,disabled),chatDraftTargets})}
          {dropPreview?.id===seed.id&&<div className="execution-pane-drop-preview" data-direction={dropPreview.direction} aria-hidden="true"/>}
        </div>;
      })}
      {!compact&&!expanded&&geometry.dividers.map(({tree:branch,box,at})=>{const horizontal=branch.direction==="right";return <div key={branch.id} className="execution-pane-divider" role="separator" aria-label={horizontal?"调整左右窗格":"调整上下窗格"} aria-orientation={horizontal?"vertical":"horizontal"} aria-valuemin={15} aria-valuemax={85} aria-valuenow={Math.round(branch.ratio*100)} tabIndex={0} style={horizontal?{left:`calc(${at}% - 2px)`,top:box.y+"%",height:box.height+"%",width:4}:{top:`calc(${at}% - 2px)`,left:box.x+"%",width:box.width+"%",height:4}}
        onPointerDown={event=>{if(event.button!==0)return;event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);drag.current={id:branch.id,start:horizontal?event.clientX:event.clientY,extent:(horizontal?host.current!.clientWidth*box.width:host.current!.clientHeight*box.height)/100,ratio:branch.ratio};}}
        onPointerMove={event=>{const fixed=drag.current;if(fixed?.id===branch.id)setTree(previous=>sizePane(previous,branch.id,fixed.ratio+((horizontal?event.clientX:event.clientY)-fixed.start)/fixed.extent));}}
        onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onDoubleClick={()=>setTree(previous=>sizePane(previous,branch.id,.5))}
        onKeyDown={event=>{if(!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End"].includes(event.key))return;event.preventDefault();setTree(previous=>sizePane(previous,branch.id,event.key==="Home"?.15:event.key==="End"?.85:branch.ratio+(["ArrowLeft","ArrowUp"].includes(event.key)?-.05:.05)));}}/>;})}
      <ExecutionPreviewPortals/>
    </div>
    <div className="execution-pane-overlay" ref={setOverlayTarget}/>
  </div></ExecutionPreviewHost.Provider>;
}
