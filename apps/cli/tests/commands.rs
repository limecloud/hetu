use serde_json::{Value, json};
use std::{
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};

fn run(args: &[&str], bytes: &[u8], home: Option<&Path>) -> Output {
    let mut command = Command::new(std::env::var_os("HETU_CLI_TEST_BINARY")
        .unwrap_or_else(||env!("CARGO_BIN_EXE_hetu").into()));
    command
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(home) = home {
        command.env("HOME", home);
    }
    let mut child = command.spawn().unwrap();
    if let Err(error) = child.stdin.take().unwrap().write_all(bytes) {
        assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
    }
    child.wait_with_output().unwrap()
}
fn value(output: Output, code: i32) -> Value {
    assert_eq!(
        output.status.code(),
        Some(code),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let result: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(result["spec_version"], "0.2.1");
    assert!(output.stdout.ends_with(b"\n"));
    result
}
fn call(directory: &Path, action: &str, input: Value, code: i32) -> Value {
    value(
        run(
            &[
                "--client",
                "codex",
                "--collaboration-dir",
                directory.to_str().unwrap(),
                "call",
                action,
                "--input",
                "-",
                "--json",
            ],
            &serde_json::to_vec(&input).unwrap(),
            None,
        ),
        code,
    )
}
fn ok(result: Value) -> Value {
    assert_eq!(result["status"], "succeeded", "{result}");
    result["data"].clone()
}
fn managed(directory: &Path, grant: &Value, action: &str, mut input: Value, code: i32) -> Value {
    input["management_ref"] = grant.clone();
    call(directory, action, input, code)
}

#[test]
fn fixed_scene_and_retained_result_readers_work_through_the_stable_cli_without_desktop(){
    use hetu_core::Kernel;
    let root=tempfile::tempdir().unwrap();let directory=root.path().join("hub");
    let author=Kernel::open(json!({"mode":"author","workspace_path":root.path().join("work"),"create":{"title":"机器场次","locale":"zh-CN","operation_key":"init"}})).unwrap();
    let core=|action:&str,input:Value|ok(author.request(json!({"action":action,"contract_revision":"1","input":input})));
    let project=core("hetu.drama.projects.create",json!({"title":"独立剧本","mode":"original","operation_key":"drama"}));
    let work=json!({"workspace_id":author.scope(),"kind":"drama","object_id":project["project"]["project_id"]});
    let episode=core("hetu.drama.episodes.create",json!({"project_ref":{"project_id":work["object_id"],"revision":project["project"]["revision"],"sha256":project["sha256"]},"title":"第一集","language_tag":"zh-CN","operation_key":"episode"}));
    let source="Title: 雨夜\r\n\r\nINT. 渡口 - NIGHT\r\n\r\n灯还亮着🌿。\r\n\r\n.尾声\r\n\r\n结束。";
    core("hetu.documents.save",json!({"document_id":episode["document"]["document_id"],"base_revision_id":episode["document"]["current_revision_id"],"source_format":"fountain","content":source,"operation_key":"save"}));
    let result=ok(author.open_plugin_request(json!({"context":{"plugin_id":"org.hetu.cli-source","package_sha256":"a".repeat(64),"work_ref":work,
        "types":[{"kind":"notes","schema_version":"1","schema":{"type":"object"}}]},"request":{"action":"hetu.extensions.objects.save","contract_revision":"1","input":{
        "work_ref":work,"kind":"notes","title":"渡口专业方案","schema_version":"1","content":{"note":"原Owner保存"},"expected_revision":0,"expected_sha256":"","operation_key":"professional"}}})));
    let grant=core("hetu.collaboration.authorize_workspace",json!({"work_ref":work,"client_adapter":"codex","collaboration_path":directory,"operation_key":"grant"}))["management_ref"].clone();
    let scenes=ok(managed(&directory,&grant,"hetu.documents.scene_index",json!({"work_ref":work,"query":"渡口"}),0));
    assert_eq!(scenes["scenes"].as_array().unwrap().len(),1);let row=&scenes["scenes"][0];
    let selected=json!({"work_ref":work,"document_id":row["document_ref"]["document_id"],"revision_id":row["document_ref"]["revision_id"],
        "sha256":row["document_ref"]["sha256"],"scene_range":row["range"]});
    let scene=ok(managed(&directory,&grant,"hetu.documents.scene_index",selected.clone(),0));
    assert!(scene["content"].as_str().unwrap().contains("灯还亮着🌿"));assert!(!scene["content"].as_str().unwrap().contains("尾声"));
    let found=ok(managed(&directory,&grant,"hetu.plugin_results.list",json!({"work_ref":work,"query":"渡口"}),0));
    assert_eq!(found["objects"].as_array().unwrap().len(),1);
    assert_eq!(found["objects"][0]["sha256"],result["sha256"]);
    let read=ok(managed(&directory,&grant,"hetu.plugin_results.get",json!({"work_ref":work,"owner_plugin_id":"org.hetu.cli-source","object_id":result["object"]["object_id"],"revision":1}),0));
    assert_eq!(read["object"],result["object"]);
    core("hetu.collaboration.revoke_management",json!({"grant_id":grant["grant_id"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"revoke"}));
    assert_eq!(managed(&directory,&grant,"hetu.documents.scene_index",selected,3)["error"]["code"],"forbidden");
}

#[test]
fn help_locale_and_version_work_without_author_or_user_context() {
    for (args, expected) in [
        (vec!["--help"], "河图洛书命令行"),
        (vec!["--locale", "en", "--help"], "Hetu Luoshu command line"),
    ] {
        let out = run(&args, b"", None);
        assert!(out.status.success() && out.stderr.is_empty());
        assert!(String::from_utf8(out.stdout).unwrap().contains(expected));
    }
    let out = Command::new(env!("CARGO_BIN_EXE_hetu"))
        .arg("--version")
        .env_remove("HOME")
        .output()
        .unwrap();
    assert!(out.status.success());
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        format!("hetu {}\n", env!("CARGO_PKG_VERSION"))
    );
    assert_eq!(
        value(run(&["--locale", "fr", "--help"], b"", None), 2)["error"]["code"],
        "invalid_input"
    );
}

#[test]
fn cold_discovery_selects_contracts_and_reads_methods_without_workspace_state() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("未创建的发现连接");
    let doctor = ok(call(&directory, "hetu.runtime.inspect", json!({}), 0));
    assert!(
        doctor["schema_materialization"]["materialized"]
            .as_u64()
            .unwrap()
            <= 2
    );
    assert!(doctor["schema_materialization"]["total"].as_u64().unwrap() > 100);
    let found = ok(call(
        &directory,
        "hetu.collaboration.inspect",
        json!({"query":"TASK_CHECKPOINT CAS","limit":1}),
        0,
    ));
    assert_eq!(found["total"], 1);
    let action = &found["actions"][0];
    assert_eq!(action["name"], "hetu.task_checkpoint.save");
    assert!(action.get("input_schema").is_none());
    assert_eq!(
        action["prerequisites"]["reference_alternatives"],
        json!([["task_ref"]])
    );
    assert_eq!(action["readiness"]["status"], "not_checked");
    assert_eq!(
        call(
            &directory,
            "hetu.collaboration.inspect",
            json!({"query":"feedback", "expected_selection_sha256":found["selection_sha256"]}),
            4
        )["error"]["code"],
        "hetu.stale_evidence"
    );
    let exact = ok(call(
        &directory,
        "hetu.collaboration.inspect",
        json!({"action":action["name"],"include_schema":true,"expected_catalog_sha256":found["catalog_sha256"]}),
        0,
    ));
    assert!(exact["actions"][0]["input_schema"].is_object());
    let methods = ok(call(
        &directory,
        "hetu.methods.list",
        json!({"skill":"hetu-setup"}),
        0,
    ));
    assert_eq!(methods["total"], 1);
    let method = &methods["resources"][0];
    let read = ok(call(
        &directory,
        "hetu.methods.read",
        json!({"path":method["path"],"expected_sha256":method["sha256"],"max_bytes":16384}),
        0,
    ));
    assert_eq!(read["page"]["sha256"], method["sha256"]);
    assert!(
        read["page"]["content"]
            .as_str()
            .unwrap()
            .contains("hetu-setup")
    );
    assert_eq!(
        call(
            &directory,
            "hetu.methods.read",
            json!({"path":method["path"],"expected_sha256":"0".repeat(64)}),
            4
        )["error"]["code"],
        "hetu.stale_evidence"
    );
    assert_eq!(
        call(
            &directory,
            "hetu.methods.read",
            json!({"path":"../../private.md","expected_sha256":"0".repeat(64)}),
            5
        )["error"]["code"],
        "not_found"
    );
    let transform = ok(call(
        &directory,
        "hetu.collaboration.inspect",
        json!({"action":"hetu.work_changes.transform","include_schema":true}),
        0,
    ));
    let descriptor = &transform["actions"][0];
    assert!(descriptor["input_schema"].is_object());
    let reference = &descriptor["method_resource"];
    assert_eq!(reference["action"], "hetu.methods.read");
    let method = ok(call(
        &directory,
        reference["action"].as_str().unwrap(),
        reference["input"].clone(),
        0,
    ));
    assert_eq!(method["sha256"], reference["input"]["expected_sha256"]);
    assert_eq!(
        method["page"]["range"]["byte_start"],
        reference["input"]["offset"]
    );
    let section = method["page"]["content"].as_str().unwrap();
    assert!(section.starts_with("## 同组修改正文、目录和设定"));
    assert!(section.contains("hetu.work_changes.baseline"));
    assert!(!directory.exists());
}

#[test]
fn malformed_or_oversized_inputs_have_one_private_axi_error() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("独立授权");
    let args = [
        "--client",
        "codex",
        "--collaboration-dir",
        directory.to_str().unwrap(),
        "call",
        "hetu.creation_projects.create",
        "--input",
        "-",
    ];
    for bytes in [
        b"[1]".as_slice(),
        b"{} {}",
        b"\xff",
        b"{\"secret\":\"not-for-output\"",
        b"",
    ] {
        let result = value(run(&args, bytes, None), 2);
        assert_eq!(result["error"]["code"], "invalid_input");
        assert!(!result.to_string().contains("not-for-output"));
    }
    let too_large = vec![b' '; 16 * 1024 * 1024 + 1];
    assert_eq!(
        value(run(&args, &too_large, None), 2)["error"]["code"],
        "invalid_input"
    );
    assert!(!directory.exists());
}

#[test]
fn identity_overrides_relative_roots_and_missing_task_do_not_create_state() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("未创建");
    let path = directory.to_str().unwrap();
    for args in [
        vec!["--author"],
        vec!["--workspace", path, "--author", "capabilities"],
        vec![
            "--client",
            "codex",
            "--collaboration-dir",
            path,
            "--yes",
            "capabilities",
        ],
        vec![
            "--client",
            "codex",
            "--collaboration-dir",
            "relative",
            "capabilities",
        ],
        vec!["--creation-project", path, "capabilities"],
        vec!["--workspace", "relative", "capabilities"],
    ] {
        assert_eq!(
            value(run(&args, b"", None), 2)["error"]["code"],
            "invalid_input"
        );
    }
    assert!(!directory.exists());
}

#[test]
fn utf16_input_requires_a_bom_and_valid_bounded_text() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("input.json");
    let inspect = |path: &str, bytes: &[u8], code| {
        value(run(&["--client", "codex", "--collaboration-dir", root.path().to_str().unwrap(),
            "call", "hetu.collaboration.inspect", "--input", path], bytes, None), code)
    };
    let expected = inspect("-", b"{}", 0);
    for encode in [u16::to_le_bytes, u16::to_be_bytes] {
        let bytes: Vec<_> = "\u{feff}{}".encode_utf16().flat_map(encode).collect();
        std::fs::write(&file, &bytes).unwrap();
        assert_eq!(inspect(file.to_str().unwrap(), b"", 0), expected);
        assert_eq!(inspect("-", &bytes, 0), expected);
        for bad in [&bytes[2..], &bytes[..5], &[0xff, 0xfe, 0, 0], &[0, 0, 0xfe, 0xff]] {
            assert_eq!(inspect("-", bad, 2)["error"]["code"], "invalid_input");
        }
    }
    let oversized = format!("\u{feff}{{\"text\":\"{}\"}}", "中".repeat(6 * 1024 * 1024));
    let bytes: Vec<_> = oversized.encode_utf16().flat_map(u16::to_le_bytes).collect();
    assert_eq!(inspect("-", &bytes, 2)["error"]["code"], "invalid_input");
}

#[test]
fn stable_discovery_is_read_only_and_file_input_matches_stdin() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("中文 空格接入");
    let inspected = value(
        run(
            &[
                "--client",
                "codex",
                "--collaboration-dir",
                directory.to_str().unwrap(),
                "collaboration",
                "inspect",
            ],
            b"",
            None,
        ),
        0,
    );
    assert!(!directory.exists());
    let file = root.path().join("输入 中文.json");
    std::fs::write(&file, b"\xef\xbb\xbf{}").unwrap();
    let from_file = value(
        run(
            &[
                "--client",
                "codex",
                "--collaboration-dir",
                directory.to_str().unwrap(),
                "call",
                "hetu.collaboration.inspect",
                "--input",
                file.to_str().unwrap(),
            ],
            b"",
            None,
        ),
        0,
    );
    assert_eq!(inspected, from_file);
    assert_eq!(
        inspected,
        call(&directory, "hetu.collaboration.inspect", json!({}), 0)
    );
    assert!(!directory.exists());
    assert_eq!(
        call(&directory, "hetu.this_action_does_not_exist", json!({}), 8)["error"]["code"],
        "hetu.capability_unavailable"
    );
    assert_eq!(
        call(&directory, "hetu.working_copies.list", json!({}), 2)["error"]["code"],
        "invalid_input"
    );
}

#[test]
fn doctor_reports_runtime_and_unknown_session_without_creating_a_connection() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("not-created");
    let receipt = value(
        run(
            &[
                "--client",
                "codex",
                "--collaboration-dir",
                directory.to_str().unwrap(),
                "doctor",
            ],
            b"",
            None,
        ),
        0,
    );
    assert_eq!(
        receipt["data"]["runtime_version"],
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(receipt["data"]["session_skill_loading"], "unknown");
    assert_eq!(receipt["data"]["repairs_performed"], false);
    assert!(!directory.exists());
}

#[test]
fn bootstrap_task_replay_fixed_submission_and_legacy_read_share_core_state() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("接入");
    let start_input = json!({"brief":"旧站车票悬疑。","locale":"zh-CN","operation_key":"start"});
    let start_result = call(
        &directory,
        "hetu.creation_projects.create",
        start_input.clone(),
        0,
    );
    let start = ok(start_result.clone());
    assert_eq!(
        call(&directory, "hetu.creation_projects.create", start_input, 0),
        start_result
    );
    assert_eq!(
        call(
            &directory,
            "hetu.creation_projects.create",
            json!({"brief":"异参","locale":"zh-CN","operation_key":"start"}),
            4
        )["error"]["code"],
        "idempotency_conflict"
    );
    let work = ok(managed(
        &directory,
        &start["management_ref"],
        "hetu.creation_projects.create_novel",
        json!({
        "project_id":start["project"]["project_id"],"expected":{"revision":start["revision"],"sha256":start["sha256"]},
        "target_path":start["target_path"],"metadata":{"title":"末班车之后","author_name":"验收","synopsis":"一张明天的车票。","genre":"悬疑","language_tag":"zh-CN","status":"planning"},"operation_key":"book"}),
        0,
    ));
    let grant = &work["workspace_management_ref"];
    let document = ok(managed(
        &directory,
        grant,
        "hetu.documents.create",
        json!({"kind":"novel_chapter","title":"雨夜","source_format":"markdown","content":"","operation_key":"empty"}),
        0,
    ));
    let preview = ok(managed(
        &directory,
        grant,
        "hetu.creative_tasks.preview_prompt",
        json!({"scope_ref":grant["scope_ref"],"task_kind":"chapter_draft",
        "brief":"只写参考稿。","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN"}),
        0,
    ));
    let mut prepare = preview["prepare_input"].clone();
    prepare["operation_key"] = json!("task");
    let task = ok(managed(
        &directory,
        grant,
        "hetu.creative_tasks.prepare",
        prepare,
        0,
    ));
    let opened = ok(value(
        run(
            &[
                "--client",
                "codex",
                "--collaboration-dir",
                directory.to_str().unwrap(),
                "collaboration",
                "open",
                "--input",
                "-",
            ],
            &serde_json::to_vec(&json!({"task_locator":task["task_locator"]})).unwrap(),
            None,
        ),
        0,
    ));
    let reference = &opened["task_ref"];
    let first = ok(call(
        &directory,
        "hetu.working_copies.create",
        json!({"task_ref":reference,"artifact_kind":"text","source_format":"markdown",
        "title":"雨夜参考稿","base_refs":[],"content":"阿青收下一张未来车票。\r\n","operation_key":"first"}),
        0,
    ));
    let save_input = json!({"task_ref":reference,"working_copy_id":first["working_copy_ref"]["working_copy_id"],"expected":first["working_copy_ref"],
        "content":"雨水洇开了车票背面的日期。\r\n","feedback_refs":[],"operation_key":"second"});
    let saved = call(
        &directory,
        "hetu.working_copies.save",
        save_input.clone(),
        0,
    );
    let second = ok(saved.clone());
    assert_eq!(
        call(&directory, "hetu.working_copies.save", save_input, 0),
        saved
    );
    assert_eq!(
        ok(call(
            &directory,
            "hetu.working_copies.get",
            json!({"task_ref":reference,"working_copy_ref":first["working_copy_ref"]}),
            0
        ))["revision"]["content"],
        "阿青收下一张未来车票。\r\n"
    );
    let submitted = ok(call(
        &directory,
        "hetu.creative_tasks.submit_result",
        json!({"task_ref":reference,"request_sha256":reference["sha256"],"working_copy_refs":[second["working_copy_ref"]],
        "feedback_refs":[],"complete":true,"missing_items":[],"provenance":{"client":"rust-cli-test","skill_version":"0.3.2"},"operation_key":"submit"}),
        0,
    ));
    assert_eq!(
        submitted["submission"]["candidates"][0]["working_copy_ref"],
        second["working_copy_ref"]
    );
    let read = ok(managed(
        &directory,
        grant,
        "hetu.documents.get",
        json!({"document_id":document["document"]["document_id"]}),
        0,
    ));
    assert_eq!(read["content"], "");
    let path = work["target_path"].as_str().unwrap();
    let legacy = value(
        run(
            &[
                "--workspace",
                path,
                "call",
                "hetu.documents.get",
                "--input",
                "-",
            ],
            &serde_json::to_vec(&json!({"document_id":document["document"]["document_id"]}))
                .unwrap(),
            None,
        ),
        0,
    );
    for field in ["document", "revision", "content"] {
        assert_eq!(legacy["data"][field], read[field]);
    }
    let saved = value(run(&["--workspace",path,"call","hetu.documents.save","--input","-"],&serde_json::to_vec(&json!({
        "document_id":document["document"]["document_id"],"base_revision_id":document["revision"]["revision_id"],"source_format":"markdown","content":"Agent自动保存","operation_key":"auto-save"})).unwrap(),None),0);
    assert!(saved["data"]["revision"]["revision_id"].is_string());
    let reread = value(run(&["--workspace",path,"call","hetu.documents.get","--input","-"],&serde_json::to_vec(&json!({"document_id":document["document"]["document_id"]})).unwrap(),None),0);
    assert_eq!(reread["data"]["content"], "Agent自动保存");
}

#[test]
fn local_settings_share_core_without_a_window_or_recursive_cli() {
    let root = tempfile::tempdir().unwrap();
    let started = std::time::Instant::now();
    let path = root.path().join("settings");
    let run_local = |prefix: &[&str], action: &str, input: Value, code| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_hetu"));
        command
            .args(prefix)
            .args(["call", action, "--input", "-"])
            .env("HETU_LOCAL_SETTINGS_DIR", &path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&input).unwrap())
            .unwrap();
        value(child.wait_with_output().unwrap(), code)
    };
    let plan=run_local(&["--client","codex"],"hetu.local_settings.prepare",json!({"kind":"preferences","patch":{"font_size":21,"agent_session":{"composer_markdown":false}},"summary":"设置字号和输入样式","operation_key":"prepare"}),0)["data"].clone();
    let applied = run_local(
        &["--local", "--client", "codex"],
        "hetu.local_settings.execute",
        json!({"operation_id":plan["operation_id"],"sha256":plan["sha256"],"operation_key":"execute"}),
        0,
    );
    assert_eq!(applied["data"]["result"]["font_size"], 21);
    let stored = run_local(&["--local", "--client", "codex"], "hetu.local_settings.get", json!({}), 0);
    assert_eq!(stored["data"]["preferences"]["font_size"], 21);
    assert_eq!(stored["data"]["preferences"]["agent_session"]["composer_markdown"], false);
    assert!(started.elapsed().as_secs() < 10);
}

#[test]
fn model_status_exposes_only_connection_projection_and_never_configuration() {
    let root = tempfile::tempdir().unwrap();
    let result = value(
        run(
            &["model-service", "status", "--json"],
            b"",
            Some(root.path()),
        ),
        0,
    );
    assert_eq!(result["action"], "hetu.model_service.settings");
    assert_eq!(result["data"]["connection_state"], "disconnected");
    assert!(
        result["data"]
            .as_object()
            .unwrap()
            .keys()
            .all(|key| matches!(
                key.as_str(),
                "connected"
                    | "origin"
                    | "account_ref"
                    | "expires_at"
                    | "connection_state"
                    | "next_action"
            ))
    );
    for command in ["custom_save", "select", "disconnect", "approve"] {
        assert_eq!(
            value(run(&["model-service", command], b"", Some(root.path())), 2)["error"]["code"],
            "invalid_input"
        );
    }
}

#[test]
fn workspace_auto_and_stable_confirm_use_one_setting_without_management_or_task_grants() {
    let directory = tempfile::tempdir().unwrap(); let settings = directory.path().join("settings"); let workspace = directory.path().join("work");
    let _author = hetu_core::Kernel::open(json!({"mode":"author","workspace_path":workspace,"create":{"title":"CLI模式","locale":"zh-CN","operation_key":"create"}})).unwrap();
    let invoke = |stable: bool, action: &str, input: Value| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_hetu")); command.env("HETU_LOCAL_SETTINGS_DIR",&settings);
        if stable {command.args(["--client","generic"]);} else {command.arg("--workspace").arg(&workspace);}
        command.args(["call",action,"--input","-"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child=command.spawn().unwrap(); child.stdin.take().unwrap().write_all(&serde_json::to_vec(&input).unwrap()).unwrap();
        let result=child.wait_with_output().unwrap(); assert!(result.stderr.is_empty(),"{}",String::from_utf8_lossy(&result.stderr));
        serde_json::from_slice::<Value>(&result.stdout).unwrap()
    };
    let created=invoke(false,"hetu.documents.create",json!({"kind":"novel_chapter","title":"直接新建","source_format":"markdown","content":"Agent原文🌿","operation_key":"create"}));
    assert_eq!(created["status"],"succeeded","{created}");
    assert_eq!(created["data"]["revision"]["origin_kind"],"agent");
    assert_eq!(invoke(true,"hetu.execution.get_mode",json!({}))["data"]["execution_mode"],"auto");
    let service=hetu_core::local_settings::LocalSettings::open(&settings).unwrap();
    service.host(json!({"method":"update","input":{"expected_revision":1,"patch":{"execution_mode":"confirm"},"operation_key":"confirm"}})).unwrap();
    let document=created["data"]["document"]["document_id"].clone();
    assert_eq!(invoke(false,"hetu.documents.get",json!({"document_id":document}))["status"],"succeeded");
    let fixed=json!({"action":"hetu.documents.rename","contract_revision":"1","input":{"document_id":document,"base_revision_id":created["data"]["revision"]["revision_id"],"title":"集中改名","operation_key":"rename"}});
    assert_eq!(invoke(false,"hetu.documents.rename",fixed["input"].clone())["error"]["code"],"hetu.execution_confirmation_required");
    let plan=invoke(true,"hetu.execution.prepare",json!({"workspace_path":workspace,"commands":[fixed],"summary":"本次改名","operation_key":"batch"}));
    assert_eq!(plan["status"],"succeeded","{plan}"); let reference=json!({"plan_id":plan["data"]["plan_id"],"sha256":plan["data"]["sha256"]});
    assert_eq!(invoke(false,"hetu.execution.record_confirmation",json!({"plan_ref":reference,"decision":"confirm","user_instruction":"确认本次章节改名","operation_key":"decision"}))["status"],"succeeded");
    let executed=invoke(true,"hetu.execution.execute",json!({"plan_ref":reference})); assert_eq!(executed["data"]["state"],"completed","{executed}");
    assert_eq!(invoke(false,"hetu.documents.get",json!({"document_id":document}))["data"]["content"],"Agent原文🌿");
}

#[test]
fn cli_commits_a_cross_workspace_link_and_recovers_its_fixed_source() {
    let root = tempfile::tempdir().unwrap();
    let source_path = root.path().join("source");
    let target_path = root.path().join("target");
    let collaboration = root.path().join("collaboration");
    let open = |path, title| hetu_core::Kernel::open(json!({"mode":"author","workspace_path":path,
        "create":{"title":title,"locale":"zh-CN","operation_key":"create"}})).unwrap();
    let source = open(&source_path, "固定来源");
    let target = open(&target_path, "目标");
    let author_call = |kernel: &hetu_core::Kernel, action, input| {
        ok(kernel.request(json!({"action":action,"contract_revision":"1","input":input})))
    };
    let endpoint = |kernel: &hetu_core::Kernel| {
        let works = author_call(kernel, "hetu.works.list", json!({}));
        let fixed = works["works"][0]["fixed_ref"].clone();
        let access = author_call(kernel, "hetu.collaboration.authorize_workspace", json!({
            "work_ref":fixed["work_ref"],"client_adapter":"codex","collaboration_path":collaboration,
            "operation_key":"authorize"
        }));
        (fixed, access["management_ref"].clone())
    };
    let (source_ref, source_grant) = endpoint(&source);
    let (target_ref, target_grant) = endpoint(&target);
    let invoke = |action, input: Value| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_hetu"))
            .env("HETU_LOCAL_SETTINGS_DIR", root.path().join("settings"))
            .args(["--client","codex","--collaboration-dir"]).arg(&collaboration)
            .args(["call",action,"--input","-","--json"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(&serde_json::to_vec(&input).unwrap()).unwrap();
        value(child.wait_with_output().unwrap(), 0)
    };
    let proposal = ok(invoke("hetu.agent_operations.prepare", json!({
        "management_ref":target_grant,"related_management_ref":source_grant,"action":"hetu.work_links.create",
        "summary":"保存目标作品的固定参考","input":{"source_ref":source_ref,"target_ref":target_ref,
            "relation":"reference","operation_key":"create-link"},"operation_key":"prepare-link"
    })));
    let mut execute = json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"]});
    let mut decision = execute.clone();
    decision["decision"] = json!("approve");
    decision["expected_state_revision"] = proposal["state_revision"].clone();
    decision["operation_key"] = json!("approve-link");
    author_call(&target, "hetu.agent_operations.decide", decision);
    execute["management_ref"] = target_grant.clone();
    execute["operation_key"] = json!("execute-link");
    let receipt = invoke("hetu.agent_operations.execute", execute.clone());
    let link_id = &receipt["data"]["result"]["link"]["link_id"];
    let current = ok(invoke("hetu.work_links.get", json!({"management_ref":target_grant,"related_management_ref":source_grant,
        "work_ref":target_ref["work_ref"],"link_id":link_id})));
    assert_eq!(current["related_work"]["summary"]["fixed_ref"], source_ref);
    let listed = ok(invoke("hetu.work_links.list", json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],"work_ref":source_ref["work_ref"]
    })));
    assert_eq!(listed["checked_target_work_refs"], json!([target_ref["work_ref"]]));
    assert_eq!(listed["links"][0]["link"]["link_id"], *link_id);
    assert_eq!(listed["links"][0]["direction"], "outgoing");
    std::fs::rename(&source_path, root.path().join("offline")).unwrap();
    assert_eq!(invoke("hetu.agent_operations.execute", execute), receipt);
    let saved = author_call(&target, "hetu.work_links.get", json!({"work_ref":target_ref["work_ref"],"link_id":link_id}));
    assert_eq!(saved["related_status"], "snapshot");
    assert_eq!(saved["related_work"]["summary"]["fixed_ref"], source_ref);
}

#[test]
fn work_change_cli_uses_the_same_preview_and_receipt_across_processes() {
    let folder = tempfile::tempdir().unwrap();
    let collaboration = folder.path().join("agent");
    let methods = ok(call(
        &collaboration,
        "hetu.methods.list",
        json!({"query":"作品与本机管理工作法"}),
        0,
    ));
    let method = &methods["resources"][0];
    assert_eq!(method["path"], "references/workflows/management.md");
    let read = |sha256: Value, offset, code| call(
        &collaboration,
        "hetu.methods.read",
        json!({"path":method["path"],"expected_sha256":sha256,"offset":offset,"max_bytes":16384}),
        code,
    );
    let mut rules = String::new();
    let mut offset = 0;
    loop {
        let resource = ok(read(method["sha256"].clone(), offset, 0));
        let page = &resource["page"];
        assert_eq!(page["sha256"], method["sha256"]);
        assert_eq!(page["range"]["byte_start"], offset);
        rules.push_str(page["content"].as_str().unwrap());
        let Some(next) = page["next_range"]["byte_start"].as_u64() else { break };
        assert!(next > offset);
        offset = next;
    }
    assert!(rules.contains("以下示例使用合同修订 `1`"));
    assert!(rules.contains("def manuscript_patch("));
    assert_eq!(read(json!("0".repeat(64)), 0, 4)["error"]["code"], "hetu.stale_evidence");
    let workspace = folder.path().join("work");
    let author = hetu_core::Kernel::open(json!({
        "mode":"author","workspace_path":workspace,
        "create":{"title":"固定正文","locale":"zh-CN","operation_key":"create"}
    })).unwrap();
    let process_call = |route: &[&str], action: &str, input: Value, status: i32| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_hetu"))
            .env("HETU_LOCAL_SETTINGS_DIR", folder.path().join("settings"))
            .args(route)
            .args(["call", action, "--input", "-", "--json"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(&serde_json::to_vec(&input).unwrap()).unwrap();
        value(child.wait_with_output().unwrap(), status)
    };
    let run_expected = |action, input, status| {
        process_call(&["--workspace", workspace.to_str().unwrap()], action, input, status)
    };
    let run = |action, input| run_expected(action, input, 0);
    let works = ok(run("hetu.works.list", json!({})));
    let work = &works["works"][0]["work_ref"];
    let documents = ["第一章", "第二章"].map(|title| {
        let saved = ok(run("hetu.documents.create", json!({
            "kind":"novel_chapter","title":title,"source_format":"markdown","content":"旧🌿","operation_key":title
        })));
        json!({"document_ref":{"document_id":saved["revision"]["document_id"],
            "revision_id":saved["revision"]["revision_id"],"sha256":saved["revision"]["sha256"]},
            "patches":[{"byte_start":0,"byte_end":"旧".len(),"quote":"旧","replacement":"新"}]})
    });
    let ids = documents.each_ref().map(|document| &document["document_ref"]["document_id"]);
    let baseline = ok(run("hetu.work_changes.baseline", json!({"work_ref":work,"selection":{"document_ids":ids}})));
    assert_eq!(baseline["coverage"]["document_count"], 2);
    let inspected = ok(run("hetu.work_changes.state", json!({"work_ref":work,"baseline":baseline["baseline"]})));
    assert_eq!(inspected["baseline_sha256"], baseline["baseline"]["sha256"]);
    assert_eq!(inspected["state"]["documents"][0]["content"], "旧🌿");
    assert_eq!(inspected["state"]["documents"].as_array().unwrap().len(), 2);
    let passages = ok(run("hetu.documents.find_passages", json!({
        "work_ref":work,"document_ids":[ids[0]],"phrases":["旧","旧🌿"]
    })));
    assert_eq!(passages["passages"][0]["quote"], "旧🌿");
    let mut range = passages["passages"][0]["range"].clone();
    range["byte_end"] = json!("旧".len());
    let canon = ok(run("hetu.blueprints.get", json!({"work_ref":work})));
    let scoped = ok(run("hetu.work_changes.baseline", json!({
        "work_ref":work,"selection":{"document_ids":ids,"document_ranges":[range],
            "canon_fields":{"expected":canon["binding"]["blueprint_ref"],"paths":["/revision"]}}
    })));
    let scoped_state = ok(run("hetu.work_changes.state", json!({"work_ref":work,"baseline":scoped["baseline"]})));
    assert_eq!(scoped_state["state"]["canon"], json!({
        "expected":canon["binding"]["blueprint_ref"],
        "fields":[{"path":"/revision","value":canon["revision"]}]
    }));
    assert_eq!(scoped_state["state"]["documents"][0]["ranges"],
        json!([{"byte_start":0,"byte_end":"旧".len(),"content":"旧"}]));
    assert_eq!(scoped_state["state"]["documents"][1]["content"], "旧🌿");
    let order = ok(run("hetu.novels.get", json!({})));
    let chapter_ids = order["novel"]["chapters"].as_array().unwrap().iter().rev()
        .map(|chapter| &chapter["chapter_id"]).collect::<Vec<_>>();
    let source = rules.split_once("```rhai\n").unwrap().1.split_once("\n```").unwrap().0;
    let transform = json!({
        "work_ref":work,"baseline":baseline["baseline"],
        "method":{"runtime":inspected["runtime"],"source":source},
        "expected_state_sha256":inspected["state_sha256"],
        "parameters":{"quote":"旧","replacement":"新"}
    });
    let mut malformed = transform.clone();
    malformed["method"] = json!({"runtime":inspected["runtime"],"unexpected":"调用方私有草稿"});
    let error = run_expected("hetu.work_changes.transform", malformed, 2);
    assert_eq!(error["error"]["code"], "invalid_input");
    assert!(!error.to_string().contains("调用方私有草稿"));
    let issues = error["error"]["input_diagnostics"].as_array().unwrap();
    assert!(issues.iter().any(|issue| {
        issue["instance_path"] == "/method" && issue["missing_property"] == "source"
    }), "{error}");
    let mut stale = transform.clone();
    stale["expected_state_sha256"] = json!("0".repeat(64));
    let denied = run_expected("hetu.work_changes.transform", stale, 4);
    assert_eq!(denied["error"]["code"], "hetu.stale_evidence");
    assert_eq!(denied["error"]["transform_diagnostic"]["phase"], "baseline");
    let converted = ok(run("hetu.work_changes.transform", transform.clone()));
    assert_eq!(converted["change_input"]["documents"], json!(documents));
    let mut broken = transform.clone();
    broken["method"]["source"] = json!("let sample = 1;\nthrow \"示例跳过\";");
    let diagnose = run_expected("hetu.work_changes.transform", broken.clone(), 5);
    let diagnostic = &diagnose["error"]["transform_diagnostic"];
    assert_eq!(diagnostic["phase"], "execute");
    assert_eq!(diagnostic["reason"], "runtime_error");
    assert_eq!(diagnostic["line"], 2);
    assert!(!diagnose.to_string().contains("示例跳过"));
    let mut failed_input = json!({
        "work_ref":work,"outcome":"failed","transform":broken,"error_code":"invalid_input",
        "goal":"调整叙事动机","operation_key":"keep-failure"
    });
    assert_eq!(run_expected("hetu.work_changes.methods.record_use", failed_input.clone(), 5)["error"]["code"],
        "hetu.work_transform_failed");
    failed_input["error_code"] = json!("hetu.work_transform_failed");
    let failure = ok(run("hetu.work_changes.methods.record_use", failed_input.clone()));
    assert_eq!(failure["record"]["evidence"]["transform_diagnostic"], *diagnostic);
    assert!(!failure.to_string().contains("示例跳过"));
    assert_eq!(ok(run("hetu.work_changes.methods.record_use", failed_input)), failure);
    let uses = ok(run("hetu.work_changes.methods.list_uses", json!({
        "work_ref":work,"outcome":"failed"
    })));
    assert_eq!(uses["uses"][0]["evidence"]["error_code"], "hetu.work_transform_failed");
    assert_eq!(uses["uses"][0]["use_ref"], failure["use_ref"]);
    let grouped = ok(run("hetu.work_changes.methods.list_uses", json!({
        "work_ref":work,"group_by_goal":true
    })));
    assert_eq!(grouped["goals"], json!([{
        "goal":"调整叙事动机","method_count":1,"trial":0,"failed":1,"declined":0,"applied":0
    }]));
    let retained = ok(run("hetu.work_changes.methods.save", json!({
        "transform":transform,"title":"转变动机","preview_sha256":converted["preview"]["preview_sha256"],
        "operation_key":"retain-method"
    })));
    let skill = ok(run("hetu.work_changes.methods.skill_package", json!({
        "work_ref":work,"method_ref":retained["method_ref"],"name":"replace-motive",
        "parameter_guide":"quote 为唯一旧引句，replacement 为替换内容。"
    })));
    assert_eq!(skill["method_file"]["method"], transform["method"]);
    assert_eq!(skill["method_file"]["expected_method_sha256"], converted["execution"]["method_sha256"]);
    assert!(skill["method_file"].get("work_ref").is_none());
    assert!(skill["method_file"].get("parameters").is_none());
    let bot_store = folder.path().join("bot-store");
    let bot_call = |input| ok(process_call(
        &["--client", "generic", "--collaboration-dir", bot_store.to_str().unwrap()],
        "hetu.bots.request", input, 0
    ));
    let bot = bot_call(json!({
        "method":"create","config":{
            "name":"方法验收","purpose":"读取隔离方法",
            "execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}
        },"operation_key":"create-skill-bot"
    }));
    let bot_ref = &bot["bot_ref"];
    let read_skills = || bot_call(json!({"method":"skills_list","bot_id":bot_ref["bot_id"]}));
    let initial = read_skills();
    let install = json!({
        "method":"skills_put","expected_ref":bot_ref,"expected_skills_ref":initial["skills_ref"],
        "source_id":"replace-motive","label":"替换动机","package_sha256":skill["package_sha256"],
        "files":skill["files"],"operation_key":"install-retained-method"
    });
    let installed = bot_call(install.clone());
    assert_eq!(bot_call(install), installed);
    let sources = read_skills();
    assert_eq!(sources["skills_ref"], installed["skills_ref"]);
    assert_eq!(sources["sources"][0]["package_sha256"], skill["package_sha256"]);
    let second_workspace = folder.path().join("second-work");
    let second_author = hetu_core::Kernel::open(json!({
        "mode":"author","workspace_path":second_workspace,
        "create":{"title":"线索复用","locale":"zh-CN","operation_key":"create"}
    })).unwrap();
    let from_second = |action, input| ok(process_call(
        &["--workspace", second_workspace.to_str().unwrap()], action, input, 0
    ));
    let second = from_second("hetu.works.list", json!({}));
    let second_work = &second["works"][0]["work_ref"];
    let second_doc = from_second("hetu.documents.create", json!({
        "kind":"novel_chapter","title":"新场景","source_format":"markdown","content":"🌿线索","operation_key":"chapter"
    }));
    let second_baseline = from_second("hetu.work_changes.baseline", json!({
        "work_ref":second_work,"selection":{"document_ids":[second_doc["revision"]["document_id"]]}
    }));
    let installed_files = bot_store.join("bots/skill-packages").join(bot_ref["bot_id"].as_str().unwrap());
    let installed_package = std::fs::read_dir(installed_files).unwrap().next().unwrap().unwrap().path();
    let method_markdown = std::fs::read_to_string(installed_package.join("skills/replace-motive/references/method.md")).unwrap();
    let method: Value = serde_json::from_str(method_markdown.split_once("```json\n").unwrap().1.split_once("\n```").unwrap().0).unwrap();
    assert_eq!(method, skill["method_file"]);
    let reused = from_second("hetu.work_changes.transform", json!({
        "work_ref":second_work,"baseline":second_baseline["baseline"],"method":method["method"],
        "expected_method_sha256":method["expected_method_sha256"],
        "parameters":{"quote":"线索","replacement":"伏笔"}
    }));
    assert_eq!(reused["execution"]["method_sha256"], skill["method_sha256"]);
    assert_eq!(reused["preview"]["documents"][0]["patches"][0]["replacement"], "伏笔");
    let connect = |kernel: &hetu_core::Kernel, reference: &Value| ok(kernel.request(json!({
        "action":"hetu.collaboration.authorize_workspace","contract_revision":"1",
        "input":{"work_ref":reference,"client_adapter":"codex","collaboration_path":collaboration,
            "operation_key":"connect-method-reuse"}
    })))["management_ref"].clone();
    let source_grant = connect(&author, work);
    let target_grant = connect(&second_author, second_work);
    let method_source = json!({"work_ref":work,"method_ref":retained["method_ref"]});
    let by_reference = ok(process_call(
        &["--client","codex","--collaboration-dir",collaboration.to_str().unwrap()],
        "hetu.work_changes.methods.preview",
        json!({"management_ref":target_grant,"method_management_ref":source_grant,
            "work_ref":second_work,"source":method_source,"baseline":second_baseline["baseline"],
            "parameters":{"quote":"线索","replacement":"伏笔"}}), 0,
    ));
    assert_eq!(by_reference["method_source"], method_source);
    for field in ["execution", "preview", "change_input"] {
        assert_eq!(by_reference[field], reused[field]);
    }
    assert!(from_second("hetu.work_changes.methods.list_uses", json!({
        "work_ref":second_work,"method_sha256":skill["method_sha256"]
    }))["uses"].as_array().unwrap().is_empty());
    let source_use = ok(run("hetu.work_changes.methods.record_use", json!({
        "work_ref":work,"outcome":"trial","goal":"调整叙事动机","transform":transform,
        "preview_sha256":converted["preview"]["preview_sha256"],"operation_key":"keep-source-trial"
    })));
    let second_use = from_second("hetu.work_changes.methods.record_use", json!({
        "work_ref":second_work,"outcome":"trial","goal":"调整跨章线索",
        "transform":{
            "work_ref":second_work,"baseline":second_baseline["baseline"],"method":method["method"],
            "expected_method_sha256":method["expected_method_sha256"],
            "parameters":{"quote":"线索","replacement":"伏笔"}
        },
        "preview_sha256":reused["preview"]["preview_sha256"],"operation_key":"keep-target-trial"
    }));
    let comparison = json!({
        "management_ref":source_grant,"related_management_refs":[target_grant],
        "work_ref":work,"comparison_work_refs":[second_work],"group_by_method":true,
        "method_sha256":skill["method_sha256"]
    });
    let compare = |input| ok(process_call(
        &["--client","codex","--collaboration-dir",collaboration.to_str().unwrap()],
        "hetu.work_changes.methods.list_uses", input, 0,
    ));
    let result = compare(comparison.clone());
    assert_eq!(result["work_refs"], json!([work,second_work]));
    assert_eq!(result["methods"], json!([{
        "method_sha256":skill["method_sha256"],"goal_count":2,"trial":2,"failed":0,
        "declined":0,"applied":0,"work_count":2,"applied_work_count":0
    }]));
    let mut detail = comparison;
    detail["group_by_method"] = json!(false);
    let detail = compare(detail);
    let trials = detail["uses"].as_array().unwrap();
    assert_eq!(trials.len(), 2);
    assert!(trials.iter().any(|row| row["work_ref"] == *work && row["use_ref"] == source_use["use_ref"]));
    assert!(trials.iter().any(|row| row["work_ref"] == *second_work && row["use_ref"] == second_use["use_ref"]));
    let mut input = converted["change_input"].clone();
    input["structure"] = json!({"expected":{"revision":order["revision"],"sha256":order["sha256"]},"order":chapter_ids});
    input["canon"] = json!({"expected":canon["binding"]["blueprint_ref"],"typed_changes":[
            {"type":"upsert_character","entity":{"character_id":"character_11111111-1111-4111-8111-111111111111",
                "name":"新人物","aliases":[],"description":"守站人","traits":[],"facts":[],"archived":false}}
        ]});
    let preview = ok(run("hetu.work_changes.preview", input.clone()));
    assert_eq!(preview["preview"]["canon"]["entities"][0]["after"]["name"],"新人物");
    input["preview_sha256"] = preview["preview"]["preview_sha256"].clone();
    input["operation_key"] = json!("apply");
    let written = run("hetu.work_changes.apply", input.clone());
    assert_eq!(run("hetu.work_changes.apply", input), written);
    let changed = ok(written);
    let replayed = ok(run("hetu.work_changes.methods.replay", json!({
        "work_ref":work,"method_ref":retained["method_ref"]
    })));
    assert_eq!(replayed["execution"], converted["execution"]);
    let reference = &changed["change_ref"];
    assert_eq!(ok(run("hetu.work_changes.get", json!({"work_ref":work,"change_ref":reference}))), changed);
    let applied = ok(run("hetu.novels.get", json!({})));
    assert_eq!(&applied["novel"]["chapters"][0]["chapter_id"], chapter_ids[0]);
    let updated_canon = ok(run("hetu.blueprints.get", json!({"work_ref":work})));
    assert_eq!(updated_canon["binding"]["blueprint_ref"], changed["change"]["canon"]["after"]);
    ok(run("hetu.work_changes.restore", json!({"work_ref":work,"change_ref":reference,"operation_key":"restore"})));
    assert_eq!(ok(run("hetu.novels.get", json!({})))["novel"]["chapters"], order["novel"]["chapters"]);
    assert_eq!(ok(run("hetu.blueprints.get", json!({"work_ref":work})))["blueprint"]["characters"], canon["blueprint"]["characters"]);
    for document in &documents {
        let read = ok(run("hetu.documents.get", json!({"document_id":document["document_ref"]["document_id"]})));
        assert_eq!(read["content"], "旧🌿");
    }
    let trusted = |action, input| ok(author.request(json!({
        "action":action,"contract_revision":"1","input":input
    })));
    let novel = trusted("hetu.works.get", json!({"work_ref":work}))["summary"]["fixed_ref"].clone();
    let drama = trusted("hetu.drama.projects.create", json!({
        "title":"原著改编","mode":"original","operation_key":"adaptation-drama"
    }));
    let drama_ref = json!({"kind":"drama","workspace_id":work["workspace_id"],
        "object_id":drama["project"]["project_id"]});
    let drama = trusted("hetu.works.get", json!({"work_ref":drama_ref}))["summary"]["fixed_ref"].clone();
    let link = trusted("hetu.work_links.create", json!({
        "source_ref":novel,"target_ref":drama,"relation":"adaptation","operation_key":"adaptation-link"
    }));
    let grant = |work: &Value, key| trusted("hetu.collaboration.authorize_workspace", json!({
        "work_ref":work,"client_adapter":"codex","collaboration_path":collaboration,"operation_key":key
    }))["management_ref"].clone();
    let primary = grant(work, "grant-novel");
    let related = grant(&drama_ref, "grant-drama");
    let stable = |action, mut input: Value, status| {
        input["management_ref"] = primary.clone();
        input["related_management_refs"] = json!([related]);
        process_call(&["--client","codex","--collaboration-dir",collaboration.to_str().unwrap()],
                     action, input, status)
    };
    let saved = ok(run("hetu.documents.get", json!({"document_id":ids[0]})));
    let doc = json!({"document_id":ids[0],"revision_id":saved["revision"]["revision_id"],"sha256":saved["revision"]["sha256"]});
    let impact = ok(stable("hetu.work_changes.baseline", json!({"work_ref":work,"selection":{
        "document_ids":[ids[0]],"impact":[{"document_ref":doc,"byte_start":0,"byte_end":"旧".len(),
            "adaptation_link_id":link["link"]["link_id"]}]
    }}), 0));
    let trial = ok(stable("hetu.work_changes.transform", json!({
        "work_ref":work,"baseline":impact["baseline"],"method":{"runtime":"rhai-1.27.0/1","source":source},
        "parameters":{"quote":"旧","replacement":"复核"}
    }), 0));
    let mut change = trial["change_input"].clone();
    change["preview_sha256"] = trial["preview"]["preview_sha256"].clone();
    change["operation_key"] = json!("apply-with-impact");
    let prepared = ok(stable("hetu.agent_operations.prepare", json!({
        "action":"hetu.work_changes.apply","input":change,"summary":"复核原著改动及下游影响","operation_key":"prepare-impact"
    }), 0));
    let other_work_call = |action, input, status| process_call(
        &["--client","codex","--collaboration-dir",collaboration.to_str().unwrap()], action, input, status
    );
    let mut second_change = reused["change_input"].clone();
    second_change["preview_sha256"] = reused["preview"]["preview_sha256"].clone();
    second_change["operation_key"] = json!("apply-second");
    let second_plan = ok(other_work_call("hetu.agent_operations.prepare", json!({
        "management_ref":target_grant,"action":"hetu.work_changes.apply","input":second_change,
        "summary":"复核第二部小说的线索","operation_key":"prepare-second"
    }), 0));
    let group = json!({"items":[{
        "work_ref":work,"proposal_id":prepared["proposal_id"],"proposal_sha256":prepared["proposal_sha256"],
        "related_work_refs":[drama_ref]
    },{
        "work_ref":second_work,"proposal_id":second_plan["proposal_id"],"proposal_sha256":second_plan["proposal_sha256"]
    }]});
    let review_action = "hetu.work_changes.review_group";
    let initial_group = ok(other_work_call(review_action, group.clone(), 0));
    assert_eq!(initial_group["completed_count"], 0);
    let mut missing_evidence = group.clone();
    missing_evidence["items"][0].as_object_mut().unwrap().remove("related_work_refs");
    assert_eq!(other_work_call(review_action, missing_evidence, 3)["error"]["code"], "forbidden");
    let execute = json!({"proposal_id":prepared["proposal_id"],"proposal_sha256":prepared["proposal_sha256"],
        "operation_key":"execute-impact"});
    let mut decision = execute.clone();
    decision["decision"] = json!("approve");
    decision["expected_state_revision"] = prepared["state_revision"].clone();
    decision["authorization_note"] = json!("隔离验收批准确切变更");
    decision["operation_key"] = json!("approve-impact");
    assert_eq!(ok(stable("hetu.agent_operations.record_decision", decision, 0))["state"], "approved");
    let committed = stable("hetu.agent_operations.execute", execute, 0);
    assert_eq!(ok(committed.clone())["state"], "executed");
    let current_group = ok(other_work_call(review_action, group, 0));
    assert_eq!(current_group["completed_count"], 1);
    assert_eq!(current_group["group_sha256"], initial_group["group_sha256"]);
    assert_eq!(current_group["items"][0]["change_ref"], committed["data"]["result"]["change_ref"]);
    assert_eq!(current_group["items"][1]["state"], "pending");
    let recovered = ok(stable("hetu.operations.get", json!({"operation_id":committed["operation"]["id"]}), 0));
    assert_eq!(recovered["original_result"]["data"]["result"], committed["data"]["result"]);
    assert!(!recovered.to_string().contains(related["grant_id"].as_str().unwrap()));
    assert_eq!(ok(run("hetu.documents.get", json!({"document_id":ids[0]})))["content"], "复核🌿");
}
