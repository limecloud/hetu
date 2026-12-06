use crate::{Error, Result, domain::{checked_id, ensure}, model_service::ModelService};
use serde_json::{Value, json};

#[path = "bot_share_receive.rs"]
mod receive;
pub(super) use receive::source_path;

pub(super) fn request(input: &Value) -> Result<Value> {
    let method = input["method"].as_str().unwrap_or("");
    if matches!(method, "receive_review" | "receive_create" | "receive_operation") {
        return receive::request(method, input);
    }
    let fields: &[&str] = match method {
        "list" => &["method", "after"],
        "status" => &["method", "bot_id"],
        "operation" => &["method", "bot_id", "account", "operation_key"],
        "change" => &["method", "bot_id", "account", "operation"],
        _ => return Err(Error::new("invalid_input", "分享操作无效。")),
    };
    ensure(input.as_object().is_some_and(|value| value.len() == fields.len() && fields.iter().all(|field| value.contains_key(*field))), "invalid_input", "分享操作缺少固定身份或参数。")?;
    let service = ModelService::open_default()?;
    let account = service.bot_access_identity()?;
    if method == "list" {
        let query = if input["after"].is_null() {
            String::new()
        } else {
            format!("?after={}", checked_id(input["after"].as_str().unwrap_or(""), "bot")?)
        };
        let reply = service.bot_access_api(&account, "GET", &format!("/bot-shares{query}"), None)?;
        return Ok(json!({"account":account,"shares":reply["shares"],"next_after":reply["next_after"]}));
    }
    let bot_id = input["bot_id"].as_str().unwrap_or("");
    checked_id(bot_id, "bot")?;
    if method == "change" && input["operation"]["action"] != "revoke" {
        let store = super::bots::open(&crate::collaboration::default_directory()?)?;
        let _lock = store.read_lock()?;
        super::bots::read_bot(&store, bot_id)?;
    }
    let endpoint = format!("/bots/{bot_id}/share");
    if method == "status" {
        let reply = service.bot_access_api(&account, "GET", &endpoint, None)?;
        return Ok(json!({"account":account,"share":reply["share"],"picks":reply["picks"]}));
    }
    ensure(account == input["account"], "forbidden", "请连接原河图账号核对这次分享操作。")?;
    if method == "change" {
        let operation = &input["operation"];
        ensure(serde_json::to_vec(operation)?.len() <= 512 * 1024, "hetu.budget_exceeded", "分享内容超过发布预算。")?;
        return service.bot_access_api(&account, "POST", &endpoint, Some(operation));
    }
    let key = input["operation_key"].as_str().unwrap_or("");
    ensure((16..=80).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "invalid_input", "请提供原分享操作键。")?;
    service.bot_access_api(&account, "GET", &format!("{endpoint}?operation={key}"), None)
}
