use super::*;
#[path="bot_home_batch_tests.rs"]
mod batch_tests;
fn setup()->(tempfile::TempDir,Store,Bot){
    let directory=tempfile::tempdir().unwrap();let store=bots::open(directory.path()).unwrap();
    let bot=Bot{bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:crate::domain::bots::Config::parse(json!({"name":"资料助手","purpose":"保留作者品味。","execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}})).unwrap()};
    store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();(directory,store,bot)
}
fn get(store:&Store,bot:&Bot,path:&str)->Value {read(store,bot,&json!({"method":"home_get","path":path})).unwrap()}
fn write(store:&Store,bot:&Bot,path:&str,text:&str,key:&str)->Value{
    let original=get(store,bot,path);let input=json!({"method":"home_write","expected_ref":bot.reference().unwrap(),"expected_file_ref":original["file_ref"],"content":text,"operation_key":key});
    configure("author-settings",store,&input,|_|Ok(())).unwrap()
}
fn change(store:&Store,bot:&Bot,text:&str,key:&str)->Value{
    configure("generic",store,&json!({"method":"memory_edit","expected_ref":bot.reference().unwrap(),"expected_file_ref":get(store,bot,MEMORY)["file_ref"],"text":text,"operation_key":key}),|_|Ok(())).unwrap()
}
#[test]
fn reading_does_not_seed_files_and_writes_are_atomic_versioned_and_idempotent(){
    let (_dir,store,bot)=setup();let original=get(&store,&bot,SOUL);assert_eq!(original["content"],bot.config.purpose);assert_eq!(original["file_ref"]["revision"],0);assert!(!store.exists(&head_path(&bot)).unwrap());assert!(snapshot(&store,&bot).unwrap().is_none());
    let input=json!({"method":"home_write","expected_ref":bot.reference().unwrap(),"expected_file_ref":original["file_ref"],"content":"# 工作方式\n先核对原稿🌿\n","operation_key":"soul"});
    let result=configure("generic",&store,&input,|_|Ok(())).unwrap();assert_eq!(result["file_ref"]["revision"],1);assert_eq!(configure("generic",&store,&input,|_|Err(Error::new("forbidden","scope"))).unwrap(),result);
    let old=read(&store,&bot,&json!({"method":"home_get","file_ref":original["file_ref"]})).unwrap();assert_eq!(old["content"],bot.config.purpose);assert_eq!(get(&store,&bot,SOUL)["content"],input["content"]);
    let mut stale=input.clone();stale["operation_key"]=json!("stale");assert_eq!(configure("generic",&store,&stale,|_|Ok(())).unwrap_err().code,"revision_conflict");
    let mut conflict=input.clone();conflict["content"]=json!("different");assert_eq!(configure("generic",&store,&conflict,|_|Ok(())).unwrap_err().code,"operation_conflict");
    assert_eq!(head(&store,&bot).unwrap().history.len(),1);assert_eq!(bots::read_bot(&store,&bot.bot_id).unwrap().reference().unwrap(),bot.reference().unwrap());
}
#[test]
fn facts_keep_fences_headings_dates_and_unrelated_bytes(){
    let text="# 笔记\r\n\r\n- 2026-11-30 喜欢保留细节\r\n```txt\r\n- 不应成为事实\r\n```\r\n| 表格 |\r\n普通笔记\r\n---\r\n";
    let parsed=facts(text,&BTreeMap::new());assert_eq!(parsed.len(),2);assert_eq!(parsed[0].text,"喜欢保留细节");assert_eq!(parsed[0].date.as_deref(),Some("2026-11-30"));
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,text,"seed");let base=get(&store,&bot,MEMORY);let original=read(&store,&bot,&json!({"method":"memory_facts"})).unwrap();
    let input=json!({"method":"memory_edit","expected_ref":bot.reference().unwrap(),"expected_file_ref":base["file_ref"],"fact_ref":original["facts"][0]["fact_ref"],"text":"保留 意象 与语气","operation_key":"reword"});
    configure("generic",&store,&input,|_|Ok(())).unwrap();let saved=get(&store,&bot,MEMORY);assert!(saved["content"].as_str().unwrap().contains("- 2026-11-30 保留 意象 与语气\r\n```txt\r\n- 不应成为事实"));
    let old=read(&store,&bot,&json!({"method":"memory_facts","file_ref":base["file_ref"]})).unwrap();assert_eq!(old["facts"][0]["source"],"author-settings");
}
#[test]
fn fact_edit_follows_a_moved_line_and_deleted_fact_is_explicitly_readded(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"- 原事实\n- 其他事实\n","seed");let base=get(&store,&bot,MEMORY);let f=read(&store,&bot,&json!({"method":"memory_facts"})).unwrap()["facts"][0]["fact_ref"].clone();
    change(&store,&bot,"后来增加","later");let input=json!({"method":"memory_edit","expected_ref":bot.reference().unwrap(),"expected_file_ref":base["file_ref"],"fact_ref":f,"text":"修订原事实","operation_key":"moved"});configure("generic",&store,&input,|_|Ok(())).unwrap();
    let text=get(&store,&bot,MEMORY)["content"].as_str().unwrap().to_owned();assert!(text.contains("后来增加"));assert!(text.contains("- 修订原事实\n- 其他事实"));
    let mut again=input.clone();again["operation_key"]=json!("removed-edit");again["text"]=json!("重新记住");configure("generic",&store,&again,|_|Ok(())).unwrap();assert!(get(&store,&bot,MEMORY)["content"].as_str().unwrap().contains("重新记住"));
}
#[test]
fn memory_undo_keeps_later_facts_and_rejects_repeated_or_changed_targets(){
    let (_dir,store,bot)=setup();let first=change(&store,&bot,"第一条","one");change(&store,&bot,"后来无关的记忆","two");
    let input=json!({"method":"memory_undo","expected_ref":bot.reference().unwrap(),"expected_file_ref":get(&store,&bot,MEMORY)["file_ref"],"history_id":first["history_id"],"operation_key":"undo"});
    let result=configure("author-settings",&store,&input,|_|Ok(())).unwrap();let text=get(&store,&bot,MEMORY)["content"].as_str().unwrap().to_owned();assert!(!text.contains("第一条"));assert!(text.contains("后来无关的记忆"));assert_eq!(configure("author-settings",&store,&input,|_|Ok(())).unwrap(),result);
    let mut second=input.clone();second["operation_key"]=json!("undo-again");second["expected_file_ref"]=get(&store,&bot,MEMORY)["file_ref"].clone();assert_eq!(configure("generic",&store,&second,|_|Ok(())).unwrap_err().code,"revision_conflict");
    let history=read(&store,&bot,&json!({"method":"home_history"})).unwrap();assert_eq!(history["total"],3);assert_eq!(history["history"][0]["undo_of"],first["history_id"]);assert_eq!(history["history"][0]["undoable"],false);
}
#[test]
fn memory_undo_waits_for_a_short_bot_transaction_and_commits_the_original_key_once(){
    let (_dir,store,bot)=setup();let first=change(&store,&bot,"原记忆","seed");
    let input=json!({"method":"memory_undo","expected_ref":bot.reference().unwrap(),"expected_file_ref":get(&store,&bot,MEMORY)["file_ref"],"history_id":first["history_id"],"operation_key":"undo-during-poll"});
    let held=store.lock().unwrap();let started=std::sync::Barrier::new(2);
    let result=std::thread::scope(|scope|{
        let attempt=scope.spawn(||{started.wait();configure("author-settings",&store,&input,|_|Ok(()))});
        started.wait();std::thread::sleep(std::time::Duration::from_millis(50));drop(held);attempt.join().unwrap()
    }).unwrap();
    assert_eq!(result["state"],"succeeded");assert_eq!(get(&store,&bot,MEMORY)["content"],"");
    assert_eq!(configure("author-settings",&store,&input,|_|panic!("原键回读不重新写入")).unwrap(),result);
    assert_eq!(head(&store,&bot).unwrap().history.len(),2);
}
#[test]
fn notes_and_old_unicode_pages_are_fixed_and_archive_keeps_versions(){
    let (_dir,store,bot)=setup();let text="🌿作者判断\n".repeat(1000);let result=write(&store,&bot,"memory/preferences.md",&text,"topic");
    let mut output=String::new();let mut offset=0;
    loop{let page=read(&store,&bot,&json!({"method":"home_get","file_ref":result["file_ref"],"offset":offset,"limit":31})).unwrap();output.push_str(page["content"].as_str().unwrap());if page["next_offset"].is_null(){break;}offset=page["next_offset"].as_u64().unwrap();}assert_eq!(output,text);
    let input=json!({"method":"home_archive","expected_ref":bot.reference().unwrap(),"expected_file_ref":result["file_ref"],"operation_key":"archive"});configure("generic",&store,&input,|_|Ok(())).unwrap();
    assert_eq!(read(&store,&bot,&json!({"method":"home_list"})).unwrap()["files"].as_array().unwrap().len(),2);assert_eq!(get(&store,&bot,"memory/preferences.md")["content"],text);
    assert_eq!(read(&store,&bot,&json!({"method":"home_get","file_ref":result["file_ref"]})).unwrap()["archived"],false);
}
#[test]
fn scope_paths_budget_and_tampered_documents_fail_without_mutating_records(){
    let (_dir,store,bot)=setup();let reference=get(&store,&bot,SOUL)["file_ref"].clone();
    for path in ["../SOUL.md","/SOUL.md","memory/a/b.md","memory/.hidden.md","memory/a\\b.md"]{assert!(read(&store,&bot,&json!({"method":"home_get","path":path})).is_err());}
    let mut input=json!({"method":"home_write","expected_ref":bot.reference().unwrap(),"expected_file_ref":reference,"content":"safe","operation_key":"denied"});assert_eq!(configure("generic",&store,&input,|_|Err(Error::new("forbidden","scope"))).unwrap_err().code,"forbidden");assert!(!store.exists(&head_path(&bot)).unwrap());
    input["content"]=json!("x".repeat(FILE_BUDGET+1));assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap_err().code,"invalid_input");
    input["content"]=json!("safe");input["expected_file_ref"]["bot_id"]=json!(id("bot"));assert_eq!(configure("generic",&store,&input,|_|Ok(())).unwrap_err().code,"forbidden");
    write(&store,&bot,SOUL,"fixed","write");store.install(&format!("{}/files/{}.md",root(&bot),file_key(SOUL)),b"tampered",false).unwrap();assert_eq!(get_error(&store,&bot).code,"hetu.integrity_failure");
}
fn get_error(store:&Store,bot:&Bot)->Error{read(store,bot,&json!({"method":"home_get","path":SOUL})).unwrap_err()}
#[test]
fn current_schema_author_and_machine_share_bounded_home_contract(){
    let (_dir,store,bot)=setup();let input=json!({"method":"home_write","expected_ref":bot.reference().unwrap(),"expected_file_ref":get(&store,&bot,SOUL)["file_ref"],"content":"资料","operation_key":"write"});
    for name in ["bots","bot_settings"]{let validator=jsonschema::validator_for(&super::super::definition(name)).unwrap();assert!(validator.is_valid(&input));let mut extra=input.clone();extra["file_path"]=json!("/private");assert!(!validator.is_valid(&extra));}
    configure("author-settings",&store,&input,|_|Ok(())).unwrap();let frozen=snapshot(&store,&bot).unwrap().unwrap();validate_snapshot(&frozen,&bot.bot_id).unwrap();assert_eq!(frozen["soul"]["text"],"资料");
    write(&store,&bot,SOUL,"新资料","later");assert_eq!(frozen["soul"]["text"],"资料");let mut invalid=frozen.clone();invalid["soul"]["text"]=json!("伪造");assert!(validate_snapshot(&invalid,&bot.bot_id).is_err());
}

#[test]
fn large_memory_facts_and_snapshot_stay_bounded_with_honest_omission(){
    let (_dir,store,bot)=setup();write(&store,&bot,SOUL,&"\n".repeat(FILE_BUDGET),"large-soul");write(&store,&bot,MEMORY,&("🌿".repeat(12000)+"\n"),"large-memory");
    let value=read(&store,&bot,&json!({"method":"memory_facts","limit":128})).unwrap();assert!(serde_json::to_vec(&value).unwrap().len()<64000);assert_eq!(value["facts"][0]["text_complete"],false);
    let snapshot=snapshot(&store,&bot).unwrap().unwrap();validate_snapshot(&snapshot,&bot.bot_id).unwrap();assert!(serde_json::to_vec(&snapshot).unwrap().len()<40000);assert_eq!(snapshot["soul"]["complete"],false);assert_eq!(snapshot["memory"]["complete"],false);
}

#[test]
fn new_chat_captures_latest_home_while_old_chat_keeps_its_snapshot(){
    let (_dir,store,bot)=setup();write(&store,&bot,SOUL,"原工作方式","first-soul");change(&store,&bot,"原记忆","first-memory");
    let input=|key:&str|json!({"method":"session_create","expected_ref":bot.reference().unwrap(),"chat_kind":"side","operation_key":key});
    let accept=|request:Value|Ok(json!({"session_id":request["fixed_session_id"],"generation":0,"state":"idle","client":"codex","surface":"gui"}));
    let first=super::super::bot_chats::create(&store,"generic",&input("first-chat"),&bot,|_|Ok(()),accept).unwrap();let file=format!("sessions/{}.json",first["result"]["session_id"].as_str().unwrap());let original=store.json(&file).unwrap();let context=super::super::bot_chats::fixed_context(&original).unwrap();
    write(&store,&bot,SOUL,"新工作方式","next-soul");change(&store,&bot,"新记忆","next-memory");
    assert_eq!(super::super::bot_chats::fixed_context(&store.json(&file).unwrap()).unwrap(),context);assert_eq!(context["home_snapshot"]["soul"]["text"],"原工作方式");
    let second=super::super::bot_chats::create(&store,"generic",&input("second-chat"),&bot,|_|Ok(()),|request|{assert_eq!(request["launch"]["bot_context"]["home_snapshot"]["soul"]["text"],"新工作方式");assert!(request["launch"]["bot_context"]["home_snapshot"]["memory"]["text"].as_str().unwrap().contains("新记忆"));accept(request)}).unwrap();assert_ne!(first["result"]["session_id"],second["result"]["session_id"]);
}
