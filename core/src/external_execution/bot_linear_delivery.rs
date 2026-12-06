//! Linear 投递和原活动回执只通过可信桌面宿主处理。
use super::{
    bot_access::{linear_workspace, remote_id},
    bot_slack_delivery::{connector_host_path, connector_host_proof},
    bots,
};
use crate::{
    Error, Result,
    domain::{checked_id, digest, ensure},
    infrastructure::store::Store,
    local_settings::LocalSettings,
    model_service::ModelService,
};
use serde_json::{Value, json};

fn validate(row: &Value) -> Result<()> {
    checked_id(row["bot_id"].as_str().unwrap_or_default(), "bot")?;
    let created = row["kind"] == "created";
    ensure(
        ["id", "generation", "grant_generation"]
            .iter()
            .all(|key| remote_id(&row[*key]))
            && ["workspace_id", "session_id", "requester_id", "app_user_id"]
                .iter()
                .all(|key| linear_workspace(&row[*key]))
            && row["client_id"]
                .as_str()
                .is_some_and(|value| !value.is_empty() && value.len() <= 128)
            && matches!(row["kind"].as_str(), Some("created" | "prompted" | "stop"))
            && if created {
                row["activity_id"].is_null()
            } else {
                linear_workspace(&row["activity_id"])
            }
            && row["occurred_at"].as_u64().is_some()
            && row["expires_at"].as_u64().is_some(),
        "hetu.integrity_failure",
        "Linear 投递缺少固定身份。",
    )?;
    let id = digest(serde_json::to_vec(&json!([
        row["client_id"],
        row["workspace_id"],
        row["session_id"],
        row["activity_id"]
    ]))?);
    ensure(
        row["id"] == id,
        "hetu.integrity_failure",
        "Linear 投递身份无法核对。",
    )
}

fn work(store: &Store, row: &Value) -> Result<Option<Value>> {
    let bot_id = row["bot_id"].as_str().unwrap_or_default();
    if !store.exists(&format!("profiles/{bot_id}.json"))? {
        return Ok(None);
    }
    let bot = bots::read_bot(store, bot_id)?;
    Ok((bot.status == "active").then_some(bot.work_ref))
}

pub(super) fn request(input: &Value) -> Result<Value> {
    let action = input["method"].as_str().unwrap_or_default();
    let id = &input["delivery_id"];
    ensure(
        input.as_object().is_some_and(|fields| match action {
            "list" | "pending" => fields.len() == 1,
            "claim" | "get" | "authorize" | "reply-status" => fields.len() == 2 && remote_id(id),
            "reply" => {
                fields.len() == 4
                    && remote_id(id)
                    && matches!(input["kind"].as_str(), Some("response" | "error"))
                    && input["text"]
                        .as_str()
                        .is_some_and(|text| !text.trim().is_empty() && text.len() <= 65536)
            }
            "finish" => {
                fields.len() == 3
                    && remote_id(id)
                    && matches!(
                        input["outcome"].as_str(),
                        Some("expired" | "revoked" | "stopped" | "ignored")
                    )
            }
            _ => false,
        }),
        "invalid_input",
        "需要原 Linear 投递。",
    )?;

    let service = ModelService::open_default()?;
    let identity = service.bot_access_identity()?;
    let store = bots::open(&crate::collaboration::default_directory()?)?;
    let settings = LocalSettings::open_default()?;
    let enabled = settings.with_bot_policy(|_, _, enabled| Ok(enabled))?;
    if matches!(action, "list" | "pending")
        && (!enabled || !store.exists(&connector_host_path(&identity, "linear")?)?)
    {
        return Ok(json!({"deliveries":[]}));
    }
    ensure(enabled, "forbidden", "请先启用 Bots。")?;
    let require_auto = || {
        settings.with_bot_policy(|mode, _, enabled| {
            ensure(
                mode == "auto" && enabled,
                "hetu.execution_confirmation_required",
                "当前策略不允许新的 Linear 派发或回复。",
            )
        })
    };
    if action == "pending" {
        store.directory("linear-deliveries")?;
        let _lock = store.read_lock()?;
        let mut deliveries = Vec::new();
        for file in store.entries("linear-deliveries")? {
            let Some(id) = file
                .strip_suffix(".json")
                .filter(|id| remote_id(&json!(id)))
            else {
                continue;
            };
            let receipt: Value = store.json(&format!("linear-deliveries/{file}"))?;
            if receipt["connection"] != identity || !receipt["outcome"].is_null() {
                continue;
            }
            let row = &receipt["reference"];
            validate(row)?;
            if row["id"] == id && work(&store, row)?.as_ref() == Some(&receipt["work_ref"]) {
                deliveries
                    .push(json!({"id":id,"kind":row["kind"],"occurred_at":row["occurred_at"]}));
            }
        }
        // 停止先于同批的新输入处理。旧投递之后仍沿本机原轮次确认结果。
        deliveries.sort_by_key(|row| {
            (
                row["kind"] != "stop",
                row["occurred_at"].as_u64(),
                row["id"].as_str().unwrap_or_default().to_owned(),
            )
        });
        deliveries.truncate(100);
        return Ok(json!({"deliveries":deliveries}));
    }
    let call = |verb: &str, target: &Value, path: &str| {
        let proof = connector_host_proof(&store, &identity, "linear", verb, target, false)?;
        service.bot_access_api(&identity, "POST", path, Some(&json!({"proof":proof})))
    };
    let ready = || -> Result<Vec<Value>> {
        let result = call("list", &Value::Null, "/linear-deliveries")?;
        let rows = result["deliveries"]
            .as_array()
            .filter(|rows| rows.len() <= 20)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "Linear 投递目录无效。"))?;
        let _lock = store.read_lock()?;
        let mut admitted = Vec::new();
        for row in rows {
            validate(row)?;
            if let Some(work_ref) = work(&store, row)? {
                admitted.push(json!({"reference":row,"work_ref":work_ref}));
            }
        }
        Ok(admitted)
    };
    if action == "list" {
        return Ok(json!({"deliveries":ready()?}));
    }

    let path = format!("/linear-deliveries/{}", id.as_str().unwrap());
    let saved = format!("linear-deliveries/{}.json", id.as_str().unwrap());
    let validate_receipt = |receipt: &Value| -> Result<()> {
        let reference = &receipt["reference"];
        validate(reference)?;
        ensure(
            reference["id"] == *id
                && receipt["connection"] == identity
                && work(&store, reference)?.as_ref() == Some(&receipt["work_ref"]),
            "forbidden",
            "原 Linear 投递的账号或作品范围已变化。",
        )
    };
    let original = {
        let _lock = store.read_lock()?;
        if store.exists(&saved)? {
            let receipt: Value = store.json(&saved)?;
            validate_receipt(&receipt)?;
            Some(receipt)
        } else {
            None
        }
    };
    let missing = || Error::new("not_found", "找不到原 Linear 本机接收记录。");
    if action == "get" {
        return original.ok_or_else(missing);
    }
    let settle = |outcome: &Value, activity: &Value| -> Result<Value> {
        let _lock = bots::dispatch_lock(&store)?;
        let mut receipt: Value = store.json(&saved)?;
        validate_receipt(&receipt)?;
        ensure(
            receipt["outcome"].is_null()
                || (receipt["outcome"] == *outcome && receipt["reply_activity_id"] == *activity),
            "operation_conflict",
            "原 Linear 投递已有不同的结果。",
        )?;
        if receipt["outcome"].is_null() {
            receipt["outcome"] = outcome.clone();
            receipt["reply_activity_id"] = activity.clone();
            store.install(&saved, &serde_json::to_vec(&receipt)?, false)?;
        }
        Ok(receipt)
    };
    if action == "finish" {
        original.ok_or_else(missing)?;
        return settle(&input["outcome"], &Value::Null);
    }
    if matches!(action, "reply" | "reply-status") {
        let original = original.ok_or_else(missing)?;
        ensure(
            original["received_at"].as_u64().is_some(),
            "forbidden",
            "原 Linear 投递尚未确认收到。",
        )?;
        if action == "reply-status"
            && matches!(original["outcome"].as_str(), Some("posted" | "refused"))
        {
            return Ok(
                json!({"id":id,"state":original["outcome"],"activity_id":original["reply_activity_id"]}),
            );
        }
        let sending = action == "reply";
        if sending {
            require_auto()?;
        }
        ensure(
            matches!(
                original["outcome"].as_str(),
                None | Some("posted" | "refused")
            ),
            "forbidden",
            "原 Linear 投递已结束。",
        )?;
        let mut body = if sending {
            json!({"kind":input["kind"],"text":input["text"]})
        } else {
            json!({})
        };
        let target = if sending {
            json!([
                id,
                input["kind"],
                digest(input["text"].as_str().unwrap().as_bytes())
            ])
        } else {
            id.clone()
        };
        body["proof"] = connector_host_proof(&store, &identity, "linear", action, &target, false)?;
        let result =
            service.bot_access_api(&identity, "POST", &format!("{path}/{action}"), Some(&body))?;
        ensure(
            result["id"] == *id
                && match result["state"].as_str() {
                    Some("posted") => linear_workspace(&result["activity_id"]),
                    Some("refused" | "unknown") => result["activity_id"].is_null(),
                    Some("none") => !sending && result["activity_id"].is_null(),
                    _ => false,
                },
            "hetu.integrity_failure",
            "Linear 回复回执无法核对。",
        )?;
        if matches!(result["state"].as_str(), Some("posted" | "refused")) {
            settle(&result["state"], &result["activity_id"])?;
        }
        return Ok(json!({"id":id,"state":result["state"],"activity_id":result["activity_id"]}));
    }
    if action == "authorize" {
        let original = original.ok_or_else(missing)?;
        ensure(
            original["received_at"].as_u64().is_some() && original["outcome"].is_null(),
            "forbidden",
            "原 Linear 投递尚未收到或已结束。",
        )?;
        if original["reference"]["kind"] != "stop" {
            require_auto()?;
        }
        let result = call(action, id, &format!("{path}/authorize"))?;
        let _lock = store.read_lock()?;
        validate_receipt(&original)?;
        ensure(
            result["id"] == *id && result["authorized"] == true,
            "forbidden",
            "原 Linear 投递已失效。",
        )?;
        return Ok(json!({"id":id,"authorized":true}));
    }

    let prepared = match original {
        Some(receipt) if receipt["received_at"].as_u64().is_some() => return Ok(receipt),
        Some(receipt) => receipt,
        None => {
            let expected = ready()?
                .into_iter()
                .find(|row| row["reference"]["id"] == *id)
                .ok_or_else(|| Error::new("not_found", "原 Linear 投递已失效或不可领取。"))?;
            let result = call(action, id, &format!("{path}/claim"))?;
            let delivery = &result["delivery"];
            validate(delivery)?;
            let text = delivery["text"]
                .as_str()
                .filter(|text| text.len() <= 65536)
                .ok_or_else(|| Error::new("hetu.integrity_failure", "Linear 投递正文无法核对。"))?;
            let mut reference = delivery.clone();
            for field in ["text", "claimed_at", "received_at"] {
                reference.as_object_mut().unwrap().remove(field);
            }
            ensure(
                reference == expected["reference"] && delivery["claimed_at"].as_u64().is_some(),
                "hetu.integrity_failure",
                "Linear 正文和原投递目录不符。",
            )?;
            settings.with_bot_policy(|_, _, enabled| {
                ensure(enabled, "forbidden", "请先启用 Bots。")?;
                let _lock = bots::dispatch_lock(&store)?;
                let receipt = json!({"reference":reference,"work_ref":expected["work_ref"],
                    "connection":identity,"text":text,"claimed_at":delivery["claimed_at"],"received_at":null});
                validate_receipt(&receipt)?;
                store.directory("linear-deliveries")?;
                if store.exists(&saved)? {
                    let present: Value = store.json(&saved)?;
                    validate_receipt(&present)?;
                    ensure(present["reference"] == receipt["reference"] && present["text"] == receipt["text"],
                        "operation_conflict", "原 Linear 投递和已保存的正文不同。")?;
                    return Ok(present);
                }
                store.install(&saved,&serde_json::to_vec(&receipt)?,true)?;
                Ok(receipt)
            })?
        }
    };
    let ack = call("received", id, &format!("{path}/received"))?;
    ensure(
        ack["id"] == *id && ack["received_at"].as_u64().is_some(),
        "hetu.integrity_failure",
        "Linear 收到回执无法核对。",
    )?;
    let _lock = bots::dispatch_lock(&store)?;
    let mut current: Value = store.json(&saved)?;
    validate_receipt(&current)?;
    ensure(
        current["reference"] == prepared["reference"]
            && current["text"] == prepared["text"]
            && (current["received_at"].is_null() || current["received_at"] == ack["received_at"]),
        "operation_conflict",
        "原 Linear 接收记录已变化。",
    )?;
    current["received_at"] = ack["received_at"].clone();
    store.install(&saved, &serde_json::to_vec(&current)?, false)?;
    Ok(current)
}
