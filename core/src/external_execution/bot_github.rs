use crate::{Error, Result, domain::ensure, infrastructure::store::Store};
use serde_json::{Value, json};

pub(super) fn github_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        (1..=20).contains(&id.len()) && !id.starts_with('0') && id.bytes().all(|byte| byte.is_ascii_digit())
    })
}

fn github_login(value: &Value) -> bool {
    value.as_str().is_some_and(|login| {
        (1..=39).contains(&login.len()) && login.as_bytes()[0].is_ascii_alphanumeric()
            && login.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

pub(super) fn github_repository(value: &Value) -> bool {
    value.as_str().and_then(|text| text.split_once('/')).is_some_and(|(owner, name)| {
        github_login(&json!(owner)) && (1..=100).contains(&name.len())
            && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    })
}

fn operation_key(value: &Value) -> bool {
    value.as_str().is_some_and(|key| {
        key.len() == 32 && key.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn operation_view(row: &Value) -> Result<Value> {
    ensure(operation_key(&row["operation_key"])
        && matches!(row["phase"].as_str(), Some("prepared" | "exchanging" | "ready" | "confirmed" | "refused" | "unknown" | "expired"))
        && (row["expected_user_id"].is_null() || github_id(&row["expected_user_id"]))
        && if matches!(row["phase"].as_str(), Some("ready" | "confirmed")) {
            github_id(&row["user_id"]) && github_login(&row["login"])
        } else {
            (row["user_id"].is_null() && row["login"].is_null()) ||
                (github_id(&row["user_id"]) && github_login(&row["login"]))
        }, "hetu.integrity_failure", "GitHub 授权回执无法核对。")?;
    Ok(json!({"operation_key":row["operation_key"],"phase":row["phase"],"user_id":row["user_id"],
        "login":row["login"],"expected_user_id":row["expected_user_id"]}))
}

fn rows<'a>(value: &'a Value, limit: usize) -> Result<&'a [Value]> {
    value.as_array().filter(|rows| rows.len() <= limit).map(Vec::as_slice)
        .ok_or_else(|| Error::new("hetu.integrity_failure", "GitHub 连接目录无效。"))
}

fn account_view(row: &Value) -> Result<Value> {
    ensure(github_id(&row["user_id"]) && github_login(&row["login"]) && row["checked_at"].as_u64().is_some()
        && row["revision"].as_u64().is_some_and(|revision| revision > 0),
        "hetu.integrity_failure", "GitHub 账号身份无法核对。")?;
    let installations = rows(&row["installations"], 100)?.iter().map(|installation| {
        ensure(github_id(&installation["id"]) && github_login(&installation["account"])
            && matches!(installation["selection"].as_str(), Some("all" | "selected"))
            && (installation["repository_count"].is_null()
                || installation["selection"] == "selected" && installation["repository_count"].as_u64().is_some()),
            "hetu.integrity_failure", "GitHub 安装范围无法核对。")?;
        Ok(json!({"id":installation["id"],"account":installation["account"],"selection":installation["selection"],
            "repository_count":installation["repository_count"]}))
    }).collect::<Result<Vec<_>>>()?;
    let mut result = json!({"user_id":row["user_id"],"login":row["login"],"checked_at":row["checked_at"],"revision":row["revision"],
        "installations":installations});
    if let Some(choices) = row.get("default_choices") {
        let choices = rows(choices, 4096)?;
        ensure(choices.iter().all(valid_bot_id) && (row["default_bot_id"].is_null() || valid_bot_id(&row["default_bot_id"]))
            && (row["default_revision"].is_null() || super::bot_access::remote_id(&row["default_revision"])),
            "hetu.integrity_failure", "GitHub 默认 Bot 目录无法核对。")?;
        result["default_choices"] = json!(choices);
        result["default_bot_id"] = row["default_bot_id"].clone();
        result["default_revision"] = row["default_revision"].clone();
    }
    Ok(result)
}

fn valid_bot_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| crate::domain::checked_id(id, "bot").is_ok())
}

pub(super) fn name_default_choices(directory: &mut Value, store: &Store) -> Result<()> {
    let Some(accounts) = directory["accounts"].as_array_mut() else { return Ok(()) };
    let _lock = store.read_lock()?;
    let mut names = std::collections::HashMap::new();
    for account in accounts {
        let Some(choices) = account["default_choices"].as_array_mut() else { continue };
        let mut local = Vec::new();
        for id in choices.iter().filter_map(Value::as_str) {
            let name = match names.entry(id.to_owned()) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => entry.insert(
                    if store.exists(&format!("profiles/{id}.json"))? {
                        let bot = super::bots::read_bot(store, id)?;
                        (bot.status == "active").then_some(bot.config.name)
                    } else { None }
                ),
            };
            if let Some(name) = name {
                local.push(json!({"id":id,"name":name}));
            }
        }
        *choices = local;
    }
    Ok(())
}

pub(super) fn change_default(
    bot_id: &str, input: &Value, store: &Store, identity: &Value,
    call: impl Fn(&str, &str, Option<&Value>) -> Result<Value>,
) -> Result<Value> {
    let target = &input["target_bot_id"];
    let key = &input["operation_key"];
    let user = &input["user_id"];
    let link = &input["link_revision"];
    let expected = &input["expected_revision"];
    ensure(operation_key(key) && github_id(user) && link.as_u64().is_some_and(|value| value > 0 && value <= 9_007_199_254_740_991)
        && (expected.is_null() || super::bot_access::remote_id(expected)) && (target.is_null() || target == bot_id),
        "invalid_input", "需要确切的 GitHub 账号、默认 Bot 和原修订。")?;
    let proof = super::bot_slack_delivery::connector_host_proof(store, identity, "github", "default",
        &json!([bot_id, key, user, link, expected, target]), target.is_null())?;
    let result = call("POST", &format!("/bots/{bot_id}/connectors/github/default"), Some(&json!({
        "operation_key":key,"user_id":user,"link_revision":link,"expected_revision":expected,
        "bot_id":target,"host_proof":proof
    })))?;
    ensure(result["operation_key"] == *key && result["user_id"] == *user && result["bot_id"] == *target
        && super::bot_access::remote_id(&result["revision"]), "hetu.integrity_failure", "GitHub 默认设置回执与原操作不同。")?;
    Ok(json!({"user_id":user,"bot_id":target,"operation_key":key,"revision":result["revision"]}))
}
fn repository_page(
    path: &str, input: &Value, call: impl Fn(&str, &str, Option<&Value>) -> Result<Value>,
) -> Result<Value> {
    let user = &input["user_id"];
    let installation = &input["installation_id"];
    let revision = input["revision"].as_u64().filter(|value| *value > 0 && *value <= 9_007_199_254_740_991);
    let offset = input["offset"].as_u64().filter(|value| *value <= 5000 && *value % 50 == 0);
    ensure(github_id(user) && github_id(installation) && revision.is_some() && offset.is_some(),
        "invalid_input", "需要确切的 GitHub 账号、安装及仓库分页。")?;
    let endpoint = format!("{path}/installations/{}/repositories?user_id={}&revision={}&offset={}",
        installation.as_str().unwrap(), user.as_str().unwrap(), revision.unwrap(), offset.unwrap());
    let result = call("GET", &endpoint, None)?;
    let names = rows(&result["repositories"], 50)?;
    ensure(result["user_id"] == *user && result["installation_id"] == *installation &&
        result["revision"] == input["revision"] && result["offset"] == input["offset"] &&
        (result["next_offset"].is_null() || names.len() == 50 && result["next_offset"].as_u64() == offset.map(|value| value + 50))
        && names.iter().all(github_repository),
        "hetu.integrity_failure", "GitHub 仓库目录与原安装或分页不同。")?;
    Ok(json!({"repositories":names,"next_offset":result["next_offset"]}))
}

fn policy_view(value: &Value) -> Result<Value> {
    let excluded = rows(&value["excluded_installations"], 1000)?;
    ensure(value["enabled"].is_boolean() && (value["revision"].is_null() || super::bot_access::remote_id(&value["revision"])) &&
        excluded.iter().all(github_id), "hetu.integrity_failure", "GitHub Bot 设置无法核对。")?;
    let mut view = json!({"revision":value["revision"],"enabled":value["enabled"],"excluded_installations":excluded});
    if let Some(handle) = value.get("handle") {
        ensure(handle.is_null() || github_handle(handle), "hetu.integrity_failure", "GitHub 提及名称无法核对。")?;
        view["handle"] = handle.clone();
    }
    if let Some(handle) = value.get("public_handle") {
        ensure(github_handle(handle), "hetu.integrity_failure", "GitHub 候选标识无法核对。")?;
        view["public_handle"] = handle.clone();
    }
    Ok(view)
}

fn github_handle(value: &Value) -> bool {
    value.as_str().is_some_and(|handle| {
        (2..=32).contains(&handle.len()) && handle.as_bytes()[0].is_ascii_lowercase()
            && handle.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    })
}

fn member_view(row: &Value, revision: bool) -> Result<Value> {
    ensure(github_id(&row["user_id"]) && github_login(&row["login"])
        && (!revision || super::bot_access::remote_id(&row["revision"])),
        "hetu.integrity_failure", "GitHub 成员身份无法核对。")?;
    if revision {
        Ok(json!({"user_id":row["user_id"],"login":row["login"],"revision":row["revision"]}))
    } else {
        ensure(row["revision"].is_null() || super::bot_access::remote_id(&row["revision"]),
            "hetu.integrity_failure", "GitHub 成员核对修订无效。")?;
        Ok(json!({"user_id":row["user_id"],"login":row["login"],"revision":row["revision"]}))
    }
}

fn members_page(path: &str, input: &Value, call: impl Fn(&str, &str, Option<&Value>) -> Result<Value>) -> Result<Value> {
    let installation = &input["installation_id"];
    let query = &input["query"];
    ensure(github_id(installation) && (query.is_null() || github_login(query)), "invalid_input", "需要确切的 GitHub 安装和用户名。")?;
    let mut url = format!("{path}/installations/{}/members", installation.as_str().unwrap());
    if let Some(login) = query.as_str() {
        url.push_str(&format!("?q={login}"));
    }
    let result = call("GET", &url, None)?;
    ensure(result["installation_id"] == *installation && super::bot_access::remote_id(&result["policy_revision"]),
        "hetu.integrity_failure", "GitHub 成员目录与原安装不同。")?;
    Ok(json!({"policy_revision":result["policy_revision"],
        "members":rows(&result["members"], 100)?.iter().map(|row| member_view(row, true)).collect::<Result<Vec<_>>>()?,
        "match":if result["match"].is_null() { Value::Null } else { member_view(&result["match"], false)? }}))
}

pub(super) fn change_member(
    bot_id: &str, input: &Value, store: &Store, identity: &Value,
    call: impl Fn(&str, &str, Option<&Value>) -> Result<Value>,
) -> Result<Value> {
    let installation = &input["installation_id"];
    let user = &input["user_id"];
    let login = &input["login"];
    let key = &input["operation_key"];
    let policy = &input["policy_revision"];
    let expected = &input["expected_revision"];
    ensure(github_id(installation) && github_id(user) && operation_key(key)
        && super::bot_access::remote_id(policy) && (expected.is_null() || super::bot_access::remote_id(expected))
        && (github_login(login) || login.is_null() && !expected.is_null()),
        "invalid_input", "需要确切的安装、成员和原授权修订。")?;
    let proof = super::bot_slack_delivery::connector_host_proof(store, identity, "github", "member",
        &json!([bot_id, installation, key, user, policy, expected, login]), false)?;
    let url = format!("/bots/{bot_id}/connectors/github/installations/{}/members", installation.as_str().unwrap());
    let result = call("POST", &url, Some(&json!({"operation_key":key,"user_id":user,"login":login,
        "policy_revision":policy,"expected_revision":expected,"host_proof":proof})))?;
    ensure(result["operation_key"] == *key && result["user_id"] == *user && super::bot_access::remote_id(&result["revision"])
        && if let Some(login) = login.as_str() {
            result["login"].as_str().is_some_and(|actual| actual.eq_ignore_ascii_case(login))
        } else { result["login"].is_null() },
        "hetu.integrity_failure", "GitHub 成员授权回执与原操作不同。")?;
    Ok(json!({"user_id":user,"login":result["login"],"revision":result["revision"],"operation_key":key}))
}

pub(super) fn change_policy(
    bot_id: &str, input: &Value, store: &Store, identity: &Value,
    call: impl Fn(&str, &str, Option<&Value>) -> Result<Value>,
) -> Result<Value> {
    let revision = &input["expected_revision"];
    let installation = &input["installation_id"];
    let operation = &input["operation_key"];
    let action = input["action"].as_str().unwrap_or_default();
    let handle = input.get("handle");
    let installation_valid = match action {
        "enable" | "disable" => installation.is_null() && handle.is_none(),
        "remove_installation" | "restore_installation" => github_id(installation) && handle.is_none(),
        "set_handle" => installation.is_null() && handle.is_some_and(github_handle),
        _ => false,
    };
    ensure(installation_valid && operation_key(operation) && (revision.is_null() || super::bot_access::remote_id(revision)),
        "invalid_input", "需要确切的 GitHub Bot 设置、修订与操作键。")?;
    let mut target = vec![json!(bot_id),json!(action),operation.clone(),revision.clone(),installation.clone()];
    let mut payload = json!({"operation_key":operation,"expected_revision":revision,"action":action,"installation_id":installation});
    if let Some(handle) = handle {
        target.push(handle.clone());
        payload["handle"] = handle.clone();
    }
    payload["host_proof"] = super::bot_slack_delivery::connector_host_proof(store, identity, "github", "policy",
        &json!(target), action == "enable")?;
    let result = call("POST", &format!("/bots/{bot_id}/connectors/github/policy"), Some(&payload))?;
    ensure(result["operation_key"] == *operation && handle.is_none_or(|handle| result["handle"] == *handle),
        "hetu.integrity_failure", "GitHub Bot 设置回执与原操作不同。")?;
    let mut projected = policy_view(&result)?;
    projected["operation_key"] = operation.clone();
    Ok(projected)
}

pub(super) fn request(
    method: &str, bot_id: &str, input: &Value,
    call: impl Fn(&str, &str, Option<&Value>) -> Result<Value>,
) -> Result<Value> {
    let path = format!("/bots/{bot_id}/connectors/github");
    if method == "github_repositories" {
        return repository_page(&path, input, call);
    }
    if method == "github_members" {
        return members_page(&path, input, call);
    }
    if method == "github_list" {
        let result = call("GET", &path, None)?;
        let configured = result["configured"].as_bool()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "GitHub 服务状态无法核对。"))?;
        ensure(!configured || result["install_url"].as_str().is_some_and(|url| url.len() <= 2048),
            "hetu.integrity_failure", "GitHub App 安装地址无效。")?;
        let mut output = json!({"configured":configured,"install_url":result["install_url"],
            "accounts":rows(&result["accounts"], 100)?.iter().map(account_view).collect::<Result<Vec<_>>>()?,
            "operations":rows(&result["operations"], 20)?.iter().map(operation_view).collect::<Result<Vec<_>>>()?});
        if !result["policy"].is_null() {
            output["policy"] = policy_view(&result["policy"])?;
        }
        if let Some(mention) = result.get("mention") {
            ensure(mention.as_str().and_then(|name| name.strip_prefix('@')).is_some_and(|slug| {
                (1..=100).contains(&slug.len()) && slug.as_bytes()[0].is_ascii_alphanumeric()
                    && slug.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            }), "hetu.integrity_failure", "GitHub App 提及名称无法核对。")?;
            output["mention"] = mention.clone();
        }
        return Ok(output);
    }
    let key = &input["operation_key"];
    let user = &input["user_id"];
    if method == "github_unlink" {
        let revision = &input["revision"];
        ensure(operation_key(key) && github_id(user) && revision.as_u64().is_some_and(|value| value > 0),
            "invalid_input", "需要确切的 GitHub 账号、关联修订及原操作键。")?;
        let result = call("POST", &format!("{path}/unlink"), Some(&json!({
            "operation_key":key,"user_id":user,"revision":revision
        })))?;
        ensure(result["operation_key"] == *key && result["user_id"] == *user && result["revision"] == *revision
            && result["removed_at"].as_u64().is_some(), "hetu.integrity_failure", "GitHub 解除回执与原操作不同。")?;
        return Ok(json!({"operation_key":key,"user_id":user,"revision":revision,"removed_at":result["removed_at"]}));
    }
    let confirm = method == "github_confirm";
    ensure(operation_key(key) && (github_id(user) || !confirm && input.get("user_id").is_none()),
        "invalid_input", "需要确切的 GitHub 操作键及账号标识。")?;
    let mut payload = json!({"operation_key":key});
    if !user.is_null() {
        payload["user_id"] = user.clone();
    }
    let endpoint = if confirm { format!("{path}/confirm") } else { path };
    let result = call("POST", &endpoint, Some(&payload))?;
    let mut output = operation_view(&result)?;
    ensure(result["operation_key"] == *key && if confirm {
        result["phase"] == "confirmed" && result["user_id"] == *user
    } else { result["expected_user_id"] == *user },
        "hetu.integrity_failure", "GitHub 授权回执与原操作不同。")?;
    if result["phase"] == "prepared" {
        ensure(result["authorization_url"].as_str().is_some_and(|url| url.len() <= 4096),
            "hetu.integrity_failure", "GitHub 授权地址无效。")?;
        output["authorization_url"] = result["authorization_url"].clone();
    }
    Ok(output)
}
