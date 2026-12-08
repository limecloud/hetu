//! 成组预览只计算资料内容，提交后用实际修订绑定用法。
use super::*;
use crate::application::resources::RESOURCE_CONTENT_FIELDS;

pub(super) struct PendingResourceChange {
    pub(super) key: String,
    previous: Option<(Value, String)>,
    pub(super) next: Value,
    created_in_group: bool,
    pub(super) restore_source: Option<Value>,
}

fn resource_ref(record: &Value, sha: &str) -> Value {
    json!({"resource_id":record["resource_id"],"revision":record["revision"],"sha256":sha})
}

fn content(record: &Value) -> Value {
    Value::Object(RESOURCE_CONTENT_FIELDS.into_iter()
        .map(|field| (field.to_owned(), record[field].clone())).collect())
}

fn describe(record: &Value, reference: Option<Value>) -> Value {
    json!({"content":content(record),"state":record["state"],"resource_ref":reference})
}

impl Kernel {
    fn fixed_group_resource(&self, work: &Value, reference: &Value, historical: bool) -> Result<(Value, String)> {
        let id = text(reference, "resource_id")?;
        let revision = integer(reference, "revision")?;
        let (record, sha, _) = self.read_resource(id, historical.then_some(revision))?;
        ensure(record["work_ref"] == *work, "forbidden", "资料不属于当前作品。")?;
        ensure(
            resource_ref(&record, &sha) == *reference,
            if historical { "hetu.integrity_failure" } else { "revision_conflict" },
            "资料修订或摘要不符，请重新比较。",
        )?;
        Ok((record, sha))
    }

    pub(super) fn pending_resource_changes(
        &self, work: &Value, requests: &[Value],
    ) -> Result<(Vec<PendingResourceChange>, Vec<Value>)> {
        let mut keys = BTreeSet::new();
        let mut ids = BTreeSet::new();
        let mut pending = Vec::new();
        let mut review = Vec::new();
        for request in requests {
            let key = text(request, "key")?;
            ensure(keys.insert(key), "invalid_input", "组内资料结果键重复。")?;
            let previous = request.get("resource_ref").map(|reference| {
                let id = text(reference, "resource_id")?;
                ensure(ids.insert(id), "invalid_input", "同一资料每组只可修改一次。")?;
                self.fixed_group_resource(work, reference, false)
            }).transpose()?;
            self.resource_write_access(previous.as_ref().map(|(record, _)| record))?;
            let mut next = previous.as_ref().map_or_else(
                || json!({"work_ref":work,"state":"draft"}),
                |(record, _)| record.clone(),
            );
            if let Some(fields) = request.get("content") {
                self.validate_resource_fields(fields, Some(work))?;
                next.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            } else {
                next["state"] = json!("archived");
            }
            ensure(
                previous.as_ref().is_none_or(|(before, _)| *before != next),
                "invalid_input", "请选择实际需要调整的资料。",
            )?;
            let before = previous.as_ref().map(|(record, sha)| describe(record, Some(resource_ref(record, sha))));
            review.push(json!({"before":before,"after":describe(&next, None)}));
            pending.push(PendingResourceChange {
                key:key.to_owned(), previous, next, created_in_group:false, restore_source:None,
            });
        }
        Ok((pending, review))
    }

    pub(super) fn stage_resource_changes(
        &self, pending: Vec<PendingResourceChange>, changes: &mut Changes,
    ) -> Result<(Vec<Value>, BTreeMap<String, Value>)> {
        let mut pairs = Vec::new();
        let mut references = BTreeMap::new();
        for change in pending {
            let mut next = change.next;
            let created = change.previous.is_none() || change.created_in_group;
            let (before, saved) = if let Some((previous, sha)) = change.previous {
                let reference = resource_ref(&previous, &sha);
                self.advance_record(&mut next, &sha)?;
                (Some(reference), self.stage_resource_record(next, changes)?)
            } else {
                let owner = next["work_ref"].clone();
                (None, self.stage_new_resource(&next, Some(owner), changes)?)
            };
            let after = resource_ref(&saved["resource"], text(&saved, "sha256")?);
            references.insert(change.key, after.clone());
            pairs.push(json!({"before":before,"after":after,"created_in_group":created}));
        }
        Ok((pairs, references))
    }

    pub(super) fn review_resource_changes(&self, work: &Value, pairs: &[Value]) -> Result<Value> {
        let read = |reference: &Value| -> Result<Option<Value>> {
            if reference.is_null() {
                return Ok(None);
            }
            let (record, _) = self.fixed_group_resource(work, reference, true)?;
            Ok(Some(describe(&record, Some(reference.clone()))))
        };
        let rows = pairs.iter().map(|pair| Ok(json!({
            "before":read(&pair["before"])?,"after":read(&pair["after"])?
        }))).collect::<Result<Vec<_>>>()?;
        Ok(json!(rows))
    }

    pub(super) fn restore_resource_changes(
        &self, work: &Value, pairs: &[Value], usage_pairs: &[Value],
    ) -> Result<Vec<PendingResourceChange>> {
        let mut pending = Vec::new();
        for pair in pairs {
            let (current, sha) = self.fixed_group_resource(work, &pair["after"], false)?;
            let previous_ref = &pair["before"];
            let created_in_group = pair["created_in_group"] == true;
            let mut next = current.clone();
            if previous_ref.is_null() {
                ensure(
                    created_in_group && current["revision"] == 1,
                    "hetu.integrity_failure", "新增资料的原修订不符。",
                )?;
                next["state"] = json!("archived");
            } else {
                let (previous, previous_sha) = self.fixed_group_resource(work, previous_ref, true)?;
                ensure(
                    current["resource_id"] == previous["resource_id"] && current["previous_sha256"] == previous_sha,
                    "hetu.integrity_failure", "资料的前后修订无法对应。",
                )?;
                next.as_object_mut().unwrap().extend(content(&previous).as_object().unwrap().clone());
                next["state"] = previous["state"].clone();
            }
            if created_in_group && next["state"] == "archived" {
                let mut adjusted = BTreeSet::new();
                for usage in usage_pairs {
                    if usage["before"].is_null() {
                        adjusted.insert(text(&usage["after"], "usage_id")?);
                        continue;
                    }
                    let before = &usage["before"];
                    let (record, _) = self.read_resource_usage(
                        text(before, "usage_id")?, Some(integer(before, "revision")?),
                    )?;
                    if record["archived"] == true || record["resource_ref"]["resource_id"] != current["resource_id"] {
                        adjusted.insert(text(before, "usage_id")?);
                    }
                }
                self.check_resource_usage_archive(&current["resource_id"], &adjusted)?;
            }
            pending.push(PendingResourceChange {
                key:text(&current, "resource_id")?.to_owned(), previous:Some((current, sha)), next,
                created_in_group, restore_source:previous_ref.is_object().then(|| previous_ref.clone()),
            });
        }
        Ok(pending)
    }
}
