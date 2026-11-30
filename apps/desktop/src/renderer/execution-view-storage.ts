import {viewStorage} from "./view-storage.ts";

/** 独立应用的执行视图状态；作品与会话事实仍由各自Owner保存。 */
export const executionViewStorage={
  getItem(key:string){try{return localStorage.getItem(key)??viewStorage.getItem(key);}catch{return viewStorage.getItem(key);}},
  setItem(key:string,value:string){viewStorage.setItem(key,value);try{localStorage.setItem(key,value);}catch{/* 私密窗口不可持久化时，仍保留当前视图。 */}window.dispatchEvent(new CustomEvent("hetu:execution-view",{detail:{key}}));},
  subscribe(key:string,listener:()=>void){const changed=(event:Event)=>{if(event instanceof StorageEvent?event.key===key:(event as CustomEvent).detail?.key===key)listener();};window.addEventListener("storage",changed);window.addEventListener("hetu:execution-view",changed);return()=>{window.removeEventListener("storage",changed);window.removeEventListener("hetu:execution-view",changed);};},
};
