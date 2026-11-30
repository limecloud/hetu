//! 外部执行只拥有会话与本机操作；作品、权限和作者决定保持原Core权威。
mod bots;
mod bot_chats;
mod bot_resources;
mod bot_tools;
mod bot_skills;
mod bot_home;
mod bot_memory_runs;
mod bot_upkeep;
mod bot_settings;
pub mod computer;
mod computer_actions;
mod computer_operations;
mod computer_snapshots;
mod sessions;

use crate::{Error, Result, domain, infrastructure::store::Store};
use serde::Serialize;
use std::path::Path;

/// 聚合动作仍声明写入；只有确切能力发现可进入只读排队、摘要和投影。
pub fn is_capabilities_request(action: &str, input: &serde_json::Value) -> bool {
    matches!(
        action,
        "hetu.sessions.request" | "hetu.bots.request" | "hetu.computer.request"
    ) && input["method"] == "capabilities"
}

/// 可信作者管理已有Bot配置、读取已连接目录；不登记机器权限或派发会话。
pub fn bot_settings(input: serde_json::Value) -> Result<serde_json::Value> {
    bot_settings::request(&crate::collaboration::default_directory()?, input)
}

pub(crate) fn definition(name: &str) -> serde_json::Value {
    static SCHEMA: std::sync::OnceLock<serde_json::Value> = std::sync::OnceLock::new();
    SCHEMA.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../contracts/schemas/external-execution.schema.json"
        ))
        .expect("external execution schema")
    })["$defs"][name]
        .clone()
}

pub(crate) fn request_for(
    client: &str,
    directory: &Path,
    action: &str,
    input: serde_json::Value,
) -> serde_json::Value {
    if action == "hetu.computer.request" {
        return computer::request_for(client, Some(directory), input);
    }
    let recovery = serde_json::json!({"kind":"read","action":action,"input":{"method":"operation","operation_key":input["operation_key"]}});
    let result = if action == "hetu.sessions.request" {
        sessions::request(client, directory, input)
    } else {
        bots::request(client, directory, input)
    };
    response(action,recovery,result)
}

fn response(action:&str,recovery:serde_json::Value,result:Result<serde_json::Value>)->serde_json::Value{
    match result {
        Ok(data) if matches!(data["state"].as_str(), Some("unknown" | "dispatching")) => {
            let mut result = domain::failure(
                action,
                "collaboration",
                &Error::new(
                    "hetu.outcome_unknown",
                    "原外部操作结果待核对，请查询原operation_key，没有自动重发。",
                ),
            );
            result["error"]["resolution"] = recovery;
            result
        }
        Ok(data) if data["state"] == "rejected" => {
            let mut result = domain::failure(
                action,
                "collaboration",
                &Error::new(
                    "external_request_rejected",
                    data["error"]["message"]
                        .as_str()
                        .unwrap_or("原外部操作已拒绝，没有重新派发。"),
                ),
            );
            result["error"]["resolution"] = recovery;
            result
        }
        Ok(data) => domain::success(action, "collaboration", data),
        Err(error) => {
            let mut result = domain::failure(action, "collaboration", &error);
            if error.code == "hetu.outcome_unknown" {
                result["error"]["resolution"] = recovery;
            }
            result
        }
    }
}

pub(crate) fn record_digest(value: &impl Serialize) -> Result<String> {
    Ok(domain::digest(serde_json_canonicalizer::to_vec(value)?))
}

pub(crate) fn private_dir(path: &Path) -> Result<()> {
    domain::ensure(
        path.is_absolute(),
        "invalid_input",
        "外部执行目录必须为绝对路径。",
    )?;
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            domain::ensure(
                metadata.is_dir() && !metadata.file_type().is_symlink(),
                "hetu.unsafe_path",
                "外部执行目录必须是普通目录。",
            )?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(path)?;
            }
            #[cfg(not(unix))]
            std::fs::create_dir_all(path)?;
        }
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

pub(crate) fn read_checked(path: &Path, budget: u64) -> Result<Vec<u8>> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::new("invalid_input", "文件缺少父目录。"))?;
    let leaf = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| Error::new("invalid_input", "文件名无效。"))?;
    let bytes = Store::open(parent)?.read(leaf)?;
    domain::ensure(
        bytes.len() as u64 <= budget,
        "hetu.budget_exceeded",
        "外部执行记录超出读取预算。",
    )?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_external_capabilities_enter_read_projection() {
        for action in ["hetu.sessions.request", "hetu.bots.request", "hetu.computer.request"] {
            assert!(is_capabilities_request(action, &json!({"method":"capabilities"})));
            for method in ["create", "start", "launch", "session_send", "operation", "providers", ""] {
                assert!(!is_capabilities_request(action, &json!({"method":method})));
            }
            assert!(!is_capabilities_request(action, &json!({})));
        }
        for action in ["hetu.execution.invoke", "hetu.computer.request.extra", ""] {
            assert!(!is_capabilities_request(action, &json!({"method":"capabilities"})));
        }
    }

    #[test]
    fn rejected_and_unknown_external_receipts_follow_the_machine_error_envelope(){
        let schema:serde_json::Value=serde_json::from_str(include_str!("../../../contracts/schemas/result.schema.json")).unwrap();let validator=jsonschema::validator_for(&schema).unwrap();
        for state in ["succeeded","unknown","dispatching","rejected"]{
            let resolution=json!({"kind":"read","action":"hetu.bots.request","input":{"method":"operation","operation_key":"fixed-original"}});
            let result=response("hetu.bots.request",resolution.clone(),Ok(json!({"state":state,"error":{"message":"固定拒绝"}})));
            assert!(validator.is_valid(&result),"{state}: {result}");
            if state!="succeeded"{assert!(result.get("data").is_none());assert_eq!(result["error"]["resolution"],resolution);}
        }
    }
}
