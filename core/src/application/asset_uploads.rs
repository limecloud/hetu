//! 作品内受管媒体暂存。正式导入继续使用素材领域事务。
use super::*;
use crate::infrastructure::media as files;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::fs::File;

const ROOT: &str = ".hetu/asset-uploads";
const RESERVATIONS: &str = ".hetu/asset-uploads/reservations.json";
const CHUNK: u64 = 512 * 1024;
const MAX_UPLOADS: usize = 32;
const MAX_STAGED_BYTES: u64 = 4 * 1024 * 1024 * 1024;

fn manifest(id: &str) -> String {
    format!("{ROOT}/{id}/upload.json")
}

fn payload(id: &str) -> String {
    format!("{ROOT}/{id}/payload")
}

fn upload_view(record: &Value) -> Value {
    let mut view = record.clone();
    view.as_object_mut().unwrap().remove("owner_sha256");
    view["chunk_bytes"] = json!(CHUNK);
    view
}

fn check_uploaded_file(inspection: &Value, upload: &Value) -> Result<()> {
    ensure(
        inspection["sha256"] == upload["upload_ref"]["sha256"]
            && inspection["size_bytes"] == upload["size_bytes"],
        "hetu.integrity_failure",
        "暂存媒体的完整摘要或字节数不符。",
    )
}

impl Kernel {
    fn upload_owner(&self) -> Result<String> {
        let owner = if let Some(binding) = &self.management_grant {
            json!({"kind":"management","client":binding["client_adapter"],"grant":binding["grant_id"],
                "revision":binding["grant_revision"]})
        } else {
            json!({"kind":"workspace","actor":self.actor(),"client":self.execution_client()})
        };
        Ok(digest(serde_json_canonicalizer::to_vec(&owner)?))
    }

    fn upload_reservations(&self) -> Result<BTreeMap<String, u64>> {
        if self.store.exists(RESERVATIONS)? {
            Ok(serde_json::from_slice(&self.store.read(RESERVATIONS)?)?)
        } else {
            Ok(BTreeMap::new())
        }
    }

    fn asset_upload(&self, work: &Value, reference: &Value) -> Result<(String, Value)> {
        self.work_record(work, None)?;
        let id = checked_id(text(reference, "upload_id")?, "assetupload")?;
        let record = self.store.json(&manifest(&id))?;
        ensure(
            record["work_ref"] == *work && (self.author || record["owner_sha256"] == self.upload_owner()?),
            "forbidden",
            "暂存媒体不属于当前作品或传输连接。",
        )?;
        ensure(
            record["upload_ref"] == *reference,
            "hetu.stale_evidence",
            "暂存媒体引用与固定文件摘要不符。",
        )?;
        Ok((id, record))
    }

    pub(super) fn begin_asset_upload(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        self.work_record(&input["work_ref"], None)?;
        import_sources::validate_import_filename(text(input, "filename")?)?;
        let size = integer(input, "size_bytes")?;
        let mut reserved = self.upload_reservations()?;
        let used = reserved.values().copied().try_fold(size, u64::checked_add);
        ensure(
            reserved.len() < MAX_UPLOADS && used.is_some_and(|total| total <= MAX_STAGED_BYTES),
            "hetu.budget_exceeded",
            "媒体暂存超过工作区额度，请先释放不再使用的传输。",
        )?;
        let id = id("assetupload");
        let record = json!({
            "upload_ref":{"upload_id":id,"sha256":input["sha256"]},
            "work_ref":input["work_ref"],"filename":input["filename"],"size_bytes":size,
            "owner_sha256":self.upload_owner()?,"received_bytes":0,"state":"receiving"
        });
        reserved.insert(id.clone(), size);
        changes.insert(RESERVATIONS.into(), bytes(&json!(reserved))?);
        changes.insert(manifest(&id), bytes(&record)?);
        Ok(upload_view(&record))
    }

    pub(super) fn get_asset_upload(&self, input: &Value) -> Result<Value> {
        let (_, record) = self.asset_upload(&input["work_ref"], &input["upload_ref"])?;
        Ok(upload_view(&record))
    }

    pub(super) fn append_asset_upload(
        &self,
        input: &Value,
        changes: &mut Changes,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        let (id, mut record) = self.asset_upload(&input["work_ref"], &input["upload_ref"])?;
        let offset = integer(input, "offset")?;
        let size = integer(&record, "size_bytes")?;
        ensure(
            record["state"] == "receiving" && record["received_bytes"] == offset && offset < size,
            "revision_conflict",
            "暂存传输已经完成或偏移已变化，请回读原传输。",
        )?;
        let len = (size - offset).min(CHUNK);
        let content = STANDARD.decode(text(input, "base64")?)
            .map_err(|_| Error::new("invalid_input", "媒体分块不是有效 Base64。"))?;
        ensure(
            content.len() as u64 == len && len > 0,
            "invalid_input",
            "媒体分块长度须等于约定块长或尾部剩余长度。",
        )?;
        ensure(input["chunk_sha256"] == digest(&content), "hetu.integrity_failure", "媒体分块摘要不符。")?;

        ensure(!cancelled(), "cancelled", "媒体分块写入已取消。")?;
        let path = payload(&id);
        self.store.append_media_upload(&path, offset, &content)?;
        let received = offset + len;
        if received == size {
            let mut file = self.store.managed_media(&path)?;
            let mut inspection = files::scan_cancellable(&mut file, None, cancelled)?;
            check_uploaded_file(&inspection, &record)?;
            inspection["original_filename"] = record["filename"].clone();
            record["inspection"] = inspection;
            record["state"] = json!("ready");
        }
        record["received_bytes"] = json!(received);
        changes.insert(manifest(&id), bytes(&record)?);
        Ok(upload_view(&record))
    }

    pub(super) fn discard_asset_upload(&self, input: &Value, changes: &mut Changes) -> Result<Value> {
        let (id, mut record) = self.asset_upload(&input["work_ref"], &input["upload_ref"])?;
        let mut reserved = self.upload_reservations()?;
        if record["state"] != "discarded" {
            ensure(
                reserved.remove(&id) == Some(integer(&record, "size_bytes")?),
                "hetu.integrity_failure",
                "原媒体暂存缺少预留记录。",
            )?;
            record["state"] = json!("discarded");
            record.as_object_mut().unwrap().remove("inspection");
            changes.insert(RESERVATIONS.into(), bytes(&json!(reserved))?);
        }
        changes.insert(manifest(&id), bytes(&record)?);
        Ok(upload_view(&record))
    }

    pub(super) fn open_staged_asset(&self, input: &Value) -> Result<(File, Value)> {
        let (id, record) = self.asset_upload(&input["work_ref"], &input["staged_source"])?;
        ensure(
            record["state"] == "ready" && record["inspection"].is_object(),
            "revision_conflict",
            "暂存媒体尚未完成校验或已经释放。",
        )?;
        let mut file = self.store.managed_media(&payload(&id))?;
        let mut inspection = files::scan(&mut file, None)?;
        check_uploaded_file(&inspection, &record)?;
        inspection["original_filename"] = record["filename"].clone();
        ensure(
            inspection == record["inspection"],
            "hetu.integrity_failure",
            "媒体暂存的格式或文件名与原验收不符。",
        )?;
        Ok((file, inspection))
    }
}
