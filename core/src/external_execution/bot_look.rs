//! 巡视只保存时段、运行归属和可忽略的建议；不创建作品任务或发送聊天。
use super::{bots, bot_chats, record_digest, bot_memory_runs::{ScheduleSettlement, record_failure}};
use crate::{Error, Result, domain::{bots::Bot, ensure, id}, infrastructure::store::Store};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const HOUR:u64=3_600_000;
const DAY:u64=24*HOUR;
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Claim {pub slot_ms:u64,pub since_ms:u64,pub manual:bool,pub utc_offset_minutes:i32}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Suggestion {
    pub suggestion_id:String,pub title:String,pub why:String,pub ask:String,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub link:Option<String>,
    pub run_id:String,pub status:String,pub created_ms:u64,pub resolved_ms:Option<u64>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub start_request:Option<Value>,
}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Dismissal {key:String,title:String,at_ms:u64}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct State {
    pub version:u32,pub revision:u64,pub client:String,pub bot_id:String,pub since_ms:u64,
    pub armed_at_ms:Option<u64>,pub checked_slot:Option<u64>,pub last_started_ms:Option<u64>,
    pub active_run_id:Option<String>,pub last_run_id:Option<String>,pub last_looked_ms:Option<u64>,pub took_ms:Option<u64>,
    pub retry_after_ms:Option<u64>,pub failures:u32,pub last_error:Option<String>,
    #[serde(default)]
    pub failure_notified: bool,
    pub suggestions:Vec<Suggestion>,dismissals:Vec<Dismissal>,
}
pub(super) fn path(client:&str,bot:&str)->Result<String>{Ok(format!("look/{}.json",record_digest(&json!([client,bot]))?))}
pub(super) fn load(store:&Store,client:&str,bot:&Bot)->Result<State>{
    let file=path(client,&bot.bot_id)?;
    let since=bot.config.look_setting().since_ms.unwrap_or(0);
    let mut state=if store.exists(&file)?{
        let state:State=serde_json::from_slice(&store.read(&file)?)?;
        ensure(state.version==1&&state.client==client&&state.bot_id==bot.bot_id&&state.revision>0&&state.failures<=10&&state.suggestions.len()<=200&&state.dismissals.len()<=4096,"hetu.integrity_failure","原巡视状态无法核对。")?;
        state
    }else{State{version:1,revision:1,client:client.into(),bot_id:bot.bot_id.clone(),since_ms:since,armed_at_ms:None,checked_slot:None,last_started_ms:None,active_run_id:None,last_run_id:None,last_looked_ms:None,took_ms:None,retry_after_ms:None,failures:0,last_error:None,failure_notified:false,suggestions:Vec::new(),dismissals:Vec::new()}};
    if state.since_ms!=since{state.since_ms=since;state.checked_slot=None;state.failures=0;state.failure_notified=false;state.last_error=None;state.retry_after_ms=None;}
    Ok(state)
}
pub(super) fn view(bot:&Bot,state:&State,now:u64)->Value{
    let setting=bot.config.look_setting();
    json!({"bot_ref":bot.reference().ok(),"revision":state.revision,"enabled":setting.enabled,
        "effective_enabled":setting.enabled&&bot.status=="active"&&bot.config.execution.provider_id=="codex"&&state.failures<10,
        "every":setting.every,"weekdays_only":setting.weekdays_only,"armed_at_ms":state.armed_at_ms,"since_ms":state.since_ms,
        "checked_at_ms":state.checked_slot,"last_started_ms":state.last_started_ms,"retry_after_ms":state.retry_after_ms,
        "active_run_id":state.active_run_id,"last_run_id":state.last_run_id,"last_looked_ms":state.last_looked_ms,"took_ms":state.took_ms,
        "failures":state.failures,"turned_off":state.failures>=10,"error":state.last_error,
        "items":state.suggestions.iter().filter(|item|item.status=="open"&&now.saturating_sub(item.created_ms)<=3*DAY).collect::<Vec<_>>(),
        "pending_starts":state.suggestions.iter().filter(|item|item.status=="started"&&item.start_request.is_some()).collect::<Vec<_>>(),"read_only":true})
}
pub(super) fn interval(every:&str)->u64{match every{"every-2h"=>2*HOUR,"twice-daily"=>5*HOUR,"mornings"=>DAY,_=>4*HOUR}}
pub(super) fn due(bot:&Bot,state:&State,now:u64,offset:i32)->Result<Option<u64>>{
    ensure((-840..=840).contains(&offset),"invalid_input","本机时区偏移无效。")?;
    let setting=bot.config.look_setting();
    let Some(armed)=state.armed_at_ms else{return Ok(None)};
    if !setting.enabled||state.active_run_id.is_some()||state.failures>=10||state.retry_after_ms.is_some_and(|at|at>now){return Ok(None);}
    let local=now as i64+i64::from(offset)*60_000;
    let day=local.div_euclid(DAY as i64)*DAY as i64;
    let date=time::OffsetDateTime::from_unix_timestamp(day/1000).map_err(|_|Error::new("invalid_input","本机日期无效。"))?;
    if setting.weekdays_only&&date.weekday().number_from_monday()>5{return Ok(None);}
    let hours:&[u64]=match setting.every.as_str(){"every-2h"=>&[8,10,12,14,16,18,20],"twice-daily"=>&[8,13],"mornings"=>&[8],_=>&[8,12,16,20]};
    let slot=hours.iter().map(|hour|day+(*hour*HOUR) as i64-i64::from(offset)*60_000).filter(|at|*at>=0&&*at<=now as i64).last().map(|at|at as u64);
    Ok(slot.filter(|slot|*slot>=armed.saturating_add(interval(&setting.every))&&*slot>=state.since_ms
        &&state.checked_slot.is_none_or(|checked|checked<*slot)
        &&state.last_started_ms.is_none_or(|started|slot.saturating_sub(started)>=HOUR)))
}
pub(super) fn check_claim(bot:&Bot,state:&State,claim:&Claim,now:u64)->Result<()>{
    ensure(bot.status=="active"&&bot.config.execution.provider_id=="codex","unsupported_capability","此Bot没有巡视运行适配。")?;
    ensure(state.active_run_id.is_none(),"hetu.workspace_busy","原巡视尚未结束，请查询原运行。")?;
    ensure(claim.since_ms==state.since_ms&&claim.slot_ms<=now&&now.saturating_sub(claim.slot_ms)<DAY,"invalid_input","原巡视时段或启用起点无效。")?;
    if !claim.manual{ensure(due(bot,state,now,claim.utc_offset_minutes)?==Some(claim.slot_ms),"revision_conflict","当前巡视时段尚未到期或已经占用。")?;}
    Ok(())
}
pub(super) fn observe_chat(state:&mut State,value:&Value)->Result<()>{
    ensure(value["conversation"]["complete"]==true,"hetu.budget_exceeded","原聊天来源不完整，没有推测首次对话时间。")?;
    let first=value["conversation"]["messages"].as_array().into_iter().flatten()
        .filter(|row|row["role"]=="user"&&row["delivery"]=="accepted"&&row["presentation"].is_null())
        .filter_map(|row|super::bot_upkeep::timestamp(&row["at"])).min();
    state.armed_at_ms=match (state.armed_at_ms,first){(Some(old),Some(next))=>Some(old.min(next)),(old,next)=>old.or(next)};Ok(())
}
fn title_key(title:&str)->String{title.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()}
fn key(title:&str,link:Option<&str>)->Result<String>{
    if let Some(link)=link{
        let url=url::Url::parse(link).map_err(|_|Error::new("invalid_input","建议链接无效。"))?;
        ensure(matches!(url.scheme(),"https"|"http")&&url.host_str().is_some()&&url.username().is_empty()&&url.password().is_none(),"invalid_input","建议链接不能包含凭据。")?;
        let credential=|name:&str|{let name=name.to_lowercase().replace(['_','-'],"");name=="sig"||["token","secret","passw","apikey","accesskey","signature","auth","credential","session"].iter().any(|key|name.contains(key))};
        ensure(!url.query_pairs().any(|(name,_)|credential(&name))
            &&!url.fragment().is_some_and(|fragment|url::form_urlencoded::parse(fragment.as_bytes()).any(|(name,_)|credential(&name))),"invalid_input","建议链接不能携带凭据参数。")?;
        let host=url.host_str().unwrap().to_lowercase();let host=host.strip_prefix("www.").unwrap_or(&host);
        let mut parts=url.path().to_lowercase().split('/').filter(|part|!part.is_empty()).map(str::to_owned).collect::<Vec<_>>();
        if host=="github.com"&&parts.len()>=4&&matches!(parts[2].as_str(),"pull"|"issues")&&parts[3].bytes().all(|c|c.is_ascii_digit()){parts.truncate(4);}
        else if (host=="linear.app"||host.ends_with(".linear.app"))&&let Some(at)=parts.iter().position(|part|part=="issue")&&parts.len()>at+1{parts.truncate(at+2);}
        return Ok(format!("link:{host}/{}",parts.join("/")));
    }
    Ok(format!("title:{}",title_key(title)))
}
pub(super) fn parse_suggestions(value:&Value,run_id:&str,now:u64)->Result<Vec<Suggestion>>{
    ensure(value.as_object().is_some_and(|fields|fields.len()==1&&fields.contains_key("suggestions")),"invalid_input","巡视回复只能包含建议。")?;
    let rows=value["suggestions"].as_array().ok_or_else(||Error::new("invalid_input","巡视回复缺少建议列表。"))?;
    ensure(rows.len()<=5,"hetu.budget_exceeded","一次巡视最多五条建议。")?;
    let mut result=Vec::new();let mut keys=std::collections::BTreeSet::new();
    for row in rows{
        ensure(row.as_object().is_some_and(|fields|fields.keys().all(|name|matches!(name.as_str(),"title"|"why"|"ask"|"link"))),"invalid_input","建议包含未声明字段。")?;
        for (field,max) in [("title",80),("why",400),("ask",2000)]{
            ensure(row[field].as_str().is_some_and(|text|!text.trim().is_empty()&&text.chars().count()<=max&&!text.chars().any(|c|c.is_control()&&!(field!="title"&&matches!(c,'\n'|'\r'|'\t')))),"invalid_input","建议文字为空、超出预算或含控制字符。")?;
        }
        let link=row.get("link").map(|value|value.as_str().filter(|text|!text.is_empty()&&text.len()<=2048).ok_or_else(||Error::new("invalid_input","建议链接无效。"))).transpose()?;
        let title=row["title"].as_str().unwrap();let identity=key(title,link)?;
        if !keys.insert(identity){continue;}
        result.push(Suggestion{suggestion_id:id("suggestion"),title:title.into(),why:row["why"].as_str().unwrap().into(),ask:row["ask"].as_str().unwrap().into(),link:link.map(str::to_owned),run_id:run_id.into(),status:"open".into(),created_ms:now,resolved_ms:None,start_request:None});
    }
    Ok(result)
}
pub(super) fn apply(state:&mut State,suggestions:Vec<Suggestion>,now:u64)->Result<()> {
    state.dismissals.retain(|entry|now.saturating_sub(entry.at_ms)<=30*DAY);
    let mut next=Vec::new();
    for item in suggestions{
        let identity=key(&item.title,item.link.as_deref())?;
        if state.dismissals.iter().any(|entry|entry.key==identity||title_key(&entry.title)==title_key(&item.title)){continue;}
        if state.suggestions.iter().any(|entry|entry.start_request.is_some()&&(key(&entry.title,entry.link.as_deref()).is_ok_and(|key|key==identity)||title_key(&entry.title)==title_key(&item.title))){continue;}
        next.push(item);
    }
    for item in &mut state.suggestions{if item.status=="open"{
        let identity=key(&item.title,item.link.as_deref())?;
        if now.saturating_sub(item.created_ms)<=3*DAY&&let Some(index)=next.iter().position(|entry|key(&entry.title,entry.link.as_deref()).is_ok_and(|key|key==identity)){
            let mut refreshed=next.remove(index);refreshed.suggestion_id=item.suggestion_id.clone();refreshed.created_ms=item.created_ms;*item=refreshed;
        }else{item.status="replaced".into();item.resolved_ms=Some(now);}
    }}
    state.suggestions.extend(next);
    state.suggestions.retain(|entry|entry.status=="open"||entry.start_request.is_some()||now.saturating_sub(entry.resolved_ms.unwrap_or(entry.created_ms))<=30*DAY);
    while state.suggestions.len()>200{let Some(index)=state.suggestions.iter().position(|entry|entry.status!="open"&&entry.start_request.is_none())else{return Err(Error::new("hetu.budget_exceeded","待恢复建议达到预算，原请求已保留。"))};state.suggestions.remove(index);}
    state.revision=state.revision.checked_add(1).filter(|n|*n<=9007199254740991).ok_or_else(||Error::new("hetu.budget_exceeded","建议修订达到上限。"))?;
    Ok(())
}
pub(super) fn decide(store:&Store,client:&str,bot:&Bot,input:&Value,now:u64,verify:impl Fn(&Bot)->Result<()>)->Result<Value>{
    let _lock=bots::dispatch_lock(store)?;store.recover()?;
    let op=bots::operation_path(client,input["operation_key"].as_str().unwrap())?;
    if let Some(value)=bots::replay(store,&op,input)?{return Ok(value);}
    verify(bot)?;
    ensure(bots::read_bot(store,&bot.bot_id)?.reference()?==bot.reference()?,"revision_conflict","原Bot已变化，建议仍保留。")?;
    let mut state=load(store,client,bot)?;
    ensure(input["expected_revision"]==state.revision,"revision_conflict","建议列表已变化，请核对原建议。")?;
    let position=state.suggestions.iter().position(|item|item.suggestion_id==input["suggestion_id"]&&(item.status=="started"&&item.start_request.is_some()||item.status=="open"&&now.saturating_sub(item.created_ms)<=3*DAY)).ok_or_else(||Error::new("not_found","该建议已不在列表中。"))?;
    let mut result=json!({"decision":input["decision"],"suggestion_id":input["suggestion_id"],"sent":false,"creates_task":false});
    if input["decision"]=="placed"{
        let item=&mut state.suggestions[position];
        ensure(item.status=="started"&&item.start_request.as_ref().is_some_and(|request|request["operation_key"]==input["start_operation_key"]),"revision_conflict","原开始决定不属于此建议。")?;
        item.start_request=None;state.revision+=1;result["revision"]=json!(state.revision);result["draft_acknowledged"]=json!(true);
        let record=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"result":result});
        store.transaction(&BTreeMap::from([(path(client,&bot.bot_id)?,serde_json::to_vec(&state)?),(op,serde_json::to_vec(&record)?)]))?;return Ok(record);
    }
    if input["decision"]=="start"{
        // 目录读取不申请嵌套锁；外层请求已核对原Bot与作品范围。
        drop(_lock);
        let home=bot_chats::home(store,client,&bot.bot_id)?.ok_or_else(||Error::new("not_found","请先打开此Bot的主聊天，建议仍保留。"))?;
        let _lock=bots::dispatch_lock(store)?;store.recover()?;
        if let Some(value)=bots::replay(store,&op,input)?{return Ok(value);}
        verify(bot)?;
        ensure(bots::read_bot(store,&bot.bot_id)?.reference()?==bot.reference()?,"revision_conflict","选择期间原Bot已变化。")?;
        let latest=load(store,client,bot)?;ensure(latest.revision==state.revision,"revision_conflict","选择期间建议已变化。")?;
        result["session_id"]=home["session_id"].clone();result["ask"]=json!(state.suggestions[position].ask);
        state.suggestions[position].status="started".into();state.suggestions[position].resolved_ms=Some(now);state.suggestions[position].start_request=Some(input.clone());state.revision+=1;
        result["revision"]=json!(state.revision);
        let record=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"result":result});
        store.transaction(&BTreeMap::from([(path(client,&bot.bot_id)?,serde_json::to_vec(&state)?),(op,serde_json::to_vec(&record)?)]))?;return Ok(record);
    }
    ensure(input["decision"]=="dismiss","invalid_input","建议决定无效。")?;
    state.dismissals.retain(|entry|now.saturating_sub(entry.at_ms)<=30*DAY);
    ensure(state.dismissals.len()<4096,"hetu.budget_exceeded","忽略记录达到预算，原建议保留。")?;
    let item=&mut state.suggestions[position];
    state.dismissals.push(Dismissal{key:key(&item.title,item.link.as_deref())?,title:item.title.clone(),at_ms:now});
    item.status="dismissed".into();item.resolved_ms=Some(now);item.start_request=None;state.revision+=1;result["revision"]=json!(state.revision);
    let record=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"result":result});
    store.transaction(&BTreeMap::from([(path(client,&bot.bot_id)?,serde_json::to_vec(&state)?),(op,serde_json::to_vec(&record)?)]))?;Ok(record)
}
pub(super) fn prompt(bot:&Bot,state:&State)->Result<String>{
    let setting=bot.config.look_setting();
    let history=state.suggestions.iter().map(|item|json!({"title":item.title,"status":item.status,"link":item.link})).collect::<Vec<_>>();
    Ok(format!("巡视：实际读取当前Bot和已连接作品，找出等待作者处理的具体事项，最多五条建议。只读取，不修改文件、作品或设置，不发布、不收费、不发送聊天、不创建任务，不请求人工回答。使用受管hetu MCP读取固定作品来源与Bot笔记；原生只读工具及已获准的git/gh读取可用。不直接读取作品.hetu、认证或私密凭据。不能执行的操作只可建议，不重试变体。\n\n角色：{}\n{}\n巡视重点：{}\n原WorkRef：{}\n已有建议及处理：{}\n已忽略的标题不得换一种说法重新建议：{}\n\n最后只回复JSON：{{\"suggestions\":[{{\"title\":\"具体下一步，最多80字\",\"why\":\"为什么现在处理，最多400字\",\"ask\":\"作者可放入原聊天的请求，最多2000字\",\"link\":\"可选原事项链接\"}}]}}。没有值得处理的事项返回空列表；不编造已读取的来源，不包含凭据。",bot.config.name,bot.config.purpose,if setting.focus.trim().is_empty(){"所有等待作者处理的内容"}else{setting.focus.trim()},bot.work_ref,serde_json::to_string(&history)?,serde_json::to_string(&state.dismissals.iter().map(|entry|&entry.title).collect::<Vec<_>>())?))
}
pub(super) fn completed(store:&Store,client:&str,bot:&Bot,claim:&Claim,run_id:&str,phase:&str,failure:Option<&str>,started:Option<u64>,interruption:Option<&str>,now:u64,native_failed:bool)->Result<Option<ScheduleSettlement>>{
    let current=bots::read_bot(store,&bot.bot_id)?;let mut state=load(store,client,&current)?;
    if state.active_run_id.as_deref()!=Some(run_id){return Ok(None);}
    state.active_run_id=None;state.last_run_id=Some(run_id.into());
    let mut notice = None;
    if state.since_ms==claim.since_ms {
        if phase=="succeeded"{state.last_looked_ms=Some(now);state.took_ms=started.map(|at|now.saturating_sub(at));state.failures=0;state.failure_notified=false;state.last_error=None;state.retry_after_ms=None;}
        else if interruption==Some("usage"){state.checked_slot=None;state.last_started_ms=None;state.retry_after_ms=Some(now+HOUR);state.last_error=failure.map(str::to_owned);}
        else if interruption==Some("sleep"){state.checked_slot=None;state.last_started_ms=None;state.retry_after_ms=Some(now+15*60_000);state.last_error=failure.map(str::to_owned);}
        else if phase=="failed"{notice = record_failure(&mut state.failures, &mut state.failure_notified, native_failed);state.last_error=failure.map(str::to_owned);}
    }
    state.revision+=1;Ok(Some((path(client,&bot.bot_id)?,serde_json::to_vec(&state)?,notice)))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn millis(text:&str)->u64{(time::OffsetDateTime::parse(text,&time::format_description::well_known::Rfc3339).unwrap().unix_timestamp_nanos()/1_000_000) as u64}
    fn fixture()->(tempfile::TempDir,Store,Bot){
        let root=tempfile::tempdir().unwrap();let store=bots::open(root.path()).unwrap();store.directory("look").unwrap();
        let bot=Bot{bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:crate::domain::bots::Config::parse(json!({"name":"巡视助手","purpose":"检查固定来源","execution":{"provider_id":"codex","surface":"gui","model_id":"fixed"}})).unwrap()};
        store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();(root,store,bot)
    }
    fn save(store:&Store,bot:&Bot,state:&State){store.install(&path("generic",&bot.bot_id).unwrap(),&serde_json::to_vec(state).unwrap(),false).unwrap();}
    #[test]
    fn four_presets_first_interval_and_latest_same_day_follow_local_calendar(){
        let (_root,store,mut bot)=fixture();let mut state=load(&store,"generic",&bot).unwrap();
        assert_eq!(due(&bot,&state,millis("2026-12-01T16:00:00Z"),0).unwrap(),None);
        state.armed_at_ms=Some(millis("2026-12-01T04:00:00Z"));
        assert_eq!(due(&bot,&state,millis("2026-12-01T07:59:59Z"),0).unwrap(),None);
        assert_eq!(due(&bot,&state,millis("2026-12-01T08:00:00Z"),0).unwrap(),Some(millis("2026-12-01T08:00:00Z")));
        for (every,hour) in [("every-4h",20),("every-2h",20),("twice-daily",13),("mornings",8)]{
            let mut setting=bot.config.look_setting();setting.every=every.into();bot.config.look_around=Some(setting);
            state.armed_at_ms=Some(millis("2026-11-30T00:00:00Z"));
            let expected=millis(&format!("2026-12-01T{hour:02}:00:00Z"));
            assert_eq!(due(&bot,&state,millis("2026-12-01T23:00:00Z"),0).unwrap(),Some(expected));
            assert_eq!(due(&bot,&state,millis("2026-12-02T07:59:59Z"),0).unwrap(),None);
        }
        bot.config.look_around=None;state.armed_at_ms=Some(millis("2026-11-30T00:00:00Z"));
        assert_eq!(due(&bot,&state,millis("2026-12-01T00:00:00Z"),480).unwrap(),Some(millis("2026-12-01T00:00:00Z")));
        assert_eq!(due(&bot,&state,millis("2026-12-05T08:00:00Z"),0).unwrap(),None);
        let mut setting=bot.config.look_setting();setting.weekdays_only=false;bot.config.look_around=Some(setting);
        assert!(due(&bot,&state,millis("2026-12-05T08:00:00Z"),0).unwrap().is_some());
    }
    #[test]
    fn claims_dont_repeat_taken_slots_or_cross_reenable_and_recent_manual_boundaries(){
        let (_root,store,bot)=fixture();let mut state=load(&store,"generic",&bot).unwrap();
        let (now,slot)=(millis("2026-12-01T12:10:00Z"),millis("2026-12-01T12:00:00Z"));state.armed_at_ms=Some(now-DAY);
        let claim=Claim{slot_ms:slot,since_ms:0,manual:false,utc_offset_minutes:0};check_claim(&bot,&state,&claim,now).unwrap();
        state.checked_slot=Some(slot);assert!(check_claim(&bot,&state,&claim,now).is_err());state.checked_slot=None;
        state.last_started_ms=Some(slot-HOUR+1);assert_eq!(due(&bot,&state,now,0).unwrap(),None);state.last_started_ms=None;
        state.since_ms=slot+1;assert_eq!(due(&bot,&state,now,0).unwrap(),None);
        state.since_ms=0;state.active_run_id=Some(id("botrun"));assert!(check_claim(&bot,&state,&Claim{manual:true,..claim.clone()},now).is_err());
        assert!(due(&bot,&state,now,841).is_err());
    }
    #[test]
    fn links_deduplicate_github_linear_entities_and_refuse_credential_links(){
        assert_eq!(key("甲",Some("https://github.com/Owner/Repo/pull/12/files?q=1#r2")).unwrap(),key("乙",Some("https://github.com/owner/repo/pull/12")).unwrap());
        assert_eq!(key("甲",Some("https://linear.app/team/issue/ENG-1/old-title?a=2#x")).unwrap(),key("乙",Some("https://linear.app/team/issue/eng-1/new-title")).unwrap());
        assert_eq!(key("  原  标题  ",None).unwrap(),key("原 标题",None).unwrap());
        for link in ["https://user:placeholder@github.com/a/b","https://github.com/a/b?access_token=placeholder","https://github.com/a/b#api_key=placeholder","file:///private/source"]{assert!(key("事项",Some(link)).is_err());}
        let parsed=parse_suggestions(&json!({"suggestions":[{"title":"甲","why":"待处理","ask":"请核对","link":"https://github.com/o/r/issues/1"},{"title":"乙","why":"同一事项","ask":"请核对","link":"https://github.com/o/r/issues/1/comments#x"}]}),"run",1).unwrap();assert_eq!(parsed.len(),1);
        assert!(parse_suggestions(&json!({"suggestions":[{"title":"x".repeat(81),"why":"why","ask":"ask"}]}),"run",1).is_err());
        assert!(parse_suggestions(&json!({"suggestions":vec![json!({"title":"a","why":"b","ask":"c"});6]}),"run",1).is_err());
    }
    #[test]
    fn dismissed_identity_survives_rewording_and_a_new_success_replaces_only_open_items(){
        let (_root,store,bot)=fixture();let now=millis("2026-12-01T12:00:00Z");let mut state=load(&store,"generic",&bot).unwrap();
        let input=|title:&str,link:&str|json!({"suggestions":[{"title":title,"why":"原依据","ask":"原请求","link":link}]});
        apply(&mut state,parse_suggestions(&input("原建议","https://github.com/o/r/pull/7"),"run-one",now).unwrap(),now).unwrap();save(&store,&bot,&state);
        let suggestion_id=state.suggestions[0].suggestion_id.clone();let decision=json!({"method":"look_decide","bot_id":bot.bot_id,"expected_revision":state.revision,"suggestion_id":suggestion_id,"decision":"dismiss","operation_key":"dismiss"});
        let receipt=decide(&store,"generic",&bot,&decision,now+1,|_|Ok(())).unwrap();assert_eq!(decide(&store,"generic",&bot,&decision,now+2,|_|panic!("replay")).unwrap(),receipt);
        let mut state=load(&store,"generic",&bot).unwrap();assert_eq!(state.suggestions[0].status,"dismissed");
        apply(&mut state,parse_suggestions(&input("换说法","https://github.com/o/r/pull/7/files?q=2"),"run-two",now+3).unwrap(),now+3).unwrap();assert!(!state.suggestions.iter().any(|item|item.status=="open"));
        apply(&mut state,parse_suggestions(&input("另一事项","https://github.com/o/r/issues/8"),"run-three",now+4).unwrap(),now+4).unwrap();assert_eq!(state.suggestions.iter().filter(|item|item.status=="open").count(),1);
        apply(&mut state,Vec::new(),now+5).unwrap();assert!(state.suggestions.iter().any(|item|item.suggestion_id==suggestion_id&&item.status=="dismissed"));assert!(!state.suggestions.iter().any(|item|item.status=="open"));
    }
    #[test]
    fn suggestion_decision_waits_for_a_short_page_read_and_replays_the_same_key(){
        let (root,store,bot)=fixture();let now=millis("2026-12-01T12:00:00Z");let mut state=load(&store,"generic",&bot).unwrap();
        apply(&mut state,parse_suggestions(&json!({"suggestions":[{"title":"原建议","why":"原依据","ask":"原请求"}]}),"run",now).unwrap(),now).unwrap();save(&store,&bot,&state);
        let decision=json!({"method":"look_decide","bot_id":bot.bot_id,"expected_revision":state.revision,"suggestion_id":state.suggestions[0].suggestion_id,"decision":"dismiss","operation_key":"contended-dismiss"});
        let path=root.path().join("bots");let (ready,waiting)=std::sync::mpsc::channel();
        let reader=std::thread::spawn(move||{let shared=Store::open(&path).unwrap();let lock=shared.read_lock().unwrap();ready.send(()).unwrap();std::thread::sleep(std::time::Duration::from_millis(50));drop(lock);});
        waiting.recv().unwrap();let receipt=decide(&store,"generic",&bot,&decision,now,|_|Ok(())).unwrap();reader.join().unwrap();
        assert_eq!(load(&store,"generic",&bot).unwrap().suggestions[0].status,"dismissed");
        assert_eq!(decide(&store,"generic",&bot,&decision,now+1,|_|panic!("original receipt")).unwrap(),receipt);
    }
    #[test]
    fn start_returns_original_home_and_unsent_ask_without_creating_a_task_or_overwriting_chat(){
        let (_root,store,bot)=fixture();let mut state=load(&store,"generic",&bot).unwrap();let now=millis("2026-12-01T12:00:00Z");
        apply(&mut state,parse_suggestions(&json!({"suggestions":[{"title":"核对章节","why":"来源更新","ask":"请比较原章节"}]}),"run",now).unwrap(),now).unwrap();save(&store,&bot,&state);
        let decision=json!({"method":"look_decide","bot_id":bot.bot_id,"expected_revision":state.revision,"suggestion_id":state.suggestions[0].suggestion_id,"decision":"start","operation_key":"start"});
        assert_eq!(decide(&store,"generic",&bot,&decision,now+1,|_|Ok(())).unwrap_err().code,"not_found");
        assert_eq!(load(&store,"generic",&bot).unwrap().suggestions[0].status,"open");
        let home=bot_chats::create(&store,"generic",&json!({"method":"session_create","expected_ref":bot.reference().unwrap(),"operation_key":"home"}),&bot,|_|Ok(()),|request|Ok(json!({"session_id":request["fixed_session_id"],"generation":0,"state":"idle"}))).unwrap();
        let before=store.read(&format!("sessions/{}.json",home["session_id"].as_str().unwrap())).unwrap();
        let result=decide(&store,"generic",&bot,&decision,now+2,|_|Ok(())).unwrap();assert_eq!(result["result"]["ask"],"请比较原章节");assert_eq!(result["result"]["session_id"],home["session_id"]);assert_eq!(result["result"]["sent"],false);assert_eq!(result["result"]["creates_task"],false);
        assert_eq!(store.read(&format!("sessions/{}.json",home["session_id"].as_str().unwrap())).unwrap(),before);assert_eq!(store.entries("sessions").unwrap().len(),1);
        assert_eq!(decide(&store,"generic",&bot,&decision,now+3,|_|panic!("replay")).unwrap(),result);
        let pending=load(&store,"generic",&bot).unwrap();assert_eq!(pending.suggestions[0].start_request,Some(decision.clone()));
        let acknowledged=json!({"method":"look_decide","bot_id":bot.bot_id,"expected_revision":pending.revision,"suggestion_id":decision["suggestion_id"],"decision":"placed","start_operation_key":"start","operation_key":"placed"});
        let mut wrong=acknowledged.clone();wrong["start_operation_key"]=json!("other");assert!(decide(&store,"generic",&bot,&wrong,now+4,|_|Ok(())).is_err());
        let ack=decide(&store,"generic",&bot,&acknowledged,now+5,|_|Ok(())).unwrap();assert_eq!(ack["result"]["sent"],false);assert!(load(&store,"generic",&bot).unwrap().suggestions[0].start_request.is_none());
    }
    #[test]
    fn sleep_and_usage_do_not_count_as_failures_and_hold_the_original_slot_until_retry(){
        let (_root,store,bot)=fixture();let (now,slot)=(millis("2026-12-01T12:10:00Z"),millis("2026-12-01T12:00:00Z"));
        let claim=Claim{slot_ms:slot,since_ms:0,manual:false,utc_offset_minutes:0};
        for (reason,delay) in [("sleep",15*60_000),("usage",HOUR)]{
            let mut state=load(&store,"generic",&bot).unwrap();state.armed_at_ms=Some(now-DAY);state.active_run_id=Some("original".into());state.checked_slot=Some(slot);save(&store,&bot,&state);
            let (file,bytes,notice)=completed(&store,"generic",&bot,&claim,"original","failed",Some("原中断"),Some(now-1000),Some(reason),now,true).unwrap().unwrap();store.install(&file,&bytes,false).unwrap();
            let state=load(&store,"generic",&bot).unwrap();assert!(notice.is_none());assert_eq!(state.failures,0);assert_eq!(state.retry_after_ms,Some(now+delay));assert_eq!(due(&bot,&state,now+delay-1,0).unwrap(),None);assert_eq!(due(&bot,&state,now+delay,0).unwrap(),Some(slot));
        }
    }
    #[test]
    fn repeated_open_suggestion_keeps_identity_age_and_order(){
        let (_root,store,bot)=fixture();let mut state=load(&store,"generic",&bot).unwrap();let now=millis("2026-12-01T12:00:00Z");
        let output=|title:&str|json!({"suggestions":[{"title":title,"why":"仍需处理","ask":"请核对","link":"https://github.com/o/r/pull/12/files"}]});
        apply(&mut state,parse_suggestions(&output("原题"),"first",now).unwrap(),now).unwrap();let id=state.suggestions[0].suggestion_id.clone();
        apply(&mut state,parse_suggestions(&output("更新标题"),"second",now+100).unwrap(),now+100).unwrap();assert_eq!(state.suggestions.len(),1);assert_eq!(state.suggestions[0].suggestion_id,id);assert_eq!(state.suggestions[0].created_ms,now);assert_eq!(state.suggestions[0].title,"更新标题");
    }
}
