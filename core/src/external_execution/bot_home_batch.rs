//! 整理与撤销共用一份资料事务，不把移行拆成多次全文保存。
use super::*;

pub(super) struct Change { pub before:Document, pub content:String, pub archived:bool }

pub(super) fn apply(client:&str,store:&Store,bot:&Bot,mut head:Head,operation:&str,input:&Value)->Result<Value> {
    ensure(input["expected_home_revision"]==head.revision,"revision_conflict","资料目录已变化，请重新核对整组整理。")?;
    let rows=input["changes"].as_array().ok_or_else(||Error::new("invalid_input","记忆整理需要固定文稿。"))?;
    ensure(!rows.is_empty()&&rows.len()<=16,"invalid_input","记忆整理须包含1至16份文稿。")?;
    let mut changes=Vec::new();let mut paths=BTreeSet::new();let mut budget=0;
    for row in rows {
        let reference=&row["expected_file_ref"];let path=reference["path"].as_str().unwrap_or("");
        ensure(reference["bot_id"]==bot.bot_id,"forbidden","整理文稿属于另一位Bot。")?;
        ensure(valid_path(path)&&(path==MEMORY||path.starts_with("memory/"))&&paths.insert(path.to_owned()),"invalid_input","整理只接受不重复的记忆与主题文稿。")?;
        let before=current(store,bot,&head,path)?;ensure(before.reference==*reference&&!before.archived,"revision_conflict","整组整理中的原文已变化或归档。")?;
        let content=row["content"].as_str().ok_or_else(||Error::new("invalid_input","整理结果须为文稿原文。"))?.to_owned();text_valid(&content)?;budget+=content.len();
        ensure(budget<=512*1024,"hetu.budget_exceeded","整组记忆正文超过512KiB。")?;
        ensure(!before.exists||structure(&before.content)==structure(&content),"invalid_input","整理须保留已有非事实结构，不能改写标题、代码或表格。")?;
        changes.push(Change{before,content,archived:false});
    }
    ensure(paths.contains(MEMORY),"invalid_input","整组整理必须包含MEMORY.md。")?;
    let kept:BTreeSet<String>=changes.iter().flat_map(|change|facts(&change.content,&BTreeMap::new())).map(|fact|fact_key(&fact.text)).collect();
    ensure(changes.iter().flat_map(|change|facts(&change.before.content,&BTreeMap::new())).all(|fact|kept.contains(&fact_key(&fact.text))),"invalid_input","整理不能丢弃或改写原事实，请保全于记忆或主题文稿；明确忘记使用原事实操作。")?;
    changes.sort_by_key(|change|change.before.reference["path"]!=MEMORY);
    commit(client,store,bot,&mut head,operation,input,changes,None,true)
}

/// 先准备所有逆向结果；任一文稿冲突时整组不写。
pub(super) fn inverse_group(store:&Store,bot:&Bot,head:&Head,record:&Value)->Result<Vec<Change>> {
    let rows=record["documents"].as_array().ok_or_else(||Error::new("hetu.integrity_failure","原整理历史没有完整文稿引用。"))?;
    ensure(!rows.is_empty()&&rows.len()<=16,"hetu.integrity_failure","原整理历史的文稿数量无效。")?;
    let mut changes=Vec::new();let mut paths=BTreeSet::new();
    for row in rows {
        let path=row["after_ref"]["path"].as_str().unwrap_or("");
        ensure(row["before_ref"]["path"]==path&&(path==MEMORY||path.starts_with("memory/"))&&paths.insert(path.to_owned()),"hetu.integrity_failure","原整理历史的文稿身份无法核对。")?;
        let before=original(store,bot,head,&row["before_ref"])?;let after=original(store,bot,head,&row["after_ref"])?;let latest=current(store,bot,head,path)?;
        ensure(latest.archived==after.archived,"revision_conflict","原主题的归档状态已变化，请先核对整组历史。")?;
        let content=inverse(&before.content,&after.content,&latest.content)?;
        let archived=before.archived||(path.starts_with("memory/")&&before.reference["revision"]==0&&content.is_empty());
        changes.push(Change{before:latest,content,archived});
    }
    if !paths.contains(MEMORY){let before=current(store,bot,head,MEMORY)?;changes.insert(0,Change{content:before.content.clone(),archived:false,before});}
    changes.sort_by_key(|change|change.before.reference["path"]!=MEMORY);
    Ok(changes)
}

pub(super) fn undo(client:&str,store:&Store,bot:&Bot,mut head:Head,operation:&str,input:&Value,record:&Value)->Result<Value> {
    let changes=inverse_group(store,bot,&head,record)?;
    commit(client,store,bot,&mut head,operation,input,changes,Some(input["history_id"].as_str().unwrap().to_owned()),true)
}

/// 单文稿与整组整理共享版本、来源、目录、历史和原回执的提交规则。
pub(super) fn commit(client:&str,store:&Store,bot:&Bot,head:&mut Head,operation:&str,input:&Value,mut changes:Vec<Change>,undo_of:Option<String>,grouped:bool)->Result<Value> {
    let primary=changes.first().ok_or_else(||Error::new("invalid_input","没有固定资料。"))?.before.clone();
    let mut references:BTreeMap<String,Value>=changes.iter().map(|change|(change.before.reference["path"].as_str().unwrap().to_owned(),change.before.reference.clone())).collect();
    for change in &changes{text_valid(&change.content)?;}
    changes.retain(|change|change.content!=change.before.content||change.archived!=change.before.archived);
    let mut result=json!({"state":"succeeded","operation_key":input["operation_key"],"request_sha256":record_digest(input)?,"bot_ref":bot.reference()?,"file_ref":primary.reference,"home_revision":head.revision,"work_completion_authority":false});
    if changes.is_empty(){if grouped{result["file_refs"]=json!(references.values().collect::<Vec<_>>());}store.install(operation,&serde_json::to_vec(&result)?,false)?;return Ok(result);}
    ensure(head.history.len()<1024,"hetu.budget_exceeded","Bot资料历史达到预算。")?;
    let new_topics=changes.iter().filter(|change|change.before.reference["path"].as_str().unwrap().starts_with("memory/")&&!head.files.contains_key(change.before.reference["path"].as_str().unwrap())).count();
    ensure(head.files.keys().filter(|path|path.starts_with("memory/")).count()+new_topics<=32,"hetu.budget_exceeded","Bot主题数量达到预算。")?;
    head.revision=head.revision.checked_add(1).filter(|n|*n<=9007199254740991).ok_or_else(||Error::new("hetu.budget_exceeded","资料目录修订达到上限。"))?;
    let history_id=id("bothome");let mut writes=BTreeMap::new();let mut documents=Vec::new();let mut added=Vec::new();let mut removed=Vec::new();
    for change in changes {
        let previous=change.before;let path=previous.reference["path"].as_str().unwrap();let revision=previous.reference["revision"].as_u64().unwrap().checked_add(1).filter(|n|*n<=9007199254740991).ok_or_else(||Error::new("hetu.budget_exceeded","资料修订达到上限。"))?;
        let mut next=Document{reference:json!({"bot_id":bot.bot_id,"path":path,"revision":revision,"sha256":digest(change.content.as_bytes())}),content:change.content,archived:change.archived,exists:true,sources:BTreeMap::new()};
        if path==MEMORY{let old=std::mem::take(&mut head.sources);for fact in facts(&next.content,&old){let key=fact_key(&fact.text);head.sources.insert(key.clone(),old.get(&key).cloned().unwrap_or_else(||client.into()));}next.sources=head.sources.clone();}
        head.files.insert(path.into(),Meta{revision,sha256:next.reference["sha256"].as_str().unwrap().into(),archived:next.archived});references.insert(path.into(),next.reference.clone());
        let (more,less)=difference(&previous.content,&next.content);
        documents.push(json!({"before_ref":previous.reference,"after_ref":next.reference,"archived_before":previous.archived,"archived_after":next.archived,"added":more.iter().take(1).map(|f|f.text.chars().take(160).collect::<String>()).collect::<Vec<_>>(),"removed":less.iter().take(1).map(|f|f.text.chars().take(160).collect::<String>()).collect::<Vec<_>>(),"added_count":more.len(),"removed_count":less.len()}));
        added.extend(more);removed.extend(less);
        writes.insert(format!("{}/files/{}.md",root(bot),file_key(path)),next.content.as_bytes().to_vec());
        writes.insert(version_path(bot,path,revision),serde_json::to_vec(&document_json(&next))?);
        let before_path=version_path(bot,path,previous.reference["revision"].as_u64().unwrap());if !store.exists(&before_path)?{writes.insert(before_path,serde_json::to_vec(&document_json(&previous))?);}
    }
    head.history.push(history_id.clone());result["file_ref"]=references[primary.reference["path"].as_str().unwrap()].clone();result["home_revision"]=json!(head.revision);result["history_id"]=json!(history_id);
    let excerpt=if grouped{256}else{1000};
    let mut record=json!({"history_id":history_id,"kind":if undo_of.is_some(){"undo"}else{input["method"].as_str().unwrap_or("")},"actor":client,"at":now(),"before_ref":primary.reference,"after_ref":result["file_ref"],"added":added.iter().take(4).map(|f|f.text.chars().take(excerpt).collect::<String>()).collect::<Vec<_>>(),"removed":removed.iter().take(4).map(|f|f.text.chars().take(excerpt).collect::<String>()).collect::<Vec<_>>(),"added_count":added.len(),"removed_count":removed.len(),"undo_of":undo_of});
    if grouped{record["documents"]=json!(documents);result["file_refs"]=json!(references.values().collect::<Vec<_>>());}
    ensure(serde_json::to_vec(&record)?.len()<=48000,"hetu.budget_exceeded","本组历史摘要超过传输预算，原文保持。")?;
    writes.insert(head_path(bot),serde_json::to_vec(head)?);writes.insert(format!("{}/history/{history_id}.json",root(bot)),serde_json::to_vec(&record)?);writes.insert(operation.to_owned(),serde_json::to_vec(&result)?);
    store.transaction(&writes)?;Ok(result)
}
