use base64::{Engine, engine::general_purpose::STANDARD};
use hetu_core::{Kernel, collaboration::CollaborationHub};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const LIN: &str = "character_11111111-1111-4111-8111-111111111111";
const TOWER: &str = "location_22222222-2222-4222-8222-222222222222";
const HOME: &str = "location_33333333-3333-4333-8333-333333333333";
fn call(k: &Kernel, name: &str, input: Value) -> Value {
    k.request(json!({"action":format!("hetu.{name}"),"contract_revision":"1","input":input}))
}
fn data(result: Value) -> Value {
    assert!(
        matches!(result["status"].as_str(), Some("succeeded" | "partial")),
        "{result}"
    );
    result["data"].clone()
}
fn setup() -> (tempfile::TempDir, Kernel, Value, Vec<Value>) {
    let root = tempfile::tempdir().unwrap();
    let k = Kernel::open(json!({"workspace_path":root.path(),"mode":"author","create":{"title":"雾港短剧","locale":"zh-CN","operation_key":"init"}})).unwrap();
    let bp = data(call(&k, "blueprints.get", json!({})));
    data(call(
        &k,
        "blueprints.save",
        json!({"expected":{"revision":bp["revision"],"sha256":bp["sha256"]},"operation_key":"bible","typed_changes":[
            {"type":"upsert_character","entity":{"character_id":LIN,"name":"林舟","aliases":[],"description":"","traits":[],"facts":[],"archived":false}},
            {"type":"upsert_location","entity":{"location_id":TOWER,"name":"灯塔","aliases":[],"interior_exterior":"exterior","description":"","archived":false}},
            {"type":"upsert_location","entity":{"location_id":HOME,"name":"旧宅","aliases":[],"interior_exterior":"interior","description":"","archived":false}}
        ]}),
    ));
    let mut docs = Vec::new();
    for (i, content) in [
        "# 灯塔 — 夜\r\n\r\n林舟推开门。👩🏽‍💻\r\n\r\n林舟走出灯塔。\r\n",
        "# 旧宅\n\n林舟走进旧宅。\n\n没有结构提示。\n",
    ]
    .iter()
    .enumerate()
    {
        docs.push(data(call(&k,"documents.create",json!({"kind":"novel_chapter","title":format!("第{}章",i+1),"source_format":"markdown","content":content,"operation_key":format!("doc-{i}")}))));
    }
    let sources: Vec<_> = docs.iter().map(|d|json!({"document_id":d["document"]["document_id"],"revision_id":d["revision"]["revision_id"],"sha256":d["revision"]["sha256"]})).collect();
    let p = data(call(&k,"plot.extract",json!({"document_revisions":sources,"blueprint_revision":2,"options":{},"save_result":true,"operation_key":"plot"})))["plot"].clone();
    (root, k, p, docs)
}
fn confirmed(k: &Kernel, p: &Value, docs: &[Value]) -> Value {
    let corrections: Vec<_> = p["nodes"].as_array().unwrap().iter().map(|n| {
        let first=n["source_refs"][0]["document_id"]==docs[0]["document"]["document_id"];
        json!({"type":"update_node","node_id":n["node_id"],"kind":n["kind"],"entity_refs":[LIN],"location_ref":if first {TOWER} else {HOME},"time_ref":null,"speaker_ref":null,"time_of_day":if first {"night"} else {"unknown"},"verification":"confirmed"})
    }).collect();
    data(call(k,"plot.correct",json!({"plot_revision_id":p["plot_revision_id"],"corrections":corrections,
        "operation_key":format!("confirm-{}", p["plot_revision_id"].as_str().unwrap())})))["plot"].clone()
}
fn build(k: &Kernel, p: &Value, key: &str) -> Value {
    data(call(
        k,
        "drama.build_skeleton",
        json!({"plot_revision_id":p["plot_revision_id"],"blueprint_revision":p["blueprint_revision"],"episode_options":{},"operation_key":key}),
    ))
}
fn script_input(s: &Value, language: &str, key: &str) -> Value {
    json!({"skeleton_ref":{"skeleton_id":s["skeleton"]["skeleton_id"],"revision":s["skeleton"]["revision"],"sha256":s["sha256"]},"title":"雾港 👩🏽‍💻","language_tag":language,"operation_key":key})
}

fn document_ref(saved: &Value) -> Value {
    let revision = &saved["revision"];
    json!({"document_id":revision["document_id"],"revision_id":revision["revision_id"],"sha256":revision["sha256"]})
}

fn drama_project_ref(saved: &Value) -> Value {
    let project = &saved["project"];
    json!({"project_id":project["project_id"],"revision":project["revision"],"sha256":saved["sha256"]})
}

#[test]
fn impact_follows_fixed_sources_and_stops_when_review_basis_changes() {
    let (_root, k, plot, docs) = setup();
    let skeleton = build(&k, &confirmed(&k, &plot, &docs), "impact-skeleton");
    let source = &skeleton["skeleton"]["episodes"][0]["scenes"][0]["source_refs"][0];
    let original = docs.iter().map(document_ref)
        .find(|reference| reference["document_id"] == source["document_id"]).unwrap();
    let script = data(call(&k, "drama.create_script", script_input(&skeleton, "zh-CN", "impact-script")));
    let script_ref = document_ref(&script);
    let drama = data(call(&k, "drama.projects.create", json!({"title":"雾港改编","operation_key":"impact-drama"})));
    let attached = data(call(&k, "drama.projects.attach", json!({
        "project_ref":drama_project_ref(&drama),"document_id":script_ref["document_id"],
        "title":"映射集","operation_key":"impact-attach"
    })));
    let unmapped = data(call(&k, "drama.episodes.create", json!({
        "project_ref":drama_project_ref(&attached),"title":"未登记场次来源","language_tag":"zh-CN","operation_key":"impact-new-episode"
    })));
    let works = |kind| data(call(&k, "works.list", json!({"kind":kind})))["works"][0]["fixed_ref"].clone();
    let novel = works("novel");
    let drama = works("drama");
    let adaptation = data(call(&k, "work_links.create", json!({
        "source_ref":novel,"target_ref":drama,"relation":"adaptation","operation_key":"impact-adaptation"
    })));
    let video = data(call(&k, "video.projects.create", json!({
        "title":"雾港试剪","brief":"","language_tag":"zh-CN","operation_key":"impact-video"
    })));
    let video_work = &video["work_ref"];
    let episode = data(call(&k, "video.episodes.create", json!({
        "project_ref":{"video_project_id":video_work["object_id"],"revision":video["project"]["revision"],"sha256":video["sha256"]},
        "title":"渡口","brief":"","operation_key":"impact-video-episode"
    })));
    let video_episode = &episode["episode"]["video_episode_id"];
    let production = data(call(&k, "work_links.create", json!({
        "source_ref":drama,"target_ref":works("video"),"relation":"production","operation_key":"impact-production"
    })));
    let scenes = data(call(&k, "documents.scene_index", json!({
        "work_ref":drama["work_ref"],"document_id":script_ref["document_id"],"revision_id":script_ref["revision_id"],
        "sha256":script_ref["sha256"]
    })));
    let scene_range = &scenes["scenes"][0]["range"];
    let mp4 = include_bytes!("../../apps/desktop/tests/fixtures/preview.mp4");
    let hash = format!("{:x}", Sha256::digest(mp4));
    let import_asset = |title: &str, key: &str| {
        let saved = data(call(&k, "assets.import", json!({
            "work_ref":video_work,"inline_source":{"filename":"渡口.mp4","sha256":hash,"base64":STANDARD.encode(mp4)},
            "expected_file":{"sha256":hash,"size_bytes":mp4.len()},"title":title,
            "source":{"source_type":"author_supplied","creator_statement":"隔离验证样本"},
            "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"允许验证样本交付",
            "operation_key":key
        })));
        json!({"asset_id":saved["asset"]["asset_id"],"revision":saved["asset"]["revision"],"sha256":saved["sha256"]})
    };
    let asset_ref = import_asset("渡口", "impact-asset");
    let recut_asset_ref = import_asset("渡口续剪", "impact-recut-asset");
    let save_media = |title, detail: Value| {
        let mut input = json!({"work_ref":video_work,"video_episode_id":video_episode,"asset_ref":asset_ref,
            "title":title,"purpose":"clip","stream_index":0,"time_base":{"numerator":1,"denominator":1000},
            "duration_ticks":2000,"operation_key":title});
        input.as_object_mut().unwrap().extend(detail.as_object().unwrap().clone());
        data(call(&k, "video.media.save", input))["media_ref"].clone()
    };
    let direct = save_media("原场次片段", json!({
        "script_scene":{"work_ref":drama["work_ref"],"document_ref":script_ref,"range":scene_range}
    }));
    let clip = |source: &Value, from: [u64; 2], to: [u64; 2]| json!({
        "source_media_ref":source,"source_range":{"start_tick":from[0],"end_tick":from[1]},
        "output_range":{"start_tick":to[0],"end_tick":to[1]}
    });
    let edit = save_media("部分复用", json!({"asset_ref":recut_asset_ref,
        "clip_mappings":[clip(&direct, [500, 1500], [0, 1000])]}));
    let nested = save_media("二次复用", json!({"asset_ref":recut_asset_ref,"clip_mappings":[
        clip(&edit, [0, 500], [0, 1000]), clip(&edit, [500, 1000], [1000, 2000])
    ]}));
    let adjacent = save_media("相邻无关剪辑", json!({"asset_ref":recut_asset_ref,
        "clip_mappings":[clip(&edit, [1000, 2000], [0, 2000])]}));
    let unlinked = save_media("没有来源的素材", json!({}));
    let owner = "org.hetu.impact-test";
    let save_plugin_content = |work: &Value, input: Value| data(k.open_plugin_request(json!({"context":{"plugin_id":owner,"package_sha256":"a".repeat(64),
        "work_ref":work,"types":[{"kind":"notes","schema_version":"1","schema":{"type":"object"}}]},
        "request":{"action":"hetu.extensions.objects.save","contract_revision":"1","input":input}})));
    let professional_content = json!({"notes":format!("{}末尾证据", "固定剪辑意见🍀。".repeat(350))});
    let save_plugin = |work: &Value, title: &str, source_refs: Value| {
        save_plugin_content(work, json!({
            "work_ref":work,"kind":"notes","title":title,"schema_version":"1",
            "content":professional_content,"expected_revision":0,"expected_sha256":"","operation_key":title,
            "source_refs":source_refs
        }))
    };
    let plugin = save_plugin(&drama["work_ref"], "对白复核", json!([{
        "kind":"document","work_ref":drama["work_ref"],"document_id":script_ref["document_id"],
        "revision_id":script_ref["revision_id"],"sha256":script_ref["sha256"]
    }]));
    let input = json!({"work_ref":novel["work_ref"],"selection":{
        "document_ids":[original["document_id"]],
        "impact":[{"document_ref":original,"byte_start":source["byte_start"],"byte_end":source["byte_end"],
            "adaptation_link_id":adaptation["link"]["link_id"],
            "script_document_ids":[script_ref["document_id"],unmapped["document"]["document_id"]],
            "script_plugins":[{"owner_plugin_id":owner,"object_id":plugin["object"]["object_id"]}],
            "production":{"link_id":production["link"]["link_id"],"media_ids":[
                direct["media_id"],edit["media_id"],nested["media_id"],adjacent["media_id"],unlinked["media_id"]
            ]}
        }]
    }});
    let baseline = data(call(&k, "work_changes.baseline", input.clone()));
    let impact = &baseline["impact"][0];
    assert_eq!(impact["status"], "registered");
    assert_eq!(impact["source"]["quote"], source["quote"]);
    assert_eq!(impact["scripts"][0]["scenes"][0]["range"], *scene_range);
    assert_eq!(impact["scripts"][1]["status"], "no_mapping");
    assert_eq!(impact["plugin_objects"][0]["status"], "registered");
    for (index, expected) in ["registered","partially_registered","registered","no_match","no_mapping"].into_iter().enumerate() {
        assert_eq!(impact["media"][index]["status"], expected, "{}", impact["media"][index]);
    }
    assert_eq!(impact["media"][2]["clips"][1]["source_clips"][0]["source_media_ref"], direct);
    let reverse = json!({"work_ref":video_work,"selection":{"impact":[{
        "media_origin":{"media_ref":nested,"range":{"start_tick":750,"end_tick":1250},
            "production_link_id":production["link"]["link_id"]},
        "adaptation_link_id":adaptation["link"]["link_id"]
    }]}});
    let reverse_basis = data(call(&k, "work_changes.baseline", reverse.clone()));
    let trace = &reverse_basis["impact"][0];
    assert_eq!(trace["direction"], "upstream");
    assert_eq!(trace["status"], "registered");
    let media = &trace["media"][0];
    assert_eq!(media["range"], json!({"start_tick":750,"end_tick":1250}));
    assert_eq!(media["clips"][0]["query_overlap"], json!({"start_tick":750,"end_tick":1000}));
    assert_eq!(media["clips"][1]["query_overlap"], json!({"start_tick":1000,"end_tick":1250}));
    assert_eq!(media["clips"][1]["source_clips"][0]["source_media_ref"], direct);
    assert_eq!(media["clips"][1]["source_clips"][0]["source_range"], json!({"start_tick":500,"end_tick":1500}));
    let reversed_scene = &trace["scripts"][0]["scenes"][0];
    assert_eq!(reversed_scene["document_ref"], script_ref);
    assert_eq!(reversed_scene["range"], *scene_range);
    assert_eq!(reversed_scene["novel_sources"][0]["document_ref"], original);
    assert_eq!(reversed_scene["novel_sources"][0]["quote"], source["quote"]);
    let mut select = reverse.clone();
    select["selection"]["impact"][0]["media_origin"]["range"]["start_tick"] = json!(1000);
    let edge = data(call(&k, "work_changes.baseline", select.clone()));
    assert_eq!(edge["impact"][0]["media"][0]["clips"].as_array().unwrap().len(), 1);
    select["selection"]["impact"][0]["media_origin"]["range"]["end_tick"] = json!(2001);
    assert!(call(&k, "work_changes.baseline", select)["error"].is_object());
    let mut gap = reverse.clone();
    gap["selection"]["impact"][0]["media_origin"]["media_ref"] = edit.clone();
    gap["selection"]["impact"][0]["media_origin"].as_object_mut().unwrap().remove("range");
    let partial = data(call(&k, "work_changes.baseline", gap.clone()));
    assert_eq!(partial["impact"][0]["status"], "partially_registered");
    assert_eq!(partial["impact"][0]["media"][0]["untraced_ranges"],
        json!([{"start_tick":1000,"end_tick":2000}]));
    gap["selection"]["impact"][0]["media_origin"]["media_ref"] = adjacent.clone();
    let missing = data(call(&k, "work_changes.baseline", gap));
    assert_eq!(missing["impact"][0]["status"], "no_mapping");
    assert_eq!(missing["impact"][0]["media"][0]["clips"][0]["coverage"], "no_mapping");
    assert_eq!(missing["impact"][0]["media"][0]["clips"][0]["source_untraced_ranges"],
        json!([{"start_tick":1000,"end_tick":2000}]));
    let canon = data(call(&k, "blueprints.get", json!({"work_ref":novel["work_ref"]})));
    let entity = json!({"work_ref":novel["work_ref"],"blueprint_id":canon["binding"]["blueprint_ref"]["blueprint_id"],
        "blueprint_revision":canon["revision"],"blueprint_sha256":canon["sha256"],
        "kind":"location","entity_id":TOWER});
    let mut by_scene = input.clone();
    by_scene["selection"].as_object_mut().unwrap().remove("document_ids");
    let selection = by_scene["selection"]["impact"][0].as_object_mut().unwrap();
    for field in ["document_ref", "byte_start", "byte_end"] {
        selection.remove(field);
    }
    selection.insert("canon_entity_ref".into(), entity.clone());
    selection.insert("canon_source".into(), json!("registered_scene"));
    let by_location = data(call(&k, "work_changes.baseline", by_scene.clone()));
    assert_eq!(by_location["impact"][0]["status"], "registered");
    assert_eq!(by_location["impact"][0]["source"]["canon_source"], "registered_scene");
    assert!(by_location["impact"][0]["source"].get("resource_usage").is_none());
    assert_eq!(by_location["impact"][0]["scripts"][0]["registered_canon_ref"],
        canon["binding"]["blueprint_ref"]);
    assert_eq!(by_location["impact"][0]["scripts"][0]["scenes"][0]["range"], *scene_range);
    assert_eq!(by_location["impact"][0]["scripts"][0]["scenes"][0]["canon_registration"], "location");
    assert_eq!(by_location["impact"][0]["media"], impact["media"]);
    assert_eq!(by_location["impact"][0]["plugin_objects"], impact["plugin_objects"]);
    let mut by_character = by_scene.clone();
    by_character["selection"]["impact"][0]["canon_entity_ref"]["kind"] = json!("character");
    by_character["selection"]["impact"][0]["canon_entity_ref"]["entity_id"] = json!(LIN);
    let by_character = data(call(&k, "work_changes.baseline", by_character));
    assert_eq!(by_character["impact"][0]["scripts"][0]["scenes"][0]["canon_registration"], "character");
    assert_eq!(by_character["impact"][0]["media"][0]["status"], "registered");
    let resource_fields = json!({
        "title":"旧灯塔考据","category":"research","body":"灯塔原址","tags":[],
        "project_id":null,"entity_refs":[entity],"source_notes":""
    });
    let mut create_resource = resource_fields.clone();
    create_resource["work_ref"] = novel["work_ref"].clone();
    create_resource["operation_key"] = json!("impact-resource");
    let resource = data(call(&k, "resources.create", create_resource));
    let mut usage_input = json!({"resource_ref":{
        "resource_id":resource["resource"]["resource_id"],"revision":1,"sha256":resource["sha256"]
    },"target_ref":{"document_id":original["document_id"],"revision_id":original["revision_id"],
        "byte_start":source["byte_start"],"byte_end":source["byte_end"],"quote":source["quote"]
    },"role":"核对灯塔位置","archived":false,"operation_key":"impact-usage"});
    let usage = data(call(&k, "resource_usages.save", usage_input.clone()));
    let mut by_usage = input.clone();
    by_usage["selection"]["resource_ids"] = json!([resource["resource"]["resource_id"]]);
    let path = by_usage["selection"]["impact"][0].as_object_mut().unwrap();
    for field in ["document_ref", "byte_start", "byte_end"] {
        path.remove(field);
    }
    path.insert("resource_usage_id".into(), usage["usage"]["usage_id"].clone());
    assert_eq!(call(&k, "work_changes.baseline", by_usage.clone())["error"]["code"], "forbidden");
    by_usage["selection"]["resource_usage_ids"] = json!([usage["usage"]["usage_id"]]);
    let basis_by_usage = data(call(&k, "work_changes.baseline", by_usage.clone()));
    let linked = &basis_by_usage["impact"][0];
    assert_eq!(linked["source"]["resource_usage"]["title"], "旧灯塔考据");
    assert_eq!(linked["source"]["document_ref"], original);
    assert_eq!(linked["scripts"], impact["scripts"]);
    assert_eq!(linked["media"], impact["media"]);
    let mut by_canon = by_usage.clone();
    by_canon["selection"].as_object_mut().unwrap().retain(|key, _| key == "impact");
    let canon_path = by_canon["selection"]["impact"][0].as_object_mut().unwrap();
    canon_path.remove("resource_usage_id");
    canon_path.insert("canon_entity_ref".into(), entity.clone());
    let basis_by_canon = data(call(&k, "work_changes.baseline", by_canon.clone()));
    let traced = &basis_by_canon["impact"][0];
    assert_eq!(traced["source"]["canon_entity"]["title"], "灯塔");
    assert_eq!(traced["source"]["canon_entity"]["registered_ref"], entity);
    assert_eq!(traced["source"]["resource_usage"], {
        let mut expected = linked["source"]["resource_usage"].clone();
        expected["current_resource_ref"] = expected["resource_ref"].clone();
        expected
    });
    assert_eq!(traced["source"]["document_ref"], original);
    assert_eq!(traced["scripts"], linked["scripts"]);
    assert_eq!(traced["media"], linked["media"]);
    assert_eq!(traced["plugin_objects"], linked["plugin_objects"]);
    assert_eq!(basis_by_canon["references"]["documents"], json!([]));
    let mut narrow = by_canon.clone();
    for (field, ids) in [("document_ids", json!([])), ("resource_ids", json!([]))] {
        narrow["selection"][field] = ids;
        let skipped = data(call(&k, "work_changes.baseline", narrow.clone()));
        assert_eq!(skipped["impact"][0]["status"], "no_registered_canon_usage");
        assert_eq!(skipped["impact"][0]["source"]["canon_entity"]["entity_ref"], entity);
        assert!(skipped["impact"][0]["source"].get("document_ref").is_none());
        narrow["selection"].as_object_mut().unwrap().remove(field);
    }
    let mut bad_entity = by_canon.clone();
    bad_entity["selection"]["impact"][0]["canon_entity_ref"]["blueprint_sha256"] = json!("f".repeat(64));
    assert_eq!(call(&k, "work_changes.baseline", bad_entity)["error"]["code"], "hetu.stale_evidence");
    let mut wrong_work = by_canon.clone();
    wrong_work["selection"]["impact"][0]["canon_entity_ref"]["work_ref"] = video_work.clone();
    assert_eq!(call(&k, "work_changes.baseline", wrong_work)["error"]["code"], "forbidden");
    let mut mixed = by_canon.clone();
    mixed["selection"]["impact"][0]["document_ref"] = original.clone();
    assert!(call(&k, "work_changes.baseline", mixed)["error"].is_object());
    let mut compact = by_canon.clone();
    compact["selection"]["impact"][0]["script_document_ids"] = json!([]);
    compact["selection"]["impact"][0]["script_plugins"] = json!([]);
    compact["selection"]["impact"][0].as_object_mut().unwrap().remove("production");
    let mut extra_usages = Vec::new();
    for index in 0..4 {
        let mut extra = usage_input.clone();
        if index == 0 {
            extra["target_ref"]["byte_end"] = extra["target_ref"]["byte_start"].clone();
            extra["target_ref"]["quote"] = json!("");
        }
        extra["role"] = json!(format!("另一处用法 {index}"));
        extra["operation_key"] = json!(format!("impact-extra-{index}"));
        let saved = data(call(&k, "resource_usages.save", extra.clone()));
        extra_usages.push((saved, extra));
        if index == 0 {
            let two = data(call(&k, "work_changes.baseline", compact.clone()));
            assert_eq!(two["impact"].as_array().unwrap().len(), 2);
            assert!(two["impact"].as_array().unwrap().iter().all(|row|
                row["source"]["canon_entity"]["registered_ref"] == entity));
            assert!(two["impact"].as_array().unwrap().iter().any(|row|
                row["status"] == "resource_usage_without_span" && row["scripts"] == json!([])));
        }
    }
    assert_eq!(call(&k, "work_changes.baseline", compact.clone())["error"]["code"], "hetu.budget_exceeded");
    compact["selection"]["document_ids"] = json!([original["document_id"]]);
    compact["selection"]["resource_ids"] = json!([resource["resource"]["resource_id"]]);
    compact["selection"]["resource_usage_ids"] = json!([usage["usage"]["usage_id"]]);
    assert_eq!(data(call(&k, "work_changes.baseline", compact))["impact"].as_array().unwrap().len(), 1);
    for (saved, mut extra) in extra_usages {
        let id = &saved["usage"]["usage_id"];
        extra["usage_id"] = id.clone();
        extra["expected"] = json!({"revision":1,"sha256":saved["sha256"]});
        extra["archived"] = json!(true);
        extra["operation_key"] = json!(format!("archive-{id}"));
        data(call(&k, "resource_usages.save", extra));
    }
    let mut automatic = input.clone();
    let path = automatic["selection"]["impact"][0].as_object_mut().unwrap();
    path.remove("script_document_ids");
    path["production"].as_object_mut().unwrap().remove("media_ids");
    let discovered = data(call(&k, "work_changes.baseline", automatic.clone()));
    assert_eq!(discovered["impact"][0]["script_scope"], "episode_directory");
    assert_eq!(discovered["impact"][0]["media_scope"], "active_episode_media");
    assert_eq!(discovered["impact"][0]["scripts"], impact["scripts"]);
    assert_eq!(discovered["impact"][0]["media"].as_array().unwrap().len(), 5);
    let mut skipped = automatic.clone();
    skipped["selection"]["impact"][0]["production"]["media_ids"] = json!([]);
    assert_eq!(data(call(&k, "work_changes.baseline", skipped))["impact"][0]["media"], json!([]));
    let mut search_plugins = input.clone();
    let path = search_plugins["selection"]["impact"][0].as_object_mut().unwrap();
    path.remove("script_plugins");
    path.insert("discover_plugin_objects".into(), json!(true));
    let found = data(call(&k, "work_changes.baseline", search_plugins.clone()));
    assert_eq!(found["impact"][0]["plugin_scope"], json!({
        "script":"retained_work_results","video":"retained_work_results"
    }));
    assert_eq!(found["impact"][0]["plugin_objects"], impact["plugin_objects"]);
    let unrelated = save_plugin(&drama["work_ref"], "未登记映射", json!([]));
    search_plugins["expected_sha256"] = found["baseline"]["sha256"].clone();
    let found = data(call(&k, "work_changes.baseline", search_plugins.clone()));
    assert_eq!(found["stale"], true);
    let no_match = found["impact"][0]["plugin_objects"].as_array().unwrap().iter()
        .find(|result| result["object_id"] == unrelated["object"]["object_id"]).unwrap();
    assert_eq!(no_match["status"], "no_match");
    for index in 0..7 {
        save_plugin(&drama["work_ref"], &format!("其他成果 {index}"), json!([]));
    }
    assert_eq!(call(&k, "work_changes.baseline", search_plugins.clone())["error"]["code"], "hetu.budget_exceeded");
    search_plugins["selection"]["impact"][0]["script_plugins"] = json!([]);
    let skipped_plugins = data(call(&k, "work_changes.baseline", search_plugins));
    assert_eq!(skipped_plugins["impact"][0]["plugin_scope"]["script"], "selected");
    assert_eq!(skipped_plugins["impact"][0]["plugin_objects"], json!([]));

    let asset_source = json!({"kind":"asset","work_ref":video_work,"asset_id":asset_ref["asset_id"],
        "revision":asset_ref["revision"],"sha256":asset_ref["sha256"]});
    let video_result = save_plugin(video_work, "续剪工程", json!([asset_source]));
    let mut production_input = input.clone();
    production_input["selection"]["impact"][0]["production"]["plugin_objects"] =
        json!([{"owner_plugin_id":owner,"object_id":video_result["object"]["object_id"]}]);
    for (media, status) in [
        (json!([edit["media_id"]]), "partially_registered"),
        (json!([edit["media_id"], nested["media_id"]]), "registered"),
        (json!([adjacent["media_id"]]), "no_match"),
    ] {
        production_input["selection"]["impact"][0]["production"]["media_ids"] = media;
        let fixed = data(call(&k, "work_changes.baseline", production_input.clone()));
        let result = &fixed["impact"][0]["plugin_objects"][1];
        assert_eq!(result["status"], status);
        assert_eq!(result["sources"], if status == "no_match" { json!([]) } else { json!([asset_source]) });
    }

    let transform = json!({"work_ref":novel["work_ref"],"baseline":baseline["baseline"],"parameters":{},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let path = state.impact[0];
            if path.media[2].status != "registered" { throw "请核对二次复用"; }
            let source = path.source;
            #{documents: [#{document_ref: source.document_ref, patches: [#{
                byte_start: source.byte_start, byte_end: source.byte_end, quote: source.quote, replacement: "改写原文"
            }]}]}
        "#}
    });
    let trial = data(call(&k, "work_changes.transform", transform.clone()));
    assert_eq!(trial["preview"]["impact"], baseline["impact"]);
    let mut change = trial["change_input"].clone();
    change["operation_key"] = json!("impact-change");
    change["preview_sha256"] = trial["preview"]["preview_sha256"].clone();
    let proposal = data(call(&k, "agent_operations.prepare", json!({
        "action":"hetu.work_changes.apply","input":change,"summary":"审阅原著变化","operation_key":"impact-proposal"
    })));
    assert_eq!(proposal["work_change_review"]["impact"], baseline["impact"]);
    let method = data(call(&k, "work_changes.methods.save", json!({
        "transform":transform,"title":"核对场次再改稿","preview_sha256":trial["preview"]["preview_sha256"],
        "operation_key":"impact-method"
    })));
    let replay = json!({"work_ref":novel["work_ref"],"method_ref":method["method_ref"]});
    let proposal_ref = json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"]});
    let mut professional_request = proposal_ref.clone();
    professional_request["source"] = json!({"impact_plugin":{"path_index":0,"result_index":0}});
    let evidence = data(call(&k, "agent_operations.get", professional_request.clone()))["evidence"].clone();
    assert_eq!(evidence["work_ref"], drama["work_ref"]);
    assert_eq!(evidence["owner_plugin_id"], owner);
    assert_eq!(evidence["sha256"], plugin["sha256"]);
    assert_eq!(evidence["sources"][0]["source_ref"], plugin["object"]["source_refs"][0]);
    let mut second_page = professional_request.clone();
    second_page["source"]["impact_plugin"]["offset"] = evidence["page"]["next_range"]["byte_start"].clone();
    assert!(second_page["source"]["impact_plugin"]["offset"].is_number());
    let last = data(call(&k, "agent_operations.get", second_page));
    assert_eq!(evidence["page"]["sha256"], last["evidence"]["page"]["sha256"]);
    let mut combined = evidence["page"]["content"].as_str().unwrap().to_owned();
    combined.push_str(last["evidence"]["page"]["content"].as_str().unwrap());
    assert_eq!(serde_json::from_str::<Value>(&combined).unwrap(), professional_content);
    let mut absent = professional_request.clone();
    absent["source"]["impact_plugin"]["result_index"] = json!(1);
    assert_eq!(call(&k, "agent_operations.get", absent)["error"]["code"], "not_found");
    let mut wrong_proposal = professional_request.clone();
    wrong_proposal["proposal_sha256"] = json!("b".repeat(64));
    assert_eq!(call(&k, "agent_operations.get", wrong_proposal)["error"]["code"], "hetu.stale_evidence");
    let mut scene_request = proposal_ref.clone();
    scene_request["source"] = json!({"document_id":script_ref["document_id"],"impact_scene":{
        "path_index":0,"scene_id":impact["scripts"][0]["scenes"][0]["scene_id"]
    }});
    let scene_evidence = data(call(&k, "agent_operations.get", scene_request.clone()));
    assert_eq!(scene_evidence["work_ref"], novel["work_ref"]);
    assert_eq!(scene_evidence["evidence"]["work_ref"], drama["work_ref"]);
    assert_eq!(scene_evidence["evidence"]["document_ref"], script_ref);
    assert_eq!(scene_evidence["evidence"]["scene"]["range"], *scene_range);
    let mut forged_scene = scene_request.clone();
    forged_scene["source"]["document_id"] = original["document_id"].clone();
    assert_eq!(call(&k, "agent_operations.get", forged_scene)["error"]["code"], "not_found");
    let mut wrong_sha = scene_request.clone();
    wrong_sha["proposal_sha256"] = json!("0".repeat(64));
    assert_eq!(call(&k, "agent_operations.get", wrong_sha)["error"]["code"], "hetu.stale_evidence");
    let media_request = |selector: Value| {
        let mut request = proposal_ref.clone();
        request["source"] = json!({"impact_media":selector});
        request
    };
    let whole = media_request(json!({"path_index":0,"media_index":0}));
    let source_clip = media_request(json!({"path_index":0,"media_index":2,"clip_path":[1,0],"side":"source"}));
    let output_clip = media_request(json!({"path_index":0,"media_index":2,"clip_path":[1,0],"side":"output"}));
    for (input, reference, expected_asset, range) in [
        (&whole, &direct, &asset_ref, json!({"start_tick":0,"end_tick":2000})),
        (&source_clip, &direct, &asset_ref, json!({"start_tick":500,"end_tick":1500})),
        (&output_clip, &edit, &recut_asset_ref, json!({"start_tick":0,"end_tick":1000})),
    ] {
        let result = data(call(&k, "agent_operations.get", input.clone()));
        assert_eq!(result["work_ref"], novel["work_ref"]);
        assert_eq!(result["evidence"]["work_ref"], *video_work);
        assert_eq!(result["evidence"]["media_ref"], *reference);
        assert_eq!(&result["evidence"]["asset_ref"], expected_asset);
        assert_eq!(result["evidence"]["range"], range);
        assert_eq!(result["evidence"]["time_base"], json!({"numerator":1,"denominator":1000}));
    }
    for (selector, code) in [
        (json!({"path_index":0,"media_index":1}), "invalid_input"),
        (json!({"path_index":0,"media_index":4}), "not_found"),
        (json!({"path_index":0,"media_index":2,"clip_path":[1,1],"side":"source"}), "not_found"),
    ] {
        assert_eq!(call(&k, "agent_operations.get", media_request(selector))["error"]["code"], code);
    }
    let collaboration = tempfile::tempdir().unwrap();
    let collaboration = collaboration.path();
    let grant = data(call(&k, "collaboration.authorize_workspace", json!({
        "work_ref":novel["work_ref"],"client_adapter":"codex","collaboration_path":collaboration,"operation_key":"impact-grant"
    })));
    let hub = CollaborationHub::open(collaboration, "codex").unwrap();
    let limited = |action: &str, mut input: Value| {
        input["management_ref"] = grant["management_ref"].clone();
        hub.request(json!({"action":format!("hetu.{action}"),"contract_revision":"1","input":input}))
    };
    assert_eq!(limited("work_changes.baseline", input.clone())["error"]["code"], "forbidden");
    assert_eq!(limited("work_changes.baseline", by_usage.clone())["error"]["code"], "forbidden");
    let grant_related = |work: &Value, key: &str| data(call(&k, "collaboration.authorize_workspace",
        json!({"work_ref":work,"client_adapter":"codex","collaboration_path":collaboration,"operation_key":key})))["management_ref"].clone();
    let drama_grant = grant_related(&drama["work_ref"], "impact-grant-drama");
    let video_grant = grant_related(video_work, "impact-grant-video");
    let reverse_call = |references| {
        let mut input = reverse.clone();
        input["management_ref"] = video_grant.clone();
        input["related_management_refs"] = references;
        hub.request(json!({"action":"hetu.work_changes.baseline","contract_revision":"1","input":input}))
    };
    assert_eq!(reverse_call(json!([drama_grant]))["error"]["code"], "forbidden");
    let exact_reverse = data(reverse_call(json!([drama_grant, grant["management_ref"]])));
    assert_eq!(exact_reverse["impact"], reverse_basis["impact"]);
    assert_eq!(exact_reverse["baseline"], reverse_basis["baseline"]);
    let mut exact = input.clone();
    exact["related_management_refs"] = json!([drama_grant]);
    assert_eq!(limited("work_changes.baseline", exact.clone())["error"]["code"], "forbidden");
    exact["related_management_refs"] = json!([drama_grant, video_grant]);
    let current_baseline = data(call(&k, "work_changes.baseline", input.clone()));
    let exact_baseline = data(limited("work_changes.baseline", exact.clone()));
    for field in ["baseline", "impact", "references", "coverage"] {
        assert!(exact_baseline[field] == current_baseline[field], "不同连接的当前 {field} 不一致");
    }
    assert!(!exact_baseline.to_string().contains(video_grant["grant_id"].as_str().unwrap()));
    assert_eq!(limited("work_changes.baseline", by_canon.clone())["error"]["code"], "forbidden");
    let mut exact_canon = by_canon.clone();
    exact_canon["related_management_refs"] = exact["related_management_refs"].clone();
    let exact_canon = data(limited("work_changes.baseline", exact_canon));
    let current_canon = data(call(&k, "work_changes.baseline", by_canon.clone()));
    for field in ["baseline", "impact", "references", "coverage", "stale"] {
        assert!(exact_canon[field] == current_canon[field], "不同连接的设定影响 {field} 不一致");
    }
    assert!(!exact_canon.to_string().contains(video_grant["grant_id"].as_str().unwrap()));
    let mut current_transform = transform.clone();
    current_transform["baseline"] = current_baseline["baseline"].clone();
    let current_trial = data(call(&k, "work_changes.transform", current_transform.clone()));
    let mut exact_trial = current_transform;
    exact_trial["related_management_refs"] = exact["related_management_refs"].clone();
    let exact_trial = data(limited("work_changes.transform", exact_trial));
    for field in ["change_input", "preview", "execution"] {
        assert!(exact_trial[field] == current_trial[field], "不同连接的试算 {field} 不一致");
    }
    assert!(!exact_trial.to_string().contains(video_grant["grant_id"].as_str().unwrap()));
    let mut wrong_grants = exact.clone();
    wrong_grants["related_management_refs"] = json!([drama_grant, grant["management_ref"]]);
    assert_eq!(limited("work_changes.baseline", wrong_grants)["error"]["code"], "forbidden");
    let read_with_grants = |mut request: Value| {
        request["related_management_refs"] = exact["related_management_refs"].clone();
        limited("agent_operations.get", request)
    };
    let exact_review = data(read_with_grants(proposal_ref.clone()));
    assert_eq!(exact_review["work_change_review"]["impact"], baseline["impact"]);
    assert!(!exact_review.to_string().contains(video_grant["grant_id"].as_str().unwrap()));
    for request in [&scene_request, &source_clip, &professional_request] {
        let authored = data(call(&k, "agent_operations.get", request.clone()));
        let read_back = data(read_with_grants(request.clone()));
        assert!(read_back["evidence"] == authored["evidence"]);
    }
    data(call(&k, "collaboration.revoke_management", json!({
        "grant_id":video_grant["grant_id"],"client_adapter":"codex","collaboration_path":collaboration,
        "operation_key":"impact-revoke-video"
    })));
    assert_eq!(read_with_grants(source_clip.clone())["error"]["code"], "forbidden");
    assert_eq!(limited("work_changes.baseline", exact)["error"]["code"], "forbidden");
    assert_eq!(limited("work_changes.methods.replay", replay.clone())["error"]["code"], "forbidden");
    let review = data(limited("agent_operations.get", proposal_ref.clone()));
    assert_eq!(review["is_current"], false);
    assert_eq!(review["work_change_review"]["impact_requires_authorization"], true);
    assert!(!review.to_string().contains("对白复核"));
    assert!(!review.to_string().contains(adaptation["link"]["link_id"].as_str().unwrap()));
    assert_eq!(limited("agent_operations.get", scene_request.clone())["error"]["code"], "forbidden");
    assert_eq!(limited("agent_operations.get", source_clip.clone())["error"]["code"], "forbidden");
    assert_eq!(limited("agent_operations.get", professional_request.clone())["error"]["code"], "forbidden");
    let mut wrong = input.clone();
    wrong["selection"]["impact"][0]["script_document_ids"] = json!([original["document_id"]]);
    assert_eq!(call(&k, "work_changes.baseline", wrong)["error"]["code"], "forbidden");
    let mut bad_range = input.clone();
    let multibyte = source["quote"].as_str().unwrap().char_indices()
        .find(|(_, character)| character.len_utf8() > 1).unwrap().0;
    bad_range["selection"]["impact"][0]["byte_start"] =
        json!(source["byte_start"].as_u64().unwrap() + multibyte as u64 + 1);
    assert_eq!(call(&k, "work_changes.baseline", bad_range)["error"]["code"], "invalid_range");
    data(call(&k, "video.episodes.update", json!({
        "project_ref":{"video_project_id":video_work["object_id"],"revision":episode["project"]["revision"],"sha256":episode["sha256"]},
        "video_episode_id":video_episode,"expected":{"revision":episode["episode"]["revision"],"sha256":episode["episode_sha256"]},
        "title":"新名称","brief":"","archived":false,"operation_key":"impact-video-episode-rename"
    })));
    assert_eq!(call(&k, "work_changes.transform", transform)["error"]["code"], "revision_conflict");
    assert_eq!(data(call(&k, "agent_operations.get", proposal_ref))["is_current"], false);
    assert_eq!(data(call(&k, "agent_operations.get", source_clip))["evidence"]["media_ref"], direct);
    assert_eq!(data(call(&k, "work_changes.methods.replay", replay))["reproduced"], true);

    data(call(&k, "documents.save", json!({
        "document_id":script_ref["document_id"],"base_revision_id":script_ref["revision_id"],
        "source_format":"fountain","content":"EXT. 灯塔 - NIGHT\n\n新对白。","operation_key":"impact-new-script"
    })));
    assert_eq!(data(call(&k, "agent_operations.get", scene_request)), scene_evidence);
    let revised = save_plugin_content(&drama["work_ref"], json!({
        "work_ref":drama["work_ref"],"object_id":plugin["object"]["object_id"],
        "kind":"notes","title":"新成果","schema_version":"1","content":{"notes":"新意见"},
        "expected_revision":1,"expected_sha256":plugin["sha256"],"operation_key":"later-professional"
    }));
    assert_eq!(revised["object"]["revision"], 2);
    assert_eq!(data(call(&k, "agent_operations.get", professional_request))["evidence"], evidence);
    let outdated = data(call(&k, "work_changes.baseline", input.clone()));
    assert_eq!(outdated["impact"][0]["scripts"][0]["script_changed"], true);
    assert_eq!(outdated["impact"][0]["scripts"][0]["mapped_ref"], script_ref);
    let mut update = resource_fields;
    update["resource_id"] = resource["resource"]["resource_id"].clone();
    update["expected"] = json!({"revision":1,"sha256":resource["sha256"]});
    update["body"] = json!("灯塔新址");
    update["operation_key"] = json!("new-resource-head");
    let updated = data(call(&k, "resources.update", update));
    by_usage["expected_sha256"] = basis_by_usage["baseline"]["sha256"].clone();
    let outdated = data(call(&k, "work_changes.baseline", by_usage.clone()));
    assert_eq!(outdated["stale"], true);
    assert_eq!(outdated["impact"][0]["status"], "resource_revision_changed");
    assert_eq!(outdated["impact"][0]["source"]["resource_usage"]["resource_ref"]["revision"], 1);
    assert_eq!(data(call(&k, "work_changes.baseline", by_canon.clone()))["impact"][0]["status"],
        "resource_revision_changed");
    usage_input["usage_id"] = usage["usage"]["usage_id"].clone();
    usage_input["expected"] = json!({"revision":1,"sha256":usage["sha256"]});
    usage_input["resource_ref"]["revision"] = updated["resource"]["revision"].clone();
    usage_input["resource_ref"]["sha256"] = updated["sha256"].clone();
    usage_input["operation_key"] = json!("refresh-usage-source");
    let refreshed = data(call(&k, "resource_usages.save", usage_input.clone()));
    let revised_canon = data(call(&k, "blueprints.save", json!({
        "work_ref":novel["work_ref"],"expected":canon["binding"]["blueprint_ref"],
        "typed_changes":[{"type":"upsert_location","entity":{"location_id":TOWER,"name":"新灯塔",
            "aliases":[],"interior_exterior":"exterior","description":"","archived":false}}],
        "operation_key":"impact-canon-update"
    })));
    let old_canon = data(call(&k, "work_changes.baseline", by_canon.clone()));
    assert_eq!(old_canon["impact"][0]["status"], "canon_revision_changed");
    assert_eq!(old_canon["impact"][0]["source"]["canon_entity"]["title"], "灯塔");
    let current_scene_ref = &mut by_scene["selection"]["impact"][0]["canon_entity_ref"];
    current_scene_ref["blueprint_revision"] = revised_canon["revision"].clone();
    current_scene_ref["blueprint_sha256"] = revised_canon["sha256"].clone();
    let old_scene = data(call(&k, "work_changes.baseline", by_scene.clone()));
    assert_eq!(old_scene["impact"][0]["status"], "canon_revision_changed");
    let mapped_script = &old_scene["impact"][0]["scripts"][0];
    assert_eq!(mapped_script["status"], "canon_revision_changed");
    assert_eq!(mapped_script["registered_canon_ref"], canon["binding"]["blueprint_ref"]);
    assert_eq!(mapped_script["script_changed"], true);
    assert_eq!(mapped_script["scenes"][0]["document_ref"], script_ref);
    assert_eq!(old_scene["impact"][0]["media"][0]["media_ref"], direct);
    let current = &mut by_canon["selection"]["impact"][0]["canon_entity_ref"];
    current["blueprint_revision"] = revised_canon["revision"].clone();
    current["blueprint_sha256"] = revised_canon["sha256"].clone();
    let old_mapping = data(call(&k, "work_changes.baseline", by_canon.clone()));
    assert_eq!(old_mapping["impact"][0]["status"], "canon_revision_changed");
    assert_eq!(old_mapping["impact"][0]["source"]["canon_entity"]["title"], "新灯塔");
    assert_eq!(old_mapping["impact"][0]["source"]["canon_entity"]["registered_ref"], entity);
    assert_eq!(old_mapping["impact"][0]["media"], json!([]));
    data(call(&k, "documents.save", json!({
        "document_id":original["document_id"],"base_revision_id":original["revision_id"],
        "source_format":"markdown","content":"新的原著正文","operation_key":"change-original-work"
    })));
    let outdated = data(call(&k, "work_changes.baseline", by_usage.clone()));
    assert_eq!(outdated["impact"][0]["status"], "source_revision_changed");
    assert_eq!(outdated["impact"][0]["source"]["quote"], source["quote"]);
    let outdated_reverse = data(call(&k, "work_changes.baseline", reverse));
    let old_passage = &outdated_reverse["impact"][0]["scripts"][0]["scenes"][0]["novel_sources"][0];
    assert_eq!(old_passage["stale"], true);
    assert_eq!(old_passage["document_ref"], original);
    usage_input["expected"] = json!({"revision":refreshed["usage"]["revision"],"sha256":refreshed["sha256"]});
    usage_input["archived"] = json!(true);
    usage_input["operation_key"] = json!("archive-usage-source");
    data(call(&k, "resource_usages.save", usage_input));
    assert_eq!(data(call(&k, "work_changes.baseline", by_usage))["impact"][0]["status"], "resource_usage_archived");
    assert_eq!(data(call(&k, "work_changes.baseline", by_canon))["impact"][0]["status"],
        "no_registered_canon_usage");
    let drama_canon = data(call(&k, "blueprints.get", json!({"work_ref":drama["work_ref"]})));
    let same_entities = data(call(&k, "blueprints.save", json!({
        "work_ref":drama["work_ref"],"expected":drama_canon["binding"]["blueprint_ref"],
        "typed_changes":[
            {"type":"upsert_character","entity":canon["blueprint"]["characters"][0]},
            {"type":"upsert_location","entity":canon["blueprint"]["locations"].as_array().unwrap().iter()
                .find(|location| location["location_id"] == TOWER).unwrap()}
        ],
        "operation_key":"impact-other-canon"
    })));
    let current_script = data(call(&k, "documents.get", json!({"document_id":script_ref["document_id"]})));
    let foreign_plot = data(call(&k, "plot.extract", json!({
        "work_ref":drama["work_ref"],"document_revisions":[document_ref(&current_script)],
        "blueprint_revision":same_entities["revision"],"options":{},"save_result":true,
        "operation_key":"impact-other-plot"
    })));
    let plot = confirmed(&k, &foreign_plot["plot"], &[current_script]);
    let other_skeleton = build(&k, &plot, "impact-other-skeleton");
    let other_script = data(call(&k, "drama.create_script", script_input(&other_skeleton, "zh-CN", "impact-other-script")));
    let project = data(call(&k, "drama.projects.get", json!({"project_id":drama["work_ref"]["object_id"]})));
    data(call(&k, "drama.projects.attach", json!({
        "project_ref":drama_project_ref(&project),"document_id":other_script["document"]["document_id"],
        "title":"沿用同一实体 ID 的剧本设定","operation_key":"impact-other-attach"
    })));
    by_scene["selection"]["impact"][0]["script_document_ids"] = json!([other_script["document"]["document_id"]]);
    let unrelated = data(call(&k, "work_changes.baseline", by_scene));
    assert_eq!(unrelated["impact"][0]["scripts"][0]["status"], "other_canon");
    assert_eq!(unrelated["impact"][0]["scripts"][0]["scenes"], json!([]));
    assert!(unrelated["impact"][0]["media"].as_array().unwrap().iter().all(|row|
        row["status"] == "no_match" || row["status"] == "no_mapping"));
    data(call(&k, "work_links.set_archived", json!({
        "work_ref":drama["work_ref"],"link_ref":{"link_id":adaptation["link"]["link_id"],
            "revision":adaptation["link"]["revision"],"sha256":adaptation["sha256"]},
        "archived":true,"operation_key":"impact-archive"
    })));
    assert_eq!(data(call(&k, "work_changes.baseline", input))["impact"][0]["status"], "archived");
}

#[test]
fn impact_combines_registered_passages_and_skeleton_for_the_same_script() {
    let (_root, k, plot, docs) = setup();
    let skeleton = build(&k, &confirmed(&k, &plot, &docs), "combined-skeleton");
    let source = &skeleton["skeleton"]["episodes"][0]["scenes"][0]["source_refs"][0];
    let original = docs.iter().map(document_ref)
        .find(|reference| reference["document_id"] == source["document_id"]).unwrap();
    let start = source["byte_start"].as_u64().unwrap();
    let end = source["byte_end"].as_u64().unwrap();
    let split = start + source["quote"].as_str().unwrap().chars().next().unwrap().len_utf8() as u64;
    assert!(split < end);
    let script = data(call(&k, "drama.create_script", script_input(&skeleton, "zh-CN", "combined-script")));
    let script_ref = document_ref(&script);
    let drama = data(call(&k, "drama.projects.create", json!({
        "title":"雾港改编","operation_key":"combined-drama"
    })));
    data(call(&k, "drama.projects.attach", json!({
        "project_ref":drama_project_ref(&drama),"document_id":script_ref["document_id"],
        "title":"固定改编","operation_key":"combined-attach"
    })));
    let work = |kind| data(call(&k, "works.list", json!({"kind":kind})))["works"][0]["fixed_ref"].clone();
    let novel = work("novel");
    let drama = work("drama");
    let scenes = data(call(&k, "documents.scene_index", json!({
        "work_ref":drama["work_ref"],"document_id":script_ref["document_id"],
        "revision_id":script_ref["revision_id"],"sha256":script_ref["sha256"]
    })));
    let first_scene = &scenes["scenes"][0]["range"];
    let second_scene = &scenes["scenes"][1]["range"];
    let whole = json!({"byte_start":start,"byte_end":end});
    let narrow = json!({"byte_start":start,"byte_end":split});
    let registration = |source_range: &Value, scene_range: &Value| json!({
        "source":{"document_ref":original,"range":source_range},
        "scene":{"document_ref":script_ref,"range":scene_range}
    });
    let mappings = vec![registration(&narrow, first_scene), registration(&narrow, second_scene)];
    let adaptation = data(call(&k, "work_links.create", json!({
        "source_ref":novel,"target_ref":drama,"relation":"adaptation",
        "operation_key":"combined-adaptation","passage_mappings":mappings
    })));
    let forward = |start| data(call(&k, "work_changes.baseline", json!({
        "work_ref":novel["work_ref"],"selection":{"document_ids":[original["document_id"]],"impact":[{
            "document_ref":original,"byte_start":start,"byte_end":end,"include_passage_coverage":true,
            "adaptation_link_id":adaptation["link"]["link_id"]
        }]}
    })));
    let fixed = forward(start);
    let impact = &fixed["impact"][0];
    assert_eq!(impact["passage_coverage"]["status"], "complete", "{impact}");
    let rows = impact["scripts"][0]["scenes"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["range"], *first_scene);
    assert!(rows[0]["scene_id"].is_string());
    assert_eq!(rows[0]["source_ranges"], json!([narrow,whole]));
    assert_eq!(rows[1]["range"], *second_scene);
    assert_eq!(rows[1]["source_ranges"], json!([narrow]));
    let remaining = forward(split);
    let rows = remaining["impact"][0]["scripts"][0]["scenes"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["range"], *first_scene);
    assert_eq!(remaining["impact"][0]["passage_coverage"]["status"], "complete");

    let video = data(call(&k, "video.projects.create", json!({
        "title":"雾港试剪","brief":"","language_tag":"zh-CN","operation_key":"combined-video"
    })));
    let video_work = &video["work_ref"];
    let episode = data(call(&k, "video.episodes.create", json!({
        "project_ref":{"video_project_id":video_work["object_id"],"revision":video["project"]["revision"],"sha256":video["sha256"]},
        "title":"雾港","brief":"","operation_key":"combined-episode"
    })));
    let production = data(call(&k, "work_links.create", json!({
        "source_ref":drama,"target_ref":work("video"),"relation":"production","operation_key":"combined-production"
    })));
    let mp4 = include_bytes!("../../apps/desktop/tests/fixtures/preview.mp4");
    let sha256 = format!("{:x}", Sha256::digest(mp4));
    let asset = data(call(&k, "assets.import", json!({
        "work_ref":video_work,"inline_source":{"filename":"雾港.mp4","sha256":sha256,"base64":STANDARD.encode(mp4)},
        "expected_file":{"sha256":sha256,"size_bytes":mp4.len()},"title":"固定场次片段",
        "source":{"source_type":"author_supplied","creator_statement":"隔离验证样本"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"允许验证样本交付",
        "operation_key":"combined-asset"
    })));
    let media = data(call(&k, "video.media.save", json!({
        "work_ref":video_work,"video_episode_id":episode["episode"]["video_episode_id"],
        "asset_ref":{"asset_id":asset["asset"]["asset_id"],"revision":asset["asset"]["revision"],"sha256":asset["sha256"]},
        "title":"原场次片段","purpose":"clip","stream_index":0,"time_base":{"numerator":1,"denominator":1000},
        "duration_ticks":2000,"operation_key":"combined-media",
        "script_scene":{"work_ref":drama["work_ref"],"document_ref":script_ref,"range":first_scene}
    })));
    let reverse_input = json!({
        "work_ref":video_work,"selection":{"impact":[{
            "media_origin":{"media_ref":media["media_ref"],"production_link_id":production["link"]["link_id"]},
            "adaptation_link_id":adaptation["link"]["link_id"]
        }]}
    });
    let reverse = || data(call(&k, "work_changes.baseline", reverse_input.clone()));
    let fixed = reverse();
    let scene = &fixed["impact"][0]["scripts"][0]["scenes"][0];
    let sources = scene["novel_sources"].as_array().unwrap();
    assert_eq!(sources[0]["byte_end"], split, "{sources:?}");
    assert!(sources.iter().any(|item| item["document_ref"] == original
        && item["byte_start"] == start && item["byte_end"] == end));

    let mut mappings = mappings;
    mappings.push(registration(&whole, first_scene));
    data(call(&k, "work_links.update_source", json!({
        "work_ref":drama["work_ref"],
        "link_ref":{"link_id":adaptation["link"]["link_id"],"revision":adaptation["link"]["revision"],"sha256":adaptation["sha256"]},
        "source_ref":novel,"target_ref":drama,"operation_key":"combined-duplicate","passage_mappings":mappings
    })));
    data(call(&k, "documents.save", json!({
        "document_id":script_ref["document_id"],"base_revision_id":script_ref["revision_id"],
        "source_format":"fountain","content":"EXT. 灯塔 - 黎明\n\n新的场次。","operation_key":"combined-later-script"
    })));
    let fixed = reverse();
    let script = &fixed["impact"][0]["scripts"][0];
    assert_eq!(script["script_changed"], true);
    assert_eq!(script["scenes"][0]["document_ref"], script_ref);
    let sources = script["scenes"][0]["novel_sources"].as_array().unwrap();
    assert_eq!(sources.iter().filter(|item| item["document_ref"] == original
        && item["byte_start"] == start && item["byte_end"] == end).count(), 1);
    let collaboration = tempfile::tempdir().unwrap();
    let grant = |work: &Value, key| data(call(&k, "collaboration.authorize_workspace", json!({
        "work_ref":work,"client_adapter":"codex","collaboration_path":collaboration.path(),
        "operation_key":key
    })))["management_ref"].clone();
    let hub = CollaborationHub::open(collaboration.path(), "codex").unwrap();
    let mut scoped = reverse_input;
    scoped["management_ref"] = grant(video_work, "combined-video-grant");
    let drama_grant = grant(&drama["work_ref"], "combined-drama-grant");
    scoped["related_management_refs"] = json!([drama_grant]);
    let request = |input| hub.request(json!({
        "action":"hetu.work_changes.baseline","contract_revision":"1","input":input
    }));
    assert_eq!(request(scoped.clone())["error"]["code"], "forbidden");
    scoped["related_management_refs"] = json!([drama_grant, grant(&novel["work_ref"], "combined-novel-grant")]);
    assert_eq!(data(request(scoped))["impact"], fixed["impact"]);
    let fixed = forward(start);
    let script = &fixed["impact"][0]["scripts"][0];
    assert_eq!(script["script_changed"], true);
    assert_eq!(script["scenes"][0]["source_ranges"], json!([narrow,whole]));
}

#[test]
fn fountain_structure_is_independent_and_mapping_uses_fixed_utf8_ranges() {
    let (_root, k, p, docs) = setup();
    let p = confirmed(&k, &p, &docs);
    let s = build(&k, &p, "initial");
    let request = script_input(&s, "zh-CN", "script");
    let response = call(&k, "drama.create_script", request.clone());
    let created = data(response.clone());
    let loaded = data(call(
        &k,
        "documents.get",
        json!({"document_id":created["document"]["document_id"]}),
    ));
    assert_eq!(
        loaded["content"],
        "Title: 雾港 👩🏽‍💻\n\n# 第1集\n\nEXT. 灯塔 - NIGHT #1-1#\n\nINT. 旧宅 #1-2#\n\n"
    );
    assert!(!loaded["content"].as_str().unwrap().contains("林舟"));
    let mapping = data(call(
        &k,
        "drama.get_script_mapping",
        json!({"document_id":created["document"]["document_id"]}),
    ));
    assert_eq!(mapping["mapping"], created["mapping"]);
    for scene in mapping["mapping"]["scenes"].as_array().unwrap() {
        let text = loaded["content"].as_str().unwrap();
        assert_eq!(
            text.get(
                scene["byte_start"].as_u64().unwrap() as usize
                    ..scene["byte_end"].as_u64().unwrap() as usize
            ),
            scene["quote"].as_str()
        );
    }
    let saved = data(call(
        &k,
        "documents.save",
        json!({"document_id":created["document"]["document_id"],"base_revision_id":created["revision"]["revision_id"],"source_format":"fountain","content":format!("{}@林舟\n作者亲自写的台词。\n",loaded["content"].as_str().unwrap()),"operation_key":"author-text"}),
    ));
    let old = data(call(
        &k,
        "drama.get_script_mapping",
        json!({"document_id":created["document"]["document_id"]}),
    ));
    assert_eq!(old["mapping"], mapping["mapping"]);
    assert_eq!(old["current_revision_id"], saved["revision"]["revision_id"]);
    assert_eq!(old["stale"], true);
    assert!(
        old["stale_reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["code"] == "script_changed")
    );
    assert_eq!(call(&k, "drama.create_script", request), response);
    let second = data(call(
        &k,
        "drama.create_script",
        script_input(&s, "en", "new-script"),
    ));
    assert_ne!(
        second["document"]["document_id"],
        created["document"]["document_id"]
    );
    let text = data(call(
        &k,
        "documents.get",
        json!({"document_id":second["document"]["document_id"]}),
    ));
    assert!(text["content"].as_str().unwrap().contains("# Episode 1"));
    assert!(text["content"].as_str().unwrap().contains("灯塔"));
}

#[test]
fn unknown_structure_never_defaults_to_interior_or_day_and_history_is_explicit() {
    let (_root, k, p, _docs) = setup();
    let s = build(&k, &p, "raw");
    let created = data(call(
        &k,
        "drama.create_script",
        script_input(&s, "en", "unknown"),
    ));
    let original = data(call(
        &k,
        "documents.get",
        json!({"document_id":created["document"]["document_id"]}),
    ));
    let content = original["content"].as_str().unwrap();
    assert!(content.contains(".LOCATION UNSET #1-1#"));
    assert!(!content.contains("INT.") && !content.contains("DAY"));
    let ep = &s["skeleton"]["episodes"][0];
    data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &s,
            json!([{"type":"update_episode","episode_id":ep["episode_id"],"title":"新结构"}]),
            "new-head",
        ),
    ));
    let mapping = data(call(
        &k,
        "drama.get_script_mapping",
        json!({"document_id":created["document"]["document_id"]}),
    ));
    assert!(
        mapping["stale_reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["code"] == "skeleton_changed")
    );
    assert_eq!(mapping["mapping"]["skeleton_ref"]["revision"], 1);
    let historical = data(call(
        &k,
        "drama.create_script",
        script_input(&s, "zh-CN", "historical"),
    ));
    assert_eq!(historical["stale"], true);
    let fixed = data(call(
        &k,
        "documents.get",
        json!({"document_id":historical["document"]["document_id"]}),
    ));
    assert!(fixed["content"].as_str().unwrap().contains(".地点待补充"));
    assert!(!fixed["content"].as_str().unwrap().contains("新结构"));
}

#[test]
fn script_author_boundary_rejects_bad_evidence_and_unrepresentable_headings() {
    let (root, k, p, _docs) = setup();
    let s = build(&k, &p, "raw");
    let agent = Kernel::open(json!({"workspace_path":root.path(),"mode":"agent"})).unwrap();
    assert_eq!(
        call(
            &agent,
            "drama.create_script",
            script_input(&s, "en", "denied")
        )["error"]["code"],
        "forbidden"
    );
    let mut wrong = script_input(&s, "en", "wrong");
    wrong["skeleton_ref"]["sha256"] = json!("0".repeat(64));
    assert_eq!(
        call(&k, "drama.create_script", wrong)["error"]["code"],
        "hetu.stale_evidence"
    );
    for title in [
        "\n@人物\n台词",
        "标题 [[隐藏]]",
        "标题 #场号#",
        "标题\u{2028}新行",
    ] {
        let mut input = script_input(&s, "en", "unsafe-title");
        input["title"] = json!(title);
        assert_eq!(
            call(&k, "drama.create_script", input)["error"]["code"],
            "hetu.format_unrepresentable"
        );
    }
    let docs = data(call(&k, "documents.list", json!({"kind":"drama_script"})));
    assert!(docs["documents"].as_array().unwrap().is_empty());
    let partial = call(
        &k,
        "plot.extract",
        json!({"document_revisions":p["source_revisions"].as_array().unwrap().iter().map(|s|json!({"document_id":s["document_id"],"revision_id":s["revision_id"],"sha256":s["sha256"]})).collect::<Vec<_>>(),"blueprint_revision":2,"options":{"max_nodes":1},"save_result":true,"operation_key":"partial-script-source"}),
    );
    let partial_skeleton = build(&k, &partial["data"]["plot"], "partial-skeleton");
    let result = call(
        &k,
        "drama.create_script",
        script_input(&partial_skeleton, "en", "partial-script"),
    );
    assert_eq!(result["status"], "partial");
    let read = call(
        &agent,
        "drama.get_script_mapping",
        json!({"document_id":result["data"]["document"]["document_id"]}),
    );
    assert_eq!(read["status"], "partial");
}

#[test]
fn script_mapping_and_fixed_text_tampering_fail_closed() {
    let (root, k, p, _docs) = setup();
    let s = build(&k, &p, "raw");
    let created = data(call(
        &k,
        "drama.create_script",
        script_input(&s, "en", "script"),
    ));
    let path = created["document"]["structure_origin"]["mapping_path"]
        .as_str()
        .unwrap();
    std::fs::write(root.path().join(path), b"{}").unwrap();
    assert_eq!(
        call(
            &k,
            "drama.get_script_mapping",
            json!({"document_id":created["document"]["document_id"]})
        )["error"]["code"],
        "hetu.integrity_failure"
    );
    let another = data(call(
        &k,
        "drama.create_script",
        script_input(&s, "en", "another"),
    ));
    let content = another["revision"]["content_path"].as_str().unwrap();
    std::fs::write(root.path().join(content), b"rewritten").unwrap();
    assert_eq!(
        call(
            &k,
            "drama.get_script_mapping",
            json!({"document_id":another["document"]["document_id"]})
        )["error"]["code"],
        "hetu.integrity_failure"
    );
}
fn edit_input(s: &Value, changes: Value, key: &str) -> Value {
    json!({"skeleton_id":s["skeleton"]["skeleton_id"],"expected":{"revision":s["skeleton"]["revision"],"sha256":s["sha256"]},"typed_changes":changes,"operation_key":key})
}
fn scene_update(scene: &Value, day: &str) -> Value {
    json!({"type":"update_scene","scene_id":scene["scene_id"],"title":"夜访","location_ref":scene["location_ref"],"interior_exterior":scene["interior_exterior"],"time_of_day":day,"character_refs":scene["character_refs"],"adaptation_note":"作者保留的改编说明"})
}
fn compare_input(s: &Value, sources: &Value, key: Option<&str>) -> Value {
    let mut input = json!({"skeleton_ref":{"skeleton_id":s["skeleton"]["skeleton_id"],"revision":s["skeleton"]["revision"],"sha256":s["sha256"]},"source_revisions":sources,"save_result":key.is_some()});
    if let Some(key) = key {
        input["operation_key"] = json!(key);
    }
    input
}

#[test]
fn skeleton_uses_only_confirmed_associations_and_preserves_unknown_and_exact_sources() {
    let (_root, k, p, docs) = setup();
    let raw = build(&k, &p, "raw");
    for scene in raw["skeleton"]["episodes"][0]["scenes"].as_array().unwrap() {
        assert!(scene["location_ref"].is_null());
        assert_eq!(scene["time_of_day"], "unknown");
        assert_eq!(scene["interior_exterior"], "unknown");
        assert_eq!(scene["character_refs"], json!([]));
        assert_eq!(scene["dialogue"], "");
        assert_eq!(scene["shot_description"], "");
        assert!(
            scene["missing_fields"]
                .as_array()
                .unwrap()
                .contains(&json!("author_review"))
        );
    }
    let p = confirmed(&k, &p, &docs);
    let s = build(&k, &p, "confirmed");
    let scenes = s["skeleton"]["episodes"][0]["scenes"].as_array().unwrap();
    assert_eq!(scenes.len(), 2);
    assert_eq!(scenes[0]["location_ref"], TOWER);
    assert_eq!(scenes[0]["time_of_day"], "night");
    assert_eq!(scenes[1]["location_ref"], HOME);
    assert_eq!(scenes[1]["time_of_day"], "unknown");
    for scene in scenes {
        assert_eq!(scene["dialogue"], "");
        assert_eq!(scene["shot_description"], "");
        for source in scene["source_refs"].as_array().unwrap() {
            let doc = docs
                .iter()
                .find(|d| d["document"]["document_id"] == source["document_id"])
                .unwrap();
            let loaded = data(call(
                &k,
                "documents.get",
                json!({"document_id":doc["document"]["document_id"],"revision_id":doc["revision"]["revision_id"]}),
            ));
            let content = loaded["content"].as_str().unwrap();
            assert_eq!(
                content.get(
                    source["byte_start"].as_u64().unwrap() as usize
                        ..source["byte_end"].as_u64().unwrap() as usize
                ),
                source["quote"].as_str()
            );
        }
    }
    let second = scenes[1]["plot_node_refs"][0].clone();
    let split = data(call(
        &k,
        "drama.build_skeleton",
        json!({"plot_revision_id":p["plot_revision_id"],"blueprint_revision":2,"episode_options":{"episode_start_node_ids":[second]},"operation_key":"anchors"}),
    ));
    assert_eq!(split["skeleton"]["episodes"].as_array().unwrap().len(), 2);
    assert_eq!(
        data(call(
            &k,
            "drama.get_skeleton",
            json!({"skeleton_id":s["skeleton"]["skeleton_id"]})
        ))["skeleton"],
        s["skeleton"]
    );
}

#[test]
fn author_split_merge_reorder_keep_stable_identity_and_cas_replays_before_current_head() {
    let (_root, k, p, docs) = setup();
    let p = confirmed(&k, &p, &docs);
    let s = build(&k, &p, "initial");
    let first = s["skeleton"]["episodes"][0]["scenes"][0].clone();
    let request = edit_input(
        &s,
        json!([{"type":"split_scene","scene_id":first["scene_id"],"at_node_id":first["plot_node_refs"][1]}]),
        "split",
    );
    let response = call(&k, "drama.edit_skeleton", request.clone());
    let split = data(response.clone());
    let scenes = &split["skeleton"]["episodes"][0]["scenes"];
    assert_eq!(scenes.as_array().unwrap().len(), 3);
    assert_eq!(scenes[0]["scene_id"], first["scene_id"]);
    assert_ne!(scenes[1]["scene_id"], first["scene_id"]);
    let merged = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &split,
            json!([{"type":"merge_scene","scene_id":scenes[0]["scene_id"],"with_scene_id":scenes[1]["scene_id"]}]),
            "merge",
        ),
    ));
    assert_eq!(
        merged["skeleton"]["episodes"][0]["scenes"][0]["scene_id"],
        first["scene_id"]
    );
    assert_eq!(
        merged["skeleton"]["episodes"][0]["scenes"][0]["plot_node_refs"],
        first["plot_node_refs"]
    );
    assert_eq!(call(&k, "drama.edit_skeleton", request.clone()), response);
    let mut obsolete = request.clone();
    obsolete["operation_key"] = json!("obsolete");
    assert_eq!(
        call(&k, "drama.edit_skeleton", obsolete)["error"]["code"],
        "revision_conflict"
    );
    let mut wrong = request;
    wrong["typed_changes"][0]["at_node_id"] = first["plot_node_refs"][0].clone();
    assert_eq!(
        call(&k, "drama.edit_skeleton", wrong)["error"]["code"],
        "idempotency_conflict"
    );
    let ep = merged["skeleton"]["episodes"][0].clone();
    let split_ep = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &merged,
            json!([{"type":"split_episode","episode_id":ep["episode_id"],"at_scene_id":ep["scenes"][1]["scene_id"]}]),
            "split-ep",
        ),
    ));
    assert_eq!(
        split_ep["skeleton"]["episodes"][0]["episode_id"],
        ep["episode_id"]
    );
    let moved = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &split_ep,
            json!([{"type":"move_episode","episode_id":split_ep["skeleton"]["episodes"][1]["episode_id"],"index":0}]),
            "move-ep",
        ),
    ));
    assert_eq!(
        moved["skeleton"]["episodes"][0]["scenes"][0]["scene_id"],
        ep["scenes"][1]["scene_id"]
    );
    let original = data(call(
        &k,
        "drama.get_skeleton",
        json!({"skeleton_id":s["skeleton"]["skeleton_id"],"revision":1}),
    ));
    assert_eq!(original["skeleton"], s["skeleton"]);
    let rebuild = build(&k, &p, "rebuild");
    assert_ne!(
        rebuild["skeleton"]["skeleton_id"],
        s["skeleton"]["skeleton_id"]
    );
}

#[test]
fn comparison_distinguishes_structural_changes_and_unmapped_text_without_rewriting_sources() {
    let (root, k, p, docs) = setup();
    let p = confirmed(&k, &p, &docs);
    let s = build(&k, &p, "initial");
    let ep = &s["skeleton"]["episodes"][0];
    let scene = &ep["scenes"][0];
    let reversed: Vec<_> = scene["plot_node_refs"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .cloned()
        .collect();
    let changed = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &s,
            json!([
                {"type":"set_scene_nodes","scene_id":scene["scene_id"],"plot_node_refs":reversed},
                scene_update(scene,"day"),
                {"type":"remove_scene","scene_id":ep["scenes"][1]["scene_id"]},
                {"type":"add_scene","episode_id":ep["episode_id"],"index":1,"plot_node_refs":[]}
            ]),
            "changes",
        ),
    ));
    let mut sources = changed["skeleton"]["source_revisions"].clone();
    let saved_doc = data(call(
        &k,
        "documents.save",
        json!({"document_id":docs[0]["document"]["document_id"],"base_revision_id":docs[0]["revision"]["revision_id"],"source_format":"markdown","content":"# 改写后的章节\n\n林舟推门。\n","operation_key":"new-source"}),
    ));
    sources[0] = json!({"document_id":saved_doc["document"]["document_id"],"revision_id":saved_doc["revision"]["revision_id"],"sha256":saved_doc["revision"]["sha256"],"source_format":"markdown","size_bytes":saved_doc["revision"]["size_bytes"]});
    let preview = data(call(
        &k,
        "drama.compare",
        compare_input(&changed, &sources, None),
    ));
    assert_eq!(preview["saved"], false);
    assert!(!root.path().join(".hetu/comparisons").exists());
    let kinds: std::collections::BTreeSet<_> = preview["comparison"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["kind"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        std::collections::BTreeSet::from([
            "added",
            "omitted",
            "reordered",
            "modified",
            "unmapped",
            "stale_source"
        ])
    );
    assert_eq!(preview["stale"], true);
    let request = compare_input(&changed, &sources, Some("comparison"));
    let first = call(&k, "drama.compare", request.clone());
    let report = data(first.clone());
    assert_eq!(call(&k, "drama.compare", request), first);
    let read = data(call(
        &k,
        "drama.get_comparison",
        json!({"comparison_id":report["comparison"]["comparison_id"]}),
    ));
    assert_eq!(read["comparison"], report["comparison"]);
    let updated = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &changed,
            json!([{"type":"update_episode","episode_id":ep["episode_id"],"title":"第一集"}]),
            "title",
        ),
    ));
    assert!(
        updated["skeleton"]["revision"].as_u64().unwrap()
            > changed["skeleton"]["revision"].as_u64().unwrap()
    );
    let old = data(call(
        &k,
        "drama.get_comparison",
        json!({"comparison_id":report["comparison"]["comparison_id"]}),
    ));
    assert_eq!(old["comparison"], report["comparison"]);
    assert!(
        old["stale_reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["code"] == "skeleton_changed")
    );
}

#[test]
fn partial_inputs_and_agent_permissions_remain_explicit() {
    let (root, k, p, _docs) = setup();
    let partial = call(
        &k,
        "plot.extract",
        json!({"document_revisions":p["source_revisions"].as_array().unwrap().iter().map(|s|json!({"document_id":s["document_id"],"revision_id":s["revision_id"],"sha256":s["sha256"]})).collect::<Vec<_>>(),"blueprint_revision":2,"options":{"max_nodes":1},"save_result":true,"operation_key":"partial"}),
    );
    assert_eq!(partial["status"], "partial");
    let agent = Kernel::open(json!({"workspace_path":root.path(),"mode":"agent"})).unwrap();
    let built = call(
        &agent,
        "drama.build_skeleton",
        json!({"plot_revision_id":partial["data"]["plot"]["plot_revision_id"],"blueprint_revision":2,"episode_options":{},"operation_key":"partial-build"}),
    );
    assert_eq!(built["status"], "partial");
    let s = data(built);
    let denied = call(
        &agent,
        "drama.edit_skeleton",
        edit_input(&s, json!([{"type":"add_episode","index":1}]), "denied"),
    );
    assert_eq!(denied["error"]["code"], "forbidden");
    let compared = call(
        &agent,
        "drama.compare",
        compare_input(&s, &s["skeleton"]["source_revisions"], None),
    );
    assert_eq!(compared["status"], "partial");
    let mut invalid = compare_input(&s, &s["skeleton"]["source_revisions"], None);
    invalid["operation_key"] = json!("not-permitted");
    assert_eq!(
        call(&k, "drama.compare", invalid)["error"]["code"],
        "invalid_input"
    );
    let mut wrong = json!({"plot_revision_id":p["plot_revision_id"],"blueprint_revision":1,"episode_options":{},"operation_key":"wrong-bp"});
    assert_eq!(
        call(&k, "drama.build_skeleton", wrong.clone())["error"]["code"],
        "hetu.stale_evidence"
    );
    wrong["blueprint_revision"] = json!(2);
    wrong["episode_options"] =
        json!({"episode_start_node_ids":["node_99999999-9999-4999-8999-999999999999"]});
    assert_eq!(
        call(&k, "drama.build_skeleton", wrong)["error"]["code"],
        "invalid_input"
    );
}

#[test]
fn revisions_pagination_and_integrity_checks_never_accept_tampered_history() {
    let (root, k, p, _docs) = setup();
    let s = build(&k, &p, "initial");
    let ep = &s["skeleton"]["episodes"][0];
    let updated = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &s,
            json!([{"type":"update_episode","episode_id":ep["episode_id"],"title":"序章"}]),
            "rename",
        ),
    ));
    let page = data(call(&k, "drama.list_skeletons", json!({"limit":1})));
    assert_eq!(page["skeletons"].as_array().unwrap().len(), 1);
    let cursor = page["next_cursor"].clone();
    assert!(cursor.is_string());
    let next = data(call(
        &k,
        "drama.list_skeletons",
        json!({"limit":1,"cursor":cursor}),
    ));
    assert_eq!(next["skeletons"].as_array().unwrap().len(), 1);
    build(&k, &p, "another");
    assert_eq!(
        call(&k, "drama.list_skeletons", json!({"cursor":cursor}))["error"]["code"],
        "cursor_invalid"
    );
    let source_path = root.path().join(format!(
        "packages/drama/skeletons/{}/1.json",
        s["skeleton"]["skeleton_id"].as_str().unwrap()
    ));
    std::fs::write(source_path, b"{}").unwrap();
    assert_eq!(
        call(
            &k,
            "drama.get_skeleton",
            json!({"skeleton_id":s["skeleton"]["skeleton_id"],"revision":1})
        )["error"]["code"],
        "hetu.integrity_failure"
    );
    assert_eq!(
        call(
            &k,
            "drama.get_skeleton",
            json!({"skeleton_id":updated["skeleton"]["skeleton_id"]})
        )["error"]["code"],
        "hetu.integrity_failure"
    );
}

#[test]
fn manual_empty_scenes_and_source_mapping_are_author_only_and_do_not_duplicate_nodes() {
    let (_root, k, p, _docs) = setup();
    let s = build(&k, &p, "initial");
    let ep = &s["skeleton"]["episodes"][0];
    let invalid = edit_input(
        &s,
        json!([{"type":"add_scene","episode_id":ep["episode_id"],"index":0,"plot_node_refs":ep["scenes"][0]["plot_node_refs"]}]),
        "duplicate",
    );
    assert_eq!(
        call(&k, "drama.edit_skeleton", invalid)["error"]["code"],
        "invalid_input"
    );
    let added = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(&s, json!([{"type":"add_episode","index":1}]), "manual"),
    ));
    let scene = &added["skeleton"]["episodes"][1]["scenes"][0];
    assert_eq!(scene["source_refs"], json!([]));
    assert!(
        scene["missing_fields"]
            .as_array()
            .unwrap()
            .contains(&json!("source_mapping"))
    );
    let moved = data(call(
        &k,
        "drama.edit_skeleton",
        edit_input(
            &added,
            json!([{"type":"move_scene","scene_id":ep["scenes"][0]["scene_id"],"episode_id":added["skeleton"]["episodes"][1]["episode_id"],"index":0}]),
            "move",
        ),
    ));
    assert_eq!(
        moved["skeleton"]["episodes"][1]["scenes"][0]["scene_id"],
        ep["scenes"][0]["scene_id"]
    );
}
