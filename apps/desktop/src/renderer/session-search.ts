import type {AgentEngine,AgentModel} from "../agent-session-contract.ts";

export const normalizeSearch=(value:string)=>value.normalize("NFKC").toLocaleLowerCase();
export const searchTerms=(query:string)=>normalizeSearch(query).split(/\s+/).filter(Boolean);
const graphemes=new Intl.Segmenter(undefined,{granularity:"grapheme"});
export function previewPrefix(text:string,limit:number){
  if(text.length<=limit)return text;
  return text.slice(0,graphemes.segment(text).containing(limit)?.index??limit);
}
export function matchPreview(value:string|undefined,terms:string[]){
  if(!value||!terms.length)return value;
  const text=normalizeSearch(value);
  const first=Math.min(...terms.map(term=>text.indexOf(term)).filter(index=>index>=0));
  if(!Number.isFinite(first)||first<=18)return value;
  const start=graphemes.segment(value).containing(first-18)?.index;
  return start?"…"+value.slice(start):value;
}
const modelIndex=new WeakMap<AgentModel[],string[]>();
// 保留相邻数字之间的版本分隔，避免把版本号拼成另一串数字。
function modelKey(value:string){
  return normalizeSearch(value).replace(/(?<=\d)[\s.:/_-]+(?=\d)/g,"\u0001").replace(/[\s.:/_-]+/g,"");
}
export function launchEngines(engines:AgentEngine[],selected:string,query:string){
  if(!engines.some(engine=>engine.available&&engine.id!=="shell"))return engines;
  const terms=searchTerms(query).map(modelKey).filter(Boolean);
  return engines.filter(engine=>engine.available||engine.id===selected||terms.length>0&&terms.every(term=>modelKey(engine.name+"\0"+engine.id).includes(term)));
}
export function searchModels(models:AgentModel[],query:string){
  const terms=searchTerms(query).map(modelKey).filter(Boolean);
  if(!terms.length)return models;
  let index=modelIndex.get(models);
  if(!index){
    index=models.map(model=>modelKey([model.name,model.id,model.description].join("\0")));
    modelIndex.set(models,index);
  }
  return models.filter((_,i)=>terms.every(term=>index[i].includes(term)));
}

export function composing(event:{isComposing:boolean;keyCode:number}){
  return event.isComposing||event.keyCode===229;
}
