//! 会话实例的「接入方式」、Codex WebSocket / Remote Compaction V2 与本机端专属 API 设置实现。
//! 安全边界：远程网页、PWA 和 Android 禁止访问 API 设置接口，也不得收到 API Key 或显示设置入口。
use std::collections::BTreeSet;
use std::io::Read;
use std::path::Path;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::permissions::{self, ConfigFile};
use super::{
    ApiError, HarnessAuthorization, WebState, native_document, preferences, save_preferences_patch,
    set_toml, toml_output,
};
use elves_core::relay_config::{
    INSTANCE_MODEL_CATALOG_FILENAME, InstanceApiModelSpec, read_instance_model_catalog_specs,
    write_instance_model_catalog_to_home,
};

const MAX_API_NAME_CHARS: usize = 100;
const MAX_API_URL_CHARS: usize = 2048;
const MAX_API_KEY_CHARS: usize = 4096;
const MAX_API_MODELS: usize = 128;
const MAX_MODEL_ID_CHARS: usize = 200;
const MAX_MODEL_ALIAS_CHARS: usize = 120;
const MAX_CONTEXT_WINDOW: u64 = 10_000_000;
const DEFAULT_CODEX_PROVIDER_ID: &str = "elves_api";
const DEFAULT_OPENAI_API_URL: &str = "https://api.openai.com/v1";
const DEFAULT_ANTHROPIC_API_URL: &str = "https://api.anthropic.com";

/// 仅 Elves 本机桌面客户端（且非只读状态）允许读写会话实例 API 设置。
pub(super) fn desktop_api_writable(state: &WebState, device: &crate::Device) -> bool {
    state.desktop && device.key_id == crate::desktop::DEVICE_KEY_ID && !state.settings.read_only
}

/// 规范化已通过校验的 HTTP/HTTPS URL：统一小写协议头，确保 Rust 与 WSL Python 校验一致。
fn normalize_api_url(url: &str) -> Result<String, ApiError> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_API_URL_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(ApiError::new(400, "请输入有效的 API 请求地址"));
    }
    let without_hash = trimmed.trim_end_matches('#');
    let parsed_url = reqwest::Url::parse(without_hash)
        .map_err(|_| ApiError::new(400, "API 请求地址格式无效"))?;
    if !matches!(parsed_url.scheme(), "http" | "https") || parsed_url.host_str().is_none() {
        return Err(ApiError::new(400, "API 请求地址必须为 http 或 https 链接"));
    }
    // 仅将协议头归一化为小写，保留路径/查询原样供中转网关匹配。
    let scheme_len = parsed_url.scheme().len();
    let normalized = format!("{}{}", parsed_url.scheme(), &trimmed[scheme_len..]);
    Ok(normalized)
}

pub(super) fn codex_active_provider_id(document: &Value) -> Option<String> {
    document["model_provider"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

pub(super) fn codex_custom_provider_base_url(document: &Value) -> Option<String> {
    let provider_id = codex_active_provider_id(document)?;
    document["model_providers"][&provider_id]["base_url"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn read_codex_auth_json(codex_home: &Path) -> Option<Value> {
    let contents = std::fs::read_to_string(codex_home.join("auth.json")).ok()?;
    serde_json::from_str::<Value>(&contents).ok()
}

fn read_codex_auth_openai_key(codex_home: &Path) -> Option<String> {
    read_codex_auth_json(codex_home).and_then(|value| {
        value["OPENAI_API_KEY"]
            .as_str()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_owned)
    })
}

pub(super) fn codex_active_api_key(codex_home: &Path, document: &Value) -> Option<String> {
    if let Some(provider_id) = codex_active_provider_id(document)
        && let Some(token) = document["model_providers"][&provider_id]["experimental_bearer_token"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    {
        return Some(token.to_owned());
    }
    read_codex_auth_openai_key(codex_home)
}

/// 分别过滤空值后解析 Claude 原生 env 凭据，避免空 ANTHROPIC_AUTH_TOKEN 遮蔽有效的 ANTHROPIC_API_KEY。
pub(super) fn claude_env_credential(document: &Value) -> Option<(&'static str, String)> {
    let env = &document["env"];
    if let Some(token) = env["ANTHROPIC_AUTH_TOKEN"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(("auth_token", token.to_owned()));
    }
    if let Some(key) = env["ANTHROPIC_API_KEY"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(("api_key", key.to_owned()));
    }
    None
}

/// 判断 Claude 原生配置文件当前是否处于 API 接入模式（显式网关地址或任一非空 API 凭据）。
pub(crate) fn is_claude_api_mode(document: &Value) -> bool {
    let has_base_url = document["env"]["ANTHROPIC_BASE_URL"]
        .as_str()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty());
    has_base_url || claude_env_credential(document).is_some()
}

/// 按指定 `WakePolicy` 检查指定 Claude 实例是否处于 API 接入模式：
/// - `RequireRunning` 遇 `Stopped` WSL 时向上透传 `Err(ApiError(503))`，调用方可区分停机与账号登录模式；
/// - `AllowWake(_)` 用于前台显式执行提示词优化或显式保存设置，放行 9P 核验 `settings.json`。
pub(crate) fn check_claude_instance_api_mode_with_policy(
    environments: &[crate::preferences::Environment],
    instance_id: &str,
    policy: crate::wsl_gateway::WakePolicy,
) -> Result<bool, ApiError> {
    let Ok(target) = permissions::config_target(environments, instance_id) else {
        return Ok(false);
    };
    let (text, _) = match permissions::read_file_with_policy(&target.path, policy) {
        Ok(content) => content,
        Err(error) if error.status_code() == 503 => return Err(error),
        Err(_) => return Ok(false),
    };
    Ok(native_document("claude", &text)
        .ok()
        .is_some_and(|doc| is_claude_api_mode(&doc)))
}

/// 读取指定 Claude 实例原生 `settings.json` 判断其当前是否处于 API 接入模式（单源供目录、命名与提示词优化复用）。
/// 用户要求：会话命名与提示词优化对 Claude 账号登录方式（非 API 模式）禁用实例且不在下拉列表中出现。
/// OPT-046：严格经 `read_file_with_policy(..., RequireRunning)` 门控 9P 访问，Stopped WSL 零唤醒直接返回 `false`。
pub(crate) fn is_claude_instance_api_mode(
    environments: &[crate::preferences::Environment],
    instance_id: &str,
) -> bool {
    check_claude_instance_api_mode_with_policy(
        environments,
        instance_id,
        crate::wsl_gateway::WakePolicy::RequireRunning,
    )
    .unwrap_or(false)
}

/// 返回指定 Claude 实例的接入方式标记（`"api"` 或 `"account"`）。
pub(crate) fn claude_instance_connection_mode(
    environments: &[crate::preferences::Environment],
    instance_id: &str,
) -> &'static str {
    if is_claude_instance_api_mode(environments, instance_id) {
        "api"
    } else {
        "account"
    }
}

fn pref_api_display_name(pref_entry: &Value) -> String {
    pref_entry["apiDisplayName"]
        .as_str()
        .map(str::trim)
        .unwrap_or_default()
        .to_owned()
}

/// 生成「接入方式」行所需的只读展示视图；严禁返回 API Key。
/// 三端（Codex、Claude、Antigravity）统一使用 `harness.db`（`Domain::AccountProfiles`）持久化账号与版本标签：
/// - 切 API 模式时清除对应实例的账号档案；
/// - 账号模式下立即返回已持久化/已识别的数据；当 `allow_probe` 为真且数据缺失或超过 24 小时定期复核间隔时，
///   在后台异步触发对应实例的官方读取补齐（不阻塞当前设置页响应，完成后经共享设置事件原地刷新）；
/// - 用户要求（2026-12-08）：对于未登录且未接入 API 的本机已安装实例，返回 `authenticated: false` 与
///   `canLogin: true`（仅本机桌面可写），Codex（非只读适配器）与 Claude 同时返回 `canConfigureApi: true`
///   以便直接进入 API 接入页；Antigravity 严格保持 `canConfigureApi: false`。
#[allow(clippy::too_many_arguments)]
pub(super) async fn connection_view(
    state: &WebState,
    instance: &str,
    target: &ConfigFile,
    document: &Value,
    pref_entry: &Value,
    can_configure_desktop_api: bool,
    adapter_read_only: bool,
    allow_probe: bool,
    force_reprobe: bool,
    agy_cli_supports_1_5_28: bool,
) -> Value {
    match target.backend.as_str() {
        "codex" => {
            let codex_home = target.path.parent().unwrap_or(Path::new(""));
            let custom_url = codex_custom_provider_base_url(document);
            if let Some(url) = custom_url {
                if !state.settings.read_only {
                    let api_name = pref_api_display_name(pref_entry);
                    let models = api_models_to_json(&stored_api_models(pref_entry));
                    let ws_enabled = codex_websocket_view(document, adapter_read_only)["enabled"]
                        .as_bool()
                        .unwrap_or(false);
                    let (_, rc_val) = codex_remote_compaction_v2_row(document, adapter_read_only);
                    let rc_enabled = rc_val.as_bool().unwrap_or(false);
                    crate::account_profile::sync_api_mode(
                        &state.controller.state_dir,
                        instance,
                        crate::account_profile::ApiModeSyncInput {
                            backend: "codex",
                            name: api_name.clone(),
                            base_url: url.clone(),
                            auth_mode: "openai_api_key".to_owned(),
                            models,
                            extra: json!({
                                "preferWebsockets": ws_enabled,
                                "remoteCompactionV2": rc_enabled,
                            }),
                        },
                        Some(&state.controller),
                    )
                    .await;
                    return json!({
                        "mode": "api",
                        "authenticated": true,
                        "apiName": api_name,
                        "apiUrl": url,
                        "email": Value::Null,
                        "plan": Value::Null,
                        "canConfigureApi": can_configure_desktop_api && !adapter_read_only,
                        "canLogin": false
                    });
                }
                return json!({
                    "mode": "api",
                    "authenticated": true,
                    "apiName": pref_api_display_name(pref_entry),
                    "apiUrl": url,
                    "email": Value::Null,
                    "plan": Value::Null,
                    "canConfigureApi": can_configure_desktop_api && !adapter_read_only,
                    "canLogin": false
                });
            }
            if let Some((email, plan)) = crate::account_profile::codex_profile_for_settings(
                &state.controller.state_dir,
                instance,
                codex_home,
                allow_probe,
                Some(&state.controller),
            )
            .await
            {
                return json!({
                    "mode": "account",
                    "authenticated": true,
                    "apiName": "",
                    "apiUrl": "",
                    "email": email,
                    "plan": plan,
                    "canConfigureApi": false,
                    "canLogin": false,
                    "canLogout": can_configure_desktop_api && !adapter_read_only
                });
            }
            if codex_active_api_key(codex_home, document).is_some() {
                let api_name = pref_api_display_name(pref_entry);
                if !state.settings.read_only {
                    let models = api_models_to_json(&stored_api_models(pref_entry));
                    crate::account_profile::sync_api_mode(
                        &state.controller.state_dir,
                        instance,
                        crate::account_profile::ApiModeSyncInput {
                            backend: "codex",
                            name: api_name.clone(),
                            base_url: DEFAULT_OPENAI_API_URL.to_owned(),
                            auth_mode: "openai_api_key".to_owned(),
                            models,
                            extra: json!({
                                "preferWebsockets": true,
                                "remoteCompactionV2": true,
                            }),
                        },
                        Some(&state.controller),
                    )
                    .await;
                }
                return json!({
                    "mode": "api",
                    "authenticated": true,
                    "apiName": api_name,
                    "apiUrl": DEFAULT_OPENAI_API_URL,
                    "email": Value::Null,
                    "plan": Value::Null,
                    "canConfigureApi": can_configure_desktop_api && !adapter_read_only,
                    "canLogin": false
                });
            }
            json!({
                "mode": "account",
                "authenticated": false,
                "apiName": "",
                "apiUrl": "",
                "email": Value::Null,
                "plan": Value::Null,
                "canConfigureApi": can_configure_desktop_api && !adapter_read_only,
                "canLogin": can_configure_desktop_api
            })
        }
        "claude" => {
            let base_url = document["env"]["ANTHROPIC_BASE_URL"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let has_key = claude_env_credential(document).is_some();
            if let Some(url) = base_url {
                let api_name = pref_api_display_name(pref_entry);
                sync_claude_api_connection_if_writable(
                    state, target, instance, document, pref_entry, &api_name, url,
                )
                .await;
                return json!({
                    "mode": "api",
                    "authenticated": true,
                    "apiName": api_name,
                    "apiUrl": url,
                    "email": Value::Null,
                    "plan": Value::Null,
                    "canConfigureApi": can_configure_desktop_api,
                    "canLogin": false
                });
            }
            if has_key {
                let api_name = pref_api_display_name(pref_entry);
                sync_claude_api_connection_if_writable(
                    state,
                    target,
                    instance,
                    document,
                    pref_entry,
                    &api_name,
                    DEFAULT_ANTHROPIC_API_URL,
                )
                .await;
                return json!({
                    "mode": "api",
                    "authenticated": true,
                    "apiName": api_name,
                    "apiUrl": DEFAULT_ANTHROPIC_API_URL,
                    "email": Value::Null,
                    "plan": Value::Null,
                    "canConfigureApi": can_configure_desktop_api,
                    "canLogin": false
                });
            }
            let (email, plan) = match target.claude_config.as_ref() {
                Some(config) => {
                    state
                        .controller
                        .engines
                        .claude()
                        .account_profile_for_settings_with_options(
                            config,
                            allow_probe,
                            force_reprobe,
                        )
                        .await
                }
                None => (None, None),
            };
            let authenticated = email.is_some() || plan.is_some();
            json!({
                "mode": "account",
                "authenticated": authenticated,
                "apiName": "",
                "apiUrl": "",
                "email": email,
                "plan": plan,
                "canConfigureApi": !authenticated && can_configure_desktop_api,
                "canLogin": !authenticated && can_configure_desktop_api,
                "canLogout": authenticated && can_configure_desktop_api
            })
        }
        "antigravity" => {
            // 用户明确要求：Antigravity 不支持 API 模式接入与设置，仅 Codex 与 Claude 支持 API 模式；
            // 此处固定按账号模式返回且禁用 API 配置入口，未登录时仅开放本机桌面终端登录入口。
            let (email, plan) = match target.antigravity_config.as_ref() {
                Some(config) => {
                    state
                        .controller
                        .engines
                        .antigravity()
                        .account_profile_for_settings_with_options(
                            config,
                            allow_probe,
                            force_reprobe,
                        )
                        .await
                }
                None => (None, None),
            };
            let authenticated = email.is_some() || plan.is_some();
            let email_probing = authenticated
                && email.is_none()
                && state
                    .controller
                    .engines
                    .antigravity()
                    .is_email_probing(instance)
                    .await;
            json!({
                "mode": "account",
                "authenticated": authenticated,
                "apiName": "",
                "apiUrl": "",
                "email": email,
                "plan": plan,
                "emailProbing": email_probing,
                "canConfigureApi": false,
                "canLogin": !authenticated && can_configure_desktop_api,
                "canLogout": authenticated && can_configure_desktop_api && agy_cli_supports_1_5_28
            })
        }
        _ => json!({
            "mode": "account",
            "authenticated": false,
            "apiName": "",
            "apiUrl": "",
            "email": Value::Null,
            "plan": Value::Null,
            "canConfigureApi": false,
            "canLogin": false
        }),
    }
}

/// 生成 Codex「缓存与压缩」卡片第 6 项 `Remote Compaction V2` 的配置行与取值。
/// 用户要求：开启时将当前自定义 provider 的 `name` 写为 `"OpenAI"`，启用 Codex 远程压缩 V2。
pub(super) fn codex_remote_compaction_v2_row(
    document: &Value,
    adapter_read_only: bool,
) -> (Value, Value) {
    let provider_id = codex_active_provider_id(document);
    let custom_provider = provider_id
        .as_deref()
        .filter(|id| !id.eq_ignore_ascii_case("openai"))
        .filter(|id| document["model_providers"][*id].is_object());
    let (enabled, read_only, read_only_reason, description) = if let Some(id) = custom_provider {
        let name = document["model_providers"][id]["name"]
            .as_str()
            .unwrap_or_default();
        (
            name == "OpenAI",
            adapter_read_only,
            adapter_read_only.then_some(
                "该 Codex 实例的独立执行适配器尚未接入，Remote Compaction V2 仅供查看。",
            ),
            "开启时将 provider name 写为 OpenAI，启用 Codex 远程压缩 V2。",
        )
    } else {
        (
            true,
            true,
            Some("官方 OpenAI 接入默认使用远程压缩 V2，无需改写自定义 provider 名称。"),
            "官方 OpenAI 接入默认启用 Remote Compaction V2。",
        )
    };
    let row = json!({
        "id": "remoteCompactionV2",
        "kind": "boolean",
        "label": "Remote Compaction V2",
        "group": "缓存与压缩",
        "description": description,
        "value": enabled,
        "readOnly": read_only,
        "readOnlyReason": read_only_reason,
        "valueInvalid": false,
        "options": []
    });
    (json!(enabled), row)
}

/// 写入 Codex 自定义 provider 的 `name` 字段以启停 Remote Compaction V2，保留原文件注释与无关键。
pub(super) fn apply_codex_remote_compaction_v2(
    text: &str,
    enabled: bool,
) -> Result<String, ApiError> {
    let document_json = native_document("codex", text)?;
    let Some(provider_id) = codex_active_provider_id(&document_json)
        .filter(|id| !id.eq_ignore_ascii_case("openai"))
        .filter(|id| document_json["model_providers"][id].is_object())
    else {
        return Err(ApiError::new(
            409,
            "当前为官方 OpenAI 接入或未配置自定义 model_provider，无需修改 Remote Compaction V2",
        ));
    };
    let target_name = if enabled {
        "OpenAI".to_owned()
    } else if provider_id == "OpenAI" {
        "custom-openai".to_owned()
    } else {
        provider_id.clone()
    };
    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
    set_toml(
        document.as_item_mut(),
        &["model_providers", &provider_id, "name"],
        Some(toml_edit::Value::from(target_name)),
    )?;
    Ok(toml_output(text, &document))
}

/// 生成 Codex「连接与模型推理」首项 `WebSocket` 的纯开关视图。
/// 用户要求彻底简化 WebSocket 设置：直接读写 Codex 原生 `supports_websockets`，不做上游探测也不限制本地代理。
pub(super) fn codex_websocket_view(document: &Value, adapter_read_only: bool) -> Value {
    let Some(provider_id) = codex_active_provider_id(document)
        .filter(|id| !id.eq_ignore_ascii_case("openai"))
        .filter(|id| document["model_providers"][id].is_object())
    else {
        return json!({
            "state": "official",
            "enabled": true,
            "canToggle": false,
            "message": "官方 OpenAI 接入由 Codex 原生自动管理 WebSocket。"
        });
    };
    let supports_ws = document["model_providers"][&provider_id]["supports_websockets"]
        .as_bool()
        .unwrap_or(false);
    let message = if adapter_read_only {
        "该 Codex 实例的独立执行适配器尚未接入，WebSocket 仅供查看。"
    } else {
        ""
    };
    json!({
        "state": "custom",
        "enabled": supports_ws,
        "canToggle": !adapter_read_only,
        "message": message
    })
}

/// 写入 Codex 自定义 provider 的 `supports_websockets`，不探测上游、保留原文件注释与无关键。
pub(super) fn apply_codex_websocket_enabled(text: &str, enabled: bool) -> Result<String, ApiError> {
    let document_json = native_document("codex", text)?;
    let Some(provider_id) = codex_active_provider_id(&document_json)
        .filter(|id| !id.eq_ignore_ascii_case("openai"))
        .filter(|id| document_json["model_providers"][id].is_object())
    else {
        return Err(ApiError::new(
            409,
            "当前为官方 OpenAI 接入或未配置自定义 model_provider，不支持手动切换 WebSocket",
        ));
    };
    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
    set_toml(
        document.as_item_mut(),
        &["model_providers", &provider_id, "supports_websockets"],
        Some(toml_edit::Value::from(enabled)),
    )?;
    Ok(toml_output(text, &document))
}

async fn sync_claude_api_connection_if_writable(
    state: &WebState,
    target: &ConfigFile,
    instance: &str,
    document: &Value,
    pref_entry: &Value,
    api_name: &str,
    api_url: &str,
) {
    if state.settings.read_only {
        return;
    }
    state
        .controller
        .engines
        .claude()
        .deactivate_for_api_mode(instance, target.claude_config.as_ref())
        .await;
    let (_, _, auth_mode, mappings) = read_claude_api_state(document, pref_entry);
    let models = api_models_to_json(&stored_api_models(pref_entry));
    crate::account_profile::sync_api_mode(
        &state.controller.state_dir,
        instance,
        crate::account_profile::ApiModeSyncInput {
            backend: "claude",
            name: api_name.to_owned(),
            base_url: api_url.to_owned(),
            auth_mode,
            models,
            extra: json!({
                "mappings": claude_mappings_to_json(&mappings),
                "claudeMappingMeta": pref_entry.get("claudeMappingMeta").cloned().unwrap_or(Value::Null),
            }),
        },
        None,
    )
    .await;
}

pub(super) fn parse_api_models_from_value(
    value: &Value,
) -> Result<Vec<InstanceApiModelSpec>, ApiError> {
    let rows = value
        .as_array()
        .filter(|rows| !rows.is_empty() && rows.len() <= MAX_API_MODELS)
        .ok_or_else(|| ApiError::new(400, "模型列表至少需要 1 项，且最多 128 项"))?;
    let mut specs = Vec::with_capacity(rows.len());
    let mut seen = BTreeSet::new();
    for (index, row) in rows.iter().enumerate() {
        let request = row["request"]
            .as_str()
            .map(str::trim)
            .filter(|text| {
                !text.is_empty()
                    && text.chars().count() <= MAX_MODEL_ID_CHARS
                    && !text.chars().any(char::is_control)
            })
            .ok_or_else(|| {
                ApiError::new(
                    400,
                    format!("第 {} 行实际请求模型不能为空或包含非法字符", index + 1),
                )
            })?;
        if !seen.insert(request.to_lowercase()) {
            return Err(ApiError::new(
                400,
                format!("实际请求模型 {request} 重复，请保留唯一项"),
            ));
        }
        let alias = row["alias"].as_str().map(str::trim).unwrap_or_default();
        if alias.chars().count() > MAX_MODEL_ALIAS_CHARS || alias.chars().any(char::is_control) {
            return Err(ApiError::new(
                400,
                format!("第 {} 行菜单显示名过长或包含非法字符", index + 1),
            ));
        }
        let context = row["context"]
            .as_u64()
            .or_else(|| {
                row["context"]
                    .as_str()
                    .and_then(|s| s.trim().parse::<u64>().ok())
            })
            .filter(|value| (1..=MAX_CONTEXT_WINDOW).contains(value))
            .ok_or_else(|| {
                ApiError::new(
                    400,
                    format!(
                        "第 {} 行上下文窗口必须为 1～{MAX_CONTEXT_WINDOW} 的正整数",
                        index + 1
                    ),
                )
            })?;
        specs.push(InstanceApiModelSpec {
            request_model: request.to_owned(),
            alias: alias.to_owned(),
            context_window: context,
        });
    }
    Ok(specs)
}

pub(super) fn stored_api_models(pref_entry: &Value) -> Vec<InstanceApiModelSpec> {
    pref_entry["apiModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let request = row["request"].as_str()?.trim();
            if request.is_empty() {
                return None;
            }
            let alias = row["alias"].as_str().map(str::trim).unwrap_or_default();
            let context = row["context"]
                .as_u64()
                .filter(|value| *value > 0)
                .or_else(|| elves_core::model_capabilities::known_model_context_window(request))
                .unwrap_or(1_000_000);
            Some(InstanceApiModelSpec {
                request_model: request.to_owned(),
                alias: alias.to_owned(),
                context_window: context,
            })
        })
        .collect()
}

fn api_models_to_json(models: &[InstanceApiModelSpec]) -> Value {
    json!(
        models
            .iter()
            .map(|spec| json!({
                "request": spec.request_model,
                "alias": spec.alias,
                "context": spec.context_window
            }))
            .collect::<Vec<_>>()
    )
}

const CLAUDE_FIXED_ROLES: [(&str, &str, &str); 4] = [
    (
        "sonnet",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
    ),
    (
        "opus",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
    ),
    (
        "fable",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
    ),
    (
        "haiku",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
    ),
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ClaudeMappingRow {
    pub role: String,
    pub alias: String,
    pub request: String,
    pub supports_1m: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ClaudeApiConfigPayload {
    pub url: String,
    pub key: String,
    pub auth_mode: String,
    pub mappings: Vec<ClaudeMappingRow>,
}

/// 拆分模型 ID 末尾的 `[1m]` 扩展上下文后缀，避免重复拼接 `[1m]`。
pub(super) fn strip_1m_suffix(raw: &str) -> (&str, bool) {
    let trimmed = raw.trim();
    if trimmed.len() >= 4 && trimmed.as_bytes()[trimmed.len() - 4..].eq_ignore_ascii_case(b"[1m]") {
        (trimmed[..trimmed.len() - 4].trim(), true)
    } else {
        (trimmed, false)
    }
}

fn format_claude_model_with_1m(base: &str, supports_1m: bool) -> String {
    if supports_1m {
        format!("{base}[1m]")
    } else {
        base.to_owned()
    }
}

fn validate_api_url_and_key(payload: &Value) -> Result<(String, String), ApiError> {
    let url = normalize_api_url(payload["url"].as_str().unwrap_or_default())?;
    let key = payload["key"].as_str().map(str::trim).unwrap_or_default();
    if key.is_empty()
        || key.chars().count() > MAX_API_KEY_CHARS
        || key.chars().any(char::is_control)
    {
        return Err(ApiError::new(400, "请输入有效的 API Key"));
    }
    Ok((url, key.to_owned()))
}

fn validate_claude_auth_mode(payload: &Value) -> Result<String, ApiError> {
    match payload["authMode"].as_str().unwrap_or("auth_token") {
        "auth_token" => Ok("auth_token".to_owned()),
        "api_key" => Ok("api_key".to_owned()),
        _ => Err(ApiError::new(
            400,
            "Claude 鉴权方式仅支持 auth_token 或 api_key",
        )),
    }
}

fn validate_common_api_fields(payload: &Value) -> Result<(String, String, String), ApiError> {
    let name = payload["name"].as_str().map(str::trim).unwrap_or_default();
    if name.chars().count() > MAX_API_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(ApiError::new(400, "名称最多 100 个字符且不能包含控制字符"));
    }
    let (url, key) = validate_api_url_and_key(payload)?;
    Ok((name.to_owned(), url, key))
}

fn validate_api_payload(
    payload: &Value,
) -> Result<(String, String, String, Vec<InstanceApiModelSpec>), ApiError> {
    let (name, url, key) = validate_common_api_fields(payload)?;
    let models = parse_api_models_from_value(&payload["models"])?;
    Ok((name, url, key, models))
}

/// 校验 Claude 单表合并「模型映射」提交载荷：
/// 用户要求前 4 行固定为 Sonnet / Opus / Fable / Haiku 原生角色槽位，第 5 行起为可增删自定义行，
/// 留空档位自动沿用 Sonnet（或首个已填档），全表合并去重写入原生 `modelPicker` 与 `availableModels`。
fn validate_claude_api_payload(
    payload: &Value,
) -> Result<(String, ClaudeApiConfigPayload), ApiError> {
    let (name, url, key) = validate_common_api_fields(payload)?;
    let auth_mode = validate_claude_auth_mode(payload)?;
    let rows = payload["mappings"]
        .as_array()
        .filter(|rows| rows.len() >= CLAUDE_FIXED_ROLES.len() && rows.len() <= MAX_API_MODELS)
        .ok_or_else(|| {
            ApiError::new(
                400,
                format!("Claude 模型映射需包含 4 档固定角色，且总行数不超过 {MAX_API_MODELS}"),
            )
        })?;
    let mut mappings = Vec::with_capacity(rows.len());
    let mut custom_seen = BTreeSet::new();
    for (index, row) in rows.iter().enumerate() {
        let role = row["role"].as_str().map(str::trim).unwrap_or_default();
        if index < CLAUDE_FIXED_ROLES.len() {
            if role != CLAUDE_FIXED_ROLES[index].0 {
                return Err(ApiError::new(
                    400,
                    "前 4 行角色必须依次为 Sonnet、Opus、Fable、Haiku",
                ));
            }
        } else if role != "custom" {
            return Err(ApiError::new(400, "第 5 行起的角色必须为 custom"));
        }
        let raw_request = row["request"].as_str().map(str::trim).unwrap_or_default();
        let (base, had_1m) = strip_1m_suffix(raw_request);
        if base.chars().count() > MAX_MODEL_ID_CHARS || raw_request.chars().any(char::is_control) {
            return Err(ApiError::new(
                400,
                format!("第 {} 行实际请求模型过长或包含非法字符", index + 1),
            ));
        }
        if role == "custom" {
            if base.is_empty() {
                return Err(ApiError::new(
                    400,
                    format!("第 {} 行（自定义）的实际请求模型不能为空", index + 1),
                ));
            }
            if !custom_seen.insert(base.to_lowercase()) {
                return Err(ApiError::new(
                    400,
                    format!("自定义模型 {base} 重复，请保留唯一项"),
                ));
            }
        }
        let alias = row["alias"].as_str().map(str::trim).unwrap_or_default();
        if alias.chars().count() > MAX_MODEL_ALIAS_CHARS || alias.chars().any(char::is_control) {
            return Err(ApiError::new(
                400,
                format!("第 {} 行菜单显示名过长或包含非法字符", index + 1),
            ));
        }
        let supports_1m = row["supports1m"].as_bool().unwrap_or(false) || had_1m;
        mappings.push(ClaudeMappingRow {
            role: role.to_owned(),
            alias: alias.to_owned(),
            request: base.to_owned(),
            supports_1m,
        });
    }
    if !mappings.iter().any(|row| !row.request.is_empty()) {
        return Err(ApiError::new(400, "请至少为一个模型角色填写实际请求模型"));
    }
    Ok((
        name,
        ClaudeApiConfigPayload {
            url,
            key,
            auth_mode,
            mappings,
        },
    ))
}

/// 将 Claude 单表映射解析为实际落盘结构：4 档生效 env、去重保序的 modelPicker / availableModels、Elves 偏好模型表及继承元数据。
pub(super) fn resolve_claude_api_plan(
    config: &ClaudeApiConfigPayload,
) -> Result<(Value, Vec<InstanceApiModelSpec>, Value), ApiError> {
    let fallback = config
        .mappings
        .iter()
        .find(|row| row.role == "sonnet" && !row.request.is_empty())
        .or_else(|| {
            config
                .mappings
                .iter()
                .take(CLAUDE_FIXED_ROLES.len())
                .find(|row| !row.request.is_empty())
        })
        .or_else(|| config.mappings.iter().find(|row| !row.request.is_empty()))
        .ok_or_else(|| ApiError::new(400, "请至少为一个模型角色填写实际请求模型"))?;

    let mut roles = serde_json::Map::new();
    let mut inherited_roles = serde_json::Map::new();
    for (idx, (role_id, _, _)) in CLAUDE_FIXED_ROLES.iter().enumerate() {
        let row = &config.mappings[idx];
        let inherited = row.request.is_empty();
        let (req, alias, supports_1m) = if !inherited {
            (&row.request, &row.alias, row.supports_1m)
        } else {
            (&fallback.request, &fallback.alias, fallback.supports_1m)
        };
        let formatted_model = format_claude_model_with_1m(req, supports_1m);
        if inherited {
            inherited_roles.insert((*role_id).to_owned(), json!(formatted_model));
        }
        roles.insert(
            (*role_id).to_owned(),
            json!({
                "model": formatted_model,
                "name": alias,
            }),
        );
    }

    let mut seen = BTreeSet::new();
    let mut picker_options = Vec::new();
    let mut available_models = Vec::new();
    let mut pref_specs = Vec::new();

    for row in &config.mappings {
        let (req, alias, supports_1m) = if !row.request.is_empty() {
            (&row.request, &row.alias, row.supports_1m)
        } else if row.role != "custom" {
            (&fallback.request, &fallback.alias, fallback.supports_1m)
        } else {
            continue;
        };
        if !seen.insert(req.to_lowercase()) {
            continue;
        }
        let mut option = json!({
            "model": format_claude_model_with_1m(req, supports_1m),
        });
        if !alias.is_empty() {
            option["label"] = json!(alias);
        }
        picker_options.push(option);
        available_models.push(json!(req));
        let context_window = if supports_1m {
            1_000_000
        } else {
            elves_core::model_capabilities::known_model_context_window(req).unwrap_or(200_000)
        };
        pref_specs.push(InstanceApiModelSpec {
            request_model: req.clone(),
            alias: alias.clone(),
            context_window,
        });
    }

    // 用户要求（2026-12-06）：「显示模型」列表中同一模型只出现一次。回退模型会写入原生 `model` / `ANTHROPIC_MODEL`，
    // 必须与 modelPicker 里该模型的精确 id（含 `[1m]` 后缀）完全一致；写成裸 id 会让 Claude CLI 因 `model`
    // 不在 picker 选项内而额外追加一条同一模型的 Custom 行。
    let fallback_model = picker_options
        .iter()
        .filter_map(|option| option["model"].as_str())
        .find(|exact| {
            strip_1m_suffix(exact)
                .0
                .eq_ignore_ascii_case(&fallback.request)
        })
        .map(str::to_owned)
        .unwrap_or_else(|| format_claude_model_with_1m(&fallback.request, fallback.supports_1m));
    let change_payload = json!({
        "url": config.url,
        "key": config.key,
        "authMode": config.auth_mode,
        "roles": roles,
        "pickerOptions": picker_options,
        "availableModels": available_models,
        "fallbackModel": fallback_model,
    });
    let mapping_meta = if inherited_roles.is_empty() {
        Value::Null
    } else {
        json!({ "inheritedRoles": inherited_roles })
    };
    Ok((change_payload, pref_specs, mapping_meta))
}

pub(super) fn read_claude_api_state(
    document: &Value,
    pref_entry: &Value,
) -> (String, String, String, Vec<ClaudeMappingRow>) {
    let env = &document["env"];
    let raw_url = env["ANTHROPIC_BASE_URL"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let (auth_mode, key) = match claude_env_credential(document) {
        Some((mode, secret)) => (mode.to_owned(), secret),
        None => ("auth_token".to_owned(), String::new()),
    };
    // 仅配置凭据未显式填写地址时，编辑页回填与主页一致的官方默认地址，避免仅改名称时被迫重填地址。
    let url = match raw_url {
        Some(value) => value.to_owned(),
        None if !key.is_empty() => DEFAULT_ANTHROPIC_API_URL.to_owned(),
        None => String::new(),
    };

    let picker_options = document["modelPicker"]["options"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let available_models = document["availableModels"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let pref_models = stored_api_models(pref_entry);
    let inherited_meta = &pref_entry["claudeMappingMeta"]["inheritedRoles"];

    let find_picker_meta = |base: &str| -> (Option<String>, bool) {
        let lowered = base.to_lowercase();
        picker_options
            .iter()
            .find_map(|opt| {
                let raw = opt["model"].as_str()?;
                let (opt_base, opt_1m) = strip_1m_suffix(raw);
                if opt_base.to_lowercase() == lowered {
                    let label = opt["label"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    Some((label, opt_1m))
                } else {
                    None
                }
            })
            .unwrap_or((None, false))
    };
    let find_pref_alias = |base: &str| -> Option<String> {
        let lowered = base.to_lowercase();
        pref_models
            .iter()
            .find(|spec| spec.request_model.to_lowercase() == lowered)
            .and_then(|spec| (!spec.alias.is_empty()).then(|| spec.alias.clone()))
    };

    let mut rows = Vec::new();
    let mut role_bases = BTreeSet::new();
    for (role_id, model_env, name_env) in CLAUDE_FIXED_ROLES {
        let raw = env[model_env].as_str().map(str::trim).unwrap_or_default();
        // 若该固定角色上次保存时处于留空跟随状态，且原生 env 仍与当时自动展开的值一致，则还原为空白以保持跟随语义。
        let still_inherited = !raw.is_empty()
            && inherited_meta[role_id]
                .as_str()
                .is_some_and(|recorded| recorded.trim().eq_ignore_ascii_case(raw));
        if still_inherited {
            let (base, _) = strip_1m_suffix(raw);
            if !base.is_empty() {
                role_bases.insert(base.to_lowercase());
            }
            rows.push(ClaudeMappingRow {
                role: role_id.to_owned(),
                alias: String::new(),
                request: String::new(),
                supports_1m: false,
            });
            continue;
        }
        let (base, env_1m) = strip_1m_suffix(raw);
        let env_name = env[name_env]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let (alias, supports_1m) = if base.is_empty() {
            (env_name.unwrap_or_default(), false)
        } else {
            role_bases.insert(base.to_lowercase());
            let (picker_label, picker_1m) = find_picker_meta(base);
            let pref_alias = find_pref_alias(base);
            let alias = env_name.or(picker_label).or(pref_alias).unwrap_or_default();
            // supports1m 仅以原生 env 或 modelPicker 显式 [1m] 后缀为准，不再从模型默认窗口大小反推以免取消 1M 后被自动勾回。
            (alias, env_1m || picker_1m)
        };
        rows.push(ClaudeMappingRow {
            role: role_id.to_owned(),
            alias,
            request: base.to_owned(),
            supports_1m,
        });
    }

    let mut custom_seen = BTreeSet::new();
    if !picker_options.is_empty() {
        for opt in &picker_options {
            let Some(raw) = opt["model"].as_str() else {
                continue;
            };
            let (base, opt_1m) = strip_1m_suffix(raw);
            if base.is_empty() {
                continue;
            }
            let lowered = base.to_lowercase();
            if role_bases.contains(&lowered) || !custom_seen.insert(lowered) {
                continue;
            }
            let pref_alias = find_pref_alias(base);
            let alias = opt["label"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or(pref_alias)
                .unwrap_or_default();
            rows.push(ClaudeMappingRow {
                role: "custom".to_owned(),
                alias,
                request: base.to_owned(),
                supports_1m: opt_1m,
            });
        }
    }
    // 合并原生 availableModels 中尚未出现在固定角色或 modelPicker 的项，避免仅轮换 Key 时静默删除原有白名单项。
    for entry in &available_models {
        let Some(raw) = entry.as_str() else {
            continue;
        };
        let (base, opt_1m) = strip_1m_suffix(raw);
        if base.is_empty() {
            continue;
        }
        let lowered = base.to_lowercase();
        if role_bases.contains(&lowered) || !custom_seen.insert(lowered) {
            continue;
        }
        let alias = find_pref_alias(base).unwrap_or_default();
        rows.push(ClaudeMappingRow {
            role: "custom".to_owned(),
            alias,
            request: base.to_owned(),
            supports_1m: opt_1m,
        });
    }
    if picker_options.is_empty() && available_models.is_empty() {
        // 兼容旧配置：尚未写入原生 modelPicker / availableModels 时，回填 Elves 偏好中未归属前 4 档的自定义模型。
        for spec in &pref_models {
            let (base, spec_1m) = strip_1m_suffix(&spec.request_model);
            if base.is_empty() {
                continue;
            }
            let lowered = base.to_lowercase();
            if role_bases.contains(&lowered) || !custom_seen.insert(lowered) {
                continue;
            }
            rows.push(ClaudeMappingRow {
                role: "custom".to_owned(),
                alias: spec.alias.clone(),
                request: base.to_owned(),
                supports_1m: spec_1m,
            });
        }
    }

    (url, key, auth_mode, rows)
}

fn claude_mappings_to_json(rows: &[ClaudeMappingRow]) -> Value {
    json!(
        rows.iter()
            .map(|row| json!({
                "role": row.role,
                "alias": row.alias,
                "request": row.request,
                "supports1m": row.supports_1m,
            }))
            .collect::<Vec<_>>()
    )
}

/// 校验并构造新的 Codex auth.json 字节；仅文件不存在或纯空白时初始化空对象，损坏文件拒绝覆写。
pub(super) fn prepare_codex_auth_api_key_bytes(
    codex_home: &Path,
    api_key: &str,
) -> Result<Vec<u8>, ApiError> {
    let auth_path = codex_home.join("auth.json");
    let mut root = match std::fs::read(&auth_path) {
        Ok(raw) => {
            let text = std::str::from_utf8(&raw)
                .map_err(|_| ApiError::new(422, "Codex auth.json 编码无效，未覆盖原文件"))?;
            let trimmed = text.trim_start_matches('\u{feff}').trim();
            if trimmed.is_empty() {
                serde_json::Map::new()
            } else {
                let parsed: Value = serde_json::from_str(trimmed)
                    .map_err(|_| ApiError::new(422, "Codex auth.json 格式无效，未覆盖原文件"))?;
                parsed.as_object().cloned().ok_or_else(|| {
                    ApiError::new(422, "Codex auth.json 必须为 JSON 对象，未覆盖原文件")
                })?
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
        Err(_) => {
            return Err(ApiError::new(
                500,
                "读取 Codex auth.json 失败，未覆盖原文件",
            ));
        }
    };
    root.insert("OPENAI_API_KEY".to_owned(), json!(api_key));
    if root
        .get("auth_mode")
        .and_then(Value::as_str)
        .is_some_and(|mode| mode.eq_ignore_ascii_case("chatgpt"))
    {
        root.insert("auth_mode".to_owned(), json!("apikey"));
    }
    serde_json::to_vec_pretty(&Value::Object(root))
        .map_err(|_| ApiError::new(500, "序列化 Codex auth.json 失败"))
}

fn build_codex_api_config_text(
    text: &str,
    name: &str,
    url: &str,
    models: &[InstanceApiModelSpec],
) -> Result<(String, bool), ApiError> {
    let current = native_document("codex", text)?;
    let provider_id = codex_active_provider_id(&current)
        .filter(|id| !id.eq_ignore_ascii_case("openai"))
        .unwrap_or_else(|| DEFAULT_CODEX_PROVIDER_ID.to_owned());
    let existing_name = current["model_providers"][&provider_id]["name"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let prefer_websockets = current["model_providers"][&provider_id]["supports_websockets"]
        .as_bool()
        .unwrap_or(false);

    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
    set_toml(
        document.as_item_mut(),
        &["model_provider"],
        Some(toml_edit::Value::from(provider_id.as_str())),
    )?;
    // 保留用户已设置的 provider name（例如为 Remote Compaction V2 写入的 "OpenAI"）。
    if existing_name.is_none() {
        let provider_name = if name.is_empty() {
            provider_id.as_str()
        } else {
            name
        };
        set_toml(
            document.as_item_mut(),
            &["model_providers", &provider_id, "name"],
            Some(toml_edit::Value::from(provider_name)),
        )?;
    }
    set_toml(
        document.as_item_mut(),
        &["model_providers", &provider_id, "base_url"],
        Some(toml_edit::Value::from(url)),
    )?;
    set_toml(
        document.as_item_mut(),
        &["model_providers", &provider_id, "wire_api"],
        Some(toml_edit::Value::from("responses")),
    )?;
    set_toml(
        document.as_item_mut(),
        &["model_providers", &provider_id, "requires_openai_auth"],
        Some(toml_edit::Value::from(true)),
    )?;
    // 统一使用 auth.json 的 OPENAI_API_KEY，清理旧 experimental_bearer_token 避免凭据冲突。
    set_toml(
        document.as_item_mut(),
        &["model_providers", &provider_id, "experimental_bearer_token"],
        None,
    )?;
    let active_model = current["model"].as_str().map(str::trim).unwrap_or_default();
    if active_model.is_empty()
        || !models
            .iter()
            .any(|spec| spec.request_model.to_lowercase() == active_model.to_lowercase())
    {
        set_toml(
            document.as_item_mut(),
            &["model"],
            Some(toml_edit::Value::from(models[0].request_model.as_str())),
        )?;
    }
    set_toml(
        document.as_item_mut(),
        &["model_catalog_json"],
        Some(toml_edit::Value::from(INSTANCE_MODEL_CATALOG_FILENAME)),
    )?;
    Ok((toml_output(text, &document), prefer_websockets))
}

pub(super) fn update_claude_api_config_text(
    text: &str,
    change_payload: &Value,
) -> Result<String, ApiError> {
    let mut document = native_document("claude", text)?;
    let root = document
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "Claude 配置格式无效，未覆盖原文件"))?;
    let url = change_payload["url"].as_str().unwrap_or_default().trim();
    let key = change_payload["key"].as_str().unwrap_or_default().trim();
    let auth_mode = change_payload["authMode"].as_str().unwrap_or("auth_token");
    let available: Vec<String> = change_payload["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let fallback_model = change_payload["fallbackModel"]
        .as_str()
        .unwrap_or_default()
        .trim();
    let in_available = |candidate: &str| {
        let (base, _) = strip_1m_suffix(candidate);
        let lowered = base.to_lowercase();
        !base.is_empty() && available.iter().any(|item| item.to_lowercase() == lowered)
    };
    // 基础模型名（小写）到 modelPicker 精确 id 的映射；用于把已有默认模型对齐成 picker 的写法。
    let picker_exact: std::collections::BTreeMap<String, String> = change_payload["pickerOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|option| option["model"].as_str())
        .map(|raw| (strip_1m_suffix(raw).0.to_lowercase(), raw.trim().to_owned()))
        .collect();
    // 返回应改写成的新值；None 表示保持原值。
    // 1. 不在新白名单内：改为有效兜底模型，避免启动被 availableModels 拒绝；
    // 2. 仍在白名单内，但与 picker 里同一模型的 `[1m]` 写法不一致：对齐到 picker 精确 id，
    //    否则 CLI 会把裸 id 当作额外的 Custom 模型，「显示模型」里出现两条同一个模型。
    let reconcile_default = |existing: &str| -> Option<String> {
        if !in_available(existing) {
            return (!fallback_model.is_empty()).then(|| fallback_model.to_owned());
        }
        let lowered = strip_1m_suffix(existing).0.to_lowercase();
        picker_exact
            .get(&lowered)
            .filter(|exact| exact.as_str() != existing.trim())
            .cloned()
    };

    let env = root
        .entry("env")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件"))?;
    env.insert("ANTHROPIC_BASE_URL".to_owned(), json!(url));
    if auth_mode == "api_key" {
        env.insert("ANTHROPIC_API_KEY".to_owned(), json!(key));
        env.remove("ANTHROPIC_AUTH_TOKEN");
    } else {
        env.insert("ANTHROPIC_AUTH_TOKEN".to_owned(), json!(key));
        env.remove("ANTHROPIC_API_KEY");
    }
    // 清理已弃用的旧小型快速模型键，统一由 ANTHROPIC_DEFAULT_HAIKU_MODEL 接管后台与子 agent。
    env.remove("ANTHROPIC_SMALL_FAST_MODEL");

    if let Some(roles) = change_payload["roles"].as_object() {
        for (role_id, model_env, name_env) in CLAUDE_FIXED_ROLES {
            if let Some(role_entry) = roles.get(role_id).and_then(Value::as_object) {
                if let Some(model) = role_entry
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    env.insert(model_env.to_owned(), json!(model));
                }
                if let Some(display_name) = role_entry
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    env.insert(name_env.to_owned(), json!(display_name));
                } else {
                    env.remove(name_env);
                }
            }
        }
    }
    // 已有默认模型 env：不在新白名单内则换成兜底模型，与 picker 写法不一致则对齐（见 reconcile_default）。
    for legacy_key in ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_MODEL"] {
        if let Some(next) = env
            .get(legacy_key)
            .and_then(Value::as_str)
            .and_then(|existing| reconcile_default(existing))
        {
            env.insert(legacy_key.to_owned(), json!(next));
        }
    }

    if let Some(next) = root
        .get("model")
        .and_then(Value::as_str)
        .and_then(|existing| reconcile_default(existing))
    {
        root.insert("model".to_owned(), json!(next));
    }

    root.insert(
        "modelPicker".to_owned(),
        json!({
            "replaceBuiltInOptions": true,
            "options": change_payload["pickerOptions"],
        }),
    );
    root.insert("availableModels".to_owned(), json!(available));
    Ok(elves_core::format_json_preserving_style(text, &document))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ApiSettingsOperation {
    Read,
    Save,
    FetchModels,
}

/// 从用户当前填写的 API 请求地址实时拉取上游模型列表（仅本机桌面端可调用，不落盘、不泄露 API Key）。
/// 用户要求（2026-12-30）：会话实例 API 设置页的请求模型下拉必须从 API 地址拉取，而非内置静态预设。
pub(super) async fn fetch_instance_api_models_payload(
    instance: &str,
    backend: &str,
    payload: &Value,
) -> Result<Value, ApiError> {
    let (url, key) = validate_api_url_and_key(payload)?;
    let auth_mode = if backend == "claude" {
        Some(validate_claude_auth_mode(payload)?)
    } else {
        None
    };
    let outcome = elves_core::gateway::detect::fetch_api_models_for_endpoint(
        backend,
        &url,
        &key,
        auth_mode.as_deref(),
    )
    .await
    .map_err(|err| ApiError::new(if err.is_timeout { 504 } else { 502 }, err.message))?;

    let models = outcome
        .models
        .into_iter()
        .map(|item| match item.context_window {
            Some(context) => json!({ "model": item.model, "context": context }),
            None => json!({ "model": item.model }),
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "ok": true,
        "instanceId": instance,
        "backend": backend,
        "endpoint": outcome.endpoint,
        "models": models
    }))
}

async fn api_settings_inner(
    state: &WebState,
    device: crate::Device,
    payload: Value,
    read_only_channel: bool,
) -> Result<Value, ApiError> {
    if !state.desktop || device.key_id != crate::desktop::DEVICE_KEY_ID {
        return Err(ApiError::new(
            403,
            "会话实例 API 设置仅限 Elves 本机客户端使用",
        ));
    }
    let instance = payload["instanceId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 160)
        .ok_or_else(|| ApiError::new(400, "请选择会话实例"))?;
    let operation = match payload["operation"].as_str().unwrap_or("read") {
        "read" => ApiSettingsOperation::Read,
        "save" => ApiSettingsOperation::Save,
        "fetchModels" => ApiSettingsOperation::FetchModels,
        _ => return Err(ApiError::new(400, "API 设置操作无效")),
    };
    let write = operation == ApiSettingsOperation::Save;
    if operation != ApiSettingsOperation::Read && read_only_channel {
        return Err(ApiError::new(400, "只读通道不支持此 API 设置操作"));
    }
    if operation != ApiSettingsOperation::Read && state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let authorization = state
        .controller
        .authorization(device.clone(), write.then_some("setInstanceApiSettings"));
    let environments = crate::preferences::detect(&state.controller.state_dir, false).await;
    let target = permissions::config_target(&environments, instance)?;
    // 用户明确要求：Antigravity 不支持 API 模式接入与设置，仅支持 Codex 与 Claude。
    if target.backend == "antigravity" {
        return Err(ApiError::new(400, "Antigravity 实例不支持自定义 API 设置"));
    }
    if !target.installed {
        return Err(ApiError::new(
            409,
            "该实例尚未安装，请先在「会话实例」页完成安装",
        ));
    }
    if target.backend == "codex" && instance != "codex:local" {
        return Err(ApiError::new(
            409,
            "该 Codex 实例的独立执行适配器尚未接入，暂不支持修改 API 设置",
        ));
    }
    if operation == ApiSettingsOperation::FetchModels {
        authorization
            .check()
            .await
            .map_err(crate::authorization_error)?;
        let response =
            fetch_instance_api_models_payload(instance, &target.backend, &payload).await?;
        authorization
            .check()
            .await
            .map_err(crate::authorization_error)?;
        return Ok(response);
    }

    let _serial = permissions::config_lock_for(instance, write).await;
    let directory = &state.controller.state_dir;
    let (text, config_revision) = permissions::read_file(&target.path)?;
    let _document = native_document(&target.backend, &text)?;
    let (_pref_doc, preference_revision) = preferences(directory)?;

    if write {
        if payload["expectedRevision"] != config_revision {
            return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
        }
        let expected_pref = payload["expectedPreferenceRevision"].as_str().unwrap_or("");
        if expected_pref != preference_revision {
            return Err(ApiError::new(409, "实例偏好已变化，请重新读取后再保存"));
        }

        if target.backend == "codex" {
            let (name, url, key, models) = validate_api_payload(&payload)?;
            let api_name_value = if name.is_empty() {
                Value::Null
            } else {
                json!(name)
            };
            let api_models_value = api_models_to_json(&models);
            let codex_home = target.path.parent().unwrap_or(Path::new(""));
            let (updated_config, prefer_websockets) =
                build_codex_api_config_text(&text, &name, &url, &models)?;
            let new_auth_bytes = prepare_codex_auth_api_key_bytes(codex_home, &key)?;

            permissions::save_settings_file(
                &target,
                &updated_config,
                &json!({"instanceApiSettings": true}),
                &config_revision,
                &authorization,
            )
            .await?;
            elves_core::settings::atomic_write(&codex_home.join("auth.json"), &new_auth_bytes)
                .map_err(|_| ApiError::new(500, "写入 Codex auth.json 失败"))?;
            write_instance_model_catalog_to_home(
                codex_home,
                &updated_config,
                &models,
                prefer_websockets,
            )
            .map_err(|failure| ApiError::new(500, format!("生成模型目录失败：{failure}")))?;
            // 原生配置落盘后立即失效运行时缓存，并将唯一 API 方案同步写入 api_profiles（保留原活跃账号为 inactive 不丢失）。
            state
                .controller
                .engines
                .codex()
                .invalidate_api_config_caches()
                .await;
            let updated_doc = native_document("codex", &updated_config).unwrap_or(Value::Null);
            let (_, rc_val) = codex_remote_compaction_v2_row(&updated_doc, false);
            crate::account_profile::sync_api_mode(
                directory,
                instance,
                crate::account_profile::ApiModeSyncInput {
                    backend: "codex",
                    name: name.clone(),
                    base_url: url.clone(),
                    auth_mode: "openai_api_key".to_owned(),
                    models: api_models_value.clone(),
                    extra: json!({
                        "preferWebsockets": prefer_websockets,
                        "remoteCompactionV2": rc_val.as_bool().unwrap_or(false),
                    }),
                },
                None,
            )
            .await;
            save_preferences_patch(
                directory,
                instance,
                &[
                    ("apiDisplayName", &api_name_value),
                    ("apiModels", &api_models_value),
                ],
                (!preference_revision.is_empty()).then_some(preference_revision.as_str()),
                false,
                &authorization,
            )
            .await
            .map_err(|err| {
                err.with_message(format!(
                    "原生 Codex API 配置已更新，但保存 Elves 实例偏好失败：{}",
                    err.message
                ))
            })?;
        } else {
            let (name, claude_cfg) = validate_claude_api_payload(&payload)?;
            let (change_payload, pref_models, mapping_meta) = resolve_claude_api_plan(&claude_cfg)?;
            let api_name_value = if name.is_empty() {
                Value::Null
            } else {
                json!(name)
            };
            let api_models_value = api_models_to_json(&pref_models);
            let updated_json = update_claude_api_config_text(&text, &change_payload)?;
            permissions::save_settings_file(
                &target,
                &updated_json,
                &json!({"apiSettings": change_payload}),
                &config_revision,
                &authorization,
            )
            .await?;
            // 原生 Claude 配置落盘后立即失效模型缓存，并将原活跃账号降为 inactive 保留、同步保存唯一 API 方案。
            state
                .controller
                .engines
                .claude()
                .invalidate_models_cache(instance)
                .await;
            state
                .controller
                .engines
                .claude()
                .deactivate_for_api_mode(instance, target.claude_config.as_ref())
                .await;
            let updated_claude_doc =
                native_document("claude", &updated_json).unwrap_or(Value::Null);
            let (_, _, synced_auth_mode, synced_mappings) = read_claude_api_state(
                &updated_claude_doc,
                &json!({"apiModels": api_models_value, "claudeMappingMeta": mapping_meta}),
            );
            crate::account_profile::sync_api_mode(
                directory,
                instance,
                crate::account_profile::ApiModeSyncInput {
                    backend: "claude",
                    name: name.clone(),
                    base_url: claude_cfg.url.clone(),
                    auth_mode: synced_auth_mode,
                    models: api_models_value.clone(),
                    extra: json!({
                        "mappings": claude_mappings_to_json(&synced_mappings),
                        "claudeMappingMeta": mapping_meta.clone(),
                    }),
                },
                None,
            )
            .await;
            save_preferences_patch(
                directory,
                instance,
                &[
                    ("apiDisplayName", &api_name_value),
                    ("apiModels", &api_models_value),
                    ("claudeMappingMeta", &mapping_meta),
                ],
                (!preference_revision.is_empty()).then_some(preference_revision.as_str()),
                false,
                &authorization,
            )
            .await
            .map_err(|err| {
                err.with_message(format!(
                    "原生 Claude API 配置已更新，但保存 Elves 实例偏好失败：{}",
                    err.message
                ))
            })?;
        }
        state
            .controller
            .engines
            .shared_settings()
            .instance_settings_changed(
                &state.controller,
                instance,
                &json!({"instanceApiSettings": true}),
            );
    }

    let (text, revision) = permissions::read_file(&target.path)?;
    let document = native_document(&target.backend, &text)?;
    let (pref_doc, preference_revision) = preferences(directory)?;
    let pref_entry = &pref_doc["instances"][instance];
    let codex_home = target.path.parent().unwrap_or(Path::new(""));
    let (url, key, auth_mode, models, mappings) = if target.backend == "codex" {
        let key = codex_active_api_key(codex_home, &document).unwrap_or_default();
        let url = match codex_custom_provider_base_url(&document) {
            Some(value) => value,
            None if !key.is_empty() => DEFAULT_OPENAI_API_URL.to_owned(),
            None => String::new(),
        };
        let mut models = read_instance_model_catalog_specs(codex_home, &text);
        if models.is_empty() {
            models = stored_api_models(pref_entry);
        }
        (url, key, Value::Null, models, Value::Null)
    } else {
        let (url, key, auth_mode, mappings) = read_claude_api_state(&document, pref_entry);
        let models = stored_api_models(pref_entry);
        (
            url,
            key,
            json!(auth_mode),
            models,
            claude_mappings_to_json(&mappings),
        )
    };
    // 用户要求（2026-12-30）：API 设置页模型候选改由前端按 API 请求地址实时调用 fetchModels 拉取，
    // read 响应不再返回内置写死的默认候选模型列表。
    let choices: Vec<Value> = Vec::new();
    let connection = connection_view(
        state,
        instance,
        &target,
        &document,
        pref_entry,
        desktop_api_writable(state, &device),
        false,
        false,
        false,
        false,
    )
    .await;
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let mut response = json!({
        "ok": true,
        "instanceId": instance,
        "backend": target.backend,
        "revision": revision,
        "preferenceRevision": preference_revision,
        "name": pref_api_display_name(pref_entry),
        "url": url,
        "key": key,
        "models": api_models_to_json(&models),
        "modelChoices": choices,
        "connection": connection,
        "updated": write
    });
    if target.backend == "claude" {
        response["authMode"] = auth_mode;
        response["mappings"] = mappings;
    }
    Ok(response)
}

pub(crate) async fn api_settings_read_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    api_settings_inner(state, device, payload, true).await
}

/// 本机桌面端专属的会话实例 API 设置读写接口（`/api/settings/instance-api`）。
/// 远程网页、PWA 与 Android 一律返回 403，确保 API Key 和 API 配置不跨出本机边界。
pub(crate) async fn api_settings(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = crate::authorized(&state, &headers).await?;
    let response = api_settings_inner(&state, device, payload, false).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(response)).into_response())
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LoginCliSpec {
    executable: String,
    args: Vec<&'static str>,
    display_command: String,
    window_title: String,
    disable_agy_auto_update: bool,
    /// 用户要求（2026-12-10）：Antigravity 未完成 CLI 首次引导时经确认弹窗直接拉起交互式纯 `agy` 终端
    /// 一并完成登录与首次引导；交互式全屏 TUI 严禁管道捕获 stdout/stderr，退出时统一触发登录态核验。
    interactive_agy_onboarding: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgyOnboardingCheck {
    Completed,
    Required,
    Unreadable,
}

fn parse_antigravity_onboarding_json(text: &str) -> AgyOnboardingCheck {
    let completed = serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|value| value.get("onboardingComplete").and_then(Value::as_bool))
        == Some(true);
    if completed {
        AgyOnboardingCheck::Completed
    } else {
        AgyOnboardingCheck::Required
    }
}

/// 只读检查目标 Antigravity 实例 `~/.gemini/antigravity-cli/cache/onboarding.json` 是否已完成首次 CLI 引导。
/// 仅读取本地非敏感引导布尔标记，拒绝符号链接并执行有界读取，绝不读取任何登录凭据或绕过官方 CLI 请求上游。
fn check_antigravity_onboarding_local_paths(
    gemini_root: &Path,
    home_root: Option<&Path>,
    is_wsl: bool,
) -> AgyOnboardingCheck {
    const MAX_ONBOARDING_BYTES: usize = 64 * 1024;
    let onboarding_path = gemini_root
        .join("antigravity-cli")
        .join("cache")
        .join("onboarding.json");
    match std::fs::symlink_metadata(&onboarding_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink()
                || !meta.is_file()
                || meta.len() > MAX_ONBOARDING_BYTES as u64
            {
                return AgyOnboardingCheck::Unreadable;
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return if is_wsl {
                // WSL 经 \\wsl.localhost 访问时，仅当目标用户 Home 目录确认为可读目录，才直接判定未引导；
                // 否则交给隐藏 wsl.exe 兜底复核，防止发行版未挂载或权限差异导致误判。
                if home_root.is_some_and(Path::is_dir) {
                    AgyOnboardingCheck::Required
                } else {
                    AgyOnboardingCheck::Unreadable
                }
            } else {
                AgyOnboardingCheck::Required
            };
        }
        Err(_) => return AgyOnboardingCheck::Unreadable,
    }
    let file = match std::fs::File::open(&onboarding_path) {
        Ok(file) => file,
        Err(_) => return AgyOnboardingCheck::Unreadable,
    };
    let mut buf = Vec::new();
    if std::io::Read::take(file, (MAX_ONBOARDING_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .is_err()
        || buf.len() > MAX_ONBOARDING_BYTES
    {
        return AgyOnboardingCheck::Unreadable;
    }
    let Ok(text) = String::from_utf8(buf) else {
        return AgyOnboardingCheck::Unreadable;
    };
    parse_antigravity_onboarding_json(&text)
}

#[cfg(windows)]
async fn check_wsl_antigravity_onboarding_via_cli(
    distribution: &str,
    user: &str,
) -> AgyOnboardingCheck {
    let dist = distribution.trim();
    let wsl_user = user.trim();
    if dist.is_empty()
        || dist.chars().any(char::is_control)
        || wsl_user.chars().any(char::is_control)
    {
        return AgyOnboardingCheck::Unreadable;
    }
    let target =
        crate::wsl_gateway::WslTarget::new(dist, (!wsl_user.is_empty()).then_some(wsl_user));
    let Ok(mut supervised) = crate::wsl_gateway::SupervisedWslChild::spawn_wsl(
        target,
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::ExplicitCliLoginOrTerminal,
        ),
        |cmd| {
            cmd.args([
                "--cd",
                "~",
                "--exec",
                "/bin/sh",
                "-c",
                "p=\"$HOME/.gemini/antigravity-cli/cache/onboarding.json\"; if [ -L \"$p\" ]; then exit 2; elif [ -f \"$p\" ]; then head -c 65537 \"$p\"; else printf '__ELVES_ONBOARDING_MISSING__'; fi",
            ]);
            cmd.stdin(std::process::Stdio::null());
            cmd.stdout(std::process::Stdio::piped());
            cmd.stderr(std::process::Stdio::null());
        },
    )
    .await
    else {
        return AgyOnboardingCheck::Unreadable;
    };
    let Some(mut stdout_pipe) = supervised.take_stdout() else {
        let _ = supervised.graceful_shutdown().await;
        return AgyOnboardingCheck::Unreadable;
    };
    let collected = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut buf = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut stdout_pipe, &mut buf).await?;
        let status = supervised.wait().await?;
        Ok::<(std::process::ExitStatus, Vec<u8>), std::io::Error>((status, buf))
    })
    .await;
    let stdout = match collected {
        Ok(Ok((status, buf))) if status.success() => buf,
        _ => {
            let _ = supervised.graceful_shutdown().await;
            return AgyOnboardingCheck::Unreadable;
        }
    };
    if stdout.len() > 64 * 1024 {
        return AgyOnboardingCheck::Unreadable;
    }
    let text = String::from_utf8_lossy(&stdout);
    if text.trim() == "__ELVES_ONBOARDING_MISSING__" {
        return AgyOnboardingCheck::Required;
    }
    parse_antigravity_onboarding_json(&text)
}

async fn check_antigravity_onboarding(
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
) -> AgyOnboardingCheck {
    let is_wsl = !environment.distribution.trim().is_empty();
    let direct = if let Some(gemini_root) = target.antigravity_root.clone() {
        let home_root = target.antigravity_home_root.clone();
        tokio::task::spawn_blocking(move || {
            check_antigravity_onboarding_local_paths(&gemini_root, home_root.as_deref(), is_wsl)
        })
        .await
        .unwrap_or(AgyOnboardingCheck::Unreadable)
    } else {
        AgyOnboardingCheck::Unreadable
    };
    if direct != AgyOnboardingCheck::Unreadable {
        return direct;
    }
    #[cfg(windows)]
    if is_wsl {
        return check_wsl_antigravity_onboarding_via_cli(
            &environment.distribution,
            &environment.user,
        )
        .await;
    }
    AgyOnboardingCheck::Unreadable
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgyLoginMode {
    /// `< 1.5.28` 或版本未知时的兼容登录命令 `agy acp --login`。
    AcpLogin,
    /// `1.5.28+` 已引导实例的官方顶层登录命令 `agy login`（原生支持 SSH / 无头 Linux 自动粘贴授权码）。
    TopLevelLogin,
    /// 未完成首次 CLI 引导时，经确认弹窗直接拉起原生 TTY 纯 `agy` 一次完成登录与引导。
    InteractiveOnboarding,
}

fn login_cli_spec(
    backend: &str,
    executable: &str,
    distribution: &str,
    agy_mode: AgyLoginMode,
) -> Result<LoginCliSpec, ApiError> {
    let raw_exe = executable.trim();
    if raw_exe.is_empty() || raw_exe.chars().any(char::is_control) {
        return Err(ApiError::new(
            409,
            "未检测到当前实例的可执行文件，请先确认安装状态",
        ));
    }
    let exe = if distribution.trim().is_empty() {
        raw_exe.strip_prefix(r"\\?\").unwrap_or(raw_exe)
    } else {
        raw_exe
    };
    let env_label = if distribution.trim().is_empty() {
        "本机".to_owned()
    } else {
        format!("WSL {}", distribution.trim())
    };
    let onboarding = backend == "antigravity" && agy_mode == AgyLoginMode::InteractiveOnboarding;
    let (args, display_command, brand_label, disable_agy_auto_update, title_action) = match backend
    {
        "codex" => (vec!["login"], "codex login", "Codex", false, "登录"),
        "claude" => (
            vec!["auth", "login"],
            "claude auth login",
            "Claude",
            false,
            "登录",
        ),
        "antigravity" => match agy_mode {
            AgyLoginMode::InteractiveOnboarding => {
                (vec![], "agy", "Antigravity", true, "登录与引导")
            }
            AgyLoginMode::TopLevelLogin => {
                (vec!["login"], "agy login", "Antigravity", true, "登录")
            }
            AgyLoginMode::AcpLogin => (
                vec!["acp", "--login"],
                "agy acp --login",
                "Antigravity",
                true,
                "登录",
            ),
        },
        _ => return Err(ApiError::new(400, "当前实例不支持终端账号登录")),
    };
    Ok(LoginCliSpec {
        executable: exe.to_owned(),
        args,
        display_command: display_command.to_owned(),
        window_title: format!("{brand_label} {title_action} · {env_label}"),
        disable_agy_auto_update,
        interactive_agy_onboarding: onboarding,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LoginSignalOutcome {
    succeeded: bool,
    email: Option<String>,
}

/// 解析终端登录结束信号文件（向后兼容纯 `ok` / `fail`，以及成功时附带的 `email=<addr>` 行）。
/// 仅在状态为 `ok` 时采纳经 `account_profile::normalize_email` 严格校验的邮箱，失败退出码一律丢弃邮箱。
fn parse_login_signal(content: &str) -> LoginSignalOutcome {
    let mut lines = content
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let Some(status) = lines.next() else {
        return LoginSignalOutcome {
            succeeded: false,
            email: None,
        };
    };
    if !status.eq_ignore_ascii_case("ok") {
        return LoginSignalOutcome {
            succeeded: false,
            email: None,
        };
    }
    let mut email = None;
    for line in lines {
        if let Some(raw) = line
            .strip_prefix("email=")
            .or_else(|| line.strip_prefix("EMAIL="))
            && let Some(parsed) = crate::account_profile::normalize_email(raw)
                .or_else(|| crate::antigravity::quota_identity::extract_terminal_login_email(raw))
        {
            email = Some(parsed);
        }
    }
    LoginSignalOutcome {
        succeeded: true,
        email,
    }
}

#[cfg(windows)]
fn ps_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// 用户要求（2026-12-10）：本机 Windows 终端运行 `agy acp --login` 时直接从输出提取 `Logged in as <email>.` 邮箱。
/// 约束：
/// - `RedirectStandardInput = $false` 保持原生控制台 TTY 交互，绝不触碰或落盘用户粘贴的 OAuth 授权码；
/// - 并发异步按块实时透传 stdout/stderr 到控制台（零行缓冲阻塞、不死锁），并在主进程退出后最多排空 500ms 防止浏览器孙进程继承管道句柄卡死；
/// - 仅在退出码为 0 且内存匹配到合法邮箱时，将单行 `email=<addr>` 写入临时 `.email` 文件，由外层 `.cmd` 合并入信号文件后立即删除；
/// - 脚本带 UTF-8 BOM 以兼容 Windows PowerShell 5.1 编码解析。
#[cfg(windows)]
fn render_windows_login_capture_ps1(
    spec: &LoginCliSpec,
    email_file: &Path,
) -> Result<String, ApiError> {
    if spec
        .executable
        .chars()
        .any(|ch| matches!(ch, '"' | '&' | '|' | '<' | '>' | '^' | '%' | '\r' | '\n'))
    {
        return Err(ApiError::new(400, "实例可执行文件路径包含不支持的字符"));
    }
    let email_path = crate::terminal_launch::safe_windows_shell_signal_path(email_file)
        .ok_or_else(|| ApiError::new(500, "无法构造有效的登录邮箱临时文件路径"))?;
    let ps_exe = ps_single_quote(&spec.executable);
    let ps_args = spec
        .args
        .iter()
        .map(|arg| ps_single_quote(arg))
        .collect::<Vec<_>>()
        .join(", ");
    let ps_email = ps_single_quote(&email_path);
    let lines = [
        "$ErrorActionPreference = 'Stop'",
        "$utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
        "[Console]::OutputEncoding = $utf8NoBom",
        "$OutputEncoding = $utf8NoBom",
        &format!("$exePath = {ps_exe}"),
        &format!("$argList = @({ps_args})"),
        &format!("$emailPath = {ps_email}"),
        "$psi = New-Object System.Diagnostics.ProcessStartInfo",
        "$ext = [System.IO.Path]::GetExtension($exePath)",
        "if ($ext -ieq '.cmd' -or $ext -ieq '.bat') {",
        "  $psi.FileName = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }",
        "  $joinedArgs = ($argList -join ' ')",
        "  $psi.Arguments = '/c \"\"' + $exePath + '\" ' + $joinedArgs + '\"'",
        "} else {",
        "  $psi.FileName = $exePath",
        "  $psi.Arguments = ($argList -join ' ')",
        "}",
        "$psi.UseShellExecute = $false",
        "$psi.CreateNoWindow = $false",
        "$psi.RedirectStandardInput = $false",
        "$psi.RedirectStandardOutput = $true",
        "$psi.RedirectStandardError = $true",
        "$psi.StandardOutputEncoding = $utf8NoBom",
        "$psi.StandardErrorEncoding = $utf8NoBom",
        "$ansiRe = [regex]'\\x1b(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\))'",
        "$loggedInRe = [regex]'(?i)(?:logged in as|signed in as|oauth:\\s*authenticated successfully as)\\s+([^\\s]+)'",
        "$emailRe = [regex]'^[^\\s@]+@[^\\s@]+$'",
        "$stripChars = [char[]]('.,;!:\"''`()<>[]'.ToCharArray())",
        "$script:foundEmail = $null",
        "function Scan-Line([string]$line) {",
        "  $clean = $ansiRe.Replace($line, '').Trim()",
        "  $m = $loggedInRe.Match($clean)",
        "  if (-not $m.Success) { return }",
        "  $cand = $m.Groups[1].Value.Trim($stripChars).ToLowerInvariant()",
        "  if ($cand.Length -gt 0 -and $cand.Length -le 320 -and $emailRe.IsMatch($cand)) {",
        "    $hasCtrl = $false",
        "    foreach ($ch in $cand.ToCharArray()) {",
        "      if ([char]::IsControl($ch)) { $hasCtrl = $true; break }",
        "    }",
        "    if (-not $hasCtrl) { $script:foundEmail = $cand }",
        "  }",
        "}",
        "function Consume-Chunk([ref]$bufRef, [char[]]$chars, [int]$count) {",
        "  $text = $bufRef.Value + (New-Object string($chars, 0, $count))",
        "  $parts = $text -split '[\\r\\n]+'",
        "  for ($i = 0; $i -lt ($parts.Length - 1); $i++) {",
        "    Scan-Line $parts[$i]",
        "  }",
        "  $tail = $parts[$parts.Length - 1]",
        "  if ($tail.Length -gt 4096) { $tail = $tail.Substring($tail.Length - 4096) }",
        "  $bufRef.Value = $tail",
        "}",
        "$proc = [System.Diagnostics.Process]::Start($psi)",
        "if ($null -eq $proc) { exit 1 }",
        "$outBuf = New-Object char[] 4096",
        "$errBuf = New-Object char[] 4096",
        "$outLine = ''",
        "$errLine = ''",
        "$outTask = $proc.StandardOutput.ReadAsync($outBuf, 0, $outBuf.Length)",
        "$errTask = $proc.StandardError.ReadAsync($errBuf, 0, $errBuf.Length)",
        "$drainUntil = $null",
        "try {",
        "  while ($null -ne $outTask -or $null -ne $errTask) {",
        "    $pending = New-Object System.Collections.Generic.List[System.Threading.Tasks.Task]",
        "    if ($null -ne $outTask) { [void]$pending.Add($outTask) }",
        "    if ($null -ne $errTask) { [void]$pending.Add($errTask) }",
        "    if ($pending.Count -gt 0) {",
        "      [void][System.Threading.Tasks.Task]::WaitAny($pending.ToArray(), 50)",
        "    }",
        "    $progressed = $false",
        "    if ($null -ne $outTask -and $outTask.IsCompleted) {",
        "      $progressed = $true",
        "      $n = if ($outTask.IsFaulted -or $outTask.IsCanceled) { 0 } else { $outTask.Result }",
        "      if ($n -gt 0) {",
        "        [Console]::Out.Write([char[]]$outBuf, [int]0, [int]$n)",
        "        [Console]::Out.Flush()",
        "        Consume-Chunk ([ref]$outLine) $outBuf $n",
        "        $outTask = $proc.StandardOutput.ReadAsync($outBuf, 0, $outBuf.Length)",
        "      } else {",
        "        if ($outLine.Length -gt 0) { Scan-Line $outLine; $outLine = '' }",
        "        $outTask = $null",
        "      }",
        "    }",
        "    if ($null -ne $errTask -and $errTask.IsCompleted) {",
        "      $progressed = $true",
        "      $n = if ($errTask.IsFaulted -or $errTask.IsCanceled) { 0 } else { $errTask.Result }",
        "      if ($n -gt 0) {",
        "        [Console]::Error.Write([char[]]$errBuf, [int]0, [int]$n)",
        "        [Console]::Error.Flush()",
        "        Consume-Chunk ([ref]$errLine) $errBuf $n",
        "        $errTask = $proc.StandardError.ReadAsync($errBuf, 0, $errBuf.Length)",
        "      } else {",
        "        if ($errLine.Length -gt 0) { Scan-Line $errLine; $errLine = '' }",
        "        $errTask = $null",
        "      }",
        "    }",
        "    if ($proc.HasExited) {",
        "      if ($null -eq $drainUntil) {",
        "        $drainUntil = [DateTime]::UtcNow.AddMilliseconds(500)",
        "      } elseif (-not $progressed -and [DateTime]::UtcNow -ge $drainUntil) {",
        "        if ($outLine.Length -gt 0) { Scan-Line $outLine; $outLine = '' }",
        "        if ($errLine.Length -gt 0) { Scan-Line $errLine; $errLine = '' }",
        "        break",
        "      }",
        "    }",
        "  }",
        "} finally {",
        "  if (-not $proc.HasExited) { $proc.WaitForExit() }",
        "}",
        "$code = $proc.ExitCode",
        "if ($code -eq 0 -and -not [string]::IsNullOrEmpty($script:foundEmail)) {",
        "  try {",
        "    [System.IO.File]::WriteAllText($emailPath, ('email=' + $script:foundEmail + \"`r`n\"), $utf8NoBom)",
        "  } catch {}",
        "}",
        "exit $code",
    ];
    Ok(format!("\u{FEFF}{}\r\n", lines.join("\r\n")))
}

#[cfg(windows)]
fn render_windows_login_batch_script(
    spec: &LoginCliSpec,
    signal_file: Option<&Path>,
    capture_ps1: Option<&Path>,
) -> Result<String, ApiError> {
    if spec
        .executable
        .chars()
        .any(|ch| matches!(ch, '"' | '&' | '|' | '<' | '>' | '^' | '%' | '\r' | '\n'))
    {
        return Err(ApiError::new(400, "实例可执行文件路径包含不支持的字符"));
    }
    let mut cmd_line = format!("call \"{}\"", spec.executable);
    for arg in &spec.args {
        cmd_line.push(' ');
        cmd_line.push_str(arg);
    }
    // 使用临时 .cmd 批处理承载复合命令，并使用 goto 标签代替 `if (...) else (...)` 括号块，
    // 彻底免疫路径中含空格、括号 `(` `)` 及 `desktop_launch::quoted()` 对 `cmd.exe /c` 参数引号转义的影响；
    // 显式关闭延迟环境变量扩展防止路径中的 `!` 被误作变量展开；使用 `EQU 0` 精确比对退出码。
    let mut lines = vec![
        "@echo off".to_owned(),
        "chcp 65001 >nul".to_owned(),
        "setlocal DisableDelayedExpansion".to_owned(),
    ];
    if spec.disable_agy_auto_update {
        lines.push(format!(
            "set \"{}={}\"",
            crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_ENV,
            crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_VALUE
        ));
    }
    let sig_safe = signal_file.and_then(crate::terminal_launch::safe_windows_shell_signal_path);
    if spec.interactive_agy_onboarding {
        // 交互式纯 `agy` 首次引导+登录必须直连原生控制台 TTY（严禁经 PowerShell 管道捕获输出）；
        // 用户通过 `/exit` 或 `Ctrl+C` 退出时均写入 `ok` 信号，由后台轻量 ACP 核验真实登录态并补齐邮箱。
        lines.push(
            "echo 正在启动 Antigravity CLI，请按界面提示依次完成登录与首次引导；完成后输入 /exit 或按 Ctrl+C 退出并关闭窗口，回到 Elves 将自动刷新状态。"
                .to_owned(),
        );
        lines.push("echo.".to_owned());
        lines.push(cmd_line);
        lines.push("set \"ELVES_EXIT=%ERRORLEVEL%\"".to_owned());
        if let Some(sig) = sig_safe {
            let tmp = format!("{sig}.tmp");
            lines.push(format!(">\"{tmp}\" echo ok"));
            lines.push(format!("move /y \"{tmp}\" \"{sig}\" >nul 2>nul"));
        }
        lines.push("echo.".to_owned());
        lines.push("echo Antigravity CLI 已退出，可按回车键关闭窗口。".to_owned());
        lines.push("pause".to_owned());
        lines.push("exit /b %ELVES_EXIT%".to_owned());
        return Ok(lines.join("\r\n") + "\r\n");
    }
    let ps1_safe = (spec.disable_agy_auto_update && sig_safe.is_some())
        .then(|| capture_ps1.and_then(crate::terminal_launch::safe_windows_shell_signal_path))
        .flatten();
    if let Some(ref ps1) = ps1_safe {
        // 优先经临时 PowerShell 捕获器实时透传终端输出并在内存中提取 `Logged in as <email>.`；
        // 若系统缺失 powershell.exe 则平滑降级回直接调用原命令，并由后台 TUI 兜底补齐邮箱。
        lines.push("where powershell.exe >nul 2>nul".to_owned());
        lines.push("if errorlevel 1 goto :elves_direct".to_owned());
        lines.push(format!(
            "powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File \"{ps1}\""
        ));
        lines.push("set \"ELVES_EXIT=%ERRORLEVEL%\"".to_owned());
        lines.push(format!("del /f /q \"{ps1}\" >nul 2>nul"));
        lines.push("goto :elves_after_run".to_owned());
        lines.push(":elves_direct".to_owned());
        lines.push(format!("del /f /q \"{ps1}\" >nul 2>nul"));
        lines.push(cmd_line);
        lines.push("set \"ELVES_EXIT=%ERRORLEVEL%\"".to_owned());
        lines.push(":elves_after_run".to_owned());
    } else {
        lines.push(cmd_line);
        lines.push("set \"ELVES_EXIT=%ERRORLEVEL%\"".to_owned());
    }
    if let Some(sig) = sig_safe {
        let tmp = format!("{sig}.tmp");
        let email_tmp = format!("{sig}.email");
        lines.push("if %ELVES_EXIT% EQU 0 goto :elves_ok".to_owned());
        lines.push(format!("del /f /q \"{email_tmp}\" >nul 2>nul"));
        lines.push(format!(">\"{tmp}\" echo fail"));
        lines.push(format!("move /y \"{tmp}\" \"{sig}\" >nul 2>nul"));
        lines.push("echo.".to_owned());
        lines.push(
            "echo 登录未完成（退出码 %ELVES_EXIT%），请查看上方输出后按回车键关闭窗口。".to_owned(),
        );
        lines.push("pause".to_owned());
        lines.push("exit /b %ELVES_EXIT%".to_owned());
        lines.push(":elves_ok".to_owned());
        lines.push(format!(">\"{tmp}\" echo ok"));
        if ps1_safe.is_some() {
            lines.push(format!("if not exist \"{email_tmp}\" goto :elves_ok_move"));
            lines.push(format!("type \"{email_tmp}\" >>\"{tmp}\""));
            lines.push(format!("del /f /q \"{email_tmp}\" >nul 2>nul"));
            lines.push(":elves_ok_move".to_owned());
        }
        lines.push(format!("move /y \"{tmp}\" \"{sig}\" >nul 2>nul"));
        // 用户要求：登录成功后自动关闭命令窗口，不再停留在按回车键提示；
        // 失败分支（ELVES_EXIT NEQ 0）仍保留 pause，便于查看错误输出。
        lines.push("echo.".to_owned());
        lines.push("echo 登录已完成，正在关闭窗口…".to_owned());
        lines.push("exit /b 0".to_owned());
    } else {
        // 无信号文件回退路径同样遵循“成功自动关闭、失败保留查看”。
        lines.push("if %ELVES_EXIT% EQU 0 exit /b 0".to_owned());
        lines.push("echo.".to_owned());
        lines.push(
            "echo 登录未完成（退出码 %ELVES_EXIT%），请查看上方输出后按回车键关闭窗口。".to_owned(),
        );
        lines.push("pause".to_owned());
        lines.push("exit /b %ELVES_EXIT%".to_owned());
    }
    Ok(lines.join("\r\n") + "\r\n")
}

#[cfg(windows)]
fn render_wsl_login_shell_script(spec: &LoginCliSpec, signal_file: Option<&Path>) -> String {
    // 使用临时 LF 换行 `.sh` 脚本承载 WSL 登录复合命令，由 `/bin/bash -l -- <script>` 执行：
    // - 与本机临时 `.cmd` 同构，彻底避免 `wt.exe` 二次重拼命令行时未转义内嵌双引号 `"` 导致 `wsl.exe` 拆词截断（如在 `echo ""; if` 处截断报 `if: -c: line 1: unexpected EOF`）；
    // - 严格保留 `-l` 登录环境以继承目标 WSL 用户有效时区与 PATH；Antigravity 同步注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`；
    // - 用户要求（2026-12-10）：Antigravity 登录优先经 `python3 -c` 实时透传 stdout/stderr（不触碰 stdin TTY）并在内存中匹配
    //   `Logged in as <email>.`，仅将单个合法邮箱写入信号文件（无 `python3` 时平滑降级为直接执行 `"$@"`）；
    // - 有状态信号文件时挂接 `EXIT` trap，确保 `Ctrl+C` 或提前关窗也能原子写入 `fail`，避免登录等待轮询空转至超时；
    // - 必须使用纯 LF（`\n`），禁止写入 `\r\n`，否则 Linux Bash 解析报错。
    let signal_mnt = signal_file.and_then(crate::terminal_launch::windows_path_to_wsl_mnt);
    let capture_agy_email =
        spec.disable_agy_auto_update && !spec.interactive_agy_onboarding && signal_mnt.is_some();
    let mut lines = Vec::new();
    if spec.disable_agy_auto_update {
        lines.push(format!(
            "export {}={}",
            crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_ENV,
            crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_VALUE
        ));
    }
    if spec.interactive_agy_onboarding {
        if let Some(ref mnt) = signal_mnt {
            crate::open_in::windows::push_wsl_exit_signal_trap_lines(
                &mut lines,
                mnt,
                "ok",
                "EXIT HUP INT TERM",
                None,
            );
        }
        lines.push(
            "echo \"正在启动 Antigravity CLI，请按界面提示依次完成登录与首次引导；完成后输入 /exit 或按 Ctrl+C 退出并关闭窗口，回到 Elves 将自动刷新状态。\""
                .to_owned(),
        );
        lines.push("echo \"\"".to_owned());
        lines.push("\"$@\"".to_owned());
        lines.push("code=$?".to_owned());
        if let Some(ref mnt) = signal_mnt {
            lines.push("signaled=1".to_owned());
            lines.push(format!(
                "(printf 'ok\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true"
            ));
        }
        lines.push("echo \"\"".to_owned());
        lines.push("echo \"Antigravity CLI 已退出，可按回车键关闭窗口。\"".to_owned());
        lines.push("read -r _".to_owned());
        return lines.join("\n") + "\n";
    }
    if let Some(ref mnt) = signal_mnt {
        crate::open_in::windows::push_wsl_exit_signal_trap_lines(
            &mut lines,
            mnt,
            "fail",
            "EXIT",
            capture_agy_email.then_some(".email"),
        );
    }
    if capture_agy_email {
        let mnt = signal_mnt.as_deref().unwrap();
        // 注意：必须使用 `python3 -c '...'` 而非 heredoc `<<EOF`，避免重定向 stdin 破坏用户粘贴授权码的 TTY；
        // 且 Python 代码内严禁出现单引号 `'`（统一用双引号和 `\x27`），确保在 Bash 单引号字面量内零转义风险。
        let py_capture = [
            "import codecs, os, re, select, signal, subprocess, sys, time",
            "email_path, cmd = sys.argv[1], sys.argv[2:]",
            "ansi_re = re.compile(r\"\\x1b(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\))\")",
            "logged_in_re = re.compile(r\"(?:logged in as|signed in as|oauth:\\s*authenticated successfully as)\\s+([^\\s]+)\", re.IGNORECASE)",
            "email_re = re.compile(r\"^[^\\s@]+@[^\\s@]+$\")",
            "strip_chars = \".,;:\\x27\\\"`()<>[]!\"",
            "found_email = None",
            "def scan_line(line):",
            "    global found_email",
            "    clean = ansi_re.sub(\"\", line).strip()",
            "    m = logged_in_re.search(clean)",
            "    if not m:",
            "        return",
            "    cand = m.group(1).strip(strip_chars).lower()",
            "    if 0 < len(cand) <= 320 and email_re.match(cand) and not any(ord(c) < 32 for c in cand):",
            "        found_email = cand",
            "def write_all(fd, data):",
            "    view = memoryview(data)",
            "    while view:",
            "        try:",
            "            n = os.write(fd, view)",
            "            if n <= 0:",
            "                break",
            "            view = view[n:]",
            "        except OSError:",
            "            break",
            "def consume(buf, text):",
            "    parts = re.split(r\"[\\r\\n]+\", buf + text)",
            "    for line in parts[:-1]:",
            "        scan_line(line)",
            "    return parts[-1][-4096:]",
            "proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)",
            "signal.signal(signal.SIGINT, signal.SIG_IGN)",
            "fds = {",
            "    proc.stdout.fileno(): [1, \"\", codecs.getincrementaldecoder(\"utf-8\")(\"replace\")],",
            "    proc.stderr.fileno(): [2, \"\", codecs.getincrementaldecoder(\"utf-8\")(\"replace\")],",
            "}",
            "drain_until = None",
            "while fds:",
            "    timeout = 0.05 if drain_until is not None else 0.1",
            "    try:",
            "        ready, _, _ = select.select(list(fds.keys()), [], [], timeout)",
            "    except OSError:",
            "        break",
            "    for fd in ready:",
            "        entry = fds[fd]",
            "        try:",
            "            chunk = os.read(fd, 4096)",
            "        except OSError:",
            "            chunk = b\"\"",
            "        if not chunk:",
            "            tail = entry[1] + entry[2].decode(b\"\", final=True)",
            "            if tail:",
            "                scan_line(tail)",
            "            fds.pop(fd, None)",
            "            continue",
            "        write_all(entry[0], chunk)",
            "        entry[1] = consume(entry[1], entry[2].decode(chunk, final=False))",
            "    if proc.poll() is not None:",
            "        if drain_until is None:",
            "            drain_until = time.monotonic() + 0.5",
            "        elif not ready and time.monotonic() >= drain_until:",
            "            for entry in list(fds.values()):",
            "                tail = entry[1] + entry[2].decode(b\"\", final=True)",
            "                if tail:",
            "                    scan_line(tail)",
            "            break",
            "for stream in (proc.stdout, proc.stderr):",
            "    try:",
            "        stream.close()",
            "    except OSError:",
            "        pass",
            "code = proc.wait()",
            "if code == 0 and found_email:",
            "    try:",
            "        with open(email_path, \"w\", encoding=\"utf-8\") as f:",
            "            f.write(found_email + \"\\n\")",
            "    except OSError:",
            "        pass",
            "sys.exit(code if code >= 0 else 128 + (-code))",
        ]
        .join("\n");
        lines.push("login_email=\"\"".to_owned());
        lines.push("if command -v python3 >/dev/null 2>&1; then".to_owned());
        lines.push(format!("  email_file='{mnt}.email'"));
        lines.push("  rm -f \"$email_file\" 2>/dev/null || true".to_owned());
        lines.push(format!(
            "  python3 -c '{py_capture}' \"$email_file\" \"$@\""
        ));
        lines.push("  code=$?".to_owned());
        lines.push("  if [ \"$code\" -eq 0 ] && [ -f \"$email_file\" ]; then".to_owned());
        lines.push("    IFS= read -r login_email < \"$email_file\" || true".to_owned());
        lines.push("  fi".to_owned());
        lines.push("  rm -f \"$email_file\" 2>/dev/null || true".to_owned());
        lines.push("else".to_owned());
        lines.push("  \"$@\"".to_owned());
        lines.push("  code=$?".to_owned());
        lines.push("fi".to_owned());
    } else {
        lines.push("\"$@\"".to_owned());
        lines.push("code=$?".to_owned());
    }
    lines.push("echo \"\"".to_owned());
    lines.push("if [ \"$code\" -eq 0 ]; then".to_owned());
    if let Some(ref mnt) = signal_mnt {
        lines.push("  signaled=1".to_owned());
        if capture_agy_email {
            lines.push("  if [ -n \"$login_email\" ]; then".to_owned());
            lines.push(format!(
                "    (printf 'ok\\nemail=%s\\n' \"$login_email\" > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true"
            ));
            lines.push("  else".to_owned());
            lines.push(format!(
                "    (printf 'ok\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true"
            ));
            lines.push("  fi".to_owned());
        } else {
            lines.push(format!(
                "  (printf 'ok\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true"
            ));
        }
    }
    // 用户要求：登录成功后自动关闭 WSL 命令窗口，失败时保留 read 等待以便查看错误输出。
    lines.push("  echo \"登录已完成，正在关闭窗口…\"".to_owned());
    lines.push("else".to_owned());
    if let Some(ref mnt) = signal_mnt {
        lines.push("  signaled=1".to_owned());
        lines.push(format!(
            "  (printf 'fail\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true"
        ));
    }
    lines.push(
        "  echo \"登录未完成（退出码 $code），请查看上方输出后按回车键关闭窗口。\"".to_owned(),
    );
    lines.push("  read -r _".to_owned());
    lines.push("fi".to_owned());
    lines.join("\n") + "\n"
}

#[cfg(windows)]
fn build_windows_login_launch_request(
    spec: &LoginCliSpec,
    distribution: &str,
    user: &str,
    local_home: &Path,
    terminal: Option<&Path>,
    signal_file: Option<&Path>,
    login_script: Option<&Path>,
) -> Result<crate::desktop_launch::LaunchRequest, ApiError> {
    use crate::antigravity::agy_update::{
        AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE,
    };
    use crate::terminal_launch::{
        BASH_RUN_ARGS_ZERO_DQ, WindowsTerminalTarget, build_windows_terminal_launch_request,
        windows_path_to_wsl_mnt,
    };

    let target = if !distribution.trim().is_empty() {
        // WSL 启动严格经 /bin/bash -l 继承目标发行版登录环境与有效时区，固定在 ~ 目录；
        // 优先经临时 `.sh` 脚本文件执行（零内联双引号/分号，免疫 wt.exe 二次重拼引号破坏）；
        // 若临时目录不可用回落到 `-lc`，使用共享 `BASH_RUN_ARGS_ZERO_DQ` 保持零双引号且不污染 `IFS` / `set -f`。
        let args = crate::open_in::windows::build_wsl_terminal_script_args(
            distribution,
            user,
            &spec.executable,
            &spec.args,
            login_script,
            || {
                let (ok_signal_stmt, fail_signal_stmt) = signal_file
                    .and_then(windows_path_to_wsl_mnt)
                    .map(|mnt| {
                        (
                            format!(
                                "(printf 'ok\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true; "
                            ),
                            format!(
                                "(printf 'fail\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true; "
                            ),
                        )
                    })
                    .unwrap_or_default();
                let prefix = if spec.disable_agy_auto_update {
                    format!(
                        "export {AGY_DISABLE_AUTO_UPDATE_ENV}={AGY_DISABLE_AUTO_UPDATE_VALUE}; "
                    )
                } else {
                    String::new()
                };
                if spec.interactive_agy_onboarding {
                    format!(
                        "{prefix}{BASH_RUN_ARGS_ZERO_DQ}; {ok_signal_stmt}echo ''; echo 'Antigravity CLI 已退出，可按回车键关闭窗口。'; read -r _"
                    )
                } else {
                    // 用户要求：WSL 内联回退路径同样在登录成功后自动关闭窗口，仅失败时等待回车查看错误。
                    format!(
                        "{prefix}{BASH_RUN_ARGS_ZERO_DQ}; code=$?; echo ''; if [ $code -eq 0 ]; then {ok_signal_stmt}echo '登录已完成，正在关闭窗口…'; else {fail_signal_stmt}echo '登录未完成（退出码 '$code'），请查看上方输出后按回车键关闭窗口。'; read -r _; fi"
                    )
                }
            },
        )?;
        WindowsTerminalTarget::Wsl { args }
    } else if let Some(batch) = login_script {
        // 有 wt.exe 时走 cmd.exe /c "<batch>"；无 wt.exe 时直启 .cmd 避免 cmd.exe 去引号缺陷。
        WindowsTerminalTarget::LocalBatch(batch)
    } else {
        if spec.disable_agy_auto_update {
            // 强制遵守 Antigravity 约束：无法准备注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 的批处理脚本时，
            // 严禁回落裸启 `agy.exe`，避免触发自带弹窗自更新。
            return Err(ApiError::new(
                500,
                "无法准备 Antigravity 登录终端脚本，已取消启动以避免触发自更新弹窗",
            ));
        }
        if spec
            .executable
            .chars()
            .any(|ch| matches!(ch, '"' | '&' | '|' | '<' | '>' | '^' | '%' | '\r' | '\n'))
        {
            return Err(ApiError::new(400, "实例可执行文件路径包含不支持的字符"));
        }
        // 无 wt.exe 且无临时批处理脚本时直启目标程序，避免 cmd.exe /c 对含空格路径去引号失败。
        WindowsTerminalTarget::LocalDirect {
            executable: &spec.executable,
            args: &spec.args,
        }
    };

    Ok(build_windows_terminal_launch_request(
        target,
        local_home.to_path_buf(),
        spec.window_title.clone(),
        terminal,
    ))
}

/// 用户主动在「设置 → 会话实例 → 接入方式」点击登录按钮时，在本机打开可见终端执行对应实例原生 CLI 登录命令。
/// 前置优化（用户要求 2026-12-10）：Antigravity 触发登录且尚未显式确认引导时，先只读检查目标实例
/// `~/.gemini/antigravity-cli/cache/onboarding.json` 的 `onboardingComplete` 状态；未完成引导时不直接跑
/// `agy acp --login`，而是返回 `onboardingRequired: true` 由前端弹出确认弹窗，用户确认后直接拉起纯 `agy`
/// 交互终端一并完成登录与首次引导并维持登录自动刷新轮询。
/// 安全边界：仅允许本机桌面客户端且非只读会话调用，远程网页、PWA 与 Android 返回 403。
pub(super) async fn launch_instance_login(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    confirm_onboarding: bool,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let executable = match target.backend.as_str() {
        "codex" => resolve_codex_executable(environment).await,
        "claude" => target
            .claude_config
            .as_ref()
            .map(|c| c.executable.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| environment.claude_executable.clone()),
        "antigravity" => target
            .antigravity_config
            .as_ref()
            .map(|c| c.executable.clone())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| environment.executables.get("antigravity").cloned())
            .unwrap_or_default(),
        _ => String::new(),
    };
    let agy_mode = if target.backend != "antigravity" {
        AgyLoginMode::AcpLogin
    } else if confirm_onboarding {
        AgyLoginMode::InteractiveOnboarding
    } else {
        if check_antigravity_onboarding(target, environment).await == AgyOnboardingCheck::Required {
            // 先验证 executable 非空合法，避免未安装时先弹引导弹窗。
            let validated = login_cli_spec(
                &target.backend,
                &executable,
                &environment.distribution,
                AgyLoginMode::InteractiveOnboarding,
            )?;
            let agy_cfg = target.antigravity_config.clone().unwrap_or_else(|| {
                crate::antigravity::acp::EnvConfig {
                    distribution: environment.distribution.clone(),
                    user: environment.user.clone(),
                    executable: validated.executable.clone(),
                }
            });
            let label = crate::antigravity::instance_display_label(&agy_cfg);
            let command = crate::antigravity::onboarding_display_command(&agy_cfg);
            return Ok(json!({
                "ok": true,
                "launched": false,
                "onboardingRequired": true,
                "instanceLabel": label,
                "command": command,
                "message": format!(
                    "当前 Antigravity 实例（{label}）尚未完成 CLI 首次引导，请先在终端启动 agy 依次完成登录与首次引导。"
                )
            }));
        }
        // 已引导的 Antigravity 实例在确认 CLI >= 1.5.28 时优先切到官方顶层 `agy login`
        // （内置无头/WSL 粘贴授权码兜底），低版本或版本未知时安全回落 `agy acp --login`。
        let supports_top_level = match state
            .controller
            .engines
            .antigravity()
            .cached_cli_supports_1_5_28(instance)
            .await
        {
            Some(flag) => flag,
            None => match target.antigravity_config.as_ref() {
                Some(cfg) => matches!(
                    super::runtime::probe_antigravity_version(cfg, false).await,
                    Ok((ver, _)) if ver >= crate::antigravity::AGY_1_5_28_MIN_VERSION
                ),
                None => false,
            },
        };
        if supports_top_level {
            AgyLoginMode::TopLevelLogin
        } else {
            AgyLoginMode::AcpLogin
        }
    };
    let spec = login_cli_spec(
        &target.backend,
        &executable,
        &environment.distribution,
        agy_mode,
    )?;

    #[cfg(any(windows, target_os = "macos"))]
    {
        return launch_instance_login_desktop(state, target, environment, instance, &spec).await;
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (state, target, environment, instance);
        Err(ApiError::new(
            422,
            format!(
                "当前平台暂不支持自动打开终端，请手动执行 {}",
                spec.display_command
            ),
        ))
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn resolve_local_login_home(target: &ConfigFile) -> std::path::PathBuf {
    directories::BaseDirs::new()
        .map(|dirs| dirs.home_dir().to_path_buf())
        .filter(|path| path.is_dir())
        .or_else(|| {
            (!target.home.trim().is_empty())
                .then(|| std::path::PathBuf::from(target.home.trim()))
                .filter(|path| path.is_dir())
        })
        .unwrap_or_else(std::env::temp_dir)
}

#[cfg(any(windows, target_os = "macos"))]
fn spawn_agy_terminal_login_watcher(
    antigravity: std::sync::Arc<crate::antigravity::Antigravity>,
    agy_cfg: crate::antigravity::acp::EnvConfig,
    instance_id: String,
    watch_token: u64,
    login_lease: Option<crate::antigravity::agy_update::AgyProcessLease>,
    agy_signal_path: Option<std::path::PathBuf>,
    wait_for_terminal_exit: bool,
) {
    tokio::spawn(async move {
        let _login_lease = login_lease;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
        loop {
            interval.tick().await;
            if !antigravity.is_accepting() || std::time::Instant::now() >= deadline {
                break;
            }
            if let Some(ref signal_path) = agy_signal_path
                && signal_path.is_file()
            {
                let content = std::fs::read_to_string(signal_path).unwrap_or_default();
                for _ in 0..3 {
                    if std::fs::remove_file(signal_path).is_ok() || !signal_path.exists() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                drop(_login_lease);
                let outcome = parse_login_signal(&content);
                if outcome.succeeded {
                    antigravity
                        .on_terminal_login_completed(&agy_cfg, watch_token, outcome.email)
                        .await;
                } else {
                    antigravity.clear_login_watch_if_token(&instance_id, watch_token);
                }
                return;
            }
            // 交互式引导+登录期间，用户完成 OAuth 后可能仍在走配色引导步骤：
            // 即使轮询已提前探测到登录并清除了 watch_token，也必须继续持有 helper 租约等待终端退出信号，
            // 以便在引导彻底落盘后再次触发 `on_terminal_login_completed` 补齐邮箱。
            if !wait_for_terminal_exit
                && !antigravity.is_login_watch_token_active(&instance_id, watch_token)
            {
                break;
            }
        }
        if let Some(ref signal_path) = agy_signal_path {
            let _ = std::fs::remove_file(signal_path);
            let _ = std::fs::remove_file(format!("{}.email", signal_path.display()));
        }
    });
}

#[cfg(any(windows, target_os = "macos"))]
async fn launch_instance_login_desktop(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    spec: &LoginCliSpec,
) -> Result<Value, ApiError> {
    let local_home = resolve_local_login_home(target);
    let agy_cfg = (target.backend == "antigravity")
        .then(|| target.antigravity_config.clone())
        .flatten();

    #[cfg(windows)]
    let (agy_signal_path, cleanup_paths, launch_task) = {
        let terminal = crate::terminal_launch::find_windows_terminal();
        let is_local = environment.distribution.trim().is_empty();
        let signal_dir = crate::terminal_launch::pick_windows_signal_dir(
            state.controller.state_dir.join("login-signals"),
            is_local,
        )
        .or_else(|| {
            crate::terminal_launch::pick_windows_signal_dir(
                std::env::temp_dir().join("elves-login-signals"),
                is_local,
            )
        });
        if let Some(ref dir) = signal_dir {
            crate::open_in::windows::cleanup_stale_signal_files(dir);
        }
        let agy_signal_path = agy_cfg.as_ref().and_then(|_| {
            signal_dir
                .as_ref()
                .map(|dir| dir.join(format!("agy-{}.done", uuid::Uuid::new_v4())))
        });
        let mut agy_capture_ps1: Option<std::path::PathBuf> = None;
        let login_script = if let Some(ref dir) = signal_dir {
            if is_local {
                if spec.disable_agy_auto_update
                    && !spec.interactive_agy_onboarding
                    && let Some(ref sig_path) = agy_signal_path
                {
                    let email_path =
                        std::path::PathBuf::from(format!("{}.email", sig_path.display()));
                    let ps1_path = dir.join(format!("login-capture-{}.ps1", uuid::Uuid::new_v4()));
                    if let Ok(ps1_text) = render_windows_login_capture_ps1(spec, &email_path)
                        && std::fs::write(&ps1_path, ps1_text).is_ok()
                    {
                        agy_capture_ps1 = Some(ps1_path);
                    }
                }
                let batch_path = dir.join(format!("login-{}.cmd", uuid::Uuid::new_v4()));
                let script_text = render_windows_login_batch_script(
                    spec,
                    agy_signal_path.as_deref(),
                    agy_capture_ps1.as_deref(),
                )?;
                if let Err(error) = std::fs::write(&batch_path, script_text) {
                    if let Some(ref ps1_path) = agy_capture_ps1 {
                        let _ = std::fs::remove_file(ps1_path);
                    }
                    return Err(ApiError::new(500, format!("无法准备登录终端脚本：{error}")));
                }
                Some(batch_path)
            } else {
                let shell_path = dir.join(format!("login-{}.sh", uuid::Uuid::new_v4()));
                let script_text = render_wsl_login_shell_script(spec, agy_signal_path.as_deref());
                std::fs::write(&shell_path, script_text).map_err(|error| {
                    ApiError::new(500, format!("无法准备登录终端脚本：{error}"))
                })?;
                Some(shell_path)
            }
        } else {
            None
        };
        let request = match build_windows_login_launch_request(
            spec,
            &environment.distribution,
            &environment.user,
            &local_home,
            terminal.as_deref(),
            agy_signal_path.as_deref(),
            login_script.as_deref(),
        ) {
            Ok(req) => req,
            Err(error) => {
                if let Some(ref script_path) = login_script {
                    let _ = std::fs::remove_file(script_path);
                }
                if let Some(ref ps1_path) = agy_capture_ps1 {
                    let _ = std::fs::remove_file(ps1_path);
                }
                return Err(error);
            }
        };
        let mut cleanup = Vec::new();
        if let Some(p) = login_script {
            cleanup.push(p);
        }
        if let Some(p) = agy_capture_ps1 {
            cleanup.push(p);
        }
        let fut = tokio::task::spawn_blocking(move || {
            crate::desktop_launch::start_visible_app(&request)
                .map_err(|error| ApiError::new(422, format!("无法打开登录终端：{error}")))
        });
        (agy_signal_path, cleanup, fut)
    };

    #[cfg(target_os = "macos")]
    let (agy_signal_path, cleanup_paths, launch_task) = {
        if !environment.distribution.trim().is_empty() {
            return Err(ApiError::new(400, "macOS 不支持启动 WSL 实例登录终端"));
        }
        let signal_dir =
            crate::open_in::macos::pick_macos_login_signal_dir(&state.controller.state_dir)
                .ok_or_else(|| ApiError::new(500, "无法准备 macOS 登录终端临时脚本目录"))?;
        let agy_signal_path = agy_cfg
            .as_ref()
            .map(|_| signal_dir.join(format!("agy-{}.done", uuid::Uuid::new_v4())));
        let owned_exe = spec.executable.clone();
        let owned_args: Vec<String> = spec.args.iter().map(|s| (*s).to_owned()).collect();
        let owned_title = spec.window_title.clone();
        let disable_update = spec.disable_agy_auto_update;
        let onboarding = spec.interactive_agy_onboarding;
        let sig_for_script = agy_signal_path.clone();
        let fut = tokio::task::spawn_blocking(move || {
            let borrowed_args: Vec<&str> = owned_args.iter().map(String::as_str).collect();
            let mac_spec = crate::open_in::macos::MacosLoginScriptSpec {
                executable: &owned_exe,
                args: &borrowed_args,
                home_dir: &local_home,
                window_title: &owned_title,
                disable_agy_auto_update: disable_update,
                interactive_agy_onboarding: onboarding,
                signal_path: sig_for_script.as_deref(),
            };
            crate::open_in::macos::prepare_and_open_login_script(&signal_dir, &mac_spec)
                .map(|(_, pending)| pending)
        });
        (agy_signal_path, Vec::<std::path::PathBuf>::new(), fut)
    };

    let mut agy_watch_token: Option<u64> = None;
    match target.backend.as_str() {
        "claude" => {
            state
                .controller
                .engines
                .claude()
                .clear_account_profile_probe_cooldown(instance)
                .await;
        }
        "antigravity" => {
            agy_watch_token = Some(
                state
                    .controller
                    .engines
                    .antigravity()
                    .begin_login_watch(instance)
                    .await,
            );
        }
        _ => {}
    }
    let agy_login_lease = agy_cfg
        .as_ref()
        .map(crate::antigravity::agy_update::lease_helper);

    let pending = match launch_task
        .await
        .map_err(|error| ApiError::new(503, format!("无法打开登录终端：{error}")))
        .and_then(|res| res)
    {
        Ok(pending) => pending,
        Err(error) => {
            drop(agy_login_lease);
            if let Some(watch_token) = agy_watch_token {
                state
                    .controller
                    .engines
                    .antigravity()
                    .clear_login_watch_if_token(instance, watch_token);
            }
            for path in cleanup_paths {
                let _ = std::fs::remove_file(path);
            }
            return Err(error);
        }
    };

    if let (Some(agy_cfg), Some(watch_token)) = (agy_cfg, agy_watch_token) {
        spawn_agy_terminal_login_watcher(
            state.controller.engines.antigravity().clone(),
            agy_cfg,
            instance.to_owned(),
            watch_token,
            agy_login_lease,
            agy_signal_path,
            spec.interactive_agy_onboarding,
        );
    }

    let outcome = tokio::task::spawn_blocking(move || pending.wait_foreground())
        .await
        .unwrap_or(crate::desktop_launch::LaunchOutcome { foreground: false });
    let launch_message = if spec.interactive_agy_onboarding {
        format!(
            "已在终端启动 {}，请依次完成登录与首次引导并退出关闭窗口，页面将自动刷新。",
            spec.display_command
        )
    } else {
        format!(
            "已在终端启动 {}，完成登录后页面将自动刷新。",
            spec.display_command
        )
    };
    Ok(json!({
        "ok": true,
        "launched": true,
        "onboarding": spec.interactive_agy_onboarding,
        "foreground": outcome.foreground,
        "command": spec.display_command,
        "message": launch_message
    }))
}

/// 解析 Codex CLI 可执行路径（优先本机探测结果，避免重复拼装）。
async fn resolve_codex_executable(environment: &crate::preferences::Environment) -> String {
    let fallback_exec = environment
        .executables
        .get("codex")
        .map(String::as_str)
        .unwrap_or("");
    if environment.distribution.is_empty() {
        let probed = super::runtime::probe_local_codex_runtime(fallback_exec, false).await;
        if !probed.path.trim().is_empty() {
            probed.path
        } else {
            fallback_exec.to_owned()
        }
    } else {
        fallback_exec.to_owned()
    }
}

/// 构造本机 Codex CLI 无窗口官方 `codex logout` 命令。
fn build_codex_logout_command(executable: &str) -> Result<tokio::process::Command, ApiError> {
    let trimmed = executable.trim();
    if trimmed.is_empty() {
        return Err(ApiError::new(409, "未检测到 Codex CLI 可执行文件"));
    }
    let mut command = crate::process::hidden_tokio_command(trimmed);
    command.arg("logout").kill_on_drop(true);
    if let Some(base) = directories::BaseDirs::new()
        && base.home_dir().is_dir()
    {
        command.current_dir(base.home_dir());
    }
    Ok(command)
}

/// 用户要求（会话实例已登录账号右侧退出按钮）：
/// 统一支持 Codex（`codex logout`）、Claude（`claude auth logout`）与 Antigravity（`agy 1.5.28+` `agy logout`）
/// 通过各自官方无窗口 CLI 命令清除本地保存的登录凭据，不删除历史会话；
/// 安全边界：仅允许 Elves 本机桌面客户端且非只读会话调用（远程网页、PWA 与 Android 返回 403），
/// 且目标实例存在运行中会话时返回 409 拒绝退出。
pub(super) async fn logout_instance_account(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    match target.backend.as_str() {
        "antigravity" => {
            let Some(agy_cfg) = target.antigravity_config.as_ref() else {
                return Err(ApiError::new(
                    409,
                    "未检测到当前 Antigravity 实例的可执行配置",
                ));
            };
            state
                .controller
                .engines
                .antigravity()
                .logout_cli_account(agy_cfg)
                .await?;
            Ok(json!({
                "ok": true,
                "loggedOut": true,
                "message": "已退出 Antigravity 账号登录。"
            }))
        }
        "claude" => {
            let Some(claude_cfg) = target.claude_config.as_ref() else {
                return Err(ApiError::new(409, "未检测到当前 Claude 实例的可执行配置"));
            };
            state
                .controller
                .engines
                .claude()
                .logout_cli_account(claude_cfg, authorization)
                .await?;
            Ok(json!({
                "ok": true,
                "loggedOut": true,
                "message": "已退出 Claude 账号登录。"
            }))
        }
        "codex" => {
            if instance != "codex:local" {
                return Err(ApiError::new(
                    409,
                    "该 Codex 实例的独立执行适配器尚未接入，暂不支持退出登录",
                ));
            }
            let executable = resolve_codex_executable(environment).await;
            let command = build_codex_logout_command(&executable)?;
            super::runtime::prepare_codex_maintenance(state, authorization, "退出登录").await?;
            let (ok, output) =
                super::runtime::run_command_with_output(command, "codex logout", authorization)
                    .await?;
            if !ok {
                let detail = super::runtime::summarize_error_line(&output, "codex logout 执行失败");
                return Err(ApiError::new(502, format!("退出登录失败：{detail}")));
            }
            let codex_home_str = target
                .path
                .parent()
                .unwrap_or(Path::new(""))
                .to_string_lossy()
                .into_owned();
            let dir = state.controller.state_dir.clone();
            let inst = instance.to_owned();
            let _ = tokio::task::spawn_blocking(move || {
                crate::account_profile::mark_active_account_signed_out(
                    &dir,
                    &inst,
                    "codex",
                    json!({ "codexHome": codex_home_str }),
                )
            })
            .await;
            state
                .controller
                .engines
                .codex()
                .invalidate_api_config_caches()
                .await;
            state
                .controller
                .engines
                .shared_settings()
                .instance_auth_changed(&state.controller, instance);
            Ok(json!({
                "ok": true,
                "loggedOut": true,
                "message": "已退出 Codex 账号登录。"
            }))
        }
        _ => Err(ApiError::new(400, "当前实例暂不支持退出登录")),
    }
}

#[cfg(test)]
mod login_launch_tests {
    use super::*;

    #[test]
    fn login_cli_spec_maps_each_backend_to_official_command() {
        let codex =
            login_cli_spec("codex", r"C:\npm\codex.cmd", "", AgyLoginMode::AcpLogin).unwrap();
        assert_eq!(codex.args, vec!["login"]);
        assert_eq!(codex.display_command, "codex login");
        assert!(!codex.disable_agy_auto_update);
        assert!(!codex.interactive_agy_onboarding);

        let claude = login_cli_spec(
            "claude",
            "/home/u/.local/bin/claude",
            "wsl-elves-us",
            AgyLoginMode::InteractiveOnboarding,
        )
        .unwrap();
        assert_eq!(claude.args, vec!["auth", "login"]);
        assert_eq!(claude.display_command, "claude auth login");
        assert!(!claude.disable_agy_auto_update);
        assert!(!claude.interactive_agy_onboarding);

        let agy = login_cli_spec(
            "antigravity",
            "/home/u/.local/bin/agy",
            "wsl-elves-us",
            AgyLoginMode::AcpLogin,
        )
        .unwrap();
        assert_eq!(agy.args, vec!["acp", "--login"]);
        assert_eq!(agy.display_command, "agy acp --login");
        assert!(agy.disable_agy_auto_update);
        assert!(!agy.interactive_agy_onboarding);

        let agy_top = login_cli_spec(
            "antigravity",
            "/home/u/.local/bin/agy",
            "wsl-elves-us",
            AgyLoginMode::TopLevelLogin,
        )
        .unwrap();
        assert_eq!(agy_top.args, vec!["login"]);
        assert_eq!(agy_top.display_command, "agy login");
        assert!(agy_top.disable_agy_auto_update);
        assert!(!agy_top.interactive_agy_onboarding);

        let agy_onboard = login_cli_spec(
            "antigravity",
            r"\\?\C:\Users\dev\.local\bin\agy.exe",
            "",
            AgyLoginMode::InteractiveOnboarding,
        )
        .unwrap();
        assert_eq!(agy_onboard.executable, r"C:\Users\dev\.local\bin\agy.exe");
        assert!(agy_onboard.args.is_empty());
        assert_eq!(agy_onboard.display_command, "agy");
        assert!(agy_onboard.disable_agy_auto_update);
        assert!(agy_onboard.interactive_agy_onboarding);
        assert!(agy_onboard.window_title.contains("登录与引导"));
    }

    #[test]
    fn codex_and_claude_logout_command_builders_use_official_subcommands() {
        let empty_err = build_codex_logout_command("   ").unwrap_err();
        assert_eq!(empty_err.status_code(), 409);

        let codex_cmd = build_codex_logout_command(r"C:\npm\codex.cmd").unwrap();
        let codex_std = codex_cmd.as_std();
        assert_eq!(
            codex_std.get_program().to_string_lossy(),
            r"C:\npm\codex.cmd"
        );
        let codex_args: Vec<String> = codex_std
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(codex_args, vec!["logout"]);

        let claude_wsl = crate::claude::WslConfig {
            distribution: "wsl-elves-us".to_owned(),
            user: "elves-test".to_owned(),
            executable: "/home/elves-test/.local/bin/claude".to_owned(),
        };
        let claude_cmd = crate::claude::Claude::build_logout_command(&claude_wsl).unwrap();
        let claude_std = claude_cmd.as_std();
        assert_eq!(
            claude_std.get_program(),
            crate::wsl_gateway::resolve_wsl_executable().as_os_str(),
            "Claude WSL logout 必须精确命中去垫片后的 wsl.exe，实得：{:?}",
            claude_std.get_program()
        );
        let claude_args: Vec<String> = claude_std
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(claude_args.ends_with(&[
            "/home/elves-test/.local/bin/claude".to_owned(),
            "auth".to_owned(),
            "logout".to_owned(),
        ]));

        let claude_local = crate::claude::WslConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\Users\dev\.local\bin\claude.exe".to_owned(),
        };
        let local_cmd = crate::claude::Claude::build_logout_command(&claude_local).unwrap();
        let local_std = local_cmd.as_std();
        assert_eq!(
            local_std.get_program().to_string_lossy(),
            r"C:\Users\dev\.local\bin\claude.exe"
        );
        let local_args: Vec<String> = local_std
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(local_args, vec!["auth", "logout"]);
    }

    #[test]
    fn antigravity_onboarding_check_inspects_onboarding_json_and_wsl_home_guard() {
        assert_eq!(
            parse_antigravity_onboarding_json(r#"{"onboardingComplete":true}"#),
            AgyOnboardingCheck::Completed
        );
        assert_eq!(
            parse_antigravity_onboarding_json(
                r#"{"consumerOnboardingComplete":false,"onboardingComplete":false}"#
            ),
            AgyOnboardingCheck::Required
        );
        assert_eq!(
            parse_antigravity_onboarding_json("{}"),
            AgyOnboardingCheck::Required
        );
        assert_eq!(
            parse_antigravity_onboarding_json("not-json"),
            AgyOnboardingCheck::Required
        );

        let tmp = tempfile::tempdir().unwrap();
        let home_dir = tmp.path().join("home");
        let gemini_root = home_dir.join(".gemini");
        std::fs::create_dir_all(&home_dir).unwrap();

        // 尚未生成 onboarding.json 时：本机与可访问 Home 的 WSL 均判定需要引导
        assert_eq!(
            check_antigravity_onboarding_local_paths(&gemini_root, Some(&home_dir), false),
            AgyOnboardingCheck::Required
        );
        assert_eq!(
            check_antigravity_onboarding_local_paths(&gemini_root, Some(&home_dir), true),
            AgyOnboardingCheck::Required
        );
        // WSL Home 目录本身不可达时不得武断判为未引导，应转交 wsl.exe 兜底
        let missing_home = tmp.path().join("missing-home");
        assert_eq!(
            check_antigravity_onboarding_local_paths(
                &missing_home.join(".gemini"),
                Some(&missing_home),
                true
            ),
            AgyOnboardingCheck::Unreadable
        );

        let cache_dir = gemini_root.join("antigravity-cli").join("cache");
        std::fs::create_dir_all(&cache_dir).unwrap();
        let onboarding_file = cache_dir.join("onboarding.json");
        std::fs::write(&onboarding_file, r#"{"onboardingComplete":false}"#).unwrap();
        assert_eq!(
            check_antigravity_onboarding_local_paths(&gemini_root, Some(&home_dir), true),
            AgyOnboardingCheck::Required
        );
        std::fs::write(
            &onboarding_file,
            r#"{"consumerOnboardingComplete":true,"onboardingComplete":true}"#,
        )
        .unwrap();
        assert_eq!(
            check_antigravity_onboarding_local_paths(&gemini_root, Some(&home_dir), true),
            AgyOnboardingCheck::Completed
        );
    }

    #[test]
    fn parse_login_signal_extracts_verified_email_only_on_ok() {
        assert_eq!(
            parse_login_signal("ok\n"),
            LoginSignalOutcome {
                succeeded: true,
                email: None,
            }
        );
        assert_eq!(
            parse_login_signal("ok\r\nemail=JunXin6376@Gmail.com\r\n"),
            LoginSignalOutcome {
                succeeded: true,
                email: Some("junxin6376@gmail.com".to_owned()),
            }
        );
        assert_eq!(
            parse_login_signal("ok\nemail=Logged in as junxin6376@gmail.com.\n"),
            LoginSignalOutcome {
                succeeded: true,
                email: Some("junxin6376@gmail.com".to_owned()),
            }
        );
        assert_eq!(
            parse_login_signal("ok\nemail=not-an-email\n"),
            LoginSignalOutcome {
                succeeded: true,
                email: None,
            }
        );
        assert_eq!(
            parse_login_signal("fail\nemail=junxin6376@gmail.com\n"),
            LoginSignalOutcome {
                succeeded: false,
                email: None,
            }
        );
        assert_eq!(
            parse_login_signal(""),
            LoginSignalOutcome {
                succeeded: false,
                email: None,
            }
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_login_launch_injects_agy_disable_auto_update_and_wsl_login_shell() {
        let agy_wsl = login_cli_spec(
            "antigravity",
            "/home/elves-test/.local/bin/agy",
            "wsl-elves-us",
            AgyLoginMode::AcpLogin,
        )
        .unwrap();
        let wsl_shell = render_wsl_login_shell_script(
            &agy_wsl,
            Some(Path::new(r"C:\Users\dev\.elves\login-signals\agy-1.done")),
        );
        assert!(!wsl_shell.contains('\r'), "WSL 登录脚本必须使用纯 LF 换行");
        assert!(wsl_shell.contains("export AGY_CLI_DISABLE_AUTO_UPDATE=true"));
        assert!(wsl_shell.contains("trap on_exit EXIT"));
        assert!(wsl_shell.contains("\"$@\""));
        assert!(wsl_shell.contains("python3 -c '"));
        assert!(wsl_shell.contains("email=%s"));
        assert!(wsl_shell.contains("/mnt/c/Users/dev/.elves/login-signals/agy-1.done"));
        assert!(wsl_shell.contains("fail"));
        assert!(wsl_shell.contains("登录已完成，正在关闭窗口…"));
        assert!(wsl_shell.contains("  read -r _\nfi"));
        assert!(!wsl_shell.trim_end().ends_with("read -r _"));

        // 路径规范化与非法字符边界校验（含 \\?\ Verbatim 前缀与 UNC 拦截）
        assert_eq!(
            crate::terminal_launch::windows_path_to_wsl_mnt(Path::new(
                r"\\?\C:\Users\First Last\.elves\login-1.sh"
            ))
            .as_deref(),
            Some("/mnt/c/Users/First Last/.elves/login-1.sh")
        );
        assert_eq!(
            crate::terminal_launch::safe_windows_shell_signal_path(Path::new(
                r"\\?\C:\Users\中文\.elves\login-1.cmd"
            ))
            .as_deref(),
            Some(r"C:\Users\中文\.elves\login-1.cmd")
        );
        assert!(
            crate::terminal_launch::safe_windows_shell_signal_path(Path::new(
                r"\\server\share\login-1.cmd"
            ))
            .is_none()
        );
        assert!(
            crate::terminal_launch::safe_windows_shell_signal_path(Path::new(
                r"relative\login-1.cmd"
            ))
            .is_none(),
            "相对路径不得用作登录信号/脚本路径"
        );
        assert!(
            crate::terminal_launch::windows_path_to_wsl_mnt(Path::new(
                r"C:\Users\bad'name\login-1.sh"
            ))
            .is_none()
        );

        let req = build_windows_login_launch_request(
            &agy_wsl,
            "wsl-elves-us",
            "elves-test",
            Path::new(r"C:\Users\dev"),
            Some(Path::new(r"C:\Apps\wt.exe")),
            Some(Path::new(r"C:\Users\dev\.elves\login-signals\agy-1.done")),
            Some(Path::new(r"C:\Users\dev\.elves\login-signals\login-1.sh")),
        )
        .unwrap();
        let crate::desktop_launch::LaunchAction::Executable {
            args,
            escape_wt_semicolon,
            ..
        } = req.action
        else {
            panic!("expected Executable action");
        };
        assert!(escape_wt_semicolon);
        assert!(
            args.iter().all(|arg| {
                let text = arg.to_string_lossy();
                !text.contains('"') && !text.contains(';')
            }),
            "经 wt.exe 启动 WSL 临时脚本时参数不得含双引号或分号，避免二次拆词截断"
        );
        let joined = args
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(joined.contains(
            "--distribution wsl-elves-us --user elves-test --cd ~ --exec /bin/bash -l -- /mnt/c/Users/dev/.elves/login-signals/login-1.sh /home/elves-test/.local/bin/agy acp --login"
        ));

        // 无 wt.exe 时直启 wsl.exe 的临时 .sh 路径
        let req_wsl_no_wt = build_windows_login_launch_request(
            &agy_wsl,
            "wsl-elves-us",
            "elves-test",
            Path::new(r"C:\Users\dev"),
            None,
            Some(Path::new(r"C:\Users\dev\.elves\login-signals\agy-1.done")),
            Some(Path::new(r"C:\Users\dev\.elves\login-signals\login-1.sh")),
        )
        .unwrap();
        let crate::desktop_launch::LaunchAction::Executable {
            args: wsl_no_wt_args,
            escape_wt_semicolon: wsl_no_wt_escape,
            ..
        } = req_wsl_no_wt.action
        else {
            panic!("expected Executable action");
        };
        assert!(!wsl_no_wt_escape);
        assert!(
            wsl_no_wt_args
                .iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(" ")
                .contains(
                    "--exec /bin/bash -l -- /mnt/c/Users/dev/.elves/login-signals/login-1.sh"
                )
        );

        // 无 signal_dir 时的真实兜底路径（signal_file 与 login_script 均为 None）
        let req_fallback = build_windows_login_launch_request(
            &agy_wsl,
            "wsl-elves-us",
            "elves-test",
            Path::new(r"C:\Users\dev"),
            Some(Path::new(r"C:\Apps\wt.exe")),
            None,
            None,
        )
        .unwrap();
        let crate::desktop_launch::LaunchAction::Executable {
            args: fallback_args,
            ..
        } = req_fallback.action
        else {
            panic!("expected Executable action");
        };
        assert!(
            fallback_args
                .iter()
                .all(|arg| !arg.to_string_lossy().contains('"')),
            "WSL 兜底内联脚本经 wt.exe 传递时也不得含双引号"
        );
        let fallback_joined = fallback_args
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(fallback_joined.contains("--exec /bin/bash -lc"));
        assert!(fallback_joined.contains("AGY_CLI_DISABLE_AUTO_UPDATE=true"));
        assert!(fallback_joined.contains(r"eval $'\x22$@\x22'"));
        assert!(fallback_joined.contains("/home/elves-test/.local/bin/agy acp --login"));
        assert!(fallback_joined.contains("read -r _; fi"));
        assert!(!fallback_joined.trim_end().contains("fi; read -r _"));

        // WSL 非法引号/分号输入应被拒绝
        let bad_exec = login_cli_spec(
            "antigravity",
            r#"/home/u/"agy""#,
            "wsl-elves-us",
            AgyLoginMode::AcpLogin,
        )
        .unwrap();
        assert!(
            build_windows_login_launch_request(
                &bad_exec,
                "wsl-elves-us",
                "elves-test",
                Path::new(r"C:\Users\dev"),
                None,
                None,
                None
            )
            .is_err()
        );
        assert!(
            build_windows_login_launch_request(
                &agy_wsl,
                "wsl;bad",
                "elves-test",
                Path::new(r"C:\Users\dev"),
                None,
                None,
                None
            )
            .is_err()
        );
        assert!(
            build_windows_login_launch_request(
                &agy_wsl,
                "wsl-elves-us",
                "bad\"user",
                Path::new(r"C:\Users\dev"),
                None,
                None,
                None
            )
            .is_err()
        );

        let codex_local = login_cli_spec(
            "codex",
            r"C:\Users\dev\codex.cmd",
            "",
            AgyLoginMode::AcpLogin,
        )
        .unwrap();
        let batch_script = render_windows_login_batch_script(&codex_local, None, None).unwrap();
        assert!(batch_script.contains("setlocal DisableDelayedExpansion"));
        assert!(batch_script.contains(r#"call "C:\Users\dev\codex.cmd" login"#));
        assert!(!batch_script.contains("AGY_CLI_DISABLE_AUTO_UPDATE"));
        assert!(batch_script.contains("if %ELVES_EXIT% EQU 0 exit /b 0"));
        assert!(batch_script.contains("pause"));
        let agy_local = login_cli_spec(
            "antigravity",
            r"C:\Users\dev\agy.exe",
            "",
            AgyLoginMode::TopLevelLogin,
        )
        .unwrap();
        let ps1_path = Path::new(r"C:\Users\dev\.elves\login-signals\login-capture-2.ps1");
        let agy_ps1 = render_windows_login_capture_ps1(
            &agy_local,
            Path::new(r"C:\Users\dev\.elves\login-signals\agy-2.done.email"),
        )
        .unwrap();
        assert!(
            agy_ps1.starts_with('\u{FEFF}'),
            "Windows PowerShell 5.1 临时脚本须带 UTF-8 BOM"
        );
        assert!(agy_ps1.contains("$psi.RedirectStandardInput = $false"));
        assert!(agy_ps1.contains("logged in as"));
        assert!(agy_ps1.contains("signed in as"));
        let agy_batch = render_windows_login_batch_script(
            &agy_local,
            Some(Path::new(r"C:\Users\dev\.elves\login-signals\agy-2.done")),
            Some(ps1_path),
        )
        .unwrap();
        assert!(agy_batch.contains(r#"call "C:\Users\dev\agy.exe" login"#));
        assert!(agy_batch.contains("AGY_CLI_DISABLE_AUTO_UPDATE=true"));
        assert!(agy_batch.contains("where powershell.exe"));
        assert!(agy_batch.contains("goto :elves_direct"));
        assert!(agy_batch.contains("if %ELVES_EXIT% EQU 0 goto :elves_ok"));
        assert!(agy_batch.contains("if not exist \"C:\\Users\\dev\\.elves\\login-signals\\agy-2.done.email\" goto :elves_ok_move"));
        assert!(agy_batch.contains("echo fail"));
        let (agy_fail_branch, agy_ok_branch) = agy_batch
            .split_once("\r\n:elves_ok\r\n")
            .expect("missing :elves_ok label");
        assert!(agy_fail_branch.contains("pause"));
        assert!(agy_fail_branch.contains("登录未完成"));
        assert!(agy_ok_branch.contains("登录已完成，正在关闭窗口…"));
        assert!(!agy_ok_branch.contains("pause"));
        assert!(agy_ok_branch.contains("exit /b 0"));
        // 本机 Antigravity 缺少批处理脚本时必须拒绝裸启，防止遗漏 AGY_CLI_DISABLE_AUTO_UPDATE=true
        assert!(
            build_windows_login_launch_request(
                &agy_local,
                "",
                "",
                Path::new(r"C:\Users\dev"),
                Some(Path::new(r"C:\Apps\wt.exe")),
                None,
                None
            )
            .is_err()
        );
        // 有 wt.exe 时的本机 .cmd 路径
        let req_local_wt = build_windows_login_launch_request(
            &agy_local,
            "",
            "",
            Path::new(r"C:\Users\First Last"),
            Some(Path::new(r"C:\Apps\wt.exe")),
            Some(Path::new(
                r"C:\Users\First Last\.elves\login-signals\agy-2.done",
            )),
            Some(Path::new(
                r"C:\Users\First Last\.elves\login-signals\login-2.cmd",
            )),
        )
        .unwrap();
        let crate::desktop_launch::LaunchAction::Executable {
            args: local_wt_args,
            escape_wt_semicolon: local_wt_escape,
            ..
        } = req_local_wt.action
        else {
            panic!("expected Executable action");
        };
        assert!(local_wt_escape);
        assert!(
            local_wt_args
                .iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(" ")
                .contains(r"/c C:\Users\First Last\.elves\login-signals\login-2.cmd")
        );
        let req_local = build_windows_login_launch_request(
            &codex_local,
            "",
            "",
            Path::new(r"C:\Users\First Last"),
            None,
            None,
            Some(Path::new(
                r"C:\Users\First Last\.elves\login-signals\login-1.cmd",
            )),
        )
        .unwrap();
        let crate::desktop_launch::LaunchAction::Executable {
            program: local_prog,
            args: local_args,
            ..
        } = req_local.action
        else {
            panic!("expected Executable action");
        };
        assert_eq!(
            local_prog,
            Path::new(r"C:\Users\First Last\.elves\login-signals\login-1.cmd")
        );
        assert!(local_args.is_empty());
        // 无 wt.exe 且无临时批处理脚本时，含空格可执行路径直启不经 cmd.exe /c，避免去引号缺陷
        let codex_space = login_cli_spec(
            "codex",
            r"C:\Program Files\Codex\codex.cmd",
            "",
            AgyLoginMode::AcpLogin,
        )
        .unwrap();
        let req_local_fallback = build_windows_login_launch_request(
            &codex_space,
            "",
            "",
            Path::new(r"C:\Users\First Last"),
            None,
            None,
            None,
        )
        .unwrap();
        let crate::desktop_launch::LaunchAction::Executable {
            program: fallback_prog,
            args: fallback_local_args,
            ..
        } = req_local_fallback.action
        else {
            panic!("expected Executable action");
        };
        assert_eq!(
            fallback_prog,
            Path::new(r"C:\Program Files\Codex\codex.cmd")
        );
        assert_eq!(
            fallback_local_args
                .iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            vec!["login"]
        );

        // Antigravity 交互式首次引导+登录：不经管道捕获输出，直连纯 agy TTY 并统一发 ok 信号
        let agy_local_onboard = login_cli_spec(
            "antigravity",
            r"C:\Users\dev\agy.exe",
            "",
            AgyLoginMode::InteractiveOnboarding,
        )
        .unwrap();
        let agy_local_onboard_batch = render_windows_login_batch_script(
            &agy_local_onboard,
            Some(Path::new(
                r"C:\Users\dev\.elves\login-signals\agy-onboard.done",
            )),
            Some(ps1_path),
        )
        .unwrap();
        assert!(agy_local_onboard_batch.contains("setlocal DisableDelayedExpansion"));
        assert!(agy_local_onboard_batch.contains("AGY_CLI_DISABLE_AUTO_UPDATE=true"));
        assert!(agy_local_onboard_batch.contains(r#"call "C:\Users\dev\agy.exe""#));
        assert!(!agy_local_onboard_batch.contains("acp --login"));
        assert!(!agy_local_onboard_batch.contains("powershell.exe"));
        assert!(agy_local_onboard_batch.contains("echo ok"));

        let agy_wsl_onboard = login_cli_spec(
            "antigravity",
            "/home/elves-test/.local/bin/agy",
            "wsl-elves-us",
            AgyLoginMode::InteractiveOnboarding,
        )
        .unwrap();
        let agy_wsl_onboard_shell = render_wsl_login_shell_script(
            &agy_wsl_onboard,
            Some(Path::new(
                r"C:\Users\dev\.elves\login-signals\agy-onboard.done",
            )),
        );
        assert!(!agy_wsl_onboard_shell.contains('\r'));
        assert!(agy_wsl_onboard_shell.contains("export AGY_CLI_DISABLE_AUTO_UPDATE=true"));
        assert!(agy_wsl_onboard_shell.contains("trap on_exit EXIT HUP INT TERM"));
        assert!(!agy_wsl_onboard_shell.contains("python3 -c"));
        assert!(agy_wsl_onboard_shell.contains("printf 'ok\\n'"));
        assert!(!agy_wsl_onboard_shell.contains("fail"));
    }
}
