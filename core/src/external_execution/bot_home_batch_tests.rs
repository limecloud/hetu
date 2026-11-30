use super::*;

fn plan(store:&Store,bot:&Bot,files:&[(&str,&str)],key:&str)->Value {
    json!({"method":"memory_apply","expected_ref":bot.reference().unwrap(),"expected_home_revision":head(store,bot).unwrap().revision,"changes":files.iter().map(|(path,content)|json!({"expected_file_ref":get(store,bot,path)["file_ref"],"content":content})).collect::<Vec<_>>(),"operation_key":key})
}
fn apply(store:&Store,input:&Value)->Result<Value>{configure("generic",store,input,|_|Ok(()))}
fn undo(store:&Store,bot:&Bot,history:&Value,key:&str)->Value {
    json!({"method":"memory_undo","expected_ref":bot.reference().unwrap(),"expected_file_ref":get(store,bot,MEMORY)["file_ref"],"history_id":history["history_id"],"operation_key":key})
}
fn denied_without_partial_changes(store:&Store,bot:&Bot,input:&Value,code:&str){
    let before=store.read(&head_path(bot)).unwrap();let memory=get(store,bot,MEMORY);
    assert_eq!(apply(store,input).unwrap_err().code,code);
    assert_eq!(store.read(&head_path(bot)).unwrap(),before);assert_eq!(get(store,bot,MEMORY),memory);
    assert!(!store.exists(&bots::operation_path("generic",input["operation_key"].as_str().unwrap()).unwrap()).unwrap());
}

#[test]
fn moved_facts_versions_group_history_and_original_key_are_one_transaction(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"# 笔记\n- 保留人物姓名\n- 保留对白语气\n","seed");let before=get(&store,&bot,MEMORY);let revision=head(&store,&bot).unwrap().revision;
    let input=plan(&store,&bot,&[(MEMORY,"# 笔记\n- 保留对白语气\n"),("memory/人物.md","# 人物\n- 保留人物姓名\n")],"file-fact");
    let result=apply(&store,&input).unwrap();assert_eq!(head(&store,&bot).unwrap().revision,revision+1);assert_eq!(result["file_refs"].as_array().unwrap().len(),2);
    assert_eq!(configure("generic",&store,&input,|_|Err(Error::new("forbidden","revoked"))).unwrap(),result);
    assert_eq!(read(&store,&bot,&json!({"method":"home_get","file_ref":before["file_ref"]})).unwrap()["content"],before["content"]);
    let history=read(&store,&bot,&json!({"method":"home_history","path":"memory/人物.md"})).unwrap();assert_eq!(history["total"],1);assert_eq!(history["history"][0]["history_id"],result["history_id"]);assert_eq!(history["history"][0]["documents"].as_array().unwrap().len(),2);assert_eq!(history["history"][0]["undoable"],true);
    assert_eq!(get(&store,&bot,MEMORY)["content"],"# 笔记\n- 保留对白语气\n");assert_eq!(get(&store,&bot,"memory/人物.md")["content"],"# 人物\n- 保留人物姓名\n");
    let mut changed=input.clone();changed["changes"][0]["content"]=json!("changed");assert_eq!(apply(&store,&changed).unwrap_err().code,"operation_conflict");
}

#[test]
fn stale_last_document_preservation_structure_and_bad_paths_write_nothing(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"# 记忆\n- 原事实\n```text\n- 代码中的原文\n```\n","seed");write(&store,&bot,"memory/人物.md","- 原主题\n","topic");
    let valid=plan(&store,&bot,&[(MEMORY,"# 记忆\n```text\n- 代码中的原文\n```\n"),("memory/人物.md","- 原主题\n- 原事实\n")],"valid");
    let mut stale=valid.clone();stale["operation_key"]=json!("stale-last");stale["changes"][1]["expected_file_ref"]["sha256"]=json!("0".repeat(64));denied_without_partial_changes(&store,&bot,&stale,"revision_conflict");
    let mut loss=valid.clone();loss["operation_key"]=json!("loss");loss["changes"][1]["content"]=json!("- 原主题\n");denied_without_partial_changes(&store,&bot,&loss,"invalid_input");
    let mut structure=valid.clone();structure["operation_key"]=json!("structure");structure["changes"][0]["content"]=json!("# 改标题\n```text\n- 代码中的原文\n```\n");denied_without_partial_changes(&store,&bot,&structure,"invalid_input");
    for (name,path,code) in [("soul",SOUL,"invalid_input"),("path","../private.md","invalid_input"),("duplicate",MEMORY,"invalid_input")]{let mut invalid=valid.clone();invalid["operation_key"]=json!(name);invalid["changes"][1]["expected_file_ref"]["path"]=json!(path);denied_without_partial_changes(&store,&bot,&invalid,code);}
    let mut other=valid.clone();other["operation_key"]=json!("other");other["changes"][1]["expected_file_ref"]["bot_id"]=json!(id("bot"));denied_without_partial_changes(&store,&bot,&other,"forbidden");
    let mut directory=valid.clone();directory["operation_key"]=json!("directory");directory["expected_home_revision"]=json!(1);denied_without_partial_changes(&store,&bot,&directory,"revision_conflict");
    apply(&store,&valid).unwrap();
}

#[test]
fn group_undo_preserves_later_facts_in_memory_and_existing_topic(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"# 笔记\n- 原记忆\n- 原语气\n","memory");write(&store,&bot,"memory/人物.md","# 人物\n- 原主题\n","topic");
    let result=apply(&store,&plan(&store,&bot,&[(MEMORY,"# 笔记\n- 原语气\n"),("memory/人物.md","# 人物\n- 原主题\n- 原记忆\n")],"move")).unwrap();
    change(&store,&bot,"后来独立记忆","later-memory");write(&store,&bot,"memory/人物.md","# 人物\n- 原主题\n- 原记忆\n- 后来独立主题\n","later-topic");
    let input=undo(&store,&bot,&result,"undo-group");let reverted=apply(&store,&input).unwrap();assert_eq!(apply(&store,&input).unwrap(),reverted);
    let memory=get(&store,&bot,MEMORY)["content"].as_str().unwrap().to_owned();assert!(memory.contains("原记忆")&&memory.contains("后来独立记忆"));
    let topic=get(&store,&bot,"memory/人物.md")["content"].as_str().unwrap().to_owned();assert!(!topic.contains("原记忆"));assert!(topic.contains("原主题")&&topic.contains("后来独立主题"));
    let again=undo(&store,&bot,&result,"again");assert_eq!(apply(&store,&again).unwrap_err().code,"revision_conflict");
}

#[test]
fn group_undo_conflict_in_one_topic_keeps_all_documents_and_history(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"- 原记忆\n","memory");write(&store,&bot,"memory/人物.md","- 原主题\n","topic");
    let result=apply(&store,&plan(&store,&bot,&[(MEMORY,""),("memory/人物.md","- 原主题\n- 原记忆\n")],"move")).unwrap();
    write(&store,&bot,"memory/人物.md","- 原主题\n- 已改写的原记忆\n","conflict");let input=undo(&store,&bot,&result,"undo-conflict");denied_without_partial_changes(&store,&bot,&input,"revision_conflict");
    let history=read(&store,&bot,&json!({"method":"home_history","path":MEMORY})).unwrap();assert_eq!(history["history"][0]["undoable"],false);assert_eq!(get(&store,&bot,"memory/人物.md")["content"],"- 原主题\n- 已改写的原记忆\n");
}

#[test]
fn new_topic_undo_archives_empty_file_and_topic_only_change_keeps_memory_anchor(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"- 原记忆\n","memory");let memory=get(&store,&bot,MEMORY);
    let result=apply(&store,&plan(&store,&bot,&[(MEMORY,"- 原记忆\n"),("memory/主题.md","# 主题\n- 新记忆\n")],"topic-only")).unwrap();assert_eq!(result["file_ref"],memory["file_ref"]);
    let topic=get(&store,&bot,"memory/主题.md");let history=read(&store,&bot,&json!({"method":"home_history","path":MEMORY})).unwrap();assert_eq!(history["history"][0]["documents"].as_array().unwrap().len(),1);assert_eq!(history["history"][0]["undoable"],true);
    apply(&store,&undo(&store,&bot,&result,"undo-topic-only")).unwrap();let empty=get(&store,&bot,"memory/主题.md");assert_eq!(empty["content"],"");assert_eq!(empty["archived"],true);assert_eq!(get(&store,&bot,MEMORY)["file_ref"],memory["file_ref"]);
    assert_eq!(read(&store,&bot,&json!({"method":"home_get","file_ref":topic["file_ref"]})).unwrap()["content"],topic["content"]);
    assert!(!read(&store,&bot,&json!({"method":"home_list"})).unwrap()["files"].as_array().unwrap().iter().any(|row|row["file_ref"]["path"]=="memory/主题.md"));
}

#[test]
fn batch_noop_and_schema_limits_do_not_create_history_or_accept_extra_authority(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"- 原记忆\n","memory");let before=store.read(&head_path(&bot)).unwrap();let input=plan(&store,&bot,&[(MEMORY,"- 原记忆\n")],"noop");let result=apply(&store,&input).unwrap();assert!(result.get("history_id").is_none());assert_eq!(store.read(&head_path(&bot)).unwrap(),before);
    for name in ["bots","bot_settings"]{let schema=jsonschema::validator_for(&super::super::super::definition(name)).unwrap();assert!(schema.is_valid(&input));let mut extra=input.clone();extra["approved"]=json!(true);assert!(!schema.is_valid(&extra));let mut many=input.clone();many["changes"]=json!(vec![input["changes"][0].clone();17]);assert!(!schema.is_valid(&many));}
    let mut huge=input.clone();huge["operation_key"]=json!("huge");huge["changes"][0]["content"]=json!("🌿".repeat(20000));denied_without_partial_changes(&store,&bot,&huge,"invalid_input");
    let mut missing=input.clone();missing["operation_key"]=json!("missing");missing["changes"][0]["expected_file_ref"]=get(&store,&bot,"memory/主题.md")["file_ref"].clone();missing["changes"][0]["content"]=json!("- 原记忆\n");denied_without_partial_changes(&store,&bot,&missing,"invalid_input");
}

#[test]
fn total_text_budget_and_topic_quota_reject_without_partial_documents(){
    let (_dir,store,bot)=setup();write(&store,&bot,MEMORY,"- 原记忆\n","memory");
    let mut huge=plan(&store,&bot,&[(MEMORY,"- 原记忆\n")],"total-budget");
    for index in 0..9{let path=format!("memory/topic-{index}.md");huge["changes"].as_array_mut().unwrap().push(json!({"expected_file_ref":get(&store,&bot,&path)["file_ref"],"content":"a".repeat(FILE_BUDGET)}));}
    denied_without_partial_changes(&store,&bot,&huge,"hetu.budget_exceeded");
    for index in 0..32{let path=format!("memory/topic-{index}.md");write(&store,&bot,&path,"- 原主题\n",&format!("topic-{index}"));}
    let quota=plan(&store,&bot,&[(MEMORY,""),("memory/new.md","- 原记忆\n")],"topic-quota");denied_without_partial_changes(&store,&bot,&quota,"hetu.budget_exceeded");
    assert_eq!(get(&store,&bot,"memory/new.md")["exists"],false);
}
