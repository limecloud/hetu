//! 原 Slack 宿主的签名、投递领取及持久接收回执。
use super::{
    bot_access::{disconnected, remote_id, slack_workspace},
    bots,
};
use crate::{
    Error, Result,
    domain::{checked_id, digest, ensure},
    infrastructure::store::Store,
    local_settings::LocalSettings,
    model_service::ModelService,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
    rand::SystemRandom,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) fn connector_host_path(identity: &Value, provider: &str) -> Result<String> {
    ensure(
        remote_id(&identity["account_ref"]),
        "hetu.integrity_failure",
        "连接器宿主缺少账号身份。",
    )?;
    Ok(format!(
        "{provider}-hosts/{}.json",
        identity["account_ref"].as_str().unwrap()
    ))
}

fn host_path(identity: &Value) -> Result<String> {
    connector_host_path(identity, "slack")
}

pub(super) fn host_proof(
    store: &Store,
    identity: &Value,
    action: &str,
    target: &Value,
    create: bool,
) -> Result<Value> {
    connector_host_proof(store, identity, "slack", action, target, create)
}

pub(super) fn connector_host_proof(
    store: &Store,
    identity: &Value,
    provider: &str,
    action: &str,
    target: &Value,
    create: bool,
) -> Result<Value> {
    let path = connector_host_path(identity, provider)?;
    let encoded = {
        let _lock = bots::dispatch_lock(store)?;
        if store.exists(&path)? {
            let key = store.json(&path)?;
            ensure(
                key["connection"] == *identity,
                "forbidden",
                "连接器的原执行宿主身份已变化。",
            )?;
            key["key"]
                .as_str()
                .filter(|key| key.len() <= 256)
                .ok_or_else(|| {
                    Error::new("hetu.integrity_failure", "连接器宿主密钥无法读取。")
                })?
                .to_owned()
        } else {
            ensure(create, "not_found", "此设备尚未绑定连接器。")?;
            let data = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).map_err(|_| {
                Error::new("hetu.integrity_failure", "无法生成连接器宿主密钥。")
            })?;
            let encoded = URL_SAFE_NO_PAD.encode(data);
            store.directory(&format!("{provider}-hosts"))?;
            store.install(
                &path,
                &serde_json::to_vec(&json!({"connection":identity,"key":encoded}))?,
                true,
            )?;
            encoded
        }
    };
    let invalid = || Error::new("hetu.integrity_failure", "连接器宿主密钥无法读取。");
    let bytes = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
    let key = Ed25519KeyPair::from_pkcs8(&bytes).map_err(|_| invalid())?;
    let public_key = URL_SAFE_NO_PAD.encode(key.public_key().as_ref());
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let signed_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| invalid())?
        .as_secs();
    let message = json!([
        format!("hetu-{provider}-host/v1"),
        identity["account_ref"],
        action,
        target,
        public_key,
        nonce,
        signed_at
    ]);
    let signature = URL_SAFE_NO_PAD.encode(key.sign(&serde_json::to_vec(&message)?).as_ref());
    Ok(json!({"public_key":public_key,"nonce":nonce,"signed_at":signed_at,"signature":signature}))
}

fn slack_id(value: &Value, prefixes: &[char]) -> bool {
    value.as_str().is_some_and(|id| {
        (3..=32).contains(&id.len())
            && id.starts_with(prefixes)
            && id
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
    })
}

fn slack_time(value: &Value) -> bool {
    value.as_str().is_some_and(|time| {
        time.len() == 17
            && time.as_bytes()[10] == b'.'
            && time
                .bytes()
                .enumerate()
                .all(|(at, byte)| at == 10 || byte.is_ascii_digit())
    })
}

fn delivery_shape(row: &Value) -> Result<()> {
    checked_id(row["bot_id"].as_str().unwrap_or_default(), "bot")?;
    ensure(
        ["id", "connector_id", "grant_id"]
            .iter()
            .all(|key| remote_id(&row[key]))
            && (row["connection_key"].is_null() || remote_id(&row["connection_key"]))
            && slack_workspace(&row["workspace_id"])
            && slack_id(&row["app_id"], &['A'])
            && slack_id(&row["requester_id"], &['U', 'W'])
            && slack_id(&row["bot_user_id"], &['U', 'W'])
            && row["decided_at"].as_u64().is_some()
            && row["expires_at"].as_u64().is_some(),
        "hetu.integrity_failure",
        "Slack 投递缺少固定身份。",
    )
}

fn matching_grant(store: &Store, identity: &Value, row: &Value) -> Result<Option<Value>> {
    let bot_id = row["bot_id"].as_str().unwrap();
    let grant_id = row["grant_id"].as_str().unwrap();
    let file = format!("access-grants/{bot_id}/{grant_id}.json");
    if !store.exists(&format!("profiles/{bot_id}.json"))?
        || !store.exists(&file)?
        || store.exists(&format!("access-revocations/{bot_id}/{grant_id}.json"))?
    {
        return Ok(None);
    }
    let bot = bots::read_bot(store, bot_id)?;
    let grant: Value = store.json(&file)?;
    let grant_key = grant
        .get("connection_key")
        .unwrap_or(&grant["connector_id"]);
    let delivery_key = row.get("connection_key").unwrap_or(&row["connector_id"]);
    if grant_key != delivery_key || disconnected(store, &grant["connector_id"], grant_key)? {
        return Ok(None);
    }
    let matches = bot.status == "active"
        && grant["work_ref"] == bot.work_ref
        && grant["connection"] == *identity
        && grant["source"] == "slack"
        && grant["request_id"] == row["grant_id"]
        && [
            "bot_id",
            "connector_id",
            "workspace_id",
            "requester_id",
            "decided_at",
        ]
        .iter()
        .all(|key| grant[key] == row[key]);
    Ok(matches.then_some(bot.work_ref))
}

fn admitted_message<'a>(row: &'a Value, id: &str) -> Result<&'a Value> {
    let message = &row["message"];
    ensure(
        row["id"] == id
            && [
                "connector_id",
                "app_id",
                "workspace_id",
                "bot_user_id",
                "requester_id",
            ]
            .iter()
            .all(|key| message[key] == row[key])
            && message["event_id"]
                .as_str()
                .is_some_and(|id| id.starts_with("Ev") && id.len() <= 66)
            && digest(serde_json::to_vec(&json!([
                message["app_id"],
                message["event_id"]
            ]))?)
                == id
            && slack_id(&message["channel_id"], &['C', 'D', 'G'])
            && slack_time(&message["message_ts"])
            && (message["thread_ts"].is_null() || slack_time(&message["thread_ts"]))
            && message["direct"].is_boolean()
            && message["text"]
                .as_str()
                .is_some_and(|text| text.len() <= 8192),
        "hetu.integrity_failure",
        "Slack 消息与原投递不符。",
    )?;
    Ok(message)
}

fn read_local(store: &Store, path: &str, id: &str, identity: &Value) -> Result<Option<Value>> {
    if !store.exists(path)? {
        return Ok(None);
    }
    let original: Value = store.json(path)?;
    let delivery = &original["delivery"];
    delivery_shape(&delivery["reference"])?;
    let work = matching_grant(store, identity, &delivery["reference"])?;
    ensure(
        delivery["reference"]["id"] == id
            && delivery["connection"] == *identity
            && work.as_ref() == Some(&delivery["work_ref"]),
        "forbidden",
        "原 Slack 授予当前不可用。",
    )?;
    Ok(Some(original))
}

pub(super) fn request(input: &Value) -> Result<Value> {
    let action = input["method"].as_str().unwrap_or_default();
    let fields = input
        .as_object()
        .ok_or_else(|| Error::new("invalid_input", "需要原 Slack 投递。"))?;
    ensure(
        match action {
            "list" | "pending" => fields.len() == 1,
            "claim" | "get" | "authorize" | "reply-status" => {
                fields.len() == 2 && remote_id(&input["delivery_id"])
            }
            "reply" => {
                fields.len() == 3
                    && remote_id(&input["delivery_id"])
                    && input["text"]
                        .as_str()
                        .is_some_and(|text| !text.trim().is_empty() && text.len() <= 10_000)
            }
            "finish" => {
                fields.len() == 3
                    && remote_id(&input["delivery_id"])
                    && matches!(
                        input["outcome"].as_str(),
                        Some("posted" | "refused" | "unknown" | "failed" | "expired")
                    )
            }
            _ => false,
        },
        "invalid_input",
        "需要原 Slack 投递。",
    )?;
    let service = ModelService::open_default()?;
    let identity = service.bot_access_identity()?;
    let store = bots::open(&crate::collaboration::default_directory()?)?;
    let settings = LocalSettings::open_default()?;
    let enabled = settings.with_bot_policy(|_, _, enabled| Ok(enabled))?;
    if action == "list" && (!enabled || !store.exists(&host_path(&identity)?)?) {
        return Ok(json!({"deliveries":[]}));
    }
    ensure(enabled, "forbidden", "请先启用 Bots。")?;
    if action == "pending" {
        if !store.exists(&host_path(&identity)?)? {
            return Ok(json!({"deliveries":[]}));
        }
        store.directory("slack-deliveries")?;
        let _lock = store.read_lock()?;
        let mut deliveries = Vec::new();
        {
            for file in store.entries("slack-deliveries")? {
                let Some(id) = file
                    .strip_suffix(".json")
                    .filter(|id| remote_id(&json!(id)))
                else {
                    continue;
                };
                let receipt: Value = store.json(&format!("slack-deliveries/{file}"))?;
                if !receipt["outcome"].is_null() || receipt["delivery"]["connection"] != identity {
                    continue;
                }
                let reference = &receipt["delivery"]["reference"];
                delivery_shape(reference)?;
                if reference["id"] == id && matching_grant(&store, &identity, reference)?.is_some()
                {
                    deliveries.push(json!({"id":id,"expires_at":reference["expires_at"]}));
                }
            }
        }
        deliveries.sort_by_key(|row| row["expires_at"].as_u64().unwrap_or_default());
        deliveries.truncate(100);
        return Ok(json!({"deliveries":deliveries}));
    }
    let call = |verb, target: &Value, path: &str| {
        let proof = host_proof(&store, &identity, verb, target, false)?;
        service.bot_access_api(&identity, "POST", path, Some(&json!({"proof":proof})))
    };
    // 列表只投影可核对的身份。原宿主在本机授予核对后才向网站领取正文。
    let list = || -> Result<Vec<Value>> {
        let data = call("list", &Value::Null, "/slack-deliveries")?;
        let rows = data["deliveries"]
            .as_array()
            .filter(|rows| rows.len() <= 20)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "Slack 投递目录回执无效。"))?;
        let _lock = store.read_lock()?;
        let mut admitted = Vec::new();
        for row in rows {
            delivery_shape(row)?;
            if let Some(work_ref) = matching_grant(&store, &identity, row)? {
                admitted.push(
                    json!({"id":row["id"],"bot_id":row["bot_id"],"work_ref":work_ref,
                    "expires_at":row["expires_at"]}),
                );
            }
        }
        Ok(admitted)
    };
    if action == "list" {
        return Ok(json!({"deliveries":list()?}));
    }
    let id = input["delivery_id"].as_str().unwrap();
    let saved = format!("slack-deliveries/{id}.json");
    if action == "finish" {
        let _lock = bots::dispatch_lock(&store)?;
        let mut original = read_local(&store, &saved, id, &identity)?
            .ok_or_else(|| Error::new("not_found", "找不到原 Slack 本机回执。"))?;
        ensure(
            original["outcome"].is_null() || original["outcome"] == input["outcome"],
            "operation_conflict",
            "原 Slack 投递已结算。",
        )?;
        original["outcome"] = input["outcome"].clone();
        store.install(&saved, &serde_json::to_vec(&original)?, false)?;
        return Ok(json!({"id":id,"outcome":original["outcome"]}));
    }
    let original = {
        let _lock = store.read_lock()?;
        read_local(&store, &saved, id, &identity)?
    };
    if action == "get" {
        return original.ok_or_else(|| Error::new("not_found", "找不到原 Slack 本机回执。"));
    }
    if action == "claim"
        && original
            .as_ref()
            .is_some_and(|receipt| receipt["received_at"].as_u64().is_some())
    {
        return Ok(original.unwrap());
    }
    if matches!(action, "authorize" | "reply" | "reply-status") {
        let original =
            original.ok_or_else(|| Error::new("not_found", "找不到原 Slack 本机回执。"))?;
        ensure(
            original["received_at"].as_u64().is_some(),
            "forbidden",
            "原 Slack 投递尚未确认收到。",
        )?;
        let path = format!("/slack-deliveries/{id}/{action}");
        let result = if action == "reply" {
            let text = input["text"].as_str().unwrap();
            let target = json!([id, digest(text.as_bytes())]);
            let proof = host_proof(&store, &identity, action, &target, false)?;
            service.bot_access_api(
                &identity,
                "POST",
                &path,
                Some(&json!({"proof":proof,"text":text})),
            )?
        } else {
            call(action, &input["delivery_id"], &path)?
        };
        ensure(
            result["id"] == id,
            "hetu.integrity_failure",
            "Slack 回执缺少原投递身份。",
        )?;
        if action == "authorize" {
            let _lock = store.read_lock()?;
            ensure(
                result["authorized"] == true
                    && read_local(&store, &saved, id, &identity)?.is_some(),
                "forbidden",
                "原 Slack 授予当前不可用。",
            )?;
            return Ok(json!({"id":id,"authorized":true}));
        }
        ensure(
            match result["state"].as_str() {
                Some("posted") => slack_time(&result["message_ts"]),
                Some("unknown" | "refused") => result["message_ts"].is_null(),
                Some("none") if action == "reply-status" => result["message_ts"].is_null(),
                _ => false,
            },
            "hetu.integrity_failure",
            "Slack 未返回可核对的回复回执。",
        )?;
        return Ok(json!({"id":id,"state":result["state"],"message_ts":result["message_ts"]}));
    }
    let received = if let Some(original) = original {
        // 已落盘的正文沿原领取回执确认，待投递正文过期后也可恢复已提交的确认。
        original["delivery"].clone()
    } else {
        let expected = list()?
            .into_iter()
            .find(|row| row["id"] == id)
            .ok_or_else(|| Error::new("not_found", "原 Slack 投递已失效或不可领取。"))?;
        let result = call(
            "claim",
            &input["delivery_id"],
            &format!("/slack-deliveries/{id}/claim"),
        )?;
        let delivery = &result["delivery"];
        delivery_shape(delivery)?;
        let message = admitted_message(delivery, id)?;
        settings.with_bot_policy(|_, _, enabled| {
        ensure(enabled && service.bot_access_identity()? == identity, "forbidden", "原 Slack 执行宿主已变化。")?;
        let _lock = bots::dispatch_lock(&store)?;
        let work_ref = matching_grant(&store, &identity, delivery)?
            .ok_or_else(|| Error::new("forbidden", "原 Slack 成员授予当前不可用。"))?;
        ensure(expected["bot_id"] == delivery["bot_id"] && expected["work_ref"] == work_ref,
            "forbidden", "原 Slack 作品范围已变化。")?;
        let mut reference = json!({"id":id,"bot_id":delivery["bot_id"],"grant_id":delivery["grant_id"],
            "connector_id":delivery["connector_id"],"workspace_id":delivery["workspace_id"],"app_id":delivery["app_id"],
            "bot_user_id":delivery["bot_user_id"],"requester_id":delivery["requester_id"],"decided_at":delivery["decided_at"],
            "expires_at":delivery["expires_at"]});
        if delivery["connection_key"] != delivery["connector_id"] && !delivery["connection_key"].is_null() {
            reference["connection_key"] = delivery["connection_key"].clone();
        }
        let receipt = json!({"reference":reference,"work_ref":work_ref,"connection":identity,"message":message});
        if store.exists(&saved)? {
            let old: Value = store.json(&saved)?;
            ensure(old["delivery"] == receipt, "operation_conflict", "原 Slack 投递已由不同范围领取。")?;
        } else {
            store.directory("slack-deliveries")?;
            store.install(&saved, &serde_json::to_vec(&json!({"delivery":receipt,"received_at":null}))?, true)?;
        }
        Ok(receipt)
        })?
    };
    let ack = call(
        "received",
        &input["delivery_id"],
        &format!("/slack-deliveries/{id}/received"),
    )?;
    ensure(
        ack["id"] == id && ack["received_at"].as_u64().is_some(),
        "hetu.integrity_failure",
        "Slack 原收到回执无效。",
    )?;
    let confirmed = json!({"delivery":received,"received_at":ack["received_at"]});
    settings.with_bot_policy(|_, _, enabled| {
        ensure(
            enabled && service.bot_access_identity()? == identity,
            "forbidden",
            "原 Slack 执行宿主已变化。",
        )?;
        let _lock = bots::dispatch_lock(&store)?;
        let old = read_local(&store, &saved, id, &identity)?
            .ok_or_else(|| Error::new("hetu.integrity_failure", "原 Slack 本机回执已丢失。"))?;
        ensure(
            old["delivery"] == confirmed["delivery"]
                && (old["received_at"].is_null() || old == confirmed),
            "operation_conflict",
            "原 Slack 确认回执已变化。",
        )?;
        if old["received_at"].is_null() {
            store.install(&saved, &serde_json::to_vec(&confirmed)?, false)?;
        }
        Ok(confirmed)
    })
}
