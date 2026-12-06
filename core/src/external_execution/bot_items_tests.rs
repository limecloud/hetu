use super::*;

struct Fixture{directory:tempfile::TempDir,store:Store,bot:Bot,source:Source}
fn fixture()->Fixture{
    let directory=tempfile::tempdir().unwrap();let store=bots::open(directory.path()).unwrap();
    let bot=Bot{bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:crate::domain::bots::Config::parse(json!({"name":"原助手","purpose":"核对原资料","execution":{"provider_id":"codex","surface":"gui","model_id":"fixed"}})).unwrap()};
    store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();
    let source=Source{client:"generic".into(),session_id:format!("terminal-{}",uuid::Uuid::new_v4()),thread_id:Some("original-thread".into()),bot_ref:bot.reference().unwrap()};
    let descriptor=json!({"session_id":source.session_id,"client":"generic","bot":bot,"bot_ref":bot.reference().unwrap(),"publication":"published"});store.install(&format!("sessions/{}.json",source.session_id),&serde_json::to_vec(&descriptor).unwrap(),false).unwrap();
    Fixture{directory,store,bot,source}
}
fn add(f:&Fixture,key:&str,clock:u64)->Value{
    let input=json!({"method":"items_add","bot_id":f.bot.bot_id,"session_id":f.source.session_id,"generation":3,"title":"核对第一章依据","description":"作者原稿保持🌿","done_means":"列出确切差异","operation_key":key});
    write(&f.store,&f.bot,&input,Some(&f.source),&json!({"kind":"agent","client":"generic","source_session_id":f.source.session_id}),&bots::operation_path("generic",key).unwrap(),clock,None).unwrap()
}
fn read_item(f:&Fixture,reference:&Value)->Value{read(&f.store,&f.bot,&json!({"method":"items_get","item_id":reference["item_id"]}),1000).unwrap()}

#[test]
fn attachment_reference_scan_keeps_unknown_and_completed_replies_and_refuses_partial_evidence() {
    let f = fixture();
    let first = add(&f, "attachment-retention", 1000);
    let item_ref = &first["result"]["item_ref"];
    let owner = json!({"bot_id":f.bot.bot_id,"item_id":item_ref["item_id"]});
    let requested = json!([owner]);
    let scan = || attachment_host(f.directory.path(), "attachments/item-references", &requested);
    let scope = attachment_host(f.directory.path(), "attachments/item-scope", &owner).unwrap();
    assert_eq!(scope["profile"], json!(f.directory.path().join("sessions").join("generic").join("profile")));
    assert_eq!(scan().unwrap()["referenced"], json!([]));
    let publication = f.store.item_attachment_publication_lock().unwrap();
    assert_eq!(scan().unwrap_err().code, "hetu.workspace_busy");
    drop(publication);

    let attachment = format!("attachment_{}", "a".repeat(64));
    let refs = json!([{"attachment_id":attachment,"name":"依据.txt","mime_type":"text/plain","byte_length":1,"sha256":"b".repeat(64)}]);
    let input = json!({"method":"items_reply","bot_id":f.bot.bot_id,"expected_item_ref":item_ref,
        "text":"原回复","attachments":refs,"operation_key":"reply"});
    let operation = bots::operation_path(AUTHOR, "reply").unwrap();
    let intent = json!({"client":"generic","request":{"method":"item_reply","session_id":f.source.session_id,
        "thread_id":"original-thread","operation_key":"item-reply-fixture","attachments":refs}});
    let pending = write(&f.store, &f.bot, &input, None, &json!({"kind":"owner"}), &operation, 2000, Some(intent)).unwrap();
    assert_eq!(scan().unwrap()["referenced"], json!([attachment]));
    let settled = replies::settle(&f.store, pending, Ok(Some(json!({
        "delivery":"accepted","session_id":f.source.session_id,"thread_id":"original-thread","turn_id":"original-turn"
    })))).unwrap();
    assert_eq!(settled["state"], "succeeded");
    assert_eq!(scan().unwrap()["referenced"], json!([attachment]));
    let mut invalid = settled;
    invalid["reply"]["request"]["attachments"] = json!([]);
    f.store.install(&operation, &serde_json::to_vec(&invalid).unwrap(), false).unwrap();
    assert_eq!(scan().unwrap_err().code, "hetu.integrity_failure");
}
fn saved_json(directory:&Path)->BTreeMap<String,Vec<u8>>{
    fn collect(root:&Path,directory:&Path,files:&mut BTreeMap<String,Vec<u8>>){for entry in std::fs::read_dir(directory).unwrap(){let path=entry.unwrap().path();if path.is_dir(){collect(root,&path,files);}else if path.extension().is_some_and(|extension|extension=="json"){files.insert(path.strip_prefix(root).unwrap().to_string_lossy().into_owned(),std::fs::read(path).unwrap());}}}
    let mut files=BTreeMap::new();collect(directory,directory,&mut files);files
}
fn set(f:&Fixture,reference:&Value,patch:Value,key:&str)->Value{request(AUTHOR,f.directory.path(),&json!({"method":"items_set","bot_id":f.bot.bot_id,"expected_item_ref":reference,"patch":patch,"operation_key":key}),true).unwrap()}

fn structured_ask()->Value{json!({"context":"需要两项创作决定。","questions":[{"prompt":"采用哪份依据？","options":[{"label":"原稿"},{"label":"新资料","detail":"保留原稿来源"}],"recommended":0},{"prompt":"保留哪些内容？","options":[{"label":"人物"},{"label":"场景"}],"multi":true}]})}

#[test]
fn answer_attachments_keep_per_question_identity_and_comment_intent_without_paths(){
    let f=fixture();let first=add(&f,"first",1000);let asked=set(&f,&first["result"]["item_ref"],json!({"status":"needs_you","ask":structured_ask()}),"ask");let item=load(&f.store,&f.bot,asked["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap();
    let attachment=json!({"attachment_id":format!("attachment_{}","a".repeat(64)),"name":"原图.png","mime_type":"image/png","byte_length":68,"sha256":"b".repeat(64)});
    let mut input=json!({"method":"items_reply","bot_id":f.bot.bot_id,"expected_item_ref":reference(&item).unwrap(),"text":"采用哪份依据？ → 原图","attachments":[attachment],"reply_to":{"question_event_id":item.ask_event_id,"answers":["原图",null],"skipped":[1],"attachment_ids":[[attachment["attachment_id"]],[]]},"operation_key":"answers-with-file"});
    questions::check_reply(&f.store,&item,&input).unwrap();let before=saved_json(f.directory.path());
    input["reply_to"]["attachment_ids"]=json!([[],[attachment["attachment_id"]]]);assert!(questions::check_reply(&f.store,&item,&input).is_err());assert_eq!(before,saved_json(f.directory.path()));
    input["reply_to"]["attachment_ids"]=json!([[attachment["attachment_id"]],[]]);
    let descriptor=f.store.json(&format!("sessions/{}.json",f.source.session_id)).unwrap();let snapshot=json!({"session_id":f.source.session_id,"generation":3,"thread_id":"original-thread","work_ref":null,"state":"ready","bot_context":f.bot.context().unwrap(),"capabilities":{"item_reply":true}});
    let intent=replies::prepare(&f.bot,&item,&item.source,&descriptor,&input,&snapshot).unwrap();assert_eq!(intent["request"]["attachments"],input["attachments"]);assert_eq!(intent["request"]["attachment_owner"]["item_id"],item.item_id);
    let operation=bots::operation_path(AUTHOR,"answers-with-file").unwrap();let record=write(&f.store,&f.bot,&input,None,&json!({"kind":"owner"}),&operation,2000,Some(intent)).unwrap();
    replies::settle(&f.store,record,Ok(Some(json!({"delivery":"accepted","session_id":f.source.session_id,"thread_id":"original-thread","turn_id":"original-turn"})))).unwrap();
    let current=load(&f.store,&f.bot,&item.item_id).unwrap();let state=questions::state(&f.store,&current).unwrap();assert_eq!(state["answer_attachments"][0],input["attachments"]);assert_eq!(state["answer_attachments"][1],json!([]));assert!(serde_json::to_string(&state).unwrap().contains("原图.png"));
}

#[test]
fn markdown_question_labels_keep_code_words_and_use_the_first_visible_line(){
    let ask=questions::Ask::parse(json!({"questions":[{"prompt":"# **采用 `__原稿__`？**\n后续说明","options":[]},{"prompt":"[另一份依据](https://reference.invalid/path)","options":[]}]})).unwrap();
    assert_eq!(ask.answer_text(&[Some("保留".into()),Some("核对".into())]),"采用 __原稿__？ → 保留\n\n另一份依据 → 核对");
    assert_eq!(ask.preview()["questions"][0]["prompt"],"采用 __原稿__？");
}

#[test]
fn structured_questions_keep_legacy_references_and_validate_explicit_shapes(){
    let f=fixture();let first=add(&f,"legacy",1000);let raw=f.store.json(&path(first["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap()).unwrap();
    assert!(raw.get("ask").is_none()&&raw.get("ask_event_id").is_none());assert_eq!(first["result"]["item_ref"]["sha256"],record_digest(&raw).unwrap());
    let asked=set(&f,&first["result"]["item_ref"],json!({"status":"needs_you","ask":structured_ask()}),"ask");let current=read_item(&f,&asked["result"]["item_ref"]);
    assert_eq!(current["ask"],structured_ask());assert_eq!(current["ask_state"]["question_event_id"],asked["result"]["event_id"]);assert!(current["question"].as_str().unwrap().contains("原稿（推荐）"));
    for (n,ask) in [json!({"questions":[]}),json!({"questions":[{"prompt":"重复","options":[]},{"prompt":"重复","options":[]}]}),json!({"questions":[{"prompt":"选项","options":[{"label":"重复"},{"label":"重复"}]}]}),json!({"questions":[{"prompt":"推荐","options":[],"recommended":0}]})].into_iter().enumerate(){
        let before=saved_json(f.directory.path());let invalid=json!({"method":"items_set","bot_id":f.bot.bot_id,"expected_item_ref":asked["result"]["item_ref"],"patch":{"ask":ask},"operation_key":format!("bad-ask-{n}")});assert!(request(AUTHOR,f.directory.path(),&invalid,true).is_err());assert_eq!(before,saved_json(f.directory.path()));
    }
    let next=set(&f,&asked["result"]["item_ref"],json!({"ask":structured_ask()}),"repeat-question");assert_ne!(read_item(&f,&next["result"]["item_ref"])["ask_state"]["question_event_id"],current["ask_state"]["question_event_id"]);
    let changed=set(&f,&next["result"]["item_ref"],json!({"status":"working"}),"working");assert!(read_item(&f,&changed["result"]["item_ref"]).get("ask").is_none());
}

#[test]
fn structured_answers_have_one_intent_and_unknown_or_delivered_answers_cannot_be_resent(){
    let f=fixture();let first=add(&f,"first",1000);let _asked=set(&f,&first["result"]["item_ref"],json!({"status":"needs_you","ask":structured_ask()}),"ask");let item=load(&f.store,&f.bot,first["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap();
    let text="采用哪份依据？ → 原稿";let input=json!({"method":"items_reply","bot_id":f.bot.bot_id,"expected_item_ref":reference(&item).unwrap(),"text":text,"reply_to":{"question_event_id":item.ask_event_id,"answers":["原稿",null],"skipped":[1]},"operation_key":"answers"});
    let file=bots::operation_path(AUTHOR,"answers").unwrap();let intent=json!({"client":"generic","request":{"session_id":f.source.session_id,"thread_id":"original-thread","operation_key":"reply-original"}});
    let pending=write(&f.store,&f.bot,&input,None,&json!({"kind":"owner"}),&file,2000,Some(intent)).unwrap();let current=load(&f.store,&f.bot,&item.item_id).unwrap();assert_eq!(questions::state(&f.store,&current).unwrap()["pending"],true);
    let mut duplicate=input.clone();duplicate["expected_item_ref"]=reference(&current).unwrap();duplicate["operation_key"]=json!("duplicate");assert_eq!(questions::check_reply(&f.store,&current,&duplicate).unwrap_err().code,"hetu.operation_pending");
    replies::settle(&f.store,pending,Ok(Some(json!({"delivery":"accepted","session_id":f.source.session_id,"thread_id":"original-thread","turn_id":"accepted-answer"})))).unwrap();
    let state=questions::state(&f.store,&current).unwrap();assert_eq!(state["answers"],json!(["原稿",null]));assert_eq!(state["skipped"],json!([1]));assert_eq!(state["pending"],false);
    assert_eq!(questions::check_reply(&f.store,&current,&duplicate).unwrap_err().code,"revision_conflict");
    let fresh=set(&f,&reference(&current).unwrap(),json!({"ask":structured_ask()}),"new-question");let new_item=load(&f.store,&f.bot,&item.item_id).unwrap();let mut stale=input;stale["expected_item_ref"]=fresh["result"]["item_ref"].clone();assert_eq!(questions::check_reply(&f.store,&new_item,&stale).unwrap_err().code,"revision_conflict");
}

#[test]
fn rejected_structured_reply_and_plain_comments_do_not_answer_a_new_question(){
    let f=fixture();let first=add(&f,"first",1000);let asked=set(&f,&first["result"]["item_ref"],json!({"status":"needs_you","ask":structured_ask()}),"ask");let item=load(&f.store,&f.bot,first["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap();
    let mut input=json!({"method":"items_reply","bot_id":f.bot.bot_id,"expected_item_ref":asked["result"]["item_ref"],"text":"采用哪份依据？ → 原稿","reply_to":{"question_event_id":item.ask_event_id,"answers":["原稿",null],"skipped":[1]},"operation_key":"rejected-answer"});
    let pending=write(&f.store,&f.bot,&input,None,&json!({"kind":"owner"}),&bots::operation_path(AUTHOR,"rejected-answer").unwrap(),2000,Some(json!({"request":{"operation_key":"original"}}))).unwrap();
    replies::settle(&f.store,pending,Ok(Some(json!({"state":"rejected","error":{"message":"明确拒绝"}})))).unwrap();let current=load(&f.store,&f.bot,&item.item_id).unwrap();input["expected_item_ref"]=reference(&current).unwrap();assert!(questions::check_reply(&f.store,&current,&input).is_ok());
    let plain=json!({"method":"items_comment","bot_id":f.bot.bot_id,"expected_item_ref":reference(&current).unwrap(),"text":"原稿","operation_key":"plain"});write(&f.store,&f.bot,&plain,None,&json!({"kind":"owner"}),&bots::operation_path(AUTHOR,"plain").unwrap(),3000,None).unwrap();let current=load(&f.store,&f.bot,&item.item_id).unwrap();assert_eq!(questions::state(&f.store,&current).unwrap()["answers"],json!([null,null]));
    input["reply_to"]["skipped"]=json!([]);assert_eq!(questions::check_reply(&f.store,&current,&input).unwrap_err().code,"invalid_input");
}

#[test]
fn item_event_receipt_and_number_commit_together_and_replay_does_not_add_events(){
    let f=fixture();let before=f.store.read(&format!("sessions/{}.json",f.source.session_id)).unwrap();let first=add(&f,"first",1000);let second=add(&f,"second",1001);
    assert_eq!(read_item(&f,&first["result"]["item_ref"])["number"],1);assert_eq!(read_item(&f,&second["result"]["item_ref"])["number"],2);
    let input=json!({"method":"items_add","bot_id":f.bot.bot_id,"session_id":f.source.session_id,"generation":3,"title":"核对第一章依据","description":"作者原稿保持🌿","done_means":"列出确切差异","operation_key":"first"});
    assert_eq!(request("generic",f.directory.path(),&input,false).unwrap(),first);
    let mut changed=input;changed["title"]=json!("换一个请求");assert_eq!(request("generic",f.directory.path(),&changed,false).unwrap_err().code,"operation_conflict");
    assert_eq!(index(&f.store).unwrap().ids.len(),2);assert_eq!(f.store.read(&format!("sessions/{}.json",f.source.session_id)).unwrap(),before);
    let event=f.store.json(&event_path(first["result"]["item_ref"]["item_id"].as_str().unwrap(),1).unwrap()).unwrap();assert_eq!(event["actor"]["kind"],"agent");assert_eq!(event["actor"]["client"],"generic");assert_eq!(first["result"]["sent"],false);assert_eq!(first["result"]["work_completion_authority"],false);
}
#[test]
fn author_status_uses_cas_reopens_explicitly_and_does_not_adopt_work(){
    let f=fixture();let first=add(&f,"first",1000);let reference=&first["result"]["item_ref"];
    let waiting=set(&f,reference,json!({"status":"waiting","wait":"等待来源修订"}),"wait");let current=read_item(&f,&waiting["result"]["item_ref"]);assert_eq!(current["wait"],"等待来源修订");
    let stale=json!({"method":"items_set","bot_id":f.bot.bot_id,"expected_item_ref":reference,"patch":{"title":"旧标题"},"operation_key":"stale"});assert_eq!(request(AUTHOR,f.directory.path(),&stale,true).unwrap_err().code,"revision_conflict");
    let ended=set(&f,&waiting["result"]["item_ref"],json!({"status":"done","close_note":"已完成核对，原文保持"}),"done");assert_eq!(ended["result"]["work_completion_authority"],false);
    let mut closed=stale;closed["expected_item_ref"]=ended["result"]["item_ref"].clone();closed["operation_key"]=json!("closed");assert_eq!(request(AUTHOR,f.directory.path(),&closed,true).unwrap_err().code,"item_closed");
    let reopened=set(&f,&ended["result"]["item_ref"],json!({"status":"planned","title":"继续核对"}),"reopen");let item=load(&f.store,&f.bot,reopened["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap();assert!(item.close_note.is_none());assert!(item.closed_ms.is_none());assert_eq!(item.events.len(),4);
    assert_eq!(request(AUTHOR,f.directory.path(),&json!({"method":"items_set","bot_id":f.bot.bot_id,"expected_item_ref":reference,"patch":{"status":"waiting"},"operation_key":"empty-wait"}),true).unwrap_err().code,"revision_conflict");
}
#[test]
fn snoozed_stale_and_seen_are_derived_without_changing_status_or_swallowing_new_events(){
    let f=fixture();let first=add(&f,"first",1000);let reference=&first["result"]["item_ref"];let clock=now();
    let delayed=request(AUTHOR,f.directory.path(),&json!({"method":"items_snooze","bot_id":f.bot.bot_id,"expected_item_ref":reference,"until_ms":clock+DAY,"operation_key":"snooze"}),true).unwrap();let item=load(&f.store,&f.bot,reference["item_id"].as_str().unwrap()).unwrap();assert_eq!(item.status,"planned");assert_eq!(group(&item,clock),"snoozed");assert_eq!(group(&item,clock+DAY+1),"planned");assert_eq!(group(&item,clock+16*DAY),"stale");
    let list=read(&f.store,&f.bot,&json!({"method":"items_list"}),clock).unwrap();let seen=json!({"method":"items_seen","bot_id":f.bot.bot_id,"expected_catalog_revision":list["catalog_revision"],"through_event_id":list["through_event_id"],"operation_key":"seen"});request(AUTHOR,f.directory.path(),&seen,true).unwrap();
    let changed=set(&f,&delayed["result"]["item_ref"],json!({"status":"needs_you","question":"采用哪份依据？"}),"ask");let after=read_item(&f,&changed["result"]["item_ref"]);assert_eq!(after["snoozed_until"],Value::Null);
    let mut stale=seen;stale["operation_key"]=json!("stale-seen");assert_eq!(request(AUTHOR,f.directory.path(),&stale,true).unwrap_err().code,"revision_conflict");
    let invalid=json!({"method":"items_snooze","bot_id":f.bot.bot_id,"expected_item_ref":changed["result"]["item_ref"],"until_ms":clock-1,"operation_key":"past"});assert_eq!(request(AUTHOR,f.directory.path(),&invalid,true).unwrap_err().code,"invalid_input");
}
#[test]
fn agent_source_checks_original_chat_engine_generation_role_and_never_starts_a_host(){
    let f=fixture();let input=json!({"session_id":f.source.session_id,"generation":3});let value=json!({"session_id":f.source.session_id,"generation":3,"thread_id":"original-thread","work_ref":null,"bot_context":f.bot.context().unwrap()});
    let (source,actor)=check_source(&f.store,"codex",&f.bot,&input,|owner,query|{assert_eq!(owner,"generic");assert_eq!(query["method"],"describe");Ok(Some(value.clone()))}).unwrap();assert_eq!(source.client,"generic");assert_eq!(actor["kind"],"agent");assert_eq!(actor["client"],"codex");
    for field in ["generation","work_ref","bot_context"]{let mut bad=value.clone();bad[field]=json!("changed");assert!(check_source(&f.store,"codex",&f.bot,&input,|_,_|Ok(Some(bad.clone()))).is_err(),"{field}");}
    assert_eq!(check_source(&f.store,"claude",&f.bot,&input,|_,_|panic!("错误客户端不查询宿主")).unwrap_err().code,"forbidden");
    assert_eq!(check_source(&f.store,"codex",&f.bot,&input,|_,_|Ok(None)).unwrap_err().code,"hetu.runtime_unavailable");
    let mut other=f.bot.clone();other.bot_id=id("bot");assert!(check_source(&f.store,"codex",&other,&input,|_,_|panic!()).is_err());
    let mut paused=f.bot.clone();paused.status="paused".into();assert!(check_source(&f.store,"codex",&paused,&input,|_,_|panic!()).is_err());
    assert!(!f.directory.path().join("sessions").exists());
}
#[test]
fn other_bot_chat_or_work_cannot_write_or_read_an_item_and_public_input_cannot_claim_author(){
    let f=fixture();let first=add(&f,"first",1000);let item_id=first["result"]["item_ref"]["item_id"].as_str().unwrap();
    let mut source=f.source.clone();source.session_id=format!("terminal-{}",uuid::Uuid::new_v4());let input=json!({"method":"items_set","bot_id":f.bot.bot_id,"expected_item_ref":first["result"]["item_ref"],"patch":{"title":"越界"},"operation_key":"other"});
    assert_eq!(write(&f.store,&f.bot,&input,Some(&source),&json!({"kind":"agent","client":"generic"}),&bots::operation_path("generic","other").unwrap(),1001,None).unwrap_err().code,"forbidden");
    let mut other=f.bot.clone();other.bot_id=id("bot");assert!(load(&f.store,&other,item_id).is_err());let mut other=f.bot.clone();other.work_ref=json!({"kind":"novel","object_id":"other"});assert!(load(&f.store,&other,item_id).is_err());
    for method in ["items_set","items_snooze","items_seen"]{let mut bad=input.clone();bad["method"]=json!(method);bad["actor"]=json!({"kind":"owner"});assert_eq!(request("generic",f.directory.path(),&bad,false).unwrap_err().code,"invalid_input");}
    let schema=jsonschema::validator_for(&definition("bot_settings")).unwrap();assert!(!schema.is_valid(&input));assert!(load(&f.store,&f.bot,item_id).unwrap().title.contains("第一章"));
}
#[test]
fn long_unicode_text_and_events_page_by_fixed_item_ref_without_truncating_or_exceeding_budget(){
    let f=fixture();let first=add(&f,"first",1000);let body="🌿作者资料".repeat(3000);let saved=set(&f,&first["result"]["item_ref"],json!({"description":body}),"long");let reference=&saved["result"]["item_ref"];let view=read_item(&f,reference);assert!(view["description_read"].is_object());assert!(view["description"].is_null());
    let mut actual=String::new();let mut offset=0;loop{let page=read(&f.store,&f.bot,&json!({"method":"items_text","expected_item_ref":reference,"field":"description","offset":offset,"limit":4000}),1000).unwrap();assert!(serde_json::to_vec(&page).unwrap().len()<62000);actual.push_str(page["text"].as_str().unwrap());if page["next_offset"].is_null(){break;}offset=page["next_offset"].as_u64().unwrap();}assert_eq!(actual,body);
    for n in 0..12{let current=read_item(&f,reference);request(AUTHOR,f.directory.path(),&json!({"method":"items_comment","bot_id":f.bot.bot_id,"expected_item_ref":current["item_ref"],"text":"文".repeat(8000),"operation_key":format!("comment-{n}")}),true).unwrap();}
    assert_eq!(read(&f.store,&f.bot,&json!({"method":"items_events","expected_item_ref":reference}),1000).unwrap_err().code,"revision_conflict");
    let current=read_item(&f,reference);let mut offset=0;let mut ids=BTreeSet::new();loop{let page=read(&f.store,&f.bot,&json!({"method":"items_events","expected_item_ref":current["item_ref"],"offset":offset,"limit":100}),1000).unwrap();assert!(serde_json::to_vec(&page).unwrap().len()<62000);for event in page["events"].as_array().unwrap(){assert!(ids.insert(event["event_id"].as_u64().unwrap()));}if page["next_offset"].is_null(){break;}let next=page["next_offset"].as_u64().unwrap();assert!(next>offset);offset=next;}assert_eq!(ids.len(),14);
}
#[test]
fn status_requirements_credentials_and_revision_overflow_preserve_the_original_record(){
    let f=fixture();let first=add(&f,"first",1000);let original=f.store.read(&path(first["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap()).unwrap();
    for (n,patch) in [json!({"status":"waiting"}),json!({"status":"needs_you"}),json!({"title":"\n"}),json!({"links":[{"kind":"url","ref":"https://github.com/o/r?api_key=placeholder"}]}),json!({"links":[{"kind":"url","ref":"file:///private/source"}]})].into_iter().enumerate(){let input=json!({"method":"items_set","bot_id":f.bot.bot_id,"expected_item_ref":first["result"]["item_ref"],"patch":patch,"operation_key":format!("invalid-{n}")});assert!(request(AUTHOR,f.directory.path(),&input,true).is_err());assert_eq!(f.store.read(&path(first["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap()).unwrap(),original);}
    assert!(increment(MAX).is_err());assert!(!f.store.exists(&bots::operation_path(AUTHOR,"invalid-0").unwrap()).unwrap());
}

#[test]
fn list_prioritizes_asks_and_keeps_unicode_rows_with_stable_time_and_seen_mark_across_budget_pages(){
    let f=fixture();for n in 0..65{let created=add(&f,&format!("row-{n}"),1000+n);if n==0{set(&f,&created["result"]["item_ref"],json!({"status":"needs_you","question":"请核对原依据"}),"first-ask");}else{set(&f,&created["result"]["item_ref"],json!({"title":"长".repeat(200)}),&format!("title-{n}"));}}
    let clock=now();let first=read(&f.store,&f.bot,&json!({"method":"items_list","limit":100}),clock).unwrap();assert_eq!(first["items"][0]["status"],"needs_you");assert_eq!(first["groups"]["needs_you"],1);assert!(first["next_offset"].is_number());assert!(serde_json::to_vec(&first).unwrap().len()<62000);
    let mut ids=BTreeSet::new();let mut page=first.clone();loop{for row in page["items"].as_array().unwrap(){assert!(ids.insert(row["item_ref"]["item_id"].as_str().unwrap().to_owned()));}if page["next_offset"].is_null(){break;}page=read(&f.store,&f.bot,&json!({"method":"items_list","limit":100,"offset":page["next_offset"],"expected_catalog_revision":first["catalog_revision"],"at_ms":first["now_ms"],"seen_event_id":first["seen_event_id"]}),clock+1000).unwrap();}
    assert_eq!(ids.len(),65);assert!(read(&f.store,&f.bot,&json!({"method":"items_list","seen_event_id":MAX}),clock).is_err());
}

#[test]
fn reply_intent_and_comment_commit_together_and_unknown_queries_never_start_or_resend(){
    let f=fixture();let first=add(&f,"first",1000);let reference=&first["result"]["item_ref"];let item=load(&f.store,&f.bot,reference["item_id"].as_str().unwrap()).unwrap();
    let descriptor=f.store.json(&format!("sessions/{}.json",f.source.session_id)).unwrap();
    let input=json!({"method":"items_reply","bot_id":f.bot.bot_id,"expected_item_ref":reference,"text":"请核对原出处🌿","operation_key":"reply-original"});
    let snapshot=json!({"session_id":f.source.session_id,"generation":3,"thread_id":"original-thread","work_ref":null,"state":"ready","bot_context":f.bot.context().unwrap(),"capabilities":{"item_reply":true}});
    let intent=replies::prepare(&f.bot,&item,&item.source,&descriptor,&input,&snapshot).unwrap();let file=bots::operation_path(AUTHOR,"reply-original").unwrap();
    let record=write(&f.store,&f.bot,&input,None,&json!({"kind":"owner"}),&file,1001,Some(intent)).unwrap();assert_eq!(record["state"],"unknown");assert_eq!(record["result"]["sent"],false);
    assert_eq!(load(&f.store,&f.bot,&item.item_id).unwrap().events.len(),2);assert_eq!(bots::replay(&f.store,&file,&input).unwrap(),Some(record.clone()));
    assert_eq!(replies::recover(f.directory.path(),&f.store,record.clone()).unwrap(),record);assert!(!f.directory.path().join("sessions").exists());
    let unresolved=read(&f.store,&f.bot,&json!({"method":"items_events","expected_item_ref":record["result"]["item_ref"]}),1002).unwrap();assert_eq!(unresolved["events"][0]["delivery"]["state"],"unknown");assert!(unresolved["events"][0].get("reply_operation").is_none());
    let accepted=json!({"state":"succeeded","result":{"session_id":f.source.session_id,"thread_id":"original-thread","delivery":"accepted","turn_id":"original-turn"}});
    let completed=replies::settle(&f.store,record.clone(),Ok(Some(accepted.clone()))).unwrap();assert_eq!(completed["result"]["sent"],true);assert_eq!(completed["state"],"succeeded");
    assert_eq!(replies::settle(&f.store,record,Ok(Some(accepted))).unwrap(),completed);assert_eq!(load(&f.store,&f.bot,&item.item_id).unwrap().events.len(),2);
    let projected=read(&f.store,&f.bot,&json!({"method":"items_events","expected_item_ref":completed["result"]["item_ref"]}),1002).unwrap();assert_eq!(projected["events"][0]["delivery"]["state"],"accepted");
}

#[test]
fn reply_refuses_other_threads_busy_chats_roles_or_unimplemented_adapters_before_saving(){
    let f=fixture();let first=add(&f,"first",1000);let item=load(&f.store,&f.bot,first["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap();let descriptor=f.store.json(&format!("sessions/{}.json",f.source.session_id)).unwrap();
    let input=json!({"method":"items_reply","bot_id":f.bot.bot_id,"expected_item_ref":first["result"]["item_ref"],"text":"原评论","operation_key":"reply"});
    let snapshot=json!({"session_id":f.source.session_id,"generation":3,"thread_id":"original-thread","work_ref":null,"state":"ready","bot_context":f.bot.context().unwrap(),"capabilities":{"item_reply":true}});
    for (field,value) in [("thread_id",json!("another-thread")),("session_id",json!("another-session")),("state",json!("running")),("capabilities",json!({"item_reply":false})),("bot_context",json!(null))]{let mut invalid=snapshot.clone();invalid[field]=value;assert!(replies::prepare(&f.bot,&item,&item.source,&descriptor,&input,&invalid).is_err(),"{field}");}
    assert_eq!(load(&f.store,&f.bot,&item.item_id).unwrap().events.len(),1);
    let schema=jsonschema::validator_for(&definition("bots")).unwrap();assert!(!schema.is_valid(&input));assert!(jsonschema::validator_for(&definition("bot_items")).unwrap().is_valid(&input));
}

#[test]
fn closed_items_keep_comments_but_an_agent_cannot_reopen_an_owner_cancellation(){
    let f=fixture();let first=add(&f,"first",1000);let ended=set(&f,&first["result"]["item_ref"],json!({"status":"canceled","close_note":"作者暂不继续"}),"cancel");let before=load(&f.store,&f.bot,ended["result"]["item_ref"]["item_id"].as_str().unwrap()).unwrap();
    let input=json!({"method":"items_comment","bot_id":f.bot.bot_id,"expected_item_ref":ended["result"]["item_ref"],"text":"保留此次核对的来源。","operation_key":"closed-comment"});
    let comment=write(&f.store,&f.bot,&input,Some(&f.source),&json!({"kind":"agent","client":"generic"}),&bots::operation_path("generic","closed-comment").unwrap(),1002,None).unwrap();let after=load(&f.store,&f.bot,&before.item_id).unwrap();assert_eq!(after.status,"canceled");assert_eq!(after.closed_ms,before.closed_ms);assert_eq!(after.events.len(),3);
    let reopen=json!({"method":"items_set","bot_id":f.bot.bot_id,"expected_item_ref":comment["result"]["item_ref"],"patch":{"status":"working"},"operation_key":"agent-reopen"});
    assert_eq!(write(&f.store,&f.bot,&reopen,Some(&f.source),&json!({"kind":"agent","client":"generic"}),&bots::operation_path("generic","agent-reopen").unwrap(),1003,None).unwrap_err().code,"forbidden");
    let restored=set(&f,&comment["result"]["item_ref"],json!({"status":"planned"}),"owner-reopen");assert_eq!(read_item(&f,&restored["result"]["item_ref"])["status"],"planned");
}

fn replacement_home(f:&Fixture)->Value{
    let session=format!("terminal-{}",uuid::Uuid::new_v4());
    let descriptor=json!({"session_id":session,"client":f.source.client,"bot":f.bot,"bot_ref":f.bot.reference().unwrap(),"publication":"published"});
    f.store.install(&format!("sessions/{session}.json"),&serde_json::to_vec(&descriptor).unwrap(),false).unwrap();
    let key=record_digest(&json!([f.source.client,f.bot.bot_id])).unwrap();
    f.store.install("index.json",&serde_json::to_vec(&json!({"revision":1,"ids":[f.bot.bot_id],"chat_heads":{key:{"revision":1,"home_session_id":session,"next_number":3,"pending_operation":null}}})).unwrap(),false).unwrap();descriptor
}

#[test]
fn missing_source_uses_verified_home_without_rewriting_item_or_retargeting_unknown_reply(){
    let f=fixture();let first=add(&f,"first",1000);let reference=&first["result"]["item_ref"];let item=load(&f.store,&f.bot,reference["item_id"].as_str().unwrap()).unwrap();let original=f.store.read(&path(&item.item_id).unwrap()).unwrap();
    let home=replacement_home(&f);
    let alive=read_item(&f,reference);assert_eq!(alive["chat_target"],json!({"session_id":f.source.session_id,"is_home":false,"fallback":false}));
    std::fs::rename(f.directory.path().join(format!("bots/sessions/{}.json",f.source.session_id)),f.directory.path().join("retained-original-chat.json")).unwrap();
    let missing=read_item(&f,reference);assert_eq!(missing["chat_target"],json!({"session_id":home["session_id"],"is_home":true,"fallback":true}));assert_eq!(missing["item_ref"],*reference);assert_eq!(missing["source"]["session_id"],f.source.session_id);
    let target=replies::chat_target(&f.store,&f.bot,&item).unwrap().unwrap();let input=json!({"method":"items_reply","bot_id":f.bot.bot_id,"expected_item_ref":reference,"text":"继续核对原事项","operation_key":"home-reply"});
    let snapshot=json!({"session_id":home["session_id"],"generation":7,"thread_id":"new-home-thread","work_ref":null,"state":"ready","bot_context":bot_chats::fixed_context(&home).unwrap(),"capabilities":{"item_reply":true}});
    let intent=replies::prepare(&f.bot,&item,&target.source,&target.descriptor,&input,&snapshot).unwrap();assert_eq!(intent["request"]["session_id"],home["session_id"]);assert_eq!(intent["request"]["thread_id"],"new-home-thread");
    assert_eq!(f.store.read(&path(&item.item_id).unwrap()).unwrap(),original);
    let record=write(&f.store,&f.bot,&input,None,&json!({"kind":"owner"}),&bots::operation_path(AUTHOR,"home-reply").unwrap(),1002,Some(intent)).unwrap();
    let newer=replacement_home(&f);assert_ne!(newer["session_id"],home["session_id"]);let recovered=replies::recover(f.directory.path(),&f.store,record.clone()).unwrap();assert_eq!(recovered,record);assert_eq!(recovered["reply"]["request"]["session_id"],home["session_id"]);assert_eq!(load(&f.store,&f.bot,&item.item_id).unwrap().source,f.source);assert!(!f.directory.path().join("sessions").exists());
}

#[test]
fn broken_or_wrong_scope_source_is_not_treated_as_deleted_and_missing_home_stays_read_only(){
    let f=fixture();let first=add(&f,"first",1000);let reference=&first["result"]["item_ref"];let original=f.store.read(&format!("sessions/{}.json",f.source.session_id)).unwrap();let home=replacement_home(&f);
    for (field,value) in [("client",json!("another-client")),("publication",json!("rejected")),("bot_ref",json!(null))]{
        let mut bad:Value=serde_json::from_slice(&original).unwrap();bad[field]=value;f.store.install(&format!("sessions/{}.json",f.source.session_id),&serde_json::to_vec(&bad).unwrap(),false).unwrap();assert!(read(&f.store,&f.bot,&json!({"method":"items_get","item_id":reference["item_id"]}),1000).is_err(),"{field}");
    }
    f.store.install(&format!("sessions/{}.json",f.source.session_id),b"not valid json",false).unwrap();assert!(read(&f.store,&f.bot,&json!({"method":"items_get","item_id":reference["item_id"]}),1000).is_err());
    std::fs::rename(f.directory.path().join(format!("bots/sessions/{}.json",f.source.session_id)),f.directory.path().join("retained-invalid-chat.json")).unwrap();
    let key=record_digest(&json!([f.source.client,f.bot.bot_id])).unwrap();f.store.install("index.json",&serde_json::to_vec(&json!({"revision":1,"ids":[f.bot.bot_id],"chat_heads":{key:{"revision":1,"home_session_id":null,"next_number":3,"pending_operation":null}}})).unwrap(),false).unwrap();
    assert!(read_item(&f,reference)["chat_target"].is_null());assert!(!f.directory.path().join("sessions").exists());assert!(f.store.exists(&format!("sessions/{}.json",home["session_id"].as_str().unwrap())).unwrap());
}

#[test]
fn batch_status_commits_all_original_events_and_one_parent_receipt_then_replays_without_writes(){
    let f=fixture();let refs:Vec<Value>=(0..3).map(|n|add(&f,&format!("item-{n}"),1000+n)["result"]["item_ref"].clone()).collect();let before=index(&f.store).unwrap().revision;
    let input=json!({"method":"items_set_many","bot_id":f.bot.bot_id,"expected_item_refs":refs,"patch":{"status":"done"},"operation_key":"batch-done"});
    let result=request(AUTHOR,f.directory.path(),&input,true).unwrap();assert_eq!(result["state"],"succeeded");assert_eq!(result["result"]["catalog_revision"],before+3);assert_eq!(result["result"]["items"].as_array().unwrap().len(),3);assert_eq!(result["result"]["sent"],false);assert_eq!(result["result"]["work_completion_authority"],false);
    for reference in &refs{let item=load(&f.store,&f.bot,reference["item_id"].as_str().unwrap()).unwrap();assert_eq!(item.status,"done");assert_eq!(item.events.len(),2);assert_eq!(item.source,f.source);let event=f.store.json(&event_path(&item.item_id,*item.events.last().unwrap()).unwrap()).unwrap();assert_eq!(event["actor"]["kind"],"owner");}
    let saved=saved_json(f.directory.path());assert_eq!(request(AUTHOR,f.directory.path(),&input,true).unwrap(),result);assert_eq!(saved_json(f.directory.path()),saved);
    let mut changed=input.clone();changed["patch"]["status"]=json!("canceled");assert_eq!(request(AUTHOR,f.directory.path(),&changed,true).unwrap_err().code,"operation_conflict");assert_eq!(saved_json(f.directory.path()),saved);
    let receipt=request(AUTHOR,f.directory.path(),&json!({"method":"operation","bot_id":f.bot.bot_id,"operation_key":"batch-done"}),true).unwrap();assert_eq!(receipt,result);assert!(!f.directory.path().join("sessions").exists());
}

#[test]
fn batch_late_conflict_duplicate_wrong_scope_or_overflow_never_saves_earlier_prepared_items(){
    let f=fixture();let first=add(&f,"first",1000);let second=add(&f,"second",1001);let stale=second["result"]["item_ref"].clone();let fresh=set(&f,&stale,json!({"title":"另处更新的事项"}),"concurrent")["result"]["item_ref"].clone();
    let input=json!({"method":"items_set_many","bot_id":f.bot.bot_id,"expected_item_refs":[first["result"]["item_ref"],stale],"patch":{"status":"waiting","wait":"等待作者的固定资料"},"operation_key":"batch-conflict"});let saved=saved_json(f.directory.path());assert_eq!(request(AUTHOR,f.directory.path(),&input,true).unwrap_err().code,"revision_conflict");assert_eq!(saved_json(f.directory.path()),saved);
    let mut duplicate=input.clone();duplicate["operation_key"]=json!("duplicate");duplicate["expected_item_refs"]=json!([fresh,fresh]);assert_eq!(request(AUTHOR,f.directory.path(),&duplicate,true).unwrap_err().code,"invalid_input");assert_eq!(saved_json(f.directory.path()),saved);
    let mut wrong=input.clone();wrong["operation_key"]=json!("wrong-ref");wrong["expected_item_refs"][1]=fresh.clone();wrong["expected_item_refs"][1]["bot_id"]=json!(id("bot"));assert_eq!(request(AUTHOR,f.directory.path(),&wrong,true).unwrap_err().code,"revision_conflict");assert_eq!(saved_json(f.directory.path()),saved);
    let mut catalog=index(&f.store).unwrap();catalog.revision=MAX-1;f.store.install("items/index.json",&serde_json::to_vec(&catalog).unwrap(),false).unwrap();let before=saved_json(f.directory.path());let mut overflow=input;overflow["expected_item_refs"][1]=fresh;overflow["operation_key"]=json!("overflow");assert_eq!(request(AUTHOR,f.directory.path(),&overflow,true).unwrap_err().code,"hetu.budget_exceeded");assert_eq!(saved_json(f.directory.path()),before);
}

#[test]
fn batch_snooze_preserves_status_and_closed_or_wrong_chat_entries_fail_as_one_operation(){
    let f=fixture();let first=add(&f,"first",1000);let second=add(&f,"second",1001);let closed=set(&f,&second["result"]["item_ref"],json!({"status":"canceled"}),"closed");let until=now()+DAY;
    let input=json!({"method":"items_snooze_many","bot_id":f.bot.bot_id,"expected_item_refs":[first["result"]["item_ref"],closed["result"]["item_ref"]],"until_ms":until,"operation_key":"snooze-closed"});let before=saved_json(f.directory.path());assert_eq!(request(AUTHOR,f.directory.path(),&input,true).unwrap_err().code,"item_closed");assert_eq!(saved_json(f.directory.path()),before);
    let opened=set(&f,&closed["result"]["item_ref"],json!({"status":"planned"}),"reopen");let mut snooze=input.clone();snooze["operation_key"]=json!("snooze-many");snooze["expected_item_refs"][1]=opened["result"]["item_ref"].clone();let receipt=request(AUTHOR,f.directory.path(),&snooze,true).unwrap();
    for row in receipt["result"]["items"].as_array().unwrap(){let item=load(&f.store,&f.bot,row["item_ref"]["item_id"].as_str().unwrap()).unwrap();assert_eq!(item.status,"planned");assert_eq!(group(&item,until-1),"snoozed");}
    let refs:Vec<Value>=receipt["result"]["items"].as_array().unwrap().iter().map(|row|row["item_ref"].clone()).collect();let unsnooze=json!({"method":"items_snooze_many","bot_id":f.bot.bot_id,"expected_item_refs":refs,"until_ms":null,"operation_key":"unsnooze-many"});let restored=request(AUTHOR,f.directory.path(),&unsnooze,true).unwrap();assert_eq!(restored["state"],"succeeded");
    let mut other=load(&f.store,&f.bot,refs[1]["item_id"].as_str().unwrap()).unwrap();other.source.session_id=format!("terminal-{}",uuid::Uuid::new_v4());f.store.install(&path(&other.item_id).unwrap(),&serde_json::to_vec(&other).unwrap(),false).unwrap();let first_ref=restored["result"]["items"][0]["item_ref"].clone();let input=json!({"method":"items_set_many","bot_id":f.bot.bot_id,"expected_item_refs":[first_ref,reference(&other).unwrap()],"patch":{"status":"working"},"operation_key":"other-chat"});let before=saved_json(f.directory.path());assert_eq!(write(&f.store,&f.bot,&input,Some(&f.source),&json!({"kind":"agent","client":"generic"}),&bots::operation_path("generic","other-chat").unwrap(),now(),None).unwrap_err().code,"forbidden");assert_eq!(saved_json(f.directory.path()),before);
    assert_eq!(request("generic",f.directory.path(),&snooze,false).unwrap_err().code,"invalid_input");
}
