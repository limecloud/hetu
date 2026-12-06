//! GitHub 投递先由可信桌面接收，进入原执行端前再核对授权。
use super::{
    bot_access::remote_id, bot_github::{github_id, github_repository},
    bot_slack_delivery::{connector_host_path, connector_host_proof}, bots,
};
use crate::{
    Error, Result, domain::{checked_id, digest, ensure}, infrastructure::store::Store,
    local_settings::LocalSettings, model_service::ModelService,
};
use serde_json::{Value, json};

fn validate(reference: &Value) -> Result<()> {
    checked_id(reference["bot_id"].as_str().unwrap_or_default(), "bot")?;
    ensure(
        ["id", "policy_revision"].iter().all(|key| remote_id(&reference[*key]))
            && ["app_id", "installation_id", "repository_id", "comment_id", "sender_id"]
                .iter().all(|key| github_id(&reference[*key]))
            && github_repository(&reference["repository"])
            && [ "thread_number", "expires_at" ].iter()
                .all(|key| reference[*key].as_u64().is_some_and(|value| value > 0 && value <= 9_007_199_254_740_991))
            && (reference["link_revision"].is_null() || reference["link_revision"].as_u64()
                .is_some_and(|value| value > 0 && value <= 9_007_199_254_740_991))
            && (reference["member_revision"].is_null() || remote_id(&reference["member_revision"]))
            && (reference["root_comment_id"].is_null() || (reference["event_type"] == "pull_request_review_comment"
                && github_id(&reference["root_comment_id"])))
            && matches!(reference["event_type"].as_str(), Some("issue_comment" | "pull_request_review_comment")),
        "hetu.integrity_failure",
        "GitHub 投递缺少固定评论身份。",
    )?;
    let id = digest(serde_json::to_vec(&json!([
        reference["app_id"],reference["repository_id"],reference["event_type"],reference["comment_id"]
    ]))?);
    ensure(reference["id"] == id, "hetu.integrity_failure", "GitHub 投递身份无法核对。")
}

fn read_work(store: &Store, reference: &Value) -> Result<Option<Value>> {
    let id = reference["bot_id"].as_str().unwrap_or_default();
    if !store.exists(&format!("profiles/{id}.json"))? {
        return Ok(None);
    }
    let bot = bots::read_bot(store,id)?;
    Ok((bot.status == "active").then_some(bot.work_ref))
}

fn receipt_view(receipt: &Value) -> Value {
    json!({"reference":receipt["reference"],"work_ref":receipt["work_ref"],
        "connection":receipt["connection"],"received_at":receipt["received_at"],"outcome":receipt["outcome"]})
}

pub(super) fn request(input: &Value) -> Result<Value> {
    let action = input["method"].as_str().unwrap_or_default();
    let id = &input["delivery_id"];
    ensure(input.as_object().is_some_and(|fields| match action {
        "list" | "pending" => fields.len() == 1,
        "claim" | "get" | "authorize" | "reply-status" => fields.len() == 2 && remote_id(id),
        "reply" => fields.len() == 3 && remote_id(id)
            && input["text"].as_str().is_some_and(|text| !text.trim().is_empty() && text.len() <= 64000),
        "finish" => fields.len() == 3 && remote_id(id)
            && matches!(input["outcome"].as_str(), Some("expired" | "revoked" | "ignored" | "stopped")),
        _ => false,
    }), "invalid_input", "需要确切的 GitHub 原投递。")?;

    let service = ModelService::open_default()?;
    let identity = service.bot_access_identity()?;
    let store = bots::open(&crate::collaboration::default_directory()?)?;
    let settings = LocalSettings::open_default()?;
    let enabled = settings.with_bot_policy(|_, _, enabled| Ok(enabled))?;
    if matches!(action, "list" | "pending")
        && (!enabled || !store.exists(&connector_host_path(&identity,"github")?)?)
    {
        return Ok(json!({"deliveries":[]}));
    }
    ensure(enabled, "forbidden", "请先启用 Bots。")?;

    let folder = "github-deliveries";
    store.directory(folder)?;
    if action == "pending" {
        let _lock = store.read_lock()?;
        let mut deliveries = Vec::new();
        for file in store.entries(folder)? {
            let Some(raw_id) = file.strip_suffix(".json").filter(|id| remote_id(&json!(id))) else { continue };
            let receipt = store.json(&format!("{folder}/{file}"))?;
            if receipt["connection"] != identity || !receipt["outcome"].is_null() { continue }
            let reference = &receipt["reference"];
            validate(reference)?;
            if reference["id"] == raw_id && read_work(&store,reference)?.as_ref() == Some(&receipt["work_ref"]) {
                deliveries.push(json!({"id":raw_id,"expires_at":reference["expires_at"]}));
            }
        }
        deliveries.sort_by_key(|row| (row["expires_at"].as_u64(),row["id"].as_str().unwrap_or_default().to_owned()));
        deliveries.truncate(100);
        return Ok(json!({"deliveries":deliveries}));
    }

    let call = |verb: &str, target: &Value, path: &str| {
        let proof = connector_host_proof(&store,&identity,"github",verb,target,false)?;
        service.bot_access_api(&identity,"POST",path,Some(&json!({"proof":proof})))
    };
    let ready = || -> Result<Vec<Value>> {
        let result = call("list",&Value::Null,"/github-deliveries")?;
        let rows = result["deliveries"].as_array().filter(|rows| rows.len() <= 20)
            .ok_or_else(|| Error::new("hetu.integrity_failure","GitHub 投递目录无效。"))?;
        let _lock = store.read_lock()?;
        let mut admitted = Vec::new();
        for reference in rows {
            validate(reference)?;
            if let Some(work_ref) = read_work(&store,reference)? {
                admitted.push(json!({"reference":reference,"work_ref":work_ref}));
            }
        }
        Ok(admitted)
    };
    if action == "list" {
        return Ok(json!({"deliveries":ready()?}));
    }

    let raw_id = id.as_str().unwrap();
    let path = format!("/github-deliveries/{raw_id}");
    let file = format!("{folder}/{raw_id}.json");
    let validate_saved = |receipt: &Value| -> Result<()> {
        let reference = &receipt["reference"];
        validate(reference)?;
        ensure(reference["id"] == *id && receipt["connection"] == identity
            && read_work(&store,reference)?.as_ref() == Some(&receipt["work_ref"]),
            "forbidden", "GitHub 原投递的账号或作品范围已变化。")
    };
    let read_saved = || -> Result<Value> {
        let receipt = store.json(&file)?;
        validate_saved(&receipt)?;
        Ok(receipt)
    };
    {
        let _lock = store.read_lock()?;
        if action == "get" {
            return Ok(receipt_view(&read_saved()?));
        }
    }
    if action == "finish" {
        let _lock = bots::dispatch_lock(&store)?;
        let mut receipt = read_saved()?;
        ensure(receipt["outcome"].is_null() || receipt["outcome"] == input["outcome"],
            "operation_conflict", "原 GitHub 投递已有不同结果。")?;
        if receipt["outcome"].is_null() {
            receipt["outcome"] = input["outcome"].clone();
            receipt["text"] = Value::Null;
            store.install(&file,&serde_json::to_vec(&receipt)?,false)?;
        }
        return Ok(receipt_view(&receipt));
    }
    let require_auto = || {
        settings.with_bot_policy(|mode, _, enabled| ensure(
            mode == "auto" && enabled,
            "hetu.execution_confirmation_required",
            "当前策略不允许新的 GitHub 派发。",
        ))
    };
    if matches!(action, "reply" | "reply-status") {
        let sending = action == "reply";
        if sending { require_auto()?; }
        {
            let _lock = store.read_lock()?;
            let receipt = read_saved()?;
            ensure(receipt["received_at"].as_u64().is_some() && matches!(
                receipt["outcome"].as_str(), None | Some("posted" | "refused")
            ), "forbidden", "原 GitHub 投递尚未收到或已结束。")?;
        }
        let result = if sending {
            let text = input["text"].as_str().unwrap();
            let proof = connector_host_proof(&store,&identity,"github",action,
                &json!([id,digest(text.as_bytes())]),false)?;
            service.bot_access_api(&identity,"POST",&format!("{path}/{action}"),
                Some(&json!({"proof":proof,"text":text})))?
        } else {
            call(action,id,&format!("{path}/{action}"))?
        };
        ensure(result["id"] == *id && match result["state"].as_str() {
            Some("posted") => github_id(&result["comment_id"]),
            Some("refused" | "unknown") => result["comment_id"].is_null(),
            Some("none") => !sending && result["comment_id"].is_null(),
            _ => false,
        }, "hetu.integrity_failure", "GitHub 回复回执无法核对。")?;
        if matches!(result["state"].as_str(), Some("posted" | "refused")) {
            let _lock = bots::dispatch_lock(&store)?;
            let mut receipt = read_saved()?;
            ensure(receipt["outcome"].is_null() || (receipt["outcome"] == result["state"]
                && receipt["reply_comment_id"] == result["comment_id"]),
                "operation_conflict", "原 GitHub 投递已有不同结果。")?;
            if receipt["outcome"].is_null() {
                receipt["outcome"] = result["state"].clone();
                receipt["reply_comment_id"] = result["comment_id"].clone();
                receipt["text"] = Value::Null;
                store.install(&file,&serde_json::to_vec(&receipt)?,false)?;
            }
        }
        return Ok(json!({"id":id,"state":result["state"],"comment_id":result["comment_id"]}));
    }
    if action == "authorize" {
        require_auto()?;
        let reply = call("authorize",id,&format!("{path}/authorize"))?;
        let _lock = store.read_lock()?;
        let receipt = read_saved()?;
        ensure(reply["id"] == *id && reply["authorized"] == true
            && receipt["received_at"].as_u64().is_some() && receipt["outcome"].is_null()
            && receipt["text"].as_str().is_some_and(|text| !text.trim().is_empty() && text.len() <= 16384),
            "forbidden", "GitHub 原投递尚未收到或已失效。")?;
        return Ok(json!({"id":id,"authorized":true,"text":receipt["text"]}));
    }

    let need_claim = {
        let _lock = store.read_lock()?;
        if store.exists(&file)? {
            let saved = read_saved()?;
            if saved["received_at"].as_u64().is_some() || !saved["outcome"].is_null() {
                return Ok(receipt_view(&saved));
            }
            false
        } else {
            true
        }
    };
    if need_claim {
        let expected = ready()?.into_iter().find(|row| row["reference"]["id"] == *id)
            .ok_or_else(|| Error::new("not_found","原 GitHub 投递已失效或不可领取。"))?;
        let result = call("claim",id,&format!("{path}/claim"))?;
        let mut reference = result["reference"].clone();
        validate(&reference)?;
        let claimed_at = reference.as_object_mut().unwrap().remove("claimed_at").unwrap_or_default();
        ensure(reference == expected["reference"] && claimed_at.as_u64().is_some()
            && result["text"].as_str().is_some_and(|text| !text.trim().is_empty() && text.len() <= 16384),
            "hetu.integrity_failure", "GitHub 正文和原投递目录不符。")?;
        let new = json!({"reference":reference,"work_ref":expected["work_ref"],"connection":identity,
            "text":result["text"],"claimed_at":claimed_at,"received_at":null});
        let _lock = bots::dispatch_lock(&store)?;
        validate_saved(&new)?;
        if store.exists(&file)? {
            let saved = read_saved()?;
            ensure(saved["reference"] == reference && (saved["text"] == new["text"] || !saved["outcome"].is_null()),
                "operation_conflict", "GitHub 原投递和已保存记录不同。")?;
        } else {
            store.install(&file,&serde_json::to_vec(&new)?,true)?;
        }
    }
    let ack = call("received",id,&format!("{path}/received"))?;
    ensure(ack["id"] == *id && ack["received_at"].as_u64().is_some(),
        "hetu.integrity_failure", "GitHub 收到回执无法核对。")?;
    let _lock = bots::dispatch_lock(&store)?;
    let mut saved = read_saved()?;
    ensure(saved["received_at"].is_null() || saved["received_at"] == ack["received_at"],
        "operation_conflict", "GitHub 原接收记录已变化。")?;
    if saved["received_at"].is_null() {
        saved["received_at"] = ack["received_at"].clone();
        store.install(&file,&serde_json::to_vec(&saved)?,false)?;
    }
    Ok(receipt_view(&saved))
}
