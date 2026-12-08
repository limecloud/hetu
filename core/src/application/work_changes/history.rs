//! 历史审阅读取整组记录指向的原修订，正文单侧按 UTF-8 字节分页。
use super::*;

impl Kernel {
    pub(super) fn historical_change_document(
        &self,
        work: &Value,
        reference: &Value,
    ) -> Result<Value> {
        let value = self.document_content(
            text(reference, "document_id")?,
            Some(text(reference, "revision_id")?),
        )?;
        ensure(
            self.document_work_ref(&value["document"])?.as_ref() == Some(work)
                && value["document"]["draft_source_id"].is_null(),
            "forbidden",
            "历史文稿不属于当前作品。",
        )?;
        ensure(
            document_moves::reference(&value) == *reference,
            "hetu.integrity_failure",
            "历史文稿摘要与原记录不符。",
        )?;
        Ok(value)
    }

    pub(in crate::application) fn work_change_proposal_source(
        &self,
        proposal: &Value,
        source: &Value,
    ) -> Result<Value> {
        let fixed = &proposal["fixed"];
        let input = match fixed["action"].as_str() {
            Some("hetu.work_changes.apply" | "hetu.work_changes.restore") => &fixed["input"],
            Some("hetu.work_changes.methods.record_use")
                if fixed["input"]["professional"]["change_input"].is_object() =>
            {
                self.require_method_use_access(Self::method_use_related_works(fixed)?)?;
                &fixed["input"]["professional"]["change_input"]
            }
            _ => return Err(Error::new("invalid_input", "请选择作品变更管理方案。")),
        };
        if let Some(selector) = source.get("plugin_change") {
            let comparison = self.read_work_change_plugin_comparison(
                &input["work_ref"],
                &fixed["work_change_review"]["plugin_changes"],
                selector,
                false,
            )?;
            return Ok(json!({
                "proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["sha256"],
                "work_ref":input["work_ref"],"comparison":comparison
            }));
        }
        if ["impact_scene", "impact_media", "impact_plugin"].iter().any(|key| source.get(*key).is_some()) {
            ensure(
                self.can_read_fixed_impact(&fixed["work_change_review"]["impact"])?,
                "forbidden",
                "读取影响证据需要覆盖固定关联终点的作品授权。",
            )?;
        }
        if let Some(selector) = source.get("impact_scene") {
            return self.work_change_proposal_scene(proposal, source, selector);
        }
        if let Some(selector) = source.get("impact_media") {
            return self.work_change_proposal_media(proposal, selector);
        }
        if let Some(selector) = source.get("impact_plugin") {
            return self.work_change_proposal_plugin(proposal, selector);
        }
        let document = input["documents"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|document| document["document_ref"]["document_id"] == source["document_id"])
            .ok_or_else(|| Error::new("not_found", "文稿未纳入本次改动。"))?;
        let patch = document["patches"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|patch| patch["byte_start"] == source["byte_start"])
            .ok_or_else(|| Error::new("not_found", "本次改动未包含该原文位置。"))?;
        let reference = &document["document_ref"];
        let saved = self.historical_change_document(&input["work_ref"], reference)?;
        let content = text(&saved, "content")?;
        let quote = creative_tasks::check_span(content, patch)?;
        let start = integer(patch, "byte_start")? as usize;
        let end = start + quote.len();
        let mut context_start = start.saturating_sub(384);
        while !content.is_char_boundary(context_start) {
            context_start += 1;
        }
        let mut context_end = content.len().min(end + 384);
        while !content.is_char_boundary(context_end) {
            context_end -= 1;
        }
        Ok(json!({
            "proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["sha256"],
            "work_ref":input["work_ref"],"document_ref":reference,
            "span":{"byte_start":start,"byte_end":end,"quote":quote},
            "context":{
                "prefix":&content[context_start..start],"suffix":&content[end..context_end],
                "byte_start":context_start,"byte_end":context_end,"size_bytes":content.len()
            }
        }))
    }

    fn work_change_proposal_scene(
        &self,
        proposal: &Value,
        source: &Value,
        selector: &Value,
    ) -> Result<Value> {
        let fixed = &proposal["fixed"];
        let path = &fixed["work_change_review"]["impact"][integer(selector, "path_index")? as usize];
        let (scene, work) = if let Some(index) = selector["candidate_index"].as_u64() {
            let candidate = &path["scene_candidates"][index as usize];
            ensure(candidate["scene"]["document_ref"]["document_id"] == source["document_id"],
                "not_found", "本次方案未包含该待核对场次。")?;
            (&candidate["scene"], &candidate["work_ref"])
        } else {
            let scene = path["scripts"].as_array().into_iter().flatten()
                .flat_map(|script| script["scenes"].as_array().into_iter().flatten())
                .find(|scene| scene["document_ref"]["document_id"] == source["document_id"]
                    && if let Some(id) = selector.get("scene_id") {
                        scene["scene_id"] == *id
                    } else {
                        scene["document_ref"]["revision_id"] == selector["revision_id"]
                            && scene["range"]["byte_start"] == selector["byte_start"]
                    })
                .ok_or_else(|| Error::new("not_found", "本次方案未包含该场次。"))?;
            (scene, impact::script_work(path))
        };
        let document = &scene["document_ref"];
        let evidence = self.impact_owner(work)?.document_scene_index(&json!({
            "work_ref":work,
            "document_id":document["document_id"],"revision_id":document["revision_id"],
            "sha256":document["sha256"],"scene_range":scene["range"],
            "offset":selector["offset"]
        }))?;
        let mut result = json!({
            "proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["sha256"],
            "work_ref":fixed["input"]["work_ref"],"path_index":selector["path_index"],
            "scene_id":scene["scene_id"],"evidence":evidence
        });
        if let Some(index) = selector.get("candidate_index") {
            result["candidate_index"] = index.clone();
        }
        Ok(result)
    }

    fn work_change_proposal_media(&self, proposal: &Value, selector: &Value) -> Result<Value> {
        let fixed = &proposal["fixed"];
        let path = &fixed["work_change_review"]["impact"][integer(selector, "path_index")? as usize];
        let row = &path["media"][integer(selector, "media_index")? as usize];
        let upstream = path["direction"] == "upstream";
        ensure(
            row.is_object() && (upstream || row["status"] == "registered" || row["status"] == "partially_registered"),
            "not_found",
            "本次方案未包含该媒体的核验依据。",
        )?;
        let work = if upstream {
            &fixed["input"]["work_ref"]
        } else {
            &path["production"]["target_ref"]["work_ref"]
        };
        let mut reference = &row["media_ref"];
        let mut time_base = &row["time_base"];
        let whole = json!({"start_tick":0,"end_tick":row["duration_ticks"]});
        let mut range = if upstream { &row["range"] } else { &whole };
        if let Some(indices) = selector["clip_path"].as_array() {
            let mut clips = &row["clips"];
            for (depth, index) in indices.iter().enumerate() {
                let clip = &clips[index.as_u64().unwrap() as usize];
                ensure(
                    clip.is_object(),
                    "not_found",
                    "本次方案未包含该复用片段。",
                )?;
                if depth + 1 < indices.len() || selector["side"] == "source" {
                    reference = &clip["source_media_ref"];
                    time_base = &clip["source_time_base"];
                    range = &clip["source_range"];
                } else {
                    time_base = &clip["output_time_base"];
                    range = if upstream { &clip["query_overlap"] } else { &clip["output_range"] };
                }
                clips = &clip["source_clips"];
            }
        } else {
            ensure(
                upstream || row["status"] == "registered",
                "invalid_input",
                "部分可追溯的媒体需要选择一个复用片段。",
            )?;
        }
        let owner = self.impact_owner(work)?;
        let (media, _) = owner.fixed_video_media(work, reference)?;
        ensure(
            media["time_base"] == *time_base,
            "hetu.integrity_failure",
            "媒体时基与原方案不符。",
        )?;
        super::super::video_review::check_clip_range(range, integer(&media, "duration_ticks")?)?;
        owner.fixed_asset(work, &media["asset_ref"])?;
        Ok(json!({
            "proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["sha256"],
            "work_ref":fixed["input"]["work_ref"],"selector":selector,
            "evidence":{"work_ref":work,"media_ref":reference,"asset_ref":media["asset_ref"],
                "title":media["title"],"range":range,"time_base":time_base}
        }))
    }

    fn work_change_proposal_plugin(&self, proposal: &Value, selector: &Value) -> Result<Value> {
        let fixed = &proposal["fixed"];
        let path = &fixed["work_change_review"]["impact"][integer(selector, "path_index")? as usize];
        let row = &path["plugin_objects"][integer(selector, "result_index")? as usize];
        ensure(
            row["status"] == "registered" || row["status"] == "partially_registered",
            "not_found",
            "本次方案未包含该专业成果的核验依据。",
        )?;
        let work = &row["work_ref"];
        let owner = text(row, "owner_plugin_id")?;
        let object_id = text(row, "object_id")?;
        let work_owner = self.impact_owner(work)?;
        let (record, sha) =
            work_owner.extension_object(work, owner, object_id, Some(integer(row, "revision")?))?;
        ensure(row["sha256"] == sha, "hetu.integrity_failure", "专业成果摘要与原方案不符。")?;

        let sources = row["sources"].as_array().into_iter().flatten().map(|source| {
            ensure(
                record["source_refs"].as_array().is_some_and(|refs| refs.contains(source)),
                "hetu.integrity_failure", "专业成果的来源与原方案不符。",
            )?;
            let title = match text(source, "kind")? {
                "document" => {
                    let reference = json!({"document_id":source["document_id"],
                        "revision_id":source["revision_id"],"sha256":source["sha256"]});
                    work_owner.historical_change_document(work, &reference)?["document"]["title"].clone()
                }
                "asset" => work_owner.fixed_asset(work, source)?.0["title"].clone(),
                _ => return Err(Error::new("hetu.integrity_failure", "原方案的匹配来源类型不符。")),
            };
            Ok(json!({"title":title,"source_ref":source}))
        }).collect::<Result<Vec<_>>>()?;

        let content = serde_json::to_string_pretty(&record["content"])?;
        let page = crate::machine::text_page(&content, &json!({
            "range":{"byte_start":selector["offset"]},"max_bytes":8192
        }))?;
        Ok(json!({
            "proposal_id":proposal["proposal_id"],"proposal_sha256":proposal["sha256"],
            "work_ref":fixed["input"]["work_ref"],"selector":selector,
            "evidence":{"work_ref":work,"owner_plugin_id":owner,"object_id":object_id,
                "revision":record["revision"],"sha256":sha,"title":record["title"],"kind":record["kind"],
                "status":row["status"],"sources":sources,"page":page}
        }))
    }

    fn historical_canon(&self, work: &Value, reference: &Value) -> Result<Value> {
        let (record, sha) = self
            .work_blueprint_revision(work, Some(integer(reference, "revision")?))?
            .ok_or_else(|| Error::new("not_found", "此作品没有对应的历史设定。"))?;
        ensure(
            canon_ref(&record, &sha) == *reference,
            "hetu.integrity_failure",
            "历史设定摘要与原记录不符。",
        )?;
        Ok(record)
    }

    pub(in crate::application) fn review_work_change(&self, input: &Value) -> Result<Value> {
        let record = self.work_change_record(input)?;
        let work = &input["work_ref"];
        if let Some(selector) = input.get("plugin_change") {
            let comparison = self.read_work_change_plugin_comparison(work, &record["plugin_changes"], selector, true)?;
            return Ok(json!({"work_ref":work,"change_ref":input["change_ref"],"comparison":comparison}));
        }
        let documents = record["documents"]
            .as_array()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "作品变更缺少文稿修订列表。"))?;
        if let Some(id) = input["document_id"].as_str() {
            let pair = documents
                .iter()
                .find(|pair| {
                    pair["before"]["document_id"] == id && pair["after"]["document_id"] == id
                })
                .ok_or_else(|| Error::new("not_found", "此记录未变更选定文稿。"))?;
            let side = text(input, "side")?;
            let reference = &pair[side];
            let saved = self.historical_change_document(work, reference)?;
            let page = crate::machine::text_page(
                text(&saved, "content")?,
                &json!({
                    "range":{"byte_start":input["offset"]},"max_bytes":24*1024
                }),
            )?;
            return Ok(json!({
                "change_ref":input["change_ref"],"document_ref":reference,"side":side,
                "source_format":saved["revision"]["source_format"],"page":page
            }));
        }

        let mut titles = Vec::new();
        for pair in documents {
            let id = text(&pair["after"], "document_id")?;
            let document = self.document(id)?;
            ensure(
                self.document_work_ref(&document)?.as_ref() == Some(work)
                    && document["draft_source_id"].is_null(),
                "forbidden",
                "历史文稿不属于当前作品。",
            )?;
            titles.push(json!({"document_id":id,"title":document["title"]}));
        }
        let mut review = json!({
            "change_ref":input["change_ref"],"created_at":record["created_at"],
            "restores":record["restores"],"documents":titles
        });
        let calculations = Self::historical_professional_calculations(&record);
        if !calculations.is_empty() && record["restores"].is_null() {
            review["can_retain_method"] = json!(true);
            review["method_calculations"] = json!(calculations.iter().map(|calculation| json!({
                "execution":calculation["execution"],"professional":calculation["professional"]
            })).collect::<Vec<_>>());
        }
        if let Some(revisions) = record.get("structure") {
            if let Some(layout) = revisions.get("novel_layout").or_else(|| revisions.get("episode_layout")) {
                for side in ["before", "after"] {
                    let reference = &revisions[side];
                    ensure(
                        reference["work_ref"] == *work,
                        "forbidden",
                        "历史目录不属于当前作品。",
                    )?;
                    self.fixed_work_record(reference)?;
                }
                review["structure"] = layout.clone();
            } else {
                let order = |reference: &Value| -> Result<(Vec<Value>, Vec<Value>)> {
                    ensure(
                        reference["work_ref"] == *work,
                        "forbidden",
                        "历史目录不属于当前作品。",
                    )?;
                    let structure = self.fixed_work_record(reference)?;
                    let order = structure_order(work, &structure)?;
                    let titles = structure["chapters"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|chapter| chapter["title"].clone())
                        .collect();
                    Ok((order, titles))
                };
                let (before, previous_titles) = order(&revisions["before"])?;
                let (after, next_titles) = order(&revisions["after"])?;
                review["structure"] = json!({
                    "previous_order":before,"next_order":after,
                    "previous_titles":previous_titles,"next_titles":next_titles
                });
            }
        }
        if let Some(revisions) = record.get("canon") {
            let before = self.historical_canon(work, &revisions["before"])?;
            let after = self.historical_canon(work, &revisions["after"])?;
            let mut entities = Vec::new();
            for (_, section, field) in blueprint::SECTIONS {
                let rows = |state: &Value| {
                    state[section]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|item| (item[field].as_str().unwrap().to_owned(), item.clone()))
                        .collect::<BTreeMap<_, _>>()
                };
                let left = rows(&before);
                let right = rows(&after);
                for id in left.keys().chain(right.keys()).collect::<BTreeSet<_>>() {
                    if left.get(id) != right.get(id) {
                        entities.push(json!({"entity_ref":id,"section":section,
                            "before":left.get(id),"after":right.get(id)}));
                    }
                }
            }
            let entities = json!(entities);
            let names = canon_reference_names(&entities, &before, &after)?;
            review["canon"] = json!({"entities":entities,"referenced_names":names});
        }
        if let Some(pairs) = record["resource_usages"].as_array() {
            review["resource_usages"] = self.review_work_resource_usages(work, pairs)?;
        }
        if let Some(pairs) = record["resource_changes"].as_array() {
            review["resource_changes"] = self.review_resource_changes(work, pairs)?;
        }
        if let Some(pairs) = record["media_changes"].as_array() {
            review["media_changes"] = self.review_work_media_changes(work, pairs)?;
        }
        if let Some(pairs) = record["plugin_changes"].as_array() {
            review["plugin_changes"] = json!(self.review_plugin_work_changes(work, pairs)?);
        }
        Ok(review)
    }

    pub(in crate::application) fn preview_work_change_restore(
        &self,
        input: &Value,
    ) -> Result<Value> {
        let (pending, _) = self.pending_work_change_restore(input)?;
        Ok(Self::work_change_restore_scope(input, &pending))
    }

    fn work_change_restore_scope(input: &Value, pending: &PendingChange) -> Value {
        let mut documents: Vec<_> = pending
            .documents
            .iter()
            .map(|document| {
                json!({"document_id":document.current["document"]["document_id"],
                "title":document.current["document"]["title"]})
            })
            .collect();
        if let Some(directory) = &pending.novel_directory {
            documents.extend(directory.lifecycle.iter().map(|item| {
                json!({
                    "document_id":item["document_id"],"title":item["title"]
                })
            }));
        }
        if let Some(directory) = &pending.episode_directory {
            documents.extend(directory.review["affected_documents"].as_array().unwrap().iter().map(|item| {
                json!({"document_id":item["document_ref"]["document_id"],"title":item["title"]})
            }));
        }
        json!({
            "change_ref":input["change_ref"],"documents":documents,
            "structure_changed":pending.structure.is_some() || pending.novel_directory.is_some()
                || pending.episode_directory.is_some(),
            "canon_changed":pending.canon.is_some(),
            "resource_count":pending.resource_changes.len(),
            "resources":pending.resource_changes.iter().map(|item| json!({
                "resource_id":item.next["resource_id"]
            })).collect::<Vec<_>>(),
            "resource_usage_count":pending.resource_usages.len(),
            "media_count":pending.media_changes.len(),
            "plugin_count":pending.plugin_changes.len()
        })
    }

    pub(in crate::application) fn prepare_work_change_restore(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<(Value, Value)> {
        let (pending, plugin_review) = self.pending_work_change_restore(input)?;
        let mut review = json!({
            "documents": [],
            "restore": Self::work_change_restore_scope(input, &pending),
        });
        if let Some(directory) = &pending.novel_directory {
            review["structure"] = directory.review.clone();
        } else if let Some(directory) = &pending.episode_directory {
            review["structure"] = directory.review.clone();
        } else if let Some(structure) = &pending.structure {
            review["structure"] = json!({
                "previous_order": structure.previous_order, "next_order": structure.next_order,
            });
        }
        if !plugin_review.is_empty() {
            review["plugin_changes"] = json!(plugin_review);
        }
        let result = self.stage_work_change(input, pending, Some(&input["change_ref"]), changes)?;
        Ok((result, review))
    }
}
