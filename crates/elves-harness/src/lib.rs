//! Harness：Elves 的独立执行、会话与管理产品。远程会话仅是可选的网页/Android 访问能力。
#![deny(clippy::await_holding_lock)]
mod controller_dispatch;
#[cfg(feature = "debug-edition")]
pub(crate) mod debug_flight_recorder;
mod http_api;
pub use elves_core::settings;
pub(crate) use http_api::{
    StaticWebAsset, authorized, canonical_item_image_sources, canonical_media_path_is_allowed,
    canonical_path_is_local, canonical_queue_image_sources, cookie_value, decode_data_image,
    eligible_image_path, if_none_match_matches, image_format_mime, is_static_web_asset_path,
    load_devices, markdown_attachment_sources, native_result, notification_thread_id,
    origin_matches_host, parse_enabled_instance_ids, read_json_or_default,
    register_remote_image_for_wsl, replace_item_inline_image_sources,
    replace_queue_inline_image_sources, request_host, resolve_eligible_media_path, scoped_router,
    strong_etag, validate_delete_thread_payload, validate_input_images,
    validate_merged_input_images, validate_queue_insert_anchor_payload, validate_send_mode_payload,
    workspace_context_with_policy, workspace_file_context, workspace_file_context_with_policy,
    workspace_identity, zrok_target,
};
pub use http_api::{access_addresses, web_router};
#[cfg(test)]
pub(crate) use http_api::{action, receipt, validate_notifications_response};
mod codex_server;
mod codex_service;
pub use elves_core::assets;
pub use elves_core::cli_wrapper;
pub use elves_core::codex_home;
pub use elves_core::codex_sqlite;
pub use elves_core::desktop_launch;
pub use elves_core::diagnostic_log;
pub use elves_core::lan_proxy;
pub use elves_core::local_proxy_service;
pub use elves_core::model_capabilities;
pub use elves_core::model_catalog;
pub use elves_core::paths;
pub use elves_core::ports;
pub use elves_core::process;
pub use elves_core::protocol_proxy;
pub use elves_core::proxy_log;
pub use elves_core::relay_config;
pub use elves_core::tool_runtime;
pub use elves_core::version;
pub use input_files::stage_desktop_files;
mod service_history;
mod service_transport;
mod turn_cache;
mod turn_list;
pub use elves_core::windows_create_hidden_process;
#[cfg(windows)]
pub use elves_core::windows_integration;
use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::io::{Cursor, Read, Write};
use std::net::SocketAddr;
use std::path::{Component, Path as FsPath, PathBuf, Prefix};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use anyhow::Context;
use async_trait::async_trait;
use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message as WebSocketMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Extension, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flate2::Compression;
use flate2::write::GzEncoder;
use futures_util::{SinkExt, stream};
use image::{ImageFormat, ImageReader, Limits};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, broadcast};

use crate::codex_service::{ServiceDispatchGuard, ServiceDispatchPermit};
use crate::settings::{RemoteAccessSettings, SettingsStore};

mod account_profile;
mod api_error;
pub(crate) use api_error::{ApiError, BACKEND_AUTH_REQUIRED_STATUS, sanitize_backend_api_error};
mod antigravity;
pub(crate) mod approval_view;
mod auth_runtime;
mod background_tasks;
mod browser;
mod cache;
mod channels;
mod claude;
mod codex;
mod codex_request_timing;
mod compaction_facts;
mod context_usage;
mod conversation_naming;
mod credentials;
mod desktop;
mod desktop_images;
mod desktop_remote_access;
mod diagnostics;
mod document_preview;
pub(crate) mod execution;
mod extension_store;
mod frp_recovery;
mod frp_tunnel;
mod generation_metrics;
mod image_adapter;
mod image_preview;
mod input_files;
mod instance_settings;
mod instances;
mod isolated_inference;
mod item_ref;
mod keyed_locks;
mod local_proof;
mod mcp;
mod memory_report;
mod model_catalog_cache;
mod ngrok_tunnel;
mod open_in;
mod permissions;
mod preferences;
mod primary_route;
mod prompt_optimization;
mod public_prices;
mod public_sanitize;
pub(crate) mod queue_edit;
mod queue_input;
mod quota_snapshot;
mod quote_refs;
mod receipts;
mod recent_priority;
mod request_metrics;
mod runtime_contexts;
mod scheduled_messages;
mod send_timing;
mod session_command_guard;
mod session_deletion;
mod session_metrics;
pub use codex_request_timing::{CODEX_TIMING_HOOK_ARG, run_codex_timing_hook};
mod session_metrics_cost;
mod session_store_bridge;
mod session_warm;
mod shared_settings;
mod skills;
mod storage;
pub mod storage_upgrade;
#[cfg(windows)]
mod terminal_launch;

pub mod managed_hooks;
mod service;
mod video;
mod workspace;
pub(crate) mod wsl_gateway;
mod wsl_python;
pub(crate) mod wsl_sidecar;
mod wsl_worker;
mod zrok_tunnel;
pub use claude::{CLAUDE_HOST_ARG, run_claude_host_process};
#[cfg(test)]
use credentials::lock_access_key_store;
use credentials::{AccessKey, AccessKeyStore};
pub use credentials::{access_credentials_status, configure_access_key};
pub use elves_core::harness_callbacks::{
    AGY_STATUSLINE_SINK_ARG, MANAGED_HOOK_EXEC_ARG, run_agy_statusline_sink, run_managed_hook_stdio,
};
pub use frp_tunnel::program_directory as frp_program_directory;
pub use managed_hooks::{UNINSTALL_MANAGED_HOOKS_ARG, run_uninstall_managed_hooks_for_installer};
#[cfg(not(windows))]
pub use service::stop_owned_unix_service_fallback;
pub use service::{
    ClientShutdownReport, commit_relaunch_service_detach, detach_owned_service_job,
    ensure_running as ensure_service_running, owns_service, prepare_relaunch_service_detach,
    prepare_shutdown as prepare_service_shutdown,
    prepare_shutdown_status as prepare_service_shutdown_status, rollback_relaunch_service_detach,
    run as run_service, set_service_executable, stop_clients_for_installer,
    supervise_desktop_service,
};
use zrok_tunnel::ZrokTunnelService;

// 用户要求加快编译：网页字节统一由 elves-assets 内嵌，Harness 与客户端不再重复生成资源表。
// 缓存恢复页仍独立提供为 no-store；远程管理权限继续由本服务校验。
const COOKIE_NAME: &str = "elves_device";
const HARNESS_READ_GUIDANCE: &str = "Harness 执行引擎暂时不可用，请稍后重试。";
const MAX_DEVICES: usize = 32;
// 回执上限与保留规则见 receipts.rs（7 天完整结果、之后精简、超限淘汰最旧的已处理回执）。
use receipts::MAX_RECEIPTS;
const MAX_REMOTE_IMAGES: usize = 1_024;
const MAX_REMOTE_INLINE_IMAGE_BYTES: usize = 64 * 1024 * 1024;
const MAX_REMOTE_IMAGE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_REMOTE_IMAGE_DIMENSION: u32 = 16_384;
const MAX_REMOTE_IMAGE_PIXELS: u64 = 100_000_000;
// 用户要求 Codex/Claude 单条固定最多 8 张，含队列保留与新增；字节额度仅适用于内联图片。
const MAX_INPUT_IMAGE_COUNT: usize = 8;
const MAX_INPUT_IMAGE_BYTES: usize = 5 * 1024 * 1024;
const MAX_INPUT_IMAGES_TOTAL_BYTES: usize = 12 * 1024 * 1024;
// 原有图片最多 12 MiB，新增本地文件/目录另限 12 MiB；base64 为 4/3，再为目录清单和消息保留 4 MiB。
const MAX_ACTION_BODY_BYTES: usize = 36 * 1024 * 1024;
static CONTROLLER: OnceLock<Arc<HarnessController>> = OnceLock::new();
// 安装器只对“明确仍在执行”的结果重试；连接断开、旧服务和未知结果继续中止，避免覆盖运行中的程序。
pub const SERVICE_SHUTDOWN_BUSY_EXIT_CODE: i32 = 10;
static STARTUP_ERROR: OnceLock<std::sync::Mutex<Option<String>>> = OnceLock::new();
static WEB_ASSETS: OnceLock<HashMap<&'static str, StaticWebAsset>> = OnceLock::new();

#[cfg(test)]
#[async_trait]
pub(crate) trait TestRemoteBackend: Send + Sync {
    async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value>;

    async fn call_authorized(
        &self,
        action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        authorization.check().await?;
        self.call(action, payload).await
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Device {
    id: String,
    name: String,
    token_hash: String,
    created_at_ms: u64,
    expires_at_ms: u64,
    last_seen_at_ms: u64,
    #[serde(default)]
    key_id: String,
    #[serde(default)]
    #[serde(alias = "quickTunnelOrigin")]
    public_origin: Option<String>,
    // 用户要求按持久随机客户端标识去重；仅存摘要，不能用它代替 Cookie/密钥或按 IP、UA 合并设备。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    client_id_hash: String,
}

impl Device {
    fn public(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "createdAtMs": self.created_at_ms,
            "expiresAtMs": self.expires_at_ms, "lastSeenAtMs": self.last_seen_at_ms
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    device_id: String,
    request_id: String,
    payload_hash: String,
    created_at_ms: u64,
    state: String,
    result: Option<Value>,
    /// 超过 7 天后结果已精简（只留简短字段）；旧版本按未知字段忽略。规则见 receipts.rs。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    compacted: bool,
}

#[derive(Default)]
pub(crate) struct AuthState {
    devices: Vec<Device>,
    access_key: Option<AccessKey>,
    login_locked: bool,
    login_storage_failed_for: Option<String>,
    receipts: HashMap<String, Receipt>,
}

impl AuthState {
    pub(crate) fn is_active_remote_device(&self, device: &Device) -> bool {
        device.expires_at_ms > elves_core::now_ms()
            && self
                .access_key
                .as_ref()
                .is_some_and(|key| device.key_id == key.id)
    }

    fn resolve_device<'a>(
        &'a self,
        desktop: Option<&'a Device>,
        id: &str,
        key_id: Option<&str>,
    ) -> Option<&'a Device> {
        let matches = |device: &&Device| {
            device.id == id && key_id.is_none_or(|key_id| device.key_id == key_id)
        };
        // Elves 本机身份独立保存；队列、命名与回执恢复不能要求它存在于远程设备清单。
        desktop
            .filter(|device| device.key_id == desktop::DEVICE_KEY_ID)
            .filter(matches)
            .or_else(|| {
                self.devices
                    .iter()
                    .find(|device| matches(device) && self.is_active_remote_device(device))
            })
    }
}

#[derive(Clone, Copy)]
pub(crate) struct AccessPolicy {
    enabled: bool,
    read_only: bool,
    allow_approvals: bool,
}

impl Default for AccessPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            read_only: true,
            allow_approvals: false,
        }
    }
}

#[derive(Clone)]
pub struct HarnessAuthorization {
    controller: Arc<HarnessController>,
    device: Device,
    write_action: Option<String>,
    request_id: Option<String>,
    /// 该请求是否经由 Elves 本机桌面通道授权（统一 `PathAccessPolicy` 桌面/远程真源）。
    desktop_channel: bool,
}

impl HarnessAuthorization {
    pub(crate) fn is_desktop_channel(&self) -> bool {
        self.desktop_channel && self.device.key_id == desktop::DEVICE_KEY_ID
    }

    pub async fn check(&self) -> anyhow::Result<()> {
        self.prepare_dispatch().await?.commit(|| Ok(()))
    }

    async fn prepare_dispatch(&self) -> anyhow::Result<HarnessDispatchPermit> {
        let (expires_at_ms, auth_guard, key_store, desktop_guard, key_changed) = self
            .controller
            .auth
            .prepare_dispatch_permit(&self.controller.state_dir, &self.device)
            .await?
            .into_parts();
        if key_changed {
            self.controller
                .publish_event(json!({"method":"remote/authorizationChanged"}));
        }
        Ok(HarnessDispatchPermit {
            authorization: self.clone(),
            expires_at_ms,
            _auth: auth_guard,
            _key_store: key_store,
            _desktop: desktop_guard,
        })
    }
}

#[async_trait]
impl ServiceDispatchGuard for HarnessAuthorization {
    async fn prepare_dispatch(&self) -> anyhow::Result<Box<dyn ServiceDispatchPermit>> {
        Ok(Box::new(
            HarnessAuthorization::prepare_dispatch(self).await?,
        ))
    }
}

struct HarnessDispatchPermit {
    authorization: HarnessAuthorization,
    expires_at_ms: u64,
    _auth: Option<tokio::sync::OwnedMutexGuard<AuthState>>,
    _key_store: Option<AccessKeyStore>,
    _desktop: Option<tokio::sync::OwnedMutexGuard<Option<Device>>>,
}

impl ServiceDispatchPermit for HarnessDispatchPermit {
    fn commit(
        self: Box<Self>,
        dispatch: Box<dyn FnOnce() -> anyhow::Result<()> + Send>,
    ) -> anyhow::Result<()> {
        // 原生执行引擎在同步入队前复核所属本机或远程授权锁与当前策略。
        (*self).commit(dispatch)
    }
}

impl HarnessDispatchPermit {
    fn commit<T>(self, send: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
        let controller = &self.authorization.controller;
        if self.authorization.device.key_id == desktop::DEVICE_KEY_ID {
            if controller.tunnel.is_closing() || !controller.auth.is_desktop_running() {
                return Err(ApiError::new(503, "Harness 本机入口已停止").into());
            }
            return send();
        }
        controller.auth.commit_remote_dispatch(
            controller.tunnel.is_closing(),
            controller.tunnel.is_running(),
            self.expires_at_ms,
            self.authorization.write_action.as_deref(),
            send,
        )
    }
}

#[derive(Clone)]
struct RegisteredImage {
    source: RegisteredImageSource,
}

#[derive(Clone)]
enum RegisteredImageSource {
    Path(PathBuf),
    Inline {
        bytes: Arc<[u8]>,
        mime: &'static str,
    },
}

#[derive(Clone)]
struct LoadedImage {
    bytes: Vec<u8>,
    mime: &'static str,
}

#[derive(Default)]
pub(crate) struct ImageRegistry {
    images: HashMap<String, RegisteredImage>,
    paths: HashMap<PathBuf, String>,
    order: VecDeque<String>,
    inline_bytes: usize,
}

impl ImageRegistry {
    fn evict_for_insert(&mut self, incoming_inline_bytes: Option<usize>) {
        while self.images.len() >= MAX_REMOTE_IMAGES
            || incoming_inline_bytes.is_some_and(|bytes| {
                self.inline_bytes.saturating_add(bytes) > MAX_REMOTE_INLINE_IMAGE_BYTES
            })
        {
            let Some(expired_id) = self.order.pop_front() else {
                break;
            };
            if let Some(image) = self.images.remove(&expired_id) {
                match image.source {
                    RegisteredImageSource::Path(path) => {
                        self.paths.remove(&path);
                    }
                    RegisteredImageSource::Inline { bytes, .. } => {
                        self.inline_bytes = self.inline_bytes.saturating_sub(bytes.len());
                    }
                }
            }
        }
    }

    fn register(&mut self, path: PathBuf) -> String {
        if let Some(id) = self.paths.get(&path).cloned() {
            if let Some(position) = self.order.iter().position(|entry| entry == &id) {
                self.order.remove(position);
            }
            self.order.push_back(id.clone());
            return id;
        }
        self.evict_for_insert(None);
        let id = loop {
            let id = random_token();
            if !self.images.contains_key(&id) {
                break id;
            }
        };
        self.paths.insert(path.clone(), id.clone());
        self.images.insert(
            id.clone(),
            RegisteredImage {
                source: RegisteredImageSource::Path(path),
            },
        );
        self.order.push_back(id.clone());
        id
    }

    fn register_inline(&mut self, bytes: Vec<u8>, mime: &'static str) -> String {
        let id = elves_core::sha256_hex(&bytes);
        if self.images.contains_key(&id) {
            if let Some(position) = self.order.iter().position(|entry| entry == &id) {
                self.order.remove(position);
            }
            self.order.push_back(id.clone());
            return id;
        }
        self.evict_for_insert(Some(bytes.len()));
        self.inline_bytes += bytes.len();
        self.images.insert(
            id.clone(),
            RegisteredImage {
                source: RegisteredImageSource::Inline {
                    bytes: bytes.into(),
                    mime,
                },
            },
        );
        self.order.push_back(id.clone());
        id
    }
}

pub(crate) struct LiveService {
    settings: Option<RemoteAccessSettings>,
    handle: Option<axum_server::Handle<std::net::SocketAddr>>,
    server: Option<tokio::task::JoinHandle<()>>,
    pump: Option<tokio::task::JoinHandle<()>>,
    error: Option<String>,
    zrok: ZrokTunnelService,
    ngrok: ngrok_tunnel::NgrokTunnelService,
    frp: Option<frp_tunnel::Running>,
    frp_start: Option<tokio::task::JoinHandle<anyhow::Result<frp_tunnel::Running>>>,
    frp_error: Option<String>,
    frp_retry_at: u64,
}

pub struct HarnessController {
    // 用户要求同一 Harness 统一存储；持有目录使用锁，安装迁移必须等全部使用者退出。
    _storage: storage::Database,
    state_dir: PathBuf,
    diagnostic_logger: crate::diagnostic_log::DiagnosticLogger,
    pub(crate) engines: runtime_contexts::EngineRegistry,
    pub(crate) auth: runtime_contexts::AuthRuntime,
    pub(crate) tunnel: runtime_contexts::TunnelRuntime,
    pub(crate) workspace: runtime_contexts::WorkspaceRuntime,
}

/// 统一配置本机工作区、远程网页、FRP 隧道与后台管理服务的 HTTP/1.1 与 HTTP/2 参数：
/// 1) HTTP/1.1 keep-alive 保持 95s 请求头等待超时（高于公网隧道/反代常见 90s 空闲池阈值，避免复用连接被提前回收）；
/// 2) HTTP/2 启用自适应流控窗口与 20s PING / 30s 超时探活，及时发现 NAT/隧道死链；
/// 3) 不开启 RFC 8441 Extended CONNECT，保持 WebSocket 走通用 HTTP/1.1 Upgrade 兼容各类反代与隧道。
pub(crate) fn configure_http_server<A, Acc>(server: &mut axum_server::Server<A, Acc>)
where
    A: axum_server::Address,
{
    let builder = server.http_builder();
    builder
        .http1()
        .keep_alive(true)
        .timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(Duration::from_secs(95));
    builder
        .http2()
        .timer(hyper_util::rt::TokioTimer::new())
        .adaptive_window(true)
        .keep_alive_interval(Some(Duration::from_secs(20)))
        .keep_alive_timeout(Duration::from_secs(30))
        .max_concurrent_streams(256);
}

impl HarnessController {
    /// 各实例的永久删除保护回执：统一委托给 `EngineRegistry`。
    async fn protected_delete_receipts(&self) -> std::collections::HashSet<String> {
        self.engines.protected_delete_receipts().await
    }

    /// 用各实例保存的删除记录恢复被淘汰或结果未知的删除回执：统一委托给 `EngineRegistry`。
    async fn recover_delete_receipt(&self, receipt: &Receipt, value: Value) -> Value {
        self.engines.recover_delete_receipt(receipt, value).await
    }

    pub fn new(state_dir: PathBuf) -> anyhow::Result<Arc<Self>> {
        // 启动时清扫异常退出遗留的隔离推理运行目录（codex / claude）。
        isolated_inference::cleanup_stale_dirs(&state_dir);
        let storage = storage::Database::open(&state_dir)?;
        let diagnostic_logger = crate::diagnostic_log::DiagnosticLogger::default();
        let auth = runtime_contexts::AuthRuntime::load(&state_dir)?;
        let tunnel = runtime_contexts::TunnelRuntime::new(&state_dir)?;
        let engines = runtime_contexts::EngineRegistry::new(
            &state_dir,
            storage.clone(),
            diagnostic_logger.clone(),
        )?;
        let controller = Arc::new(Self {
            _storage: storage,
            diagnostic_logger,
            engines,
            auth,
            state_dir,
            tunnel,
            workspace: runtime_contexts::WorkspaceRuntime::new(),
        });
        controller
            .engines
            .attach_controller(Arc::downgrade(&controller));
        Ok(controller)
    }

    pub(crate) fn diagnostic_logger(&self) -> crate::diagnostic_log::DiagnosticLogger {
        self.diagnostic_logger.clone()
    }

    #[cfg(test)]
    fn with_test_backend(
        native: Arc<dyn TestRemoteBackend>,
        state_dir: PathBuf,
    ) -> anyhow::Result<Arc<Self>> {
        let controller = Self::new(state_dir)?;
        // 仅隔离接口测试可替换服务结果；正式程序没有可注入的桌面执行后端。
        let _ = controller.engines.set_test_backend(native);
        Ok(controller)
    }

    fn public_origin(&self) -> Option<String> {
        self.tunnel.public_origin()
    }

    fn thread_wsl_distribution(&self, thread_id: Option<&str>) -> Option<String> {
        let tid = thread_id?.trim();
        if tid.starts_with("claude-") {
            self.engines.claude().session_wsl_distribution(tid)
        } else if tid.starts_with("antigravity-") {
            self.engines.antigravity().session_wsl_distribution(tid)
        } else {
            None
        }
    }

    fn attach_item_images_for_thread(&self, item: &mut Value, thread_id: Option<&str>) {
        let wsl_distro = self.thread_wsl_distribution(thread_id);
        video::attach_item(self, item, wsl_distro.as_deref());
        self.attach_item_files(item);
        // OPT-011：在内存 LRU 缓存中按 (threadId, 规范化正文 sha256) 投影轻量引用元数据，
        // 绝不阻塞热路径查 SQLite，且严禁覆写旧前端消费的 `displayText`。
        self.engines.quote_refs().attach_item(thread_id, item);
        self.workspace
            .attach_item_images_for_wsl(item, wsl_distro.as_deref());
    }

    fn attach_item_files(&self, item: &mut Value) {
        if item["type"] != "userMessage" {
            return;
        }
        let bridged = input_files::project_file_message(&self.state_dir, item);
        let mut has_fresh_base = bridged;
        if !bridged {
            let content_slice = item["content"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            let historical_entries = content_slice
                .iter()
                .filter(|content| content["type"] == "text")
                .filter_map(|content| content["text"].as_str())
                .flat_map(input_files::parse_mentioned_file_entries)
                .collect::<Vec<_>>();
            if !historical_entries.is_empty() {
                let historical = input_files::filter_mentioned_file_entries_against_images(
                    historical_entries,
                    content_slice,
                );
                // Codex App 历史消息把附件写在用户正文的兼容块中；保留原正文供模型和编辑使用，
                // 另提供独立附件列表供各端按文件芯片显示，不能再把路径当普通正文渲染。
                // 当兼容块中的条目全部是同消息图片附件时显式写 []，防止前端合并层保留旧快照里的重复文件胶囊。
                item["fileAttachments"] = Value::Array(historical);
                has_fresh_base = true;
            }
        }
        let external_media_chips: Vec<Value> = item["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|part| part["type"] == "mention" && part["externalAcpMedia"] == true)
            .filter_map(|part| {
                let name = part["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?;
                let mut chip = json!({
                    "kind": part["kind"].as_str().unwrap_or("file"),
                    "name": name,
                    "path": "",
                });
                if let Some(mime) = part["mime"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    chip["mime"] = json!(mime);
                }
                Some(chip)
            })
            .collect();
        if !external_media_chips.is_empty() {
            if has_fresh_base && let Some(existing) = item["fileAttachments"].as_array_mut() {
                existing.extend(external_media_chips);
            } else {
                item["fileAttachments"] = Value::Array(external_media_chips);
            }
        }
        for content in item["content"].as_array_mut().into_iter().flatten() {
            if content["type"] != "mention" || content["kind"].is_string() {
                continue;
            }
            let Some(path) = content["path"].as_str() else {
                continue;
            };
            // OPT-046（S-04）：读取停机 WSL 历史时拦截 \\wsl.localhost / \\wsl$ UNC 路径的 symlink_metadata，防止 9P 误唤醒。
            if crate::wsl_gateway::guard_wsl_unc_path_sync(
                std::path::Path::new(path),
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .is_err()
            {
                continue;
            }
            let kind = std::fs::symlink_metadata(path)
                .ok()
                .map(|metadata| if metadata.is_dir() { "folder" } else { "file" });
            if let Some(kind) = kind {
                content["kind"] = json!(kind);
            }
        }
    }

    fn attach_queue_message_images(&self, message: &mut Value) {
        self.workspace.attach_queue_message_images(message);
    }

    fn attach_queue_images(&self, value: &mut Value) {
        // 取回回执、单条入队摘要和重启恢复摘要也要登记图片；本机原图不能仅在可见队列中可读。
        // 同步覆盖 Claude（/params/thread/queued*）与 Antigravity（/queuedMessage）的嵌套事件和回执路径。
        for pointer in [
            "/message",
            "/params/message",
            "/result/message",
            "/queuedMessage",
            "/params/queuedMessage",
            "/result/queuedMessage",
        ] {
            if let Some(message) = value.pointer_mut(pointer) {
                self.attach_queue_message_images(message);
            }
        }
        for pointer in [
            "/queuedEdits",
            "/thread/queuedEdits",
            "/params/queuedEdits",
            "/params/thread/queuedEdits",
            "/result/queuedEdits",
            "/result/thread/queuedEdits",
        ] {
            for edit in value
                .pointer_mut(pointer)
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                if let Some(message) = edit.get_mut("message") {
                    self.attach_queue_message_images(message);
                }
            }
        }
        for pointer in [
            "/queuedMessages",
            "/thread/queuedMessages",
            "/params/queuedMessages",
            "/params/thread/queuedMessages",
            "/result/queuedMessages",
            "/result/thread/queuedMessages",
        ] {
            for message in value
                .pointer_mut(pointer)
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                self.attach_queue_message_images(message);
            }
        }
    }

    fn attach_history_images(&self, value: &mut Value) {
        let inferred = value["threadId"].as_str().map(str::to_owned);
        self.attach_history_images_for_thread(inferred.as_deref(), value);
    }

    fn attach_turn_images_for_thread(&self, turn: &mut Value, thread_id: Option<&str>) {
        // 兼容 history 扁平轮次（turn.items）与 turnsAround 的 StoredTurn 形态（turn.payload.items）。
        if let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) {
            for item in items {
                self.attach_item_images_for_thread(item, thread_id);
            }
            return;
        }
        if let Some(items) = turn
            .get_mut("payload")
            .and_then(|payload| payload.get_mut("items"))
            .and_then(Value::as_array_mut)
        {
            for item in items {
                self.attach_item_images_for_thread(item, thread_id);
            }
        }
    }

    fn attach_history_images_for_thread(&self, thread_id: Option<&str>, value: &mut Value) {
        let resolved = thread_id
            .filter(|id| !id.is_empty())
            .or_else(|| value["threadId"].as_str().filter(|id| !id.is_empty()))
            .map(str::to_owned);
        if let Some(tid) = resolved.as_deref() {
            // 仅在 blocking 历史读取路径按需将目标会话的旁路引用索引懒加载到内存 LRU 缓存。
            self.engines.quote_refs().ensure_thread_loaded(tid);
        }
        if value.get("scope").and_then(Value::as_str) == Some("items") {
            for item in value
                .get_mut("data")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                self.attach_item_images_for_thread(item, resolved.as_deref());
            }
            return;
        }
        for key in ["data", "turns"] {
            for turn in value
                .get_mut(key)
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                self.attach_turn_images_for_thread(turn, resolved.as_deref());
            }
        }
    }

    fn attach_event_images(&self, event: &mut Value) {
        self.attach_queue_images(event);
        let event_thread_id = event
            .pointer("/params/threadId")
            .and_then(Value::as_str)
            .or_else(|| {
                event
                    .pointer("/params/turn/threadId")
                    .and_then(Value::as_str)
            })
            .or_else(|| event.pointer("/params/thread/id").and_then(Value::as_str))
            .map(str::to_owned);
        for item in event
            .pointer_mut("/params/turn/items")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            self.attach_item_images_for_thread(item, event_thread_id.as_deref());
        }
        if event.pointer("/params/preview") != Some(&Value::Bool(true)) {
            for turn in event
                .pointer_mut("/params/turns")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                for item in turn["items"].as_array_mut().into_iter().flatten() {
                    self.attach_item_images_for_thread(item, event_thread_id.as_deref());
                }
            }
        }
        if !matches!(
            event["method"].as_str(),
            Some("item/started" | "item/updated" | "item/completed")
        ) {
            return;
        }
        if let Some(item) = event.pointer_mut("/params/item") {
            self.attach_item_images_for_thread(item, event_thread_id.as_deref());
        }
    }

    fn attach_response_images(&self, value: &mut Value) {
        self.attach_queue_images(value);
        let response_thread_id = value["threadId"]
            .as_str()
            .or_else(|| value["conversationId"].as_str())
            .or_else(|| value.pointer("/result/threadId").and_then(Value::as_str))
            .or_else(|| {
                value
                    .pointer("/result/conversationId")
                    .and_then(Value::as_str)
            })
            .map(str::to_owned);
        if let Some(item) = value.get_mut("item") {
            self.attach_item_images_for_thread(item, response_thread_id.as_deref());
        }
        if let Some(result) = value.get_mut("result") {
            self.attach_queue_images(result);
            if let Some(item) = result.get_mut("item") {
                self.attach_item_images_for_thread(item, response_thread_id.as_deref());
            }
        }
    }

    fn registered_image(&self, id: &str) -> Option<RegisteredImage> {
        self.workspace.registered_image(id)
    }

    async fn save_devices(&self, state: &AuthState) -> anyhow::Result<()> {
        runtime_contexts::AuthRuntime::save_devices_file(&self.state_dir, state).await
    }

    async fn reload_access_key(&self) -> anyhow::Result<bool> {
        let (has_key, changed) = self.auth.reload_access_key(&self.state_dir).await?;
        if changed {
            self.publish_event(json!({"method":"remote/authorizationChanged"}));
        }
        Ok(has_key)
    }

    fn publish_access_policy(&self, settings: &RemoteAccessSettings) {
        self.auth.publish_access_policy(settings);
    }

    fn accepting_requests(&self) -> bool {
        !self.tunnel.is_closing()
            && (self.auth.is_desktop_running()
                || (self.tunnel.is_running() && self.auth.access_policy().enabled))
    }

    fn authorization(
        self: &Arc<Self>,
        device: Device,
        write_action: Option<&str>,
    ) -> HarnessAuthorization {
        let desktop_channel =
            device.key_id == desktop::DEVICE_KEY_ID && self.auth.is_desktop_running();
        HarnessAuthorization {
            controller: self.clone(),
            device,
            write_action: write_action.map(str::to_owned),
            request_id: None,
            desktop_channel,
        }
    }

    fn authorization_with_channel(
        self: &Arc<Self>,
        device: Device,
        write_action: Option<&str>,
        desktop_channel: bool,
    ) -> HarnessAuthorization {
        HarnessAuthorization {
            controller: self.clone(),
            desktop_channel: desktop_channel && device.key_id == desktop::DEVICE_KEY_ID,
            device,
            write_action: write_action.map(str::to_owned),
            request_id: None,
        }
    }

    async fn resolve_device(&self, id: &str, key_id: Option<&str>) -> Option<Device> {
        self.auth.resolve_device(id, key_id).await
    }

    async fn access_key_snapshot(
        &self,
    ) -> anyhow::Result<(AccessKeyStore, Option<AccessKey>, bool)> {
        runtime_contexts::AuthRuntime::load_access_key_snapshot(&self.state_dir).await
    }

    fn sync_access_key(&self, auth: &mut AuthState, key: Option<AccessKey>, locked: bool) {
        if runtime_contexts::AuthRuntime::apply_access_key_sync(auth, key, locked) {
            self.publish_event(json!({"method":"remote/authorizationChanged"}));
        }
    }

    async fn device_active(&self, id: &str) -> bool {
        if self.auth.is_desktop_device_id(id).await {
            return !self.tunnel.is_closing();
        }
        if !self.tunnel.is_running() || !self.auth.access_policy().enabled {
            return false;
        }
        match self.auth.sync_access_key_if_stale(&self.state_dir).await {
            Ok(changed) => {
                if changed {
                    self.publish_event(json!({"method":"remote/authorizationChanged"}));
                }
            }
            Err(()) => return false,
        }
        self.auth.is_remote_device_valid(id, None).await
    }

    async fn prune_stale_public_devices(&self) {
        let Some(current_origin) = self.public_origin() else {
            return;
        };
        if self
            .auth
            .prune_stale_public_devices(&self.state_dir, &current_origin)
            .await
        {
            self.publish_event(json!({"method":"remote/authorizationChanged"}));
        }
    }

    /// 写一条内存观测诊断（规则见 memory_report.rs）。各模块只在自己的锁内计数后立即释放，不复制正文，
    /// 也不同时持有两把锁；只记录数量和大小，不写会话内容、回执结果或设备信息。
    async fn report_memory_usage(&self) {
        let (devices, receipts) = self.auth.memory_usage_snapshot().await;
        let (images, image_previews) = self.workspace.memory_usage_snapshot();
        let (claude_stats, codex_stats, antigravity_stats) = self.engines.memory_stats().await;
        let detail = json!({
            "process":memory_report::process_memory(),
            "devices":devices,
            "receipts":receipts,
            "claude":claude_stats,
            "codex":codex_stats,
            "antigravity":antigravity_stats,
            "images":images,
            "imagePreviews":image_previews,
            "stateFiles":memory_report::state_file_sizes(&self.state_dir),
            "sharedCaches":cache::metrics(),
            "storageRecords":self._storage.counts().unwrap_or_else(|error| json!({"error":format!("{error:#}")})),
        });
        let _ = crate::diagnostic_log::append_diagnostic_log("harness.memory_usage", detail);
    }

    pub async fn reconcile(self: &Arc<Self>, mut settings: RemoteAccessSettings) {
        if self.tunnel.is_shutdown_complete() {
            return;
        }
        if self.tunnel.is_closing() {
            // 用户要求计划退出先停止派发和重连；后台配置监视不能在回收途中重新开启服务。
            settings.enabled = false;
        }
        let desktop_active = self.auth.is_desktop_running();
        // Publish restrictions before any file lock, native call, or tunnel await.
        self.publish_access_policy(&settings);
        // 用户要求远程开关只影响网页和 Android；本机入口运行时继续队列派发与原生连接。
        self.engines
            .sync_availability(desktop_active || settings.enabled);
        let zrok_target = zrok_target(&settings);
        let key_error = self
            .reload_access_key()
            .await
            .err()
            .map(|error| error.to_string());
        let mut live = self.tunnel.lock_live().await;
        if self.tunnel.is_shutdown_complete() {
            return;
        }
        self.configure_secondary_channel(settings.enabled && settings.ngrok_enabled);
        let finished = live.server.as_ref().is_some_and(|task| task.is_finished());
        let was_enabled = live
            .settings
            .as_ref()
            .is_some_and(|settings| settings.enabled);
        let listener_settings_unchanged = live.settings.as_ref().is_some_and(|previous| {
            let mut previous = previous.clone();
            previous.ngrok_enabled = settings.ngrok_enabled;
            previous == settings
        });
        if listener_settings_unchanged
            && !finished
            && key_error.is_none()
            && (live.server.is_some() || !settings.enabled)
        {
            live.settings = Some(settings.clone());
            self.reconcile_primary(&mut live, &settings).await;
            drop(live);
            if !settings.enabled && !desktop_active {
                self.engines.release_idle_backends().await;
            }
            self.prune_stale_public_devices().await;
            return;
        }
        self.tunnel.set_running(false);
        if !desktop_active {
            self.engines.prompt_optimization().cancel_all();
        }
        self.tunnel
            .primary()
            .generation
            .fetch_add(1, Ordering::SeqCst);
        self.stop_frp(&mut live).await;
        if !desktop_active {
            self.engines.set_harness_connected(false);
            self.publish_event(json!({"method":"remote/disconnected"}));
        }
        if let Some(handle) = live.handle.take() {
            handle.shutdown();
        }
        if let Some(task) = live.server.take() {
            task.abort();
            let _ = task.await;
        }
        if let Some(task) = live.pump.take() {
            task.abort();
            let _ = task.await;
        }
        live.settings = Some(settings.clone());
        live.error = None;
        if !settings.enabled {
            live.ngrok.stop().await;
            live.zrok.reconcile(false, &zrok_target).await;
            drop(live);
            // 用户要求关闭即撤下公网入口；Claude 回收可等待，不能持有监听锁让隧道继续运行。
            if !desktop_active {
                self.engines.release_idle_backends().await;
            }
            self.prune_stale_public_devices().await;
            return;
        }
        if let Some(error) = key_error {
            if !desktop_active {
                self.engines.codex().stop_preparation().await;
            }
            live.ngrok.stop().await;
            live.error = Some(error);
            live.zrok.reconcile(false, &zrok_target).await;
            drop(live);
            self.prune_stale_public_devices().await;
            return;
        }
        match self.start_server(settings.clone()).await {
            Ok((handle, server, pump)) => {
                live.handle = Some(handle);
                live.server = Some(server);
                live.pump = Some(pump);
                self.tunnel.set_running(true);
            }
            Err(error) => live.error = Some(error.to_string()),
        }
        self.reconcile_primary(&mut live, &settings).await;
        if settings.enabled && (!was_enabled || finished) {
            // 服务重新启用或监听器重建后，恢复 Claude 连接端以接收仍在运行的原生会话事件。
            self.engines.claude().reconnect();
        }
        drop(live);
        self.prune_stale_public_devices().await;
    }

    async fn start_server(
        self: &Arc<Self>,
        settings: RemoteAccessSettings,
    ) -> anyhow::Result<(
        axum_server::Handle<std::net::SocketAddr>,
        tokio::task::JoinHandle<()>,
        tokio::task::JoinHandle<()>,
    )> {
        self.start_server_scoped(settings, false).await
    }

    async fn start_server_scoped(
        self: &Arc<Self>,
        settings: RemoteAccessSettings,
        desktop: bool,
    ) -> anyhow::Result<(
        axum_server::Handle<std::net::SocketAddr>,
        tokio::task::JoinHandle<()>,
        tokio::task::JoinHandle<()>,
    )> {
        if desktop {
            settings.validate_endpoint()?;
        } else {
            settings.validate_for_desktop_port(self.auth.desktop_port())?;
        }
        let listener = std::net::TcpListener::bind((settings.bind_host.as_str(), settings.port))
            .context("远程访问端口无法监听，请检查端口是否占用")?;
        listener.set_nonblocking(true)?;
        let prewarm_enabled = settings.enabled;
        let router = scoped_router(self.clone(), settings, desktop);
        let handle = axum_server::Handle::new();
        let server_handle = handle.clone();
        let controller = self.clone();
        let mut server = axum_server::from_tcp(listener)?.handle(server_handle);
        configure_http_server(&mut server);
        let server = tokio::spawn(async move {
            let _ = server
                .serve(router.into_make_service_with_connect_info::<SocketAddr>())
                .await;
            if desktop {
                controller.auth.mark_desktop_stopped();
            } else {
                controller.tunnel.set_running(false);
            }
        });
        let controller = self.clone();
        let pump = tokio::spawn(async move {
            if !desktop && controller.auth.is_desktop_running() {
                return;
            }
            let prewarm = async {
                if prewarm_enabled {
                    // 用户要求 Codex 仅使用服务模式；目录预热与服务事件循环并行，不阻塞网页监听。
                    if let Err(error) = controller.engines.codex().prewarm_for_listener().await {
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "remote_access.harness_prewarm_failed",
                            json!({"message":format!("{error:#}")}),
                        );
                    }
                }
            };
            // 用户要求（2026-12-02）：对齐 Claude 只读发现思路，Antigravity 会话发现改为纯本地只读逻辑，
            // Harness 启动时独立异步预热一次（不挂在会被 reconcile/shutdown 强行 abort 的 pump 内，
            // 防止取消中断 persist_locked 导致存档写锁与落盘状态分叉）。
            if prewarm_enabled && !controller.tunnel.is_closing() {
                let startup = controller.clone();
                tokio::spawn(async move {
                    startup.discover_enabled_antigravity_instances().await;
                });
            }
            // 用户要求消除 Codex 流式输出的 650ms 固定轮询攒批与 5s 健康检查阻塞：
            // 1. health_heartbeat 独立执行 check_health（5s 缓存 / 3s RPC 超时）与目录刷新，连通并广播 remote/reconnected 后唤醒事件直推；
            // 2. event_push_pump 仅在 harness_connected 为 true 时排空推送，既保证 remote/reconnected 严格先于 remote/resync 和业务事件，
            //    又通过 Projection::push 的 Notify 实现新 delta 微秒级直推，彻底摆脱 650ms 轮询与健康检查阻塞。
            let event_push_pump = async {
                let notify = controller.engines.codex().event_notify();
                let mut cursor = 0;
                let mut epoch = String::new();
                loop {
                    let notified = notify.notified();
                    tokio::pin!(notified);
                    // 先登记唤醒再排空队列，防止排空与 await 之间丢失并发 push 或连通唤醒信号。
                    notified.as_mut().enable();
                    if controller.engines.codex().enabled.load(Ordering::Acquire)
                        && controller.engines.is_harness_connected_relaxed_acquire()
                    {
                        let response = controller
                            .engines
                            .codex()
                            .drain_events(cursor, &epoch)
                            .await;
                        if response["ok"] == true {
                            epoch = response["epoch"].as_str().unwrap_or("").to_owned();
                            cursor = response["cursor"].as_u64().unwrap_or(0);
                            if response["reset"] == true {
                                controller.publish_backend_event(
                                    "harness",
                                    json!({"method":"remote/resync"}),
                                );
                            }
                            for event in response["events"].as_array().into_iter().flatten() {
                                controller.publish_backend_event("harness", event.clone());
                            }
                        }
                    }
                    let _ = tokio::time::timeout(Duration::from_secs(2), notified).await;
                }
            };
            let health_heartbeat = async {
                let notify = controller.engines.codex().event_notify();
                loop {
                    if controller.engines.codex().enabled.load(Ordering::Acquire) {
                        match controller.engines.codex().poll_health().await {
                            Ok(()) => {
                                if !controller.engines.swap_harness_connected(true) {
                                    controller.publish_backend_event(
                                        "harness",
                                        json!({"method":"remote/reconnected","params":{"serviceConnected":true}}),
                                    );
                                    // 连通并发布 remote/reconnected 后立即唤醒事件泵排空事件，保证先后顺序。
                                    notify.notify_one();
                                }
                            }
                            Err(_) => {
                                if controller.engines.swap_harness_connected(false) {
                                    // Codex 心跳失败不代表 Harness 断流，客户端须保留其他实例和设置的连接。
                                    controller.publish_backend_event(
                                        "harness",
                                        json!({"method":"remote/disconnected","params":{"serviceConnected":false}}),
                                    );
                                }
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            };
            tokio::join!(event_push_pump, health_heartbeat, prewarm);
        });
        Ok((handle, server, pump))
    }

    fn settings_store(&self) -> SettingsStore {
        SettingsStore::new(self.state_dir.join("settings.json"))
    }

    async fn admin_status(&self, settings: &RemoteAccessSettings) -> Value {
        let live = self.tunnel.lock_live().await;
        let error = live.error.clone();
        let zrok = live.zrok.status();
        let ngrok = live.ngrok.status();
        let primary = self.primary_status(&live);
        drop(live);
        let cleanup = self.engines.claude().cleanup_report();
        let (devices, access_key_configured, login_locked) =
            self.auth.admin_status_snapshot().await;
        json!({
            "status":"ok", "enabled":settings.enabled,
            "running":self.tunnel.is_running(),
            "serviceConnected":self.engines.is_harness_connected(),
            "closing":self.tunnel.is_closing(),"claudeCleanup":cleanup,
            "error":error, "addresses":access_addresses(settings),
            "devices":devices,
            "settings":settings, "zrok":zrok, "ngrok":ngrok, "primary":primary,
            "accessKeyConfigured":access_key_configured,
            "loginLocked":login_locked
        })
    }

    pub async fn admin(self: &Arc<Self>, action: &str, payload: Value) -> anyhow::Result<Value> {
        if self.tunnel.is_closing() {
            anyhow::ensure!(action == "status", "远程后台正在关闭，管理操作尚未执行");
            let settings = self.settings_store().load()?.remote_access;
            return Ok(self.admin_status(&settings).await);
        }
        match action {
            "localBootstrap" | "desktopBootstrap" => self.desktop_bootstrap(),
            "addProjectFolder" => {
                // 仅供带本机私有管理令牌的原生菜单调用；不开放接受任意路径的远程写入口。
                let path = payload["path"].as_str().context("缺少所选文件夹")?;
                let project = self.engines.codex().add_local_folder(path).await?;
                self.publish_event(json!({"method":"remote/sidebarChanged"}));
                Ok(json!({"ok":true,"project":project}))
            }
            "saveFrp" | "testPrimaryRoute" | "applyPrimaryRoute" => {
                self.primary_command(action, payload).await
            }
            "status" | "apply" => {
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings.clone()).await;
                Ok(self.admin_status(&settings).await)
            }
            "downloadZrok" => {
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings.clone()).await;
                self.tunnel.begin_zrok_download().await?;
                Ok(self.admin_status(&settings).await)
            }
            "registerZrok" => {
                let email = payload["email"].as_str().context("缺少注册邮箱")?;
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings).await;
                self.tunnel.register_zrok(email).await
            }
            "startZrok" => {
                let _operation = self.tunnel.primary().try_operation()?;
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings.clone()).await;
                anyhow::ensure!(
                    settings.enabled && self.tunnel.is_running(),
                    "请先启用远程会话网页"
                );
                let token = payload["token"].as_str();
                let fixed_name = payload["fixedName"].as_str().context("缺少固定公网名称")?;
                let mut live = self.tunnel.lock_live().await;
                live.zrok
                    .start_public(token, fixed_name, true, &zrok_target(&settings))
                    .await?;
                if self.tunnel.primary().provider() == primary_route::Provider::Zrok {
                    live.ngrok
                        .reconcile(settings.ngrok_enabled, &zrok_target(&settings))
                        .await;
                } else {
                    live.zrok.reconcile(false, &zrok_target(&settings)).await;
                }
                drop(live);
                Ok(self.admin_status(&settings).await)
            }
            "saveNgrok" => {
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings.clone()).await;
                anyhow::ensure!(settings.ngrok_enabled, "请先启用 ngrok 第二线路");
                anyhow::ensure!(self.tunnel.is_running(), "请先启用远程会话网页");
                let token = payload["token"].as_str().context("缺少 ngrok Token")?;
                self.tunnel.save_ngrok(token, &zrok_target(&settings)).await
            }
            "testZrok" => {
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings).await;
                self.tunnel.check_zrok().await
            }
            "revoke" => {
                let id = payload["deviceId"].as_str().context("缺少设备 ID")?;
                self.auth.revoke_device(&self.state_dir, id).await?;
                self.publish_event(json!({"method":"remote/authorizationChanged"}));
                Ok(json!({"status":"ok"}))
            }
            "diagnostics" => self.diagnostics_admin(payload).await,
            _ => anyhow::bail!("不支持的远程管理操作"),
        }
    }

    async fn authorize(&self, headers: &HeaderMap) -> Option<Device> {
        if !self.tunnel.is_running() || !self.auth.access_policy().enabled {
            return None;
        }
        if channels::bearer(headers).is_some() {
            let id = self.tunnel.channels().device_id(headers)?;
            if !self.device_active(&id).await {
                return None;
            }
            return self.auth.find_remote_device(&id).await;
        }
        let token = cookie_value(headers, COOKIE_NAME)?;
        if token.len() > 256 {
            return None;
        }
        let digest = elves_core::sha256_hex(token);
        let (device, key_changed) = self
            .auth
            .authorize_cookie_token(&self.state_dir, &digest)
            .await;
        if key_changed {
            self.publish_event(json!({"method":"remote/authorizationChanged"}));
        }
        device
    }
}

fn receipt_value(receipt: &Receipt) -> Value {
    let mut result = receipt.result.clone().unwrap_or(Value::Null);
    // 用户要求修复旧版服务模式删除误报；用操作摘要确认这确实是删除，不能把其它成功操作当成删除。
    // 只补齐已成功的 stdio 删除回执，不重放删除，也不放宽 pending/unknown/failed 或显式未确认的结果。
    if receipt.state == "completed"
        && result["ok"] == true
        && result["executionTransport"] == "app-server-stdio"
        && result.get("deleted").is_none()
        && result.get("status").is_none()
        && result["outcomeUnknown"] != true
    {
        if let Some(id) = result["threadId"].as_str() {
            let payload = json!({"threadId":id});
            if validate_delete_thread_payload(&payload).is_ok()
                && receipt.payload_hash
                    == elves_core::sha256_hex(json!(["deleteThread", payload]).to_string())
            {
                result["deleted"] = json!(true);
                result["status"] = json!("local_deleted");
            }
        }
    }
    json!({"requestId":receipt.request_id,"state":receipt.state,"result":result})
}

pub struct HarnessRuntime {
    shutdown: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl HarnessRuntime {
    pub async fn shutdown(self) {
        let _ = self.shutdown.send(());
        let _ = self.task.await;
        // OPT-046：关停收尾限时排空全局常驻 WSL Sidecar，避免残余桥接进程孤儿。
        let _ = tokio::time::timeout(
            Duration::from_secs(3),
            crate::wsl_sidecar::shutdown_all_sidecars(),
        )
        .await;
    }
}

fn shared_controller() -> anyhow::Result<Arc<HarnessController>> {
    let controller = match CONTROLLER.get() {
        Some(controller) => controller.clone(),
        None => {
            let controller = HarnessController::new(crate::paths::default_app_state_dir())
                .map_err(|error| {
                    if let Ok(mut message) = STARTUP_ERROR
                        .get_or_init(|| std::sync::Mutex::new(None))
                        .lock()
                    {
                        *message = Some(error.to_string());
                    }
                    error
                })?;
            let _ = CONTROLLER.set(controller);
            CONTROLLER.get().unwrap().clone()
        }
    };
    Ok(controller)
}

pub fn start_monitor() -> anyhow::Result<HarnessRuntime> {
    let controller = shared_controller()?;
    let (shutdown, mut receiver) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        // 内存观测：启动约 1 分钟后记第一条，之后每 10 分钟一条，见 memory_report.rs。
        let mut next_memory_report =
            tokio::time::Instant::now() + memory_report::FIRST_REPORT_DELAY;
        let mut reported_settings_error = None::<String>;
        loop {
            if !controller.tunnel.is_closing() {
                // 用户要求（2026-11-29）设置文件读取失败时不能退回默认配置：原先读坏的文件会得到默认设置，
                // 随即按“远程会话关闭”收掉远程入口。现在沿用本进程最后一次成功读取的设置；从未读取成功时
                // 不调整远程会话状态，同一错误只记录一次诊断。
                match SettingsStore::default().load_or_last_good() {
                    Ok(settings) => {
                        reported_settings_error = None;
                        controller.reconcile(settings.remote_access).await;
                    }
                    Err(error) => {
                        let message = format!("{error:#}");
                        if reported_settings_error.as_deref() != Some(message.as_str()) {
                            let _ = crate::diagnostic_log::append_diagnostic_log(
                                "harness.settings_unreadable",
                                json!({"message":message}),
                            );
                            reported_settings_error = Some(message);
                        }
                    }
                }
            }
            controller.engines.tick_schedulers(&controller).await;
            // 执行记录的分钟汇总（见 execution.rs）：空闲时也按时写出已满一分钟的窗口。
            execution::flush_summary(false);
            if tokio::time::Instant::now() >= next_memory_report {
                next_memory_report = tokio::time::Instant::now() + memory_report::REPORT_INTERVAL;
                controller.report_memory_usage().await;
            }
            tokio::select! {
                _ = &mut receiver => break,
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            }
        }
        // 关停判定已在 prepare_controller_shutdown 中完成（含是否保留 Elves 私有 Codex 服务）；
        // 这里只回收尚未走受控关停的情况，已完成关停时 reconcile 直接返回。
        controller.reconcile(RemoteAccessSettings::default()).await;
    });
    Ok(HarnessRuntime { shutdown, task })
}

pub async fn admin_request(action: &str, payload: Value) -> Value {
    let result = match CONTROLLER.get() {
        Some(controller) => controller.admin(action, payload).await,
        None => Err(anyhow::anyhow!(
            STARTUP_ERROR
                .get()
                .and_then(|error| error.lock().ok()?.clone())
                .unwrap_or_else(|| "请重新启动 Elves 以准备本机 Harness".into())
        )),
    };
    result.unwrap_or_else(|error| json!({"status":"failed","message":error.to_string()}))
}

async fn prepare_controller_shutdown(reason: &str) -> Value {
    let Some(controller) = CONTROLLER.get() else {
        return json!({"status":"stopped","cleanup":{"complete":true}});
    };
    let _serial = controller.tunnel.lock_shutdown().await;
    if controller.tunnel.is_shutdown_complete() {
        return json!({"status":"stopped","cleanup":controller.engines.claude().cleanup_report()});
    }

    // 卸载只影响提示文字：任务同样留在私有服务里继续，但卸载后不会再有 Elves 接上它们。
    let uninstall_requested = reason == "uninstall";
    // 先停止派发和重连，再核对 Codex 状态。
    controller.tunnel.begin_closing();
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    // 用户要求（2026-11-21，第二次确认）：托盘退出和安装升级一律放行，不能因 Codex 状态拦住；Codex 在
    // 执行就留在 Elves 私有服务里继续，下次启动自动接上。release_blockers 最多等 RELEASE_DRAIN_WAIT
    // 让在途请求返回，之后每条原因只决定处理方式和提示，分类见 codex::ShutdownPlan；修改口径时同步核对
    // describe_release_blocker、apps/elves 的安装日志输出和产品规范“Elves 安装、启动与 Harness”。
    // 用户要求（2026-11-21）：没有执行中的会话时退出要连同 Codex 一起关闭。统一经
    // `inspect_maintenance_blockers` 核对当前连接及任何未连上/脱离的私有服务（关停与手动升级共用同一口径）。
    let maintenance = controller
        .engines
        .codex()
        .inspect_maintenance_blockers(
            codex::RELEASE_DRAIN_WAIT,
            "harness.shutdown_server_check_failed",
        )
        .await;
    let transport = maintenance.transport;
    let runtime_server = maintenance.runtime_server;
    let unconnected = maintenance.unconnected_server;
    let plan = codex::ShutdownPlan::new(maintenance.blockers, transport.preserves_execution());
    // 诊断日志只记录会话 ID 和状态，不写入会话标题、命令等用户内容；它们只随响应展示给本机用户。
    let redact = |items: &[Value]| -> Vec<Value> {
        items
            .iter()
            .map(|blocker| {
                let mut blocker = blocker.clone();
                if let Some(object) = blocker.as_object_mut() {
                    object.remove("name");
                    object.remove("command");
                }
                blocker
            })
            .collect()
    };
    if plan.keeps_server()
        && let Some(server) = runtime_server.as_ref().or(unconnected.as_ref())
    {
        controller
            .engines
            .codex()
            .hand_over_background_commands(&server.generation)
            .await;
    }
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "harness.shutdown_confirmed",
        json!({
            "reason":if plan.keeps_server() {
                "codex_continues"
            } else if plan.is_empty() {
                "safe_idle"
            } else {
                "codex_released"
            },
            "request":reason,
            "transport":transport.as_str(),
            "continuing":redact(&plan.continuing),
            "waiting":redact(&plan.waiting),
            "interrupted":redact(&plan.interrupted),
            "saved":redact(&plan.saved)
        }),
    );

    controller.stop_desktop().await;
    controller.publish_access_policy(&RemoteAccessSettings::default());
    controller.engines.claude().set_reconnect_enabled(false);
    let settings = controller.tunnel.last_settings_snapshot().await;
    controller.reconcile(settings).await;
    if !plan.keeps_server() {
        // 私有服务里没有要继续的任务：释放引擎并停止私有服务（reconcile 内的 stop_preparation 还会因
        // 打开中的临时侧边保留引擎，退出时不需要保留）。stdio 兜底时执行中的任务在这里随引擎结束。
        controller.engines.codex().release().await;
        // 上次留下、本次没连上的服务不在引擎连接里，release 停不到它，核对确认空闲后在这里单独停止。
        if let Some(server) = unconnected.filter(crate::codex_server::alive)
            && let Err(error) = crate::codex_server::stop(&server)
        {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.codex_server.stop_failed",
                json!({"processId":server.process_id,"error":format!("{error:#}")}),
            );
        }
    }
    // 正常退出前把回执日志合并进主存档：回退到不读日志的旧版本时仍能看到全部回执，避免重复执行。
    let merged = controller.auth.compact_receipts_for_shutdown().await;
    if let Err(error) = merged.finished().await {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "remote_access.receipt_shutdown_merge_failed",
            json!({"error":format!("{error:#}")}),
        );
    }
    // OPT-046：受控关停收尾限时 3s 优雅排空全局 WSL Sidecar，防止退出后残留 wslhost.exe / Relay 孤儿。
    let _ = tokio::time::timeout(
        Duration::from_secs(3),
        crate::wsl_sidecar::shutdown_all_sidecars(),
    )
    .await;
    // 退出前写出未满一分钟的执行汇总，最后一段时间的读取次数不丢。
    execution::flush_summary(true);
    controller.tunnel.mark_shutdown_complete();
    let mut response =
        json!({"status":"stopped","cleanup":controller.engines.claude().cleanup_report()});
    if plan.keeps_server() {
        response["codex"] = json!("continuing");
    }
    for (key, items) in [
        ("continuing", &plan.continuing),
        ("waiting", &plan.waiting),
        ("interrupted", &plan.interrupted),
        ("saved", &plan.saved),
    ] {
        if !items.is_empty() {
            response[key] = json!(items);
        }
    }
    if let Some(message) = plan.message(uninstall_requested) {
        response["message"] = json!(message);
    }
    response
}

pub async fn service_admin_request(action: &str, payload: Value) -> Value {
    service::request_or_start(action, payload)
        .await
        .unwrap_or_else(|error| json!({"status":"failed","message":format!("{error:#}")}))
}

pub async fn local_settings_command(action: &str, payload: Value) -> anyhow::Result<Value> {
    let action = action.to_string();
    tokio::task::spawn_blocking(move || {
        let directory = crate::paths::default_app_state_dir();
        match action.as_str() {
            "credentials" => credentials::remote_access_credentials_status(&directory),
            "setKey" => {
                configure_access_key(&directory, payload["key"].as_str().context("缺少访问密钥")?)?;
                access_credentials_status(&directory)
            }
            "generateKey" => {
                let key = random_token();
                Ok(json!({"status":"ok","key":key}))
            }
            _ => anyhow::bail!("不支持的本机远程设置操作"),
        }
    })
    .await
    .context("无法保存本机远程访问设置")?
}
#[derive(Clone)]
struct WebState {
    desktop: bool,
    controller: Arc<HarnessController>,
    settings: RemoteAccessSettings,
}

impl WebState {
    pub(crate) fn authorization(
        &self,
        device: Device,
        write_action: Option<&str>,
    ) -> HarnessAuthorization {
        self.controller
            .authorization_with_channel(device, write_action, self.desktop)
    }
}

#[derive(Clone, Copy, Default)]
struct RequestTrustContext {
    external_public: bool,
    external_https: bool,
}

fn authorization_error(error: anyhow::Error) -> ApiError {
    error
        .downcast_ref::<ApiError>()
        .cloned()
        .unwrap_or_else(|| ApiError::new(503, "无法确认当前访问权限，请重新连接"))
}

// 拒绝原因随响应带给连接诊断：只记状态码时，反复出现的 403 无法区分是地址、来源还是凭证问题。
#[derive(Clone)]
struct RejectReason(String);

/// 访问密钥文件与登录锁定标记的长度和修改时间。两者都没变时，内存里的授权状态就是磁盘上的状态。
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct AccessKeyStamp {
    key: Option<(u64, Option<std::time::SystemTime>)>,
    lock: Option<(u64, Option<std::time::SystemTime>)>,
}

fn access_key_stamp(state_dir: &std::path::Path) -> AccessKeyStamp {
    let stamp = |name: &str| {
        std::fs::metadata(state_dir.join(name))
            .ok()
            .map(|metadata| (metadata.len(), metadata.modified().ok()))
    };
    AccessKeyStamp {
        key: stamp("remote-access-key.json"),
        lock: stamp("remote-access-key.lock"),
    }
}

fn random_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
fn constant_time_eq(left: &str, right: &str) -> bool {
    left.len() == right.len()
        && left
            .bytes()
            .zip(right.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

#[cfg(test)]
mod tests;
