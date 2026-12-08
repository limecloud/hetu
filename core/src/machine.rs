//! 机器入口的有界投影；不持有作品、权限或第二份业务状态。
use crate::{
    Error, Result,
    domain::{digest, ensure},
};
use serde_json::{Value, json};

pub fn describe_action(action: &mut Value) {
    let alternatives = match action["authorization"].as_str() {
        Some("exact_task") => json!([["task_ref"]]),
        Some("new_managed_scope") => json!([["management_ref"]]),
        Some("task_or_new_managed_scope") => json!([["task_ref"], ["management_ref"]]),
        _ => json!([]),
    };
    action["prerequisites"] = json!({"reference_alternatives":alternatives,
        "effect":action["effect"],"author_only":action["author_only"],
        "model_content_and_cost_approval":action["name"]=="hetu.model_tasks.submit"});
    action["readiness"] = json!({"status":"not_checked","authority":"core_checks_each_request"});
    if action["name"]
        .as_str()
        .is_some_and(|name| name.starts_with("hetu.work_changes.") || name == "hetu.documents.find_passages")
    {
        action["method_resource"] = crate::methods::work_change_method_reference();
    }
}

fn catalog_identity(catalog: &Value) -> Result<String> {
    let metadata = catalog
        .as_array()
        .ok_or_else(|| Error::new("hetu.integrity_failure", "能力目录无效。"))?
        .iter()
        .map(|action| {
            let mut action = action.clone();
            action.as_object_mut().unwrap().remove("input_schema");
            action.as_object_mut().unwrap().remove("input_schema_ref");
            action
        })
        .collect::<Vec<_>>();
    Ok(digest(serde_json::to_vec(
        &json!({"contract_sha256":include_str!(concat!(env!("OUT_DIR"),"/action-contract-sha256.txt")),"actions":metadata}),
    )?))
}

pub fn catalog_page(catalog: &Value, input: &Value) -> Result<Value> {
    let sha = catalog_identity(catalog)?;
    ensure(
        input
            .get("expected_catalog_sha256")
            .is_none_or(|v| v == &sha),
        "hetu.stale_evidence",
        "能力目录已变化，请重新发现。",
    )?;
    let all = catalog
        .as_array()
        .ok_or_else(|| Error::new("hetu.integrity_failure", "能力目录无效。"))?;
    let groups = all
        .iter()
        .filter_map(|a| a["name"].as_str()?.split('.').nth(1))
        .collect::<std::collections::BTreeSet<_>>();
    let selected = all
        .iter()
        .filter(|a| {
            input.get("action").is_none_or(|v| v == &a["name"])
                && input["group"]
                    .as_str()
                    .is_none_or(|g| a["name"].as_str().and_then(|s| s.split('.').nth(1)) == Some(g))
                && input["query"].as_str().is_none_or(|query| {
                    let haystack = format!(
                        "{} {}",
                        a["name"].as_str().unwrap_or(""),
                        a["purpose"].as_str().unwrap_or("")
                    )
                    .to_lowercase();
                    query
                        .split_whitespace()
                        .all(|word| haystack.contains(&word.to_lowercase()))
                })
        })
        .collect::<Vec<_>>();
    let selection_sha = digest(serde_json::to_vec(&json!({"catalog_sha256":sha,
        "query":input["query"],"action":input["action"],"group":input["group"]}))?);
    ensure(
        input
            .get("expected_selection_sha256")
            .is_none_or(|value| value == &selection_sha),
        "hetu.stale_evidence",
        "目录筛选已变化，请重新查询。",
    )?;
    let start = input["offset"].as_u64().unwrap_or(0) as usize;
    ensure(
        start <= selected.len(),
        "invalid_input",
        "目录分页超出筛选范围。",
    )?;
    let end = start
        .saturating_add(input["limit"].as_u64().unwrap_or(25) as usize)
        .min(selected.len());
    let actions = selected[start..end]
        .iter()
        .map(|a| {
            let mut a = (*a).clone();
            if input["include_schema"] != true {
                a.as_object_mut().unwrap().remove("input_schema");
            }
            a
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"discovery_revision":"3","catalog_sha256":sha,"selection_sha256":selection_sha,
        "query":input["query"],"groups":groups,
        "total":selected.len(),"actions":actions,"next_offset":(end<selected.len()).then_some(end),
        "schema_lookup":{"action":"hetu.collaboration.inspect","input":{"include_schema":true,"limit":1}},
        "authorization":"listed_actions_do_not_grant_access"}),
    )
}

pub fn runtime(catalog: &Value, input: &Value) -> Result<Value> {
    let package: Value =
        serde_json::from_str(include_str!("../../integrations/codex/hetu/plugin.json"))?;
    let sha = catalog_identity(catalog)?;
    let mut checks = Vec::new();
    for (field, actual) in [
        ("expected_runtime_version", json!(env!("CARGO_PKG_VERSION"))),
        ("expected_catalog_sha256", json!(sha)),
        ("observed_skill_version", package["version"].clone()),
    ] {
        checks.push(json!({"check":field,"state":input.get(field).map(|v|if v == &actual {"match"}else{"different"}).unwrap_or("unknown"),
            "actual":actual,"reported":input.get(field),"reported_is_verified":false}));
    }
    Ok(
        json!({"runtime_version":env!("CARGO_PKG_VERSION"),"platform":std::env::consts::OS,
        "architecture":std::env::consts::ARCH,"catalog_sha256":sha,"discovery_revision":"3",
        "bundled_skill":{"name":package["name"],"version":package["version"]},"checks":checks,
        "schema_materialization":crate::application::schema_materialization(),"baseline":crate::baseline::inspect()?,
        "installation":"unknown","session_skill_loading":"unknown","repairs_performed":false,
        "next_actions":["Compare this receipt with the tools and methods actually visible in the current Agent session.",
            "Use the selected suite's local_settings.inspect receipt for installation and registration; do not infer session loading."]}),
    )
}

pub fn text_page(content: &str, input: &Value) -> Result<Value> {
    let start = input["range"]["byte_start"].as_u64().unwrap_or(0) as usize;
    let requested_end = input["range"]["byte_end"]
        .as_u64()
        .unwrap_or(content.len() as u64) as usize;
    ensure(
        start <= requested_end
            && requested_end <= content.len()
            && content.is_char_boundary(start)
            && content.is_char_boundary(requested_end),
        "invalid_input",
        "读取范围必须在固定文本UTF-8边界内。",
    )?;
    let budget = input["max_bytes"].as_u64().unwrap_or(16 * 1024) as usize;
    let mut end = requested_end.min(start.saturating_add(budget));
    while !content.is_char_boundary(end) {
        end -= 1;
    }
    // JSON转义也计入片段预算，避免控制字符在MCP双重表示中膨胀。
    while end > start && serde_json::to_vec(&content[start..end])?.len() > budget.saturating_add(2)
    {
        end = start + (end - start) / 2;
        while !content.is_char_boundary(end) {
            end -= 1;
        }
    }
    Ok(
        json!({"content":&content[start..end],"sha256":digest(content),"size_bytes":content.len(),
        "range":{"byte_start":start,"byte_end":end},"complete":end==requested_end,
        "next_range":(end<requested_end).then(||json!({"byte_start":end,"byte_end":requested_end})),
        "coverage_kind":"returned_bytes_not_semantic_understanding"}),
    )
}

fn inventory(value: &Value) -> Value {
    let kind = match value {
        Value::Object(_) => "object",
        Value::Array(_) => "array",
        Value::String(_) => "string",
        _ => "scalar",
    };
    json!({"kind":kind,"size_bytes":value.to_string().len(),"items":value.as_array().map(Vec::len)})
}

pub fn read_projection(mut result: Value, view: &Value) -> Result<Value> {
    let sha = digest(serde_json::to_vec(&result)?);
    ensure(
        view.get("expected_result_sha256")
            .is_none_or(|expected| expected == &sha),
        "hetu.stale_evidence",
        "读取结果已变化，请重新读取摘要，不拼接不同快照。",
    )?;
    let mut page = value_page(&result["data"], view)?;
    page["retained"] = json!(false);
    page["source_result_sha256"] = json!(sha);
    page["snapshot_binding"] = json!("revalidate_each_read");
    result["data"] = json!({"view":page});
    Ok(result)
}

pub fn operation_view(record: &Value, input: &Value) -> Result<Value> {
    ensure(
        input
            .get("input_digest")
            .is_none_or(|v| v == &record["input_digest"]),
        "idempotency_conflict",
        "原操作输入摘要不匹配。",
    )?;
    let original = &record["result"];
    if input.get("result_path").is_none() && input["detail"] != "summary" {
        return Ok(json!({"original_result":original}));
    }
    let mut result = value_page(original, input)?;
    result["operation"] = original["operation"].clone();
    result["original_action"] = original["action"].clone();
    result["original_status"] = original["status"].clone();
    result["result_sha256"] = json!(digest(serde_json::to_vec(original)?));
    Ok(result)
}

/// 对调用方已核验的固定JSON值分页；不解析路径或扩大读取范围。
pub fn value_page(original: &Value, input: &Value) -> Result<Value> {
    let mut result =
        json!({"retained":true,"coverage_kind":"returned_bytes_not_semantic_understanding"});
    let path = input["result_path"].as_str().unwrap_or("");
    let value = original
        .pointer(path)
        .ok_or_else(|| Error::new("not_found", "原结果没有此JSON pointer。"))?;
    result["result_path"] = json!(path);
    result["summary"] = inventory(value);
    let budget = input["max_bytes"].as_u64().unwrap_or(16 * 1024) as usize;
    if let Some(text) = value.as_str() {
        result["page"] = text_page(
            text,
            &json!({"range":{"byte_start":input["offset"].as_u64().unwrap_or(0),"byte_end":text.len()},"max_bytes":budget}),
        )?;
        result["next_offset"] = result["page"]["next_range"]
            .get("byte_start")
            .cloned()
            .unwrap_or(Value::Null);
    } else if let Some(rows) = value.as_array() {
        let start = input["offset"].as_u64().unwrap_or(0) as usize;
        ensure(start <= rows.len(), "invalid_input", "原结果分页超出范围。")?;
        let mut end = start
            .saturating_add(input["limit"].as_u64().unwrap_or(20) as usize)
            .min(rows.len());
        while end > start && serde_json::to_vec(&rows[start..end])?.len() > budget {
            end -= 1;
        }
        if end == start && start < rows.len() {
            result["item"] = inventory(&rows[start]);
            result["next_path"] = json!(format!("{path}/{start}"));
        } else {
            result["items"] = json!(&rows[start..end]);
            result["next_offset"] = json!((end < rows.len()).then_some(end));
        }
    } else if let Some(fields) = value
        .as_object()
        .filter(|_| input["detail"] == "summary" || value.to_string().len() > budget)
    {
        result["fields"] = json!(fields.iter().map(|(name,v)|{
            let escaped=name.replace('~',"~0").replace('/',"~1");
            json!({"name":name,"value":inventory(v),"result_path":format!("{path}/{escaped}")})
        }).collect::<Vec<_>>());
    } else {
        result["value"] = value.clone();
    }
    Ok(result)
}

/// 只回显恢复所必需的固定引用，不回显正文、凭据或任意输入。
pub fn recovery(result: &mut Value, action: &str, input: &Value) {
    let Some(code) = result["error"]["code"].as_str() else {
        return;
    };
    if action == "hetu.sessions.request"
        && matches!(code, "result_unknown" | "hetu.outcome_unknown" | "workspace_busy" | "hetu.recovery_required")
        && let Some(query) = crate::external_execution::crew_recovery_input(input)
    {
        result["error"]["resolution"] = json!({
            "kind":"read","action":action,"input":query,"retry":"query_original"
        });
        return;
    }
    let mut args = json!({});
    for key in ["task_ref", "management_ref"] {
        if let Some(value) = input.get(key) {
            args[key] = value.clone();
        }
    }
    if matches!(code,"result_unknown"|"hetu.outcome_unknown"|"hetu.cleanup_failed"|"hetu.output_budget_exceeded") {
        if matches!(action,"hetu.plugins.invoke"|"hetu.plugin_access.invoke")
            && input["arguments"]["operation_key"].as_str().is_some_and(|key|!key.is_empty()&&key.len()<=128) {
            for key in ["work_ref","plugin_id","grant_id","package_sha256","capabilities_sha256"] {
                if let Some(value)=input.get(key) {args[key]=value.clone();}
            }
            args["action"]=json!("hetu.extensions.operations.get");
            args["arguments"]=json!({"operation_key":input["arguments"]["operation_key"]});
            let mut invocation = json!({"action":input["action"],"input":input["arguments"]});
            if input["prepare_work_change"] == true {
                invocation["prepare_work_change"] = json!(true);
            }
            if let Ok(raw)=serde_json_canonicalizer::to_vec(&invocation) {
                args["arguments"]["invocation_sha256"]=json!(digest(raw));
            }
            result["error"]["resolution"]=json!({"kind":"recover","action":action,"input":args,"retry":"query_original"});
            return;
        }
        if action=="hetu.plugins.apply" && input["operation_key"].is_string() {
            result["error"]["resolution"]=json!({"kind":"recover","action":"hetu.plugins.get_operation",
                "input":{"operation_key":input["operation_key"]},"retry":"query_original"});
            return;
        }
    }
    let target = match code {
        "hetu.stale_evidence"
            if matches!(
                action,
                "hetu.collaboration.inspect" | "hetu.agent_operations.catalog"
            ) =>
        {
            for key in ["action", "group"] {
                if let Some(value) = input.get(key) {
                    args[key] = value.clone();
                }
            }
            action
        }

        "hetu.budget_exceeded"
            if action == "hetu.task_context.read" && input["entity_id"].is_string() =>
        {
            for key in ["context_ref", "section", "entity_id"] {
                args[key] = input[key].clone();
            }
            args["result_path"] = json!("");
            args["max_bytes"] = json!(16384);
            action
        }
        "revision_conflict" if action.starts_with("hetu.working_copies.") => {
            "hetu.working_copies.list"
        }
        "revision_conflict" if action.starts_with("hetu.task_checkpoint.") => {
            "hetu.task_checkpoint.get"
        }
        "revision_conflict" if action.starts_with("hetu.task_feedback.") => {
            "hetu.task_feedback.list"
        }
        "revision_conflict"
            if action.starts_with("hetu.documents.") && input["document_id"].is_string() =>
        {
            args["document_id"] = input["document_id"].clone();
            "hetu.documents.get"
        }
        "revision_conflict"
            if action.starts_with("hetu.agent_operations.") && input["proposal_id"].is_string() =>
        {
            args["proposal_id"] = input["proposal_id"].clone();
            "hetu.agent_operations.get"
        }
        "revision_conflict" if action.starts_with("hetu.creative_tasks.") => {
            args["detail"] = json!("summary");
            "hetu.creative_tasks.get"
        }
        "result_unknown" | "hetu.outcome_unknown" | "hetu.cleanup_failed" | "hetu.output_budget_exceeded" | "workspace_busy" | "hetu.recovery_required" => {
            args["action"] = json!(action);
            args["key"] = input["operation_key"].clone();
            "hetu.operations.get"
        }
        "invalid_input" | "unsupported_version" | "hetu.capability_unavailable" => {
            args = json!({"action":action,"include_schema":true,"limit":1});
            "hetu.collaboration.inspect"
        }
        _ => return,
    };
    let recover = target == "hetu.operations.get";
    if recover && !input["operation_key"].is_string() {
        result["error"]["resolution"] = json!({"kind":"read","action":"hetu.collaboration.inspect","input":{"action":action,"include_schema":true,"limit":1},"retry":"after_read"});
        return;
    }

    result["error"]["resolution"] = json!({"kind":if recover{"recover"}else{"read"},"action":target,"input":args,
        "retry":if recover{"query_original"}else if matches!(code,"revision_conflict"|"hetu.stale_evidence"|"hetu.budget_exceeded"){"after_read"}else{"correct_input"}});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_crew_stop_recovers_the_original_assignment() {
        let input = json!({"method":"crew_stop","work_ref":{
            "kind":"novel","workspace_id":"workspace_10000000-0000-4000-8000-000000000001","object_id":"novel-original"},
            "session_id":"codex-10000000-0000-4000-8000-000000000001","thread_id":"origin","generation":4,
            "operation_key":"crew-stop-original","task":"private-body"});
        let action = "hetu.sessions.request";
        for code in ["hetu.outcome_unknown", "workspace_busy"] {
            let mut result = crate::failure_result(action,"collaboration",&Error::new(code,"interrupted"));
            recovery(&mut result,action,&input);
            let read = &result["error"]["resolution"];
            assert_eq!(read["action"],action);
            assert_eq!(read["input"]["method"],"crew_operation");
            assert_eq!(read["input"]["work_ref"],input["work_ref"]);
            assert_eq!(read["input"]["session_id"],input["session_id"]);
            assert_eq!(read["input"]["thread_id"],input["thread_id"]);
            assert_eq!(read["input"]["generation"],4);
            assert_eq!(read["input"]["operation_key"],"crew-stop-original");
            assert!(!result.to_string().contains("private-body"));
        }
    }

    #[test]
    fn interrupted_plugin_recovers_the_original_owner_operation_without_echoing_content() {
        let input=json!({"management_ref":{"grant_id":"a".repeat(64)},"work_ref":{"kind":"novel"},
            "plugin_id":"org.wordflowlab.novel-review","package_sha256":"b".repeat(64),"capabilities_sha256":"c".repeat(64),
            "action":"save_project","arguments":{"operation_key":"same-owner-key","content":"private-creative-content"}});
        for code in ["hetu.outcome_unknown","hetu.cleanup_failed","hetu.output_budget_exceeded"] {
            let mut result=crate::failure_result("hetu.plugins.invoke","collaboration",&Error::new(code,"interrupted"));
            recovery(&mut result,"hetu.plugins.invoke",&input);
            assert_eq!(result["status"],"unknown");
            let resolution=&result["error"]["resolution"];
            assert_eq!(resolution["action"],"hetu.plugins.invoke");
            assert_eq!(resolution["input"]["action"],"hetu.extensions.operations.get");
            assert_eq!(resolution["input"]["arguments"]["operation_key"],"same-owner-key");
            assert_eq!(resolution["input"]["arguments"]["invocation_sha256"],digest(serde_json_canonicalizer::to_vec(
                &json!({"action":input["action"],"input":input["arguments"]})).unwrap()));
            assert!(!result.to_string().contains("private-creative-content"));
        }
    }

    #[test]
    fn conflict_recovery_reads_the_exact_object_without_echoing_content() {
        for (action, input, expected) in [
            (
                "hetu.documents.save",
                json!({"document_id":"doc_11111111-1111-4111-8111-111111111111","content":"private-body"}),
                "hetu.documents.get",
            ),
            (
                "hetu.agent_operations.execute",
                json!({"proposal_id":"proposal_11111111-1111-4111-8111-111111111111"}),
                "hetu.agent_operations.get",
            ),
        ] {
            let mut result = crate::failure_result(
                action,
                "collaboration",
                &Error::new("revision_conflict", "changed"),
            );
            recovery(&mut result, action, &input);
            assert_eq!(result["error"]["resolution"]["action"], expected);
            assert_eq!(result["error"]["resolution"]["retry"], "after_read");
            assert!(!result.to_string().contains("private-body"));
        }
    }
}
