//! 整组变更修订固定视频成果，原素材和作者决定可沿历史回读。
use super::*;

const TIMING_FIELDS: [&str; 3] = ["stream_index", "time_base", "duration_ticks"];
const EDITABLE_FIELDS: [&str; 8] = [
    "title", "caption_tracks", "clip_mappings", "asset_ref",
    "stream_index", "time_base", "duration_ticks", "revision_source",
];

pub(super) struct PendingMediaChange {
    before: Value,
    current_sha: String,
    next: Value,
    episode_ref: Value,
}

fn media_reference(record: &Value, sha: &str) -> Value {
    json!({"media_id":record["media_id"],"revision":record["revision"],"sha256":sha})
}

fn timing_summary(record: &Value) -> Value {
    json!({
        "stream_index":record["stream_index"],"time_base":record["time_base"],
        "duration_ticks":record["duration_ticks"],
        "feedback_linked":record["revision_source"].is_object(),
        "feedback_output_range":record["revision_source"]["output_range"]
    })
}

fn replace_timing(before: &Value, next: &mut Value, timing: &Value) -> Result<()> {
    for field in TIMING_FIELDS {
        next[field] = timing[field].clone();
    }
    if let Some(range) = timing.get("feedback_output_range") {
        ensure(
            before["revision_source"].is_object(),
            "invalid_input",
            "当前视频成果没有返工意见可重新定位。",
        )?;
        if range.is_null() {
            next["revision_source"].as_object_mut().unwrap().remove("output_range");
        } else {
            next["revision_source"]["output_range"] = range.clone();
        }
    } else {
        ensure(
            before["revision_source"].get("output_range").is_none(),
            "invalid_input",
            "请明确返工意见在新视频中的区间，或标记为未定位。",
        )?;
    }
    Ok(())
}

impl Kernel {
    fn pending_media_revision(
        &self,
        work: &Value,
        reference: &Value,
        patch: &Value,
        directory: Option<&episode_directory::PendingEpisodeDirectory>,
    ) -> Result<PendingMediaChange> {
        let current = self.current_video_media_reference(work, text(reference, "media_id")?)?;
        ensure(current == *reference, "revision_conflict", "视频成果已有新修订，请重新比较。")?;
        let (before, current_sha) = self.fixed_video_media(work, reference)?;
        let episode_id = text(&before, "video_episode_id")?;
        let episode = self.video_review_episode(work, episode_id)?;
        let changing_episode = directory.and_then(|directory| directory.updates.iter()
            .find(|update| update["episode_id"] == episode_id));
        ensure(
            episode["episode"]["archived"] != true
                && changing_episode.is_none_or(|row| row["input"]["archived"] == false),
            "forbidden",
            "视频成果必须属于整组变更后仍活动的分集。",
        )?;
        let mut next = before.clone();
        for field in EDITABLE_FIELDS {
            if let Some(value) = patch.get(field) {
                if value.is_null() {
                    next.as_object_mut().unwrap().remove(field);
                } else {
                    next[field] = value.clone();
                }
            }
        }
        if let Some(replacement) = patch.get("replacement_asset_ref") {
            next["asset_ref"] = replacement.clone();
        }
        if let Some(timing) = patch.get("replacement_timing") {
            replace_timing(&before, &mut next, timing)?;
        }
        ensure(!text(&next, "title")?.trim().is_empty(), "invalid_input", "成果名称不能为空。")?;
        ensure(before != next, "invalid_input", "请选择实际需要调整的视频成果。")?;
        let (asset, _) = self.fixed_asset(work, &next["asset_ref"])?;
        ensure(
            text(&asset["blob"], "media_type")?.starts_with("video/"),
            "invalid_input",
            "视频成果需要固定的视频素材。",
        )?;
        if patch.get("replacement_asset_ref").is_some() {
            let sources = asset["derivation"]["asset_refs"].as_array();
            ensure(
                next["asset_ref"] != before["asset_ref"]
                    && sources.is_some_and(|refs| refs.contains(&before["asset_ref"])),
                "invalid_input",
                "新视频素材须直接派生自本次替换的原素材。",
            )?;
            self.check_current_derivation_sources(&asset)?;
            if patch.get("replacement_timing").is_some() {
                let sources = sources.unwrap();
                for mapping in next["clip_mappings"].as_array().unwrap() {
                    let (source, _) = self.fixed_video_media(work, &mapping["source_media_ref"])?;
                    ensure(
                        sources.contains(&source["asset_ref"]),
                        "hetu.invalid_source_ref",
                        "镜头映射的素材须出现在派生文件的固定来源中。",
                    )?;
                }
            }
        }
        if let Some(range) = next["revision_source"].get("output_range") {
            video_review::check_clip_range(range, integer(&next, "duration_ticks")?)?;
        }
        self.validate_video_caption_tracks(&next)?;
        self.clip_mapping_sources(&next, false)?;
        if before["clip_mappings"] != next["clip_mappings"] {
            self.check_video_impact_handoff(&next)?;
        }
        let episode_ref = json!({"video_episode_id":episode_id,
            "revision":episode["episode"]["revision"],"sha256":episode["sha256"]});
        Ok(PendingMediaChange {before, current_sha, next, episode_ref})
    }

    fn describe_work_media(&self, media: &Value, reference: Option<&Value>) -> Result<Value> {
        let mut review = json!({
            "title":media["title"],"media_ref":reference,"asset_ref":media["asset_ref"],
            "caption_tracks":media.get("caption_tracks").cloned().unwrap_or(json!([])),
            "clip_mappings":self.clip_mapping_sources(media, false)?
        });
        let (asset, _, _) = self.read_media_record(
            "asset", text(&media["asset_ref"], "asset_id")?, Some(integer(&media["asset_ref"], "revision")?),
        )?;
        if let Some(derivation) = asset.get("derivation") {
            review["derivation"] = derivation.clone();
        }
        Ok(review)
    }

    fn describe_media_change(
        &self,
        before: &Value,
        before_ref: &Value,
        after: &Value,
        after_ref: Option<&Value>,
    ) -> Result<(Value, Value)> {
        let mut left = self.describe_work_media(before, Some(before_ref))?;
        let mut right = self.describe_work_media(after, after_ref)?;
        let before_timing = timing_summary(before);
        let after_timing = timing_summary(after);
        if before_timing != after_timing {
            left["timing"] = before_timing;
            right["timing"] = after_timing;
        }
        Ok((left, right))
    }

    pub(super) fn pending_work_media_changes(
        &self,
        work: &Value,
        requests: &[Value],
        directory: Option<&episode_directory::PendingEpisodeDirectory>,
    ) -> Result<(Vec<PendingMediaChange>, Vec<Value>)> {
        let mut unique = BTreeSet::new();
        let mut pending = Vec::new();
        let mut review = Vec::new();
        for request in requests {
            let reference = &request["media_ref"];
            ensure(
                unique.insert(text(reference, "media_id")?),
                "invalid_input", "同一视频成果每组只可修改一次。",
            )?;
            let mut patch = request.clone();
            for field in ["caption_tracks", "clip_mappings"] {
                if request[field].as_array().is_some_and(Vec::is_empty) {
                    patch[field] = Value::Null;
                }
            }
            let item = self.pending_media_revision(work, reference, &patch, directory)?;
            let (episode, _, _) = self.read_video_episode(text(&item.episode_ref, "video_episode_id")?, None)?;
            let (before, after) = self.describe_media_change(&item.before, reference, &item.next, None)?;
            review.push(json!({
                "episode_title":episode["title"],"episode_ref":item.episode_ref,
                "before":before,"after":after
            }));
            pending.push(item);
        }
        Ok((pending, review))
    }

    pub(super) fn stage_work_media_changes(
        &self, pending: Vec<PendingMediaChange>, changes: &mut Changes,
    ) -> Result<Vec<Value>> {
        pending.into_iter().map(|mut item| {
            let before = media_reference(&item.before, &item.current_sha);
            self.advance_record(&mut item.next, &item.current_sha)?;
            item.next["schema_version"] = json!("2.4.0");
            let saved = self.stage_video_media_record(&item.next, changes)?;
            Ok(json!({"before":before,"after":saved["media_ref"],"episode_ref":item.episode_ref}))
        }).collect()
    }

    pub(super) fn review_work_media_changes(&self, work: &Value, entries: &[Value]) -> Result<Value> {
        let rows = entries.iter().map(|row| {
            let (before, _) = self.fixed_video_media(work, &row["before"])?;
            let (after, _) = self.fixed_video_media(work, &row["after"])?;
            let reference = &row["episode_ref"];
            let id = text(reference, "video_episode_id")?;
            let (episode, sha, _) = self.read_video_episode(id, Some(integer(reference, "revision")?))?;
            ensure(
                episode["video_project_id"] == work["object_id"] && reference["sha256"] == sha
                    && before["video_episode_id"] == id && after["video_episode_id"] == id,
                "hetu.integrity_failure", "历史媒体与分集依据不符。",
            )?;
            let (before, after) =
                self.describe_media_change(&before, &row["before"], &after, Some(&row["after"]))?;
            Ok(json!({"episode_title":episode["title"],"before":before,"after":after}))
        }).collect::<Result<Vec<_>>>()?;
        Ok(json!(rows))
    }

    pub(super) fn restore_work_media_changes(
        &self,
        work: &Value,
        entries: &[Value],
        directory: Option<&episode_directory::PendingEpisodeDirectory>,
    ) -> Result<Vec<PendingMediaChange>> {
        entries.iter().map(|row| {
            let (previous, previous_sha) = self.fixed_video_media(work, &row["before"])?;
            let (after, _) = self.fixed_video_media(work, &row["after"])?;
            ensure(
                previous["media_id"] == after["media_id"] && after["previous_sha256"] == previous_sha,
                "hetu.integrity_failure", "视频成果的前后修订无法对应。",
            )?;
            let patch = Value::Object(EDITABLE_FIELDS.into_iter()
                .map(|field| (field.to_owned(), previous[field].clone())).collect());
            self.pending_media_revision(work, &row["after"], &patch, directory)
        }).collect()
    }
}
