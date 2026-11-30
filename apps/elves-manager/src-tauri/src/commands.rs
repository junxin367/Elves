//! 独立代理管理器命令桥（纯多协议聚合网关 + 本地会话清理，不读写 CLI 配置文件）。

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::Context;
use elves_core::models::{DeleteResult, DeleteStatus, SessionRef};
use elves_core::settings::{
    BackendSettings, DetectedProtocolEndpoint, RelayProfile, SettingsStore,
};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize)]
pub struct CommandResult<T>
where
    T: Serialize,
{
    pub status: String,
    pub message: String,
    #[serde(flatten)]
    pub payload: T,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPayload {
    pub settings: BackendSettings,
    pub settings_path: String,
    pub codex_home: String,
    pub proxy_port: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeRelayProtocolsPayload {
    pub detected_protocols: Vec<DetectedProtocolEndpoint>,
    pub detected_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcsProvidersPayload {
    pub db_path: String,
    pub providers: Vec<elves_core::ccs_import::CcsProviderImport>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionsPayload {
    pub db_path: String,
    pub db_paths: Vec<String>,
    pub projectless_workspace_root: String,
    pub sessions: Vec<elves_data::LocalSession>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteLocalSessionRequest {
    pub session_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub db_path: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProxyLogsRequest {
    #[serde(default = "default_log_lines")]
    pub limit: usize,
}

fn default_log_lines() -> usize {
    200
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProxyLogDetailRequest {
    pub id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProxyStatusPayload {
    pub enabled: bool,
    pub startup_enabled: bool,
    pub listening: bool,
    pub host: String,
    pub port: u16,
    pub lan_listening: bool,
    pub lan_addresses: Vec<String>,
    pub active_target_type: String,
    pub active_relay_id: String,
    pub active_relay_name: String,
    pub aggregate_relay_name: Option<String>,
    pub upstream_base_url: String,
    pub log_path: String,
    pub latest_request_at_ms: Option<u64>,
    pub recent_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProxyLogsPayload {
    pub path: String,
    pub entries: Vec<elves_core::proxy_log::ProxyRequestSummary>,
    pub limit: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProxyLogDetailPayload {
    pub path: String,
    pub entry: Option<elves_core::proxy_log::ProxyRequestRecord>,
}

fn ok<T: Serialize>(message: &str, payload: T) -> CommandResult<T> {
    CommandResult {
        status: "ok".to_string(),
        message: message.to_string(),
        payload,
    }
}

fn failed<T: Serialize>(message: &str, payload: T) -> CommandResult<T> {
    CommandResult {
        status: "failed".to_string(),
        message: message.to_string(),
        payload,
    }
}

fn settings_payload_value() -> Result<SettingsPayload, (String, SettingsPayload)> {
    let store = SettingsStore::default();
    let settings_path = store.path().to_string_lossy().to_string();
    let proxy_port = elves_core::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT;
    match store.load() {
        Ok(settings) => {
            let codex_home = elves_core::codex_home::codex_home_dir_for_settings(&settings)
                .to_string_lossy()
                .to_string();
            Ok(SettingsPayload {
                settings,
                settings_path,
                codex_home,
                proxy_port,
            })
        }
        Err(error) => {
            let fallback = BackendSettings::default();
            let codex_home = elves_core::codex_home::codex_home_dir_for_settings(&fallback)
                .to_string_lossy()
                .to_string();
            Err((
                format!("{error:#}"),
                SettingsPayload {
                    settings: fallback,
                    settings_path,
                    codex_home,
                    proxy_port,
                },
            ))
        }
    }
}

pub fn load_settings() -> CommandResult<SettingsPayload> {
    match settings_payload_value() {
        Ok(payload) => ok("设置已加载。", payload),
        Err((error, payload)) => failed(&format!("设置读取失败：{error}"), payload),
    }
}

pub async fn save_settings(settings: BackendSettings) -> CommandResult<SettingsPayload> {
    let store = SettingsStore::default();
    if let Err(error) = store.save(&settings) {
        let fallback = settings_payload_value().unwrap_or_else(|(_, payload)| payload);
        return failed(&format!("保存设置失败：{error:#}"), fallback);
    }

    let reloaded = match settings_payload_value() {
        Ok(payload) => payload,
        Err((error, payload)) => {
            return failed(&format!("保存后重新读取设置失败：{error}"), payload);
        }
    };

    // 同步收敛独立本地代理监听状态（拉起/切换局域网绑定/停止），不改写任何 CLI 配置文件。
    let mut sync_note = String::new();
    if let Ok(executable) = std::env::current_exe() {
        if let elves_core::local_proxy_service::SyncServiceOutcome::Failed(reason) =
            elves_core::local_proxy_service::sync_after_settings_change(
                &executable,
                &reloaded.settings,
            )
            .await
        {
            sync_note = format!(" 本地代理监听调整失败：{reason}");
        }
    }

    if sync_note.is_empty() {
        ok("配置已保存。", reloaded)
    } else {
        failed(&format!("配置已保存，但{sync_note}"), reloaded)
    }
}

/// 并发探测上游渠道支持的 4 种协议（Responses / Chat Completions / Anthropic / Gemini）。
pub async fn probe_relay_protocols(
    profile: RelayProfile,
    model: Option<String>,
) -> CommandResult<ProbeRelayProtocolsPayload> {
    let detected_at_ms = elves_core::proxy_log::current_timestamp_ms();
    match elves_core::gateway::detect::probe_upstream_protocols(&profile, model.as_deref()).await {
        Ok(endpoints) => {
            let supported_names = endpoints
                .iter()
                .filter(|item| item.supported)
                .map(|item| item.protocol.display_label())
                .collect::<Vec<_>>();
            let message = if supported_names.is_empty() {
                "四协议均未返回有效响应，请核对 Base URL、API Key 或自定义测试模型。".to_string()
            } else {
                format!("探测完成，可用协议：{}。", supported_names.join(" / "))
            };
            ok(
                &message,
                ProbeRelayProtocolsPayload {
                    detected_protocols: endpoints,
                    detected_at_ms,
                },
            )
        }
        Err(error) => failed(
            &format!("协议探测失败：{error:#}"),
            ProbeRelayProtocolsPayload {
                detected_protocols: Vec::new(),
                detected_at_ms,
            },
        ),
    }
}

pub fn load_ccs_providers() -> CommandResult<CcsProvidersPayload> {
    let db_path = elves_core::ccs_import::default_ccs_db_path();
    match elves_core::ccs_import::list_codex_providers_from_db(&db_path) {
        Ok(providers) => ok(
            &format!("已读取 {} 个 cc-switch 渠道。", providers.len()),
            CcsProvidersPayload {
                db_path: db_path.to_string_lossy().to_string(),
                providers,
            },
        ),
        Err(error) => failed(
            &format!("读取 cc-switch 渠道失败：{error:#}"),
            CcsProvidersPayload {
                db_path: db_path.to_string_lossy().to_string(),
                providers: Vec::new(),
            },
        ),
    }
}

pub fn import_ccs_providers() -> CommandResult<SettingsPayload> {
    let store = SettingsStore::default();
    let mut settings = match store.load() {
        Ok(settings) => settings,
        Err(error) => {
            let fallback = settings_payload_value().unwrap_or_else(|(_, payload)| payload);
            return failed(&format!("读取当前设置失败：{error:#}"), fallback);
        }
    };
    let providers = match elves_core::ccs_import::list_codex_providers_from_default_db() {
        Ok(items) => items,
        Err(error) => {
            let fallback = settings_payload_value().unwrap_or_else(|(_, payload)| payload);
            return failed(&format!("读取 cc-switch 数据失败：{error:#}"), fallback);
        }
    };

    let mut existing_identities = settings
        .relay_profiles
        .iter()
        .map(elves_core::ccs_import::imported_provider_identity)
        .collect::<HashSet<_>>();
    let mut existing_ids = settings
        .relay_profiles
        .iter()
        .map(|profile| profile.id.clone())
        .collect::<Vec<_>>();

    let mut imported = 0usize;
    for provider in &providers {
        let identity = elves_core::ccs_import::provider_identity_from_ccs(provider);
        if existing_identities.contains(&identity) {
            continue;
        }
        let profile = elves_core::ccs_import::relay_profile_from_ccs(provider, &existing_ids);
        existing_ids.push(profile.id.clone());
        existing_identities.insert(identity);
        settings.relay_profiles.push(profile);
        imported += 1;
    }

    if imported == 0 {
        let payload = settings_payload_value().unwrap_or_else(|(_, payload)| payload);
        return ok("没有需要新增的 cc-switch 渠道。", payload);
    }

    match store.save(&settings) {
        Ok(()) => match settings_payload_value() {
            Ok(payload) => ok(&format!("已导入 {imported} 个 cc-switch 渠道。"), payload),
            Err((error, payload)) => {
                failed(&format!("导入后重新读取设置失败：{error}"), payload)
            }
        },
        Err(error) => {
            let fallback = settings_payload_value().unwrap_or_else(|(_, payload)| payload);
            failed(&format!("保存导入的渠道失败：{error:#}"), fallback)
        }
    }
}

pub fn list_local_sessions() -> CommandResult<LocalSessionsPayload> {
    let home = saved_codex_home_dir();
    let db_paths = elves_core::codex_sqlite::codex_session_db_paths_from_home(&home);
    let mut sessions = Vec::new();
    let mut errors = Vec::new();
    let projectless_workspace_root = match elves_core::codex_home::projectless_workspace_root(&home)
    {
        Ok(path) => path.to_string_lossy().to_string(),
        Err(error) => {
            errors.push(format!("读取无项目任务文件夹失败：{error}"));
            String::new()
        }
    };
    for db_path in &db_paths {
        let adapter = local_session_adapter(db_path);
        match adapter.list_local_sessions() {
            Ok(mut items) => sessions.append(&mut items),
            Err(error) if db_path.exists() => {
                errors.push(format!("{}: {error}", db_path.to_string_lossy()));
            }
            Err(_) => {}
        }
    }
    sessions.sort_by(|left, right| {
        right
            .updated_at_ms
            .cmp(&left.updated_at_ms)
            .then_with(|| right.id.cmp(&left.id))
    });
    let mut seen_session_ids = HashSet::new();
    sessions.retain(|session| seen_session_ids.insert(session.id.clone()));
    let dominant_db_path = dominant_session_db_path(&sessions, &db_paths);
    let payload = LocalSessionsPayload {
        db_path: dominant_db_path,
        projectless_workspace_root,
        db_paths: db_paths
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect(),
        sessions,
    };
    if errors.is_empty() {
        ok(
            &format!("已读取 {} 个本地会话。", payload.sessions.len()),
            payload,
        )
    } else {
        failed(
            &format!("读取部分本地会话失败：{}", errors.join("; ")),
            payload,
        )
    }
}

pub fn delete_local_session(
    request: DeleteLocalSessionRequest,
) -> CommandResult<DeleteResult> {
    let session = match SessionRef::new(request.session_id.trim(), request.title.trim()) {
        Ok(session) => session,
        Err(error) => {
            return failed(
                &format!("会话标识无效：{error}"),
                DeleteResult {
                    status: DeleteStatus::Failed,
                    session_id: request.session_id,
                    message: error.to_string(),
                },
            );
        }
    };
    let db_paths = if let Some(path) = request.db_path.filter(|value| !value.trim().is_empty()) {
        vec![PathBuf::from(path)]
    } else {
        let home = match saved_codex_home_dir_for_write() {
            Ok(home) => home,
            Err(error) => {
                return failed(
                    &format!("{error:#}"),
                    DeleteResult {
                        status: DeleteStatus::Failed,
                        session_id: session.session_id.clone(),
                        message: format!("{error:#}"),
                    },
                );
            }
        };
        elves_core::codex_sqlite::codex_session_db_paths_from_home(&home)
    };
    let result = elves_data::delete_local_from_paths(db_paths, &session);
    let message = match result.status {
        DeleteStatus::LocalDeleted | DeleteStatus::ServerDeleted => "本地会话已删除。",
        DeleteStatus::Partial => "本地会话已删除，但部分记录清理失败。",
        DeleteStatus::NotFound => "未找到指定本地会话。",
        DeleteStatus::Failed => "本地会话删除失败。",
    };
    CommandResult {
        status: if matches!(
            result.status,
            DeleteStatus::LocalDeleted | DeleteStatus::ServerDeleted
        ) {
            "ok"
        } else {
            "failed"
        }
        .to_string(),
        message: message.to_string(),
        payload: result,
    }
}

fn local_session_adapter(db_path: &Path) -> elves_data::SQLiteStorageAdapter {
    elves_data::SQLiteStorageAdapter::new(db_path)
}

fn dominant_session_db_path(sessions: &[elves_data::LocalSession], db_paths: &[PathBuf]) -> String {
    let mut counts = BTreeMap::<String, usize>::new();
    for session in sessions {
        *counts.entry(session.db_path.clone()).or_default() += 1;
    }
    let max_count = counts.values().copied().max().unwrap_or_default();
    sessions
        .iter()
        .find(|session| counts.get(&session.db_path).copied() == Some(max_count))
        .map(|session| session.db_path.clone())
        .unwrap_or_else(|| {
            db_paths
                .first()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default()
        })
}

fn saved_codex_home_dir() -> PathBuf {
    let settings = SettingsStore::default()
        .load_or_last_good()
        .unwrap_or_default();
    elves_core::codex_home::codex_home_dir_for_settings(&settings)
}

fn saved_codex_home_dir_for_write() -> anyhow::Result<PathBuf> {
    SettingsStore::default()
        .load()
        .map(|settings| elves_core::codex_home::codex_home_dir_for_settings(&settings))
        .context("读取设置失败，无法确认 Codex 配置目录，未执行写入")
}

fn build_local_proxy_status_message(
    settings_load_error: Option<&str>,
    enabled: bool,
    startup_enabled: bool,
    listening: bool,
    lan_listening: bool,
    startup_error: Option<&str>,
) -> String {
    if let Some(error) = settings_load_error {
        return format!("无法读取代理设置（当前显示默认状态）：{error}");
    }
    if !enabled {
        "未启用本地代理或尚无可用上游渠道。".to_string()
    } else if lan_listening {
        "本地代理正在通过局域网监听。".to_string()
    } else if listening {
        "本地代理正在监听。".to_string()
    } else if !startup_enabled {
        "本地代理已就绪，但已关闭随 Elves 启动。".to_string()
    } else {
        startup_error
            .unwrap_or("本地代理已就绪，但当前未监听端口。")
            .to_string()
    }
}

fn log_local_proxy_status_change(event: &str, detail: Value) {
    static LAST: OnceLock<std::sync::Mutex<BTreeMap<String, Value>>> = OnceLock::new();
    let changed = {
        let mut last = LAST
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if last.get(event) == Some(&detail) {
            false
        } else {
            last.insert(event.to_owned(), detail.clone());
            true
        }
    };
    if changed {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(event, detail);
    }
}

pub async fn local_proxy_status() -> CommandResult<LocalProxyStatusPayload> {
    let (settings, settings_load_error) = match SettingsStore::default().load() {
        Ok(settings) => (settings, None),
        Err(error) => {
            let message = error.to_string();
            log_local_proxy_status_change(
                "manager.local_proxy_status_settings_load_failed",
                json!({ "message": message }),
            );
            (BackendSettings::default(), Some(message))
        }
    };

    let active_aggregate = settings.active_aggregate_relay_profile();
    let active_single = settings.active_single_relay_profile();
    let enabled = settings.active_relay_uses_protocol_proxy();
    let port = elves_core::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT;
    let listening = elves_core::ports::loopback_listener_is_running(port).await;
    let startup_enabled = settings.local_proxy_startup_enabled;
    let lan_listening = listening && elves_core::local_proxy_service::lan_listening();
    let lan_addresses = if lan_listening {
        elves_core::lan_proxy::lan_ipv4_addresses()
            .into_iter()
            .map(|address| address.to_string())
            .collect()
    } else {
        Vec::new()
    };

    let summaries = tokio::task::spawn_blocking(|| elves_core::proxy_log::read_summaries(200))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let latest_request_at_ms = summaries.first().map(|entry| entry.timestamp_ms);
    let recent_count = summaries.len();

    let (active_target_type, active_relay_id, active_relay_name, upstream_base_url) =
        if let Some(ref agg) = active_aggregate {
            let usable = settings.usable_aggregate_members(agg).len();
            (
                "aggregate".to_string(),
                agg.id.clone(),
                agg.name.clone(),
                format!("聚合路由组：{} / {} 个可用渠道", usable, agg.members.len()),
            )
        } else if let Some(ref single) = active_single {
            (
                "single".to_string(),
                single.id.clone(),
                single.name.clone(),
                single.base_url.clone(),
            )
        } else {
            (
                "none".to_string(),
                String::new(),
                "未选择路由目标".to_string(),
                String::new(),
            )
        };

    let startup_error = elves_core::local_proxy_service::last_error();
    let message = build_local_proxy_status_message(
        settings_load_error.as_deref(),
        enabled,
        startup_enabled,
        listening,
        lan_listening,
        startup_error.as_deref(),
    );

    log_local_proxy_status_change(
        "manager.local_proxy_status",
        json!({
            "enabled": enabled,
            "startupEnabled": startup_enabled,
            "listening": listening,
            "port": port,
            "activeTargetType": active_target_type,
            "activeRelayId": active_relay_id,
            "lanProxyEnabled": settings.lan_proxy_enabled,
            "settingsLoadError": settings_load_error
        }),
    );

    ok(
        &message,
        LocalProxyStatusPayload {
            enabled,
            startup_enabled,
            listening,
            host: "127.0.0.1".to_string(),
            port,
            lan_listening,
            lan_addresses,
            active_target_type,
            active_relay_id,
            active_relay_name,
            aggregate_relay_name: active_aggregate.map(|group| group.name),
            upstream_base_url,
            log_path: elves_core::proxy_log::default_log_path()
                .to_string_lossy()
                .to_string(),
            latest_request_at_ms,
            recent_count,
            settings_error: settings_load_error,
        },
    )
}

pub async fn read_local_proxy_logs(
    request: LocalProxyLogsRequest,
) -> CommandResult<LocalProxyLogsPayload> {
    let path = elves_core::proxy_log::default_log_path();
    let limit = request.limit.clamp(1, 1000);
    match tokio::task::spawn_blocking(move || elves_core::proxy_log::read_summaries(limit)).await {
        Ok(Ok(entries)) => ok(
            "本地代理日志已读取。",
            LocalProxyLogsPayload {
                path: path.to_string_lossy().to_string(),
                entries,
                limit,
            },
        ),
        Ok(Err(error)) => failed(
            &format!("读取本地代理日志失败：{error}"),
            LocalProxyLogsPayload {
                path: path.to_string_lossy().to_string(),
                entries: Vec::new(),
                limit,
            },
        ),
        Err(error) => failed(
            &format!("读取本地代理日志后台任务失败：{error}"),
            LocalProxyLogsPayload {
                path: path.to_string_lossy().to_string(),
                entries: Vec::new(),
                limit,
            },
        ),
    }
}

pub async fn read_local_proxy_log_detail(
    request: LocalProxyLogDetailRequest,
) -> CommandResult<LocalProxyLogDetailPayload> {
    let path = elves_core::proxy_log::default_log_path();
    match tokio::task::spawn_blocking(move || elves_core::proxy_log::find_record(&request.id)).await
    {
        Ok(Ok(entry)) => {
            let message = if entry.is_some() {
                "本地代理日志详情已读取。"
            } else {
                "未找到指定本地代理日志。"
            };
            ok(
                message,
                LocalProxyLogDetailPayload {
                    path: path.to_string_lossy().to_string(),
                    entry,
                },
            )
        }
        Ok(Err(error)) => failed(
            &format!("读取本地代理日志详情失败：{error}"),
            LocalProxyLogDetailPayload {
                path: path.to_string_lossy().to_string(),
                entry: None,
            },
        ),
        Err(error) => failed(
            &format!("读取本地代理日志详情后台任务失败：{error}"),
            LocalProxyLogDetailPayload {
                path: path.to_string_lossy().to_string(),
                entry: None,
            },
        ),
    }
}

pub async fn clear_local_proxy_logs() -> CommandResult<LocalProxyLogsPayload> {
    let path = elves_core::proxy_log::default_log_path();
    match tokio::task::spawn_blocking(elves_core::proxy_log::clear_records).await {
        Ok(Ok(())) => ok(
            "本地代理日志已清空。",
            LocalProxyLogsPayload {
                path: path.to_string_lossy().to_string(),
                entries: Vec::new(),
                limit: 0,
            },
        ),
        Ok(Err(error)) => failed(
            &format!("清空本地代理日志失败：{error}"),
            LocalProxyLogsPayload {
                path: path.to_string_lossy().to_string(),
                entries: Vec::new(),
                limit: 0,
            },
        ),
        Err(error) => failed(
            &format!("清空本地代理日志后台任务失败：{error}"),
            LocalProxyLogsPayload {
                path: path.to_string_lossy().to_string(),
                entries: Vec::new(),
                limit: 0,
            },
        ),
    }
}
