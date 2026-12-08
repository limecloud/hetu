//! 整组变更中的资料引用继续保存为资料领域的用法修订。
use super::*;

const FIELDS: [&str; 4] = ["resource_ref", "target_ref", "role", "archived"];

pub(super) struct PendingResourceUsage {
    previous: Option<(Value, String)>,
    next: Value,
}

fn usage_ref(record: &Value, sha: &str) -> Value {
    json!({"usage_id":record["usage_id"],"revision":record["revision"],"sha256":sha})
}

fn usage_fields(record: &Value) -> Value {
    Value::Object(
        FIELDS
            .into_iter()
            .map(|field| (field.to_owned(), record[field].clone()))
            .collect(),
    )
}

fn view(input: &Value, resource: &Value, document: &Value) -> Value {
    json!({
        "resource_title":resource["title"],"resource_ref":input["resource_ref"],
        "document_title":document["title"],"target_ref":input["target_ref"],
        "role":input["role"],"archived":input["archived"]
    })
}

impl Kernel {
    pub(super) fn selected_resource_usage(
        &self,
        work: &Value,
        id: &str,
        resources: &[Value],
        documents: &[Value],
    ) -> Result<Value> {
        let (record, sha) = self.read_resource_usage(id, None)?;
        let source = resources
            .iter()
            .find(|resource| resource["resource_id"] == record["resource_ref"]["resource_id"]);
        let target = documents
            .iter()
            .find(|document| document["document_id"] == record["target_ref"]["document_id"]);
        let (Some(source), Some(target)) = (source, target) else {
            return Err(Error::new("forbidden", "请同时选入用法所属的文稿和资料。"));
        };
        self.work_resource_usage_view(work, &record, &[], &[])?;
        Ok(json!({
            "usage_ref":usage_ref(&record, &sha),
            "resource_ref":record["resource_ref"], "target_ref":record["target_ref"],
            "role":record["role"], "archived":record["archived"],
            "stale_resource":source["revision"]!=record["resource_ref"]["revision"],
            "stale_document":target["revision_id"]!=record["target_ref"]["revision_id"]
        }))
    }

    fn work_resource_usage_view(
        &self,
        work: &Value,
        input: &Value,
        documents: &[PendingDocument],
        changes: &[resource_changes::PendingResourceChange],
    ) -> Result<Value> {
        let stored;
        let reference = &input["resource_ref"];
        let resource = if let Some(key) = reference["result_key"].as_str() {
            let pending = changes.iter().find(|change| change.key == key)
                .ok_or_else(|| Error::new("invalid_input", "资料用法引用了不存在的组内资料结果。"))?;
            ensure(pending.next["state"] != "archived", "invalid_input", "请选择活动的组内资料结果。")?;
            &pending.next
        } else {
            stored = self.resource_usage_source(reference)?;
            &stored
        };
        ensure(
            resource["work_ref"] == *work,
            "forbidden",
            "资料用法只能关联当前作品的资料。",
        )?;
        let target = &input["target_ref"];
        let id = text(target, "document_id")?;
        let saved;
        let (document, content) = if let Some(sha256) = target["result_sha256"].as_str() {
            let pending = documents
                .iter()
                .find(|pending| pending.current["document"]["document_id"] == id)
                .ok_or_else(|| Error::new("invalid_input", "资料引用的结果文稿须在同组改动。"))?;
            ensure(
                digest(&pending.content) == sha256,
                "revision_conflict",
                "资料引用的结果正文摘要不符。",
            )?;
            (&pending.current["document"], pending.content.as_str())
        } else {
            saved = self.document_content(id, Some(text(target, "revision_id")?))?;
            (&saved["document"], text(&saved, "content")?)
        };
        self.validate_resource_usage_position(input, resource, document, content)?;
        Ok(view(input, resource, document))
    }

    pub(super) fn pending_work_resource_usages(
        &self,
        work: &Value,
        requests: &[Value],
        documents: &[PendingDocument],
        changes: &[resource_changes::PendingResourceChange],
    ) -> Result<(Vec<PendingResourceUsage>, Vec<Value>)> {
        let mut seen = BTreeSet::new();
        let mut pending = Vec::with_capacity(requests.len());
        let mut review = Vec::with_capacity(requests.len());
        for request in requests {
            let previous = if let Some(id) = request["usage_id"].as_str() {
                ensure(
                    seen.insert(id),
                    "invalid_input",
                    "同一资料用法每组只可修改一次。",
                )?;
                let (record, sha) = self.read_resource_usage(id, None)?;
                ensure(
                    request["expected"] == json!({"revision":record["revision"],"sha256":sha}),
                    "revision_conflict",
                    "资料用法已有后续改动。",
                )?;
                Some((record, sha))
            } else {
                ensure(
                    request["archived"] == false,
                    "invalid_input",
                    "请创建活动的资料用法。",
                )?;
                None
            };
            let next = usage_fields(request);
            let after = self.work_resource_usage_view(work, &next, documents, changes)?;
            let before = if let Some((record, _)) = &previous {
                ensure(
                    usage_fields(record) != next,
                    "invalid_input",
                    "请选择实际需要调整的资料用法。",
                )?;
                Some(self.work_resource_usage_view(work, record, &[], &[])?)
            } else {
                None
            };
            review.push(json!({"before":before,"after":after}));
            pending.push(PendingResourceUsage { previous, next });
        }
        Ok((pending, review))
    }

    pub(super) fn stage_work_resource_usages(
        &self,
        pending: Vec<PendingResourceUsage>,
        revisions: &[Value],
        resource_results: &BTreeMap<String, Value>,
        changes: &mut Changes,
    ) -> Result<Vec<Value>> {
        let mut result = Vec::with_capacity(pending.len());
        for usage in pending {
            let before = usage
                .previous
                .as_ref()
                .map(|(record, sha)| usage_ref(record, sha));
            let mut next = usage.next;
            if let Some(key) = next["resource_ref"]["result_key"].as_str() {
                next["resource_ref"] = resource_results.get(key).ok_or_else(|| {
                    Error::new("hetu.integrity_failure", "资料用法未绑定本组实际资料修订。")
                })?.clone();
            }
            let target = &mut next["target_ref"];
            if let Some(sha) = target.as_object_mut().unwrap().remove("result_sha256") {
                let saved = revisions
                    .iter()
                    .map(|pair| &pair["after"])
                    .find(|saved| {
                        saved["document_id"] == target["document_id"] && saved["sha256"] == sha
                    })
                    .ok_or_else(|| {
                        Error::new("hetu.integrity_failure", "结果未绑定本组正文修订。")
                    })?;
                target["revision_id"] = saved["revision_id"].clone();
            }
            let saved = self.stage_resource_usage(usage.previous, &next, changes)?;
            let after = usage_ref(&saved["usage"], text(&saved, "sha256")?);
            result.push(json!({"before":before,"after":after}));
        }
        Ok(result)
    }

    fn fixed_work_resource_usage(
        &self,
        work: &Value,
        reference: &Value,
        fixed: bool,
    ) -> Result<(Value, String, Value)> {
        let revision = integer(reference, "revision")?;
        let (record, sha) =
            self.read_resource_usage(text(reference, "usage_id")?, fixed.then_some(revision))?;
        let view = self.work_resource_usage_view(work, &record, &[], &[])?;
        ensure(
            usage_ref(&record, &sha) == *reference,
            if fixed {
                "hetu.integrity_failure"
            } else {
                "revision_conflict"
            },
            "资料用法的修订或摘要不符。",
        )?;
        Ok((record, sha, view))
    }

    pub(super) fn review_work_resource_usages(
        &self,
        work: &Value,
        pairs: &[Value],
    ) -> Result<Value> {
        let mut review = Vec::with_capacity(pairs.len());
        for pair in pairs {
            let (_, _, after) = self.fixed_work_resource_usage(work, &pair["after"], true)?;
            let before = if pair["before"].is_null() {
                None
            } else {
                Some(
                    self.fixed_work_resource_usage(work, &pair["before"], true)?
                        .2,
                )
            };
            review.push(json!({"before":before,"after":after}));
        }
        Ok(json!(review))
    }

    pub(super) fn restore_work_resource_usages(
        &self,
        work: &Value,
        pairs: &[Value],
        document_revisions: &[Value],
        documents: &[PendingDocument],
        changes: &[resource_changes::PendingResourceChange],
    ) -> Result<Vec<PendingResourceUsage>> {
        let mut requests = Vec::with_capacity(pairs.len());
        for pair in pairs {
            let (current, sha, _) = self.fixed_work_resource_usage(work, &pair["after"], false)?;
            let mut target = if pair["before"].is_null() {
                ensure(
                    current["revision"] == 1,
                    "hetu.integrity_failure",
                    "新增资料用法的原修订不符。",
                )?;
                let mut target = usage_fields(&current);
                target["archived"] = json!(true);
                target
            } else {
                let (before, before_sha, _) =
                    self.fixed_work_resource_usage(work, &pair["before"], true)?;
                ensure(
                    current["usage_id"] == before["usage_id"]
                        && current["previous_sha256"] == before_sha,
                    "hetu.integrity_failure",
                    "资料用法的前后修订无法对应。",
                )?;
                usage_fields(&before)
            };
            if target["archived"] == false {
                if let Some(change) = changes.iter().find(|change| {
                    change.restore_source.as_ref() == target.get("resource_ref")
                }) {
                    target["resource_ref"] = json!({"result_key":change.key});
                }
                let position = &mut target["target_ref"];
                if let Some(previous_document) = document_revisions
                    .iter()
                    .map(|pair| &pair["before"])
                    .find(|before| {
                        before["document_id"] == position["document_id"]
                            && before["revision_id"] == position["revision_id"]
                    })
                {
                    position.as_object_mut().unwrap().remove("revision_id");
                    position["result_sha256"] = previous_document["sha256"].clone();
                }
            }
            target["usage_id"] = current["usage_id"].clone();
            target["expected"] = json!({"revision":current["revision"],"sha256":sha});
            requests.push(target);
        }
        Ok(self
            .pending_work_resource_usages(work, &requests, documents, changes)?
            .0)
    }
}
