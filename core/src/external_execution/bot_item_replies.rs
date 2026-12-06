//! 作者事项回复固定原聊天与原宿主操作；回读只查询，不重发未知输入。
use super::*;

pub(super) struct ChatTarget {pub(super) source:Source,pub(super) descriptor:Value,fallback:bool,is_home:bool}
impl ChatTarget {
    pub(super) fn view(&self)->Value{json!({"session_id":self.source.session_id,"is_home":self.is_home,"fallback":self.fallback})}
}
/// 作者已选择的字节沿事项Owner暂存，Core不根据附件参数读取本机路径。
pub(super) fn attachment_request(directory:&Path,store:&Store,bot:&Bot,input:&Value)->Result<Value>{
    attachment_request_with_format(directory,store,bot,input,false)
}
pub(super) fn attachment_request_with_format(directory:&Path,store:&Store,bot:&Bot,input:&Value,tracked:bool)->Result<Value>{
    let target={let _lock=store.read_lock()?;let item=load(store,bot,input["item_id"].as_str().unwrap())?;chat_target(store,bot,&item)?.ok_or_else(||Error::new("not_found","事项没有可核对的接收聊天，附件输入保持。"))?};
    let mut fields=input.clone();let method=input["method"].as_str().unwrap().strip_prefix("items_attachment_").unwrap();
    fields["method"]=json!(method);for key in ["bot_id","item_id"]{fields.as_object_mut().unwrap().remove(key);}
    let mut request=json!({"method":"item_attachment","session_id":target.source.session_id,"attachment_owner":{"work_ref":bot.work_ref,"bot_id":bot.bot_id,"item_id":input["item_id"]},"attachment_input":fields,"operation_key":input["operation_key"].as_str().unwrap_or("attachment-read")});
    if tracked { request["tracked_publication"]=json!(true); }
    SessionBroker::new(directory,&target.source.client)?.exchange(request)
}
/// 只在确证原记录不存在时回到主聊天；停止、读错和身份冲突均不触发回退。
pub(super) fn chat_target(store:&Store,bot:&Bot,item:&Item)->Result<Option<ChatTarget>>{
    let original=format!("sessions/{}.json",item.source.session_id);
    let home=bot_chats::home(store,&item.source.client,&bot.bot_id)?;
    let (source,descriptor,fallback)=if store.exists(&original)?{
        (item.source.clone(),store.json(&original)?,false)
    }else if let Some(descriptor)=home.clone(){
        let session=descriptor["session_id"].as_str().ok_or_else(||Error::new("hetu.integrity_failure","当前主聊天身份缺失。"))?;
        (Source{client:item.source.client.clone(),session_id:session.into(),thread_id:None,bot_ref:descriptor["bot_ref"].clone()},descriptor,true)
    }else{return Ok(None);};
    let fixed:Bot=serde_json::from_value(descriptor["bot"].clone())?;fixed.validate()?;
    ensure(descriptor["session_id"]==source.session_id&&descriptor["client"]==source.client&&fixed.bot_id==bot.bot_id&&fixed.work_ref==bot.work_ref&&fixed.reference()?==descriptor["bot_ref"]&&descriptor["bot_ref"]==source.bot_ref&&(descriptor.get("publication").is_none()||descriptor["publication"]=="published"),"forbidden","事项聊天目标与原Bot、作品或客户端不同。")?;
    let is_home=home.is_some_and(|value|value["session_id"]==source.session_id);
    Ok(Some(ChatTarget{source,descriptor,fallback,is_home}))
}

pub(super) fn reply(directory:&Path,store:&Store,bot:&Bot,input:&Value)->Result<Value>{
    let file=bots::operation_path(AUTHOR,input["operation_key"].as_str().unwrap())?;
    let existing={let _lock=store.read_lock()?;bots::replay(store,&file,input)?};
    if let Some(record)=existing{return recover(directory,store,record);}
    let (item,target)={let _lock=store.read_lock()?;let item=load(store,bot,input["expected_item_ref"]["item_id"].as_str().unwrap())?;check_ref(&item,input)?;
        let target=chat_target(store,bot,&item)?.ok_or_else(||Error::new("not_found","事项来源聊天已不存在，尚无可接续的主聊天；回复输入保持。"))?;(item,target)};
    let descriptor=&target.descriptor;let broker=SessionBroker::new(directory,&target.source.client)?;
    let snapshot=broker.read_existing(json!({"method":"read","session_id":target.source.session_id,"format":"conversation","limit":1}))?.ok_or_else(||Error::new("hetu.runtime_unavailable","目标聊天尚未连接，回复输入保持，没有启动替代聊天。"))?;
    let intent=prepare(bot,&item,&target.source,descriptor,input,&snapshot)?;
    let mut attachment_publication=None;
    if input["attachments"].as_array().is_some_and(|refs|!refs.is_empty()){
        attachment_publication=Some(store.item_attachment_publication_lock()?);
        let verified=broker.read_existing(json!({"method":"item_attachments_verify","session_id":target.source.session_id,"attachment_owner":{"work_ref":bot.work_ref,"bot_id":bot.bot_id,"item_id":item.item_id},"attachments":input["attachments"],"tracked_publication":true}))?.ok_or_else(||Error::new("hetu.runtime_unavailable","原附件宿主未连接，回复输入保持。"))?;
        ensure(verified["verified"]==true,"hetu.integrity_failure","原附件没有通过宿主核验，回复输入保持。")?;
    }
    let committed=LocalSettings::open_default()?.with_bot_policy(|_,_,enabled|{
        // 此入口仅接受可信作者的明确回复；机器auto/confirm不能阻止作者亲自发送。
        ensure(enabled,"bots_disabled","Bots已停用，原回复输入保持。")?;
        let _lock=bots::dispatch_lock(store)?;store.recover()?;
        if let Some(record)=bots::replay(store,&file,input)?{return Ok((record,false));}
        let current=chat_target(store,bot,&item)?.ok_or_else(||Error::new("revision_conflict","事项聊天目标已经变化，回复输入保持。"))?;
        ensure(current.source==target.source&&current.descriptor==target.descriptor,"revision_conflict","事项聊天目标已经变化，回复输入保持。")?;
        bots::read_bot(store,&bot.bot_id)?.check_session_continuation(&serde_json::from_value(descriptor["bot"].clone())?)?;
        CollaborationHub::open(directory,&item.source.client)?.verify_external_work(&bot.work_ref)?;
        let record=write(store,bot,input,None,&json!({"kind":"owner"}),&file,now(),Some(intent))?;Ok((record,true))
    })?;
    drop(attachment_publication);
    if !committed.1{return recover(directory,store,committed.0);}
    // 此次调用唯一一次派发；意图已与评论、事件同事务保存，任何中断都只查询原键。
    let outcome=broker.exchange_existing(committed.0["reply"]["request"].clone());
    settle(store,committed.0,outcome)
}

pub(super) fn prepare(bot:&Bot,item:&Item,source:&Source,descriptor:&Value,input:&Value,snapshot:&Value)->Result<Value>{
    let fixed:Bot=serde_json::from_value(descriptor["bot"].clone())?;fixed.validate()?;bot.check_session_continuation(&fixed)?;
    ensure(descriptor["session_id"]==source.session_id&&descriptor["client"]==source.client&&fixed.reference()?==descriptor["bot_ref"]&&descriptor["bot_ref"]==source.bot_ref&&(descriptor.get("publication").is_none()||descriptor["publication"]=="published"),"forbidden","事项原聊天与固定来源不同，回复输入保持。")?;
    ensure(snapshot["session_id"]==source.session_id&&snapshot["work_ref"]==bot.work_ref&&snapshot["bot_context"]==bot_chats::fixed_context(descriptor)?&&snapshot["bot_context"]["background_run"].is_null()&&snapshot["generation"].as_u64().is_some(),"forbidden","事项原聊天、角色或输入代次无法核对。")?;
    ensure(snapshot["thread_id"].as_str().is_some_and(|thread|!thread.is_empty()&&source.thread_id.as_deref().is_none_or(|original|original==thread)),"forbidden","事项原线程已变化，没有发送回复。")?;
    ensure(snapshot["capabilities"]["item_reply"]==true,"unsupported_capability","此执行端尚未接入事项回复，请在原聊天继续。")?;
    ensure(snapshot["state"]=="ready"&&snapshot["thread_goal"]["status"]!="active"&&snapshot["requests"].as_array().is_none_or(Vec::is_empty),"hetu.runtime_busy","原聊天仍在处理或等待答复，请稍后发送；输入保持。")?;
    text(input["text"].as_str().unwrap(),8000,true,false)?;
    let key=format!("item-reply-{}",record_digest(&json!([AUTHOR,input["operation_key"]]))?);
    let skipped=input["reply_to"]["skipped"].as_array().filter(|list|!list.is_empty()).map(|list|format!("\n\n作者本次跳过问题序号（从1开始）：{}。",list.iter().filter_map(Value::as_u64).map(|n|(n+1).to_string()).collect::<Vec<_>>().join("、"))).unwrap_or_default();
    let message=format!("固定Bot角色：{}\n{}\n角色说明不扩大作品权限、确认策略或费用授权。\n\n作者对事项 #{}「{}」的回复：\n{}{}\n\n事项固定引用：{}\n请沿此事项及原聊天继续；事项回复不代表作品采纳或定稿。",fixed.config.name,fixed.config.purpose,item.number,item.title,input["text"].as_str().unwrap(),skipped,serde_json::to_string(&reference(item)?)?);
    ensure(message.len()<=60000,"hetu.budget_exceeded","原角色与事项回复超过单次输入预算，评论输入保持。")?;
    let mut intent=json!({"client":source.client,"request":{"method":"item_reply","session_id":source.session_id,"generation":snapshot["generation"],"thread_id":snapshot["thread_id"],"work_ref":bot.work_ref,"expected_bot_context":bot_chats::fixed_context(descriptor)?,"data":message,"display_text":format!("{}：{}",item.title,input["text"].as_str().unwrap()),"operation_key":key}});
    if input.get("attachments").is_some(){intent["request"]["attachments"]=input["attachments"].clone();intent["request"]["attachment_owner"]=json!({"work_ref":bot.work_ref,"bot_id":bot.bot_id,"item_id":item.item_id});}
    Ok(intent)
}

pub(super) fn recover(directory:&Path,store:&Store,record:Value)->Result<Value>{
    if !record["reply"].is_object()||matches!(record["state"].as_str(),Some("succeeded"|"rejected")){return Ok(record);}
    let broker=SessionBroker::new(directory,record["reply"]["client"].as_str().ok_or_else(||Error::new("hetu.integrity_failure","原事项回复缺少宿主身份。"))?)?;
    let result=broker.read_existing(json!({"method":"operation","operation_key":record["reply"]["request"]["operation_key"]}));
    settle(store,record,result)
}

pub(super) fn settle(store:&Store,mut record:Value,result:Result<Option<Value>>)->Result<Value>{
    let outcome=match result{Ok(Some(value))=>value,_=>return Ok(record)};
    let value=if outcome["result"].is_object(){&outcome["result"]}else{&outcome};
    let request=&record["reply"]["request"];
    if outcome["state"]=="rejected"{record["state"]=json!("rejected");record["error"]=outcome["error"].clone();record["result"]["delivery"]=json!("rejected");}
    else if value["delivery"]=="accepted"{
        ensure(value["session_id"]==request["session_id"]&&value["thread_id"]==request["thread_id"]&&value["turn_id"].as_str().is_some(),"hetu.integrity_failure","原事项回复回执与固定线程不同，请保留原记录。")?;
        record["state"]=json!("succeeded");record["result"]["sent"]=json!(true);record["result"]["delivery"]=json!("accepted");record["result"]["turn_id"]=value["turn_id"].clone();
    }else{return Ok(record);}
    let file=bots::operation_path(AUTHOR,record["operation_key"].as_str().unwrap())?;
    let _lock=bots::dispatch_lock(store)?;store.recover()?;let current=store.json(&file)?;
    if matches!(current["state"].as_str(),Some("succeeded"|"rejected")){return Ok(current);}
    ensure(current["request_sha256"]==record["request_sha256"]&&current["reply"]==record["reply"],"hetu.integrity_failure","原回复意图已变化，回执没有覆盖原记录。")?;
    store.transaction(&BTreeMap::from([(file,serde_json::to_vec(&record)?)]))?;Ok(record)
}

pub(super) fn project_event(store:&Store,event:&mut Value)->Result<()>{
    if let Some(file)=event.get("reply_operation").and_then(Value::as_str){
        ensure(file.starts_with("operations/")&&file.ends_with(".json")&&!file.contains(".."),"hetu.integrity_failure","原回复回执位置无效。")?;
        let record=store.json(file)?;ensure(record["result"]["event_id"]==event["event_id"],"hetu.integrity_failure","原回复事件与回执不同。")?;
        event["delivery"]=json!({"state":record["result"]["delivery"],"turn_id":record["result"]["turn_id"],"error":record["error"]["message"]});
        event.as_object_mut().unwrap().remove("reply_operation");
    }Ok(())
}
