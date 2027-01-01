//! `WslSidecar` 多路复用协议帧、租约语义、结构化错误与跨步事务契约（OPT-046 阶段 2）。

use std::io;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::wsl_gateway::{WslStoppedError, WslTarget};

/// 协议版本号（Rust 侧与 `sidecar.py` 握手核对）。
pub(crate) const SIDECAR_PROTOCOL_VERSION: u32 = 1;

/// 单条 NDJSON 协议帧硬上限（32 MiB，防超大帧 OOM）。
pub(crate) const SIDECAR_MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;

/// 双时钟 Scale-to-Zero 空闲排空阈值（60 秒，不受 `PassivePiggyback` 续命）。
pub(crate) const SIDECAR_IDLE_SHUTDOWN_TTL: Duration = Duration::from_secs(60);

/// 单 `(distro_lower, user)` 维度的 `WslSidecar` 唯一复用键。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct SidecarKey {
    pub distro_lower: String,
    pub user: String,
}

impl SidecarKey {
    pub(crate) fn new(distro: &str, user: &str) -> Self {
        let normalized_user = user.trim();
        Self {
            distro_lower: distro.trim().to_ascii_lowercase(),
            user: if normalized_user.is_empty() {
                "root".to_owned()
            } else {
                normalized_user.to_owned()
            },
        }
    }

    pub(crate) fn to_wsl_target(&self) -> WslTarget {
        WslTarget::new(&self.distro_lower, Some(&self.user))
    }
}

/// Sidecar 生命周期状态机。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SidecarState {
    /// 0 进程常驻态。
    Cold,
    /// 单飞冷启与引导握手中。
    Starting,
    /// 唯一就绪实例，可承载多路复用请求与订阅。
    Ready,
    /// 空闲到期或停机排空中：新前台请求排队等新实例，已在途跨步事务放行闭环。
    Draining,
}

/// Sidecar 调用租约类型：决定是否允许冷启、是否刷新前台空闲时钟及 `Draining` 期准入规则。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LeaseKind {
    /// 用户显式动作、活跃会话订阅（`WatchSession`）：允许按 `WakePolicy` 启动 Sidecar 并刷新 `last_foreground_active_at`。
    ActiveForeground,
    /// 已在途跨步事务（如 Claude 编辑锁 `sdk_prepare -> sdk_delivered / sdk_edit_abort`）：
    /// 在 `Draining` 期必须放行完成闭环。
    InFlightRpc,
    /// 后台被动轮询（侧栏发现、被动指标）：
    /// 严禁在 `Cold` 态拉起 Sidecar，且搭便车命中 `Ready` Sidecar 时绝不刷新 `last_foreground_active_at`。
    PassivePiggyback,
}

/// 线上传输的 Sidecar 操作载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum SidecarOp {
    /// 经单线程 `Zygote` `os.fork()` 沙箱隔离执行脚本（收编 `wsl_worker` 与扩展/技能/MCP 传输）。
    ExecIsolated {
        label: String,
        sha: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        script: Option<String>,
        args: Vec<String>,
        stdin_b64: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        use_login_env: bool,
        timeout_ms: u64,
        max_stdout_bytes: usize,
        max_stderr_bytes: usize,
    },
    /// 订阅指定会话的原生转录变更（单 `inotify` fd + `40ms` 微批 + `shared_delta` / `shared_snapshot`）。
    WatchSession {
        session_id: String,
        native_id: String,
        cli: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        transcript_path: Option<String>,
        last_committed_offset: u64,
        last_inode: u64,
    },
    /// 取消会话订阅（退订前同步刷出尾行并释放 `SessionControlBlock` 与可能残余的编辑锁；校验 `session_id` 防崩溃换代串台）。
    UnwatchSession {
        sub_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
    /// 向已订阅会话的 `SdkReader` 状态机派发控制操作（如 `initialize`、`shared_sync`、`sdk_prepare`、`sdk_delivered`、`sdk_rewind`）。
    SessionControl {
        sub_id: String,
        session_id: String,
        action: Value,
    },
    /// Claude 原生会话发现（收编 `self.discovery` 慢通道，运行于 `Zygote` 隔离沙箱）。
    ClaudeDiscover { cli: String, request: Value },
    /// Claude 快通道只读/控制操作（收编 `self.fast_readers`：`read_history`、`holders`、`release_holders`、`trust_directory` 等）。
    ClaudeReadFast { cli: String, request: Value },
    /// 以目标 Linux 用户身份读取文本文件（`CLAUDE.md` / `GEMINI.md`），`reject_symlink = true` 时按 `lstat` 拒软链返 `403`。
    ReadTextFile {
        path: String,
        max_bytes: usize,
        reject_symlink: bool,
    },
    /// 以目标 Linux 用户身份原子写入文本文件（同目录临时文件 + 继承原 `st_mode` + `fsync` + `os.replace` + 父目录 `fsync`），
    /// `reject_symlink = true` 时按 `lstat` 拒软链返 `403`，100% 保真 `uid:gid` 与 `mode`。
    AtomicWriteTextFile {
        path: String,
        content: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        expected_revision: Option<String>,
        create_parents: bool,
        default_mode: u32,
        reject_symlink: bool,
    },
    /// 连通性探针。
    Ping,
    /// 诊断与门禁观测指标（`inotify` fd 计数、双层缓存占用、`VmRSS`、`Zygote` PID 等）。
    Stats,
    /// 请求 Sidecar 优雅停止（清理 `Zygote`、关闭 `inotify` fd 后以退出码 `0` 退出）。
    Shutdown,
}

/// Rust -> Sidecar 单行 NDJSON 请求帧。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SidecarRequestFrame {
    pub id: u64,
    pub lease: LeaseKind,
    #[serde(flatten)]
    pub op: SidecarOp,
}

/// Sidecar 返回的结构化远端错误载荷。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct SidecarWireError {
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub not_sent: bool,
    #[serde(default)]
    pub http_status: Option<u16>,
    #[serde(default)]
    pub need_code: bool,
    #[serde(default)]
    pub overflow: bool,
}

/// Sidecar -> Rust 响应帧。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SidecarResponseFrame {
    pub id: u64,
    pub ok: bool,
    #[serde(default)]
    pub result: Value,
    #[serde(default)]
    pub error: Option<SidecarWireError>,
}

/// Sidecar -> Rust 异步订阅推送帧。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SidecarPushFrame {
    pub sub_id: String,
    #[serde(default)]
    pub session_id: String,
    pub event_type: String,
    #[serde(default)]
    pub offset: Option<u64>,
    #[serde(default)]
    pub inode: Option<u64>,
    #[serde(default)]
    pub payload: Value,
}

/// Sidecar -> Rust 顶层分发帧。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "frame", rename_all = "snake_case")]
pub(crate) enum SidecarInboundFrame {
    Ready {
        version: u32,
        pid: u32,
        zygote_pid: u32,
    },
    Response(SidecarResponseFrame),
    Event(SidecarPushFrame),
}

/// 隔离脚本执行请求参数（与 `wsl_worker::PooledScriptRequest` 无损对齐）。
#[derive(Clone, Copy)]
pub(crate) struct ExecIsolatedRequest<'a> {
    pub label: &'a str,
    pub sha: &'a str,
    pub script_source: &'a str,
    pub args: &'a [&'a str],
    pub stdin_bytes: &'a [u8],
    pub cwd: Option<&'a str>,
    pub use_login_env: bool,
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
}

/// 隔离脚本执行返回结果。
#[derive(Debug, Clone)]
pub(crate) struct ExecIsolatedResult {
    pub exit_code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// 会话订阅初始化参数。
#[derive(Debug, Clone)]
pub(crate) struct WatchSessionSpec {
    pub session_id: String,
    pub native_id: String,
    pub cli: String,
    pub transcript_path: Option<String>,
    pub last_committed_offset: u64,
    pub last_inode: u64,
}

/// 原生只读文本文件请求。
#[derive(Clone, Copy)]
pub(crate) struct ReadTextFileRequest<'a> {
    pub path: &'a str,
    pub max_bytes: usize,
    pub reject_symlink: bool,
    pub timeout: Duration,
}

/// 原生读取文本文件返回结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadTextFileResult {
    pub exists: bool,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub mode: Option<u32>,
    #[serde(default)]
    pub uid: Option<u32>,
    #[serde(default)]
    pub gid: Option<u32>,
    #[serde(default)]
    pub readonly: bool,
}

/// 原生原子写入文本文件请求。
#[derive(Debug, Clone)]
pub(crate) struct AtomicWriteTextFileRequest {
    pub path: String,
    pub content: String,
    pub expected_revision: Option<String>,
    pub create_parents: bool,
    pub default_mode: u32,
    pub reject_symlink: bool,
}

/// 原生原子写入文本文件返回结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AtomicWriteTextFileResult {
    pub revision: String,
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
}

/// Sidecar 内部观测指标（用于 `A2-3`/`A2-7`/`A2-8` 及 `FF-08` 验证）。
#[cfg(test)]
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarStats {
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub zygote_pid: u32,
    #[serde(default)]
    pub inotify_fd_count: usize,
    #[serde(default)]
    pub active_watches: usize,
    #[serde(default)]
    pub control_block_count: usize,
    #[serde(default)]
    pub cache_entries: usize,
    #[serde(default)]
    pub cache_estimated_bytes: usize,
    #[serde(default)]
    pub vm_rss_bytes: u64,
    #[serde(default)]
    pub v9fs_fallback_watches: usize,
    #[serde(default)]
    pub overflow_reconciles: u64,
    #[serde(default)]
    pub active_cross_step_txns: usize,
}

/// `WslSidecar` 结构化错误（杜绝上层做错误文本子串匹配）。
#[derive(Debug, thiserror::Error)]
pub(crate) enum SidecarError {
    #[error("{0}")]
    WslStopped(#[from] WslStoppedError),
    #[error("WslSidecarManager 正在关闭：{reason}")]
    ShuttingDown { reason: String },
    #[error("WSL Sidecar 处于 Cold 态，PassivePiggyback 不冷启（{distro}）")]
    ColdPassiveSkipped { distro: String },
    #[error("WSL Sidecar 处于 Cold 或非存活态，拒绝冷启承接在途事务（{distro}）")]
    SlotColdForInFlight { distro: String },
    #[error("WSL Sidecar 请求派发前断连或启动失败（未入线）：{reason}")]
    PreDispatchDisconnected { reason: String },
    #[error("WSL Sidecar 请求派发后断连（结果未知，禁止盲目重放）：{reason}")]
    AfterDispatchDisconnected { reason: String },
    #[error("等待 WSL Sidecar 响应超时（{0:?}）")]
    Timeout(Duration),
    #[error("WSL Sidecar 输出超出大小上限（{limit} 字节）")]
    StdoutLimitExceeded { limit: usize },
    #[error("{message}")]
    Forbidden { code: String, message: String },
    #[error("{message}")]
    Conflict { code: String, message: String },
    #[error("{message}")]
    PayloadTooLarge { code: String, message: String },
    #[error("{message}")]
    InvalidEncoding { code: String, message: String },
    #[error("{message}")]
    Remote {
        code: String,
        message: String,
        not_sent: bool,
        http_status: Option<u16>,
    },
    #[error("WSL Sidecar 通信失败：{0}")]
    Io(#[from] io::Error),
}

impl SidecarError {
    pub(crate) fn wsl_stopped_error(&self) -> Option<&WslStoppedError> {
        match self {
            Self::WslStopped(err) => Some(err),
            Self::Io(err) => err
                .get_ref()
                .and_then(|inner| inner.downcast_ref::<WslStoppedError>()),
            _ => None,
        }
    }

    #[cfg(test)]
    pub(crate) fn is_wsl_stopped(&self) -> bool {
        self.wsl_stopped_error().is_some()
    }

    #[cfg(test)]
    pub(crate) fn is_cold_passive_skipped(&self) -> bool {
        matches!(self, Self::ColdPassiveSkipped { .. })
    }

    pub(crate) fn from_wire_error(err: SidecarWireError, max_stdout_bytes: usize) -> Self {
        if err.overflow {
            return Self::StdoutLimitExceeded {
                limit: max_stdout_bytes,
            };
        }
        match err.http_status {
            Some(403) => Self::Forbidden {
                code: err.code,
                message: err.message,
            },
            Some(409) => Self::Conflict {
                code: err.code,
                message: err.message,
            },
            Some(413) => Self::PayloadTooLarge {
                code: err.code,
                message: err.message,
            },
            Some(422) => Self::InvalidEncoding {
                code: err.code,
                message: err.message,
            },
            _ => match err.code.as_str() {
                "ESYMLINK" | "ENOTFILE" | "EREADONLY" | "EACCES" | "EFORBIDDEN" => {
                    Self::Forbidden {
                        code: err.code,
                        message: err.message,
                    }
                }
                "ECONFLICT" => Self::Conflict {
                    code: err.code,
                    message: err.message,
                },
                "ETOOLARGE" => Self::PayloadTooLarge {
                    code: err.code,
                    message: err.message,
                },
                "EENCODING" => Self::InvalidEncoding {
                    code: err.code,
                    message: err.message,
                },
                _ => Self::Remote {
                    code: err.code,
                    message: err.message,
                    not_sent: err.not_sent,
                    http_status: err.http_status,
                },
            },
        }
    }
}

/// 判断 `SessionControl` 动作是否开启跨步事务（如 `sdk_prepare` 或持编辑锁 `sdk_edit_lock_acquire`）。
pub(crate) fn is_cross_step_txn_start(action: &Value) -> bool {
    matches!(
        action["subtype"].as_str(),
        Some("sdk_prepare" | "sdk_edit_lock_acquire")
    )
}

/// 判断 `SessionControl` 动作是否结束跨步事务（`sdk_delivered` / `sdk_abandon` / `sdk_edit_abort` / `sdk_edit_lock_release`）。
pub(crate) fn is_cross_step_txn_end(action: &Value) -> bool {
    matches!(
        action["subtype"].as_str(),
        Some("sdk_delivered" | "sdk_abandon" | "sdk_edit_abort" | "sdk_edit_lock_release")
    )
}

/// 判断 `SessionControl` 动作是否应在 `Draining` 期间经 `InFlightRpc` 放行完成闭环。
pub(crate) fn session_control_lease_kind(action: &Value) -> LeaseKind {
    if is_cross_step_txn_start(action)
        || is_cross_step_txn_end(action)
        || matches!(
            action["subtype"].as_str(),
            Some("sdk_edit_prepare" | "sdk_rewind" | "sdk_command_result")
        )
    {
        LeaseKind::InFlightRpc
    } else {
        LeaseKind::ActiveForeground
    }
}
