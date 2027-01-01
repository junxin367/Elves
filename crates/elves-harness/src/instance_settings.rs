//! 设置按实际实例隔离；仅修改明确支持的原生键，远程专属偏好不写入原生配置。
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde_json::Value;

#[allow(unused_imports)]
use super::permissions::{self, ConfigFile};
use super::{ApiError, Device, HarnessAuthorization, WebState};

#[path = "instance_settings_api.rs"]
mod api_config;
#[path = "instance_settings_options.rs"]
mod options;
#[path = "instance_runtime.rs"]
pub(crate) mod runtime;

mod antigravity_section;
mod catalog_visibility;
mod compaction_and_context;
mod native_config;
mod settings_dispatch;

pub(super) use api_config::{api_settings, api_settings_read_value};
pub(crate) use api_config::{
    check_claude_instance_api_mode_with_policy, claude_instance_connection_mode,
    is_claude_instance_api_mode,
};

pub(super) use catalog_visibility::{
    antigravity_default_permission_mode, antigravity_permission_view,
    decorate_claude_model_visibility_for_mode, decorate_model_visibility, filter_model_rows,
    filter_models, persistent_sides_enabled, save_antigravity_permission_mode, ultra_enabled,
};
pub(crate) use catalog_visibility::{disabled_auto_update_instances, validate_storage};
// 供 `api_config` 子模块通过 `super::` 访问实例偏好读写接口。
use catalog_visibility::{preferences, save_preferences_patch};

pub(crate) use compaction_and_context::{
    AUTO_COMPACT_DEFAULT_PERCENT, compaction_model_preference, read_codex_catalog_file,
    resolve_manual_compaction_model,
};
#[cfg(test)]
pub(crate) use compaction_and_context::{CompactionModelMode, CompactionModelPreference};
pub(super) use compaction_and_context::{
    antigravity_auto_compact_override, antigravity_context_window, antigravity_context_window_map,
    apply_codex_auto_compact, apply_codex_compaction_default,
};

pub(super) use native_config::{invalidate_claude_capability_caches, native_document};
// 供 `api_config` 与 `options` 子模块通过 `super::` 复用原生配置编辑工具。
use native_config::{set_toml, toml_output};

// 保持 `instance_settings/tests.rs` 的 `use super::*;` 全量兼容，不改变任何既有测试入口。
#[cfg(test)]
use antigravity_section::parse_semver;
#[cfg(test)]
use catalog_visibility::{
    decorate_claude_model_visibility, hidden_model_ids, validate_hidden_model_selection,
};
#[cfg(test)]
use compaction_and_context::{
    antigravity_auto_compact_row, antigravity_context_window_row, claude_auto_compact_row,
    claude_context_window_row, claude_prompt_cache_ttl_row, clear_codex_static_auto_compact,
    codex_auto_compact_row, codex_context_window_row, compaction_model_row,
    parse_claude_token_count, try_save_compaction_preference, unsupported_compaction_prompt_row,
    unsupported_prompt_cache_ttl_row, validate_auto_compact_percent,
    validate_compaction_model_choice, validate_context_window,
};
#[cfg(test)]
use native_config::{
    CLAUDE_BOOLEAN_OPTIONS, decorate_claude_skill_inventory, general_view,
    updated_claude_skill_override, updated_native,
};
#[cfg(test)]
use serde_json::json;

pub(super) async fn settings_read_value(
    state: &WebState,
    device: Device,
    payload: Value,
) -> Result<Value, ApiError> {
    settings_dispatch::settings_inner(state, device, payload, true).await
}

pub(super) async fn settings(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let value = settings_dispatch::settings_inner(&state, device, payload, false).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}

#[cfg(test)]
mod tests;
