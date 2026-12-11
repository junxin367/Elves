use std::collections::{BTreeSet, HashSet};
use std::path::Path;

use anyhow::Context;
use serde_json::{Value, json};

use super::api_config;
use crate::permissions;
use crate::{ApiError, HarnessAuthorization};

pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let instances = value["instances"]
        .as_object()
        .context("实例偏好缺少实例目录")?;
    for (id, preferences) in instances {
        anyhow::ensure!(
            !id.is_empty() && preferences.is_object(),
            "实例偏好身份或结构无效"
        );
        hidden_model_ids(&preferences["hiddenModelIds"])?;
    }
    Ok(())
}

pub(super) fn preferences(directory: &Path) -> Result<(Value, String), ApiError> {
    let database = crate::storage::Database::open(directory).map_err(crate::authorization_error)?;
    let stored = database
        .read(crate::storage::Domain::InstancePreferences)
        .map_err(crate::authorization_error)?;
    let revision = crate::storage::revision(stored.as_ref()).map_err(crate::authorization_error)?;
    let value = stored.unwrap_or_else(|| json!({"instances":{}}));
    if !value.is_object() || !value["instances"].is_object() {
        return Err(ApiError::new(422, "实例偏好文件格式无效，未覆盖原文件"));
    }
    Ok((value, revision))
}

/// 返回用户在「设置 → 会话实例」里已开启「禁用自动升级」的实例 ID 集合（用于 Antigravity 后台更新调度跳过）。
pub(crate) fn disabled_auto_update_instances(directory: &Path) -> HashSet<String> {
    let Ok((value, _)) = preferences(directory) else {
        return HashSet::new();
    };
    value["instances"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, entry)| entry["disableAutoUpdate"] == true)
        .map(|(id, _)| id.clone())
        .collect()
}

pub(super) fn parse_disable_auto_update_pref(value: &Value) -> Result<bool, ApiError> {
    match value {
        Value::Null => Ok(false),
        Value::Bool(disabled) => Ok(*disabled),
        _ => Err(ApiError::new(
            422,
            "禁用自动升级配置无效，请重新读取实例设置",
        )),
    }
}

pub(super) fn parse_claude_disable_auto_updater(document: &Value) -> bool {
    match &document["env"]["DISABLE_AUTOUPDATER"] {
        Value::Bool(v) => *v,
        Value::Number(n) => n.as_i64().is_some_and(|v| v != 0),
        Value::String(s) => {
            let trimmed = s.trim();
            !trimmed.is_empty()
                && !trimmed.eq_ignore_ascii_case("0")
                && !trimmed.eq_ignore_ascii_case("false")
                && !trimmed.eq_ignore_ascii_case("no")
        }
        _ => false,
    }
}

pub(super) fn hidden_model_ids(value: &Value) -> Result<Vec<String>, ApiError> {
    if value.is_null() {
        return Ok(vec![]);
    }
    // 单实例最多 512 个隐藏 ID；每项沿用原生模型字段的 200 字节上限，避免把配置全文误存为名单。
    let invalid = || ApiError::new(400, "模型隐藏名单需为不重复的模型 ID 列表，最多 512 项");
    let rows = value
        .as_array()
        .filter(|rows| rows.len() <= 512)
        .ok_or_else(invalid)?;
    let mut seen = BTreeSet::new();
    rows.iter()
        .map(|row| {
            let id = row
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 200 && !id.chars().any(char::is_control))
                .ok_or_else(invalid)?;
            if !seen.insert(id) {
                return Err(invalid());
            }
            Ok(id.to_owned())
        })
        .collect()
}

fn apply_hidden_model_visibility(catalog: &mut Value, hidden: &[String]) {
    // 用户要求所有会话实例（Codex、Claude、Antigravity）统一默认显示全部模型并允许按实例隐藏；
    // 仅在返回视图上叠加 hiddenByInstance，保留原生完整目录及能力，隐藏不能改变已有会话的执行模型。
    if let Some(rows) = catalog["data"].as_array_mut() {
        for row in rows {
            row["hiddenByInstance"] = json!(
                row["model"]
                    .as_str()
                    .is_some_and(|id| hidden.iter().any(|hidden| hidden == id))
            );
        }
    }
}

pub(crate) fn decorate_codex_model_visibility(
    directory: &Path,
    instance: &str,
    mut catalog: Value,
) -> Result<Value, ApiError> {
    let (preference, _) = preferences(directory)?;
    let hidden = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
    apply_hidden_model_visibility(&mut catalog, &hidden);
    Ok(catalog)
}

#[allow(dead_code)]
pub(crate) fn decorate_claude_model_visibility(
    directory: &Path,
    instance: &str,
    catalog: Value,
) -> Result<Value, ApiError> {
    decorate_claude_model_visibility_for_mode(directory, instance, catalog, true)
}

pub(crate) fn decorate_claude_model_visibility_for_mode(
    directory: &Path,
    instance: &str,
    mut catalog: Value,
    is_api_mode: bool,
) -> Result<Value, ApiError> {
    let (preference, _) = preferences(directory)?;
    let pref_entry = &preference["instances"][instance];
    let api_models = api_config::stored_api_models(pref_entry);
    if is_api_mode && !api_models.is_empty() {
        // 仅在 Claude 实例处于 API 模式时，按保存的自定义模型顺序与显示名装饰原生 CLI 确认的模型行；
        // 严禁改写原生 model/id（如 [1m] 后缀）或伪造原生未返回的假模型，防止发送时与原生目录精确校验失配返回 400。
        let native_rows = catalog["data"].as_array().cloned().unwrap_or_default();
        let mut used = vec![false; native_rows.len()];
        let mut merged = Vec::with_capacity(native_rows.len());
        for spec in api_models {
            let target_lower = spec.request_model.to_lowercase();
            let display_name = if spec.alias.is_empty() {
                spec.request_model.clone()
            } else {
                spec.alias.clone()
            };
            let matches_spec = |row: &Value| {
                let matches = |value: &str| {
                    let (base, _) = api_config::strip_1m_suffix(value);
                    base.to_lowercase() == target_lower
                };
                row["model"].as_str().is_some_and(matches)
                    || row["resolvedModel"].as_str().is_some_and(matches)
            };
            if let Some((idx, existing)) = native_rows
                .iter()
                .enumerate()
                .find(|(idx, row)| !used[*idx] && matches_spec(row))
            {
                used[idx] = true;
                let mut row = existing.clone();
                row["displayName"] = json!(display_name);
                if row.get("contextWindow").and_then(Value::as_u64).is_none() {
                    row["contextWindow"] = json!(spec.context_window);
                }
                // 用户要求（2026-12-06）：「显示模型」与会话模型菜单中，同一个 Elves 已保存的模型只出现一次。
                // 原生 CLI 会因 settings.json 的 `model` 与 modelPicker 的 `[1m]` 写法不一致，额外返回一条只差
                // `[1m]` 后缀的同名行；这里合并进已确定的那一行，只保留它的原生 id，被合并的 id 记入
                // `equivalentModels`，让仍以裸 id 运行的已有会话能对上这一行。发送时的精确校验使用原生目录，不受影响。
                // `default` 别名行指向 CLI 的当前默认模型，不是一个独立的 `[1m]` 变体，保持原有展示不参与合并。
                let mut equivalent = Vec::new();
                if existing["model"].as_str() != Some("default") {
                    for (other_idx, other) in native_rows.iter().enumerate() {
                        let Some(id) = other["model"].as_str() else {
                            continue;
                        };
                        let same_base =
                            api_config::strip_1m_suffix(id).0.to_lowercase() == target_lower;
                        if used[other_idx] || id == "default" || !same_base {
                            continue;
                        }
                        used[other_idx] = true;
                        equivalent.push(json!(id));
                    }
                }
                if !equivalent.is_empty() {
                    row["equivalentModels"] = json!(equivalent);
                }
                merged.push(row);
            }
        }
        for (idx, row) in native_rows.into_iter().enumerate() {
            if !used[idx] {
                merged.push(row);
            }
        }
        catalog["data"] = json!(merged);
    }
    let hidden = hidden_model_ids(&pref_entry["hiddenModelIds"])?;
    // 用户要求移除设置页「实例默认值」；仅叠加显示模型偏好，不再覆写原生默认深度。
    apply_hidden_model_visibility(&mut catalog, &hidden);
    Ok(catalog)
}

pub(crate) fn antigravity_permission_view(
    directory: &Path,
    instance: &str,
) -> Result<(String, String), ApiError> {
    let (preference, revision) = preferences(directory)?;
    let value = &preference["instances"][instance]["defaultPermissionMode"];
    let mode = match value {
        Value::Null => String::new(),
        Value::String(s)
            if s.is_empty() || permissions::ANTIGRAVITY_MODES.contains(&s.as_str()) =>
        {
            s.clone()
        }
        _ => {
            return Err(ApiError::new(
                422,
                "Antigravity 默认权限配置无效，请重新读取实例权限",
            ));
        }
    };
    Ok((mode, revision))
}

pub(crate) fn antigravity_default_permission_mode(
    directory: &Path,
    instance: &str,
) -> Result<String, ApiError> {
    let (mode, _) = antigravity_permission_view(directory, instance)?;
    Ok(if mode.is_empty() {
        "default".into()
    } else {
        mode
    })
}

pub(crate) async fn save_antigravity_permission_mode(
    directory: &Path,
    instance: &str,
    mode: &str,
    expected: &str,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let value = if mode.is_empty() {
        Value::Null
    } else {
        json!(mode)
    };
    save_preference(
        directory,
        instance,
        "defaultPermissionMode",
        &value,
        expected,
        authorization,
    )
    .await
}

/// 为 Antigravity 官方 ACP 模型目录叠加当前实例的显示名单，不修改 ACP 原始缓存或原生默认值。
pub(crate) fn decorate_antigravity_model_visibility(
    directory: &Path,
    instance: &str,
    mut catalog: Value,
) -> Result<Value, ApiError> {
    let (preference, _) = preferences(directory)?;
    let hidden = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
    apply_hidden_model_visibility(&mut catalog, &hidden);
    Ok(catalog)
}

pub(super) fn validate_hidden_model_selection(
    ids: &[String],
    previous: &[String],
    catalog: Option<&Value>,
) -> Result<(), ApiError> {
    if ids.iter().any(|id| {
        !previous.contains(id)
            && !catalog.is_some_and(|catalog| {
                catalog["data"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|row| row["model"] == id.as_str()))
            })
    }) {
        return Err(ApiError::new(
            409,
            "待隐藏模型已不在当前实例目录中，请重新读取；恢复显示不受影响",
        ));
    }
    Ok(())
}

pub(crate) fn ultra_enabled(directory: &Path, instance: &str) -> Result<bool, ApiError> {
    let (value, _) = preferences(directory)?;
    // 用户要求 Codex 默认不开放 Ultra；仅当前实例的显式开启值允许显示，不能按模型支持情况自动开启。
    match &value["instances"][instance]["ultraReasoningEnabled"] {
        Value::Null => Ok(false),
        Value::Bool(enabled) => Ok(*enabled),
        _ => Err(ApiError::new(
            422,
            "Ultra 思考深度配置无效，请重新读取实例设置",
        )),
    }
}

pub(crate) fn persistent_sides_enabled(directory: &Path, instance: &str) -> Result<bool, ApiError> {
    let (value, _) = preferences(directory)?;
    // 用户要求持久侧边默认关闭；这是按实例共享的 Harness 偏好，只影响之后新建的侧边。
    match &value["instances"][instance]["persistentSideThreads"] {
        Value::Null => Ok(false),
        Value::Bool(enabled) => Ok(*enabled),
        _ => Err(ApiError::new(422, "持久侧边配置无效，请重新读取实例设置")),
    }
}

pub(crate) fn filter_model_rows(models: &mut [Value], enabled: bool) {
    if enabled {
        return;
    }
    for model in models {
        if let Some(efforts) = model["supportedReasoningEfforts"].as_array_mut() {
            efforts.retain(|effort| effort["reasoningEffort"] != "ultra");
        }
        if model["defaultReasoningEffort"] == "ultra" {
            model["defaultReasoningEffort"] = model["supportedReasoningEfforts"]
                .as_array()
                .and_then(|efforts| efforts.last())
                .map(|effort| effort["reasoningEffort"].clone())
                .unwrap_or(Value::Null);
        }
    }
}

pub(crate) fn filter_models(value: &mut Value, enabled: bool) {
    if let Some(models) = value["data"].as_array_mut() {
        filter_model_rows(models, enabled);
    }
    value["ultraReasoningEnabled"] = json!(
        enabled
            && value["data"]
                .as_array()
                .is_some_and(|models| models.iter().any(|model| {
                    model["supportedReasoningEfforts"]
                        .as_array()
                        .is_some_and(|efforts| {
                            efforts
                                .iter()
                                .any(|effort| effort["reasoningEffort"] == "ultra")
                        })
                }))
    );
    if !enabled && value["defaultReasoningEffort"] == "ultra" {
        value["defaultReasoningEffort"] = Value::Null;
    }
}

pub(super) async fn save_preference(
    directory: &Path,
    instance: &str,
    key: &str,
    value: &Value,
    expected: &str,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let (mut document, revision) = preferences(directory)?;
    if revision != expected {
        return Err(ApiError::new(409, "实例偏好已变化，请重新读取后再保存"));
    }
    let instances = document["instances"]
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "实例偏好格式无效，未覆盖原文件"))?;
    let entry = instances.entry(instance).or_insert_with(|| json!({}));
    let entry = entry
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "实例偏好格式无效，未覆盖原文件"))?;
    if value.is_null() {
        entry.remove(key);
    } else {
        entry.insert(key.to_owned(), value.clone());
    }
    let updated_entry = Value::Object(entry.clone());
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(crate::authorization_error)?;
    permit
        .commit(|| {
            crate::storage::Database::open(directory)?.write_checked(
                crate::storage::Domain::InstancePreferences,
                document,
                Some(expected.into()),
            )
        })
        .map_err(crate::authorization_error)?;
    // 同步镜像当前激活接入方案的独立偏好（隐藏模型、上下文大小、自动压缩阈值等），方便后续多账号/API 切换零丢失。
    let _ =
        crate::account_profile::sync_active_profile_preference(directory, instance, &updated_entry);
    Ok(())
}
