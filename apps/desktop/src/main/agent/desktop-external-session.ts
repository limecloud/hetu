import type {SessionSnapshot} from "../../agent-session-contract.ts";
import {ExternalAgentSession} from "./external-agent-session.ts";
import {CodexDesktopClient} from "./codex-desktop-client.ts";
import type {ExternalDesktopMethod} from "./codex-desktop-worker.ts";

type Options=ConstructorParameters<typeof ExternalAgentSession>[0];

/** 未启动时只读本地历史。连接后由原宿主持有协议、待答和唯一写入权。 */
export class DesktopExternalSession extends ExternalAgentSession {
  #client:CodexDesktopClient;
  #latest?:SessionSnapshot;
  #detached=false;
  get attached(){return this.#client.connected;}
  constructor(options:Options,runtime:{node:string;script:string}){
    super(options);
    const {emit,...launch}=options;
    this.#client=new CodexDesktopClient({...launch,client:launch.launch.client},runtime,event=>{
      if(event.type==="snapshot")this.#latest=event.snapshot;
      emit(event);
    },()=>{
      if(this.#detached||!this.#latest||this.#latest.state==="stopped")return;
      this.#latest={...this.#latest,state:"disconnected",crew_delivery_ready:undefined,error:"原引擎连接已中断，请重新接入会话。"};
      emit({type:"snapshot",snapshot:this.snapshot()});
    });
  }
  override snapshot(includeReplay=true):SessionSnapshot{
    if(!this.#latest)return super.snapshot(includeReplay);
    return structuredClone(this.#latest);
  }
  override hasAttentionRequest(id:string){return this.#latest?.terminal_request_ids?.includes(id)??false;}
  async #connect(create:boolean){
    if(this.#detached)throw Error("桌面控制权已释放。");
    if(!this.#client.connected){
      const current=await this.#client.connect(create);
      if(current)this.#latest=current;
    }
    if(this.#detached)throw Error("桌面控制权已释放。");
  }
  override async load(){
    await this.#connect(false);
    return this.#latest?this.snapshot():super.load();
  }
  async detach(){this.#detached=true;await this.#client.detach();}
  override async stop(){
    await this.#connect(false);
    if(!this.#client.connected)return this.snapshot();
    return this.#client.external("stop",[],()=>{});
  }
  #action<M extends ExternalDesktopMethod>(method:M){
    return async (...args:Parameters<ExternalAgentSession[M]>):Promise<Awaited<ReturnType<ExternalAgentSession[M]>>>=>{
      const values:unknown[]=[...args];
      let guard:()=>void|Promise<void>=()=>{};
      if(typeof values.at(-1)==="function")guard=values.pop() as typeof guard;
      if(method==="send"){
        const {dispatch_guard,...options}=(args as Parameters<ExternalAgentSession["send"]>)[2]??{};
        if(dispatch_guard)guard=dispatch_guard;
        values[2]=options;
      }
      if(!this.#client.connected&&this.#latest&&!this.#detached&&method!=="start"&&method!=="recover")
        throw Object.assign(Error("桌面连接已中断，请先重新接入会话。"),{notSent:true});
      await this.#connect(true);
      return this.#client.external(method,values,async()=>{
        if(this.#detached)throw Error("桌面控制权已释放。");
        await guard();
      });
    };
  }
  override start=this.#action("start");
  override rename=this.#action("rename");
  override updateDraft=this.#action("updateDraft");
  override insertDraft=this.#action("insertDraft");
  override attachContext=this.#action("attachContext");
  override removeContext=this.#action("removeContext");
  override send=this.#action("send");
  override command=this.#action("command");
  override commandOperation=this.#action("commandOperation");
  override attachmentRequest=this.#action("attachmentRequest");
  override requestExternal=this.#action("requestExternal");
  override portableRewind=this.#action("portableRewind");
  override respond=this.#action("respond");
  override interrupt=this.#action("interrupt");
  override recover=this.#action("recover");
  override recoverDelivery=this.#action("recoverDelivery");
  override readTools=this.#action("readTools");
  override reportedSkillPage=this.#action("reportedSkillPage");
  override sendCrewTask=this.#action("sendCrewTask");
  override sendCrewNote=this.#action("sendCrewNote");
  override crewReceipt=this.#action("crewReceipt");
  override stopCrewTask=this.#action("stopCrewTask");
  override releaseCrewResource=this.#action("releaseCrewResource");
  override chatQueue=this.#action("chatQueue");
}
