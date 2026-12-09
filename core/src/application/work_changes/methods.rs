//! 保存明确选定的方法及试算凭据，按来源作品读取同一份固定源码。
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};

const METHOD_ROOT: &str = ".hetu/work-change-methods";
const REPLAY_ROOT: &str = ".hetu/work-change-method-replays";
const USE_ROOT: &str = ".hetu/work-change-method-uses";

pub(super) struct ProfessionalCalculation {
    pub(super) verified: Value,
    pub(super) execution: Value,
    state: Value,
}

fn collection(root: &str, work: &Value) -> Result<String> {
    Ok(format!(
        "{root}/{}",
        digest(serde_json_canonicalizer::to_vec(work)?)
    ))
}

fn replay_path(work: &Value, sha: &str) -> Result<String> {
    ensure(
        sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "hetu.integrity_failure",
        "固定试算投影摘要无效。",
    )?;
    let owner = digest(serde_json_canonicalizer::to_vec(work)?);
    Ok(format!("{REPLAY_ROOT}/{owner}/{sha}.json"))
}

fn usage_goal(input: &Value) -> Result<Option<&str>> {
    input["goal"].as_str().map(normalize_goal).transpose()
}

fn normalize_goal(goal: &str) -> Result<&str> {
    let goal = goal.trim();
    ensure(
        !goal.is_empty() && !goal.chars().any(char::is_control),
        "invalid_input",
        "请填写明确的单行创作目标。",
    )?;
    Ok(goal)
}

fn professional_destination(professional: &Value) -> Value {
    json!({
        "owner_plugin_id":professional["candidate_ref"]["owner_plugin_id"],
        "kind":professional["candidate_ref"]["kind"],
        "action":professional["action"],"package_sha256":professional["package_sha256"]
    })
}

fn packaged_method<'a>(input: &'a Value, record: &'a Value) -> Result<(&'a Value, Value)> {
    match input.get("replacement_method") {
        Some(method) => Ok((method, json!(super::transform::canonical_sha(method)?))),
        None => Ok((&record["method"], record["execution"]["method_sha256"].clone())),
    }
}

type UseWork<'a> = (&'a str, &'a str, &'a str);

#[derive(Default)]
struct MethodUseSummary<'a> {
    methods: BTreeSet<&'a str>,
    goals: BTreeSet<&'a str>,
    works: BTreeSet<UseWork<'a>>,
    runs: BTreeMap<&'a str, BTreeSet<(UseWork<'a>, &'a str, &'a str, &'a str)>>,
    applied: BTreeSet<(UseWork<'a>, &'a str)>,
    evidence: BTreeSet<&'a str>,
    examples: BTreeMap<UseWork<'a>, (&'a str, &'a Value)>,
}

fn summarize_method_uses(records: &[Value], by_method: bool, compare_works: bool, include_evidence: bool) -> Result<Vec<Value>> {
    let mut groups = BTreeMap::<&str, MethodUseSummary>::new();
    for record in records {
        let goal = record["goal"].as_str();
        let evidence = &record["evidence"];
        let execution = &evidence["execution"];
        let method = text(execution, "method_sha256")?;
        let group = if by_method { Some(method) } else { goal };
        let Some(group) = group else { continue; };
        let summary = groups.entry(group).or_default();
        let reference = &record["work_ref"];
        let work = (text(reference, "workspace_id")?, text(reference, "kind")?, text(reference, "object_id")?);
        summary.methods.insert(method);
        summary.goals.extend(goal);
        summary.works.insert(work);
        let outcome = text(record, "outcome")?;
        if include_evidence {
            let sha = text(&record["use_ref"], "sha256")?;
            summary.evidence.insert(sha);
            let without_method = !evidence["retained_method"].is_object();
            if outcome == "applied" && summary.examples.get(&work).is_none_or(|(previous_sha, previous)| {
                (without_method, sha) < (!previous["evidence"]["retained_method"].is_object(), *previous_sha)
            }) {
                summary.examples.insert(work, (sha, record));
            }
        }
        match outcome {
            "applied" => {
                summary
                    .applied
                    .insert((work, text(&evidence["change_ref"], "sha256")?));
            }
            "trial" | "failed" | "declined" => {
                summary.runs.entry(outcome).or_default().insert((
                    work,
                    method,
                    text(execution, "baseline_sha256")?,
                    text(execution, "parameters_sha256")?,
                ));
            }
            _ => {
                return Err(Error::new(
                    "hetu.integrity_failure",
                    "转换使用结果不符合合同。",
                ));
            }
        }
    }
    let mut rows: Vec<_> = groups
        .into_iter()
        .map(|(group, summary)| -> Result<Value> {
            let count = |name| summary.runs.get(name).map_or(0, BTreeSet::len);
            let mut row = json!({
                "trial":count("trial"),"failed":count("failed"),
                "declined":count("declined"),"applied":summary.applied.len()
            });
            if by_method {
                row["method_sha256"] = json!(group);
                row["goal_count"] = json!(summary.goals.len());
            } else {
                row["goal"] = json!(group);
                row["method_count"] = json!(summary.methods.len());
            }
            if (by_method && compare_works) || (!by_method && include_evidence) {
                let applied_works: BTreeSet<_> = summary.applied.iter().map(|(work, _)| work).collect();
                row["work_count"] = json!(summary.works.len());
                row["applied_work_count"] = json!(applied_works.len());
            }
            if include_evidence {
                row["evidence_sha256"] = json!(digest(serde_json_canonicalizer::to_vec(&summary.evidence)?));
                row["applied_examples"] = json!(summary.examples.values().map(|(_, record)| {
                    let mut example = json!({
                        "work_ref": record["work_ref"], "goal": record["goal"], "use_ref": record["use_ref"],
                        "change_ref": record["evidence"]["change_ref"]
                    });
                    if let Some(method) = record["evidence"].get("retained_method") {
                        example["retained_method"] = method.clone();
                    }
                    example
                }).collect::<Vec<_>>());
            }
            Ok(row)
        })
        .collect::<Result<_>>()?;
    if by_method {
        rows.sort_by(|left, right| {
            right["applied"].as_u64().cmp(&left["applied"].as_u64())
                .then_with(|| left["method_sha256"].as_str().cmp(&right["method_sha256"].as_str()))
        });
    }
    Ok(rows)
}

impl Kernel {
    pub(super) fn verify_professional_calculation(
        &self,
        change: &Value,
        transform: &Value,
        proof: &Value,
        state: Value,
    ) -> Result<ProfessionalCalculation> {
        let candidate = &proof["candidate_ref"];
        ensure(change["work_ref"] == transform["work_ref"] && change["plugin_candidates"].as_array()
            .is_some_and(|candidates| candidates.contains(candidate)),
            "invalid_input", "所选专业候选须属于当前作品的整组预览。")?;
        let calculation = Self::evaluate_calculation(transform, &state)?;
        let execution = &calculation["execution"];
        ensure(execution["result_sha256"] == proof["result_sha256"],
            "hetu.stale_evidence", "计算输出摘要不一致，请重新核对。")?;
        let verified = self.match_plugin_calculation(&change["work_ref"], candidate, &state,
            &calculation["output"], &execution["result_sha256"])?;
        Ok(ProfessionalCalculation { verified, execution: execution.clone(), state })
    }

    pub(in crate::application) fn professional_calculation_proofs(input: &Value) -> &[Value] {
        if let Some(proofs) = input["professional_calculations"].as_array() {
            return proofs;
        }
        input.get("professional_calculation").map_or(&[], std::slice::from_ref)
    }

    pub(in crate::application) fn historical_professional_calculations(record: &Value) -> &[Value] {
        if let Some(calculations) = record["method_calculations"].as_array() {
            return calculations;
        }
        record.get("method_calculation").map_or(&[], std::slice::from_ref)
    }

    pub(super) fn prepare_professional_calculations(
        &self,
        input: &Value,
        impact: &Value,
    ) -> Result<Vec<ProfessionalCalculation>> {
        let mut seen = BTreeSet::new();
        Self::professional_calculation_proofs(input).iter().map(|proof| {
            let transform = &proof["transform"];
            ensure(seen.insert(text(&proof["candidate_ref"], "sha256")?),
                "invalid_input", "每个专业候选只可绑定一份计算凭据。")?;
            ensure(transform["work_ref"] == input["work_ref"], "forbidden", "计算须属于当前作品。")?;
            let state = self.work_transform_state(&input["work_ref"], &transform["baseline"])?;
            ensure(state["impact"].as_array().into_iter().flatten().all(|path|
                impact.as_array().is_some_and(|rows| rows.contains(path))),
                "invalid_input", "原计算的跨作品依据须纳入本次改动的影响范围。")?;
            self.verify_professional_calculation(input, transform, proof, state)
        }).collect()
    }

    pub(super) fn stage_professional_calculation(
        &self,
        transform: &Value,
        calculation: ProfessionalCalculation,
        changes: &mut Changes,
    ) -> Result<Value> {
        let mut snapshot = Self::method_snapshot(transform, &calculation.state);
        snapshot["method"] = transform["method"].clone();
        let replay_sha256 = self.stage_method_snapshot(&transform["work_ref"], &snapshot, changes)?;
        Ok(json!({
            "replay_sha256":replay_sha256,"work_ref":transform["work_ref"],
            "execution":calculation.execution,"professional":calculation.verified
        }))
    }

    fn method_record_entries(&self, root: &str, directory: &str) -> Result<Vec<String>> {
        let category = root.strip_prefix(".hetu/").unwrap();
        let owner = directory.rsplit_once('/').unwrap().1;
        if !self
            .store
            .entries(".hetu")?
            .iter()
            .any(|name| name == category)
            || !self.store.entries(root)?.iter().any(|name| name == owner)
        {
            return Ok(Vec::new());
        }
        self.store.entries(directory)
    }

    pub(in crate::application) fn save_work_change_method(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<(Value, Value)> {
        let transform = &input["transform"];
        let (trial, state) = self.preview_work_transform(transform)?;
        ensure(
            trial["preview"]["preview_sha256"] == input["preview_sha256"],
            "revision_conflict",
            "方法试算与所选预览不一致，请重新核对。",
        )?;
        let saved = self.stage_work_change_method(text(input, "title")?, transform, &trial, &state, changes)?;
        Ok((saved, trial["preview"].clone()))
    }

    fn stage_work_change_method(
        &self,
        title: &str,
        transform: &Value,
        trial: &Value,
        state: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        let title = title.trim();
        ensure(
            !title.is_empty() && !title.chars().any(char::is_control),
            "invalid_input",
            "请填写单行方法名。",
        )?;
        let work = &transform["work_ref"];
        let replay_sha = self.stage_method_snapshot(work, &Self::method_snapshot(transform, state), changes)?;
        let mut record = json!({
            "schema_version":"1.0.0","title":title,"work_ref":work,
            "method":transform["method"],"execution":trial["execution"],
            "preview_sha256":trial["preview"]["preview_sha256"],"replay_sha256":replay_sha,
            "created_at":now(),"actor_ref":self.actor()
        });
        if let Some(professional) = trial.get("professional") {
            record["professional"] = professional.clone();
        }
        let encoded = bytes(&record)?;
        let sha = digest(&encoded);
        changes.insert(
            format!("{}/{sha}.json", collection(METHOD_ROOT, work)?),
            encoded,
        );
        Ok(json!({"method_ref":{"sha256":sha},"record":record}))
    }

    fn method_snapshot(transform: &Value, state: &Value) -> Value {
        json!({"work_ref":transform["work_ref"],"baseline":transform["baseline"],
            "parameters":transform["parameters"],"state":state})
    }

    fn stage_method_snapshot(&self, work: &Value, snapshot: &Value, changes: &mut Changes) -> Result<String> {
        let encoded = bytes(snapshot)?;
        let sha = digest(&encoded);
        let path = replay_path(work, &sha)?;
        if self.store.exists(&path)? {
            ensure(self.store.read(&path)? == encoded, "hetu.integrity_failure", "固定试算投影已改变。")?;
        } else {
            changes.insert(path, encoded);
        }
        Ok(sha)
    }

    fn read_method_record(&self, work: &Value, directory: &str, sha: &str) -> Result<Value> {
        ensure(
            sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "hetu.integrity_failure",
            "方法记录摘要格式无效。",
        )?;
        let encoded = self.store.read(&format!("{directory}/{sha}.json"))?;
        ensure(
            digest(&encoded) == sha,
            "hetu.integrity_failure",
            "固定方法记录摘要不一致。",
        )?;
        let record: Value = serde_json::from_slice(&encoded)?;
        ensure(
            record["schema_version"] == "1.0.0" && record["work_ref"] == *work,
            "hetu.integrity_failure",
            "固定方法记录的身份或格式不一致。",
        )?;
        Ok(record)
    }

    pub(in crate::application) fn get_work_change_method(&self, input: &Value) -> Result<Value> {
        let work = &input["work_ref"];
        self.work_record(work, None)?;
        let sha = text(&input["method_ref"], "sha256")?;
        let record = self.read_method_record(work, &collection(METHOD_ROOT, work)?, sha)?;
        Ok(json!({"method_ref":input["method_ref"],"record":record}))
    }

    pub(crate) fn resolve_work_change_method(&self, source: &Value, cancelled: &dyn Fn() -> bool) -> Result<Value> {
        ensure(!cancelled(), "cancelled", "方法试算已取消。")?;
        let mut result = self.execute(&json!({
            "action":"hetu.work_changes.methods.get","contract_revision":"1","input":source
        }), cancelled)?;
        Ok(result["data"].take())
    }

    pub(in crate::application) fn preview_work_change_method(&self, input: &Value) -> Result<Value> {
        let source = &input["source"];
        let method = match &self.resolved_work_change_method {
            Some(method) => method.clone(),
            None => {
                ensure(
                    self.granted_work()?.is_none_or(|work| work == source["work_ref"]),
                    "forbidden",
                    "试算需要固定方法所属作品的读取授权。",
                )?;
                self.get_work_change_method(source)?
            }
        };
        let record = &method["record"];
        ensure(
            record["work_ref"] == source["work_ref"] && method["method_ref"] == source["method_ref"],
            "hetu.integrity_failure",
            "读取的方法与固定来源不符。",
        )?;
        let transform = json!({
            "work_ref":input["work_ref"],"baseline":input["baseline"],"parameters":input["parameters"],
            "method":record["method"],"expected_method_sha256":record["execution"]["method_sha256"]
        });
        let mut trial = if let Some(professional) = record.get("professional") {
            let mut calculated = self.calculate_work_transform_output(&transform)?;
            calculated["professional"] = professional_destination(professional);
            calculated
        } else {
            self.transform_work_change(&transform)?
        };
        trial["method_source"] = source.clone();
        Ok(trial)
    }

    pub(in crate::application) fn replay_work_change_method(&self, input: &Value) -> Result<Value> {
        self.replay_method_from(self, input, None)
    }

    fn replay_method_from(
        &self,
        owner: &Self,
        input: &Value,
        action_sample: Option<(&jsonschema::Validator, &Value)>,
    ) -> Result<Value> {
        let method = owner.get_work_change_method(input)?;
        let record = &method["record"];
        let original = self.read_method_snapshot_from(owner, record)?;
        let mut transform = json!({
            "work_ref":input["work_ref"],"baseline":original["baseline"],"parameters":original["parameters"]
        });
        if let Some((validator, use_ref)) = action_sample {
            let arguments = json!({"baseline":original["baseline"],"parameters":original["parameters"]});
            if let Some(error) = validator.iter_errors(&arguments).next() {
                return Err(Error::new("invalid_input", format!(
                    "复验记录 {} 不符合插件动作的参数合同。字段路径 {}。",
                    text(use_ref, "sha256")?, error.instance_path
                )));
            }
        }
        let evaluate = |transform: &Value| -> Result<Value> {
            if record.get("professional").is_some() {
                Ok(Self::evaluate_calculation(transform, &original["state"])?["execution"].take())
            } else {
                Ok(Self::evaluate_work_transform(transform, &original["state"])?.1)
            }
        };
        if let Some(replacement) = input.get("replacement_method") {
            use super::transform::canonical_sha;

            let previous = &record["execution"];
            ensure(
                previous["runtime"] == record["method"]["runtime"]
                    && previous["method_sha256"] == canonical_sha(&record["method"])?
                    && previous["parameters_sha256"] == canonical_sha(&original["parameters"])?
                    && previous["baseline_sha256"] == original["baseline"]["sha256"],
                "hetu.integrity_failure",
                "留存方法、原投影及运行摘要不一致。",
            )?;
            if let Some(expected_state) = previous.get("state_sha256") {
                ensure(
                    *expected_state == canonical_sha(&original["state"])?,
                    "hetu.integrity_failure",
                    "原投影与留存运行摘要不一致。",
                )?;
            }
            let retained_result = text(previous, "result_sha256")?;
            transform["method"] = replacement.clone();
            let execution = evaluate(&transform)?;
            return Ok(json!({
                "method_ref":input["method_ref"],"original_preview_sha256":record["preview_sha256"],
                "original_execution":previous,"replacement_execution":execution,
                "matches_retained_result":execution["result_sha256"] == retained_result
            }));
        }
        transform["method"] = record["method"].clone();
        transform["expected_method_sha256"] = record["execution"]["method_sha256"].clone();
        let execution = evaluate(&transform)?;
        ensure(
            execution == record["execution"],
            "hetu.integrity_failure",
            "重现的试算结果或其依据与原记录不符。",
        )?;
        Ok(json!({"method_ref":input["method_ref"],"reproduced":true,
            "execution":execution,"original_preview_sha256":record["preview_sha256"]}))
    }

    pub(super) fn read_work_change_method_snapshot(&self, record: &Value) -> Result<Value> {
        self.read_method_snapshot_from(self, record)
    }

    fn read_method_snapshot_from(&self, owner: &Self, record: &Value) -> Result<Value> {
        let sha = record["replay_sha256"].as_str().ok_or_else(|| {
            Error::new("hetu.replay_unavailable", "此方法登记时未保存原试算投影。")
        })?;
        let work = &record["work_ref"];
        let replay = owner.store.read(&replay_path(work, sha)?)?;
        ensure(
            digest(&replay) == sha,
            "hetu.integrity_failure",
            "原试算投影摘要不符。",
        )?;
        let original: Value = serde_json::from_slice(&replay)?;
        ensure(
            original["work_ref"] == *work,
            "forbidden",
            "原试算投影不属于当前作品。",
        )?;
        if let Some(impact) = original["state"].get("impact") {
            self.require_impact_receipt_access(impact)?;
        }
        Ok(original)
    }

    pub(in crate::application) fn package_work_change_method(
        &self,
        input: &Value,
    ) -> Result<Value> {
        let saved = self.get_work_change_method(input)?;
        let record = &saved["record"];
        let usage_evidence = self.method_package_evidence(input, record, None)?;
        let (method, method_sha256) = packaged_method(input, record)?;
        let name = text(input, "name")?;
        let guide = text(input, "parameter_guide")?.trim();
        ensure(
            !guide.is_empty() && !guide.contains('\0'),
            "invalid_input",
            "请填写技能所需参数及用法。",
        )?;
        let mut reference = json!({
            "method":method,
            "expected_method_sha256":method_sha256,
            "parameter_guide":guide
        });
        let skill = if let Some(professional) = record.get("professional") {
            reference["professional"] = professional_destination(professional);
            format!(
                "---\nname: {name}\ndescription: 作者需要在河图专业工程中复用 {name} 时，在固定工程上计算动作参数。\n---\n\n\
                # {name}\n\n\
                读取同目录 `references/method.md` 的固定方法和适用插件动作。\n\n\
                1. 发现本次获权作品和适用的插件能力，在基线选中当前工程。\n\
                2. 凭方法、摘要、本次参数和基线调用 `hetu.work_changes.calculate`。\n\
                3. 沿插件实际 Schema 使用输出及本次操作键准备候选，再通过整组预览呈现变化。\n"
            )
        } else { format!(
            "---\nname: {name}\ndescription: 作者明确要求在河图作品中使用 {name} 方法时，按固定方法试算并提供改动预览。\n---\n\n\
            # {name}\n\n\
            读取同目录下 `references/method.md` 的 JSON，取转换方法、固定摘要和参数说明。\n\n\
            1. 从当前连接发现 `hetu.work_changes.baseline` 和 `hetu.work_changes.transform` 的实际合同，使用本次获权作品固定所选输入。\n\
            2. 按本次创作目标填写 parameters，将方法、摘要及新基线提交给 transform。\n\
            3. 展示实际覆盖范围与预览差异。沿河图的执行模式处理作者明确要求提交的本次结果。\n"
        ) };
        let directory = format!("skills/{name}");
        let contents = [
            (format!("{directory}/SKILL.md"), skill.into_bytes()),
            (
                format!("{directory}/references/method.md"),
                format!(
                    "# 固定转换方法\n\n```json\n{}\n```\n",
                    serde_json::to_string_pretty(&reference)?
                )
                .into_bytes(),
            ),
        ];
        let hashes: BTreeMap<_, _> = contents
            .iter()
            .map(|(path, content)| (path, digest(content)))
            .collect();
        let files: Vec<_> = contents.iter()
            .map(|(path, content)| json!({"path":path,"sha256":hashes[path],"base64":STANDARD.encode(content)}))
            .collect();
        let mut package = json!({
            "name":name,"method_sha256":reference["expected_method_sha256"],
            "skill_markdown":std::str::from_utf8(&contents[0].1).unwrap(),
            "method_file":reference,
            "package_sha256":crate::external_execution::record_digest(&hashes)?,"files":files
        });
        if let Some(evidence) = usage_evidence {
            package["usage_evidence"] = evidence;
        }
        if input.get("replacement_method").is_some() {
            package["source_method_sha256"] = record["execution"]["method_sha256"].clone();
        }
        Ok(package)
    }

    fn method_package_evidence(
        &self,
        input: &Value,
        record: &Value,
        action_validator: Option<&jsonschema::Validator>,
    ) -> Result<Option<Value>> {
        let replacement = input.get("replacement_method");
        ensure(
            replacement.is_none() || input["usage_evidence"]["replay_refs"].as_array().is_some_and(|rows| !rows.is_empty()),
            "invalid_input", "替代方法需要至少一条选定的原复验记录。",
        )?;
        let Some(evidence) = input.get("usage_evidence") else {
            return Ok(None);
        };
        let work = &input["work_ref"];
        let method_sha256 = &record["execution"]["method_sha256"];
        let mut query = json!({
            "work_ref": work, "goals": evidence["goals"],
            "method_sha256": method_sha256, "group_by_method": true, "include_evidence": true
        });
        if let Some(works) = evidence.get("comparison_work_refs") {
            query["comparison_work_refs"] = works.clone();
        }
        let summary = self.list_work_change_method_uses(&query)?;
        ensure(
            summary["methods"][0]["evidence_sha256"] == evidence["evidence_sha256"],
            "hetu.stale_evidence", "方法使用记录与所选证据不一致，请重新对照。",
        )?;
        let usage = self.read_work_change_method_use(work, &evidence["use_ref"])?;
        let in_selected_goals = |usage: &Value| {
            evidence["goals"].as_array().unwrap().iter().any(|goal| {
                goal.as_str().is_some_and(|goal| usage["goal"] == goal.trim())
            })
        };
        ensure(
            usage["outcome"] == "applied" && in_selected_goals(&usage)
                && usage["evidence"]["execution"]["method_sha256"] == *method_sha256
                && usage["evidence"]["retained_method"]["method_ref"] == input["method_ref"],
            "invalid_input", "请选择原范围内引用该留存方法的正式应用记录。",
        )?;
        self.require_method_use_access(Self::method_use_related_works(&usage)?)?;
        let mut verified = evidence.clone();
        verified["change_ref"] = usage["evidence"]["change_ref"].clone();
        if let Some(replay_refs) = evidence["replay_refs"].as_array() {
            let in_scope = |reference: &Value| {
                reference == work || summary["work_refs"].as_array().is_some_and(|works| works.contains(reference))
            };
            let mut replays = Vec::new();
            for reference in replay_refs {
                let source = &reference["work_ref"];
                let use_ref = &reference["use_ref"];
                ensure(in_scope(source), "forbidden", "复验记录所属作品须在本次对照范围内。")?;
                let owner = self.impact_owner(source)?;
                let usage = owner.read_work_change_method_use(source, use_ref)?;
                ensure(
                    usage["evidence"]["execution"]["method_sha256"] == *method_sha256 && in_selected_goals(&usage),
                    "invalid_input", "复验记录须对应所选方法和创作目标。",
                )?;
                ensure(
                    Self::method_use_related_works(&usage)?.iter().all(&in_scope),
                    "forbidden", "请将原试算需要的关联作品加入本次对照。",
                )?;
                let replay = self.replay_method_use_from(owner, source, use_ref, &usage, action_validator, replacement)?;
                if replacement.is_some() && replay["matches_retained_result"] != true {
                    return Err(Error::new("revision_conflict", format!(
                        "替代方法未复现使用记录 {} 的原结果。", text(use_ref, "sha256")?
                    )));
                }
                replays.push(replay);
            }
            verified["replays"] = json!(replays);
        }
        Ok(Some(verified))
    }

    pub(in crate::application) fn package_work_change_plugin(&self, input: &Value) -> Result<Value> {
        let retained = self.get_work_change_method(input)?;
        let record = &retained["record"];
        let title = text(record, "title")?;
        let action_id = text(input, "action_id")?;
        let parameters = &input["parameters_schema"];
        ensure(bytes(parameters)?.len() <= 8 * 1024,
            "hetu.budget_exceeded", "动作参数合同超过 8 KiB。")?;
        let action_schema = json!({
            "type":"object","additionalProperties":false,"required":["baseline","parameters"],
            "properties":{
                "baseline":{"type":"object","additionalProperties":false,"required":["selection","sha256"],
                    "properties":{"selection":{"type":"object"},"sha256":{"pattern":"^[a-f0-9]{64}$","type":"string"}}},
                "expected_state_sha256":{"type":"string","pattern":"^[a-f0-9]{64}$"},
                "parameters":parameters
            }
        });
        let validator = jsonschema::draft7::new(&action_schema)
            .map_err(|_| Error::new("invalid_input", "请提供可独立解析的 Draft 7 参数合同。"))?;
        let usage_evidence = self.method_package_evidence(input, record, Some(&validator))?;
        let (method, method_sha256) = packaged_method(input, record)?;
        let manifest = json!({
            "manifest_version":1,"host_api":"1","id":input["plugin_id"],"version":input["version"],
            "display":{"zh-CN":title,"en":title},"description":input["description"],"license":input["license"],
            "work_kinds":input["work_kinds"],"dependencies":[],"permissions":[],
            "contributions":{"views":[],"data":[],"actions":[{
                "id":action_id,"title":title,"effect":"read","input_schema":action_schema
            }]},
            "runtime":{"entry":"backend.mjs"}
        });
        let fixed = serde_json::to_string_pretty(&json!({
            "method":method,"expected_method_sha256":method_sha256
        }))?;
        let destination = record.get("professional").map(professional_destination);
        let calculation = match &destination {
            Some(destination) => {
                let destination = serde_json::to_string(destination)?;
                format!(
                    r#"  const result = await host.request("hetu.work_changes.calculate", transform);
  if (result.status !== "succeeded") return result;
  return {{ ...result, data: {{ ...result.data, professional: {destination}, transform }} }};"#
                )
            }
            None => r#"  return host.request("hetu.work_changes.transform", transform);"#.to_owned(),
        };
        let backend = format!(
            r#"const fixed = {fixed};
let host;

export function apply(context) {{
  host = context;
}}

export async function invoke(action, input) {{
  if (action !== {action_id:?}) throw new Error("未知的作品转换动作。");
  const transform = {{
    ...input,
    work_ref: host.work_ref,
    ...fixed,
  }};
{calculation}
}}
"#
        );
        let contents = [
            ("backend.mjs", backend.into_bytes()),
            ("plugin.json", bytes(&manifest)?),
        ];
        let files: Vec<_> = contents.iter()
            .map(|(path, content)| json!({"path":path,"sha256":digest(content),"base64":STANDARD.encode(content)}))
            .collect();
        let mut package = json!({"manifest":manifest,"method_ref":retained["method_ref"],
            "method_sha256":method_sha256,"files":files});
        if let Some(destination) = destination {
            package["professional"] = destination;
        }
        if let Some(evidence) = usage_evidence {
            if let Some(examples) = evidence["replays"].as_array() {
                package["verified_parameter_examples"] = json!(examples.len());
            }
            package["usage_evidence"] = evidence;
        }
        if input.get("replacement_method").is_some() {
            package["source_method_sha256"] = record["execution"]["method_sha256"].clone();
        }
        Ok(package)
    }

    pub(in crate::application) fn list_work_change_methods(&self, input: &Value) -> Result<Value> {
        let work = &input["work_ref"];
        self.work_record(work, None)?;
        let directory = collection(METHOD_ROOT, work)?;
        let mut rows = Vec::new();
        for name in self.method_record_entries(METHOD_ROOT, &directory)? {
            let Some(sha) = name.strip_suffix(".json") else {
                continue;
            };
            let record = self.read_method_record(work, &directory, sha)?;
            let method_sha = &record["execution"]["method_sha256"];
            if input.get("method_sha256").is_some_and(|expected| expected != method_sha) {
                continue;
            }
            rows.push(json!({
                "method_ref":{"sha256":sha},"title":record["title"],
                "runtime":record["method"]["runtime"],"created_at":record["created_at"],
                "method_sha256":method_sha,
            }));
        }
        self.record_page(input, rows, "methods")
    }

    pub(in crate::application) fn method_use_related_works(record: &Value) -> Result<&[Value]> {
        match record.get("method_use_related_works") {
            Some(value) => value.as_array().map(Vec::as_slice)
                .ok_or_else(|| Error::new("hetu.integrity_failure", "使用记录的关联作品无效。")),
            None => Ok(&[]),
        }
    }

    pub(in crate::application) fn require_method_use_access(&self, works: &[Value]) -> Result<()> {
        ensure(self.can_read_impact_works(works)?, "forbidden", "请提供覆盖原试算关联终点的有效作品授权。")
    }

    pub(super) fn read_work_change_method_use(&self, work: &Value, reference: &Value) -> Result<Value> {
        self.work_record(work, None)?;
        self.read_method_record(work, &collection(USE_ROOT, work)?, text(reference, "sha256")?)
    }

    fn method_use_evidence(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<(Value, Value, Vec<Value>, Option<Value>)> {
        let work = &input["work_ref"];
        let outcome = text(input, "outcome")?;
        if matches!(outcome, "trial" | "failed") {
            let goal = json!(usage_goal(input)?);
            let transform = &input["transform"];
            ensure(
                transform["work_ref"] == *work,
                "forbidden",
                "试算须属于当前作品。",
            )?;
            let state = self.work_transform_state(work, &transform["baseline"])?;
            let mut related_works = Self::impact_target_works(&state["impact"]);
            if let Some(professional) = input.get("professional") {
                let change_input = &professional["change_input"];
                let calculation = self.verify_professional_calculation(change_input, transform, professional, state)?;
                let preview = self.preview_work_change(change_input)?["preview"].take();
                ensure(preview["preview_sha256"] == input["preview_sha256"],
                    "revision_conflict", "试算和作者选择的预览不一致。")?;
                for reference in Self::impact_target_works(&preview["impact"]) {
                    if !related_works.contains(&reference) {
                        related_works.push(reference);
                    }
                }
                let mut evidence = json!({"execution":calculation.execution,
                    "preview_sha256":input["preview_sha256"],"professional":calculation.verified});
                if let Some(title) = input["retain_method_title"].as_str() {
                    let trial = json!({"execution":evidence["execution"],"preview":preview,
                        "professional":evidence["professional"]});
                    let saved = self.stage_work_change_method(title, transform, &trial, &calculation.state, changes)?;
                    evidence["retained_method"] = json!({
                        "title":saved["record"]["title"],"method_ref":saved["method_ref"]
                    });
                }
                return Ok((evidence, goal, related_works, Some(preview)));
            }
            let trial = self.preview_work_transform_in_state(transform, &state);
            if outcome == "failed" {
                let error = match trial {
                    Ok(_) => {
                        return Err(Error::new(
                            "revision_conflict",
                            "当前试算已生成可审阅的结果。",
                        ));
                    }
                    Err(error) if input["error_code"] == error.code => error,
                    Err(error) => return Err(error),
                };
                let mut evidence = json!({
                    "execution":Self::work_transform_execution(transform)?,"error_code":error.code
                });
                if let Some(diagnostic) = &error.transform_diagnostic {
                    evidence["transform_diagnostic"] = json!(diagnostic);
                }
                return Ok((evidence, goal, related_works, None));
            }
            let trial = trial?;
            ensure(
                trial["preview"]["preview_sha256"] == input["preview_sha256"],
                "revision_conflict",
                "试算和作者选择的预览不一致。",
            )?;
            let mut evidence = json!({
                "execution":trial["execution"],"preview_sha256":input["preview_sha256"]
            });
            let review = if let Some(title) = input["retain_method_title"].as_str() {
                let saved = self.stage_work_change_method(title, transform, &trial, &state, changes)?;
                evidence["retained_method"] = json!({
                    "title":saved["record"]["title"],"method_ref":saved["method_ref"]
                });
                Some(trial["preview"].clone())
            } else {
                None
            };
            return Ok((evidence, goal, related_works, review));
        }

        if let Some(title) = input["retain_method_title"].as_str() {
            return self.retain_applied_calculation(input, title, changes);
        }
        let trial_ref = &input["trial_ref"];
        let trial = self.read_work_change_method_use(work, trial_ref)?;
        ensure(
            trial["outcome"] == "trial",
            "invalid_input",
            "请选择原成功试算记录。",
        )?;
        let related_works = Self::method_use_related_works(&trial)?;
        self.require_method_use_access(related_works)?;
        let mut evidence = json!({
            "execution":trial["evidence"]["execution"],
            "preview_sha256":trial["evidence"]["preview_sha256"],
            "trial_ref":trial_ref
        });
        if let Some(method) = trial["evidence"].get("retained_method") {
            evidence["retained_method"] = method.clone();
        }
        if let Some(professional) = trial["evidence"].get("professional") {
            evidence["professional"] = professional.clone();
        }
        if outcome == "applied" {
            let change = self.work_change_record(input)?;
            ensure(
                change["restores"].is_null()
                    && change["preview_sha256"] == evidence["preview_sha256"],
                "revision_conflict",
                "正式变更与所选试算的预览不一致。",
            )?;
            evidence["change_ref"] = input["change_ref"].clone();
        }
        Ok((evidence, trial["goal"].clone(), related_works.to_vec(), None))
    }

    fn retain_applied_calculation(
        &self,
        input: &Value,
        title: &str,
        changes: &mut Changes,
    ) -> Result<(Value, Value, Vec<Value>, Option<Value>)> {
        let work = &input["work_ref"];
        let change = self.work_change_record(input)?;
        let calculation = Self::select_historical_calculation(&change, input.get("method_candidate_ref"))?;
        let snapshot = self.read_work_change_method_snapshot(calculation)?;
        let transform = json!({
            "work_ref":work,"baseline":snapshot["baseline"],"parameters":snapshot["parameters"],
            "method":snapshot["method"],"expected_method_sha256":calculation["execution"]["method_sha256"]
        });
        let trial = Self::evaluate_calculation(&transform, &snapshot["state"])?;
        ensure(trial["execution"] == calculation["execution"], "hetu.integrity_failure",
            "重现的计算结果与原变更不符。")?;
        let plugin_changes = self.review_plugin_work_changes(work, change["plugin_changes"].as_array()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "原变更缺少专业候选。"))?)?;
        ensure(plugin_changes.iter().any(|row| row["candidate_ref"] == calculation["professional"]["candidate_ref"]),
            "hetu.integrity_failure", "原变更未采用计算对应的专业候选。")?;
        let preview = json!({"preview_sha256":change["preview_sha256"],"plugin_changes":plugin_changes,"documents":[]});
        let trial = json!({"execution":trial["execution"],"preview":preview,"professional":calculation["professional"]});
        let saved = self.stage_work_change_method(title, &transform, &trial, &snapshot["state"], changes)?;
        let evidence = json!({
            "execution":trial["execution"],"preview_sha256":change["preview_sha256"],
            "professional":trial["professional"],"change_ref":input["change_ref"],
            "retained_method":{"title":saved["record"]["title"],"method_ref":saved["method_ref"]}
        });
        Ok((evidence, json!(usage_goal(input)?), Self::impact_target_works(&snapshot["state"]["impact"]), Some(preview)))
    }

    pub(in crate::application) fn select_historical_calculation<'a>(change: &'a Value, selected: Option<&Value>) -> Result<&'a Value> {
        let calculations = Self::historical_professional_calculations(change);
        ensure(change["restores"].is_null() && !calculations.is_empty(),
            "hetu.replay_unavailable", "该变更没有可复验的专业计算凭据。")?;
        ensure(selected.is_some() || calculations.len() == 1,
            "invalid_input", "该组改动包含多项方法，请选择具体专业候选。")?;
        calculations.iter().find(|calculation| calculation["work_ref"] == change["work_ref"]
            && selected.is_none_or(|candidate| calculation["professional"]["candidate_ref"] == *candidate))
            .ok_or_else(|| Error::new("not_found", "该变更没有所选专业候选的计算凭据。"))
    }

    pub(in crate::application) fn record_work_change_method_use(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<(Value, Vec<Value>, Option<Value>)> {
        let work = &input["work_ref"];
        self.work_record(work, None)?;
        let directory = collection(USE_ROOT, work)?;
        let (evidence, goal, related_works, review) = self.method_use_evidence(input, changes)?;
        let mut record = json!({
            "schema_version":"1.0.0","work_ref":work,"outcome":input["outcome"],"evidence":evidence,
            "note":input.get("note"),"created_at":now(),"actor_ref":self.actor()
        });
        if !goal.is_null() {
            record["goal"] = goal;
        }
        if !related_works.is_empty() {
            record["method_use_related_works"] = json!(related_works);
        }
        let encoded = bytes(&record)?;
        let sha = digest(&encoded);
        changes.insert(format!("{directory}/{sha}.json"), encoded);
        record.as_object_mut().unwrap().remove("method_use_related_works");
        Ok((json!({"use_ref":{"sha256":sha},"record":record}), related_works, review))
    }

    pub(in crate::application) fn list_work_change_method_uses(
        &self,
        input: &Value,
    ) -> Result<Value> {
        let work = &input["work_ref"];
        self.work_record(work, None)?;
        let comparison = input["comparison_work_refs"].as_array();
        if let Some(others) = comparison {
            ensure(!others.contains(work), "invalid_input", "主作品已在对照范围内。")?;
            ensure(self.can_read_impact_works(others)?, "forbidden", "请提供全部附加作品的精确读取范围。")?;
        }
        let works: Vec<_> = std::iter::once(work)
            .chain(comparison.into_iter().flatten())
            .collect();
        let goals: BTreeSet<_> = if let Some(selected) = input["goals"].as_array() {
            selected.iter().map(|value| normalize_goal(value.as_str().unwrap())).collect::<Result<_>>()?
        } else {
            usage_goal(input)?.into_iter().collect()
        };
        let methods: BTreeSet<_> = input["method_sha256s"].as_array().into_iter().flatten()
            .chain(input.get("method_sha256"))
            .filter_map(Value::as_str)
            .collect();
        let mut rows = Vec::new();
        for reference in &works {
            self.impact_owner(reference)?.collect_work_change_method_uses(
                reference, input, &goals, &methods, &mut rows,
            )?;
        }
        let mut page = if input["group_by_goal"] == true {
            self.ordered_record_page(input, summarize_method_uses(
                &rows, false, comparison.is_some(), input["include_evidence"] == true,
            )?, "goals")?
        } else if input["group_by_method"] == true {
            self.ordered_record_page(input, summarize_method_uses(
                &rows, true, comparison.is_some(), input["include_evidence"] == true,
            )?, "methods")?
        } else {
            self.record_page(input, rows, "uses")?
        };
        if comparison.is_some() {
            page["work_refs"] = json!(works);
        }
        Ok(page)
    }

    pub fn author_method_uses(&mut self, input: Value, registrations: &[Value]) -> Result<Value> {
        let action = "hetu.work_changes.methods.list_uses";
        ensure(self.is_author(), "forbidden", "作品对照只允许可信作者宿主。")?;
        validate_action_input(action, &input)?;
        self.check_work_access(action, &input)?;
        let work = &input["work_ref"];
        let selected = input["comparison_work_refs"].as_array();
        ensure(
            selected.is_none_or(|works| !works.contains(work)),
            "invalid_input", "主作品已经在对照范围内。",
        )?;
        let targets = selected.into_iter().flatten()
            .filter(|reference| reference["workspace_id"] != self.scope())
            .cloned().collect::<Vec<_>>();
        self.external_impact_owners = Self::open_registered_author_targets(&targets, registrations)?;
        let result = self.request(json!({"action":action,"contract_revision":"1","input":input}));
        self.external_impact_owners.clear();
        Ok(result)
    }

    pub fn author_replay_method_use(
        &mut self,
        work: &Value,
        comparison: &[Value],
        source: &Value,
        use_ref: &Value,
        registrations: &[Value],
    ) -> Result<Value> {
        ensure(self.is_author(), "forbidden", "使用记录复验只允许可信作者宿主。")?;
        let mut scope = json!({"work_ref":work});
        if !comparison.is_empty() {
            scope["comparison_work_refs"] = json!(comparison);
        }
        validate_action_input("hetu.work_changes.methods.list_uses", &scope)?;
        self.check_work_access("hetu.work_changes.methods.list_uses", &scope)?;
        ensure(!comparison.contains(work) && (source == work || comparison.contains(source)),
            "forbidden", "记录所属作品须在本次对照范围内。")?;
        let use_ref = json!({"sha256":text(use_ref, "sha256")?});
        let targets: Vec<_> = comparison.iter()
            .filter(|reference| reference["workspace_id"] != self.scope())
            .cloned().collect();
        self.external_impact_owners = Self::open_registered_author_targets(&targets, registrations)?;
        let result = (|| {
            let _local = self.store.read_lock()?;
            let _related = self.lock_external_impact_owners(false)?;
            self.work_record(work, None)?;
            let owner = self.impact_owner(source)?;
            let usage = owner.read_work_change_method_use(source, &use_ref)?;
            let related = Self::method_use_related_works(&usage)?;
            ensure(related.iter().all(|reference| reference == work || comparison.contains(reference)),
                "forbidden", "请将原试算需要的关联作品加入本次对照。")?;
            self.replay_method_use_from(owner, source, &use_ref, &usage, None, None)
        })();
        self.external_impact_owners.clear();
        result
    }

    fn replay_method_use_from(
        &self,
        owner: &Self,
        work: &Value,
        use_ref: &Value,
        usage: &Value,
        action_validator: Option<&jsonschema::Validator>,
        replacement: Option<&Value>,
    ) -> Result<Value> {
        self.require_method_use_access(Self::method_use_related_works(usage)?)?;
        let evidence = &usage["evidence"];
        let method_ref = evidence.pointer("/retained_method/method_ref").ok_or_else(||
            Error::new("hetu.replay_unavailable", "这条记录没有留存原试算方法。"))?;
        let mut request = json!({"work_ref":work,"method_ref":method_ref});
        if let Some(method) = replacement {
            request["replacement_method"] = method.clone();
        }
        let mut replay = self.replay_method_from(owner, &request, action_validator.map(|validator| (validator, use_ref)))?;
        let original_execution = replay.get("original_execution").unwrap_or(&replay["execution"]);
        ensure(
            *original_execution == evidence["execution"] && replay["original_preview_sha256"] == evidence["preview_sha256"],
            "hetu.integrity_failure", "原方法与使用记录的试算依据不一致。",
        )?;
        replay["work_ref"] = work.clone();
        replay["use_ref"] = use_ref.clone();
        replay["goal"] = usage["goal"].clone();
        Ok(replay)
    }

    fn collect_work_change_method_uses(
        &self,
        work: &Value,
        input: &Value,
        goals: &BTreeSet<&str>,
        methods: &BTreeSet<&str>,
        rows: &mut Vec<Value>,
    ) -> Result<()> {
        self.work_record(work, None)?;
        let directory = collection(USE_ROOT, work)?;
        for name in self.method_record_entries(USE_ROOT, &directory)? {
            let Some(sha) = name.strip_suffix(".json") else {
                continue;
            };
            let mut record = self.read_method_record(work, &directory, sha)?;
            let method = record["evidence"]["execution"]["method_sha256"].as_str();
            if (methods.is_empty() || method.is_some_and(|sha| methods.contains(sha)))
                && input
                    .get("outcome")
                    .is_none_or(|outcome| outcome == &record["outcome"])
                && (goals.is_empty() || record["goal"].as_str().is_some_and(|goal| goals.contains(goal)))
            {
                record["use_ref"] = json!({"sha256":sha});
                record.as_object_mut().unwrap().remove("method_use_related_works");
                rows.push(record);
            }
        }
        Ok(())
    }
}
