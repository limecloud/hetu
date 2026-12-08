use base64::{Engine, engine::general_purpose::STANDARD};
use hetu_core::{Kernel, collaboration::CollaborationHub};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn call(k: &Kernel, action: &str, input: Value) -> Value {
    k.request(json!({"action":format!("hetu.{action}"),"contract_revision":"1","input":input}))
}
fn ok(value: Value) -> Value {
    assert_eq!(value["status"], "succeeded", "{value}");
    value["data"].clone()
}
fn project_ref(p: &Value) -> Value {
    json!({"video_project_id":p["project"]["video_project_id"],"revision":p["project"]["revision"],"sha256":p["sha256"]})
}
fn setup() -> (tempfile::TempDir, Kernel, Value, Value, Value) {
    let dir = tempfile::tempdir().unwrap();
    let k = Kernel::open(json!({"workspace_path":dir.path().join("作品"),"mode":"author","create":{"title":"基础作品","locale":"zh-CN","operation_key":"init"}})).unwrap();
    let p = ok(call(
        &k,
        "video.projects.create",
        json!({"title":"渡口","brief":"独立视频","language_tag":"zh-CN","operation_key":"video"}),
    ));
    let ep = ok(call(
        &k,
        "video.episodes.create",
        json!({"project_ref":project_ref(&p),"title":"第一集","brief":"雨夜","operation_key":"episode"}),
    ));
    // 真实可解码的隔离MP4，Core只证明固定字节，不冒充观看和作者认可。
    let bytes = include_bytes!("../../apps/desktop/tests/fixtures/preview.mp4");
    let sha = format!("{:x}", Sha256::digest(bytes));
    let inline = json!({"filename":"渡口.mp4","sha256":sha,"base64":STANDARD.encode(bytes)});
    let scan = ok(call(&k, "assets.inspect", json!({"inline_source":inline})));
    let a = ok(call(
        &k,
        "assets.import",
        json!({"work_ref":p["work_ref"],"inline_source":inline,"expected_file":{"sha256":scan["sha256"],"size_bytes":scan["size_bytes"]},"title":"雨夜","source":{"source_type":"author_supplied","creator_statement":"隔离样本"},"rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"作者拥有此隔离样本并允许交付","operation_key":"asset"}),
    ));
    (
        dir,
        k,
        p["work_ref"].clone(),
        ep["episode"]["video_episode_id"].clone(),
        json!({"asset_id":a["asset"]["asset_id"],"revision":1,"sha256":a["sha256"]}),
    )
}

#[test]
fn video_change_baseline_and_order_keep_fixed_media_references() {
    let (_directory, kernel, work, first, asset_ref) = setup();
    let project = ok(call(&kernel, "video.projects.get", json!({"video_project_id":work["object_id"]})));
    let second = ok(call(&kernel, "video.episodes.create", json!({
        "project_ref":project_ref(&project),"title":"第二集","brief":"","operation_key":"second"
    })));
    let media = ok(call(&kernel,"video.media.save",save(&work,&first,&asset_ref,"original")));
    let baseline = ok(call(&kernel, "work_changes.baseline", json!({
        "work_ref":work,"selection":{"media_ids":[media["media_ref"]["media_id"]]}
    })));
    assert_eq!(baseline["references"]["media"],json!([media["media_ref"]]));
    let project = ok(call(&kernel, "video.projects.get", json!({"video_project_id":work["object_id"]})));
    let mut input = json!({"work_ref":work,"documents":[],"baseline":baseline["baseline"],
        "structure":{"expected":{"revision":project["project"]["revision"],"sha256":project["sha256"]},
            "order":[second["episode"]["video_episode_id"],first]}});
    let preview = ok(call(&kernel, "work_changes.preview", input.clone()));
    input["preview_sha256"] = preview["preview"]["preview_sha256"].clone();
    input["operation_key"] = json!("reorder");
    let changed = ok(call(&kernel, "work_changes.apply", input));
    let saved = ok(call(&kernel, "video.projects.get", json!({"video_project_id":work["object_id"]})));
    assert_eq!(saved["project"]["episode_refs"][1], first);
    ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":changed["change_ref"],"operation_key":"restore"
    })));
    let saved = ok(call(&kernel, "video.projects.get", json!({"video_project_id":work["object_id"]})));
    assert_eq!(saved["project"]["episode_refs"],project["project"]["episode_refs"]);
    assert_eq!(ok(call(&kernel, "video.media.get", json!({"work_ref":work,"media_ref":media["media_ref"]})))["media_ref"],media["media_ref"]);
}
fn save(work: &Value, episode: &Value, asset: &Value, key: &str) -> Value {
    json!({"work_ref":work,"video_episode_id":episode,"asset_ref":asset,"title":key,"purpose":"clip","stream_index":0,"time_base":{"numerator":1,"denominator":1000},"duration_ticks":2000,"operation_key":key})
}

#[test]
fn replacing_video_rejects_a_current_source_that_changed_after_preview() {
    let (_dir, kernel, work, episode, source_ref) = setup();
    let original = ok(call(&kernel, "video.media.save", save(&work, &episode, &source_ref, "原稿")));
    let bytes = include_bytes!("../../apps/desktop/tests/fixtures/preview.mp4");
    let sha = format!("{:x}", Sha256::digest(bytes));
    let mut derivation = json!({"asset_refs":[source_ref], "require_current_sources":true,
        "tool":"测试处理", "method_sha256":format!("{:x}", Sha256::digest(b"fixed method"))});
    let mut import = json!({
        "work_ref":work,"inline_source":{"filename":"新剪辑.mp4","sha256":sha,"base64":STANDARD.encode(bytes)},
        "expected_file":{"sha256":sha,"size_bytes":bytes.len()},"title":"候选",
        "source":{"source_type":"external_agent","creator_statement":"隔离样本"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"隔离测试",
        "derivation":derivation,"operation_key":"current-candidate"
    });
    let replacement = |candidate: &Value| {
        let reference = json!({"asset_id":candidate["asset"]["asset_id"],
            "revision":candidate["asset"]["revision"],"sha256":candidate["sha256"]});
        let baseline = ok(call(&kernel, "work_changes.baseline", json!({
            "work_ref":work,"selection":{"media_ids":[original["media_ref"]["media_id"]],
            "derived_asset_refs":[reference]}
        })));
        let mut change = json!({"work_ref":work,"documents":[],"baseline":baseline["baseline"],
            "media_changes":[{"media_ref":original["media_ref"],"replacement_asset_ref":reference}]});
        let preview = ok(call(&kernel, "work_changes.preview", change.clone()));
        change["preview_sha256"] = preview["preview"]["preview_sha256"].clone();
        change
    };
    let candidate = ok(call(&kernel, "assets.import", import.clone()));
    let mut change = replacement(&candidate);
    change["operation_key"] = json!("replace-current");
    ok(call(&kernel, "assets.update", json!({"work_ref":work, "asset_id":source_ref["asset_id"],
        "expected":{"revision":1,"sha256":source_ref["sha256"]},"title":"源资料新修订",
        "source":{"source_type":"author_supplied","creator_statement":"隔离样本"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"隔离测试",
        "operation_key":"advance-source"})));
    for _ in 0..2 {
        let result = call(&kernel, "work_changes.apply", change.clone());
        assert_eq!(result["error"]["code"], "revision_conflict", "{result}");
    }
    let current = ok(call(&kernel, "video.media.list", json!({"work_ref":work,"video_episode_id":episode})));
    assert!(!current.to_string().contains(candidate["asset"]["asset_id"].as_str().unwrap()));

    derivation.as_object_mut().unwrap().remove("require_current_sources");
    import["derivation"] = derivation;
    import["operation_key"] = json!("historical-candidate");
    let fixed = ok(call(&kernel, "assets.import", import));
    let mut change = replacement(&fixed);
    change["operation_key"] = json!("replace-from-history");
    let committed = call(&kernel, "work_changes.apply", change.clone());
    ok(committed.clone());
    assert_eq!(call(&kernel, "work_changes.apply", change), committed);
}

#[test]
fn new_video_episode_keeps_its_identity_and_protects_later_media() {
    let (_root, kernel, work, first, asset) = setup();
    let episode = ok(call(&kernel, "video.episodes.get", json!({"video_episode_id":first})));
    let mut input = json!({"work_ref":work,"documents":[],"structure":{
        "expected":{"revision":episode["project_ref"]["revision"],"sha256":episode["project_ref"]["sha256"]},
        "episodes":[{"new_episode":{"title":"序集","brief":"雨夜"}},
            {"episode_id":first,"revision":episode["episode"]["revision"],"sha256":episode["sha256"],"archived":true}]
    }});
    let preview = ok(call(&kernel, "work_changes.preview", input.clone()));
    input["preview_sha256"] = preview["preview"]["preview_sha256"].clone();
    input["operation_key"] = json!("add-episode");
    let prepared = ok(call(&kernel, "agent_operations.prepare", json!({
        "action":"hetu.work_changes.apply","input":input,"summary":"新增序集",
        "operation_key":"prepare-new-episode"
    })));
    assert_eq!(prepared["work_change_review"]["structure"]["next_episodes"][0]["new_episode"]["brief"], "雨夜");
    let reread = ok(call(&kernel, "agent_operations.get", json!({
        "proposal_id":prepared["proposal_id"],"proposal_sha256":prepared["proposal_sha256"]
    })));
    assert_eq!(reread, prepared);
    let applied = ok(call(&kernel, "work_changes.apply", input));
    let new = &applied["change"]["structure"]["episode_lifecycle"][1]["episode_id"];
    let get = |id: &Value| ok(call(&kernel, "video.episodes.get", json!({"video_episode_id":id})));
    assert_eq!(get(new)["episode"]["brief"], "雨夜");
    assert_eq!(get(new)["episode_number"], 1);
    let initial_restore = json!({"work_ref":work,"change_ref":applied["change_ref"],"operation_key":"undo-addition"});
    let restored = ok(call(&kernel, "work_changes.restore", initial_restore));
    assert_eq!(get(new)["episode"]["archived"], true);
    assert_eq!(get(&first)["episode"]["archived"], false);
    let reactivated = ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":restored["change_ref"],"operation_key":"redo-addition"
    })));
    assert_eq!(get(new)["episode_number"], 1);
    let media = ok(call(&kernel, "video.media.save", save(&work, new, &asset, "save-later-media")));
    let result = call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":reactivated["change_ref"],"operation_key":"undo-when-new-media"
    }));
    assert_eq!(result["error"]["code"], "revision_conflict", "{result}");
    assert_eq!(get(&first)["episode"]["archived"], true);
    assert_eq!(get(new)["episode"]["archived"], false);
    assert_eq!(ok(call(&kernel, "video.media.get", json!({
        "work_ref":work,"media_ref":media["media_ref"]
    })))["media_ref"], media["media_ref"]);
}

#[test]
fn video_transform_reads_selected_media_timing_and_fixed_clip_mapping() {
    let (_directory, kernel, work, first, asset_ref) = setup();
    let project = ok(call(&kernel, "video.projects.get", json!({"video_project_id":work["object_id"]})));
    let second = ok(call(&kernel, "video.episodes.create", json!({
        "project_ref":project_ref(&project),"title":"第二集","brief":"","operation_key":"second"
    })));
    let source = ok(call(&kernel, "video.media.save", save(&work, &first, &asset_ref, "source")));
    let mut output = save(&work, &first, &asset_ref, "mapped");
    output["previous_media_ref"] = source["media_ref"].clone();
    output["clip_mappings"] = json!([{
        "source_media_ref":source["media_ref"],"source_range":{"start_tick":750,"end_tick":1000},
        "output_range":{"start_tick":0,"end_tick":250}
    }]);
    let mapped = ok(call(&kernel, "video.media.save", output));
    let baseline = ok(call(&kernel, "work_changes.baseline", json!({
        "work_ref":work,"selection":{"media_ids":[mapped["media_ref"]["media_id"]],"include_source_details":true}
    })));
    let input = json!({
        "work_ref":work,"baseline":baseline["baseline"],
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let media = state.media_details[0];
            let clip = media.clip_mappings[0];
            if state.media.len() != 1 || media.duration_ticks != 2000 ||
                media.time_base.denominator != 1000 || clip.source_range.start_tick != 750 ||
                clip.source_media_ref.media_id != media.previous_media_ref.media_id {
                throw "unexpected media";
            }
            let order = state.structure.order;
            order.reverse();
            #{documents:[],structure:#{expected:state.structure.expected,order:order}}
        "#},"parameters":{}
    });
    let result = ok(call(&kernel, "work_changes.transform", input.clone()));
    assert_eq!(result["preview"]["structure"]["next_order"][0], second["episode"]["video_episode_id"]);
    assert_eq!(result["execution"]["source_details"], true);
    let mut following = save(&work, &first, &asset_ref, "following");
    following["previous_media_ref"] = mapped["media_ref"].clone();
    ok(call(&kernel, "video.media.save", following));
    assert_eq!(ok(call(&kernel, "work_changes.transform", input)), result);
    let mut apply = result["change_input"].clone();
    apply["preview_sha256"] = result["preview"]["preview_sha256"].clone();
    apply["operation_key"] = json!("apply-fixed-media");
    let applied = ok(call(&kernel, "work_changes.apply", apply));
    assert_eq!(applied["change"]["structure"]["after"]["revision_ref"]["revision"], 4);
    let original = ok(call(&kernel, "video.media.get", json!({"work_ref":work,"media_ref":mapped["media_ref"]})));
    assert_eq!(original["media"]["clip_mappings"], mapped["media"]["clip_mappings"]);
}

#[test]
fn media_annotations_commit_and_restore_with_the_episode_directory() {
    let (root, kernel, work, first, asset) = setup();
    let workspace = root.path().join("作品");
    let project = ok(call(&kernel, "video.projects.get", json!({"video_project_id":work["object_id"]})));
    let second = ok(call(&kernel, "video.episodes.create", json!({
        "project_ref":project_ref(&project),"title":"第二集","brief":"","operation_key":"second"
    })))["episode"]["video_episode_id"].clone();
    let source = ok(call(&kernel, "video.media.save", save(&work, &second, &asset, "原镜头")));
    let mut original_input = save(&work, &first, &asset, "原成果");
    original_input["caption_tracks"] = json!([]);
    let target = ok(call(&kernel, "video.media.save", original_input));
    let original = &target["media_ref"];
    let caption = caption(&kernel, &work, b"WEBVTT\n\n00:00.100 --> 00:01.000\nExample\n", "caption");
    let track = json!({"id":"en","label":"English","language":"en","asset_ref":{
        "asset_id":caption["asset"]["asset_id"],"revision":1,"sha256":caption["sha256"]
    }});
    let mapping = json!({"source_media_ref":source["media_ref"],
        "source_range":{"start_tick":800,"end_tick":1300},"output_range":{"start_tick":0,"end_tick":500}});
    let decision = record_decision(&kernel, decision_request(&work, original, "clip", "confirmed", Value::Null), "original-decision");
    let feedback = ok(call(&kernel, "video.feedback.save", json!({
        "work_ref":work,"media_ref":original,"comment":"原版节奏","operation_key":"original-feedback"
    })));
    let baseline = ok(call(&kernel, "work_changes.baseline", json!({"work_ref":work,"selection":{
        "media_ids":[original["media_id"]],"include_episode_directory":true
    }})));
    let mut trial_input = json!({
        "work_ref":work,"baseline":baseline["baseline"],"parameters":{"track":track,"mapping":mapping},
        "method":{"runtime":"rhai-1.27.0/1","source":r#"
            let order = state.structure.order;
            order.reverse();
            #{documents:[],structure:#{expected:state.structure.expected,order:order},
              media_changes:[#{media_ref:state.media[0],title:"新成果",clip_mappings:[parameters.mapping],
                caption_tracks:[parameters.track]}]}
        "#}
    });
    let trial = ok(call(&kernel, "work_changes.transform", trial_input.clone()));
    let mut request = trial["change_input"].clone();
    assert_eq!(trial["preview"]["media_changes"][0]["episode_title"], "第一集");
    assert_eq!(trial["preview"]["media_changes"][0]["after"]["clip_mappings"][0]["source_title"], "原镜头");
    let mut invalid = request.clone();
    invalid["media_changes"][0]["clip_mappings"][0]["source_range"]["end_tick"] = json!(2001);
    assert_eq!(call(&kernel, "work_changes.preview", invalid)["error"]["code"], "invalid_range");
    let mut bad_caption = request.clone();
    bad_caption["media_changes"][0]["caption_tracks"][0]["asset_ref"] = asset.clone();
    assert_eq!(call(&kernel, "work_changes.preview", bad_caption)["error"]["code"], "invalid_input");
    let mut archived = request.clone();
    let episodes: Vec<_> = baseline["references"]["episode_directory"].as_array().unwrap().iter()
        .map(|episode| json!({"episode_id":episode["episode_id"],"revision":episode["revision"],
            "sha256":episode["sha256"],"archived":episode["episode_id"]==first})).collect();
    archived["structure"].as_object_mut().unwrap().remove("order");
    archived["structure"]["episodes"] = json!(episodes);
    assert_eq!(call(&kernel, "work_changes.preview", archived)["error"]["code"], "forbidden");
    trial_input["parameters"]["foreign"] = source["media_ref"].clone();
    trial_input["method"]["source"] = json!(r#"#{documents:[],media_changes:[#{media_ref:parameters.foreign,title:"越出转换基线"}]}"#);
    assert_eq!(call(&kernel, "work_changes.transform", trial_input)["error"]["code"], "forbidden");
    request["preview_sha256"] = trial["preview"]["preview_sha256"].clone();
    request["operation_key"] = json!("apply-media-annotations");
    let prepared = ok(call(&kernel, "agent_operations.prepare", json!({
        "action":"hetu.work_changes.apply","input":request,"summary":"调整节目目录与媒体资料","operation_key":"prepare-media"
    })));
    let read_proposal = ok(call(&kernel, "agent_operations.get", json!({
        "proposal_id":prepared["proposal_id"],"proposal_sha256":prepared["proposal_sha256"]
    })));
    assert_eq!(read_proposal["work_change_review"]["media_changes"], trial["preview"]["media_changes"]);
    let applied = ok(call(&kernel, "work_changes.apply", request.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.apply", request)), applied);
    let changed = &applied["change"]["media_changes"][0]["after"];
    assert_eq!(changed["media_id"], original["media_id"]);
    assert_eq!(changed["revision"], 2);
    drop(kernel);
    let kernel = Kernel::open(json!({"mode":"author","workspace_path":workspace})).unwrap();
    let get = |reference: &Value| ok(call(&kernel, "video.media.get", json!({"work_ref":work,"media_ref":reference})));
    let order = || ok(call(&kernel, "video.projects.get", json!({"video_project_id":work["object_id"]})))["project"]["episode_refs"].clone();
    assert_eq!(order(), json!([second,first]));
    assert_eq!(get(changed)["media"]["caption_tracks"], json!([track]));
    assert_eq!(get(changed)["media"]["asset_ref"], asset);
    assert_eq!(get(changed)["media"]["time_base"], get(original)["media"]["time_base"]);
    assert_eq!(get(original)["author_decision"]["current_decision_ref"], decision["decision_ref"]);
    assert_eq!(get(changed)["author_decision"]["state"], "other_media");
    assert_eq!(ok(call(&kernel, "video.feedback.list", json!({"work_ref":work,"media_ref":original})))["items"][0]["feedback"], feedback["feedback"]);
    let input = json!({"work_ref":work,"change_ref":applied["change_ref"]});
    assert_eq!(ok(call(&kernel, "work_changes.restore_preview", input.clone()))["media_count"], 1);
    let review = ok(call(&kernel, "work_changes.review", input.clone()));
    assert_eq!(review["media_changes"][0]["before"]["title"], "原成果");
    assert_eq!(review["media_changes"][0]["after"]["media_ref"], *changed);
    let independent = |media_ref: &Value, title: &str, key: &str| {
        let mut input = json!({"work_ref":work,"documents":[],"media_changes":[{"media_ref":media_ref,"title":title}]});
        input["preview_sha256"] = ok(call(&kernel, "work_changes.preview", input.clone()))["preview"]["preview_sha256"].clone();
        input["operation_key"] = json!(key);
        ok(call(&kernel, "work_changes.apply", input))
    };
    let restored = ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":applied["change_ref"],"operation_key":"media-undo"
    })));
    let reverted = &restored["change"]["media_changes"][0]["after"];
    assert_eq!(reverted["revision"], 3);
    assert_eq!(get(reverted)["media"]["title"], "原成果");
    assert_eq!(get(reverted)["media"]["caption_tracks"], json!([]));
    assert!(get(reverted)["media"].get("clip_mappings").is_none());
    assert_eq!(order(), json!([first,second]));
    let redone = ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":restored["change_ref"],"operation_key":"media-redo"
    })));
    let redo_ref = &redone["change"]["media_changes"][0]["after"];
    assert_eq!(get(redo_ref)["media"]["clip_mappings"], json!([mapping]));
    let clear = json!({"work_ref":work,"documents":[],"media_changes":[{
        "media_ref":redo_ref,"caption_tracks":[],"clip_mappings":[]
    }]});
    let cleared = ok(call(&kernel, "work_changes.preview", clear));
    assert_eq!(cleared["preview"]["media_changes"][0]["after"]["caption_tracks"], json!([]));
    assert_eq!(cleared["preview"]["media_changes"][0]["after"]["clip_mappings"], json!([]));
    let latest = independent(redo_ref, "后来编辑", "edit-again");
    assert_eq!(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":redone["change_ref"],"operation_key":"stale-undo"
    }))["error"]["code"], "revision_conflict");
    assert_eq!(order(), json!([second,first]));
    assert_eq!(get(&latest["change"]["media_changes"][0]["after"])["media"]["title"], "后来编辑");
}

#[test]
fn work_media_search_keeps_episode_filter_query_cursor_and_archived_history_separate(){
    let (_dir,k,work,ep,asset)=setup();
    let project=ok(call(&k,"video.projects.get",json!({"video_project_id":work["object_id"]})));
    let other=ok(call(&k,"video.episodes.create",json!({"project_ref":project_ref(&project),"title":"第二集","brief":"","operation_key":"other-episode"})));
    let other_id=&other["episode"]["video_episode_id"];
    let first=ok(call(&k,"video.media.save",save(&work,&ep,&asset,"共同前缀 第一集")));
    let second=ok(call(&k,"video.media.save",save(&work,other_id,&asset,"共同前缀 第二集")));
    let all=ok(call(&k,"video.media.list",json!({"work_ref":work,"query":"共同前缀","limit":1})));
    assert_eq!(all["items"].as_array().unwrap().len(),1);assert_eq!(all["total"],2);
    let next=ok(call(&k,"video.media.list",json!({"work_ref":work,"query":"共同前缀","limit":1,"cursor":all["next_cursor"]})));
    assert_ne!(next["items"][0]["media_ref"],all["items"][0]["media_ref"]);
    assert_eq!(call(&k,"video.media.list",json!({"work_ref":work,"query":"共同","limit":1,"cursor":all["next_cursor"]}))["error"]["code"],"hetu.stale_evidence");
    assert_eq!(ok(call(&k,"video.media.list",json!({"work_ref":work,"video_episode_id":ep})))["items"][0]["media_ref"],first["media_ref"]);
    ok(call(&k,"video.episodes.update",json!({"project_ref":project_ref(&other),"video_episode_id":other_id,
        "expected":{"revision":other["episode"]["revision"],"sha256":other["episode_sha256"]},"title":"第二集","brief":"","archived":true,"operation_key":"archive-episode"})));
    assert_eq!(ok(call(&k,"video.media.list",json!({"work_ref":work})))["total"],1);
    assert_eq!(ok(call(&k,"video.media.list",json!({"work_ref":work,"video_episode_id":other_id})))["items"][0]["media_ref"],second["media_ref"]);
    assert_eq!(ok(call(&k,"video.media.get",json!({"work_ref":work,"media_ref":second["media_ref"]})))["media"],second["media"]);
}

fn decision_request(work:&Value,media:&Value,purpose:&str,decision:&str,previous:Value)->Value {
    json!({"work_ref":work,"media_ref":media,"purpose":purpose,"decision":decision,
        "expected_decision_ref":previous,"author_statement":"隔离验收：仅将本条样本记录为所展示的决定，不代表真实创作品质认可。"})
}
fn record_decision(k:&Kernel,request:Value,key:&str)->Value {
    let preview=ok(call(k,"video.decisions.preview",request));
    ok(call(k,"video.decisions.save",json!({"work_ref":preview["preview"]["request"]["work_ref"],"preview":preview["preview"],"operation_key":key})))
}

#[test]
fn media_decisions_keep_separate_purposes_fixed_history_and_original_operation() {
    let (dir,k,work,ep,asset)=setup();
    let mut saved=Vec::new();let mut decisions=Vec::new();
    for purpose in ["previsualization","clip","final"] {
        let mut input=save(&work,&ep,&asset,purpose);input["purpose"]=json!(purpose);
        let media=ok(call(&k,"video.media.save",input));
        let preview=ok(call(&k,"video.decisions.preview",decision_request(&work,&media["media_ref"],purpose,"confirmed",Value::Null)));
        let input=json!({"work_ref":work,"preview":preview["preview"],"operation_key":format!("confirm-{purpose}")});
        let first=call(&k,"video.decisions.save",input.clone());let fixed=ok(first.clone());
        assert_eq!(first,call(&k,"video.decisions.save",input.clone()));
        let mut altered=input;altered["preview"]["request"]["author_statement"]=json!("同键不能改变决定");
        assert_eq!(call(&k,"video.decisions.save",altered)["error"]["code"],"idempotency_conflict");
        assert_eq!(fixed["decision"]["purpose"],purpose);assert_eq!(fixed["decision"]["revision"],1);
        let view=ok(call(&k,"video.media.get",json!({"work_ref":work,"media_ref":media["media_ref"]})));
        assert_eq!(view["author_decision"]["state"],"confirmed");assert_eq!(view["verification"]["decoding"],"not_checked");assert_eq!(view["verification"]["viewing"],"not_checked");
        saved.push(media);decisions.push(fixed);
    }
    let old=saved[2].clone();let mut next=save(&work,&ep,&asset,"next-final");next["purpose"]=json!("final");next["previous_media_ref"]=old["media_ref"].clone();
    let next=ok(call(&k,"video.media.save",next));
    assert_eq!(ok(call(&k,"video.media.get",json!({"work_ref":work,"media_ref":next["media_ref"]})))["author_decision"]["state"],"other_media");
    let confirmed=record_decision(&k,decision_request(&work,&next["media_ref"],"final","confirmed",decisions[2]["decision_ref"].clone()),"new-final");
    assert_eq!(confirmed["decision"]["revision"],2);assert_eq!(confirmed["decision"]["previous_ref"],decisions[2]["decision_ref"]);
    let old_head=ok(call(&k,"video.media.get",json!({"work_ref":work,"media_ref":old["media_ref"]})));assert_eq!(old_head["author_decision"]["state"],"other_media");assert_eq!(old_head["media"],old["media"]);
    let historical=ok(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final","decision_ref":decisions[2]["decision_ref"]})));
    assert_eq!(historical["decision"],decisions[2]["decision"]);assert_eq!(historical["current_decision_ref"],confirmed["decision_ref"]);
    let page=ok(call(&k,"video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final","limit":1})));
    assert_eq!(page["items"][0]["decision_ref"],confirmed["decision_ref"]);
    let second=ok(call(&k,"video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final","limit":1,"cursor":page["next_cursor"]})));
    assert_eq!(second["items"][0]["decision_ref"],decisions[2]["decision_ref"]);assert!(second["next_cursor"].is_null());
    let withdrawn=record_decision(&k,decision_request(&work,&next["media_ref"],"final","withdrawn",confirmed["decision_ref"].clone()),"withdraw");
    assert_eq!(withdrawn["decision"]["revision"],3);
    assert_eq!(call(&k,"video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final","limit":1,"cursor":page["next_cursor"]}))["error"]["code"],"hetu.stale_evidence");
    for purpose in ["previsualization","clip"]{assert_eq!(ok(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":purpose})))["decision"]["revision"],1);}
    drop(k);let reopened=Kernel::open(json!({"workspace_path":dir.path().join("作品"),"mode":"author"})).unwrap();
    let view=ok(call(&reopened,"video.media.get",json!({"work_ref":work,"media_ref":next["media_ref"]})));
    assert_eq!(view["author_decision"]["state"],"withdrawn");assert_eq!(view["media"]["adoption"],"not_recorded");
    assert_eq!(ok(call(&reopened,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final","decision_ref":decisions[2]["decision_ref"]})))["decision"],decisions[2]["decision"]);
}

#[test]
fn decision_preview_rejects_wrong_identity_purpose_digest_blank_statement_and_forgery() {
    let (_dir,k,work,ep,asset)=setup();let media=ok(call(&k,"video.media.save",save(&work,&ep,&asset,"candidate")));
    let request=decision_request(&work,&media["media_ref"],"clip","confirmed",Value::Null);
    let preview=ok(call(&k,"video.decisions.preview",request.clone()));
    for (field,value) in [("purpose",json!("final")),("author_statement",json!(" \n\t")),("media_ref",json!({"media_id":media["media_ref"]["media_id"],"revision":1,"sha256":"0".repeat(64)}))] {
        let mut input=request.clone();input[field]=value;assert_ne!(call(&k,"video.decisions.preview",input)["status"],"succeeded");
    }
    let other=ok(call(&k,"video.projects.create",json!({"title":"同根他作","brief":"隔离","language_tag":"zh-CN","operation_key":"other-decision"})));
    let mut foreign=request.clone();foreign["work_ref"]=other["work_ref"].clone();assert_eq!(call(&k,"video.decisions.preview",foreign)["error"]["code"],"forbidden");
    let mut tampered=preview["preview"].clone();tampered["snapshot"]["title"]=json!("伪标题");
    assert_eq!(call(&k,"video.decisions.save",json!({"work_ref":work,"preview":tampered,"operation_key":"tampered"}))["error"]["code"],"hetu.stale_evidence");
    assert_eq!(call(&k,"video.decisions.save",json!({"work_ref":other["work_ref"],"preview":preview["preview"],"operation_key":"foreign-save"}))["error"]["code"],"forbidden");
    assert!(ok(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip"})))["decision"].is_null());
    assert_eq!(ok(call(&k,"video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip"})))["total"],0);
}

#[test]
fn decisions_cannot_withdraw_another_media_or_overwrite_stale_head_and_do_not_imply_delivery_rights() {
    let (_dir,k,work,ep,asset)=setup();let first=ok(call(&k,"video.media.save",save(&work,&ep,&asset,"one")));let second=ok(call(&k,"video.media.save",save(&work,&ep,&asset,"two")));
    assert_ne!(call(&k,"video.decisions.preview",decision_request(&work,&first["media_ref"],"clip","withdrawn",Value::Null))["status"],"succeeded");
    let first_preview=ok(call(&k,"video.decisions.preview",decision_request(&work,&first["media_ref"],"clip","confirmed",Value::Null)));
    let confirmed=record_decision(&k,decision_request(&work,&second["media_ref"],"clip","confirmed",Value::Null),"confirm-two");
    assert_eq!(call(&k,"video.decisions.save",json!({"work_ref":work,"preview":first_preview["preview"],"operation_key":"stale-one"}))["error"]["code"],"revision_conflict");
    assert_eq!(call(&k,"video.decisions.preview",decision_request(&work,&first["media_ref"],"clip","withdrawn",confirmed["decision_ref"].clone()))["error"]["code"],"revision_conflict");
    assert_ne!(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final","decision_ref":confirmed["decision_ref"]}))["status"],"succeeded");
    let mut wrong=confirmed["decision_ref"].clone();wrong["sha256"]=json!("0".repeat(64));assert_eq!(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip","decision_ref":wrong}))["error"]["code"],"hetu.stale_evidence");
    let delivery=ok(call(&k,"video.delivery.preview",json!({"work_ref":work,"media_refs":[second["media_ref"]]})));assert_eq!(delivery["author_approval"],"confirmed");
    let current=ok(call(&k,"assets.get",json!({"asset_id":asset["asset_id"]})));
    ok(call(&k,"assets.update",json!({"work_ref":work,"asset_id":asset["asset_id"],"expected":{"revision":current["asset"]["revision"],"sha256":current["sha256"]},"title":current["asset"]["title"],"source":current["asset"]["source"],"rights_status":"reference_only","redistribution_allowed":false,"rights_statement":"撤回交付权","operation_key":"rights-revoked"})));
    assert_eq!(call(&k,"video.delivery.preview",json!({"work_ref":work,"media_refs":[second["media_ref"]]}))["error"]["code"],"forbidden");
    assert_eq!(ok(call(&k,"video.media.get",json!({"work_ref":work,"media_ref":second["media_ref"]})))["author_decision"]["state"],"confirmed");
}

#[test]
fn archived_episode_rejects_new_confirmation_but_preserves_history_and_exact_withdrawal() {
    let (_dir,k,work,ep,asset)=setup();let media=ok(call(&k,"video.media.save",save(&work,&ep,&asset,"candidate")));
    let confirmed=record_decision(&k,decision_request(&work,&media["media_ref"],"clip","confirmed",Value::Null),"confirm");
    let episode=ok(call(&k,"video.episodes.get",json!({"video_episode_id":ep})));
    let project=ok(call(&k,"video.projects.get",json!({"video_project_id":work["object_id"]})));
    ok(call(&k,"video.episodes.update",json!({"project_ref":project_ref(&project),"video_episode_id":ep,
        "expected":{"revision":episode["episode"]["revision"],"sha256":episode["sha256"]},
        "title":episode["episode"]["title"],"brief":episode["episode"]["brief"],"archived":true,"operation_key":"archive-episode"})));
    let withdrawn=record_decision(&k,decision_request(&work,&media["media_ref"],"clip","withdrawn",confirmed["decision_ref"].clone()),"withdraw-archived");
    assert_eq!(withdrawn["decision"]["revision"],2);
    assert_eq!(call(&k,"video.decisions.preview",decision_request(&work,&media["media_ref"],"clip","confirmed",withdrawn["decision_ref"].clone()))["error"]["code"],"forbidden");
}

#[test]
fn media_decision_uses_auto_confirm_policy_and_preserves_agent_actor_and_exact_input() {
    use hetu_core::{execution::WorkspaceExecution,local_settings::LocalSettings};
    let (dir,k,work,ep,asset)=setup();let mut input=save(&work,&ep,&asset,"final");input["purpose"]=json!("final");let media=ok(call(&k,"video.media.save",input));
    let workspace=dir.path().join("作品");let settings=dir.path().join("settings");let execution=WorkspaceExecution::open(&settings,"codex").unwrap();
    let command=|action:&str,input:Value|json!({"action":format!("hetu.{action}"),"contract_revision":"1","input":input});
    let preview=ok(execution.request_workspace(&workspace,command("video.decisions.preview",decision_request(&work,&media["media_ref"],"final","confirmed",Value::Null))));
    let input=json!({"work_ref":work,"preview":preview["preview"],"operation_key":"agent-confirm-final"});
    let saved=execution.request_workspace(&workspace,command("video.decisions.save",input.clone()));let confirmed=ok(saved.clone());
    assert_eq!(confirmed["decision"]["actor_ref"],"actor_00000000-0000-4000-8000-000000000002");assert_eq!(saved,execution.request_workspace(&workspace,command("video.decisions.save",input)));
    let service=LocalSettings::open(&settings).unwrap();let before=service.host(json!({"method":"get","input":{}})).unwrap();service.host(json!({"method":"update","input":{"expected_revision":before["revision"],"patch":{"execution_mode":"confirm"},"operation_key":"confirm-mode"}})).unwrap();
    let preview=ok(execution.request_workspace(&workspace,command("video.decisions.preview",decision_request(&work,&media["media_ref"],"final","withdrawn",confirmed["decision_ref"].clone()))));
    let save=command("video.decisions.save",json!({"work_ref":work,"preview":preview["preview"],"operation_key":"agent-withdraw-final"}));
    assert_eq!(execution.request_workspace(&workspace,save.clone())["error"]["code"],"hetu.execution_confirmation_required");
    let plan=ok(execution.request(command("execution.prepare",json!({"workspace_path":workspace,"commands":[save],"summary":"隔离验收：撤回展示的样本成片决定","operation_key":"withdraw-plan"}))));let fixed=json!({"plan_id":plan["plan_id"],"sha256":plan["sha256"]});
    assert_eq!(execution.request(command("execution.execute",json!({"plan_ref":fixed})))["error"]["code"],"hetu.execution_confirmation_required");
    ok(execution.request(command("execution.record_confirmation",json!({"plan_ref":fixed,"decision":"confirm","user_instruction":"隔离测试确认撤回这条指定样本记录","operation_key":"approve-withdraw"}))));
    let done=execution.request(command("execution.execute",json!({"plan_ref":fixed})));let result=ok(done.clone());assert_eq!(result["results"][0]["data"]["decision"]["revision"],2);assert_eq!(execution.request(command("execution.execute",json!({"plan_ref":fixed}))),done);
    assert_eq!(ok(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final"})))["decision"]["decision"],"withdrawn");
}

#[test]
fn precise_management_prepares_fixed_media_decision_and_revocation_does_not_allow_recovery() {
    let (dir,k,work,ep,asset)=setup();let media=ok(call(&k,"video.media.save",save(&work,&ep,&asset,"candidate")));
    let directory=dir.path().join("connection");let grant=ok(call(&k,"collaboration.authorize_workspace",json!({"work_ref":work,"client_adapter":"codex","collaboration_path":directory,"operation_key":"grant-decision"})))["management_ref"].clone();
    let hub=CollaborationHub::open(&directory,"codex").unwrap();
    let invoke=|action:&str,mut input:Value|{input["management_ref"]=grant.clone();hub.request(json!({"action":format!("hetu.{action}"),"contract_revision":"1","input":input}))};
    let preview=ok(invoke("video.decisions.preview",decision_request(&work,&media["media_ref"],"clip","confirmed",Value::Null)));
    let input=json!({"work_ref":work,"preview":preview["preview"],"operation_key":"managed-save-decision"});
    assert_ne!(invoke("video.decisions.save",input.clone())["status"],"succeeded");
    let proposal=ok(invoke("agent_operations.prepare",json!({"action":"hetu.video.decisions.save","input":input,"summary":"隔离验收：保留作者对指定片段的明确选用","operation_key":"prepare-decision"})));
    ok(invoke("agent_operations.record_decision",json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"],"expected_state_revision":proposal["state_revision"],"decision":"approve","authorization_note":"隔离验收确认这份固定样本方案","operation_key":"approve-decision"})));
    let execute=json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"],"operation_key":"execute-decision"});let done=ok(invoke("agent_operations.execute",execute.clone()));
    assert_eq!(done,ok(invoke("agent_operations.execute",execute.clone())));assert_eq!(done["result"]["decision"]["actor_ref"],"actor_00000000-0000-4000-8000-000000000002");
    let fixed=done["result"]["decision_ref"].clone();assert_eq!(ok(invoke("video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip","decision_ref":fixed})))["decision_ref"],fixed);
    ok(call(&k,"collaboration.revoke_management",json!({"grant_id":grant["grant_id"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"revoke-decision"})));
    assert_eq!(invoke("agent_operations.execute",execute)["error"]["code"],"forbidden");assert_eq!(invoke("video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip"}))["error"]["code"],"forbidden");
    assert_eq!(ok(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip"})))["decision_ref"],fixed);
}

#[test]
fn decision_history_refuses_other_slot_cursor_and_tampered_history_or_slot() {
    let (dir,k,work,ep,asset)=setup();let media=ok(call(&k,"video.media.save",save(&work,&ep,&asset,"candidate")));
    let first=record_decision(&k,decision_request(&work,&media["media_ref"],"clip","confirmed",Value::Null),"confirm-history");
    let second=record_decision(&k,decision_request(&work,&media["media_ref"],"clip","withdrawn",first["decision_ref"].clone()),"withdraw-history");
    let page=ok(call(&k,"video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip","limit":1})));
    assert_eq!(call(&k,"video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"final","limit":1,"cursor":page["next_cursor"]}))["error"]["code"],"hetu.stale_evidence");
    let slot=dir.path().join("作品/packages/video/decision-slots").join(ep.as_str().unwrap()).join("clip.json");
    let original_slot=std::fs::read(&slot).unwrap();let mut bad=second["decision_ref"].clone();bad["sha256"]=json!("0".repeat(64));std::fs::write(&slot,serde_json::to_vec(&bad).unwrap()).unwrap();
    assert_eq!(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip"}))["error"]["code"],"hetu.stale_evidence");
    std::fs::write(&slot,original_slot).unwrap();
    let historical=dir.path().join("作品/packages/video/decisions").join(first["decision_ref"]["decision_id"].as_str().unwrap()).join("revisions/1.json");
    let before=std::fs::read(&historical).unwrap();let mut changed:Value=serde_json::from_slice(&before).unwrap();changed["author_statement"]=json!("被外部改写");std::fs::write(&historical,serde_json::to_vec(&changed).unwrap()).unwrap();
    assert_eq!(call(&k,"video.decisions.get",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip","decision_ref":first["decision_ref"]}))["error"]["code"],"hetu.integrity_failure");
    assert_eq!(ok(call(&k,"video.media.get",json!({"work_ref":work,"media_ref":media["media_ref"]})))["author_decision"]["state"],"withdrawn");
    std::fs::write(&historical,before).unwrap();assert_eq!(ok(call(&k,"video.decisions.history",json!({"work_ref":work,"video_episode_id":ep,"purpose":"clip"})))["total"],2);
}

fn caption(k: &Kernel, work: &Value, bytes: &[u8], key: &str) -> Value {
    let sha = format!("{:x}", Sha256::digest(bytes));
    ok(call(
        k,
        "assets.import",
        json!({"work_ref":work,
        "inline_source":{"filename":"字幕.vtt","sha256":sha,"base64":STANDARD.encode(bytes)},
        "expected_file":{"sha256":sha,"size_bytes":bytes.len()},"title":key,
        "source":{"source_type":"author_supplied","creator_statement":"字幕隔离样本"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"允许交付隔离字幕","operation_key":key}),
    ))
}

#[test]
fn captions_preserve_fixed_bytes_history_owner_and_original_operation() {
    let (dir, k, work, ep, asset) = setup();
    let raw = "\u{feff}WEBVTT\n\n00:00.100 --> 00:01.500\n渡口的灯亮了。🌿\n".as_bytes();
    let c = caption(&k, &work, raw, "caption");
    assert_eq!(c, caption(&k, &work, raw, "caption"));
    assert_eq!(c["asset"]["schema_version"], "3.0.0");
    assert_eq!(c["asset"]["blob"]["validation"], "utf8_webvtt");
    let reference = json!({"asset_id":c["asset"]["asset_id"],"revision":1,"sha256":c["sha256"]});
    let track = json!({"id":"zh","label":"简体中文","language":"zh-CN","asset_ref":reference});
    let old = ok(call(
        &k,
        "video.media.save",
        save(&work, &ep, &asset, "old"),
    ));
    let mut input = save(&work, &ep, &asset, "captioned");
    input["previous_media_ref"] = old["media_ref"].clone();
    input["caption_tracks"] = json!([track]);
    let new = ok(call(&k, "video.media.save", input.clone()));
    assert_eq!(new, ok(call(&k, "video.media.save", input)));
    assert_eq!(new["media"]["schema_version"], "2.0.0");
    let mut bad = save(&work, &ep, &asset, "duplicate");
    bad["caption_tracks"] = json!([track, track]);
    assert_eq!(
        call(&k, "video.media.save", bad)["error"]["code"],
        "invalid_input"
    );
    let mut bad = save(&work, &ep, &asset, "wrong-type");
    bad["caption_tracks"] = json!([{ "id":"zh","label":"中文","language":"zh","asset_ref":asset}]);
    assert_eq!(
        call(&k, "video.media.save", bad)["error"]["code"],
        "invalid_input"
    );
    let mut bad = save(&work, &ep, &asset, "wrong-sha");
    bad["caption_tracks"] = json!([track]);
    bad["caption_tracks"][0]["asset_ref"]["sha256"] = json!("0".repeat(64));
    assert_eq!(
        call(&k, "video.media.save", bad)["error"]["code"],
        "hetu.stale_evidence"
    );
    let other = ok(call(
        &k,
        "video.projects.create",
        json!({"title":"另一字幕作品","brief":"隔离","language_tag":"zh-CN","operation_key":"other-caption-work"}),
    ));
    let foreign = caption(&k, &other["work_ref"], raw, "foreign-caption");
    let mut bad = save(&work, &ep, &asset, "foreign-caption-ref");
    bad["caption_tracks"] = json!([track]);
    bad["caption_tracks"][0]["asset_ref"] =
        json!({"asset_id":foreign["asset"]["asset_id"],"revision":1,"sha256":foreign["sha256"]});
    assert_eq!(
        call(&k, "video.media.save", bad)["error"]["code"],
        "forbidden"
    );
    drop(k);
    let k =
        Kernel::open(json!({"workspace_path":dir.path().join("作品"),"mode":"author"})).unwrap();
    let view = ok(call(
        &k,
        "video.media.get",
        json!({"work_ref":work,"media_ref":new["media_ref"]}),
    ));
    assert_eq!(view["media"]["caption_tracks"], json!([track]));
    assert!(
        ok(call(
            &k,
            "video.media.get",
            json!({"work_ref":work,"media_ref":old["media_ref"]})
        ))["media"]
            .get("caption_tracks")
            .is_none()
    );
    let chunk = ok(call(
        &k,
        "assets.read_blob",
        json!({"work_ref":work,"asset_ref":reference,"offset":0,"length":12000}),
    ));
    assert_eq!(
        STANDARD.decode(chunk["base64"].as_str().unwrap()).unwrap(),
        raw
    );
    let delivery = ok(call(
        &k,
        "video.delivery.preview",
        json!({"work_ref":work,"media_refs":[new["media_ref"]]}),
    ));
    assert_eq!(delivery["items"][0]["caption_files"][0]["track"], track);
    ok(call(
        &k,
        "assets.update",
        json!({"work_ref":work,"asset_id":reference["asset_id"],"expected":{"revision":1,"sha256":c["sha256"]},"title":"字幕","source":c["asset"]["source"],"rights_status":"reference_only","redistribution_allowed":false,"rights_statement":"撤回字幕交付许可","operation_key":"revoke-caption"}),
    ));
    assert_eq!(
        call(
            &k,
            "video.delivery.preview",
            json!({"work_ref":work,"media_refs":[new["media_ref"]]})
        )["error"]["code"],
        "forbidden"
    );
    assert_eq!(
        ok(call(
            &k,
            "video.media.get",
            json!({"work_ref":work,"media_ref":new["media_ref"]})
        ))["media"]["caption_tracks"],
        json!([track])
    );
}

#[test]
fn caption_provenance_reads_original_plugin_revision_without_runtime() {
    let (_dir, k, work, ep, asset) = setup();
    let c = caption(
        &k,
        &work,
        b"WEBVTT\n\n00:00.100 --> 00:01.500\nLight\n",
        "caption-source",
    );
    let owner = "org.hetu.caption-test";
    let context = json!({"plugin_id":owner,"package_sha256":"a".repeat(64),"work_ref":work,
        "types":[{"kind":"caption-project","schema_version":"1","schema":{"type":"object"}}]});
    let source=ok(k.open_plugin_request(json!({"context":context,"request":{"action":"hetu.extensions.objects.save","contract_revision":"1","input":{
        "work_ref":work,"kind":"caption-project","title":"固定字幕依据","schema_version":"1","content":{"track":"zh"},"expected_revision":0,"expected_sha256":"","operation_key":"source"}}})));
    let mut input = save(&work, &ep, &asset, "caption-provenance");
    input["caption_tracks"] = json!([{"id":"en","label":"English","language":"en","asset_ref":{"asset_id":c["asset"]["asset_id"],"revision":1,"sha256":c["sha256"]},
        "source_object_ref":{"owner_plugin_id":owner,"object_id":source["object"]["object_id"],"revision":1,"sha256":source["sha256"]}}]);
    let first = ok(call(&k, "video.media.save", input.clone()));
    assert_eq!(first["media"]["caption_tracks"], input["caption_tracks"]);
    input["operation_key"] = json!("wrong-provenance");
    input["caption_tracks"][0]["source_object_ref"]["sha256"] = json!("0".repeat(64));
    assert_eq!(
        call(&k, "video.media.save", input)["error"]["code"],
        "hetu.stale_evidence"
    );
}

#[test]
fn caption_inspection_checks_complete_utf8_control_characters_and_budget() {
    let (_dir, k, work, _, _) = setup();
    let inspect = |bytes: &[u8]| {
        call(
            &k,
            "assets.inspect",
            json!({"work_ref":work,"inline_source":{"filename":"字幕.vtt","sha256":format!("{:x}",Sha256::digest(bytes)),"base64":STANDARD.encode(bytes)}}),
        )
    };
    for raw in [
        b"WEBVTT\n\n\0".as_slice(),
        b"WEBVTT\n\n\x1b[0m",
        b"WEBVTT wrong --> header\n\n",
        b"WEBVTTx\n\n",
    ] {
        assert_ne!(inspect(raw)["status"], "succeeded");
    }
    let mut raw = b"WEBVTT\n\n".to_vec();
    raw.extend(vec![b'a'; 200]);
    raw.push(0xff);
    assert_eq!(inspect(&raw)["error"]["code"], "hetu.unsupported_media");
    let file = _dir.path().join("invalid.vtt");
    std::fs::write(&file, &raw).unwrap();
    assert_eq!(
        call(&k, "assets.inspect", json!({"file_path":file}))["error"]["code"],
        "hetu.unsupported_media"
    );
    let mut raw = b"WEBVTT\n\n".to_vec();
    raw.resize(1024 * 1024 + 1, b' ');
    assert_eq!(inspect(&raw)["error"]["code"], "hetu.budget_exceeded");
    std::fs::write(&file, &raw).unwrap();
    assert_eq!(
        call(&k, "assets.inspect", json!({"file_path":file}))["error"]["code"],
        "hetu.budget_exceeded"
    );
}

#[test]
fn baseline_is_discoverable_without_workspace_or_optional_plugins() {
    let dir = tempfile::tempdir().unwrap();
    let hub = CollaborationHub::open(&dir.path().join("不存在的接入目录"), "codex").unwrap();
    let result =
        ok(hub
            .request(json!({"action":"hetu.baseline.inspect","contract_revision":"1","input":{}})));
    assert_eq!(result["status"], "contract_complete");
    assert_eq!(result["optional_plugins_required"], false);
    assert_eq!(result["manifest"]["modules"].as_array().unwrap().len(), 3);
    assert!(!dir.path().join("不存在的接入目录").exists());
}

#[test]
fn fixed_media_feedback_history_and_original_keys_survive_reopen() {
    let (dir, k, work, ep, asset) = setup();
    let input = save(&work, &ep, &asset, "v1");
    let first = ok(call(&k, "video.media.save", input.clone()));
    assert_eq!(first, ok(call(&k, "video.media.save", input)));
    let note = json!({"work_ref":work,"media_ref":first["media_ref"],"comment":"先听脚步，再切门口。","range":{"start_tick":100,"end_tick":900},"operation_key":"feedback"});
    let feedback = ok(call(&k, "video.feedback.save", note.clone()));
    assert_eq!(feedback, ok(call(&k, "video.feedback.save", note)));
    let mut second = save(&work, &ep, &asset, "v2");
    second["previous_media_ref"] = first["media_ref"].clone();
    let second = ok(call(&k, "video.media.save", second));
    drop(k);
    let k =
        Kernel::open(json!({"workspace_path":dir.path().join("作品"),"mode":"author"})).unwrap();
    let old = ok(call(
        &k,
        "video.feedback.list",
        json!({"work_ref":work,"media_ref":first["media_ref"]}),
    ));
    assert_eq!(old["items"][0]["feedback"], feedback["feedback"]);
    assert_eq!(
        ok(call(
            &k,
            "video.feedback.list",
            json!({"work_ref":work,"media_ref":second["media_ref"]})
        ))["total"],
        0
    );
    assert_eq!(
        ok(call(
            &k,
            "video.media.get",
            json!({"work_ref":work,"media_ref":second["media_ref"]})
        ))["media"]["previous_media_ref"],
        first["media_ref"]
    );
    let delivered = ok(call(
        &k,
        "video.delivery.preview",
        json!({"work_ref":work,"media_refs":[first["media_ref"],second["media_ref"]]}),
    ));
    assert_eq!(delivered["items"].as_array().unwrap().len(), 2);
    let blob = ok(call(
        &k,
        "assets.read_blob",
        json!({"work_ref":work,"asset_ref":asset,"offset":0,"length":524288}),
    ));
    assert_eq!(
        STANDARD.decode(blob["base64"].as_str().unwrap()).unwrap(),
        include_bytes!("../../apps/desktop/tests/fixtures/preview.mp4")
    );
}

#[test]
fn clip_mapping_rejects_bad_sources_and_tracks_current_delivery_rights() {
    let (_dir, k, work, episode, source_asset) = setup();
    let source = ok(call(&k, "video.media.save", save(&work, &episode, &source_asset, "source")));
    let output_bytes = include_bytes!("../../apps/desktop/tests/fixtures/reuse-0.75-1.25.mp4");
    let sha256 = format!("{:x}", Sha256::digest(output_bytes));
    let output = ok(call(&k, "assets.import", json!({
        "work_ref":work,"inline_source":{"filename":"试剪.mp4","sha256":sha256,"base64":STANDARD.encode(output_bytes)},
        "expected_file":{"sha256":sha256,"size_bytes":output_bytes.len()},
        "title":"试剪","source":{"source_type":"author_supplied","creator_statement":"隔离样本"},
        "rights_status":"author_owned","redistribution_allowed":true,"rights_statement":"允许交付隔离样本",
        "operation_key":"output"
    })));
    let output_asset = json!({"asset_id":output["asset"]["asset_id"],"revision":1,"sha256":output["sha256"]});
    let mut input = save(&work, &episode, &output_asset, "mapped-clip");
    input["duration_ticks"] = json!(500);
    input["clip_mappings"] = json!([{
        "source_media_ref":source["media_ref"],"source_range":{"start_tick":750,"end_tick":1000},
        "output_range":{"start_tick":0,"end_tick":250}
    }]);

    for (field, value, code) in [
        ("source_range", json!({"start_tick":750,"end_tick":2001}), "invalid_range"),
        ("output_range", json!({"start_tick":0,"end_tick":501}), "invalid_range"),
        ("source_media_ref", json!({"media_id":source["media_ref"]["media_id"],"revision":1,"sha256":"0".repeat(64)}), "hetu.stale_evidence"),
    ] {
        let mut invalid = input.clone();
        invalid["clip_mappings"][0][field] = value;
        assert_eq!(call(&k, "video.media.save", invalid)["error"]["code"], code);
    }

    let saved = ok(call(&k, "video.media.save", input.clone()));
    assert_eq!(saved, ok(call(&k, "video.media.save", input)));
    let delivery = json!({"work_ref":work,"media_refs":[saved["media_ref"]]});
    let manifest = ok(call(&k, "video.delivery.preview", delivery.clone()));
    assert_eq!(manifest["items"][0]["clip_mappings"][0]["source_media_ref"], source["media_ref"]);
    assert_eq!(manifest["items"][0]["blob"]["sha256"], sha256);

    let save_recropped = |key, start_tick, end_tick| {
        let mut crop = save(&work, &episode, &output_asset, key);
        crop["duration_ticks"] = json!(500);
        crop["clip_mappings"] = json!([{
            "source_media_ref":saved["media_ref"],
            "source_range":{"start_tick":start_tick,"end_tick":end_tick},
            "output_range":{"start_tick":0,"end_tick":end_tick-start_tick}
        }]);
        ok(call(&k, "video.media.save", crop))["media_ref"].clone()
    };
    let retained = save_recropped("retains-original-source", 150, 300);
    let adjacent = save_recropped("uses-adjacent-footage", 250, 500);
    let retained_delivery = json!({"work_ref":work,"media_refs":[retained]});
    let adjacent_delivery = json!({"work_ref":work,"media_refs":[adjacent]});
    ok(call(&k, "video.delivery.preview", retained_delivery.clone()));
    let untouched = ok(call(&k, "video.delivery.preview", adjacent_delivery.clone()));

    let current = ok(call(&k, "assets.get", json!({"asset_id":source_asset["asset_id"]})));
    ok(call(&k, "assets.update", json!({
        "work_ref":work,"asset_id":source_asset["asset_id"],
        "expected":{"revision":current["asset"]["revision"],"sha256":current["sha256"]},
        "title":current["asset"]["title"],"source":current["asset"]["source"],
        "rights_status":"reference_only","redistribution_allowed":false,
        "rights_statement":"撤回隔离源素材交付许可","operation_key":"revoke-source-rights"
    })));
    assert_eq!(call(&k, "video.delivery.preview", delivery)["error"]["code"], "forbidden");
    assert_eq!(
        call(&k, "video.delivery.preview", retained_delivery)["error"]["code"],
        "forbidden",
        "多次剪辑后仍需核验所用原素材的当前权利"
    );
    assert_eq!(ok(call(&k, "video.delivery.preview", adjacent_delivery)), untouched);
    let historical = ok(call(&k, "video.media.get", json!({"work_ref":work,"media_ref":saved["media_ref"]})));
    assert_eq!(historical["clip_mappings"], manifest["items"][0]["clip_mappings"]);
}

#[test]
fn video_revision_source_keeps_fixed_feedback_and_finds_result_by_feedback() {
    let (_dir, k, work, episode, asset) = setup();
    let previous = ok(call(&k, "video.media.save", save(&work, &episode, &asset, "前版")));
    let feedback = ok(call(&k, "video.feedback.save", json!({
        "work_ref":work,"media_ref":previous["media_ref"],"comment":"只调整这段反应镜头。",
        "range":{"start_tick":750,"end_tick":1250},"operation_key":"revision-feedback"
    })));
    let feedback_ref = json!({"feedback_id":feedback["feedback"]["feedback_id"],"revision":1,"sha256":feedback["sha256"]});
    let mut revised = save(&work, &episode, &asset, "返工版");
    revised["previous_media_ref"] = previous["media_ref"].clone();
    revised["revision_source"] = json!({"feedback_ref":feedback_ref,"output_range":{"start_tick":100,"end_tick":900}});
    let saved = ok(call(&k, "video.media.save", revised.clone()));
    assert_eq!(saved, ok(call(&k, "video.media.save", revised.clone())));

    let view = ok(call(&k, "video.media.get", json!({"work_ref":work,"media_ref":saved["media_ref"]})));
    assert_eq!(view["revision_source"]["feedback_ref"], feedback_ref);
    assert_eq!(view["revision_source"]["source_media_ref"], previous["media_ref"]);
    assert_eq!(view["revision_source"]["source_range"], feedback["feedback"]["range"]);
    assert_eq!(view["revision_source"]["output_range"], json!({"start_tick":100,"end_tick":900}));

    let linked = ok(call(&k, "video.media.list", json!({
        "work_ref":work,"video_episode_id":episode,"feedback_ref":feedback_ref
    })));
    assert_eq!(linked["total"], 1);
    assert_eq!(linked["items"][0]["media_ref"], saved["media_ref"]);

    let mut stale = feedback_ref.clone();
    stale["sha256"] = json!("0".repeat(64));
    assert_eq!(
        call(&k, "video.media.list", json!({"work_ref":work,"feedback_ref":stale}))["error"]["code"],
        "hetu.stale_evidence"
    );
    let mut invalid = revised;
    invalid["operation_key"] = json!("missing-revision-feedback");
    invalid["revision_source"]["feedback_ref"]["feedback_id"] =
        json!("vfeedback_00000000-0000-4000-8000-000000000001");
    assert_eq!(call(&k, "video.media.save", invalid)["error"]["code"], "not_found");
}

#[test]
fn timed_replacement_rebinds_feedback_and_restores_previous_coordinates() {
    let (_directory, kernel, work, episode, asset) = setup();
    let original = ok(call(&kernel, "video.media.save", save(&work, &episode, &asset, "原片")));
    let source_ref = &original["media_ref"];
    let feedback = ok(call(&kernel, "video.feedback.save", json!({
        "work_ref":work,"media_ref":source_ref,"comment":"缩短开场。",
        "range":{"start_tick":100,"end_tick":500},"operation_key":"shorten"
    })));
    let feedback_ref = json!({
        "feedback_id":feedback["feedback"]["feedback_id"],"revision":1,"sha256":feedback["sha256"]
    });
    let mut revision = save(&work, &episode, &asset, "初次返工");
    revision["previous_media_ref"] = source_ref.clone();
    revision["revision_source"] = json!({
        "feedback_ref":feedback_ref,"output_range":{"start_tick":100,"end_tick":600}
    });
    let previous = ok(call(&kernel, "video.media.save", revision));
    let previous_ref = &previous["media_ref"];

    let import = |key, refs: Value| {
        let bytes = include_bytes!("../../apps/desktop/tests/fixtures/preview.mp4");
        let sha = format!("{:x}", Sha256::digest(bytes));
        let mut input = json!({
            "work_ref":work,"inline_source":{"filename":"返工.mp4","sha256":sha,"base64":STANDARD.encode(bytes)},
            "expected_file":{"sha256":sha,"size_bytes":bytes.len()},"title":"返工素材",
            "source":{"source_type":"author_supplied","creator_statement":"隔离测试素材"},
            "rights_status":"author_owned","redistribution_allowed":true,
            "rights_statement":"隔离样本允许交付","operation_key":key
        });
        if !refs.is_null() {
            input["derivation"] = json!({"asset_refs":refs,"tool":"合同测试","method_sha256":"a".repeat(64)});
        }
        let imported = ok(call(&kernel, "assets.import", input));
        json!({"asset_id":imported["asset"]["asset_id"],"revision":1,"sha256":imported["sha256"]})
    };
    let replacement = import("new-asset", json!([asset]));
    let unrelated = import("another-asset", Value::Null);
    let wrong_media = ok(call(&kernel, "video.media.save", save(&work, &episode, &unrelated, "无关素材")));
    let baseline = ok(call(&kernel, "work_changes.baseline", json!({
        "work_ref":work,"selection":{"media_ids":[previous_ref["media_id"]],"derived_asset_refs":[replacement]}
    })));
    let range = json!({"start_tick":0,"end_tick":12});
    let mut change = json!({"work_ref":work,"baseline":baseline["baseline"],"documents":[],
        "media_changes":[{"media_ref":previous_ref,"replacement_asset_ref":replacement,"caption_tracks":[],
            "replacement_timing":{"stream_index":1,"time_base":{"numerator":1,"denominator":24},"duration_ticks":12,
                "feedback_output_range":range},
            "clip_mappings":[{"source_media_ref":previous_ref,"source_range":{"start_tick":250,"end_tick":1250},"output_range":range}]
        }]
    });
    let check = |input| call(&kernel, "work_changes.preview", input);
    for field in ["replacement_asset_ref", "clip_mappings", "caption_tracks"] {
        let mut missing = change.clone();
        missing["media_changes"][0].as_object_mut().unwrap().remove(field);
        assert_eq!(check(missing)["error"]["code"], "invalid_input", "{field}");
    }
    let mut invalid = change.clone();
    invalid["media_changes"][0]["clip_mappings"][0]["output_range"]["end_tick"] = json!(13);
    assert_eq!(check(invalid)["error"]["code"], "invalid_range");
    let mut invalid = change.clone();
    invalid["media_changes"][0]["clip_mappings"][0]["source_media_ref"] = wrong_media["media_ref"].clone();
    assert_eq!(check(invalid)["error"]["code"], "hetu.invalid_source_ref");
    let mut invalid = change.clone();
    invalid["media_changes"][0]["replacement_timing"].as_object_mut().unwrap().remove("feedback_output_range");
    assert_eq!(check(invalid)["error"]["code"], "invalid_input");
    let mut invalid = change.clone();
    invalid["media_changes"][0]["replacement_timing"]["feedback_output_range"]["end_tick"] = json!(13);
    assert_eq!(check(invalid)["error"]["code"], "invalid_range");
    let mut unlocated = change.clone();
    unlocated["media_changes"][0]["replacement_timing"]["feedback_output_range"] = Value::Null;
    assert!(ok(check(unlocated))["preview"]["media_changes"][0]["after"]["timing"]["feedback_output_range"].is_null());
    let preview = ok(check(change.clone()));
    let row = &preview["preview"]["media_changes"][0];
    assert_eq!(row["before"]["timing"]["duration_ticks"], 2000);
    assert_eq!(row["after"]["timing"]["duration_ticks"], 12);
    assert_eq!(row["after"]["timing"]["feedback_output_range"], range);
    change["preview_sha256"] = preview["preview"]["preview_sha256"].clone();
    change["operation_key"] = json!("commit-timed-media");
    let applied = ok(call(&kernel, "work_changes.apply", change.clone()));
    assert_eq!(ok(call(&kernel, "work_changes.apply", change)), applied);
    let applied_ref = &applied["change"]["media_changes"][0]["after"];
    let read = |media_ref| ok(call(&kernel, "video.media.get", json!({"work_ref":work,"media_ref":media_ref})));
    assert_eq!(read(applied_ref)["media"]["stream_index"], 1);
    assert_eq!(read(applied_ref)["revision_source"]["output_range"], range);
    assert_eq!(read(applied_ref)["revision_source"]["feedback_ref"], feedback_ref);
    let restored = ok(call(&kernel, "work_changes.restore", json!({
        "work_ref":work,"change_ref":applied["change_ref"],"operation_key":"undo-timed-media"
    })));
    let undone = read(&restored["change"]["media_changes"][0]["after"]);
    assert_eq!(undone["media"]["asset_ref"], asset);
    assert_eq!(undone["media"]["stream_index"], 0);
    assert_eq!(undone["media"]["time_base"], previous["media"]["time_base"]);
    assert_eq!(undone["revision_source"], read(previous_ref)["revision_source"]);
    assert_eq!(read(applied_ref)["media"]["duration_ticks"], 12);
}

#[test]
fn foreign_work_tampered_references_and_out_of_range_feedback_are_refused() {
    let (_dir, k, work, ep, asset) = setup();
    let first = ok(call(&k, "video.media.save", save(&work, &ep, &asset, "v1")));
    for (start, end) in [(100, 100), (900, 800), (0, 2001)] {
        assert_eq!(
            call(
                &k,
                "video.feedback.save",
                json!({"work_ref":work,"media_ref":first["media_ref"],"comment":"意见","range":{"start_tick":start,"end_tick":end},"operation_key":format!("bad-{start}-{end}")})
            )["error"]["code"],
            "invalid_range"
        );
    }
    let other = ok(call(
        &k,
        "video.projects.create",
        json!({"title":"另一作品","brief":"隔离","language_tag":"zh-CN","operation_key":"other"}),
    ));
    assert_eq!(
        call(
            &k,
            "video.media.get",
            json!({"work_ref":other["work_ref"],"media_ref":first["media_ref"]})
        )["error"]["code"],
        "forbidden"
    );
    let mut bad = first["media_ref"].clone();
    bad["sha256"] = json!("0".repeat(64));
    assert_eq!(
        call(
            &k,
            "video.media.get",
            json!({"work_ref":work,"media_ref":bad})
        )["error"]["code"],
        "hetu.stale_evidence"
    );
    let mut zero = save(&work, &ep, &asset, "zero");
    zero["time_base"]["denominator"] = json!(0);
    assert_eq!(
        call(&k, "video.media.save", zero)["error"]["code"],
        "invalid_input"
    );
    let foreign = save(&other["work_ref"], &ep, &asset, "foreign");
    assert_eq!(
        call(&k, "video.media.save", foreign)["error"]["code"],
        "forbidden"
    );
}

#[test]
fn managed_scope_discovers_reads_and_executes_only_fixed_approved_writes() {
    let (dir, k, work, ep, asset) = setup();
    let location = dir.path().join("接入");
    let grant=ok(call(&k,"collaboration.authorize_workspace",json!({"work_ref":work,"client_adapter":"codex","collaboration_path":location,"operation_key":"grant"})))["management_ref"].clone();
    let hub = CollaborationHub::open(&location, "codex").unwrap();
    let invoke = |action: &str, mut input: Value| {
        input["management_ref"] = grant.clone();
        hub.request(
            json!({"action":format!("hetu.{action}"),"contract_revision":"1","input":input}),
        )
    };
    let proposal = ok(invoke(
        "agent_operations.prepare",
        json!({"action":"hetu.video.media.save","input":save(&work,&ep,&asset,"managed-media"),"summary":"接收本集片段","operation_key":"prepare"}),
    ));
    let execute = json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"],"operation_key":"execute"});
    assert_eq!(
        invoke("agent_operations.execute", execute.clone())["error"]["code"],
        "hetu.author_confirmation_required"
    );
    // 准备不执行；确切作者决定仍由已有固定方案合同负责。
    assert_eq!(
        ok(invoke(
            "video.media.list",
            json!({"work_ref":work,"video_episode_id":ep})
        ))["total"],
        0
    );
    ok(call(
        &k,
        "agent_operations.decide",
        json!({"proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["proposal_sha256"],"expected_state_revision":proposal["state_revision"],"decision":"approve","operation_key":"approve"}),
    ));
    let done = ok(invoke("agent_operations.execute", execute.clone()));
    assert_eq!(done, ok(invoke("agent_operations.execute", execute)));
    let handoff = ok(invoke(
        "handoffs.get",
        json!({"view_kind":"video","object_ref":{"work_ref":work,"video_episode_id":ep,"media_ref":done["result"]["media_ref"]}}),
    ));
    assert_eq!(
        handoff["workflow"]["author_decision"],
        "hetu.agent_operations.record_decision"
    );
    assert!(
        handoff["fixed_refs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| {
                item["kind"] == "video_media"
                    && item["media_ref"] == done["result"]["media_ref"]
                    && item["feedback_action"] == "hetu.video.feedback.list"
            })
    );
    let mut tampered_media = done["result"]["media_ref"].clone();
    tampered_media["sha256"] = json!("0".repeat(64));
    assert_eq!(
        invoke(
            "handoffs.get",
            json!({"view_kind":"video","object_ref":{"work_ref":work,"video_episode_id":ep,"media_ref":tampered_media}}),
        )["error"]["code"],
        "hetu.stale_evidence"
    );
    assert_eq!(
        ok(invoke(
            "video.media.list",
            json!({"work_ref":work,"video_episode_id":ep})
        ))["total"],
        1
    );
    let read = ok(invoke(
        "assets.read_blob",
        json!({"work_ref":work,"asset_ref":asset,"offset":0,"length":16}),
    ));
    assert_eq!(read["size_bytes"], 16);
}

#[test]
fn pagination_does_not_mix_snapshots_and_current_rights_apply_to_old_media() {
    let (_dir, k, work, ep, asset) = setup();
    let first = ok(call(&k, "video.media.save", save(&work, &ep, &asset, "v1")));
    ok(call(&k, "video.media.save", save(&work, &ep, &asset, "v2")));
    let page = ok(call(
        &k,
        "video.media.list",
        json!({"work_ref":work,"video_episode_id":ep,"limit":1}),
    ));
    assert!(page["next_cursor"].is_string());
    ok(call(&k, "video.media.save", save(&work, &ep, &asset, "v3")));
    assert_eq!(
        call(
            &k,
            "video.media.list",
            json!({"work_ref":work,"video_episode_id":ep,"limit":1,"cursor":page["next_cursor"]})
        )["error"]["code"],
        "hetu.stale_evidence"
    );
    let fixed = ok(call(
        &k,
        "assets.get",
        json!({"asset_id":asset["asset_id"],"revision":1}),
    ));
    ok(call(
        &k,
        "assets.update",
        json!({"asset_id":asset["asset_id"],"expected":{"revision":1,"sha256":asset["sha256"]},
        "title":fixed["asset"]["title"],"source":fixed["asset"]["source"],"rights_status":"reference_only",
        "redistribution_allowed":false,"rights_statement":"撤回再分发许可","operation_key":"revoke-rights"}),
    ));
    assert_eq!(
        call(
            &k,
            "video.delivery.preview",
            json!({"work_ref":work,"media_refs":[first["media_ref"]]})
        )["error"]["code"],
        "forbidden"
    );
    // 历史媒体仍可审阅，当前权利限制只阻止交付，不篡改旧依据。
    assert_eq!(
        ok(call(
            &k,
            "video.media.get",
            json!({"work_ref":work,"media_ref":first["media_ref"]})
        ))["media_ref"],
        first["media_ref"]
    );
}
