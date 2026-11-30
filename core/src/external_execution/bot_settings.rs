//! 全局设置读取同一Bot目录，可信作者的配置修改不扩大机器作品范围。
use super::{bots, bot_resources, bot_tools, bot_skills, bot_home, definition};
use crate::{Error, Result, domain::ensure, local_settings::LocalSettings};
use serde_json::{Value, json};
use std::path::Path;

const AUTHOR: &str = "author-settings";

fn validate(input: &Value) -> Result<()> {
    let validator = jsonschema::validator_for(&definition("bot_settings"))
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
            bots::view(&bots::read_bot(&store, input["bot_id"].as_str().unwrap())?)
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
