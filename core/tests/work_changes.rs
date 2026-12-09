use base64::{Engine, engine::general_purpose::STANDARD};
use hetu_core::{Kernel, execution::WorkspaceExecution, local_settings::LocalSettings};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn request(action: &str, input: Value) -> Value {
    json!({"action":format!("hetu.{action}"),"contract_revision":"1","input":input})
}

fn ok(result: Value) -> Value {
    assert_eq!(result["status"], "succeeded", "{result}");
    result["data"].clone()
}

fn call(kernel: &Kernel, action: &str, input: Value) -> Value {
    kernel.request(request(action, input))
}

fn open(root: &std::path::Path) -> Kernel {
    Kernel::open(json!({"mode":"author","workspace_path":root})).unwrap()
}

fn setup() -> (tempfile::TempDir, Kernel, Value) {
    let root = tempfile::tempdir().unwrap();
    let kernel = Kernel::open(json!({
        "mode":"author","workspace_path":root.path(),
        "create":{"title":"同一变更","locale":"zh-CN","operation_key":"initialize"}
    }))
    .unwrap();
    let work = ok(call(&kernel, "works.list", json!({})))["works"][0]["work_ref"].clone();
    (root, kernel, work)
}

fn document(kernel: &Kernel, title: &str, content: &str) -> Value {
    ok(call(
        kernel,
        "documents.create",
        json!({
            "kind":"novel_chapter","title":title,"source_format":"markdown",
            "content":content,"operation_key":title
        }),
    ))
}

fn reference(document: &Value) -> Value {
    json!({
        "document_id":document["revision"]["document_id"],
        "revision_id":document["revision"]["revision_id"],
        "sha256":document["revision"]["sha256"]
    })
}

fn read(kernel: &Kernel, reference: &Value, fixed: bool) -> Value {
    let mut input = json!({"document_id":reference["document_id"]});
    if fixed {
        input["revision_id"] = reference["revision_id"].clone();
    }
    ok(call(kernel, "documents.get", input))
}

fn save_newer(kernel: &Kernel, document: &Value, key: &str) {
    ok(call(
        kernel,
        "documents.save",
        json!({
            "document_id":document["document_id"],
            "base_revision_id":document["revision_id"],
            "source_format":"markdown","content":"作者的新修订","operation_key":key
        }),
    ));
}

fn canon(kernel: &Kernel, work: &Value) -> Value {
    ok(call(kernel, "blueprints.get", json!({"work_ref":work})))
}

fn rule(rationale: &str, revision: u64) -> Value {
    json!({"type":"upsert_rule","entity":{
        "rule_id":"rule_11111111-1111-4111-8111-111111111111",
        "revision":revision,"type":"advisory",
        "scope":{"packages":["novel"],"document_ids":[],"entity_refs":[]},
        "severity":"error","parameters":{"text":"核对角色动机"},
        "rationale":rationale,"exception_policy":"author_review"
    }})
}

fn transform_input(kernel: &Kernel, work: &Value, documents: &[&Value], source: &str) -> Value {
    let ids: Vec<_> = documents.iter().map(|item| &item["document_id"]).collect();
    let baseline = ok(call(
        kernel,
        "work_changes.baseline",
        json!({
            "work_ref":work,"selection":{"document_ids":ids}
        }),
    ));
    json!({
        "work_ref":work,"baseline":baseline["baseline"],
        "method":{"runtime":"rhai-1.27.0/1","source":source},"parameters":{}
    })
}

#[test]
fn selected_resource_text_and_registered_usage_drive_a_revision_checked_transform() {
    let (_root, kernel, work) = setup();
    let target = reference(&document(&kernel, "第一章", "🌿旧灯"));
    let outside = reference(&document(&kernel, "未选章节", "别处"));
    let mut resource_input = json!({
        "work_ref":work,"title":"年代考据","category":"research","body":"纸灯笼",
        "tags":[],"project_id":null,"entity_refs":[],"source_notes":"","operation_key":"research"
    });
    let resource = ok(call(&kernel, "resources.create", resource_input.clone()));
    let resource_id = &resource["resource"]["resource_id"];
    let resource_ref = json!({
        "resource_id":resource_id,"revision":resource["resource"]["revision"],"sha256":resource["sha256"]
    });
    let usage_input = |document: &Value, quote: &str, start: usize| {
        json!({
            "resource_ref":resource_ref,
            "target_ref":{"document_id":document["document_id"],"revision_id":document["revision_id"],
                "byte_start":start,"byte_end":start+quote.len(),"quote":quote},
            "role":"年代考据","archived":false,"operation_key":document["document_id"]
        })
    };
    let registered = usage_input(&target, "旧灯", 4);
    ok(call(
        &kernel,
        "resource_usages.save",
        usage_input(&outside, "别处", 0),
    ));
    let selection = json!({
        "document_ids":[target["document_id"]],"resource_ids":[resource_id],"include_source_details":true
    });
    let baseline = || {
        ok(call(
            &kernel,
            "work_changes.baseline",
            json!({"work_ref":work,"selection":selection}),
        ))
    };
    let earlier = baseline();
    assert_eq!(earlier["references"]["resource_usages"], json!([]));
    let saved = ok(call(&kernel, "resource_usages.save", registered.clone()));
    let current = baseline();
    assert_ne!(earlier["baseline"], current["baseline"]);
    assert_eq!(current["coverage"]["resource_usage_count"], 1);
    assert_eq!(
        current["references"]["resource_usages"][0]["sha256"],
        saved["sha256"]
    );
    let trial = |snapshot: &Value| {
        json!({"work_ref":work,"baseline":snapshot["baseline"],
            "method":{"runtime":"rhai-1.27.0/1","source":r#"
                if state.resource_usages.len() != 1 || state.resource_usages[0].stale_document { throw "missing usage"; }
                let target = state.resource_usages[0].target_ref;
                #{documents: [#{document_ref: state.documents[0].document_ref, patches: [#{
                    byte_start: target.byte_start, byte_end: target.byte_end, quote: target.quote,
                    replacement: state.resource_details[0].body
                }]}]}
            "#},"parameters":{}})
    };
    assert_eq!(
        call(&kernel, "work_changes.transform", trial(&earlier))["error"]["code"],
        "revision_conflict"
    );
    let result = ok(call(&kernel, "work_changes.transform", trial(&current)));
    assert_eq!(result["execution"]["source_details"], true);
    assert_eq!(
        result["preview"]["documents"][0]["patches"][0]["replacement"],
        "纸灯笼"
    );
    let mut apply = result["change_input"].clone();
    apply["preview_sha256"] = result["preview"]["preview_sha256"].clone();
    apply["operation_key"] = json!("apply-from-source");

    let mut archive = registered;
    archive["usage_id"] = saved["usage"]["usage_id"].clone();
    archive["expected"] = json!({"revision":saved["usage"]["revision"],"sha256":saved["sha256"]});
    archive["archived"] = json!(true);
    archive["operation_key"] = json!("archive-usage");
    ok(call(&kernel, "resource_usages.save", archive));
    assert_eq!(
        call(&kernel, "work_changes.apply", apply)["error"]["code"],
        "revision_conflict"
    );
    assert_eq!(read(&kernel, &target, false)["content"], "🌿旧灯");

    let after_archive = baseline();
    resource_input["body"] = json!("灯".repeat(90_000));
    resource_input["resource_id"] = resource_id.clone();
    resource_input["expected"] =
        json!({"revision":resource_ref["revision"],"sha256":resource_ref["sha256"]});
    resource_input["operation_key"] = json!("larger-resource");
    ok(call(&kernel, "resources.update", resource_input));
    assert_eq!(
        call(&kernel, "work_changes.transform", trial(&after_archive))["error"]["code"],
        "revision_conflict"
    );
    assert_eq!(
        call(&kernel, "work_changes.transform", trial(&baseline()))["error"]["code"],
        "hetu.budget_exceeded"
    );
    let foreign = ok(call(
        &kernel,
        "video.projects.create",
        json!({
            "title":"同根另一作品","brief":"","language_tag":"zh-CN","operation_key":"sibling"
        }),
    ));
    assert_eq!(
        call(
            &kernel,
            "work_changes.baseline",
            json!({
                "work_ref":foreign["work_ref"],"selection":{"resource_ids":[resource_id],"include_source_details":true}
            })
        )["error"]["code"],
        "forbidden"
    );
}

#[test]
fn grouped_resource_usages_follow_the_saved_text_and_undo_atomically() {
    let (root, kernel, work) = setup();
    let original = "旧🌿线索";
    let document = reference(&document(&kernel, "渡口", original));
    let resource = ok(call(&kernel, "resources.create", json!({
        "work_ref":work,"title":"渡口照片","category":"research","body":"渡口原址","tags":[],
        "project_id":null,"entity_refs":[],"source_notes":"","operation_key":"resource"
    })));
    let resource_id = &resource["resource"]["resource_id"];
    let resource_ref = json!({"resource_id":resource_id,
        "revision":resource["resource"]["revision"],"sha256":resource["sha256"]});
    let old_usage = ok(call(&kernel, "resource_usages.save", json!({
        "resource_ref":resource_ref,"target_ref":{
            "document_id":document["document_id"],"revision_id":document["revision_id"],
            "byte_start":"旧🌿".len(),"byte_end":original.len(),"quote":"线索"
        },"role":"原依据","archived":false,"operation_key":"old-use"
    })));
    let usage_id = &old_usage["usage"]["usage_id"];
    let archived_usage = ok(call(&kernel, "resource_usages.save", json!({
        "resource_ref":resource_ref,"target_ref":old_usage["usage"]["target_ref"],
        "role":"归档示例","archived":true,"operation_key":"archived-use"
    })));
    let archived_id = &archived_usage["usage"]["usage_id"];
    let selection = json!({"resource_ids":[resource_id],"document_ids":[document["document_id"]],
        "resource_usage_ids":[usage_id,archived_id]});
    let get_baseline = |selection: &Value| call(&kernel, "work_changes.baseline",
        json!({"work_ref":work,"selection":selection}));
    let baseline = ok(get_baseline(&selection));
    assert_eq!(baseline["coverage"]["resource_usage_count"], 2);
    assert_eq!(baseline["references"]["resource_usages"][1]["usage_id"], *archived_id);
    let mut out_of_scope = selection.clone();
    out_of_scope["resource_ids"] = json!([]);
    assert_eq!(get_baseline(&out_of_scope)["error"]["code"], "forbidden");
    let method = r#"
        let document = state.documents[0];
        let source = state.resources[0];
        let usage = state.resource_usages[0];
        let archived = state.resource_usages[1];
        if !archived.archived { throw "须读到已选归档用法"; }
        let resource_ref = #{resource_id:source.resource_id, revision:source.revision, sha256:source.sha256};
        let result = "新增🍀线索";
        let target = #{document_id: document.document_ref.document_id, result_sha256: sha256(result),
            byte_start: utf8_len("新增🍀"), byte_end: utf8_len(result), quote:"线索"};
        #{
            documents: [#{document_ref:document.document_ref, patches:[#{
                byte_start:0, byte_end:utf8_len(document.content), quote:document.content, replacement:result
            }]}],
            resource_usages: [
                #{usage_id:usage.usage_ref.usage_id,
                  expected:#{revision:usage.usage_ref.revision, sha256:usage.usage_ref.sha256},
                  resource_ref:resource_ref, target_ref:target, role:"新依据", archived:false},
                #{resource_ref:resource_ref, target_ref:target, role:"新增交叉核对", archived:false}
            ]
        }
    "#;
    let trial = json!({"work_ref":work,"baseline":baseline["baseline"],
        "method":{"runtime":"rhai-1.27.0/1","source":method},"parameters":{}});
    let result = ok(call(&kernel, "work_changes.transform", trial.clone()));
    assert_eq!(result["preview"]["resource_usages"][0]["before"]["role"], "原依据");
    assert_eq!(result["preview"]["resource_usages"][0]["after"]["resource_title"], "渡口照片");
    assert_eq!(result["preview"]["resource_usages"][0]["after"]["target_ref"]["byte_start"], "新增🍀".len());
    assert_eq!(result["preview"]["resource_usages"][1]["before"], Value::Null);
    let mut forged = result["change_input"].clone();
    forged["resource_usages"][0]["target_ref"]["byte_start"] = json!(1);
    assert_eq!(call(&kernel, "work_changes.preview", forged)["error"]["code"], "hetu.invalid_source_ref");
    let mut wrong_result = result["change_input"].clone();
    wrong_result["resource_usages"][0]["target_ref"]["result_sha256"] = json!("0".repeat(64));
    assert_eq!(call(&kernel, "work_changes.preview", wrong_result)["error"]["code"], "revision_conflict");
    let mut extra = trial.clone();
    extra["method"]["source"] = json!(format!("{}",
        method.replace("resource_id:source.resource_id", "resource_id:\"resource_11111111-1111-4111-8111-111111111111\"")));
    assert_eq!(call(&kernel, "work_changes.transform", extra)["error"]["code"], "forbidden");
    let commit = apply_input(&kernel, result["change_input"].clone(), "update-and-link");
    let applied = ok(call(&kernel, "work_changes.apply", commit.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.apply", commit)), applied);
    let after = &applied["change"]["documents"][0]["after"];
    assert_eq!(read(&kernel, &document, false)["content"], "新增🍀线索");
    assert_eq!(call(&kernel, "work_changes.transform", trial)["error"]["code"], "revision_conflict");
    let list = |kernel: &Kernel| ok(call(kernel, "resource_usages.list", json!({"resource_id":resource_id})));
    let records = list(&kernel);
    let usages = records["usages"].as_array().unwrap();
    assert_eq!(usages.iter().filter(|row| row["usage"]["target_ref"]["revision_id"] == after["revision_id"]).count(), 2);
    drop(kernel);
    let kernel = open(root.path());
    let review = ok(call(&kernel, "work_changes.review", json!({"work_ref":work,"change_ref":applied["change_ref"]})));
    assert_eq!(review["resource_usages"][0]["after"]["target_ref"]["revision_id"], after["revision_id"]);
    let undo = json!({"work_ref":work,"change_ref":applied["change_ref"],"operation_key":"undo-resource-links"});
    let restore = ok(call(&kernel, "work_changes.restore", undo.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.restore", undo)), restore);
    let current = read(&kernel, &document, false);
    assert_eq!(current["content"], original);
    let records = list(&kernel);
    let usages = records["usages"].as_array().unwrap();
    let restored = usages.iter().find(|row| row["usage"]["usage_id"] == *usage_id).unwrap();
    assert_eq!(restored["usage"]["role"], "原依据");
    assert_eq!(restored["usage"]["target_ref"]["revision_id"], current["revision"]["revision_id"]);
    let added_id = &applied["change"]["resource_usages"][1]["after"]["usage_id"];
    let added = usages.iter().find(|row| row["usage"]["usage_id"] == *added_id).unwrap();
    assert_eq!(added["usage"]["archived"], true);
    let mut edit = usage_fields_for_test(restored);
    edit["role"] = json!("后来改动");
    ok(call(&kernel, "resource_usages.save", edit));
    assert_eq!(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":restore["change_ref"],"operation_key":"redo"
    }))["error"]["code"], "revision_conflict");
    assert_eq!(read(&kernel, &document, false), current);
}

fn usage_fields_for_test(row: &Value) -> Value {
    let usage = &row["usage"];
    json!({"usage_id":usage["usage_id"], "expected":{"revision":usage["revision"],"sha256":row["sha256"]},
        "resource_ref":usage["resource_ref"], "target_ref":usage["target_ref"], "role":usage["role"],
        "archived":usage["archived"], "operation_key":"edit-usage"})
}

#[test]
fn grouped_resource_records_and_usages_follow_actual_revisions_through_undo_and_redo() {
    let (root, kernel, work) = setup();
    let document = reference(&document(&kernel, "灯塔", "旧线索"));
    let content = |title: &str, body: &str| json!({
        "title":title,"category":"research","body":body,"tags":[],
        "project_id":null,"entity_refs":[],"source_notes":"实地记录"
    });
    let new_resource = |title: &str, body: &str| {
        let mut input = content(title, body);
        input["operation_key"] = json!(title);
        input["work_ref"] = work.clone();
        let saved = ok(call(&kernel, "resources.create", input));
        json!({"resource_id":saved["resource"]["resource_id"],"revision":1,"sha256":saved["sha256"]})
    };
    let original = new_resource("灯塔记录", "旧地点");
    let unused = new_resource("失效记录", "远处码头");
    let source = json!({
        "document_id":document["document_id"],"revision_id":document["revision_id"],
        "byte_start":0,"byte_end":"旧线索".len(),"quote":"旧线索"
    });
    let usage = ok(call(&kernel, "resource_usages.save", json!({
        "resource_ref":original,"target_ref":source,"role":"原依据","archived":false,
        "operation_key":"initial-usage"
    })));
    let baseline = ok(call(&kernel, "work_changes.baseline", json!({"work_ref":work,"selection":{
        "document_ids":[document["document_id"]],"resource_ids":[original["resource_id"],unused["resource_id"]],
        "resource_usage_ids":[usage["usage"]["usage_id"]]
    }})));
    let method = r#"
        let doc = state.documents[0];
        let usage = state.resource_usages[0].usage_ref;
        let created = #{title:"新增记录", category:"research", body:"联络人", tags:["待核对"],
            project_id:(), entity_refs:[], source_notes:"访谈"};
        let updated = #{title:"灯塔记录", category:"research", body:"新地点", tags:[],
            project_id:(), entity_refs:[], source_notes:"实地记录"};
        let target = #{document_id:doc.document_ref.document_id, result_sha256:sha256("新线索"),
            byte_start:0, byte_end:utf8_len("新线索"), quote:"新线索"};
        #{documents:[#{document_ref:doc.document_ref, patches:[
            #{byte_start:0, byte_end:utf8_len(doc.content), quote:doc.content, replacement:"新线索"}
        ]}], resource_changes:[
            #{key:"create",content:created},
            #{key:"update",resource_ref:parameters.original,content:updated},
            #{key:"archive",resource_ref:parameters.unused,archive:true}
        ], resource_usages:[
            #{usage_id:usage.usage_id,expected:#{revision:usage.revision,sha256:usage.sha256},
              resource_ref:#{result_key:"update"},target_ref:target,role:"新依据",archived:false},
            #{resource_ref:#{result_key:"create"},target_ref:target,role:"访谈依据",archived:false}
        ]}
    "#;
    let trial = json!({"work_ref":work,"baseline":baseline["baseline"],
        "method":{"runtime":"rhai-1.27.0/1","source":method},
        "parameters":{"original":original,"unused":unused}});
    let result = ok(call(&kernel, "work_changes.transform", trial.clone()));
    assert_eq!(result["preview"]["resource_changes"][0]["before"], Value::Null);
    assert_eq!(result["preview"]["resource_changes"][1]["before"]["content"]["body"], "旧地点");
    assert_eq!(result["preview"]["resource_changes"][2]["after"]["state"], "archived");
    let sibling = ok(call(&kernel, "drama.projects.create", json!({
        "title":"另一作品","mode":"original","operation_key":"other-work"
    })));
    let foreign = json!({"workspace_id":work["workspace_id"],"kind":"drama","object_id":sibling["project"]["project_id"]});
    let archive_only = json!({"work_ref":work,"documents":[],
        "resource_changes":[{"key":"archive","resource_ref":unused,"archive":true}]});
    let mut wrong_work = archive_only.clone();
    wrong_work["work_ref"] = foreign;
    assert_eq!(call(&kernel, "work_changes.preview", wrong_work)["error"]["code"], "forbidden");
    for rejected_key in ["missing", "archive"] {
        let mut invalid_trial = trial.clone();
        invalid_trial["method"]["source"] = json!(method.replace("result_key:\"create\"", &format!("result_key:\"{rejected_key}\"")));
        assert_eq!(call(&kernel, "work_changes.transform", invalid_trial)["error"]["code"], "invalid_input");
        let mut invalid_change = result["change_input"].clone();
        invalid_change["resource_usages"][1]["resource_ref"]["result_key"] = json!(rejected_key);
        assert_eq!(call(&kernel, "work_changes.preview", invalid_change)["error"]["code"], "invalid_input");
    }

    let input = apply_input(&kernel, result["change_input"].clone(), "save-records-and-text");
    let applied = ok(call(&kernel, "work_changes.apply", input.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.apply", input)), applied);
    assert_eq!(call(&kernel, "work_changes.transform", trial)["error"]["code"], "revision_conflict");
    assert_eq!(call(&kernel, "work_changes.preview", archive_only)["error"]["code"], "revision_conflict");
    let created = &applied["change"]["resource_changes"][0]["after"];
    let history = |kernel: &Kernel, change: &Value| ok(call(kernel, "work_changes.review",
        json!({"work_ref":work,"change_ref":change["change_ref"]})));
    let get = |kernel: &Kernel, reference: &Value| ok(call(kernel, "resources.get",
        json!({"resource_id":reference["resource_id"]})));
    drop(kernel);
    let kernel = open(root.path());
    let saved = history(&kernel, &applied);
    assert_eq!(saved["resource_changes"][0]["after"]["resource_ref"], *created);
    assert_eq!(saved["resource_changes"][0]["after"]["content"]["body"], get(&kernel, created)["resource"]["body"]);
    assert_eq!(saved["resource_changes"][1]["after"]["content"]["body"], "新地点");
    assert_eq!(saved["resource_usages"][0]["after"]["resource_ref"], saved["resource_changes"][1]["after"]["resource_ref"]);
    assert_eq!(saved["resource_usages"][1]["after"]["resource_ref"], *created);
    assert_eq!(saved["resource_usages"][1]["after"]["target_ref"]["revision_id"], applied["change"]["documents"][0]["after"]["revision_id"]);

    let extra = ok(call(&kernel, "resource_usages.save", json!({
        "resource_ref":created,"target_ref":source,"role":"独立用法","archived":false,
        "operation_key":"external-usage"
    })));
    let undo = json!({"work_ref":work,"change_ref":applied["change_ref"],"operation_key":"undo-records-and-text"});
    let preview = json!({"work_ref":work,"change_ref":applied["change_ref"]});
    assert_eq!(call(&kernel, "work_changes.restore_preview", preview.clone())["error"]["code"], "revision_conflict");
    assert_eq!(read(&kernel, &document, false)["content"], "新线索");
    assert_eq!(get(&kernel, created)["resource"]["state"], "draft");
    let mut archive_extra = usage_fields_for_test(&extra);
    archive_extra["archived"] = json!(true);
    ok(call(&kernel, "resource_usages.save", archive_extra));
    assert_eq!(ok(call(&kernel, "work_changes.restore_preview", preview))["resource_count"], 3);
    let restored = ok(call(&kernel, "work_changes.restore", undo.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.restore", undo)), restored);
    let restored_view = history(&kernel, &restored);
    assert_eq!(read(&kernel, &document, false)["content"], "旧线索");
    assert_eq!(get(&kernel, created)["resource"]["state"], "archived");
    assert_eq!(get(&kernel, &unused)["resource"]["state"], "draft");
    assert_eq!(restored_view["resource_changes"][1]["after"]["content"]["body"], "旧地点");
    assert_eq!(restored_view["resource_usages"][0]["after"]["resource_ref"], restored_view["resource_changes"][1]["after"]["resource_ref"]);
    assert_eq!(restored_view["resource_usages"][1]["after"]["archived"], true);

    let redone = ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":restored["change_ref"],"operation_key":"redo-records-and-text"
    })));
    let redone_view = history(&kernel, &redone);
    assert_eq!(get(&kernel, created)["resource"]["state"], "draft");
    assert_eq!(get(&kernel, &unused)["resource"]["state"], "archived");
    assert_eq!(redone_view["resource_usages"][1]["after"]["resource_ref"], redone_view["resource_changes"][0]["after"]["resource_ref"]);
    assert_eq!(redone_view["resource_usages"][1]["after"]["archived"], false);
    assert_eq!(read(&kernel, &document, false)["content"], "新线索");
    let current = get(&kernel, &unused);
    let restore_input = json!({"work_ref":work,"change_ref":redone["change_ref"]});
    ok(call(&kernel, "work_changes.restore_preview", restore_input.clone()));
    let mut later_edit = content("失效记录", "作者后来补充");
    later_edit["resource_id"] = unused["resource_id"].clone();
    later_edit["expected"] = json!({"revision":current["resource"]["revision"],"sha256":current["sha256"]});
    later_edit["operation_key"] = json!("later-resource-edit");
    ok(call(&kernel, "resources.update", later_edit));
    let mut rejected_restore = restore_input;
    rejected_restore["operation_key"] = json!("reject-obsolete-restore");
    assert_eq!(call(&kernel, "work_changes.restore", rejected_restore)["error"]["code"], "revision_conflict");
    assert_eq!(read(&kernel, &document, false)["content"], "新线索");
    assert_eq!(get(&kernel, &unused)["resource"]["body"], "作者后来补充");
}

#[test]
fn retained_plugin_results_are_selected_fixed_and_replayed() {
    let (root, kernel, work) = setup();
    let first = reference(&document(&kernel, "车站", "旧线索"));
    let owner = "org.hetu.work-transform-test";
    let save = |title: &str, note: &str, previous: Option<&Value>, key: &str| {
        let mut input = json!({"work_ref":work,"kind":"notes","title":title,"schema_version":"1",
            "content":{"note":note},"expected_revision":0,"expected_sha256":"","operation_key":key,
            "source_refs":[{"kind":"document","work_ref":work,"document_id":first["document_id"],
                "revision_id":first["revision_id"],"sha256":first["sha256"]}]});
        if let Some(previous) = previous {
            input["object_id"] = previous["object"]["object_id"].clone();
            input["expected_revision"] = previous["object"]["revision"].clone();
            input["expected_sha256"] = previous["sha256"].clone();
        }
        ok(kernel.open_plugin_request(json!({
            "context":{"plugin_id":owner,"package_sha256":"a".repeat(64),"work_ref":work,
                "types":[{"kind":"notes","schema_version":"1","schema":{"type":"object"}}]},
            "request":request("extensions.objects.save", input)
        })))
    };
    let source = save("人物工坊采用依据", "新线索", None, "plugin-source");
    save("另一份资料", "不在选择范围", None, "unselected-plugin-source");
    let selected = json!({"owner_plugin_id":owner,"object_id":source["object"]["object_id"]});
    let input = json!({"work_ref":work,"selection":{
        "document_ids":[first["document_id"]],"plugin_objects":[selected]
    }});
    let baseline = ok(call(&kernel, "work_changes.baseline", input.clone()));
    assert_eq!(baseline["coverage"]["plugin_object_count"], 1);
    assert_eq!(baseline["references"]["plugin_objects"][0]["sha256"], source["sha256"]);
    let mut wrong_owner = input.clone();
    wrong_owner["selection"]["plugin_objects"][0]["owner_plugin_id"] = json!("org.hetu.other");
    assert_eq!(call(&kernel, "work_changes.baseline", wrong_owner)["error"]["code"], "not_found");
    let sibling = ok(call(&kernel, "drama.projects.create",
        json!({"title":"另一作品","mode":"original","operation_key":"other-project"})));
    let foreign = json!({"workspace_id":work["workspace_id"],"kind":"drama","object_id":sibling["project"]["project_id"]});
    assert_eq!(call(&kernel, "work_changes.baseline", json!({"work_ref":foreign,
        "selection":{"plugin_objects":[selected]}}))["error"]["code"], "not_found");
    let trial = json!({"work_ref":work,"baseline":baseline["baseline"],"parameters":{},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let original = state.documents[0];
            let source = state.plugin_objects[0];
            if state.plugin_objects.len() != 1 { throw "选定范围不符"; }
            if source.source_refs[0].sha256 != original.document_ref.sha256 { throw "依据已过期"; }
            #{documents: [#{document_ref: original.document_ref, patches: [#{
                byte_start: 0, byte_end: utf8_len(original.content), quote: original.content,
                replacement: source.content.note
            }]}]}
        "#}});
    let result = ok(call(&kernel, "work_changes.transform", trial.clone()));
    assert_eq!(result["preview"]["documents"][0]["patches"][0]["replacement"], "新线索");
    let method = ok(call(&kernel, "work_changes.methods.save", json!({
        "transform":trial,"title":"按人物依据更新线索",
        "preview_sha256":result["preview"]["preview_sha256"],"operation_key":"keep-plugin-method"
    })));
    save("人物工坊采用依据", "第三版线索", Some(&source), "advance-source");
    ok(kernel.extension_host_request_in(&root.path().join("plugin-access"), json!({
        "method":"disable","params":{"plugin_id":owner,"package_sha256":"a".repeat(64)}
    })));
    drop(kernel);
    let kernel = open(root.path());
    assert_eq!(call(&kernel, "work_changes.transform", trial)["error"]["code"], "revision_conflict");
    let replayed = ok(call(&kernel, "work_changes.methods.replay",
        json!({"work_ref":work,"method_ref":method["method_ref"]})));
    assert_eq!(replayed["execution"], result["execution"]);
    assert_eq!(replayed["reproduced"], true);
    assert_eq!(read(&kernel, &first, false)["content"], "旧线索");
}

#[test]
fn selected_work_link_metadata_is_scoped_and_revokes_the_old_preview() {
    let (_root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "未关联"));
    let video = ok(call(
        &kernel,
        "video.projects.create",
        json!({
            "title":"关联作品","brief":"仅在另一端读取的资料","language_tag":"zh-CN","operation_key":"related"
        }),
    ));
    let target = &video["work_ref"];
    let fixed = |reference: &Value| {
        ok(call(&kernel, "works.get", json!({"work_ref":reference})))["summary"]["fixed_ref"]
            .clone()
    };
    let source_ref = fixed(&work);
    let target_ref = fixed(target);
    let related = ok(call(
        &kernel,
        "work_links.create",
        json!({
            "source_ref":source_ref,"target_ref":target_ref,"relation":"reference","operation_key":"link"
        }),
    ));
    let link_ref = json!({
        "link_id":related["link"]["link_id"],"revision":related["link"]["revision"],"sha256":related["sha256"]
    });
    let selection =
        json!({"document_ids":[first["document_id"]],"work_link_ids":[link_ref["link_id"]]});
    let evidence = ok(call(
        &kernel,
        "work_changes.baseline",
        json!({"work_ref":work,"selection":selection}),
    ));
    assert_eq!(
        evidence["coverage"]["work_link_granularity"],
        "work_revision"
    );
    assert_eq!(
        evidence["references"]["work_links"],
        json!([{
            "link_ref":link_ref,"direction":"outgoing","source_ref":source_ref,"target_ref":target_ref,
            "relation":"reference","archived":false
        }])
    );
    let reverse = ok(call(
        &kernel,
        "work_changes.baseline",
        json!({
            "work_ref":target,"selection":{"work_link_ids":[link_ref["link_id"]]}
        }),
    ));
    assert_eq!(
        reverse["references"]["work_links"][0]["direction"],
        "incoming"
    );
    let foreign = ok(call(
        &kernel,
        "video.projects.create",
        json!({
            "title":"无关项目","brief":"","language_tag":"zh-CN","operation_key":"foreign"
        }),
    ))["work_ref"]
        .clone();
    assert_eq!(
        call(
            &kernel,
            "work_changes.baseline",
            json!({
                "work_ref":foreign,"selection":{"work_link_ids":[link_ref["link_id"]]}
            })
        )["error"]["code"],
        "forbidden"
    );
    let source = r#"let item = state.work_links[0];
        if item.contains("related_work") { throw "other work content"; }
        #{documents:[#{document_ref:state.documents[0].document_ref,
        patches:[#{byte_start:0,byte_end:utf8_len("未关联"),quote:"未关联",
        replacement:item.relation}]}]}"#;
    let transform = json!({"work_ref":work,"baseline":evidence["baseline"],
        "method":{"runtime":"rhai-1.27.0/1","source":source},"parameters":{}});
    let trial = ok(call(&kernel, "work_changes.transform", transform.clone()));
    assert_eq!(
        trial["preview"]["documents"][0]["patches"][0]["replacement"],
        "reference"
    );
    let mut apply = trial["change_input"].clone();
    apply["preview_sha256"] = trial["preview"]["preview_sha256"].clone();
    apply["operation_key"] = json!("apply");
    ok(call(
        &kernel,
        "work_links.set_archived",
        json!({
            "work_ref":target,"link_ref":link_ref,"archived":true,"operation_key":"archive-link"
        }),
    ));
    for (action, input) in [
        ("work_changes.transform", transform),
        ("work_changes.apply", apply),
    ] {
        assert_eq!(
            call(&kernel, action, input)["error"]["code"],
            "revision_conflict"
        );
    }
    assert_eq!(read(&kernel, &first, false)["content"], "未关联");
}

#[test]
fn retained_method_replays_after_the_source_changes_and_checks_snapshot_integrity() {
    let (root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "旧动机"));
    let source = r#"#{documents:[#{document_ref:state.documents[0].document_ref,
        patches:[#{byte_start:0,byte_end:utf8_len(state.documents[0].content),
        quote:state.documents[0].content,replacement:parameters.replacement}]}]}"#;
    let mut input = transform_input(&kernel, &work, &[&first], source);
    input["parameters"] = json!({"replacement":"新动机"});
    let trial = ok(call(&kernel, "work_changes.transform", input.clone()));
    let method = ok(call(
        &kernel,
        "work_changes.methods.save",
        json!({
            "transform":input,"title":"更改动机","preview_sha256":trial["preview"]["preview_sha256"],
            "operation_key":"retain"
        }),
    ));
    let query = json!({"work_ref":work,"method_ref":method["method_ref"]});
    save_newer(&kernel, &first, "later-edit");
    drop(kernel);
    let kernel = open(root.path());
    assert_eq!(
        call(&kernel, "work_changes.transform", input)["error"]["code"],
        "revision_conflict"
    );
    let latest = read(&kernel, &first, false);
    let replayed = ok(call(&kernel, "work_changes.methods.replay", query.clone()));
    assert_eq!(replayed["reproduced"], true);
    assert_eq!(replayed["execution"], trial["execution"]);
    assert_eq!(
        replayed["original_preview_sha256"],
        trial["preview"]["preview_sha256"]
    );
    assert_eq!(read(&kernel, &first, false), latest);

    let replacement = json!({"runtime":"rhai-1.27.0/1","source":format!("// 将动机调整为所选值\n{source}")});
    let mut replacement_request = query.clone();
    replacement_request["replacement_method"] = replacement.clone();
    let compared = ok(call(&kernel, "work_changes.methods.replay", replacement_request.clone()));
    assert_eq!(compared["original_execution"], trial["execution"]);
    assert_eq!(compared["matches_retained_result"], true);
    assert_ne!(compared["replacement_execution"]["method_sha256"], trial["execution"]["method_sha256"]);
    assert!(compared.get("reproduced").is_none() && compared.get("change_input").is_none());
    let mut changed = replacement_request.clone();
    changed["replacement_method"]["source"] = json!(source.replace("parameters.replacement", "\"改动内容\""));
    let unmatched = ok(call(&kernel, "work_changes.methods.replay", changed));
    assert_eq!(unmatched["matches_retained_result"], false);
    let mut bad_runtime = replacement_request.clone();
    bad_runtime["replacement_method"]["runtime"] = json!("rhai-0.0.0/fixture");
    assert_eq!(call(&kernel, "work_changes.methods.replay", bad_runtime)["error"]["code"], "unsupported_version");
    assert_eq!(read(&kernel, &first, false), latest);
    assert_eq!(
        ok(call(&kernel, "work_changes.methods.get", query.clone()))["record"],
        method["record"]
    );

    let owner = format!(
        "{:x}",
        Sha256::digest(serde_json_canonicalizer::to_vec(&work).unwrap())
    );
    let store_fixture = |record: &Value| {
        let encoded = serde_json::to_vec_pretty(record).unwrap();
        let sha = format!("{:x}", Sha256::digest(&encoded));
        std::fs::write(
            root.path().join(".hetu/work-change-methods").join(&owner).join(format!("{sha}.json")),
            encoded,
        ).unwrap();
        json!({"work_ref":work,"method_ref":{"sha256":sha}})
    };
    // 模拟从当前构建无法加载的运行时保存过的结果。
    let mut previous_runtime = method["record"].clone();
    previous_runtime["method"]["runtime"] = json!("rhai-0.0.0/fixture");
    previous_runtime["execution"]["runtime"] = json!("rhai-0.0.0/fixture");
    previous_runtime["execution"]["method_sha256"] = json!(format!(
        "{:x}",
        Sha256::digest(serde_json_canonicalizer::to_vec(&previous_runtime["method"]).unwrap())
    ));
    let mut previous_request = store_fixture(&previous_runtime);
    assert_eq!(call(&kernel, "work_changes.methods.replay", previous_request.clone())["error"]["code"], "unsupported_version");
    previous_request["replacement_method"] = replacement;
    let compared = ok(call(&kernel, "work_changes.methods.replay", previous_request));
    assert_eq!(compared["matches_retained_result"], true);
    assert_eq!(compared["original_execution"]["runtime"], "rhai-0.0.0/fixture");
    assert_eq!(compared["replacement_execution"]["runtime"], "rhai-1.27.0/1");

    let sibling = ok(call(
        &kernel,
        "video.projects.create",
        json!({
            "title":"同根另一作品","brief":"","language_tag":"zh-CN","operation_key":"sibling"
        }),
    ));
    let mut foreign = query.clone();
    foreign["work_ref"] = sibling["work_ref"].clone();
    assert_eq!(
        call(&kernel, "work_changes.methods.replay", foreign)["error"]["code"],
        "not_found"
    );

    let mut legacy = method["record"].clone();
    legacy.as_object_mut().unwrap().remove("replay_sha256");
    let legacy_key = store_fixture(&legacy);
    assert_eq!(
        ok(call(
            &kernel,
            "work_changes.methods.get",
            legacy_key.clone()
        ))["record"],
        legacy
    );
    assert_eq!(
        call(&kernel, "work_changes.methods.replay", legacy_key)["error"]["code"],
        "hetu.replay_unavailable"
    );

    let replay_sha = method["record"]["replay_sha256"].as_str().unwrap();
    std::fs::write(
        root.path()
            .join(".hetu/work-change-method-replays")
            .join(owner)
            .join(format!("{replay_sha}.json")),
        b"{}",
    )
    .unwrap();
    assert_eq!(
        call(&kernel, "work_changes.methods.replay", query)["error"]["code"],
        "hetu.integrity_failure"
    );
    assert_eq!(
        call(&kernel, "work_changes.methods.replay", replacement_request)["error"]["code"],
        "hetu.integrity_failure"
    );
}

#[test]
fn selected_manuscript_ranges_keep_a_long_chapter_editable_and_reversible() {
    let (_root, kernel, work) = setup();
    let prefix = "港口🌿\n".repeat(26_000);
    let content = format!("{prefix}旧钥匙，隔开两处，再见旧灯塔。");
    assert!(content.len() > 256 * 1024);
    let long = reference(&document(&kernel, "长章", &content));
    let short = reference(&document(&kernel, "短章", "也有旧物"));
    let outside = reference(&document(&kernel, "未选", "别处"));
    let first = content.find("旧钥匙").unwrap();
    let second = content.find("旧灯塔").unwrap();
    let range = |start, end| json!({"document_id":long["document_id"],"byte_start":start,"byte_end":end});
    let read_baseline = |selection| call(&kernel, "work_changes.baseline", json!({"work_ref":work,"selection":selection}));
    let scope = json!({"document_ids":[long["document_id"],short["document_id"]]});
    let state_input = |baseline: &Value| json!({"work_ref":work,"baseline":baseline["baseline"]});
    assert_eq!(
        call(&kernel, "work_changes.state", state_input(&ok(read_baseline(scope.clone()))))["error"]["code"],
        "hetu.budget_exceeded"
    );
    let mut selection = scope;
    selection["document_ranges"] = json!([range(second, second + "旧灯塔".len()),range(first, first + "旧钥匙".len())]);
    for (invalid_ranges, code) in [
        (json!([range(first + 1, first + "旧钥匙".len())]), "hetu.invalid_source_ref"),
        (json!([range(first, second),range(first + "旧".len(), second)]), "invalid_input"),
        (json!([{"document_id":outside["document_id"],"byte_start":0,"byte_end":3}]), "forbidden"),
    ] {
        let mut invalid = selection.clone();
        invalid["document_ranges"] = invalid_ranges;
        assert_eq!(read_baseline(invalid)["error"]["code"], code);
    }
    let baseline = ok(read_baseline(selection));
    assert_eq!(baseline["coverage"]["document_range_count"], 2);
    assert_eq!(baseline["coverage"]["ranged_document_count"], 1);
    let state = ok(call(&kernel, "work_changes.state", state_input(&baseline)));
    let projected = &state["state"]["documents"];
    assert!(projected[0].get("content").is_none());
    assert_eq!(projected[0]["ranges"][0]["byte_start"], first);
    assert_eq!(projected[0]["ranges"][1]["content"], "旧灯塔");
    assert_eq!(projected[1]["content"], "也有旧物");
    let trial_request = json!({
        "work_ref":work,"baseline":baseline["baseline"],"expected_state_sha256":state["state_sha256"],
        "parameters":{},"method":{"runtime":state["runtime"],"source":r#"
            let item = state.documents[0];
            let patches = [];
            for range in item.ranges {
                let replacement = range.content;
                replacement.replace("旧", "新");
                patches.push(#{byte_start:range.byte_start,byte_end:range.byte_end,
                    quote:range.content,replacement:replacement});
            }
            #{documents:[#{document_ref:item.document_ref,patches:patches}]}
        "#}
    });
    let trial = ok(call(&kernel, "work_changes.transform", trial_request.clone()));
    let saved_method = ok(call(&kernel, "work_changes.methods.save", json!({
        "transform":trial_request,"title":"两处信物","preview_sha256":trial["preview"]["preview_sha256"],
        "operation_key":"save-ranged-method"
    })));
    let write_input = |patches: Value, document_ref: &Value| json!({
        "work_ref":work,"baseline":baseline["baseline"],
        "documents":[{"document_ref":document_ref,"patches":patches}]
    });
    let mut crossing = write_input(json!([patch(first, &content[first..second + "旧灯塔".len()], "大改")]), &long);
    assert_eq!(call(&kernel, "work_changes.preview", crossing.clone())["error"]["code"], "forbidden");
    crossing["preview_sha256"] = trial["preview"]["preview_sha256"].clone();
    crossing["operation_key"] = json!("out-of-range");
    assert_eq!(call(&kernel, "work_changes.apply", crossing)["error"]["code"], "forbidden");
    assert_eq!(call(&kernel, "work_changes.preview", write_input(json!([patch(0,"别处","新")]), &outside))["error"]["code"], "forbidden");
    assert_eq!(read(&kernel, &long, false)["content"], content);
    let candidate = trial["change_input"].clone();
    let reviewed = ok(call(&kernel, "work_changes.preview", candidate.clone()));
    assert_eq!(reviewed["preview"]["preview_sha256"], trial["preview"]["preview_sha256"]);
    let update = ok(call(&kernel, "work_changes.apply", apply_input(&kernel, candidate, "apply-ranges")));
    assert_eq!(read(&kernel, &long, false)["content"], format!("{prefix}新钥匙，隔开两处，再见新灯塔。"));
    assert_eq!(call(&kernel, "work_changes.state", state_input(&baseline))["error"]["code"], "revision_conflict");
    let replay = ok(call(&kernel, "work_changes.methods.replay", json!({
        "work_ref":work,"method_ref":saved_method["method_ref"]
    })));
    assert_eq!(replay["execution"], trial["execution"]);
    ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":update["change_ref"],"operation_key":"restore-ranges"
    })));
    assert_eq!(read(&kernel, &long, false)["content"], content);
}

#[test]
fn selected_editing_draft_is_fixed_and_only_used_for_trial() {
    let (root, author, work) = setup();
    let agent = Kernel::open(json!({"mode":"agent","workspace_path":root.path()})).unwrap();
    let first = reference(&document(&author, "第一章", "已保存"));
    let input = json!({
        "work_ref":work,"document_ref":first,"content":"草🌿稿","operation_key":"select-draft"
    });
    assert_eq!(call(&agent, "work_changes.drafts.capture", input.clone())["error"]["code"], "forbidden");
    let captured = ok(call(&author, "work_changes.drafts.capture", input.clone()));
    assert_eq!(ok(call(&author, "work_changes.drafts.capture", input)), captured);
    let draft_key = json!({"work_ref":work,"draft_ref":captured["draft_ref"]});
    let handoff = ok(call(&author, "handoffs.get", json!({
        "view_kind":"work_change_trial","object_ref":{
            "work_ref":work,"document_id":first["document_id"],"revision_id":first["revision_id"],
            "draft_ref":captured["draft_ref"]
        }
    })));
    assert_eq!(handoff["unsaved_buffer_included"], true);
    assert!(!handoff.to_string().contains("草🌿稿"));
    let read_draft = || ok(call(&agent, "work_changes.drafts.read", draft_key.clone()));
    assert_eq!(read_draft()["page"]["content"], "草🌿稿");
    let mut selection = json!({"draft_refs":[captured["draft_ref"]]});
    assert_eq!(
        call(&agent, "work_changes.baseline", json!({"work_ref":work,"selection":selection}))["error"]["code"],
        "invalid_input"
    );
    selection["document_ids"] = json!([first["document_id"]]);
    let baseline_request = json!({"work_ref":work,"selection":selection});
    let baseline = ok(call(&agent, "work_changes.baseline", baseline_request.clone()));
    assert_eq!(baseline["coverage"]["draft_count"], 1);
    let read_request = &handoff["fixed_refs"][0]["read_request"];
    assert_eq!(read_request["action"], "hetu.work_changes.state");
    assert_eq!(read_request["input"], json!({"work_ref":work,"baseline":baseline["baseline"]}));
    let mut transform = json!({
        "work_ref":work,"baseline":baseline["baseline"],"parameters":{},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let item = state.documents[0];
            #{documents:[#{document_ref:item.document_ref,patches:[#{
                byte_start:0,byte_end:utf8_len(item.content),quote:item.content,replacement:"新结尾"
            }]}]}
        "#}
    });
    let trial = ok(call(&agent, "work_changes.transform", transform.clone()));
    assert_eq!(trial["draft_only"], true);
    assert_eq!(trial["preview"]["documents"][0]["patches"][0]["quote"], "草🌿稿");
    assert!(trial.get("change_input").is_none());
    let scoped = ok(call(&agent, "work_changes.baseline", json!({
        "work_ref":work,"selection":{"document_ids":[first["document_id"]],"draft_refs":[captured["draft_ref"]],
            "document_ranges":[{"document_id":first["document_id"],"byte_start":"草".len(),"byte_end":"草🌿".len()}]}
    })));
    let scoped_trial = ok(call(&agent, "work_changes.transform", json!({
        "work_ref":work,"baseline":scoped["baseline"],"parameters":{},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let item = state.documents[0];
            let range = item.ranges[0];
            #{documents:[#{document_ref:item.document_ref,patches:[#{
                byte_start:range.byte_start,byte_end:range.byte_end,quote:range.content,replacement:"新"
            }]}]}
        "#}
    })));
    assert_eq!(scoped_trial["draft_only"], true);
    assert_eq!(scoped_trial["preview"]["documents"][0]["patches"][0], patch("草".len(), "🌿", "新"));
    assert!(scoped_trial.get("change_input").is_none());
    let mut apply = json!({
        "work_ref":work,"baseline":baseline["baseline"],
        "documents":[{"document_ref":first,"patches":[patch(0,"已保存","另一版")]}],
        "preview_sha256":trial["preview"]["preview_sha256"],"operation_key":"reject-preview"
    });
    assert_eq!(call(&author, "work_changes.apply", apply.clone())["error"]["code"], "invalid_input");
    apply.as_object_mut().unwrap().remove("baseline");
    assert_eq!(call(&author, "work_changes.apply", apply)["error"]["code"], "revision_conflict");
    assert_eq!(read(&author, &first, false)["content"], "已保存");
    ok(call(&author, "documents.save", json!({
        "document_id":first["document_id"],"base_revision_id":first["revision_id"],
        "source_format":"markdown","content":"草🌿稿","operation_key":"save-draft"
    })));
    assert_eq!(read_draft()["base_current"], false);
    assert_eq!(call(&agent, "work_changes.baseline", baseline_request)["error"]["code"], "revision_conflict");
    assert_eq!(call(&agent, "work_changes.transform", transform.clone())["error"]["code"], "revision_conflict");
    transform["baseline"] = ok(call(&agent, "work_changes.baseline", json!({
        "work_ref":work,"selection":{"document_ids":[first["document_id"]]}
    })))["baseline"].clone();
    let from_saved = ok(call(&agent, "work_changes.transform", transform));
    assert_eq!(from_saved["preview"]["documents"][0]["patches"][0]["quote"], "草🌿稿");
    assert_ne!(from_saved["change_input"]["documents"][0]["document_ref"], first);
    let stale_handoff = call(&agent, "handoffs.get", json!({
        "view_kind":"work_change_trial","object_ref":{"work_ref":work,"document_id":first["document_id"],
            "revision_id":first["revision_id"],"byte_start":0,"byte_end":"草".len()}
    }));
    assert_eq!(stale_handoff["error"]["code"], "revision_conflict");
}

#[test]
fn selected_drafts_are_captured_atomically_and_handed_off_in_order() {
    let (root, author, work) = setup();
    let agent = Kernel::open(json!({"mode":"agent","workspace_path":root.path()})).unwrap();
    let first = reference(&document(&author, "草稿第一章", "已保存甲"));
    let second = reference(&document(&author, "草稿第二章", "已保存乙"));
    let revision = |document: &Value, content: &str| json!({"document_ref":document,"content":content});
    let capture = |documents, key| json!({"work_ref":work,"documents":documents,"operation_key":key});
    let selected = vec![revision(&second, "乙🌿草稿"), revision(&first, "甲🌿草稿")];
    let input = capture(selected.clone(), "capture-two");
    assert_eq!(call(&agent, "work_changes.drafts.capture", input.clone())["error"]["code"], "forbidden");
    let duplicate = capture(vec![selected[0].clone(), selected[0].clone()], "duplicate");
    assert_eq!(call(&author, "work_changes.drafts.capture", duplicate)["error"]["code"], "invalid_input");
    let snapshots = |root: &std::path::Path| {
        let directory = root.join(".hetu/work-change-drafts");
        std::fs::read_dir(directory).into_iter().flatten().map(|owner| {
            std::fs::read_dir(owner.unwrap().path()).unwrap().count()
        }).sum::<usize>()
    };
    assert_eq!(snapshots(root.path()), 0);
    let captured = ok(call(&author, "work_changes.drafts.capture", input.clone()));
    assert_eq!(ok(call(&author, "work_changes.drafts.capture", input.clone())), captured);
    let references: Vec<_> = captured["drafts"].as_array().unwrap().iter().map(|row| row["draft_ref"].clone()).collect();
    let handoff = json!({"view_kind":"work_change_trial","object_ref":{"work_ref":work,"draft_refs":references}});
    let fixed = ok(call(&agent, "handoffs.get", handoff.clone()));
    let rows: Vec<_> = fixed["fixed_refs"].as_array().unwrap().iter().filter(|row| row["kind"] == "work_change_draft").collect();
    assert_eq!(rows[0]["document_ref"], second);
    assert_eq!(rows[1]["document_ref"], first);
    assert!(!fixed.to_string().contains("🌿"));
    let read_request = &fixed["fixed_refs"][2]["read_request"];
    assert_eq!(read_request["action"], "hetu.work_changes.state");
    let state = ok(call(&agent, "work_changes.state", read_request["input"].clone()));
    assert_eq!(state["state"]["documents"][0]["content"], "乙🌿草稿");
    assert_eq!(state["state"]["documents"][1]["content"], "甲🌿草稿");
    let actions = state["trial"]["actions"].as_array().unwrap();
    assert_eq!(actions.iter().map(|action| action["action"].as_str().unwrap()).collect::<Vec<_>>(),
        ["hetu.work_changes.transform", "hetu.work_changes.calculate"]);
    let result = ok(call(&agent, "work_changes.transform", json!({
        "work_ref":work,"baseline":read_request["input"]["baseline"],"expected_state_sha256":state["state_sha256"],"parameters":{},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let documents = [];
            for item in state.documents {
                documents.push(#{document_ref:item.document_ref,patches:[#{
                    byte_start:0,byte_end:utf8_len(item.content),quote:item.content,replacement:"试算结果"
                }]});
            }
            #{documents:documents}
        "#}
    })));
    assert_eq!(result["draft_only"], true);
    assert!(result.get("change_input").is_none());
    assert_eq!(result["preview"]["documents"][0]["patches"][0]["quote"], "乙🌿草稿");
    assert_eq!(result["preview"]["documents"][1]["patches"][0]["quote"], "甲🌿草稿");
    assert_eq!(read(&author, &second, false)["content"], "已保存乙");
    assert_eq!(read(&author, &first, false)["content"], "已保存甲");
    save_newer(&author, &first, "update-first");
    assert_eq!(snapshots(root.path()), 2);
    let stale = capture(vec![revision(&second, "不应落盘的新草稿"),selected[1].clone()], "one-stale");
    assert_eq!(call(&author, "work_changes.drafts.capture", stale)["error"]["code"], "revision_conflict");
    assert_eq!(snapshots(root.path()), 2);
    assert_eq!(call(&agent, "handoffs.get", handoff)["error"]["code"], "revision_conflict");
    assert_eq!(call(&agent, "work_changes.state", read_request["input"].clone())["error"]["code"], "revision_conflict");
    assert_eq!(ok(call(&author, "work_changes.drafts.capture", input)), captured);
}

#[test]
fn authored_transform_combines_work_state_and_replays_in_another_work() {
    let source = r#"
        let documents = [];
        for document in state.documents {
            let parts = document.content.split(parameters.quote);
            if parts.len() == 2 {
                let start = utf8_len(parts[0]);
                documents.push(#{
                    document_ref: document.document_ref,
                    patches: [#{
                        byte_start: start, byte_end: start + utf8_len(parameters.quote),
                        quote: parameters.quote, replacement: parameters.replacement
                    }]
                });
            }
        }
        let order = state.structure.order;
        order.reverse();
        #{
            documents: documents,
            structure: #{expected: state.structure.expected, order: order},
            canon: #{expected: state.canon.expected, typed_changes: parameters.canon_changes}
        }
    "#;
    let mut method_sha = Value::Null;
    let mut saved_method = Value::Null;
    for (quote, replacement) in [("旧动机", "新动机"), ("旧线索", "新线索")] {
        let (root, kernel, work) = setup();
        let first = reference(&document(&kernel, "第一章", &format!("🌿{quote}")));
        let second = reference(&document(&kernel, "第二章", &format!("再看{quote}")));
        let mut input = transform_input(&kernel, &work, &[&first, &second], source);
        input["parameters"] =
            json!({"quote":quote,"replacement":replacement,"canon_changes":[rule(replacement,1)]});
        if method_sha.is_string() {
            input["expected_method_sha256"] = method_sha.clone();
            input["method"] = saved_method.clone();
            let listed = ok(call(
                &kernel,
                "work_changes.methods.list",
                json!({"work_ref":work}),
            ));
            assert!(listed["methods"].as_array().unwrap().is_empty());
        }
        let transformed = ok(call(&kernel, "work_changes.transform", input.clone()));
        assert_eq!(
            ok(call(&kernel, "work_changes.transform", input.clone())),
            transformed
        );
        assert_eq!(
            transformed["preview"]["documents"][0]["patches"][0]["byte_start"],
            4
        );
        assert_eq!(
            transformed["preview"]["canon"]["entities"][0]["after"]["rationale"],
            replacement
        );
        assert_eq!(
            read(&kernel, &first, false)["content"],
            format!("🌿{quote}")
        );
        let trial_input = json!({
            "work_ref":work,"outcome":"trial","transform":input,
            "preview_sha256":transformed["preview"]["preview_sha256"],
            "goal":"  跨章调整动机与顺序  ","operation_key":"keep-trial"
        });
        let trial = ok(call(&kernel, "work_changes.methods.record_use", trial_input.clone()));
        let mut duplicate = trial_input.clone();
        duplicate["operation_key"] = json!("keep-same-trial-twice");
        duplicate["goal"] = json!("调整跨章线索的顺序");
        let alternate_trial = ok(call(&kernel, "work_changes.methods.record_use", duplicate));
        assert_eq!(ok(call(&kernel, "work_changes.methods.record_use", trial_input)), trial);
        if saved_method.is_null() {
            let mut save = json!({
                "transform":input,"title":"跨章替换并调整目录和动机",
                "preview_sha256":"0".repeat(64),"operation_key":"retain-method"
            });
            assert_eq!(
                call(&kernel, "work_changes.methods.save", save.clone())["error"]["code"],
                "revision_conflict"
            );
            save["preview_sha256"] = transformed["preview"]["preview_sha256"].clone();
            let method = ok(call(&kernel, "work_changes.methods.save", save.clone()));
            assert_eq!(ok(call(&kernel, "work_changes.methods.save", save)), method);
            let reopened = open(root.path());
            let listed = ok(call(
                &reopened,
                "work_changes.methods.list",
                json!({"work_ref":work}),
            ));
            assert_eq!(listed["methods"][0]["method_ref"], method["method_ref"]);
            assert!(listed["methods"][0].get("method").is_none());
            let readback = ok(call(
                &reopened,
                "work_changes.methods.get",
                json!({
                    "work_ref":work,"method_ref":method["method_ref"]
                }),
            ));
            assert_eq!(readback, method);
            assert!(readback["record"].get("parameters").is_none());
            method_sha = readback["record"]["execution"]["method_sha256"].clone();
            saved_method = readback["record"]["method"].clone();
        }
        let mut apply = transformed["change_input"].clone();
        apply["preview_sha256"] = transformed["preview"]["preview_sha256"].clone();
        apply["operation_key"] = json!("apply-transformation");
        let saved = ok(call(&kernel, "work_changes.apply", apply));
        assert!(saved["change"]["structure"].is_object());
        assert_eq!(
            read(&kernel, &first, false)["content"],
            format!("🌿{replacement}")
        );
        assert_eq!(
            read(&kernel, &second, false)["content"],
            format!("再看{replacement}")
        );
        ok(call(
            &kernel,
            "work_changes.restore",
            json!({
                "work_ref":work,"change_ref":saved["change_ref"],"operation_key":"restore-transformation"
            }),
        ));
        let mut used = json!({
            "work_ref":work,"outcome":"applied","trial_ref":trial["use_ref"],
            "change_ref":saved["change_ref"],"operation_key":"keep-application"
        });
        let original_ref = used["change_ref"].clone();
        used["change_ref"]["sha256"] = json!("0".repeat(64));
        assert_ne!(call(&kernel, "work_changes.methods.record_use", used.clone())["status"], "succeeded");
        used["change_ref"] = original_ref;
        let applied = ok(call(&kernel, "work_changes.methods.record_use", used));
        assert_eq!(applied["record"]["goal"], "跨章调整动机与顺序");
        let incorrect_goal = json!({
            "work_ref":work,"outcome":"declined","trial_ref":trial["use_ref"],
            "goal":"不允许重写目标","operation_key":"wrong-goal"
        });
        assert_eq!(call(&kernel, "work_changes.methods.record_use", incorrect_goal)["error"]["code"], "invalid_input");
        let reopened = open(root.path());
        let listed = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"method_sha256":method_sha,"outcome":"applied"
        })));
        assert_eq!(listed["uses"].as_array().unwrap().len(), 1);
        assert_eq!(listed["uses"][0]["use_ref"], applied["use_ref"]);
        assert_eq!(listed["uses"][0]["evidence"]["change_ref"], saved["change_ref"]);
        assert!(listed["uses"][0].get("transform").is_none());
        let grouped = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"group_by_goal":true
        })));
        assert_eq!(grouped["goals"], json!([
            {"goal":"调整跨章线索的顺序","method_count":1,"trial":1,"failed":0,"declined":0,"applied":0},
            {"goal":"跨章调整动机与顺序","method_count":1,"trial":1,"failed":0,"declined":0,"applied":1}
        ]));
        let goals = json!([" 跨章调整动机与顺序 ", "调整跨章线索的顺序"]);
        let combined = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"goals":goals,"group_by_method":true
        })));
        assert_eq!(combined["methods"], json!([{
            "method_sha256":method_sha,"goal_count":2,"trial":1,"failed":0,"declined":0,"applied":1
        }]));
        let subset = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"goals":["调整跨章线索的顺序"],"group_by_method":true
        })));
        assert_eq!(subset["methods"][0]["applied"], 0);
        assert_eq!(subset["methods"][0]["goal_count"], 1);
        let combined_rows = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"goals":goals,"outcome":"applied","method_sha256":method_sha
        })));
        assert_eq!(combined_rows["uses"], listed["uses"]);
        for filter in [
            json!({"work_ref":work,"goals":goals,"goal":"另一目标"}),
            json!({"work_ref":work,"group_by_method":true,"group_by_goal":true}),
            json!({"work_ref":work,"goals":["  "]}),
        ] {
            assert_eq!(call(&reopened, "work_changes.methods.list_uses", filter)["error"]["code"], "invalid_input");
        }
        let filtered = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"goal":" 跨章调整动机与顺序 ","outcome":"applied"
        })));
        assert_eq!(filtered["uses"], listed["uses"]);
        let other = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"goal":"另一目标","group_by_goal":true
        })));
        assert_eq!(other["goals"], json!([]));
        let alternate_application = ok(call(&reopened, "work_changes.methods.record_use", json!({
            "work_ref":work,"outcome":"applied","trial_ref":alternate_trial["use_ref"],
            "change_ref":saved["change_ref"],"operation_key":"keep-application-under-other-goal"
        })));
        assert_eq!(alternate_application["record"]["goal"], "调整跨章线索的顺序");
        let deduplicated = ok(call(&reopened, "work_changes.methods.list_uses", json!({
            "work_ref":work,"goals":goals,"group_by_method":true
        })));
        assert_eq!(deduplicated["methods"], combined["methods"]);
        assert_eq!(
            read(&kernel, &first, false)["content"],
            format!("🌿{quote}")
        );
    }
}

#[test]
fn authored_transform_rejects_unsupported_or_unscoped_computation() {
    let (_root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前文"));
    let other = reference(&document(&kernel, "第二章", "后文"));
    let input = transform_input(&kernel, &work, &[&first], "#{documents: []}");
    for (source, code, phase, reason) in [
        ("while true {} #{documents: []}", "hetu.budget_exceeded", "execute", Some("execution_limit")),
        (
            r#"import "/private/source" as source; #{documents: []}"#,
            "hetu.work_transform_failed",
            "compile",
            None,
        ),
        (r#"eval("1 + 1")"#, "hetu.work_transform_failed", "compile", None),
        ("not_an_available_function()", "hetu.work_transform_failed", "execute", Some("unavailable_function")),
        ("let value = 1;\n#{documents: [", "hetu.work_transform_failed", "compile", None),
        ("#{documents: [], work_ref: #{}}", "invalid_input", "output", None),
        ("#{documents: []}", "invalid_input", "preview", None),
    ] {
        let mut attempt = input.clone();
        attempt["method"]["source"] = json!(source);
        let failed = call(&kernel, "work_changes.transform", attempt);
        assert_eq!(failed["error"]["code"], code, "{source}");
        assert_eq!(failed["error"]["transform_diagnostic"]["phase"], phase, "{source}: {failed}");
        if let Some(reason) = reason {
            assert_eq!(failed["error"]["transform_diagnostic"]["reason"], reason, "{failed}");
        }
        assert!(!failed.to_string().contains("/private/source"));
    }
    let mut attempt = input.clone();
    attempt["method"]["runtime"] = json!("unknown-runtime");
    assert_eq!(
        call(&kernel, "work_changes.transform", attempt)["error"]["code"],
        "unsupported_version"
    );
    let mut attempt = input.clone();
    attempt["expected_method_sha256"] = json!("0".repeat(64));
    assert_eq!(
        call(&kernel, "work_changes.transform", attempt)["error"]["code"],
        "hetu.stale_evidence"
    );
    let mut attempt = input.clone();
    attempt["parameters"]["foreign"] = other.clone();
    attempt["method"]["source"] = json!(
        r#"#{documents: [#{document_ref: parameters.foreign,
        patches: [#{byte_start: 0, byte_end: 3, quote: "后", replacement: "新"}]}]}"#
    );
    let failed = call(&kernel, "work_changes.transform", attempt);
    assert_eq!(failed["error"]["code"], "forbidden");
    assert_eq!(failed["error"]["transform_diagnostic"]["phase"], "output");
    assert_eq!(read(&kernel, &other, false)["content"], "后文");
    let mut unselected = input.clone();
    unselected["parameters"]["candidate"] = json!({
        "owner_plugin_id":"org.hetu.test","kind":"edit","operation_key":"unselected",
        "sha256":"a".repeat(64)
    });
    unselected["method"]["source"] =
        json!("#{documents: [], plugin_candidates: [parameters.candidate]}");
    assert_eq!(
        call(&kernel, "work_changes.transform", unselected)["error"]["code"],
        "forbidden"
    );
    save_newer(&kernel, &first, "new-source");
    let failed = call(&kernel, "work_changes.transform", input);
    assert_eq!(failed["error"]["code"], "revision_conflict");
    assert_eq!(failed["error"]["transform_diagnostic"]["phase"], "baseline");
}

#[test]
fn automatic_work_change_execution_has_no_explicit_review_decision() {
    let (root, author, work) = setup();
    let settings = tempfile::tempdir().unwrap();
    let execution = WorkspaceExecution::open(settings.path(), "codex").unwrap();
    let first = reference(&document(&author, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&author, "第二章", "再看"));
    let input = apply_input(&author, changes(&work, &first, &second), "auto-apply");
    let proposal = ok(execution.request_workspace(root.path(), request("agent_operations.prepare", json!({
        "action":"hetu.work_changes.apply","input":input,"summary":"一起修改两章","operation_key":"auto-prepare"
    }))));
    assert!(proposal.get("review_decision").is_none());
    let reference = json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"]});
    let mut execute = reference.clone();
    execute["operation_key"] = json!("auto-execute");
    let result = ok(execution.request_workspace(root.path(), request("agent_operations.execute", execute)));
    assert_eq!(result["state"], "executed");
    assert!(result["result"]["change_ref"].is_object());
    let reread = ok(call(&author, "agent_operations.get", reference));
    assert!(reread.get("review_decision").is_none());
}

#[test]
fn management_review_preserves_the_group_diff_and_rechecks_selected_sources_on_execution() {
    let (root, author, work) = setup();
    let agent = Kernel::open(json!({"mode":"agent","workspace_path":root.path()})).unwrap();
    let first = reference(&document(&author, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&author, "第二章", "再看"));
    let source = reference(&document(&author, "依据", "旧设定"));
    let selection =
        json!({"document_ids":[first["document_id"],second["document_id"],source["document_id"]]});
    let prepare = |key| {
        let baseline = ok(call(
            &agent,
            "work_changes.baseline",
            json!({
                "work_ref":work,"selection":selection
            }),
        ));
        let mut candidate = changes(&work, &first, &second);
        candidate["baseline"] = baseline["baseline"].clone();
        let mut original_preview = ok(call(&author, "work_changes.preview", candidate.clone()))["preview"].clone();
        assert_eq!(original_preview["coverage"], baseline["coverage"]);
        let original_sha = original_preview.as_object_mut().unwrap().remove("preview_sha256").unwrap();
        original_preview.as_object_mut().unwrap().remove("coverage");
        assert_eq!(original_sha, json!(format!("{:x}", Sha256::digest(
            serde_json_canonicalizer::to_vec(&original_preview).unwrap()
        ))));
        let input = apply_input(&author, candidate, key);
        let proposal = ok(call(
            &agent,
            "agent_operations.prepare",
            json!({
                "action":"hetu.work_changes.apply","input":input,"summary":"一起修改两章",
                "operation_key":key
            }),
        ));
        assert_eq!(
            proposal["work_change_review"]["documents"][0]["title"],
            "第一章"
        );
        assert_eq!(
            proposal["work_change_review"]["preview_sha256"],
            input["preview_sha256"]
        );
        assert_eq!(proposal["work_change_review"]["coverage"], baseline["coverage"]);
        let approval = ok(call(
            &author,
            "agent_operations.decide",
            json!({
                "proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"],
                "expected_state_revision":proposal["state_revision"],"decision":"approve","operation_key":key
            }),
        ));
        assert_eq!(approval["state"], "approved");
        assert_eq!(approval["review_decision"]["channel"], "author_workbench");
        assert_eq!(approval["review_decision"]["decision"], "approve");
        json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"],"operation_key":key})
    };
    let stale = prepare("stale-group");
    let revises = json!({"proposal_id":stale["proposal_id"],"proposal_sha256":stale["proposal_sha256"],"note":"核对后再修改动机"});
    let handoff = ok(call(&agent, "handoffs.get", json!({
        "view_kind":"work_change_review","object_ref":{"work_ref":work,"revises":revises}
    })));
    assert_eq!(handoff["fixed_refs"][0]["proposal_sha256"], stale["proposal_sha256"]);
    assert_eq!(handoff["object_ref"]["revises"], revises);
    save_newer(&author, &source, "change-only-source");
    let blocked = call(&agent, "agent_operations.execute", stale);
    assert_eq!(blocked["error"]["code"], "revision_conflict");
    assert_eq!(reference(&read(&author, &first, false)), first);
    let execute = prepare("current-group");
    let written = ok(call(&agent, "agent_operations.execute", execute.clone()));
    assert_eq!(written["state"], "executed");
    assert_eq!(written["review_decision"]["channel"], "author_workbench");
    let mut origin = json!({
        "proposal_id":execute["proposal_id"],"proposal_sha256":execute["proposal_sha256"],
        "source":{"document_id":first["document_id"],"byte_start":"前🌿".len()}
    });
    let location = ok(call(&agent, "agent_operations.get", origin.clone()));
    assert_eq!(location["document_ref"], first);
    assert_eq!(location["span"]["quote"], "旧");
    assert_eq!(location["context"]["prefix"], "前🌿");
    assert_eq!(location["context"]["suffix"], "\r\n末");
    origin["source"]["byte_start"] = json!(0);
    let insertion = ok(call(&agent, "agent_operations.get", origin.clone()));
    assert_eq!(insertion["span"], json!({"byte_start":0,"byte_end":0,"quote":""}));
    assert_eq!(insertion["context"]["suffix"], "前🌿旧\r\n末");
    origin["source"]["document_id"] = source["document_id"].clone();
    assert_eq!(call(&agent, "agent_operations.get", origin.clone())["error"]["code"], "not_found");
    origin["proposal_sha256"] = json!("0".repeat(64));
    assert_eq!(call(&agent, "agent_operations.get", origin)["error"]["code"], "hetu.stale_evidence");
    assert_eq!(
        ok(call(&agent, "agent_operations.execute", execute)),
        written
    );
    let saved = ok(call(
        &author,
        "work_changes.get",
        json!({
            "work_ref":work,"change_ref":written["result"]["change_ref"]
        }),
    ));
    assert_eq!(saved, written["result"]);
    assert_eq!(
        read(&author, &first, false)["revision"]["origin_kind"],
        "agent"
    );
}

#[test]
fn selected_read_only_source_revokes_an_old_group_preview() {
    let (_root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&kernel, "第二章", "再看"));
    let source = reference(&document(&kernel, "依据", "旧设定"));
    let selection = json!({"document_ids":[first["document_id"],source["document_id"]]});
    let baseline = ok(call(
        &kernel,
        "work_changes.baseline",
        json!({"work_ref":work,"selection":selection}),
    ));
    assert_eq!(baseline["coverage"]["scope"], "selected_objects");
    assert_eq!(baseline["references"]["documents"], json!([first, source]));
    assert_eq!(baseline["coverage"]["canon"], "fixed");
    let mut input = changes(&work, &first, &second);
    input["baseline"] = baseline["baseline"].clone();
    let apply = apply_input(&kernel, input, "apply");
    save_newer(&kernel, &source, "new-source");
    let current = ok(call(
        &kernel,
        "work_changes.baseline",
        json!({
            "work_ref":work,"selection":selection,"expected_sha256":baseline["baseline"]["sha256"]
        }),
    ));
    assert_eq!(current["stale"], true);
    assert_eq!(current["references"]["documents"][0], first);
    assert_ne!(current["references"]["documents"][1], source);
    assert_eq!(
        call(&kernel, "work_changes.apply", apply)["error"]["code"],
        "revision_conflict"
    );
    assert_eq!(reference(&read(&kernel, &first, false)), first);
    assert_eq!(reference(&read(&kernel, &second, false)), second);
}

#[test]
fn directory_and_manuscripts_commit_and_restore_as_one_change() {
    let (_root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&kernel, "第二章", "再看"));
    let original = ok(call(&kernel, "novels.get", json!({})));
    let previous = original["novel"]["chapters"]
        .as_array()
        .unwrap()
        .iter()
        .map(|chapter| chapter["chapter_id"].clone())
        .collect::<Vec<_>>();
    let next = previous.iter().cloned().rev().collect::<Vec<_>>();
    let mut input = changes(&work, &first, &second);
    input["structure"] = json!({"expected":{"revision":original["revision"],"sha256":original["sha256"]},"order":next});
    let empty = canon(&kernel, &work);
    let original_canon = ok(call(
        &kernel,
        "blueprints.save",
        json!({
            "work_ref":work, "expected":empty["binding"]["blueprint_ref"],
            "typed_changes":[rule("原动机", 1)],"operation_key":"rule"
        }),
    ));
    input["canon"] = json!({
        "expected":original_canon["binding"]["blueprint_ref"],"typed_changes":[rule("新动机", 1)]
    });
    let preview = ok(call(&kernel, "work_changes.preview", input.clone()));
    assert_eq!(
        preview["preview"]["structure"]["previous_order"],
        json!(previous)
    );
    assert_eq!(preview["preview"]["structure"]["next_order"], json!(next));
    assert_eq!(
        preview["preview"]["canon"]["entities"][0]["before"]["rationale"],
        "原动机"
    );
    assert_eq!(
        preview["preview"]["canon"]["entities"][0]["after"]["rationale"],
        "新动机"
    );
    assert_eq!(
        canon(&kernel, &work)["blueprint"],
        original_canon["blueprint"]
    );
    let result = ok(call(
        &kernel,
        "work_changes.apply",
        apply_input(&kernel, input, "mixed"),
    ));
    let saved = ok(call(&kernel, "novels.get", json!({})));
    assert_eq!(saved["novel"]["chapters"][0]["chapter_id"], next[0]);
    assert_eq!(
        saved["sha256"],
        result["change"]["structure"]["after"]["sha256"]
    );
    assert_eq!(read(&kernel, &first, false)["content"], "开头前🌿新\r\n末");
    let changed_canon = canon(&kernel, &work);
    assert_eq!(
        changed_canon["binding"]["blueprint_ref"],
        result["change"]["canon"]["after"]
    );
    assert_eq!(changed_canon["blueprint"]["rules"][0]["revision"], 2);
    let restore = ok(call(
        &kernel,
        "work_changes.restore",
        json!({
            "work_ref":work,"change_ref":result["change_ref"],"operation_key":"restore"
        }),
    ));
    let restored = ok(call(&kernel, "novels.get", json!({})));
    assert_eq!(restored["novel"]["chapters"], original["novel"]["chapters"]);
    assert_eq!(
        restored["sha256"],
        restore["change"]["structure"]["after"]["sha256"]
    );
    assert_eq!(read(&kernel, &first, false)["content"], "前🌿旧\r\n末");
    let restored_canon = canon(&kernel, &work);
    assert_eq!(
        restored_canon["binding"]["blueprint_ref"],
        restore["change"]["canon"]["after"]
    );
    assert_eq!(
        restored_canon["blueprint"]["rules"][0]["rationale"],
        "原动机"
    );
    assert_eq!(restored_canon["blueprint"]["rules"][0]["revision"], 3);
    let history = ok(call(
        &kernel,
        "blueprints.get",
        json!({
            "work_ref":work,"revision":changed_canon["revision"],"sha256":changed_canon["sha256"]
        }),
    ));
    assert_eq!(history["blueprint"], changed_canon["blueprint"]);
}

#[test]
fn grouped_canon_uses_owner_rules_and_refuses_a_concurrent_lock() {
    let (_root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&kernel, "第二章", "再看"));
    let before = canon(&kernel, &work);
    let mut input = changes(&work, &first, &second);
    input["canon"] =
        json!({"expected":before["binding"]["blueprint_ref"],"typed_changes":[rule("新动机", 1)]});
    let mut bad = input.clone();
    bad["canon"]["typed_changes"][0]["entity"]["scope"]["entity_refs"] =
        json!(["character_11111111-1111-4111-8111-111111111111"]);
    assert_eq!(
        call(&kernel, "work_changes.preview", bad)["error"]["code"],
        "hetu.reference_in_use"
    );
    let parent_id = "location_22222222-2222-4222-8222-222222222222";
    let parent = |name| json!({"type":"upsert_location","entity":{
        "location_id":parent_id,"name":name,"aliases":[],"description":"",
        "interior_exterior":"exterior","archived":false
    }});
    let child = |description| json!({"type":"upsert_location","entity":{
        "location_id":"location_33333333-3333-4333-8333-333333333333","name":"站长室",
        "aliases":[],"description":description,"parent_ref":parent_id,"interior_exterior":"interior","archived":false
    }});
    let seeded = ok(call(&kernel, "blueprints.save", json!({
        "work_ref":work,"expected":before["binding"]["blueprint_ref"],"operation_key":"seed-canon",
        "typed_changes":[parent("原站区"),child("原描述")]
    })));
    let mut named_input = input.clone();
    named_input["canon"] = json!({
        "expected":seeded["binding"]["blueprint_ref"],
        "typed_changes":[parent("新站区"),child("新描述")],
    });
    let mut preview = ok(call(&kernel, "work_changes.preview", named_input))["preview"].clone();
    assert_eq!(preview["canon"]["referenced_names"]["before"][parent_id], "原站区");
    assert_eq!(preview["canon"]["referenced_names"]["after"][parent_id], "新站区");
    preview["canon"].as_object_mut().unwrap().remove("referenced_names");
    let preview_sha = preview.as_object_mut().unwrap().remove("preview_sha256").unwrap();
    assert_eq!(preview_sha, json!(format!("{:x}", Sha256::digest(
        serde_json_canonicalizer::to_vec(&preview).unwrap()
    ))));
    input["canon"]["expected"] = seeded["binding"]["blueprint_ref"].clone();
    let apply = apply_input(&kernel, input.clone(), "mixed-canon");
    let locked = ok(call(
        &kernel,
        "blueprints.lock",
        json!({
            "work_ref":work,"expected":seeded["binding"]["blueprint_ref"],"reason":"保护设定","operation_key":"lock"
        }),
    ));
    assert_eq!(
        call(&kernel, "work_changes.apply", apply)["error"]["code"],
        "revision_conflict"
    );
    input["canon"]["expected"] = locked["binding"]["blueprint_ref"].clone();
    assert_eq!(
        call(&kernel, "work_changes.preview", input)["error"]["code"],
        "hetu.blueprint_locked"
    );
    assert_eq!(reference(&read(&kernel, &first, false)), first);
    assert_eq!(reference(&read(&kernel, &second, false)), second);
    assert_eq!(canon(&kernel, &work)["blueprint"], locked["blueprint"]);
}

#[test]
fn a_drama_group_accepts_fountain_and_refuses_an_archived_episode() {
    let (_root, kernel, novel) = setup();
    let project = ok(call(
        &kernel,
        "drama.projects.create",
        json!({
            "title":"揭晓","mode":"original","operation_key":"project"
        }),
    ));
    let project_ref = |value: &Value| {
        json!({"project_id":value["project"]["project_id"],
        "revision":value["project"]["revision"],"sha256":value["sha256"]})
    };
    let episode = |value: &Value, title: &str| {
        ok(call(
            &kernel,
            "drama.episodes.create",
            json!({
                "project_ref":project_ref(value),"title":title,"language_tag":"zh-CN","operation_key":title
            }),
        ))
    };
    let first = episode(&project, "第四集");
    let second = episode(&first, "第六集");
    let work = json!({"workspace_id":novel["workspace_id"],"kind":"drama","object_id":project["project"]["project_id"]});
    let reference_of = |entry: &Value| reference(&json!({"revision":entry["document_revision"]}));
    let first_ref = reference_of(&first);
    let second_ref = reference_of(&second);
    let before_canon = canon(&kernel, &work);
    let outside = reference(&document(&kernel, "其他小说正文", "同根不同作品"));
    let mut change = rule("剧本动机", 1);
    change["entity"]["scope"]["packages"] = json!(["drama"]);
    change["entity"]["scope"]["document_ids"] = json!([outside["document_id"]]);
    let mut changes = json!({"work_ref":work,"structure":{
        "expected":{"revision":second["project"]["revision"],"sha256":second["sha256"]},
        "order":[second["episode"]["episode_id"],first["episode"]["episode_id"]]
    },"canon":{
        "expected":before_canon["binding"]["blueprint_ref"],"typed_changes":[change]
    },"documents":[
        {"document_ref":first_ref,"patches":[patch(0,"","EXT. 渡口 - 日\n\n渡船人\n你先走。\n")]},
        {"document_ref":second_ref,"patches":[patch(0,"","EXT. 渡口 - 夜\n\n渡船人\n我认识他。\n")]}
    ]});
    assert_eq!(
        call(&kernel, "work_changes.preview", changes.clone())["error"]["code"],
        "forbidden"
    );
    changes["canon"]["typed_changes"][0]["entity"]["scope"]["document_ids"] =
        json!([first_ref["document_id"]]);
    let applied = ok(call(
        &kernel,
        "work_changes.apply",
        apply_input(&kernel, changes, "drama-apply"),
    ));
    assert_eq!(
        canon(&kernel, &work)["binding"]["blueprint_ref"],
        applied["change"]["canon"]["after"]
    );
    assert_eq!(
        read(&kernel, &first_ref, false)["revision"]["source_format"],
        "fountain"
    );
    assert_eq!(
        read(&kernel, &second_ref, false)["content"],
        "EXT. 渡口 - 夜\n\n渡船人\n我认识他。\n"
    );
    let episode = ok(call(
        &kernel,
        "drama.episodes.get",
        json!({"episode_id":second["episode"]["episode_id"]}),
    ));
    ok(call(
        &kernel,
        "drama.episodes.update",
        json!({
            "project_ref":episode["project_ref"],"episode_id":episode["episode"]["episode_id"],
            "expected":{"revision":episode["episode"]["revision"],"sha256":episode["sha256"]},
            "title":"第六集","plan":"","archived":true,"operation_key":"archive"
        }),
    ));
    let restore = call(
        &kernel,
        "work_changes.restore",
        json!({
            "work_ref":work,"change_ref":applied["change_ref"],"operation_key":"restore"
        }),
    );
    assert_eq!(restore["error"]["code"], "forbidden");
    assert_eq!(
        reference(&read(&kernel, &first_ref, false)),
        applied["change"]["documents"][0]["after"]
    );
}

#[test]
fn drama_episode_directory_trials_archive_reorder_and_undo_with_fountain() {
    let (root, kernel, novel) = setup();
    let project = ok(call(&kernel, "drama.projects.create", json!({
        "title":"雾港","mode":"original","operation_key":"drama-project"
    })));
    let work = json!({"workspace_id":novel["workspace_id"],"kind":"drama",
        "object_id":project["project"]["project_id"]});
    let create = |parent: &Value, title: &str| ok(call(&kernel, "drama.episodes.create", json!({
        "project_ref":{"project_id":work["object_id"],"revision":parent["project"]["revision"],"sha256":parent["sha256"]},
        "title":title,"language_tag":"zh-CN","operation_key":title
    })));
    let first = create(&project, "第四集");
    let second = create(&first, "第六集");
    let first_original = reference(&json!({"revision":first["document_revision"]}));
    let second_ref = reference(&json!({"revision":second["document_revision"]}));
    let earlier = ok(call(&kernel, "work_changes.apply", apply_input(&kernel, json!({
        "work_ref":work,"documents":[{"document_ref":first_original,
            "patches":[patch(0,"","EXT. 堤坝 - DAY\n")]}]
    }), "write-before-archive")));
    let first_ref = earlier["change"]["documents"][0]["after"].clone();
    let baseline_input = json!({"work_ref":work,"selection":{
        "document_ids":[second_ref["document_id"]],"include_episode_directory":true
    }});
    let baseline = ok(call(&kernel, "work_changes.baseline", baseline_input.clone()));
    assert_eq!(baseline["coverage"]["episode_count"], 2);
    let trial = json!({"work_ref":work,"baseline":baseline["baseline"],"parameters":{},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let first = state.episode_directory[0];
            let second = state.episode_directory[1];
            #{
                documents: [#{document_ref: state.documents[0].document_ref,
                    patches: [#{byte_start: 0, byte_end: 0, quote: "", replacement: "INT. 渡口 - NIGHT\n"}]}],
                structure: #{expected: state.structure.expected, episodes: [
                    #{episode_id: second.episode_id, revision: second.revision, sha256: second.sha256, archived: false},
                    #{new_episode: #{title: "第五集", language_tag: "zh-CN", plan: "延迟揭晓"}},
                    #{episode_id: first.episode_id, revision: first.revision, sha256: first.sha256, archived: true,
                        document_ref: first.document_ref}
                ]}
            }
        "#}
    });
    let trial_result = ok(call(&kernel, "work_changes.transform", trial.clone()));
    assert_eq!(trial_result["preview"]["structure"]["next_episodes"][0]["title"], "第六集");
    assert_eq!(trial_result["preview"]["structure"]["next_episodes"][1]["new_episode"]["plan"], "延迟揭晓");
    assert!(trial_result["preview"]["structure"]["next_episodes"][1]["episode_id"].is_null());
    assert_eq!(ok(call(&kernel, "work_changes.baseline", baseline_input.clone())), baseline);
    assert_eq!(trial_result["preview"]["structure"]["next_episodes"][2]["archived"], true);
    assert_eq!(trial_result["preview"]["structure"]["affected_documents"][0]["document_ref"], first_ref);
    let mut invalid = trial_result["change_input"].clone();
    invalid["structure"]["episodes"][2]["episode_id"] = second["episode"]["episode_id"].clone();
    assert_eq!(call(&kernel, "work_changes.preview", invalid)["error"]["code"], "invalid_input");
    let mut wrong_draft = trial_result["change_input"].clone();
    wrong_draft["structure"]["episodes"][2]["document_ref"] = second_ref.clone();
    assert_eq!(call(&kernel, "work_changes.preview", wrong_draft)["error"]["code"], "revision_conflict");
    assert_eq!(read(&kernel, &second_ref, false)["content"], "");

    let apply_request = apply_input(&kernel, trial_result["change_input"].clone(), "archive-and-order");
    let applied = ok(call(&kernel, "work_changes.apply", apply_request.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.apply", apply_request)), applied);
    assert_eq!(applied["change"]["structure"]["after"]["revision_ref"]["revision"],
        second["project"]["revision"].as_u64().unwrap() + 1);
    let new_episode = &applied["change"]["structure"]["episode_lifecycle"][1];
    assert_eq!(new_episode["created"], true);
    let new_id = &new_episode["episode_id"];
    let new_doc = &new_episode["document_ref"];
    let read_episode = |kernel: &Kernel| ok(call(kernel, "drama.episodes.get", json!({"episode_id":new_id})));
    assert_eq!(read_episode(&kernel)["episode"]["plan"], "延迟揭晓");
    assert_eq!(read(&kernel, new_doc, false)["content"], "");
    assert_eq!(read(&kernel, new_doc, false)["revision"]["source_format"], "fountain");
    assert_eq!(read(&kernel, &second_ref, false)["content"], "INT. 渡口 - NIGHT\n");
    let earlier_query = json!({"work_ref":work,"change_ref":earlier["change_ref"]});
    assert_eq!(ok(call(&kernel, "work_changes.review", earlier_query.clone()))
        ["documents"][0]["title"], "第四集");
    assert_eq!(ok(call(&kernel, "work_changes.review", json!({
        "work_ref":work,"change_ref":earlier["change_ref"],"document_id":first_ref["document_id"],
        "side":"after","offset":0
    })))["page"]["content"], "EXT. 堤坝 - DAY\n");
    assert_eq!(call(&kernel, "work_changes.transform", trial)["error"]["code"], "revision_conflict");
    drop(kernel);
    let kernel = open(root.path());
    let history = ok(call(&kernel, "work_changes.review", json!({"work_ref":work,
        "change_ref":applied["change_ref"]})));
    assert_eq!(history["structure"]["next_episodes"][1]["episode_id"], *new_id);
    assert_eq!(history["structure"]["next_episodes"][1]["new_episode"]["plan"], "延迟揭晓");
    let restore_preview = ok(call(&kernel, "work_changes.restore_preview", json!({
        "work_ref":work,"change_ref":applied["change_ref"]
    })));
    assert!(restore_preview["documents"].as_array().unwrap().iter()
        .any(|row| row["document_id"] == new_doc["document_id"]));
    let restore_input = json!({"work_ref":work,"change_ref":applied["change_ref"],"operation_key":"restore-episodes"});
    let restored = ok(call(&kernel, "work_changes.restore", restore_input.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.restore", restore_input)), restored);
    assert_eq!(read(&kernel, &second_ref, false)["content"], "");
    assert_eq!(read_episode(&kernel)["episode"]["archived"], true);
    assert_eq!(read_episode(&kernel)["episode_number"], 3);
    let fixed = ok(call(&kernel, "work_changes.baseline", baseline_input));
    assert_eq!(fixed["references"]["episode_directory"][0]["episode_id"], first["episode"]["episode_id"]);
    assert_eq!(fixed["references"]["episode_directory"][0]["archived"], false);
    assert_eq!(fixed["references"]["episode_directory"][0]["document_ref"], first_ref);
    let redo = ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":restored["change_ref"],"operation_key":"redo-episodes"
    })));
    assert_eq!(read_episode(&kernel)["episode"]["archived"], false);
    assert_eq!(read_episode(&kernel)["episode_number"], 2);
    let current_second = reference(&read(&kernel, &second_ref, false));
    ok(call(&kernel, "documents.save", json!({
        "document_id":new_doc["document_id"],"base_revision_id":new_doc["revision_id"],
        "source_format":"fountain","content":"INT. 渡口 - DAY\n","operation_key":"continue-new-episode"
    })));
    assert_eq!(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":redo["change_ref"],"operation_key":"cannot-archive-edited"
    }))["error"]["code"], "revision_conflict");
    assert_eq!(reference(&read(&kernel, &second_ref, false)), current_second);
}

#[test]
fn video_episode_archive_tracks_its_own_revision_for_undo() {
    let (_root, kernel, _) = setup();
    let project = ok(call(&kernel, "video.projects.create", json!({
        "title":"预演","brief":"","language_tag":"zh-CN","operation_key":"video-project"
    })));
    let work = &project["work_ref"];
    let project_ref = |result: &Value| json!({"video_project_id":work["object_id"],
        "revision":result["project"]["revision"],"sha256":result["sha256"]});
    let episode = ok(call(&kernel, "video.episodes.create", json!({
        "project_ref":project_ref(&project),"title":"首集","brief":"","operation_key":"video-episode"
    })));
    let episode_id = &episode["episode"]["video_episode_id"];
    let bytes = include_bytes!("../../apps/desktop/tests/fixtures/preview.mp4");
    let inline = json!({"filename":"渡口.mp4","sha256":format!("{:x}", Sha256::digest(bytes)),
        "base64":STANDARD.encode(bytes)});
    let scan = ok(call(&kernel, "assets.inspect", json!({"inline_source":inline})));
    let asset = ok(call(&kernel, "assets.import", json!({
        "work_ref":work,"inline_source":inline,
        "expected_file":{"sha256":scan["sha256"],"size_bytes":scan["size_bytes"]},
        "title":"渡口","source":{"source_type":"author_supplied","creator_statement":"隔离样本"},
        "rights_status":"author_owned","redistribution_allowed":true,
        "rights_statement":"隔离测试素材","operation_key":"import-media"
    })));
    let media = ok(call(&kernel, "video.media.save", json!({
        "work_ref":work,"video_episode_id":episode_id,"title":"第一镜","purpose":"previsualization",
        "asset_ref":{"asset_id":asset["asset"]["asset_id"],"revision":1,"sha256":asset["sha256"]},
        "duration_ticks":120,"time_base":{"numerator":1,"denominator":24},"stream_index":0,
        "operation_key":"preview-media"
    })));
    let change = json!({"work_ref":work,"documents":[],"structure":{
        "expected":{"revision":episode["project"]["revision"],"sha256":episode["sha256"]},
        "episodes":[{"episode_id":episode_id,"revision":episode["episode"]["revision"],
            "sha256":episode["episode_sha256"],"archived":true}]
    }});
    let applied = ok(call(&kernel, "work_changes.apply", apply_input(&kernel, change, "archive-video")));
    assert_eq!(applied["change"]["structure"]["before"], applied["change"]["structure"]["after"]);
    let read_media = || ok(call(&kernel, "video.media.get", json!({"work_ref":work,"media_ref":media["media_ref"]})));
    assert_eq!(read_media()["media_ref"], media["media_ref"]);
    let restored = ok(call(&kernel, "work_changes.restore", json!({"work_ref":work,
        "change_ref":applied["change_ref"],"operation_key":"restore-video"})));
    assert_eq!(read_media()["media_ref"], media["media_ref"]);
    let current = ok(call(&kernel, "video.episodes.get", json!({"video_episode_id":episode_id})));
    assert_eq!(current["episode"]["archived"], false);
    ok(call(&kernel, "video.episodes.update", json!({
        "project_ref":current["project_ref"],"video_episode_id":episode_id,
        "expected":{"revision":current["episode"]["revision"],"sha256":current["sha256"]},
        "title":"作者的新集名","brief":"","archived":false,"operation_key":"rename-video"
    })));
    assert_eq!(call(&kernel, "work_changes.restore", json!({"work_ref":work,
        "change_ref":restored["change_ref"],"operation_key":"redo-video"}))["error"]["code"], "revision_conflict");
}

fn patch(start: usize, quote: &str, replacement: &str) -> Value {
    json!({"byte_start":start,"byte_end":start+quote.len(),"quote":quote,"replacement":replacement})
}

fn changes(work: &Value, first: &Value, second: &Value) -> Value {
    json!({"work_ref":work,"documents":[
        {"document_ref":first,"patches":[patch(0, "", "开头"),patch("前🌿".len(), "旧", "新")]},
        {"document_ref":second,"patches":[patch(0, "再", "")]}
    ]})
}

#[test]
fn novel_layout_moves_adds_and_archives_chapters_in_one_reversible_change() {
    let (root, kernel, work) = setup();
    let keep = reference(&document(&kernel, "留存章", "原文"));
    let remove = reference(&document(&kernel, "归档章", "原稿保留"));
    let initial = ok(call(&kernel, "novels.get", json!({})));
    let old_volume = "volume_22222222-2222-4222-8222-222222222222";
    let mut original_chapters = initial["novel"]["chapters"].clone();
    for chapter in original_chapters.as_array_mut().unwrap() {
        chapter["volume_id"] = json!(old_volume);
    }
    ok(call(&kernel, "novels.save_structure", json!({
        "expected":{"revision":initial["revision"],"sha256":initial["sha256"]},
        "volumes":[{"volume_id":old_volume,"title":"原卷"}],
        "chapters":original_chapters,"operation_key":"old-volume"
    })));
    let before = ok(call(&kernel, "novels.get", json!({})));
    let volume = "volume_11111111-1111-4111-8111-111111111111";
    let first_chapter = &before["novel"]["chapters"][0]["chapter_id"];
    let mut input = json!({
        "work_ref":work,
        "documents":[{"document_ref":keep,"patches":[patch(0,"原文","改文")]}],
        "structure":{
            "expected":{"revision":before["revision"],"sha256":before["sha256"]},
            "novel":{
                "volumes":[{"volume_id":volume,"title":"第一卷"}],
                "chapters":[{"chapter_id":first_chapter,"volume_id":volume},
                    {"title":"新章","volume_id":volume}],
                "archive":[remove]
            }
        }
    });
    let mut omitted = input.clone();
    omitted["structure"]["novel"].as_object_mut().unwrap().remove("archive");
    assert_eq!(call(&kernel, "work_changes.preview", omitted)["error"]["code"], "invalid_input");
    let planned = ok(call(&kernel, "work_changes.preview", input.clone()));
    assert_eq!(planned, ok(call(&kernel, "work_changes.preview", input.clone())));
    assert_eq!(planned["preview"]["structure"]["next_chapters"][0]["volume_id"], volume);
    assert_eq!(planned["preview"]["structure"]["archive"][0]["title"], "归档章");
    assert_eq!(ok(call(&kernel, "novels.get", json!({}))), before);
    input["preview_sha256"] = planned["preview"]["preview_sha256"].clone();
    input["operation_key"] = json!("apply-layout");
    let applied = ok(call(&kernel, "work_changes.apply", input.clone()));
    assert_eq!(applied, ok(call(&kernel, "work_changes.apply", input)));
    let current = ok(call(&kernel, "novels.get", json!({})));
    assert_eq!(current["novel"]["chapters"][0]["chapter_id"], *first_chapter);
    assert_eq!(current["novel"]["chapters"][0]["volume_id"], volume);
    let added_id = &current["novel"]["chapters"][1]["document_id"];
    assert_eq!(ok(call(&kernel, "documents.get", json!({"document_id":added_id})))["content"], "");
    assert_eq!(read(&kernel, &keep, false)["content"], "改文");
    let archived = read(&kernel, &remove, false);
    assert_eq!(archived["document"]["archived"], true);
    assert_eq!(archived["content"], "原稿保留");
    let reopened = open(root.path());
    let key = json!({"work_ref":work,"change_ref":applied["change_ref"]});
    let review = ok(call(&reopened, "work_changes.review", key.clone()));
    assert_eq!(review["structure"], planned["preview"]["structure"]);
    let mut restore = key;
    restore["operation_key"] = json!("restore-layout");
    let inverse = ok(call(&reopened, "work_changes.restore", restore));
    assert_eq!(inverse["change"]["restores"], applied["change_ref"]);
    let restored = ok(call(&kernel, "novels.get", json!({})));
    assert_eq!(restored["novel"]["chapters"], before["novel"]["chapters"]);
    assert_eq!(restored["novel"]["volumes"], before["novel"]["volumes"]);
    assert_eq!(read(&kernel, &keep, false)["content"], "原文");
    assert!(read(&kernel, &remove, false)["document"].get("archived").is_none());
    assert_eq!(ok(call(&kernel, "documents.get", json!({"document_id":added_id})))["document"]["archived"], true);
    let redone = ok(call(&reopened, "work_changes.restore", json!({
        "work_ref":work,"change_ref":inverse["change_ref"],"operation_key":"redo-layout"
    })));
    let added = ok(call(&kernel, "documents.get", json!({"document_id":added_id})));
    ok(call(&kernel, "documents.save", json!({
        "document_id":added_id,"base_revision_id":added["revision"]["revision_id"],
        "source_format":"markdown","content":"新章续写","operation_key":"advance-added"
    })));
    let blocked = call(&reopened, "work_changes.restore", json!({
        "work_ref":work,"change_ref":redone["change_ref"],"operation_key":"stale-layout"
    }));
    assert_eq!(blocked["error"]["code"], "revision_conflict");
    assert_eq!(read(&kernel, &keep, false)["content"], "改文");
    assert_eq!(read(&kernel, &remove, false)["document"]["archived"], true);
}

fn apply_input(kernel: &Kernel, mut input: Value, key: &str) -> Value {
    let preview = ok(call(kernel, "work_changes.preview", input.clone()));
    input["preview_sha256"] = preview["preview"]["preview_sha256"].clone();
    input["operation_key"] = json!(key);
    input
}

#[test]
fn previews_applies_and_restores_exact_revisions_after_reopen() {
    let (root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&kernel, "第二章", "再看"));
    let input = changes(&work, &first, &second);
    let apply = apply_input(&kernel, input.clone(), "apply");
    let preview = ok(call(&kernel, "work_changes.preview", input))["preview"].clone();
    assert_eq!(
        preview["documents"][0]["result_sha256"],
        format!("{:x}", Sha256::digest("开头前🌿新\r\n末"))
    );
    assert_eq!(
        read(&kernel, &first, false)["revision"]["sha256"],
        first["sha256"]
    );
    assert_eq!(
        read(&kernel, &second, false)["revision"]["sha256"],
        second["sha256"]
    );

    let result = call(&kernel, "work_changes.apply", apply.clone());
    let saved = ok(result.clone());
    assert_eq!(read(&kernel, &first, false)["content"], "开头前🌿新\r\n末");
    assert_eq!(read(&kernel, &second, false)["content"], "看");
    assert_eq!(saved["change"]["documents"][0]["before"], first);
    assert_eq!(saved["change"]["documents"][1]["before"], second);
    drop(kernel);
    let kernel = open(root.path());
    let fixed = json!({"work_ref":work,"change_ref":saved["change_ref"]});
    assert_eq!(ok(call(&kernel, "work_changes.get", fixed.clone())), saved);
    assert_eq!(call(&kernel, "work_changes.apply", apply.clone()), result);
    let mut different = apply;
    different["preview_sha256"] = json!("0".repeat(64));
    assert_eq!(
        call(&kernel, "work_changes.apply", different)["error"]["code"],
        "idempotency_conflict"
    );

    let mut restore = fixed.clone();
    restore["operation_key"] = json!("restore");
    let restored = ok(call(&kernel, "work_changes.restore", restore.clone()));
    assert_eq!(restored["change"]["restores"], saved["change_ref"]);
    assert_eq!(read(&kernel, &first, false)["content"], "前🌿旧\r\n末");
    assert_eq!(read(&kernel, &second, false)["content"], "再看");
    assert_ne!(reference(&read(&kernel, &first, false)), first);
    assert_eq!(
        read(&kernel, &saved["change"]["documents"][0]["after"], true)["content"],
        "开头前🌿新\r\n末"
    );
    assert_eq!(ok(call(&kernel, "work_changes.restore", restore)), restored);
    assert_eq!(ok(call(&kernel, "work_changes.get", fixed)), saved);
}

#[test]
fn history_lists_only_verified_changes_for_the_selected_work_and_document() {
    let (root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&kernel, "第二章", "再看"));
    let unrelated = reference(&document(&kernel, "第三章", "独立正文"));
    let query = json!({"work_ref":work,"document_id":first["document_id"],"limit":1});
    assert_eq!(
        ok(call(&kernel, "work_changes.list", query.clone()))["changes"],
        json!([])
    );
    let apply = apply_input(&kernel, changes(&work, &first, &second), "apply");
    let saved = ok(call(&kernel, "work_changes.apply", apply));
    let restore = |reference: &Value, key| json!({"work_ref":work,"change_ref":reference,"operation_key":key});
    let reversed = ok(call(
        &kernel,
        "work_changes.restore",
        restore(&saved["change_ref"], "restore"),
    ));
    drop(kernel);
    let kernel = open(root.path());
    let first_page = ok(call(&kernel, "work_changes.list", query.clone()));
    let mut second_query = query;
    second_query["cursor"] = first_page["next_cursor"].clone();
    let second_page = ok(call(&kernel, "work_changes.list", second_query.clone()));
    let rows = [&first_page["changes"][0], &second_page["changes"][0]];
    let original = rows.iter().find(|row| row["restores"].is_null()).unwrap();
    let reversal = rows.iter().find(|row| row["restores"].is_object()).unwrap();
    assert_eq!(original["change_ref"], saved["change_ref"]);
    assert_eq!(reversal["change_ref"], reversed["change_ref"]);
    assert_eq!(reversal["restores"], original["change_ref"]);
    assert_eq!(
        original["document_ids"],
        json!([first["document_id"], second["document_id"]])
    );
    assert_eq!(
        ok(call(
            &kernel,
            "work_changes.get",
            json!({
                "work_ref":work,"change_ref":original["change_ref"]
            })
        )),
        saved
    );

    let sibling = ok(call(
        &kernel,
        "video.projects.create",
        json!({
            "title":"同根另一作品","brief":"","language_tag":"zh-CN","operation_key":"sibling"
        }),
    ));
    for query in [
        json!({"work_ref":sibling["work_ref"]}),
        json!({"work_ref":work,"document_id":unrelated["document_id"]}),
    ] {
        assert_eq!(
            ok(call(&kernel, "work_changes.list", query))["changes"],
            json!([])
        );
    }

    ok(call(
        &kernel,
        "work_changes.restore",
        restore(&reversed["change_ref"], "redo"),
    ));
    assert_eq!(
        call(&kernel, "work_changes.list", second_query)["error"]["code"],
        "cursor_invalid"
    );
    let id = saved["change_ref"]["change_id"].as_str().unwrap();
    let path = root
        .path()
        .join(".hetu/work-changes")
        .join(format!("{id}.json"));
    let mut changed = saved["change"].clone();
    changed["created_at"] = json!("invalid date");
    std::fs::write(path, serde_json::to_vec(&changed).unwrap()).unwrap();
    assert_eq!(
        call(&kernel, "work_changes.list", json!({"work_ref":work}))["error"]["code"],
        "hetu.integrity_failure"
    );
}

#[test]
fn history_reviews_fixed_utf8_pages_and_scopes_the_handoff() {
    let (_root, kernel, work) = setup();
    let original = "旧🌿".repeat(4500);
    let candidate = "新".to_owned() + &original["旧".len()..];
    let document = reference(&document(&kernel, "长章", &original));
    let unrelated = reference(&self::document(&kernel, "另一章", "留存"));
    let grouped = json!({"work_ref":work, "documents":[{
        "document_ref":document, "patches":[patch(0, "旧", "新")]
    }]});
    let apply = apply_input(&kernel, grouped, "apply-long");
    let saved = ok(call(&kernel, "work_changes.apply", apply));
    let key = json!({"work_ref":work,"change_ref":saved["change_ref"]});
    let review = ok(call(&kernel, "work_changes.review", key.clone()));
    assert_eq!(
        review["documents"],
        json!([{"document_id":document["document_id"],"title":"长章"}])
    );
    let handoff = ok(call(
        &kernel,
        "handoffs.get",
        json!({
            "view_kind":"work_changes","object_ref":key
        }),
    ));
    assert!(
        handoff["fixed_refs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|fixed| {
                fixed["kind"] == "work_change" && fixed["change_ref"] == saved["change_ref"]
            })
    );
    assert!(
        handoff["direct_actions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|action| { action["name"] == "hetu.work_changes.review" })
    );
    for (side, expected) in [("before", original), ("after", candidate)] {
        let mut query = key.clone();
        query["document_id"] = document["document_id"].clone();
        query["side"] = json!(side);
        let mut offset = 0;
        let mut reconstructed = String::new();
        loop {
            query["offset"] = json!(offset);
            let response = ok(call(&kernel, "work_changes.review", query.clone()));
            let page = &response["page"];
            assert_eq!(response["side"], side);
            assert_eq!(page["range"]["byte_start"], offset);
            assert_eq!(page["sha256"], response["document_ref"]["sha256"]);
            reconstructed.push_str(page["content"].as_str().unwrap());
            let Some(next) = page["next_range"]["byte_start"].as_u64() else {
                break;
            };
            assert!(next > offset);
            offset = next;
        }
        assert!(offset > 0);
        assert_eq!(reconstructed, expected);
    }
    let mut query = key.clone();
    query["document_id"] = unrelated["document_id"].clone();
    query["side"] = json!("before");
    assert_eq!(
        call(&kernel, "work_changes.review", query)["error"]["code"],
        "not_found"
    );
    assert_eq!(
        ok(call(&kernel, "work_changes.restore_preview", key.clone()))["documents"],
        review["documents"]
    );
    save_newer(
        &kernel,
        &saved["change"]["documents"][0]["after"],
        "later-edit",
    );
    assert_eq!(
        call(&kernel, "work_changes.restore_preview", key.clone())["error"]["code"],
        "revision_conflict"
    );
    assert_eq!(ok(call(&kernel, "work_changes.review", key)), review);
}

#[test]
fn invalid_patches_and_a_stale_target_never_publish_the_other_document() {
    let (_root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&kernel, "第二章", "再看"));
    let input = changes(&work, &first, &second);
    for (patches, code) in [
        (json!([patch(1, "", "插入")]), "hetu.invalid_source_ref"),
        (json!([patch(0, "错", "插入")]), "hetu.invalid_source_ref"),
        (json!([patch(0, "再", "再")]), "invalid_input"),
        (
            json!([patch(0, "再", ""), patch(0, "", "插入")]),
            "invalid_input",
        ),
        (
            json!([patch(3, "看", "新"), patch(0, "再", "")]),
            "invalid_input",
        ),
        (json!([patch(0, "再", "\0")]), "invalid_input"),
    ] {
        let mut candidate = input.clone();
        candidate["documents"][1]["patches"] = patches;
        assert_eq!(
            call(&kernel, "work_changes.preview", candidate)["error"]["code"],
            code
        );
    }
    let mut duplicate = input.clone();
    duplicate["documents"][1] = input["documents"][0].clone();
    assert_eq!(
        call(&kernel, "work_changes.preview", duplicate)["error"]["code"],
        "invalid_input"
    );
    let mut another_work = input.clone();
    another_work["work_ref"]["workspace_id"] =
        json!("workspace_00000000-0000-4000-8000-000000000001");
    assert_eq!(
        call(&kernel, "work_changes.preview", another_work)["error"]["code"],
        "forbidden"
    );

    let apply = apply_input(&kernel, input, "apply");
    let mut different = apply.clone();
    different["documents"][1]["patches"][0]["replacement"] = json!("新的");
    assert_eq!(
        call(&kernel, "work_changes.apply", different)["error"]["code"],
        "revision_conflict"
    );
    assert_eq!(reference(&read(&kernel, &second, false)), second);
    save_newer(&kernel, &second, "concurrent");
    assert_eq!(
        call(&kernel, "work_changes.apply", apply)["error"]["code"],
        "revision_conflict"
    );
    assert_eq!(reference(&read(&kernel, &first, false)), first);
    assert_eq!(read(&kernel, &second, false)["content"], "作者的新修订");
}

#[test]
fn a_fixed_confirm_plan_commits_as_agent_and_refuses_a_stale_group_restore() {
    let (root, kernel, work) = setup();
    let first = reference(&document(&kernel, "第一章", "前🌿旧\r\n末"));
    let second = reference(&document(&kernel, "第二章", "再看"));
    let settings = root.path().join("settings");
    let preferences = LocalSettings::open(&settings).unwrap();
    let before = preferences
        .host(json!({"method":"get","input":{}}))
        .unwrap();
    preferences.host(json!({"method":"update","input":{
        "expected_revision":before["revision"],"patch":{"execution_mode":"confirm"},"operation_key":"mode"
    }})).unwrap();
    let execution = WorkspaceExecution::open(&settings, "generic").unwrap();
    let mut input = changes(&work, &first, &second);
    let preview =
        ok(execution
            .request_workspace(root.path(), request("work_changes.preview", input.clone())));
    input["preview_sha256"] = preview["preview"]["preview_sha256"].clone();
    input["operation_key"] = json!("apply");
    let command = request("work_changes.apply", input);
    assert_eq!(
        execution.request_workspace(root.path(), command.clone())["error"]["code"],
        "hetu.execution_confirmation_required"
    );
    let plan = ok(execution.request(request("execution.prepare", json!({
        "workspace_path":root.path(),"commands":[command],"operation_key":"prepare","summary":"两章同组修改"
    }))));
    let plan_ref = json!({"plan_id":plan["plan_id"],"sha256":plan["sha256"]});
    ok(execution.request(request("execution.record_confirmation", json!({
        "plan_ref":plan_ref,"decision":"confirm","user_instruction":"测试夹具确认两章修改","operation_key":"confirm"
    }))));
    let result = ok(execution.request(request("execution.execute", json!({"plan_ref":plan_ref}))));
    let changed = &result["results"][0]["data"];
    assert_eq!(
        read(&kernel, &first, false)["revision"]["origin_kind"],
        "agent"
    );
    assert_eq!(read(&kernel, &second, false)["content"], "看");
    save_newer(
        &kernel,
        &changed["change"]["documents"][1]["after"],
        "concurrent",
    );
    let restore = call(
        &kernel,
        "work_changes.restore",
        json!({
            "work_ref":work,"change_ref":changed["change_ref"],"operation_key":"restore"
        }),
    );
    assert_eq!(restore["error"]["code"], "revision_conflict");
    assert_eq!(read(&kernel, &first, false)["content"], "开头前🌿新\r\n末");
}
