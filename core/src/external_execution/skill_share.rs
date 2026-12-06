use crate::{Error, Result, domain::ensure, model_service::ModelService};
use serde_json::{Value, json};

fn name(value: &str) -> bool {
    value.len() <= 64 && value.bytes().next().is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && value.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn receive(service: &ModelService, method: &str, input: &Value) -> Result<Value> {
    let url = input["link"].as_str().and_then(|value| url::Url::parse(value).ok())
        .filter(|url| url.path() == "/share/skill/" && url.scheme() == "https" && url.query().is_none()
            && url.username().is_empty() && url.password().is_none())
        .ok_or_else(|| Error::new("invalid_input", "请提供河图技能分享链接。"))?;
    let link = url.fragment().filter(|link| hash(link))
        .ok_or_else(|| Error::new("invalid_input", "技能分享链接无效。"))?;
    let mut endpoint = format!("/skill-shares/{link}");
    if method == "receive_part" {
        let version = input["version_id"].as_str().filter(|version| hash(version))
            .ok_or_else(|| Error::new("invalid_input", "技能分享版本无效。"))?;
        let index = input["part"].as_u64().filter(|value| *value < 320)
            .ok_or_else(|| Error::new("invalid_input", "技能分享分段无效。"))?;
        endpoint.push_str(&format!("/parts/{index}?version={version}"));
    }
    Ok(json!({"response":service.read_skill_share(&url, &endpoint)?}))
}

pub(crate) fn request(input: &Value) -> Result<Value> {
    let method = input["method"].as_str().unwrap_or("");
    let service = ModelService::open_default()?;
    if matches!(method, "receive_info" | "receive_part") {
        return receive(&service, method, input);
    }
    let identity = service.bot_access_identity()?;
    if method == "identity" {
        return Ok(identity);
    }
    ensure(input["account"] == identity, "forbidden", "请连接这次技能分享使用的河图账号。")?;
    let package = input["name"].as_str().unwrap_or("");
    let upload = input["upload_id"].as_str().unwrap_or("");
    let valid_upload = uuid::Uuid::parse_str(upload).is_ok_and(|value| value.get_version_num() == 4 && value.to_string() == upload);
    let (http, endpoint, body) = match method {
        "list" => {
            let after = input["after"].as_str().unwrap_or("");
            ensure(after.is_empty() || name(after), "invalid_input", "技能链接分页位置无效。")?;
            ("GET", format!("/skill-packages?after={after}"), None)
        }
        "package" if name(package) => ("GET", format!("/skill-packages/{package}"), None),
        "revoke" if name(package) => ("POST", format!("/skill-packages/{package}/revoke"), Some(&input["payload"])),
        "revoke_status" if name(package) && valid_upload => {
            let version = input["version_id"].as_str().filter(|value| hash(value))
                .ok_or_else(|| Error::new("invalid_input", "技能分享版本无效。"))?;
            ("GET", format!("/skill-packages/{package}/revoke?operation={upload}&version={version}"), None)
        }
        "begin" if valid_upload => ("PUT", format!("/skill-packages/uploads/{upload}"), Some(&input["payload"])),
        "status" if valid_upload => ("GET", format!("/skill-packages/uploads/{upload}"), None),
        "finalize" if valid_upload => ("POST", format!("/skill-packages/uploads/{upload}/finalize"), None),
        "part" if valid_upload => {
            let index = input["part"].as_u64().filter(|value| *value < 320)
                .ok_or_else(|| Error::new("invalid_input", "技能上传分段无效。"))?;
            ("PUT", format!("/skill-packages/uploads/{upload}/parts/{index}"), Some(&input["payload"]))
        }
        _ => return Err(Error::new("invalid_input", "技能分享操作无效。")),
    };
    ensure(body.is_none_or(|value| serde_json::to_vec(value).is_ok_and(|bytes| bytes.len() <= 180 * 1024)),
        "hetu.budget_exceeded", "技能分享请求超过容量。")?;
    let response = service.bot_access_api(&identity, http, &endpoint, body)?;
    Ok(json!({"response":response}))
}
