use hetu_core::Kernel;
use serde_json::{Value, json};

fn call(kernel: &Kernel, action: &str, input: Value) -> Value {
    kernel.request(json!({"action":action,"contract_revision":"1","input":input}))
}
fn fixture(path: &std::path::Path) -> (Kernel, Value) {
    let k = Kernel::open(json!({"workspace_path":path,"mode":"author","create":{"title":"开放核心验证","locale":"zh-CN","operation_key":"init"}})).unwrap();
    let work = call(&k, "hetu.works.list", json!({}))["data"]["works"][0]["work_ref"].clone();
    (k, work)
}
fn context(work: &Value) -> Value {
    json!({"plugin_id":"org.test.open","package_sha256":"a".repeat(64),"work_ref":work,
        "types":[{"kind":"plan","schema_version":"1","schema":{"type":"object","required":["text"],"properties":{"text":{"type":"string"}},"additionalProperties":false}}]})
}
fn request(k: &Kernel, context: &Value, action: &str, input: Value) -> Value {
    k.open_plugin_request(json!({"context":context,"request":{"action":action,"contract_revision":"1","input":input}}))
}

#[test]
fn fixed_plugin_blob_chunks_are_exact_bounded_and_work_scoped() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};
    let folder = tempfile::tempdir().unwrap();
    let (k, work) = fixture(folder.path());
    let ctx = context(&work);
    let mut raw = vec![37u8; 150_019];
    raw[..12].copy_from_slice(b"RIFF\x00\x00\x10\x00WAVE");
    let file_sha = format!("{:x}", Sha256::digest(&raw));
    let inline = json!({"filename":"声音字节.wav","base64":STANDARD.encode(&raw),"sha256":file_sha});
    let scan = call(&k, "hetu.assets.inspect", json!({"inline_source":inline}));
    assert_eq!(scan["status"], "succeeded", "{scan}");
    let imported = call(&k, "hetu.assets.import", json!({"work_ref":work,"inline_source":inline,
        "expected_file":{"sha256":file_sha,"size_bytes":raw.len()},"title":"固定声音",
        "source":{"source_type":"author_supplied","creator_statement":"格式验收样本，非真实语音"},
        "rights_status":"unknown","redistribution_allowed":false,"rights_statement":"","operation_key":"blob-import"}));
    assert_eq!(imported["status"], "succeeded", "{imported}");
    let asset = &imported["data"];
    let source = json!({"kind":"asset","work_ref":work,"asset_id":asset["asset"]["asset_id"],
        "revision":asset["asset"]["revision"],"sha256":asset["sha256"]});
    let mut bytes = Vec::new();
    let mut offset = 0;
    loop {
        let r = request(&k, &ctx, "hetu.extensions.sources.read_blob", json!({"source_ref":source,"offset":offset,"max_bytes":65536}));
        assert_eq!(r["status"], "succeeded", "{r}");
        let data = &r["data"];
        let part = STANDARD.decode(data["base64"].as_str().unwrap()).unwrap();
        assert_eq!(data["sha256"], file_sha);
        assert_eq!(data["chunk_sha256"], format!("{:x}", Sha256::digest(&part)));
        assert!(data.get("path").is_none());
        bytes.extend(part);
        if data["next_offset"].is_null() { break; }
        offset = data["next_offset"].as_u64().unwrap();
    }
    assert_eq!(bytes, raw);
    for input in [json!({"source_ref":source,"offset":raw.len()}),json!({"source_ref":source,"max_bytes":0}),
        json!({"source_ref":source,"max_bytes":131073}),json!({"source_ref":source,"file_path":"/etc/passwd"})] {
        let rejected = request(&k,&ctx,"hetu.extensions.sources.read_blob",input);
        assert_ne!(rejected["status"], "succeeded", "{rejected}");
        assert!(rejected["error"]["code"].is_string());
    }
    let mut stale = source.clone(); stale["sha256"] = json!("b".repeat(64));
    assert_ne!(request(&k,&ctx,"hetu.extensions.sources.read_blob",json!({"source_ref":stale}))["status"],"succeeded");
    let other = call(&k,"hetu.video.projects.create",json!({"title":"独立视频","brief":"不共享读取范围","language_tag":"zh-CN","operation_key":"other"}));
    assert_eq!(other["status"],"succeeded","{other}");
    let other_ctx = context(&other["data"]["work_ref"]);
    assert_ne!(request(&k,&other_ctx,"hetu.extensions.sources.read_blob",json!({"source_ref":source}))["status"],"succeeded");
    let path = asset["asset"]["blob"]["path"].as_str().unwrap();
    std::fs::write(folder.path().join(path), vec![0u8;raw.len()]).unwrap();
    assert_ne!(request(&k,&ctx,"hetu.extensions.sources.read_blob",json!({"source_ref":source}))["status"],"succeeded");
}

#[test]
fn open_sdk_reuses_novel_and_document_services_without_plugin_grants() {
    let folder = tempfile::tempdir().unwrap();
    let (k, work) = fixture(folder.path());
    let ctx = context(&work);
    let catalog = request(&k, &ctx, "hetu.plugins.catalog", json!({}));
    assert_eq!(catalog["status"], "succeeded", "{catalog}");
    assert_eq!(catalog["data"]["access_mode"], "open");
    assert!(
        catalog["data"]["core_actions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["name"] == "hetu.documents.rename")
    );
    let chapter = request(
        &k,
        &ctx,
        "hetu.documents.create",
        json!({"kind":"novel_chapter","title":"旧章名","source_format":"markdown","content":"灯塔 🌿\n江岚","operation_key":"create"}),
    );
    assert_eq!(chapter["status"], "succeeded", "{chapter}");
    let id = chapter["data"]["document"]["document_id"].clone();
    let input = json!({"document_id":id,"base_revision_id":chapter["data"]["revision"]["revision_id"],"title":"正式章名","operation_key":"rename"});
    let renamed = request(&k, &ctx, "hetu.documents.rename", input.clone());
    assert_eq!(renamed["status"], "succeeded", "{renamed}");
    assert_eq!(
        renamed["data"]["revision"]["sha256"],
        chapter["data"]["revision"]["sha256"]
    );
    assert_eq!(
        request(&k, &ctx, "hetu.documents.rename", input.clone()),
        renamed
    );
    let mut stale = input;
    stale["operation_key"] = json!("stale");
    assert_eq!(
        request(&k, &ctx, "hetu.documents.rename", stale)["error"]["code"],
        "revision_conflict"
    );
    let read = call(&k, "hetu.documents.get", json!({"document_id":id}));
    assert_eq!(read["data"]["content"], "灯塔 🌿\n江岚");
    assert_eq!(read["data"]["document"]["title"], "正式章名");
    let snapshot = request(&k, &ctx, "hetu.novels.snapshot", json!({}));
    assert_eq!(snapshot["status"], "succeeded", "{snapshot}");
    assert_eq!(snapshot["data"]["document_count"], 1);
    assert_eq!(snapshot["data"]["word_count"], 5);
    assert_eq!(
        snapshot["data"]["documents"][0]["source_ref"]["revision_id"],
        renamed["data"]["revision"]["revision_id"]
    );
    // 无专业类型的插件也可以使用小说核心，不需要虚构数据类型申请权限。
    let mut compute = ctx.clone();
    compute["types"] = json!([]);
    assert_eq!(
        request(&k, &compute, "hetu.novels.get", json!({}))["status"],
        "succeeded"
    );
}

#[test]
fn open_objects_keep_schema_cas_owner_and_original_operation() {
    let folder = tempfile::tempdir().unwrap();
    let (k, work) = fixture(folder.path());
    let ctx = context(&work);
    let input = json!({"kind":"plan","title":"规划","schema_version":"1","content":{"text":"起点"},"source_refs":[],"expected_revision":0,"expected_sha256":"","operation_key":"save"});
    let saved = request(&k, &ctx, "hetu.extensions.objects.save", input.clone());
    assert_eq!(saved["status"], "succeeded", "{saved}");
    assert_eq!(
        request(&k, &ctx, "hetu.extensions.objects.save", input.clone()),
        saved
    );
    let mut changed = input;
    changed["content"]["text"] = json!("不同输入");
    assert_eq!(
        request(&k, &ctx, "hetu.extensions.objects.save", changed)["error"]["code"],
        "idempotency_conflict"
    );
    let mut other = ctx.clone();
    other["plugin_id"] = json!("org.test.other");
    assert_eq!(
        request(&k, &other, "hetu.extensions.objects.list", json!({}))["data"]["objects"],
        json!([])
    );
    let get = json!({"object_id":saved["data"]["object"]["object_id"],"revision":1});
    assert_eq!(
        request(&k, &ctx, "hetu.extensions.objects.get", get)["data"]["sha256"],
        saved["data"]["sha256"]
    );
    let malformed = request(
        &k,
        &ctx,
        "hetu.extensions.objects.save",
        json!({"kind":"plan","title":"坏数据","schema_version":"1","content":{"unknown":true},"source_refs":[],"expected_revision":0,"expected_sha256":"","operation_key":"bad"}),
    );
    assert_ne!(malformed["status"], "succeeded");
}

#[test]
fn schema_field_replacement_checks_result_size_before_saving() {
    let folder = tempfile::tempdir().unwrap();
    let (kernel, work) = fixture(folder.path());
    let mut context = context(&work);
    context["types"][0]["work_change_candidate_mode"] = json!("schema");
    context["types"][0]["schema"]["properties"]["archive"] = json!({"type":"string"});
    let save = |input| request(&kernel, &context, "hetu.extensions.objects.save", input);
    let original = save(json!({
        "kind":"plan", "title":"长规划", "schema_version":"1",
        "content":{"text":"原句","archive":"a".repeat(900 * 1024)},
        "expected_revision":0, "expected_sha256":"", "operation_key":"create-large-plan"
    }));
    assert_eq!(original["status"], "succeeded");
    let object_id = &original["data"]["object"]["object_id"];
    let replacement = json!({
        "object_id":object_id, "kind":"plan", "title":"长规划", "schema_version":"1",
        "content_patches":[{"path":"/text","before":"原句","after":"b".repeat(140 * 1024)}],
        "expected_revision":1, "expected_sha256":original["data"]["sha256"], "operation_key":"replace-field"
    });
    assert_eq!(save(replacement.clone())["error"]["code"], "hetu.budget_exceeded");
    let mut valid = replacement;
    valid["content_patches"][0]["after"] = json!("新句");
    let result = save(valid.clone());
    assert_eq!(result["status"], "succeeded");
    assert_eq!(result["data"]["object"]["revision"], 2);
    assert_eq!(result["data"]["object"]["content"]["text"], "新句");
    assert_eq!(result["data"]["object"]["content"]["archive"], original["data"]["object"]["content"]["archive"]);
    assert_eq!(save(valid), result);
}

#[test]
fn open_sdk_reads_fixed_other_owner_without_transferring_write_ownership() {
    let folder = tempfile::tempdir().unwrap();
    let (k, work) = fixture(folder.path());
    let producer = context(&work);
    let mut consumer = producer.clone();
    consumer["plugin_id"] = json!("org.test.consumer");
    consumer["types"] = json!([]);
    let saved = request(&k, &producer, "hetu.extensions.objects.save", json!({"kind":"plan","title":"上游依据","schema_version":"1","content":{"text":"固定结论"},"source_refs":[],"expected_revision":0,"expected_sha256":"","operation_key":"basis-create"}));
    assert_eq!(saved["status"], "succeeded", "{saved}");
    let read = json!({"owner_plugin_id":"org.test.open","object_id":saved["data"]["object"]["object_id"],"revision":1});
    let first = request(&k, &consumer, "hetu.extensions.objects.get", read.clone());
    assert_eq!(first["data"], saved["data"], "{first}");
    let updated = request(&k, &producer, "hetu.extensions.objects.save", json!({"object_id":saved["data"]["object"]["object_id"],"kind":"plan","title":"上游新版","schema_version":"1","content":{"text":"新的结论"},"source_refs":[],"expected_revision":1,"expected_sha256":saved["data"]["sha256"],"operation_key":"basis-update"}));
    assert_eq!(updated["status"], "succeeded", "{updated}");
    assert_eq!(request(&k, &consumer, "hetu.extensions.objects.get", read.clone())["data"], first["data"]);
    let mut missing_revision = read.clone();
    missing_revision.as_object_mut().unwrap().remove("revision");
    assert_ne!(request(&k, &consumer, "hetu.extensions.objects.get", missing_revision)["status"], "succeeded");
    let mut wrong_owner = read.clone();
    wrong_owner["owner_plugin_id"] = json!("org.test.wrong");
    assert_ne!(request(&k, &consumer, "hetu.extensions.objects.get", wrong_owner)["status"], "succeeded");
    let mut wrong_work = consumer.clone();
    wrong_work["work_ref"]["object_id"] = json!("novel_11111111-1111-4111-8111-111111111111");
    assert_ne!(request(&k, &wrong_work, "hetu.extensions.objects.get", read.clone())["status"], "succeeded");
    assert_ne!(request(&k, &consumer, "hetu.extensions.objects.get", json!({"object_id":read["object_id"],"revision":1}))["status"], "succeeded");
    let mut forged = updated["data"]["object"].clone();
    forged["owner_plugin_id"] = json!("org.test.open");
    assert_ne!(request(&k, &consumer, "hetu.extensions.objects.save", forged)["status"], "succeeded");
}
