//! Agent 准备固定领域变更；作者在会话或桌面决定，执行不提升调用方身份。
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};

pub(super) const PROPOSABLE: &[&str] = &[
    "hetu.work_links.create",
    "hetu.work_links.update_source",
    "hetu.work_links.set_archived",
    "hetu.video.projects.create",
    "hetu.video.projects.update",
    "hetu.video.episodes.create",
    "hetu.video.episodes.update",
    "hetu.video.episodes.reorder",
    "hetu.video.media.save",
    "hetu.video.feedback.save",
    "hetu.video.decisions.save",
    "hetu.novels.initialize",
    "hetu.novels.update",
    "hetu.novels.save_structure",
    "hetu.documents.create",
    "hetu.outlines.save",
    "hetu.blueprints.save",
    "hetu.blueprints.initialize",
    "hetu.blueprints.lock",
    "hetu.blueprints.unlock",
    "hetu.documents.save",
    "hetu.documents.rename",
    "hetu.documents.duplicate",
    "hetu.documents.move_range",
    "hetu.documents.move_to_new",
    "hetu.documents.restore_move",
    "hetu.work_changes.apply",
    "hetu.work_changes.restore",
    "hetu.work_changes.methods.save",
    "hetu.work_changes.methods.record_use",
    "hetu.documents.validate",
    "hetu.documents.finalize",
    "hetu.documents.withdraw_finalization",
    "hetu.drafts.submit_current",
    "hetu.drafts.adopt",
    "hetu.reviews.begin",
    "hetu.reviews.decide",
    "hetu.resources.adopt",
    "hetu.resources.create",
    "hetu.resources.update",
    "hetu.resources.archive",
    "hetu.findings.disposition",
    "hetu.covers.select",
    "hetu.drama.projects.create",
    "hetu.drama.projects.update",
    "hetu.drama.projects.attach",
    "hetu.drama.episodes.create",
    "hetu.drama.episodes.update",
    "hetu.drama.episodes.reorder",
    "hetu.creative_tasks.prepare",
    "hetu.image_tasks.prepare",
    "hetu.plot.correct",
    "hetu.drama.edit_skeleton",
    "hetu.drama.create_script",
    "hetu.assets.update",
    "hetu.cues.save",
    "hetu.resource_usages.save",
    "hetu.documents.import",
    "hetu.documents.import_batch",
    "hetu.assets.import",
    "hetu.assets.upload_begin",
    "hetu.documents.export",
    "hetu.bundles.export",
    "hetu.git.init",
    "hetu.git.branch_create",
    "hetu.git.branch_switch",
    "hetu.git.merge",
    "hetu.git.remote_save",
    "hetu.git.fetch",
    "hetu.git.push",
    "hetu.git.pull",
];

fn proposal_path(input: &Value) -> Result<String> {
    Ok(format!(
        ".hetu/agent-proposals/{}.json",
        checked_id(text(input, "proposal_id")?, "proposal")?
    ))
}
fn stamp(store: &Store, path: &str) -> Result<Value> {
    Ok(if store.exists(path)? {
        json!(digest(store.read(path)?))
    } else {
        Value::Null
    })
}

impl Kernel {
    /// 私有作者宿主只解析当前方案所要求的外部作品。
    pub fn author_review_targets(&self, work: &Value, reference: &Value) -> Result<Vec<Value>> {
        ensure(self.is_author(), "forbidden", "跨工作区审阅只允许可信作者宿主。")?;
        ensure(reference["proposal_sha256"].is_string(), "invalid_input", "请提供固定方案摘要。")?;
        let _lock = self.store.read_lock()?;
        self.work_record(work, None)?;
        let (proposal, _) = self.read_proposal(reference)?;
        let fixed = &proposal["fixed"];
        let owner = if fixed["action"] == "hetu.work_changes.methods.save" {
            &fixed["input"]["transform"]["work_ref"]
        } else {
            &fixed["input"]["work_ref"]
        };
        ensure(owner == work, "forbidden", "方案不属于当前作品。")?;
        let mut targets = Self::impact_target_works(&fixed["work_change_review"]["impact"]);
        for reference in Self::method_use_related_works(fixed)? {
            if !targets.contains(reference) {
                targets.push(reference.clone());
            }
        }
        targets.retain(|reference| reference["workspace_id"] != self.scope());
        Ok(targets)
    }

    fn open_author_review_targets(
        &self, work: &Value, proposal: &Value, registrations: &[Value],
    ) -> Result<Vec<Self>> {
        let targets = self.author_review_targets(work, proposal)?;
        Self::open_registered_author_targets(&targets, registrations)
    }

    pub(super) fn open_registered_author_targets(
        targets: &[Value], registrations: &[Value],
    ) -> Result<Vec<Self>> {
        ensure(targets.len() == registrations.len() && targets.len() <= 8,
            "forbidden", "请提供所选作品的确切创作库登记。")?;
        targets.iter().map(|target| {
            let registration = registrations.iter().find(|row| row["work_ref"] == *target)
                .ok_or_else(|| Error::new("forbidden", "登记作品不属于当前读取范围。"))?;
            let mut source = Self::open(json!({
                "mode":"author","workspace_path":text(registration, "workspace_path")?,
            }))?;
            source.execution_work = Some(target.clone());
            {
                let _lock = source.store.read_lock()?;
                source.work_record(target, None)?;
            }
            Ok(source)
        }).collect()
    }

    pub fn author_review_request(
        &mut self, work: &Value, proposal: &Value, request: Value, registrations: &[Value],
    ) -> Result<Value> {
        let action = text(&request, "action")?;
        let input = &request["input"];
        ensure(
            match action {
                "hetu.agent_operations.get" | "hetu.agent_operations.decide" =>
                    input["proposal_id"] == proposal["proposal_id"]
                        && input["proposal_sha256"] == proposal["proposal_sha256"],
                "hetu.operations.get" => input["action"] == "hetu.agent_operations.decide"
                    && input["key"].is_string() && input.as_object().is_some_and(|fields| fields.len() == 2),
                _ => false,
            },
            "forbidden", "该请求不属于所选方案的作者审阅。",
        )?;
        let owners = self.open_author_review_targets(work, proposal, registrations)?;
        self.external_impact_owners = owners;
        let result = self.request(request);
        self.external_impact_owners.clear();
        if result["action"] == "hetu.operations.get" && result["status"] == "succeeded" {
            let original = &result["data"]["original_result"]["data"];
            ensure(original["proposal_id"] == proposal["proposal_id"]
                && original["proposal_sha256"] == proposal["proposal_sha256"],
                "forbidden", "原决定回执不属于所选方案。")?;
        }
        Ok(result)
    }

    pub fn open_author_review_media(
        &mut self, work: &Value, input: &Value, registrations: &[Value],
    ) -> Result<(AssetMedia, Value)> {
        ensure(input["source"]["impact_media"].is_object(), "invalid_input", "请提供固定视频区间。")?;
        let owners = self.open_author_review_targets(work, input, registrations)?;
        self.external_impact_owners = owners;
        let result = (|| {
            let response = self.request(json!({"action":"hetu.agent_operations.get",
                "contract_revision":"1","input":input}));
            ensure(response["status"] == "succeeded", "forbidden",
                response["error"]["message"].as_str().unwrap_or("此方案的固定媒体无法读取。"))?;
            let evidence = &response["data"]["evidence"];
            let mut asset = evidence["asset_ref"].clone();
            asset["work_ref"] = evidence["work_ref"].clone();
            let reader = self.impact_owner(&asset["work_ref"])?.open_asset_media(&asset)?;
            Ok((reader, evidence.clone()))
        })();
        self.external_impact_owners.clear();
        result
    }

    pub(crate) fn proposal_source_works<'a>(action: &str, input: &'a Value) -> Option<(&'a Value, &'a Value)> {
        match action {
            "hetu.work_links.create" | "hetu.work_links.update_source" =>
                Some((&input["source_ref"]["work_ref"], &input["target_ref"]["work_ref"])),
            "hetu.video.media.save" if input["script_scene"].is_object() =>
                Some((&input["script_scene"]["work_ref"], &input["work_ref"])),
            _ => None,
        }
    }

    pub(super) fn lock_proposal_source(
        &self, action: &str, input: &Value, changes: &Changes,
    ) -> Result<Option<crate::infrastructure::store::Lock>> {
        use crate::collaboration::authoring::lock_proposal_source_grant;
        if action == "hetu.agent_operations.prepare" {
            return self.resolved_proposal_source.as_ref().map(|(_, grant)| {
                let (source, _) = Self::proposal_source_works(text(input, "action")?, &input["input"])
                    .ok_or_else(|| Error::new("hetu.integrity_failure", "固定方案缺少来源作品。"))?;
                lock_proposal_source_grant(
                    self.management_grant.as_ref().unwrap_or(&Value::Null),
                    grant, source,
                )
            }).transpose();
        }
        if action == "hetu.agent_operations.execute"
            || matches!(action, "hetu.agent_operations.decide" | "hetu.agent_operations.record_decision")
                && input["decision"] == "approve"
        {
            let path = proposal_path(input)?;
            if changes.contains_key(&path.replace(".json", ".state.json")) {
                // dispatch 已核验方案摘要。此时仍持有目标写锁。
                let proposal = self.store.json(&path)?;
                let fixed = &proposal["fixed"];
                if let Some(grant) = fixed.get("source_link_grant") {
                    let (source, _) = Self::proposal_source_works(text(fixed, "action")?, &fixed["input"])
                        .ok_or_else(|| Error::new("hetu.integrity_failure", "固定方案缺少来源作品。"))?;
                    ensure(self.management_grant.as_ref().is_none_or(|binding| *binding == fixed["management_binding"]),
                        "forbidden", "固定来源方案须沿原目标授权接续。")?;
                    return Ok(Some(lock_proposal_source_grant(
                        &fixed["management_binding"], grant, source,
                    )?));
                }
            }
        }
        Ok(None)
    }

    pub(super) fn work_change_revision_parent(
        &self, work: &Value, revises: &Value,
    ) -> Result<(Value, Option<Value>)> {
        ensure(
            !text(revises, "note")?.trim().is_empty(),
            "invalid_input",
            "请填写本次调整意见。",
        )?;
        let (proposal, _) = self.read_proposal(revises)?;
        ensure(
            proposal["fixed"]["action"] == "hetu.work_changes.apply"
                && proposal["fixed"]["input"]["work_ref"] == *work,
            "forbidden",
            "原整组方案须属于当前作品。",
        )?;
        let clip = revises.get("video_clip").map(|selector| {
            self.read_work_change_plugin_comparison(
                work, &proposal["fixed"]["work_change_review"]["plugin_changes"], selector, false,
            ).map(|result| result["clip"].clone())
        }).transpose()?;
        Ok((proposal["fixed"]["summary"].clone(), clip))
    }

    fn proposal_baseline(&self, action: &str, input: &Value) -> Result<Value> {
        let mut baseline = json!({"config":self.config_sha,"blueprint":stamp(&self.store,"shared/blueprint.json")?,
            "novel":stamp(&self.store,".hetu/novel-head.json")?});
        let reference = if input["work_ref"].is_object() {
            &input["work_ref"]
        } else if action == "hetu.work_changes.methods.save" {
            &input["transform"]["work_ref"]
        } else if matches!(action, "hetu.documents.export" | "hetu.bundles.export") {
            &input["preview"]["request"]["work_ref"]
        } else if action.starts_with("hetu.work_links.") {
            &input["target_ref"]["work_ref"]
        } else {
            &Value::Null
        };
        if reference.is_object() {
            let record = self.work_record(reference, None)?;
            baseline["work"] = self.work_revision_ref(reference, &record)?;
            if reference["kind"] != "novel" {
                // 对象自身设定不依赖同根小说；实际读写的来源另由固定文件基线核验。
                baseline["blueprint"] = Value::Null;
                baseline["novel"] = Value::Null;
            }
            if action.starts_with("hetu.work_links.") {
                baseline["work_links"] = json!(self.work_link_set_digest(reference)?);
            }
            let method_action = matches!(action, "hetu.work_changes.methods.save" | "hetu.work_changes.methods.record_use");
            let work_change_input = if method_action {
                &input["transform"]
            } else {
                input
            };
            if (action == "hetu.work_changes.apply" || method_action)
                && work_change_input["baseline"].is_object()
            {
                baseline["work_change"] =
                    self.manuscript_baseline(reference, &work_change_input["baseline"]["selection"])?["baseline"]
                        ["sha256"]
                        .clone();
            }
            if action == "hetu.work_changes.methods.record_use"
                && let Some(professional) = input.get("professional")
            {
                baseline["professional_preview"] =
                    self.preview_work_change(&professional["change_input"])?["preview"]["preview_sha256"].clone();
            }
            if action == "hetu.work_changes.apply"
                && let Some(calculation) = input.get("professional_calculation")
            {
                baseline["calculation_baseline"] =
                    self.manuscript_baseline(reference, &calculation["transform"]["baseline"]["selection"])?
                        ["baseline"]["sha256"].clone();
            }
            if action == "hetu.work_changes.apply" && input.get("professional_calculations").is_some() {
                let digests = Self::professional_calculation_proofs(input).iter().map(|proof| {
                    Ok(self.manuscript_baseline(reference, &proof["transform"]["baseline"]["selection"])?["baseline"]["sha256"].clone())
                }).collect::<Result<Vec<_>>>()?;
                baseline["calculation_baselines"] = json!(digests);
            }
            if action == "hetu.work_changes.apply"
                && input["structure"]["episodes"].as_array().is_some_and(|rows| {
                    rows.iter().any(|row| row.get("new_episode").is_some())
                })
            {
                let episodes = self.fixed_episode_directory(reference, &record)?;
                baseline["episode_directory_sha256"] =
                    json!(digest(serde_json_canonicalizer::to_vec(&episodes)?));
            }
        }
        Ok(baseline)
    }
    pub(super) fn read_proposal(&self, input: &Value) -> Result<(Value, Value)> {
        let path = proposal_path(input)?;
        let proposal = self.store.json(&path)?;
        let mut contract: Value = serde_json::from_str(include_str!(
            "../../../contracts/schemas/agent-operation.schema.json"
        ))?;
        contract["$ref"] = json!("#/$defs/proposal");
        contract["$defs"]["work_change_resource"] = super::work_changes::plugin_change_resource();
        schema(&proposal, &contract)?;
        ensure(
            proposal["scope_id"] == self.scope() && proposal["proposal_id"] == input["proposal_id"],
            "forbidden",
            "操作方案不属于当前作品。",
        )?;
        ensure(
            PROPOSABLE.contains(&text(&proposal["fixed"], "action")?),
            "hetu.integrity_failure",
            "方案中的动作不属于可执行管理范围。",
        )?;
        let fixed = &proposal["fixed"];
        self.check_work_access(text(fixed, "action")?, &fixed["input"])?;
        ensure(
            fixed["effect"] == "deferred"
                || fixed["writes"]
                    .as_object()
                    .is_some_and(|items| !items.is_empty()),
            "hetu.integrity_failure",
            "方案缺少固定变更。",
        )?;
        if fixed["action"] == "hetu.creative_tasks.prepare"
            || fixed["action"] == "hetu.image_tasks.prepare"
        {
            if let Some(binding) = &self.management_grant {
                let client = text(binding, "client_adapter")?;
                ensure(
                    fixed["input"]["client_adapter"]
                        == if client == "generic" { "other" } else { client },
                    "forbidden",
                    "方案任务属于其他客户端。",
                )?;
            }
        }
        let writes = fixed["writes"]
            .as_object()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "方案写入记录无效。"))?;
        let before = fixed["before_files"]
            .as_object()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "方案基线记录无效。"))?;
        let binary = fixed.get("binary_writes").and_then(Value::as_object);
        let all_keys = writes
            .keys()
            .chain(binary.into_iter().flat_map(|m| m.keys()))
            .collect::<std::collections::BTreeSet<_>>();
        ensure(
            all_keys == before.keys().collect()
                && all_keys.len() == writes.len() + binary.map_or(0, |m| m.len()),
            "hetu.integrity_failure",
            "每个管理变更必须有唯一对应基线。",
        )?;
        let mut total = writes
            .values()
            .map(|v| v.as_str().map_or(0, str::len))
            .sum::<usize>();
        for value in binary.into_iter().flat_map(|m| m.values()) {
            total = total.saturating_add(
                STANDARD
                    .decode(value.as_str().unwrap_or(""))
                    .map_err(|_| Error::new("hetu.integrity_failure", "方案原文件编码无效。"))?
                    .len(),
            );
        }
        ensure(
            total <= 8 * 1024 * 1024,
            "hetu.integrity_failure",
            "管理变更超过大小上限。",
        )?;
        let sha = digest(serde_json_canonicalizer::to_vec(&proposal["fixed"])?);
        ensure(
            proposal["sha256"] == sha,
            "hetu.integrity_failure",
            "操作方案摘要不一致。",
        )?;
        if let Some(expected) = input.get("proposal_sha256") {
            ensure(
                *expected == sha,
                "hetu.stale_evidence",
                "操作方案与确认的版本不一致。",
            )?;
        }
        let state = self.store.json(&path.replace(".json", ".state.json"))?;
        contract["$ref"] = json!("#/$defs/decision_record");
        schema(&state, &contract)?;
        if state["conversation_decision"].is_object() && !self.has_workspace_authority() {
            ensure(
                self.management_grant.as_ref()
                    == Some(&state["conversation_decision"]["management_binding"]),
                "forbidden",
                "会话决定只允许原客户端与原管理授权接续，撤权重授不恢复旧决定。",
            )?;
        }
        ensure(
            state["proposal_sha256"] == sha,
            "hetu.integrity_failure",
            "操作方案与审核记录不一致。",
        )?;
        ensure(
            state["state"] == "pending"
                || (state["decided_by"].is_string() && state["decided_at"].is_string()),
            "hetu.integrity_failure",
            "方案缺少作者决定记录。",
        )?;
        ensure(
            state["state"] != "executed"
                || (state["executed_by"].is_string()
                    && state["executed_at"].is_string()
                    && (fixed["effect"] == "deferred" || state["result"] == fixed["preview"])),
            "hetu.integrity_failure",
            "方案执行记录不完整。",
        )?;
        Ok((proposal, state))
    }
    pub(super) fn proposal_view(&self, proposal: &Value, state: &Value) -> Result<Value> {
        let fixed = &proposal["fixed"];
        let impact_requires_authorization = fixed["work_change_review"].get("impact").is_some()
            && !self.can_read_fixed_impact(&fixed["work_change_review"]["impact"])?;
        let usage_requires_authorization = !self.can_read_impact_works(Self::method_use_related_works(fixed)?)?;
        let mut current = !impact_requires_authorization && !usage_requires_authorization;
        let mut plugin_blocker = None;
        for (path, expected) in fixed["before_files"].as_object().unwrap() {
            current &= *expected == stamp(&self.store, path)?;
        }
        if current {
            let checked = (|| -> Result<bool> {
                let action = text(fixed, "action")?;
                let arguments = &fixed["input"];
                if fixed["baseline"] != self.proposal_baseline(action, arguments)? {
                    return Ok(false);
                }
                if state["state"] != "executed" {
                    if action == "hetu.work_changes.restore" {
                        self.preview_work_change_restore(arguments)?;
                    } else if let Some(references) = arguments["plugin_candidates"].as_array() {
                        self.pending_plugin_work_changes(&arguments["work_ref"], references)?;
                    }
                }
                Ok(true)
            })();
            match checked {
                Ok(unchanged) => current = unchanged,
                Err(error) if error.code == "hetu.plugin_operation_failed" => {
                    current = false;
                    plugin_blocker = Some(json!({"code":error.code,"message":error.message}));
                }
                Err(error) if matches!(error.code, "not_found" | "revision_conflict"
                    | "hetu.stale_evidence" | "hetu.capability_unavailable") => current = false,
                Err(error) => return Err(error),
            }
        }
        let mut view = json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["sha256"],
            "action":fixed["action"],"summary":fixed["summary"],"created_at":fixed["created_at"],
            "expires_at":fixed["expires_at"],"input":fixed["input"],"preview":fixed["preview"],
            "changes":fixed["review_changes"],"state":state["state"],"state_revision":state["revision"],
            "is_expired":time::OffsetDateTime::now_utc().unix_timestamp() >= integer(fixed, "expires_at")? as i64,
            "is_current":current,"result":state.get("result").cloned().unwrap_or(Value::Null),
            "import_authorization_ref":state.get("import_authorization_ref").cloned().unwrap_or(Value::Null),
            "conversation_decision":state.get("conversation_decision").cloned().unwrap_or(Value::Null)});
        if let Some(blocker) = plugin_blocker {
            view["plugin_blocker"] = blocker;
        }
        if let Some(decision) = state.get("review_decision") {
            view["review_decision"] = decision.clone();
        }
        if let Some(review) = fixed.get("work_change_review") {
            view["work_change_review"] = review.clone();
            if impact_requires_authorization {
                view["work_change_review"].as_object_mut().unwrap().remove("impact");
                view["work_change_review"]["impact_requires_authorization"] = json!(true);
                if fixed["action"] == "hetu.work_changes.methods.save" {
                    view["input"] = json!({"work_ref":fixed["input"]["transform"]["work_ref"]});
                    view["preview"] = Value::Null;
                    view["result"] = Value::Null;
                    view["work_change_review"] = json!({"impact_requires_authorization":true});
                }
                for pointer in ["/input/baseline/selection", "/work_change_review/baseline/selection"] {
                    if let Some(selection) = view.pointer_mut(pointer).and_then(Value::as_object_mut) {
                        selection.remove("impact");
                    }
                }
                view["input"].as_object_mut().unwrap().remove("professional_calculation");
                view["input"].as_object_mut().unwrap().remove("professional_calculations");
            }
        }
        if let Some(revises) = fixed.get("revises") {
            view["revises"] = revises.clone();
        }
        if usage_requires_authorization {
            view["input"] = json!({"work_ref":fixed["input"]["work_ref"]});
            view["preview"] = Value::Null;
            view["result"] = Value::Null;
            view["work_change_review"] = json!({"impact_requires_authorization":true});
        }
        Ok(view)
    }
    pub(super) fn dispatch_agent_operations(
        &self,
        action: &str,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        ensure(
            self.task_id.is_none()
                && (self.management_grant.is_none()
                    || self
                        .management_grant
                        .as_ref()
                        .is_some_and(|v| v["kind"] == "workspace")),
            "forbidden",
            "作品管理方案不能借用创作任务或有限新建授权。",
        )?;
        match action {
            "hetu.agent_operations.catalog" => {
                let actions = catalog::select(false, None, |a| PROPOSABLE.contains(&a["name"].as_str().unwrap_or("")));
                let mut page = crate::machine::catalog_page(&actions, input)?;
                if input["include_schema"] == true {
                    for item in page["actions"].as_array_mut().unwrap() {
                        *item = catalog::descriptor(item["name"].as_str().unwrap()).unwrap().clone();
                        if let Some(reference)=self.granted_work()? {
                            let schema=&mut item["input_schema"];
                            if schema["properties"]["work_ref"].is_object() {
                                schema["properties"]["work_ref"]["const"]=reference;
                                let required=schema.as_object_mut().unwrap().entry("required").or_insert_with(||json!([])).as_array_mut().unwrap();
                                if !required.iter().any(|field|field=="work_ref") {required.push(json!("work_ref"));}
                            }
                        }
                    }
                }
                page["schema_lookup"]["action"]=json!("hetu.agent_operations.catalog");
                for (key,value) in [("prepare","hetu.agent_operations.prepare"),
                    ("record_decision","hetu.agent_operations.record_decision"),("execute","hetu.agent_operations.execute"),
                    ("recover","hetu.operations.get"),("scope","exact_management_ref"),("confirmation_channel","agent_conversation")] {
                    page[key]=json!(value);
                }
                page["author_identity"]=json!(false);
                Ok(page)
            }
            "hetu.agent_operations.prepare" => {
                let target = text(input, "action")?;
                ensure(
                    PROPOSABLE.contains(&target),
                    "hetu.capability_unavailable",
                    "此动作未开放固定方案，请发现对应领域的机器合同。",
                )?;
                let arguments = &input["input"];
                validate_action_input(target, arguments)?;
                self.check_work_access(target, arguments)?;
                if let Some(revises) = input.get("revises") {
                    ensure(target == "hetu.work_changes.apply", "invalid_input", "请选择整组作品改动。")?;
                    self.work_change_revision_parent(&arguments["work_ref"], revises)?;
                }
                if target == "hetu.covers.select" {
                    ensure(
                        arguments["source"]["kind"] == "asset",
                        "forbidden",
                        "机器封面选用须先将图片导入为本作品固定素材，不允许文件路径或未受管图片。",
                    )?;
                }
                if target == "hetu.documents.import_batch" {
                    for item in arguments["items"].as_array().unwrap() {
                        let source = &item["source"];
                        ensure(
                            source.get("inline_source").is_some()
                                && source.get("file_path").is_none(),
                            "forbidden",
                            "批量导入须固定每份 inline_source 内容，不能读取本机路径。",
                        )?;
                    }
                }
                if matches!(target, "hetu.documents.import" | "hetu.assets.import") {
                    let source = if target == "hetu.documents.import" {
                        &arguments["preview"]["request"]
                    } else {
                        arguments
                    };
                    ensure(
                        (source.get("inline_source").is_some()
                            || target == "hetu.assets.import" && source.get("staged_source").is_some())
                            && source.get("file_path").is_none(),
                        "forbidden",
                        "导入方案需要固定文件内容或已验证的媒体暂存。",
                    )?;
                }
                if matches!(
                    target,
                    "hetu.creative_tasks.prepare" | "hetu.image_tasks.prepare"
                ) {
                    if let Some(binding) = &self.management_grant {
                        let client = text(binding, "client_adapter")?;
                        ensure(
                            arguments["client_adapter"]
                                == if client == "generic" { "other" } else { client },
                            "forbidden",
                            "不能替其他客户端准备任务。",
                        )?;
                    }
                }
                ensure(
                    !matches!(target, "hetu.documents.create") || arguments["content"] == "",
                    "forbidden",
                    "新建管理方案只建立空文档，正文通过参考稿交付。",
                )?;
                let mut staged = Changes::new();
                let mut method_use_related_works = Vec::new();
                let mut work_change_review = if target == "hetu.work_changes.apply" {
                    Some(self.preview_work_change(arguments)?["preview"].clone())
                } else {
                    None
                };
                // 只对有界、确定性的本地领域事务作预演，不调用网络或交付引擎。
                let deferred = target.starts_with("hetu.git.")
                    || matches!(
                        target,
                        "hetu.assets.import" | "hetu.documents.export" | "hetu.bundles.export"
                    );
                let preview = if target == "hetu.work_changes.methods.save" {
                    let (saved, review) = self.save_work_change_method(arguments, &mut staged)?;
                    work_change_review = Some(review);
                    saved
                } else if target == "hetu.work_changes.methods.record_use" {
                    let (recorded, related_works, review) = self.record_work_change_method_use(arguments, &mut staged)?;
                    method_use_related_works = related_works;
                    work_change_review = review;
                    recorded
                } else if target == "hetu.work_changes.restore" {
                    let (result, review) = self.prepare_work_change_restore(arguments, &mut staged)?;
                    work_change_review = Some(review);
                    result
                } else if deferred {
                    self.preview_proposal_effect(target, arguments)?
                } else {
                    self.dispatch(target, arguments, &mut staged)?
                };
                ensure(
                    deferred || !staged.is_empty(),
                    "invalid_input",
                    "操作没有可审阅的变更。",
                )?;
                ensure(
                    staged.values().map(Vec::len).sum::<usize>() <= 8 * 1024 * 1024,
                    "hetu.budget_exceeded",
                    "单项方案超过大小上限。",
                )?;
                let mut before = serde_json::Map::new();
                let mut writes = serde_json::Map::new();
                let mut binary = serde_json::Map::new();
                let mut review = Vec::new();
                for (path, data) in staged {
                    before.insert(path.clone(), stamp(&self.store, &path)?);
                    let after = match String::from_utf8(data) {
                        Ok(text) => text,
                        Err(error) => {
                            binary.insert(path, json!(STANDARD.encode(error.into_bytes())));
                            continue;
                        }
                    };
                    if work_change_review.is_none() && !path.starts_with(".hetu/") {
                        let previous = if self.store.exists(&path)? {
                            Some(String::from_utf8(self.store.read(&path)?).map_err(|_| {
                                Error::new("hetu.integrity_failure", "原文件不是文本。")
                            })?)
                        } else {
                            None
                        };
                        review.push(json!({"path":path,"before":previous,"after":after}));
                    }
                    writes.insert(path, json!(after));
                }
                let proposal_id = id("proposal");
                let mut fixed = json!({"action":target,"input":arguments,"summary":input["summary"],"created_at":now(),
                    "expires_at":time::OffsetDateTime::now_utc().unix_timestamp()+86400,
                    "baseline":self.proposal_baseline(target, arguments)?,"before_files":before,"writes":writes,"binary_writes":binary,"preview":preview,"review_changes":review});
                if let Some(binding) = &self.management_grant {
                    fixed["management_binding"] = binding.clone();
                }
                if let Some((_, grant)) = &self.resolved_proposal_source {
                    fixed["source_link_grant"] = grant.clone();
                }
                if let Some(review) = work_change_review {
                    fixed["work_change_review"] = review;
                }
                if !method_use_related_works.is_empty() {
                    fixed["method_use_related_works"] = json!(method_use_related_works);
                }
                if let Some(revises) = input.get("revises") {
                    fixed["revises"] = revises.clone();
                }
                if deferred {
                    fixed["effect"] = json!("deferred");
                }
                let sha = digest(serde_json_canonicalizer::to_vec(&fixed)?);
                let proposal = json!({"schema_version":"1.0.0","scope_id":self.scope(),"proposal_id":proposal_id,"sha256":sha,"fixed":fixed,"prepared_by":self.actor()});
                let state = json!({"proposal_sha256":sha,"state":"pending","revision":1});
                let view = self.proposal_view(&proposal, &state)?;
                ensure(
                    bytes(&view)?.len() <= 7 * 1024 * 1024,
                    "hetu.budget_exceeded",
                    "方案超过审阅传输预算，请缩小或拆分导入文件。",
                )?;
                self.store.directory(".hetu/agent-proposals")?;
                let path = format!(".hetu/agent-proposals/{proposal_id}.json");
                changes.insert(path.replace(".json", ".state.json"), bytes(&state)?);
                changes.insert(path, bytes(&proposal)?);
                Ok(view)
            }
            "hetu.agent_operations.list" => {
                let mut proposals = Vec::new();
                if !self
                    .store
                    .entries(".hetu")?
                    .iter()
                    .any(|name| name == "agent-proposals")
                {
                    return self.record_page(input, proposals, "proposals");
                }
                for name in self.store.entries(".hetu/agent-proposals")? {
                    if !name.ends_with(".state.json") && name.ends_with(".json") {
                        let key = name.trim_end_matches(".json");
                        let (proposal, state) = match self
                            .read_proposal(&json!({"proposal_id":key}))
                        {
                            Err(error)
                                if self.granted_work()?.is_some() && error.code == "forbidden" =>
                            {
                                continue;
                            }
                            result => result?,
                        };
                        let mut value = self.proposal_view(&proposal, &state)?;
                        // 列表不重复传输全文；详情按确切方案读取。
                        value.as_object_mut().unwrap().remove("changes");
                        value.as_object_mut().unwrap().remove("preview");
                        value.as_object_mut().unwrap().remove("work_change_review");
                        value.as_object_mut().unwrap().remove("input");
                        value.as_object_mut().unwrap().remove("revises");
                        proposals.push(value);
                    }
                }
                proposals.sort_by(|a, b| b["created_at"].as_str().cmp(&a["created_at"].as_str()));
                self.record_page(input, proposals, "proposals")
            }
            "hetu.agent_operations.get" => {
                let (proposal, state) = self.read_proposal(input)?;
                if let Some(source) = input.get("source") {
                    self.work_change_proposal_source(&proposal, source)
                } else {
                    self.proposal_view(&proposal, &state)
                }
            }
            "hetu.agent_operations.decide"
            | "hetu.agent_operations.record_decision"
            | "hetu.agent_operations.execute" => {
                let (proposal, mut state) = self.read_proposal(input)?;
                self.require_method_use_access(Self::method_use_related_works(&proposal["fixed"])?)?;
                if let Some(impact) = proposal["fixed"]["work_change_review"].get("impact") {
                    self.require_impact_receipt_access(impact)?;
                }
                let view = self.proposal_view(&proposal, &state)?;
                if action.ends_with(".decide") || action.ends_with(".record_decision") {
                    if action.ends_with(".record_decision") {
                        ensure(
                            !text(input, "authorization_note")?.trim().is_empty()
                                && (self.workspace_execution || self.management_grant.as_ref().is_some_and(|binding| {
                                    proposal["fixed"]["management_binding"] == *binding
                                })),
                            "forbidden",
                            "会话决定须记录真实用户指令，并使用准备该固定方案的原客户端与授权修订。",
                        )?;
                        state["conversation_decision"] = json!({"confirmation_channel":"agent_conversation","authorization_note":input["authorization_note"],"management_binding":self.management_grant,"proposal_sha256":proposal["sha256"],"decision":input["decision"],"recorded_by":self.actor(),"recorded_at":now()});
                    } else {
                        ensure(
                            self.has_workspace_authority(),
                            "forbidden",
                            "作者通道只接受可信本机决定；Agent 使用固定会话决定合同。",
                        )?;
                    }
                    ensure(
                        state["state"] != "executed" && state["state"] != "executing",
                        "revision_conflict",
                        "已执行的方案保留历史，不可修改决定。",
                    )?;
                    ensure(
                        input["expected_state_revision"] == state["revision"],
                        "revision_conflict",
                        "方案审核状态已有变化。",
                    )?;
                    if input["decision"] == "approve" {
                        ensure(
                            view["is_expired"] == false,
                            "forbidden",
                            "方案已过期，请重新准备。",
                        )?;
                        if let Some(message) = view["plugin_blocker"]["message"].as_str() {
                            return Err(Error::new("hetu.plugin_operation_failed", message));
                        }
                        ensure(
                            view["is_current"] == true,
                            "revision_conflict",
                            "作品已有更新，请让 Agent 重新准备方案。",
                        )?;
                    }
                    state["state"] = json!(if input["decision"] == "approve" {
                        "approved"
                    } else {
                        "rejected"
                    });
                    state["decided_by"] = json!(self.actor());
                    state["decided_at"] = json!(now());
                    let channel = if action.ends_with(".record_decision") {
                        "agent_conversation"
                    } else {
                        "author_workbench"
                    };
                    state["review_decision"] = json!({
                        "channel": channel,
                        "decision": input["decision"],
                        "recorded_at": state["decided_at"]
                    });
                } else {
                    if state["state"] == "executed" {
                        return self.proposal_view(&proposal, &state);
                    }
                    if self.workspace_execution && state["state"] == "pending" {
                        state["state"] = json!("approved"); state["decided_by"] = json!(self.actor()); state["decided_at"] = json!(now());
                    }
                    if input.get("import_authorization_ref").is_some() {
                        ensure(
                            state["state"] == "pending" || state["state"] == "approved",
                            "forbidden",
                            "方案已拒绝，不能沿导入授权执行。",
                        )?;
                        let reference =
                            self.stage_import_authorized_execution(input, &proposal, changes)?;
                        state["state"] = json!("approved");
                        state["decided_by"] = json!(self.actor());
                        state["decided_at"] = json!(now());
                        state["import_authorization_ref"] = reference;
                    }
                    ensure(
                        state["state"] == "approved",
                        "hetu.author_confirmation_required",
                        "方案尚未由作者批准或已撤销。",
                    )?;
                    if let Some(message) = view["plugin_blocker"]["message"].as_str() {
                        return Err(Error::new("hetu.plugin_operation_failed", message));
                    }
                    ensure(
                        view["is_current"] == true,
                        "revision_conflict",
                        "作品基线已有变化，不能执行旧方案。",
                    )?;
                    ensure(
                        time::OffsetDateTime::now_utc().unix_timestamp()
                            < integer(&proposal["fixed"], "expires_at")? as i64,
                        "forbidden",
                        "方案已过期，请重新准备。",
                    )?;
                    for (path, data) in proposal["fixed"]["writes"].as_object().unwrap() {
                        changes.insert(path.clone(), data.as_str().unwrap().as_bytes().to_vec());
                    }
                    if let Some(binary) = proposal["fixed"]["binary_writes"].as_object() {
                        for (path, data) in binary {
                            changes.insert(
                                path.clone(),
                                STANDARD.decode(data.as_str().unwrap()).map_err(|_| {
                                    Error::new("hetu.integrity_failure", "方案原文件编码无效。")
                                })?,
                            );
                        }
                    }
                    state["state"] = json!("executed");
                    state["executed_by"] = json!(self.actor());
                    state["result"] = proposal["fixed"]["preview"].clone();
                    state["executed_at"] = json!(now());
                }
                state["revision"] = json!(integer(&state, "revision")?.checked_add(1).ok_or_else(
                    || Error::new("hetu.budget_exceeded", "方案审核修订超过支持上限。")
                )?);
                changes.insert(
                    proposal_path(input)?.replace(".json", ".state.json"),
                    bytes(&state)?,
                );
                self.proposal_view(&proposal, &state)
            }
            _ => Err(Error::new(
                "hetu.capability_unavailable",
                "未开放的管理方案动作。",
            )),
        }
    }
}
