//! Harness：Elves 的独立执行、会话与管理产品。远程会话仅是可选的网页/Android 访问能力。
mod action;
mod controller_dispatch;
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
mod model_catalog_cache;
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
mod request_metrics;
mod codex_request_timing;
pub use codex_request_timing::{CODEX_TIMING_HOOK_ARG, run_codex_timing_hook};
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
