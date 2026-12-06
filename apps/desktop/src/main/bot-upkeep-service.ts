import {upkeepDue,upkeepSlot} from "../shared/bot-upkeep-schedule.ts";
import {lookDue,lookDefaults,type BotLookAround} from "../shared/bot-look-around.ts";
import type {BotRunNotice} from "../shared/bot-notifications.ts";

type BotRow={bot_ref:{bot_id:string;revision:number;sha256:string};bot:{status:string;config:{execution:{provider_id:string};memory_upkeep?:{enabled:boolean;every:"night"|"week";since_ms?:number};look_around?:BotLookAround}}};
type Options={list():Promise<BotRow[]>;request(input:Record<string,any>):Promise<any>;now?():number;changed?(botId:string):void;failure?(notice:BotRunNotice):Promise<void>;kind?:"look-around"};
const ended=(run:any)=>["succeeded","failed","stopped"].includes(run.phase);

/** 唤醒只推进Core已保存的单轮运行；未知请求仅读原回执，不创建推理循环。 */
export class BotUpkeepService{
 #timer?:ReturnType<typeof setInterval>;
 #pending=new Map<string,Promise<any>>();
 #watchers=new Map<string,ReturnType<typeof setTimeout>>();
 #signals=new Map<string,string>();
 #stopped=false;
 #sleeping=false;
 private options:Options;
 constructor(options:Options){this.options=options;}
 start(){if(this.#timer||this.#stopped)return;this.#timer=setInterval(()=>{void this.tick().catch(()=>{});},60000);this.#timer.unref?.();void this.tick().catch(()=>{});}
 async close(){this.#stopped=true;if(this.#timer)clearInterval(this.#timer);for(const timer of this.#watchers.values())clearTimeout(timer);this.#watchers.clear();await Promise.allSettled(this.#pending.values());}
 async suspend(){this.#sleeping=true;await Promise.allSettled(this.#pending.values());const rows=await this.options.list();for(const row of rows){try{await this.#one(row.bot_ref.bot_id,()=>this.#stop(row.bot_ref.bot_id,true));}catch{}}}
 resume(){this.#sleeping=false;if(!this.#stopped)void this.tick().catch(()=>{});}
 #now(){return this.options.now?.()??Date.now();}
 #notify(botId:string,state:any){const key=JSON.stringify([state.active_run_id,state.run?.run_ref,state.bot_ref,state.error,state.retry_after_ms,state.last_run_id]);if(this.#signals.get(botId)===key)return;this.#signals.set(botId,key);this.options.changed?.(botId);}
 async #publishFailure(botId:string,state:any){
  const run=state.run;
  const kind=this.#looking?"look-around":"memory-upkeep";
  if(this.#stopped||this.#sleeping||state.active_run_id||state.recovery_only||!run?.execution_stopped||
    run.kind!==kind||run.phase!=="failed"||run.bot_ref?.bot_id!==botId||
    run.run_ref?.run_id!==state.last_run_id||
    (run.failure_notice!=="first_failure"&&run.failure_notice!=="turned_off"))return;
  await this.options.failure?.({bot_id:botId,run_id:state.last_run_id,kind,notice:run.failure_notice})
    .catch(()=>{/* 通知读取或投递失败不会阻断原计划。 */});
 }
 #one<T>(botId:string,run:()=>Promise<T>):Promise<T>{const existing=this.#pending.get(botId);if(existing)return existing;const pending=run();this.#pending.set(botId,pending);return pending.finally(()=>{if(this.#pending.get(botId)===pending)this.#pending.delete(botId);});}
 get #looking(){return this.options.kind==="look-around";}
 read(botId:string){return this.options.request({method:this.#looking?"look_read":"memory_upkeep_read",bot_id:botId});}
 #prepare(row:BotRow,slot:number,key:string,manual=false){return this.options.request({method:this.#looking?"look_prepare":"memory_upkeep_prepare",expected_ref:row.bot_ref,slot_ms:slot,...(manual?{manual:true}:{}),...(this.#looking?{utc_offset_minutes:-new Date(this.#now()).getTimezoneOffset()}:{}),operation_key:key});}
 async manual(botId:string,operationKey:string){
  if(this.#stopped||this.#sleeping)throw Error("本机计划暂不可运行。");
  return this.#one(botId,async()=>{
   const row=(await this.options.list()).find(row=>row.bot_ref.bot_id===botId);if(!row)throw Error("原Bot不在当前目录中。");
   const state=await this.read(botId);if(state.active_run_id)throw Error("原记忆运行尚未结束，请先查询或停止。");
   await this.#prepare(row,this.#looking?this.#now():upkeepSlot(this.#now()),operationKey,true);
   const result=await this.read(botId);this.#watch(botId,result);this.#notify(botId,result);return result;
  });
 }
 async stop(botId:string){await this.#pending.get(botId)?.catch(()=>{});return this.#one(botId,()=>this.#stop(botId));}
 #watch(botId:string,state:any,delay=1000){
  if(this.#stopped||this.#sleeping||!state.active_run_id||this.#watchers.has(botId))return;
  const timer=setTimeout(()=>{this.#watchers.delete(botId);if(this.#stopped||this.#sleeping)return;void this.#one(botId,async()=>{
   const current=await this.#drive(botId);this.#watch(botId,current);this.#notify(botId,current);await this.#publishFailure(botId,current);
  }).catch(()=>{this.#watch(botId,state,15000);});},delay);timer.unref?.();this.#watchers.set(botId,timer);
 }
 async #stop(botId:string,sleep=false){const state=await this.read(botId),run=state.run;if(!state.active_run_id||!run||run.execution_stopped)return state;
  await this.options.request({method:this.#looking?"look_run_stop":"memory_run_stop",bot_id:botId,expected_run_ref:run.run_ref,...(this.#looking&&sleep?{reason:"sleep"}:{}),operation_key:run.run_ref.run_id+"-stop-"+run.run_ref.revision});const result=await this.read(botId);this.#notify(botId,result);return result;
 }
 async tick(){if(this.#stopped||this.#sleeping)return;const rows=await this.options.list();for(const row of rows){
  if(this.#stopped||this.#sleeping)return;
  try{await this.#one(row.bot_ref.bot_id,async()=>{
   let state=await this.read(row.bot_ref.bot_id);
   if(state.active_run_id){state=await this.#drive(row.bot_ref.bot_id);this.#watch(row.bot_ref.bot_id,state);this.#notify(row.bot_ref.bot_id,state);await this.#publishFailure(row.bot_ref.bot_id,state);return;}
   await this.#publishFailure(row.bot_ref.bot_id,state);
   if(row.bot.config.execution.provider_id!=="codex"||row.bot.status!=="active"||state.turned_off||state.execution_allowed===false)return;
   const now=this.#now();let slot:number|undefined;
   if(this.#looking){slot=lookDue(row.bot.config.look_around??lookDefaults,state,now);}
   else{const setting=row.bot.config.memory_upkeep;if(!setting?.enabled)return;if(upkeepDue({enabled:true,every:setting.every,since_ms:setting.since_ms??now,checked_at_ms:state.checked_at_ms??undefined,through_ms:state.through_ms??undefined,runs:[]},now))slot=upkeepSlot(now);}
   if(slot===undefined)return;
   await this.#prepare(row,slot,[this.#looking?"look":"upkeep",row.bot_ref.bot_id,this.#looking?state.since_ms:row.bot.config.memory_upkeep?.since_ms,slot,...(this.#looking?[state.revision]:[])].join("-"));
   state=await this.#drive(row.bot_ref.bot_id);this.#watch(row.bot_ref.bot_id,state);this.#notify(row.bot_ref.bot_id,state);await this.#publishFailure(row.bot_ref.bot_id,state);return state;
  });}catch{/* 错误与未完成阶段由Core原运行回读，下一次唤醒不替换原请求。 */}
 }}
 async #drive(botId:string){
  let state=await this.read(botId);
  for(let stage=0;stage<5;stage++){
   const run=state.run;if(!state.active_run_id||!run)return state;
   const expired=run.deadline_ms&&this.#now()>run.deadline_ms&&!["completed","applying"].includes(run.phase);
   if(this.#sleeping||this.#stopped||state.execution_allowed===false||state.bot_ref.sha256!==run.bot_ref.sha256||!state.effective_enabled&&(this.#looking?run.look?.manual:run.upkeep?.manual)!==true||ended(run)||expired)return this.#stop(botId,this.#sleeping);
   if(!["prepared","created","started","completed","applying",...(this.#looking?["disconnected"]:[])].includes(run.phase))return state;
   await this.options.request({method:this.#looking?"look_run_advance":"memory_run_advance",bot_id:botId,expected_run_ref:run.run_ref,operation_key:run.run_ref.run_id+"-drive-"+run.run_ref.revision});
   state=await this.read(botId);
  }
  return state;
 }
}
