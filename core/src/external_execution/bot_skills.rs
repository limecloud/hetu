//! Bot技能来源独立修订；固定包与可信项目选择不扩大作品权限。
use super::{bots, record_digest};
use crate::{Error, Result, domain::{bots::Bot, ensure, id, digest}, infrastructure::store::Store};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, BTreeSet}, path::Path};

fn path(bot:&Bot)->String {format!("skill-profiles/{}.json",bot.bot_id)}
fn valid_id(value:&str)->bool {!value.is_empty()&&value.len()<=64&&value.as_bytes()[0].is_ascii_alphanumeric()&&value.bytes().all(|c|c.is_ascii_alphanumeric()||b"_-".contains(&c))}
fn clean(value:&str,max:usize)->bool {!value.is_empty()&&value.len()<=max&&!value.chars().any(char::is_control)}
fn safe_path(value:&str)->bool {
    value.len()<=240&&!value.contains('\\')&&value.split('/').all(|part|!part.is_empty()&&part!="."&&part!=".."&&part.bytes().all(|c|c.is_ascii_alphanumeric()||b"_.-".contains(&c)))
}
pub(super) fn profile(store:&Store,bot:&Bot)->Result<Value>{
    let value=if store.exists(&path(bot))? {store.json(&path(bot))?}else{json!({"bot_id":bot.bot_id,"revision":1,"sources":[]})};
    ensure(value["bot_id"]==bot.bot_id&&value["revision"].as_u64().is_some_and(|n|n>0&&n<=9007199254740991)&&value["sources"].as_array().is_some_and(|rows|rows.len()<=32),"hetu.integrity_failure","Bot技能来源目录无法核对。")?;
    let mut seen=BTreeSet::new();
    for row in value["sources"].as_array().unwrap(){
        let source=row["source_id"].as_str().unwrap_or("");
        ensure(valid_id(source)&&seen.insert(source)&&row["label"].as_str().is_some_and(|s|clean(s,200)),"hetu.integrity_failure","Bot技能来源身份无效。")?;
        match row["kind"].as_str(){
            Some("project")=>ensure(row["root"].as_str().is_some_and(|s|clean(s,4096)&&Path::new(s).is_absolute()),"hetu.integrity_failure","技能项目位置无效。")?,
            Some("own")=>{
                crate::domain::checked_id(row["package_id"].as_str().unwrap_or(""),"skillpackage")?;
                ensure(row["package_sha256"].as_str().is_some_and(|s|s.len()==64&&s.bytes().all(|c|c.is_ascii_hexdigit()))&&row["file_count"].as_u64().is_some_and(|n|n>0&&n<=64),"hetu.integrity_failure","Bot技能包引用无效。")?;
            },
            _=>return Err(Error::new("hetu.integrity_failure","Bot技能来源类型无效。")),
        }
    }
    Ok(value)
}
fn reference(value:&Value)->Result<Value>{Ok(json!({"bot_id":value["bot_id"],"revision":value["revision"],"sha256":record_digest(value)?}))}

pub(super) fn share_documents(store: &Store, bot: &Bot) -> Result<Value> {
    let profile = profile(store, bot)?;
    let mut sources = Vec::new();
    let mut projects = Vec::new();
    let mut total_bytes = 0;
    for source in profile["sources"].as_array().unwrap() {
        if source["kind"] == "project" {
            projects.push(json!({"source_id":source["source_id"],"root":source["root"],"label":source["label"]}));
            continue;
        }
        let root = format!("skill-packages/{}/{}", bot.bot_id, source["package_id"].as_str().unwrap());
        let manifest = store.json(&format!("{root}/manifest.json"))?;
        let files = manifest["files"].as_object().ok_or_else(|| Error::new("hetu.integrity_failure", "技能包缺少文件清单。"))?;
        ensure(Some(files.len() as u64) == source["file_count"].as_u64() && manifest["package_sha256"] == source["package_sha256"]
            && record_digest(files)? == source["package_sha256"], "hetu.integrity_failure", "技能包文件清单无法核对。")?;
        let mut documents = Vec::new();
        let mut skipped = 0;
        for (path, sha256) in files {
            ensure(safe_path(path), "hetu.integrity_failure", "技能包文稿路径无效。")?;
            let parts: Vec<_> = path.split('/').collect();
            let name = parts.last().unwrap().to_ascii_lowercase();
            let allowed = parts.len() >= 3 && parts[0] == "skills"
                && parts.iter().all(|part| !part.starts_with('.'))
                && !(parts.len() > 3 && parts[2].eq_ignore_ascii_case("agents"))
                && !matches!(name.as_str(), "agents.md" | "claude.md" | "gemini.md")
                && [".md", ".markdown", ".txt"].iter().any(|suffix| name.ends_with(suffix));
            if !allowed {
                skipped += 1;
                continue;
            }
            let raw = store.read(&format!("{root}/{path}"))?;
            ensure(sha256 == &digest(&raw), "hetu.integrity_failure", "技能包文稿摘要不匹配。")?;
            let Ok(content) = String::from_utf8(raw) else {
                skipped += 1;
                continue;
            };
            total_bytes += content.len();
            ensure(total_bytes <= 768 * 1024, "hetu.budget_exceeded", "分享技能文稿超过预览预算。")?;
            documents.push(json!({"path":path, "content":content}));
        }
        sources.push(json!({"source_id":source["source_id"], "documents":documents, "skipped":skipped}));
    }
    Ok(json!({"sources":sources,"projects":projects}))
}

pub(super) fn stage_shared_skills(bot: &Bot, files: BTreeMap<String, String>, writes: &mut BTreeMap<String, Vec<u8>>) -> Result<()> {
    if files.is_empty() {
        return Ok(());
    }
    ensure(files.len() <= 64, "hetu.budget_exceeded", "分享技能超过64份文件。")?;
    let package_id = id("skillpackage");
    let root = format!("skill-packages/{}/{package_id}", bot.bot_id);
    let mut hashes = BTreeMap::new();
    let mut folded = BTreeSet::new();
    for (name, content) in files {
        let parts: Vec<_> = name.split('/').collect();
        let file = parts.last().unwrap().to_ascii_lowercase();
        ensure(safe_path(&name) && parts.len() >= 3 && parts[0] == "skills"
            && parts.iter().all(|part| !part.starts_with('.'))
            && !(parts.len() > 3 && parts[2].eq_ignore_ascii_case("agents"))
            && !matches!(file.as_str(), "agents.md" | "claude.md" | "gemini.md")
            && [".md", ".markdown", ".txt"].iter().any(|suffix| file.ends_with(suffix))
            && folded.insert(name.to_ascii_lowercase()) && !content.contains('\0'),
            "invalid_input", "分享技能含不支持的文件。")?;
        hashes.insert(name.clone(), digest(content.as_bytes()));
        writes.insert(format!("{root}/{name}"), content.into_bytes());
    }
    for name in hashes.keys() {
        let folder = name.split('/').take(2).collect::<Vec<_>>().join("/");
        ensure(hashes.contains_key(&format!("{folder}/SKILL.md"))
            && !name.match_indices('/').any(|(end, _)| folded.contains(&name[..end].to_ascii_lowercase())),
            "invalid_input", "分享技能的目录或声明无效。")?;
    }
    let sha = record_digest(&hashes)?;
    let directory = json!({"bot_id":bot.bot_id,"revision":1,"sources":[{
        "source_id":"shared","label":"分享技能","kind":"own","package_id":package_id,
        "package_sha256":sha,"file_count":hashes.len()
    }]});
    writes.insert(format!("{root}/manifest.json"), serde_json::to_vec(&json!({"files":hashes,"package_sha256":sha}))?);
    writes.insert(path(bot), serde_json::to_vec(&directory)?);
    Ok(())
}
fn supports_bot_skills(bot: &Bot) -> bool {
    let execution = &bot.config.execution;
    matches!(execution.provider_id.as_str(), "codex" | "claude-code" | "pi")
        || bots::bot_skill_resource_status(&execution.provider_id, &execution.surface).is_some()
}

pub(super) fn read(store:&Store,bot:&Bot,author:bool)->Result<Value>{
    let _lock=store.read_lock()?;let value=profile(store,bot)?;
    let rows=value["sources"].as_array().unwrap().iter().map(|row|{
        let mut row=row.clone();if !author {row.as_object_mut().unwrap().remove("root");row.as_object_mut().unwrap().remove("package_id");}row
    }).collect::<Vec<_>>();
    Ok(json!({"bot_ref":bot.reference()?,"skills_ref":reference(&value)?,"sources":rows,"supported":supports_bot_skills(bot),"read_only":bot.status=="archived"}))
}
pub(super) fn configure(client:&str,store:&Store,input:&Value,verify:impl Fn(&Bot)->Result<()>)->Result<Value>{
    ensure(serde_json::to_vec(input)?.len()<=4*1024*1024,"hetu.budget_exceeded","Bot技能输入超过预算。")?;
    let _lock=store.lock()?;store.recover()?;
    let file=bots::operation_path(client,input["operation_key"].as_str().unwrap())?;
    if let Some(record)=bots::replay(store,&file,input)?{return Ok(record);}
    let bot=bots::read_bot(store,input["expected_ref"]["bot_id"].as_str().unwrap())?;verify(&bot)?;
    ensure(bot.reference()?==input["expected_ref"],"revision_conflict","Bot配置已变化，请重新读取。")?;
    ensure(bot.status!="archived","revision_conflict","归档Bot的技能来源保持只读。")?;
    ensure(supports_bot_skills(&bot),"unsupported_capability","此引擎尚未接通Bot专属技能加载。")?;
    let mut value=profile(store,&bot)?;ensure(reference(&value)?==input["expected_skills_ref"],"revision_conflict","Bot技能来源已变化，原输入已保留。")?;
    let source=input["source_id"].as_str().unwrap();ensure(valid_id(source),"invalid_input","技能来源标识无效。")?;
    let rows=value["sources"].as_array_mut().unwrap();let index=rows.iter().position(|row|row["source_id"]==source);let mut writes=BTreeMap::new();
    if input["method"]=="skills_remove"{
        let index=index.ok_or_else(||Error::new("not_found","此Bot没有该技能来源。"))?;rows.remove(index);
    }else{
        let label=input["label"].as_str().unwrap_or("");ensure(clean(label,200),"invalid_input","请填写有效技能来源名称。")?;
        let row=if input["method"]=="skills_project_put"{
            ensure(input["root"].as_str().is_some_and(|s|clean(s,4096)&&Path::new(s).is_absolute()),"invalid_input","技能项目需要可信本机位置。")?;
            json!({"source_id":source,"label":label,"kind":"project","root":input["root"]})
        }else{
            let entries=input["files"].as_array().ok_or_else(||Error::new("invalid_input","技能包缺少固定文件。"))?;
            ensure(!entries.is_empty()&&entries.len()<=64,"hetu.budget_exceeded","技能包文件数量超过预算。")?;
            let mut files=BTreeMap::new();let mut hashes=BTreeMap::new();let mut folded=BTreeSet::new();let mut total=0;let mut skills=0;
            for entry in entries{
                let name=entry["path"].as_str().unwrap_or("");ensure(safe_path(name)&&!name.split('/').next().unwrap_or("").eq_ignore_ascii_case("manifest.json")&&folded.insert(name.to_ascii_lowercase()),"invalid_input","技能包路径无效或重复。")?;
                let bytes=STANDARD.decode(entry["base64"].as_str().unwrap_or("")).map_err(|_|Error::new("invalid_input","技能文件不是有效base64。"))?;
                total+=bytes.len();ensure(bytes.len()<=512*1024&&total<=2*1024*1024,"hetu.budget_exceeded","技能包字节超过预算。")?;
                let sha=digest(&bytes);ensure(entry["sha256"]==sha,"revision_conflict","技能文件摘要不匹配。")?;
                if name.starts_with("skills/")&&name.ends_with("/SKILL.md"){
                    let text=std::str::from_utf8(&bytes).map_err(|_|Error::new("invalid_input","SKILL.md须为UTF-8文本。"))?;
                    ensure(bytes.len()<=256*1024&&!text.contains('\0'),"invalid_input","SKILL.md无效或超过预算。")?;skills+=1;
                }
                hashes.insert(name.to_owned(),sha);files.insert(name.to_owned(),bytes);
            }
            ensure(skills>0,"invalid_input","技能包需要skills目录中的SKILL.md。")?;
            for name in files.keys(){let mut prefix=String::new();for part in name.split('/').take(name.split('/').count()-1){if !prefix.is_empty(){prefix.push('/');}prefix.push_str(part);ensure(!folded.contains(&prefix.to_ascii_lowercase()),"invalid_input","技能包文件与目录路径冲突。")?;}}
            let sha=record_digest(&hashes)?;ensure(input["package_sha256"]==sha,"revision_conflict","技能包摘要不匹配。")?;
            let package=id("skillpackage");let root=format!("skill-packages/{}/{package}",bot.bot_id);
            for (name,bytes) in files{writes.insert(format!("{root}/{name}"),bytes);}
            writes.insert(format!("{root}/manifest.json"),serde_json::to_vec(&json!({"files":hashes,"package_sha256":sha}))?);
            json!({"source_id":source,"label":label,"kind":"own","package_id":package,"package_sha256":sha,"file_count":entries.len()})
        };
        if let Some(index)=index{ensure(rows[index]["kind"]==row["kind"],"revision_conflict","此来源标识已用于另一类技能来源。")?;rows[index]=row;}
        else{ensure(rows.len()<32,"hetu.budget_exceeded","Bot技能来源已达到32项上限。")?;rows.push(row);}
    }
    value["revision"]=json!(value["revision"].as_u64().unwrap().checked_add(1).filter(|n|*n<=9007199254740991).ok_or_else(||Error::new("hetu.budget_exceeded","技能来源修订达到上限。"))?);
    let result=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"bot_ref":bot.reference()?,"skills_ref":reference(&value)?,"work_completion_authority":false});
    writes.insert(path(&bot),serde_json::to_vec(&value)?);writes.insert(file,serde_json::to_vec(&result)?);store.transaction(&writes)?;Ok(result)
}

#[cfg(test)]
mod tests{
    use super::*;
    fn setup()->(tempfile::TempDir,Store,Bot){
        let directory=tempfile::tempdir().unwrap();let store=bots::open(directory.path()).unwrap();
        let bot=Bot{bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:crate::domain::bots::Config::parse(json!({"name":"技能来源测试","purpose":"核验固定来源与原键","execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}})).unwrap()};
        store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();(directory,store,bot)
    }
    fn put(store:&Store,bot:&Bot,key:&str)->Value{
        let bytes=b"---\nname: isolated-reference\ndescription: Read a fixed reference.\n---\n# Fixed reference\n";
        let hashes=BTreeMap::from([("skills/reference/SKILL.md",digest(bytes))]);
        json!({"method":"skills_put","expected_ref":bot.reference().unwrap(),"expected_skills_ref":reference(&profile(store,bot).unwrap()).unwrap(),"source_id":"own-reference","label":"自身参考方法","package_sha256":record_digest(&hashes).unwrap(),"files":[{"path":"skills/reference/SKILL.md","sha256":digest(bytes),"base64":STANDARD.encode(bytes)}],"operation_key":key})
    }
    #[test]
    fn fixed_package_is_atomic_idempotent_and_does_not_change_role(){
        let (_directory,store,bot)=setup();let input=put(&store,&bot,"install");let original=bot.reference().unwrap();
        let validator=jsonschema::validator_for(&super::super::definition("bots")).unwrap();assert!(validator.is_valid(&input));
        let result=configure("generic",&store,&input,|_|Ok(())).unwrap();assert_eq!(result["skills_ref"]["revision"],2);assert_eq!(result["bot_ref"],original);
        assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap(),result);
        let saved=profile(&store,&bot).unwrap();let package=saved["sources"][0]["package_id"].as_str().unwrap();
        let bytes=store.read(&format!("skill-packages/{}/{package}/skills/reference/SKILL.md",bot.bot_id)).unwrap();assert_eq!(digest(&bytes),input["files"][0]["sha256"]);
        let projected=read(&store,&bot,false).unwrap();assert!(projected["sources"][0].get("package_id").is_none());assert_eq!(bots::read_bot(&store,&bot.bot_id).unwrap().reference().unwrap(),original);
        let mut changed=input.clone();changed["label"]=json!("换输入");assert_eq!(configure("generic",&store,&changed,|_|Ok(())).unwrap_err().code,"operation_conflict");
        let remove=json!({"method":"skills_remove","expected_ref":original,"expected_skills_ref":result["skills_ref"],"source_id":"own-reference","operation_key":"remove"});
        let removed=configure("generic",&store,&remove,|_|Ok(())).unwrap();assert_eq!(configure("generic",&store,&remove,|_|Ok(())).unwrap(),removed);assert!(profile(&store,&bot).unwrap()["sources"].as_array().unwrap().is_empty());
        assert_eq!(digest(store.read(&format!("skill-packages/{}/{package}/skills/reference/SKILL.md",bot.bot_id)).unwrap()),input["files"][0]["sha256"]);
    }
    #[test]
    fn unsafe_bytes_paths_stale_scope_and_archive_do_not_modify_catalog(){
        let (_directory,store,bot)=setup();let empty=profile(&store,&bot).unwrap();
        for name in ["../SKILL.md","/skills/x/SKILL.md","skills/../x/SKILL.md","skills\\x\\SKILL.md","manifest.json"]{
            let mut input=put(&store,&bot,"bad");input["files"][0]["path"]=json!(name);assert!(configure("generic",&store,&input,|_|Ok(())).is_err());assert_eq!(profile(&store,&bot).unwrap(),empty);
        }
        let mut input=put(&store,&bot,"hash");input["files"][0]["sha256"]=json!("0".repeat(64));assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap_err().code,"revision_conflict");
        input=put(&store,&bot,"denied");assert_eq!(configure("generic",&store,&input,|_|Err(Error::new("forbidden","另一作品"))).unwrap_err().code,"forbidden");
        let result=configure("generic",&store,&input,|_|Ok(())).unwrap();input["operation_key"]=json!("stale");assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap_err().code,"revision_conflict");
        let mut other=bot.clone();other.bot_id=id("bot");store.install(&format!("profiles/{}.json",other.bot_id),&serde_json::to_vec(&other).unwrap(),false).unwrap();
        input["expected_ref"]=other.reference().unwrap();input["expected_skills_ref"]=result["skills_ref"].clone();input["operation_key"]=json!("cross");assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap_err().code,"revision_conflict");
        let mut archived=bot.clone();archived.status="archived".into();store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&archived).unwrap(),false).unwrap();
        let input=put(&store,&archived,"archived");assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap_err().code,"revision_conflict");
    }
    #[test]
    fn project_paths_are_private_author_settings_and_kind_collision_is_rejected(){
        let (directory,store,bot)=setup();let input=json!({"method":"skills_project_put","expected_ref":bot.reference().unwrap(),"expected_skills_ref":reference(&profile(&store,&bot).unwrap()).unwrap(),"source_id":"project-1","label":"明确选择的项目","root":directory.path(),"operation_key":"project"});
        assert!(jsonschema::validator_for(&super::super::definition("bot_settings")).unwrap().is_valid(&input));assert!(!jsonschema::validator_for(&super::super::definition("bots")).unwrap().is_valid(&input));
        configure("author-settings",&store,&input,|_|Ok(())).unwrap();let public=read(&store,&bot,false).unwrap();assert!(public["sources"][0].get("root").is_none());assert!(read(&store,&bot,true).unwrap()["sources"][0]["root"].is_string());
        let mut replacement=put(&store,&bot,"collision");replacement["source_id"]=json!("project-1");assert_eq!(configure("generic",&store,&replacement,|_|Ok(())).unwrap_err().code,"revision_conflict");
    }

    #[test]
    fn claude_uses_the_same_sources_and_original_receipt() {
        let (_directory, store, mut bot) = setup();
        bot.config.execution.provider_id = "claude-code".into();
        store.install(
            &format!("profiles/{}.json", bot.bot_id),
            &serde_json::to_vec(&bot).unwrap(),
            false,
        ).unwrap();
        let input = put(&store, &bot, "claude-source");
        let result = configure("generic", &store, &input, |_| Ok(())).unwrap();
        assert_eq!(result["skills_ref"]["revision"], 2);
        assert_eq!(configure("generic", &store, &input, |_| Ok(())).unwrap(), result);
        let projected = read(&store, &bot, false).unwrap();
        assert_eq!(projected["supported"], true);
        assert_eq!(projected["sources"][0]["source_id"], "own-reference");
    }
}
