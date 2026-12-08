use super::*;
use crate::{domain::media, infrastructure::media as files};
use std::collections::BTreeSet;

fn collection(object: &str) -> &'static str {
    if object == "asset" { "assets" } else { "cues" }
}
fn record_path(root: &str, revision: u64) -> String {
    format!("{root}/revisions/{revision}.json")
}
fn validate_record(record: &Value, object: &str) -> Result<()> {
    static ASSET: OnceLock<jsonschema::Validator> = OnceLock::new();
    static CUE: OnceLock<jsonschema::Validator> = OnceLock::new();
    let validator = if object == "asset" { &ASSET } else { &CUE }.get_or_init(|| {
        jsonschema::validator_for(&media::definition(object)).expect("valid media record schema")
    });
    ensure(
        validator.is_valid(record),
        "hetu.integrity_failure",
        "素材或线索记录不符合数据合同。",
    )?;
    if object == "asset" {
        ensure(
            record["blob"]["path"] == media::blob_path(record)?,
            "hetu.integrity_failure",
            "素材路径不属于此对象。",
        )?;
    }
    media::validate_metadata(record)
        .map_err(|_| Error::new("hetu.integrity_failure", "素材或线索元数据无效。"))
}

impl Kernel {
    fn media_owner(&self, input: &Value, prior: Option<&Value>) -> Result<Option<Value>> {
        if let Some(prior) = prior {
            if let Some(owner) = input.get("work_ref") {
                ensure(
                    prior.get("work_ref") == Some(owner),
                    "forbidden",
                    "素材或线索不能变更作品归属。",
                )?;
            }
            return Ok(prior.get("work_ref").cloned());
        }
        if let Some(owner) = input.get("work_ref") {
            self.work_record(owner, None)?;
            return Ok(Some(owner.clone()));
        }
        Ok(None)
    }
    pub(super) fn media_in_work(
        &self,
        object: &str,
        id: &str,
        revision: Option<u64>,
        work: &Value,
    ) -> Result<bool> {
        Ok(self.read_media_record(object, id, revision)?.0["work_ref"] == *work)
    }
    pub(super) fn inspect_asset(&self, input: &Value) -> Result<Value> {
        self.media_owner(input, None)?;
        if input.get("staged_source").is_some() {
            return self.open_staged_asset(input).map(|(_, inspection)| inspection);
        }
        if let Some((filename, content)) = self.inline_import_source(input)? {
            let mut result = media::inspect_content(&content)?;
            result["original_filename"] = json!(filename);
            result["sha256"] = json!(digest(&content));
            result["size_bytes"] = json!(content.len());
            return Ok(result);
        }
        let path = Path::new(text(input, "file_path")?);
        let mut file = files::selected_file(path)?;
        let mut result = files::scan(&mut file, None)?;
        result["original_filename"] = json!(
            path.file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| Error::new("invalid_input", "文件名称不是有效 UTF-8。"))?
        );
        Ok(result)
    }
    fn media_root(&self, object: &str, id: &str) -> Result<String> {
        checked_id(id, object)?;
        for package in ["music-cue", "visual-prompt", "video"] {
            if package == "video" && object != "asset" {
                continue;
            }
            let folder = format!("packages/{package}/{}", collection(object));
            let entries = match self.store.entries(&folder) {
                Ok(entries) => entries,
                Err(error) if package == "video" && error.code == "not_found" => continue,
                Err(error) => return Err(error),
            };
            if entries.iter().any(|name| name == id) {
                return Ok(format!("{folder}/{id}"));
            }
        }
        Err(Error::new("not_found", "没有找到此素材或线索。"))
    }
    pub(super) fn read_media_record(
        &self,
        object: &str,
        id: &str,
        revision: Option<u64>,
    ) -> Result<(Value, String, Value)> {
        let root = self.media_root(object, id)?;
        let head = self.store.json(&format!("{root}/{object}.json"))?;
        let latest = integer(&head, "revision")?;
        let target = revision.unwrap_or(latest);
        ensure(
            target > 0 && target <= latest,
            "not_found",
            "所选素材或线索修订不存在。",
        )?;
        ensure(
            latest - target < 1000,
            "hetu.budget_exceeded",
            "历史链超过单次核验上限。",
        )?;
        let mut expected = text(&head, "sha256")?.to_owned();
        let mut current = Value::Null;
        for number in (target..=latest).rev() {
            let content = self.store.read(&record_path(&root, number))?;
            let sha = digest(&content);
            ensure(
                sha == expected,
                "hetu.integrity_failure",
                "素材或线索历史摘要不一致，不能使用改写的记录。",
            )?;
            let record: Value = serde_json::from_slice(&content)?;
            validate_record(&record, object)?;
            ensure(
                record[format!("{object}_id")] == id
                    && record["revision"] == number
                    && root.starts_with(&format!(
                        "packages/{}/",
                        media::package(text(&record, "kind")?)
                    ))
                    && ((number == 1 && record["previous_sha256"].is_null())
                        || (number > 1 && record["previous_sha256"].is_string())),
                "hetu.integrity_failure",
                "素材或线索的身份、修订链与目录不一致。",
            )?;
            if number == latest {
                ensure(
                    head == json!({format!("{object}_id"):id,"revision":number,"sha256":sha}),
                    "hetu.integrity_failure",
                    "素材或线索当前修订索引无效。",
                )?;
                current = record.clone();
            }
            ensure(
                record["created_at"] == current["created_at"]
                    && record["kind"] == current["kind"]
                    && record["schema_version"] == current["schema_version"]
                    && record.get("work_ref") == current.get("work_ref")
                    && (object != "asset"
                        || record["blob"] == current["blob"]
                            && record.get("derivation") == current.get("derivation")
                            && record["original_filename"] == current["original_filename"]),
                "hetu.integrity_failure",
                "不可变的素材内容或对象身份被改写。",
            )?;
            if number == target {
                return Ok((record, sha, current));
            }
            expected = text(&record, "previous_sha256")?.to_owned();
        }
        unreachable!("validated media revision range")
    }
    pub(super) fn stage_media_record(
        &self,
        object: &str,
        record: &Value,
        changes: &mut Changes,
    ) -> Result<String> {
        validate_record(record, object)?;
        let id = text(record, &format!("{object}_id"))?;
        let root = format!(
            "packages/{}/{}/{id}",
            media::package(text(record, "kind")?),
            collection(object)
        );
        self.store.directory(&format!("{root}/revisions"))?;
        let revision = integer(record, "revision")?;
        let path = record_path(&root, revision);
        ensure(
            !self.store.exists(&path)?,
            "hetu.integrity_failure",
            "不能覆盖既有素材或线索修订。",
        )?;
        let content = bytes(record)?;
        let sha = digest(&content);
        changes.insert(path, content);
        changes.insert(
            format!("{root}/{object}.json"),
            bytes(&json!({format!("{object}_id"):id,"revision":revision,"sha256":sha}))?,
        );
        Ok(sha)
    }
    fn asset_metadata(input: &Value, record: &mut Value) {
        for field in [
            "title",
            "source",
            "rights_status",
            "redistribution_allowed",
            "rights_statement",
        ] {
            record[field] = input[field].clone();
        }
    }

    pub(super) fn verify_asset_derivation(&self, input: &Value) -> Result<bool> {
        let Some(derivation) = input.get("derivation") else { return Ok(true); };
        let work = &input["work_ref"];
        ensure(
            !text(derivation, "tool")?.trim().is_empty(),
            "invalid_input",
            "请填写实际使用的媒体处理工具。",
        )?;
        if let Some(method) = derivation.get("method") {
            let source = text(method, "source")?;
            ensure(
                !source.trim().is_empty() && !text(method, "tool_version")?.trim().is_empty(),
                "invalid_input",
                "请填写媒体处理原文与实际工具版本。",
            )?;
            ensure(source.len() <= 4096, "hetu.budget_exceeded", "媒体处理原文超过 4 KiB。")?;
            ensure(
                digest(source.as_bytes()) == text(derivation, "method_sha256")?,
                "hetu.stale_evidence",
                "媒体处理原文的摘要不符。",
            )?;
        }
        let require_current = derivation["require_current_sources"] == true;
        for reference in derivation["asset_refs"].as_array().unwrap() {
            let asset = self.read_derivation_source(work, reference, require_current)?;
            self.verify_asset_blob(&asset)?;
        }
        self.asset_source_delivery_eligible(input)
    }

    fn read_derivation_source(
        &self,
        work: &Value,
        reference: &Value,
        require_current: bool,
    ) -> Result<Value> {
        let (asset, sha, head) = self.read_media_record(
            "asset",
            text(reference, "asset_id")?,
            Some(integer(reference, "revision")?),
        )?;
        ensure(asset["work_ref"] == *work, "forbidden", "派生素材来源须属于当前作品。")?;
        ensure(reference["sha256"] == sha, "hetu.stale_evidence", "派生素材的来源摘要不符。")?;
        ensure(
            !require_current || asset["revision"] == head["revision"],
            "revision_conflict",
            "派生处理使用的当前素材已出现新修订，请核对原来源和当前修订。",
        )?;
        Ok(asset)
    }

    pub(super) fn check_current_derivation_sources(&self, asset: &Value) -> Result<()> {
        let derivation = &asset["derivation"];
        if derivation["require_current_sources"] == true {
            for reference in derivation["asset_refs"].as_array().unwrap() {
                self.read_derivation_source(&asset["work_ref"], reference, true)?;
            }
        }
        Ok(())
    }

    fn asset_source_delivery_eligible(&self, asset: &Value) -> Result<bool> {
        let work = &asset["work_ref"];
        let mut pending: Vec<Value> = asset["derivation"]["asset_refs"].as_array().cloned().unwrap_or_default();
        let mut visited = BTreeSet::new();
        let mut eligible = true;
        while let Some(reference) = pending.pop() {
            let id = text(&reference, "asset_id")?;
            let revision = integer(&reference, "revision")?;
            let expected = text(&reference, "sha256")?;
            if !visited.insert((id.to_owned(), revision, expected.to_owned())) {
                continue;
            }
            ensure(visited.len() <= 256, "hetu.budget_exceeded", "派生素材来源超过核验预算。")?;
            let (source, sha, head) = self.read_media_record("asset", id, Some(revision))?;
            ensure(
                source["work_ref"] == *work && expected == sha,
                "hetu.integrity_failure",
                "派生素材的来源归属或摘要不一致。",
            )?;
            eligible &= media::delivery_eligible(&source) && media::delivery_eligible(&head);
            pending.extend(source["derivation"]["asset_refs"].as_array().into_iter().flatten().cloned());
        }
        Ok(eligible)
    }

    pub(super) fn import_asset(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let owner = self.media_owner(input, None)?;
        media::validate_metadata(input)?;
        let staged = input.get("staged_source").map(|_| self.open_staged_asset(input)).transpose()?;
        let inspection = match &staged {
            Some((_, inspection)) => inspection.clone(),
            None => self.inspect_asset(input)?,
        };
        let sources_eligible = self.verify_asset_derivation(input)?;
        ensure(
            inspection["sha256"] == input["expected_file"]["sha256"]
                && inspection["size_bytes"] == input["expected_file"]["size_bytes"],
            "revision_conflict",
            "文件已偏离导入预览，请重新检查。",
        )?;
        let asset_id = id("asset");
        let kind = text(&inspection, "kind")?;
        ensure(
            kind != "caption" || owner.is_some(),
            "invalid_input",
            "字幕导入须指定所属作品。",
        )?;
        let path = format!(
            "packages/{}/assets/{asset_id}/source.{}",
            media::package(kind),
            text(&inspection, "extension")?
        );
        let mut record = json!({"schema_version":"1.0.0","asset_id":asset_id,"revision":1,"previous_sha256":null,"kind":kind,
            "original_filename":inspection["original_filename"],"blob":{"path":path,"sha256":inspection["sha256"],"size_bytes":inspection["size_bytes"],"media_type":inspection["media_type"],"validation":inspection["validation"]},
            "created_at":now(),"updated_at":now(),"actor_ref":self.actor()});
        if let Some(owner) = owner {
            record["schema_version"] = json!(if kind == "caption" { "3.0.0" } else { "2.0.0" });
            record["work_ref"] = owner;
        }
        Self::asset_metadata(input, &mut record);
        if let Some(derivation) = input.get("derivation") {
            record["derivation"] = derivation.clone();
        }
        validate_record(&record, "asset")?;
        // 原字节先流式持久化，再通过共同事务公开元数据与回执；未登记对象不出现在列表。
        if let Some((mut file, _)) = staged {
            self.store.import_media(&path, &mut file, &input["expected_file"])?;
        } else if let Some((_, content)) = self.inline_import_source(input)? {
            self.store
                .import_media_bytes(&path, &content, &input["expected_file"])?;
        } else {
            let mut source = files::selected_file(Path::new(text(input, "file_path")?))?;
            self.store
                .import_media(&path, &mut source, &input["expected_file"])?;
        }
        let sha = self.stage_media_record("asset", &record, changes)?;
        Ok(
            json!({"asset":record,"sha256":sha,"delivery_eligible":media::delivery_eligible(&record) && sources_eligible,"media_verified":true}),
        )
    }
    pub(super) fn update_asset(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        media::validate_metadata(input)?;
        let (mut record, sha, _) =
            self.read_media_record("asset", text(input, "asset_id")?, None)?;
        self.media_owner(input, Some(&record))?;
        ensure(
            input["expected"] == json!({"revision":record["revision"],"sha256":sha}),
            "revision_conflict",
            "素材元数据已变化，请重新读取后比较。",
        )?;
        self.verify_asset_blob(&record)?;
        record["revision"] = json!(integer(&record, "revision")? + 1);
        record["previous_sha256"] = json!(sha);
        record["updated_at"] = json!(now());
        record["actor_ref"] = json!(self.actor());
        Self::asset_metadata(input, &mut record);
        let sources_eligible = self.asset_source_delivery_eligible(&record)?;
        let sha = self.stage_media_record("asset", &record, changes)?;
        Ok(
            json!({"asset":record,"sha256":sha,"delivery_eligible":media::delivery_eligible(&record) && sources_eligible,"media_verified":true}),
        )
    }
    fn verify_asset_blob(&self, record: &Value) -> Result<()> {
        let blob = &record["blob"];
        let path = text(blob, "path")?;
        let mut file = self.store.managed_media(path)?;
        let actual = files::scan(&mut file, None)?;
        ensure(
            path == format!(
                "packages/{}/assets/{}/source.{}",
                media::package(text(record, "kind")?),
                text(record, "asset_id")?,
                text(&actual, "extension")?
            ) && actual["sha256"] == blob["sha256"]
                && actual["size_bytes"] == blob["size_bytes"]
                && actual["media_type"] == blob["media_type"]
                && actual["kind"] == record["kind"],
            "hetu.integrity_failure",
            "素材原字节、类型或受管路径被改变，停止使用此材料。",
        )
    }
    pub(super) fn get_asset(&self, input: &Value) -> Result<Value> {
        let mut result = self.asset_delivery_metadata(input)?;
        self.verify_asset_blob(&result["asset"])?;
        result["media_verified"] = json!(true);
        Ok(result)
    }
    // 发布前只复核固定元数据与当前权利；媒体原字节由锁外的交付写入器核验。
    pub(super) fn asset_delivery_metadata(&self, input: &Value) -> Result<Value> {
        let (asset, sha, current) = self.read_media_record(
            "asset",
            text(input, "asset_id")?,
            input["revision"].as_u64(),
        )?;
        let sources_eligible = self.asset_source_delivery_eligible(&asset)?;
        Ok(
            json!({"asset":asset,"sha256":sha,"current_revision":current["revision"],"current_rights_status":current["rights_status"],
            "is_head":asset["revision"] == current["revision"],"delivery_eligible":media::delivery_eligible(&asset) && media::delivery_eligible(&current) && sources_eligible,"media_verified":false}),
        )
    }
    fn cue_sources(&self, cue: &Value) -> Result<Vec<Value>> {
        let mut stale = Vec::new();
        for source in cue["narrative_refs"].as_array().unwrap() {
            let document_id = text(source, "document_id")?;
            self.document_root(document_id)?; // 线索只关联正式内容文档，不提升待审草稿状态。
            if let Some(owner) = cue.get("work_ref") {
                ensure(
                    self.document_work_ref(&self.document(document_id)?)?
                        .as_ref()
                        == Some(owner),
                    "forbidden",
                    "线索正文引用不属于同一作品。",
                )?;
            }
            let revision_id = text(source, "revision_id")?;
            let fixed = self.document_content(document_id, Some(revision_id))?;
            let content = text(&fixed, "content")?;
            let start = integer(source, "byte_start")? as usize;
            let end = integer(source, "byte_end")? as usize;
            ensure(
                start < end && content.get(start..end) == source["quote"].as_str(),
                "hetu.invalid_source_ref",
                "线索引文必须与固定修订中的完整 UTF-8 范围一致。",
            )?;
            if self.document(document_id)?["current_revision_id"] != revision_id {
                stale.push(json!({"document_id":document_id,"revision_id":revision_id,"code":"document_changed"}));
            }
        }
        Ok(stale)
    }
    fn cue_assets(&self, cue: &Value) -> Result<Vec<Value>> {
        let mut references = Vec::new();
        let mut seen = std::collections::BTreeSet::new();
        for reference in cue["asset_refs"].as_array().unwrap() {
            let id = text(reference, "asset_id")?;
            ensure(
                seen.insert(id),
                "invalid_input",
                "同一线索不能重复引用同一素材。",
            )?;
            let (asset, sha, current) =
                self.read_media_record("asset", id, Some(integer(reference, "revision")?))?;
            ensure(
                asset.get("work_ref") == cue.get("work_ref"),
                "forbidden",
                "线索与所用素材必须具有同一作品归属。",
            )?;
            ensure(
                reference["sha256"] == sha && asset["kind"] == cue["kind"],
                "hetu.invalid_source_ref",
                "素材摘要或乐律／视觉分类与线索不一致。",
            )?;
            references.push(json!({"reference":reference,"title":asset["title"],"rights_status":current["rights_status"],"current_revision":current["revision"],
                "metadata_stale":current["revision"] != asset["revision"],"delivery_eligible":current["revision"] == asset["revision"] && media::delivery_eligible(&asset) && self.asset_source_delivery_eligible(&asset)?}));
        }
        Ok(references)
    }
    pub(super) fn save_cue(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        media::validate_metadata(input)?;
        let mut cue = if let Some(id) = input["cue_id"].as_str() {
            let (record, sha, _) = self.read_media_record("cue", id, None)?;
            self.media_owner(input, Some(&record))?;
            ensure(
                input["expected"] == json!({"revision":record["revision"],"sha256":sha}),
                "revision_conflict",
                "线索已在其他窗口更新，请重新读取。",
            )?;
            ensure(
                input["kind"] == record["kind"],
                "invalid_input",
                "已有线索不能改变乐律／视觉分类。",
            )?;
            let mut next = record;
            next["revision"] = json!(integer(&next, "revision")? + 1);
            next["previous_sha256"] = json!(sha);
            next
        } else {
            let mut record = json!({"schema_version":"1.0.0","cue_id":id("cue"),"revision":1,"previous_sha256":null,"created_at":now()});
            if let Some(owner) = self.media_owner(input, None)? {
                record["schema_version"] = json!("2.0.0");
                record["work_ref"] = owner;
            }
            record
        };
        for field in [
            "kind",
            "title",
            "description",
            "narrative_refs",
            "asset_refs",
            "archived",
        ] {
            cue[field] = input[field].clone();
        }
        cue["updated_at"] = json!(now());
        cue["actor_ref"] = json!(self.actor());
        let stale = self.cue_sources(&cue)?;
        let assets = self.cue_assets(&cue)?;
        let sha = self.stage_media_record("cue", &cue, changes)?;
        Ok(json!({"cue":cue,"sha256":sha,"stale_sources":stale,"assets":assets,"is_head":true}))
    }
    pub(super) fn get_cue(&self, input: &Value) -> Result<Value> {
        let (cue, sha, current) =
            self.read_media_record("cue", text(input, "cue_id")?, input["revision"].as_u64())?;
        let stale = self.cue_sources(&cue)?;
        let assets = self.cue_assets(&cue)?;
        Ok(
            json!({"cue":cue,"sha256":sha,"stale_sources":stale,"assets":assets,"is_head":cue["revision"] == current["revision"],"current_revision":current["revision"]}),
        )
    }
    pub(super) fn list_media(&self, input: &Value, object: &str) -> Result<Value> {
        if let Some(owner) = input.get("work_ref") {
            self.work_record(owner, None)?;
        }
        let mut records = Vec::new();
        for package in ["music-cue", "visual-prompt", "video"] {
            if package == "video" && object != "asset" {
                continue;
            }
            if input["kind"]
                .as_str()
                .is_some_and(|kind| media::package(kind) != package)
            {
                continue;
            }
            let entries = match self
                .store
                .entries(&format!("packages/{package}/{}", collection(object)))
            {
                Ok(entries) => entries,
                Err(error) if package == "video" && error.code == "not_found" => continue,
                Err(error) => return Err(error),
            };
            for id in entries {
                // 中断导入可能只留下未登记的原字节；不将其冒充登记成功。
                if !id.starts_with(&format!("{object}_")) {
                    continue;
                }
                let head = format!(
                    "packages/{package}/{}/{id}/{object}.json",
                    collection(object)
                );
                if !self.store.exists(&head)? {
                    continue;
                }
                let (record, sha, _) = self.read_media_record(object, &id, None)?;
                if input
                    .get("work_ref")
                    .is_some_and(|owner| record.get("work_ref") != Some(owner))
                {
                    continue;
                }
                ensure(
                    media::package(text(&record, "kind")?) == package,
                    "hetu.integrity_failure",
                    "素材或线索 ID 在不同内容包中重复。",
                )?;
                if object == "cue"
                    && ((input["include_archived"] != true && record["archived"] == true)
                        || input["document_id"].as_str().is_some_and(|id| {
                            !record["narrative_refs"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|r| r["document_id"] == id)
                        }))
                {
                    continue;
                }
                if object == "asset"
                    && input
                        .get("rights_status")
                        .is_some_and(|rights| rights != &record["rights_status"])
                {
                    continue;
                }
                let mut summary = json!({format!("{object}_id"):id,"title":record["title"],"kind":record["kind"],"revision":record["revision"],"sha256":sha,"updated_at":record["updated_at"]});
                if let Some(owner) = record.get("work_ref") {
                    summary["work_ref"] = owner.clone();
                }
                if object == "asset" {
                    summary["rights_status"] = record["rights_status"].clone();
                    summary["size_bytes"] = record["blob"]["size_bytes"].clone();
                    summary["media_type"] = record["blob"]["media_type"].clone();
                    summary["media_verified"] = json!(false);
                    summary["delivery_eligible"] = json!(media::delivery_eligible(&record) && self.asset_source_delivery_eligible(&record)?);
                } else {
                    summary["archived"] = record["archived"].clone();
                    summary["source_count"] =
                        json!(record["narrative_refs"].as_array().unwrap().len());
                    summary["asset_count"] = json!(record["asset_refs"].as_array().unwrap().len());
                }
                records.push(summary);
                ensure(
                    records.len() <= 10_000,
                    "hetu.budget_exceeded",
                    "素材或线索列表超过枚举预算。",
                )?;
            }
        }
        records.sort_by(|a, b| {
            b["updated_at"]
                .as_str()
                .cmp(&a["updated_at"].as_str())
                .then_with(|| {
                    a[format!("{object}_id")]
                        .as_str()
                        .cmp(&b[format!("{object}_id")].as_str())
                })
        });
        let fingerprint = digest(bytes(
            &json!({"workspace":self.scope(),"actor":self.actor(),"work_ref":input["work_ref"],"object":object,"kind":input["kind"],"document_id":input["document_id"],"rights_status":input["rights_status"],"archived":input["include_archived"],"records":records}),
        )?);
        let start = if let Some(cursor) = input["cursor"].as_str() {
            let (hash, offset) = cursor
                .split_once(':')
                .ok_or_else(|| Error::new("cursor_invalid", "分页游标无效。"))?;
            let offset = offset
                .parse::<usize>()
                .map_err(|_| Error::new("cursor_invalid", "分页偏移无效。"))?;
            ensure(
                hash == fingerprint && offset > 0 && offset < records.len(),
                "cursor_invalid",
                "列表或筛选已变化，请重新查询。",
            )?;
            offset
        } else {
            0
        };
        let end = (start + input["limit"].as_u64().unwrap_or(50) as usize).min(records.len());
        Ok(
            json!({collection(object):&records[start..end],"next_cursor":(end < records.len()).then(||format!("{fingerprint}:{end}"))}),
        )
    }
}
