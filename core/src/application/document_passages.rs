//! 按卷章或分集顺序查找可固定到试算的原稿选区。
use super::*;
use std::{cmp::Reverse, collections::BTreeSet};

const DOCUMENTS_PER_PAGE: usize = 12;
const SCAN_BYTES_PER_PAGE: usize = 8 * 1024 * 1024;
const CONTEXT_CHARS: usize = 40;

fn overlapping_starts<'a>(
    content: &'a str,
    phrase: &'a str,
) -> impl Iterator<Item = (usize, usize)> {
    let mut offset = 0;
    let first = phrase.chars().next().unwrap().len_utf8();
    std::iter::from_fn(move || {
        let start = offset + content[offset..].find(phrase)?;
        offset = start + first;
        Some((start, phrase.len()))
    })
}

fn passage_ranges<'a>(
    content: &'a str,
    phrases: &[&'a str],
    start: usize,
) -> impl Iterator<Item = (usize, usize)> {
    let mut offset = 0;
    let mut matches: Vec<_> = phrases
        .iter()
        .map(|phrase| overlapping_starts(&content[start..], phrase).peekable())
        .collect();
    std::iter::from_fn(move || {
        for matches in &mut matches {
            while matches.peek().is_some_and(|(at, _)| *at < offset) {
                matches.next();
            }
        }
        let (at, length) = matches
            .iter_mut()
            .filter_map(|matches| matches.peek().copied())
            .min_by_key(|(at, length)| (*at, Reverse(*length)))?;
        offset = at + length;
        Some((start + at, start + offset))
    })
}

fn passage_context(content: &str, start: usize, end: usize) -> (usize, usize) {
    let before = content[..start]
        .char_indices()
        .rev()
        .nth(CONTEXT_CHARS - 1)
        .map_or(0, |(index, _)| index);
    let after = content[end..]
        .char_indices()
        .nth(CONTEXT_CHARS)
        .map_or(content.len(), |(index, _)| end + index);
    (before, after)
}

fn passage_cursor(input: &Value, snapshot: &str, total: usize) -> Result<(usize, usize)> {
    let Some(cursor) = input["cursor"].as_str() else {
        return Ok((0, 0));
    };
    let mut parts = cursor.split(':');
    if let (Some(hash), Some(document), Some(offset), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
        && hash == snapshot
        && let (Ok(document), Ok(offset)) = (document.parse::<usize>(), offset.parse::<usize>())
        && document < total
    {
        return Ok((document, offset));
    }
    Err(Error::new(
        "cursor_invalid",
        "检索范围或原稿已变化，请从第一页重新定位。",
    ))
}

impl Kernel {
    pub(super) fn find_document_passages(&self, input: &Value) -> Result<Value> {
        let work = &input["work_ref"];
        let current = self.work_record(work, None)?;
        let phrases = input["phrases"]
            .as_array()
            .unwrap()
            .iter()
            .map(|phrase| phrase.as_str().unwrap())
            .collect::<Vec<_>>();
        ensure(
            phrases.iter().all(|phrase| !phrase.trim().is_empty()),
            "invalid_input",
            "检索线索须包含可查找的文字。",
        )?;
        let documents = self.passage_documents(work, &current, &input["document_ids"])?;
        let heads = documents
            .iter()
            .map(|document| {
                (
                    &document["document_id"],
                    &document["current_revision_id"],
                    &document["title"],
                )
            })
            .collect::<Vec<_>>();
        let snapshot = digest(serde_json_canonicalizer::to_vec(&json!({
            "projection":"hetu-passages/1","work":self.work_revision_ref(work, &current)?,
            "actor":self.actor(),"management_grant":self.management_grant,
            "phrases":phrases,"documents":heads
        }))?);
        let (mut position, mut offset) = passage_cursor(input, &snapshot, documents.len())?;
        let limit = input["limit"].as_u64().unwrap_or(16) as usize;
        let longest = phrases.iter().map(|phrase| phrase.len()).max().unwrap();
        let mut rows = Vec::new();
        let mut scan_bytes = 0;
        for document in documents.iter().skip(position).take(DOCUMENTS_PER_PAGE) {
            let id = text(document, "document_id")?;
            let revision = text(document, "current_revision_id")?;
            let fixed = self.document_content(id, Some(revision))?;
            let reference = document_moves::reference(&fixed);
            let content = text(&fixed, "content")?;
            ensure(
                content.is_char_boundary(offset),
                "cursor_invalid",
                "检索分页位置不是正文的 UTF-8 边界。",
            )?;
            // 哈希核验读取完整修订。匹配只扫描本页字节预算和跨边界命中所需的尾部。
            let mut end = (offset + SCAN_BYTES_PER_PAGE - scan_bytes).min(content.len());
            while !content.is_char_boundary(end) {
                end -= 1;
            }
            if end == offset && end < content.len() {
                break;
            }
            let mut search_end = (end + longest).min(content.len());
            while !content.is_char_boundary(search_end) {
                search_end -= 1;
            }
            scan_bytes += end - offset;
            let mut last_end = end;
            for (start, end) in passage_ranges(&content[..search_end], &phrases, offset)
                .take_while(|(start, _)| *start < end)
            {
                let (context_start, context_end) = passage_context(content, start, end);
                rows.push(json!({
                    "title":document["title"],"quote":&content[start..end],
                    "range":{"document_id":id,"document_ref":reference,"byte_start":start,"byte_end":end},
                    "context":&content[context_start..context_end],
                    "context_range":{"byte_start":context_start,"byte_end":context_end}
                }));
                if rows.len() == limit {
                    last_end = end;
                    break;
                }
                last_end = last_end.max(end);
            }
            offset = last_end;
            if offset == content.len() {
                position += 1;
                offset = 0;
            }
            if rows.len() == limit || scan_bytes == SCAN_BYTES_PER_PAGE || offset != 0 {
                break;
            }
        }
        let next = (position < documents.len()).then(|| format!("{snapshot}:{position}:{offset}"));
        Ok(json!({
            "work_ref":work,"snapshot_sha256":snapshot,"passages":rows,"next_cursor":next,
            "coverage":{"document_count":documents.len(),"completed_document_count":position}
        }))
    }

    fn passage_documents(&self, work: &Value, current: &Value, ids: &Value) -> Result<Vec<Value>> {
        let mut requested = ids
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<BTreeSet<_>>();
        let mut documents = Vec::new();
        let mut include = |id: &str| -> Result<()> {
            if !ids.is_null() && !requested.remove(id) {
                return Ok(());
            }
            let document = self.document(id)?;
            if self.document_in_work(&document, work)? && document["draft_source_id"].is_null() {
                documents.push(document);
            } else {
                ensure(
                    ids.is_null(),
                    "forbidden",
                    "指定文稿不在当前作品的活动目录中。",
                )?;
            }
            Ok(())
        };
        match work["kind"].as_str() {
            Some("novel") => {
                for chapter in current["chapters"].as_array().unwrap() {
                    include(text(chapter, "document_id")?)?;
                }
            }
            Some("drama") => {
                for episode in current["episode_refs"].as_array().unwrap() {
                    let (episode, _, _) =
                        self.read_drama_episode(episode.as_str().unwrap(), None)?;
                    ensure(
                        episode["project_id"] == work["object_id"],
                        "hetu.integrity_failure",
                        "分集归属与目录不符。",
                    )?;
                    if episode["archived"] != true {
                        include(text(&episode, "document_id")?)?;
                    }
                }
            }
            _ => {
                return Err(Error::new(
                    "invalid_input",
                    "原稿检索需要确切小说或剧本作品。",
                ));
            }
        }
        ensure(
            requested.is_empty(),
            "forbidden",
            "指定文稿不在当前作品的活动目录中。",
        )?;
        Ok(documents)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_phrases_keep_the_same_results_after_a_page_split() {
        let content = "🌿甲甲甲甲甲";
        let phrases = ["🌿甲", "甲甲", "🌿"];
        let ranges = passage_ranges(content, &phrases, 0).collect::<Vec<_>>();
        assert_eq!(ranges, [(0, 7), (7, 13), (13, 19)]);
        let remaining = passage_ranges(content, &phrases, ranges[0].1).collect::<Vec<_>>();
        assert_eq!(remaining, ranges[1..]);
    }
}
