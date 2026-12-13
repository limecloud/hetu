import React, { useEffect, useRef, useState } from "react";
import {createPortal} from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchOptions, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { LigaturesAddon } from "@xterm/addon-ligatures";
import { useContextMenu, agentPreferences,IconButton,SurfaceErrorBoundary,type ContextMenuItem } from "@hetu/workbench-ui";
import type { AgentSessionEvent,SessionSnapshot } from "../agent-session-contract.ts";
import { desktop } from "./bridge.ts";
import {useSessionView} from "./session-view.tsx";
import { readTerminalContext, repairTerminalScale, terminalContinuationOptions, type NativeTerminalContinuation, type TerminalContinuation } from "./terminal-renderer.ts";
import { terminalTheme } from "./terminal-theme.ts";
import { useEffectiveAppearance } from "./preferences.tsx";
import {TerminalStream,type TerminalSnapshotEvent} from "./terminal-stream.ts";
import {cleanPromptPaste} from "./prompt-paste.ts";
import {replayTerminal} from "../shared/terminal-replay.ts";
import {resetTerminalColors,restoreTerminalCheckpoint,type TerminalCheckpointCore} from "../shared/terminal-checkpoint.ts";
import {TerminalWorkSearch} from "./terminal-work-search.tsx";
import {terminalKeyInput} from "./terminal-keys.ts";
import {useExecutionRevealFocus} from "./agent-composer-focus.ts";
import {useAgentFork,type AgentForkClient} from "./agent-fork.tsx";
import {ContextPickerDialog} from "./agent-context-dialog.tsx";
import {forkableMessages} from "../shared/agent-fork.ts";
import {QuickCommandEditor} from "./terminal-quick-commands.tsx";
import {quickCommandInput, quickCommandsForWork, sameQuickCommand, terminalQuickCommands, terminalQuickCommandsKey, type AgentQuickPrompt} from "../shared/terminal-quick-commands.ts";
import "@xterm/xterm/css/xterm.css";
import {matchesShortcut} from "./workbench-shortcuts.ts";
import {terminalFileProvider,type TerminalFileLocation} from "./terminal-file-location.ts";
import {BotFileNavigation,TerminalFilePreview} from "./terminal-file-preview.tsx";
import {validBotHomePath} from "../shared/bot-home.ts";

type TerminalTarget = {session_id?: string; generation?: number};
export type TerminalTransport = {
  read(): Promise<SessionSnapshot>;
  readContinuation?(source:TerminalContinuation["source"]):Promise<NativeTerminalContinuation>;
  input(value: TerminalTarget & {data: string}): Promise<unknown>;
  resize(value: TerminalTarget & {cols: number; rows: number}): Promise<unknown>;
  clear(value: TerminalTarget): Promise<unknown>;
  reset(value: TerminalTarget): Promise<unknown>;
  subscribe(listener: (event: AgentSessionEvent | TerminalSnapshotEvent) => void): () => void;
};

// xterm 查找需要明确装饰色，匹配位置随查找结果事件更新。
const searchDecorations = {
  matchBackground: "#5c4a00",
  matchBorder: "#5c4a00",
  matchOverviewRuler: "#ffcc00",
  activeMatchBackground: "#c4580e",
  activeMatchBorder: "#ffcf6b",
  activeMatchColorOverviewRuler: "#ff9900",
};

const overSearchBudget=(query:string)=>query.length>2048||new TextEncoder().encode(query).length>2048;
function safeFind(search:(term:string,options?:ISearchOptions)=>boolean,term:string,options:ISearchOptions){
  try{
    return search(term,options);
  }catch(error){
    if(error instanceof Error&&/only accepts positive integers/i.test(error.message))return false;
    if(options.regex&&error instanceof SyntaxError){
      // 输入中的不完整正则用空查询清除上一条结果。
      return search("",options);
    }
    throw error;
  }
}

export function CodexTerminal(props:React.ComponentProps<typeof TerminalSurface>){
  return <SurfaceErrorBoundary resetKey={props.snapshot.session_id??"terminal"} active={props.visible!==false&&props.paneActive!==false&&!props.hidden} title="终端暂时无法显示"><TerminalSurface key={props.snapshot.session_id} {...props}/></SurfaceErrorBoundary>;
}

export function TerminalDraftActions({ready,busy,place,clear,notify}:{
  ready:boolean;busy:boolean;place():Promise<void>;clear():Promise<void>;notify(message:string):void;
}){
  const running=useRef(false);
  const [pending,setPending]=useState(false),[placed,setPlaced]=useState(false);
  const perform=async(insert:boolean)=>{
    if(running.current)return;
    running.current=true;
    setPending(true);
    try{
      if(insert){
        await place();
        setPlaced(true);
      }
      await clear();
    }catch(error){notify((error as Error).message);}
    finally{running.current=false;setPending(false);}
  };
  return <div className="agent-draft-bar">
    <span role="status">{placed?"草稿已放入终端":"终端草稿已就绪"}</span>
    {!placed&&<button disabled={busy||pending||!ready} type="button" onClick={()=>void perform(true)}>放入终端</button>}
    <button disabled={busy||pending} type="button" onClick={()=>void perform(false)}>清除草稿</button>
  </div>;
}
function TerminalSurface({ snapshot, preferences, notify,actions,paneActions,chatDraftTargets,onContinue,onQuickPrompt,quickPromptClient,toolbarTarget,transport,fork:forkClient,readOnly=false,hidden=false,noticeHandled=false,visible=true,paneActive=true }: { snapshot: SessionSnapshot; preferences: any; notify: (message: string) => void;actions?:React.ReactNode;paneActions?:ContextMenuItem[];chatDraftTargets?(readQuote:()=>string,sourceId?:string):ContextMenuItem[];onContinue?(value:TerminalContinuation):void;onQuickPrompt?(command:AgentQuickPrompt,check:()=>void):Promise<void>;quickPromptClient?:string;toolbarTarget?:HTMLElement|null;transport?:TerminalTransport;fork?:AgentForkClient;readOnly?:boolean;hidden?:boolean;noticeHandled?:boolean;visible?:boolean;paneActive?:boolean }) {
  const agentSession=useSessionView();
  const appearance = useEffectiveAppearance();
  const contextMenu = useContextMenu();
  const shown = visible && !hidden;
  const inputBlocked=useRef(readOnly);inputBlocked.current=readOnly||!shown;
  const display=useRef({visible:shown,generation:0});if(display.current.visible!==shown)display.current={visible:shown,generation:display.current.generation+1};
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>();
  const mounted = useRef(false);
  const [preview,setPreview]=useState<TerminalFileLocation>();
  const navigate=React.useContext(BotFileNavigation),fileNavigation=useRef(navigate);
  fileNavigation.current=navigate;
  useEffect(()=>{setPreview(undefined);},[shown,snapshot.generation]);
  const current = useRef(snapshot); current.current = snapshot;
  const continuationRequest=useRef(0);
  const preference = agentPreferences(preferences);
  const settings = useRef(preference); settings.current = preference;
  const quickCommands = useRef(terminalQuickCommands(preferences));
  quickCommands.current = terminalQuickCommands(preferences);
  const [quickCommandSource, setQuickCommandSource] = useState<{check(): Terminal}>();
  useEffect(() => setQuickCommandSource(undefined), [shown, snapshot.generation]);
  const search = useRef<SearchAddon>();
  const stream=useRef<TerminalStream>();
  const paste = async () => {
    if (inputBlocked.current) throw Error("当前终端仅可读取。");
    const active = terminal.current, output = stream.current;
    const displayGeneration = display.current.generation;
    const {session_id, generation} = current.current;
    const text = await desktop.paste();
    const latest = current.current;
    if (inputBlocked.current || displayGeneration !== display.current.generation ||
        !active || active !== terminal.current || output !== stream.current || !output?.acceptsInput ||
        !latest.terminal_connected || latest.state === "switching" || latest.surface !== "tui" ||
        latest.session_id !== session_id || latest.generation !== generation)
      throw Error("终端已切换或尚未核对，内容未粘贴。");
    if (new TextEncoder().encode(text).length > 60_000) throw Error("粘贴内容超过60KB，请使用固定资料引用。");
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))
      throw Error("剪贴板包含终端控制字符，内容未粘贴。");
    active.paste(text);
    active.focus();
  };
  const fitToContainer = useRef<() => void>();
  useExecutionRevealFocus(host,()=>{if(!inputBlocked.current)terminal.current?.focus();},visible&&!hidden,paneActive);
  const [streamError,setStreamError]=useState("");
  const [query, setQuery] = useState("");
  const searchWork=React.useContext(TerminalWorkSearch);
  const [searchOpen, setSearchOpen] = useState(false);
  const queryInput=useRef<HTMLInputElement>(null);
  const [caseSensitive,setCaseSensitive]=useState(false);
  const [regex,setRegex]=useState(false);
  const [searchResult,setSearchResult]=useState<ISearchResultChangeEvent>();
  const [rendering, setRendering] = useState("");
  const fork = useAgentFork(snapshot, forkClient);
  const [forkSource,setForkSource] = useState<{id:string;generation?:number}>();
  const lastReply = forkClient ? forkableMessages(snapshot).at(-1) : undefined;
  const canFork = !!lastReply?.id && !readOnly && visible && !hidden && !fork.busy && snapshot.terminal_fork_ready === true &&
    !snapshot.requests?.length && !snapshot.terminal_request_ids?.length && snapshot.thread_goal?.status !== "active";
  const closeFork = () => {
    setForkSource(undefined);
    requestAnimationFrame(() => { if (!inputBlocked.current) terminal.current?.focus(); });
  };
  const confirmFork = async () => {
    if (!canFork || !forkSource || lastReply?.id !== forkSource.id || snapshot.generation !== forkSource.generation)
      throw Error("原终端或最新回复已变化，请从当前终端重新分叉。");
    closeFork();
    await fork.run(forkSource.id);
  };
  const openSearch=()=>{setSearchOpen(true);requestAnimationFrame(()=>{queryInput.current?.focus();queryInput.current?.select();});};
  const closeSearch=()=>{search.current?.clearDecorations();setSearchResult(undefined);setSearchOpen(false);terminal.current?.focus();};
  const canChangeTerminal = () => {
    const active = current.current;
    return !inputBlocked.current && active.terminal_connected && active.surface === "tui" &&
      active.state !== "switching" && active.session_id === snapshot.session_id &&
      active.generation === snapshot.generation && stream.current?.acceptsInput === true;
  };
  const clear = async () => {
    if (!canChangeTerminal()) throw Error("原终端已变化，未清屏。");
    const output = stream.current!;
    const target = {session_id: snapshot.session_id, generation: snapshot.generation};
    if (transport) await transport.clear(target);
    else await agentSession("terminal_clear", {...(snapshot.work_ref ? {} : {scope: "library"}), ...target});
    if (stream.current !== output) return;
    await output.sync();
    if (stream.current !== output) return;
    terminal.current?.scrollToBottom();
    if (searchOpen) findMatch(query, false, true);
  };
  const reset = async () => {
    if (!canChangeTerminal()) throw Error("原终端已变化，未重置终端。");
    const target = {session_id: snapshot.session_id, generation: snapshot.generation};
    if (transport) await transport.reset(target);
    else await agentSession("terminal_reset", {...(snapshot.work_ref ? {} : {scope: "library"}), ...target});
  };
  const findMatch=(text:string,previous=false,incremental=false,options={caseSensitive,regex})=>{
    const addon=search.current;
    if(!addon)return;
    const searchTerm=(term:string,settings?:ISearchOptions)=>previous?addon.findPrevious(term,settings):addon.findNext(term,settings);
    const found=safeFind(searchTerm,overSearchBudget(text)?"":text,{...options,incremental,decorations:searchDecorations});
    if(!found)setSearchResult(text?{resultCount:0,resultIndex:-1}:undefined);
  };
  const focusOnHover=(event:React.PointerEvent)=>{
    if(event.pointerType!=="mouse"||!preference.terminal_focus_on_hover||snapshot.surface!=="tui"||!snapshot.terminal_connected||!stream.current?.acceptsInput||searchOpen||!document.hasFocus())return;
    if(document.querySelector('dialog[open], [role="alertdialog"], [role="dialog"][aria-modal="true"], [data-context-menu], .popover-menu[open], .codex-results-panel'))return;
    const active=document.activeElement;
    if(active instanceof HTMLElement&&!host.current?.contains(active)&&active.closest('input, textarea, select, [contenteditable="true"], [role="textbox"], [data-chat-keyboard-owner]'))return;
    terminal.current?.focus();
  };
  useEffect(() => {
    if (!host.current) return;
    // 断连及代次回读重建渲染时，不移走菜单、查找或另一窗格已经持有的焦点。
    const active=document.activeElement,otherOwner=active instanceof Element&&!host.current.contains(active)&&active.closest('.popover-menu,.codex-terminal-search,.agent-chat-input,input,textarea,select,[contenteditable="true"],[data-chat-keyboard-owner],[data-context-menu],dialog[open]');
    const restoreFocus=paneActive&&visible&&!hidden&&!otherOwner&&(!mounted.current||active===document.body||host.current.contains(active));
    mounted.current=true;
    host.current.dataset.terminalInputReady="false";
    host.current.dataset.terminalGeneration=String(snapshot.generation);
    const activate=(event:MouseEvent,url:string)=>{event.preventDefault();void agentSession("open_link",{url}).catch(error=>notify(error.message));};
    const instance = new Terminal({ allowProposedApi: true,disableStdin:true, convertEol: false, scrollback: settings.current.terminal_scrollback, screenReaderMode: true,minimumContrastRatio:4.5,macOptionIsMeta:false,macOptionClickForcesSelection:true,linkHandler:{activate} });
    terminal.current = instance;
    const bufferChange = instance.buffer.onBufferChange(buffer => { instance.options.scrollSensitivity = buffer.type === "alternate" ? settings.current.terminal_tui_scroll_sensitivity : settings.current.terminal_scroll_sensitivity; });
    const fit = new FitAddon(), find = new SearchAddon();
    search.current = find;
    instance.loadAddon(fit); instance.loadAddon(find);
    const searchResults=find.onDidChangeResults(setSearchResult);
    instance.loadAddon(new Unicode11Addon()); instance.unicode.activeVersion = "11";
    instance.loadAddon(new WebLinksAddon(activate));
    instance.registerLinkProvider(terminalFileProvider(instance,target=>{
      if(terminal.current!==instance||!display.current.visible)return;
      if(fileNavigation.current&&validBotHomePath(target.path)){
        void fileNavigation.current(target).catch(error=>notify(error.message));
      }else setPreview(target);
    }));
    instance.attachCustomKeyEventHandler(event => {
      if(event.isComposing)return true;
      const mac=/Mac/i.test(navigator.platform);
      if(event.type==="keydown"&&(matchesShortcut("terminal.top",event)||matchesShortcut("terminal.bottom",event))){event.preventDefault();if(matchesShortcut("terminal.top",event))instance.scrollToTop();else instance.scrollToBottom();return false;}
      if (event.type === "keydown" && matchesShortcut("terminal.find",event)) { event.preventDefault();openSearch(); return false; }
      if (event.type === "keydown" && matchesShortcut("terminal.copy",event) && instance.hasSelection()) {
        event.preventDefault();
        void desktop.copy(instance.getSelection()).catch(error => notify(error.message));
        return false;
      }
      if(event.type==="keydown"&&matchesShortcut("terminal.paste",event)){event.preventDefault();void paste().catch(error=>notify(error.message));return false;}
      const data=terminalKeyInput(event,mac);if(data!==undefined){event.preventDefault();instance.input(data,true);return false;}
      return true;
    });
    instance.open(host.current);
    let paints=0;
    const rendered=instance.onRender(()=>{if(host.current)host.current.dataset.terminalPaint=String(++paints);});
    if(restoreFocus)instance.focus();
    instance.parser.registerOscHandler(52, () => true);
    // The live PTY owns every program-status reply, including when this view is hidden.
    instance.parser.registerOscHandler(7501, () => true);
    const scope=snapshot.work_ref?{work_ref:snapshot.work_ref}:{scope:"library"};
    let replaying=false,hasReplayed=false;
    const output=new TerminalStream({read:()=>transport?transport.read():agentSession("get",{...scope,session_id:snapshot.session_id,terminal_recovery:true}),reset:async(replay,source)=>{
      replaying=hasReplayed=true;
      try{
        instance.reset();
        const target={
          resize:(cols:number,rows:number)=>instance.resize(cols,rows),
          write:(text:string)=>new Promise<void>(resolve=>instance.write(text,resolve)),
        };
        await target.write(resetTerminalColors);
        if(source.terminal_checkpoint&&source.terminal_output_end!==undefined){
          const core=(instance as unknown as {_core:TerminalCheckpointCore})._core;
          await restoreTerminalCheckpoint(source.terminal_checkpoint,replay,source.terminal_output_end,{...target,core});
          instance.refresh(0,instance.rows-1);
        }else await replayTerminal(replay,source.terminal_replay_sizes,target);
      }finally{replaying=false;}
    },write:data=>instance.write(data),flush:()=>new Promise(resolve=>instance.write("",resolve)),error:error=>setStreamError(error.message),inputStatus:ready=>{
      if(terminal.current!==instance)return;
      if(ready)setStreamError("");
      instance.options.disableStdin=inputBlocked.current||!ready||!current.current.terminal_connected||current.current.state==="switching";
      if(host.current){host.current.dataset.terminalInputReady=String(!instance.options.disableStdin);host.current.setAttribute("aria-busy",String(!ready));}
      if(!instance.options.disableStdin)resize();
    }});stream.current=output;
    let disposed=false;
    const input = instance.onData(data => {
      const active = current.current;
      if (inputBlocked.current||!output.acceptsInput || !active.terminal_connected || active.generation!==snapshot.generation || active.state==="switching") return;
      void (transport?transport.input({session_id:active.session_id,generation:active.generation,data}):agentSession("terminal_input", { ...(active.work_ref ? {} : { scope: "library" }), session_id: active.session_id, generation: active.generation, data })).catch(error => {
        const latest=current.current;
        if(disposed||terminal.current!==instance||inputBlocked.current||latest.session_id!==active.session_id||latest.generation!==active.generation||latest.surface==="gui"||latest.state==="switching")return;
        notify(error.message);
      });
    });
    const selection = instance.onSelectionChange(() => {
      if (display.current.visible && settings.current.terminal_copy_on_select && instance.hasSelection())
        void desktop.copy(instance.getSelection()).catch(error => notify(error.message));
    });
    const receive=(event:AgentSessionEvent|TerminalSnapshotEvent)=>{
      if(event.type==="terminal"&&event.session_id!==snapshot.session_id||event.type==="terminal_snapshot"&&event.snapshot.session_id!==snapshot.session_id)return;
      if (event.type === "terminal"||event.type==="terminal_snapshot") output.receive(event);
    };
    let lastSize:string|undefined;
    const resize = () => {
      if (disposed || replaying || !host.current?.clientHeight || !host.current.clientWidth) return;
      // 已开始回放后，先让解析器处理等待中的旧宽度输出，再适应当前容器。
      if (hasReplayed && !output.acceptsInput && current.current.terminal_connected) return;
      repairTerminalScale(instance); fit.fit();
      if (host.current) host.current.dataset.terminalMetrics = JSON.stringify({fontSize:instance.options.fontSize, cols:instance.cols, rows:instance.rows, dpr:devicePixelRatio});
      const active = current.current;
      const size=JSON.stringify([active.session_id,active.generation,instance.cols,instance.rows]);
      if (!disposed&&active.terminal_connected&&!inputBlocked.current&&active.state!=="switching"&&active.surface!=="gui"&&active.session_id===snapshot.session_id&&active.generation===snapshot.generation&&size!==lastSize){lastSize=size;void (transport?transport.resize({session_id:active.session_id,generation:active.generation,cols:instance.cols,rows:instance.rows}):agentSession("terminal_resize", { ...(active.work_ref ? {} : { scope: "library" }), session_id: active.session_id, generation: active.generation, cols: instance.cols, rows: instance.rows })).catch(error => {
        const latest=current.current;
        if(disposed||terminal.current!==instance||inputBlocked.current||latest.session_id!==active.session_id||latest.generation!==active.generation||latest.surface==="gui"||latest.state==="switching")return;
        lastSize=undefined;notify(error.message);
      });}
    };
    fitToContainer.current = resize;
    const unsubscribe=transport?transport.subscribe(receive):desktop.onAgentSession(receive);
    setStreamError("");void output.sync().catch(error=>{if(!disposed)setStreamError(error.message);});
    const observer = new ResizeObserver(resize); observer.observe(host.current);
    window.addEventListener("resize", resize);
    const scaleObserver = new MutationObserver(() => repairTerminalScale(instance));
    scaleObserver.observe(host.current, { subtree:true, attributes:true, attributeFilter:["width","height"] });
    const timer = requestAnimationFrame(resize);
    return () => { disposed=true;fitToContainer.current=undefined;output.dispose();cancelAnimationFrame(timer); observer.disconnect(); scaleObserver.disconnect(); bufferChange.dispose();rendered.dispose(); window.removeEventListener("resize", resize); unsubscribe(); input.dispose(); selection.dispose();searchResults.dispose();instance.dispose();terminal.current=undefined;stream.current=undefined;search.current=undefined; };
  }, [snapshot.session_id, snapshot.generation, snapshot.terminal_connected]);
  useEffect(()=>{
    if(searchOpen)findMatch(query,false,true);
  },[searchOpen,snapshot.session_id,snapshot.generation,snapshot.terminal_connected]);
  useEffect(()=>{
    const instance=terminal.current;if(!instance)return;
    instance.options.disableStdin=inputBlocked.current||!stream.current?.acceptsInput||!snapshot.terminal_connected||snapshot.state==="switching";
    if(host.current)host.current.dataset.terminalInputReady=String(!instance.options.disableStdin);
    if(!instance.options.disableStdin)fitToContainer.current?.();
  },[snapshot.state,snapshot.generation,snapshot.terminal_connected,readOnly,visible]);
  useEffect(() => {
    const instance = terminal.current; if (!instance) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const dark = preference.terminal_theme === "dark" || preference.terminal_theme === "system" && appearance === "dark";
    const theme=terminalTheme(dark?"dark":"light");
    host.current?.style.setProperty("--codex-terminal-background",theme.background!);
    host.current?.style.setProperty("--codex-terminal-foreground",theme.foreground!);
    host.current?.closest<HTMLElement>(".codex-terminal-shell")?.style.setProperty("--codex-terminal-background",theme.background!);
    instance.options = {
      fontFamily: preference.terminal_font_family || 'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Noto Sans Mono CJK SC", monospace',
      fontSize: preference.terminal_font_size, fontWeight: preference.terminal_font_weight as any, fontWeightBold: preference.terminal_bold_weight as any,
      lineHeight: preference.terminal_line_height, cursorStyle: preference.terminal_cursor as "block" | "bar" | "underline",cursorInactiveStyle:preference.terminal_cursor==="block"?"outline":preference.terminal_cursor as "bar"|"underline",
      cursorBlink: !reduced && preference.terminal_cursor_blink, scrollback: preference.terminal_scrollback,
      scrollSensitivity: instance.buffer.active.type === "alternate" ? preference.terminal_tui_scroll_sensitivity : preference.terminal_scroll_sensitivity, fastScrollSensitivity: preference.terminal_fast_scroll_sensitivity,
      scrollOnUserInput: preference.terminal_scroll_on_input,
      theme,
    };
    let webgl: WebglAddon | undefined;
    if (preference.terminal_gpu !== "off") {
      try { webgl = new WebglAddon(); instance.loadAddon(webgl); webgl.onContextLoss(() => { webgl?.dispose(); webgl = undefined; setRendering("图形加速不可用，已使用基础渲染，终端会话保持连接。"); }); }
      catch { setRendering("图形加速不可用，已使用基础渲染。"); }
    }
    let ligatures: LigaturesAddon | undefined;
    if (preference.terminal_ligatures === "on" || preference.terminal_ligatures === "auto" && /Fira|Cascadia|JetBrains/i.test(preference.terminal_font_family)) {
      try { ligatures = new LigaturesAddon(); instance.loadAddon(ligatures); } catch { setRendering("当前字体无法启用连字，已保留基本字符显示。"); }
    }
    fitToContainer.current?.();
    return () => { webgl?.dispose(); ligatures?.dispose(); };
  }, [JSON.stringify(preference), snapshot.generation, snapshot.terminal_connected, appearance]);
  const tools=<><IconButton icon="search" label="查找" aria-expanded={searchOpen} onClick={() => searchOpen?closeSearch():openSearch()}/>{actions}</>;
  const terminalMenu = (event: React.MouseEvent | React.KeyboardEvent) => {
    const instance = terminal.current;
    const opened = display.current.generation;
    const selection = instance?.getSelection() ?? "";
    const currentSource = () => instance?.element?.isConnected && instance === terminal.current &&
      display.current.visible && display.current.generation === opened &&
      current.current.session_id === snapshot.session_id && current.current.generation === snapshot.generation
      ? instance : undefined;
    const source = () => {
      const active = currentSource();
      if (!active) throw Error("原终端已变化，请重新打开菜单。");
      return active;
    };
    const shortcuts = quickCommandsForWork(quickCommands.current, snapshot.work_ref)
      .filter(command => command.action !== "agent-prompt" ||
        onQuickPrompt && (!quickPromptClient || command.client === quickPromptClient));
    const quickItems: ContextMenuItem[] = shortcuts.map(command => ({
      id: command.id,
      label: command.label,
      icon: command.action === "agent-prompt" ? "comment" : "play",
      shortcut: command.action === "agent-prompt" || command.append_enter ? undefined : "仅插入",
      disabled: command.action === "agent-prompt" ? inputBlocked.current : !canChangeTerminal(),
      action: async () => {
        source();
        const saved = quickCommands.current.find(row => row.id === command.id);
        if (!sameQuickCommand(saved, command))
          throw Error("终端或快捷命令已变化，请重新打开菜单。");
        if (command.action === "agent-prompt") {
          if (inputBlocked.current) throw Error("原终端已有操作，请稍后重新打开菜单。");
          await onQuickPrompt?.(command, source);
          return;
        }
        if (!canChangeTerminal()) throw Error("终端或快捷命令已变化，请重新打开菜单。");
        const target = {session_id: snapshot.session_id, generation: snapshot.generation, data: quickCommandInput(command)};
        if (transport) await transport.input(target);
        else await agentSession("terminal_input", {...(snapshot.work_ref ? {} : {scope:"library"}), ...target});
      },
    }));
    if (quickItems.length) quickItems.push({id:"quick-separator",separator:true});
    quickItems.push({id:"quick-add",label:"添加快捷命令…",icon:"plus",disabled:quickCommands.current.length>=128,
      action:()=>{source();setQuickCommandSource({check:source});}});
    const targets = selection.trim() ? chatDraftTargets?.(() => {
      source();
      const warn=()=>notify("终端引用中的隐藏字符已移除，请核对后发送。");
      const clean=cleanPromptPaste(selection,warn);
      if(!clean.trim())throw Error("终端选区没有可引用的文字。");
      let fenceLength = 3;
      for (const match of clean.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
      if (clean.length + fenceLength * 2 > 32_000) throw Error("终端选区过长，请缩小选区。");
      const fence = "`".repeat(fenceLength);
      const title = cleanPromptPaste(snapshot.title || "终端",warn).replace(/[\r\n]+/g, " ");
      const quote = [title, fence, clean.replace(/\r\n/g, "\n").trimEnd(), fence].join("\n");
      if (new TextEncoder().encode(quote).length > 32_000) throw Error("终端选区过长，请缩小选区。");
      return quote;
    }, snapshot.session_id) : undefined;
    contextMenu(event, "终端操作", [
      { id: "copy", label: "复制", disabled: !selection, action: () => { source(); return desktop.copy(selection); } },
      { id: "add-to-chat", label: "添加到聊天", disabled: !targets?.length, children: targets },
      { id: "select-all", label: "全选", action: () => source().selectAll() },
      { id: "paste", label: "粘贴", disabled: !canChangeTerminal(), action: () => { source(); return paste(); } },
      { id: "find", label: "查找", action: ()=>{if(selection)setQuery(selection);openSearch();} },
      ...(selection.trim()&&searchWork?[{id:"work-find",label:"在作品中查找",disabled:overSearchBudget(selection),action:()=>{source();searchWork(selection);}}]:[]),
      { id: "quick-commands", label: "快捷命令", icon:"play", children:quickItems },
      { id: "latest", label: "回到最新", action: () => terminal.current?.scrollToBottom() },
      { id: "copy-context", label: "复制上下文", action: async () => {
        const text = readTerminalContext(source());
        if (!text) throw Error("当前终端没有可复制的输出。");
        await desktop.copy(text);
        notify("已复制终端上下文。");
      } },
      ...(onContinue ? [{
        id: "continue-session",
        label: "在新会话中接续…",
        action: async () => {
          const {session_id,generation,thread_id}=snapshot;
          if (!session_id || generation===undefined) throw Error("原终端身份尚未就绪。");
          const fixed={session_id,generation,thread_id};
          const output=readTerminalContext(source());
          const ticket=++continuationRequest.current;
          const assertCurrent=()=>{
            source();
            const next=current.current;
            if(next.thread_id!==fixed.thread_id||next.work_ref?.workspace_id!==snapshot.work_ref?.workspace_id||
              next.work_ref?.kind!==snapshot.work_ref?.kind||next.work_ref?.object_id!==snapshot.work_ref?.object_id)
              throw Error("原会话或作品已变化，请重新选择接续内容。");
          };
          let native:NativeTerminalContinuation|undefined;
          if(["codex","claude-code","claude-agent-teams","pi","opencode","opencode2"].includes(snapshot.client)&&thread_id){
            try{
              const value=await (transport?transport.readContinuation?.(fixed):
                agentSession("terminal_continuation",{...fixed,...(snapshot.work_ref?{}:{scope:"library"})}));
              if(value?.thread_id===thread_id&&value.generation===generation)native=value;
            }catch{ /* 原生记录不可读时使用当前窗格的可读记录。 */ }
          }
          if(ticket!==continuationRequest.current)return;
          assertCurrent();
          const options=terminalContinuationOptions(snapshot,output,native);
          if (!options.length) throw Error("当前终端没有可接续的内容。");
          onContinue({options,source:fixed,title:snapshot.title,assertCurrent});
        },
      }] : []),
      ...(forkClient && snapshot.capabilities?.fork ? [{
        id:"fork", label:"分叉会话…", disabled:!canFork,
        action:()=>{if(lastReply?.id)setForkSource({id:lastReply.id,generation:snapshot.generation});},
      }] : []),
      ...(paneActions?.length ? [{id:"pane-separator", separator:true as const}, ...paneActions] : []),
      { id: "clear-separator", separator: true },
      { id: "clear", label: "清屏", disabled: !canChangeTerminal(), action: clear },
      { id: "reset", label: "重置终端", disabled: !canChangeTerminal(), action: reset },
    ], { onError: error => notify(error.message), onDismiss: () => currentSource()?.focus() });
  };
  return <div className="codex-terminal-shell" data-theme={preference.terminal_theme} hidden={hidden}>
    {shown&&preview&&<TerminalFilePreview target={preview} close={()=>{setPreview(undefined);requestAnimationFrame(()=>{if(display.current.visible)terminal.current?.focus();});}}/>}
    {toolbarTarget===undefined?<div className="codex-terminal-toolbar">{tools}</div>:toolbarTarget?createPortal(tools,toolbarTarget):null}
    {searchOpen && <div className="codex-terminal-search" role="search" aria-label="终端查找" onKeyDown={event=>{
      if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
      if(event.key==="Enter"||((event.metaKey||event.ctrlKey)&&!event.altKey&&event.key.toLowerCase()==="g")){event.preventDefault();event.stopPropagation();findMatch(query,event.shiftKey);}
      if(event.key==="Escape"){event.preventDefault();event.stopPropagation();closeSearch();}
    }}>
      <input ref={queryInput} aria-label="查找终端内容" value={query} onChange={event=>{setQuery(event.target.value);if(!(event.nativeEvent as InputEvent).isComposing)findMatch(event.target.value,false,true);}} onCompositionEnd={event=>findMatch(event.currentTarget.value,false,true)}/>
      <button type="button" aria-label="区分大小写" title="区分大小写" aria-pressed={caseSensitive} onClick={()=>{setCaseSensitive(!caseSensitive);findMatch(query,false,true,{caseSensitive:!caseSensitive,regex});}}>Aa</button>
      <button type="button" aria-label="正则表达式" title="正则表达式" aria-pressed={regex} onClick={()=>{setRegex(!regex);findMatch(query,false,true,{caseSensitive,regex:!regex});}}>.*</button>
      {overSearchBudget(query)?<span role="status">超过 2 KiB</span>:query&&searchResult&&<span role="status">{searchResult.resultCount===0?"未找到":searchResult.resultIndex===-1?`${searchResult.resultCount}+`:`${searchResult.resultIndex+1}/${searchResult.resultCount}`}</span>}
      <IconButton icon="chevron" label="上一个" className="terminal-search-previous" disabled={!query||overSearchBudget(query)} onClick={()=>findMatch(query,true)}/>
      <IconButton icon="chevron" label="下一个" disabled={!query||overSearchBudget(query)} onClick={()=>findMatch(query)}/>
      <IconButton icon="close" label="关闭查找" onClick={closeSearch}/>
    </div>}
    {rendering && <p className="codex-terminal-rendering" role="status">{rendering}</p>}
    {fork.notice}
    {quickCommandSource && shown && <QuickCommandEditor work={snapshot.work_ref} onClose={()=>{
      setQuickCommandSource(undefined);
      requestAnimationFrame(()=>{if(display.current.visible && !inputBlocked.current)terminal.current?.focus();});
    }} onSave={async row=>{
      quickCommandSource.check();
      const latest = await desktop.settings("get");
      quickCommandSource.check();
      const rows = terminalQuickCommands(latest.preferences);
      if (rows.some(saved=>saved.id===row.id)) return true;
      if (latest.journal?.status === "pending") throw Error("本机设置仍有待核对的保存操作。");
      await desktop.settings("update",{expected_revision:latest.revision,patch:{[terminalQuickCommandsKey]:[...rows,row]}});
      return true;
    }}/>}
    {forkSource && visible && !hidden && <ContextPickerDialog title="分叉会话" onClose={closeFork}>
      <p>从最新已完成的回复创建独立会话。</p>
      <button type="button" onClick={closeFork}>取消</button>
      <button type="button" disabled={!canFork || snapshot.generation !== forkSource.generation || lastReply?.id !== forkSource.id}
        onClick={()=>void confirmFork().catch(error=>notify(error.message))}>创建分叉</button>
    </ContextPickerDialog>}
    {streamError&&<p className="codex-terminal-rendering" role="alert">{streamError}<button onClick={()=>{setStreamError("");void stream.current?.sync().catch(error=>setStreamError(error.message));}}>重新读取终端</button></p>}
    {!noticeHandled&&!snapshot.terminal_connected&&snapshot.state!=="idle"&&<p className="codex-terminal-offline">{snapshot.state==="starting"?"正在连接终端…":snapshot.terminal_replay?"终端已断开，输出仅供回看。":"终端尚未连接。"}</p>}
    <div className="codex-terminal" ref={host} aria-label="会话终端" onPointerEnter={focusOnHover} onPasteCapture={event=>{event.preventDefault();event.stopPropagation();void paste().catch(error=>notify(error.message));}} onContextMenu={terminalMenu}
      onKeyDownCapture={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) terminalMenu(event);
      }}/>
  </div>;
}
