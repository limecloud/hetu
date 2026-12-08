//! 小说目录的目标状态及章节归档随整组作品变更提交。
use super::*;

pub(super) struct PendingNovelDirectory {
    pub(super) previous: Value,
    pub(super) next: Value,
    pub(super) writes: Changes,
    pub(super) lifecycle: Vec<Value>,
    pub(super) review: Value,
}

fn chapter_row(title: &Value, volume_id: &Value) -> Value {
    json!({"title":title,"volume_id":volume_id})
}

fn layout_review(before: &Value, after: &Value, left: Vec<Value>, right: Vec<Value>) -> Value {
    json!({
        "previous_volumes":before["volumes"],"next_volumes":after["volumes"],
        "previous_chapters":left,"next_chapters":right
    })
}

impl Kernel {
    fn novel_chapter_rows(&self, novel: &Value) -> Result<Vec<Value>> {
        novel["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|chapter| {
                let document = self.document(text(chapter, "document_id")?)?;
                Ok(chapter_row(&document["title"], &chapter["volume_id"]))
            })
            .collect()
    }

    fn stage_chapter_archive(
        &self,
        mut document: Value,
        archived: &Value,
        writes: &mut Changes,
    ) -> Result<(Value, Value)> {
        let id = text(&document, "document_id")?.to_owned();
        let before = document["archived"].clone();
        if archived.is_null() {
            document.as_object_mut().unwrap().remove("archived");
        } else {
            document["archived"] = archived.clone();
        }
        let encoded = bytes(&document)?;
        let transition = json!({
            "document_id":id,"title":document["title"],"before_archived":before,
            "after_archived":archived,"after_document_sha256":digest(&encoded)
        });
        writes.insert(
            format!("packages/novel/documents/{id}/document.json"),
            encoded,
        );
        Ok((document, transition))
    }

    pub(super) fn pending_novel_directory(
        &self,
        work: &Value,
        current: &Value,
        request: &Value,
        patches: &[Value],
    ) -> Result<PendingNovelDirectory> {
        ensure(
            work["kind"] == "novel",
            "invalid_input",
            "该目录版本仅适用于小说。",
        )?;
        let chapters: BTreeMap<_, _> = current["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|chapter| (chapter["chapter_id"].as_str().unwrap(), chapter))
            .collect();
        let mut next = current.clone();
        next["volumes"] = request["volumes"].clone();
        let mut rows = Vec::new();
        let mut retained = BTreeSet::new();
        let mut next_chapters = Vec::new();
        let mut staged_documents = Vec::new();
        let mut writes = Changes::new();
        let mut lifecycle = Vec::new();
        for item in request["chapters"].as_array().unwrap() {
            let volume = &item["volume_id"];
            if let Some(chapter_id) = item["chapter_id"].as_str() {
                let chapter = chapters
                    .get(chapter_id)
                    .ok_or_else(|| Error::new("not_found", "当前小说目录没有此章节。"))?;
                ensure(
                    retained.insert(chapter_id),
                    "invalid_input",
                    "同一章节不能重复出现。",
                )?;
                let document = self.document(text(chapter, "document_id")?)?;
                let mut chapter = (*chapter).clone();
                chapter["volume_id"] = volume.clone();
                next_chapters.push(chapter);
                rows.push(chapter_row(&document["title"], volume));
            } else {
                let title = text(item, "title")?.trim();
                ensure(!title.is_empty(), "invalid_input", "新章节标题不能为空。")?;
                let input = json!({
                    "kind":"novel_chapter","source_format":"markdown","title":title,
                    "content":"","operation_key":"staged-chapter"
                });
                validate_action_input("hetu.documents.create", &input)?;
                let created = self.create_document_record(&input, &mut writes, false)?;
                let document = created["document"].clone();
                let chapter_id = id("chapter");
                next_chapters.push(json!({"chapter_id":chapter_id,
                    "document_id":document["document_id"],"volume_id":volume}));
                lifecycle.push(json!({
                    "document_id":document["document_id"],"title":title,"created":true,
                    "after_archived":document["archived"],"after_document_sha256":digest(bytes(&document)?)
                }));
                staged_documents.push(document);
                rows.push(chapter_row(&json!(title), volume));
            }
        }
        let expected_removed: BTreeSet<_> = chapters
            .iter()
            .filter(|(id, _)| !retained.contains(*id))
            .map(|(_, chapter)| chapter["document_id"].as_str().unwrap())
            .collect();
        let mut archived = BTreeSet::new();
        let mut archive_review = Vec::new();
        for reference in request["archive"].as_array().into_iter().flatten() {
            let id = text(reference, "document_id")?;
            ensure(
                expected_removed.contains(id) && archived.insert(id),
                "invalid_input",
                "归档清单须对应本次移出的章节。",
            )?;
            ensure(
                !patches
                    .iter()
                    .any(|patch| patch["document_ref"]["document_id"] == id),
                "invalid_input",
                "同一组不能同时改写并归档一篇文稿。",
            )?;
            let saved = self.fixed_editable_document(work, reference, true)?;
            let (document, transition) =
                self.stage_chapter_archive(saved["document"].clone(), &json!(true), &mut writes)?;
            archive_review.push(json!({"document_ref":reference,"title":document["title"]}));
            staged_documents.push(document);
            lifecycle.push(transition);
        }
        ensure(
            archived == expected_removed,
            "invalid_input",
            "为移出目录的每篇章节固定归档引用。",
        )?;
        next["chapters"] = json!(next_chapters);
        ensure(
            *current != next,
            "invalid_input",
            "请选择实际需要调整的小说目录。",
        )?;
        self.validate_novel_structure(&next, &staged_documents)?;
        let mut review = layout_review(current, &next, self.novel_chapter_rows(current)?, rows);
        review["archive"] = json!(archive_review);
        Ok(PendingNovelDirectory {
            previous: current.clone(),
            next,
            writes,
            lifecycle,
            review,
        })
    }

    pub(super) fn restore_novel_directory(
        &self,
        current: &Value,
        previous: &Value,
        structure: &Value,
    ) -> Result<PendingNovelDirectory> {
        let mut next = current.clone();
        next["volumes"] = previous["volumes"].clone();
        next["chapters"] = previous["chapters"].clone();
        let mut writes = Changes::new();
        let mut staged_documents = Vec::new();
        let mut lifecycle = Vec::new();
        let mut archive_review = Vec::new();
        for transition in structure["chapter_lifecycle"]
            .as_array()
            .ok_or_else(|| Error::new("hetu.integrity_failure", "整组记录缺少章节归档状态。"))?
        {
            let saved = self.document_content(text(transition, "document_id")?, None)?;
            let document = &saved["document"];
            ensure(
                document["kind"] == "novel_chapter"
                    && document["draft_source_id"].is_null()
                    && transition["after_document_sha256"] == digest(bytes(document)?),
                "revision_conflict",
                "目录涉及的正文已有后续改动，整组恢复已暂停。",
            )?;
            let archived = if transition["created"] == true {
                json!(true)
            } else {
                transition["before_archived"].clone()
            };
            let (next_document, reverse) =
                self.stage_chapter_archive(document.clone(), &archived, &mut writes)?;
            if archived == true {
                archive_review.push(json!({
                    "document_ref":document_moves::reference(&saved),"title":document["title"]
                }));
            }
            staged_documents.push(next_document);
            lifecycle.push(reverse);
        }
        self.validate_novel_structure(&next, &staged_documents)?;
        let mut review = layout_review(
            current,
            previous,
            self.novel_chapter_rows(current)?,
            self.novel_chapter_rows(previous)?,
        );
        review["archive"] = json!(archive_review);
        Ok(PendingNovelDirectory {
            previous: current.clone(),
            next,
            writes,
            lifecycle,
            review,
        })
    }
}
