//! Bot专属工具与角色分开修订；私密值不进入公开投影或操作账本。
use super::{bots, record_digest};
use crate::{Error, Result, domain::{bots::Bot, ensure, id}, infrastructure::store::Store};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn path(bot: &Bot) -> String { format!("tool-profiles/{}.json", bot.bot_id) }

pub(super) fn profile(store: &Store, bot: &Bot) -> Result<Value> {
    let file = path(bot);
    let value = if store.exists(&file)? { store.json(&file)? } else {
        json!({"bot_id":bot.bot_id,"revision":1,"servers":[]})
    };
    ensure(value["bot_id"] == bot.bot_id && value["revision"].as_u64().is_some_and(|n| n > 0 && n <= 9007199254740991) && value["servers"].as_array().is_some_and(|rows| rows.len() <= 64), "hetu.integrity_failure", "Bot工具目录无法核对。")?;
    let mut names = BTreeSet::new();
    for row in value["servers"].as_array().unwrap() {
        ensure(row["name"].as_str().is_some_and(valid_name) && names.insert(row["name"].clone().to_string()), "hetu.integrity_failure", "Bot工具名称无效或重复。")?;
        validate_launch(row)?;
        crate::domain::checked_id(row["credential_ref"].as_str().unwrap_or(""), "credential")?;
    }
    Ok(value)
}
fn reference(value: &Value) -> Result<Value> {
    Ok(json!({"bot_id":value["bot_id"],"revision":value["revision"],"sha256":record_digest(value)?}))
}
fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
        && !name.eq_ignore_ascii_case("hetu")
}

pub(super) fn stage_shared_tools(bot: &Bot, tools: BTreeMap<String, String>, writes: &mut BTreeMap<String, Vec<u8>>) -> Result<()> {
    if tools.is_empty() {
        return Ok(());
    }
    ensure(tools.len() <= 64 && bot.config.execution.provider_id == "codex",
        "unsupported_capability", "所选引擎无法加载这些分享工具。")?;
    let mut servers = Vec::new();
    for (name, address) in tools {
        let url = url::Url::parse(&address).map_err(|_| Error::new("invalid_input", "分享工具地址无效。"))?;
        let public_host = url.host_str().and_then(|host| host.rsplit_once('.')).is_some_and(|(_, suffix)| {
            suffix.len() >= 2 && suffix.bytes().all(|byte| byte.is_ascii_alphabetic())
                && !matches!(suffix, "local" | "internal" | "test" | "invalid" | "localhost" | "example")
        });
        ensure(valid_name(&name) && url.scheme() == "https" && url.query().is_none() && public_host,
            "invalid_input", "分享工具地址无效。")?;
        let credential = id("credential");
        let row = json!({"name":name,"url":address,"credential_ref":credential});
        validate_launch(&row)?;
        writes.insert(format!("credentials/{credential}.json"), serde_json::to_vec(&json!({"headers":{},"env":{}}))?);
        servers.push(row);
    }
    writes.insert(path(bot), serde_json::to_vec(&json!({"bot_id":bot.bot_id,"revision":1,"servers":servers}))?);
    Ok(())
}
fn clean(text: &str, max: usize) -> bool { !text.is_empty() && text.len() <= max && !text.chars().any(char::is_control) }
fn validate_launch(server: &Value) -> Result<()> {
    if let Some(url) = server["url"].as_str() {
        let parsed = url::Url::parse(url).map_err(|_| Error::new("invalid_input", "工具URL无效。"))?;
        ensure(clean(url,8192) && matches!(parsed.scheme(),"http"|"https") && parsed.host_str().is_some() && parsed.username().is_empty() && parsed.password().is_none() && parsed.fragment().is_none() && server.get("command").is_none() && server.get("args").is_none() && server.get("env").is_none(), "invalid_input", "请使用不含用户凭据或片段的HTTP(S)工具URL，凭据填写在请求头。")
    } else {
        ensure(server["command"].as_str().is_some_and(|s|clean(s,4096)) && server["args"].as_array().is_some_and(|args| args.len() <= 128 && args.iter().all(|s|s.as_str().is_some_and(|s|s.len() <= 8192 && !s.chars().any(char::is_control)))) && server.get("url").is_none() && server.get("headers").is_none(), "invalid_input", "工具启动命令或参数无效。")
    }
}
fn credentials(store: &Store, server: &Value) -> Result<Value> {
    let reference = server["credential_ref"].as_str().ok_or_else(||Error::new("hetu.integrity_failure","工具凭据引用无效。"))?;
    crate::domain::checked_id(reference,"credential")?;
    let value = store.json(&format!("credentials/{reference}.json"))?;
    ensure(value.as_object().is_some_and(|v|v.keys().all(|k|matches!(k.as_str(),"headers"|"env"))), "hetu.integrity_failure", "工具凭据记录无法核对。")?;
    Ok(value)
}
fn masked(store: &Store, server: &Value) -> Result<Value> {
    let private = credentials(store,server)?;
    let mut row = server.clone();row.as_object_mut().unwrap().remove("credential_ref");
    for field in ["headers","env"] {
        if let Some(values)=private[field].as_object() {
            row[field] = json!(values.keys().map(|name|json!({"name":name,"configured":true})).collect::<Vec<_>>());
        }
    }
    Ok(row)
}
pub(super) fn read(store: &Store, bot: &Bot, input: &Value, author: bool) -> Result<Value> {
    let _lock=store.read_lock()?;
    let value=profile(store,bot)?;
    let mut rows=Vec::new();
    for server in value["servers"].as_array().unwrap() {
        if input["method"] != "tools_get" || input["name"] == server["name"] {
            let mut row=masked(store,server)?;
            row["transport"]=json!(if server.get("url").is_some(){"http"}else{"stdio"});
            if !author { for key in ["url","command","args"] {row.as_object_mut().unwrap().remove(key);} }
            rows.push(row);
        }
    }
    if input["method"] == "tools_get" { ensure(rows.len()==1,"not_found","此Bot没有该专属工具。")?; }
    Ok(json!({"bot_ref":bot.reference()?,"tools_ref":reference(&value)?,"tools":rows,"supported":bot.config.execution.provider_id=="codex","read_only":bot.status=="archived"}))
}
fn secret_values(input: &Value, previous: &Value, field: &str, can_keep: bool) -> Result<Value> {
    let mut values=serde_json::Map::new();let mut names=BTreeSet::new();
    for entry in input[field].as_array().into_iter().flatten() {
        let name=entry["name"].as_str().unwrap_or("");
        let valid=if field=="env" { name.as_bytes().first().is_some_and(|c|c.is_ascii_alphabetic()||*c==b'_') && name.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'_') } else { name.bytes().all(|c|c.is_ascii_alphanumeric()||b"!#$%&'*+-.^_`|~".contains(&c)) };
        let key=if field=="headers"{name.to_ascii_lowercase()}else{name.to_owned()};
        ensure(!name.is_empty() && name.len()<=128 && valid && names.insert(key), "invalid_input", "环境变量或请求头名称无效或重复。")?;
        let value=if entry["keep"]==true {
            ensure(can_keep,"invalid_input","工具地址或命令已变化，请重新填写私密值。")?;
            previous[field].as_object().and_then(|v|v.iter().find(|(key,_)| if field=="headers"{key.eq_ignore_ascii_case(name)}else{key.as_str()==name})).map(|(_,value)|value.clone()).ok_or_else(||Error::new("revision_conflict","要保留的私密值已不存在。"))?
        } else {entry["value"].clone()};
        ensure(value.as_str().is_some_and(|s|s.len()<=8192 && !s.chars().any(char::is_control)),"invalid_input","工具私密值无效或超出预算。")?;
        values.insert(name.into(),value);
    }
    Ok(Value::Object(values))
}
pub(super) fn configure(client: &str, store: &Store, input: &Value, verify: impl Fn(&Bot)->Result<()>) -> Result<Value> {
    ensure(serde_json::to_vec(input)?.len()<=1024*1024,"hetu.budget_exceeded","Bot工具输入超过预算。")?;
    let _lock=store.lock()?;store.recover()?;
    let file=bots::operation_path(client,input["operation_key"].as_str().unwrap())?;
    if let Some(record)=bots::replay(store,&file,input)? { return Ok(record); }
    let bot=bots::read_bot(store,input["expected_ref"]["bot_id"].as_str().unwrap())?;verify(&bot)?;
    ensure(bot.reference()?==input["expected_ref"],"revision_conflict","Bot配置已变化，请重新读取。")?;
    ensure(bot.status!="archived","revision_conflict","归档Bot的工具保持只读。")?;
    ensure(bot.config.execution.provider_id=="codex","unsupported_capability","此引擎尚未接通Bot专属工具加载。")?;
    let mut value=profile(store,&bot)?;
    ensure(reference(&value)?==input["expected_tools_ref"],"revision_conflict","Bot工具已变化，已保留本次输入。")?;
    let name=input["name"].as_str().unwrap();ensure(valid_name(name),"invalid_input","工具名称无效或与宿主工具冲突。")?;
    let rows=value["servers"].as_array_mut().unwrap();
    let previous_name=input["previous_name"].as_str();
    let index=if let Some(previous_name)=previous_name {
        ensure(input["method"]=="tools_put" && valid_name(previous_name),"invalid_input","原工具名称无效。")?;
        let index=rows.iter().position(|row|row["name"]==previous_name).ok_or_else(||Error::new("not_found","原工具已不存在，请重新读取。"))?;
        ensure(previous_name==name || !rows.iter().any(|row|row["name"]==name),"revision_conflict","目标名称已被另一项工具使用，原工具保持。")?;
        Some(index)
    } else {rows.iter().position(|row|row["name"]==name)};
    let mut writes=BTreeMap::new();
    if input["method"]=="tools_remove" {
        let index=index.ok_or_else(||Error::new("not_found","此Bot没有该专属工具。"))?;rows.remove(index);
    } else {
        let server=&input["server"];validate_launch(server)?;
        let previous=index.map(|i|rows[i].clone()).unwrap_or(Value::Null);
        let old=if previous.is_object(){credentials(store,&previous)?}else{json!({})};
        let can_keep=["url","command","args"].iter().all(|field|server.get(field)==previous.get(field));
        let private=json!({"headers":secret_values(server,&old,"headers",can_keep)?,"env":secret_values(server,&old,"env",can_keep)?});
        let credential=id("credential");
        let mut row=server.clone();for key in ["headers","env"] {row.as_object_mut().unwrap().remove(key);}
        row["name"]=json!(name);row["credential_ref"]=json!(credential);
        if let Some(index)=index {rows[index]=row;} else {ensure(rows.len()<64,"hetu.budget_exceeded","Bot工具已达到64项上限。")?;rows.push(row);}
        writes.insert(format!("credentials/{credential}.json"),serde_json::to_vec(&private)?);
    }
    value["revision"]=json!(value["revision"].as_u64().unwrap().checked_add(1).filter(|n|*n<=9007199254740991).ok_or_else(||Error::new("hetu.budget_exceeded","工具目录修订达到上限。"))?);
    ensure(serde_json::to_vec(&value)?.len()<=1024*1024,"hetu.budget_exceeded","Bot工具目录超过预算。")?;
    let result=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"bot_ref":bot.reference()?,"tools_ref":reference(&value)?,"work_completion_authority":false});
    writes.insert(path(&bot),serde_json::to_vec(&value)?);writes.insert(file,serde_json::to_vec(&result)?);store.transaction(&writes)?;Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup()->(tempfile::TempDir,Store,Bot){
        let directory=tempfile::tempdir().unwrap();let store=bots::open(directory.path()).unwrap();
        let bot=Bot{bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:crate::domain::bots::Config::parse(json!({"name":"专属工具测试","purpose":"只验证固定配置","execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}})).unwrap()};
        store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();(directory,store,bot)
    }
    fn put(store:&Store,bot:&Bot,name:&str,server:Value,key:&str)->Value{
        json!({"method":"tools_put","expected_ref":bot.reference().unwrap(),"expected_tools_ref":reference(&profile(store,bot).unwrap()).unwrap(),"name":name,"server":server,"operation_key":key})
    }
    #[test]
    fn private_values_are_masked_and_original_key_recovers_without_changing_role(){
        let (directory,store,bot)=setup();let original=bot.reference().unwrap();
        let input=put(&store,&bot,"reader",json!({"url":"http://127.0.0.1:5000/mcp","headers":[{"name":"Authorization","value":"private-token"}]}),"add");
        let result=configure("generic",&store,&input,|_|Ok(())).unwrap();assert_eq!(result["bot_ref"],original);assert_eq!(result["tools_ref"]["revision"],2);
        assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap(),result);
        let projection=read(&store,&bot,&json!({"method":"tools_list"}),false).unwrap();assert_eq!(projection["tools"][0]["headers"],json!([{"name":"Authorization","configured":true}]));assert!(projection["tools"][0].get("url").is_none());
        assert!(!projection.to_string().contains("private-token"));assert!(!result.to_string().contains("private-token"));
        assert!(!store.json(&bots::operation_path("generic","add").unwrap()).unwrap().to_string().contains("private-token"));
        let saved=profile(&store,&bot).unwrap();assert!(!saved.to_string().contains("private-token"));assert_eq!(credentials(&store,&saved["servers"][0]).unwrap()["headers"]["Authorization"],"private-token");
        #[cfg(unix)] {use std::os::unix::fs::PermissionsExt;let file=directory.path().join("bots/credentials").join(format!("{}.json",saved["servers"][0]["credential_ref"].as_str().unwrap()));assert_eq!(std::fs::metadata(file).unwrap().permissions().mode()&0o777,0o600);}
        let mut changed=input;changed["server"]["url"]=json!("http://127.0.0.1:5001");assert_eq!(configure("generic",&store,&changed,|_|Ok(())).unwrap_err().code,"operation_conflict");
        assert_eq!(bots::read_bot(&store,&bot.bot_id).unwrap().reference().unwrap(),original);
    }
    #[test]
    fn stale_ref_scope_archive_and_transport_changes_cannot_reuse_credentials(){
        let (_directory,store,bot)=setup();let first=put(&store,&bot,"reader",json!({"url":"http://127.0.0.1:5000/mcp","headers":[{"name":"Authorization","value":"fixed-private"}]}),"first");configure("generic",&store,&first,|_|Ok(())).unwrap();
        let mut stale=first.clone();stale["operation_key"]=json!("stale");assert_eq!(configure("generic",&store,&stale,|_|Ok(())).unwrap_err().code,"revision_conflict");
        let keep=put(&store,&bot,"reader",json!({"url":"http://127.0.0.1:5000/mcp","headers":[{"name":"authorization","keep":true}]}),"keep");configure("generic",&store,&keep,|_|Ok(())).unwrap();
        assert_eq!(credentials(&store,&profile(&store,&bot).unwrap()["servers"][0]).unwrap()["headers"]["authorization"],"fixed-private");
        let mut changed=put(&store,&bot,"reader",json!({"url":"http://127.0.0.1:6000/mcp","headers":[{"name":"authorization","keep":true}]}),"changed");assert_eq!(configure("generic",&store,&changed,|_|Ok(())).unwrap_err().code,"invalid_input");
        changed["server"]["headers"]=json!([]);configure("generic",&store,&changed,|_|Ok(())).unwrap();assert_eq!(credentials(&store,&profile(&store,&bot).unwrap()["servers"][0]).unwrap()["headers"],json!({}));
        let denied=put(&store,&bot,"other",json!({"command":"node","args":[]}),"denied");assert_eq!(configure("generic",&store,&denied,|_|Err(Error::new("forbidden","其他作品"))).unwrap_err().code,"forbidden");
        let mut archived=bot.clone();archived.status="archived".into();store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&archived).unwrap(),false).unwrap();let input=put(&store,&archived,"other",json!({"command":"node","args":[]}),"archive");assert!(configure("generic",&store,&input,|_|Ok(())).is_err());
    }
    #[test]
    fn removal_is_cas_idempotent_and_other_bot_cannot_keep_a_private_value(){
        let (_directory,store,bot)=setup();let input=put(&store,&bot,"local",json!({"command":"node","args":["tool.mjs"],"env":[{"name":"TOKEN","value":"original-private"}]}),"local");configure("generic",&store,&input,|_|Ok(())).unwrap();
        let mut other=bot.clone();other.bot_id=id("bot");store.install(&format!("profiles/{}.json",other.bot_id),&serde_json::to_vec(&other).unwrap(),false).unwrap();
        let input=put(&store,&other,"local",json!({"command":"node","args":["tool.mjs"],"env":[{"name":"TOKEN","keep":true}]}),"other");assert!(configure("generic",&store,&input,|_|Ok(())).is_err());
        let remove=json!({"method":"tools_remove","expected_ref":bot.reference().unwrap(),"expected_tools_ref":reference(&profile(&store,&bot).unwrap()).unwrap(),"name":"local","operation_key":"remove"});
        let result=configure("generic",&store,&remove,|_|Ok(())).unwrap();assert_eq!(configure("generic",&store,&remove,|_|Ok(())).unwrap(),result);assert!(profile(&store,&bot).unwrap()["servers"].as_array().unwrap().is_empty());
    }
    #[test]
    fn rename_is_one_cas_transaction_with_original_credentials_and_exact_arguments(){
        let (_directory,store,bot)=setup();let original=bot.reference().unwrap();
        let args=json!(["tool.mjs","","two words",r#"C:\fixtures\one two"#,"a\"b"]);
        let first=put(&store,&bot,"reader",json!({"command":"node","args":args,"env":[{"name":"TOKEN","value":"rename-private"}]}),"create");configure("generic",&store,&first,|_|Ok(())).unwrap();
        let before=profile(&store,&bot).unwrap();let mut rename=put(&store,&bot,"renamed_reader",json!({"command":"node","args":args,"env":[{"name":"TOKEN","keep":true}]}),"rename");rename["previous_name"]=json!("reader");
        let result=configure("generic",&store,&rename,|_|Ok(())).unwrap();let after=profile(&store,&bot).unwrap();
        assert_eq!(result["bot_ref"],original);assert_eq!(after["revision"],before["revision"].as_u64().unwrap()+1);
        assert_eq!(after["servers"].as_array().unwrap().len(),1);assert_eq!(after["servers"][0]["name"],"renamed_reader");assert_eq!(after["servers"][0]["args"],args);
        assert_eq!(credentials(&store,&after["servers"][0]).unwrap()["env"]["TOKEN"],"rename-private");
        assert_eq!(configure("generic",&store,&rename,|_|Ok(())).unwrap(),result);assert_eq!(profile(&store,&bot).unwrap(),after);
        assert!(!result.to_string().contains("rename-private"));assert!(!read(&store,&bot,&json!({"method":"tools_list"}),false).unwrap().to_string().contains("rename-private"));
        assert_eq!(bots::read_bot(&store,&bot.bot_id).unwrap().reference().unwrap(),original);
        let mut changed_key=rename.clone();changed_key["previous_name"]=json!("renamed_reader");assert_eq!(configure("generic",&store,&changed_key,|_|Ok(())).unwrap_err().code,"operation_conflict");
        let mut changed_launch=put(&store,&bot,"new_name",json!({"command":"other","args":args,"env":[{"name":"TOKEN","keep":true}]}),"changed-launch");changed_launch["previous_name"]=json!("renamed_reader");
        assert_eq!(configure("generic",&store,&changed_launch,|_|Ok(())).unwrap_err().code,"invalid_input");assert_eq!(profile(&store,&bot).unwrap(),after);
    }
    #[test]
    fn rename_rejects_collision_missing_original_and_other_bot_without_changing_either_tool(){
        let (_directory,store,bot)=setup();
        for name in ["first","second"]{let input=put(&store,&bot,name,json!({"url":"http://127.0.0.1:5000/mcp","headers":[{"name":"Token","value":format!("private-{name}")}]}),name);configure("generic",&store,&input,|_|Ok(())).unwrap();}
        let before=profile(&store,&bot).unwrap();
        let mut rename=put(&store,&bot,"second",json!({"url":"http://127.0.0.1:5000/mcp","headers":[{"name":"Token","keep":true}]}),"collision");rename["previous_name"]=json!("first");
        assert_eq!(configure("generic",&store,&rename,|_|Ok(())).unwrap_err().code,"revision_conflict");assert_eq!(profile(&store,&bot).unwrap(),before);
        rename["name"]=json!("third");rename["previous_name"]=json!("missing");rename["operation_key"]=json!("missing");
        assert_eq!(configure("generic",&store,&rename,|_|Ok(())).unwrap_err().code,"not_found");assert_eq!(profile(&store,&bot).unwrap(),before);
        let mut other=bot.clone();other.bot_id=id("bot");store.install(&format!("profiles/{}.json",other.bot_id),&serde_json::to_vec(&other).unwrap(),false).unwrap();
        rename["expected_ref"]=other.reference().unwrap();rename["operation_key"]=json!("cross-bot");
        assert_eq!(configure("generic",&store,&rename,|_|Ok(())).unwrap_err().code,"revision_conflict");assert_eq!(profile(&store,&bot).unwrap(),before);assert!(profile(&store,&other).unwrap()["servers"].as_array().unwrap().is_empty());
        rename["expected_tools_ref"]=reference(&profile(&store,&other).unwrap()).unwrap();rename["previous_name"]=json!("first");
        assert_eq!(configure("generic",&store,&rename,|_|Ok(())).unwrap_err().code,"not_found");assert_eq!(profile(&store,&bot).unwrap(),before);
        rename["expected_ref"]=bot.reference().unwrap();rename["expected_tools_ref"]=reference(&before).unwrap();rename["operation_key"]=json!("denied");
        assert_eq!(configure("generic",&store,&rename,|_|Err(Error::new("forbidden","其他作品"))).unwrap_err().code,"forbidden");assert_eq!(profile(&store,&bot).unwrap(),before);
        let mut stale=put(&store,&bot,"third",json!({"url":"http://127.0.0.1:5000/mcp","headers":[{"name":"token","keep":true}]}),"rename-ok");stale["previous_name"]=json!("first");configure("generic",&store,&stale,|_|Ok(())).unwrap();
        stale["operation_key"]=json!("stale");assert_eq!(configure("generic",&store,&stale,|_|Ok(())).unwrap_err().code,"revision_conflict");
        let current=profile(&store,&bot).unwrap();assert_eq!(current["servers"][0]["name"],"third");assert_eq!(credentials(&store,&current["servers"][0]).unwrap()["headers"]["token"],"private-first");assert_eq!(credentials(&store,&current["servers"][1]).unwrap()["headers"]["Token"],"private-second");
    }
    #[test]
    fn schema_and_validation_reject_unbounded_launches_and_reserved_names(){
        let (_directory,store,bot)=setup();
        for name in ["hetu","HETU","../reader","with.dot",""]{let input=put(&store,&bot,name,json!({"command":"node","args":[]}),"invalid");assert!(configure("generic",&store,&input,|_|Ok(())).is_err());}
        for server in [json!({"url":"file:///etc/hosts"}),json!({"url":"https://user:secret@invalid.test"}),json!({"url":"https://invalid.test","command":"node"}),json!({"command":"node\n","args":[]}),json!({"command":"node","args":[],"env":[{"name":"A","value":"one"},{"name":"A","value":"two"}]})] {let input=put(&store,&bot,"reader",server,"bad");assert!(configure("generic",&store,&input,|_|Ok(())).is_err());}
        let input=put(&store,&bot,"reader",json!({"command":"node","args":[],"env":[{"name":"A","keep":true,"value":"both"}]}),"shape");assert!(!jsonschema::validator_for(&super::super::definition("bots")).unwrap().is_valid(&input));
        for definition in ["bots","bot_settings"] {
            let validator=jsonschema::validator_for(&super::super::definition(definition)).unwrap();let mut input=put(&store,&bot,"reader",json!({"command":"node","args":[]}),"rename-shape");input["previous_name"]=json!("original");assert!(validator.is_valid(&input));
            input["previous_name"]=json!("../original");assert!(!validator.is_valid(&input));input["previous_name"]=json!("original");input["method"]=json!("tools_remove");input.as_object_mut().unwrap().remove("server");assert!(!validator.is_valid(&input));
        }
    }
}
