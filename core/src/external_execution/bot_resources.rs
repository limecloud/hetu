//! 工具和技能目录复用原主聊天的执行端；设置读取不创建或恢复会话。
use super::{bot_chats, sessions::SessionBroker};
use crate::{Error, Result, domain::{bots::Bot, ensure}, infrastructure::store::Store};
use serde_json::{Value, json};
use std::path::Path;

pub(super) fn read(directory: &Path, store: &Store, client: &str, current: &Bot, input: &Value) -> Result<Value> {
    let kind = input["kind"].as_str().unwrap();
    let mut result = json!({"bot_ref":current.reference()?,"kind":kind,"status":"no-chat","read_only":true});
    let Some(row) = bot_chats::home(store, client, &current.bot_id)? else {
        ensure(input.get("expected_session_id").is_none() && input.get("expected_generation").is_none() && input["offset"].as_u64().unwrap_or(0) == 0, "revision_conflict", "Bot主聊天已变化，请从目录首项重新读取。")?;
        return Ok(result);
    };
    let fixed: Bot = serde_json::from_value(row["bot"].clone())?;
    fixed.validate()?;
    ensure(row["client"] == client && fixed.bot_id == current.bot_id && fixed.work_ref == current.work_ref && fixed.reference()? == row["bot_ref"], "hetu.integrity_failure", "原主聊天的Bot身份与目录无法核对。")?;
    let execution = row.get("execution").unwrap_or(&row["bot"]["config"]["execution"]);
    result["session_id"] = row["session_id"].clone();
    result["chat_bot_ref"] = row["bot_ref"].clone();
    result["provider_id"] = execution["provider_id"].clone();
    ensure(input.get("expected_session_id").is_none_or(|value| *value == row["session_id"]), "revision_conflict", "Bot主聊天已变化，请从目录首项重新读取。")?;
    ensure(input["offset"].as_u64().unwrap_or(0) == 0 || input["expected_session_id"].is_string(), "invalid_input", "后续目录页需要固定原主聊天。")?;
    ensure(input["offset"].as_u64().unwrap_or(0) == 0 || input["catalog_revision"].as_u64().is_some(), "invalid_input", "后续目录页需要固定原目录修订。")?;
    ensure(kind != "tools" || input["offset"].as_u64().unwrap_or(0) == 0, "invalid_input", "工具目录一次返回有界列表，不接受后续页。")?;
    let provider = execution["provider_id"].as_str().unwrap_or("");
    let surface = execution["surface"].as_str().unwrap_or("");
    let reported_catalog = if kind == "skills" && surface == "gui" {
        match provider {
            "claude-code" => Some("claude_skill_catalog"),
            "pi" => Some("pi_skill_catalog"),
            "omp" => Some("omp_skill_catalog"),
            _ => None,
        }
    } else { None };
    if kind == "skills" && reported_catalog.is_none()
        && let Some(status) = super::bots::bot_skill_resource_status(provider, surface)
    {
        ensure(input.get("expected_generation").is_none() && input["offset"].as_u64().unwrap_or(0) == 0,
            "revision_conflict", "原聊天技能来源请从首项重新读取。")?;
        result["status"] = json!(status);
        return Ok(result);
    }
    if execution["provider_id"] != "codex" && reported_catalog.is_none() { result["status"] = json!("unsupported"); return Ok(result); }
    let broker = SessionBroker::new(directory, client)?;
    let base = json!({"session_id":row["session_id"],"work_ref":fixed.work_ref,"expected_bot_context":bot_chats::fixed_context(&row)?});
    let mut query = base.clone(); query["method"] = json!("read"); query["limit"] = json!(1);
    let connected = broker.read_existing(query)?;
    let Some(snapshot) = connected else { result["status"] = json!("not-connected"); return Ok(result); };
    ensure(snapshot["session_id"] == row["session_id"] && snapshot["generation"].as_u64().is_some(), "hetu.integrity_failure", "原会话读取身份或代次无法核对。")?;
    ensure(input.get("expected_generation").is_none_or(|value| *value == snapshot["generation"]), "revision_conflict", "原目录连接已变化，请从首项重新读取。")?;
    ensure(input["offset"].as_u64().unwrap_or(0) == 0 || input["expected_generation"].as_u64().is_some(), "invalid_input", "后续目录页需要固定原连接代次。")?;
    if let Some(capability) = reported_catalog {
        if !broker.supports(capability)? {
            result["status"] = json!(super::bots::bot_skill_resource_status(provider, surface).unwrap_or("unsupported"));
            return Ok(result);
        }
    }
    let value = if kind == "tools" {
        let mut query = base.clone(); query["method"] = json!("mcp"); query["generation"] = snapshot["generation"].clone();
        broker.read_existing(query)?
    } else if !matches!(snapshot["state"].as_str(), Some("ready" | "running" | "uncertain")) {
        result["status"] = json!("not-connected"); return Ok(result);
    } else if execution["surface"] == "tui" && !broker.supports("skills_tui")? {
        result["status"] = json!("unsupported"); return Ok(result);
    } else {
        let mut query = base; query["method"] = json!(if reported_catalog.is_some() { "bot_skill_catalog" } else { "commands" }); query["generation"] = snapshot["generation"].clone();
        for key in ["offset", "limit", "catalog_revision"] { if let Some(value) = input.get(key) { query[key] = value.clone(); } }
        broker.read_existing(query)?
    };
    if bot_chats::home(store, client, &current.bot_id)?.as_ref().map(|row| &row["session_id"]) != Some(&row["session_id"]) {
        return Err(Error::new("revision_conflict", "Bot主聊天已变化，未使用迟到目录。"));
    }
    if let Some(value) = value {
        ensure(value["session_id"] == row["session_id"] && value["generation"] == snapshot["generation"], "hetu.integrity_failure", "工具或技能目录不属于原主聊天及代次。")?;
        result["generation"] = value["generation"].clone();
        if kind == "tools" { result["loaded"] = snapshot["bot_tools"].clone(); }
        if kind == "tools" {
            ensure(matches!(value["status"].as_str(), Some("ok" | "unsupported")), "hetu.integrity_failure", "原工具目录状态无法核对。")?;
            result["status"] = json!(if value["status"] == "ok" { "ready" } else { "unsupported" });
            let rows = value["servers"].as_array().ok_or_else(|| Error::new("hetu.integrity_failure", "原工具目录无法核对。"))?;
            ensure(rows.len() <= 256, "hetu.budget_exceeded", "工具目录超过读取预算。")?;
            result["tools"] = Value::Array(rows.iter().map(|server| {
                let mut tool = json!({});
                for key in ["name", "environment_id", "source", "status", "tool_count"] { if let Some(value) = server.get(key) { tool[key] = value.clone(); } }
                tool
            }).collect());
            result["total"] = json!(rows.len()); result["next_offset"] = Value::Null;
        } else {
            ensure(matches!(value["state"].as_str(), Some("ready" | "unsupported")) ||
                reported_catalog.is_some() && value["state"] == "awaiting-report", "hetu.integrity_failure", "原技能目录状态无法核对。")?;
            result["status"] = value["state"].clone();
            if reported_catalog.is_some() {
                ensure(value["skill_identity"] == "reported", "hetu.integrity_failure", "技能目录缺少原生报告。")?;
                result["skill_identity"] = json!("reported");
            } else {
                result["loaded_skills"] = value.get("bot_skills").unwrap_or(&snapshot["bot_skills"]).clone();
            }
            if value["state"] != "awaiting-report" {
                for key in ["total", "next_offset", "errors"] {
                    if let Some(data) = value.get(key) { result[key] = data.clone(); }
                }
                result["catalog_revision"] = value["revision"].clone();
                if reported_catalog.is_some() {
                    let rows = value["skills"].as_array().ok_or_else(|| Error::new("hetu.integrity_failure", "原技能目录无法核对。"))?;
                    ensure(rows.len() <= 64 && value["revision"].as_u64().is_some() && rows.iter().all(|row|
                        row["name"].as_str().is_some_and(|name| !name.is_empty()) &&
                        row.get("description").is_none_or(Value::is_string)),
                        "hetu.integrity_failure", "原技能目录分页无法核对。")?;
                    result["skills"] = Value::Array(rows.iter().map(|row| {
                        let mut skill = json!({"name":row["name"]});
                        if let Some(description) = row.get("description") { skill["description"] = description.clone(); }
                        if execution["provider_id"] == "pi"
                            && let Some(location) = row["path"].as_str().filter(|value|
                                value.len() <= 4096 && !value.chars().any(char::is_control) && Path::new(value).is_absolute())
                        {
                            skill["path"] = json!(location);
                        }
                        skill
                    }).collect());
                } else {
                    for key in ["skills", "owned_skill_paths"] {
                        if let Some(data) = value.get(key) { result[key] = data.clone(); }
                    }
                }
            }
        }
    } else { result["status"] = json!("not-connected"); }
    ensure(serde_json::to_vec(&result)?.len() <= 64000, "hetu.budget_exceeded", "Bot目录超过读取预算，请缩小原读取范围。")?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{domain::{bots::Config, id}, external_execution::bots};
    use std::{io::{BufRead, BufReader, Write}, net::TcpListener, thread, time::{Duration, Instant}};

    fn setup(surface: &str) -> (tempfile::TempDir, Store, Bot) {
        let folder = tempfile::tempdir().unwrap();
        let store = bots::open(folder.path()).unwrap();
        let bot = Bot { bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:Config::parse(json!({"name":"目录助手","purpose":"保留原聊天与来源。","execution":{"provider_id":"codex","surface":surface,"model_id":"gpt-6.1-sol"}})).unwrap() };
        store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();
        store.install("index.json",&serde_json::to_vec(&json!({"revision":1,"ids":[bot.bot_id]})).unwrap(),false).unwrap();
        (folder,store,bot)
    }
    fn home(store: &Store, bot: &Bot, key: &str, replace: Option<&Value>) -> Value {
        let mut input=json!({"method":"session_create","expected_ref":bot.reference().unwrap(),"operation_key":key});
        if let Some(previous)=replace { input["chat_kind"]=json!("home");input["expected_home_session_id"]=previous["session_id"].clone(); }
        bot_chats::create(store,"generic",&input,bot,|_|Ok(()),|request|Ok(if request["method"]=="stop" { json!({"session_id":request["session_id"],"state":"stopped","terminal_connected":false}) } else { json!({"session_id":request["fixed_session_id"],"generation":0,"state":"idle","client":request["launch"]["client"],"surface":request["launch"]["surface"]}) })).unwrap()
    }
    fn host(folder: &Path, calls: usize, capability: Option<&str>, mut respond: impl FnMut(usize,&Value)->Value + Send + 'static) -> thread::JoinHandle<Vec<Value>> {
        let listener=TcpListener::bind(("127.0.0.1",0)).unwrap();listener.set_nonblocking(true).unwrap();
        let root=folder.join("sessions/generic");std::fs::create_dir_all(&root).unwrap();
        let mut record=json!({"version":1,"pid":std::process::id(),"port":listener.local_addr().unwrap().port(),"secret":"a".repeat(64)});
        if let Some(capability) = capability {record["capabilities"]=json!([capability]);}
        std::fs::write(root.join("instance.json"),serde_json::to_vec(&record).unwrap()).unwrap();
        thread::spawn(move || {
            let mut messages=Vec::new();
            for index in 0..calls {
                let deadline=Instant::now()+Duration::from_secs(5);
                let (mut stream,_)=loop {match listener.accept(){Ok(stream)=>break stream,Err(error) if error.kind()==std::io::ErrorKind::WouldBlock=>{assert!(Instant::now()<deadline,"目录未读取预期宿主方法");thread::sleep(Duration::from_millis(5));},Err(error)=>panic!("{error}")}};
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut line=String::new();BufReader::new(&mut stream).read_line(&mut line).unwrap();let message:Value=serde_json::from_str(&line).unwrap();
                assert_eq!(message["secret"],"a".repeat(64));let input=message["input"].clone();
                let value=respond(index,&input);stream.write_all(format!("{}\n",json!({"ok":true,"result":value})).as_bytes()).unwrap();messages.push(input);
            }
            messages
        })
    }

    #[test]
    fn absent_and_disconnected_catalogs_preserve_chat_bytes_and_do_not_start_a_host() {
        let (folder,store,bot)=setup("gui");
        assert_eq!(read(folder.path(),&store,"generic",&bot,&json!({"kind":"tools"})).unwrap()["status"],"no-chat");
        assert!(!folder.path().join("sessions").exists());
        let chat=home(&store,&bot,"home",None);let file=format!("sessions/{}.json",chat["session_id"].as_str().unwrap());let before=store.read(&file).unwrap();
        for kind in ["tools","skills"] {assert_eq!(read(folder.path(),&store,"generic",&bot,&json!({"kind":kind})).unwrap()["status"],"not-connected");}
        assert_eq!(store.read(&file).unwrap(),before);assert!(!folder.path().join("sessions").exists());
        assert_eq!(read(folder.path(),&store,"codex",&bot,&json!({"kind":"tools"})).unwrap()["status"],"no-chat");
        assert_eq!(read(folder.path(),&store,"generic",&bot,&json!({"kind":"skills","offset":64})).unwrap_err().code,"invalid_input");
        assert_eq!(read(folder.path(),&store,"generic",&bot,&json!({"kind":"tools","expected_session_id":"other"})).unwrap_err().code,"revision_conflict");
    }

    #[test]
    fn tools_use_original_role_after_defaults_change_and_remove_configuration_and_actions() {
        let (folder,store,bot)=setup("gui");let chat=home(&store,&bot,"home",None);let session=chat["session_id"].clone();
        let original=bot.context().unwrap();let expected=original.clone();
        bots::configure("generic",&store,&json!({"method":"update","expected_ref":bot.reference().unwrap(),"patch":{"name":"新默认","execution":{"provider_id":"claude-code","surface":"gui","model_id":"new"}},"operation_key":"defaults"}),1,|_|Ok(())).unwrap();
        let current=bots::read_bot(&store,&bot.bot_id).unwrap();
        let worker=host(folder.path(),2,None,move |index,input|{
            assert_eq!(input["expected_bot_context"],expected);assert_eq!(input["work_ref"],Value::Null);
            if index==0 {assert_eq!(input["method"],"read");json!({"session_id":session,"generation":7,"state":"stopped"})}
            else {assert_eq!(input["method"],"mcp");assert_eq!(input["generation"],7);json!({"session_id":session,"generation":7,"status":"ok","servers":[{"name":"hetu","environment_id":null,"source":"session","status":"connected","tool_count":4,"command":"private-command","env":{"TOKEN":"private"},"can_toggle":true,"inputSchema":{"private":true}}]})}
        });
        let result=read(folder.path(),&store,"generic",&current,&json!({"kind":"tools"})).unwrap();worker.join().unwrap();
        assert_eq!(result["status"],"ready");assert_eq!(result["provider_id"],"codex");assert_eq!(result["bot_ref"],current.reference().unwrap());assert_eq!(result["chat_bot_ref"],bot.reference().unwrap());
        assert_eq!(result["tools"],json!([{"name":"hetu","environment_id":null,"source":"session","status":"connected","tool_count":4}]));assert!(!result.to_string().contains("private"));
    }

    #[test]
    fn tui_skills_require_declared_support_and_forward_fixed_page_revision() {
        for supported in [false,true] {
            let (folder,store,bot)=setup("tui");let chat=home(&store,&bot,"home",None);let session=chat["session_id"].clone();
            let worker=host(folder.path(),if supported{2}else{1},supported.then_some("skills_tui"),move |index,input|{
                if index==0 {json!({"session_id":session,"generation":4,"state":"ready"})}
                else {assert_eq!(input["method"],"commands");assert_eq!(input["generation"],4);assert_eq!(input["offset"],64);assert_eq!(input["limit"],16);assert_eq!(input["catalog_revision"],9);json!({"session_id":session,"generation":4,"state":"ready","revision":9,"skills":[{"name":"hetu-revise","path":"/skills/hetu-revise/SKILL.md","description":"原技能"}],"total":65,"next_offset":null,"errors":0})}
            });
            let result=read(folder.path(),&store,"generic",&bot,&json!({"kind":"skills","offset":64,"limit":16,"catalog_revision":9,"expected_session_id":chat["session_id"],"expected_generation":4})).unwrap();worker.join().unwrap();
            assert_eq!(result["status"],if supported{"ready"}else{"unsupported"});
            if supported {assert_eq!(result["catalog_revision"],9);assert_eq!(result["total"],65);assert_eq!(result["skills"][0]["name"],"hetu-revise");}
        }
    }

    #[test]
    fn late_home_replacement_and_wrong_generation_do_not_publish_a_catalog() {
        for changed_home in [false,true] {
            let (folder,store,bot)=setup("gui");let chat=home(&store,&bot,"home",None);let session=chat["session_id"].clone();let root=folder.path().to_owned();let saved=bot.clone();
            let worker=host(folder.path(),2,None,move |index,_|{
                if index==0 {json!({"session_id":session,"generation":4,"state":"ready"})}
                else {if changed_home{let store=bots::open(&root).unwrap();home(&store,&saved,"replacement",Some(&chat));}json!({"session_id":session,"generation":if changed_home{4}else{5},"status":"ok","servers":[]})}
            });
            let error=read(folder.path(),&store,"generic",&bot,&json!({"kind":"tools"})).unwrap_err();worker.join().unwrap();
            assert_eq!(error.code,if changed_home{"revision_conflict"}else{"hetu.integrity_failure"});
        }
    }

    #[test]
    fn wrong_work_and_corrupt_role_fail_before_a_private_connection() {
        let (folder,store,bot)=setup("gui");let chat=home(&store,&bot,"home",None);let mut other=bot.clone();other.work_ref=json!({"workspace_id":id("workspace"),"kind":"novel","object_id":id("book")});
        assert_eq!(read(folder.path(),&store,"generic",&other,&json!({"kind":"tools"})).unwrap_err().code,"hetu.integrity_failure");
        let file=format!("sessions/{}.json",chat["session_id"].as_str().unwrap());let mut row=store.json(&file).unwrap();row["bot"]["config"]["purpose"]=json!("与原摘要不符");store.install(&file,&serde_json::to_vec(&row).unwrap(),false).unwrap();
        assert_eq!(read(folder.path(),&store,"generic",&bot,&json!({"kind":"tools"})).unwrap_err().code,"hetu.integrity_failure");assert!(!folder.path().join("sessions").exists());
    }

    #[test]
    fn pi_catalog_projects_native_skill_paths_and_keeps_original_bot() {
        let (folder, store, mut bot) = setup("gui");
        bot.config.execution.provider_id = "pi".into();
        let chat = home(&store, &bot, "pi-home", None);
        let session = chat["session_id"].clone();
        let original_context = bot.context().unwrap();
        let skill = folder.path().join("registered/skills/probe/SKILL.md");
        let native_path = skill.clone();
        let worker = host(folder.path(), 2, Some("pi_skill_catalog"), move |index, input| {
            assert_eq!(input["expected_bot_context"], original_context);
            if index == 0 {
                assert_eq!(input["method"], "read");
                json!({"session_id":session,"generation":7,"state":"ready"})
            } else {
                assert_eq!(input["method"], "bot_skill_catalog");
                assert_eq!(input["generation"], 7);
                json!({"session_id":session,"generation":7,"state":"ready","skill_identity":"reported",
                    "revision":2,"total":2,"next_offset":null,"skills":[
                        {"name":"probe","path":native_path,"description":"Probe","private":"ignored"},
                        {"name":"relative","path":"relative/SKILL.md"}
                    ]})
            }
        });
        let result = read(folder.path(), &store, "generic", &bot, &json!({"kind":"skills"})).unwrap();
        worker.join().unwrap();
        assert_eq!(result["skills"], json!([{"name":"probe","path":skill,"description":"Probe"},{"name":"relative"}]));
        assert_eq!(result["catalog_revision"], 2);
    }
}
