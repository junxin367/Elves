//! 独立代理管理器命令桥（纯多协议聚合网关 + 本地自定义上下文压缩，不读写 CLI 配置文件）。

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::OnceLock;

use elves_core::settings::{
    BackendSettings, DetectedProtocolEndpoint, RelayProfile, SettingsRevisionConflict,
    SettingsSnapshot, SettingsStore,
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
    /// 仅当成功读取/落盘到权威持久化快照时返回；磁盘损坏或不可读时省略，绝不以空默认配置冒充已落盘状态。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<BackendSettings>,
    pub settings_path: String,
    pub codex_home: String,
    pub proxy_port: u16,
    /// 内置默认上下文压缩提示词（用户留空覆盖时实际生效的提示词）。
    pub layered_compaction_default_prompt: &'static str,
    /// 与 `settings` 来自同一份原子文件字节的权威修订号，消除跨进程双向 TOCTOU。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeRelayProtocolsPayload {
    pub detected_protocols: Vec<DetectedProtocolEndpoint>,
    pub detected_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRelayModelsPayload {
    pub active_route_name: String,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcsProvidersPayload {
    pub db_path: String,
    pub providers: Vec<elves_core::ccs_import::CcsProviderImport>,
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

fn payload_from_snapshot(store: &SettingsStore, snapshot: SettingsSnapshot) -> SettingsPayload {
    let settings_path = store.path().to_string_lossy().to_string();
    let proxy_port = elves_core::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT;
    let codex_home = elves_core::codex_home::codex_home_dir_for_settings(&snapshot.settings)
        .to_string_lossy()
        .to_string();
    SettingsPayload {
        settings: Some(snapshot.settings),
        settings_path,
        codex_home,
        proxy_port,
        layered_compaction_default_prompt:
            elves_core::layered_compaction::DEFAULT_COMPACTION_PROMPT,
        revision: Some(snapshot.revision),
    }
}

fn unavailable_settings_payload(store: &SettingsStore) -> SettingsPayload {
    let settings_path = store.path().to_string_lossy().to_string();
    let proxy_port = elves_core::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT;
    let fallback = BackendSettings::default();
    let codex_home = elves_core::codex_home::codex_home_dir_for_settings(&fallback)
        .to_string_lossy()
        .to_string();
    SettingsPayload {
        settings: None,
        settings_path,
        codex_home,
        proxy_port,
        layered_compaction_default_prompt:
            elves_core::layered_compaction::DEFAULT_COMPACTION_PROMPT,
        revision: None,
    }
}

fn settings_payload_value() -> Result<SettingsPayload, (String, SettingsPayload)> {
    let store = SettingsStore::default();
    match store.load_with_revision() {
        Ok(snapshot) => Ok(payload_from_snapshot(&store, snapshot)),
        Err(error) => Err((format!("{error:#}"), unavailable_settings_payload(&store))),
    }
}

pub fn load_settings() -> CommandResult<SettingsPayload> {
    match settings_payload_value() {
        Ok(payload) => ok("设置已加载。", payload),
        Err((error, payload)) => failed(&format!("设置读取失败：{error}"), payload),
    }
}

/// 仅将独立代理管理器托管的字段合并写回 `settings.json`，保留磁盘上既有的
/// `harness`（含自定义 `desktopPort`）、`remoteAccess`、`codexHomePath` 及未知顶层扩展字段，
/// 避免管理器全量覆写抹除宿主机工作区或外部保留配置。
fn persist_manager_settings_with_expected_revision(
    store: &SettingsStore,
    settings: &BackendSettings,
    expected_revision: Option<&str>,
) -> anyhow::Result<SettingsSnapshot> {
    let payload = json!({
        "relayProfilesEnabled": settings.relay_profiles_enabled,
        "localProxyStartupEnabled": settings.local_proxy_startup_enabled,
        "lanProxyEnabled": settings.lan_proxy_enabled,
        "layeredCompactionEnabled": settings.layered_compaction_enabled,
        "layeredCompactionRetainRecentRoundEnabled": settings.layered_compaction_retain_recent_round_enabled,
        "layeredCompactionRetainTokens": settings.layered_compaction_retain_tokens,
        "layeredCompactionPromptOverride": settings.layered_compaction_prompt_override,
        "layeredCompactionModelOverrideEnabled": settings.layered_compaction_model_override_enabled,
        "layeredCompactionModelUsage": settings.layered_compaction_model_usage,
        "layeredCompactionModels": settings.layered_compaction_models,
        "layeredCompactionModel": settings.layered_compaction_model,
        "relayProfiles": settings.relay_profiles,
        "activeRelayId": settings.active_relay_id,
        "aggregateRelayProfiles": settings.aggregate_relay_profiles,
        "activeAggregateRelayId": settings.active_aggregate_relay_id,
    });
    store.transform_with_expected_revision(expected_revision, |_| Ok(Some(payload)))
}

#[cfg(test)]
fn persist_manager_settings(
    store: &SettingsStore,
    settings: &BackendSettings,
) -> anyhow::Result<BackendSettings> {
    persist_manager_settings_with_expected_revision(store, settings, None)
        .map(|snapshot| snapshot.settings)
}

pub async fn save_settings(
    settings: BackendSettings,
    expected_revision: &str,
) -> Result<CommandResult<SettingsPayload>, String> {
    let store = SettingsStore::default();
    let saved_snapshot = match persist_manager_settings_with_expected_revision(
        &store,
        &settings,
        Some(expected_revision),
    ) {
        Ok(snapshot) => snapshot,
        Err(error) if error.is::<SettingsRevisionConflict>() => {
            return Err(error.to_string());
        }
        Err(error) => {
            // 写盘未落盘的失败分支绝不回读磁盘最新 (settings, revision)，避免将外部新 revision 静默回填到前端破坏乐观锁。
            return Ok(failed(
                &format!("保存设置失败：{error:#}"),
                unavailable_settings_payload(&store),
            ));
        }
    };
    // 直接复用本次原子落盘返回的同源 `(settings, revision)`，避免随后异步代理同步（最长 2.5s）
    // 期间发生外部进程写盘导致把旧配置错配新 revision 进而静默覆盖外部写入。
    let synced_settings = saved_snapshot.settings.clone();
    let reloaded = payload_from_snapshot(&store, saved_snapshot);

    // 同步收敛独立本地代理监听状态（拉起/切换局域网绑定/停止），不改写任何 CLI 配置文件。
    let mut sync_note = String::new();
    if let Ok(executable) = std::env::current_exe() {
        if let elves_core::local_proxy_service::SyncServiceOutcome::Failed(reason) =
            elves_core::local_proxy_service::sync_after_settings_change(
                &executable,
                &synced_settings,
            )
            .await
        {
            sync_note = format!(" 本地代理监听调整失败：{reason}");
        }
    }

    if sync_note.is_empty() {
        Ok(ok("配置已保存。", reloaded))
    } else {
        Ok(failed(&format!("配置已保存，但{sync_note}"), reloaded))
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

pub fn import_ccs_providers(
    expected_revision: &str,
) -> Result<CommandResult<SettingsPayload>, String> {
    let store = SettingsStore::default();
    // 先只读查询 cc-switch 外部 SQLite，避免将慢速数据库查询夹在配置读取与写盘之间拉长 TOCTOU 窗口。
    let providers = match elves_core::ccs_import::list_codex_providers_from_default_db() {
        Ok(items) => items,
        Err(error) => {
            // 此时尚未校验 expected_revision 也未落盘，绝不回读磁盘最新快照，防止静默推进前端 revision 绕过乐观锁。
            return Ok(failed(
                &format!("读取 cc-switch 数据失败：{error:#}"),
                unavailable_settings_payload(&store),
            ));
        }
    };

    let mut imported = 0usize;
    let outcome = store.transform_with_expected_revision(Some(expected_revision), |current| {
        let mut relay_profiles = current.relay_profiles.clone();
        let mut existing_identities = relay_profiles
            .iter()
            .map(elves_core::ccs_import::imported_provider_identity)
            .collect::<HashSet<_>>();
        let mut existing_ids = relay_profiles
            .iter()
            .map(|profile| profile.id.clone())
            .collect::<Vec<_>>();

        for provider in &providers {
            let identity = elves_core::ccs_import::provider_identity_from_ccs(provider);
            if existing_identities.contains(&identity) {
                continue;
            }
            let profile = elves_core::ccs_import::relay_profile_from_ccs(provider, &existing_ids);
            existing_ids.push(profile.id.clone());
            existing_identities.insert(identity);
            relay_profiles.push(profile);
            imported += 1;
        }

        if imported == 0 {
            return Ok(None);
        }
        // 仅合并更新渠道列表，保留磁盘既有的 harness 配置与未知顶层字段。
        Ok(Some(json!({ "relayProfiles": relay_profiles })))
    });

    match outcome {
        Ok(snapshot) => {
            let message = if imported == 0 {
                "没有需要新增的 cc-switch 渠道。".to_string()
            } else {
                format!("已导入 {imported} 个 cc-switch 渠道。")
            };
            Ok(ok(&message, payload_from_snapshot(&store, snapshot)))
        }
        Err(error) if error.is::<SettingsRevisionConflict>() => Err(error.to_string()),
        Err(error) => Ok(failed(
            &format!("保存导入的渠道失败：{error:#}"),
            unavailable_settings_payload(&store),
        )),
    }
}

/// 拉取当前生效单渠道或聚合路由组全部可用成员的 `/v1/models` 列表（供「上下文压缩」页下拉选择独立压缩模型）。
pub async fn list_active_relay_models(
    force_refresh: bool,
) -> CommandResult<ActiveRelayModelsPayload> {
    let settings = match SettingsStore::default().load() {
        Ok(settings) => settings,
        Err(error) => {
            return failed(
                &format!("读取设置失败：{error:#}"),
                ActiveRelayModelsPayload {
                    active_route_name: String::new(),
                    models: Vec::new(),
                },
            );
        }
    };

    let (active_route_name, targets): (String, Vec<RelayProfile>) =
        if let Some(agg) = settings.active_aggregate_relay_profile() {
            let members = settings
                .usable_aggregate_members(&agg)
                .into_iter()
                .map(|(profile, _)| profile)
                .collect();
            (format!("聚合 · {}", agg.name), members)
        } else if let Some(single) = settings
            .active_single_relay_profile()
            .filter(|p| p.is_usable_upstream())
        {
            (single.name.clone(), vec![single])
        } else {
            return ok(
                "当前尚未配置可用的上游渠道，仍可手动输入模型名称。",
                ActiveRelayModelsPayload {
                    active_route_name: String::new(),
                    models: Vec::new(),
                },
            );
        };

    let cache = elves_core::gateway::global_gateway().models_cache();
    if force_refresh {
        cache.clear();
    }

    let mut models = BTreeSet::new();
    let mut errors = Vec::new();
    for profile in &targets {
        match cache.fetch_or_cached(profile).await {
            Ok((ids, _)) => {
                for id in ids {
                    let trimmed = id.trim();
                    if !trimmed.is_empty() {
                        models.insert(trimmed.to_string());
                    }
                }
            }
            Err(error) => {
                errors.push(format!("{}：{error:#}", profile.name));
            }
        }
    }

    let models: Vec<String> = models.into_iter().collect();
    let payload = ActiveRelayModelsPayload {
        active_route_name,
        models,
    };
    if !payload.models.is_empty() {
        ok(
            &format!("已读取 {} 个上游渠道模型。", payload.models.len()),
            payload,
        )
    } else if errors.is_empty() {
        ok("上游渠道未返回模型列表，可手动输入模型名称。", payload)
    } else {
        failed(
            &format!("拉取渠道模型失败（仍可手动输入）：{}", errors.join("；")),
            payload,
        )
    }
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

pub async fn local_proxy_status(include_summary: bool) -> CommandResult<LocalProxyStatusPayload> {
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
    // 状态查询走单次端口探测，避免代理未监听时固定空等 200ms 重试窗口。
    let listening = elves_core::ports::loopback_listener_is_running_once(port).await;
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

    // 仅在本地代理页（需要展示最近请求时间）时扫描摘要；默认渠道管理页首屏跳过 200 条日志读盘。
    let (latest_request_at_ms, recent_count) = if include_summary {
        let summaries = tokio::task::spawn_blocking(|| elves_core::proxy_log::read_summaries(200))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        (
            summaries.first().map(|entry| entry.timestamp_ms),
            summaries.len(),
        )
    } else {
        (None, 0)
    };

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persist_manager_settings_preserves_harness_desktop_port_and_unknown_top_level_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(
            &path,
            serde_json::to_vec_pretty(&json!({
                "settingsVersion": 2,
                "harness": { "desktopPort": 49876 },
                "codexHomePath": "D:/custom-codex",
                "remoteAccess": { "enabled": true, "bindHost": "127.0.0.1", "port": 45222 },
                "futureTopLevelExtension": { "flag": true, "items": [1, 2, 3] },
                "layeredCompactionPromptOverride": "EXISTING_OVERRIDE"
            }))
            .unwrap(),
        )
        .unwrap();

        let store = SettingsStore::new(path.clone());
        // 模拟管理器前端未携带 harness 与未知字段（反序列化后 harness.desktop_port 退回默认值 45223），
        // 且把压缩提示词覆盖改为空白字符串。
        let incoming = BackendSettings {
            relay_profiles_enabled: true,
            layered_compaction_enabled: true,
            layered_compaction_retain_recent_round_enabled: true,
            layered_compaction_retain_tokens: 32_000,
            layered_compaction_prompt_override: "   \n\t  ".to_string(),
            ..BackendSettings::default()
        };
        assert_eq!(
            incoming.harness.desktop_port,
            elves_core::settings::DEFAULT_DESKTOP_PORT
        );

        let saved = persist_manager_settings(&store, &incoming).unwrap();
        assert_eq!(saved.harness.desktop_port, 49876);
        assert_eq!(saved.codex_home_path, "D:/custom-codex");
        assert!(saved.layered_compaction_enabled);
        assert_eq!(saved.layered_compaction_retain_tokens, 32_000);
        assert!(saved.layered_compaction_prompt_override.is_empty());

        let raw: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(raw["harness"]["desktopPort"], 49876);
        assert_eq!(raw["futureTopLevelExtension"]["flag"], true);
        assert_eq!(raw["futureTopLevelExtension"]["items"], json!([1, 2, 3]));
        assert!(raw.get("layeredCompactionPromptOverride").is_none());
    }
}
