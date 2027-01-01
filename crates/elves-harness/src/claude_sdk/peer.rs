//! SDK 对端：在 Rust 里直接驱动 WSL 内的 Claude CLI（stream-json 控制协议），并对上层说与旧共享对端
//! 相同的帧协议，所以上层的队列、视图和历史投影不需要改动。
//!
//! 分工：
//! - 执行、审批、问答、计划确认、中断、模型/权限/等级切换、消息回执：来自 CLI 的结构化帧（本文件 + state.rs）。
//! - 历史正文、网页消息身份与待确认列表、/goal 与 /compact 这类需要原生记录佐证的状态：由 WSL 内的
//!   读取器（claude_shared.py）按原生 JSONL 规范化，对端只合并实时字段后转交上层。
//! - CLI 由 WSL 内的宿主（host.py）持有，Harness 退出或安装期间执行中的任务继续；本文件只经宿主的套接字通道说话。
//!
//! 一个对端对应一个网页会话；CLI 按需启动（首次发送、压缩、权限设置），空闲一段时间后优雅退出，
//! 下次发送用 `--resume` 接上同一个原生会话。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, Notify, mpsc, oneshot};

use super::state::{AnswerError, Observed, PeerState, Phase, Signal};

/// 单个帧的大小上限，与上层 `MAX_SHARED_FRAME_BYTES` 一致：共享快照含整段原生历史投影。
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
const CLI_CONTROL_TIMEOUT: Duration = Duration::from_secs(60);
const READER_CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
// 回退兜底路径在 `claude_shared.py` 内包含 `initialize(60s) + rewind_conversation(30s) + wait(20s)`，
// 独立超时上限必须覆盖该链路，避免慢 WSL 环境下 Rust 侧 30s 提前误报超时。
const READER_REWIND_TIMEOUT: Duration = Duration::from_secs(120);
/// 写入 CLI 后等待 `command_lifecycle: queued` 回执的时间；回执通常在几毫秒内到达。
const ACK_TIMEOUT: Duration = Duration::from_secs(10);
/// 等待宿主的第一帧（host_hello 或 host_exit）；新启动时包含宿主和 CLI 自身的启动时间。
const ATTACH_TIMEOUT: Duration = Duration::from_secs(25);
const PREVIEW_INTERVAL: Duration = Duration::from_millis(120);
const SNAPSHOT_COALESCE: Duration = Duration::from_millis(25);
/// 用户要求缩短首条消息的等待：网页输入框开始输入时提前启动 CLI（`shared_warm`）。预热的 CLI 只占用资源、
/// 还没有真实使用，所以空闲 2 分钟没有发送消息就收回；一旦写入过用户消息，恢复正常的空闲回收时间。
/// 与 Antigravity 预热宿主共用 `crate::session_warm::WARM_IDLE_RECLAIM` 单一真源常量。
const WARM_IDLE_STOP: Duration = crate::session_warm::WARM_IDLE_RECLAIM;
/// 用户要求缩短操作等待：下游（解析、投影、合并）处理一份共享快照的耗时与体量近似成正比
/// （实测含 19 MB 历史的会话约 1 秒，并持有会话状态锁的一部分时间）。大会话的相邻两份快照至少隔开
/// `体量 × 每字节纳秒数`，期间的变化合并为一份最新的；小会话的间隔小于合并等待，不受影响。
/// 需要立即可见的回执走 `emit_now`，不受此限制。
const SNAPSHOT_NANOS_PER_BYTE: u64 = 50;
const SNAPSHOT_MAX_SPACING: Duration = Duration::from_secs(3);

fn snapshot_spacing(bytes: usize) -> Duration {
    Duration::from_nanos((bytes as u64).saturating_mul(SNAPSHOT_NANOS_PER_BYTE))
        .min(SNAPSHOT_MAX_SPACING)
}
/// 宿主收尾最长 35 秒（host.py：STOP_TIMEOUT 30 秒后 SIGTERM，再等 KILL_GRACE 5 秒后强制结束），这里多留余量。
const GRACEFUL_EXIT: Duration = Duration::from_secs(40);
/// 停止请求发出后最多等多久：CLI 通常几毫秒内回执并转为空闲；超过它既没有回执、会话也没有空闲，
/// 就按“CLI 没有响应”处理，强制结束会话进程，让停止有确定的结果。
const INTERRUPT_WAIT: Duration = Duration::from_secs(8);
/// 停止前撤回未读异步引导（`cancel_async_message`）的单次控制回执等待上限；
/// 停止入口最多并发等 1 秒即发 `interrupt`，未回执的撤回请求在中断后仍可在此窗口内收割晚到回执（阶段 0.6 返工 T10）。
const CANCEL_ASYNC_TIMEOUT: Duration = Duration::from_secs(8);
/// 强制结束 CLI 后等它退出的上限：宿主先 SIGTERM，再过 KILL_GRACE（5 秒）补 SIGKILL，这里多留余量。
const FORCED_EXIT: Duration = Duration::from_secs(15);

pub(in crate::claude) struct Io {
    pub(in crate::claude) writer: Box<dyn AsyncWrite + Send + Unpin>,
    pub(in crate::claude) reader: Box<dyn AsyncRead + Send + Unpin>,
    pub(in crate::claude) stderr: Option<Box<dyn AsyncRead + Send + Unpin>>,
    /// 持有底层受管句柄（WSL 通道为 `SupervisedWslChild` 走 4 阶段优雅关闭，本机/测试通道为 `()`）。
    pub(in crate::claude) guard: Box<dyn std::any::Any + Send>,
}

async fn shutdown_io_guard(guard: Box<dyn std::any::Any + Send>) {
    match guard.downcast::<crate::wsl_gateway::SupervisedWslChild>() {
        Ok(supervised) => {
            let _ = supervised.graceful_shutdown().await;
        }
        Err(other) => drop(other),
    }
}

/// 每次连接 CLI 所需的会话参数；设置接口会更新它们，下次启动（含空闲回收后的重新启动）按最新值启动。
#[derive(Clone, Debug, Default)]
pub(in crate::claude) struct CliSpec {
    pub(in crate::claude) native_id: String,
    pub(in crate::claude) resumed: bool,
    /// CLI 认可的权限模式名；`None` 沿用 CLI 自己的配置。
    pub(in crate::claude) permission_mode: Option<String>,
    /// 只接入已经在运行的宿主，不存在就不启动新的 CLI（重启后恢复执行中的任务时使用）。
    pub(in crate::claude) attach_only: bool,
}

pub(in crate::claude) enum ReaderTransport {
    /// 本机 Windows 进程内 Rust 读取器或测试 duplex 通道。
    Pipe(Io),
    /// WSL 单 `(distro, user)` 多路复用 `WslSidecar` 订阅句柄（零独立 WSL 子进程）。
    Sidecar(crate::wsl_sidecar::SidecarWatchHandle),
}

#[async_trait]
pub(in crate::claude) trait Backend: Send + Sync + 'static {
    async fn spawn_cli(&self, spec: &CliSpec) -> anyhow::Result<Io>;
    /// 启动或订阅会话历史读取器；`(last_offset, last_inode)` 供 Sidecar 重连时按已提交水位续订增量。
    async fn spawn_reader(
        &self,
        native_id: &str,
        last_offset: u64,
        last_inode: u64,
    ) -> anyhow::Result<ReaderTransport>;
}

#[derive(Clone, Debug)]
pub(in crate::claude) struct PeerSpec {
    pub(in crate::claude) native_id: String,
    pub(in crate::claude) resumed: bool,
    pub(in crate::claude) idle_stop: Duration,
}

#[derive(Debug)]
struct PeerError {
    code: Option<&'static str>,
    message: String,
    /// 明确没有写入 CLI：上层据此决定可以安全重试，还是只能核对。
    not_sent: bool,
}

impl PeerError {
    fn new(code: &'static str, message: impl Into<String>, not_sent: bool) -> Self {
        Self {
            code: Some(code),
            message: message.into(),
            not_sent,
        }
    }
    fn plain(message: impl Into<String>, not_sent: bool) -> Self {
        Self {
            code: None,
            message: message.into(),
            not_sent,
        }
    }
}

type Reply = Result<Value, PeerError>;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Link {
    Connecting,
    Attached,
    /// 宿主明确返回了 `host_exit`（没有宿主或 CLI 已退出）。
    HostExited,
    /// 宿主返回 `host_error`、通道未见 `host_exit` 即断开或接入超时（无法确认 CLI 是否退出）。
    Disconnected,
}

/// 阶段 0.6 返工（T1）：唯一 CLI 存活判定结果。
/// 只有通过 `attach_only` 接宿主且宿主明确回 `host_exit`（没有宿主时也是回这个）才算 `Exited`；
/// 没有连接对象、连接断开、接入超时或宿主回 `host_error` 一律算 `Unknown`。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum CliAttachOutcome {
    Alive,
    Exited,
    Unknown,
}

impl CliAttachOutcome {
    fn as_str(self) -> &'static str {
        match self {
            CliAttachOutcome::Alive => "alive",
            CliAttachOutcome::Exited => "exited",
            CliAttachOutcome::Unknown => "unknown",
        }
    }
}

struct Cli {
    generation: u64,
    writer: mpsc::UnboundedSender<Line>,
    guard: Box<dyn std::any::Any + Send>,
}

struct Line {
    bytes: Vec<u8>,
    done: Option<oneshot::Sender<Result<(), String>>>,
}

enum ReaderHandle {
    Pipe {
        writer: mpsc::UnboundedSender<Line>,
        guard: Box<dyn std::any::Any + Send>,
    },
    Sidecar {
        handle: Arc<crate::wsl_sidecar::SidecarWatchHandle>,
    },
}

struct ReaderConn {
    handle: ReaderHandle,
    /// 第几次启动/订阅的读取器：旧读取器迟到的结束通知不能摘掉后来重新启动的那个。
    generation: u64,
}

async fn unwatch_sidecar_handle(mut handle: Arc<crate::wsl_sidecar::SidecarWatchHandle>) {
    // 钝化 Draining 前已确认无在途控制帧，通常首次 try_unwrap 即可拿回所有权并显式 unwatch；
    // 若释放瞬间有短暂并发引用，小窗口等待后让出 Drop 兜底自动解除订阅。
    let deadline = Instant::now() + Duration::from_millis(200);
    loop {
        match Arc::try_unwrap(handle) {
            Ok(owned) => {
                owned.unwatch().await;
                return;
            }
            Err(shared) => {
                if Instant::now() >= deadline {
                    drop(shared);
                    return;
                }
                handle = shared;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    }
}

fn map_sidecar_reader_error(err: crate::wsl_sidecar::SidecarError) -> ReaderFailure {
    match err {
        crate::wsl_sidecar::SidecarError::Remote {
            code,
            message,
            not_sent,
            ..
        } => ReaderFailure {
            code,
            message,
            not_sent,
        },
        crate::wsl_sidecar::SidecarError::Forbidden { code, message }
        | crate::wsl_sidecar::SidecarError::Conflict { code, message }
        | crate::wsl_sidecar::SidecarError::PayloadTooLarge { code, message }
        | crate::wsl_sidecar::SidecarError::InvalidEncoding { code, message } => ReaderFailure {
            code,
            message,
            not_sent: true,
        },
        crate::wsl_sidecar::SidecarError::WslStopped(stopped) => ReaderFailure {
            code: "ESESSION".to_owned(),
            message: stopped.to_string(),
            not_sent: true,
        },
        crate::wsl_sidecar::SidecarError::ShuttingDown { reason } => ReaderFailure {
            code: "ESESSION".to_owned(),
            message: format!("WSL Sidecar 正在关闭：{reason}"),
            not_sent: true,
        },
        crate::wsl_sidecar::SidecarError::ColdPassiveSkipped { distro } => ReaderFailure {
            code: "ESESSION".to_owned(),
            message: format!("WSL 发行版 {distro} Sidecar 未启动"),
            not_sent: true,
        },
        crate::wsl_sidecar::SidecarError::SlotColdForInFlight { distro } => ReaderFailure {
            code: "ESESSION".to_owned(),
            message: format!("WSL 发行版 {distro} 原 Sidecar 已关闭，无法续接在途事务"),
            not_sent: true,
        },
        crate::wsl_sidecar::SidecarError::PreDispatchDisconnected { reason } => {
            ReaderFailure::local(&format!("Claude 历史读取器派发前连接失败：{reason}"), true)
        }
        crate::wsl_sidecar::SidecarError::AfterDispatchDisconnected { reason } => {
            ReaderFailure::local(&format!("Claude 历史读取器派发后连接断开：{reason}"), false)
        }
        crate::wsl_sidecar::SidecarError::Timeout(_) => {
            ReaderFailure::local("Claude 历史读取器回执等待超时", false)
        }
        crate::wsl_sidecar::SidecarError::StdoutLimitExceeded { .. } => {
            ReaderFailure::local("Claude 历史读取器输出超过大小限制", false)
        }
        crate::wsl_sidecar::SidecarError::Io(io_err) => {
            ReaderFailure::local(&format!("Claude 历史读取器连接失败：{io_err}"), false)
        }
    }
}

#[derive(Debug)]
enum CliControlFailure {
    Refused(String),
    Disconnected(String),
}

impl From<CliControlFailure> for String {
    fn from(value: CliControlFailure) -> Self {
        match value {
            CliControlFailure::Refused(msg) | CliControlFailure::Disconnected(msg) => msg,
        }
    }
}

#[derive(Debug)]
enum CliControlError {
    NotSent(String),
    Refused(String),
    Unknown(String),
}

/// 与 `claude_shared.py` 的 `REWIND_REFUSALS` 保持完全一致的原生拒绝原因映射；均为确定未修改历史（`not_sent = true`）。
fn rewind_refusal_error(reason: Option<&str>) -> PeerError {
    let Some(reason) = reason.filter(|s| !s.is_empty()) else {
        return PeerError::new(
            "EUNSUPPORTED",
            "当前原版 Claude 未接受结构化回退，未修改历史",
            true,
        );
    };
    let (code, message) = match reason {
        "target_not_found" => (
            "ESTALE",
            "原生会话里找不到要编辑的消息（可能已被压缩或回退），请刷新后重试",
        ),
        "stale_target" | "unseen_later_turn" => {
            ("ESTALE", "原生会话有网页尚未显示的新内容，请刷新后重新编辑")
        }
        "state_changed" => ("ESTALE", "原生会话状态已变化，请刷新后重新编辑"),
        "turn_running" => ("EBUSY", "Claude 仍在执行，请等待结束后再编辑"),
        "commands_queued" => ("EBUSY", "Claude 仍有排队中的输入，请等待处理后再编辑"),
        "prompt_pending" => ("EBUSY", "Claude 仍有待处理的输入，请等待处理后再编辑"),
        "usage_limited" => ("EBUSY", "当前用量受限，原版暂不允许回退"),
        "poll_tool_result_target" | "target_splits_tool_call" => (
            "EUNSUPPORTED",
            "该消息位于工具调用过程中，原版不支持从这里编辑",
        ),
        "delivered_poll_events_in_range" => (
            "EUNSUPPORTED",
            "该消息之后有已送达的后台事件，原版不支持从这里编辑",
        ),
        "persist_failed" => ("ESESSION", "原版未能保存回退记录，未修改历史"),
        other => {
            return PeerError::new(
                "EUNSUPPORTED",
                format!("原版 Claude 拒绝回退（{other}），未修改历史"),
                true,
            );
        }
    };
    PeerError::new(code, message, true)
}

type CliWaiters = StdMutex<HashMap<String, oneshot::Sender<Result<Value, CliControlFailure>>>>;
type ReaderWaiters = StdMutex<HashMap<String, oneshot::Sender<Result<Value, ReaderFailure>>>>;

/// 读取器操作失败：`not_sent` 说明请求是否明确没有生效（读取器回执里的标记；本地连接问题按未送达或未知区分）。
#[derive(Debug, Clone)]
struct ReaderFailure {
    code: String,
    message: String,
    not_sent: bool,
}

impl ReaderFailure {
    fn local(message: &str, not_sent: bool) -> Self {
        Self {
            code: String::new(),
            message: message.to_owned(),
            not_sent,
        }
    }
}

struct Inner {
    backend: Arc<dyn Backend>,
    spec: PeerSpec,
    /// 下次启动 CLI 使用的参数。
    launch: StdMutex<CliSpec>,
    /// 用户在网页里选择的模型与思考深度；CLI 每次启动后都要重新应用（CLI 默认值会覆盖会话上次的选择）。
    selection: StdMutex<(String, String)>,
    state: StdMutex<PeerState>,
    cli: Mutex<Option<Cli>>,
    /// 真实会话宿主 CLI 最近一次 `initialize` 原生响应（含 models / commands / account），供新建快车道反哺目录缓存。
    cli_initialization: StdMutex<Option<Value>>,
    /// 宿主通过 `host_hello.pid` 报告的当前受控 CLI 进程号；供原地 `rewind_conversation` 核对外部占用时豁免自身。
    cli_pid: StdMutex<Option<u32>>,
    /// 停止 CLI 与启动 CLI 互斥：停止要等 CLI 真正退出才算完成，期间不能有人去启动（连上还没退净的宿主）。
    lifecycle: Mutex<()>,
    cli_generation: AtomicU64,
    cli_pending: CliWaiters,
    /// 等待 `command_lifecycle: queued` 的消息，键是写入 CLI 的用户消息 UUID。
    acks: StdMutex<HashMap<String, oneshot::Sender<()>>>,
    link: StdMutex<(u64, Link)>,
    link_changed: Notify,
    reader: Mutex<Option<ReaderConn>>,
    /// 同一时间只重新启动一个读取器。
    reader_restart: Mutex<()>,
    reader_generation: AtomicU64,
    reader_finished_gen: AtomicU64,
    reader_pending: ReaderWaiters,
    reader_frame: StdMutex<Option<Value>>,
    /// 已应用到 `reader_frame` 的原生转录偏移与 inode 基线（供 `AppendDelta` 校验与重连续订）。
    transcript_baseline: StdMutex<super::TranscriptBaseline>,
    /// 增量偏移/inode 失配时单飞触发一次全量 `FullSnapshot` 重同步，防重同步风暴。
    delta_resync_inflight: AtomicBool,
    /// OPT-046（MUST-1）：单会话快照超 32 MiB 收到 `shared_frame_too_large` 后锁存降级屏障，
    /// 阻断后续失配 `shared_delta` 反复调用 `trigger_full_snapshot_resync` 引发重扫风暴；成功应用合法全量快照后复位。
    snapshot_oversized_degraded: AtomicBool,
    /// 已通过 FIFO `out` 发出给上层的快照用户行 `(uuid, attachment.source_uuid)` 列表：
    /// 保证 `preview_loop` 只在上层已收到对应 `queued_command` 附件行后才切换 `native_user_id`，零竞态。
    emitted_reader_users: StdMutex<Vec<(String, Option<String>)>>,
    /// 当前 CLI 由预热启动且还没有写入过用户消息：空闲回收按 `WARM_IDLE_STOP`。
    warm_only: AtomicBool,
    /// 最近一份读取器快照的原始字节数，用来估算下游处理成本。
    reader_bytes: AtomicUsize,
    reader_rev: AtomicU64,
    state_rev: AtomicU64,
    emitted: StdMutex<(u64, u64)>,
    initialize_request: StdMutex<Value>,
    /// 对端自己登记的设置变更；目前只有需要重启才生效的完全访问权限。
    changes: StdMutex<Value>,
    restarting: AtomicBool,
    dirty: Notify,
    preview_dirty: Notify,
    last_preview: StdMutex<String>,
    out: mpsc::UnboundedSender<Value>,
    closed: AtomicBool,
    closed_notify: Notify,
    reader_exited: Notify,
    activity: StdMutex<tokio::time::Instant>,
    exited: Notify,
    /// 对端状态有变化（等会话空闲等场合使用）；与只唤醒发送循环的 `dirty` 分开，可有多个等待者。
    changed: Notify,
    exit_detail: StdMutex<String>,
}

/// 失败点的诊断记录：只含事件名、原生会话 ID 前缀和简短原因，不含消息正文、配置内容和 CLI 的 stderr。
/// 真实 WSL 联调时曾因为宿主丢帧白等 60 秒而没有任何线索，所以对端失败点都留一条记录。
fn diagnose(event: &str, native_id: &str, detail: Value) {
    super::super::diagnose_event(
        &format!("claude.sdk.{event}"),
        json!({"native_id": native_id.chars().take(8).collect::<String>(), "detail": detail}),
    );
}

fn lock<T>(mutex: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    // 持锁代码不会 panic；即便中毒也继续使用内部数据，避免一次异常拖垮整个对端。
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 启动对端；`host_reader`/`host_writer` 是与上层相连的一端。返回的任务在上层释放会话时结束。
pub(super) fn start(
    backend: Arc<dyn Backend>,
    spec: PeerSpec,
    host_reader: impl AsyncRead + Send + Unpin + 'static,
    host_writer: impl AsyncWrite + Send + Unpin + 'static,
) -> tokio::task::JoinHandle<()> {
    let (out, receiver) = mpsc::unbounded_channel();
    let launch = CliSpec {
        native_id: spec.native_id.clone(),
        resumed: spec.resumed,
        ..CliSpec::default()
    };
    let inner = Arc::new(Inner {
        backend,
        launch: StdMutex::new(launch),
        selection: StdMutex::new((String::new(), String::new())),
        state: StdMutex::new(PeerState::new(Vec::new())),
        spec,
        cli: Mutex::new(None),
        cli_initialization: StdMutex::new(None),
        cli_pid: StdMutex::new(None),
        lifecycle: Mutex::new(()),
        cli_generation: AtomicU64::new(0),
        cli_pending: StdMutex::new(HashMap::new()),
        acks: StdMutex::new(HashMap::new()),
        link: StdMutex::new((0, Link::Disconnected)),
        link_changed: Notify::new(),
        reader: Mutex::new(None),
        reader_restart: Mutex::new(()),
        reader_generation: AtomicU64::new(0),
        reader_finished_gen: AtomicU64::new(0),
        reader_pending: StdMutex::new(HashMap::new()),
        reader_frame: StdMutex::new(None),
        transcript_baseline: StdMutex::new(super::TranscriptBaseline::default()),
        delta_resync_inflight: AtomicBool::new(false),
        snapshot_oversized_degraded: AtomicBool::new(false),
        emitted_reader_users: StdMutex::new(Vec::new()),
        warm_only: AtomicBool::new(false),
        reader_bytes: AtomicUsize::new(0),
        reader_rev: AtomicU64::new(0),
        state_rev: AtomicU64::new(0),
        emitted: StdMutex::new((u64::MAX, u64::MAX)),
        initialize_request: StdMutex::new(Value::Null),
        changes: StdMutex::new(json!({})),
        restarting: AtomicBool::new(false),
        dirty: Notify::new(),
        preview_dirty: Notify::new(),
        last_preview: StdMutex::new(String::new()),
        out,
        closed: AtomicBool::new(false),
        closed_notify: Notify::new(),
        reader_exited: Notify::new(),
        activity: StdMutex::new(tokio::time::Instant::now()),
        exited: Notify::new(),
        changed: Notify::new(),
        exit_detail: StdMutex::new(String::new()),
    });
    tokio::spawn(write_host(receiver, host_writer));
    tokio::spawn(emit_loop(inner.clone()));
    tokio::spawn(preview_loop(inner.clone()));
    tokio::spawn(idle_loop(inner.clone()));
    tokio::spawn(read_host(inner, host_reader))
}

async fn write_host(
    mut receiver: mpsc::UnboundedReceiver<Value>,
    mut writer: impl AsyncWrite + Send + Unpin + 'static,
) {
    while let Some(frame) = receiver.recv().await {
        let Ok(mut bytes) = serde_json::to_vec(&frame) else {
            continue;
        };
        bytes.push(b'\n');
        if writer.write_all(&bytes).await.is_err() || writer.flush().await.is_err() {
            break;
        }
    }
}

/// 读取一行 JSON。外层 `None` 表示通道已关闭或帧超限；内层 `None` 表示这一行不是有效 JSON。
async fn read_json_line<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    line: &mut Vec<u8>,
) -> Option<Option<Value>> {
    line.clear();
    let size = (&mut *reader)
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', line)
        .await
        .ok()?;
    if size == 0 || size > MAX_FRAME_BYTES {
        return None;
    }
    Some(serde_json::from_slice::<Value>(line).ok())
}

async fn read_host(inner: Arc<Inner>, reader: impl AsyncRead + Send + Unpin + 'static) {
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    while let Some(parsed) = read_json_line(&mut reader, &mut line).await {
        let Some(frame) = parsed else {
            continue;
        };
        if frame["type"] != "control_request" {
            continue;
        }
        let Some(id) = frame["request_id"].as_str().map(str::to_owned) else {
            continue;
        };
        let request = frame["request"].clone();
        let inner = inner.clone();
        tokio::spawn(async move {
            inner.touch_activity();
            let result = inner.handle(&request).await;
            let response = match result {
                Ok(value) => json!({"subtype":"success","request_id":id,"response":value}),
                Err(failure) => {
                    let mut value = json!({"subtype":"error","request_id":id,"error":failure.message,
                        "not_sent":failure.not_sent});
                    if let Some(code) = failure.code {
                        value["code"] = json!(code);
                    }
                    value
                }
            };
            let _ = inner
                .out
                .send(json!({"type":"control_response","response":response}));
        });
    }
    // 上层已释放/钝化这个会话：不强行终止执行中 CLI（由宿主继续），先优雅排空读取器尾帧并刷出最终快照，
    // 再优雅关闭底层 WSL 桥接，最后通知所有后台循环立即退出，使 `write_host` 写完尾帧后毫秒级闭合上层管道 EOF。
    let reader_conn = inner.reader.lock().await.take();
    if let Some(reader_conn) = reader_conn {
        let generation = reader_conn.generation;
        match reader_conn.handle {
            ReaderHandle::Pipe { writer, guard } => {
                drop(writer);
                // 等待读泵把读取器在 stdin EOF 时可能发出的最后快照（如 retired_usage）全部读完。
                wait_reader_exit_for_generation(&inner, generation).await;
                shutdown_io_guard(guard).await;
            }
            ReaderHandle::Sidecar { handle } => {
                unwatch_sidecar_handle(handle).await;
                wait_reader_exit_for_generation(&inner, generation).await;
            }
        }
    }
    // 刷出最新合并快照（含刚刚收到的读取器尾帧），保证进入 `inner.out` FIFO 队列在通道闭合前送达上层。
    inner.emit_if_changed();
    inner.closed.store(true, Ordering::Release);
    inner.closed_notify.notify_waiters();
    inner.dirty.notify_one();
    inner.preview_dirty.notify_one();
    if let Some(cli) = inner.cli.lock().await.take() {
        drop(cli.writer);
        shutdown_io_guard(cli.guard).await;
    }
}

async fn wait_reader_exit_for_generation(inner: &Inner, generation: u64) {
    let _ = tokio::time::timeout(Duration::from_millis(1500), async {
        loop {
            let notified = inner.reader_exited.notified();
            if inner.reader_finished_gen.load(Ordering::Acquire) >= generation
                || inner.reader_generation.load(Ordering::Acquire) != generation
            {
                break;
            }
            notified.await;
        }
    })
    .await;
}

impl Inner {
    fn touch_activity(&self) {
        *lock(&self.activity) = tokio::time::Instant::now();
    }

    fn bump(&self) {
        self.state_rev.fetch_add(1, Ordering::AcqRel);
        self.dirty.notify_one();
        self.changed.notify_waiters();
    }

    /// 等到会话不再忙（CLI 自己报告空闲，或进程已退出）。
    async fn wait_idle(&self) {
        loop {
            let notified = self.changed.notified();
            if !self.state(|state| state.busy()) {
                return;
            }
            notified.await;
        }
    }

    fn state<R>(&self, change: impl FnOnce(&mut PeerState) -> R) -> R {
        change(&mut lock(&self.state))
    }

    fn alive(&self) -> bool {
        self.state(|state| state.alive())
    }

    // ------------------------------------------------------------ 宿主请求

    async fn handle(self: &Arc<Self>, request: &Value) -> Reply {
        match request["subtype"].as_str().unwrap_or("") {
            "initialize" => self.initialize(request).await,
            "shared_sync" => self.sync().await,
            "shared_attach" => self.attach_host().await,
            "get_task_output" | "stop_task" => self.shell_task_control(request).await,
            "shared_warm" => self.warm().await,
            "shared_send" => self.send(request).await,
            "shared_native_command" => self.native_command(request).await,
            "shared_answer" => self.answer(request).await,
            "shared_shutdown" => self.shutdown(request).await,
            "set_model" => self.set_model(request).await,
            "set_permission_mode" => self.set_permission_mode(request).await,
            "apply_flag_settings" => self.apply_flag_settings(request).await,
            "cancel_async_message" => self.cancel_async_message(request).await,
            "abandon_pending" => self.abandon_pending(request).await,
            "interrupt" => self.interrupt().await,
            "shared_edit_message" => self.edit_message(request).await,
            _ => Err(PeerError::plain("此原生 Claude 控制操作尚未适配", true)),
        }
    }

    async fn shell_task_control(&self, request: &Value) -> Reply {
        let id = request["task_id"].as_str().unwrap_or_default();
        let run = request["run_id"].as_str().unwrap_or_default();
        let subtype = request["subtype"].as_str().unwrap_or_default();
        let key = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        // 与 CLI 替换互斥：仅向持有该原生 run_id 的现有 CLI 写单任务控制，不启动或中断会话。
        let sent = {
            let cli = self.cli.lock().await;
            let Some(cli) = cli.as_ref().filter(|_| {
                self.state(|s| {
                    s.owns_shell_task(id, run)
                        || subtype == "get_task_output" && s.recognizes_finished_shell(id, run)
                })
            }) else {
                return Err(PeerError::new("ESTALE", "任务已结束或运行身份已变化", true));
            };
            if subtype == "stop_task" && !self.state(|s| s.task_stop_supported()) {
                return Err(PeerError::new(
                    "EINVAL",
                    "此 Claude CLI 尚未验证单任务停止",
                    true,
                ));
            }
            if subtype == "stop_task" && !self.state(|s| s.mark_task_stop(id, run, true)) {
                return Ok(json!({"alreadyRequested":true}));
            }
            lock(&self.cli_pending).insert(key.clone(), tx);
            Self::write_cli(
                cli,
                &json!({"type":"control_request","request_id":key,
                "request":{"subtype":subtype,"task_id":id}}),
            )
        };
        let result = async {
            let write = sent?;
            tokio::time::timeout(CLI_CONTROL_TIMEOUT, async {
                write
                    .await
                    .map_err(|_| PeerError::plain("任务控制写入回执未知", false))?
                    .map_err(|e| PeerError::plain(e, false))?;
                rx.await
                    .map_err(|_| PeerError::plain("任务控制回执未知", false))?
                    .map_err(|e| PeerError::plain(e, false))
            })
            .await
            .map_err(|_| PeerError::plain("等待任务控制回执超时", false))?
        }
        .await;
        if subtype == "stop_task" {
            // 不同设备请求也不重发；只有能确认没有写入才撤销标记。标记本身不是结束回执。
            if result.as_ref().is_err_and(|e| e.not_sent) {
                self.state(|s| s.mark_task_stop(id, run, false));
            }
            self.bump();
        }
        lock(&self.cli_pending).remove(&key);
        result
    }

    fn settings_projection(&self) -> Value {
        let (actual, changes) = (
            self.state(|state| state.actual.clone()),
            lock(&self.changes).clone(),
        );
        let mut settings = json!({"changes":changes});
        if !actual.model.is_empty() {
            settings["model"] = json!(actual.model);
        }
        if !actual.effort.is_empty() {
            settings["effort"] = json!(actual.effort);
        }
        if !actual.permission_mode.is_empty() {
            settings["permissionMode"] = json!(actual.permission_mode);
        }
        settings
    }

    /// 立即把合并后的快照交给上层：`shared_sync`、`shared_send` 等回执之前上层必须已经看到最新状态。
    fn emit_now(&self) {
        self.emit_snapshot(true);
    }

    fn emit_snapshot(&self, force: bool) -> bool {
        // 与读取器的小事件共用此锁直到入队；正在合成的旧状态不能在“开始”之后倒发。
        let reader = lock(&self.reader_frame);
        let Some(reader) = reader.as_ref() else {
            return false;
        };
        let signature = (
            self.reader_rev.load(Ordering::Acquire),
            self.state_rev.load(Ordering::Acquire),
        );
        if !force && *lock(&self.emitted) == signature {
            return false;
        }
        let changes = lock(&self.changes).clone();
        let frame = self.state(|state| state.compose(reader, &changes));
        *lock(&self.emitted) = signature;
        let sent = self.out.send(frame).is_ok();
        if sent {
            *lock(&self.emitted_reader_users) = extract_reader_users(reader);
            self.preview_dirty.notify_one();
        }
        sent
    }

    /// 读取器和实时状态都没有变化时，上层手里的就是最新状态，不再复制并重发整份历史。
    /// 用户要求缩短发送前的等待：`shared_sync` 回执前上层只需看到最新状态，不要求再收一份相同的快照；
    /// 大会话每多发一份快照都要重新序列化、传输和解析全部历史（实测 8290 条消息、21.6 MiB 的会话
    /// 仅读取器侧就要 0.17–0.18 秒）。有变化时照常立即发出。
    fn emit_if_changed(&self) {
        self.emit_snapshot(false);
    }

    /// 提前启动 CLI。只有 CLI 原本没有运行时才算预热；已经在运行的 CLI 保持原来的空闲回收时间。
    async fn warm(self: &Arc<Self>) -> Reply {
        // 读取器已退出时（例如重启过 WSL），开始输入就重新启动它，网页内容随即补齐，不用等到发送。
        self.ensure_reader().await.map_err(reader_error)?;
        let was_alive = self.alive();
        self.ensure_cli(false).await?;
        if !was_alive {
            self.warm_only.store(true, Ordering::Release);
        }
        self.touch_activity();
        Ok(json!({"warm":!was_alive}))
    }

    async fn sync(self: &Arc<Self>) -> Reply {
        self.reader_control(json!({"subtype":"shared_sync"}))
            .await
            .map_err(reader_error)?;
        self.emit_if_changed();
        Ok(json!({"nativeSettings":self.settings_projection()}))
    }

    /// 阶段 0.6 返工（T1）：可重复调用的只接入控制请求，仅以 `attach_only` 探测并接入已有宿主，绝不启动新 CLI。
    async fn attach_host(self: &Arc<Self>) -> Reply {
        let outcome = self.ensure_cli_attach_only().await;
        if outcome == CliAttachOutcome::Alive {
            self.emit_if_changed();
        }
        Ok(json!({
            "cliState": outcome.as_str(),
            "attached": outcome == CliAttachOutcome::Alive,
            "nativeSettings": self.settings_projection(),
        }))
    }

    async fn initialize(self: &Arc<Self>, request: &Value) -> Reply {
        *lock(&self.initialize_request) = request.clone();
        let modes: Vec<String> = request["catalog"]["permissionModes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        *lock(&self.selection) = (
            request["model"].as_str().unwrap_or("").to_owned(),
            request["effort"].as_str().unwrap_or("").to_owned(),
        );
        lock(&self.launch).permission_mode = request["permission_mode"]
            .as_str()
            .map(str::trim)
            .filter(|mode| !mode.is_empty() && *mode != "configured")
            .map(normalize_mode);
        self.state(|state| *state = PeerState::new(modes));
        if request["eager_cli"] == true {
            // 新建会话单次冷启快车道：读取器进程与真实会话宿主 CLI 并发拉起，避免先起临时探测 CLI 再串行起宿主 CLI。
            let boot = tokio::try_join!(self.spawn_reader_conn(), self.ensure_cli(false));
            let (spawned_reader, _) = match boot {
                Ok(pair) => pair,
                Err(err) => {
                    self.drop_reader_conn().await;
                    return Err(err);
                }
            };
            if request["catalog_from_cli"] == true
                && let Some(cli_init) = lock(&self.cli_initialization).clone()
                && let Some(cli_obj) = cli_init.as_object()
            {
                let mut init_req = lock(&self.initialize_request);
                if !init_req["catalog"].is_object() {
                    init_req["catalog"] = json!({});
                }
                if let Some(cat_obj) = init_req["catalog"].as_object_mut() {
                    for (k, v) in cli_obj {
                        if k != "permissionModes" {
                            cat_obj.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
            let context = if spawned_reader {
                self.send_reader_initialize().await?
            } else {
                Value::Null
            };
            let mut catalog = lock(&self.initialize_request)["catalog"].clone();
            catalog["contextConfiguration"] = context;
            return Ok(catalog);
        }
        let context = self.start_reader().await?;
        if request["attach"] == true {
            // 重启前仍在执行或有待生效引导的会话：只接入已经在运行的宿主；没有宿主或暂时接不上都不启动新的 CLI。
            let _ = self.ensure_cli_attach_only().await;
        }
        let mut catalog = request["catalog"].clone();
        catalog["contextConfiguration"] = context;
        Ok(catalog)
    }

    // ------------------------------------------------------------ CLI 连接

    /// 阶段 0.6 返工（T1）：只接入已有宿主（绝不启动新 CLI），区分 Alive / Exited（仅 `host_exit`）/ Unknown。
    async fn ensure_cli_attach_only(self: &Arc<Self>) -> CliAttachOutcome {
        self.ensure_cli_with_selection(true, false)
            .await
            .unwrap_or(CliAttachOutcome::Unknown)
    }

    /// 基于当前对端内部链接状态判定 CLI 是否明确收到过 `host_exit`（用于已发出请求期间连接中断后的分类）。
    fn current_cli_liveness(&self) -> CliAttachOutcome {
        if self.alive() {
            return CliAttachOutcome::Alive;
        }
        let current_gen = self.cli_generation.load(Ordering::Acquire);
        let (link_gen, link) = *lock(&self.link);
        if current_gen > 0 && link_gen == current_gen && link == Link::HostExited {
            CliAttachOutcome::Exited
        } else {
            CliAttachOutcome::Unknown
        }
    }

    /// 确保与 CLI 的通道可用；`attach_only` 时只接入已有宿主并返回三态结果。
    async fn ensure_cli(
        self: &Arc<Self>,
        attach_only: bool,
    ) -> Result<CliAttachOutcome, PeerError> {
        self.ensure_cli_with_selection(attach_only, !attach_only)
            .await
    }

    async fn ensure_cli_with_selection(
        self: &Arc<Self>,
        attach_only: bool,
        apply_selection: bool,
    ) -> Result<CliAttachOutcome, PeerError> {
        // 正在停止的 CLI 还没退净时不能去连它的宿主；等停止完成，启动期间也不让空闲回收等停止插进来。
        let _lifecycle = self.lifecycle.lock().await;
        let mut guard = self.cli.lock().await;
        if let Some(cli) = guard.as_ref()
            && self.alive()
            && !cli.writer.is_closed()
        {
            return Ok(CliAttachOutcome::Alive);
        }
        guard.take();
        let mut spec = lock(&self.launch).clone();
        spec.attach_only = attach_only;
        // 用户要求继续优化冷启动：记录每次真实启动各阶段的耗时（只一行日志），下次用真实日志定位等待在哪一段。
        let started = Instant::now();
        let io = match self.backend.spawn_cli(&spec).await {
            Ok(io) => io,
            Err(failure) => {
                if attach_only {
                    diagnose(
                        "attach_spawn_failed",
                        &self.spec.native_id,
                        json!({"error": failure.to_string()}),
                    );
                    return Ok(CliAttachOutcome::Unknown);
                }
                return Err(PeerError::plain(
                    format!("无法启动目标 Claude CLI：{failure}"),
                    true,
                ));
            }
        };
        let spawned = started.elapsed();
        let generation = self.cli_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let (writer, receiver) = mpsc::unbounded_channel();
        tokio::spawn(write_lines(receiver, io.writer));
        *guard = Some(Cli {
            generation,
            writer,
            guard: io.guard,
        });
        lock(&self.exit_detail).clear();
        *lock(&self.link) = (generation, Link::Connecting);
        if let Some(stderr) = io.stderr {
            tokio::spawn(drain_stderr(stderr));
        }
        tokio::spawn(read_cli(self.clone(), generation, io.reader));
        if !attach_only {
            self.state(|state| state.set_alive(true, elves_core::now_ms()));
            self.bump();
        }
        drop(guard);
        // 先等到宿主的第一帧，再写任何请求：
        // - host_hello -> Link::Attached（接上或启动了 CLI）
        // - host_exit -> Link::HostExited（唯一可确认 CLI 已退出/无宿主的证据）
        // - host_error / 通道断开 / 超时 -> 无法确认 CLI 是否退出（Unknown）
        // 宿主连接端在 host_hello 之前收到的内容不保证转交给 CLI（真实 WSL 联调时 initialize 因此丢过一次，白等 60 秒）。
        let link_result = tokio::time::timeout(ATTACH_TIMEOUT, async {
            loop {
                let notified = self.link_changed.notified();
                let (cur_gen, link) = *lock(&self.link);
                if cur_gen != generation {
                    return Link::Disconnected;
                }
                match link {
                    Link::Connecting => notified.await,
                    other => return other,
                }
            }
        })
        .await;
        let attached_at = started.elapsed();
        match link_result {
            Ok(Link::Attached) => {}
            Ok(Link::HostExited) => {
                if attach_only {
                    let _ = self.release_cli_for_generation(generation).await;
                    return Ok(CliAttachOutcome::Exited);
                }
                let reason = self.explain_exit("Claude CLI 未能启动：宿主没有响应".into());
                diagnose(
                    "host_unavailable",
                    &self.spec.native_id,
                    json!({"reason":reason}),
                );
                self.on_cli_exit(generation, true).await;
                return Err(PeerError::plain(reason, true));
            }
            Ok(Link::Disconnected) | Ok(Link::Connecting) | Err(_) => {
                if attach_only {
                    let _ = self.release_cli_for_generation(generation).await;
                    let mut link = lock(&self.link);
                    if link.0 == generation && link.1 == Link::Connecting {
                        link.1 = Link::Disconnected;
                    }
                    return Ok(CliAttachOutcome::Unknown);
                }
                let reason = self.explain_exit("Claude CLI 未能启动：宿主没有响应".into());
                diagnose(
                    "host_unavailable",
                    &self.spec.native_id,
                    json!({"reason":reason}),
                );
                self.on_cli_exit(generation, false).await;
                return Err(PeerError::plain(reason, true));
            }
        }
        // 重新连接已有 CLI 时 initialize 也是安全的（实测第二次 initialize 返回同样的目录）。
        let init_response = match self
            .cli_control(
                "initialize",
                json!({"supportedDialogKinds":[],"promptSuggestions":false}),
                CLI_CONTROL_TIMEOUT,
            )
            .await
        {
            Ok(response) => response,
            Err(failure) => {
                diagnose(
                    "cli_init_failed",
                    &self.spec.native_id,
                    json!({"error":failure}),
                );
                if attach_only {
                    let outcome = {
                        let (cur_gen, link) = *lock(&self.link);
                        if cur_gen == generation && link == Link::HostExited {
                            CliAttachOutcome::Exited
                        } else {
                            CliAttachOutcome::Unknown
                        }
                    };
                    if outcome != CliAttachOutcome::Exited {
                        self.on_cli_exit(generation, false).await;
                    }
                    return Ok(outcome);
                }
                return Err(PeerError::plain(
                    self.explain_exit(format!("Claude CLI 初始化失败：{failure}")),
                    true,
                ));
            }
        };
        *lock(&self.cli_initialization) = Some(init_response);
        if !attach_only && let Some(ref launch_mode) = spec.permission_mode {
            self.state(|state| state.actual.permission_mode = launch_mode.clone());
        }
        let initialized_at = started.elapsed();
        if apply_selection {
            self.reapply_selection().await;
        }
        if !attach_only {
            let ms = |duration: Duration| duration.as_millis() as u64;
            diagnose(
                "cli_started",
                &self.spec.native_id,
                json!({"spawnMs":ms(spawned),"attachMs":ms(attached_at.saturating_sub(spawned)),
                    "initializeMs":ms(initialized_at.saturating_sub(attached_at)),
                    "reapplyMs":ms(started.elapsed().saturating_sub(initialized_at)),
                    "totalMs":ms(started.elapsed()),"resumed":spec.resumed}),
            );
        }
        Ok(CliAttachOutcome::Alive)
    }

    /// CLI 重新启动后并行恢复用户在网页里选择的模型和思考深度。
    async fn reapply_selection(self: &Arc<Self>) {
        let (model, effort) = lock(&self.selection).clone();
        let want_model = !model.is_empty() && model != "default";
        let want_effort = !effort.is_empty();
        if !want_model && !want_effort {
            return;
        }
        let model_fut = async {
            if want_model {
                self.cli_control("set_model", json!({"model":model}), CLI_CONTROL_TIMEOUT)
                    .await
                    .ok()
            } else {
                None
            }
        };
        let effort_fut = async {
            if want_effort {
                self.cli_control(
                    "apply_flag_settings",
                    json!({"settings":{"effortLevel":effort}}),
                    CLI_CONTROL_TIMEOUT,
                )
                .await
                .is_ok()
            } else {
                false
            }
        };
        let (model_res, effort_ok) = tokio::join!(model_fut, effort_fut);
        if let Some(response) = model_res
            && let Some(actual) = response["model"].as_str()
        {
            self.state(|state| state.actual.model = actual.to_owned());
        }
        if effort_ok {
            self.state(|state| state.actual.effort = effort.to_owned());
        }
        self.bump();
    }

    /// 历史消息原地回退成功后应用目标模型与思考深度：
    /// - `fresh_cli == true`（冷会话刚拉起新 CLI）：直接基于最新 `self.selection` 下发非默认项，不先下发旧选择；
    /// - `fresh_cli == false`（热会话复用存活 CLI）：支持切回 `"default"` / `""` 模型及下发 `{"effortLevel": null}`
    ///   清除既有思考深度；任一显式请求失败均向上报错，不再静默吞错。
    async fn apply_edit_selection(
        self: &Arc<Self>,
        request: &Value,
        fresh_cli: bool,
    ) -> Result<(), String> {
        let (target_model, target_effort) = lock(&self.selection).clone();
        let (actual_model, actual_effort) =
            self.state(|state| (state.actual.model.clone(), state.actual.effort.clone()));
        let explicit_model = request["model"].as_str();
        let explicit_effort = request["effort"].as_str();

        let model_cmd = if fresh_cli {
            if !target_model.is_empty() && target_model != "default" {
                Some((target_model.clone(), json!({"model": target_model})))
            } else {
                None
            }
        } else if let Some(m) = explicit_model {
            if m.is_empty() || m == "default" {
                if !actual_model.is_empty() && actual_model != "default" {
                    let fields = if m.is_empty() {
                        json!({})
                    } else {
                        json!({"model": m})
                    };
                    Some((m.to_owned(), fields))
                } else {
                    None
                }
            } else if actual_model != m {
                Some((m.to_owned(), json!({"model": m})))
            } else {
                None
            }
        } else {
            None
        };

        let effort_cmd = if fresh_cli {
            if !target_effort.is_empty() {
                Some((
                    target_effort.clone(),
                    json!({"settings": {"effortLevel": target_effort}}),
                ))
            } else {
                None
            }
        } else if let Some(e) = explicit_effort {
            if e.is_empty() {
                if !actual_effort.is_empty() {
                    Some((
                        String::new(),
                        json!({"settings": {"effortLevel": Value::Null}}),
                    ))
                } else {
                    None
                }
            } else if actual_effort != e {
                Some((e.to_owned(), json!({"settings": {"effortLevel": e}})))
            } else {
                None
            }
        } else {
            None
        };

        if model_cmd.is_none() && effort_cmd.is_none() {
            return Ok(());
        }
        let model_fut = async {
            if let Some((target, fields)) = model_cmd {
                self.cli_control("set_model", fields, CLI_CONTROL_TIMEOUT)
                    .await
                    .map(|response| {
                        let actual = response["model"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or(target);
                        Some(actual)
                    })
            } else {
                Ok(None)
            }
        };
        let effort_fut = async {
            if let Some((target, fields)) = effort_cmd {
                self.cli_control("apply_flag_settings", fields, CLI_CONTROL_TIMEOUT)
                    .await
                    .map(|_| Some(target))
            } else {
                Ok(None)
            }
        };
        let (model_res, effort_res) = tokio::join!(model_fut, effort_fut);
        let mut updated = false;
        let mut first_err: Option<String> = None;
        match model_res {
            Ok(Some(actual)) => {
                self.state(|state| state.actual.model = actual);
                updated = true;
            }
            Ok(None) => {}
            Err(err) => first_err = Some(err),
        }
        match effort_res {
            Ok(Some(actual)) => {
                self.state(|state| state.actual.effort = actual);
                updated = true;
            }
            Ok(None) => {}
            Err(err) => {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        if updated {
            self.bump();
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    fn explain_exit(&self, fallback: String) -> String {
        let detail = lock(&self.exit_detail).clone();
        if detail.is_empty() { fallback } else { detail }
    }

    /// 释放与 `generation` 匹配的活跃 CLI 句柄，并返回该代次是否仍是当前连接（允许继续执行退出收尾）。
    /// 若已有其他代次句柄在位或全局 `cli_generation` 已推进，返回 `false` 防止旧连接收尾影响新连接。
    async fn release_cli_for_generation(&self, generation: u64) -> bool {
        let mut guard = self.cli.lock().await;
        if guard
            .as_ref()
            .is_some_and(|cli| cli.generation == generation)
        {
            guard.take();
            true
        } else {
            guard.is_none() && self.cli_generation.load(Ordering::Acquire) == generation
        }
    }

    fn write_cli(
        cli: &Cli,
        value: &Value,
    ) -> Result<oneshot::Receiver<Result<(), String>>, PeerError> {
        let mut bytes = serde_json::to_vec(value)
            .map_err(|failure| PeerError::plain(format!("Claude 请求无法编码：{failure}"), true))?;
        if bytes.len() > MAX_FRAME_BYTES {
            return Err(PeerError::new(
                "EINVAL",
                "Claude 输入超过大小限制，消息尚未派发",
                true,
            ));
        }
        bytes.push(b'\n');
        let (done, result) = oneshot::channel();
        cli.writer
            .send(Line {
                bytes,
                done: Some(done),
            })
            .map_err(|_| PeerError::plain("Claude 进程已退出，消息尚未派发", true))?;
        Ok(result)
    }

    async fn send_cli(&self, value: &Value) -> Result<(), PeerError> {
        let receiver = {
            let guard = self.cli.lock().await;
            let cli = guard
                .as_ref()
                .ok_or_else(|| PeerError::plain("Claude 进程已退出，消息尚未派发", true))?;
            Self::write_cli(cli, value)?
        };
        match tokio::time::timeout(Duration::from_secs(15), receiver).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(message))) => Err(PeerError::plain(
                format!("写入 Claude 失败：{message}"),
                false,
            )),
            Ok(Err(_)) => Err(PeerError::plain("Claude 连接已关闭，写入结果未知", false)),
            Err(_) => Err(PeerError::plain("写入 Claude 超时，结果未知", false)),
        }
    }

    /// 把控制请求写给 CLI 并登记等待回执；返回请求标识与回执通道。写入失败时没有登记任何东西。
    /// 调用者用完必须从 `cli_pending` 里移除这个标识（`cli_control` 已代劳）。
    async fn begin_cli_control(
        &self,
        subtype: &str,
        mut fields: Value,
    ) -> Result<(String, oneshot::Receiver<Result<Value, CliControlFailure>>), PeerError> {
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        lock(&self.cli_pending).insert(id.clone(), sender);
        fields["subtype"] = json!(subtype);
        let frame = json!({"type":"control_request","request_id":id,"request":fields});
        match self.send_cli(&frame).await {
            Ok(()) => Ok((id, receiver)),
            Err(failure) => {
                lock(&self.cli_pending).remove(&id);
                Err(failure)
            }
        }
    }

    /// 向 CLI 发控制请求并区分“未发送 / 原生明确拒绝 / 已发出但结果未知”。
    async fn cli_control_detailed(
        &self,
        subtype: &str,
        fields: Value,
        timeout: Duration,
    ) -> Result<Value, CliControlError> {
        let (id, receiver) = self
            .begin_cli_control(subtype, fields)
            .await
            .map_err(|failure| {
                if failure.not_sent {
                    CliControlError::NotSent(failure.message)
                } else {
                    CliControlError::Unknown(failure.message)
                }
            })?;
        let outcome = match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(CliControlFailure::Refused(message)))) => {
                Err(CliControlError::Refused(message))
            }
            Ok(Ok(Err(CliControlFailure::Disconnected(message)))) => {
                Err(CliControlError::Unknown(message))
            }
            Ok(Err(_)) => Err(CliControlError::Unknown(
                "Claude 控制请求已派发，连接已关闭".to_owned(),
            )),
            Err(_) => Err(CliControlError::Unknown(
                "Claude 控制请求已派发，回执等待超时".to_owned(),
            )),
        };
        lock(&self.cli_pending).remove(&id);
        outcome
    }

    /// 向 CLI 发控制请求并等待它的回执；返回回执里的 `response`。
    async fn cli_control(
        &self,
        subtype: &str,
        fields: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.cli_control_detailed(subtype, fields, timeout)
            .await
            .map_err(|err| match err {
                CliControlError::NotSent(msg)
                | CliControlError::Refused(msg)
                | CliControlError::Unknown(msg) => msg,
            })
    }

    async fn on_cli_frame(self: &Arc<Self>, generation: u64, frame: Value) {
        self.touch_activity();
        match frame["type"].as_str() {
            Some("host_hello") => {
                *lock(&self.cli_pid) = frame["pid"]
                    .as_u64()
                    .and_then(|pid| u32::try_from(pid).ok());
                {
                    let mut link = lock(&self.link);
                    if link.0 == generation {
                        link.1 = Link::Attached;
                    }
                }
                self.link_changed.notify_waiters();
                self.state(|state| state.set_alive(true, elves_core::now_ms()));
                self.bump();
                return;
            }
            Some("host_stderr") => return,
            Some("host_error") => {
                let message = frame["message"].as_str().unwrap_or("Claude 宿主拒绝了连接");
                *lock(&self.exit_detail) = message.to_owned();
                diagnose(
                    "host_error",
                    &self.spec.native_id,
                    json!({"message":message}),
                );
                self.on_cli_exit(generation, false).await;
                return;
            }
            Some("host_exit") => {
                let error = frame["error"].as_str().unwrap_or("");
                // CLI 的 stderr 可能含配置内容，不转给网页；只说明退出码或宿主报告的启动错误。
                let detail = if !error.is_empty() && error != "none" {
                    format!("Claude CLI 未能启动：{error}")
                } else if let Some(code) = frame["code"].as_i64() {
                    format!(
                        "Claude CLI 已退出（退出码 {code}），请检查所选 Claude 实例的安装和登录"
                    )
                } else {
                    String::new()
                };
                if !detail.is_empty() {
                    diagnose(
                        "host_exit",
                        &self.spec.native_id,
                        json!({"code":frame["code"],"error":error}),
                    );
                    *lock(&self.exit_detail) = detail;
                }
                self.on_cli_exit(generation, true).await;
                return;
            }
            Some("control_response") => {
                let response = &frame["response"];
                let Some(id) = response["request_id"].as_str() else {
                    return;
                };
                if let Some(sender) = lock(&self.cli_pending).remove(id) {
                    let result = if response["subtype"] == "success" {
                        Ok(response["response"].clone())
                    } else {
                        Err(CliControlFailure::Refused(
                            response["error"]
                                .as_str()
                                .unwrap_or("原生请求失败")
                                .to_owned(),
                        ))
                    };
                    let _ = sender.send(result);
                }
                return;
            }
            Some("command_lifecycle") => {
                if frame["state"] == "queued"
                    && let Some(uuid) = frame["command_uuid"].as_str()
                    && let Some(sender) = lock(&self.acks).remove(uuid)
                {
                    let _ = sender.send(());
                }
            }
            Some("control_request") if frame["request"]["subtype"] != "can_use_tool" => {
                self.decline_unsupported(&frame).await;
                return;
            }
            _ => {}
        }
        let now = elves_core::now_ms();
        let seen = self.state(|state| state.observe_cli(&frame, now));
        if seen.dirty
            && frame["subtype"] == "task_notification"
            && let (Some(id), Some(run)) = (frame["task_id"].as_str(), frame["run_id"].as_str())
            && self.state(|s| s.recognizes_finished_shell(id, run))
        {
            // 读取任务不可阻塞 CLI 读循环（响应走同一管道）。不启动新 CLI，不读取通知中的文件路径。
            let (inner, id, run) = (self.clone(), id.to_owned(), run.to_owned());
            tokio::spawn(async move {
                let reply = inner
                    .shell_task_control(
                        &json!({"subtype":"get_task_output","task_id":id,"run_id":run}),
                    )
                    .await
                    .unwrap_or_else(|failure| json!({"error":failure.message}));
                if inner.state(|s| s.save_shell_output(&id, &run, &reply)) {
                    inner.bump();
                }
            });
        }
        self.apply(seen).await;
    }

    /// 对端没有承载 hook、MCP 回调等的能力；明确拒绝，避免 CLI 一直等待回复。
    async fn decline_unsupported(&self, frame: &Value) {
        let Some(id) = frame["request_id"].as_str() else {
            return;
        };
        let response = if frame["request"]["subtype"] == "elicitation" {
            json!({"type":"control_response","response":{"subtype":"success","request_id":id,
                "response":{"action":"cancel"}}})
        } else {
            json!({"type":"control_response","response":{"subtype":"error","request_id":id,
                "error":"Elves 的 Claude 对端不处理此类请求"}})
        };
        let _ = self.send_cli(&response).await;
    }

    async fn apply(self: &Arc<Self>, seen: Observed) {
        if let Some(diag) = &seen.interrupt_diagnostic {
            diagnose("interrupt_error_result", &self.spec.native_id, diag.clone());
        }
        for signal in &seen.signals {
            let request = match signal {
                Signal::Compacting(active) => json!({"subtype":"sdk_signal","compacting":active}),
                Signal::CompactFailed(message) => {
                    json!({"subtype":"sdk_signal","compact_failed":message})
                }
            };
            // 压缩信号只影响“压缩中/失败”的显示；终态仍以原生记录里的 compact_boundary 为准。
            // 这里在读取 CLI 输出的流程里，不能为它等待读取器重新启动。
            let _ = self.reader_request(request).await;
        }
        if seen.preview {
            self.preview_dirty.notify_one();
        }
        if seen.urgent {
            // 终态错误结果必须立刻推送快照，防止紧随其后的 CLI 退出在合并窗口前抹除错误上下文。
            self.emit_now();
            self.schedule_pending_permission();
        } else if seen.dirty || !seen.signals.is_empty() {
            self.bump();
            self.schedule_pending_permission();
        }
    }

    async fn on_cli_exit(self: &Arc<Self>, generation: u64, host_exited: bool) {
        if !self.release_cli_for_generation(generation).await {
            // 已经被更新的连接取代，旧连接的收尾不能影响新连接。
            return;
        }
        let target_link = if host_exited {
            Link::HostExited
        } else {
            Link::Disconnected
        };
        let first_exit = {
            let mut link = lock(&self.link);
            if link.0 != generation {
                return;
            }
            match link.1 {
                // 已确认收到过 host_exit：随后的通道 EOF 绝不能覆盖为 Disconnected，也不重复收尾。
                Link::HostExited => false,
                Link::Disconnected => {
                    if host_exited {
                        link.1 = Link::HostExited;
                    }
                    false
                }
                Link::Connecting | Link::Attached => {
                    link.1 = target_link;
                    true
                }
            }
        };
        if !first_exit {
            return;
        }
        *lock(&self.cli_pid) = None;
        self.link_changed.notify_waiters();
        self.state(|state| state.set_alive(false, elves_core::now_ms()));
        // 主动权限重启流程持有 `restarting` 期间由 `restart_for_permission` 在 `ensure_cli` 结束后统一结算，
        // 避免新 CLI 尚未启动前提前推送 `applied`；其余退出路径（崩溃、空闲回收、强杀等）立即离线转正。
        if !self.restarting.load(Ordering::Acquire) {
            self.settle_pending_permission_when_cli_inactive();
        }
        let detail = self.explain_exit("Claude 进程已退出".to_owned());
        for (_, sender) in lock(&self.cli_pending).drain() {
            let _ = sender.send(Err(CliControlFailure::Disconnected(detail.clone())));
        }
        lock(&self.acks).clear();
        self.exited.notify_waiters();
        self.bump();
    }

    /// 请求宿主优雅收尾（CLI 完成手头的一轮后自行退出），并等 CLI 真正退出。
    async fn stop_cli(&self) {
        self.end_cli("host_stop", GRACEFUL_EXIT).await;
    }

    /// CLI 不响应停止请求时强制结束：宿主先 SIGTERM 让它清理，再补 SIGKILL，并等它真正退出。
    async fn kill_cli(&self) {
        self.end_cli("host_kill", FORCED_EXIT).await;
    }

    /// 向宿主发 `command`（host_stop 或 host_kill）并等 CLI 退出，最多等 `limit`。
    ///
    /// 写端要保持打开，直到宿主报告 CLI 已退出（host_exit）：先关写端，宿主会立刻放开这条连接，连接端随之退出，
    /// 这里就会在 CLI 还在收尾（关闭 MCP 服务、写会话记录）时以为它已经退出。用户的实例带着多个 MCP 服务，
    /// CLI 收尾要好几秒，编辑历史消息因此在回退前误报“原生会话仍在其他 CLI 中打开”（2026-11-25 实际发生）。
    async fn end_cli(&self, command: &str, limit: Duration) {
        let _lifecycle = self.lifecycle.lock().await;
        let cli = self.cli.lock().await.take();
        let Some(cli) = cli else {
            return;
        };
        let _ = cli.writer.send(Line {
            bytes: format!("{{\"type\":\"{command}\"}}\n").into_bytes(),
            done: None,
        });
        let wait = async {
            loop {
                let notified = self.exited.notified();
                if !self.alive() {
                    break;
                }
                notified.await;
            }
        };
        if tokio::time::timeout(limit, wait).await.is_err() {
            drop(cli.writer);
            shutdown_io_guard(cli.guard).await;
        } else {
            drop(cli.writer);
            shutdown_io_guard(cli.guard).await;
        }
    }

    // ------------------------------------------------------------ 读取器

    async fn spawn_reader_conn(self: &Arc<Self>) -> Result<bool, PeerError> {
        let mut guard = self.reader.lock().await;
        if guard.is_some() {
            return Ok(false);
        }
        let (last_offset, last_inode) = {
            let base = *lock(&self.transcript_baseline);
            if base.initialized {
                (base.offset, base.inode)
            } else {
                (0, 0)
            }
        };
        let transport = self
            .backend
            .spawn_reader(&self.spec.native_id, last_offset, last_inode)
            .await
            .map_err(|failure| {
                PeerError::plain(format!("无法启动 Claude 历史读取器：{failure}"), true)
            })?;
        let generation = self.reader_generation.fetch_add(1, Ordering::AcqRel) + 1;
        match transport {
            ReaderTransport::Pipe(io) => {
                let (writer, receiver) = mpsc::unbounded_channel();
                tokio::spawn(write_lines(receiver, io.writer));
                *guard = Some(ReaderConn {
                    handle: ReaderHandle::Pipe {
                        writer,
                        guard: io.guard,
                    },
                    generation,
                });
                if let Some(stderr) = io.stderr {
                    tokio::spawn(drain_stderr(stderr));
                }
                tokio::spawn(read_reader(self.clone(), generation, io.reader));
            }
            ReaderTransport::Sidecar(mut handle) => {
                let events_rx = handle.take_events_rx();
                *guard = Some(ReaderConn {
                    handle: ReaderHandle::Sidecar {
                        handle: Arc::new(handle),
                    },
                    generation,
                });
                tokio::spawn(read_sidecar_events(self.clone(), generation, events_rx));
            }
        }
        Ok(true)
    }

    async fn drop_reader_conn(&self) {
        let conn = self.reader.lock().await.take();
        if let Some(conn) = conn {
            match conn.handle {
                ReaderHandle::Pipe { writer, guard } => {
                    drop(writer);
                    shutdown_io_guard(guard).await;
                }
                ReaderHandle::Sidecar { handle } => {
                    unwatch_sidecar_handle(handle).await;
                }
            }
        }
    }

    async fn send_reader_initialize(self: &Arc<Self>) -> Result<Value, PeerError> {
        // 读取器直接使用上层的初始化请求（目录、网页消息身份、待确认列表、原生控制状态）。
        let mut init = lock(&self.initialize_request).clone();
        init["subtype"] = json!("initialize");
        match self.reader_request(init).await {
            Ok(response) => Ok(response["contextConfiguration"].clone()),
            Err(failure) => {
                self.drop_reader_conn().await;
                Err(PeerError::plain(
                    format!("Claude 历史读取器初始化失败：{}", failure.message),
                    true,
                ))
            }
        }
    }

    async fn start_reader(self: &Arc<Self>) -> Result<Value, PeerError> {
        if !self.spawn_reader_conn().await? {
            return Ok(Value::Null);
        }
        self.send_reader_initialize().await
    }

    /// 读取器进程可能被外部结束（例如用户重启 WSL），而它只在建立连接时启动过一次：缺失时在使用前
    /// 按最新状态重新启动，不能让这条连接从此无法发送。CLI 连接、执行中的任务和待处理审批不受影响。
    async fn ensure_reader(self: &Arc<Self>) -> Result<(), ReaderFailure> {
        // 启动和初始化完成之前，后来的请求在这里等待，不能抢在初始化请求之前写给新读取器。
        let _restart = self.reader_restart.lock().await;
        if self.reader.lock().await.is_some()
            || self.closed.load(Ordering::Acquire)
            || lock(&self.initialize_request).is_null()
        {
            return Ok(());
        }
        let started = Instant::now();
        if let Err(failure) = self.start_reader().await {
            // 初始化失败的读取器不能留着当作可用：未初始化时它对同步请求直接答成功，却不读任何记录。
            self.drop_reader_conn().await;
            diagnose(
                "reader_restart_failed",
                &self.spec.native_id,
                json!({"error":failure.message}),
            );
            return Err(ReaderFailure::local(&failure.message, true));
        }
        diagnose(
            "reader_restarted",
            &self.spec.native_id,
            json!({"ms":started.elapsed().as_millis() as u64}),
        );
        Ok(())
    }

    async fn reader_control(self: &Arc<Self>, request: Value) -> Result<Value, ReaderFailure> {
        self.reader_control_with_timeout(request, READER_CONTROL_TIMEOUT)
            .await
    }

    async fn reader_control_with_timeout(
        self: &Arc<Self>,
        request: Value,
        timeout: Duration,
    ) -> Result<Value, ReaderFailure> {
        self.ensure_reader().await?;
        self.reader_request_with_timeout(request, timeout).await
    }

    /// 只写给当前读取器，不触发重新启动：用于初始化本身，以及不应为它等待读取器启动的显示信号。
    async fn reader_request(self: &Arc<Self>, request: Value) -> Result<Value, ReaderFailure> {
        self.reader_request_with_timeout(request, READER_CONTROL_TIMEOUT)
            .await
    }

    async fn reader_request_with_timeout(
        self: &Arc<Self>,
        request: Value,
        timeout: Duration,
    ) -> Result<Value, ReaderFailure> {
        let sidecar_handle = {
            let guard = self.reader.lock().await;
            match guard.as_ref().map(|conn| &conn.handle) {
                Some(ReaderHandle::Sidecar { handle }) => Some(Arc::clone(handle)),
                Some(ReaderHandle::Pipe { .. }) | None => None,
            }
        };
        if let Some(handle) = sidecar_handle {
            let response = handle
                .control(request, timeout)
                .await
                .map_err(map_sidecar_reader_error)?;
            self.absorb_sidecar_control_response(&response).await;
            return Ok(response);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        lock(&self.reader_pending).insert(id.clone(), sender);
        let mut bytes = serde_json::to_vec(
            &json!({"type":"control_request","request_id":id,"request":request}),
        )
        .map_err(|failure| ReaderFailure::local(&failure.to_string(), true))?;
        bytes.push(b'\n');
        let sent = {
            let guard = self.reader.lock().await;
            match guard.as_ref().map(|conn| &conn.handle) {
                Some(ReaderHandle::Pipe { writer, .. }) => {
                    writer.send(Line { bytes, done: None }).is_ok()
                }
                _ => false,
            }
        };
        let outcome = if sent {
            match tokio::time::timeout(timeout, receiver).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err(ReaderFailure::local("Claude 历史读取器连接已关闭", false)),
                Err(_) => Err(ReaderFailure::local("Claude 历史读取器回执等待超时", false)),
            }
        } else {
            Err(ReaderFailure::local("Claude 历史读取器未启动", true))
        };
        lock(&self.reader_pending).remove(&id);
        outcome
    }

    async fn absorb_sidecar_control_response(self: &Arc<Self>, response: &Value) {
        if let Some(snapshot) = response.get("snapshot").filter(|v| v.is_object())
            && let Some((payload, cursor)) = super::parse_shared_transcript_payload(
                "shared_snapshot",
                None,
                None,
                snapshot.clone(),
            )
        {
            self.apply_reader_transcript_payload(payload, cursor).await;
        }
        if let Some(delta) = response.get("delta").filter(|v| v.is_object())
            && let Some((payload, cursor)) =
                super::parse_shared_transcript_payload("shared_delta", None, None, delta.clone())
        {
            self.apply_reader_transcript_payload(payload, cursor).await;
        }
        if let Some(intent) = response.get("delivery_intent").filter(|v| v.is_object()) {
            self.on_reader_frame(json!({
                "type": "shared_delivery_intent",
                "intent": intent,
            }))
            .await;
        }
        if let Some(native_control) = response
            .get("native_command_control")
            .filter(|v| v.is_object())
        {
            self.on_reader_frame(json!({
                "type": "shared_native_command_intent",
                "native_control": native_control,
            }))
            .await;
        }
    }

    async fn apply_reader_transcript_payload(
        self: &Arc<Self>,
        payload: super::SharedTranscriptPayload,
        cursor: Option<(u64, u64)>,
    ) {
        let is_delta = matches!(payload, super::SharedTranscriptPayload::AppendDelta { .. });
        let apply_result = {
            let mut reader = lock(&self.reader_frame);
            let mut baseline = lock(&self.transcript_baseline);
            match super::apply_shared_transcript_payload(
                &mut reader,
                &mut baseline,
                payload,
                cursor,
            ) {
                Ok(()) => {
                    if let Some(snapshot) = reader.as_ref() {
                        self.remember_reader_state(snapshot);
                    }
                    let committed = baseline
                        .initialized
                        .then_some((baseline.offset, baseline.inode));
                    Ok(committed)
                }
                Err(mismatch) => Err(mismatch),
            }
        };
        match apply_result {
            Ok(committed) => {
                if !is_delta {
                    self.delta_resync_inflight.store(false, Ordering::Release);
                    self.snapshot_oversized_degraded
                        .store(false, Ordering::Release);
                }
                self.reader_rev.fetch_add(1, Ordering::AcqRel);
                self.dirty.notify_one();
                if let Some((offset, inode)) = committed {
                    let sidecar_handle = {
                        let guard = self.reader.lock().await;
                        match guard.as_ref().map(|conn| &conn.handle) {
                            Some(ReaderHandle::Sidecar { handle }) => Some(Arc::clone(handle)),
                            _ => None,
                        }
                    };
                    if let Some(handle) = sidecar_handle {
                        handle.update_committed_progress(offset, inode);
                    }
                }
            }
            Err(mismatch) => {
                diagnose(
                    "delta_mismatch_resync",
                    &self.spec.native_id,
                    json!({"reason": format!("{mismatch:?}")}),
                );
                self.trigger_full_snapshot_resync();
            }
        }
    }

    fn trigger_full_snapshot_resync(self: &Arc<Self>) {
        if self.closed.load(Ordering::Acquire)
            || self.snapshot_oversized_degraded.load(Ordering::Acquire)
            || self.delta_resync_inflight.swap(true, Ordering::AcqRel)
        {
            return;
        }
        let inner = self.clone();
        tokio::spawn(async move {
            let _ = inner
                .reader_control(json!({"subtype": "shared_sync", "full_snapshot": true}))
                .await;
            inner.delta_resync_inflight.store(false, Ordering::Release);
            inner.emit_if_changed();
        });
    }

    fn handle_oversized_frame_degradation(&self, payload: Value) {
        // OPT-046（MUST-1）：单会话快照超 32 MiB 上限时锁存单会话降级屏障并记诊断，
        // 绝不触发重连或循环全量重同步风暴。
        self.snapshot_oversized_degraded
            .store(true, Ordering::Release);
        diagnose("sidecar_frame_too_large", &self.spec.native_id, payload);
    }

    async fn on_sidecar_push(self: &Arc<Self>, push: crate::wsl_sidecar::SidecarPushFrame) {
        let event_type = push.event_type.as_str();
        if event_type == "shared_frame_too_large" {
            self.handle_oversized_frame_degradation(push.payload);
            return;
        }
        if matches!(event_type, "shared_snapshot" | "shared_delta") {
            let payload_len = serde_json::to_vec(&push.payload).map_or(0, |v| v.len());
            if event_type == "shared_snapshot" {
                self.reader_bytes.store(payload_len, Ordering::Release);
            } else {
                self.reader_bytes.fetch_add(payload_len, Ordering::AcqRel);
            }
            if let Some((parsed, cursor)) = super::parse_shared_transcript_payload(
                event_type,
                push.offset,
                push.inode,
                push.payload,
            ) {
                self.apply_reader_transcript_payload(parsed, cursor).await;
            }
            return;
        }
        let mut frame = push.payload;
        if let Some(obj) = frame.as_object_mut() {
            obj.entry("type".to_owned())
                .or_insert_with(|| json!(push.event_type));
        }
        self.on_reader_frame(frame).await;
    }

    async fn on_reader_frame(self: &Arc<Self>, frame: Value) {
        match frame["type"].as_str() {
            Some("control_response") => {
                let response = &frame["response"];
                let Some(id) = response["request_id"].as_str() else {
                    return;
                };
                if let Some(sender) = lock(&self.reader_pending).remove(id) {
                    let result = if response["subtype"] == "success" {
                        Ok(response["response"].clone())
                    } else {
                        Err(ReaderFailure {
                            code: response["code"].as_str().unwrap_or("").to_owned(),
                            message: response["error"].as_str().unwrap_or("读取失败").to_owned(),
                            not_sent: response["not_sent"].as_bool().unwrap_or(true),
                        })
                    };
                    let _ = sender.send(result);
                }
            }
            Some("shared_frame_too_large") => {
                self.handle_oversized_frame_degradation(frame);
            }
            Some("shared_snapshot") => {
                if let Some((payload, cursor)) =
                    super::parse_shared_transcript_payload("shared_snapshot", None, None, frame)
                {
                    self.apply_reader_transcript_payload(payload, cursor).await;
                }
            }
            Some("shared_delta") => {
                if let Some((payload, cursor)) =
                    super::parse_shared_transcript_payload("shared_delta", None, None, frame)
                {
                    self.apply_reader_transcript_payload(payload, cursor).await;
                }
            }
            Some("shared_compaction_started") if frame["native_id"] == self.spec.native_id => {
                let mut reader = lock(&self.reader_frame);
                if let Some(cached) = reader.as_mut()
                    && super::super::native_controls::accept_live_start(
                        &mut cached["native_control"],
                        &frame["event"],
                    )
                {
                    lock(&self.initialize_request)["native_control"] =
                        cached["native_control"].clone();
                    self.reader_rev.fetch_add(1, Ordering::AcqRel);
                    // 在读取器发送全历史前，先透传已定位的原生开始；不在这里触发历史合成。
                    let _ = self.out.send(frame);
                }
            }
            // 派发意图与命令意图必须在对应写入之前到达上层，用于重启后核对而不是盲目重发。
            Some("shared_delivery_intent") => {
                let uuid =
                    elves_protocol_types::LocalIntentRef::new(&frame["intent"]).native_uuid();
                let mut duplicate = false;
                if let Some(pending) = lock(&self.initialize_request)
                    .get_mut("pending")
                    .and_then(Value::as_array_mut)
                {
                    if let Some(uid) = uuid
                        && !uid.is_empty()
                        && pending.iter().any(|item| {
                            elves_protocol_types::LocalIntentRef::new(item).native_uuid()
                                == Some(uid)
                        })
                    {
                        duplicate = true;
                    } else {
                        pending.push(frame["intent"].clone());
                    }
                }
                if !duplicate {
                    let _ = self.out.send(frame);
                }
            }
            Some("shared_native_command_intent") => {
                self.remember_reader_state(&frame);
                let mut reader = lock(&self.reader_frame);
                if let Some(cached) = reader.as_mut() {
                    cached["native_control"] = frame["native_control"].clone();
                    self.reader_rev.fetch_add(1, Ordering::AcqRel);
                }
                let _ = self.out.send(frame);
            }
            _ => {}
        }
    }

    /// 记下读取器最新的网页消息身份、待确认记录和原生命令状态：重新启动读取器时按它恢复，
    /// 不能退回建立连接时的旧值，否则其间发出的消息无法再按原生记录核对。
    fn remember_reader_state(&self, frame: &Value) {
        let mut request = lock(&self.initialize_request);
        if !request.is_object() {
            return;
        }
        for key in ["clients", "pending", "native_control"] {
            if !frame[key].is_null() {
                request[key] = frame[key].clone();
            }
        }
    }

    async fn on_reader_exit(self: &Arc<Self>, generation: u64) {
        // 清理期间一直持有读取器锁：新的读取器装不上来，不会把它的请求一起按“已退出”结束。
        let mut reader = self.reader.lock().await;
        if reader
            .as_ref()
            .is_some_and(|current| current.generation != generation)
        {
            return;
        }
        let exited = reader.take().is_some();
        for (_, sender) in lock(&self.reader_pending).drain() {
            let _ = sender.send(Err(ReaderFailure::local("Claude 历史读取器已退出", false)));
        }
        self.reader_finished_gen
            .fetch_max(generation, Ordering::AcqRel);
        self.reader_exited.notify_waiters();
        // 上层释放会话时的正常收尾不记录。
        if exited && !self.closed.load(Ordering::Acquire) {
            diagnose("reader_exited", &self.spec.native_id, json!({}));
        }
    }

    // ------------------------------------------------------------ 具体操作

    async fn send(self: &Arc<Self>, request: &Value) -> Reply {
        let client_id = request["client_id"].as_str().unwrap_or("").to_owned();
        let content = request["content"].clone();
        if client_id.is_empty() || !content.is_array() {
            return Err(PeerError::new("EINVAL", "Claude 消息格式无效", true));
        }
        // 自动续发必须以实时状态为准：CLI 仍在执行或等待交互时继续等，不把下一条塞进原生队列。
        if request["idle_only"] == true && self.state(|state| state.busy()) {
            self.sync().await?;
            return Ok(json!({"deferred":true,"accepted":false}));
        }
        // OPT-003：实时核对压缩与审批/问答阻塞态，消除 saved 快照与异步准备窗口期内的竞态越权引导；
        // 执行中直发引导（fallback_on_restricted=true）返回 deferred=true 静默降级入队，手动引导返回专属错误码 ESTEER_RESTRICTED。
        if request["steer"] == true && self.state(|state| state.steer_restricted()) {
            self.sync().await?;
            if request["fallback_on_restricted"] == true {
                return Ok(json!({"deferred":true,"accepted":false}));
            }
            return Err(PeerError::new(
                "ESTEER_RESTRICTED",
                "当前正在压缩或存在待处理审批与问答，不能引导消息",
                true,
            ));
        }
        self.ensure_cli(false).await?;
        let uuid = uuid::Uuid::new_v4().to_string();
        let prepared = self
            .reader_control(json!({"subtype":"sdk_prepare","uuid":uuid,"client_id":client_id,"content":content}))
            .await
            .map_err(reader_error)?;
        let blocks = message_blocks(
            prepared["text"].as_str().unwrap_or(""),
            request["prompt_start"].as_u64(),
        );
        self.state(|state| state.record_sent(&uuid));
        let mut frame = json!({"type":"user","uuid":uuid,"parent_tool_use_id":null,
            "message":{"role":"user","content":blocks}});
        if request["steer"] == true {
            // “引导”：当前工具调用完成后吸收这条消息；本轮已结束则作为下一轮。
            frame["priority"] = json!("next");
        }
        let sent_at_ms = elves_core::now_ms();
        match self.deliver(&uuid, &frame).await {
            Ok(()) => {
                lock(&self.launch).resumed = true;
                let _ = self
                    .reader_control(json!({"subtype":"sdk_delivered","uuid":uuid}))
                    .await;
                self.emit_now();
                Ok(json!({
                    "nativeId": self.spec.native_id,
                    "jobId": "",
                    "accepted": true,
                    "nativeUuid": uuid,
                    "sentAtMs": sent_at_ms,
                }))
            }
            Err(failure) => {
                if failure.not_sent {
                    self.state(|state| state.forget_sent(&uuid));
                    let _ = self
                        .reader_control(json!({"subtype":"sdk_abandon","uuid":uuid}))
                        .await;
                    self.emit_now();
                }
                Err(failure)
            }
        }
    }

    /// 写入一条用户消息并等待 CLI 的 queued 回执。写入失败且明确未发出才算未投递；
    /// 已写入但没有回执只能算结果未知，保留意图供核对，绝不自动重发。
    async fn deliver(&self, uuid: &str, frame: &Value) -> Result<(), PeerError> {
        // 写入用户消息就不再是单纯的预热：恢复正常的空闲回收时间。
        self.warm_only.store(false, Ordering::Release);
        let (sender, receiver) = oneshot::channel();
        lock(&self.acks).insert(uuid.to_owned(), sender);
        if let Err(failure) = self.send_cli(frame).await {
            lock(&self.acks).remove(uuid);
            return Err(failure);
        }
        match tokio::time::timeout(ACK_TIMEOUT, receiver).await {
            Ok(Ok(())) => Ok(()),
            _ => {
                lock(&self.acks).remove(uuid);
                if self
                    .state(|state| state.sent_phase(uuid))
                    .is_some_and(|phase| phase >= Phase::Queued)
                {
                    return Ok(());
                }
                diagnose("ack_timeout", &self.spec.native_id, json!({"uuid":uuid}));
                Err(PeerError::plain(
                    "Claude 未确认收到消息，结果待核对，未自动重发",
                    false,
                ))
            }
        }
    }

    async fn native_command(self: &Arc<Self>, request: &Value) -> Reply {
        let name = request["name"].as_str().unwrap_or("").to_owned();
        let argument = request["argument"].as_str().unwrap_or("").trim().to_owned();
        // 命令状态由读取器按原有规则登记（与原生记录里的证据对应）；先登记，写入失败再回填结果。
        let mut registered = self
            .reader_control(
                json!({"subtype":"sdk_command","id":request["id"],"name":name,
                "argument":argument,"expectedGoal":request["expectedGoal"],
                "compactionModel":request["compactionModel"],"compactionModelSource":request["compactionModelSource"]}),
            )
            .await
            .map_err(reader_error)?;
        if let Err(failure) = self.ensure_cli(false).await {
            let _ = self
                .reader_control(
                    json!({"subtype":"sdk_command_result","id":request["id"],"state":"failed"}),
                )
                .await;
            return Err(failure);
        }
        let uuid = uuid::Uuid::new_v4().to_string();
        let text = if argument.is_empty() {
            format!("/{name}")
        } else {
            format!("/{name} {argument}")
        };
        self.state(|state| state.record_sent(&uuid));
        let frame = json!({"type":"user","uuid":uuid,"parent_tool_use_id":null,
            "message":{"role":"user","content":[{"type":"text","text":text}]}});
        if let Err(failure) = self.deliver(&uuid, &frame).await {
            if failure.not_sent {
                self.state(|state| state.forget_sent(&uuid));
            }
            let _ = self
                .reader_control(json!({"subtype":"sdk_command_result","id":request["id"],
                    "state":if failure.not_sent {"failed"} else {"unknown"}}))
                .await;
            return Err(failure);
        }
        lock(&self.launch).resumed = true;
        // 压缩意图已先交给上层，不用为“已受理”再排入一份旧历史；开始、终态由读取器照常通知。
        if name != "compact" {
            self.emit_now();
        }
        registered["accepted"] = json!(true);
        registered["nativeId"] = json!(self.spec.native_id);
        registered["jobId"] = json!("");
        Ok(registered)
    }

    fn emit_edit_progress(&self, stage: &str) {
        let _ = self
            .out
            .send(json!({"type":"shared_edit_progress","stage":stage}));
    }

    /// 编辑历史消息：回退到目标消息之前，再把修改后的内容作为新消息发送。
    ///
    /// 用户要求（2026-12-03）优化响应速度：
    /// - 仅在完全空闲且无后台任务时允许；仍使用原生 `rewind_conversation` 结构化接口，不模拟 `/rewind` 菜单按键；
    /// - 热会话（已有存活 CLI 且宿主上报了受控 PID）不再停机/启短命进程/重启，而是经读取器持有跨进程编辑锁并核验无外部进程占用后，
    ///   直接在存活 CLI 上发送 `rewind_conversation`（真实 CLI 实测回执 ~0.01s）再按需增量更新模型/思考深度并发送；
    /// - 冷会话（CLI 未运行）先加锁核验无外部占用，再只启动 1 次正式 CLI 原地回退并发送，省去短命回退进程的二次冷启；
    /// - 宿主未上报 PID 时自动回退到原有的停机交接路径，并匹配 120s 独立读取器超时；失败仍严格区分“未修改”和“结果未知”。
    async fn edit_message(self: &Arc<Self>, request: &Value) -> Reply {
        let client_id = request["client_id"].as_str().unwrap_or("").to_owned();
        if client_id.is_empty() {
            return Err(PeerError::new("EINVAL", "Claude 消息格式无效", true));
        }
        let prepared = self
            .reader_control(
                json!({"subtype":"sdk_edit_prepare","native_user_id":request["native_user_id"],
                "history_head":request["history_head"],"prompt":request["prompt"]}),
            )
            .await
            .map_err(reader_error)?;
        let (busy, background) = self.state(|state| (state.busy(), state.has_background_tasks()));
        if busy {
            return Err(PeerError::new(
                "EBUSY",
                "请等待 Claude 结束当前执行后再编辑历史消息",
                true,
            ));
        }
        if background {
            return Err(PeerError::new(
                "EBUSY",
                "Claude 仍有后台任务在运行；编辑会停止会话并结束这些任务，请等任务结束后再编辑",
                true,
            ));
        }

        let was_alive = self.alive();
        let own_pid = *lock(&self.cli_pid);
        let used_in_place = if was_alive && own_pid.is_none() {
            // 防御性兼容：若宿主未提供受控 PID，无法在持有者列表里安全豁免自身，沿用原停机交接路径并放宽读取器超时。
            self.emit_edit_progress("rewinding");
            self.stop_cli().await;
            if self.alive() {
                return Err(PeerError::new(
                    "ESESSION",
                    "未能让 Claude 退出，未修改历史",
                    true,
                ));
            }
            self.reader_control_with_timeout(
                json!({"subtype":"sdk_rewind","target":prepared["target"],
                    "last_seen":prepared["last_seen"],"cwd":prepared["cwd"],"history_head":request["history_head"]}),
                READER_REWIND_TIMEOUT,
            )
            .await
            .map_err(reader_error)?;
            false
        } else {
            let allowed_pid = if was_alive {
                json!(own_pid)
            } else {
                Value::Null
            };
            self.reader_control(json!({
                "subtype": "sdk_edit_lock_acquire",
                "allowed_pid": allowed_pid,
                "history_head": request["history_head"]
            }))
            .await
            .map_err(reader_error)?;

            if !was_alive {
                self.emit_edit_progress("reconnecting");
                // 冷会话先跳过旧 selection 恢复，待 rewind_conversation 确认后再一次性下发本次编辑目标设置；
                // 若回退被拒，则在释放锁后补齐旧 selection 保持新空闲 CLI 状态一致。
                if let Err(failure) = self.ensure_cli_with_selection(false, false).await {
                    let _ = self
                        .reader_control(json!({"subtype":"sdk_edit_lock_release","rewound":false}))
                        .await;
                    return Err(failure);
                }
            }
            self.emit_edit_progress("rewinding");
            let rewind_outcome = self
                .cli_control_detailed(
                    "rewind_conversation",
                    json!({
                        "target_message_uuid": prepared["target"],
                        "last_seen_user_message_uuid": prepared["last_seen"],
                    }),
                    CLI_CONTROL_TIMEOUT,
                )
                .await;
            match rewind_outcome {
                Ok(value) if value["rewound"] == true => {
                    // 跳过发送前的冗余全量历史快照推送，减少大会话序列化开销并避免前端提前卸载编辑框；
                    // 若后续设置模型或发送失败，在失败分支显式调用 self.sync() 补发权威回退快照。
                    let _ = self
                        .reader_control(json!({
                            "subtype": "sdk_edit_lock_release",
                            "rewound": true,
                            "target": prepared["target"],
                            "emit_snapshot": false,
                        }))
                        .await;
                }
                Ok(value) => {
                    let _ = self
                        .reader_control(json!({"subtype":"sdk_edit_lock_release","rewound":false}))
                        .await;
                    if !was_alive {
                        self.reapply_selection().await;
                    }
                    return Err(rewind_refusal_error(value["reason"].as_str()));
                }
                Err(CliControlError::NotSent(message)) => {
                    let _ = self
                        .reader_control(json!({"subtype":"sdk_edit_lock_release","rewound":false}))
                        .await;
                    if !was_alive && self.alive() {
                        self.reapply_selection().await;
                    }
                    return Err(PeerError::plain(message, true));
                }
                Err(CliControlError::Refused(message)) => {
                    let _ = self
                        .reader_control(json!({"subtype":"sdk_edit_lock_release","rewound":false}))
                        .await;
                    if !was_alive {
                        self.reapply_selection().await;
                    }
                    return Err(PeerError::new(
                        "EUNSUPPORTED",
                        format!("当前原版 Claude 未接受结构化回退（{message}），未修改历史"),
                        true,
                    ));
                }
                Err(CliControlError::Unknown(_)) => {
                    let _ = self
                        .reader_control(json!({"subtype":"sdk_edit_lock_release","rewound":false}))
                        .await;
                    return Err(PeerError::plain(
                        "原生回退结果未知，修改后的消息未发送，请刷新核对历史",
                        false,
                    ));
                }
            }
            true
        };

        // 回退已被原生确认：此后的失败都是“历史已回退，修改后的消息未发送”。
        {
            let mut selection = lock(&self.selection);
            if let Some(model) = request["model"].as_str() {
                selection.0 = model.to_owned();
            }
            if let Some(effort) = request["effort"].as_str() {
                selection.1 = effort.to_owned();
            }
        }
        if used_in_place && let Err(err) = self.apply_edit_selection(request, !was_alive).await {
            let _ = self.sync().await;
            return Err(PeerError::new(
                "ESESSION",
                format!(
                    "历史已回退，但应用模型或思考深度失败（{err}）；修改后的消息未发送，可直接重新发送"
                ),
                true,
            ));
        }
        self.emit_edit_progress("sending");
        let send = json!({"subtype":"shared_send","client_id":client_id,"content":prepared["content"],
            "prompt_start":request["prompt_start"],"steer":false,"idle_only":false});
        match self.send(&send).await {
            Ok(mut result) => {
                result["reverted"] = json!(true);
                Ok(result)
            }
            Err(failure) if failure.not_sent => {
                if used_in_place {
                    let _ = self.sync().await;
                }
                Err(PeerError::new(
                    "ESESSION",
                    "历史已回退，但原生会话未能重新启动；修改后的消息未发送，可直接重新发送",
                    true,
                ))
            }
            Err(failure) => {
                if used_in_place {
                    let _ = self.sync().await;
                }
                Err(failure)
            }
        }
    }

    async fn answer(self: &Arc<Self>, request: &Value) -> Reply {
        let response = &request["response"];
        let Some(id) = response["request_id"].as_str() else {
            return Err(PeerError::new("EINVAL", "缺少原生请求标识", true));
        };
        let reply = self
            .state(|state| state.answer(id, &response["response"]))
            .map_err(|failure| match failure {
                AnswerError::Gone => PeerError::new("ESTALE", "该原生请求已经结束", true),
                AnswerError::Invalid(message) => PeerError::new("EINVAL", message, true),
            })?;
        let frame = json!({"type":"control_response","response":{"subtype":"success",
            "request_id":id,"response":reply}});
        self.send_cli(&frame).await?;
        let seen = self.state(|state| state.answered(id, elves_core::now_ms()));
        self.apply(seen).await;
        self.emit_now();
        Ok(json!({"nativeSettings":self.settings_projection()}))
    }

    /// 阶段 0.6（0.6-2）与阶段 0.6 返工（T1）：停止前撤回尚未被 Claude CLI 消费的异步引导消息。
    /// 已在真实 CLI 2.1.337 验证：未读撤回返回 `{"cancelled": true}` 并伴随 `command_lifecycle/cancelled`，
    /// 已消费返回 `{"cancelled": false}`，撤回后发 `interrupt` CLI 保持存活且未读引导不再执行。
    /// T1 约束：未接上宿主时绝不直接回报 `cliExited: true`，而是先经 `attach_only` 探测宿主——
    /// 接回则真实撤回，仅收到 `host_exit` 才回报 `cliExited: true`，其余一律回报 `cliState: "unknown"`。
    async fn cancel_async_message(self: &Arc<Self>, request: &Value) -> Reply {
        let message_uuid = request["message_uuid"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| PeerError::new("EINVAL", "缺少待撤回的消息编号", true))?;
        if !self.alive() {
            match self.ensure_cli_attach_only().await {
                CliAttachOutcome::Alive => {}
                CliAttachOutcome::Exited => {
                    return Ok(json!({
                        "cancelled": false,
                        "cliExited": true,
                        "cliState": CliAttachOutcome::Exited.as_str(),
                        "message_uuid": message_uuid,
                    }));
                }
                CliAttachOutcome::Unknown => {
                    return Ok(json!({
                        "cancelled": false,
                        "cliExited": false,
                        "cliState": CliAttachOutcome::Unknown.as_str(),
                        "unknown": true,
                        "error": "尚未确认 Claude 宿主状态",
                        "message_uuid": message_uuid,
                    }));
                }
            }
        }
        match self
            .cli_control_detailed(
                "cancel_async_message",
                json!({"message_uuid": message_uuid}),
                CANCEL_ASYNC_TIMEOUT,
            )
            .await
        {
            Ok(val) => {
                let cancelled = val["cancelled"] == true;
                if cancelled {
                    self.state(|state| state.mark_cancelled(message_uuid));
                    self.bump();
                }
                Ok(json!({
                    "cancelled": cancelled,
                    "cliExited": false,
                    "cliState": CliAttachOutcome::Alive.as_str(),
                    "message_uuid": message_uuid,
                }))
            }
            Err(CliControlError::Refused(msg)) => {
                let liveness = self.current_cli_liveness();
                Ok(json!({
                    "cancelled": false,
                    "cliExited": liveness == CliAttachOutcome::Exited,
                    "cliState": liveness.as_str(),
                    "refused": true,
                    "error": msg,
                    "message_uuid": message_uuid,
                }))
            }
            Err(CliControlError::NotSent(msg) | CliControlError::Unknown(msg)) => {
                let liveness = self.current_cli_liveness();
                Ok(json!({
                    "cancelled": false,
                    "cliExited": liveness == CliAttachOutcome::Exited,
                    "cliState": liveness.as_str(),
                    "unknown": true,
                    "error": msg,
                    "message_uuid": message_uuid,
                }))
            }
        }
    }

    /// 确认某条待生效引导未生效并退回排队区后，通知读取器清理其旧 `pending` 意图。
    async fn abandon_pending(self: &Arc<Self>, request: &Value) -> Reply {
        let uuid = request["uuid"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| PeerError::new("EINVAL", "缺少待清理的消息编号", true))?;
        self.state(|state| state.forget_sent(uuid));
        let _ = self
            .reader_control(json!({"subtype": "sdk_abandon", "uuid": uuid}))
            .await;
        self.emit_if_changed();
        Ok(json!({"abandoned": true, "uuid": uuid}))
    }

    /// 停止当前执行。用户要求停止必须有确定的结果：不能再像 2026-11-25 那样等满 60 秒、
    /// 最后留下“送达状态未知”（那次 CLI 已在原生记录里写下中断标记，控制请求却一直没有回执）。
    ///
    /// 阶段 0.6 返工（T1）：未接上宿主时绝不能直接当作停止成功——必须先经 `attach_only` 接回宿主：
    /// 接回则发出 `interrupt`；宿主明确回 `host_exit` 说明 CLI 确实不在；接不上则返回错误而非假成功。
    ///
    /// 发出 `interrupt` 后，CLI 回执、或会话转为空闲（CLI 自己报告，或进程已退出）任一出现就算停止成功；
    /// 等满 `INTERRUPT_WAIT` 仍两者皆无，说明 CLI 没有响应，强制结束会话进程（下次发送会用 --resume 接上）。
    async fn interrupt(self: &Arc<Self>) -> Reply {
        if !self.alive() {
            match self.ensure_cli_attach_only().await {
                CliAttachOutcome::Alive => {}
                CliAttachOutcome::Exited => {
                    return Ok(json!({
                        "nativeSettings": self.settings_projection(),
                        "cliState": CliAttachOutcome::Exited.as_str(),
                    }));
                }
                CliAttachOutcome::Unknown => {
                    return Err(PeerError::new(
                        "ESESSION",
                        "尚未接上 Claude 宿主，无法确认停止是否生效",
                        false,
                    ));
                }
            }
        }
        if self.state(|state| state.compacting()) {
            // 压缩被中断：读取器据此在压缩结束时记为“已停止”而不是“待核对”。
            let _ = self
                .reader_request(json!({"subtype":"sdk_signal","stopping":true}))
                .await;
        }
        // 阶段 0.6 返工（T7）：发出 `interrupt` 前记下当前正在执行的用户消息 UUID；
        // 属于这些消息的错误 `result` 按中断处理、不生成 `sdk_turn_error`。若写入明确未送达则回滚。
        let fallback_user = lock(&self.emitted_reader_users)
            .last()
            .map(|(uuid, _)| uuid.clone());
        let interrupt_mark =
            self.state(|state| state.mark_interrupt_requested(fallback_user.as_deref()));
        // 写入失败说明停止请求明确没有送达，原样报告；已写入才进入下面的等待。
        let (id, receiver) = match self.begin_cli_control("interrupt", json!({})).await {
            Ok(pair) => pair,
            Err(failure) => {
                if failure.not_sent {
                    self.state(|state| state.unmark_interrupt_requested(&interrupt_mark));
                }
                return Err(failure);
            }
        };
        let outcome = tokio::select! {
            response = receiver => Some(response),
            () = self.wait_idle() => None,
            () = tokio::time::sleep(INTERRUPT_WAIT) => {
                // 等待的最后一刻再看一眼，避免回执与超时恰好同时到达时误杀。
                if self.state(|state| state.busy()) {
                    Some(Ok(Err(CliControlFailure::Disconnected("Claude 没有响应停止请求".to_owned()))))
                } else {
                    None
                }
            }
        };
        lock(&self.cli_pending).remove(&id);
        let settled = match outcome {
            None | Some(Ok(Ok(_))) => true,
            // 连接关闭：进程已经退出，执行随之结束。
            Some(Err(_)) => !self.alive() || !self.state(|state| state.busy()),
            // CLI 明确拒绝，或等满仍没有回执：都不能让用户一直等下去。
            Some(Ok(Err(_))) => !self.state(|state| state.busy()),
        };
        if settled {
            return Ok(json!({"nativeSettings":self.settings_projection()}));
        }
        diagnose("interrupt_unresponsive", &self.spec.native_id, json!({}));
        self.kill_cli().await;
        if self.alive() {
            return Err(PeerError::new(
                "ESESSION",
                "Claude 没有响应停止请求，强制结束进程也未成功，请稍后重试",
                false,
            ));
        }
        Ok(json!({"nativeSettings":self.settings_projection(),"forced":true}))
    }

    async fn set_model(self: &Arc<Self>, request: &Value) -> Reply {
        let model = request["model"].as_str().unwrap_or("");
        lock(&self.selection).0 = model.to_owned();
        if self.alive() {
            let fields = if model.is_empty() {
                json!({})
            } else {
                json!({"model":model})
            };
            let response = self
                .cli_control("set_model", fields, CLI_CONTROL_TIMEOUT)
                .await
                .map_err(|message| PeerError::plain(message, false))?;
            if let Some(actual) = response["model"].as_str() {
                self.state(|state| state.actual.model = actual.to_owned());
                self.bump();
            }
        } else if !model.is_empty() {
            // CLI 尚未启动：下次启动后按这个值设置，当前只更新展示。
            self.state(|state| state.actual.model = model.to_owned());
            self.bump();
        }
        Ok(json!({"nativeSettings":self.settings_projection()}))
    }

    async fn apply_flag_settings(self: &Arc<Self>, request: &Value) -> Reply {
        let effort = request["settings"]["effortLevel"].as_str().unwrap_or("");
        lock(&self.selection).1 = effort.to_owned();
        if self.alive() {
            self.cli_control(
                "apply_flag_settings",
                json!({"settings":request["settings"]}),
                CLI_CONTROL_TIMEOUT,
            )
            .await
            .map_err(|message| PeerError::plain(message, false))?;
        }
        self.state(|state| state.actual.effort = effort.to_owned());
        self.bump();
        Ok(json!({"nativeSettings":self.settings_projection()}))
    }

    async fn set_permission_mode(self: &Arc<Self>, request: &Value) -> Reply {
        let requested = request["mode"].as_str().unwrap_or("").to_owned();
        if requested.is_empty() {
            return Err(PeerError::new("EINVAL", "Claude 权限模式无效", true));
        }
        let mode = if requested == "configured" {
            // “沿用实例配置”：由读取器按实例的 settings.json 解析出实际模式名。
            let resolved = self
                .reader_control(json!({"subtype":"sdk_configured_mode"}))
                .await
                .map_err(reader_error)?;
            resolved["mode"]
                .as_str()
                .map(normalize_mode)
                .unwrap_or_else(|| "default".to_owned())
        } else {
            normalize_mode(&requested)
        };
        if !self.alive() || self.state(|state| state.actual.permission_mode == mode) {
            // CLI 尚未启动（下次启动带参数），或新建 eager_cli 已按相同 --permission-mode 启动：直接确认生效，免除冗余控制往返与 bypassPermissions 假重启。
            return self.apply_permission_mode(&requested, &mode, &mode);
        }
        match self
            .cli_control(
                "set_permission_mode",
                json!({"mode":mode}),
                CLI_CONTROL_TIMEOUT,
            )
            .await
        {
            Ok(response) => {
                let actual = response["mode"].as_str().unwrap_or(&mode);
                self.apply_permission_mode(&requested, &mode, actual)
            }
            Err(_) if mode == "bypassPermissions" => {
                // 完全访问需要启动时带 --allow-dangerously-skip-permissions，运行中的 CLI 无法升级：
                // 登记为待生效，空闲时重启同一会话后应用；执行中的任务不受影响。
                lock(&self.launch).permission_mode = Some(mode.clone());
                lock(&self.changes)["permissionMode"] = Self::permission_change_record(
                    &requested,
                    "pending",
                    None,
                    Some("完全访问需要在空闲时重新启动 Claude 后生效"),
                );
                self.bump();
                self.schedule_pending_permission();
                Ok(json!({"permissionPending":true,"nativeSettings":self.settings_projection()}))
            }
            Err(message) => Err(PeerError::plain(message, false)),
        }
    }

    fn permission_change_record(
        requested: &str,
        state: &str,
        actual: Option<&str>,
        reason: Option<&str>,
    ) -> Value {
        let mut change = json!({"id":uuid::Uuid::new_v4().to_string(),"requested":requested,
            "issuedAt":elves_core::now_ms(),"state":state});
        if let Some(actual) = actual {
            change["actual"] = json!(actual);
        }
        if let Some(reason) = reason {
            change["reason"] = json!(reason);
        }
        change
    }

    fn apply_permission_mode(
        &self,
        requested: &str,
        launch_mode: &str,
        actual_mode: &str,
    ) -> Reply {
        lock(&self.launch).permission_mode = Some(launch_mode.to_owned());
        self.state(|state| state.actual.permission_mode = actual_mode.to_owned());
        lock(&self.changes)["permissionMode"] =
            Self::permission_change_record(requested, "applied", Some(actual_mode), None);
        self.bump();
        Ok(json!({"permissionPending":false,"nativeSettings":self.settings_projection()}))
    }

    /// CLI 已确认不存活（退出、重启失败）或重启完成后，将待生效权限变更转正为已应用；
    /// 下次冷启本就会携带 `self.launch.permission_mode` 参数，避免快照永久滞留 `pending`。
    fn settle_pending_permission_when_cli_inactive(&self) -> bool {
        let launch_mode = lock(&self.launch)
            .permission_mode
            .as_deref()
            .map(str::trim)
            .filter(|mode| !mode.is_empty())
            .map(str::to_owned);
        let Some(launch_mode) = launch_mode else {
            return false;
        };
        let settled = {
            let mut changes = lock(&self.changes);
            if changes["permissionMode"]["state"] == "pending" {
                changes["permissionMode"]["state"] = json!("applied");
                changes["permissionMode"]["actual"] = json!(launch_mode);
                if let Some(change) = changes["permissionMode"].as_object_mut() {
                    change.remove("reason");
                }
                true
            } else {
                false
            }
        };
        if settled {
            self.state(|state| state.actual.permission_mode = launch_mode);
        }
        settled
    }

    /// 待生效的完全访问权限：会话空闲时重启 CLI 以带上启动参数。重启要等旧进程退出，
    /// 不能在 CLI 读取任务里同步等待，所以另起任务并保证同一时间只有一次。
    fn schedule_pending_permission(self: &Arc<Self>) {
        let pending = lock(&self.changes)["permissionMode"]["state"] == "pending";
        if !pending || !self.alive() || self.restarting.swap(true, Ordering::AcqRel) {
            return;
        }
        let inner = self.clone();
        tokio::spawn(async move {
            inner.restart_for_permission().await;
            inner.restarting.store(false, Ordering::Release);
            // 兜底窗口：若在 `restarting` 持标期间 CLI 已退出并跳过结算，释放标记后补做一次离线转正。
            if !inner.alive() && inner.settle_pending_permission_when_cli_inactive() {
                inner.bump();
            }
        });
    }

    async fn restart_for_permission(self: &Arc<Self>) {
        let quiet = self.state(|state| !state.busy() && !state.has_background_tasks())
            && lock(&self.acks).is_empty();
        if !quiet {
            return;
        }
        self.stop_cli().await;
        if self.ensure_cli(false).await.is_err() {
            // 旧 CLI 已退出但重建新 CLI 失败时，确认 CLI 不存活即刻转正，下次发送冷启将携带新权限参数。
            if !self.alive() && self.settle_pending_permission_when_cli_inactive() {
                self.bump();
            }
            return;
        }
        if self.settle_pending_permission_when_cli_inactive() {
            self.bump();
        }
    }

    async fn shutdown(self: &Arc<Self>, request: &Value) -> Reply {
        let allow_stale_background = request["allowStaleBackground"] == true;
        let (alive, busy, background) =
            self.state(|state| (state.alive(), state.busy(), state.has_background_tasks()));
        if !alive {
            return Ok(json!({"stopped":true}));
        }
        if busy {
            return Ok(json!({"stopped":false,"reason":"active"}));
        }
        // OPT-046（1-b3）：仅普通关停或 4h 保护窗内保护后台任务；当 Virtual Actor 已确认后台任务僵死 >= 4h
        // 并显式传 allowStaleBackground=true 时放行关闭，避免僵死后台任务永久钉死 SdkPeer/SdkReader。
        if background && !allow_stale_background {
            return Ok(json!({"stopped":false,"reason":"background_work"}));
        }
        self.stop_cli().await;
        Ok(if self.alive() {
            json!({"stopped":false,"reason":"state_changed"})
        } else {
            json!({"stopped":true})
        })
    }
}

/// 引用和提问分成两段发给 CLI。CLI 只解析最后一段文字，合在一段时，引用里的 `@文件`、`@agent-名称`、`ultrathink`
/// 会被当成用户写的。读取端用一个换行拼接各段，拼回来必须和 `text` 一字不差，否则历史里认不出引用，所以中间的空行归到提问那段。
fn message_blocks(text: &str, prompt_start: Option<u64>) -> Value {
    let quotes = prompt_start
        .and_then(|start| text.get(..usize::try_from(start).ok()?))
        .and_then(|head| head.strip_suffix("\n\n"));
    let Some(quotes) = quotes else {
        return json!([{"type":"text","text":text}]);
    };
    json!([{"type":"text","text":quotes}, {"type":"text","text":&text[quotes.len() + 1..]}])
}

/// CLI 接受的权限模式名：网页里的 manual 就是 CLI 的 default。
fn normalize_mode(mode: &str) -> String {
    if mode == "manual" {
        "default".to_owned()
    } else {
        mode.to_owned()
    }
}

fn reader_error(failure: ReaderFailure) -> PeerError {
    // 读取器的错误码沿用旧共享连接端的 NativeError 编码，上层按它映射状态码。
    const KNOWN: [&str; 9] = [
        "EBUSY",
        "EINVAL",
        "EIMAGE",
        "ESTALE",
        "ESESSION",
        "ESESSIONOPEN",
        "ENOENT",
        "EQUESTIONCHANGED",
        "EUNSUPPORTED",
    ];
    match KNOWN.iter().find(|known| **known == failure.code) {
        Some(code) => PeerError::new(code, failure.message, failure.not_sent),
        None => PeerError::plain(failure.message, failure.not_sent),
    }
}

async fn write_lines(
    mut receiver: mpsc::UnboundedReceiver<Line>,
    mut writer: Box<dyn AsyncWrite + Send + Unpin>,
) {
    while let Some(line) = receiver.recv().await {
        let result = async {
            writer.write_all(&line.bytes).await?;
            writer.flush().await
        }
        .await
        .map_err(|failure| failure.to_string());
        let failed = result.is_err();
        if let Some(done) = line.done {
            let _ = done.send(result);
        }
        if failed {
            break;
        }
    }
    // 发送端全部丢弃：关闭写端，对端看到标准输入结束后收尾。
    let _ = writer.shutdown().await;
}

async fn drain_stderr(stderr: Box<dyn AsyncRead + Send + Unpin>) {
    // stderr 只用于避免管道写满；内容可能含配置，不记录、不转发到网页。
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(_)) = lines.next_line().await {}
}

async fn read_cli(inner: Arc<Inner>, generation: u64, reader: Box<dyn AsyncRead + Send + Unpin>) {
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    while let Some(parsed) = read_json_line(&mut reader, &mut line).await {
        if let Some(frame) = parsed {
            if inner.cli_generation.load(Ordering::Acquire) != generation {
                continue;
            }
            inner.on_cli_frame(generation, frame).await;
        }
    }
    inner.on_cli_exit(generation, false).await;
}

async fn read_reader(
    inner: Arc<Inner>,
    generation: u64,
    reader: Box<dyn AsyncRead + Send + Unpin>,
) {
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    while let Some(parsed) = read_json_line(&mut reader, &mut line).await {
        if let Some(frame) = parsed {
            if inner.reader_generation.load(Ordering::Acquire) != generation {
                continue;
            }
            if frame["type"] == "shared_snapshot" {
                inner.reader_bytes.store(line.len(), Ordering::Release);
            } else if frame["type"] == "shared_delta" {
                inner.reader_bytes.fetch_add(line.len(), Ordering::AcqRel);
            }
            inner.on_reader_frame(frame).await;
        }
    }
    inner.on_reader_exit(generation).await;
}

async fn read_sidecar_events(
    inner: Arc<Inner>,
    generation: u64,
    events_rx: Option<mpsc::Receiver<crate::wsl_sidecar::SidecarPushFrame>>,
) {
    if let Some(mut rx) = events_rx {
        while let Some(push) = rx.recv().await {
            if inner.reader_generation.load(Ordering::Acquire) != generation {
                continue;
            }
            inner.on_sidecar_push(push).await;
        }
    }
    inner.on_reader_exit(generation).await;
}

async fn wait_coalesced_window(inner: &Inner, trigger: &Notify, delay: Duration) -> bool {
    tokio::select! {
        _ = trigger.notified() => {}
        _ = inner.closed_notify.notified() => return false,
    }
    if inner.closed.load(Ordering::Acquire) {
        return false;
    }
    tokio::select! {
        _ = tokio::time::sleep(delay) => {}
        _ = inner.closed_notify.notified() => return false,
    }
    !inner.closed.load(Ordering::Acquire)
}

/// 合并读取器快照与实时状态后发给上层；只在任一侧变化时发送。
async fn emit_loop(inner: Arc<Inner>) {
    while wait_coalesced_window(&inner, &inner.dirty, SNAPSHOT_COALESCE).await {
        if !inner.emit_snapshot(false) {
            continue;
        }
        // 放宽下一份的最短间隔；其间的变化已经通过 dirty 通知记下，间隔结束后合并发出最新状态。
        let spacing = snapshot_spacing(inner.reader_bytes.load(Ordering::Acquire));
        tokio::select! {
            _ = tokio::time::sleep(spacing) => {}
            _ = inner.closed_notify.notified() => return,
        }
    }
}

fn extract_reader_users(reader: &Value) -> Vec<(String, Option<String>)> {
    reader["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["type"] == "user")
        .filter_map(|row| {
            let uuid = row["uuid"].as_str().filter(|id| !id.is_empty())?.to_owned();
            let source_uuid = row["attachment"]["source_uuid"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
            Some((uuid, source_uuid))
        })
        .collect()
}

async fn preview_loop(inner: Arc<Inner>) {
    while wait_coalesced_window(&inner, &inner.preview_dirty, PREVIEW_INTERVAL).await {
        let frame = {
            let reader_users = lock(&inner.emitted_reader_users);
            inner.state(|state| state.preview_frame_with_users(&reader_users))
        };
        let Some(frame) = frame else {
            continue;
        };
        let key = frame.to_string();
        {
            let mut last = lock(&inner.last_preview);
            if *last == key {
                continue;
            }
            *last = key;
        }
        let _ = inner.out.send(frame);
    }
}

async fn idle_loop(inner: Arc<Inner>) {
    let period =
        (inner.spec.idle_stop / 4).clamp(Duration::from_millis(50), Duration::from_secs(30));
    loop {
        tokio::select! {
            _ = tokio::time::sleep(period) => {}
            _ = inner.closed_notify.notified() => return,
        }
        if inner.closed.load(Ordering::Acquire) {
            return;
        }
        let quiet = inner
            .state(|state| state.alive() && !state.busy() && !state.has_background_tasks())
            && lock(&inner.acks).is_empty();
        if !quiet {
            continue;
        }
        let idle_for = lock(&inner.activity).elapsed();
        let limit = if inner.warm_only.load(Ordering::Acquire) {
            WARM_IDLE_STOP.min(inner.spec.idle_stop)
        } else {
            inner.spec.idle_stop
        };
        if idle_for >= limit {
            // 空闲会话不长期占用一个 CLI 进程；下次发送用 --resume 接上同一个原生会话。
            inner.stop_cli().await;
        }
    }
}

#[cfg(test)]
mod tests;
