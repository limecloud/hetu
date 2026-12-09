//! 在固定作品投影内计算临时变更，返回供共享应用用例校验的结果。
use super::*;
use crate::domain::TransformPhase;
use rhai::{
    Dynamic, Engine, EvalAltResult, ParseErrorType, Scope,
    packages::{Package, StandardPackage},
};

const RUNTIME: &str = "rhai-1.27.0/1";
const MAX_SOURCE_BYTES: usize = 16 * 1024;
const MAX_PARAMETERS_BYTES: usize = 8 * 1024;
const MAX_STATE_BYTES: usize = 256 * 1024;
const MAX_DATA_BYTES: usize = 512 * 1024;

pub(super) fn canonical_sha(value: &Value) -> Result<String> {
    Ok(digest(serde_json_canonicalizer::to_vec(value)?))
}

pub(super) fn check_state_budget(size: usize) -> Result<()> {
    ensure(
        size <= MAX_STATE_BYTES,
        "hetu.budget_exceeded",
        "作品投影超过 256 KiB，请缩小参与转换的范围。",
    )
}

fn script_error(error: &EvalAltResult) -> Error {
    let cause = error.unwrap_inner();
    let phase = if matches!(cause, EvalAltResult::ErrorParsing(..)) {
        TransformPhase::Compile
    } else {
        TransformPhase::Execute
    };
    let (reason, hint) = match cause {
        EvalAltResult::ErrorParsing(ParseErrorType::UnexpectedEOF, _) =>
            ("unexpected_end", "程序提前结束，请检查括号和未完成的表达式。"),
        EvalAltResult::ErrorParsing(ParseErrorType::MissingToken(..), _) =>
            ("missing_token", "请检查分隔符和括号。"),
        EvalAltResult::ErrorParsing(..) =>
            ("syntax_error", "请检查 Rhai 语法。"),
        EvalAltResult::ErrorVariableNotFound(..) =>
            ("unknown_variable", "变量未定义，请检查声明及作用域。"),
        EvalAltResult::ErrorPropertyNotFound(..) =>
            ("unknown_property", "字段不存在，请核对固定投影及参数。"),
        EvalAltResult::ErrorModuleNotFound(..) =>
            ("unavailable_module", "模块不可用，请使用当前运行时提供的函数。"),
        EvalAltResult::ErrorFunctionNotFound(..) =>
            ("unavailable_function", "函数不可用或参数签名不匹配。"),
        EvalAltResult::ErrorMismatchDataType(..) | EvalAltResult::ErrorMismatchOutputType(..)
        | EvalAltResult::ErrorIndexingType(..) | EvalAltResult::ErrorFor(_) =>
            ("type_mismatch", "请核对表达式或索引的值类型。"),
        EvalAltResult::ErrorArrayBounds(..) | EvalAltResult::ErrorStringBounds(..)
        | EvalAltResult::ErrorBitFieldBounds(..) | EvalAltResult::ErrorIndexNotFound(..) =>
            ("out_of_bounds", "请检查索引和集合长度。"),
        EvalAltResult::ErrorAssignmentToConstant(..) | EvalAltResult::ErrorNonPureMethodCallOnConstant(..) =>
            ("read_only_input", "请用局部变量构造变更结果。"),
        EvalAltResult::ErrorArithmetic(..) =>
            ("arithmetic_error", "请检查运算的取值范围和除数。"),
        EvalAltResult::ErrorTooManyOperations(_) | EvalAltResult::ErrorTooManyVariables(_)
        | EvalAltResult::ErrorStackOverflow(_) | EvalAltResult::ErrorDataTooLarge(..) =>
            ("execution_limit", "达到执行预算，请缩小处理范围或简化循环。"),
        _ => ("runtime_error", "运行中断，请检查当前位置及输入条件。"),
    };
    let code = if reason == "execution_limit" { "hetu.budget_exceeded" } else { "hetu.work_transform_failed" };
    let position = cause.position().or_else(error.position());
    let line = position.line();
    let column = position.position();
    let location = match (line, column) {
        (Some(line), Some(column)) => format!("第 {line} 行第 {column} 列。"),
        (Some(line), None) => format!("第 {line} 行。"),
        _ => String::new(),
    };
    Error::new(code, format!("{location}{hint}")).at_transform_location(phase, reason, line, column)
}

fn run_transform(source: &str, state: &Value, parameters: &Value) -> Result<Value> {
    let mut engine = Engine::new_raw();
    StandardPackage::new().register_into_engine(&mut engine);
    engine
        .set_max_operations(50_000)
        .set_max_call_levels(24)
        .set_max_expr_depths(32, 24)
        .set_max_variables(128)
        .set_max_functions(32)
        .set_max_string_size(MAX_DATA_BYTES)
        .set_max_array_size(4096)
        .set_max_map_size(2048)
        .disable_symbol("eval")
        .on_print(|_| {})
        .on_debug(|_, _, _| {})
        .register_fn("sha256", |value: &str| digest(value.as_bytes()))
        .register_fn("utf8_len", |value: &str| value.len() as rhai::INT);
    let mut scope = Scope::new();
    for (name, value) in [("state", state), ("parameters", parameters)] {
        let value = rhai::serde::to_dynamic(value)
            .map_err(|_| Error::new("invalid_input", "转换输入无法表示为脚本值。").in_transform(TransformPhase::Baseline))?;
        engine
            .ensure_data_size_within_limits(&value)
            .map_err(|_| Error::new("hetu.budget_exceeded", "转换输入结构超过运行预算。").in_transform(TransformPhase::Baseline))?;
        scope.push_constant_dynamic(name, value);
    }
    let output: Dynamic = engine
        .eval_with_scope(&mut scope, source)
        .map_err(|error| script_error(&error))?;
    rhai::serde::from_dynamic(&output).map_err(|_| {
        Error::new("invalid_input", "转换结果必须可表示为 JSON。").in_transform(TransformPhase::Output)
    })
}

impl Kernel {
    fn work_change_resource_detail(&self, work: &Value, reference: &Value) -> Result<Value> {
        let (resource, _) = self.source_resource(&json!({
            "work_ref":work,"resource_id":reference["resource_id"],
            "revision":reference["revision"],"sha256":reference["sha256"]
        }))?;
        Ok(json!({
            "resource_ref":reference,"title":resource["title"],"category":resource["category"],
            "body":resource["body"],"tags":resource["tags"],"entity_refs":resource["entity_refs"]
        }))
    }

    fn work_change_media_detail(&self, work: &Value, reference: &Value) -> Result<Value> {
        let (media, _) = self.fixed_video_media(work, reference)?;
        let mut detail = json!({"media_ref":reference});
        for field in [
            "title",
            "video_episode_id",
            "asset_ref",
            "purpose",
            "stream_index",
            "time_base",
            "duration_ticks",
            "timing_authority",
            "previous_media_ref",
        ] {
            detail[field] = media[field].clone();
        }
        detail["clip_mappings"] = media.get("clip_mappings").cloned().unwrap_or(json!([]));
        detail["caption_tracks"] = json!(
            media["caption_tracks"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|track| json!({"id":track["id"],"label":track["label"],
                "language":track["language"],"asset_ref":track["asset_ref"]}))
                .collect::<Vec<_>>()
        );
        Ok(detail)
    }

    fn work_change_plugin_detail(
        &self,
        work: &Value,
        reference: &Value,
        fields: &[&Value],
    ) -> Result<Value> {
        let (record, sha) = self.extension_object(
            work,
            text(reference, "owner_plugin_id")?,
            text(reference, "object_id")?,
            Some(integer(reference, "revision")?),
        )?;
        ensure(reference["sha256"] == sha, "hetu.stale_evidence", "固定专业成果摘要不符。")?;
        let mut detail = json!({
            "object_ref":reference,"title":record["title"],"kind":record["kind"],
            "schema_version":record["schema_version"],
            "source_refs":record["source_refs"]
        });
        if fields.is_empty() {
            detail["content"] = record["content"].clone();
        } else {
            let mut size = 0;
            let mut projection = Vec::with_capacity(fields.len());
            for field in fields {
                let path = text(field, "path")?;
                let value = record["content"].pointer(path).ok_or_else(|| {
                    Error::new("not_found", "固定专业成果字段不存在。")
                })?;
                size += bytes(value)?.len();
                check_state_budget(size)?;
                projection.push(json!({"path":path,"value":value}));
            }
            detail["fields"] = json!(projection);
        }
        Ok(detail)
    }

    pub(super) fn work_change_impact_plugin_details(
        &self,
        impact: &Value,
        selected_fields: Option<&[Value]>,
        mut size: usize,
    ) -> Result<Value> {
        let mut seen = BTreeSet::new();
        let mut matched_fields = BTreeSet::new();
        let mut details = Vec::new();
        let rows = impact.as_array().into_iter().flatten()
            .flat_map(|path| path["plugin_objects"].as_array().into_iter().flatten())
            .filter(|row| matches!(row["status"].as_str(), Some("registered" | "partially_registered")));
        for row in rows {
            if !seen.insert(text(row, "sha256")?) {
                continue;
            }
            let mut fields = Vec::new();
            if let Some(selected_fields) = selected_fields {
                for (index, field) in selected_fields.iter().enumerate().filter(|(_, field)| {
                    ["work_ref", "owner_plugin_id", "object_id"].iter()
                        .all(|key| row[*key] == field[*key])
                }) {
                    ensure(
                        matched_fields.insert(index),
                        "invalid_input",
                        "选定专业字段匹配了多个工程修订，请缩小影响路径。",
                    )?;
                    fields.push(field);
                }
                if fields.is_empty() {
                    continue;
                }
            }
            let reference = json!({
                "work_ref":row["work_ref"],"owner_plugin_id":row["owner_plugin_id"],
                "object_id":row["object_id"],"revision":row["revision"],"sha256":row["sha256"]
            });
            let owner = self.impact_owner(&reference["work_ref"])?;
            let detail = owner.work_change_plugin_detail(&reference["work_ref"], &reference, &fields)?;
            size += bytes(&detail)?.len();
            check_state_budget(size)?;
            details.push(detail);
        }
        ensure(
            selected_fields.is_none_or(|fields| matched_fields.len() == fields.len()),
            "invalid_input",
            "选定专业字段须来自影响路径中已匹配的工程。",
        )?;
        Ok(json!(details))
    }

    fn work_change_impact_scene_details(&self, impact: &Value, mut size: usize) -> Result<Value> {
        let mut seen = BTreeSet::new();
        let mut details = Vec::new();
        for path in impact.as_array().into_iter().flatten() {
            let registered = path["scripts"].as_array().into_iter().flatten()
                .flat_map(|script| script["scenes"].as_array().into_iter().flatten())
                .map(|scene| (impact::script_work(path), scene));
            let candidates = path["scene_candidates"].as_array().into_iter().flatten()
                .map(|candidate| (&candidate["work_ref"], &candidate["scene"]));
            for (work, scene) in registered.chain(candidates) {
                let reference = &scene["document_ref"];
                let range = &scene["range"];
                let start = integer(range, "byte_start")? as usize;
                let end = integer(range, "byte_end")? as usize;
                let key = (text(work, "workspace_id")?, text(reference, "document_id")?,
                    text(reference, "revision_id")?, start, end);
                if !seen.insert(key) {
                    continue;
                }
                check_state_budget(size + end.saturating_sub(start))?;
                let owner = self.impact_owner(work)?;
                let document = owner.historical_change_document(work, reference)?;
                // 影响路径已核对场次边界，同一修订与摘要保留原区间。
                let content = text(&document, "content")?.get(start..end).ok_or_else(|| {
                    Error::new("hetu.integrity_failure", "固定场次区间与原稿不一致。")
                })?;
                let detail = json!({"work_ref":work,"document_ref":reference,"range":range,
                    "heading":scene["heading"],"content":content});
                size += bytes(&detail)?.len();
                check_state_budget(size)?;
                details.push(detail);
            }
        }
        Ok(json!(details))
    }

    pub(super) fn work_transform_state(&self, work: &Value, baseline: &Value) -> Result<Value> {
        let (actual, usages) =
            self.work_change_baseline_with_usages(work, &baseline["selection"])?;
        ensure(
            actual["baseline"] == *baseline,
            "revision_conflict",
            "作品基线已变化，请重新选择转换输入。",
        )?;
        let drafts = actual["references"]["drafts"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|reference| {
                self.fixed_work_change_draft(work, reference)
                    .map(|draft| (reference, draft))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut documents = Vec::new();
        let mut content_bytes = 0;
        for reference in actual["references"]["documents"].as_array().unwrap() {
            let document = self.fixed_editable_document(work, reference, true)?;
            let draft = drafts
                .iter()
                .find(|(_, draft)| draft["document_ref"] == *reference);
            let content = text(draft.map_or(&document, |(_, draft)| draft), "content")?;
            let mut projected = json!({
                "document_ref":reference,
                "title":document["document"]["title"],
                "source_format":document["revision"]["source_format"]
            });
            let ranges = document_ranges(&baseline["selection"], &reference["document_id"]);
            if ranges.is_empty() {
                content_bytes += content.len();
                check_state_budget(content_bytes)?;
                projected["content"] = json!(content);
            } else {
                let mut excerpts = Vec::with_capacity(ranges.len());
                for range in ranges {
                    let excerpt = manuscript_slice(content, range)?;
                    content_bytes += excerpt.len();
                    check_state_budget(content_bytes)?;
                    excerpts.push(json!({
                        "byte_start":range["byte_start"],"byte_end":range["byte_end"],"content":excerpt
                    }));
                }
                projected["ranges"] = json!(excerpts);
            }
            if let Some((draft_ref, _)) = draft {
                projected["draft_ref"] = (*draft_ref).clone();
            }
            documents.push(projected);
        }
        let current = self.editable_change_work(work)?;
        let canon = self.get_work_blueprint(&json!({"work_ref":work}))?;
        let mut canon_state = Value::Null;
        if canon["initialized"] == true {
            canon_state = json!({"expected":actual["references"]["canon"]});
            if let Some(paths) = baseline["selection"]["canon_fields"]["paths"].as_array() {
                let mut size = 0;
                let mut fields = Vec::with_capacity(paths.len());
                for path in paths.iter().filter_map(Value::as_str) {
                    let value = canon["blueprint"].pointer(path).ok_or_else(|| {
                        Error::new("not_found", "固定设定集没有所选字段。")
                    })?;
                    size += bytes(value)?.len();
                    check_state_budget(size)?;
                    fields.push(json!({"path":path,"value":value}));
                }
                canon_state["fields"] = json!(fields);
            } else {
                canon_state["blueprint"] = canon["blueprint"].clone();
            }
        }
        let mut state = json!({
            "work_kind":work["kind"],
            "documents":documents,
            "structure":{
                "expected":{"revision":current["revision"],"sha256":actual["references"]["work"]["sha256"]},
                "order":structure_order(work, &current)?
            },
            "canon":canon_state,
            "resources":actual["references"]["resources"],
            "media":actual["references"]["media"]
        });
        if work["kind"] == "novel" {
            state["novel_directory"] = json!({
                "volumes":current["volumes"],"chapters":current["chapters"]
            });
        }
        if let Some(directory) = actual["references"].get("episode_directory") {
            state["episode_directory"] = directory.clone();
        }
        if let Some(objects) = actual["references"]["plugin_objects"].as_array() {
            let mut size = bytes(&state)?.len();
            let mut projection = Vec::with_capacity(objects.len());
            for reference in objects {
                let fields: Vec<_> = baseline["selection"]["plugin_object_fields"].as_array().into_iter().flatten()
                    .filter(|field| field["owner_plugin_id"] == reference["owner_plugin_id"]
                        && field["object_id"] == reference["object_id"]).collect();
                let detail = self.work_change_plugin_detail(work, reference, &fields)?;
                size += bytes(&detail)?.len();
                check_state_budget(size)?;
                projection.push(detail);
            }
            state["plugin_objects"] = json!(projection);
        }
        if let Some(candidates) = actual["references"].get("plugin_candidates") {
            state["plugin_candidates"] = candidates.clone();
        }
        if let Some(assets) = actual["references"].get("derived_assets") {
            state["derived_assets"] = assets.clone();
        }
        if let Some(links) = actual["references"].get("work_links") {
            state["work_links"] = links.clone();
        }
        if let Some(impact) = actual.get("impact") {
            state["impact"] = impact.clone();
            let fields = baseline["selection"]["impact_plugin_fields"].as_array().map(Vec::as_slice);
            if fields.is_some() || baseline["selection"]["include_impact_plugin_details"] == true {
                state["impact_plugin_details"] =
                    self.work_change_impact_plugin_details(impact, fields, bytes(&state)?.len())?;
            }
            if baseline["selection"]["include_impact_scene_details"] == true {
                state["impact_scene_details"] =
                    self.work_change_impact_scene_details(impact, bytes(&state)?.len())?;
            }
        }
        if actual["references"].get("resource_usages").is_some() {
            state["resource_usages"] = json!(usages);
        }
        if baseline["selection"]["include_source_details"] == true {
            let mut size = bytes(&state)?.len();
            check_state_budget(size)?;
            let mut resources = Vec::new();
            for reference in actual["references"]["resources"].as_array().unwrap() {
                let detail = self.work_change_resource_detail(work, reference)?;
                size += bytes(&detail)?.len();
                check_state_budget(size)?;
                resources.push(detail);
            }
            let mut media = Vec::new();
            for reference in actual["references"]["media"].as_array().unwrap() {
                let detail = self.work_change_media_detail(work, reference)?;
                size += bytes(&detail)?.len();
                check_state_budget(size)?;
                media.push(detail);
            }
            state["resource_details"] = json!(resources);
            state["media_details"] = json!(media);
        }
        check_state_budget(bytes(&state)?.len())?;
        Ok(state)
    }

    pub(in crate::application) fn transform_work_change(&self, input: &Value) -> Result<Value> {
        Ok(self.preview_work_transform(input)?.0)
    }

    pub(in crate::application) fn calculate_work_transform_output(&self, input: &Value) -> Result<Value> {
        let state = self.work_transform_state(&input["work_ref"], &input["baseline"])
            .map_err(|error| error.in_transform(TransformPhase::Baseline))?;
        Self::evaluate_calculation(input, &state)
    }

    pub(super) fn evaluate_calculation(input: &Value, state: &Value) -> Result<Value> {
        let (output, mut execution) = Self::run_work_calculation(input, state)?;
        ensure(output.is_object(), "invalid_input", "计算结果须为 JSON 对象。")
            .map_err(|error| error.in_transform(TransformPhase::Output))?;
        execution["state_sha256"] = json!(canonical_sha(state)?);
        execution["result_sha256"] = json!(canonical_sha(&output)?);
        Ok(json!({"output":output,"execution":execution}))
    }

    pub(in crate::application) fn get_work_transform_state(&self, input: &Value) -> Result<Value> {
        let work = &input["work_ref"];
        let baseline = &input["baseline"];
        let state = self.work_transform_state(work, baseline)?;
        let state_sha256 = canonical_sha(&state)?;
        let script_input = json!({
            "expected_state_sha256":state_sha256,"method":{"runtime":RUNTIME},"parameters":{}
        });
        let mut actions = vec![
            json!({"action":"hetu.work_changes.transform","input_patch":script_input,"fill":["/method/source"]}),
            json!({"action":"hetu.work_changes.calculate","input_patch":script_input,"fill":["/method/source"]}),
        ];
        if baseline["selection"].get("draft_refs").is_none() {
            actions.insert(0, json!({
                "action":"hetu.work_changes.preview","input_patch":{},"fill":["/documents"]
            }));
        }
        Ok(json!({
            "work_ref":work,"baseline_sha256":baseline["sha256"],"runtime":RUNTIME,
            "state_sha256":state_sha256,"state":state,
            "trial":{"fixed_input":{"work_ref":work,"baseline":baseline},"actions":actions}
        }))
    }

    pub(super) fn preview_work_transform(&self, input: &Value) -> Result<(Value, Value)> {
        let state = self.work_transform_state(&input["work_ref"], &input["baseline"])
            .map_err(|error| error.in_transform(TransformPhase::Baseline))?;
        let trial = self.preview_work_transform_in_state(input, &state)?;
        Ok((trial, state))
    }

    pub(super) fn preview_work_transform_in_state(
        &self,
        input: &Value,
        state: &Value,
    ) -> Result<Value> {
        let (candidate, execution) = Self::evaluate_work_transform(input, state)?;
        if input["baseline"]["selection"].get("draft_refs").is_some() {
            let (preview, _) = self.calculate_work_change_with_drafts(&candidate, Some(state))
                .map_err(|error| error.in_transform(TransformPhase::Preview))?;
            return Ok(json!({"draft_only":true,"preview":preview,"execution":execution}));
        }
        let (preview, _) = self.calculate_work_change(&candidate)
            .map_err(|error| error.in_transform(TransformPhase::Preview))?;
        Ok(json!({"change_input":candidate,"preview":preview,"execution":execution}))
    }

    pub(super) fn work_transform_execution(input: &Value) -> Result<Value> {
        let method = &input["method"];
        ensure(
            method["runtime"] == RUNTIME,
            "unsupported_version",
            "此安装版支持的作品转换运行时为 rhai-1.27.0/1。",
        )?;
        let source = text(method, "source")?;
        let parameters = &input["parameters"];
        ensure(
            source.len() <= MAX_SOURCE_BYTES && bytes(parameters)?.len() <= MAX_PARAMETERS_BYTES,
            "hetu.budget_exceeded",
            "转换源码最多 16 KiB，参数最多 8 KiB。",
        )?;
        let method_sha = canonical_sha(method)?;
        ensure(
            input
                .get("expected_method_sha256")
                .is_none_or(|value| value == &method_sha),
            "hetu.stale_evidence",
            "转换方法摘要不符，请重新读取方法。",
        )?;
        let mut execution = json!({
            "runtime":RUNTIME,"method_sha256":method_sha,
            "parameters_sha256":canonical_sha(parameters)?,
            "baseline_sha256":input["baseline"]["sha256"]
        });
        if input["baseline"]["selection"]["include_source_details"] == true {
            execution["source_details"] = json!(true);
        }
        Ok(execution)
    }

    pub(super) fn evaluate_work_transform(input: &Value, state: &Value) -> Result<(Value, Value)> {
        let (mut candidate, mut execution) = Self::run_work_calculation(input, state)?;
        Self::validate_transform_output(&candidate, state)
            .map_err(|error| error.in_transform(TransformPhase::Output))?;
        execution["result_sha256"] = json!(canonical_sha(&candidate)?);
        candidate["work_ref"] = input["work_ref"].clone();
        candidate["baseline"] = input["baseline"].clone();
        Ok((candidate, execution))
    }

    fn run_work_calculation(input: &Value, state: &Value) -> Result<(Value, Value)> {
        if let Some(expected) = input.get("expected_state_sha256") {
            ensure(
                *expected == canonical_sha(state)?,
                "hetu.stale_evidence",
                "试算状态与所读投影的摘要不符，请重新读取。",
            ).map_err(|error| error.in_transform(TransformPhase::Baseline))?;
        }
        let execution = Self::work_transform_execution(input)
            .map_err(|error| error.in_transform(TransformPhase::Method))?;
        check_state_budget(bytes(state)?.len()).map_err(|error| error.in_transform(TransformPhase::Baseline))?;
        let output = run_transform(
            text(&input["method"], "source")?,
            state,
            &input["parameters"],
        )?;
        ensure(
            bytes(&output)?.len() <= MAX_PREVIEW_INPUT_BYTES,
            "hetu.budget_exceeded",
            "转换输出超过 32 KiB。",
        )
            .map_err(|error| error.in_transform(TransformPhase::Output))?;
        Ok((output, execution))
    }

    fn validate_transform_output(candidate: &Value, state: &Value) -> Result<()> {
        let selected: BTreeSet<String> = state["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|document| text(&document["document_ref"], "document_id").map(str::to_owned))
            .collect::<Result<_>>()?;
        schema(candidate, &definition("transform_output"))?;
        for item in candidate["documents"].as_array().unwrap() {
            ensure(
                selected.contains(text(&item["document_ref"], "document_id")?),
                "forbidden",
                "转换输出只能修改基线中所选的文稿。",
            )?;
        }
        for change in candidate["media_changes"].as_array().into_iter().flatten() {
            ensure(
                state["media"].as_array().unwrap().contains(&change["media_ref"]),
                "forbidden", "转换输出只能修改基线中所选的视频成果。",
            )?;
            if let Some(asset) = change.get("replacement_asset_ref") {
                ensure(
                    state["derived_assets"].as_array().is_some_and(|assets| assets.iter().any(|entry| entry["asset_ref"] == *asset)),
                    "forbidden",
                    "转换输出的派生素材须选自本次基线。",
                )?;
            }
        }
        for reference in candidate["plugin_candidates"].as_array().into_iter().flatten() {
            ensure(
                state["plugin_candidates"].as_array().is_some_and(|options| {
                    options.iter().any(|option| option["candidate_ref"] == *reference)
                }),
                "forbidden",
                "转换输出的专业变更必须选自本次基线固定的候选。",
            )?;
        }
        let has_resource = |resource: &Value| state["resources"].as_array().unwrap().iter().any(|chosen| {
            ["resource_id", "revision", "sha256"].into_iter().all(|field| chosen[field] == resource[field])
        });
        let mut resource_results = BTreeMap::new();
        for change in candidate["resource_changes"].as_array().into_iter().flatten() {
            ensure(
                change.get("resource_ref").is_none_or(has_resource),
                "forbidden", "转换输出只能修改基线中所选的资料。",
            )?;
            ensure(
                resource_results.insert(text(change, "key")?, change["archive"] == true).is_none(),
                "invalid_input", "组内资料结果键重复。",
            )?;
        }
        for usage in candidate["resource_usages"].as_array().into_iter().flatten() {
            let resource = &usage["resource_ref"];
            let target = &usage["target_ref"];
            let chosen_resource = if let Some(key) = resource["result_key"].as_str() {
                match resource_results.get(key) {
                    Some(false) => true,
                    Some(true) => return Err(Error::new("invalid_input", "请选择活动的组内资料结果。")),
                    None => return Err(Error::new("invalid_input", "资料用法引用了不存在的组内资料结果。")),
                }
            } else {
                has_resource(resource)
            };
            let chosen_document = state["documents"].as_array().unwrap().iter().any(|document| {
                document["document_ref"]["document_id"] == target["document_id"]
                    && target.get("revision_id").is_none_or(|revision| {
                        document["document_ref"]["revision_id"] == *revision
                    })
            });
            let chosen_usage = usage["usage_id"].as_str().is_none_or(|id| {
                state["resource_usages"].as_array().into_iter().flatten().any(|chosen| {
                    let reference = &chosen["usage_ref"];
                    reference["usage_id"] == id
                        && reference["revision"] == usage["expected"]["revision"]
                        && reference["sha256"] == usage["expected"]["sha256"]
                })
            });
            ensure(
                chosen_resource && chosen_document && chosen_usage,
                "forbidden",
                "转换输出的资料、目标稿及既有用法须使用基线的固定引用。",
            )?;
        }
        Ok(())
    }
}
