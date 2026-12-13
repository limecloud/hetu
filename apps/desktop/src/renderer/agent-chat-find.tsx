import {matchesShortcut,shortcutLabel,useRuntimeShortcuts} from "./workbench-shortcuts.ts";
import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {setReaderHighlights} from "../../../../packages/workbench-ui/src/search-highlights.ts";
import type {AgentPromptInput} from "./agent-prompt-input.ts";
import type {withCrewMessages} from "../session-transcript.ts";

type FindView = {open: boolean; query: string};
const views = new Map<string, FindView>();
const excluded = "button,input,textarea,select,summary,header,details:not([open]),[hidden],[aria-hidden=true],.agent-context-list,[data-chat-find-ignore]";

/** 只搜索已加载的可见内容，Range高亮不改动React持有的文字节点。 */
function transcriptRanges(root: HTMLElement, query: string): Range[] {
  if (!query) return [];
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const ranges: Range[] = [];
  for (const row of root.querySelectorAll<HTMLElement>("[data-entry]")) {
    const groups = new Map<Element, Text[]>();
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text, parent = node.parentElement;
      if (!parent || parent.closest(excluded) || !parent.checkVisibility()) continue;
      const visible = document.createRange(); visible.selectNodeContents(node);
      if (!visible.getClientRects().length) continue;
      const block = parent.closest("p,pre,li,td,th,h1,h2,h3,h4,h5,h6,blockquote") ?? row;
      const nodes = groups.get(block) ?? []; nodes.push(node); groups.set(block, nodes);
    }
    for (const nodes of groups.values()) {
      const text = nodes.map(node => node.data).join("");
      let index = 0, offset = 0;
      for (const match of text.matchAll(expression)) {
        const start = match.index!, end = start + match[0].length;
        while (index < nodes.length - 1 && offset + nodes[index].length <= start) offset += nodes[index++].length;
        const range = document.createRange(); range.setStart(nodes[index], start - offset);
        while (index < nodes.length - 1 && offset + nodes[index].length < end) offset += nodes[index++].length;
        range.setEnd(nodes[index], end - offset); ranges.push(range);
      }
    }
  }
  return ranges;
}

export function useAgentChatFind({sessionKey, root, scroll, composer, onInspect,entries,start,end,showEntry}: {
  entries:ReturnType<typeof withCrewMessages>;
  start:number;end:number;showEntry(index:number):void;
  sessionKey: string;
  root: React.RefObject<HTMLDivElement>;
  scroll: React.RefObject<HTMLDivElement>;
  composer: React.RefObject<AgentPromptInput>;
  onInspect(): void;
}) {
  useRuntimeShortcuts();
  const [view, setView] = useState<FindView>(() => views.get(sessionKey) ?? {open: false, query: ""});
  const [status, setStatus] = useState({count: 0, index: -1});
  const bar = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), previousFocus = useRef<HTMLElement>();
  const matches = useRef<Range[]>([]), current = useRef(-1), owner = useRef({});
  const target=useRef<{key:string;reverse:boolean}>();
  const skipped=useRef(new Set<string>());
  const outside=React.useMemo(()=>{
    const before:number[]=[],after:number[]=[];
    const query=view.query.toLowerCase();
    if(view.open&&query)entries.forEach((entry,index)=>{
      if(index>=start&&index<end||entry.kind!=="message")return;
      if(entry.message.text.toLowerCase().includes(query))(index<start?before:after).push(index);
    });
    return {before,after};
  },[entries,start,end,view.open,view.query]);
  const partial=start>0||end<entries.length;
  const navigate=(reverse:boolean)=>{
    const first=reverse?outside.before:outside.after,second=reverse?outside.after:outside.before;
    const candidates=reverse?[...first].reverse().concat([...second].reverse()):first.concat(second);
    const index=candidates.find(i=>!skipped.current.has(entries[i].key));
    if(index===undefined)return false;
    target.current={key:entries[index].key,reverse};showEntry(index);return true;
  };
  useLayoutEffect(()=>{target.current=undefined;skipped.current.clear();},[sessionKey,view.query,view.open]);
  const inspect = useRef(onInspect); inspect.current = onInspect;
  useEffect(() => {
    views.delete(sessionKey); views.set(sessionKey, view);
    while (views.size > 50) views.delete(views.keys().next().value!);
  }, [sessionKey, view]);
  const open = () => {
    if (input.current) {input.current.focus(); input.current.select(); return;}
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    setView(value => ({...value, open: true}));
  };
  const close = () => {
    const active = document.activeElement, held = !active || active === document.body || !!bar.current?.contains(active);
    setView(value => ({...value, open: false}));
    if (!held) return;
    const previous = previousFocus.current;
    const target = previous?.isConnected && root.current?.contains(previous) && previous.checkVisibility() ? previous : composer.current;
    target?.focus({preventScroll: true}); previousFocus.current = undefined;
  };
  useLayoutEffect(() => {if (view.open) {input.current?.focus(); input.current?.select();}}, [view.open]);
  const reveal = (range: Range) => {
    const element = scroll.current; if (!element) return;
    const rect = range.getBoundingClientRect(), viewport = element.getBoundingClientRect();
    const top = Math.max(viewport.top, bar.current?.getBoundingClientRect().bottom ?? viewport.top) + 12;
    inspect.current();
    if (rect.top < top || rect.bottom > viewport.bottom - 12) element.scrollTop += rect.top - top;
  };
  const activate = (index: number, move: boolean) => {
    current.current = index;
    const active = matches.current[index];
    setReaderHighlights(owner.current, matches.current, active ? [active] : []);
    setStatus({count: matches.current.length, index});
    if (active && move) reveal(active);
  };
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!view.open || !element) {matches.current = []; current.current = -1; setReaderHighlights(owner.current); return;}
    let frame = 0, nextWindow = 0;
    const update = (initial = false) => {
      const previous = matches.current[current.current], node = previous?.startContainer, offset = previous?.startOffset;
      matches.current = transcriptRanges(element, view.query);
      const requested=target.current;
      if(requested){
        target.current=undefined;
        const rows=matches.current.map(range=>range.startContainer.parentElement?.closest<HTMLElement>("[data-entry]")?.dataset.entry);
        const found=requested.reverse?rows.lastIndexOf(requested.key):rows.indexOf(requested.key);
        if(found>=0){activate(found,true);return;}
        skipped.current.add(requested.key);
      }
      if(initial&&!matches.current.length&&partial){
        // 原文命中可能位于折叠内容中，逐帧跳过以便用户中断查找。
        nextWindow=requestAnimationFrame(()=>{if(!matches.current.length)navigate(requested?.reverse??true);});
      }
      let index = !initial && node ? matches.current.findIndex(range => range.startContainer === node && range.startOffset === offset) : -1;
      if (index < 0 && matches.current.length) {
        const viewport = element.getBoundingClientRect(), inset = Math.max(viewport.top, bar.current?.getBoundingClientRect().bottom ?? viewport.top);
        index = initial ? matches.current.findIndex(range => {const rect = range.getBoundingClientRect(); return rect.top >= inset && rect.bottom <= viewport.bottom;}) : Math.min(Math.max(0, current.current), matches.current.length - 1);
        if (index < 0) index = 0;
      }
      activate(index, initial && !!view.query);
    };
    update(true);
    const observer = new MutationObserver(() => {cancelAnimationFrame(frame); frame = requestAnimationFrame(() => update());});
    observer.observe(element, {subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["open", "hidden", "class", "style"]});
    return () => {observer.disconnect(); cancelAnimationFrame(frame); cancelAnimationFrame(nextWindow); setReaderHighlights(owner.current);};
  }, [view.open, view.query, sessionKey,start,end]);
  const step = (direction: number) => {
    const next=current.current+direction;
    if((next<0||next>=matches.current.length)&&navigate(direction<0))return;
    if(matches.current.length)activate((next+matches.current.length)%matches.current.length,true);
  };
  const onKeyDownCapture = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || document.querySelector("dialog[open]")) return;
    if (matchesShortcut("chat.find",event)) {event.preventDefault(); event.stopPropagation(); open();}
    else if (view.open && event.key === "Escape" && !root.current?.querySelector("details.popover-menu[open], [role=combobox][aria-expanded=true]")) {event.preventDefault(); event.stopPropagation(); close();}
  };
  return {
    onKeyDownCapture,
    button: <IconButton icon="search" label="查找会话" title={"查找会话 "+shortcutLabel("chat.find")} aria-expanded={view.open} onClick={open}/>,
    bar: view.open && <div ref={bar} className="agent-chat-find" role="search" aria-label="会话查找" onMouseDown={event => {if (!(event.target as Element).closest("button,input")) {event.preventDefault(); input.current?.focus();}}}>
      <input ref={input} type="text" maxLength={2000} aria-label="查找会话内容" placeholder="查找会话内容" value={view.query} onChange={event => setView(value => ({...value, query: event.target.value}))} onKeyDown={event => {if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {event.preventDefault(); step(event.shiftKey ? -1 : 1);}}}/>
      <span role="status" aria-live="polite">{view.query&&partial?"当前窗口 ":""}{view.query && !status.count ? "无结果" : `${status.index + 1}/${status.count}`}</span>
      <span className="agent-chat-find-divider" aria-hidden="true"/>
      <IconButton icon="chevron" className="icon-button agent-chat-find-previous" label="上一处匹配" disabled={!status.count} onClick={() => step(-1)}/>
      <IconButton icon="chevron" className="icon-button agent-chat-find-next" label="下一处匹配" disabled={!status.count} onClick={() => step(1)}/>
      <span className="agent-chat-find-divider" aria-hidden="true"/>
      <IconButton icon="close" label="关闭会话查找" onClick={close}/>
    </div>,
  };
}
