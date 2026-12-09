use super::*;
use std::collections::BTreeSet;

mod video_timeline;
mod video_rework;

pub(in crate::application) struct PendingPluginChange {
    before: Value,
    current: Value,
    next: Value,
    reference: Value,
    usage_path: String,
    archive_collections: Value,
}

fn object_ref(record: &Value, sha: &str) -> Value {
    json!({"owner_plugin_id":record["owner_plugin_id"],"object_id":record["object_id"],
        "revision":record["revision"],"sha256":sha})
}

fn restorable_content(original: &Value, applied: &Value, collections: &Value) -> Result<(Value, bool)> {
    fn rows<'a>(content: &'a Value, collection: &str) -> Result<&'a Vec<Value>> {
        let rows = content[collection].as_array().ok_or_else(|| {
            Error::new("invalid_input", "插件声明的归档补偿集合必须是数组。")
        })?;
        let mut ids = BTreeSet::new();
        for row in rows {
            let identity = text(row, "id")?;
            ensure(
                !identity.is_empty()
                    && ids.insert(identity)
                    && row.get("archived").is_none_or(Value::is_boolean),
                "invalid_input", "归档补偿条目须有唯一身份，显式归档状态须为布尔值。",
            )?;
        }
        Ok(rows)
    }
    let mut expected = original.clone();
    let mut retained = false;
    for collection in collections.as_array().into_iter().flatten() {
        let name = collection.as_str().ok_or_else(|| {
            Error::new("hetu.integrity_failure", "固定候选的归档补偿声明无效。")
        })?;
        let previous = rows(original, name)?;
        let ids: BTreeSet<_> = previous.iter().map(|row| row["id"].as_str().unwrap()).collect();
        let mut restored = previous.clone();
        for row in rows(applied, name)? {
            if !ids.contains(row["id"].as_str().unwrap()) {
                let mut archived = row.clone();
                archived["archived"] = json!(true);
                restored.push(archived);
                retained = true;
            }
        }
        expected[name] = json!(restored);
    }
    Ok((expected, retained))
}

#[cfg(test)]
mod archive_tests {
    use super::*;

    #[test]
    fn restore_archives_new_rows_without_rewriting_legacy_rows() {
        let original = json!({"reworks":[{"id":"legacy"}],"notes":"before"});
        let applied = json!({
            "reworks":[{"id":"legacy"},{"id":"new","notes":"result"}],
            "notes":"applied",
        });
        let collections = json!(["reworks"]);
        let (restored, retained) = restorable_content(&original, &applied, &collections).unwrap();
        assert!(retained);
        assert_eq!(restored, json!({
            "reworks":[{"id":"legacy"},{"id":"new","notes":"result","archived":true}],
            "notes":"before",
        }));
        let mut invalid = applied;
        invalid["reworks"][1]["archived"] = json!(null);
        assert!(restorable_content(&original, &invalid, &collections).is_err());
    }
}

fn visit_changed_fields(
    before: Option<&Value>,
    after: Option<&Value>,
    path: &mut Vec<String>,
    visit: &mut impl FnMut(&[String], Option<&Value>, Option<&Value>) -> bool,
) -> bool {
    if before == after {
        return true;
    }
    if before.is_none_or(Value::is_object) && after.is_none_or(Value::is_object) {
        let left = before.and_then(Value::as_object);
        let right = after.and_then(Value::as_object);
        let keys = left.into_iter().flat_map(|map| map.keys()).chain(
            right.into_iter().flat_map(|map| map.keys())
                .filter(|key| left.is_none_or(|map| !map.contains_key(*key))),
        );
        if keys.clone().next().is_some() {
            for key in keys {
                path.push(key.clone());
                let more = visit_changed_fields(
                    left.and_then(|map| map.get(key)),
                    right.and_then(|map| map.get(key)),
                    path,
                    visit,
                );
                path.pop();
                if !more {
                    return false;
                }
            }
            return true;
        }
    }
    if before.is_none_or(Value::is_array) && after.is_none_or(Value::is_array) {
        let left = before.and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let right = after.and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let length = left.len().max(right.len());
        if length > 0 {
            for index in 0..length {
                path.push((index + 1).to_string());
                let more = visit_changed_fields(left.get(index), right.get(index), path, visit);
                path.pop();
                if !more {
                    return false;
                }
            }
            return true;
        }
    }
    visit(path, before, after)
}

fn field_text(value: &Value) -> std::borrow::Cow<'_, str> {
    match value {
        Value::String(text) => std::borrow::Cow::Borrowed(text),
        _ => std::borrow::Cow::Owned(value.to_string()),
    }
}

fn comparison_page(before: &Value, after: &Value, selector: &Value) -> Result<Value> {
    let field = selector.get("field");
    let offset = match field {
        Some(field) => integer(field, "index")?,
        None => selector["offset"].as_u64().unwrap_or(0),
    } as usize;
    let mut index = 0;
    let mut rows = Vec::new();
    let mut selected = None;
    let mut next_offset = None;
    visit_changed_fields(
        before.get("content"),
        after.get("content"),
        &mut Vec::new(),
        &mut |path, before, after| {
            let row = index;
            index += 1;
            if row < offset {
                return true;
            }
            if let Some(field) = field {
                let value = if field["side"] == "before" { before } else { after };
                selected = Some(value.map(|value| field_text(value).into_owned()));
                return false;
            }
            const ROWS_PER_PAGE: usize = 8;
            if rows.len() == ROWS_PER_PAGE {
                next_offset = Some(row);
                return false;
            }
            let label = if path.len() > 10 {
                path[..5].iter().chain(std::iter::once(&"…".to_string()))
                    .chain(path[path.len() - 4..].iter())
                    .map(|key| key.chars().take(32).collect::<String>()).collect::<Vec<_>>()
            } else {
                path.iter().map(|key| key.chars().take(32).collect::<String>()).collect()
            };
            let preview = |value: Option<&Value>| value.map(|value| {
                let text = field_text(value);
                let end = text.char_indices().nth(96).map(|(position, _)| position);
                json!({"text": &text[..end.unwrap_or(text.len())], "shortened": end.is_some()})
            });
            rows.push(json!({"index":row,"path":label,"before":preview(before),"after":preview(after)}));
            true
        },
    );
    if let Some(field) = field {
        let value = selected.ok_or_else(|| Error::new("not_found", "本次改动没有选定字段。"))?;
        let page = value.map(|value| crate::machine::text_page(&value,
            &json!({"range":{"byte_start":field["offset"]},"max_bytes":8192}))).transpose()?;
        return Ok(json!({"field":field,"page":page}));
    }
    ensure(offset <= index, "invalid_input", "字段偏移超出本次专业改动。")?;
    Ok(json!({"offset":offset,"rows":rows,"next_offset":next_offset}))
}

fn review_content(before: &Value, after: &Value) -> Result<Value> {
    fn visit(before: &Value, after: &Value, path: &mut Vec<String>, rows: &mut Vec<Value>) {
        if before == after || rows.len() > 8 {
            return;
        }
        if path.len() < 7 {
            if let (Some(left), Some(right)) = (before.as_object(), after.as_object()) {
                for key in left
                    .keys()
                    .chain(right.keys().filter(|key| !left.contains_key(*key)))
                {
                    path.push(key.chars().take(32).collect());
                    visit(&before[key], &after[key], path, rows);
                    path.pop();
                }
                return;
            }
            if let (Some(left), Some(right)) = (before.as_array(), after.as_array()) {
                for index in 0..left.len().max(right.len()) {
                    path.push((index + 1).to_string());
                    visit(&before[index], &after[index], path, rows);
                    path.pop();
                }
                return;
            }
            if before.is_null() && (after.is_array() || after.is_object()) {
                visit(&empty_collection(after), after, path, rows);
                return;
            }
            if after.is_null() && (before.is_array() || before.is_object()) {
                visit(before, &empty_collection(before), path, rows);
                return;
            }
        }
        rows.push(json!({"path":path,"before":scalar(before),"after":scalar(after)}));
    }

    fn empty_collection(value: &Value) -> Value {
        if value.is_array() {
            json!([])
        } else {
            json!({})
        }
    }

    fn scalar(value: &Value) -> Value {
        if let Some(string) = value.as_str() {
            let mut chars = string.chars();
            let mut preview = chars.by_ref().take(72).collect::<String>();
            if chars.next().is_some() {
                preview.push('…');
            }
            return json!(preview);
        }
        if value.is_object() || value.is_array() {
            return json!({"collection":true});
        }
        value.clone()
    }

    let mut rows = Vec::new();
    visit(
        &before["content"],
        &after["content"],
        &mut Vec::new(),
        &mut rows,
    );
    let mut abbreviated = rows.len() > 8;
    rows.truncate(8);
    while serde_json::to_vec(&rows)?.len() > 3072 {
        rows.pop();
        abbreviated = true;
    }
    let mut review = json!({"fields":rows,"abbreviated":abbreviated});
    if video_timeline::check_project(before).is_ok() && video_timeline::check_project(after).is_ok()
        && ["feedback", "reworks"].iter().any(|key| before["content"][*key] != after["content"][*key])
    {
        review["rework_changed"] = json!(true);
    }
    Ok(review)
}

impl Kernel {
    fn fixed_plugin_change_side(&self, work: &Value, reference: &Value) -> Result<Value> {
        let (record, sha) = self.extension_object(
            work,
            text(reference, "owner_plugin_id")?,
            text(reference, "object_id")?,
            Some(integer(reference, "revision")?),
        )?;
        ensure(
            object_ref(&record, &sha) == *reference,
            "hetu.integrity_failure",
            "专业历史修订摘要不符。",
        )?;
        Ok(record)
    }

    pub(in crate::application) fn read_work_change_plugin_comparison(
        &self,
        work: &Value,
        changes: &Value,
        selector: &Value,
        historical: bool,
    ) -> Result<Value> {
        let row = changes.as_array().into_iter().flatten()
            .find(|row| row["candidate_ref"]["sha256"] == selector["candidate_sha256"])
            .ok_or_else(|| Error::new("not_found", "本次改动未包含该专业工程。"))?;
        let before = self.fixed_plugin_change_side(work, &row["before"])?;
        let after = if historical {
            self.fixed_plugin_change_side(work, &row["after"])?
        } else {
            let reference = &row["candidate_ref"];
            let operation = self.store.json(&operation_path(
                work,
                text(reference, "owner_plugin_id")?,
                text(reference, "operation_key")?,
            )?)?;
            let candidate = self.fixed_plugin_work_change_candidate(&operation, &reference["sha256"])?;
            ensure(
                operation["result"]["data"]["candidate_ref"] == *reference
                    && candidate["before"] == row["before"]
                    && candidate["object"]["work_ref"] == *work,
                "hetu.integrity_failure",
                "专业候选与原方案不符。",
            )?;
            candidate["object"].clone()
        };
        let mut result = if let Some(selection) = selector.get("clip") {
            let chosen = if selection["side"] == "before" { &before } else { &after };
            video_timeline::check_project(chosen)?;
            let edit = chosen["content"]["edits"].as_array().into_iter().flatten()
                .find(|edit| edit["id"] == selection["edit_id"])
                .ok_or_else(|| Error::new("not_found", "原方案的这一侧没有此剪辑。"))?;
            let clip = edit["clips"].as_array().into_iter().flatten()
                .find(|clip| clip["id"] == selection["clip_id"])
                .ok_or_else(|| Error::new("not_found", "原剪辑没有此片段。"))?;
            let source = chosen["content"]["takes"].as_array().into_iter().flatten()
                .find(|take| take["id"] == clip["take_id"])
                .and_then(|take| video_timeline::asset_at(chosen, &take["media_source_index"]));
            json!({"clip":{
                "selection":selection,"edit_title":edit["title"],"clip":clip,
                "source_asset":source,"render_asset":video_timeline::asset_at(chosen, &edit["render_source_index"])
            }})
        } else if let Some(timeline) = selector.get("timeline") {
            video_timeline::read(&before, &after, timeline)?
        } else if let Some(rework) = selector.get("rework_review") {
            video_rework::read(&before, &after, rework)?
        } else if let Some(snapshot) = selector.get("snapshot") {
            let chosen = if snapshot["side"] == "before" { &before } else { &after };
            let content = serde_json::to_string(&json!({
                "content": chosen["content"],
                "source_refs": chosen["source_refs"],
                "schema_version": chosen["schema_version"]
            }))?;
            let page = crate::machine::text_page(
                &content,
                &json!({"range":{"byte_start":snapshot["offset"]},"max_bytes":8192}),
            )?;
            json!({"snapshot":snapshot,"page":page})
        } else {
            comparison_page(&before, &after, selector)?
        };
        result["candidate_sha256"] = selector["candidate_sha256"].clone();
        Ok(result)
    }

    fn fixed_plugin_work_change_candidate<'a>(
        &self,
        operation: &'a Value,
        sha: &Value,
    ) -> Result<&'a Value> {
        let candidate = &operation["candidate"];
        ensure(
            candidate.is_object()
                && operation["result"]["data"]["candidate_ref"]["sha256"] == *sha
                && digest(serde_json_canonicalizer::to_vec(candidate)?) == *sha,
            "hetu.stale_evidence",
            "专业候选与原操作记录不符。",
        )?;
        Ok(candidate)
    }

    pub(super) fn read_plugin_work_change_candidate(
        &self,
        work: &Value,
        owner: &str,
        operation: &Value,
        selection: &Value,
    ) -> Result<Value> {
        let candidate = self.fixed_plugin_work_change_candidate(operation, &selection["sha256"])?;
        let before = &candidate["before"];
        let record = if selection["side"] == "before" {
            let (record, sha) = self.extension_object(
                work,
                owner,
                text(before, "object_id")?,
                Some(integer(before, "revision")?),
            )?;
            ensure(
                object_ref(&record, &sha) == *before,
                "hetu.integrity_failure",
                "专业原修订摘要不符。",
            )?;
            record
        } else {
            candidate["object"].clone()
        };
        let content = serde_json::to_string_pretty(&record["content"])?;
        crate::machine::text_page(
            &content,
            &json!({"range":{"byte_start":selection["offset"]},"max_bytes":8192}),
        )
    }

    fn plugin_candidate_asset_heads(&self, sources: &Value) -> Result<Value> {
        let heads = sources
            .as_array()
            .unwrap()
            .iter()
            .filter(|source| source["kind"] == "asset")
            .map(|source| {
                let id = text(source, "asset_id")?;
                let (asset, sha, _) = self.read_media_record("asset", id, None)?;
                Ok(json!({"asset_id":id,"revision":asset["revision"],"sha256":sha}))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(json!(heads))
    }

    pub(super) fn save_plugin_work_change_candidate(
        &self,
        work: &Value,
        owner: &str,
        input: &Value,
        next: Value,
        archive_collections: Option<&Value>,
        input_sha: &str,
        path: String,
        schema_candidate: bool,
    ) -> Result<Value> {
        let asset_heads = self.plugin_candidate_asset_heads(&next["source_refs"])?;
        if !schema_candidate {
            for asset in asset_heads.as_array().unwrap() {
                ensure(
                    input["observed_asset_revisions"][text(asset, "asset_id")?] == asset["revision"],
                    "revision_conflict",
                    "插件验证的素材登记版本已变化或缺少读取回执。",
                )?;
            }
        }
        let mut candidate = json!({
            "before":{"owner_plugin_id":owner,"object_id":next["object_id"],
                "revision":input["expected_revision"],"sha256":input["expected_sha256"]},
            "asset_heads":asset_heads,
            "object":next
        });
        if let Some(collections) = archive_collections {
            candidate["restore_archive_collections"] = collections.clone();
        }
        if schema_candidate {
            let mut arguments = input.as_object().unwrap().clone();
            arguments.remove("work_ref");
            arguments.remove("operation_key");
            arguments.remove("invocation_sha256");
            candidate["invocation"] = json!({"action":"hetu.extensions.objects.save",
                "arguments_sha256":digest(serde_json_canonicalizer::to_vec(&arguments)?)});
        } else if let Some(invocation) = input.get("candidate_invocation") {
            closed(invocation, &["action", "arguments_sha256"], &[])?;
            let action = text(invocation, "action")?;
            ensure(!action.is_empty() && action.len() <= 150 && !action.chars().any(char::is_control),
                "invalid_input", "专业候选动作名称无效。")?;
            sha(text(invocation, "arguments_sha256")?)?;
            candidate["invocation"] = invocation.clone();
        }
        let key = text(input, "operation_key")?;
        let reference = json!({"owner_plugin_id":owner,"kind":candidate["object"]["kind"],
            "operation_key":key,"sha256":digest(serde_json_canonicalizer::to_vec(&candidate)?)});
        let mut result = domain::success(
            "hetu.plugins.work_change_candidate",
            self.scope(),
            json!({
                "work_ref":work,"candidate_ref":reference,"before":candidate["before"]
            }),
        );
        result["operation"] = extension_operation(key, input_sha);
        let mut changes = Changes::new();
        changes.insert(path, bytes(&json!({"input_sha256":input_sha,
            "invocation_sha256":input["invocation_sha256"],"result":result,"candidate":candidate}))?);
        self.store.transaction(&changes)?;
        Ok(result)
    }

    pub(in crate::application) fn pending_plugin_work_changes(
        &self,
        work: &Value,
        references: &[Value],
    ) -> Result<(Vec<PendingPluginChange>, Vec<Value>)> {
        self.collect_plugin_work_changes(work, references, false)
    }

    pub(in crate::application) fn match_plugin_calculation(
        &self,
        work: &Value,
        reference: &Value,
        state: &Value,
        output: &Value,
        output_sha: &Value,
    ) -> Result<Value> {
        let owner = text(reference, "owner_plugin_id")?;
        plugin_id(owner)?;
        let key = text(reference, "operation_key")?;
        let operation = self.store.json(&operation_path(work, owner, key)?)?;
        let candidate = self.fixed_plugin_work_change_candidate(&operation, &reference["sha256"])?;
        let before = &candidate["before"];
        ensure(
            operation["result"]["data"]["candidate_ref"] == *reference
                && candidate["object"]["work_ref"] == *work
                && state["plugin_objects"].as_array().into_iter().flatten()
                    .any(|object| object["object_ref"] == *before),
            "hetu.stale_evidence", "专业候选的原工程不在本次固定计算中。",
        )?;
        let invocation = candidate.get("invocation")
            .ok_or_else(|| Error::new("hetu.replay_unavailable", "原候选缺少专业动作参数摘要，请重新准备。"))?;
        ensure(
            output.get("operation_key").is_none() && invocation["arguments_sha256"] == *output_sha,
            "hetu.stale_evidence", "计算输出与专业候选实际使用的参数不符。",
        )?;
        Ok(json!({
            "action":invocation["action"],"candidate_ref":reference,
            "package_sha256":candidate["object"]["package_sha256"]
        }))
    }

    pub(in crate::application) fn plugin_work_change_options(
        &self,
        work: &Value,
        references: &[Value],
    ) -> Result<Vec<Value>> {
        let (_, review) = self.collect_plugin_work_changes(work, references, true)?;
        Ok(review)
    }

    fn collect_plugin_work_changes(
        &self,
        work: &Value,
        references: &[Value],
        allow_alternatives: bool,
    ) -> Result<(Vec<PendingPluginChange>, Vec<Value>)> {
        let mut objects = BTreeSet::new();
        let mut packages = BTreeSet::new();
        let mut pending = Vec::new();
        let mut review = Vec::new();
        for reference in references {
            let owner = text(reference, "owner_plugin_id")?;
            plugin_id(owner)?;
            let key = text(reference, "operation_key")?;
            let operation = self.store.json(&operation_path(work, owner, key)?)?;
            let candidate = &operation["candidate"];
            ensure(
                operation["result"]["data"]["candidate_ref"] == *reference
                    && candidate.is_object()
                    && digest(serde_json_canonicalizer::to_vec(candidate)?) == reference["sha256"],
                "hetu.stale_evidence",
                "专业候选与原操作记录不符。",
            )?;
            let next = &candidate["object"];
            let id = text(next, "object_id")?;
            ensure(
                allow_alternatives || objects.insert((owner, id.to_owned())),
                "invalid_input",
                "同一专业对象只能提交一个候选。",
            )?;
            let usage_path = format!(
                ".hetu/extension-candidate-uses/{}.json",
                text(reference, "sha256")?
            );
            ensure(
                !self.store.exists(&usage_path)?,
                "revision_conflict",
                "专业候选已沿原作品变更使用。",
            )?;
            let (current, sha) = self.extension_object(work, owner, id, None)?;
            let before = object_ref(&current, &sha);
            ensure(
                before == candidate["before"],
                "revision_conflict",
                "专业对象已变化，请重新比较。",
            )?;
            self.validate_extension_sources(work, &next["source_refs"])?;
            ensure(
                self.plugin_candidate_asset_heads(&next["source_refs"])?
                    == candidate["asset_heads"],
                "revision_conflict",
                "专业候选的素材登记已变化，请重新验证。",
            )?;
            packages.insert((owner, text(next, "package_sha256")?.to_owned()));
            review.push(json!({"candidate_ref":reference,"before":before,
                "previous_title":current["title"],"next_title":next["title"],
                "next_revision":next["revision"],"package_sha256":next["package_sha256"],
                "source_count":next["source_refs"].as_array().unwrap().len(),
                "content_review":review_content(&current,next)?}));
            pending.push(PendingPluginChange {
                before,
                current,
                next: next.clone(),
                reference: reference.clone(),
                usage_path,
                archive_collections: candidate["restore_archive_collections"].clone(),
            });
        }
        if !packages.is_empty() {
            let requirements: Vec<_> = packages
                .into_iter()
                .map(|(owner, sha)| {
                    json!({
                        "plugin_id":owner,"package_sha256":sha
                    })
                })
                .collect();
            crate::plugin_settings::request(
                self.execution_client.as_deref().unwrap_or("generic"),
                "private.require-active-packages",
                &json!({"packages":requirements}),
            )?;
        }
        Ok((pending, review))
    }

    pub(in crate::application) fn stage_plugin_work_changes(
        &self,
        work: &Value,
        pending: Vec<PendingPluginChange>,
        change_id: &str,
        changes: &mut Changes,
    ) -> Result<Vec<Value>> {
        pending
            .into_iter()
            .map(|item| {
                let owner = text(&item.next, "owner_plugin_id")?;
                let sha = self.stage_versioned_record(
                    &collection(work, owner)?,
                    "object_id",
                    &item.next,
                    changes,
                )?;
                changes.insert(
                    item.usage_path,
                    bytes(&json!({"change_id":change_id,"candidate_ref":item.reference}))?,
                );
                Ok(
                    json!({"before":item.before,"after":object_ref(&item.next,&sha),
                "candidate_ref":item.reference,"kind":item.next["kind"]}),
                )
            })
            .collect()
    }

    pub(in crate::application) fn review_plugin_work_changes(
        &self,
        work: &Value,
        pairs: &[Value],
    ) -> Result<Vec<Value>> {
        pairs.iter().map(|pair| {
            let read = |reference: &Value| -> Result<Value> {
                let (record, sha) = self.extension_object(work, text(reference, "owner_plugin_id")?,
                    text(reference, "object_id")?, Some(integer(reference, "revision")?))?;
                ensure(object_ref(&record, &sha) == *reference, "hetu.integrity_failure", "专业历史修订摘要不符。")?;
                Ok(record)
            };
            let before = read(&pair["before"])?;
            let after = read(&pair["after"])?;
            Ok(json!({"before":pair["before"],"candidate_ref":pair["candidate_ref"],
                "previous_title":before["title"],"next_title":after["title"],"next_revision":after["revision"],
                "source_count":after["source_refs"].as_array().unwrap().len(),
                "package_sha256":after["package_sha256"],"content_review":review_content(&before,&after)?}))
        }).collect()
    }

    pub(in crate::application) fn restore_plugin_work_changes(
        &self,
        work: &Value,
        original: &Value,
        references: &[Value],
    ) -> Result<(Vec<PendingPluginChange>, Vec<Value>)> {
        let pairs = original.as_array().map_or(&[] as &[Value], Vec::as_slice);
        ensure(
            pairs.len() == references.len(),
            "invalid_input",
            "请为每个原专业对象准备一个经过原插件验证的逆向候选。",
        )?;
        let (pending, review) = self.pending_plugin_work_changes(work, references)?;
        for item in &pending {
            let pair = pairs
                .iter()
                .find(|pair| pair["after"] == item.before)
                .ok_or_else(|| {
                    Error::new(
                        "revision_conflict",
                        "专业逆向候选必须基于原变更的后置修订。",
                    )
                })?;
            let before = &pair["before"];
            let (original, sha) = self.extension_object(
                work,
                text(before, "owner_plugin_id")?,
                text(before, "object_id")?,
                Some(integer(before, "revision")?),
            )?;
            ensure(
                object_ref(&original, &sha) == *before,
                "hetu.integrity_failure",
                "专业原修订摘要不符。",
            )?;
            let (expected, retains_rows) = restorable_content(
                &original["content"], &item.current["content"], &item.archive_collections,
            )?;
            ensure(
                item.next["title"] == original["title"]
                    && item.next["content"] == expected
                    && item.next["source_refs"]
                        .as_array()
                        .zip(original["source_refs"].as_array())
                        .is_some_and(|(next, previous)| next.starts_with(previous)
                            && (!retains_rows || item.current["source_refs"].as_array()
                                .is_some_and(|applied| next.starts_with(applied)))),
                "invalid_input",
                "逆向候选应恢复原专业内容。不可逆的专业记录须使用插件支持的补偿操作。",
            )?;
        }
        Ok((pending, review))
    }
}
