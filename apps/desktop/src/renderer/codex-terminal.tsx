import React, { useEffect, useRef, useState } from "react";
import {createPortal} from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { LigaturesAddon } from "@xterm/addon-ligatures";
import { useContextMenu, agentPreferences,IconButton,SurfaceErrorBoundary } from "@hetu/workbench-ui";
import type { AgentSessionEvent,SessionSnapshot } from "../agent-session-contract.ts";
import { desktop } from "./bridge.ts";
import {useSessionView} from "./session-view.tsx";
import { repairTerminalScale } from "./terminal-renderer.ts";
import { terminalTheme } from "./terminal-theme.ts";
import { useEffectiveAppearance } from "./preferences.tsx";
import {TerminalStream,type TerminalSnapshotEvent} from "./terminal-stream.ts";
import {terminalKeyInput} from "./terminal-keys.ts";
import {useExecutionRevealFocus} from "./agent-composer-focus.ts";
import "@xterm/xterm/css/xterm.css";
import {matchesShortcut} from "./workbench-shortcuts.ts";

export type TerminalTransport={read():Promise<SessionSnapshot>;input(value:{session_id?:string;generation?:number;data:string}):Promise<unknown>;resize(value:{session_id?:string;generation?:number;cols:number;rows:number}):Promise<unknown>;subscribe(listener:(event:AgentSessionEvent|TerminalSnapshotEvent)=>void):()=>void};

export function CodexTerminal(props:React.ComponentProps<typeof TerminalSurface>){
  return <SurfaceErrorBoundary resetKey={props.snapshot.session_id??"terminal"} active={props.visible!==false&&props.paneActive!==false&&!props.hidden} title="终端暂时无法显示"><TerminalSurface {...props}/></SurfaceErrorBoundary>;
}
function TerminalSurface({ snapshot, preferences, notify,actions,toolbarTarget,transport,readOnly=false,hidden=false,noticeHandled=false,visible=true,paneActive=true }: { snapshot: SessionSnapshot; preferences: any; notify: (message: string) => void;actions?:React.ReactNode;toolbarTarget?:HTMLElement|null;transport?:TerminalTransport;readOnly?:boolean;hidden?:boolean;noticeHandled?:boolean;visible?:boolean;paneActive?:boolean }) {
  const agentSession=useSessionView();
  const appearance = useEffectiveAppearance();
  const contextMenu = useContextMenu();
  const inputBlocked=useRef(readOnly);inputBlocked.current=readOnly||!visible;
  const display=useRef({visible,generation:0});if(display.current.visible!==visible)display.current={visible,generation:display.current.generation+1};
  const paste = async () => {if(inputBlocked.current)throw Error("当前终端仅可读取。"); const active=terminal.current,shown=display.current.generation;const output=stream.current;const text = await desktop.paste(); if (new TextEncoder().encode(text).length > 60_000) throw new Error("粘贴内容超过60KB，请使用固定资料引用。");if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))throw Error("剪贴板包含终端控制字符，内容未粘贴。"); if(inputBlocked.current||shown!==display.current.generation||!active||active!==terminal.current||output!==stream.current||!output?.acceptsInput)throw Error("终端已切换或尚未核对，内容未粘贴。");active.paste(text); active.focus(); };
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>();
  const mounted = useRef(false);
  const current = useRef(snapshot); current.current = snapshot;
  const preference = agentPreferences(preferences);
  const settings = useRef(preference); settings.current = preference;
  const search = useRef<SearchAddon>();
  const stream=useRef<TerminalStream>();
  useExecutionRevealFocus(host,()=>{if(!inputBlocked.current)terminal.current?.focus();},visible&&!hidden,paneActive);
  const [streamError,setStreamError]=useState("");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const queryInput=useRef<HTMLInputElement>(null);
  const [searchFound,setSearchFound]=useState<boolean>();
  const [rendering, setRendering] = useState("");
  const openSearch=()=>{setSearchOpen(true);requestAnimationFrame(()=>{queryInput.current?.focus();queryInput.current?.select();});};
  const closeSearch=()=>{setSearchOpen(false);terminal.current?.focus();};
  const findMatch=(text:string,previous=false,incremental=false)=>{
    const found=previous?search.current?.findPrevious(text):search.current?.findNext(text,{incremental});
    setSearchFound(text?found:undefined);
  };
  const focusOnHover=(event:React.PointerEvent)=>{
    if(event.pointerType!=="mouse"||!preference.terminal_focus_on_hover||snapshot.surface!=="tui"||!snapshot.terminal_connected||!stream.current?.acceptsInput||searchOpen||!document.hasFocus())return;
    if(document.querySelector('dialog[open], [role="alertdialog"], [role="dialog"][aria-modal="true"], [data-context-menu], .popover-menu[open], .codex-results-panel'))return;
    const active=document.activeElement;
    if(active instanceof HTMLElement&&!host.current?.contains(active)&&active.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'))return;
    terminal.current?.focus();
  };
  useEffect(() => {
    if (!host.current) return;
    // 断连及代次回读重建渲染时，不移走菜单、查找或另一窗格已经持有的焦点。
    const active=document.activeElement,otherOwner=active instanceof Element&&!host.current.contains(active)&&active.closest('.popover-menu,.codex-terminal-search,.agent-chat-input,input,textarea,select,[contenteditable="true"],[data-context-menu],dialog[open]');
    const restoreFocus=visible&&!hidden&&!otherOwner&&(!mounted.current||active===document.body||host.current.contains(active));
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
    instance.loadAddon(new Unicode11Addon()); instance.unicode.activeVersion = "11";
    instance.loadAddon(new WebLinksAddon(activate));
    instance.attachCustomKeyEventHandler(event => {
      if(event.isComposing)return true;
      const mac=/Mac/i.test(navigator.platform);
      if(event.type==="keydown"&&(matchesShortcut("terminal.top",event)||matchesShortcut("terminal.bottom",event))){event.preventDefault();if(matchesShortcut("terminal.top",event))instance.scrollToTop();else instance.scrollToBottom();return false;}
      if (event.type === "keydown" && matchesShortcut("terminal.find",event)) { event.preventDefault();openSearch(); return false; }
      if (event.type === "keydown" && matchesShortcut("terminal.copy",event) && instance.hasSelection()) { event.preventDefault();void navigator.clipboard.writeText(instance.getSelection()).catch(error => notify(error.message)); return false; }
      if(event.type==="keydown"&&matchesShortcut("terminal.paste",event)){event.preventDefault();void paste().catch(error=>notify(error.message));return false;}
      const data=terminalKeyInput(event,mac);if(data!==undefined){event.preventDefault();instance.input(data,true);return false;}
      return true;
    });
    instance.open(host.current);
    let paints=0;
    const rendered=instance.onRender(()=>{if(host.current)host.current.dataset.terminalPaint=String(++paints);});
    if(restoreFocus)instance.focus();
    instance.parser.registerOscHandler(52, () => true);
    const scope=snapshot.work_ref?{work_ref:snapshot.work_ref}:{scope:"library"};
    const output=new TerminalStream({read:()=>transport?transport.read():agentSession("get",{...scope,session_id:snapshot.session_id}),reset:replay=>new Promise(resolve=>{instance.reset();instance.write(replay,resolve);}),write:data=>instance.write(data),error:error=>setStreamError(error.message),inputStatus:ready=>{
      if(terminal.current!==instance)return;
      instance.options.disableStdin=inputBlocked.current||!ready||!current.current.terminal_connected||current.current.state==="switching";
      if(host.current){host.current.dataset.terminalInputReady=String(!instance.options.disableStdin);host.current.setAttribute("aria-busy",String(!ready));}
      if(!instance.options.disableStdin)window.dispatchEvent(new Event("resize"));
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
      if (settings.current.terminal_copy_on_select && instance.hasSelection()) void navigator.clipboard.writeText(instance.getSelection()).catch(error => notify(error.message));
    });
    const receive=(event:AgentSessionEvent|TerminalSnapshotEvent)=>{
      if (event.type === "terminal"||event.type==="terminal_snapshot") output.receive(event);
    };
    const unsubscribe=transport?transport.subscribe(receive):desktop.onAgentSession(receive);
    setStreamError("");void output.sync().catch(error=>setStreamError(error.message));
    let lastSize:string|undefined;
    const resize = () => {
      if (!host.current?.clientHeight || !host.current.clientWidth) return;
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
    const observer = new ResizeObserver(resize); observer.observe(host.current);
    window.addEventListener("resize", resize);
    const scaleObserver = new MutationObserver(() => repairTerminalScale(instance));
    scaleObserver.observe(host.current, { subtree:true, attributes:true, attributeFilter:["width","height"] });
    const timer = requestAnimationFrame(resize);
    return () => { disposed=true;output.dispose();cancelAnimationFrame(timer); observer.disconnect(); scaleObserver.disconnect(); bufferChange.dispose();rendered.dispose(); window.removeEventListener("resize", resize); unsubscribe(); input.dispose(); selection.dispose(); instance.dispose(); terminal.current = undefined;stream.current=undefined; };
  }, [snapshot.session_id, snapshot.generation, snapshot.terminal_connected]);
  useEffect(()=>{
    const instance=terminal.current;if(!instance)return;
    instance.options.disableStdin=inputBlocked.current||!stream.current?.acceptsInput||!snapshot.terminal_connected||snapshot.state==="switching";
    if(host.current)host.current.dataset.terminalInputReady=String(!instance.options.disableStdin);
    if(!instance.options.disableStdin)window.dispatchEvent(new Event("resize"));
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
    window.dispatchEvent(new Event("resize"));
    return () => { webgl?.dispose(); ligatures?.dispose(); };
  }, [JSON.stringify(preference), snapshot.generation, snapshot.terminal_connected, appearance]);
  const tools=<><IconButton icon="search" label="查找" aria-expanded={searchOpen} onClick={() => searchOpen?closeSearch():openSearch()}/>{actions}</>;
  return <div className="codex-terminal-shell" data-theme={preference.terminal_theme} hidden={hidden}>
    {toolbarTarget===undefined?<div className="codex-terminal-toolbar">{tools}</div>:toolbarTarget?createPortal(tools,toolbarTarget):null}
    {searchOpen && <div className="codex-terminal-search" role="search" aria-label="终端查找" onKeyDown={event=>{
      if(event.nativeEvent.isComposing)return;
      if(event.key==="Enter"){event.preventDefault();event.stopPropagation();findMatch(query,event.shiftKey);}
      if(event.key==="Escape"){event.preventDefault();event.stopPropagation();closeSearch();}
    }}><input ref={queryInput} aria-label="查找终端内容" value={query} onChange={event=>{setQuery(event.target.value);if(!(event.nativeEvent as InputEvent).isComposing)findMatch(event.target.value,false,true);}} onCompositionEnd={event=>findMatch(event.currentTarget.value,false,true)}/>{query&&searchFound===false&&<span role="status">未找到</span>}<button disabled={!query} onClick={()=>findMatch(query,true)}>上一个</button><button disabled={!query} onClick={()=>findMatch(query)}>下一个</button><button onClick={closeSearch}>关闭查找</button></div>}
    {rendering && <p className="codex-terminal-rendering" role="status">{rendering}</p>}
    {streamError&&<p className="codex-terminal-rendering" role="alert">{streamError}<button onClick={()=>{setStreamError("");void stream.current?.sync().catch(error=>setStreamError(error.message));}}>重新读取终端</button></p>}
    {!noticeHandled&&!snapshot.terminal_connected&&snapshot.state!=="idle"&&<p className="codex-terminal-offline">{snapshot.state==="starting"?"正在连接终端…":snapshot.terminal_replay?"终端已断开，输出仅供回看。":"终端尚未连接。"}</p>}
    <div className="codex-terminal" ref={host} aria-label="会话终端" onPointerEnter={focusOnHover} onPasteCapture={event=>{event.preventDefault();event.stopPropagation();void paste().catch(error=>notify(error.message));}} onContextMenu={event => contextMenu(event, "终端操作", [
      { id: "copy", label: "复制", disabled: !terminal.current?.hasSelection(), action: async () => { await navigator.clipboard.writeText(terminal.current?.getSelection() ?? ""); } },
      { id: "paste", label: "粘贴", disabled: !snapshot.terminal_connected, action: paste },
      { id: "select-all", label: "全选", action: () => terminal.current?.selectAll() },
      { id: "find", label: "查找", action: openSearch },
      { id: "latest", label: "回到最新", action: () => terminal.current?.scrollToBottom() },
    ], { onError: error => notify(error.message), onDismiss: () => terminal.current?.focus() })}/>
  </div>;
}
