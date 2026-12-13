use hetu_core::local_settings::LocalSettings;
use serde_json::{Value, json};

fn call(service: &LocalSettings, client: &str, action: &str, input: Value) -> Value {
    let result = service.request(client,json!({"action":format!("hetu.local_settings.{action}"),"contract_revision":"1","input":input}));
    let schema: Value =
        serde_json::from_str(include_str!("../../contracts/schemas/result.schema.json")).unwrap();
    jsonschema::validator_for(&schema)
        .unwrap()
        .validate(&result)
        .unwrap();
    result
}
fn data(result: Value) -> Value {
    assert_eq!(result["status"], "succeeded", "{result}");
    result["data"].clone()
}

#[test]
fn newer_settings_version_requires_a_new_runtime_and_preserves_the_file() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let file = folder.path().join("settings.json");
    let mut newer: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    newer["schema_version"] = json!(newer["schema_version"].as_u64().unwrap() + 1);
    let bytes = serde_json::to_vec(&newer).unwrap();
    std::fs::write(&file, &bytes).unwrap();

    let result = call(&service, "codex", "get", json!({}));
    assert_eq!(result["error"]["code"], "unsupported_version");
    assert!(result["error"]["message"].as_str().unwrap().contains("重新连接"));
    assert_eq!(LocalSettings::open(folder.path()).err().unwrap().code, "unsupported_version");
    assert_eq!(std::fs::read(&file).unwrap(), bytes);
}

#[test]
fn crew_approval_policy_is_owned_by_author_settings() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let preferences = || service.host(json!({"method":"preferences","input":{}})).unwrap();
    let initial = preferences();
    assert_eq!(initial["preferences"]["crew_coordinator_approvals"], false);
    let attempted = call(&service, "codex", "prepare", json!({
        "kind":"preferences","summary":"Crew 审批","operation_key":"machine-crew-settings",
        "patch":{"crew_coordinator_approvals":true}
    }));
    assert_ne!(attempted["status"], "succeeded");
    let update = json!({"method":"update","input":{
        "expected_revision":initial["revision"],"operation_key":"author-crew-settings",
        "patch":{"crew_coordinator_approvals":true}
    }});
    let committed = service.host(update.clone()).unwrap();
    assert_eq!(committed["preferences"]["crew_coordinator_approvals"], true);
    assert_eq!(service.host(update).unwrap(), committed);
    assert_eq!(preferences()["preferences"]["crew_coordinator_approvals"], true);
}

#[test]
fn crew_auto_close_defaults_on_and_author_can_turn_it_off() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let preferences = || service.host(json!({"method":"preferences","input":{}})).unwrap();
    let initial = preferences();
    assert_eq!(initial["preferences"]["crew_auto_close"], true);
    let attempted = call(&service, "codex", "prepare", json!({
        "kind":"preferences","summary":"Crew 自动关闭","operation_key":"machine-auto-close",
        "patch":{"crew_auto_close":false}
    }));
    assert_ne!(attempted["status"], "succeeded");
    let input = json!({"method":"update","input":{
        "expected_revision":initial["revision"],"operation_key":"author-auto-close",
        "patch":{"crew_auto_close":false}
    }});
    let committed = service.host(input.clone()).unwrap();
    assert_eq!(committed["preferences"]["crew_auto_close"], false);
    assert_eq!(service.host(input).unwrap(), committed);
    let reopened = LocalSettings::open(folder.path()).unwrap();
    let saved = reopened.host(json!({"method":"get","input":{}})).unwrap();
    assert_eq!(saved["preferences"]["crew_auto_close"], false);
}

#[test]
fn notification_preferences_project_legacy_defaults_and_replay_the_author_update() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let read = || service.host(json!({"method":"get","input":{}})).unwrap();
    let initial = read();
    let keys = [
        "notifications_enabled", "notify_agent_complete",
        "notify_agent_input", "notifications_suppress_focused",
    ];
    let public = data(call(&service, "codex", "get", json!({})));
    for key in keys {
        assert_eq!(initial["preferences"][key], true);
        assert!(public["preferences"].get(key).is_none());
    }
    assert_eq!(initial["preferences"]["notify_terminal_bell"], false);
    assert!(public["preferences"].get("notify_terminal_bell").is_none());
    assert_eq!(initial["preferences"]["notification_sound"], json!({"id":"system","volume":100,"custom":null}));
    assert!(public["preferences"].get("notification_sound").is_none());
    let sound = json!({"id":"custom","volume":35,"custom":{
        "file":format!("{}.mp3","a".repeat(64)),"name":"提示.mp3"
    }});
    let patch = json!({"notifications_enabled":false,"notify_agent_complete":false,
        "notify_agent_input":false,"notifications_suppress_focused":false,"notify_terminal_bell":true,
        "notification_sound":sound});
    let attempted = call(&service, "codex", "prepare", json!({
        "kind":"preferences","summary":"桌面通知","operation_key":"machine-notifications","patch":patch
    }));
    assert_ne!(attempted["status"], "succeeded");
    let request = json!({"method":"update","input":{
        "expected_revision":initial["revision"],"operation_key":"author-notifications","patch":patch
    }});
    let result = service.host(request.clone()).unwrap();
    assert_eq!(service.host(request).unwrap(), result);
    assert_eq!(result["revision"].as_u64(), initial["revision"].as_u64().map(|v| v + 1));
    assert_eq!(result["execution_policy_revision"], initial["execution_policy_revision"]);
    let reopened = LocalSettings::open(folder.path()).unwrap();
    let saved = reopened.host(json!({"method":"preferences","input":{}})).unwrap();
    for key in keys {
        assert_eq!(saved["preferences"][key], false);
    }
    assert_eq!(saved["preferences"]["notify_terminal_bell"], true);
    assert_eq!(saved["preferences"]["notification_sound"], sound);
    for invalid in [
        json!({"id":"system","volume":101,"custom":null}),
        json!({"id":"custom","volume":35,"custom":{"file":"../elsewhere.mp3","name":"提示.mp3"}}),
        json!({"id":"custom","volume":35,"custom":null}),
    ] {
        assert_eq!(reopened.host(json!({"method":"update","input":{
            "expected_revision":saved["revision"],"operation_key":"invalid-notification-sound",
            "patch":{"notification_sound":invalid}
        }})).unwrap_err().code, "invalid_input");
    }
}

#[cfg(unix)]
#[test]
fn codex_discovery_skips_broken_interpreters_but_respects_explicit_selection() {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    let mode = std::env::var("HETU_TEST_CODEX_DISCOVERY");
    if mode.is_err() {
        let folder = tempfile::tempdir().unwrap();
        let broken = folder.path().join("broken");
        let valid = folder.path().join("valid");
        std::fs::create_dir_all(&broken).unwrap();
        std::fs::create_dir_all(&valid).unwrap();
        std::fs::write(broken.join("codex"), "#!/removed/node\n").unwrap();
        std::fs::write(valid.join("codex"), "#!/bin/sh\nexit 0\n").unwrap();
        for path in [broken.join("codex"), valid.join("codex")] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        for mode in ["path", "explicit"] {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "codex_discovery_skips_broken_interpreters_but_respects_explicit_selection",
                    "--nocapture",
                ])
                .env("HETU_TEST_CODEX_DISCOVERY", mode)
                .env("HETU_TEST_CODEX_VALID", valid.join("codex"))
                .env(
                    "HETU_INTEGRATIONS_DIR",
                    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../integrations"),
                )
                .env("HETU_LOCAL_SETTINGS_DIR", folder.path().join(mode))
                .env("CODEX_HOME", folder.path().join("codex-home"))
                .env("PATH", std::env::join_paths([&broken, &valid]).unwrap())
                .env_remove("HETU_CODEX_BINARY");
            if mode == "explicit" {
                command.env("HETU_CODEX_BINARY", broken.join("codex"));
            }
            let output = command.output().unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        return;
    }
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let state = data(call(&service, "codex", "get", json!({})));
    let plan = call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","suite_id":"general","agent_client":"codex","install":true,"summary":"核对可启动的Codex入口","operation_key":"codex-path"}),
    );
    if mode.unwrap() == "explicit" {
        assert!(
            !state["installable_clients"]
                .as_array()
                .unwrap()
                .contains(&json!("codex"))
        );
        assert_eq!(
            plan["error"]["code"], "hetu.capability_unavailable",
            "{plan}"
        );
    } else {
        assert!(
            state["installable_clients"]
                .as_array()
                .unwrap()
                .contains(&json!("codex"))
        );
        assert_eq!(
            data(plan)["fixed"]["install_target"]["executable"],
            std::env::var("HETU_TEST_CODEX_VALID").unwrap()
        );
    }
}

fn prepare(service: &LocalSettings, key: &str, patch: Value) -> Value {
    data(call(
        service,
        "codex",
        "prepare",
        json!({"kind":"preferences","patch":patch,"summary":"阅读偏好","operation_key":key}),
    ))
}
fn decide(_service: &LocalSettings, plan: &Value, key: &str) -> Value {
    json!({"method":"decide","input":{"operation_id":plan["operation_id"],"sha256":plan["sha256"],"revision":plan["revision"],"approve":true,"operation_key":key}})
}
fn execute(service: &LocalSettings, plan: &Value, key: &str) -> Value {
    call(
        service,
        "codex",
        "execute",
        json!({"operation_id":plan["operation_id"],"sha256":plan["sha256"],"operation_key":key}),
    )
}

#[test]
fn discovered_prepare_schema_matches_each_kind_and_rejects_mixed_plans_without_writes() {
    let catalog = hetu_core::Kernel::collaboration_action_catalog();
    let schema = &catalog.as_array().unwrap().iter()
        .find(|action| action["name"] == "hetu.local_settings.prepare").unwrap()["input_schema"];
    let validator = jsonschema::validator_for(schema).unwrap();
    let base = json!({"summary":"本机方案合同验收","operation_key":"schema-rejected"});
    let request = |fields: Value| {
        let mut input = base.clone();
        input.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        input
    };
    let work = json!({"workspace_id":"workspace_00000000-0000-4000-8000-000000000001","kind":"novel","object_id":"novel-qa"});
    for fields in [
        json!({"kind":"preferences","patch":{"appearance":"dark"}}),
        json!({"kind":"agent_connection","agent_client":"codex"}),
        json!({"kind":"agent_suite","suite_id":"general","agent_client":"codex"}),
        json!({"kind":"agent_suite","suite_id":"general","agent_client":"claudeCode","install":false,"work_ref":work}),
        json!({"kind":"agent_suite","suite_id":"general","agent_client":"workbuddy","install":true,"workspace_id":work["workspace_id"]}),
        json!({"kind":"storage_cleanup","selected_ids":["a".repeat(64)],"storage_snapshot":"b".repeat(64)}),
    ] {
        let input = request(fields);
        assert!(validator.is_valid(&input), "合法方案未通过发现合同：{input}");
    }
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let settings = std::fs::read(folder.path().join("settings.json")).unwrap();
    for fields in [
        json!({"kind":"agent_connection","agent_client":"codex","install":true}),
        json!({"kind":"agent_connection","agent_client":"codex","suite_id":"general"}),
        json!({"kind":"agent_connection"}),
        json!({"kind":"preferences"}),
        json!({"kind":"preferences","patch":{"appearance":"dark"},"work_ref":work}),
        json!({"kind":"agent_suite","agent_client":"codex"}),
        json!({"kind":"agent_suite","suite_id":"general"}),
        json!({"kind":"agent_suite","suite_id":"general","agent_client":"codex","selected_ids":["a".repeat(64)]}),
        json!({"kind":"agent_suite","suite_id":"general","agent_client":"codex","work_ref":work,"workspace_id":work["workspace_id"]}),
        json!({"kind":"storage_cleanup","selected_ids":["a".repeat(64)]}),
        json!({"kind":"storage_cleanup","storage_snapshot":"b".repeat(64)}),
        json!({"kind":"storage_cleanup","selected_ids":["a".repeat(64)],"storage_snapshot":"b".repeat(64),"patch":{"appearance":"dark"}}),
    ] {
        let input = request(fields);
        assert!(!validator.is_valid(&input), "发现合同接受了无效组合：{input}");
        let result = call(&service, "codex", "prepare", input);
        assert_eq!(result["status"], "blocked", "{result}");
        assert_eq!(result["error"]["code"], "invalid_input", "{result}");
    }
    assert_eq!(std::fs::read(folder.path().join("settings.json")).unwrap(), settings);
    assert_eq!(std::fs::read_dir(folder.path().join("plans")).unwrap().count(), 0);
    // 被参数校验拒绝的请求不占用准备键，修正后可按原键准备并回读。
    let input = request(json!({"kind":"preferences","patch":{"appearance":"dark"}}));
    let prepared = data(call(&service, "codex", "prepare", input.clone()));
    let replayed = data(call(&service, "codex", "prepare", input));
    assert_eq!(prepared["operation_id"], replayed["operation_id"]);
    assert_eq!(std::fs::read_dir(folder.path().join("plans")).unwrap().count(), 1);
    assert_eq!(std::fs::read(folder.path().join("settings.json")).unwrap(), settings);
}

#[test]
fn fixed_settings_require_author_decision_and_replay_the_original_transaction() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    service.host(json!({"method":"update","input":{"expected_revision":1,"patch":{"execution_mode":"confirm"},"operation_key":"confirm-mode"}})).unwrap();
    assert_eq!(
        data(call(&service, "codex", "get", json!({})))["preferences"]["font_size"],
        16
    );
    let plan = prepare(
        &service,
        "first",
        json!({"font_size":22,"appearance":"dark"}),
    );
    assert_eq!(
        prepare(
            &service,
            "first",
            json!({"appearance":"dark","font_size":22})
        )["operation_id"],
        plan["operation_id"]
    );
    assert_eq!(
        call(
            &service,
            "codex",
            "prepare",
            json!({"kind":"preferences","patch":{"font_size":23},"summary":"阅读偏好","operation_key":"first"})
        )["error"]["code"],
        "idempotency_conflict"
    );
    assert_eq!(
        execute(&service, &plan, "apply")["error"]["code"],
        "hetu.author_confirmation_required"
    );
    assert_eq!(
        call(&service, "codex", "decide", json!({}))["error"]["code"],
        "hetu.capability_unavailable"
    );
    assert_eq!(
        call(
            &service,
            "claude-code",
            "get_operation",
            json!({"operation_id":plan["operation_id"]})
        )["error"]["code"],
        "forbidden"
    );
    let decision = decide(&service, &plan, "author-decision");
    let approved = service.host(decision.clone()).unwrap();
    assert_eq!(approved["state"], "approved");
    assert_eq!(
        data(call(&service, "codex", "get", json!({})))["preferences"]["font_size"],
        16
    );
    let applied = data(execute(&service, &plan, "apply"));
    assert_eq!(applied["state"], "executed");
    assert_eq!(applied["result"]["font_size"], 22);
    drop(service);
    let service = LocalSettings::open(folder.path()).unwrap();
    assert_eq!(data(execute(&service, &plan, "apply")), applied);
    assert_eq!(
        execute(&service, &plan, "different-key")["error"]["code"],
        "idempotency_conflict"
    );
    assert_eq!(service.host(decision).unwrap(), approved);
    assert_eq!(
        service.host(json!({"method":"get","input":{}})).unwrap()["revision"],
        3
    );
    assert!(service.host(json!({"method":"decide","input":{"operation_id":plan["operation_id"],"sha256":plan["sha256"],"revision":2,"approve":false,"operation_key":"author-decision"}})).is_err());
    for patch in [
        json!({"api_key":"secret"}),
        json!({"font_size":100}),
        json!({"appearance":"blue"}),
        json!({"git_author_name":"x\ny"}),
    ] {
        assert_eq!(
            call(
                &service,
                "codex",
                "prepare",
                json!({"kind":"preferences","patch":patch,"summary":"不得写入","operation_key":"invalid"})
            )["status"],
            "blocked"
        );
    }
    let mut forged = json!({"kind":"preferences","patch":{"font_size":19},"summary":"伪造","operation_key":"forged","approved":true});
    assert_eq!(
        call(&service, "codex", "prepare", forged.clone())["status"],
        "blocked"
    );
    forged.as_object_mut().unwrap().remove("approved");
    forged["workspace_id"] = json!("workspace_00000000-0000-4000-8000-000000000000");
    assert_eq!(
        call(&service, "codex", "prepare", forged)["status"],
        "blocked"
    );
}

#[test]
fn concurrent_manual_changes_invalidate_old_plans_without_overwriting_preferences() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let stale = prepare(&service, "stale", json!({"font_size":20}));
    service
        .host(decide(&service, &stale, "approve-stale"))
        .unwrap();
    let manual = json!({"method":"update","input":{"expected_revision":1,"patch":{"font_size":24},"operation_key":"manual"}});
    let changed = service.host(manual.clone()).unwrap();
    assert_eq!(service.host(manual).unwrap(), changed);
    assert_eq!(
        execute(&service, &stale, "stale-execute")["error"]["code"],
        "revision_conflict"
    );
    assert!(
        service
            .host(decide(&service, &stale, "another-approval"))
            .is_err()
    );
    assert_eq!(
        data(call(
            &service,
            "codex",
            "get_operation",
            json!({"operation_id":stale["operation_id"]})
        ))["is_current"],
        false
    );
    let second = prepare(&service, "second", json!({"line_spacing":8}));
    service
        .host(decide(&service, &second, "second-approval"))
        .unwrap();
    data(execute(&service, &second, "second-execute"));
    let state = service.host(json!({"method":"get","input":{}})).unwrap();
    assert_eq!(state["preferences"]["font_size"], 24);
    assert_eq!(state["preferences"]["line_spacing"], 8);
    let first = service
        .host(json!({"method":"list","input":{"limit":1}}))
        .unwrap();
    let next = service
        .host(json!({"method":"list","input":{"limit":1,"cursor":first["next_cursor"]}}))
        .unwrap();
    assert_ne!(
        first["operations"][0]["operation_id"],
        next["operations"][0]["operation_id"]
    );
    assert!(next["next_cursor"].is_null());
}

#[test]
fn work_associations_are_exact_replayable_and_do_not_change_defaults_or_siblings() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let work = json!({"workspace_id":"workspace_11111111-1111-4111-8111-111111111111","kind":"novel","object_id":"novel_first"});
    let sibling =
        json!({"workspace_id":work["workspace_id"],"kind":"novel","object_id":"novel_second"});
    let original = data(call(&service, "codex", "get", json!({})));
    let selection = json!({"method":"associate","input":{"expected_revision":1,"work_ref":work,"agent_client":"codex","suite_id":"historical-brainstorm","operation_key":"choose-work"}});
    let changed = service.host(selection.clone()).unwrap();
    assert_eq!(changed["revision"], 2);
    assert_eq!(service.host(selection).unwrap(), changed);
    assert_eq!(
        data(call(&service, "codex", "get", json!({"work_ref":work})))["association"]["suite"],
        "historical-brainstorm"
    );
    assert!(
        data(call(&service, "codex", "get", json!({"work_ref":sibling})))["association"]["suite"]
            .is_null()
    );
    assert!(
        data(call(
            &service,
            "codex",
            "get",
            json!({"workspace_id":work["workspace_id"]})
        ))["association"]["suite"]
            .is_null()
    );
    assert_eq!(
        data(call(&service, "codex", "get", json!({})))["preferences"],
        original["preferences"]
    );
    assert!(service.host(json!({"method":"associate","input":{"expected_revision":1,"work_ref":sibling,"agent_client":"workbuddy","suite_id":"general","operation_key":"stale"}})).is_err());
    assert_eq!(
        call(
            &service,
            "codex",
            "get",
            json!({"work_ref":work,"workspace_id":work["workspace_id"]})
        )["status"],
        "blocked"
    );
    assert_eq!(
        call(
            &service,
            "codex",
            "inspect_suite",
            json!({"agent_client":"none","suite_id":"general","directory":"/arbitrary"})
        )["status"],
        "blocked"
    );
    let inspection = data(call(
        &service,
        "codex",
        "inspect_suite",
        json!({"agent_client":"none","suite_id":"general"}),
    ));
    assert_eq!(inspection["session"], "unverified");
    assert_eq!(inspection["state"], "manual");
    assert_eq!(
        data(call(&service, "codex", "get", json!({})))["skills"]
            .as_array()
            .unwrap()
            .len(),
        13
    );
    let plan = data(call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","work_ref":sibling,"agent_client":"workbuddy","suite_id":"general","install":false,"summary":"为同根另一作品选择套件","operation_key":"sibling-plan"}),
    ));
    service
        .host(decide(&service, &plan, "sibling-approve"))
        .unwrap();
    data(execute(&service, &plan, "sibling-execute"));
    assert_eq!(
        data(call(&service, "codex", "get", json!({"work_ref":sibling})))["association"]["client"],
        "workbuddy"
    );
    assert_eq!(
        data(call(&service, "codex", "get", json!({"work_ref":work})))["association"]["client"],
        "codex"
    );
    assert_eq!(
        data(call(&service, "codex", "get", json!({})))["preferences"],
        original["preferences"]
    );
}

#[test]
fn default_association_replays_without_overwriting_exact_work_choices() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let work = json!({"workspace_id":"workspace_11111111-1111-4111-8111-111111111111","kind":"novel","object_id":"novel_first"});
    service.host(json!({"method":"associate","input":{"expected_revision":1,"work_ref":work,"agent_client":"codex","suite_id":"historical-brainstorm","operation_key":"work-choice"}})).unwrap();
    let selection = json!({"method":"associate","input":{"expected_revision":2,"agent_client":"workbuddy","suite_id":"military","operation_key":"default-choice"}});
    let result = service.host(selection.clone()).unwrap();
    assert_eq!(result["revision"], 3);
    assert_eq!(result["preferences"]["agent_client"], "workbuddy");
    let reopened = LocalSettings::open(folder.path()).unwrap();
    assert_eq!(reopened.host(selection.clone()).unwrap(), result);
    assert_eq!(
        data(call(&reopened, "codex", "get", json!({})))["association"]["suite"],
        "military"
    );
    assert_eq!(
        data(call(&reopened, "codex", "get", json!({"work_ref":work})))["association"]["suite"],
        "historical-brainstorm"
    );
    let mut changed = selection.clone();
    changed["input"]["suite_id"] = json!("general");
    assert!(reopened.host(changed).is_err());
    let mut stale = selection;
    stale["input"]["operation_key"] = json!("stale-default");
    assert!(reopened.host(stale).is_err());
    assert_eq!(
        call(&reopened, "codex", "associate", json!({}))["error"]["code"],
        "hetu.capability_unavailable"
    );
    let directory = json!({"method":"package_directory","input":{"expected_revision":3,"agent_client":"workbuddy","suite_id":"military","directory":null,"operation_key":"default-auto-detect"}});
    let selected = reopened.host(directory.clone()).unwrap();
    assert_eq!(selected["revision"], 4);
    assert_eq!(reopened.host(directory).unwrap(), selected);
}

#[cfg(unix)]
fn suite_child(test: &str) -> bool {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    if std::env::var_os("HETU_SETTINGS_SUITE_CHILD").is_none() {
        let folder = tempfile::tempdir().unwrap();
        fn copy_directory(from: &std::path::Path, to: &std::path::Path) {
            std::fs::create_dir_all(to).unwrap();
            for entry in std::fs::read_dir(from).unwrap() {
                let entry = entry.unwrap();
                let target = to.join(entry.file_name());
                if entry.file_type().unwrap().is_dir() {
                    copy_directory(&entry.path(), &target);
                } else {
                    std::fs::copy(entry.path(), target).unwrap();
                }
            }
        }
        let integrations = folder.path().join("integrations");
        for name in ["hetu", "hetu-military"] {
            copy_directory(
                &std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../integrations/codex")
                    .join(name),
                &integrations.join("codex").join(name),
            );
        }
        let executable = folder.path().join("codex-test");
        std::fs::write(&executable, include_str!("fixtures/codex-settings.py")).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture"])
            .env("HETU_SETTINGS_SUITE_CHILD", "1")
            .env("HETU_INTEGRATIONS_DIR", &integrations)
            .env("HETU_LOCAL_SETTINGS_DIR", folder.path().join("settings"))
            .env("HETU_CODEX_BINARY", executable)
            .env("CODEX_HOME", folder.path().join("codex"))
            .env("WORKBUDDY_CONFIG_DIR", folder.path().join("workbuddy"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return false;
    }
    true
}

#[cfg(unix)]
fn suite_fixture() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var_os("CODEX_HOME").unwrap())
}

#[cfg(unix)]
fn suite_version(version: &str) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    let source = std::path::PathBuf::from(std::env::var_os("HETU_INTEGRATIONS_DIR").unwrap())
        .join("codex/hetu");
    let manifest_path = source.join("references/method-manifest.json");
    let mut methods: Value =
        serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
    for name in ["plugin.json", ".codex-plugin/plugin.json"] {
        let path = source.join(name);
        let mut manifest: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        manifest["version"] = json!(version);
        let bytes = serde_json::to_vec(&manifest).unwrap();
        methods["files"][name] = json!(format!("{:x}", Sha256::digest(&bytes)));
        std::fs::write(path, bytes).unwrap();
    }
    methods["version"] = json!(version);
    std::fs::write(manifest_path, serde_json::to_vec(&methods).unwrap()).unwrap();
    source
}

#[cfg(unix)]
#[test]
fn suite_empty_market_conflict_is_not_replayed() {
    if !suite_child("suite_empty_market_conflict_is_not_replayed") {
        return;
    }
    let service = LocalSettings::open_default().unwrap();
    let plan = data(call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","agent_client":"codex","suite_id":"general","install":true,"summary":"核对同名市场冲突","operation_key":"market-conflict"}),
    ));
    service
        .host(decide(&service, &plan, "approve-market-conflict"))
        .unwrap();
    let root = suite_fixture();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("market-add-conflict"), b"").unwrap();
    assert_eq!(
        execute(&service, &plan, "market-execute")["status"],
        "unknown"
    );
    std::fs::remove_file(root.join("market-add-conflict")).unwrap();
    // 空目录不证明官方add未发生；即使故障消失也不得重发。
    assert_eq!(
        execute(&service, &plan, "market-execute")["status"],
        "unknown"
    );
    let log = std::fs::read_to_string(root.join("calls.log")).unwrap();
    assert_eq!(
        log.lines()
            .filter(|l| l.starts_with("plugin marketplace add "))
            .count(),
        1
    );
    assert_eq!(
        log.lines().filter(|l| l.starts_with("plugin add ")).count(),
        0
    );
}

#[cfg(unix)]
#[test]
fn suite_upgrade_checks_sources_and_caches_before_mutation() {
    if !suite_child("suite_upgrade_checks_sources_and_caches_before_mutation") {
        return;
    }
    let service = LocalSettings::open_default().unwrap();
    let prepare_suite = |key: &str| {
        data(call(
            &service,
            "codex",
            "prepare",
            json!({"kind":"agent_suite","agent_client":"codex","suite_id":"general","install":true,"summary":"所选套件升级","operation_key":key}),
        ))
    };
    let first = prepare_suite("first");
    service
        .host(decide(&service, &first, "approve-first"))
        .unwrap();
    let installed = data(execute(&service, &first, "first-execute"));
    let cache = std::path::PathBuf::from(installed["installation"]["directory"].as_str().unwrap());
    let old_manifest = std::fs::read(cache.join("plugin.json")).unwrap();
    let source = suite_version("9.9.1");
    let upgrade = prepare_suite("upgrade");
    assert_ne!(
        upgrade["fixed"]["suite"]["package_sha256"],
        first["fixed"]["suite"]["package_sha256"]
    );
    assert_eq!(
        call(
            &service,
            "codex",
            "prepare",
            json!({"kind":"agent_suite","agent_client":"codex","suite_id":"military","install":true,"summary":"所选套件升级","operation_key":"upgrade"})
        )["error"]["code"],
        "idempotency_conflict"
    );
    service
        .host(decide(&service, &upgrade, "approve-upgrade"))
        .unwrap();
    let root = suite_fixture();
    for fault in ["foreign-source", "duplicate-record"] {
        std::fs::write(root.join(fault), b"").unwrap();
        assert_eq!(
            execute(&service, &upgrade, "upgrade-execute")["error"]["code"],
            "revision_conflict"
        );
        assert_eq!(
            data(call(
                &service,
                "codex",
                "get_operation",
                json!({"operation_id":upgrade["operation_id"]})
            ))["state"],
            "approved"
        );
        std::fs::remove_file(root.join(fault)).unwrap();
    }
    std::fs::write(cache.join("plugin.json"), b"author modified cache").unwrap();
    assert_eq!(
        execute(&service, &upgrade, "upgrade-execute")["error"]["code"],
        "revision_conflict"
    );
    assert_eq!(
        std::fs::read(cache.join("plugin.json")).unwrap(),
        b"author modified cache"
    );
    std::fs::write(cache.join("plugin.json"), &old_manifest).unwrap();
    let target = cache.parent().unwrap().join("9.9.1");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("plugin.json"), b"different target").unwrap();
    assert_eq!(
        execute(&service, &upgrade, "upgrade-execute")["error"]["code"],
        "revision_conflict"
    );
    std::fs::remove_file(target.join("plugin.json")).unwrap();
    std::fs::remove_dir(&target).unwrap();
    std::os::unix::fs::symlink(root.join("missing-target"), &target).unwrap();
    assert_eq!(
        execute(&service, &upgrade, "upgrade-execute")["error"]["code"],
        "hetu.unsafe_path"
    );
    assert!(
        std::fs::symlink_metadata(&target)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    std::fs::remove_file(&target).unwrap();
    let upgraded = data(execute(&service, &upgrade, "upgrade-execute"));
    assert_eq!(upgraded["installation"]["version"], "9.9.1");
    assert_eq!(upgraded["installation"]["session_loaded"], false);
    assert_eq!(
        std::fs::read(cache.join("plugin.json")).unwrap(),
        old_manifest
    );
    let changed = prepare_suite("changed-bundle");
    service
        .host(decide(&service, &changed, "approve-changed"))
        .unwrap();
    std::fs::write(
        source.join("skills/hetu-manage/SKILL.md"),
        b"changed after review",
    )
    .unwrap();
    assert_eq!(
        execute(&service, &changed, "changed-execute")["error"]["code"],
        "hetu.integrity_failure"
    );
    let log = std::fs::read_to_string(root.join("calls.log")).unwrap();
    assert_eq!(
        log.lines().filter(|l| l.starts_with("plugin add ")).count(),
        2
    );
    assert!(!log.contains("plugin marketplace list"));
}

#[cfg(unix)]
#[test]
fn suite_installation_recovers_registered_bytes_without_repeating_external_install() {
    if !suite_child(
        "suite_installation_recovers_registered_bytes_without_repeating_external_install",
    ) {
        return;
    }
    let service = LocalSettings::open_default().unwrap();
    let catalog = data(call(&service, "codex", "get", json!({})));
    assert!(catalog["suites"].as_array().unwrap().len() > 1);
    let plan = data(call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","agent_client":"codex","suite_id":"general","install":true,"summary":"安装单套件","operation_key":"suite"}),
    ));
    service
        .host(decide(&service, &plan, "suite-approval"))
        .unwrap();
    let root = suite_fixture();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("fail-list"), b"").unwrap();
    assert_eq!(
        execute(&service, &plan, "suite-execute")["error"]["code"],
        "hetu.capability_unavailable"
    );
    assert_eq!(
        data(call(
            &service,
            "codex",
            "get_operation",
            json!({"operation_id":plan["operation_id"]})
        ))["state"],
        "approved"
    );
    std::fs::remove_file(root.join("fail-list")).unwrap();
    std::fs::write(root.join("drop-receipt"), b"").unwrap();
    // 夹具完成官方登记后故意丢失第一次安装回执。
    assert_eq!(
        execute(&service, &plan, "suite-execute")["status"],
        "unknown"
    );
    let executing = data(call(
        &service,
        "codex",
        "get_operation",
        json!({"operation_id":plan["operation_id"]}),
    ));
    assert_eq!(executing["state"], "executing");
    assert_eq!(
        execute(&service, &plan, "different-execute-key")["error"]["code"],
        "idempotency_conflict"
    );
    let source = std::path::PathBuf::from(std::env::var_os("HETU_INTEGRATIONS_DIR").unwrap())
        .join("codex/hetu");
    let method = source.join("skills/hetu-manage/SKILL.md");
    let original = std::fs::read(&method).unwrap();
    // 随包升级不能阻止旧方案只读核对；缓存损坏仍保留未知，不重新安装。
    std::fs::write(&method, b"new bundle after external install").unwrap();
    let cache_method = root
        .join("plugins/cache/hetu-luoshu-general/hetu")
        .join(plan["fixed"]["suite"]["version"].as_str().unwrap())
        .join("skills/hetu-manage/SKILL.md");
    std::fs::write(&cache_method, b"damaged fixed cache").unwrap();
    assert_eq!(
        execute(&service, &plan, "suite-execute")["status"],
        "unknown"
    );
    std::fs::write(&cache_method, &original).unwrap();
    drop(service);
    let service = LocalSettings::open_default().unwrap();
    let recovered = data(execute(&service, &plan, "suite-execute"));
    assert_eq!(recovered["installation"]["state"], "registered");
    assert_eq!(recovered["installation"]["session_loaded"], false);
    std::fs::write(&method, original).unwrap();
    let log = std::fs::read_to_string(
        std::path::PathBuf::from(std::env::var_os("CODEX_HOME").unwrap()).join("calls.log"),
    )
    .unwrap();
    assert_eq!(
        log.lines().filter(|l| l.starts_with("plugin add ")).count(),
        1
    );
    assert!(!log.contains("plugin marketplace list"));
    let workbuddy = data(call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","agent_client":"workbuddy","suite_id":"military","install":true,"summary":"安装WorkBuddy单套件","operation_key":"workbuddy"}),
    ));
    service
        .host(decide(&service, &workbuddy, "workbuddy-approval"))
        .unwrap();
    let installed = data(execute(&service, &workbuddy, "workbuddy-execute"));
    assert_eq!(installed["installation"]["state"], "files_installed");
    let directory =
        std::path::PathBuf::from(installed["installation"]["directory"].as_str().unwrap());
    assert!(
        std::fs::read_to_string(directory.join("skills/hetu-manage/SKILL.md"))
            .unwrap()
            .contains("\nname: hetu-military-manage\n")
    );
    assert_eq!(
        std::fs::read_dir(directory.parent().unwrap())
            .unwrap()
            .count(),
        1
    );
    let unsupported = call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","agent_client":"claudeCode","suite_id":"general","install":true,"summary":"不支持的自动安装","operation_key":"unsupported"}),
    );
    assert_eq!(unsupported["error"]["code"], "hetu.capability_unavailable");
    let selection = data(call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","agent_client":"claudeCode","suite_id":"general","install":false,"summary":"仅选择套件","operation_key":"selection"}),
    ));
    service
        .host(decide(&service, &selection, "selection-approval"))
        .unwrap();
    data(execute(&service, &selection, "selection-execute"));
    assert_eq!(
        data(call(&service, "codex", "get", json!({})))["association"]["client"],
        "claudeCode"
    );
    let fixed = data(call(
        &service,
        "codex",
        "prepare",
        json!({"kind":"agent_suite","agent_client":"workbuddy","suite_id":"general","install":true,"summary":"核对固定资源","operation_key":"fixed-package"}),
    ));
    service
        .host(decide(&service, &fixed, "approve-fixed"))
        .unwrap();
    let source = std::path::PathBuf::from(std::env::var_os("HETU_INTEGRATIONS_DIR").unwrap())
        .join("codex/hetu");
    let method = source.join("skills/hetu-manage/SKILL.md");
    let original = std::fs::read(&method).unwrap();
    std::fs::write(&method, b"changed after review").unwrap();
    assert_eq!(
        execute(&service, &fixed, "changed-package")["error"]["code"],
        "hetu.integrity_failure"
    );
    std::fs::write(&method, original).unwrap();
    std::os::unix::fs::symlink(&method, source.join("unexpected-link")).unwrap();
    assert_eq!(
        call(
            &service,
            "codex",
            "prepare",
            json!({"kind":"agent_suite","agent_client":"workbuddy","suite_id":"general","install":true,"summary":"拒绝链接资源","operation_key":"symlink-package"})
        )["status"],
        "blocked"
    );
}

#[test]
fn conversation_settings_decision_is_fixed_to_client_and_does_not_execute() {
    let folder = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(folder.path()).unwrap();
    let plan = prepare(
        &service,
        "conversation",
        json!({"font_size":21,"appearance":"dark"}),
    );
    let input = json!({"operation_id":plan["operation_id"],"sha256":plan["sha256"],"revision":plan["revision"],"decision":"approve","authorization_note":"测试用户要求将阅读字号改为21并使用深色。","operation_key":"conversation-decision"});
    assert_eq!(
        call(&service, "claude-code", "record_decision", input.clone())["error"]["code"],
        "forbidden"
    );
    let decision = data(call(&service, "codex", "record_decision", input.clone()));
    assert_eq!(decision["state"], "approved");
    assert_eq!(
        data(call(&service, "codex", "record_decision", input.clone())),
        decision
    );
    assert_eq!(
        data(call(&service, "codex", "get", json!({})))["preferences"]["font_size"],
        16
    );
    let mut changed = input.clone();
    changed["authorization_note"] = json!("不同的用户指令");
    assert_eq!(
        call(&service, "codex", "record_decision", changed)["error"]["code"],
        "idempotency_conflict"
    );
    let result = data(execute(&service, &plan, "conversation-execute"));
    assert_eq!(result["result"]["font_size"], 21);
    assert_eq!(
        result["conversation_decision"]["confirmation_channel"],
        "agent_conversation"
    );
}

#[test]
fn codex_terminal_preferences_merge_and_migrate_without_changing_execution_policy() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let initial = data(call(&service, "codex", "get", json!({})));
    assert_eq!(initial["preferences"]["agent_session"]["default_surface"], "tui");
    let changed = service.host(json!({"method":"update","input":{"expected_revision":initial["settings_revision"],"patch":{"agent_session":{"terminal_font_size":18}},"operation_key":"terminal-size"}})).unwrap();
    assert_eq!(changed["preferences"]["agent_session"]["terminal_font_size"], 18);
    assert_eq!(changed["preferences"]["agent_session"]["terminal_scrollback"], 5000);
    assert!(service.host(json!({"method":"update","input":{"expected_revision":initial["settings_revision"],"patch":{"agent_session":{"terminal_scrollback":10000}},"operation_key":"stale-size"}})).is_err());
    assert_eq!(call(&service, "codex", "prepare", json!({"kind":"preferences","patch":{"agent_session":{"terminal_font_size":100}},"summary":"非法字号","operation_key":"bad-terminal"}))["status"], "blocked");
    let policy = service.host(json!({"method":"get","input":{}})).unwrap()["execution_policy_revision"].clone();
    let file = directory.path().join("settings.json");
    let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    legacy["schema_version"] = json!(3);
    legacy["preferences"].as_object_mut().unwrap().remove("agent_session");
    legacy["preferences"]["git_author_name"] = json!("保留署名");
    let original = serde_json::to_vec(&legacy).unwrap();
    std::fs::write(&file, &original).unwrap();
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    let migrated = data(call(&service, "codex", "get", json!({})));
    assert_eq!(migrated["preferences"]["git_author_name"], "保留署名");
    assert_eq!(migrated["preferences"]["agent_session"]["terminal_font_size"], 14);
    assert_eq!(service.host(json!({"method":"get","input":{}})).unwrap()["execution_policy_revision"], policy);
    assert_eq!(std::fs::read(directory.path().join("migrations/v3/settings.json")).unwrap(), original);
    let stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(stored["schema_version"], 9);
    drop(service);
    LocalSettings::open(directory.path()).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(), stored);
}

#[test]
fn terminal_hover_migration_preserves_preferences_policy_and_original_bytes() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let initial = service.host(json!({"method":"get","input":{}})).unwrap();
    assert_eq!(initial["preferences"]["agent_session"]["terminal_focus_on_hover"], false);
    service.host(json!({"method":"update","input":{"expected_revision":initial["revision"],"patch":{"execution_mode":"confirm","agent_session":{"terminal_font_size":19,"terminal_copy_on_select":true}},"operation_key":"hover-original"}})).unwrap();
    let file = directory.path().join("settings.json");
    let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    legacy["schema_version"] = json!(4);
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("chat_line_height");
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("terminal_focus_on_hover");
        for key in ["bots_enabled", "confirm_new_bot_chat", "ctrl_tab_order"] { legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove(key); }
    let original = serde_json::to_vec(&legacy).unwrap();
    drop(service);
    std::fs::write(&file, &original).unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let migrated: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let mut expected = legacy.clone();
    expected["schema_version"] = json!(9);
    expected["preferences"]["agent_session"]["composer_markdown"] = json!(true);
    expected["preferences"]["agent_session"]["chat_line_height"] = json!(1.5);
    expected["revision"] = json!(legacy["revision"].as_u64().unwrap() + 1);
    expected["preferences"]["agent_session"]["terminal_focus_on_hover"] = json!(false);
    expected["preferences"]["agent_session"]["bots_enabled"] = json!(true);
    expected["preferences"]["agent_session"]["confirm_new_bot_chat"] = json!(true);
    expected["preferences"]["agent_session"]["ctrl_tab_order"] = json!("mru");
    assert_eq!(migrated, expected);
    assert_eq!(std::fs::read(directory.path().join("migrations/v4/settings.json")).unwrap(), original);
    assert!(service.host(json!({"method":"update","input":{"expected_revision":legacy["revision"],"patch":{"agent_session":{"terminal_focus_on_hover":true}},"operation_key":"hover-stale"}})).is_err());
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(), migrated);
    service.host(json!({"method":"update","input":{"expected_revision":migrated["revision"],"patch":{"execution_mode":"auto"},"operation_key":"hover-auto"}})).unwrap();
    let plan = prepare(&service, "hover-prepare", json!({"agent_session":{"terminal_focus_on_hover":true}}));
    data(execute(&service, &plan, "hover-execute"));
    assert_eq!(data(call(&service, "codex", "get", json!({})))["preferences"]["agent_session"]["terminal_focus_on_hover"], true);
}

#[test]
fn invalid_terminal_hover_migration_preserves_the_old_settings() {
    for case in ["missing-field", "invalid-value", "conflicting-original"] {
        let directory = tempfile::tempdir().unwrap();
        let service = LocalSettings::open(directory.path()).unwrap();
        let file = directory.path().join("settings.json");
        let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        legacy["schema_version"] = json!(4);
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("chat_line_height");
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("terminal_focus_on_hover");
        for key in ["bots_enabled", "confirm_new_bot_chat", "ctrl_tab_order"] { legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove(key); }
        if case == "missing-field" { legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("terminal_font_size"); }
        if case == "invalid-value" { legacy["preferences"]["agent_session"]["terminal_font_size"] = json!("wrong"); }
        if case == "conflicting-original" {
            std::fs::create_dir_all(directory.path().join("migrations/v4")).unwrap();
            std::fs::write(directory.path().join("migrations/v4/settings.json"), b"different-original").unwrap();
        }
        let original = serde_json::to_vec(&legacy).unwrap();drop(service);
        std::fs::write(&file, &original).unwrap();
        assert!(LocalSettings::open(directory.path()).is_err(), "{case}");
        assert_eq!(std::fs::read(&file).unwrap(), original, "{case}");
    }
}

#[test]
fn bot_settings_migration_keeps_original_bytes_preferences_and_policy() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let initial = service.host(json!({"method":"get","input":{}})).unwrap();
    service.host(json!({"method":"update","input":{"expected_revision":initial["revision"],"patch":{"execution_mode":"confirm","agent_session":{"chat_width":"wide","terminal_focus_on_hover":true}},"operation_key":"original-bot-preferences"}})).unwrap();
    let file = directory.path().join("settings.json");
    let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    legacy["schema_version"] = json!(5);
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("chat_line_height");
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
    for key in ["bots_enabled", "confirm_new_bot_chat", "ctrl_tab_order"] { legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove(key); }
    let original = serde_json::to_string_pretty(&legacy).unwrap().replace('\n', "\r\n").into_bytes();
    drop(service);
    std::fs::write(&file, &original).unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let mut expected = legacy.clone();
    expected["schema_version"] = json!(9);
    expected["preferences"]["agent_session"]["composer_markdown"] = json!(true);
    expected["preferences"]["agent_session"]["chat_line_height"] = json!(1.5);
    expected["revision"] = json!(legacy["revision"].as_u64().unwrap() + 1);
    expected["preferences"]["agent_session"]["bots_enabled"] = json!(true);
    expected["preferences"]["agent_session"]["confirm_new_bot_chat"] = json!(true);
    expected["preferences"]["agent_session"]["ctrl_tab_order"] = json!("mru");
    assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(), expected);
    assert_eq!(std::fs::read(directory.path().join("migrations/v5/settings.json")).unwrap(), original);
    assert!(service.host(json!({"method":"update","input":{"expected_revision":legacy["revision"],"patch":{"agent_session":{"bots_enabled":false}},"operation_key":"stale-bots"}})).is_err());
    let changed = service.host(json!({"method":"update","input":{"expected_revision":expected["revision"],"patch":{"agent_session":{"bots_enabled":false,"confirm_new_bot_chat":false}},"operation_key":"disable-bots"}})).unwrap();
    assert_eq!(changed["preferences"]["agent_session"]["chat_width"], "wide");
    assert_eq!(changed["preferences"]["agent_session"]["terminal_focus_on_hover"], true);
    drop(service);
    let reopened = LocalSettings::open(directory.path()).unwrap();
    let current = data(call(&reopened, "codex", "get", json!({})));
    assert_eq!(current["preferences"]["agent_session"]["bots_enabled"], false);
    assert_eq!(current["preferences"]["agent_session"]["confirm_new_bot_chat"], false);
    assert_eq!(std::fs::read(directory.path().join("migrations/v5/settings.json")).unwrap(), original);
}

#[test]
fn invalid_bot_settings_migration_does_not_replace_the_old_file() {
    for case in ["missing-field", "invalid-value", "conflicting-original", "future-field"] {
        let directory = tempfile::tempdir().unwrap();
        let service = LocalSettings::open(directory.path()).unwrap();
        let file = directory.path().join("settings.json");
        let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        legacy["schema_version"] = json!(5);
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("chat_line_height");
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
        for key in ["bots_enabled", "confirm_new_bot_chat", "ctrl_tab_order"] { legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove(key); }
        if case == "missing-field" { legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("terminal_focus_on_hover"); }
        if case == "invalid-value" { legacy["preferences"]["agent_session"]["terminal_font_size"] = json!("invalid"); }
        if case == "future-field" { legacy["preferences"]["agent_session"]["bots_enabled"] = json!(true); }
        if case == "conflicting-original" {
            std::fs::create_dir_all(directory.path().join("migrations/v5")).unwrap();
            std::fs::write(directory.path().join("migrations/v5/settings.json"), b"different-original").unwrap();
        }
        let original = serde_json::to_vec(&legacy).unwrap();
        drop(service); std::fs::write(&file, &original).unwrap();
        assert!(LocalSettings::open(directory.path()).is_err(), "{case}");
        assert_eq!(std::fs::read(&file).unwrap(), original, "{case}");
    }
}

#[test]
fn shortcut_settings_preserve_legacy_bytes_and_share_cas_and_original_operations() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let file = directory.path().join("settings.json");
    let original = std::fs::read(&file).unwrap();
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), original);
    let before = service.host(json!({"method":"get","input":{}})).unwrap();
    let preferences = json!({"bindings":{"tabs.previous":[{"code":"KeyJ","ctrl":true,"alt":true}],"tabs.close":[]},"terminal_policy":"terminal-first"});
    let input = json!({"expected_revision":before["revision"],"patch":{"shortcuts":preferences},"operation_key":"original-shortcuts"});
    let saved = service.host(json!({"method":"update","input":input})).unwrap();
    assert_eq!(saved["preferences"]["shortcuts"], preferences);
    assert_eq!(saved["execution_policy_revision"], before["execution_policy_revision"]);
    assert_eq!(service.host(json!({"method":"update","input":input})).unwrap(), saved);
    assert!(service.host(json!({"method":"update","input":{"expected_revision":before["revision"],"patch":{"shortcuts":preferences},"operation_key":"stale-shortcuts"}})).is_err());
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    assert_eq!(service.host(json!({"method":"get","input":{}})).unwrap()["preferences"]["shortcuts"], preferences);
    let plan = prepare(&service, "shortcut-machine-plan", json!({"shortcuts":{"bindings":{},"terminal_policy":"app-first"}}));
    data(execute(&service, &plan, "shortcut-machine-execute"));
    assert_eq!(data(call(&service, "codex", "get", json!({})))["preferences"]["shortcuts"]["bindings"], json!({}));
}

#[test]
fn terminal_quick_commands_are_private_and_preserve_settings_revision() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let request = |method| json!({"method":method,"input":{}});
    let old = service.host(request("get")).unwrap();
    assert_eq!(old["preferences"]["terminal_quick_commands"], json!([]));
    let commands = json!([
        {"id":"global","label":"目录","command":"pwd","append_enter":false},
        {"id":"prompt","label":"审阅","action":"agent-prompt","client":"codex","prompt":"检查这段内容。\n保留原稿。"},
        {"id":"scoped","label":"统计","command":"pwd\nls","append_enter":true,
         "work_ref":{"workspace_id":"workspace_01","kind":"novel","object_id":"novel_01"}}
    ]);
    let input = json!({"method":"update","input":{"expected_revision":old["revision"],
        "patch":{"terminal_quick_commands":commands},"operation_key":"quick-command-save"}});
    let saved = service.host(input.clone()).unwrap();
    assert_eq!(saved["preferences"]["terminal_quick_commands"], commands);
    assert_eq!(saved["execution_policy_revision"], old["execution_policy_revision"]);
    assert_eq!(service.host(input).unwrap(), saved);
    assert!(data(call(&service,"codex","get",json!({})))["preferences"].get("terminal_quick_commands").is_none());
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    assert_eq!(service.host(request("preferences")).unwrap()["preferences"]["terminal_quick_commands"], commands);
    let mut invalid = commands.clone();
    invalid[0]["command"] = json!("abc\u{001b}");
    assert!(service.host(json!({"method":"update","input":{"expected_revision":saved["revision"],
        "patch":{"terminal_quick_commands":invalid},"operation_key":"quick-command-invalid"}})).is_err());
    let mut invalid_prompt = commands.clone();
    invalid_prompt[1]["client"] = json!("shell");
    assert!(service.host(json!({"method":"update","input":{"expected_revision":saved["revision"],
        "patch":{"terminal_quick_commands":invalid_prompt},"operation_key":"quick-prompt-invalid"}})).is_err());
    assert_eq!(service.host(request("get")).unwrap()["revision"], saved["revision"]);
}

#[test]
fn invalid_shortcuts_never_replace_the_original_settings() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let before = service.host(json!({"method":"get","input":{}})).unwrap();
    let original = std::fs::read(directory.path().join("settings.json")).unwrap();
    for bindings in [
        json!({"invented.action":[]}),
        json!({"tabs.close":[{"code":"KeyQ","primary":true}]}),
        json!({"tabs.close":[{"code":"KeyJ"}]}),
        json!({"tabs.close":[{"code":"KeyJ","ctrl":true},{"code":"KeyJ","ctrl":true}]}),
        json!({"tabs.close":[{"code":"KeyJ","ctrl":true},{"code":"KeyJ","primary":true}]}),
        json!({"tabs.close":[{"code":"KeyP","primary":true}]}),
        json!({"tabs.number":[{"code":"Digit2","alt":true}]}),
        json!({"tabs.close":[{"code":"Digit1-9","ctrl":true}]}),
    ] {
        assert!(service.host(json!({"method":"update","input":{"expected_revision":before["revision"],"patch":{"shortcuts":{"bindings":bindings,"terminal_policy":"app-first"}},"operation_key":"invalid-shortcut"}})).is_err(), "{bindings}");
        assert_eq!(std::fs::read(directory.path().join("settings.json")).unwrap(), original);
    }
}

#[test]
fn tab_order_migration_preserves_original_bytes_policy_and_cas() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let initial = service.host(json!({"method":"get","input":{}})).unwrap();
    service.host(json!({"method":"update","input":{"expected_revision":initial["revision"],"patch":{"execution_mode":"confirm","agent_session":{"bots_enabled":false,"terminal_font_size":19}},"operation_key":"tab-order-original"}})).unwrap();
    let file = directory.path().join("settings.json");
    let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    legacy["schema_version"] = json!(6);
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("chat_line_height");
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("ctrl_tab_order");
    let original = serde_json::to_string_pretty(&legacy).unwrap().replace('\n', "\r\n").into_bytes();
    drop(service);
    std::fs::write(&file, &original).unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let mut expected = legacy.clone();
    expected["schema_version"] = json!(9);
    expected["preferences"]["agent_session"]["composer_markdown"] = json!(true);
    expected["preferences"]["agent_session"]["chat_line_height"] = json!(1.5);
    expected["revision"] = json!(legacy["revision"].as_u64().unwrap() + 1);
    expected["preferences"]["agent_session"]["ctrl_tab_order"] = json!("mru");
    assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(), expected);
    assert_eq!(std::fs::read(directory.path().join("migrations/v6/settings.json")).unwrap(), original);
    assert!(service.host(json!({"method":"update","input":{"expected_revision":legacy["revision"],"patch":{"agent_session":{"ctrl_tab_order":"sequential"}},"operation_key":"tab-order-stale"}})).is_err());
    for invalid in [json!("random"), json!(true), json!(null)] {
        assert!(service.host(json!({"method":"update","input":{"expected_revision":expected["revision"],"patch":{"agent_session":{"ctrl_tab_order":invalid}},"operation_key":"tab-order-invalid"}})).is_err());
    }
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(), expected);
    service.host(json!({"method":"update","input":{"expected_revision":expected["revision"],"patch":{"execution_mode":"auto"},"operation_key":"tab-order-auto"}})).unwrap();
    let plan = prepare(&service, "tab-order-plan", json!({"agent_session":{"ctrl_tab_order":"sequential"}}));
    data(execute(&service, &plan, "tab-order-execute"));
    let current = data(call(&service, "codex", "get", json!({})));
    assert_eq!(current["preferences"]["agent_session"]["ctrl_tab_order"], "sequential");
    assert_eq!(current["preferences"]["agent_session"]["terminal_font_size"], 19);
    assert_eq!(current["preferences"]["agent_session"]["bots_enabled"], false);
    assert_eq!(std::fs::read(directory.path().join("migrations/v6/settings.json")).unwrap(), original);
}

#[test]
fn invalid_tab_order_migration_retains_the_old_file_and_backup() {
    for case in ["missing-field", "invalid-value", "conflicting-original", "future-field"] {
        let directory = tempfile::tempdir().unwrap();
        let service = LocalSettings::open(directory.path()).unwrap();
        let file = directory.path().join("settings.json");
        let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        legacy["schema_version"] = json!(6);
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("chat_line_height");
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
        legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("ctrl_tab_order");
        if case == "missing-field" { legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("bots_enabled"); }
        if case == "invalid-value" { legacy["preferences"]["agent_session"]["confirm_new_bot_chat"] = json!("invalid"); }
        if case == "future-field" { legacy["preferences"]["agent_session"]["ctrl_tab_order"] = json!("mru"); }
        let backup = directory.path().join("migrations/v6/settings.json");
        if case == "conflicting-original" {
            std::fs::create_dir_all(backup.parent().unwrap()).unwrap();
            std::fs::write(&backup, b"different-original").unwrap();
        }
        let original = serde_json::to_vec(&legacy).unwrap();
        drop(service); std::fs::write(&file, &original).unwrap();
        assert!(LocalSettings::open(directory.path()).is_err(), "{case}");
        assert_eq!(std::fs::read(&file).unwrap(), original, "{case}");
        if case == "conflicting-original" { assert_eq!(std::fs::read(&backup).unwrap(), b"different-original"); }
        else { assert!(!backup.exists(), "{case}"); }
    }
}

#[test]
fn chat_typography_migrates_v7_and_round_trips_public_settings() {
    let directory = tempfile::tempdir().unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let file = directory.path().join("settings.json");
    let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    legacy["schema_version"] = json!(7);
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("chat_line_height");
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
    legacy["preferences"]["agent_session"]["chat_font_size"] = json!(19);
    legacy["preferences"]["agent_session"]["terminal_font_size"] = json!(17);
    let bytes = serde_json::to_vec_pretty(&legacy).unwrap();
    drop(service);
    std::fs::write(&file, &bytes).unwrap();

    let service = LocalSettings::open(directory.path()).unwrap();
    let stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let mut expected = legacy.clone();
    expected["schema_version"] = json!(9);
    expected["preferences"]["agent_session"]["composer_markdown"] = json!(true);
    expected["revision"] = json!(2);
    expected["preferences"]["agent_session"]["chat_line_height"] = json!(1.5);
    assert_eq!(stored, expected);
    assert_eq!(std::fs::read(directory.path().join("migrations/v7/settings.json")).unwrap(), bytes);
    assert!(service.host(json!({"method":"update","input":{"expected_revision":1,"patch":{"agent_session":{"chat_font_size":16}},"operation_key":"chat-stale"}})).is_err());

    for (index, invalid) in [
        json!({"chat_line_height":1.19}), json!({"chat_line_height":2.21}),
        json!({"chat_line_height":1.501}), json!({"chat_font_size":29}),
        json!({"code_font_size":25}),
    ].into_iter().enumerate() {
        let result = call(&service, "codex", "prepare", json!({
            "kind":"preferences", "patch":{"agent_session":invalid},
            "summary":"非法聊天排版", "operation_key":format!("chat-invalid-{index}")
        }));
        assert_eq!(result["status"], "blocked");
    }

    let plan = prepare(&service, "chat-typography", json!({"agent_session":{
        "chat_font_size":28,"code_font_size":24,"chat_line_height":2.2
    }}));
    data(execute(&service, &plan, "chat-typography-execute"));
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    let current = data(call(&service, "codex", "get", json!({})));
    let chat = &current["preferences"]["agent_session"];
    assert_eq!(chat["chat_font_size"], 28);
    assert_eq!(chat["code_font_size"], 24);
    assert_eq!(chat["chat_line_height"], 2.2);
    assert_eq!(chat["terminal_font_size"], 17);
}

#[test]
fn composer_markdown_migrates_v8_once_and_round_trips() {
    let directory = tempfile::tempdir().unwrap();
    drop(LocalSettings::open(directory.path()).unwrap());
    let file = directory.path().join("settings.json");
    let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    legacy["schema_version"] = json!(8);
    legacy["preferences"]["agent_session"].as_object_mut().unwrap().remove("composer_markdown");
    legacy["preferences"]["agent_session"]["chat_line_height"] = json!(1.8);
    let original = serde_json::to_vec_pretty(&legacy).unwrap();
    std::fs::write(&file, &original).unwrap();
    let service = LocalSettings::open(directory.path()).unwrap();
    let state = data(call(&service,"codex","get",json!({})));
    assert_eq!(state["settings_revision"], 2);
    assert_eq!(state["preferences"]["agent_session"]["composer_markdown"], true);
    assert!(service.host(json!({"method":"update","input":{"expected_revision":1,"patch":{"agent_session":{"composer_markdown":false}},"operation_key":"markdown-stale"}})).is_err());
    assert_eq!(std::fs::read(directory.path().join("migrations/v8/settings.json")).unwrap(), original);
    let plan = prepare(&service,"markdown",json!({"agent_session":{"composer_markdown":false}}));
    data(execute(&service,&plan,"markdown-execute"));
    drop(service);
    let service = LocalSettings::open(directory.path()).unwrap();
    let state = data(call(&service,"codex","get",json!({})));
    assert_eq!(state["settings_revision"], 3);
    assert_eq!(state["preferences"]["agent_session"]["composer_markdown"], false);
    assert_eq!(state["preferences"]["agent_session"]["chat_line_height"], 1.8);
}
