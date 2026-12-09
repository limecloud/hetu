//! 以最终工具结果预算保护传输；业务状态与完整持久回执保持原义。
use super::*;
use sha2::{Digest, Sha256};

fn size(value: &Value) -> usize {
    serde_json::to_vec(&tool_result(value.clone()))
        .map_or(usize::MAX, |v| v.len().saturating_add(256))
}
pub(crate) fn tool_result(result: Value) -> CallToolResult {
    let action = result["action"]
        .as_str()
        .unwrap_or("hetu.request.invalid")
        .to_owned();
    let mut provenance = hetu_core::application::result_provenance(&action);
    provenance["action"] = json!(action);
    if result.get("error").is_some() {
        provenance["data_roles"] = json!(["core_error"]);
    }
    let mut response = if result.get("error").is_some() {
        CallToolResult::structured_error(result)
    } else {
        CallToolResult::structured(result)
    };
    response.meta = Some(
        serde_json::from_value(json!({"provenance":provenance}))
            .expect("fixed provenance metadata"),
    );
    response
}
pub(crate) fn plugin_read(result: &Value) -> bool {
    result["action"] == "hetu.plugins.invoke" && result["data"]["invocation"]["effect"] == "read"
}
pub(crate) fn summary_read(mut result: Value, action: &str, input: &Value) -> Value {
    if result.get("error").is_some()
        || size(&result) <= MAX_RESULT_BYTES
        || matches!(
            action,
            "hetu.capabilities.get" | "hetu.working_copies.get" | "hetu.operations.get"
        )
    {
        return result;
    }
    if let Ok(projected) = hetu_core::machine::read_projection(result.clone(), &json!({})) {
        let sha = projected["data"]["view"]["source_result_sha256"].clone();
        let mut fields = serde_json::Map::new();
        for (key, value) in result["data"].as_object().into_iter().flatten() {
            let limit = if (action == "hetu.local_settings.get" && key == "preferences")
                || (action == "hetu.work_changes.state" && key == "trial")
                || (action == "hetu.handoffs.get" && key == "fixed_refs")
            {
                8192
            } else {
                1024
            };
            if serde_json::to_vec(value).is_ok_and(|raw| raw.len() <= limit) {
                fields.insert(key.clone(), value.clone());
            }
        }
        if action == "hetu.collaboration.inspect"
            && let Some(requested) = input["action"].as_str()
            && let Some(actions) = result["data"]["actions"].as_array()
            && let [descriptor] = actions.as_slice()
            && descriptor["name"] == requested
            && descriptor["input_schema"].is_object()
        {
            let mut summary = json!({
                "name": requested,
                "contract_revision": descriptor["contract_revision"],
                "input_schema_result_path": "/actions/0/input_schema",
            });
            if let Some(method) = descriptor.get("method_resource") {
                summary["method_resource"] = method.clone();
            }
            fields.insert("action_summary".into(), summary);
        }
        if action == "hetu.plugins.capabilities"
            && !fields.contains_key("actions")
            && let Some(actions) = result["data"]["actions"].as_array()
        {
            let index = Value::Object(actions
                .iter()
                .enumerate()
                .filter_map(|(position, descriptor)| {
                    descriptor["id"].as_str().map(|id| (id.to_owned(), json!(position)))
                })
                .collect());
            if index.as_object().is_some_and(|entries| entries.len() == actions.len() && !entries.is_empty())
                && serde_json::to_vec(&index).is_ok_and(|raw| raw.len() <= 8192)
            {
                fields.insert("action_index".into(), index);
            }
        }
        let work_preview = matches!(
            action,
            "hetu.work_changes.preview" | "hetu.work_changes.transform"
        );
        if work_preview && let Some(digest) = result["data"]["preview"]["preview_sha256"].as_str() {
            fields.entry("preview").or_insert_with(|| {
                let mut preview = json!({"preview_sha256": digest});
                if let Some(draft_only) = result["data"]["preview"].get("draft_only") {
                    preview["draft_only"] = draft_only.clone();
                }
                preview
            });
        }
        let skill_sha = result["data"]["result"]["data"]["content_sha256"].as_str().filter(|_| {
            action == "hetu.plugins.invoke"
                && input["action"] == "skills.read"
                && plugin_read(&result)
                && result["data"]["invocation"]["action"] == "skills.read"
                && result["data"]["result"]["status"] == "succeeded"
                && result["data"]["result"]["data"]["content"].is_string()
        });
        let view = if skill_sha.is_some() {
            json!({"result_path":"/result/data/content","expected_result_sha256":sha,"max_bytes":8192})
        } else {
            json!({"result_path":"","expected_result_sha256":sha})
        };
        let read = if work_preview
            || input.get("related_management_refs").is_some()
            || input.get("method_management_ref").is_some()
        {
            let original = json!({"action":action,"input":input});
            let canonical = serde_json_canonicalizer::to_vec(&original)
                .expect("validated collaboration request");
            json!({"action":"hetu.collaboration.invoke",
                "base_input":{"source":"original_request","sha256":format!("{:x}",Sha256::digest(canonical))},
                "input_patch":{"view":view}})
        } else if action == "hetu.plugins.invoke" {
            let mut read = input.clone();
            read["view"] = view.clone();
            json!({"action":action,"input":read})
        } else {
            json!({"action":"hetu.collaboration.invoke","input":{"action":action,"input":input,"view":view}})
        };
        let mut response = json!({"detail":"summary","complete":false,"retained":false,
            "source_result_sha256":sha,"read":read});
        if let Some(content_sha) = skill_sha {
            response["content_sha256"] = json!(content_sha);
        }
        fields.insert("response".into(), response);
        fields.insert(
            "result_fields".into(),
            projected["data"]["view"]["fields"].clone(),
        );
        result["data"] = Value::Object(fields);
        // 大输入已经在调用方手中；不要让恢复说明复制输入后再次超预算。
        if action == "hetu.plugins.invoke"
            && size(&result) > MAX_RESULT_BYTES
            && let Ok(canonical) = serde_json_canonicalizer::to_vec(input)
        {
            result["data"]["response"]["read"] = json!({
                "action":action,
                "base_input":{"source":"original_request","sha256":format!("{:x}",Sha256::digest(canonical))},
                "input_patch":{"view":view}
            });
        }
    }
    result
}
pub(crate) fn read_input(action: &str, input: &mut Value) {
    if !input.is_object() {
        return;
    }
    if action == "hetu.collaboration.invoke" {
        let actual = input["action"].as_str().unwrap_or("").to_owned();
        if actual != "hetu.collaboration.invoke" {
            read_input(&actual, &mut input["input"]);
        }
        return;
    }
    let cap = if action == "hetu.task_context.read" && !input["entity_id"].is_string() {
        8192
    } else {
        16384
    };
    if matches!(
        action,
        "hetu.task_context.read"
            | "hetu.working_copies.get"
            | "hetu.creative_tasks.read_candidate"
            | "hetu.creative_tasks.get"
            | "hetu.operations.get"
    ) && (input.get("max_bytes").is_some() || action == "hetu.task_context.read")
        && let Some(max) = input["max_bytes"]
            .as_u64()
            .or_else(|| input.get("max_bytes").is_none().then_some(cap))
        && max <= 65536
    {
        input["max_bytes"] = json!(max.min(cap));
    }
}
pub(crate) fn interrupted(action: &str, input: &Value, code: &'static str, message: &str) -> Value {
    let mut result = hetu_core::failure_result(
        action,
        "collaboration",
        &hetu_core::Error::new(code, message),
    );
    hetu_core::machine::recovery(&mut result, action, input);
    result
}
pub(crate) fn bounded(mut result: Value, action: &str, input: &Value, budget: usize) -> Value {
    if size(&result) <= budget {
        return result;
    }
    let actual = result["action"].as_str().unwrap_or(action).to_owned();
    if actual=="hetu.computer.request"&&result.get("error").is_none()&&result["data"]["snapshot_ref"].is_object()&&result["data"]["elements"].is_array(){
        let original=if action=="hetu.collaboration.invoke"{&input["input"]}else{input};
        let mut next=json!({"method":"query","session_id":result["data"]["session_id"],"snapshot_ref":result["data"]["snapshot_ref"],"offset":result["data"]["offset"].as_u64().unwrap_or(0),"limit":1});
        for key in ["query","root_index"]{if original.get(key).is_some(){next[key]=original[key].clone();}}
        let count=result["data"]["elements"].as_array().unwrap().len();
        result["data"]["elements"]=json!([]);
        if result["data"]["ocr"].is_object(){result["data"]["ocr"]=json!({"state":"omitted","reason":"transport_budget"});}
        result["data"]["response"]=json!({"complete":false,"reason":"transport_budget","omitted_elements":count,"read":{"action":"hetu.computer.request","input":next},"pixels_delivered_separately":true});
        if size(&result)<=budget{return result;}
    }
    if actual == "hetu.plugins.invoke"
        && result.get("error").is_none()
        && result["data"]["invocation"]["effect"] == "managed_write"
        && result["data"]["result"]["operation"]["recover_action"]
            == "hetu.extensions.operations.get"
        && let (Some(key), Some(sha)) = (
            result["data"]["invocation"]["operation_key"].as_str(),
            result["data"]["invocation"]["sha256"].as_str(),
        )
    {
        let original_data = result["data"].clone();
        let mut recovery = input.clone();
        recovery.as_object_mut().unwrap().remove("view");
        recovery.as_object_mut().unwrap().remove("prepare_work_change");
        recovery["action"] = json!("hetu.extensions.operations.get");
        recovery["arguments"] = json!({"operation_key":key,"invocation_sha256":sha});
        let original = result["data"]
            .as_object_mut()
            .unwrap()
            .remove("result")
            .unwrap();
        result["data"]["result_status"] = original["status"].clone();
        result["data"]["operation"] = original["operation"].clone();
        result["data"]["response"] = json!({"detail":"summary","complete":false,"retained":true,
            "reason":"transport_budget","limit_bytes":budget});
        result["data"]["recovery"] =
            json!({"action":"hetu.plugins.invoke","input":recovery,"retry":"query_original"});
        if size(&result) <= budget {
            return result;
        }
        result["data"] = original_data;
    }
    let mut recover_input = json!({});
    for key in ["task_ref", "management_ref"] {
        if let Some(value) = input.get(key) {
            recover_input[key] = value.clone();
        }
    }
    if result.get("error").is_none()
        && actual == "hetu.capabilities.get"
        && let Some(actions) = result["data"]["actions"].as_array_mut()
    {
        for action in actions {
            action.as_object_mut().unwrap().remove("input_schema");
        }
        result["data"]["schema_source"] = json!("tools/list or exact collaboration.inspect");
        result["data"]["response"] = json!({"detail":"summary","schemas_omitted":true});
        if size(&result) <= budget {
            return result;
        }
    }
    if result.get("error").is_none() && actual == "hetu.working_copies.get" {
        let bytes = result["data"]["revision"]["content"].as_str().map(str::len);
        if let Some(bytes) = bytes {
            result["data"]["revision"]
                .as_object_mut()
                .unwrap()
                .remove("content");
            let mut read = recover_input.clone();
            read["working_copy_ref"] = input["working_copy_ref"].clone();
            read["range"] = json!({"byte_start":0,"byte_end":bytes});
            read["max_bytes"] = json!(16 * 1024);
            result["data"]["content_read"] = json!({"action":actual,"input":read});
            result["data"]["response"] = json!({"detail":"summary","complete":false,"retained":true,"reason":"transport_budget"});
            if size(&result) <= budget {
                return result;
            }
        }
    }
    if result.get("error").is_none()
        && actual == "hetu.operations.get"
        && let Some(original) = result["data"].get("original_result")
    {
        let record =
            json!({"result":original,"input_digest":original["operation"]["input_digest"]});
        let mut summary = input.clone();
        summary["detail"] = json!("summary");
        if let Ok(data) = hetu_core::machine::operation_view(&record, &summary) {
            result["data"] = data;
            if size(&result) <= budget {
                return result;
            }
        }
    }
    let operation = result.get("operation").cloned();
    if let Some(operation) = operation {
        recover_input["operation_id"] = operation["id"].clone();
        recover_input["input_digest"] = operation["input_digest"].clone();
        recover_input["detail"] = json!("summary");
        result["data"] = json!({"response":{"detail":"summary","complete":false,"retained":true,
            "reason":"transport_budget","limit_bytes":budget},
            "recovery":{"action":"hetu.operations.get","input":recover_input,"retry":"query_original"}});
        if input.get("related_management_refs").is_some() {
            result["data"]["recovery"]["required_input_fields"] = json!(["related_management_refs"]);
        }
        // 业务错误的说明不变，只有成功或在途回执可投影为有界摘要。
        if result.get("error").is_none() && size(&result) <= budget {
            return result;
        }
    }
    let mut failure = hetu_core::failure_result(
        &actual,
        result["context"]["scope_id"]
            .as_str()
            .unwrap_or("collaboration"),
        &hetu_core::Error::new(
            "hetu.budget_exceeded",
            "结果超过当前连接预算；读取固定摘要或缩小范围，勿重做写入。",
        ),
    );
    if let Some(op) = result.get("operation") {
        failure["operation"] = op.clone();
    }
    for key in [
        "working_copy_ref",
        "candidate_ref",
        "action",
        "key",
        "input_digest",
    ] {
        if let Some(value) = input.get(key) {
            recover_input[key] = value.clone();
        }
    }
    let target = if matches!(
        actual.as_str(),
        "hetu.collaboration.inspect" | "hetu.agent_operations.catalog" | "hetu.capabilities.map"
    ) {
        for key in [
            "action",
            "group",
            "skill",
            "offset",
            "expected_catalog_sha256",
            "include_schema",
        ] {
            if let Some(value) = input.get(key) {
                recover_input[key] = value.clone();
            }
        }
        recover_input["limit"] = json!(1);
        actual.as_str()
    } else if actual == "hetu.task_feedback.list" {
        for key in ["candidate_ref", "feedback_ref", "after_cursor", "limit"] {
            if let Some(value) = input.get(key) {
                recover_input[key] = value.clone();
            }
        }
        recover_input["result_path"] = json!("");
        recover_input["max_bytes"] = json!(8192);
        actual.as_str()
    } else if actual == "hetu.interactions.get" {
        if let Some(submission) = input.get("submission_id") {
            recover_input["submission_id"] = submission.clone();
        }
        recover_input["detail"] = json!("review");
        actual.as_str()
    } else if matches!(
        actual.as_str(),
        "hetu.creative_tasks.get" | "hetu.working_copies.get" | "hetu.operations.get"
    ) {
        recover_input["detail"] = json!("summary");
        actual.as_str()
    } else {
        "hetu.collaboration.inspect"
    };
    if target == "hetu.collaboration.inspect" && actual != "hetu.collaboration.inspect" {
        recover_input = json!({"action":actual,"include_schema":true,"limit":1});
    }
    failure["error"]["resolution"] =
        json!({"kind":"read","action":target,"input":recover_input,"retry":"after_read"});
    failure
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_computer_tree_keeps_fixed_ref_and_freezes_the_next_read(){
        let reference=json!({"id":"fixed-snapshot","sha256":"a".repeat(64)});
        let input=json!({"method":"query","session_id":"computer-test","snapshot_ref":reference,"query":"原文","root_index":1,"offset":3,"limit":64});
        let raw=json!({"spec_version":"0.2.1","kind":"result","action":"hetu.computer.request","status":"succeeded","context":{"scope_id":"collaboration"},"data":{"session_id":"computer-test","snapshot_ref":reference,"offset":3,"elements":[{"index":4,"value":"外部观察".repeat(20000)}],"screenshot":{"format":"png","delivered_as":"mcp_image"}}});
        let limited=bounded(raw,"hetu.computer.request",&input,MAX_RESULT_BYTES);
        assert_eq!(limited["status"],"succeeded");assert_eq!(limited["data"]["snapshot_ref"],reference);assert_eq!(limited["data"]["elements"],json!([]));
        let next=&limited["data"]["response"]["read"]["input"];
        assert_eq!(next,&json!({"method":"query","session_id":"computer-test","snapshot_ref":reference,"query":"原文","root_index":1,"offset":3,"limit":1}));
        assert!(size(&limited)<=MAX_RESULT_BYTES);
    }
    #[test]
    fn feedback_budget_recovery_keeps_the_original_task_filter_and_cursor() {
        let task = json!({"scope_ref":{"kind":"workspace","id":"fixed-scope"},"task_id":"original-task","request_revision":1});
        let candidate = json!({"task_ref":task,"submission_id":"original-batch","candidate_id":"original-image"});
        let input = json!({"task_ref":task,"candidate_ref":candidate,"feedback_ref":{"feedback_id":"fixed-feedback","sha256":"f".repeat(64)},"after_cursor":"fixed-page:10","limit":10});
        let raw = json!({"status":"succeeded","action":"hetu.task_feedback.list","context":{"scope_id":"fixed-scope"},"data":{"feedback":[{"public_comment":"保留原句🌿".repeat(4000)}]}});
        let limited = bounded(raw, "hetu.task_feedback.list", &input, MAX_RESULT_BYTES);
        assert_eq!(limited["error"]["code"], "hetu.budget_exceeded");
        assert_eq!(
            limited["error"]["resolution"]["action"],
            "hetu.task_feedback.list"
        );
        let mut expected = input;
        expected["result_path"] = json!("");
        expected["max_bytes"] = json!(8192);
        assert_eq!(limited["error"]["resolution"]["input"], expected);
        assert!(size(&limited) <= MAX_RESULT_BYTES);
        assert!(!limited.to_string().contains("public_comment"));
    }
    #[test]
    fn task_view_budget_recovery_keeps_the_fixed_batch_and_review_projection() {
        let input = json!({"task_ref":{"task_id":"fixed-task"},"submission_id":"fixed-batch"});
        let raw = json!({"status":"succeeded","action":"hetu.interactions.get","data":{"submission":{"content":"参考稿".repeat(40000)}}});
        let result = bounded(raw, "hetu.interactions.get", &input, MAX_RESULT_BYTES);
        assert_eq!(
            result["error"]["resolution"]["action"],
            "hetu.interactions.get"
        );
        assert_eq!(
            result["error"]["resolution"]["input"],
            json!({"task_ref":input["task_ref"],"submission_id":"fixed-batch","detail":"review"})
        );
    }
    use sha2::{Digest, Sha256};
    #[test]
    fn plugin_capability_summary_routes_to_a_single_action_in_the_original_order() {
        let action = "hetu.plugins.capabilities";
        let actions = json!([
            {"id":"get_project","input_schema":{"description":"资料".repeat(20000)}},
            {"id":"put_edit","effect":"managed_write","input_schema":{"required":["edit"]}}
        ]);
        let result = json!({"status":"succeeded","action":action,"data":{"actions":actions}});
        let input = json!({"plugin_id":"org.test.video","package_sha256":"a".repeat(64)});
        let summary = summary_read(result.clone(), action, &input);
        assert!(size(&summary) <= MAX_RESULT_BYTES);
        let data = &summary["data"];
        assert!(data.get("actions").is_none());
        assert_eq!(data["action_index"], json!({"get_project":0,"put_edit":1}));
        let mut view = data["response"]["read"]["input"]["view"].clone();
        view["result_path"] = json!(format!("/actions/{}", data["action_index"]["put_edit"]));
        let selected = hetu_core::machine::read_projection(result, &view).unwrap();
        assert_eq!(selected["data"]["view"]["value"], actions[1]);
    }

    #[test]
    fn plugin_action_summary_keeps_candidate_request_with_large_schema() {
        let action = "hetu.plugins.capabilities";
        let binding = json!({"plugin_id":"org.test.video","package_sha256":"a".repeat(64),
            "work_ref":{"kind":"video","workspace_id":"workspace_test","object_id":"video_test"}});
        let mut input = binding.clone();
        input["action_id"] = json!("put_edit");
        let mut candidate_input = binding;
        candidate_input["capabilities_sha256"] = json!("b".repeat(64));
        candidate_input["action"] = json!("put_edit");
        candidate_input["prepare_work_change"] = json!(true);
        candidate_input["arguments"] = json!({});
        let request = json!({"action":"hetu.plugins.invoke","input":candidate_input});
        let schema = json!({"description":"剪辑".repeat(20000),"required":["edit"]});
        let result = json!({"status":"succeeded","action":action,"data":{
            "action":{"id":"put_edit","effect":"managed_write","input_schema":schema},"candidate_request":request}});
        let summary = summary_read(result.clone(), action, &input);
        assert!(size(&summary) <= MAX_RESULT_BYTES);
        assert_eq!(summary["data"]["candidate_request"], request);
        let mut view = summary["data"]["response"]["read"]["input"]["view"].clone();
        view["result_path"] = json!("/action/input_schema/required");
        let selected = hetu_core::machine::read_projection(result, &view).unwrap();
        assert_eq!(selected["data"]["view"]["items"], json!(["edit"]));
    }

    #[test]
    fn work_change_read_pagination_keeps_secondary_grants_in_the_callers_request() {
        for (action, grants) in [
            ("hetu.agent_operations.get", json!({
                "related_management_refs":[{"grant_id":"private-secondary-grant"}],
                "proposal_id":"fixed"
            })),
            ("hetu.work_changes.methods.preview", json!({
                "method_management_ref":{"grant_id":"private-secondary-grant"}
            })),
        ] {
            let mut input = grants;
            input["management_ref"] = json!({"grant_id":"primary"});
            let result = json!({"spec_version":"0.2.1","kind":"result","action":action,
                "status":"succeeded","context":{"scope_id":"test"},
                "data":{"preview":{"notes":"来源".repeat(30000)}}});
            let summary = summary_read(result, action, &input);
            assert_eq!(summary["status"], "succeeded");
            assert!(!summary.to_string().contains("private-secondary-grant"));
            let read = &summary["data"]["response"]["read"];
            assert_eq!(read["action"], "hetu.collaboration.invoke");
            let original = json!({"action":action,"input":input});
            assert_eq!(read["base_input"]["sha256"], format!("{:x}",
                Sha256::digest(serde_json_canonicalizer::to_vec(&original).unwrap())));
            assert!(read["input_patch"]["view"]["expected_result_sha256"].is_string());
        }
    }

    #[test]
    fn plugin_read_with_large_input_reuses_original_instead_of_echoing_it() {
        let input = json!({"management_ref":{"grant_id":"private"},"work_ref":{"kind":"novel"},
            "plugin_id":"org.test.large","package_sha256":"a".repeat(64),"capabilities_sha256":"b".repeat(64),
            "action":"preview","arguments":{"scope":"资料中🌿\n\"保持\"\\固定".repeat(20000)}});
        let original = json!({"spec_version":"0.2.1","kind":"result","action":"hetu.plugins.invoke",
            "contract_revision":"1","status":"succeeded","context":{"scope_id":"test"},
            "data":{"invocation":{"action":"preview","effect":"read"},"result":{"status":"succeeded","data":input["arguments"]}}});
        let summary = bounded(
            summary_read(original.clone(), "hetu.plugins.invoke", &input),
            "hetu.plugins.invoke",
            &input,
            MAX_RESULT_BYTES,
        );
        assert_eq!(summary["status"], "succeeded");
        let read = &summary["data"]["response"]["read"];
        assert!(read.get("input").is_none());
        assert_eq!(read["base_input"]["source"], "original_request");
        assert_eq!(
            read["base_input"]["sha256"],
            format!(
                "{:x}",
                Sha256::digest(serde_json_canonicalizer::to_vec(&input).unwrap())
            )
        );
        let mut restored = input.clone();
        restored
            .as_object_mut()
            .unwrap()
            .extend(read["input_patch"].as_object().unwrap().clone());
        assert_eq!(restored["arguments"], input["arguments"]);
        for key in [
            "management_ref",
            "work_ref",
            "package_sha256",
            "capabilities_sha256",
        ] {
            assert_eq!(restored[key], input[key]);
        }
        assert_eq!(
            restored["view"]["expected_result_sha256"],
            hetu_core::machine::read_projection(original, &json!({})).unwrap()["data"]["view"]["source_result_sha256"]
        );
        assert!(size(&summary) <= MAX_RESULT_BYTES);
    }
    #[test]
    fn plugin_read_summary_recovers_only_the_verified_read_action_with_fixed_sha() {
        let input = json!({"management_ref":{"grant_id":"private"},"work_ref":{"kind":"novel"},
            "plugin_id":"org.test.large","package_sha256":"a".repeat(64),"capabilities_sha256":"b".repeat(64),
            "action":"preview","arguments":{"scope":"fixed"}});
        let original = json!({"spec_version":"0.2.1","kind":"result","action":"hetu.plugins.invoke",
            "contract_revision":"1","status":"succeeded","context":{"scope_id":"test"},
            "data":{"invocation":{"action":"preview","effect":"read"},"result":{"status":"succeeded","data":{"content":"中🌿".repeat(20000)}}}});
        assert!(plugin_read(&original));
        let mut spoofed = original.clone();
        spoofed["data"]["invocation"]["effect"] = json!("managed_write");
        spoofed["data"]["result"]["invocation"] = json!({"effect":"read"});
        assert!(!plugin_read(&spoofed));
        let summary = summary_read(original.clone(), "hetu.plugins.invoke", &input);
        let read = &summary["data"]["response"]["read"];
        assert_eq!(read["action"], "hetu.plugins.invoke");
        assert_eq!(read["input"]["action"], "preview");
        assert_eq!(read["input"]["arguments"], input["arguments"]);
        assert_eq!(
            read["input"]["view"]["expected_result_sha256"],
            hetu_core::machine::read_projection(original, &json!({})).unwrap()["data"]["view"]["source_result_sha256"]
        );
        assert!(size(&summary) <= MAX_RESULT_BYTES);
    }

    #[test]
    fn plugin_skill_summary_points_to_the_fixed_text() {
        let input = json!({"action":"skills.read","arguments":{"skill_id":"planner","resource":"scripts/tool.py"}});
        let content = "中🌿".repeat(8000);
        let content_sha = format!("{:x}", Sha256::digest(content.as_bytes()));
        let original = json!({"spec_version":"0.2.1","kind":"result","action":"hetu.plugins.invoke",
            "contract_revision":"1","status":"succeeded","context":{"scope_id":"test"},
            "data":{"invocation":{"action":"skills.read","effect":"read"},
            "result":{"status":"succeeded","data":{"content":content,"content_sha256":content_sha}}}});
        let summary = summary_read(original.clone(), "hetu.plugins.invoke", &input);
        let response = &summary["data"]["response"];
        assert_eq!(response["content_sha256"], content_sha);
        let view = &response["read"]["input"]["view"];
        assert_eq!(view["result_path"], "/result/data/content");
        let page = hetu_core::machine::read_projection(original, view).unwrap();
        assert_eq!(page["data"]["view"]["page"]["sha256"], content_sha);
        assert!(size(&summary) <= MAX_RESULT_BYTES);
    }
    #[test]
    fn plugin_write_budget_recovers_original_extension_operation_without_replaying_write() {
        let input = json!({"management_ref":{"grant_id":"private"},"work_ref":{"kind":"novel"},
            "plugin_id":"org.test.large","package_sha256":"a".repeat(64),"capabilities_sha256":"b".repeat(64),
            "action":"save","arguments":{"operation_key":"original","content":"中🌿".repeat(20000)}});
        let original = json!({"spec_version":"0.2.1","kind":"result","action":"hetu.plugins.invoke",
            "contract_revision":"1","status":"succeeded","context":{"scope_id":"test"},
            "data":{"invocation":{"action":"save","effect":"managed_write","operation_key":"original","sha256":"c".repeat(64)},
                "result":{"status":"succeeded","operation":{"id":"original-op","recover_action":"hetu.extensions.operations.get"},
                    "data":{"content":"中🌿".repeat(20000)}}}});
        let summary = bounded(original, "hetu.plugins.invoke", &input, MAX_RESULT_BYTES);
        assert_eq!(summary["status"], "succeeded");
        assert_eq!(summary["data"]["result_status"], "succeeded");
        assert!(summary["data"].get("result").is_none());
        let recovery = &summary["data"]["recovery"];
        assert_eq!(recovery["retry"], "query_original");
        assert_eq!(
            recovery["input"]["action"],
            "hetu.extensions.operations.get"
        );
        assert_eq!(
            recovery["input"]["arguments"],
            json!({"operation_key":"original","invocation_sha256":"c".repeat(64)})
        );
        assert!(recovery["input"].get("view").is_none());
        assert_eq!(recovery["input"]["management_ref"], input["management_ref"]);
        assert!(size(&summary) <= MAX_RESULT_BYTES);
    }
    #[test]
    fn model_confirmation_summary_preserves_approval_and_fixed_plan_read() {
        let original = json!({"spec_version":"0.2.1","kind":"result","action":"hetu.model_tasks.get","contract_revision":"1","status":"succeeded","context":{"scope_id":"collaboration"},"data":{"approval":{"confirmation_channel":"mcp_elicitation"},"plan":{"payload":{"prompt":"字".repeat(40000)}},"submitted":false}});
        let summarized = summary_read(
            original.clone(),
            "hetu.model_tasks.get",
            &json!({"plan_id":"fixed-plan"}),
        );
        assert_eq!(summarized["data"]["approval"], original["data"]["approval"]);
        assert_eq!(summarized["data"]["submitted"], false);
        assert_eq!(
            summarized["data"]["response"]["read"]["input"]["input"]["plan_id"],
            "fixed-plan"
        );
        assert!(size(&summarized) <= MAX_RESULT_BYTES);
        assert_eq!(
            original["data"]["plan"]["payload"]["prompt"]
                .as_str()
                .unwrap()
                .len(),
            120000
        );
    }
    #[test]
    fn read_budget_preserves_invalid_inputs_for_schema_rejection_and_never_changes_writes() {
        let mut invalid = json!({"action":"hetu.task_context.read","input":"invalid"});
        let original = invalid.clone();
        read_input("hetu.collaboration.invoke", &mut invalid);
        assert_eq!(invalid, original);
        let mut write = json!({"max_bytes":65536,"content":"保持原输入"});
        let original = write.clone();
        read_input("hetu.working_copies.save", &mut write);
        assert_eq!(write, original);
        let mut read = json!({"max_bytes":65536});
        read_input("hetu.task_context.read", &mut read);
        assert_eq!(read["max_bytes"], 8192);
        let mut invalid = json!({"max_bytes":65537});
        read_input("hetu.task_context.read", &mut invalid);
        assert_eq!(invalid["max_bytes"], 65537);
    }
    #[test]
    fn cancellation_before_execution_keeps_cancelled_status() {
        let value = interrupted(
            "hetu.working_copies.save",
            &json!({}),
            "cancelled",
            "before start",
        );
        assert_eq!(value["status"], "cancelled");
        let schema: Value = serde_json::from_str(include_str!(
            "../../../contracts/schemas/result.schema.json"
        ))
        .unwrap();
        assert!(jsonschema::is_valid(&schema, &value));
    }
    #[test]
    fn persisted_oversize_keeps_receipt_and_exact_recovery_without_content() {
        let original = json!({"spec_version":"0.2.1","kind":"result","action":"hetu.working_copies.save","contract_revision":"1","status":"succeeded","context":{"scope_id":"collaboration"},"data":{"content":"字".repeat(10000)},"operation":{"id":"op_11111111-1111-4111-8111-111111111111","key":"once","input_digest":format!("sha256:{}","a".repeat(64)),"recover_action":"hetu.operations.get"}});
        let bounded = bounded(
            original.clone(),
            "hetu.working_copies.save",
            &json!({}),
            4096,
        );
        assert_eq!(bounded["operation"], original["operation"]);
        assert_eq!(bounded["status"], "succeeded");
        assert_eq!(
            bounded["data"]["recovery"]["input"]["operation_id"],
            original["operation"]["id"]
        );
        assert!(size(&bounded) <= 4096);
        let mut read = original;
        read.as_object_mut().unwrap().remove("operation");
        let rejected = bounded_read(read);
        assert!(rejected.get("error").is_some());
        assert!(rejected["data"].is_null());
    }
    fn bounded_read(value: Value) -> Value {
        bounded(value, "hetu.creative_tasks.get", &json!({}), 4096)
    }
}
