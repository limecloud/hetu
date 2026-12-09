use super::*;

const GROUP_ACTION: &str = "hetu.work_changes.review_group";

pub(crate) fn review_group(
    input: &Value,
    cancelled: &dyn Fn() -> bool,
    mut read: impl FnMut(&Value) -> Result<Value>,
) -> Result<Value> {
    let items = input["items"].as_array().unwrap();
    let mut seen = BTreeSet::new();
    for item in items {
        ensure(
            seen.insert((text(&item["work_ref"], "workspace_id")?, text(item, "proposal_id")?)),
            "invalid_input",
            "同一个固定方案只能纳入一次。",
        )?;
    }
    ensure(
        items.iter().any(|item| item["work_ref"] != items[0]["work_ref"]),
        "invalid_input",
        "成组回读须选择至少两个作品。",
    )?;

    let mut rows = Vec::with_capacity(items.len());
    for item in items {
        ensure(!cancelled(), "cancelled", "成组回读已取消。")?;
        let response = read(item)?;
        let mut row = json!({
            "work_ref": item["work_ref"],
            "proposal_id": item["proposal_id"],
            "proposal_sha256": item["proposal_sha256"]
        });
        if response["status"] == "succeeded" {
            let view = &response["data"];
            ensure(
                view["work_change_review"]["impact_requires_authorization"] != true
                    && view["input"]["work_ref"] == item["work_ref"],
                "forbidden",
                "固定方案与所选作品或关联证据授权不符。",
            )?;
            ensure(
                matches!(view["action"].as_str(), Some("hetu.work_changes.apply" | "hetu.work_changes.restore")),
                "invalid_input",
                "请选择成组变更的提交或撤销方案。",
            )?;
            for field in ["action", "summary", "state", "state_revision", "is_current", "is_expired"] {
                row[field] = view[field].clone();
            }
            if let Some(blocker) = view.get("plugin_blocker") {
                row["plugin_blocker"] = blocker.clone();
            }
            if view["state"] == "executed" {
                ensure(
                    view["result"]["change_ref"].is_object(),
                    "hetu.integrity_failure",
                    "已执行的作品方案缺少固定变更引用。",
                )?;
                row["change_ref"] = view["result"]["change_ref"].clone();
                if let Some(original) = view["result"]["change"]["restores"].as_object() {
                    row["restores"] = json!(original);
                }
            }
        } else {
            let code = &response["error"]["code"];
            ensure(code != "forbidden", "forbidden", "本组存在当前无权回读的方案。")?;
            ensure(code != "cancelled", "cancelled", "成组回读已取消。")?;
            ensure(code != "hetu.stale_evidence", "hetu.stale_evidence", "固定方案摘要不符。")?;
            row["state"] = json!("unavailable");
            row["error_code"] = code.clone();
        }
        rows.push(row);
    }
    ensure(!cancelled(), "cancelled", "成组回读已取消。")?;
    let completed_count = rows.iter().filter(|row| row["state"] == "executed").count();
    Ok(json!({
        "group_sha256": digest(serde_json_canonicalizer::to_vec(items)?),
        "completed_count": completed_count,
        "items": rows
    }))
}

impl Kernel {
    fn author_group_owner(&self, work: &Value, registrations: &[Value]) -> Result<Self> {
        ensure(self.is_author(), "forbidden", "跨作品审阅只允许可信作者宿主。")?;
        let registration = registrations.iter().find(|row| row["work_ref"] == *work)
            .ok_or_else(|| Error::new("not_found", "作品登记不可用，请核对创作库。"))?;
        Ok(Self::open_registered_author_targets(&[work.clone()], &[registration.clone()])?.remove(0))
    }

    pub fn author_group_options(&self, input: &Value, registrations: &[Value]) -> Result<Value> {
        let owner = self.author_group_owner(&input["work_ref"], registrations)?;
        let mut page = json!({"limit":20});
        if let Some(cursor) = input.get("cursor") {
            page["cursor"] = cursor.clone();
        }
        let result = owner.request(json!({"action":"hetu.agent_operations.list","contract_revision":"1","input":page}));
        ensure(result["status"] == "succeeded", "hetu.io_failure", "未能读取作品的固定管理方案。")?;
        let options: Vec<_> = result["data"]["proposals"].as_array().unwrap().iter()
            .filter(|row| matches!(row["action"].as_str(), Some("hetu.work_changes.apply" | "hetu.work_changes.restore")))
            .map(|row| json!({"proposal_id":row["proposal_id"],"proposal_sha256":row["proposal_sha256"],
                "summary":row["summary"],"state":row["state"]}))
            .collect();
        Ok(json!({"options":options,"next_cursor":result["data"]["next_cursor"]}))
    }

    pub fn author_group_targets(&self, input: &Value, registrations: &[Value]) -> Result<Value> {
        super::super::validate_action_input(GROUP_ACTION, input)?;
        let mut targets = Vec::new();
        for item in input["items"].as_array().unwrap() {
            match self.author_group_owner(&item["work_ref"], registrations)
                .and_then(|owner| owner.author_review_targets(&item["work_ref"], item)) {
                Ok(references) => for reference in references {
                    if !targets.contains(&reference) { targets.push(reference); }
                },
                Err(error) if matches!(error.code, "not_found" | "hetu.io_failure") => {},
                Err(error) => return Err(error),
            }
        }
        Ok(json!(targets))
    }

    pub fn author_review_group(&self, input: &Value, registrations: &[Value]) -> Result<Value> {
        super::super::validate_action_input(GROUP_ACTION, input)?;
        review_group(input, &|| false, |item| {
            let result = (|| {
                let work = &item["work_ref"];
                let mut owner = self.author_group_owner(work, registrations)?;
                let refs = owner.author_review_targets(work, item)?;
                let registered = refs.iter().map(|reference| registrations.iter()
                    .find(|row| row["work_ref"] == *reference).cloned()
                    .ok_or_else(|| Error::new("not_found", "关联作品登记不可用，请核对创作库。")))
                    .collect::<Result<Vec<_>>>()?;
                let request = json!({"action":"hetu.agent_operations.get","contract_revision":"1",
                    "input":{"proposal_id":item["proposal_id"],"proposal_sha256":item["proposal_sha256"]}});
                owner.author_review_request(work, item, request, &registered)
            })();
            Ok(result.unwrap_or_else(|error| domain::failure("hetu.agent_operations.get", "collaboration", &error)))
        })
    }
}
