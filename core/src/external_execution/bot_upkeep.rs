//! 计划只占用固定时段并维护成功聊天锚点；模型与资料仍沿原运行Owner。
use super::{bots, record_digest, bot_memory_runs::{ScheduleSettlement, record_failure}};
use crate::{Result, Error, domain::{bots::Bot, ensure}, infrastructure::store::Store};
use serde::{Deserialize, Serialize};
use serde_json::{Value,json};
use std::collections::BTreeMap;

#[derive(Clone,Default,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor {pub thread_id:Value,pub message_id:String,pub sha256:String}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct State {
 pub version:u32,pub client:String,pub bot_id:String,pub since_ms:u64,
 pub checked_slot:Option<u64>,pub through_ms:Option<u64>,pub active_run_id:Option<String>,pub last_run_id:Option<String>,
 pub cursors:BTreeMap<String,Cursor>,pub failures:u32,pub last_error:Option<String>,
 #[serde(default)]
 pub failure_notified: bool,
}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Claim {pub slot_ms:u64,pub since_ms:u64,pub manual:bool}
pub(super) fn path(client:&str,bot:&str)->Result<String>{Ok(format!("upkeep/{}.json",record_digest(&json!([client,bot]))?))}
pub(super) fn load(store:&Store,client:&str,bot:&Bot)->Result<State>{
 let file=path(client,&bot.bot_id)?;let since=bot.config.memory_upkeep.as_ref().and_then(|s|s.since_ms).unwrap_or(0);
 let mut state=if store.exists(&file)?{
  let state:State=serde_json::from_slice(&store.read(&file)?)?;
  ensure(state.version==1&&state.client==client&&state.bot_id==bot.bot_id&&state.failures<=10&&state.cursors.len()<=128,"hetu.integrity_failure","原计划状态无法核对。")?;state
 }else{State{version:1,client:client.into(),bot_id:bot.bot_id.clone(),since_ms:since,checked_slot:None,through_ms:None,active_run_id:None,last_run_id:None,cursors:BTreeMap::new(),failures:0,last_error:None,failure_notified:false}};
 if state.since_ms!=since{state.since_ms=since;state.checked_slot=None;state.through_ms=None;state.cursors.clear();state.failures=0;state.failure_notified=false;state.last_error=None;}
 Ok(state)
}
pub(super) fn view(bot:&Bot,state:&State)->Value{
 let enabled=bot.config.memory_upkeep.as_ref().is_some_and(|s|s.enabled);
 json!({"bot_ref":bot.reference().ok(),"enabled":enabled,"effective_enabled":enabled&&bot.status=="active"&&state.failures<10,"every":bot.config.memory_upkeep.as_ref().map(|s|s.every.as_str()).unwrap_or("night"),"since_ms":state.since_ms,"checked_at_ms":state.checked_slot,"through_ms":state.through_ms,"active_run_id":state.active_run_id,"last_run_id":state.last_run_id,"failures":state.failures,"turned_off":state.failures>=10,"error":state.last_error,"read_only":true})
}
pub(super) fn check_claim(bot:&Bot,state:&State,claim:&Claim,now:u64)->Result<()>{
 ensure(bot.status=="active"&&bot.config.execution.provider_id=="codex","unsupported_capability","此Bot当前无法整理记忆。")?;
 ensure(state.active_run_id.is_none(),"hetu.workspace_busy","原记忆运行尚未停止，请先查询原运行。")?;
 ensure(claim.since_ms==state.since_ms&&claim.slot_ms<=now&&now.saturating_sub(claim.slot_ms)<48*60*60*1000,"invalid_input","原计划时段或启用起点无效。")?;
 if !claim.manual{
  ensure(bot.config.memory_upkeep.as_ref().is_some_and(|s|s.enabled)&&state.failures<10,"forbidden","原记忆计划已关闭。")?;
  ensure(state.checked_slot.is_none_or(|slot|slot<claim.slot_ms),"revision_conflict","此夜晚已经核对，不再创建运行。")?;
  if bot.config.memory_upkeep.as_ref().is_some_and(|s|s.every=="week"){ensure(state.through_ms.is_none_or(|slot|slot.saturating_add(6*24*60*60*1000)<claim.slot_ms),"revision_conflict","每周记忆计划尚未到期。")?;}
 }
 Ok(())
}
pub(super) fn timestamp(value:&Value)->Option<u64>{
 let text=value.as_str()?;let at=time::OffsetDateTime::parse(text,&time::format_description::well_known::Rfc3339).ok()?.unix_timestamp_nanos()/1_000_000;u64::try_from(at).ok()
}
/// 新输入由已受理用户项及其原身份确定，不使用改名、resize或记录保存时间。
pub(super) fn new_messages(state:&State,session:&str,value:&Value)->Result<Option<(Vec<Value>,Cursor)>>{
 let rows=value["conversation"]["messages"].as_array().ok_or_else(||Error::new("hetu.integrity_failure","原聊天没有完整消息。"))?;
 let accepted=|row:&&Value|row["role"]=="user"&&row["presentation"].is_null()&&row["delivery"]!="rejected";
 let users:Vec<_>=rows.iter().filter(accepted).collect();let Some(last)=users.last()else{return Ok(None)};
 let message_id=last["id"].as_str().filter(|s|!s.is_empty()).ok_or_else(||Error::new("hetu.integrity_failure","作者输入缺少稳定身份。"))?;
 let cursor=Cursor{thread_id:value["thread_id"].clone(),message_id:message_id.into(),sha256:record_digest(&last["text"])?};
 let start=if let Some(previous)=state.cursors.get(session).filter(|previous|previous.thread_id==value["thread_id"]){
  let index=rows.iter().position(|row|row["role"]=="user"&&row["id"]==previous.message_id).ok_or_else(||Error::new("revision_conflict","原成功输入锚点已不在完整聊天中，没有猜测遗漏范围。"))?;
  ensure(record_digest(&rows[index]["text"])?==previous.sha256,"revision_conflict","原成功输入内容已变化。")?;
  let Some(next)=rows.iter().enumerate().skip(index+1).find(|(_,row)|accepted(row)).map(|(index,_)|index)else{return Ok(None)};next
 }else if state.since_ms==0{0}else{
  let Some(index)=rows.iter().position(|row|row["role"]=="user"&&row["delivery"]!="rejected"&&timestamp(&row["at"]).is_some_and(|at|at>=state.since_ms))else{return Ok(None)};index
 };
 if !rows.iter().skip(start).any(|row|accepted(&row)){return Ok(None);}
 let messages=rows.iter().skip(start).filter(|row|matches!(row["role"].as_str(),Some("user"|"assistant"))&&row["presentation"].is_null()&&row["delivery"]!="rejected").map(|row|json!({"id":row["id"],"role":row["role"],"text":row["text"]})).collect();
 Ok(Some((messages,cursor)))
}
pub(super) fn session_ids(store:&Store,client:&str,bot:&Bot)->Result<Vec<String>>{
 let mut result=Vec::new();for name in store.entries("sessions")?{
  if !name.ends_with(".json"){continue;}let row=store.json(&format!("sessions/{name}"))?;
  if row["client"]==client&&row["bot_ref"]["bot_id"]==bot.bot_id&&row["bot"]["work_ref"]==bot.work_ref&&(row.get("publication").is_none()||row["publication"]=="published"){
   let session=row["session_id"].as_str().ok_or_else(||Error::new("hetu.integrity_failure","原聊天目录身份无效。"))?;result.push(session.into());
  }
 }
 ensure(result.len()<=128,"hetu.budget_exceeded","Bot聊天目录超出计划读取范围，没有省略来源。")?;Ok(result)
}
pub(super) fn completed(store:&Store,client:&str,bot:&Bot,claim:&Claim,run_id:&str,phase:&str,failure:Option<&str>,sources:&[Value],interruption:Option<&str>,native_failed:bool)->Result<Option<ScheduleSettlement>>{
 let current=bots::read_bot(store,&bot.bot_id)?;let mut state=load(store,client,&current)?;
 if state.active_run_id.as_deref()!=Some(run_id){return Ok(None);}
 state.active_run_id=None;state.last_run_id=Some(run_id.into());
 let mut notice = None;
 if state.since_ms==claim.since_ms{
  if phase=="succeeded"{
   state.through_ms=Some(claim.slot_ms);state.failures=0;state.failure_notified=false;state.last_error=None;
   for source in sources{if let Some(cursor)=source.get("cursor"){let cursor:Cursor=serde_json::from_value(cursor.clone())?;state.cursors.insert(source["session_id"].as_str().unwrap().into(),cursor);}}
  }else if phase=="failed"&&interruption.is_none(){notice = record_failure(&mut state.failures, &mut state.failure_notified, native_failed);state.last_error=Some(failure.unwrap_or("原记忆运行失败，没有应用资料。").into());}
  else{state.last_error=failure.map(str::to_owned);}
 }
 Ok(Some((path(client,&bot.bot_id)?,serde_json::to_vec(&state)?,notice)))
}
