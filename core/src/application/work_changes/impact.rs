//! 从已登记的改编、媒体和专业来源中核对固定选区或资料用法的影响。
use super::*;
mod media_origin;

const MAX_IMPACT_BYTES: usize = 24 * 1024;
const MAX_IMPACT_ROWS: usize = 4;
const MAX_DIRECTORY_CHECKS: usize = 24;
const MAX_PLUGIN_DIRECTORY_CHECKS: usize = 8;
const MAX_MEDIA_VISITS: usize = 128;
const MAX_MEDIA_DEPTH: usize = 12;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum SourceCoverage {
    Partial,
    Complete,
}

#[derive(Clone, Copy)]
enum SceneSource<'a> {
    Passage { document: &'a Value, start: usize, end: usize },
    Canon(&'a Value),
}

struct ForwardMediaScope<'a> {
    video: &'a Value,
    drama: &'a Value,
    drama_owner: &'a Kernel,
    scenes: &'a [&'a Value],
    include_coverage: bool,
}

fn overlaps(left: &Value, right: &Value) -> bool {
    left["start_tick"].as_u64().unwrap_or(0) < right["end_tick"].as_u64().unwrap_or(0)
        && right["start_tick"].as_u64().unwrap_or(0) < left["end_tick"].as_u64().unwrap_or(0)
}

pub(super) fn script_work(path: &Value) -> &Value {
    if path["direction"] == "upstream" {
        &path["production"]["source_ref"]["work_ref"]
    } else {
        &path["adaptation"]["target_ref"]["work_ref"]
    }
}

fn covers(mut intervals: Vec<(u64, u64)>, start: u64, end: u64) -> bool {
    intervals.sort_unstable();
    let mut covered_until = start;
    for (left, right) in intervals {
        if left > covered_until {
            break;
        }
        covered_until = covered_until.max(right);
        if covered_until >= end {
            return true;
        }
    }
    false
}

fn uncovered_ranges(mut intervals: Vec<(u64, u64)>, start: u64, end: u64) -> Vec<(u64, u64)> {
    let mut gaps = Vec::new();
    let mut covered_until = start;
    intervals.sort_unstable();
    for (left, right) in intervals {
        if covered_until < left {
            gaps.push((covered_until, left));
        }
        covered_until = covered_until.max(right);
    }
    if covered_until < end {
        gaps.push((covered_until, end));
    }
    gaps
}

fn media_gaps(intervals: Vec<(u64, u64)>, start: u64, end: u64) -> Vec<Value> {
    uncovered_ranges(intervals, start, end).into_iter()
        .map(|(left, right)| json!({"start_tick":left,"end_tick":right}))
        .collect()
}

fn passage_coverage(scripts: &[Value], source: &Value, scenes: &[&Value]) -> Result<Value> {
    if scripts.iter().all(|script| script["status"] == "archived") {
        return Ok(json!({"status":"not_checked","gaps":[]}));
    }
    let start = integer(source, "byte_start")?;
    let end = integer(source, "byte_end")?;
    let quote = text(source, "quote")?;
    let mut intervals = Vec::new();
    for range in scenes.iter().flat_map(|scene| scene["source_ranges"].as_array().into_iter().flatten()) {
        let left = start.max(integer(range, "byte_start")?);
        let right = end.min(integer(range, "byte_end")?);
        if left < right {
            intervals.push((left, right));
        }
    }
    let missing = uncovered_ranges(intervals, start, end);
    let status = if missing.is_empty() {
        "complete"
    } else if missing.as_slice() == [(start, end)] {
        "unmapped"
    } else {
        "partial"
    };
    let gaps = missing.into_iter().map(|(left, right)| {
        let excerpt = quote.get((left - start) as usize..(right - start) as usize)
            .ok_or_else(|| Error::new("hetu.integrity_failure", "登记范围没有落在原文 UTF-8 边界。"))?;
        Ok(json!({"byte_start":left,"byte_end":right,"quote":excerpt}))
    }).collect::<Result<Vec<_>>>()?;
    Ok(json!({"status":status,"gaps":gaps}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passage_coverage_keeps_only_gaps_inside_the_fixed_quote() {
        let source = json!({"byte_start":10,"byte_end":32,"quote":"灯塔亮🌿渡船来"});
        let scene = json!({
            "source_ranges":[
                {"byte_start":23,"byte_end":40},
                {"byte_start":13,"byte_end":19},
                {"byte_start":7,"byte_end":16}
            ]
        });
        let scripts = [json!({"status":"registered"})];
        let coverage = passage_coverage(&scripts, &source, &[&scene]).unwrap();
        assert_eq!(coverage, json!({"status":"partial","gaps":[
            {"byte_start":19,"byte_end":23,"quote":"🌿"}
        ]}));
    }
}

impl Kernel {
    pub(in crate::application) fn lock_external_impact_owners(
        &self, write: bool,
    ) -> Result<Vec<crate::infrastructure::store::Lock>> {
        let mut locked = BTreeSet::new();
        let mut guards = Vec::new();
        for owner in &self.external_impact_owners {
            owner.check_task_session()?;
            if !locked.insert(owner.root_path()) {
                continue;
            }
            if write {
                // 外部写锁为非阻塞。反向方案同时开始时以忙退出，避免相互等待。
                let guard = owner.store.lock()?;
                owner.store.recover()?;
                guards.push(guard);
            } else {
                guards.push(owner.store.read_lock()?);
            }
        }
        Ok(guards)
    }

    pub(in crate::application) fn impact_owner(&self, work: &Value) -> Result<&Self> {
        if work["workspace_id"] == self.scope() {
            return Ok(self);
        }
        for owner in &self.external_impact_owners {
            if owner.execution_work.as_ref() == Some(work)
                || owner.management_grant.as_ref().is_some_and(|binding| binding["work_ref"] == *work)
            {
                ensure(owner.granted_work()?.as_ref() == Some(work), "forbidden", "关联作品授权已变化。")?;
                return Ok(owner);
            }
        }
        Err(Error::new("forbidden", "缺少关联终点的精确作品授权。"))
    }

    pub(in crate::application) fn impact_target_works(impact: &Value) -> Vec<Value> {
        let mut works = Vec::new();
        for path in impact.as_array().into_iter().flatten() {
            for key in ["drama_work_ref", "video_work_ref"] {
                if let Some(work) = path["registered_targets"].get(key)
                    && !works.contains(work)
                {
                    works.push(work.clone());
                }
            }
            for relation in ["adaptation", "production"] {
                if let Some(link) = path.get(relation) {
                    let endpoint = if path["direction"] == "upstream" { "source_ref" } else { "target_ref" };
                    let work = &link[endpoint]["work_ref"];
                    if !works.contains(work) {
                        works.push(work.clone());
                    }
                }
            }
            for candidate in path["scene_candidates"].as_array().into_iter().flatten() {
                let work = &candidate["work_ref"];
                if !works.contains(work) {
                    works.push(work.clone());
                }
            }
        }
        works
    }

    pub(in crate::application) fn can_read_work_impact(&self) -> Result<bool> {
        Ok(self.has_workspace_authority() && self.granted_work()?.is_none())
    }

    pub(in crate::application) fn has_exact_impact_read(&self, work: &Value) -> Result<bool> {
        if work["workspace_id"] != self.scope() {
            return Ok(self.impact_owner(work).is_ok());
        }
        let Some(binding) = self.impact_read_bindings.iter().find(|binding| binding["work_ref"] == *work) else {
            return Ok(false);
        };
        crate::collaboration::authoring::check_management(binding, &self.workspace_path, None)?;
        Ok(true)
    }

    pub(in crate::application) fn can_read_fixed_impact(&self, impact: &Value) -> Result<bool> {
        let works = Self::impact_target_works(impact);
        if works.is_empty() {
            return self.can_read_work_impact();
        }
        self.can_read_impact_works(&works)
    }

    pub(in crate::application) fn can_read_impact_works(&self, works: &[Value]) -> Result<bool> {
        let local_author = self.can_read_work_impact()?;
        for work in works {
            if local_author && work["workspace_id"] == self.scope() {
                continue;
            }
            if !self.has_exact_impact_read(work)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(in crate::application) fn require_impact_receipt_access(&self, impact: &Value) -> Result<()> {
        ensure(
            self.can_read_fixed_impact(impact)?,
            "forbidden",
            "请提供覆盖原方案全部关联终点的有效作品授权。",
        )
    }

    pub(in crate::application) fn check_impact_operation_receipt(&self, record: &Value) -> Result<()> {
        if let Some(impact) = record["result"]["data"]["work_change_review"].get("impact") {
            self.require_impact_receipt_access(impact)?;
        }
        if record["action"] == "hetu.work_changes.methods.save"
            && record["result"]["data"]["record"]["replay_sha256"].is_string()
            && !self.can_read_work_impact()?
        {
            self.read_work_change_method_snapshot(&record["result"]["data"]["record"])?;
        }
        let result = &record["result"]["data"];
        let related_works = if record["action"] == "hetu.work_changes.methods.record_use" {
            let usage = self.read_work_change_method_use(&result["record"]["work_ref"], &result["use_ref"])?;
            Self::method_use_related_works(&usage)?.to_vec()
        } else if result["action"] == "hetu.work_changes.methods.record_use"
            && result["proposal_id"].is_string()
        {
            let (proposal, _) = self.read_proposal(result)?;
            Self::method_use_related_works(&proposal["fixed"])?.to_vec()
        } else {
            return Ok(());
        };
        self.require_method_use_access(&related_works)?;
        Ok(())
    }

    pub(super) fn work_impact(
        &self,
        work: &Value,
        selected: &[Value],
        usages: &[Value],
        paths: &[Value],
        selection: &Value,
        current_canon: &Value,
    ) -> Result<Value> {
        ensure(
            self.can_read_work_impact()? || !self.impact_read_bindings.is_empty()
                || !self.external_impact_owners.is_empty(),
            "forbidden",
            "影响路径需要当前工作区的跨作品读取范围。",
        )?;
        let mut impact = Vec::with_capacity(paths.len());
        let mut size = 0usize;
        let mut visits = 0;
        for path in paths {
            let remaining = MAX_IMPACT_ROWS - impact.len();
            ensure(remaining > 0, "hetu.budget_exceeded", "本次影响核对最多四条登记路径，请缩小范围。")?;
            let from_media = path.get("media_origin").is_some();
            ensure(
                if from_media { work["kind"] == "video" } else { work["kind"] == "novel" },
                "invalid_input",
                "请从视频选择固定媒体，或从小说选择原文、资料用法或设定。",
            )?;
            let rows = if from_media {
                vec![self.work_impact_from_media(work, path, &mut visits)?]
            } else if path.get("canon_entity_ref").is_some() {
                self.work_impact_from_canon(work, path, selection, current_canon, remaining, &mut visits)?
            } else if let Some(targets) = path.get("registered_targets") {
                vec![self.work_impact_for_registered_targets(work, selected, path, targets, &mut visits)?]
            } else {
                let usage = path["resource_usage_id"].as_str().map(|id| {
                    usages.iter().find(|entry| entry["usage_ref"]["usage_id"] == id)
                        .ok_or_else(|| Error::new("forbidden", "请先选入影响路径的资料用法及所属对象。"))
                }).transpose()?;
                vec![self.work_impact_path(work, selected, usage, path, None, &mut visits)?]
            };
            for (index, mut row) in rows.into_iter().enumerate() {
                if let Some(candidates) = path["scene_candidates"].as_array().filter(|_| index == 0) {
                    row["scene_candidates"] = json!(self.impact_scene_candidates(candidates)?);
                }
                size += bytes(&row)?.len();
                ensure(
                    size <= MAX_IMPACT_BYTES,
                    "hetu.budget_exceeded",
                    "影响路径超过预算，请缩小范围。",
                )?;
                impact.push(row);
            }
        }
        Ok(json!(impact))
    }

    fn work_impact_for_registered_targets(
        &self,
        work: &Value,
        selected: &[Value],
        path: &Value,
        targets: &Value,
        visits: &mut usize,
    ) -> Result<Value> {
        let drama = &targets["drama_work_ref"];
        let video = targets.get("video_work_ref");
        ensure(
            drama["kind"] == "drama" && video.is_none_or(|video| video["kind"] == "video"),
            "invalid_input",
            "请选择剧本及其可选的视频作品。",
        )?;
        let works = std::iter::once(drama).chain(video).cloned().collect::<Vec<_>>();
        ensure(
            self.can_read_impact_works(&works)?,
            "forbidden",
            "请提供所选剧本和视频的精确作品授权。",
        )?;
        let drama_owner = self.impact_owner(drama)?;
        let video_owner = video.map(|target| self.impact_owner(target)).transpose()?;
        drama_owner.work_record(drama, None)?;
        if let Some((owner, video)) = video_owner.zip(video) {
            owner.work_record(video, None)?;
        }
        let mut resolved = path.clone();
        let mut coverage = targets.clone();
        let adaptation = drama_owner.single_active_work_link(work, drama, "adaptation")?;
        let has_adaptation = adaptation.is_some();
        coverage["adaptation_status"] = json!(if has_adaptation { "found" } else { "missing" });
        if let Some(adaptation) = adaptation {
            resolved["adaptation_link_id"] = json!(adaptation);
        }
        if let Some((owner, video)) = video_owner.zip(video) {
            coverage["production_status"] = json!("not_checked");
            if has_adaptation {
                let production = owner.single_active_work_link(drama, video, "production")?;
                coverage["production_status"] = json!(if production.is_some() { "found" } else { "missing" });
                if let Some(production) = production {
                    resolved["production"] = json!({"link_id":production});
                }
            }
        }
        let mut row = self.work_impact_path(work, selected, None, &resolved, None, visits)?;
        if row["status"] == "candidate_review" {
            row["status"] = json!("no_adaptation_link");
        }
        row["registered_targets"] = coverage;
        Ok(row)
    }

    fn impact_scene_candidates(&self, candidates: &[Value]) -> Result<Vec<Value>> {
        let mut seen = BTreeSet::new();
        candidates.iter().map(|candidate| {
            let work = &candidate["work_ref"];
            ensure(
                work["kind"] == "drama" && self.can_read_impact_works(std::slice::from_ref(work))?,
                "forbidden", "请提供待核对场次所属剧本的精确读取范围。",
            )?;
            let reference = &candidate["document_ref"];
            let range = &candidate["range"];
            ensure(
                seen.insert(serde_json_canonicalizer::to_vec(&json!([work, reference, range]))?),
                "invalid_input", "待核对场次重复。",
            )?;
            let reason = text(candidate, "reason")?.trim();
            ensure(!reason.is_empty(), "invalid_input", "请说明待核对场次与所选依据的关系。")?;
            let owner = self.impact_owner(work)?;
            let scene = owner.fixed_media_script_scene(candidate)?;
            let document = owner.document(text(reference, "document_id")?)?;
            let project = owner.work_record(work, None)?;
            let (episode, _, _) =
                owner.read_drama_episode(text(&document, "drama_episode_id")?, None)?;
            Ok(json!({
                "work_ref":work,"work_title":project["title"],"document_title":document["title"],
                "scene":scene,"reason":reason,"current_revision_id":document["current_revision_id"],
                "archived":document["archived"] == true || episode["archived"] == true
            }))
        }).collect()
    }

    fn work_impact_from_canon(
        &self,
        work: &Value,
        path: &Value,
        selection: &Value,
        current: &Value,
        remaining: usize,
        visits: &mut usize,
    ) -> Result<Vec<Value>> {
        let entity = &path["canon_entity_ref"];
        ensure(entity["work_ref"] == *work, "forbidden", "请选择当前作品自己的设定。")?;
        let fixed = json!({"work_ref":work,"blueprint_id":entity["blueprint_id"],
            "revision":entity["blueprint_revision"]});
        let (blueprint, sha) = self.source_blueprint(&fixed)?;
        ensure(entity["blueprint_sha256"] == sha, "hetu.stale_evidence", "设定引用摘要不一致。")?;
        let item = resources::blueprint_entity(&blueprint, entity)
            .ok_or_else(|| Error::new("invalid_input", "实体不在所选设定修订中。"))?;
        let title = item["name"].as_str().or_else(|| item["title"].as_str())
            .ok_or_else(|| Error::new("hetu.integrity_failure", "固定设定实体缺少名称。"))?;
        let basis = json!({"title":title,"entity_ref":entity,"current_blueprint_ref":current,
            "archived":item["archived"] == true});
        let stale = current["sha256"] != sha || basis["archived"] == true;
        if path.get("adaptation_link_id").is_none() {
            let status = if stale { "canon_revision_changed" } else { "candidate_review" };
            return Ok(vec![json!({"source":{"title":title,"canon_entity":basis},"status":status,
                "scripts":[],"media":[],"plugin_objects":[]})]);
        }
        if path["canon_source"] == "registered_scene" {
            let adaptation = self.impact_link(work, text(path, "adaptation_link_id")?, "adaptation")?;
            let mut row = json!({"source":{"title":title,"canon_entity":basis,"canon_source":"registered_scene"},
                "adaptation":adaptation,"scripts":[],"media":[],"plugin_objects":[]});
            if adaptation["archived"] == true {
                row["status"] = json!("archived");
            } else if !matches!(entity["kind"].as_str(), Some("location" | "character")) {
                row["status"] = json!("canon_scene_kind_unregistered");
            } else {
                row = self.complete_impact_path(path, row, SceneSource::Canon(entity), visits)?;
                if stale || row["scripts"].as_array().unwrap().iter().any(|script| script["status"] == "canon_revision_changed") {
                    row["status"] = json!("canon_revision_changed");
                }
            }
            return Ok(vec![row]);
        }
        let usages = self.canon_impact_usages(work, entity, selection, remaining)?;
        if usages.is_empty() {
            let adaptation = self.impact_link(work, text(path, "adaptation_link_id")?, "adaptation")?;
            let status = if adaptation["archived"] == true {
                "archived"
            } else if stale {
                "canon_revision_changed"
            } else {
                "no_registered_canon_usage"
            };
            return Ok(vec![json!({"source":{"title":title,"canon_entity":basis},"status":status,
                "adaptation":adaptation,"scripts":[],"media":[],"plugin_objects":[]})]);
        }
        usages.into_iter().map(|(document, usage)| {
            let mut evidence = basis.clone();
            evidence["registered_ref"] = usage["registered_canon_ref"].clone();
            self.work_impact_path(work, &[document], Some(&usage), path, Some(evidence), visits)
        }).collect()
    }

    fn impact_link(&self, from: &Value, link_id: &str, relation: &str) -> Result<Value> {
        self.impact_link_in_direction(from, link_id, relation, false)
    }

    fn impact_link_in_direction(&self, from: &Value, link_id: &str, relation: &str, upstream: bool) -> Result<Value> {
        let mut link = if upstream {
            self.impact_owner(from)?.work_link_evidence(from, link_id)?
        } else {
            let mut candidates = std::iter::once(self).chain(&self.external_impact_owners);
            candidates.find_map(|owner| {
                match owner.work_link_evidence(from, link_id) {
                    Ok(link) if owner.granted_work().is_ok_and(|scope| {
                        std::ptr::eq(owner, self) || scope.as_ref() == Some(&link["target_ref"]["work_ref"])
                    }) => Some(Ok(link)),
                    Ok(_) => None,
                    Err(error) if matches!(error.code, "not_found" | "forbidden") => None,
                    Err(error) => Some(Err(error)),
                }
            }).transpose()?.ok_or_else(|| Error::new("forbidden", "缺少该来源关系或其目标作品的读取范围。"))?
        };
        ensure(
            link["direction"] == if upstream { "incoming" } else { "outgoing" }
                && link["relation"] == relation,
            "invalid_input",
            "关联类型或方向与影响路径不符。",
        )?;
        let endpoint = if upstream { "source_ref" } else { "target_ref" };
        let target = &link[endpoint]["work_ref"];
        ensure(target["workspace_id"] == self.scope() && self.can_read_work_impact()?
            || self.has_exact_impact_read(target)?,
            "forbidden", "缺少关联终点的精确作品授权。")?;
        if link["archived"] == false {
            for key in ["source_ref", "target_ref"] {
                let fixed = &link[key];
                self.impact_owner(&fixed["work_ref"])?.fixed_work_record(fixed)?;
            }
            let owner = self.impact_owner(target)?;
            let current = owner.work_record(target, None)?;
            let current_field = if upstream { "current_source_ref" } else { "current_target_ref" };
            link[current_field] = owner.work_revision_ref(target, &current)?;
        }
        Ok(link)
    }

    fn work_impact_path(
        &self,
        work: &Value,
        selected: &[Value],
        usage: Option<&Value>,
        path: &Value,
        canon: Option<Value>,
        visits: &mut usize,
    ) -> Result<Value> {
        let target = usage.map_or(&path["document_ref"], |usage| &usage["target_ref"]);
        let current = selected
            .iter()
            .find(|item| item["document_id"] == target["document_id"])
            .ok_or_else(|| Error::new("forbidden", "请先选入影响路径的小说文稿。"))?;
        let (document, fixed) = if let Some(usage) = usage {
            let target = &usage["target_ref"];
            let fixed = self.document_content(
                text(target, "document_id")?, Some(text(target, "revision_id")?),
            )?;
            (document_moves::reference(&fixed), fixed)
        } else {
            (path["document_ref"].clone(), self.historical_change_document(work, &path["document_ref"])?)
        };
        let range = usage.map_or(path, |usage| &usage["target_ref"]);
        let start = usize::try_from(integer(range, "byte_start")?)
            .map_err(|_| Error::new("invalid_range", "小说选区超出原文。"))?;
        let end = usize::try_from(integer(range, "byte_end")?)
            .map_err(|_| Error::new("invalid_range", "小说选区超出原文。"))?;
        let quote = text(&fixed, "content")?
            .get(start..end)
            .filter(|quote| canon.is_some() || !quote.is_empty())
            .ok_or_else(|| Error::new("invalid_range", "请使用小说的非空 UTF-8 选区。"))?;
        ensure(
            quote.len() <= 2048,
            "hetu.budget_exceeded",
            "影响核验每个原文选区最多 2048 字节。",
        )?;
        let mut row = json!({"source":{"document_ref":document,"title":fixed["document"]["title"],
            "byte_start":start,"byte_end":end,"quote":quote},
            "scripts":[],"media":[],"plugin_objects":[]});
        if let Some(link_id) = path["adaptation_link_id"].as_str() {
            row["adaptation"] = self.impact_link(work, link_id, "adaptation")?;
        }
        let canon_stale = canon.as_ref().is_some_and(|basis| {
            basis["archived"] == true
                || basis["current_blueprint_ref"]["sha256"] != basis["entity_ref"]["blueprint_sha256"]
                || basis["registered_ref"] != basis["entity_ref"]
        });
        if let Some(evidence) = canon {
            row["source"]["canon_entity"] = evidence;
            row["source"]["current_ref"] = current.clone();
        }
        if let Some(usage) = usage {
            let resource = self.resource_usage_source(&usage["resource_ref"])?;
            row["source"]["resource_usage"] = json!({
                "usage_ref":usage["usage_ref"],"resource_ref":usage["resource_ref"],
                "title":resource["title"],"role":usage["role"]
            });
            if let Some(reference) = usage.get("current_resource_ref") {
                row["source"]["resource_usage"]["current_resource_ref"] = reference.clone();
            }
            if usage["archived"] == true || usage["stale_resource"] == true {
                row["status"] = json!(if usage["archived"] == true {
                    "resource_usage_archived"
                } else {
                    "resource_revision_changed"
                });
                return Ok(row);
            }
        }
        if row["adaptation"]["archived"] == true {
            row["status"] = json!("archived");
            return Ok(row);
        }
        if canon_stale {
            row["status"] = json!("canon_revision_changed");
            return Ok(row);
        }
        if *current != document {
            row["status"] = json!("source_revision_changed");
            row["source"]["current_ref"] = current.clone();
            return Ok(row);
        }
        if quote.is_empty() {
            row["status"] = json!("resource_usage_without_span");
            return Ok(row);
        }
        if row.get("adaptation").is_none() {
            row["status"] = json!("candidate_review");
            return Ok(row);
        }
        let source = SceneSource::Passage { document: &document, start, end };
        self.complete_impact_path(path, row, source, visits)
    }

    fn complete_impact_path(
        &self,
        path: &Value,
        mut row: Value,
        source: SceneSource<'_>,
        visits: &mut usize,
    ) -> Result<Value> {
        let adaptation = row["adaptation"].clone();
        let drama = &adaptation["target_ref"]["work_ref"];
        let owner = self.impact_owner(drama)?;
        let script_ids = owner.impact_script_ids(drama, &path["script_document_ids"])?;
        row["script_scope"] = json!(if path.get("script_document_ids").is_some() {
            "selected"
        } else {
            "episode_directory"
        });
        let scripts = script_ids
            .iter()
            .map(|id| owner.impact_script(drama, id, source, &adaptation))
            .collect::<Result<Vec<_>>>()?;
        let scenes: Vec<_> = scripts
            .iter()
            .flat_map(|script| script["scenes"].as_array().into_iter().flatten())
            .collect();
        if path["include_passage_coverage"] == true {
            row["passage_coverage"] = passage_coverage(&scripts, &row["source"], &scenes)?;
        }
        let discover_plugins = path["discover_plugin_objects"] == true;
        let (mut plugins, script_scope) = owner.impact_script_plugins(drama, path, &scenes)?;
        if discover_plugins {
            row["plugin_scope"] = json!({"script":script_scope});
        }
        if let Some(production) = path.get("production") {
            let link = self.impact_link(drama, text(production, "link_id")?, "production")?;
            if link["archived"] == false {
                let video = &link["target_ref"]["work_ref"];
                let owner = self.impact_owner(video)?;
                let references = owner.impact_media_refs(video, &production["media_ids"])?;
                row["media_scope"] = json!(if production.get("media_ids").is_some() {
                    "selected"
                } else {
                    "active_episode_media"
                });
                let scope = ForwardMediaScope {video, drama, drama_owner: self.impact_owner(drama)?,
                    scenes: &scenes, include_coverage: path["include_media_coverage"] == true};
                let mut matched_assets = Vec::new();
                let media = references
                    .iter()
                    .map(|reference| owner.impact_media(
                        reference, &scope, None, 0, visits, &mut matched_assets,
                    ))
                    .collect::<Result<Vec<_>>>()?;
                let (video_plugins, video_scope) = owner.impact_plugins(
                    video,
                    production.get("plugin_objects"),
                    discover_plugins,
                    |source| {
                        if source["kind"] != "asset" {
                            return None;
                        }
                        matched_assets.iter().filter(|(asset, _)| {
                            ["asset_id", "revision", "sha256"]
                                .into_iter()
                                .all(|field| source[field] == asset[field])
                        }).map(|(_, coverage)| *coverage).max()
                    },
                )?;
                plugins.extend(video_plugins);
                if discover_plugins {
                    row["plugin_scope"]["video"] = json!(video_scope);
                }
                row["media"] = json!(media);
            }
            row["production"] = link;
        }
        row["status"] = json!(if scenes.is_empty() {
            "no_matching_scene"
        } else {
            "registered"
        });
        row["plugin_objects"] = json!(plugins);
        row["scripts"] = json!(scripts);
        Ok(row)
    }

    fn impact_script_ids(&self, work: &Value, selected: &Value) -> Result<Vec<String>> {
        if let Some(ids) = selected.as_array() {
            return Ok(ids
                .iter()
                .map(|id| id.as_str().unwrap().to_owned())
                .collect());
        }
        let project = self.work_record(work, None)?;
        let episodes = project["episode_refs"].as_array().unwrap();
        ensure(
            episodes.len() <= MAX_DIRECTORY_CHECKS,
            "hetu.budget_exceeded",
            "改编项目的分集较多，请明确选择要核对的剧本。",
        )?;
        episodes
            .iter()
            .map(|id| {
                let (episode, _, _) = self.read_drama_episode(id.as_str().unwrap(), None)?;
                ensure(
                    episode["project_id"] == work["object_id"],
                    "hetu.integrity_failure",
                    "分集不属于改编项目。",
                )?;
                Ok(text(&episode, "document_id")?.to_owned())
            })
            .collect()
    }

    fn impact_media_refs(&self, work: &Value, selected: &Value) -> Result<Vec<Value>> {
        if let Some(ids) = selected.as_array() {
            return ids
                .iter()
                .map(|id| self.current_video_media_reference(work, id.as_str().unwrap()))
                .collect();
        }
        let page = self.list_video_media(&json!({"work_ref":work,"limit":MAX_DIRECTORY_CHECKS}))?;
        ensure(
            page["next_cursor"].is_null(),
            "hetu.budget_exceeded",
            "视频项目的成果较多，请明确选择要核对的媒体。",
        )?;
        Ok(page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["media_ref"].clone())
            .collect())
    }

    fn impact_script(
        &self,
        work: &Value,
        id: &str,
        source: SceneSource<'_>,
        adaptation: &Value,
    ) -> Result<Value> {
        let current = self.document_content(id, None)?;
        let document = &current["document"];
        ensure(
            document["draft_source_id"].is_null()
                && self.document_work_ref(document)?.as_ref() == Some(work),
            "forbidden",
            "所选场次文稿不属于该改编作品。",
        )?;
        let (episode, episode_sha, _) =
            self.read_drama_episode(text(document, "drama_episode_id")?, None)?;
        let mut result = json!({"title":document["title"],"current_ref":document_moves::reference(&current),
            "episode_ref":{"episode_id":episode["episode_id"],"revision":episode["revision"],"sha256":episode_sha},
            "status":"no_mapping","scenes":[]});
        if episode["archived"] == true || document["archived"] == true {
            result["status"] = json!("archived");
            return Ok(result);
        }
        let registered_passages = if let SceneSource::Passage { document, start, end } = source {
            self.impact_registered_passages(work, id, document, (start, end),
                &adaptation["passage_mappings"], &mut result)?
        } else {
            false
        };
        if let SceneSource::Canon(entity) = source
            && self.impact_registered_canon(work, id, entity, &adaptation["canon_mappings"], &mut result)?
        {
            return Ok(result);
        }
        if document["structure_origin"].is_null() {
            return Ok(result);
        }
        let (mapping, skeleton, blueprint) = self.fixed_script_mapping(id, &current)?;
        let mapped = self.document_content(id, Some(text(&mapping, "revision_id")?))?;
        let mapped_ref = document_moves::reference(&mapped);
        let content = text(&mapped, "content")?;
        let scenes = domain::fountain::scenes(content);
        let uses_old_revision = match source {
            SceneSource::Passage { document, .. } => {
                let source_id = text(document, "document_id")?;
                let source_rev = text(document, "revision_id")?;
                ensure(
                    skeleton.source_revisions.iter()
                        .filter(|reference| reference.document_id == source_id && reference.revision_id == source_rev)
                        .all(|reference| reference.sha256 == document["sha256"]),
                    "hetu.integrity_failure",
                    "改编骨架对同一原文修订的摘要不一致。",
                )?;
                skeleton.source_revisions.iter()
                    .any(|reference| reference.document_id == source_id && reference.revision_id != source_rev)
            }
            SceneSource::Canon(entity) => {
                if blueprint["blueprint_id"] != entity["blueprint_id"] {
                    result["status"] = json!("other_canon");
                    return Ok(result);
                }
                result["registered_canon_ref"] = blueprint.clone();
                blueprint["sha256"] != entity["blueprint_sha256"]
            }
        };
        let skeleton_scenes: BTreeMap<_, _> = skeleton
            .episodes
            .iter()
            .flat_map(|episode| &episode.scenes)
            .map(|scene| (scene.scene_id.as_str(), scene))
            .collect();
        let headings: BTreeMap<_, _> = scenes
            .iter()
            .map(|scene| (scene.heading_start, scene))
            .collect();
        let mut matches = Vec::new();
        for heading in mapping["scenes"].as_array().unwrap() {
            let skeleton_scene = skeleton_scenes[text(heading, "scene_id")?];
            let evidence = match source {
                SceneSource::Passage { document, start, end } => {
                    let ranges: Vec<_> = skeleton_scene.source_refs.iter().filter(|reference| {
                        reference.document_id == document["document_id"]
                            && reference.revision_id == document["revision_id"]
                            && reference.byte_start < end && start < reference.byte_end
                    }).map(|reference| json!({"byte_start":reference.byte_start,"byte_end":reference.byte_end})).collect();
                    if ranges.is_empty() {
                        continue;
                    }
                    ("source_ranges", json!(ranges))
                }
                SceneSource::Canon(entity) => {
                    let id = text(entity, "entity_id")?;
                    let registered_as = if entity["kind"] == "location" && skeleton_scene.location_ref.as_deref() == Some(id) {
                        "location"
                    } else if entity["kind"] == "character" && skeleton_scene.character_refs.iter().any(|reference| reference == id) {
                        "character"
                    } else {
                        continue;
                    };
                    ("canon_registration", json!(registered_as))
                }
            };
            let scene = headings
                .get(&(integer(heading, "byte_start")? as usize))
                .ok_or_else(|| {
                    Error::new("hetu.integrity_failure", "固定剧本未识别出映射场次。")
                })?;
            let mut found = json!({"document_ref":mapped_ref,"scene_id":heading["scene_id"],
                "episode_number":heading["episode_number"],"scene_number":heading["scene_number"],
                "heading":scene.heading,
                "range":{"byte_start":scene.byte_start,"byte_end":scene.byte_end}});
            found[evidence.0] = evidence.1;
            matches.push(found);
            ensure(
                matches.len() <= 32,
                "hetu.budget_exceeded",
                "匹配场次过多，请缩小核对范围。",
            )?;
        }
        if registered_passages {
            if matches.is_empty() {
                return Ok(result);
            }
            let registered = result["scenes"].as_array_mut().unwrap();
            for mut mapped in matches {
                if let Some(previous) = registered.iter_mut().find(|row| {
                    row["document_ref"] == mapped["document_ref"] && row["range"] == mapped["range"]
                }) {
                    let mut ranges = std::mem::take(previous["source_ranges"].as_array_mut().unwrap());
                    for range in mapped["source_ranges"].as_array().unwrap() {
                        if !ranges.contains(range) {
                            ranges.push(range.clone());
                        }
                    }
                    mapped["source_ranges"] = json!(ranges);
                    *previous = mapped;
                } else {
                    registered.push(mapped);
                }
            }
            ensure(registered.len() <= 32, "hetu.budget_exceeded", "匹配场次过多，请缩小核对范围。")?;
            matches = std::mem::take(registered);
        }
        result["mapping_sha256"] = document["structure_origin"]["mapping_sha256"].clone();
        result["skeleton_ref"] = mapping["skeleton_ref"].clone();
        result["script_changed"] = json!(result["current_ref"] != mapped_ref
            || matches.iter().any(|scene| scene["document_ref"] != result["current_ref"]));
        result["mapped_ref"] = mapped_ref;
        result["status"] = json!(if uses_old_revision && matches!(source, SceneSource::Canon(_)) {
            "canon_revision_changed"
        } else if !matches.is_empty() {
            "registered"
        } else if uses_old_revision {
            "source_revision_changed"
        } else {
            "no_match"
        });
        result["scenes"] = json!(matches);
        Ok(result)
    }

    fn impact_registered_canon(
        &self, work: &Value, id: &str, entity: &Value, mappings: &Value, script: &mut Value,
    ) -> Result<bool> {
        let matches = || mappings.as_array().into_iter().flatten().filter(|mapping| {
            mapping["scene"]["document_ref"]["document_id"] == id
                && ["work_ref", "blueprint_id", "entity_id", "kind"].into_iter()
                    .all(|field| mapping["entity_ref"][field] == entity[field])
        });
        let Some(reference) = matches().map(|mapping| &mapping["entity_ref"])
            .max_by_key(|reference| (*reference == entity, reference["blueprint_revision"].as_u64()))
        else {
            return Ok(false);
        };
        let mut scenes = Vec::new();
        for mapping in matches().filter(|mapping| mapping["entity_ref"] == *reference) {
            let scene = &mapping["scene"];
            let mut row = self.fixed_media_script_scene(&json!({"work_ref":work,
                "document_ref":scene["document_ref"],"range":scene["range"]}))?;
            row["canon_registration"] = entity["kind"].clone();
            scenes.push(row);
        }
        script["canon_registration_source"] = json!("adaptation_link");
        script["registered_canon_ref"] = json!({
            "work_ref": reference["work_ref"], "blueprint_id": reference["blueprint_id"],
            "revision": reference["blueprint_revision"], "sha256": reference["blueprint_sha256"]
        });
        script["status"] = json!(if reference == entity { "registered" } else { "canon_revision_changed" });
        script["script_changed"] = json!(scenes.iter().any(|row| row["document_ref"] != script["current_ref"]));
        script["scenes"] = json!(scenes);
        Ok(true)
    }

    fn impact_registered_passages(
        &self, work: &Value, id: &str, document: &Value, range: (usize, usize),
        mappings: &Value, script: &mut Value,
    ) -> Result<bool> {
        let mut scenes = Vec::<Value>::new();
        let mut registered = false;
        let mut old_source = false;
        for mapping in mappings.as_array().into_iter().flatten() {
            let source = &mapping["source"];
            let scene = &mapping["scene"];
            if scene["document_ref"]["document_id"] != id
                || source["document_ref"]["document_id"] != document["document_id"]
            {
                continue;
            }
            registered = true;
            if source["document_ref"]["revision_id"] != document["revision_id"] {
                old_source = true;
                continue;
            }
            ensure(source["document_ref"] == *document, "hetu.integrity_failure",
                "登记原句与所核对的文稿摘要不一致。")?;
            let span = &source["range"];
            if integer(span, "byte_start")? >= range.1 as u64 || integer(span, "byte_end")? <= range.0 as u64 {
                continue;
            }
            if let Some(row) = scenes.iter_mut().find(|row| {
                row["document_ref"] == scene["document_ref"] && row["range"] == scene["range"]
            }) {
                row["source_ranges"].as_array_mut().unwrap().push(span.clone());
                continue;
            }
            let mut row = self.fixed_media_script_scene(&json!({"work_ref":work,
                "document_ref":scene["document_ref"],"range":scene["range"]}))?;
            row["source_ranges"] = json!([span]);
            scenes.push(row);
        }
        if registered {
            script["status"] = json!(if !scenes.is_empty() { "registered" }
                else if old_source { "source_revision_changed" } else { "no_match" });
            script["script_changed"] = json!(scenes.iter().any(|row| row["document_ref"] != script["current_ref"]));
            script["scenes"] = json!(scenes);
        }
        Ok(registered)
    }

    fn impact_media(
        &self,
        reference: &Value,
        scope: &ForwardMediaScope<'_>,
        requested: Option<&Value>,
        depth: usize,
        visits: &mut usize,
        matched_assets: &mut Vec<(Value, SourceCoverage)>,
    ) -> Result<Value> {
        *visits += 1;
        ensure(
            *visits <= MAX_MEDIA_VISITS && depth <= MAX_MEDIA_DEPTH,
            "hetu.budget_exceeded",
            "媒体复用链超过核验预算。",
        )?;
        let (media, _) = self.fixed_video_media(scope.video, reference)?;
        let episode = self.video_review_episode(scope.video, text(&media, "video_episode_id")?)?;
        self.fixed_asset(scope.video, &media["asset_ref"])?;
        let duration = integer(&media, "duration_ticks")?;
        let whole = json!({"start_tick":0,"end_tick":duration});
        let required = requested.unwrap_or(&whole);
        let start = integer(required, "start_tick")?;
        let end = integer(required, "end_tick")?;
        let mut direct = None;
        let mut different_revision = false;
        if let Some(scene) = media.get("script_scene").filter(|scene| scene["work_ref"] == *scope.drama) {
            let registered = &scene["document_ref"];
            let matching = scope.scenes.iter().find(|candidate| {
                &candidate["document_ref"] == registered && candidate["range"] == scene["range"]
            });
            if let Some(candidate) = matching {
                scope.drama_owner.fixed_media_script_scene(scene)?;
                direct = Some(candidate["scene_id"].clone());
            } else {
                different_revision = scope.scenes.iter().any(|candidate| {
                    candidate["document_ref"]["document_id"] == registered["document_id"]
                        && candidate["document_ref"]["revision_id"] != registered["revision_id"]
                });
            }
        }
        let mut clips = Vec::new();
        let mut complete_intervals = Vec::new();
        let paths_start = matched_assets.len();
        for mut mapping in self.clip_mapping_sources(&media, false)? {
            if !overlaps(&mapping["output_range"], required) {
                continue;
            }
            let source = self.impact_media(
                &mapping["source_media_ref"],
                scope,
                Some(&mapping["source_range"]),
                depth + 1,
                visits,
                matched_assets,
            )?;
            if source["status"] != "registered" && source["status"] != "partially_registered" {
                different_revision |= source["status"] == "script_revision_changed";
                continue;
            }
            let full = source["status"] == "registered";
            if full {
                complete_intervals.push((
                    start.max(integer(&mapping["output_range"], "start_tick")?),
                    end.min(integer(&mapping["output_range"], "end_tick")?),
                ));
            }
            mapping["source_scene_id"] = source["scene_id"].clone();
            mapping["source_clips"] = source["clips"].clone();
            mapping["coverage"] = json!(if full { "registered" } else { "partial" });
            if let Some(gaps) = source.get("untraced_ranges") {
                mapping["source_untraced_ranges"] = gaps.clone();
            }
            clips.push(mapping);
        }
        let gaps = scope.include_coverage.then(|| {
            if direct.is_some() { Vec::new() } else { media_gaps(complete_intervals.clone(), start, end) }
        });
        let complete = covers(complete_intervals, start, end);
        let status = if requested.is_none() && episode["episode"]["archived"] == true {
            "archived"
        } else if direct.is_some() || complete {
            "registered"
        } else if !clips.is_empty() {
            "partially_registered"
        } else if different_revision {
            "script_revision_changed"
        } else if media.get("script_scene").is_none()
            && media["clip_mappings"].as_array().is_none_or(Vec::is_empty)
        {
            "no_mapping"
        } else {
            "no_match"
        };
        match status {
            "registered" => matched_assets.push((media["asset_ref"].clone(), SourceCoverage::Complete)),
            "partially_registered" => {
                for (_, coverage) in &mut matched_assets[paths_start..] {
                    *coverage = SourceCoverage::Partial;
                }
                matched_assets.push((media["asset_ref"].clone(), SourceCoverage::Partial));
            }
            _ => matched_assets.truncate(paths_start),
        }
        let mut result = json!({"media_ref":reference,"title":media["title"],"asset_ref":media["asset_ref"],
            "episode_ref":{"video_episode_id":episode["episode"]["video_episode_id"],
                "revision":episode["episode"]["revision"],"sha256":episode["sha256"],
                "archived":episode["episode"]["archived"]},
            "time_base":media["time_base"],"duration_ticks":media["duration_ticks"],"status":status,
            "scene_id":direct,"clips":clips});
        if let Some(gaps) = gaps.filter(|_| status != "archived") {
            result["untraced_ranges"] = json!(gaps);
        }
        Ok(result)
    }

    fn impact_script_plugins(
        &self, drama: &Value, path: &Value, scenes: &[&Value],
    ) -> Result<(Vec<Value>, &'static str)> {
        self.impact_plugins(
            drama,
            path.get("script_plugins"),
            path["discover_plugin_objects"] == true,
            |source| {
                (source["kind"] == "document" && scenes.iter().any(|scene| {
                    let document = &scene["document_ref"];
                    ["document_id", "revision_id", "sha256"].iter()
                        .all(|field| source[*field] == document[*field])
                })).then_some(SourceCoverage::Complete)
            },
        )
    }

    fn impact_plugins(
        &self,
        work: &Value,
        selected: Option<&Value>,
        discover: bool,
        coverage: impl Fn(&Value) -> Option<SourceCoverage>,
    ) -> Result<(Vec<Value>, &'static str)> {
        let directory;
        let (selectors, scope) = if let Some(selected) = selected {
            (selected.as_array().unwrap(), "selected")
        } else if discover {
            directory = self.retained_plugin_results(&json!({
                "work_ref":work,"limit":MAX_PLUGIN_DIRECTORY_CHECKS
            }))?;
            ensure(
                directory["next_cursor"].is_null(),
                "hetu.budget_exceeded",
                "专业成果较多，请明确选择要核对的对象。",
            )?;
            (directory["objects"].as_array().unwrap(), "retained_work_results")
        } else {
            return Ok((Vec::new(), "not_requested"));
        };
        let results = selectors.iter().map(|selector| {
            let owner = text(selector, "owner_plugin_id")?;
            let id = text(selector, "object_id")?;
            let (record, sha) = self.extension_object(work, owner, id, selector["revision"].as_u64())?;
            let mut best_coverage = None;
            let sources: Vec<_> = record["source_refs"].as_array().into_iter().flatten()
                .filter(|reference| reference["work_ref"] == *work)
                .filter(|reference| {
                    let found = coverage(reference);
                    best_coverage = best_coverage.max(found);
                    found.is_some()
                })
                .collect();
            let status = match best_coverage {
                Some(SourceCoverage::Complete) => "registered",
                Some(SourceCoverage::Partial) => "partially_registered",
                None => "no_match",
            };
            Ok(json!({"work_ref":work,"owner_plugin_id":owner,"object_id":id,
                "revision":record["revision"],"sha256":sha,"title":record["title"],"sources":sources,
                "status":status}))
        }).collect::<Result<Vec<_>>>()?;
        Ok((results, scope))
    }
}
