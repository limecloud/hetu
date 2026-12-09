//! 按登记的复用区间反查固定源片、剧本及原著。
use super::*;
use crate::application::video_review::check_clip_range;

impl Kernel {
    pub(super) fn work_impact_from_media(
        &self,
        work: &Value,
        path: &Value,
        visits: &mut usize,
    ) -> Result<Value> {
        let origin = &path["media_origin"];
        let production = origin["production_link_id"].as_str()
            .map(|id| self.impact_link_in_direction(work, id, "production", true))
            .transpose()?;
        let production_archived = production.as_ref().is_some_and(|link| link["archived"] == true);
        let drama = production.as_ref().map(|link| &link["source_ref"]["work_ref"]);
        let adaptation = match (drama, path["adaptation_link_id"].as_str()) {
            (Some(drama), Some(id)) => Some(self.impact_link_in_direction(drama, id, "adaptation", true)?),
            _ => None,
        };
        let mut scripts = BTreeMap::new();
        let (media, _) = self.fixed_video_media(work, &origin["media_ref"])?;
        let duration = integer(&media, "duration_ticks")?;
        let whole = json!({"start_tick":0,"end_tick":duration});
        let range = origin.get("range").unwrap_or(&whole);
        check_clip_range(range, duration)?;
        let video = MediaOriginSearch {
            kernel: self,
            video: work,
            drama: drama.filter(|_| !production_archived),
            production_archived,
            adaptation: adaptation.as_ref().filter(|link| link["archived"] == false),
            visits,
            scripts: &mut scripts,
        }.trace(&origin["media_ref"], &media, range, 0)?;
        let current = self.current_video_media_reference(work, text(&media, "media_id")?)?;
        let status = if production_archived { "archived" } else { text(&video, "status")? };
        let scripts: Vec<_> = scripts.into_values().collect();
        let mut row = json!({
            "direction":"upstream","status":status,
            "source":{"title":media["title"],"media_origin":true,"current_media_ref":current},
            "media":[video],"scripts":scripts,"plugin_objects":[]
        });
        if let Some(drama) = drama.filter(|_| !production_archived)
            && (path.get("script_plugins").is_some() || path["discover_plugin_objects"] == true)
        {
            let scenes = scripts.iter()
                .flat_map(|script| script["scenes"].as_array().into_iter().flatten())
                .collect::<Vec<_>>();
            let owner = self.impact_owner(drama)?;
            let (plugins, scope) = owner.impact_script_plugins(drama, path, &scenes)?;
            row["plugin_objects"] = json!(plugins);
            row["plugin_scope"] = json!({"script":scope});
        }
        if let Some(link) = production {
            row["production"] = link;
        }
        if let Some(link) = adaptation {
            row["adaptation"] = link;
        }
        Ok(row)
    }
}

struct MediaOriginSearch<'a> {
    kernel: &'a Kernel,
    video: &'a Value,
    drama: Option<&'a Value>,
    production_archived: bool,
    adaptation: Option<&'a Value>,
    visits: &'a mut usize,
    scripts: &'a mut BTreeMap<String, Value>,
}

impl MediaOriginSearch<'_> {
    fn trace(&mut self, reference: &Value, media: &Value, range: &Value, depth: usize) -> Result<Value> {
        *self.visits += 1;
        ensure(*self.visits <= MAX_MEDIA_VISITS && depth <= MAX_MEDIA_DEPTH,
            "hetu.budget_exceeded", "媒体复用链超过核验预算，请缩小起点区间。")?;
        self.kernel.fixed_asset(self.video, &media["asset_ref"])?;
        let mut intervals = Vec::new();
        let mut clips = Vec::new();
        let start = integer(range, "start_tick")?;
        let end = integer(range, "end_tick")?;
        for mut mapping in self.kernel.clip_mapping_sources(media, false)? {
            if !overlaps(&mapping["output_range"], range) {
                continue;
            }
            let overlap_start = start.max(integer(&mapping["output_range"], "start_tick")?);
            let overlap_end = end.min(integer(&mapping["output_range"], "end_tick")?);
            let origin = &mapping["source_media_ref"];
            let (source, _) = self.kernel.fixed_video_media(self.video, origin)?;
            let prior = self.trace(origin, &source, &mapping["source_range"], depth + 1)?;
            if prior["status"] == "registered" {
                intervals.push((overlap_start, overlap_end));
            }
            mapping["query_overlap"] = json!({"start_tick":overlap_start,"end_tick":overlap_end});
            mapping["source_clips"] = prior["clips"].clone();
            mapping["source_untraced_ranges"] = prior["untraced_ranges"].clone();
            mapping["coverage"] = prior["status"].clone();
            for field in ["scene_status", "scene_ref"] {
                if let Some(value) = prior.get(field) { mapping[field] = value.clone(); }
            }
            clips.push(mapping);
        }
        let (scene, scene_status) = match (media.get("script_scene"), self.drama) {
            (Some(source), Some(drama)) if source["work_ref"] == *drama =>
                (Some(self.scene(drama, source)?), Some("registered")),
            (Some(_), Some(_)) => (None, Some("other_script")),
            (Some(_), None) if self.production_archived => (None, Some("archived")),
            _ => (None, None),
        };
        let gaps = if scene.is_some() {
            Vec::new()
        } else {
            media_gaps(intervals, start, end)
        };
        let status = if gaps.is_empty() {
            "registered"
        } else if clips.iter().any(|clip| clip["coverage"] == "registered" || clip["coverage"] == "partially_registered") {
            "partially_registered"
        } else {
            scene_status.unwrap_or("no_mapping")
        };
        let mut result = json!({"media_ref":reference,"title":media["title"],"asset_ref":media["asset_ref"],
            "time_base":media["time_base"],"duration_ticks":media["duration_ticks"],"range":range,
            "status":status,"clips":clips,"untraced_ranges":gaps});
        if let Some(scene) = scene { result["scene_ref"] = scene; }
        if let Some(value) = scene_status { result["scene_status"] = json!(value); }
        Ok(result)
    }

    fn scene(&mut self, drama: &Value, source: &Value) -> Result<Value> {
        let key = source.to_string();
        let reference = &source["document_ref"];
        let range = &source["range"];
        let selector = json!({"document_ref":reference,"range":range});
        if self.scripts.contains_key(&key) {
            return Ok(selector);
        }
        let owner = self.kernel.impact_owner(drama)?;
        let fixed = owner.fixed_media_script_scene(source)?;
        let id = text(reference, "document_id")?;
        let current = owner.document_content(id, None)?;
        let project = owner.work_record(drama, None)?;
        let number = project["episode_refs"].as_array().unwrap().iter()
            .position(|episode| *episode == current["document"]["drama_episode_id"]);
        let mut scene = json!({"document_ref":reference,"range":range,"heading":fixed["heading"],
            "episode_number":number.map(|index| index + 1),"scene_number":fixed["scene_number"]});
        let mut script = json!({"title":current["document"]["title"],"status":"registered",
            "current_ref":document_moves::reference(&current),"script_changed":document_moves::reference(&current) != *reference});
        if let Some(adaptation) = self.adaptation {
            script["status"] = json!(self.novel_sources(owner, adaptation, &current, &fixed, &mut scene)?);
        }
        script["scenes"] = json!([scene]);
        self.scripts.insert(key, script);
        Ok(selector)
    }

    fn novel_sources(
        &self,
        drama_owner: &Kernel,
        adaptation: &Value,
        current: &Value,
        fixed: &Value,
        scene: &mut Value,
    ) -> Result<&'static str> {
        let novel = &adaptation["source_ref"]["work_ref"];
        let novel_owner = self.kernel.impact_owner(novel)?;
        let mut sources = Vec::new();
        let mut scene_moved = false;
        for mapping in adaptation["passage_mappings"].as_array().into_iter().flatten() {
            let target = &mapping["scene"];
            if target["document_ref"]["document_id"] != scene["document_ref"]["document_id"] {
                continue;
            }
            if target["document_ref"] != scene["document_ref"] || target["range"] != scene["range"] {
                scene_moved |= target["document_ref"]["revision_id"] != scene["document_ref"]["revision_id"];
                continue;
            }
            let span = &mapping["source"];
            let reference = &span["document_ref"];
            let chapter = novel_owner.historical_change_document(novel, reference)?;
            let start = integer(&span["range"], "byte_start")?;
            let end = integer(&span["range"], "byte_end")?;
            let quote = text(&chapter, "content")?.get(start as usize..end as usize)
                .ok_or_else(|| Error::new("hetu.integrity_failure", "固定原句区间与原稿不一致。"))?;
            let mut limit = quote.len().min(1024);
            while !quote.is_char_boundary(limit) { limit -= 1; }
            sources.push(json!({"title":chapter["document"]["title"],"document_ref":reference,
                "byte_start":start,"byte_end":end,"quote":&quote[..limit],"quote_truncated":limit != quote.len(),
                "current_revision_id":chapter["document"]["current_revision_id"],
                "stale":chapter["document"]["current_revision_id"] != reference["revision_id"]}));
        }
        let origin = &current["document"]["structure_origin"];
        let same_workspace = drama_owner.scope() == novel_owner.scope();
        if !same_workspace || origin.is_null()
            || (!sources.is_empty() && origin["revision_id"] != scene["document_ref"]["revision_id"])
        {
            if !sources.is_empty() {
                scene["novel_sources"] = json!(sources);
                return Ok("registered");
            }
            return Ok(if scene_moved {
                "script_revision_changed"
            } else if !same_workspace {
                "no_matching_novel_source"
            } else {
                "no_mapping"
            });
        }
        let script = text(&current["document"], "document_id")?;
        let (mapping, skeleton, _) = drama_owner.fixed_script_mapping(script, current)?;
        if mapping["revision_id"] != scene["document_ref"]["revision_id"] {
            return Ok("script_revision_changed");
        }
        let heading = &fixed["heading_range"]["byte_start"];
        let entry = mapping["scenes"].as_array().unwrap().iter().find(|item| item["byte_start"] == *heading)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "固定场次缺少骨架映射。"))?;
        let entry_id = text(entry, "scene_id")?;
        let original = skeleton.episodes.iter().flat_map(|episode| &episode.scenes)
            .find(|item| item.scene_id == entry_id)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "固定骨架缺少已映射场次。"))?;
        scene["scene_id"] = entry["scene_id"].clone();
        scene["skeleton_ref"] = mapping["skeleton_ref"].clone();
        let mut outside = 0;
        for source in &original.source_refs {
            let record = novel_owner.document(&source.document_id)?;
            if novel_owner.document_work_ref(&record)?.as_ref() != Some(novel) {
                outside += 1;
                continue;
            }
            let version = skeleton.source_revisions.iter().find(|version|
                version.document_id == source.document_id && version.revision_id == source.revision_id)
                .ok_or_else(|| Error::new("hetu.integrity_failure", "骨架没有固定原文修订。"))?;
            let reference = json!({"document_id":source.document_id,"revision_id":source.revision_id,"sha256":version.sha256});
            let fixed = novel_owner.historical_change_document(novel, &reference)?;
            ensure(text(&fixed, "content")?.get(source.byte_start..source.byte_end) == Some(source.quote.as_str()),
                "hetu.integrity_failure", "骨架登记的原句与固定修订不符。")?;
            if sources.iter().any(|known| known["document_ref"] == reference
                && known["byte_start"] == source.byte_start && known["byte_end"] == source.byte_end)
            {
                continue;
            }
            ensure(sources.len() < MAX_DIRECTORY_CHECKS,
                "hetu.budget_exceeded", "同场次关联的原文过多，请缩小核对范围。")?;
            let mut end = source.quote.len().min(1024);
            while !source.quote.is_char_boundary(end) { end -= 1; }
            sources.push(json!({"title":fixed["document"]["title"],"document_ref":reference,
                "byte_start":source.byte_start,"byte_end":source.byte_end,"quote":&source.quote[..end],
                "quote_truncated":end != source.quote.len(),"current_revision_id":record["current_revision_id"],
                "stale":record["current_revision_id"] != source.revision_id}));
        }
        scene["novel_sources"] = json!(sources);
        scene["outside_novel_source_count"] = json!(outside);
        Ok(if sources.is_empty() && scene_moved { "script_revision_changed" }
            else if sources.is_empty() { "no_matching_novel_source" }
            else if outside > 0 { "partially_registered" } else { "registered" })
    }
}
