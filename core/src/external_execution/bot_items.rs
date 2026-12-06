//! Bot执行事项与作品任务分离；固定来源、事件和回执沿原Bot存储事务提交。
use super::{bot_chats, bots, definition, record_digest, sessions::SessionBroker};
use crate::{Error, Result, collaboration::CollaborationHub, domain::{bots::Bot, digest, ensure, id}, infrastructure::store::Store, local_settings::LocalSettings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, BTreeSet}, path::Path};

const MAX:u64=9_007_199_254_740_991;
const AUTHOR:&str="author-items";
const DAY:u64=86_400_000;
#[path="bot_item_replies.rs"]
mod replies;
#[path="bot_item_questions.rs"]
mod questions;
#[derive(Clone,Debug,PartialEq,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Source { client:String, session_id:String, thread_id:Option<String>, bot_ref:Value }
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    version:u32,item_id:String,bot_id:String,work_ref:Value,source:Source,number:u64,revision:u64,
    title:String,description:Option<String>,done_means:Option<String>,status:String,wait:Option<String>,question:Option<String>,close_note:Option<String>,
    links:Vec<Value>,events:Vec<u64>,others_last_event_id:u64,snoozed_until:Option<u64>,
    created_ms:u64,updated_ms:u64,last_activity_ms:u64,closed_ms:Option<u64>,
    #[serde(default,skip_serializing_if="Option::is_none")] ask:Option<questions::Ask>,
    #[serde(default,skip_serializing_if="Option::is_none")] ask_event_id:Option<u64>,
}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {version:u32,revision:u64,next_number:u64,next_event:u64,ids:Vec<String>}
fn now()->u64{std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64}
fn open(status:&str)->bool{matches!(status,"planned"|"working"|"waiting"|"needs_you")}
fn increment(value:u64)->Result<u64>{value.checked_add(1).filter(|value|*value<=MAX).ok_or_else(||Error::new("hetu.budget_exceeded","事项修订达到上限。"))}
fn path(item:&str)->Result<String>{crate::domain::checked_id(item,"botitem")?;Ok(format!("items/records/{item}.json"))}
fn event_path(item:&str,event:u64)->Result<String>{crate::domain::checked_id(item,"botitem")?;ensure(event>0&&event<=MAX,"invalid_input","事项事件身份无效。")?;Ok(format!("items/events/{item}/{event}.json"))}
fn index(store:&Store)->Result<Index>{
    if !store.exists("items/index.json")?{return Ok(Index{version:1,revision:1,next_number:1,next_event:1,ids:Vec::new()});}
    let value:Index=serde_json::from_slice(&store.read("items/index.json")?)?;
    ensure(value.version==1&&[value.revision,value.next_number,value.next_event].iter().all(|n|*n>0&&*n<=MAX)&&value.ids.len()<=4096&&value.ids.iter().collect::<BTreeSet<_>>().len()==value.ids.len(),"hetu.integrity_failure","事项目录损坏，原记录保持。")?;
    for item in &value.ids{crate::domain::checked_id(item,"botitem")?;}Ok(value)
}
fn reference(item:&Item)->Result<Value>{Ok(json!({"bot_id":item.bot_id,"item_id":item.item_id,"revision":item.revision,"sha256":record_digest(item)?}))}
pub(super) fn attachment_host(directory: &Path, method: &str, input: &Value) -> Result<Value> {
    let store = bots::open(directory)?;
    if method == "attachments/item-references" {
        let owners = input.as_array().filter(|rows| rows.len() <= 1024)
            .ok_or_else(|| Error::new("invalid_input", "附件回收需要确切事项清单。"))?;
        // The caller holds the attachment store lock. A waiting publisher makes
        // this pass inconclusive. A new publisher must verify under that lock.
        let _publication = store.item_attachment_publication_lock()?;
        let _visibility = store.read_lock()?;
        let mut ids = BTreeSet::new();
        let mut remaining_events = 16_384usize;
        for owner in owners {
            let (bot, item) = attachment_item(&store, owner)?;
            collect_item_refs(&store, &bot, &item, &mut remaining_events, &mut ids)?;
        }
        return Ok(json!({"referenced":ids}));
    }
    if method == "attachments/item-begin" {
        let schema = definition("bot_items");
        let selected = super::validation_schema(&schema,input);
        let validator = jsonschema::validator_for(selected.as_ref().unwrap_or(&schema))
            .map_err(|_| Error::new("hetu.integrity_failure", "事项合同无效。"))?;
        ensure(input["method"]=="items_attachment_begin" && validator.is_valid(input),
            "invalid_input", "事项附件需要固定文件声明。")?;
        let bot = bots::read_bot(&store, input["bot_id"].as_str().unwrap())?;
        return replies::attachment_request_with_format(directory,&store,&bot,input,true);
    }
    ensure(method == "attachments/item-scope", "invalid_input", "事项附件宿主入口无效。")?;
    let _visibility = store.read_lock()?;
    let (bot, item) = attachment_item(&store, input)?;
    let target = replies::chat_target(&store, &bot, &item)?
        .ok_or_else(|| Error::new("not_found", "事项没有可核对的接收聊天，附件输入保持。"))?;
    let broker = SessionBroker::new(directory, &target.source.client)?;
    Ok(json!({"profile":broker.profile_path(),"owner":{"work_ref":bot.work_ref,"bot_id":bot.bot_id,"item_id":item.item_id}}))
}

fn attachment_item(store: &Store, owner: &Value) -> Result<(Bot, Item)> {
    ensure(owner.as_object().is_some_and(|fields| fields.len() == 2),
        "invalid_input", "附件核对需要确切Bot及事项。")?;
    let bot_id = owner["bot_id"].as_str().ok_or_else(|| Error::new("invalid_input", "附件核对缺少Bot。"))?;
    let item_id = owner["item_id"].as_str().ok_or_else(|| Error::new("invalid_input", "附件核对缺少事项。"))?;
    let bot = bots::read_bot(store, bot_id)?;
    let item = load(store, &bot, item_id)?;
    Ok((bot, item))
}

fn collect_item_refs(store: &Store, bot: &Bot, item: &Item, remaining_events: &mut usize, ids: &mut BTreeSet<String>) -> Result<()> {
    *remaining_events = remaining_events.checked_sub(item.events.len())
        .ok_or_else(|| Error::new("hetu.budget_exceeded", "事项附件事件超出本次核对预算。"))?;
    for event_id in &item.events {
        let event = store.json(&event_path(&item.item_id, *event_id)?)?;
        ensure(event["event_id"]==*event_id && event["item_id"]==item.item_id,
            "hetu.integrity_failure", "事项附件事件身份不同。")?;
        collect_attachment_ids(event.get("attachments"), ids)?;
        if let Some(operation) = event.get("reply_operation") {
            let file = operation.as_str().and_then(|name| name.strip_prefix("operations/")).and_then(|name| name.strip_suffix(".json"))
                .filter(|name| is_sha256(name)).ok_or_else(|| Error::new("hetu.integrity_failure", "原事项回复回执位置无效。"))?;
            let record = store.json(&format!("operations/{file}.json"))?;
            let request = &record["reply"]["request"];
            ensure(record["item_bot_id"]==bot.bot_id && record["result"]["item_ref"]["item_id"]==item.item_id
                && record["result"]["event_id"]==*event_id && request["method"]=="item_reply"
                && request.get("attachments")==event.get("attachments"),
                "hetu.integrity_failure", "原事项回复与附件事件不同。")?;
            collect_attachment_ids(request.get("attachments"), ids)?;
        }
    }
    Ok(())
}

fn collect_attachment_ids(value: Option<&Value>, ids: &mut BTreeSet<String>) -> Result<()> {
    let Some(value) = value else { return Ok(()); };
    let refs = value.as_array().filter(|rows| rows.len() <= 30)
        .ok_or_else(|| Error::new("hetu.integrity_failure", "原事项附件列表损坏。"))?;
    for reference in refs {
        let id = reference["attachment_id"].as_str().filter(|id| id.strip_prefix("attachment_").is_some_and(is_sha256))
            .ok_or_else(|| Error::new("hetu.integrity_failure", "原事项附件身份损坏。"))?;
        ensure(ids.len() < 16_384 || ids.contains(id), "hetu.budget_exceeded", "原事项附件超出核对预算。")?;
        ids.insert(id.to_owned());
    }
    Ok(())
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}
fn load(store:&Store,bot:&Bot,item_id:&str)->Result<Item>{
    let item:Item=serde_json::from_slice(&store.read(&path(item_id)?)?)?;
    ensure(item.version==1&&item.item_id==item_id&&item.bot_id==bot.bot_id&&item.work_ref==bot.work_ref&&item.revision>0&&item.revision<=MAX&&item.number>0&&item.number<=MAX&&[item.created_ms,item.updated_ms,item.last_activity_ms].iter().all(|time|*time<=MAX)&&item.events.len()<=4096&&!item.events.is_empty()&&item.events.windows(2).all(|pair|pair[0]<pair[1])&&item.others_last_event_id<=*item.events.last().unwrap()&&(open(&item.status)||matches!(item.status.as_str(),"done"|"canceled")),"hetu.integrity_failure","事项与原Bot、作品或版本不同，原记录保持。")?;
    ensure(item.ask.is_some()==item.ask_event_id.is_some()&&item.ask_event_id.is_none_or(|event|item.events.contains(&event)),"hetu.integrity_failure","原问题事件无法核对。")?;
    validate_fields(&serde_json::to_value(&item)?)?;Ok(item)
}
fn check_ref(item:&Item,input:&Value)->Result<()>{ensure(reference(item)?==input["expected_item_ref"],"revision_conflict","事项已变化，本次输入保持，请核对原事项。")}
fn text(value:&str,max:usize,required:bool,single:bool)->Result<()> {
    ensure((!required||!value.trim().is_empty())&&value.chars().count()<=max&&!value.chars().any(|c|c.is_control()&&(single||!matches!(c,'\r'|'\n'|'\t'))),"invalid_input","事项文字为空、超出预算或包含控制字符。")
}
fn validate_fields(value:&Value)->Result<()> {
    for (name,max,single) in [("title",200,true),("description",20000,false),("done_means",2000,false),("wait",200,true),("question",8000,false),("close_note",8000,false)]{
        if let Some(word)=value[name].as_str(){text(word,max,name=="title",single)?;}
    }
    if value["status"]=="waiting"{ensure(value["wait"].as_str().is_some_and(|word|!word.trim().is_empty()),"invalid_input","等待中的事项须说明正在等什么。")?;}
    if value["status"]=="needs_you"{ensure(value["question"].as_str().is_some_and(|word|!word.trim().is_empty()),"invalid_input","需要作者的事项须提供确切问题。")?;}
    if value["ask"].is_object(){let ask:questions::Ask=serde_json::from_value(value["ask"].clone())?;ask.validate()?;ensure(value["status"]=="needs_you"&&value["question"]==ask.words(),"invalid_input","结构化问题须属于需要作者状态，文字与选项一同保存。")?;}
    if let Some(links)=value["links"].as_array(){
        ensure(links.len()<=1000,"hetu.budget_exceeded","事项链接达到上限。")?;
        let mut unique=BTreeSet::new();
        for link in links{let raw=link["ref"].as_str().unwrap_or("");let url=url::Url::parse(raw).map_err(|_|Error::new("invalid_input","事项链接无效。"))?;
            ensure(link["kind"]=="url"&&raw.len()<=2048&&matches!(url.scheme(),"http"|"https")&&url.host_str().is_some()&&url.username().is_empty()&&url.password().is_none()&&unique.insert(raw),"invalid_input","事项链接重复、包含凭据或不受支持。")?;
            ensure(!url.query_pairs().chain(url::form_urlencoded::parse(url.fragment().unwrap_or("").as_bytes())).any(|(name,_)|{let name=name.to_lowercase().replace(['_','-'],"");name=="sig"||["token","secret","passw","apikey","signature","credential","auth"].iter().any(|key|name.contains(key))}),"invalid_input","事项链接不能携带凭据参数。")?;
        }
    }Ok(())
}
fn group(item:&Item,now:u64)->&str{
    if !open(&item.status){return "closed";}
    if item.snoozed_until.is_some_and(|until|until>now){return "snoozed";}
    let activity=item.last_activity_ms.max(item.snoozed_until.filter(|until|*until<=now).unwrap_or(0));
    if now.saturating_sub(activity)>=5*DAY*if item.status=="planned"{3}else{1}{return "stale";}
    &item.status
}
fn summary(item:&Item,now:u64)->Result<Value>{let mut value=json!({"item_ref":reference(item)?,"number":item.number,"title":item.title,"status":item.status,"group":group(item,now),"source":item.source,"wait":item.wait,"question_gist":item.question.as_ref().map(|word|word.lines().next().unwrap_or("").chars().take(200).collect::<String>()),"snoozed_until":item.snoozed_until,"last_event_id":item.events.last(),"others_last_event_id":item.others_last_event_id,"last_activity_ms":item.last_activity_ms,"created_ms":item.created_ms,"updated_ms":item.updated_ms,"closed_ms":item.closed_ms,"links_total":item.links.len(),"work_completion_authority":false});if let Some(ask)=&item.ask{value["ask_preview"]=ask.preview();value["question_gist"]=json!(ask.gist().chars().take(200).collect::<String>());}Ok(value)}
fn seen_path(bot:&Bot)->Result<String>{Ok(format!("items/seen/{}.json",record_digest(&json!([AUTHOR,bot.bot_id]))?))}
fn check_source(store:&Store,client:&str,bot:&Bot,input:&Value,reader:impl Fn(&str,Value)->Result<Option<Value>>)->Result<(Source,Value)>{
    let session=input["session_id"].as_str().unwrap_or("");crate::domain::ensure(session.starts_with("terminal-")&&!session.contains(['/', '\\']),"invalid_input","事项需要原Bot聊天。")?;
    let saved=store.json(&format!("sessions/{session}.json"))?;let fixed:Bot=serde_json::from_value(saved["bot"].clone())?;fixed.validate()?;
    ensure(saved["session_id"]==session&&fixed.bot_id==bot.bot_id&&fixed.work_ref==bot.work_ref&&fixed.reference()?==saved["bot_ref"]&&(saved.get("publication").is_none()||saved["publication"]=="published"),"forbidden","事项来源不是此Bot的已登记聊天。")?;
    let owner=saved["client"].as_str().ok_or_else(||Error::new("hetu.integrity_failure","原Bot聊天缺少客户端。"))?;
    let providers:Value=serde_json::from_str(include_str!("../../../contracts/external-ai/providers.json"))?;
    let execution=saved.get("execution").unwrap_or(&saved["bot"]["config"]["execution"]);
    ensure(owner==client||providers.as_array().unwrap().iter().any(|provider|provider["id"]==execution["provider_id"]&&provider["context"]==client),"forbidden","事项调用客户端与原聊天引擎不符。")?;
    bot.check_session_continuation(&fixed)?;
    let value=reader(owner,json!({"method":"describe","session_id":session}))?.ok_or_else(||Error::new("hetu.runtime_unavailable","原Bot宿主未连接，没有创建替代聊天。"))?;
    ensure(value["session_id"]==session&&value["generation"]==input["generation"]&&value["work_ref"]==bot.work_ref&&value["bot_context"]==bot_chats::fixed_context(&saved)?&&value["bot_context"]["background_run"].is_null(),"forbidden","事项来源的原角色、作品或输入代次无法核对。")?;
    let source=Source{client:owner.into(),session_id:session.into(),thread_id:value["thread_id"].as_str().map(str::to_owned),bot_ref:saved["bot_ref"].clone()};
    // 能证明的是已认证Agent及固定来源，不把调用者提交的会话身份当原生Bot发言。
    let actor=json!({"kind":"agent","client":client,"source_session_id":session});Ok((source,actor))
}
pub(super) fn request(client:&str,directory:&Path,input:&Value,author:bool)->Result<Value>{
    let schema=definition(if author{"bot_items"}else{"bots"});let selected=super::validation_schema(&schema,input);let validator=jsonschema::validator_for(selected.as_ref().unwrap_or(&schema)).map_err(|_|Error::new("hetu.integrity_failure","事项合同无效。"))?;
    ensure(validator.is_valid(input),"invalid_input","事项参数须使用原Bot及固定引用。")?;
    let store=bots::open(directory)?;let bot=bots::read_bot(&store,input["bot_id"].as_str().unwrap())?;
    let verify=||->Result<()>{if !author{CollaborationHub::open(directory,client)?.verify_external_work(&bot.work_ref)?;if let Some(work)=input.get("work_ref"){ensure(*work==bot.work_ref,"forbidden","事项不属于此作品。")?;}}Ok(())};verify()?;
    let method=input["method"].as_str().unwrap();
    if method.starts_with("items_attachment_"){ensure(author,"forbidden","事项附件从当前作者工作面交接。")?;return replies::attachment_request(directory,&store,&bot,input);}
    if method=="operation"{let value={let _lock=store.read_lock()?;let value=store.json(&bots::operation_path(AUTHOR,input["operation_key"].as_str().unwrap())?)?;ensure(value["item_bot_id"]==bot.bot_id,"forbidden","原事项决定属于其他Bot。")?;value};return replies::recover(directory,&store,value);}
    if method=="items_reply"{ensure(author,"forbidden","事项回复仅由当前作者工作面发起。")?;return replies::reply(directory,&store,&bot,input);}
    if matches!(method,"items_list"|"items_get"|"items_events"|"items_text"|"items_links"){let _lock=store.read_lock()?;return read(&store,&bot,input,now());}
    let principal=if author{AUTHOR}else{client};let operation=bots::operation_path(principal,input["operation_key"].as_str().unwrap())?;
    {let _lock=store.read_lock()?;if let Some(record)=bots::replay(&store,&operation,input)?{return Ok(record);}}
    let source=if author{None}else{Some(check_source(&store,client,&bot,input,|owner,query|SessionBroker::new(directory,owner)?.read_existing(query))?)};
    let actor=source.as_ref().map(|(_,actor)|actor.clone()).unwrap_or_else(||json!({"kind":"owner"}));
    let apply=||->Result<Value>{let _lock=bots::dispatch_lock(&store)?;store.recover()?;verify()?;if let Some(record)=bots::replay(&store,&operation,input)?{return Ok(record);}
        ensure(bots::read_bot(&store,&bot.bot_id)?.reference()?==bot.reference()?,"revision_conflict","原Bot已经变化，事项输入保持。")?;
        write(&store,&bot,input,source.as_ref().map(|(source,_)|source),&actor,&operation,now(),None)
    };
    if author{return apply();}
    LocalSettings::open_default()?.with_execution_policy(|mode,_|{ensure(mode=="auto","hetu.execution_confirmation_required","请确认本次固定事项变更。")?;apply()})
}
fn read(store:&Store,bot:&Bot,input:&Value,clock:u64)->Result<Value>{
    let at=input["at_ms"].as_u64().unwrap_or(clock);ensure(at<=clock&&clock-at<=DAY,"invalid_input","事项列表的固定时刻已失效，请重新读取。")?;let clock=at;
    let catalog=index(store)?;let method=input["method"].as_str().unwrap();
    if method=="items_list"{
        if input.get("expected_catalog_revision").is_some(){ensure(input["expected_catalog_revision"]==catalog.revision,"revision_conflict","事项目录已变化，请重新读取同一Bot。")?;}
        let mut rows=Vec::new();for item_id in &catalog.ids{let value:Value=store.json(&path(item_id)?)?;if value["bot_id"]==bot.bot_id{rows.push(load(store,bot,item_id)?);}}
        let saved_seen=if store.exists(&seen_path(bot)?)?{store.json(&seen_path(bot)?)?["through_event_id"].as_u64().ok_or_else(||Error::new("hetu.integrity_failure","事项已读水位无效。"))?}else{0};let seen=input["seen_event_id"].as_u64().unwrap_or(saved_seen);ensure(seen<catalog.next_event,"invalid_input","事项已读视图超出原事件范围。")?;
        let groups=["needs_you","working","waiting","planned","snoozed","stale","closed"];let mut counts=BTreeMap::new();for item in &rows{*counts.entry(group(item,clock).to_owned()).or_insert(0)+=1;}
        rows.sort_by_key(|item|(groups.iter().position(|name|*name==group(item,clock)).unwrap_or(6),!(item.others_last_event_id>seen),if group(item,clock)=="snoozed"{item.snoozed_until.unwrap_or(MAX)}else{MAX-item.last_activity_ms},std::cmp::Reverse(item.number)));
        let offset=input["offset"].as_u64().unwrap_or(0) as usize;let limit=input["limit"].as_u64().unwrap_or(50) as usize;ensure(offset<=rows.len(),"invalid_input","事项目录偏移越界。")?;
        let mut shown=Vec::new();for item in rows.iter().skip(offset).take(limit){shown.push(summary(item,clock)?);if serde_json::to_vec(&shown)?.len()>48000{shown.pop();break;}}
        let end=offset+shown.len();return Ok(json!({"bot_ref":bot.reference()?,"catalog_revision":catalog.revision,"items":shown,"groups":counts,"total":rows.len(),"next_offset":if end<rows.len(){json!(end)}else{Value::Null},"through_event_id":rows.iter().filter_map(|item|item.events.last()).max().copied().unwrap_or(0),"seen_event_id":seen,"now_ms":clock}));
    }
    let item_id=input["item_id"].as_str().or_else(||input["expected_item_ref"]["item_id"].as_str()).unwrap();let item=load(store,bot,item_id)?;
    if method!="items_get"{check_ref(&item,input)?;}
    if method=="items_get"{let mut value=summary(&item,clock)?;for (field,word) in [("description",&item.description),("done_means",&item.done_means),("question",&item.question),("close_note",&item.close_note)]{let body=word.as_deref().unwrap_or("");if body.len()<=8000{value[field]=word.clone().map(Value::String).unwrap_or(Value::Null);}else{value[format!("{field}_read")]=json!({"method":"items_text","bot_id":bot.bot_id,"expected_item_ref":reference(&item)?,"field":field,"sha256":digest(body.as_bytes()),"total_chars":body.chars().count()});}}
        if let Some(ask)=&item.ask{value["ask"]=serde_json::to_value(ask)?;value["ask_state"]=questions::state(store,&item)?;}
        value["links"]=json!(item.links.iter().take(8).collect::<Vec<_>>());value["events_total"]=json!(item.events.len());value["chat_target"]=replies::chat_target(store,bot,&item)?.map(|target|target.view()).unwrap_or(Value::Null);return Ok(value);}
    if method=="items_text"{
        let event;if input["field"]=="event"{let event_id=input["event_id"].as_u64().ok_or_else(||Error::new("invalid_input","请提供原事件。"))?;ensure(item.events.contains(&event_id),"forbidden","事件不属于此事项。")?;event=store.json(&event_path(&item.item_id,event_id)?)?["text"].as_str().unwrap_or("").to_owned();}else{event=String::new();}
        let body=match input["field"].as_str(){Some("description")=>item.description.as_deref(),Some("done_means")=>item.done_means.as_deref(),Some("question")=>item.question.as_deref(),Some("close_note")=>item.close_note.as_deref(),Some("event")=>Some(event.as_str()),_=>None}.unwrap_or("");
        let offset=input["offset"].as_u64().unwrap_or(0) as usize;let limit=input["limit"].as_u64().unwrap_or(4000) as usize;let total=body.chars().count();ensure(offset<=total,"invalid_input","事项文本偏移越界。")?;let end=(offset+limit).min(total);
        return Ok(json!({"item_ref":reference(&item)?,"field":input["field"],"text":body.chars().skip(offset).take(limit).collect::<String>(),"sha256":digest(body.as_bytes()),"offset":offset,"next_offset":if end<total{json!(end)}else{Value::Null},"total_chars":total}));
    }
    if method=="items_links"{let offset=input["offset"].as_u64().unwrap_or(0) as usize;let limit=input["limit"].as_u64().unwrap_or(20) as usize;ensure(offset<=item.links.len(),"invalid_input","事项链接偏移越界。")?;return Ok(json!({"item_ref":reference(&item)?,"links":item.links.iter().skip(offset).take(limit).collect::<Vec<_>>(),"total":item.links.len(),"next_offset":if offset+limit<item.links.len(){json!(offset+limit)}else{Value::Null}}));}
    let offset=input["offset"].as_u64().unwrap_or(0) as usize;let limit=input["limit"].as_u64().unwrap_or(20) as usize;ensure(offset<=item.events.len(),"invalid_input","事项事件偏移越界。")?;let mut rows=Vec::new();
    for event in item.events.iter().rev().skip(offset).take(limit){let mut value=store.json(&event_path(&item.item_id,*event)?)?;replies::project_event(store,&mut value)?;if value["text"].as_str().is_some_and(|body|body.len()>8000){let body=value["text"].as_str().unwrap();value["text_read"]=json!({"method":"items_text","bot_id":bot.bot_id,"expected_item_ref":reference(&item)?,"field":"event","event_id":event,"sha256":digest(body.as_bytes()),"total_chars":body.chars().count()});value["text"]=Value::Null;}rows.push(value);if serde_json::to_vec(&rows)?.len()>48000{rows.pop();break;}}
    let end=offset+rows.len();Ok(json!({"item_ref":reference(&item)?,"events":rows,"offset":offset,"next_offset":if end<item.events.len(){json!(end)}else{Value::Null},"total":item.events.len()}))
}
fn write(store:&Store,bot:&Bot,input:&Value,source:Option<&Source>,actor:&Value,operation:&str,clock:u64,reply:Option<Value>)->Result<Value>{
    let mut catalog=index(store)?;let method=input["method"].as_str().unwrap();let mut writes=BTreeMap::new();
    let result=if matches!(method,"items_set_many"|"items_snooze_many"){
        let refs=input["expected_item_refs"].as_array().ok_or_else(||Error::new("invalid_input","请固定所选事项版本。"))?;
        ensure(!refs.is_empty()&&refs.len()<=100,"invalid_input","每次请选择一至一百个事项。")?;
        let mut ids=BTreeSet::new();let mut results=Vec::new();
        for reference in refs{
            let item_id=reference["item_id"].as_str().unwrap_or("");ensure(ids.insert(item_id),"invalid_input","同一事项不能在一批中重复。")?;
            let mut entry=json!({"method":if method=="items_set_many"{"items_set"}else{"items_snooze"},"bot_id":bot.bot_id,"expected_item_ref":reference,"operation_key":input["operation_key"]});
            if method=="items_set_many"{entry["patch"]=input["patch"].clone();}else{entry["until_ms"]=input["until_ms"].clone();}
            let item=stage_write(store,bot,&entry,source,actor,operation,clock,None,&mut catalog,&mut writes)?;
            results.push(json!({"item_ref":item["result"]["item_ref"],"event_id":item["result"]["event_id"]}));
        }
        let result=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"item_bot_id":bot.bot_id,"result":{"items":results,"catalog_revision":catalog.revision,"sent":false,"work_completion_authority":false}});
        // 只保存一个父回执；前面准备的逐项记录尚未落盘，任一冲突均全部放弃。
        writes.insert(operation.into(),serde_json::to_vec(&result)?);result
    }else{stage_write(store,bot,input,source,actor,operation,clock,reply,&mut catalog,&mut writes)?};
    store.transaction(&writes)?;Ok(result)
}
fn stage_write(store:&Store,bot:&Bot,input:&Value,source:Option<&Source>,actor:&Value,operation:&str,clock:u64,reply:Option<Value>,catalog:&mut Index,writes:&mut BTreeMap<String,Vec<u8>>)->Result<Value>{
    let method=input["method"].as_str().unwrap();
    if method=="items_seen"{
        ensure(input["expected_catalog_revision"]==catalog.revision&&input["through_event_id"].as_u64().is_some_and(|event|event<catalog.next_event),"revision_conflict","事项列表已变化，没有推进旧列表的已读水位。")?;
        let file=seen_path(bot)?;let before=if store.exists(&file)?{store.json(&file)?["through_event_id"].as_u64().unwrap_or(0)}else{0};let through=before.max(input["through_event_id"].as_u64().unwrap());
        let result=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"item_bot_id":bot.bot_id,"result":{"through_event_id":through}});writes.insert(file,serde_json::to_vec(&json!({"bot_id":bot.bot_id,"through_event_id":through}))?);writes.insert(operation.into(),serde_json::to_vec(&result)?);return Ok(result);
    }
    let mut item;if method=="items_add"{
        ensure(catalog.ids.len()<4096,"hetu.budget_exceeded","事项目录达到预算。")?;
        let source=source.ok_or_else(||Error::new("forbidden","新事项必须来自已核对的Agent聊天。"))?;
        item=Item{version:1,item_id:id("botitem"),bot_id:bot.bot_id.clone(),work_ref:bot.work_ref.clone(),source:source.clone(),number:catalog.next_number,revision:0,title:input["title"].as_str().unwrap().trim().into(),description:input["description"].as_str().map(str::to_owned),done_means:input["done_means"].as_str().map(str::to_owned),status:input["status"].as_str().unwrap_or("planned").into(),wait:input["wait"].as_str().map(str::to_owned),question:input["question"].as_str().map(str::to_owned),close_note:None,links:input["links"].as_array().cloned().unwrap_or_default(),events:Vec::new(),others_last_event_id:0,snoozed_until:None,created_ms:clock,updated_ms:clock,last_activity_ms:clock,closed_ms:None,ask:None,ask_event_id:None};
        if input["ask"].is_object(){let ask=questions::Ask::parse(input["ask"].clone())?;ensure(input["question"].is_null()||input["question"]==ask.words(),"invalid_input","问题正文与结构化问题不同。")?;item.question=Some(ask.words());item.ask=Some(ask);item.ask_event_id=Some(catalog.next_event);}
        ensure(open(&item.status),"invalid_input","新事项须使用开放状态。")?;catalog.next_number=increment(catalog.next_number)?;catalog.ids.push(item.item_id.clone());
    }else{item=load(store,bot,input["expected_item_ref"]["item_id"].as_str().unwrap())?;check_ref(&item,input)?;
        if let Some(source)=source{ensure(source.client==item.source.client&&source.session_id==item.source.session_id,"forbidden","Agent只能修改原来源聊天的事项。")?;}
    }
    let kind=match method{
        "items_add"=>"made",
        "items_set"=>{let patch=&input["patch"];ensure(open(&item.status)||matches!(patch["status"].as_str(),Some("planned"|"working")),"item_closed","事项已关闭；明确重新打开为计划中或进行中后再修改。")?;
            if source.is_some()&&item.status=="canceled"{let mut owner_canceled=false;for event in item.events.iter().rev(){let saved=store.json(&event_path(&item.item_id,*event)?)?;if saved["kind"]=="status"{owner_canceled=saved["status"]=="canceled"&&saved["actor"]["kind"]=="owner";break;}}ensure(!owner_canceled,"forbidden","作者已取消此事项，请保留原决定；可以评论，不能自行恢复执行。")?;}
            let mut next=serde_json::to_value(&item)?;for (field,value) in patch.as_object().unwrap(){next[field]=value.clone();}
            let from=item.status.clone();item=serde_json::from_value(next)?;
            if patch.get("ask").is_some(){if patch["ask"].is_object(){let ask=questions::Ask::parse(patch["ask"].clone())?;ensure(patch["question"].is_null()||patch["question"]==ask.words(),"invalid_input","问题正文与结构化问题不同。")?;item.question=Some(ask.words());item.ask=Some(ask);item.ask_event_id=Some(catalog.next_event);}else{item.ask=None;item.ask_event_id=None;}}
            else if patch.get("question").is_some(){item.ask=None;item.ask_event_id=None;}
            if item.status!="needs_you"{item.ask=None;item.ask_event_id=None;}
            if from!=item.status{if item.status!="waiting"{item.wait=None;}if item.status!="needs_you"{item.question=None;}if open(&item.status){item.close_note=None;item.closed_ms=None;}else{item.closed_ms=Some(clock);}if !open(&item.status)||item.status=="needs_you"{item.snoozed_until=None;}"status"}else{"edited"}
        },
        "items_comment"|"items_reply"=>{text(input["text"].as_str().unwrap(),8000,true,false)?;if method=="items_reply"{questions::check_reply(store,&item,input)?;}"commented"},
        "items_snooze"=>{ensure(open(&item.status),"item_closed","已关闭事项不能延后。")?;let until=input["until_ms"].as_u64();ensure(until.is_none_or(|until|until>clock&&until-clock<=365*DAY),"invalid_input","延后时间须在未来一年内。")?;item.snoozed_until=until;if until.is_some(){"snoozed"}else{"unsnoozed"}},
        _=>return Err(Error::new("invalid_input","不支持此事项变更。")),
    };
    validate_fields(&serde_json::to_value(&item)?)?;ensure(item.events.len()<4096,"hetu.budget_exceeded","事项事件达到预算。")?;
    let event=catalog.next_event;catalog.next_event=increment(event)?;catalog.revision=increment(catalog.revision)?;item.revision=increment(item.revision)?;item.updated_ms=clock;if !matches!(kind,"snoozed"|"unsnoozed"){item.last_activity_ms=clock;}item.events.push(event);if actor["kind"]!="owner"{item.others_last_event_id=event;}
    let mut saved=json!({"event_id":event,"item_id":item.item_id,"revision":item.revision,"kind":kind,"actor":actor,"at_ms":clock,"text":input["text"],"status":item.status,"wait":item.wait,"snoozed_until":item.snoozed_until});
    if item.ask_event_id==Some(event){saved["ask"]=serde_json::to_value(&item.ask)?;}
    if let Some(fixed)=input.get("reply_to"){saved["reply_to"]=fixed.clone();}
    if let Some(attachments)=input.get("attachments"){saved["attachments"]=attachments.clone();}
    if method=="items_set"{saved["changed_fields"]=json!(input["patch"].as_object().unwrap().keys().collect::<Vec<_>>());}
    let mut result=json!({"state":if reply.is_some(){"unknown"}else{"succeeded"},"operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"item_bot_id":bot.bot_id,"result":{"item_ref":reference(&item)?,"event_id":event,"catalog_revision":catalog.revision,"sent":false,"work_completion_authority":false}});
    if let Some(reply)=reply{saved["reply_operation"]=json!(operation);result["reply"]=reply;result["result"]["delivery"]=json!("unknown");}
    writes.insert(path(&item.item_id)?,serde_json::to_vec(&item)?);writes.insert(event_path(&item.item_id,event)?,serde_json::to_vec(&saved)?);writes.insert("items/index.json".into(),serde_json::to_vec(&catalog)?);writes.insert(operation.into(),serde_json::to_vec(&result)?);Ok(result)
}

#[cfg(test)]
#[path="bot_items_tests.rs"]
mod tests;
