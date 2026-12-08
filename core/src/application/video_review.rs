//! 基础媒体与意见属于作品；制作工程及专业判断仍归插件和外部工具。
use super::*;
use std::collections::BTreeSet;

const MEDIA: &str = "packages/video/media";
const FEEDBACK: &str = "packages/video/feedback";

pub(super) fn check_clip_range(range: &Value, duration: u64) -> Result<()> {
    let start = integer(range, "start_tick")?;
    let end = integer(range, "end_tick")?;
    ensure(
        start < end && end <= duration,
        "invalid_range",
        "剪辑区间超出对应视频的固定时长。",
    )
}

pub(super) fn definition(name: &str) -> Value {
    static SOURCE: OnceLock<Value> = OnceLock::new();
    let mut input = domain::schema::definition(
        SOURCE.get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../contracts/schemas/video-review.schema.json"
            ))
            .expect("video review schema")
        }),
        name,
    );
    if name == "media_save_input" {
        let mut candidate = creative_tasks::definition("candidate_ref");
        let mut definitions = candidate.as_object_mut().unwrap().remove("$defs").unwrap();
        definitions["candidate_ref"] = candidate;
        definitions["feedback_ref"] = creative_tasks::definition("feedback_ref");
        definitions["target_ref"] = creative_tasks::definition("target_ref");
        input["$defs"]["creative_task_resource"] = json!({
            "$id":"https://hetu.limeai.run/schemas/creative-task.schema.json",
            "$defs":definitions
        });
    }
    input
}

impl Kernel {
    fn can_access_video_script_scene(&self) -> Result<bool> {
        Ok(self.has_workspace_authority() && self.granted_work()?.is_none())
    }

    pub(super) fn fixed_media_script_scene(&self, source: &Value) -> Result<Value> {
        let document = &source["document_ref"];
        let scene = self.document_scene_index(&json!({
            "work_ref":source["work_ref"],"document_id":document["document_id"],
            "revision_id":document["revision_id"],"sha256":document["sha256"],
            "scene_range":source["range"],"max_bytes":1024
        }))?;
        Ok(scene["scene"].clone())
    }

    pub(crate) fn resolve_media_script_scene(&self, source: &Value) -> Result<Value> {
        let _lock = self.store.read_lock()?;
        self.check_task_session()?;
        ensure(
            digest(self.store.read(self.config_path())?) == self.config_sha,
            "revision_conflict",
            "来源工作区配置已有变化，请重新打开。",
        )?;
        self.fixed_media_script_scene(source)?;
        Ok(source.clone())
    }

    fn video_review_work(&self, work: &Value) -> Result<()> {
        self.work_record(work, None)?;
        ensure(
            work["kind"] == "video",
            "forbidden",
            "视频审阅需要确切视频作品。",
        )
    }
    pub(super) fn video_review_episode(&self, work: &Value, episode: &str) -> Result<Value> {
        self.video_review_work(work)?;
        let value = self.get_video_episode(&json!({"video_episode_id":episode}))?;
        ensure(
            value["work_ref"] == *work,
            "forbidden",
            "视频分集不属于当前作品。",
        )?;
        Ok(value)
    }
    pub(super) fn fixed_video_media(
        &self,
        work: &Value,
        reference: &Value,
    ) -> Result<(Value, String)> {
        self.video_review_work(work)?;
        let id = checked_id(text(reference, "media_id")?, "vmedia")?;
        let (record, sha, _) = self.versioned_record(
            MEDIA,
            &id,
            "media_id",
            Some(integer(reference, "revision")?),
        )?;
        ensure(
            record["work_ref"] == *work,
            "forbidden",
            "视频成果不属于当前作品。",
        )?;
        ensure(
            reference["sha256"] == sha,
            "hetu.stale_evidence",
            "视频成果固定摘要不一致。",
        )?;
        self.video_review_episode(work, text(&record, "video_episode_id")?)?;
        Ok((record, sha))
    }
    pub(super) fn current_video_media_reference(&self, work: &Value, media_id: &str) -> Result<Value> {
        self.video_review_work(work)?;
        let id = checked_id(media_id, "vmedia")?;
        let (record, sha, _) = self.versioned_record(MEDIA, &id, "media_id", None)?;
        ensure(record["work_ref"] == *work, "forbidden", "视频成果不属于当前作品。")?;
        self.video_review_episode(work, text(&record, "video_episode_id")?)?;
        Ok(json!({"media_id":id,"revision":record["revision"],"sha256":sha}))
    }
    pub(super) fn fixed_asset(&self, work: &Value, reference: &Value) -> Result<(Value, String)> {
        self.work_record(work, None)?;
        let value = self.get_asset(
            &json!({"asset_id":reference["asset_id"],"revision":reference["revision"]}),
        )?;
        ensure(
            value["asset"]["work_ref"] == *work,
            "forbidden",
            "素材不属于当前作品。",
        )?;
        ensure(
            value["sha256"] == reference["sha256"],
            "hetu.stale_evidence",
            "固定素材摘要不一致。",
        )?;
        Ok((value["asset"].clone(), text(&value, "sha256")?.to_owned()))
    }
    fn clip_mapping_source<'a>(
        &self,
        work: &Value,
        reference: &Value,
        sources: &'a mut BTreeMap<String, Value>,
        for_delivery: bool,
    ) -> Result<&'a Value> {
        Ok(match sources.entry(reference.to_string()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let (source, _) = self.fixed_video_media(work, reference)?;
                let asset_ref = &source["asset_ref"];
                let asset = self.asset_delivery_metadata(
                    &json!({"asset_id":asset_ref["asset_id"],"revision":asset_ref["revision"]}),
                )?;
                ensure(
                    asset["asset"]["work_ref"] == *work
                        && asset["sha256"] == asset_ref["sha256"],
                    "hetu.integrity_failure",
                    "复用片段的来源素材归属或摘要不一致。",
                )?;
                if for_delivery {
                    ensure(
                        asset["delivery_eligible"] == true,
                        "forbidden",
                        "复用片段的来源素材权利未允许交付。",
                    )?;
                }
                entry.insert(source)
            }
        })
    }

    fn check_clip_delivery_dependencies(
        &self,
        work: &Value,
        mut pending: Vec<(Value, Value)>,
        sources: &mut BTreeMap<String, Value>,
    ) -> Result<()> {
        let mut visited = BTreeSet::new();
        while let Some((reference, range)) = pending.pop() {
            let start = integer(&range, "start_tick")?;
            let end = integer(&range, "end_tick")?;
            if !visited.insert((reference.to_string(), start, end)) {
                continue;
            }
            ensure(
                visited.len() <= 10000,
                "hetu.budget_exceeded",
                "复用来源超过单次交付核验预算。",
            )?;
            let source = self.clip_mapping_source(work, &reference, sources, true)?;
            check_clip_range(&range, integer(source, "duration_ticks")?)?;
            for origin in source["clip_mappings"].as_array().into_iter().flatten() {
                let output_range = &origin["output_range"];
                if start < integer(output_range, "end_tick")?
                    && integer(output_range, "start_tick")? < end
                {
                    // 区间登记只能证明整段来源，局部时间变换保留在剪辑工程。
                    pending.push((
                        origin["source_media_ref"].clone(),
                        origin["source_range"].clone(),
                    ));
                }
            }
        }
        Ok(())
    }

    pub(super) fn clip_mapping_sources(&self, output: &Value, for_delivery: bool) -> Result<Vec<Value>> {
        let output_duration = integer(output, "duration_ticks")?;
        let work = &output["work_ref"];
        let mut sources = BTreeMap::new();
        let mut verified = Vec::new();
        let mut pending = Vec::new();
        for mapping in output["clip_mappings"].as_array().into_iter().flatten() {
            let reference = &mapping["source_media_ref"];
            let source = self.clip_mapping_source(work, reference, &mut sources, for_delivery)?;
            check_clip_range(&mapping["source_range"], integer(source, "duration_ticks")?)?;
            check_clip_range(&mapping["output_range"], output_duration)?;
            if for_delivery {
                pending.push((reference.clone(), mapping["source_range"].clone()));
            }
            verified.push(json!({
                "source_media_ref":reference,
                "source_title":source["title"],
                "source_time_base":source["time_base"],
                "source_range":mapping["source_range"],
                "output_time_base":output["time_base"],
                "output_range":mapping["output_range"]
            }));
        }
        if for_delivery {
            self.check_clip_delivery_dependencies(work, pending, &mut sources)?;
        }
        Ok(verified)
    }

    pub(super) fn check_video_impact_handoff(&self, output: &Value) -> Result<()> {
        let Some(handoff) = output.get("impact_handoff") else {
            return Ok(());
        };
        ensure(
            self.has_workspace_authority() && self.granted_work()?.is_none(),
            "forbidden",
            "关联剧本方案需要当前工作区的跨作品访问权限。",
        )?;
        let candidate_ref = &handoff["candidate_ref"];
        let task_ref = &candidate_ref["task_ref"];
        let (request, _, _, _) = self.task_for_reference(task_ref)?;
        ensure(
            request["task_kind"] == "drama_change_impact",
            "invalid_input",
            "剪辑交接须引用剧本改动比较任务。",
        )?;
        let feedback = self.read_task_feedback(task_ref, &handoff["feedback_ref"])?;
        ensure(
            feedback["intent"] == "request_changes"
                && feedback["selected_refs"].as_array().unwrap().iter().any(|target| {
                    target["kind"] == "candidate" && target["candidate_ref"] == *candidate_ref
                }),
            "invalid_input",
            "继续意见须明确选择该方案。",
        )?;
        let sources = self.impact_document_status(&request)?.unwrap_or_default();
        ensure(
            !sources.is_empty() && sources.iter().all(|source| source["status"] == "current"),
            "revision_conflict",
            "剧本依据已变化或无法读取，请重新核对后继续制作。",
        )?;
        let candidate = self.task_candidate(candidate_ref)?;
        if let Some(scene) = output.get("script_scene") {
            ensure(
                self.impact_feedback_contains_scene(&request, &candidate, &feedback, scene)?,
                "hetu.invalid_source_ref",
                "剧本场次须对应所选方案和本条继续意见的原文范围。",
            )?;
        }
        let Some(mappings) = output["clip_mappings"].as_array() else {
            return ensure(
                output.get("script_scene").is_some(),
                "invalid_input",
                "关联剧本改动的成果须提供场次或镜头复用依据。",
            );
        };
        if let Some(clips) = feedback["reuse_clips"].as_array() {
            ensure(
                !mappings.is_empty() && mappings.iter().all(|mapping| {
                    let range = &mapping["source_range"];
                    clips.iter().any(|clip| {
                        clip["work_ref"] == output["work_ref"]
                            && clip["media_ref"] == mapping["source_media_ref"]
                            && range["start_tick"].as_u64().zip(clip["start_tick"].as_u64())
                                .is_some_and(|(start, selected)| start >= selected)
                            && range["end_tick"].as_u64().zip(clip["end_tick"].as_u64())
                                .is_some_and(|(end, selected)| end <= selected)
                    })
                }),
                "invalid_range",
                "关联本次返工的复用区间须位于继续意见所选片段内。",
            )?;
            return Ok(());
        }
        let mut matched = false;
        for clip in candidate["source_refs"].as_array().into_iter().flatten() {
            if clip["kind"] != "video_clip" || clip["work_ref"] != output["work_ref"] {
                continue;
            }
            let start = integer(clip, "start_tick")?;
            let end = integer(clip, "end_tick")?;
            for mapping in mappings {
                let range = &mapping["source_range"];
                matched |= clip["media_ref"] == mapping["source_media_ref"]
                    && integer(range, "start_tick")? >= start
                    && integer(range, "end_tick")? <= end;
            }
        }
        ensure(
            matched,
            "invalid_range",
            "至少一段来源须位于所选方案引用的固定片段内。",
        )
    }

    pub(super) fn validate_video_caption_tracks(&self, input: &Value) -> Result<()> {
        if let Some(tracks) = input["caption_tracks"].as_array() {
            let mut ids = std::collections::BTreeSet::new();
            for track in tracks {
                ensure(
                    ids.insert(text(track, "id")?) && !text(track, "label")?.trim().is_empty(),
                    "invalid_input",
                    "字幕轨标识不能重复，名称不能为空。",
                )?;
                let (caption, _) = self.fixed_asset(&input["work_ref"], &track["asset_ref"])?;
                ensure(
                    caption["kind"] == "caption" && caption["blob"]["media_type"] == "text/vtt",
                    "invalid_input",
                    "字幕轨需要固定WebVTT素材。",
                )?;
                if let Some(source) = track.get("source_object_ref") {
                    let (_, sha) = self.extension_object(
                        &input["work_ref"],
                        text(source, "owner_plugin_id")?,
                        text(source, "object_id")?,
                        Some(integer(source, "revision")?),
                    )?;
                    ensure(
                        source["sha256"] == sha,
                        "hetu.stale_evidence",
                        "字幕专业来源摘要不一致。",
                    )?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn save_video_media(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let episode =
            self.video_review_episode(&input["work_ref"], text(input, "video_episode_id")?)?;
        ensure(
            episode["episode"]["archived"] != true,
            "forbidden",
            "请先恢复已归档视频分集。",
        )?;
        let (asset, _) = self.fixed_asset(&input["work_ref"], &input["asset_ref"])?;
        ensure(
            asset["blob"]["media_type"]
                .as_str()
                .is_some_and(|s| s.starts_with("video/")),
            "invalid_input",
            "分集成果需要实际视频素材。",
        )?;
        ensure(
            !text(input, "title")?.trim().is_empty(),
            "invalid_input",
            "成果名称不能为空。",
        )?;
        if input["previous_media_ref"].is_object() {
            let (previous, _) =
                self.fixed_video_media(&input["work_ref"], &input["previous_media_ref"])?;
            ensure(
                previous["video_episode_id"] == input["video_episode_id"],
                "forbidden",
                "前版须属于同一视频分集。",
            )?;
        }
        if input.get("revision_source").is_some() {
            self.video_revision_source(input)?;
        }
        self.validate_video_caption_tracks(input)?;
        self.clip_mapping_sources(input, false)?;
        if let Some(scene) = input.get("script_scene") {
            if let Some((resolved, _)) = &self.resolved_proposal_source {
                ensure(resolved == scene, "hetu.integrity_failure", "方案场次与已核验的来源不一致。")?;
            } else {
                ensure(
                    self.can_access_video_script_scene()? && scene["work_ref"]["workspace_id"] == self.scope(),
                    "forbidden",
                    "登记剧本场次需要当前工作区的跨作品访问权限，或通过双端授权准备固定方案。",
                )?;
                self.fixed_media_script_scene(scene)?;
            }
        }
        self.check_video_impact_handoff(input)?;
        let mut record = json!({"schema_version":"1.0.0","workspace_id":self.scope(),"media_id":id("vmedia"),
            "revision":1,"previous_sha256":null,"created_at":now(),"updated_at":now(),"actor_ref":self.actor(),
            "timing_authority":"submitter_reported","adoption":"not_recorded"});
        for key in [
            "work_ref",
            "video_episode_id",
            "asset_ref",
            "title",
            "purpose",
            "stream_index",
            "time_base",
            "duration_ticks",
            "previous_media_ref",
        ] {
            record[key] = input[key].clone();
        }
        if let Some(tracks) = input.get("caption_tracks") {
            record["schema_version"] = json!("2.0.0");
            record["caption_tracks"] = tracks.clone();
        }
        if let Some(mappings) = input.get("clip_mappings") {
            record["schema_version"] = json!("2.1.0");
            record["clip_mappings"] = mappings.clone();
        }
        if let Some(handoff) = input.get("impact_handoff") {
            record["impact_handoff"] = handoff.clone();
        }
        if let Some(scene) = input.get("script_scene") {
            record["schema_version"] = json!("2.2.0");
            record["script_scene"] = scene.clone();
        }
        if let Some(source) = input.get("revision_source") {
            record["schema_version"] = json!("2.3.0");
            record["revision_source"] = source.clone();
        }
        self.stage_video_media_record(&record, changes)
    }

    pub(super) fn stage_video_media_record(&self, record: &Value, changes: &mut Changes) -> Result<Value> {
        let sha = self.stage_versioned_record(MEDIA, "media_id", record, changes)?;
        Ok(json!({"media":record,"sha256":sha,"media_ref":{"media_id":record["media_id"],"revision":record["revision"],"sha256":sha}}))
    }
    pub(super) fn get_video_media(&self, input: &Value) -> Result<Value> {
        self.video_media_view(input, false)
    }

    fn video_media_view(&self, input: &Value, for_delivery: bool) -> Result<Value> {
        let (mut record, sha) = self.fixed_video_media(&input["work_ref"], &input["media_ref"])?;
        if record.get("script_scene").is_some() && !self.can_access_video_script_scene()? {
            record.as_object_mut().unwrap().remove("script_scene");
        }
        let (mut asset, _) = self.fixed_asset(&input["work_ref"], &record["asset_ref"])?;
        // 原字节只通过受管分块或媒体服务提供，列表和renderer不消费存储路径。
        asset["blob"].as_object_mut().unwrap().remove("path");
        let decision=self.video_media_decision(&record,&input["media_ref"])?;
        let approval=if decision["state"] == "confirmed" {"confirmed"} else {"not_recorded"};
        let mut result = json!({"media":record,"sha256":sha,"media_ref":input["media_ref"],"asset":asset,
            "author_decision":decision,
            "verification":{"bytes":"verified","decoding":"not_checked","viewing":"not_checked","author_approval":approval}});
        if record.get("clip_mappings").is_some() {
            result["clip_mappings"] = json!(self.clip_mapping_sources(&record, for_delivery)?);
        }
        if record.get("revision_source").is_some() {
            result["revision_source"] = self.video_revision_source(&record)?;
        }
        Ok(result)
    }
    fn video_revision_source(&self, media: &Value) -> Result<Value> {
        let source = &media["revision_source"];
        let (previous, _) = self.fixed_video_media(&media["work_ref"], &media["previous_media_ref"])?;
        let fixed = self.fixed_video_feedback(&media["work_ref"], &source["feedback_ref"])?;
        let feedback = &fixed["feedback"];
        ensure(
            previous["video_episode_id"] == media["video_episode_id"] &&
                feedback["media_ref"] == media["previous_media_ref"],
            "forbidden",
            "返工意见须指向本集所选前版。",
        )?;
        if let Some(range) = source.get("output_range") {
            check_clip_range(range, integer(media, "duration_ticks")?)?;
        }
        Ok(json!({
            "feedback_ref":source["feedback_ref"],"source_media_ref":feedback["media_ref"],
            "source_title":previous["title"],"comment":feedback["comment"],
            "source_range":feedback["range"],"source_time_base":feedback["time_base"],
            "output_range":source["output_range"],"output_time_base":media["time_base"]
        }))
    }
    fn video_review_page(
        &self,
        input: &Value,
        records: Vec<Value>,
        identity: Value,
    ) -> Result<Value> {
        let fingerprint = digest(bytes(&json!({"identity":identity,"records":records}))?);
        let start = if let Some(cursor) = input["cursor"].as_str() {
            let (sha, offset) = cursor
                .split_once(':')
                .ok_or_else(|| Error::new("invalid_input", "分页引用无效。"))?;
            ensure(
                sha == fingerprint,
                "hetu.stale_evidence",
                "成果或意见目录已有变化，请重新读取。",
            )?;
            offset
                .parse::<usize>()
                .map_err(|_| Error::new("invalid_input", "分页位置无效。"))?
        } else {
            0
        };
        ensure(start <= records.len(), "invalid_input", "分页超出范围。")?;
        let end = start
            .saturating_add(input["limit"].as_u64().unwrap_or(25) as usize)
            .min(records.len());
        Ok(
            json!({"items":records[start..end],"total":records.len(),"catalog_sha256":fingerprint,
            "next_cursor":(end<records.len()).then(||format!("{fingerprint}:{end}"))}),
        )
    }
    pub(super) fn list_video_media(&self, input: &Value) -> Result<Value> {
        self.video_review_work(&input["work_ref"])?;
        if let Some(reference) = input.get("feedback_ref") {
            self.fixed_video_feedback(&input["work_ref"], reference)?;
        }
        if let Some(episode)=input["video_episode_id"].as_str(){self.video_review_episode(&input["work_ref"],episode)?;}
        let ids = self.record_ids(MEDIA, "vmedia")?;
        ensure(
            ids.len() <= 10000,
            "hetu.budget_exceeded",
            "视频成果目录超过单次扫描预算。",
        )?;
        let mut records = Vec::new();
        let query=input["query"].as_str().unwrap_or("").trim().to_lowercase();
        let mut active_episodes=BTreeMap::new();
        let show_script_scene = self.can_access_video_script_scene()?;
        for id in ids {
            let (mut record, sha, _) = self.versioned_record(MEDIA, &id, "media_id", None)?;
            if record["work_ref"] == input["work_ref"]
                && input.get("video_episode_id").is_none_or(|episode|record["video_episode_id"]==*episode)
                && record["title"].as_str().unwrap_or("").to_lowercase().contains(&query)
                && input.get("feedback_ref").is_none_or(|reference|
                    record["revision_source"]["feedback_ref"] == *reference)
            {
                if input.get("video_episode_id").is_none(){
                    let episode=text(&record,"video_episode_id")?;
                    let active=if let Some(active)=active_episodes.get(episode){*active}else{
                        let active=self.video_review_episode(&input["work_ref"],episode)?["episode"]["archived"]!=true;
                        active_episodes.insert(episode.to_owned(),active);active
                    };
                    if !active{continue;}
                }
                if !show_script_scene {
                    record.as_object_mut().unwrap().remove("script_scene");
                }
                records.push(json!({"media_ref":{"media_id":id,"revision":record["revision"],"sha256":sha},"media":record}));
            }
        }
        records.sort_by(|a, b| {
            a["media"]["created_at"]
                .as_str()
                .cmp(&b["media"]["created_at"].as_str())
                .then_with(|| {
                    a["media"]["media_id"]
                        .as_str()
                        .cmp(&b["media"]["media_id"].as_str())
                })
        });
        let mut identity=json!({"work_ref":input["work_ref"],"episode":input["video_episode_id"]});
        if input.get("query").is_some(){identity["query"]=json!(query);}
        if let Some(reference) = input.get("feedback_ref") {
            identity["feedback_ref"] = reference.clone();
        }
        self.video_review_page(
            input,
            records,
            identity,
        )
    }
    pub(super) fn save_video_feedback(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (media, _) = self.fixed_video_media(&input["work_ref"], &input["media_ref"])?;
        ensure(
            !text(input, "comment")?.trim().is_empty(),
            "invalid_input",
            "意见不能为空。",
        )?;
        if input["range"].is_object() {
            let start = integer(&input["range"], "start_tick")?;
            let end = integer(&input["range"], "end_tick")?;
            ensure(
                start < end && end <= integer(&media, "duration_ticks")?,
                "invalid_range",
                "意见区间超出固定媒体时长。",
            )?;
        }
        let record = json!({"schema_version":"1.0.0","workspace_id":self.scope(),"feedback_id":id("vfeedback"),
            "revision":1,"previous_sha256":null,"work_ref":input["work_ref"],"media_ref":input["media_ref"],
            "stream_index":media["stream_index"],"time_base":media["time_base"],"range":input["range"],"comment":input["comment"],
            "created_at":now(),"updated_at":now(),"actor_ref":self.actor(),"effect":"feedback_only"});
        let sha = self.stage_versioned_record(FEEDBACK, "feedback_id", &record, changes)?;
        Ok(json!({"feedback":record,"sha256":sha}))
    }
    pub(super) fn fixed_video_feedback(&self, work: &Value, reference: &Value) -> Result<Value> {
        self.video_review_work(work)?;
        let id = checked_id(text(reference, "feedback_id")?, "vfeedback")?;
        let (record, sha, _) = self.versioned_record(
            FEEDBACK, &id, "feedback_id", Some(integer(reference, "revision")?),
        )?;
        ensure(record["work_ref"] == *work, "forbidden", "意见不属于当前视频作品。")?;
        ensure(reference["sha256"] == sha, "hetu.stale_evidence", "固定意见摘要不一致。")?;
        Ok(json!({"feedback":record,"sha256":sha}))
    }

    pub(super) fn list_video_feedback(&self, input: &Value) -> Result<Value> {
        self.fixed_video_media(&input["work_ref"], &input["media_ref"])?;
        if let Some(reference) = input.get("feedback_ref") {
            let fixed = self.fixed_video_feedback(&input["work_ref"], reference)?;
            ensure(fixed["feedback"]["media_ref"] == input["media_ref"], "forbidden", "意见不属于所选视频版本。")?;
            return self.video_review_page(input, vec![fixed], json!({
                "work_ref":input["work_ref"],"media_ref":input["media_ref"],"feedback_ref":reference
            }));
        }
        let ids = self.record_ids(FEEDBACK, "vfeedback")?;
        ensure(
            ids.len() <= 10000,
            "hetu.budget_exceeded",
            "视频意见目录超过单次扫描预算。",
        )?;
        let mut records = Vec::new();
        for id in ids {
            let (record, sha, _) = self.versioned_record(FEEDBACK, &id, "feedback_id", None)?;
            if record["work_ref"] == input["work_ref"] && record["media_ref"] == input["media_ref"]
            {
                records.push(json!({"feedback":record,"sha256":sha}));
            }
        }
        records.sort_by(|a, b| {
            a["feedback"]["created_at"]
                .as_str()
                .cmp(&b["feedback"]["created_at"].as_str())
                .then_with(|| {
                    a["feedback"]["feedback_id"]
                        .as_str()
                        .cmp(&b["feedback"]["feedback_id"].as_str())
                })
        });
        self.video_review_page(
            input,
            records,
            json!({"work_ref":input["work_ref"],"media_ref":input["media_ref"]}),
        )
    }
    pub(super) fn preview_video_delivery(&self, input: &Value) -> Result<Value> {
        self.video_review_work(&input["work_ref"])?;
        let mut items = Vec::new();
        for reference in input["media_refs"].as_array().unwrap() {
            let view = self.video_media_view(
                &json!({"work_ref":input["work_ref"],"media_ref":reference}), true,
            )?;
            let asset = &view["asset"];
            ensure(
                self.asset_delivery_metadata(
                    &json!({"asset_id":asset["asset_id"],"revision":asset["revision"]}),
                )?["delivery_eligible"]
                    == true,
                "forbidden",
                "素材权利未允许交付，请核对权利声明。",
            )?;
            let mut captions = Vec::new();
            if let Some(tracks) = view["media"]["caption_tracks"].as_array() {
                for track in tracks {
                    let (caption, _) = self.fixed_asset(&input["work_ref"], &track["asset_ref"])?;
                    let current = self.asset_delivery_metadata(
                        &json!({"asset_id":caption["asset_id"],"revision":caption["revision"]}),
                    )?;
                    ensure(
                        current["delivery_eligible"] == true,
                        "forbidden",
                        "字幕权利未允许交付，请核对权利声明。",
                    )?;
                    let mut blob = caption["blob"].clone();
                    blob.as_object_mut().unwrap().remove("path");
                    captions.push(json!({"track":track,"blob":blob,"filename":caption["original_filename"],"read_action":"hetu.assets.read_blob"}));
                }
            }
            let mut item = json!({"media_ref":reference,"title":view["media"]["title"],"purpose":view["media"]["purpose"],
                "asset_ref":view["media"]["asset_ref"],"blob":asset["blob"],"filename":asset["original_filename"],
                "caption_files":captions,"author_decision":view["author_decision"],"read_action":"hetu.assets.read_blob"});
            if let Some(mappings) = view.get("clip_mappings") {
                item["clip_mappings"] = mappings.clone();
            }
            if let Some(handoff) = view["media"].get("impact_handoff") {
                item["impact_handoff"] = handoff.clone();
                if let Some(scene) = view["media"].get("script_scene") {
                    item["script_scene"] = scene.clone();
                }
            }
            if let Some(source) = view.get("revision_source") {
                item["revision_source"] = source.clone();
            }
            items.push(item);
        }
        let approval=if items.iter().all(|item|item["author_decision"]["state"] == "confirmed") {"confirmed"} else {"not_recorded"};
        Ok(
            json!({"work_ref":input["work_ref"],"manifest_sha256":digest(serde_json::to_vec(&items)?),"items":items,
            "profile":"fixed_media_files","professional_project":"not_included","author_approval":approval}),
        )
    }
    pub(super) fn read_asset_blob(&self, input: &Value) -> Result<Value> {
        self.work_record(&input["work_ref"], None)?;
        let metadata=self.asset_delivery_metadata(&json!({"asset_id":input["asset_ref"]["asset_id"],"revision":input["asset_ref"]["revision"]}))?;
        let asset = metadata["asset"].clone();
        let sha = text(&metadata, "sha256")?;
        ensure(
            asset["work_ref"] == input["work_ref"] && input["asset_ref"]["sha256"] == sha,
            "forbidden",
            "固定素材不属于当前作品或摘要不符。",
        )?;
        let file = self.store.managed_media(text(&asset["blob"], "path")?)?;
        let mut reader = AssetMedia::open(file, &asset["blob"], input["asset_ref"].clone())?;
        let mut chunk = reader.read(integer(input, "offset")?, integer(input, "length")?)?;
        let next = integer(&chunk, "offset")? + integer(&chunk, "size_bytes")?;
        chunk["asset_ref"] =
            json!({"asset_id":asset["asset_id"],"revision":asset["revision"],"sha256":sha});
        chunk["blob_sha256"] = asset["blob"]["sha256"].clone();
        chunk["total_bytes"] = asset["blob"]["size_bytes"].clone();
        chunk["next_offset"] = if next < integer(&asset["blob"], "size_bytes")? {
            json!(next)
        } else {
            Value::Null
        };
        Ok(chunk)
    }
}
