//! 以固定作品基线计算、提交和恢复同一组创作变更。
use super::*;
use std::collections::BTreeSet;

mod drafts;
mod episode_directory;
mod group;
mod history;
mod impact;
mod media_changes;
mod methods;
mod novel_directory;
mod resource_changes;
mod resource_usages;
mod transform;

pub(crate) use group::review_group;

const MAX_PREVIEW_INPUT_BYTES: usize = 32 * 1024;
const WORK_CHANGE_HISTORY: &str = ".hetu/work-changes";
const WORK_CHANGE_REFERENCES: &str = ".hetu/work-change-references";
const MAX_STAGED_CONTENT_BYTES: usize = 16 * 1024 * 1024;

pub(super) fn plugin_change_resource() -> Value {
    let mut selection = definition("plugin_change_selection");
    let schema = selection.as_object_mut().unwrap().remove("$schema").unwrap();
    let mut shared = selection.as_object_mut().unwrap().remove("$defs").unwrap();
    shared["plugin_change_selection"] = selection;
    json!({
        "$id": "https://hetu.limeai.run/schemas/work-changes.schema.json",
        "$schema": schema,
        "$defs": shared
    })
}

pub(super) fn definition(name: &str) -> Value {
    static SCHEMA: OnceLock<Value> = OnceLock::new();
    let schema = SCHEMA.get_or_init(|| {
        let mut schema: Value = serde_json::from_str(include_str!(
            "../../../contracts/schemas/work-changes.schema.json"
        ))
        .expect("embedded work changes schema");
        schema["$defs"]["document_ref"] = document_lifecycle::definition("document_ref");
        schema["$defs"]["patch"] = creative_tasks::definition("patch");
        schema["$defs"]["novel_volume"] = domain::novel::definition("volume");
        schema["$defs"]["media_origin"]["properties"]["media_ref"] = video_review::definition("media_ref");
        schema["$defs"]["media_origin"]["properties"]["range"] = video_review::definition("tick_range");
        let canon_fields_expected = &mut schema["$defs"]["baseline_selection"]["properties"]["canon_fields"]
            ["properties"]["expected"];
        let mut blueprint_ref = blueprint::schema()["$defs"]["expected"].clone();
        blueprint_ref["required"].as_array_mut().unwrap()
            .extend(canon_fields_expected["required"].as_array().unwrap().iter().cloned());
        *canon_fields_expected = blueprint_ref;
        let entity = &mut schema["$defs"]["canon_entity_ref"];
        let mut shared = resources::definition("create_input")["properties"]["entity_refs"]["items"].clone();
        shared["required"].as_array_mut().unwrap().extend(entity["required"].as_array().unwrap().iter().cloned());
        shared["description"] = entity["description"].clone();
        *entity = shared;
        schema
    });
    let mut input = works::bundle_reference(domain::schema::definition(schema, name));
    if input.pointer("/$defs/resource_content").is_some() {
        let mut content = resources::definition("content_fields");
        let resource = "https://hetu.limeai.run/schemas/work-change-resource-content";
        content["$id"] = json!(resource);
        input["$defs"]["resource_content"] = json!({"$ref":resource});
        input["$defs"]["resource_content_schema"] = content;
    }
    if input.pointer("/$defs/media_change").is_some() {
        let mut media = video_review::definition("media_change");
        let resource = "https://hetu.limeai.run/schemas/work-change-media";
        media["$id"] = json!(resource);
        input["$defs"]["media_change"] = json!({"$ref":resource});
        input["$defs"]["media_change_schema"] = media;
    }
    if let Some(reference) = input.pointer_mut("/$defs/baseline_selection/properties/derived_asset_refs/items") {
        *reference = video_review::definition("asset_ref");
    }
    if matches!(name, "preview_input" | "apply_input" | "transform_output" | "method_use_input") {
        blueprint::bundle(input)
    } else {
        input
    }
}

struct PendingDocument {
    current: Value,
    content: String,
}

struct PendingStructure {
    before: Value,
    previous_order: Vec<Value>,
    next_order: Vec<Value>,
    command: Value,
}

fn structure_order(work: &Value, record: &Value) -> Result<Vec<Value>> {
    if work["kind"] == "novel" {
        return record["chapters"]
            .as_array()
            .map(|chapters| {
                chapters
                    .iter()
                    .map(|chapter| chapter["chapter_id"].clone())
                    .collect()
            })
            .ok_or_else(|| Error::new("hetu.integrity_failure", "小说目录缺少章节。"));
    }
    record["episode_refs"]
        .as_array()
        .cloned()
        .ok_or_else(|| Error::new("hetu.integrity_failure", "项目目录缺少分集。"))
}

fn document_ranges<'a>(selection: &'a Value, document_id: &Value) -> Vec<&'a Value> {
    let mut ranges: Vec<_> = selection["document_ranges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|range| range["document_id"] == *document_id)
        .collect();
    ranges.sort_by_key(|range| range["byte_start"].as_u64());
    ranges
}

fn manuscript_slice<'a>(content: &'a str, range: &Value) -> Result<&'a str> {
    let start = integer(range, "byte_start")? as usize;
    let end = integer(range, "byte_end")? as usize;
    content.get(start..end).filter(|slice| !slice.is_empty()).ok_or_else(|| {
        Error::new("hetu.invalid_source_ref", "正文选区必须非空且位于原稿的 UTF-8 字符边界内。")
    })
}

struct PendingChange {
    documents: Vec<PendingDocument>,
    structure: Option<PendingStructure>,
    novel_directory: Option<novel_directory::PendingNovelDirectory>,
    episode_directory: Option<episode_directory::PendingEpisodeDirectory>,
    canon: Option<PendingCanon>,
    resource_changes: Vec<resource_changes::PendingResourceChange>,
    resource_usages: Vec<resource_usages::PendingResourceUsage>,
    media_changes: Vec<media_changes::PendingMediaChange>,
    plugin_changes: Vec<extensions::work_change_candidates::PendingPluginChange>,
    professional_calculations: Vec<methods::ProfessionalCalculation>,
}

struct PendingCanon {
    before: Value,
    next: Value,
}

fn work_change_reference_directory(work: &Value) -> Result<String> {
    let sha = digest(serde_json_canonicalizer::to_vec(work)?);
    Ok(format!("{WORK_CHANGE_REFERENCES}/{sha}"))
}

fn canon_ref(record: &Value, sha256: &str) -> Value {
    json!({"blueprint_id":record["blueprint_id"],"revision":record["revision"],"sha256":sha256})
}

fn canon_reference_names(entities: &Value, before: &Value, after: &Value) -> Result<Value> {
    const NAME_BUDGET_PER_SIDE: usize = 4096;

    fn references(entity: &Value) -> impl Iterator<Item = &str> {
        let direct = [
            &entity["parent_ref"],
            &entity["parameters"]["before_event_id"],
            &entity["parameters"]["after_event_id"],
            &entity["parameters"]["location_ref"],
        ];
        let lists = [&entity["before_refs"], &entity["after_refs"], &entity["scope"]["entity_refs"]];
        let facts = entity["facts"].as_array().into_iter().flatten().flat_map(|fact| {
            [
                &fact["valid_from"],
                &fact["valid_to"],
                if fact["predicate"] == "primary_faction" { &fact["value"] } else { &Value::Null },
            ]
        });
        let relations = entity["relations"].as_array().into_iter().flatten().map(|row| &row["target_ref"]);
        direct.into_iter()
            .chain(lists.into_iter().filter_map(Value::as_array).flatten())
            .chain(facts)
            .chain(relations)
            .filter_map(Value::as_str)
    }

    let mut projection = json!({});
    for (side, blueprint) in [("before", before), ("after", after)] {
        let mut names = BTreeMap::new();
        let mut remaining = NAME_BUDGET_PER_SIDE;
        let refs: BTreeSet<_> = entities.as_array().into_iter().flatten()
            .flat_map(|row| references(&row[side])).collect();
        for reference in refs {
            let Ok((_, entity)) = blueprint::entity(blueprint, reference) else { continue };
            let Some(name) = ["name", "title", "rationale"].into_iter()
                .filter_map(|key| entity[key].as_str()).find(|name| !name.trim().is_empty())
                else { continue };
            let size = bytes(&json!([reference, name]))?.len();
            if size <= remaining {
                remaining -= size;
                names.insert(reference, name);
            }
        }
        projection[side] = json!(names);
    }
    Ok(projection)
}

impl Kernel {
    fn editable_change_work(&self, work: &Value) -> Result<Value> {
        let current = self.work_record(work, None)?;
        ensure(
            current["archived"] != true && current["metadata"]["status"] != "archived",
            "forbidden",
            "请先恢复已归档作品。",
        )?;
        Ok(current)
    }

    fn pending_canon(&self, work: &Value, request: &Value) -> Result<(Value, Value, PendingCanon)> {
        let (current, sha) = self.work_blueprint_revision(work, None)?.ok_or_else(|| {
            Error::new(
                "hetu.canon_initialization_required",
                "请先建立当前作品的设定集。",
            )
        })?;
        let before = canon_ref(&current, &sha);
        ensure(
            request["expected"] == before,
            "revision_conflict",
            "作品设定已有新修订，请重新比较。",
        )?;
        ensure(
            current["lock"]["locked"] == false,
            "hetu.blueprint_locked",
            "作者已锁定设定集。",
        )?;
        let (next, impact) =
            blueprint::apply(&current, request["typed_changes"].as_array().unwrap())?;
        self.validate_work_change_canon(work, &next)?;
        let mut entities = Vec::new();
        for item in impact["changes"].as_array().unwrap() {
            let reference = text(item, "entity_ref")?;
            let old = blueprint::entity(&current, reference)
                .ok()
                .map(|(_, entity)| entity);
            let new = blueprint::entity(&next, reference)
                .ok()
                .map(|(_, entity)| entity);
            if old != new {
                entities.push(json!({
                    "entity_ref":reference,"section":item["section"],"before":old,"after":new
                }));
            }
        }
        ensure(
            !entities.is_empty(),
            "invalid_input",
            "设定至少须有一处实际改动。",
        )?;
        let after = canon_ref(&next, &digest(bytes(&next)?));
        let review = json!({"before":before,"after":after,"entities":entities});
        let names = canon_reference_names(&review["entities"], &current, &next)?;
        Ok((
            review,
            names,
            PendingCanon { before, next },
        ))
    }

    fn validate_work_change_canon(&self, work: &Value, canon: &Value) -> Result<()> {
        self.validate_work_canon_sources(work, canon)?;
        self.validate_blueprint(canon)?;
        ensure(
            bytes(canon)?.len() <= 4 * 1024 * 1024,
            "hetu.budget_exceeded",
            "作品设定超过单次变更预算。",
        )
    }

    fn pending_canon_restore(&self, work: &Value, revisions: &Value) -> Result<PendingCanon> {
        let (current, sha) = self.work_blueprint_revision(work, None)?.ok_or_else(|| {
            Error::new(
                "revision_conflict",
                "当前作品设定已不可用，整组恢复已暂停。",
            )
        })?;
        let before = canon_ref(&current, &sha);
        ensure(
            before == revisions["after"],
            "revision_conflict",
            "作品设定已有后续改动，整组恢复已暂停。",
        )?;
        ensure(
            current["lock"]["locked"] == false,
            "hetu.blueprint_locked",
            "作者已锁定设定集。",
        )?;
        let revision = integer(&current, "revision")?;
        let previous = integer(&revisions["before"], "revision")?;
        ensure(
            previous.checked_add(1) == Some(revision),
            "hetu.integrity_failure",
            "设定的前后修订无法对应。",
        )?;
        let (mut next, sha) = self
            .work_blueprint_revision(work, Some(previous))?
            .ok_or_else(|| Error::new("hetu.integrity_failure", "无法读取变更前的作品设定。"))?;
        ensure(
            canon_ref(&next, &sha) == revisions["before"]
                && next["blueprint_id"] == current["blueprint_id"],
            "hetu.integrity_failure",
            "原设定的身份或摘要无效。",
        )?;
        next["revision"] = json!(
            revision
                .checked_add(1)
                .ok_or_else(|| Error::new("hetu.budget_exceeded", "设定集修订超过支持上限。"))?
        );
        next["lock"] = current["lock"].clone();
        let current_rules: BTreeMap<_, _> = current["rules"]
            .as_array()
            .unwrap()
            .iter()
            .map(|rule| (rule["rule_id"].as_str().unwrap(), rule))
            .collect();
        for rule in next["rules"].as_array_mut().unwrap() {
            let current_rule = current_rules.get(text(rule, "rule_id")?).copied();
            let prior_revision = integer(rule, "revision")?;
            if current_rule != Some(rule) {
                // 恢复原规则内容时为曾改过或移除的规则生成新修订。
                let current_revision = current_rule
                    .map(|value| integer(value, "revision"))
                    .transpose()?
                    .unwrap_or(0);
                rule["revision"] = json!(
                    prior_revision
                        .max(current_revision)
                        .checked_add(1)
                        .ok_or_else(|| Error::new(
                            "hetu.budget_exceeded",
                            "规则修订超过支持上限。"
                        ))?
                );
            }
        }
        self.validate_work_change_canon(work, &next)?;
        Ok(PendingCanon { before, next })
    }

    fn pending_structure(
        &self,
        work: &Value,
        current: &Value,
        order: &[Value],
    ) -> Result<PendingStructure> {
        let previous_order = structure_order(work, current)?;
        ensure(
            order != previous_order
                && order.len() == previous_order.len()
                && order.iter().map(Value::as_str).collect::<BTreeSet<_>>()
                    == previous_order
                        .iter()
                        .map(Value::as_str)
                        .collect::<BTreeSet<_>>(),
            "invalid_input",
            "新目录须按新的顺序完整列出原有章节或分集。",
        )?;
        let before = self.work_revision_ref(work, current)?;
        let expected = json!({"revision":current["revision"],"sha256":before["sha256"]});
        let key = "staged-structure";
        let (action, input) = match work["kind"].as_str() {
            Some("novel") => {
                let chapters: BTreeMap<_, _> = current["chapters"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|chapter| (chapter["chapter_id"].as_str().unwrap(), chapter))
                    .collect();
                let next: Vec<_> = order
                    .iter()
                    .map(|id| chapters[id.as_str().unwrap()])
                    .collect();
                let mut candidate = current.clone();
                candidate["chapters"] = json!(next);
                self.validate_novel_structure(&candidate, &[])?;
                (
                    "hetu.novels.save_structure",
                    json!({
                        "expected":expected,"chapters":next,"volumes":current["volumes"],"operation_key":key
                    }),
                )
            }
            Some("drama") => (
                "hetu.drama.episodes.reorder",
                json!({
                    "project_ref":{"project_id":work["object_id"],"revision":expected["revision"],"sha256":expected["sha256"]},
                    "episode_refs":order,"operation_key":key
                }),
            ),
            Some("video") => (
                "hetu.video.episodes.reorder",
                json!({
                    "project_ref":{"video_project_id":work["object_id"],"revision":expected["revision"],"sha256":expected["sha256"]},
                    "episode_refs":order,"operation_key":key
                }),
            ),
            _ => return Err(Error::new("invalid_input", "作品没有可转换的目录。")),
        };
        validate_action_input(action, &input)?;
        Ok(PendingStructure {
            before,
            previous_order,
            next_order: order.to_vec(),
            command: json!({"action":action,"input":input}),
        })
    }

    pub(super) fn manuscript_baseline(&self, work: &Value, selection: &Value) -> Result<Value> {
        self.work_change_baseline_with_usages(work, selection)
            .map(|(baseline, _)| baseline)
    }

    fn work_change_baseline_with_usages(
        &self,
        work: &Value,
        selection: &Value,
    ) -> Result<(Value, Vec<Value>)> {
        let record = self.work_record(work, None)?;
        let canon = self.get_work_blueprint(&json!({"work_ref":work}))?;
        let mut documents = Vec::new();
        for document_id in selection["document_ids"].as_array().into_iter().flatten() {
            let id = document_id.as_str().unwrap();
            let document = self.document(id)?;
            ensure(
                self.document_in_work(&document, work)? && document["draft_source_id"].is_null(),
                "forbidden",
                "基线文稿须属于当前作品并可编辑。",
            )?;
            documents.push(document_moves::reference(&self.document_content(id, None)?));
        }
        let mut resources = Vec::new();
        for resource_id in selection["resource_ids"].as_array().into_iter().flatten() {
            let id = resource_id.as_str().unwrap();
            let (resource, sha, _) = self.read_resource(id, None)?;
            ensure(
                resource["work_ref"] == *work,
                "forbidden",
                "基线资料不属于当前作品。",
            )?;
            resources.push(json!({"resource_id":id,"revision":resource["revision"],
                "sha256":sha,"state":resource["state"]}));
        }
        let mut media = Vec::new();
        for media_id in selection["media_ids"].as_array().into_iter().flatten() {
            media.push(self.current_video_media_reference(work, media_id.as_str().unwrap())?);
        }
        let mut references = json!({
            "work":self.work_revision_ref(work, &record)?,
            "canon":canon["binding"]["blueprint_ref"],
            "documents":documents,"resources":resources,"media":media
        });
        let mut coverage = json!({
            "scope":"selected_objects",
            "canon":if canon["initialized"] == true {"fixed"} else {"missing"},
            "document_count":documents.len(),"resource_count":resources.len(),"media_count":media.len()
        });
        if let Some(fields) = selection.get("canon_fields") {
            ensure(
                fields["expected"] == references["canon"],
                "revision_conflict",
                "设定集已变化，请重新读取并选择字段。",
            )?;
            let paths = fields["paths"].as_array().unwrap();
            for path in paths.iter().filter_map(Value::as_str) {
                ensure(
                    canon["blueprint"].pointer(path).is_some(),
                    "not_found",
                    "固定设定集没有所选字段。",
                )?;
            }
            coverage["canon_field_count"] = json!(paths.len());
        }
        if selection["include_episode_directory"] == true {
            let directory = self.fixed_episode_directory(work, &record)?;
            coverage["episode_count"] = json!(directory.len());
            references["episode_directory"] = json!(directory);
        }
        if let Some(objects) = selection["plugin_objects"].as_array() {
            let mut fixed = Vec::with_capacity(objects.len());
            let mut projected_count = 0;
            for selector in objects {
                let owner = text(selector, "owner_plugin_id")?;
                let id = text(selector, "object_id")?;
                let (record, sha) = self.extension_object(work, owner, id, None)?;
                let mut has_fields = false;
                for field in selection["plugin_object_fields"].as_array().into_iter().flatten()
                    .filter(|field| field["owner_plugin_id"] == owner && field["object_id"] == id) {
                    ensure(record["content"].pointer(text(field, "path")?).is_some(),
                        "not_found", "选定专业成果字段不存在。")?;
                    has_fields = true;
                }
                projected_count += usize::from(has_fields);
                fixed.push(json!({"owner_plugin_id":owner,"object_id":id,
                    "revision":record["revision"],"sha256":sha}));
            }
            coverage["plugin_object_count"] = json!(fixed.len());
            references["plugin_objects"] = json!(fixed);
            if selection.get("plugin_object_fields").is_some() {
                coverage["partial_plugin_object_count"] = json!(projected_count);
            }
        }
        if let Some(fields) = selection["plugin_object_fields"].as_array() {
            ensure(fields.iter().all(|field| selection["plugin_objects"].as_array().is_some_and(|objects|
                objects.iter().any(|object| object["owner_plugin_id"] == field["owner_plugin_id"]
                    && object["object_id"] == field["object_id"]))),
                "invalid_input", "专业字段须属于本次选定的专业成果。")?;
            coverage["plugin_field_count"] = json!(fields.len());
        }
        if let Some(candidates) = selection["plugin_candidates"].as_array() {
            let review = self.plugin_work_change_options(work, candidates)?;
            coverage["plugin_candidate_count"] = json!(review.len());
            references["plugin_candidates"] = json!(review);
        }
        if let Some(assets) = selection["derived_asset_refs"].as_array() {
            let mut fixed = Vec::with_capacity(assets.len());
            for reference in assets {
                let (asset, _) = self.fixed_asset(work, reference)?;
                ensure(
                    asset["derivation"].is_object(),
                    "invalid_input",
                    "候选素材须有固定派生来源。",
                )?;
                fixed.push(json!({"asset_ref":reference,"title":asset["title"],
                    "blob_sha256":asset["blob"]["sha256"],"derivation":asset["derivation"]}));
            }
            coverage["derived_asset_count"] = json!(fixed.len());
            references["derived_assets"] = json!(fixed);
        }
        let mut ranged_drafts = BTreeMap::new();
        if let Some(draft_refs) = selection["draft_refs"].as_array() {
            let mut selected = BTreeSet::new();
            for reference in draft_refs {
                let draft = self.fixed_work_change_draft(work, reference)?;
                let base = &draft["document_ref"];
                let id = text(base, "document_id")?;
                ensure(
                    documents
                        .iter()
                        .any(|document| document["document_id"] == id)
                        && selected.insert(id.to_owned()),
                    "invalid_input",
                    "每篇选定文稿只能纳入一份草稿。",
                )?;
                ensure(
                    documents.contains(base),
                    "revision_conflict",
                    "草稿的已保存基线已变化，请先处理当前文稿。",
                )?;
                if !document_ranges(selection, &base["document_id"]).is_empty() {
                    ranged_drafts.insert(id.to_owned(), draft);
                }
            }
            references["drafts"] = json!(draft_refs);
            coverage["draft_count"] = json!(draft_refs.len());
        }
        if let Some(ranges) = selection["document_ranges"].as_array() {
            ensure(
                ranges.iter().all(|range| documents.iter().any(|document| {
                    document["document_id"] == range["document_id"]
                })),
                "forbidden",
                "正文选区必须属于本次明确选中的文稿。",
            )?;
            let mut ranged_documents = 0;
            for document in &documents {
                let ranges = document_ranges(selection, &document["document_id"]);
                if ranges.is_empty() {
                    continue;
                }
                ranged_documents += 1;
                let id = text(document, "document_id")?;
                let draft = ranged_drafts.remove(id);
                let uses_draft = draft.is_some();
                let source = match draft {
                    Some(draft) => draft,
                    None => self.fixed_editable_document(work, document, true)?,
                };
                let content = text(&source, "content")?;
                let mut previous_end = 0;
                for range in ranges {
                    if let Some(reference) = range.get("document_ref") {
                        ensure(
                            !uses_draft,
                            "invalid_input",
                            "检索命中固定的是已保存原稿，请重新选取草稿内的位置。",
                        )?;
                        ensure(
                            reference == document,
                            "revision_conflict",
                            "检索命中的文稿修订已变化，请重新定位原句。",
                        )?;
                    }
                    let start = integer(range, "byte_start")?;
                    ensure(previous_end <= start, "invalid_input", "同一文稿的正文选区不能重叠。")?;
                    manuscript_slice(content, range)?;
                    previous_end = integer(range, "byte_end")?;
                }
            }
            coverage["document_range_count"] = json!(ranges.len());
            coverage["ranged_document_count"] = json!(ranged_documents);
        }
        if let Some(link_ids) = selection["work_link_ids"].as_array() {
            let links = link_ids
                .iter()
                .map(|id| self.work_link_evidence(work, id.as_str().unwrap()))
                .collect::<Result<Vec<_>>>()?;
            coverage["work_link_count"] = json!(links.len());
            coverage["work_link_granularity"] = json!("work_revision");
            references["work_links"] = json!(links);
        }
        let mut usages = if selection["include_source_details"] == true {
            self.work_change_resource_usages(&resources, &documents)?
        } else {
            Vec::new()
        };
        if let Some(ids) = selection["resource_usage_ids"].as_array() {
            for id in ids.iter().filter_map(Value::as_str) {
                let selected = self.selected_resource_usage(work, id, &resources, &documents)?;
                if let Some(row) = usages.iter_mut().find(|row| row["usage_ref"]["usage_id"] == id) {
                    *row = selected;
                } else {
                    usages.push(selected);
                }
            }
        }
        if selection["include_source_details"] == true || selection.get("resource_usage_ids").is_some() {
            references["resource_usages"] = json!(
                usages
                    .iter()
                    .map(|usage| &usage["usage_ref"])
                    .collect::<Vec<_>>()
            );
            coverage["resource_usage_count"] = json!(usages.len());
        }
        let impact = if let Some(paths) = selection["impact"].as_array() {
            let projection = self.work_impact(work, &documents, &usages, paths, selection, &references["canon"])?;
            references["impact_sha256"] = json!(digest(serde_json_canonicalizer::to_vec(&projection)?));
            if let Some(fields) = selection["impact_plugin_fields"].as_array() {
                let objects = fields.iter().map(|field| {
                    let work = &field["work_ref"];
                    (work["workspace_id"].as_str(), work["kind"].as_str(), work["object_id"].as_str(),
                        field["owner_plugin_id"].as_str(), field["object_id"].as_str())
                }).collect::<BTreeSet<_>>();
                coverage["impact_plugin_field_count"] = json!(fields.len());
                coverage["partial_impact_plugin_object_count"] = json!(objects.len());
            }
            Some(projection)
        } else {
            None
        };
        let sha = digest(serde_json_canonicalizer::to_vec(&json!({
            "schema_version":"1.0.0","selection":selection,"references":references
        }))?);
        let mut baseline = json!({
                "baseline":{"selection":selection,"sha256":sha},
                "references":references,
                "coverage":coverage
        });
        if let Some(impact) = impact {
            baseline["impact"] = impact;
        }
        Ok((baseline, usages))
    }

    pub(super) fn get_work_change_baseline(&self, input: &Value) -> Result<Value> {
        let mut result = self.manuscript_baseline(&input["work_ref"], &input["selection"])?;
        if let Some(fields) = input["selection"]["impact_plugin_fields"].as_array() {
            self.work_change_impact_plugin_details(&result["impact"], Some(fields), 0)?;
        }
        result["stale"] = json!(
            input
                .get("expected_sha256")
                .is_some_and(|sha| *sha != result["baseline"]["sha256"])
        );
        Ok(result)
    }

    fn calculate_work_change(&self, input: &Value) -> Result<(Value, PendingChange)> {
        ensure(
            input["baseline"]["selection"].get("draft_refs").is_none(),
            "invalid_input",
            "未保存稿仅供试算。请先保存正文，再固定新的正式基线。",
        )?;
        self.calculate_work_change_with_drafts(input, None)
    }

    fn calculate_work_change_with_drafts(
        &self,
        input: &Value,
        draft_state: Option<&Value>,
    ) -> Result<(Value, PendingChange)> {
        let work = &input["work_ref"];
        let current = self.editable_change_work(work)?;
        let documents = input["documents"].as_array().unwrap();
        let mut fixed = input.clone();
        let fields = fixed.as_object_mut().unwrap();
        fields.remove("operation_key");
        fields.remove("preview_sha256");
        ensure(
            bytes(&fixed)?.len() <= MAX_PREVIEW_INPUT_BYTES,
            "hetu.budget_exceeded",
            "本组变更超过 32 KiB，请保留原变更范围并缩小提交。",
        )?;
        ensure(
            !documents.is_empty()
                || input.get("structure").is_some()
                || input.get("canon").is_some()
                || input.get("resource_changes").is_some()
                || input.get("resource_usages").is_some()
                || input.get("media_changes").is_some()
                || input.get("plugin_candidates").is_some(),
            "invalid_input",
            "请选择要修改的正文、目录、设定、资料或视频成果。",
        )?;
        let mut seen = BTreeSet::new();
        let mut pending = Vec::new();
        let mut preview = Vec::new();
        let mut staged_bytes = 0usize;
        let mut original_bytes = 0usize;
        let validated_baseline = if let Some(baseline) = input.get("baseline") {
            let actual = self.manuscript_baseline(work, &baseline["selection"])?;
            ensure(
                actual["baseline"] == *baseline,
                "revision_conflict",
                "作品基线已变化，请重新核对参与变更的来源。",
            )?;
            Some(actual)
        } else {
            None
        };
        for item in documents {
            let reference = &item["document_ref"];
            ensure(
                seen.insert(text(reference, "document_id")?),
                "invalid_input",
                "同一文稿在一组变更中只能出现一次。",
            )?;
            let selection = &input["baseline"]["selection"];
            let patches = item["patches"].as_array().unwrap();
            if selection.get("document_ranges").is_some() {
                let selected = &validated_baseline.as_ref().unwrap()["references"]["documents"];
                ensure(
                    selected.as_array().unwrap().contains(reference),
                    "forbidden",
                    "此基线只允许修改所选文稿。",
                )?;
                let ranges = document_ranges(selection, &reference["document_id"]);
                ensure(
                    ranges.is_empty() || patches.iter().all(|patch| {
                        ranges.iter().any(|range| {
                            range["byte_start"].as_u64() <= patch["byte_start"].as_u64()
                                && patch["byte_end"].as_u64() <= range["byte_end"].as_u64()
                        })
                    }),
                    "forbidden",
                    "每处补丁必须完整落在一个固定正文选区内。",
                )?;
            }
            let current = self.fixed_editable_document(work, reference, true)?;
            let draft_reference = draft_state.and_then(|state| {
                state["documents"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|document| {
                        document["document_ref"] == *reference
                            && document.get("draft_ref").is_some()
                    })
                    .and_then(|document| document.get("draft_ref"))
            });
            let draft = draft_reference.map(|reference| self.fixed_work_change_draft(work, reference)).transpose()?;
            let original = text(draft.as_ref().unwrap_or(&current), "content")?;
            let ordered = creative_tasks::nonoverlapping(patches)?;
            ensure(
                &ordered == patches,
                "invalid_input",
                "请按原文字节位置排列补丁。",
            )?;
            let mut content = original.to_owned();
            for patch in ordered.iter().rev() {
                creative_tasks::check_span(original, patch)?;
                let start = integer(patch, "byte_start")? as usize;
                let end = integer(patch, "byte_end")? as usize;
                content.replace_range(start..end, text(patch, "replacement")?);
            }
            ensure(
                content != original && !content.contains('\0'),
                "invalid_input",
                "每篇文稿须有实际改动，结果不能包含 NUL。",
            )?;
            validate_action_input(
                "hetu.documents.save",
                &Self::fixed_document_save_input(&current, &content),
            )?;
            staged_bytes += content.len();
            original_bytes += original.len();
            ensure(
                staged_bytes.max(original_bytes) <= MAX_STAGED_CONTENT_BYTES,
                "hetu.budget_exceeded",
                "本组原正文或新正文超过 16 MiB。",
            )?;
            preview.push(json!({
                "document_ref": reference,
                "title": current["document"]["title"],
                "source_format": current["revision"]["source_format"],
                "patches": patches,
                "result_sha256": digest(&content),
                "result_size_bytes": content.len()
            }));
            pending.push(PendingDocument { current, content });
        }
        let mut preview = json!({"schema_version":"1.0.0","work_ref":work,"documents":preview});
        if draft_state.is_some() {
            preview["draft_only"] = json!(true);
        }
        if let Some(baseline) = input.get("baseline") {
            preview["baseline"] = baseline.clone();
        }
        let mut novel_directory = None;
        let mut episode_directory = None;
        let structure = if let Some(request) = input.get("structure") {
            ensure(
                request["expected"]["revision"] == current["revision"]
                    && request["expected"]["sha256"] == digest(bytes(&current)?),
                "revision_conflict",
                "作品目录已有新修订，请重新比较。",
            )?;
            if let Some(directory) = request.get("novel") {
                let pending = self.pending_novel_directory(work, &current, directory, documents)?;
                preview["structure"] = pending.review.clone();
                novel_directory = Some(pending);
                None
            } else if let Some(episodes) = request["episodes"].as_array() {
                let pending = self.pending_episode_directory(work, &current, episodes, documents)?;
                preview["structure"] = pending.review.clone();
                episode_directory = Some(pending);
                None
            } else {
                let pending =
                    self.pending_structure(work, &current, request["order"].as_array().unwrap())?;
                preview["structure"] = json!({"before":pending.before,"previous_order":pending.previous_order,
                "next_order":pending.next_order});
                if work["kind"] == "novel" {
                    let titles: BTreeMap<_, _> = current["chapters"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|chapter| (chapter["chapter_id"].as_str().unwrap(), &chapter["title"]))
                        .collect();
                    let labels = |order: &[Value]| {
                        order
                            .iter()
                            .map(|id| titles[id.as_str().unwrap()])
                            .collect::<Vec<_>>()
                    };
                    preview["structure"]["previous_titles"] =
                        json!(labels(&pending.previous_order));
                    preview["structure"]["next_titles"] = json!(labels(&pending.next_order));
                }
                Some(pending)
            }
        } else {
            None
        };
        let (canon, canon_names) = if let Some(request) = input.get("canon") {
            let (description, names, pending) = self.pending_canon(work, request)?;
            preview["canon"] = description;
            (Some(pending), Some(names))
        } else {
            (None, None)
        };
        let resource_changes = if let Some(requests) = input["resource_changes"].as_array() {
            let (pending, review) = self.pending_resource_changes(work, requests)?;
            preview["resource_changes"] = json!(review);
            pending
        } else {
            Vec::new()
        };
        let resource_usages = if let Some(requests) = input["resource_usages"].as_array() {
            for request in requests.iter().filter(|request| request["archived"] == false) {
                let document = &request["target_ref"]["document_id"];
                let archiving_novel = novel_directory.as_ref().is_some_and(|directory| {
                    directory.review["archive"].as_array().unwrap().iter()
                        .any(|row| row["document_ref"]["document_id"] == *document)
                });
                let archiving_episode = episode_directory.as_ref()
                    .is_some_and(|directory| directory.archives_document(document));
                ensure(
                    !archiving_novel && !archiving_episode,
                    "invalid_input",
                    "同组归档的正文无法新增活动资料用法。",
                )?;
            }
            let (usages, review) =
                self.pending_work_resource_usages(work, requests, &pending, &resource_changes)?;
            preview["resource_usages"] = json!(review);
            usages
        } else {
            Vec::new()
        };
        let media_changes = if let Some(requests) = input["media_changes"].as_array() {
            for request in requests {
                if let Some(asset) = request.get("replacement_asset_ref") {
                    let selection = &input["baseline"]["selection"];
                    ensure(
                        selection["media_ids"].as_array().is_some_and(|ids| ids.contains(&request["media_ref"]["media_id"]))
                            && selection["derived_asset_refs"].as_array().is_some_and(|refs| refs.contains(asset)),
                        "forbidden",
                        "视频成果及派生素材都须固定在本次基线中。",
                    )?;
                }
            }
            let (pending, review) = self.pending_work_media_changes(work, requests, episode_directory.as_ref())?;
            preview["media_changes"] = json!(review);
            pending
        } else {
            Vec::new()
        };
        let plugin_changes = if let Some(references) = input["plugin_candidates"].as_array() {
            if let Some(selected) = input["baseline"]["selection"]["plugin_candidates"].as_array() {
                ensure(
                    references.iter().all(|reference| selected.contains(reference)),
                    "forbidden",
                    "专业变更必须选自本次基线固定的候选。",
                )?;
            }
            let (pending, review) = self.pending_plugin_work_changes(work, references)?;
            preview["plugin_changes"] = json!(review);
            pending
        } else {
            Vec::new()
        };
        let professional_calculations = self.prepare_professional_calculations(
            input,
            validated_baseline.as_ref().map_or(&Value::Null, |baseline| &baseline["impact"]),
        )?;
        let mut calculation_views = professional_calculations.iter().map(|calculation| json!({
            "execution":calculation.execution,"professional":calculation.verified
        })).collect::<Vec<_>>();
        if input.get("professional_calculations").is_some() {
            preview["method_calculations"] = json!(calculation_views);
        } else if let Some(calculation) = calculation_views.pop() {
            preview["method_calculation"] = calculation;
        }
        ensure(
            bytes(&preview)?.len() <= 56 * 1024,
            "hetu.budget_exceeded",
            "变更预览超过 56 KiB。",
        )?;
        preview["preview_sha256"] = json!(digest(serde_json_canonicalizer::to_vec(&preview)?));
        if let Some(names) = canon_names {
            preview["canon"]["referenced_names"] = names;
        }
        if let Some(mut actual) = validated_baseline {
            // 覆盖派生自已绑定的基线摘要，旧预览与已保存方法继续沿相同摘要核验。
            preview["coverage"] = actual["coverage"].take();
            if let Some(impact) = actual.as_object_mut().unwrap().remove("impact") {
                preview["impact"] = impact;
            }
        }
        Ok((
            preview,
            PendingChange {
                documents: pending,
                structure,
                novel_directory,
                episode_directory,
                canon,
                resource_changes,
                resource_usages,
                media_changes,
                plugin_changes,
                professional_calculations,
            },
        ))
    }

    pub(super) fn preview_work_change(&self, input: &Value) -> Result<Value> {
        let (preview, _) = self.calculate_work_change(input)?;
        Ok(json!({"preview":preview}))
    }

    pub(super) fn apply_work_change(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let (preview, pending) = self.calculate_work_change(input)?;
        ensure(
            preview["preview_sha256"] == input["preview_sha256"],
            "revision_conflict",
            "改动与预览不一致，请重新比较。",
        )?;
        self.stage_work_change(input, pending, None, changes)
    }

    fn stage_work_change(
        &self,
        input: &Value,
        pending: PendingChange,
        restores: Option<&Value>,
        changes: &mut Changes,
    ) -> Result<Value> {
        let mut revisions = Vec::with_capacity(pending.documents.len());
        for document in pending.documents {
            let saved = self.save_fixed_content(&document.current, &document.content, changes)?;
            revisions.push(json!({
                "before": document_moves::reference(&document.current),
                "after": document_moves::reference(&saved)
            }));
        }
        let structure = if let Some(directory) = pending.novel_directory {
            let work = &input["work_ref"];
            let before = self.work_revision_ref(work, &directory.previous)?;
            changes.extend(directory.writes);
            let saved = self.save_novel(directory.next, changes)?;
            let after = self.work_revision_ref(work, &saved["novel"])?;
            Some(
                json!({"before":before,"after":after,"novel_layout":directory.review,
                "chapter_lifecycle":directory.lifecycle}),
            )
        } else if let Some(directory) = pending.episode_directory {
            Some(self.stage_episode_directory(&input["work_ref"], directory, changes)?)
        } else if let Some(structure) = pending.structure {
            let action = text(&structure.command, "action")?;
            let saved = self.dispatch(action, &structure.command["input"], changes)?;
            let after = self.work_revision_ref(
                &input["work_ref"],
                if action == "hetu.novels.save_structure" {
                    &saved["novel"]
                } else {
                    &saved["project"]
                },
            )?;
            Some(json!({"before":structure.before,"after":after}))
        } else {
            None
        };
        let change_id = id("workchange");
        let mut record = json!({
            "schema_version": "1.0.0",
            "change_id": change_id,
            "work_ref": input["work_ref"],
            "actor_ref": self.actor(),
            "created_at": now(),
            "operation_key": input["operation_key"],
            "preview_sha256": input["preview_sha256"],
            "restores": restores,
            "documents": revisions
        });
        if let Some(structure) = structure {
            record["structure"] = structure;
        }
        if let Some(canon) = pending.canon {
            self.stage_work_canon(&input["work_ref"], &canon.next, changes)?;
            record["canon"] = json!({"before":canon.before,"after":canon_ref(&canon.next, &digest(bytes(&canon.next)?))});
        }
        let (resource_pairs, resource_results) = self.stage_resource_changes(pending.resource_changes, changes)?;
        if !resource_pairs.is_empty() {
            record["resource_changes"] = json!(resource_pairs);
        }
        if !pending.resource_usages.is_empty() {
            record["resource_usages"] =
                json!(self.stage_work_resource_usages(pending.resource_usages, &revisions, &resource_results, changes)?);
        }
        if !pending.media_changes.is_empty() {
            record["media_changes"] = json!(self.stage_work_media_changes(pending.media_changes, changes)?);
        }
        if !pending.plugin_changes.is_empty() {
            record["plugin_changes"] = json!(self.stage_plugin_work_changes(
                &input["work_ref"], pending.plugin_changes, &change_id, changes)?);
        }
        let mut calculation_records = Self::professional_calculation_proofs(input).iter()
            .zip(pending.professional_calculations)
            .map(|(proof, calculation)| self.stage_professional_calculation(&proof["transform"], calculation, changes))
            .collect::<Result<Vec<_>>>()?;
        if input.get("professional_calculations").is_some() {
            record["method_calculations"] = json!(calculation_records);
        } else if let Some(calculation) = calculation_records.pop() {
            record["method_calculation"] = calculation;
        }
        let encoded = bytes(&record)?;
        let reference = json!({"change_id": change_id, "sha256": digest(&encoded)});
        changes.insert(format!("{WORK_CHANGE_HISTORY}/{change_id}.json"), encoded);
        let references = work_change_reference_directory(&input["work_ref"])?;
        changes.insert(format!("{references}/{change_id}.json"), bytes(&reference)?);
        Ok(json!({"change_ref":reference,"change":record}))
    }

    fn read_work_change(&self, id: &str) -> Result<(Value, String)> {
        let id = checked_id(id, "workchange")?;
        let encoded = self
            .store
            .read(&format!("{WORK_CHANGE_HISTORY}/{id}.json"))?;
        let record: Value = serde_json::from_slice(&encoded)
            .map_err(|_| Error::new("hetu.integrity_failure", "作品变更记录无法读取。"))?;
        ensure(
            record["change_id"] == id && record["work_ref"].is_object(),
            "hetu.integrity_failure",
            "作品变更记录身份不符。",
        )?;
        Ok((record, digest(&encoded)))
    }

    fn work_change_record(&self, input: &Value) -> Result<Value> {
        self.work_record(&input["work_ref"], None)?;
        let reference = &input["change_ref"];
        let (record, sha) = self.read_work_change(text(reference, "change_id")?)?;
        ensure(
            record["work_ref"] == input["work_ref"],
            "forbidden",
            "变更记录不属于当前作品。",
        )?;
        ensure(
            reference["sha256"] == sha,
            "hetu.integrity_failure",
            "作品变更记录摘要不符。",
        )?;
        ensure(
            record["schema_version"] == "1.0.0",
            "unsupported_version",
            "作品变更记录版本不受支持。",
        )?;
        Ok(record)
    }

    pub(super) fn list_work_changes(&self, input: &Value) -> Result<Value> {
        let work = &input["work_ref"];
        self.work_record(work, None)?;
        let mut rows = Vec::new();
        let directory = work_change_reference_directory(work)?;
        let files = match self.store.entries(&directory) {
            Ok(files) => files,
            Err(error) if error.code == "not_found" => Vec::new(),
            Err(error) => return Err(error),
        };
        for file in files {
            let Some(id) = file
                .strip_suffix(".json")
                .filter(|id| id.starts_with("workchange_"))
            else {
                continue;
            };
            let reference = self.store.json(&format!("{directory}/{file}"))?;
            let (record, sha) = self.read_work_change(id)?;
            ensure(
                reference == json!({"change_id":id,"sha256":sha}) && record["work_ref"] == *work,
                "hetu.integrity_failure",
                "作品变更目录与原记录不一致。",
            )?;
            ensure(
                record["schema_version"] == "1.0.0",
                "unsupported_version",
                "作品变更记录版本不受支持。",
            )?;
            let documents = record["documents"].as_array().ok_or_else(|| {
                Error::new("hetu.integrity_failure", "作品变更缺少文稿修订列表。")
            })?;
            let document_ids: Vec<_> = documents
                .iter()
                .map(|pair| text(&pair["after"], "document_id"))
                .collect::<Result<_>>()?;
            if input["document_id"]
                .as_str()
                .is_some_and(|id| !document_ids.contains(&id))
            {
                continue;
            }
            rows.push(json!({
                "change_ref":reference,"created_at":record["created_at"],
                "restores":record["restores"],"document_ids":document_ids,
                "structure_changed":record.get("structure").is_some(),
                "canon_changed":record.get("canon").is_some(),
                "resource_count":record["resource_changes"].as_array().map_or(0, Vec::len),
                "media_count":record["media_changes"].as_array().map_or(0, Vec::len),
                "plugin_count":record["plugin_changes"].as_array().map_or(0, Vec::len),
                "resource_usage_count":record["resource_usages"].as_array().map_or(0, Vec::len)
            }));
        }
        self.record_page(input, rows, "changes")
    }

    pub(super) fn get_work_change(&self, input: &Value) -> Result<Value> {
        Ok(json!({"change_ref":input["change_ref"],"change":self.work_change_record(input)?}))
    }

    fn pending_work_change_restore(&self, input: &Value) -> Result<(PendingChange, Vec<Value>)> {
        let record = self.work_change_record(input)?;
        let work = &input["work_ref"];
        let current_work = self.editable_change_work(work)?;
        let documents = record["documents"]
            .as_array()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "作品变更缺少原文稿修订。"))?;
        ensure(
            !documents.is_empty()
                || record.get("structure").is_some()
                || record.get("canon").is_some()
                || record.get("resource_changes").is_some()
                || record.get("resource_usages").is_some()
                || record.get("media_changes").is_some()
                || record.get("plugin_changes").is_some(),
            "hetu.integrity_failure",
            "作品变更缺少原修订。",
        )?;
        let mut pending = Vec::with_capacity(documents.len());
        let mut staged_bytes = 0usize;
        for pair in documents {
            let current = self.fixed_editable_document(work, &pair["after"], true)?;
            let before = self.fixed_editable_document(work, &pair["before"], false)?;
            ensure(
                current["document"]["document_id"] == before["document"]["document_id"]
                    && current["revision"]["parent_revision_id"]
                        == before["revision"]["revision_id"],
                "hetu.integrity_failure",
                "作品变更记录的前后修订无法对应。",
            )?;
            let content = text(&before, "content")?.to_owned();
            staged_bytes += content.len();
            ensure(
                staged_bytes <= MAX_STAGED_CONTENT_BYTES,
                "hetu.budget_exceeded",
                "本组恢复正文超过 16 MiB。",
            )?;
            pending.push(PendingDocument { current, content });
        }
        let mut novel_directory = None;
        let mut episode_directory = None;
        let structure = if let Some(revisions) = record.get("structure") {
            ensure(
                self.work_revision_ref(work, &current_work)? == revisions["after"],
                "revision_conflict",
                "作品目录已有后续改动，整组恢复已暂停。",
            )?;
            ensure(
                revisions["before"]["work_ref"] == *work,
                "forbidden",
                "原目录不属于当前作品。",
            )?;
            let previous = self.fixed_work_record(&revisions["before"])?;
            ensure(
                current_work["previous_sha256"] == revisions["before"]["sha256"]
                    || (revisions.get("episode_layout").is_some() && revisions["before"] == revisions["after"]),
                "hetu.integrity_failure",
                "作品目录的前后修订无法对应。",
            )?;
            if revisions.get("novel_layout").is_some() {
                ensure(
                    work["kind"] == "novel",
                    "hetu.integrity_failure",
                    "原目录类型与记录不符。",
                )?;
                novel_directory =
                    Some(self.restore_novel_directory(&current_work, &previous, revisions)?);
                None
            } else if revisions.get("episode_layout").is_some() {
                episode_directory =
                    Some(self.restore_episode_directory(work, &current_work, &previous, revisions)?);
                None
            } else {
                Some(self.pending_structure(
                    work,
                    &current_work,
                    &structure_order(work, &previous)?,
                )?)
            }
        } else {
            None
        };
        let canon = record
            .get("canon")
            .map(|revisions| self.pending_canon_restore(work, revisions))
            .transpose()?;
        let resource_changes = match record["resource_changes"].as_array() {
            Some(resources) => self.restore_resource_changes(
                work, resources, record["resource_usages"].as_array().map_or(&[], Vec::as_slice),
            )?,
            None => Vec::new(),
        };
        let resource_usages = match record["resource_usages"].as_array() {
            Some(usages) => self.restore_work_resource_usages(work, usages, documents, &pending, &resource_changes)?,
            None => Vec::new(),
        };
        let media_changes = match record["media_changes"].as_array() {
            Some(entries) => self.restore_work_media_changes(work, entries, episode_directory.as_ref())?,
            None => Vec::new(),
        };
        let (plugin_changes, plugin_review) = self.restore_plugin_work_changes(work, &record["plugin_changes"],
            input["plugin_candidates"].as_array().map_or(&[], Vec::as_slice))?;
        Ok((PendingChange {
            documents: pending,
            structure,
            novel_directory,
            episode_directory,
            canon,
            resource_changes,
            resource_usages,
            media_changes,
            plugin_changes,
            professional_calculations: Vec::new(),
        }, plugin_review))
    }

    pub(super) fn restore_work_change(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let (pending, _) = self.pending_work_change_restore(input)?;
        self.stage_work_change(input, pending, Some(&input["change_ref"]), changes)
    }
}
