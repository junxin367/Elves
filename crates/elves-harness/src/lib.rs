//! Harness：Elves 的独立执行、会话与管理产品。远程会话仅是可选的网页/Android 访问能力。
mod action;
mod http_api;
pub use http_api::{access_addresses, web_router};
pub(crate) use http_api::{
    StaticWebAsset, authorized, canonical_item_image_sources, canonical_path_is_local,
    canonical_queue_image_sources, cookie_value, decode_data_image, eligible_image_path,
    if_none_match_matches, image_format_mime, input_path_has_local_prefix,
    is_static_web_asset_path, load_devices, markdown_attachment_sources, native_result,
    notification_thread_id, origin_matches_host, parse_enabled_instance_ids, read_json_or_default,
    register_remote_image, replace_item_inline_image_sources, replace_queue_inline_image_sources,
    request_host, scoped_router, strong_etag, validate_delete_thread_payload,
    validate_input_images, validate_merged_input_images, validate_send_mode_payload,
    workspace_context, workspace_file_context, workspace_identity, zrok_target,
};
#[cfg(test)]
pub(crate) use http_api::{action, receipt, validate_notifications_response};
pub use elves_core::settings;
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
pub use input_files::stage_desktop_files;
pub use elves_core::ports;
pub use elves_core::process;
pub use elves_core::protocol_proxy;
pub use elves_core::proxy_log;
pub use elves_core::relay_config;
pub use elves_core::tool_runtime;
pub use elves_core::version;
mod service_history;
mod service_transport;
pub use elves_core::windows_create_hidden_process;
#[cfg(windows)]
pub use elves_core::windows_integration;
use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::io::{Cursor, Read, Write};
use std::net::SocketAddr;
use std::path::{Component, Path as FsPath, PathBuf, Prefix};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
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
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, broadcast};

use crate::codex_service::{ServiceDispatchGuard, ServiceDispatchPermit};
use crate::settings::{RemoteAccessSettings, SettingsStore};

mod account_profile;
mod antigravity;
mod background_tasks;
mod browser;
mod cache;
mod channels;
mod claude;
mod codex;
mod compaction_facts;
mod quota_snapshot;
mod context_usage;
mod conversation_naming;
mod credentials;
mod desktop;
mod desktop_images;
mod desktop_remote_access;
mod diagnostics;
mod document_preview;
pub(crate) mod execution;
mod frp_recovery;
mod frp_tunnel;
mod image_adapter;
mod image_preview;
mod input_files;
mod isolated_inference;
mod queue_input;
mod instance_settings;
mod instances;
mod local_proof;
mod mcp;
mod memory_report;
mod ngrok_tunnel;
mod open_in;
mod permissions;
mod preferences;
mod primary_route;
mod prompt_optimization;
mod public_prices;
mod quote_refs;
mod receipts;
mod recent_priority;
mod scheduled_messages;
mod scheduled_tasks;
mod send_timing;
mod session_metrics;
mod session_deletion;
mod generation_metrics;
mod session_metrics_cost;
mod shared_settings;
mod skills;
mod storage;
pub mod storage_upgrade;

mod service;
mod video;
mod workspace;
mod zrok_tunnel;
use credentials::{AccessKey, AccessKeyStore, lock_access_key_store};
pub use antigravity::{AGY_STATUSLINE_SINK_ARG, run_agy_statusline_sink};
pub use claude::{CLAUDE_HOST_ARG, run_claude_host_process};
pub use credentials::{access_credentials_status, configure_access_key};
pub use frp_tunnel::program_directory as frp_program_directory;
pub use service::{
    ClientShutdownReport, commit_relaunch_service_detach, detach_owned_service_job,
    ensure_running as ensure_service_running, owns_service, prepare_relaunch_service_detach,
    prepare_shutdown as prepare_service_shutdown,
    prepare_shutdown_status as prepare_service_shutdown_status, rollback_relaunch_service_detach,
    run as run_service, set_service_executable, stop_clients_for_installer,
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
trait TestRemoteBackend: Send + Sync {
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
struct Device {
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
struct AuthState {
    devices: Vec<Device>,
    access_key: Option<AccessKey>,
    login_locked: bool,
    login_storage_failed_for: Option<String>,
    receipts: HashMap<String, Receipt>,
}

impl AuthState {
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
                self.devices.iter().find(|device| {
                    matches(device)
                        && device.expires_at_ms > now_ms()
                        && self
                            .access_key
                            .as_ref()
                            .is_some_and(|key| device.key_id == key.id)
                })
            })
    }
}

#[derive(Clone, Copy)]
struct AccessPolicy {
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
}

impl HarnessAuthorization {
    pub async fn check(&self) -> anyhow::Result<()> {
        self.prepare_dispatch().await?.commit(|| Ok(()))
    }

    async fn prepare_dispatch(&self) -> anyhow::Result<HarnessDispatchPermit> {
        if self.device.key_id == desktop::DEVICE_KEY_ID {
            let guard = self.controller.desktop_device.clone().lock_owned().await;
            if !guard.as_ref().is_some_and(|device| {
                device.id == self.device.id
                    && constant_time_eq(&device.token_hash, &self.device.token_hash)
            }) {
                return Err(ApiError::new(401, "Elves 本机授权已失效").into());
            }
            return Ok(HarnessDispatchPermit {
                authorization: self.clone(),
                expires_at_ms: u64::MAX,
                _auth: None,
                _key_store: None,
                _desktop: Some(guard),
            });
        }

        let mut auth = self.controller.auth.clone().lock_owned().await;
        let (store, key, locked) = self
            .controller
            .access_key_snapshot()
            .await
            .map_err(|_| ApiError::new(401, "设备授权无法确认，请重新连接"))?;
        self.controller.sync_access_key(&mut auth, key, locked);
        let current_key = auth.access_key.as_ref().map(|key| key.id.as_str());
        let current = auth
            .devices
            .iter()
            .find(|device| {
                device.id == self.device.id
                    && device.key_id == self.device.key_id
                    && current_key == Some(device.key_id.as_str())
                    && constant_time_eq(&device.token_hash, &self.device.token_hash)
                    && device.expires_at_ms > now_ms()
            })
            .ok_or_else(|| ApiError::new(401, "设备授权已撤销或过期"))?;
        let expires_at_ms = current.expires_at_ms;
        Ok(HarnessDispatchPermit {
            authorization: self.clone(),
            expires_at_ms,
            _auth: Some(auth),
            _key_store: Some(store),
            _desktop: None,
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
            if controller.closing.load(Ordering::Acquire)
                || !controller.desktop_running.load(Ordering::Acquire)
            {
                return Err(ApiError::new(503, "Harness 本机入口已停止").into());
            }
            return send();
        }

        let policy = controller
            .access_policy
            .read()
            .unwrap_or_else(|error| error.into_inner());
        if controller.closing.load(Ordering::Acquire)
            || !policy.enabled
            || !controller.running.load(Ordering::SeqCst)
        {
            return Err(ApiError::new(503, "远程访问服务已停止").into());
        }
        if self.expires_at_ms <= now_ms() {
            return Err(ApiError::new(401, "设备授权已撤销或过期").into());
        }
        if let Some(action) = &self.authorization.write_action {
            if policy.read_only {
                return Err(ApiError::new(403, "当前为只读访问").into());
            }
            if matches!(action.as_str(), "approve" | "answer") && !policy.allow_approvals {
                return Err(ApiError::new(403, "远程审批与询问回答已关闭，请在桌面处理").into());
            }
        }
        send()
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
struct ImageRegistry {
    images: HashMap<String, RegisteredImage>,
    paths: HashMap<PathBuf, String>,
    order: VecDeque<String>,
    inline_bytes: usize,
}

impl ImageRegistry {
    fn register(&mut self, path: PathBuf) -> String {
        if let Some(id) = self.paths.get(&path).cloned() {
            if let Some(position) = self.order.iter().position(|entry| entry == &id) {
                self.order.remove(position);
            }
            self.order.push_back(id.clone());
            return id;
        }
        while self.images.len() >= MAX_REMOTE_IMAGES {
            let Some(id) = self.order.pop_front() else {
                break;
            };
            if let Some(image) = self.images.remove(&id) {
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
        let id = format!("{:x}", Sha256::digest(&bytes));
        if self.images.contains_key(&id) {
            if let Some(position) = self.order.iter().position(|entry| entry == &id) {
                self.order.remove(position);
            }
            self.order.push_back(id.clone());
            return id;
        }
        while self.images.len() >= MAX_REMOTE_IMAGES
            || self.inline_bytes.saturating_add(bytes.len()) > MAX_REMOTE_INLINE_IMAGE_BYTES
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

struct LiveService {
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
    #[cfg(test)]
    test_backend: OnceLock<Arc<dyn TestRemoteBackend>>,
    harness: Arc<codex::CodexHarness>,
    claude: Arc<claude::Claude>,
    antigravity: Arc<antigravity::Antigravity>,
    permissions: permissions::SessionPermissions,
    shared_settings: shared_settings::SharedSettings,
    scheduled_tasks: Arc<scheduled_tasks::ScheduledTasks>,
    scheduled_messages: Arc<scheduled_messages::ScheduledMessages>,
    quote_refs: Arc<quote_refs::QuoteStore>,
    conversation_naming: Arc<conversation_naming::ConversationNaming>,
    harness_connected: AtomicBool,
    prompt_optimization: Arc<prompt_optimization::RemotePromptOptimization>,
    state_dir: PathBuf,
    desktop_running: AtomicBool,
    desktop_port: AtomicU16,
    desktop_runtime: Mutex<Option<desktop::DesktopRuntime>>,
    desktop_device: Arc<Mutex<Option<Device>>>,
    auth: Arc<Mutex<AuthState>>,
    /// 回执落盘通道：改动在持有 `auth` 时提交、释放锁后等待刷盘，见 receipts.rs。
    receipt_log: receipts::ReceiptLog,
    /// 最近一次与内存授权状态同步时访问密钥文件与登录标记的长度和修改时间，见 `device_active`。
    access_key_stamp: std::sync::Mutex<Option<AccessKeyStamp>>,
    access_policy: RwLock<AccessPolicy>,
    live: Mutex<LiveService>,
    running: AtomicBool,
    closing: AtomicBool,
    shutdown_complete: AtomicBool,
    shutdown_serial: Mutex<()>,
    events: broadcast::Sender<Value>,
    key_checks: Arc<tokio::sync::Semaphore>,
    public_origin: Arc<RwLock<Option<String>>>,
    primary: primary_route::Primary,
    channels: channels::Channels,
    diagnostics: diagnostics::Diagnostics,
    send_timing_tracker: send_timing::FirstOutputTracker,
    images: RwLock<ImageRegistry>,
    videos: RwLock<video::Registry>,
    workspace_previews: workspace::preview::media::Registry,
    workspace_changes: workspace::live::Registry,
    workspace_preview_slots: Arc<tokio::sync::Semaphore>,
    workspace_paths_exist_slots: Arc<tokio::sync::Semaphore>,
    workspace_mention_search_slots: Arc<tokio::sync::Semaphore>,
    workspace_mention_index: workspace::MentionIndexCache,
    image_previews: std::sync::Mutex<image_preview::PreviewCache>,
    image_preview_slots: Arc<tokio::sync::Semaphore>,
    browser_tunnels: browser::Registry,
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
    /// 各实例的永久删除保护回执。新增实例时只在此处与 `recover_delete_receipt` 登记，
    /// 不要在回执淘汰或回执读取处再各写一遍后端列表。
    async fn protected_delete_receipts(&self) -> std::collections::HashSet<String> {
        let mut protected = self.harness.protected_delete_receipts().await;
        protected.extend(self.claude.deletions.protected_receipts());
        protected.extend(self.antigravity.deletions.protected_receipts());
        protected
    }

    /// 用各实例保存的删除记录恢复被淘汰或结果未知的删除回执；与该回执无关的实例原样返回。
    async fn recover_delete_receipt(&self, receipt: &Receipt, value: Value) -> Value {
        let value = self.harness.recover_delete_receipt(receipt, value).await;
        let value = self.claude.recover_delete_receipt(receipt, value).await;
        self.antigravity.recover_delete_receipt(receipt, value).await
    }

    pub fn new(state_dir: PathBuf) -> anyhow::Result<Arc<Self>> {
        // 启动时清扫异常退出遗留的隔离推理运行目录（codex / claude）。
        isolated_inference::cleanup_stale_dirs(&state_dir);
        let storage = storage::Database::open(&state_dir)?;
        let devices = load_devices(&state_dir.join("remote-access-devices.json"));
        let (access_key, login_locked) = (|| -> anyhow::Result<_> {
            let mut store = lock_access_key_store(&state_dir)?;
            let key = store.load()?;
            let locked = store.login_locked(key.as_ref())?;
            Ok((key, locked))
        })()
        .unwrap_or_else(|error| {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.remote_credentials_unavailable",
                json!({"message":format!("{error:#}")}),
            );
            (None, true)
        });
        let (mut receipts, journal_dirty) = receipts::load(&state_dir)?;
        let mut recovered = false;
        for receipt in receipts
            .values_mut()
            .filter(|receipt| receipt.state == "pending")
        {
            receipt.state = "unknown".into();
            receipt.result = Some(
                json!({"message":"服务曾重启，消息送达状态未知，请查看原生会话，不要重复发送"}),
            );
            recovered = true;
        }
        // pending → unknown 在接收请求前持久化；旧 JSON/journal 只由安装迁移读取。
        let receipt_log =
            receipts::ReceiptLog::start(&state_dir, &receipts, recovered || journal_dirty)?;
        // 扩容实时事件广播缓冲（512 → 2048），避免多会话并行流式输出时触发 Lagged 全量重同步。
        let (events, _) = broadcast::channel(2048);
        let public_origin = Arc::new(RwLock::new(None));
        let zrok = ZrokTunnelService::new(state_dir.clone(), public_origin.clone());
        let channels = channels::Channels::new();
        let ngrok =
            ngrok_tunnel::NgrokTunnelService::new(state_dir.clone(), channels.secondary.clone());
        let primary = primary_route::Primary::new(&state_dir)?;
        let harness = codex::CodexHarness::new(&state_dir)?;
        let claude = claude::Claude::new(&state_dir)?;
        let antigravity = antigravity::Antigravity::new(&state_dir)?;
        let permissions = permissions::SessionPermissions::open(&state_dir)?;
        // 用户要求 Codex 实例仅保留服务模式；旧设备模式文件不再读取，也不能恢复桌面注入路由。
        harness.enabled.store(true, Ordering::Release);
        let quote_refs = Arc::new(quote_refs::QuoteStore::new(storage.clone()));
        let controller = Arc::new(Self {
            _storage: storage,
            #[cfg(test)]
            test_backend: OnceLock::new(),
            harness: harness.clone(),
            claude: claude.clone(),
            antigravity: antigravity.clone(),
            permissions,
            shared_settings: shared_settings::SharedSettings::new(&state_dir),
            scheduled_tasks: Arc::new(scheduled_tasks::ScheduledTasks::new(&state_dir)?),
            scheduled_messages: Arc::new(scheduled_messages::ScheduledMessages::new(&state_dir)?),
            quote_refs,
            conversation_naming: conversation_naming::ConversationNaming::new(&state_dir)?,
            harness_connected: AtomicBool::new(false),
            prompt_optimization: Arc::new(prompt_optimization::RemotePromptOptimization::default()),
            desktop_device: Arc::new(Mutex::new(read_json_or_default(
                &state_dir.join("harness-desktop-device.json"),
            )?)),
            state_dir,
            desktop_running: AtomicBool::new(false),
            desktop_port: AtomicU16::new(0),
            desktop_runtime: Mutex::new(None),
            auth: Arc::new(Mutex::new(AuthState {
                devices,
                access_key,
                login_locked,
                receipts,
                ..AuthState::default()
            })),
            receipt_log,
            access_key_stamp: std::sync::Mutex::new(None),
            access_policy: RwLock::new(AccessPolicy::default()),
            live: Mutex::new(LiveService {
                settings: None,
                handle: None,
                server: None,
                pump: None,
                error: None,
                zrok,
                ngrok,
                frp: None,
                frp_start: None,
                frp_error: None,
                frp_retry_at: 0,
            }),
            running: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            shutdown_complete: AtomicBool::new(false),
            shutdown_serial: Mutex::new(()),
            events,
            key_checks: Arc::new(tokio::sync::Semaphore::new(4)),
            public_origin,
            primary,
            channels,
            diagnostics: diagnostics::Diagnostics::default(),
            send_timing_tracker: send_timing::FirstOutputTracker::default(),
            images: RwLock::new(ImageRegistry::default()),
            videos: RwLock::new(video::Registry::default()),
            workspace_previews: Default::default(),
            workspace_changes: Default::default(),
            workspace_preview_slots: Arc::new(tokio::sync::Semaphore::new(4)),
            workspace_paths_exist_slots: Arc::new(tokio::sync::Semaphore::new(4)),
            workspace_mention_search_slots: Arc::new(tokio::sync::Semaphore::new(4)),
            workspace_mention_index: Default::default(),
            image_previews: std::sync::Mutex::new(image_preview::PreviewCache::default()),
            image_preview_slots: Arc::new(tokio::sync::Semaphore::new(2)),
            browser_tunnels: browser::Registry::new(),
        });
        harness.attach(Arc::downgrade(&controller));
        claude.attach(Arc::downgrade(&controller));
        antigravity.attach(Arc::downgrade(&controller));
        controller
            .conversation_naming
            .attach(Arc::downgrade(&controller));
        // 启动后异步预热最近活跃会话的引用旁路索引（纯后台 blocking，不阻塞启动与 Tokio worker），
        // 避免重启后未打开历史即自动派发持久化队列项时首次事件漏投影。
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let quote_refs_warm = controller.quote_refs.clone();
            handle.spawn_blocking(move || {
                quote_refs_warm.warmup_recent();
            });
        }
        Ok(controller)
    }

    #[cfg(test)]
    fn with_test_backend(
        native: Arc<dyn TestRemoteBackend>,
        state_dir: PathBuf,
    ) -> anyhow::Result<Arc<Self>> {
        let controller = Self::new(state_dir)?;
        // 仅隔离接口测试可替换服务结果；正式程序没有可注入的桌面执行后端。
        let _ = controller.test_backend.set(native);
        Ok(controller)
    }

    fn public_origin(&self) -> Option<String> {
        if self.primary.provider() == primary_route::Provider::Frp {
            return self.primary.frp_origin();
        }
        self.public_origin
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
            .or_else(|| {
                self.channels
                    .primary
                    .read()
                    .unwrap_or_else(|error| error.into_inner())
                    .clone()
            })
    }

    fn attach_item_images_for_thread(&self, item: &mut Value, thread_id: Option<&str>) {
        video::attach_item(self, item);
        self.attach_item_files(item);
        // OPT-011：在内存 LRU 缓存中按 (threadId, 规范化正文 sha256) 投影轻量引用元数据，
        // 绝不阻塞热路径查 SQLite，且严禁覆写旧前端消费的 `displayText`。
        self.quote_refs.attach_item(thread_id, item);
        let sources = canonical_item_image_sources(item);
        if let Some(object) = item.as_object_mut() {
            object.remove("remoteImages");
        }
        if sources.is_empty() {
            return;
        }
        let mut registry = self
            .images
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let mut replacements = HashMap::new();
        let images = sources
            .into_iter()
            .filter_map(|source| {
                let image = register_remote_image(&mut registry, &source)?;
                replacements.insert(source, image.source.clone());
                Some(json!({
                    "source": image.source,
                    "url": format!("/api/images/{}", image.id),
                    "mime": image.mime
                }))
            })
            .collect::<Vec<_>>();
        if !images.is_empty() {
            replace_item_inline_image_sources(item, &replacements);
            item["remoteImages"] = Value::Array(images);
        }
    }

    fn attach_item_files(&self, item: &mut Value) {
        if item["type"] != "userMessage" {
            return;
        }
        let bridged = input_files::project_file_message(&self.state_dir, item);
        if !bridged {
            let historical = item["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|content| content["type"] == "text")
                .filter_map(|content| content["text"].as_str())
                .flat_map(input_files::mentioned_file_attachments)
                .collect::<Vec<_>>();
            if !historical.is_empty() {
                // Codex App 历史消息把附件写在用户正文的兼容块中；保留原正文供模型和编辑使用，
                // 另提供独立附件列表供各端按文件芯片显示，不能再把路径当普通正文渲染。
                item["fileAttachments"] = Value::Array(historical);
            }
        }
        for content in item["content"].as_array_mut().into_iter().flatten() {
            if content["type"] != "mention" || content["kind"].is_string() {
                continue;
            }
            let Some(path) = content["path"].as_str() else {
                continue;
            };
            let kind = std::fs::symlink_metadata(path)
                .ok()
                .map(|metadata| if metadata.is_dir() { "folder" } else { "file" });
            if let Some(kind) = kind {
                content["kind"] = json!(kind);
            }
        }
    }

    fn attach_queue_message_images(&self, message: &mut Value) {
        let sources = canonical_queue_image_sources(message);
        if let Some(object) = message.as_object_mut() {
            object.remove("remoteImages");
        }
        if sources.is_empty() {
            return;
        }
        let mut registry = self
            .images
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let mut replacements = HashMap::new();
        let images = sources
            .into_iter()
            .filter_map(|source| {
                let image = register_remote_image(&mut registry, &source)?;
                replacements.insert(source, image.source.clone());
                Some(json!({
                    "source": image.source,
                    "url": format!("/api/images/{}", image.id),
                    "mime": image.mime
                }))
            })
            .collect::<Vec<_>>();
        if !images.is_empty() {
            replace_queue_inline_image_sources(message, &replacements);
            message["remoteImages"] = Value::Array(images);
        }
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

    fn attach_history_images_for_thread(&self, thread_id: Option<&str>, value: &mut Value) {
        let resolved = thread_id
            .filter(|id| !id.is_empty())
            .or_else(|| value["threadId"].as_str().filter(|id| !id.is_empty()))
            .map(str::to_owned);
        if let Some(tid) = resolved.as_deref() {
            // 仅在 blocking 历史读取路径按需将目标会话的旁路引用索引懒加载到内存 LRU 缓存。
            self.quote_refs.ensure_thread_loaded(tid);
        }
        if value.get("scope").and_then(Value::as_str) == Some("items") {
            for item in value["data"].as_array_mut().into_iter().flatten() {
                self.attach_item_images_for_thread(item, resolved.as_deref());
            }
            return;
        }
        for turn in value["data"].as_array_mut().into_iter().flatten() {
            for item in turn["items"].as_array_mut().into_iter().flatten() {
                self.attach_item_images_for_thread(item, resolved.as_deref());
            }
        }
    }

    fn attach_event_images(&self, event: &mut Value) {
        self.attach_queue_images(event);
        let event_thread_id = event
            .pointer("/params/threadId")
            .and_then(Value::as_str)
            .or_else(|| event.pointer("/params/turn/threadId").and_then(Value::as_str))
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
            .or_else(|| value.pointer("/result/conversationId").and_then(Value::as_str))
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
        self.images
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .images
            .get(id)
            .cloned()
    }

    async fn save_devices(&self, state: &AuthState) -> anyhow::Result<()> {
        let path = self.state_dir.join("remote-access-devices.json");
        let devices = state.devices.clone();
        tokio::task::spawn_blocking(move || {
            crate::settings::atomic_write(&path, &serde_json::to_vec(&devices)?)
        })
        .await?
    }

    async fn reload_access_key(&self) -> anyhow::Result<bool> {
        let mut auth = self.auth.lock().await;
        let (_store, key, locked) = self.access_key_snapshot().await?;
        self.sync_access_key(&mut auth, key, locked);
        Ok(auth.access_key.is_some())
    }

    fn publish_access_policy(&self, settings: &RemoteAccessSettings) {
        *self
            .access_policy
            .write()
            .unwrap_or_else(|error| error.into_inner()) = AccessPolicy {
            enabled: settings.enabled,
            read_only: settings.read_only,
            allow_approvals: settings.allow_approvals,
        };
    }

    fn accepting_requests(&self) -> bool {
        !self.closing.load(Ordering::Acquire)
            && (self.desktop_running.load(Ordering::Acquire)
                || self.running.load(Ordering::SeqCst)
                    && self
                        .access_policy
                        .read()
                        .unwrap_or_else(|e| e.into_inner())
                        .enabled)
    }

    fn authorization(
        self: &Arc<Self>,
        device: Device,
        write_action: Option<&str>,
    ) -> HarnessAuthorization {
        HarnessAuthorization {
            controller: self.clone(),
            device,
            write_action: write_action.map(str::to_owned),
            request_id: None,
        }
    }

    async fn resolve_device(&self, id: &str, key_id: Option<&str>) -> Option<Device> {
        let desktop = self.desktop_device.lock().await;
        // 恢复本机队列与命名时不等待远程密钥文件或设备授权锁。
        if let Some(device) = desktop.as_ref().filter(|device| {
            device.key_id == desktop::DEVICE_KEY_ID
                && device.id == id
                && key_id.is_none_or(|key_id| device.key_id == key_id)
        }) {
            return Some(device.clone());
        }
        drop(desktop);
        self.auth
            .lock()
            .await
            .resolve_device(None, id, key_id)
            .cloned()
    }

    async fn access_key_snapshot(
        &self,
    ) -> anyhow::Result<(AccessKeyStore, Option<AccessKey>, bool)> {
        let state_dir = self.state_dir.clone();
        tokio::task::spawn_blocking(move || {
            let mut store = lock_access_key_store(&state_dir)?;
            let key = store.load()?;
            let locked = store.login_locked(key.as_ref())?;
            Ok((store, key, locked))
        })
        .await?
    }

    fn sync_access_key(&self, auth: &mut AuthState, key: Option<AccessKey>, locked: bool) {
        let changed =
            auth.access_key.as_ref().map(|key| &key.id) != key.as_ref().map(|key| &key.id);
        if changed {
            auth.devices
                .retain(|device| key.as_ref().is_some_and(|key| device.key_id == key.id));
            auth.login_storage_failed_for = None;
            self.publish_event(json!({"method":"remote/authorizationChanged"}));
        }
        auth.login_locked = locked
            || key
                .as_ref()
                .is_some_and(|key| auth.login_storage_failed_for.as_ref() == Some(&key.id));
        auth.access_key = key;
    }

    async fn device_active(&self, id: &str) -> bool {
        if self.desktop_running.load(Ordering::Acquire)
            && self
                .desktop_device
                .lock()
                .await
                .as_ref()
                .is_some_and(|device| device.id == id)
        {
            return !self.closing.load(Ordering::Acquire);
        }
        if !self.running.load(Ordering::SeqCst)
            || !self
                .access_policy
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .enabled
        {
            return false;
        }

        // 用户要求（2026-11-29）降低手机端推送的开销：每条事件仍核对密钥文件（credentials.rs 要求每次都检查
        // 文件与登录状态），但只比较密钥文件和登录锁定标记的长度与修改时间，没变就直接用内存中的授权状态；
        // 变了才加跨进程文件锁完整重读。原先每条事件都持全局授权锁去加独占文件锁、读取并解析密钥文件。
        // 文件戳在重读之前取：重读期间文件再变化，下一条事件会看到不同的文件戳并再次重读。
        // 同一时钟刻度内同长度的改写理论上可能漏判，监控循环每 2 秒的 reconcile 仍会完整重读兜底。
        let stamp = access_key_stamp(&self.state_dir);
        let synced = self
            .access_key_stamp
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            == Some(&stamp);
        if !synced {
            if self.reload_access_key().await.is_err() {
                return false;
            }
            *self
                .access_key_stamp
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(stamp);
        }
        let auth = self.auth.lock().await;
        auth.devices.iter().any(|device| {
            device.id == id
                && device.expires_at_ms > now_ms()
                && auth
                    .access_key
                    .as_ref()
                    .is_some_and(|key| device.key_id == key.id)
        })
    }

    async fn prune_stale_public_devices(&self) {
        let Some(current_origin) = self.public_origin() else {
            return;
        };
        let mut auth = self.auth.lock().await;
        let before = auth.devices.len();
        auth.devices.retain(|device| {
            device.public_origin.is_none()
                || device.public_origin.as_deref() == Some(current_origin.as_str())
        });
        if auth.devices.len() == before {
            return;
        }
        let _ = self.save_devices(&auth).await;
        self.publish_event(json!({"method":"remote/authorizationChanged"}));
    }

    /// 写一条内存观测诊断（规则见 memory_report.rs）。各模块只在自己的锁内计数后立即释放，不复制正文，
    /// 也不同时持有两把锁；只记录数量和大小，不写会话内容、回执结果或设备信息。
    async fn report_memory_usage(&self) {
        let (devices, receipts) = {
            let auth = self.auth.lock().await;
            let mut states = std::collections::BTreeMap::<String, usize>::new();
            let mut compacted = 0usize;
            for receipt in auth.receipts.values() {
                *states.entry(receipt.state.clone()).or_default() += 1;
                compacted += usize::from(receipt.compacted);
            }
            (
                auth.devices.len(),
                json!({"total":auth.receipts.len(),"compacted":compacted,"states":states}),
            )
        };
        let images = self
            .images
            .read()
            .map(|images| json!({"count":images.images.len(),"inlineBytes":images.inline_bytes}))
            .unwrap_or(Value::Null);
        let image_previews = self
            .image_previews
            .lock()
            .map(|cache| {
                let (entries, bytes) = cache.stats();
                json!({"entries":entries,"bytes":bytes})
            })
            .unwrap_or(Value::Null);
        let detail = json!({
            "process":memory_report::process_memory(),
            "devices":devices,
            "receipts":receipts,
            "claude":self.claude.memory_stats().await,
            "codex":self.harness.memory_stats().await,
            "images":images,
            "imagePreviews":image_previews,
            "stateFiles":memory_report::state_file_sizes(&self.state_dir),
            "sharedCaches":cache::metrics(),
            "storageRecords":self._storage.counts().unwrap_or_else(|error| json!({"error":format!("{error:#}")})),
        });
        let _ = crate::diagnostic_log::append_diagnostic_log("harness.memory_usage", detail);
    }

    pub async fn reconcile(self: &Arc<Self>, mut settings: RemoteAccessSettings) {
        if self.shutdown_complete.load(Ordering::Acquire) {
            return;
        }
        if self.closing.load(Ordering::Acquire) {
            // 用户要求计划退出先停止派发和重连；后台配置监视不能在回收途中重新开启服务。
            settings.enabled = false;
        }
        let desktop_active = self.desktop_running.load(Ordering::Acquire);
        // Publish restrictions before any file lock, native call, or tunnel await.
        self.publish_access_policy(&settings);
        // 用户要求远程开关只影响网页和 Android；本机入口运行时继续队列派发与原生连接。
        self.harness
            .enabled
            .store(desktop_active || settings.enabled, Ordering::Release);
        self.claude
            .set_reconnect_enabled(desktop_active || settings.enabled);
        let zrok_target = zrok_target(&settings);
        let key_error = self
            .reload_access_key()
            .await
            .err()
            .map(|error| error.to_string());
        let mut live = self.live.lock().await;
        if self.shutdown_complete.load(Ordering::Acquire) {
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
                self.harness.stop_preparation().await;
                self.claude.release().await;
                self.antigravity.release().await;
            }
            self.prune_stale_public_devices().await;
            return;
        }
        self.running.store(false, Ordering::SeqCst);
        if !desktop_active {
            self.prompt_optimization.cancel_all();
        }
        self.primary.generation.fetch_add(1, Ordering::SeqCst);
        self.stop_frp(&mut live).await;
        if !desktop_active {
            self.harness_connected.store(false, Ordering::SeqCst);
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
            if finished || was_enabled {}
            drop(live);
            // 用户要求关闭即撤下公网入口；Claude 回收可等待，不能持有监听锁让隧道继续运行。
            if !desktop_active {
                self.harness.stop_preparation().await;
                self.claude.release().await;
                self.antigravity.release().await;
            }
            self.prune_stale_public_devices().await;
            return;
        }
        if let Some(error) = key_error {
            if !desktop_active {
                self.harness.stop_preparation().await;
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
                self.running.store(true, Ordering::SeqCst);
            }
            Err(error) => live.error = Some(error.to_string()),
        }
        self.reconcile_primary(&mut live, &settings).await;
        if settings.enabled && (!was_enabled || finished) {
            // 服务重新启用或监听器重建后，恢复 Claude 连接端以接收仍在运行的原生会话事件。
            self.claude.reconnect();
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
            settings.validate_for_desktop_port(self.desktop_port.load(Ordering::Acquire))?;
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
                controller.desktop_running.store(false, Ordering::SeqCst);
            } else {
                controller.running.store(false, Ordering::SeqCst);
            }
        });
        let controller = self.clone();
        let pump = tokio::spawn(async move {
            if !desktop && controller.desktop_running.load(Ordering::Acquire) {
                return;
            }
            let prewarm = async {
                if prewarm_enabled {
                    // 用户要求 Codex 仅使用服务模式；目录预热与服务事件循环并行，不阻塞网页监听。
                    if let Err(error) = controller.harness.prewarm_for_listener().await {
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
            if prewarm_enabled && !controller.closing.load(Ordering::Acquire) {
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
                let notify = controller.harness.event_notify();
                let mut cursor = 0;
                let mut epoch = String::new();
                loop {
                    let notified = notify.notified();
                    tokio::pin!(notified);
                    // 先登记唤醒再排空队列，防止排空与 await 之间丢失并发 push 或连通唤醒信号。
                    notified.as_mut().enable();
                    if controller.harness.enabled.load(Ordering::Acquire)
                        && controller.harness_connected.load(Ordering::Acquire)
                    {
                        let response = controller.harness.drain_events(cursor, &epoch).await;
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
                let notify = controller.harness.event_notify();
                loop {
                    if controller.harness.enabled.load(Ordering::Acquire) {
                        match controller.harness.poll_health().await {
                            Ok(()) => {
                                if !controller.harness_connected.swap(true, Ordering::SeqCst) {
                                    controller.publish_backend_event(
                                        "harness",
                                        json!({"method":"remote/reconnected","params":{"serviceConnected":true}}),
                                    );
                                    // 连通并发布 remote/reconnected 后立即唤醒事件泵排空事件，保证先后顺序。
                                    notify.notify_one();
                                }
                            }
                            Err(_) => {
                                if controller.harness_connected.swap(false, Ordering::SeqCst) {
                                    controller.publish_backend_event(
                                        "harness",
                                        json!({"method":"remote/disconnected"}),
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
        let live = self.live.lock().await;
        let error = live.error.clone();
        let zrok = live.zrok.status();
        let ngrok = live.ngrok.status();
        let primary = self.primary_status(&live);
        drop(live);
        let cleanup = self.claude.cleanup_report();
        let auth = self.auth.lock().await;
        json!({
            "status":"ok", "enabled":settings.enabled,
            "running":self.running.load(Ordering::SeqCst),
            "serviceConnected":self.harness_connected.load(Ordering::SeqCst),
            "closing":self.closing.load(Ordering::Acquire),"claudeCleanup":cleanup,
            "error":error, "addresses":access_addresses(settings),
            "devices":auth.devices.iter().filter(|device|device.expires_at_ms>now_ms())
                .filter(|device|auth.access_key.as_ref().is_some_and(|key|device.key_id==key.id))
                .map(Device::public).collect::<Vec<_>>(),
            "settings":settings, "zrok":zrok, "ngrok":ngrok, "primary":primary,
            "accessKeyConfigured":auth.access_key.is_some(),
            "loginLocked":auth.login_locked
        })
    }

    pub async fn admin(self: &Arc<Self>, action: &str, payload: Value) -> anyhow::Result<Value> {
        if self.closing.load(Ordering::Acquire) {
            anyhow::ensure!(action == "status", "远程后台正在关闭，管理操作尚未执行");
            let settings = self.settings_store().load()?.remote_access;
            return Ok(self.admin_status(&settings).await);
        }
        match action {
            "localBootstrap" | "desktopBootstrap" => self.desktop_bootstrap(),
            "addProjectFolder" => {
                // 仅供带本机私有管理令牌的原生菜单调用；不开放接受任意路径的远程写入口。
                let path = payload["path"].as_str().context("缺少所选文件夹")?;
                let project = self.harness.add_local_folder(path).await?;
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
                self.live.lock().await.zrok.begin_download().await?;
                Ok(self.admin_status(&settings).await)
            }
            "registerZrok" => {
                let email = payload["email"].as_str().context("缺少注册邮箱")?;
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings).await;
                self.live.lock().await.zrok.register(email).await
            }
            "startZrok" => {
                let _operation = self.primary.try_operation()?;
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings.clone()).await;
                anyhow::ensure!(
                    settings.enabled && self.running.load(Ordering::SeqCst),
                    "请先启用远程会话网页"
                );
                let token = payload["token"].as_str();
                let fixed_name = payload["fixedName"].as_str().context("缺少固定公网名称")?;
                let mut live = self.live.lock().await;
                live.zrok
                    .start_public(token, fixed_name, true, &zrok_target(&settings))
                    .await?;
                if self.primary.provider() == primary_route::Provider::Zrok {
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
                anyhow::ensure!(self.running.load(Ordering::SeqCst), "请先启用远程会话网页");
                let token = payload["token"].as_str().context("缺少 ngrok Token")?;
                self.live
                    .lock()
                    .await
                    .ngrok
                    .save_and_test(token, &zrok_target(&settings))
                    .await
            }
            "testZrok" => {
                let settings = self.settings_store().load()?.remote_access;
                self.reconcile(settings).await;
                self.live.lock().await.zrok.check().await
            }
            "revoke" => {
                let id = payload["deviceId"].as_str().context("缺少设备 ID")?;
                let mut auth = self.auth.lock().await;
                auth.devices.retain(|device| device.id != id);
                self.save_devices(&auth).await?;
                drop(auth);
                self.publish_event(json!({"method":"remote/authorizationChanged"}));
                Ok(json!({"status":"ok"}))
            }
            "diagnostics" => self.diagnostics_admin(payload).await,
            _ => anyhow::bail!("不支持的远程管理操作"),
        }
    }

    async fn authorize(&self, headers: &HeaderMap) -> Option<Device> {
        if !self.running.load(Ordering::SeqCst)
            || !self
                .access_policy
                .read()
                .unwrap_or_else(|error| error.into_inner())
                .enabled
        {
            return None;
        }
        if channels::bearer(headers).is_some() {
            let id = self.channels.device_id(headers)?;
            if !self.device_active(&id).await {
                return None;
            }
            return self
                .auth
                .lock()
                .await
                .devices
                .iter()
                .find(|device| device.id == id)
                .cloned();
        }
        let token = cookie_value(headers, COOKIE_NAME)?;
        if token.len() > 256 {
            return None;
        }
        let digest = hash(token);
        // Anonymous and random-cookie requests must not reach key-file/KDF work.
        {
            let auth = self.auth.lock().await;
            if !auth.devices.iter().any(|device| {
                device.expires_at_ms > now_ms() && constant_time_eq(&device.token_hash, &digest)
            }) {
                return None;
            }
        }
        if !self.reload_access_key().await.ok()? {
            return None;
        }
        let mut auth = self.auth.lock().await;
        let key_id = auth.access_key.as_ref()?.id.clone();
        let device = auth.devices.iter_mut().find(|device| {
            device.key_id == key_id
                && constant_time_eq(&device.token_hash, &digest)
                && device.expires_at_ms > now_ms()
        })?;
        device.last_seen_at_ms = now_ms();
        Some(device.clone())
    }

    async fn call_authorized(
        &self,
        action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 将大型状态机转移至堆帧执行，保证 `call_authorized` 外层 Future 体积恒为指针级，
        // 避免单函数连续多次 `.await`（及嵌套 Axum handler）在 Windows debug 1 MiB 线程栈下触发栈溢出。
        Box::pin(self.call_authorized_inner(action, payload, authorization)).await
    }

    async fn call_authorized_inner(
        &self,
        action: &str,
        mut payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 安全防线：剥离客户端不得伪造的服务端内部下划线控制字段（如 _workspaceMentions / _queueEditFingerprint）。
        quote_refs::strip_internal_fields(&mut payload);
        if action == "editQueued" {
            // 必须在组装引用改写 prompt/quotes 前基于客户端原始输入预计算指纹，保证与浏览器只读核对一致。
            payload["_queueEditFingerprint"] = json!(queue_input::fingerprint(action, &payload));
        }
        if action == "nameConversation" {
            return self.conversation_naming.request(&payload, authorization).await;
        }
        // 手动命名与自动标题写回共用锁；用户开始手动改名即停止该会话的后续自动更新。
        let _naming_serial = if action == "rename" {
            let id = payload["threadId"].as_str().unwrap_or("");
            let lock = self.conversation_naming.rename_lock(id).await;
            let guard = lock.lock_owned().await;
            authorization
                .prepare_dispatch()
                .await?
                .commit(|| self.conversation_naming.manual(id))?;
            Some(guard)
        } else {
            None
        };
        if action == "openWorkspace" {
            // 工作区打开使用独立原生实现，但沿用持久回执，浏览器/网关重试不能重复启动应用。
            return open_in::dispatch(payload, authorization)
                .await
                .map_err(Into::into);
        }
        if action == "harnessDiagnostics" {
            return self.harness_diagnostics(&payload, authorization).await;
        }
        if action.ends_with("ScheduledTask") {
            return self
                .scheduled_tasks
                .action(self, action, &payload, authorization)
                .await;
        }
        if matches!(action, "createScheduledMessage" | "cancelScheduledMessage" | "updateScheduledMessage" | "withdrawScheduledMessage") {
            return self
                .scheduled_messages
                .action(self, action, &payload, authorization)
                .await;
        }
        if action == "clearRecentPriority" {
            let clear_started = Instant::now();
            let invalid = || ApiError::new(400, "待清除的优先事项标识无效");
            let ids = payload["threadIds"]
                .as_array()
                .filter(|ids| !ids.is_empty() && ids.len() <= recent_priority::MAX_CLEAR_IDS)
                .ok_or_else(invalid)?
                .iter()
                .map(|id| notification_thread_id(id).ok_or_else(invalid))
                .collect::<Result<std::collections::HashSet<_>, _>>()?;
            let enabled_instances = parse_enabled_instance_ids(&payload)?;
            let priority = &self.harness.recent_priority;
            let observed = priority.revision();
            // 各端传的是点击时看到的候选会话；服务仍以自身状态为准，不信任页面报告的已读、空闲或归属。
            // 仅核对 recent_priority::clearable 所需的空闲/已读/异常/等待与侧边状态，跳过无关的外部占用探测
            // （如 WSL `wsl.exe python3` 与 Claude `holders`/`discover_in`），并在无 Codex 候选时跳过 Codex 侧栏查询。
            let codex_enabled = enabled_instances
                .as_ref()
                .is_none_or(|enabled| enabled.iter().any(|id| id == "codex:local"));
            let needs_codex = codex_enabled
                && ids.iter().any(|id| {
                    !claude::Claude::owns_id(id) && !antigravity::Antigravity::owns_id(id)
                });
            let codex_started = Instant::now();
            let mut sidebar = if needs_codex {
                let mut value = self
                    .call_codex_backend("sidebar", json!({}), authorization)
                    .await
                    .and_then(|value| native_result(value).map_err(Into::into))
                    .map_err(|error| {
                        error.downcast_ref::<ApiError>().cloned().unwrap_or_else(|| {
                            ApiError::new(503, "无法核对会话状态，优先事项未清除")
                        })
                    })?;
                instances::annotate_codex(&mut value);
                if let Some(enabled) = &enabled_instances {
                    instances::filter_sidebar(&mut value, enabled);
                }
                value
            } else {
                json!({
                    "ok": true,
                    "recent": [],
                    "pinnedThreads": [],
                    "sideThreadsComplete": true,
                    "sideThreadsError": null
                })
            };
            let codex_check_ms = if needs_codex {
                codex_started.elapsed().as_millis() as u64
            } else {
                0
            };
            let (claude_rows, antigravity_rows) = tokio::join!(
                self.claude
                    .priority_clear_rows(enabled_instances.as_deref(), &ids),
                self.antigravity
                    .priority_clear_rows(enabled_instances.as_deref(), &ids),
            );
            if let Some(recent) = sidebar["recent"].as_array_mut() {
                recent.extend(claude_rows);
                recent.extend(antigravity_rows);
            }
            if needs_codex {
                self.hydrate_priority_unread_state(&mut sidebar, &ids, authorization)
                    .await;
            }
            let clear_result = authorization
                .prepare_dispatch()
                .await?
                .commit(|| priority.clear_with_snapshot(&sidebar, &ids, observed));
            let mut requested_sample = ids.iter().copied().take(32).collect::<Vec<_>>();
            requested_sample.sort_unstable();
            let duration_ms = clear_started.elapsed().as_millis() as u64;
            match &clear_result {
                Ok(outcome) => {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.priority_clear",
                        json!({
                            "requestId":authorization.request_id,
                            "deviceId":authorization.device.id,
                            "requestedCount":ids.len(),
                            "requestedIdsSample":requested_sample,
                            "removed":outcome.removed,
                            "observedRevision":observed,
                            "currentRevision":outcome.revision,
                            "usedCodexSidebar":needs_codex,
                            "codexCheckMs":codex_check_ms,
                            "durationMs":duration_ms,
                            "sideThreadsComplete":sidebar["sideThreadsComplete"],
                            "sideThreadsError":sidebar["sideThreadsError"],
                            "outcome":"completed",
                        }),
                    );
                }
                Err(error) => {
                    let message = error.to_string().chars().take(512).collect::<String>();
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.priority_clear",
                        json!({
                            "requestId":authorization.request_id,
                            "deviceId":authorization.device.id,
                            "requestedCount":ids.len(),
                            "requestedIdsSample":requested_sample,
                            "observedRevision":observed,
                            "currentRevision":priority.revision(),
                            "usedCodexSidebar":needs_codex,
                            "codexCheckMs":codex_check_ms,
                            "durationMs":duration_ms,
                            "sideThreadsComplete":sidebar["sideThreadsComplete"],
                            "sideThreadsError":sidebar["sideThreadsError"],
                            "outcome":"failed",
                            "error":message,
                        }),
                    );
                }
            }
            let outcome = clear_result?;
            if outcome.removed != 0 {
                self.publish_event(json!({
                    "method": "remote/sidebarChanged",
                    "params": {
                        "reason": "priority",
                        "priorityRevision": outcome.revision,
                        "priorityEpoch": outcome.epoch,
                        "originDeviceId": authorization.device.id,
                        "originRequestId": authorization.request_id,
                    }
                }));
            }
            return Ok(json!({
                "ok": true,
                "removed": outcome.removed,
                "removedIds": outcome.removed_ids,
                "recentPriorityIds": outcome.recent_priority_ids,
                "priorityRevision": outcome.revision,
                "priorityEpoch": outcome.epoch,
            }));
        }
        if action == "setPermissions" {
            let id = payload["threadId"]
                .as_str()
                .filter(|id| notification_thread_id(&json!(id)).is_some())
                .ok_or_else(|| ApiError::new(400, "会话 ID 无效"))?;
            if claude::Claude::is_subagent_id(id) || antigravity::Antigravity::is_subagent_id(id) {
                return Err(ApiError::new(403, "子智能体仅支持只读查看").into());
            }
            let is_claude = claude::Claude::owns_id(id);
            let is_antigravity = antigravity::Antigravity::owns_id(id);
            let _codex_serial = if !is_claude && !is_antigravity {
                Some(self.harness.thread_lock(id).await.lock_owned().await)
            } else {
                None
            };
            if !is_claude && !is_antigravity {
                self.harness.check_deletion_barrier(id).await?;
            }
            // 用户要求侧边继承主会话权限且没有独立切换入口；接口同样禁止保存侧边权限覆盖。
            if self.harness.any_side(id).await || self.antigravity.is_side(id) {
                return Err(ApiError::new(409, "侧边会话沿用创建时继承的主会话权限").into());
            }
            // 只确认原会话身份，不恢复执行；实例来自服务端会话，不能由客户端改投环境。
            let context = self
                .call_backend("workspaceContext", payload.clone(), authorization)
                .await?;
            let backend = if is_claude {
                "claude"
            } else if is_antigravity {
                "antigravity"
            } else {
                "codex"
            };
            let instance = context["instanceId"].as_str().unwrap_or("codex:local");
            let mode = permissions::validate_mode(backend, &payload["permissionMode"])?;
            if backend == "claude" {
                return self
                    .claude
                    .set_permissions(id, mode, authorization)
                    .await
                    .map_err(claude::api_error);
            }
            if backend == "antigravity" {
                return self
                    .antigravity
                    .command_action(
                        action::CommandAction::SetPermissions,
                        &json!({"threadId":id,"permissionMode":mode}),
                        authorization,
                    )
                    .await
                    .map_err(antigravity::api_error);
            }
            let revision = self
                .permissions
                .save(id, instance, mode, authorization)
                .await?;
            let result = json!({"ok":true,"threadId":id,"instanceId":instance,
                "permissionMode":mode,"permissionRevision":revision,"appliesTo":"nextTurn"});
            self.publish_event(json!({"method":"thread/settings/updated","params":result}));
            return Ok(result);
        }
        if matches!(
            action,
            "send" | "retryTurn" | "setGoal" | "editMessage" | "steerQueued" | "createSideThread" | "forkThread"
        ) {
            let _perm_stage = send_timing::stage("permissionLookupMs");
            if let Some(selection) = match payload["threadId"].as_str() {
                Some(id) if claude::Claude::owns_id(id) => {
                    self.claude.permission_selection(id).await?
                }
                Some(id) if antigravity::Antigravity::owns_id(id) => None,
                Some(id) => self.permissions.get(id).await,
                None => None,
            } {
                if payload.get("instanceId").is_some_and(|instance| {
                    instance.as_str() != Some(selection.instance_id.as_str())
                }) {
                    return Err(ApiError::new(409, "会话权限所属实例已变化").into());
                }
                // 用户要求会话选择只影响该会话；发送前带入覆盖，不改写实例全局配置。
                payload["permissionMode"] = json!(selection.mode);
            }
        }
        // OPT-003：在统一执行入口校验 sendMode 枚举与动作/互斥边界，确保内部调用与 HTTP 入口口径一致；
        // 定时消息到期内部调用 send 不携带 sendMode，天然保持安全入队、绝不在执行中插队引导。
        validate_send_mode_payload(action, &payload)?;
        if let Some(mode) = payload.get("permissionMode") {
            let _perm_stage = send_timing::stage("permissionLookupMs");
            let backend = if payload["backend"] == "claude"
                || payload["instanceId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("claude:"))
                || payload["threadId"]
                    .as_str()
                    .is_some_and(claude::Claude::owns_id)
            {
                "claude"
            } else if payload["backend"] == "antigravity"
                || payload["instanceId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("antigravity:"))
                || payload["threadId"]
                    .as_str()
                    .is_some_and(antigravity::Antigravity::owns_id)
            {
                "antigravity"
            } else {
                "codex"
            };
            permissions::validate_mode(backend, mode)?;
            // 覆盖值由服务器重新解析，不能信任客户端提供的任意批准策略或文件目录。
            payload.as_object_mut().unwrap().remove("permissionConfig");
            if backend == "codex"
                && !matches!(action, "create" | "createSideThread")
                && payload["permissionMode"] == "configured"
            {
                payload["permissionConfig"] = self.harness.configured_permissions().await?;
            }
        }
        if matches!(
            action,
            "optimizePrompt" | "promptOptimization" | "cancelPromptOptimize"
        ) {
            // 提示词优化按设置中选定的 Codex / Claude 实例独立执行，不进入当前会话执行引擎准入。
            return execution::Scope::new(
                self.harness.audit.clone(),
                action,
                &payload,
                Some(authorization),
            )
            .recorded(async {
                self.prompt_optimization
                    .call(action, payload, &self.state_dir, authorization)
                    .await
            })
            .await;
        }
        let context_thread_id = payload["threadId"]
            .as_str()
            .filter(|id| {
                action == "thread"
                    && !claude::Claude::owns_id(id)
                    && !antigravity::Antigravity::owns_id(id)
            })
            .map(str::to_owned);
        let codex_creation = matches!(action, "create" | "forkThread")
            && payload["backend"] != "claude"
            && payload["backend"] != "antigravity"
            && !payload["instanceId"]
                .as_str()
                .is_some_and(|id| id.starts_with("claude:") || id.starts_with("antigravity:"))
            && !payload["threadId"].as_str().is_some_and(|id| {
                claude::Claude::owns_id(id) || antigravity::Antigravity::owns_id(id)
            });
        let creation_mode = codex_creation
            .then(|| payload.get("permissionMode").cloned())
            .flatten();
        let creation_instance = payload["instanceId"]
            .as_str()
            .unwrap_or("codex:local")
            .to_owned();
        let codex_request = payload["backend"] != "claude"
            && payload["backend"] != "antigravity"
            && !creation_instance.starts_with("claude:")
            && !creation_instance.starts_with("antigravity:")
            && !payload["threadId"]
                .as_str()
                .is_some_and(|id| {
                    claude::Claude::owns_id(id) || antigravity::Antigravity::owns_id(id)
                });
        if codex_request
            && payload["reasoningEffort"] == "ultra"
            && !instance_settings::ultra_enabled(&self.state_dir, &creation_instance)?
        {
            return Err(
                ApiError::new(409, "当前实例未开放 Ultra 思考深度，请先在设置中开启").into(),
            );
        }
        let detail_id = (action == "thread")
            .then(|| payload["threadId"].as_str().map(str::to_owned))
            .flatten();
        // OPT-011：前端分传纯提问 `prompt` + 结构化 `quotes`，由后端单一真源完成校验与「引用在前、提问在后」纯净 Markdown 组装，
        // 同步生成隔离的默认标题与自动命名源文本；写前仅纯内存暂存旁路索引，确认接受后再经 blocking 池落盘。
        // 全部辅助异步分支均通过 `Box::pin(...)` 在堆帧执行，避免内联叠加进 `call_authorized` 状态机撑爆 Windows 栈帧。
        if codex_request
            && action == "editMessage"
            && let Some(tid) = payload["threadId"].as_str().filter(|s| !s.is_empty())
            && let Some(prev_targets) =
                Box::pin(self.prepare_edit_previous_quote_paths(tid, authorization)).await
        {
            payload["_previousQuoteWorkspacePaths"] = prev_targets;
        }
        let pending_quote_commit = Box::pin(self.prepare_quote_submission(
            action,
            &mut payload,
            codex_request,
            authorization,
        ))
        .await?;
        // 用户选择方案 A：覆盖全部 Codex 写入动作（create / send / editMessage / editQueued，排除 goalMode），
        // 即使未携带 quotes 也要从纯正文中提取行内 `@path` 并经严格工作区边界解析后写入 `_workspaceMentions`。
        if pending_quote_commit.is_none()
            && codex_request
            && matches!(action, "create" | "send" | "editMessage" | "editQueued")
            && payload["goalMode"] != true
        {
            Box::pin(self.resolve_codex_workspace_mentions(&mut payload, None, authorization)).await;
        }
        let fork_source_thread = (action == "forkThread")
            .then(|| payload["threadId"].as_str().map(str::to_owned))
            .flatten();
        let fork_turn_id = (action == "forkThread")
            .then(|| {
                payload["turnId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .flatten();
        let naming_input = matches!(action, "create" | "send")
            .then(|| json!({"threadId":payload["threadId"],"prompt":queue_input::naming_prompt(&payload),
                "clientUserMessageId":payload["clientUserMessageId"]}));
        if naming_input.is_some() && let Some(id) = payload["threadId"].as_str().filter(|s| !s.is_empty()) {
            self.conversation_naming.remember_owner(id, &authorization.device.id);
        }
        if naming_input.is_some()
            && (payload["backend"] == "antigravity"
                || payload["instanceId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("antigravity:"))
                || payload["threadId"]
                    .as_str()
                    .is_some_and(antigravity::Antigravity::owns_id))
        {
            // 只标记用户的普通输入；ACP 后续确认不能把自主目标续跑或历史编辑重放计入命名。
            payload["_namingInput"] = json!(true);
        }
        let priority = &self.harness.recent_priority;
        let observed_priority = (action == "sidebar").then(|| priority.revision());
        // 临时侧边关闭即释放内容，和删除会话一样要清掉它的定时消息。
        let closing_side = (action == "closeSideThread")
            .then(|| payload["threadId"].as_str().map(str::to_owned))
            .flatten();
        let mut value = match self.call_backend(action, payload, authorization).await {
            Ok(value) => value,
            Err(error) => {
                if let Some((pending_key, target_tid, entry)) = pending_quote_commit {
                    // 仅明确拒绝（!outcome_unknown）或新建会话无已知 threadId 时丢弃暂存；
                    // 已有会话在“结果未知”（如传输断连/确认通道关闭）时须同 Ok(outcomeUnknown) 一样落盘，
                    // 防止实际已写入原生历史的消息永久丢失旁路引用索引。
                    let definite_reject = error
                        .downcast_ref::<ApiError>()
                        .is_some_and(|api_err| !api_err.outcome_unknown);
                    if !definite_reject && let Some(tid) = target_tid {
                        let quote_refs_commit = self.quote_refs.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            quote_refs_commit.commit_pending(&pending_key, &tid, entry);
                        })
                        .await;
                    } else {
                        self.quote_refs.discard_pending(&pending_key);
                    }
                }
                return Err(error);
            }
        };
        if let Some((pending_key, target_tid, entry)) = pending_quote_commit {
            let committed_tid = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or(target_tid);
            if (value["ok"] == true || value["outcomeUnknown"] == true)
                && let Some(tid) = committed_tid
            {
                let quote_refs_commit = self.quote_refs.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    quote_refs_commit.commit_pending(&pending_key, &tid, entry);
                })
                .await;
            } else {
                self.quote_refs.discard_pending(&pending_key);
            }
        }
        if action == "forkThread"
            && value["ok"] == true
            && let Some(source_id) = fork_source_thread.as_deref()
            && let Some(new_id) = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
                .filter(|s| !s.is_empty())
        {
            Box::pin(self.copy_forked_thread_quotes(
                source_id,
                new_id,
                fork_turn_id.as_deref(),
                &value,
                authorization,
            ))
            .await;
        }
        let _post_accept_stage = send_timing::stage("postAcceptMs");
        let removed_thread = if action == "deleteThread" && value["deleted"] == true {
            value["threadId"].as_str().map(str::to_owned)
        } else {
            // 仅临时侧边关闭释放时清理定时消息；持久侧边仅关闭标签（historyRetained: true）时保留原定时消息。
            closing_side.filter(|_| value["ok"] == true && value["historyRetained"] != true)
        };
        if let Some(id) = removed_thread {
            self.scheduled_messages.remove_thread(&id).await;
            let quote_refs_rm = self.quote_refs.clone();
            let id_rm = id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                quote_refs_rm.remove_thread(&id_rm);
            })
            .await;
        }
        if let Some(observed) = observed_priority
            && value["ok"] == true
            && priority.annotate(&mut value, observed)
        {
            self.publish_event(json!({"method":"remote/sidebarChanged","params":{"reason":"priority"}}));
        }
        // 定时消息属于 Harness 自有存储；在三类实例目录合并后统一补摘要，不改变原优先事项名单。
        if action == "sidebar" && value["ok"] == true {
            self.scheduled_messages.annotate_sidebar(&mut value).await;
        }
        if matches!(action, "thread" | "history" | "relatedThreads") && value["ok"] == true {
            self.scheduled_messages.annotate_response(action, &mut value).await;
        }
        // 没有首轮的主会话分支也应出现在所有端；仅浏览和恢复旧会话不产生创建回执。
        if value["ok"] == true
            && matches!(action, "create" | "forkThread")
            && let Some(id) = value["conversationId"].as_str().or_else(|| value["threadId"].as_str())
        {
            priority.promote(id);
            self.publish_event(json!({"method":"remote/sidebarChanged","params":{"reason":"priority"}}));
        }
        if let Some(input) = naming_input {
            self.conversation_naming
                .accepted(action, &input, &value, &authorization.device.id);
        }
        if codex_request && action == "models" {
            instance_settings::filter_models(
                &mut value,
                instance_settings::ultra_enabled(&self.state_dir, &creation_instance)?,
            );
            value = instance_settings::decorate_codex_model_visibility(
                &self.state_dir,
                &creation_instance,
                value,
            )?;
        }
        if let Some(mode) = creation_mode
            .or_else(|| codex_creation.then(|| value["permissionMode"].clone()))
            .and_then(|mode| mode.as_str().map(str::to_owned))
        {
            if let Some(id) = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
            {
                if let Err(error) = self
                    .permissions
                    .save(id, &creation_instance, &mode, authorization)
                    .await
                {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.permissions.persist_failed",
                        json!({"threadId":id,"error":error.to_string()}),
                    );
                    value["permissionWarning"] = json!(
                        "本轮已使用所选权限，但会话权限保存失败，请重新选择；不要重复发送消息"
                    );
                }
            }
        }
        if let Some(id) = detail_id
            && let Some(selection) = self.permissions.get(&id).await
            && value["thread"].is_object()
            && value["thread"]["serviceSide"] != true
        {
            value["thread"]["permissionMode"] = json!(selection.mode);
            value["thread"]["permissionRevision"] = json!(selection.revision);
        }
        if let Some(thread_id) = context_thread_id
            && context_usage::needs_usage(&value, &thread_id)
        {
            let value = Box::pin(self.fill_context_usage_missing(thread_id, value)).await;
            authorization.check().await?;
            return Ok(value);
        }
        Ok(value)
    }

    async fn fill_context_usage_missing(&self, thread_id: String, value: Value) -> Value {
        let live_home = self.harness.live_codex_home_dir().await;
        let settings_path = self.state_dir.join("settings.json");
        let fallback = value.clone();
        tokio::task::spawn_blocking(move || {
            let home = live_home.unwrap_or_else(|| {
                let settings = SettingsStore::new(settings_path)
                    .load()
                    .unwrap_or_default();
                crate::codex_home::codex_home_dir_for_settings(&settings)
            });
            context_usage::fill_missing(&home, &thread_id, value)
        })
        .await
        .unwrap_or(fallback)
    }

    async fn codex_session_metrics_fallback(&self, id: String) -> Value {
        let live_home = self.harness.live_codex_home_dir().await;
        let settings_path = self.state_dir.join("settings.json");
        let first_token = self.harness.session_first_token(&id).await;
        let live_turn = self.harness.session_live_turn(&id).await;
        let attached = self.harness.any_side(&id).await;
        tokio::task::spawn_blocking(move || {
            let home = live_home.unwrap_or_else(|| {
                let settings = SettingsStore::new(settings_path)
                    .load()
                    .unwrap_or_default();
                crate::codex_home::codex_home_dir_for_settings(&settings)
            });
            session_metrics::codex_thread_live(&home, &id, first_token, attached, live_turn)
        })
        .await
        .unwrap_or(Value::Null)
    }

    async fn harness_diagnostics(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let thread_id = payload["threadId"]
            .as_str()
            .filter(|id| notification_thread_id(&json!(id)).is_some())
            .map(str::to_owned);
        let mut enabled_instance_ids = vec!["codex:local".to_owned()];
        // 目标是 Claude / Antigravity 会话时只补查该会话所属实例，避免诊断入口默认扫描所有环境。
        if let Some(id) = thread_id
            .as_deref()
            .filter(|id| claude::Claude::owns_id(id))
            && let Ok(instance_id) = self.claude.instance_id(id).await
        {
            enabled_instance_ids.push(instance_id);
        } else if let Some(id) = thread_id
            .as_deref()
            .filter(|id| antigravity::Antigravity::owns_id(id))
            && let Ok(instance_id) = self.antigravity.instance_id(id).await
        {
            enabled_instance_ids.push(instance_id);
        }
        let sidebar = self
            .call_backend(
                "sidebar",
                json!({"enabledInstanceIds":enabled_instance_ids}),
                authorization,
            )
            .await?;
        let mut target = Value::Null;
        let mut detail = Value::Null;
        let mut related = Value::Null;
        let mut thread_read_error = Value::Null;
        let mut related_threads_error = Value::Null;
        let mut related_for_id = Value::Null;
        if let Some(id) = thread_id.as_deref() {
            target = ["recent", "pinnedThreads"]
                .into_iter()
                .flat_map(|key| sidebar[key].as_array().into_iter().flatten())
                .find(|row| row["id"].as_str() == Some(id))
                .cloned()
                .unwrap_or(Value::Null);
            match self
                .call_backend("thread", json!({"threadId":id}), authorization)
                .await
            {
                Ok(value) => {
                    detail = value;
                    related_for_id = detail["thread"]["parentThreadId"]
                        .as_str()
                        .or_else(|| detail["thread"]["attachedToThreadId"].as_str())
                        .unwrap_or(id)
                        .into();
                }
                Err(error) => {
                    thread_read_error = json!(format!("{error:#}"));
                    related_for_id = json!(id);
                }
            }
            let related_id = related_for_id.as_str().unwrap_or(id);
            match self
                .call_backend(
                    "relatedThreads",
                    json!({"threadId":related_id}),
                    authorization,
                )
                .await
            {
                Ok(value) => related = value,
                Err(error) => related_threads_error = json!(format!("{error:#}")),
            }
        }
        let unknown_unread_ids = ["recent", "pinnedThreads"]
            .into_iter()
            .flat_map(|key| sidebar[key].as_array().into_iter().flatten())
            .filter_map(|row| {
                row["hasUnreadTurn"]
                    .is_null()
                    .then(|| row["id"].as_str())
                    .flatten()
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>();
        Ok(json!({
            "ok":true,
            "capturedAtMs":now_ms(),
            "buildId":crate::assets::DIAGNOSTIC_BUILD_ID,
            "version":crate::version::VERSION,
            "runtime":{
                "desktop":true,
                "desktopRunning":self.desktop_running.load(Ordering::Acquire),
                "serviceConnected":self.harness_connected.load(Ordering::Acquire),
                "codexHarnessEnabled":self.harness.enabled.load(Ordering::Acquire),
                "closing":self.closing.load(Ordering::Acquire),
                "desktopPort":self.desktop_port.load(Ordering::Acquire)
            },
            "priority":{
                "ids":sidebar["recentPriorityIds"],
                "clearableIds":sidebar["recentPriorityClearableIds"],
                "unknownUnreadIds":unknown_unread_ids,
                "sideThreadsComplete":sidebar["sideThreadsComplete"],
                "sideThreadsError":sidebar["sideThreadsError"]
            },
            "persistentSides":{
                "ids":sidebar["sideThreadIds"],
                "unread":sidebar["unreadSideThreads"]
            },
            "target":{
                "requestedId":thread_id,
                "foundInSidebar":!target.is_null(),
                "relatedForId":related_for_id,
                "sidebar":target,
                "threadRead":detail["thread"],
                "threadReadError":thread_read_error,
                "relatedThreads":related,
                "relatedThreadsError":related_threads_error
            }
        }))
    }

    /// 为 Codex `editMessage` 预取需要剥离的旧工作区整文件 mention 目标路径集合：
    /// 优先直接消费 `QuoteSummary.resolved_path` 单一真源，并对尚无 `resolved_path` 的老记录经 Git 工作区根与
    /// 文件本体 `canonicalize`（校验结果仍在 `canon_root` 内）补全，覆盖 Git 子目录、软链接文件与 WSL UNC。
    async fn prepare_edit_previous_quote_paths(
        &self,
        tid: &str,
        authorization: &HarnessAuthorization,
    ) -> Option<Value> {
        let quote_refs_lookup = self.quote_refs.clone();
        let tid_owned = tid.to_owned();
        let (resolved_saved, legacy_rel_paths) = tokio::task::spawn_blocking(move || {
            quote_refs_lookup.workspace_file_targets_for_thread(&tid_owned)
        })
        .await
        .ok()?;
        if resolved_saved.is_empty() && legacy_rel_paths.is_empty() {
            return None;
        }
        let mut resolved_targets = resolved_saved;
        if !legacy_rel_paths.is_empty() {
            if let Ok(ctx_res) = self
                .call_codex_backend("workspaceContext", json!({"threadId": tid}), authorization)
                .await
                && let Ok(ctx) = native_result(ctx_res)
                && ctx["hostId"] == "local"
                && let Some(cwd_str) = ctx["cwd"].as_str().filter(|s| !s.is_empty())
            {
                let cwd = PathBuf::from(cwd_str);
                if cwd.is_absolute()
                    && let Ok(ws_root) = workspace::resolve_workspace_root(cwd, authorization).await
                {
                    let rels_for_fs = legacy_rel_paths.clone();
                    let extra = tokio::task::spawn_blocking(move || {
                        let mut paths = Vec::new();
                        let canon_root = std::fs::canonicalize(&ws_root).ok();
                        for rel in &rels_for_fs {
                            let joined = ws_root.join(rel);
                            paths.push(joined.to_string_lossy().into_owned());
                            if let Some(canon) = &canon_root {
                                paths.push(canon.join(rel).to_string_lossy().into_owned());
                                // 对工作区内软链接文件本体同步做 canonicalize，匹配写入时解析出的真实物理目标路径。
                                if let Ok(canon_target) = std::fs::canonicalize(&joined)
                                    && canon_target.starts_with(canon)
                                {
                                    paths.push(canon_target.to_string_lossy().into_owned());
                                }
                            }
                        }
                        paths
                    })
                    .await
                    .unwrap_or_default();
                    resolved_targets.extend(extra);
                }
            }
            // 同时附带相对路径作为无 workspaceContext 时的兜底匹配。
            resolved_targets.extend(legacy_rel_paths);
        }
        (!resolved_targets.is_empty()).then(|| json!(resolved_targets))
    }

    /// 用户选择方案 A + OPT-011：合并工作区整文件引用（`assembled.workspace_file_paths`）与纯正文行内 `@path` 提及，
    /// 单次调用 `workspace::resolve_strict_workspace_targets_batch` 核验物理工作区边界（拒绝软链接逃逸、引擎目录与 `.git`）；
    /// 有 `workspaceFile` 引用时在 `stage_pending` 之前回填单源 `resolved_path`，并按规范化物理路径去重写入 `_workspaceMentions`。
    async fn resolve_codex_workspace_mentions(
        &self,
        payload: &mut Value,
        assembled: Option<&mut quote_refs::AssembledMessage>,
        authorization: &HarnessAuthorization,
    ) {
        if payload["goalMode"] == true {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }
        let pure_prompt_text = assembled
            .as_deref()
            .map(|item| item.pure_prompt.as_str())
            .unwrap_or_else(|| payload["prompt"].as_str().unwrap_or(""));

        let mut candidates: Vec<(String, String, Option<bool>, bool)> = Vec::new();
        let mut seen_rels = std::collections::HashSet::new();
        if let Some(assembled_ref) = assembled.as_deref() {
            for (name, rel_path, is_dir) in &assembled_ref.workspace_file_paths {
                if seen_rels.insert(rel_path.clone()) {
                    candidates.push((name.clone(), rel_path.clone(), Some(*is_dir), true));
                }
            }
        }
        for rel_path in quote_refs::extract_inline_workspace_mentions(pure_prompt_text) {
            if seen_rels.insert(rel_path.clone()) {
                let name = std::path::Path::new(&rel_path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&rel_path)
                    .to_owned();
                candidates.push((name, rel_path, None, false));
            }
        }
        if candidates.is_empty() {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }

        let identity = if let Some(tid) = payload["threadId"].as_str().filter(|s| !s.is_empty()) {
            Some(json!({"threadId": tid}))
        } else if let Some(pid) = payload["projectId"].as_str().filter(|s| !s.is_empty()) {
            Some(json!({"projectId": pid}))
        } else {
            None
        };
        let Some(identity) = identity else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        let Ok(ctx_res) = self
            .call_codex_backend("workspaceContext", identity, authorization)
            .await
        else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        let Ok(ctx) = native_result(ctx_res) else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        if ctx["hostId"] != "local" {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }
        let Some(cwd_str) = ctx["cwd"].as_str().filter(|s| !s.is_empty()) else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        let cwd = PathBuf::from(cwd_str);
        if !cwd.is_absolute() {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }

        let meta_by_rel: HashMap<String, (String, bool)> = candidates
            .iter()
            .map(|(name, rel, _, from_quote)| (rel.clone(), (name.clone(), *from_quote)))
            .collect();
        let batch_items: Vec<(String, Option<bool>)> = candidates
            .into_iter()
            .map(|(_, rel, expected_is_dir, _)| (rel, expected_is_dir))
            .collect();
        let Ok(resolved_targets) =
            workspace::resolve_strict_workspace_targets_batch(cwd, batch_items, authorization).await
        else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };

        let mut mentions = Vec::new();
        let mut resolved_map = HashMap::new();
        let mut seen_physical = std::collections::HashSet::new();
        for (rel_path, full_path) in resolved_targets {
            let Some((name, from_quote)) = meta_by_rel.get(&rel_path) else {
                continue;
            };
            let full_str = full_path.to_string_lossy().into_owned();
            if *from_quote {
                resolved_map.insert(rel_path.clone(), full_str.clone());
            }
            if seen_physical.insert(quote_refs::normalize_mention_cmp_path(&full_str)) {
                mentions.push(json!({
                    "name": name,
                    "path": full_str,
                    "relativePath": rel_path,
                    "quoteWorkspaceFile": *from_quote
                }));
            }
        }
        if let Some(assembled_mut) = assembled {
            assembled_mut.attach_resolved_workspace_paths(&resolved_map);
        }
        quote_refs::set_codex_workspace_mentions(payload, mentions);
    }

    /// 校验、组装带引用的发送/编辑载荷，解析 Codex 原位整文件与行内 `@path` mention 并回填单源 `resolved_path`，随后暂存旁路索引。
    async fn prepare_quote_submission(
        &self,
        action: &str,
        payload: &mut Value,
        codex_request: bool,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Option<(String, Option<String>, quote_refs::MessageQuoteEntry)>> {
        if !matches!(action, "send" | "create" | "editMessage" | "editQueued")
            || !quote_refs::has_quotes(payload)
        {
            return Ok(None);
        }
        if payload["goalMode"] == true {
            return Err(ApiError::new(400, "目标模式暂不支持携带引用内容").into());
        }
        let parsed_quotes = quote_refs::parse_and_validate_quotes(&payload["quotes"])?;
        let raw_prompt = payload["prompt"].as_str().unwrap_or("");
        let client_msg_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let mut assembled = quote_refs::assemble_message(
            raw_prompt,
            parsed_quotes,
            client_msg_id.clone(),
        )?;
        let title_source =
            quote_refs::default_title_source(&assembled.pure_prompt, &assembled.quotes);
        let naming_source =
            quote_refs::naming_prompt_source(&assembled.pure_prompt, &assembled.quotes);
        let sanitized_quotes = quote_refs::sanitize_quotes_for_storage(&assembled.quotes);
        if codex_request {
            Box::pin(self.resolve_codex_workspace_mentions(
                payload,
                Some(&mut assembled),
                authorization,
            ))
            .await;
        }
        payload["prompt"] = json!(assembled.assembled_prompt);
        payload["quotes"] = sanitized_quotes.clone();
        // 保留前端 composerDraft.text 原文不覆写，防止破坏带偏移量的 Skill token `_offset` 还原。
        if let Some(draft) = payload.get_mut("composerDraft").and_then(Value::as_object_mut) {
            draft.insert("quotes".into(), sanitized_quotes);
        }
        payload["_quoteTitleSource"] = json!(title_source);
        payload["_quoteNamingSource"] = json!(naming_source);
        let target_tid = (action != "create")
            .then(|| {
                payload["threadId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .flatten();
        let pending_key = client_msg_id
            .unwrap_or_else(|| format!("{action}-quote-{}", uuid::Uuid::new_v4()));
        self.quote_refs
            .stage_pending(&pending_key, target_tid.as_deref(), assembled.entry.clone());
        Ok(Some((pending_key, target_tid, assembled.entry)))
    }

    /// 分支到新聊天（`forkThread`）成功后浅拷贝截至分叉点的旁路引用索引，独立生命周期：
    /// 仅当父会话存在旁路引用时才执行分页采集；若分页失败或游标成环，保守回退 `None` 全量拷贝不误删。
    async fn copy_forked_thread_quotes(
        &self,
        source_id: &str,
        new_id: &str,
        fork_turn_id: Option<&str>,
        value: &Value,
        authorization: &HarnessAuthorization,
    ) {
        let source_has_quotes = {
            let quote_refs_check = self.quote_refs.clone();
            let source_owned = source_id.to_owned();
            tokio::task::spawn_blocking(move || quote_refs_check.has_entries(&source_owned))
                .await
                .unwrap_or(false)
        };
        if !source_has_quotes {
            return;
        }
        let keep_hashes = if fork_turn_id.is_some() {
            let mut hashes = std::collections::HashSet::new();
            let collect_turns = |turns: &[Value], out: &mut std::collections::HashSet<String>| {
                for turn in turns {
                    for item in turn["items"].as_array().into_iter().flatten() {
                        if matches!(
                            item["type"].as_str(),
                            Some("userMessage" | "steeringUserMessage")
                        ) && let Some(h) = quote_refs::item_text_hash(item)
                        {
                            out.insert(h);
                        }
                    }
                }
            };
            if let Some(turns) = value["thread"]["turns"]
                .as_array()
                .or_else(|| value["turns"].as_array())
            {
                collect_turns(turns, &mut hashes);
                Some(hashes)
            } else {
                let mut cursor: Option<String> = None;
                let mut seen_cursors = std::collections::HashSet::new();
                let mut complete = false;
                for _ in 0..100 {
                    let mut req = json!({"threadId": new_id, "limit": 200});
                    if let Some(c) = cursor.as_deref() {
                        req["cursor"] = json!(c);
                    }
                    let Ok(hist_res) = self.call_backend("history", req, authorization).await else {
                        complete = false;
                        break;
                    };
                    let Ok(hist) = native_result(hist_res) else {
                        complete = false;
                        break;
                    };
                    if hist["scope"] == "items" {
                        for item in hist["data"].as_array().into_iter().flatten() {
                            if matches!(
                                item["type"].as_str(),
                                Some("userMessage" | "steeringUserMessage")
                            ) && let Some(h) = quote_refs::item_text_hash(item)
                            {
                                hashes.insert(h);
                            }
                        }
                    } else if let Some(turns) = hist["data"].as_array() {
                        collect_turns(turns, &mut hashes);
                    }
                    let next = hist["nextCursor"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    match next {
                        None => {
                            complete = true;
                            break;
                        }
                        Some(next_cursor) if seen_cursors.insert(next_cursor.clone()) => {
                            cursor = Some(next_cursor);
                        }
                        Some(_) => {
                            // 遇到跨页重复游标成环说明历史页不完整，保守回退 None 避免误删未遍历轮次的引用索引。
                            complete = false;
                            break;
                        }
                    }
                }
                if complete { Some(hashes) } else { None }
            }
        } else {
            None
        };
        let quote_refs_fork = self.quote_refs.clone();
        let source_owned = source_id.to_owned();
        let new_owned = new_id.to_owned();
        let _ = tokio::task::spawn_blocking(move || {
            quote_refs_fork.copy_thread_filtered(&source_owned, &new_owned, keep_hashes.as_ref());
        })
        .await;
    }

    async fn call_backend(
        &self,
        action: &str,
        mut payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use action::{CommandAction, HarnessAction, QueueAction, ReadAction};

        if self.closing.load(Ordering::Acquire) {
            return Err(ApiError::new(503, "远程服务正在关闭，操作尚未派发").into());
        }
        let action_kind = HarnessAction::parse(action);
        if matches!(
            action_kind,
            HarnessAction::Command(
                CommandAction::Send | CommandAction::Create | CommandAction::Queue(QueueAction::Edit)
            )
        ) {
            queue_input::validate_draft(&payload)?;
        }
        // 仅在缺失时计算兜底指纹，绝不覆盖 `call_authorized` 在引用组装改写 prompt/quotes 之前基于原始载荷预计算的指纹。
        if matches!(
            action_kind,
            HarnessAction::Command(CommandAction::Queue(
                QueueAction::Edit | QueueAction::CancelEdit
            ))
        ) && payload.get("_queueEditFingerprint").is_none()
        {
            payload["_queueEditFingerprint"] =
                json!(queue_input::fingerprint(action_kind.as_str(), &payload));
        }
        let instance_id = payload
            .get("instanceId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 160)
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::new(400, "会话实例标识无效"))
            })
            .transpose()?;
        if let Some(id) = &instance_id {
            let backend = id.split(':').next().unwrap_or("");
            if !instances::TYPES.iter().any(|kind| kind.id == backend) {
                return Err(ApiError::new(400, "未知会话实例类型").into());
            }
            if payload.get("backend").is_some_and(|value| value != backend) {
                return Err(ApiError::new(409, "会话类型与实例不匹配").into());
            }
            payload["backend"] = json!(backend);
        }
        let thread_id_owned = payload["threadId"].as_str().map(str::to_owned);
        let thread_id = thread_id_owned.as_deref();
        let claude_thread = thread_id.is_some_and(claude::Claude::owns_id);
        let antigravity_thread = thread_id.is_some_and(antigravity::Antigravity::owns_id);
        if action_kind == HarnessAction::Command(CommandAction::ReleaseExternalHolders)
            && !claude_thread
        {
            // 只有 Claude 会话能核对并关闭别的进程的持有；Codex 与 Antigravity 的占用提示仍只提供重试。
            return Err(ApiError::new(409, "仅 Claude 会话支持关闭其他占用").into());
        }
        if action_kind == HarnessAction::Command(CommandAction::RetryTurn)
            && (claude_thread || antigravity_thread)
        {
            // 用户要求仅在支持原生空输入续跑的 Codex 实例开放原位重试；Claude 与 Antigravity 不支持该接口。
            return Err(ApiError::new(409, "当前实例不支持原位重试").into());
        }
        let requested_owned = payload["backend"].as_str().map(str::to_owned);
        let requested = requested_owned.as_deref();
        if requested.is_some_and(|backend| !instances::TYPES.iter().any(|kind| kind.id == backend))
        {
            return Err(ApiError::new(400, "会话后端无效").into());
        }
        if requested.is_some_and(|backend| !matches!(backend, "codex" | "claude" | "antigravity"))
        {
            // 新类型可先注册检测和设置，但必须提供执行适配器后才能派发，不能默认落到 Codex。
            return Err(ApiError::new(409, "该会话类型的执行接入尚未支持").into());
        }
        // 用户要求创建后类型固定；以已保存会话身份路由，不能由页面改写。
        if thread_id.is_some()
            && let Some(backend) = requested
        {
            let expected_backend = if claude_thread {
                "claude"
            } else if antigravity_thread {
                "antigravity"
            } else {
                "codex"
            };
            if backend != expected_backend {
                return Err(ApiError::new(409, "已创建的会话不能切换运行类型").into());
            }
        }
        // 用户要求每个实例独立控制；已有会话的实例来自保存身份，客户端不能通过参数改投另一个环境。
        if let Some(id) = &instance_id {
            let expected = if let Some(thread_id) = thread_id {
                if claude_thread {
                    self.claude.instance_id(thread_id).await?
                } else if antigravity_thread {
                    self.antigravity.instance_id(thread_id).await?
                } else {
                    "codex:local".into()
                }
            } else {
                id.clone()
            };
            if *id != expected {
                return Err(ApiError::new(409, "已创建的会话不能切换运行实例").into());
            }
            if requested == Some("codex") && id != "codex:local" {
                return Err(ApiError::new(409, "该 Codex 实例的执行接入尚未支持").into());
            }
        }
        // Antigravity 子代理只允许只读动作：在附件落盘与路径映射之前拦截写请求，避免产生临时文件或返回 409。
        if antigravity_thread
            && let Some(id) = thread_id
            && antigravity::Antigravity::is_subagent_id(id)
            && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_preflight())
        {
            return Err(ApiError::new(
                403,
                "Antigravity 子代理仅支持只读查看，请返回主会话操作",
            )
            .into());
        }
        if desktop_images::has_refs(&payload) {
            let _stage = send_timing::stage("attachmentsStageMs");
            // 用户要求全实例与全端统一暂存架构：桌面与远程设备均可提交归属自身的暂存原图引用，
            // 在此按 device.id 隔离校验并解析为 localPath（不修改磁盘原图），再由 Codex/Claude/Antigravity 出站层无感适配。
            if !matches!(
                action_kind,
                HarnessAction::Command(
                    CommandAction::Send
                        | CommandAction::Create
                        | CommandAction::SetGoal
                        | CommandAction::Queue(QueueAction::Edit)
                )
            ) {
                return Err(ApiError::new(400, "当前操作不接受图片附件").into());
            }
            desktop_images::resolve(self.state_dir.clone(), &mut payload, authorization).await?;
        }
        if payload.get("files").is_some() {
            let _stage = send_timing::stage("attachmentsStageMs");
            if !matches!(
                action_kind,
                HarnessAction::Command(
                    CommandAction::Send
                        | CommandAction::Create
                        | CommandAction::SetGoal
                        | CommandAction::Queue(QueueAction::Edit)
                )
            ) {
                return Err(ApiError::new(400, "当前操作不接受文件和文件夹附件").into());
            }
            let paths = input_files::stage(self.state_dir.clone(), &payload, authorization).await?;
            if claude_thread || requested == Some("claude") {
                let config = if !claude_thread {
                    match &instance_id {
                        Some(id) => Some(self.claude_instance_config(id).await?),
                        None => None,
                    }
                } else {
                    None
                };
                let target_paths = self.claude
                    .local_input_paths(thread_id, config, paths)
                    .await
                    .map_err(|error| {
                        ApiError::new(
                            409,
                            format!("附件无法映射到目标 Claude 环境，消息尚未发送：{error}"),
                        )
                    })?
                    ;
                // Claude 原生 CLI 当前仍通过正文接收目标 WSL 路径；Codex 走下方结构化 mention。
                input_files::replace_paths(&mut payload, target_paths.iter().map(PathBuf::from).collect())?;
                input_files::append_paths(&mut payload, target_paths);
            } else if antigravity_thread || requested == Some("antigravity") {
                let config = if !antigravity_thread {
                    match &instance_id {
                        Some(id) => Some(self.antigravity_instance_config(id).await?),
                        None => None,
                    }
                } else {
                    None
                };
                let target_paths = self
                    .antigravity
                    .local_input_paths(thread_id, config, paths)
                    .await
                    .map_err(|error| {
                        ApiError::new(
                            409,
                            format!("附件无法映射到目标 Antigravity 环境，消息尚未发送：{error}"),
                        )
                    })?;
                // Antigravity ACP 协议中通过正文携带映射后的文件路径，保持纯 ACP 协议边界。
                input_files::replace_paths(&mut payload, target_paths.iter().map(PathBuf::from).collect())?;
                input_files::append_paths(&mut payload, target_paths);
            } else {
                input_files::replace_paths(&mut payload, paths)?;
            }
        }
        if action_kind == HarnessAction::Read(ReadAction::SessionMetrics) {
            let id = thread_id.ok_or_else(|| ApiError::new(400, "缺少会话 ID"))?;
            authorization.check().await?;
            let mut metrics = if claude_thread {
                self.claude.session_metrics(id).await?
            } else if antigravity_thread {
                self.antigravity.session_metrics(id).await?
            } else if let Some(metrics) = self.harness.side_session_metrics(&id).await {
                metrics
            } else {
                Box::pin(self.codex_session_metrics_fallback(id.to_owned())).await
            };
            if !claude_thread && !antigravity_thread {
                self.harness.apply_generation_metrics(id, &mut metrics).await;
            }
            let metrics = session_metrics::with_cache_expiry(metrics, id);
            let metrics = session_metrics_cost::enrich(metrics, &self.state_dir);
            let backend = if claude_thread {
                "claude"
            } else if antigravity_thread {
                "antigravity"
            } else {
                "codex"
            };
            return Ok(json!({"ok":true,"threadId":id,"backend":backend,"metrics":metrics}));
        }
        if action_kind == HarnessAction::Read(ReadAction::ClaudeUsage) {
            // 本地消费扫描只在用户展开额度详情时按需执行，不进入默认额度轮询或消息发送链路。
            let include_local = payload["includeLocal"] == true;
            let allow_probe = authorization.device.key_id == desktop::DEVICE_KEY_ID
                || !self
                    .access_policy
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .read_only;
            // 用户要求只能经会话所属 WSL 的 Claude 读取额度；已有会话始终使用保存的实例身份。
            let manual_refresh = payload["manualRefresh"] == true;
            return if claude_thread {
                self.claude
                    .session_subscription_usage_with_mode(
                        thread_id.unwrap(),
                        allow_probe,
                        include_local,
                        manual_refresh,
                    )
                    .await
            } else if requested == Some("claude") {
                let config = if let Some(id) = &instance_id {
                    self.claude_instance_config(id).await?
                } else {
                    self.claude.config()?
                };
                self.claude
                    .subscription_usage_with_mode(config, allow_probe, include_local, manual_refresh)
                    .await
            } else if antigravity_thread {
                // 用户要求 AGY 自动查询：所属实例后台 TUI 负责采集，服务端按账号合并 60 秒内的请求。
                self.antigravity
                    .session_subscription_usage_for(
                        thread_id.unwrap(),
                        allow_probe,
                        include_local,
                        manual_refresh,
                        payload["bootstrapGroup"].as_str(),
                    )
                    .await
                    .map_err(antigravity::api_error)
            } else if requested == Some("antigravity") {
                let config = if let Some(id) = &instance_id {
                    self.antigravity_instance_config(id).await?
                } else {
                    self.antigravity_default_config().await?
                };
                self.antigravity
                    .subscription_usage_for(
                        config,
                        allow_probe,
                        include_local,
                        manual_refresh,
                        payload["bootstrapGroup"].as_str(),
                    )
                    .await
                    .map_err(antigravity::api_error)
            } else {
                Err(ApiError::new(400, "额度读取仅支持 Claude 或 Antigravity 实例").into())
            };
        }
        if action_kind == HarnessAction::Read(ReadAction::AntigravityUsage) {
            let allow_probe = authorization.device.key_id == desktop::DEVICE_KEY_ID
                || !self
                    .access_policy
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .read_only;
            // 用户要求 Antigravity 必须通过官方 CLI 的 ACP 协议获取账号与统计信息，不绕过 CLI。
            return if antigravity_thread {
                self.antigravity
                    .session_account_usage(thread_id.unwrap(), allow_probe)
                    .await
                    .map_err(antigravity::api_error)
            } else if requested == Some("antigravity") {
                let config = if let Some(id) = &instance_id {
                    self.antigravity_instance_config(id).await?
                } else {
                    self.antigravity_default_config().await?
                };
                self.antigravity
                    .account_usage(config, allow_probe)
                    .await
                    .map_err(antigravity::api_error)
            } else {
                Err(ApiError::new(400, "Antigravity 账号与统计读取仅支持 Antigravity 实例").into())
            };
        }
        if matches!(
            action_kind,
            HarnessAction::Read(ReadAction::Models | ReadAction::Skills)
        ) && (claude_thread || requested == Some("claude"))
            && authorization.device.key_id != desktop::DEVICE_KEY_ID
            && self
                .access_policy
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .read_only
        {
            // 只读设备不启动可能加载 Hooks / MCP 的目录探测 CLI；模型和 Skill 共用此边界。
            return Ok(
                json!({"ok":true,"backend":"claude","readOnly":true,"data":[],
                "defaultModel":"","defaultReasoningEffort":""}),
            );
        }
        if matches!(
            action_kind,
            HarnessAction::Read(ReadAction::Models | ReadAction::Skills)
        ) && (antigravity_thread || requested == Some("antigravity"))
            && authorization.device.key_id != desktop::DEVICE_KEY_ID
            && self
                .access_policy
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .read_only
        {
            // 只读设备不启动新的 ACP 探测进程；与 Claude 保持一致的安全边界。
            return Ok(json!({
                "ok": true,
                "backend": "antigravity",
                "readOnly": true,
                "data": [],
                "defaultModel": "",
                "defaultReasoningEffort": ""
            }));
        }
        if antigravity_thread {
            let id = thread_id.unwrap();
            send_timing::set_backend("antigravity");
            send_timing::set_thread_id(id);
            let _backend_stage = send_timing::stage("backendTotalMs");
            // Antigravity 子代理只复用只读查看页；任何发送、停止、审批、删除或设置写入都不能改投其主会话。
            if antigravity::Antigravity::is_subagent_id(id)
                && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_backend())
            {
                return Err(ApiError::new(
                    403,
                    "Antigravity 子代理仅支持只读查看，请返回主会话操作",
                )
                .into());
            }
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "antigravity-acp-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::Thread) => {
                        self.antigravity
                            .detail_authorized(id, Some(authorization))
                            .await
                    }
                    HarnessAction::Read(ReadAction::History) => {
                        self.antigravity
                            .history_authorized(&payload, Some(authorization))
                            .await
                    }
                    HarnessAction::Read(ReadAction::WorkspaceContext) => {
                        self.antigravity.workspace(id).await
                    }
                    HarnessAction::Read(ReadAction::Models) => {
                        self.antigravity
                            .session_models(
                                id,
                                payload["includeAvailable"] == true,
                                payload["forceReload"] == true,
                            )
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.antigravity
                            .session_skills(id, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Queue) => self.antigravity.queue(id).await,
                    HarnessAction::Read(ReadAction::QueueEdit) => {
                        self.antigravity.queue_edit_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::SendState) => {
                        self.antigravity.queue_send_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::RelatedThreads) => {
                        self.antigravity.related_threads(id).await
                    }
                    HarnessAction::Read(ReadAction::SidePresence) => {
                        self.antigravity
                            .side_presence(&payload, authorization)
                            .await
                    }
                    HarnessAction::Read(
                        ReadAction::BackgroundTaskRecords | ReadAction::BackgroundTaskDetail,
                    ) => {
                        self.antigravity
                            .task_records(id, payload["taskId"].as_str())
                            .await
                    }
                    HarnessAction::Read(ReadAction::BackgroundTasks)
                    | HarnessAction::Command(CommandAction::StopBackgroundTask) => {
                        Err(ApiError::new(
                            409,
                            "AGY 尚无已验证的实时后台任务列表和单任务停止接口",
                        )
                        .into())
                    }
                    HarnessAction::Command(cmd) => {
                        self.antigravity
                            .command_action(*cmd, &payload, authorization)
                            .await
                    }
                    HarnessAction::Read(_) | HarnessAction::Other(_) => {
                        self.antigravity
                            .command(action_kind.as_str(), &payload, authorization)
                            .await
                    }
                }
            })
            .await
            .map_err(antigravity::api_error);
        }
        if requested == Some("antigravity") {
            send_timing::set_backend("antigravity");
            let selected_config = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(id) = &instance_id {
                    self.antigravity_instance_config(id).await?
                } else {
                    self.antigravity_default_config().await?
                }
            };
            send_timing::set_instance_id(&selected_config.instance_id());
            let cwd = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(project_id) = payload["projectId"].as_str().filter(|s| !s.is_empty()) {
                    let context = self
                        .call_codex_backend(
                            "workspaceContext",
                            json!({"projectId":project_id}),
                            authorization,
                        )
                        .await?;
                    let context = native_result(context)?;
                    anyhow::ensure!(
                        context["hostId"] == "local" && context["projectId"] == project_id,
                        "Antigravity 仅支持已确认的本机项目"
                    );
                    context["cwd"]
                        .as_str()
                        .context("项目工作目录不可用")?
                        .to_owned()
                } else {
                    String::new()
                }
            };
            let _backend_stage = send_timing::stage("backendTotalMs");
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "antigravity-acp-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::Models) => {
                        self.antigravity
                            .models_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.antigravity
                            .skills_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Command(CommandAction::Create) => {
                        self.antigravity
                            .create_in(selected_config, &payload, &cwd, authorization)
                            .await
                    }
                    _ => Err(ApiError::new(400, "此操作需要已创建的 Antigravity 会话").into()),
                }
            })
            .await
            .map_err(antigravity::api_error);
        }
        if claude_thread {
            let id = thread_id.unwrap();
            send_timing::set_backend("claude");
            send_timing::set_thread_id(id);
            let _backend_stage = send_timing::stage("backendTotalMs");
            // Claude 子代理只复用现有查看页；任何发送、停止、审批或设置写入都不能改投其主会话。
            if claude::Claude::is_subagent_id(id)
                && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_backend())
            {
                return Err(
                    ApiError::new(403, "Claude 子代理仅支持只读查看，请返回主会话操作").into(),
                );
            }
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "claude-wsl-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::Thread) => {
                        self.claude.detail_authorized(id, Some(authorization)).await
                    }
                    HarnessAction::Read(ReadAction::History) => {
                        self.claude
                            .history_authorized(&payload, Some(authorization))
                            .await
                    }
                    HarnessAction::Read(ReadAction::WorkspaceContext) => {
                        self.claude.workspace(id).await
                    }
                    HarnessAction::Read(ReadAction::Models) => {
                        self.claude
                            .session_models(
                                id,
                                payload["includeAvailable"] == true,
                                payload["forceReload"] == true,
                            )
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.claude
                            .session_skills(id, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Queue) => self.claude.queue(id).await,
                    HarnessAction::Read(ReadAction::QueueEdit) => {
                        self.claude.queue_edit_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::SendState) => {
                        self.claude.queue_send_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::RelatedThreads) => {
                        self.claude.related_threads(id).await
                    }
                    HarnessAction::Read(
                        ReadAction::BackgroundTaskRecords
                        | ReadAction::BackgroundTaskDetail
                        | ReadAction::BackgroundTasks,
                    ) => {
                        self.claude
                            .background_tasks(action_kind.as_str(), &payload, authorization)
                            .await
                    }
                    HarnessAction::Command(cmd) => {
                        self.claude
                            .command_action(*cmd, &payload, authorization)
                            .await
                    }
                    HarnessAction::Read(_) | HarnessAction::Other(_) => {
                        self.claude
                            .command(action_kind.as_str(), &payload, authorization)
                            .await
                    }
                }
            })
            .await
            .map_err(claude::api_error);
        }
        if requested == Some("claude") {
            send_timing::set_backend("claude");
            let selected_config = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(id) = &instance_id {
                    Some(self.claude_instance_config(id).await?)
                } else {
                    None
                }
            };
            if let Some(cfg) = &selected_config {
                send_timing::set_instance_id(&cfg.instance_id());
            }
            let cwd = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(project_id) = payload["projectId"].as_str().filter(|s| !s.is_empty()) {
                    let context = self
                        .call_codex_backend(
                            "workspaceContext",
                            json!({"projectId":project_id}),
                            authorization,
                        )
                        .await?;
                    let context = native_result(context)?;
                    anyhow::ensure!(
                        context["hostId"] == "local" && context["projectId"] == project_id,
                        "Claude 仅支持已确认的本机项目"
                    );
                    context["cwd"]
                        .as_str()
                        .context("项目工作目录不可用")?
                        .to_owned()
                } else {
                    String::new()
                }
            };
            let _backend_stage = send_timing::stage("backendTotalMs");
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "claude-wsl-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::ProjectTrust) => {
                        let config = match selected_config {
                            Some(config) => config,
                            None => self.claude.config()?,
                        };
                        self.claude.project_trust(config, &cwd, None, None).await
                    }
                    HarnessAction::Read(ReadAction::Models) => {
                        if let Some(config) = selected_config {
                            self.claude
                                .models_in(config, &cwd, payload["forceReload"] == true)
                                .await
                        } else {
                            self.claude
                                .models(&cwd, payload["forceReload"] == true)
                                .await
                        }
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        let config = match selected_config {
                            Some(config) => config,
                            None => self.claude.config()?,
                        };
                        self.claude
                            .skills_in(config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Command(CommandAction::Create) => {
                        if let Some(config) = selected_config {
                            self.claude
                                .create_in(config, &payload, &cwd, authorization)
                                .await
                        } else {
                            self.claude.create(&payload, &cwd, authorization).await
                        }
                    }
                    _ => Err(ApiError::new(400, "此操作需要已创建的 Claude 会话").into()),
                }
            })
            .await
            .map_err(claude::api_error);
        }
        // 用户要求默认仅 Codex；旧客户端或后台读取未显式启用 Claude 时也不能启动 WSL 扫描。
        let include_claude = payload["includeClaude"] == true;
        let enabled_instances = parse_enabled_instance_ids(&payload)?;
        if let Some(object) = payload.as_object_mut() {
            object.remove("instanceId");
            object.remove("enabledInstanceIds");
            object.remove("backend");
        }
        // 实例显示开关不改变既有项目发现；仅在 Codex 未启用且目录确实不可用时保留 Harness 自有项目。
        send_timing::set_backend("codex");
        send_timing::set_instance_id("codex:local");
        let _codex_backend_stage = send_timing::stage("backendTotalMs");
        let is_sidebar = action_kind == HarnessAction::Read(ReadAction::Sidebar);
        let mut result = match self
            .call_codex_backend(action_kind.as_str(), payload, authorization)
            .await
        {
            Ok(value) => value,
            Err(failure)
                if is_sidebar
                    && enabled_instances
                        .as_ref()
                        .is_some_and(|ids| !ids.iter().any(|id| id == "codex:local")) =>
            {
                let mut value = self.harness.folder_sidebar().await;
                value["projectPreferencesWarning"] = json!(format!(
                    "Codex 项目目录暂不可用：{failure}。已保留 Harness 登记及本机已保存的项目。"
                ));
                value
            }
            Err(failure) => return Err(failure),
        };
        instances::annotate_codex(&mut result);
        if is_sidebar {
            let projects = result["projects"].as_array().cloned().unwrap_or_default();
            result["projects"] = json!(self.harness.merge_local_projects(projects).await);
        }
        if is_sidebar
            && let Some(ids) = &enabled_instances
        {
            // 按实例筛选只改变返回列表；关闭实例不停止原生任务，也不删除会话。
            instances::filter_sidebar(&mut result, ids);
            // 用户要求完整支持本机与 WSL Claude 识别和发现；对所有已启用 claude:* 实例执行只读发现。
            for id in ids.iter().filter(|id| id.starts_with("claude:")) {
                let outcome = async {
                    let config = self.claude_instance_config(id).await?;
                    self.claude.discover_in(&config, &result).await
                }
                .await;
                if let Err(failure) = outcome {
                    result["claudeDiscoveryError"] =
                        json!(format!("Claude 实例发现暂不可用：{failure}"));
                }
            }
            self.claude
                .merge_sidebar_instances(&mut result, Some(ids))
                .await;
            // 用户要求（2026-12-02）：对齐 Claude 只读发现逻辑，Antigravity 会话发现仅走本地只读索引
            // （`conversation_summaries.db`），不再冷启 `agy acp` 与 MCP；先原子抢占 in-flight 守卫，
            // 再将环境配置解析与只读扫描一并下沉至后台批量任务，彻底消除冷启动阻塞与 TOCTOU 并发重入。
            let mut due_antigravity = Vec::new();
            for id in ids.iter().filter(|id| id.starts_with("antigravity:")) {
                if self.antigravity.should_schedule_discovery(id).await
                    && let Some(guard) = self.antigravity.try_acquire_discovery_inflight(id)
                {
                    due_antigravity.push((id.clone(), guard));
                }
                if let Some(failure) = self.antigravity.last_discovery_error(id).await {
                    result["antigravityDiscoveryError"] =
                        json!(format!("Antigravity 实例发现暂不可用：{failure}"));
                }
            }
            if !due_antigravity.is_empty() {
                let controller = authorization.controller.clone();
                let sidebar_snapshot = result.clone();
                tokio::spawn(async move {
                    controller
                        .run_antigravity_discovery_batch(due_antigravity, sidebar_snapshot)
                        .await;
                });
            }
            self.antigravity
                .merge_sidebar_instances(&mut result, Some(ids))
                .await;
        } else if is_sidebar && include_claude {
            // 用户要求默认仅启用 Codex；网页明确关闭 Claude 时不触发 WSL 原生会话发现。
            // 用户要求在正常列表刷新中只读发现指定 WSL 原生会话；不能复制其他服务登记文件或启动/恢复模型来“发现”。
            if let Err(failure) = self.claude.discover(&result).await {
                result["claudeDiscoveryError"] =
                    json!(format!("Claude 原生会话发现暂不可用：{failure}"));
            }
            // 两种后端共用同一项目目录；在同一服务目录中合并 Claude 会话。
            self.claude.merge_sidebar(&mut result).await;
        }
        Ok(result)
    }

    async fn claude_instance_config(&self, id: &str) -> anyhow::Result<claude::WslConfig> {
        if let Ok(default) = self.claude.config()
            && id == default.instance_id()
        {
            return Ok(default);
        }
        // 新实例只能从服务端检测结果解析；不接受请求携带的发行版、用户或程序路径。
        let environments = preferences::detect(&self.state_dir, false).await;
        let instance = instances::catalog(&environments)
            .into_iter()
            .find(|instance| instance.id == id && instance.backend == "claude" && instance.ready)
            .ok_or_else(|| ApiError::new(409, "所选 Claude 实例暂不可用或执行接入尚未支持"))?;
        Ok(claude::WslConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    /// 按共享设置中已启用的 Antigravity 实例执行一次启动期纯只读会话发现预热。
    async fn discover_enabled_antigravity_instances(&self) {
        if self.closing.load(Ordering::Acquire) {
            return;
        }
        let ids = self.shared_settings.enabled_antigravity_instance_ids().await;
        if ids.is_empty() {
            return;
        }
        let mut due = Vec::new();
        for id in ids {
            if self.antigravity.should_schedule_discovery(&id).await
                && let Some(guard) = self.antigravity.try_acquire_discovery_inflight(&id)
            {
                due.push((id, guard));
            }
        }
        if due.is_empty() {
            return;
        }
        let mut sidebar = self.harness.folder_sidebar().await;
        let projects = sidebar["projects"].as_array().cloned().unwrap_or_default();
        sidebar["projects"] = json!(self.harness.merge_local_projects(projects).await);
        self.run_antigravity_discovery_batch(due, sidebar).await;
    }

    /// 在后台批量执行已抢占去重守卫的 Antigravity 只读会话发现：
    /// 同一批次共享一次 `preferences::detect` 环境目录快照，配置缺失也写入冷却退避，避免热路径反复探测。
    async fn run_antigravity_discovery_batch(
        &self,
        items: Vec<(String, antigravity::DiscoveryInflightGuard)>,
        sidebar: Value,
    ) {
        if items.is_empty() || self.closing.load(Ordering::Acquire) {
            return;
        }
        let environments = preferences::detect(&self.state_dir, false).await;
        let catalog = instances::catalog(&environments);
        for (id, _inflight) in items {
            if self.closing.load(Ordering::Acquire) {
                break;
            }
            let config = catalog
                .iter()
                .find(|instance| {
                    instance.id == id && instance.backend == "antigravity" && instance.ready
                })
                .map(|instance| antigravity::acp::EnvConfig {
                    distribution: instance.distribution.clone(),
                    user: instance.user.clone(),
                    executable: instance.executable.clone(),
                });
            let Some(config) = config else {
                self.antigravity
                    .record_discovery_error(
                        &id,
                        "所选 Antigravity 实例暂不可用或未检测到 agy CLI".into(),
                    )
                    .await;
                continue;
            };
            if let Err(error) = self
                .antigravity
                .discover_in_and_notify(&config, &sidebar)
                .await
            {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.discovery_failed",
                    json!({
                        "instanceId": id,
                        "message": format!("{error:#}"),
                    }),
                );
            }
        }
    }

    async fn antigravity_instance_config(
        &self,
        id: &str,
    ) -> anyhow::Result<antigravity::acp::EnvConfig> {
        // 新实例只能从服务端检测结果解析；不接受请求携带的发行版、用户或程序路径。
        let environments = preferences::detect(&self.state_dir, false).await;
        let instance = instances::catalog(&environments)
            .into_iter()
            .find(|instance| {
                instance.id == id && instance.backend == "antigravity" && instance.ready
            })
            .ok_or_else(|| ApiError::new(409, "所选 Antigravity 实例暂不可用或未检测到 agy CLI"))?;
        Ok(antigravity::acp::EnvConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    async fn antigravity_default_config(&self) -> anyhow::Result<antigravity::acp::EnvConfig> {
        let environments = preferences::detect(&self.state_dir, false).await;
        let mut candidates: Vec<_> = instances::catalog(&environments)
            .into_iter()
            .filter(|instance| instance.backend == "antigravity" && instance.ready)
            .collect();
        // 优先使用本机 Antigravity 实例，不存在时回退至已检测就绪的 WSL Antigravity 实例。
        candidates.sort_by_key(|instance| !instance.distribution.is_empty());
        let instance = candidates
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::new(409, "未检测到可用的 Antigravity 实例（需要官方 agy CLI）"))?;
        Ok(antigravity::acp::EnvConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    async fn call_codex_backend(
        &self,
        action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if action == "workspaceContext"
            && payload["threadId"].is_null()
            && let Some(id) = payload["projectId"].as_str()
            && let Some(context) = self.harness.local_project_context(id).await
        {
            return Ok(context);
        }
        // 用户要求移除远程桌面注入路由：所有 Codex 读写都由服务管理，失败只保留原错误与回执，不换通道重发。
        #[cfg(test)]
        if let Some(bridge) = self.test_backend.get() {
            return bridge.call_authorized(action, payload, authorization).await;
        }
        execution::Scope::service(
            self.harness.audit.clone(),
            action,
            &payload,
            Some(authorization),
        )
        .recorded(self.harness.call(action, payload, Some(authorization)))
        .await
    }

    async fn hydrate_priority_unread_state(
        &self,
        sidebar: &mut Value,
        requested: &HashSet<&str>,
        authorization: &HarnessAuthorization,
    ) {
        let targets = ["recent", "pinnedThreads"]
            .into_iter()
            .flat_map(|key| {
                sidebar[key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| {
                        let id = notification_thread_id(&row["id"])?;
                        (requested.contains(id) && row["hasUnreadTurn"].is_null())
                            .then(|| id.to_owned())
                    })
            })
            .collect::<HashSet<_>>();
        if targets.is_empty() {
            return;
        }

        // 用户要求优先事项清除必须依据实际已读状态；原生 thread/list 对 notLoaded 会话不返回已读字段，
        // 这里只补读本次目标，读取失败继续保留 null，不能把未知状态直接当成已读。
        let started = Instant::now();
        let target_count = targets.len();
        let mut resolved = HashMap::new();
        let mut failure_count = 0usize;
        let mut failure_samples = Vec::new();
        let record_failure = |samples: &mut Vec<Value>,
                              count: &mut usize,
                              thread_id: &str,
                              stage: &str,
                              detail: Value| {
            *count += 1;
            if samples.len() < 32 {
                samples.push(json!({"threadId":thread_id,"stage":stage,"detail":detail}));
            }
        };
        // 使用有界并发补读多个未加载目标，避免批量清除时按 O(N) 串行等待。
        const HYDRATE_CONCURRENCY: usize = 8;
        use futures_util::StreamExt;
        let outcomes = stream::iter(targets)
            .map(|id| async move {
                let result = self
                    .call_backend("thread", json!({"threadId":id}), authorization)
                    .await;
                (id, result)
            })
            .buffer_unordered(HYDRATE_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        for (id, result) in outcomes {
            let value = match result {
                Ok(value) => value,
                Err(error) => {
                    let message = error.to_string().chars().take(512).collect::<String>();
                    record_failure(
                        &mut failure_samples,
                        &mut failure_count,
                        &id,
                        "thread_read_error",
                        json!({"message":message}),
                    );
                    continue;
                }
            };
            let thread = &value["thread"];
            if thread["id"].as_str() != Some(id.as_str()) {
                record_failure(
                    &mut failure_samples,
                    &mut failure_count,
                    &id,
                    "thread_identity_mismatch",
                    json!({"returnedId":thread["id"]}),
                );
                continue;
            }
            let Some(unread) = thread["hasUnreadTurn"].as_bool() else {
                record_failure(
                    &mut failure_samples,
                    &mut failure_count,
                    &id,
                    "unread_state_missing",
                    json!({"hasUnreadTurn":thread["hasUnreadTurn"],"readState":thread["readState"]}),
                );
                continue;
            };
            resolved.insert(id, (unread, thread["readState"].clone()));
        }

        for key in ["recent", "pinnedThreads"] {
            for row in sidebar[key]
                .as_array_mut()
                .into_iter()
                .flatten()
            {
                let Some(id) = notification_thread_id(&row["id"]) else {
                    continue;
                };
                let Some((unread, read_state)) = resolved.get(id) else {
                    continue;
                };
                row["hasUnreadTurn"] = json!(*unread);
                if !read_state.is_null() {
                    row["readState"] = read_state.clone();
                }
            }
        }
        let mut requested_sample = requested.iter().copied().take(32).collect::<Vec<_>>();
        requested_sample.sort_unstable();
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "remote_access.priority_unread_hydration",
            json!({
                "requestId":authorization.request_id,
                "deviceId":authorization.device.id,
                "requestedCount":requested.len(),
                "requestedIdsSample":requested_sample,
                "targetCount":target_count,
                "resolvedCount":resolved.len(),
                "failureCount":failure_count,
                "failureSamples":failure_samples,
                "durationMs":started.elapsed().as_millis(),
            }),
        );
    }

    fn publish_backend_event(&self, source: &str, mut event: Value) {
        let should_remove_scheduled = event["method"] == "thread/deleted"
            || (event["method"] == "remote/sideIdleReleased"
                && event["params"]["ephemeral"] == true);
        if event["method"] == "thread/deleted"
            && let Some(id) = event["params"]["threadId"].as_str()
        {
            // 仅永久删除会话时清理旁路引用索引；临时侧边闲置释放（sideIdleReleased）仍可恢复历史查看，不得误删索引。
            self.quote_refs.remove_thread(id);
        }
        if should_remove_scheduled
            && let Some(id) = event["params"]["threadId"].as_str()
        {
            let scheduled_messages = self.scheduled_messages.clone();
            let id = id.to_owned();
            tokio::spawn(async move {
                scheduled_messages.remove_thread(&id).await;
            });
        }
        // Codex 在原生投影接受事件时维护名单；不能在轮询转发历史事件时再次加入已清除项。
        if source == "claude"
            && let Some(id) = event["params"]["threadId"].as_str()
            && claude::Claude::owns_id(id) && !claude::Claude::is_subagent_id(id)
        {
            let priority = &self.harness.recent_priority;
            match event["method"].as_str() {
                Some("thread/deleted") => priority.forget(id),
                Some("thread/started" | "turn/started") => priority.promote(id),
                Some("remote/requestsChanged") if event["params"]["requests"].as_array().is_some_and(|requests| !requests.is_empty()) =>
                    priority.promote(id),
                Some("turn/completed" | "remote/requestsChanged" | "remote/sidebarChanged") =>
                    priority.runtime_changed(),
                _ => {}
            }
        }
        if source == "antigravity"
            && let Some(id) = event["params"]["threadId"].as_str()
            && antigravity::Antigravity::owns_id(id)
            && !antigravity::Antigravity::is_subagent_id(id)
        {
            let priority = &self.harness.recent_priority;
            // 侧边会话本身不进入 RecentPriority 主名单；其执行与待处理审批事件按父子归属提升所属主会话。
            let side_parent = self.antigravity.side_parent_id(id);
            let target_id = side_parent.as_deref().unwrap_or(id);
            match event["method"].as_str() {
                Some("thread/deleted") => {
                    if side_parent.is_none() {
                        priority.forget(id);
                    } else {
                        priority.runtime_changed();
                    }
                }
                Some("thread/started") if side_parent.is_some() => priority.runtime_changed(),
                Some("thread/started" | "turn/started") => priority.promote(target_id),
                Some("thread/status/changed") => {
                    let status_type = event["params"]["status"]["type"]
                        .as_str()
                        .or_else(|| event["params"]["status"].as_str())
                        .unwrap_or("");
                    if matches!(status_type, "active" | "inProgress" | "running") {
                        priority.promote(target_id);
                    } else {
                        priority.runtime_changed();
                    }
                }
                Some("remote/requestsChanged")
                    if event["params"]["requests"]
                        .as_array()
                        .is_some_and(|requests| !requests.is_empty()) =>
                {
                    priority.promote(target_id);
                }
                Some("turn/completed" | "remote/requestsChanged" | "remote/sidebarChanged") => {
                    priority.runtime_changed();
                }
                _ => {}
            }
        }
        // 用户要求（2026-12-04）：Codex、Claude、Antigravity 三端实时事件统一在唯一出口登记队列与正文图片/文件附件，
        // 避免统一暂存原图（localPath）在 Claude/Antigravity 的 thread/queue/changed 或 claude/history/updated 中漏掉 remoteImages。
        if let Some(tid) = event
            .pointer("/params/threadId")
            .and_then(Value::as_str)
            .or_else(|| event.pointer("/params/turn/threadId").and_then(Value::as_str))
            .or_else(|| event.pointer("/params/thread/id").and_then(Value::as_str))
            .filter(|id| !id.is_empty())
            && !self.quote_refs.is_thread_loaded(tid)
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            // 遇到冷态会话事件时在后台异步预热该会话旁路缓存（绝不阻塞实时事件热路径）。
            let quote_refs_warm = self.quote_refs.clone();
            let tid_owned = tid.to_owned();
            handle.spawn_blocking(move || {
                quote_refs_warm.ensure_thread_loaded(&tid_owned);
            });
        }
        self.attach_event_images(&mut event);
        event["_runtimeSource"] = json!(source);
        self.publish_event(event);
    }

    async fn event_for_device(&self, device_id: &str, mut event: Value) -> Value {
        let suppressed = event["_targetDevice"]
            .as_str()
            .is_some_and(|id| id != device_id);
        if suppressed {
            // 设备定向事件仍保留连续序号；屏蔽其他设备的内容时用空心跳占位。
            return json!({"method":"remote/heartbeat","channelEpoch":event["channelEpoch"],
                "channelSequence":event["channelSequence"]});
        }
        if let Some(object) = event.as_object_mut() {
            object.remove("_runtimeSource");
            object.remove("_targetDevice");
        }
        event
    }

    async fn replay_for_device(&self, device_id: &str, mut replay: Value) -> Value {
        if let Some(events) = replay["events"].as_array_mut() {
            for event in events {
                *event = self.event_for_device(device_id, event.clone()).await;
            }
        }
        replay
    }

    async fn execute(
        self: &Arc<Self>,
        device: Device,
        request_id: String,
        action: String,
        payload: Value,
    ) -> Result<Value, ApiError> {
        self.execute_with_timing(device, request_id, action, payload, Instant::now(), false)
            .await
    }

    async fn execute_with_timing(
        self: &Arc<Self>,
        device: Device,
        request_id: String,
        action: String,
        payload: Value,
        http_started_at: Instant,
        desktop_channel: bool,
    ) -> Result<Value, ApiError> {
        // 用户要求发送与引导都可追踪：统一 requestId 贯穿前后端，不记录正文或敏感内容。
        let timing = send_timing::is_tracked_action(&action).then(|| {
            let collector = send_timing::Collector::new(
                request_id.clone(),
                action.clone(),
                device.id.clone(),
                desktop_channel,
                &payload,
                http_started_at,
            );
            collector.add_stage_duration("httpValidateMs", http_started_at.elapsed());
            collector.checkpoint("request_received", json!({}));
            collector
        });
        let auth_check_started = Instant::now();
        let mut authorization = self.authorization(device.clone(), Some(&action));
        authorization.request_id = Some(request_id.clone());
        authorization.check().await.map_err(authorization_error)?;
        if request_id.is_empty()
            || request_id.len() > 100
            || !request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(ApiError::new(400, "需要稳定的客户端请求 ID"));
        }
        let key = format!("{}:{request_id}", device.id);
        let digest = hash(&serde_json::to_string(&json!([action, payload])).unwrap());
        // 未完成删除清理仍依赖原成功回执；换设备或原授权过期不能先淘汰唯一的持久确认。
        let protected_deletions = self.protected_delete_receipts().await;
        if let Some(t) = &timing {
            t.add_stage_duration("authCheckMs", auth_check_started.elapsed());
        }
        let reserve_started = Instant::now();
        let written = {
            let desktop = self.desktop_device.lock().await;
            let mut auth = self.auth.lock().await;
            if !auth
                .resolve_device(desktop.as_ref(), &device.id, Some(&device.key_id))
                .is_some_and(|current| constant_time_eq(&current.token_hash, &device.token_hash))
            {
                return Err(ApiError::new(401, "设备授权已撤销或过期"));
            }
            let mut active_devices = auth
                .devices
                .iter()
                .filter(|device| device.expires_at_ms > now_ms())
                .map(|device| device.id.clone())
                .collect::<std::collections::HashSet<_>>();
            // 本机回执按持久身份保留；远程关闭、换密钥或设备清理不能导致重复执行桌面操作。
            if let Some(desktop) = desktop.as_ref() {
                active_devices.insert(desktop.id.clone());
            }
            drop(desktop);
            // 用户要求（2026-11-29）回执不能堆满后让写操作全部失败：按 receipts.rs 的规则整理，
            // 7 天后精简已处理回执，超限时淘汰最旧的已处理回执，为本次新增留出一个空位。
            receipts::apply_retention(
                &mut auth.receipts,
                now_ms(),
                &active_devices,
                &protected_deletions,
                1,
            );
            if let Some(receipt) = auth.receipts.get(&key) {
                if receipt.payload_hash != digest {
                    return Err(ApiError::new(409, "请求 ID 已用于不同操作"));
                }
                let receipt = receipt.clone();
                let value = receipt_value(&receipt);
                drop(auth);
                let value = self.recover_delete_receipt(&receipt, value).await;
                self.authorization(device, None)
                    .check()
                    .await
                    .map_err(|error| authorization_error(error).after_admission())?;
                return Ok(value);
            }
            if auth.receipts.len() >= MAX_RECEIPTS {
                // 整理后仍满，说明剩下的都是受理中、结果未知或受保护的删除回执，不能淘汰。
                return Err(ApiError::new(
                    429,
                    "结果未确认的操作过多，暂停新的写操作，请先在会话中核对这些操作",
                ));
            }
            auth.receipts.insert(
                key.clone(),
                Receipt {
                    device_id: device.id.clone(),
                    request_id: request_id.clone(),
                    payload_hash: digest.clone(),
                    created_at_ms: now_ms(),
                    state: "pending".into(),
                    result: None,
                    compacted: false,
                },
            );
            let written = self.receipt_log.append(&key, auth.receipts.get(&key));
            self.receipt_log.compact_if_needed(&auth.receipts);
            drop(auth);
            written
        };
        if let Some(t) = &timing {
            t.add_stage_duration("receiptReserveMs", reserve_started.elapsed());
        }
        let controller = self.clone();
        let dispatch_authorization = authorization.clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let operation_id = request_id.clone();
        let task_timing = timing.clone();
        // 用户要求受理和持久化一致：排队后由独立任务接管写盘确认及失败清理，
        // 客户端取消等待不能留下永远 pending 的回执；只有受理回执刷盘成功才派发。
        tokio::spawn(async move {
            let flush_started = Instant::now();
            let flushed = written.finished().await;
            if let Some(t) = &task_timing {
                t.add_stage_duration("receiptFlushMs", flush_started.elapsed());
            }
            if let Err(error) = flushed {
                let mut auth = controller.auth.lock().await;
                if auth.receipts.get(&key).is_some_and(|receipt| {
                    receipt.state == "pending" && receipt.payload_hash == digest
                }) {
                    auth.receipts.remove(&key);
                    drop(controller.receipt_log.append(&key, None));
                }
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.receipt_save_failed",
                    json!({"action":action,"error":format!("{error:#}")}),
                );
                if let Some(t) = &task_timing {
                    t.absorb_response("failed", None, Some(503));
                    t.emit();
                }
                let _ = sender.send(Err(ApiError::new(503, "无法保存回执，操作未发送")));
                return;
            }
            let result = match &task_timing {
                Some(t) => {
                    t.checkpoint("backend_dispatch", json!({}));
                    send_timing::scope(
                        t.clone(),
                        controller.call_authorized(&action, payload, &dispatch_authorization),
                    )
                    .await
                }
                None => {
                    controller
                        .call_authorized(&action, payload, &dispatch_authorization)
                        .await
                }
            };
            let finalize_started = Instant::now();
            let mut timing_error_code = None;
            let mut auth = controller.auth.lock().await;
            let receipt = auth.receipts.get_mut(&key).unwrap();
            match result {
                Ok(mut value) => {
                    controller.attach_response_images(&mut value);
                    receipt.state = if value["outcomeUnknown"] == true {
                        "unknown"
                    } else if value["ok"] == true {
                        "completed"
                    } else {
                        "failed"
                    }
                    .into();
                    receipt.result = Some(value);
                }
                Err(error)
                    if error
                        .downcast_ref::<ApiError>()
                        .is_some_and(|error| !error.outcome_unknown) =>
                {
                    let error = error.downcast_ref::<ApiError>().unwrap();
                    timing_error_code = Some(error.code);
                    receipt.state = "failed".into();
                    receipt.result = Some(
                        json!({"ok":false,"notSent":true,"code":error.code,"message":error.message}),
                    );
                }
                Err(error) => {
                    timing_error_code = error.downcast_ref::<ApiError>().map(|e| e.code);
                    // 服务引擎可能已接受操作；连接中断不能据此宣告失败或自动重发。
                    receipt.state = "unknown".into();
                    // 用户要求删除失败能定位原因；删除回执不能套用发送提示，类型化原生错误也不能被吞掉。
                    receipt.result = Some(if action == "deleteThread" {
                        let message = error.downcast_ref::<ApiError>().map_or_else(
                            || "删除结果尚未确认，请在原生客户端核对，勿重复删除。".to_owned(),
                            |error| {
                                format!(
                                    "删除结果尚未确认：{}。请在原生客户端核对，勿重复删除。",
                                    error.message
                                )
                            },
                        );
                        json!({"ok":false,"outcomeUnknown":true,"message":message})
                    } else if action == "forkThread" {
                        // 分支创建属于有副作用的创建操作：结果未确认时明确提示核对会话列表、不要重复创建，不套用通用“不要重复发送”。
                        let detail = error
                            .downcast_ref::<ApiError>()
                            .map(|error| format!("：{}", error.message))
                            .unwrap_or_default();
                        json!({
                            "ok": false,
                            "outcomeUnknown": true,
                            "message": format!("分支创建结果尚未确认{detail}，请核对会话列表，不要重复创建"),
                        })
                    } else if action == "createSideThread" {
                        // 侧边会话创建同样具备原生落盘副作用：结果未确认时明确提示核对关联会话列表、不要重复创建。
                        let detail = error
                            .downcast_ref::<ApiError>()
                            .map(|error| format!("：{}", error.message))
                            .unwrap_or_default();
                        json!({
                            "ok": false,
                            "outcomeUnknown": true,
                            "message": format!("侧边会话创建结果尚未确认{detail}，请核对关联会话列表，不要重复创建"),
                        })
                    } else if action == "stop" {
                        // 停止可以重复提交，没有重复执行的风险：如实说明没有得到确认并允许再点一次。
                        // 不能沿用“请查看原生会话”——那是让用户替 Harness 去原生客户端核对结果。
                        let detail = error
                            .downcast_ref::<ApiError>()
                            .map(|error| format!("（{}）", error.message))
                            .unwrap_or_default();
                        json!({"message":format!("停止请求没有得到确认{detail}，可以再点一次停止")})
                    } else {
                        json!({"message":"送达状态未知，请查看原生会话，不要重复发送"})
                    });
                }
            }
            let receipt_state_snapshot = receipt.state.clone();
            let receipt_result_snapshot = receipt.result.clone();
            let response = receipt_value(receipt);
            let written = controller.receipt_log.append(&key, auth.receipts.get(&key));
            controller.receipt_log.compact_if_needed(&auth.receipts);
            drop(auth);
            let finalize_ok = written.finished().await.is_ok();
            if let Some(t) = &task_timing {
                t.add_stage_duration("receiptFinalizeMs", finalize_started.elapsed());
                let final_state = if finalize_ok {
                    receipt_state_snapshot.as_str()
                } else {
                    "unknown"
                };
                t.absorb_response(final_state, receipt_result_snapshot.as_ref(), timing_error_code);
                t.checkpoint("receipt_ready", json!({"ok":finalize_ok && final_state == "completed"}));
                let accepted = receipt_result_snapshot
                    .as_ref()
                    .is_some_and(crate::service_transport::is_confirmed_accepted_send_result);
                if final_state == "completed" && accepted {
                    let tid = receipt_result_snapshot
                        .as_ref()
                        .and_then(|v| v["threadId"].as_str().or_else(|| v["conversationId"].as_str()))
                        .unwrap_or("");
                    let turn_id = receipt_result_snapshot
                        .as_ref()
                        .and_then(|v| v["turnId"].as_str());
                    controller
                        .send_timing_tracker
                        .bind_turn_and_accepted(tid, &operation_id, turn_id);
                } else {
                    controller.send_timing_tracker.cancel_request(&operation_id);
                }
                t.emit();
            }
            if !finalize_ok {
                let _ = sender.send(Ok(json!({"requestId":operation_id,"state":"unknown","result":{"message":"回执保存失败，请查看会话确认结果"}})));
            } else {
                let _ = sender.send(Ok(response));
            }
        });
        let value = match tokio::time::timeout(Duration::from_secs(40), receiver).await {
            Ok(Ok(Ok(value))) => value,
            Ok(Ok(Err(error))) => return Err(error),
            _ => {
                if let Some(t) = &timing {
                    t.mark_returned_pending();
                    t.checkpoint("response_pending", json!({}));
                }
                json!({"requestId":request_id,"state":"pending"})
            }
        };
        self.authorization(device, None)
            .check()
            .await
            .map_err(|error| authorization_error(error).after_admission())?;
        Ok(value)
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
                && receipt.payload_hash == hash(&json!(["deleteThread", payload]).to_string())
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
            if !controller.closing.load(Ordering::Acquire) {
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
            controller.scheduled_tasks.tick(&controller).await;
            controller.scheduled_messages.tick(&controller).await;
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
    let _serial = controller.shutdown_serial.lock().await;
    if controller.shutdown_complete.load(Ordering::Acquire) {
        return json!({"status":"stopped","cleanup":controller.claude.cleanup_report()});
    }

    // 卸载只影响提示文字：任务同样留在私有服务里继续，但卸载后不会再有 Elves 接上它们。
    let uninstall_requested = reason == "uninstall";
    // 先停止派发和重连，再核对 Codex 状态。
    controller.closing.store(true, Ordering::Release);
    controller.harness.enabled.store(false, Ordering::Release);
    // 用户要求（2026-11-21，第二次确认）：托盘退出和安装升级一律放行，不能因 Codex 状态拦住；Codex 在
    // 执行就留在 Elves 私有服务里继续，下次启动自动接上。release_blockers 最多等 RELEASE_DRAIN_WAIT
    // 让在途请求返回，之后每条原因只决定处理方式和提示，分类见 codex::ShutdownPlan；修改口径时同步核对
    // describe_release_blocker、apps/elves 的安装日志输出和产品规范“Elves 安装、启动与 Harness”。
    // 用户要求（2026-11-21）：没有执行中的会话时退出要连同 Codex 一起关闭。统一经
    // `inspect_maintenance_blockers` 核对当前连接及任何未连上/脱离的私有服务（关停与手动升级共用同一口径）。
    let maintenance = controller
        .harness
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
            .harness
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
    controller.claude.set_reconnect_enabled(false);
    let settings = controller
        .live
        .lock()
        .await
        .settings
        .clone()
        .unwrap_or_default();
    controller.reconcile(settings).await;
    if !plan.keeps_server() {
        // 私有服务里没有要继续的任务：释放引擎并停止私有服务（reconcile 内的 stop_preparation 还会因
        // 打开中的临时侧边保留引擎，退出时不需要保留）。stdio 兜底时执行中的任务在这里随引擎结束。
        controller.harness.release().await;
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
    let merged = {
        let auth = controller.auth.lock().await;
        controller.receipt_log.compact(&auth.receipts)
    };
    if let Err(error) = merged.finished().await {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "remote_access.receipt_shutdown_merge_failed",
            json!({"error":format!("{error:#}")}),
        );
    }
    // 退出前写出未满一分钟的执行汇总，最后一段时间的读取次数不丢。
    execution::flush_summary(true);
    controller.shutdown_complete.store(true, Ordering::Release);
    let mut response = json!({"status":"stopped","cleanup":controller.claude.cleanup_report()});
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
            "credentials" => {
                let mut credentials = access_credentials_status(&directory)?;
                let (configured, token) = ngrok_tunnel::local_credentials(&directory);
                credentials["ngrokTokenConfigured"] = json!(configured);
                if let Some(token) = token {
                    credentials["ngrokToken"] = json!(token);
                }
                let frp = frp_tunnel::Saved::load(&directory, false).unwrap_or_default();
                credentials["frpToken"] = json!(frp.token);
                Ok(credentials)
            }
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

#[derive(Clone, Copy, Default)]
struct RequestTrustContext {
    external_public: bool,
    external_https: bool,
}


#[derive(Debug, Clone)]
struct ApiError {
    code: u16,
    message: String,
    outcome_unknown: bool,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}

fn authorization_error(error: anyhow::Error) -> ApiError {
    error
        .downcast_ref::<ApiError>()
        .cloned()
        .unwrap_or_else(|| ApiError::new(503, "无法确认当前访问权限，请重新连接"))
}

impl ApiError {
    fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            outcome_unknown: false,
        }
    }

    fn after_admission(mut self) -> Self {
        self.outcome_unknown = true;
        self.message =
            "访问授权已失效，无法确认原操作结果。请勿重复发送，重新连接后请查看会话确认。".into();
        self
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut payload = json!({"ok":false,"message":self.message});
        if self.outcome_unknown {
            payload["outcomeUnknown"] = json!(true);
        } else {
            // 用户要求明确未执行时不显示回执确认；与 execute 的 ApiError 判定保持一致，
            // 503 等服务拒绝也携带未派发证据，不能让前端仅凭 HTTP 码误判为结果未知。
            payload["notSent"] = json!(true);
        }
        let mut response = (
            StatusCode::from_u16(self.code).unwrap_or(StatusCode::BAD_REQUEST),
            Json(payload),
        )
            .into_response();
        response.extensions_mut().insert(RejectReason(self.message));
        response
    }
}

// 拒绝原因随响应带给连接诊断：只记状态码时，反复出现的 403 无法区分是地址、来源还是凭证问题。
#[derive(Clone)]
struct RejectReason(String);


/// 访问密钥文件与登录锁定标记的长度和修改时间。两者都没变时，内存里的授权状态就是磁盘上的状态。
#[derive(Clone, PartialEq, Eq)]
struct AccessKeyStamp {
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

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
fn random_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
fn now_ms() -> u64 {
    crate::proxy_log::current_timestamp_ms()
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
