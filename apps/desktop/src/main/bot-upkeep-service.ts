import {upkeepDue,upkeepSlot} from "../shared/bot-upkeep-schedule.ts";

type BotRow={bot_ref:{bot_id:string;revision:number;sha256:string};bot:{status:string;config:{execution:{provider_id:string};memory_upkeep?:{enabled:boolean;every:"night"|"week";since_ms?:number}}}};
type Options={list():Promise<BotRow[]>;request(input:Record<string,any>):Promise<any>;now?():number;changed?(botId:string):void};
const ended=(run:any)=>["succeeded","failed","stopped"].includes(run.phase);

/** 唤醒只推进Core已保存的单轮运行；未知请求仅读原回执，不创建推理循环。 */
export class BotUpkeepService{
 #timer?:ReturnType<typeof setInterval>;
 #pending=new Map<string,Promise<any>>();
 #watchers=new Map<string,ReturnType<typeof setTimeout>>();
 #stopped=false;
 #sleeping=false;
 private options:Options;
 constructor(options:Options){this.options=options;}
 start(){if(this.#timer||this.#stopped)return;this.#timer=setInterval(()=>{void this.tick().catch(()=>{});},60000);this.#timer.unref?.();void this.tick().catch(()=>{});}
 async close(){this.#stopped=true;if(this.#timer)clearInterval(this.#timer);for(const timer of this.#watchers.values())clearTimeout(timer);this.#watchers.clear();await Promise.allSettled(this.#pending.values());}
 async suspend(){this.#sleeping=true;await Promise.allSettled(this.#pending.values());const rows=await this.options.list();for(const row of rows.filter(row=>row.bot.config.execution.provider_id==="codex")){try{await this.#one(row.bot_ref.bot_id,()=>this.#stop(row.bot_ref.bot_id));}catch{}}}
 resume(){this.#sleeping=false;if(!this.#stopped)void this.tick().catch(()=>{});}
 #now(){return this.options.now?.()??Date.now();}
 #one<T>(botId:string,run:()=>Promise<T>):Promise<T>{const existing=this.#pending.get(botId);if(existing)return existing;const pending=run();this.#pending.set(botId,pending);return pending.finally(()=>{if(this.#pending.get(botId)===pending)this.#pending.delete(botId);});}
 read(botId:string){return this.options.request({method:"memory_upkeep_read",bot_id:botId});}
 async manual(botId:string,operationKey:string){
  if(this.#stopped||this.#sleeping)throw Error("本机计划暂不可运行。");
  return this.#one(botId,async()=>{
   const row=(await this.options.list()).find(row=>row.bot_ref.bot_id===botId);if(!row)throw Error("原Bot不在当前目录中。");
   const state=await this.read(botId);if(state.active_run_id)throw Error("原记忆运行尚未结束，请先查询或停止。");
   await this.options.request({method:"memory_upkeep_prepare",expected_ref:row.bot_ref,slot_ms:upkeepSlot(this.#now()),manual:true,operation_key:operationKey});
   const result=await this.#drive(botId);this.#watch(botId,result);this.options.changed?.(botId);return result;
  });
 }
 async stop(botId:string){await this.#pending.get(botId)?.catch(()=>{});return this.#one(botId,()=>this.#stop(botId));}
 #watch(botId:string,state:any,delay=1000){
  if(this.#stopped||this.#sleeping||!state.active_run_id||this.#watchers.has(botId))return;
  const timer=setTimeout(()=>{this.#watchers.delete(botId);if(this.#stopped||this.#sleeping)return;void this.#one(botId,()=>this.#drive(botId)).then(state=>{this.#watch(botId,state);this.options.changed?.(botId);}).catch(()=>{this.#watch(botId,state,15000);});},delay);timer.unref?.();this.#watchers.set(botId,timer);
 }
 async #stop(botId:string){const state=await this.read(botId),run=state.run;if(!state.active_run_id||!run||run.execution_stopped)return state;
  await this.options.request({method:"memory_run_stop",bot_id:botId,expected_run_ref:run.run_ref,operation_key:run.run_ref.run_id+"-stop-"+run.run_ref.revision});this.options.changed?.(botId);return this.read(botId);
 }
 async tick(){if(this.#stopped||this.#sleeping)return;const rows=await this.options.list();for(const row of rows){
  if(this.#stopped||this.#sleeping)return;if(row.bot.config.execution.provider_id!=="codex")continue;
  try{await this.#one(row.bot_ref.bot_id,async()=>{
   let state=await this.read(row.bot_ref.bot_id);
   if(state.active_run_id){state=await this.#drive(row.bot_ref.bot_id);this.#watch(row.bot_ref.bot_id,state);return;}
   const setting=row.bot.config.memory_upkeep;if(row.bot.status!=="active"||!setting?.enabled||state.turned_off)return;
   const now=this.#now();if(!upkeepDue({enabled:true,every:setting.every,since_ms:setting.since_ms??now,checked_at_ms:state.checked_at_ms??undefined,through_ms:state.through_ms??undefined,runs:[]},now))return;
   await this.options.request({method:"memory_upkeep_prepare",expected_ref:row.bot_ref,slot_ms:upkeepSlot(now),operation_key:["upkeep",row.bot_ref.bot_id,setting.since_ms,upkeepSlot(now)].join("-")});
   state=await this.#drive(row.bot_ref.bot_id);this.#watch(row.bot_ref.bot_id,state);this.options.changed?.(row.bot_ref.bot_id);return state;
  });}catch{/* 错误与未完成阶段由Core原运行回读，下一次唤醒不替换原请求。 */}
 }}
 async #drive(botId:string){
  let state=await this.read(botId);
  for(let stage=0;stage<5;stage++){
   const run=state.run;if(!state.active_run_id||!run)return state;
   if(this.#sleeping||this.#stopped||state.execution_allowed===false||state.bot_ref.sha256!==run.bot_ref.sha256||!state.effective_enabled&&run.upkeep?.manual!==true||ended(run)||run.deadline_ms&&this.#now()>run.deadline_ms)return this.#stop(botId);
   if(!["prepared","created","started","completed","applying"].includes(run.phase))return state;
   await this.options.request({method:"memory_run_advance",bot_id:botId,expected_run_ref:run.run_ref,operation_key:run.run_ref.run_id+"-drive-"+run.run_ref.revision});
   state=await this.read(botId);
  }
  return state;
 }
}
