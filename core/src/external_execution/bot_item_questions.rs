//! 显式问题结构、原事件与作者答案；普通评论不推定问题已经答复。
use super::*;

#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OptionLabel {label:String,#[serde(default,skip_serializing_if="Option::is_none")] detail:Option<String>}
#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Question {prompt:String,options:Vec<OptionLabel>,#[serde(default,skip_serializing_if="Option::is_none")] recommended:Option<usize>,#[serde(default,skip_serializing_if="Option::is_none")] multi:Option<bool>}
#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ask {#[serde(default,skip_serializing_if="Option::is_none")] context:Option<String>,questions:Vec<Question>}

fn question_line(prompt:&str)->String{
    for line in prompt.lines(){let mut plain=String::new();for event in pulldown_cmark::Parser::new(line){match event{pulldown_cmark::Event::Text(word)|pulldown_cmark::Event::Code(word)|pulldown_cmark::Event::Html(word)|pulldown_cmark::Event::InlineHtml(word)=>plain.push_str(&word),_=>{}}}if !plain.trim().is_empty(){return plain.trim().into();}}
    prompt.lines().find(|line|!line.trim().is_empty()).unwrap_or("").trim().into()
}

impl Ask {
    pub(super) fn parse(value:Value)->Result<Self>{
        let mut ask:Self=serde_json::from_value(value)?;
        if let Some(word)=ask.context.as_mut(){*word=word.trim().into();}
        for question in &mut ask.questions{question.prompt=question.prompt.trim().into();for option in &mut question.options{option.label=option.label.trim().into();if let Some(word)=option.detail.as_mut(){*word=word.trim().into();}}}
        ask.validate()?;Ok(ask)
    }
    pub(super) fn validate(&self)->Result<()>{
        ensure(!self.questions.is_empty()&&self.questions.len()<=5,"invalid_input","每次问题须有一至五题。")?;
        if let Some(word)=&self.context{text(word,8000,false,false)?;}
        let mut prompts=BTreeSet::new();
        for question in &self.questions{
            text(&question.prompt,500,true,false)?;
            ensure(prompts.insert(question.prompt.trim())&&question.options.len()<=8&&question.recommended.is_none_or(|n|n<question.options.len()),"invalid_input","问题不能重复，每题最多八项，推荐项须属于本题。")?;
            let mut labels=BTreeSet::new();
            for option in &question.options{text(&option.label,150,true,true)?;ensure(labels.insert(option.label.trim()),"invalid_input","同题选项标签不能重复。")?;if let Some(word)=&option.detail{text(word,500,false,false)?;}}
        }
        text(&self.words(),8000,true,false)
    }
    pub(super) fn words(&self)->String{
        let mut parts=Vec::new();if let Some(word)=&self.context{if !word.is_empty(){parts.push(word.clone());}}
        for (i,question) in self.questions.iter().enumerate(){let mut words=if self.questions.len()>1{format!("{}. {}",i+1,question.prompt)}else{question.prompt.clone()};
            for (n,option) in question.options.iter().enumerate(){words.push_str(&format!("\n   - {}{}{}",option.label,if question.recommended==Some(n){"（推荐）"}else{""},option.detail.as_ref().filter(|s|!s.is_empty()).map(|s|format!("：{s}")).unwrap_or_default()));}parts.push(words);
        }parts.join("\n\n")
    }
    pub(super) fn answer_text(&self,answers:&[Option<String>])->String{
        self.questions.iter().zip(answers).filter_map(|(question,answer)|answer.as_ref().map(|word|if self.questions.len()==1{word.clone()}else{format!("{} → {}",question_line(&question.prompt),word)})).collect::<Vec<_>>().join("\n\n")
    }
    pub(super) fn gist(&self)->String{self.context.as_deref().map(question_line).unwrap_or_default()}
    pub(super) fn preview(&self)->Value{json!({"questions":self.questions.iter().map(|q|json!({"prompt":question_line(&q.prompt),"options":q.options.iter().map(|o|json!({"label":o.label})).collect::<Vec<_>>(),"recommended":q.recommended,"multi":q.multi})).collect::<Vec<_>>()})}
}

/// 投影全部原事件，不受当前评论分页影响；未知投递保持围栏，明确拒绝允许恢复输入。
pub(super) fn state(store:&Store,item:&Item)->Result<Value>{
    let Some(ask)=&item.ask else{return Ok(Value::Null);};
    let mut answers=vec![Value::Null;ask.questions.len()];let mut answer_attachments=vec![json!([]);ask.questions.len()];let mut skipped=BTreeSet::new();let mut pending=false;
    for event_id in &item.events{
        let mut event=store.json(&event_path(&item.item_id,*event_id)?)?;
        if event["reply_to"]["question_event_id"].as_u64()!=item.ask_event_id{continue;}
        replies::project_event(store,&mut event)?;
        if event["delivery"]["state"]=="rejected"{continue;}
        if event["delivery"]["state"]!="accepted"{pending=true;continue;}
        let supplied=event["reply_to"]["answers"].as_array().ok_or_else(||Error::new("hetu.integrity_failure","原问题答案损坏。"))?;
        ensure(supplied.len()==answers.len(),"hetu.integrity_failure","原问题答案数量不同。")?;
        for (i,word) in supplied.iter().enumerate(){if word.is_string(){answers[i]=word.clone();let ids=event["reply_to"]["attachment_ids"][i].as_array();answer_attachments[i]=json!(event["attachments"].as_array().into_iter().flatten().filter(|attachment|ids.is_some_and(|ids|ids.contains(&attachment["attachment_id"]))).cloned().collect::<Vec<_>>());}}
        for i in event["reply_to"]["skipped"].as_array().ok_or_else(||Error::new("hetu.integrity_failure","原问题跳过记录损坏。"))?{let n=i.as_u64().ok_or_else(||Error::new("hetu.integrity_failure","原问题索引损坏。"))? as usize;ensure(n<answers.len(),"hetu.integrity_failure","原问题索引越界。")?;skipped.insert(n);}
    }
    let mut result=json!({"question_event_id":item.ask_event_id,"answers":answers,"labels":ask.questions.iter().map(|q|question_line(&q.prompt)).collect::<Vec<_>>(),"skipped":skipped,"pending":pending});
    if answer_attachments.iter().any(|refs|refs.as_array().is_some_and(|refs|!refs.is_empty())){result["answer_attachments"]=json!(answer_attachments);}Ok(result)
}

pub(super) fn check_reply(store:&Store,item:&Item,input:&Value)->Result<()>{
    let Some(fixed)=input.get("reply_to") else{return Ok(());};
    let ask=item.ask.as_ref().ok_or_else(||Error::new("revision_conflict","原结构化问题已变化，答案输入保持。"))?;
    ensure(item.status=="needs_you"&&fixed["question_event_id"].as_u64()==item.ask_event_id,"revision_conflict","原问题已经变化，答案输入保持。")?;
    let values:Vec<Option<String>>=serde_json::from_value(fixed["answers"].clone())?;
    ensure(values.len()==ask.questions.len()&&values.iter().any(Option::is_some),"invalid_input","请提供本题逐项答案，至少回答一题。")?;
    for word in values.iter().flatten(){text(word,8000,true,false)?;}
    ensure(input["text"]==ask.answer_text(&values),"invalid_input","回复文字与固定问题答案不同。")?;
    let attachments=input["attachments"].as_array().cloned().unwrap_or_default();
    if let Some(ids)=fixed.get("attachment_ids"){
        let lines:Vec<Vec<String>>=serde_json::from_value(ids.clone())?;
        ensure(lines.len()==values.len(),"invalid_input","附件须按原问题逐题固定。")?;
        let available=attachments.iter().filter_map(|attachment|attachment["attachment_id"].as_str()).collect::<BTreeSet<_>>();let mut supplied=BTreeSet::new();
        for (i,line) in lines.iter().enumerate(){ensure(values[i].is_some()||line.is_empty(),"invalid_input","未回答的问题不能携带附件。")?;for id in line{ensure(available.contains(id.as_str()),"invalid_input","问题附件不属于本次固定回复。")?;supplied.insert(id.as_str());}}
        ensure(available==supplied,"invalid_input","回复附件须归属本次已答问题。")?;
    }else{ensure(attachments.is_empty(),"invalid_input","问题附件缺少逐题归属。")?;}
    let current=state(store,item)?;
    ensure(current["pending"]!=true,"hetu.operation_pending","原问题回复尚待核对，请查询原操作。")?;
    let mut remaining=BTreeSet::new();
    for (i,word) in values.iter().enumerate(){let closed=current["answers"][i].is_string()||current["skipped"].as_array().unwrap().contains(&json!(i));ensure(!closed||word.is_none(),"revision_conflict","此题已有作者答复，当前输入保持。")?;if !closed&&word.is_none(){remaining.insert(i);}}
    let skipped:Vec<usize>=serde_json::from_value(fixed["skipped"].clone())?;
    ensure(skipped.iter().collect::<BTreeSet<_>>().len()==skipped.len()&&skipped.into_iter().collect::<BTreeSet<_>>()==remaining,"invalid_input","请准确固定本次跳过的未答问题。")
}
