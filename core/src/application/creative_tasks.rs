use super::*;
use serde_json::Map;
use std::collections::{BTreeMap, BTreeSet};

mod assessment;
mod checkpoint;
mod context;
mod executions;
use context::entries;
mod feedback;
mod targets;
mod working;

pub(super) const TASK_ACTIONS: &[&str] = &[
    "hetu.capabilities.get",
    "hetu.operations.get",
    "hetu.task_checkpoint.get",
    "hetu.task_checkpoint.save",
    "hetu.task_executions.list",
    "hetu.task_executions.get",
    "hetu.creative_tasks.assess",
    "hetu.creative_tasks.read_candidate",
    "hetu.creative_tasks.get",
    "hetu.creative_tasks.submit_result",
    "hetu.interactions.get",
    "hetu.interactions.save_selection",
    "hetu.working_copies.create",
    "hetu.working_copies.get",
    "hetu.working_copies.list",
    "hetu.working_copies.save",
    "hetu.task_feedback.save",
    "hetu.task_feedback.list",
    "hetu.task_context.list",
    "hetu.task_context.read",
    "hetu.task_context.search",
    "hetu.resources.list",
    "hetu.resources.get",
    "hetu.resources.create",
    "hetu.resources.update",
    "hetu.models.list",
    "hetu.model_tasks.list",
    "hetu.model_tasks.prepare",
    "hetu.model_tasks.authorize_usage",
    "hetu.model_tasks.get",
    "hetu.model_tasks.submit",
    "hetu.model_tasks.collect",
];
const TEXT_LIMIT: usize = 1024 * 1024;
const IMAGE_LIMIT: u64 = 32 * 1024 * 1024;

pub(super) fn definition(name: &str) -> Value {
    static SCHEMA: OnceLock<Value> = OnceLock::new();
    let schema = SCHEMA.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../contracts/schemas/creative-task.schema.json"
        ))
        .expect("embedded creative task schema")
    });
    bundle_media_reference(works::bundle_reference(domain::schema::definition(schema, name)))
}

pub(super) fn bundle_media_reference(mut input: Value) -> Value {
    let video_resource = "https://hetu.limeai.run/schemas/video-review.schema.json";
    if input.to_string().contains(video_resource) {
        input["$defs"]["video_resource"] = json!({"$id":video_resource,
            "$defs":{"media_ref":video_review::definition("media_ref")}});
    }
    input
}
pub(super) fn record_schema(record: &Value, name: &str) -> Result<()> {
    static VALIDATORS: OnceLock<BTreeMap<&str, OnceLock<jsonschema::Validator>>> = OnceLock::new();
    let validators = VALIDATORS.get_or_init(|| {
        [
            "project_record",
            "request_record",
            "state_record",
            "submission_record",
            "decision_record",
            "working_record",
            "working_revision_record",
            "feedback_record",
            "context_manifest_record",
            "checkpoint_record",
            "execution_record",
        ]
        .into_iter()
        .map(|name| (name, OnceLock::new()))
        .collect()
    });
    // 任务连接只编译实际读取的记录合同，不为打开任务预热筹备与决定等无关合同。
    let validator = validators[name].get_or_init(|| {
        jsonschema::validator_for(&definition(name)).expect("embedded creative record schema")
    });
    ensure(
        validator.is_valid(record),
        "hetu.integrity_failure",
        "筹备或任务记录不符合持久化合同。",
    )
}
fn root(task_id: &str) -> Result<String> {
    Ok(format!(".hetu/tasks/{}", checked_id(task_id, "task")?))
}
fn candidate_references(submission: &Value, task_ref: &Value) -> Value {
    json!(submission["candidates"].as_array().into_iter().flatten().map(|candidate| {
        json!({"task_ref":task_ref,"submission_id":submission["submission_id"],"candidate_id":candidate["candidate_id"]})
    }).collect::<Vec<_>>())
}
pub(super) fn check_span<'a>(content: &'a str, range: &Value) -> Result<&'a str> {
    let start = usize::try_from(integer(range, "byte_start")?)
        .map_err(|_| Error::new("hetu.invalid_source_ref", "选区超出范围。"))?;
    let end = usize::try_from(integer(range, "byte_end")?)
        .map_err(|_| Error::new("hetu.invalid_source_ref", "选区超出范围。"))?;
    let selected = content.get(start..end).ok_or_else(|| {
        Error::new(
            "hetu.invalid_source_ref",
            "选区必须位于原文 UTF-8 字符边界内。",
        )
    })?;
    ensure(
        Some(selected) == range["quote"].as_str(),
        "hetu.invalid_source_ref",
        "选区引文与原文不一致。",
    )?;
    Ok(selected)
}
pub(super) fn nonoverlapping(ranges: &[Value]) -> Result<Vec<Value>> {
    let mut ordered = ranges.to_vec();
    ordered.sort_by_key(|r| {
        (
            r["byte_start"].as_u64().unwrap(),
            r["byte_end"].as_u64().unwrap(),
        )
    });
    for pair in ordered.windows(2) {
        ensure(
            pair[0]["byte_end"].as_u64() <= pair[1]["byte_start"].as_u64()
                && pair[0]["byte_start"] != pair[1]["byte_start"],
            "invalid_input",
            "选区或改动不能重叠，也不能在同一位置重复插入。",
        )?;
    }
    Ok(ordered)
}

impl Kernel {
    pub(crate) fn requested_task_for_grant(&self, reference: &Value) -> Result<Value> {
        self.check_work_access("hetu.creative_tasks.get", &json!({"task_ref":reference}))?;
        let (request, sha, _, _) = self.task_for_reference(reference)?;
        Ok(json!({"request":request,"request_sha256":sha}))
    }
    fn scope_ref(&self) -> Value {
        json!({"kind":self.scope_kind(),"id":self.scope()})
    }
    fn scope_snapshot(&self, input: &Value) -> Result<Value> {
        if self.is_creation_project() {
            let (project, sha) = self.creation_project(None)?;
            ensure(
                !self.store.exists(".hetu/creation/active-intent.json")?,
                "hetu.recovery_required",
                "请先恢复此筹备的创建作品操作。",
            )?;
            ensure(
                project["created_workspace_ref"].is_null(),
                "revision_conflict",
                "此筹备已创建作品，请在新作品中准备任务。",
            )?;
            let mut snapshot = json!({"expected":{"revision":project["revision"],"sha256":sha},"context":{"brief":project["brief"],"selected_fields":project["selected_fields"]}});
            if let Some(profile) = project.get("work_profile") {
                snapshot["context"]["work_profile"] = profile.clone();
            }
            Ok(snapshot)
        } else {
            if let Some(reference) = self.task_work_reference(input)? {
                let record = self.work_record(&reference, None)?;
                if let Some((bp, sha)) = self.work_blueprint_revision(&reference, None)? {
                    let fixed = json!({"kind":"blueprint","work_ref":reference,"blueprint_id":bp["blueprint_id"],"revision":bp["revision"],"sha256":sha});
                    let context = json!({"work_ref":reference,"work_type":reference["kind"],
                        "title":if reference["kind"]=="novel" {&record["metadata"]["title"]} else {&record["title"]},
                        "metadata":record["metadata"],"blueprint_ref":fixed,"blueprint_revision":bp["revision"],"blueprint_sha256":sha});
                    return Ok(
                        json!({"expected":{"revision":record["revision"],"sha256":digest(bytes(&json!({"work":record,"context":context}))?)},"context":context}),
                    );
                }
                ensure(
                    input["work_ref"].is_null(),
                    "hetu.canon_initialization_required",
                    "请先准备此作品的独立设定方案。",
                )?;
            }
            if self.config["work_type"] == "drama" {
                let (bp, sha) = self.blueprint_revision(None)?;
                let context = json!({"work_type":"drama","title":self.config["title"],"blueprint_revision":bp["revision"],"blueprint_sha256":sha});
                return Ok(
                    json!({"expected":{"revision":bp["revision"],"sha256":digest(bytes(&context)?)},"context":context}),
                );
            }
            let novel = self.get_novel()?;
            ensure(
                novel["initialized"] == true,
                "hetu.novel_initialization_required",
                "请先确认作品资料。",
            )?;
            let (bp, sha) = self.blueprint_revision(None)?;
            let context = json!({"metadata":novel["novel"]["metadata"],"blueprint_revision":bp["revision"],"blueprint_sha256":sha});
            Ok(
                json!({"expected":{"revision":novel["revision"],"sha256":digest(bytes(&json!({"novel_sha256":novel["sha256"],"context":context}))?)},"context":context}),
            )
        }
    }
    fn fixed_task_inputs(&self, input: &Value) -> Result<(Value, Value)> {
        ensure(
            input["scope_ref"] == self.scope_ref(),
            "forbidden",
            "任务范围不属于当前筹备或作品。",
        )?;
        ensure(
            !self.is_creation_project()
                || matches!(
                    input["task_kind"].as_str(),
                    Some("book_concept" | "book_profile" | "outline" | "cover")
                ),
            "forbidden",
            "建书筹备只支持构思、资料、大纲和封面任务。",
        )?;
        let snapshot = self.scope_snapshot(input)?;
        self.validate_task_target(input)?;
        let impact_owner = if input["task_kind"] == "drama_change_impact" {
            let owner = self.task_work_reference(input)?;
            ensure(
                owner.as_ref().is_some_and(|work| work["kind"] == "drama")
                    && input["target_ref"].is_object(),
                "missing_context",
                "比较改动影响需要选定当前剧本和已保存的分集。",
            )?;
            ensure(
                input["input_refs"].as_array().unwrap().iter().any(|reference| {
                    reference["kind"] == "document"
                        && reference["document_id"] == input["target_ref"]["document_id"]
                        && reference["revision_id"] == input["target_ref"]["revision_id"]
                }),
                "missing_context",
                "当前分集的固定修订须包含在比较依据中。",
            )?;
            owner
        } else {
            None
        };
        let mut sources = Vec::new();
        let mut seen = BTreeSet::new();
        for reference in input["input_refs"].as_array().unwrap() {
            ensure(
                !self.is_creation_project(),
                "forbidden",
                "建书筹备不能读取既有作品资料。",
            )?;
            ensure(
                seen.insert(reference.to_string()),
                "invalid_input",
                "输入引用不能重复。",
            )?;
            if reference["kind"] == "video_clip" {
                ensure(
                    impact_owner.is_some() && self.author,
                    "forbidden",
                    "请由作者把确切视频片段附加到本次剧本比较。",
                )?;
                let clip = self.impact_clip(reference)?;
                let (sha256, size_bytes) = context::clip_metadata_fingerprint(&clip)?;
                sources.push(json!({"reference":reference,"title":clip["title"],"source_format":"json","sha256":sha256,"size_bytes":size_bytes}));
            } else if reference["kind"] == "document" {
                let doc = self.document_content(
                    text(reference, "document_id")?,
                    Some(text(reference, "revision_id")?),
                )?;
                ensure(
                    doc["document"]["draft_source_id"].is_null(),
                    "forbidden",
                    "请明确选择作者文档作为任务原文。",
                )?;
                if let Some(owner) = &impact_owner {
                    ensure(
                        self.document_work_ref(&doc["document"])?.as_ref() == Some(owner),
                        "forbidden",
                        "比较依据须属于当前剧本。",
                    )?;
                    ensure(
                        doc["document"]["current_revision_id"] == reference["revision_id"],
                        "revision_conflict",
                        "比较所选分集已有新修订，请刷新分集目录后重新选择。",
                    )?;
                }
                ensure(
                    text(&doc, "content")?.len() <= TEXT_LIMIT,
                    "hetu.budget_exceeded",
                    "单篇上下文超过 1 MiB，请缩小范围。",
                )?;
                sources.push(json!({"reference":reference,"title":doc["document"]["title"],"source_format":doc["document"]["source_format"],"sha256":doc["revision"]["sha256"],"size_bytes":text(&doc,"content")?.len()}));
            } else if reference["kind"] == "outline" {
                ensure(
                    self.task_work_reference(input)?.as_ref() == Some(&reference["work_ref"]),
                    "forbidden",
                    "正式大纲来源须属于当前明确作品。",
                )?;
                let (item, sha) = self.fixed_outline_source(reference)?;
                let content = text(&item, "text")?;
                ensure(
                    content.len() <= TEXT_LIMIT,
                    "hetu.budget_exceeded",
                    "正式大纲条目超过任务上下文预算。",
                )?;
                sources.push(
                    json!({"reference":reference,"title":item["title"],"source_format":"markdown",
                    "sha256":sha,"size_bytes":content.len()}),
                );
            } else if reference["kind"] == "resource" {
                ensure(
                    self.task_work_reference(input)?.as_ref() == Some(&reference["work_ref"]),
                    "forbidden",
                    "任务资料来源须属于明确的当前作品。",
                )?;
                let (record, sha) = self.source_resource(reference)?;
                let content = text(&record, "body")?;
                ensure(
                    content.len() <= TEXT_LIMIT,
                    "hetu.budget_exceeded",
                    "单份资料上下文超过 1 MiB，请缩小范围。",
                )?;
                sources.push(json!({"reference":reference,"title":record["title"],"source_format":"markdown","sha256":sha,"size_bytes":content.len()}));
            } else if reference["kind"] == "plugin_object" {
                ensure(
                    self.task_work_reference(input)?.as_ref() == Some(&reference["work_ref"]),
                    "forbidden",
                    "专业来源须属于当前明确作品。",
                )?;
                let (record, sha) = self.fixed_professional_object(reference)?;
                let content = bytes(&record)?;
                ensure(
                    content.len() <= TEXT_LIMIT,
                    "hetu.budget_exceeded",
                    "专业来源超过任务上下文预算。",
                )?;
                sources.push(json!({"reference":reference,"title":record["title"],"source_format":"json","sha256":sha,"size_bytes":content.len()}));
            } else {
                if reference["work_ref"].is_object()
                    && (self.task_work_reference(input)?.is_some()
                        || reference["entity_ref"].is_string())
                {
                    ensure(
                        self.task_work_reference(input)?.as_ref() == Some(&reference["work_ref"]),
                        "forbidden",
                        "所选设定来源须属于当前明确作品。",
                    )?;
                }
                let (bp, sha) = self.source_blueprint(reference)?;
                ensure(
                    reference["sha256"].is_null() || reference["sha256"] == sha,
                    "hetu.stale_evidence",
                    "任务设定摘要不一致。",
                )?;
                if let Some(id) = reference["entity_ref"].as_str() {
                    let (_, entity) = blueprint::entity(&bp, id)?;
                    let title = entity
                        .get("name")
                        .or_else(|| entity.get("title"))
                        .or_else(|| entity.get("rationale"))
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .chars()
                        .take(200)
                        .collect::<String>();
                    ensure(
                        bytes(entity)?.len() <= TEXT_LIMIT,
                        "hetu.budget_exceeded",
                        "固定设定实体超过任务上下文预算。",
                    )?;
                    sources.push(json!({"reference":reference,"sha256":sha,"title":title,"source_format":"json","size_bytes":bytes(entity)?.len()}));
                } else {
                    sources.push(
                        json!({"reference":reference,"sha256":sha,"size_bytes":bytes(&bp)?.len()}),
                    );
                }
            }
        }
        if input["task_kind"] == "revision" {
            ensure(
                !self.is_creation_project() && input["edit_scope"].is_object(),
                "missing_context",
                "改稿须明确授权文档、基线和可改选区。",
            )?;
            let edit = &input["edit_scope"];
            let source = sources
                .iter()
                .find(|s| {
                    s["reference"]["kind"] == "document"
                        && s["reference"]["document_id"] == edit["document_id"]
                        && s["reference"]["revision_id"] == edit["revision_id"]
                })
                .ok_or_else(|| {
                    Error::new("missing_context", "可改文档必须包含在明确的任务输入中。")
                })?;
            let fixed_source = self.fixed_context_source(source)?;
            let content = text(&fixed_source, "content")?;
            ensure(
                content.len() <= TEXT_LIMIT,
                "hetu.budget_exceeded",
                "改稿原文超过 1 MiB。",
            )?;
            for range in edit["ranges"].as_array().unwrap() {
                check_span(content, range)?;
            }
            nonoverlapping(edit["ranges"].as_array().unwrap())?;
            let current = self.document(text(edit, "document_id")?)?;
            ensure(
                current["current_revision_id"] == edit["revision_id"],
                "revision_conflict",
                "正文已变化，请重新选区并准备任务。",
            )?;
        } else {
            ensure(
                input.get("edit_scope").is_none(),
                "invalid_input",
                "只有改稿任务可声明正文可改选区。",
            )?;
        }
        let mut fixed = json!({"scope_context":snapshot["context"],"sources":sources});
        if input["task_kind"] == "resource_organize" {
            ensure(
                !self.is_creation_project() && input["resource_scope"].is_object(),
                "missing_context",
                "资料任务需要明确读取与修改范围。",
            )?;
            fixed["resources"] = json!(self.validate_resource_scope(
                &input["resource_scope"],
                self.task_work_reference(input)?.as_ref()
            )?);
        } else {
            ensure(
                input.get("resource_scope").is_none(),
                "invalid_input",
                "只有资料整理任务可声明资料修改授权。",
            )?;
        }
        ensure(
            bytes(&fixed)?.len() <= 2 * TEXT_LIMIT,
            "hetu.budget_exceeded",
            "外发上下文超过 2 MiB，请缩小范围。",
        )?;
        Ok((snapshot["expected"].clone(), fixed))
    }
    pub(in crate::application) fn task_request(&self, task_id: &str) -> Result<(Value, String)> {
        let folder = root(task_id)?;
        let bytes = self.store.read(&format!("{folder}/request.json"))?;
        let sha = digest(&bytes);
        let record: Value = serde_json::from_slice(&bytes)?;
        record_schema(&record, "request_record")?;
        let head = self.store.json(&format!("{folder}/request-head.json"))?;
        ensure(
            matches!(record["schema_version"].as_str(), Some("1.0.0" | "1.1.0"))
                && record["task_id"] == task_id
                && record["scope_ref"] == self.scope_ref()
                && record["request_revision"] == 1
                && head == json!({"task_id":task_id,"request_revision":1,"sha256":sha}),
            "hetu.integrity_failure",
            "任务请求身份、范围或摘要不一致。",
        )?;
        self.verify_context_manifest(&record)?;
        let contract_input = json!({"task_kind":record["task_kind"],"candidate_limit":record["output_contract"]["candidate_limit"]});
        let mut expected_contract = self.task_output_contract(&contract_input, task_id)?;
        // 已发布请求保留原合同字节；旧文本任务没有随包 CLI 声明。
        if record["output_contract"]["submission_mode"] == json!(["mcp", "inbox"]) {
            expected_contract["submission_mode"] = json!(["mcp", "inbox"]);
        }
        ensure(
            record["output_contract"] == expected_contract,
            "hetu.integrity_failure",
            "任务输出合同与固定身份不一致。",
        )?;
        Ok((record, sha))
    }
    fn task_state(&self, task_id: &str) -> Result<(Value, String)> {
        let folder = root(task_id)?;
        let head = self.store.json(&format!("{folder}/state.json"))?;
        let revision = integer(&head, "revision")?;
        ensure(
            revision > 0 && revision <= 1000,
            "hetu.budget_exceeded",
            "任务历史超过核验上限。",
        )?;
        let mut expected = text(&head, "sha256")?.to_owned();
        let mut current = Value::Null;
        for number in (1..=revision).rev() {
            let bytes = self.store.read(&format!("{folder}/states/{number}.json"))?;
            let value: Value = serde_json::from_slice(&bytes)?;
            record_schema(&value, "state_record")?;
            ensure(
                digest(&bytes) == expected
                    && value["task_id"] == task_id
                    && value["scope_ref"] == self.scope_ref()
                    && value["revision"] == number
                    && head["task_id"] == task_id,
                "hetu.integrity_failure",
                "任务观察记录或历史摘要不一致。",
            )?;
            ensure(
                matches!(
                    value["state"].as_str(),
                    Some(
                        "ready"
                            | "waiting_for_result"
                            | "result_received"
                            | "partial_result"
                            | "closed"
                    )
                ) && value["submission_refs"].is_array(),
                "hetu.integrity_failure",
                "任务状态记录无效。",
            )?;
            if number == revision {
                current = value.clone();
            }
            if number == 1 {
                ensure(
                    value["previous_sha256"].is_null(),
                    "hetu.integrity_failure",
                    "任务首修订的前序无效。",
                )?;
            } else {
                expected = text(&value, "previous_sha256")?.to_owned();
            }
        }
        Ok((current, text(&head, "sha256")?.to_owned()))
    }
    fn stage_task_state(
        &self,
        state: &mut Value,
        previous: Option<&str>,
        changes: &mut Changes,
    ) -> Result<String> {
        let folder = root(text(&state, "task_id")?)?;
        let revision = if previous.is_some() {
            integer(&state, "revision")?
                .checked_add(1)
                .ok_or_else(|| Error::new("hetu.budget_exceeded", "任务修订超过上限。"))?
        } else {
            1
        };
        ensure(
            revision <= 1000,
            "hetu.budget_exceeded",
            "任务历史达到上限，请保留历史并准备新任务。",
        )?;
        state["revision"] = json!(revision);
        state["previous_sha256"] = json!(previous);
        state["updated_at"] = json!(now());
        record_schema(state, "state_record")?;
        let path = format!("{folder}/states/{revision}.json");
        ensure(
            !self.store.exists(&path)?,
            "hetu.integrity_failure",
            "不能覆盖任务历史。",
        )?;
        let raw = bytes(state)?;
        let sha = digest(&raw);
        changes.insert(path, raw);
        changes.insert(
            format!("{folder}/state.json"),
            bytes(&json!({"task_id":state["task_id"],"revision":revision,"sha256":sha}))?,
        );
        Ok(sha)
    }
    pub(in crate::application) fn task_for_reference(
        &self,
        reference: &Value,
    ) -> Result<(Value, String, Value, String)> {
        ensure(
            reference["scope_ref"] == self.scope_ref() && reference["request_revision"] == 1,
            "forbidden",
            "任务引用不属于当前范围或修订。",
        )?;
        let task_id = checked_id(text(reference, "task_id")?, "task")?;
        ensure(
            self.has_workspace_authority()
                || self.management_grant.is_some()
                || self.task_id.as_deref() == Some(&task_id),
            "forbidden",
            "此连接未获权访问该任务。",
        )?;
        let (request, sha) = self.task_request(&task_id)?;
        let (state, state_sha) = self.task_state(&task_id)?;
        if !self.has_workspace_authority() {
            ensure(
                state["state"] != "closed",
                "forbidden",
                "任务已关闭，连接不再有访问权。",
            )?;
        }
        Ok((request, sha, state, state_sha))
    }
    pub(super) fn check_task_session(&self) -> Result<()> {
        if self.workspace_execution {
            return Ok(());
        }
        if let Some(binding) = &self.management_grant {
            crate::collaboration::authoring::check_management(binding, &self.workspace_path, None)?;
        }
        if let Some(grant) = &self.collaboration_grant {
            crate::collaboration::check_grant(grant, self.scope(), self.task_id.as_deref())?;
        }
        if let Some(task) = &self.task_id {
            checked_id(task, "task")?;
            ensure(
                !self.has_workspace_authority(),
                "invalid_input",
                "任务受限连接不能声明作者身份。",
            )?;
            self.task_request(task)?;
            ensure(
                self.task_state(task)?.0["state"] != "closed",
                "forbidden",
                "任务已关闭，不能继续访问。",
            )?;
        } else if !self.has_workspace_authority()
            && self.management_grant.is_none()
            && self.is_creation_project()
        {
            return Err(Error::new(
                "forbidden",
                "Agent 访问建书筹备必须绑定明确任务。",
            ));
        }
        Ok(())
    }
    pub(super) fn resource_task_access(&self) -> Result<Value> {
        let task_id = self
            .task_id
            .as_deref()
            .ok_or_else(|| Error::new("forbidden", "资料协作须使用作者明确授权的任务连接。"))?;
        let (request, _) = self.task_request(task_id)?;
        ensure(
            request["task_kind"] == "resource_organize" && request["resource_scope"].is_object(),
            "forbidden",
            "此任务未获权整理资料。",
        )?;
        Ok(request["resource_scope"].clone())
    }
    pub(super) fn check_operation_task(&self, record: &Value) -> Result<()> {
        if let Some(binding) = &self.management_grant {
            if binding["work_ref"].is_object() {
                ensure(
                    record["management_grant_id"] == binding["grant_id"],
                    "forbidden",
                    "原操作不属于当前创作对象授权。",
                )?;
            }
        }
        if let Some(task) = &self.task_id {
            ensure(
                record["task_id"] == *task,
                "forbidden",
                "原操作不属于当前获权任务。",
            )?;
        }
        Ok(())
    }
    pub(super) fn preview_creative_task(&self, input: &Value) -> Result<Value> {
        let (expected, fixed) = self.fixed_task_inputs(input)?;
        let task_id = id("task");
        let task_ref = json!({"scope_ref":self.scope_ref(),"task_id":task_id,"request_revision":1});
        let english = input["language_tag"] == "en";
        let prompt = if input["task_kind"] == "resource_organize" {
            if english {
                format!(
                    "Use hetu-resources for task {task_id}. Read the fixed task with hetu_read_creative_task. Respect resource_scope: fixed read references, editable draft IDs and allow_create are separate permissions. Use the discovered resource tools or authorized CLI actions to create and update reference drafts with CAS, then read back the actual revisions. Do not alter adopted references, author text, canon, selected assets or finalizations. This task records resource revisions directly and does not require a separate text candidate or inbox manifest. If no authorized MCP or CLI is available, report the missing capability without editing managed files. Recover unknown writes using the original key and input.\nTask reference: {task_ref}\nAuthor request:\n{}",
                    text(input, "brief")?
                )
            } else {
                format!(
                    "使用 hetu-resources 处理河图洛书资料任务 {task_id}。先用 hetu_read_creative_task 读取固定任务。resource_scope 分别约定固定参考、可改草稿和是否允许新增；只用实际发现的资料工具或获权 CLI 连续整理，每次更新比较 revision 与 sha256，写入后回读真实修订。不要修改已采用资料、作者正文、设定、素材选用或定稿。本任务以资料修订为结果，不要求另交文字稿或 inbox 清单。没有获权 MCP 或 CLI 时说明缺少的入口，不直接改受管文件。结果未知沿原键和原输入恢复。\n任务引用：{task_ref}\n作者要求：\n{}",
                    text(input, "brief")?
                )
            }
        } else if english {
            format!(
                "Use the Hetu Luoshu {} skill for task {}. Read the fixed task with hetu_read_creative_task; submit independent reference candidates with hetu_submit_creative_result.\nTask reference: {}\nAuthor request:\n{}\nRead access and edit scope are separate. For a revision task, submit UTF-8 patches only inside edit_scope.ranges; preserve all other bytes. Do not overwrite author documents, canon, finalizations, selected covers or Git state. If MCP is unavailable, write complete candidate files then a result manifest into the task inbox. Report missing capabilities honestly. After an unknown write, recover the original operation key before resending.",
                Self::task_skill(text(input, "task_kind")?),
                task_id,
                task_ref,
                text(input, "brief")?
            )
        } else {
            format!(
                "使用河图洛书 {} Skill 处理任务 {}。先用 hetu_read_creative_task 读取固定任务，再用 hetu_submit_creative_result 提交独立参考候选。\n任务引用：{}\n作者要求：\n{}\n读取范围与可改范围分开。改稿只提交 edit_scope.ranges 内的 UTF-8 patches，其他原文字节必须保留。不要覆盖作者正文、设定、定稿、正式封面或 Git 状态。没有 MCP 时先写完整候选文件，最后将结果清单写入本任务 inbox。能力缺失如实说明；写入结果未知先沿原操作键恢复，不换键重发。",
                Self::task_skill(text(input, "task_kind")?),
                task_id,
                task_ref,
                text(input, "brief")?
            )
        };
        let task_locator = json!({"scope_ref":self.scope_ref(),"task_id":task_id});
        let prefix = if english {
            format!(
                "With the stable local connection, first call hetu_open_collaboration_task with task_locator: {task_locator}. Use the exact task_ref returned by that call in every subsequent task operation. The locator is not an authorization token. Discover actual tools before calling them."
            )
        } else {
            format!(
                "使用本机稳定连接时，先调用 hetu_open_collaboration_task，传入 task_locator：{task_locator}。后续每次操作携带打开任务返回的完整 task_ref。任务引用不是授权令牌；先发现实际工具，再按能力调用。"
            )
        };
        let continuation = if matches!(
            input["task_kind"].as_str(),
            Some("resource_organize" | "cover" | "artwork" | "drama_change_impact")
        ) {
            ""
        } else if english {
            "Read existing working copies and public feedback first. When authorized working-copy tools are available, continue the same copy and save revisions; submit a fixed revision at the delivery point. Otherwise use independent candidates. Feedback references report handling, never author acceptance."
        } else {
            "先读取已有参考稿和公开意见。有获权参考稿工具时，沿同一参考稿连续保存，在交付点提交固定修订；没有该能力时使用独立候选。引用反馈只表示已处理，不代表作者验收。"
        };
        let context_instruction = if english {
            "Task inputs are fixed references. When context tools are available, use hetu_list_task_context, hetu_search_task_context and hetu_read_task_context to find and read bounded passages. A source absent from the directory is not authorized. Report specific missing material instead of reading workspace files."
        } else {
            "任务输入是固定资料引用。有上下文工具时，先用 hetu_list_task_context 查看目录，再用 hetu_search_task_context 检索、hetu_read_task_context 分段读取。不在目录中的资料不属于本次授权；缺材料时说明具体需要，不直接读作品文件。"
        };
        let prompt = format!("{prefix}\n{context_instruction}\n{continuation}\n\n{prompt}");
        let mut prepare = input.clone();
        prepare["task_id"] = json!(task_id);
        prepare["expected_scope"] = expected.clone();
        prepare["prompt"] = json!(prompt);
        Ok(
            json!({"task_ref":task_ref,"expected_scope":expected,"input_snapshot":fixed,"prompt":prompt,"prepare_input":prepare,"output_contract":self.task_output_contract(input,&task_id)?}),
        )
    }
    fn task_skill(kind: &str) -> &str {
        match kind {
            "book_concept" => "hetu-book-create",
            "book_profile" => "hetu-book-profile",
            "outline" => "hetu-outline",
            "cover" => "hetu-cover",
            "artwork" => "hetu-artwork",
            "revision" => "hetu-revise",
            "drama_draft" | "drama_change_impact" => "hetu-drama",
            "resource_organize" => "hetu-resources",
            _ => "hetu-draft",
        }
    }
    fn task_output_contract(&self, input: &Value, task_id: &str) -> Result<Value> {
        if input["task_kind"] == "resource_organize" {
            return Ok(
                json!({"artifact_types":[],"candidate_limit":4,"text_byte_limit":TEXT_LIMIT,"image_byte_limit":IMAGE_LIMIT,"submission_mode":["mcp","cli"],"relative_inbox":null,"revision_requires_patches":false}),
            );
        }
        if input["task_kind"] == "drama_change_impact" {
            return Ok(json!({"artifact_types":["outline"],"candidate_limit":2,"text_byte_limit":TEXT_LIMIT,
                "image_byte_limit":IMAGE_LIMIT,"submission_mode":["mcp","cli","inbox"],
                "relative_inbox":format!("{}/inbox",root(task_id)?),"revision_requires_patches":false}));
        }
        let kinds: &[&str] = match text(input, "task_kind")? {
            "book_concept" => &["concept", "title", "synopsis", "outline"],
            "book_profile" => &["title", "synopsis"],
            "outline" => &["outline"],
            "cover" | "artwork" => &["image"],
            _ => &["text"],
        };
        Ok(
            json!({"artifact_types":kinds,"candidate_limit":input["candidate_limit"].as_u64().unwrap_or(4),"text_byte_limit":TEXT_LIMIT,"image_byte_limit":IMAGE_LIMIT,"submission_mode":["mcp","cli","inbox"],"relative_inbox":format!("{}/inbox",root(task_id)?),"revision_requires_patches":input["task_kind"] == "revision"}),
        )
    }
    pub(super) fn prepare_creative_task(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (expected, fixed) = self.fixed_task_inputs(input)?;
        ensure(
            input["expected_scope"] == expected,
            "revision_conflict",
            "作品或筹备上下文已变化，请重新预览。",
        )?;
        let task_id = text(input, "task_id")?;
        let folder = root(task_id)?;
        self.store.directory(&format!("{folder}/states"))?;
        self.store.directory(&format!("{folder}/inbox"))?;
        self.store.directory(&format!("{folder}/submissions"))?;
        self.store.directory(&format!("{folder}/candidates"))?;
        self.store.directory(&format!("{folder}/decisions"))?;
        ensure(
            !self.store.exists(&format!("{folder}/request.json"))?,
            "idempotency_conflict",
            "任务身份已有请求，不能覆盖。",
        )?;
        let mut request = json!({"schema_version":"1.1.0","task_id":task_id,"scope_ref":self.scope_ref(),"request_revision":1,"previous_sha256":null,"task_kind":input["task_kind"],"brief":input["brief"],"input_refs":input["input_refs"],"input_snapshot":fixed,"client_adapter":input["client_adapter"],"skill_ref":{"name":Self::task_skill(text(input,"task_kind")?),"contract_revision":"1"},"prompt":input["prompt"],"prompt_language":input["language_tag"],"output_contract":self.task_output_contract(input,task_id)?,"edit_scope":input["edit_scope"],"created_at":now()});
        if let Some(target) = input.get("target_ref") {
            request["target_ref"] = target.clone();
        }
        if let Some(range) = input.get("focus_range") {
            request["focus_range"] = range.clone();
        }
        self.stage_context_manifest(&mut request, changes)?;
        if let Some(scope) = input.get("resource_scope") {
            request["resource_scope"] = scope.clone();
        }
        record_schema(&request, "request_record")?;
        let raw = bytes(&request)?;
        let sha = digest(&raw);
        changes.insert(format!("{folder}/request.json"), raw);
        changes.insert(
            format!("{folder}/request-head.json"),
            bytes(&json!({"task_id":task_id,"request_revision":1,"sha256":sha}))?,
        );
        if self.is_creation_project() {
            self.stage_creation_task_reference(
                json!({"scope_ref":self.scope_ref(),"task_id":task_id,"request_revision":1}),
                changes,
            )?;
        }
        let mut state = json!({"schema_version":"1.0.0","task_id":task_id,"scope_ref":self.scope_ref(),"revision":1,"previous_sha256":null,"state":"ready","copied_at":null,"submission_refs":[],"last_decision_ref":null,"closed_reason":null,"created_at":now(),"updated_at":now()});
        let state_sha = self.stage_task_state(&mut state, None, changes)?;
        Ok(
            json!({"task_ref":{"scope_ref":self.scope_ref(),"task_id":task_id,"request_revision":1},"request":request,"request_sha256":sha,"observation":state,"expected":{"revision":1,"sha256":state_sha}}),
        )
    }
    fn read_submission(
        &self,
        task: &Value,
        state: &Value,
        submission_id: &str,
        include_content: bool,
    ) -> Result<Value> {
        checked_id(submission_id, "submission")?;
        let reference = state["submission_refs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["submission_id"] == submission_id)
            .ok_or_else(|| Error::new("not_found", "此任务没有该提交批次。"))?;
        let folder = root(text(task, "task_id")?)?;
        let raw = self
            .store
            .read(&format!("{folder}/submissions/{submission_id}.json"))?;
        ensure(
            reference["sha256"] == digest(&raw),
            "hetu.integrity_failure",
            "参考成果批次摘要不一致。",
        )?;
        let mut submission: Value = serde_json::from_slice(&raw)?;
        record_schema(&submission, "submission_record")?;
        ensure(
            submission["submission_id"] == submission_id
                && submission["task_ref"]
                    == json!({"scope_ref":self.scope_ref(),"task_id":task["task_id"],"request_revision":1}),
            "hetu.integrity_failure",
            "参考成果批次归属不一致。",
        )?;
        if include_content {
            for candidate in submission["candidates"]
                .as_array_mut()
                .ok_or_else(|| Error::new("hetu.integrity_failure", "候选清单无效。"))?
            {
                let candidate_id = checked_id(text(candidate, "candidate_id")?, "candidate")?;
                if candidate["kind"] == "image" {
                    let extension = match candidate["media_type"].as_str() {
                        Some("image/png") => "png",
                        Some("image/jpeg") => "jpg",
                        Some("image/webp") => "webp",
                        _ => {
                            return Err(Error::new(
                                "hetu.integrity_failure",
                                "候选图片媒体类型无效。",
                            ));
                        }
                    };
                    let path = format!(
                        "{folder}/candidates/{}.{}",
                        text(candidate, "sha256")?,
                        extension
                    );
                    ensure(
                        candidate["relative_path"] == path && candidate["validation"] == "decoded",
                        "hetu.integrity_failure",
                        "候选图片不属于本任务或未经解码核验。",
                    )?;
                    let mut file = self.store.managed_media(&path)?;
                    let scan = crate::infrastructure::media::scan(&mut file, None)?;
                    ensure(
                        scan["sha256"] == candidate["sha256"]
                            && scan["size_bytes"] == candidate["size_bytes"]
                            && scan["media_type"] == candidate["media_type"],
                        "hetu.integrity_failure",
                        "候选图片字节已变化。",
                    )?;
                } else {
                    let path = format!("{folder}/candidates/{candidate_id}.txt");
                    ensure(
                        candidate["relative_path"] == path,
                        "hetu.integrity_failure",
                        "候选正文路径不属于任务。",
                    )?;
                    let content = self.store.read(&path)?;
                    ensure(
                        content.len() <= TEXT_LIMIT
                            && candidate["sha256"] == digest(&content)
                            && candidate["size_bytes"] == content.len(),
                        "hetu.integrity_failure",
                        "候选内容摘要或长度不一致。",
                    )?;
                    candidate["content"] =
                        json!(String::from_utf8(content).map_err(|_| Error::new(
                            "hetu.integrity_failure",
                            "候选不是 UTF-8 文本。"
                        ))?);
                }
            }
        }
        Ok(submission)
    }
    pub(super) fn task_candidate(&self, reference: &Value) -> Result<Value> {
        let (task, _, state, _) = self.task_for_reference(&reference["task_ref"])?;
        let submission =
            self.read_submission(&task, &state, text(reference, "submission_id")?, true)?;
        submission["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["candidate_id"] == reference["candidate_id"])
            .cloned()
            .ok_or_else(|| Error::new("not_found", "此批次没有该候选。"))
    }
    pub(super) fn get_creative_task(&self, input: &Value) -> Result<Value> {
        self.task_read_projection(self.creative_task_data(input, false)?, input)
    }
    fn task_read_projection(&self, result: Value, input: &Value) -> Result<Value> {
        self.fixed_review_projection(result, input, "task")
    }
    fn fixed_review_projection(&self, result: Value, input: &Value, kind: &str) -> Result<Value> {
        if input.get("result_path").is_none() {
            return Ok(result);
        }
        let sha = digest(bytes(&result)?);
        ensure(
            input
                .get("expected_result_sha256")
                .is_none_or(|expected| expected == &sha),
            "hetu.stale_evidence",
            "审阅内容已变化，请重新读取，不拼接不同快照。",
        )?;
        Ok(
            json!({format!("{kind}_page"):crate::machine::value_page(&result,input)?,format!("{kind}_page_sha256"):sha}),
        )
    }
    fn creative_task_data(&self, input: &Value, include_work: bool) -> Result<Value> {
        let review = input["detail"] == "review";
        let (mut request, sha, mut state, state_sha) =
            self.task_for_reference(&input["task_ref"])?;
        let impact_sources = self.impact_document_status(&request)?;
        let mut impact_clip_time_bases = Map::new();
        if impact_sources.is_some() && input["detail"] != "summary" {
            let sources = request["input_snapshot"]["sources"].as_array().unwrap();
            for (index, source) in sources.iter().enumerate() {
                if source["reference"]["kind"] != "video_clip" {
                    continue;
                }
                // 单个片段读不到时，保留其余方案和来源，按片段读取动作返回具体错误。
                if let Ok(fixed) = self.fixed_context_source(source) {
                    impact_clip_time_bases.insert(
                        index.to_string(),
                        fixed["video_clip"]["time_base"].clone(),
                    );
                }
            }
        }
        if let Some(field) = input["request_field"].as_str() {
            return Ok(json!({"request_sha256":sha,"request_field":field,
                "page":crate::machine::text_page(text(&request,field)?,input)?}));
        }
        let submission_id = input["submission_id"].as_str().or_else(|| {
            state["submission_refs"]
                .as_array()
                .unwrap()
                .last()
                .and_then(|r| r["submission_id"].as_str())
        });
        let submission_ref = state["submission_refs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|reference| reference["submission_id"].as_str() == submission_id)
            .cloned()
            .unwrap_or(Value::Null);
        let mut submission = submission_id
            .map(|id| {
                self.read_submission(
                    &request,
                    &state,
                    id,
                    input["detail"] != "summary" && !review,
                )
            })
            .transpose()?
            .unwrap_or(Value::Null);
        let decision = if state["last_decision_ref"].is_null() {
            Value::Null
        } else {
            let reference = &state["last_decision_ref"];
            let decision_id = checked_id(text(reference, "decision_id")?, "decision")?;
            let raw = self.store.read(&format!(
                "{}/decisions/{decision_id}.json",
                root(text(&request, "task_id")?)?
            ))?;
            ensure(
                reference["sha256"] == digest(&raw),
                "hetu.integrity_failure",
                "局部选择摘要不一致。",
            )?;
            let decision: Value = serde_json::from_slice(&raw)?;
            record_schema(&decision, "decision_record")?;
            ensure(
                decision["task_ref"] == input["task_ref"],
                "hetu.integrity_failure",
                "局部选择归属不一致。",
            )?;
            decision
        };
        let working =
            self.list_working_copies(&json!({"task_ref":input["task_ref"],"limit":if input["detail"]=="summary" {5}else{20}}))?;
        let feedback_head = state["feedback_refs"]
            .as_array()
            .and_then(|refs| refs.last())
            .cloned()
            .unwrap_or(Value::Null);
        let last_feedback = if feedback_head.is_null() || review {
            Value::Null
        } else {
            self.read_task_feedback(&input["task_ref"], &feedback_head)?
        };
        let work_ref = if include_work {
            match self.task_work_owner(&request) {
                Ok(work) => work,
                Err(error) if error.code == "not_found" => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        if review {
            // 审阅目录保留固定身份；正文沿原读取动作展开，不修改持久请求或摘要。
            let sources = context::entries(&request).into_iter().map(|entry| json!({
                "reference":entry["fixed_ref"],"title":entry["title"],"sha256":entry["sha256"],
                "size_bytes":entry["size_bytes"],"source_kind":entry["source_kind"]
            })).collect::<Vec<_>>();
            request["input_snapshot"] = json!({"scope_context":{"work_ref":request["input_snapshot"]["scope_context"]["work_ref"]},"sources":sources});
            request.as_object_mut().unwrap().remove("prompt");
            if let Some(candidates) = submission["candidates"].as_array_mut() {
                let mut patch_budget = 8 * 1024;
                for candidate in candidates {
                    if candidate["kind"] != "image" {
                        if let Some(patches) = candidate.get("patches") {
                            let size = bytes(patches)?.len();
                            if size <= patch_budget {
                                patch_budget -= size;
                            } else {
                                candidate.as_object_mut().unwrap().remove("patches");
                            }
                        }
                        candidate["content_read_action"] =
                            json!("hetu.creative_tasks.read_candidate");
                    }
                }
            }
        }
        if input["detail"] == "summary" {
            request.as_object_mut().unwrap().remove("input_snapshot");
            request["input_ref_count"] =
                json!(request["input_refs"].as_array().map_or(0, Vec::len));
            request.as_object_mut().unwrap().remove("input_refs");
            for field in ["submission_refs", "feedback_refs"] {
                if let Some(refs) = state[field].as_array() {
                    let count = refs.len();
                    let last = refs.last().cloned();
                    state[format!("{field}_count")] = json!(count);
                    state[field] = json!(last.into_iter().collect::<Vec<_>>());
                }
            }
            request.as_object_mut().unwrap().remove("prompt");
            let brief = text(&request, "brief")?;
            let brief_size = brief.len();
            let preview = brief.chars().take(512).collect::<String>();
            request["brief_complete"] = json!(preview.len() == brief_size);
            request["brief_size_bytes"] = json!(brief_size);
            request["brief"] = json!(preview);
        }
        let mut checkpoint = self.get_task_checkpoint(input)?;
        if input["detail"] == "summary" || review {
            checkpoint = json!({"expected":checkpoint["expected"],"phase":checkpoint["checkpoint"]["phase"],"authority":"agent_notes",
                "read_action":"hetu.task_checkpoint.get"});
        }
        let mut result = json!({"request":request,"request_sha256":sha,"observation":state,"expected":{"revision":state["revision"],"sha256":state_sha},"submission":submission,"submission_ref":submission_ref,"candidate_refs":candidate_references(&submission,&input["task_ref"]),"decision":decision,"working_copies":working["working_copies"],"working_copies_next_cursor":working["next_cursor"],"feedback_head":feedback_head,"last_feedback":last_feedback,"last_feedback_omitted":review&&!feedback_head.is_null(),"checkpoint":checkpoint,"detail":input["detail"].as_str().unwrap_or("full"),"working_limits":{"copies_per_task":100,"revisions_per_copy":100,"feedback_per_task":100,"text_bytes":TEXT_LIMIT}});
        if let Some(work_ref) = work_ref {
            result["work_ref"] = work_ref;
        }
        if let Some(sources) = impact_sources {
            result["impact_sources"] = json!(sources);
        }
        if !impact_clip_time_bases.is_empty() {
            result["impact_clip_time_bases"] = Value::Object(impact_clip_time_bases);
        }
        Ok(result)
    }
    pub(in crate::application) fn read_task_candidate(&self, input: &Value) -> Result<Value> {
        ensure(
            input["candidate_ref"]["task_ref"] == input["task_ref"],
            "forbidden",
            "候选不属于当前固定任务。",
        )?;
        let candidate = self.task_candidate(&input["candidate_ref"])?;
        let content = candidate["content"]
            .as_str()
            .ok_or_else(|| Error::new("invalid_input", "图片请使用受管媒体预览，不按文字读取。"))?;
        Ok(
            json!({"candidate_ref":input["candidate_ref"],"page":crate::machine::text_page(content,input)?}),
        )
    }
    pub(super) fn list_creative_tasks(&self, input: &Value) -> Result<Value> {
        if input["work_ref"].is_object() {
            self.work_record(&input["work_ref"], None)?;
        }
        let mut records = Vec::new();
        if self
            .store
            .entries(".hetu")?
            .iter()
            .any(|name| name == "tasks")
        {
            for task_id in self.store.entries(".hetu/tasks")? {
                let (request, sha) = self.task_request(&task_id)?;
                let declared = &request["input_snapshot"]["scope_context"]["work_ref"];
                if input["work_ref"].is_object()
                    && declared.is_object()
                    && *declared != input["work_ref"]
                {
                    continue;
                }
                let owner = self.task_work_owner(&request)?;
                if input["work_ref"].is_object() && owner.as_ref() != Some(&input["work_ref"]) {
                    continue;
                }
                let target = self.task_target_document(&request)?;
                let related_document = input["target_document_id"]
                    .as_str()
                    .filter(|required| target.as_deref() != Some(*required));
                let related_source = related_document.and_then(|document_id| {
                    if request["task_kind"] != "drama_change_impact" {
                        return None;
                    }
                    request["input_refs"].as_array()?.iter().find(|source| {
                        source["kind"] == "document" && source["document_id"] == document_id
                    })
                });
                if related_document.is_some() && related_source.is_none() {
                    continue;
                }
                let (state, _) = self.task_state(&task_id)?;
                if input.get("state").is_none_or(|v| *v == state["state"]) {
                    let locator = json!({"scope_ref":self.scope_ref(),"task_id":task_id});
                    let mut record = json!({"task_ref":{"scope_ref":self.scope_ref(),"task_id":task_id,"request_revision":1},"task_locator":locator,"work_ref":owner,"task_kind":request["task_kind"],"brief":request["brief"],"request_sha256":sha,"state":state["state"],"submission_count":state["submission_refs"].as_array().unwrap().len(),"working_copy_count":state["working_copy_refs"].as_array().map_or(0,Vec::len),"created_at":request["created_at"],"target_document_id":target});
                    if let Some(source) = related_source {
                        let Some(batch) = self.episode_revision_batch(&request, &state, source)? else {
                            continue;
                        };
                        record["episode_revision"] = json!({
                            "document_id": source["document_id"],
                            "revision_id": source["revision_id"],
                            "submission_ref": batch,
                        });
                    }
                    records.push(record);
                }
            }
        }
        let mut page = input.clone();
        if page.get("limit").is_none() {
            page["limit"] = json!(20);
        }
        self.record_page(&page, records, "tasks")
    }
    fn episode_revision_batch<'a>(
        &self,
        request: &Value,
        state: &'a Value,
        source: &Value,
    ) -> Result<Option<&'a Value>> {
        for reference in state["submission_refs"].as_array().unwrap().iter().rev() {
            let batch = self.read_submission(request, state, text(reference, "submission_id")?, false)?;
            if batch["candidates"].as_array().unwrap().iter().any(|candidate| {
                candidate["kind"] == "text" && candidate["source_format"] == "fountain"
                    && candidate["patches"].as_array().is_some_and(|patches| !patches.is_empty())
                    && candidate["source_refs"].as_array().is_some_and(|sources| sources.contains(source))
            }) {
                return Ok(Some(reference));
            }
        }
        Ok(None)
    }
    fn edited_reference_content(
        &self,
        task: &Value,
        candidate: &Value,
        edit: &Value,
    ) -> Result<String> {
        ensure(
            candidate.get("patches").is_some() && candidate["kind"] == "text",
            "forbidden",
            "改稿只能提交授权范围内的补丁，不能用整章替换绕过选区。",
        )?;
        let source = task["input_snapshot"]["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| {
                s["reference"]["document_id"] == edit["document_id"]
                    && s["reference"]["revision_id"] == edit["revision_id"]
            })
            .ok_or_else(|| Error::new("hetu.integrity_failure", "任务缺少固定改稿原文。"))?;
        ensure(
            candidate["source_format"] == source["source_format"],
            "invalid_input",
            "改稿格式必须与原文一致。",
        )?;
        let fixed_source = self.fixed_context_source(source)?;
        let original = text(&fixed_source, "content")?;
        let patches = nonoverlapping(candidate["patches"].as_array().unwrap())?;
        let mut replacement_bytes = 0usize;
        for patch in &patches {
            check_span(original, patch)?;
            let start = integer(patch, "byte_start")?;
            let end = integer(patch, "byte_end")?;
            let allowed = edit["ranges"].as_array().unwrap().iter().any(|range| {
                let from = range["byte_start"].as_u64().unwrap();
                let to = range["byte_end"].as_u64().unwrap();
                if start == end {
                    from <= start && start <= to
                } else {
                    from <= start && end <= to
                }
            });
            ensure(allowed, "forbidden", "改动超出作者本次授权的可改选区。")?;
            replacement_bytes = replacement_bytes.saturating_add(text(patch, "replacement")?.len());
            ensure(
                replacement_bytes <= TEXT_LIMIT,
                "hetu.budget_exceeded",
                "补丁替换内容超过 1 MiB。",
            )?;
        }
        let mut edited = original.to_owned();
        for patch in patches.iter().rev() {
            edited.replace_range(
                integer(patch, "byte_start")? as usize..integer(patch, "byte_end")? as usize,
                text(patch, "replacement")?,
            );
        }
        ensure(
            edited.len() <= TEXT_LIMIT && !edited.contains('\0'),
            "hetu.budget_exceeded",
            "改稿后参考文本含 NUL 或超过 1 MiB。",
        )?;
        Ok(edited)
    }
    fn text_candidate(&self, task: &Value, candidate: &Value) -> Result<String> {
        if task["task_kind"] == "revision" {
            return self.edited_reference_content(task, candidate, &task["edit_scope"]);
        }
        ensure(
            candidate.get("patches").is_none(),
            "invalid_input",
            "补丁仅用于有明确可改范围的改稿任务。",
        )?;
        let content = if let Some(content) = candidate["content"].as_str() {
            content.to_owned()
        } else {
            let path = format!(
                "{}/inbox/{}",
                root(text(task, "task_id")?)?,
                text(candidate, "file_name")?
            );
            let raw = self.store.read(&path)?;
            ensure(
                raw.len() <= TEXT_LIMIT && candidate["sha256"] == digest(&raw),
                "hetu.integrity_failure",
                "参考文本与清单摘要不符或超过预算。",
            )?;
            String::from_utf8(raw)
                .map_err(|_| Error::new("invalid_input", "参考文本必须是 UTF-8。"))?
        };
        ensure(
            !content.trim().is_empty() && content.len() <= TEXT_LIMIT && !content.contains('\0'),
            "hetu.budget_exceeded",
            "参考文本为空、含 NUL 或超过 1 MiB。",
        )?;
        let valid = match candidate["kind"].as_str() {
            Some("title" | "synopsis" | "concept") => candidate["source_format"] == "plain",
            Some("outline") => candidate["source_format"] == "markdown",
            Some("text") => {
                if task["task_kind"] == "drama_draft" {
                    candidate["source_format"] == "fountain"
                } else {
                    candidate["source_format"] == "markdown"
                }
            }
            _ => false,
        };
        ensure(valid, "invalid_input", "候选种类与源格式不一致。")?;
        Ok(content)
    }
    fn image_candidate(&self, task: &Value, candidate: &Value) -> Result<Value> {
        ensure(
            candidate["source_format"] == "image"
                && candidate.get("file_name").is_some()
                && candidate.get("content").is_none(),
            "invalid_input",
            "图片候选须通过任务 inbox 中的实际文件提交。",
        )?;
        let inbox = format!(
            "{}/inbox/{}",
            root(text(task, "task_id")?)?,
            text(candidate, "file_name")?
        );
        let mut file = self.store.managed_media(&inbox)?;
        let image = crate::infrastructure::media::decode_image(&mut file)?;
        let scan = &image.scan;
        ensure(
            scan["sha256"] == candidate["sha256"],
            "hetu.integrity_failure",
            "图片候选摘要不一致。",
        )?;
        let extension = text(scan, "extension")?;
        let name = text(candidate, "file_name")?;
        ensure(
            name.rsplit_once('.').is_some_and(|(_, ext)| {
                ext.eq_ignore_ascii_case(extension)
                    || extension == "jpg" && ext.eq_ignore_ascii_case("jpeg")
            }),
            "invalid_input",
            "图片扩展名与实际媒体类型不一致。",
        )?;
        let (width, height) = (image.decoded.width(), image.decoded.height());
        let blob = format!(
            "{}/candidates/{}.{}",
            root(text(task, "task_id")?)?,
            text(&scan, "sha256")?,
            extension
        );
        if self.store.exists(&blob)? {
            let mut existing = self.store.managed_media(&blob)?;
            ensure(
                crate::infrastructure::media::scan(&mut existing, None)?["sha256"]
                    == scan["sha256"],
                "hetu.integrity_failure",
                "既有候选图片摘要不一致。",
            )?;
        } else {
            self.store.import_media(&blob, &mut file, &scan)?;
        }
        Ok(
            json!({"relative_path":blob,"sha256":scan["sha256"],"size_bytes":scan["size_bytes"],"media_type":scan["media_type"],"width":width,"height":height,"validation":"decoded"}),
        )
    }
    fn stage_task_draft(
        &self,
        task: &Value,
        candidate: &Value,
        content: &str,
        target: Option<&Value>,
        changes: &mut Changes,
    ) -> Result<Value> {
        let draft_id = id("draft");
        let package = if candidate["source_format"] == "fountain" {
            "drama"
        } else {
            "novel"
        };
        let ext = if package == "drama" { "fountain" } else { "md" };
        let path = format!("packages/{package}/drafts/{draft_id}/content.{ext}");
        self.store
            .directory(&format!("packages/{package}/drafts/{draft_id}"))?;
        let bp = &task["input_snapshot"]["scope_context"]["blueprint_revision"];
        let mut draft = json!({"schema_version":"1.0.0","draft_id":draft_id,"revision":1,"package":package,"source_format":candidate["source_format"],"content_path":path,"content_sha256":digest(content),"size_bytes":content.len(),"state":"submitted","actor_ref":self.actor(),"created_at":now(),"blueprint_revision":bp,"diagnostic_state":"not_requested","title":candidate["title"],"language_tag":task["prompt_language"],"creative_task_ref":{"scope_ref":self.scope_ref(),"task_id":task["task_id"],"request_revision":1}});
        if task["input_snapshot"]["scope_context"]["blueprint_ref"].is_object() {
            draft["blueprint_ref"] =
                task["input_snapshot"]["scope_context"]["blueprint_ref"].clone();
        }
        if let Some(target) = target
            .or_else(|| task.get("edit_scope").filter(|scope| !scope.is_null()))
            .or_else(|| task.get("target_ref"))
        {
            draft["target_document_id"] = target["document_id"].clone();
            draft["base_revision_id"] = target["revision_id"].clone();
        }
        self.anchor_draft(&mut draft, changes)?;
        self.stage_draft(&draft, changes)?;
        changes.insert(path, content.as_bytes().to_vec());
        Ok(json!({"draft_id":draft_id,"revision":1,"sha256":digest(content)}))
    }
    pub(super) fn impact_feedback_contains_scene(
        &self,
        task: &Value,
        candidate: &Value,
        feedback: &Value,
        scene: &Value,
    ) -> Result<bool> {
        if scene["work_ref"] != task["input_snapshot"]["scope_context"]["work_ref"] {
            return Ok(false);
        }
        let document = &scene["document_ref"];
        let entry = context::entries(task).into_iter().find(|entry| {
            entry["kind"] == "document"
                && entry["fixed_ref"]["document_id"] == document["document_id"]
                && entry["fixed_ref"]["revision_id"] == document["revision_id"]
                && entry["sha256"] == document["sha256"]
                && candidate["source_refs"].as_array()
                    .is_some_and(|sources| sources.contains(&entry["fixed_ref"]))
        });
        let Some(entry) = entry else { return Ok(false); };
        let start = integer(&scene["range"], "byte_start")?;
        let end = integer(&scene["range"], "byte_end")?;
        Ok(feedback["target_refs"].as_array().unwrap().iter().any(|target| {
            target["kind"] == "context"
                && target["context_ref"]["context_id"] == entry["context_id"]
                && target["context_ref"]["sha256"] == entry["sha256"]
                && target["range"]["byte_start"].as_u64().is_some_and(|offset| offset < end)
                && target["range"]["byte_end"].as_u64().is_some_and(|offset| start < offset)
        }))
    }

    fn impact_revision_scopes(
        &self,
        task: &Value,
        task_ref: &Value,
        feedback_refs: &Value,
    ) -> Result<BTreeMap<u64, Value>> {
        let mut scopes = BTreeMap::new();
        if task["task_kind"] != "drama_change_impact" {
            return Ok(scopes);
        }
        let entries = context::entries(task);
        for reference in feedback_refs.as_array().unwrap() {
            let feedback = self.read_task_feedback(task_ref, reference)?;
            if feedback.get("reuse_clips").is_none() {
                continue;
            }
            let targets = feedback["target_refs"].as_array().unwrap();
            if !targets.iter().any(|target| target["kind"] == "context") {
                continue;
            }
            ensure(scopes.is_empty(), "invalid_input", "一次返工批次只处理一条含原文选区的继续意见。")?;
            for target in targets.iter().filter(|target| target["kind"] == "context") {
                let (index, entry) = entries.iter().enumerate().find(|(_, entry)| {
                    entry["kind"] == "document"
                        && entry["context_id"] == target["context_ref"]["context_id"]
                        && entry["sha256"] == target["context_ref"]["sha256"]
                }).ok_or_else(|| Error::new("hetu.invalid_source_ref", "返工原文不在本任务的固定剧本中。"))?;
                let scope = scopes.entry(index as u64).or_insert_with(|| json!({
                    "document_id":entry["fixed_ref"]["document_id"],
                    "revision_id":entry["fixed_ref"]["revision_id"],
                    "ranges":[]
                }));
                scope["ranges"].as_array_mut().unwrap().push(target["range"].clone());
            }
        }
        if !scopes.is_empty() {
            ensure(
                self.impact_document_status(task)?.unwrap_or_default().iter()
                    .all(|source| source["status"] == "current"),
                "revision_conflict",
                "剧本依据已变化或无法读取，请重新核对后返工。",
            )?;
        }
        Ok(scopes)
    }
    pub(super) fn submit_creative_result(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (task, request_sha, mut state, previous) =
            self.task_for_reference(&input["task_ref"])?;
        ensure(
            input["request_sha256"] == request_sha,
            "revision_conflict",
            "结果未绑定此固定任务请求。",
        )?;
        ensure(
            state["state"] != "closed",
            "forbidden",
            "已关闭任务不能接收新候选。",
        )?;
        let working_refs = input.get("working_copy_refs").cloned().unwrap_or(json!([]));
        let candidates = if input.get("working_copy_refs").is_some() {
            working_refs
                .as_array()
                .unwrap()
                .iter()
                .map(|r| self.candidate_from_working(&input["task_ref"], r))
                .collect::<Result<Vec<_>>>()?
        } else {
            input["candidates"].as_array().unwrap().clone()
        };
        let feedback_refs = input.get("feedback_refs").cloned().unwrap_or(json!([]));
        self.check_feedback_refs(&input["task_ref"], &feedback_refs)?;
        let revision_scopes = self.impact_revision_scopes(&task, &input["task_ref"], &feedback_refs)?;
        let scoped_revision = !revision_scopes.is_empty();
        ensure(
            (scoped_revision || candidates.len() as u64 <= integer(&task["output_contract"], "candidate_limit")?)
                && state["submission_refs"].as_array().unwrap().len() < 100,
            "hetu.budget_exceeded",
            "候选数量或批次数超过任务预算。",
        )?;
        ensure(
            input["complete"] != true || input["missing_items"].as_array().unwrap().is_empty(),
            "invalid_input",
            "完整结果不能同时声明缺项。",
        )?;
        if task["task_kind"] == "drama_change_impact" && input["complete"] == true && !scoped_revision {
            ensure(candidates.len() == 2, "invalid_input", "请在同一批次交回两种可比较的方案。")?;
        }
        let mut revisions = BTreeMap::new();
        if scoped_revision {
            for candidate in &candidates {
                let indices = candidate["source_ref_indices"].as_array().unwrap();
                let [only] = indices.as_slice() else {
                    return Err(Error::new("hetu.invalid_source_ref", "每份返工稿须引用一个固定分集原稿。"));
                };
                let source_index = only.as_u64().unwrap();
                let edit = revision_scopes.get(&source_index)
                    .ok_or_else(|| Error::new("hetu.invalid_source_ref", "这个分集没有选定返工范围。"))?;
                ensure(!revisions.contains_key(&source_index), "invalid_input", "每集只交回一份返工稿。")?;
                let content = self.edited_reference_content(&task, candidate, edit)?;
                revisions.insert(source_index, (edit, content));
            }
            ensure(input["complete"] != true || revisions.len() == revision_scopes.len(),
                "invalid_input", "完整返工批次须覆盖所选的每个分集。")?;
        }
        let folder = root(text(&task, "task_id")?)?;
        let submission_id = id("submission");
        let mut saved = Vec::new();
        for (index, candidate) in candidates.iter().enumerate() {
            ensure(
                scoped_revision || task["output_contract"]["artifact_types"]
                    .as_array()
                    .unwrap()
                    .contains(&candidate["kind"]),
                "invalid_input",
                "候选类型不属于本任务输出合同。",
            )?;
            let mut sources = Vec::new();
            for index in candidate["source_ref_indices"].as_array().unwrap() {
                sources.push(
                    task["input_refs"]
                        .as_array()
                        .unwrap()
                        .get(index.as_u64().unwrap() as usize)
                        .cloned()
                        .ok_or_else(|| {
                            Error::new(
                                "hetu.invalid_source_ref",
                                "候选引用了不在固定任务中的来源。",
                            )
                        })?,
                );
            }
            let candidate_id = id("candidate");
            let mut record = json!({"candidate_id":candidate_id,"kind":candidate["kind"],"title":candidate["title"],"source_format":candidate["source_format"],"language_tag":task["prompt_language"],"source_refs":sources});
            if let Some(costs) = candidate.get("impact_costs") {
                ensure(
                    task["task_kind"] == "drama_change_impact" && candidate["kind"] == "outline",
                    "invalid_input",
                    "只有剧本改动影响方案可附加费用依据。",
                )?;
                for cost in costs.as_object().unwrap().values() {
                    ensure(
                        candidate["source_ref_indices"].as_array().unwrap().contains(&cost["source_ref_index"]),
                        "hetu.invalid_source_ref",
                        "费用依据须来自此方案引用的固定资料。",
                    )?;
                    let basis = text(cost, "basis")?;
                    ensure(
                        !basis.trim().is_empty() && !basis.contains('\0'),
                        "invalid_input",
                        "请说明费用的估算依据或凭证。",
                    )?;
                }
                record["impact_costs"] = costs.clone();
            }
            if let Some(reference) = working_refs.as_array().unwrap().get(index) {
                record["working_copy_ref"] = reference.clone();
            }
            if candidate["kind"] != "image" {
                ensure(
                    candidate.get("image_category").is_none()
                        && candidate.get("subject_refs").is_none()
                        && candidate.get("image_view").is_none(),
                    "invalid_input",
                    "图片分类和关联仅适用于图片候选。",
                )?;
            }
            if candidate["kind"] == "image" {
                if candidate.get("image_view").is_some() {
                    ensure(
                        candidate["image_category"] == "character"
                            || candidate["image_category"] == "costume",
                        "invalid_input",
                        "人物视图仅适用于人物形象或服装造型。",
                    )?;
                }
                if candidate["image_category"] == "character"
                    || candidate["image_category"] == "costume"
                {
                    let people: Vec<_> = candidate["subject_refs"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|s| {
                            s["kind"] == "entity"
                                && s["entity_ref"]
                                    .as_str()
                                    .is_some_and(|v| v.starts_with("character_"))
                        })
                        .collect();
                    ensure(
                        people.len() == 1,
                        "invalid_input",
                        "人物形象和服装造型须明确关联一个角色；多人情节画面请归入插图。",
                    )?;
                }
                // 关联只能指向本候选已声明的固定来源，不扩大任务读取或编辑权限。
                for subject in candidate["subject_refs"].as_array().into_iter().flatten() {
                    if subject["kind"] == "document" {
                        ensure(
                            sources.contains(subject),
                            "hetu.invalid_source_ref",
                            "图片关联的文档不在固定来源中。",
                        )?;
                    } else {
                        let revision = integer(subject, "blueprint_revision")?;
                        let source = sources
                            .iter()
                            .find(|s| {
                                s["kind"] == "blueprint"
                                    && s["revision"] == revision
                                    && s["work_ref"] == subject["work_ref"]
                                    && s["blueprint_id"] == subject["blueprint_id"]
                            })
                            .ok_or_else(|| {
                                Error::new(
                                    "hetu.invalid_source_ref",
                                    "图片关联的作品及设定修订不在固定来源中。",
                                )
                            })?;
                        let (bp, _) = self.source_blueprint(source)?;
                        let reference = text(subject, "entity_ref")?;
                        ensure(
                            [
                                ("characters", "character_id"),
                                ("locations", "location_id"),
                                ("factions", "faction_id"),
                                ("timeline", "event_id"),
                                ("world", "entry_id"),
                                ("rules", "rule_id"),
                            ]
                            .iter()
                            .any(|(section, key)| {
                                bp[section]
                                    .as_array()
                                    .is_some_and(|a| a.iter().any(|e| e[key] == reference))
                            }),
                            "hetu.invalid_source_ref",
                            "图片关联的对象不在固定设定中。",
                        )?;
                    }
                }
                for key in ["image_category", "image_view", "subject_refs"] {
                    if let Some(value) = candidate.get(key) {
                        record[key] = value.clone();
                    }
                }
                let media = self.image_candidate(&task, candidate)?;
                for (key, value) in media.as_object().unwrap() {
                    record[key] = value.clone();
                }
            } else {
                let (target, content) = if scoped_revision {
                    let source_index = candidate["source_ref_indices"][0].as_u64().unwrap();
                    let (target, content) = revisions.remove(&source_index).unwrap();
                    (Some(target), content)
                } else {
                    (None, self.text_candidate(&task, candidate)?)
                };
                let path = format!("{folder}/candidates/{candidate_id}.txt");
                record["relative_path"] = json!(path);
                record["sha256"] = json!(digest(&content));
                record["size_bytes"] = json!(content.len());
                if candidate.get("patches").is_some() {
                    record["patches"] = candidate["patches"].clone();
                }
                if !self.is_creation_project()
                    && matches!(candidate["kind"].as_str(), Some("text" | "outline"))
                {
                    record["draft_ref"] =
                        self.stage_task_draft(&task, candidate, &content, target, changes)?;
                }
                changes.insert(path, content.into_bytes());
            }
            saved.push(record);
        }
        let mut submission = json!({"schema_version":"1.0.0","submission_id":submission_id,"task_ref":input["task_ref"],"request_sha256":request_sha,"candidates":saved,"complete":input["complete"],"missing_items":input["missing_items"],"provenance":input["provenance"],"received_at":now()});
        if !working_refs.as_array().unwrap().is_empty() {
            submission["working_copy_refs"] = working_refs;
        }
        if !feedback_refs.as_array().unwrap().is_empty() {
            submission["feedback_refs"] = feedback_refs;
        }
        record_schema(&submission, "submission_record")?;
        let raw = bytes(&submission)?;
        let reference = json!({"submission_id":submission_id,"sha256":digest(&raw)});
        changes.insert(format!("{folder}/submissions/{submission_id}.json"), raw);
        state["submission_refs"]
            .as_array_mut()
            .unwrap()
            .push(reference.clone());
        state["state"] = json!(if input["complete"] == true {
            "result_received"
        } else {
            "partial_result"
        });
        let sha = self.stage_task_state(&mut state, Some(&previous), changes)?;
        Ok(
            json!({"submission_ref":reference,"submission":submission,"candidate_refs":candidate_references(&submission,&input["task_ref"]),"expected":{"revision":integer(&state,"revision")?,"sha256":sha},"approval_state":"awaiting_author"}),
        )
    }
    pub(super) fn inspect_task_inbox(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let (task, _, _, _) = self.task_for_reference(&input["task_ref"])?;
        let path = format!(
            "{}/inbox/{}",
            root(text(&task, "task_id")?)?,
            text(input, "file_name")?
        );
        let raw = self.store.read(&path)?;
        ensure(
            input["manifest_sha256"] == digest(&raw),
            "revision_conflict",
            "结果清单尚未完整写入或与预览摘要不一致。",
        )?;
        let mut manifest: Value = serde_json::from_slice(&raw)?;
        manifest["operation_key"] = input["operation_key"].clone();
        schema(&manifest, &definition("submit_input"))?;
        ensure(
            manifest["task_ref"] == input["task_ref"],
            "forbidden",
            "清单不属于当前任务。",
        )?;
        self.submit_creative_result(&manifest, changes)
    }
    pub(super) fn close_creative_task(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (_, _, mut state, previous) = self.task_for_reference(&input["task_ref"])?;
        ensure(
            input["expected"] == json!({"revision":state["revision"],"sha256":previous}),
            "revision_conflict",
            "任务已有新结果，请重新查看后关闭。",
        )?;
        state["state"] = json!("closed");
        state["closed_reason"] = input["reason"].clone();
        let sha = self.stage_task_state(&mut state, Some(&previous), changes)?;
        Ok(
            json!({"state":"closed","expected":{"revision":integer(&state,"revision")?,"sha256":sha}}),
        )
    }
    pub(super) fn mark_task_copied(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let (_, request_sha, mut state, previous) = self.task_for_reference(&input["task_ref"])?;
        ensure(
            input["request_sha256"] == request_sha && state["state"] != "closed",
            "revision_conflict",
            "任务请求已变化或关闭。",
        )?;
        state["copied_at"] = json!(now());
        if state["state"] == "ready" {
            state["state"] = json!("waiting_for_result");
        }
        let sha = self.stage_task_state(&mut state, Some(&previous), changes)?;
        Ok(
            json!({"state":state["state"],"copied_at":state["copied_at"],"expected":{"revision":integer(&state,"revision")?,"sha256":sha}}),
        )
    }
    pub(super) fn get_task_interaction(&self, input: &Value) -> Result<Value> {
        let mut result = self.creative_task_data(input, true)?;
        if input.get("detail").is_none() && bytes(&result)?.len() > 32 * 1024 {
            let mut review = input.clone();
            review["detail"] = json!("review");
            result = self.creative_task_data(&review, true)?;
        }
        result["allowed_actions"] = json!([
            "hetu.interactions.save_selection",
            "hetu.task_feedback.save",
            "hetu.task_feedback.list",
            "hetu.task_context.read"
        ]);
        result["effect"] = json!("preference_only");
        let mut previews = Vec::new();
        if let Some(candidates) = result["submission"]["candidates"].as_array() {
            for candidate in candidates.iter().filter(|item| item["kind"] == "image") {
                // 路径与原字节已经过 read_submission 核验；缩略图不提供任意文件读取。
                let mut file = self
                    .store
                    .managed_media(text(candidate, "relative_path")?)?;
                let mut preview =
                    crate::infrastructure::media::verified_image_preview(&mut file, candidate)?;
                preview["candidate_id"] = candidate["candidate_id"].clone();
                previews.push(preview);
            }
        }
        result["image_previews"] = json!(previews);
        self.task_read_projection(result, input)
    }
    pub(super) fn save_task_selection(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (task, _, mut state, previous) = self.task_for_reference(&input["task_ref"])?;
        ensure(
            state["state"] != "closed"
                && input["expected"] == json!({"revision":state["revision"],"sha256":previous}),
            "revision_conflict",
            "任务已变化或关闭，请重新比较。",
        )?;
        if let Some(sources) = self.impact_document_status(&task)? {
            ensure(
                input["candidate_refs"].as_array().unwrap().len() <= 1,
                "invalid_input",
                "请选择一个方案。",
            )?;
            ensure(
                sources.iter().all(|source| source["status"] == "current"),
                "revision_conflict",
                "剧本依据已有变化或无法读取，请重新核对后选择。",
            )?;
        }
        let mut seen = BTreeSet::new();
        for reference in input["candidate_refs"].as_array().unwrap() {
            ensure(
                reference["task_ref"] == input["task_ref"] && seen.insert(reference.to_string()),
                "forbidden",
                "局部选择只能引用本任务的不同候选。",
            )?;
            self.task_candidate(reference)?;
        }
        let decision_id = id("decision");
        let decision = json!({"schema_version":"1.0.0","decision_id":decision_id,"task_ref":input["task_ref"],"candidate_refs":input["candidate_refs"],"comment":input["comment"],"actor_ref":self.actor(),"effect":"preference_only","previous_decision_ref":state["last_decision_ref"],"created_at":now()});
        record_schema(&decision, "decision_record")?;
        let raw = bytes(&decision)?;
        let reference = json!({"decision_id":decision_id,"sha256":digest(&raw)});
        changes.insert(
            format!(
                "{}/decisions/{decision_id}.json",
                root(text(&task, "task_id")?)?
            ),
            raw,
        );
        state["last_decision_ref"] = reference.clone();
        let sha = self.stage_task_state(&mut state, Some(&previous), changes)?;
        Ok(
            json!({"decision":decision,"decision_ref":reference,"expected":{"revision":integer(&state,"revision")?,"sha256":sha},"effect":"preference_only"}),
        )
    }

    pub(super) fn impact_document_status(&self, request: &Value) -> Result<Option<Vec<Value>>> {
        if request["task_kind"] != "drama_change_impact" {
            return Ok(None);
        }
        let mut sources = Vec::new();
        for (index, reference) in request["input_refs"].as_array().unwrap().iter().enumerate() {
            if reference["kind"] != "document" {
                continue;
            }
            let document_id = text(reference, "document_id")?;
            let status = match self.document(document_id) {
                Ok(document) if document["current_revision_id"] == reference["revision_id"] => "current",
                Ok(_) => "changed",
                Err(_) => "unavailable",
            };
            sources.push(json!({"source_index":index,"status":status}));
        }
        Ok(Some(sources))
    }
}
