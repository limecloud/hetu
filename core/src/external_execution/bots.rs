//! 固定Bot配置与外部会话分开持久化；派发仍由原会话宿主执行。
use super::{bot_chats, bot_resources, bot_tools, bot_skills, bot_home, definition, private_dir, record_digest, sessions::SessionBroker};
use crate::{
    Error, Result,
    collaboration::CollaborationHub,
    domain::{
        bots::{Bot, Config},
        ensure, id,
    },
    infrastructure::store::Store,
    local_settings::LocalSettings,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

fn providers() -> Value {
    serde_json::from_str(include_str!(
        "../../../contracts/external-ai/providers.json"
    ))
    .expect("external provider catalog")
}
pub(super) fn bot_skill_resource_status(provider: &str, surface: &str) -> Option<&'static str> {
    let catalog = providers();
    let row = catalog.as_array()?.iter().find(|row| {
        row["id"] == provider
            && (surface == "gui" && row["structured"]["protocol"] == "acp" && row["botSkillListing"] == true
                || surface == "tui" && row["botSkillNative"] == "opencode-paths")
    })?;
    Some(if row["botSkillNative"].is_string() { "provider-managed" } else { "instruction-list" })
}
pub(super) fn check_execution(config: &Config) -> Result<()> {
    ensure(config.memory_upkeep.as_ref().is_none_or(|setting|!setting.enabled)||config.execution.provider_id=="codex","unsupported_capability","此引擎尚无记忆计划运行适配。")?;
    ensure(config.look_around.as_ref().is_none_or(|setting|!setting.enabled)||config.execution.provider_id=="codex","unsupported_capability","此引擎尚无巡视运行适配。")?;
    ensure(config.execution.service_tier.is_none() || config.execution.provider_id == "codex", "unsupported_capability", "此Bot引擎尚无固定速度的启动适配。")?;
    ensure(config.execution.reasoning_effort.is_none() || config.execution.provider_id == "codex" || config.execution.surface == "gui", "unsupported_capability", "此原生终端尚无固定推理强度的启动适配。")?;
    let catalog = providers();
    let provider = catalog
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == config.execution.provider_id)
        .ok_or_else(|| Error::new("invalid_input", "Bot提供方不在当前目录。"))?;
    if let Some(mode) = &config.permission_mode {
        let profiles: Value = serde_json::from_str(include_str!("../../../contracts/agent-permissions.json")).expect("agent permission profiles");
        ensure(profiles[provider["context"].as_str().unwrap_or("")].get(mode).is_some(), "unsupported_capability", "此Bot引擎尚无所选权限模式的启动适配。")?;
    }
    ensure(
        provider["pendingReason"].is_null(),
        "unsupported_capability",
        "此Bot引擎尚无可用的启动合同。",
    )?;
    ensure(
        config.execution.surface != "gui" || provider["structured"].is_object(),
        "unsupported_capability",
        "此Bot引擎没有结构化GUI协议。",
    )?;
    ensure(
        config.execution.surface != "tui"
            || config.execution.provider_id == "codex"
            || provider["modelArgs"].is_array(),
        "unsupported_capability",
        "此Bot引擎没有固定模型的PTY启动合同，请选择结构化聊天。",
    )
}
pub(super) fn open(directory: &Path) -> Result<Store> {
    let root = directory.join("bots");
    private_dir(&root)?;
    let store = Store::open(&root)?;
    store.directory(".hetu/transactions")?;
    for name in ["profiles", "operations", "sessions"] {
        store.directory(name)?;
    }
    Ok(store)
}
pub(super) fn read_bot(store: &Store, bot_id: &str) -> Result<Bot> {
    crate::domain::checked_id(bot_id, "bot")?;
    let bot: Bot = serde_json::from_slice(&store.read(&format!("profiles/{bot_id}.json"))?)?;
    bot.validate()?;
    Ok(bot)
}
pub(super) fn view(bot: &Bot) -> Result<Value> {
    Ok(
        json!({"bot":bot,"bot_ref":bot.reference()?,"work_completion_authority":false,"instruction_authority":"none"}),
    )
}
pub(super) fn index(store: &Store) -> Result<Value> {
    if store.exists("index.json")? {
        let value = store.json("index.json")?;
        ensure(
            value["revision"].as_u64().is_some_and(|n| n > 0) && value["ids"].is_array(),
            "hetu.integrity_failure",
            "Bot目录损坏，已保留原记录。",
        )?;
        Ok(value)
    } else {
        Ok(json!({"revision":1,"ids":[]}))
    }
}
pub(super) fn operation_path(client: &str, key: &str) -> Result<String> {
    Ok(format!(
        "operations/{}.json",
        record_digest(&json!([client, key]))?
    ))
}
fn check_scope(hub: &CollaborationHub, bot: &Bot, input: &Value) -> Result<()> {
    if input.get("work_ref").is_some() {
        ensure(
            bot.work_ref == input["work_ref"],
            "forbidden",
            "Bot不属于当前作品。",
        )?;
    }
    hub.verify_external_work(&bot.work_ref)
}

/// 只等待短事务，不持锁等待宿主，也不重发已经固定的外部请求。
pub(super) fn dispatch_lock(store: &Store) -> Result<crate::infrastructure::store::Lock> {
    let deadline=std::time::Instant::now()+std::time::Duration::from_secs(2);
    loop {
        match store.lock() {
            Err(error) if error.code=="hetu.workspace_busy" && std::time::Instant::now()<deadline => std::thread::sleep(std::time::Duration::from_millis(2)),
            result => return result,
        }
    }
}
pub(super) fn replay(store: &Store, file: &str, input: &Value) -> Result<Option<Value>> {
    if !store.exists(file)? {
        return Ok(None);
    }
    let value = store.json(file)?;
    ensure(
        value["request_sha256"] == record_digest(input)?,
        "operation_conflict",
        "同一Bot操作键不能更换输入。",
    )?;
    Ok(Some(value))
}

pub(super) fn configure(client: &str, store: &Store, input: &Value, revision: u64, verify: impl Fn(&Bot) -> Result<()>) -> Result<Value> {
    let method = input["method"].as_str().unwrap();
    let _lock = store.lock()?;
    store.recover()?;
    let key = input["operation_key"].as_str().unwrap();
    let file = operation_path(client, key)?;
    if let Some(record) = replay(store, &file, input)? { return Ok(record); }
    let mut catalog = index(store)?;
    let timestamp=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_|Error::new("invalid_input","本机计划时间无效。"))?.as_millis() as u64;
    let bot = if method == "create" {
        ensure(input["config"]["memory_upkeep"].get("since_ms").is_none(),"invalid_input","计划起点由Core固定，不能从输入声明。")?;
        ensure(input["config"]["look_around"].get("since_ms").is_none(),"invalid_input","巡视起点由Core固定。")?;
        let mut config = Config::parse(input["config"].clone())?;config.stamp_memory_upkeep(None,timestamp);config.stamp_look(None,timestamp);
        check_execution(&config)?;
        ensure(catalog["ids"].as_array().unwrap().len() < 10000, "hetu.budget_exceeded", "Bot目录达到预算。")?;
        let bot = Bot {bot_id: id("bot"), revision: 1, status: "active".into(), work_ref: input["work_ref"].clone(), config};
        verify(&bot)?;
        catalog["ids"].as_array_mut().unwrap().push(json!(bot.bot_id));
        bot
    } else {
        let mut bot = read_bot(store, input["expected_ref"]["bot_id"].as_str().unwrap())?;
        verify(&bot)?;
        ensure(bot.reference()? == input["expected_ref"], "revision_conflict", "Bot配置已变化，已保留本次输入。")?;
        if method == "update" {
            ensure(bot.status != "archived", "revision_conflict", "归档Bot需先恢复。")?;
            ensure(input["patch"]["memory_upkeep"].get("since_ms").is_none(),"invalid_input","计划起点由Core固定，不能从输入声明。")?;
            ensure(input["patch"]["look_around"].get("since_ms").is_none(),"invalid_input","巡视起点由Core固定。")?;
            let previous=bot.config.clone();let mut config = serde_json::to_value(&bot.config)?;
            for (key, value) in input["patch"].as_object().unwrap() { config[key] = value.clone(); }
            bot.config = Config::parse(config)?;
            if input["patch"].get("execution").is_some()&&input["patch"].get("memory_upkeep").is_none()&&bot.config.execution.provider_id!="codex"{
                if let Some(setting)=&mut bot.config.memory_upkeep{setting.enabled=false;}
            }
            bot.config.stamp_memory_upkeep(Some(&previous),timestamp);
            if input["patch"].get("execution").is_some()&&input["patch"].get("look_around").is_none()&&bot.config.execution.provider_id!="codex" {
                if let Some(setting)=&mut bot.config.look_around {setting.enabled=false;}
            }
            bot.config.stamp_look(Some(&previous),timestamp);
            check_execution(&bot.config)?;
        } else { bot.transition(method)?; }
        bot.revision = bot.revision.checked_add(1).ok_or_else(|| Error::new("hetu.budget_exceeded", "Bot修订已达上限。"))?;
        bot
    };
    bot.validate()?;
    catalog["revision"] = json!(catalog["revision"].as_u64().unwrap().checked_add(1).ok_or_else(|| Error::new("hetu.budget_exceeded", "Bot目录修订已达上限。"))?);
    let record = json!({"operation_key":key,"request_sha256":record_digest(input)?,"state":"succeeded","bot_ref":bot.reference()?,"catalog_revision":catalog["revision"],"settings_revision":revision,"work_completion_authority":false});
    store.transaction(&BTreeMap::from([
        (format!("profiles/{}.json", bot.bot_id), serde_json::to_vec(&bot)?),
        ("index.json".into(), serde_json::to_vec(&catalog)?),
        (file, serde_json::to_vec(&record)?),
    ]))?;
    Ok(record)
}

pub(crate) fn request(client: &str, directory: &Path, input: Value) -> Result<Value> {
    let method = input["method"].as_str().unwrap_or("");
    if matches!(method,"memory_upkeep_read"|"memory_upkeep_prepare"|"memory_run_prepare"|"memory_run_advance"|"memory_run_read"|"memory_run_stop"
        |"look_read"|"look_prepare"|"look_run_read"|"look_run_advance"|"look_run_stop"|"look_decide"){
        return super::bot_memory_runs::request(client,directory,input);
    }
    if method == "capabilities" {
        return LocalSettings::open_default()?.with_bot_policy(|mode, _, enabled| Ok(
            json!({"input_schema":definition("bots"),"session_dispatch":enabled && mode=="auto","bots_enabled":enabled,"work_completion_authority":false,"configuration_owner":"hetu.bots.v1","instruction_authority":"none"}),
        ));
    }
    if method == "providers" {
        return Ok(
            json!({"providers":providers(),"installation_checked":false,"models_checked":false}),
        );
    }
    if method == "templates" {
        let rows = json!([{"id":"novel-planner","name":"小说策划","purpose":"围绕作者当前目标整理构思、卷章与依据，准备可比较的候选。"},{"id":"script-reviewer","name":"剧本审阅","purpose":"核对分集、场次、行动与对白，保留作者取舍并提出具体返工意见。"},{"id":"video-assistant","name":"视频制作","purpose":"围绕固定剧本和素材准备分镜、预演及真实成果，分别回读费用、选用与交付。"}]);
        return Ok(json!({"templates":rows,"installs_skills":false,"creates_tasks":false}));
    }
    let store = open(directory)?;
    let hub = CollaborationHub::open(directory, client)?;
    if method=="group_member_session" {
        return session_request(client,directory,&store,&hub,&input);
    }
    if method.starts_with("group_") {
        hub.verify_external_work(&input["work_ref"])?;
        if matches!(method,"group_send"|"group_messages") {
            return super::bot_groups::messages(&store,client,&input,|child|request(client,directory,child));
        }
        if matches!(method,"group_list"|"group_read") {
            return super::bot_groups::read(&store,client,&input);
        }
        return LocalSettings::open_default()?.with_bot_policy(|mode,_,enabled| {
            ensure(mode=="auto","hetu.execution_confirmation_required","请确认群聊变更，当前模式没有写入。")?;
            ensure(enabled,"bots_disabled","Bots 已停用，群聊仍可读取。")?;
            super::bot_groups::write(&store,client,&input)
        });
    }
    if method.starts_with("items_") {
        return super::bot_items::request(client,directory,&input,false);
    }
    if matches!(method,"home_list"|"home_get"|"home_history"|"memory_facts"){
        let bot=read_bot(&store,input["bot_id"].as_str().unwrap_or(""))?;check_scope(&hub,&bot,&input)?;
        return bot_home::read(&store,&bot,&input);
    }
    if matches!(method,"home_write"|"home_archive"|"memory_edit"|"memory_forget"|"memory_undo"|"memory_apply"){
        return LocalSettings::open_default()?.with_execution_policy(|mode,_|{
            ensure(mode=="auto","hetu.execution_confirmation_required","请确认固定Bot资料，当前模式没有写入。")?;
            bot_home::configure(client,&store,&input,|bot|check_scope(&hub,bot,&input))
        });
    }
    if matches!(method,"tools_list"|"tools_get") {
        let bot=read_bot(&store,input["bot_id"].as_str().unwrap())?;check_scope(&hub,&bot,&input)?;
        return bot_tools::read(&store,&bot,&input,false);
    }
    if matches!(method,"tools_put"|"tools_remove") {
        return LocalSettings::open_default()?.with_execution_policy(|mode,_|{
            ensure(mode=="auto","hetu.execution_confirmation_required","请确认固定Bot工具，当前模式没有写入。")?;
            bot_tools::configure(client,&store,&input,|bot|check_scope(&hub,bot,&input))
        });
    }
    if method=="skills_list"{
        let bot=read_bot(&store,input["bot_id"].as_str().unwrap())?;check_scope(&hub,&bot,&input)?;
        return bot_skills::read(&store,&bot,false);
    }
    if matches!(method,"skills_put"|"skills_remove"){
        return LocalSettings::open_default()?.with_execution_policy(|mode,_|{
            ensure(mode=="auto","hetu.execution_confirmation_required","请确认固定Bot技能来源，当前模式没有写入。")?;
            bot_skills::configure(client,&store,&input,|bot|check_scope(&hub,bot,&input))
        });
    }
    if method == "operation" {
        let file = operation_path(client, input["operation_key"].as_str().unwrap())?;
        let mut record = store.json(&file)?;
        if record["kind"]=="group_delivery" {
            hub.verify_external_work(&record["work_ref"])?;
            return super::bot_groups::receipt(&store,client,record,|child|request(client,directory,child));
        }
        if record["kind"]=="bot_group" {hub.verify_external_work(&record["work_ref"])?;}
        if record["memory_run"].is_object(){
            return super::bot_memory_runs::recover_operation(client,directory,&store,&file,record);
        }
        if record["kind"] == "bot_chat_creation" {
            let broker = SessionBroker::new(directory, client)?;
            return LocalSettings::open_default()?.with_bot_policy(|mode, _, enabled| {
                bot_chats::recover(&store, client, &file, |fixed| {
                    ensure(mode == "auto" && enabled, "hetu.execution_confirmation_required", "原停止回执已保留；当前策略不允许接续创建新聊天。")?;
                    check_scope(&hub, fixed, &input)?;
                    let current = read_bot(&store, &fixed.bot_id)?;
                    ensure(current.status == "active" && current.reference()? == fixed.reference()?, "revision_conflict", "Bot配置或生命周期已变化，没有接续创建新聊天。")
                }, |request| broker.exchange(request))
            });
        }
        if record["host_key"].is_string()
            && (matches!(record["state"].as_str(), Some("unknown" | "dispatching"))
                || record["result"]["mcp_operation"]["completion"] == "pending")
        {
            let host = SessionBroker::new(directory, client)?
                .exchange(json!({"method":"operation","operation_key":record["host_key"]}));
            if let Ok(value) = host
                && matches!(value["state"].as_str(), Some("succeeded" | "rejected"))
            {
                let _lock = store.lock()?;
                record["state"] = value["state"].clone();
                record["result"] = value["result"].clone();
                if record["result"]["mcp_operation"].is_object() {
                    record["result"]["mcp_operation"]["operation_key"] = input["operation_key"].clone();
                }
                record["error"] = value["error"].clone();
                let mut writes = bot_chats::title_writes(&store, client, &record)?;
                writes.insert(file.clone(), serde_json::to_vec(&record)?);
                store.transaction(&writes)?;
            }
        }
        if record["state"] == "dispatching" {
            record["state"] = json!("unknown");
        }
        return Ok(record);
    }
    if method == "get" {
        let bot = read_bot(&store, input["bot_id"].as_str().unwrap())?;
        check_scope(&hub, &bot, &input)?;
        return view(&bot);
    }
    if method == "resources" {
        let bot = read_bot(&store, input["bot_id"].as_str().unwrap())?;
        check_scope(&hub, &bot, &input)?;
        return bot_resources::read(directory, &store, client, &bot, &input);
    }
    if method == "list" {
        hub.verify_external_work(&input["work_ref"])?;
        let _lock = store.read_lock()?;
        let catalog = index(&store)?;
        if input.get("expected_catalog_revision").is_some() {
            ensure(
                input["expected_catalog_revision"] == catalog["revision"],
                "revision_conflict",
                "Bot目录已变化，请重新读取。",
            )?;
        }
        let mut bots = Vec::new();
        for value in catalog["ids"].as_array().unwrap() {
            let bot = read_bot(
                &store,
                value
                    .as_str()
                    .ok_or_else(|| Error::new("hetu.integrity_failure", "Bot目录身份无效。"))?,
            )?;
            if bot.work_ref == input["work_ref"] {
                bots.push(view(&bot)?);
            }
        }
        let offset = input["offset"].as_u64().unwrap_or(0) as usize;
        let limit = input["limit"].as_u64().unwrap_or(32) as usize;
        let total = bots.len();
        ensure(offset <= total, "invalid_input", "Bot目录偏移越界。")?;
        return Ok(
            json!({"bots":bots.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"catalog_revision":catalog["revision"],"total":total,"next_offset":if offset+limit<total{json!(offset+limit)}else{Value::Null}}),
        );
    }
    if method.starts_with("session_") || method == "sessions" {
        return session_request(client, directory, &store, &hub, &input);
    }
    LocalSettings::open_default()?.with_execution_policy(|mode,revision|{
        ensure(mode=="auto","hetu.execution_confirmation_required","请确认固定Bot配置，当前模式没有写入。")?;
        configure(client, &store, &input, revision, |bot| check_scope(&hub, bot, &input))
    })
}

fn session_request(
    client: &str,
    directory: &Path,
    store: &Store,
    hub: &CollaborationHub,
    input: &Value,
) -> Result<Value> {
    let method = input["method"].as_str().unwrap();
    if method == "sessions" {
        let bot = read_bot(store, input["bot_id"].as_str().unwrap())?;
        check_scope(hub, &bot, input)?;
        return bot_chats::list(store, client, &bot.bot_id, input);
    }
    let broker = SessionBroker::new(directory, client)?;
    if matches!(method,"session_create"|"group_member_session") {
        return LocalSettings::open_default()?.with_bot_policy(|mode, _, enabled| {
            ensure(mode == "auto", "hetu.execution_confirmation_required", "请确认固定Bot会话，当前模式没有派发。")?;
            ensure(enabled, "bots_disabled", "Bots已停用，原聊天与草稿仍保留。")?;
            let bot = read_bot(store, input["expected_ref"]["bot_id"].as_str().unwrap())?;
            if method=="group_member_session" {check_scope(hub,&bot,input)?;}
            bot_chats::create(store, client, input, &bot, |fixed| {
                check_scope(hub, fixed, input)?;
                let current = read_bot(store, &fixed.bot_id)?;
                ensure(current.status == "active" && current.reference()? == input["expected_ref"], "revision_conflict", "Bot已停用或原配置已变化。")
            }, |request| broker.exchange(request))
        });
    }
    let session = input["session_id"].as_str().unwrap();
    ensure(
        session.starts_with("terminal-") && session.len() <= 80 && !session.contains(['/', '\\']),
        "invalid_input",
        "Bot会话身份无效。",
    )?;
    let descriptor = store.json(&format!("sessions/{session}.json"))?;
    ensure(
        descriptor["client"] == client && descriptor["session_id"] == session,
        "forbidden",
        "Bot会话属于另一机器客户端。",
    )?;
    let bot: Bot = serde_json::from_value(descriptor["bot"].clone())?;
    bot.validate()?;
    ensure(bot.reference()? == descriptor["bot_ref"], "hetu.integrity_failure", "Bot原快照与固定引用不同，已保留原记录。")?;
    if !matches!(method, "session_stop" | "session_interrupt") {
        check_scope(hub, &bot, input)?;
    }
    if method == "session_get" {
        let mut value = descriptor.clone(); bot_chats::annotate(store, client, &descriptor, &mut value)?; return Ok(value);
    }
    if method == "session_rename" {
        return LocalSettings::open_default()?.with_execution_policy(|mode, _| {
            ensure(mode == "auto", "hetu.execution_confirmation_required", "请确认聊天名称修改，当前模式没有写入。")?;
            bot_chats::rename(store, client, &descriptor, input)
        });
    }
    let mapped = method
        .strip_prefix("session_")
        .ok_or_else(|| Error::new("invalid_input", "未知Bot会话方法。"))?;
    ensure(
        matches!(
            mapped,
            "read"
                | "attachment_begin"
                | "attachment_append"
                | "attachment_commit"
                | "attachment_status"
                | "attachment_read"
                | "draft_read"
                | "models"
                | "interaction"
                | "history"
                | "worker_history"
                | "worker_requests"
                | "background_commands"
                | "account_usage"
                | "commands"
                | "mcp"
                | "mcp_login"
                | "mcp_action"
                | "start"
                | "restore"
                | "send"
                | "command"
                | "draft"
                | "interrupt"
                | "worker_interrupt"
                | "background_command_stop"
                | "stop"
                | "approve"
                | "answer"
                | "respond"
                | "worker_respond"
                | "resize"
                | "terminal_clear"
                | "terminal_reset"
                | "input"
                | "paste"
        ),
        "invalid_input",
        "未知Bot会话方法。",
    )?;
    let mut request = input.clone();
    request["method"] = json!(mapped);
    request["work_ref"] = bot.work_ref.clone();
    request["expected_bot_context"] = bot_chats::fixed_context(&descriptor)?;
    if mapped.starts_with("attachment_") {
        if matches!(mapped,"attachment_status"|"attachment_read") { return broker.exchange(request); }
        return LocalSettings::open_default()?.with_execution_policy(|mode,_|{
            ensure(mode=="auto","hetu.execution_confirmation_required","附件写入需要当前执行模式允许的固定操作。")?;
            broker.exchange(request)
        });
    }
    if matches!(
        mapped,
        "read" | "draft_read" | "models" | "interaction" | "history" | "worker_history" | "worker_requests" | "background_commands" | "account_usage" | "commands" | "mcp" | "mcp_login"
    ) {
        if mapped == "mcp_login" {
            let original = store.json(&operation_path(client, input["operation_key"].as_str().unwrap())?)?;
            ensure(original["session_id"] == session && original["host_key"].is_string(), "forbidden", "原MCP登录不属于当前Bot聊天。")?;
            request["operation_key"] = original["host_key"].clone();
        }
        let mut result = broker.exchange(request)?;
        if mapped == "mcp" && result["operation"].is_object() {
            let host_key = result["operation"]["operation_key"].clone();
            for entry in store.entries("operations")? {
                let record = store.json(&format!("operations/{entry}"))?;
                if record["host_key"] == host_key && record["session_id"] == session {
                    result["operation"]["operation_key"] = record["operation_key"].clone();
                    break;
                }
            }
        }
        if mapped == "read" {
            if input["format"] == "terminal_continuation" {
                check_scope(hub, &bot, input)?;
            }
            bot_chats::annotate(store, client, &descriptor, &mut result)?;
        }
        return Ok(result);
    }
    let dispatch = |enabled: bool| {
        let _scope_lock = dispatch_lock(store)?;
        store.recover()?;
        let key = input["operation_key"].as_str().unwrap();
        let file = operation_path(client, key)?;
        if let Some(record) = replay(store, &file, input)? {
            return Ok(record);
        }
        ensure(enabled || matches!(mapped, "stop" | "interrupt" | "worker_interrupt" | "background_command_stop" | "draft"), "bots_disabled", "Bots已在本机设置中停用，原聊天仍可读取、保存草稿和停止。")?;
        if !matches!(mapped, "stop" | "interrupt" | "worker_interrupt" | "background_command_stop" | "draft") {
            ensure(descriptor.get("publication").is_none() || descriptor["publication"] == "published", "hetu.outcome_unknown", "原Bot聊天尚未发布，请查询原新建操作；没有启动或发送输入。")?;
            let current = read_bot(store, &bot.bot_id)?;
            current.check_session_continuation(&bot)?;
        }
        if mapped == "send" {
            if let Some(room)=request.as_object_mut().unwrap().remove("group_delivery") {
                super::bot_groups::check_target(store,client,&room,&descriptor)?;
                request["require_empty_gui"] = json!(true);
            }
            request["data"] = json!(format!(
                "固定Bot角色：{}\n{}\n角色说明不扩大作品权限、确认策略或费用授权。\n\n当前作者请求：\n{}",
                bot.config.name,
                bot.config.purpose,
                input["data"].as_str().unwrap()
            ));
            request["display_text"] = input["data"].clone();
        }
        ensure(
            store.entries("operations")?.len() < 4096,
            "hetu.budget_exceeded",
            "Bot操作账本达到预算，请保留原回执后维护。",
        )?;
        let host_key = format!("bot-{}", record_digest(&json!([client, key]))?);
        request["operation_key"] = json!(host_key);
        let mut record = json!({"operation_key":key,"request_sha256":record_digest(input)?,"state":"dispatching","host_key":host_key,"session_id":session,"bot_ref":descriptor["bot_ref"]});
        if let Some(title) = bot_chats::message_title(input) { record["chat_title_candidate"] = json!(title); }
        store.install(&file, &serde_json::to_vec(&record)?, false)?;
        // 固定请求已落盘，等待外部回执时让停止和中断取得自己的写入权。
        drop(_scope_lock);
        match broker.exchange(request) {
            Ok(mut value) => {
                if mapped == "mcp_action" && value["mcp_operation"].is_object() {
                    value["mcp_operation"]["operation_key"] = input["operation_key"].clone();
                }
                record["state"] =
                    if matches!(value["state"].as_str(), Some("unknown" | "dispatching")) {
                        json!("unknown")
                    } else {
                        json!("succeeded")
                    };
                record["result"] = value;
            }
            Err(error) => {
                record["state"] = json!(if error.code == "hetu.outcome_unknown" {
                    "unknown"
                } else {
                    "rejected"
                });
                record["error"] = json!({"code":error.code,"message":error.message});
            }
        }
        let publication_error = || Error::new("hetu.outcome_unknown", "Bot宿主已返回，终态尚未核对，请查询原operation_key。");
        let _publish_lock = dispatch_lock(store).map_err(|_| publication_error())?;
        store.recover().map_err(|_| publication_error())?;
        let confirmed: Value = store.json(&file).map_err(|_| publication_error())?;
        if matches!(confirmed["state"].as_str(), Some("succeeded" | "rejected")) {
            return Ok(confirmed);
        }
        let mut writes = bot_chats::title_writes(store, client, &record)?;
        writes.insert(file.clone(), serde_json::to_vec(&record)?);
        store.transaction(&writes).map_err(|_| {
                Error::new(
                    "hetu.outcome_unknown",
                    "Bot派发后终态未能落盘，请查询原operation_key。",
                )
            })?;
        Ok(record)
    };
    if matches!(mapped, "stop" | "interrupt") {
        return dispatch(true);
    }
    LocalSettings::open_default()?.with_bot_policy(|mode, _revision, enabled| {
        ensure(
            mode == "auto",
            "hetu.execution_confirmation_required",
            "请确认固定Bot运行，当前模式没有发送输入。",
        )?;
        dispatch(enabled)
    })
}

pub(crate) fn guard_regular_session(
    directory: &Path,
    client: &str,
    session: &Value,
    method: &str,
) -> Result<()> {
    let Some(session_id) = session.as_str() else {
        return Ok(());
    };
    let root = directory.join("bots");
    if !root.try_exists()? {
        return Ok(());
    }
    let store = Store::open(&root)?;
    let file = format!("sessions/{session_id}.json");
    if !store.exists(&file)? {
        return Ok(());
    }
    let record = store.json(&file)?;
    ensure(
        record["client"] == client,
        "forbidden",
        "Bot会话属于另一客户端。",
    )?;
    ensure(
        matches!(
            method,
            "read"
                | "draft_read"
                | "models"
                | "interaction"
                | "history"
                | "commands"
                | "stop"
                | "interrupt"
        ),
        "forbidden",
        "此会话按固定Bot配置执行，请使用Bot会话入口。",
    )
}

#[cfg(test)]
mod upkeep_configuration_tests {
    use super::*;
    #[test]
    fn public_and_author_config_fix_since_keep_frequency_range_and_disable_unsupported_engine(){
        let directory=tempfile::tempdir().unwrap();let store=open(directory.path()).unwrap();
        let initial=json!({"method":"create","config":{"name":"计划助手","purpose":"只整理当前记忆","execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}},"operation_key":"create"});
        let created=configure("generic",&store,&initial,1,|_|Ok(())).unwrap();let id=created["bot_ref"]["bot_id"].as_str().unwrap();let original=read_bot(&store,id).unwrap();assert!(original.config.memory_upkeep.is_none());
        let input=json!({"method":"update","expected_ref":created["bot_ref"],"patch":{"memory_upkeep":{"enabled":true,"every":"night"}},"operation_key":"on"});
        for name in ["bots","bot_settings"]{let schema=jsonschema::validator_for(&definition(name)).unwrap();assert!(schema.is_valid(&input));let mut injected=input.clone();injected["patch"]["memory_upkeep"]["since_ms"]=json!(1);assert!(!schema.is_valid(&injected));assert_eq!(configure("generic",&store,&injected,1,|_|Ok(())).unwrap_err().code,"invalid_input");}
        let on=configure("generic",&store,&input,1,|_|Ok(())).unwrap();assert_eq!(configure("generic",&store,&input,1,|_|panic!()).unwrap(),on);let enabled=read_bot(&store,id).unwrap();let since=enabled.config.memory_upkeep.as_ref().unwrap().since_ms.unwrap();assert!(since>0);
        let weekly=configure("author-settings",&store,&json!({"method":"update","expected_ref":on["bot_ref"],"patch":{"memory_upkeep":{"enabled":true,"every":"week"}},"operation_key":"frequency"}),1,|_|Ok(())).unwrap();let current=read_bot(&store,id).unwrap();assert_eq!(current.config.memory_upkeep.as_ref().unwrap().since_ms,Some(since));
        let changed=configure("author-settings",&store,&json!({"method":"update","expected_ref":weekly["bot_ref"],"patch":{"execution":{"provider_id":"claude-code","surface":"gui","model_id":"chosen"}},"operation_key":"engine"}),1,|_|Ok(())).unwrap();let other=read_bot(&store,id).unwrap();assert!(!other.config.memory_upkeep.as_ref().unwrap().enabled);assert_eq!(other.config.memory_upkeep.as_ref().unwrap().since_ms,Some(since));
        let rejected=json!({"method":"update","expected_ref":changed["bot_ref"],"patch":{"memory_upkeep":{"enabled":true,"every":"night"}},"operation_key":"unsupported"});assert_eq!(configure("generic",&store,&rejected,1,|_|Ok(())).unwrap_err().code,"unsupported_capability");assert_eq!(read_bot(&store,id).unwrap().reference().unwrap(),changed["bot_ref"]);
    }
}

#[cfg(test)]
mod dispatch_tests {
    use super::*;
    use crate::domain::{bots::Config, id};
    use std::{io::{BufRead, BufReader, Write}, net::TcpListener, sync::mpsc, thread, time::Duration};

    fn setup() -> (tempfile::TempDir, Store, String) {
        let folder=tempfile::tempdir().unwrap();let store=open(folder.path()).unwrap();
        let bot=Bot{bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:Config::parse(json!({"name":"停止并发测试","purpose":"核验原操作与停止，不发送模型。","execution":{"provider_id":"codex","surface":"tui","model_id":"gpt-6.1-sol"}})).unwrap()};
        store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();
        let chat=bot_chats::create(&store,"generic",&json!({"method":"session_create","expected_ref":bot.reference().unwrap(),"operation_key":"create"}),&bot,|_|Ok(()),|input|Ok(json!({"session_id":input["fixed_session_id"],"generation":0,"state":"ready","client":"codex","surface":"tui"}))).unwrap();
        (folder,store,chat["session_id"].as_str().unwrap().to_owned())
    }

    fn host_record(folder: &Path, port: u16) {
        let root = folder.join("sessions/generic");
        std::fs::create_dir_all(&root).unwrap();
        let pid = std::process::id();
        let instance = uuid::Uuid::new_v4().to_string();
        let lease = json!({"pid": pid, "instance": instance});
        let record = json!({"version": 1, "pid": pid, "instance": instance, "port": port, "secret": "a".repeat(64)});
        std::fs::write(root.join("lease.json"), serde_json::to_vec(&lease).unwrap()).unwrap();
        std::fs::write(root.join("instance.json"), serde_json::to_vec(&record).unwrap()).unwrap();
    }

    #[test]
    fn pending_host_response_does_not_hold_bot_lock_or_block_stop_and_original_key_replay() {
        let (folder,_,session)=setup();let listener=TcpListener::bind(("127.0.0.1",0)).unwrap();
        host_record(folder.path(),listener.local_addr().unwrap().port());
        let (entered_tx,entered_rx)=mpsc::channel();let (release_tx,release_rx)=mpsc::channel();
        let server=thread::spawn(move||{
            let mut first=None;let mut calls=Vec::new();let mut release=Some(release_rx);
            while calls.len()<2 {
                let (mut stream,_)=listener.accept().unwrap();stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut line=String::new();if BufReader::new(&mut stream).read_line(&mut line).unwrap()==0 {continue;}
                let message:Value=serde_json::from_str(&line).unwrap();assert_eq!(message["secret"],"a".repeat(64));let input=message["input"].clone();calls.push(input.clone());
                if input["method"]=="interrupt" {
                    let gate=release.take().unwrap();entered_tx.send(()).unwrap();
                    first=Some(thread::spawn(move||{gate.recv_timeout(Duration::from_secs(5)).unwrap();stream.write_all(format!("{}\n",json!({"ok":true,"result":{"session_id":input["session_id"],"generation":0,"state":"ready"}})).as_bytes()).unwrap();}));
                }else {assert_eq!(input["method"],"stop");stream.write_all(format!("{}\n",json!({"ok":true,"result":{"session_id":input["session_id"],"generation":0,"state":"stopped"}})).as_bytes()).unwrap();}
            }
            first.unwrap().join().unwrap();calls
        });
        let original=json!({"method":"session_interrupt","session_id":session,"generation":0,"operation_key":"original-interrupt"});
        let original_input=original.clone();let directory=folder.path().to_owned();
        let pending=thread::spawn(move||request("generic",&directory,original_input));
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let stopped=request("generic",folder.path(),json!({"method":"session_stop","session_id":session,"generation":0,"operation_key":"stop-while-pending"}));
        let replayed=if stopped.is_ok(){Some(request("generic",folder.path(),original.clone()).unwrap())}else{None};
        release_tx.send(()).unwrap();let first=pending.join().unwrap().unwrap();
        assert!(stopped.is_ok(),"停止被原宿主回执阻塞：{:?}",stopped.err());
        assert_eq!(replayed.unwrap()["state"],"dispatching");assert_eq!(first["state"],"succeeded");
        assert_eq!(request("generic",folder.path(),original).unwrap(),first);
        let calls=server.join().unwrap();assert_eq!(calls.len(),2);assert_eq!(calls[0]["method"],"interrupt");assert_eq!(calls[1]["method"],"stop");
    }

    #[test]
    fn completed_host_call_with_busy_publication_recovers_original_key_without_resending() {
        let (folder,store,session)=setup();let listener=TcpListener::bind(("127.0.0.1",0)).unwrap();host_record(folder.path(),listener.local_addr().unwrap().port());
        let directory=folder.path().to_owned();let (release_tx,release_rx)=mpsc::channel();
        let server=thread::spawn(move||{
            let mut calls=Vec::new();let mut release=Some(release_rx);
            while calls.len()<2 {
                let (mut stream,_)=listener.accept().unwrap();stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();let mut line=String::new();
                if BufReader::new(&mut stream).read_line(&mut line).unwrap()==0 {continue;}
                let message:Value=serde_json::from_str(&line).unwrap();let input=message["input"].clone();calls.push(input.clone());
                if input["method"]=="stop" {
                    let store=open(&directory).unwrap();let lock=store.lock().unwrap();
                    stream.write_all(format!("{}\n",json!({"ok":true,"result":{"session_id":input["session_id"],"generation":0,"state":"stopped"}})).as_bytes()).unwrap();
                    release.take().unwrap().recv_timeout(Duration::from_secs(5)).unwrap();drop(lock);
                }else {
                    assert_eq!(input["method"],"operation");stream.write_all(format!("{}\n",json!({"ok":true,"result":{"state":"succeeded","result":{"state":"stopped"}}})).as_bytes()).unwrap();
                }
            }
            calls
        });
        let input=json!({"method":"session_stop","session_id":session,"generation":0,"operation_key":"stop-original"});
        let error=request("generic",folder.path(),input.clone()).unwrap_err();assert_eq!(error.code,"hetu.outcome_unknown");
        let original:Value=store.json(&operation_path("generic","stop-original").unwrap()).unwrap();assert_eq!(original["state"],"dispatching");
        release_tx.send(()).unwrap();let recovered=request("generic",folder.path(),json!({"method":"operation","operation_key":"stop-original"})).unwrap();assert_eq!(recovered["state"],"succeeded");
        assert_eq!(request("generic",folder.path(),input).unwrap(),recovered);let calls=server.join().unwrap();assert_eq!(calls.len(),2);assert_eq!(calls[0]["method"],"stop");assert_eq!(calls[1]["method"],"operation");assert_eq!(calls[0]["operation_key"],calls[1]["operation_key"]);
    }

    #[test]
    fn transient_publication_lock_waits_for_commit_without_turning_the_call_unknown() {
        let (folder,_,session)=setup();let listener=TcpListener::bind(("127.0.0.1",0)).unwrap();host_record(folder.path(),listener.local_addr().unwrap().port());
        let host_directory=folder.path().to_owned();let (sent_tx,sent_rx)=mpsc::channel();let (release_tx,release_rx)=mpsc::channel();
        let server=thread::spawn(move||loop {
            let (mut stream,_)=listener.accept().unwrap();stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();let mut line=String::new();if BufReader::new(&mut stream).read_line(&mut line).unwrap()==0 {continue;}
            let message:Value=serde_json::from_str(&line).unwrap();let input=message["input"].clone();assert_eq!(input["method"],"stop");
            let store=open(&host_directory).unwrap();let lock=store.lock().unwrap();stream.write_all(format!("{}\n",json!({"ok":true,"result":{"state":"stopped"}})).as_bytes()).unwrap();sent_tx.send(()).unwrap();
            release_rx.recv_timeout(Duration::from_secs(5)).unwrap();drop(lock);return input;
        });
        let original=json!({"method":"session_stop","session_id":session,"generation":0,"operation_key":"stop-short-publication"});let input=original.clone();let directory=folder.path().to_owned();let (result_tx,result_rx)=mpsc::channel();
        let pending=thread::spawn(move||{result_tx.send(request("generic",&directory,input)).unwrap();});
        sent_rx.recv_timeout(Duration::from_secs(5)).unwrap();assert!(matches!(result_rx.recv_timeout(Duration::from_millis(100)),Err(mpsc::RecvTimeoutError::Timeout)));
        release_tx.send(()).unwrap();let result=result_rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();assert_eq!(result["state"],"succeeded");pending.join().unwrap();
        assert_eq!(server.join().unwrap()["method"],"stop");assert_eq!(request("generic",folder.path(),original).unwrap(),result);
    }
}
