//! Antigravity 会话执行后端：调用官方运行时与上游在线能力严格经官方 CLI 的 ACP（Agent Client Protocol）协议处理；
//! 本地用户配置文件与本地已落盘对话转录按本机或所属 WSL 实例直接只读/安全写入（见 AGENTS.md）。

pub(crate) mod acp;
mod acp_pool;
mod admin;
pub(crate) mod agy_update;
mod checkpoints;
mod commands;
mod compaction;
mod discovery_read;
mod elicitation;
mod input_receipt;
pub(crate) mod local_store;
mod media;
mod occupancy_sync;
pub(crate) mod order_barrier;
pub(crate) mod projection;
pub(crate) mod queue;
pub(crate) mod quota_identity;
mod quota_tui;
mod rewind_tui;
mod runtime_events;
mod runtime_host;
mod runtime_reclaim;
mod turn_dispatch;
pub(crate) use projection::AGY_1_5_28_MIN_VERSION;
pub use rewind_tui::{AGY_STATUSLINE_SINK_ARG, run_agy_statusline_sink};
pub(crate) use rewind_tui::{instance_display_label, onboarding_display_command};
mod sides;
pub(crate) use sides::strip_side_boundary_prefix;
mod deletion;
mod request_timing;
mod steering;
pub(crate) mod subagents;
mod task_notices;
mod transcript_metrics;
pub(crate) mod usage;
pub(crate) mod wsl_lifecycle;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, RwLock, oneshot};

use self::acp::{AcpChannels, AcpClient, AcpIncomingRequest, EnvConfig, OrderedRequest};
use self::projection::MappedPermission;
use self::queue::AntigravityQueue;
use self::sides::SideConversationState;
use super::{ApiError, HarnessAuthorization, HarnessController};
use elves_core::now_ms;

const TURNS_DIR: &str = "antigravity-session-turns";
// 解析规则同样属于缓存键；即使原生文件未变，已打开过的会话也须重新核对
// （v3 补算自动压缩耗时，v4 投影子智能体关联，v5 为托管会话增量回补外部命令行续聊轮次，
//  v6 补齐本地转录 ask_question 用户问答气泡投影与托管前缀回填，
//  v7 补齐本地转录 userMessage/agentMessage 原生 created_at 时间戳，
//  v8 补齐官方 `/rewind` 后追加转录的 step_index 倒退截断语义，
//  v9 补齐外部本地转录用户消息附带图片元数据的记录与编辑保留校验，
//  v10 补齐托管轮次 collabAgentToolCall 子智能体身份与状态从本地转录回填）。
// v12 重新投影原生后台计时器、进度与子代理唤醒，区分父轮收尾与后台等待。
// v15 为本地/托管历史轮次回填 `_agyForkMessageId`（`step-<N>`）供 `agy 1.5.28+` 按轮分叉。
const TRANSCRIPT_PROJECTION_VERSION: u8 = 15;
const MAX_MAINTENANCE_BACKUPS: usize = 50;
const MAX_MAINTENANCE_REASON_CHARS: usize = 256;
const CATALOG_TTL: Duration = Duration::from_secs(300);
const AUTH_FAILURE_COOLDOWN_TTL: Duration = Duration::from_secs(60);
// agy 更新（用户要求 2026-12-05：启动程序时更新一次，之后空闲时更新）：服务启动后延迟 20 秒开始；
// 之后不再固定间隔轮询，由 `agy_update` 按各实例的下次到期时间决定休眠多久（检查间隔与空闲规则见该模块文档）。
#[cfg(not(test))]
const UPDATE_STARTUP_DELAY: Duration = Duration::from_secs(20);
// 空闲会话进程回收（用户确认 2026-12-05：空闲 5 分钟、每实例最多 8 个，参数见 `runtime_reclaim::ReclaimPolicy`）：每 30 秒扫描一轮。
#[cfg(not(test))]
const RECLAIM_SWEEP_INTERVAL: Duration = Duration::from_secs(30);
// 探测等待 available_commands_update 超时时仅短退避，不将假阴性固化 300s。
const COMMAND_TIMEOUT_TTL: Duration = Duration::from_secs(15);
// 用户要求（2026-12-02 / 2026-12-09）：对齐 Claude 架构，Antigravity 会话发现改为纯本地只读逻辑
// （只读 `conversation_summaries.db`），绝不冷启动 `agy acp`、不拉起 MCP、不复用任何活跃会话连接；
// 本机 10s / 运行中 WSL 60s 节流（失败按 60s 退避），已停止 WSL 绝不唤醒（每 30s 仅复查共享运行态缓存）。
const DISCOVERY_TTL: Duration = Duration::from_secs(10);
const WSL_DISCOVERY_TTL: Duration = Duration::from_secs(60);
const WSL_STOPPED_DISCOVERY_RECHECK_TTL: Duration = Duration::from_secs(30);
const DISCOVERY_FAILURE_COOLDOWN: Duration = Duration::from_secs(60);
const USAGE_TTL: Duration = Duration::from_secs(60);
// 用户要求最小化兼容 Antigravity 原生异步唤醒（后台任务/子代理回信在主 session/prompt 返回后继续推送）：
// `usage_update` 触发短防抖只读转录尾行收敛，用户点停止后经短静默收敛，看门狗兜底防止无转录时永久卡死执行中。
#[cfg(not(test))]
const PASSIVE_USAGE_SETTLE_DELAY: Duration = Duration::from_millis(1500);
#[cfg(test)]
const PASSIVE_USAGE_SETTLE_DELAY: Duration = Duration::from_millis(60);
#[cfg(not(test))]
const PASSIVE_USAGE_RECHECK_DELAY: Duration = Duration::from_millis(3500);
#[cfg(test)]
const PASSIVE_USAGE_RECHECK_DELAY: Duration = Duration::from_millis(80);
#[cfg(not(test))]
const PASSIVE_STOP_SETTLE_DELAY: Duration = Duration::from_secs(3);
#[cfg(test)]
const PASSIVE_STOP_SETTLE_DELAY: Duration = Duration::from_millis(80);
#[cfg(not(test))]
const PASSIVE_STOP_MAX_DELAY: Duration = Duration::from_secs(6);
#[cfg(test)]
const PASSIVE_STOP_MAX_DELAY: Duration = Duration::from_millis(220);
// 被动唤醒经用户手动停止收敛后，短冷却窗内屏蔽同一连接残余尾帧立即复活被动活跃态，并继续自动取消迟到审批。
#[cfg(not(test))]
const PASSIVE_POST_STOP_REENTRY_COOLDOWN: Duration = Duration::from_secs(5);
#[cfg(test)]
const PASSIVE_POST_STOP_REENTRY_COOLDOWN: Duration = Duration::from_millis(350);
// 轮次自然完成后多久内出现的文字帧要记“迟到尾帧”诊断（AGY-009）；只用于取证，不改变投影结果。
const LATE_TAIL_DIAGNOSTIC_WINDOW_MS: u64 = 10_000;
const PASSIVE_WATCHDOG_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
// 被动唤醒中存在进行中非子代理工具且无任何新 ACP 帧时的最大看门狗顺延次数（生产 10×60s=10 分钟），
// 防止漏发工具完成帧、超长转录尾行或 WSL 无基线场景下永久卡死在 active。
#[cfg(not(test))]
const PASSIVE_TOOL_WATCHDOG_MAX_EXTENSIONS: u32 = 10;
#[cfg(test)]
const PASSIVE_TOOL_WATCHDOG_MAX_EXTENSIONS: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PassiveSettleMode {
    UsageBoundary,
    AfterStop(Duration),
    ActivityWatchdog,
}
// 用户确认方案 A（2026-12-01）：参考 T3 Code / Orca，Antigravity 原生仅支持 `/goal <objective>` 启动单轮目标，
// 不支持 clear/pause/resume/edit 控制子命令；必须显式拦截以免被 agy 当作新目标词执行。
const AGY_GOAL_UNSUPPORTED_CONTROL_MSG: &str = "Antigravity 仅支持 /goal <目标内容> 启动原生目标，不支持查看、编辑、暂停、恢复或清除子命令。如需停止当前目标，请先点击停止中断本轮，再发消息告知 Antigravity 停止追求该目标";
const AGY_GOAL_UPDATE_UNSUPPORTED_MSG: &str = "Antigravity 原生目标不支持编辑、暂停、恢复或清除；如需停止当前目标，请先点击停止中断本轮，再发消息告知 Antigravity 停止追求该目标";
const AGY_GOAL_UNAVAILABLE_MSG: &str = "当前 Antigravity 实例未宣告原生 /goal 能力，无法创建目标";

fn error(code: u16, message: impl Into<String>) -> anyhow::Error {
    ApiError::new(code, message.into()).into()
}

pub(crate) fn api_error(failure: anyhow::Error) -> anyhow::Error {
    if failure.downcast_ref::<ApiError>().is_some() {
        crate::sanitize_backend_api_error(failure)
    } else {
        ApiError::new(503, format!("Antigravity ACP 操作失败：{failure}")).into()
    }
}

mod conversation;
use conversation::*;
mod turn_sync;
use turn_sync::*;
pub(crate) use turn_sync::{
    validate_ephemeral_side_goal_payload, validate_goal_control_payload,
    validate_goal_control_prompt,
};

#[cfg(test)]
mod update_target_tests;

struct ActiveRuntime {
    client: Arc<AcpClient>,
    /// 所属共享 `agy acp` 进程宿主；`None` 仅用于单元测试中直接以 `AcpClient::spawn_command` 构造的独立夹具连接。
    host: Option<Arc<acp_pool::AcpHost>>,
    /// 单调附着代次令牌：与 `SessionRoute` / `AcpHostInner.attached` 精确配对，防滞后关闭或清理 ABA 误伤同宿主重连的新会话。
    attach_token: u64,
    /// 本会话专属顺序屏障（共享宿主模式下与其他同进程会话隔离，守住 AGY-009 且互不阻塞）。
    order: Arc<order_barrier::OrderBarriers>,
    /// 本会话专属最近收发帧时间戳（毫秒），供会话级空闲回收使用。
    last_activity_ms: Arc<AtomicU64>,
    native_session_id: String,
    receipt_source: Option<input_receipt::Source>,
    #[allow(dead_code)]
    initialize_result: Value,
    supports_image: bool,
    supports_audio: bool,
    supports_embedded_context: bool,
    supports_steering: bool,
    dangerously_skip_permissions: bool,
}

impl ActiveRuntime {
    pub(super) fn prompt_capabilities(&self) -> projection::PromptCapabilities {
        projection::PromptCapabilities {
            image: self.supports_image,
            audio: self.supports_audio,
            embedded_context: self.supports_embedded_context,
        }
    }

    /// 构造无共享宿主的独立运行时（仅限单元测试夹具，保持全部既有单测与旧单进程关闭语义兼容）。
    #[cfg(test)]
    fn standalone(
        client: Arc<AcpClient>,
        native_session_id: String,
        receipt_source: Option<input_receipt::Source>,
        initialize_result: Value,
        supports_image: bool,
        supports_steering: bool,
        dangerously_skip_permissions: bool,
    ) -> Self {
        let caps = projection::PromptCapabilities::from_initialize(&initialize_result);
        let order = client.order().clone();
        Self {
            client,
            host: None,
            attach_token: 0,
            order,
            last_activity_ms: Arc::new(AtomicU64::new(now_ms())),
            native_session_id,
            receipt_source,
            initialize_result,
            supports_image,
            supports_audio: caps.audio,
            supports_embedded_context: caps.embedded_context,
            supports_steering,
            dangerously_skip_permissions,
        }
    }

    /// 距本会话最近一次收发帧过去了多久：共享宿主模式下按会话级时间戳判定，单测夹具模式沿用进程级 `client.idle_for()`。
    pub(super) fn idle_for(&self) -> Duration {
        if self.host.is_some() {
            Duration::from_millis(
                now_ms().saturating_sub(self.last_activity_ms.load(Ordering::Relaxed)),
            )
        } else {
            self.client.idle_for()
        }
    }

    pub(super) async fn has_in_flight_requests(&self) -> bool {
        self.client
            .session_has_in_flight(&self.native_session_id)
            .await
    }

    pub(super) fn has_pending_elicitation(&self) -> bool {
        self.client
            .session_has_pending_elicitation(&self.native_session_id)
    }
}

struct AbortOnDrop<T>(Option<tokio::task::JoinHandle<T>>);

impl<T> AbortOnDrop<T> {
    fn new(handle: tokio::task::JoinHandle<T>) -> Self {
        Self(Some(handle))
    }

    fn take(&mut self) -> Option<tokio::task::JoinHandle<T>> {
        self.0.take()
    }
}

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

struct PrewarmedAcpClient {
    bundle: acp_pool::ReadyHostBundle,
    effective_cwd: String,
}

/// 等待 `/rewind` 后台 PTY 完成 `openpty` 就绪通知后再启动并行预热；
/// 若通知发送端被丢弃（启动失败或取消），直接返回 Err 且不拉起子进程。
async fn run_prewarm_after_pty_ready<T, F, Fut>(
    pty_ready: tokio::sync::oneshot::Receiver<()>,
    prewarm: F,
) -> anyhow::Result<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<T>>,
{
    if pty_ready.await.is_err() {
        anyhow::bail!("AGY /rewind PTY 未就绪，已跳过并行预热");
    }
    prewarm().await
}

impl PrewarmedAcpClient {
    fn is_compatible(&self, c: &Conversation, create_new: bool) -> bool {
        let want_skip = c.permission_mode.as_deref() == Some("bypassPermissions");
        self.bundle.client.is_live()
            && self.bundle.key.dangerously_skip_permissions == want_skip
            && self.effective_cwd == c.effective_cwd()
            && (!create_new
                || matches!(self.bundle.key.app_data_dir, None | Some("antigravity-cli")))
    }
}

#[derive(Clone)]
struct PendingRequest {
    rpc_id: Value,
    runtime: Arc<ActiveRuntime>,
    turn_id: Option<String>,
    response_gate: Arc<Mutex<()>>,
    kind: PendingRequestKind,
}

#[derive(Clone)]
enum PendingRequestKind {
    Permission(MappedPermission),
    Form(elicitation::Form),
}

impl PendingRequest {
    fn view(&self) -> &Value {
        match &self.kind {
            PendingRequestKind::Permission(mapped) => &mapped.elves_request,
            PendingRequestKind::Form(form) => &form.request,
        }
    }

    fn is_form(&self) -> bool {
        matches!(&self.kind, PendingRequestKind::Form(_))
    }

    fn cancelled_response(&self) -> Value {
        if self.is_form() {
            json!({"action":"cancel"})
        } else {
            json!({"outcome":{"outcome":"cancelled"}})
        }
    }

    fn reply(&self, action: &str, payload: &Value) -> anyhow::Result<Value> {
        match &self.kind {
            PendingRequestKind::Form(form) => {
                if action != "answer" {
                    return Err(error(400, "问题表单只能提交回答、拒绝或取消"));
                }
                Ok(form.reply(payload)?)
            }
            PendingRequestKind::Permission(mapped) => {
                let reply = projection::build_permission_response(mapped, action, payload);
                if mapped.is_user_input
                    && action == "answer"
                    && reply["outcome"]["outcome"] == "cancelled"
                    && payload["response"]["skip"] != true
                {
                    return Err(error(400, "请选择 Antigravity 提供的一个选项"));
                }
                Ok(reply)
            }
        }
    }
}

#[derive(Clone)]
struct CachedCatalog {
    models: Value,
    tier: Option<Value>,
    agent_info: Value,
    supports_session_fork: bool,
    supports_fork_history: bool,
    supports_side_threads: bool,
}

impl CachedCatalog {
    fn supports_fork_history(&self) -> bool {
        self.supports_session_fork && self.supports_fork_history
    }

    fn to_persisted(
        &self,
        inst_id: &str,
    ) -> Option<crate::model_catalog_cache::PersistedModelCatalog> {
        self.models["data"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
            .then(|| crate::model_catalog_cache::PersistedModelCatalog {
                version: crate::model_catalog_cache::CACHE_VERSION,
                instance_id: inst_id.to_owned(),
                backend: "antigravity".to_owned(),
                collected_at_ms: elves_core::now_ms(),
                stale: false,
                models: self.models.clone(),
                tier: self.tier.clone(),
                agent_info: self.agent_info.clone(),
                supports_session_fork: Some(self.supports_session_fork),
                supports_side_threads: Some(self.supports_side_threads),
            })
    }

    fn from_persisted(record: crate::model_catalog_cache::PersistedModelCatalog) -> Self {
        let supports_session_fork = record.supports_session_fork.unwrap_or(false);
        let supports_fork_history = supports_session_fork
            && projection::agent_info_supports_1_5_28(&record.agent_info).unwrap_or(false);
        Self {
            models: record.models,
            tier: record.tier,
            agent_info: record.agent_info,
            supports_session_fork,
            supports_fork_history,
            supports_side_threads: record.supports_side_threads.unwrap_or(false),
        }
    }
}

/// 按 `(instance_id, cwd_key)` 隔离缓存 ACP `available_commands_update` 结果，
/// 避免同实例不同工作区因自定义 `goal` 技能冲突互相污染；未收到能力帧时仅短退避。
#[derive(Clone)]
struct CachedCommands {
    at: Instant,
    commands: Vec<Value>,
    supports_native_goal: Option<bool>,
}

impl CachedCommands {
    fn is_fresh(&self) -> bool {
        let ttl = if self.supports_native_goal.is_some() {
            CATALOG_TTL
        } else {
            COMMAND_TIMEOUT_TTL
        };
        self.at.elapsed() < ttl
    }

    fn has_usable_snapshot(&self) -> bool {
        self.supports_native_goal.is_some() || !self.commands.is_empty()
    }
}

/// 记录实例最近一次 ACP 鉴权失败（如未登录 `Authentication required`）的短时冷却快照：
/// 同一 `account_scope` 下 60s 内非强制目录探测直接短路返回原错，避免重连时反复冷启 `agy acp` 耗时 4~5s；
/// 账号范围变化、显式 `force` 刷新、CLI 更新或探测成功时立即失效。
#[derive(Clone)]
struct AuthFailureCooldown {
    at: Instant,
    account_scope: String,
    error: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExternalOccupancy {
    Free,
    Occupied,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OwnedSessionCheck {
    /// 目标 `(instance_id, native_id)` 当前未被本 Elves 服务的托管租约登记。
    Unowned,
    /// 仅被调用方自身会话（`exempt_thread_id`）持有租约（覆盖启动中、关闭中、后台同步与 /rewind）。
    OwnedByExempt,
    /// 正被同实例下其他会话持有租约，或调用方未指定豁免会话（如维护/删除 Fail-Closed 校验）。
    OwnedByOther,
}

struct OwnedLeaseEntry {
    lease_id: u64,
    owner_thread_id: Option<String>,
    #[allow(dead_code)]
    kind: &'static str,
}

/// 跟踪当前 Elves 进程在“启动中 / 关闭中 / 后台同步 / /rewind”等过渡期持有的原生会话租约，
/// 与 `self.runtimes` 中的活跃连接衔接，消除进程尚未入表或已摘除待退出期间的自误判窗口。
#[derive(Default)]
struct OwnedSessionTracker {
    next_id: AtomicU64,
    entries: std::sync::Mutex<HashMap<(String, String), Vec<OwnedLeaseEntry>>>,
}

impl OwnedSessionTracker {
    fn acquire(
        self: &Arc<Self>,
        instance_id: &str,
        native_id: &str,
        owner_thread_id: Option<&str>,
        kind: &'static str,
        read_cache: Option<Arc<std::sync::Mutex<HashMap<(String, String), (Instant, bool)>>>>,
        cache_epoch: Option<Arc<AtomicU64>>,
    ) -> Option<OwnedSessionLease> {
        if !local_store::valid_native_id(native_id) || instance_id.is_empty() {
            return None;
        }
        let lease_id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let key = (instance_id.to_owned(), native_id.to_owned());
        {
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            map.entry(key.clone()).or_default().push(OwnedLeaseEntry {
                lease_id,
                owner_thread_id: owner_thread_id.map(str::to_owned),
                kind,
            });
        }
        if let Some(epoch) = &cache_epoch {
            epoch.fetch_add(1, Ordering::AcqRel);
        }
        if let Some(cache) = &read_cache {
            cache.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
        }
        Some(OwnedSessionLease {
            tracker: Arc::clone(self),
            key,
            lease_id,
            read_cache,
            cache_epoch,
        })
    }

    fn check(
        &self,
        exempt_thread_id: Option<&str>,
        instance_id: &str,
        native_id: &str,
    ) -> OwnedSessionCheck {
        let map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let Some(list) = map.get(&(instance_id.to_owned(), native_id.to_owned())) else {
            return OwnedSessionCheck::Unowned;
        };
        if list.is_empty() {
            return OwnedSessionCheck::Unowned;
        }
        let Some(exempt) = exempt_thread_id else {
            return OwnedSessionCheck::OwnedByOther;
        };
        if list
            .iter()
            .any(|entry| entry.owner_thread_id.as_deref() != Some(exempt))
        {
            OwnedSessionCheck::OwnedByOther
        } else {
            OwnedSessionCheck::OwnedByExempt
        }
    }
}

/// RAII 托管会话租约：在进程启动完成入表或彻底退出释放 OS 句柄后自动释放，防止异常/取消泄漏。
pub(super) struct OwnedSessionLease {
    tracker: Arc<OwnedSessionTracker>,
    key: (String, String),
    lease_id: u64,
    read_cache: Option<Arc<std::sync::Mutex<HashMap<(String, String), (Instant, bool)>>>>,
    cache_epoch: Option<Arc<AtomicU64>>,
}

impl Drop for OwnedSessionLease {
    fn drop(&mut self) {
        {
            let mut map = self
                .tracker
                .entries
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(list) = map.get_mut(&self.key) {
                list.retain(|entry| entry.lease_id != self.lease_id);
                if list.is_empty() {
                    map.remove(&self.key);
                }
            }
        }
        if let Some(epoch) = &self.cache_epoch {
            epoch.fetch_add(1, Ordering::AcqRel);
        }
        if let Some(cache) = &self.read_cache {
            cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&self.key);
        }
    }
}

/// 共享 `AcpPool` 宿主获取意图（类型层约束 `create_new`、`exclude_native_dirty` 与 `avoid_attached_native` 的唯一合法组合）：
/// - `NewSession`：新建原生会话，使用默认 `antigravity-cli` 数据目录，不排除任何已有宿主；
/// - `ResumeSession`：恢复指定 `native_id`，按其盘面位置解析 `app_data_dir`，强制避开仍处于异步关闭窗口的同会话宿主，
///   仅在 `force_fresh == true`（如 `/rewind` 后防内存脏缓存）时排除曾加载过该会话的旧宿主；
/// - `ForkFromSession`：从源会话分叉出全新 `new_native_id`（主会话分支或侧边会话），需匹配源会话的 `app_data_dir`，
///   但绝不因源会话仍挂在 `Active` 宿主上而绕开复用。
#[derive(Clone, Copy, Debug)]
enum HostAcquireIntent<'a> {
    NewSession,
    ResumeSession {
        native_id: &'a str,
        force_fresh: bool,
    },
    ForkFromSession,
}

impl<'a> HostAcquireIntent<'a> {
    fn from_bind(c: &'a Conversation, create_new: bool, force_fresh: bool) -> Self {
        if create_new || c.native_id.is_empty() {
            Self::NewSession
        } else {
            Self::ResumeSession {
                native_id: c.native_id.as_str(),
                force_fresh,
            }
        }
    }

    fn create_new(self) -> bool {
        matches!(self, Self::NewSession)
    }

    fn exclude_native_dirty(self) -> Option<&'a str> {
        match self {
            Self::ResumeSession {
                native_id,
                force_fresh: true,
            } if !native_id.is_empty() => Some(native_id),
            _ => None,
        }
    }

    fn avoid_attached_native(self) -> Option<&'a str> {
        match self {
            Self::ResumeSession { native_id, .. } if !native_id.is_empty() => Some(native_id),
            _ => None,
        }
    }
}

/// 会话挂载事务对象：统一托管已提交到共享宿主的 `ActiveRuntime`、通知通道、`setup` 响应、
/// 握手截留的斜杠命令与 `CommittedSessionGuard`。
///
/// 安全不变量（由类型所有权强制保证）：
/// - 未调用 `install` 或 `abort_and_close` 而提前返回/取消时，`commit_guard` 按 Drop 自动在后台发送
///   `session/close` + 按令牌 `detach` 并释放启动过渡租约，绝不泄漏槽位或 `presence/<nid>.lock`；
/// - `install` 严格保证：① `record_available_commands` 在 `commit_guard` 仍生效且入表前完成；
///   ② `runtimes.insert` 与 `spawn_runtime_pumps_with_buffered` 之间零 `.await`，杜绝无泵僵尸 runtime；
///   ③ 解除租约前同步失效读路径外部占用缓存，消除入表瞬时误判。
struct PendingRuntimeMount {
    runtime: Arc<ActiveRuntime>,
    setup: Value,
    channels: AcpChannels,
    initial_commands: Option<(Vec<Value>, bool)>,
    commit_guard: acp_pool::CommittedSessionGuard,
}

impl PendingRuntimeMount {
    async fn abort_and_close(mut self, acp_pool: Arc<acp_pool::AcpPool>, mode: CloseRuntimeMode) {
        let lease = self.commit_guard.disarm();
        let _ = spawn_close_runtime_with_lease(acp_pool, self.runtime, lease, mode).await;
    }

    async fn install(
        mut self,
        service: &Arc<Antigravity>,
        thread_id: String,
        inst_id: &str,
        buffered_updates: Vec<Value>,
        record_initial_commands: bool,
    ) -> Arc<ActiveRuntime> {
        if record_initial_commands
            && let Some((commands, supports_goal)) = self.initial_commands.take()
        {
            service
                .record_available_commands(&thread_id, commands, supports_goal)
                .await;
        }
        let replaced_dead = {
            let mut runtimes = service.runtimes.lock().await;
            runtimes
                .insert(thread_id.clone(), self.runtime.clone())
                .filter(|prev| !prev.client.is_live())
        };
        if let Some(dead) = replaced_dead
            && let Some(host) = &dead.host
        {
            service.acp_pool.detach_session_with_token(
                host,
                &dead.native_session_id,
                Some(dead.attach_token),
                true,
            );
        }
        let startup_lease = self.commit_guard.disarm();
        service.invalidate_read_occupancy_cache(inst_id, &self.runtime.native_session_id);
        drop(startup_lease);
        service.spawn_runtime_pumps_with_buffered(
            thread_id,
            self.runtime.clone(),
            self.channels,
            buffered_updates,
        );
        self.runtime
    }
}

/// 空闲运行时单一摘除门禁的入参配置（供 `try_detach_idle_runtime` 使用）。
struct IdleDetachSpec<'a> {
    expected_runtime: Option<&'a Arc<ActiveRuntime>>,
    protect_unsettled_command: bool,
    lease_reason: &'static str,
}

/// 空闲运行时单一摘除门禁的返回结果。
enum IdleDetachOutcome {
    Detached {
        runtime: Arc<ActiveRuntime>,
        closing_lease: Option<OwnedSessionLease>,
        persistent_side: bool,
    },
    Busy,
    NotMatched,
}

enum CloseRuntimeMode {
    Immediate,
    SessionCloseThenClose,
    SessionCloseThenGraceful(Duration),
    IdleForMaintenanceOrDeletion { fail_on_session_close_err: bool },
}

/// 在独立不可取消后台任务中分离或关闭已从 `self.runtimes` 摘除的 `ActiveRuntime`，并持续持有 `OwnedSessionLease`：
/// - 共享宿主模式（`runtime.host.is_some()`）：仅执行单会话级 `session/close` + `acp_pool.detach_session`，
///   绝不杀掉同宿主正在服务其他会话的 `agy acp` 进程（若宿主已 `Draining` 且活跃归零，`detach_session` 会自动触发优雅退出）；
/// - 独立夹具模式（`runtime.host.is_none()`，单元测试）：沿用原单进程退出逻辑。
fn spawn_close_runtime_with_lease(
    acp_pool: Arc<acp_pool::AcpPool>,
    runtime: Arc<ActiveRuntime>,
    lease: Option<OwnedSessionLease>,
    mode: CloseRuntimeMode,
) -> tokio::task::JoinHandle<anyhow::Result<()>> {
    tokio::spawn(async move {
        let _lease = lease;
        if let Some(host) = &runtime.host {
            let token = runtime.attach_token;
            // 仅当该 `(native_session_id, attach_token)` 仍为宿主当前挂载时才发 `session/close` 与解绑，
            // 杜绝异步关闭任务在同宿主重连后 ABA 误杀新会话。
            let still_attached = host.has_attached_token(&runtime.native_session_id, token);
            let result = match mode {
                CloseRuntimeMode::Immediate => Ok(()),
                CloseRuntimeMode::SessionCloseThenClose
                | CloseRuntimeMode::SessionCloseThenGraceful(_) => {
                    if still_attached && runtime.client.is_live() {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(5),
                            runtime.client.session_close(&runtime.native_session_id),
                        )
                        .await;
                    }
                    Ok(())
                }
                CloseRuntimeMode::IdleForMaintenanceOrDeletion {
                    fail_on_session_close_err,
                } => {
                    if still_attached && runtime.client.is_live() {
                        let close_res = runtime
                            .client
                            .session_close(&runtime.native_session_id)
                            .await;
                        if fail_on_session_close_err && let Err(e) = close_res {
                            acp_pool.detach_session_with_token(
                                host,
                                &runtime.native_session_id,
                                Some(token),
                                true,
                            );
                            return Err(error(
                                503,
                                format!("无法关闭空闲原生连接，本次未删除：{e}"),
                            ));
                        }
                    }
                    Ok(())
                }
            };
            // 删除/维护路径紧接着会调用 `close_hosts_for_native_if_idle(..., for_deletion)`，
            // 此处关闭后台自动 5s 退出，防止抢跑进入 `Closing` 覆盖删除路径的 10s `close_idle_for_deletion`。
            let auto_close_draining =
                !matches!(mode, CloseRuntimeMode::IdleForMaintenanceOrDeletion { .. });
            acp_pool.detach_session_with_token(
                host,
                &runtime.native_session_id,
                Some(token),
                auto_close_draining,
            );
            return result;
        }
        match mode {
            CloseRuntimeMode::Immediate => {
                runtime.client.close().await;
                Ok(())
            }
            CloseRuntimeMode::SessionCloseThenClose => {
                let _ = tokio::time::timeout(
                    Duration::from_secs(5),
                    runtime.client.session_close(&runtime.native_session_id),
                )
                .await;
                runtime.client.close().await;
                Ok(())
            }
            CloseRuntimeMode::SessionCloseThenGraceful(wait) => {
                let _ = tokio::time::timeout(
                    Duration::from_secs(5),
                    runtime.client.session_close(&runtime.native_session_id),
                )
                .await;
                runtime.client.close_gracefully(wait).await;
                Ok(())
            }
            CloseRuntimeMode::IdleForMaintenanceOrDeletion {
                fail_on_session_close_err,
            } => {
                if runtime.client.is_live() {
                    let close_res = runtime
                        .client
                        .session_close(&runtime.native_session_id)
                        .await;
                    if fail_on_session_close_err && let Err(e) = close_res {
                        runtime.client.close().await;
                        return Err(error(503, format!("无法关闭空闲原生连接，本次未删除：{e}")));
                    }
                }
                if let Err(err) = runtime.client.close_idle_for_deletion().await {
                    runtime.client.close().await;
                    return Err(error(
                        503,
                        if fail_on_session_close_err {
                            format!("无法确认空闲原生连接已保存退出，本次未删除：{err}")
                        } else {
                            format!("无法确认空闲原生连接已安全退出，本次维护已取消：{err}")
                        },
                    ));
                }
                Ok(())
            }
        }
    })
}

#[derive(Clone)]
struct CachedUsage {
    at: Instant,
    response: Value,
}

#[derive(Clone)]
struct DiscoveryState {
    next_allowed_at: Instant,
    last_error: Option<String>,
}

/// 单实例会话发现的并发去重守卫：释放（含异步任务取消或 panic）时自动清理 inflight 标记。
pub(crate) struct DiscoveryInflightGuard {
    inflight: Arc<std::sync::Mutex<HashSet<String>>>,
    instance_id: String,
}

impl Drop for DiscoveryInflightGuard {
    fn drop(&mut self) {
        self.inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.instance_id);
    }
}

#[derive(Clone)]
struct CachedSubagentDiscovery {
    created_at: Instant,
    last_accessed_at: Instant,
    scan_seq: u64,
    parent_native_id: String,
    parent_turn_count: usize,
    parent_active: bool,
    transcript_sig: Option<(u64, u64)>,
    summary_db_sig: u64,
    memory_subagents_sig: u64,
    discovery: subagents::ResolvedDiscovery,
}

pub(crate) struct Antigravity {
    storage: crate::storage::Database,
    storage_failed: AtomicBool,
    #[allow(dead_code)]
    weak: Weak<Self>,
    directory: PathBuf,
    pub(crate) deletions: crate::session_deletion::Store,
    saved: SavedSlot,
    runtimes: Mutex<HashMap<String, Arc<ActiveRuntime>>>,
    /// 按 `(instanceId, effectiveCwd, skipPermissions, appDataDir, autoCompact)` 分组复用的共享 `agy acp` 进程池。
    acp_pool: Arc<acp_pool::AcpPool>,
    /// 任一共享宿主进程退出后唤醒延迟永久删盘补扫（路线 2）。
    deferred_deletion_notify: Arc<tokio::sync::Notify>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    requests: Mutex<HashMap<String, BTreeMap<String, PendingRequest>>>,
    /// 统一实例模型目录三层 SWR 协调器（托管 L1 内存、精确 `fresh_until`、L2 持久化、`epoch` 与 RAII 单飞刷新）。
    catalog_store: crate::model_catalog_cache::InstanceCatalogStore<CachedCatalog>,
    command_catalogs: Mutex<HashMap<(String, String), CachedCommands>>,
    auth_failure_cooldowns: Mutex<HashMap<String, AuthFailureCooldown>>,
    /// 用户主动触发终端登录（`agy acp --login`）后的短期等待窗口（5 分钟，带代次 token 防多次点击互相清理）：
    /// 期间采用 3 秒短认证冷却并避免未登录态 30 秒 TUI 阻塞，确保登录完成后秒级识别。
    login_watch_until: std::sync::Mutex<HashMap<String, (u64, Instant)>>,
    login_watch_seq: AtomicU64,
    /// ACP 返回订阅等级变化（未带邮箱）时触发后台 TUI 邮箱核对的防抖记录（成功确认 5 分钟，瞬时失败 30 秒退避）。
    tier_change_reprobe_at: std::sync::Mutex<HashMap<String, (Instant, bool)>>,
    /// 按实例合并的高优先级账号/额度探测意图槽：当 `quota-usage:{id}` 锁正被常规 60s 刷新占用时，
    /// 新到的「重新读取」/等级冲突/登录后补邮箱意图合并登记于此，由当前持锁者在释放锁前接续执行，绝不静默丢弃。
    pending_quota_probes: std::sync::Mutex<HashMap<String, usage::PendingQuotaProbe>>,
    /// 展开弹层请求遇到后台官方刷新在途（`refreshing=true`）时登记的本地转录补扫标记：
    /// 后台新官方快照发布成功并释放 `quota-usage` 锁后立即顺手补扫并落盘，避免弹层继续空等下一轮轮询。
    pending_local_quota_scans: std::sync::Mutex<HashSet<String>>,
    skills_refresh_inflight: std::sync::Mutex<HashSet<(String, String)>>,
    /// 按实例记录 `agy acp` `initialize` 实测是否宣告 `sessionCapabilities.fork`，用于会话视图快速回填。
    fork_support: Mutex<HashMap<String, bool>>,
    /// 按实例记录 `agy acp` `initialize` 实测是否支持历史按轮分叉（`sessionCapabilities.fork` 且 `agy >= 1.5.28`）。
    fork_history_support: Mutex<HashMap<String, bool>>,
    /// 按实例记录 `agy acp` `initialize` 实测是否同时宣告 `sessionCapabilities.fork` 与 `_meta.antigravity.systemPrompt.append`。
    side_support: Mutex<HashMap<String, bool>>,
    /// 侧边会话多端/多标签页面查看租约跟踪（90s 超时，防止用户查看期间被回收或退订）。
    side_presence: std::sync::Mutex<sides::SidePresenceTracker>,
    discoveries: Mutex<HashMap<String, DiscoveryState>>,
    discovery_inflight: Arc<std::sync::Mutex<HashSet<String>>>,
    usage_cache: Mutex<HashMap<String, CachedUsage>>,
    quota_usage_cache: Mutex<HashMap<String, usage::CachedQuotaUsage>>,
    quota_version_epoch: AtomicU64,
    quota_tui: quota_tui::Pool,
    quota_identities: Mutex<HashMap<String, quota_identity::Identity>>,
    quota_snapshots: crate::quota_snapshot::Snapshots,
    local_quota_cache: Mutex<HashMap<String, usage::CachedLocalQuotaMetrics>>,
    subagent_scan_seq: AtomicU64,
    subagent_inflight: std::sync::Mutex<HashMap<String, (u64, tokio::sync::watch::Receiver<bool>)>>,
    subagent_discovery_cache: Mutex<HashMap<String, CachedSubagentDiscovery>>,
    live_subagent_binds: std::sync::Mutex<HashMap<String, bool>>,
    subagent_bind_scans: std::sync::Mutex<HashMap<String, (String, u64, u64, u64)>>,
    syncing_discovered: Mutex<HashSet<String>>,
    /// 同一会话并发切入（detail + history）的本地转录同步 singleflight，避免并发双读 32 MiB 文件与双落盘。
    transcript_sync_inflight:
        std::sync::Mutex<HashMap<String, tokio::sync::watch::Receiver<Option<bool>>>>,
    /// 覆盖启动中、关闭中、后台同步与 `/rewind` 过渡期的托管原生会话租约，防止 Elves 误判自身进程为外部占用。
    owned_sessions: Arc<OwnedSessionTracker>,
    /// 仅用于只读展示路径（detail/history）的 WSL 外部占用短 TTL 缓存与本机/WSL 统一并发合并；写路径始终实时核对。
    read_occupancy_cache: Arc<std::sync::Mutex<HashMap<(String, String), (Instant, bool)>>>,
    /// 仅用于侧栏列表展示（`merge_sidebar_instances`）的 WSL 外部占用短 TTL 缓存与后台刷新去重集合。
    sidebar_wsl_occupancy_cache:
        Arc<std::sync::Mutex<HashMap<String, SidebarWslOccupancyCacheEntry>>>,
    sidebar_wsl_occupancy_refreshing: Arc<std::sync::Mutex<HashSet<String>>>,
    /// 单调缓存失效代次：每次租约变更、入表或手动失效递增，防止探测完成晚于状态切换时写入 ABA 脏缓存。
    read_occupancy_cache_epoch: Arc<AtomicU64>,
    read_occupancy_inflight: std::sync::Mutex<
        HashMap<(String, String, String), tokio::sync::watch::Receiver<Option<bool>>>,
    >,
    /// 按 `(instance_id, native_id, source)` 对 `harness.antigravity_external_occupancy` 诊断日志做 30s 节流。
    occupancy_log_throttle: std::sync::Mutex<HashMap<(String, String, &'static str), Instant>>,
    controller: OnceLock<Weak<HarnessController>>,
    diagnostic_logger: crate::diagnostic_log::DiagnosticLogger,
    /// 独立规范化会话存储桥接（ARCH-R02 阶段 C / ARCH-R12 起为必填唯一主读写存储）。
    session_store: Arc<crate::session_store_bridge::SessionStoreBridge>,
    /// ARCH-R02 阶段 B/C / MEM-001 M1：Antigravity 会话正文按字节上限 LRU 有界缓存（替换不可释放的永久 `OnceLock`）。
    turn_cache: Arc<crate::turn_cache::BoundedTurnCache>,
    accepting: AtomicBool,
    lifecycle_gate: RwLock<()>,
    epoch: String,
    request_revision: AtomicU64,
    prompt_confirmations: Mutex<
        HashMap<
            String,
            (
                oneshot::Sender<Result<&'static str, ApiError>>,
                Option<Arc<crate::send_timing::Collector>>,
            ),
        >,
    >,
    /// 每个会话的被动唤醒收敛代次（严格在 `saved` 锁内递增并在收敛前复核，消除与新到 `session/update` 的竞态）。
    passive_settle_gen: std::sync::Mutex<HashMap<String, u64>>,
    /// 按轮次记录前序在途 `session/prompt` 正常让位返回（`end_turn` 且仍有引导在途）的单调序号，
    /// 供运行中引导识别官方 `agy acp` 的 `FinishSteer` 秒级接单信号（纯内存态，轮次收尾或重启清理）。
    turn_superseded_prompts: std::sync::Mutex<HashMap<String, tokio::sync::watch::Sender<u64>>>,
    /// 按轮次持有的后台待生效引导晋升器（收到 `usage_update` 或新步骤边界时立即唤醒扫盘晋升）。
    turn_steering_promoters: std::sync::Mutex<HashMap<String, steering::TurnSteeringPromoter>>,
    #[cfg(test)]
    published_events: std::sync::Mutex<Vec<Value>>,
    #[cfg(test)]
    test_gemini_root: std::sync::Mutex<Option<PathBuf>>,
    #[cfg(test)]
    pub(super) test_running_wsl: std::sync::Mutex<Option<Vec<String>>>,
    #[cfg(test)]
    test_passive_watchdog_override: std::sync::Mutex<Option<Duration>>,
    #[cfg(test)]
    test_rewind_override: std::sync::Mutex<
        Option<
            Arc<
                dyn Fn(&Conversation, &str) -> anyhow::Result<rewind_tui::RewindOutcome>
                    + Send
                    + Sync,
            >,
        >,
    >,
}

pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let saved: SavedStore = serde_json::from_value(value.clone())?;
    for (id, conversation) in saved.conversations {
        // 用户拍板（R26-Q2）：与 Claude 对齐，存档校验同时核对 conversation.backend == "antigravity"。
        anyhow::ensure!(
            id == conversation.id
                && conversation.backend == "antigravity"
                && Antigravity::owns_id(&id)
                && !id.contains(['/', '\\']),
            "Antigravity 会话身份无效"
        );
    }
    Ok(())
}

impl Antigravity {
    pub(crate) fn owns_id(id: &str) -> bool {
        subagents::parse_id(id).is_some()
            || (id.starts_with("antigravity-") && id.len() > "antigravity-".len())
    }

    pub(crate) fn is_subagent_id(id: &str) -> bool {
        subagents::parse_id(id).is_some()
    }
}

/// Antigravity 轮次启动/懒加载幂等归一化：清理临时运行态标记、断开计时器、收尾残留 `inProgress` 或被动续跑项，
/// 并对已终结轮次执行 MEM-001 M6 `dynamicToolCall` 三份重复文本去重（仅在单轮确有变动时触发 COW 写入）。
/// 返回 `Some((pause_key, is_main_turn_interrupted))` 供有排队消息的活跃会话暂停队列。
pub(super) fn normalize_loaded_turns<T: crate::turn_cache::TurnMut>(
    turns: &mut [T],
    native_id: &str,
) -> Option<(String, bool)> {
    for turn_slot in turns.iter_mut() {
        let needs_cleanup = {
            let tv = turn_slot.as_value();
            elves_protocol_types::TurnRef::new(tv).session_missing()
                || tv["items"]
                    .as_array()
                    .is_some_and(|items| items.iter().any(|item| item["pendingSteering"] == true))
                || crate::generation_metrics::needs_disconnect(tv)
                || projection::turn_has_redundant_settled_dynamic_tool_text(tv)
        };
        if !needs_cleanup {
            continue;
        }
        let turn = turn_slot.as_value_mut();
        elves_protocol_types::TurnMut::new(turn).take_session_missing();
        if let Some(items) = turn["items"].as_array_mut() {
            for item in items.iter_mut() {
                if item["pendingSteering"] == true
                    && let Some(obj) = item.as_object_mut()
                {
                    obj.remove("pendingSteering");
                }
            }
        }
        crate::generation_metrics::update_turn(turn, |timing| timing.disconnect());
        let _ = projection::dedup_settled_dynamic_tool_calls_in_turn(turn);
    }
    let turns_len = turns.len();
    let last_slot = turns.last_mut()?;
    if last_slot.as_value()["status"] == "inProgress" {
        let last = last_slot.as_value_mut();
        last["status"] = json!("interrupted");
        last["error"] = json!({
            "source": "antigravity",
            "statusCodeSource": "localFallback",
            "message": "服务曾重启，请核对上下文后继续；未自动重发消息"
        });
        projection::finalize_turn_items(last, false, true, now_ms());
        let _ = projection::dedup_settled_dynamic_tool_calls_in_turn(last);
        let interrupted_id = last["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("turn-index-{}", turns_len.saturating_sub(1)));
        Some((interrupted_id, true))
    } else {
        // 被动唤醒期间若有写操作触发落盘且服务随后重启，末轮虽保持原终态但可能残留进行中非子代理条目；
        // 启动/懒加载恢复时统一收尾，若确有工具被强制中断且存在排队消息则暂停队列等待人工核对。
        let has_lingering = last_slot
            .as_value()
            .get("items")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|it| it["status"] == "inProgress" && it["type"] != "collabAgentToolCall")
            });
        if !has_lingering {
            return None;
        }
        let last = last_slot.as_value_mut();
        let finalized = finalize_lingering_passive_items(last, now_ms(), native_id);
        let _ = projection::dedup_settled_dynamic_tool_calls_in_turn(last);
        finalized
            .iter()
            .find(|it| it["status"] == "interrupted")
            .map(|interrupted_item| {
                let turn_key = last["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("passive");
                let item_key = interrupted_item["id"].as_str().unwrap_or("tool");
                (
                    format!("{turn_key}:passive-restart-interrupted:{item_key}"),
                    false,
                )
            })
    }
}

impl Antigravity {
    /// 仅测试用：打开独立测试目录内的真实 SQLite `SessionStoreBridge` 并构造 Antigravity 引擎（直走唯一生产构造路径）。
    #[cfg(test)]
    pub(crate) fn open_for_test(directory: &Path) -> anyhow::Result<Arc<Self>> {
        let bridge =
            Arc::new(crate::session_store_bridge::SessionStoreBridge::open_in_dir(directory)?);
        Self::new_with_session_store(directory, bridge)
    }

    /// ARCH-R02 复核补充：启动期两库崩溃窗口一次性对账（`session-store.db` 已提交、`harness.db` 元数据未写之间进程退出）。
    ///
    /// 权威裁决规则：
    /// 1. 已确认删除（主存档 `deleted == true` 或 `deletions` 存在有效删除屏障）的会话绝不复活，且绝不删除任何一边的数据；
    /// 2. 其余会话的正文与最新轮次状态以已提交 `session-store.db` WAL 为准：
    ///    - 若新建会话仅落盘 `session-store.db`、尚未写入 `harness.db`，则从 `session_meta` 与末轮快照重建元数据条目进列表；
    ///    - 若已有会话在 `session-store.db` 拥有更新的 `updated_at_ms` 或末轮状态/结果与 `harness.db` 不一致，则同步推进
    ///      `updated_at` 与 `last_turn_outcome`，并清空重启后失效的 `active_turn_id`；
    ///    - 若 SQLite 末轮为 `inProgress`（或含未收敛被动项），返回需强制 `eager` 加载的会话 ID 集合，交由启动中断收尾归一化。
    fn reconcile_saved_from_session_store(
        saved: &mut SavedStore,
        deletions: &crate::session_deletion::Store,
        session_store: &crate::session_store_bridge::SessionStoreBridge,
    ) -> (HashSet<String>, bool) {
        let mut recovery_eager_ids = HashSet::new();
        let mut metadata_changed = false;
        let Ok(snapshots) = session_store.list_backend_recovery_snapshots_blocking("antigravity")
        else {
            return (recovery_eager_ids, false);
        };
        if snapshots.is_empty() {
            return (recovery_eager_ids, false);
        }
        let existing_configs: HashMap<String, EnvConfig> = saved
            .conversations
            .values()
            .map(|c| (c.config.instance_id(), c.config.clone()))
            .collect();
        for snap in snapshots {
            let sid = snap.meta.session_id.clone();
            if !Self::owns_id(&sid) {
                continue;
            }
            let meta_updated_at = u64::try_from(snap.meta.updated_at_ms.max(0)).unwrap_or(0);
            let meta_created_at = u64::try_from(snap.meta.created_at_ms.max(0)).unwrap_or(0);
            let last_turn_val = snap.last_turn.as_ref().map(|t| t.as_internal_turn());
            let last_status = last_turn_val
                .as_ref()
                .and_then(|t| elves_protocol_types::TurnRef::new(t).status_str())
                .or(snap.last_turn_status.as_deref())
                .unwrap_or("");
            let has_lingering_passive = last_turn_val.as_ref().is_some_and(|t| {
                t["items"].as_array().is_some_and(|items| {
                    items.iter().any(|it| {
                        it["status"] == "inProgress" && it["type"] != "collabAgentToolCall"
                    })
                })
            });
            let needs_interrupt_recovery = last_status == "inProgress" || has_lingering_passive;
            let derived_outcome = last_turn_val.as_ref().map(|t| {
                encode_cached_outcome(crate::service_history::latest_turn_outcome(
                    std::slice::from_ref(t),
                    false,
                ))
            });

            if let Some(existing) = saved.conversations.get_mut(&sid) {
                if existing.deleted {
                    continue;
                }
                let inst_id = existing.config.instance_id();
                if !existing.native_id.is_empty()
                    && deletions.barrier(&inst_id, &existing.native_id).is_err()
                {
                    continue;
                }
                let meta_newer = meta_updated_at > existing.updated_at;
                if meta_newer {
                    existing.updated_at = meta_updated_at;
                    metadata_changed = true;
                }
                if existing.title.is_empty() && !snap.meta.title.is_empty() {
                    existing.title = snap.meta.title.clone();
                    metadata_changed = true;
                }
                if existing.native_id.is_empty() && !snap.meta.native_id.is_empty() {
                    existing.native_id = snap.meta.native_id.clone();
                    metadata_changed = true;
                }
                if needs_interrupt_recovery {
                    recovery_eager_ids.insert(sid);
                } else if let Some(outcome) = derived_outcome
                    && (meta_newer
                        || existing.active_turn_id.is_some()
                        || existing.last_turn_outcome != outcome)
                {
                    existing.last_turn_outcome = outcome;
                    metadata_changed = true;
                }
            } else {
                if !snap.meta.native_id.is_empty()
                    && deletions
                        .barrier(&snap.meta.instance_id, &snap.meta.native_id)
                        .is_err()
                {
                    continue;
                }
                let config = existing_configs
                    .get(&snap.meta.instance_id)
                    .cloned()
                    .unwrap_or_default();
                let title = if snap.meta.title.is_empty() {
                    "新会话".to_owned()
                } else {
                    snap.meta.title.clone()
                };
                if needs_interrupt_recovery {
                    recovery_eager_ids.insert(sid.clone());
                }
                let recovered = Conversation {
                    backend: antigravity_backend(),
                    id: sid.clone(),
                    native_id: snap.meta.native_id.clone(),
                    project_id: Value::Null,
                    cwd: String::new(),
                    linux_cwd: String::new(),
                    config,
                    title,
                    model: String::new(),
                    effort: String::new(),
                    permission_mode: Some("default".into()),
                    permission_revision: 0,
                    available_modes: vec![
                        "default".into(),
                        "accept-edits".into(),
                        "auto".into(),
                        "bypassPermissions".into(),
                    ],
                    created_at: if meta_created_at > 0 {
                        meta_created_at
                    } else {
                        meta_updated_at
                    },
                    updated_at: meta_updated_at,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: false,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: 0,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: format!("agy-head-{}", snap.meta.turn_count.max(0)),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    supports_native_fork_history: None,
                    supports_native_side: None,
                    forked_from: None,
                    side: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    last_turn_outcome: derived_outcome.unwrap_or(Value::Null),
                    turns: SharedTurns::default(),
                };
                saved.conversations.insert(sid, recovered);
                metadata_changed = true;
            }
        }
        (recovery_eager_ids, metadata_changed)
    }

    /// 构造 Antigravity 引擎并挂载必填 `session_store`（ARCH-R02 阶段 C / ARCH-R12）：
    /// 重启期对活跃/排队 `eager` 会话优先从 SQLite WAL 还原最新轮次完成中断收尾，
    /// 仅当 SQLite 尚未入库时才惰性回退只读旧 `{id}.json`（绝不删除或截断既有用户旧文件；用户要求计划退役版本：v0.1.5）。
    pub(crate) fn new_with_session_store(
        directory: &Path,
        session_store: Arc<crate::session_store_bridge::SessionStoreBridge>,
    ) -> anyhow::Result<Arc<Self>> {
        Self::new_with_session_store_and_logger(
            directory,
            session_store,
            crate::diagnostic_log::DiagnosticLogger::default(),
        )
    }

    pub(crate) fn new_with_session_store_and_logger(
        directory: &Path,
        session_store: Arc<crate::session_store_bridge::SessionStoreBridge>,
        diagnostic_logger: crate::diagnostic_log::DiagnosticLogger,
    ) -> anyhow::Result<Arc<Self>> {
        let storage = crate::storage::Database::open(directory)?;
        let mut saved: SavedStore = storage.load(crate::storage::Domain::Antigravity)?;
        let turns_dir = directory.join(TURNS_DIR);
        let deletions = crate::session_deletion::Store::new(directory, "antigravity")?;
        let (recovery_eager_ids, mut metadata_changed) =
            Self::reconcile_saved_from_session_store(&mut saved, &deletions, &session_store);
        let turn_cache = crate::turn_cache::BoundedTurnCache::with_configured_limit();
        // ARCH-R02 阶段 C / MEM-001 M1：启动期仅对重启前活跃、含排队消息或两库崩溃对账需中断收尾的极少数会话立即加载；
        // 其余已完结历史会话一律挂载轻量 `TurnSlot`（0 字节读盘、0 字节 JSON 解析），并可随 LRU 预算自由驱逐。
        for conversation in saved.conversations.values_mut() {
            conversation.remote_queue.recover();
            let eager = conversation.active_turn_id.is_some()
                || !conversation.remote_queue.messages.is_empty()
                || recovery_eager_ids.contains(&conversation.id);
            let turn_file = turns_dir.join(format!("{}.json", conversation.id));
            if conversation.turns.is_empty() {
                if eager {
                    let from_sqlite = session_store
                        .load_session_turns_hydrated_blocking(&conversation.id)
                        .ok()
                        .flatten();
                    if let Some(turns) = from_sqlite {
                        conversation.turns = turns.into();
                    } else if turn_file.is_file()
                        && let Ok(bytes) = std::fs::read(&turn_file)
                        && let Ok(turns) = serde_json::from_slice::<Vec<Value>>(&bytes)
                    {
                        conversation.turns = turns.into();
                    } else {
                        conversation.turns = SharedTurns::unloaded_with_cache(
                            conversation.id.clone(),
                            turn_file.clone(),
                            conversation.native_id.clone(),
                            &turn_cache,
                            &session_store,
                        );
                    }
                } else {
                    conversation.turns = SharedTurns::unloaded_with_cache(
                        conversation.id.clone(),
                        turn_file.clone(),
                        conversation.native_id.clone(),
                        &turn_cache,
                        &session_store,
                    );
                }
            }
            if conversation.turns.is_loaded() {
                let native_id = conversation.native_id.clone();
                let interrupted_outcome =
                    normalize_loaded_turns(conversation.turns.untracked_arcs_mut(), &native_id);
                if let Some((pause_key, main_interrupted)) = interrupted_outcome.as_ref()
                    && !conversation.remote_queue.messages.is_empty()
                {
                    let reason = if *main_interrupted {
                        "服务曾重启，上一轮已中断，队列已暂停；请核对后手动重试"
                    } else {
                        "服务曾重启，被动续跑中的工具未确认完成，队列已暂停；请核对后手动重试"
                    };
                    conversation.remote_queue.pause_for_error(pause_key, reason);
                }
                if conversation.edit_history_head.is_empty() {
                    conversation.edit_history_head =
                        format!("agy-head-{}", conversation.turns.len());
                }
                // 对已加载会话同步补齐持久化末轮摘要索引，确保失败会话红三角与异常保护立即可用。
                let mut keep_unmirrored = interrupted_outcome.is_some();
                if let Some(loaded) = conversation.turns.loaded_arc() {
                    conversation.last_turn_outcome = encode_cached_outcome(
                        crate::service_history::latest_turn_outcome(&loaded, false),
                    );
                    if interrupted_outcome.is_some() {
                        metadata_changed = true;
                        if session_store
                            .commit_startup_normalized_turns_blocking(
                                Self::build_session_store_meta(conversation),
                                &loaded,
                            )
                            .is_ok()
                        {
                            let _ = conversation.turns.take_mirror_dirty();
                            keep_unmirrored = false;
                        }
                    }
                }
                if !keep_unmirrored {
                    let _ = conversation.turns.take_mirror_dirty();
                }
                conversation.turns.seed_into_slot(
                    &conversation.id,
                    turn_file,
                    conversation.native_id.clone(),
                    &turn_cache,
                    &session_store,
                    keep_unmirrored,
                );
            }
            if conversation.active_turn_id.take().is_some() {
                metadata_changed = true;
            }
            conversation.passive_wakeup.clear_active();
            conversation.compaction = json!({ "state": "idle" });
            // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 仅在当轮执行期有效；服务重启时已中断该轮，
            // 直接清空单轮运行态目标，不再恢复或伪造为 paused 状态。
            conversation.goal = Value::Null;
            // 服务重启后临时侧边不可继续执行：立即标为 closed/expired 隐藏并停止队列，防止被后台发现复活为主会话；
            // 但若存在待核对（pending）永久删除屏障，保留原状态交由删除核对流程收敛，不篡改待核对现场。
            if let Some(side) = conversation.side.as_mut()
                && side.ephemeral
                && !conversation.deleted
            {
                let inst_id = conversation.config.instance_id();
                let blocked_by_deletion = (!conversation.native_id.is_empty()
                    && deletions
                        .barrier(&inst_id, &conversation.native_id)
                        .is_err())
                    || conversation
                        .superseded_native_ids
                        .iter()
                        .any(|old| deletions.barrier(&inst_id, old).is_err());
                if !blocked_by_deletion {
                    side.closed = true;
                    side.expired = true;
                    conversation.unread = false;
                    conversation.remote_queue = queue::AntigravityQueue::default();
                }
            }
        }
        if metadata_changed {
            // 仅在崩溃窗口对账或启动中断收尾确实修正了元数据时，一次性将对齐后的元数据写回 `harness.db`。
            let _ = storage.write(crate::storage::Domain::Antigravity, &saved);
        }
        let deferred_deletion_notify = Arc::new(tokio::sync::Notify::new());
        let acp_pool = acp_pool::AcpPool::new(deferred_deletion_notify.clone());
        let catalog_store = crate::model_catalog_cache::InstanceCatalogStore::new(
            storage.clone(),
            "antigravity",
            CATALOG_TTL,
        );
        let service = Arc::new_cyclic(|weak| Self {
            weak: weak.clone(),
            directory: directory.to_owned(),
            storage,
            storage_failed: AtomicBool::new(false),
            deletions,
            saved: SavedSlot::new(saved),
            runtimes: Mutex::new(HashMap::new()),
            acp_pool,
            deferred_deletion_notify,
            locks: Mutex::new(HashMap::new()),
            requests: Mutex::new(HashMap::new()),
            catalog_store,
            command_catalogs: Mutex::new(HashMap::new()),
            auth_failure_cooldowns: Mutex::new(HashMap::new()),
            login_watch_until: std::sync::Mutex::new(HashMap::new()),
            login_watch_seq: AtomicU64::new(0),
            tier_change_reprobe_at: std::sync::Mutex::new(HashMap::new()),
            pending_quota_probes: std::sync::Mutex::new(HashMap::new()),
            pending_local_quota_scans: std::sync::Mutex::new(HashSet::new()),
            skills_refresh_inflight: std::sync::Mutex::new(HashSet::new()),
            fork_support: Mutex::new(HashMap::new()),
            fork_history_support: Mutex::new(HashMap::new()),
            side_support: Mutex::new(HashMap::new()),
            side_presence: std::sync::Mutex::new(sides::SidePresenceTracker::default()),
            discoveries: Mutex::new(HashMap::new()),
            discovery_inflight: Arc::new(std::sync::Mutex::new(HashSet::new())),
            usage_cache: Mutex::new(HashMap::new()),
            quota_usage_cache: Mutex::new(HashMap::new()),
            quota_version_epoch: AtomicU64::new(0),
            quota_tui: quota_tui::Pool::default(),
            quota_identities: Mutex::new(HashMap::new()),
            quota_snapshots: crate::quota_snapshot::Snapshots::new(directory),
            local_quota_cache: Mutex::new(HashMap::new()),
            subagent_scan_seq: AtomicU64::new(0),
            subagent_inflight: std::sync::Mutex::new(HashMap::new()),
            subagent_discovery_cache: Mutex::new(HashMap::new()),
            live_subagent_binds: std::sync::Mutex::new(HashMap::new()),
            subagent_bind_scans: std::sync::Mutex::new(HashMap::new()),
            syncing_discovered: Mutex::new(HashSet::new()),
            transcript_sync_inflight: std::sync::Mutex::new(HashMap::new()),
            owned_sessions: Arc::new(OwnedSessionTracker::default()),
            read_occupancy_cache: Arc::new(std::sync::Mutex::new(HashMap::new())),
            sidebar_wsl_occupancy_cache: Arc::new(std::sync::Mutex::new(HashMap::new())),
            sidebar_wsl_occupancy_refreshing: Arc::new(std::sync::Mutex::new(HashSet::new())),
            read_occupancy_cache_epoch: Arc::new(AtomicU64::new(0)),
            read_occupancy_inflight: std::sync::Mutex::new(HashMap::new()),
            occupancy_log_throttle: std::sync::Mutex::new(HashMap::new()),
            controller: OnceLock::new(),
            diagnostic_logger,
            session_store,
            turn_cache,
            accepting: AtomicBool::new(true),
            lifecycle_gate: RwLock::new(()),
            epoch: format!("antigravity-{}", uuid::Uuid::new_v4()),
            request_revision: AtomicU64::new(0),
            prompt_confirmations: Mutex::new(HashMap::new()),
            passive_settle_gen: std::sync::Mutex::new(HashMap::new()),
            turn_superseded_prompts: std::sync::Mutex::new(HashMap::new()),
            turn_steering_promoters: std::sync::Mutex::new(HashMap::new()),
            #[cfg(test)]
            published_events: std::sync::Mutex::new(Vec::new()),
            #[cfg(test)]
            test_gemini_root: std::sync::Mutex::new(None),
            #[cfg(test)]
            test_running_wsl: std::sync::Mutex::new(None),
            #[cfg(test)]
            test_passive_watchdog_override: std::sync::Mutex::new(None),
            #[cfg(test)]
            test_rewind_override: std::sync::Mutex::new(None),
        });
        let weak_for_evict = Arc::downgrade(&service);
        service.turn_cache.set_eviction_hook(Arc::new(move || {
            if let Some(svc) = weak_for_evict.upgrade() {
                svc.saved.refresh_published_after_evict();
            }
        }));
        Ok(service)
    }

    pub(crate) fn is_storage_failed(&self) -> bool {
        self.storage_failed.load(Ordering::Acquire)
    }

    pub(crate) fn diagnostic_logger(&self) -> &crate::diagnostic_log::DiagnosticLogger {
        &self.diagnostic_logger
    }

    /// 暴露有界正文缓存供诊断统计与测试验证。
    #[allow(dead_code)]
    pub(crate) fn turn_cache(&self) -> &Arc<crate::turn_cache::BoundedTurnCache> {
        &self.turn_cache
    }

    /// 内存观测统计（MEM-001 M5）：零锁竞争汇报 Antigravity 正文有界缓存字节、上限、已载会话数与驱逐次数。
    pub(crate) fn memory_stats(&self) -> Value {
        let cache = self.turn_cache.stats();
        let snap = self.saved.read_snapshot();
        let conversations = snap.conversations.len();
        let active_conversations = snap.conversations.values().filter(|c| !c.deleted).count();
        json!({
            "conversations": conversations,
            "activeConversations": active_conversations,
            "turnCacheLoadedSessions": cache.loaded_sessions,
            "turnCacheBytes": cache.total_bytes,
            "turnCacheMaxBytes": cache.max_bytes,
            "turnCacheEvictions": cache.evictions,
        })
    }

    pub(crate) fn attach(self: &Arc<Self>, controller: Weak<HarnessController>) {
        let _ = self.controller.set(controller);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let weak = Arc::downgrade(self);
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(750));
            loop {
                interval.tick().await;
                let Some(service) = weak.upgrade() else {
                    break;
                };
                if !service.is_accepting() {
                    break;
                }
                service.drain_queues().await;
            }
        });
        #[cfg(not(test))]
        self.spawn_runtime_reclaimer(&runtime);
        #[cfg(not(test))]
        self.spawn_deferred_deletion_worker(&runtime);
        #[cfg(not(test))]
        self.spawn_catalog_warmup(&runtime);
        #[cfg(not(test))]
        self.spawn_outcome_backfill(&runtime);
        // 用户要求（2026-12-05）：启动程序时自动更新一次 agy，之后在实例空闲时再更新（详见 `agy_update`）。
        // 单元测试里不启动，避免在开发机上真的执行 `agy update`；运维可设 `ELVES_AGY_UPDATE=off` 整体关闭。
        #[cfg(not(test))]
        if !std::env::var("ELVES_AGY_UPDATE").is_ok_and(|value| value.eq_ignore_ascii_case("off")) {
            let weak = Arc::downgrade(self);
            runtime.spawn(async move {
                // 让服务先完成启动，不与启动期的探测争抢。
                tokio::time::sleep(UPDATE_STARTUP_DELAY).await;
                loop {
                    let Some(service) = weak.upgrade() else {
                        break;
                    };
                    if !service.is_accepting() {
                        break;
                    }
                    let wait = service.run_update_pass().await;
                    drop(service);
                    tokio::time::sleep(wait).await;
                }
            });
        }
    }

    /// 周期回收空闲的会话进程；单元测试里不启动，测试直接调用 `reclaim_runtimes`。
    #[cfg(not(test))]
    fn spawn_runtime_reclaimer(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let weak = Arc::downgrade(self);
        runtime.spawn(async move {
            let policy = runtime_reclaim::ReclaimPolicy::default();
            loop {
                tokio::time::sleep(RECLAIM_SWEEP_INTERVAL).await;
                let Some(service) = weak.upgrade() else {
                    break;
                };
                if !service.is_accepting() {
                    break;
                }
                service.reclaim_runtimes(&policy).await;
                service
                    .reclaim_idle_ephemeral_sides(sides::EPHEMERAL_SIDE_IDLE_LIMIT)
                    .await;
                // 路线 2 定时兜底：每 30 秒通过统一延迟清盘入口复查延迟删盘队列与暂缓清盘的临时侧边残留。
                let _ = service.sweep_deferred_native_cleanups().await;
            }
        });
    }

    /// 路线 2 事件驱动 + 启动恢复补删任务：
    /// 启动后立即补删跨重启遗留的 `deferred` 记录；运行期间每当 `Draining` 共享宿主退出释放 `.db` 句柄时即时唤醒补删。
    #[cfg(not(test))]
    fn spawn_deferred_deletion_worker(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let weak = Arc::downgrade(self);
        let notify = self.deferred_deletion_notify.clone();
        runtime.spawn(async move {
            if let Some(service) = weak.upgrade()
                && service.is_accepting()
            {
                let _ = service.sweep_deferred_native_cleanups().await;
            }
            loop {
                notify.notified().await;
                // 短暂合并同一批宿主退出事件，等待 OS 句柄彻底释放。
                tokio::time::sleep(Duration::from_millis(80)).await;
                let Some(service) = weak.upgrade() else {
                    break;
                };
                if !service.is_accepting() {
                    break;
                }
                let _ = service.sweep_deferred_native_cleanups().await;
            }
        });
    }

    /// 一轮 agy 更新检查，返回调度器下次再看的等待时间。
    /// 逐个实例用 `agy_update::check` 判断：没到期就记下剩余时间；到期但被挡住（有会话进程、刚用过、WSL 没运行）
    /// 就稍后本地复查；可以更新的，先关闭该实例的额度监控（它会一直挡着更新）再执行 `agy update`。
    #[cfg(not(test))]
    async fn run_update_pass(self: &Arc<Self>) -> Duration {
        let Some(controller) = self.controller.get().and_then(Weak::upgrade) else {
            return agy_update::clamp_wait(None);
        };
        // 只更新用户在「设置 → 会话实例」里显式启用的实例，默认关闭的不替用户更新。
        let enabled = controller
            .engines
            .shared_settings()
            .enabled_antigravity_instance_ids()
            .await;
        if enabled.is_empty() {
            return agy_update::clamp_wait(None);
        }
        let environments = super::preferences::detect(&controller.state_dir, false).await;
        // 用户要求（2026-12-06）：支持在「设置 → 会话实例」按实例禁用自动升级；
        // 开启后跳过该实例的启动与空闲自动更新调度，子进程仍保留 AGY_CLI_DISABLE_AUTO_UPDATE=true 防止弹窗。
        let disabled_auto_update =
            super::instance_settings::disabled_auto_update_instances(&controller.state_dir);
        let configs = update_targets(
            &super::instances::catalog(&environments),
            &enabled,
            &disabled_auto_update,
        );
        // 只有存在到期的 WSL 实例时才查询运行中的发行版，避免白白启动 wsl.exe。
        let running = if configs
            .iter()
            .any(|config| !config.is_local() && agy_update::is_due(config))
        {
            super::preferences::running_wsl_distributions().await
        } else {
            Vec::new()
        };
        let mut earliest: Option<Duration> = None;
        for config in &configs {
            if !self.is_accepting() {
                break;
            }
            let gate = agy_update::check(config, &running);
            let mut wake = gate.wake_after();
            if let agy_update::Gate::Ready(trigger) = gate {
                let instance_id = config.instance_id();
                self.quota_tui.close_instance(&instance_id).await;
                match agy_update::try_update(config, trigger).await {
                    Some(outcome) => {
                        if outcome == agy_update::UpdateOutcome::Updated {
                            self.invalidate_version_caches(&instance_id).await;
                            crate::instance_settings::runtime::invalidate_antigravity_version_cache(
                                &instance_id,
                            )
                            .await;
                        }
                        // 更新（或失败退避）已经改写了下次时间，下一轮再看。
                        wake = agy_update::clamp_wait(None);
                    }
                    // 辅助进程恰好占着租约，没抢到写租约，稍后重试。
                    None => {}
                }
            }
            earliest = Some(earliest.map_or(wake, |current| current.min(wake)));
        }
        agy_update::clamp_wait(earliest)
    }

    /// 服务启动后错峰空闲预热已启用 Antigravity 实例的模型目录（延迟 6 秒，避免与首屏探测争抢）。
    /// 仅对本机或当前已运行的 WSL 实例执行（循环内逐项实时核对，绝不唤醒已停止的 WSL 发行版），
    /// 纳入 `catalog_refreshing` 单飞去重，已有新鲜内存/磁盘缓存时直接跳过。
    #[cfg(not(test))]
    /// 一次性低优先级后台回填旧版存档缺失的 `last_turn_outcome` 摘要：
    /// 仅在存在 `decode_cached_outcome == None` 的旧存档冷会话时触发；只读扫描侧文件计算摘要并丢弃正文（不常驻内存），
    /// 一次性写回 SQLite 后以后所有重启保持 0 读盘且永不丢失红三角与异常保护。
    #[cfg(not(test))]
    fn spawn_outcome_backfill(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let missing: Vec<(String, String, PathBuf)> = {
            let snapshot = self.saved.read_snapshot();
            let turns_dir = self.directory.join(TURNS_DIR);
            snapshot
                .conversations
                .values()
                .filter(|c| !c.deleted && decode_cached_outcome(&c.last_turn_outcome).is_none())
                .map(|c| {
                    (
                        c.id.clone(),
                        c.native_id.clone(),
                        turns_dir.join(format!("{}.json", c.id)),
                    )
                })
                .collect()
        };
        if missing.is_empty() {
            return;
        }
        let weak = Arc::downgrade(self);
        runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            let Some(service) = weak.upgrade() else {
                return;
            };
            if !service.is_accepting() {
                return;
            }
            let bridge = Arc::clone(&service.session_store);
            let computed = tokio::task::spawn_blocking(move || {
                let mut outcomes = Vec::with_capacity(missing.len());
                for (id, native_id, path) in missing {
                    let sqlite_turns = bridge
                        .load_session_turns_hydrated_blocking(&id)
                        .ok()
                        .flatten();
                    let encoded = if let Some(mut turns) = sqlite_turns {
                        let _ = normalize_loaded_turns(&mut turns, &native_id);
                        Some(encode_cached_outcome(
                            crate::service_history::latest_turn_outcome(&turns, false),
                        ))
                    } else {
                        match std::fs::read(&path) {
                            Ok(bytes) => match serde_json::from_slice::<Vec<Value>>(&bytes) {
                                Ok(mut turns) => {
                                    let _ = normalize_loaded_turns(&mut turns, &native_id);
                                    Some(encode_cached_outcome(
                                        crate::service_history::latest_turn_outcome(&turns, false),
                                    ))
                                }
                                Err(_) => Some(encode_cached_outcome(Value::Null)),
                            },
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                                Some(encode_cached_outcome(Value::Null))
                            }
                            // 瞬时 IO 占锁错误跳过本次回填，留待下次重启或按需访问处理。
                            Err(_) => None,
                        }
                    };
                    if let Some(value) = encoded {
                        outcomes.push((id, value));
                    }
                }
                outcomes
            })
            .await
            .unwrap_or_default();
            if computed.is_empty() || !service.is_accepting() {
                return;
            }
            let mut changed = false;
            let mut found_failed = false;
            let mut saved = service.saved.lock().await;
            for (id, encoded) in computed {
                if let Some(c) = saved.conversations.get_mut(&id)
                    && decode_cached_outcome(&c.last_turn_outcome).is_none()
                {
                    if crate::service_history::turn_outcome_is_failed(&encoded) {
                        found_failed = true;
                    }
                    c.last_turn_outcome = encoded;
                    changed = true;
                }
            }
            if changed {
                let _ = service.persist_locked(&mut saved, None).await;
            }
            drop(saved);
            if found_failed
                && let Some(controller) = service.controller.get().and_then(Weak::upgrade)
            {
                controller.publish_event(json!({
                    "method": "remote/sidebarChanged",
                    "params": { "reason": "antigravityOutcomeBackfill" }
                }));
            }
        });
    }

    fn spawn_catalog_warmup(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let weak = Arc::downgrade(self);
        runtime.spawn(async move {
            tokio::time::sleep(Duration::from_secs(6)).await;
            let Some(service) = weak.upgrade() else {
                return;
            };
            if !service.is_accepting() {
                return;
            }
            let Some(controller) = service.controller.get().and_then(Weak::upgrade) else {
                return;
            };
            let enabled = controller
                .engines
                .shared_settings()
                .enabled_antigravity_instance_ids()
                .await;
            if enabled.is_empty() {
                return;
            }
            let environments = super::preferences::detect(&controller.state_dir, false).await;
            let targets: Vec<EnvConfig> = super::instances::catalog(&environments)
                .into_iter()
                .filter(|instance| {
                    instance.backend == "antigravity"
                        && instance.ready
                        && enabled.iter().any(|id| id == &instance.id)
                })
                .map(|instance| EnvConfig {
                    distribution: instance.distribution,
                    user: instance.user,
                    executable: instance.executable,
                })
                .collect();
            for config in targets {
                if !service.is_accepting() {
                    break;
                }
                if !config.is_local() && !service.is_wsl_running(&config.distribution).await {
                    continue;
                }
                let inst_id = config.instance_id();
                if service.catalog_store.get_fresh(&inst_id).await.is_some() {
                    continue;
                }
                if let Some((_, true)) = service
                    .catalog_store
                    .restore_from_disk(&inst_id, CachedCatalog::from_persisted)
                    .await
                {
                    continue;
                }
                let Some(_refresh_guard) = service.catalog_store.try_begin_refresh(inst_id) else {
                    continue;
                };
                let _ = service
                    .probe_catalog_with_options(&config, "", false, false)
                    .await;
            }
        });
    }

    /// agy 更新成功后，通过统一 `catalog_store` 在持 L1 锁内同步推进目录代次与版本代次、对模型目录做软失效
    /// （保留旧列表供立即展示并强制后台重探），同时作废命令清单、分支/侧边能力与 `agy usage` 子命令支持标记。
    async fn invalidate_version_caches(&self, instance_id: &str) {
        self.catalog_store
            .soft_invalidate(instance_id, || {
                self.quota_version_epoch
                    .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            })
            .await;
        self.command_catalogs
            .lock()
            .await
            .retain(|(instance, _), _| instance != instance_id);
        self.auth_failure_cooldowns.lock().await.remove(instance_id);
        self.fork_support.lock().await.remove(instance_id);
        self.fork_history_support.lock().await.remove(instance_id);
        self.side_support.lock().await.remove(instance_id);
        {
            let mut saved = self.saved.lock().await;
            for conv in saved.conversations.values_mut() {
                if !conv.deleted && conv.config.instance_id() == instance_id {
                    conv.supports_native_fork = None;
                    conv.supports_native_fork_history = None;
                    conv.supports_native_side = None;
                }
            }
        }
        {
            let mut cache = self.quota_usage_cache.lock().await;
            if let Some(entry) = cache.get_mut(instance_id) {
                entry.cli_usage_unsupported = false;
                entry.cli_login_status_unsupported = false;
            }
        }
    }

    /// 返回指定 Antigravity 实例当前正在执行、压缩中、存在未落定后台命令或等待审批/在途 RPC 的活跃会话数量（不含真正空闲进程）。
    /// 使用无锁 `read_snapshot()`，避免在设置页读取路径上被持久化写锁阻塞。
    pub(crate) async fn active_session_count(&self, instance_id: &str) -> usize {
        let waiting_ids: HashSet<String> = self
            .requests
            .lock()
            .await
            .iter()
            .filter(|(_, map)| !map.is_empty())
            .map(|(id, _)| id.clone())
            .collect();
        let runtime_snapshot: HashMap<String, Arc<ActiveRuntime>> = self
            .runtimes
            .lock()
            .await
            .iter()
            .map(|(id, rt)| (id.clone(), rt.clone()))
            .collect();
        let saved = self.saved.read_snapshot();
        let mut active = 0usize;
        for c in saved
            .conversations
            .values()
            .filter(|c| c.can_accept_runtime_write() && c.config.instance_id() == instance_id)
        {
            if c.active() || c.compacting() || waiting_ids.contains(&c.id) {
                active += 1;
                continue;
            }
            // 未落定后台命令、待答询问与在途 RPC 仅在存在存活的 ACP 运行时进程时才占用可执行文件；
            // 已过期回收或进程重启后残留的历史 turns 不能永久锁死后续升级（与 runtime_reclaim.rs 一致）。
            if let Some(rt) = runtime_snapshot.get(&c.id)
                && rt.client.is_live()
            {
                let has_unsettled = c.has_pending_native_wait();
                if has_unsettled
                    || rt.has_pending_elicitation()
                    || rt.has_in_flight_requests().await
                {
                    active += 1;
                }
            }
        }
        active
    }

    /// 手动升级前安全回收真正空闲的 ACP 进程与额度监控终端（遵循 `runtime_reclaim` 的锁序与优雅退出流程，
    /// 绝不强杀活跃、等待审批、有在途 RPC 或存在未落定后台命令的会话），并短暂等待已关闭进程的 stdout
    /// 读取任务释放 `AgyProcessLease`，避免假性 409 竞态。
    pub(crate) async fn prepare_manual_upgrade(&self, instance_id: &str) -> Result<(), usize> {
        self.quota_tui.close_instance(instance_id).await;
        let waiting_ids: HashSet<String> = self
            .requests
            .lock()
            .await
            .iter()
            .filter(|(_, map)| !map.is_empty())
            .map(|(id, _)| id.clone())
            .collect();
        let runtime_snapshot: Vec<(String, Arc<ActiveRuntime>)> = self
            .runtimes
            .lock()
            .await
            .iter()
            .map(|(id, rt)| (id.clone(), rt.clone()))
            .collect();
        let idle_candidates: Vec<(String, Arc<ActiveRuntime>)> = {
            let saved = self.saved.read_snapshot();
            runtime_snapshot
                .into_iter()
                .filter(|(id, rt)| {
                    rt.client.is_live()
                        && saved.conversations.get(id).is_some_and(|c| {
                            let has_unsettled = c.has_pending_native_wait();
                            !c.deleted
                                && c.config.instance_id() == instance_id
                                && !c.active()
                                && !c.compacting()
                                && !waiting_ids.contains(id)
                                && !has_unsettled
                        })
                })
                .collect()
        };
        for (id, candidate_rt) in idle_candidates {
            let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
                continue;
            };
            let lock = self.lock(&id).await;
            let Ok(_guard) = lock.try_lock() else {
                continue;
            };
            if let IdleDetachOutcome::Detached {
                runtime: rt,
                closing_lease,
                ..
            } = self
                .try_detach_idle_runtime(
                    &id,
                    IdleDetachSpec {
                        expected_runtime: Some(&candidate_rt),
                        protect_unsettled_command: true,
                        lease_reason: "manual_upgrade_reclaim",
                    },
                    |_| true,
                    |_| true,
                )
                .await
            {
                let _ = spawn_close_runtime_with_lease(
                    self.acp_pool.clone(),
                    rt,
                    closing_lease,
                    CloseRuntimeMode::SessionCloseThenGraceful(std::time::Duration::from_secs(5)),
                )
                .await;
            }
        }
        // 分离完空闲会话后，优雅关闭该实例所有已无活跃会话的共享宿主（含热待机中的 Active 与 Draining），
        // 并显式等待处于 `Closing` 退出窗口的宿主完成 OS 退出，释放 `AgyProcessLease` 供手动升级立即进行；
        // 仍有活跃会话的宿主不受影响。
        for host in self.acp_pool.snapshot_non_exited_hosts() {
            if host.key.instance_id != instance_id {
                continue;
            }
            let closed_here = if host.state() == acp_pool::HostState::Closing {
                false
            } else {
                self.acp_pool
                    .try_close_host_if_empty(
                        host.clone(),
                        std::time::Duration::from_secs(5),
                        false,
                        Duration::ZERO,
                    )
                    .await
            };
            // 若调用前已处于 `Closing`，或在进入 `try_close_host_if_empty` 锁前被后台 `draining_empty` 抢先置为 `Closing`，
            // 统一等待 `exited_watch()` 完成 OS 退出，避免漏等 3~5s 退出窗口导致手动升级误报租约占用。
            if !closed_here && host.state() == acp_pool::HostState::Closing {
                let mut exited = host.client.exited_watch();
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    exited.wait_for(|done| *done),
                )
                .await;
            }
        }
        // `AgyProcessLease` 由 ACP stdout 读取任务持有，在进程退出后读到 EOF 才异步释放；
        // 无活跃会话但租约尚未归零时短暂轮询等待，避免刚回收空闲进程就被误判为占用。
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let active = self.active_session_count(instance_id).await;
            let leases = agy_update::session_leases_count(instance_id);
            let blocking = active.max(leases);
            if blocking == 0 {
                return Ok(());
            }
            if active > 0 || std::time::Instant::now() >= deadline {
                return Err(blocking);
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    }

    pub(crate) async fn finish_manual_upgrade(&self, instance_id: &str, upgraded: bool) {
        if upgraded {
            self.invalidate_version_caches(instance_id).await;
        }
    }

    pub(crate) fn is_accepting(&self) -> bool {
        self.accepting.load(Ordering::Acquire)
            && !self
                .controller
                .get()
                .and_then(Weak::upgrade)
                .is_some_and(|c| c.tunnel.is_closing())
    }

    pub(crate) async fn release(self: &Arc<Self>) {
        self.accepting.store(false, Ordering::Release);
        // 正在执行的 `agy update` 随服务退出会被结束；给它有限的时间收尾，避免恰好在替换文件时被打断。
        // 单元测试里不等：更新状态是进程级全局的，并行用例的假更新会把无关的关停用例拖慢；
        // 等待逻辑本身由 `agy_update` 的单测覆盖。
        #[cfg(not(test))]
        let _ = agy_update::wait_for_running_updates(Duration::from_secs(10)).await;
        self.quota_tui.close().await;
        let _gate = self.lifecycle_gate.write().await;
        let active: Vec<Arc<ActiveRuntime>> =
            self.runtimes.lock().await.drain().map(|(_, v)| v).collect();
        for runtime in active {
            if runtime.host.is_none() {
                let _ = runtime
                    .client
                    .session_close(&runtime.native_session_id)
                    .await;
                runtime.client.close().await;
            }
        }
        self.acp_pool.shutdown_all(Duration::from_secs(5)).await;
        self.requests.lock().await.clear();
    }

    fn publish(&self, event: Value) {
        let side_parent_notify = event["method"]
            .as_str()
            .filter(|method| {
                matches!(
                    *method,
                    "turn/started"
                        | "turn/completed"
                        | "thread/status/changed"
                        | "thread/name/updated"
                        | "remote/requestsChanged"
                        | "remote/queueChanged"
                        | "remote/sidebarChanged"
                )
            })
            .and_then(|_| event["params"]["threadId"].as_str())
            .and_then(|tid| self.side_parent_id(tid));
        #[cfg(test)]
        if let Ok(mut events) = self.published_events.lock() {
            events.push(event.clone());
        }
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.publish_backend_event("antigravity", event);
        }
        // 侧边会话的运行、完成、未读、改名、审批或队列变化同步触发所属主会话的关联列表刷新，
        // 保证主会话菜单蓝点、侧边标签状态与侧栏聚合图标即时更新（parent 必为主会话，不会递归）。
        if let Some(parent_id) = side_parent_notify {
            let related = json!({
                "method": "remote/relatedThreadsChanged",
                "params": { "threadId": parent_id },
            });
            #[cfg(test)]
            if let Ok(mut events) = self.published_events.lock() {
                events.push(related.clone());
            }
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.publish_backend_event("antigravity", related);
            }
        }
    }

    fn configured_context_window(&self, instance_id: &str) -> Option<u64> {
        super::instance_settings::antigravity_context_window(&self.directory, instance_id)
            .ok()
            .flatten()
    }

    /// 实例「上下文大小」或「自动压缩阈值」变更后立即生效：
    /// 1. 关闭该实例空闲中的 `agy acp` 进程（跳过正在执行、压缩中、等待审批或正持锁操作的会话），
    ///    使下一次交互自动按新换算的 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 启动；
    /// 2. 为该实例已有用量的会话广播 `thread/tokenUsage/updated`，让前端上下文圆圈即时更新为 min(设置值, 原生窗口)。
    pub(crate) async fn on_context_settings_changed(&self, instance_id: &str) {
        let configured_window = self.configured_context_window(instance_id);
        let next_override = super::instance_settings::antigravity_auto_compact_override(
            &self.directory,
            instance_id,
        )
        .ok()
        .flatten();
        let waiting_ids: HashSet<String> = self
            .requests
            .lock()
            .await
            .iter()
            .filter(|(_, map)| !map.is_empty())
            .map(|(id, _)| id.clone())
            .collect();
        let (idle_ids, usage_updates) = {
            let saved = self.saved.lock().await;
            let mut idle = Vec::new();
            let mut updates = Vec::new();
            for c in saved
                .conversations
                .values()
                .filter(|c| !c.deleted && c.config.instance_id() == instance_id)
            {
                let has_unsettled = c.has_pending_native_wait();
                if !c.active() && !c.compacting() && !has_unsettled && !waiting_ids.contains(&c.id)
                {
                    idle.push(c.id.clone());
                }
                if c.token_usage.is_object() {
                    let effective = projection::apply_configured_context_window(
                        &c.token_usage,
                        &c.model,
                        configured_window,
                    );
                    updates.push((c.id.clone(), effective));
                }
            }
            (idle, updates)
        };
        for id in idle_ids {
            let lock = self.lock(&id).await;
            let Ok(_guard) = lock.try_lock() else {
                continue;
            };
            if let IdleDetachOutcome::Detached {
                runtime: rt,
                closing_lease,
                ..
            } = self
                .try_detach_idle_runtime(
                    &id,
                    IdleDetachSpec {
                        expected_runtime: None,
                        protect_unsettled_command: true,
                        lease_reason: "context_settings_reclaim",
                    },
                    |_| true,
                    |candidate_rt| {
                        candidate_rt
                            .host
                            .as_ref()
                            .is_none_or(|h| h.key.auto_compact_override != next_override)
                    },
                )
                .await
            {
                // 必须发送 session/close 释放 `presence/<id>.lock` 后再分离/优雅退出，避免硬杀留下 5 分钟自锁。
                let _ = spawn_close_runtime_with_lease(
                    self.acp_pool.clone(),
                    rt,
                    closing_lease,
                    CloseRuntimeMode::SessionCloseThenGraceful(std::time::Duration::from_secs(5)),
                )
                .await;
            }
        }
        // 共享宿主模式下：把压缩阈值与新配置不匹配的旧宿主全部标为 Draining（已空宿主立即优雅退出，
        // 正在执行其他会话的宿主待跑完自动退场），确保后续新会话与重连会话应用最新 `AGY_CLI_AUTO_COMPACT_OVERRIDE`。
        self.acp_pool.drain_hosts_by_instance(
            instance_id,
            Some(next_override.as_deref()),
            "context_settings_changed",
        );
        for (thread_id, token_usage) in usage_updates {
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": token_usage },
            }));
        }
    }

    /// 用户要求（2026-12-08，方案 A）：设置页变更 Skills 后失效 AGY 命令目录缓存，
    /// 并温和 `Draining` 现有共享宿主（不打断运行中会话，跑完空置自动退场，后续新会话/分叉启用最新宿主）。
    pub(crate) async fn notify_skills_changed(&self) {
        self.command_catalogs.lock().await.clear();
        self.acp_pool.drain_all_hosts("skills_changed");
    }

    /// 用户要求（2026-12-08，方案 A）：设置页变更 MCP 配置后温和 `Draining` 现有共享宿主，
    /// 不打断运行中会话，后续新会话/空闲恢复/分叉自动换新加载最新 MCP。
    pub(crate) fn notify_mcp_changed(&self) {
        self.acp_pool.drain_all_hosts("mcp_changed");
    }

    async fn lock(&self, key: &str) -> Arc<Mutex<()>> {
        self.locks
            .lock()
            .await
            .entry(key.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    async fn persist_locked(
        &self,
        saved: &mut SavedStore,
        touched_turn_id: Option<&str>,
    ) -> anyhow::Result<()> {
        // 标记由 persist_locked 显式接管 published 发布，避免 storage_failed / 写入失败 / 回滚读取失败时
        // SavedGuard::drop 把未提交的脏状态发布给并发读者，也避免成功路径在 drop 时重复克隆发布。
        self.saved.suppress_drop_publish();
        if self.is_storage_failed() {
            // 存储已处于故障暂停态时，同步把 write 内的未提交改动回滚到已发布基线（保留原生运行态字段）
            // 并显式发布更新后的实时运行态，避免运行中轮次结束时只读快照卡死在旧 inProgress 状态。
            let mut clean = (*self.saved.read_snapshot()).clone();
            for (id, old) in &mut clean.conversations {
                if let Some(current) = saved.conversations.get_mut(id) {
                    old.turns = std::mem::take(&mut current.turns);
                    old.active_turn_id = current.active_turn_id.clone();
                    old.passive_wakeup = current.passive_wakeup.clone();
                    old.compaction = current.compaction.clone();
                    old.observed_checkpoint_step = current.observed_checkpoint_step;
                    old.observed_usage_step = current.observed_usage_step;
                }
            }
            *saved = clean;
            self.saved.publish(saved);
            anyhow::bail!(
                "Antigravity 业务存储曾写入失败，已暂停新的派发；请检查磁盘后退出并重新启动 Elves"
            );
        }
        // 写盘前对目标会话执行可失败物化并（按需）做 MEM-001 M6 终态工具去重：
        // 若遇单会话瞬时读错（尚未触碰磁盘/SQLite 写入），仅回滚本次未提交改动到已发布基线并返回错误，
        // 绝不置位全局 `storage_failed` 熔断其他健康会话。
        if let Some(id) = touched_turn_id
            && let Some(c) = saved.conversations.get_mut(id)
        {
            if c.turns.try_materialize_arc().is_err() {
                *saved = (*self.saved.read_snapshot()).clone();
                self.saved.publish(saved);
                anyhow::bail!(
                    "Antigravity 会话 {} 正文读取失败，已阻止覆盖写入以保护历史记录",
                    id
                );
            }
            Self::dedup_settled_dynamic_tools_in_conversation(c);
        }
        let bridge = Arc::clone(&self.session_store);
        let prev_snapshot = self.saved.read_snapshot();
        let mut rollback_plans = Vec::new();
        let mut post_meta_delete_ids = Vec::new();
        let mut sqlite_pre_committed = 0usize;
        let result = async {
            // 更新本次触碰会话的末轮结果摘要，同时顺带补齐任意已加载但尚未建索引的旧存档会话。
            for (id, c) in saved.conversations.iter_mut() {
                let is_touched = touched_turn_id == Some(id.as_str());
                if (is_touched || decode_cached_outcome(&c.last_turn_outcome).is_none())
                    && let Some(loaded) = c.turns.loaded_arc()
                {
                    c.last_turn_outcome = encode_cached_outcome(
                        crate::service_history::latest_turn_outcome(&loaded, false),
                    );
                }
            }
            let metadata = serde_json::to_value(&*saved)?;
            // ARCH-R02 / ARCH-R12 / ARCH-R21（D7-A）：
            // 非删除类正文变更先同步原子提交 `session-store.db` WAL，并在写前捕获修改前纯数据快照（不提前递增代次）；
            // 删除类 `Delete` 延后至 `harness.db` 元数据写盘成功后再分配代次并提交，避免冷会话删除写盘失败提前毁掉已有正文或污染删除标记。
            let (pre_meta_commits, delete_ids) =
                self.claim_session_store_commits(&bridge, &prev_snapshot, saved, touched_turn_id);
            post_meta_delete_ids = delete_ids;
            rollback_plans =
                self.build_pre_write_rollback_plans(&bridge, &prev_snapshot, &pre_meta_commits);
            let pre_count = pre_meta_commits.len();
            match Self::commit_session_store_sync_counted(&bridge, pre_meta_commits).await {
                Ok(()) => sqlite_pre_committed = pre_count,
                Err((committed_count, failure)) => {
                    sqlite_pre_committed = committed_count;
                    return Err(failure);
                }
            }
            // 使用异步 write_async 替代同步阻塞写，落盘期间不占用 Tokio worker 也不阻塞 published 只读快照。
            self.storage
                .write_async(crate::storage::Domain::Antigravity, metadata)
                .await
        }
        .await;
        if let Err(failure) = &result {
            // ARCH-R21（D7-A）：与 Claude 对齐的补偿回滚——仅回滚本次已提交至 `session-store.db` 的会话
            // （新建删除、已有恢复至修改前，绝不删除失败前已存在数据）；无论补偿是否成功均绝不忽略结果，
            // 同步恢复内存至修改前已提交基线（消除失败轮次滞留内存的分裂态）并置 `storage_failed` 暂停新派发。
            let rollback_slice: Vec<_> = rollback_plans
                .into_iter()
                .take(sqlite_pre_committed)
                .flatten()
                .collect();
            let rollback_attempted = !rollback_slice.is_empty();
            let rollback_error = if rollback_attempted {
                bridge
                    .commit_rollback_plans_sync(rollback_slice)
                    .await
                    .err()
            } else {
                None
            };
            self.storage_failed.store(true, Ordering::Release);
            let mut committed = (*prev_snapshot).clone();
            for (id, old) in &mut committed.conversations {
                if let Some(current) = saved.conversations.get(id) {
                    old.passive_wakeup = current.passive_wakeup.clone();
                    old.compaction = current.compaction.clone();
                    old.observed_checkpoint_step = current.observed_checkpoint_step;
                    old.observed_usage_step = current.observed_usage_step;
                }
            }
            *saved = committed;
            self.saved.publish(saved);
            let _ = self.diagnostic_logger.append(
                "antigravity.storage_failed",
                json!({
                    "error": format!("{failure:#}"),
                    "rollbackAttempted": rollback_attempted,
                    "rollbackOk": rollback_error.is_none(),
                    "rollbackError": rollback_error.as_ref().map(|e| format!("{e:#}")),
                    "dispatchPaused": true,
                }),
            );
            return result;
        }
        // 落盘成功后将已加载正文交回有界缓存槽并释放 `SavedStore` 上的 `staged` 强引用，
        // 已删除会话释放旧槽；同步所有会话的活跃状态，保证任务结束后立即允许 LRU 预算驱逐。
        let turns_dir = self.directory.join(TURNS_DIR);
        for (id, c) in saved.conversations.iter_mut() {
            if c.deleted {
                c.turns.clear_slot_after_commit();
                continue;
            }
            let active = c.effective_active_turn_id().is_some();
            if c.turns.is_loaded() {
                let turn_file = turns_dir.join(format!("{id}.json"));
                c.turns.ensure_slot(
                    id,
                    turn_file,
                    c.native_id.clone(),
                    &self.turn_cache,
                    &self.session_store,
                );
                c.turns.commit_to_slot(active);
            }
        }
        // ARCH-R02 阶段 C（用户拍板 D1 选项 B）：已停止写入旧 `{id}.json`，
        // 仅保留首次访问旧会话时的只读惰性导入（用户要求计划退役版本：v0.1.5）。
        self.saved.publish(saved);
        if !post_meta_delete_ids.is_empty()
            && let Err(delete_err) = bridge
                .commit_post_meta_deletes_sync(post_meta_delete_ids)
                .await
        {
            self.storage_failed.store(true, Ordering::Release);
            let _ = self.diagnostic_logger.append(
                "antigravity.storage_failed",
                json!({
                    "stage": "post_meta_delete_failed",
                    "error": format!("{delete_err:#}"),
                    "dispatchPaused": true,
                }),
            );
            return Err(delete_err);
        }
        Ok(())
    }

    /// MEM-001 M6：落盘前兜底扫描已加载轮次中的终态 `dynamicToolCall`，
    /// 仅对确含冗余三份文本的轮次按需单轮 COW 清理并精确标脏，无冗余时 0 拷贝。
    fn dedup_settled_dynamic_tools_in_conversation(c: &mut Conversation) {
        let Some(loaded) = c.turns.loaded_arc() else {
            return;
        };
        let active_id = c.effective_active_turn_id().map(str::to_owned);
        let dirty_indices: Vec<usize> = loaded
            .iter()
            .enumerate()
            .filter_map(|(idx, turn)| {
                let is_active = active_id
                    .as_deref()
                    .is_some_and(|aid| turn["id"].as_str() == Some(aid));
                (!is_active && projection::turn_has_redundant_settled_dynamic_tool_text(turn))
                    .then_some(idx)
            })
            .collect();
        for idx in dirty_indices {
            if let Some(turn) = c.turns.get_mut(idx) {
                projection::dedup_settled_dynamic_tool_calls_in_turn(turn);
            }
        }
    }

    fn build_session_store_meta(c: &Conversation) -> crate::session_store_bridge::SessionMetaInput {
        let backend = if c.backend.is_empty() {
            "antigravity"
        } else {
            c.backend.as_str()
        };
        crate::session_store_bridge::SessionMetaInput::new(
            c.id.clone(),
            backend,
            c.config.instance_id(),
            c.native_id.clone(),
            c.title.clone(),
            i64::try_from(c.created_at).unwrap_or(i64::MAX),
            i64::try_from(c.updated_at).unwrap_or(i64::MAX),
        )
    }

    /// 构建镜像与惰性导入载荷：ARCH-R03（D2 选项 A）移除 `session_token_ledger` 后，
    /// 会话库仅存储 4 张核心会话表，因此只传递轮次数组（Antigravity Token 统计继续走 `antigravity-metrics` 生产真源）。
    fn build_session_store_payload<T: Serialize>(turns: T) -> Value {
        json!({
            "turns": turns,
        })
    }

    /// 判断单个 Antigravity 会话是否有任一影响 `session-store.db` 元数据的字段发生变化（零冷会话唤醒）。
    fn conversation_meta_mirror_changed(old: &Conversation, new: &Conversation) -> bool {
        old.title != new.title
            || old.model != new.model
            || old.backend != new.backend
            || old.native_id != new.native_id
            || old.created_at != new.created_at
            || old.updated_at != new.updated_at
            || old.config.distribution != new.config.distribution
            || old.config.user != new.config.user
    }

    /// ARCH-R02 阶段 B / ARCH-R21：领走本批待提交至 `session-store.db` 的非删除类增量轮次与纯元数据变更，
    /// 同时独立收集 `post_meta_delete_ids`（不提前分配删除代次，待 `harness.db` 确认落盘成功后再执行删除）。
    fn claim_session_store_commits(
        &self,
        bridge: &Arc<crate::session_store_bridge::SessionStoreBridge>,
        prev: &SavedStore,
        current: &mut SavedStore,
        touched_turn_id: Option<&str>,
    ) -> (Vec<AntigravitySessionCommit>, Vec<String>) {
        let mut commits = Vec::new();
        let mut delete_ids = BTreeSet::new();
        for (id, old) in &prev.conversations {
            if !old.deleted
                && !Self::is_subagent_id(id)
                && current.conversations.get(id).is_none_or(|c| c.deleted)
            {
                delete_ids.insert(id.clone());
            }
        }
        if let Some(tid) = touched_turn_id
            && !Self::is_subagent_id(tid)
            && current.conversations.get(tid).is_none_or(|c| c.deleted)
        {
            delete_ids.insert(tid.to_owned());
        }
        let mut mirrored_incremental_ids: BTreeSet<String> = BTreeSet::new();
        if let Some(tid) = touched_turn_id
            && !Self::is_subagent_id(tid)
            && !delete_ids.contains(tid)
            && let Some(c) = current.conversations.get_mut(tid)
            && !c.deleted
            && let Some(turns_arc) = c.turns.loaded_arc()
        {
            let mut dirty = c.turns.take_mirror_dirty();
            let (prev_active_len, prev_updated_at_ms) = prepare_antigravity_dirty_delta(
                prev.conversations.get(tid),
                &turns_arc,
                &mut dirty,
            );
            let generation = bridge.next_mirror_generation(tid);
            commits.push(AntigravitySessionCommit::Incremental(
                crate::session_store_bridge::IncrementalMirrorInput {
                    content_generation: generation,
                    meta: Self::build_session_store_meta(c),
                    turns: turns_arc,
                    dirty,
                    prev_active_len,
                    prev_updated_at_ms,
                },
            ));
            mirrored_incremental_ids.insert(tid.to_owned());
        }
        for (id, c) in &mut current.conversations {
            if c.deleted
                || Self::is_subagent_id(id)
                || delete_ids.contains(id)
                || mirrored_incremental_ids.contains(id)
            {
                continue;
            }
            match prev.conversations.get(id) {
                None => {
                    if let Some(turns_arc) = c.turns.loaded_arc() {
                        let mut dirty = c.turns.take_mirror_dirty();
                        dirty.mark_full();
                        let generation = bridge.next_mirror_generation(id);
                        commits.push(AntigravitySessionCommit::Incremental(
                            crate::session_store_bridge::IncrementalMirrorInput {
                                content_generation: generation,
                                meta: Self::build_session_store_meta(c),
                                turns: turns_arc,
                                dirty,
                                prev_active_len: None,
                                prev_updated_at_ms: None,
                            },
                        ));
                    }
                }
                Some(old) if old.deleted => {
                    if let Some(turns_arc) = c.turns.loaded_arc() {
                        let mut dirty = c.turns.take_mirror_dirty();
                        dirty.mark_full();
                        let generation = bridge.next_mirror_generation(id);
                        commits.push(AntigravitySessionCommit::Incremental(
                            crate::session_store_bridge::IncrementalMirrorInput {
                                content_generation: generation,
                                meta: Self::build_session_store_meta(c),
                                turns: turns_arc,
                                dirty,
                                prev_active_len: None,
                                prev_updated_at_ms: None,
                            },
                        ));
                    }
                }
                Some(old) if c.turns.has_unmirrored_dirty() => {
                    if let Some(turns_arc) = c.turns.loaded_arc() {
                        let mut dirty = c.turns.take_mirror_dirty();
                        let (prev_active_len, prev_updated_at_ms) =
                            prepare_antigravity_dirty_delta(Some(old), &turns_arc, &mut dirty);
                        let generation = bridge.next_mirror_generation(id);
                        commits.push(AntigravitySessionCommit::Incremental(
                            crate::session_store_bridge::IncrementalMirrorInput {
                                content_generation: generation,
                                meta: Self::build_session_store_meta(c),
                                turns: turns_arc,
                                dirty,
                                prev_active_len,
                                prev_updated_at_ms,
                            },
                        ));
                    }
                }
                Some(old) if Self::conversation_meta_mirror_changed(old, c) => {
                    let generation = bridge.next_mirror_meta_generation(id);
                    let meta = Self::build_session_store_meta(c);
                    commits.push(AntigravitySessionCommit::UpdateMeta(generation, meta));
                }
                Some(_) => {}
            }
        }
        (commits, delete_ids.into_iter().collect())
    }

    /// ARCH-R21（D7-A）：在提交 `session-store.db` 之前，按修改前基线快照与写前 SQLite 状态捕获纯数据补偿计划
    /// （绝不提前递增代次，且与 `pre_meta_commits` 按下标 1:1 严格对齐）：
    /// 本次新建删除、已有会话恢复修改前轮次与元数据，绝不删除失败前已存在的数据。
    fn build_pre_write_rollback_plans(
        &self,
        bridge: &Arc<crate::session_store_bridge::SessionStoreBridge>,
        prev: &SavedStore,
        pre_meta_commits: &[AntigravitySessionCommit],
    ) -> Vec<Option<crate::session_store_bridge::SessionStoreRollbackPlan>> {
        use crate::session_store_bridge::SessionStoreRollbackPlan;

        let mut plans = Vec::with_capacity(pre_meta_commits.len());
        for commit in pre_meta_commits {
            let (id, is_meta_only) = match commit {
                AntigravitySessionCommit::Incremental(input) => {
                    (input.meta.session_id.as_str(), false)
                }
                AntigravitySessionCommit::UpdateMeta(_, meta) => (meta.session_id.as_str(), true),
            };
            let plan = match prev.conversations.get(id) {
                None => Some(SessionStoreRollbackPlan::Delete(id.to_owned())),
                Some(old) if old.deleted => Some(SessionStoreRollbackPlan::Delete(id.to_owned())),
                Some(old) if is_meta_only => Some(SessionStoreRollbackPlan::RestoreMeta(
                    Self::build_session_store_meta(old),
                )),
                Some(old) => match old.turns.loaded_arc() {
                    Some(turns_arc) => Some(SessionStoreRollbackPlan::RestoreTurns {
                        meta: Self::build_session_store_meta(old),
                        turns: turns_arc,
                    }),
                    None => bridge.capture_sqlite_rollback_plan_blocking(id, false),
                },
            };
            plans.push(plan);
        }
        plans
    }

    /// ARCH-R02 阶段 B / ARCH-R21 主写提交：经单一写入者同步原子落盘本批非删除变更至 SQLite WAL。
    async fn commit_session_store_sync_counted(
        bridge: &Arc<crate::session_store_bridge::SessionStoreBridge>,
        commits: Vec<AntigravitySessionCommit>,
    ) -> Result<(), (usize, anyhow::Error)> {
        let mut committed = 0usize;
        for commit in commits {
            let step = match commit {
                AntigravitySessionCommit::UpdateMeta(generation, meta) => bridge
                    .commit_update_meta_sync(generation, meta)
                    .await
                    .map(|_| ()),
                AntigravitySessionCommit::Incremental(input) => {
                    bridge.commit_incremental_sync(input).await.map(|_| ())
                }
            };
            match step {
                Ok(()) => committed += 1,
                Err(err) => return Err((committed, err)),
            }
        }
        Ok(())
    }

    /// ARCH-R01：无锁读取内存中已加载 Antigravity 会话的主数据快照（绝不唤醒冷会话读盘），
    /// 供 `turnIndex` / `turnsAround` / `hydrateOutput` 在镜像落后时直接返回最新内存窗口。
    pub(crate) fn loaded_session_store_memory_snapshot(
        &self,
        thread_id: &str,
    ) -> Option<crate::session_store_bridge::LoadedSessionMemorySnapshot> {
        if !Self::owns_id(thread_id)
            || Self::is_subagent_id(thread_id)
            || thread_id.contains(['/', '\\'])
            || self.deletions.confirmed_thread(thread_id)
        {
            return None;
        }
        let snapshot = self.saved.read_snapshot();
        let c = snapshot.conversations.get(thread_id)?;
        if c.deleted {
            return None;
        }
        let turns = c.turns.loaded_arc()?;
        Some(crate::session_store_bridge::LoadedSessionMemorySnapshot {
            backend: "antigravity",
            native_id: c.native_id.clone(),
            updated_at_ms: i64::try_from(c.updated_at).unwrap_or(i64::MAX),
            turns,
            has_unmirrored_turns: c.turns.has_unmirrored_dirty(),
        })
    }

    /// 对 `/api/read/turnsAround` 从 `session-store.db` 读出的 Antigravity 轮次执行与 `displayed_turn` 同款展示投影与清洗：
    /// 零锁读取已发布内存快照中的 `native_id`（绝不唤醒冷会话读盘），依次完成检查点展示、子代理 `agentThreadId` 装饰、
    /// `beforeItemId`/`messageMetadata` 补齐、消息时间戳投影、`goalCompleted` 事件投影及 `Strict` 公开边界清洗。
    pub(crate) fn project_session_store_turns<'a>(
        &self,
        thread_id: &str,
        fallback_native_id: &str,
        turns: impl IntoIterator<Item = &'a mut Value>,
    ) {
        let snapshot = self.saved.read_snapshot();
        let native_id = snapshot
            .conversations
            .get(thread_id)
            .filter(|c| !c.deleted)
            .map(|c| c.native_id.as_str())
            .filter(|id| !id.is_empty())
            .unwrap_or(fallback_native_id);
        for turn in turns {
            project_antigravity_displayed_turn(thread_id, native_id, turn);
        }
    }

    #[cfg(test)]
    pub(crate) async fn test_persist_metadata_only(
        &self,
        id: &str,
        new_title: Option<&str>,
        new_native_id: Option<&str>,
        new_model: Option<&str>,
    ) -> anyhow::Result<()> {
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut(id)
            .context("测试 Antigravity 会话不存在")?;
        if let Some(title) = new_title {
            c.title = title.to_owned();
        }
        if let Some(native_id) = new_native_id {
            c.native_id = native_id.to_owned();
        }
        if let Some(model) = new_model {
            c.model = model.to_owned();
        }
        c.updated_at = c.updated_at.saturating_add(1_000);
        self.persist_locked(&mut saved, None).await
    }

    #[cfg(test)]
    pub(crate) async fn test_push_turn_and_save(
        &self,
        id: &str,
        turn: Value,
    ) -> anyhow::Result<()> {
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut(id)
            .context("测试 Antigravity 会话不存在")?;
        c.turns.push(turn);
        c.updated_at = c.updated_at.saturating_add(1_000);
        self.persist_locked(&mut saved, Some(id)).await
    }

    #[cfg(test)]
    pub(crate) async fn test_mutate_turn_and_save(
        &self,
        id: &str,
        turn_index: usize,
        mutate: impl FnOnce(&mut Value),
    ) -> anyhow::Result<()> {
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut(id)
            .context("测试 Antigravity 会话不存在")?;
        let turn = c
            .turns
            .get_mut(turn_index)
            .context("测试目标轮次下标越界")?;
        mutate(turn);
        c.updated_at = c.updated_at.saturating_add(1_000);
        self.persist_locked(&mut saved, Some(id)).await
    }

    #[cfg(test)]
    pub(crate) fn test_is_turns_loaded(&self, id: &str) -> Option<bool> {
        self.saved
            .read_snapshot()
            .conversations
            .get(id)
            .map(|c| c.turns.loaded_arc().is_some())
    }

    #[cfg(test)]
    pub(crate) async fn test_create_conversation_and_save(
        &self,
        id: &str,
        native_id: &str,
        title: &str,
        initial_turn: Value,
    ) -> anyhow::Result<()> {
        let mut conv: Conversation = serde_json::from_value(json!({
            "backend": "antigravity",
            "id": id,
            "nativeId": native_id,
            "projectId": null,
            "cwd": "E:/workspace/r21",
            "linuxCwd": "/mnt/e/workspace/r21",
            "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
            "title": title,
            "model": "gemini-4-neon",
            "effort": "high",
            "createdAt": 1_700_000_000_000u64,
            "updatedAt": 1_700_000_010_000u64,
            "pinned": false,
            "unread": false,
            "deleted": false,
            "discovered": false,
            "historyLoaded": true,
            "activeTurnId": null,
            "turns": []
        }))?;
        conv.turns.push(initial_turn);
        let mut saved = self.saved.lock().await;
        saved.conversations.insert(id.to_owned(), conv);
        self.persist_locked(&mut saved, Some(id)).await
    }

    #[cfg(test)]
    pub(crate) fn test_read_memory_summary(
        &self,
        id: &str,
    ) -> Option<(String, bool, Option<Vec<Value>>)> {
        self.saved.read_snapshot().conversations.get(id).map(|c| {
            let loaded = c
                .turns
                .loaded_arc()
                .map(|arc| arc.iter().map(|t| (**t).clone()).collect());
            (c.title.clone(), c.deleted, loaded)
        })
    }

    /// 【向后兼容惰性导入（用户要求计划退役版本：v0.1.5 移除旧 `{id}.json` 兼容读；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 只读导出单个存活 Antigravity 会话的规范化快照供首次访问只读端点时按需导入 `session-store.db`：
    /// 内存已加载时直接读取发布快照，冷会话在 `spawn_blocking` 中只读侧文件并做纯内存归一化，
    /// 绝不改写内存或磁盘旧状态。
    pub(crate) async fn export_session_store_snapshot(
        &self,
        thread_id: &str,
    ) -> Option<(crate::session_store_bridge::SessionMetaInput, Value)> {
        if !Self::owns_id(thread_id)
            || Self::is_subagent_id(thread_id)
            || thread_id.contains(['/', '\\'])
            || self.deletions.confirmed_thread(thread_id)
        {
            return None;
        }
        let conversation = {
            let snapshot = self.saved.read_snapshot();
            let c = snapshot.conversations.get(thread_id)?;
            if c.deleted {
                return None;
            }
            c.clone()
        };
        let payload = if let Some(loaded) = conversation.turns.loaded_arc() {
            Self::build_session_store_payload(crate::turn_cache::SerializeTurns(loaded.as_slice()))
        } else {
            let path = self
                .directory
                .join(TURNS_DIR)
                .join(format!("{}.json", conversation.id));
            let native_id = conversation.native_id.clone();
            let turns = tokio::task::spawn_blocking(move || match std::fs::read(&path) {
                Ok(bytes) => serde_json::from_slice::<Vec<Value>>(&bytes)
                    .ok()
                    .map(|mut turns| {
                        let _ = normalize_loaded_turns(&mut turns, &native_id);
                        turns
                    }),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
                Err(_) => None,
            })
            .await
            .ok()
            .flatten()?;
            Self::build_session_store_payload(&turns)
        };
        let meta = Self::build_session_store_meta(&conversation);
        Some((meta, payload))
    }

    async fn conversation(&self, id: &str) -> anyhow::Result<Conversation> {
        if self.deletions.confirmed_thread(id) {
            return Err(error(410, "Antigravity 会话已永久删除"));
        }
        let snap = self.saved.read_snapshot();
        match snap.conversations.get(id) {
            Some(c) if !c.deleted => Ok(c.clone()),
            Some(_) => Err(error(410, "Antigravity 会话已永久删除")),
            None => Err(error(404, "Antigravity 会话不存在或已删除")),
        }
    }

    pub(crate) async fn instance_id(&self, thread_id: &str) -> anyhow::Result<String> {
        let parent = subagents::parse_id(thread_id).map(|(p, _)| p);
        Ok(self
            .conversation(parent.as_deref().unwrap_or(thread_id))
            .await?
            .config
            .instance_id())
    }

    pub(crate) async fn add_known_instances(
        &self,
        environments: &[super::preferences::Environment],
        instances: &mut Vec<super::instances::Instance>,
    ) {
        // 用户要求 WSL 改名或移除后，旧 WSL 实例直接不显示：
        // 历史会话所属 WSL 发行版已不在当前检测到的环境中时直接跳过，不回填幽灵实例；
        // 本机默认槽位及仍存在于当前系统中的 WSL 发行版维持原有历史会话状态标注。
        let saved = self.saved.read_snapshot();
        for c in saved.conversations.values().filter(|c| !c.deleted) {
            if c.config.validate().is_err() {
                continue;
            }
            if !c.config.is_local()
                && !environments.iter().any(|env| {
                    !env.distribution.is_empty()
                        && env
                            .distribution
                            .eq_ignore_ascii_case(&c.config.distribution)
                })
            {
                continue;
            }
            let inst_id = c.config.instance_id();
            if let Some(existing) = instances.iter_mut().find(|item| item.id == inst_id) {
                // 本机默认槽位暂未检测到可执行文件但存在历史会话时，保留未安装状态以允许一键安装，并标注历史会话提示。
                if !existing.installed {
                    existing.status = "已有会话，环境暂未检测到".into();
                }
                continue;
            }
            instances.push(super::instances::Instance {
                id: inst_id,
                backend: "antigravity".into(),
                label: super::instances::label(
                    "antigravity",
                    &c.config.distribution,
                    &c.config.user,
                ),
                environment_id: if c.config.is_local() {
                    "local".into()
                } else {
                    format!("wsl:{}", c.config.distribution)
                },
                distribution: c.config.distribution.clone(),
                user: c.config.user.clone(),
                executable: c.config.executable.clone(),
                // 非本机（如暂未启动的 WSL）已有历史会话保留项并非未安装默认槽位，保持 installed=true 以便查看历史或关闭显示。
                installed: !c.config.is_local(),
                ready: false,
                status: "已有会话，环境暂未检测到".into(),
                legacy_default: false,
                connection_modes: vec![],
            });
        }
        // 用户要求（2026-12-05）：agy 更新不向用户显示任何提示（更新中、成功、失败都不显示），只写诊断日志，
        // 所以这里不要把更新状态拼进实例状态；后续如需交互由用户另行设计。
    }

    async fn linux_cwd(config: &EnvConfig, cwd: &str) -> anyhow::Result<String> {
        if config.is_local() {
            return Ok(String::new());
        }
        if cwd.is_empty() {
            return Ok("~".into());
        }
        if cwd.starts_with('/') {
            return Ok(cwd.to_owned());
        }
        let path = Path::new(cwd);
        if let Some(dist) = super::preferences::wsl_distribution(path) {
            if dist.eq_ignore_ascii_case(&config.distribution) {
                let text = cwd.replace('\\', "/");
                let text = text
                    .strip_prefix("//?/UNC/")
                    .map(|v| format!("//{v}"))
                    .unwrap_or(text);
                if let Some(after_host) = text.strip_prefix("//") {
                    let mut parts = after_host.splitn(3, '/');
                    let _host = parts.next();
                    let _dist = parts.next();
                    if let Some(rest) = parts.next() {
                        return Ok(format!("/{rest}"));
                    }
                }
            }
        }
        let bytes = cwd.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let drive = (bytes[0] as char).to_ascii_lowercase();
            let rest = cwd[2..].replace('\\', "/");
            let rest = rest.trim_start_matches('/');
            return Ok(if rest.is_empty() {
                format!("/mnt/{drive}")
            } else {
                format!("/mnt/{drive}/{rest}")
            });
        }
        Ok("~".into())
    }

    pub(crate) async fn local_input_paths(
        &self,
        thread_id: Option<&str>,
        config: Option<EnvConfig>,
        paths: Vec<PathBuf>,
    ) -> anyhow::Result<Vec<String>> {
        let env = match (thread_id, config) {
            (Some(id), _) => self.conversation(id).await?.config,
            (None, Some(cfg)) => cfg,
            (None, None) => return Err(error(400, "缺少 Antigravity 实例配置")),
        };
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            let text = path.to_string_lossy().into_owned();
            if env.is_local() {
                out.push(text);
            } else {
                out.push(Self::linux_cwd(&env, &text).await?);
            }
        }
        Ok(out)
    }

    fn resolve_project_id_for_cwd(sidebar: &Value, cwd: &str) -> Value {
        if cwd.is_empty() {
            return Value::Null;
        }
        let target = normalize_path_key(cwd);
        for project in sidebar["projects"].as_array().into_iter().flatten() {
            if let Some(p_cwd) = project["cwd"].as_str()
                && normalize_path_key(p_cwd) == target
            {
                return project["id"].clone();
            }
        }
        Value::Null
    }

    /// 尝试登记某实例的会话发现在途标记；若该实例已有发现任务正在运行则返回 `None`，防止并发重复触发。
    pub(crate) fn try_acquire_discovery_inflight(
        &self,
        instance_id: &str,
    ) -> Option<DiscoveryInflightGuard> {
        let mut inflight = self
            .discovery_inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !inflight.insert(instance_id.to_owned()) {
            return None;
        }
        Some(DiscoveryInflightGuard {
            inflight: self.discovery_inflight.clone(),
            instance_id: instance_id.to_owned(),
        })
    }

    /// 判断某实例当前是否需要调度一次后台只读会话发现（未在途且冷却/节流周期已到期）。
    pub(crate) async fn should_schedule_discovery(&self, instance_id: &str) -> bool {
        if !self.is_accepting() {
            return false;
        }
        if self
            .discovery_inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(instance_id)
        {
            return false;
        }
        let now = Instant::now();
        !self
            .discoveries
            .lock()
            .await
            .get(instance_id)
            .is_some_and(|state| now < state.next_allowed_at)
    }

    /// 被动后台 WSL 运行态门禁：检查目标发行版当前是否处于 `Running` 状态（命中 5s 共享缓存），
    /// 绝不为后台会话发现或外部占用扫描冷启动已停止的 WSL 发行版。
    pub(super) async fn is_wsl_running(&self, distribution: &str) -> bool {
        if distribution.is_empty() {
            return false;
        }
        #[cfg(test)]
        if let Some(running) = self
            .test_running_wsl
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return crate::preferences::distribution_in_running_list(distribution, &running);
        }
        crate::preferences::is_wsl_distribution_running(distribution).await
    }

    /// 返回最近一次只读会话发现缓存的错误描述（不触发进程启动）。
    pub(crate) async fn last_discovery_error(&self, instance_id: &str) -> Option<String> {
        self.discoveries
            .lock()
            .await
            .get(instance_id)
            .and_then(|state| state.last_error.clone())
    }

    /// 后台同步从 `session/list` 发现且本地尚无转录文件的外部会话：经 ACP `session/load` 补齐元数据和回放历史。
    async fn sync_discovered_if_needed(self: &Arc<Self>, id: &str) -> anyhow::Result<bool> {
        let c = self.conversation(id).await?;
        self.deletions
            .barrier(&c.config.instance_id(), &c.native_id)?;
        if !c.discovered || c.history_loaded || self.is_externally_occupied(&c).await {
            return Ok(false);
        }
        let lock = self.lock(id).await;
        let _guard = lock.lock().await;
        let c = self.conversation(id).await?;
        self.deletions
            .barrier(&c.config.instance_id(), &c.native_id)?;
        if !c.discovered || c.history_loaded || self.is_externally_occupied(&c).await {
            return Ok(false);
        }
        let effective_cwd = c.effective_cwd().to_owned();
        let app_data_dir = Self::resolve_session_app_data_dir(
            self.resolve_gemini_root(&c.config).await,
            &c.native_id,
        )
        .await;
        // 后台 ACP 同步会短暂以 `session/load` 打开目标原生会话；持有过渡租约直至 `client.close()` 退出释放锁句柄，
        // 避免并发侧栏或详情刷新把 Elves 自己的同步进程误判为外部占用。
        let _sync_lease = self.acquire_owned_session_lease(
            &c.config.instance_id(),
            &c.native_id,
            Some(id),
            "sync_discovered",
        );
        let (client, mut channels) =
            AcpClient::spawn(&c.config, &c.cwd, &c.linux_cwd, app_data_dir, false, None).await?;
        let mut updates = Vec::new();
        let outcome = async {
            let deadline = tokio::time::Instant::now() + acp::HANDSHAKE_RPC_TIMEOUT;
            let remaining = || {
                deadline
                    .saturating_duration_since(tokio::time::Instant::now())
                    .max(Duration::from_millis(1))
            };
            let _init = client.initialize_with_timeout(remaining()).await?;
            // 先调用只读 session/list 确认已登录，避免账号退出时后台历史同步触发 authenticate 拉起浏览器 OAuth 弹窗；
            // 与 runtime_host.rs 保持一致：预检超时或连接中断时直接中止，不再往卡死进程继续发 authenticate。
            let mut session_list_ok = false;
            match client.session_list_with_timeout(remaining()).await {
                Ok(_) => session_list_ok = true,
                Err(err) => {
                    if acp::needs_login(&err) {
                        return Err(ApiError::backend_auth_required("账号未登录").into());
                    }
                    if acp::is_rpc_timeout(&err) || !client.is_live() {
                        return Err(err);
                    }
                }
            }
            let auth_timeout = if session_list_ok {
                remaining().max(Duration::from_secs(2))
            } else {
                remaining()
            };
            let _auth = client
                .authenticate_with_timeout("oauth-personal", auth_timeout)
                .await?;
            let loaded = client
                .session_load(&c.native_id, &effective_cwd, None)
                .await?;
            let deadline = tokio::time::Instant::now() + Duration::from_millis(600);
            while let Ok(Some(frame)) =
                tokio::time::timeout_at(deadline, channels.updates.recv()).await
            {
                if frame["method"] == "session/update" {
                    updates.push(frame["params"]["update"].clone());
                }
            }
            Ok::<_, anyhow::Error>(loaded)
        }
        .await;
        client.close().await;
        let loaded = match outcome {
            Ok(loaded) => loaded,
            Err(_) => {
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(id) {
                    conv.history_loaded = true;
                }
                return Ok(false);
            }
        };
        let replay_turns = projection::collect_replay_turns(&updates, now_ms());
        let models_view = projection::normalize_models_from_setup(&loaded);
        let mut updated_any = false;
        let mut saved = self.saved.lock().await;
        if let Some(conv) = saved.conversations.get_mut(id) {
            conv.history_loaded = true;
            if conv.model.is_empty()
                && let Some(m) = models_view["defaultModel"]
                    .as_str()
                    .filter(|s| !s.is_empty())
            {
                conv.model = m.to_owned();
                updated_any = true;
            }
            if conv.effort.is_empty()
                && let Some(e) = models_view["defaultReasoningEffort"]
                    .as_str()
                    .filter(|s| !s.is_empty())
            {
                conv.effort = e.to_owned();
                updated_any = true;
            }
            if let Some(modes) = models_view["permissionModes"].as_array() {
                conv.available_modes = modes
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
            }
            let mut turns_replaced = false;
            if !replay_turns.is_empty() && conv.turns.try_materialize().is_ok_and(|s| s.is_empty())
            {
                // 分叉自未加载历史的外部会话在后续补回放时，必须将分支前历史标为 `_agyInheritedHistory`，
                // 防止外部 CLI 在新分支续聊后 `merge_local_turns` 用新转录覆盖丢失分支前历史。
                let next_turns = if conv.forked_from.is_some() {
                    prepare_inherited_turns(&replay_turns)
                } else {
                    replay_turns
                };
                conv.turns = next_turns.into();
                conv.edit_history_head = format!("agy-head-{}", conv.turns.len());
                updated_any = true;
                turns_replaced = true;
            }
            let _ = self
                .persist_locked(&mut saved, turns_replaced.then_some(id))
                .await;
        }
        Ok(updated_any)
    }

    pub(crate) async fn detail_authorized(
        self: &Arc<Self>,
        id: &str,
        _authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return self.subagent_detail_impl(id, None).await;
        }
        self.sync_local_transcript_if_available(id).await;
        let mut c = self.conversation(id).await?;
        // 详情接口同样先按需静默回填已受理但未绑 ID 的托管子代理卡片，使 historyFingerprint 反映真实 agentThreadId 与终态。
        if subagents::turns_have_completed_unbound_subagent_cards(
            &c.turns,
            c.effective_active_turn_id(),
        ) {
            let _ = self
                .backfill_unbound_subagents_from_transcript(id, None, false, false)
                .await;
            if let Ok(refreshed) = self.conversation(id).await {
                c = refreshed;
            }
        }
        // 用户要求检测 agy CLI / Antigravity App 占用：若被外部占用，参考 Codex/Claude 原位提示“已在另一个应用中打开”并只读保护。
        let occupied = self.is_externally_occupied_for_read(&c, "detail").await;
        if c.discovered && !c.history_loaded && !occupied {
            self.spawn_background_acp_sync(id).await;
        }
        // 克隆后立即释放 self.requests 锁，避免跨越 cached_goal_support().await 嵌套持锁。
        let req_list: Vec<Value> = {
            let requests = self.requests.lock().await;
            requests
                .get(id)
                .map(|map| map.values().map(|p| p.view().clone()).collect())
                .unwrap_or_default()
        };
        let has_waiting = !req_list.is_empty();
        let catalog_goal_support = self.cached_goal_support(&c.config, &c.cwd).await;
        let catalog_fork_support = self.cached_fork_support(&c.config).await;
        let catalog_fork_history_support = self.cached_fork_history_support(&c.config).await;
        let catalog_side_support = self.cached_side_support(&c.config).await;
        let mut thread = c.view_with_capabilities(
            has_waiting,
            &self.epoch,
            self.configured_context_window(&c.config.instance_id()),
            catalog_goal_support,
            catalog_fork_support,
            catalog_fork_history_support,
            catalog_side_support,
        );
        // OPT-003：仅当该会话存在存活且连接活跃（is_live）的 ACP 运行时时向前端透出已知的 supportsSteering 能力，
        // 避免低版本 agy (< 1.5.0) 提前误显示引导图标/文案；未启动或已关闭运行时不透出过期能力值。
        if let Some(rt) = self
            .runtimes
            .lock()
            .await
            .get(id)
            .filter(|rt| rt.client.is_live())
            .cloned()
        {
            thread["capabilities"]["supportsSteering"] = json!(rt.supports_steering);
        }
        apply_waiting_requests(&mut thread, req_list);
        thread["requestsKnown"] = json!(true);
        thread["requestsEpoch"] = json!(self.epoch);
        thread["requestsRevision"] = json!(self.request_revision.load(Ordering::Acquire));
        // 提供与 history_authorized 展示出口完全对齐的轻量校验指纹（包含 _agyCheckpoints 与子智能体卡片终态核对），
        // 供前端热切会话静默核对是否需要补拉 /api/read/history。
        // 涉及子智能体时增加 800ms 超时护栏：冷扫描慢（如 WSL /proc 探活）时直接回退 null 指纹，
        // 避免 /api/read/thread 慢请求拖垮切会话首屏。
        let allow_edit = !has_waiting && !occupied && !c.is_side();
        let mut fingerprint_ready = true;
        let latest_projected = if let Some(last) = c.turns.last() {
            let mut single = vec![c.displayed_turn_with_edit(last, allow_edit)];
            if subagents::turns_have_subagent_cards(&single) {
                match tokio::time::timeout(
                    std::time::Duration::from_millis(800),
                    self.discover_resolved_subagents(&c, None),
                )
                .await
                {
                    Ok(Ok(discovery)) => {
                        subagents::reconcile_turn_subagent_cards(&mut single, &discovery.resolved);
                    }
                    _ => {
                        fingerprint_ready = false;
                    }
                }
            }
            single.pop()
        } else {
            None
        };
        thread["historyFingerprint"] = if fingerprint_ready {
            crate::service_history::build_history_fingerprint(
                Some(c.turns.len()),
                latest_projected.as_ref(),
                false,
            )
        } else {
            Value::Null
        };
        thread["externalWriter"] = json!(occupied);
        if occupied {
            thread["readOnly"] = json!(true);
            thread["readOnlyReason"] = json!("请先在那边关闭会话，才能在这里继续。");
            thread["messageEditReady"] = json!(false);
            thread["editableMessage"] = Value::Null;
        } else if let Some(reason) = c.side.as_ref().and_then(|s| s.readonly_reason()) {
            thread["readOnly"] = json!(true);
            thread["readOnlyReason"] = json!(reason);
            thread["messageEditReady"] = json!(false);
            thread["editableMessage"] = Value::Null;
        } else {
            thread["readOnly"] = json!(false);
        }
        Ok(json!({
            "ok": true,
            "thread": thread,
            "nativeBridge": "antigravity-acp",
        }))
    }

    pub(crate) async fn task_records(
        &self,
        id: &str,
        detail: Option<&str>,
    ) -> anyhow::Result<Value> {
        // AGY 只读取所属会话现有转录；打开记录不拉起 ACP，也不把 session/cancel 当作单任务停止。
        let c = self.conversation(id).await?;
        let root = self
            .resolve_gemini_root(&c.config)
            .await
            .ok_or_else(|| error(503, "无法定位此 AGY 实例的原生转录，暂时无法读取任务记录"))?;
        self.task_records_from_root(id, &c, root, detail).await
    }

    async fn task_records_from_root(
        &self,
        id: &str,
        conversation: &Conversation,
        root: PathBuf,
        detail: Option<&str>,
    ) -> anyhow::Result<Value> {
        let native_id = conversation.native_id.clone();
        let parsed = tokio::task::spawn_blocking(move || {
            local_store::read_local_transcript(&root, &native_id)
        })
        .await?
        .ok_or_else(|| {
            error(
                503,
                "此 AGY 会话的原生转录不存在或暂时无法读取，未将查询失败视为没有任务",
            )
        })?;
        let current = self.conversation(id).await?;
        if current.native_id != conversation.native_id
            || current.edit_history_head != conversation.edit_history_head
        {
            return Err(error(409, "AGY 会话历史已变化，请重新读取任务记录"));
        }
        // 用户要求已结束的后台任务可回看：记录直接取原生任务身份，不依赖 ACP 正文的输出快照，
        // 也不按同文命令、时间或条目位置强行匹配受管理历史；不持久化第二份任务输出。
        let turns = [json!({"items":parsed.background_tasks})];
        let records = super::background_tasks::historical(&turns, detail);
        Ok(super::background_tasks::result(
            id,
            records.into_values().collect(),
            detail,
            None,
        ))
    }

    pub(crate) async fn history_authorized(
        self: &Arc<Self>,
        payload: &Value,
        _authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Antigravity 会话 ID")?;
        if Self::is_subagent_id(id) {
            return self.subagent_history_impl(payload, None).await;
        }
        self.sync_local_transcript_if_available(id).await;
        let mut c = self.conversation(id).await?;
        // 活跃轮次跳过整段本地转录同步，或旧缓存卡片尚未回填 ID 时，按需只读本地转录静默补齐子代理身份，
        // 避免在 reconcile_turn_subagent_cards 核对真实终态前经 SSE 抢发 active 事件；紧接着随本次 HTTP 响应返回真实终态。
        // ARCH-R02 阶段 A / ARCH-R12：走唯一 SQLite 读路径，会话为冷会话时绝不在此处解引用 `c.turns` 唤醒缓存槽，
        // 改由 SQLite 读出本页后按需检测本页是否存在未绑定子代理卡片再回填。
        let should_prefill_subagents = c.turns.loaded_arc().is_some_and(|loaded| {
            subagents::turns_have_completed_unbound_subagent_cards(
                &loaded,
                c.effective_active_turn_id(),
            )
        });
        if should_prefill_subagents {
            let _ = self
                .backfill_unbound_subagents_from_transcript(id, None, false, false)
                .await;
            if let Ok(refreshed) = self.conversation(id).await {
                c = refreshed;
            }
        }
        let occupied = self.is_externally_occupied_for_read(&c, "history").await;
        if c.discovered && !c.history_loaded && !occupied {
            self.spawn_background_acp_sync(id).await;
        }
        let has_waiting = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|m| !m.is_empty());
        let allow_edit = !has_waiting && !occupied && !c.is_side();

        self.history_via_session_store(&self.session_store, &mut c, id, payload, allow_edit)
            .await
    }

    /// 仅测试用：返回不拆离 `deferOutput` 的内联全量历史投影，供 SQLite 补水逐字段等价断言对照。
    #[cfg(test)]
    pub(crate) async fn history_inline_for_test(
        self: &Arc<Self>,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Antigravity 会话 ID")?;
        let c = self.conversation(id).await?;
        let occupied = self.is_externally_occupied_for_read(&c, "history").await;
        let has_waiting = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|m| !m.is_empty());
        let allow_edit = !has_waiting && !occupied && !c.is_side();
        self.history_from_turns_slice(&c, id, c.turns.as_arcs(), payload, allow_edit, false)
            .await
    }

    /// ARCH-R02 阶段 A：Antigravity `/api/read/history` 与 Read-Over-WS `history` 的 SQLite 主读路径。
    /// 冷会话仅首次按需惰性导入 SQLite（绝不唤醒内存 `OnceLock`），超阈值大输出返回 `deferOutput` 存根。
    async fn history_via_session_store(
        self: &Arc<Self>,
        bridge: &Arc<crate::session_store_bridge::SessionStoreBridge>,
        c: &mut Conversation,
        id: &str,
        payload: &Value,
        allow_edit: bool,
    ) -> anyhow::Result<Value> {
        let source = bridge
            .resolve_fresh_read_source(id, self.loaded_session_store_memory_snapshot(id), || {
                self.export_session_store_snapshot(id)
            })
            .await?;
        match source {
            crate::session_store_bridge::FreshReadSource::Deleted => {
                return Err(error(404, "Antigravity 会话已永久删除"));
            }
            crate::session_store_bridge::FreshReadSource::Syncing => {
                return Err(ApiError::new(503, "会话记录正在同步中，请稍后重试")
                    .with_error_code(crate::session_store_bridge::SESSION_STORE_SYNCING_ERROR_CODE)
                    .into());
            }
            crate::session_store_bridge::FreshReadSource::Memory(mem) => {
                return self
                    .history_from_turns_slice(c, id, &mem.turns, payload, allow_edit, true)
                    .await;
            }
            crate::session_store_bridge::FreshReadSource::Sqlite => {}
        }

        if !payload["turnId"].is_null() {
            let turn_id = payload["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| error(400, "Antigravity 轮次标识无效"))?;
            if !payload["itemCursor"].is_null() {
                return Err(error(400, "Antigravity 消息分页游标无效"));
            }
            let window = bridge
                .query_turns_around_id(id.to_owned(), turn_id.to_owned(), 0, 0)
                .await?
                .ok_or_else(|| error(404, "Antigravity 会话轮次不存在"))?;
            let stored = window
                .turns
                .into_iter()
                .next()
                .ok_or_else(|| error(404, "Antigravity 会话轮次不存在"))?;
            let stored_turn_seq = stored.turn_seq;
            let mut turn = stored.into_internal_turn();
            if subagents::turns_have_completed_unbound_subagent_cards(
                std::slice::from_ref(&turn),
                c.effective_active_turn_id(),
            ) && self
                .backfill_unbound_subagents_from_transcript(id, None, false, false)
                .await
                > 0
            {
                if let Ok(refreshed) = self.conversation(id).await {
                    *c = refreshed;
                }
                if let Some(mem) = self.loaded_session_store_memory_snapshot(id) {
                    return self
                        .history_from_turns_slice(c, id, &mem.turns, payload, allow_edit, true)
                        .await;
                }
            }
            let editable_target = if allow_edit
                && window.total_turns > 0
                && stored_turn_seq + 1 == window.total_turns
            {
                usize::try_from(stored_turn_seq)
                    .ok()
                    .and_then(|idx| c.editable_last_message_from_turn(idx, &turn))
            } else {
                None
            };
            project_antigravity_displayed_turn_with_edit(
                &c.id,
                &c.native_id,
                &mut turn,
                editable_target.as_ref(),
            );
            let mut single = vec![turn];
            if subagents::turns_have_subagent_cards(&single) {
                let discovery = if c.turns.loaded_arc().is_some() {
                    self.discover_resolved_subagents(c, None).await
                } else {
                    self.discover_resolved_subagents_for_turns(c, &single).await
                };
                if let Ok(discovery) = discovery {
                    subagents::reconcile_turn_subagent_cards(&mut single, &discovery.resolved);
                }
            }
            let items = single
                .pop()
                .and_then(|mut t| t.get_mut("items").map(Value::take))
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            return Ok(json!({
                "ok": true,
                "scope": "items",
                "threadId": id,
                "turnId": turn_id,
                "data": items,
                "itemsPageComplete": true,
                "itemsComplete": true,
                "itemsNextCursor": Value::Null,
                "transcriptEvents": [],
                "backend": "antigravity",
            }));
        }

        let cursor = match &payload["cursor"] {
            Value::Null => None,
            Value::String(value) => Some(
                value
                    .parse::<usize>()
                    .map_err(|_| error(400, "Antigravity 历史游标无效"))?,
            ),
            _ => return Err(error(400, "Antigravity 历史游标无效")),
        };
        let page_limit = crate::service_history::parse_history_page_limit(&payload["limit"], 10)
            .map_err(|msg| error(400, msg))?;
        let page = bridge
            .query_history_page(id.to_owned(), cursor, page_limit, false)
            .await?;
        if page.cursor_out_of_range {
            return Err(error(400, "Antigravity 历史游标无效"));
        }
        let raw_turns: Vec<Value> = page
            .turns_desc
            .iter()
            .map(elves_session_store::StoredTurn::as_internal_turn)
            .collect();
        if subagents::turns_have_completed_unbound_subagent_cards(
            &raw_turns,
            c.effective_active_turn_id(),
        ) && self
            .backfill_unbound_subagents_from_transcript(id, None, false, false)
            .await
            > 0
        {
            if let Ok(refreshed) = self.conversation(id).await {
                *c = refreshed;
            }
            if let Some(mem) = self.loaded_session_store_memory_snapshot(id) {
                return self
                    .history_from_turns_slice(c, id, &mem.turns, payload, allow_edit, true)
                    .await;
            }
        }
        let total = page.turn_ids.len();
        let editable_target = if allow_edit && page.end_index == total && total > 0 {
            raw_turns
                .first()
                .and_then(|latest| c.editable_last_message_from_turn(total - 1, latest))
        } else {
            None
        };
        let mut turns: Vec<Value> = raw_turns
            .into_iter()
            .map(|mut turn| {
                project_antigravity_displayed_turn_with_edit(
                    &c.id,
                    &c.native_id,
                    &mut turn,
                    editable_target.as_ref(),
                );
                turn
            })
            .collect();
        if subagents::turns_have_subagent_cards(&turns) {
            let discovery = if c.turns.loaded_arc().is_some() {
                self.discover_resolved_subagents(c, None).await
            } else {
                self.discover_resolved_subagents_for_turns(c, &turns).await
            };
            if let Ok(discovery) = discovery {
                subagents::reconcile_turn_subagent_cards(&mut turns, &discovery.resolved);
            }
        }
        let mut response = json!({
            "ok": true,
            "threadId": id,
            "data": turns,
            "turnIds": page.turn_ids,
            "nextCursor": if page.start_index == 0 { Value::Null } else { json!(page.start_index.to_string()) },
            "transcriptEvents": [],
            "backend": "antigravity",
            "nativeCheckpointTimeline": c.local_projection_version > 0,
        });
        if let Some(side) = &c.side {
            response["ephemeral"] = json!(side.ephemeral);
            response["sideHistoryVersion"] = json!(1);
            response["inheritedTurnIds"] = json!([]);
        }
        Ok(response)
    }

    async fn history_from_turns_slice<T: std::borrow::Borrow<Value>>(
        self: &Arc<Self>,
        c: &Conversation,
        id: &str,
        turns_slice: &[T],
        payload: &Value,
        allow_edit: bool,
        defer_outputs: bool,
    ) -> anyhow::Result<Value> {
        let editable_target = if allow_edit {
            turns_slice
                .len()
                .checked_sub(1)
                .and_then(|idx| c.editable_last_message_from_turn(idx, turns_slice[idx].borrow()))
        } else {
            None
        };
        let project_one = |turn_seq: usize, raw: &Value| -> anyhow::Result<Value> {
            let mut turn = if defer_outputs {
                crate::session_store_bridge::defer_turn_outputs_for_view(
                    raw,
                    i64::try_from(turn_seq).unwrap_or(i64::MAX),
                    crate::session_store_bridge::DEFAULT_DEFER_OUTPUT_BYTES,
                )?
                .0
            } else {
                raw.clone()
            };
            project_antigravity_displayed_turn_with_edit(
                &c.id,
                &c.native_id,
                &mut turn,
                editable_target.as_ref(),
            );
            Ok(turn)
        };
        // 用户要求服务重启后可单轮重试恢复历史图片：与 Codex 对齐支持按 turnId 返回 scope="items"，
        // 由外层 attach_history_images 按原消息重新向内存 ImageRegistry 注册图片。
        if !payload["turnId"].is_null() {
            let turn_id = payload["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| error(400, "Antigravity 轮次标识无效"))?;
            if !payload["itemCursor"].is_null() {
                return Err(error(400, "Antigravity 消息分页游标无效"));
            }
            let (seq, turn) = turns_slice
                .iter()
                .enumerate()
                .find(|(_, turn)| turn.borrow()["id"] == turn_id)
                .map(|(seq, turn)| (seq, turn.borrow()))
                .ok_or_else(|| error(404, "Antigravity 会话轮次不存在"))?;
            let mut single = vec![project_one(seq, turn)?];
            if subagents::turns_have_subagent_cards(&single)
                && let Ok(discovery) = self.discover_resolved_subagents(c, None).await
            {
                subagents::reconcile_turn_subagent_cards(&mut single, &discovery.resolved);
            }
            let items = single
                .pop()
                .and_then(|mut t| t.get_mut("items").map(Value::take))
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            return Ok(json!({
                "ok": true,
                "scope": "items",
                "threadId": id,
                "turnId": turn_id,
                "data": items,
                "itemsPageComplete": true,
                "itemsComplete": true,
                "itemsNextCursor": Value::Null,
                "transcriptEvents": [],
                "backend": "antigravity",
            }));
        }
        let end = match &payload["cursor"] {
            Value::Null => turns_slice.len(),
            Value::String(value) => value
                .parse::<usize>()
                .ok()
                .filter(|n| *n <= turns_slice.len())
                .ok_or_else(|| error(400, "Antigravity 历史游标无效"))?,
            _ => return Err(error(400, "Antigravity 历史游标无效")),
        };
        // 支持前端首屏按更轻分页（如 limit=4）拉取，未传 limit 保持默认 10 轮兼容旧调用与测试；非法值返回 400。
        let page_limit = crate::service_history::parse_history_page_limit(&payload["limit"], 10)
            .map_err(|msg| error(400, msg))?;
        let start = end.saturating_sub(page_limit);
        let mut turns = Vec::with_capacity(end.saturating_sub(start));
        for seq in (start..end).rev() {
            turns.push(project_one(seq, turns_slice[seq].borrow())?);
        }
        // 仅当本页包含子智能体卡片时，按子转录实时核对终态，避免未发回信的子智能体卡片长期停留“开始工作”。
        if subagents::turns_have_subagent_cards(&turns) {
            let discovery = if c.turns.loaded_arc().is_some() {
                self.discover_resolved_subagents(c, None).await
            } else {
                self.discover_resolved_subagents_for_turns(c, &turns).await
            };
            if let Ok(discovery) = discovery {
                subagents::reconcile_turn_subagent_cards(&mut turns, &discovery.resolved);
            }
        }
        // 用户要求 Antigravity 遵循 agy CLI 原生单轮 update_steps 语义，按轮次展示各轮自己的 turn["plan"]，
        // 不下发 Claude 式的会话级 sessionPlan，避免旧轮次清单顺延到后续未更新计划的轮次底部。
        let mut response = json!({
            "ok": true,
            "threadId": id,
            "data": turns,
            "turnIds": turns_slice.iter().map(|turn| &turn.borrow()["id"]).collect::<Vec<_>>(),
            "nextCursor": if start == 0 { Value::Null } else { json!(start.to_string()) },
            "transcriptEvents": [],
            "backend": "antigravity",
            "nativeCheckpointTimeline": c.local_projection_version > 0,
        });
        if let Some(side) = &c.side {
            response["ephemeral"] = json!(side.ephemeral);
            response["sideHistoryVersion"] = json!(1);
            response["inheritedTurnIds"] = json!([]);
        }
        Ok(response)
    }

    /// 为自动命名服务提供 Antigravity 会话的当前标题与首条/近期对话文本，不启动 ACP 进程。
    pub(crate) async fn naming_context(&self, id: &str, initial: bool) -> anyhow::Result<Value> {
        anyhow::ensure!(!Self::is_subagent_id(id), "子智能体会话不参与自动命名");
        let c = self.conversation(id).await?;
        if let Some(reason) = c.side.as_ref().and_then(|s| s.readonly_reason()) {
            return Err(error(409, reason));
        }
        let first = super::conversation_naming::first_user_message(&c.turns);
        let first_raw = super::conversation_naming::first_user_message_raw(&c.turns);
        let is_side = c.is_side();
        let side_fallback = c
            .side
            .as_ref()
            .and_then(|s| s.default_title_fallback.clone())
            .unwrap_or_default();
        let fallback = if is_side {
            first
                .as_deref()
                .map(super::conversation_naming::side_title_from_message)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| side_fallback.clone())
        } else {
            super::conversation_naming::compact_title_preview(first.as_deref().unwrap_or(""), 36)
        };
        let eligible = if is_side {
            c.title.is_empty()
                || c.title == sides::SIDE_DEFAULT_TITLE
                || (!fallback.is_empty() && c.title == fallback)
                || (!side_fallback.is_empty() && c.title == side_fallback)
                || first_raw
                    .as_deref()
                    .or(first.as_deref())
                    .is_some_and(|raw| super::quote_refs::matches_default_title(&c.title, raw, 15))
        } else {
            c.title.is_empty()
                || c.title == "Antigravity 会话"
                || c.title == "新会话"
                || (!fallback.is_empty() && c.title == fallback)
                || first_raw
                    .as_deref()
                    .or(first.as_deref())
                    .is_some_and(|raw| super::quote_refs::matches_default_title(&c.title, raw, 36))
        };
        let first_assistant_summary = if initial && !is_side {
            super::conversation_naming::first_turn_assistant_summary(&c.turns)
        } else {
            None
        };
        // 自动周期刷新已由 conversation_naming::workflow 的 !record.side 门控；
        // 手动触发“重新生成标题 / 恢复自动命名 / 重试”走 initial == false，侧边会话同样需要提供近期消息上下文。
        let refresh = super::conversation_naming::recent_turns_refresh_context(&c.turns, initial);
        let title_source = if eligible {
            "preview"
        } else if first.is_none() {
            "unknown"
        } else {
            "external"
        };
        Ok(super::conversation_naming::build_naming_context_value(
            super::conversation_naming::NamingContextPayload {
                title: json!(c.title),
                expected_name: json!(c.title),
                eligible,
                title_source,
                side: Some(is_side),
                first_user_message: if initial { first } else { None },
                first_user_message_raw: first_raw,
                omit_null_raw: false,
                first_assistant_summary: Some(first_assistant_summary),
                refresh,
            },
        ))
    }
}

fn sanitize_maintenance_reason(reason: Option<&str>) -> String {
    let cleaned: String = reason
        .unwrap_or("")
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_MAINTENANCE_REASON_CHARS)
        .collect()
}

fn write_unique_maintenance_backup(
    backup_dir: &Path,
    safe_tid: &str,
    now: u64,
    bytes: &[u8],
) -> anyhow::Result<PathBuf> {
    use std::io::Write;

    std::fs::create_dir_all(backup_dir)?;
    let filename = format!(
        "rebind-{safe_tid}-{now}-{}.json",
        uuid::Uuid::new_v4().simple()
    );
    let backup_path = backup_dir.join(filename);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&backup_path)
        .with_context(|| format!("无法创建不可覆盖维护备份：{}", backup_path.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);

    // 保留最近 50 份重绑备份，按修改时间淘汰更旧记录，防止长期积累撑满磁盘。
    if let Ok(entries) = std::fs::read_dir(backup_dir) {
        let mut backups: Vec<(std::time::SystemTime, PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name();
                let name_str = name.to_str()?;
                if !name_str.starts_with("rebind-") || !name_str.ends_with(".json") {
                    return None;
                }
                let meta = entry.metadata().ok()?;
                if !meta.is_file() {
                    return None;
                }
                let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                Some((modified, entry.path()))
            })
            .collect();
        if backups.len() > MAX_MAINTENANCE_BACKUPS {
            backups.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
            for (_, stale) in backups.into_iter().skip(MAX_MAINTENANCE_BACKUPS) {
                let _ = std::fs::remove_file(stale);
            }
        }
    }
    Ok(backup_path)
}

/// 对 `/api/read/turnsAround` 读出的 Antigravity 轮次执行与 `Conversation::displayed_turn_with_edit(..., false)`
/// 一致的纯展示投影与 `Strict` 公开边界清洗（不触碰冷会话读盘与外部进程占用探测）。
fn project_antigravity_displayed_turn(thread_id: &str, native_id: &str, turn: &mut Value) {
    project_antigravity_displayed_turn_with_edit(thread_id, native_id, turn, None);
}

/// 统一的 Antigravity 轮次展示投影与公开边界清洗（`Conversation::displayed_turn_with_edit`、
/// `/api/read/history` SQLite 主读路径与 `/api/read/turnsAround` 共用，杜绝双口径漂移）。
pub(super) fn project_antigravity_displayed_turn_with_edit(
    thread_id: &str,
    native_id: &str,
    turn: &mut Value,
    editable_target: Option<&(String, String)>,
) {
    let skip_timestamps =
        elves_protocol_types::TurnRef::new(turn).agy_replayed_without_timestamps();
    let turn_in_progress = turn["status"] == "inProgress";
    let is_local = turn_sync::is_local_turn(turn);
    let turn_id = turn["id"].clone();
    checkpoints::display(turn);
    // 先由子代理装饰消费 `_agySubagentNativeId` 生成可点击的 `agentThreadId`，
    // 末尾再统一经 `public_sanitize::sanitize_public_turn(..., Strict)` 剥离全部内部 `_` 键。
    subagents::decorate_turn_with_native(thread_id, native_id, turn);
    if let Some(items) = turn["items"].as_array_mut() {
        // 明确给前端下一个原生条目的位置；晚到的完成快照也不能把自动压缩推到所有回复之后。
        let mut next_id = Value::Null;
        for item in items.iter_mut().rev() {
            if item["nativeCheckpointStep"].is_u64() {
                item["beforeItemId"] = next_id.clone();
            } else {
                next_id = item["id"].clone();
            }
        }
        for item in items.iter_mut() {
            if !turn_in_progress && let Some(obj) = item.as_object_mut() {
                // 非活跃历史轮次防御性剥离待生效引导标记，确保仅运行中轮次的待生效引导固定在底部承接区。
                obj.remove("pendingSteering");
            }
            if item["type"] == "userMessage" {
                // 用户要求（2026-12-02 / 2026-12-09）：Antigravity 仅开放最后一条原始用户消息经官方 `/rewind` 编辑，
                // 队列门控对齐 Claude（放行普通/已暂停排队消息与取回草稿），较早历史轮次、运行中、等待审批、外部占用、含引导或未确认消息时保持 editable: false。
                let is_editable = editable_target.is_some_and(|(t_id, m_id)| {
                    turn_id.as_str() == Some(t_id.as_str())
                        && item["id"].as_str() == Some(m_id.as_str())
                });
                item["messageMetadata"] = json!({
                    "turnId": turn_id,
                    "messageId": item["id"],
                    "editable": is_editable,
                });
            }
        }
    }
    // 用户要求 Antigravity 与 Codex/Claude 统一在消息操作栏展示真实时间：
    // 在检查点插槽与内部字段清理之后复用统一时间投影，自动兼容已落盘的旧托管轮次与本地转录轮次；
    // 对不含原生时间戳的 ACP session/load 回放轮次（_agyReplayedWithoutTimestamps）明确跳过，禁止伪造时间。
    if !skip_timestamps {
        crate::service_history::project_message_timestamps(turn);
    }
    // 兼容已落盘的存量旧 AGY 轮次：非运行态轮次在展示投影出口剥离遗留哨兵并补齐 `goalCompleted` 事件项。
    if !turn_in_progress {
        let duration_source = if is_local { "calculated" } else { "observed" };
        turn_sync::project_turn_goal_completion(turn, None, None, duration_source);
    }
    // 统一在展示投影出口剥离 turn / items[*] / content[*] 中除 `_meta` 外的全部内部 `_` 字段，
    // 避免 `_namingPrompt`、`_agyExternalMedia`、`_sessionMissing` 等控制字段外泄。
    crate::public_sanitize::sanitize_public_turn(
        turn,
        crate::public_sanitize::SanitizeProfile::Strict,
    );
}

/// Antigravity 阶段 B 待经单一写入者同步原子落盘至 `session-store.db` 的非删除类单条提交指令。
enum AntigravitySessionCommit {
    UpdateMeta(u64, crate::session_store_bridge::SessionMetaInput),
    Incremental(crate::session_store_bridge::IncrementalMirrorInput),
}

/// 根据修改前快照补齐 Antigravity 增量写入所需的对齐基线与兜底 diff（不触碰未加载冷会话）。
fn prepare_antigravity_dirty_delta(
    prev: Option<&Conversation>,
    turns_arc: &crate::turn_cache::SharedTurnVec,
    dirty: &mut crate::session_store_bridge::TurnDirtyLog,
) -> (Option<usize>, Option<i64>) {
    let Some(old) = prev.filter(|c| !c.deleted) else {
        dirty.mark_full();
        return (None, None);
    };
    let prev_updated_at_ms = Some(i64::try_from(old.updated_at).unwrap_or(i64::MAX));
    let prev_active_len = old.turns.loaded_arc().map(|old_arc| {
        if dirty.is_empty() && !Arc::ptr_eq(&old_arc, turns_arc) {
            dirty.capture_diff_baseline(&old_arc);
        }
        crate::session_store_bridge::count_active_turns(&old_arc)
    });
    (prev_active_len, prev_updated_at_ms)
}

/// 安装升级检查辅助：判断存档中是否存在正在执行的 Antigravity 会话。
pub(crate) fn saved_execution_active(directory: &Path) -> bool {
    let saved = match crate::storage::read_only(directory, crate::storage::Domain::Antigravity) {
        Ok(Some(saved)) => saved,
        Ok(None) => return false,
        Err(_) => return true,
    };
    saved["conversations"]
        .as_object()
        .into_iter()
        .flat_map(|map| map.values())
        .filter(|conv| conv["deleted"] != true)
        .any(|conv| conv["activeTurnId"].as_str().is_some_and(|s| !s.is_empty()))
}

#[cfg(test)]
pub(crate) fn test_project_displayed_turn(thread_id: &str, native_id: &str, turn: &mut Value) {
    project_antigravity_displayed_turn(thread_id, native_id, turn);
}

#[cfg(test)]
pub(crate) fn test_m6_dedup_turn(turn: &mut Value) -> usize {
    projection::dedup_settled_dynamic_tool_calls_in_turn(turn)
}

#[cfg(test)]
pub(crate) fn test_m6_probe_paths(
    turn: &Value,
    late_update: &Value,
    parent_native_id: &str,
) -> (Value, bool, u64, Vec<Value>) {
    let mut late_turn = turn.clone();
    let _ = projection::apply_session_update(&mut late_turn, late_update, 1_700_000_099_000);
    let schedule_handoff = turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|it| it["tool"] == "schedule")
        .is_some_and(|it| task_notices::background_handoff(it, parent_native_id));
    let slice = std::slice::from_ref(turn);
    let sig = subagents::turns_subagent_signature(slice);
    let refs = subagents::collect_from_turns(parent_native_id, slice)
        .into_iter()
        .map(|s| {
            json!({
                "nativeId": s.native_id,
                "parentNativeId": s.parent_native_id,
                "name": s.name,
                "typeName": s.type_name,
                "requestedModel": s.requested_model,
                "activationCount": s.activation_count,
            })
        })
        .collect();
    (late_turn, schedule_handoff, sig, refs)
}

#[cfg(test)]
mod tests;
