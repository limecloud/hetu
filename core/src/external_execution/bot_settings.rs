//! 全局设置读取同一Bot目录，可信作者的配置修改不扩大机器作品范围。
use super::{bots, bot_chats, bot_resources, bot_tools, bot_skills, bot_home, definition};
use crate::{Error, Result, domain::ensure, local_settings::LocalSettings};
use serde_json::{Value, json};
use std::path::Path;

const AUTHOR: &str = "author-settings";

fn validate(input: &Value) -> Result<()> {
    let schema=definition("bot_settings");let selected=super::validation_schema(&schema,input);
    let validator = jsonschema::validator_for(selected.as_ref().unwrap_or(&schema))
        .map_err(|_| Error::new("hetu.integrity_failure", "Bot设置合同无效。"))?;
    ensure(validator.is_valid(input), "invalid_input", "Bot设置只接受已有配置及固定引用。")
}

pub(super) fn request(directory: &Path, input: Value) -> Result<Value> {
    validate(&input)?;
    let store = bots::open(directory)?;
    match input["method"].as_str().unwrap() {
        "list" => {
            let _lock = store.read_lock()?;
            let catalog = bots::index(&store)?;
            if input.get("expected_catalog_revision").is_some() {
                ensure(input["expected_catalog_revision"] == catalog["revision"], "revision_conflict", "Bot目录已变化，请重新读取。")?;
            }
            let ids = catalog["ids"].as_array().unwrap();
            let offset = input["offset"].as_u64().unwrap_or(0) as usize;
            let limit = input["limit"].as_u64().unwrap_or(128) as usize;
            ensure(offset <= ids.len(), "invalid_input", "Bot目录偏移越界。")?;
            let rows = ids.iter().skip(offset).take(limit).map(|value| {
                let id = value.as_str().ok_or_else(|| Error::new("hetu.integrity_failure", "Bot目录身份无效。"))?;
                bots::view(&bots::read_bot(&store, id)?)
            }).collect::<Result<Vec<_>>>()?;
            Ok(json!({"bots":rows,"catalog_revision":catalog["revision"],"total":ids.len(),"next_offset":if offset+limit<ids.len(){json!(offset+limit)}else{Value::Null},"configuration_only":true}))
        }
        "get" => {
            let _lock = store.read_lock()?;
            let bot = bots::read_bot(&store, input["bot_id"].as_str().unwrap())?;
            let mut view = bots::view(&bot)?;
            let path = super::bot_share::source_path(&bot.bot_id);
            if store.exists(&path)? { view["shared_from"] = store.json(&path)?; }
            Ok(view)
        }
        "share_source" => {
            let _lock = store.read_lock()?;
            let bot = bots::read_bot(&store, input["expected_ref"]["bot_id"].as_str().unwrap())?;
            let reference = bot.reference()?;
            ensure(reference == input["expected_ref"], "revision_conflict", "Bot配置已变化，请重新准备分享预览。")?;
            let memory: Vec<_> = input["memory"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
            let tools = bot_tools::profile(&store, &bot)?;
            let tools: Vec<_> = tools["servers"].as_array().unwrap().iter()
                .map(|tool| json!({"name":tool["name"], "url":tool["url"]})).collect();
            let source = json!({
                "bot_ref":reference,
                "name":bot.config.name,
                "purpose":bot.config.purpose,
                "agent":bot.config.execution.provider_id,
                "look_around":bot.config.look_around.as_ref().filter(|plan| plan.enabled)
                    .map(|plan| json!({"every":plan.every, "weekdays_only":plan.weekdays_only, "focus":plan.focus})),
                "memory_upkeep":bot.config.memory_upkeep.as_ref().filter(|plan| plan.enabled)
                    .map(|plan| json!({"every":plan.every})),
                "home":bot_home::share_documents(&store, &bot, &memory)?,
                "skills":bot_skills::share_documents(&store, &bot)?,
                "tools":tools,
            });
            ensure(serde_json::to_vec(&source)?.len() <= 2 * 1024 * 1024, "hetu.budget_exceeded", "分享预览超过文稿预算。")?;
            Ok(source)
        }
        "computer" => {
            let _lock=store.read_lock()?;
            let bot=bots::read_bot(&store,input["bot_id"].as_str().unwrap())?;
            let chat=bot_chats::home(&store,"generic",&bot.bot_id)?.map(|row|->Result<Value>{
                let fixed:crate::domain::bots::Bot=serde_json::from_value(row["bot"].clone())?;
                fixed.validate()?;
                ensure(fixed.bot_id==bot.bot_id&&fixed.work_ref==bot.work_ref&&fixed.reference()?==row["bot_ref"],"hetu.integrity_failure","原主聊天与Bot电脑资料的身份不同。")?;
                Ok(json!({"session_id":row["session_id"],"client":row["client"],"bot_context":bot_chats::fixed_context(&row)?,"execution":row.get("execution").unwrap_or(&row["bot"]["config"]["execution"])}))
            }).transpose()?;
            Ok(json!({"bot_ref":bot.reference()?,"work_ref":bot.work_ref,"chat":chat,"read_only":true}))
        }
        "resources" => {
            let bot = bots::read_bot(&store, input["bot_id"].as_str().unwrap())?;
            bot_resources::read(directory, &store, "generic", &bot, &input)
        }
        "tools_list" | "tools_get" => {
            let bot=bots::read_bot(&store,input["bot_id"].as_str().unwrap())?;
            bot_tools::read(&store,&bot,&input,true)
        }
        "tools_put" | "tools_remove" => bot_tools::configure(AUTHOR,&store,&input,|_|Ok(())),
        "skills_list" => {
            let bot=bots::read_bot(&store,input["bot_id"].as_str().unwrap())?;
            bot_skills::read(&store,&bot,true)
        }
        "skills_put" | "skills_project_put" | "skills_remove" => bot_skills::configure(AUTHOR,&store,&input,|_|Ok(())),
        "home_list"|"home_get"|"home_history"|"memory_facts"=>{
            let bot=bots::read_bot(&store,input["bot_id"].as_str().unwrap())?;
            bot_home::read(&store,&bot,&input)
        },
        "home_write"|"home_archive"|"memory_edit"|"memory_forget"|"memory_undo"|"memory_apply"=>bot_home::configure(AUTHOR,&store,&input,|_|Ok(())),
        "operation" => {
            let _lock = store.read_lock()?;
            store.json(&bots::operation_path(AUTHOR, input["operation_key"].as_str().unwrap())?)
        }
        _ => LocalSettings::open_default()?.with_execution_policy(|_, revision| {
            bots::configure(AUTHOR, &store, &input, revision, |_| Ok(()))
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn computer_metadata_uses_original_home_without_starting_or_leaking_paths_to_public_schema(){
        let directory=tempfile::tempdir().unwrap();let store=bots::open(directory.path()).unwrap();
        let bot=crate::domain::bots::Bot{bot_id:crate::domain::id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:crate::domain::bots::Config::parse(json!({"name":"原电脑","purpose":"原角色","execution":{"provider_id":"codex","surface":"gui","model_id":"test"}})).unwrap()};
        store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();store.install("index.json",&serde_json::to_vec(&json!({"revision":1,"ids":[bot.bot_id]})).unwrap(),false).unwrap();
        let input=json!({"method":"computer","bot_id":bot.bot_id});
        assert!(!jsonschema::validator_for(&definition("bots")).unwrap().is_valid(&input));
        assert!(request(directory.path(),input.clone()).unwrap()["chat"].is_null());assert!(!directory.path().join("sessions").exists());
        let created=bot_chats::create(&store,"generic",&json!({"method":"session_create","expected_ref":bot.reference().unwrap(),"operation_key":"home"}),&bot,|_|Ok(()),|request|Ok(json!({"session_id":request["fixed_session_id"],"generation":0,"state":"idle","client":"codex","surface":"gui"}))).unwrap();
        let value=request(directory.path(),input).unwrap();assert_eq!(value["chat"]["session_id"],created["session_id"]);assert_eq!(value["chat"]["bot_context"]["name"],"原电脑");assert_eq!(value["chat"]["execution"]["provider_id"],"codex");assert_eq!(value["read_only"],true);assert!(value.get("cwd").is_none());assert!(!directory.path().join("sessions").exists());
    }
    #[test]
    fn author_settings_cannot_create_dispatch_or_rebind_bots() {
        let directory = tempfile::tempdir().unwrap();
        let reference = json!({"bot_id":"bot_00000000-0000-4000-8000-000000000001","revision":1,"sha256":"a".repeat(64)});
        let work = json!({"workspace_id":"workspace_00000000-0000-4000-8000-000000000001","kind":"novel","object_id":"book_00000000-0000-4000-8000-000000000001"});
        let public = jsonschema::validator_for(&definition("bots")).unwrap();
        for input in [
            json!({"method":"create","work_ref":work,"config":{"name":"越界","purpose":"越界","execution":{"provider_id":"codex","surface":"gui","model_id":"test"}},"operation_key":"create"}),
            json!({"method":"session_start","session_id":"terminal-00000000-0000-4000-8000-000000000001","generation":0,"operation_key":"start"}),
            json!({"method":"list","work_ref":work}),
        ] {
            assert!(public.is_valid(&input));
            assert_eq!(validate(&input).unwrap_err().code, "invalid_input");
            assert_eq!(request(directory.path(), input).unwrap_err().code, "invalid_input");
        }
        for input in [
            json!({"method":"create","config":{"name":"越界","purpose":"越界"},"operation_key":"create"}),
            json!({"method":"session_start","session_id":"terminal-test","operation_key":"start"}),
            json!({"method":"list","work_ref":null}),
            json!({"method":"update","expected_ref":reference,"patch":{"work_ref":null},"operation_key":"rebind"}),
            json!({"method":"update","expected_ref":reference,"patch":{"execution":{"provider_id":"codex","surface":"gui","model_id":"test","api_key":"forbidden"}},"operation_key":"credentials"}),
        ] {
            assert_eq!(request(directory.path(), input).unwrap_err().code, "invalid_input");
        }
        assert!(!directory.path().join("bots").exists());
    }
}
