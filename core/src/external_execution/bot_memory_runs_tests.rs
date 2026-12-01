use super::*;
use std::cell::RefCell;

struct Fixture{_directory:tempfile::TempDir,store:Store,bot:Bot,session:String}
fn fixture()->Fixture{
    let directory=tempfile::tempdir().unwrap();let store=bots::open(directory.path()).unwrap();
    let bot=Bot{bot_id:id("bot"),revision:1,status:"active".into(),work_ref:Value::Null,config:crate::domain::bots::Config::parse(json!({"name":"原角色","purpose":"固定笔记","permission_mode":"full-access","execution":{"provider_id":"codex","surface":"tui","model_id":"gpt-6.1-sol","reasoning_effort":"xhigh"}})).unwrap()};
    store.install(&format!("profiles/{}.json",bot.bot_id),&serde_json::to_vec(&bot).unwrap(),false).unwrap();
    let session=format!("terminal-{}",uuid::Uuid::new_v4());let descriptor=json!({"session_id":session,"client":"generic","bot":bot,"bot_ref":bot.reference().unwrap(),"publication":"published"});
    store.install(&format!("sessions/{session}.json"),&serde_json::to_vec(&descriptor).unwrap(),false).unwrap();
    Fixture{_directory:directory,store,bot,session}
}
fn source(f:&Fixture)->Value{json!({"session_id":f.session,"thread_id":"original-author-thread","generation":3,"work_ref":null,"state":"ready","bot_context":f.bot.context().unwrap(),"conversation":{"complete":true,"messages":[{"id":"user-one","role":"user","text":"记住我的偏好","delivery":"accepted"},{"id":"answer-one","role":"assistant","text":"已核对原话。"}]}})}
fn prepare_input(f:&Fixture,key:&str)->Value{json!({"method":"memory_run_prepare","expected_ref":f.bot.reference().unwrap(),"expected_home_revision":1,"session_ids":[f.session],"operation_key":key})}
fn prepared(f:&Fixture)->Run{let result=prepare(&f.store,"generic",&prepare_input(f,"prepare"),|_|Ok(()),|_|Ok(Some(source(f)))).unwrap();load(&f.store,"generic",&f.bot.bot_id,result["result"]["run_ref"]["run_id"].as_str().unwrap()).unwrap()}
fn next(f:&Fixture,run:&Run,key:&str)->Value{json!({"method":"memory_run_advance","bot_id":f.bot.bot_id,"expected_run_ref":reference(run).unwrap(),"operation_key":key})}
fn receipt(run:&Run)->Value{let mut context=run.bot.context().unwrap();context["background_run"]=json!({"run_id":run.run_id,"kind":"memory-upkeep"});json!({"session_id":run.session_id,"generation":run.generation+1,"thread_id":"fixed-background-thread","bot_context":context})}
fn started(f:&Fixture)->Run{
    let mut run=prepared(f);
    for (index,step) in ["create","start","send"].into_iter().enumerate(){let input=next(f,&run,&format!("advance-{index}"));let result=advance(&f.store,"generic",&input,|_|Ok(()),|request|{assert_eq!(request["method"],step);Ok(receipt(&run))}).unwrap();run=load(&f.store,"generic",&f.bot.bot_id,result["result"]["run_ref"]["run_id"].as_str().unwrap()).unwrap();}
    run
}
fn completed(run:&Run,output:Value)->Value{json!({"session_id":run.session_id,"thread_id":run.thread_id,"execution_restriction":"reply-only","state":"ready","conversation":{"complete":true,"tools":[],"messages":[{"id":format!("{}-send",run.run_id),"role":"user","delivery":"accepted","input_sha256":digest(run.prompt.as_bytes())},{"id":"answer-fixed","role":"assistant","text":serde_json::to_string(&output).unwrap()}]}})}
fn poll(f:&Fixture,run:&Run,value:Value)->Value{read(&f.store,"generic",&json!({"method":"memory_run_read","bot_id":f.bot.bot_id,"run_id":run.run_id}),|_|Ok(()),|request|{assert_eq!(request["method"],"background_result");Ok(Some(value.clone()))}).unwrap()}

#[test]
fn prepare_freezes_sources_without_dispatch_and_preserves_original_chat(){
    let f=fixture();let before=f.store.read(&format!("sessions/{}.json",f.session)).unwrap();let seen=RefCell::new(Vec::new());
    let input=prepare_input(&f,"prepare");let result=prepare(&f.store,"generic",&input,|_|Ok(()),|request|{seen.borrow_mut().push(request["method"].clone());Ok(Some(source(&f)))}).unwrap();assert_eq!(*seen.borrow(),vec![json!("read")]);
    let run=load(&f.store,"generic",&f.bot.bot_id,result["result"]["run_ref"]["run_id"].as_str().unwrap()).unwrap();assert_eq!(run.phase,"prepared");assert!(run.prompt.contains("记住我的偏好"));assert!(run.prompt.contains("MEMORY.md"));assert!(!serde_json::to_string(&view(&run).unwrap()).unwrap().contains("记住我的偏好"));
    assert_ne!(run.session_id,f.session);assert_eq!(f.store.read(&format!("sessions/{}.json",f.session)).unwrap(),before);assert_eq!(f.store.entries("sessions").unwrap().len(),1);
    assert_eq!(prepare(&f.store,"generic",&input,|_|panic!("replay must not verify"),|_|panic!("replay must not read")).unwrap(),result);
    let mut changed=input.clone();changed["expected_home_revision"]=json!(2);assert_eq!(prepare(&f.store,"generic",&changed,|_|Ok(()),|_|Ok(None)).unwrap_err().code,"operation_conflict");
    assert_eq!(prepare(&f.store,"generic",&prepare_input(&f,"second"),|_|Ok(()),|_|Ok(Some(source(&f)))).unwrap_err().code,"hetu.workspace_busy");
}

#[test]
fn incomplete_busy_unknown_cross_bot_and_revoked_sources_do_not_create_runs(){
    for change in ["busy","incomplete","unknown","bot","work","background","goal"]{
        let f=fixture();let mut value=source(&f);
        match change{"busy"=>value["state"]=json!("running"),"incomplete"=>value["conversation"]["complete"]=json!(false),"unknown"=>value["conversation"]["messages"][0]["delivery"]=json!("unknown"),"bot"=>value["bot_context"]["bot_ref"]["sha256"]=json!("a".repeat(64)),"work"=>value["work_ref"]=json!({}),"background"=>value["execution_restriction"]=json!("reply-only"),"goal"=>value["thread_goal"]=json!({"status":"active"}),_=>unreachable!()}
        assert!(prepare(&f.store,"generic",&prepare_input(&f,"rejected"),|_|Ok(()),|_|Ok(Some(value.clone()))).is_err(),"{change}");assert!(!f.store.exists(&bots::operation_path("generic","rejected").unwrap()).unwrap());assert!(!f.store.exists(&format!("memory-runs/{}",f.bot.bot_id)).unwrap());
    }
    let f=fixture();assert_eq!(prepare(&f.store,"generic",&prepare_input(&f,"scope"),|_|Err(Error::new("forbidden","撤权")),|_|panic!()).unwrap_err().code,"forbidden");
}

#[test]
fn each_stage_is_persisted_before_dispatch_and_replay_does_not_send_again(){
    let f=fixture();let mut run=prepared(&f);
    for (index,step) in ["create","start","send"].into_iter().enumerate(){
        let input=next(&f,&run,&format!("step-{index}"));let result=advance(&f.store,"generic",&input,|_|Ok(()),|request|{
            let saved=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();assert_eq!(saved.phase,"dispatching");assert_eq!(saved.pending.as_ref().unwrap().request,request);assert_eq!(saved.pending.as_ref().unwrap().step,step);
            if step=="create"{assert_eq!(request["fixed_session_id"],run.session_id);assert_eq!(request["launch"]["surface"],"gui");assert_eq!(request["launch"]["reasoning_effort"],"xhigh");assert_eq!(request["launch"]["bot_context"]["permission_mode"],"full-access");}
            if step=="send"{assert_eq!(request["data"],run.prompt);assert_eq!(request["operation_key"],format!("{}-send",run.run_id));}
            Ok(receipt(&run))
        }).unwrap();
        assert_eq!(advance(&f.store,"generic",&input,|_|panic!(),|_|panic!("duplicate stage")).unwrap(),result);run=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();
    }
    assert_eq!(run.phase,"running");assert_eq!(run.bot.config.execution.surface,"tui");assert_eq!(f.store.entries("sessions").unwrap().len(),1);
}

#[test]
fn unknown_dispatch_queries_original_host_key_without_resending(){
    let f=fixture();let run=prepared(&f);let input=next(&f,&run,"unknown-create");let result=advance(&f.store,"generic",&input,|_|Ok(()),|_|Err(Error::new("hetu.outcome_unknown","丢回执"))).unwrap();assert_eq!(result["state"],"unknown");
    let pending=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();assert_eq!(pending.phase,"unknown");let blocked=next(&f,&pending,"new-key");assert_eq!(advance(&f.store,"generic",&blocked,|_|Ok(()),|_|panic!()).unwrap_err().code,"hetu.outcome_unknown");
    let result=read(&f.store,"generic",&json!({"method":"memory_run_read","bot_id":f.bot.bot_id,"run_id":run.run_id}),|_|panic!(),|request|{assert_eq!(request["method"],"operation");assert_eq!(request["operation_key"],format!("{}-create",run.run_id));Ok(Some(json!({"state":"succeeded","result":receipt(&run)})))}).unwrap();assert_eq!(result["phase"],"created");
    assert_eq!(load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap().session_id,run.session_id);
}

#[test]
fn retrying_provider_error_keeps_the_original_memory_run_until_its_terminal_result(){
    let f=fixture();let run=started(&f);
    let output=json!({"changes":[{"path":"MEMORY.md","content":"- 保留作者偏好\n"}]});
    let mut retrying=completed(&run,output.clone());
    retrying["state"]=json!("running");
    retrying["turn_error"]=json!({"message":"模型服务暂时不可用（HTTP 502）。","http_status":502,"retrying":true});
    let state=poll(&f,&run,retrying.clone());assert_eq!(state["phase"],"running");
    let waiting=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();
    assert_eq!(reference(&waiting).unwrap(),reference(&run).unwrap());
    assert_eq!(waiting.session_id,run.session_id);assert_eq!(waiting.thread_id,run.thread_id);
    assert!(waiting.failure.is_none());assert!(waiting.apply_input.is_none());
    assert_eq!(poll(&f,&waiting,completed(&run,output))["phase"],"completed");
    for status in ["running","ready","failed"]{
        let f=fixture();let run=started(&f);let mut failed=retrying.clone();
        failed["session_id"]=json!(run.session_id);failed["thread_id"]=json!(run.thread_id);
        failed["state"]=json!(status);failed["turn_error"]["retrying"]=json!(false);
        assert_eq!(poll(&f,&run,failed)["phase"],"failed");
    }
    let f=fixture();let run=started(&f);let mut quota=retrying;
    quota["session_id"]=json!(run.session_id);quota["thread_id"]=json!(run.thread_id);
    quota["turn_error"]["http_status"]=json!(429);
    let stopped=poll(&f,&run,quota);assert_eq!(stopped["phase"],"failed");assert_eq!(stopped["interruption"],"usage");
}

#[test]
fn result_only_prepares_existing_memory_apply_and_core_commit_can_be_read_after_lost_receipt(){
    let f=fixture();let run=started(&f);let value=poll(&f,&run,completed(&run,json!({"changes":[{"path":"MEMORY.md","content":"- 保留作者偏好\n"}]})));assert_eq!(value["phase"],"completed");
    assert_eq!(bot_home::read(&f.store,&f.bot,&json!({"method":"home_get","path":"MEMORY.md"})).unwrap()["content"],"");
    let ready=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();let plan=ready.apply_input.as_ref().unwrap();let applied=bot_home::configure("generic",&f.store,plan,|_|Ok(())).unwrap();
    let result=read(&f.store,"generic",&json!({"method":"memory_run_read","bot_id":f.bot.bot_id,"run_id":run.run_id}),|_|panic!(),|_|panic!("saved application must not dispatch")).unwrap();assert_eq!(result["phase"],"succeeded");assert_eq!(result["result"]["history_id"],applied["history_id"]);
    let history=bot_home::read(&f.store,&f.bot,&json!({"method":"home_history"})).unwrap();assert_eq!(history["total"],1);assert_eq!(history["history"][0]["kind"],"memory_apply");
}

#[test]
fn invalid_result_extra_round_tools_and_old_input_never_apply_memory(){
    for condition in ["json","extra","path","tool","users","input","partial","failure"]{
        let f=fixture();let run=started(&f);let mut value=completed(&run,json!({"changes":[{"path":"MEMORY.md","content":"- 候选\n"}]}));
        match condition{"json"=>value["conversation"]["messages"][1]["text"]=json!("not json"),"extra"=>value["conversation"]["messages"][1]["text"]=json!("{\"changes\":[],\"approved\":true}"),"path"=>value["conversation"]["messages"][1]["text"]=json!("{\"changes\":[{\"path\":\"../private\",\"content\":\"bad\"}]}"),"tool"=>value["conversation"]["tools"]=json!([{"kind":"mcp"}]),"users"=>value["conversation"]["messages"].as_array_mut().unwrap().push(json!({"role":"user"})),"input"=>value["conversation"]["messages"][0]["id"]=json!("another-attempt"),"partial"=>value["conversation"]["complete"]=json!(false),"failure"=>value["background_failure"]=json!("工具"),_=>unreachable!()}
        let state=poll(&f,&run,value);assert_eq!(state["phase"],"failed","{condition}");
        assert_eq!(bot_home::read(&f.store,&f.bot,&json!({"method":"home_get","path":"MEMORY.md"})).unwrap()["content"],"");
    }
}

#[test]
fn source_and_run_schema_cannot_supply_prompt_permissions_or_arbitrary_session(){
    let f=fixture();let schema=jsonschema::validator_for(&definition("bots")).unwrap();let original=prepare_input(&f,"schema");assert!(schema.is_valid(&original));
    for key in ["prompt","background_run","approved","permissions","file_path"]{let mut extra=original.clone();extra[key]=json!("private");assert!(!schema.is_valid(&extra));}
    let run=prepared(&f);let input=next(&f,&run,"advance");assert!(schema.is_valid(&input));let mut extra=input.clone();extra["data"]=json!("changed");assert!(!schema.is_valid(&extra));
    assert_eq!(load(&f.store,"codex",&f.bot.bot_id,&run.run_id).err().unwrap().code,"forbidden");
}

#[test]
fn stale_bot_or_memory_blocks_next_stage_but_original_run_remains_readable(){
    let f=fixture();let run=prepared(&f);let mut changed=f.bot.clone();changed.revision+=1;f.store.install(&format!("profiles/{}.json",f.bot.bot_id),&serde_json::to_vec(&changed).unwrap(),false).unwrap();
    assert_eq!(advance(&f.store,"generic",&next(&f,&run,"stale-bot"),|_|Ok(()),|_|panic!()).unwrap_err().code,"revision_conflict");
    let result=read(&f.store,"generic",&json!({"method":"memory_run_read","bot_id":f.bot.bot_id,"run_id":run.run_id}),|_|panic!(),|_|panic!()).unwrap();assert_eq!(result["phase"],"prepared");
}

#[test]
fn cancel_before_dispatch_and_stop_after_expiry_do_not_need_new_scope_or_input(){
    let f=fixture();let run=prepared(&f);let mut cancel=next(&f,&run,"cancel");cancel["method"]=json!("memory_run_stop");
    let result=advance(&f.store,"generic",&cancel,|_|panic!(),|_|panic!("prepared cancellation must not start a host")).unwrap();assert_eq!(result["result"]["phase"],"stopped");assert_eq!(result["result"]["execution_stopped"],true);
    let mut second=prepare_input(&f,"second");second["operation_key"]=json!("second");prepare(&f.store,"generic",&second,|_|Ok(()),|_|Ok(Some(source(&f)))).unwrap();
    let f=fixture();let mut run=started(&f);run.started_ms=Some(clock()-120001);save(&f.store,&mut run).unwrap();
    assert_eq!(advance(&f.store,"generic",&next(&f,&run,"expired"),|_|Ok(()),|_|panic!()).unwrap_err().code,"hetu.run_expired");
    let mut stop=next(&f,&run,"stop-expired");stop["method"]=json!("memory_run_stop");let result=advance(&f.store,"generic",&stop,|_|panic!("stop after revocation"),|request|{assert_eq!(request["method"],"stop");assert!(request.get("generation").is_none());Ok(receipt(&run))}).unwrap();assert_eq!(result["result"]["execution_stopped"],true);
}

#[test]
fn completed_result_pages_verify_one_hash_and_keep_large_fixed_input_out_of_projection(){
    let f=fixture();let run=started(&f);let text=json!({"changes":[{"path":"MEMORY.md","content":"🌿偏好\n".repeat(5000)}]}).to_string();let hash=digest(text.as_bytes());let midpoint=text.char_indices().nth(12000).unwrap().0;
    let mut first=completed(&run,json!({}));first["result_sha256"]=json!(hash);first["conversation"]["messages"][1]["text"]=json!(&text[..midpoint]);first["conversation"]["complete"]=json!(false);first["next_offset"]=json!(12000);
    let result=read(&f.store,"generic",&json!({"method":"memory_run_read","bot_id":f.bot.bot_id,"run_id":run.run_id}),|_|Ok(()),|request|{
        if request["offset"]==0{return Ok(Some(first.clone()));}assert_eq!(request["expected_result_sha256"],hash);let mut last=first.clone();last["offset"]=json!(12000);last["next_offset"]=Value::Null;last["conversation"]["messages"][1]["text"]=json!(&text[midpoint..]);Ok(Some(last))
    }).unwrap();assert_eq!(result["phase"],"completed");let saved=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();assert_eq!(saved.apply_input.unwrap()["changes"][0]["content"],"🌿偏好\n".repeat(5000));
}

#[test]
fn host_restart_is_observed_without_resuming_and_explicit_restore_never_resends_input(){
    let f=fixture();let run=started(&f);let mut idle=completed(&run,json!({}));idle["state"]=json!("idle");idle["generation"]=json!(21);
    let value=poll(&f,&run,idle);assert_eq!(value["phase"],"disconnected");let disconnected=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();
    let result=advance(&f.store,"generic",&next(&f,&disconnected,"explicit-restore"),|_|Ok(()),|request|{assert_eq!(request["method"],"restore");assert_eq!(request["session_id"],run.session_id);assert_eq!(request["generation"],21);assert!(request.get("data").is_none());Ok(receipt(&disconnected))}).unwrap();assert_eq!(result["result"]["phase"],"running");assert!(result["result"]["failure"].is_null());
    let restored=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();assert_eq!(restored.dispatches.keys().filter(|key|key.as_str()=="send").count(),1);assert_eq!(restored.thread_id,run.thread_id);
}

#[test]
fn applying_stage_recovery_reads_same_atomic_receipt_and_stop_cannot_hide_it(){
    let f=fixture();let run=started(&f);poll(&f,&run,completed(&run,json!({"changes":[{"path":"MEMORY.md","content":"- 保留事实\n"}]})));
    let mut applying=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();let apply=applying.apply_input.clone().unwrap();
    applying.phase="applying".into();applying.pending=Some(Pending{step:"apply".into(),request:apply.clone(),previous_phase:None});applying.dispatches.insert("apply".into(),json!({"request":apply,"state":"dispatching"}));save(&f.store,&mut applying).unwrap();
    let mut stop=next(&f,&applying,"stop-while-applying");stop["method"]=json!("memory_run_stop");assert_eq!(advance(&f.store,"generic",&stop,|_|panic!(),|_|panic!()).unwrap_err().code,"hetu.outcome_unknown");
    let saved=bot_home::configure("generic",&f.store,&apply,|_|Ok(())).unwrap();
    let result=read(&f.store,"generic",&json!({"method":"memory_run_read","bot_id":f.bot.bot_id,"run_id":run.run_id}),|_|panic!(),|_|panic!("application query must not create or resume host")).unwrap();
    assert_eq!(result["phase"],"succeeded");assert_eq!(result["result"]["history_id"],saved["history_id"]);assert_eq!(bot_home::read(&f.store,&f.bot,&json!({"method":"home_history"})).unwrap()["total"],1);
}

#[test]
fn stopping_preserves_original_failure_and_unknown_dispatch_status(){
    let f=fixture();let run=prepared(&f);advance(&f.store,"generic",&next(&f,&run,"unknown"),|_|Ok(()),|_|Err(Error::new("hetu.outcome_unknown","原创建回执丢失"))).unwrap();let unknown=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();
    let mut stop=next(&f,&unknown,"stop-unknown");stop["method"]=json!("memory_run_stop");let result=advance(&f.store,"generic",&stop,|_|panic!(),|_|Ok(receipt(&unknown))).unwrap();assert_eq!(result["state"],"succeeded");assert_eq!(result["result"]["failure"],"原创建回执丢失");assert_eq!(result["result"]["phase"],"stopped");let saved=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();assert_eq!(saved.dispatches["create"]["state"],"unknown");
    let f=fixture();let run=started(&f);let mut failed=completed(&run,json!({}));failed["background_failure"]=json!("出现工具");let result=poll(&f,&run,failed);let failed=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();let mut stop=next(&f,&failed,"stop-failed");stop["method"]=json!("memory_run_stop");let stopped=advance(&f.store,"generic",&stop,|_|panic!(),|_|Ok(receipt(&failed))).unwrap();assert_eq!(stopped["result"]["failure"],result["failure"]);assert_eq!(stopped["result"]["phase"],"failed");
}

fn enable_upkeep(f:&mut Fixture,since:u64){
 f.bot.config.memory_upkeep=Some(crate::domain::bots::MemoryUpkeep{enabled:true,every:"night".into(),since_ms:Some(since)});
 f.store.install(&format!("profiles/{}.json",f.bot.bot_id),&serde_json::to_vec(&f.bot).unwrap(),false).unwrap();
 let file=format!("sessions/{}.json",f.session);let mut descriptor=f.store.json(&file).unwrap();descriptor["bot"]=serde_json::to_value(&f.bot).unwrap();descriptor["bot_ref"]=f.bot.reference().unwrap();f.store.install(&file,&serde_json::to_vec(&descriptor).unwrap(),false).unwrap();
}
fn upkeep_input(f:&Fixture,key:&str)->Value{json!({"method":"memory_upkeep_prepare","expected_ref":f.bot.reference().unwrap(),"slot_ms":clock()-1000,"operation_key":key})}
fn dated_source(f:&Fixture,at:u64)->Value{let mut value=source(f);value["conversation"]["messages"][0]["at"]=json!(time::OffsetDateTime::from_unix_timestamp_nanos(at as i128*1_000_000).unwrap().format(&time::format_description::well_known::Rfc3339).unwrap());value}

#[test]
fn upkeep_first_enable_excludes_old_chats_and_empty_chats_without_creating_execution(){
 for condition in ["before-enable","empty"]{
  let mut f=fixture();let now=clock();enable_upkeep(&mut f,now-100);let mut value=dated_source(&f,now-1000);if condition=="empty"{value["conversation"]["messages"]=json!([]);}
  let input=upkeep_input(&f,"first-night");let result=prepare(&f.store,"generic",&input,|_|Ok(()),|request|{assert_eq!(request["method"],"read");Ok(Some(value.clone()))}).unwrap();
  assert_eq!(result["result"]["status"],"no-new-chat");assert!(!f.store.exists(&format!("memory-runs/{}",f.bot.bot_id)).unwrap());
  let state=bot_upkeep::load(&f.store,"generic",&f.bot).unwrap();assert_eq!(state.checked_slot,Some(input["slot_ms"].as_u64().unwrap()));assert!(state.cursors.is_empty());
  assert_eq!(prepare(&f.store,"generic",&input,|_|panic!(),|_|panic!()).unwrap(),result);
 }
}

#[test]
fn upkeep_reserves_slot_with_run_and_only_advances_cursor_after_apply_and_stop(){
 let mut f=fixture();let now=clock();enable_upkeep(&mut f,now-10000);let value=dated_source(&f,now-100);
 let input=upkeep_input(&f,"night");let result=prepare(&f.store,"generic",&input,|_|Ok(()),|_|Ok(Some(value.clone()))).unwrap();let mut run=load(&f.store,"generic",&f.bot.bot_id,result["result"]["run_ref"]["run_id"].as_str().unwrap()).unwrap();
 let state=bot_upkeep::load(&f.store,"generic",&f.bot).unwrap();assert_eq!(state.active_run_id.as_deref(),Some(run.run_id.as_str()));assert!(state.cursors.is_empty());
 assert_eq!(prepare(&f.store,"generic",&upkeep_input(&f,"concurrent"),|_|Ok(()),|_|panic!()).unwrap_err().code,"hetu.workspace_busy");
 for step in ["create","start","send"]{advance(&f.store,"generic",&next(&f,&run,step),|_|Ok(()),|_|Ok(receipt(&run))).unwrap();run=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();}
 poll(&f,&run,completed(&run,json!({"changes":[{"path":"MEMORY.md","content":"- 作者的偏好\n"}]})));run=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();advance(&f.store,"generic",&next(&f,&run,"apply"),|_|Ok(()),|_|panic!()).unwrap();run=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();assert_eq!(run.phase,"succeeded");assert!(bot_upkeep::load(&f.store,"generic",&f.bot).unwrap().cursors.is_empty());
 let mut stop=next(&f,&run,"stop");stop["method"]=json!("memory_run_stop");advance(&f.store,"generic",&stop,|_|panic!(),|_|Ok(receipt(&run))).unwrap();
 let state=bot_upkeep::load(&f.store,"generic",&f.bot).unwrap();assert!(state.active_run_id.is_none());assert_eq!(state.cursors[&f.session].message_id,"user-one");assert_eq!(state.through_ms,Some(input["slot_ms"].as_u64().unwrap()));
 assert!(bot_upkeep::new_messages(&state,&f.session,&value).unwrap().is_none());let mut next=value.clone();next["conversation"]["messages"].as_array_mut().unwrap().push(json!({"id":"user-two","role":"user","text":"下一次的新偏好","delivery":"accepted"}));let (messages,_)=bot_upkeep::new_messages(&state,&f.session,&next).unwrap().unwrap();assert_eq!(messages.len(),1);assert_eq!(messages[0]["id"],"user-two");
}

#[test]
fn upkeep_failure_does_not_move_watermark_and_ten_failures_disable_automatic_dispatch(){
 let mut f=fixture();enable_upkeep(&mut f,clock()-10000);let original=bot_upkeep::load(&f.store,"generic",&f.bot).unwrap();let mut state=original;
 for index in 0..10{
  let run=format!("botrun-test-{index}");state.active_run_id=Some(run.clone());f.store.install(&bot_upkeep::path("generic",&f.bot.bot_id).unwrap(),&serde_json::to_vec(&state).unwrap(),false).unwrap();
  let claim=bot_upkeep::Claim{slot_ms:clock()-1000,since_ms:state.since_ms,manual:false};let (file,bytes)=bot_upkeep::completed(&f.store,"generic",&f.bot,&claim,&run,"failed",Some("原失败"),&[],None).unwrap().unwrap();f.store.install(&file,&bytes,false).unwrap();state=bot_upkeep::load(&f.store,"generic",&f.bot).unwrap();assert!(state.through_ms.is_none());assert!(state.cursors.is_empty());
 }
 assert_eq!(state.failures,10);assert_eq!(bot_upkeep::view(&f.bot,&state)["effective_enabled"],false);
 let input=upkeep_input(&f,"disabled");assert_eq!(prepare(&f.store,"generic",&input,|_|Ok(()),|_|panic!()).unwrap_err().code,"forbidden");
}

#[test]
fn stopped_unknown_run_blocks_new_preparation_until_original_receipt_is_read(){
 let f=fixture();let run=prepared(&f);advance(&f.store,"generic",&next(&f,&run,"lost-create"),|_|Ok(()),|_|Err(Error::new("hetu.outcome_unknown","原创建未知"))).unwrap();let unknown=load(&f.store,"generic",&f.bot.bot_id,&run.run_id).unwrap();
 let mut stop=next(&f,&unknown,"stop-unknown");stop["method"]=json!("memory_run_stop");advance(&f.store,"generic",&stop,|_|panic!(),|_|Ok(receipt(&unknown))).unwrap();
 assert_eq!(prepare(&f.store,"generic",&prepare_input(&f,"different-key"),|_|Ok(()),|_|Ok(Some(source(&f)))).unwrap_err().code,"hetu.workspace_busy");
 let checked=read(&f.store,"generic",&json!({"method":"memory_run_read","bot_id":f.bot.bot_id,"run_id":run.run_id}),|_|panic!(),|request|{assert_eq!(request["method"],"operation");assert_eq!(request["operation_key"],format!("{}-create",run.run_id));Ok(Some(json!({"state":"succeeded","result":receipt(&run)})))}).unwrap();assert_eq!(checked["phase"],"stopped");assert_eq!(checked["execution_stopped"],true);
 assert!(prepare(&f.store,"generic",&prepare_input(&f,"after-query"),|_|Ok(()),|_|Ok(Some(source(&f)))).is_ok());
}
