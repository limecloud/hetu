//! 默认按键与桌面派发共用目录；配置仍沿本机设置事务与原操作恢复。
use super::{Result, ensure};
use serde_json::Value;
use std::collections::BTreeSet;

fn identity(chord: &Value, mac: bool) -> (String, bool, bool, bool, bool) {
    let flag = |key: &str| chord[key] == true;
    (chord["code"].as_str().unwrap_or("").to_owned(), flag("meta") || mac && flag("primary"),
        flag("ctrl") || !mac && flag("primary"), flag("alt"), flag("shift"))
}

pub(super) fn validate(value: &Value) -> Result<()> {
    let catalog: Value = serde_json::from_str(include_str!("../../../contracts/shortcut-defaults.json"))?;
    let rows = catalog["shortcuts"].as_array().unwrap();
    let bindings = value["bindings"].as_object().ok_or_else(|| super::Error::new("invalid_input", "快捷键设置无效。"))?;
    let remembered = value.get("remembered").and_then(Value::as_object);
    for (id, keys) in bindings.iter().chain(remembered.into_iter().flat_map(|map| map.iter())) {
        ensure(rows.iter().any(|row| row["id"] == *id), "invalid_input", "快捷键动作不存在。")?;
        for chord in keys.as_array().ok_or_else(|| super::Error::new("invalid_input", "快捷键组合无效。"))? {
            ensure(["primary", "meta", "ctrl", "alt"].iter().any(|key| chord[key] == true)
                && !(chord["primary"] == true && (chord["meta"] == true || chord["ctrl"] == true)), "invalid_input", "快捷键需包含不重复的修饰键。")?;
            ensure((id == "tabs.number") == (chord["code"] == "Digit1-9"), "invalid_input", "数字标签快捷键需使用1～9整组。")?;
            for mac in [true, false] {
                let (code, meta, ctrl, alt, shift) = identity(chord, mac);
                ensure(!(code == "F4" && alt && !meta && !ctrl && !shift
                    || matches!(code.as_str(), "Tab" | "Space") && meta && !ctrl && !alt && !shift
                    || matches!(code.as_str(), "KeyQ" | "KeyH" | "KeyM") && !alt && !shift
                        && if mac { meta && !ctrl } else { ctrl && !meta }), "invalid_input", "此组合由系统或应用菜单保留。")?;
            }
        }
        for mac in [true, false] {
            let keys = keys.as_array().unwrap();
            ensure(keys.iter().map(|key| identity(key, mac)).collect::<BTreeSet<_>>().len() == keys.len(), "invalid_input", "同一动作不能重复绑定相同按键。")?;
        }
    }
    for mac in [true, false] {
        let active: Vec<_> = rows.iter().filter(|row| mac || row["macOnly"] != true).collect();
        for (index, row) in active.iter().enumerate() {
            let effective = |item: &Value| bindings.get(item["id"].as_str().unwrap()).unwrap_or_else(|| if mac && item.get("macKeys").is_some() { &item["macKeys"] } else { &item["keys"] }).as_array().unwrap().clone();
            for other in &active[index + 1..] {
                if !row["contexts"].as_array().unwrap().iter().any(|context| other["contexts"].as_array().unwrap().contains(context)) { continue; }
                for left in effective(row) { for right in effective(other) {
                    let mut a = identity(&left, mac); let mut b = identity(&right, mac);
                    let digit = |code: &str| code.strip_prefix("Digit").is_some_and(|number| number.len() == 1 && matches!(number.as_bytes()[0], b'1'..=b'9'));
                    if a.0 == "Digit1-9" && digit(&b.0) { a.0 = b.0.clone(); }
                    if b.0 == "Digit1-9" && digit(&a.0) { b.0 = a.0.clone(); }
                    ensure(a != b, "invalid_input", "快捷键与同一工作面的其他动作冲突，请先解除原绑定。")?;
                }}
            }
        }
    }
    Ok(())
}
