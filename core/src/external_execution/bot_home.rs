//! Bot资料由Core保存；事实与历史只是同一Markdown文稿的可核对投影。
use super::{bots, record_digest};
use crate::{Error, Result, domain::{bots::Bot, digest, ensure, id, now}, infrastructure::store::Store};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const FILE_BUDGET: usize = 64 * 1024;
const MEMORY: &str = "MEMORY.md";
const SOUL: &str = "SOUL.md";
#[path="bot_home_batch.rs"]
mod batch;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Meta { revision:u64, sha256:String, archived:bool }
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Head { bot_id:String, revision:u64, files:BTreeMap<String,Meta>, history:Vec<String>, sources:BTreeMap<String,String> }
#[derive(Clone)]
struct Document { reference:Value, content:String, archived:bool, exists:bool, sources:BTreeMap<String,String> }
#[derive(Clone, Serialize)]
struct Fact { line:usize, text:String, date:Option<String>, fact_ref:Value, source:Option<String>, #[serde(skip)] prefix:String, #[serde(skip)] raw:String }
fn failure(message:&str)->Error { Error::new("revision_conflict",message) }
fn root(bot:&Bot)->String {format!("homes/{}",bot.bot_id)}
fn head_path(bot:&Bot)->String {format!("{}/head.json",root(bot))}
fn file_key(path:&str)->String {digest(path.as_bytes())}
fn version_path(bot:&Bot,path:&str,revision:u64)->String {format!("{}/versions/{}/{revision}.json",root(bot),file_key(path))}
fn valid_path(path:&str)->bool {
    matches!(path,SOUL|MEMORY) || path.strip_prefix("memory/").and_then(|s|s.strip_suffix(".md")).is_some_and(|name| {
        !name.is_empty()&&name.chars().count()<=80&&!name.starts_with('.')&&name.chars().all(|c|c.is_alphanumeric()||"_-".contains(c))
    })
}
pub(super) fn memory_path(path:&str)->bool{valid_path(path)&&(path==MEMORY||path.starts_with("memory/"))}
fn text_valid(text:&str)->Result<()> { ensure(text.len()<=FILE_BUDGET&&!text.chars().any(|c|c.is_control()&&!matches!(c,'\r'|'\n'|'\t')), "invalid_input", "Bot资料超过64KiB或包含控制字符。") }
fn head(store:&Store,bot:&Bot)->Result<Head> {
    if !store.exists(&head_path(bot))? { return Ok(Head{bot_id:bot.bot_id.clone(),revision:1,files:BTreeMap::new(),history:Vec::new(),sources:BTreeMap::new()}); }
    let value:Head=serde_json::from_slice(&store.read(&head_path(bot))?)?;
    ensure(value.bot_id==bot.bot_id&&value.revision>0&&value.revision<=9007199254740991&&value.files.len()<=34&&value.history.len()<=1024&&value.files.iter().all(|(path,m)|valid_path(path)&&m.revision>0&&m.revision<=9007199254740991&&m.sha256.len()==64&&m.sha256.bytes().all(|c|c.is_ascii_hexdigit())),"hetu.integrity_failure","Bot资料目录无法核对，原文件保持。")?;
    Ok(value)
}
fn current(store:&Store,bot:&Bot,head:&Head,path:&str)->Result<Document> {
    ensure(valid_path(path),"invalid_input","Bot资料路径无效。")?;
    let metadata=head.files.get(path);
    let content=if let Some(meta)=metadata {
        let raw=store.read(&format!("{}/files/{}.md",root(bot),file_key(path)))?;
        ensure(digest(&raw)==meta.sha256,"hetu.integrity_failure","Bot资料正文与原摘要不同。")?;
        String::from_utf8(raw).map_err(|_|Error::new("hetu.integrity_failure","Bot资料不是UTF-8文本。"))?
    } else if path==SOUL {bot.config.purpose.clone()} else {String::new()};
    text_valid(&content)?;
    Ok(Document{reference:json!({"bot_id":bot.bot_id,"path":path,"revision":metadata.map_or(0,|m|m.revision),"sha256":digest(content.as_bytes())}),content,archived:metadata.is_some_and(|m|m.archived),exists:metadata.is_some(),sources:if path==MEMORY{head.sources.clone()}else{BTreeMap::new()}})
}
fn original(store:&Store,bot:&Bot,head:&Head,reference:&Value)->Result<Document> {
    ensure(reference["bot_id"]==bot.bot_id,"forbidden","资料引用属于另一位Bot。")?;
    let path=reference["path"].as_str().unwrap_or("");ensure(valid_path(path),"invalid_input","Bot资料路径无效。")?;
    let latest=current(store,bot,head,path)?;
    if latest.reference==*reference {return Ok(latest);}
    let revision=reference["revision"].as_u64().ok_or_else(||failure("原资料修订无效。"))?;
    let file=version_path(bot,path,revision);
    ensure(store.exists(&file)?,"revision_conflict","原资料版本已变化，请重新读取；本次输入保持。")?;
    let saved=store.json(&file)?;
    ensure(saved["file_ref"]==*reference&&saved["content"].as_str().is_some_and(|text|digest(text.as_bytes())==reference["sha256"]),"hetu.integrity_failure","原资料快照无法核对。")?;
    let content=saved["content"].as_str().unwrap().to_owned();text_valid(&content)?;
    Ok(Document{reference:reference.clone(),content,archived:saved["archived"].as_bool().unwrap_or(false),exists:true,sources:serde_json::from_value(saved.get("sources").cloned().unwrap_or(json!({})))?})
}
fn lines(text:&str)->(Vec<String>,&'static str) { (text.split('\n').map(|line|line.strip_suffix('\r').unwrap_or(line).to_owned()).collect(),if text.contains("\r\n"){"\r\n"}else{"\n"}) }
fn fact_key(text:&str)->String {text.split_whitespace().collect::<Vec<_>>().join(" ")}
fn facts(text:&str,sources:&BTreeMap<String,String>)->Vec<Fact> {
    let (rows,_)=lines(text);let mut result=Vec::new();let mut fence:Option<(char,usize)>=None;
    for (line,raw) in rows.into_iter().enumerate() {
        let trimmed=raw.trim();let lead=trimmed.chars().next();let count=lead.map_or(0,|c|trimmed.chars().take_while(|ch|*ch==c).count());
        if matches!(lead,Some('`'|'~'))&&count>=3 {
            if fence.is_none(){fence=Some((lead.unwrap(),count));}
            else if fence.is_some_and(|(ch,n)|Some(ch)==lead&&count>=n&&trimmed.chars().all(|c|c==ch)){fence=None;}
            continue;
        }
        if fence.is_some()||trimmed.is_empty()||trimmed.starts_with('|')||trimmed.starts_with("<!--")||trimmed.chars().all(|c|c.is_whitespace()||"*_=:-".contains(c)){continue;}
        let heading=trimmed.chars().take_while(|c|*c=='#').count();if (1..=6).contains(&heading)&&trimmed.chars().nth(heading).is_none_or(char::is_whitespace){continue;}
        let body=if (trimmed.starts_with('-')||trimmed.starts_with('*'))&&trimmed.chars().nth(1).is_some_and(char::is_whitespace){trimmed[1..].trim_start()}else{trimmed};
        if body.is_empty()||body=="One line per fact, newest first. Longer notes go in memory/<topic>.md."{continue;}
        let mut value=body;let mut date=None;
        if body.len()>10&&body.is_char_boundary(10)&&body.as_bytes()[0..10].iter().enumerate().all(|(i,c)|if i==4||i==7{*c==b'-'}else{c.is_ascii_digit()})&&body[10..].starts_with(|c:char|c.is_whitespace()||":-–—".contains(c)){
            date=Some(body[..10].to_owned());value=body[10..].trim_start_matches(|c:char|c.is_whitespace()||":-–—".contains(c));
        }
        if value.is_empty(){continue;}
        let prefix=raw[..raw.find(body).unwrap_or(0)].to_owned();let text=value.to_owned();let source=sources.get(&fact_key(&text)).cloned();
        result.push(Fact{line,text,date,source,fact_ref:json!({"line":line,"sha256":digest(raw.as_bytes())}),prefix,raw});
    }
    result
}
fn document_json(value:&Document)->Value {json!({"file_ref":value.reference,"content":value.content,"archived":value.archived,"sources":value.sources})}
fn difference(before:&str,after:&str)->(Vec<Fact>,Vec<Fact>) {
    let old=facts(before,&BTreeMap::new());let new=facts(after,&BTreeMap::new());
    let mut previous:BTreeMap<String,usize>=BTreeMap::new();let mut next:BTreeMap<String,usize>=BTreeMap::new();
    for fact in &old{*previous.entry(fact.raw.clone()).or_default()+=1;}for fact in &new{*next.entry(fact.raw.clone()).or_default()+=1;}
    let added=new.into_iter().filter(|fact|{let count=previous.entry(fact.raw.clone()).or_default();if *count>0{*count-=1;false}else{true}}).collect();
    let removed=old.into_iter().filter(|fact|{let count=next.entry(fact.raw.clone()).or_default();if *count>0{*count-=1;false}else{true}}).collect();(added,removed)
}
fn inverse(before:&str,after:&str,current:&str)->Result<String> {
    if current==after{return Ok(before.to_owned());}
    ensure(structure(before)==structure(after),"revision_conflict","记忆结构已另有修改，请比较原版本后决定。")?;
    let (added,removed)=difference(before,after);let (mut rows,eol)=lines(current);let (old,_)=lines(before);
    for fact in added {let positions:Vec<_>=rows.iter().enumerate().filter(|(_,row)|**row==fact.raw).map(|(n,_)|n).collect();ensure(positions.len()==1,"revision_conflict","这条记忆已另行修改，未覆盖后来的内容。")?;rows.remove(positions[0]);}
    for fact in removed {
        let text=rows.join(eol);ensure(!facts(&text,&BTreeMap::new()).iter().any(|f|fact_key(&f.text)==fact_key(&fact.text)),"revision_conflict","被移除的记忆已有新内容，请先比较。")?;
        let anchor=old[..fact.line].iter().rev().find(|row|!row.trim().is_empty()&&rows.iter().any(|r|r==*row));
        let at=anchor.and_then(|anchor|rows.iter().position(|row|row==anchor)).map_or(0,|n|n+1);rows.insert(at,fact.raw);
    }
    Ok(rows.join(eol))
}
fn structure(text:&str)->Vec<String> {
    let known:BTreeSet<usize>=facts(text,&BTreeMap::new()).iter().map(|f|f.line).collect();
    lines(text).0.into_iter().enumerate().filter(|(n,line)|!known.contains(n)&&!line.is_empty()).map(|(_,line)|line).collect()
}
fn undo_record(store:&Store,bot:&Bot,head:&Head,history_id:&str)->Result<Value> {
    crate::domain::checked_id(history_id,"bothome")?;ensure(head.history.iter().any(|id|id==history_id),"not_found","原记忆历史不存在。")?;
    let mut record=None;for id in &head.history{let row=store.json(&format!("{}/history/{id}.json",root(bot)))?;ensure(row["undo_of"]!=history_id,"revision_conflict","原记忆变更已经撤销。")?;if id==history_id{record=Some(row);}}
    let record=record.unwrap();ensure(record["kind"]!="undo"&&record["after_ref"]["path"]==MEMORY,"invalid_input","此历史不能作为记忆变更撤销。")?;Ok(record)
}

pub(super) fn read(store:&Store,bot:&Bot,input:&Value)->Result<Value> {
    let _lock=store.read_lock()?;let head=head(store,bot)?;
    if input["method"]=="home_list" {
        let mut paths=vec![SOUL.to_owned(),MEMORY.to_owned()];paths.extend(head.files.iter().filter(|(path,m)|path.starts_with("memory/")&&!m.archived).map(|(path,_)|path.clone()));
        let files=paths.iter().map(|path|current(store,bot,&head,path).map(|doc|json!({"file_ref":doc.reference,"exists":doc.exists,"archived":doc.archived}))).collect::<Result<Vec<_>>>()?;
        return Ok(json!({"bot_ref":bot.reference()?,"home_revision":head.revision,"files":files,"read_only":bot.status=="archived"}));
    }
    if input["method"]=="home_history" {
        if let Some(revision)=input.get("expected_home_revision"){ensure(*revision==head.revision,"revision_conflict","资料历史已变化，请重新读取。")?;}
        let offset=input["offset"].as_u64().unwrap_or(0)as usize;let limit=input["limit"].as_u64().unwrap_or(16).min(32)as usize;
        ensure(offset<=head.history.len(),"invalid_input","历史偏移越界。")?;
        let all=head.history.iter().map(|id|store.json(&format!("{}/history/{id}.json",root(bot)))).collect::<Result<Vec<_>>>()?;
        let undone:BTreeSet<&str>=all.iter().filter_map(|row|row["undo_of"].as_str()).collect();let mut rows=Vec::new();
        let filtered=all.iter().filter(|row|input.get("path").is_none_or(|path|row["after_ref"]["path"]==*path||row["documents"].as_array().is_some_and(|documents|documents.iter().any(|document|document["after_ref"]["path"]==*path)))).collect::<Vec<_>>();ensure(offset<=filtered.len(),"invalid_input","历史偏移越界。")?;
        for record in filtered.iter().rev().skip(offset).take(limit){
            let mut record=(*record).clone();let path=record["after_ref"]["path"].as_str().unwrap_or("");
            let undoable=if path==MEMORY&&record["kind"]!="undo"&&!undone.contains(record["history_id"].as_str().unwrap_or(""))&&bot.status!="archived"{
                if record.get("documents").is_some(){batch::inverse_group(store,bot,&head,&record).is_ok()}else{let before=original(store,bot,&head,&record["before_ref"])?;let after=original(store,bot,&head,&record["after_ref"])?;let latest=current(store,bot,&head,MEMORY)?;inverse(&before.content,&after.content,&latest.content).is_ok()}
            }else{false};record["undoable"]=json!(undoable);
            if !rows.is_empty()&&serde_json::to_vec(&rows)?.len()+serde_json::to_vec(&record)?.len()>56000{break;}
            rows.push(record);
        }
        let next=offset+rows.len();return Ok(json!({"history":rows,"home_revision":head.revision,"total":filtered.len(),"next_offset":if next<filtered.len(){json!(next)}else{Value::Null}}));
    }
    let path=input["path"].as_str().or_else(||input["file_ref"]["path"].as_str()).unwrap_or(MEMORY);
    if let (Some(path),Some(reference))=(input.get("path"),input.get("file_ref")){ensure(*path==reference["path"],"invalid_input","资料路径与固定引用不同。")?;}
    let value=if let Some(reference)=input.get("file_ref"){original(store,bot,&head,reference)?}else{current(store,bot,&head,path)?};
    if input["method"]=="memory_facts" {
        ensure(value.reference["path"]==MEMORY,"invalid_input","事实读取只支持MEMORY.md。")?;
        let entries=facts(&value.content,&value.sources);let offset=input["offset"].as_u64().unwrap_or(0)as usize;let limit=input["limit"].as_u64().unwrap_or(64).min(128)as usize;ensure(offset<=entries.len(),"invalid_input","事实偏移越界。")?;
        let mut rows=Vec::new();let mut size=0;
        for fact in entries.iter().skip(offset).take(limit){let mut row=serde_json::to_value(fact)?;row["text"]=json!(fact.text.chars().take(8000).collect::<String>());row["text_complete"]=json!(fact.text.chars().count()<=8000);let bytes=serde_json::to_vec(&row)?.len();if !rows.is_empty()&&size+bytes>56000{break;}size+=bytes;rows.push(row);}
        let next=offset+rows.len();return Ok(json!({"file_ref":value.reference,"facts":rows,"total":entries.len(),"line_count":if value.content.trim_end().is_empty(){0}else{value.content.trim_end().split('\n').count()},"loaded_line_cap":200,"next_offset":if next<entries.len(){json!(next)}else{Value::Null},"read_only":bot.status=="archived"}));
    }
    let offset=input["offset"].as_u64().unwrap_or(0)as usize;let limit=input["limit"].as_u64().unwrap_or(8000).min(12000)as usize;let total=value.content.chars().count();ensure(offset<=total,"invalid_input","资料读取偏移越界。")?;
    Ok(json!({"bot_ref":bot.reference()?,"file_ref":value.reference,"content":value.content.chars().skip(offset).take(limit).collect::<String>(),"exists":value.exists,"archived":value.archived,"read_only":bot.status=="archived","offset":offset,"total_units":total,"next_offset":if offset+limit<total{json!(offset+limit)}else{Value::Null}}))
}

/// 后台仅回复的输入固定完整记忆；不借普通聊天快照的省略范围整理原文。
pub(super) fn freeze_memory(store:&Store,bot:&Bot,expected_revision:&Value)->Result<Value> {
    let _lock=store.read_lock()?;let head=head(store,bot)?;
    ensure(*expected_revision==head.revision,"revision_conflict","记忆目录已变化，没有准备后台输入。")?;
    let mut paths=vec![MEMORY.to_owned()];paths.extend(head.files.iter().filter(|(path,m)|path.starts_with("memory/")&&!m.archived).map(|(path,_)|path.clone()));
    ensure(paths.len()<=16,"hetu.budget_exceeded","完整记忆超过16份文稿，请先按固定资料分组整理。")?;
    let files=paths.iter().map(|path|current(store,bot,&head,path).map(|doc|json!({"file_ref":doc.reference,"content":doc.content}))).collect::<Result<Vec<_>>>()?;
    ensure(serde_json::to_vec(&files)?.len()<=256*1024,"hetu.budget_exceeded","完整记忆超过后台输入预算，没有截断或发送。")?;
    Ok(json!({"home_revision":head.revision,"files":files}))
}

/// 由分享调用持有同一目录的读锁。来源和历史留在Bot资料中。
pub(super) fn share_documents(store: &Store, bot: &Bot, memory: &[&str]) -> Result<Value> {
    let head = head(store, bot)?;
    let paths: Vec<_> = std::iter::once(MEMORY)
        .chain(head.files.iter().filter(|(path, meta)| memory_path(path) && !meta.archived && path.as_str() != MEMORY).map(|(path, _)| path.as_str()))
        .filter(|path| head.files.get(*path).is_some_and(|meta| !meta.archived))
        .collect();
    ensure(memory.iter().all(|path| paths.contains(path)), "revision_conflict", "选中的记忆已变化，请重新选择。")?;
    let mut documents = Vec::new();
    for path in std::iter::once(SOUL).chain(memory.iter().copied()) {
        let doc = current(store, bot, &head, path)?;
        documents.push(json!({"path":path, "content":doc.content}));
    }
    Ok(json!({"available_memory":paths, "documents":documents}))
}

pub(super) fn stage_shared_home(bot: &Bot, files: BTreeMap<String, String>, writes: &mut BTreeMap<String, Vec<u8>>) -> Result<()> {
    ensure(files.contains_key(SOUL) && files.len() <= 34, "invalid_input", "分享资料缺少灵魂文稿或超出数量。")?;
    let mut head = Head { bot_id: bot.bot_id.clone(), revision: 1, files: BTreeMap::new(), history: Vec::new(), sources: BTreeMap::new() };
    for (path, content) in files {
        ensure(valid_path(&path), "invalid_input", "分享资料路径无效。")?;
        text_valid(&content)?;
        let sha256 = digest(content.as_bytes());
        let sources = if path == MEMORY {
            facts(&content, &BTreeMap::new()).into_iter().map(|fact| (fact_key(&fact.text), "bot-share".into())).collect()
        } else { BTreeMap::new() };
        if path == MEMORY { head.sources = sources.clone(); }
        head.files.insert(path.clone(), Meta { revision: 1, sha256: sha256.clone(), archived: false });
        let document = Document {
            reference: json!({"bot_id":bot.bot_id,"path":path,"revision":1,"sha256":sha256}),
            content, archived: false, exists: true, sources,
        };
        writes.insert(format!("{}/files/{}.md", root(bot), file_key(&path)), document.content.as_bytes().to_vec());
        writes.insert(version_path(bot, &path, 1), serde_json::to_vec(&document_json(&document))?);
    }
    writes.insert(head_path(bot), serde_json::to_vec(&head)?);
    Ok(())
}

pub(super) fn configure(client:&str,store:&Store,input:&Value,verify:impl Fn(&Bot)->Result<()>)->Result<Value> {
    let _lock=bots::dispatch_lock(store)?;store.recover()?;
    let operation=bots::operation_path(client,input["operation_key"].as_str().unwrap_or(""))?;
    if let Some(record)=bots::replay(store,&operation,input)?{return Ok(record);}
    let bot=bots::read_bot(store,input["expected_ref"]["bot_id"].as_str().unwrap_or(""))?;verify(&bot)?;
    ensure(bot.reference()?==input["expected_ref"],"revision_conflict","Bot配置已变化，请重新读取；资料输入保持。")?;
    ensure(bot.status!="archived","revision_conflict","归档Bot的资料保持只读。")?;
    let mut head=head(store,&bot)?;
    if input["method"]=="memory_apply"{return batch::apply(client,store,&bot,head,&operation,input);}
    let path=input["expected_file_ref"]["path"].as_str().unwrap_or("");let previous=current(store,&bot,&head,path)?;
    ensure(input["expected_file_ref"]["bot_id"]==bot.bot_id,"forbidden","资料属于另一位Bot。")?;
    let method=input["method"].as_str().unwrap_or("");let mut archived=false;let mut undo_of=None;
    let content=match method {
        "home_write"=>{ensure(previous.reference==input["expected_file_ref"],"revision_conflict","资料已另处保存，请比较双方版本；本次编辑保持。")?;input["content"].as_str().unwrap_or("").to_owned()},
        "home_archive"=>{ensure(path.starts_with("memory/")&&previous.exists&&!previous.archived&&previous.reference==input["expected_file_ref"],"revision_conflict","原主题笔记已变化或归档。")?;archived=true;previous.content.clone()},
        "memory_edit"|"memory_forget"=>{
            ensure(path==MEMORY,"invalid_input","记忆操作只支持MEMORY.md。")?;
            let base=original(store,&bot,&head,&input["expected_file_ref"])?;let original_facts=facts(&base.content,&head.sources);let (mut rows,eol)=lines(&previous.content);
            let text=input["text"].as_str().unwrap_or("");let text=fact_key(text);ensure(text.len()<=4000&&(method=="memory_forget"||!text.is_empty()),"invalid_input","请填写最多4000字节的记忆。")?;
            let target=if let Some(reference)=input.get("fact_ref"){
                let fixed=original_facts.iter().find(|f|f.fact_ref==*reference).ok_or_else(||failure("原记忆引用无法核对。"))?;
                let candidates:Vec<_>=facts(&previous.content,&head.sources).into_iter().filter(|f|f.fact_ref["sha256"]==reference["sha256"]).collect();
                ensure(candidates.len()<=1||previous.reference==base.reference,"revision_conflict","重复记忆的位置已变化，请重新核对。")?;
                candidates.into_iter().find(|f|previous.reference!=base.reference||f.line==fixed.line)
            }else{ensure(method=="memory_edit","invalid_input","忘记需要原事实引用。")?;None};
            if let Some(target)=target {if method=="memory_forget"{rows.remove(target.line);}else{rows[target.line]=format!("{}{}{}",target.prefix,target.date.as_ref().map_or(String::new(),|d|format!("{d} ")),text);}}
            else if method=="memory_edit"{let at=facts(&previous.content,&head.sources).first().map_or(0,|f|f.line);rows.insert(at,format!("- {} {text}",&now()[..10]));}
            rows.join(eol)
        },
        "memory_undo"=>{
            ensure(path==MEMORY&&previous.reference==input["expected_file_ref"],"revision_conflict","记忆已变化，请重新读取后撤销。")?;
            let history_id=input["history_id"].as_str().unwrap_or("");let record=undo_record(store,&bot,&head,history_id)?;
            if record.get("documents").is_some(){return batch::undo(client,store,&bot,head,&operation,input,&record);}
            let before=original(store,&bot,&head,&record["before_ref"])?;let after=original(store,&bot,&head,&record["after_ref"])?;undo_of=Some(history_id.to_owned());inverse(&before.content,&after.content,&previous.content)?
        },
        _=>return Err(Error::new("invalid_input","未知Bot资料操作。")),
    };
    batch::commit(client,store,&bot,&mut head,&operation,input,vec![batch::Change{before:previous,content,archived}],undo_of,false)
}

/// 新聊天捕获资料；旧聊天恢复不调用此入口，也不刷新已交付的文本。
pub(super) fn snapshot(store:&Store,bot:&Bot)->Result<Option<Value>> {
    let head=head(store,bot)?;if head.files.is_empty(){return Ok(None);}
    let clip=|text:&str,budget:usize|{let mut end=text.len().min(budget);while !text.is_char_boundary(end){end-=1;}text[..end].to_owned()};
    let soul=current(store,bot,&head,SOUL)?;let memory=current(store,bot,&head,MEMORY)?;let (rows,_)=lines(memory.content.trim_end());
    let soul_text=clip(&soul.content,12000);let memory_text=clip(&rows.iter().take(200).cloned().collect::<Vec<_>>().join("\n"),12000);
    let topics=head.files.iter().filter(|(path,m)|path.starts_with("memory/")&&!m.archived).map(|(path,m)|json!({"bot_id":bot.bot_id,"path":path,"revision":m.revision,"sha256":m.sha256})).collect::<Vec<_>>();
    let mut value=json!({"version":1,"soul":{"file_ref":soul.reference,"text":soul_text,"complete":soul.content==soul_text},"memory":{"file_ref":memory.reference,"text":memory_text,"complete":memory.content.trim_end()==memory_text,"omitted_lines":rows.len().saturating_sub(memory_text.split('\n').count())},"topics":topics});
    while serde_json::to_vec(&value)?.len()>38000 {
        let name=if value["soul"]["text"].as_str().unwrap().len()>value["memory"]["text"].as_str().unwrap().len(){"soul"}else{"memory"};let text=value[name]["text"].as_str().unwrap();ensure(!text.is_empty(),"hetu.budget_exceeded","Bot资料快照超过传输预算。")?;let shorter=clip(text,text.len().saturating_sub(1024));value[name]["text"]=json!(shorter);value[name]["complete"]=json!(false);
    }
    value["memory"]["omitted_lines"]=json!(rows.len().saturating_sub(value["memory"]["text"].as_str().unwrap().split('\n').count()));value["sha256"]=json!(record_digest(&value)?);Ok(Some(value))
}

pub(super) fn validate_snapshot(value:&Value,bot_id:&str)->Result<()> {
    let mut content=value.clone();let sha=content.as_object_mut().and_then(|row|row.remove("sha256"));
    ensure(value["version"]==1&&sha==Some(json!(record_digest(&content)?))&&serde_json::to_vec(value)?.len()<=40000,"hetu.integrity_failure","原Bot资料快照无法核对。")?;
    for name in ["soul","memory"] {
        let file=&value[name];ensure(file["text"].as_str().is_some_and(|s|s.len()<=12000)&&file["complete"].is_boolean()&&file["file_ref"]["bot_id"]==bot_id&&file["file_ref"]["path"]==if name=="soul"{SOUL}else{MEMORY},"hetu.integrity_failure","原Bot资料快照来源不符。")?;
    }
    ensure(value["topics"].as_array().is_some_and(|rows|rows.len()<=32&&rows.iter().all(|row|row["bot_id"]==bot_id&&row["path"].as_str().is_some_and(|path|valid_path(path)&&path.starts_with("memory/")))),"hetu.integrity_failure","原Bot主题笔记快照无效。")
}

#[cfg(test)]
#[path="bot_home_tests.rs"]
mod tests;
