//! 剧本和视频分集沿各自领域更新归档状态，目录调整随整组作品变更提交。
use super::*;

pub(super) struct PendingEpisodeDirectory {
    pub(super) before: Value,
    pub(super) reorder: Option<PendingStructure>,
    pub(super) updates: Vec<Value>,
    pub(super) review: Value,
    additions: Vec<(usize, Value)>,
}

impl PendingEpisodeDirectory {
    pub(super) fn archives_document(&self, document: &Value) -> bool {
        self.updates.iter().any(|change| {
            change["input"]["archived"] == true
                && change["before"]["document_ref"]["document_id"] == *document
        })
    }
}

fn fields(work: &Value) -> Result<(&'static str, &'static str, &'static str, &'static str)> {
    match work["kind"].as_str() {
        Some("drama") => Ok((
            "hetu.drama.episodes.update",
            "project_id",
            "episode_id",
            "plan",
        )),
        Some("video") => Ok((
            "hetu.video.episodes.update",
            "video_project_id",
            "video_episode_id",
            "brief",
        )),
        _ => Err(Error::new("invalid_input", "分集目录仅适用于剧本或视频。")),
    }
}

fn episode_review_rows(entries: &[Value]) -> Vec<Value> {
    entries.iter().map(|entry| {
        if entry.get("new_episode").is_some() {
            return entry.clone();
        }
        json!({"episode_id":entry["episode_id"],"title":entry["title"],"archived":entry["archived"],
            "source_revision":entry["revision"],"source_sha256":entry["sha256"]})
    }).collect()
}

impl Kernel {
    fn episode_directory_entry(&self, work: &Value, id: &str) -> Result<(Value, String)> {
        let (_, project_field, _, _) = fields(work)?;
        let (episode, sha, _) = if work["kind"] == "drama" {
            self.read_drama_episode(id, None)?
        } else {
            self.read_video_episode(id, None)?
        };
        ensure(
            episode[project_field] == work["object_id"],
            "hetu.integrity_failure",
            "分集归属与目录不符。",
        )?;
        Ok((episode, sha))
    }

    pub(in crate::application) fn fixed_episode_directory(
        &self,
        work: &Value,
        current: &Value,
    ) -> Result<Vec<Value>> {
        fields(work)?;
        let order = structure_order(work, current)?;
        ensure(
            order.len() <= 1000,
            "hetu.budget_exceeded",
            "分集目录超过本次预算。",
        )?;
        order
            .iter()
            .map(|id| {
                let id = id.as_str().unwrap();
                let (episode, sha) = self.episode_directory_entry(work, id)?;
                let mut row = json!({"episode_id":id,"revision":episode["revision"],"sha256":sha,
                    "title":episode["title"],"archived":episode["archived"]});
                if let Some(document_id) = episode["document_id"].as_str() {
                    let document = self.document_content(document_id, None)?;
                    ensure(
                        document["document"]["drama_episode_id"] == id
                            && document["document"]["draft_source_id"].is_null(),
                        "hetu.integrity_failure",
                        "分集与文稿归属不一致。",
                    )?;
                    row["document_ref"] = document_moves::reference(&document);
                }
                Ok(row)
            })
            .collect()
    }

    pub(super) fn pending_episode_directory(
        &self,
        work: &Value,
        current: &Value,
        requested: &[Value],
        patches: &[Value],
    ) -> Result<PendingEpisodeDirectory> {
        let (action, project_field, episode_field, synopsis_field) = fields(work)?;
        let previous = self.fixed_episode_directory(work, current)?;
        let previous_order = structure_order(work, current)?;
        let archived_project = current["archived"] == true;
        ensure(!archived_project, "forbidden", "请先恢复已归档的项目。")?;
        let next_order: Vec<_> = requested
            .iter()
            .filter_map(|row| row.get("episode_id").cloned())
            .collect();
        ensure(
            next_order.len() == previous_order.len()
                && next_order
                    .iter()
                    .map(Value::as_str)
                    .collect::<BTreeSet<_>>()
                    == previous_order
                        .iter()
                        .map(Value::as_str)
                        .collect::<BTreeSet<_>>(),
            "invalid_input",
            "分集目录须完整列出原有分集，每集只能出现一次。",
        )?;
        let reorder = (previous_order != next_order && next_order.len() == requested.len())
            .then(|| self.pending_structure(work, current, &next_order))
            .transpose()?;
        let previous_by_id: BTreeMap<_, _> = previous
            .iter()
            .map(|row| (row["episode_id"].as_str().unwrap(), row))
            .collect();
        let before = self.work_revision_ref(work, current)?;
        let mut next = Vec::new();
        let mut affected_documents = Vec::new();
        let mut updates = Vec::new();
        let mut additions = Vec::new();
        for (position, request) in requested.iter().enumerate() {
            if let Some(new_episode) = request.get("new_episode") {
                let title = text(new_episode, "title")?;
                ensure(
                    !title.trim().is_empty(),
                    "invalid_input",
                    "请填写分集标题。",
                )?;
                ensure(
                    new_episode.get("language_tag").is_some() == (work["kind"] == "drama"),
                    "invalid_input",
                    "新增分集的资料须符合当前作品类型。",
                )?;
                let mut input = new_episode.clone();
                input["project_ref"] = json!({(project_field):work["object_id"],
                    "revision":current["revision"],"sha256":before["sha256"]});
                input["operation_key"] = json!("staged-new-episode");
                let create_action = if work["kind"] == "drama" {
                    "hetu.drama.episodes.create"
                } else {
                    "hetu.video.episodes.create"
                };
                validate_action_input(create_action, &input)?;
                additions.push((position, new_episode.clone()));
                next.push(json!({"title":title,"archived":false,"new_episode":new_episode}));
                continue;
            }
            let id = text(request, "episode_id")?;
            let existing = previous_by_id[id];
            ensure(
                request["sha256"] == existing["sha256"]
                    && request["revision"] == existing["revision"],
                "revision_conflict",
                "分集已有新修订，请重新比较。",
            )?;
            let mut row = existing.clone();
            row["archived"] = request["archived"].clone();
            if request["archived"] != existing["archived"] {
                if work["kind"] == "drama" {
                    ensure(
                        request.get("document_ref").is_some()
                            && request["document_ref"] == existing["document_ref"],
                        "revision_conflict",
                        "请固定当前分集的剧本文稿。",
                    )?;
                    let document = &existing["document_ref"];
                    ensure(
                        !patches.iter().any(|patch| {
                            patch["document_ref"]["document_id"] == document["document_id"]
                        }),
                        "invalid_input",
                        "请将分集归档状态与同一剧本的正文改动分开提交。",
                    )?;
                    affected_documents.push(json!({"document_ref":document,"title":row["title"]}));
                } else {
                    ensure(
                        request.get("document_ref").is_none(),
                        "invalid_input",
                        "视频分集没有所属剧本文稿。",
                    )?;
                }
                let (episode, _) = self.episode_directory_entry(work, id)?;
                let input = json!({
                    "project_ref":{(project_field):work["object_id"],"revision":current["revision"],"sha256":before["sha256"]},
                    (episode_field):id, "expected":{"revision":request["revision"],"sha256":request["sha256"]},
                    "title":episode["title"],(synopsis_field):episode[synopsis_field],
                    "archived":request["archived"],"operation_key":"staged-episode"
                });
                validate_action_input(action, &input)?;
                updates.push(json!({"action":action,"input":input,"episode_id":id,
                    "before":existing}));
            } else if let Some(reference) = request.get("document_ref") {
                ensure(
                    reference == &existing["document_ref"],
                    "revision_conflict",
                    "分集文稿已有新修订。",
                )?;
            }
            next.push(row);
        }
        ensure(
            !updates.is_empty() || reorder.is_some() || !additions.is_empty(),
            "invalid_input",
            "请选择实际需要调整的分集目录。",
        )?;
        let review = json!({"previous_episodes":episode_review_rows(&previous),"next_episodes":episode_review_rows(&next),
            "affected_documents":affected_documents});
        Ok(PendingEpisodeDirectory {
            before,
            reorder,
            updates,
            review,
            additions,
        })
    }

    pub(super) fn stage_episode_directory(
        &self,
        work: &Value,
        mut directory: PendingEpisodeDirectory,
        changes: &mut Changes,
    ) -> Result<Value> {
        let mut lifecycle = Vec::new();
        for update in directory.updates {
            let saved = self.dispatch(text(&update, "action")?, &update["input"], changes)?;
            let mut entry = json!({"before":update["before"],"episode_id":update["episode_id"],
                "after_revision":saved["episode"]["revision"],"after_sha256":saved["sha256"]});
            if update["created_in_group"] == true {
                entry["created_in_group"] = json!(true);
                if let Some(sha) = update.get("document_sha256") {
                    entry["document_sha256"] = sha.clone();
                }
            }
            lifecycle.push(entry);
        }
        let after = if !directory.additions.is_empty() {
            let (_, _, episode_field, _) = fields(work)?;
            for (position, input) in directory.additions {
                let mut lifecycle_entry = json!({"created":true});
                let saved = if work["kind"] == "drama" {
                    let manuscript = self.create_episode_manuscript(&input, changes)?;
                    lifecycle_entry["document_ref"] = document_moves::reference(&manuscript);
                    let saved = self.stage_drama_episode_document(
                        &work["object_id"],
                        manuscript["document"].clone(),
                        text(&input, "title")?,
                        input["plan"].as_str().unwrap_or(""),
                        changes,
                    )?;
                    lifecycle_entry["document_sha256"] = json!(digest(bytes(&saved["document"])?));
                    saved
                } else {
                    self.stage_new_video_episode(&work["object_id"], &input, changes)?
                };
                let episode = &saved["episode"];
                let episode_id = &episode[episode_field];
                lifecycle_entry["episode_id"] = episode_id.clone();
                lifecycle_entry["after_revision"] = episode["revision"].clone();
                lifecycle_entry["after_sha256"] = saved["episode_sha256"].clone();
                lifecycle.push(lifecycle_entry);
                directory.review["next_episodes"][position]["episode_id"] = episode_id.clone();
            }
            let order: Vec<_> = directory.review["next_episodes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["episode_id"].clone())
                .collect();
            let mut project = self.fixed_work_record(&directory.before)?;
            if work["kind"] == "drama" {
                self.advance_project(&mut project)?;
                project["episode_refs"] = json!(order);
                self.stage_drama_project(&project, changes)?;
            } else {
                self.stage_video_episode_order(&mut project, json!(order), changes)?;
            }
            self.work_revision_ref(work, &project)?
        } else if let Some(reorder) = directory.reorder {
            let saved = self.dispatch(
                text(&reorder.command, "action")?,
                &reorder.command["input"],
                changes,
            )?;
            self.work_revision_ref(work, &saved["project"])?
        } else {
            directory.before.clone()
        };
        Ok(
            json!({"before":directory.before,"after":after,"episode_layout":directory.review,
            "episode_lifecycle":lifecycle}),
        )
    }

    fn check_created_episode_archive(
        &self,
        work: &Value,
        row: &Value,
        change: &Value,
    ) -> Result<()> {
        if let Some(reference) = row.get("document_ref") {
            let document = self.document(text(reference, "document_id")?)?;
            return ensure(
                change["document_sha256"] == digest(bytes(&document)?),
                "revision_conflict",
                "新增剧本已有后续改动，整组恢复已暂停。",
            );
        }
        let media = self.list_video_media(&json!({
            "work_ref":work,"video_episode_id":row["episode_id"],"limit":1
        }))?;
        ensure(
            media["total"] == 0,
            "revision_conflict",
            "新增分集已有媒体，整组恢复已暂停。",
        )
    }

    pub(super) fn restore_episode_directory(
        &self,
        work: &Value,
        current: &Value,
        previous: &Value,
        revisions: &Value,
    ) -> Result<PendingEpisodeDirectory> {
        let current_entries: BTreeMap<_, _> = self
            .fixed_episode_directory(work, current)?
            .into_iter()
            .map(|row| (row["episode_id"].as_str().unwrap().to_owned(), row))
            .collect();
        let lifecycle = revisions["episode_lifecycle"]
            .as_array()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "整组记录缺少分集归档状态。"))?;
        let mut requested = Vec::new();
        for id in structure_order(work, previous)? {
            let id = id.as_str().unwrap();
            let row = current_entries
                .get(id)
                .ok_or_else(|| Error::new("hetu.integrity_failure", "原分集未登记在当前目录。"))?;
            let mut item = json!({"episode_id":id,"revision":row["revision"],"sha256":row["sha256"],
                "archived":row["archived"]});
            if let Some(change) = lifecycle.iter().find(|entry| entry["episode_id"] == id) {
                ensure(
                    row["revision"] == change["after_revision"]
                        && row["sha256"] == change["after_sha256"]
                        && row["document_ref"] == change["before"]["document_ref"],
                    "revision_conflict",
                    "分集或关联剧本已有后续改动，整组恢复已暂停。",
                )?;
                item["archived"] = change["before"]["archived"].clone();
                if change["created_in_group"] == true && item["archived"] == true {
                    self.check_created_episode_archive(work, row, change)?;
                }
                if let Some(reference) = row.get("document_ref") {
                    item["document_ref"] = reference.clone();
                }
            }
            requested.push(item);
        }
        for change in lifecycle.iter().filter(|change| change["created"] == true) {
            let id = text(change, "episode_id")?;
            let row = current_entries.get(id).ok_or_else(|| {
                Error::new("hetu.integrity_failure", "新增分集未登记在当前目录。")
            })?;
            ensure(
                row["revision"] == change["after_revision"]
                    && row["sha256"] == change["after_sha256"]
                    && row["document_ref"] == change["document_ref"],
                "revision_conflict",
                "新增分集或剧本已有后续改动，整组恢复已暂停。",
            )?;
            let mut item = json!({"episode_id":id,"revision":row["revision"],"sha256":row["sha256"],"archived":true});
            self.check_created_episode_archive(work, row, change)?;
            if let Some(reference) = row.get("document_ref") {
                item["document_ref"] = reference.clone();
            }
            requested.push(item);
        }
        let mut pending = self.pending_episode_directory(work, current, &requested, &[])?;
        for update in &mut pending.updates {
            if let Some(change) = lifecycle.iter().find(|entry| {
                entry["episode_id"] == update["episode_id"]
                    && (entry["created"] == true || entry["created_in_group"] == true)
            }) {
                update["created_in_group"] = json!(true);
                if let Some(sha) = change.get("document_sha256") {
                    update["document_sha256"] = sha.clone();
                }
            }
        }
        Ok(pending)
    }
}
