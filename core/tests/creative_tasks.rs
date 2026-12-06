use hetu_core::Kernel;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn call(k: &Kernel, action: &str, input: Value) -> Value {
    k.request(json!({"action":format!("hetu.{action}"),"contract_revision":"1","input":input}))
}
fn ok(value: Value) -> Value {
    assert_eq!(value["status"], "succeeded", "{value}");
    value["data"].clone()
}
fn expected(value: &Value) -> Value {
    json!({"revision":value["revision"],"sha256":value["sha256"]})
}
fn workspace() -> (tempfile::TempDir, Kernel) {
    let folder = tempfile::tempdir().unwrap();
    let k=Kernel::open(json!({"workspace_path":folder.path(),"mode":"author","create":{"title":"雾港","locale":"zh-CN","operation_key":"book"}})).unwrap();
    (folder, k)
}
fn project() -> (tempfile::TempDir, Kernel) {
    let folder = tempfile::tempdir().unwrap();
    let k=Kernel::open(json!({"creation_project_path":folder.path(),"mode":"author","create_project":{"brief":"一个关于河港的故事，还没有书名。","locale":"zh-CN","operation_key":"project"}})).unwrap();
    (folder, k)
}
fn prepare(k: &Kernel, kind: &str, input_refs: Value, edit: Option<Value>) -> Value {
    let mut input = json!({"scope_ref":{"kind":k.scope_kind(),"id":k.scope()},"task_kind":kind,"brief":"保留我的叙述语气，只改明确指定的部分。","input_refs":input_refs,"client_adapter":"codex","language_tag":"zh-CN","candidate_limit":4});
    if let Some(edit) = edit {
        input["edit_scope"] = edit;
    }
    let preview = ok(call(k, "creative_tasks.preview_prompt", input));
    let mut input = preview["prepare_input"].clone();
    input["operation_key"] = json!(format!(
        "prepare-{}",
        preview["task_ref"]["task_id"].as_str().unwrap()
    ));
    ok(call(k, "creative_tasks.prepare", input))
}
fn agent(path: &Path, project: bool, task: &Value) -> Kernel {
    let mut config = json!({"mode":"agent","task_id":task["task_ref"]["task_id"]});
    config[if project {
        "creation_project_path"
    } else {
        "workspace_path"
    }] = json!(path);
    Kernel::open(config).unwrap()
}
fn submit_input(task: &Value, candidates: Value, key: &str) -> Value {
    json!({"task_ref":task["task_ref"],"request_sha256":task["request_sha256"],"candidates":candidates,"complete":true,"missing_items":[],"provenance":{"client":"test-client","skill_version":"1"},"operation_key":key})
}
fn text_candidate(kind: &str, content: &str) -> Value {
    json!({"kind":kind,"title":"参考方案","source_format":if kind=="text" || kind=="outline" {"markdown"} else {"plain"},"source_ref_indices":[],"content":content})
}
fn get(k: &Kernel, task: &Value) -> Value {
    ok(call(
        k,
        "creative_tasks.get",
        json!({"task_ref":task["task_ref"]}),
    ))
}

#[test]
fn drama_change_impact_selects_one_fixed_plan_and_stops_on_a_new_script_revision() {
    let (folder, author) = workspace();
    let project = ok(call(&author, "drama.projects.create", json!({
        "title":"夜访","mode":"original","operation_key":"impact-project"
    })));
    let episode = ok(call(&author, "drama.episodes.create", json!({
        "project_ref":{"project_id":project["project"]["project_id"],"revision":1,"sha256":project["sha256"]},
        "title":"第 4 集","plan":"门外的身份揭晓。","language_tag":"zh-CN","operation_key":"impact-episode"
    })));
    let document_id = &episode["episode"]["document_id"];
    let original = ok(call(&author, "documents.get", json!({"document_id":document_id})));
    let revision_id = &original["revision"]["revision_id"];
    let target_ref = json!({"document_id":document_id,"revision_id":revision_id,"sha256":original["revision"]["sha256"]});
    let preview = ok(call(&author, "creative_tasks.preview_prompt", json!({
        "scope_ref":{"kind":"workspace","id":author.scope()},"task_kind":"drama_change_impact",
        "work_ref":{"workspace_id":author.scope(),"kind":"drama","object_id":project["project"]["project_id"]},
        "brief":"把真相从第 4 集移到第 6 集。","target_ref":target_ref,"client_adapter":"codex","language_tag":"zh-CN",
        "input_refs":[{"kind":"document","document_id":document_id,"revision_id":revision_id}]
    })));
    assert_eq!(preview["output_contract"]["artifact_types"], json!(["outline"]));
    let mut prepared = preview["prepare_input"].clone();
    prepared["operation_key"] = json!("impact-task");
    let task = ok(call(&author, "creative_tasks.prepare", prepared));
    let agent = agent(folder.path(), false, &task);
    let mut current = text_candidate("outline", "第 4 集揭晓。");
    current["title"] = json!("维持第 4 集");
    current["source_ref_indices"] = json!([0]);
    current["impact_costs"] = json!({
        "estimated":{"amount":"45.00","currency":"CNY","basis":"按隔离样本报价。","source_ref_index":0}
    });
    let mut proposed = text_candidate("outline", "推迟到第 6 集。第 5 集的反应镜头先试剪。");
    proposed["title"] = json!("推迟到第 6 集");
    proposed["source_ref_indices"] = json!([0]);
    let single = submit_input(&task, json!([current]), "single-plan");
    assert_eq!(call(&agent, "creative_tasks.submit_result", single)["error"]["code"], "invalid_input");
    let pair = submit_input(&task, json!([current, proposed]), "two-plans");
    let mut invalid_cost = pair.clone();
    invalid_cost["operation_key"] = json!("invalid-cost-source");
    invalid_cost["candidates"][0]["impact_costs"]["estimated"]["source_ref_index"] = json!(1);
    assert_eq!(
        call(&agent, "creative_tasks.submit_result", invalid_cost)["error"]["code"],
        "hetu.invalid_source_ref"
    );
    let first = ok(call(&agent, "creative_tasks.submit_result", pair.clone()));
    assert_eq!(ok(call(&agent, "creative_tasks.submit_result", pair.clone()))["submission_ref"], first["submission_ref"]);
    let view = get(&author, &task);
    assert_eq!(view["impact_sources"][0]["status"], "current");
    assert_eq!(
        view["submission"]["candidates"][0]["impact_costs"],
        pair["candidates"][0]["impact_costs"]
    );
    assert!(view["submission"]["candidates"][1].get("impact_costs").is_none());
    let choices = view["candidate_refs"].as_array().unwrap();
    let mut choice = json!({"task_ref":task["task_ref"],"expected":view["expected"],
        "candidate_refs":choices,"comment":"给观众多一集猜测。","operation_key":"choose-both"});
    assert_eq!(call(&author, "interactions.save_selection", choice.clone())["error"]["code"], "invalid_input");
    choice["candidate_refs"] = json!([choices[1]]);
    choice["operation_key"] = json!("choose-one");
    assert_eq!(ok(call(&author, "interactions.save_selection", choice.clone()))["effect"], "preference_only");
    let target = json!({"kind":"candidate","candidate_ref":choices[1]});
    let mut constraint = json!({
        "task_ref":task["task_ref"],"expected_feedback_head":null,"intent":"preference",
        "public_comment":"给观众多一集猜测。","target_refs":[target],"selected_refs":[target],
        "future_constraint":{"scope":"夜访第 4 至第 6 集","rule":"第 6 集才揭晓门外人的身份。"},
        "operation_key":"future-constraint"
    });
    assert_eq!(call(&agent, "task_feedback.save", constraint.clone())["error"]["code"], "forbidden");
    let mut missing_scope = constraint.clone();
    missing_scope["future_constraint"]["scope"] = json!("  ");
    missing_scope["operation_key"] = json!("missing-constraint-scope");
    assert_eq!(call(&author, "task_feedback.save", missing_scope)["error"]["code"], "invalid_input");
    let saved_constraint = ok(call(&author, "task_feedback.save", constraint.clone()));
    assert_eq!(saved_constraint["effect"], "feedback_and_resource_draft");
    assert_eq!(ok(call(&author, "task_feedback.save", constraint.clone())), saved_constraint);
    let resource_ref = &saved_constraint["feedback"]["future_resource_ref"];
    let resource = ok(call(&author, "resources.get", json!({
        "resource_id":resource_ref["resource_id"],"revision":resource_ref["revision"]
    })));
    assert_eq!(resource["sha256"], resource_ref["sha256"]);
    assert_eq!(resource["resource"]["state"], "draft");
    assert_eq!(resource["resource"]["work_ref"]["object_id"], project["project"]["project_id"]);
    assert!(resource["resource"]["body"].as_str().unwrap().contains("夜访第 4 至第 6 集"));
    let reopened = Kernel::open(json!({"workspace_path":folder.path(),"mode":"agent","task_id":task["task_ref"]["task_id"]})).unwrap();
    let history = ok(call(&reopened, "task_feedback.list", json!({
        "task_ref":task["task_ref"],"feedback_ref":saved_constraint["feedback_ref"]
    })));
    assert_eq!(history["feedback"][0]["feedback"]["future_constraint"], constraint["future_constraint"]);
    assert_eq!(history["feedback"][0]["feedback"]["public_comment"], constraint["public_comment"]);
    assert_eq!(history["feedback"][0]["feedback"]["future_resource_ref"], *resource_ref);
    assert_eq!(call(&reopened, "resources.get", json!({
        "resource_id":resource_ref["resource_id"],"revision":resource_ref["revision"]
    }))["error"]["code"], "forbidden");
    let script_only = json!({
        "task_ref":task["task_ref"],"expected_feedback_head":saved_constraint["feedback_ref"],
        "intent":"request_changes","public_comment":"本次只调整揭晓场的对白。",
        "target_refs":[target],"selected_refs":[target],"reuse_clips":[],
        "operation_key":"script-only-revision"
    });
    let script_feedback = ok(call(&author, "task_feedback.save", script_only.clone()));
    assert_eq!(script_feedback["feedback"]["schema_version"], "1.4.0");
    assert_eq!(script_feedback["feedback"]["reuse_clips"], json!([]));
    assert_eq!(ok(call(&author, "task_feedback.save", script_only)), script_feedback);
    let unchanged = ok(call(&author, "documents.get", json!({"document_id":document_id})));
    assert_eq!(unchanged["revision"]["revision_id"], *revision_id);
    ok(call(&author, "documents.save", json!({"document_id":document_id,"base_revision_id":revision_id,
        "source_format":"fountain","content":"INT. 旧宅 - NIGHT\n\n门外有人。\n","operation_key":"change-baseline"})));
    let latest = get(&author, &task);
    assert_eq!(latest["impact_sources"][0]["status"], "changed");
    assert_eq!(latest["submission_ref"], first["submission_ref"]);
    assert_eq!(latest["decision"]["comment"], "给观众多一集猜测。");
    choice["expected"] = latest["expected"].clone();
    choice["operation_key"] = json!("stale-plan");
    assert_eq!(call(&author, "interactions.save_selection", choice)["error"]["code"], "revision_conflict");
    constraint["expected_feedback_head"] = script_feedback["feedback_ref"].clone();
    constraint["operation_key"] = json!("stale-future-constraint");
    assert_eq!(call(&author, "task_feedback.save", constraint)["error"]["code"], "revision_conflict");
}

#[test]
fn new_impact_comparison_checks_both_episode_heads_and_replays_the_original_save() {
    let (_folder, author) = workspace();
    let work = ok(call(&author, "drama.projects.create", json!({
        "title":"雾港","mode":"original","operation_key":"comparison-project"
    })));
    let project_id = &work["project"]["project_id"];
    let work_ref = json!({"workspace_id":author.scope(),"kind":"drama","object_id":project_id});
    let mut originals = Vec::new();
    for title in ["渡口", "门口"] {
        let project = ok(call(&author, "drama.projects.get", json!({"project_id":project_id})));
        let episode = ok(call(&author, "drama.episodes.create", json!({
            "project_ref":{"project_id":project_id,"revision":project["project"]["revision"],"sha256":project["sha256"]},
            "title":title,"language_tag":"zh-CN","operation_key":title
        })));
        let document_id = &episode["episode"]["document_id"];
        let original = ok(call(&author, "documents.get", json!({"document_id":document_id})));
        originals.push(json!({"document_id":document_id,"revision_id":original["revision"]["revision_id"],
            "sha256":original["revision"]["sha256"]}));
    }
    let comparison = |originals: &[Value]| json!({
        "scope_ref":{"kind":"workspace","id":author.scope()},"work_ref":work_ref,
        "task_kind":"drama_change_impact","brief":"第 6 集揭晓，先保留悬念。","target_ref":originals[0],
        "client_adapter":"codex","language_tag":"zh-CN",
        "input_refs":originals.iter().map(|doc| json!({"kind":"document","document_id":doc["document_id"],
            "revision_id":doc["revision_id"]})).collect::<Vec<_>>()
    });
    let preview = |input| ok(call(&author, "creative_tasks.preview_prompt", input))["prepare_input"].clone();
    let mut first = preview(comparison(&originals));
    first["operation_key"] = json!("original-comparison");
    let original_task = ok(call(&author, "creative_tasks.prepare", first.clone()));
    for index in [0, 1] {
        let before = comparison(&originals);
        let mut pending = preview(before.clone());
        pending["operation_key"] = json!(format!("pending-comparison-{index}"));
        let saved = ok(call(&author, "documents.save", json!({
            "document_id":originals[index]["document_id"],"base_revision_id":originals[index]["revision_id"],
            "source_format":"fountain","content":"EXT. 渡口 - NIGHT\n\n江岚收起半封旧信。\n",
            "operation_key":format!("advance-episode-{index}")
        })));
        assert_eq!(call(&author, "creative_tasks.preview_prompt", before)["error"]["code"], "revision_conflict");
        assert_eq!(call(&author, "creative_tasks.prepare", pending)["error"]["code"], "revision_conflict");
        originals[index]["revision_id"] = saved["revision"]["revision_id"].clone();
        originals[index]["sha256"] = saved["revision"]["sha256"].clone();
    }
    assert_eq!(ok(call(&author, "creative_tasks.list", json!({"work_ref":work_ref})))["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(ok(call(&author, "creative_tasks.prepare", first)), original_task);
    assert_eq!(get(&author, &original_task)["impact_sources"], json!([
        {"source_index":0,"status":"changed"},{"source_index":1,"status":"changed"}
    ]));
    let content = ok(call(&author, "documents.get", json!({
        "document_id":originals[0]["document_id"]
    })));
    let quote = "收起半封旧信";
    let start = content["content"].as_str().unwrap().find(quote).unwrap();
    let focus = json!({"byte_start":start,"byte_end":start + quote.len(),"quote":quote});
    assert!(get(&author, &original_task)["request"].get("focus_range").is_none());
    let mut selected = comparison(&originals);
    selected["focus_range"] = focus.clone();
    for (field, invalid) in [
        ("quote", json!("捡起半封旧信")),
        ("byte_start", json!(start + 1)),
    ] {
        let mut input = selected.clone();
        input["focus_range"][field] = invalid;
        assert_eq!(
            call(&author, "creative_tasks.preview_prompt", input)["error"]["code"],
            "hetu.invalid_source_ref"
        );
    }
    let mut unrelated = selected.clone();
    unrelated["task_kind"] = json!("drama_draft");
    assert_eq!(call(&author, "creative_tasks.preview_prompt", unrelated)["error"]["code"], "invalid_input");
    let mut fresh = preview(selected);
    fresh["operation_key"] = json!("current-comparison");
    let mut invalid = fresh.clone();
    invalid["focus_range"] = json!({"byte_start":start,"byte_end":start,"quote":""});
    assert_eq!(call(&author, "creative_tasks.prepare", invalid)["error"]["code"], "hetu.invalid_source_ref");
    let current_task = ok(call(&author, "creative_tasks.prepare", fresh.clone()));
    let current = get(&author, &current_task);
    assert_eq!(current["request"]["focus_range"], focus);
    assert_eq!(current["request"]["edit_scope"], Value::Null);
    assert_eq!(current["impact_sources"], json!([
        {"source_index":0,"status":"current"},{"source_index":1,"status":"current"}
    ]));
    let mut altered = fresh.clone();
    altered["focus_range"] = json!({"byte_start":start,"byte_end":start + "收起".len(),"quote":"收起"});
    assert_eq!(call(&author, "creative_tasks.prepare", altered)["error"]["code"], "idempotency_conflict");
    assert_eq!(ok(call(&author, "creative_tasks.prepare", fresh)), current_task);
}

#[test]
fn cli_contract_and_persisted_legacy_request_are_both_readable() {
    let (folder, author) = workspace();
    let task = prepare(&author, "chapter_draft", json!([]), None);
    assert_eq!(
        task["request"]["output_contract"]["submission_mode"],
        json!(["mcp", "cli", "inbox"])
    );
    // 模拟上一合同版本已经发布的固定请求；读取不能重写其字节或摘要。
    let task_id = task["task_ref"]["task_id"].as_str().unwrap();
    let request_path = folder
        .path()
        .join(format!(".hetu/tasks/{task_id}/request.json"));
    let mut legacy = task["request"].clone();
    legacy["schema_version"] = json!("1.0.0");
    legacy
        .as_object_mut()
        .unwrap()
        .remove("context_manifest_ref");
    legacy["output_contract"]["submission_mode"] = json!(["mcp", "inbox"]);
    let raw = serde_json::to_vec(&legacy).unwrap();
    let sha = digest(&raw);
    fs::write(&request_path, &raw).unwrap();
    fs::write(
        folder
            .path()
            .join(format!(".hetu/tasks/{task_id}/request-head.json")),
        serde_json::to_vec(&json!({"task_id":task_id,"request_revision":1,"sha256":sha})).unwrap(),
    )
    .unwrap();
    let reader = agent(folder.path(), false, &task);
    let loaded = get(&reader, &task);
    assert_eq!(loaded["request_sha256"], sha);
    assert_eq!(
        loaded["request"]["output_contract"]["submission_mode"],
        json!(["mcp", "inbox"])
    );
    assert_eq!(fs::read(request_path).unwrap(), raw);
    let mut input = submit_input(
        &task,
        json!([text_candidate("text", "旧任务也能继续提交参考稿。")]),
        "legacy-submit",
    );
    input["request_sha256"] = json!(sha);
    ok(call(&reader, "creative_tasks.submit_result", input));
}

#[test]
fn nameless_preparation_is_separate_and_creation_preserves_sources_and_original_receipt() {
    let (folder, k) = project();
    assert!(!folder.path().join(".heturc.json").exists());
    assert!(!folder.path().join("shared").exists());
    assert!(!folder.path().join("packages").exists());
    let task = prepare(&k, "book_concept", json!([]), None);
    let reader = agent(folder.path(), true, &task);
    let result = ok(call(
        &reader,
        "creative_tasks.submit_result",
        submit_input(
            &task,
            json!([text_candidate("title", "雾港听潮")]),
            "submit",
        ),
    ));
    let candidate = &result["submission"]["candidates"][0];
    let reference = json!({"task_ref":task["task_ref"],"submission_id":result["submission"]["submission_id"],"candidate_id":candidate["candidate_id"]});
    let before = ok(call(
        &k,
        "creation_projects.get",
        json!({"project_id":k.scope()}),
    ));
    assert_eq!(before["project"]["task_refs"].as_array().unwrap().len(), 1);
    let selected = json!({"title":{"value":"雾港听潮","candidate_ref":reference},"author_name":{"value":"听雨","candidate_ref":null}});
    let save_input = json!({"project_id":k.scope(),"expected":expected(&before),"brief":"已选书名","selected_fields":selected,"operation_key":"choose"});
    let saved = ok(call(&k, "creation_projects.save", save_input.clone()));
    assert_eq!(ok(call(&k, "creation_projects.save", save_input)), saved);
    let parent = tempfile::tempdir().unwrap();
    let target = parent.path().join("雾港听潮");
    let metadata = json!({"title":"雾港听潮","author_name":"听雨","synopsis":"一座河港的旧事。","genre":"悬疑","language_tag":"zh-CN","status":"planning"});
    let input = json!({"project_id":k.scope(),"expected":expected(&saved),"metadata":metadata,"target_path":target,"operation_key":"create-novel"});
    let created = ok(call(&k, "creation_projects.create_novel", input.clone()));
    assert_eq!(created["novel"]["metadata"], metadata);
    assert_eq!(
        ok(call(&k, "creation_projects.create_novel", input.clone())),
        created
    );
    let source: Value =
        serde_json::from_slice(&fs::read(target.join(".hetu/creation-source.json")).unwrap())
            .unwrap();
    assert_eq!(source["candidate_snapshots"][0]["content"], "雾港听潮");
    assert_eq!(source["selected_fields"], selected);
    assert_eq!(source["project_id"], k.scope());
    assert_eq!(
        call(&reader, "documents.list", json!({}))["error"]["code"],
        "forbidden"
    );
    assert_eq!(
        call(&reader, "creation_projects.create_novel", input)["error"]["code"],
        "forbidden"
    );
    assert_eq!(
        get(&reader, &task)["submission"]["candidates"][0]["content"],
        "雾港听潮"
    );
    let mut wrong =
        json!({"creation_project_path":folder.path(),"workspace_path":target,"mode":"author"});
    assert!(Kernel::open(wrong.clone()).is_err());
    wrong.as_object_mut().unwrap().remove("workspace_path");
    assert!(Kernel::open(wrong).is_ok());
}

#[test]
fn revision_patches_enforce_utf8_ranges_keep_other_text_and_never_touch_author_document() {
    let (folder, k) = workspace();
    let original = "　　雾港灯亮了。🌿\n\n这段对白保持原样。";
    let doc = ok(call(
        &k,
        "documents.create",
        json!({"kind":"novel_chapter","title":"第一章","source_format":"markdown","content":original,"operation_key":"chapter"}),
    ));
    let doc_id = &doc["document"]["document_id"];
    let rev = &doc["revision"]["revision_id"];
    let start = original.find("灯亮了").unwrap();
    let end = start + "灯亮了".len();
    let range = json!({"byte_start":start,"byte_end":end,"quote":"灯亮了"});
    let task = prepare(
        &k,
        "revision",
        json!([{"kind":"document","document_id":doc_id,"revision_id":rev},{"kind":"blueprint","revision":1}]),
        Some(json!({"document_id":doc_id,"revision_id":rev,"ranges":[range]})),
    );
    let agent = agent(folder.path(), false, &task);
    let patch =
        json!({"byte_start":start,"byte_end":end,"quote":"灯亮了","replacement":"灯影轻晃"});
    let candidate = json!({"kind":"text","title":"局部改稿","source_format":"markdown","source_ref_indices":[0],"patches":[patch]});
    let input = submit_input(&task, json!([candidate.clone()]), "patch");
    let result = ok(call(&agent, "creative_tasks.submit_result", input.clone()));
    assert_eq!(
        ok(call(&agent, "creative_tasks.submit_result", input)),
        result
    );
    let actual = get(&agent, &task);
    assert_eq!(
        actual["submission"]["candidates"][0]["content"],
        original.replacen("灯亮了", "灯影轻晃", 1)
    );
    assert!(actual["submission"]["candidates"][0]["draft_ref"]["draft_id"].is_string());
    let compact = ok(call(
        &agent,
        "creative_tasks.get",
        json!({"task_ref": task["task_ref"], "detail": "review",
            "submission_id": result["submission_ref"]["submission_id"]}),
    ));
    let projected = &compact["submission"]["candidates"][0];
    assert_eq!(projected["patches"], candidate["patches"]);
    assert!(projected.get("content").is_none());
    assert_eq!(projected["content_read_action"], "hetu.creative_tasks.read_candidate");
    let unchanged = ok(call(&k, "documents.get", json!({"document_id":doc_id})));
    assert_eq!(unchanged["content"], original);
    assert_eq!(unchanged["document"]["current_revision_id"], *rev);
    assert!(unchanged["document"]["approved_revision_id"].is_null());
    let mut forbidden = candidate.clone();
    forbidden["patches"][0] =
        json!({"byte_start":0,"byte_end":3,"quote":"　","replacement":"删掉作者开头"});
    assert_eq!(
        call(
            &agent,
            "creative_tasks.submit_result",
            submit_input(&task, json!([forbidden]), "outside")
        )["error"]["code"],
        "forbidden"
    );
    let mut split = candidate.clone();
    split["patches"][0]["byte_start"] = json!(start + 1);
    assert_eq!(
        call(
            &agent,
            "creative_tasks.submit_result",
            submit_input(&task, json!([split]), "split")
        )["error"]["code"],
        "hetu.invalid_source_ref"
    );
    assert_eq!(
        call(
            &agent,
            "creative_tasks.submit_result",
            submit_input(
                &task,
                json!([text_candidate("text", "整章替换")]),
                "replace-all"
            )
        )["error"]["code"],
        "forbidden"
    );
    let current = ok(call(
        &k,
        "documents.save",
        json!({"document_id":doc_id,"base_revision_id":rev,"source_format":"markdown","content":format!("{original}\n作者继续写。"),"operation_key":"author-keeps-writing"}),
    ));
    let late = ok(call(
        &agent,
        "creative_tasks.submit_result",
        submit_input(&task, json!([candidate]), "late"),
    ));
    assert!(late["submission_ref"]["submission_id"].is_string());
    let after = ok(call(&k, "documents.get", json!({"document_id":doc_id})));
    assert_eq!(after["revision"], current["revision"]);
    assert!(after["content"].as_str().unwrap().ends_with("作者继续写。"));
    let op = ok(call(
        &agent,
        "operations.get",
        json!({"action":"hetu.creative_tasks.submit_result","key":"patch"}),
    ));
    assert_eq!(op["original_result"]["data"], result);
}

#[test]
fn task_sessions_do_not_read_other_tasks_or_sources_and_close_revokes_existing_process() {
    let (folder, k) = workspace();
    let one = prepare(&k, "chapter_draft", json!([]), None);
    let two = prepare(&k, "chapter_draft", json!([]), None);
    let a = agent(folder.path(), false, &one);
    let b = agent(folder.path(), false, &two);
    assert_eq!(
        call(
            &a,
            "creative_tasks.get",
            json!({"task_ref":two["task_ref"]})
        )["error"]["code"],
        "forbidden"
    );
    assert_eq!(
        call(&a, "blueprints.get", json!({}))["error"]["code"],
        "forbidden"
    );
    assert_eq!(
        call(&a, "documents.list", json!({}))["error"]["code"],
        "forbidden"
    );
    let ordinary = Kernel::open(json!({"workspace_path":folder.path(),"mode":"agent"})).unwrap();
    assert_eq!(
        call(
            &ordinary,
            "creative_tasks.get",
            json!({"task_ref":one["task_ref"]})
        )["error"]["code"],
        "forbidden"
    );
    let catalog = ok(call(&a, "capabilities.get", json!({})));
    let names: Vec<_> = catalog["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"hetu.working_copies.save"));
    assert!(names.contains(&"hetu.task_feedback.list"));
    assert!(!names.contains(&"hetu.documents.save") && !names.contains(&"hetu.drafts.adopt"));
    let submit = ok(call(
        &a,
        "creative_tasks.submit_result",
        submit_input(
            &one,
            json!([text_candidate("text", "一份参考。")]),
            "submit",
        ),
    ));
    // 不同任务可以使用相同操作键，但不能读取彼此回执。
    ok(call(
        &b,
        "creative_tasks.submit_result",
        submit_input(
            &two,
            json!([text_candidate("text", "另一份参考。")]),
            "submit",
        ),
    ));
    assert_eq!(
        call(
            &b,
            "operations.get",
            json!({"operation_id":call(&a,"creative_tasks.submit_result",submit_input(&one,json!([text_candidate("text","一份参考。")]),"submit"))["operation"]["id"]})
        )["error"]["code"],
        "forbidden"
    );
    let reference = json!({"task_ref":one["task_ref"],"submission_id":submit["submission"]["submission_id"],"candidate_id":submit["submission"]["candidates"][0]["candidate_id"]});
    let before = get(&a, &one);
    let selection = ok(call(
        &a,
        "interactions.save_selection",
        json!({"task_ref":one["task_ref"],"expected":before["expected"],"candidate_refs":[reference],"comment":"保留这一段的节奏，暂不采纳。","operation_key":"select"}),
    ));
    assert_eq!(selection["effect"], "preference_only");
    assert_eq!(
        ok(call(&k, "documents.list", json!({})))["documents"],
        json!([])
    );
    let now = get(&k, &one);
    ok(call(
        &k,
        "creative_tasks.close",
        json!({"task_ref":one["task_ref"],"expected":now["expected"],"reason":"本次结束","operation_key":"close"}),
    ));
    assert_eq!(
        call(
            &a,
            "operations.get",
            json!({"action":"hetu.creative_tasks.submit_result","key":"submit"})
        )["error"]["code"],
        "forbidden"
    );
    assert!(Kernel::open(json!({"workspace_path":folder.path(),"mode":"agent","task_id":one["task_ref"]["task_id"]})).is_err());
    assert_eq!(get(&k, &one)["observation"]["state"], "closed");
}

#[test]
fn fixed_request_cas_pagination_and_inbox_manifest_fail_without_mutating_candidates() {
    let (folder, k) = project();
    let input = json!({"scope_ref":{"kind":k.scope_kind(),"id":k.scope()},"task_kind":"book_concept","brief":"想一个书名","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN"});
    let preview = ok(call(&k, "creative_tasks.preview_prompt", input));
    let before = ok(call(
        &k,
        "creation_projects.get",
        json!({"project_id":k.scope()}),
    ));
    ok(call(
        &k,
        "creation_projects.save",
        json!({"project_id":k.scope(),"expected":expected(&before),"brief":"作者改变想法","selected_fields":{},"operation_key":"change"}),
    ));
    let mut prepared = preview["prepare_input"].clone();
    prepared["operation_key"] = json!("stale");
    assert_eq!(
        call(&k, "creative_tasks.prepare", prepared)["error"]["code"],
        "revision_conflict"
    );
    let task = prepare(&k, "book_concept", json!([]), None);
    let inbox = folder.path().join(
        task["request"]["output_contract"]["relative_inbox"]
            .as_str()
            .unwrap(),
    );
    let raw = serde_json::to_vec(&submit_input(
        &task,
        json!([text_candidate("title", "河灯")]),
        "agent-file",
    ))
    .unwrap();
    fs::write(inbox.join("result.json"), &raw).unwrap();
    let digest = digest(&raw);
    let inspect = json!({"task_ref":task["task_ref"],"file_name":"result.json","manifest_sha256":digest,"operation_key":"inspect"});
    let result = ok(call(&k, "creative_tasks.inspect_inbox", inspect.clone()));
    assert_eq!(
        ok(call(&k, "creative_tasks.inspect_inbox", inspect)),
        result
    );
    let outside = json!({"task_ref":task["task_ref"],"file_name":"../request.json","manifest_sha256":digest,"operation_key":"escape"});
    assert_eq!(
        call(&k, "creative_tasks.inspect_inbox", outside)["error"]["code"],
        "invalid_input"
    );
    for _ in 0..2 {
        prepare(&k, "outline", json!([]), None);
    }
    let first = ok(call(&k, "creative_tasks.list", json!({"limit":1})));
    assert!(first["next_cursor"].is_string());
    prepare(&k, "cover", json!([]), None);
    assert_eq!(
        call(
            &k,
            "creative_tasks.list",
            json!({"limit":1,"cursor":first["next_cursor"]})
        )["error"]["code"],
        "cursor_invalid"
    );
}

#[test]
fn image_candidates_are_decoded_and_preserve_aspect_ratio_without_selecting_a_cover() {
    let (folder, k) = project();
    let task = prepare(&k, "cover", json!([]), None);
    let agent = agent(folder.path(), true, &task);
    let inbox = folder.path().join(
        task["request"]["output_contract"]["relative_inbox"]
            .as_str()
            .unwrap(),
    );
    let mut buffer = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(128, 192)
        .write_to(&mut buffer, image::ImageFormat::Png)
        .unwrap();
    fs::write(inbox.join("cover.png"), buffer.get_ref()).unwrap();
    let candidate = json!({"kind":"image","title":"封面一","source_format":"image","source_ref_indices":[],"file_name":"cover.png","sha256":digest(buffer.get_ref())});
    let result = ok(call(
        &agent,
        "creative_tasks.submit_result",
        submit_input(&task, json!([candidate.clone()]), "image"),
    ));
    let saved = &result["submission"]["candidates"][0];
    assert_eq!(saved["width"], 128);
    assert_eq!(saved["height"], 192);
    assert_eq!(saved["validation"], "decoded");
    let view = ok(call(
        &agent,
        "interactions.get",
        json!({"task_ref":task["task_ref"]}),
    ));
    assert_eq!(view["effect"], "preference_only");
    let preview = &view["image_previews"][0];
    assert_eq!(preview["candidate_id"], saved["candidate_id"]);
    assert_eq!(preview["width"], 128);
    assert_eq!(preview["height"], 192);
    assert_eq!(preview["media_type"], "image/jpeg");
    use base64::Engine;
    let jpeg = base64::engine::general_purpose::STANDARD
        .decode(preview["base64"].as_str().unwrap())
        .unwrap();
    assert!(jpeg.len() <= 256 * 1024);
    let decoded = image::load_from_memory(&jpeg).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (128, 192));
    assert!(
        decoded
            .to_rgb8()
            .get_pixel(0, 0)
            .0
            .iter()
            .all(|channel| *channel >= 250)
    );
    let cached = ok(call(
        &agent,
        "interactions.get",
        json!({"task_ref":task["task_ref"]}),
    ));
    assert_eq!(cached["image_previews"], view["image_previews"]);
    // 命中缩略图后，原图即使大小、格式头和修改时间不变，也必须核验实际字节。
    let image_path = folder.path().join(saved["relative_path"].as_str().unwrap());
    let modified = fs::metadata(&image_path).unwrap().modified().unwrap();
    let mut changed = buffer.get_ref().clone();
    let last = changed.len() - 1;
    changed[last] ^= 1;
    fs::write(&image_path, changed).unwrap();
    fs::File::options()
        .write(true)
        .open(&image_path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(
        call(
            &agent,
            "interactions.get",
            json!({"task_ref":task["task_ref"]})
        )["error"]["code"],
        "hetu.integrity_failure"
    );
    fs::write(&image_path, buffer.get_ref()).unwrap();
    assert_eq!(
        fs::read(folder.path().join(saved["relative_path"].as_str().unwrap())).unwrap(),
        *buffer.get_ref()
    );
    fs::write(inbox.join("bad.png"), b"\x89PNG\r\n\x1a\nnot a real image").unwrap();
    let mut bad = candidate.clone();
    bad["file_name"] = json!("bad.png");
    bad["sha256"] = json!(digest(b"\x89PNG\r\n\x1a\nnot a real image"));
    assert_eq!(
        call(
            &agent,
            "creative_tasks.submit_result",
            submit_input(&task, json!([bad]), "broken-image")
        )["error"]["code"],
        "hetu.unsupported_media"
    );
    assert!(!folder.path().join("packages").exists());
    fs::write(
        folder.path().join(saved["relative_path"].as_str().unwrap()),
        b"modified image",
    )
    .unwrap();
    assert_ne!(
        call(
            &agent,
            "creative_tasks.get",
            json!({"task_ref":task["task_ref"]})
        )["status"],
        "succeeded"
    );
    assert_ne!(
        call(
            &agent,
            "interactions.get",
            json!({"task_ref":task["task_ref"]})
        )["status"],
        "succeeded"
    );
}

#[test]
fn artwork_images_have_a_separate_contract_and_cannot_replace_a_cover() {
    let (folder, author) = workspace();
    let task = prepare(&author, "artwork", json!([]), None);
    assert_eq!(task["request"]["skill_ref"]["name"], "hetu-artwork");
    assert_eq!(
        task["request"]["output_contract"]["artifact_types"],
        json!(["image"])
    );
    let reader = agent(folder.path(), false, &task);
    let inbox = folder.path().join(
        task["request"]["output_contract"]["relative_inbox"]
            .as_str()
            .unwrap(),
    );
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(240, 160)
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    fs::write(inbox.join("location.png"), bytes.get_ref()).unwrap();
    let result = ok(call(
        &reader,
        "creative_tasks.submit_result",
        submit_input(
            &task,
            json!([{"kind":"image","title":"青石渡","source_format":"image","source_ref_indices":[],"file_name":"location.png","sha256":digest(bytes.get_ref())}]),
            "artwork",
        ),
    ));
    let candidate = &result["submission"]["candidates"][0];
    let view = ok(call(
        &reader,
        "interactions.get",
        json!({"task_ref":task["task_ref"]}),
    ));
    assert_eq!(view["image_previews"][0]["width"], 240);
    assert_eq!(view["image_previews"][0]["height"], 160);
    assert_eq!(candidate["validation"], "decoded");
    // 图片候选不能借用封面选用动作，正文与已选封面都保持原样。
    let selected = call(
        &author,
        "covers.select",
        json!({"source":{"kind":"creative_task","reference":{"task_ref":task["task_ref"],"submission_id":result["submission"]["submission_id"],"candidate_id":candidate["candidate_id"]}},"expected_cover":null,"presentation":{"crop_rect":{"x":0,"y":0,"width":1,"height":1},"title_overlay":"","author_overlay":""},"operation_key":"reject-artwork-cover"}),
    );
    assert_eq!(selected["error"]["code"], "forbidden");
    assert!(
        !folder
            .path()
            .join("packages/visual-prompt/covers/cover.json")
            .exists()
    );
    assert!(
        ok(call(&author, "documents.list", json!({})))["documents"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let (_, project) = project();
    assert_ne!(
        call(
            &project,
            "creative_tasks.preview_prompt",
            json!({"scope_ref":{"kind":project.scope_kind(),"id":project.scope()},"task_kind":"artwork","brief":"仅正式作品可创建素材图任务","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN","candidate_limit":1})
        )["status"],
        "succeeded"
    );
}

#[test]
fn workspace_agent_can_prepare_only_image_reference_tasks_without_author_powers() {
    let (folder, author) = workspace();
    let entry = Kernel::open(json!({"workspace_path":folder.path(),"mode":"agent"})).unwrap();
    for kind in ["cover", "artwork"] {
        let input = json!({"scope_ref":{"kind":"workspace","id":author.scope()},"task_kind":kind,"brief":"仅准备图片参考，不外发或更改作品。","input_refs":[],"client_adapter":"codex","language_tag":"zh-CN","candidate_limit":1});
        let preview = ok(call(&entry, "image_tasks.preview_prompt", input.clone()));
        let mut prepare = preview["prepare_input"].clone();
        prepare["operation_key"] = json!(format!("machine-{kind}"));
        let saved = ok(call(&entry, "image_tasks.prepare", prepare.clone()));
        assert_eq!(
            ok(call(&entry, "image_tasks.prepare", prepare.clone())),
            saved
        );
        assert_eq!(saved["request"]["task_kind"], kind);
        assert_eq!(
            saved["request"]["output_contract"]["artifact_types"],
            json!(["image"])
        );
        let task = agent(folder.path(), false, &saved);
        assert_eq!(
            get(&task, &saved)["request_sha256"],
            saved["request_sha256"]
        );
        assert_eq!(
            call(&entry, "creative_tasks.prepare", prepare)["error"]["code"],
            "forbidden"
        );
        assert_eq!(
            call(
                &task,
                "model_tasks.approve",
                json!({"task_ref":saved["task_ref"],"plan_id":"model_11111111-1111-4111-8111-111111111111","plan_sha256":"0".repeat(64),"provider_billing_accepted":true,"operation_key":"no-approval"})
            )["error"]["code"],
            "forbidden"
        );
        let mut text_task = input.clone();
        text_task["task_kind"] = json!("chapter_draft");
        assert_eq!(
            call(&entry, "image_tasks.preview_prompt", text_task)["error"]["code"],
            "invalid_input"
        );
        let mut edit = input.clone();
        edit["edit_scope"] = json!({});
        assert_eq!(
            call(&entry, "image_tasks.preview_prompt", edit)["error"]["code"],
            "invalid_input"
        );
        let mut other = input;
        other["scope_ref"]["id"] = json!("workspace_11111111-1111-4111-8111-111111111111");
        assert_ne!(
            call(&entry, "image_tasks.preview_prompt", other)["status"],
            "succeeded"
        );
    }
    assert!(
        ok(call(&author, "documents.list", json!({})))["documents"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn insertion_permissions_reject_overlaps_and_context_does_not_grant_edit_rights() {
    let (folder, k) = workspace();
    let original = "桥头。\r\n🌿不改对白。";
    let doc = ok(call(
        &k,
        "documents.create",
        json!({"kind":"novel_chapter","title":"第一章","source_format":"markdown","content":original,"operation_key":"source"}),
    ));
    let other = ok(call(
        &k,
        "documents.create",
        json!({"kind":"novel_chapter","title":"背景章","source_format":"markdown","content":"仅供参考。","operation_key":"context"}),
    ));
    let refs = json!([{"kind":"document","document_id":doc["document"]["document_id"],"revision_id":doc["revision"]["revision_id"]},{"kind":"document","document_id":other["document"]["document_id"],"revision_id":other["revision"]["revision_id"]}]);
    let point = original.len();
    let task = prepare(
        &k,
        "revision",
        refs,
        Some(
            json!({"document_id":doc["document"]["document_id"],"revision_id":doc["revision"]["revision_id"],"ranges":[{"byte_start":point,"byte_end":point,"quote":""}]}),
        ),
    );
    assert_eq!(task["observation"], get(&k, &task)["observation"]);
    let a = agent(folder.path(), false, &task);
    let patch =
        json!({"byte_start":point,"byte_end":point,"quote":"","replacement":"\r\n只在章末添加。"});
    let candidate = json!({"kind":"text","title":"续写参考","source_format":"markdown","source_ref_indices":[0,1],"patches":[patch.clone()]});
    ok(call(
        &a,
        "creative_tasks.submit_result",
        submit_input(&task, json!([candidate.clone()]), "append"),
    ));
    assert_eq!(
        get(&a, &task)["submission"]["candidates"][0]["content"],
        format!("{original}\r\n只在章末添加。")
    );
    let mut duplicate = candidate.clone();
    duplicate["patches"] = json!([patch.clone(), patch]);
    assert_eq!(
        call(
            &a,
            "creative_tasks.submit_result",
            submit_input(&task, json!([duplicate]), "overlap")
        )["error"]["code"],
        "invalid_input"
    );
    let mut nul = candidate;
    nul["patches"][0]["replacement"] = json!("\0");
    assert_ne!(
        call(
            &a,
            "creative_tasks.submit_result",
            submit_input(&task, json!([nul]), "nul")
        )["status"],
        "succeeded"
    );
    assert_eq!(
        call(
            &a,
            "documents.save",
            json!({"document_id":other["document"]["document_id"],"base_revision_id":other["revision"]["revision_id"],"source_format":"markdown","content":"越权修改","operation_key":"edit-context"})
        )["error"]["code"],
        "forbidden"
    );
    assert_eq!(
        ok(call(
            &k,
            "documents.get",
            json!({"document_id":other["document"]["document_id"]})
        ))["content"],
        "仅供参考。"
    );
}

#[test]
fn image_subjects_are_fixed_sources_not_title_guesses_or_edit_permissions() {
    let (folder, author) = workspace();
    let character = "character_11111111-1111-4111-8111-111111111111";
    let bible = ok(call(&author, "blueprints.get", json!({})));
    let saved = ok(call(
        &author,
        "blueprints.save",
        json!({"expected":expected(&bible),"typed_changes":[{"type":"upsert_character","entity":{"character_id":character,"name":"林舟","aliases":[],"description":"渡口船工","traits":[],"facts":[],"archived":false}}],"operation_key":"image-character"}),
    ));
    let revision = saved["revision"].clone();
    let task = prepare(
        &author,
        "artwork",
        json!([{"kind":"blueprint","revision":revision}]),
        None,
    );
    let reader = agent(folder.path(), false, &task);
    let inbox = folder.path().join(
        task["request"]["output_contract"]["relative_inbox"]
            .as_str()
            .unwrap(),
    );
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(120, 180)
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    fs::write(inbox.join("portrait.png"), bytes.get_ref()).unwrap();
    let candidate = json!({"kind":"image","title":"不是用来匹配姓名的标题","source_format":"image","source_ref_indices":[0],"file_name":"portrait.png","sha256":digest(bytes.get_ref()),"image_category":"character","image_view":"front","subject_refs":[{"kind":"entity","entity_ref":character,"blueprint_revision":revision}]});
    let result = ok(call(
        &reader,
        "creative_tasks.submit_result",
        submit_input(&task, json!([candidate]), "linked-image"),
    ));
    assert_eq!(
        result["submission"]["candidates"][0]["image_category"],
        "character"
    );
    assert_eq!(
        result["submission"]["candidates"][0]["subject_refs"],
        candidate["subject_refs"]
    );
    assert_eq!(result["submission"]["candidates"][0]["image_view"], "front");
    for (field, value) in [
        ("image_category", json!("imaginary")),
        ("image_view", json!("imaginary")),
        (
            "subject_refs",
            json!([{"kind":"entity","entity_ref":"character_22222222-2222-4222-8222-222222222222","blueprint_revision":revision}]),
        ),
    ] {
        let mut invalid = candidate.clone();
        invalid[field] = value;
        assert_ne!(
            call(
                &reader,
                "creative_tasks.submit_result",
                submit_input(&task, json!([invalid]), &format!("invalid-{field}"))
            )["status"],
            "succeeded"
        );
    }
    let mut group = candidate.clone();
    group["subject_refs"].as_array_mut().unwrap().push(json!({"kind":"entity","entity_ref":"character_22222222-2222-4222-8222-222222222222","blueprint_revision":revision}));
    assert_eq!(
        call(
            &reader,
            "creative_tasks.submit_result",
            submit_input(&task, json!([group]), "multiple-people")
        )["error"]["code"],
        "invalid_input"
    );
    let mut missing = candidate.clone();
    missing["subject_refs"] = json!([]);
    assert_eq!(
        call(
            &reader,
            "creative_tasks.submit_result",
            submit_input(&task, json!([missing]), "missing-person")
        )["error"]["code"],
        "invalid_input"
    );
    let mut illustration = candidate.clone();
    illustration["image_category"] = json!("illustration");
    assert_eq!(
        call(
            &reader,
            "creative_tasks.submit_result",
            submit_input(&task, json!([illustration]), "illustration-not-portrait")
        )["error"]["code"],
        "invalid_input"
    );
    let mut outside = candidate.clone();
    outside["source_ref_indices"] = json!([]);
    assert_eq!(
        call(
            &reader,
            "creative_tasks.submit_result",
            submit_input(&task, json!([outside]), "unbound-subject")
        )["error"]["code"],
        "hetu.invalid_source_ref"
    );
    // 下一批可复用旧图而不改旧批次，未带新字段的历史候选继续有效。
    let mut old = candidate.clone();
    old.as_object_mut().unwrap().remove("image_category");
    old.as_object_mut().unwrap().remove("subject_refs");
    old.as_object_mut().unwrap().remove("image_view");
    ok(call(
        &reader,
        "creative_tasks.submit_result",
        submit_input(&task, json!([old]), "legacy-image"),
    ));
    let historical = ok(call(
        &reader,
        "interactions.get",
        json!({"task_ref":task["task_ref"],"submission_id":result["submission"]["submission_id"]}),
    ));
    assert_eq!(
        historical["submission"]["candidates"][0]["subject_refs"],
        candidate["subject_refs"]
    );
    assert_eq!(
        historical["submission"]["candidates"][0]["image_view"],
        "front"
    );
    let text_task = prepare(&author, "chapter_draft", json!([]), None);
    let mut text = text_candidate("text", "一段原文");
    text["image_category"] = json!("illustration");
    assert_eq!(
        call(
            &author,
            "creative_tasks.submit_result",
            submit_input(&text_task, json!([text]), "text-not-image")
        )["error"]["code"],
        "invalid_input"
    );
    assert!(
        ok(call(&author, "documents.list", json!({})))["documents"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}
