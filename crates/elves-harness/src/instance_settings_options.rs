//! 用户要求把实际配置中的额外选项纳入设置；只开放固定字段，不向网页返回环境、命令或凭据。
use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::{Value, json};

use super::ApiError;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Definition {
    backend: String,
    section: String,
    id: String,
    path: Vec<String>,
    kind: String,
    group: String,
    label: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    options: Vec<Value>,
    min: Option<u64>,
    max: Option<u64>,
    feature: Option<String>,
    #[serde(default)]
    configured_only: bool,
    read_only_reason: Option<String>,
}

fn definitions() -> &'static [Definition] {
    // 原生设置说明按用户要求保持简短，保留生效范围和对已有会话的影响。
    static OPTIONS: OnceLock<Vec<Definition>> = OnceLock::new();
    OPTIONS.get_or_init(|| {
        serde_json::from_str(include_str!("instance-setting-options.json"))
            .expect("bundled instance setting definitions must be valid")
    })
}

fn definition(backend: &str, section: &str, key: &str) -> Option<&'static Definition> {
    definitions()
        .iter()
        .find(|item| item.backend == backend && matches_section(item, section) && item.id == key)
}

fn matches_section(item: &Definition, section: &str) -> bool {
    item.section == section
}

fn raw_value(document: &Value, item: &Definition) -> Value {
    // 用户要求同一功能保持同一口径；原生 fast 兼容值只展示为 priority，不改写已有文件。
    if item.id == "defaultServiceTier" && document["service_tier"] == "fast" {
        return json!("priority");
    }
    item.path
        .iter()
        .fold(document, |value, key| &value[key])
        .clone()
}

fn valid_integer_range(item: &Definition, number: u64) -> bool {
    number >= item.min.unwrap_or(1)
        && number <= item.max.unwrap_or(elves_core::MAX_SAFE_INTEGER as u64)
}

fn valid_value(item: &Definition, value: &Value) -> bool {
    value.is_null()
        || match item.kind.as_str() {
            "boolean" => value.is_boolean(),
            "integer" => value
                .as_u64()
                .is_some_and(|number| valid_integer_range(item, number)),
            "integerString" => value.as_str().is_some_and(|text| {
                !text.is_empty()
                    && text.bytes().all(|byte| byte.is_ascii_digit())
                    && text
                        .parse::<u64>()
                        .ok()
                        .is_some_and(|number| valid_integer_range(item, number))
            }),
            "enum" => item.options.iter().any(|option| option["value"] == *value),
            "text" => value.as_str().is_some_and(|text| {
                !text.trim().is_empty()
                    && text.chars().count() <= item.max.unwrap_or(20_000) as usize
                    && !text.chars().any(|character| {
                        character.is_control() && !matches!(character, '\n' | '\r' | '\t')
                    })
            }),
            _ => false,
        }
}

fn unavailable(item: &Definition, features: &Value) -> Option<String> {
    if let Some(reason) = &item.read_only_reason {
        return Some(
            if item
                .feature
                .as_ref()
                .is_some_and(|feature| features[feature]["stage"] == "removed")
            {
                format!("所选原生引擎已移除此特性。{reason}")
            } else {
                reason.clone()
            },
        );
    }
    if item.backend == "claude" && features[&item.id] != true {
        return Some(
            "所选实例的 Claude CLI 尚未确认支持此原生字段，暂不可修改；请重新读取核对。".into(),
        );
    }
    let feature = item.feature.as_ref()?;
    match features[feature]["stage"].as_str() {
        Some("stable" | "experimental" | "underDevelopment") => None,
        Some("removed") => Some("所选实例的原生引擎已移除此功能，未修改原配置。".into()),
        Some("deprecated") => Some("所选实例的原生引擎已弃用此功能，未修改原配置。".into()),
        _ => Some("无法确认所选实例是否支持此原生特性，请重新读取；未借用其他实例的能力。".into()),
    }
}

pub(super) fn validate_changes(
    backend: &str,
    section: &str,
    changes: &Value,
    features: &Value,
) -> Result<(), ApiError> {
    for (key, value) in changes.as_object().into_iter().flatten() {
        if let Some(item) = definition(backend, section, key) {
            if let Some(reason) = unavailable(item, features) {
                return Err(ApiError::new(409, reason));
            }
            if !valid_value(item, value) {
                return Err(ApiError::new(400, format!("{}的值无效", item.label)));
            }
        }
    }
    Ok(())
}

pub(super) fn apply_codex(
    document: &mut toml_edit::DocumentMut,
    section: &str,
    key: &str,
    value: &Value,
) -> Result<bool, ApiError> {
    let Some(item) = definition("codex", section, key) else {
        return Ok(false);
    };
    if item.read_only_reason.is_some() || !valid_value(item, value) {
        return Err(ApiError::new(400, "此额外配置仅供查看或值无效"));
    }
    let replacement = if value.is_null() {
        None
    } else if let Some(value) = value.as_bool() {
        Some(toml_edit::Value::from(value))
    } else if let Some(value) = value.as_i64() {
        Some(toml_edit::Value::from(value))
    } else {
        Some(toml_edit::Value::from(value.as_str().unwrap()))
    };
    let path = item.path.iter().map(String::as_str).collect::<Vec<_>>();
    super::set_toml(document.as_item_mut(), &path, replacement)?;
    Ok(true)
}

pub(super) fn claude_boolean(section: &str, key: &str, value: &Value) -> bool {
    definition("claude", section, key).is_some_and(|item| {
        item.read_only_reason.is_none() && item.kind == "boolean" && valid_value(item, value)
    })
}

pub(super) fn append_view(
    backend: &str,
    section: &str,
    document: &Value,
    values: &mut Value,
    features: &Value,
) -> Vec<Value> {
    let mut rows = Vec::new();
    for item in definitions()
        .iter()
        .filter(|item| item.backend == backend && matches_section(item, section))
    {
        let raw = raw_value(document, item);
        if item.configured_only && raw.is_null() {
            continue;
        }
        let valid = valid_value(item, &raw);
        let reason = if valid {
            unavailable(item, features)
        } else {
            Some("原配置的类型或取值无效，请在原生配置中核对；未将配置原文发送到网页。".into())
        };
        let value = if valid { raw } else { Value::Null };
        values[&item.id] = value.clone();
        let default_value = if item.backend == "codex" && item.id == "compactionPrompt" {
            // 用户指定 Codex 默认压缩提示词复用旧管理器的唯一源文件，不能在前端另存一份或改写原文。
            json!(elves_core::assets::DEFAULT_COMPACTION_PROMPT)
        } else {
            Value::Null
        };
        rows.push(json!({
            "id":item.id,"kind":item.kind,"label":item.label,"description":item.description,
            "group":item.group,"options":item.options,"min":item.min,"max":item.max,
            "readOnly":reason.is_some(),"readOnlyReason":reason,"value":value,"valueInvalid":!valid,
            "defaultValue":default_value
        }));
    }
    // 用户确认废弃「原生配置诊断」区块，不再输出 modelSettings.<model>.effortLevel 只读诊断项。
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_definition(kind: &str, min: Option<u64>, max: Option<u64>) -> Definition {
        Definition {
            backend: "codex".into(),
            section: "general".into(),
            id: "testOption".into(),
            path: vec!["testOption".into()],
            kind: kind.into(),
            group: "测试".into(),
            label: "测试项".into(),
            description: String::new(),
            options: Vec::new(),
            min,
            max,
            feature: None,
            configured_only: false,
            read_only_reason: None,
        }
    }

    #[test]
    fn valid_integer_range_and_value_enforce_bounds() {
        let max_safe = elves_core::MAX_SAFE_INTEGER as u64;
        let range_cases = [
            (None, None, 0_u64, false),
            (None, None, 1, true),
            (None, None, max_safe, true),
            (None, None, max_safe + 1, false),
            (Some(10), Some(20), 9, false),
            (Some(10), Some(20), 10, true),
            (Some(10), Some(20), 20, true),
            (Some(10), Some(20), 21, false),
        ];
        for (min, max, number, expected) in range_cases {
            let item = test_definition("integer", min, max);
            assert_eq!(
                valid_integer_range(&item, number),
                expected,
                "min={min:?} max={max:?} number={number}"
            );
        }

        let value_cases = [
            ("integer", None, None, Value::Null, true),
            ("integer", None, None, json!(0), false),
            ("integer", None, None, json!(1), true),
            ("integer", None, None, json!(max_safe), true),
            ("integer", None, None, json!(max_safe + 1), false),
            ("integer", Some(5), Some(10), json!(5), true),
            ("integer", Some(5), Some(10), json!(11), false),
            ("integer", None, None, json!("5"), false),
            ("integerString", None, None, Value::Null, true),
            ("integerString", None, None, json!(""), false),
            ("integerString", None, None, json!("0"), false),
            ("integerString", None, None, json!("1"), true),
            (
                "integerString",
                None,
                None,
                json!(max_safe.to_string()),
                true,
            ),
            (
                "integerString",
                None,
                None,
                json!((max_safe + 1).to_string()),
                false,
            ),
            ("integerString", Some(5), Some(10), json!("4"), false),
            ("integerString", Some(5), Some(10), json!("10"), true),
            ("integerString", None, None, json!("12a"), false),
            ("integerString", None, None, json!("-1"), false),
            ("integerString", None, None, json!(10), false),
        ];
        for (kind, min, max, value, expected) in value_cases {
            let item = test_definition(kind, min, max);
            assert_eq!(
                valid_value(&item, &value),
                expected,
                "kind={kind} min={min:?} max={max:?} value={value}"
            );
        }
    }
}
