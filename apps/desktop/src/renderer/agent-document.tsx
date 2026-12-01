import React,{useCallback,useEffect,useRef,useState} from "react";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {DocumentResultReference} from "../session-results.ts";
import {Documents} from "./documents.tsx";
import {Workbench,useWorkbench,type DocumentTools} from "./workbench.tsx";
import type {ContentEntry} from "./content-quick-open.tsx";
import type {WorkTextMatch} from "./work-text-search.tsx";

export type AgentDocumentRequest={request_id:string;work_ref:WorkRef;document_id?:string;reference?:DocumentResultReference};

/** 文稿标签复用作者工作面；宿主只接管标签和侧栏，不另建编辑或保存逻辑。 */
export function AgentDocument({work,entry,reference,active,notify,ai,reviewTask,onPin,onTitle,onTools,onDirty,onLoaded,onSaved,onOpenDocument}:{
  work:WorkRef;entry:ContentEntry;reference?:DocumentResultReference;active:boolean;notify(message:string):void;ai(object?:Record<string,unknown>):void;
  reviewTask?(id:string):void;
  onPin():void;onTitle(title:string):void;onTools(tools:DocumentTools|undefined):void;onDirty(value:boolean):Promise<void>;onLoaded(value:any):void;onSaved(value:any):void;
  onOpenDocument(id:string,match?:WorkTextMatch):Promise<void>;
}){
  const parent=useWorkbench(),[tools,setTools]=useState<DocumentTools>(),[inspector,setInspector]=useState(false),[focus,setFocus]=useState(false);
  const [searchTarget,setSearchTarget]=useState<HTMLDivElement|null>(null);
  const [sidebarLayer,setSidebarLayer]=useState(parent.sidebarLayer),[sidebarPanel,setSidebarPanel]=useState(parent.sidebarPanel);
  const handlers=useRef({onPin,onTitle,onTools,onDirty,onLoaded,onSaved});handlers.current={onPin,onTitle,onTools,onDirty,onLoaded,onSaved};
  useEffect(()=>{handlers.current.onTools(tools);},[tools]);
  useEffect(()=>()=>handlers.current.onTools(undefined),[]);
  const title=useCallback((tab:{title:string}|undefined)=>{if(tab)handlers.current.onTitle(tab.title);},[]);
  const pin=useCallback(()=>handlers.current.onPin(),[]);
  const dirty=useCallback((value:boolean)=>{if(value)handlers.current.onPin();return handlers.current.onDirty(value);},[]);
  const saved=useCallback((value:any)=>handlers.current.onSaved(value),[]);
  const loaded=useCallback((value:any)=>handlers.current.onLoaded(value),[]);
  return <Workbench.Provider value={{...parent,sidebarLayer,setSidebarLayer,sidebarPanel,setSidebarPanel,directoryTarget:null,searchTarget,inspector,setInspector,focus,setFocus,setDocumentTools:setTools,setDocumentTab:title,pinDocumentTab:pin}}>
    <div className="agent-document-host" data-focus={focus}>
      {!reference&&<header className="agent-document-actions" aria-label="文稿操作">
        <span className="save-state" role="status">{!tools?"正在读取…":tools.composing?"正在输入…":tools.busy?"正在保存…":tools.dirty?"有未保存修改":"修订已保存"}</span>
        <span/>
        <button type="button" disabled={!tools||tools.busy||tools.composing} onClick={()=>tools?.ai()}>让 AI 处理</button>
        <button type="button" className="primary" disabled={!tools?.dirty||tools.busy||tools.composing} onClick={()=>void tools?.save()}>保存修订</button>
      </header>}
      <div className="agent-document-body"><div ref={setSearchTarget} className="agent-document-search"/>
        <Documents work={work} documentId={entry.id} documentResult={reference} notify={notify} ai={ai} reviewTask={reviewTask}
          host={{active,initialRevisionId:reference?undefined:String(entry.revision),searchMatch:entry.searchMatch,dirty,loaded,saved,openDocument:onOpenDocument}}/>
      </div>
    </div>
  </Workbench.Provider>;
}
