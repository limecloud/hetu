//! 页面交接消费真实领域动作，不将页面按钮或提示词当作执行能力。
use super::*;
use std::collections::BTreeSet;

impl Kernel {
    fn work_change_handoff_baseline(&self, work: &Value, selection: Value) -> Result<Value> {
        let request = json!({"work_ref":work,"selection":selection});
        validate_action_input("hetu.work_changes.baseline", &request)?;
        let fixed = self.manuscript_baseline(work, &request["selection"])?;
        let baseline = &fixed["baseline"];
        let action = "hetu.work_changes.state";
        Ok(json!({
            "kind":"work_change_baseline","work_ref":work,"baseline":baseline,"read_action":action,
            "read_request":{"action":action,"input":{"work_ref":work,"baseline":baseline}}
        }))
    }

    fn handoff_blueprint(&self, object: &Value) -> Result<Option<(Value, String)>> {
        if object["work_ref"].is_object() {
            self.work_blueprint_revision(&object["work_ref"], object["blueprint_revision"].as_u64())
        } else {
            self.blueprint_revision(object["blueprint_revision"].as_u64())
                .map(Some)
        }
    }
    pub(super) fn page_handoff(&self, input: &Value) -> Result<Value> {
        ensure(
            self.task_id.is_none()
                && (self.management_grant.is_none()
                    || self
                        .management_grant
                        .as_ref()
                        .is_some_and(|v| v["kind"] == "workspace")),
            "forbidden",
            "页面交接需要明确作品入口，不能扩大单任务权限。",
        )?;
        let page = text(input, "view_kind")?;
        let mut fixed = Vec::new();
        let object = &input["object_ref"];
        let trial_range = page == "work_change_trial"
            && ["byte_start", "byte_end", "quote"].iter().any(|key| object.get(key).is_some());
        if trial_range {
            ensure(
                object["work_ref"].is_object()
                    && object["document_id"].is_string()
                    && object["revision_id"].is_string()
                    && object.get("quote").is_none()
                    && object.get("draft_refs").is_none(),
                "invalid_input",
                "选区试算须固定一篇文稿的修订及字节位置。",
            )?;
            let work = &object["work_ref"];
            let document = self.document(text(object, "document_id")?)?;
            ensure(
                self.document_in_work(&document, work)?,
                "forbidden",
                "所选文稿不属于当前作品。",
            )?;
            ensure(
                document["current_revision_id"] == object["revision_id"],
                "revision_conflict",
                "所选文稿已有新修订，请重新选择正文。",
            )?;
            let mut selection = json!({
                "document_ids":[object["document_id"]],
                "document_ranges":[{
                    "document_id":object["document_id"],
                    "byte_start":integer(object, "byte_start")?,
                    "byte_end":integer(object, "byte_end")?
                }]
            });
            if let Some(draft) = object.get("draft_ref") {
                selection["draft_refs"] = json!([draft]);
            }
            fixed.push(self.work_change_handoff_baseline(work, selection)?);
        }
        if let Some(reference) = object.get("draft_ref") {
            ensure(
                page == "work_change_trial" && object["work_ref"].is_object(),
                "invalid_input",
                "草稿交接须定位当前作品。",
            )?;
            let draft = self.read_work_change_draft(&json!({"work_ref":object["work_ref"],"draft_ref":reference}))?;
            ensure(
                draft["document_ref"]["document_id"] == object["document_id"]
                    && draft["document_ref"]["revision_id"] == object["revision_id"],
                "invalid_input",
                "草稿与所选文稿修订不符。",
            )?;
            ensure(draft["base_current"] == true, "revision_conflict", "草稿的已保存基线已变化，请先处理当前文稿。")?;
            if !trial_range {
                fixed.push(self.work_change_handoff_baseline(&object["work_ref"], json!({
                    "document_ids":[object["document_id"]],"draft_refs":[reference]
                }))?);
            }
            fixed.push(json!({
                "kind":"work_change_draft","draft_ref":reference,
                "document_ref":draft["document_ref"],"read_action":"hetu.work_changes.drafts.read"
            }));
        }
        if let Some(references) = object["draft_refs"].as_array() {
            ensure(
                page == "work_change_trial" && object["work_ref"].is_object()
                    && object.get("draft_ref").is_none() && object.get("document_id").is_none()
                    && object.get("revision_id").is_none(),
                "invalid_input",
                "多稿试算须定位当前作品并使用同一组草稿引用。",
            )?;
            let mut documents = BTreeSet::new();
            let mut document_ids = Vec::with_capacity(references.len());
            for reference in references {
                let draft = self.read_work_change_draft(&json!({
                    "work_ref":object["work_ref"],"draft_ref":reference
                }))?;
                let document_id = text(&draft["document_ref"], "document_id")?;
                ensure(
                    documents.insert(document_id.to_owned()),
                    "invalid_input",
                    "每篇文稿只能选入一份未保存稿。",
                )?;
                ensure(
                    draft["base_current"] == true,
                    "revision_conflict",
                    &format!("「{}」的正式基线已更新，请先处理草稿。", draft["title"].as_str().unwrap_or("文稿")),
                )?;
                document_ids.push(document_id.to_owned());
                fixed.push(json!({
                    "kind":"work_change_draft","draft_ref":reference,
                    "document_ref":draft["document_ref"],"read_action":"hetu.work_changes.drafts.read"
                }));
            }
            fixed.push(self.work_change_handoff_baseline(&object["work_ref"], json!({
                "document_ids":document_ids,"draft_refs":references
            }))?);
        }
        if let Some(revises) = object.get("revises") {
            ensure(
                page == "work_change_review" && object["work_ref"].is_object(),
                "invalid_input",
                "返工交接须定位当前作品的整组方案。",
            )?;
            let (summary, clip) = self.work_change_revision_parent(&object["work_ref"], revises)?;
            let mut reference = json!({
                "kind":"work_change_proposal","proposal_id":revises["proposal_id"],
                "proposal_sha256":revises["proposal_sha256"],"summary":summary,
                "read_action":"hetu.agent_operations.get"
            });
            if let Some(clip) = clip {
                reference["video_clip"] = clip;
            }
            fixed.push(reference);
        }
        if let Some(reference) = object.get("change_ref") {
            ensure(
                page == "work_changes" && object["work_ref"].is_object(),
                "invalid_input",
                "变更交接须定位当前作品。",
            )?;
            let request = json!({"work_ref":object["work_ref"],"change_ref":reference});
            let mut handoff = json!({"kind":"work_change","change_ref":reference,"read_action":"hetu.work_changes.review"});
            let result = self.get_work_change(&request)?;
            if let Some(candidate) = object.get("method_candidate_ref") {
                Self::select_historical_calculation(&result["change"], Some(candidate))?;
                handoff["method_candidate_ref"] = candidate.clone();
            }
            fixed.push(handoff);
        }
        ensure(object.get("method_candidate_ref").is_none() || object.get("change_ref").is_some(),
            "invalid_input", "留存方法须定位原变更。")?;
        ensure(
            object["link_revision"].is_null() || object["link_id"].is_string(),
            "invalid_input",
            "关联版本须指定关联身份。",
        )?;
        if object["link_id"].is_string() {
            ensure(
                page == "related_works" && object["work_ref"].is_object(),
                "invalid_input",
                "关联交接须定位当前作品。",
            )?;
            let mut request = json!({"work_ref":object["work_ref"],"link_id":object["link_id"]});
            if object["link_revision"].is_number() {
                request["revision"] = object["link_revision"].clone();
            }
            let view = self.get_work_link(&request)?;
            fixed.push(json!({"kind":"work_link","link_id":view["link"]["link_id"],"revision":view["link"]["revision"],"sha256":view["sha256"],
                "source_ref":view["link"]["source_ref"],"target_ref":view["link"]["target_ref"],"archived":view["link"]["archived"]}));
        }
        if object["work_ref"].is_object() {
            let record = self.work_record(&object["work_ref"], None)?;
            fixed.push(json!({"kind":"work","fixed_ref":self.work_revision_ref(&object["work_ref"], &record)?}));
            ensure(
                page != "video" || object["work_ref"]["kind"] == "video",
                "invalid_input",
                "视频页面须定位视频项目。",
            )?;
        }
        if let Some(episode) = object["video_episode_id"].as_str() {
            let value = self.get_video_episode(
                &json!({"video_episode_id":episode,"revision":object["revision"]}),
            )?;
            ensure(
                object["work_ref"] == value["work_ref"],
                "invalid_input",
                "视频分集不属于当前项目。",
            )?;
            fixed.push(json!({"kind":"video_episode","video_episode_id":episode,"revision":value["episode"]["revision"],"sha256":value["sha256"]}));
        }
        if object["media_ref"].is_object() {
            let (media, sha) = self.fixed_video_media(&object["work_ref"], &object["media_ref"])?;
            ensure(
                object["video_episode_id"].is_null()
                    || object["video_episode_id"] == media["video_episode_id"],
                "forbidden",
                "交接媒体不属于所选分集。",
            )?;
            fixed.push(json!({"kind":"video_media","media_ref":object["media_ref"],"sha256":sha,"asset_ref":media["asset_ref"],"read_action":"hetu.video.media.get","feedback_action":"hetu.video.feedback.list"}));
        }
        if let Some(reference) = object.get("video_feedback_ref") {
            ensure(
                page == "video",
                "invalid_input",
                "视频意见须从视频作品交接。",
            )?;
            let fixed_feedback = self.fixed_video_feedback(&object["work_ref"], reference)?;
            let feedback = &fixed_feedback["feedback"];
            ensure(
                feedback["media_ref"] == object["media_ref"],
                "forbidden",
                "意见不属于所选视频版本。",
            )?;
            fixed.push(json!({
                "kind":"video_feedback","feedback_ref":reference,"media_ref":feedback["media_ref"],
                "range":feedback["range"],"time_base":feedback["time_base"],"comment":feedback["comment"],
                "read_action":"hetu.video.feedback.list","result_action":"hetu.video.media.list"
            }));
        }
        if let Some(document) = object["document_id"].as_str() {
            let value = self.document_content(document, object["revision_id"].as_str())?;
            fixed.push(json!({"kind":"document","document_id":document,"revision_id":value["revision"]["revision_id"],"sha256":value["revision"]["sha256"]}));
            if !trial_range && (object.get("byte_start").is_some()
                || object.get("byte_end").is_some()
                || object.get("quote").is_some())
            {
                let content = text(&value, "content")?;
                let start = integer(object, "byte_start")? as usize;
                let end = integer(object, "byte_end")? as usize;
                ensure(
                    start <= end && content.get(start..end) == object["quote"].as_str(),
                    "hetu.stale_evidence",
                    "交接选区与固定原文不一致。",
                )?;
                fixed.push(json!({"kind":"source_range","document_id":document,"revision_id":value["revision"]["revision_id"],"byte_start":start,"byte_end":end,"quote":object["quote"]}));
            }
        }
        if let Some(id) = object["outline_id"].as_str() {
            let value = self.authoring_get("outlines", &{
                let mut input = json!({"outline_id":id});
                if let Some(revision) = object.get("outline_revision") { input["revision"] = revision.clone(); }
                if let Some(sha) = object.get("outline_sha256") { input["sha256"] = sha.clone(); }
                input
            })?;
            ensure(
                object["work_ref"]["kind"] == "novel",
                "forbidden",
                "正式大纲交接须属于小说作品。",
            )?;
            fixed.push(
                json!({"kind":"outline","work_ref":object["work_ref"],"outline_id":id,
                "revision":value["revision"],"sha256":value["sha256"]}),
            );
        }
        ensure(
            ["byte_start", "byte_end", "quote"]
                .iter()
                .all(|key| object.get(key).is_none())
                || object["document_id"].is_string(),
            "invalid_input",
            "选区需要明确的原文文档。",
        )?;
        ensure(
            object.get("skeleton_revision").is_none() || object["skeleton_id"].is_string(),
            "invalid_input",
            "骨架版本需要明确的骨架。",
        )?;
        ensure(
            object.get("finding_id").is_none() || object["report_id"].is_string(),
            "invalid_input",
            "问题需要明确的报告。",
        )?;
        if let Some(plot) = object["plot_revision_id"].as_str() {
            self.read_plot(plot)?;
            fixed.push(json!({"kind":"plot","plot_revision_id":plot,"sha256":self.plot_descriptor(plot)?["sha256"]}));
        }
        if let Some(id) = object["skeleton_id"].as_str() {
            let (skeleton, sha) = self.read_skeleton(id, object["skeleton_revision"].as_u64())?;
            if let Some(scene) = object["scene_id"].as_str() {
                let value = serde_json::to_value(&skeleton)?;
                ensure(
                    value["episodes"].as_array().is_some_and(|items| {
                        items.iter().any(|ep| {
                            ep["scenes"].as_array().is_some_and(|scenes| {
                                scenes.iter().any(|item| item["scene_id"] == scene)
                            })
                        })
                    }),
                    "not_found",
                    "场次不属于固定骨架。",
                )?;
                fixed.push(json!({"kind":"scene","skeleton_id":id,"skeleton_revision":skeleton.revision,"scene_id":scene}));
            }
            fixed.push(json!({"kind":"skeleton","skeleton_id":id,"revision":skeleton.revision,"sha256":sha}));
        }
        ensure(
            object.get("scene_id").is_none() || object["skeleton_id"].is_string(),
            "invalid_input",
            "场次需要明确的骨架。",
        )?;
        if let Some(snapshot) = object["snapshot_id"].as_str() {
            let mut request = json!({"snapshot_id":snapshot});
            if object["work_ref"].is_object() {
                request["work_ref"] = object["work_ref"].clone();
            }
            let value = self.get_git_snapshot(&request)?;
            fixed.push(json!({"kind":"git_snapshot","snapshot_id":snapshot,"sha256":value["snapshot_sha256"]}));
        }
        if let Some(path) = object["git_path"].as_str() {
            if !object["git_commit_id"].is_string() {
                let mut request = json!({"path":path});
                if object["work_ref"].is_object() {
                    request["work_ref"] = object["work_ref"].clone();
                }
                let value = self.git_diff(&request)?;
                fixed.push(json!({"kind":"git_difference","path":path,"head":value["head"],"before_oid":value["before_oid"],"after_sha256":value["after_sha256"]}));
            }
        }
        if let Some(commit) = object["git_commit_id"].as_str() {
            let mut request = json!({"commit_id":commit});
            if object["work_ref"].is_object() {
                request["work_ref"] = object["work_ref"].clone();
            }
            if let Some(path) = object["git_path"].as_str() {
                request["path"] = json!(path);
                // 交接只固定完整文件摘要，不需要将整篇历史正文带入本次响应。
                request["max_bytes"] = json!(4);
            }
            let value = self.git_version(&request)?;
            let mut reference =
                json!({"kind":"git_commit","commit_id":commit,"timestamp":value["timestamp"]});
            if request["path"].is_string() {
                reference["path"] = value["path"].clone();
                reference["sha256"] = value["sha256"].clone();
            }
            fixed.push(reference);
        }
        if let Some(asset) = object["asset_id"].as_str() {
            let value = self.get_asset(&json!({"asset_id":asset,"revision":object["revision"]}))?;
            fixed.push(json!({"kind":"asset","work_ref":value["asset"]["work_ref"],"asset_id":asset,"revision":value["asset"]["revision"],"sha256":value["sha256"]}));
        }
        if let Some(cue) = object["cue_id"].as_str() {
            let value = self.get_cue(&json!({"cue_id":cue,"revision":object["revision"]}))?;
            fixed.push(json!({"kind":"cue","work_ref":value["cue"]["work_ref"],"cue_id":cue,"revision":value["cue"]["revision"],"sha256":value["sha256"]}));
        }
        if let Some(entity) = object["entity_ref"].as_str() {
            let (blueprint, sha) = self.handoff_blueprint(object)?.ok_or_else(|| {
                Error::new(
                    "hetu.canon_initialization_required",
                    "此作品尚未建立自身设定。",
                )
            })?;
            blueprint::entity(&blueprint, entity)?;
            fixed.push(json!({"kind":"blueprint","work_ref":object["work_ref"],"blueprint_id":blueprint["blueprint_id"],"revision":blueprint["revision"],"sha256":sha,"entity_ref":entity}));
        }
        if let Some(project) = object["project_id"].as_str() {
            let value = self.drama_project(project)?;
            fixed.push(json!({"kind":"drama_project","project_id":project,"revision":value["revision"],"sha256":digest(bytes(&value)?)}));
        }
        if let Some(episode) = object["episode_id"].as_str() {
            let value = self
                .get_drama_episode(&json!({"episode_id":episode,"revision":object["revision"]}))?;
            fixed.push(json!({"kind":"drama_episode","episode_id":episode,"revision":value["episode"]["revision"],"sha256":value["sha256"]}));
        }
        if let Some(resource) = object["resource_id"].as_str() {
            let value =
                self.get_resource(&json!({"resource_id":resource,"revision":object["revision"]}))?;
            ensure(
                object["work_ref"].is_null() || object["work_ref"] == value["resource"]["work_ref"],
                "forbidden",
                "交接资料不属于当前作品。",
            )?;
            fixed.push(json!({"kind":"resource","work_ref":value["resource"]["work_ref"],"resource_id":resource,"revision":value["resource"]["revision"],"sha256":value["sha256"]}));
        }
        if let Some(draft) = object["draft_id"].as_str() {
            let value = self.draft_content(draft)?;
            fixed.push(json!({"kind":"draft","draft_id":draft,"revision":value["draft"]["revision"],"sha256":value["draft"]["content_sha256"]}));
        }
        if let Some(report) = object["report_id"].as_str() {
            let value = self.read_report(report)?;
            if let Some(finding) = object["finding_id"].as_str() {
                ensure(
                    value["findings"].as_array().is_some_and(|items| {
                        items.iter().any(|item| item["finding_id"] == finding)
                    }),
                    "not_found",
                    "问题不属于固定报告。",
                )?;
                fixed.push(json!({"kind":"finding","report_id":report,"finding_id":finding}));
            }
            fixed.push(json!({"kind":"report","report_id":report,"sha256":digest(bytes(&value)?)}));
        }
        let (wanted, missing): (&[&str], &[&str]) = match page {
            "related_works" => (
                &[
                    "hetu.works.list",
                    "hetu.works.get",
                    "hetu.work_links.list",
                    "hetu.work_links.get",
                    "hetu.work_links.create",
                    "hetu.work_links.update_source",
                    "hetu.work_links.set_archived",
                ],
                &[],
            ),
            "video" => (
                &[
                    "hetu.works.get",
                    "hetu.work_links.list",
                    "hetu.video.projects.get",
                    "hetu.video.projects.update",
                    "hetu.video.episodes.create",
                    "hetu.video.episodes.get",
                    "hetu.video.episodes.update",
                    "hetu.video.episodes.reorder",
                    "hetu.video.media.save",
                    "hetu.video.media.list",
                    "hetu.video.media.get",
                    "hetu.video.feedback.list",
                    "hetu.video.feedback.save",
                    "hetu.video.delivery.preview",
                ],
                &[],
            ),
            "book" => (
                &[
                    "hetu.novels.get",
                    "hetu.novels.initialize",
                    "hetu.novels.update",
                ],
                &[],
            ),
            "novel" | "structure" => (
                &[
                    "hetu.novels.get",
                    "hetu.documents.list",
                    "hetu.documents.get",
                    "hetu.documents.create",
                    "hetu.novels.save_structure",
                    "hetu.outlines.get",
                    "hetu.outlines.save",
                ],
                &[],
            ),
            "document" | "search" | "notes" => (
                &[
                    "hetu.documents.get",
                    "hetu.documents.history",
                    "hetu.outlines.get",
                    "hetu.outlines.save",
                ],
                &["unsaved_buffer_and_private_notes"],
            ),
            "bible" | "entity" => (
                &[
                    "hetu.blueprints.get",
                    "hetu.blueprints.initialize",
                    "hetu.blueprints.save",
                ],
                &["author_unlock_required"],
            ),
            "drama" | "episode" => (
                &[
                    "hetu.drama.projects.list",
                    "hetu.drama.projects.get",
                    "hetu.drama.episodes.get",
                    "hetu.drama.projects.create",
                    "hetu.drama.projects.update",
                    "hetu.drama.episodes.create",
                    "hetu.drama.episodes.update",
                    "hetu.drama.episodes.reorder",
                    "hetu.drama.build_skeleton",
                    "hetu.drama.compare",
                    "hetu.drama.get_skeleton",
                    "hetu.drama.list_skeletons",
                    "hetu.drama.edit_skeleton",
                    "hetu.drama.create_script",
                    "hetu.drama.get_script_mapping",
                    "hetu.drama.projects.attach",
                    "hetu.documents.get",
                    "hetu.work_links.list",
                    "hetu.creative_tasks.list",
                    "hetu.creative_tasks.preview_prompt",
                    "hetu.creative_tasks.prepare",
                ],
                &[],
            ),
            "resources" | "resource" | "media" | "artwork" | "cover" => (
                &[
                    "hetu.resources.list",
                    "hetu.resources.get",
                    "hetu.resource_usages.list",
                    "hetu.creative_tasks.preview_prompt",
                    "hetu.creative_tasks.prepare",
                    "hetu.assets.list",
                    "hetu.assets.get",
                    "hetu.cues.list",
                    "hetu.cues.get",
                    "hetu.assets.inspect",
                    "hetu.assets.import",
                    "hetu.assets.update",
                    "hetu.cues.save",
                    "hetu.resource_usages.save",
                    "hetu.image_tasks.preview_prompt",
                    "hetu.image_tasks.prepare",
                ],
                &["resource_task_required"],
            ),
            "plot" => (
                &[
                    "hetu.documents.list",
                    "hetu.documents.get",
                    "hetu.plot.extract",
                    "hetu.plot.list",
                    "hetu.plot.get",
                    "hetu.plot.correct",
                ],
                &[],
            ),
            "validation" => (
                &[
                    "hetu.reports.list",
                    "hetu.reports.get",
                    "hetu.validation.run",
                    "hetu.findings.suggest",
                    "hetu.findings.suggestions",
                    "hetu.plot.list",
                    "hetu.plot.get",
                ],
                &["finding_disposition_requires_author"],
            ),
            "reviews" => (
                &[
                    "hetu.reviews.list",
                    "hetu.reviews.get",
                    "hetu.reviews.validate",
                    "hetu.drafts.get",
                ],
                &[
                    "task_required_for_feedback_and_revisions",
                    "author_adoption_and_finalization",
                ],
            ),
            "work_changes" => (
                &[
                    "hetu.work_changes.list",
                    "hetu.work_changes.review",
                    "hetu.work_changes.restore_preview",
                    "hetu.work_changes.restore",
                    "hetu.work_changes.methods.record_use",
                ],
                &[],
            ),
            "work_change_review" => (
                &["hetu.agent_operations.get", "hetu.work_changes.apply"],
                &[],
            ),
            "work_change_trial" => (
                &["hetu.work_changes.drafts.read", "hetu.work_changes.baseline", "hetu.work_changes.state", "hetu.work_changes.transform"],
                &[],
            ),
            "git" => (
                &[
                    "hetu.git.status",
                    "hetu.git.init",
                    "hetu.git.diff",
                    "hetu.git.log",
                    "hetu.git.snapshot",
                    "hetu.git.list_snapshots",
                    "hetu.git.get_snapshot",
                    "hetu.git.snapshot_diff",
                    "hetu.git.references",
                    "hetu.git.read_version",
                    "hetu.git.merge_preview",
                    "hetu.git.branch_create",
                    "hetu.git.branch_switch",
                    "hetu.git.merge",
                    "hetu.git.remote_save",
                    "hetu.git.fetch",
                    "hetu.git.push",
                    "hetu.git.pull",
                ],
                &["author_snapshot_approval"],
            ),
            "delivery" | "import" => (
                &[
                    "hetu.bundles.verify",
                    "hetu.bundles.preview",
                    "hetu.bundles.export",
                    "hetu.documents.preview_import",
                    "hetu.documents.import",
                    "hetu.documents.import_batch",
                    "hetu.documents.preview_export",
                    "hetu.documents.export",
                ],
                &[],
            ),
            _ => return Err(Error::new("invalid_input", "未知页面交接类型。")),
        };
        let mut available = Vec::new();
        let mut proposals = Vec::new();
        for name in wanted {
            if page == "git"
                && object["work_ref"].is_object()
                && !matches!(
                    *name,
                    "hetu.git.status"
                        | "hetu.git.diff"
                        | "hetu.git.log"
                        | "hetu.git.snapshot"
                        | "hetu.git.list_snapshots"
                        | "hetu.git.get_snapshot"
                        | "hetu.git.snapshot_diff"
                        | "hetu.git.read_version"
                        | "hetu.git.init"
                )
            {
                continue;
            }
            let metadata = catalog()["actions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["name"] == *name)
                .unwrap();
            if agent_operations::PROPOSABLE.contains(name) {
                proposals.push(metadata.clone());
            } else if self.action_available(metadata)
                && (metadata["author_only"] == false
                    || metadata["effect"] == "read"
                        && crate::collaboration::authoring::management_action(name))
            {
                let mut action = metadata.clone();
                action["author_only"] = json!(false);
                available.push(action);
            }
        }
        if !matches!(
            page,
            "delivery" | "import" | "git" | "work_changes" | "work_change_review" | "work_change_trial" | "validation" | "plot"
        ) {
            for name in [
                "hetu.creative_tasks.preview_prompt",
                "hetu.creative_tasks.prepare",
            ] {
                let item = catalog()["actions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|item| item["name"] == name)
                    .unwrap();
                if agent_operations::PROPOSABLE.contains(&name) {
                    proposals.push(item.clone());
                } else {
                    available.push(item.clone());
                }
            }
        }
        if matches!(page, "novel" | "structure" | "book" | "document" | "notes")
            && object["outline_id"].is_null() {
            let novel = self.get_novel()?;
            if novel["initialized"] == true {
                fixed.push(
                    json!({"kind":"novel","revision":novel["revision"],"sha256":novel["sha256"]}),
                );
            }
        }
        if matches!(page, "bible" | "entity") && object["entity_ref"].is_null() {
            if let Some((blueprint, sha)) = self.handoff_blueprint(object)? {
                fixed.push(json!({"kind":"blueprint","work_ref":object["work_ref"],"blueprint_id":blueprint["blueprint_id"],"revision":blueprint["revision"],"sha256":sha,"locked":blueprint["lock"]["locked"]}));
            } else {
                fixed.push(json!({"kind":"canon_binding","work_ref":object["work_ref"],"initialized":false}));
            }
        }
        Ok(
            json!({"scope_ref":{"kind":self.scope_kind(),"id":self.scope()},"view_kind":page,"object_ref":object,
            "fixed_refs":fixed,"direct_actions":available,"proposal_actions":proposals,"limitations":missing,
            "workflow":{"prepare":"hetu.agent_operations.prepare","read":"hetu.agent_operations.get","execute":"hetu.agent_operations.execute","author_decision":"hetu.agent_operations.record_decision"},
            "unsaved_buffer_included":object.get("draft_ref").is_some() || object.get("draft_refs").is_some(),"computer_use_required":false}),
        )
    }
}
