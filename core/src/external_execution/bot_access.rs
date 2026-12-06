//! 作者为固定 Bot 决定远程访问。账号凭据留在原河图连接，授予先由网站保存。
use super::bots;
use super::bot_slack_delivery::{connector_host_proof,host_proof};
use crate::{Error, Result, domain::{checked_id, ensure}, infrastructure::store::Store, local_settings::LocalSettings, model_service::ModelService};
use serde_json::{Value, json};

pub(super) fn remote_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| id.len() == 64 &&
        id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
}

pub(super) fn slack_workspace(value: &Value) -> bool {
    value.as_str().is_some_and(|id| (3..=32).contains(&id.len())
        && id.starts_with(['T', 'E'])
        && id.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()))
}

pub(super) fn disconnected(store: &Store, connector: &Value, key: &Value) -> Result<bool> {
    ensure(remote_id(connector) && remote_id(key), "hetu.integrity_failure", "缺少原 Slack 连接身份。")?;
    store.exists(&format!("access-disconnects/{}/{}.json", connector.as_str().unwrap(), key.as_str().unwrap()))
}

fn verify_request(value: &Value, bot: &str, id: Option<&str>) -> Result<()> {
    let person = value["requester_id"].as_str().unwrap_or_default();
    let workspace = value["workspace_id"].as_str().unwrap_or_default();
    ensure(remote_id(&value["id"]) && id.is_none_or(|id| value["id"] == id) &&
        value["bot_id"] == bot && remote_id(&value["connector_id"]) && value["source"] == "slack" &&
        (value["connection_key"].is_null() || remote_id(&value["connection_key"])) &&
        (value["disconnected_at"].is_null() || value["disconnected_at"].as_u64().is_some()) &&
        (value["revoked_at"].is_null() || value["decision"] == "granted" && value["revoked_at"].as_u64().is_some()) &&
        (3..=32).contains(&person.len()) && person.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()) &&
        (3..=32).contains(&workspace.len()) && workspace.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()),
        "hetu.integrity_failure", "访问申请回执与原 Bot 或 Slack 身份不同。")
}

fn verify_setup(value: &Value) -> bool {
    value["operation_key"].as_str().is_some_and(|id| id.len() == 32
        && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        && (value["workspace_id"].is_null() || slack_workspace(&value["workspace_id"]))
        && matches!(value["state"].as_str(), Some("rotating" | "creating" | "configuring" | "ready" | "refused" | "unknown"))
}

pub(super) fn linear_workspace(value: &Value) -> bool {
    value.as_str().is_some_and(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok())
}

fn linear_operation(value: &Value) -> bool {
    value.as_str().is_some_and(|key| key.len() == 32 &&
        key.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
}

fn linear_operation_view(value: &Value) -> Result<Value> {
    ensure(linear_operation(&value["operation_key"])
        && matches!(value["actor"].as_str(), Some("user" | "app"))
        && (value["workspace_id"].is_null() || linear_workspace(&value["workspace_id"]))
        && matches!(value["phase"].as_str(), Some("prepared" | "exchanging" | "completed" | "refused" | "unknown" | "expired")),
        "hetu.integrity_failure", "Linear 授权回执无法核对。")?;
    Ok(json!({"operation_key":value["operation_key"],"actor":value["actor"],
        "workspace_id":value["workspace_id"],"phase":value["phase"]}))
}

fn linear_handle(value: &Value) -> bool {
    value.as_str().is_some_and(|handle| {
        (2..=32).contains(&handle.len()) && handle.as_bytes()[0].is_ascii_lowercase() &&
            handle.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    })
}

fn linear_policy_view(value: &Value) -> Result<Value> {
    ensure(value["enabled"].is_boolean()
        && (value["handle"].is_null() || linear_handle(&value["handle"]))
        && (value["revision"].is_null() || remote_id(&value["revision"]))
        && (value["default_bot_id"].is_null() || value["default_bot_id"].as_str()
            .is_some_and(|id| checked_id(id, "bot").is_ok())),
        "hetu.integrity_failure", "Linear 工作区设置回执无法核对。")?;
    let members = linear_members_view(&value["members"], 100)?;
    Ok(json!({"enabled":value["enabled"],"host_bound":value["host_bound"].as_bool().unwrap_or(false),"revision":value["revision"],
        "default_bot_id":value["default_bot_id"],"members":members,"handle":value["handle"]}))
}

fn linear_members_view(value: &Value, limit: usize) -> Result<Vec<Value>> {
    let rows = value.as_array().filter(|rows| rows.len() <= limit)
        .ok_or_else(|| Error::new("hetu.integrity_failure", "Linear 成员目录无效。"))?;
    rows.iter().map(|row| {
        ensure(linear_workspace(&row["id"]) && row["guest"].is_boolean()
            && row["name"].as_str().is_some_and(|name| name.len() <= 800),
            "hetu.integrity_failure", "Linear 成员身份无法核对。")?;
        Ok(json!({"id":row["id"],"name":row["name"],"guest":row["guest"]}))
    }).collect()
}

fn linear_workspace_view(value: &Value) -> Result<Value> {
    ensure(linear_workspace(&value["workspace_id"]) && linear_workspace(&value["user_id"])
        && (value["app_user_id"].is_null() || linear_workspace(&value["app_user_id"]))
        && ["workspace_name", "workspace_key", "user_name"].iter().all(|field|
            value[*field].as_str().is_some_and(|text| text.len() <= 800)),
        "hetu.integrity_failure", "Linear 工作区回执无法核对。")?;
    let settings = linear_policy_view(value)?;
    Ok(json!({"workspace_id":value["workspace_id"],"workspace_name":value["workspace_name"],
        "workspace_key":value["workspace_key"],"user_id":value["user_id"],"user_name":value["user_name"],
        "installed":!value["app_user_id"].is_null(),"enabled":settings["enabled"],"host_bound":settings["host_bound"],
        "revision":settings["revision"],"default_bot_id":settings["default_bot_id"],"members":settings["members"],
        "handle":settings["handle"]}))
}

fn record_revocation(store: &Store, identity: &Value, bot_id: &str, id: &str, record: &Value) -> Result<()> {
    let _lock = bots::dispatch_lock(store)?;
    let folder = format!("access-revocations/{bot_id}");
    store.directory(&folder)?;
    let saved = format!("{folder}/{id}.json");
    let receipt = json!({
        "request_id":id,"bot_id":bot_id,"connection":identity,"source":"slack",
        "connector_id":record["connector_id"],"workspace_id":record["workspace_id"],
        "requester_id":record["requester_id"],"revoked_at":record["revoked_at"]
    });
    if store.exists(&saved)? {
        return ensure(store.json(&saved)? == receipt, "operation_conflict", "原授予的撤回回执已变化。");
    }
    store.install(&saved, &serde_json::to_vec(&receipt)?, true)
}

pub(super) fn request(input: &Value) -> Result<Value> {
    let fields = input.as_object().ok_or_else(|| Error::new("invalid_input", "访问申请须指定原 Bot。"))?;
    let method = input["method"].as_str().unwrap_or_default();
    let keys: &[&str] = match method {
        "inbox" => &["method"],
        "members" if fields.contains_key("after") => &["method", "bot_id", "after"],
        "slack_connect" if fields.contains_key("workspace_id") => &["method", "bot_id", "workspace_id"],
        "linear_connect" if fields.contains_key("workspace_id") => &["method", "bot_id", "operation_key", "workspace_id"],
        "linear_connect" => &["method", "bot_id", "operation_key"],
        "linear_list" => &["method", "bot_id"],
        "github_list" => &["method", "bot_id"],
        "github_repositories" => &["method", "bot_id", "user_id", "installation_id", "revision", "offset"],
        "github_policy" if fields.contains_key("handle") =>
            &["method", "bot_id", "action", "installation_id", "expected_revision", "operation_key", "handle"],
        "github_policy" => &["method", "bot_id", "action", "installation_id", "expected_revision", "operation_key"],
        "github_default" => &["method", "bot_id", "target_bot_id", "user_id", "link_revision", "expected_revision", "operation_key"],
        "github_members" => &["method", "bot_id", "installation_id", "query"],
        "github_member" => &["method", "bot_id", "installation_id", "user_id", "login", "policy_revision", "expected_revision", "operation_key"],
        "github_connect" if !fields.contains_key("user_id") => &["method", "bot_id", "operation_key"],
        "github_connect" | "github_confirm" => &["method", "bot_id", "operation_key", "user_id"],
        "github_unlink" => &["method", "bot_id", "operation_key", "user_id", "revision"],
        "linear_members" => &["method", "bot_id", "workspace_id", "query", "cursor"],
        "linear_policy" if fields.contains_key("member_id") =>
            &["method", "bot_id", "workspace_id", "operation_key", "action", "expected_revision", "member_id"],
        "linear_policy" if fields.contains_key("handle") =>
            &["method", "bot_id", "workspace_id", "operation_key", "action", "expected_revision", "handle"],
        "linear_policy" => &["method", "bot_id", "workspace_id", "operation_key", "action", "expected_revision"],
        "slack_disconnect" => &["method", "bot_id", "connector_id", "connection_key"],
        "slack_setup" if fields.contains_key("refresh_token") => &["method", "bot_id", "operation_key", "refresh_token"],
        "slack_setup" => &["method", "bot_id", "operation_key"],
        "slack_list" | "slack_connect" | "list" | "members" => &["method", "bot_id"],
        "decide" => &["method", "bot_id", "request_id", "decision"],
        "get" | "resume" | "revoke" => &["method", "bot_id", "request_id"],
        _ => return Err(Error::new("invalid_input", "未知 Bot 访问操作。")),
    };
    ensure(fields.len() == keys.len() && keys.iter().all(|key| fields.contains_key(*key)),
        "invalid_input", "只接受固定 Bot 和访问申请身份。")?;
    let directory = crate::collaboration::default_directory()?;
    let connected = ModelService::open_default()?;
    let identity = connected.bot_access_identity()?;
    let store = bots::open(&directory)?;
    if method == "inbox" {
        let data = connected.bot_access_api(&identity, "GET", "/bot-access-requests", None)?;
        let rows = data["requests"].as_array().filter(|rows| rows.len() <= 100)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "访问申请目录回执无效。"))?;
        let _lock = store.read_lock()?;
        let mut requests = Vec::new();
        for row in rows {
            let bot_id = row["bot_id"].as_str().unwrap_or_default();
            checked_id(bot_id, "bot")?;
            verify_request(row, bot_id, None)?;
            if !store.exists(&format!("profiles/{bot_id}.json"))? { continue; }
            let bot = bots::read_bot(&store, bot_id)?;
            if bot.status == "active" {
                requests.push(json!({"request":row,"bot_name":bot.config.name,"work_ref":bot.work_ref}));
            }
        }
        return Ok(json!({"connection":identity,"requests":requests}));
    }
    let bot_id = input["bot_id"].as_str().unwrap_or_default();
    checked_id(bot_id, "bot")?;
    let fixed = {
        let _lock = store.read_lock()?;
        bots::read_bot(&store, bot_id)?
    };
    let connection_path = format!("/bots/{bot_id}/connectors/slack");
    let call = |method: &str, path: &str, input: Option<&Value>| connected.bot_access_api(&identity, method, path, input);
    if method == "github_list" {
        let mut directory = super::bot_github::request(method, bot_id, input, call)?;
        super::bot_github::name_default_choices(&mut directory, &store)?;
        return Ok(directory);
    }
    if matches!(method, "github_repositories" | "github_unlink" | "github_members") {
        return super::bot_github::request(method, bot_id, input, call);
    }
    if method == "linear_list" {
        let result = call("GET", &format!("/bots/{bot_id}/connectors/linear"), None)?;
        let workspaces = result["workspaces"].as_array().filter(|rows| rows.len() <= 100)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "Linear 工作区目录无效。"))?;
        let operations = result["operations"].as_array().filter(|rows| rows.len() <= 20)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "Linear 授权目录无效。"))?;
        ensure(result["configured"].is_boolean(), "hetu.integrity_failure", "Linear 服务状态无效。")?;
        return Ok(json!({"configured":result["configured"],
            "workspaces":workspaces.iter().map(linear_workspace_view).collect::<Result<Vec<_>>>()?,
            "operations":operations.iter().map(linear_operation_view).collect::<Result<Vec<_>>>()?}));
    }
    if method == "slack_list" {
        let data = call("GET", &connection_path, None)?;
        let rows = data["connectors"].as_array().filter(|rows| rows.len() <= 100)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "Slack 目录回执无效。"))?;
        ensure(rows.iter().all(|row| remote_id(&row["id"]) && (row["connection_key"].is_null() || remote_id(&row["connection_key"]))
            && row["workspace_name"].as_str().is_some_and(|name| name.len() <= 800)),
            "hetu.integrity_failure", "Slack 目录回执缺少固定连接身份。")?;
        let mut install_options = Vec::new();
        if let Some(options) = data.get("install_options") {
            let options = options.as_array().filter(|rows| rows.len() <= 100)
                .ok_or_else(|| Error::new("hetu.integrity_failure", "Slack 安装目录回执无效。"))?;
            for row in options {
                ensure(slack_workspace(&row["workspace_id"]) && row["workspace_name"].as_str().is_some_and(|name| !name.is_empty() && name.len() <= 800)
                    && row["installed"].is_boolean(), "hetu.integrity_failure", "Slack 安装目录缺少工作区身份。")?;
                install_options.push(json!({"workspace_id":row["workspace_id"],"workspace_name":row["workspace_name"],"installed":row["installed"]}));
            }
        }
        let mut response = json!({
            "connectors":rows.iter().map(|row| {
                let mut connector = json!({"id":row["id"],"workspace_name":row["workspace_name"]});
                if let Some(key) = row.get("connection_key") { connector["connection_key"] = key.clone(); }
                connector
            }).collect::<Vec<_>>(),
            "install_options":install_options
        });
        if let Some(operations) = data.get("setup_operations") {
            let rows = operations.as_array().filter(|rows| rows.len() <= 10 && rows.iter().all(verify_setup))
                .ok_or_else(|| Error::new("hetu.integrity_failure", "Slack App 配置回执无效。"))?;
            response["setup_operations"] = json!(rows.iter().map(|row| json!({"operation_key":row["operation_key"],
                "workspace_id":row["workspace_id"],"state":row["state"]})).collect::<Vec<_>>());
        }
        return Ok(response);
    }
    if method == "list" {
        let data = call("GET", &format!("/bot-access-requests?bot_id={bot_id}"), None)?;
        let rows = data["requests"].as_array().filter(|rows| rows.len() <= 100)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "访问申请目录回执无效。"))?;
        for row in rows { verify_request(row, bot_id, None)?; }
        return Ok(data);
    }
    if method == "members" {
        let mut path = format!("/bot-access-members?bot_id={bot_id}");
        if let Some(after) = fields.get("after") {
            ensure(remote_id(after), "invalid_input", "成员目录游标无效。")?;
            path.push_str(&format!("&after={}", after.as_str().unwrap()));
        }
        let data = call("GET", &path, None)?;
        let rows = data["members"].as_array().filter(|rows| rows.len() <= 100)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "成员目录回执无效。"))?;
        for row in rows {
            verify_request(row, bot_id, None)?;
            ensure(row["decision"] == "granted" && row["revoked_at"].is_null(),
                "hetu.integrity_failure", "成员目录包含已失效的访问。")?;
        }
        let next = &data["next_after"];
        ensure(next.is_null() || remote_id(next) && rows.last().is_some_and(|row| &row["id"] == next),
            "hetu.integrity_failure", "成员目录续页回执无效。")?;
        return Ok(data);
    }
    if method == "slack_disconnect" {
        let connector = &input["connector_id"];
        let key = &input["connection_key"];
        ensure(remote_id(connector) && remote_id(key), "invalid_input", "请选择确切的 Slack 连接。")?;
        let path = format!("{connection_path}/{}/disconnect", connector.as_str().unwrap());
        let result = call("POST", &path, Some(&json!({"connection_key":key})))?;
        let record = &result["connection"];
        ensure(record["id"] == *connector && record["connection_key"] == *key &&
            slack_workspace(&record["workspace_id"]) && record["disconnected_at"].as_u64().is_some(),
            "hetu.integrity_failure", "Slack 断开回执与原连接不同。")?;
        let _lock = bots::dispatch_lock(&store)?;
        let folder = format!("access-disconnects/{}", connector.as_str().unwrap());
        store.directory(&folder)?;
        let saved = format!("{folder}/{}.json", key.as_str().unwrap());
        let receipt = json!({"connection":identity,"bot_id":bot_id,"receipt":record});
        if store.exists(&saved)? {
            ensure(store.json(&saved)? == receipt, "operation_conflict", "Slack 原断开回执已变化。")?;
        } else {
            store.install(&saved, &serde_json::to_vec(&receipt)?, true)?;
        }
        return Ok(json!({"connection":record}));
    }
    let removing_linear_access = method == "linear_policy" &&
        matches!(input["action"].as_str(), Some("disable" | "clear_default" | "unlink" | "revoke"));
    let removing_github_access = method == "github_policy" &&
        matches!(input["action"].as_str(), Some("disable" | "remove_installation"))
        || method == "github_default" && input["target_bot_id"].is_null()
        || method == "github_member" && input["login"].is_null();
    if !matches!(method, "get" | "revoke") && !removing_linear_access && !removing_github_access {
        ensure(fixed.status == "active", "forbidden", "启用原 Bot 后才能管理访问。")?;
        ensure(LocalSettings::open_default()?.with_bot_policy(|_, _, enabled| Ok(enabled))?,
            "forbidden", "请先启用 Bots。")?;
    }
    if matches!(method, "github_connect" | "github_confirm") {
        return super::bot_github::request(method, bot_id, input, call);
    }
    if method == "github_policy" {
        return super::bot_github::change_policy(bot_id, input, &store, &identity, call);
    }
    if method == "github_default" {
        return super::bot_github::change_default(bot_id, input, &store, &identity, call);
    }
    if method == "github_member" {
        return super::bot_github::change_member(bot_id, input, &store, &identity, call);
    }
    if method == "linear_members" {
        let query = input["query"].as_str()
            .filter(|query| query.encode_utf16().count() <= 120)
            .ok_or_else(|| Error::new("invalid_input", "Linear 成员搜索内容过长。"))?;
        ensure(linear_workspace(&input["workspace_id"])
            && (input["cursor"].is_null() || input["cursor"].as_str()
                .is_some_and(|cursor| !cursor.is_empty() && cursor.encode_utf16().count() <= 512)),
            "invalid_input", "需要确切的 Linear 工作区与分页位置。")?;
        let workspace = input["workspace_id"].as_str().unwrap();
        let mut params = url::form_urlencoded::Serializer::new(String::new());
        params.append_pair("q", query);
        if let Some(cursor) = input["cursor"].as_str() { params.append_pair("after", cursor); }
        let path = format!("/bots/{bot_id}/connectors/linear/{workspace}/members?{}", params.finish());
        let result = call("GET", &path, None)?;
        ensure(result["next_cursor"].is_null() || result["next_cursor"].as_str()
            .is_some_and(|cursor| !cursor.is_empty() && cursor.encode_utf16().count() <= 512),
            "hetu.integrity_failure", "Linear 成员分页位置无法核对。")?;
        return Ok(json!({"members":linear_members_view(&result["members"], 20)?,
            "next_cursor":result["next_cursor"]}));
    }
    if method == "linear_policy" {
        let member_action = matches!(input["action"].as_str(), Some("grant" | "revoke"));
        let set_handle = input["action"] == "set_handle";
        ensure(linear_workspace(&input["workspace_id"]) && linear_operation(&input["operation_key"])
            && (input["expected_revision"].is_null() || remote_id(&input["expected_revision"]))
            && matches!(input["action"].as_str(), Some("enable" | "disable" | "set_default" | "clear_default" | "set_handle" | "unlink" | "grant" | "revoke"))
            && if set_handle { linear_handle(&input["handle"]) } else { !fields.contains_key("handle") }
            && if member_action { linear_workspace(&input["member_id"]) } else { !fields.contains_key("member_id") },
            "invalid_input", "需要确切的 Linear 工作区和设置修订。")?;
        let workspace = input["workspace_id"].as_str().unwrap();
        let path = format!("/bots/{bot_id}/connectors/linear/{workspace}/policy");
        let mut payload = json!({"operation_key":input["operation_key"],"action":input["action"],
            "expected_revision":input["expected_revision"]});
        if member_action { payload["member_id"] = input["member_id"].clone(); }
        if set_handle { payload["handle"] = input["handle"].clone(); }
        if input["action"] == "enable" {
            payload["host_proof"] = connector_host_proof(&store,&identity,"linear","enable",
                &json!([bot_id,workspace,input["operation_key"],input["expected_revision"]]),true)?;
        }
        let result = call("POST", &path, Some(&payload))?;
        ensure(result["workspace_id"] == workspace && result["bot_id"] == bot_id
            && result["operation_key"] == input["operation_key"] && result["action"] == input["action"]
            && (!set_handle || result["handle"] == input["handle"])
            && result["member_id"] == input["member_id"] && remote_id(&result["revision"]),
            "hetu.integrity_failure", "Linear 设置回执与原操作不同。")?;
        return linear_policy_view(&result);
    }
    if method == "linear_connect" {
        let key = &input["operation_key"];
        ensure(linear_operation(key), "invalid_input", "需要原 Linear 授权操作键。")?;
        let mut payload = json!({"operation_key":key,"actor":"user"});
        if let Some(workspace) = fields.get("workspace_id") {
            ensure(linear_workspace(workspace), "invalid_input", "请选择原 Linear 工作区。")?;
            payload["actor"] = json!("app");
            payload["workspace_id"] = workspace.clone();
        }
        let result = call("POST", &format!("/bots/{bot_id}/connectors/linear"), Some(&payload))?;
        let mut output = linear_operation_view(&result)?;
        ensure(result["operation_key"] == *key && result["actor"] == payload["actor"] &&
            (payload["actor"] == "user" || result["workspace_id"] == payload["workspace_id"]),
            "hetu.integrity_failure", "Linear 授权回执与原操作不同。")?;
        if result["phase"] == "prepared" {
            ensure(result["authorization_url"].as_str().is_some_and(|url| url.len() <= 4096),
                "hetu.integrity_failure", "Linear 授权地址无效。")?;
            output["authorization_url"] = result["authorization_url"].clone();
        }
        return Ok(output);
    }
    if method == "slack_connect" {
        if let Some(workspace) = fields.get("workspace_id") {
            ensure(slack_workspace(workspace), "invalid_input", "请选择确切的 Slack 工作区。")?;
            let proof = host_proof(&store, &identity, "install", &json!([bot_id, workspace]), true)?;
            return call("POST", &connection_path, Some(&json!({"workspace_id":workspace,"host_proof":proof})));
        }
        return call("POST", &connection_path, None);
    }
    if method == "slack_setup" {
        let key = json!({"operation_key":input["operation_key"],"workspace_id":null,"state":"rotating"});
        ensure(verify_setup(&key), "invalid_input", "需要原 Slack App 配置标识。")?;
        let mut request = json!({"operation_key":input["operation_key"]});
        if let Some(value) = fields.get("refresh_token") {
            let token = value.as_str().unwrap_or_default();
            ensure(token.starts_with("xoxe-") && (17..=2048).contains(&token.len())
                && token.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte,b'-' | b'_')),
                "invalid_input", "请输入 Slack 的配置刷新令牌。")?;
            request["refresh_token"] = value.clone();
            request["name"] = json!(fixed.config.name.chars().take(35).collect::<String>());
        }
        let result = call("POST", &format!("{connection_path}/setup"), Some(&request))?;
        ensure(verify_setup(&result) && result["operation_key"] == input["operation_key"],
            "hetu.integrity_failure", "Slack App 配置回执与原操作不符。")?;
        return Ok(json!({"operation_key":result["operation_key"],"workspace_id":result["workspace_id"],"state":result["state"]}));
    }
    ensure(remote_id(&input["request_id"]), "invalid_input", "需要确切的访问申请标识。")?;
    let id = input["request_id"].as_str().unwrap();
    let path = format!("/bot-access-requests/{id}?bot_id={bot_id}");
    let result = if method == "revoke" {
        call("POST", &format!("/bot-access-requests/{id}/revoke?bot_id={bot_id}"), None)?
    } else if method == "decide" {
        ensure(matches!(input["decision"].as_str(), Some("granted" | "declined")),
            "invalid_input", "请选择允许或拒绝。")?;
        let decision = json!({"decision":input["decision"]});
        call("POST", &path, Some(&decision))?
    } else {
        call("GET", &path, None)?
    };
    let record = &result["request"];
    verify_request(record, bot_id, Some(id))?;
    if !record["revoked_at"].is_null() {
        record_revocation(&store, &identity, bot_id, id, record)?;
        return Ok(result);
    }
    ensure(method != "revoke", "hetu.integrity_failure", "原授予缺少撤回回执。")?;
    if method == "get" || record["decision"] != "granted" || !record["disconnected_at"].is_null() { return Ok(result); }

    // 本机事务成功后才确认云端应用。未知回执仍按同一申请读取和续接。
    LocalSettings::open_default()?.with_bot_policy(|_, _, enabled| {
        ensure(enabled, "forbidden", "请先启用 Bots。云端决定仍可沿原申请恢复。")?;
        let _lock = bots::dispatch_lock(&store)?;
        store.recover()?;
        let current = bots::read_bot(&store, bot_id)?;
        ensure(current.status == "active" && current.work_ref == fixed.work_ref,
            "forbidden", "原 Bot 已变化，云端决定仍可沿原申请恢复。")?;
        ensure(connected.bot_access_identity()? == identity, "forbidden", "原河图账号已切换。")?;
        ensure(!store.exists(&format!("access-revocations/{bot_id}/{id}.json"))?,
            "revision_conflict", "此成员的原授予已撤回。")?;
        let folder = format!("access-grants/{bot_id}");
        store.directory(&folder)?;
        let saved = format!("{folder}/{id}.json");
        let key = record.get("connection_key").unwrap_or(&record["connector_id"]);
        ensure(!disconnected(&store, &record["connector_id"], key)?,
            "revision_conflict", "原 Slack 连接已断开。")?;
        let mut grant = json!({
            "request_id":id,"bot_id":bot_id,"work_ref":fixed.work_ref,"connection":identity,
            "source":"slack","connector_id":record["connector_id"],"workspace_id":record["workspace_id"],
            "requester_id":record["requester_id"],"decided_at":record["decided_at"]
        });
        if key != &record["connector_id"] { grant["connection_key"] = key.clone(); }
        if store.exists(&saved)? {
            ensure(store.json(&saved)? == grant, "operation_conflict", "同一原申请的访问范围已变化。")?;
        } else {
            store.install(&saved, &serde_json::to_vec(&grant)?, true)?;
        }
        Ok(())
    })?;
    let applied = call("POST", &format!("/bot-access-requests/{id}/applied?bot_id={bot_id}"), None)?;
    verify_request(&applied["request"], bot_id, Some(id))?;
    if !applied["request"]["revoked_at"].is_null() {
        record_revocation(&store, &identity, bot_id, id, &applied["request"])?;
    }
    Ok(applied)
}
