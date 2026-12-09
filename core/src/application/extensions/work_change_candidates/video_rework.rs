//! 从固定工程前后版本读取审片意见及返工变化。
use super::*;
use std::collections::{BTreeMap, BTreeSet};

fn records<'a>(project: &'a Value, collection: &str) -> BTreeMap<&'a str, &'a Value> {
    project["content"][collection]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| Some((row["id"].as_str()?, row)))
        .collect()
}

fn preview(value: &Value) -> Value {
    let text = value.as_str().unwrap_or_default();
    let end = text.char_indices().nth(160).map(|(index, _)| index);
    json!({"text": &text[..end.unwrap_or(text.len())], "shortened": end.is_some()})
}

fn side(project: &Value, collection: &str, row: Option<&&Value>) -> Value {
    let Some(row) = row else { return Value::Null; };
    let title = |id: &Value| {
        project["content"]["edits"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|edit| edit["id"] == *id)
            .and_then(|edit| edit["title"].as_str())
            .map(|title| title.chars().take(100).collect::<String>())
    };
    let result_title = title(&row["result_edit_id"]);
    if collection == "feedback" {
        json!({
            "status": row["status"], "text": preview(&row["text"]), "response": preview(&row["response"]),
            "original_title": title(&row["edit_id"]), "result_title": result_title,
            "start": row["start"], "end": row["end"], "time_base": row["time_base"],
            "original_asset": video_timeline::asset_at(project, &row["render_source_index"])
        })
    } else {
        json!({
            "status": row["state"], "notes": preview(&row["notes"]), "result_title": result_title,
            "archived": row["archived"] == true,
            "feedback_count": row["feedback_ids"].as_array().map_or(0, Vec::len)
        })
    }
}

pub(super) fn read(before: &Value, after: &Value, selector: &Value) -> Result<Value> {
    video_timeline::check_project(before)?;
    video_timeline::check_project(after)?;
    let offset = selector["offset"].as_u64().unwrap_or(0) as usize;
    if let Some(text) = selector.get("text") {
        let project = if text["side"] == "before" { before } else { after };
        let field = text["field"].as_str().unwrap_or_default();
        let collection = if field == "notes" { "reworks" } else { "feedback" };
        let records = records(project, collection);
        let content = records
            .get(text["id"].as_str().unwrap_or_default())
            .and_then(|row| row[field].as_str())
            .ok_or_else(|| Error::new("not_found", "固定版本中没有所选意见或返工文字。"))?;
        let page = crate::machine::text_page(
            content,
            &json!({"range":{"byte_start":offset},"max_bytes":4096}),
        )?;
        return Ok(json!({"rework_review":selector,"page":page}));
    }

    let mut changed = Vec::new();
    let mut linked_feedback = BTreeSet::new();
    for collection in ["reworks", "feedback"] {
        let previous = records(before, collection);
        let current = records(after, collection);
        let ids: BTreeSet<_> = previous.keys().chain(current.keys()).copied().collect();
        for id in ids {
            let left = previous.get(id);
            let right = current.get(id);
            if left == right && (collection != "feedback" || !linked_feedback.contains(id)) {
                continue;
            }
            if collection == "reworks" {
                for row in left.into_iter().chain(right) {
                    linked_feedback.extend(
                        row["feedback_ids"].as_array().into_iter().flatten().filter_map(Value::as_str)
                    );
                }
            }
            changed.push((collection, id, left.copied(), right.copied()));
        }
    }
    changed.sort_by_key(|(collection, id, _, _)| (*collection, *id));
    ensure(offset <= changed.len(), "invalid_input", "偏移超出本次返工改动。")?;
    let end = (offset + 3).min(changed.len());
    let rows: Vec<_> = changed[offset..end]
        .iter()
        .map(|(collection, id, left, right)| json!({
            "collection": collection,
            "id": id,
            "before": side(before, collection, left.as_ref()),
            "after": side(after, collection, right.as_ref())
        }))
        .collect();
    Ok(json!({"rework_review":selector,"rows":rows,"next_offset":(end < changed.len()).then_some(end)}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rework_includes_unchanged_linked_feedback_and_slices_fixed_text() {
        let text = "原意见。".repeat(400);
        let before = json!({
            "owner_plugin_id":"org.wordflowlab.video-studio",
            "kind":"video_studio_project",
            "schema_version":"1.0.0",
            "source_refs":[{"kind":"asset","asset_id":"original-render"}],
            "content":{
                "edits":[{"id":"original","title":"旧剪辑"},{"id":"result","title":"新剪辑"}],
                "feedback":[
                    {"id":"kept","edit_id":"original","text":text,"status":"open","render_source_index":0},
                    {"id":"other","edit_id":"original","text":"未选意见","status":"open"}
                ],
                "reworks":[{"id":"kept","feedback_ids":["other"],"state":"planned"}]
            }
        });
        let mut after = before.clone();
        after["content"]["reworks"] = json!([
            {"id":"r1","feedback_ids":["kept"],"result_edit_id":"result","state":"complete","notes":"已回传"},
            {"id":"r2","feedback_ids":["kept"],"state":"cancelled"},
            {"id":"r3","feedback_ids":["kept"],"state":"planned"},
            {"id":"kept","feedback_ids":["other"],"state":"planned"}
        ]);
        let first = read(&before, &after, &json!({"offset":0})).unwrap();
        assert_eq!(first["rows"][0]["id"], "kept");
        assert_eq!(first["rows"][0]["before"]["text"]["shortened"], true);
        assert_eq!(first["rows"][0]["before"]["original_asset"]["asset_id"], "original-render");
        assert_eq!(first["rows"][1]["after"]["result_title"], "新剪辑");
        assert_eq!(first["next_offset"], 3);
        let next = read(&before, &after, &json!({"offset":3})).unwrap();
        assert_eq!(next["rows"][0]["id"], "r3");
        assert!(next["next_offset"].is_null());

        let selector = json!({"text":{"id":"kept","side":"before","field":"text"},"offset":0});
        let first = read(&before, &after, &selector).unwrap();
        assert!(first["page"]["next_range"]["byte_start"].as_u64().unwrap() > 0);
        let mut next_selector = selector;
        next_selector["offset"] = first["page"]["next_range"]["byte_start"].clone();
        let next = read(&before, &after, &next_selector).unwrap();
        let actual = first["page"]["content"].as_str().unwrap().to_owned()
            + next["page"]["content"].as_str().unwrap();
        assert_eq!(actual, text);
        assert_eq!(first["page"]["sha256"], next["page"]["sha256"]);
    }
}
