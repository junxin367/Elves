//! 本机桌面与远程设备鉴权、回执状态机与访问策略子上下文（ARCH-002 / ARCH-R06 / ARCH-R16）。
//!
//! 独立拆分自 `runtime_contexts.rs` 并受 `api_error.rs` 的 401 设备鉴权白名单约束：
//! 全仓仅鉴权边界白名单模块允许调用 `ApiError::device_unauthorized` 产出 HTTP/WS 401，
//! `runtime_contexts.rs` 仅通过 `pub(crate) use` 保持既有调用方路径兼容，自身绝不构造 401。
//!
//! # 锁清单（Lock Inventory）
//!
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

use std::collections::{BTreeMap, HashSet};
use std::path::Path as FsPath;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, RwLock};

use serde_json::{Value, json};
use tokio::sync::{Mutex, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};

use crate::settings::RemoteAccessSettings;
use crate::{
    AccessKey, AccessKeyStamp, AccessKeyStore, AccessPolicy, ApiError, AuthState, Device,
    MAX_DEVICES, MAX_RECEIPTS, Receipt, access_key_stamp, constant_time_eq, desktop, load_devices,
    read_json_or_default, receipt_value, receipts,
};
use elves_core::now_ms;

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

fn is_abandoned_tombstone_receipt(receipt: &Receipt) -> bool {
    receipt.state == "failed"
        && receipt
            .result
            .as_ref()
            .is_some_and(|result| result["abandonedBeforeAdmission"] == true)
}

impl AuthRuntime {
    /// 启动时从 `state_dir` 恢复远程设备、访问密钥、登录锁定状态、未完成回执与本机桌面身份。
    pub(crate) fn load(state_dir: &FsPath) -> anyhow::Result<Self> {
        let devices = load_devices(&state_dir.join("remote-access-devices.json"));
        let (access_key, login_locked) =
            crate::credentials::load_access_key_snapshot_sync(state_dir)
                .map(|(_, key, locked)| (key, locked))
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
            crate::credentials::load_access_key_snapshot_sync(&state_dir)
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

    /// 内存校验远程设备有效性：核对设备 ID、未过期及当前访问密钥匹配；
    /// 传入 `expected_token = Some((key_id, token_hash))` 时额外校验密钥 ID 与令牌哈希（供媒体流热路径使用）。
    pub(crate) async fn is_remote_device_valid(
        &self,
        id: &str,
        expected_token: Option<(&str, &str)>,
    ) -> bool {
        let auth = self.state.lock().await;
        auth.devices.iter().any(|device| {
            device.id == id
                && expected_token.is_none_or(|(key_id, token_hash)| {
                    device.key_id == key_id && device.token_hash == token_hash
                })
                && auth.is_active_remote_device(device)
        })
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
            .filter(|device| auth.is_active_remote_device(device))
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
            // 未受理作废墓碑（abandonedBeforeAdmission）由发起设备在客户端超时中止后凭 request_id 原子封口写入（payload_hash 为空）；
            // 此后任何携带同一 device_id:request_id 的迟到幽灵请求均须直接重放未送达回执，严禁派发执行。
            if !is_abandoned_tombstone_receipt(receipt) && receipt.payload_hash != digest {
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

    /// 原子作废服务端尚未受理的请求 ID（Receipt Tombstone / Cancel-Before-Admission）：
    /// - 若 `device_id:target_request_id` 已存在且非作废墓碑（说明原请求已在竞态下被服务端受理），绝不覆盖原回执，原样返回 `(None, false, existing_value)`；
    /// - 若已是作废墓碑，幂等返回 `(None, true, existing_value)`；
    /// - 若尚不存在，原子写入 `failed (notSent: true, abandonedBeforeAdmission: true)` 墓碑并返回 `(Some(written), true, tombstone_value)` 供锁外等待刷盘。
    pub(crate) async fn abandon_unadmitted_receipt(
        &self,
        device: &Device,
        target_request_id: &str,
        protected_deletions: &HashSet<String>,
    ) -> Result<(Option<receipts::ReceiptWrite>, bool, Value), ApiError> {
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
        if let Some(desktop) = desktop.as_ref() {
            active_devices.insert(desktop.id.clone());
        }
        drop(desktop);

        let target_key = format!("{}:{target_request_id}", device.id);
        if let Some(existing) = auth.receipts.get(&target_key) {
            let abandoned = is_abandoned_tombstone_receipt(existing);
            return Ok((None, abandoned, receipt_value(existing)));
        }

        receipts::apply_retention(
            &mut auth.receipts,
            now_ms(),
            &active_devices,
            protected_deletions,
            1,
        );
        if auth.receipts.len() >= MAX_RECEIPTS {
            return Err(ApiError::new(
                429,
                "结果未确认的操作过多，暂停新的写操作，请先在会话中核对这些操作",
            ));
        }
        let tombstone = Receipt {
            device_id: device.id.clone(),
            request_id: target_request_id.to_owned(),
            payload_hash: String::new(),
            created_at_ms: now_ms(),
            state: "failed".into(),
            result: Some(json!({
                "ok": false,
                "notSent": true,
                "code": "not-delivered",
                "abandonedBeforeAdmission": true,
                "message": "消息没有送达，内容已保留，可以恢复后重新发送。"
            })),
            compacted: false,
        };
        let value = receipt_value(&tombstone);
        auth.receipts.insert(target_key.clone(), tombstone);
        let written = self
            .receipt_log
            .append(&target_key, auth.receipts.get(&target_key));
        self.receipt_log.compact_if_needed(&auth.receipts);
        Ok((Some(written), true, value))
    }

    /// 作废墓碑刷盘失败时回滚未落盘的内存墓碑条目，防止未持久化就向客户端宣告已封口。
    pub(crate) async fn rollback_abandoned_receipt(&self, key: &str) {
        let mut auth = self.state.lock().await;
        if auth
            .receipts
            .get(key)
            .is_some_and(is_abandoned_tombstone_receipt)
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
    pub(crate) async fn attach_test_desktop_device(&self, id: &str) -> Device {
        let now = elves_core::now_ms();
        let device = Device {
            id: id.to_owned(),
            name: "Elves 桌面测试".into(),
            token_hash: elves_core::sha256_hex(&format!("{id}-token")),
            client_id_hash: String::new(),
            key_id: crate::desktop::DEVICE_KEY_ID.into(),
            created_at_ms: now,
            expires_at_ms: u64::MAX,
            last_seen_at_ms: now,
            public_origin: None,
        };
        self.set_desktop_device_for_test(Some(device.clone())).await;
        self.set_desktop_running_for_test(true);
        device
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
