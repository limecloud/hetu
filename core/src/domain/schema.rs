use super::Error;
use jsonschema::error::ValidationErrorKind;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::BTreeSet;

#[derive(Debug, Serialize)]
pub(super) struct InputDiagnostic {
    schema_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    instance_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    missing_property: Option<String>,
}

fn public_instance_path(input: &Value, instance_path: &str, schema_path: &str) -> bool {
    let mut current = input;
    for segment in instance_path.split('/').skip(1) {
        let next = if current.is_array() {
            segment.parse::<usize>().ok().and_then(|index| current.get(index))
        } else if schema_path
            .split("/properties/")
            .skip(1)
            .any(|property_path| property_path.split('/').next() == Some(segment))
        {
            current.get(segment.replace("~1", "/").replace("~0", "~"))
        } else {
            None
        };
        let Some(next) = next else { return false; };
        current = next;
    }
    true
}

pub(crate) fn input_error(validator: &jsonschema::Validator, input: &Value) -> Option<Error> {
    let mut diagnostics = Vec::new();
    for error in validator.iter_errors(input).take(8) {
        let schema_path = error.schema_path.as_str();
        let instance_path = error.instance_path.as_str();
        // 实例路径中的动态对象键由调用方提供，只回显可从合同路径确认的名称及数组位置。
        let public_path = instance_path.len() <= 512
            && public_instance_path(input, instance_path, schema_path);
        let missing_property = match &error.kind {
            ValidationErrorKind::Required { property } => property
                .as_str().filter(|name| name.len() <= 128).map(str::to_owned),
            _ => None,
        };
        diagnostics.push(InputDiagnostic {
            schema_path: if schema_path.len() <= 512 { schema_path.to_owned() } else { String::new() },
            instance_path: public_path.then(|| instance_path.to_owned()),
            missing_property,
        });
    }
    if diagnostics.is_empty() {
        return None;
    }
    let first_path = diagnostics[0].instance_path.as_deref().unwrap_or("");
    let message = if first_path.is_empty() {
        "输入不符合当前合同。".to_owned()
    } else {
        format!("输入位置 {first_path} 不符合当前合同。")
    };
    let mut refusal = Error::new("invalid_input", message);
    refusal.input_diagnostics = Some(diagnostics.into_boxed_slice());
    Some(refusal)
}

/// 为独立入口保留完整的引用闭包，避免每个动作重复携带整份合同的无关定义。
pub(crate) fn definition(source: &Value, name: &str) -> Value {
    let mut result = source["$defs"][name].clone();
    assert!(result.is_object(), "registered schema definition");
    let mut pending = BTreeSet::new();
    referenced_definitions(&result, &mut pending);
    let mut definitions = Map::new();
    while let Some(name) = pending.pop_first() {
        if definitions.contains_key(&name) {
            continue;
        }
        let value = source["$defs"][&name].clone();
        assert!(
            value.is_object() || value.is_boolean(),
            "registered schema reference"
        );
        referenced_definitions(&value, &mut pending);
        definitions.insert(name, value);
    }
    result["$schema"] = source["$schema"].clone();
    if !definitions.is_empty() {
        result["$defs"] = Value::Object(definitions);
    }
    result
}

fn referenced_definitions(value: &Value, result: &mut BTreeSet<String>) {
    match value {
        Value::Object(object) => {
            if let Some(reference) = object.get("$ref").and_then(Value::as_str)
                && let Some(pointer) = reference.strip_prefix("#/$defs/")
            {
                let name = pointer
                    .split('/')
                    .next()
                    .unwrap()
                    .replace("~1", "/")
                    .replace("~0", "~");
                result.insert(name);
            }
            for value in object.values() {
                referenced_definitions(value, result);
            }
        }
        Value::Array(array) => {
            for value in array {
                referenced_definitions(value, result);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn input_diagnostics_bound_output_and_hide_dynamic_keys_and_values() {
        let validator = jsonschema::validator_for(&json!({
            "type":"object",
            "properties":{
                "rows":{"type":"array","items":{"type":"object","required":["revision"]}},
                "parameters":{"type":"object","additionalProperties":{"type":"number"}},
                "title":{"type":"string"}
            }
        })).unwrap();
        let bad = json!({
            "rows":[{}], "parameters":{"123456789":"private draft","private field":false}, "title":false
        });
        let input_error = input_error(&validator, &bad).unwrap();
        let result = super::super::failure("hetu.request.invalid", "collaboration", &input_error);
        let diagnostics = &result["error"]["input_diagnostics"];
        assert!(diagnostics.as_array().unwrap().contains(&json!({
            "schema_path":"/properties/rows/items/required", "instance_path":"/rows/0", "missing_property":"revision"
        })));
        let serialized = result.to_string();
        for private in ["123456789", "private draft", "private field"] {
            assert!(!serialized.contains(private));
        }

        let bad = json!({"rows":vec![json!({}); 32]});
        assert_eq!(super::input_error(&validator, &bad).unwrap()
            .input_diagnostics.unwrap().len(), 8);
    }

    #[test]
    fn independent_definition_keeps_transitive_and_recursive_constraints() {
        let source = json!({"$schema":"https://json-schema.org/draft/2020-12/schema", "$defs":{
            "request":{"$ref":"#/$defs/node"},
            "node":{"type":"object","required":["value"],"additionalProperties":false,"properties":{
                "value":{"$ref":"#/$defs/label~1text"},
                "next":{"$ref":"#/$defs/node"}
            }},
            "label/text":{"type":"string","minLength":1},
            "unused":{"type":"integer"}
        }});
        let extracted = definition(&source, "request");
        assert_eq!(extracted["$defs"].as_object().unwrap().len(), 2);
        assert!(extracted["$defs"].get("unused").is_none());
        let validator = jsonschema::validator_for(&extracted).unwrap();
        assert!(validator.is_valid(&json!({"value":"作者", "next":{"value":"参考稿"}})));
        assert!(!validator.is_valid(&json!({"value":"作者", "next":{"value":""}})));
        assert!(!validator.is_valid(&json!({"value":"作者", "unknown":true})));
    }
}
