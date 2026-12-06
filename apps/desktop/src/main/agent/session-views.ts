import type {WorkRef} from "@hetu/plugin-sdk";

type Binding={view_id:string;view_generation:number;view_instance:string;session_id:string;scope:string;epoch:number};
const scopeKey=(work?:WorkRef)=>JSON.stringify(work?[work.workspace_id,work.kind,work.object_id]:["library"]);

/** 窗格只持有会话输入绑定；关闭视图不关闭执行端。 */
export class SessionViews {
  #bindings=new Map<string,Binding>();
  #owners=new Map<string,{instance:string;scope:string;epoch:number;retired:Set<string>}>();
  #queuedSends=new Map<string,Binding & {draft_version:number}>();
  #generation=0;
  begin(viewId:unknown,instance:unknown,work:WorkRef|undefined,epoch:number){
    if(typeof viewId!=="string"||!/^pane-[a-zA-Z0-9-]{1,80}$/.test(viewId))throw Error("会话窗格标识无效。");
    if(typeof instance!=="string"||!/^[a-zA-Z0-9-]{1,80}$/.test(instance))throw Error("会话视图实例无效。");
    const scope=scopeKey(work),owner=this.#owners.get(viewId);
    if(!owner||owner.scope!==scope||owner.epoch!==epoch){this.#releaseQueuedFor(viewId);this.#owners.set(viewId,{instance,scope,epoch,retired:new Set()});return;}
    if(owner.retired.has(instance))throw Error("原会话视图已被替换，旧请求未发送。");
    if(owner.instance!==instance){this.#releaseQueuedFor(viewId);owner.retired.add(owner.instance);owner.instance=instance;}
  }
  bind(viewId:unknown,sessionId:string,work:WorkRef|undefined,epoch:number,instance:string){
    const scope=scopeKey(work);
    const owner=this.#owners.get(String(viewId));
    if(!owner||owner.instance!==instance||owner.scope!==scope||owner.epoch!==epoch)throw Error("原会话视图已被替换，旧绑定未生效。");
    const current=this.#bindings.get(String(viewId));
    if(current&&current.scope===scope&&current.epoch===epoch&&current.session_id===sessionId&&current.view_instance===instance)return {view_id:viewId,view_generation:current.view_generation,view_instance:instance};
    for(const binding of this.#bindings.values())if(binding.epoch===epoch&&binding.scope===scope&&binding.session_id===sessionId&&binding.view_id!==viewId)throw Error("此会话已在另一窗格打开，请返回原窗格。");
    const binding={view_id:viewId as string,view_generation:++this.#generation,view_instance:instance,session_id:sessionId,scope,epoch};
    for (const [attempt, entry] of this.#queuedSends)
      if (entry.session_id===sessionId&&entry.scope===scope&&entry.epoch===epoch&&entry.view_id!==binding.view_id)
        this.#queuedSends.delete(attempt);
    this.#bindings.set(binding.view_id,binding);return {view_id:binding.view_id,view_generation:binding.view_generation,view_instance:instance};
  }
  assert(input:Record<string,unknown>,work:WorkRef|undefined,epoch:number){
    const binding=this.#bindings.get(String(input.view_id));
    if(!binding||binding.epoch!==epoch||binding.scope!==scopeKey(work)||binding.view_generation!==input.view_generation||binding.view_instance!==input.view_instance||binding.session_id!==input.session_id)throw Error("会话窗格已切换或关闭，旧请求未发送。");
  }
  read(viewId:unknown,work:WorkRef|undefined,epoch:number,instance?:unknown){const binding=this.#bindings.get(String(viewId)),owner=this.#owners.get(String(viewId));return binding&&binding.scope===scopeKey(work)&&binding.epoch===epoch&&(instance===undefined||instance===binding.view_instance&&instance===owner?.instance)?{view_id:binding.view_id,view_generation:binding.view_generation,view_instance:binding.view_instance,session_id:binding.session_id}:undefined;}
  prepareQueuedSend(input:Record<string,unknown>,work:WorkRef|undefined,epoch:number){
    this.assert(input,work,epoch);
    const binding=this.#bindings.get(String(input.view_id))!;
    const attempt=input.attempt_id, version=input.draft_version;
    if(typeof attempt!=="string"||!/^[a-f0-9-]{36}$/.test(attempt)||typeof version!=="number"||!Number.isSafeInteger(version)||version<0)
      throw Error("待发草稿缺少有效标识或版本。");
    const existing=this.#queuedSends.get(attempt);
    if(existing){this.assertQueuedSend(input,work,epoch);return;}
    this.#queuedSends.set(attempt,{...binding,draft_version:version});
  }
  assertQueuedSend(input:Record<string,unknown>,work:WorkRef|undefined,epoch:number){
    const entry=this.#queuedSends.get(String(input.attempt_id));
    const live=entry&&this.#bindings.get(entry.view_id);
    if(!entry||!live||entry.epoch!==epoch||entry.scope!==scopeKey(work)||entry.session_id!==input.session_id||
       entry.draft_version!==input.draft_version||live.view_instance!==entry.view_instance||live.epoch!==epoch||
       this.#owners.get(entry.view_id)?.instance!==entry.view_instance)
      throw Error("待发消息的原标签已关闭或会话已切换，原草稿已保留。");
  }
  releaseQueuedSend(input:Record<string,unknown>,work:WorkRef|undefined,epoch:number){
    const entry=this.#queuedSends.get(String(input.attempt_id));
    if(entry&&entry.scope===scopeKey(work)&&entry.epoch===epoch&&entry.session_id===input.session_id)
      this.#queuedSends.delete(String(input.attempt_id));
  }
  #releaseQueuedFor(viewId:string){
    for(const [attempt,entry] of this.#queuedSends)if(entry.view_id===viewId)this.#queuedSends.delete(attempt);
  }
  release(input:Record<string,unknown>){
    const binding=this.#bindings.get(String(input.view_id));
    if(binding&&binding.view_generation===input.view_generation&&binding.view_instance===input.view_instance){
      this.#releaseQueuedFor(binding.view_id);
      this.#bindings.delete(binding.view_id);
    }
  }
}
