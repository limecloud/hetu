//! 作者明确选入的编辑稿快照，独立于文稿修订。
use super::*;

const MAX_DRAFT_BYTES: usize = 128 * 1024;
const ROOT: &str = ".hetu/work-change-drafts";

fn draft_path(work: &Value, reference: &Value) -> Result<String> {
    let sha = text(reference, "sha256")?;
    ensure(
        sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "invalid_input",
        "草稿摘要无效。",
    )?;
    let owner = digest(serde_json_canonicalizer::to_vec(work)?);
    Ok(format!("{ROOT}/{owner}/{sha}.json"))
}

impl Kernel {
    pub(in crate::application) fn capture_work_change_draft(
        &self,
        input: &Value,
        changes: &mut Changes,
    ) -> Result<Value> {
        ensure(self.author, "forbidden", "选入未保存稿须由作者发起。")?;
        let work = &input["work_ref"];
        if let Some(documents) = input["documents"].as_array() {
            transform::check_state_budget(bytes(&input["documents"])?.len())?;
            let mut unique = BTreeSet::new();
            let drafts = documents.iter().map(|document| {
                ensure(
                    unique.insert(text(&document["document_ref"], "document_id")?),
                    "invalid_input",
                    "每篇文稿只能选入一份未保存稿。",
                )?;
                self.stage_work_change_draft(work, document, changes)
            }).collect::<Result<Vec<_>>>()?;
            return Ok(json!({"work_ref":work,"drafts":drafts}));
        }
        self.stage_work_change_draft(work, input, changes)
    }

    fn stage_work_change_draft(&self, work: &Value, input: &Value, changes: &mut Changes) -> Result<Value> {
        let reference = &input["document_ref"];
        let content = text(input, "content")?;
        ensure(
            content.len() <= MAX_DRAFT_BYTES,
            "hetu.budget_exceeded",
            "草稿超过 128 KiB。",
        )?;
        let saved = self.fixed_editable_document(work, reference, false)?;
        ensure(
            saved["document"]["current_revision_id"] == reference["revision_id"],
            "revision_conflict",
            &format!("「{}」的正式基线已更新，请先处理草稿。", text(&saved["document"], "title")?),
        )?;
        ensure(
            content != text(&saved, "content")? && !content.contains('\0'),
            "invalid_input",
            "请选择有效的未保存内容。",
        )?;
        let record = bytes(&json!({
            "schema_version":"1.0.0","work_ref":work,"document_ref":reference,"content":content
        }))?;
        let draft_ref = json!({"sha256":digest(&record)});
        let path = draft_path(work, &draft_ref)?;
        if self.store.exists(&path)? {
            ensure(
                self.store.read(&path)? == record,
                "hetu.integrity_failure",
                "固定草稿摘要不符。",
            )?;
        } else {
            changes.insert(path, record);
        }
        Ok(json!({"work_ref":work,"document_ref":reference,"draft_ref":draft_ref}))
    }

    pub(super) fn fixed_work_change_draft(&self, work: &Value, reference: &Value) -> Result<Value> {
        self.work_record(work, None)?;
        let path = draft_path(work, reference)?;
        ensure(
            self.store.exists(&path)?,
            "not_found",
            "当前作品没有此草稿。",
        )?;
        let record = self.store.read(&path)?;
        ensure(
            reference["sha256"] == digest(&record),
            "hetu.integrity_failure",
            "固定草稿摘要不符。",
        )?;
        let value: Value = serde_json::from_slice(&record)?;
        ensure(
            value["schema_version"] == "1.0.0" && value["work_ref"] == *work,
            "hetu.integrity_failure",
            "固定草稿与当前作品不符。",
        )?;
        Ok(value)
    }

    pub(in crate::application) fn read_work_change_draft(&self, input: &Value) -> Result<Value> {
        let work = &input["work_ref"];
        let reference = &input["draft_ref"];
        let draft = self.fixed_work_change_draft(work, reference)?;
        let base = &draft["document_ref"];
        let saved = self.historical_change_document(work, base)?;
        let page = crate::machine::text_page(
            text(&draft, "content")?,
            &json!({"range":{"byte_start":input["offset"]},"max_bytes":16*1024}),
        )?;
        Ok(json!({
            "work_ref":work,"draft_ref":reference,"document_ref":base,"page":page,
            "title":saved["document"]["title"],
            "base_current":saved["document"]["current_revision_id"] == base["revision_id"]
        }))
    }
}
