//! 群聊目录只维护成员和话题。成员会话的创建与派发使用独立操作。
use super::{bots, record_digest};
use crate::{
    Error, Result,
    domain::{ensure, id},
    infrastructure::store::Store,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Thread {
    thread_id: String,
    title: String,
    member_refs: Vec<Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Group {
    group_id: String,
    revision: u64,
    name: String,
    member_refs: Vec<Value>,
    threads: Vec<Thread>,
}

fn catalog(store: &Store, client: &str, input: &Value) -> Result<(String, Vec<Group>)> {
    let key = record_digest(&json!([client, input["work_ref"]]))?;
    let path = format!("groups-{key}.json");
    let groups = if store.exists(&path)? {
        serde_json::from_slice(&store.read(&path)?)?
    } else {
        Vec::new()
    };
    Ok((path, groups))
}

fn missing() -> Error {
    Error::new("not_found", "当前范围内没有此群聊或话题。")
}

pub(super) fn read(store: &Store, client: &str, input: &Value) -> Result<Value> {
    let _lock = store.read_lock()?;
    let (_, groups) = catalog(store, client, input)?;
    if input["method"] == "group_list" {
        let rows: Vec<_> = groups.iter().map(|g| json!({"group_id":g.group_id,"name":g.name,
            "revision":g.revision,"member_count":g.member_refs.len(),"thread_count":g.threads.len()})).collect();
        return Ok(json!({"groups":rows}));
    }
    let group = groups
        .iter()
        .find(|g| input["group_id"] == g.group_id)
        .ok_or_else(missing)?;
    let mut view = json!(group);
    let mut sessions: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
    for name in store.entries("sessions")? {
        if !name.ends_with(".json") {
            continue;
        }
        let row = store.json(&format!("sessions/{name}"))?;
        if row["client"] != client
            || row["group_id"] != group.group_id
            || row["publication"] != "published"
            || row["bot"]["work_ref"] != input["work_ref"]
        {
            continue;
        }
        let thread = row["thread_id"].as_str().ok_or_else(missing)?;
        let bot = row["bot_ref"]["bot_id"].as_str().ok_or_else(missing)?;
        ensure(
            group
                .threads
                .iter()
                .any(|t| t.thread_id == thread && t.member_refs.contains(&row["bot_ref"]))
                && name == format!("{}.json", row["session_id"].as_str().ok_or_else(missing)?),
            "hetu.integrity_failure",
            "群聊原会话身份无法核对。",
        )?;
        ensure(
            sessions
                .entry(thread.into())
                .or_default()
                .insert(bot.into(), row["session_id"].clone())
                .is_none(),
            "hetu.integrity_failure",
            "成员话题存在重复会话。",
        )?;
    }
    for thread in view["threads"].as_array_mut().unwrap() {
        let rows = sessions
            .remove(thread["thread_id"].as_str().unwrap())
            .unwrap_or_default();
        thread["sessions"] = json!(rows);
    }
    Ok(json!({"group":view}))
}

/// 在原会话创建事务的锁内核对，避免成员变化与旁聊创建交错。
pub(super) fn member_title(store: &Store, client: &str, input: &Value) -> Result<String> {
    let (_, groups) = catalog(store, client, input)?;
    let group = groups
        .iter()
        .find(|g| input["group_id"] == g.group_id)
        .ok_or_else(missing)?;
    let thread = group
        .threads
        .iter()
        .find(|t| input["thread_id"] == t.thread_id)
        .ok_or_else(missing)?;
    let member = &input["expected_ref"];
    ensure(
        input["expected_revision"] == group.revision
            && group.member_refs.contains(member)
            && thread.member_refs.contains(member),
        "revision_conflict",
        "原成员或话题已变化，请重新读取群聊。",
    )?;
    Ok(format!("{} · {}", group.name, thread.title)
        .chars()
        .take(100)
        .collect())
}

fn label(value: &Value) -> Result<String> {
    let text = value.as_str().unwrap_or_default().trim();
    ensure(
        !text.is_empty() && text.chars().count() <= 100 && !text.chars().any(char::is_control),
        "invalid_input",
        "请填写不超过 100 字的单行名称。",
    )?;
    Ok(text.to_owned())
}

fn validate_members(store: &Store, work: &Value, members: &[Value]) -> Result<()> {
    ensure(
        (1..=32).contains(&members.len()),
        "invalid_input",
        "请选择 1 至 32 个成员。",
    )?;
    let mut seen = BTreeSet::new();
    for member in members {
        let bot_id = member["bot_id"].as_str().unwrap_or_default();
        ensure(
            seen.insert(bot_id),
            "invalid_input",
            "同一成员只能加入一次。",
        )?;
        let bot = bots::read_bot(store, bot_id)?;
        ensure(&bot.work_ref == work, "forbidden", "成员不属于当前作品。")?;
        ensure(
            bot.status == "active" && bot.reference()? == *member,
            "revision_conflict",
            "成员已停用或配置已变化，请重新选择。",
        )?;
    }
    Ok(())
}

pub(super) fn write(store: &Store, client: &str, input: &Value) -> Result<Value> {
    let _lock = bots::dispatch_lock(store)?;
    store.recover()?;
    let key = input["operation_key"]
        .as_str()
        .ok_or_else(|| Error::new("invalid_input", "缺少操作键。"))?;
    let receipt = bots::operation_path(client, key)?;
    if let Some(value) = bots::replay(store, &receipt, input)? {
        return Ok(value);
    }
    let (path, mut groups) = catalog(store, client, input)?;
    let method = input["method"].as_str().unwrap_or_default();
    let group = if method == "group_create" {
        ensure(
            groups.len() < 256,
            "hetu.budget_exceeded",
            "当前作品的群聊目录已满。",
        )?;
        groups.push(Group {
            group_id: id("botgroup"),
            revision: 0,
            name: String::new(),
            member_refs: vec![],
            threads: vec![],
        });
        groups.last_mut().unwrap()
    } else {
        let group = groups
            .iter_mut()
            .find(|g| input["group_id"] == g.group_id)
            .ok_or_else(missing)?;
        ensure(
            input["expected_revision"] == group.revision,
            "revision_conflict",
            "群聊已变化，请重新读取。",
        )?;
        group
    };
    if matches!(method, "group_create" | "group_update") {
        group.name = label(&input["name"])?;
        group.member_refs = serde_json::from_value(input["member_refs"].clone())?;
    }
    if method != "group_rename_thread" {
        validate_members(store, &input["work_ref"], &group.member_refs)?;
    }
    let thread_id = match method {
        "group_create" | "group_new_thread" => {
            let title = if method == "group_create" {
                "主话题".into()
            } else {
                label(&input["title"])?
            };
            let thread_id = id("botthread");
            group.threads.push(Thread {
                thread_id: thread_id.clone(),
                title,
                member_refs: group.member_refs.clone(),
            });
            Some(thread_id)
        }
        "group_rename_thread" => {
            let thread = group
                .threads
                .iter_mut()
                .find(|t| input["thread_id"] == t.thread_id)
                .ok_or_else(missing)?;
            thread.title = label(&input["title"])?;
            Some(thread.thread_id.clone())
        }
        "group_update" => None,
        _ => return Err(Error::new("invalid_input", "未知群聊操作。")),
    };
    ensure(
        group.revision < 9_007_199_254_740_991,
        "hetu.budget_exceeded",
        "群聊修订已达上限。",
    )?;
    group.revision += 1;
    let record = json!({"kind":"bot_group","operation_key":key,"request_sha256":record_digest(input)?,"work_ref":input["work_ref"],"state":"succeeded",
        "result":{"group_id":group.group_id,"revision":group.revision,"thread_id":thread_id}});
    let bytes = serde_json::to_vec(&groups)?;
    ensure(
        bytes.len() <= 4 * 1024 * 1024 && store.entries("operations")?.len() < 4096,
        "hetu.budget_exceeded",
        "群聊目录或操作记录已达预算。",
    )?;
    store.transaction(&BTreeMap::from([
        (path, bytes),
        (receipt, serde_json::to_vec(&record)?),
    ]))?;
    Ok(record)
}

pub(super) fn check_target(store: &Store, client: &str, room: &Value, row: &Value) -> Result<()> {
    ensure(
        row["client"] == client
            && row["publication"] == "published"
            && row["group_id"] == room["group_id"]
            && row["thread_id"] == room["thread_id"]
            && row["bot"]["work_ref"] == room["work_ref"],
        "forbidden",
        "原会话不属于当前话题。",
    )?;
    let mut fixed = room.clone();
    fixed["expected_ref"] = row["bot_ref"].clone();
    member_title(store, client, &fixed)?;
    validate_members(
        store,
        &room["work_ref"],
        std::slice::from_ref(&row["bot_ref"]),
    )
}

// 从固定子操作投影回执。即使中途退出也只查询已有派发。
pub(super) fn receipt(
    store: &Store,
    client: &str,
    mut record: Value,
    call: impl Fn(Value) -> Result<Value>,
) -> Result<Value> {
    let mut accepted = 0;
    let mut rejected = 0;
    // 必须先核对派发者是否退出，再检查子操作是否存在。旧记录没有锁凭据。
    let finished = match record
        .as_object_mut()
        .and_then(|r| r.remove("delivery_lock"))
    {
        Some(Value::String(id)) => match store.group_delivery_lock(&id) {
            Ok(_) => true,
            Err(error) if error.code == "hetu.workspace_busy" => false,
            Err(error) => return Err(error),
        },
        _ => false,
    };
    let targets = record["result"]["targets"]
        .as_array_mut()
        .filter(|rows| !rows.is_empty())
        .ok_or_else(missing)?;
    let total = targets.len();
    for row in targets {
        let key = row
            .as_object_mut()
            .and_then(|r| r.remove("operation_key"))
            .ok_or_else(missing)?;
        let path = bots::operation_path(client, key.as_str().ok_or_else(missing)?)?;
        if store.exists(&path)? {
            let mut child = store.json(&path)?;
            ensure(
                child["session_id"] == row["session_id"],
                "hetu.integrity_failure",
                "原成员会话身份不符。",
            )?;
            if matches!(child["state"].as_str(), Some("dispatching" | "unknown")) {
                if let Ok(value) = call(json!({"method":"operation","operation_key":key})) {
                    child = value;
                }
            }
            row["state"] = child["state"].clone();
            let result = &child["result"];
            if child["state"] == "succeeded"
                && result["delivery"] == "accepted"
                && result["session_id"] == row["session_id"]
                && result["thread_id"].as_str().is_some_and(|id| !id.is_empty())
                && result["turn_id"].as_str().is_some_and(|id| !id.is_empty())
            {
                row["thread_id"] = result["thread_id"].clone();
                row["turn_id"] = result["turn_id"].clone();
            } else if child["state"] == "succeeded" {
                row["state"] = json!("unknown");
            }
            row["error"] = child["error"].clone();
        } else if finished && row["state"] == "unknown" {
            row["state"] = json!("rejected");
            row["error"] =
                json!({"code":"delivery_interrupted","message":"派发中断，尚未向该成员发送。"});
        }
        match row["state"].as_str() {
            Some("succeeded") => accepted += 1,
            Some("rejected") => rejected += 1,
            _ => {}
        }
    }
    let (state, delivery) = if accepted + rejected < total {
        ("unknown", "unknown")
    } else if rejected == total {
        record["error"] = json!({"code":"external_request_rejected","message":"全部成员均未受理，请查看原话题。"});
        ("rejected", "rejected")
    } else if accepted == total {
        ("succeeded", "accepted")
    } else {
        ("succeeded", "partial")
    };
    record["state"] = json!(state);
    record["result"]["delivery"] = json!(delivery);
    Ok(record)
}

pub(super) fn messages(
    store: &Store,
    client: &str,
    input: &Value,
    call: impl Fn(Value) -> Result<Value>,
) -> Result<Value> {
    let history = format!(
        "messages-{}.json",
        record_digest(&json!([
            client,
            input["work_ref"],
            input["group_id"],
            input["thread_id"]
        ]))?
    );
    let recent = || -> Result<Vec<String>> {
        Ok(if store.exists(&history)? {
            serde_json::from_slice(&store.read(&history)?)?
        } else {
            vec![]
        })
    };
    if input["method"] == "group_messages" {
        let (_, groups) = catalog(store, client, input)?;
        if !groups.iter().any(|g| {
            input["group_id"] == g.group_id
                && g.threads.iter().any(|t| input["thread_id"] == t.thread_id)
        }) {
            return Err(missing());
        }
        let mut rows = vec![];
        for path in recent()? {
            rows.push(receipt(store, client, store.json(&path)?, &call)?);
        }
        return Ok(json!({"messages":rows}));
    }
    let file = bots::operation_path(client, input["operation_key"].as_str().ok_or_else(missing)?)?;
    if let Some(old) = bots::replay(store, &file, input)? {
        return receipt(store, client, old, call);
    }
    let data = input["data"].as_str().unwrap_or_default();
    ensure(
        !data.trim().is_empty() && data.len() <= 65536,
        "invalid_input",
        "群消息为空或过长。",
    )?;
    let room = json!({"work_ref":input["work_ref"],"group_id":input["group_id"],"thread_id":input["thread_id"],"expected_revision":input["expected_revision"]});
    let mut seen = BTreeSet::new();
    let mut targets = vec![];
    for target in input["targets"].as_array().ok_or_else(missing)? {
        let session = target["session_id"].as_str().ok_or_else(missing)?;
        ensure(
            seen.insert(session)
                && session.starts_with("terminal-")
                && !session.contains(['/', '\\']),
            "invalid_input",
            "成员会话重复或无效。",
        )?;
        let row = store.json(&format!("sessions/{session}.json"))?;
        check_target(store, client, &room, &row)?;
        let live = call(json!({"method":"session_read","session_id":session}))?;
        ensure(
            live["generation"] == target["generation"]
                && live["surface"] == "gui"
                && live["state"] == "ready"
                && live["draft_available"] != true,
            "revision_conflict",
            "请核对成员聊天的连接与草稿。",
        )?;
        targets.push(json!({"session_id":session,"generation":target["generation"],"bot_id":row["bot_ref"]["bot_id"],"operation_key":id("delivery"),"state":"unknown"}));
    }
    let mut record = json!({"kind":"group_delivery","work_ref":input["work_ref"],"operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"state":"dispatching","result":{"group_id":input["group_id"],"thread_id":input["thread_id"],"revision":input["expected_revision"],"data":data,"targets":targets}});
    let delivery = id("delivery");
    record["delivery_lock"] = json!(delivery);
    let mut lease = None;
    let old = crate::local_settings::LocalSettings::open_default()?.with_bot_policy(
        |mode, _, enabled| {
            ensure(
                mode == "auto" && enabled,
                "hetu.execution_confirmation_required",
                "当前策略不允许群消息派发。",
            )?;
            let _lock = bots::dispatch_lock(store)?;
            store.recover()?;
            if let Some(old) = bots::replay(store, &file, input)? {
                return Ok(Some(old));
            }
            for target in &targets {
                check_target(
                    store,
                    client,
                    &room,
                    &store.json(&format!(
                        "sessions/{}.json",
                        target["session_id"].as_str().unwrap()
                    ))?,
                )?;
            }
            ensure(
                store.entries("operations")?.len() + targets.len() < 4096,
                "hetu.budget_exceeded",
                "Bot 操作记录已达预算。",
            )?;
            lease = Some(store.group_delivery_lock(&delivery)?);
            let mut rows = recent()?;
            rows.push(file.clone());
            if rows.len() > 10 {
                rows.remove(0);
            }
            store.transaction(&BTreeMap::from([
                (history.clone(), serde_json::to_vec(&rows)?),
                (file.clone(), serde_json::to_vec(&record)?),
            ]))?;
            Ok(None)
        },
    )?;
    if let Some(old) = old {
        return receipt(store, client, old, call);
    }
    for target in record["result"]["targets"].as_array_mut().unwrap() {
        if let Err(e) = call(
            json!({"method":"session_send","session_id":target["session_id"],"generation":target["generation"],"data":data,"operation_key":target["operation_key"],"group_delivery":room}),
        ) {
            let child = bots::operation_path(client, target["operation_key"].as_str().unwrap())?;
            if !store.exists(&child)? && e.code != "hetu.outcome_unknown" {
                target["state"] = json!("rejected");
                target["error"] = json!({"code":e.code,"message":e.message});
            }
        }
    }
    {
        let _lock = bots::dispatch_lock(store)?;
        store.recover()?;
        store.transaction(&BTreeMap::from([(file, serde_json::to_vec(&record)?)]))?;
    }
    drop(lease);
    receipt(store, client, record, call)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::bots::{Bot, Config};

    #[test]
    fn interrupted_delivery_reads_only_the_original_child_operations() {
        let directory = tempfile::tempdir().unwrap();
        let store = bots::open(directory.path()).unwrap();
        let delivery = id("delivery");
        let lease = store.group_delivery_lock(&delivery).unwrap();
        let record = json!({"delivery_lock":delivery,"result":{"targets":[
            {"session_id":"first","operation_key":"a","state":"unknown"},
            {"session_id":"second","operation_key":"b","state":"unknown"},
            {"session_id":"third","operation_key":"c","state":"unknown"}
        ]}});
        for (key, session, state) in [("a", "first", "succeeded"), ("b", "second", "dispatching")] {
            let child = json!({"session_id":session,"state":state,"result":{"delivery":"accepted","session_id":session,"thread_id":"thread","turn_id":"turn"}});
            store
                .install(
                    &bots::operation_path("generic", key).unwrap(),
                    &serde_json::to_vec(&child).unwrap(),
                    false,
                )
                .unwrap();
        }
        let query = |state: &str| {
            receipt(&store, "generic", record.clone(), |request| {
                assert_eq!(request, json!({"method":"operation","operation_key":"b"}));
                Ok(json!({"state":state,"result":{"delivery":"accepted","session_id":"second","thread_id":"thread","turn_id":"turn"}}))
            })
            .unwrap()
        };
        assert_eq!(query("unknown")["result"]["targets"][2]["state"], "unknown");
        drop(lease);
        let written = receipt(&store, "generic", record.clone(), |_| {
            Ok(json!({"state":"succeeded","result":{"delivery":"written","session_id":"second","thread_id":"thread","turn_id":"turn"}}))
        }).unwrap();
        assert_eq!(written["result"]["delivery"], "unknown");
        let pending = query("unknown");
        assert_eq!(pending["state"], "unknown");
        assert_eq!(
            pending["result"]["targets"][2]["error"]["code"],
            "delivery_interrupted"
        );
        let settled = query("succeeded");
        assert_eq!(settled["result"]["delivery"], "partial");
        assert_eq!(settled, query("succeeded"));
        assert!(settled.get("delivery_lock").is_none());
        assert!(
            settled["result"]["targets"][0]
                .get("operation_key")
                .is_none()
        );
    }

    #[test]
    fn delivery_distinguishes_partial_rejection_and_missing_receipts() {
        let directory = tempfile::tempdir().unwrap();
        let store = bots::open(directory.path()).unwrap();
        for (first, second, state, delivery) in [
            ("succeeded", "succeeded", "succeeded", "accepted"),
            ("succeeded", "rejected", "succeeded", "partial"),
            ("rejected", "rejected", "rejected", "rejected"),
            ("succeeded", "unknown", "unknown", "unknown"),
        ] {
            let record = json!({"result":{"targets":[{"operation_key":"a","state":first},{"operation_key":"b","state":second}]}});
            let value = receipt(&store, "generic", record, |_| panic!("不应派发")).unwrap();
            assert_eq!(value["state"], state);
            assert_eq!(value["result"]["delivery"], delivery);
        }
    }

    #[test]
    fn groups_pin_members_and_scope_without_creating_sessions() {
        let directory = tempfile::tempdir().unwrap();
        let store = bots::open(directory.path()).unwrap();
        let make = |status: &str| {
            let bot=Bot{bot_id:id("bot"),revision:1,status:status.into(),work_ref:Value::Null,
                config:Config::parse(json!({"name":"编审","purpose":"核对资料","execution":{"provider_id":"codex","surface":"gui","model_id":"test"}})).unwrap()};
            store
                .install(
                    &format!("profiles/{}.json", bot.bot_id),
                    &serde_json::to_vec(&bot).unwrap(),
                    false,
                )
                .unwrap();
            bot.reference().unwrap()
        };
        let member = make("active");
        let input = json!({"method":"group_create","name":"核对","member_refs":[member],"operation_key":"original"});
        let schema = jsonschema::validator_for(&super::super::definition("bots")).unwrap();
        assert!(schema.is_valid(&input));
        let mut changed = input.clone();
        changed["member_refs"] = json!([member, member]);
        assert!(!schema.is_valid(&changed));
        assert_eq!(
            write(&store, "generic", &changed).unwrap_err().code,
            "invalid_input"
        );
        changed["member_refs"] = json!([make("paused")]);
        assert_eq!(
            write(&store, "generic", &changed).unwrap_err().code,
            "revision_conflict"
        );
        changed = input.clone();
        changed["member_refs"][0]["revision"] = json!(2);
        assert_eq!(
            write(&store, "generic", &changed).unwrap_err().code,
            "revision_conflict"
        );
        changed = input.clone();
        changed["work_ref"] =
            json!({"kind":"novel","workspace_id":id("workspace"),"object_id":"other"});
        assert_eq!(
            write(&store, "generic", &changed).unwrap_err().code,
            "forbidden"
        );
        let original = write(&store, "generic", &input).unwrap();
        assert_eq!(write(&store, "generic", &input).unwrap(), original);
        assert_eq!(
            write(&store, "generic", &changed).unwrap_err().code,
            "operation_conflict"
        );
        let read_group = json!({"method":"group_read","group_id":original["result"]["group_id"]});
        assert_eq!(
            read(&store, "other", &read_group).unwrap_err().code,
            "not_found"
        );
        assert_eq!(
            read(&store, "generic", &read_group).unwrap()["group"]["threads"][0]["member_refs"],
            input["member_refs"]
        );
        assert!(store.entries("sessions").unwrap().is_empty());
    }
}
