//! 外部执行只拥有会话与本机操作；作品、权限和作者决定保持原Core权威。
mod bots;
mod bot_chats;
mod bot_groups;
mod bot_resources;
mod bot_tools;
mod bot_skills;
mod bot_home;
mod bot_memory_runs;
mod bot_upkeep;
mod bot_look;
mod bot_settings;
mod bot_access;
mod bot_share;
pub(crate) mod skill_share;
mod bot_github;
mod bot_github_delivery;
mod bot_slack_delivery;
mod bot_linear_delivery;
mod bot_items;
pub mod computer;
mod computer_actions;
mod computer_operations;
mod computer_snapshots;
mod session_runtime;
mod sessions;

pub use session_runtime::stage_desktop_terminal_runtime;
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

pub(crate) fn bot_access(input: &serde_json::Value) -> Result<serde_json::Value> {
    bot_access::request(input)
}
pub(crate) fn bot_share(input: &serde_json::Value) -> Result<serde_json::Value> {
    bot_share::request(input)
}
pub(crate) fn bot_slack_delivery(input: &serde_json::Value) -> Result<serde_json::Value> {
    bot_slack_delivery::request(input)
}
pub(crate) fn bot_linear_delivery(input: &serde_json::Value) -> Result<serde_json::Value> {
    bot_linear_delivery::request(input)
}
pub(crate) fn bot_github_delivery(input: &serde_json::Value) -> Result<serde_json::Value> {
    bot_github_delivery::request(input)
}

pub(crate) fn bot_attention(input: serde_json::Value) -> Result<serde_json::Value> {
    let broker = sessions::SessionBroker::new(&crate::collaboration::default_directory()?, "generic")?;
    Ok(broker.bot_attention(input)?.unwrap_or(serde_json::Value::Null))
}

/// 可信作者的事项阅读与决定独立于配置设置；不接受机器自报作者身份。
pub fn bot_items(input:serde_json::Value)->Result<serde_json::Value>{
    bot_items::request("author-items",&crate::collaboration::default_directory()?,&input,true)
}

/// Private stdio endpoint for the desktop and the attachment host.
pub fn item_attachment_host(method: &str, input: &serde_json::Value) -> Result<serde_json::Value> {
    bot_items::attachment_host(&crate::collaboration::default_directory()?, method, input)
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

/// 每个分支都要求确切method时，只编译可能匹配的分支；保留根约束与oneOf排他语义。
pub(crate) fn validation_schema(schema:&serde_json::Value,input:&serde_json::Value)->Option<serde_json::Value>{
    let method=input["method"].as_str()?;
    let variants=schema["oneOf"].as_array()?;
    if variants.is_empty()||!variants.iter().all(|variant|variant["properties"]["method"]["const"].is_string()
        &&variant["required"].as_array().is_some_and(|fields|fields.iter().any(|field|field=="method"))){return None;}
    let matching=variants.iter().filter(|variant|variant["properties"]["method"]["const"]==method).cloned().collect::<Vec<_>>();
    if matching.is_empty(){return None;}
    let mut selected=schema.clone();selected["oneOf"]=serde_json::Value::Array(matching);Some(selected)
}

pub(crate) fn crew_recovery_input(input: &serde_json::Value) -> Option<serde_json::Value> {
    let method = match input["method"].as_str()? {
        "crew_dispatch" | "crew_launch" | "crew_operation" | "crew_stop" => "crew_operation",
        "crew_release" | "crew_keep_open" | "crew_resource_status" => "crew_resource_status",
        "crew_acknowledge" => "crew_messages",
        "crew_reopen" | "crew_reopen_status" => "crew_reopen_status",
        "crew_note_send" | "crew_note_status" => "crew_note_status",
        _ => return None,
    };
    let mut query = serde_json::json!({
        "method": method, "work_ref": input["work_ref"], "session_id": input["session_id"],
        "thread_id": input["thread_id"], "generation": input["generation"]
    });
    query[if method == "crew_messages" { "message_id" } else { "operation_key" }] =
        input["operation_key"].clone();
    if method == "crew_reopen_status" {
        if let Some(key) = input.get("resume_key") {
            query["resume_key"] = key.clone();
        }
    }
    if method == "crew_note_status" {
        query["dispatch_key"] = input["dispatch_key"].clone();
    }
    let sessions = definition("sessions");
    let schema = validation_schema(&sessions, &query).unwrap_or(sessions);
    jsonschema::validator_for(&schema).ok()?.is_valid(&query).then_some(query)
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
    let recovery_input = (action == "hetu.sessions.request")
        .then(|| crew_recovery_input(&input)).flatten()
        .unwrap_or_else(|| serde_json::json!({"method":"operation","operation_key":input["operation_key"]}));
    let recovery = serde_json::json!({"kind":"read","action":action,"input":recovery_input});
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
            let code = if data["error"]["code"] == "hetu.workspace_busy" {
                "hetu.workspace_busy"
            } else {
                "external_request_rejected"
            };
            let mut result = domain::failure(
                action,
                "collaboration",
                &Error::new(
                    code,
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
    fn crew_interrupt_recovers_only_by_original_note_and_dispatch() {
        let schema = definition("sessions");
        let validator = jsonschema::validator_for(&schema).unwrap();
        let mut input = json!({
            "method":"crew_note_send", "operation_key":"note-original", "dispatch_key":"dispatch-original",
            "work_ref":{"workspace_id":"workspace_12345678-1234-4234-8234-123456789012","kind":"novel","object_id":"novel"},
            "session_id":"terminal-1234567890123456", "thread_id":"original", "generation":3, "text":"核对第一章"
        });
        assert!(validator.is_valid(&input));
        let mut expected = input.clone();
        expected["method"] = json!("crew_note_status");
        expected.as_object_mut().unwrap().remove("text");
        for interrupt in [false, true] {
            input["interrupt"] = json!(interrupt);
            assert!(validator.is_valid(&input));
            assert_eq!(crew_recovery_input(&input).as_ref(), Some(&expected));
        }
        input["interrupt"] = json!("true");
        assert!(!validator.is_valid(&input));
        input.as_object_mut().unwrap().remove("interrupt");
        input["question"] = json!(true);
        assert!(validator.is_valid(&input));
        assert_eq!(crew_recovery_input(&input).as_ref(), Some(&expected));
        input["for_question"] = json!(format!("crew-note-{}", "a".repeat(64)));
        assert!(!validator.is_valid(&input));
        input.as_object_mut().unwrap().remove("question");
        assert!(validator.is_valid(&input));
        assert_eq!(crew_recovery_input(&input).as_ref(), Some(&expected));
        input["for_question"] = json!("");
        assert!(!validator.is_valid(&input));
        expected["interrupt"] = json!(true);
        assert!(!validator.is_valid(&expected));
    }

    #[test]
    fn method_selection_preserves_required_fields_unknown_fields_and_one_of_exclusivity(){
        let cases=[json!({"method":"list"}),json!({"method":"list","limit":1}),json!({"method":"list","limit":0}),
            json!({"method":"get","bot_id":"bot-fixed"}),json!({"method":"get"}),json!({"method":"get","bot_id":3}),
            json!({"method":"capabilities"}),json!({"method":"capabilities","operation_key":"unexpected"}),
            json!({"method":"list","decision":"dismiss"}),json!({"method":"unknown"}),json!({"method":null}),json!({})];
        for name in ["bots","sessions","bot_settings"]{
            let schema=definition(name);let complete=jsonschema::validator_for(&schema).unwrap();
            for input in &cases{
                let selected=validation_schema(&schema,input);
                let validator=jsonschema::validator_for(selected.as_ref().unwrap_or(&schema)).unwrap();
                assert_eq!(validator.is_valid(input),complete.is_valid(input),"{name}: {input}");
            }
        }
        let variant=json!({"type":"object","properties":{"method":{"const":"read"}},"required":["method"]});
        let schema=json!({"type":"object","oneOf":[variant.clone(),variant]});
        let input=json!({"method":"read"});let selected=validation_schema(&schema,&input).unwrap();
        assert!(!jsonschema::validator_for(&selected).unwrap().is_valid(&input));
        assert!(validation_schema(&json!({"oneOf":[{"type":"object"}]}),&input).is_none());
    }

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
