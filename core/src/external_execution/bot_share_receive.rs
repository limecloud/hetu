use super::super::{bot_home, bot_skills, bot_tools, bots, record_digest};
use crate::{
    Error, Result,
    domain::{bots::{Bot, Config}, digest, ensure, id},
    model_service::ModelService,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const AUTHOR: &str = "author-bot-share";
const CONTENT_LIMIT: usize = 240 * 1024;

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn fields(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|row| row.len() == keys.len() && keys.iter().all(|key| row.contains_key(*key)))
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key].as_str().ok_or_else(|| Error::new("invalid_input", "分享内容缺少必要字段。"))
}

fn read_share(link: &str, version: Option<&str>) -> Result<(Value, Value)> {
    let url = url::Url::parse(link).map_err(|_| Error::new("invalid_input", "请填写完整的河图 Bot 分享链接。"))?;
    let share_id = url.fragment().unwrap_or("");
    ensure(url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
        && url.query().is_none() && url.path() == "/share/bot/" && is_digest(share_id)
        && version.is_none_or(is_digest), "invalid_input", "请填写完整的河图 Bot 分享链接。")?;
    let response = ModelService::open_default()?.read_bot_share(&url, share_id, version)?;
    let content = text(&response, "content")?;
    ensure(content.len() <= CONTENT_LIMIT && response["share_id"] == share_id
        && text(&response, "version_id").is_ok_and(is_digest)
        && version.is_none_or(|fixed| response["version_id"] == fixed)
        && response["updated_at"].as_u64().is_some_and(|time| time <= 8_640_000_000_000_000)
        && response["content_sha256"] == digest(content.as_bytes()), "hetu.integrity_failure", "分享版本或内容摘要无法核对。")?;
    let payload: Value = serde_json::from_str(content)?;
    ensure(fields(&payload, &["version", "identity", "parts"]) && payload["version"] == 1
        && payload["identity"].as_array().is_some_and(|rows| rows.len() == 3 && rows.iter().all(Value::is_string))
        && payload["parts"].as_array().is_some_and(|rows| rows.len() <= 256),
        "invalid_input", "分享内容版本或格式无效。")?;
    let source = json!({"share_id":share_id,"version_id":response["version_id"],"sha256":response["content_sha256"],
        "published_at":response["updated_at"]});
    Ok((source, payload))
}

fn skill_header_is_safe(content: &str) -> bool {
    let Some((header, _)) = content.strip_prefix("---\n").and_then(|value| value.split_once("\n---\n")) else {
        return false;
    };
    let rows: Vec<_> = header.lines().collect();
    rows.len() == 2 && rows[0].starts_with("name: ") && rows[1].starts_with("description: ")
}

pub(super) fn request(method: &str, input: &Value) -> Result<Value> {
    let required: &[&str] = match method {
        "receive_review" => &["method", "link"],
        "receive_operation" => &["method", "operation_key"],
        _ => &["method", "link", "source", "name", "execution", "tools", "operation_key"],
    };
    ensure(fields(input, required), "invalid_input", "请使用确切的 Bot 分享链接与审阅版本。")?;
    if method == "receive_review" {
        let (source, payload) = read_share(text(input, "link")?, None)?;
        return Ok(json!({"source":source,"payload":payload}));
    }
    let key = text(input, "operation_key")?;
    ensure(uuid::Uuid::parse_str(key).is_ok_and(|value| value.get_version_num() == 4 && value.to_string() == key),
        "invalid_input", "请使用原导入操作标识。")?;
    let store = bots::open(&crate::collaboration::default_directory()?)?;
    let receipt = bots::operation_path(AUTHOR, key)?;
    {
        let _lock = store.read_lock()?;
        if method == "receive_operation" {
            return if store.exists(&receipt)? { store.json(&receipt) } else { Ok(Value::Null) };
        }
        if let Some(result) = bots::replay(&store, &receipt, input)? { return Ok(result); }
    }
    let (source, payload) = read_share(text(input, "link")?, Some(text(&input["source"], "version_id")?))?;
    ensure(source == input["source"], "revision_conflict", "分享内容已变化，请重新查看。")?;
    let mut config = json!({"name":text(input, "name")?,"purpose":payload["identity"][1],"execution":input["execution"]});
    let mut home = BTreeMap::new();
    let mut skills = BTreeMap::new();
    let mut tools = BTreeMap::new();
    let mut note = String::new();
    let selected_tools = input["tools"].as_array().ok_or_else(|| Error::new("invalid_input", "请明确选择要接入的工具。"))?;
    let selections: BTreeSet<_> = selected_tools.iter().filter_map(Value::as_str).collect();
    ensure(selections.len() == selected_tools.len() && selections.len() <= 64, "invalid_input", "分享工具选择无效。")?;

    for part in payload["parts"].as_array().unwrap() {
        let kind = text(part, "kind")?;
        let files = part["documents"].as_array().ok_or_else(|| Error::new("invalid_input", "分享内容缺少文稿。"))?;
        for file in files {
            let path = text(file, "path")?;
            let content = text(file, "content")?;
            match kind {
                "identity" => {},
                "soul" | "memory" => {
                    ensure((kind == "soul" && path == "SOUL.md") || (kind == "memory" && bot_home::memory_path(path)),
                        "invalid_input", "分享资料路径无效。")?;
                    ensure(home.insert(path.into(), content.into()).is_none(), "invalid_input", "分享资料重复。")?;
                },
                "skills" => {
                    ensure(!path.ends_with("/SKILL.md") || skill_header_is_safe(content),
                        "invalid_input", "分享技能声明含无法导入的字段。")?;
                    ensure(skills.insert(path.into(), content.into()).is_none(), "invalid_input", "分享技能文稿重复。")?;
                },
                "tools" => if selections.contains(path) {
                    ensure(tools.insert(path.into(), content.into()).is_none(), "invalid_input", "分享工具重复。")?;
                },
                "automations" if path == "记忆整理" => config["memory_upkeep"] = json!({"enabled":false,"every":content}),
                "automations" if path == "巡视" => {
                    let mut lines = content.splitn(3, '\n');
                    let every = lines.next().unwrap_or("");
                    let weekdays_only = lines.next() == Some("仅工作日");
                    let focus = lines.next().unwrap_or("");
                    config["look_around"] = json!({"enabled":false,"every":every,"weekdays_only":weekdays_only,"focus":focus});
                },
                "note" => note = content.into(),
                _ => return Err(Error::new("invalid_input", "分享含无法导入的条目。")),
            }
        }
    }
    ensure(tools.len() == selections.len(), "revision_conflict", "所选工具已变化，请重新查看。")?;
    let config = Config::parse(config)?;
    bots::check_execution(&config)?;
    let bot = Bot { bot_id: id("bot"), revision: 1, status: "active".into(), work_ref: Value::Null, config };
    bot.validate()?;

    let _lock = bots::dispatch_lock(&store)?;
    store.recover()?;
    if let Some(result) = bots::replay(&store, &receipt, input)? { return Ok(result); }
    let mut catalog = bots::index(&store)?;
    let ids = catalog["ids"].as_array_mut().unwrap();
    ensure(ids.len() < 10000, "hetu.budget_exceeded", "Bot 目录已达到上限。")?;
    ids.push(json!(bot.bot_id));
    catalog["revision"] = json!(catalog["revision"].as_u64().unwrap().checked_add(1)
        .ok_or_else(|| Error::new("hetu.budget_exceeded", "Bot 目录修订达到上限。"))?);
    let result = json!({"state":"succeeded","operation_key":key,"request_sha256":record_digest(input)?,
        "bot_ref":bot.reference()?,"source":source,"work_completion_authority":false});
    let mut writes = BTreeMap::from([
        ("index.json".to_owned(), serde_json::to_vec(&catalog)?),
        (format!("profiles/{}.json", bot.bot_id), serde_json::to_vec(&bot)?),
        (source_path(&bot.bot_id), serde_json::to_vec(&json!({"source":source,"note":note}))?),
        (receipt, serde_json::to_vec(&result)?),
    ]);
    bot_home::stage_shared_home(&bot, home, &mut writes)?;
    bot_skills::stage_shared_skills(&bot, skills, &mut writes)?;
    bot_tools::stage_shared_tools(&bot, tools, &mut writes)?;
    store.transaction(&writes)?;
    Ok(result)
}

pub(crate) fn source_path(bot_id: &str) -> String {
    format!("share-origins/{bot_id}.json")
}
