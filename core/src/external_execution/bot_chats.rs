//! Bot聊天身份与标题沿原会话描述保存；替换主聊天不重发未知宿主动作。
use super::{bots, record_digest};
use crate::{Error, Result, domain::{bots::Bot, ensure}, infrastructure::store::Store};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const MAX_REVISION: u64 = 9_007_199_254_740_991;
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Chat {
    number: u64,
    revision: u64,
    title: String,
    custom_title: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Head {
    revision: u64,
    home_session_id: Option<String>,
    next_number: u64,
    pending_operation: Option<String>,
}
struct Catalog {
    index: Value,
    key: String,
    head: Head,
    rows: Vec<Value>,
    migration: BTreeMap<String, Vec<u8>>,
}
fn increment(value: u64) -> Result<u64> {
    ensure(value < MAX_REVISION, "hetu.budget_exceeded", "Bot聊天修订或序号已达上限。")?;
    Ok(value + 1)
}
fn valid_title(title: &str, empty: bool) -> Result<()> {
    ensure((empty || !title.trim().is_empty()) && title.chars().count() <= 100 && !title.chars().any(char::is_control), "invalid_input", "聊天名称为空、超出100字或包含控制字符。")
}
fn chat(row: &Value) -> Result<Chat> {
    let value: Chat = serde_json::from_value(row["chat"].clone())?;
    ensure(value.number > 0 && value.number < MAX_REVISION && value.revision > 0 && value.revision <= MAX_REVISION, "hetu.integrity_failure", "Bot聊天元数据损坏，已保留原记录。")?;
    valid_title(&value.title, true)?;
    Ok(value)
}
fn published(row: &Value) -> bool { row.get("publication").is_none() || row["publication"] == "published" }
fn load(store: &Store, client: &str, bot_id: &str) -> Result<Catalog> {
    let mut names = store.entries("sessions")?;
    names.sort();
    let mut rows = Vec::new();
    for name in names {
        if !name.ends_with(".json") { continue; }
        let row = store.json(&format!("sessions/{name}"))?;
        if row["client"] != client || row["bot_ref"]["bot_id"] != bot_id { continue; }
        let id = row["session_id"].as_str().ok_or_else(|| Error::new("hetu.integrity_failure", "Bot会话身份缺失。"))?;
        ensure(name == format!("{id}.json"), "hetu.integrity_failure", "Bot会话描述与原身份不符。")?;
        let fixed: Bot = serde_json::from_value(row["bot"].clone())?;
        fixed.validate()?;
        ensure(fixed.bot_id == bot_id && fixed.reference()? == row["bot_ref"], "hetu.integrity_failure", "Bot会话的原角色快照与引用不同。")?;
        if let Some(state) = row.get("publication") { ensure(matches!(state.as_str(), Some("pending" | "published" | "rejected")), "hetu.integrity_failure", "Bot聊天发布状态无效。")?; }
        rows.push(row);
    }
    ensure(rows.len() <= 4096, "hetu.budget_exceeded", "Bot聊天目录达到预算。")?;
    let legacy = rows.iter().filter(|row| row.get("chat").is_none()).count();
    ensure(legacy == 0 || legacy == rows.len(), "hetu.integrity_failure", "Bot聊天元数据不完整，已保留原记录。")?;
    let mut migration = BTreeMap::new();
    if legacy > 0 {
        for (index, row) in rows.iter_mut().enumerate() {
            row["chat"] = serde_json::to_value(Chat { number: index as u64 + 1, revision: 1, title: String::new(), custom_title: false })?;
            migration.insert(format!("sessions/{}.json", row["session_id"].as_str().unwrap()), serde_json::to_vec(row)?);
        }
    }
    let mut numbers = BTreeSet::new();
    for row in &rows { ensure(numbers.insert(chat(row)?.number), "hetu.integrity_failure", "Bot聊天序号重复，已保留原记录。")?; }
    let index = bots::index(store)?;
    let key = record_digest(&json!([client, bot_id]))?;
    let head = if let Some(value) = index["chat_heads"].get(&key) {
        serde_json::from_value::<Head>(value.clone())?
    } else {
        Head { revision: 1, home_session_id: rows.iter().find(|row| published(row)).and_then(|row| row["session_id"].as_str()).map(str::to_owned), next_number: numbers.last().copied().unwrap_or(0) + 1, pending_operation: None }
    };
    ensure(head.revision > 0 && head.revision <= MAX_REVISION && head.next_number > numbers.last().copied().unwrap_or(0) && head.next_number <= MAX_REVISION, "hetu.integrity_failure", "Bot主聊天索引无效，已保留原记录。")?;
    if let Some(id) = &head.home_session_id { ensure(rows.iter().any(|row| row["session_id"] == *id && published(row)), "hetu.integrity_failure", "Bot主聊天引用无法核对。")?; }
    Ok(Catalog { index, key, head, rows, migration })
}
impl Catalog {
    fn save_index(&mut self, writes: &mut BTreeMap<String, Vec<u8>>) -> Result<()> {
        self.index["chat_heads"][&self.key] = serde_json::to_value(&self.head)?;
        writes.insert("index.json".into(), serde_json::to_vec(&self.index)?);
        Ok(())
    }
    fn view(&self, row: &Value) -> Result<Value> {
        let info = chat(row)?;
        let is_home = self.head.home_session_id.as_deref() == row["session_id"].as_str();
        let title = if is_home { "主聊天".into() } else if info.title.is_empty() { format!("聊天 {}", info.number) } else { info.title };
        let execution = row.get("execution").unwrap_or(&row["bot"]["config"]["execution"]);
        Ok(json!({"session_id":row["session_id"],"bot_ref":row["bot_ref"],"work_ref":row["bot"]["work_ref"],"is_home":is_home,"title":title,"chat_revision":info.revision,"chat_number":info.number,"client":execution["provider_id"],"surface":execution["surface"],"execution":execution}))
    }
}
pub(super) fn list(store: &Store, client: &str, bot_id: &str, input: &Value) -> Result<Value> {
    let _lock = store.read_lock()?;
    let catalog = load(store, client, bot_id)?;
    if let Some(expected) = input.get("expected_chat_catalog_revision") { ensure(*expected == catalog.head.revision, "revision_conflict", "Bot聊天目录已变化，请重新读取。")?; }
    let mut rows: Vec<Value> = catalog.rows.iter().filter(|row| published(row)).map(|row| catalog.view(row)).collect::<Result<_>>()?;
    rows.sort_by_key(|row| (!row["is_home"].as_bool().unwrap(), std::cmp::Reverse(row["chat_number"].as_u64().unwrap())));
    let offset = input["offset"].as_u64().unwrap_or(0) as usize;
    let limit = input["limit"].as_u64().unwrap_or(32) as usize;
    let total = rows.len();
    ensure(offset <= total, "invalid_input", "Bot聊天目录偏移越界。")?;
    Ok(json!({"sessions":rows.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"home_session_id":catalog.head.home_session_id,"chat_catalog_revision":catalog.head.revision,"total":total,"next_offset":if offset+limit<total{json!(offset+limit)}else{Value::Null}}))
}
pub(super) fn home(store: &Store, client: &str, bot_id: &str) -> Result<Option<Value>> {
    let _lock = store.read_lock()?;
    let catalog = load(store, client, bot_id)?;
    Ok(catalog.head.home_session_id.as_ref().and_then(|id| catalog.rows.iter().find(|row| row["session_id"] == *id && published(row))).cloned())
}
pub(super) fn annotate(store: &Store, client: &str, descriptor: &Value, value: &mut Value) -> Result<()> {
    let _lock = store.read_lock()?;
    let catalog = load(store, client, descriptor["bot_ref"]["bot_id"].as_str().unwrap())?;
    let row = catalog.rows.iter().find(|row| row["session_id"] == descriptor["session_id"]).ok_or_else(|| Error::new("not_found", "原Bot聊天不存在。"))?;
    for (key, data) in catalog.view(row)?.as_object().unwrap() { if !["client", "surface", "execution"].contains(&key.as_str()) { value[key] = data.clone(); } }
    value["bot_context"] = fixed_context(descriptor)?;
    Ok(())
}
pub(super) fn fixed_context(descriptor:&Value)->Result<Value> {
    let fixed:Bot=serde_json::from_value(descriptor["bot"].clone())?;
    let mut context=fixed.context()?;
    if let Some(snapshot)=descriptor.get("home_snapshot") {
        super::bot_home::validate_snapshot(snapshot,&fixed.bot_id)?;
        context["home_snapshot"]=snapshot.clone();
    }
    Ok(context)
}
pub(super) fn rename(store: &Store, client: &str, descriptor: &Value, input: &Value) -> Result<Value> {
    let _lock = store.lock()?; store.recover()?;
    let file = bots::operation_path(client, input["operation_key"].as_str().unwrap())?;
    if let Some(value) = bots::replay(store, &file, input)? { return Ok(value); }
    let mut catalog = load(store, client, descriptor["bot_ref"]["bot_id"].as_str().unwrap())?;
    ensure(catalog.head.home_session_id.as_deref() != input["session_id"].as_str(), "forbidden", "主聊天名称固定，请为旁支聊天改名。")?;
    let row = catalog.rows.iter_mut().find(|row| row["session_id"] == input["session_id"] && published(row)).ok_or_else(|| Error::new("not_found", "原Bot聊天不存在。"))?;
    let mut info = chat(row)?;
    ensure(input["expected_chat_revision"] == info.revision, "revision_conflict", "聊天名称已有变化，已保留本次输入。")?;
    let title = input["title"].as_str().unwrap().trim(); valid_title(title, false)?;
    info.title = title.into(); info.custom_title = true; info.revision = increment(info.revision)?;
    row["chat"] = serde_json::to_value(info)?;
    let mut writes = catalog.migration.clone();
    writes.insert(format!("sessions/{}.json", input["session_id"].as_str().unwrap()), serde_json::to_vec(row)?);
    let row = row.clone();
    catalog.head.revision = increment(catalog.head.revision)?;
    catalog.save_index(&mut writes)?;
    let value = json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"session_id":input["session_id"],"bot_ref":descriptor["bot_ref"],"result":catalog.view(&row)?});
    writes.insert(file, serde_json::to_vec(&value)?); store.transaction(&writes)?;
    Ok(value)
}
pub(super) fn message_title(input: &Value) -> Option<String> {
    if input["method"] != "session_send" { return None; }
    let value: String = input["data"].as_str()?.lines().map(str::trim).find(|line| !line.is_empty())?.chars().filter(|c| !c.is_control()).take(80).collect();
    (!value.is_empty()).then_some(value)
}
/// 调用者持有原Bot写锁；标题与成功回执由同一事务落盘。
pub(super) fn title_writes(store: &Store, client: &str, record: &Value) -> Result<BTreeMap<String, Vec<u8>>> {
    let Some(title) = record["chat_title_candidate"].as_str() else { return Ok(BTreeMap::new()); };
    if record["state"] != "succeeded" { return Ok(BTreeMap::new()); }
    let id = record["session_id"].as_str().unwrap();
    let mut catalog = load(store, client, record["bot_ref"]["bot_id"].as_str().unwrap())?;
    let row = catalog.rows.iter_mut().find(|row| row["session_id"] == id).ok_or_else(|| Error::new("not_found", "原Bot聊天不存在。"))?;
    let mut info = chat(row)?;
    if info.custom_title || !info.title.is_empty() { return Ok(BTreeMap::new()); }
    valid_title(title, false)?; info.title = title.into(); info.revision = increment(info.revision)?; row["chat"] = serde_json::to_value(info)?;
    let mut writes = catalog.migration.clone(); writes.insert(format!("sessions/{id}.json"), serde_json::to_vec(row)?);
    catalog.head.revision = increment(catalog.head.revision)?; catalog.save_index(&mut writes)?;
    Ok(writes)
}
fn store_record(store: &Store, file: &str, record: &Value) -> Result<()> { store.install(file, &serde_json::to_vec(record)?, false) }
fn reject(store: &Store, client: &str, file: &str, record: &mut Value, error: Error) -> Result<Value> {
    let mut catalog = load(store, client, record["bot_ref"]["bot_id"].as_str().unwrap())?;
    let mut writes = catalog.migration.clone();
    if catalog.head.pending_operation.as_deref() == record["operation_key"].as_str() { catalog.head.pending_operation = None; catalog.save_index(&mut writes)?; }
    let id = record["session_id"].as_str().unwrap(); let mut row = store.json(&format!("sessions/{id}.json"))?; row["publication"] = json!("rejected");
    writes.insert(format!("sessions/{id}.json"), serde_json::to_vec(&row)?);
    record["state"] = json!("rejected"); record["error"] = json!({"code":error.code,"message":error.message});
    writes.insert(file.into(), serde_json::to_vec(record)?); store.transaction(&writes)?; Ok(record.clone())
}
fn publish(store: &Store, client: &str, file: &str, record: &mut Value, result: Value) -> Result<Value> {
    ensure(result["session_id"] == record["session_id"], "hetu.integrity_failure", "新Bot聊天回执与固定身份不同，原操作待核对。")?;
    let mut catalog = load(store, client, record["bot_ref"]["bot_id"].as_str().unwrap())?;
    ensure(catalog.head.pending_operation.as_deref() == record["operation_key"].as_str() && json!(catalog.head.home_session_id) == record["previous_home_session_id"], "revision_conflict", "主聊天引用已有变化，未替换原引用。")?;
    let id = record["session_id"].as_str().unwrap(); let mut row = store.json(&format!("sessions/{id}.json"))?;
    row["publication"] = json!("published");
    if record["chat_kind"] == "home" { catalog.head.home_session_id = Some(id.into()); }
    catalog.head.pending_operation = None; catalog.head.revision = increment(catalog.head.revision)?;
    let mut writes = catalog.migration.clone(); writes.insert(format!("sessions/{id}.json"), serde_json::to_vec(&row)?); catalog.save_index(&mut writes)?;
    let mut actual = result; for (key, value) in catalog.view(&row)?.as_object().unwrap() { actual[key] = value.clone(); }
    record["state"] = json!("succeeded"); record["result"] = actual; record.as_object_mut().unwrap().remove("error");
    writes.insert(file.into(), serde_json::to_vec(record)?); store.transaction(&writes)?; Ok(record.clone())
}
fn dispatch_create(store: &Store, client: &str, file: &str, record: &mut Value, exchange: &mut impl FnMut(Value) -> Result<Value>) -> Result<Value> {
    let id = record["session_id"].as_str().unwrap().to_owned(); let row = store.json(&format!("sessions/{id}.json"))?;
    let fixed: Bot = serde_json::from_value(row["bot"].clone())?; let execution = &row["execution"];
    record["phase"] = json!("creating"); record["host_key"] = record["create_host_key"].clone(); record["state"] = json!("dispatching"); store_record(store, file, record)?;
    let mut request = json!({"method":"create","fixed_session_id":id,"work_ref":fixed.work_ref,"operation_key":record["host_key"],"launch":{"client":execution["provider_id"],"surface":execution["surface"],"model":execution["model_id"],"title":fixed.config.name,"bot_context":fixed_context(&row)?}});
    for key in ["reasoning_effort", "service_tier"] { if let Some(value) = execution.get(key) { request["launch"][key] = value.clone(); } }
    match exchange(request) {
        Ok(value) if matches!(value["state"].as_str(), Some("rejected" | "failed" | "not_found")) => reject(store, client, file, record, Error::new("hetu.runtime_unavailable", "原宿主没有创建新聊天，旧主聊天引用保持。")),
        Ok(value) if !matches!(value["state"].as_str(), Some("unknown" | "dispatching")) => publish(store, client, file, record, value),
        Ok(_) => { record["state"] = json!("unknown"); store_record(store, file, record)?; Ok(record.clone()) }
        Err(error) if error.code != "hetu.outcome_unknown" => reject(store, client, file, record, error),
        Err(error) => { record["state"] = json!("unknown"); record["error"] = json!({"code":error.code,"message":error.message}); store_record(store, file, record)?; Ok(record.clone()) }
    }
}
fn stopped_then_create(store: &Store, client: &str, file: &str, record: &mut Value, stopped: &Value, verify: &impl Fn(&Bot) -> Result<()>, exchange: &mut impl FnMut(Value) -> Result<Value>) -> Result<Value> {
    if matches!(stopped["state"].as_str(), Some("unknown" | "dispatching" | "not_found")) { record["state"] = json!("unknown"); store_record(store, file, record)?; return Ok(record.clone()); }
    if stopped["session_id"] != record["previous_home_session_id"] || stopped["state"] != "stopped" || stopped["terminal_connected"] == true { return reject(store, client, file, record, Error::new("hetu.runtime_unavailable", "旧主聊天尚未核实停止，没有创建新会话。")); }
    let fixed: Bot = serde_json::from_value(store.json(&format!("sessions/{}.json", record["session_id"].as_str().unwrap()))?["bot"].clone())?;
    if let Err(error) = verify(&fixed) { return reject(store, client, file, record, error); }
    dispatch_create(store, client, file, record, exchange)
}
pub(super) fn create(store: &Store, client: &str, input: &Value, bot: &Bot, verify: impl Fn(&Bot) -> Result<()>, mut exchange: impl FnMut(Value) -> Result<Value>) -> Result<Value> {
    let _lock = store.lock()?; store.recover()?;
    let key = input["operation_key"].as_str().unwrap(); let file = bots::operation_path(client, key)?;
    if let Some(record) = bots::replay(store, &file, input)? { return Ok(record); }
    verify(bot)?;
    let mut catalog = load(store, client, &bot.bot_id)?;
    ensure(catalog.head.pending_operation.is_none(), "hetu.outcome_unknown", "原Bot新建操作仍待核对，请查询原operation_key。")?;
    ensure(catalog.rows.len() < 4096 && store.entries("operations")?.len() < 4096, "hetu.budget_exceeded", "Bot聊天或操作记录达到预算，原记录已保留。")?;
    let room=input["method"]=="group_member_session";
    let group_title=if room {
        let title=super::bot_groups::member_title(store,client,input)?;
        if let Some(existing)=catalog.rows.iter().find(|row|published(row)&&row["group_id"]==input["group_id"]&&row["thread_id"]==input["thread_id"]) {
            ensure(existing["bot_ref"]==input["expected_ref"],"revision_conflict","原话题成员配置已变化。")?;
            let record=json!({"kind":"bot_group","work_ref":bot.work_ref,"operation_key":key,"request_sha256":record_digest(input)?,"state":"succeeded","result":catalog.view(existing)?});
            store.install(&file,&serde_json::to_vec(&record)?,false)?;
            return Ok(record);
        }
        Some(title)
    }else{None};
    let is_home = !room && (input["chat_kind"] == "home" || input.get("chat_kind").is_none() && catalog.head.home_session_id.is_none());
    if input["chat_kind"] == "home" { ensure(input.get("expected_home_session_id") == Some(&json!(catalog.head.home_session_id)), "revision_conflict", "主聊天引用已变化，请核对原聊天。")?; }
    ensure(!is_home || input.get("execution").is_none(), "invalid_input", "主聊天使用Bot的固定执行配置。")?;
    let mut choice = bot.config.clone(); if let Some(execution) = input.get("execution") { choice.execution = serde_json::from_value(execution.clone())?; }
    let choice = crate::domain::bots::Config::parse(serde_json::to_value(choice)?)?; bots::check_execution(&choice)?;
    let id = format!("terminal-{}", uuid::Uuid::new_v4()); let host_key = format!("bot-{}", record_digest(&json!([client, key]))?);
    let mut row = json!({"session_id":id,"bot_ref":bot.reference()?,"bot":bot,"client":client,"execution":choice.execution,"publication":"pending","chat":Chat{number:catalog.head.next_number,revision:1,title:String::new(),custom_title:false}});
    if let Some(title)=group_title {
        row["group_id"]=input["group_id"].clone();row["thread_id"]=input["thread_id"].clone();
        row["chat"]["title"]=json!(title);row["chat"]["custom_title"]=json!(true);
    }
    if let Some(snapshot)=super::bot_home::snapshot(store,bot)? {row["home_snapshot"]=snapshot;}
    let previous = catalog.head.home_session_id.clone();
    let mut record = json!({"kind":"bot_chat_creation","operation_key":key,"request_sha256":record_digest(input)?,"state":"dispatching","phase":if is_home&&previous.is_some(){"stopping"}else{"creating"},"host_key":if is_home&&previous.is_some(){format!("{host_key}-stop")}else{host_key.clone()},"create_host_key":host_key,"session_id":id,"bot_ref":bot.reference()?,"chat_kind":if is_home{"home"}else{"side"},"previous_home_session_id":previous});
    catalog.head.next_number = increment(catalog.head.next_number)?; catalog.head.pending_operation = Some(key.into());
    let mut writes = catalog.migration.clone(); writes.insert(format!("sessions/{id}.json"), serde_json::to_vec(&row)?); writes.insert(file.clone(), serde_json::to_vec(&record)?); catalog.save_index(&mut writes)?; store.transaction(&writes)?;
    if record["phase"] == "creating" { return dispatch_create(store, client, &file, &mut record, &mut exchange); }
    let old = store.json(&format!("sessions/{}.json", previous.unwrap()))?;
    let old_bot: Bot = serde_json::from_value(old["bot"].clone())?;
    let stopped = exchange(json!({"method":"stop","session_id":old["session_id"],"work_ref":old_bot.work_ref,"operation_key":record["host_key"],"expected_bot_context":fixed_context(&old)?}));
    match stopped {
        Ok(value) => stopped_then_create(store, client, &file, &mut record, &value, &verify, &mut exchange),
        Err(error) if error.code != "hetu.outcome_unknown" => reject(store, client, &file, &mut record, error),
        Err(error) => { record["state"] = json!("unknown"); record["error"] = json!({"code":error.code,"message":error.message}); store_record(store, &file, &record)?; Ok(record) }
    }
}
pub(super) fn recover(store: &Store, client: &str, file: &str, verify: impl Fn(&Bot) -> Result<()>, mut exchange: impl FnMut(Value) -> Result<Value>) -> Result<Value> {
    let _lock = store.lock()?; store.recover()?; let mut record = store.json(file)?;
    if !matches!(record["state"].as_str(), Some("dispatching" | "unknown")) { return Ok(record); }
    let outcome = exchange(json!({"method":"operation","operation_key":record["host_key"]}));
    match outcome {
        Ok(value) if value["state"] == "succeeded" => {
            if record["phase"] == "stopping" { stopped_then_create(store, client, file, &mut record, &value["result"], &verify, &mut exchange) }
            else { publish(store, client, file, &mut record, value["result"].clone()) }
        }
        Ok(value) if value["state"] == "rejected" => reject(store, client, file, &mut record, Error::new("hetu.runtime_unavailable", value["error"].as_str().or_else(|| value["error"]["message"].as_str()).unwrap_or("原宿主操作被拒绝，没有创建替代会话。"))),
        _ => { record["state"] = json!("unknown"); store_record(store, file, &record)?; Ok(record) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{bots::Config, id};
    fn setup() -> (tempfile::TempDir, Store, Bot) {
        let folder = tempfile::tempdir().unwrap();
        let store = bots::open(folder.path()).unwrap();
        let bot = Bot { bot_id: id("bot"), revision: 1, status: "active".into(), work_ref: Value::Null, config: Config::parse(json!({"name":"审阅助手","purpose":"保留作者的原稿和取舍。","execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}})).unwrap() };
        store.install(&format!("profiles/{}.json", bot.bot_id), &serde_json::to_vec(&bot).unwrap(), false).unwrap();
        store.install("index.json", &serde_json::to_vec(&json!({"revision":1,"ids":[bot.bot_id]})).unwrap(), false).unwrap();
        (folder, store, bot)
    }
    fn input(bot: &Bot, key: &str) -> Value { json!({"method":"session_create","expected_ref":bot.reference().unwrap(),"operation_key":key}) }
    fn accepted(request: Value) -> Result<Value> { Ok(json!({"session_id":request["fixed_session_id"],"generation":0,"state":"idle","client":request["launch"]["client"],"surface":request["launch"]["surface"]})) }
    fn create_one(store: &Store, bot: &Bot, key: &str) -> Value { create(store, "generic", &input(bot,key), bot, |_| Ok(()), accepted).unwrap() }
    fn listing(store: &Store, bot: &Bot) -> Value { list(store,"generic",&bot.bot_id,&json!({})).unwrap() }

    #[test]
    fn permission_updates_keep_old_chat_context_cas_and_original_operation() {
        let (_folder,store,bot)=setup();let home=create_one(&store,&bot,"legacy-home");
        let old_file=format!("sessions/{}.json",home["session_id"].as_str().unwrap());let old_bytes=store.read(&old_file).unwrap();
        let change=json!({"method":"update","expected_ref":bot.reference().unwrap(),"patch":{"permission_mode":"ask"},"operation_key":"fixed-permissions"});
        let receipt=bots::configure("generic",&store,&change,1,|_|Ok(())).unwrap();
        assert_eq!(bots::configure("generic",&store,&change,1,|_|panic!("重放不重新授权")).unwrap(),receipt);
        assert!(bots::configure("generic",&store,&json!({"operation_key":"stale","expected_ref":bot.reference().unwrap(),"method":"update","patch":{"permission_mode":"full-access"}}),1,|_|Ok(())).is_err());
        let current=bots::read_bot(&store,&bot.bot_id).unwrap();assert_eq!(current.revision,2);
        let descriptor=store.json(&old_file).unwrap();let mut projection=json!({});
        annotate(&store,"generic",&descriptor,&mut projection).unwrap();
        assert_eq!(projection["bot_context"],bot.context().unwrap());
        assert_eq!(projection["bot_ref"],bot.reference().unwrap());
        create(&store,"generic",&input(&current,"new-permissions"),&current,|_|Ok(()),|request|{assert_eq!(request["launch"]["bot_context"],current.context().unwrap());assert_eq!(request["launch"]["bot_context"]["permission_mode"],"ask");accepted(request)}).unwrap();
        assert_eq!(store.read(&old_file).unwrap(),old_bytes);assert!(bot.context().unwrap().get("permission_mode").is_none());
        let mut unsupported=current.config.clone();unsupported.execution.provider_id="opencode".into();assert!(bots::check_execution(&unsupported).is_err());
        unsupported.execution.provider_id="codex".into();unsupported.permission_mode=Some("accept-edits".into());assert!(bots::check_execution(&unsupported).is_err());
        unsupported.execution.provider_id="claude-code".into();assert!(bots::check_execution(&unsupported).is_ok());
    }

    #[test]
    fn home_identity_and_chat_titles_survive_new_sessions_rename_and_reopen() {
        let (_folder,store,bot)=setup();
        let home=create_one(&store,&bot,"home"); let side=create_one(&store,&bot,"side");
        let before=listing(&store,&bot); assert_eq!(before["home_session_id"],home["session_id"]);
        let descriptor=store.json(&format!("sessions/{}.json",side["session_id"].as_str().unwrap())).unwrap();
        let rename_input=json!({"method":"session_rename","session_id":side["session_id"],"expected_chat_revision":1,"title":"核对人物选择🌿","operation_key":"rename"});
        let renamed=rename(&store,"generic",&descriptor,&rename_input).unwrap(); assert_eq!(renamed["result"]["chat_revision"],2);
        assert_eq!(rename(&store,"generic",&descriptor,&rename_input).unwrap(),renamed);
        assert!(rename(&store,"generic",&descriptor,&json!({"operation_key":"stale","title":"不能覆盖","expected_chat_revision":1,"session_id":side["session_id"]})).is_err());
        for n in 0..4 { create_one(&store,&bot,&format!("more-{n}")); }
        let after=listing(&store,&bot); assert_eq!(after["home_session_id"],home["session_id"]);
        assert_eq!(after["sessions"][0]["title"],"主聊天");
        assert_eq!(after["sessions"].as_array().unwrap().iter().find(|row|row["session_id"]==side["session_id"]).unwrap()["title"],"核对人物选择🌿");
        assert_eq!(list(&store,"codex",&bot.bot_id,&json!({})).unwrap()["total"],0);
        assert!(list(&store,"generic",&bot.bot_id,&json!({"expected_chat_catalog_revision":before["chat_catalog_revision"]})).is_err());
        let home_descriptor=store.json(&format!("sessions/{}.json",home["session_id"].as_str().unwrap())).unwrap();
        assert!(rename(&store,"generic",&home_descriptor,&json!({"operation_key":"rename-home","title":"不能改主聊天","expected_chat_revision":1,"session_id":home["session_id"]})).is_err());
    }
    #[test]
    fn replacing_home_recovers_each_original_stage_without_resending() {
        let (_folder,store,bot)=setup(); let original=create_one(&store,&bot,"initial");
        let request=json!({"method":"session_create","chat_kind":"home","expected_ref":bot.reference().unwrap(),"expected_home_session_id":original["session_id"],"operation_key":"replace"});
        let mut stops=0; let mut creates=0; let mut actual=Value::Null;
        let pending=create(&store,"generic",&request,&bot,|_|Ok(()),|message|{assert_eq!(message["method"],"stop");stops+=1;Err(Error::new("hetu.outcome_unknown","停止已执行，回执丢失。"))}).unwrap();
        assert_eq!(pending["state"],"unknown"); assert_eq!(pending["phase"],"stopping"); assert_eq!(listing(&store,&bot)["home_session_id"],original["session_id"]);
        assert!(create(&store,"generic",&input(&bot,"another"),&bot,|_|Ok(()),|_|panic!("未知结果期间不能新派发")).is_err());
        let file=bots::operation_path("generic","replace").unwrap();
        let pending=recover(&store,"generic",&file,|_|Ok(()),|message|{
            if message["method"]=="operation" { return Ok(json!({"state":"succeeded","result":{"session_id":original["session_id"],"state":"stopped","terminal_connected":false}})); }
            assert_eq!(message["method"],"create"); creates+=1; actual=accepted(message)?; Err(Error::new("hetu.outcome_unknown","新会话已创建，回执丢失。"))
        }).unwrap();
        assert_eq!(pending["state"],"unknown"); assert_eq!(pending["phase"],"creating"); assert_eq!(listing(&store,&bot)["home_session_id"],original["session_id"]);
        let done=recover(&store,"generic",&file,|_|panic!("已受理阶段不重新授权启动"),|message|{assert_eq!(message["method"],"operation");Ok(json!({"state":"succeeded","result":actual}))}).unwrap();
        assert_eq!(done["state"],"succeeded"); assert_eq!(done["session_id"],pending["session_id"]); assert_eq!(listing(&store,&bot)["home_session_id"],done["session_id"]);
        assert_eq!(create(&store,"generic",&request,&bot,|_|panic!("重放不重复校验/派发"),|_|panic!("重放不能启动")).unwrap(),done);
        assert_eq!((stops,creates),(1,1)); assert_eq!(listing(&store,&bot)["total"],2);
    }
    #[test]
    fn old_stop_failure_stale_home_and_changed_policy_do_not_create() {
        let (_folder,store,bot)=setup(); let original=create_one(&store,&bot,"initial");
        let request=json!({"method":"session_create","chat_kind":"home","expected_ref":bot.reference().unwrap(),"expected_home_session_id":original["session_id"],"operation_key":"failed"});
        let rejected=create(&store,"generic",&request,&bot,|_|Ok(()),|message|{assert_eq!(message["method"],"stop");Ok(json!({"state":"failed","terminal_connected":true}))}).unwrap();
        assert_eq!(rejected["state"],"rejected"); assert_eq!(listing(&store,&bot)["total"],1); assert_eq!(listing(&store,&bot)["home_session_id"],original["session_id"]);
        let mut stale=request.clone(); stale["operation_key"]=json!("stale"); stale["expected_home_session_id"]=Value::Null;
        assert!(create(&store,"generic",&stale,&bot,|_|Ok(()),|_|panic!("过期引用不能停止")).is_err());
        let mut unknown=request; unknown["operation_key"]=json!("unknown");
        create(&store,"generic",&unknown,&bot,|_|Ok(()),|_|Err(Error::new("hetu.outcome_unknown","丢回执"))).unwrap();
        let file=bots::operation_path("generic","unknown").unwrap();
        let rejected=recover(&store,"generic",&file,|_|Err(Error::new("revision_conflict","配置已变化")),|message|{assert_eq!(message["method"],"operation");Ok(json!({"state":"succeeded","result":{"session_id":original["session_id"],"state":"stopped"}}))}).unwrap();
        assert_eq!(rejected["state"],"rejected"); assert_eq!(listing(&store,&bot)["home_session_id"],original["session_id"]);
    }
    #[test]
    fn legacy_read_is_immutable_and_first_write_preserves_all_old_identity_fields() {
        let (_folder,store,bot)=setup(); let mut originals=BTreeMap::new();
        for suffix in ["00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002"] {
            let id=format!("terminal-{suffix}"); let row=json!({"session_id":id,"bot_ref":bot.reference().unwrap(),"bot":bot,"client":"generic"});
            let bytes=serde_json::to_string_pretty(&row).unwrap().into_bytes(); let file=format!("sessions/{id}.json"); store.install(&file,&bytes,false).unwrap(); originals.insert(file,(bytes,row));
        }
        let before=listing(&store,&bot);
        for (file,(bytes,_)) in &originals { assert_eq!(store.read(file).unwrap(),*bytes); }
        create_one(&store,&bot,"first-metadata-write"); let after=listing(&store,&bot); assert_eq!(before["home_session_id"],after["home_session_id"]);
        for (file,(_,row)) in originals { let mut migrated=store.json(&file).unwrap(); assert!(migrated["chat"].is_object()); migrated.as_object_mut().unwrap().remove("chat"); assert_eq!(migrated,row); }
    }
    #[test]
    fn first_message_names_history_once_and_never_overwrites_a_manual_title() {
        let (_folder,store,bot)=setup(); create_one(&store,&bot,"home"); let side=create_one(&store,&bot,"side");
        let candidate=message_title(&json!({"method":"session_send","data":"\n 核对灯塔人物选择🌿\n第二行不作标题"})).unwrap();
        assert_eq!(candidate,"核对灯塔人物选择🌿");
        let record=json!({"state":"succeeded","session_id":side["session_id"],"bot_ref":bot.reference().unwrap(),"chat_title_candidate":candidate});
        store.transaction(&title_writes(&store,"generic",&record).unwrap()).unwrap();
        let rows=listing(&store,&bot); assert_eq!(rows["sessions"][1]["title"],candidate);
        let descriptor=store.json(&format!("sessions/{}.json",side["session_id"].as_str().unwrap())).unwrap();
        rename(&store,"generic",&descriptor,&json!({"method":"session_rename","session_id":side["session_id"],"expected_chat_revision":2,"title":"作者指定的标题","operation_key":"manual-title"})).unwrap();
        assert!(title_writes(&store,"generic",&record).unwrap().is_empty());
        assert_eq!(listing(&store,&bot)["sessions"][1]["title"],"作者指定的标题");
    }
    #[test]
    fn side_execution_keeps_role_and_default_configuration_and_does_not_claim_home() {
        let (_folder,store,bot)=setup();
        let input=json!({"method":"session_create","chat_kind":"side","expected_ref":bot.reference().unwrap(),"execution":{"provider_id":"claude-code","surface":"tui","model_id":"fixed-side-model"},"operation_key":"side-first"});
        let side=create(&store,"generic",&input,&bot,|_|Ok(()),|request|{
            assert_eq!(request["launch"]["client"],"claude-code");assert_eq!(request["launch"]["surface"],"tui");assert_eq!(request["launch"]["model"],"fixed-side-model");
            assert_eq!(request["launch"]["bot_context"]["purpose"],bot.config.purpose);accepted(request)
        }).unwrap();
        let row=store.json(&format!("sessions/{}.json",side["session_id"].as_str().unwrap())).unwrap();assert_eq!(row["bot"],serde_json::to_value(&bot).unwrap());assert_eq!(listing(&store,&bot)["home_session_id"],Value::Null);
        let home=create_one(&store,&bot,"default-home");assert_eq!(listing(&store,&bot)["home_session_id"],home["session_id"]);assert_eq!(home["result"]["execution"]["provider_id"],"codex");
        assert_eq!(listing(&store,&bot)["sessions"][1]["title"],"聊天 1");
        let changed=json!({"method":"session_create","chat_kind":"home","expected_ref":bot.reference().unwrap(),"expected_home_session_id":home["session_id"],"execution":input["execution"],"operation_key":"wrong-home-config"});
        assert!(create(&store,"generic",&changed,&bot,|_|Ok(()),|_|panic!("主聊天不能覆盖Bot配置")).is_err());
    }
    #[test]
    fn home_and_side_keep_fixed_native_options_in_the_original_launch() {
        let (_folder,store,mut bot)=setup();
        bot.config.execution.reasoning_effort=Some("xhigh".into());bot.config.execution.service_tier=Some(Some("fast".into()));
        let home=create(&store,"generic",&input(&bot,"fixed-home"),&bot,|_|Ok(()),|request|{assert_eq!(request["launch"]["reasoning_effort"],"xhigh");assert_eq!(request["launch"]["service_tier"],"fast");accepted(request)}).unwrap();
        let side_input=json!({"method":"session_create","chat_kind":"side","expected_ref":bot.reference().unwrap(),"execution":{"provider_id":"codex","surface":"tui","model_id":"gpt-6.1-sol","reasoning_effort":"high","service_tier":null},"operation_key":"fixed-side"});
        let side=create(&store,"generic",&side_input,&bot,|_|Ok(()),|request|{assert_eq!(request["launch"]["reasoning_effort"],"high");assert!(request["launch"].get("service_tier").unwrap().is_null());accepted(request)}).unwrap();
        assert_eq!(home["result"]["execution"]["service_tier"],"fast");assert_eq!(side["result"]["execution"]["service_tier"],Value::Null);
        assert_eq!(side["result"]["bot_ref"],home["result"]["bot_ref"]);
        assert_eq!(listing(&store,&bot)["home_session_id"],home["session_id"]);
    }
    #[test]
    fn rejected_creation_is_not_published_and_catalog_pagination_is_fixed() {
        let (_folder,store,bot)=setup();let home=create_one(&store,&bot,"home");create_one(&store,&bot,"side");
        let rejected=create(&store,"generic",&input(&bot,"rejected"),&bot,|_|Ok(()),|_|Ok(json!({"state":"rejected"}))).unwrap();assert_eq!(rejected["state"],"rejected");assert_eq!(listing(&store,&bot)["total"],2);
        let first=list(&store,"generic",&bot.bot_id,&json!({"offset":0,"limit":1})).unwrap();assert_eq!(first["sessions"][0]["session_id"],home["session_id"]);assert_eq!(first["next_offset"],1);
        let second=list(&store,"generic",&bot.bot_id,&json!({"offset":1,"limit":1,"expected_chat_catalog_revision":first["chat_catalog_revision"]})).unwrap();assert_eq!(second["sessions"].as_array().unwrap().len(),1);assert_eq!(second["next_offset"],Value::Null);
        create_one(&store,&bot,"more");assert!(list(&store,"generic",&bot.bot_id,&json!({"offset":1,"limit":1,"expected_chat_catalog_revision":first["chat_catalog_revision"]})).is_err());
    }
    #[test]
    fn verified_unsent_creation_and_rejected_stop_clear_the_pending_fence() {
        let (_folder,store,bot)=setup();
        let refused=create(&store,"generic",&input(&bot,"unavailable"),&bot,|_|Ok(()),|_|Err(Error::new("hetu.runtime_unavailable","宿主未连接，请求尚未写入。"))).unwrap();
        assert_eq!(refused["state"],"rejected");assert_eq!(listing(&store,&bot)["total"],0);
        let home=create_one(&store,&bot,"ready-home");
        let request=json!({"method":"session_create","chat_kind":"home","expected_ref":bot.reference().unwrap(),"expected_home_session_id":home["session_id"],"operation_key":"refused-stop"});
        let refused=create(&store,"generic",&request,&bot,|_|Ok(()),|message|{assert_eq!(message["method"],"stop");Err(Error::new("external_request_rejected","宿主明确拒绝原停止请求。"))}).unwrap();
        assert_eq!(refused["state"],"rejected");assert_eq!(listing(&store,&bot)["home_session_id"],home["session_id"]);
        create_one(&store,&bot,"side-after-refusal");assert_eq!(listing(&store,&bot)["total"],2);
    }
}
