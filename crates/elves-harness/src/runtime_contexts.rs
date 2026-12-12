//! `HarnessController` 运行时子上下文定义、锁清单与领域行为边界（ARCH-002 / ARCH-R06）。
//!
//! 将原先平铺在 `HarnessController` 顶层的 40+ 字段与 15+ 锁按业务域与并发锁边界拆分为
//! 4 个高内聚子上下文结构体；全部生产字段保持私有，跨子域交互一律经各自 `impl` 方法完成。
//!
//! - `AuthRuntime`：本机桌面与远程设备鉴权、回执状态机与访问策略；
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
//! | `WorkspaceRuntime` | `image_previews: std::sync::Mutex<image_preview::PreviewCache>` | 图片缩略图内存 LRU 缓存 | `lookup_image_preview`、`store_image_preview`、`memory_usage_snapshot` | 独立短临界区叶锁 | 无 IO、无 `.await` |
//! | `WorkspaceRuntime` | `*_slots: Arc<tokio::sync::Semaphore>` | 图片预览（2）、文件预览（4）、路径探测（4）、提及索引（4）并发槽位 | `acquire_*_slot` / `try_acquire_*_slot` | 无锁嵌套 | 许可移交 `spawn_blocking` 保护重型 IO/解码 |
//! | `WorkspaceRuntime` 子组件 | `workspace_previews(Mutex)`、`workspace_changes(Mutex/StdMutex)`、`workspace_mention_index(StdMutex)`、`browser_tunnels(StdMutex)` | 工作区预览租约、Git 变更监听缓存、提及索引、浏览器隧道槽位 | `workspace/*`、`browser.rs` | 各组件内部独立封口，不与 `AuthRuntime`/`TunnelRuntime` 锁嵌套 | 同步互斥锁均无 IO/`.await` |
//! | `EngineRegistry` | 仅持有 `harness_connected: AtomicBool` 及各引擎 `Arc` | 原生引擎与会话协作服务引用 | 全仓路由与生命周期协调 | 自身无额外互斥锁；各引擎内部锁遵循各自模块锁序 | 释放引擎时均在 `tunnel.live` 锁外 `.await` |

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path as FsPath;
#[cfg(test)]
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, RwLock, Weak};

use serde_json::{Value, json};
use tokio::sync::{Mutex, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore, broadcast};

#[cfg(test)]
use crate::TestRemoteBackend;
use crate::settings::RemoteAccessSettings;
use crate::{
    AccessKey, AccessKeyStamp, AccessKeyStore, AccessPolicy, ApiError, AuthState, Device,
    HarnessController, ImageRegistry, LiveService, LoadedImage, MAX_DEVICES, MAX_RECEIPTS, Receipt,
    RegisteredImage, ZrokTunnelService, access_key_stamp, antigravity, browser,
    canonical_item_image_sources, canonical_queue_image_sources, channels, claude, codex,
    constant_time_eq, conversation_naming, desktop, diagnostics, image_preview, load_devices,
    lock_access_key_store, ngrok_tunnel, now_ms, permissions, primary_route, prompt_optimization,
    quote_refs, read_json_or_default, receipt_value, receipts, register_remote_image,
    replace_item_inline_image_sources, replace_queue_inline_image_sources, scheduled_messages,
    scheduled_tasks, send_timing, session_store_bridge, shared_settings, storage, video, workspace,
};

// ============================================================================
// 1. AuthRuntime：本机桌面与远程设备鉴权、回执状态机与访问策略
// ============================================================================

/// 预占或重放命令回执的结果（供 `command_receipts` 区分幂等重放与新回执刷盘）。
pub(crate) enum AuthReceiptReservation {
    Replayed { receipt: Receipt, value: Value },
    Reserved(receipts::ReceiptWrite),
}

/// 准备写操作派发许可时的鉴权锁守卫与元数据。
pub(crate) struct PreparedDispatchAuth {
    expires_at_ms: u64,
    auth_guard: Option<OwnedMutexGuard<AuthState>>,
    key_store: Option<AccessKeyStore>,
    desktop_guard: Option<OwnedMutexGuard<Option<Device>>>,
    key_changed: bool,
}

impl PreparedDispatchAuth {
    pub(crate) fn into_parts(
        self,
    ) -> (
        u64,
        Option<OwnedMutexGuard<AuthState>>,
        Option<AccessKeyStore>,
        Option<OwnedMutexGuard<Option<Device>>>,
        bool,
    ) {
        (
            self.expires_at_ms,
            self.auth_guard,
            self.key_store,
            self.desktop_guard,
            self.key_changed,
        )
    }
}

/// 本机桌面与远程设备鉴权、回执与访问策略子上下文。
///
/// 全部生产字段私有；锁获取顺序（`desktop_device -> state -> AccessKeyStore`）与回执
/// “锁内入队、锁外等待刷盘”不变量统一由本结构体方法守护。
pub(crate) struct AuthRuntime {
    desktop_running: AtomicBool,
    desktop_port: AtomicU16,
    desktop_runtime: Mutex<Option<desktop::DesktopRuntime>>,
    desktop_device: Arc<Mutex<Option<Device>>>,
    state: Arc<Mutex<AuthState>>,
    receipt_log: receipts::ReceiptLog,
    access_key_stamp: std::sync::Mutex<Option<AccessKeyStamp>>,
    access_policy: RwLock<AccessPolicy>,
    key_checks: Arc<Semaphore>,
}

impl AuthRuntime {
    /// 启动时从 `state_dir` 恢复远程设备、访问密钥、登录锁定状态、未完成回执与本机桌面身份。
    pub(crate) fn load(state_dir: &FsPath) -> anyhow::Result<Self> {
        let devices = load_devices(&state_dir.join("remote-access-devices.json"));
        let (access_key, login_locked) = (|| -> anyhow::Result<_> {
            let mut store = lock_access_key_store(state_dir)?;
            let key = store.load()?;
            let locked = store.login_locked(key.as_ref())?;
            Ok((key, locked))
        })()
        .unwrap_or_else(|error| {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.remote_credentials_unavailable",
                json!({"message": format!("{error:#}")}),
            );
            (None, true)
        });
        let (mut receipts, journal_dirty) = receipts::load(state_dir)?;
        let mut recovered_keys = Vec::new();
        for (key, receipt) in receipts
            .iter_mut()
            .filter(|(_, receipt)| receipt.state == "pending")
        {
            receipt.state = "unknown".into();
            receipt.result = Some(
                json!({"message":"服务曾重启，消息送达状态未知，请查看原生会话，不要重复发送"}),
            );
            recovered_keys.push(key.clone());
        }
        // pending → unknown 在接收请求前增量提交；避免因一两条恢复回执而整域重写最多 20,000 条历史回执。
        let receipt_log = receipts::ReceiptLog::start_with_recovered(
            state_dir,
            &receipts,
            &recovered_keys,
            journal_dirty,
        )?;
        let desktop_device = read_json_or_default(&state_dir.join("harness-desktop-device.json"))?;
        Ok(Self {
            desktop_running: AtomicBool::new(false),
            desktop_port: AtomicU16::new(0),
            desktop_runtime: Mutex::new(None),
            desktop_device: Arc::new(Mutex::new(desktop_device)),
            state: Arc::new(Mutex::new(AuthState {
                devices,
                access_key,
                login_locked,
                receipts,
                ..AuthState::default()
            })),
            receipt_log,
            access_key_stamp: std::sync::Mutex::new(None),
            access_policy: RwLock::new(AccessPolicy::default()),
            key_checks: Arc::new(Semaphore::new(4)),
        })
    }

    pub(crate) async fn activate_desktop(&self, port: u16, runtime: desktop::DesktopRuntime) {
        self.desktop_running.store(true, Ordering::Release);
        *self.desktop_runtime.lock().await = Some(runtime);
        self.desktop_port.store(port, Ordering::Release);
    }

    pub(crate) async fn deactivate_desktop(&self) {
        self.desktop_running.store(false, Ordering::Release);
        let runtime = self.desktop_runtime.lock().await.take();
        if let Some(runtime) = runtime {
            runtime.shutdown().await;
        }
    }

    pub(crate) fn mark_desktop_stopped(&self) {
        self.desktop_running.store(false, Ordering::SeqCst);
    }

    pub(crate) fn is_desktop_running(&self) -> bool {
        self.desktop_running.load(Ordering::Acquire)
    }

    pub(crate) fn desktop_port(&self) -> u16 {
        self.desktop_port.load(Ordering::Acquire)
    }

    pub(crate) async fn desktop_device_snapshot(&self) -> Option<Device> {
        self.desktop_device.lock().await.clone()
    }

    pub(crate) async fn is_desktop_device_id(&self, id: &str) -> bool {
        self.desktop_running.load(Ordering::Acquire)
            && self
                .desktop_device
                .lock()
                .await
                .as_ref()
                .is_some_and(|device| device.id == id)
    }

    pub(crate) async fn verify_desktop_cookie(&self, token_hash: &str) -> Option<Device> {
        self.desktop_device
            .lock()
            .await
            .as_ref()
            .filter(|device| constant_time_eq(&device.token_hash, token_hash))
            .cloned()
    }

    /// 签发或轮换本机桌面设备令牌并原子写盘；独立于远程设备清单，远程换密钥或撤销不能使本机退出。
    pub(crate) async fn rotate_desktop_device(
        &self,
        state_dir: &FsPath,
        token_hash: String,
    ) -> Result<Device, ApiError> {
        let mut device = self.desktop_device.lock().await;
        let mut current = device.clone().unwrap_or_else(|| Device {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Elves".into(),
            token_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: u64::MAX,
            last_seen_at_ms: now_ms(),
            key_id: desktop::DEVICE_KEY_ID.into(),
            public_origin: None,
            client_id_hash: String::new(),
        });
        current.token_hash = token_hash;
        current.last_seen_at_ms = now_ms();
        crate::settings::atomic_write(
            &state_dir.join("harness-desktop-device.json"),
            &serde_json::to_vec(&current).map_err(|_| ApiError::new(503, "本机授权无法编码"))?,
        )
        .map_err(|_| ApiError::new(503, "本机授权无法保存"))?;
        *device = Some(current.clone());
        Ok(current)
    }

    pub(crate) fn publish_access_policy(&self, settings: &RemoteAccessSettings) {
        *self
            .access_policy
            .write()
            .unwrap_or_else(|error| error.into_inner()) = AccessPolicy {
            enabled: settings.enabled,
            read_only: settings.read_only,
            allow_approvals: settings.allow_approvals,
        };
    }

    pub(crate) fn access_policy(&self) -> AccessPolicy {
        self.access_policy
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub(crate) fn is_read_only(&self) -> bool {
        self.access_policy
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .read_only
    }

    /// 在持续持有 `access_policy` 读锁期间完成远程策略终检并同步执行派发回调，
    /// 确保撤权及只读切换无法并发插入到最终策略检查与请求入队之间。
    pub(crate) fn commit_remote_dispatch<T>(
        &self,
        tunnel_closing: bool,
        tunnel_running: bool,
        expires_at_ms: u64,
        write_action: Option<&str>,
        send: impl FnOnce() -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let policy = self
            .access_policy
            .read()
            .unwrap_or_else(|error| error.into_inner());
        if tunnel_closing || !policy.enabled || !tunnel_running {
            return Err(ApiError::new(503, "远程访问服务已停止").into());
        }
        if expires_at_ms <= now_ms() {
            return Err(ApiError::device_unauthorized("设备授权已撤销或过期").into());
        }
        if let Some(action) = write_action {
            if policy.read_only {
                return Err(ApiError::new(403, "当前为只读访问").into());
            }
            if matches!(action, "approve" | "answer") && !policy.allow_approvals {
                return Err(ApiError::new(403, "远程审批与询问回答已关闭，请在桌面处理").into());
            }
        }
        send()
    }

    pub(crate) fn try_acquire_key_check_permit(&self) -> Option<OwnedSemaphorePermit> {
        self.key_checks.clone().try_acquire_owned().ok()
    }

    pub(crate) async fn save_devices_file(
        state_dir: &FsPath,
        state: &AuthState,
    ) -> anyhow::Result<()> {
        let path = state_dir.join("remote-access-devices.json");
        let devices = state.devices.clone();
        tokio::task::spawn_blocking(move || {
            crate::settings::atomic_write(&path, &serde_json::to_vec(&devices)?)
        })
        .await?
    }

    pub(crate) async fn load_access_key_snapshot(
        state_dir: &FsPath,
    ) -> anyhow::Result<(AccessKeyStore, Option<AccessKey>, bool)> {
        let state_dir = state_dir.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let mut store = lock_access_key_store(&state_dir)?;
            let key = store.load()?;
            let locked = store.login_locked(key.as_ref())?;
            Ok((store, key, locked))
        })
        .await?
    }

    pub(crate) fn apply_access_key_sync(
        auth: &mut AuthState,
        key: Option<AccessKey>,
        locked: bool,
    ) -> bool {
        let changed =
            auth.access_key.as_ref().map(|key| &key.id) != key.as_ref().map(|key| &key.id);
        if changed {
            auth.devices
                .retain(|device| key.as_ref().is_some_and(|key| device.key_id == key.id));
            auth.login_storage_failed_for = None;
        }
        auth.login_locked = locked
            || key
                .as_ref()
                .is_some_and(|key| auth.login_storage_failed_for.as_ref() == Some(&key.id));
        auth.access_key = key;
        changed
    }

    /// 持 `state` 锁重新读取磁盘访问密钥与锁定标记；返回 `(has_key, key_changed)`。
    pub(crate) async fn reload_access_key(
        &self,
        state_dir: &FsPath,
    ) -> anyhow::Result<(bool, bool)> {
        let mut auth = self.state.lock().await;
        let (_store, key, locked) = Self::load_access_key_snapshot(state_dir).await?;
        let changed = Self::apply_access_key_sync(&mut auth, key, locked);
        Ok((auth.access_key.is_some(), changed))
    }

    /// 仅当访问密钥或锁定文件元数据变化时才加文件锁重读（用户要求 2026-11-29 降低手机端推送开销）。
    /// 返回 `Ok(key_changed)` 或 `Err(())`（磁盘密钥不可读）。
    pub(crate) async fn sync_access_key_if_stale(&self, state_dir: &FsPath) -> Result<bool, ()> {
        let stamp = access_key_stamp(state_dir);
        let synced = self
            .access_key_stamp
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            == Some(&stamp);
        if synced {
            return Ok(false);
        }
        let (_, changed) = self.reload_access_key(state_dir).await.map_err(|_| ())?;
        *self
            .access_key_stamp
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(stamp);
        Ok(changed)
    }

    pub(crate) async fn is_remote_device_active(&self, id: &str) -> bool {
        let auth = self.state.lock().await;
        auth.devices.iter().any(|device| {
            device.id == id
                && device.expires_at_ms > now_ms()
                && auth
                    .access_key
                    .as_ref()
                    .is_some_and(|key| device.key_id == key.id)
        })
    }

    /// 媒体流热路径内存校验：确认设备令牌哈希、密钥 ID 与有效期在内存中仍然有效。
    pub(crate) async fn is_remote_device_token_valid(&self, device: &Device) -> bool {
        let auth = self.state.lock().await;
        auth.devices.iter().any(|d| {
            d.id == device.id
                && d.key_id == device.key_id
                && d.token_hash == device.token_hash
                && d.expires_at_ms > now_ms()
        }) && auth
            .access_key
            .as_ref()
            .is_some_and(|key| key.id == device.key_id)
    }

    pub(crate) async fn find_remote_device(&self, id: &str) -> Option<Device> {
        self.state
            .lock()
            .await
            .devices
            .iter()
            .find(|device| device.id == id)
            .cloned()
    }

    /// 两段式 Cookie 校验：先在内存快拒匿名/随机 Cookie（避免触发 KDF 与磁盘文件锁），再重载密钥并刷新 `last_seen_at_ms`。
    /// 返回 `(authorized_device, key_changed)`。
    pub(crate) async fn authorize_cookie_token(
        &self,
        state_dir: &FsPath,
        digest: &str,
    ) -> (Option<Device>, bool) {
        {
            let auth = self.state.lock().await;
            if !auth.devices.iter().any(|device| {
                device.expires_at_ms > now_ms() && constant_time_eq(&device.token_hash, digest)
            }) {
                return (None, false);
            }
        }
        let Ok((has_key, changed)) = self.reload_access_key(state_dir).await else {
            return (None, false);
        };
        if !has_key {
            return (None, changed);
        }
        let mut auth = self.state.lock().await;
        let Some(key_id) = auth.access_key.as_ref().map(|k| k.id.clone()) else {
            return (None, changed);
        };
        let Some(device) = auth.devices.iter_mut().find(|device| {
            device.key_id == key_id
                && constant_time_eq(&device.token_hash, digest)
                && device.expires_at_ms > now_ms()
        }) else {
            return (None, changed);
        };
        device.last_seen_at_ms = now_ms();
        (Some(device.clone()), changed)
    }

    /// 按锁序 `desktop_device -> state` 解析本机或远程设备；本机命中时直接返回，不等待远程鉴权锁。
    pub(crate) async fn resolve_device(&self, id: &str, key_id: Option<&str>) -> Option<Device> {
        let desktop = self.desktop_device.lock().await;
        if let Some(device) = desktop.as_ref().filter(|device| {
            device.key_id == desktop::DEVICE_KEY_ID
                && device.id == id
                && key_id.is_none_or(|key_id| device.key_id == key_id)
        }) {
            return Some(device.clone());
        }
        drop(desktop);
        self.state
            .lock()
            .await
            .resolve_device(None, id, key_id)
            .cloned()
    }

    /// 为原生写动作派发准备鉴权锁与密钥文件锁守卫。
    pub(crate) async fn prepare_dispatch_permit(
        &self,
        state_dir: &FsPath,
        device: &Device,
    ) -> anyhow::Result<PreparedDispatchAuth> {
        if device.key_id == desktop::DEVICE_KEY_ID {
            let guard = self.desktop_device.clone().lock_owned().await;
            if !guard.as_ref().is_some_and(|current| {
                current.id == device.id && constant_time_eq(&current.token_hash, &device.token_hash)
            }) {
                return Err(ApiError::device_unauthorized("Elves 本机授权已失效").into());
            }
            return Ok(PreparedDispatchAuth {
                expires_at_ms: u64::MAX,
                auth_guard: None,
                key_store: None,
                desktop_guard: Some(guard),
                key_changed: false,
            });
        }

        let mut auth = self.state.clone().lock_owned().await;
        let (store, key, locked) = Self::load_access_key_snapshot(state_dir)
            .await
            .map_err(|_| ApiError::device_unauthorized("设备授权无法确认，请重新连接"))?;
        let key_changed = Self::apply_access_key_sync(&mut auth, key, locked);
        let current_key = auth.access_key.as_ref().map(|key| key.id.as_str());
        let current = auth
            .devices
            .iter()
            .find(|candidate| {
                candidate.id == device.id
                    && candidate.key_id == device.key_id
                    && current_key == Some(candidate.key_id.as_str())
                    && constant_time_eq(&candidate.token_hash, &device.token_hash)
                    && candidate.expires_at_ms > now_ms()
            })
            .ok_or_else(|| ApiError::device_unauthorized("设备授权已撤销或过期"))?;
        let expires_at_ms = current.expires_at_ms;
        Ok(PreparedDispatchAuth {
            expires_at_ms,
            auth_guard: Some(auth),
            key_store: Some(store),
            desktop_guard: None,
            key_changed,
        })
    }

    /// 供 `http_api::login` / `login_status` / `complete_login` 持 `state` 锁同步访问密钥后执行登录校验状态机。
    pub(crate) async fn lock_state(&self) -> tokio::sync::MutexGuard<'_, AuthState> {
        self.state.lock().await
    }

    pub(crate) async fn revoke_device(&self, state_dir: &FsPath, id: &str) -> anyhow::Result<()> {
        let mut auth = self.state.lock().await;
        auth.devices.retain(|device| device.id != id);
        Self::save_devices_file(state_dir, &auth).await
    }

    pub(crate) async fn prune_stale_public_devices(
        &self,
        state_dir: &FsPath,
        current_origin: &str,
    ) -> bool {
        let mut auth = self.state.lock().await;
        let before = auth.devices.len();
        auth.devices.retain(|device| {
            device.public_origin.is_none()
                || device.public_origin.as_deref() == Some(current_origin)
        });
        if auth.devices.len() == before {
            return false;
        }
        let _ = Self::save_devices_file(state_dir, &auth).await;
        true
    }

    pub(crate) async fn admin_status_snapshot(&self) -> (Vec<Value>, bool, bool) {
        let auth = self.state.lock().await;
        let devices = auth
            .devices
            .iter()
            .filter(|device| device.expires_at_ms > now_ms())
            .filter(|device| {
                auth.access_key
                    .as_ref()
                    .is_some_and(|key| device.key_id == key.id)
            })
            .map(Device::public)
            .collect::<Vec<_>>();
        (devices, auth.access_key.is_some(), auth.login_locked)
    }

    /// 返回当前有效远程设备列表 `(id, name)`（受 `MAX_DEVICES` 截断），用于客户端诊断派发。
    pub(crate) async fn active_remote_devices_for_diagnostics(&self) -> Vec<(String, String)> {
        let auth = self.state.lock().await;
        auth.devices
            .iter()
            .filter(|device| {
                device.expires_at_ms > now_ms()
                    && auth
                        .access_key
                        .as_ref()
                        .is_some_and(|key| key.id == device.key_id)
            })
            .take(MAX_DEVICES)
            .map(|device| (device.id.clone(), device.name.clone()))
            .collect()
    }

    /// 内存观测计数：仅在短临界区内统计设备与回执分布，不复制任何正文。
    pub(crate) async fn memory_usage_snapshot(&self) -> (usize, Value) {
        let auth = self.state.lock().await;
        let mut states = BTreeMap::<String, usize>::new();
        let mut compacted = 0usize;
        for receipt in auth.receipts.values() {
            *states.entry(receipt.state.clone()).or_default() += 1;
            compacted += usize::from(receipt.compacted);
        }
        (
            auth.devices.len(),
            json!({"total": auth.receipts.len(), "compacted": compacted, "states": states}),
        )
    }

    pub(crate) async fn lookup_receipt(&self, key: &str) -> Option<Receipt> {
        self.state.lock().await.receipts.get(key).cloned()
    }

    /// 持锁（`desktop_device -> state`）校验设备授权、执行回执淘汰留空，并处理同请求 ID 幂等重放或新占位入队。
    pub(crate) async fn reserve_or_replay_receipt(
        &self,
        device: &Device,
        request_id: &str,
        key: &str,
        digest: &str,
        protected_deletions: &HashSet<String>,
    ) -> Result<AuthReceiptReservation, ApiError> {
        let desktop = self.desktop_device.lock().await;
        let mut auth = self.state.lock().await;
        if !auth
            .resolve_device(desktop.as_ref(), &device.id, Some(&device.key_id))
            .is_some_and(|current| constant_time_eq(&current.token_hash, &device.token_hash))
        {
            return Err(ApiError::device_unauthorized("设备授权已撤销或过期"));
        }
        let mut active_devices = auth
            .devices
            .iter()
            .filter(|device| device.expires_at_ms > now_ms())
            .map(|device| device.id.clone())
            .collect::<HashSet<_>>();
        // 本机回执按持久身份保留；远程关闭、换密钥或设备清理不能导致重复执行桌面操作。
        if let Some(desktop) = desktop.as_ref() {
            active_devices.insert(desktop.id.clone());
        }
        drop(desktop);
        // 用户要求（2026-11-29）回执不能堆满后让写操作全部失败：按 receipts.rs 规则整理并留出 1 个空位。
        receipts::apply_retention(
            &mut auth.receipts,
            now_ms(),
            &active_devices,
            protected_deletions,
            1,
        );
        if let Some(receipt) = auth.receipts.get(key) {
            if receipt.payload_hash != digest {
                return Err(ApiError::new(409, "请求 ID 已用于不同操作"));
            }
            let receipt = receipt.clone();
            let value = receipt_value(&receipt);
            return Ok(AuthReceiptReservation::Replayed { receipt, value });
        }
        if auth.receipts.len() >= MAX_RECEIPTS {
            return Err(ApiError::new(
                429,
                "结果未确认的操作过多，暂停新的写操作，请先在会话中核对这些操作",
            ));
        }
        auth.receipts.insert(
            key.to_owned(),
            Receipt {
                device_id: device.id.clone(),
                request_id: request_id.to_owned(),
                payload_hash: digest.to_owned(),
                created_at_ms: now_ms(),
                state: "pending".into(),
                result: None,
                compacted: false,
            },
        );
        let written = self.receipt_log.append(key, auth.receipts.get(key));
        self.receipt_log.compact_if_needed(&auth.receipts);
        Ok(AuthReceiptReservation::Reserved(written))
    }

    /// 占位回执刷盘失败时移除未落盘的 `pending` 条目并追加删除日志。
    pub(crate) async fn rollback_pending_receipt(&self, key: &str, digest: &str) {
        let mut auth = self.state.lock().await;
        if auth
            .receipts
            .get(key)
            .is_some_and(|receipt| receipt.state == "pending" && receipt.payload_hash == digest)
        {
            auth.receipts.remove(key);
            drop(self.receipt_log.append(key, None));
        }
    }

    /// 将命令执行终态写入回执表并在锁内入队日志，返回 `(ReceiptWrite, response_value, result_snapshot)` 供锁外等待刷盘。
    pub(crate) async fn commit_receipt_outcome(
        &self,
        key: &str,
        state: &str,
        result: Value,
    ) -> (receipts::ReceiptWrite, Value, Option<Value>) {
        let mut auth = self.state.lock().await;
        let receipt = auth
            .receipts
            .get_mut(key)
            .expect("reserved receipt must exist before commit");
        receipt.state = state.into();
        receipt.result = Some(result);
        let snapshot = receipt.result.clone();
        let response = receipt_value(receipt);
        let written = self.receipt_log.append(key, auth.receipts.get(key));
        self.receipt_log.compact_if_needed(&auth.receipts);
        (written, response, snapshot)
    }

    /// 正常退出前将回执增量日志合并进主存档，返回 `ReceiptWrite` 供锁外 `.await`。
    pub(crate) async fn compact_receipts_for_shutdown(&self) -> receipts::ReceiptWrite {
        let auth = self.state.lock().await;
        self.receipt_log.compact(&auth.receipts)
    }

    #[cfg(test)]
    pub(crate) fn set_desktop_running_for_test(&self, running: bool) {
        self.desktop_running.store(running, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn set_desktop_port_for_test(&self, port: u16) {
        self.desktop_port.store(port, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) async fn set_desktop_device_for_test(&self, device: Option<Device>) {
        *self.desktop_device.lock().await = device;
    }

    #[cfg(test)]
    pub(crate) fn update_access_policy_for_test(&self, update: impl FnOnce(&mut AccessPolicy)) {
        let mut policy = self
            .access_policy
            .write()
            .unwrap_or_else(|error| error.into_inner());
        update(&mut policy);
    }

    #[cfg(test)]
    pub(crate) fn try_write_access_policy_for_test(
        &self,
    ) -> Result<
        std::sync::RwLockWriteGuard<'_, AccessPolicy>,
        std::sync::TryLockError<std::sync::RwLockWriteGuard<'_, AccessPolicy>>,
    > {
        self.access_policy.try_write()
    }

    #[cfg(test)]
    pub(crate) fn try_lock_state_for_test(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, AuthState>, tokio::sync::TryLockError> {
        self.state.try_lock()
    }

    #[cfg(test)]
    pub(crate) fn key_checks_available_permits_for_test(&self) -> usize {
        self.key_checks.available_permits()
    }

    #[cfg(test)]
    pub(crate) fn key_checks_arc_for_test(&self) -> Arc<Semaphore> {
        self.key_checks.clone()
    }
}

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
    events: broadcast::Sender<Value>,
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

    pub(crate) fn subscribe_events(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    pub(crate) fn broadcast_event(&self, payload: &Value) {
        if self.events.receiver_count() > 0 {
            let _ = self.events.send(payload.clone());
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

/// 工作区预览、媒体注册表、提及索引与浏览器隧道子上下文。
///
/// 全部生产字段私有；图片/视频注册表与缩略图缓存/并发槽位均封装为清晰领域方法，
/// 避免各 HTTP 处理函数重复手写锁解除与信号量获取逻辑。
pub(crate) struct WorkspaceRuntime {
    images: RwLock<ImageRegistry>,
    videos: RwLock<video::Registry>,
    workspace_previews: workspace::preview::media::Registry,
    workspace_changes: workspace::live::Registry,
    workspace_preview_slots: Arc<Semaphore>,
    workspace_paths_exist_slots: Arc<Semaphore>,
    workspace_mention_search_slots: Arc<Semaphore>,
    workspace_mention_index: workspace::MentionIndexCache,
    image_previews: std::sync::Mutex<image_preview::PreviewCache>,
    image_preview_slots: Arc<Semaphore>,
    browser_tunnels: browser::Registry,
}

impl WorkspaceRuntime {
    pub(crate) fn new() -> Self {
        Self {
            images: RwLock::new(ImageRegistry::default()),
            videos: RwLock::new(video::Registry::default()),
            workspace_previews: Default::default(),
            workspace_changes: Default::default(),
            workspace_preview_slots: Arc::new(Semaphore::new(4)),
            workspace_paths_exist_slots: Arc::new(Semaphore::new(4)),
            workspace_mention_search_slots: Arc::new(Semaphore::new(4)),
            workspace_mention_index: Default::default(),
            image_previews: std::sync::Mutex::new(image_preview::PreviewCache::default()),
            image_preview_slots: Arc::new(Semaphore::new(2)),
            browser_tunnels: browser::Registry::new(),
        }
    }

    /// 扫描会话项中的图片引用，统一登记到 `ImageRegistry` 并改写内联路径与 `remoteImages`。
    pub(crate) fn attach_item_images(&self, item: &mut Value) {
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

    /// 登记队列消息中的图片并改写 `remoteImages`。
    pub(crate) fn attach_queue_message_images(&self, message: &mut Value) {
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

    pub(crate) fn registered_image(&self, id: &str) -> Option<RegisteredImage> {
        self.images
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .images
            .get(id)
            .cloned()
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
        self.image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(key)
    }

    pub(crate) fn store_image_preview(&self, key: [u8; 32], preview: Option<LoadedImage>) {
        self.image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(key, preview);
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
            .map(|cache| {
                let (entries, bytes) = cache.stats();
                json!({"entries": entries, "bytes": bytes})
            })
            .unwrap_or(Value::Null);
        (images, image_previews)
    }

    pub(crate) fn previews(&self) -> &workspace::preview::media::Registry {
        &self.workspace_previews
    }

    pub(crate) fn changes(&self) -> &workspace::live::Registry {
        &self.workspace_changes
    }

    pub(crate) fn mention_index(&self) -> &workspace::MentionIndexCache {
        &self.workspace_mention_index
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
        self.image_previews.lock().unwrap().stats()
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
/// 启停开关同步、空闲释放与定时任务调度统一在本结构体内完成。
pub(crate) struct EngineRegistry {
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
    session_store: Arc<session_store_bridge::SessionStoreBridge>,
    conversation_naming: Arc<conversation_naming::ConversationNaming>,
    prompt_optimization: Arc<prompt_optimization::RemotePromptOptimization>,
    harness_connected: AtomicBool,
}

impl EngineRegistry {
    pub(crate) fn new(state_dir: &FsPath, storage: storage::Database) -> anyhow::Result<Self> {
        // ARCH-R02 阶段 C（用户拍板 D1 选项 B）：先打开独立同级 WAL 会话库 `<state_dir>/session-store.db`
        // 并提前注入 Claude / Antigravity 引擎，保证停写旧 `{id}.json` 后重启期的活跃/排队 `eager` 会话
        // 与 `has_any_content` 均第一时间读取 SQLite 真源（绝不触碰 `harness.db` 的 `user_version` 与表清单校验）。
        let session_store = Arc::new(session_store_bridge::SessionStoreBridge::open_in_dir(
            state_dir,
        )?);
        let harness = codex::CodexHarness::new(state_dir)?;
        let claude =
            claude::Claude::new_with_session_store(state_dir, Some(session_store.clone()))?;
        let antigravity = antigravity::Antigravity::new_with_session_store(
            state_dir,
            Some(session_store.clone()),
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
            scheduled_tasks: Arc::new(scheduled_tasks::ScheduledTasks::new(state_dir)?),
            scheduled_messages: Arc::new(scheduled_messages::ScheduledMessages::new(state_dir)?),
            quote_refs,
            session_store,
            conversation_naming: conversation_naming::ConversationNaming::new(state_dir)?,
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
        self.scheduled_tasks.tick(controller).await;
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

    pub(crate) fn scheduled_tasks(&self) -> &Arc<scheduled_tasks::ScheduledTasks> {
        &self.scheduled_tasks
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
