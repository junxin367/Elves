//! `HarnessController` 运行时子上下文定义、锁清单与领域行为边界（ARCH-002 / ARCH-R06）。
//!
//! 将原先平铺在 `HarnessController` 顶层的 40+ 字段与 15+ 锁按业务域与并发锁边界拆分为
//! 4 个高内聚子上下文结构体；全部生产字段保持私有，跨子域交互一律经各自 `impl` 方法完成。
//!
//! - `AuthRuntime`（实现已独立拆至 `crate::auth_runtime` 并在此 re-export，满足 401 白名单隔离）：本机桌面与远程设备鉴权、回执状态机与访问策略；
//! - `TunnelRuntime`：远程服务生命周期、公网线路、通道与观测指标；
//! - `WorkspaceRuntime`：工作区预览、媒体注册表、提及索引与浏览器隧道；
//! - `EngineRegistry`：后端执行引擎（Codex / Claude / Antigravity）与会话域协作服务。
//!
//! # 锁清单（Lock Inventory）
//!
//! 下表覆盖 `HarnessController` 4 个子上下文及其直接持有的同步/异步锁与信号量；
//! 配合顶层 `#![deny(clippy::await_holding_lock)]`，所有 `std::sync::{Mutex, RwLock}` 禁止跨 `.await` 持有。
//!
//! | 子上下文 / 组件 | 字段与类型 | 保护数据 | 主要获取位置 | 嵌套顺序 | 锁内 IO / `.await` |
//! | --- | --- | --- | --- | --- | --- |
//! | `AuthRuntime` | `desktop_runtime: tokio::sync::Mutex<Option<DesktopRuntime>>` | 本机桌面 HTTP 句柄与后台任务 | `activate_desktop` / `deactivate_desktop` | 叶锁（不与其它锁嵌套） | `deactivate_desktop` 在释放锁后 `.await` 关停 |
//! | `AuthRuntime` | `desktop_device: Arc<tokio::sync::Mutex<Option<Device>>>` | 本机桌面持久设备身份 | `verify_desktop_cookie`、`rotate_desktop_device`、`resolve_device`、`prepare_dispatch_permit`、`reserve_or_replay_receipt` | **外层锁**：必须严格先于 `auth.state` 获取（`desktop_device -> state`），严禁反向 | `rotate_desktop_device` 内做同步原子写 `harness-desktop-device.json`；`prepare_dispatch_permit` 持守卫跨同步派发提交 |
//! | `AuthRuntime` | `state: Arc<tokio::sync::Mutex<AuthState>>` | 远程设备列表、访问密钥快照、登录锁定状态、请求回执表 | `reload_access_key`、`authorize_cookie_token`、`complete_login`、`prepare_dispatch_permit`、`reserve_or_replay_receipt`、`commit_receipt_outcome`、`compact_receipts_for_shutdown` | 位于 `desktop_device` 之后；先于跨进程访问密钥文件锁 `AccessKeyStore`（`desktop_device -> auth.state -> AccessKeyStore`） | 登录、密钥重载与撤销设备在持锁期间 `.await` `spawn_blocking` 文件锁/写盘以保证密钥轮换与设备落盘原子一致；回执日志 `receipt_log` 严格在锁内入队、**锁外 `.await` 刷盘** |
//! | `AuthRuntime` | `access_key_stamp: std::sync::Mutex<Option<AccessKeyStamp>>` | 访问密钥与锁定文件的 `(len, mtime)` 缓存戳 | `sync_access_key_if_stale` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `AuthRuntime` | `access_policy: std::sync::RwLock<AccessPolicy>` | 远程开关、只读模式与审批放行策略 | `publish_access_policy`、`access_policy`、`is_read_only`、`HarnessDispatchPermit::commit` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `AuthRuntime` | `key_checks: Arc<tokio::sync::Semaphore>` | 访问密钥 KDF 校验并发上限（4） | `try_acquire_key_check_permit` | 无锁嵌套（在释放 `auth.state` 后获取） | 持许可进入 `spawn_blocking` 验证 |
//! | `TunnelRuntime` | `shutdown_serial: tokio::sync::Mutex<()>` | 受控退出单飞串行锁 | `prepare_controller_shutdown` | **最外层关停锁**：先于 `desktop_runtime`、`tunnel.live`、`auth.state` | 持锁完成整个受控关停编排 |
//! | `TunnelRuntime` | `live: tokio::sync::Mutex<LiveService>` | 远程监听器句柄、zrok/ngrok/frp 进程与最近配置 | `reconcile`、`primary_route`、`admin`、`admin_status` | 位于 `shutdown_serial`、`primary.operation` 之后；禁止在持锁期间 `.await` Claude/Codex/Antigravity 引擎释放 | 持锁期间 `.await` 隧道与 HTTP 监听器启停，释放锁后再回收各后端引擎 |
//! | `TunnelRuntime` | `public_origin: Arc<std::sync::RwLock<Option<String>>>` | zrok 主线路公网 Origin | `public_origin`、`ZrokTunnelService` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `TunnelRuntime::primary` | `operation: tokio::sync::Mutex<()>`；`selection`/`probe`/`last_error: std::sync::RwLock<...>` | 主线路切换互斥、选型与探测态 | `primary_route.rs`、`admin("startZrok")` | `primary.operation -> tunnel.live`；各 `RwLock` 均为短临界区叶锁 | `operation` 跨网络探测与隧道切换；`RwLock` 无 IO/`.await` |
//! | `TunnelRuntime::channels` | `primary`/`secondary`/`configuration: std::sync::RwLock<...>`；`journal`/`tickets: std::sync::Mutex<...>` | 多线路地址、事件回放日志、短期连接票据 | `channels.rs`、`http_api.rs` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `TunnelRuntime::diagnostics` | `state: tokio::sync::Mutex<StateData>` | 远程诊断请求挂起表与报告状态 | `diagnostics.rs` | 独立异步锁（读取有效设备列表前已释放 `auth.state`） | 仅内存状态读写与锁外 `spawn_blocking` |
//! | `TunnelRuntime::send_timing_tracker` | `entries: std::sync::Mutex<...>` | 首包发送耗时追踪表 | `channels.rs`、`command_receipts.rs` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `WorkspaceRuntime` | `images: std::sync::RwLock<ImageRegistry>` | 会话与队列登记的本机/内联图片索引 | `attach_item_images`、`attach_queue_message_images`、`registered_image`、`memory_usage_snapshot` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `WorkspaceRuntime` | `videos: std::sync::RwLock<video::Registry>` | 会话登记的本机视频索引 | `attach_video_sources`、`registered_video` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `WorkspaceRuntime` | `image_previews: std::sync::Mutex<TrackedPreviewCache>` | 图片缩略图内存 LRU 缓存及暂存路径索引 | `lookup_image_preview`、`store_image_preview`、`store_staged_image_preview`、`evict_staged_media`、`memory_usage_snapshot` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `WorkspaceRuntime` | `*_slots: Arc<tokio::sync::Semaphore>` | 图片预览（2）、文件预览（4）、路径探测（4）、提及索引（4）并发槽位 | `acquire_*_slot` / `try_acquire_*_slot` | 无锁嵌套 | 许可移交 `spawn_blocking` 保护重型 IO/解码 |
//! | `WorkspaceRuntime` 子组件 | `workspace_previews(Mutex)`、`workspace_changes(Mutex/StdMutex)`、`workspace_mention_index(StdMutex)`、`browser_tunnels(StdMutex)` | 工作区预览租约、Git 变更监听缓存、提及索引、浏览器隧道槽位 | `workspace/*`、`browser.rs` | 各组件内部独立封口，不与 `AuthRuntime`/`TunnelRuntime` 锁嵌套 | 同步互斥锁均无 IO/`.await` |
//! | `EngineRegistry` | 仅持有 `harness_connected: AtomicBool` 及各引擎 `Arc` | 原生引擎与会话协作服务引用 | 全仓路由与生命周期协调 | 自身无额外互斥锁；各引擎内部锁遵循各自模块锁序 | 释放引擎时均在 `tunnel.live` 锁外 `.await` |

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path as FsPath, PathBuf};
#[cfg(test)]
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock, Weak};

use serde_json::{Value, json};
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore, broadcast};

#[cfg(test)]
use crate::TestRemoteBackend;
pub(crate) use crate::auth_runtime::{AuthReceiptReservation, AuthRuntime};
use crate::settings::RemoteAccessSettings;
use crate::{
    ApiError, HarnessController, ImageRegistry, LiveService, LoadedImage, Receipt, RegisteredImage,
    ZrokTunnelService, antigravity, browser, canonical_item_image_sources,
    canonical_queue_image_sources, channels, claude, codex, conversation_naming, diagnostics,
    image_preview, ngrok_tunnel, permissions, primary_route, prompt_optimization, quote_refs,
    register_remote_image_for_wsl, replace_item_inline_image_sources,
    replace_queue_inline_image_sources, scheduled_messages, send_timing, session_store_bridge,
    shared_settings, storage, video, workspace,
};

// ============================================================================
// 1. AuthRuntime：已独立拆至 crate::auth_runtime（受 401 白名单隔离），此处 re-export 保持路径兼容
// ============================================================================

// ============================================================================
// 2. TunnelRuntime：远程服务生命周期、公网线路、通道与观测指标
// ============================================================================

/// 远程服务生命周期、公网线路、通道与观测指标子上下文。
///
/// 全部生产字段私有；生命周期原子标志、`live` 监听/隧道编排与公网 Origin 解析统一收口。
pub(crate) struct TunnelRuntime {
    live: Mutex<LiveService>,
    running: AtomicBool,
    closing: AtomicBool,
    shutdown_complete: AtomicBool,
    shutdown_serial: Mutex<()>,
    events: broadcast::Sender<Arc<Value>>,
    public_origin: Arc<RwLock<Option<String>>>,
    primary: primary_route::Primary,
    channels: channels::Channels,
    diagnostics: diagnostics::Diagnostics,
    send_timing_tracker: send_timing::FirstOutputTracker,
}

impl TunnelRuntime {
    pub(crate) fn new(state_dir: &FsPath) -> anyhow::Result<Self> {
        // 扩容实时事件广播缓冲（512 → 2048），避免多会话并行流式输出时触发 Lagged 全量重同步。
        let (events, _) = broadcast::channel(2048);
        let public_origin = Arc::new(RwLock::new(None));
        let zrok = ZrokTunnelService::new(state_dir.to_path_buf(), public_origin.clone());
        let channels = channels::Channels::new();
        let ngrok = ngrok_tunnel::NgrokTunnelService::new(
            state_dir.to_path_buf(),
            channels.secondary.clone(),
        );
        let primary = primary_route::Primary::new(state_dir)?;
        Ok(Self {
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
            public_origin,
            primary,
            channels,
            diagnostics: diagnostics::Diagnostics::default(),
            send_timing_tracker: send_timing::FirstOutputTracker::default(),
        })
    }

    pub(crate) fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    pub(crate) fn set_running(&self, running: bool) {
        self.running.store(running, Ordering::SeqCst);
    }

    pub(crate) fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    pub(crate) fn begin_closing(&self) {
        self.closing.store(true, Ordering::Release);
    }

    pub(crate) fn is_shutdown_complete(&self) -> bool {
        self.shutdown_complete.load(Ordering::Acquire)
    }

    pub(crate) fn mark_shutdown_complete(&self) {
        self.shutdown_complete.store(true, Ordering::Release);
    }

    pub(crate) async fn lock_shutdown(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.shutdown_serial.lock().await
    }

    pub(crate) async fn lock_live(&self) -> tokio::sync::MutexGuard<'_, LiveService> {
        self.live.lock().await
    }

    #[cfg(test)]
    pub(crate) fn try_lock_live_for_test(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, LiveService>, tokio::sync::TryLockError> {
        self.live.try_lock()
    }

    pub(crate) async fn last_settings_snapshot(&self) -> RemoteAccessSettings {
        self.live.lock().await.settings.clone().unwrap_or_default()
    }

    pub(crate) async fn begin_zrok_download(&self) -> anyhow::Result<()> {
        self.live.lock().await.zrok.begin_download().await
    }

    pub(crate) async fn register_zrok(&self, email: &str) -> anyhow::Result<Value> {
        self.live.lock().await.zrok.register(email).await
    }

    pub(crate) async fn check_zrok(&self) -> anyhow::Result<Value> {
        self.live.lock().await.zrok.check().await
    }

    pub(crate) async fn save_ngrok(&self, token: &str, target: &str) -> anyhow::Result<Value> {
        self.live
            .lock()
            .await
            .ngrok
            .save_and_test(token, target)
            .await
    }

    pub(crate) fn public_origin(&self) -> Option<String> {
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

    pub(crate) fn subscribe_events(&self) -> broadcast::Receiver<Arc<Value>> {
        self.events.subscribe()
    }

    pub(crate) fn broadcast_event(&self, payload: &Arc<Value>) {
        if self.events.receiver_count() > 0 {
            let _ = self.events.send(Arc::clone(payload));
        }
    }

    pub(crate) fn primary(&self) -> &primary_route::Primary {
        &self.primary
    }

    pub(crate) fn channels(&self) -> &channels::Channels {
        &self.channels
    }

    pub(crate) fn diagnostics(&self) -> &diagnostics::Diagnostics {
        &self.diagnostics
    }

    pub(crate) fn send_timing_tracker(&self) -> &send_timing::FirstOutputTracker {
        &self.send_timing_tracker
    }

    #[cfg(test)]
    pub(crate) fn set_public_origin_for_test(&self, origin: Option<String>) {
        *self
            .public_origin
            .write()
            .unwrap_or_else(|error| error.into_inner()) = origin;
    }
}

// ============================================================================
// 3. WorkspaceRuntime：工作区预览、媒体注册表、提及索引与浏览器隧道
// ============================================================================

#[derive(Default)]
struct TrackedPreviewCache {
    cache: image_preview::PreviewCache,
    /// 记录 `PreviewCache` 写入键及可选暂存原图路径，供永久删除与孤儿清扫精确驱逐（与缓存同锁，不新增锁）。
    entries: VecDeque<([u8; 32], Option<PathBuf>)>,
}

const MAX_TRACKED_PREVIEW_KEYS: usize = 256;

/// 工作区预览、媒体注册表、提及索引与浏览器隧道子上下文。
///
/// 全部生产字段私有；图片/视频注册表与缩略图缓存/并发槽位均封装为清晰领域方法，
/// 避免各 HTTP 处理函数重复手写锁解除与信号量获取逻辑。
pub(crate) struct WorkspaceRuntime {
    images: RwLock<ImageRegistry>,
    videos: RwLock<video::Registry>,
    workspace_previews: workspace::preview::media::Registry,
    workspace_html_previews: workspace::html_preview::Registry,
    workspace_changes: workspace::live::Registry,
    workspace_preview_slots: Arc<Semaphore>,
    workspace_paths_exist_slots: Arc<Semaphore>,
    workspace_mention_search_slots: Arc<Semaphore>,
    workspace_path_index: workspace::WorkspaceIndexService,
    image_previews: std::sync::Mutex<TrackedPreviewCache>,
    image_preview_slots: Arc<Semaphore>,
    browser_tunnels: browser::Registry,
}

impl WorkspaceRuntime {
    pub(crate) fn new() -> Self {
        Self {
            images: RwLock::new(ImageRegistry::default()),
            videos: RwLock::new(video::Registry::default()),
            workspace_previews: Default::default(),
            workspace_html_previews: Default::default(),
            workspace_changes: Default::default(),
            workspace_preview_slots: Arc::new(Semaphore::new(4)),
            workspace_paths_exist_slots: Arc::new(Semaphore::new(4)),
            workspace_mention_search_slots: Arc::new(Semaphore::new(4)),
            workspace_path_index: Default::default(),
            image_previews: std::sync::Mutex::new(TrackedPreviewCache::default()),
            image_preview_slots: Arc::new(Semaphore::new(2)),
            browser_tunnels: browser::Registry::new(),
        }
    }

    fn attach_images_with(
        &self,
        target: &mut Value,
        sources: Vec<String>,
        wsl_distro: Option<&str>,
        replace_inline_sources: impl FnOnce(&mut Value, &HashMap<String, String>),
    ) {
        if let Some(object) = target.as_object_mut() {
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
                let image = register_remote_image_for_wsl(&mut registry, &source, wsl_distro)?;
                replacements.insert(source, image.source.clone());
                Some(json!({
                    "source": image.source,
                    "url": format!("/api/images/{}", image.id),
                    "mime": image.mime
                }))
            })
            .collect::<Vec<_>>();
        if !images.is_empty() {
            replace_inline_sources(target, &replacements);
            target["remoteImages"] = Value::Array(images);
        }
    }

    /// 扫描会话项中的图片引用，统一登记到 `ImageRegistry` 并改写内联路径与 `remoteImages`。
    pub(crate) fn attach_item_images(&self, item: &mut Value) {
        self.attach_item_images_for_wsl(item, None);
    }

    pub(crate) fn attach_item_images_for_wsl(&self, item: &mut Value, wsl_distro: Option<&str>) {
        let sources = canonical_item_image_sources(item);
        self.attach_images_with(item, sources, wsl_distro, replace_item_inline_image_sources);
    }

    /// 登记队列消息中的图片并改写 `remoteImages`。
    pub(crate) fn attach_queue_message_images(&self, message: &mut Value) {
        let sources = canonical_queue_image_sources(message);
        self.attach_images_with(message, sources, None, replace_queue_inline_image_sources);
    }

    pub(crate) fn registered_image(&self, id: &str) -> Option<RegisteredImage> {
        self.images
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .images
            .get(id)
            .cloned()
    }

    /// 只读导出当前 `ImageRegistry` 中已登记的本机文件路径，供后台孤儿暂存清扫构建保护集。
    pub(crate) fn registered_image_paths(&self) -> Vec<PathBuf> {
        self.images
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .images
            .values()
            .filter_map(|image| match &image.source {
                crate::RegisteredImageSource::Path(path) => Some(path.clone()),
                crate::RegisteredImageSource::Inline { .. } => None,
            })
            .collect()
    }

    /// 永久删除或孤儿回收物理擦除暂存批次后，同步从 `ImageRegistry` 与 `PreviewCache` 驱逐对应条目，
    /// 防止已删除隐私原图或派生缩略图继续停留在内存中并被旧 `/api/images/{id}` 命中。
    pub(crate) fn evict_staged_media(
        &self,
        state_dir: &FsPath,
        removed_files: &HashSet<PathBuf>,
        removed_batches: &HashSet<crate::input_files::StagedBatchKey>,
    ) -> (usize, usize) {
        if removed_files.is_empty() && removed_batches.is_empty() {
            return (0, 0);
        }
        let removed_file_keys: HashSet<String> = removed_files
            .iter()
            .map(|path| crate::input_files::comparable_staged_path_key(path))
            .collect();
        let matches_removed = |path: &FsPath| {
            removed_file_keys.contains(&crate::input_files::comparable_staged_path_key(path))
                || crate::input_files::staged_batch_key_from_path(
                    state_dir,
                    &path.to_string_lossy(),
                )
                .is_some_and(|key| removed_batches.contains(&key))
        };

        let mut evicted_images = 0usize;
        {
            let mut registry = self
                .images
                .write()
                .unwrap_or_else(|error| error.into_inner());
            let victims: Vec<(String, PathBuf)> = registry
                .images
                .iter()
                .filter_map(|(id, image)| match &image.source {
                    crate::RegisteredImageSource::Path(path) if matches_removed(path) => {
                        Some((id.clone(), path.clone()))
                    }
                    _ => None,
                })
                .collect();
            if !victims.is_empty() {
                let mut victim_ids = HashSet::with_capacity(victims.len());
                for (id, path) in victims {
                    registry.images.remove(&id);
                    registry.paths.remove(&path);
                    victim_ids.insert(id);
                    evicted_images += 1;
                }
                registry.order.retain(|entry| !victim_ids.contains(entry));
            }
        }

        let mut evicted_previews = 0usize;
        {
            let mut tracked = self
                .image_previews
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            // 暂存视频封面、remote-input-files 及未附带路径的媒体预览缩略图在 PreviewCache 中以 `path == None` 存盘；
            // 一旦物理擦除任意暂存批次，同步驱逐命中路径与 `path == None` 条目（保留其他存活会话已登记路径的缩略图）。
            let evict_untracked = !removed_batches.is_empty();
            let needs_rebuild = tracked.entries.iter().any(|(_, path)| {
                path.as_deref().is_some_and(&matches_removed) || (evict_untracked && path.is_none())
            });
            if needs_rebuild {
                let mut rebuilt = image_preview::PreviewCache::default();
                let mut kept = VecDeque::new();
                let old_entries = std::mem::take(&mut tracked.entries);
                for (key, path) in old_entries {
                    let should_evict = path.as_deref().is_some_and(&matches_removed)
                        || (evict_untracked && path.is_none());
                    if should_evict {
                        evicted_previews += 1;
                        continue;
                    }
                    if let Some(value) = tracked.cache.get(&key) {
                        rebuilt.insert(key, value);
                        kept.push_back((key, path));
                    }
                }
                tracked.cache = rebuilt;
                tracked.entries = kept;
            }
        }
        (evicted_images, evicted_previews)
    }

    pub(crate) fn with_videos_write<R>(&self, f: impl FnOnce(&mut video::Registry) -> R) -> R {
        let mut registry = self
            .videos
            .write()
            .unwrap_or_else(|error| error.into_inner());
        f(&mut registry)
    }

    pub(crate) fn with_videos_read<R>(&self, f: impl FnOnce(&video::Registry) -> R) -> R {
        let registry = self
            .videos
            .read()
            .unwrap_or_else(|error| error.into_inner());
        f(&registry)
    }

    pub(crate) async fn acquire_image_preview_slot(
        &self,
    ) -> Result<OwnedSemaphorePermit, ApiError> {
        self.image_preview_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::new(503, "图片预览暂不可用"))
    }

    pub(crate) fn image_preview_slots_arc(&self) -> Arc<Semaphore> {
        self.image_preview_slots.clone()
    }

    pub(crate) fn lookup_image_preview(&self, key: &[u8; 32]) -> Option<Option<LoadedImage>> {
        let mut tracked = self
            .image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let hit = tracked.cache.get(key)?;
        // 与 PreviewCache::get 的 LRU 保活保持同序，防止热点暂存缩略图在 >256 次写入后脱离追踪队列而漏驱逐。
        if let Some(pos) = tracked
            .entries
            .iter()
            .position(|(existing, _)| existing == key)
            && let Some(entry) = tracked.entries.remove(pos)
        {
            tracked.entries.push_back(entry);
        }
        Some(hit)
    }

    fn store_image_preview_with_path(
        &self,
        key: [u8; 32],
        path: Option<PathBuf>,
        preview: Option<LoadedImage>,
    ) {
        let mut tracked = self
            .image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        tracked.cache.insert(key, preview);
        tracked.entries.retain(|(existing, _)| existing != &key);
        tracked.entries.push_back((key, path));
        while tracked.entries.len() > MAX_TRACKED_PREVIEW_KEYS {
            tracked.entries.pop_front();
        }
    }

    pub(crate) fn store_image_preview(&self, key: [u8; 32], preview: Option<LoadedImage>) {
        self.store_image_preview_with_path(key, None, preview);
    }

    pub(crate) fn store_staged_image_preview(
        &self,
        key: [u8; 32],
        path: PathBuf,
        preview: Option<LoadedImage>,
    ) {
        self.store_image_preview_with_path(key, Some(path), preview);
    }

    pub(crate) fn try_acquire_workspace_preview_slot(
        &self,
    ) -> Result<OwnedSemaphorePermit, ApiError> {
        self.workspace_preview_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| ApiError::new(429, "文件预览繁忙，请稍后重试"))
    }

    pub(crate) async fn acquire_paths_exist_slot(&self) -> Result<OwnedSemaphorePermit, ApiError> {
        self.workspace_paths_exist_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::new(503, "工作区路径校验暂不可用"))
    }

    pub(crate) async fn acquire_mention_search_slot(
        &self,
    ) -> Result<OwnedSemaphorePermit, ApiError> {
        self.workspace_mention_search_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::new(503, "工作区索引查询暂不可用"))
    }

    /// 内存观测计数：读取图片注册表与缩略图缓存统计，不复制图片字节。
    pub(crate) fn memory_usage_snapshot(&self) -> (Value, Value) {
        let images = self
            .images
            .read()
            .map(|images| json!({"count": images.images.len(), "inlineBytes": images.inline_bytes}))
            .unwrap_or(Value::Null);
        let image_previews = self
            .image_previews
            .lock()
            .map(|tracked| {
                let (entries, bytes) = tracked.cache.stats();
                json!({"entries": entries, "bytes": bytes})
            })
            .unwrap_or(Value::Null);
        (images, image_previews)
    }

    pub(crate) fn previews(&self) -> &workspace::preview::media::Registry {
        &self.workspace_previews
    }

    pub(crate) fn html_previews(&self) -> &workspace::html_preview::Registry {
        &self.workspace_html_previews
    }

    pub(crate) fn changes(&self) -> &workspace::live::Registry {
        &self.workspace_changes
    }

    pub(crate) fn path_index(&self) -> &workspace::WorkspaceIndexService {
        &self.workspace_path_index
    }

    pub(crate) fn browser_tunnels(&self) -> &browser::Registry {
        &self.browser_tunnels
    }

    #[cfg(test)]
    pub(crate) fn register_image_for_test(&self, path: std::path::PathBuf) -> String {
        self.images.write().unwrap().register(path)
    }

    #[cfg(test)]
    pub(crate) fn reset_images_for_test(&self) {
        *self.images.write().unwrap() = ImageRegistry::default();
    }

    #[cfg(test)]
    pub(crate) fn image_preview_stats_for_test(&self) -> (usize, usize) {
        self.image_previews.lock().unwrap().cache.stats()
    }

    #[cfg(test)]
    pub(crate) fn image_preview_available_permits_for_test(&self) -> usize {
        self.image_preview_slots.available_permits()
    }
}

// ============================================================================
// 4. EngineRegistry：后端执行引擎与会话域协作服务
// ============================================================================

/// 后端执行引擎与会话域协作服务子上下文。
///
/// 全部生产字段私有；跨三引擎（Codex / Claude / Antigravity）的删除保护回执聚合、
/// 启停开关同步、空闲释放与定时消息调度统一在本结构体内完成。
pub(crate) struct EngineRegistry {
    #[cfg(test)]
    test_backend: OnceLock<Arc<dyn TestRemoteBackend>>,
    harness: Arc<codex::CodexHarness>,
    claude: Arc<claude::Claude>,
    antigravity: Arc<antigravity::Antigravity>,
    permissions: permissions::SessionPermissions,
    shared_settings: shared_settings::SharedSettings,
    scheduled_messages: Arc<scheduled_messages::ScheduledMessages>,
    quote_refs: Arc<quote_refs::QuoteStore>,
    session_store: Arc<session_store_bridge::SessionStoreBridge>,
    conversation_naming: Arc<conversation_naming::ConversationNaming>,
    prompt_optimization: Arc<prompt_optimization::RemotePromptOptimization>,
    harness_connected: AtomicBool,
}

impl EngineRegistry {
    pub(crate) fn new(
        state_dir: &FsPath,
        storage: storage::Database,
        diagnostic_logger: crate::diagnostic_log::DiagnosticLogger,
    ) -> anyhow::Result<Self> {
        // ARCH-R02 阶段 C（用户拍板 D1 选项 B）：先打开独立同级 WAL 会话库 `<state_dir>/session-store.db`
        // 并提前注入 Claude / Antigravity 引擎，保证停写旧 `{id}.json` 后重启期的活跃/排队 `eager` 会话
        // 与 `has_any_content` 均第一时间读取 SQLite 真源（绝不触碰 `harness.db` 的 `user_version` 与表清单校验）。
        let session_store = Arc::new(session_store_bridge::SessionStoreBridge::open_in_dir(
            state_dir,
        )?);
        let harness = codex::CodexHarness::new(state_dir)?;
        let claude = claude::Claude::new_with_session_store_and_logger(
            state_dir,
            session_store.clone(),
            diagnostic_logger.clone(),
        )?;
        let antigravity = antigravity::Antigravity::new_with_session_store_and_logger(
            state_dir,
            session_store.clone(),
            diagnostic_logger.clone(),
        )?;
        let permissions = permissions::SessionPermissions::open(state_dir)?;
        // 用户要求 Codex 实例仅保留服务模式；旧设备模式文件不再读取，也不能恢复桌面注入路由。
        harness.enabled.store(true, Ordering::Release);
        let quote_refs = Arc::new(quote_refs::QuoteStore::new(storage));
        Ok(Self {
            #[cfg(test)]
            test_backend: OnceLock::new(),
            harness,
            claude,
            antigravity,
            permissions,
            shared_settings: shared_settings::SharedSettings::new(state_dir),
            scheduled_messages: Arc::new(scheduled_messages::ScheduledMessages::new(state_dir)?),
            quote_refs,
            session_store,
            conversation_naming: conversation_naming::ConversationNaming::new_with_logger(
                state_dir,
                diagnostic_logger,
            )?,
            prompt_optimization: Arc::new(prompt_optimization::RemotePromptOptimization::default()),
            harness_connected: AtomicBool::new(false),
        })
    }

    /// 绑定控制器弱引用到三引擎与会话命名服务，并在 Tokio 运行时内后台预热引用旁路索引。
    pub(crate) fn attach_controller(&self, controller: Weak<HarnessController>) {
        self.harness.attach(controller.clone());
        self.claude.attach(controller.clone());
        self.antigravity.attach(controller.clone());
        self.conversation_naming.attach(controller);
        // 启动后异步预热最近活跃会话的引用旁路索引（纯后台 blocking，不阻塞启动与 Tokio worker），
        // 避免重启后未打开历史即自动派发持久化队列项时首次事件漏投影。
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let quote_refs_warm = self.quote_refs.clone();
            handle.spawn_blocking(move || {
                quote_refs_warm.warmup_recent();
            });
        }
    }

    /// 各实例的永久删除保护回执：新增引擎时只在此处与 `recover_delete_receipt` 登记。
    pub(crate) async fn protected_delete_receipts(&self) -> HashSet<String> {
        let mut protected = self.harness.protected_delete_receipts().await;
        protected.extend(self.claude.deletions.protected_receipts());
        protected.extend(self.antigravity.deletions.protected_receipts());
        protected
    }

    /// 用各实例保存的删除记录恢复被淘汰或结果未知的删除回执；与该回执无关的实例原样返回。
    pub(crate) async fn recover_delete_receipt(&self, receipt: &Receipt, value: Value) -> Value {
        let value = self.harness.recover_delete_receipt(receipt, value).await;
        let value = self.claude.recover_delete_receipt(receipt, value).await;
        self.antigravity
            .recover_delete_receipt(receipt, value)
            .await
    }

    /// 同步本机/远程可用性到 Codex 与 Claude 引擎（本机入口运行时不受远程关闭影响）。
    pub(crate) fn sync_availability(&self, active: bool) {
        self.harness.enabled.store(active, Ordering::Release);
        self.claude.set_reconnect_enabled(active);
    }

    /// 本机入口启动后启用三引擎连接能力；Claude 仅在曾被禁用时才重新触发重连。
    pub(crate) fn enable_for_desktop(&self) {
        self.harness.enabled.store(true, Ordering::Release);
        if !self.claude.set_reconnect_enabled(true) {
            self.claude.reconnect();
        }
    }

    /// 远程与本机均未运行时统一释放三引擎空闲后台准备与连接（必须在释放 `tunnel.live` 锁后调用）。
    pub(crate) async fn release_idle_backends(&self) {
        self.harness.stop_preparation().await;
        self.claude.release().await;
        self.antigravity.release().await;
    }

    pub(crate) async fn memory_stats(&self) -> (Value, Value, Value) {
        (
            self.claude.memory_stats().await,
            self.harness.memory_stats().await,
            self.antigravity.memory_stats(),
        )
    }

    pub(crate) async fn tick_schedulers(&self, controller: &Arc<HarnessController>) {
        self.scheduled_messages.tick(controller).await;
    }

    pub(crate) fn is_harness_connected(&self) -> bool {
        self.harness_connected.load(Ordering::SeqCst)
    }

    pub(crate) fn is_harness_connected_relaxed_acquire(&self) -> bool {
        self.harness_connected.load(Ordering::Acquire)
    }

    pub(crate) fn set_harness_connected(&self, connected: bool) {
        self.harness_connected.store(connected, Ordering::SeqCst);
    }

    pub(crate) fn swap_harness_connected(&self, connected: bool) -> bool {
        self.harness_connected.swap(connected, Ordering::SeqCst)
    }

    pub(crate) fn codex(&self) -> &Arc<codex::CodexHarness> {
        &self.harness
    }

    pub(crate) fn claude(&self) -> &Arc<claude::Claude> {
        &self.claude
    }

    pub(crate) fn antigravity(&self) -> &Arc<antigravity::Antigravity> {
        &self.antigravity
    }

    pub(crate) fn permissions(&self) -> &permissions::SessionPermissions {
        &self.permissions
    }

    pub(crate) fn shared_settings(&self) -> &shared_settings::SharedSettings {
        &self.shared_settings
    }

    pub(crate) fn scheduled_messages(&self) -> &Arc<scheduled_messages::ScheduledMessages> {
        &self.scheduled_messages
    }

    pub(crate) fn quote_refs(&self) -> &Arc<quote_refs::QuoteStore> {
        &self.quote_refs
    }

    pub(crate) fn session_store(&self) -> &Arc<session_store_bridge::SessionStoreBridge> {
        &self.session_store
    }

    pub(crate) fn conversation_naming(&self) -> &Arc<conversation_naming::ConversationNaming> {
        &self.conversation_naming
    }

    pub(crate) fn prompt_optimization(
        &self,
    ) -> &Arc<prompt_optimization::RemotePromptOptimization> {
        &self.prompt_optimization
    }

    #[cfg(test)]
    pub(crate) fn set_test_backend(
        &self,
        backend: Arc<dyn TestRemoteBackend>,
    ) -> Result<(), Arc<dyn TestRemoteBackend>> {
        self.test_backend.set(backend)
    }

    #[cfg(test)]
    pub(crate) fn test_backend(&self) -> Option<&Arc<dyn TestRemoteBackend>> {
        self.test_backend.get()
    }
}
