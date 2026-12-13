use hetu_core::Kernel;
use rmcp::model::ServerJsonRpcMessage;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, BTreeSet}, path::Path, process::Stdio, sync::OnceLock, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

#[path = "support/mentions.rs"]
mod mention_tests;

#[path = "support/read_only.rs"]
mod read_only_tests;

#[path = "support/work_change_group.rs"]
mod work_change_group_tests;

#[test]
fn tool_catalog_has_unique_names_across_connection_profiles() {
    let catalog: Value =
        serde_json::from_str(include_str!("../../../contracts/tools/catalog.json")).unwrap();
    let mut names = std::collections::BTreeSet::new();
    for tool in catalog["tools"].as_array().unwrap() {
        assert!(
            names.insert(tool["name"].as_str().unwrap()),
            "duplicate MCP tool: {}",
            tool["name"]
        );
    }
    let preview = catalog["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "hetu_preview_creative_task")
        .unwrap();
    for profile in ["workspace", "stable"] {
        assert!(
            preview["profiles"]
                .as_array()
                .unwrap()
                .contains(&json!(profile))
        );
    }
}

#[test]
fn result_envelope_accepts_registered_action_names_and_rejects_invalid_names() {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../contracts/schemas/result.schema.json"
    ))
    .unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();
    let catalog: Value =
        serde_json::from_str(include_str!("../../../contracts/actions.json")).unwrap();
    let mut result = json!({"spec_version":"0.2.1","kind":"result","contract_revision":"1",
        "status":"succeeded","context":{"scope_id":"collaboration"},"data":{}});
    for action in catalog["actions"].as_array().unwrap() {
        assert_eq!(action["result_provenance"]["instruction_authority"],"none");
        assert_eq!(action["result_provenance"]["authorization_effect"],"none");
        assert!(action["result_provenance"]["data_roles"].as_array().is_some_and(|roles|!roles.is_empty()));
        result["action"] = action["name"].clone();
        validator
            .validate(&result)
            .unwrap_or_else(|error| panic!("{}: {error}", action["name"]));
    }
    for name in [
        "hetu.read",
        "hetu.video..create",
        "other.video.create",
        "hetu.video.Create",
        "hetu.video.projects.create-extra",
    ] {
        result["action"] = json!(name);
        assert!(
            validator.validate(&result).is_err(),
            "invalid action name: {name}"
        );
    }
}

struct Client {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u64,
    deferred: BTreeMap<u64, Value>,
    apps: bool,
    legacy: bool,
    last_request: String,
}

#[tokio::test]
async fn stable_parallel_schema_discovery_queues_reads_without_workspace_busy() {
    let root = tempfile::tempdir().unwrap();
    let mut client = Client::start_stable(root.path());
    client.rpc("server/discover", json!({})).await;
    let mut requests = Vec::new();
    for action in ["hetu.documents.get", "hetu.handoffs.get", "hetu.novels.get", "hetu.outlines.get"] {
        requests.push(client.send("tools/call", json!({"name":"hetu_inspect_collaboration","arguments":{"action":action,"include_schema":true,"limit":1}}), true).await);
    }
    for id in requests {
        let response = client.response(id).await;
        let result = &response["result"]["structuredContent"];
        assert_eq!(result["status"], "succeeded", "{response}");
        assert!(!result["data"]["actions"].as_array().unwrap().is_empty());
    }
    client.close().await;
}

#[tokio::test]
async fn document_move_and_restore_are_atomic_through_stable_and_bound_mcp() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("work");
    let author = Kernel::open(json!({"mode":"author","workspace_path":workspace,"create":{"title":"移动协议验收","locale":"zh-CN","operation_key":"create"}})).unwrap();
    let work = author.request(json!({"action":"hetu.works.list","contract_revision":"1","input":{}}))["data"]["works"][0]["work_ref"].clone();
    for stable in [true, false] {
        let create = |title: &str, content: &str| {
            let result = author.request(json!({"action":"hetu.documents.create","contract_revision":"1","input":{
                "kind":"novel_chapter","title":title,"source_format":"markdown","content":content,"operation_key":format!("{title}-{stable}")}}));
            assert_eq!(result["status"], "succeeded", "{result}"); result["data"].clone()
        };
        let source = create("来源", "首\r\n\r\n尾🌿");
        let target = create("目标", "目标原文");
        let mut command = Command::new(binary()); command.env("HETU_LOCAL_SETTINGS_DIR",root.path().join("settings"));
        if stable { command.arg("--client").arg("codex").arg("--collaboration-dir").arg(root.path().join("hub")).arg("--all-tools"); }
        else { command.arg("--workspace").arg(&workspace); }
        let mut client = Client::spawn(command); client.rpc("server/discover",json!({})).await;
        let reference = |v: &Value| json!({"document_id":v["document"]["document_id"],"revision_id":v["revision"]["revision_id"],"sha256":v["revision"]["sha256"]});
        let fixed = json!({"action":"hetu.documents.move_range","contract_revision":"1","input":{
            "work_ref":work,"source_ref":reference(&source),"target_ref":reference(&target),"byte_start":"首\r\n\r\n".len(),"byte_end":"首\r\n\r\n尾🌿".len(),"quote":"尾🌿","operation_key":format!("move-{stable}")}});
        let result = client.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":fixed})).await;
        assert_eq!(result["status"], "succeeded", "{result}");
        assert_eq!(client.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":fixed})).await["data"]["result"], result["data"]["result"]);
        let moved = &result["data"]["result"]["data"];
        let read = |value: &Value| author.request(json!({"action":"hetu.documents.get","contract_revision":"1","input":{"document_id":value["document"]["document_id"]}}))["data"].clone();
        assert_eq!(read(&source)["content"], "首"); assert_eq!(read(&target)["content"], "目标原文\n\n尾🌿");
        let restore = json!({"action":"hetu.documents.restore_move","contract_revision":"1","input":{"work_ref":work,"move_ref":moved["move_ref"],"operation_key":format!("restore-{stable}")}});
        let restored = client.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":restore})).await;
        assert_eq!(restored["status"], "succeeded", "{restored}");
        assert_eq!(read(&source)["content"], "首\r\n\r\n尾🌿"); assert_eq!(read(&target)["content"], "目标原文");
        client.close().await;
    }
}

#[tokio::test]
async fn work_change_preview_apply_restore_survive_a_new_stdio_connection() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("work");
    let author = Kernel::open(json!({
        "mode":"author","workspace_path":workspace,
        "create":{"title":"整组变更协议","locale":"zh-CN","operation_key":"create"}
    })).unwrap();
    let work = call(&author, "works.list", json!({}))["data"]["works"][0]["work_ref"].clone();
    let manuscripts = ["first", "second"].map(|key| document(&author, key));
    let video = call(&author, "video.projects.create", json!({
        "title":"关联项目","brief":"","language_tag":"zh-CN","operation_key":"related"
    }));
    assert_eq!(video["status"], "succeeded", "{video}");
    let fixed = |reference: &Value| call(&author, "works.get", json!({
        "work_ref":reference
    }))["data"]["summary"]["fixed_ref"].clone();
    let related = call(&author, "work_links.create", json!({
        "source_ref":fixed(&work),"target_ref":fixed(&video["data"]["work_ref"]),
        "relation":"reference","operation_key":"link"
    }));
    assert_eq!(related["status"], "succeeded", "{related}");
    let link_id = &related["data"]["link"]["link_id"];
    let research = call(&author, "resources.create", json!({
        "work_ref":work,"title":"本集标题依据","category":"research","body":"# 破晓","tags":[],
        "project_id":null,"entity_refs":[],"source_notes":"","operation_key":"title-research"
    }));
    assert_eq!(research["status"], "succeeded", "{research}");
    let resource_id = &research["data"]["resource"]["resource_id"];
    let documents = manuscripts.each_ref().map(|manuscript| json!({
        "document_ref":{
            "document_id":manuscript["revision"]["document_id"],
            "revision_id":manuscript["revision"]["revision_id"],
            "sha256":manuscript["revision"]["sha256"]
        },
        "patches":[{"byte_start":0,"byte_end":"# 雨夜".len(),"quote":"# 雨夜","replacement":"# 破晓"}]
    }));
    let spawn = || {
        let mut command = Command::new(binary());
        command.args(["--client", "codex", "--collaboration-dir"]).arg(root.path().join("hub"));
        command.env("HETU_LOCAL_SETTINGS_DIR", root.path().join("settings"));
        Client::spawn(command)
    };
    let args = |action: &str, input: Value| json!({
        "action":"hetu.execution.invoke","input":{
            "workspace_path":workspace,"command":{"action":action,"contract_revision":"1","input":input}
        }
    });
    let mut client = spawn();
    client.rpc("server/discover", json!({})).await;
    let discovered = client.tool("hetu_inspect_collaboration", json!({
        "action":"hetu.execution.invoke","include_schema":true,"limit":1
    })).await;
    assert_eq!(discovered["status"], "succeeded", "{discovered}");
    let ids = documents.each_ref().map(|document| &document["document_ref"]["document_id"]);
    let baseline = client.tool("hetu_call_action", args("hetu.work_changes.baseline",
        json!({"work_ref":work,"selection":{"document_ids":ids,"resource_ids":[resource_id],
            "work_link_ids":[link_id],"include_source_details":true}}))).await;
    assert_eq!(baseline["status"], "succeeded", "{baseline}");
    assert_eq!(baseline["data"]["result"]["data"]["references"]["work_links"][0]["link_ref"]["link_id"], *link_id);
    let transform = json!({
        "work_ref":work,"baseline":baseline["data"]["result"]["data"]["baseline"],
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            if state.work_links[0].relation != "reference" { throw "未登记参考关系"; }
            let documents = [];
            for document in state.documents {
                documents.push(#{document_ref: document.document_ref, patches: [#{
                    byte_start: 0, byte_end: utf8_len(parameters.quote),
                    quote: parameters.quote, replacement: state.resource_details[0].body
                }]});
            }
            let document = state.documents[0];
            let source = state.resources[0];
            let replacement = state.resource_details[0].body;
            let result = document.content;
            result.replace(parameters.quote, replacement);
            #{
                documents: documents,
                resource_usages:[#{
                    resource_ref:#{resource_id:source.resource_id, revision:source.revision, sha256:source.sha256},
                    target_ref:#{document_id:document.document_ref.document_id, result_sha256:sha256(result),
                        byte_start:0, byte_end:utf8_len(replacement), quote:replacement},
                    role:"标题依据", archived:false
                }]
            }
        "#},
        "parameters":{"quote":"# 雨夜"}
    });
    let mut broken = transform.clone();
    broken["method"]["source"] = json!("let count = 2;\n    missing_value + count");
    let failed = client.tool("hetu_call_action", args("hetu.work_changes.transform", broken)).await;
    let error = &failed["error"];
    assert_eq!(error["code"], "hetu.work_transform_failed", "{failed}");
    assert_eq!(error["transform_diagnostic"], json!({
        "phase":"execute","reason":"unknown_variable","line":2,"column":5
    }), "{failed}");
    let transformed = client.tool("hetu_call_action", args("hetu.work_changes.transform", transform.clone())).await;
    assert_eq!(transformed["status"], "succeeded", "{transformed}");
    assert_eq!(transformed["data"]["result"]["data"]["execution"]["source_details"], true);
    let mut input = transformed["data"]["result"]["data"]["change_input"].clone();
    assert_eq!(input["documents"], json!(documents));
    let trial = client.tool("hetu_call_action", args("hetu.work_changes.methods.record_use", json!({
        "work_ref":work,"outcome":"trial","transform":transform,
        "preview_sha256":transformed["data"]["result"]["data"]["preview"]["preview_sha256"],
        "goal":"按资料调整标题","operation_key":"keep-trial"
    }))).await;
    assert_eq!(trial["status"], "succeeded", "{trial}");
    let retained = client.tool("hetu_call_action", args("hetu.work_changes.methods.save", json!({
        "transform":transform,"title":"按资料更改标题",
        "preview_sha256":transformed["data"]["result"]["data"]["preview"]["preview_sha256"],
        "operation_key":"retain-method"
    }))).await;
    assert_eq!(retained["status"], "succeeded", "{retained}");
    let canon = call(&author, "blueprints.get", json!({"work_ref":work}));
    input["canon"] = json!({
        "expected":canon["data"]["binding"]["blueprint_ref"],
        "typed_changes":[{"type":"upsert_character","entity":{
            "character_id":"character_11111111-1111-4111-8111-111111111111",
            "name":"新人物","aliases":[],"description":"守站人","traits":[],"facts":[],"archived":false
        }}]
    });
    let preview = client.tool("hetu_call_action", args("hetu.work_changes.preview", input.clone())).await;
    assert_eq!(preview["status"], "succeeded", "{preview}");
    assert_eq!(preview["data"]["result"]["data"]["preview"]["canon"]["entities"][0]["after"]["name"], "新人物");
    input["preview_sha256"] = preview["data"]["result"]["data"]["preview"]["preview_sha256"].clone();
    input["operation_key"] = json!("apply");
    let applied = client.tool("hetu_call_action", args("hetu.work_changes.apply", input.clone())).await;
    assert_eq!(applied["status"], "succeeded", "{applied}");
    client.close().await;

    let mut resumed = spawn();
    resumed.rpc("server/discover", json!({})).await;
    let replayed = resumed.tool("hetu_call_action", args("hetu.work_changes.methods.replay", json!({
        "work_ref":work,"method_ref":retained["data"]["result"]["data"]["method_ref"]
    }))).await;
    assert_eq!(replayed["status"], "succeeded", "{replayed}");
    assert_eq!(replayed["data"]["result"]["data"]["execution"], transformed["data"]["result"]["data"]["execution"]);
    let saved = &applied["data"]["result"]["data"];
    let usages = || call(&author, "resource_usages.list", json!({"resource_id":resource_id}));
    assert_eq!(usages()["data"]["usages"][0]["usage"]["target_ref"]["revision_id"],
        saved["change"]["documents"][0]["after"]["revision_id"]);
    let trial_ref = &trial["data"]["result"]["data"]["use_ref"];
    let mismatch = resumed.tool("hetu_call_action", args("hetu.work_changes.methods.record_use", json!({
        "work_ref":work,"outcome":"applied","trial_ref":trial_ref,"change_ref":saved["change_ref"],
        "operation_key":"record-different-preview"
    }))).await;
    assert_eq!(mismatch["error"]["code"], "revision_conflict", "{mismatch}");
    let declined = resumed.tool("hetu_call_action", args("hetu.work_changes.methods.record_use", json!({
        "work_ref":work,"outcome":"declined","trial_ref":trial_ref,"note":"作者选用包含新人物的方案",
        "operation_key":"keep-decision"
    }))).await;
    assert_eq!(declined["status"], "succeeded", "{declined}");
    let uses = resumed.tool("hetu_call_action", args("hetu.work_changes.methods.list_uses", json!({
        "work_ref":work,"method_sha256":replayed["data"]["result"]["data"]["execution"]["method_sha256"],
        "outcome":"declined"
    }))).await;
    assert_eq!(uses["status"], "succeeded", "{uses}");
    assert_eq!(uses["data"]["result"]["data"]["uses"][0]["evidence"]["trial_ref"], *trial_ref);
    let grouped = resumed.tool("hetu_call_action", args("hetu.work_changes.methods.list_uses", json!({
        "work_ref":work,"goal":"按资料调整标题","group_by_goal":true
    }))).await;
    assert_eq!(grouped["status"], "succeeded", "{grouped}");
    assert_eq!(grouped["data"]["result"]["data"]["goals"], json!([{
        "goal":"按资料调整标题","method_count":1,"trial":1,"failed":0,"declined":1,"applied":0
    }]));
    let mut key = json!({"work_ref":work,"change_ref":saved["change_ref"]});
    let history = resumed.tool("hetu_call_action", args("hetu.work_changes.get", key.clone())).await;
    assert_eq!(&history["data"]["result"]["data"], saved, "{history}");
    let listed = resumed.tool("hetu_call_action", args("hetu.work_changes.list", json!({
        "work_ref":work,"document_id":documents[0]["document_ref"]["document_id"]
    }))).await;
    assert_eq!(listed["status"], "succeeded", "{listed}");
    assert_eq!(listed["data"]["result"]["data"]["changes"][0]["change_ref"], saved["change_ref"]);
    let replay = resumed.tool("hetu_call_action", args("hetu.work_changes.apply", input)).await;
    assert_eq!(replay["data"]["result"], applied["data"]["result"], "{replay}");
    key["operation_key"] = json!("restore");
    let restored = resumed.tool("hetu_call_action", args("hetu.work_changes.restore", key)).await;
    assert_eq!(restored["status"], "succeeded", "{restored}");
    assert_eq!(usages()["data"]["usages"][0]["usage"]["archived"], true);
    assert_eq!(call(&author, "blueprints.get", json!({"work_ref":work}))["data"]["blueprint"]["characters"], json!([]));
    for manuscript in manuscripts {
        let after = call(&author, "documents.get", json!({"document_id":manuscript["revision"]["document_id"]}));
        assert_eq!(after["data"]["revision"]["sha256"], manuscript["revision"]["sha256"]);
        assert_ne!(after["data"]["revision"]["revision_id"], manuscript["revision"]["revision_id"]);
    }
    resumed.close().await;
}

#[tokio::test]
async fn document_move_to_new_is_atomic_through_stable_mcp() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("work");
    let author = Kernel::open(json!({"mode":"author","workspace_path":workspace,"create":{"title":"新目标协议验收","locale":"zh-CN","operation_key":"create"}})).unwrap();
    let work = author.request(json!({"action":"hetu.works.list","contract_revision":"1","input":{}}))["data"]["works"][0]["work_ref"].clone();
    let source = author.request(json!({"action":"hetu.documents.create","contract_revision":"1","input":{"kind":"novel_chapter","title":"来源","source_format":"markdown","content":"首\r\n\r\n移动🌿","operation_key":"source"}}))["data"].clone();
    let directory = author.request(json!({"action":"hetu.novels.get","contract_revision":"1","input":{}}))["data"].clone();
    let reference = json!({"document_id":source["document"]["document_id"],"revision_id":source["revision"]["revision_id"],"sha256":source["revision"]["sha256"]});
    let command = json!({"action":"hetu.documents.move_to_new","contract_revision":"1","input":{"work_ref":work,"source_ref":reference,"expected":{"revision":directory["revision"],"sha256":directory["sha256"]},"new_target":{"title":"新章节","volume_id":null},"byte_start":"首\r\n\r\n".len(),"byte_end":"首\r\n\r\n移动🌿".len(),"quote":"移动🌿","operation_key":"move-new"}});
    let mut client = Client::spawn({let mut commandline=Command::new(binary()); commandline.arg("--workspace").arg(&workspace); commandline});
    client.rpc("server/discover", json!({})).await;
    let moved = client.tool("hetu_execute_workspace", json!({"workspace_path":workspace,"command":command})).await;
    assert_eq!(moved["status"], "succeeded", "{moved}");
    let target = &moved["data"]["result"]["data"]["target"];
    assert_eq!(target["document"]["title"], "新章节");
    let restored = client.tool("hetu_execute_workspace", json!({"workspace_path":workspace,"command":{"action":"hetu.documents.restore_move","contract_revision":"1","input":{"work_ref":work,"move_ref":moved["data"]["result"]["data"]["move_ref"],"operation_key":"restore-new"}}})).await;
    assert_eq!(restored["status"], "succeeded", "{restored}");
    let listed = author.request(json!({"action":"hetu.documents.list","contract_revision":"1","input":{"work_ref":work}}));
    assert_eq!(listed["data"]["documents"].as_array().unwrap().len(), 1);
    client.close().await;
}

#[tokio::test]
async fn unified_execution_shared_setting_applies_to_stable_and_bound_mcp_without_grants() {
    let root = tempfile::tempdir().unwrap(); let settings = root.path().join("settings"); let workspace = root.path().join("work");
    let author = Kernel::open(json!({"mode":"author","workspace_path":workspace,"create":{"title":"统一模式","locale":"zh-CN","operation_key":"create"}})).unwrap();
    let spawn = |stable: bool| {
        let mut command = Command::new(binary()); command.env("HETU_LOCAL_SETTINGS_DIR",&settings);
        if stable {command.arg("--client").arg("codex").arg("--collaboration-dir").arg(root.path().join("hub")).arg("--all-tools");}
        else {command.arg("--workspace").arg(&workspace);}
        Client::spawn(command)
    };
    let mut stable = spawn(true); stable.rpc("server/discover",json!({})).await;
    let before = stable.tool("hetu_get_execution_mode",json!({})).await; assert_eq!(before["data"]["execution_mode"],"auto");
    let created = stable.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":{"action":"hetu.documents.create","contract_revision":"1","input":{"kind":"novel_chapter","title":"直接新建","source_format":"markdown","content":"直接写入🌿","operation_key":"new"}}})).await;
    assert_eq!(created["status"],"succeeded","{created}"); let document = created["data"]["result"]["data"].clone();
    assert_eq!(document["revision"]["origin_kind"],"agent");
    let current = |action: &str| author.request(json!({"action":action,"contract_revision":"1","input":{}}))["data"].clone();
    let work = current("hetu.works.list")["works"][0]["work_ref"].clone();
    let directory = current("hetu.novels.get");
    let copy_command = json!({"action":"hetu.documents.duplicate","contract_revision":"1","input":{
        "work_ref":work,"source_ref":{"document_id":document["document"]["document_id"],"revision_id":document["revision"]["revision_id"],"sha256":document["revision"]["sha256"]},
        "expected":{"revision":directory["revision"],"sha256":directory["sha256"]},"title":"直接新建 副本","operation_key":"copy"}});
    let copied = stable.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":copy_command})).await;
    assert_eq!(copied["status"],"succeeded","{copied}");
    let replayed = stable.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":copy_command})).await;
    assert_eq!(replayed["data"]["result"],copied["data"]["result"]);
    assert_ne!(copied["data"]["result"]["data"]["document"]["document_id"],document["document"]["document_id"]);
    let mut bound = spawn(false); bound.rpc("server/discover",json!({})).await;
    let policy = bound.tool("hetu_get_execution_mode",json!({})).await; assert_eq!(policy["data"],before["data"]);
    let settings_service = hetu_core::local_settings::LocalSettings::open(&settings).unwrap(); let state=settings_service.host(json!({"method":"get","input":{}})).unwrap();
    settings_service.host(json!({"method":"update","input":{"expected_revision":state["revision"],"patch":{"execution_mode":"confirm"},"operation_key":"confirm"}})).unwrap();
    assert_eq!(stable.tool("hetu_get_execution_mode",json!({})).await["data"]["execution_mode"],"confirm");
    assert_eq!(bound.tool("hetu_get_execution_mode",json!({})).await["data"]["execution_mode"],"confirm");
    let fixed = json!({"action":"hetu.documents.rename","contract_revision":"1","input":{"document_id":document["document"]["document_id"],"base_revision_id":document["revision"]["revision_id"],"title":"集中改名","operation_key":"rename"}});
    let denied = stable.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":fixed})).await; assert_eq!(denied["error"]["code"],"hetu.execution_confirmation_required");
    let read = bound.tool("hetu_execute_workspace",json!({"workspace_path":workspace,"command":{"action":"hetu.documents.get","contract_revision":"1","input":{"document_id":document["document"]["document_id"]}}})).await;
    assert_eq!(read["data"]["result"]["data"]["content"],"直接写入🌿","{read}");
    let prepared = stable.tool("hetu_prepare_execution",json!({"workspace_path":workspace,"commands":[fixed],"summary":"将当前章节改名","operation_key":"batch"})).await;
    assert_eq!(prepared["status"],"succeeded","{prepared}"); let reference=json!({"plan_id":prepared["data"]["plan_id"],"sha256":prepared["data"]["sha256"]});
    let confirmed = stable.tool("hetu_record_execution_confirmation",json!({"plan_ref":reference,"decision":"confirm","user_instruction":"确认这次章节改名","operation_key":"decision"})).await;
    assert_eq!(confirmed["status"],"succeeded","{confirmed}");
    let completed=stable.tool("hetu_execute_plan",json!({"plan_ref":reference})).await; assert_eq!(completed["data"]["state"],"completed","{completed}");
    let result=author.request(json!({"action":"hetu.documents.get","contract_revision":"1","input":{"document_id":document["document"]["document_id"]}}));
    assert_eq!(result["data"]["document"]["title"],"集中改名"); assert_eq!(result["data"]["content"],"直接写入🌿");
    stable.close().await; bound.close().await;
}

#[tokio::test]
async fn stable_work_transform_state_pages_large_fixed_documents() {
    let (root, author) = setup();
    let directory = root.path().join("state-grant");
    let works = call(&author, "works.list", json!({}));
    let work = &works["data"]["works"][0]["work_ref"];
    let content = "灯塔🌿\n".repeat(9_000);
    let saved = call(&author, "documents.create", json!({
        "kind":"novel_chapter","title":"长篇原文","source_format":"markdown",
        "content":content,"operation_key":"long-document"
    }));
    assert_eq!(saved["status"], "succeeded", "{saved}");
    let document_id = &saved["data"]["revision"]["document_id"];
    let granted = call(&author, "collaboration.authorize_workspace", json!({
        "work_ref":work,"client_adapter":"codex","collaboration_path":directory,"operation_key":"state-grant"
    }));
    let grant = &granted["data"]["management_ref"];
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let baseline = client.tool("hetu_call_action", json!({
        "action":"hetu.work_changes.baseline",
        "input":{"work_ref":work,"management_ref":grant,"selection":{"document_ids":[document_id]}}
    })).await;
    let request = json!({
        "action":"hetu.work_changes.state",
        "input":{"work_ref":work,"management_ref":grant,"baseline":baseline["data"]["baseline"]}
    });
    let summary = client.tool("hetu_call_action", request.clone()).await;
    assert_eq!(summary["status"], "succeeded", "{summary}");
    let sha = &summary["data"]["response"]["source_result_sha256"];
    assert!(sha.is_string(), "{summary}");
    assert_eq!(summary["data"]["baseline_sha256"], baseline["data"]["baseline"]["sha256"]);
    assert_eq!(summary["data"]["trial"]["fixed_input"], json!({
        "work_ref":work,"baseline":baseline["data"]["baseline"]
    }));
    let mut trial_page = request.clone();
    trial_page["view"] = json!({"result_path":"/trial","expected_result_sha256":sha});
    let trial = client.tool("hetu_call_action", trial_page).await;
    assert_eq!(trial["data"]["view"]["value"], summary["data"]["trial"]);
    let mut reconstructed = String::new();
    while reconstructed.len() < content.len() {
        let mut page = request.clone();
        page["view"] = json!({
            "result_path":"/state/documents/0/content","offset":reconstructed.len(),
            "max_bytes":8192,"expected_result_sha256":sha
        });
        let read = client.tool("hetu_call_action", page).await;
        assert_eq!(read["status"], "succeeded", "{read}");
        let page = &read["data"]["view"]["page"];
        assert_eq!(page["range"]["byte_start"], reconstructed.len());
        let excerpt = page["content"].as_str().unwrap();
        assert!(!excerpt.is_empty());
        reconstructed.push_str(excerpt);
        assert_eq!(page["range"]["byte_end"], reconstructed.len());
        assert_eq!(page["complete"], reconstructed.len() == content.len());
    }
    assert_eq!(reconstructed, content);
    let mut wrong = request;
    wrong["view"] = json!({"result_path":"/state","expected_result_sha256":"0".repeat(64)});
    assert_eq!(client.tool("hetu_call_action", wrong).await["error"]["code"], "hetu.stale_evidence");
    let start = content.len() - "🌿\n".len();
    let scoped = client.tool("hetu_call_action", json!({
        "action":"hetu.work_changes.baseline",
        "input":{"work_ref":work,"management_ref":grant,"selection":{
            "document_ids":[document_id],
            "document_ranges":[{"document_id":document_id,"byte_start":start,"byte_end":start + "🌿".len()}]
        }}
    })).await;
    assert_eq!(scoped["status"], "succeeded", "{scoped}");
    let handoff = client.tool("hetu_call_action", json!({
        "action":"hetu.handoffs.get","input":{"management_ref":grant,
            "view_kind":"work_change_trial","object_ref":{"work_ref":work,"document_id":document_id,
                "revision_id":saved["data"]["revision"]["revision_id"],"byte_start":start,"byte_end":start + "🌿".len()}
        }
    })).await;
    assert_eq!(handoff["status"], "succeeded", "{handoff}");
    assert_eq!(handoff["data"]["fixed_refs"][0]["kind"], "work_change_baseline", "{handoff}");
    assert_eq!(handoff["data"]["fixed_refs"][0]["baseline"], scoped["data"]["baseline"]);
    assert!(!handoff.to_string().contains("🌿"));
    let input = json!({"work_ref":work,"management_ref":grant,"baseline":scoped["data"]["baseline"]});
    let selected = client.tool("hetu_call_action", json!({"action":"hetu.work_changes.state","input":input})).await;
    assert_eq!(selected["status"], "succeeded", "{selected}");
    assert_eq!(selected["data"]["state"]["documents"][0]["ranges"], json!([
        {"byte_start":start,"byte_end":start + "🌿".len(),"content":"🌿"}
    ]));
    assert!(!selected.to_string().contains("灯塔🌿"));
    let patch = json!({"byte_start":start,"byte_end":start + "🌿".len(),"quote":"🌿","replacement":"新芽"});
    let trial = &selected["data"]["trial"];
    let actions = trial["actions"].as_array().unwrap();
    assert_eq!(actions[0]["fill"], json!(["/documents"]));
    let mut preview = trial["fixed_input"].clone();
    preview["management_ref"] = grant.clone();
    preview["documents"] = json!([{
        "document_ref":selected["data"]["state"]["documents"][0]["document_ref"],"patches":[patch]
    }]);
    let result = client.tool("hetu_call_action", json!({"action":actions[0]["action"],"input":preview})).await;
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(result["data"]["preview"]["coverage"]["document_range_count"], 1);
    let mut transform = trial["fixed_input"].clone();
    transform.as_object_mut().unwrap().extend(actions[1]["input_patch"].as_object().unwrap().clone());
    transform["management_ref"] = grant.clone();
    assert_eq!(transform["expected_state_sha256"], selected["data"]["state_sha256"]);
    assert_eq!(transform["method"]["runtime"], selected["data"]["runtime"]);
    assert_eq!(actions[1]["fill"], json!(["/method/source"]));
    transform["method"]["source"] = json!(r#"
        let document = state.documents[0];
        let span = document.ranges[0];
        #{documents:[#{document_ref:document.document_ref,patches:[#{
            byte_start:span.byte_start,byte_end:span.byte_end,quote:span.content,replacement:"新芽"
        }]}]}
    "#);
    let transform_request = json!({"action":actions[1]["action"],"input":transform});
    let transformed = client.tool("hetu_call_action", transform_request.clone()).await;
    assert_eq!(transformed["status"], "succeeded", "{transformed}");
    assert_eq!(transformed["data"]["preview"]["preview_sha256"], result["data"]["preview"]["preview_sha256"]);
    let advanced = call(&author, "documents.save", json!({
        "document_id":document_id,"base_revision_id":saved["data"]["revision"]["revision_id"],
        "source_format":"markdown","content":content.replacen("灯塔", "海边", 1),
        "operation_key":"advance-trial-base"
    }));
    assert_eq!(advanced["status"], "succeeded", "{advanced}");
    let stale = client.tool("hetu_call_action", transform_request).await;
    assert_eq!(stale["error"]["code"], "revision_conflict", "{stale}");
    client.close().await;
}

#[tokio::test]
async fn stable_transform_projects_fixed_fields_from_a_large_canon() {
    let (root, author) = setup();
    let work = call(&author, "works.list", json!({}))["data"]["works"][0]["work_ref"].clone();
    let original = call(&author, "blueprints.get", json!({"work_ref":work}));
    let location = |index: usize, name: &str, description: String| json!({
        "type":"upsert_location","entity":{
            "location_id":format!("location_00000000-0000-4000-8000-{index:012x}"),
            "name":name,"aliases":[],"description":description,
            "interior_exterior":"exterior","archived":false
        }
    });
    let mut entries = vec![location(0, "白桦码头", String::new())];
    for index in 1..=10 {
        entries.push(location(index, &format!("独立地点 {index}"), "远方旧档".repeat(2_300)));
    }
    let canon = call(&author, "blueprints.save", json!({
        "work_ref":work,"expected":original["data"]["binding"]["blueprint_ref"],
        "typed_changes":entries,"operation_key":"large-canon"
    }));
    assert_eq!(canon["status"], "succeeded", "{}", canon["error"]);
    assert!(serde_json::to_vec(&canon["data"]["blueprint"]).unwrap().len() > 256 * 1024);
    let canon_ref = &canon["data"]["binding"]["blueprint_ref"];
    let document = call(&author, "documents.create", json!({
        "kind":"novel_chapter","title":"归港","source_format":"markdown",
        "content":"🌿旧码头正在退潮。","operation_key":"canon-chapter"
    }));
    assert_eq!(document["status"], "succeeded", "{document}");
    let document_id = &document["data"]["revision"]["document_id"];
    let directory = root.path().join("canon-grant");
    let grant = call(&author, "collaboration.authorize_workspace", json!({
        "work_ref":work,"client_adapter":"codex","collaboration_path":directory,"operation_key":"canon-grant"
    }));
    let grant = &grant["data"]["management_ref"];
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let baseline_action = "hetu.work_changes.baseline";
    let schema = client.tool("hetu_inspect_collaboration", json!({"action":baseline_action,"include_schema":true})).await;
    assert!(schema.to_string().contains("canon_fields"), "{schema}");
    let action = |name, input| json!({"action":name,"input":input});
    let mut request = json!({
        "work_ref":work,"management_ref":grant,"selection":{
            "document_ids":[document_id],
            "document_ranges":[{"document_id":document_id,"byte_start":4,"byte_end":13}]
        }
    });
    let full = client.tool("hetu_call_action", action(baseline_action, request.clone())).await;
    assert_eq!(full["status"], "succeeded", "{full}");
    let state_request = |record: &Value| json!({
        "work_ref":work,"management_ref":grant,"baseline":record["data"]["baseline"]
    });
    let full_state = client.tool("hetu_call_action", action("hetu.work_changes.state", state_request(&full))).await;
    assert_eq!(full_state["error"]["code"], "hetu.budget_exceeded");

    request["selection"]["canon_fields"] = json!({"expected":canon_ref,"paths":[]});
    let metadata = client.tool("hetu_call_action", action(baseline_action, request.clone())).await;
    let minimal = client.tool("hetu_call_action", action("hetu.work_changes.state", state_request(&metadata))).await;
    assert_eq!(minimal["data"]["state"]["canon"], json!({"expected":canon_ref,"fields":[]}));
    request["selection"]["canon_fields"]["paths"] = json!(["/locations/0/missing"]);
    assert_eq!(client.tool("hetu_call_action", action(baseline_action, request.clone())).await["error"]["code"], "not_found");
    request["selection"]["canon_fields"]["paths"] = json!(["/locations/0/name"]);
    let selected = client.tool("hetu_call_action", action(baseline_action, request.clone())).await;
    assert_eq!(selected["data"]["coverage"]["canon_field_count"], 1, "{selected}");
    let fixed = state_request(&selected);
    let projected = client.tool("hetu_call_action", action("hetu.work_changes.state", fixed.clone())).await;
    assert_eq!(projected["data"]["state"]["canon"], json!({
        "expected":canon_ref,"fields":[{"path":"/locations/0/name","value":"白桦码头"}]
    }));
    assert!(!projected.to_string().contains("远方旧档"));
    let mut trial = fixed.clone();
    trial["parameters"] = json!({});
    trial["method"] = json!({"runtime":"rhai-1.27.0/1","source":r#"
        let document = state.documents[0];
        let excerpt = document.ranges[0];
        #{documents:[#{document_ref:document.document_ref,patches:[#{
            byte_start:excerpt.byte_start,byte_end:excerpt.byte_end,quote:excerpt.content,
            replacement:state.canon.fields[0].value
        }]}]}
    "#});
    trial["expected_state_sha256"] = minimal["data"]["state_sha256"].clone();
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.transform", trial.clone())).await["error"]["code"],
        "hetu.stale_evidence");
    trial["expected_state_sha256"] = projected["data"]["state_sha256"].clone();
    let preview = client.tool("hetu_call_action", action("hetu.work_changes.transform", trial.clone())).await;
    assert_eq!(preview["status"], "succeeded", "{preview}");
    assert_eq!(preview["data"]["preview"]["documents"][0]["patches"][0]["quote"], "旧码头");
    let mut change = preview["data"]["change_input"].clone();
    change["preview_sha256"] = preview["data"]["preview"]["preview_sha256"].clone();
    change["operation_key"] = json!("apply-canon-field");
    let advance = call(&author, "blueprints.save", json!({
        "work_ref":work,"expected":canon_ref,"typed_changes":[location(1, "更新未选地点", String::new())],
        "operation_key":"advance-canon"
    }));
    assert_eq!(advance["status"], "succeeded", "{}", advance["error"]);
    assert_eq!(client.tool("hetu_call_action", action(baseline_action, request.clone())).await["error"]["code"], "revision_conflict");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.state", fixed)).await["error"]["code"], "revision_conflict");
    assert_eq!(call(&author, "work_changes.apply", change)["error"]["code"], "revision_conflict");
    assert_eq!(call(&author, "documents.get", json!({"document_id":document_id}))["data"]["content"], "🌿旧码头正在退潮。");

    request["selection"]["canon_fields"]["expected"] = advance["data"]["binding"]["blueprint_ref"].clone();
    let refreshed = client.tool("hetu_call_action", action(baseline_action, request)).await;
    let refreshed_state = client.tool("hetu_call_action", action("hetu.work_changes.state", state_request(&refreshed))).await;
    trial["baseline"] = refreshed["data"]["baseline"].clone();
    trial["expected_state_sha256"] = refreshed_state["data"]["state_sha256"].clone();
    let preview = client.tool("hetu_call_action", action("hetu.work_changes.transform", trial)).await;
    assert_eq!(preview["status"], "succeeded", "{preview}");
    let mut change = preview["data"]["change_input"].clone();
    change["preview_sha256"] = preview["data"]["preview"]["preview_sha256"].clone();
    change["operation_key"] = json!("apply-refreshed-canon-field");
    let applied = call(&author, "work_changes.apply", change);
    assert_eq!(applied["status"], "succeeded", "{applied}");
    assert_eq!(call(&author, "documents.get", json!({"document_id":document_id}))["data"]["content"], "🌿白桦码头正在退潮。");
    client.close().await;
}

#[tokio::test]
async fn stable_passage_search_fixes_only_selected_current_sources_for_trial() {
    let (root, author) = setup();
    let directory = root.path().join("passage-grant");
    let works = call(&author, "works.list", json!({}));
    let work = &works["data"]["works"][0]["work_ref"];
    let phrases = json!(["青铜","青铜钥匙🌿","旧钥匙"]);
    for index in 0..12 {
        let response = call(&author, "documents.create", json!({
            "kind":"novel_chapter","title":format!("引子 {index}"),"source_format":"markdown",
            "content":"楼梯下空无一物。","operation_key":format!("prior-{index}")
        }));
        assert_eq!(response["status"], "succeeded", "{response}");
    }
    let create = |title, content| call(&author, "documents.create", json!({
        "kind":"novel_chapter","title":title,"source_format":"markdown",
        "content":content,"operation_key":title
    }));
    let changes = ["港口信物是青铜钥匙🌿。", "身份凭据叫旧钥匙。"];
    let ports = [create("渡口", changes[0]), create("港口", changes[1])];
    let unrelated = create("旧柜", "旧柜里有青铜钥匙🌿。");
    for document in ports.iter().chain(std::iter::once(&unrelated)) {
        assert_eq!(document["status"], "succeeded", "{document}");
    }
    let drama = call(&author, "drama.projects.create", json!({"title":"改编","operation_key":"adaptation"}));
    let project = &drama["data"]["project"];
    let drama_work = json!({"workspace_id":work["workspace_id"],"kind":"drama","object_id":project["project_id"]});
    let episode = call(&author, "drama.episodes.create", json!({
        "project_ref":{"project_id":project["project_id"],"revision":project["revision"],"sha256":drama["data"]["sha256"]},
        "title":"旧物","language_tag":"zh-CN","operation_key":"episode"
    }));
    assert_eq!(episode["status"], "succeeded", "{episode}");
    let script = call(&author, "documents.save", json!({
        "document_id":episode["data"]["document"]["document_id"],"base_revision_id":episode["data"]["document"]["current_revision_id"],
        "source_format":"fountain","content":"INT. 船舱 - 夜\n\n旧钥匙落在桌上。","operation_key":"fixed-script"
    }));
    assert_eq!(script["status"], "succeeded", "{script}");
    let grant = |work, key| call(&author, "collaboration.authorize_workspace", json!({
        "work_ref":work,"client_adapter":"codex","collaboration_path":directory,"operation_key":key
    }))["data"]["management_ref"].clone();
    let novel_grant = grant(work, "passage-grant");
    let drama_grant = grant(&drama_work, "drama-grant");
    let action = |name, input| json!({"action":name,"input":input});
    let find = "hetu.documents.find_passages";
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let discovered = client.tool("hetu_inspect_collaboration", json!({"action":find,"include_schema":true})).await;
    assert_eq!(discovered["data"]["actions"][0]["effect"], "read", "{discovered}");
    let method = &discovered["data"]["actions"][0]["method_resource"];
    let instructions = client.tool("hetu_call_action", action("hetu.methods.read", method["input"].clone())).await;
    assert!(instructions["data"]["page"]["content"].as_str().is_some_and(|content|
        content.contains("hetu.documents.find_passages")), "{instructions}");
    let input = json!({"work_ref":work,"management_ref":novel_grant,"phrases":phrases,"limit":1});
    let first = client.tool("hetu_call_action", action(find, input.clone())).await;
    assert_eq!(first["status"], "succeeded", "{first}");
    assert_eq!(first["data"]["passages"], json!([]));
    assert_eq!(first["data"]["coverage"], json!({"document_count":15,"completed_document_count":12}));
    let mut next = input.clone();
    next["cursor"] = first["data"]["next_cursor"].clone();
    let mut hits = Vec::new();
    for _ in 0..5 {
        let page = client.tool("hetu_call_action", action(find, next.clone())).await;
        assert_eq!(page["status"], "succeeded", "{page}");
        hits.extend_from_slice(page["data"]["passages"].as_array().unwrap());
        next["cursor"] = page["data"]["next_cursor"].clone();
        if next["cursor"].is_null() { break; }
    }
    assert!(next["cursor"].is_null(), "{next}");
    assert_eq!(hits.iter().map(|hit| hit["quote"].as_str().unwrap()).collect::<Vec<_>>(),
        ["青铜钥匙🌿", "旧钥匙", "青铜钥匙🌿"]);
    assert_eq!(hits[0]["context"], changes[0]);
    assert_eq!(hits[0]["range"]["byte_start"], "港口信物是".len());
    assert_eq!(hits[2]["context"], "旧柜里有青铜钥匙🌿。");
    assert_eq!(client.tool("hetu_call_action", action(find, json!({
        "work_ref":work,"management_ref":novel_grant,"phrases":phrases,
        "document_ids":[script["data"]["document"]["document_id"]]
    }))).await["error"]["code"], "forbidden");
    let cross_scope = client.tool("hetu_call_action", action(find, json!({
        "work_ref":drama_work,"management_ref":novel_grant,"phrases":phrases
    }))).await;
    assert_eq!(cross_scope["error"]["code"], "forbidden");
    let drama_hits = client.tool("hetu_call_action", action(find, json!({
        "work_ref":drama_work,"management_ref":drama_grant,"phrases":phrases
    }))).await;
    assert_eq!(drama_hits["data"]["passages"][0]["quote"], "旧钥匙", "{drama_hits}");
    let episode = call(&author, "drama.episodes.get", json!({
        "episode_id":episode["data"]["episode"]["episode_id"]
    }));
    let current_episode = &episode["data"]["episode"];
    let archived = call(&author, "drama.episodes.update", json!({
        "project_ref":episode["data"]["project_ref"],"episode_id":current_episode["episode_id"],
        "expected":{"revision":current_episode["revision"],"sha256":episode["data"]["sha256"]},
        "title":"旧物","plan":"","archived":true,"operation_key":"archive-episode"
    }));
    assert_eq!(archived["status"], "succeeded", "{archived}");
    let mut drama_search = json!({"work_ref":drama_work,"management_ref":drama_grant,"phrases":phrases});
    let absent = client.tool("hetu_call_action", action(find, drama_search.clone())).await;
    assert_eq!(absent["data"]["coverage"]["document_count"], 0, "{absent}");
    drama_search["document_ids"] = json!([script["data"]["document"]["document_id"]]);
    assert_eq!(client.tool("hetu_call_action", action(find, drama_search)).await["error"]["code"], "forbidden");

    let selected = &hits[..2];
    let selection = json!({
        "document_ids":selected.iter().map(|hit| &hit["range"]["document_id"]).collect::<Vec<_>>(),
        "document_ranges":selected.iter().map(|hit| &hit["range"]).collect::<Vec<_>>()
    });
    let baseline_input = json!({"work_ref":work,"management_ref":novel_grant,"selection":selection});
    let basis = client.tool("hetu_call_action", action("hetu.work_changes.baseline", baseline_input.clone())).await;
    assert_eq!(basis["status"], "succeeded", "{basis}");
    let draft = call(&author, "work_changes.drafts.capture", json!({
        "work_ref":work,"document_ref":selected[0]["range"]["document_ref"],
        "content":"灯灭以前，港口信物是青铜钥匙🌿。","operation_key":"draft-versus-passage"
    }));
    assert_eq!(draft["status"], "succeeded", "{draft}");
    let mut draft_basis = baseline_input.clone();
    draft_basis["selection"]["draft_refs"] = json!([draft["data"]["draft_ref"]]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", draft_basis)).await["error"]["code"], "invalid_input");
    let trial = client.tool("hetu_call_action", action("hetu.work_changes.transform", json!({
        "work_ref":work,"management_ref":novel_grant,"baseline":basis["data"]["baseline"],
        "parameters":{},"method":{"runtime":"rhai-1.27.0/1","source":r#"
            let documents = [];
            for document in state.documents {
                let part = document.ranges[0];
                documents.push(#{document_ref:document.document_ref,patches:[#{
                    byte_start:part.byte_start,byte_end:part.byte_end,quote:part.content,replacement:"银色船铃"
                }]});
            }
            #{documents:documents}
        "#}
    }))).await;
    assert_eq!(trial["status"], "succeeded", "{trial}");
    assert_eq!(trial["data"]["change_input"]["documents"].as_array().unwrap().len(), 2);
    let mut change = trial["data"]["change_input"].clone();
    change["preview_sha256"] = trial["data"]["preview"]["preview_sha256"].clone();
    change["operation_key"] = json!("accept-passages");
    let applied = call(&author, "work_changes.apply", change);
    assert_eq!(applied["status"], "succeeded", "{applied}");
    for (document, expected) in [
        (&ports[0], "港口信物是银色船铃。"),
        (&ports[1], "身份凭据叫银色船铃。"),
        (&unrelated, "旧柜里有青铜钥匙🌿。"),
    ] {
        let current = call(&author, "documents.get", json!({"document_id":document["data"]["revision"]["document_id"]}));
        assert_eq!(current["data"]["content"], expected);
    }
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", baseline_input)).await["error"]["code"], "revision_conflict");
    let mut stale = input;
    stale["cursor"] = first["data"]["next_cursor"].clone();
    assert_eq!(client.tool("hetu_call_action", action(find, stale)).await["error"]["code"], "cursor_invalid");
    client.close().await;
}

#[tokio::test]
async fn result_provenance_comes_from_the_same_contract_in_both_adapters() {
    let (root,k)=setup();
    let task=creative_task(&k,json!([]),None);
    let directory=root.path().join("provenance-connection");
    let grant=call(&k,"collaboration.authorize",json!({"task_ref":task["task_ref"],"client_adapter":"codex",
        "collaboration_path":directory,"operation_key":"provenance-grant"}));
    assert_eq!(grant["status"],"succeeded","{grant}");
    let mut stable=Client::start_stable(&directory);
    let opened=stable.tool("hetu_open_collaboration_task",json!({"task_locator":{"scope_ref":task["task_ref"]["scope_ref"],"task_id":task["task_ref"]["task_id"]}})).await;
    let mut legacy=Client::start_task(&root.path().join("河图 离线测试 🌿"),false,task["task_ref"]["task_id"].as_str().unwrap());
    let mut observed=Vec::new();
    for (client,reference) in [(&mut stable,opened["data"]["task_ref"].clone()),(&mut legacy,task["task_ref"].clone())] {
        let response=client.rpc("tools/call",json!({"name":"hetu_get_task_checkpoint","arguments":{"task_ref":reference}})).await;
        let result=&response["result"];
        assert_eq!(result["structuredContent"]["status"],"succeeded","{response}");
        assert_eq!(result["_meta"]["provenance"]["instruction_authority"],"none");
        assert_eq!(result["_meta"]["provenance"]["authorization_effect"],"none");
        assert_eq!(result["_meta"]["provenance"]["action"],result["structuredContent"]["action"]);
        assert!(serde_json::to_vec(result).unwrap().len()<=65536);
        observed.push(result["_meta"]["provenance"].clone());
    }
    assert_eq!(observed[0],observed[1]);
    let response=stable.rpc("tools/call",json!({"name":"hetu_call_action","arguments":{
        "action":"hetu.methods.list","input":{}}})).await;
    assert!(response["result"]["_meta"]["provenance"]["data_roles"].as_array().unwrap().contains(&json!("public_method")));
    stable.close().await;legacy.close().await;
}

#[tokio::test]
async fn stable_work_change_discovery_reads_the_bundled_method_without_a_work() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("未连接");
    let mut client = Client::start_stable(&directory);
    let action = "hetu.work_changes.baseline";
    let mut reference = None;
    for include_schema in [false, true] {
        let response = client
            .tool(
                "hetu_inspect_collaboration",
                json!({"action":action,"include_schema":include_schema}),
            )
            .await;
        assert_eq!(response["status"], "succeeded", "{response}");
        let descriptor = &response["data"]["actions"][0];
        assert_eq!(descriptor["input_schema"].is_object(), include_schema);
        assert_eq!(descriptor["method_resource"]["action"], "hetu.methods.read");
        let input = descriptor["method_resource"]["input"].clone();
        if let Some(previous) = reference.replace(input.clone()) {
            assert_eq!(previous, input);
        }
    }

    let mut input = reference.unwrap();
    let section_start = input["offset"].as_u64().unwrap() as usize;
    input["max_bytes"] = json!(4096);
    let mut content = String::new();
    loop {
        let offset = section_start + content.len();
        input["offset"] = json!(offset);
        let result = client
            .tool("hetu_call_action", json!({"action":"hetu.methods.read","input":input}))
            .await;
        assert_eq!(result["status"], "succeeded", "{result}");
        assert_eq!(result["data"]["sha256"], input["expected_sha256"]);
        let page = &result["data"]["page"];
        assert_eq!(page["range"]["byte_start"], offset);
        let chunk = page["content"].as_str().unwrap();
        assert!(!chunk.is_empty());
        content.push_str(chunk);
        if page["complete"] == true {
            break;
        }
        assert!(content.len() < 64 * 1024);
    }
    assert!(content.starts_with("## 同组修改正文、目录和设定"));
    assert!(content.contains("hetu.work_changes.state"));
    assert!(content.contains("hetu.plugins.capabilities"));
    assert!(content.contains("selection.impact"));
    input["expected_sha256"] = json!("0".repeat(64));
    let stale = client
        .tool("hetu_call_action", json!({"action":"hetu.methods.read","input":input}))
        .await;
    assert_eq!(stale["error"]["code"], "hetu.stale_evidence");
    client.close().await;
    assert!(!directory.exists());
}

#[tokio::test]
async fn stable_trial_schema_rejection_identifies_missing_fields_and_resolves_the_action() {
    let root = tempfile::tempdir().unwrap();
    let collaboration = root.path().join("未连接");
    let mut client = Client::start_stable(&collaboration);
    let action = "hetu.work_changes.transform";
    let rejected = client.tool("hetu_call_action", json!({
        "action":action, "input":{"changes":[{"replacement":"调用方仅有的创作样稿"}]}
    })).await;
    assert_eq!(rejected["error"]["code"], "invalid_input", "{rejected}");
    assert!(!rejected.to_string().contains("调用方仅有的创作样稿"));
    let issues = rejected["error"]["input_diagnostics"].as_array().unwrap();
    for name in ["work_ref", "baseline", "method", "parameters"] {
        assert!(issues.contains(&json!({
            "schema_path":"/required","instance_path":"","missing_property":name
        })), "{rejected}");
    }
    let resolution = &rejected["error"]["resolution"];
    let schema = client.tool("hetu_call_action", json!({
        "action":resolution["action"],"input":resolution["input"]
    })).await;
    assert_eq!(schema["data"]["actions"][0]["name"], action, "{schema}");
    assert!(schema["data"]["actions"][0]["input_schema"]["properties"]["method"].is_object());
    client.close().await;
}

#[tokio::test]
async fn stable_exact_discovery_retains_method_and_schema_path_over_transport_budget() {
    let root = tempfile::tempdir().unwrap();
    let mut client = Client::start_stable(&root.path().join("未连接"));
    let action = "hetu.work_changes.preview";
    let input = json!({"action":action,"include_schema":true,"limit":1});
    let response = client
        .tool("hetu_inspect_collaboration", input.clone())
        .await;
    assert_eq!(response["status"], "succeeded", "{response}");
    let summary = &response["data"]["action_summary"];
    assert_eq!(summary["name"], action);
    assert_eq!(summary["contract_revision"], "1");
    let method = &summary["method_resource"];
    let page = client
        .tool("hetu_call_action", method.clone())
        .await;
    assert_eq!(page["status"], "succeeded", "{page}");
    assert_eq!(page["data"]["sha256"], method["input"]["expected_sha256"]);

    let mut read = response["data"]["response"]["read"]["input"].clone();
    assert_eq!(read["input"], input);
    read["view"]["result_path"] = json!(format!(
        "{}/required",
        summary["input_schema_result_path"].as_str().unwrap()
    ));
    let projected = client.tool("hetu_call_action", read.clone()).await;
    assert_eq!(projected["status"], "succeeded", "{projected}");
    assert!(projected["data"]["view"]["items"]
        .as_array()
        .unwrap()
        .contains(&json!("work_ref")));

    read["view"]["expected_result_sha256"] = json!("0".repeat(64));
    let stale = client.tool("hetu_call_action", read).await;
    assert_eq!(stale["error"]["code"], "hetu.stale_evidence");
    client.close().await;
}

#[tokio::test]
async fn compact_catalog_dispatches_discovered_actions_without_tool_list_refresh() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("absent");
    let mut command = Command::new(binary());
    command
        .args(["--client", "codex", "--collaboration-dir"])
        .arg(&directory);
    let mut client = Client::spawn(command);
    let listed = client.rpc("tools/list", json!({})).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().filter(|tool| tool["_meta"]["ui"]["visibility"] != json!(["app"])).count() <= 13, "{listed}");
    assert_eq!(tools.iter().find(|tool| tool["name"] == "hetu_app_request").unwrap()["_meta"]["ui"]["visibility"], json!(["app"]));
    assert!(tools.iter().any(|t| t["name"] == "hetu_call_action"));
    for name in ["hetu_sessions", "hetu_bots", "hetu_computer"] {
        assert!(!tools.iter().any(|tool| tool["name"] == name));
    }
    for action in ["hetu.sessions.request", "hetu.bots.request", "hetu.computer.request"] {
        let discovered = client.tool("hetu_inspect_collaboration", json!({"action":action,"include_schema":true})).await;
        assert_eq!(discovered["status"], "succeeded", "{discovered}");
    }
    let discovered = client
        .tool(
            "hetu_inspect_collaboration",
            json!({"action":"hetu.runtime.inspect","include_schema":true}),
        )
        .await;
    assert_eq!(discovered["data"]["total"], 1);
    let actual = client
        .tool(
            "hetu_call_action",
            json!({"action":"hetu.runtime.inspect","input":{"observed_skill_version":"old"}}),
        )
        .await;
    assert_eq!(actual["action"], "hetu.runtime.inspect");
    assert_eq!(actual["data"]["session_skill_loading"], "unknown");
    let denied = client
        .tool(
            "hetu_call_action",
            json!({"action":"hetu.documents.save","input":{"mode":"author"}}),
        )
        .await;
    assert!(denied.get("error").is_some());
    assert!(!directory.exists());
    client.close().await;
    let mut command = Command::new(binary());
    command
        .args(["--client", "codex", "--all-tools", "--collaboration-dir"])
        .arg(&directory);
    let mut full = Client::spawn(command);
    let listed = full.rpc("tools/list", json!({})).await;
    assert!(listed["result"]["tools"].as_array().unwrap().len() > 100);
    full.close().await;
}

#[tokio::test]
async fn oversized_checkpoint_keeps_persisted_operation_and_can_be_browsed_after_reopen() {
    let (root, k) = setup();
    let task = creative_task(&k, json!([]), None);
    let directory = root.path().join("bounded-connection");
    let grant = call(
        &k,
        "collaboration.authorize",
        json!({"task_ref":task["task_ref"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"bounded-grant"}),
    );
    assert_eq!(grant["status"], "succeeded", "{grant}");
    let mut client = Client::start_stable(&directory);
    let opened=client.tool("hetu_open_collaboration_task",json!({"task_locator":{"scope_ref":task["task_ref"]["scope_ref"],"task_id":task["task_ref"]["task_id"]}})).await;
    let reference = &opened["data"]["task_ref"];
    let mut note = json!({"phase":"传输预算测试","working_copy_refs":[],"feedback_refs":[],"coverage":[],"statements":[],"next_actions":[],"pending_operations":[]});
    for _ in 0..8 {
        note["statements"]
            .as_array_mut()
            .unwrap()
            .push(json!({"kind":"question","text":"a".repeat(1900),"context_refs":[]}));
    }
    let remaining = 16200 - serde_json::to_vec_pretty(&note).unwrap().len();
    note["next_actions"] = json!(["b".repeat(remaining.saturating_sub(4))]);
    assert!(serde_json::to_vec_pretty(&note).unwrap().len() <= 16 * 1024);
    let input = json!({"task_ref":reference,"expected":null,"checkpoint":note,"operation_key":"bounded-checkpoint"});
    let saved = client
        .tool("hetu_save_task_checkpoint", input.clone())
        .await;
    assert_eq!(saved["status"], "succeeded", "{saved}");
    assert_eq!(saved["data"]["response"]["retained"], true, "{saved}");
    assert_eq!(saved, client.tool("hetu_save_task_checkpoint", input).await);
    let recover = saved["data"]["recovery"]["input"].clone();
    client.close().await;
    let mut client = Client::start_stable(&directory);
    let summary = client
        .tool("hetu_read_task_operation", recover.clone())
        .await;
    assert_eq!(summary["data"]["original_status"], "succeeded", "{summary}");
    let mut read = recover;
    read["result_path"] = json!("/data/checkpoint/statements/0/text");
    read["max_bytes"] = json!(256);
    let part = client.tool("hetu_read_task_operation", read).await;
    assert_eq!(part["data"]["page"]["content"], "a".repeat(256));
    assert_eq!(part["data"]["page"]["complete"], false);
    let checkpoint = client
        .tool("hetu_get_task_checkpoint", json!({"task_ref":reference}))
        .await;
    assert_eq!(checkpoint["data"]["checkpoint"], note);
    client.close().await;
}

#[tokio::test]
async fn stable_capability_map_and_fixed_conversation_decision_work_without_desktop() {
    let (root, author) = setup();
    let directory = root.path().join("会话机器入口");
    let work = call(&author, "works.list", json!({}))["data"]["works"][0]["work_ref"].clone();
    let authorized = call(
        &author,
        "collaboration.authorize_workspace",
        json!({"client_adapter":"codex","collaboration_path":directory,"work_ref":work,"operation_key":"conversation-grant"}),
    );
    assert_eq!(authorized["status"], "succeeded", "{authorized}");
    let grant = authorized["data"]["management_ref"].clone();
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let map = client
        .tool(
            "hetu_get_capability_map",
            json!({"action":"hetu.novels.update"}),
        )
        .await;
    assert_eq!(map["status"], "succeeded", "{map}");
    assert_eq!(
        map["data"]["actions"][0]["proposal_target"],
        "hetu.novels.update"
    );
    let current = client
        .tool("hetu_get_novel", json!({"management_ref":grant}))
        .await;
    assert_eq!(current["status"], "succeeded", "{current}");
    let mut metadata = current["data"]["novel"]["metadata"].clone();
    metadata["synopsis"] = json!("作者在当前会话要求的新简介。");
    let prepared=client.tool("hetu_prepare_management_operation",json!({"management_ref":grant,"action":"hetu.novels.update","input":{"expected":{"revision":current["data"]["revision"],"sha256":current["data"]["sha256"]},"metadata":metadata,"operation_key":"metadata"},"summary":"更新简介","operation_key":"prepare-metadata"})).await;
    assert_eq!(prepared["status"], "succeeded", "{prepared}");
    let p = &prepared["data"];
    let decision = json!({"management_ref":grant,"proposal_id":p["proposal_id"],"proposal_sha256":p["proposal_sha256"],"expected_state_revision":p["state_revision"],"decision":"approve","authorization_note":"测试用户在当前会话明确要求保存展示的新简介。","operation_key":"record-metadata"});
    let recorded = client
        .tool("hetu_record_management_decision", decision.clone())
        .await;
    assert_eq!(recorded["status"], "succeeded", "{recorded}");
    assert_eq!(
        recorded,
        client
            .tool("hetu_record_management_decision", decision)
            .await
    );
    let unchanged = client
        .tool("hetu_get_novel", json!({"management_ref":grant}))
        .await;
    assert_eq!(unchanged, current);
    let execute = json!({"management_ref":grant,"proposal_id":p["proposal_id"],"proposal_sha256":p["proposal_sha256"],"operation_key":"execute-metadata"});
    let result = client
        .tool("hetu_execute_management_operation", execute.clone())
        .await;
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(
        result,
        client
            .tool("hetu_execute_management_operation", execute)
            .await
    );
    let updated = client
        .tool("hetu_get_novel", json!({"management_ref":grant}))
        .await;
    assert_eq!(updated["data"]["novel"]["metadata"], metadata);
    client.close().await;
}

#[tokio::test]
async fn stable_conversation_import_uses_fixed_scope_without_gui_author_approval() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let root = tempfile::tempdir().unwrap();
    let mut client = Client::start_stable(&root.path().join("会话导入"));
    client.rpc("server/discover", json!({})).await;
    let tools = client.rpc("tools/list", json!({})).await;
    assert!(
        tools["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "hetu_register_import_authorization")
    );
    let created = client
        .tool(
            "hetu_begin_creation",
            json!({"brief":"导入指定原稿。","locale":"zh-CN","operation_key":"begin-import"}),
        )
        .await;
    let start = &created["data"];
    let work = client.tool("hetu_create_novel_from_project",json!({"management_ref":start["management_ref"],"project_id":start["project"]["project_id"],"expected":{"revision":start["revision"],"sha256":start["sha256"]},"target_path":start["target_path"],"metadata":{"title":"原稿","author_name":"作者","synopsis":"原稿保留。","genre":"","language_tag":"zh-CN","status":"writing"},"operation_key":"create-import-work"})).await;
    assert_eq!(work["status"], "succeeded", "{work}");
    let grant = work["data"]["workspace_management_ref"].clone();
    let current = client
        .tool("hetu_get_novel", json!({"management_ref":grant}))
        .await;
    assert_eq!(current["status"], "succeeded", "{current}");
    let expected =
        json!({"revision":current["data"]["revision"],"sha256":current["data"]["sha256"]});
    let volume = json!({"volume_id":"volume_11111111-1111-4111-8111-111111111111","title":"原稿"});
    let text = "第1章 渡口\r\n原稿🌿。\r\n";
    let sha = format!("{:x}", Sha256::digest(text.as_bytes()));
    let registration = json!({"management_ref":grant,"work_ref":{"workspace_id":grant["scope_ref"]["id"],"kind":"novel","object_id":work["data"]["novel"]["novel_id"]},"expected":expected,"plan":{"source_name":"原稿.txt","source_sha256":sha,"reading_sha256":sha,"reading_characters":text.chars().count(),"language_tag":"zh-CN","volumes":[volume],"units":[{"index":0,"start":0,"end":text.chars().count(),"title":"第1章 渡口","volume_id":volume["volume_id"],"content_sha256":sha}]},"authorization_note":"作者在当前对话明确要求将这份指定原稿导入。","operation_key":"register-import"});
    let registered = client
        .tool("hetu_register_import_authorization", registration.clone())
        .await;
    assert_eq!(registered["status"], "succeeded", "{registered}");
    assert_eq!(
        registered,
        client
            .tool("hetu_register_import_authorization", registration)
            .await
    );
    let reference = registered["data"]["import_authorization_ref"].clone();
    let proposal = client.tool("hetu_prepare_management_operation",json!({"management_ref":grant,"action":"hetu.novels.save_structure","input":{"expected":expected,"volumes":[volume],"chapters":[],"operation_key":"volumes"},"summary":"按原稿固定分卷","operation_key":"prepare-volumes"})).await;
    let execute = json!({"management_ref":grant,"proposal_id":proposal["data"]["proposal_id"],"proposal_sha256":proposal["data"]["proposal_sha256"],"import_authorization_ref":reference,"operation_key":"execute-volumes"});
    let result = client
        .tool("hetu_execute_management_operation", execute)
        .await;
    assert_eq!(result["status"], "succeeded", "{result}");
    let next = &result["data"]["result"];
    let batch = client.tool("hetu_prepare_management_operation",json!({"management_ref":grant,"action":"hetu.documents.import_batch","input":{"expected":{"revision":next["revision"],"sha256":next["sha256"]},"items":[{"title":"第1章 渡口","language_tag":"zh-CN","volume_id":volume["volume_id"],"source":{"format":"txt","profile":"source/1","inline_source":{"filename":"000001.txt","base64":STANDARD.encode(text),"sha256":sha}}}],"acknowledgement":"保留原稿，不定稿。","operation_key":"import-one"},"summary":"导入固定原稿","operation_key":"prepare-import-one"})).await;
    assert_eq!(batch["status"], "succeeded", "{batch}");
    let execute = json!({"management_ref":grant,"proposal_id":batch["data"]["proposal_id"],"proposal_sha256":batch["data"]["proposal_sha256"],"import_authorization_ref":reference,"operation_key":"execute-import-one"});
    let imported = client
        .tool("hetu_execute_management_operation", execute.clone())
        .await;
    assert_eq!(imported["status"], "succeeded", "{imported}");
    assert_eq!(
        imported,
        client
            .tool("hetu_execute_management_operation", execute)
            .await
    );
    let progress = client
        .tool(
            "hetu_get_import_authorization",
            json!({"management_ref":grant,"import_authorization_ref":reference}),
        )
        .await;
    assert_eq!(progress["data"]["state"], "complete");
    assert_eq!(progress["data"]["next_index"], 1);
    client.close().await;
}

#[tokio::test]
async fn stable_bootstrap_creates_new_work_and_first_task_without_gui_or_author_seed() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("从零接入");
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let input =
        json!({"brief":"雨夜旧站的第一张车票。","locale":"zh-CN","operation_key":"bootstrap"});
    let created = client.tool("hetu_begin_creation", input.clone()).await;
    assert_eq!(created["status"], "succeeded", "{created}");
    assert_eq!(created, client.tool("hetu_begin_creation", input).await);
    let start = &created["data"];
    let work = client.tool("hetu_create_novel_from_project", json!({"management_ref":start["management_ref"],"project_id":start["project"]["project_id"],"expected":{"revision":start["revision"],"sha256":start["sha256"]},"target_path":start["target_path"],"metadata":{"title":"末班车之后","author_name":"测试作者","synopsis":"未来的车票。","genre":"悬疑","language_tag":"zh-CN","status":"planning"},"operation_key":"create-novel"})).await;
    assert_eq!(work["status"], "succeeded", "{work}");
    let reference = &work["data"]["workspace_management_ref"];
    let works = client
        .tool("hetu_list_works", json!({"management_ref":reference}))
        .await;
    assert_eq!(works["status"], "succeeded", "{works}");
    let novel_ref = &works["data"]["works"][0]["work_ref"];
    let novel_canon = client
        .tool(
            "hetu_read_blueprint",
            json!({"management_ref":reference,"work_ref":novel_ref}),
        )
        .await;
    assert_eq!(novel_canon["status"], "succeeded", "{novel_canon}");
    let drama = client.tool("hetu_create_drama_project", json!({"management_ref":reference,"title":"末班车剧本","operation_key":"same-root-drama"})).await;
    assert_eq!(drama["status"], "succeeded", "{drama}");
    let drama_ref = json!({"workspace_id":novel_ref["workspace_id"],"kind":"drama","object_id":drama["data"]["project"]["project_id"]});
    let drama_canon = client
        .tool(
            "hetu_read_blueprint",
            json!({"management_ref":reference,"work_ref":drama_ref}),
        )
        .await;
    assert_eq!(drama_canon["status"], "succeeded", "{drama_canon}");
    assert_ne!(
        novel_canon["data"]["blueprint"]["blueprint_id"],
        drama_canon["data"]["blueprint"]["blueprint_id"]
    );
    let fixed = client
        .tool(
            "hetu_read_blueprint",
            json!({"management_ref":reference,"revision":1,"sha256":drama_canon["data"]["sha256"]}),
        )
        .await;
    assert_eq!(fixed["status"], "succeeded", "{fixed}");
    assert_eq!(fixed["data"]["blueprint"], drama_canon["data"]["blueprint"]);
    let wrong_owner = client.tool("hetu_read_blueprint", json!({"management_ref":reference,"work_ref":novel_ref,"revision":1,"sha256":drama_canon["data"]["sha256"]})).await;
    assert_eq!(wrong_owner["error"]["code"], "hetu.integrity_failure");
    assert_eq!(
        novel_canon,
        client
            .tool(
                "hetu_read_blueprint",
                json!({"management_ref":reference,"work_ref":novel_ref})
            )
            .await
    );
    let preview = client.tool("hetu_preview_creative_task", json!({"management_ref":reference,"scope_ref":reference["scope_ref"],"task_kind":"chapter_draft","brief":"写车站开场。","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN"})).await;
    assert_eq!(preview["status"], "succeeded", "{preview}");
    let mut prepared = preview["data"]["prepare_input"].clone();
    prepared["management_ref"] = reference.clone();
    prepared["operation_key"] = json!("first-task");
    let task = client.tool("hetu_prepare_creative_task", prepared).await;
    assert_eq!(task["status"], "succeeded", "{task}");
    let opened = client
        .tool(
            "hetu_open_collaboration_task",
            json!({"task_locator":task["data"]["task_locator"]}),
        )
        .await;
    assert_eq!(opened["status"], "succeeded", "{opened}");
    assert_eq!(
        opened["data"]["task_ref"]["sha256"],
        task["data"]["request_sha256"]
    );
    let tools = client.rpc("tools/list", json!({})).await;
    assert!(
        !tools["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| matches!(
                t["name"].as_str(),
                Some(
                    "hetu_adopt_draft" | "hetu_finalize_document" | "hetu_authorize_collaboration"
                )
            ))
    );
    client.close().await;
}

#[tokio::test]
async fn stable_original_drama_revises_fountain_and_resumes_without_adoption_or_gui() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("原创剧本接入");
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let tools = client.rpc("tools/list", json!({})).await;
    for name in [
        "hetu_begin_creation",
        "hetu_create_drama_from_project",
        "hetu_read_drama_episode",
        "hetu_save_working_copy",
    ] {
        assert!(
            tools["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == name),
            "{name}"
        );
    }
    let created = client.tool("hetu_begin_creation", json!({"brief":"雨夜渡口，两个人为最后一班船争执。","locale":"zh-CN","operation_key":"drama-begin"})).await;
    assert_eq!(created["status"], "succeeded", "{created}");
    let start = &created["data"];
    let saved = client.tool("hetu_save_creation_project", json!({"management_ref":start["management_ref"],"project_id":start["project"]["project_id"],"expected":{"revision":start["revision"],"sha256":start["sha256"]},"brief":"先写一集两场的原创剧本参考稿，不采纳。","selected_fields":{"title":{"value":"最后一班船","candidate_ref":null}},"work_profile":{"work_type":"drama","language_tag":"zh-CN","drama_mode":"original"},"operation_key":"drama-profile"})).await;
    assert_eq!(saved["status"], "succeeded", "{saved}");
    let work = client.tool("hetu_create_drama_from_project", json!({"management_ref":start["management_ref"],"project_id":start["project"]["project_id"],"expected":{"revision":saved["data"]["revision"],"sha256":saved["data"]["sha256"]},"target_path":start["target_path"],"profile":{"title":"最后一班船","description":"全剧方向：陌生人以各自的代价换来一次同行。","mode":"original","language_tag":"zh-CN"},"operation_key":"drama-create"})).await;
    assert_eq!(work["status"], "succeeded", "{work}");
    let grant = &work["data"]["workspace_management_ref"];
    let project_id = &work["data"]["created_workspace_ref"]["drama_project_id"];
    let before = client
        .tool(
            "hetu_read_drama_project",
            json!({"management_ref":grant,"project_id":project_id}),
        )
        .await;
    assert_eq!(before["status"], "succeeded", "{before}");
    let episode = client.tool("hetu_create_drama_episode", json!({"management_ref":grant,"project_ref":{"project_id":project_id,"revision":before["data"]["project"]["revision"],"sha256":before["data"]["sha256"]},"title":"第一集 留船","plan":"两场：渡口争船；候船亭交换秘密。收束为两人共同留下，而非独自逃离。","language_tag":"zh-CN","operation_key":"drama-episode"})).await;
    assert_eq!(episode["status"], "succeeded", "{episode}");
    let episode_id = &episode["data"]["episode"]["episode_id"];
    let reading = client
        .tool(
            "hetu_read_drama_episode",
            json!({"management_ref":grant,"episode_id":episode_id}),
        )
        .await;
    assert_eq!(reading["status"], "succeeded", "{reading}");
    let original_author = &reading["data"]["manuscript"]["author_ref"];
    let directory_before = client
        .tool(
            "hetu_read_drama_project",
            json!({"management_ref":grant,"project_id":project_id}),
        )
        .await;
    let preview = client.tool("hetu_preview_creative_task", json!({"management_ref":grant,"scope_ref":grant["scope_ref"],"task_kind":"drama_draft","brief":"按全剧方向与本集计划写两场Fountain参考稿：争船、交换秘密，结尾共同留下。","input_refs":[],"target_ref":original_author,"client_adapter":"codex","language_tag":"zh-CN"})).await;
    assert_eq!(preview["status"], "succeeded", "{preview}");
    let mut input = preview["data"]["prepare_input"].clone();
    input["management_ref"] = grant.clone();
    input["operation_key"] = json!("drama-task");
    let task = client.tool("hetu_prepare_creative_task", input).await;
    assert_eq!(task["status"], "succeeded", "{task}");
    let opened = client
        .tool(
            "hetu_open_collaboration_task",
            json!({"task_locator":task["data"]["task_locator"]}),
        )
        .await;
    assert_eq!(opened["status"], "succeeded", "{opened}");
    let r = &opened["data"]["task_ref"];
    let v1 = ".EXT. 渡口 - 夜\n\n林溪攥住缆绳。\n\n@林溪\n等我一分钟。\n\n.INT. 候船亭 - 夜\n\n陈舟把退票放在桌上。\n\n@陈舟\n这次一起留下。\n";
    let first = client.tool("hetu_create_working_copy", json!({"task_ref":r,"artifact_kind":"text","source_format":"fountain","title":"第一集参考稿","base_refs":[],"content":v1,"operation_key":"drama-v1"})).await;
    assert_eq!(first["status"], "succeeded", "{first}");
    let w1 = &first["data"]["working_copy_ref"];
    let feedback = client.tool("hetu_save_task_feedback", json!({"task_ref":r,"expected_feedback_head":null,"target_refs":[{"kind":"working_copy","working_copy_ref":w1}],"intent":"request_changes","public_comment":"Agent自查：共同留下的决定缺少行动代价，补上退票撕毁，保留两场与结尾。","selected_refs":[],"operation_key":"drama-feedback"})).await;
    assert_eq!(feedback["status"], "succeeded", "{feedback}");
    let f = &feedback["data"]["feedback_ref"];
    let v2 = v1.replace(
        "陈舟把退票放在桌上。",
        "陈舟把退票放在桌上，撕成两半。林溪松开缆绳，走进亭内。",
    );
    let revise_input = json!({"task_ref":r,"working_copy_id":w1["working_copy_id"],"expected":w1,"content":v2,"feedback_refs":[f],"operation_key":"drama-v2"});
    let revised = client
        .tool("hetu_save_working_copy", revise_input.clone())
        .await;
    assert_eq!(revised["status"], "succeeded", "{revised}");
    let mut conflict = revise_input.clone();
    conflict["operation_key"] = json!("drama-stale");
    assert_eq!(
        client.tool("hetu_save_working_copy", conflict).await["error"]["code"],
        "revision_conflict"
    );
    let submit_input = json!({"task_ref":r,"request_sha256":task["data"]["request_sha256"],"working_copy_refs":[revised["data"]["working_copy_ref"]],"feedback_refs":[f],"complete":true,"missing_items":[],"provenance":{"client":"stdio-test","skill_version":"drama-workflow"},"operation_key":"drama-submit"});
    let submitted = client
        .tool("hetu_submit_creative_result", submit_input.clone())
        .await;
    assert_eq!(submitted["status"], "succeeded", "{submitted}");
    client.close().await;

    let mut resumed = Client::start_stable(&directory);
    resumed.rpc("server/discover", json!({})).await;
    let reopened = resumed
        .tool(
            "hetu_open_collaboration_task",
            json!({"task_locator":task["data"]["task_locator"]}),
        )
        .await;
    assert_eq!(reopened["status"], "succeeded", "{reopened}");
    assert_eq!(reopened["data"]["task_ref"], *r);
    let recovered = resumed
        .tool(
            "hetu_read_task_operation",
            json!({"task_ref":r,"action":"hetu.working_copies.save","key":"drama-v2"}),
        )
        .await;
    assert_eq!(recovered["status"], "succeeded", "{recovered}");
    assert_eq!(
        recovered["data"]["original_result"]["data"]["working_copy_ref"],
        revised["data"]["working_copy_ref"]
    );
    assert_eq!(
        recovered["data"]["original_result"]["data"]["revision"],
        revised["data"]["revision"]
    );
    assert_eq!(
        submitted,
        resumed
            .tool("hetu_submit_creative_result", submit_input)
            .await
    );
    let old = resumed
        .tool(
            "hetu_read_working_copy",
            json!({"task_ref":r,"working_copy_ref":w1}),
        )
        .await;
    assert_eq!(old["data"]["revision"]["content"], v1);
    let new = resumed
        .tool(
            "hetu_read_working_copy",
            json!({"task_ref":r,"working_copy_ref":revised["data"]["working_copy_ref"]}),
        )
        .await;
    assert_eq!(new["data"]["revision"]["content"], v2);
    let final_reading = resumed
        .tool(
            "hetu_read_drama_episode",
            json!({"management_ref":grant,"episode_id":episode_id}),
        )
        .await;
    let manuscript = &final_reading["data"]["manuscript"];
    assert_eq!(manuscript["author_state"], "empty");
    assert_eq!(manuscript["author_ref"], *original_author);
    assert_eq!(manuscript["references"].as_array().unwrap().len(), 1);
    assert_eq!(manuscript["references"][0]["kind"], "submitted");
    assert_eq!(
        manuscript["references"][0]["working_copy_ref"],
        revised["data"]["working_copy_ref"]
    );
    assert_eq!(manuscript["references"][0]["source_format"], "fountain");
    let final_project = resumed
        .tool(
            "hetu_read_drama_project",
            json!({"management_ref":grant,"project_id":project_id}),
        )
        .await;
    assert_eq!(
        final_project["data"]["project"],
        directory_before["data"]["project"]
    );
    let works = resumed
        .tool("hetu_list_works", json!({"management_ref":grant}))
        .await;
    assert_eq!(works["status"], "succeeded", "{works}");
    assert_eq!(works["data"]["works"].as_array().unwrap().len(), 1);
    assert_eq!(works["data"]["works"][0]["work_ref"]["kind"], "drama");
    resumed.close().await;
}

#[tokio::test]
async fn stable_video_bootstrap_and_episode_resume_without_upstream_or_gui() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("独立视频接入");
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let tools = client.rpc("tools/list", json!({})).await;
    for name in [
        "hetu_create_video_from_project",
        "hetu_list_works",
        "hetu_create_video_episode",
        "hetu_read_video_episode",
    ] {
        assert!(
            tools["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == name)
        );
    }
    let start = client.tool("hetu_begin_creation", json!({"brief":"旧站视频，不创建小说或剧本。","locale":"zh-CN","operation_key":"start-video"})).await;
    assert_eq!(start["status"], "succeeded", "{start}");
    let start = &start["data"];
    let saved = client.tool("hetu_save_creation_project", json!({"management_ref":start["management_ref"],"project_id":start["project"]["project_id"],
        "expected":{"revision":start["revision"],"sha256":start["sha256"]},"brief":"独立视频。","selected_fields":{},
        "work_profile":{"work_type":"video","language_tag":"zh-CN","drama_mode":null},"operation_key":"video-profile"})).await;
    assert_eq!(saved["status"], "succeeded", "{saved}");
    let create = json!({"management_ref":start["management_ref"],"project_id":start["project"]["project_id"],
        "expected":{"revision":saved["data"]["revision"],"sha256":saved["data"]["sha256"]},
        "profile":{"title":"旧站","brief":"先听见车轮声。","language_tag":"zh-CN"},"target_path":start["target_path"],"operation_key":"create-video"});
    let created = client
        .tool("hetu_create_video_from_project", create.clone())
        .await;
    assert_eq!(created["status"], "succeeded", "{created}");
    let data = &created["data"];
    let reference = data["workspace_management_ref"].clone();
    let video = &data["video_project"];
    let list = client
        .tool("hetu_list_works", json!({"management_ref":reference}))
        .await;
    assert_eq!(list["status"], "succeeded", "{list}");
    assert_eq!(list["data"]["works"].as_array().unwrap().len(), 1);
    assert_eq!(list["data"]["works"][0]["work_ref"], video["work_ref"]);
    let episode_input = json!({"management_ref":reference,"project_ref":{"video_project_id":video["project"]["video_project_id"],
        "revision":video["project"]["revision"],"sha256":video["sha256"]},"title":"第一集","brief":"末班车经过旧站。","operation_key":"episode"});
    let episode = client
        .tool("hetu_create_video_episode", episode_input.clone())
        .await;
    assert_eq!(episode["status"], "succeeded", "{episode}");
    let read = client.tool("hetu_read_video_episode", json!({"management_ref":reference,"video_episode_id":episode["data"]["episode"]["video_episode_id"]})).await;
    assert_eq!(read["status"], "succeeded", "{read}");
    assert_eq!(read["data"]["episode"], episode["data"]["episode"]);
    let novel = client
        .tool("hetu_get_novel", json!({"management_ref":reference}))
        .await;
    assert_eq!(novel["status"], "succeeded", "{novel}");
    assert_eq!(novel["data"]["initialized"], false);
    let drama = client
        .tool(
            "hetu_list_drama_projects",
            json!({"management_ref":reference}),
        )
        .await;
    assert_eq!(drama["status"], "succeeded", "{drama}");
    assert_eq!(drama["data"]["projects"], json!([]));
    client.close().await;

    // 新服务进程保持同一范围与原键，不重复建立项目或分集。
    let mut resumed = Client::start_stable(&directory);
    resumed.rpc("server/discover", json!({})).await;
    assert_eq!(
        resumed.tool("hetu_create_video_from_project", create).await,
        created
    );
    assert_eq!(
        resumed
            .tool("hetu_create_video_episode", episode_input)
            .await,
        episode
    );
    resumed.close().await;
}

#[tokio::test]
async fn stable_video_episode_changes_use_exact_scope_fixed_decision_and_original_receipt() {
    let (root, author) = setup();
    let p = call(
        &author,
        "video.projects.create",
        json!({"title":"渡口制作","brief":"两集短剧","language_tag":"zh-CN","operation_key":"video-plan"}),
    );
    assert_eq!(p["status"], "succeeded", "{p}");
    let project_id = &p["data"]["project"]["video_project_id"];
    let project_ref = |value: &Value| json!({"video_project_id":value["project"]["video_project_id"],"revision":value["project"]["revision"],"sha256":value["sha256"]});
    let a = call(
        &author,
        "video.episodes.create",
        json!({"project_ref":project_ref(&p["data"]),"title":"第一集","brief":"争船","operation_key":"first"}),
    );
    assert_eq!(a["status"], "succeeded", "{a}");
    let b = call(
        &author,
        "video.episodes.create",
        json!({"project_ref":project_ref(&a["data"]),"title":"第二集","brief":"离岸","operation_key":"second"}),
    );
    assert_eq!(b["status"], "succeeded", "{b}");
    let foreign = call(
        &author,
        "video.projects.create",
        json!({"title":"另一个视频","brief":"不可借授权管理","language_tag":"zh-CN","operation_key":"foreign"}),
    );
    assert_eq!(foreign["status"], "succeeded", "{foreign}");
    let directory = root.path().join("视频精确范围");
    let grant = call(
        &author,
        "collaboration.authorize_workspace",
        json!({"client_adapter":"codex","collaboration_path":directory,"work_ref":p["data"]["work_ref"],"operation_key":"video-grant"}),
    );
    assert_eq!(grant["status"], "succeeded", "{grant}");
    let grant = &grant["data"]["management_ref"];
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    for action in ["hetu.video.episodes.update", "hetu.video.episodes.reorder"] {
        let catalog = client
            .tool(
                "hetu_list_management_actions",
                json!({"management_ref":grant,"action":action}),
            )
            .await;
        assert_eq!(catalog["status"], "succeeded", "{catalog}");
        assert!(
            catalog["data"]["actions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|a| a["name"] == action)
        );
    }
    let read_input =
        json!({"management_ref":grant,"video_episode_id":a["data"]["episode"]["video_episode_id"]});
    let before = client
        .tool("hetu_read_video_episode", read_input.clone())
        .await;
    assert_eq!(before["status"], "succeeded", "{before}");
    let update = json!({"project_ref":before["data"]["project_ref"],"video_episode_id":a["data"]["episode"]["video_episode_id"],"expected":{"revision":before["data"]["episode"]["revision"],"sha256":before["data"]["sha256"]},"title":"等待汽笛","brief":"先听见脚步，再切门口；保留已选片段。","archived":false,"operation_key":"video-update"});
    let prepared = client.tool("hetu_prepare_management_operation", json!({"management_ref":grant,"action":"hetu.video.episodes.update","input":update,"summary":"更新第一集制作说明","operation_key":"prepare-video-update"})).await;
    assert_eq!(prepared["status"], "succeeded", "{prepared}");
    let fixed = &prepared["data"];
    let execute = json!({"management_ref":grant,"proposal_id":fixed["proposal_id"],"proposal_sha256":fixed["proposal_sha256"],"operation_key":"execute-video-update"});
    assert_eq!(
        client
            .tool("hetu_execute_management_operation", execute.clone())
            .await["error"]["code"],
        "hetu.author_confirmation_required"
    );
    let approved = client.tool("hetu_record_management_decision", json!({"management_ref":grant,"proposal_id":fixed["proposal_id"],"proposal_sha256":fixed["proposal_sha256"],"expected_state_revision":fixed["state_revision"],"decision":"approve","authorization_note":"隔离验收中的测试作者明确决定更新第一集制作说明。","operation_key":"decide-video-update"})).await;
    assert_eq!(approved["status"], "succeeded", "{approved}");
    assert_eq!(
        client
            .tool("hetu_read_video_episode", read_input.clone())
            .await,
        before
    );
    let executed = client
        .tool("hetu_execute_management_operation", execute.clone())
        .await;
    assert_eq!(executed["status"], "succeeded", "{executed}");
    let after = client
        .tool("hetu_read_video_episode", read_input.clone())
        .await;
    assert_eq!(after["data"]["episode"]["title"], "等待汽笛");
    assert_eq!(after["data"]["episode"]["revision"], 2);
    let mut wrong = update.clone();
    wrong["project_ref"] = project_ref(&foreign["data"]);
    wrong["operation_key"] = json!("wrong-scope");
    let denied = client.tool("hetu_prepare_management_operation", json!({"management_ref":grant,"action":"hetu.video.episodes.update","input":wrong,"summary":"不能管理其他视频","operation_key":"prepare-foreign"})).await;
    assert_eq!(denied["error"]["code"], "forbidden");
    let reorder = client.tool("hetu_prepare_management_operation", json!({"management_ref":grant,"action":"hetu.video.episodes.reorder","input":{"project_ref":after["data"]["project_ref"],"episode_refs":[b["data"]["episode"]["video_episode_id"],a["data"]["episode"]["video_episode_id"]],"operation_key":"video-reorder"},"summary":"第二集移到前面","operation_key":"prepare-video-reorder"})).await;
    assert_eq!(reorder["status"], "succeeded", "{reorder}");
    let fixed = &reorder["data"];
    let approved = client.tool("hetu_record_management_decision", json!({"management_ref":grant,"proposal_id":fixed["proposal_id"],"proposal_sha256":fixed["proposal_sha256"],"expected_state_revision":fixed["state_revision"],"decision":"approve","authorization_note":"测试作者明确决定重排两集目录。","operation_key":"decide-video-reorder"})).await;
    assert_eq!(approved["status"], "succeeded", "{approved}");
    let reorder_execute = json!({"management_ref":grant,"proposal_id":fixed["proposal_id"],"proposal_sha256":fixed["proposal_sha256"],"operation_key":"execute-video-reorder"});
    let ordered = client
        .tool("hetu_execute_management_operation", reorder_execute.clone())
        .await;
    assert_eq!(ordered["status"], "succeeded", "{ordered}");
    client.close().await;
    let mut resumed = Client::start_stable(&directory);
    resumed.rpc("server/discover", json!({})).await;
    assert_eq!(
        resumed
            .tool("hetu_execute_management_operation", execute)
            .await,
        executed
    );
    assert_eq!(
        resumed
            .tool("hetu_execute_management_operation", reorder_execute)
            .await,
        ordered
    );
    let current = resumed.tool("hetu_read_video_episode", read_input).await;
    assert_eq!(current["data"]["episode"], after["data"]["episode"]);
    assert_eq!(current["data"]["episode_number"], 2);
    let history = resumed.tool("hetu_read_video_episode", json!({"management_ref":grant,"video_episode_id":a["data"]["episode"]["video_episode_id"],"revision":1})).await;
    assert_eq!(history["data"]["episode"], a["data"]["episode"]);
    assert_eq!(history["data"]["is_head"], false);
    let read_project = resumed
        .tool(
            "hetu_read_video_project",
            json!({"management_ref":grant,"video_project_id":project_id}),
        )
        .await;
    assert_eq!(read_project["status"], "succeeded", "{read_project}");
    assert_eq!(
        read_project["data"]["episodes"][0]["episode"]["video_episode_id"],
        b["data"]["episode"]["video_episode_id"]
    );
    resumed.close().await;
}

fn binary() -> std::ffi::OsString {
    std::env::var_os("HETU_MCP_TEST_BINARY")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_hetu-mcp").into())
}
fn meta() -> Value {
    json!({"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"hetu-stdio-contract-test","version":"1"}})
}

#[tokio::test]
async fn stable_links_trace_passages_scenes_and_media_across_three_workspaces() {
    let root = tempfile::tempdir().unwrap();
    let source_path = root.path().join("原著");
    let target_path = root.path().join("改编");
    let directory = root.path().join("授权");
    let open = |path: &Path, title| {
        Kernel::open(json!({"workspace_path":path,"mode":"author",
            "create":{"title":title,"locale":"zh-CN","operation_key":"init"}})).unwrap()
    };
    let source_kernel = open(&source_path, "原著旧版");
    let target_kernel = open(&target_path, "目标工作区");
    let video_kernel = open(&root.path().join("视频"), "视频工作区");
    let author = |kernel: &Kernel, name, input| {
        let response = kernel.request(json!({"action":format!("hetu.{name}"),"contract_revision":"1","input":input}));
        assert_eq!(response["status"], "succeeded", "{response}");
        response["data"].clone()
    };
    let chapter = author(&source_kernel, "documents.create", json!({
        "kind":"novel_chapter","title":"渡口","source_format":"markdown",
        "content":"灯塔亮了🌿。","operation_key":"chapter",
    }));
    let chapter_ref = json!({"document_id":chapter["revision"]["document_id"],
        "revision_id":chapter["revision"]["revision_id"],"sha256":chapter["revision"]["sha256"]});
    let source = author(&source_kernel, "works.list", json!({}))["works"][0]["fixed_ref"].clone();
    let blueprint = author(&source_kernel, "blueprints.get", json!({"work_ref":source["work_ref"]}));
    let place = "location_22222222-2222-4222-8222-222222222222";
    let homonym = "location_33333333-3333-4333-8333-333333333333";
    let canon = author(&source_kernel, "blueprints.save", json!({
        "work_ref":source["work_ref"],"expected":blueprint["binding"]["blueprint_ref"],
        "typed_changes":[{"type":"upsert_location","entity":{"location_id":place,"name":"灯塔",
            "aliases":[],"interior_exterior":"exterior","description":"","archived":false}},
            {"type":"upsert_location","entity":{"location_id":homonym,"name":"灯塔",
            "aliases":[],"interior_exterior":"exterior","description":"另一处同名地点","archived":false}}],
        "operation_key":"canon"
    }));
    let canon_ref = json!({"work_ref":source["work_ref"],"kind":"location","entity_id":place,
        "blueprint_id":blueprint["binding"]["blueprint_ref"]["blueprint_id"],
        "blueprint_revision":canon["revision"],"blueprint_sha256":canon["sha256"]});
    let resource = author(&source_kernel, "resources.create", json!({
        "work_ref":source["work_ref"],"title":"灯塔考据","category":"research","body":"渡口边的灯塔。",
        "tags":[],"source_notes":"","project_id":null,"entity_refs":[canon_ref],"operation_key":"resource",
    }));
    let usage = author(&source_kernel, "resource_usages.save", json!({
        "resource_ref":{"resource_id":resource["resource"]["resource_id"],"revision":resource["resource"]["revision"],"sha256":resource["sha256"]},
        "target_ref":{"document_id":chapter_ref["document_id"],"revision_id":chapter_ref["revision_id"],
            "byte_start":0,"byte_end":"灯塔".len(),"quote":"灯塔"},"role":"核对位置","archived":false,"operation_key":"usage",
    }));
    let drama = author(&target_kernel, "drama.projects.create", json!({"title":"改编","operation_key":"drama"}));
    let work = json!({"workspace_id":target_kernel.scope(),"kind":"drama","object_id":drama["project"]["project_id"]});
    let episode = author(&target_kernel, "drama.episodes.create", json!({
        "project_ref":{"project_id":drama["project"]["project_id"],"revision":drama["project"]["revision"],"sha256":drama["sha256"]},
        "title":"渡口场次","language_tag":"zh-CN","operation_key":"episode",
    }));
    let script_id = &episode["document"]["document_id"];
    let scene_body = "EXT. 灯塔 - 夜\n\n灯照亮了渡口。\n\n";
    let candidate_body = "INT. 船舱 - 黎明\n\n上岸的人吹熄了灯🌿。";
    author(&target_kernel, "documents.save", json!({"document_id":script_id,
        "base_revision_id":episode["document"]["current_revision_id"],"content":format!("{scene_body}{candidate_body}"),
        "source_format":"fountain","operation_key":"script"}));
    let scenes = author(&target_kernel, "documents.scene_index", json!({"work_ref":work,"document_id":script_id}));
    let scene = &scenes["scenes"][0];
    let candidate_scene = &scenes["scenes"][1];
    let video = author(&video_kernel, "video.projects.create", json!({
        "title":"渡口成片","brief":"","language_tag":"zh-CN","operation_key":"video",
    }));
    let video_work = &video["work_ref"];
    let video_episode = author(&video_kernel, "video.episodes.create", json!({
        "project_ref":{"video_project_id":video["project"]["video_project_id"],
            "revision":video["project"]["revision"],"sha256":video["sha256"]},
        "title":"渡口","brief":"","operation_key":"video-episode",
    }));
    let asset_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../desktop/tests/fixtures/preview.mp4");
    let scanned = author(&video_kernel, "assets.inspect", json!({"file_path":asset_path}));
    let asset = author(&video_kernel, "assets.import", json!({
        "file_path":asset_path,"expected_file":{"sha256":scanned["sha256"],"size_bytes":scanned["size_bytes"]},
        "work_ref":video_work,"title":"渡口源片","source":{"source_type":"author_supplied","creator_statement":"隔离验收"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"隔离验收","operation_key":"media-asset",
    }));
    let media_input = json!({
        "work_ref":video_work,"video_episode_id":video_episode["episode"]["video_episode_id"],"title":"渡口源片",
        "asset_ref":{"asset_id":asset["asset"]["asset_id"],"revision":asset["asset"]["revision"],"sha256":asset["sha256"]},
        "purpose":"clip","stream_index":0,"time_base":{"numerator":1,"denominator":1000},"duration_ticks":4000,
        "script_scene":{"work_ref":work,"document_ref":scene["document_ref"],"range":scene["range"]},"operation_key":"media",
    });
    let span = json!({"byte_start":0,"byte_end":"灯塔亮了🌿".len()});
    let passages = json!([{"source":{"document_ref":chapter_ref,"range":span},
        "scene":{"document_ref":scene["document_ref"],"range":scene["range"]}}]);
    let target = author(&target_kernel, "works.get", json!({"work_ref":work}))["summary"]["fixed_ref"].clone();
    let video_fixed = author(&video_kernel, "works.get", json!({"work_ref":video_work}))["summary"]["fixed_ref"].clone();
    let grant = |kernel: &Kernel, reference: &Value, key| author(kernel, "collaboration.authorize_workspace", json!({
        "work_ref":reference,"client_adapter":"codex","collaboration_path":directory,"operation_key":key
    }))["management_ref"].clone();
    let source_grant = grant(&source_kernel, &source["work_ref"], "source");
    let target_grant = grant(&target_kernel, &work, "target");
    let video_grant = grant(&video_kernel, video_work, "video");
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let discover_targets = |video_work: &Value, video_grant: &Value| json!({
        "action":"hetu.work_changes.baseline",
        "input":{"management_ref":source_grant,"related_management_refs":[target_grant,video_grant],
            "work_ref":source["work_ref"],"selection":{"document_ids":[chapter_ref["document_id"]],
                "include_impact_scene_details":true,"include_impact_plugin_details":true,
                "impact":[{"document_ref":chapter_ref,"byte_start":0,"byte_end":span["byte_end"],
                    "registered_targets":{"drama_work_ref":work,"video_work_ref":video_work},
                    "discover_plugin_objects":true}]}}
    });
    let discovery = discover_targets(video_work, &video_grant);
    let read_discovered_state = |baseline: &Value| json!({
        "action":"hetu.work_changes.state",
        "input":{"management_ref":source_grant,"related_management_refs":[target_grant,video_grant],
            "work_ref":source["work_ref"],"baseline":baseline["data"]["baseline"]}
    });
    let missing_adaptation = client.tool("hetu_call_action", discovery.clone()).await;
    let missing_path = &missing_adaptation["data"]["impact"][0];
    assert_eq!(missing_path["status"], "no_adaptation_link", "{missing_adaptation}");
    assert_eq!(missing_path["registered_targets"]["production_status"], "not_checked");
    let mut missing_video_grant = discovery.clone();
    missing_video_grant["input"]["related_management_refs"] = json!([target_grant]);
    assert_eq!(client.tool("hetu_call_action", missing_video_grant).await["error"]["code"], "forbidden");
    let mut missing_drama_grant = discovery.clone();
    missing_drama_grant["input"]["related_management_refs"] = json!([video_grant]);
    assert_eq!(client.tool("hetu_call_action", missing_drama_grant).await["error"]["code"], "forbidden");
    let video_prepare = |action, input, key| json!({"management_ref":video_grant,"related_management_ref":target_grant,
        "action":action,"input":input,"summary":"固定制作依据","operation_key":key});
    let video_execute = |proposal: &Value, key| json!({"management_ref":video_grant,
        "proposal_id":proposal["data"]["proposal_id"],"proposal_sha256":proposal["data"]["proposal_sha256"],
        "operation_key":key});
    let approve_video = |proposal: &Value, key| {
        assert_eq!(proposal["status"], "succeeded", "{proposal}");
        author(&video_kernel, "agent_operations.decide", json!({
            "proposal_id":proposal["data"]["proposal_id"],"proposal_sha256":proposal["data"]["proposal_sha256"],
            "expected_state_revision":proposal["data"]["state_revision"],"decision":"approve","operation_key":key
        }));
    };
    let production = client.tool("hetu_prepare_management_operation", video_prepare("hetu.work_links.create",
        json!({"relation":"production","source_ref":target,"target_ref":video_fixed,
            "operation_key":"production"}), "prepare-production")).await;
    approve_video(&production, "approve-production");
    let production = client.tool("hetu_execute_management_operation", video_execute(&production, "execute-production")).await;
    assert_eq!(production["status"], "succeeded", "{production}");
    let production = &production["data"]["result"];
    let prepare_media = video_prepare("hetu.video.media.save", media_input.clone(), "prepare-scene-media");
    let mut missing = prepare_media.clone();
    missing.as_object_mut().unwrap().remove("related_management_ref");
    assert_eq!(client.tool("hetu_prepare_management_operation", missing).await["error"]["code"], "forbidden");
    let mut wrong = prepare_media.clone();
    wrong["related_management_ref"] = source_grant.clone();
    assert_eq!(client.tool("hetu_prepare_management_operation", wrong).await["error"]["code"], "forbidden");
    let mut bad = prepare_media.clone();
    bad["input"]["script_scene"]["range"]["byte_end"] = json!(2);
    assert_eq!(client.tool("hetu_prepare_management_operation", bad).await["error"]["code"], "hetu.invalid_source_ref");
    let media_plan = client.tool("hetu_prepare_management_operation", prepare_media.clone()).await;
    assert_eq!(client.tool("hetu_prepare_management_operation", prepare_media).await, media_plan);
    approve_video(&media_plan, "approve-media");
    let media_execution = video_execute(&media_plan, "execute-scene-media");
    let media_result = client.tool("hetu_execute_management_operation", media_execution.clone()).await;
    assert_eq!(media_result["status"], "succeeded", "{media_result}");
    assert!(!media_result.to_string().contains(target_grant["grant_id"].as_str().unwrap()));
    let media = &media_result["data"]["result"];
    let scoped_media = client.tool("hetu_call_action", json!({"action":"hetu.video.media.get","input":{
        "management_ref":video_grant,"work_ref":video_work,"media_ref":media["media_ref"]
    }})).await;
    assert_eq!(scoped_media["status"], "succeeded", "{scoped_media}");
    assert!(scoped_media["data"]["media"].get("script_scene").is_none());
    let recut_asset = author(&video_kernel, "assets.import", json!({
        "file_path":asset_path,"expected_file":{"sha256":scanned["sha256"],"size_bytes":scanned["size_bytes"]},
        "work_ref":video_work,"title":"渡口续剪","source":{"source_type":"author_supplied","creator_statement":"隔离验收"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"隔离验收","operation_key":"recut-asset",
    }));
    let mut recut_input = media_input.clone();
    recut_input.as_object_mut().unwrap().remove("script_scene");
    recut_input["asset_ref"] = json!({"asset_id":recut_asset["asset"]["asset_id"],
        "revision":recut_asset["asset"]["revision"],"sha256":recut_asset["sha256"]});
    recut_input["title"] = json!("保留渡口区间");
    recut_input["operation_key"] = json!("recut");
    recut_input["clip_mappings"] = json!([{
        "source_media_ref":media["media_ref"],"source_range":{"start_tick":100,"end_tick":500},
        "output_range":{"start_tick":200,"end_tick":600}
    }]);
    let recut = author(&video_kernel, "video.media.save", recut_input);
    let plugin_owner = "org.hetu.impact-studio";
    let mut asset_source = media_input["asset_ref"].clone();
    asset_source["kind"] = json!("asset");
    asset_source["work_ref"] = video_work.clone();
    let save_edit = json!({
        "context":{"plugin_id":plugin_owner,"package_sha256":"a".repeat(64),"work_ref":video_work,
            "types":[{"kind":"edit","schema_version":"1","schema":{"type":"object"}}]},
        "request":{"action":"hetu.extensions.objects.save","contract_revision":"1",
            "input":{"work_ref":video_work,"kind":"edit","title":"渡口剪辑工程","schema_version":"1",
                "content":{"clips":[{"title":"原场次片段","start_tick":100,"end_tick":500}]},
                "expected_revision":0,"expected_sha256":"","operation_key":"fixed-edit","source_refs":[asset_source]}}
    });
    let project = video_kernel.open_plugin_request(save_edit.clone());
    assert_eq!(project["status"], "succeeded", "{project}");
    let mut unmapped_edit = save_edit.clone();
    let other = &mut unmapped_edit["request"]["input"];
    other["title"] = json!("未关联制作工程");
    other["content"] = json!({"clip_title":"未匹配工程内容"});
    other["operation_key"] = json!("unmapped-edit");
    other["source_refs"] = json!([]);
    let unmapped_edit = video_kernel.open_plugin_request(unmapped_edit);
    assert_eq!(unmapped_edit["status"], "succeeded", "{unmapped_edit}");
    let prepare = |action, input, key| json!({"management_ref":target_grant,"related_management_ref":source_grant,
        "action":action,"input":input,"summary":"固定改编依据","operation_key":key});
    let mut create = prepare("hetu.work_links.create", json!({"source_ref":source,"target_ref":target,
        "relation":"adaptation","passage_mappings":passages,"canon_mappings":[{"entity_ref":canon_ref,
            "scene":{"document_ref":scene["document_ref"],"range":scene["range"]}}],"operation_key":"create"}), "prepare");
    let mut wrong = create.clone();
    wrong["related_management_ref"] = target_grant.clone();
    assert_eq!(client.tool("hetu_prepare_management_operation", wrong).await["error"]["code"], "forbidden");
    let mut bad_hash = create.clone();
    bad_hash["input"]["source_ref"]["sha256"] = json!("0".repeat(64));
    assert_eq!(client.tool("hetu_prepare_management_operation", bad_hash).await["error"]["code"], "hetu.stale_evidence");
    let mut bad_range = create.clone();
    bad_range["input"]["passage_mappings"][0]["source"]["range"]["byte_end"] = json!(2);
    assert_eq!(client.tool("hetu_prepare_management_operation", bad_range).await["error"]["code"], "invalid_range");
    let mut bad_scene = create.clone();
    bad_scene["input"]["passage_mappings"][0]["scene"]["range"]["byte_end"] = json!(2);
    assert_eq!(client.tool("hetu_prepare_management_operation", bad_scene).await["error"]["code"], "hetu.invalid_source_ref");
    let mut bad = create.clone();
    bad["input"]["canon_mappings"][0]["entity_ref"]["blueprint_sha256"] = json!("0".repeat(64));
    assert_eq!(client.tool("hetu_prepare_management_operation", bad).await["error"]["code"], "hetu.stale_evidence");
    let mut bad = create.clone();
    bad["input"]["canon_mappings"][0]["entity_ref"]["work_ref"] = work.clone();
    assert_eq!(client.tool("hetu_prepare_management_operation", bad).await["error"]["code"], "forbidden");
    let mut bad = create.clone();
    bad["input"]["canon_mappings"][0]["scene"]["range"]["byte_end"] = json!(2);
    assert_eq!(client.tool("hetu_prepare_management_operation", bad).await["error"]["code"], "hetu.invalid_source_ref");
    let created = client.tool("hetu_prepare_management_operation", create.clone()).await;
    assert_eq!(created["status"], "succeeded", "{created}");
    assert_eq!(client.tool("hetu_prepare_management_operation", create.clone()).await, created);
    assert!(!created.to_string().contains(source_grant["grant_id"].as_str().unwrap()));
    assert!(!created.to_string().contains(source_path.to_str().unwrap()));
    let execute = |proposal: &Value, key| json!({"management_ref":target_grant,"proposal_id":proposal["data"]["proposal_id"],
        "proposal_sha256":proposal["data"]["proposal_sha256"],"operation_key":key});
    let approve = |proposal: &Value, key| author(&target_kernel, "agent_operations.decide", json!({
        "proposal_id":proposal["data"]["proposal_id"],"proposal_sha256":proposal["data"]["proposal_sha256"],
        "expected_state_revision":proposal["data"]["state_revision"],"decision":"approve","operation_key":key
    }));
    approve(&created, "approve");
    let committed = client.tool("hetu_execute_management_operation", execute(&created, "execute")).await;
    assert_eq!(committed["status"], "succeeded", "{committed}");
    let link = &committed["data"]["result"];
    let link_ref = |link: &Value| json!({"link_id":link["link"]["link_id"],"revision":link["link"]["revision"],"sha256":link["sha256"]});
    let read = json!({"management_ref":target_grant,"related_management_ref":source_grant,
        "work_ref":work,"link_id":link["link"]["link_id"],"revision":1});
    let related = client.tool("hetu_read_work_link", read.clone()).await;
    assert_eq!(related["data"]["related_work"]["summary"]["fixed_ref"], source, "{related}");
    assert_eq!(related["data"]["passage_evidence"][0]["quote"], "灯塔亮了🌿");
    let mut only_target = read.clone();
    only_target.as_object_mut().unwrap().remove("related_management_ref");
    let scoped = client.tool("hetu_read_work_link", only_target).await;
    assert_eq!(scoped["data"]["related_status"], "requires_authorization");
    assert!(scoped["data"]["related_work"].is_null());
    assert!(scoped["data"]["passage_evidence"].is_null());
    let impact_input = json!({"management_ref":source_grant,"related_management_refs":[target_grant],
        "work_ref":source["work_ref"],"selection":{"document_ids":[chapter_ref["document_id"]],
            "impact":[{"document_ref":chapter_ref,"byte_start":0,"byte_end":span["byte_end"],
                "adaptation_link_id":link["link"]["link_id"]}]}});
    let action = |name, input| json!({"action":name,"input":input});
    let candidate = json!({"work_ref":work,"document_ref":candidate_scene["document_ref"],
        "range":candidate_scene["range"],"reason":"两处熄灯情节可能呼应。"});
    let mut candidate_input = impact_input.clone();
    candidate_input["selection"]["impact"][0].as_object_mut().unwrap().remove("adaptation_link_id");
    candidate_input["selection"]["impact"][0]["scene_candidates"] = json!([candidate]);
    let candidate_only = client.tool("hetu_call_action", action("hetu.work_changes.baseline", candidate_input.clone())).await;
    let candidate_path = &candidate_only["data"]["impact"][0];
    assert_eq!(candidate_path["status"], "candidate_review", "{candidate_only}");
    assert_eq!(candidate_path["scripts"], json!([]));
    assert_eq!(candidate_path["media"], json!([]));
    assert_eq!(candidate_path["scene_candidates"][0]["scene"]["range"], candidate_scene["range"]);
    for (field, value, code) in [
        ("range", json!({"byte_start":0,"byte_end":2}), "hetu.invalid_source_ref"),
        ("work_ref", video_work.clone(), "forbidden"),
        ("reason", json!("　 "), "invalid_input"),
    ] {
        let mut bad = candidate_input.clone();
        bad["selection"]["impact"][0]["scene_candidates"][0][field] = value;
        assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", bad)).await["error"]["code"], code);
    }
    let mut missing = candidate_input;
    missing.as_object_mut().unwrap().remove("related_management_refs");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", missing)).await["error"]["code"], "forbidden");
    let mut impact_input = impact_input;
    impact_input["selection"]["impact"][0]["scene_candidates"] = json!([candidate]);
    let mut production_input = impact_input.clone();
    production_input["related_management_refs"] = json!([target_grant, video_grant]);
    let adaptations = client.tool("hetu_read_work_links", json!({
        "management_ref":source_grant,"related_management_refs":[video_grant,target_grant],
        "work_ref":source["work_ref"]
    })).await;
    assert_eq!(adaptations["status"], "succeeded", "{adaptations}");
    assert_eq!(adaptations["data"]["links"].as_array().unwrap().len(), 1);
    assert_eq!(adaptations["data"]["links"][0]["link"]["relation"], "adaptation");
    assert_eq!(adaptations["data"]["links"][0]["link"]["target_ref"]["work_ref"], work);
    let productions = client.tool("hetu_read_work_links", json!({
        "management_ref":target_grant,"related_management_refs":[video_grant],
        "work_ref":work
    })).await;
    assert_eq!(productions["status"], "succeeded", "{productions}");
    assert_eq!(productions["data"]["links"].as_array().unwrap().len(), 1);
    assert_eq!(productions["data"]["links"][0]["link"]["relation"], "production");
    assert_eq!(productions["data"]["links"][0]["link"]["target_ref"]["work_ref"], video_work.clone());
    production_input["selection"]["impact"][0]["adaptation_link_id"] =
        adaptations["data"]["links"][0]["link"]["link_id"].clone();
    production_input["selection"]["impact"][0]["production"] =
        json!({"link_id":productions["data"]["links"][0]["link"]["link_id"]});
    let forward = client.tool("hetu_call_action", action("hetu.work_changes.baseline", production_input.clone())).await;
    assert_eq!(forward["data"]["impact"][0]["media"][0]["media_ref"], media["media_ref"], "{forward}");
    assert_eq!(forward["data"]["impact"][0]["media"][0]["status"], "registered");
    let stale = client.tool("hetu_call_action", read_discovered_state(&missing_adaptation)).await;
    assert_eq!(stale["error"]["code"], "revision_conflict", "{stale}");
    let discovered = client.tool("hetu_call_action", discovery.clone()).await;
    let path = &discovered["data"]["impact"][0];
    let explicit = &forward["data"]["impact"][0];
    for field in ["adaptation", "production", "scripts", "media"] {
        assert_eq!(path[field], explicit[field], "{field}: {discovered}");
    }
    assert_eq!(path["registered_targets"]["adaptation_status"], "found");
    assert_eq!(path["registered_targets"]["production_status"], "found");
    assert!(path.get("passage_coverage").is_none());
    let mut coverage_request = discovery.clone();
    let coverage_path = &mut coverage_request["input"]["selection"]["impact"][0];
    coverage_path["include_passage_coverage"] = json!(true);
    coverage_path["scene_candidates"] = json!([candidate]);
    let complete = client.tool("hetu_call_action", coverage_request.clone()).await;
    assert_eq!(complete["data"]["impact"][0]["passage_coverage"], json!({"status":"complete","gaps":[]}));
    let mut partial_request = coverage_request.clone();
    let end = "灯塔亮了🌿。".len();
    partial_request["input"]["selection"]["impact"][0]["byte_end"] = json!(end);
    let partial = client.tool("hetu_call_action", partial_request.clone()).await;
    let expected_coverage = json!({"status":"partial","gaps":[
        {"byte_start":span["byte_end"],"byte_end":end,"quote":"。"}
    ]});
    assert_eq!(partial["data"]["impact"][0]["passage_coverage"], expected_coverage, "{partial}");
    let partial_state = client.tool("hetu_call_action", read_discovered_state(&partial)).await;
    assert_eq!(partial_state["data"]["state"]["impact"][0]["passage_coverage"], expected_coverage);
    partial_request["input"]["selection"]["impact"][0]["byte_start"] = span["byte_end"].clone();
    let unmapped = client.tool("hetu_call_action", partial_request.clone()).await;
    assert_eq!(unmapped["data"]["impact"][0]["passage_coverage"]["status"], "unmapped");
    assert_eq!(unmapped["data"]["impact"][0]["passage_coverage"]["gaps"], expected_coverage["gaps"]);
    partial_request["input"]["selection"]["impact"][0]["script_document_ids"] = json!([]);
    let skipped = client.tool("hetu_call_action", partial_request).await;
    assert_eq!(skipped["data"]["impact"][0]["passage_coverage"], json!({"status":"not_checked","gaps":[]}));
    assert!(path["plugin_objects"].as_array().unwrap().iter().any(|row|
        row["object_id"] == project["data"]["object"]["object_id"] && row["status"] == "registered"));
    let automatic_state = client.tool("hetu_call_action", read_discovered_state(&discovered)).await;
    assert_eq!(automatic_state["data"]["state"]["impact_scene_details"][0]["content"], scene_body);
    assert_eq!(automatic_state["data"]["state"]["impact_plugin_details"][0]["content"], project["data"]["object"]["content"]);
    let disconnected_video = author(&video_kernel, "video.projects.create", json!({
        "title":"未登记制作关系","brief":"","language_tag":"zh-CN","operation_key":"disconnected-video"
    }));
    let disconnected_work = &disconnected_video["work_ref"];
    let disconnected_grant = grant(&video_kernel, disconnected_work, "disconnected-video-grant");
    let mut unrelated_grant = discovery.clone();
    unrelated_grant["input"]["related_management_refs"] = json!([target_grant, disconnected_grant]);
    assert_eq!(client.tool("hetu_call_action", unrelated_grant).await["error"]["code"], "forbidden");
    let missing_production = client.tool("hetu_call_action", discover_targets(disconnected_work, &disconnected_grant)).await;
    let path = &missing_production["data"]["impact"][0];
    assert_eq!(path["registered_targets"]["production_status"], "missing", "{missing_production}");
    assert_eq!(path["scripts"], explicit["scripts"]);
    assert_eq!(path["media"], json!([]));
    assert!(!missing_production.to_string().contains(disconnected_grant["grant_id"].as_str().unwrap()));
    production_input["selection"]["impact"][0]["discover_plugin_objects"] = json!(true);
    production_input["selection"]["impact"][0]["production"]["media_ids"] = json!([recut["media_ref"]["media_id"]]);
    let from_recut = client.tool("hetu_call_action", action("hetu.work_changes.baseline", production_input.clone())).await;
    assert_eq!(from_recut["status"], "succeeded", "{from_recut}");
    let row = &from_recut["data"]["impact"][0];
    assert_eq!(row["media"].as_array().unwrap().len(), 1);
    assert!(row["media"][0].get("untraced_ranges").is_none());
    assert_eq!(row["media"][0]["media_ref"], recut["media_ref"]);
    assert_ne!(row["media"][0]["asset_ref"], media_input["asset_ref"]);
    let edit = row["plugin_objects"].as_array().unwrap().iter().find(|row|
        row["object_id"] == project["data"]["object"]["object_id"]).unwrap();
    assert_eq!(edit["status"], "partially_registered", "{edit}");
    assert_eq!(edit["sources"], json!([asset_source]));
    assert_eq!(edit["sha256"], project["data"]["sha256"]);
    let read_project = |grant: &Value| action("hetu.plugin_results.get", json!({
        "management_ref":grant,"work_ref":edit["work_ref"],"owner_plugin_id":edit["owner_plugin_id"],
        "object_id":edit["object_id"],"revision":edit["revision"]
    }));
    let retained = client.tool("hetu_call_action", read_project(&video_grant)).await;
    assert_eq!(retained["data"]["sha256"], edit["sha256"], "{retained}");
    assert_eq!(retained["data"]["object"]["content"], project["data"]["object"]["content"]);
    assert_eq!(client.tool("hetu_call_action", read_project(&source_grant)).await["error"]["code"], "forbidden");

    let state_request = |baseline: &Value| json!({
        "management_ref":source_grant,"related_management_refs":[target_grant,video_grant],
        "work_ref":source["work_ref"],"baseline":baseline["data"]["baseline"]
    });
    let default_state = client.tool("hetu_call_action", action("hetu.work_changes.state", state_request(&from_recut))).await;
    assert_eq!(default_state["status"], "succeeded", "{default_state}");
    assert!(default_state["data"]["state"].get("impact_plugin_details").is_none());
    assert!(default_state["data"]["state"].get("impact_scene_details").is_none());

    let mut detail_input = production_input.clone();
    let first = &mut detail_input["selection"]["impact"][0];
    first["script_plugins"] = json!([]);
    first["production"]["plugin_objects"] = json!([
        {"owner_plugin_id":plugin_owner,"object_id":project["data"]["object"]["object_id"]},
        {"owner_plugin_id":plugin_owner,"object_id":unmapped_edit["data"]["object"]["object_id"]}
    ]);
    let mut second_path = detail_input["selection"]["impact"][0].clone();
    second_path["discover_plugin_objects"] = json!(false);
    detail_input["selection"]["impact"].as_array_mut().unwrap().push(second_path);
    detail_input["selection"]["include_impact_plugin_details"] = json!(true);
    detail_input["selection"]["include_impact_scene_details"] = json!(true);
    let detail_basis = client.tool("hetu_call_action", action("hetu.work_changes.baseline", detail_input.clone())).await;
    assert_eq!(detail_basis["status"], "succeeded", "{detail_basis}");
    assert!(detail_basis["data"]["impact"].as_array().unwrap().iter().all(|path|
        path["plugin_objects"].as_array().unwrap().iter().any(|row|
            row["object_id"] == unmapped_edit["data"]["object"]["object_id"] && row["status"] == "no_match")));
    let request = state_request(&detail_basis);
    let state = client.tool("hetu_call_action", action("hetu.work_changes.state", request.clone())).await;
    assert_eq!(state["status"], "succeeded", "{state}");
    let details = state["data"]["state"]["impact_plugin_details"].as_array().unwrap();
    assert_eq!(details.len(), 1);
    assert_eq!(details[0]["object_ref"]["work_ref"], *video_work);
    assert_eq!(details[0]["object_ref"]["sha256"], edit["sha256"]);
    assert_eq!(details[0]["content"], project["data"]["object"]["content"]);
    assert_eq!(details[0]["source_refs"], json!([asset_source]));
    let scene_details = state["data"]["state"]["impact_scene_details"].as_array().unwrap();
    assert_eq!(scene_details.len(), 2);
    assert_eq!(scene_details[0]["work_ref"], work);
    assert_eq!(scene_details[0]["document_ref"], scene["document_ref"]);
    assert_eq!(scene_details[0]["range"], scene["range"]);
    assert_eq!(scene_details[0]["content"].as_str().unwrap().trim_end(), scene_body.trim_end());
    assert_eq!(scene_details[1]["range"], candidate_scene["range"]);
    assert_eq!(scene_details[1]["content"], candidate_body);
    assert_eq!(state["data"]["state"]["impact"][0]["scripts"][0]["scenes"].as_array().unwrap().len(), 1);
    let mut without_video = request.clone();
    without_video["related_management_refs"] = json!([target_grant]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.state", without_video)).await["error"]["code"], "forbidden");
    let mut without_script = request.clone();
    without_script["related_management_refs"] = json!([video_grant]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.state", without_script)).await["error"]["code"], "forbidden");

    let mut transform = request.clone();
    transform["expected_state_sha256"] = state["data"]["state_sha256"].clone();
    transform["parameters"] = json!({});
    transform["method"] = json!({"runtime":"rhai-1.27.0/1","source":r#"
        let clip = state.impact_plugin_details[0].content.clips[0];
        if !state.impact_scene_details[0].content.contains("灯照亮了渡口") { throw "场次原文不符"; }
        if !state.impact_scene_details[1].content.contains("吹熄了灯🌿") { throw "候选原文不符"; }
        let replacement = if clip.end_tick <= 500 { "塔" } else { "港" };
        #{documents:[#{document_ref:state.documents[0].document_ref,
            patches:[#{byte_start:0,byte_end:3,quote:"灯",replacement:replacement}]}]}
    "#});
    let mut transform_without_script = transform.clone();
    transform_without_script["related_management_refs"] = json!([video_grant]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.transform", transform_without_script)).await["error"]["code"], "forbidden");
    let trial = client.tool("hetu_call_action", action("hetu.work_changes.transform", transform.clone())).await;
    assert_eq!(trial["status"], "succeeded", "{trial}");
    assert_eq!(trial["data"]["change_input"]["documents"][0]["patches"][0]["replacement"], "塔");
    let mut method_input = transform.clone();
    method_input.as_object_mut().unwrap().remove("management_ref");
    method_input.as_object_mut().unwrap().remove("related_management_refs");
    let saved_method = client.tool("hetu_call_action", action("hetu.work_changes.methods.save", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant,video_grant],
        "transform":method_input,"preview_sha256":trial["data"]["preview"]["preview_sha256"],
        "title":"沿固定剪辑区间复核渡口描述","operation_key":"retain-edit-detail",
    }))).await;
    assert_eq!(saved_method["status"], "succeeded", "{saved_method}");
    let original_execution = trial["data"]["execution"].clone();
    let mut revise = save_edit.clone();
    let updated = &mut revise["request"]["input"];
    updated["object_id"] = project["data"]["object"]["object_id"].clone();
    updated["expected_revision"] = project["data"]["object"]["revision"].clone();
    updated["expected_sha256"] = project["data"]["sha256"].clone();
    updated["operation_key"] = json!("revise-fixed-edit");
    updated["content"]["clips"][0]["end_tick"] = json!(650);
    let revised = video_kernel.open_plugin_request(revise);
    assert_eq!(revised["status"], "succeeded", "{revised}");
    let mut replay_input = json!({
        "management_ref":source_grant,"related_management_refs":[target_grant,video_grant],
        "work_ref":source["work_ref"],"method_ref":saved_method["data"]["method_ref"]
    });
    let replay = client.tool("hetu_call_action", action("hetu.work_changes.methods.replay", replay_input.clone())).await;
    assert_eq!(replay["data"]["execution"], original_execution, "{replay}");
    assert_eq!(replay["data"]["reproduced"], true);
    let mut compare_replacement = replay_input.clone();
    compare_replacement["replacement_method"] = transform["method"].clone();
    compare_replacement["replacement_method"]["source"] =
        json!(format!("// 同一历史投影\n{}", transform["method"]["source"].as_str().unwrap()));
    let comparison = client.tool("hetu_call_action", action(
        "hetu.work_changes.methods.replay", compare_replacement.clone()
    )).await;
    assert_eq!(comparison["status"], "succeeded", "{comparison}");
    assert_eq!(comparison["data"]["matches_retained_result"], true);
    assert_eq!(comparison["data"]["original_execution"], original_execution);
    assert_ne!(comparison["data"]["replacement_execution"]["method_sha256"], original_execution["method_sha256"]);
    compare_replacement["related_management_refs"] = json!([target_grant]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.methods.replay", compare_replacement)).await["error"]["code"], "forbidden");
    replay_input["related_management_refs"] = json!([target_grant]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.methods.replay", replay_input)).await["error"]["code"], "forbidden");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.state", request)).await["error"]["code"], "revision_conflict");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.transform", transform.clone())).await["error"]["code"], "revision_conflict");
    let former = client.tool("hetu_call_action", read_project(&video_grant)).await;
    assert_eq!(former["data"]["object"]["content"], project["data"]["object"]["content"]);
    let refreshed = client.tool("hetu_call_action", action("hetu.work_changes.baseline", detail_input.clone())).await;
    let scene_basis_request = state_request(&refreshed);
    let refreshed_state = client.tool("hetu_call_action", action("hetu.work_changes.state", scene_basis_request.clone())).await;
    assert_eq!(refreshed_state["status"], "succeeded", "{refreshed_state}");
    transform["baseline"] = refreshed["data"]["baseline"].clone();
    transform["expected_state_sha256"] = refreshed_state["data"]["state_sha256"].clone();
    let trial = client.tool("hetu_call_action", action("hetu.work_changes.transform", transform)).await;
    assert_eq!(trial["status"], "succeeded", "{trial}");
    assert_eq!(trial["data"]["change_input"]["documents"][0]["patches"][0]["replacement"], "港");

    let mut save_large = save_edit;
    let large_input = &mut save_large["request"]["input"];
    large_input["title"] = json!("大型关联剪辑工程");
    large_input["operation_key"] = json!("large-edit");
    large_input["content"]["render_notes"] = json!("帧".repeat(100_000));
    let large = video_kernel.open_plugin_request(save_large.clone());
    assert_eq!(large["status"], "succeeded", "{}", large["error"]);
    for path in detail_input["selection"]["impact"].as_array_mut().unwrap() {
        path["production"]["plugin_objects"].as_array_mut().unwrap().push(json!({
            "owner_plugin_id":plugin_owner,"object_id":large["data"]["object"]["object_id"]
        }));
    }
    let full = client.tool("hetu_call_action", action("hetu.work_changes.baseline", detail_input.clone())).await;
    assert_eq!(full["status"], "succeeded", "{full}");
    assert_eq!(client.tool("hetu_call_action",
        action("hetu.work_changes.state", state_request(&full))).await["error"]["code"], "hetu.budget_exceeded");

    let field = json!({"work_ref":video_work,"owner_plugin_id":plugin_owner,
        "object_id":large["data"]["object"]["object_id"],"path":"/clips/0/end_tick"});
    detail_input["selection"]["impact_plugin_fields"] = json!([field]);
    assert_eq!(client.tool("hetu_call_action",
        action("hetu.work_changes.baseline", detail_input.clone())).await["error"]["code"], "invalid_input");
    detail_input["selection"].as_object_mut().unwrap().remove("include_impact_plugin_details");
    for (key, value, code) in [
        ("object_id", unmapped_edit["data"]["object"]["object_id"].clone(), "invalid_input"),
        ("work_ref", work.clone(), "invalid_input"),
        ("path", json!("/clips/1"), "not_found"),
        ("path", json!("/render_notes"), "hetu.budget_exceeded"),
    ] {
        let mut invalid = detail_input.clone();
        invalid["selection"]["impact_plugin_fields"][0][key] = value;
        let rejected = client.tool("hetu_call_action", action("hetu.work_changes.baseline", invalid)).await;
        assert_eq!(rejected["error"]["code"], code, "{rejected}");
    }
    let partial = client.tool("hetu_call_action", action("hetu.work_changes.baseline", detail_input.clone())).await;
    assert_eq!(partial["status"], "succeeded", "{partial}");
    assert_eq!(partial["data"]["coverage"]["impact_plugin_field_count"], 1);
    assert_eq!(partial["data"]["coverage"]["partial_impact_plugin_object_count"], 1);
    let request = state_request(&partial);
    let mut denied = request.clone();
    denied["related_management_refs"] = json!([target_grant]);
    assert_eq!(client.tool("hetu_call_action",
        action("hetu.work_changes.state", denied)).await["error"]["code"], "forbidden");
    let state = client.tool("hetu_call_action", action("hetu.work_changes.state", request.clone())).await;
    assert_eq!(state["status"], "succeeded", "{state}");
    let details = state["data"]["state"]["impact_plugin_details"].as_array().unwrap();
    assert_eq!(details.len(), 1);
    assert_eq!(details[0]["object_ref"], json!({"work_ref":video_work,"owner_plugin_id":plugin_owner,
        "object_id":field["object_id"],"revision":large["data"]["object"]["revision"],"sha256":large["data"]["sha256"]}));
    assert_eq!(details[0]["fields"], json!([{"path":field["path"],"value":500}]));
    assert_eq!(details[0]["source_refs"], json!([asset_source]));
    assert!(details[0].get("content").is_none());
    let mut transform = request.clone();
    transform["expected_state_sha256"] = state["data"]["state_sha256"].clone();
    transform["parameters"] = json!({});
    transform["method"] = json!({"runtime":"rhai-1.27.0/1","source":r#"
        let end_tick = state.impact_plugin_details[0].fields[0].value;
        let replacement = if end_tick == 500 { "塔" } else { "港" };
        #{documents:[#{document_ref:state.documents[0].document_ref,
            patches:[#{byte_start:0,byte_end:3,quote:"灯",replacement:replacement}]}]}
    "#});
    let trial = client.tool("hetu_call_action", action("hetu.work_changes.transform", transform.clone())).await;
    assert_eq!(trial["status"], "succeeded", "{trial}");
    assert_eq!(trial["data"]["change_input"]["documents"][0]["patches"][0]["replacement"], "塔");
    let mut method_input = transform.clone();
    method_input.as_object_mut().unwrap().remove("management_ref");
    method_input.as_object_mut().unwrap().remove("related_management_refs");
    let method = client.tool("hetu_call_action", action("hetu.work_changes.methods.save", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant,video_grant],
        "transform":method_input,"preview_sha256":trial["data"]["preview"]["preview_sha256"],
        "title":"按大型剪辑工程局部字段复核渡口","operation_key":"retain-large-edit-field",
    }))).await;
    assert_eq!(method["status"], "succeeded", "{method}");
    let large_input = &mut save_large["request"]["input"];
    large_input["object_id"] = field["object_id"].clone();
    large_input["expected_revision"] = large["data"]["object"]["revision"].clone();
    large_input["expected_sha256"] = large["data"]["sha256"].clone();
    large_input["operation_key"] = json!("remove-large-clip");
    large_input["content"]["clips"] = json!([]);
    let revised = video_kernel.open_plugin_request(save_large);
    assert_eq!(revised["status"], "succeeded", "{}", revised["error"]);
    for (action_name, input, code) in [
        ("hetu.work_changes.state", request, "revision_conflict"),
        ("hetu.work_changes.transform", transform, "revision_conflict"),
        ("hetu.work_changes.baseline", detail_input, "not_found"),
    ] {
        let result = client.tool("hetu_call_action", action(action_name, input)).await;
        assert_eq!(result["error"]["code"], code, "{result}");
    }
    let replay = client.tool("hetu_call_action", action("hetu.work_changes.methods.replay", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant,video_grant],
        "work_ref":source["work_ref"],"method_ref":method["data"]["method_ref"]
    }))).await;
    assert_eq!(replay["data"]["execution"], trial["data"]["execution"], "{replay}");
    assert_eq!(replay["data"]["reproduced"], true);

    production_input["related_management_refs"] = json!([target_grant]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", production_input)).await["error"]["code"], "forbidden");
    let canon_impact = client.tool("hetu_call_action", action("hetu.work_changes.baseline", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant, video_grant],
        "work_ref":source["work_ref"],"selection":{"impact":[{
            "adaptation_link_id":link["link"]["link_id"],"canon_entity_ref":canon_ref,
            "production":{"link_id":production["link"]["link_id"]}}]},
    }))).await;
    assert_eq!(canon_impact["data"]["impact"][0]["source"]["resource_usage"]["usage_ref"]["usage_id"],
        usage["usage"]["usage_id"], "{canon_impact}");
    assert_eq!(canon_impact["data"]["impact"][0]["media"][0]["media_ref"], media["media_ref"]);
    assert_eq!(canon_impact["data"]["references"]["documents"], json!([]));
    let registered_scene = |reference: &Value| action("hetu.work_changes.baseline", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant, video_grant],
        "work_ref":source["work_ref"],"selection":{"impact":[{
            "adaptation_link_id":link["link"]["link_id"],"canon_entity_ref":reference,
            "canon_source":"registered_scene","production":{"link_id":production["link"]["link_id"]}}]},
    }));
    let direct = client.tool("hetu_call_action", registered_scene(&canon_ref)).await;
    assert_eq!(direct["data"]["impact"][0]["scripts"][0]["canon_registration_source"], "adaptation_link", "{direct}");
    assert_eq!(direct["data"]["impact"][0]["scripts"][0]["scenes"][0]["document_ref"], scene["document_ref"]);
    assert_eq!(direct["data"]["impact"][0]["media"][0]["media_ref"], media["media_ref"]);
    assert!(direct["data"]["impact"][0]["source"].get("resource_usage").is_none());
    let mut other = canon_ref.clone();
    other["entity_id"] = json!(homonym);
    let unrelated = client.tool("hetu_call_action", registered_scene(&other)).await;
    assert_eq!(unrelated["data"]["impact"][0]["status"], "no_matching_scene", "{unrelated}");
    assert_eq!(unrelated["data"]["impact"][0]["scripts"][0]["scenes"], json!([]));
    let upstream_input = json!({"management_ref":video_grant,"related_management_refs":[target_grant, source_grant],
        "work_ref":video_work,"selection":{"include_impact_scene_details":true,"impact":[{
            "media_origin":{"media_ref":media["media_ref"],"production_link_id":production["link"]["link_id"],
                "range":{"start_tick":100,"end_tick":300}},
            "adaptation_link_id":link["link"]["link_id"]}
        ]}});
    let upstream = client.tool("hetu_call_action", action("hetu.work_changes.baseline", upstream_input.clone())).await;
    assert_eq!(upstream["data"]["impact"][0]["scripts"][0]["scenes"][0]["novel_sources"][0]["quote"], "灯塔亮了🌿", "{upstream}");
    let upstream_state = client.tool("hetu_call_action", action("hetu.work_changes.state", json!({
        "management_ref":video_grant,"related_management_refs":[target_grant,source_grant],
        "work_ref":video_work,"baseline":upstream["data"]["baseline"]
    }))).await;
    let upstream_scenes = upstream_state["data"]["state"]["impact_scene_details"].as_array().unwrap();
    assert_eq!(upstream_scenes.len(), 1);
    assert_eq!(upstream_scenes[0], scene_details[0]);
    let script_source = json!({"work_ref":work,"kind":"document","document_id":scene["document_ref"]["document_id"],
        "revision_id":scene["document_ref"]["revision_id"],"sha256":scene["document_ref"]["sha256"]});
    let save_script_result = json!({
        "context":{"plugin_id":plugin_owner,"package_sha256":"a".repeat(64),"work_ref":work,
            "types":[{"kind":"annotated_scene","schema_version":"1","schema":{"type":"object"}}]},
        "request":{"action":"hetu.extensions.objects.save","contract_revision":"1",
            "input":{"work_ref":work,"kind":"annotated_scene","title":"渡口场次标注","schema_version":"1",
                "content":{"marks":[{"cue":"灯光亮起"}]},"expected_revision":0,"expected_sha256":"",
                "operation_key":"script-annotation","source_refs":[script_source]}}
    });
    let annotated = target_kernel.open_plugin_request(save_script_result.clone());
    assert_eq!(annotated["status"], "succeeded", "{annotated}");
    let mut unmatched = save_script_result.clone();
    unmatched["request"]["input"]["source_refs"] = json!([]);
    unmatched["request"]["input"]["operation_key"] = json!("annotation-without-source");
    let unmatched = target_kernel.open_plugin_request(unmatched);
    assert_eq!(unmatched["status"], "succeeded", "{unmatched}");
    let selector = |object: &Value| json!({"owner_plugin_id":plugin_owner,
        "object_id":object["data"]["object"]["object_id"]});
    let mut selected = upstream_input;
    selected["selection"]["impact"][0]["script_plugins"] = json!([selector(&annotated),selector(&unmatched)]);
    let explicit = client.tool("hetu_call_action", action("hetu.work_changes.baseline", selected.clone())).await;
    let mut discovered = selected.clone();
    discovered["selection"]["impact"][0].as_object_mut().unwrap().remove("script_plugins");
    discovered["selection"]["impact"][0]["discover_plugin_objects"] = json!(true);
    let discovered = client.tool("hetu_call_action", action("hetu.work_changes.baseline", discovered)).await;
    assert_eq!(discovered["data"]["impact"][0]["plugin_scope"]["script"], "retained_work_results", "{discovered}");
    let rows = explicit["data"]["impact"][0]["plugin_objects"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["status"], "registered");
    assert_eq!(rows[0]["sources"], json!([script_source]));
    assert_eq!(rows[1]["status"], "no_match");
    assert!(rows.iter().all(|row| discovered["data"]["impact"][0]["plugin_objects"].as_array().unwrap().contains(row)));
    let mut field = selector(&annotated);
    field["work_ref"] = work.clone();
    field["path"] = json!("/marks/0/cue");
    selected["selection"]["impact_plugin_fields"] = json!([field]);
    let mut denied = selected.clone();
    denied["related_management_refs"] = json!([source_grant]);
    assert_eq!(client.tool("hetu_call_action",
        action("hetu.work_changes.baseline", denied)).await["error"]["code"], "forbidden");
    let basis = client.tool("hetu_call_action", action("hetu.work_changes.baseline", selected)).await;
    assert_eq!(basis["status"], "succeeded", "{basis}");
    let state_request = json!({"management_ref":video_grant,"related_management_refs":[target_grant,source_grant],
        "work_ref":video_work,"baseline":basis["data"]["baseline"]});
    let state = client.tool("hetu_call_action", action("hetu.work_changes.state", state_request.clone())).await;
    assert_eq!(state["status"], "succeeded", "{state}");
    let detail = &state["data"]["state"]["impact_plugin_details"][0];
    assert_eq!(detail["object_ref"]["sha256"], annotated["data"]["sha256"]);
    assert_eq!(detail["object_ref"]["work_ref"], work);
    assert_eq!(detail["fields"], json!([{"path":field["path"],"value":"灯光亮起"}]));
    let mut change = save_script_result;
    let input = &mut change["request"]["input"];
    input["object_id"] = field["object_id"].clone();
    input["expected_revision"] = annotated["data"]["object"]["revision"].clone();
    input["expected_sha256"] = annotated["data"]["sha256"].clone();
    input["content"]["marks"][0]["cue"] = json!("灯光熄灭");
    input["operation_key"] = json!("revise-script-annotation");
    let updated = target_kernel.open_plugin_request(change);
    assert_eq!(updated["status"], "succeeded", "{updated}");
    assert_eq!(client.tool("hetu_call_action",
        action("hetu.work_changes.state", state_request)).await["error"]["code"], "revision_conflict");
    for (anchor, expected_status) in [
        (json!({"canon_entity_ref":canon_ref}), "candidate_review"),
        (json!({"resource_usage_id":usage["usage"]["usage_id"]}), "candidate_review"),
        (json!({"canon_entity_ref":canon_ref,"canon_source":"registered_scene",
            "adaptation_link_id":link["link"]["link_id"]}), "registered"),
    ] {
        let mut path = anchor;
        path["scene_candidates"] = json!([candidate]);
        let source_candidates = client.tool("hetu_call_action", action("hetu.work_changes.baseline", json!({
            "management_ref":source_grant,"related_management_refs":[target_grant],"work_ref":source["work_ref"],
            "selection":{"document_ids":[chapter_ref["document_id"]],
                "resource_ids":[resource["resource"]["resource_id"]],
                "resource_usage_ids":[usage["usage"]["usage_id"]],"impact":[path]},
        }))).await;
        let path = &source_candidates["data"]["impact"][0];
        assert_eq!(path["status"], expected_status, "{source_candidates}");
        assert_eq!(path["scene_candidates"][0]["scene"]["range"], candidate_scene["range"]);
        assert_eq!(path["scripts"].as_array().unwrap().len(), usize::from(expected_status == "registered"));
    }

    let media_range = json!({"start_tick":100,"end_tick":300});
    let media_candidate_input = json!({
        "management_ref":video_grant,"related_management_refs":[target_grant],"work_ref":video_work,
        "selection":{"include_episode_directory":true,"impact":[{
            "media_origin":{"media_ref":media["media_ref"],"range":media_range},
            "scene_candidates":[candidate]
        }]},
    });
    let media_candidates = client.tool("hetu_call_action",
        action("hetu.work_changes.baseline", media_candidate_input.clone())).await;
    let path = &media_candidates["data"]["impact"][0];
    assert_eq!(path["scripts"], json!([]), "{media_candidates}");
    assert_eq!(path["media"][0]["untraced_ranges"], json!([media_range]));
    assert!(path.get("production").is_none());
    assert_eq!(path["scene_candidates"][0]["scene"]["range"], candidate_scene["range"]);
    let mut unregistered = media_candidate_input.clone();
    unregistered["selection"]["impact"][0]["discover_plugin_objects"] = json!(true);
    assert_eq!(client.tool("hetu_call_action",
        action("hetu.work_changes.baseline", unregistered)).await["error"]["code"], "invalid_input");
    let mut unscoped = media_candidate_input.clone();
    unscoped.as_object_mut().unwrap().remove("related_management_refs");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", unscoped)).await["error"]["code"], "forbidden");
    let mut invalid_range = media_candidate_input.clone();
    invalid_range["selection"]["impact"][0]["media_origin"]["range"]["end_tick"] = json!(4001);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", invalid_range)).await["error"]["code"], "invalid_range");
    let mut no_candidates = media_candidate_input.clone();
    no_candidates["selection"]["impact"][0].as_object_mut().unwrap().remove("scene_candidates");
    assert_ne!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", no_candidates)).await["status"], "succeeded");
    let mut with_production = media_candidate_input;
    with_production["selection"]["impact"][0]["media_origin"]["production_link_id"] = production["link"]["link_id"].clone();
    let registered_media_candidates = client.tool("hetu_call_action",
        action("hetu.work_changes.baseline", with_production)).await;
    let path = &registered_media_candidates["data"]["impact"][0];
    assert_eq!(path["scripts"][0]["scenes"][0]["range"], scene["range"], "{registered_media_candidates}");
    assert_eq!(path["scene_candidates"][0]["scene"]["range"], candidate_scene["range"]);

    let media_trial = client.tool("hetu_call_action", action("hetu.work_changes.transform", json!({
        "management_ref":video_grant,"related_management_refs":[target_grant],"work_ref":video_work,
        "baseline":media_candidates["data"]["baseline"],"parameters":{},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let current = state.episode_directory[0];
            #{documents: [], structure: #{expected: state.structure.expected, episodes: [
                #{episode_id: current.episode_id, revision: current.revision, sha256: current.sha256, archived: false},
                #{new_episode: #{title: "船舱试剪", brief: "核对熄灯情节"}}
            ]}}
        "#},
    }))).await;
    assert_eq!(media_trial["status"], "succeeded", "{media_trial}");
    let mut change = media_trial["data"]["change_input"].clone();
    change["preview_sha256"] = media_trial["data"]["preview"]["preview_sha256"].clone();
    change["operation_key"] = json!("apply-video-candidate");
    let video_candidate_plan = client.tool("hetu_prepare_management_operation", json!({
        "management_ref":video_grant,"related_management_refs":[target_grant],
        "action":"hetu.work_changes.apply","input":change,"summary":"核对试剪与候选场次",
        "operation_key":"prepare-video-candidate",
    })).await;
    assert_eq!(video_candidate_plan["status"], "succeeded", "{video_candidate_plan}");
    let video_candidate_source = json!({
        "management_ref":video_grant,"related_management_refs":[target_grant],
        "proposal_id":video_candidate_plan["data"]["proposal_id"],
        "proposal_sha256":video_candidate_plan["data"]["proposal_sha256"],
        "source":{"document_id":script_id,"impact_scene":{"path_index":0,"candidate_index":0}},
    });
    let scene_readback = client.tool("hetu_get_management_operation", video_candidate_source.clone()).await;
    assert_eq!(scene_readback["data"]["evidence"]["content"], candidate_body, "{scene_readback}");
    let mut video_source = video_candidate_source;
    video_source["source"] = json!({"impact_media":{"path_index":0,"media_index":0}});
    let media_readback = client.tool("hetu_get_management_operation", video_source.clone()).await;
    assert_eq!(media_readback["data"]["evidence"]["work_ref"], *video_work, "{media_readback}");
    assert_eq!(media_readback["data"]["evidence"]["media_ref"], media["media_ref"]);
    assert_eq!(media_readback["data"]["evidence"]["range"], media_range);
    video_source.as_object_mut().unwrap().remove("related_management_refs");
    assert_eq!(client.tool("hetu_get_management_operation", video_source).await["error"]["code"], "forbidden");
    let reuse = client.tool("hetu_call_action", action("hetu.work_changes.baseline", json!({
        "management_ref":video_grant,"related_management_refs":[target_grant,source_grant],
        "work_ref":video_work,"selection":{"impact":[{
            "media_origin":{"media_ref":recut["media_ref"],"production_link_id":production["link"]["link_id"],
                "range":{"start_tick":300,"end_tick":700}},
            "adaptation_link_id":link["link"]["link_id"]
        }]},
    }))).await;
    let reuse_impact = &reuse["data"]["impact"][0];
    assert_eq!(reuse_impact["media"][0]["clips"][0]["source_media_ref"], media["media_ref"], "{reuse}");
    assert_eq!(reuse_impact["media"][0]["untraced_ranges"], json!([{"start_tick":600,"end_tick":700}]));
    assert_eq!(reuse_impact["scripts"][0]["scenes"][0]["novel_sources"][0]["quote"], "灯塔亮了🌿");
    let baseline = client.tool("hetu_call_action", action("hetu.work_changes.baseline", impact_input.clone())).await;
    assert_eq!(baseline["status"], "succeeded", "{baseline}");
    let found = &baseline["data"]["impact"][0]["scripts"][0]["scenes"][0];
    assert_eq!(found["document_ref"], scene["document_ref"], "{baseline}");
    assert_eq!(found["heading"], "EXT. 灯塔 - 夜");
    assert_eq!(found["source_ranges"], json!([span]));
    let state_request = json!({"management_ref":source_grant,"related_management_refs":[target_grant],
        "work_ref":source["work_ref"],"baseline":baseline["data"]["baseline"]});
    let inspected = client.tool("hetu_call_action", action("hetu.work_changes.state", state_request.clone())).await;
    assert_eq!(inspected["status"], "succeeded", "{inspected}");
    assert_eq!(inspected["data"]["state"]["impact"], baseline["data"]["impact"]);
    assert_eq!(inspected["data"]["state"]["documents"][0]["content"], "灯塔亮了🌿。");
    let descriptor = client.tool("hetu_inspect_collaboration", json!({
        "action":"hetu.work_changes.calculate","include_schema":true,"limit":1
    })).await;
    assert_eq!(descriptor["status"], "succeeded", "{descriptor}");
    assert_eq!(descriptor["data"]["actions"][0]["effect"], "read", "{descriptor}");
    assert!(descriptor["data"]["actions"][0]["method_resource"].is_object(), "{descriptor}");
    let mut calculation = state_request.clone();
    calculation["parameters"] = json!({"label":"改编查找"});
    calculation["expected_state_sha256"] = inspected["data"]["state_sha256"].clone();
    calculation["method"] = json!({"runtime":"rhai-1.27.0/1","source":
        "#{label:parameters.label, heading:state.impact[0].scripts[0].scenes[0].heading}"});
    let computed = client.tool("hetu_call_action", action("hetu.work_changes.calculate", calculation.clone())).await;
    assert_eq!(computed["status"], "succeeded", "{computed}");
    let output = json!({"label":"改编查找","heading":"EXT. 灯塔 - 夜"});
    let canonical = serde_json_canonicalizer::to_vec(&output).unwrap();
    assert_eq!(computed["data"]["output"], output);
    assert_eq!(computed["data"]["execution"]["state_sha256"], inspected["data"]["state_sha256"]);
    assert_eq!(computed["data"]["execution"]["result_sha256"], format!("{:x}", Sha256::digest(canonical)));
    assert!(computed["data"].get("preview").is_none());
    let mut unscoped = calculation.clone();
    unscoped.as_object_mut().unwrap().remove("related_management_refs");
    let forbidden = client.tool("hetu_call_action", action("hetu.work_changes.calculate", unscoped)).await;
    assert_eq!(forbidden["error"]["code"], "forbidden", "{forbidden}");
    for (source, code) in [
        ("[1, 2]", "invalid_input"),
        ("let s = \"0123456789\"; for n in 0..12 { s += s; } #{body:s}", "hetu.budget_exceeded"),
    ] {
        calculation["method"]["source"] = json!(source);
        let rejected = client.tool("hetu_call_action", action("hetu.work_changes.calculate", calculation.clone())).await;
        assert_eq!(rejected["error"]["code"], code, "{rejected}");
        assert_eq!(rejected["error"]["transform_diagnostic"]["phase"], "output", "{rejected}");
    }
    let mut no_grant = state_request.clone();
    no_grant.as_object_mut().unwrap().remove("related_management_refs");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.state", no_grant)).await["error"]["code"], "forbidden");
    let mut without_drama = impact_input.clone();
    without_drama.as_object_mut().unwrap().remove("related_management_refs");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.baseline", without_drama)).await["error"]["code"], "forbidden");
    let trial = client.tool("hetu_call_action", action("hetu.work_changes.transform", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],"work_ref":source["work_ref"],
        "baseline":baseline["data"]["baseline"],"parameters":{},"expected_state_sha256":inspected["data"]["state_sha256"],
        "method":{"runtime":"rhai-1.27.0/1","source":"#{documents:[#{document_ref:state.documents[0].document_ref,patches:[#{byte_start:0,byte_end:3,quote:\"灯\",replacement:\"星\"}]}]}"},
    }))).await;
    assert_eq!(trial["status"], "succeeded", "{trial}");
    let mut change = trial["data"]["change_input"].clone();
    change["preview_sha256"] = trial["data"]["preview"]["preview_sha256"].clone();
    change["operation_key"] = json!("apply-affected-chapter");
    let affected = client.tool("hetu_prepare_management_operation", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],
        "action":"hetu.work_changes.apply","input":change,"summary":"影响跨工作区场次","operation_key":"prepare-affected",
    })).await;
    assert_eq!(affected["status"], "succeeded", "{affected}");
    let evidence = client.tool("hetu_get_management_operation", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],"proposal_id":affected["data"]["proposal_id"],
        "proposal_sha256":affected["data"]["proposal_sha256"],
        "source":{"document_id":script_id,"impact_scene":{"path_index":0,"revision_id":scene["document_ref"]["revision_id"],
            "byte_start":scene["range"]["byte_start"]}},
    })).await;
    assert_eq!(evidence["data"]["evidence"]["content"].as_str().unwrap().trim_end(), scene_body.trim_end(), "{evidence}");
    let candidate_request = json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],"proposal_id":affected["data"]["proposal_id"],
        "proposal_sha256":affected["data"]["proposal_sha256"],
        "source":{"document_id":script_id,"impact_scene":{"path_index":0,"candidate_index":0}},
    });
    let candidate_evidence = client.tool("hetu_get_management_operation", candidate_request.clone()).await;
    assert_eq!(candidate_evidence["data"]["evidence"]["content"], candidate_body, "{candidate_evidence}");
    let mut fabricated = candidate_request.clone();
    fabricated["source"]["impact_scene"]["candidate_index"] = json!(1);
    assert_eq!(client.tool("hetu_get_management_operation", fabricated).await["error"]["code"], "not_found");
    let approved_impact = client.tool("hetu_record_management_decision", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],"proposal_id":affected["data"]["proposal_id"],
        "proposal_sha256":affected["data"]["proposal_sha256"],"expected_state_revision":affected["data"]["state_revision"],
        "decision":"approve","authorization_note":"隔离夹具确认此章改动。","operation_key":"approve-impact",
    })).await;
    assert_eq!(approved_impact["data"]["state"], "approved", "{approved_impact}");
    author(&target_kernel, "documents.save", json!({
        "document_id":script_id,"base_revision_id":scene["document_ref"]["revision_id"],
        "content":"EXT. 灯塔 - 黎明\n\n渡口无人。","source_format":"fountain","operation_key":"new-scene",
    }));
    let historical = client.tool("hetu_get_management_operation", candidate_request).await;
    assert_eq!(historical, candidate_evidence);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.state", state_request)).await["error"]["code"], "revision_conflict");
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.state", scene_basis_request)).await["error"]["code"], "revision_conflict");
    let stale_impact = client.tool("hetu_execute_management_operation", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],"proposal_id":affected["data"]["proposal_id"],
        "proposal_sha256":affected["data"]["proposal_sha256"],"operation_key":"stale-impact",
    })).await;
    assert_eq!(stale_impact["error"]["code"], "revision_conflict", "{stale_impact}");
    assert_eq!(author(&source_kernel, "documents.get", json!({"document_id":chapter_ref["document_id"]}))["content"], "灯塔亮了🌿。");
    let latest_canon = author(&source_kernel, "blueprints.get", json!({"work_ref":source["work_ref"]}));
    let updated_canon = author(&source_kernel, "blueprints.save", json!({
        "work_ref":source["work_ref"],"expected":latest_canon["binding"]["blueprint_ref"],
        "typed_changes":[{"type":"upsert_location","entity":{"location_id":place,"name":"旧灯塔",
            "aliases":[],"interior_exterior":"exterior","description":"","archived":false}}],
        "operation_key":"update-canon"
    }));
    let mut current_canon = canon_ref.clone();
    current_canon["blueprint_revision"] = updated_canon["revision"].clone();
    current_canon["blueprint_sha256"] = updated_canon["sha256"].clone();
    let stale_canon = client.tool("hetu_call_action", registered_scene(&current_canon)).await;
    let path = &stale_canon["data"]["impact"][0];
    assert_eq!(path["status"], "canon_revision_changed", "{stale_canon}");
    assert_eq!(path["scripts"][0]["registered_canon_ref"]["revision"], canon["revision"]);
    assert_eq!(path["scripts"][0]["scenes"][0]["document_ref"], scene["document_ref"]);
    assert_eq!(path["scripts"][0]["script_changed"], true);

    let nested = author(&video_kernel, "video.media.save", json!({
        "work_ref":video_work,"video_episode_id":video_episode["episode"]["video_episode_id"],
        "title":"复用部分源片的试剪","asset_ref":recut["media"]["asset_ref"],"purpose":"clip",
        "stream_index":0,"time_base":{"numerator":1,"denominator":1000},"duration_ticks":4000,
        "clip_mappings":[{"source_media_ref":recut["media_ref"],
            "source_range":{"start_tick":100,"end_tick":500},"output_range":{"start_tick":200,"end_tick":400}}],
        "operation_key":"forward-nested-recut"
    }));
    let mut forward_coverage = impact_input.clone();
    forward_coverage["related_management_refs"] = json!([target_grant, video_grant]);
    forward_coverage["selection"]["impact"][0]["include_media_coverage"] = json!(true);
    forward_coverage["selection"]["impact"][0]["production"] = json!({
        "link_id":production["link"]["link_id"],
        "media_ids":[media["media_ref"]["media_id"],recut["media_ref"]["media_id"],nested["media_ref"]["media_id"]]
    });
    let coverage = client.tool("hetu_call_action", action("hetu.work_changes.baseline", forward_coverage.clone())).await;
    assert_eq!(coverage["status"], "succeeded", "{coverage}");
    let rows = coverage["data"]["impact"][0]["media"].as_array().unwrap();
    assert_eq!(rows[0]["status"], "registered");
    assert_eq!(rows[0]["untraced_ranges"], json!([]));
    assert_eq!(rows[1]["untraced_ranges"], json!([
        {"start_tick":0,"end_tick":200},{"start_tick":600,"end_tick":4000}
    ]));
    assert_eq!(rows[1]["clips"][0]["source_untraced_ranges"], json!([]));
    assert_eq!(rows[2]["status"], "partially_registered");
    assert_eq!(rows[2]["untraced_ranges"], json!([{"start_tick":0,"end_tick":4000}]));
    assert_eq!(rows[2]["clips"][0]["source_untraced_ranges"], json!([{"start_tick":100,"end_tick":200}]));
    let state = client.tool("hetu_call_action", read_discovered_state(&coverage)).await;
    assert_eq!(state["data"]["state"]["impact"], coverage["data"]["impact"], "{state}");
    let mut unrelated = forward_coverage.clone();
    unrelated["selection"]["impact"][0]["byte_start"] = span["byte_end"].clone();
    unrelated["selection"]["impact"][0]["byte_end"] = json!("灯塔亮了🌿。".len());
    let unmapped = client.tool("hetu_call_action", action("hetu.work_changes.baseline", unrelated)).await;
    assert_eq!(unmapped["data"]["impact"][0]["media"][0]["untraced_ranges"],
        json!([{"start_tick":0,"end_tick":4000}]), "{unmapped}");
    forward_coverage["related_management_refs"] = json!([target_grant]);
    let forbidden = client.tool("hetu_call_action", action("hetu.work_changes.baseline", forward_coverage)).await;
    assert_eq!(forbidden["error"]["code"], "forbidden", "{forbidden}");
    let reverse_list = json!({"management_ref":source_grant,"related_management_ref":target_grant,
        "work_ref":source["work_ref"]});
    let reverse = client.tool("hetu_read_work_links", reverse_list.clone()).await;
    assert_eq!(reverse["status"], "succeeded", "{reverse}");
    assert_eq!(reverse["data"]["links"].as_array().unwrap().len(), 1);
    assert_eq!(reverse["data"]["links"][0]["direction"], "outgoing");
    assert_eq!(reverse["data"]["links"][0]["link"], link["link"]);
    let mut reverse_detail = reverse_list.clone();
    reverse_detail["link_id"] = link["link"]["link_id"].clone();
    reverse_detail["revision"] = json!(1);
    let reverse = client.tool("hetu_read_work_link", reverse_detail.clone()).await;
    assert_eq!(reverse["data"]["related_work"]["summary"]["fixed_ref"], target, "{reverse}");
    let mut outside_source = reverse_list;
    outside_source["work_ref"] = work.clone();
    assert_eq!(client.tool("hetu_read_work_links", outside_source).await["error"]["code"], "forbidden");

    let local = author(&source_kernel, "drama.projects.create", json!({
        "title":"同工作区改编","operation_key":"listed-local-drama"
    }));
    let works = author(&source_kernel, "works.list", json!({"kind":"drama"}));
    let local = works["works"].as_array().unwrap().iter()
        .find(|row| row["work_ref"]["object_id"] == local["project"]["project_id"]).unwrap();
    let local_grant = grant(&source_kernel, &local["work_ref"], "list-local");
    let local_link = author(&source_kernel, "work_links.create", json!({
        "source_ref":source,"target_ref":local["fixed_ref"],"relation":"adaptation","operation_key":"list-local-link"
    }));
    let batch = json!({"management_ref":source_grant,"related_management_refs":[local_grant,video_grant,target_grant],
        "work_ref":source["work_ref"],"limit":1});
    let first = client.tool("hetu_read_work_links", batch.clone()).await;
    assert_eq!(first["status"], "succeeded", "{first}");
    let checked = first["data"]["checked_target_work_refs"].as_array().unwrap();
    assert_eq!(checked.len(), 3);
    assert!(checked.contains(&local["work_ref"]) && checked.contains(&work) && checked.contains(video_work));
    for reference in [&local_grant, &video_grant, &target_grant] {
        assert!(!first.to_string().contains(reference["grant_id"].as_str().unwrap()));
    }
    let mut next = batch.clone();
    next["cursor"] = first["data"]["next_cursor"].clone();
    assert!(next["cursor"].is_string(), "{first}");
    next["related_management_refs"].as_array_mut().unwrap().reverse();
    let second = client.tool("hetu_read_work_links", next.clone()).await;
    assert_eq!(second["status"], "succeeded", "{second}");
    assert!(second["data"]["next_cursor"].is_null());
    let links: BTreeSet<_> = [&first, &second].into_iter().map(|page|
        page["data"]["links"][0]["link"]["link_id"].as_str().unwrap()
    ).collect();
    assert_eq!(links, BTreeSet::from([
        local_link["link"]["link_id"].as_str().unwrap(), link["link"]["link_id"].as_str().unwrap()
    ]));
    let mut narrowed = next.clone();
    narrowed["related_management_refs"] = json!([local_grant,target_grant]);
    assert_eq!(client.tool("hetu_read_work_links", narrowed).await["error"]["code"], "cursor_invalid");
    author(&source_kernel, "work_links.set_archived", json!({
        "work_ref":local["work_ref"],"link_ref":link_ref(&local_link),"archived":true,"operation_key":"list-local-archive"
    }));
    assert_eq!(client.tool("hetu_read_work_links", next).await["error"]["code"], "cursor_invalid");
    let mut archived = batch.clone();
    archived["include_archived"] = json!(true);
    archived["limit"] = json!(10);
    let archive = client.tool("hetu_read_work_links", archived).await;
    assert!(archive["data"]["links"].as_array().unwrap().iter().any(|row|
        row["link"]["link_id"] == local_link["link"]["link_id"] && row["link"]["archived"] == true));
    author(&source_kernel, "collaboration.revoke_management", json!({
        "client_adapter":"codex","grant_id":local_grant["grant_id"],"collaboration_path":directory,
        "operation_key":"list-local-revoke"
    }));
    grant(&source_kernel, &local["work_ref"], "list-local-regrant");
    assert_eq!(client.tool("hetu_read_work_links", batch).await["error"]["code"], "forbidden");

    let original = author(&source_kernel, "novels.get", json!({}));
    let mut metadata = original["novel"]["metadata"].clone();
    metadata["title"] = json!("原著新版");
    author(&source_kernel, "novels.update", json!({"expected":{"revision":original["revision"],"sha256":original["sha256"]},
        "metadata":metadata,"operation_key":"rename"}));
    let newer = author(&source_kernel, "works.get", json!({"work_ref":source["work_ref"]}))["summary"]["fixed_ref"].clone();
    let old = client.tool("hetu_read_work_link", read.clone()).await;
    assert_eq!(old["data"]["related_has_newer_revision"], true);
    assert_eq!(old["data"]["related_work"]["summary"]["fixed_ref"], source);
    let update = |key| prepare("hetu.work_links.update_source", json!({"work_ref":work,"link_ref":link_ref(link),
        "source_ref":newer,"target_ref":target,"operation_key":key}), key);
    let updated = client.tool("hetu_prepare_management_operation", update("newer")).await;
    let concurrent = client.tool("hetu_prepare_management_operation", update("concurrent")).await;
    approve(&updated, "approve-newer");
    approve(&concurrent, "approve-concurrent");
    let written = client.tool("hetu_execute_management_operation", execute(&updated, "execute-newer")).await;
    assert_eq!(written["status"], "succeeded", "{written}");
    let conflict = client.tool("hetu_execute_management_operation", execute(&concurrent, "execute-concurrent")).await;
    assert_eq!(conflict["error"]["code"], "revision_conflict", "{conflict}");
    let stale = client.tool("hetu_prepare_management_operation", update("stale")).await;
    assert_eq!(stale["error"]["code"], "revision_conflict", "{stale}");
    let latest = &written["data"]["result"];
    assert_eq!(latest["link"]["canon_mappings"], link["link"]["canon_mappings"]);
    let clear = prepare("hetu.work_links.update_source", json!({"work_ref":work,"link_ref":link_ref(latest),
        "source_ref":newer,"target_ref":target,"passage_mappings":[],"canon_mappings":[],"operation_key":"clear-mappings"}), "prepare-clear");
    let cleared = client.tool("hetu_prepare_management_operation", clear).await;
    assert_eq!(cleared["status"], "succeeded", "{cleared}");
    approve(&cleared, "approve-clear");
    let cleared = client.tool("hetu_execute_management_operation", execute(&cleared, "execute-clear")).await;
    assert_eq!(cleared["data"]["result"]["link"]["revision"], 3, "{cleared}");
    assert!(cleared["data"]["result"]["link"]["passage_mappings"].is_null());
    assert!(cleared["data"]["result"]["link"]["canon_mappings"].is_null());
    let historical = client.tool("hetu_read_work_link", read.clone()).await;
    assert_eq!(historical["data"]["link"]["canon_mappings"][0]["entity_ref"], canon_ref);
    let current_target = author(&target_kernel, "works.get", json!({"work_ref":work}))["summary"]["fixed_ref"].clone();
    let parallel = client.tool("hetu_prepare_management_operation", prepare("hetu.work_links.create", json!({
        "source_ref":source,"target_ref":current_target,"relation":"adaptation","operation_key":"parallel-adaptation"
    }), "prepare-parallel-adaptation")).await;
    approve(&parallel, "approve-parallel-adaptation");
    let parallel = client.tool("hetu_execute_management_operation", execute(&parallel, "execute-parallel-adaptation")).await;
    assert_eq!(parallel["status"], "succeeded", "{parallel}");
    let ambiguous = client.tool("hetu_call_action", discovery).await;
    assert_eq!(ambiguous["error"]["code"], "invalid_input", "{ambiguous}");
    assert!(ambiguous["error"]["message"].as_str().unwrap().contains("多条活动关联"));

    create["operation_key"] = json!("prepare-revoked");
    create["input"]["relation"] = json!("reference");
    create["input"].as_object_mut().unwrap().remove("passage_mappings");
    create["input"].as_object_mut().unwrap().remove("canon_mappings");
    let revoked = client.tool("hetu_prepare_management_operation", create).await;
    approve(&revoked, "approve-before-revoke");
    author(&source_kernel, "collaboration.revoke_management", json!({"client_adapter":"codex",
        "grant_id":source_grant["grant_id"],"collaboration_path":directory,"operation_key":"revoke"}));
    grant(&source_kernel, &source["work_ref"], "grant-again");
    let denied = client.tool("hetu_execute_management_operation", execute(&revoked, "execute-revoked")).await;
    assert_eq!(denied["error"]["code"], "forbidden", "{denied}");
    let stale_grant = client.tool("hetu_read_work_link", read).await;
    assert_eq!(stale_grant["error"]["code"], "forbidden", "{stale_grant}");
    assert_eq!(client.tool("hetu_read_work_link", reverse_detail).await["error"]["code"], "forbidden");
    let mut pending_media_input = media_input;
    pending_media_input["title"] = json!("未提交的第二份源片");
    pending_media_input["operation_key"] = json!("pending-media");
    let pending_media = client.tool("hetu_prepare_management_operation",
        video_prepare("hetu.video.media.save", pending_media_input, "prepare-pending-media")).await;
    approve_video(&pending_media, "approve-pending-media");
    author(&target_kernel, "collaboration.revoke_management", json!({"client_adapter":"codex",
        "grant_id":target_grant["grant_id"],"collaboration_path":directory,"operation_key":"revoke-drama"}));
    grant(&target_kernel, &work, "grant-drama-again");
    let denied_media = client.tool("hetu_execute_management_operation",
        video_execute(&pending_media, "execute-pending-media")).await;
    assert_eq!(denied_media["error"]["code"], "forbidden", "{denied_media}");
    assert_eq!(author(&video_kernel, "video.media.list", json!({"work_ref":video_work}))["items"]
        .as_array().unwrap().len(), 3);
    std::fs::rename(&source_path, root.path().join("移走的原著")).unwrap();
    client.close().await;
    let mut resumed = Client::start_stable(&directory);
    resumed.rpc("server/discover", json!({})).await;
    assert_eq!(resumed.tool("hetu_execute_management_operation", execute(&created, "execute")).await["error"]["code"], "forbidden");
    assert_eq!(resumed.tool("hetu_execute_management_operation", media_execution).await, media_result);
    for (revision, expected) in [(1, source), (2, newer)] {
        let snapshot = author(&target_kernel, "work_links.get", json!({
            "work_ref":work,"link_id":link["link"]["link_id"],"revision":revision
        }));
        assert_eq!(snapshot["related_status"], "snapshot");
        assert_eq!(snapshot["related_work"]["kind"], "work_profile");
        assert_eq!(snapshot["related_work"]["summary"]["fixed_ref"], expected);
        assert_eq!(snapshot["passage_evidence"][0]["quote"], "灯塔亮了🌿");
        assert!(snapshot["related_has_newer_revision"].is_null());
    }
    let cleared_link = author(&target_kernel, "work_links.get", json!({
        "work_ref":work,"link_id":link["link"]["link_id"],"revision":3
    }));
    assert!(cleared_link["passage_evidence"].is_null());
    resumed.close().await;
}

#[tokio::test]
async fn stable_link_details_keep_scope_and_prepare_archive_without_gui() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("关联作品");
    let kernel = Kernel::open(json!({"workspace_path":workspace,"mode":"author","create":{"title":"原著固定名","locale":"zh-CN","operation_key":"init"}})).unwrap();
    let author = |name: &str, input: Value| {
        let result = kernel.request(
            json!({"action":format!("hetu.{name}"),"contract_revision":"1","input":input}),
        );
        assert_eq!(result["status"], "succeeded", "{result}");
        result["data"].clone()
    };
    let source = author("works.list", json!({}))["works"][0]["fixed_ref"].clone();
    let drama = author(
        "drama.projects.create",
        json!({"title":"改编剧本","operation_key":"drama"}),
    );
    let reference = json!({"workspace_id":kernel.scope(),"kind":"drama","object_id":drama["project"]["project_id"]});
    let target = author("works.get", json!({"work_ref":reference}))["summary"]["fixed_ref"].clone();
    let link = author(
        "work_links.create",
        json!({"source_ref":source,"target_ref":target,"relation":"adaptation","operation_key":"link"}),
    );
    let directory = root.path().join("隔离授权");
    let grant = author("collaboration.authorize_workspace",json!({"work_ref":reference,"client_adapter":"codex","collaboration_path":directory,"operation_key":"grant"}))["management_ref"].clone();
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let read = client.tool("hetu_read_work_link",json!({"management_ref":grant,"work_ref":reference,"link_id":link["link"]["link_id"],"revision":1})).await;
    assert_eq!(read["status"], "succeeded", "{read}");
    assert_eq!(read["data"]["related_status"], "requires_authorization");
    assert_eq!(read["data"]["related_title"], "原著固定名");
    assert!(read["data"]["related_work"].is_null());
    let related_grant = author("collaboration.authorize_workspace",json!({"work_ref":source["work_ref"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"related-grant"}))["management_ref"].clone();
    let both = client
        .tool(
            "hetu_read_work_link",
            json!({"management_ref":grant,"related_management_ref":related_grant,
        "work_ref":reference,"link_id":link["link"]["link_id"],"revision":1}),
        )
        .await;
    assert_eq!(both["status"], "succeeded", "{both}");
    assert_eq!(both["data"]["related_work"]["summary"]["fixed_ref"], source);
    let wrong_endpoint = client
        .tool(
            "hetu_read_work_link",
            json!({"management_ref":grant,"related_management_ref":grant,
        "work_ref":reference,"link_id":link["link"]["link_id"]}),
        )
        .await;
    assert_eq!(wrong_endpoint["error"]["code"], "forbidden");
    let proposal = client.tool("hetu_prepare_management_operation",json!({"management_ref":grant,"action":"hetu.work_links.set_archived", "input":{
        "work_ref":reference,"link_ref":{"link_id":link["link"]["link_id"],"revision":1,"sha256":link["sha256"]},"archived":true,"operation_key":"archive"},
        "summary":"解除当前关联并保留历史","operation_key":"prepare"})).await;
    assert_eq!(proposal["status"], "succeeded", "{proposal}");
    assert_eq!(proposal["data"]["preview"]["link"]["archived"], true);
    let denied = client.tool("hetu_execute_management_operation",json!({"management_ref":grant,"proposal_id":proposal["data"]["proposal_id"],"proposal_sha256":proposal["data"]["proposal_sha256"],"operation_key":"unapproved"})).await;
    assert_eq!(denied["error"]["code"], "hetu.author_confirmation_required");
    let forged = client.tool("hetu_read_work_link",json!({"management_ref":grant,"work_ref":source["work_ref"],"link_id":link["link"]["link_id"]})).await;
    assert_eq!(forged["error"]["code"], "forbidden");
    client.close().await;
}

#[tokio::test]
async fn stable_cross_work_proposal_checks_exact_grants_at_commit_and_recovery() {
    let (root, kernel) = setup();
    let author = |name, input| {
        let result = call(&kernel, name, input);
        assert_eq!(result["status"], "succeeded", "{result}");
        result["data"].clone()
    };
    let fixed = |kind| author("works.list", json!({"kind":kind}))["works"][0]["fixed_ref"].clone();
    let read_document = |id: &Value| author("documents.get", json!({"document_id":id}));
    let created = document(&kernel, "impact-plan-document");
    let doc_id = &created["document"]["document_id"];
    author("drama.projects.create", json!({"title":"灯塔改编","operation_key":"impact-drama"}));
    let video = author("video.projects.create", json!({
        "title":"灯塔制作","brief":"","language_tag":"zh-CN","operation_key":"impact-video"
    }));
    let novel = fixed("novel");
    let drama = fixed("drama");
    let video_before = fixed("video");
    let work = &novel["work_ref"];
    let video_work = &video["work_ref"];
    let adaptation = author("work_links.create", json!({
        "source_ref":novel,"target_ref":drama,"relation":"adaptation","operation_key":"adaptation"
    }));
    let production = author("work_links.create", json!({
        "source_ref":drama,"target_ref":video_before,"relation":"production","operation_key":"production"
    }));
    let directory = root.path().join("隔离授权");
    let authorize = |work: &Value, key| author("collaboration.authorize_workspace", json!({
        "work_ref":work,"client_adapter":"codex","collaboration_path":directory,"operation_key":key
    }))["management_ref"].clone();
    let novel_grant = authorize(work, "grant-novel");
    let drama_grant = authorize(&drama["work_ref"], "grant-drama");
    let video_grant = authorize(video_work, "grant-video");
    let grants = json!([drama_grant, video_grant]);
    let plan_input = |key| {
        let old = read_document(doc_id);
        let doc = json!({"document_id":doc_id,"revision_id":old["revision"]["revision_id"],"sha256":old["revision"]["sha256"]});
        let baseline = author("work_changes.baseline", json!({"work_ref":work,"selection":{
            "document_ids":[doc_id],"impact":[{
                "document_ref":doc,"byte_start":0,"byte_end":1,
                "adaptation_link_id":adaptation["link"]["link_id"],
                "production":{"link_id":production["link"]["link_id"]}
            }]
        }}))["baseline"].clone();
        let mut change = json!({"work_ref":work,"baseline":baseline,"documents":[{
            "document_ref":doc,"patches":[{"byte_start":0,"byte_end":1,"quote":"#","replacement":"!"}]
        }]});
        change["preview_sha256"] = author("work_changes.preview", change.clone())["preview"]["preview_sha256"].clone();
        change["operation_key"] = json!(key);
        json!({"management_ref":novel_grant,"related_management_refs":grants,
            "action":"hetu.work_changes.apply","input":change,"summary":"替换正文首个标记","operation_key":key})
    };
    let prepared_input = plan_input("fixed-change");
    let transform = json!({
        "work_ref":work,
        "baseline":prepared_input["input"]["baseline"],
        "method":{"runtime":"rhai-1.27.0/1","source":r##"
            let doc = state.documents[0];
            let path = state.impact[0];
            let replacement = if path.production.target_ref.work_ref.kind == "video" { "!" } else { "?" };
            #{documents: [#{document_ref: doc.document_ref, patches: [#{
                byte_start: 0, byte_end: 1, quote: "#", replacement: replacement
            }]}]}
        "##},
        "parameters":{}
    });
    let without_video = |mut input: Value| {
        input["related_management_refs"] = json!([drama_grant]);
        input
    };
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let action = |name, input| json!({"action":name,"input":input});
    let mut trial_input = transform.clone();
    trial_input["management_ref"] = novel_grant.clone();
    trial_input["related_management_refs"] = grants.clone();
    let trial_result = client.tool("hetu_call_action", action("hetu.work_changes.transform", trial_input)).await;
    assert_eq!(trial_result["status"], "succeeded", "{trial_result}");
    let trial = &trial_result["data"];
    let preview_action = "hetu.work_changes.preview";
    let discovery = client.tool("hetu_inspect_collaboration", json!({
        "action":preview_action
    })).await;
    assert_eq!(discovery["data"]["actions"][0]["name"], preview_action, "{discovery}");
    let mut preview_input = trial["change_input"].clone();
    preview_input["management_ref"] = novel_grant.clone();
    preview_input["related_management_refs"] = grants.clone();
    let mismatch = client.tool("hetu_call_action", action(preview_action, without_video(preview_input.clone()))).await;
    assert_eq!(mismatch["error"]["code"], "forbidden", "{mismatch}");
    let preview = client.tool("hetu_call_action", action(preview_action, preview_input)).await;
    assert_eq!(preview["status"], "succeeded", "{preview}");
    assert_eq!(preview["data"]["preview"], trial["preview"]);
    let use_action = "hetu.work_changes.methods.record_use";
    let list_uses = "hetu.work_changes.methods.list_uses";
    let use_goal = "复核制作标记";
    let trial_use_input = json!({"management_ref":novel_grant,"related_management_refs":grants,
        "work_ref":work,"outcome":"trial","transform":transform,"preview_sha256":trial["preview"]["preview_sha256"],
        "goal":use_goal,"operation_key":"register-impact-trial"});
    let missing_trial = client.tool("hetu_call_action", action(use_action, without_video(trial_use_input.clone()))).await;
    assert_eq!(missing_trial["error"]["code"], "forbidden", "{missing_trial}");
    let recorded_trial = client.tool("hetu_call_action", action(use_action, trial_use_input.clone())).await;
    assert_eq!(recorded_trial["data"]["record"]["goal"], use_goal, "{recorded_trial}");
    assert_eq!(recorded_trial["data"]["record"]["evidence"]["execution"], trial["execution"]);
    assert_eq!(client.tool("hetu_call_action", action(use_action, trial_use_input)).await, recorded_trial);
    let result_input = |outcome, key| json!({
        "work_ref":work,"outcome":outcome,"trial_ref":recorded_trial["data"]["use_ref"],"operation_key":key
    });
    let save_action = "hetu.work_changes.methods.save";
    let mut save_arguments = json!({
        "transform":transform,
        "preview_sha256":trial["preview"]["preview_sha256"],
        "title":"按制作依据替换首个标记",
        "operation_key":"save-fixed-impact-method"
    });
    let mut save_input = save_arguments.clone();
    save_input["management_ref"] = novel_grant.clone();
    save_input["related_management_refs"] = grants.clone();
    let denied = client.tool("hetu_call_action", action(save_action, without_video(save_input.clone()))).await;
    assert_eq!(denied["error"]["code"], "forbidden", "{denied}");
    let saved = client.tool("hetu_call_action", action(save_action, save_input.clone())).await;
    assert_eq!(saved["status"], "succeeded", "{saved}");
    let saved_method = &saved["data"];
    assert_eq!(saved_method["record"]["actor_ref"], "actor_00000000-0000-4000-8000-000000000002");
    let get_input = json!({"management_ref":novel_grant,"work_ref":work,"method_ref":saved_method["method_ref"]});
    let list_input = json!({"management_ref":novel_grant,"work_ref":work});
    let listed = client.tool("hetu_call_action", action("hetu.work_changes.methods.list", list_input.clone())).await;
    assert_eq!(listed["data"]["methods"][0]["method_ref"], saved_method["method_ref"], "{listed}");
    let read = client.tool("hetu_call_action", action("hetu.work_changes.methods.get", get_input.clone())).await;
    assert_eq!(read["data"]["record"], saved_method["record"], "{read}");
    let package = client.tool("hetu_call_action", action("hetu.work_changes.methods.skill_package", json!({
        "management_ref":novel_grant,"work_ref":work,"method_ref":saved_method["method_ref"],
        "name":"fixed-impact","parameter_guide":"按当前作品选择关联依据"
    }))).await;
    assert_eq!(package["data"]["method_sha256"], trial["execution"]["method_sha256"], "{package}");
    assert_eq!(package["data"]["files"].as_array().unwrap().len(), 2);

    let settings = hetu_core::local_settings::LocalSettings::open(&directory.join("local-settings")).unwrap();
    settings.host(json!({"method":"update","input":{
        "expected_revision":1,"patch":{"execution_mode":"confirm"},"operation_key":"confirm-method-save"
    }})).unwrap();
    save_arguments["title"] = json!("复核后保留的制作依据方法");
    save_arguments["operation_key"] = json!("confirm-fixed-impact-method");
    let mut blocked_save = save_input.clone();
    blocked_save["operation_key"] = save_arguments["operation_key"].clone();
    let blocked = client.tool("hetu_call_action", action(save_action, blocked_save)).await;
    assert_eq!(blocked["error"]["code"], "hetu.execution_confirmation_required", "{blocked}");
    let prepare = "hetu_prepare_management_operation";
    let decide = "hetu_record_management_decision";
    let execute = "hetu_execute_management_operation";
    let method_proposal_args = |key| json!({"management_ref":novel_grant,"related_management_refs":grants,
        "action":save_action,"input":save_arguments,"summary":"留存确切试算方法","operation_key":key});
    let method_proposal = client.tool(prepare, method_proposal_args("prepare-method")).await;
    assert_eq!(method_proposal["status"], "succeeded", "{method_proposal}");
    assert_eq!(method_proposal["data"]["work_change_review"]["preview_sha256"], trial["preview"]["preview_sha256"]);
    assert_eq!(client.tool("hetu_call_action", action("hetu.work_changes.methods.list", list_input)).await["data"]["methods"].as_array().unwrap().len(), 1);
    let method_operation = |proposal: &Value, key: &str| json!({"management_ref":novel_grant,"related_management_refs":grants,
        "proposal_id":proposal["data"]["proposal_id"],"proposal_sha256":proposal["data"]["proposal_sha256"],"operation_key":key});
    let restricted_view = client.tool("hetu_call_action", action("hetu.agent_operations.get", json!({
        "management_ref":novel_grant,"proposal_id":method_proposal["data"]["proposal_id"],
        "proposal_sha256":method_proposal["data"]["proposal_sha256"]
    }))).await;
    assert_eq!(restricted_view["data"]["work_change_review"], json!({"impact_requires_authorization":true}));
    assert_eq!(restricted_view["data"]["input"], json!({"work_ref":work}));
    assert!(restricted_view["data"]["preview"].is_null());
    let method_execute = method_operation(&method_proposal, "execute-method");
    assert_eq!(client.tool(execute, method_execute.clone()).await["error"]["code"], "hetu.author_confirmation_required");
    let method_decision = |proposal: &Value, key: &str| {
        let mut input = method_operation(proposal, key);
        input["expected_state_revision"] = proposal["data"]["state_revision"].clone();
        input["decision"] = json!("approve");
        input["authorization_note"] = json!("隔离验收确认留存此方法");
        input
    };
    let approved_method = client.tool(decide, method_decision(&method_proposal, "approve-method")).await;
    assert_eq!(approved_method["data"]["state"], "approved", "{approved_method}");
    assert_eq!(client.tool(execute, without_video(method_execute.clone())).await["error"]["code"], "forbidden");
    let executed_method = client.tool(execute, method_execute.clone()).await;
    assert_eq!(executed_method["data"]["state"], "executed", "{executed_method}");
    assert_eq!(executed_method["data"]["result"]["record"]["title"], save_arguments["title"]);
    let old_method = client.tool(prepare, method_proposal_args("prepare-old-method")).await;
    assert_eq!(old_method["status"], "succeeded", "{old_method}");
    let approved_old = client.tool(decide, method_decision(&old_method, "approve-old-method")).await;
    assert_eq!(approved_old["data"]["state"], "approved", "{approved_old}");

    let mut failed_transform = transform.clone();
    failed_transform["method"]["source"] = json!("throw \"无法处理此试算\";");
    let failed_use = json!({"work_ref":work,"outcome":"failed","transform":failed_transform,
        "error_code":"hetu.work_transform_failed","goal":use_goal,"operation_key":"register-impact-failure"});
    let declined_use = result_input("declined", "register-impact-declined");
    let use_proposal_args = |input: Value, key: &str| json!({
        "management_ref":novel_grant,"related_management_refs":grants,
        "action":use_action,"input":input,"summary":"留存固定使用记录","operation_key":key
    });
    let retained_trial = json!({"work_ref":work,"outcome":"trial","transform":transform,
        "preview_sha256":trial["preview"]["preview_sha256"],"goal":use_goal,
        "retain_method_title":"应用时一并留存的方法","operation_key":"retain-trial-and-method"});
    let mut wrong_preview = retained_trial.clone();
    wrong_preview["preview_sha256"] = json!("0".repeat(64));
    let denied = client.tool(prepare, use_proposal_args(wrong_preview, "prepare-wrong-retention")).await;
    assert_eq!(denied["error"]["code"], "revision_conflict", "{denied}");
    let retained_plan = client.tool(prepare, use_proposal_args(retained_trial, "prepare-retained-trial")).await;
    assert_eq!(retained_plan["status"], "succeeded", "{retained_plan}");
    let planned_method = &retained_plan["data"]["preview"]["record"]["evidence"]["retained_method"];
    assert_eq!(planned_method["title"], "应用时一并留存的方法");
    assert_eq!(retained_plan["data"]["work_change_review"]["preview_sha256"], trial["preview"]["preview_sha256"]);
    let retained_get = json!({"management_ref":novel_grant,"work_ref":work,"method_ref":planned_method["method_ref"]});
    let get_method = "hetu.work_changes.methods.get";
    assert_eq!(client.tool("hetu_call_action", action(get_method, retained_get.clone())).await["error"]["code"], "not_found");
    let retained_approval = client.tool(decide, method_decision(&retained_plan, "approve-retained-trial")).await;
    assert_eq!(retained_approval["data"]["state"], "approved", "{retained_approval}");
    let retained_execution = method_operation(&retained_plan, "execute-retained-trial");
    assert_eq!(client.tool(execute, without_video(retained_execution.clone())).await["error"]["code"], "forbidden");
    let retained_result = client.tool(execute, retained_execution.clone()).await;
    assert_eq!(retained_result["data"]["state"], "executed", "{retained_result}");
    let retained_receipt = &retained_result["data"]["result"];
    assert_eq!(retained_receipt["record"]["evidence"]["retained_method"], *planned_method);
    assert_eq!(client.tool(execute, retained_execution).await, retained_result);
    let retained_read = client.tool("hetu_call_action", action(get_method, retained_get)).await;
    assert_eq!(retained_read["data"]["record"]["execution"], trial["execution"]);
    let mut direct_declined = declined_use.clone();
    direct_declined["management_ref"] = novel_grant.clone();
    direct_declined["related_management_refs"] = grants.clone();
    let blocked_use = client.tool("hetu_call_action", action(use_action, direct_declined)).await;
    assert_eq!(blocked_use["error"]["code"], "hetu.execution_confirmation_required", "{blocked_use}");
    let missing_declined = client.tool(prepare, without_video(use_proposal_args(declined_use.clone(), "prepare-declined"))).await;
    assert_eq!(missing_declined["error"]["code"], "forbidden", "{missing_declined}");
    let use_list_input = json!({"management_ref":novel_grant,"work_ref":work,"goal":use_goal});
    let mut usage_receipts = Vec::new();
    for (index, use_input) in [failed_use, declined_use].into_iter().enumerate() {
        let planned_use = client.tool(prepare, use_proposal_args(use_input.clone(), &format!("prepare-use-{index}"))).await;
        assert_eq!(planned_use["status"], "succeeded", "{planned_use}");
        assert_eq!(planned_use["data"]["preview"]["record"]["outcome"], use_input["outcome"]);
        let restricted = client.tool("hetu_call_action", action("hetu.agent_operations.get", json!({
            "management_ref":novel_grant,"proposal_id":planned_use["data"]["proposal_id"]
        }))).await;
        assert_eq!(restricted["data"]["work_change_review"]["impact_requires_authorization"], true, "{restricted}");
        assert!(restricted["data"]["preview"].is_null());
        let decision = method_decision(&planned_use, &format!("decide-use-{index}"));
        let approval = client.tool(decide, decision).await;
        assert_eq!(approval["data"]["state"], "approved", "{approval}");
        let execution = method_operation(&planned_use, &format!("execute-use-{index}"));
        assert_eq!(client.tool(execute, without_video(execution.clone())).await["error"]["code"], "forbidden");
        let recorded = client.tool(execute, execution).await;
        assert_eq!(recorded["data"]["result"]["record"]["goal"], use_goal, "{recorded}");
        usage_receipts.push(recorded);
    }

    let replay_input = json!({"management_ref":novel_grant,"related_management_refs":grants,
        "work_ref":work,"method_ref":planned_method["method_ref"]});
    let refused = client.tool(prepare, without_video(prepared_input.clone())).await;
    assert_eq!(refused["error"]["code"], "forbidden", "{refused}");
    let prepared = client.tool(prepare, prepared_input.clone()).await;
    assert_eq!(prepared["status"], "succeeded", "{prepared}");
    let mut execute_input = json!({"management_ref":novel_grant,"related_management_refs":grants,
        "proposal_id":prepared["data"]["proposal_id"],"proposal_sha256":prepared["data"]["proposal_sha256"],
        "operation_key":"execute-fixed-change"});
    let mut decision = execute_input.clone();
    decision["operation_key"] = json!("decide-fixed-change");
    decision["decision"] = json!("approve");
    decision["authorization_note"] = json!("隔离验收批准确切原著改动");
    decision["expected_state_revision"] = prepared["data"]["state_revision"].clone();
    assert_eq!(client.tool(execute, execute_input.clone()).await["error"]["code"], "hetu.author_confirmation_required");
    assert_eq!(client.tool(decide, without_video(decision.clone())).await["error"]["code"], "forbidden");
    let approved = client.tool(decide, decision.clone()).await;
    assert_eq!(approved["data"]["state"], "approved", "{approved}");
    assert_eq!(client.tool(execute, without_video(execute_input.clone())).await["error"]["code"], "forbidden");
    let before = read_document(doc_id);
    assert!(before["content"].as_str().unwrap().starts_with('#'));
    let stale = client.tool(prepare, plan_input("stale-change")).await;
    assert_eq!(stale["status"], "succeeded", "{stale}");
    let mut stale_decision = decision;
    stale_decision["proposal_id"] = stale["data"]["proposal_id"].clone();
    stale_decision["proposal_sha256"] = stale["data"]["proposal_sha256"].clone();
    stale_decision["operation_key"] = json!("decide-stale");
    assert_eq!(client.tool(decide, stale_decision).await["data"]["state"], "approved");
    let committed = client.tool(execute, execute_input.clone()).await;
    assert_eq!(committed["data"]["state"], "executed", "{committed}");
    let after = read_document(doc_id);
    assert!(after["content"].as_str().unwrap().starts_with('!'));
    let mut applied_use = result_input("applied", "register-impact-applied");
    applied_use["trial_ref"] = retained_receipt["use_ref"].clone();
    applied_use["change_ref"] = committed["data"]["result"]["change_ref"].clone();
    let applied_plan = client.tool(prepare, use_proposal_args(applied_use, "prepare-applied")).await;
    assert_eq!(applied_plan["status"], "succeeded", "{applied_plan}");
    let applied_approval = client.tool(decide, method_decision(&applied_plan, "decide-applied")).await;
    assert_eq!(applied_approval["data"]["state"], "approved", "{applied_approval}");
    let applied = client.tool(execute, method_operation(&applied_plan, "execute-applied")).await;
    assert_eq!(applied["data"]["result"]["record"]["evidence"]["change_ref"], committed["data"]["result"]["change_ref"], "{applied}");
    assert_eq!(applied["data"]["result"]["record"]["evidence"]["retained_method"], *planned_method);
    let listed_uses = client.tool("hetu_call_action", action(list_uses, use_list_input.clone())).await;
    assert_eq!(listed_uses["data"]["uses"].as_array().unwrap().len(), 5, "{listed_uses}");
    assert!(!listed_uses.to_string().contains("method_use_related_works"));
    let mut goal_input = use_list_input;
    goal_input["group_by_goal"] = json!(true);
    let grouped_uses = client.tool("hetu_call_action", action(list_uses, goal_input)).await;
    assert_eq!(grouped_uses["data"]["goals"][0], json!({
        "goal":use_goal,"method_count":2,"trial":1,"failed":1,"declined":1,"applied":1
    }));
    let methods_input = json!({"management_ref":novel_grant,"work_ref":work,
        "goals":[use_goal,"未登记的创作目标"],"group_by_method":true,"limit":1});
    let first = client.tool("hetu_call_action", action(list_uses, methods_input.clone())).await;
    assert_eq!(first["data"]["methods"][0], json!({"method_sha256":trial["execution"]["method_sha256"],
        "goal_count":1,"trial":1,"failed":0,"declined":1,"applied":1}), "{first}");
    let mut next = methods_input;
    next["cursor"] = first["data"]["next_cursor"].clone();
    let second = client.tool("hetu_call_action", action(list_uses, next.clone())).await;
    assert_eq!(second["data"]["methods"][0]["failed"], 1, "{second}");
    assert_eq!(second["data"]["next_cursor"], Value::Null);
    let first_method = &first["data"]["methods"][0]["method_sha256"];
    let second_method = &second["data"]["methods"][0]["method_sha256"];
    let narrowed = |methods| json!({"management_ref":novel_grant,"work_ref":work,"goals":[use_goal],
        "group_by_method":true,"include_evidence":true,"method_sha256s":methods});
    let ids = json!([second_method, first_method]);
    let selected = client.tool("hetu_call_action", action(list_uses, narrowed(ids.clone()))).await;
    let selected = selected["data"]["methods"].as_array().expect("selected methods");
    assert_eq!(selected.len(), 2);
    assert_eq!(selected[0]["method_sha256"], *first_method);
    assert_eq!(selected[1]["method_sha256"], *second_method);
    assert_ne!(selected[0]["evidence_sha256"], selected[1]["evidence_sha256"]);
    let one = client.tool("hetu_call_action", action(list_uses, narrowed(json!([second_method])))).await;
    assert_eq!(one["data"]["methods"], json!([selected[1]]));
    let mut conflicting = narrowed(ids);
    conflicting["method_sha256"] = first_method.clone();
    assert_ne!(client.tool("hetu_call_action", action(list_uses, conflicting)).await["status"], "succeeded");
    let mut duplicate = narrowed(json!([first_method, first_method]));
    assert_ne!(client.tool("hetu_call_action", action(list_uses, duplicate.clone())).await["status"], "succeeded");
    duplicate["method_sha256s"] = json!([first_method]);
    duplicate["group_by_method"] = json!(false);
    assert_ne!(client.tool("hetu_call_action", action(list_uses, duplicate)).await["status"], "succeeded");
    next["goals"] = json!([use_goal]);
    let stale_cursor = client.tool("hetu_call_action", action(list_uses, next)).await;
    assert_eq!(stale_cursor["error"]["code"], "cursor_invalid", "{stale_cursor}");
    let saved_by_hash = client.tool("hetu_call_action", action("hetu.work_changes.methods.list", json!({
        "management_ref":novel_grant,"work_ref":work,"method_sha256":first["data"]["methods"][0]["method_sha256"]
    }))).await;
    assert_eq!(saved_by_hash["data"]["methods"].as_array().unwrap().len(), 3, "{saved_by_hash}");
    let foreign = client.tool("hetu_call_action", action(list_uses, json!({
        "management_ref":drama_grant,"work_ref":work,"goals":[use_goal],"group_by_method":true
    }))).await;
    assert_eq!(foreign["error"]["code"], "forbidden", "{foreign}");
    let stale_method = client.tool(execute, method_operation(&old_method, "execute-old-method")).await;
    assert_eq!(stale_method["error"]["code"], "revision_conflict", "{stale_method}");
    assert_eq!(fixed("drama"), drama);
    assert_eq!(fixed("video"), video_before);
    let committed_input = execute_input.clone();
    client.close().await;
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let use_recovery = |operation: &Value| json!({"management_ref":novel_grant,"related_management_refs":grants,
        "operation_id":operation["operation"]["id"]});
    for operation in [&recorded_trial, &usage_receipts[0], &applied] {
        let recovered_use = client.tool("hetu_call_action", action("hetu.operations.get", use_recovery(operation))).await;
        assert_eq!(recovered_use["data"]["original_result"]["data"]["action"], operation["data"]["action"], "{recovered_use}");
        assert_eq!(recovered_use["data"]["original_result"]["operation"]["id"], operation["operation"]["id"], "{recovered_use}");
    }
    let save_recovery = json!({"management_ref":novel_grant,"related_management_refs":grants,
        "key":"save-fixed-impact-method","action":save_action});
    let recovered_save = client.tool("hetu_call_action", action("hetu.operations.get", save_recovery.clone())).await;
    assert_eq!(recovered_save["data"]["original_result"]["data"]["method_ref"], saved_method["method_ref"], "{recovered_save}");
    assert_eq!(client.tool(execute, method_execute).await, executed_method);
    let replay = "hetu.work_changes.methods.replay";
    let reproduced = client.tool("hetu_call_action", json!({"action":replay,"input":replay_input})).await;
    assert_eq!(reproduced["data"]["reproduced"], true, "{reproduced}");
    assert_eq!(reproduced["data"]["execution"], trial["execution"]);
    assert_eq!(reproduced["data"]["original_preview_sha256"], trial["preview"]["preview_sha256"]);
    assert!(reproduced["data"].get("impact").is_none());
    assert!(reproduced["data"].get("state").is_none());
    let mut host = Kernel::open(json!({"mode":"author","workspace_path":root.path().join("河图 离线测试 🌿")})).unwrap();
    let drama_work = &drama["work_ref"];
    let restricted = host.author_replay_method_use(work, &[drama_work.clone()], work, &retained_receipt["use_ref"], &[]);
    assert_eq!(restricted.unwrap_err().code, "forbidden");
    let host_replay = host.author_replay_method_use(
        work, &[drama_work.clone(), video_work.clone()], work, &retained_receipt["use_ref"], &[],
    ).unwrap();
    assert_eq!(host_replay["original_preview_sha256"], reproduced["data"]["original_preview_sha256"]);
    assert_eq!(host_replay["execution"], reproduced["data"]["execution"]);
    let missing_replay = client.tool("hetu_call_action", json!({"action":replay,
        "input":without_video(replay_input.clone())})).await;
    assert_eq!(missing_replay["error"]["code"], "forbidden", "{missing_replay}");
    assert_eq!(client.tool(execute, committed_input.clone()).await, committed);
    let recovery = json!({"management_ref":novel_grant,"related_management_refs":grants,
        "key":"execute-fixed-change","action":"hetu.agent_operations.execute","result_path":"/data/state"});
    let recovered = client.tool("hetu_call_action", json!({"action":"hetu.operations.get","input":recovery})).await;
    assert_eq!(recovered["data"]["page"]["content"], "executed", "{recovered}");
    for grant in [&drama_grant, &video_grant] {
        let id = grant["grant_id"].as_str().unwrap();
        assert!(!prepared.to_string().contains(id));
        assert!(!committed.to_string().contains(id));
        assert!(!recovered.to_string().contains(id));
        assert!(!reproduced.to_string().contains(id));
        assert!(!recovered_save.to_string().contains(id));
    }
    execute_input["proposal_id"] = stale["data"]["proposal_id"].clone();
    execute_input["proposal_sha256"] = stale["data"]["proposal_sha256"].clone();
    execute_input["operation_key"] = json!("execute-stale");
    assert_eq!(client.tool(execute, execute_input.clone()).await["error"]["code"], "revision_conflict");
    author("collaboration.revoke_management", json!({
        "grant_id":video_grant["grant_id"],"client_adapter":"codex","collaboration_path":directory,
        "operation_key":"revoke-video"
    }));
    let revoked_replay = client.tool("hetu_call_action", json!({"action":replay,"input":replay_input})).await;
    assert_eq!(revoked_replay["error"]["code"], "forbidden", "{revoked_replay}");
    let revoked_save = client.tool("hetu_call_action", action("hetu.operations.get", without_video(save_recovery))).await;
    assert_eq!(revoked_save["error"]["code"], "forbidden", "{revoked_save}");
    for operation in [&recorded_trial, &usage_receipts[0], &applied] {
        let revoked_use = client.tool("hetu_call_action", action("hetu.operations.get", without_video(use_recovery(operation)))).await;
        assert_eq!(revoked_use["error"]["code"], "forbidden", "{revoked_use}");
    }
    assert_eq!(client.tool(execute, execute_input).await["error"]["code"], "forbidden");
    assert_eq!(client.tool(execute, without_video(committed_input)).await["error"]["code"], "forbidden");
    assert_eq!(client.tool(prepare, without_video(prepared_input)).await["error"]["code"], "forbidden");
    for input in [recovery, json!({"management_ref":novel_grant,"operation_id":committed["operation"]["id"]})] {
        let refused = client.tool("hetu_call_action", json!({"action":"hetu.operations.get","input":input})).await;
        assert_eq!(refused["error"]["code"], "forbidden", "{refused}");
    }
    assert_eq!(read_document(doc_id)["revision"], after["revision"]);
    client.close().await;
}

#[tokio::test]
async fn stable_asset_upload_resumes_large_media_across_connections() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let (root, kernel) = setup();
    let author = |action, input| {
        let result = call(&kernel, action, input);
        assert_eq!(result["status"], "succeeded", "{result}");
        result["data"].clone()
    };
    let hash = |data: &[u8]| format!("{:x}", Sha256::digest(data));
    let file = if let Some(path) = std::env::var_os("HETU_TEST_UPLOAD_FILE") {
        std::fs::read(path).unwrap()
    } else {
        let mut file = include_bytes!("../../desktop/tests/fixtures/preview.mp4").to_vec();
        // 保留真实 MP4 数据，补一个标准 free box 以覆盖内联上限。
        let padding = 8 * 1024 * 1024;
        file.extend_from_slice(&(padding as u32).to_be_bytes());
        file.extend_from_slice(b"free");
        file.resize(file.len() + padding - 8, 0);
        file
    };
    assert!(file.len() > 8 * 1024 * 1024);
    let sha = hash(&file);
    let project = author("video.projects.create", json!({
        "title":"上传测试","brief":"","language_tag":"zh-CN","operation_key":"large-media"
    }));
    let work = &project["work_ref"];
    let foreign = author("video.projects.create", json!({
        "title":"其他项目","brief":"","language_tag":"zh-CN","operation_key":"foreign-media"
    }))["work_ref"].clone();
    let directory = root.path().join("大文件授权");
    let grant = |target: &Value, client, key| author("collaboration.authorize_workspace", json!({
        "work_ref":target,"client_adapter":client,"collaboration_path":directory,"operation_key":key
    }))["management_ref"].clone();
    let main = grant(work, "codex", "main");
    let other = grant(&foreign, "codex", "other");
    let settings = hetu_core::local_settings::LocalSettings::open(&directory.join("local-settings")).unwrap();
    settings.host(json!({"method":"update","input":{
        "expected_revision":1,"patch":{"execution_mode":"confirm"},"operation_key":"confirm-uploads"
    }})).unwrap();
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let action = |name, mut input: Value| {
        input["management_ref"] = main.clone();
        json!({"action":name,"input":input})
    };
    let prepare = |name, input, key| json!({
        "management_ref":main,"action":name,"input":input,"summary":"隔离大视频验收","operation_key":key
    });
    let proposal_ref = |plan: &Value| json!({"management_ref":main,
        "proposal_id":plan["data"]["proposal_id"],"proposal_sha256":plan["data"]["proposal_sha256"]});
    let approve = |plan: &Value, key| {
        let mut args = proposal_ref(plan);
        args["expected_state_revision"] = plan["data"]["state_revision"].clone();
        args["decision"] = json!("approve");
        args["authorization_note"] = json!("测试作者同意本次固定方案。");
        args["operation_key"] = json!(key);
        args
    };
    let execute = |plan: &Value, key| {
        let mut args = proposal_ref(plan);
        args["operation_key"] = json!(key);
        args
    };
    let begin_name = "hetu.assets.upload_begin";
    let begin = json!({"work_ref":work,"filename":"大文件.mp4","size_bytes":file.len(),"sha256":sha,"operation_key":"begin-large"});
    let denied = client.tool("hetu_call_action", action(begin_name, begin.clone())).await;
    assert_eq!(denied["error"]["code"], "hetu.execution_confirmation_required", "{denied}");
    let plan = client.tool("hetu_prepare_management_operation", prepare(begin_name, begin, "prepare-begin")).await;
    assert_eq!(plan["status"], "succeeded", "{plan}");
    let approved = client.tool("hetu_record_management_decision", approve(&plan, "approve-begin")).await;
    assert_eq!(approved["data"]["state"], "approved", "{approved}");
    let began = client.tool("hetu_execute_management_operation", execute(&plan,"execute-begin")).await;
    assert_eq!(began["status"], "succeeded", "{began}");
    let transfer = &began["data"]["result"];
    let reference = &transfer["upload_ref"];
    let chunk_size = transfer["chunk_bytes"].as_u64().unwrap() as usize;
    let upload_name = "hetu.assets.upload_append";
    let status = json!({"work_ref":work,"upload_ref":reference});
    let foreign_status = client.tool("hetu_call_action", json!({"action":"hetu.assets.upload_get",
        "input":{"management_ref":other,"work_ref":foreign,"upload_ref":reference}})).await;
    assert_eq!(foreign_status["error"]["code"], "forbidden", "{foreign_status}");
    let second = grant(work, "claude-code", "different-client");
    let other_hub = hetu_core::collaboration::CollaborationHub::open(&directory, "claude-code").unwrap();
    let other_connection = other_hub.request(json!({"action":"hetu.assets.upload_get",
        "contract_revision":"1","input":{"management_ref":second,"work_ref":work,"upload_ref":reference}}));
    assert_eq!(other_connection["error"]["code"], "forbidden", "{other_connection}");
    let staged = json!({"work_ref":work,"staged_source":reference});
    let not_ready = client.tool("hetu_call_action", action("hetu.assets.inspect", staged.clone())).await;
    assert_eq!(not_ready["error"]["code"], "revision_conflict", "{not_ready}");
    let mut last = Value::Null;
    for (index, chunk) in file.chunks(chunk_size).enumerate() {
        let input = json!({"work_ref":work,"upload_ref":reference,"offset":index*chunk_size,
            "base64":STANDARD.encode(chunk),"chunk_sha256":hash(chunk),"operation_key":format!("segment-{index}")});
        if index == 0 {
            let mut wrong = input.clone();
            wrong["chunk_sha256"] = json!("0".repeat(64));
            assert_eq!(
                client.tool("hetu_call_action", action(upload_name, wrong)).await["error"]["code"],
                "hetu.integrity_failure"
            );
        }
        // 真实 CLI 使用同一个稳定连接。普通回归在单独构建 MCP 时仍可通测。
        let result = if index == 1 && let Some(binary) = std::env::var_os("HETU_TEST_UPLOAD_CLI") {
            let envelope = action(upload_name, input.clone());
            let mut child = Command::new(binary)
                .env("HETU_LOCAL_SETTINGS_DIR", directory.join("local-settings"))
                .args(["--client","codex","--collaboration-dir"]).arg(&directory)
                .args(["call",upload_name,"--input","-","--json"])
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
            child.stdin.take().unwrap().write_all(&serde_json::to_vec(&envelope["input"]).unwrap()).await.unwrap();
            let output = child.wait_with_output().await.unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
            serde_json::from_slice(&output.stdout).unwrap()
        } else {
            client.tool("hetu_call_action", action(upload_name, input.clone())).await
        };
        assert_eq!(result["status"], "succeeded", "segment {index}: {result}");
        last = result["data"].clone();
        assert_eq!(last["received_bytes"], index * chunk_size + chunk.len());
        if index == 0 {
            client.close().await;
            client = Client::start_stable(&directory);
            client.rpc("server/discover", json!({})).await;
            let resumed = client.tool("hetu_call_action", action("hetu.assets.upload_get", status.clone())).await;
            assert_eq!(resumed["data"]["received_bytes"], chunk_size, "{resumed}");
            assert_eq!(client.tool("hetu_call_action", action(upload_name, input.clone())).await, result);
            let mut old = input;
            old["operation_key"] = json!("old-offset");
            assert_eq!(client.tool("hetu_call_action", action(upload_name, old)).await["error"]["code"], "revision_conflict");
        }
    }
    assert_eq!(last["state"], "ready");
    let inspected = client.tool("hetu_call_action", action("hetu.assets.inspect", staged.clone())).await;
    assert_eq!(inspected["data"]["sha256"], sha, "{inspected}");
    let mut import = staged;
    import.as_object_mut().unwrap().extend(json!({
        "title":"大视频","source":{"source_type":"external_agent","creator_statement":"可解码测试素材"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"隔离测试",
        "expected_file":{"sha256":sha,"size_bytes":file.len()},"operation_key":"import-large"
    }).as_object().unwrap().clone());
    let plan = client.tool("hetu_prepare_management_operation",
        prepare("hetu.assets.import", import, "prepare-import")).await;
    assert_eq!(plan["data"]["preview"]["inspection"]["sha256"], sha, "{plan}");
    let approval = client.tool("hetu_record_management_decision", approve(&plan, "approve-import")).await;
    assert_eq!(approval["data"]["state"], "approved", "{approval}");
    let exec = execute(&plan,"execute-import");
    let imported = client.tool("hetu_execute_management_operation", exec.clone()).await;
    assert_eq!(imported["data"]["result"]["asset"]["blob"]["sha256"], sha, "{imported}");
    let mut discard = status;
    discard["operation_key"] = json!("discard");
    let discard = action("hetu.assets.upload_discard", discard);
    let discarded = client.tool("hetu_call_action", discard.clone()).await;
    assert_eq!(discarded["data"]["state"], "discarded", "{discarded}");
    client.close().await;
    client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    assert_eq!(client.tool("hetu_call_action", discard).await, discarded);
    let after_discard = client.tool("hetu_call_action", action("hetu.assets.upload_get",
        json!({"work_ref":work,"upload_ref":reference}))).await;
    assert_eq!(after_discard["data"]["state"], "discarded", "{after_discard}");
    assert_eq!(client.tool("hetu_execute_management_operation", exec).await, imported);
    let asset = &imported["data"]["result"]["asset"];
    let read = client.tool("hetu_call_action", action("hetu.assets.get", json!({"asset_id":asset["asset_id"],"revision":1}))).await;
    assert_eq!(read["data"]["asset"]["blob"]["sha256"], sha, "{read}");
    assert_eq!(read["data"]["media_verified"], true);
    client.close().await;
}

#[tokio::test]
async fn stable_preview_runs_a_fixed_method_across_workspaces() {
    let (root, source_kernel) = setup();
    let target_kernel = Kernel::open(json!({
        "workspace_path":root.path().join("目标作品"),"mode":"author",
        "create":{"title":"远处的灯","locale":"zh-CN","operation_key":"init"}
    })).unwrap();
    let directory = root.path().join("授权");
    let author = |kernel: &Kernel, name, input| {
        let result = call(kernel, name, input);
        assert_eq!(result["status"], "succeeded", "{result}");
        result["data"].clone()
    };
    let prepare_work = |kernel: &Kernel| {
        let work = author(kernel, "works.list", json!({}))["works"][0]["work_ref"].clone();
        let id = document(kernel, "reuse-document")["document"]["document_id"].clone();
        let baseline = author(kernel, "work_changes.baseline", json!({
            "work_ref":work,"selection":{"document_ids":[id]}
        }))["baseline"].clone();
        let grant = author(kernel, "collaboration.authorize_workspace", json!({
            "work_ref":work,"client_adapter":"codex","collaboration_path":directory,
            "operation_key":"reuse-grant"
        }))["management_ref"].clone();
        (work, id, baseline, grant)
    };
    let (source_work, source_id, source_baseline, source_grant) = prepare_work(&source_kernel);
    let (target_work, target_id, target_baseline, target_grant) = prepare_work(&target_kernel);
    let transform = json!({"work_ref":source_work,"baseline":source_baseline,
        "method":{"runtime":"rhai-1.27.0/1","source":r##"
            #{documents: [#{document_ref: state.documents[0].document_ref, patches: [#{
                byte_start: 0, byte_end: 1, quote: "#", replacement: parameters.replacement
            }]}]}
        "##},"parameters":{"replacement":"!"}});
    let original = author(&source_kernel, "work_changes.transform", transform.clone());
    let saved = author(&source_kernel, "work_changes.methods.save", json!({
        "transform":transform,"preview_sha256":original["preview"]["preview_sha256"],
        "title":"更新开篇标记","operation_key":"save-method"
    }));
    let method_source = json!({"work_ref":source_work,"method_ref":saved["method_ref"]});
    let action = "hetu.work_changes.methods.preview";
    let same = json!({"management_ref":source_grant,"work_ref":source_work,
        "source":method_source,"baseline":source_baseline,"parameters":{"replacement":"!"}});
    let cross = json!({"management_ref":target_grant,"method_management_ref":source_grant,
        "work_ref":target_work,"source":method_source,"baseline":target_baseline,
        "parameters":{"replacement":"?"}});
    let request = |input| json!({"action":action,"input":input});
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let same_trial = client.tool("hetu_call_action", request(same)).await;
    assert_eq!(same_trial["data"]["preview"], original["preview"], "{same_trial}");
    let mut missing = cross.clone();
    missing.as_object_mut().unwrap().remove("method_management_ref");
    let mut wrong_target = cross.clone();
    wrong_target["management_ref"] = source_grant.clone();
    let mut wrong_source = cross.clone();
    wrong_source["method_management_ref"] = target_grant.clone();
    for input in [missing, wrong_target, wrong_source] {
        let denied = client.tool("hetu_call_action", request(input)).await;
        assert_eq!(denied["error"]["code"], "forbidden", "{denied}");
    }
    let mut wrong_method = cross.clone();
    wrong_method["source"]["method_ref"]["sha256"] = json!("f".repeat(64));
    let denied = client.tool("hetu_call_action", request(wrong_method)).await;
    assert_eq!(denied["error"]["code"], "not_found", "{denied}");

    let result = client.tool("hetu_call_action", request(cross.clone())).await;
    let trial = &result["data"];
    assert_eq!(result["action"], action);
    assert_eq!(trial["method_source"], method_source, "{result}");
    assert_eq!(trial["execution"]["method_sha256"], original["execution"]["method_sha256"]);
    assert_eq!(trial["change_input"]["documents"][0]["document_ref"]["document_id"], target_id);
    assert_eq!(trial["preview"]["documents"][0]["patches"][0]["replacement"], "?");
    let serialized = result.to_string();
    assert!(!serialized.contains(source_grant["grant_id"].as_str().unwrap()));
    assert!(!serialized.contains("parameters.replacement"));

    let source_goal = "统一开篇标记";
    let target_goal = "换用符合本篇的开篇标记";
    let source_use = author(&source_kernel, "work_changes.methods.record_use", json!({
        "work_ref":source_work,"outcome":"trial","goal":source_goal,"transform":transform,
        "preview_sha256":original["preview"]["preview_sha256"],"operation_key":"source-trial"
    }));
    let target_transform = json!({
        "work_ref":target_work,"baseline":target_baseline,"parameters":cross["parameters"],
        "method":transform["method"],"expected_method_sha256":trial["execution"]["method_sha256"]
    });
    let target_use = author(&target_kernel, "work_changes.methods.record_use", json!({
        "work_ref":target_work,"outcome":"trial","goal":target_goal,"transform":target_transform,
        "preview_sha256":trial["preview"]["preview_sha256"],"operation_key":"target-trial"
    }));
    let mut apply = trial["change_input"].clone();
    apply["preview_sha256"] = trial["preview"]["preview_sha256"].clone();
    apply["operation_key"] = json!("apply-reused-method");
    let result = author(&target_kernel, "work_changes.apply", apply);
    assert_eq!(author(&target_kernel, "work_changes.get", json!({
        "work_ref":target_work,"change_ref":result["change_ref"]
    })), result);
    assert!(author(&target_kernel, "documents.get", json!({"document_id":target_id}))
        ["content"].as_str().unwrap().starts_with('?'));
    assert!(author(&source_kernel, "documents.get", json!({"document_id":source_id}))
        ["content"].as_str().unwrap().starts_with('#'));
    let mut source_apply = original["change_input"].clone();
    source_apply["preview_sha256"] = original["preview"]["preview_sha256"].clone();
    source_apply["operation_key"] = json!("apply-original-method");
    let source_change = author(&source_kernel, "work_changes.apply", source_apply);
    let source_applied = author(&source_kernel, "work_changes.methods.record_use", json!({
        "work_ref":source_work,"outcome":"applied","trial_ref":source_use["use_ref"],
        "change_ref":source_change["change_ref"],"operation_key":"source-application"
    }));
    let target_applied = author(&target_kernel, "work_changes.methods.record_use", json!({
        "work_ref":target_work,"outcome":"applied","trial_ref":target_use["use_ref"],
        "change_ref":result["change_ref"],"operation_key":"target-application"
    }));
    author(&target_kernel, "work_changes.methods.record_use", json!({
        "work_ref":target_work,"outcome":"applied","trial_ref":target_use["use_ref"],
        "change_ref":result["change_ref"],"note":"对照时重登同一应用","operation_key":"target-application-again"
    }));
    let list_uses = |input| json!({"action":"hetu.work_changes.methods.list_uses","input":input});
    let comparison = json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],
        "work_ref":source_work,"comparison_work_refs":[target_work],
        "goals":[source_goal,target_goal],"group_by_method":true
    });
    let compared = client.tool("hetu_call_action", list_uses(comparison.clone())).await;
    assert_eq!(compared["data"]["work_refs"], json!([source_work,target_work]), "{compared}");
    assert_eq!(compared["data"]["methods"], json!([{
        "method_sha256":trial["execution"]["method_sha256"],"goal_count":2,
        "trial":2,"failed":0,"declined":0,"applied":2,"work_count":2,"applied_work_count":2
    }]));
    assert!(!compared.to_string().contains(target_grant["grant_id"].as_str().unwrap()));
    let mut with_evidence = comparison.clone();
    with_evidence["include_evidence"] = json!(true);
    let pinned = client.tool("hetu_call_action", list_uses(with_evidence.clone())).await;
    let pinned = &pinned["data"]["methods"][0];
    assert_eq!(pinned["evidence_sha256"].as_str().unwrap().len(), 64);
    let examples = pinned["applied_examples"].as_array().unwrap();
    assert_eq!(examples.len(), 2);
    for (work, change) in [(&source_work, &source_change), (&target_work, &result)] {
        assert!(examples.iter().any(|example| example["work_ref"] == *work
            && example["change_ref"] == change["change_ref"]), "{examples:?}");
    }
    with_evidence["group_by_method"] = json!(false);
    assert_ne!(client.tool("hetu_call_action", list_uses(with_evidence)).await["status"], "succeeded");
    let mut single_goal = comparison.clone();
    single_goal["goals"] = json!([target_goal]);
    let single_goal = client.tool("hetu_call_action", list_uses(single_goal)).await;
    assert_eq!(single_goal["data"]["methods"][0]["applied_work_count"], 1, "{single_goal}");
    let mut details = comparison.clone();
    details["group_by_method"] = json!(false);
    details["outcome"] = json!("applied");
    details["limit"] = json!(1);
    let mut actual = Vec::new();
    for _ in 0..3 {
        let page = client.tool("hetu_call_action", list_uses(details.clone())).await;
        let use_row = &page["data"]["uses"][0];
        actual.push(use_row["use_ref"].clone());
        if page["data"]["next_cursor"].is_null() {
            break;
        }
        details["cursor"] = page["data"]["next_cursor"].clone();
    }
    assert_eq!(actual.len(), 3);
    assert!(actual.contains(&source_applied["use_ref"]));
    assert!(actual.contains(&target_applied["use_ref"]));
    details["goals"] = json!([source_goal]);
    assert_eq!(client.tool("hetu_call_action", list_uses(details)).await["error"]["code"], "cursor_invalid");
    let mut missing_grant = comparison.clone();
    missing_grant.as_object_mut().unwrap().remove("related_management_refs");
    let mut extra_grant = comparison.clone();
    extra_grant["related_management_refs"] = json!([target_grant, source_grant]);
    let mut wrong_grant = comparison.clone();
    wrong_grant["related_management_refs"] = json!([source_grant]);
    for input in [missing_grant,extra_grant,wrong_grant] {
        let denied = client.tool("hetu_call_action", list_uses(input)).await;
        assert_eq!(denied["error"]["code"], "forbidden", "{denied}");
        assert!(denied["data"].is_null());
    }
    let stale = client.tool("hetu_call_action", request(cross.clone())).await;
    assert_eq!(stale["error"]["code"], "revision_conflict", "{stale}");
    author(&source_kernel, "collaboration.revoke_management", json!({
        "grant_id":source_grant["grant_id"],"client_adapter":"codex",
        "collaboration_path":directory,"operation_key":"revoke-source"
    }));
    let mut revoked = cross;
    revoked["baseline"] = author(&target_kernel, "work_changes.baseline", json!({
        "work_ref":target_work,"selection":{"document_ids":[target_id]}
    }))["baseline"].clone();
    let denied = client.tool("hetu_call_action", request(revoked)).await;
    assert_eq!(denied["error"]["code"], "forbidden", "{denied}");
    let mut reverse = comparison;
    reverse["management_ref"] = target_grant.clone();
    reverse["related_management_refs"] = json!([source_grant]);
    reverse["work_ref"] = target_work;
    reverse["comparison_work_refs"] = json!([source_work]);
    let denied = client.tool("hetu_call_action", list_uses(reverse)).await;
    assert_eq!(denied["error"]["code"], "forbidden", "{denied}");
    client.close().await;
}

#[tokio::test]
async fn exact_work_reads_documents_and_resumes_existing_task_over_stable_stdio() {
    let root = tempfile::tempdir().unwrap();
    let kernel = Kernel::open(
        json!({"workspace_path":root.path().join("作品"),"mode":"author",
        "create":{"title":"末班车","locale":"zh-CN","operation_key":"init"}}),
    )
    .unwrap();
    let author = |name: &str, input: Value| {
        let result = kernel.request(
            json!({"action":format!("hetu.{name}"),"contract_revision":"1","input":input}),
        );
        assert_eq!(result["status"], "succeeded", "{result}");
        result["data"].clone()
    };
    let reference = author("works.list", json!({}))["works"][0]["work_ref"].clone();
    let first = author(
        "documents.create",
        json!({"kind":"novel_chapter","title":"雨夜","source_format":"markdown",
        "content":"旧车票上写着明天。\r\n","operation_key":"first"}),
    );
    author(
        "documents.create",
        json!({"kind":"novel_chapter","title":"雨夜","source_format":"markdown","content":"第二章同名，不合并。","operation_key":"second"}),
    );
    let directory = root.path().join("授权");
    let grant = author(
        "collaboration.authorize_workspace",
        json!({"work_ref":reference,"client_adapter":"codex",
        "collaboration_path":directory,"operation_key":"grant"}),
    )["management_ref"]
        .clone();
    let preview = author(
        "creative_tasks.preview_prompt",
        json!({"scope_ref":{"kind":"workspace","id":kernel.scope()},"work_ref":reference,
        "task_kind":"chapter_draft","brief":"沿已有任务继续。","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN",
        "target_ref":{"document_id":first["document"]["document_id"],"revision_id":first["revision"]["revision_id"],"sha256":first["revision"]["sha256"]}}),
    );
    let mut arguments = preview["prepare_input"].clone();
    arguments["operation_key"] = json!("original-task");
    let task = author("creative_tasks.prepare", arguments);
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let page = client
        .tool(
            "hetu_list_documents",
            json!({"management_ref":grant,"work_ref":reference,"limit":1}),
        )
        .await;
    assert_eq!(page["status"], "succeeded", "{page}");
    let next = client.tool("hetu_list_documents", json!({"management_ref":grant,"work_ref":reference,"limit":1,"cursor":page["data"]["next_cursor"]})).await;
    assert_eq!(next["status"], "succeeded", "{next}");
    assert_ne!(
        page["data"]["documents"][0]["document_id"],
        next["data"]["documents"][0]["document_id"]
    );
    assert!(next["data"]["next_cursor"].is_null());
    let fixed = client
        .tool(
            "hetu_get_document",
            json!({"management_ref":grant,"document_id":first["document"]["document_id"],
        "revision_id":first["revision"]["revision_id"]}),
        )
        .await;
    assert_eq!(fixed["data"]["content"], "旧车票上写着明天。\r\n");
    let history = client
        .tool(
            "hetu_managed_documents_history",
            json!({"management_ref":grant,"document_id":first["document"]["document_id"]}),
        )
        .await;
    assert_eq!(
        history["data"]["revisions"][0]["revision_id"],
        first["revision"]["revision_id"]
    );
    let tasks = client.tool("hetu_list_creative_tasks", json!({"management_ref":grant,"work_ref":reference,"target_document_id":first["document"]["document_id"]})).await;
    assert_eq!(tasks["status"], "succeeded", "{tasks}");
    assert_eq!(tasks["data"]["tasks"].as_array().unwrap().len(), 1);
    let locator = &tasks["data"]["tasks"][0]["task_locator"];
    let denied = client
        .tool(
            "hetu_open_collaboration_task",
            json!({"task_locator":locator}),
        )
        .await;
    assert_eq!(denied["error"]["code"], "forbidden");
    author(
        "collaboration.authorize",
        json!({"task_ref":task["task_ref"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"task-grant"}),
    );
    let opened = client
        .tool(
            "hetu_open_collaboration_task",
            json!({"task_locator":locator}),
        )
        .await;
    assert_eq!(opened["status"], "succeeded", "{opened}");
    let reference = &opened["data"]["task_ref"];
    let draft = client.tool("hetu_create_working_copy", json!({"task_ref":reference,"artifact_kind":"text","source_format":"markdown",
        "title":"雨夜参考稿","base_refs":[],"content":"阿青把车票翻过来，背面只有一道未干的墨迹。","operation_key":"working"})).await;
    assert_eq!(draft["status"], "succeeded", "{draft}");
    let read = client
        .tool(
            "hetu_read_working_copy",
            json!({"task_ref":reference,"working_copy_ref":draft["data"]["working_copy_ref"]}),
        )
        .await;
    assert_eq!(
        read["data"]["revision"]["content"],
        "阿青把车票翻过来，背面只有一道未干的墨迹。"
    );
    assert_eq!(
        author(
            "documents.get",
            json!({"document_id":first["document"]["document_id"]})
        )["content"],
        "旧车票上写着明天。\r\n"
    );
    client.close().await;
}

impl Client {
    fn start(path: &Path) -> Self {
        Self::start_with_home(path, None)
    }
    fn start_with_home(path: &Path, home: Option<&Path>) -> Self {
        Self::start_config(path, home, "--workspace", None)
    }
    fn start_task(path: &Path, creation: bool, task: &str) -> Self {
        Self::start_config(
            path,
            None,
            if creation {
                "--creation-project"
            } else {
                "--workspace"
            },
            Some(task),
        )
    }
    fn start_stable(directory: &Path) -> Self {
        Self::start_stable_with_home(directory, None)
    }
    fn start_stable_with_home(directory: &Path, home: Option<&Path>) -> Self {
        let mut command = Command::new(binary());
        command.env("HETU_LOCAL_SETTINGS_DIR", directory.join("local-settings"));
        if let Some(home) = home {
            command.env("HOME", home);
        }
        command
            .arg("--client")
            .arg("codex")
            .arg("--collaboration-dir")
            .arg(directory)
            .arg("--all-tools");
        Self::spawn(command)
    }
    fn start_config(path: &Path, home: Option<&Path>, scope: &str, task: Option<&str>) -> Self {
        let mut command = Command::new(binary());
        if let Some(home) = home {
            command.env("HOME", home);
        }
        command.arg(scope).arg(path);
        if let Some(task) = task {
            command.arg("--task").arg(task);
        }
        Self::spawn(command)
    }
    fn spawn(mut command: Command) -> Self {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            child,
            next_id: 1,
            deferred: BTreeMap::new(),
            apps: false,
            legacy: false,
            last_request: String::new(),
        }
    }
    async fn send(&mut self, method: &str, mut params: Value, metadata: bool) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.last_request = format!(
            "{id} {method} {}",
            params["name"]
                .as_str()
                .or(params["uri"].as_str())
                .unwrap_or("")
        );
        if metadata {
            let mut metadata = meta();
            if self.apps {
                metadata["io.modelcontextprotocol/clientCapabilities"] = json!({"extensions":{"io.modelcontextprotocol/ui":{"mimeTypes":["text/html;profile=mcp-app"]}}});
            }
            params["_meta"] = metadata;
        }
        let value = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        self.raw(&value.to_string()).await;
        id
    }
    async fn raw(&mut self, value: &str) {
        self.input.write_all(value.as_bytes()).await.unwrap();
        self.input.write_all(b"\n").await.unwrap();
        self.input.flush().await.unwrap();
    }
    async fn receive(&mut self) -> Value {
        let mut line = String::new();
        let bytes = tokio::time::timeout(Duration::from_secs(10), self.output.read_line(&mut line))
            .await
            .unwrap_or_else(|_| panic!("MCP response timeout: {}", self.last_request))
            .unwrap();
        if bytes == 0 {
            let mut diagnostic = String::new();
            if let Some(mut stderr) = self.child.stderr.take() { let _ = tokio::time::timeout(Duration::from_secs(1), stderr.read_to_string(&mut diagnostic)).await; }
            panic!("server closed stdout unexpectedly after {}: {}", self.last_request, diagnostic);
        }

        let response: Value =
            serde_json::from_str(&line).expect("stdout must contain only JSON-RPC");
        serde_json::from_value::<ServerJsonRpcMessage>(response.clone())
            .expect("official SDK must deserialize server response");
        // legacy 报文由官方 SDK 反序列化；新版 Schema 不包含 initialize 响应。
        if !self.legacy {
            validate_protocol(&response);
        }
        response
    }
    async fn response(&mut self, id: u64) -> Value {
        if let Some(value) = self.deferred.remove(&id) {
            return value;
        }
        loop {
            let value = self.receive().await;
            let response_id = value["id"].as_u64().expect("response ID");
            if response_id == id {
                return value;
            }
            self.deferred.insert(response_id, value);
        }
    }
    async fn rpc(&mut self, method: &str, params: Value) -> Value {
        let id = self.send(method, params, !self.legacy).await;
        let response = self.response(id).await;
        if !self.legacy && response.get("result").is_some() {
            let name = match method {
                "server/discover" => "DiscoverResult",
                "tools/list" => "ListToolsResult",
                "tools/call" => "CallToolResult",
                "resources/list" => "ListResourcesResult",
                "resources/templates/list" => "ListResourceTemplatesResult",
                "resources/read" => "ReadResourceResult",
                _ => return response,
            };
            validate_schema(name, &response["result"]);
        }
        response
    }
    async fn tool(&mut self, name: &str, args: Value) -> Value {
        let response = self
            .rpc("tools/call", json!({"name":name,"arguments":args}))
            .await;
        assert!(response.get("error").is_none(), "{name}: {response}");
        let result = &response["result"];
        let text: Value =
            serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(
            text, result["structuredContent"],
            "text and structured content must agree"
        );
        let schema: Value = serde_json::from_str(include_str!(
            "../../../contracts/schemas/result.schema.json"
        ))
        .unwrap();
        jsonschema::validate(&schema, &text).unwrap();
        assert_eq!(result["isError"], text.get("error").is_some());
        text
    }
    async fn resource(&mut self, uri: &str) -> Value {
        let response = self.rpc("resources/read", json!({"uri":uri})).await;
        assert!(response.get("error").is_none(), "{response}");
        assert_eq!(response["result"]["contents"][0]["uri"], uri);
        serde_json::from_str(response["result"]["contents"][0]["text"].as_str().unwrap()).unwrap()
    }
    async fn close(mut self) {
        self.input.shutdown().await.unwrap();
        drop(self.input);
        let status = tokio::time::timeout(Duration::from_secs(10), self.child.wait())
            .await
            .expect("EOF must end server")
            .unwrap();
        let mut stderr = String::new();
        self.child
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut stderr)
            .await
            .unwrap();
        assert!(status.success(), "{status}: {stderr}");
        assert!(
            stderr.is_empty(),
            "normal protocol traffic must not log content: {stderr}"
        );
    }
}

#[tokio::test]
async fn stable_local_settings_need_exact_author_decision_and_survive_mcp_restart() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("collaboration");
    let settings = hetu_core::local_settings::LocalSettings::open(&directory.join("local-settings")).unwrap();
    let state = settings.host(json!({"method":"get","input":{}})).unwrap();
    settings.host(json!({"method":"update","input":{"expected_revision":state["revision"],"patch":{"execution_mode":"confirm"},"operation_key":"confirm-mode"}})).unwrap();
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let listed = client.rpc("tools/list", json!({})).await;
    let schema = &listed["result"]["tools"].as_array().unwrap().iter()
        .find(|tool| tool["name"] == "hetu_local_settings_prepare").unwrap()["inputSchema"];
    let validator = jsonschema::validator_for(schema).unwrap();
    let mixed = json!({"kind":"agent_connection","agent_client":"codex","install":true,"summary":"拒绝混合方案","operation_key":"prepare"});
    assert!(!validator.is_valid(&mixed), "MCP仍公布不准确的准备合同");
    let original = std::fs::read(directory.join("local-settings/settings.json")).unwrap();
    let rejected = client.tool("hetu_local_settings_prepare", mixed).await;
    assert_eq!(rejected["error"]["code"], "invalid_input", "{rejected}");
    assert_eq!(std::fs::read(directory.join("local-settings/settings.json")).unwrap(), original);
    assert_eq!(std::fs::read_dir(directory.join("local-settings/plans")).unwrap().count(), 0);
    let before = client.tool("hetu_local_settings_get", json!({})).await;
    assert_eq!(before["status"], "succeeded", "{before}");
    assert!(before["data"].get("categories").is_none());
    let mut read = before["data"]["response"]["read"]["input"].clone();
    read["view"]["result_path"] = json!("/categories");
    read["view"]["limit"] = json!(2);
    let categories = client.tool("hetu_call_action", read.clone()).await;
    assert_eq!(
        categories["data"]["view"]["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(categories["data"]["view"]["next_offset"], 2);
    let input = json!({"kind":"preferences","patch":{"font_size":23,"appearance":"dark","agent_session":{"composer_markdown":false}},"summary":"设置阅读和输入偏好","operation_key":"prepare"});
    let created = client
        .tool("hetu_local_settings_prepare", input.clone())
        .await;
    assert_eq!(created["status"], "succeeded", "{created}");
    let plan = &created["data"];
    assert_eq!(
        client.tool("hetu_local_settings_prepare", input).await,
        created
    );
    let execute = json!({"operation_id":plan["operation_id"],"sha256":plan["sha256"],"operation_key":"execute"});
    assert_eq!(
        client
            .tool("hetu_local_settings_execute", execute.clone())
            .await["error"]["code"],
        "hetu.author_confirmation_required"
    );
    assert!(
        !listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "hetu_local_settings_decide")
    );
    let service =
        hetu_core::local_settings::LocalSettings::open(&directory.join("local-settings")).unwrap();
    service.host(json!({"method":"decide","input":{"operation_id":plan["operation_id"],"sha256":plan["sha256"],"revision":1,"approve":true,"operation_key":"author"}})).unwrap();
    let executed = client
        .tool("hetu_local_settings_execute", execute.clone())
        .await;
    assert_eq!(executed["status"], "succeeded", "{executed}");
    let stale = client.tool("hetu_call_action", read).await;
    assert_eq!(stale["error"]["code"], "hetu.stale_evidence");
    client.close().await;
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    assert_eq!(
        client.tool("hetu_local_settings_execute", execute).await,
        executed
    );
    let stored = client.tool("hetu_local_settings_get", json!({})).await;
    assert_eq!(stored["data"]["preferences"]["font_size"], 23);
    assert_eq!(stored["data"]["preferences"]["agent_session"]["composer_markdown"], false);
    assert_eq!(
        client
            .tool(
                "hetu_local_settings_get_operation",
                json!({"operation_id":plan["operation_id"]})
            )
            .await["data"]["state"],
        "executed"
    );
    client.close().await;
}

#[tokio::test]
async fn stable_connection_discovers_without_workspace_and_routes_explicit_authorized_tasks() {
    let (root, first) = setup();
    let second=Kernel::open(json!({"workspace_path":root.path().join("另一部作品"),"mode":"author","create":{"title":"另一部作品","locale":"zh-CN","operation_key":"second"}})).unwrap();
    let directory = root.path().join("授权目录");
    let tasks = [
        creative_task(&first, json!([]), None),
        creative_task(&second, json!([]), None),
    ];
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let tools = client.rpc("tools/list", json!({})).await;
    let tools = tools["result"]["tools"].as_array().unwrap();
    assert!(
        tools
            .iter()
            .any(|t| t["name"] == "hetu_open_collaboration_task")
    );
    assert!(!tools.iter().any(|t| t["name"] == "hetu_write_draft"));
    for (name, network) in [
        ("hetu_list_models", true),
        ("hetu_list_model_plans", false),
        ("hetu_prepare_model_task", false),
        ("hetu_get_model_task", true),
        ("hetu_submit_model_task", true),
        ("hetu_collect_model_task", true),
    ] {
        let tool = tools.iter().find(|t| t["name"] == name).unwrap();
        assert_eq!(tool["annotations"]["openWorldHint"], network);
        jsonschema::validator_for(&tool["inputSchema"]).unwrap();
    }
    assert!(
        !tools
            .iter()
            .any(|t| t["name"].as_str().unwrap().contains("approve"))
    );
    client.apps = true;
    let apps = client.rpc("tools/list", json!({})).await;
    let operation = apps["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "hetu_get_management_operation")
        .unwrap();
    assert_eq!(
        operation["_meta"]["ui"]["resourceUri"],
        "ui://hetu/operation-view/1"
    );
    let resource = client
        .rpc(
            "resources/read",
            json!({"uri":"ui://hetu/operation-view/1"}),
        )
        .await;
    assert_eq!(
        resource["result"]["contents"][0]["mimeType"],
        "text/html;profile=mcp-app"
    );
    assert_eq!(
        resource["result"]["contents"][0]["_meta"]["ui"]["csp"]["connectDomains"],
        json!([])
    );
    client.apps = false;
    assert_eq!(
        client.tool("hetu_inspect_collaboration", json!({})).await["status"],
        "succeeded"
    );
    assert!(!directory.exists());
    for (author, task) in [&first, &second].into_iter().zip(tasks.iter()) {
        let locator = json!({"scope_ref":task["task_ref"]["scope_ref"],"task_id":task["task_ref"]["task_id"]});
        assert_eq!(
            client
                .tool(
                    "hetu_open_collaboration_task",
                    json!({"task_locator":locator})
                )
                .await["error"]["code"],
            "forbidden"
        );
        assert_eq!(
            call(
                author,
                "collaboration.authorize",
                json!({"task_ref":task["task_ref"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"grant"})
            )["status"],
            "succeeded"
        );
        let opened = client
            .tool(
                "hetu_open_collaboration_task",
                json!({"task_locator":locator}),
            )
            .await;
        assert_eq!(opened["status"], "succeeded", "{opened}");
        let reference = &opened["data"]["task_ref"];
        assert_eq!(reference["sha256"], task["request_sha256"]);
        let plans = client
            .tool("hetu_list_model_plans", json!({"task_ref":reference}))
            .await;
        assert_eq!(plans["status"], "succeeded", "{plans}");
        assert_eq!(plans["data"]["plans"], json!([]));
        let read = client
            .tool("hetu_read_creative_task", json!({"task_ref":reference}))
            .await;
        assert_eq!(
            read["data"]["request"]["scope_ref"],
            task["request"]["scope_ref"]
        );
        let args = json!({"task_ref":reference,"request_sha256":task["request_sha256"],"candidates":[{"kind":"title","title":"书名候选","source_format":"plain","content":"风过河湾","source_ref_indices":[]}],"complete":true,"missing_items":[],"provenance":{"client":"stdio-test","skill_version":"1"},"operation_key":"same-key"});
        let saved = client
            .tool("hetu_submit_creative_result", args.clone())
            .await;
        assert_eq!(saved["status"], "succeeded", "{saved}");
        assert_eq!(
            saved,
            client.tool("hetu_submit_creative_result", args).await
        );
        client.apps = true;
        let view = client
            .tool("hetu_open_task_view", json!({"task_ref":reference}))
            .await;
        assert_eq!(view["data"]["task_ref"], *reference);
        let selection = json!({"task_ref":reference,"expected":view["data"]["expected"],"candidate_refs":[{"task_ref":reference,"submission_id":saved["data"]["submission"]["submission_id"],"candidate_id":saved["data"]["submission"]["candidates"][0]["candidate_id"]}],"comment":"保留这个方向","operation_key":"choose"});
        let chosen = client.tool("hetu_save_task_selection", selection).await;
        assert_eq!(chosen["status"], "succeeded", "{chosen}");
        let original=client.tool("hetu_read_task_operation",json!({"task_ref":reference,"action":"hetu.interactions.save_selection","key":"choose"})).await;
        assert_eq!(
            original["data"]["original_result"]["operation"],
            chosen["operation"]
        );
        assert_eq!(
            client.rpc("resources/list", json!({})).await["result"]["resources"][0]["uri"],
            "ui://hetu/task-view/1"
        );
        assert_eq!(
            call(
                author,
                "collaboration.revoke",
                json!({"task_ref":task["task_ref"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"revoke"})
            )["status"],
            "succeeded"
        );
        assert_eq!(
            client
                .tool("hetu_read_creative_task", json!({"task_ref":reference}))
                .await["error"]["code"],
            "forbidden"
        );
    }
    client.close().await;
}

#[tokio::test]
async fn apps_resources_negotiate_per_request_and_keep_authority_bound_to_the_task() {
    let (root, k) = setup();
    let path = root.path().join("河图 离线测试 🌿");
    let task = creative_task(&k, json!([]), None);
    let mut client =
        Client::start_task(&path, false, task["task_ref"]["task_id"].as_str().unwrap());
    let listed = client.rpc("tools/list", json!({})).await;
    assert!(listed["result"]["tools"][2].get("_meta").is_none());
    client.apps = true;
    let listed = client.rpc("tools/list", json!({})).await;
    let resource_uri = listed["result"]["tools"][2]["_meta"]["ui"]["resourceUri"]
        .as_str()
        .unwrap();
    assert_eq!(resource_uri, "ui://hetu/task-view/1");
    let resource = client
        .rpc("resources/read", json!({"uri":resource_uri}))
        .await;
    assert!(resource.get("error").is_none(), "{resource}");
    let content = &resource["result"]["contents"][0];
    assert_eq!(content["mimeType"], "text/html;profile=mcp-app");
    assert_eq!(content["_meta"]["ui"]["csp"]["connectDomains"], json!([]));
    assert!(
        content["text"]
            .as_str()
            .unwrap()
            .starts_with("<!doctype html>")
    );
    assert!(
        !content["text"]
            .as_str()
            .unwrap()
            .contains(task["task_ref"]["task_id"].as_str().unwrap())
    );
    let manifest: Value =
        serde_json::from_str(include_str!("../resources/task-view.manifest.json")).unwrap();
    assert_eq!(
        manifest["sha256"],
        format!(
            "{:x}",
            Sha256::digest(content["text"].as_str().unwrap().as_bytes())
        )
    );
    let resources = client.rpc("resources/list", json!({})).await;
    assert_eq!(
        resources["result"]["resources"].as_array().unwrap().len(),
        4
    );
    client.apps = false;
    assert!(
        client
            .rpc("resources/read", json!({"uri":resource_uri}))
            .await
            .get("error")
            .is_some()
    );
    let view = client
        .tool("hetu_open_task_view", json!({"task_ref":task["task_ref"]}))
        .await;
    assert_eq!(view["data"]["effect"], "preference_only");
    let result = client.tool("hetu_save_task_selection", json!({"task_ref":task["task_ref"],"expected":view["data"]["expected"],"candidate_refs":[],"comment":"保留悬念，不自动采纳。","operation_key":"app-feedback"})).await;
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(result["data"]["effect"], "preference_only");
    assert_eq!(
        call(&k, "documents.list", json!({}))["data"]["documents"],
        json!([])
    );
    let current = call(
        &k,
        "creative_tasks.get",
        json!({"task_ref":task["task_ref"]}),
    );
    let closed = call(
        &k,
        "creative_tasks.close",
        json!({"task_ref":task["task_ref"],"expected":current["data"]["expected"],"reason":"测试撤权","operation_key":"close-app"}),
    );
    assert_eq!(closed["status"], "succeeded", "{closed}");
    client.apps = true;
    assert!(
        client
            .rpc("resources/read", json!({"uri":resource_uri}))
            .await
            .get("error")
            .is_some()
    );
    client.close().await;
    let mut ordinary = Client::start(&path);
    ordinary.apps = true;
    let listed = ordinary.rpc("tools/list", json!({})).await;
    assert!(
        listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .all(|tool| tool.get("_meta").is_none())
    );
    assert!(
        ordinary
            .rpc("resources/read", json!({"uri":resource_uri}))
            .await
            .get("error")
            .is_some()
    );
    ordinary.close().await;
}

fn creative_task(k: &Kernel, refs: Value, edit: Option<Value>) -> Value {
    let mut input = json!({"scope_ref":{"kind":k.scope_kind(),"id":k.scope()},"task_kind":if edit.is_some() {"revision"} else {"book_concept"},"brief":"只改允许的段落，保留我的表达。","input_refs":refs,"client_adapter":"codex","language_tag":"zh-CN"});
    if let Some(edit) = edit {
        input["edit_scope"] = edit;
    }
    let preview = call(k, "creative_tasks.preview_prompt", input);
    assert_eq!(preview["status"], "succeeded", "{preview}");
    let mut prepared = preview["data"]["prepare_input"].clone();
    prepared["operation_key"] = json!(format!(
        "prepare-{}",
        preview["data"]["task_ref"]["task_id"].as_str().unwrap()
    ));
    let result = call(k, "creative_tasks.prepare", prepared);
    assert_eq!(result["status"], "succeeded", "{result}");
    result["data"].clone()
}

#[tokio::test]
async fn task_connection_exposes_only_fixed_task_and_rejects_overwrite_and_revoked_access() {
    let (_root, k) = setup();
    let created = document(&k, "task-source");
    let doc = call(
        &k,
        "documents.get",
        json!({"document_id":created["document"]["document_id"]}),
    )["data"]
        .clone();
    let original = doc["content"].as_str().unwrap();
    let doc_id = &doc["document"]["document_id"];
    let rev = &doc["revision"]["revision_id"];
    let point = original.len();
    let task = creative_task(
        &k,
        json!([{"kind":"document","document_id":doc_id,"revision_id":rev}]),
        Some(
            json!({"document_id":doc_id,"revision_id":rev,"ranges":[{"byte_start":point,"byte_end":point,"quote":""}]}),
        ),
    );
    let another = creative_task(&k, json!([]), None);
    let path = _root.path().join("河图 离线测试 🌿");
    let mut client =
        Client::start_task(&path, false, task["task_ref"]["task_id"].as_str().unwrap());
    client.rpc("server/discover", json!({})).await;
    let tools = client.rpc("tools/list", json!({})).await;
    let names: Vec<_> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        vec![
            "hetu_read_creative_task",
            "hetu_submit_creative_result",
            "hetu_open_task_view",
            "hetu_save_task_selection",
            "hetu_create_working_copy",
            "hetu_read_working_copy",
            "hetu_list_working_copies",
            "hetu_save_working_copy",
            "hetu_save_task_feedback",
            "hetu_list_task_feedback",
            "hetu_list_task_context",
            "hetu_read_task_context",
            "hetu_search_task_context",
            "hetu_list_models",
            "hetu_list_model_plans",
            "hetu_prepare_model_task",
            "hetu_get_model_task",
            "hetu_authorize_model_usage",
            "hetu_submit_model_task",
            "hetu_collect_model_task",
            "hetu_get_task_checkpoint",
            "hetu_save_task_checkpoint",
            "hetu_read_task_candidate",
            "hetu_search_mentions"
        ]
    );
    assert!(
        client
            .rpc(
                "tools/call",
                json!({"name":"hetu_write_draft","arguments":draft_args("bypass")})
            )
            .await
            .get("error")
            .is_some()
    );
    let loaded = client
        .tool(
            "hetu_read_creative_task",
            json!({"task_ref":task["task_ref"]}),
        )
        .await;
    assert_eq!(loaded["data"]["request"], task["request"]);
    let context = client
        .tool(
            "hetu_list_task_context",
            json!({"task_ref":task["task_ref"]}),
        )
        .await;
    assert_eq!(context["status"], "succeeded", "{context}");
    let read = client.tool("hetu_read_task_context", json!({"task_ref":task["task_ref"],"context_ref":context["data"]["entries"][0]["context_ref"]})).await;
    assert_eq!(read["data"]["content"], original);
    assert_eq!(read["data"]["source_ref"]["revision_id"], *rev);
    assert_eq!(
        client
            .tool(
                "hetu_read_creative_task",
                json!({"task_ref":another["task_ref"]})
            )
            .await["error"]["code"],
        "forbidden"
    );
    let input = json!({"task_ref":task["task_ref"],"request_sha256":task["request_sha256"],"candidates":[{"kind":"text","title":"续写参考","source_format":"markdown","source_ref_indices":[0],"patches":[{"byte_start":point,"byte_end":point,"quote":"","replacement":"只有这一句。"}]}],"complete":true,"missing_items":[],"provenance":{"client":"stdio-test","skill_version":"1"},"operation_key":"submit"});
    let result = client
        .tool("hetu_submit_creative_result", input.clone())
        .await;
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(
        client.tool("hetu_submit_creative_result", input).await,
        result
    );
    let directory = client.rpc("resources/list", json!({})).await;
    assert_eq!(
        directory["result"]["resources"].as_array().unwrap().len(),
        3
    );
    let task_root = format!(
        "hetu://task/workspace/{}/{}/",
        k.scope(),
        task["task_ref"]["task_id"].as_str().unwrap()
    );
    let restored = client
        .resource(&format!(
            "{task_root}operations/by-key?action=hetu.creative_tasks.submit_result&key=submit"
        ))
        .await;
    assert_eq!(restored["data"]["original_result"], result);
    assert!(
        client
            .rpc("resources/read", json!({"uri":uri(&k,"documents")}))
            .await
            .get("error")
            .is_some()
    );
    assert_eq!(
        call(&k, "documents.get", json!({"document_id":doc_id}))["data"]["content"],
        original
    );
    let current = call(
        &k,
        "creative_tasks.get",
        json!({"task_ref":task["task_ref"]}),
    );
    assert_eq!(
        call(
            &k,
            "creative_tasks.close",
            json!({"task_ref":task["task_ref"],"expected":current["data"]["expected"],"reason":"结束本次改稿","operation_key":"close"})
        )["status"],
        "succeeded"
    );
    assert_eq!(
        client.resource(&format!("{task_root}request")).await["error"]["code"],
        "forbidden"
    );
    assert_eq!(
        client
            .resource(&format!(
                "{task_root}operations/by-key?action=hetu.creative_tasks.submit_result&key=submit"
            ))
            .await["error"]["code"],
        "forbidden"
    );
    client.close().await;
}

#[tokio::test]
async fn nameless_creation_task_has_no_workspace_resources_or_author_tools() {
    let root = tempfile::tempdir().unwrap();
    let k=Kernel::open(json!({"creation_project_path":root.path(),"mode":"author","create_project":{"brief":"还没有书名","locale":"zh-CN","operation_key":"project"}})).unwrap();
    let task = creative_task(&k, json!([]), None);
    let mut client = Client::start_task(
        root.path(),
        true,
        task["task_ref"]["task_id"].as_str().unwrap(),
    );
    client.rpc("server/discover", json!({})).await;
    let loaded = client
        .tool(
            "hetu_read_creative_task",
            json!({"task_ref":task["task_ref"]}),
        )
        .await;
    assert_eq!(
        loaded["data"]["request"]["scope_ref"]["kind"],
        "creation_project"
    );
    let tools = client.rpc("tools/list", json!({})).await;
    let tools = tools["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "hetu_save_working_copy"));
    assert!(tools.iter().any(|t| t["name"] == "hetu_list_task_feedback"));
    assert!(!tools.iter().any(|t| t["name"] == "hetu_write_draft"));
    assert!(!root.path().join(".heturc.json").exists());
    assert!(!root.path().join("packages").exists());
    client.close().await;
}
fn validate_protocol(response: &Value) {
    let name = if response.get("error").is_some() {
        "JSONRPCErrorResponse"
    } else {
        "JSONRPCResponse"
    };
    validate_schema(name, response);
}
fn validate_schema(name: &str, response: &Value) {
    static SCHEMA: OnceLock<Value> = OnceLock::new();
    static VALIDATORS: OnceLock<BTreeMap<&'static str, jsonschema::Validator>> = OnceLock::new();
    let schema = SCHEMA.get_or_init(|| {
        let text = include_str!("../../../tests/mcp/schema-2026-07-28.json");
        let sources: Value =
            serde_json::from_str(include_str!("../../../docs/research/sources.json")).unwrap();
        let source = sources["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "mcp-schema-2026-07-28")
            .unwrap();
        assert_eq!(
            format!("{:x}", Sha256::digest(text.as_bytes())),
            source["sha256"]
        );
        serde_json::from_str(text).unwrap()
    });
    let validators = VALIDATORS.get_or_init(|| {
        [
            "JSONRPCErrorResponse",
            "JSONRPCResponse",
            "DiscoverResult",
            "ListToolsResult",
            "CallToolResult",
            "ListResourcesResult",
            "ListResourceTemplatesResult",
            "ReadResourceResult",
        ]
        .into_iter()
        .map(|name| {
            let mut root = schema.clone();
            root["$ref"] = json!(format!("#/$defs/{name}"));
            (name, jsonschema::validator_for(&root).unwrap())
        })
        .collect()
    });
    if let Some(error) = validators[name].iter_errors(response).next() {
        panic!("official MCP schema: {error}; {response}");
    }
}
fn setup() -> (tempfile::TempDir, Kernel) {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("河图 离线测试 🌿");
    let kernel = Kernel::open(json!({"workspace_path":path,"mode":"author","create":{"title":"雾港来信","locale":"zh-CN","operation_key":"init"}})).unwrap();
    (root, kernel)
}
fn call(k: &Kernel, action: &str, input: Value) -> Value {
    k.request(json!({"action":format!("hetu.{action}"),"contract_revision":if action == "reviews.decide" {"2"} else {"1"},"input":input}))
}
fn document(k: &Kernel, key: &str) -> Value {
    let result = call(
        k,
        "documents.create",
        json!({"kind":"novel_chapter","title":"第一章 灯塔","source_format":"markdown","content":"# 雨夜\n\n林舟推开门。🌿\n\n“灯还亮着。”\n","operation_key":key}),
    );
    assert_eq!(result["status"], "succeeded", "{result}");
    result["data"].clone()
}
fn draft_args(key: &str) -> Value {
    json!({"package":"novel","source_format":"markdown","title":"待审雾港","content":"林舟走向灯塔。🌿\n","blueprint_revision":1,"operation_key":key})
}
fn uri(k: &Kernel, path: &str) -> String {
    format!("hetu://workspace/{}/{path}", k.scope())
}
fn workbench_uri() -> String {
    let manifest: Value = serde_json::from_str(include_str!("../resources/workbench.manifest.json")).unwrap();
    manifest["resource_uri"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn mcp_workbench_entry_is_discoverable_before_ui_negotiation_and_keeps_app_only_tools_scoped() {
    let folder = tempfile::tempdir().unwrap();
    let directory = folder.path().join("no-authorizations");
    let mut command = Command::new(binary());
    command.args(["--client", "codex", "--collaboration-dir"]).arg(&directory);
    let mut client = Client::spawn(command);
    let ordinary = client.rpc("tools/list", json!({})).await;
    assert!(ordinary["result"]["tools"].as_array().unwrap().iter().any(|t| t["name"] == "hetu_open_app"));
    let ordinary_tools = ordinary["result"]["tools"].as_array().unwrap();
    assert!(ordinary_tools.iter().filter(|tool| tool["_meta"]["ui"]["visibility"] != json!(["app"])).count() <= 13);
    assert_eq!(ordinary_tools.iter().find(|tool| tool["name"] == "hetu_app_request").unwrap()["_meta"]["ui"]["visibility"], json!(["app"]));
    let empty = client.tool("hetu_open_app", json!({})).await;
    assert_eq!(empty["data"]["app"]["route"], "library");
    assert_eq!(empty["data"]["works"], json!([]));
    let resources = client.rpc("resources/list", json!({})).await;
    assert_eq!(resources["result"]["resources"].as_array().unwrap().len(), 1);
    assert_eq!(resources["result"]["resources"][0]["uri"], workbench_uri());
    let static_ui = client.rpc("resources/read", json!({"uri":workbench_uri()})).await;
    assert_eq!(static_ui["result"]["contents"][0]["mimeType"], "text/html;profile=mcp-app");
    let html = static_ui["result"]["contents"][0]["text"].as_str().unwrap();
    assert_eq!(workbench_uri(), format!("ui://hetu/workbench/2/{:x}", Sha256::digest(html.as_bytes())));
    assert_eq!(static_ui["result"]["contents"][0]["uri"], workbench_uri());
    for old_uri in ["ui://hetu/workbench/2".to_owned(), format!("ui://hetu/workbench/2/{}", "0".repeat(64))] {
        let old = client.rpc("resources/read", json!({"uri":old_uri})).await;
        assert!(old["error"]["message"].as_str().unwrap().contains("重新打开"), "{old}");
    }
    client.apps = true;
    let listed = client.rpc("tools/list", json!({})).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    let app = tools.iter().find(|t| t["name"] == "hetu_open_app").unwrap();
    assert_eq!(app["_meta"]["openai/ui"]["entrypoints"], json!([{"type":"global"},{"type":"thread"}]));
    assert_eq!(app["_meta"]["ui"]["resourceUri"], workbench_uri());
    let feedback = tools.iter().find(|t| t["name"] == "hetu_save_task_feedback").unwrap();
    assert_eq!(feedback["_meta"]["ui"]["visibility"], json!(["app"]));
    let operation = tools.iter().find(|t| t["name"] == "hetu_get_management_operation").unwrap();
    assert_eq!(operation["_meta"]["ui"]["resourceUri"], "ui://hetu/operation-view/1");
    assert_eq!(operation["_meta"]["ui"]["visibility"], json!(["app"]));
    let home = client.tool("hetu_open_app", json!({})).await;
    assert_eq!(home["data"]["app"]["route"], "library");
    assert_eq!(home["data"]["works"], json!([]));
    assert!(!directory.exists(), "empty entry must not create or enumerate authorizations");
    let resource = client.rpc("resources/read", json!({"uri":workbench_uri()})).await;
    assert_eq!(resource["result"]["contents"][0]["mimeType"], "text/html;profile=mcp-app");
    assert!(resource["result"]["contents"][0]["text"].as_str().unwrap().contains("media-src blob:"));
    client.close().await;
}

#[tokio::test]
async fn managed_work_ref_injects_private_grant_for_resource_write_without_echoing_grant() {
    let folder = tempfile::tempdir().unwrap();
    let workspace = folder.path().join("work");
    let author = Kernel::open(json!({"mode":"author","workspace_path":workspace,"create":{"title":"受管写入验收","locale":"zh-CN","operation_key":"create"}})).unwrap();
    let work = author.request(json!({"action":"hetu.works.list","contract_revision":"1","input":{}}))["data"]["works"][0]["work_ref"].clone();
    let collaboration = folder.path().join("collaboration");
    let grant = author.request(json!({"action":"hetu.collaboration.authorize_workspace","contract_revision":"1","input":{"client_adapter":"codex","collaboration_path":collaboration,"work_ref":work,"operation_key":"authorize"}}));
    assert_eq!(grant["status"], "succeeded", "{grant}");
    let mut command = Command::new(binary());
    let work_json = work.to_string();
    command.args(["--client","codex","--collaboration-dir"]).arg(&collaboration).args(["--work-ref", work_json.as_str()]);
    let mut client = Client::spawn(command);
    let input = json!({"work_ref":work,"title":"Agent 写入验收","category":"research","body":"只写入隔离测试作品","tags":[],"project_id":null,"entity_refs":[],"source_notes":"MCP合同验收","operation_key":"create"});
    let created = client.tool("hetu_call_action", json!({"action":"hetu.resources.create","input":input})).await;
    assert_eq!(created["status"], "succeeded", "{created}");
    assert_eq!(created["data"]["resource"]["title"], "Agent 写入验收");
    assert!(created["data"].get("management_ref").is_none(), "受管MCP不向模型回显私有授权");
    assert_eq!(created["data"]["work_ref"], work);
    let resource = &created["data"]["resource"];
    let reread = client.tool("hetu_call_action", json!({"action":"hetu.resources.get","input":{"work_ref":work,"resource_id":resource["resource_id"],"revision":resource["revision"]}})).await;
    assert_eq!(reread["status"], "succeeded");
    assert!(reread["data"].get("management_ref").is_none());
    assert_eq!(reread["data"]["resource"]["body"], "只写入隔离测试作品");
    let mut other = work.clone(); other["object_id"] = json!("novel_00000000-0000-4000-8000-000000000000");
    let refused = client.tool("hetu_call_action", json!({"action":"hetu.resources.get","input":{"work_ref":other,"resource_id":resource["resource_id"]}})).await;
    assert_ne!(refused["status"], "succeeded");
    let listed = client.tool("hetu_call_action", json!({"action":"hetu.resources.list","input":{"work_ref":work}})).await;
    assert_eq!(listed["status"], "succeeded", "{listed}");
    assert_eq!(listed["data"]["resources"][0]["title"], "Agent 写入验收");
    let document = author.request(json!({"action":"hetu.documents.create","contract_revision":"1","input":{"kind":"novel_chapter","title":"固定章节","source_format":"markdown","content":"这段固定原文可在重新连接后读取。","operation_key":"document"}}));
    assert_eq!(document["status"], "succeeded", "{document}");
    let fixed_read = json!({"action":"hetu.documents.get","input":{"work_ref":work,"document_id":document["data"]["document"]["document_id"],"revision_id":document["data"]["revision"]["revision_id"]}});
    let before = client.tool("hetu_call_action", fixed_read.clone()).await;
    assert_eq!(before["status"], "succeeded", "{before}");
    let grant_file = collaboration.join("management/codex").join(format!("{}.json", grant["data"]["management_ref"]["grant_id"].as_str().unwrap()));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&grant_file).unwrap()).unwrap();
    record["root_identity"]["device"] = json!(record["root_identity"]["device"].as_u64().unwrap() + 1);
    std::fs::write(&grant_file, serde_json::to_vec(&record).unwrap()).unwrap();
    let rejected = client.tool("hetu_call_action", fixed_read.clone()).await;
    assert_eq!(rejected["error"]["code"], "forbidden", "{rejected}");
    let status = author.request(json!({"action":"hetu.collaboration.workspace_access","contract_revision":"1","input":{"client_adapter":"codex","collaboration_path":collaboration,"work_ref":work}}));
    assert_eq!(status["data"]["authorized"], false, "{status}");
    let renewed = author.request(json!({"action":"hetu.collaboration.authorize_workspace","contract_revision":"1","input":{"client_adapter":"codex","collaboration_path":collaboration,"work_ref":work,"operation_key":"reconnect"}}));
    assert_eq!(renewed["status"], "succeeded", "{renewed}");
    // 原MCP进程沿WorkRef解析新连接，正文修订不变，不重启引擎或回显私有授权。
    let restored = client.tool("hetu_call_action", fixed_read).await;
    assert_eq!(restored["status"], "succeeded", "{restored}");
    assert_eq!(restored["data"], before["data"]);
    assert!(!restored.to_string().contains("management_ref"));
    client.close().await;
}

#[tokio::test]
async fn legacy_workbench_discovery_does_not_require_ui_and_normalizes_capability_fields() {
    let ui = json!({"mimeTypes":["text/html;profile=mcp-app"]});
    for (capabilities, enhanced) in [
        (json!({}), false),
        (json!({"experimental":{"io.modelcontextprotocol/ui":ui}}), true),
        (json!({"extensions":{"io.modelcontextprotocol/ui":ui}}), true),
        (json!({"extensions":{"io.modelcontextprotocol/ui":{}},"experimental":{"io.modelcontextprotocol/ui":ui}}), false),
    ] {
        let folder = tempfile::tempdir().unwrap();
        let directory = folder.path().join("no-grants");
        let mut command = Command::new(binary());
        command.args(["--client", "codex", "--collaboration-dir"]).arg(&directory);
        let mut client = Client::spawn(command);
        client.legacy = true;
        let initialized = client.rpc("initialize", json!({"protocolVersion":"2025-06-18", "capabilities":capabilities,
            "clientInfo":{"name":"codex-global-catalog-regression","version":"1"}})).await;
        assert_eq!(initialized["result"]["protocolVersion"], "2025-06-18");
        client.raw(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).await;
        let listed = client.rpc("tools/list", json!({})).await;
        let tools = listed["result"]["tools"].as_array().unwrap();
        let entry = tools.iter().find(|tool| tool["name"] == "hetu_open_app").unwrap();
        assert_eq!(entry["_meta"]["openai/ui"]["entrypoints"], json!([{"type":"global"},{"type":"thread"}]));
        assert_eq!(tools.len() > 100, enhanced, "{capabilities}");
        let home=client.tool("hetu_open_app", json!({})).await;
        assert_eq!(home["data"]["app"]["route"], "library");
        assert_eq!(home["data"]["works"], json!([]));
        let resource = client.rpc("resources/read", json!({"uri":workbench_uri()})).await;
        assert_eq!(resource["result"]["contents"][0]["mimeType"], "text/html;profile=mcp-app");
        assert!(!directory.exists(), "目录探测不得创建作品或授权");
        client.close().await;
    }
}

#[tokio::test]
async fn global_app_reads_the_desktop_catalog_without_turning_catalog_visibility_into_content_access() {
    let (folder,author)=setup();
    let directory=folder.path().join("Collaboration");
    let listed=call(&author,"works.list",json!({}));
    let work=listed["data"]["works"][0]["work_ref"].clone();
    let record=json!({"schema_version":1,"roots":[{"path":folder.path().join("河图 离线测试 🌿"),"workspace_id":author.scope(),
        "works":[{"work_ref":work,"title":"雾港来信","content":"私密正文不能进入目录"}]}]});
    std::fs::write(folder.path().join("creative-library.json"),serde_json::to_vec(&record).unwrap()).unwrap();
    let mut client=Client::start_stable(&directory);client.apps=true;
    let catalog=client.tool("hetu_open_app",json!({})).await;
    assert_eq!(catalog["status"],"succeeded","{catalog}");
    assert_eq!(catalog["data"]["app"]["route"],"library");
    assert_eq!(catalog["data"]["works"][0]["title"],"雾港来信");
    assert_eq!(catalog["data"]["works"][0]["authorized"],false);
    assert!(!catalog.to_string().contains("私密正文不能进入目录"));
    assert!(!catalog.to_string().contains(folder.path().to_str().unwrap()));
    assert!(!directory.exists());
    let grant=call(&author,"collaboration.authorize_workspace",json!({"client_adapter":"codex","collaboration_path":directory,"work_ref":work,"operation_key":"library-grant"}));
    assert_eq!(grant["status"],"succeeded","{grant}");
    let refreshed=client.tool("hetu_open_app",json!({})).await;
    assert_eq!(refreshed["data"]["works"][0]["authorized"],true,"{refreshed}");
    assert_eq!(refreshed["data"]["works"][0]["management_ref"],grant["data"]["management_ref"]);
    client.close().await;
}

#[tokio::test]
async fn mcp_workbench_uses_exact_management_and_task_grants_and_rechecks_revocation() {
    let (folder, author) = setup();
    let directory = folder.path().join("workbench-access");
    let grant = call(&author, "collaboration.authorize_workspace", json!({"client_adapter":"codex","collaboration_path":directory,"operation_key":"app-work"}));
    assert_eq!(grant["status"], "succeeded", "{grant}");
    let task = creative_task(&author, json!([]), None);
    let task_grant = call(&author, "collaboration.authorize", json!({"task_ref":task["task_ref"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"app-task"}));
    assert_eq!(task_grant["status"], "succeeded", "{task_grant}");
    let mut client = Client::start_stable(&directory); client.apps = true;
    let work = client.tool("hetu_open_app", json!({"management_ref":grant["data"]["management_ref"]})).await;
    assert_eq!(work["status"], "succeeded", "{work}");
    assert_eq!(work["data"]["app"]["route"], "works");
    assert!(work["data"]["works"].is_array());
    let locator = json!({"scope_ref":task["task_ref"]["scope_ref"],"task_id":task["task_ref"]["task_id"]});
    let view = client.tool("hetu_open_app", json!({"task_locator":locator})).await;
    assert_eq!(view["status"], "succeeded", "{view}");
    assert_eq!(view["data"]["app"]["route"], "task");
    assert!(view["data"]["task_ref"]["sha256"].is_string());
    let denied = call(&author,"collaboration.revoke",json!({"task_ref":task["task_ref"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"revoke-app-task"}));
    assert_eq!(denied["status"], "succeeded", "{denied}");
    let revoked = client.tool("hetu_open_app", json!({"task_locator":locator})).await;
    assert_eq!(revoked["status"], "blocked", "{revoked}");
    client.close().await;
}

#[tokio::test]
async fn workspace_management_proposal_auto_executes_over_real_stdio() {
    let (root, author) = setup();
    let mut client = Client::start(&root.path().join("河图 离线测试 🌿"));
    client.rpc("server/discover", json!({})).await;
    let handoff = client
        .tool("hetu_get_page_handoff", json!({"view_kind":"novel"}))
        .await;
    assert_eq!(handoff["status"], "succeeded", "{handoff}");
    let prepared=client.tool("hetu_prepare_management_operation",json!({"action":"hetu.documents.create","input":{"kind":"novel_chapter","title":"第二章 渡口","source_format":"markdown","content":"","operation_key":"new-chapter"},"summary":"建立第二章空稿","operation_key":"prepare"})).await;
    assert_eq!(prepared["status"], "succeeded", "{prepared}");
    let p = &prepared["data"];
    let args = json!({"proposal_id":p["proposal_id"],"proposal_sha256":p["proposal_sha256"],"operation_key":"execute"});
    let result = client
        .tool("hetu_execute_management_operation", args.clone())
        .await;
    assert_eq!(result["data"]["state"], "executed", "{result}");
    assert_eq!(
        result["data"]["result"]["document"]["document_id"],
        p["preview"]["document"]["document_id"]
    );
    assert_eq!(
        client.tool("hetu_execute_management_operation", args).await["data"]["result"],
        result["data"]["result"]
    );
    assert_eq!(
        call(&author, "documents.list", json!({}))["data"]["documents"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    client.close().await;
}

#[tokio::test]
async fn model_confirmation_uses_real_host_response_and_never_submits_generation() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join(if cfg!(target_os = "macos") {
        "Library/Application Support/Hetu/Collaboration"
    } else {
        ".local/share/hetu/collaboration"
    });
    let service = hetu_core::model_service::ModelService::open(
        &directory.parent().unwrap().join("ModelService"),
    )
    .unwrap();
    let channel = service.author_request("custom_save", &json!({"name":"本机测试","base_url":"https://provider.test","api_key":"fixture-key","models":{"text":[],"image":["image-one"]}})).unwrap();
    service
        .author_request(
            "channel_select",
            &json!({"kind":"image","channel_id":channel["channel_id"]}),
        )
        .unwrap();
    let mut client = Client::start_stable_with_home(&directory, Some(root.path()));
    client.legacy = true;
    client.rpc("initialize", json!({"protocolVersion":"2025-06-18","capabilities":{"elicitation":{}},"clientInfo":{"name":"host-confirmation-test","version":"1"}})).await;
    client
        .raw(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}).to_string())
        .await;
    let tools = client.rpc("tools/list", json!({})).await;
    let tool = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "hetu_request_model_confirmation")
        .unwrap();
    assert_eq!(tool["annotations"]["readOnlyHint"], false);
    let created = client
        .tool(
            "hetu_begin_creation",
            json!({"brief":"宿主图片确认测试。","locale":"zh-CN","operation_key":"begin"}),
        )
        .await;
    let start = &created["data"];
    let work = client.tool("hetu_create_novel_from_project", json!({"management_ref":start["management_ref"],"project_id":start["project"]["project_id"],"expected":{"revision":start["revision"],"sha256":start["sha256"]},"target_path":start["target_path"],"metadata":{"title":"宿主确认","author_name":"测试作者","synopsis":"仅测试。","genre":"测试","language_tag":"zh-CN","status":"planning"},"operation_key":"create"})).await;
    let management = &work["data"]["workspace_management_ref"];
    let preview = client.tool("hetu_preview_creative_task", json!({"management_ref":management,"scope_ref":management["scope_ref"],"task_kind":"artwork","brief":"渡口灯笼。","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN"})).await;
    let mut input = preview["data"]["prepare_input"].clone();
    input["management_ref"] = management.clone();
    input["operation_key"] = json!("task");
    let prepared = client.tool("hetu_prepare_creative_task", input).await;
    let opened = client
        .tool(
            "hetu_open_collaboration_task",
            json!({"task_locator":prepared["data"]["task_locator"]}),
        )
        .await;
    let task_ref = opened["data"]["task_ref"].clone();
    let plan = client.tool("hetu_prepare_model_task", json!({"task_ref":task_ref,"kind":"image","artifact_kind":"image","model_id":"image-one","prompt":"完整固定输入：雨夜渡口灯笼。","title":"测试图","billing_mode":"provider","operation_key":"model"})).await;
    assert_eq!(plan["status"], "succeeded", "{plan}");
    let args = json!({"task_ref":task_ref,"plan_id":plan["data"]["plan"]["plan_id"]});
    let mut forged = args.clone();
    forged["approved"] = json!(true);
    assert_eq!(
        client.tool("hetu_request_model_confirmation", forged).await["error"]["code"],
        "invalid_input"
    );
    for answer in [
        json!({"action":"decline"}),
        json!({"action":"cancel"}),
        json!({"action":"accept","content":{"confirm":false}}),
        json!({"action":"accept","content":{"confirm":true}}),
    ] {
        let id = client
            .send(
                "tools/call",
                json!({"name":"hetu_request_model_confirmation","arguments":args}),
                false,
            )
            .await;
        let question = client.receive().await;
        assert_eq!(question["method"], "elicitation/create", "{question}");
        let message = question["params"]["message"].as_str().unwrap();
        assert!(
            message.contains("完整固定输入：雨夜渡口灯笼。")
                && message.contains("https://provider.test")
                && message.contains("次数：1")
                && message.contains(plan["data"]["plan_sha256"].as_str().unwrap())
        );
        assert!(!message.contains("fixture-key"));
        client
            .raw(&json!({"jsonrpc":"2.0","id":question["id"],"result":answer}).to_string())
            .await;
        let result = client.response(id).await;
        assert!(result.get("error").is_none(), "{result}");
        let record = &result["result"]["structuredContent"]["data"];
        assert_eq!(
            !record["approval"].is_null(),
            answer["content"]["confirm"] == true,
            "{result}"
        );
        assert_eq!(record["submitted"], false);
    }
    let replay = client
        .tool("hetu_request_model_confirmation", args.clone())
        .await;
    assert_eq!(
        replay["data"]["approval"]["confirmation_channel"],
        "mcp_elicitation"
    );
    assert_eq!(replay["data"]["approval"]["host"], "codex");
    assert_eq!(
        replay,
        client.tool("hetu_request_model_confirmation", args).await
    );
    let registered = client.tool("hetu_authorize_model_usage", json!({"task_ref":task_ref,"plan_id":plan["data"]["plan"]["plan_id"],"authorization":{"operation_key":"budget-v1","channels":"current","max_requests":2},"authorization_note":"作者在当前测试对话授权两次请求。","operation_key":"register-budget"})).await;
    assert_eq!(registered["status"], "succeeded", "{registered}");
    assert_eq!(
        registered["data"]["authorization"]["confirmation_channel"],
        "agent_conversation"
    );
    assert_eq!(registered["data"]["authorization"]["requests_reserved"], 0);

    client.close().await;
}
#[tokio::test]
async fn codex_legacy_initialize_lists_and_calls_both_connection_profiles() {
    let (root, _) = setup();
    let workspace = root.path().join("河图 离线测试 🌿");
    let directory = root.path().join("legacy-collaboration");
    for stable in [false, true] {
        let mut client = if stable {
            Client::start_stable(&directory)
        } else {
            Client::start(&workspace)
        };
        client.legacy = true;
        // 与 Codex 的真实 stdio 客户端一致，不附加新版请求元数据。
        let id = client
            .send(
                "initialize",
                json!({
                    "protocolVersion":"2025-06-18",
                    "capabilities":{},
                    "clientInfo":{"name":"codex-legacy-contract-test","version":"1"}
                }),
                false,
            )
            .await;
        let initialized = client.response(id).await;
        assert_eq!(
            initialized["result"]["protocolVersion"], "2025-06-18",
            "{initialized}"
        );
        client
            .raw(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}).to_string())
            .await;
        let id = client.send("tools/list", json!({}), false).await;
        let listed = client.response(id).await;
        assert!(listed["result"].get("resultType").is_none(), "{listed}");
        let tool = if stable {
            "hetu_inspect_collaboration"
        } else {
            "hetu_read_blueprint"
        };
        assert!(
            listed["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == tool)
        );
        let id = client
            .send("tools/call", json!({"name":tool,"arguments":{}}), false)
            .await;
        let called = client.response(id).await;
        assert!(called.get("error").is_none(), "{called}");
        assert_eq!(called["result"]["isError"], false, "{called}");
        assert_eq!(
            called["result"]["structuredContent"]["status"], "succeeded",
            "{called}"
        );
        assert!(called["result"].get("resultType").is_none(), "{called}");
        if stable {
            // 工作台会内嵌任务审核；纯静态页面不能因Codex未协商UI扩展而被拒绝。
            for uri in [
                workbench_uri(),
                "ui://hetu/task-view/1".to_owned(),
                "ui://hetu/operation-view/1".to_owned(),
            ] {
                let id = client
                    .send("resources/read", json!({"uri":uri}), false)
                    .await;
                let resource = client.response(id).await;
                assert!(resource.get("error").is_none(), "{resource}");
                let content = &resource["result"]["contents"][0];
                assert_eq!(content["mimeType"], "text/html;profile=mcp-app");
                assert!(
                    content["text"]
                        .as_str()
                        .unwrap()
                        .starts_with("<!doctype html>")
                );
            }
            let id = client
                .send(
                    "resources/read",
                    json!({"uri":"hetu://task/workspace/unknown"}),
                    false,
                )
                .await;
            assert!(client.response(id).await.get("error").is_some());
        }
        client.close().await;
    }
}

#[tokio::test]
async fn discovery_and_metadata_are_checked_on_every_request() {
    let (root, k) = setup();
    let mut client = Client::start(&root.path().join("河图 离线测试 🌿"));
    let discovery = client.rpc("server/discover", json!({})).await;
    assert_eq!(
        discovery["result"]["supportedVersions"],
        json!(["2026-07-28", "2025-06-18"])
    );
    assert_eq!(discovery["result"]["resultType"], "complete");
    assert_eq!(
        discovery["result"]["capabilities"],
        json!({"tools":{},"resources":{}})
    );
    let id = client.send("tools/list", json!({}), false).await;
    assert_eq!(client.response(id).await["error"]["code"], -32602);
    let tools = client.rpc("tools/list", json!({})).await;
    let tools = tools["result"]["tools"].as_array().unwrap();
    assert!(tools.len() >= 27, "catalog unexpectedly shrank: {}", tools.len());
    assert!(
        tools
            .iter()
            .any(|tool| tool["name"] == "hetu_prepare_management_operation")
    );
    assert!(
        tools
            .iter()
            .any(|tool| tool["name"] == "hetu_get_page_handoff")
    );
    assert!(
        !tools
            .iter()
            .any(|tool| tool["name"] == "hetu_approve_management_operation")
    );
    assert!(
        tools
            .iter()
            .any(|tool| tool["name"] == "hetu_preview_image_task")
    );
    assert!(
        tools
            .iter()
            .any(|tool| tool["name"] == "hetu_prepare_image_task")
    );
    assert!(tools.iter().any(|t| t["name"] == "hetu_read_resource"));
    assert!(tools.iter().any(|t| t["name"] == "hetu_read_drama_project"));
    assert!(!tools.iter().any(|t| t["name"] == "hetu_create_resource"));
    assert!(
        tools
            .iter()
            .all(|t| !t["name"].as_str().unwrap().contains("approve"))
    );
    for tool in tools {
        jsonschema::validator_for(&tool["inputSchema"]).unwrap();
        jsonschema::validator_for(&tool["outputSchema"]).unwrap();
        assert_eq!(
            tool["annotations"]["openWorldHint"],
            matches!(
                tool["name"].as_str(),
                Some("hetu_prepare_management_operation" | "hetu_execute_management_operation" | "hetu_local_settings_execute" | "hetu_execute_workspace" | "hetu_initialize_workspace" | "hetu_execute_plan")
            ),
            "tool={}",
            tool["name"]
        );
    }
    let bad=client.send("tools/list",json!({"_meta":{"io.modelcontextprotocol/protocolVersion":"2025-11-25","io.modelcontextprotocol/clientCapabilities":{}}}),false).await;
    assert_eq!(client.response(bad).await["error"]["code"], -32022);
    let missing = client.send("tools/list", json!({}), false).await;
    assert_eq!(client.response(missing).await["error"]["code"], -32602);
    assert_eq!(
        client.rpc("unknown/method", json!({})).await["error"]["code"],
        -32601
    );
    let caps = client.resource(&uri(&k, "capabilities")).await;
    assert_eq!(caps["data"]["entry_mode"], "agent");
    assert!(
        caps["data"]["actions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["author_only"] == false)
    );
    client.close().await;
}

#[tokio::test]
async fn fixed_source_pipeline_and_public_review_feedback_work_through_stdio() {
    let (root, k) = setup();
    let source = document(&k, "chapter");
    let mut client = Client::start(&root.path().join("河图 离线测试 🌿"));
    let bible = client.tool("hetu_read_blueprint", json!({})).await;
    assert_eq!(bible["data"]["revision"], 1);
    let sources = json!([{"document_id":source["document"]["document_id"],"revision_id":source["revision"]["revision_id"],"sha256":source["revision"]["sha256"]}]);
    let plot=client.tool("hetu_extract_plot",json!({"document_revisions":sources,"blueprint_revision":1,"options":{},"save_result":true,"operation_key":"extract"})).await;
    assert_eq!(plot["status"], "succeeded", "{plot}");
    assert!(
        plot["data"]["plot"]["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .all(|n| n["verification"] == "needs_author_review")
    );
    let limited=client.tool("hetu_extract_plot",json!({"document_revisions":sources,"blueprint_revision":1,"options":{"max_nodes":1},"save_result":false})).await;
    assert_eq!(
        limited["status"], "partial",
        "limited coverage must remain partial: {limited}"
    );
    let plot_id = &plot["data"]["plot"]["plot_revision_id"];
    let skeleton=client.tool("hetu_build_drama_skeleton",json!({"plot_revision_id":plot_id,"blueprint_revision":1,"episode_options":{},"operation_key":"skeleton"})).await;
    assert!(skeleton.get("error").is_none(), "{skeleton}");
    let report=client.tool("hetu_validate_blueprint",json!({"plot_revision_id":plot_id,"rule_set_version":"1","options":{},"save_report":true,"operation_key":"report"})).await;
    assert!(report.get("error").is_none(), "{report}");
    let submitted = client.tool("hetu_write_draft", draft_args("draft")).await;
    assert_eq!(submitted["data"]["diagnostic_state"], "not_requested");
    let draft = &submitted["data"]["draft"];
    let checked=client.tool("hetu_validate_draft",json!({"draft_id":draft["draft_id"],"expected_draft_revision":draft["revision"],"plot_options":{},"validation_options":{},"operation_key":"check-draft"})).await;
    assert!(checked.get("error").is_none(), "{checked}");
    let began = call(
        &k,
        "reviews.begin",
        json!({"draft_id":draft["draft_id"],"expected_draft_revision":draft["revision"],"operation_key":"begin"}),
    );
    assert_eq!(began["status"], "succeeded", "{began}");
    let view = call(&k, "reviews.get", json!({"draft_id":draft["draft_id"]}));
    let decided = call(
        &k,
        "reviews.decide",
        json!({"draft_id":draft["draft_id"],"expected_draft_revision":view["data"]["draft"]["revision"],"input_snapshot":view["data"]["input_snapshot"],"report_refs":[],"decision":"changes_requested","comments":"请保留林舟的身份。","private_comments":"下一章结局仅作者可见。","operation_key":"return"}),
    );
    assert_eq!(decided["status"], "succeeded", "{decided}");
    let review = client
        .resource(&uri(
            &k,
            &format!("reviews/{}", draft["draft_id"].as_str().unwrap()),
        ))
        .await;
    assert_eq!(
        review["data"]["decisions"][0]["comments"],
        "请保留林舟的身份。"
    );
    assert!(
        review["data"]["decisions"][0]
            .get("private_comments")
            .is_none()
    );
    assert!(!review.to_string().contains("下一章结局"));
    let source_uri = uri(
        &k,
        &format!(
            "documents/{}/revisions/{}",
            source["document"]["document_id"].as_str().unwrap(),
            source["revision"]["revision_id"].as_str().unwrap()
        ),
    );
    assert_eq!(
        client.resource(&source_uri).await["data"]["content"],
        "# 雨夜\n\n林舟推开门。🌿\n\n“灯还亮着。”\n"
    );
    client.close().await;
}

#[tokio::test]
async fn restart_replays_original_write_and_recovers_unicode_operation_key() {
    let (root, k) = setup();
    let path = root.path().join("河图 离线测试 🌿");
    let key = "雾港 key + & ? 🌿";
    let mut first = Client::start(&path);
    let result = first.tool("hetu_write_draft", draft_args(key)).await;
    assert_eq!(result["status"], "succeeded", "{result}");
    first.close().await;
    let mut second = Client::start(&path);
    assert_eq!(
        second.tool("hetu_write_draft", draft_args(key)).await,
        result
    );
    let query = form_urlencoded::Serializer::new(String::new())
        .append_pair("action", "hetu.drafts.submit")
        .append_pair("key", key)
        .finish();
    let recovered = second
        .resource(&uri(&k, &format!("operations/by-key?{query}")))
        .await;
    assert_eq!(recovered["data"]["original_result"], result);
    let by_id = second
        .resource(&uri(
            &k,
            &format!("operations/{}", result["operation"]["id"].as_str().unwrap()),
        ))
        .await;
    assert_eq!(by_id["data"]["original_result"], result);
    let mut changed = draft_args(key);
    changed["content"] = json!("同键不同参数");
    assert_eq!(
        second.tool("hetu_write_draft", changed).await["error"]["code"],
        "idempotency_conflict"
    );
    let queue = second.resource(&uri(&k, "reviews")).await;
    assert_eq!(queue["data"]["reviews"].as_array().unwrap().len(), 1);
    second.close().await;
}

#[tokio::test]
async fn paths_queries_and_author_identity_cannot_escape_agent_scope() {
    let (root, k) = setup();
    let mut client = Client::start(&root.path().join("河图 离线测试 🌿"));
    for name in [
        "hetu_unlock_blueprint",
        "hetu_approve_draft",
        "hetu.documents.save",
        "execute",
    ] {
        assert_eq!(
            client
                .rpc("tools/call", json!({"name":name,"arguments":{}}))
                .await["error"]["code"],
            -32601
        );
    }
    let mut args = draft_args("impersonation");
    args["mode"] = json!("author");
    assert_eq!(
        client.tool("hetu_write_draft", args).await["error"]["code"],
        "invalid_input"
    );
    assert_eq!(
        client
            .tool("hetu_read_blueprint", json!({"revision":-1}))
            .await["error"]["code"],
        "invalid_input"
    );
    for path in [
        "../.heturc.json",
        "documents/%2e%2e/secret",
        "documents/a%2fb",
        "documents?limit=1&limit=2",
        "blueprint?path=/etc/passwd",
        "reviews?author=true",
        "documents?limit=9999",
        "capabilities#secret",
    ] {
        assert_eq!(
            client
                .rpc("resources/read", json!({"uri":uri(&k,path)}))
                .await["error"]["code"],
            -32602,
            "{path}"
        );
    }
    for path in [
        "file:///etc/passwd",
        "hetu://workspace/workspace_00000000-0000-4000-8000-000000000000/blueprint",
    ] {
        assert_eq!(
            client.rpc("resources/read", json!({"uri":path})).await["error"]["code"],
            -32602
        );
    }
    assert_eq!(
        client.resource(&uri(&k, "reviews")).await["data"]["reviews"],
        json!([])
    );
    client.close().await;
}

#[tokio::test]
async fn document_pagination_is_snapshot_bound_and_resources_are_discoverable() {
    let (root, k) = setup();
    document(&k, "one");
    document(&k, "two");
    document(&k, "three");
    let mut client = Client::start(&root.path().join("河图 离线测试 🌿"));
    let directory = client.rpc("resources/list", json!({})).await;
    assert_eq!(
        directory["result"]["resources"].as_array().unwrap().len(),
        11
    );
    let templates = client.rpc("resources/templates/list", json!({})).await;
    assert!(
        templates["result"]["resourceTemplates"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["uriTemplate"]
                .as_str()
                .unwrap()
                .contains("operations/by-key"))
    );
    let first = client.resource(&uri(&k, "documents?limit=1")).await;
    assert_eq!(first["data"]["documents"].as_array().unwrap().len(), 1);
    assert_eq!(first["data"]["mcp_resources"].as_array().unwrap().len(), 1);
    let next = first["data"]["mcp_next_page_uri"].as_str().unwrap();
    let second = client.resource(next).await;
    assert_ne!(
        first["data"]["documents"][0]["document_id"],
        second["data"]["documents"][0]["document_id"]
    );
    let fixed = first["data"]["mcp_resources"][0]["uri"].as_str().unwrap();
    assert!(client.resource(fixed).await["data"]["content"].is_string());
    document(&k, "four");
    assert_eq!(
        client.rpc("resources/read", json!({"uri":next})).await["error"]["code"],
        -32602
    );
    client.close().await;
}

#[tokio::test]
async fn malformed_and_oversized_lines_are_rejected_without_breaking_the_stream() {
    let (root, _) = setup();
    let mut client = Client::start(&root.path().join("河图 离线测试 🌿"));
    client.raw("{invalid-json").await;
    client
        .raw(&" ".repeat(hetu_mcp::MAX_MESSAGE_BYTES + 1))
        .await;
    assert!(client.rpc("tools/list", json!({})).await["result"]["tools"].is_array());
    client.close().await;
    Client::start(&root.path().join("河图 离线测试 🌿"))
        .close()
        .await;
}

#[tokio::test]
async fn explicit_workspace_is_required_and_identity_flags_are_rejected() {
    for args in [
        vec![],
        vec!["--workspace", "relative"],
        vec!["--workspace", "/missing/hetu"],
        vec!["--workspace", "/tmp", "--mode", "author"],
    ] {
        let output = Command::new(binary()).args(args).output().await.unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
    }
}

#[tokio::test]
async fn cancellation_and_eof_recover_with_the_original_key_without_duplicate_drafts() {
    let (root, k) = setup();
    let path = root.path().join("河图 离线测试 🌿");
    let mut args = draft_args("cancel-and-recover");
    args["content"] = json!("林舟走向灯塔。🌿\n".repeat(30000));
    let mut first = Client::start(&path);
    let id = first
        .send(
            "tools/call",
            json!({"name":"hetu_write_draft","arguments":args}),
            true,
        )
        .await;
    first.raw(&json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id,"reason":"author cancelled waiting"}}).to_string()).await;
    assert!(first.rpc("tools/list", json!({})).await["result"]["tools"].is_array());
    first.close().await;
    let mut second = Client::start(&path);
    let result = second.tool("hetu_write_draft", args.clone()).await;
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(second.tool("hetu_write_draft", args).await, result);
    let queue = second.resource(&uri(&k, "reviews")).await;
    assert_eq!(queue["data"]["reviews"].as_array().unwrap().len(), 1);
    let operation = second
        .resource(&uri(
            &k,
            &format!("operations/{}", result["operation"]["id"].as_str().unwrap()),
        ))
        .await;
    assert_eq!(operation["data"]["original_result"], result);
    second.close().await;
}

#[tokio::test]
async fn official_sdk_client_discovers_calls_and_reads_the_native_process() {
    use rmcp::{
        ClientHandler, ClientLifecycleMode, ClientServiceExt,
        model::{CallToolRequestParams, ProtocolVersion, ReadResourceRequestParams},
    };
    struct SdkClient;
    impl ClientHandler for SdkClient {}
    let (root, k) = setup();
    let mut child = Command::new(binary())
        .arg("--workspace")
        .arg(root.path().join("河图 离线测试 🌿"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let transport = (child.stdout.take().unwrap(), child.stdin.take().unwrap());
    let client = tokio::time::timeout(
        Duration::from_secs(10),
        SdkClient.serve_with_lifecycle(
            transport,
            ClientLifecycleMode::Discover {
                preferred_versions: vec![ProtocolVersion::V_2026_07_28],
            },
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(client.list_tools(None).await.unwrap().tools.len() >= 27);
    let result = client
        .call_tool(CallToolRequestParams::new("hetu_read_blueprint"))
        .await
        .unwrap();
    assert_eq!(
        result.structured_content.as_ref().unwrap()["data"]["revision"],
        1
    );
    assert_eq!(result.is_error, Some(false));
    let resource = client
        .read_resource(ReadResourceRequestParams::new(uri(&k, "workspace")))
        .await
        .unwrap();
    assert_eq!(resource.contents.len(), 1);
    client.cancel().await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(10), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
}

#[tokio::test]
async fn git_snapshot_requires_author_approval_and_recovers_across_server_restart() {
    let (root, _) = setup();
    let path = root.path().join("河图 离线测试 🌿");
    let author = Kernel::open(json!({"workspace_path":path,"mode":"author","authorization_path":root.path().join("Library/Application Support/Hetu/Authorizations")})).unwrap();
    assert_eq!(
        call(
            &author,
            "git.init",
            json!({"branch":"main","operation_key":"git-init"})
        )["status"],
        "succeeded"
    );
    let mut client = Client::start_with_home(&path, Some(root.path()));
    let status = client.resource(&uri(&author, "git/status")).await;
    let input = json!({"phase":"prepare","expected_head":status["data"]["head"],"message":"MCP 保存雾港 🌿","author":{"name":"河图作者","email":"author@hetu.test"},"operation_key":"mcp-git-prepare"});
    let prepared = client.tool("hetu_commit_snapshot", input.clone()).await;
    assert_eq!(prepared["status"], "pending");
    let snapshot = &prepared["data"]["snapshot"];
    let id = snapshot["snapshot_id"].as_str().unwrap();
    let fixed = client
        .resource(&uri(&author, &format!("git/snapshots/{id}")))
        .await;
    assert_eq!(fixed["data"]["snapshot"], *snapshot);
    let list = client
        .resource(&uri(&author, "git/snapshots?limit=1"))
        .await;
    assert_eq!(list["data"]["snapshots"][0]["snapshot_id"], id);
    assert_eq!(
        list["data"]["mcp_resources"][0]["uri"],
        uri(&author, &format!("git/snapshots/{id}"))
    );
    let execute = json!({"phase":"execute","snapshot_id":id,"operation_key":"mcp-git-execute"});
    assert_eq!(
        client
            .rpc(
                "tools/call",
                json!({"name":"hetu.git.approve_snapshot","arguments":{}})
            )
            .await["error"]["code"],
        -32601
    );
    let result = client.tool("hetu_commit_snapshot", execute.clone()).await;
    assert_eq!(result["status"], "succeeded", "{result}");
    client.close().await;
    let mut restarted = Client::start_with_home(&path, Some(root.path()));
    assert_eq!(
        restarted.tool("hetu_commit_snapshot", execute).await,
        result
    );
    assert_eq!(
        restarted.tool("hetu_commit_snapshot", input).await,
        prepared
    );
    let history = restarted.resource(&uri(&author, "git/log?limit=1")).await;
    assert_eq!(
        history["data"]["commits"][0]["commit_id"],
        result["data"]["commit_id"]
    );
    assert_eq!(
        restarted.resource(&uri(&author, "git/status")).await["data"]["changes"],
        json!([])
    );
    restarted.close().await;
}

#[tokio::test]
async fn reference_task_discovers_narrow_tools_and_replays_writes_without_touching_author_text() {
    let (root, k) = setup();
    let manuscript = document(&k, "reference-test");
    let manuscript_before = call(
        &k,
        "documents.get",
        json!({"document_id":manuscript["document"]["document_id"]}),
    );
    assert_eq!(
        manuscript_before["status"], "succeeded",
        "{manuscript_before}"
    );
    let preview = call(
        &k,
        "creative_tasks.preview_prompt",
        json!({"scope_ref":{"kind":"workspace","id":k.scope()},"task_kind":"resource_organize","brief":"整理渡口考据","input_refs":[],"resource_scope":{"resource_refs":[],"editable_resource_ids":[],"allow_create":true},"client_adapter":"codex","language_tag":"zh-CN"}),
    );
    assert_eq!(preview["status"], "succeeded", "{preview}");
    let mut input = preview["data"]["prepare_input"].clone();
    input["operation_key"] = json!("reference-task");
    let task = call(&k, "creative_tasks.prepare", input);
    assert_eq!(task["status"], "succeeded", "{task}");
    let task = &task["data"];
    let mut client = Client::start_task(
        &root.path().join("河图 离线测试 🌿"),
        false,
        task["task_ref"]["task_id"].as_str().unwrap(),
    );
    client.rpc("server/discover", json!({})).await;
    let list = client.rpc("tools/list", json!({})).await;
    let names: Vec<_> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"hetu_create_resource") && names.contains(&"hetu_update_resource"));
    assert!(
        !names.contains(&"hetu_submit_creative_result") && !names.contains(&"hetu_write_draft")
    );
    let fields = json!({"title":"渡口考据","category":"research","body":"风向与船只停泊🌿","tags":[],"project_id":null,"entity_refs":[],"source_notes":"测试资料","operation_key":"reference"});
    let created = client.tool("hetu_create_resource", fields.clone()).await;
    assert_eq!(created["status"], "succeeded", "{created}");
    assert_eq!(
        created,
        client.tool("hetu_create_resource", fields.clone()).await
    );
    let record = &created["data"]["resource"];
    let read = client
        .tool(
            "hetu_read_resource",
            json!({"resource_id":record["resource_id"]}),
        )
        .await;
    assert_eq!(read["data"]["resource"], *record);
    assert_eq!(
        call(
            &k,
            "documents.get",
            json!({"document_id":manuscript["document"]["document_id"]})
        )["data"],
        manuscript_before["data"]
    );
    let observed = call(
        &k,
        "creative_tasks.get",
        json!({"task_ref":task["task_ref"]}),
    );
    assert_eq!(
        call(
            &k,
            "creative_tasks.close",
            json!({"task_ref":task["task_ref"],"expected":observed["data"]["expected"],"reason":"完成","operation_key":"close-reference"})
        )["status"],
        "succeeded"
    );
    assert_eq!(
        client.tool("hetu_create_resource", fields).await["error"]["code"],
        "forbidden"
    );
    client.close().await;
}

#[tokio::test]
async fn working_references_and_feedback_round_trip_over_stdio_without_author_document_writes() {
    let (root, k) = setup();
    let manuscript = document(&k, "working-source");
    let doc_id = &manuscript["document"]["document_id"];
    let before = call(&k, "documents.get", json!({"document_id":doc_id}));
    let preview = call(
        &k,
        "creative_tasks.preview_prompt",
        json!({"scope_ref":{"kind":"workspace","id":k.scope()},"task_kind":"chapter_draft","brief":"雾港的一次争执","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN"}),
    );
    let mut input = preview["data"]["prepare_input"].clone();
    input["operation_key"] = json!("working-task");
    let task = call(&k, "creative_tasks.prepare", input);
    assert_eq!(task["status"], "succeeded", "{task}");
    let task = &task["data"];
    let r = &task["task_ref"];
    let mut client = Client::start_task(
        &root.path().join("河图 离线测试 🌿"),
        false,
        r["task_id"].as_str().unwrap(),
    );
    let first = client.tool("hetu_create_working_copy",json!({"task_ref":r,"artifact_kind":"text","source_format":"markdown","title":"第一章参考稿","base_refs":[],"content":"灯下争执。\n\n结尾保留。","operation_key":"create"})).await;
    assert_eq!(first["status"], "succeeded", "{first}");
    let w = &first["data"]["working_copy_ref"];
    let feedback = client.tool("hetu_save_task_feedback",json!({"task_ref":r,"expected_feedback_head":null,"target_refs":[{"kind":"working_copy","working_copy_ref":w}],"intent":"request_changes","public_comment":"保留结尾，重写争执。","selected_refs":[],"operation_key":"feedback"})).await;
    assert_eq!(feedback["status"], "succeeded", "{feedback}");
    let f = &feedback["data"]["feedback_ref"];
    let saved = client.tool("hetu_save_working_copy",json!({"task_ref":r,"working_copy_id":w["working_copy_id"],"expected":w,"content":"不解释动机的争执。\n\n结尾保留。","feedback_refs":[f],"operation_key":"revise"})).await;
    assert_eq!(saved["status"], "succeeded", "{saved}");
    let result = client.tool("hetu_submit_creative_result",json!({"task_ref":r,"request_sha256":task["request_sha256"],"working_copy_refs":[saved["data"]["working_copy_ref"]],"feedback_refs":[f],"complete":true,"missing_items":[],"provenance":{"client":"stdio-test","skill_version":"1"},"operation_key":"submit"})).await;
    assert_eq!(result["status"], "succeeded", "{result}");
    let opinions = client
        .tool("hetu_list_task_feedback", json!({"task_ref":r}))
        .await;
    assert_eq!(
        opinions["data"]["feedback"][0]["reported_result_refs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let old = client
        .tool(
            "hetu_read_working_copy",
            json!({"task_ref":r,"working_copy_ref":w}),
        )
        .await;
    assert_eq!(
        old["data"]["revision"]["content"],
        "灯下争执。\n\n结尾保留。"
    );
    assert_eq!(
        call(&k, "documents.get", json!({"document_id":doc_id}))["data"],
        before["data"]
    );
    client.close().await;
}
