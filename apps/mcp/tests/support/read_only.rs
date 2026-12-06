use super::*;

fn data(value: Value) -> Value {
    assert_eq!(value["status"], "succeeded", "{value}");
    value["data"].clone()
}
fn work(kernel: &Kernel) -> Value {
    data(call(kernel, "works.list", json!({})))["works"][0]["work_ref"].clone()
}
fn grant(kernel: &Kernel, work: &Value, directory: &Path) -> Value {
    data(call(
        kernel,
        "collaboration.authorize_workspace",
        json!({"work_ref":work,"client_adapter":"codex",
        "collaboration_path":directory,"operation_key":format!("grant-{}",work["object_id"])}),
    ))["management_ref"]
        .clone()
}
async fn create_bot(client: &mut Client, work: Option<&Value>, key: &str) -> Value {
    let mut input = json!({"method":"create","config":{"name":key,"purpose":"只读验收",
        "execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}},"operation_key":key});
    if let Some(work) = work {
        input["work_ref"] = work.clone();
    }
    data(client.tool("hetu_bots", input).await)["bot_ref"].clone()
}
fn reader(directory: &Path, bot: &Value, work: Option<&Value>, all: bool) -> Client {
    let mut command = Command::new(binary());
    command.env("HETU_LOCAL_SETTINGS_DIR", directory.join("local-settings"));
    command
        .args(["--client", "codex", "--collaboration-dir"])
        .arg(directory)
        .arg("--read-only-bot")
        .arg(bot["bot_id"].as_str().unwrap());
    if let Some(work) = work {
        command.arg("--work-ref").arg(work.to_string());
    }
    if all {
        command.arg("--all-tools");
    }
    Client::spawn(command)
}
async fn refused(client: &mut Client, name: &str, input: Value) {
    let result = client
        .rpc("tools/call", json!({"name":name,"arguments":input}))
        .await;
    assert!(result.get("error").is_some(), "{result}");
}
fn snapshot(root: &Path) -> BTreeMap<std::path::PathBuf, Vec<u8>> {
    fn visit(root: &Path, directory: &Path, values: &mut BTreeMap<std::path::PathBuf, Vec<u8>>) {
        for entry in std::fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                visit(root, &path, values);
            } else {
                values.insert(
                    path.strip_prefix(root).unwrap().to_owned(),
                    std::fs::read(path).unwrap(),
                );
            }
        }
    }
    let mut values = BTreeMap::new();
    visit(root, root, &mut values);
    values
}

#[tokio::test]
async fn read_only_bot_reads_real_work_and_fixed_sources_without_author_app() {
    let (root, kernel) = setup();
    let directory = root.path().join("hub");
    let work = work(&kernel);
    let management = grant(&kernel, &work, &directory);
    let doc = document(&kernel, "source");
    let mut ordinary = Client::start_stable(&directory);
    let bot = create_bot(&mut ordinary, Some(&work), "reader").await;
    let mut client = reader(&directory, &bot, Some(&work), true);
    client.apps = true;
    let info = client.rpc("server/discover", json!({})).await;
    assert!(
        info["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("只读")
    );
    let discovery = data(
        client
            .tool(
                "hetu_inspect_collaboration",
                json!({"action":"hetu.documents.get","include_schema":true,"limit":1}),
            )
            .await,
    );
    let schema = &discovery["actions"][0]["input_schema"];
    jsonschema::validator_for(schema).unwrap();
    assert!(
        !schema.to_string().contains("\"management_ref\""),
        "{schema}"
    );
    let write_discovery = data(
        client
            .tool(
                "hetu_inspect_collaboration",
                json!({"action":"hetu.documents.save","include_schema":true,"limit":1}),
            )
            .await,
    );
    assert_eq!(write_discovery["actions"], json!([]));
    let bot_discovery=data(client.tool("hetu_inspect_collaboration",json!({"action":"hetu.bots.request","include_schema":true,"limit":1})).await);
    assert_eq!(bot_discovery["actions"][0]["effect"],"read");
    assert_eq!(bot_discovery["actions"][0]["prerequisites"]["effect"],"read");
    let capabilities=data(client.tool("hetu_call_action",json!({"action":"hetu.bots.request","input":{"method":"capabilities"}})).await);
    assert_eq!(capabilities["session_dispatch"],false);
    for branch in capabilities["input_schema"]["oneOf"].as_array().unwrap(){
        assert!(!matches!(branch["properties"]["method"]["const"].as_str(),Some("create"|"update"|"session_send"|"look_prepare"|"look_decide"|"items_add"|"items_set"|"items_comment"|"items_snooze"|"items_seen")));
    }
    let home=data(client.tool("hetu_call_action",json!({"action":"hetu.bots.request","input":{"method":"home_list","bot_id":bot["bot_id"]}})).await);
    assert_eq!(home["read_only"],true);
    let items=data(client.tool("hetu_call_action",json!({"action":"hetu.bots.request","input":{"method":"items_list","bot_id":bot["bot_id"]}})).await);
    assert_eq!(items["total"],0);assert_eq!(items["items"],json!([]));assert!(!directory.join("sessions").exists());
    let tools = client.rpc("tools/list", json!({})).await;
    for tool in tools["result"]["tools"].as_array().unwrap() {
        assert_eq!(tool["annotations"]["readOnlyHint"], true, "{tool}");
        assert!(tool.get("_meta").is_none(), "{tool}");
        assert!(
            ![
                "hetu_open_app",
                "hetu_app_request",
                "hetu_create_empty_document"
            ]
            .contains(&tool["name"].as_str().unwrap())
        );
        assert!(
            !tool["inputSchema"]
                .to_string()
                .contains("\"management_ref\""),
            "{tool}"
        );
    }
    let listed = data(
        client
            .tool(
                "hetu_call_action",
                json!({"action":"hetu.documents.list","input":{}}),
            )
            .await,
    );
    assert_eq!(
        listed["documents"][0]["document_id"],
        doc["document"]["document_id"]
    );
    let input = json!({"document_id":doc["document"]["document_id"],"revision_id":doc["revision"]["revision_id"]});
    let read = data(
        client
            .tool(
                "hetu_call_action",
                json!({"action":"hetu.documents.get","input":input}),
            )
            .await,
    );
    let original = data(call(
        &kernel,
        "documents.get",
        json!({"document_id":doc["document"]["document_id"]}),
    ));
    assert_eq!(read["content"], original["content"]);
    assert!(
        !read
            .to_string()
            .contains(management["grant_id"].as_str().unwrap())
    );
    let found = client
        .rpc(
            "tools/call",
            json!({"name":"hetu_search_mentions","arguments":{"query":"灯塔"}}),
        )
        .await;
    let fixed_uri = found["result"]["structuredContent"]["items"][0]["uri"]
        .as_str()
        .unwrap()
        .to_owned();
    let fixed = client.resource(&fixed_uri).await;
    data(call(
        &kernel,
        "documents.save",
        json!({"document_id":doc["document"]["document_id"],"base_revision_id":doc["revision"]["revision_id"],
        "source_format":"markdown","content":"作者新版不覆盖固定来源","operation_key":"next"}),
    ));
    assert_eq!(client.resource(&fixed_uri).await, fixed);
    assert_eq!(
        client.rpc("resources/list", json!({})).await["result"]["resources"],
        json!([])
    );
    for uri in [workbench_uri(), "ui://hetu/task-view".into()] {
        assert!(
            client
                .rpc("resources/read", json!({"uri":uri}))
                .await
                .get("error")
                .is_some()
        );
    }
    assert!(!directory.join("workbench").exists());
    client.close().await;
    let mut resumed = reader(&directory, &bot, None, false);
    assert_eq!(resumed.resource(&fixed_uri).await, fixed);
    resumed.close().await;
    ordinary.close().await;
}

#[tokio::test]
async fn read_only_bot_startup_refuses_unknown_bot_other_work_and_duplicate_flags() {
    let (root, kernel) = setup();
    let directory = root.path().join("hub");
    let work = work(&kernel);
    grant(&kernel, &work, &directory);
    let mut ordinary = Client::start_stable(&directory);
    let bot = create_bot(&mut ordinary, Some(&work), "startup").await;
    let mut wrong = work.clone();
    wrong["object_id"] = json!("book_00000000-0000-4000-8000-000000000000");
    let id = bot["bot_id"].as_str().unwrap();
    for flags in [
        vec![
            "--read-only-bot".to_owned(),
            "bot_00000000-0000-4000-8000-000000000000".into(),
        ],
        vec![
            "--read-only-bot".into(),
            id.into(),
            "--work-ref".into(),
            wrong.to_string(),
        ],
        vec![
            "--read-only-bot".into(),
            id.into(),
            "--read-only-bot".into(),
            id.into(),
        ],
        vec!["--read-only-bot".into()],
    ] {
        let output = Command::new(binary())
            .env("HETU_LOCAL_SETTINGS_DIR", directory.join("local-settings"))
            .args(["--client", "codex", "--collaboration-dir"])
            .arg(&directory)
            .args(flags)
            .output()
            .await
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
    }
    ordinary.close().await;
}

#[tokio::test]
async fn read_only_bot_rejects_direct_wrapped_and_author_writes_before_any_ledger_change() {
    let (root, kernel) = setup();
    let directory = root.path().join("hub");
    let work = work(&kernel);
    let management = grant(&kernel, &work, &directory);
    let doc = document(&kernel, "sentinel");
    let mut ordinary = Client::start_stable(&directory);
    let bot = create_bot(&mut ordinary, Some(&work), "reader").await;
    let mut client = reader(&directory, &bot, Some(&work), true);
    client.apps = true;
    client.rpc("server/discover", json!({})).await;
    data(client.tool("hetu_call_action",json!({"action":"hetu.documents.get","input":{"document_id":doc["document"]["document_id"]}})).await);
    let before = snapshot(root.path());
    let write = json!({"document_id":doc["document"]["document_id"],"base_revision_id":doc["revision"]["revision_id"],"source_format":"markdown","content":"禁止写入","operation_key":"write-sentinel"});
    for (action, input) in [
        ("hetu.documents.save", write.clone()),
        (
            "hetu.execution.invoke",
            json!({"workspace_path":root.path().join("河图 离线测试 🌿"),"command":{"action":"hetu.documents.save","contract_revision":"1","input":write}}),
        ),
        (
            "hetu.agent_operations.execute",
            json!({"operation_key":"execute-sentinel"}),
        ),
        (
            "hetu.model_tasks.submit",
            json!({"operation_key":"fee-sentinel"}),
        ),
        (
            "hetu.bots.request",
            json!({"method":"operation","operation_key":"unknown-original"}),
        ),
        ("hetu.bots.request",json!({"method":"items_add","bot_id":bot["bot_id"],"session_id":"terminal-00000000-0000-4000-8000-000000000001","generation":1,"title":"禁止新建","operation_key":"items-write"})),
        ("hetu.bots.request",json!({"method":"items_seen","bot_id":bot["bot_id"],"through_event_id":0,"expected_catalog_revision":1,"operation_key":"items-seen"})),
        (
            "hetu.bots.request",
            json!({"method":"pause","expected_ref":bot,"operation_key":"pause-sentinel"}),
        ),
        ("hetu.computer.request", json!({"method":"observe"})),
        (
            "hetu.plugins.invoke",
            json!({"plugin_id":"invented","action":"write","readOnlyHint":true}),
        ),
        (
            "hetu.collaboration.invoke",
            json!({"action":"hetu.documents.save","input":write}),
        ),
        (
            "hetu.documents.get",
            json!({"management_ref":management,"document_id":doc["document"]["document_id"]}),
        ),
    ] {
        refused(
            &mut client,
            "hetu_call_action",
            json!({"action":action,"input":input}),
        )
        .await;
    }
    for (name, input) in [
        (
            "hetu_create_empty_document",
            json!({"kind":"novel_chapter","title":"禁止新建","source_format":"markdown","content":"禁止写入","operation_key":"create-sentinel"}),
        ),
        ("hetu_open_app", json!({})),
        ("hetu_app_request", json!({"method":"open"})),
        ("hetu_open_task_view", json!({})),
        ("hetu_request_model_confirmation", json!({})),
        ("hetu_execute_workspace", json!({})),
        (
            "hetu_bots",
            json!({"method":"home_write","expected_ref":bot,"operation_key":"home-sentinel","content":"禁止"}),
        ),
    ] {
        refused(&mut client, name, input).await;
    }
    assert_eq!(
        snapshot(root.path()),
        before,
        "拒绝请求不得写业务记录、原文或执行账本"
    );
    client.close().await;
    // 普通MCP仍沿原管理授权执行，不被后台连接收窄。
    let created=data(ordinary.tool("hetu_call_action",json!({"action":"hetu.resources.create","input":{"management_ref":management,
        "work_ref":work,"title":"正常写入","category":"research","body":"普通连接保持","tags":[],"project_id":null,
        "entity_refs":[],"source_notes":"隔离验收","operation_key":"ordinary-write"}})).await);
    assert_eq!(created["resource"]["body"], "普通连接保持");
    ordinary.close().await;
}

#[tokio::test]
async fn read_only_bot_cannot_read_another_authorized_work_bot_or_private_reference() {
    let (root, kernel) = setup();
    let directory = root.path().join("hub");
    let bound = work(&kernel);
    grant(&kernel, &bound, &directory);
    let other_kernel=Kernel::open(json!({"mode":"author","workspace_path":root.path().join("other"),"create":{"title":"其他作品","locale":"zh-CN","operation_key":"create"}})).unwrap();
    let other_work = work(&other_kernel);
    let other_grant = grant(&other_kernel, &other_work, &directory);
    let other_doc = document(&other_kernel, "other-document");
    let mut ordinary = Client::start_stable(&directory);
    let bot = create_bot(&mut ordinary, Some(&bound), "reader").await;
    let other_bot = create_bot(&mut ordinary, Some(&other_work), "other-bot").await;
    let mut client = reader(&directory, &bot, None, true);
    for input in [
        json!({"work_ref":other_work}),
        json!({"management_ref":other_grant}),
        json!({"related_management_ref":other_grant}),
        json!({"workspace_path":root.path().join("other")}),
        json!({"nested":{"work_ref":other_work}}),
    ] {
        refused(
            &mut client,
            "hetu_call_action",
            json!({"action":"hetu.documents.list","input":input}),
        )
        .await;
    }
    refused(
        &mut client,
        "hetu_bots",
        json!({"method":"get","bot_id":other_bot["bot_id"]}),
    )
    .await;
    refused(&mut client, "hetu_bots", json!({"method":"list"})).await;
    // 同一客户端对另一本书拥有权限，也不能通过省略WorkRef猜测ID越过原作品。
    let guessed=client.tool("hetu_call_action",json!({"action":"hetu.documents.get","input":{"document_id":other_doc["document"]["document_id"]}})).await;
    assert_ne!(guessed["status"], "succeeded");
    let mut other_reader = reader(&directory, &other_bot, None, true);
    let found = other_reader
        .rpc(
            "tools/call",
            json!({"name":"hetu_search_mentions","arguments":{"query":"灯塔"}}),
        )
        .await;
    let uri = found["result"]["structuredContent"]["items"][0]["uri"].clone();
    assert!(
        client
            .rpc("resources/read", json!({"uri":uri}))
            .await
            .get("error")
            .is_some()
    );
    other_reader.close().await;
    client.close().await;
    ordinary.close().await;
}

#[tokio::test]
async fn read_only_bot_without_work_only_reads_own_home_and_metadata() {
    let (root, kernel) = setup();
    let directory = root.path().join("hub");
    let work = work(&kernel);
    grant(&kernel, &work, &directory);
    let mut ordinary = Client::start_stable(&directory);
    let bot = create_bot(&mut ordinary, None, "library-reader").await;
    let mut client = reader(&directory, &bot, None, true);
    let info = client.rpc("server/discover", json!({})).await;
    assert!(
        info["result"]["capabilities"]["extensions"]
            .get("openai/mentions")
            .is_none()
    );
    assert_eq!(
        data(
            client
                .tool("hetu_bots", json!({"method":"get","bot_id":bot["bot_id"]}))
                .await
        )["bot_ref"],
        bot
    );
    data(
        client
            .tool(
                "hetu_bots",
                json!({"method":"home_list","bot_id":bot["bot_id"]}),
            )
            .await,
    );
    data(client.tool("hetu_get_capability_map", json!({})).await);
    refused(
        &mut client,
        "hetu_call_action",
        json!({"action":"hetu.documents.list","input":{"work_ref":work}}),
    )
    .await;
    refused(&mut client, "hetu_search_mentions", json!({"query":""})).await;
    refused(
        &mut client,
        "hetu_call_action",
        json!({"action":"hetu.collaboration.library","input":{}}),
    )
    .await;
    client.close().await;
    ordinary.close().await;
}

#[tokio::test]
async fn read_only_bot_rechecks_lifecycle_configuration_and_revocation_on_each_request() {
    let (root, kernel) = setup();
    let directory = root.path().join("hub");
    let work = work(&kernel);
    let management = grant(&kernel, &work, &directory);
    let mut ordinary = Client::start_stable(&directory);
    for transition in ["update", "pause", "archive", "revoke"] {
        let bot = create_bot(&mut ordinary, Some(&work), transition).await;
        let mut client = reader(&directory, &bot, Some(&work), false);
        data(
            client
                .tool(
                    "hetu_call_action",
                    json!({"action":"hetu.documents.list","input":{}}),
                )
                .await,
        );
        if transition == "revoke" {
            let grant_file = directory
                .join("management/codex")
                .join(format!("{}.json", management["grant_id"].as_str().unwrap()));
            let mut record: Value =
                serde_json::from_slice(&std::fs::read(&grant_file).unwrap()).unwrap();
            record["revoked"] = json!(true);
            std::fs::write(grant_file, serde_json::to_vec(&record).unwrap()).unwrap();
        } else {
            let mut input = json!({"method":transition,"expected_ref":bot,"operation_key":format!("transition-{transition}")});
            if transition == "update" {
                input["patch"] = json!({"purpose":"变更后的角色"});
            }
            data(ordinary.tool("hetu_bots", input).await);
        }
        refused(
            &mut client,
            "hetu_call_action",
            json!({"action":"hetu.documents.list","input":{}}),
        )
        .await;
        assert!(
            client
                .rpc("tools/list", json!({}))
                .await
                .get("error")
                .is_some()
        );
        assert!(
            client
                .rpc("resources/list", json!({}))
                .await
                .get("error")
                .is_some()
        );
        client.close().await;
    }
    ordinary.close().await;
}
