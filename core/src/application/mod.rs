use crate::domain::{
    self, Error, Result, blueprint, checked_id, digest, ensure, id, now, plot, validation,
};
use crate::infrastructure::store::Store;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::OnceLock;
mod cover_preparations;
mod covers;
mod creation;
mod creative_tasks;
mod catalog;
use catalog::{catalog, raw_catalog};
mod delivery;
mod document_lifecycle;
mod document_copy;
mod document_moves;
mod document_directory;
mod document_passages;
mod drafts;
mod drama_projects;
mod dramas;
mod git;
mod media;
mod media_preview;
pub use crate::infrastructure::media_reader::AssetMedia;
mod agent_effects;
mod agent_operations;
mod asset_uploads;
mod authoring;
pub mod extensions;
mod handoffs;
mod import_authorizations;
mod import_sources;
mod model_tasks;
mod novels;
mod plots;
mod properties;
mod records;
mod reports;
mod resources;
mod reviews;
mod scripts;
mod videos;
mod video_review;
mod video_decisions;
mod work_activity;
mod work_canons;
pub(crate) mod work_changes;
mod work_links;
mod work_scope;
mod works;

type Changes = BTreeMap<String, Vec<u8>>;
pub(crate) fn schema_materialization() -> Value { catalog::materialization() }
/// 内容来源由生产合同声明；标记本身不授予指令权或作品权限。
pub fn result_provenance(action: &str) -> Value {
    raw_catalog()["actions"].as_array().unwrap().iter().find(|row|row["name"]==action)
        .map(|row|row["result_provenance"].clone())
        .unwrap_or_else(||json!({"contract_revision":"unknown","data_roles":["unclassified_content"],"instruction_authority":"none","authorization_effect":"none"}))
}
const PACKAGES: [&str; 5] = ["novel", "drama", "music-cue", "visual-prompt", "video"];
const LEGACY_PACKAGES: [&str; 4] = ["novel", "drama", "music-cue", "visual-prompt"];
const AUTHOR: &str = "actor_00000000-0000-4000-8000-000000000001";
const AGENT: &str = "actor_00000000-0000-4000-8000-000000000002";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenConfig {
    #[serde(skip)]
    workspace_execution: bool,
    workspace_path: Option<String>,
    creation_project_path: Option<String>,
    mode: Mode,
    create: Option<CreateConfig>,
    create_project: Option<creation::CreateProjectConfig>,
    task_id: Option<String>,
    authorization_path: Option<std::path::PathBuf>,
    collaboration_grant: Option<Value>,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    Author,
    Agent,
}
#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct CreateConfig {
    title: String,
    locale: String,
    operation_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    work_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    metadata: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    creation_source: Option<Value>,
}

pub struct Kernel {
    store: Store,
    config: Value,
    config_sha: String,
    author: bool,
    workspace_execution: bool,
    execution_client: Option<String>,
    execution_work: Option<Value>,
    impact_read_bindings: Vec<Value>,
    external_impact_owners: Vec<Kernel>,
    resolved_proposal_source: Option<(Value, Value)>,
    resolved_work_change_method: Option<Value>,
    workspace_path: std::path::PathBuf,
    authorization_path: Option<std::path::PathBuf>,
    collaboration_grant: Option<Value>,
    task_id: Option<String>,
    management_grant: Option<Value>,
    #[cfg(test)]
    model_service_directory: Option<std::path::PathBuf>,
}


fn bytes(value: &Value) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec_pretty(value)?)
}
pub(crate) fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::new("invalid_input", format!("缺少或无效字段：{field}")))
}
fn integer(value: &Value, field: &str) -> Result<u64> {
    value
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| Error::new("invalid_input", format!("缺少或无效字段：{field}")))
}
fn stage_blueprint_snapshot(store: &Store, bp: &Value, changes: &mut Changes) -> Result<()> {
    let revision = integer(bp, "revision")?;
    let path = format!("shared/blueprint-revisions/{revision}.json");
    let record = format!(".hetu/blueprints/{revision}.json");
    store.directory("shared/blueprint-revisions")?;
    store.directory(".hetu/blueprints")?;
    let content = bytes(bp)?;
    let descriptor = json!({"schema_version":"1.0.0","blueprint_id":bp["blueprint_id"],"revision":revision,"path":path,"sha256":digest(&content)});
    let has_content = store.exists(&path)?;
    let has_record = store.exists(&record)?;
    ensure(
        has_content == has_record,
        "hetu.integrity_failure",
        "设定集历史修订记录不完整，保留文件并停止写入。",
    )?;
    if has_content {
        ensure(
            store.read(&path)? == content && store.json(&record)? == descriptor,
            "hetu.integrity_failure",
            "设定集历史修订已被改写，不能覆盖历史。",
        )?;
    } else {
        changes.insert(path, content);
        changes.insert(record, bytes(&descriptor)?);
    }
    Ok(())
}
fn schema(value: &Value, schema: &Value) -> Result<()> {
    let validator = jsonschema::validator_for(schema)
        .map_err(|_| Error::new("hetu.integrity_failure", "内置输入合同无效。"))?;
    if let Some(error) = validator.iter_errors(value).next() {
        return Err(Error::new(
            "invalid_input",
            format!("输入不符合合同：{}", error.instance_path),
        ));
    }
    Ok(())
}
pub(crate) fn validate_action_input(action: &str, input: &Value) -> Result<()> {
    static VALIDATORS: OnceLock<BTreeMap<String, OnceLock<jsonschema::Validator>>> =
        OnceLock::new();
    let validators = VALIDATORS.get_or_init(|| {
        raw_catalog()["actions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| (item["name"].as_str().unwrap().to_owned(), OnceLock::new()))
            .collect()
    });
    // 打开单个任务无需先编译整个动作目录；每个动作仍使用同一份完整输入合同。
    let validator = validators[action].get_or_init(|| {
        let descriptor = catalog::descriptor(action).expect("registered action");
        jsonschema::validator_for(&descriptor["input_schema"]).expect("embedded action validator")
    });
    if let Some(error) = validator.iter_errors(input).next() {
        return Err(Error::new(
            "invalid_input",
            format!("输入不符合合同：{}", error.instance_path),
        ));
    }
    Ok(())
}
fn operation_path(action: &str, key: &str, author: bool) -> String {
    format!(
        ".hetu/operations/{}.json",
        digest(format!(
            "{}\0{action}\0{key}",
            if author { "author" } else { "agent" }
        ))
    )
}

impl Kernel {
    /// 只供可信入口组装；业务请求中不能提供 mode、actor 或作者批准。
    pub fn open(config: Value) -> Result<Self> {
        let options: OpenConfig = serde_json::from_value(config)?;
        Self::open_options(options, None)
    }
    pub(crate) fn open_execution(config: Value) -> Result<Self> {
        let mut options: OpenConfig = serde_json::from_value(config)?;
        ensure(options.mode == Mode::Agent, "invalid_input", "工作区执行保留 Agent 身份。")?;
        options.workspace_execution = true;
        Self::open_options(options, None)
    }
    pub(crate) fn open_execution_as(config: Value, client: &str) -> Result<Self> {
        ensure(matches!(client, "codex" | "claude-code" | "workbuddy" | "generic"), "invalid_input", "客户端标识无效。")?;
        let mut kernel = Self::open_execution(config)?;
        kernel.execution_client = Some(client.to_owned());
        Ok(kernel)
    }
    pub(crate) fn execution_client(&self) -> Option<&str> {
        self.execution_client.as_deref()
    }
    pub(crate) fn has_workspace_authority(&self) -> bool {
        self.author || self.workspace_execution
    }
    pub(crate) fn execution_descriptor(action: &str) -> Option<Value> {
        if action == "hetu.work_changes.drafts.capture" {
            return None;
        }
        catalog::descriptor(action).cloned()
    }
    // 仅稳定入口可组装窄管理授权；公开 OpenConfig 不接受作者或权限提升字段。
    pub(crate) fn open_managed(config: Value, binding: Value) -> Result<Self> {
        let options: OpenConfig = serde_json::from_value(config)?;
        ensure(
            options.mode == Mode::Agent && options.task_id.is_none(),
            "forbidden",
            "管理连接必须保持 Agent 身份。",
        )?;
        let path = options
            .creation_project_path
            .as_deref()
            .or(options.workspace_path.as_deref())
            .unwrap_or("");
        crate::collaboration::authoring::check_management(&binding, Path::new(path), None)?;
        Self::open_options(options, Some(binding))
    }
    fn open_options(options: OpenConfig, management_grant: Option<Value>) -> Result<Self> {
        if options.creation_project_path.is_some() {
            ensure(
                options.workspace_path.is_none() && options.create.is_none(),
                "invalid_input",
                "筹备与作品范围必须二选一。",
            )?;
            return Self::open_creation_project(options, management_grant);
        }
        ensure(
            options.create_project.is_none(),
            "invalid_input",
            "创建筹备必须选择筹备目录。",
        )?;
        let workspace_path = options.workspace_path.as_deref().unwrap_or("");
        ensure(
            !workspace_path.is_empty(),
            "invalid_input",
            "请选择工作区。",
        )?;
        let path = Path::new(workspace_path);
        let author = options.mode == Mode::Author;
        if let Some(create) = &options.create {
            ensure(
                author || options.workspace_execution || management_grant.is_some(),
                "forbidden",
                "Agent 不能创建或任意选择工作区。",
            )?;
            ensure(
                matches!(
                    create.work_type.as_deref().unwrap_or("novel"),
                    "novel" | "drama" | "video"
                ),
                "invalid_input",
                "作品类型无效。",
            )?;
            ensure(
                create.work_type.as_deref().unwrap_or("novel") == "novel"
                    || create.metadata.is_none(),
                "invalid_input",
                "剧本和视频不使用小说资料合同。",
            )?;
            ensure(
                !create.title.trim().is_empty() && create.title.chars().count() <= 200,
                "invalid_input",
                "作品名称不能为空或超过 200 字。",
            )?;
            ensure(
                matches!(create.locale.as_str(), "zh-CN" | "en"),
                "invalid_input",
                "作品语言无效。",
            )?;
            ensure(
                !create.operation_key.is_empty() && create.operation_key.len() <= 128,
                "invalid_input",
                "创建工作区需要有效操作键。",
            )?;
            if let Some(metadata) = &create.metadata {
                schema(metadata, &domain::novel::definition("metadata"))?;
                domain::novel::validate_metadata(metadata)?;
                ensure(
                    metadata["title"] == create.title && metadata["language_tag"] == create.locale,
                    "invalid_input",
                    "作品初始资料与创建名称、语言不一致。",
                )?;
            }
            if let Some(source) = &create.creation_source {
                schema(source, &creative_tasks::definition("creation_source"))?;
            }
            if !path.exists() {
                std::fs::create_dir(path)?;
            }
        }
        let store = Store::open(path)?;
        let empty = std::fs::read_dir(path)?.next().is_none();
        if empty {
            ensure(
                options.create.is_some(),
                "not_found",
                "此目录不是河图洛书工作区。",
            )?;
            store.directory(".hetu/transactions")?;
            store.directory(".hetu/operations")?;
        } else if store.exists(".heturc.json")? {
            let config = store.json(".heturc.json")?;
            ensure(
                config["schema_version"] == "1.0.0"
                    && config["blueprint_path"] == "shared/blueprint.json",
                "unsupported_version",
                "此目录不是支持的河图洛书工作区。",
            )?;
            for path in [
                ".hetu/transactions",
                ".hetu/operations",
                ".hetu/audit",
                ".hetu/cache",
            ] {
                store.directory(path)?;
            }
            for package in PACKAGES {
                for child in ["documents", "drafts"] {
                    store.directory(&format!("packages/{package}/{child}"))?;
                }
            }
        }
        let _lock = if empty || options.create.is_some() {
            Some(store.lock()?)
        } else {
            None
        };
        if _lock.is_some() {
            store.recover()?;
        }
        if empty {
            let create = options.create.as_ref().unwrap();
            let work_type = create.work_type.as_deref().unwrap_or("novel");
            let mut config = json!({"schema_version":"1.0.0","workspace_id":id("workspace"),"title":create.title,"work_type":work_type,"locale":create.locale,"blueprint_path":"shared/blueprint.json","packages":PACKAGES});
            if work_type == "novel" {
                config["novel_path"] = json!("packages/novel/novel.json");
            }
            for directory in ["shared", "exports", ".hetu/audit", ".hetu/cache"] {
                store.directory(directory)?;
            }
            for package in PACKAGES {
                for child in ["documents", "drafts"] {
                    store.directory(&format!("packages/{package}/{child}"))?;
                }
            }
            for path in [
                "novel/outlines",
                "novel/annotations",
                "novel/plot",
                "drama/skeletons",
                "drama/comparisons",
                "drama/reports",
                "music-cue/cues",
                "music-cue/assets",
                "visual-prompt/cues",
                "visual-prompt/assets",
            ] {
                store.directory(&format!("packages/{path}"))?;
            }
            let created_at = now();
            let blueprint = json!({"schema_version":"1.0.0","blueprint_id":id("blueprint"),"revision":1,"lock":{"locked":false,"changed_at":created_at,"actor_ref":AUTHOR},"characters":[],"factions":[],"locations":[],"timeline":[],"world":[],"rules":[]});
            let bp_bytes = bytes(&blueprint)?;
            let action = "hetu.workspaces.create";
            let input = serde_json::to_value(create)?;
            let input_digest = Self::input_digest(&input)?;
            let mut receipt = domain::success(
                action,
                config["workspace_id"].as_str().unwrap(),
                json!({"workspace":config}),
            );
            let op = Self::operation(&create.operation_key, &input_digest);
            receipt["operation"] = op.clone();
            let mut changes = Changes::new();
            if work_type == "novel" {
                novels::stage_initial_novel(
                &store,
                &config["workspace_id"],
                create.metadata.clone().unwrap_or_else(|| json!({"title":create.title,"author_name":"","synopsis":"","genre":"","language_tag":create.locale,"status":"planning"})),
                Vec::new(),
                &mut changes,
            )?;
            }
            stage_blueprint_snapshot(&store, &blueprint, &mut changes)?;
            changes.insert(".heturc.json".into(), bytes(&config)?);
            changes.insert(".hetu/workspace-properties.json".into(), bytes(&json!({"schema_version":"1.0.0","workspace_id":config["workspace_id"],"created_at":created_at,"updated_at":created_at}))?);
            if let Some(source) = &create.creation_source {
                changes.insert(".hetu/creation-source.json".into(), bytes(source)?);
            }
            changes.insert("shared/blueprint.json".into(), bp_bytes.clone());
            changes.insert(
                ".hetu/blueprint-head.json".into(),
                bytes(&json!({"revision":1,"sha256":digest(&bp_bytes)}))?,
            );
            changes.insert(
                ".gitignore".into(),
                b".hetu/transactions/\n.hetu/cache/\n.hetu/git/\n.hetu/operations/\n.hetu/audit/\n.hetu/deliveries/\n.hetu/agent-proposals/\n.hetu/workspace.lock\n.hetu/visibility.lock\n.hetu/workspace-properties.json\n.hetu/work-activity/\nexports/\n.DS_Store\n"
                    .to_vec(),
            );
            changes.insert(operation_path(action, &create.operation_key, author), bytes(&json!({"operation_id":op["id"],"action":action,"actor_scope":if author {"author"} else {"agent"},"key":create.operation_key,"input_digest":input_digest,"result":receipt}))?);
            store.transaction(&changes)?;
        }
        let _read = store.read_lock()?;
        let config_bytes = store.read(".heturc.json")?;
        let config: Value = serde_json::from_slice(&config_bytes)?;
        ensure(
            config["schema_version"] == "1.0.0",
            "unsupported_version",
            "工作区格式版本不受支持。",
        )?;
        checked_id(text(&config, "workspace_id")?, "workspace")?;
        ensure(
            config["blueprint_path"] == "shared/blueprint.json"
                && (config["novel_path"].is_null()
                    || config["novel_path"] == "packages/novel/novel.json")
                && (config["packages"] == json!(PACKAGES)
                    || config["packages"] == json!(LEGACY_PACKAGES)),
            "hetu.integrity_failure",
            "内容包与设定集路径不符合工作区合同。",
        )?;
        if let Some(create) = options.create {
            let original = store.json(&operation_path(
                "hetu.workspaces.create",
                &create.operation_key,
                author,
            ))?;
            ensure(
                original["input_digest"] == Self::input_digest(&serde_json::to_value(&create)?)?,
                "idempotency_conflict",
                "此目录已创建，原操作参数不一致。",
            )?;
        }
        let kernel = Self {
            #[cfg(test)]
            model_service_directory: None,
            store,
            config,
            config_sha: digest(config_bytes),
            author,
            workspace_execution: options.workspace_execution,
            execution_client: None,
            execution_work: None,
            impact_read_bindings: Vec::new(),
            external_impact_owners: Vec::new(),
            resolved_proposal_source: None,
            resolved_work_change_method: None,
            workspace_path: path.canonicalize()?,
            authorization_path: options.authorization_path,
            collaboration_grant: options.collaboration_grant,
            task_id: options.task_id,
            management_grant,
        };
        kernel.blueprint()?;
        kernel.check_task_session()?;
        Ok(kernel)
    }
    pub fn scope(&self) -> &str {
        self.config[if self.is_creation_project() {
            "project_id"
        } else {
            "workspace_id"
        }]
        .as_str()
        .unwrap()
    }
    pub fn scope_kind(&self) -> &str {
        if self.is_creation_project() {
            "creation_project"
        } else {
            "workspace"
        }
    }
    pub fn bound_task(&self) -> Option<&str> {
        self.task_id.as_deref()
    }
    pub(crate) fn is_author(&self) -> bool {
        self.author
    }
    pub(crate) fn root_path(&self) -> &Path {
        &self.workspace_path
    }
    pub fn task_action_catalog() -> Value {
        Self::task_action_metadata(true, None)
    }
    pub(crate) fn task_action_metadata(include_schema: bool, exact: Option<&str>) -> Value {
        catalog::select(include_schema, exact, |action| creative_tasks::TASK_ACTIONS
            .contains(&action["name"].as_str().unwrap_or("")) && action["author_only"] == false)
    }
    pub fn collaboration_action_catalog() -> Value {
        Self::collaboration_action_metadata(true, None)
    }
    pub(crate) fn collaboration_action_metadata(include_schema: bool, exact: Option<&str>) -> Value {
        catalog::select(include_schema, exact, |action| action["scopes"].as_array()
            .is_some_and(|scopes| scopes.iter().any(|scope| scope == "collaboration")))
    }
    pub(crate) fn management_action_metadata(include_schema: bool, exact: Option<&str>) -> Value {
        json!(
            catalog::select(include_schema, exact, |action| crate::collaboration::authoring::management_action(
                    action["name"].as_str().unwrap_or("")
                ))
                .as_array().unwrap().iter()
                .cloned()
                .map(|mut action| {
                    // 此目录描述精确授权下的 Agent 变体，不沿用作者入口的身份标记。
                    action["author_only"] = json!(false);
                    action
                })
                .collect::<Vec<_>>()
        )
    }
    pub(crate) fn management_binding(&self) -> Option<&Value> {
        self.management_grant.as_ref()
    }
    fn management_allows(&self, action: &str) -> bool {
        self.management_grant.as_ref().is_some_and(|binding| {
            crate::collaboration::authoring::check_management(
                binding,
                &self.workspace_path,
                Some(action),
            )
            .is_ok()
        })
    }
    fn is_creation_project(&self) -> bool {
        self.config.get("project_id").is_some()
    }
    fn config_path(&self) -> &str {
        if self.is_creation_project() {
            ".hetu-project.json"
        } else {
            ".heturc.json"
        }
    }
    fn action_available(&self, action: &Value) -> bool {
        if self.workspace_execution {
            return action["scopes"].as_array().map_or(!self.is_creation_project(), |scopes| scopes.iter().any(|scope| scope == self.scope_kind()));
        }
        if action["name"] == "hetu.creative_tasks.submit_result"
            && self.task_id.is_some()
            && self.resource_task_access().is_ok()
        {
            return false;
        }
        let name = action["name"].as_str().unwrap_or("");
        let in_scope = action["scopes"]
            .as_array()
            .map_or(!self.is_creation_project(), |scopes| {
                scopes.iter().any(|s| s == self.scope_kind())
            });
        if self.management_grant.is_some() {
            return in_scope && self.management_allows(name);
        }
        in_scope
            && if self.task_id.is_some() {
                creative_tasks::TASK_ACTIONS.contains(&name)
                    && (!name.starts_with("hetu.resources.") || self.resource_task_access().is_ok())
            } else {
                self.author
                    || (name == "hetu.creative_tasks.preview_prompt"
                        || !name.starts_with("hetu.creative_tasks."))
                        && !name.starts_with("hetu.interactions.")
                        && !name.starts_with("hetu.working_copies.")
                        && !name.starts_with("hetu.task_feedback.")
                        && !name.starts_with("hetu.task_context.")
                        && !name.starts_with("hetu.task_checkpoint.")
                        && !name.starts_with("hetu.task_executions.")
                        && name != "hetu.creative_tasks.assess"
                        && !name.starts_with("hetu.models.")
                        && !name.starts_with("hetu.model_tasks.")
                        && !matches!(name, "hetu.resources.create" | "hetu.resources.update")
            }
    }
    fn operation_record_path(&self, action: &str, key: &str) -> String {
        if let Some(binding) = &self.management_grant {
            if binding["work_ref"].is_object() {
                return operation_path(
                    action,
                    &format!("{}\0{key}", binding["grant_id"].as_str().unwrap_or("")),
                    self.author,
                );
            }
        }
        match &self.task_id {
            Some(task) => operation_path(action, &format!("{task}\0{key}"), self.author),
            None => operation_path(action, key, self.author),
        }
    }
    pub fn request(&self, request: Value) -> Value {
        self.request_cancellable(request, &||false)
    }
    pub(crate) fn with_impact_read_bindings(mut self, bindings: Vec<Value>) -> Self {
        self.impact_read_bindings = bindings;
        self
    }
    pub(crate) fn with_external_impact_owners(mut self, owners: Vec<Self>) -> Self {
        self.external_impact_owners = owners;
        self
    }
    pub(crate) fn with_resolved_proposal_source(mut self, evidence: Value, grant: Value) -> Self {
        self.resolved_proposal_source = Some((evidence, grant));
        self
    }
    pub(crate) fn with_resolved_work_change_method(mut self, method: Value) -> Self {
        self.resolved_work_change_method = Some(method);
        self
    }
    pub fn request_cancellable(&self, request: Value, cancelled: &dyn Fn() -> bool) -> Value {
        self.request_observed(request, cancelled, true)
    }
    pub(crate) fn request_untracked(&self, request: Value) -> Value {
        self.request_observed(request, &||false, false)
    }
    pub(crate) fn record_rejected_task_request(&self, request: &Value, result: &Value) -> Result<()> {
        if let Some(mut attempt)=self.begin_task_attempt(request)? { attempt.finish(result)?; }
        Ok(())
    }
    fn request_observed(&self, request: Value, cancelled: &dyn Fn() -> bool, track: bool) -> Value {
        let action = request
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("hetu.request.invalid")
            .to_owned();
        let mut attempt = match if track { self.begin_task_attempt(&request) } else { Ok(None) } {
            Ok(attempt) => attempt,
            Err(error) => {
                let mut result = domain::failure(&action,self.scope(),&Error::new(error.code,
                    "未能记录执行开始，本次业务未执行；修复记录存储后保留原输入与键继续。"));
                crate::machine::recovery(&mut result,&action,&request["input"]);
                return result;
            }
        };
        let execution = if cancelled() { Err(Error::new("cancelled","请求在业务执行前取消。")) } else { self.execute(&request,cancelled) };
        let mut output = match execution {
            Ok(value) => value,
            Err(error) => domain::failure(&action, self.scope(), &error),
        };
        if let Some(metadata) = catalog::descriptor(&action)
        {
            output["contract_revision"] = metadata["contract_revision"].clone();
        }
        crate::machine::recovery(&mut output, &action, &request["input"]);
        // 已完成事务的回执不受日志终态写入失败影响；原操作始终可回读。
        if let Some(attempt) = &mut attempt { let _ = attempt.finish(&output); }
        output
    }
    fn input_digest(input: &Value) -> Result<String> {
        let mut fixed = input.clone();
        if let Some(object) = fixed.as_object_mut() {
            object.remove("operation_key");
        }
        Ok(format!(
            "sha256:{}",
            digest(serde_json_canonicalizer::to_vec(&fixed)?)
        ))
    }
    fn operation(key: &str, input_digest: &str) -> Value {
        json!({"id":id("op"),"key":key,"input_digest":input_digest,"recover_action":"hetu.operations.get"})
    }
    fn execute(&self, request: &Value, cancelled: &dyn Fn()->bool) -> Result<Value> {
        schema(
            request,
            &json!({"type":"object","additionalProperties":false,"required":["action","contract_revision","input"],"properties":{"action":{"type":"string"},"contract_revision":{"type":"string"},"input":{"type":"object"}}}),
        )?;
        let action = text(request, "action")?;
        let metadata = catalog::descriptor(action)
            .ok_or_else(|| Error::new("hetu.capability_unavailable", "此构建尚未实现该动作。"))?;
        ensure(
            self.action_available(metadata),
            "forbidden",
            "此连接没有该范围或任务的操作权限。",
        )?;
        ensure(
            request["contract_revision"] == metadata["contract_revision"],
            "unsupported_version",
            "动作合同修订不受支持，请重新读取能力目录。",
        )?;
        let input = &request["input"];
        validate_action_input(action, input)?;
        self.check_work_access(action, input)?;
        ensure(
            !metadata["author_only"].as_bool().unwrap()
                || self.has_workspace_authority()
                || self.management_allows(action),
            "forbidden",
            "此动作仅允许作者在可信本机入口操作。",
        )?;
        if self.management_grant.is_some() {
            ensure(
                action != "hetu.documents.create" || input["content"] == "",
                "forbidden",
                "管理授权只能创建空章节，正文须经过参考稿与作者采纳。",
            )?;
        }
        if matches!(action, "hetu.creative_tasks.preview_prompt" | "hetu.creative_tasks.prepare")
            && let Some(client) = self.execution_client.as_deref().or_else(|| self.management_grant.as_ref().and_then(|binding| binding["client_adapter"].as_str()))
        {
            ensure(input["client_adapter"] == if client == "generic" { "other" } else { client },
                "forbidden", "当前连接不能替其他 Agent 准备任务。")?;
        }
        if action == "hetu.agent_operations.execute" {
            if let Some(result) = self.execute_proposal_effect(input, metadata)? {
                return Ok(result);
            }
        }
        if matches!(action, "hetu.bundles.export" | "hetu.documents.export") {
            return self.execute_delivery(action, input, metadata);
        }
        if matches!(
            action,
            "hetu.models.list"
                | "hetu.model_tasks.submit"
                | "hetu.model_tasks.get"
                | "hetu.model_tasks.collect"
        ) {
            return self.execute_model_network(action, input);
        }
        if matches!(action, "hetu.plugins.capabilities" | "hetu.plugins.invoke") {
            return Ok(domain::success(action, self.scope(), self.execute_open_plugin(action, input, cancelled)?));
        }
        if action.starts_with("hetu.plugin_access.") {
            return Ok(domain::success(
                action,
                self.scope(),
                self.execute_plugin_access(action, input, cancelled)?,
            ));
        }
        let write = metadata["effect"] != "read"
            && !(action == "hetu.plot.extract" && input["save_result"] == false)
            && !(action == "hetu.drama.compare" && input["save_result"] == false)
            && !(action == "hetu.validation.run" && input["save_report"] == false);
        let _external_locks = self.lock_external_impact_owners(write)?;
        let _lock = if write {
            self.store.lock()?
        } else {
            self.store.read_lock()?
        };
        if write {
            self.store.recover()?;
        }
        ensure(
            digest(self.store.read(self.config_path())?) == self.config_sha,
            "revision_conflict",
            "工作区配置被外部修改，请重新打开并审阅。",
        )?;
        self.check_task_session()?;
        // 获得作品锁后再次核对对象归属，不能沿用等待锁之前的读取结果。
        self.check_work_access(action, input)?;
        let key = if write {
            text(input, "operation_key")?
        } else {
            ""
        };
        let input_digest = Self::input_digest(input)?;
        let op_path = self.operation_record_path(action, key);
        // 原键先于 CAS。成功后重复请求不因当前修订已前进而失去回执。
        if write && self.store.exists(&op_path)? {
            let previous = self.store.json(&op_path)?;
            self.check_operation_task(&previous)?;
            ensure(
                previous["result"]["contract_revision"] == metadata["contract_revision"],
                "idempotency_conflict",
                "原操作属于其他合同修订，请查询原回执，不重新执行。",
            )?;
            ensure(
                previous["input_digest"] == input_digest,
                "idempotency_conflict",
                "原操作键已绑定其他输入，不能复用。",
            )?;
            self.check_impact_operation_receipt(&previous)?;
            return Ok(previous["result"].clone());
        }
        if action == "hetu.git.snapshot" && input["phase"] == "execute" {
            return self.execute_git_snapshot(input, &op_path, &input_digest);
        }
        if matches!(
            action,
            "hetu.creation_projects.create_novel"
                | "hetu.creation_projects.create_drama"
                | "hetu.creation_projects.create_video"
        ) {
            return self.execute_create_work(action, input, &op_path, &input_digest);
        }
        let mut changes = Changes::new();
        let data = if action == "hetu.assets.upload_append" {
            self.append_asset_upload(input, &mut changes, cancelled)?
        } else {
            self.dispatch(action, input, &mut changes)?
        };
        let mut output = domain::success(action, self.scope(), data);
        output["contract_revision"] = metadata["contract_revision"].clone();
        if action == "hetu.git.snapshot" && input["phase"] == "prepare" {
            output["status"] = json!("pending");
        }
        if matches!(
            action,
            "hetu.plot.extract" | "hetu.plot.correct" | "hetu.plot.get"
        ) && output["data"]["plot"]["coverage"]["status"] == "partial"
        {
            output["status"] = json!("partial");
        }
        if matches!(
            action,
            "hetu.validation.run"
                | "hetu.reports.get"
                | "hetu.reviews.validate"
                | "hetu.documents.validate"
        ) && output["data"]["report"]["status"] == "partial"
        {
            output["status"] = json!("partial");
        }
        if action.starts_with("hetu.drama.")
            && (output["data"]["skeleton"]["status"] == "partial"
                || output["data"]["comparison"]["status"] == "partial")
        {
            output["status"] = json!("partial");
        }
        if action.starts_with("hetu.drama.")
            && output["data"]["mapping"]["coverage_status"] == "partial"
        {
            output["status"] = json!("partial");
        }
        if write {
            let operation = Self::operation(key, &input_digest);
            output["operation"] = operation.clone();
            let record = json!({"operation_id":operation["id"],"action":action,"key":key,"input_digest":input_digest,"actor_scope":if self.author { "author" } else { "agent" },"result":output});
            let mut record = record;
            self.bind_operation_scope(&mut record);
            changes.insert(op_path, bytes(&record)?);
            changes.insert(format!(".hetu/audit/{}.json", operation["id"].as_str().unwrap()), bytes(&json!({"schema_version":"1.0.0","operation_id":operation["id"],"action":action,"actor_ref":self.actor(),"input_digest":input_digest,"created_at":now(),"status":output["status"]}))?);
            self.stage_workspace_properties(&mut changes)?;
            let _source_grant = self.lock_proposal_source(action, input, &changes)?;
            if matches!(action, "hetu.assets.upload_append" | "hetu.assets.upload_discard") {
                ensure(!cancelled(), "cancelled", "媒体传输在提交前取消，请回读原传输。")?;
            }
            if action == "hetu.assets.upload_discard" {
                let id = text(&input["upload_ref"], "upload_id")?;
                self.store.transaction_with_upload_discard(&changes, Some(id))?;
            } else {
                self.store.transaction(&changes)?;
            }
        }
        Ok(output)
    }
    fn bind_operation_scope(&self, record: &mut Value) {
        if let Some(task) = &self.task_id {
            record["task_id"] = json!(task);
        }
        if let Some(binding) = &self.management_grant {
            if binding["work_ref"].is_object() {
                record["management_grant_id"] = binding["grant_id"].clone();
            }
        }
    }
    fn actor(&self) -> &str {
        if self.author { AUTHOR } else { AGENT }
    }
    fn blueprint(&self) -> Result<Value> {
        let bytes = self.store.read("shared/blueprint.json")?;
        let head = self.store.json(".hetu/blueprint-head.json")?;
        ensure(
            head["sha256"] == digest(&bytes),
            "hetu.integrity_failure",
            "设定集被外部修改，请审阅差异，不自动信任或覆盖。",
        )?;
        let bp: Value = serde_json::from_slice(&bytes)?;
        ensure(
            bp["revision"] == head["revision"],
            "hetu.integrity_failure",
            "设定集修订不一致。",
        )?;
        self.validate_blueprint(&bp)?;
        Ok(bp)
    }
    fn validate_blueprint(&self, bp: &Value) -> Result<()> {
        blueprint::validate(bp)?;
        let mut sources = BTreeMap::new();
        for source in blueprint::source_refs(bp) {
            let document = checked_id(text(source, "document_id")?, "doc")?;
            let revision = checked_id(text(source, "revision_id")?, "rev")?;
            let key = (document, revision);
            if !sources.contains_key(&key) {
                sources.insert(key.clone(), self.document_content(&key.0, Some(&key.1))?);
            }
            let content = sources[&key]["content"].as_str().unwrap();
            let start = usize::try_from(integer(source, "byte_start")?)
                .map_err(|_| Error::new("hetu.invalid_source_ref", "来源范围超过支持上限。"))?;
            let end = usize::try_from(integer(source, "byte_end")?)
                .map_err(|_| Error::new("hetu.invalid_source_ref", "来源范围超过支持上限。"))?;
            ensure(
                content.get(start..end) == source["quote"].as_str(),
                "hetu.invalid_source_ref",
                "来源范围必须位于完整 UTF-8 字符边界，且原文引句完全一致。",
            )?;
        }
        for rule in bp["rules"].as_array().unwrap() {
            for reference in rule["scope"]["document_ids"].as_array().unwrap() {
                self.document(reference.as_str().unwrap())?;
            }
        }
        Ok(())
    }
    fn blueprint_revision(&self, revision: Option<u64>) -> Result<(Value, String)> {
        let current = self.blueprint()?;
        let number = revision.unwrap_or(integer(&current, "revision")?);
        if current["revision"] == number {
            return Ok((current, digest(self.store.read("shared/blueprint.json")?)));
        }
        ensure(
            self.store
                .entries("shared")?
                .iter()
                .any(|entry| entry == "blueprint-revisions"),
            "not_found",
            "此设定集历史修订不存在。",
        )?;
        let path = format!("shared/blueprint-revisions/{number}.json");
        let record = self
            .store
            .json(&format!(".hetu/blueprints/{number}.json"))?;
        let content = self.store.read(&path)?;
        let sha = digest(&content);
        ensure(
            record["path"] == path
                && record["revision"] == number
                && record["blueprint_id"] == current["blueprint_id"]
                && record["sha256"] == sha,
            "hetu.integrity_failure",
            "设定集历史记录与摘要不一致。",
        )?;
        let bp: Value = serde_json::from_slice(&content)?;
        ensure(
            bp["revision"] == number && bp["blueprint_id"] == current["blueprint_id"],
            "hetu.integrity_failure",
            "历史设定集的身份或修订不一致。",
        )?;
        self.validate_blueprint(&bp)?;
        Ok((bp, sha))
    }
    fn expected_blueprint(&self, expected: &Value) -> Result<Value> {
        let bp = self.blueprint()?;
        let sha = digest(self.store.read("shared/blueprint.json")?);
        ensure(
            expected["revision"] == bp["revision"]
                && expected["sha256"] == sha
                && (expected["blueprint_id"].is_null()
                    || expected["blueprint_id"] == bp["blueprint_id"]),
            "revision_conflict",
            "设定集版本已变化，请重新比较。",
        )?;
        Ok(bp)
    }
    fn save_blueprint(&self, bp: &Value, changes: &mut Changes) -> Result<()> {
        self.validate_blueprint(bp)?;
        let bp_bytes = bytes(bp)?;
        ensure(
            bp_bytes.len() <= 16 * 1024 * 1024,
            "hetu.budget_exceeded",
            "设定集超过当前读取与保存预算。",
        )?;
        stage_blueprint_snapshot(&self.store, &self.blueprint()?, changes)?;
        stage_blueprint_snapshot(&self.store, bp, changes)?;
        changes.insert(
            ".hetu/blueprint-head.json".into(),
            bytes(&json!({"revision":bp["revision"],"sha256":digest(&bp_bytes)}))?,
        );
        changes.insert("shared/blueprint.json".into(), bp_bytes);
        Ok(())
    }
    fn dispatch(&self, action: &str, input: &Value, changes: &mut Changes) -> Result<Value> {
        if action.starts_with("hetu.blueprints.") && input["work_ref"].is_object() {
            return self.dispatch_work_blueprint(action, input, changes);
        }
        match action {
            "hetu.plugin_results.list" => return self.retained_plugin_results(input),
            "hetu.plugin_results.get" => return self.retained_plugin_result(input),
            "hetu.works.list" => return self.list_works(input),
            "hetu.works.get" => return self.get_work(input),
            "hetu.work_links.create" => return self.create_work_link(input, changes),
            "hetu.work_links.list" => return self.list_work_links(input),
            "hetu.work_links.get" => return self.get_work_link(input),
            "hetu.work_links.update_source" => return self.update_work_link_source(input, changes),
            "hetu.work_links.set_archived" => return self.set_work_link_archived(input, changes),
            "hetu.baseline.inspect" => return crate::baseline::inspect(),
            "hetu.video.media.save" => return self.save_video_media(input, changes),
            "hetu.video.media.get" => return self.get_video_media(input),
            "hetu.video.media.list" => return self.list_video_media(input),
            "hetu.video.feedback.save" => return self.save_video_feedback(input, changes),
            "hetu.video.feedback.list" => return self.list_video_feedback(input),
            "hetu.video.decisions.preview" => return self.preview_video_decision(input),
            "hetu.video.decisions.save" => return self.save_video_decision(input, changes),
            "hetu.video.decisions.get" => return self.get_video_decision(input),
            "hetu.video.decisions.history" => return self.video_decision_history(input),
            "hetu.video.delivery.preview" => return self.preview_video_delivery(input),
            "hetu.assets.read_blob" => return self.read_asset_blob(input),
            "hetu.video.projects.create" => return self.create_video_project(input, changes),
            "hetu.video.projects.get" => return self.get_video_project(input),
            "hetu.video.projects.update" => return self.update_video_project(input, changes),
            "hetu.video.episodes.create" => return self.create_video_episode(input, changes),
            "hetu.video.episodes.get" => return self.get_video_episode(input),
            "hetu.video.episodes.update" => return self.update_video_episode(input, changes),
            "hetu.video.episodes.reorder" => return self.reorder_video_episodes(input, changes),
            _ => {}
        }
        if action == "hetu.handoffs.get" {
            return self.page_handoff(input);
        }
        if action.starts_with("hetu.agent_operations.") {
            return self.dispatch_agent_operations(action, input, changes);
        }
        if action.starts_with("hetu.import_authorizations.") {
            return self.dispatch_import_authorizations(action, input, changes);
        }
        if matches!(
            action,
            "hetu.model_tasks.list"
                | "hetu.model_tasks.prepare"
                | "hetu.model_tasks.approve"
                | "hetu.model_tasks.authorize_usage"
        ) {
            return self.dispatch_model_local(action, input, changes);
        }
        match action {
            "hetu.capabilities.get" => {
                let mut result = json!({"abi_version":1,"schema_version":"1.0.0","scope_ref":{"kind":self.scope_kind(),"id":self.scope()},"task_id":self.task_id,"entry_mode":if self.author { "author" } else { "agent" }});
                result["actions"] = Value::Array(catalog()["actions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|a| self.action_available(a))
                    .map(|action| {
                        let mut action = action.clone();
                        if self.workspace_execution {
                            action["author_only"] = json!(false);
                        }
                        action
                    })
                    .collect());
                Ok(result)
            }
            "hetu.creation_projects.get" => self.get_creation_project(input),
            "hetu.creation_projects.save" => self.save_creation_project(input, changes),
            "hetu.creative_tasks.preview_prompt" | "hetu.image_tasks.preview_prompt" => {
                self.preview_creative_task(input)
            }
            "hetu.collaboration.authorize" => self.authorize_collaboration(input, false),
            "hetu.collaboration.authorize_workspace" => self.authorize_workspace(input),
            "hetu.collaboration.workspace_access" => self.workspace_access(input),
            "hetu.collaboration.revoke" => self.authorize_collaboration(input, true),
            "hetu.collaboration.revoke_management" => self.revoke_management(input),
            "hetu.creative_tasks.prepare" | "hetu.image_tasks.prepare" => {
                self.prepare_creative_task(input, changes)
            }
            "hetu.creative_tasks.get" => self.get_creative_task(input),
            "hetu.creative_tasks.list" => self.list_creative_tasks(input),
            "hetu.creative_tasks.submit_result" => self.submit_creative_result(input, changes),
            "hetu.task_checkpoint.get" => self.get_task_checkpoint(input),
            "hetu.task_checkpoint.save" => self.save_task_checkpoint(input, changes),
            "hetu.task_executions.list" | "hetu.task_executions.get" => self.task_executions(action,input),
            "hetu.creative_tasks.assess" => self.assess_creative_task(input),
            "hetu.creative_tasks.read_candidate" => self.read_task_candidate(input),
            "hetu.working_copies.create" => self.create_working_copy(input, changes),
            "hetu.working_copies.get" => self.get_working_copy(input),
            "hetu.working_copies.list" => self.list_working_copies(input),
            "hetu.working_copies.save" => self.save_working_copy(input, changes),
            "hetu.task_context.list" => self.list_task_context(input),
            "hetu.task_context.read" => self.read_task_context(input),
            "hetu.task_context.search" => self.search_task_context(input),
            "hetu.task_feedback.save" => self.save_task_feedback(input, changes),
            "hetu.task_feedback.list" => self.list_task_feedback(input),
            "hetu.creative_tasks.inspect_inbox" => self.inspect_task_inbox(input, changes),
            "hetu.creative_tasks.close" => self.close_creative_task(input, changes),
            "hetu.creative_tasks.mark_copied" => self.mark_task_copied(input, changes),
            "hetu.interactions.get" => self.get_task_interaction(input),
            "hetu.interactions.save_selection" => self.save_task_selection(input, changes),
            "hetu.workspaces.get" | "hetu.workspaces.list" => self.workspace_info(),
            "hetu.novels.get" => self.get_novel(),
            "hetu.documents.history" => self.document_history(input),
            "hetu.annotations.list" => self.authoring_get("annotations", input),
            "hetu.annotations.save" => self.authoring_save("annotations", input, changes),
            "hetu.outlines.get" => self.authoring_get("outlines", input),
            "hetu.outlines.save" => self.authoring_save("outlines", input, changes),
            "hetu.bundles.preview" => self.preview_bundle(input),
            "hetu.bundles.verify" => self.verify_delivery_bundle(input),
            "hetu.documents.preview_export" => self.preview_document_export(input),
            "hetu.documents.preview_import" => self.preview_document_import(input),
            "hetu.documents.import" => self.import_document(input, changes),
            "hetu.documents.import_batch" => self.import_document_batch(input, changes),
            "hetu.covers.get" => self.get_cover(input),
            "hetu.covers.inspect_file" => self.inspect_cover_file(input),
            "hetu.covers.preview_prompt" => self.preview_cover_prompt(input),
            "hetu.covers.create_request" => self.create_cover_request(input, changes),
            "hetu.covers.list_requests" => self.list_cover_requests(input),
            "hetu.covers.list_candidates" => self.list_cover_candidates(input),
            "hetu.covers.select" => self.select_cover(input, changes),
            "hetu.covers.import_preparation" => self.import_cover_preparation(input, changes),
            "hetu.covers.list_preparations" => self.list_cover_preparations(input),
            "hetu.novels.initialize" => self.initialize_novel(input, changes),
            "hetu.novels.update" => self.update_novel(input, changes, false),
            "hetu.novels.save_structure" => self.update_novel(input, changes, true),
            "hetu.git.status" => self.git_status(input),
            "hetu.git.references" => self.git_references(),
            "hetu.git.read_version" => self.git_version(input),
            "hetu.git.merge_preview" => self.preview_git_collaboration(action, input),
            "hetu.git.branch_create"
            | "hetu.git.branch_switch"
            | "hetu.git.merge"
            | "hetu.git.remote_save"
            | "hetu.git.fetch"
            | "hetu.git.push"
            | "hetu.git.pull" => Err(Error::new(
                "hetu.author_confirmation_required",
                "请通过固定管理方案准备、审阅并执行此版本操作。",
            )),
            "hetu.git.diff" => self.git_diff(input),
            "hetu.git.snapshot_diff" => self.git_snapshot_diff(input),
            "hetu.git.log" => self.git_log(input),
            "hetu.git.get_snapshot" => self.get_git_snapshot(input),
            "hetu.git.list_snapshots" => self.list_git_snapshots(input),
            "hetu.git.init" => self.git_init(input),
            "hetu.git.snapshot" => self.prepare_git_snapshot(input, changes),
            "hetu.git.approve_snapshot" => self.approve_git_snapshot(input),
            "hetu.git.record_snapshot_decision" => self.record_git_snapshot_decision(input),
            "hetu.assets.inspect" => self.inspect_asset(input),
            "hetu.resources.create" => self.create_resource(input, changes),
            "hetu.resources.update" => self.update_resource(input, changes),
            "hetu.resources.get" => self.get_resource(input),
            "hetu.resources.list" => self.list_resources(input),
            "hetu.resources.adopt" => self.change_resource_state(input, "adopted", changes),
            "hetu.resources.archive" => self.change_resource_state(input, "archived", changes),
            "hetu.resource_usages.save" => self.save_resource_usage(input, changes),
            "hetu.resource_usages.list" => self.list_resource_usages(input),
            "hetu.assets.import" => self.import_asset(input, changes),
            "hetu.assets.upload_begin" => self.begin_asset_upload(input, changes),
            "hetu.assets.upload_get" => self.get_asset_upload(input),
            "hetu.assets.upload_discard" => self.discard_asset_upload(input, changes),
            "hetu.assets.update" => self.update_asset(input, changes),
            "hetu.assets.get" => self.get_asset(input),
            "hetu.assets.list" => self.list_media(input, "asset"),
            "hetu.cues.save" => self.save_cue(input, changes),
            "hetu.cues.get" => self.get_cue(input),
            "hetu.cues.list" => self.list_media(input, "cue"),
            "hetu.blueprints.get" => {
                let (bp, sha) = if let Some(sha) = input["sha256"].as_str() {
                    self.blueprint_for_snapshot(integer(input, "revision")?, sha)?
                } else {
                    self.blueprint_revision(input.get("revision").and_then(Value::as_u64))?
                };
                Ok(json!({"blueprint":bp,"revision":bp["revision"],"sha256":sha}))
            }
            "hetu.blueprints.preview_change" | "hetu.blueprints.save" => {
                let current = self.expected_blueprint(&input["expected"])?;
                ensure(
                    current["lock"]["locked"] == false,
                    "hetu.blueprint_locked",
                    "请先由作者解锁设定集。",
                )?;
                let (bp, impact) =
                    blueprint::apply(&current, input["typed_changes"].as_array().unwrap())?;
                self.validate_blueprint(&bp)?;
                if action.ends_with(".save") {
                    self.save_blueprint(&bp, changes)?;
                }
                Ok(
                    json!({"blueprint":bp,"revision":bp["revision"],"sha256":digest(bytes(&bp)?),"impact":impact,"preview":action.ends_with(".preview_change")}),
                )
            }
            "hetu.blueprints.lock" | "hetu.blueprints.unlock" => {
                let mut bp = self.expected_blueprint(&input["expected"])?;
                bp["revision"] = json!(integer(&bp, "revision")?.checked_add(1).ok_or_else(
                    || Error::new("hetu.budget_exceeded", "设定集修订超过支持上限。")
                )?);
                bp["lock"] = json!({"locked":action.ends_with(".lock"),"changed_at":now(),"actor_ref":self.actor(),"reason":input.get("reason").cloned().unwrap_or(json!(""))});
                self.save_blueprint(&bp, changes)?;
                Ok(json!({"blueprint":bp,"revision":bp["revision"],"sha256":digest(bytes(&bp)?)}))
            }
            "hetu.documents.create" => self.create_document(input, changes),
            "hetu.documents.list" => self.list_documents(input),
            "hetu.documents.find_passages" => self.find_document_passages(input),
            "hetu.documents.scene_index" => self.document_scene_index(input),
            "hetu.documents.get" => {
                let mut value = self.document_content(
                    text(input, "document_id")?,
                    input.get("revision_id").and_then(Value::as_str),
                )?;
                // 归属为公开读取投影，不改变持久文档、内部快照或历史摘要。
                value["work_ref"] = if value["document"]["draft_source_id"].is_string() {
                    Value::Null
                } else {
                    self.document_work_ref(&value["document"])?
                        .unwrap_or(Value::Null)
                };
                Ok(value)
            }
            "hetu.documents.save" => self.save_document(input, changes),
            "hetu.documents.rename" => self.rename_document(input, changes),
            "hetu.documents.duplicate" => self.duplicate_document(input, changes),
            "hetu.documents.move_range" => self.move_document_range(input, changes),
            "hetu.documents.move_to_new" => self.move_document_to_new(input, changes),
            "hetu.documents.get_move" => self.get_document_move(input),
            "hetu.documents.restore_move" => self.restore_document_move(input, changes),
            "hetu.work_changes.baseline" => self.get_work_change_baseline(input),
            "hetu.work_changes.state" => self.get_work_transform_state(input),
            "hetu.work_changes.drafts.capture" => self.capture_work_change_draft(input, changes),
            "hetu.work_changes.drafts.read" => self.read_work_change_draft(input),
            "hetu.work_changes.transform" => self.transform_work_change(input),
            "hetu.work_changes.calculate" => self.calculate_work_transform_output(input),
            "hetu.work_changes.methods.save" => Ok(self.save_work_change_method(input, changes)?.0),
            "hetu.work_changes.methods.list" => self.list_work_change_methods(input),
            "hetu.work_changes.methods.get" => self.get_work_change_method(input),
            "hetu.work_changes.methods.preview" => self.preview_work_change_method(input),
            "hetu.work_changes.methods.replay" => self.replay_work_change_method(input),
            "hetu.work_changes.methods.skill_package" => self.package_work_change_method(input),
            "hetu.work_changes.methods.plugin_package" => self.package_work_change_plugin(input),
            "hetu.work_changes.methods.record_use" => Ok(self.record_work_change_method_use(input, changes)?.0),
            "hetu.work_changes.methods.list_uses" => self.list_work_change_method_uses(input),
            "hetu.work_changes.preview" => self.preview_work_change(input),
            "hetu.work_changes.apply" => self.apply_work_change(input, changes),
            "hetu.work_changes.list" => self.list_work_changes(input),
            "hetu.work_changes.get" => self.get_work_change(input),
            "hetu.work_changes.review" => self.review_work_change(input),
            "hetu.work_changes.restore_preview" => self.preview_work_change_restore(input),
            "hetu.work_changes.restore" => self.restore_work_change(input, changes),
            "hetu.novels.snapshot" => self.novel_snapshot(input),
            "hetu.drafts.preview_adoption" => self.preview_adoption(input),
            "hetu.drafts.adopt" => self.adopt_draft(input, changes),
            "hetu.documents.validate" => self.validate_document(input, changes),
            "hetu.documents.preview_finalization" => self.preview_finalization(input),
            "hetu.documents.finalize" => self.finalize_document(input, changes),
            "hetu.documents.withdraw_finalization" => self.withdraw_finalization(input, changes),
            "hetu.documents.lifecycle" => self.document_lifecycle(input),
            "hetu.drafts.submit" => self.submit_draft(input, changes),
            "hetu.drafts.submit_current" => self.submit_current(input, changes),
            "hetu.reviews.begin" => self.begin_review(input, changes),
            "hetu.reviews.get" => self.get_review(input),
            "hetu.reviews.list" => self.list_reviews(input),
            "hetu.reviews.decide" => self.decide_review(input, changes),
            "hetu.reviews.validate" => self.validate_review(input, changes),
            "hetu.drafts.list" => {
                if input["work_ref"].is_object() {
                    self.work_record(&input["work_ref"], None)?;
                }
                let mut drafts = Vec::new();
                for package in PACKAGES {
                    if input.get("package").is_some_and(|p| p != package) {
                        continue;
                    }
                    for name in self.store.entries(&format!("packages/{package}/drafts"))? {
                        checked_id(&name, "draft")?;
                        let draft = self.draft_content(&name)?["draft"].clone();
                        if input["work_ref"].is_object()
                            && self.draft_work_owner(&draft)?.as_ref() != Some(&input["work_ref"])
                        {
                            continue;
                        }
                        if input
                            .get("state")
                            .is_none_or(|state| *state == draft["state"])
                        {
                            drafts.push(draft);
                        }
                    }
                }
                Ok(json!({"drafts":drafts,"next_cursor":null}))
            }
            "hetu.drafts.get" => self.draft_content(text(input, "draft_id")?),
            "hetu.plot.extract" => self.extract_plot(input, changes),
            "hetu.plot.correct" => self.correct_plot(input, changes),
            "hetu.plot.get" => {
                let plot = self.read_plot(text(input, "plot_revision_id")?)?;
                self.plot_result(&plot, true)
            }
            "hetu.plot.list" => self.list_plots(input),
            "hetu.drama.build_skeleton" => self.build_skeleton(input, changes),
            "hetu.drama.projects.create" => self.create_drama_project(input, changes),
            "hetu.drama.projects.get" => self.get_drama_project(input),
            "hetu.drama.projects.list" => self.list_drama_projects(input),
            "hetu.drama.projects.update" => self.update_drama_project(input, changes),
            "hetu.drama.projects.attach" => self.attach_drama_project(input, changes),
            "hetu.drama.episodes.create" => self.create_project_episode(input, changes),
            "hetu.drama.episodes.get" => self.get_drama_episode(input),
            "hetu.drama.episodes.update" => self.update_drama_episode(input, changes),
            "hetu.drama.episodes.reorder" => self.reorder_drama_episodes(input, changes),
            "hetu.drama.get_skeleton" => self.get_skeleton(input),
            "hetu.drama.list_skeletons" => self.list_skeletons(input),
            "hetu.drama.edit_skeleton" => self.edit_skeleton(input, changes),
            "hetu.drama.compare" => self.compare_drama(input, changes),
            "hetu.drama.get_comparison" => self.get_comparison(input),
            "hetu.drama.list_comparisons" => self.list_comparisons(input),
            "hetu.drama.create_script" => self.create_script(input, changes),
            "hetu.drama.get_script_mapping" => self.get_script_mapping(input),
            "hetu.validation.run" => self.run_validation(input, changes),
            "hetu.reports.get" => {
                let report = self.read_report(text(input, "report_id")?)?;
                self.report_result(&report, true)
            }
            "hetu.reports.list" => self.list_reports(input),
            "hetu.findings.disposition" => self.disposition(input, changes),
            "hetu.findings.suggest" | "hetu.findings.suggestions" => {
                self.finding_suggestions(action, input, changes)
            }
            "hetu.operations.get" => {
                let record = if let Some(op_id) = input.get("operation_id").and_then(Value::as_str)
                {
                    checked_id(op_id, "op")?;
                    let mut found = None;
                    for name in self.store.entries(".hetu/operations")? {
                        let record = self.store.json(&format!(".hetu/operations/{name}"))?;
                        if record["operation_id"] == op_id
                            && record["actor_scope"] == if self.author { "author" } else { "agent" }
                        {
                            found = Some(record);
                            break;
                        }
                    }
                    found.ok_or_else(|| Error::new("not_found", "此范围内没有该原操作。"))?
                } else {
                    let path =
                        self.operation_record_path(text(input, "action")?, text(input, "key")?);
                    ensure(
                        self.store.exists(&path)?,
                        "not_found",
                        "此范围内没有该原操作；保留原输入与键。",
                    )?;
                    self.store.json(&path)?
                };
                self.check_operation_task(&record)?;
                self.check_impact_operation_receipt(&record)?;
                crate::machine::operation_view(&record, input)
            }
            _ => Err(Error::new("hetu.capability_unavailable", "动作尚未实现。")),
        }
    }
    fn document_root(&self, document_id: &str) -> Result<String> {
        checked_id(document_id, "doc")?;
        for package in ["novel", "drama"] {
            if self.store.exists(&format!(
                "packages/{package}/documents/{document_id}/document.json"
            ))? {
                return Ok(format!("packages/{package}/documents/{document_id}"));
            }
        }
        Err(Error::new("not_found", "文档不存在。"))
    }
    fn document(&self, document_id: &str) -> Result<Value> {
        if let Some(source) = self.draft_source(document_id)? {
            return Ok(source["document"].clone());
        }
        let mut document = self.store.json(&format!(
            "{}/document.json",
            self.document_root(document_id)?
        ))?;
        if let Some(episode_id) = document["drama_episode_id"].as_str() {
            let (episode, _, _) = self.read_drama_episode(episode_id, None)?;
            ensure(
                episode["document_id"] == document_id,
                "hetu.integrity_failure",
                "剧本文档与分集归属不一致。",
            )?;
            document["title"] = episode["title"].clone();
        }
        Ok(document)
    }
    fn document_content(&self, document_id: &str, revision_id: Option<&str>) -> Result<Value> {
        if let Some(source) = self.draft_source(document_id)? {
            ensure(
                revision_id.is_none_or(|r| source["revision"]["revision_id"] == r),
                "not_found",
                "草稿证据不包含该修订。",
            )?;
            return Ok(source);
        }
        let root = self.document_root(document_id)?;
        let document = self.document(document_id)?;
        self.verify_lifecycle_head(&document)?;
        let rev_id = revision_id.unwrap_or(text(&document, "current_revision_id")?);
        checked_id(rev_id, "rev")?;
        let revision = self
            .store
            .json(&format!("{root}/revisions/{rev_id}.json"))?;
        ensure(
            revision["document_id"] == document_id && revision["revision_id"] == rev_id,
            "hetu.integrity_failure",
            "修订归属无效。",
        )?;
        let extension = if revision["source_format"] == "fountain" {
            "fountain"
        } else {
            "md"
        };
        let expected_path = format!("{root}/revisions/{rev_id}.{extension}");
        ensure(
            revision["content_path"] == expected_path,
            "hetu.integrity_failure",
            "修订路径不符合规范。",
        )?;
        let content = self.store.read(&expected_path)?;
        ensure(
            revision["sha256"] == digest(&content) && revision["size_bytes"] == content.len(),
            "hetu.integrity_failure",
            "不可变正文已被修改，保留原文件并停止依赖此修订。",
        )?;
        let content = String::from_utf8(content)
            .map_err(|_| Error::new("hetu.integrity_failure", "正文不是 UTF-8。"))?;
        Ok(json!({"document":document,"revision":revision,"content":content}))
    }
    fn stage_revision(
        &self,
        document: &mut Value,
        content: &str,
        parent: Option<&str>,
        changes: &mut Changes,
    ) -> Result<Value> {
        let doc_id = text(document, "document_id")?;
        let package = if document["kind"] == "drama_script" {
            "drama"
        } else {
            "novel"
        };
        let root = format!("packages/{package}/documents/{doc_id}");
        let rev_id = id("rev");
        let ext = if document["source_format"] == "fountain" {
            "fountain"
        } else {
            "md"
        };
        let path = format!("{root}/revisions/{rev_id}.{ext}");
        let mut revision = json!({"schema_version":"1.0.0","revision_id":rev_id,"document_id":doc_id,"source_format":document["source_format"],"content_path":path,"sha256":digest(content),"size_bytes":content.len(),"created_at":now(),"actor_ref":self.actor()});
        revision["origin_kind"] = json!(if self.author { "author" } else { "agent" });
        if let Some(parent) = parent {
            revision["parent_revision_id"] = json!(parent);
            let previous = self
                .store
                .json(&format!("{root}/revisions/{parent}.json"))?;
            if let Some(contributions) = previous.get("contribution_refs") {
                revision["contribution_refs"] = contributions.clone();
            }
        }
        changes.insert(path, content.as_bytes().to_vec());
        changes.insert(format!("{root}/revisions/{rev_id}.json"), bytes(&revision)?);
        document["current_revision_id"] = json!(rev_id);
        changes.insert(format!("{root}/document.json"), bytes(document)?);
        Ok(revision)
    }
    fn create_document(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        self.create_document_record(input, changes, true)
    }
    fn create_document_record(
        &self,
        input: &Value,
        changes: &mut Changes,
        append_to_novel: bool,
    ) -> Result<Value> {
        ensure(
            !matches!(self.config["work_type"].as_str(), Some("drama" | "video"))
                || !text(input, "kind")?.starts_with("novel_"),
            "invalid_input",
            "剧本和视频不创建小说章节；原著请作为来源材料导入。",
        )?;
        let drama = input["kind"] == "drama_script";
        ensure(
            input["source_format"] == if drama { "fountain" } else { "markdown" },
            "invalid_input",
            "剧本使用 Fountain，其他正文使用 Markdown。",
        )?;
        let mut document = json!({"schema_version":"1.0.0","document_id":id("doc"),"kind":input["kind"],"title":input["title"],"source_format":input["source_format"],"language_tag":input.get("language_tag").unwrap_or(&self.config["locale"]),"created_at":now()});
        let revision =
            self.stage_revision(&mut document, text(input, "content")?, None, changes)?;
        if append_to_novel && document["kind"] == "novel_chapter" {
            self.append_novel_chapter(&document, input.get("volume_id"), changes)?;
        }
        Ok(json!({"document":document,"revision":revision}))
    }
    fn save_document(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let doc_id = text(input, "document_id")?;
        let current = self.document_content(doc_id, None)?;
        let mut document = current["document"].clone();
        ensure(
            document["draft_source_id"].is_null(),
            "forbidden",
            "草稿证据只读；改写请提交新草稿。",
        )?;
        ensure(
            document["current_revision_id"] == input["base_revision_id"],
            "revision_conflict",
            "正文已有新修订，保留编辑内容并比较差异。",
        )?;
        ensure(
            document["source_format"] == input["source_format"],
            "invalid_input",
            "不能通过保存隐式改变正文格式。",
        )?;
        let revision = self.stage_revision(
            &mut document,
            text(input, "content")?,
            Some(text(input, "base_revision_id")?),
            changes,
        )?;
        Ok(json!({"document":document,"revision":revision}))
    }
    fn rename_document(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let current = self.document_content(text(input, "document_id")?, None)?;
        let mut document = current["document"].clone();
        ensure(document["draft_source_id"].is_null(), "forbidden", "草稿证据只读。")?;
        ensure(document["current_revision_id"] == input["base_revision_id"],
            "revision_conflict", "文稿已有新修订，请保留名称并重新比较。")?;
        ensure(!text(input, "title")?.trim().is_empty(), "invalid_input", "文稿标题不能为空。")?;
        document["title"] = input["title"].clone();
        let revision = self.stage_revision(&mut document, text(&current, "content")?,
            Some(text(input, "base_revision_id")?), changes)?;
        Ok(json!({"document":document,"revision":revision}))
    }
}

impl Kernel {
    fn record_page(&self, input: &Value, mut records: Vec<Value>, field: &str) -> Result<Value> {
        records.sort_by(|a, b| {
            b["created_at"]
                .as_str()
                .cmp(&a["created_at"].as_str())
                .then_with(|| b.to_string().cmp(&a.to_string()))
        });
        self.ordered_record_page(input, records, field)
    }
    fn ordered_record_page(
        &self,
        input: &Value,
        records: Vec<Value>,
        field: &str,
    ) -> Result<Value> {
        let mut query = input.clone();
        query.as_object_mut().unwrap().remove("cursor");
        query.as_object_mut().unwrap().remove("limit");
        let fingerprint = digest(serde_json::to_vec(
            &json!({"scope":self.scope(),"actor":self.actor(),"task_id":self.task_id,"management_grant":self.management_grant,"field":field,"query":query,"records":records}),
        )?);
        let start = if let Some(cursor) = input["cursor"].as_str() {
            let (hash, offset) = cursor
                .split_once(':')
                .ok_or_else(|| Error::new("cursor_invalid", "分页游标无效。"))?;
            let at = offset
                .parse::<usize>()
                .map_err(|_| Error::new("cursor_invalid", "分页游标无效。"))?;
            ensure(
                hash == fingerprint && at > 0 && at < records.len(),
                "cursor_invalid",
                "列表或筛选已变化，请重新查询。",
            )?;
            at
        } else {
            0
        };
        let end = start
            .saturating_add(input["limit"].as_u64().unwrap_or(50) as usize)
            .min(records.len());
        Ok(
            json!({field:&records[start..end],"next_cursor":(end<records.len()).then(||format!("{fingerprint}:{end}"))}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_registered_action_schemas_compile_without_network() {
        for action in catalog()["actions"].as_array().unwrap() {
            if let Err(error) = jsonschema::validator_for(&action["input_schema"]) {
                panic!("{}: {error}", action["name"]);
            }
        }
    }

    #[test]
    fn creative_and_cover_record_schemas_resolve_shared_work_references() {
        for (source, definition) in [
            (
                include_str!("../../../contracts/schemas/creative-task.schema.json"),
                creative_tasks::definition as fn(&str) -> Value,
            ),
            (
                include_str!("../../../contracts/schemas/book-cover.schema.json"),
                covers::definition as fn(&str) -> Value,
            ),
        ] {
            let source: Value = serde_json::from_str(source).unwrap();
            for name in source["$defs"].as_object().unwrap().keys() {
                if let Err(error) = jsonschema::validator_for(&definition(name)) {
                    panic!("{name}: {error}");
                }
            }
        }
    }

    #[test]
    fn fixed_input_uses_rfc8785_utf16_order_and_ecmascript_numbers() {
        let input = json!({"\u{e000}":2,"😀":1,"operation_key":"ignored"});
        assert_eq!(
            Kernel::input_digest(&input).unwrap(),
            "sha256:04208f6cdb854e2ab1b07dd3633a39dec854344fe72824cf7f2fdb4e2e33129e"
        );
        let input: Value = serde_json::from_str(r#"{"x":1e30,"n":-0.0}"#).unwrap();
        assert_eq!(
            Kernel::input_digest(&input).unwrap(),
            "sha256:9cd4d5340382ae8f7f8e7862600e6c7b46054f9343bc15cbcd937ccee9c14d09"
        );
    }
}
