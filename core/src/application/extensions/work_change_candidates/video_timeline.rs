//! 按原专业成果投影审阅目录和片段，不依赖活动插件。
use super::*;
use std::collections::BTreeMap;

const EDITS_PER_PAGE: usize = 32;
const CLIPS_PER_PAGE: usize = 24;

pub(super) fn check_project(record: &Value) -> Result<()> {
    ensure(
        record["owner_plugin_id"] == "org.wordflowlab.video-studio"
            && record["kind"] == "video_studio_project"
            && record["schema_version"] == "1.0.0",
        "invalid_input",
        "此工程版本不支持读取固定剪辑时间线。",
    )
}

pub(super) fn asset_at<'a>(record: &'a Value, index: &Value) -> Option<&'a Value> {
    index
        .as_u64()
        .and_then(|index| record["source_refs"].get(index as usize))
        .filter(|reference| reference["kind"] == "asset")
}

fn by_id(rows: &Value) -> BTreeMap<&str, &Value> {
    rows.as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["id"].as_str().map(|id| (id, row)))
        .collect()
}

fn clip_asset<'a>(
    record: &'a Value,
    takes: &BTreeMap<&str, &'a Value>,
    clip: &Value,
) -> Option<&'a Value> {
    let take = clip["take_id"].as_str().and_then(|id| takes.get(id))?;
    asset_at(record, &take["media_source_index"])
}

fn summary(edit: &Value) -> Value {
    json!({
        "id": edit["id"], "title": edit["title"].as_str().unwrap_or("").chars().take(80).collect::<String>(),
        "duration": edit["duration"], "time_base": edit["time_base"], "archived": edit["archived"],
        "clip_count": edit["clips"].as_array().map_or(0, Vec::len)
    })
}

pub(super) fn read(before: &Value, after: &Value, selector: &Value) -> Result<Value> {
    let (record, other) = if selector["side"] == "before" {
        (before, after)
    } else {
        (after, before)
    };
    check_project(record)?;
    check_project(other)?;
    let edits = record["content"]["edits"]
        .as_array()
        .ok_or_else(|| Error::new("hetu.integrity_failure", "固定工程缺少剪辑目录。"))?;
    let other_edits = by_id(&other["content"]["edits"]);
    let takes = by_id(&record["content"]["takes"]);
    let other_takes = by_id(&other["content"]["takes"]);
    let clip_asset_changed =
        |clip: &Value| clip_asset(record, &takes, clip) != clip_asset(other, &other_takes, clip);
    let offset = selector["offset"].as_u64().unwrap_or(0) as usize;
    let Some(edit_id) = selector["edit_id"].as_str() else {
        let same_asset = |index: &Value| asset_at(record, index) == asset_at(other, index);
        let same_sources = |edit: &Value| {
            same_asset(&edit["render_source_index"])
                && edit["caption_tracks"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .all(|track| same_asset(&track["source_index"]))
                && !edit["clips"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(clip_asset_changed)
        };
        ensure(
            offset <= edits.len(),
            "invalid_input",
            "偏移超出固定剪辑目录。",
        )?;
        let end = (offset + EDITS_PER_PAGE).min(edits.len());
        let rows = edits[offset..end]
            .iter()
            .map(|edit| {
                let mut row = summary(edit);
                let counterpart = edit["id"].as_str().and_then(|id| other_edits.get(id));
                row["status"] = json!(match counterpart {
                    None => "only_this_side",
                    Some(counterpart) if *counterpart == edit && same_sources(edit) => "unchanged",
                    _ => "changed",
                });
                row
            })
            .collect::<Vec<_>>();
        return Ok(json!({
            "timeline":selector,"edits":rows,"next_offset":(end < edits.len()).then_some(end)
        }));
    };
    let edit = edits
        .iter()
        .find(|edit| edit["id"] == edit_id)
        .ok_or_else(|| Error::new("not_found", "原方案的这一侧没有此剪辑。"))?;
    let mut clips: Vec<_> = edit["clips"].as_array().into_iter().flatten().collect();
    if selector["changed_only"] == true {
        let counterpart = other_edits
            .get(edit_id)
            .ok_or_else(|| Error::new("invalid_input", "两侧须有同一剪辑才能按片段差异筛选。"))?;
        let other_clips = by_id(&counterpart["clips"]);
        clips.retain(|clip| {
            clip["id"]
                .as_str()
                .and_then(|id| other_clips.get(id))
                .is_none_or(|other| other != clip || clip_asset_changed(clip))
        });
    }
    clips.sort_by_key(|clip| clip["output_start"].as_u64());
    ensure(offset <= clips.len(), "invalid_input", "偏移超出所选片段。")?;
    let end = (offset + CLIPS_PER_PAGE).min(clips.len());
    let nodes = by_id(&record["content"]["nodes"]);
    let rows = clips[offset..end].iter().map(|clip| {
        let take = clip["take_id"].as_str().and_then(|id| takes.get(id));
        let label = take.into_iter().flat_map(|take| take["node_ids"].as_array().into_iter().flatten())
            .filter_map(|id| nodes.get(id.as_str()?)?["title"].as_str())
            .collect::<Vec<_>>().join("、").chars().take(160).collect::<String>();
        let reference = clip_asset(record, &takes, clip);
        json!({"clip":clip,"label":if label.is_empty() {"素材片段"} else {&label},"reference":reference})
    }).collect::<Vec<_>>();
    let captions = edit["caption_tracks"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|track| {
            json!({"id":track["id"],"language":track["language"],"burn_in":track["burn_in"],
            "reference":asset_at(record, &track["source_index"])})
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "timeline":selector,"edit":summary(edit),"clips":rows,"total":clips.len(),
        "rendered":asset_at(record, &edit["render_source_index"]),"captions":captions,
        "next_offset":(end < clips.len()).then_some(end)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeline_shows_replaced_media_with_unchanged_clip_parameters() {
        let before = json!({
            "owner_plugin_id":"org.wordflowlab.video-studio",
            "kind":"video_studio_project",
            "schema_version":"1.0.0",
            "source_refs":[
                {"kind":"asset","asset_id":"footage","revision":1},
                {"kind":"asset","asset_id":"later-footage","revision":1},
                {"kind":"asset","asset_id":"captions","revision":1},
                {"kind":"asset","asset_id":"render","revision":1}
            ],
            "content":{
                "takes":[{"id":"original","media_source_index":0},{"id":"later","media_source_index":1}],
                "edits":[
                    {"id":"cut","clips":[
                        {"id":"intro","take_id":"original","output_start":0},
                        {"id":"ending","take_id":"later","output_start":10}
                    ]},
                    {"id":"captioned","caption_tracks":[{"id":"zh","source_index":2}]},
                    {"id":"rendered","render_source_index":3}
                ]
            }
        });
        let mut after = before.clone();
        for index in [0, 2, 3] {
            after["source_refs"][index]["revision"] = json!(2);
        }
        let directory = read(&before, &after, &json!({"side":"after"})).unwrap();
        for edit in directory["edits"].as_array().unwrap() {
            assert_eq!(edit["status"], "changed");
        }
        for (side, revision) in [("before", 1), ("after", 2)] {
            let page = read(
                &before,
                &after,
                &json!({
                    "side":side,"edit_id":"cut","changed_only":true
                }),
            )
            .unwrap();
            assert_eq!(page["total"], 1);
            assert_eq!(page["clips"][0]["clip"]["id"], "intro");
            assert_eq!(page["clips"][0]["reference"]["revision"], revision);
        }
        after["source_refs"].as_array_mut().unwrap().swap(0, 1);
        after["content"]["takes"][0]["media_source_index"] = json!(1);
        after["content"]["takes"][1]["media_source_index"] = json!(0);
        let page = read(
            &before,
            &after,
            &json!({
                "side":"after","edit_id":"cut","changed_only":true
            }),
        )
        .unwrap();
        assert_eq!(page["total"], 1);
        assert_eq!(page["clips"][0]["clip"]["id"], "intro");
    }
}
