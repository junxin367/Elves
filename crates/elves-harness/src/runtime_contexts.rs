//! `HarnessController` 运行时子上下文定义（ARCH-002）。
//!
//! 将原先平铺在 `HarnessController` 顶层的 40+ 字段与 15+ 锁按业务域与并发锁边界拆分为
//! 4 个高内聚子上下文结构体，使顶层聚合根职责清晰、跨子域锁序有据可查：
//! - `EngineRegistry`：后端执行引擎与会话域协作服务；
//! - `AuthRuntime`：本机桌面与远程设备鉴权、回执落盘与访问策略；
//! - `TunnelRuntime`：远程服务生命周期、公网线路、通道与观测指标；
//! - `WorkspaceRuntime`：工作区预览、媒体注册表、提及索引与浏览器隧道。

#[cfg(test)]
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU16};
use std::sync::{Arc, RwLock};

use serde_json::Value;
use tokio::sync::{Mutex, Semaphore, broadcast};

#[cfg(test)]
use crate::TestRemoteBackend;
use crate::{
    AccessKeyStamp, AccessPolicy, AuthState, Device, ImageRegistry, LiveService, antigravity,
    browser, channels, claude, codex, conversation_naming, desktop, diagnostics, image_preview,
    permissions, primary_route, prompt_optimization, quote_refs, receipts, scheduled_messages,
    scheduled_tasks, send_timing, session_store_bridge, shared_settings, video, workspace,
};

/// 后端执行引擎与会话域协作服务子上下文。
///
/// 聚合各原生会话引擎（Codex / Claude / Antigravity）以及权限、共享设置、定时任务、
/// 定时消息、引用旁路、会话命名与提示词优化服务；不包含跨锁嵌套约束。
pub(crate) struct EngineRegistry {
    #[cfg(test)]
    pub(crate) test_backend: OnceLock<Arc<dyn TestRemoteBackend>>,
    pub(crate) harness: Arc<codex::CodexHarness>,
    pub(crate) claude: Arc<claude::Claude>,
    pub(crate) antigravity: Arc<antigravity::Antigravity>,
    pub(crate) permissions: permissions::SessionPermissions,
    pub(crate) shared_settings: shared_settings::SharedSettings,
    pub(crate) scheduled_tasks: Arc<scheduled_tasks::ScheduledTasks>,
    pub(crate) scheduled_messages: Arc<scheduled_messages::ScheduledMessages>,
    pub(crate) quote_refs: Arc<quote_refs::QuoteStore>,
    pub(crate) session_store: Arc<session_store_bridge::SessionStoreBridge>,
    pub(crate) conversation_naming: Arc<conversation_naming::ConversationNaming>,
    pub(crate) prompt_optimization: Arc<prompt_optimization::RemotePromptOptimization>,
    pub(crate) harness_connected: AtomicBool,
}

/// 本机桌面与远程设备鉴权、回执与访问策略子上下文。
///
/// # 锁获取顺序与异步刷盘约束（严禁违反）
/// 1. **锁序规则：`desktop_device -> auth`（本结构体字段 `desktop_device -> state`）**，
///    严禁在持有 `state`（`AuthState`）锁期间反向获取 `desktop_device` 锁，避免本机恢复与远程鉴权死锁；
/// 2. **回执落盘规则**：`receipt_log` 的变更提交与压缩必须在持有 `state`（`AuthState`）锁时入队以保证顺序一致，
///    并必须在**释放 `state` 锁之后**再 `.await` 等待异步刷盘完成（详见 `receipts.rs`）；
/// 3. **访问密钥文件戳**：`access_key_stamp` 使用短生命周期同步互斥锁，禁止跨 `.await` 持有；
/// 4. **本机/远程隔离**：本机桌面授权（`desktop_running` / `desktop_device`）独立于远程访问策略（`access_policy`）与远程密钥校验信号量（`key_checks`）。
pub(crate) struct AuthRuntime {
    pub(crate) desktop_running: AtomicBool,
    pub(crate) desktop_port: AtomicU16,
    pub(crate) desktop_runtime: Mutex<Option<desktop::DesktopRuntime>>,
    pub(crate) desktop_device: Arc<Mutex<Option<Device>>>,
    /// 远程设备清单、访问密钥、登录锁定状态与请求回执（对应原 `HarnessController.auth`）。
    pub(crate) state: Arc<Mutex<AuthState>>,
    /// 回执落盘通道：改动在持有 `state`（`AuthState`）时提交、释放锁后等待刷盘，见 `receipts.rs`。
    pub(crate) receipt_log: receipts::ReceiptLog,
    /// 最近一次与内存授权状态同步时访问密钥文件与登录标记的长度和修改时间，见 `device_active`。
    pub(crate) access_key_stamp: std::sync::Mutex<Option<AccessKeyStamp>>,
    pub(crate) access_policy: RwLock<AccessPolicy>,
    pub(crate) key_checks: Arc<Semaphore>,
}

/// 远程服务生命周期、公网线路、通道与观测指标子上下文。
///
/// # 并发与关停约束
/// - `shutdown_serial` 串行化受控退出流程，防止并发退出重入；
/// - `live` 保护监听句柄、隧道进程与最新应用配置，等待后台释放引擎（如 Claude/Codex 回收）前必须先释放 `live` 锁，避免阻塞隧道撤下；
/// - `closing` / `shutdown_complete` / `running` 通过原子标志向热路径广播生命周期阶段，不要求获取 `live` 锁。
pub(crate) struct TunnelRuntime {
    pub(crate) live: Mutex<LiveService>,
    pub(crate) running: AtomicBool,
    pub(crate) closing: AtomicBool,
    pub(crate) shutdown_complete: AtomicBool,
    pub(crate) shutdown_serial: Mutex<()>,
    pub(crate) events: broadcast::Sender<Value>,
    pub(crate) public_origin: Arc<RwLock<Option<String>>>,
    pub(crate) primary: primary_route::Primary,
    pub(crate) channels: channels::Channels,
    pub(crate) diagnostics: diagnostics::Diagnostics,
    pub(crate) send_timing_tracker: send_timing::FirstOutputTracker,
}

/// 工作区预览、媒体注册表、提及索引与浏览器隧道子上下文。
///
/// 各媒体/缓存注册表与并发槽位信号量独立隔离，只在自身锁内做短临界区读写，不与鉴权或隧道锁嵌套。
pub(crate) struct WorkspaceRuntime {
    pub(crate) images: RwLock<ImageRegistry>,
    pub(crate) videos: RwLock<video::Registry>,
    pub(crate) workspace_previews: workspace::preview::media::Registry,
    pub(crate) workspace_changes: workspace::live::Registry,
    pub(crate) workspace_preview_slots: Arc<Semaphore>,
    pub(crate) workspace_paths_exist_slots: Arc<Semaphore>,
    pub(crate) workspace_mention_search_slots: Arc<Semaphore>,
    pub(crate) workspace_mention_index: workspace::MentionIndexCache,
    pub(crate) image_previews: std::sync::Mutex<image_preview::PreviewCache>,
    pub(crate) image_preview_slots: Arc<Semaphore>,
    pub(crate) browser_tunnels: browser::Registry,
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
}
