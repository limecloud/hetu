//! 关联只有一份修订链；更新依据、解除和恢复均保留旧版本及两端身份。
use super::*;

const LINKS: &str = "shared/work-links";
const LINK_SNAPSHOTS: &str = ".hetu/work-link-snapshots";
const MAX_LINK_SNAPSHOT_BYTES: usize = 512 * 1024;

fn work_title(record: &Value) -> Value {
    if record["metadata"].is_object() {
        record["metadata"]["title"].clone()
    } else {
        record["title"].clone()
    }
}

impl Kernel {
    pub(super) fn single_active_work_link(
        &self, source: &Value, target: &Value, relation: &str,
    ) -> Result<Option<String>> {
        let mut matched = None;
        for id in self.record_ids(LINKS, "worklink")? {
            let (link, _) = self.read_work_link(&id, None)?;
            if link["source_ref"]["work_ref"] != *source
                || link["target_ref"]["work_ref"] != *target
                || link["relation"] != relation
                || link["archived"] == true
            {
                continue;
            }
            ensure(
                matched.is_none(),
                "invalid_input",
                "两部作品间有多条活动关联，请指定确切的关系 ID。",
            )?;
            matched = Some(id);
        }
        Ok(matched)
    }

    pub(super) fn work_link_set_digest(&self, target: &Value) -> Result<String> {
        let mut records = Vec::new();
        for link_id in self.record_ids(LINKS, "worklink")? {
            let (link, sha) = self.read_work_link(&link_id, None)?;
            if link["target_ref"]["work_ref"] == *target {
                records.push(json!({"link_id":link_id,"sha256":sha}));
            }
        }
        Ok(digest(serde_json_canonicalizer::to_vec(&records)?))
    }

    pub(super) fn work_link_evidence(&self, work: &Value, link_id: &str) -> Result<Value> {
        let (link, sha) = self.read_work_link(link_id, None)?;
        let incoming = link["target_ref"]["work_ref"] == *work;
        ensure(
            incoming || link["source_ref"]["work_ref"] == *work,
            "forbidden",
            "关联不属于当前作品。",
        )?;
        let mut evidence = json!({
            "link_ref":{"link_id":link_id,"revision":link["revision"],"sha256":sha},
            "direction":if incoming {"incoming"} else {"outgoing"},
            "source_ref":link["source_ref"],"target_ref":link["target_ref"],
            "relation":link["relation"],"archived":link["archived"]
        });
        if link["passage_mappings"].is_array() {
            evidence["passage_mappings"] = link["passage_mappings"].clone();
        }
        if link["canon_mappings"].is_array() {
            evidence["canon_mappings"] = link["canon_mappings"].clone();
        }
        Ok(evidence)
    }

    fn read_work_link(&self, link_id: &str, revision: Option<u64>) -> Result<(Value, String)> {
        checked_id(link_id, "worklink")?;
        let (record, sha, _) = self.versioned_record(LINKS, link_id, "link_id", revision)?;
        schema(&record, &works::definition("work_link"))?;
        ensure(
            record["workspace_id"] == self.scope(),
            "hetu.integrity_failure",
            "关联不属于当前工作区。",
        )?;
        let source_work = &record["source_ref"]["work_ref"];
        if source_work["workspace_id"] == self.scope() {
            self.check_work_ref(source_work)?;
        } else {
            ensure(
                record["source_snapshot_sha256"].is_string(),
                "hetu.integrity_failure",
                "跨工作区关联缺少固定来源资料。",
            )?;
        }
        self.check_work_ref(&record["target_ref"]["work_ref"])?;
        Self::check_work_link_endpoints(
            &record["source_ref"],
            &record["target_ref"],
            text(&record, "relation")?,
        )?;
        Ok((record, sha))
    }

    fn work_link_source_profile(
        &self, source: &Value, retain_profile: bool,
    ) -> Result<(Value, Option<Value>)> {
        if source["work_ref"]["workspace_id"] == self.scope() && !retain_profile
            && self.resolved_proposal_source.is_none()
        {
            return Ok((work_title(&self.fixed_work_record(source)?), None));
        }
        let local;
        let profile = if let Some((profile, _)) = self.resolved_proposal_source.as_ref() {
            profile
        } else {
            local = self.get_work(&json!({"work_ref":source["work_ref"],
                "revision":source["revision_ref"]["revision"]}))?;
            &local
        };
        ensure(
            profile["summary"]["fixed_ref"] == *source
                && digest(bytes(&profile["record"])?) == source["sha256"],
            "hetu.stale_evidence",
            "固定来源资料与所选修订不一致。",
        )?;
        let snapshot = (source["work_ref"]["workspace_id"] != self.scope() || retain_profile)
            .then(|| json!({"kind":"work_profile","summary":profile["summary"],"record":profile["record"]}));
        Ok((profile["summary"]["title"].clone(), snapshot))
    }

    fn stage_link_snapshot(
        &self,
        link: &mut Value,
        snapshot: Option<Value>,
        changes: &mut Changes,
    ) -> Result<()> {
        if let Some(snapshot) = snapshot {
            let content = bytes(&snapshot)?;
            ensure(content.len() <= MAX_LINK_SNAPSHOT_BYTES, "hetu.budget_exceeded",
                "固定来源资料超过保存预算。")?;
            let sha = digest(&content);
            self.store.directory(LINK_SNAPSHOTS)?;
            let path = format!("{LINK_SNAPSHOTS}/{sha}.json");
            if self.store.exists(&path)? {
                ensure(self.store.read(&path)? == content,
                    "hetu.integrity_failure", "已有来源快照与固定摘要不一致。")?;
            } else {
                changes.insert(path, content);
            }
            link["source_snapshot_sha256"] = json!(sha);
        } else {
            link.as_object_mut().unwrap().remove("source_snapshot_sha256");
        }
        Ok(())
    }

    fn read_link_snapshot(&self, link: &Value) -> Result<Value> {
        let sha = text(link, "source_snapshot_sha256")?;
        let content = self.store.read(&format!("{LINK_SNAPSHOTS}/{sha}.json"))?;
        ensure(
            content.len() <= MAX_LINK_SNAPSHOT_BYTES && digest(&content) == sha,
            "hetu.integrity_failure",
            "固定来源资料摘要不一致。",
        )?;
        let snapshot: Value = serde_json::from_slice(&content)?;
        ensure(
            snapshot["kind"] == "work_profile"
                && snapshot["summary"]["fixed_ref"] == link["source_ref"]
                && digest(bytes(&snapshot["record"])?) == link["source_ref"]["sha256"],
            "hetu.integrity_failure",
            "固定来源资料与关联身份不一致。",
        )?;
        if let Some(mappings) = link["passage_mappings"].as_array() {
            let passages = snapshot["passages"].as_array()
                .ok_or_else(|| Error::new("hetu.integrity_failure", "固定原文证据缺失。"))?;
            ensure(passages.len() == mappings.len() && passages.iter().zip(mappings)
                .all(|(passage, mapping)| passage["source"] == mapping["source"]),
                "hetu.integrity_failure", "固定原文证据与关系修订不一致。")?;
        }
        Ok(snapshot)
    }

    fn adaptation_passages(&self, work: &Value, mappings: &[Value]) -> Result<Vec<Value>> {
        self.work_record(work, None)?;
        ensure(work["kind"] == "novel", "invalid_input", "改编原句需要小说来源。")?;
        let mut documents = BTreeMap::new();
        let mut evidence = Vec::with_capacity(mappings.len());
        for mapping in mappings {
            let span = &mapping["source"];
            let reference = &span["document_ref"];
            let key = (text(reference, "document_id")?, text(reference, "revision_id")?);
            if !documents.contains_key(&key) {
                documents.insert(key, self.document_content(key.0, Some(key.1))?);
            }
            let fixed = &documents[&key];
            ensure(
                self.document_work_ref(&fixed["document"])?.as_ref() == Some(work)
                    && fixed["document"]["kind"] == "novel_chapter"
                    && fixed["document"]["draft_source_id"].is_null(),
                "forbidden", "改编原句不属于所选小说正式章节。",
            )?;
            ensure(document_moves::reference(fixed) == *reference, "hetu.stale_evidence",
                "改编原句的固定文稿摘要不一致。")?;
            let start = usize::try_from(integer(&span["range"], "byte_start")?).ok();
            let end = usize::try_from(integer(&span["range"], "byte_end")?).ok();
            let quote = start.zip(end).and_then(|(start, end)| {
                fixed["content"].as_str()?.get(start..end)
            }).filter(|quote| !quote.is_empty()).ok_or_else(|| {
                Error::new("invalid_range", "原句区间须是非空且完整的 UTF-8 字节范围。")
            })?;
            ensure(quote.len() <= 2048, "hetu.budget_exceeded", "单条固定原句最多 2048 字节。")?;
            evidence.push(json!({"source":span,"title":fixed["document"]["title"],"quote":quote}));
        }
        Ok(evidence)
    }

    fn validate_adaptation_canon(&self, work: &Value, mappings: &[Value]) -> Result<()> {
        self.work_record(work, None)?;
        for mapping in mappings {
            let entity = &mapping["entity_ref"];
            ensure(entity["work_ref"] == *work, "forbidden", "设定实体不属于所选来源小说。")?;
            let (blueprint, sha) = self.source_blueprint(&json!({
                "work_ref":work,"blueprint_id":entity["blueprint_id"],
                "revision":entity["blueprint_revision"]
            }))?;
            ensure(entity["blueprint_sha256"] == sha, "hetu.stale_evidence", "固定设定摘要不一致。")?;
            ensure(resources::blueprint_entity(&blueprint, entity).is_some_and(|item| item["archived"] != true),
                "invalid_input", "所选设定修订中没有可登记的实体。")?;
        }
        Ok(())
    }

    pub(crate) fn resolve_work_link_source(&self, source: &Value, input: &Value) -> Result<Value> {
        let _lock = self.store.read_lock()?;
        self.check_task_session()?;
        let mut profile = self.get_work(&json!({"work_ref":source["work_ref"],
            "revision":source["revision_ref"]["revision"]}))?;
        ensure(profile["summary"]["fixed_ref"] == *source, "hetu.stale_evidence",
            "来源作品的固定版本或摘要不一致。")?;
        if let Some(mappings) = input["passage_mappings"].as_array().filter(|rows| !rows.is_empty()) {
            profile["passages"] = json!(self.adaptation_passages(&source["work_ref"], mappings)?);
        }
        if let Some(mappings) = input["canon_mappings"].as_array().filter(|rows| !rows.is_empty()) {
            self.validate_adaptation_canon(&source["work_ref"], mappings)?;
            profile["canon_mappings"] = input["canon_mappings"].clone();
        }
        Ok(profile)
    }

    fn validate_adaptation_scenes(&self, work: &Value, mappings: &[Value]) -> Result<()> {
        for mapping in mappings {
            let scene = &mapping["scene"];
            self.fixed_media_script_scene(&json!({"work_ref":work,
                "document_ref":scene["document_ref"],"range":scene["range"]}))?;
        }
        Ok(())
    }

    fn set_link_canon_mappings(&self, link: &mut Value, target: &Value, input: &Value) -> Result<()> {
        let Some(mappings) = input["canon_mappings"].as_array() else {
            return Ok(());
        };
        ensure(link["relation"] == "adaptation", "invalid_input", "请选择改编关系登记设定及场次。")?;
        if mappings.is_empty() {
            link.as_object_mut().unwrap().remove("canon_mappings");
            return Ok(());
        }
        self.validate_adaptation_scenes(&target["work_ref"], mappings)?;
        if let Some((profile, _)) = &self.resolved_proposal_source {
            ensure(profile["canon_mappings"] == input["canon_mappings"],
                "hetu.integrity_failure", "设定登记与已核对的来源不一致。")?;
        } else {
            self.validate_adaptation_canon(&link["source_ref"]["work_ref"], mappings)?;
        }
        link["canon_mappings"] = input["canon_mappings"].clone();
        Ok(())
    }

    fn set_link_passages(
        &self, link: &mut Value, target: &Value, input: &Value, snapshot: &mut Option<Value>,
    ) -> Result<()> {
        let Some(mappings) = input["passage_mappings"].as_array() else {
            if link["passage_mappings"].is_array() {
                let previous = self.read_link_snapshot(link)?;
                snapshot.as_mut().unwrap()["passages"] = previous["passages"].clone();
            }
            return Ok(());
        };
        ensure(link["relation"] == "adaptation", "invalid_input", "请选择改编关系登记原句及场次。")?;
        if mappings.is_empty() {
            link.as_object_mut().unwrap().remove("passage_mappings");
            return Ok(());
        }
        self.validate_adaptation_scenes(&target["work_ref"], mappings)?;
        let passages = if let Some((profile, _)) = &self.resolved_proposal_source {
            profile["passages"].clone()
        } else {
            json!(self.adaptation_passages(&link["source_ref"]["work_ref"], mappings)?)
        };
        ensure(
            passages.as_array().is_some_and(|rows| rows.len() == mappings.len()
                && rows.iter().zip(mappings).all(|(row, mapping)| row["source"] == mapping["source"])),
            "hetu.integrity_failure", "原句与所选改编依据不一致。",
        )?;
        snapshot.as_mut().unwrap()["passages"] = passages;
        link["passage_mappings"] = input["passage_mappings"].clone();
        Ok(())
    }

    fn check_work_link_endpoints(source: &Value, target: &Value, relation: &str) -> Result<()> {
        ensure(
            source["work_ref"] != target["work_ref"],
            "invalid_input",
            "创作对象不能关联自身。",
        )?;
        ensure(
            match relation {
                "adaptation" => {
                    source["work_ref"]["kind"] == "novel" && target["work_ref"]["kind"] == "drama"
                }
                "production" => {
                    source["work_ref"]["kind"] == "drama" && target["work_ref"]["kind"] == "video"
                }
                "reference" | "continuation" => true,
                _ => false,
            },
            "invalid_input",
            "关联类型与两端对象不匹配。",
        )
    }

    fn check_work_link_unique(
        &self,
        source: &Value,
        target: &Value,
        relation: &str,
        except: Option<&str>,
    ) -> Result<()> {
        for link_id in self.record_ids(LINKS, "worklink")? {
            if except == Some(link_id.as_str()) {
                continue;
            }
            let (link, _) = self.read_work_link(&link_id, None)?;
            ensure(
                !(link["source_ref"] == *source
                    && link["target_ref"] == *target
                    && link["relation"] == relation
                    && link["archived"] == false),
                "invalid_input",
                "相同固定来源已经关联。",
            )?;
        }
        Ok(())
    }

    pub(super) fn create_work_link(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let source = &input["source_ref"];
        let target = &input["target_ref"];
        let retain = input["passage_mappings"].as_array().is_some_and(|rows| !rows.is_empty());
        let (source_title, mut snapshot) = self.work_link_source_profile(source, retain)?;
        let target_record = self.fixed_work_record(target)?;
        ensure(
            target_record == self.work_record(&target["work_ref"], None)?,
            "revision_conflict",
            "目标已有新修订，请重新准备关联。",
        )?;
        let relation = text(input, "relation")?;
        Self::check_work_link_endpoints(source, target, relation)?;
        self.check_work_link_unique(source, target, relation, None)?;
        let mut record = json!({"schema_version":"1.0.0","workspace_id":self.scope(),"link_id":id("worklink"),
            "revision":1,"previous_sha256":null,"source_ref":source,"target_ref":target,"relation":relation,
            "source_title":source_title,"target_title":work_title(&target_record),
            "archived":false,"created_at":now(),"updated_at":now(),"actor_ref":self.actor()});
        self.set_link_passages(&mut record, target, input, &mut snapshot)?;
        self.set_link_canon_mappings(&mut record, target, input)?;
        self.stage_link_snapshot(&mut record, snapshot, changes)?;
        self.save_work_link(&record, changes)
    }

    fn save_work_link(&self, record: &Value, changes: &mut Changes) -> Result<Value> {
        schema(record, &works::definition("work_link"))?;
        let sha = self.stage_versioned_record(LINKS, "link_id", record, changes)?;
        Ok(json!({"link":record,"sha256":sha}))
    }

    fn expected_work_link(&self, input: &Value) -> Result<(Value, String)> {
        let expected = &input["link_ref"];
        let (link, sha) = self.read_work_link(text(expected, "link_id")?, None)?;
        // 管理权属于使用这份依据的对象，不能仅凭来源授权改动下游的选择。
        ensure(
            input["work_ref"] == link["target_ref"]["work_ref"],
            "forbidden",
            "请在使用此依据的作品中管理关联。",
        )?;
        self.work_record(&input["work_ref"], None)?;
        ensure(
            expected["revision"] == link["revision"] && expected["sha256"] == sha,
            "revision_conflict",
            "关联已有更新，请先比较当前版本。",
        )?;
        Ok((link, sha))
    }

    pub(super) fn update_work_link_source(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (mut link, previous) = self.expected_work_link(input)?;
        ensure(
            link["archived"] == false,
            "invalid_input",
            "已解除的关联须先恢复，才能更新依据。",
        )?;
        let source = &input["source_ref"];
        let target = &input["target_ref"];
        ensure(
            source["work_ref"] == link["source_ref"]["work_ref"]
                && target["work_ref"] == link["target_ref"]["work_ref"],
            "invalid_input",
            "更新依据不能替换两端作品；其他作品须另建关联。",
        )?;
        let mappings = input.get("passage_mappings").unwrap_or(&link["passage_mappings"]);
        let retain = mappings.as_array().is_some_and(|rows| !rows.is_empty());
        let (source_title, mut snapshot) = self.work_link_source_profile(source, retain)?;
        let target_record = self.fixed_work_record(target)?;
        ensure(
            target_record == self.work_record(&target["work_ref"], None)?,
            "revision_conflict",
            "使用依据的作品已有新修订，请重新准备。",
        )?;
        ensure(
            *source != link["source_ref"] || *target != link["target_ref"]
                || ["passage_mappings", "canon_mappings"].into_iter().any(|field| {
                    input.get(field).is_some_and(|mappings| {
                        if mappings.as_array().is_some_and(Vec::is_empty) {
                            link[field].is_array()
                        } else {
                            *mappings != link[field]
                        }
                    })
                }),
            "invalid_input",
            "所选依据没有变化。",
        )?;
        self.check_work_link_unique(
            source,
            target,
            text(&link, "relation")?,
            link["link_id"].as_str(),
        )?;
        self.set_link_passages(&mut link, target, input, &mut snapshot)?;
        self.set_link_canon_mappings(&mut link, target, input)?;
        link["source_ref"] = source.clone();
        link["target_ref"] = target.clone();
        link["source_title"] = source_title;
        link["target_title"] = work_title(&target_record);
        self.stage_link_snapshot(&mut link, snapshot, changes)?;
        self.advance_record(&mut link, &previous)?;
        self.save_work_link(&link, changes)
    }

    pub(super) fn set_work_link_archived(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (mut link, previous) = self.expected_work_link(input)?;
        ensure(
            link["archived"] != input["archived"],
            "invalid_input",
            "关联已经处于所选状态。",
        )?;
        if input["archived"] == false {
            self.check_work_link_unique(
                &link["source_ref"],
                &link["target_ref"],
                text(&link, "relation")?,
                link["link_id"].as_str(),
            )?;
        }
        link["archived"] = input["archived"].clone();
        self.advance_record(&mut link, &previous)?;
        // 解除、恢复只改变关系，不读取或覆盖来源正文、设定和旧任务。
        self.save_work_link(&link, changes)
    }

    fn work_link_view(
        &self,
        link: Value,
        sha: String,
        reference: &Value,
        detail: bool,
    ) -> Result<Value> {
        let incoming = link["target_ref"]["work_ref"] == *reference;
        ensure(
            incoming || link["source_ref"]["work_ref"] == *reference,
            "forbidden",
            "关联不属于所选创作对象。",
        )?;
        let other = &link[if incoming { "source_ref" } else { "target_ref" }];
        let mut view = json!({"link":link,"sha256":sha,"direction":if incoming { "incoming" } else { "outgoing" },
            "related_title":link[if incoming { "source_title" } else { "target_title" }],
            "related_status":"requires_authorization","related_has_newer_revision":null,
            "related_current_archived":null,"related_read_requires_authorization":true,"related_work":null,"related_error":null});
        // 关系元数据可读不表示另一端获权；不能通过详情或历史版本扩大范围。
        if self.granted_work()?.is_some_and(|granted| granted != other["work_ref"]) {
            return Ok(view);
        }
        view["related_read_requires_authorization"] = json!(false);
        let offline = incoming && link["source_ref"]["work_ref"]["workspace_id"] != self.scope();
        if offline {
            view["related_status"] = json!("snapshot");
            if detail {
                match self.read_link_snapshot(&link) {
                    Ok(mut snapshot) => {
                        if let Some(passages) = snapshot.as_object_mut().unwrap().remove("passages") {
                            view["passage_evidence"] = passages;
                        }
                        view["related_work"] = snapshot;
                    }
                    Err(error) => {
                        view["related_status"] = json!("unavailable");
                        view["related_error"] = json!({"code":error.code,"message":error.message});
                    }
                }
            }
            return Ok(view);
        }
        let read = (|| -> Result<()> {
            if incoming && detail && link["passage_mappings"].is_array() {
                view["passage_evidence"] = self.read_link_snapshot(&link)?["passages"].clone();
            }
            let current = self.get_work(&json!({"work_ref":other["work_ref"]}))?;
            view["related_has_newer_revision"] =
                json!(current["record"]["revision"] != other["revision_ref"]["revision"]);
            view["related_current_archived"] = current["summary"]["archived"].clone();
            // 旧关系没有保存标题时才读取确切历史；绝不以当前标题冒充固定标题。
            if detail || view["related_title"].is_null() {
                let fixed = self.get_work(&json!({"work_ref":other["work_ref"],"revision":other["revision_ref"]["revision"]}))?;
                ensure(
                    fixed["summary"]["fixed_ref"] == *other,
                    "hetu.integrity_failure",
                    "关联依据的历史摘要不一致。",
                )?;
                view["related_title"] = fixed["summary"]["title"].clone();
                if detail {
                    view["related_work"] = fixed;
                }
            }
            Ok(())
        })();
        match read {
            Ok(()) => view["related_status"] = json!("available"),
            Err(error) => {
                view["related_status"] = json!("unavailable");
                view["related_has_newer_revision"] = Value::Null;
                view["related_current_archived"] = Value::Null;
                view["related_error"] = json!({"code":error.code,"message":error.message});
            }
        }
        Ok(view)
    }

    pub(crate) fn read_link_passage_evidence(&self, link: &Value) -> Result<Value> {
        let _lock = self.store.read_lock()?;
        self.work_record(&link["target_ref"]["work_ref"], None)?;
        let (stored, _) = self.read_work_link(text(link, "link_id")?, link["revision"].as_u64())?;
        ensure(stored == *link, "hetu.integrity_failure", "关联依据与所读修订不一致。")?;
        Ok(self.read_link_snapshot(link)?["passages"].clone())
    }

    pub(super) fn get_work_link(&self, input: &Value) -> Result<Value> {
        self.work_record(&input["work_ref"], None)?;
        self.work_link_detail(input, None)
    }

    fn work_link_detail(&self, input: &Value, outgoing_to: Option<&Value>) -> Result<Value> {
        let link_id = text(input, "link_id")?;
        let (current, current_sha) = self.read_work_link(link_id, None)?;
        ensure(
            Self::matches_link_endpoints(&current, &input["work_ref"], outgoing_to),
            "forbidden",
            "关联不属于所选创作对象。",
        )?;
        let (link, sha) = if input["revision"].is_number() {
            self.read_work_link(link_id, input["revision"].as_u64())?
        } else {
            (current.clone(), current_sha.clone())
        };
        ensure(
            link["source_ref"]["work_ref"] == current["source_ref"]["work_ref"]
                && link["target_ref"]["work_ref"] == current["target_ref"]["work_ref"],
            "hetu.integrity_failure",
            "关联历史的两端身份不一致。",
        )?;
        let mut view = self.work_link_view(link, sha, &input["work_ref"], true)?;
        view["current_link_ref"] =
            json!({"link_id":link_id,"revision":current["revision"],"sha256":current_sha});
        Ok(view)
    }

    pub(super) fn list_work_links(&self, input: &Value) -> Result<Value> {
        self.work_record(&input["work_ref"], None)?;
        self.page_work_link_views(input, self.work_link_views(input, None)?)
    }

    fn work_link_views(&self, input: &Value, outgoing_to: Option<&Value>) -> Result<Vec<Value>> {
        let mut results = Vec::new();
        for link_id in self.record_ids(LINKS, "worklink")? {
            let (link, sha) = self.read_work_link(&link_id, None)?;
            if Self::matches_link_endpoints(&link, &input["work_ref"], outgoing_to)
                && (input["include_archived"] == true || link["archived"] != true)
            {
                results.push(self.work_link_view(link, sha, &input["work_ref"], false)?);
            }
        }
        Ok(results)
    }

    pub(crate) fn page_work_link_views(&self, input: &Value, views: Vec<Value>) -> Result<Value> {
        self.record_page(input, views, "links")
    }

    fn matches_link_endpoints(link: &Value, work: &Value, outgoing_to: Option<&Value>) -> bool {
        let source = &link["source_ref"]["work_ref"];
        let target = &link["target_ref"]["work_ref"];
        match outgoing_to {
            Some(owner) => source == work && target == owner,
            None => source == work || target == work,
        }
    }

    fn check_outgoing_link_target(&self, target: &Value) -> Result<()> {
        ensure(
            self.granted_work()?.as_ref() == Some(target),
            "forbidden",
            "反查关联需要实际使用依据的目标作品授权。",
        )?;
        self.work_record(target, None)?;
        Ok(())
    }

    pub(crate) fn outgoing_link_in_target(&self, target: &Value, input: &Value) -> Result<Value> {
        let _lock = self.store.read_lock()?;
        self.check_outgoing_link_target(target)?;
        self.work_link_detail(input, Some(target))
    }

    pub(crate) fn outgoing_link_views_in_target(&self, target: &Value, input: &Value) -> Result<Vec<Value>> {
        let _lock = self.store.read_lock()?;
        self.check_outgoing_link_target(target)?;
        self.work_link_views(input, Some(target))
    }
}
