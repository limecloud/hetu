//! 精确作品授权与独立建书筹备；所有范围均不授予采纳与定稿权。
use super::*;
use std::collections::BTreeSet;

const PROJECT_ACTIONS: &[&str] = &[
    "hetu.capabilities.get",
    "hetu.operations.get",
    "hetu.creation_projects.get",
    "hetu.creation_projects.save",
    "hetu.creation_projects.create_novel",
    "hetu.creation_projects.create_drama",
    "hetu.creation_projects.create_video",
    "hetu.creative_tasks.preview_prompt",
    "hetu.creative_tasks.prepare",
    "hetu.creative_tasks.assess",
];
const WORKSPACE_ACTIONS: &[&str] = &[
    "hetu.capabilities.get",
    "hetu.operations.get",
    "hetu.workspaces.get",
    "hetu.novels.get",
    "hetu.blueprints.get",
    "hetu.documents.list",
    "hetu.documents.get",
    "hetu.documents.create",
    "hetu.resources.create",
    "hetu.resources.update",
    "hetu.drama.projects.create",
    "hetu.drama.projects.get",
    "hetu.drama.projects.list",
    "hetu.drama.episodes.create",
    "hetu.drama.episodes.get",
    "hetu.works.list",
    "hetu.works.get",
    "hetu.work_links.list",
    "hetu.work_links.get",
    "hetu.video.projects.create",
    "hetu.video.projects.get",
    "hetu.video.episodes.create",
    "hetu.video.episodes.get",
    "hetu.creative_tasks.preview_prompt",
    "hetu.creative_tasks.prepare",
    "hetu.creative_tasks.assess",
];
// 已有作品开放读取、固定参考任务、方案和有界检查；写入遵循共享auto/confirm策略。
const REVIEW_ACTIONS: &[&str] = &[
    "hetu.documents.find_passages",
    "hetu.documents.scene_index",
    "hetu.plugin_results.list",
    "hetu.plugin_results.get",
    "hetu.creative_tasks.prepare",
    "hetu.plugins.capabilities",
    "hetu.plugins.invoke",
    "hetu.novels.snapshot",
    "hetu.plugin_access.authorize",
    "hetu.plugin_access.record_migration_decision",
    "hetu.plugin_access.inspect",
    "hetu.plugin_access.capabilities",
    "hetu.plugin_access.invoke",
    "hetu.plugin_access.revoke",
    "hetu.works.list",
    "hetu.works.get",
    "hetu.work_links.list",
    "hetu.work_links.get",
    "hetu.video.projects.get",
    "hetu.video.episodes.get",
    "hetu.video.media.get",
    "hetu.video.media.list",
    "hetu.video.feedback.list",
    "hetu.video.delivery.preview",
    "hetu.video.decisions.preview",
    "hetu.video.decisions.get",
    "hetu.video.decisions.history",
    "hetu.assets.read_blob",
    "hetu.capabilities.get",
    "hetu.operations.get",
    "hetu.workspaces.get",
    "hetu.novels.get",
    "hetu.documents.list",
    "hetu.documents.get",
    "hetu.documents.history",
    "hetu.drafts.list",
    "hetu.creative_tasks.list",
    "hetu.creative_tasks.get",
    "hetu.creative_tasks.assess",
    "hetu.outlines.get",
    "hetu.blueprints.get",
    "hetu.blueprints.preview_change",
    "hetu.drama.projects.list",
    "hetu.drama.projects.get",
    "hetu.drama.episodes.get",
    "hetu.drama.build_skeleton",
    "hetu.drama.compare",
    "hetu.resources.list",
    "hetu.resources.get",
    "hetu.resources.create",
    "hetu.resources.update",
    "hetu.resource_usages.list",
    "hetu.assets.list",
    "hetu.assets.get",
    "hetu.assets.inspect",
    "hetu.assets.upload_begin",
    "hetu.assets.upload_append",
    "hetu.assets.upload_get",
    "hetu.assets.upload_discard",
    "hetu.cues.list",
    "hetu.cues.get",
    "hetu.plot.extract",
    "hetu.plot.list",
    "hetu.plot.get",
    "hetu.validation.run",
    "hetu.reports.list",
    "hetu.reports.get",
    "hetu.reviews.list",
    "hetu.reviews.get",
    "hetu.reviews.validate",
    "hetu.drafts.get",
    "hetu.drafts.preview_adoption",
    "hetu.documents.preview_finalization",
    "hetu.documents.lifecycle",
    "hetu.covers.get",
    "hetu.creative_tasks.preview_prompt",
    "hetu.git.status",
    "hetu.git.diff",
    "hetu.git.log",
    "hetu.git.list_snapshots",
    "hetu.git.get_snapshot",
    "hetu.git.snapshot_diff",
    "hetu.bundles.verify",
    "hetu.git.snapshot",
    "hetu.git.record_snapshot_decision",
    "hetu.image_tasks.preview_prompt",
    "hetu.git.references",
    "hetu.git.read_version",
    "hetu.git.merge_preview",
    "hetu.findings.suggest",
    "hetu.findings.suggestions",
    "hetu.documents.preview_import",
    "hetu.documents.preview_export",
    "hetu.bundles.preview",
    "hetu.drama.get_skeleton",
    "hetu.drama.list_skeletons",
    "hetu.drama.get_comparison",
    "hetu.drama.list_comparisons",
    "hetu.drama.get_script_mapping",
    "hetu.handoffs.get",
    "hetu.work_changes.baseline",
    "hetu.work_changes.state",
    "hetu.work_changes.preview",
    "hetu.work_changes.list",
    "hetu.work_changes.get",
    "hetu.work_changes.review",
    "hetu.work_changes.restore_preview",
    "hetu.work_changes.transform",
    "hetu.work_changes.calculate",
    "hetu.work_changes.drafts.read",
    "hetu.work_changes.methods.save",
    "hetu.work_changes.methods.list",
    "hetu.work_changes.methods.get",
    "hetu.work_changes.methods.preview",
    "hetu.work_changes.methods.replay",
    "hetu.work_changes.methods.skill_package",
    "hetu.work_changes.methods.plugin_package",
    "hetu.work_changes.methods.record_use",
    "hetu.work_changes.methods.list_uses",
    "hetu.agent_operations.prepare",
    "hetu.agent_operations.catalog",
    "hetu.agent_operations.record_decision",
    "hetu.agent_operations.list",
    "hetu.agent_operations.get",
    "hetu.agent_operations.execute",
    "hetu.import_authorizations.register",
    "hetu.import_authorizations.get",
    "hetu.import_authorizations.revoke",
];
pub(crate) fn management_action(action: &str) -> bool {
    PROJECT_ACTIONS.contains(&action)
        || WORKSPACE_ACTIONS.contains(&action)
        || REVIEW_ACTIONS.contains(&action)
}
fn reference_schema() -> Value {
    json!({"type":"object","additionalProperties":false,"required":["grant_id","scope_ref"],"properties":{"grant_id":{"type":"string","pattern":"^[0-9a-f]{64}$"},"grant_revision":{"type":"integer","minimum":1},"scope_ref":{"type":"object","additionalProperties":false,"required":["kind","id"],"properties":{"kind":{"enum":["workspace","creation_project"]},"id":{"type":"string","maxLength":64}}}}})
}
fn accepts_impact_grants(action: &str) -> bool {
    matches!(
        action,
        "hetu.work_changes.baseline"
            | "hetu.work_changes.state"
            | "hetu.work_changes.preview"
            | "hetu.work_changes.transform"
            | "hetu.work_changes.calculate"
            | "hetu.work_changes.methods.save"
            | "hetu.work_changes.methods.preview"
            | "hetu.work_changes.methods.replay"
            | "hetu.work_changes.methods.skill_package"
            | "hetu.work_changes.methods.plugin_package"
            | "hetu.work_changes.methods.record_use"
            | "hetu.work_changes.methods.list_uses"
            | "hetu.agent_operations.prepare"
            | "hetu.agent_operations.get"
            | "hetu.agent_operations.record_decision"
            | "hetu.agent_operations.execute"
            | "hetu.operations.get"
    )
}
pub(super) fn extend_catalog(actions: &mut Vec<Value>, include_schema: bool, exact: Option<&str>) {
    for mut action in Kernel::management_action_metadata(include_schema, exact)
        .as_array()
        .unwrap()
        .iter()
        .cloned()
    {
        if include_schema {
            action["input_schema"]["properties"]["management_ref"] = reference_schema();
            if action["name"] == "hetu.creative_tasks.assess" {
                action["input_schema"]["properties"]["task_ref"] = task_ref_schema();
                action["input_schema"]["$defs"]["task_ref"] = task_ref_schema();
            }
            if matches!(action["name"].as_str(), Some("hetu.work_links.get" | "hetu.work_links.list" | "hetu.agent_operations.prepare")) {
                action["input_schema"]["properties"]["related_management_ref"] = reference_schema();
            }
            if action["name"] == "hetu.work_links.list" {
                action["input_schema"]["properties"]["related_management_refs"] =
                    json!({"type":"array","minItems":1,"maxItems":16,"uniqueItems":true,"items":reference_schema()});
                action["input_schema"]["not"] =
                    json!({"required":["related_management_ref","related_management_refs"]});
            }
            if action["name"] == "hetu.work_changes.methods.preview" {
                action["input_schema"]["properties"]["method_management_ref"] = reference_schema();
            }
            if accepts_impact_grants(action["name"].as_str().unwrap_or("")) {
                action["input_schema"]["properties"]["related_management_refs"] =
                    json!({"type":"array","minItems":1,"maxItems":16,"items":reference_schema()});
            }
            action["input_schema"]
            .as_object_mut()
            .unwrap()
            .entry("required")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .unwrap()
            .push(json!("management_ref"));
        }
        action["authorization"] = json!("new_managed_scope");
        if let Some(existing) = actions
            .iter_mut()
            .find(|existing| existing["name"] == action["name"])
        {
            // oneOf 的两个分支各自保留 Schema 资源边界，局部 $defs 不指向组合根。
            if include_schema {
                let name = action["name"].as_str().unwrap();
                existing["input_schema"]["$id"] = json!(format!("urn:hetu:collaboration:{name}:task"));
                action["input_schema"]["$id"] = json!(format!("urn:hetu:collaboration:{name}:management"));
                let mut task_schema = existing["input_schema"].take();
                let mut management_schema = action["input_schema"].take();
                // 同一绝对资源只声明一次；分支的局部引用仍保留各自资源边界。
                let shared: BTreeMap<String, Value> = task_schema["$defs"].as_object().into_iter()
                    .flat_map(|defs| defs.iter())
                    .filter(|(key, value)| value.get("$id").is_some()
                        && management_schema["$defs"].get(*key) == Some(*value))
                    .map(|(key, value)| (key.clone(), value.clone())).collect();
                for key in shared.keys() {
                    task_schema["$defs"].as_object_mut().unwrap().remove(key);
                    management_schema["$defs"].as_object_mut().unwrap().remove(key);
                }
                existing["input_schema"] = json!({"type":"object","$defs":shared,"oneOf":[task_schema,management_schema]});
            }
            existing["authorization"] = json!("task_or_new_managed_scope");
        } else {
            actions.push(action);
        }
    }
}
fn record_path(client: &str, grant_id: &str) -> Result<String> {
    client_valid(client)?;
    ensure(
        grant_id.len() == 64
            && grant_id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "forbidden",
        "新建授权引用无效。",
    )?;
    Ok(format!("management/{client}/{grant_id}.json"))
}
fn record(binding: &Value) -> Result<Value> {
    let store = Store::open(Path::new(text(binding, "directory")?))?;
    let _guard = store.read_lock()?;
    read_grant(&store, binding)
}
fn read_grant(store: &Store, binding: &Value) -> Result<Value> {
    let value = store
        .json(&record_path(
            text(binding, "client_adapter")?,
            text(binding, "grant_id")?,
        )?)
        .map_err(|_| Error::new("forbidden", "此客户端没有该新建范围的授权。"))?;
    ensure(
        value["revoked"] == false && value["client_adapter"] == binding["client_adapter"],
        "forbidden",
        "新建授权不可用或已撤销。",
    )?;
    if let Some(expires) = value["expires_at"].as_i64() {
        ensure(
            time::OffsetDateTime::now_utc().unix_timestamp() < expires,
            "forbidden",
            "作品授权已过期。",
        )?;
    }
    if value["authorized_workspace"] == true {
        ensure(
            value["grant_revision"] == binding["grant_revision"],
            "forbidden",
            "作品授权已变化，请重新交接。",
        )?;
    }
    Ok(value)
}
pub(crate) fn granted_work(binding: &Value) -> Result<Option<Value>> {
    let grant = record(binding)?;
    Ok(grant
        .get("work_ref")
        .filter(|value| value.is_object())
        .cloned())
}
pub(crate) fn lock_proposal_source_grant(
    target_binding: &Value,
    source_grant: &Value,
    source_work: &Value,
) -> Result<crate::infrastructure::store::Lock> {
    let binding = json!({
        "directory":target_binding["directory"], "client_adapter":target_binding["client_adapter"],
        "grant_id":source_grant["grant_id"], "grant_revision":source_grant["grant_revision"],
    });
    let store = Store::open(Path::new(text(&binding, "directory")?))?;
    let guard = store.read_lock()?;
    let grant = read_grant(&store, &binding)?;
    ensure(
        grant["work_ref"] == *source_work && grant["workspace_id"] == source_work["workspace_id"],
        "forbidden",
        "原来源授权与固定作品不一致。",
    )?;
    let root = Path::new(text(&grant, "target_path")?);
    ensure(root.is_dir(), "forbidden", "固定来源所在的工作区已不可用。")?;
    check_management_root(&grant, root, false)?;
    Ok(guard)
}
/// 新建授权的插件范围固定为该次最初创建的作品，不扩为同根其他对象。
pub(crate) fn created_work(binding: &Value) -> Result<Option<Value>> {
    if binding["kind"] != "workspace" {
        return Ok(None);
    }
    let grant = record(binding)?;
    Ok(grant["created_workspace"]
        .get("work_ref")
        .filter(|value| value.is_object())
        .cloned())
}
fn work_action_allowed(name: &str, reference: &Value) -> bool {
    if reference["kind"] == "video"
        && matches!(
            name,
            "hetu.documents.preview_import"
                | "hetu.documents.preview_export"
                | "hetu.bundles.preview"
                | "hetu.bundles.verify"
        )
    {
        return false;
    }
    if reference["kind"] == "video"
        && matches!(
            name,
            "hetu.documents.list" | "hetu.documents.get" | "hetu.documents.history" | "hetu.documents.find_passages"
        )
    {
        return false;
    }
    matches!(
        name,
        "hetu.plugin_results.list"
            | "hetu.plugin_results.get"
            | "hetu.plugins.capabilities"
            | "hetu.plugins.invoke"
            | "hetu.novels.snapshot"
            | "hetu.drafts.list"
            | "hetu.reviews.list"
            | "hetu.reviews.get"
            | "hetu.reviews.validate"
            | "hetu.plot.extract"
            | "hetu.plot.get"
            | "hetu.plot.list"
            | "hetu.validation.run"
            | "hetu.reports.get"
            | "hetu.reports.list"
            | "hetu.findings.suggest"
            | "hetu.findings.suggestions"
            | "hetu.drama.build_skeleton"
            | "hetu.drama.get_skeleton"
            | "hetu.drama.list_skeletons"
            | "hetu.drama.compare"
            | "hetu.drama.get_comparison"
            | "hetu.drama.list_comparisons"
            | "hetu.drama.get_script_mapping"
            | "hetu.plugin_access.record_migration_decision"
            | "hetu.plugin_access.authorize"
            | "hetu.plugin_access.inspect"
            | "hetu.plugin_access.capabilities"
            | "hetu.plugin_access.invoke"
            | "hetu.plugin_access.revoke"
            | "hetu.capabilities.get"
            | "hetu.operations.get"
            | "hetu.workspaces.get"
            | "hetu.works.list"
            | "hetu.works.get"
            | "hetu.work_links.list"
            | "hetu.work_links.get"
            | "hetu.handoffs.get"
            | "hetu.novels.get"
            | "hetu.import_authorizations.register"
            | "hetu.import_authorizations.get"
            | "hetu.import_authorizations.revoke"
            | "hetu.drama.projects.get"
            | "hetu.drama.projects.list"
            | "hetu.drama.episodes.get"
            | "hetu.documents.list"
            | "hetu.documents.get"
            | "hetu.documents.history"
            | "hetu.documents.find_passages"
            | "hetu.documents.scene_index"
            | "hetu.documents.preview_finalization"
            | "hetu.documents.lifecycle"
            | "hetu.drafts.get"
            | "hetu.drafts.preview_adoption"
            | "hetu.covers.get"
            | "hetu.outlines.get"
            | "hetu.creative_tasks.list"
            | "hetu.creative_tasks.get"
            | "hetu.creative_tasks.assess"
            | "hetu.resources.list"
            | "hetu.resources.get"
            | "hetu.resources.create"
            | "hetu.resources.update"
            | "hetu.resource_usages.list"
            | "hetu.assets.list"
            | "hetu.assets.get"
            | "hetu.assets.inspect"
            | "hetu.assets.upload_begin"
            | "hetu.assets.upload_append"
            | "hetu.assets.upload_get"
            | "hetu.assets.upload_discard"
            | "hetu.cues.list"
            | "hetu.cues.get"
            | "hetu.video.projects.get"
            | "hetu.video.episodes.get"
            | "hetu.video.media.get"
            | "hetu.video.media.list"
            | "hetu.video.feedback.list"
            | "hetu.video.delivery.preview"
            | "hetu.video.decisions.preview"
            | "hetu.video.decisions.get"
            | "hetu.video.decisions.history"
            | "hetu.assets.read_blob"
            | "hetu.blueprints.get"
            | "hetu.blueprints.preview_change"
            | "hetu.documents.preview_import"
            | "hetu.documents.preview_export"
            | "hetu.bundles.preview"
            | "hetu.bundles.verify"
            | "hetu.git.status"
            | "hetu.git.diff"
            | "hetu.git.log"
            | "hetu.git.read_version"
            | "hetu.git.list_snapshots"
            | "hetu.git.get_snapshot"
            | "hetu.git.snapshot_diff"
            | "hetu.git.snapshot"
            | "hetu.git.record_snapshot_decision"
            | "hetu.creative_tasks.preview_prompt"
            | "hetu.creative_tasks.prepare"
            | "hetu.image_tasks.preview_prompt"
            | "hetu.work_changes.baseline"
            | "hetu.work_changes.state"
            | "hetu.work_changes.preview"
            | "hetu.work_changes.list"
            | "hetu.work_changes.get"
            | "hetu.work_changes.review"
            | "hetu.work_changes.restore_preview"
            | "hetu.work_changes.transform"
            | "hetu.work_changes.calculate"
            | "hetu.work_changes.methods.save"
            | "hetu.work_changes.methods.list"
            | "hetu.work_changes.methods.get"
            | "hetu.work_changes.methods.preview"
            | "hetu.work_changes.methods.replay"
            | "hetu.work_changes.methods.skill_package"
            | "hetu.work_changes.methods.plugin_package"
            | "hetu.work_changes.methods.record_use"
            | "hetu.work_changes.methods.list_uses"
            | "hetu.agent_operations.prepare"
            | "hetu.agent_operations.catalog"
            | "hetu.agent_operations.record_decision"
            | "hetu.agent_operations.list"
            | "hetu.agent_operations.get"
            | "hetu.agent_operations.execute"
    )
}
pub(crate) fn check_management(binding: &Value, root: &Path, action: Option<&str>) -> Result<()> {
    let grant = record(binding)?;
    let project = binding["kind"] == "creation_project";
    ensure(
        project || binding["kind"] == "workspace",
        "forbidden",
        "管理范围无效。",
    )?;
    check_management_root(&grant, root, project)?;
    if let Some(name) = action {
        ensure(
            !grant["work_ref"].is_object() || work_action_allowed(name, &grant["work_ref"]),
            "forbidden",
            "此对象授权不包含工作区级能力。",
        )?;
        ensure(
            if project {
                PROJECT_ACTIONS
            } else if grant["authorized_workspace"] == true {
                REVIEW_ACTIONS
            } else {
                WORKSPACE_ACTIONS
            }
            .contains(&name)
                || !project
                    && grant["authorized_workspace"] != true
                    && REVIEW_ACTIONS.contains(&name),
            "forbidden",
            "该授权不允许此动作。",
        )?;
    }
    Ok(())
}

/// 状态查询与实际业务访问共用目录校验，避免失效连接仍报告已授权。
fn check_management_root(grant: &Value, root: &Path, project: bool) -> Result<()> {
    let expected = Path::new(text(
        grant,
        if project {
            "project_path"
        } else {
            "target_path"
        },
    )?);
    ensure(root == expected, "forbidden", "管理授权不属于该目录。")?;
    // 禁止用目录替换或链接把受管范围转移到既有作品。
    ensure(
        root.parent()
            .is_some_and(|p| p.canonicalize().ok().as_deref() == Some(p)),
        "hetu.unsafe_path",
        "管理目录的父路径已变化。",
    )?;
    if let Ok(metadata) = std::fs::symlink_metadata(root) {
        ensure(
            metadata.is_dir() && !metadata.file_type().is_symlink(),
            "hetu.unsafe_path",
            "管理目录不能是链接或文件。",
        )?;
        if grant["root_identity"].is_object() {
            let identity = crate::infrastructure::platform::identity(root)?;
            ensure(
                grant["root_identity"]["device"] == identity.0
                    && grant["root_identity"]["inode"] == identity.1,
                "forbidden",
                "作品目录身份已变化，请重新授权。",
            )?;
        }
    }
    Ok(())
}
pub(crate) fn workspace_binding(binding: &Value, target: &Path) -> Result<Value> {
    let grant = record(binding)?;
    ensure(
        binding["kind"] == "creation_project" && target == Path::new(text(&grant, "target_path")?),
        "forbidden",
        "新建授权仅允许预留的新作品目录。",
    )?;
    let mut result = binding.clone();
    result["kind"] = json!("workspace");
    check_management(&result, target, None)?;
    Ok(result)
}
fn management_ref(binding: &Value, kernel: &Kernel) -> Value {
    json!({"grant_id":binding["grant_id"],"scope_ref":{"kind":kernel.scope_kind(),"id":kernel.scope()}})
}

impl CollaborationHub {
    fn begin_creation(&self, input: &Value) -> Result<Value> {
        std::fs::create_dir_all(&self.directory)?;
        let directory = self.directory.canonicalize()?;
        let store = Store::open(&directory)?;
        for path in [
            ".hetu/transactions",
            ".hetu/operations",
            "managed/projects",
            "managed/works",
        ] {
            store.directory(path)?;
        }
        let grant_id = digest(format!(
            "{}\0{}",
            self.client,
            text(input, "operation_key")?
        ));
        let path = record_path(&self.client, &grant_id)?;
        let input_sha = digest(serde_json_canonicalizer::to_vec(input)?);
        let guard = store.lock()?;
        store.recover()?;
        let mut grant = if store.exists(&path)? {
            let previous = store.json(&path)?;
            ensure(
                previous["input_sha256"] == input_sha,
                "idempotency_conflict",
                "原筹备操作键已绑定其他输入。",
            )?;
            ensure(
                previous["revoked"] == false,
                "forbidden",
                "本次新建授权已撤销。",
            )?;
            if let Some(receipt) = previous.get("receipt") {
                return Ok(receipt.clone());
            }
            previous
        } else {
            let project_path = directory.join("managed/projects").join(&grant_id);
            let target_path = directory.join("managed/works").join(&grant_id);
            ensure(
                !project_path.try_exists()? && !target_path.try_exists()?,
                "forbidden",
                "有限新建不能接管已存在的目录。",
            )?;
            let value = json!({"schema_version":"1.0.0","client_adapter":self.client,"input_sha256":input_sha,"project_path":project_path,"target_path":target_path,"revoked":false});
            store.transaction(&BTreeMap::from([(path.clone(), encoded(&value)?)]))?;
            value
        };
        drop(guard);
        let binding = json!({"directory":directory,"client_adapter":self.client,"grant_id":grant_id,"kind":"creation_project"});
        let kernel = Kernel::open_managed(
            json!({"mode":"agent","creation_project_path":grant["project_path"],"create_project":input}),
            binding.clone(),
        )?;
        let result = kernel.creation_start_receipt(text(input, "operation_key")?)?;
        ensure(
            result["status"] == "succeeded",
            "hetu.io_failure",
            "筹备已分配，请沿原键恢复。",
        )?;
        let mut receipt = result;
        receipt["action"] = json!("hetu.creation_projects.create");
        receipt["data"]["management_ref"] = management_ref(&binding, &kernel);
        receipt["data"]["project_path"] = grant["project_path"].clone();
        receipt["data"]["target_path"] = grant["target_path"].clone();
        receipt["data"]["directory_policy"] = json!("new_managed_directory_only");
        let _guard = store.lock()?;
        store.recover()?;
        ensure(
            store.json(&path)?["revoked"] == false,
            "forbidden",
            "本次新建授权已撤销。",
        )?;
        grant["receipt"] = receipt.clone();
        store.transaction(&BTreeMap::from([(path, encoded(&grant)?)]))?;
        Ok(receipt)
    }
    pub(super) fn open_management_reference(&self, reference: &Value) -> Result<(Kernel, Value, Value)> {
        let mut binding = json!({"directory":self.directory.canonicalize()?,"client_adapter":self.client,"grant_id":reference["grant_id"],"grant_revision":reference["grant_revision"],"kind":reference["scope_ref"]["kind"]});
        let grant = record(&binding)?;
        if grant["work_ref"].is_object() {
            binding["work_ref"] = grant["work_ref"].clone();
        }
        let root = &grant[if binding["kind"] == "creation_project" {
            "project_path"
        } else {
            "target_path"
        }];
        let mut config = json!({"mode":"agent"});
        config[if binding["kind"] == "creation_project" {
            "creation_project_path"
        } else {
            "workspace_path"
        }] = root.clone();
        if grant["git_authorization_path"].is_string() {
            config["authorization_path"] = grant["git_authorization_path"].clone();
        }
        let kernel = Kernel::open_managed(config, binding.clone())?;
        ensure(
            reference["scope_ref"]["id"] == kernel.scope(),
            "forbidden",
            "管理引用与作品身份不一致。",
        )?;
        ensure(
            grant["workspace_id"].is_null() || grant["workspace_id"] == kernel.scope(),
            "forbidden",
            "作品身份与原授权不一致。",
        )?;
        Ok((kernel, binding, grant))
    }

    fn read_related_profile(&self, reference: &Value, view: &mut Value) -> Result<()> {
        let fixed = view["link"][if view["direction"] == "incoming" {
            "source_ref"
        } else {
            "target_ref"
        }]
        .clone();
        ensure(
            reference["scope_ref"]["kind"] == "workspace"
                && reference["scope_ref"]["id"] == fixed["work_ref"]["workspace_id"],
            "forbidden",
            "关联作品授权不属于所需工作区。",
        )?;
        let (related, related_binding, _) = self.open_management_reference(reference)?;
        let read = |revision: Option<&Value>| -> Value {
            let mut input = json!({"work_ref":fixed["work_ref"]});
            if let Some(revision) = revision {
                input["revision"] = revision.clone();
            }
            related
                .request(json!({"action":"hetu.works.get","contract_revision":"1","input":input}))
        };
        // 每次都在另一份精确授权中读取；不能临时扩大当前 Kernel 的对象范围。
        let current_response = read(None);
        let fixed_response = read(Some(&fixed["revision_ref"]["revision"]));
        for response in [&current_response, &fixed_response] {
            if response["status"] != "succeeded" {
                ensure(
                    response["error"]["code"] != "forbidden",
                    "forbidden",
                    "关联作品授权不覆盖所需对象或已不可用。",
                )?;
                view["related_status"] = json!("unavailable");
                view["related_has_newer_revision"] = Value::Null;
                view["related_current_archived"] = Value::Null;
                view["related_read_requires_authorization"] = json!(false);
                view["related_work"] = Value::Null;
                view["related_error"] = response["error"].clone();
                return Ok(());
            }
        }
        let current = &current_response["data"];
        let fixed_work = &fixed_response["data"];
        ensure(
            fixed_work["summary"]["fixed_ref"] == fixed,
            "hetu.integrity_failure",
            "关联依据的历史摘要不一致。",
        )?;
        record(&related_binding)?;
        view["related_title"] = fixed_work["summary"]["title"].clone();
        view["related_status"] = json!("available");
        view["related_has_newer_revision"] = json!(current["summary"]["fixed_ref"] != fixed);
        view["related_current_archived"] = current["summary"]["archived"].clone();
        view["related_read_requires_authorization"] = json!(false);
        view["related_error"] = Value::Null;
        view["related_work"] = fixed_work.clone();
        Ok(())
    }

    fn read_outgoing_links(
        &self, kernel: &Kernel, source_binding: &Value, target_reference: &Value,
        action: &str, input: &Value, cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        ensure(
            source_binding["work_ref"].is_object() && source_binding["work_ref"] == input["work_ref"]
                && target_reference["scope_ref"]["kind"] == "workspace"
                && target_reference["scope_ref"]["id"] != kernel.scope(),
            "forbidden", "跨工作区反查需要分别提供来源和使用依据的目标作品授权。",
        )?;
        let mut source = kernel.request_cancellable(json!({
            "action":"hetu.works.get","contract_revision":"1",
            "input":{"work_ref":input["work_ref"]}
        }), cancelled);
        if source["status"] != "succeeded" {
            source["action"] = json!(action);
            return Ok(source);
        }
        let (target, target_binding, _) = self.open_management_reference(target_reference)?;
        let target_work = &target_binding["work_ref"];
        let data = if action == "hetu.work_links.get" {
            target.outgoing_link_in_target(target_work, input)?
        } else {
            let views = target.outgoing_link_views_in_target(target_work, input)?;
            target.page_work_link_views(input, views)?
        };
        record(source_binding)?;
        record(&target_binding)?;
        let mut result = domain::success(action, kernel.scope(), data);
        result["contract_revision"] = json!("1");
        Ok(result)
    }

    fn list_links_in_targets(
        &self,
        kernel: &Kernel,
        source_binding: &Value,
        references: &[Value],
        input: &Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        let source_work = &input["work_ref"];
        ensure(source_work.is_object() && source_binding["work_ref"] == *source_work,
            "forbidden", "请提供来源作品的精确授权。")?;
        let mut source = kernel.request_cancellable(json!({
            "action":"hetu.works.get","contract_revision":"1","input":{"work_ref":source_work}
        }), cancelled);
        if source["status"] != "succeeded" {
            source["action"] = json!("hetu.work_links.list");
            return Ok(source);
        }
        let mut workspaces = BTreeMap::from([(kernel.scope().to_owned(), kernel.root_path().to_path_buf())]);
        let mut targets = BTreeMap::new();
        for reference in references {
            ensure(!cancelled(), "cancelled", "关联查询已取消。")?;
            let (target, binding, _) = self.open_management_reference(reference)?;
            let work = &binding["work_ref"];
            let workspace_path = workspaces.entry(target.scope().to_owned())
                .or_insert_with(|| target.root_path().to_path_buf());
            ensure(work.is_object() && work != source_work && workspace_path == target.root_path(),
                "forbidden", "请提供独立且确切的目标作品授权。")?;
            let identity = serde_json_canonicalizer::to_vec(work)?;
            ensure(!targets.contains_key(&identity), "forbidden", "同一目标作品只传一份授权。")?;
            targets.insert(identity, (target, binding, reference));
        }
        let mut checked = Vec::new();
        let mut included_grants = Vec::new();
        let mut links = Vec::new();
        for (target, binding, reference) in targets.values() {
            ensure(!cancelled(), "cancelled", "关联查询已取消。")?;
            let work = &binding["work_ref"];
            links.extend(target.outgoing_link_views_in_target(work, input)?);
            checked.push(work.clone());
            included_grants.push(reference);
        }
        ensure(!cancelled(), "cancelled", "关联查询已取消。")?;
        for (_, binding, _) in targets.values() {
            record(binding)?;
        }
        record(source_binding)?;
        let mut query = input.clone();
        query["related_management_refs"] = json!(included_grants);
        let mut data = kernel.page_work_link_views(&query, links)?;
        data["checked_target_work_refs"] = json!(checked);
        let mut result = domain::success("hetu.work_links.list", kernel.scope(), data);
        result["contract_revision"] = json!("1");
        Ok(result)
    }

    pub(super) fn review_work_change_group(
        &self,
        input: &Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        let management_ref = |work: &Value| -> Result<Value> {
            self.management_ref_for_work(work)?.ok_or_else(|| {
                Error::new("forbidden", "本组需要各所选作品及关联证据的当前精确授权。")
            })
        };
        crate::application::work_changes::review_group(input, cancelled, |item| {
            let mut arguments = json!({
                "management_ref": management_ref(&item["work_ref"])?,
                "proposal_id": item["proposal_id"],
                "proposal_sha256": item["proposal_sha256"]
            });
            if let Some(works) = item["related_work_refs"].as_array() {
                let refs = works.iter().map(management_ref).collect::<Result<Vec<_>>>()?;
                arguments["related_management_refs"] = json!(refs);
            }
            Ok(self.request_cancellable(
                json!({"action":"hetu.agent_operations.get","contract_revision":"1","input":arguments}),
                cancelled,
            ))
        })
    }

    pub(super) fn execute_authoring(&self, request: &Value, cancelled: &dyn Fn()->bool) -> Result<Value> {
        let action = text(request, "action")?;
        if action == "hetu.creation_projects.create" {
            return self.with_business_policy(action, &request["input"], || self.begin_creation(&request["input"]));
        }
        let reference = &request["input"]["management_ref"];
        let (kernel, binding, grant) = self.open_management_reference(reference)?;
        let mut routed = request.clone();
        routed["input"]
            .as_object_mut()
            .unwrap()
            .remove("management_ref");
        let assessment_refs = if action == "hetu.creative_tasks.assess" {
            let exact = request["input"]["task_ref"].clone();
            let legacy = json!({"scope_ref":exact["scope_ref"],"task_id":exact["task_id"],
                "request_revision":exact["request_revision"]});
            // 在原管理范围核对作品边界与摘要，不要求额外的独立任务授权。
            let fixed = kernel.requested_task_for_grant(&legacy)?;
            ensure(exact["sha256"] == fixed["request_sha256"],
                "hetu.stale_request", "任务请求摘要不一致，请重新打开原任务。")?;
            normalize_task_refs(&mut routed["input"], &exact, &legacy)?;
            Some((legacy, exact))
        } else {
            None
        };
        let mut related_reference = routed["input"].as_object_mut().unwrap().remove("related_management_ref");
        if action == "hetu.work_links.list"
            && let Some(references) = routed["input"].as_object_mut().unwrap().remove("related_management_refs")
        {
            ensure(related_reference.is_none(), "invalid_input", "请选用一份目标授权或一组目标授权。")?;
            return self.with_business_policy(action, &request["input"], || {
                self.list_links_in_targets(&kernel, &binding, references.as_array().unwrap(),
                    &routed["input"], cancelled)
            });
        }
        let kernel = if action == "hetu.agent_operations.prepare"
            && let Some(reference) = related_reference.take()
        {
            let proposal = &routed["input"];
            let target_action = text(proposal, "action")?;
            let arguments = &proposal["input"];
            let (source_work, target_work) = Kernel::proposal_source_works(target_action, arguments)
                .ok_or_else(|| Error::new("invalid_input", "来源授权用于有固定来源的关联或场次登记方案。"))?;
            crate::application::validate_action_input(target_action, arguments)?;
            ensure(
                binding["work_ref"].is_object() && binding["work_ref"] == *target_work,
                "forbidden", "固定来源方案需要使用依据的目标作品授权。",
            )?;
            ensure(
                reference["scope_ref"]["kind"] == "workspace"
                    && reference["scope_ref"]["id"] == source_work["workspace_id"],
                "forbidden", "来源授权不属于所需工作区。",
            )?;
            let (source, source_binding, _) = self.open_management_reference(&reference)?;
            ensure(
                source_binding["work_ref"].is_object() && source_binding["work_ref"] == *source_work,
                "forbidden", "来源授权与所选作品不一致。",
            )?;
            // 先完成来源的固定读取，再进入目标的准备事务。
            let evidence = if target_action == "hetu.video.media.save" {
                source.resolve_media_script_scene(&arguments["script_scene"])?
            } else {
                source.resolve_work_link_source(&arguments["source_ref"], arguments)?
            };
            kernel.with_resolved_proposal_source(evidence, json!({
                "grant_id":source_binding["grant_id"], "grant_revision":source_binding["grant_revision"]
            }))
        } else {
            kernel
        };
        let mut method_binding = None;
        let kernel = if action == "hetu.work_changes.methods.preview" {
            let input = routed["input"].as_object_mut().unwrap();
            let reference = input.remove("method_management_ref");
            let source = &input["source"];
            if source["work_ref"] == input["work_ref"] {
                ensure(reference.is_none(), "invalid_input", "同作品试算使用当前作品授权。")?;
                kernel
            } else {
                ensure(
                    binding["work_ref"] == input["work_ref"],
                    "forbidden",
                    "跨作品试算需要目标作品的精确授权。",
                )?;
                let reference = reference.ok_or_else(|| {
                    Error::new("forbidden", "跨作品试算需要固定方法所属作品的精确授权。")
                })?;
                let (source_kernel, source_binding, _) = self.open_management_reference(&reference)?;
                ensure(
                    source_binding["work_ref"] == source["work_ref"],
                    "forbidden",
                    "方法授权与固定来源作品不一致。",
                )?;
                // 先读来源方法，释放来源锁，再进入目标作品的试算。
                let method = source_kernel.resolve_work_change_method(source, cancelled)?;
                method_binding = Some(source_binding);
                kernel.with_resolved_work_change_method(method)
            }
        } else {
            kernel
        };
        let mut impact_bindings = Vec::new();
        let mut external_owners = Vec::new();
        let mut supplied_works = BTreeSet::new();
        if accepts_impact_grants(action)
            && let Some(references) = routed["input"].as_object_mut().unwrap().remove("related_management_refs")
        {
            let input = &routed["input"];
            let comparison_input = match action {
                "hetu.work_changes.methods.list_uses" => Some(input),
                "hetu.work_changes.methods.skill_package" | "hetu.work_changes.methods.plugin_package" => Some(&input["usage_evidence"]),
                _ => None,
            };
            let comparison = if let Some(selection) = comparison_input {
                ensure(binding["work_ref"] == input["work_ref"],
                    "forbidden", "请提供查询主作品的精确授权。")?;
                let works = selection["comparison_work_refs"].as_array().filter(|works| !works.is_empty())
                    .ok_or_else(|| Error::new("invalid_input", "请明确选择要比较使用记录的附加作品。"))?;
                ensure(references.as_array().unwrap().len() == works.len(),
                    "forbidden", "请为每部附加作品提供一份精确授权。")?;
                Some(works)
            } else {
                None
            };
            let related_kinds = match (comparison.is_some(), binding["work_ref"]["kind"].as_str()) {
                (true, _) => &[][..],
                (false, Some("novel")) => &["drama", "video"][..],
                (false, Some("video")) => &["drama", "novel"][..],
                _ => return Err(Error::new("forbidden", "影响核对需要当前小说或视频的精确授权。")),
            };
            if action == "hetu.agent_operations.prepare" {
                let proposal = &routed["input"];
                let transform = match proposal["action"].as_str() {
                    Some("hetu.work_changes.apply") => &proposal["input"],
                    Some("hetu.work_changes.methods.save" | "hetu.work_changes.methods.record_use") => &proposal["input"]["transform"],
                    _ => &Value::Null,
                };
                let recorded_trial = proposal["action"] == "hetu.work_changes.methods.record_use"
                    && (proposal["input"]["trial_ref"].is_object() || proposal["input"]["change_ref"].is_object());
                let professional_impact = proposal.pointer("/input/professional/change_input/baseline/selection/impact")
                    .is_some_and(Value::is_array);
                ensure(recorded_trial || professional_impact || transform["baseline"]["selection"]["impact"].is_array(),
                    "invalid_input", "关联授权用于带有跨作品影响依据的成组方案。")?;
            }
            for reference in references.as_array().unwrap() {
                let (related, related_binding, _) = self.open_management_reference(reference)?;
                let work = &related_binding["work_ref"];
                let requested = if let Some(works) = comparison {
                    work != &binding["work_ref"] && works.contains(work)
                } else {
                    work["kind"].as_str().is_some_and(|kind| related_kinds.contains(&kind))
                };
                ensure(
                    requested && supplied_works.insert(serde_json_canonicalizer::to_vec(work)?)
                        && (related.scope() != kernel.scope() || related.root_path() == kernel.root_path()),
                    "forbidden", "请提供与所选范围一致且互不重复的精确作品授权。",
                )?;
                if related.root_path() == kernel.root_path() {
                    impact_bindings.push(related_binding);
                } else {
                    external_owners.push(related);
                }
            }
        }
        let kernel = kernel.with_impact_read_bindings(impact_bindings)
            .with_external_impact_owners(external_owners);
        if matches!(
            action,
            "hetu.creation_projects.create_novel"
                | "hetu.creation_projects.create_drama"
                | "hetu.creation_projects.create_video"
        ) {
            workspace_binding(&binding, Path::new(text(&routed["input"], "target_path")?))?;
        }
        if action == "hetu.work_links.list"
            && let Some(reference) = related_reference.as_ref()
        {
            return self.with_business_policy(action, &request["input"], || {
                self.read_outgoing_links(&kernel, &binding, reference, action, &routed["input"], cancelled)
            });
        }
        let outgoing_input = (action == "hetu.work_links.get"
            && related_reference.as_ref().is_some_and(|reference| reference["scope_ref"]["id"] != kernel.scope()))
            .then(|| routed["input"].clone());
        let mut result = self.with_business_policy(action, &request["input"], || Ok(kernel.request_cancellable(routed,cancelled)))?;
        if result["status"] != "succeeded" {
            if result["error"]["code"] == "not_found"
                && let (Some(reference), Some(input)) = (related_reference.as_ref(), outgoing_input)
            {
                return self.read_outgoing_links(&kernel, &binding, reference, action, &input, cancelled);
            }
            return Ok(result);
        }
        if let Some(source_binding) = method_binding {
            record(&source_binding)?;
        }
        if let Some((legacy, exact)) = assessment_refs {
            expand_task_refs(&mut result["data"], &legacy, &exact);
            result["data"]["task_ref"] = exact;
        }
        if let Some(related_reference) = related_reference {
            self.read_related_profile(&related_reference, &mut result["data"])?;
            let view = &mut result["data"];
            if view["direction"] == "incoming" && view["related_status"] == "available"
                && view["link"]["passage_mappings"].is_array()
            {
                view["passage_evidence"] = kernel.read_link_passage_evidence(&view["link"])?;
            }
            record(&binding)?;
        }
        if action == "hetu.capabilities.get" {
            let available = result["data"]["actions"].clone();
            result["data"]["actions"] = json!(
                self.catalog()
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|item| available
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|actual| actual["name"] == item["name"]))
                    .cloned()
                    .map(|mut item| {
                        if item["authorization"] == "task_or_new_managed_scope" {
                            item["input_schema"] = schema_branch(&item["input_schema"], 1);
                            item["authorization"] = json!("new_managed_scope");
                        }
                        if grant["work_ref"].is_object()
                            && matches!(
                                item["name"].as_str(),
                                Some(
                                    "hetu.documents.list"
                                        | "hetu.documents.scene_index"
                                        | "hetu.plugin_results.list"
                                        | "hetu.creative_tasks.list"
                                        | "hetu.resources.list"
                                        | "hetu.assets.list"
                                        | "hetu.assets.inspect"
                                        | "hetu.cues.list"
                                        | "hetu.documents.preview_import"
                                        | "hetu.documents.preview_export"
                                        | "hetu.bundles.preview"
                                        | "hetu.bundles.verify"
                                        | "hetu.git.status"
                                        | "hetu.git.diff"
                                        | "hetu.git.log"
                                        | "hetu.git.read_version"
                                        | "hetu.git.list_snapshots"
                                        | "hetu.git.get_snapshot"
                                        | "hetu.git.snapshot_diff"
                                        | "hetu.git.snapshot"
                                        | "hetu.git.record_snapshot_decision"
                                )
                            )
                        {
                            item["input_schema"]["properties"]["work_ref"]["const"] =
                                grant["work_ref"].clone();
                            let required=item["input_schema"]["required"].as_array_mut().unwrap();
                            if !required.contains(&json!("work_ref")){required.push(json!("work_ref"));}
                        }
                        if grant["work_ref"].is_object()
                            && matches!(
                                item["name"].as_str(),
                                Some("hetu.assets.inspect" | "hetu.documents.preview_import")
                            )
                        {
                            item["input_schema"]["properties"]
                                .as_object_mut()
                                .unwrap()
                                .remove("file_path");
                            item["input_schema"]["oneOf"].as_array_mut().unwrap()
                                .retain(|branch| !branch["required"].as_array().is_some_and(|fields| fields.contains(&json!("file_path"))));
                        }
                        item
                    })
                    .collect::<Vec<_>>()
            );
            if grant["work_ref"].is_object() {
                result["data"]["work_ref"] = grant["work_ref"].clone();
            }
        }
        result["data"]["management_ref"] = reference.clone();
        if action == "hetu.plugins.invoke" && let Some(view) = request["input"].get("view") {
            // TS分派器已在执行前核验真实声明；插件正文中的同名字段无权提升效果。
            ensure(result["data"]["invocation"]["effect"] == "read", "invalid_input",
                "结果投影没有受信只读分派回执。")?;
            return crate::machine::read_projection(result, view);
        }
        if matches!(
            action,
            "hetu.creation_projects.create_novel"
                | "hetu.creation_projects.create_drama"
                | "hetu.creation_projects.create_video"
        ) {
            let target_binding =
                workspace_binding(&binding, Path::new(text(&grant, "target_path")?))?;
            let target = Kernel::open_managed(
                json!({"mode":"agent","workspace_path":grant["target_path"]}),
                target_binding.clone(),
            )?;
            result["data"]["workspace_management_ref"] = management_ref(&target_binding, &target);
            let store = Store::open(&self.directory)?;
            let _guard = store.lock()?;
            store.recover()?;
            let path = record_path(&self.client, text(&binding, "grant_id")?)?;
            let mut latest = store.json(&path)?;
            ensure(latest["revoked"] == false, "forbidden", "新建授权已撤销。")?;
            latest["created_workspace"] = json!({"workspace_id":target.scope(),"path":grant["target_path"],
                "management_ref":result["data"]["workspace_management_ref"]});
            let (kind, id_field) = match action {
                "hetu.creation_projects.create_drama" => ("drama", "drama_project_id"),
                "hetu.creation_projects.create_video" => ("video", "video_project_id"),
                _ => ("novel", "novel_id"),
            };
            latest["created_workspace"]["work_ref"] = json!({"workspace_id":target.scope(),
                "kind":kind,"object_id":result["data"]["created_workspace_ref"][id_field]});
            store.transaction(&BTreeMap::from([(path, encoded(&latest)?)]))?;
        }
        if action == "hetu.creative_tasks.prepare" {
            let fixed = &result["data"]["task_ref"];
            kernel.authorize_collaboration(&json!({"task_ref":fixed,"client_adapter":self.client,"collaboration_path":self.directory,"operation_key":format!("managed-task-{}", text(fixed,"task_id")?)}), false)?;
            result["data"]["task_locator"] = locator(fixed)?;
        }
        if action == "hetu.agent_operations.execute"
            && result["data"]["result"]["task_ref"].is_object()
        {
            let fixed = &result["data"]["result"]["task_ref"];
            kernel.authorize_collaboration(&json!({"task_ref":fixed,"client_adapter":self.client,"collaboration_path":self.directory,
                "operation_key":format!("managed-task-{}", text(fixed,"task_id")?)}), false)?;
            result["data"]["task_locator"] = locator(fixed)?;
        }
        Ok(result)
    }

    pub(super) fn created_works(&self, input: &Value) -> Result<Value> {
        let mut works = Vec::new();
        if !self.directory.try_exists()? {
            return Ok(json!({"works":[],"next_cursor":null}));
        }
        let store = Store::open(&self.directory)?;
        let folder = format!("management/{}", self.client);
        if !store.entries("")?.iter().any(|name| name == "management")
            || !store
                .entries("management")?
                .iter()
                .any(|name| name == &self.client)
        {
            return Ok(json!({"works":[],"next_cursor":null}));
        }
        // 外部执行可以先建立Bots等独立目录；没有管理记录时无需作品事务锁。
        let _guard = store.read_lock()?;
        for name in store.entries(&folder)? {
            let grant = store.json(&format!("{folder}/{name}"))?;
            if grant["revoked"] == false
                && grant["client_adapter"] == self.client
                && grant["created_workspace"].is_object()
            {
                works.push(grant["created_workspace"].clone());
            }
        }
        works.sort_by(|a, b| a["workspace_id"].as_str().cmp(&b["workspace_id"].as_str()));
        let offset = input["cursor"]
            .as_str()
            .map(str::parse::<usize>)
            .transpose()
            .map_err(|_| Error::new("invalid_input", "分页引用无效。"))?
            .unwrap_or(0);
        let limit = input["limit"].as_u64().unwrap_or(50) as usize;
        let end = offset.saturating_add(limit).min(works.len());
        let next = if end < works.len() {
            json!(end.to_string())
        } else {
            Value::Null
        };
        Ok(
            json!({"works":works.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"next_cursor":next}),
        )
    }
}

impl Kernel {
    pub(crate) fn workspace_access(&self, input: &Value) -> Result<Value> {
        ensure(
            self.is_author(),
            "forbidden",
            "作品授权状态仅供可信作者入口读取。",
        )?;
        let client = text(input, "client_adapter")?;
        client_valid(client)?;
        let directory = input["collaboration_path"]
            .as_str()
            .map(PathBuf::from)
            .map(Ok)
            .unwrap_or_else(default_directory)?;
        let grant_id = self.work_grant_id(client, input.get("work_ref"))?;
        let reference =
            json!({"grant_id":grant_id,"scope_ref":{"kind":"workspace","id":self.scope()}});
        if !directory.try_exists()? {
            return Ok(json!({"authorized":false,"client_adapter":client}));
        }
        let store = Store::open(&directory)?;
        if !store.entries("")?.iter().any(|name| name == "management")
            || !store.entries("management")?.iter().any(|name| name == client)
        {
            return Ok(json!({"authorized":false,"client_adapter":client}));
        }
        let _guard = store.read_lock()?;
        let path = record_path(client, &grant_id)?;
        if !store.exists(&path)? {
            return Ok(json!({"authorized":false,"client_adapter":client}));
        }
        let grant = store.json(&path)?;
        let mut reference = reference;
        reference["grant_revision"] = grant["grant_revision"].clone();
        let current = grant["revoked"] == false
            && grant["client_adapter"] == client
            && grant.get("work_ref") == input.get("work_ref")
            && grant["target_path"] == json!(self.root_path())
            && grant["workspace_id"] == self.scope()
            && check_management_root(&grant, self.root_path(), false).is_ok()
            && grant["expires_at"]
                .as_i64()
                .is_none_or(|at| at > time::OffsetDateTime::now_utc().unix_timestamp());
        Ok(
            json!({"authorized":current,"management_ref":reference,"client_adapter":client,"expires_at":grant["expires_at"],
                "git_authorization_current":grant["git_authorization_path"] == json!(self.custom_git_authorization_path())}),
        )
    }
    pub(crate) fn authorize_workspace(&self, input: &Value) -> Result<Value> {
        ensure(
            self.is_author() && self.scope_kind() == "workspace",
            "forbidden",
            "只有可信作者入口可以授权当前作品。",
        )?;
        self.persist_workspace_grant(input, false)
    }
    /// 显式初始化的作品沿原新建映射进入创作库；普通工作区读取不调用此入口。
    pub(crate) fn register_execution_creation(&self, directory: &Path) -> Result<()> {
        let client = self.execution_client().ok_or_else(|| Error::new("forbidden", "缺少统一执行客户端身份。"))?;
        let workspace = self.request(json!({"action":"hetu.workspaces.get","contract_revision":"1","input":{}}));
        // 初始化只有小说会同时创建作品；剧本／视频此时仍是空容器，后续对象不属于原初始化。
        if workspace["data"]["workspace"]["work_type"] != "novel" { return Ok(()); }
        let works = self.request(json!({"action":"hetu.works.list","contract_revision":"1","input":{}}));
        ensure(works["status"] == "succeeded", "hetu.integrity_failure", "无法核验新建作品目录。")?;
        for work in works["data"]["works"].as_array().ok_or_else(|| Error::new("hetu.integrity_failure", "新建作品目录无效。"))? {
            if work["work_ref"]["kind"] != "novel" { continue; }
            self.persist_workspace_grant(&json!({"client_adapter":client,"collaboration_path":directory,"work_ref":work["work_ref"]}), true)?;
        }
        Ok(())
    }
    fn persist_workspace_grant(&self, input: &Value, creation: bool) -> Result<Value> {
        let client = text(input, "client_adapter")?;
        client_valid(client)?;
        let directory = input["collaboration_path"]
            .as_str()
            .map(PathBuf::from)
            .map(Ok)
            .unwrap_or_else(default_directory)?;
        ensure(
            directory.is_absolute() && !directory.starts_with(self.root_path()),
            "hetu.unsafe_path",
            "授权目录必须位于作品之外。",
        )?;
        std::fs::create_dir_all(&directory)?;
        let directory = directory.canonicalize()?;
        ensure(
            !directory.starts_with(self.root_path()),
            "hetu.unsafe_path",
            "授权目录不能链接到作品内部。",
        )?;
        let store = Store::open(&directory)?;
        store.directory(".hetu/transactions")?;
        let _guard = store.lock()?;
        store.recover()?;
        let grant_id = self.work_grant_id(client, input.get("work_ref"))?;
        let path = record_path(client, &grant_id)?;
        let expires = input.get("expires_at").cloned().unwrap_or(Value::Null);
        if let Some(value) = expires.as_i64() {
            ensure(
                value > time::OffsetDateTime::now_utc().unix_timestamp(),
                "invalid_input",
                "授权到期时间必须晚于现在。",
            )?;
        }
        let previous = if store.exists(&path)? {
            store.json(&path)?
        } else {
            Value::Null
        };
        let identity = crate::infrastructure::platform::identity(self.root_path())?;
        let identity = json!({"device":identity.0,"inode":identity.1});
        if creation && !previous.is_null() {
            ensure(previous["workspace_id"] == self.scope() && previous["target_path"] == json!(self.root_path())
                && previous["root_identity"] == identity && previous.get("work_ref") == input.get("work_ref"),
                "forbidden", "原新建登记的作品或目录身份已变化。")?;
            // 重放仅修复尚未写入的映射，不能通过重新初始化复活撤销或过期授权。
            return Ok(json!({"management_ref":{"grant_id":grant_id,"grant_revision":previous["grant_revision"],
                "scope_ref":{"kind":"workspace","id":self.scope()}},"client_adapter":client,"revoked":previous["revoked"]}));
        }
        let revision = if previous["revoked"] == false
            && previous["expires_at"] == expires
            && previous["target_path"] == json!(self.root_path())
            && previous["root_identity"] == identity
            && previous["git_authorization_path"] == json!(self.custom_git_authorization_path())
        {
            previous["grant_revision"].as_u64().unwrap_or(0).max(1)
        } else {
            previous["grant_revision"]
                .as_u64()
                .unwrap_or(0)
                .checked_add(1)
                .ok_or_else(|| Error::new("hetu.budget_exceeded", "授权修订超过支持上限。"))?
        };
        let mut grant = json!({"schema_version":"1.0.0","client_adapter":client,"target_path":self.root_path(),
            "workspace_id":self.scope(),"authorized_workspace":true,"grant_revision":revision,"expires_at":expires,"revoked":false});
        grant["root_identity"] = identity;
        if let Some(directory) = self.custom_git_authorization_path() {
            grant["git_authorization_path"] = json!(directory);
        }
        if let Some(reference) = input.get("work_ref") {
            grant["work_ref"] = reference.clone();
        }
        let management_ref = json!({"grant_id":grant_id,"grant_revision":revision,"scope_ref":{"kind":"workspace","id":self.scope()}});
        if creation {
            grant["created_workspace"] = json!({"workspace_id":self.scope(),"path":self.root_path(),
                "work_ref":input["work_ref"],"management_ref":management_ref});
        } else if previous["created_workspace"].is_object() {
            grant["created_workspace"] = previous["created_workspace"].clone();
            grant["created_workspace"]["management_ref"] = management_ref.clone();
        }
        store.transaction(&BTreeMap::from([(path, encoded(&grant)?)]))?;
        Ok(
            json!({"management_ref":management_ref,
            "client_adapter":client,"revoked":false,"allowed_actions":REVIEW_ACTIONS.iter().filter(|name| !input["work_ref"].is_object() || work_action_allowed(name, &input["work_ref"])).collect::<Vec<_>>()}),
        )
    }
    fn work_grant_id(&self, client: &str, reference: Option<&Value>) -> Result<String> {
        if let Some(reference) = reference {
            self.work_record(reference, None)?;
            Ok(digest(format!(
                "work\0{}\0{}\0{}\0{client}",
                self.scope(),
                text(reference, "kind")?,
                text(reference, "object_id")?
            )))
        } else {
            Ok(digest(format!("workspace\0{}\0{client}", self.scope())))
        }
    }
    pub(crate) fn revoke_management(&self, input: &Value) -> Result<Value> {
        ensure(
            self.is_author(),
            "forbidden",
            "只有可信作者入口可以撤销作品管理授权。",
        )?;
        let directory = input["collaboration_path"]
            .as_str()
            .map(PathBuf::from)
            .map(Ok)
            .unwrap_or_else(default_directory)?;
        let store = Store::open(&directory)?;
        let _guard = store.lock()?;
        store.recover()?;
        let grant_id = text(input, "grant_id")?;
        let path = record_path(text(input, "client_adapter")?, grant_id)?;
        let mut grant = store.json(&path)?;
        ensure(
            Path::new(text(
                &grant,
                if self.scope_kind() == "workspace" {
                    "target_path"
                } else {
                    "project_path"
                },
            )?) == self.root_path(),
            "forbidden",
            "该新建授权不属于当前作品。",
        )?;
        grant["revoked"] = json!(true);
        store.transaction(&BTreeMap::from([(path, encoded(&grant)?)]))?;
        Ok(json!({"grant_id":grant_id,"revoked":true,"includes_derived_tasks":true}))
    }
}
