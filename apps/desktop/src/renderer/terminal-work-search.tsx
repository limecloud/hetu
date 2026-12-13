import React,{createContext,useLayoutEffect,useMemo,useRef} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {WorkTextSearch,type WorkTextMatch} from "./work-text-search.tsx";

export const TerminalWorkSearch=createContext<((query:string)=>void)|undefined>(undefined);

export function TerminalSearchResults({query,documents,open,close}:{query:string;documents:{document_id:string;title:string}[];open(match:WorkTextMatch):Promise<void>;close():void}){
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{const el=dialog.current!;el.showModal();return()=>el.close();},[]);
  const options=useMemo(()=>({query,caseSensitive:false,wholeWord:false,regex:false,segmented:false}),[query]);
  return <dialog ref={dialog} className="terminal-work-search" aria-label="在作品中查找" onCancel={close}>
    <header><strong>在作品中查找</strong><IconButton icon="close" label="关闭作品查找" onClick={close}/></header>
    <p dir="auto">{query}</p>
    <WorkTextSearch options={options} documents={documents} open={async match=>{await open(match);close();}}/>
  </dialog>;
}
