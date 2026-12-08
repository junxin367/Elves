//! Antigravity 会话执行后端：调用官方运行时与上游在线能力严格经官方 CLI 的 ACP（Agent Client Protocol）协议处理；
//! 本地用户配置文件与本地已落盘对话转录按本机或所属 WSL 实例直接只读/安全写入（见 AGENTS.md）。

pub(crate) mod agy_update;
pub(crate) mod acp;
mod acp_pool;
mod admin;
mod checkpoints;
mod commands;
mod compaction;
mod discovery_read;
mod occupancy_sync;
mod runtime_events;
mod runtime_host;
mod turn_dispatch;
mod elicitation;
mod input_receipt;
pub(crate) mod local_store;
pub(crate) mod order_barrier;
pub(crate) mod projection;
pub(crate) mod queue;
mod quota_identity;
mod quota_tui;
mod rewind_tui;
mod runtime_reclaim;
pub use rewind_tui::{AGY_STATUSLINE_SINK_ARG, run_agy_statusline_sink};
mod sides;
mod steering;
pub(crate) mod subagents;
mod task_notices;
mod transcript_metrics;
pub(crate) mod usage;
mod deletion;

use std::collections::{BTreeMap, HashMap, HashSet};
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
use super::{ApiError, HarnessAuthorization, HarnessController, now_ms};

const TURNS_DIR: &str = "antigravity-session-turns";
// 解析规则同样属于缓存键；即使原生文件未变，已打开过的会话也须重新核对
// （v3 补算自动压缩耗时，v4 投影子智能体关联，v5 为托管会话增量回补外部命令行续聊轮次，
//  v6 补齐本地转录 ask_question 用户问答气泡投影与托管前缀回填，
//  v7 补齐本地转录 userMessage/agentMessage 原生 created_at 时间戳，
//  v8 补齐官方 `/rewind` 后追加转录的 step_index 倒退截断语义，
//  v9 补齐外部本地转录用户消息附带图片元数据的记录与编辑保留校验，
//  v10 补齐托管轮次 collabAgentToolCall 子智能体身份与状态从本地转录回填）。
const TRANSCRIPT_PROJECTION_VERSION: u8 = 11;
const MAX_MAINTENANCE_BACKUPS: usize = 50;
const MAX_MAINTENANCE_REASON_CHARS: usize = 256;
const CATALOG_TTL: Duration = Duration::from_secs(300);
// agy 更新（用户要求 2026-12-05：启动程序时更新一次，之后空闲时更新）：服务启动后延迟 20 秒开始；
// 之后不再固定间隔轮询，由 `agy_update` 按各实例的下次到期时间决定休眠多久（检查间隔与空闲规则见该模块文档）。
#[cfg(not(test))]
const UPDATE_STARTUP_DELAY: Duration = Duration::from_secs(20);
// 空闲会话进程回收（用户确认 2026-12-05：空闲 5 分钟、每实例最多 8 个，参数见 `runtime_reclaim::ReclaimPolicy`）：每 30 秒扫描一轮。
#[cfg(not(test))]
const RECLAIM_SWEEP_INTERVAL: Duration = Duration::from_secs(30);
// 探测等待 available_commands_update 超时时仅短退避，不将假阴性固化 300s。
const COMMAND_TIMEOUT_TTL: Duration = Duration::from_secs(15);
// 用户要求（2026-12-02）：对齐 Claude 架构，Antigravity 会话发现改为纯本地只读逻辑（只读 `conversation_summaries.db`），
// 绝不冷启动 `agy acp`、不拉起 MCP、不复用任何活跃会话连接；本机 10s / WSL 30s 节流，失败按 60s 退避。
const DISCOVERY_TTL: Duration = Duration::from_secs(10);
const WSL_DISCOVERY_TTL: Duration = Duration::from_secs(30);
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
        failure
    } else {
        ApiError::new(503, format!("Antigravity ACP 操作失败：{failure}")).into()
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SavedStore {
    conversations: BTreeMap<String, Conversation>,
}

/// Antigravity 存档双层锁（Publish-After-Commit）：
/// - `write`：`tokio::sync::Mutex<SavedStore>` 串行化全部事务性写操作，100% 保留原有 `persist_locked` 回滚契约；
/// - `published`：`std::sync::RwLock<Arc<SavedStore>>` 仅对外发布已提交快照（内部 `turns` 为 `SharedTurns(Arc)` 零深拷贝），
///   全部只读路径（conversation/detail/history/sidebar/add_known_instances）走 10ns 无锁并发读，
///   在 `persist_locked` 等待正文文件与 SQLite 落盘期间不堵读者且失败绝不暴露脏数据。
struct SavedSlot {
    write: Mutex<SavedStore>,
    published: std::sync::RwLock<Arc<SavedStore>>,
    /// 仅在持有 `write` 锁期间读写：标记由 `persist_locked` 显式控制 `published` 发布，
    /// 防止落盘失败时 Drop 发布未提交脏状态，同时避免成功路径双克隆。
    suppress_drop_publish: AtomicBool,
}

struct SavedGuard<'a> {
    guard: tokio::sync::MutexGuard<'a, SavedStore>,
    slot: &'a SavedSlot,
    dirty: bool,
}

impl SavedSlot {
    fn new(initial: SavedStore) -> Self {
        let published = std::sync::RwLock::new(Arc::new(initial.clone()));
        Self {
            write: Mutex::new(initial),
            published,
            suppress_drop_publish: AtomicBool::new(false),
        }
    }

    fn read_snapshot(&self) -> Arc<SavedStore> {
        self.published
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn suppress_drop_publish(&self) {
        self.suppress_drop_publish.store(true, Ordering::Release);
    }

    fn publish(&self, saved: &SavedStore) {
        *self.published.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(saved.clone());
    }

    async fn lock(&self) -> SavedGuard<'_> {
        let guard = self.write.lock().await;
        self.suppress_drop_publish.store(false, Ordering::Release);
        SavedGuard {
            guard,
            slot: self,
            dirty: false,
        }
    }
}

impl std::ops::Deref for SavedGuard<'_> {
    type Target = SavedStore;
    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl std::ops::DerefMut for SavedGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.dirty = true;
        // 若调用方在 persist_locked 之后继续修改纯内存字段，重新允许 Drop 发布最新内存态。
        self.slot
            .suppress_drop_publish
            .store(false, Ordering::Release);
        &mut self.guard
    }
}

impl SavedGuard<'_> {
    /// 在释放 `saved` 写锁前主动将当前内存态发布给只读快照（尊重 `suppress_drop_publish` 且清除 `dirty` 避免 Drop 重复克隆），
    /// 以便随后的同步 SSE 广播与 `saved` 提交顺序完全一致且读者立即看到最新状态。
    fn publish_now(&mut self) {
        if self.dirty
            && !self
                .slot
                .suppress_drop_publish
                .load(Ordering::Acquire)
        {
            self.slot.publish(&self.guard);
            self.dirty = false;
        }
    }
}

impl Drop for SavedGuard<'_> {
    fn drop(&mut self) {
        if self.dirty
            && !self
                .slot
                .suppress_drop_publish
                .swap(false, Ordering::AcqRel)
        {
            self.slot.publish(&self.guard);
        }
    }
}

/// 手动压缩临时切换压缩模型时的恢复记录；压缩结束、失败、中断或重连后必须切回原会话模型。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactionModelRestore {
    original_model: String,
    #[serde(default)]
    original_effort: String,
    compaction_model: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    #[serde(default = "antigravity_backend")]
    backend: String,
    id: String,
    native_id: String,
    project_id: Value,
    cwd: String,
    linux_cwd: String,
    config: EnvConfig,
    title: String,
    model: String,
    effort: String,
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    permission_revision: u64,
    #[serde(default)]
    available_modes: Vec<String>,
    created_at: u64,
    updated_at: u64,
    pinned: bool,
    unread: bool,
    deleted: bool,
    #[serde(default)]
    discovered: bool,
    #[serde(default)]
    history_loaded: bool,
    #[serde(default)]
    local_transcript_mtime_ms: u64,
    #[serde(default)]
    local_transcript_len: u64,
    #[serde(default)]
    local_projection_version: u8,
    #[serde(skip)]
    observed_checkpoint_step: Option<(u64, bool, bool)>,
    #[serde(skip)]
    observed_usage_step: Option<u64>,
    #[serde(default)]
    edit_history_head: String,
    #[serde(default)]
    token_usage: Value,
    #[serde(default)]
    goal: Value,
    /// 该会话 ACP `available_commands_update` 实测是否唯一宣告了内置 `/goal` 命令。
    #[serde(default)]
    supports_native_goal: Option<bool>,
    /// 该会话 ACP `initialize` 实测是否宣告了标准 `sessionCapabilities.fork` 能力。
    #[serde(default)]
    supports_native_fork: Option<bool>,
    /// 该会话 ACP `initialize` 实测是否同时宣告了侧边会话所需的 `sessionCapabilities.fork` 与 `_meta.antigravity.systemPrompt.append`。
    #[serde(default)]
    supports_native_side: Option<bool>,
    /// 由“分支到新聊天”创建时保存的来源聊天信息（与 Codex `forkedFrom` 对齐）。
    #[serde(default)]
    forked_from: Option<Value>,
    /// 侧边会话元数据（普通主会话为 `None`；非空时按侧边生命周期隔离主列表、历史切片与边界重注入）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    side: Option<SideConversationState>,
    #[serde(default)]
    remote_queue: AntigravityQueue,
    #[serde(default)]
    active_turn_id: Option<String>,
    /// 纯内存运行态：当 `active_turn_id` 为空（`session/prompt` 已返回）但存活 ACP 连接因原生 Reactive Wakeup
    /// 继续推来真实执行流时，记录被动唤醒状态（与旧末轮持久化终态解耦，服务重启天然归零）。
    #[serde(skip)]
    passive_wakeup: PassiveWakeupState,
    #[serde(default)]
    compaction: Value,
    #[serde(default)]
    compaction_model_restore: Option<CompactionModelRestore>,
    /// 单轮会话经官方 `/rewind` 清空后改建新原生会话时，记录被替代的旧原生 ID，防止历史发现重复导入。
    #[serde(default)]
    superseded_native_ids: Vec<String>,
    /// 多轮会话经官方 `/rewind` 原位回退后记录当下本地转录文件长度；
    /// 在新一轮实际追加写入（文件增长）前忽略该旧尾部的增量同步，避免重发失败窗口期把已回退轮次补回。
    #[serde(default)]
    rewound_transcript_len: Option<u64>,
    #[serde(default, skip_serializing)]
    turns: SharedTurns,
}

/// 写时复制（COW）的轮次列表包装：允许 `Conversation::clone()` 在全局 `saved` 锁内仅执行 O(1) `Arc::clone`，
/// 避免切会话并发调用 `self.conversation(id)` 时反复深拷贝数 MiB 的历史 `Vec<Value>`；写入时按需 `Arc::make_mut`。
#[derive(Clone, Default, Debug, PartialEq, Eq)]
struct SharedTurns(Arc<Vec<Value>>);

impl std::ops::Deref for SharedTurns {
    type Target = Vec<Value>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::ops::DerefMut for SharedTurns {
    fn deref_mut(&mut self) -> &mut Self::Target {
        Arc::make_mut(&mut self.0)
    }
}

impl From<Vec<Value>> for SharedTurns {
    fn from(value: Vec<Value>) -> Self {
        Self(Arc::new(value))
    }
}

impl PartialEq<Vec<Value>> for SharedTurns {
    fn eq(&self, other: &Vec<Value>) -> bool {
        self.0.as_ref() == other
    }
}

impl<'a> IntoIterator for &'a SharedTurns {
    type Item = &'a Value;
    type IntoIter = std::slice::Iter<'a, Value>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.iter()
    }
}

impl<'a> IntoIterator for &'a mut SharedTurns {
    type Item = &'a mut Value;
    type IntoIter = std::slice::IterMut<'a, Value>;
    fn into_iter(self) -> Self::IntoIter {
        Arc::make_mut(&mut self.0).iter_mut()
    }
}

impl Serialize for SharedTurns {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for SharedTurns {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Vec::<Value>::deserialize(deserializer).map(Self::from)
    }
}

struct InflightMapGuard<'a, K: Eq + std::hash::Hash, V> {
    map: &'a std::sync::Mutex<HashMap<K, V>>,
    key: Option<K>,
}

impl<K: Eq + std::hash::Hash, V> Drop for InflightMapGuard<'_, K, V> {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            self.map.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
        }
    }
}

struct TranscriptSyncInflightGuard {
    service: Arc<Antigravity>,
    key: Option<String>,
}

impl Drop for TranscriptSyncInflightGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            self.service
                .transcript_sync_inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
        }
    }
}

const READ_OCCUPANCY_CACHE_TTL: Duration = Duration::from_secs(2);
/// 侧栏列表 WSL 外部占用短 TTL 缓存（仅用于 `merge_sidebar_instances` 展示锁图标，绝不用于发送/删除/回退等写路径）：
/// - 5 秒内新鲜直接复用，消除每次刷新冷启 `wsl.exe python3`（实测 245~322ms）；
/// - 5~15 秒内先返回上次快照并后台异步刷新，状态变化时自动广播 `remote/sidebarChanged`；
/// - 任何自托管租约切换均会递增 `read_occupancy_cache_epoch` 立即失效缓存。
const SIDEBAR_WSL_OCCUPANCY_FRESH_TTL: Duration = Duration::from_secs(5);
const SIDEBAR_WSL_OCCUPANCY_STALE_TTL: Duration = Duration::from_secs(15);

#[derive(Clone)]
struct SidebarWslOccupancyCacheEntry {
    checked_at: Instant,
    epoch: u64,
    states: HashMap<String, Option<&'static str>>,
}

fn antigravity_backend() -> String {
    "antigravity".into()
}

/// 纯内存被动唤醒（Reactive Wakeup）状态机：与旧末轮历史终态（completed/failed/interrupted/_stopRequested）解耦。
#[derive(Clone, Default)]
struct PassiveWakeupState {
    turn_id: Option<String>,
    started_at_ms: Option<u64>,
    stop_requested: bool,
    stop_deadline_ms: Option<u64>,
    /// 最近一次因用户手动停止收敛退出被动活跃态的时间戳（ms），用于在短冷却窗内屏蔽残余尾帧复活及取消迟到审批。
    recent_stopped_at_ms: Option<u64>,
    baseline_tail: Option<local_store::TranscriptTailCursor>,
    last_known_tail: Option<local_store::TranscriptTailCursor>,
    /// 自上次本地转录同步或捕获最新 `IdleYielded` 尾游标以来是否启动过新受管轮次/压缩/原位回退：
    /// 为 true 时禁止拿更早轮次的 `local_transcript_mtime_ms` 当回退基线，防止跨轮误判旧 DONE。
    dirty_since_sync: bool,
    /// 启动新受管轮次/压缩前记录的上一轮尾游标：异步尾读仅采纳严格推进于该游标的新 `IdleYielded`，
    /// 防止 ACP `PromptResponse` 先于 JSONL 刷盘时误把旧轮 DONE 写回 `last_known_tail` 击穿 `dirty_since_sync`。
    pre_dirty_baseline: Option<local_store::TranscriptTailCursor>,
    /// 当 `dirty_since_sync == true && pre_dirty_baseline.is_none()` 时，
    /// 明确标记磁盘上不存在可能被误采的旧轮 `IdleYielded`（如尚未观测到任何本地转录的新会话、
    /// 原位 `/rewind` 已有 `rewound_transcript_len` 守门、或刚在磁盘观测到非旧 DONE 的 `ActiveOrPending`），
    /// 允许后续首次落盘的 `IdleYielded` 建基线并清脏，防止多轮重试或半途刷盘后永久锁死脏态。
    allow_unbaselined_idle_capture: bool,
    /// 本轮/本波脏态放行授权（无论是 `pre_dirty_baseline` 还是 `allow_unbaselined_idle_capture`）是否已被当前工作单元消费：
    /// 一旦尚未清脏即再次进入下一轮受管写入（`mark_dirty_for_new_work`）或下一波被动唤醒（`on_enter_passive_wave` / `settle_passive_active(None)`），
    /// 必须立即撤销已消费的旧基线/一次性许可并清零 `last_canonical_watermark`，回退 `(dirty=true, pre=None, allow=false)` 维持 Fail-Closed。
    dirty_authorization_consumed: bool,
    /// 本 `native_id` 尚未在磁盘观测到任何非空本地转录文件（新建会话、单轮回退清空或预检确认磁盘无文件）；
    /// 一旦任意只读同步/尾读见到转录文件即置为 false。
    confirmed_no_transcript_on_disk: bool,
    /// `handle_session_update` 等路径为强制重读清零 `local_transcript_mtime_ms/len` 前缓存的同源规范水位 `(mtime_ms, file_len)`，
    /// 防止清零后遇到半途刷盘或新一轮受管写入时丢失原有回退基线。
    last_canonical_watermark: Option<(u64, u64)>,
}

impl PassiveWakeupState {
    fn new_without_transcript() -> Self {
        Self {
            confirmed_no_transcript_on_disk: true,
            ..Self::default()
        }
    }

    fn is_active(&self) -> bool {
        self.turn_id.is_some()
    }

    fn turn_id(&self) -> Option<&str> {
        self.turn_id.as_deref()
    }

    fn in_post_stop_cooldown(&self, now: u64) -> bool {
        self.recent_stopped_at_ms.is_some_and(|stopped| {
            now.saturating_sub(stopped) < PASSIVE_POST_STOP_REENTRY_COOLDOWN.as_millis() as u64
        })
    }

    fn on_enter_passive_wave(&mut self) {
        self.confirmed_no_transcript_on_disk = false;
        if self.dirty_since_sync && self.dirty_authorization_consumed {
            self.pre_dirty_baseline = None;
            self.allow_unbaselined_idle_capture = false;
            self.dirty_authorization_consumed = false;
            self.last_canonical_watermark = None;
        }
    }

    fn effective_canonical_watermark(
        &self,
        local_transcript_mtime_ms: u64,
        local_transcript_len: u64,
    ) -> Option<(u64, u64)> {
        if local_transcript_mtime_ms > 0 {
            Some((local_transcript_mtime_ms, local_transcript_len))
        } else {
            self.last_canonical_watermark
        }
    }

    fn effective_baseline(
        &self,
        local_transcript_mtime_ms: u64,
        local_transcript_len: u64,
    ) -> Option<local_store::TranscriptTailCursor> {
        let canonical = self.effective_canonical_watermark(
            local_transcript_mtime_ms,
            local_transcript_len,
        );
        self.last_known_tail.or_else(|| {
            (!self.dirty_since_sync)
                .then_some(canonical)
                .flatten()
                .map(|(mtime_ms, file_len)| {
                    local_store::TranscriptTailCursor::from_canonical_watermark(mtime_ms, file_len)
                })
        })
    }

    fn clear_active(&mut self) {
        self.turn_id = None;
        self.started_at_ms = None;
        self.stop_requested = false;
        self.stop_deadline_ms = None;
        self.baseline_tail = None;
    }

    /// 轨迹切换/回退/重载或启动新受管轮次时彻底清空运行态与旧转录尾游标，防止旧分支较大 `step_index` 污染后续收敛判断。
    fn reset_all(&mut self) {
        self.clear_active();
        self.recent_stopped_at_ms = None;
        self.last_known_tail = None;
        self.dirty_since_sync = false;
        self.pre_dirty_baseline = None;
        self.allow_unbaselined_idle_capture = false;
        self.dirty_authorization_consumed = false;
        self.confirmed_no_transcript_on_disk = false;
        self.last_canonical_watermark = None;
    }

    /// 新受管轮次或手动压缩启动时保留旧轮基线并标脏，供结束后异步尾读核验磁盘确已推进再清脏。
    /// 若上一脏态工作单元已消费过基线/一次性许可且尚未清脏，则绝不把更早轮次的旧基线或 `RewoundInPlace` 许可继续续借给本轮。
    fn mark_dirty_for_new_work(
        &mut self,
        local_transcript_mtime_ms: u64,
        local_transcript_len: u64,
    ) {
        let was_dirty = self.dirty_since_sync;
        let was_consumed = self.dirty_authorization_consumed;
        let was_confirmed_absent = self.confirmed_no_transcript_on_disk;
        let was_fresh_unbaselined = self.allow_unbaselined_idle_capture && !was_consumed;
        let fresh_pre_dirty = (!was_consumed).then_some(self.pre_dirty_baseline).flatten();
        // 与 `effective_baseline()` 保持同一不变式：仅在非脏态允许参考 `local_transcript_mtime_ms/len`，
        // 一旦进入脏态绝不再拿旧水位复活 `pre_dirty_baseline` 或 `last_canonical_watermark`。
        let canonical = (!was_dirty)
            .then(|| {
                self.effective_canonical_watermark(
                    local_transcript_mtime_ms,
                    local_transcript_len,
                )
            })
            .flatten();
        let prev = self
            .last_known_tail
            .or(fresh_pre_dirty)
            .or_else(|| {
                canonical.map(|(mtime_ms, file_len)| {
                    local_store::TranscriptTailCursor::from_canonical_watermark(
                        mtime_ms, file_len,
                    )
                })
            });
        let allow_unbaselined = prev.is_none() && (was_confirmed_absent || was_fresh_unbaselined);
        self.reset_all();
        self.dirty_since_sync = true;
        self.pre_dirty_baseline = prev;
        self.allow_unbaselined_idle_capture = allow_unbaselined;
        // 消费一次性脏态放行授权且不再跨轮透传 `confirmed_no_transcript_on_disk`：
        // 若后续未清脏即进入下一轮受管写入或被动唤醒波次即刻撤销；
        // 若本轮确未落盘失败，下次发消息前的 sync 会经 `confirm_transcript_absent` 实测重设。
        self.dirty_authorization_consumed = prev.is_some() || allow_unbaselined;
        self.last_canonical_watermark = canonical;
    }

    fn can_capture_idle_tail(&self, tail_snap: &local_store::TranscriptTailSnapshot) -> bool {
        if tail_snap.state != local_store::TranscriptTailState::IdleYielded
            || tail_snap.file_len == 0
        {
            return false;
        }
        if !self.dirty_since_sync {
            return true;
        }
        match self.pre_dirty_baseline {
            Some(prev) => tail_snap.is_advanced_past(Some(prev), None),
            None => self.allow_unbaselined_idle_capture,
        }
    }

    /// 统一将只读同步观测到的磁盘尾快照收敛到被动唤醒基线状态机：
    /// - 满足推进门禁的 `IdleYielded` 立即更新 `last_known_tail` 并清脏；
    /// - 脏态且 `pre_dirty_baseline == None` 时：遇到 `ActiveOrPending` 放开下一份 `IdleYielded` 清脏（且挂一次性撤销守卫）；
    ///   遇到来源不明的 `IdleYielded` 本次保守维持脏态，同时以该游标锚定未消费的 `pre_dirty_baseline`，
    ///   确保后续磁盘再推进时即可清脏自愈，彻底消除 `(dirty=true, pre=None, allow=false)` 永久锁死；
    /// - 非脏状态遇到半途落盘（`ActiveOrPending` / `Unknown`）置脏前保留旧基线到 `pre_dirty_baseline` 并标记已挂一次性消费守卫。
    fn record_observed_tail(
        &mut self,
        tail_snap: &local_store::TranscriptTailSnapshot,
        prev_canonical_watermark: Option<(u64, u64)>,
        current_canonical_watermark: Option<(u64, u64)>,
    ) {
        self.confirmed_no_transcript_on_disk = false;
        if self.can_capture_idle_tail(tail_snap) {
            self.last_known_tail = Some(tail_snap.cursor());
            self.dirty_since_sync = false;
            self.pre_dirty_baseline = None;
            self.allow_unbaselined_idle_capture = false;
            self.dirty_authorization_consumed = false;
            self.last_canonical_watermark = None;
            return;
        }
        if self.dirty_since_sync {
            self.last_known_tail = None;
            if self.pre_dirty_baseline.is_none() {
                if tail_snap.state == local_store::TranscriptTailState::ActiveOrPending {
                    self.allow_unbaselined_idle_capture = true;
                    // 空闲态半途刷盘授予的一次性放行许可在进入新一波被动唤醒或新受管轮次时必须撤销，
                    // 防止前序轮次随后刷完旧 DONE 却被后续新工作误采。
                    self.dirty_authorization_consumed = true;
                } else if tail_snap.state == local_store::TranscriptTailState::IdleYielded
                    && tail_snap.file_len > 0
                    && !self.allow_unbaselined_idle_capture
                {
                    self.pre_dirty_baseline = Some(tail_snap.cursor());
                    self.dirty_authorization_consumed = false;
                }
            }
            return;
        }
        if tail_snap.state != local_store::TranscriptTailState::IdleYielded {
            let preserved_prev = self
                .last_known_tail
                .or(self.pre_dirty_baseline)
                .or_else(|| {
                    prev_canonical_watermark.and_then(|(mtime_ms, file_len)| {
                        (mtime_ms > 0).then_some(
                            local_store::TranscriptTailCursor::from_canonical_watermark(
                                mtime_ms, file_len,
                            ),
                        )
                    })
                });
            self.last_known_tail = None;
            self.dirty_since_sync = true;
            if let Some(prev) = preserved_prev {
                self.pre_dirty_baseline = Some(prev);
                self.allow_unbaselined_idle_capture = false;
                self.dirty_authorization_consumed = true;
            } else if tail_snap.state == local_store::TranscriptTailState::ActiveOrPending {
                self.pre_dirty_baseline = None;
                self.allow_unbaselined_idle_capture = true;
                self.dirty_authorization_consumed = true;
            } else {
                self.pre_dirty_baseline =
                    current_canonical_watermark.and_then(|(mtime_ms, file_len)| {
                        (mtime_ms > 0).then_some(
                            local_store::TranscriptTailCursor::from_canonical_watermark(
                                mtime_ms, file_len,
                            ),
                        )
                    });
                self.allow_unbaselined_idle_capture = false;
                self.dirty_authorization_consumed = self.pre_dirty_baseline.is_some();
            }
        }
    }
}

/// 若末轮最后一条即为官方 `agy acp` 拆分出的实时错误项，返回该条错误专属的去重暂停键
///（`<turn_id>:<error_item_id>`），使同一末轮在被动唤醒期间再次出现新错误时仍可重新暂停队列。
fn turn_ended_with_acp_error_key(turn: &Value, fallback_index: usize) -> Option<String> {
    let last_item = turn["items"].as_array()?.last()?;
    if last_item["type"] != "error" || last_item["source"] != "antigravity" {
        return None;
    }
    let turn_id = turn["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("turn-index-{fallback_index}"));
    let item_id = last_item["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("error");
    Some(format!("{turn_id}:{item_id}"))
}

/// 收尾被动唤醒末轮中残留的进行中条目（排除独立生命周期的 `collabAgentToolCall` 与用户消息），
/// 返回状态发生变更的条目快照列表，供 `settle_passive_active` 广播与 `Antigravity::new` 启动自愈共用。
fn finalize_lingering_passive_items(turn: &mut Value, now: u64) -> Vec<Value> {
    let mut updated = Vec::new();
    let Some(items) = turn["items"].as_array_mut() else {
        return updated;
    };
    for item in items.iter_mut() {
        if matches!(item["type"].as_str(), Some("agentMessage" | "reasoning"))
            && item["status"] == "inProgress"
        {
            item["status"] = json!("completed");
            if item["type"] == "agentMessage"
                && item["sentAtMs"].is_null()
                && let Some(started) = item["startedAtMs"].as_u64().filter(|&v| v > 0)
            {
                item["sentAtMs"] = json!(started);
            }
            updated.push(item.clone());
        } else if !matches!(
            item["type"].as_str(),
            Some("agentMessage" | "reasoning" | "collabAgentToolCall" | "userMessage" | "steeringUserMessage")
        ) && matches!(item["status"].as_str(), Some("inProgress" | "running" | "pending"))
        {
            item["status"] = json!("interrupted");
            if item["completedAtMs"].is_null() {
                item["completedAtMs"] = json!(now);
            }
            updated.push(item.clone());
        }
    }
    updated
}

impl Conversation {
    /// 统一写保护与活跃状态判定真源：已删除会话与已关闭临时侧边均不可再接受运行态回写、活跃统计或队列/审批写回。
    pub(super) fn can_accept_runtime_write(&self) -> bool {
        !self.deleted && !self.is_closed_side()
    }

    fn active(&self) -> bool {
        if !self.can_accept_runtime_write() {
            return false;
        }
        self.active_turn_id.is_some()
            || self.passive_wakeup.is_active()
            || self
                .turns
                .last()
                .is_some_and(|t| t["status"] == "inProgress")
    }

    /// 原子收尾已关闭的临时侧边会话状态：将所有残留 `inProgress` 轮次及条目收敛为 `interrupted`，
    /// 清空活跃游标、被动唤醒、压缩、目标与远程队列，保证即使后续原生删盘因共享宿主/占用暂缓，
    /// 也不会永久残留活跃态而阻塞父会话删除或升级。
    pub(super) fn finalize_closed_ephemeral_side(&mut self, now: u64) {
        if let Some(side_state) = self.side.as_mut() {
            side_state.closed = true;
        }
        for turn in &mut self.turns {
            if turn["status"] == "inProgress" {
                turn["status"] = json!("interrupted");
                if turn["turnCompletedAtMs"].is_null() {
                    turn["turnCompletedAtMs"] = json!(now);
                }
                if turn["completedAt"].is_null() {
                    turn["completedAt"] = json!(now);
                }
                if let Some(obj) = turn.as_object_mut() {
                    obj.remove("_pendingUserItem");
                    obj.remove("_pendingPrompts");
                }
                projection::finalize_turn_items(turn, false, true, now);
            }
        }
        self.active_turn_id = None;
        self.passive_wakeup.clear_active();
        self.compaction = json!({ "state": "idle" });
        self.goal = Value::Null;
        self.remote_queue = queue::AntigravityQueue::default();
        self.unread = false;
    }

    fn effective_active_turn_id(&self) -> Option<&str> {
        self.active_turn_id
            .as_deref()
            .or(self.passive_wakeup.turn_id())
    }

    /// 检查被动活跃末轮中是否仍有在途非子代理工具调用（排除独立生命周期的 `collabAgentToolCall` 与文本项）。
    fn has_active_passive_tool(&self) -> bool {
        let Some(turn_id) = self.passive_wakeup.turn_id() else {
            return false;
        };
        let Some(turn) = self
            .turns
            .iter()
            .rev()
            .find(|t| t["id"].as_str() == Some(turn_id))
            .or_else(|| self.turns.last())
        else {
            return false;
        };
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| {
                !matches!(
                    item["type"].as_str(),
                    Some("agentMessage" | "reasoning" | "collabAgentToolCall" | "userMessage" | "steeringUserMessage")
                ) && matches!(item["status"].as_str(), Some("inProgress" | "running" | "pending"))
            })
    }

    fn compacting(&self) -> bool {
        matches!(
            self.compaction["state"].as_str(),
            Some("pending" | "running" | "unknown")
        )
    }

    /// 单一真源判定本会话原生转录是否仍处于 `session/fork` 派生来源（未经历单轮 `/rewind` 清空重建）。
    pub(super) fn is_forked_native_session(&self) -> bool {
        self.superseded_native_ids.is_empty()
            && (self.side.is_some()
                || self.forked_from.is_some()
                || self.turns.iter().any(is_inherited_turn))
    }

    /// 单一真源计算普通派发时的原生转录基线来源（替代分散布尔组合）。
    pub(super) fn transcript_origin_for_dispatch(&self) -> input_receipt::TranscriptOrigin {
        if self.rewound_transcript_len.is_some() {
            return input_receipt::TranscriptOrigin::RewoundInPlace;
        }
        let first = !self.turns.iter().any(|t| !is_inherited_turn(t));
        if !first {
            return input_receipt::TranscriptOrigin::Existing;
        }
        if self.is_forked_native_session() {
            input_receipt::TranscriptOrigin::ForkedFromParent
        } else {
            input_receipt::TranscriptOrigin::FreshNew
        }
    }

    /// 单一真源计算运行中引导时的原生转录基线来源（首轮尚未建盘时同样允许 `offset=0` 启动后台晋升）。
    pub(super) fn transcript_origin_for_steering(&self) -> input_receipt::TranscriptOrigin {
        let is_first_own_turn = self.turns.iter().filter(|t| !is_inherited_turn(t)).count() <= 1;
        if !is_first_own_turn {
            return input_receipt::TranscriptOrigin::Existing;
        }
        if self.is_forked_native_session() {
            input_receipt::TranscriptOrigin::ForkedFromParent
        } else {
            input_receipt::TranscriptOrigin::FreshNew
        }
    }

    /// None 表示无变化，空列表表示只读外部会话尚无可定位的轮次，必须补读。
    fn observe_checkpoints(&mut self, events: &[checkpoints::Checkpoint]) -> Option<Vec<Value>> {
        let latest = events.last()?;
        if self.discovered && !self.turns.iter().any(|t| t["id"].as_str().is_some_and(|id| id.starts_with("agy-turn-"))) {
            // 原版 App 正在写入的只读会话可能刚开始新轮，旧页面还没有锚点；每个新边界只唤起一次所属历史读取。
            let signature = latest.signature();
            if self.observed_checkpoint_step.is_none_or(|previous| previous < signature) {
                self.observed_checkpoint_step = Some(signature);
                return Some(vec![]);
            }
            return None;
        }
        let updates = checkpoints::recent_updates(&mut self.turns, events);
        (!updates.is_empty()).then_some(updates)
    }

    #[cfg(test)]
    fn stop_requested(&self) -> bool {
        self.turns.iter().rev().any(|turn| {
            turn["status"] == "inProgress"
                && turn["_stopRequested"] == true
                && self.active_turn_id.as_deref().is_none_or(|id| turn["id"] == id)
        })
    }

    fn effective_cwd(&self) -> &str {
        if self.config.is_local() {
            &self.cwd
        } else if !self.linux_cwd.is_empty() {
            &self.linux_cwd
        } else {
            &self.cwd
        }
    }

    /// 用户要求（2026-12-02）：Antigravity 仅开放最后一条原始用户消息通过官方 `/rewind` 编辑。
    /// 仅当会话未删除、历史已加载、空闲、非压缩、无排队/队列编辑且存在有效原生 ID，
    /// 同时末轮为已完成或已被原生确认取消（用户点“停止”）且无错误（含 ACP 错误帧拆出的尾部 `error` 项）、
    /// 无未落盘挂起输入、非继承快照、非纯压缩、不含引导消息且仅含单条用户消息时返回 `(turn_id, message_id)`。
    ///
    /// 用户要求（AGY-003，2026-12-06）：点击“停止”后的最后一条消息必须仍可编辑。
    /// 2026-12-06 用隔离目录里的真实 agy 1.5.24 验证过：停止在生成中、停在工具调用中、发出后立即停止，
    /// 原生都已落盘该用户消息，官方 `/rewind` 面板能列出它并原位回退，回退后原生有效历史只剩此前各轮，可继续对话；
    /// 因此“中断轮次不可编辑”只是 Elves 自己的限制，不是 AGY 的限制。
    /// 必须保留的边界：只放行原生确认取消的 `interrupted`，且 `error` 为空——服务重启时把进行中轮次补记为
    /// `interrupted` 会同时写入 `error`，那种轮次原生是否已落盘用户消息未验证，继续拒绝；`failed` 同样未验证，继续拒绝。
    /// 目标是否真是原生末条消息仍由 `/rewind` 面板末条文本核对兜底，不一致时在回退前取消。
    fn editable_last_message(&self) -> Option<(String, String)> {
        if self.deleted
            || self.is_side()
            || self.native_id.is_empty()
            || (self.discovered && !self.history_loaded)
            || self.active()
            || self.compacting()
            || !self.remote_queue.messages.is_empty()
            || self.remote_queue.edits.values().any(|e| e.state == "editing")
        {
            return None;
        }
        let last_idx = self.turns.len().checked_sub(1)?;
        let last = self.turns.get(last_idx)?;
        if !matches!(last["status"].as_str(), Some("completed" | "interrupted"))
            || !last["error"].is_null()
            || turn_ended_with_acp_error_key(last, last_idx).is_some()
            || last.get("_pendingUserItem").is_some()
            || last["_pendingPrompts"].as_u64().unwrap_or(0) > 0
            || last["_agyInheritedHistory"] == true
            || last.get("_rejectedInputId").is_some()
            || last["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("agy-compact-turn-"))
        {
            return None;
        }
        let items = last["items"].as_array()?;
        if items.iter().any(|i| i["type"] == "steeringUserMessage") {
            return None;
        }
        let mut user_items = items.iter().filter(|i| i["type"] == "userMessage");
        let only_user = user_items.next()?;
        if user_items.next().is_some() {
            return None;
        }
        let turn_id = last["id"].as_str()?.trim();
        let message_id = only_user["id"].as_str()?.trim();
        if turn_id.is_empty() || message_id.is_empty() {
            return None;
        }
        Some((turn_id.to_owned(), message_id.to_owned()))
    }

    fn displayed_turn(&self, turn: &Value) -> Value {
        self.displayed_turn_with_edit(turn, true)
    }

    fn displayed_turn_with_edit(&self, turn: &Value, allow_edit: bool) -> Value {
        let mut value = turn.clone();
        let skip_timestamps = value["_agyReplayedWithoutTimestamps"] == true;
        let editable_target = if allow_edit {
            self.editable_last_message()
        } else {
            None
        };
        checkpoints::display(&mut value);
        // 统一剥离全部内部 `_` 前缀运行期/元信息键，避免新增控制字段（如 `_sessionMissing`）遗漏同步导致向前端外泄。
        if let Some(obj) = value.as_object_mut() {
            obj.retain(|key, _| !key.starts_with('_'));
        }
        if let Some(items) = value["items"].as_array_mut() {
            let turn_in_progress = turn["status"] == "inProgress";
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
                if let Some(obj) = item.as_object_mut() {
                    obj.remove("_acpKind");
                    obj.remove("_acpTitle");
                    obj.remove("_acpRawInput");
                    obj.remove("_acpRawOutput");
                    obj.remove("_acpDiffFromContent");
                    obj.remove("_agyExternalMedia");
                    obj.remove("_agySpawnAccepted");
                    obj.remove("_agySpawnCompletedAtMs");
                    // 非活跃历史轮次防御性剥离待生效引导标记，确保仅运行中轮次的待生效引导固定在底部承接区。
                    if !turn_in_progress {
                        obj.remove("pendingSteering");
                    }
                }
                if item["type"] == "userMessage" {
                    // 用户要求（2026-12-02）：Antigravity 仅开放最后一条原始用户消息经官方 `/rewind` 编辑，
                    // 较早历史轮次、运行中、等待审批、外部占用或含引导/队列时保持 editable: false。
                    let is_editable = editable_target.as_ref().is_some_and(|(t_id, m_id)| {
                        turn["id"].as_str() == Some(t_id.as_str())
                            && item["id"].as_str() == Some(m_id.as_str())
                    });
                    item["messageMetadata"] = json!({
                        "turnId": turn["id"],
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
            crate::service_history::project_message_timestamps(&mut value);
        }
        subagents::decorate_turn_with_native(&self.id, &self.native_id, &mut value);
        value
    }

    #[cfg(test)]
    fn sync_local_turns(
        &mut self,
        turns: Vec<Value>,
        checkpoints: &[checkpoints::Checkpoint],
    ) -> SyncLocalTurnsOutcome {
        self.sync_local_turns_with_spawns(turns, checkpoints, &[], &[])
    }

    /// 把原生转录投影同步进已保存的轮次。`rewound` 为解析器确认的、被官方 `/rewind` 截掉的失效分支轮次。
    fn sync_local_turns_with_spawns(
        &mut self,
        turns: Vec<Value>,
        checkpoints: &[checkpoints::Checkpoint],
        subagent_spawns: &[subagents::SubagentSpawnCandidate],
        rewound: &[Value],
    ) -> SyncLocalTurnsOutcome {
        let reverted = self.retire_rewound_turns(&turns, rewound);
        let mut outcome = self.merge_local_turns(turns, checkpoints, subagent_spawns);
        if reverted {
            // 已移除的旧轮次让视图发生变化，即使尾部合并无增量也要让调用方落盘、广播并释放过期的空闲连接。
            outcome.tail_changed = true;
            outcome.reverted = true;
        }
        outcome
    }

    /// AGY-008 用户要求：外部 CLI 执行官方 `/rewind` 并重新发送后，Elves 此前已展示的被回退消息必须随之消失
    /// （与 Claude 外部回退一致），不得继续留在正文里。
    /// 只有解析器从转录里亲自确认被截掉的轮次才会被移除：已保存轮次须在失效分支中按文本与时间窗口命中，
    /// 且在生效分支中没有命中；正在执行的轮次与编辑历史继承轮次一律保留。回退后历史头改为新的唯一值，
    /// 使依赖旧历史头的并发编辑、续聊校验自然失败，而不是在旧视图上继续写入。
    fn retire_rewound_turns(&mut self, active: &[Value], rewound: &[Value]) -> bool {
        if rewound.is_empty() || self.turns.is_empty() {
            return false;
        }
        let running = self
            .active_turn_id
            .clone()
            .or_else(|| self.passive_wakeup.turn_id().map(str::to_owned));
        let before = self.turns.len();
        self.turns.retain(|saved| {
            let protected = is_inherited_turn(saved)
                || saved["id"]
                    .as_str()
                    .is_some_and(|id| running.as_deref() == Some(id));
            protected
                || match_saved_turn_by_content(saved, rewound).is_none()
                || match_saved_turn_by_content(saved, active).is_some()
        });
        if self.turns.len() == before {
            return false;
        }
        // 外部回退后 step_index 可能倒退，重置 observed_usage_step 避免上下文环被旧高位步号永久锁死。
        self.observed_usage_step = None;
        self.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
        true
    }

    fn is_side(&self) -> bool {
        self.side.is_some()
    }

    fn is_closed_side(&self) -> bool {
        self.side.as_ref().is_some_and(|s| s.closed)
    }

    fn side_parent_id(&self) -> Option<&str> {
        self.side.as_ref().map(|s| s.parent_id.as_str())
    }

    fn side_ephemeral(&self) -> Option<bool> {
        self.side.as_ref().map(|s| s.ephemeral)
    }

    fn merge_local_turns(
        &mut self,
        turns: Vec<Value>,
        checkpoints: &[checkpoints::Checkpoint],
        subagent_spawns: &[subagents::SubagentSpawnCandidate],
    ) -> SyncLocalTurnsOutcome {
        let turns = if let Some(side) = &self.side {
            sides::filter_side_local_turns(side, turns)
        } else {
            turns
        };
        // 用户要求 Elves 托管会话在外部 CLI 接续执行后能同步最新对话，同时不能覆盖托管轮次
        // 已保存的最终原生错误、已确认正文及手动 `/compact` 实测耗时与指定模型：
        // - 空会话或尚未在 Elves 接续执行（无 `agy-turn-` / `agy-compact-turn-` 且无历史编辑继承）
        //   的外部发现会话，仍整段采用本地转录；
        // - 已托管或含继承历史的会话保留受保护前缀（至最后一个非 `agy-local-` 轮次），
        //   仅对前缀回填用量/后台任务/检查点，再将转录尾部严格晚于前缀的外部轮次增量同步到末尾。
        let has_managed_turn = self.turns.iter().any(is_managed_turn);
        let has_inherited_turn = self.turns.iter().any(is_inherited_turn);
        if self.turns.is_empty() || (self.discovered && !has_managed_turn && !has_inherited_turn) {
            let tail_changed = self.turns != turns;
            let latest_external_at_ms = latest_external_turns_ms(&turns);
            self.turns = turns.into();
            if tail_changed {
                self.edit_history_head = format!("agy-head-{}", self.turns.len());
            }
            return SyncLocalTurnsOutcome {
                tail_changed,
                latest_external_at_ms,
                reverted: false,
            };
        }
        let protected_len = self
            .turns
            .iter()
            .rposition(|turn| !is_local_turn(turn) || is_inherited_turn(turn))
            .map_or(0, |idx| idx + 1);
        if protected_len == 0 {
            if turns.is_empty() {
                return SyncLocalTurnsOutcome::default();
            }
            let tail_changed = self.turns != turns;
            let latest_external_at_ms = latest_external_turns_ms(&turns);
            self.turns = turns.into();
            if tail_changed {
                self.edit_history_head = format!("agy-head-{}", self.turns.len());
            }
            return SyncLocalTurnsOutcome {
                tail_changed,
                latest_external_at_ms,
                reverted: false,
            };
        }
        // 只对受保护前缀中属于当前会话自身（跳过 `_agyInheritedHistory` 继承历史）的轮次回填统计、
        // 后台命令终态、历史 ask_question 问答气泡、托管子智能体卡片身份与自动压缩标记；
        // 防止分支会话新增的独立 transcript.jsonl 误匹配并污染继承自源会话的历史轮次。
        let own_prefix_start = self.turns[..protected_len]
            .iter()
            .rposition(is_inherited_turn)
            .map_or(0, |idx| idx + 1);
        if own_prefix_start < protected_len {
            let own_prefix = &mut self.turns[own_prefix_start..protected_len];
            sync_turn_usage_from_transcript(own_prefix, &turns);
            sync_turn_question_answers_from_transcript(own_prefix, &turns);
            subagents::sync_managed_turns_from_transcript(
                &self.native_id,
                own_prefix,
                &turns,
                subagent_spawns,
                self.active_turn_id
                    .as_deref()
                    .or(self.passive_wakeup.turn_id()),
            );
            task_notices::merge_managed(own_prefix, &turns);
            checkpoints::merge(own_prefix, checkpoints);
        }

        let Some(tail_start) = find_external_tail_start(&self.turns[..protected_len], &turns)
        else {
            return SyncLocalTurnsOutcome::default();
        };
        let new_tail = &turns[tail_start..];
        let existing_tail = &self.turns[protected_len..];
        if new_tail.is_empty()
            || new_tail.len() < existing_tail.len()
            || existing_tail == new_tail
        {
            return SyncLocalTurnsOutcome::default();
        }
        let tail_ids_changed = existing_tail.len() != new_tail.len()
            || existing_tail
                .iter()
                .zip(new_tail.iter())
                .any(|(old, new)| old["id"] != new["id"]);
        let latest_external_at_ms = latest_external_turns_ms(new_tail);
        self.turns.truncate(protected_len);
        self.turns.extend_from_slice(new_tail);
        if tail_ids_changed {
            let tail_suffix = new_tail
                .last()
                .and_then(|turn| turn["id"].as_str())
                .unwrap_or("ext");
            self.edit_history_head = format!("agy-head-{}-{tail_suffix}", self.turns.len());
        }
        SyncLocalTurnsOutcome {
            tail_changed: true,
            latest_external_at_ms,
            reverted: false,
        }
    }

    fn view(
        &self,
        has_waiting_request: bool,
        queue_epoch: &str,
        configured_context_window: Option<u64>,
        catalog_supports_goal: Option<bool>,
    ) -> Value {
        self.view_with_capabilities(
            has_waiting_request,
            queue_epoch,
            configured_context_window,
            catalog_supports_goal,
            None,
            None,
        )
    }

    fn view_with_capabilities(
        &self,
        has_waiting_request: bool,
        queue_epoch: &str,
        configured_context_window: Option<u64>,
        catalog_supports_goal: Option<bool>,
        catalog_supports_fork: Option<bool>,
        catalog_supports_side: Option<bool>,
    ) -> Value {
        let instance_id = self.config.instance_id();
        let instance_label = super::instances::label(
            "antigravity",
            &self.config.distribution,
            &self.config.user,
        );
        // 用户确认方案 A（2026-12-01）：Antigravity 目标能力须由 ACP available_commands_update 动态探测确认，
        // 且原生 agy acp 仅支持单轮 `/goal <objective>`，不支持暂停、恢复、编辑或清除，不能在宿主侧伪造。
        let known_goal_support = self.supports_native_goal.or(catalog_supports_goal);
        let supports_native_goal = known_goal_support.unwrap_or(false);
        // 用户要求（2026-12-07）：Antigravity 接入标准 ACP `session/fork`，按 `initialize` 宣告的
        // `sessionCapabilities.fork` 动态开放最后一条已结束回复的 `⋯ → 分支到新聊天`（输入区 `/fork` 已统一移除）；
        // 实时实例级 `catalog_supports_fork` 优先于单会话历史落盘值，确保手动升级 CLI 后立即生效，
        // 且官方 ACP 仅支持从最新进度分支（不支持早期历史轮次截断），因此 `forkHistory` 固定为 false。
        let known_fork_support = catalog_supports_fork.or(self.supports_native_fork);
        let supports_native_fork = known_fork_support.unwrap_or(false) && !self.native_id.is_empty();
        // 用户要求（2026-12-07）：Antigravity 侧边会话须同时依赖 `sessionCapabilities.fork` 与
        // `_meta.antigravity.systemPrompt.append`，仅主会话开放创建入口，侧边会话禁止嵌套。
        let known_side_support = catalog_supports_side.or(self.supports_native_side);
        let supports_native_side =
            known_side_support.unwrap_or(false) && !self.native_id.is_empty() && !self.is_side();
        let editable_target = if has_waiting_request || self.is_side() {
            None
        } else {
            self.editable_last_message()
        };
        let capabilities = json!({
            "sideThreads": supports_native_side,
            "subagents": true,
            "goalComposer": supports_native_goal,
            "goalPause": false,
            "goalResume": false,
            "goalClear": false,
            "goalEdit": false,
            // 用户要求（2026-12-02）：Antigravity 仅开放最后一条消息经官方 `/rewind` 编辑；
            // messageEditHistory 保持 false（不支持任意历史轮次），messageEditRevertsFiles 为 true 以在前端按钮行左侧提示会回退文件。
            "messageEdit": true,
            "messageEditHistory": false,
            "messageEditRevertsFiles": true,
            "messageEditModelSettings": true,
            "queue": true,
            "queueSendNow": true,
            "remoteQueue": true,
            "queueEditRecovery": true,
            "queuedImageEditing": true,
            "queuedDraftEditing": true,
            "queuedImageRemoval": true,
            "compact": true,
            "sessionPermissions": true,
            "forkThread": supports_native_fork,
            "forkHistory": false,
        });
        let active = self.active();
        let status = if has_waiting_request {
            // 用户要求审批与回复图标精准区分，未知类型不猜成审批；具体 activeFlags 由 apply_waiting_requests 按请求方法写入。
            json!({ "type": "waiting", "activeFlags": [] })
        } else if active {
            json!({ "type": "active" })
        } else {
            json!({ "type": "idle" })
        };
        // 用户要求三端会话列表状态图标一致（标题区已按 UI-001 去除状态图标）：从持久化末轮投影 lastTurnOutcome 与 priority.attentionState，
        // 使执行失败/触发流量限制在刷新侧栏或重启服务后仍持续显示红三角，新轮次开始后自动清除。
        let last_turn_outcome = crate::service_history::latest_turn_outcome(&self.turns, active);
        let failed = crate::service_history::turn_outcome_is_failed(&last_turn_outcome);
        let priority = json!({
            "status": status,
            "active": active,
            "eligible": true,
            "attentionState": if has_waiting_request {
                "waiting"
            } else if active {
                "active"
            } else if failed {
                "error"
            } else if self.unread {
                "unread"
            } else {
                "idle"
            },
            "error": failed,
        });
        // 单轮运行态目标仅在当前轮次执行中展示；空闲或历史旧脏状态统一投影为 null。
        let active_goal = if active
            && !self.goal.is_null()
            && self.goal["status"] == "active"
        {
            self.goal.clone()
        } else {
            Value::Null
        };
        let queue = self.remote_queue.snapshot(&self.id, queue_epoch);
        let mut view = json!({
            "id": self.id,
            "nativeId": self.native_id,
            "backend": self.backend,
            "instanceId": instance_id,
            "instanceLabel": instance_label,
            "wslDistribution": if self.config.is_local() { Value::Null } else { json!(self.config.distribution) },
            "wslUser": if self.config.is_local() { Value::Null } else { json!(self.config.user) },
            "title": self.title,
            "cwd": self.cwd,
            "projectId": self.project_id,
            "model": self.model,
            "reasoningEffort": self.effort,
            "permissionMode": self.permission_mode,
            "permissionRevision": self.permission_revision,
            "permissionModes": json!(exposed_permission_modes(&self.available_modes)),
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "recencyAt": self.updated_at,
            "pinned": self.pinned,
            "hasUnreadTurn": self.unread,
            "hostId": "local",
            "ephemeral": false,
            "status": status,
            "passiveActiveTurnId": self.passive_wakeup.turn_id,
            "passiveStartedAtMs": self.passive_wakeup.started_at_ms,
            "lastTurnOutcome": last_turn_outcome,
            "priority": priority,
            "editableMessage": editable_target.as_ref().map(|(turn_id, message_id)| json!({
                "turnId": turn_id,
                "messageId": message_id,
                "editable": true,
            })).unwrap_or(Value::Null),
            "editHistoryHead": if self.edit_history_head.is_empty() {
                Value::Null
            } else {
                json!(self.edit_history_head)
            },
            "messageEditReady": editable_target.is_some(),
            "compaction": if self.compaction.is_object() {
                self.compaction.clone()
            } else {
                json!({ "state": "idle" })
            },
            "goal": active_goal,
            "tokenUsage": projection::apply_configured_context_window(
                &self.token_usage,
                &self.model,
                configured_context_window,
            ),
            "capabilities": capabilities,
            "queuedMessages": queue["queuedMessages"],
            "queuedEdits": queue["queuedEdits"],
            "queueEpoch": queue["queueEpoch"],
            "queueRevision": queue["queueRevision"],
            "queuePaused": queue["queuePaused"],
            "hasActiveQueue": self.remote_queue.has_active_queue(),
        });
        view["forkedFrom"] = self.forked_from.clone().unwrap_or(Value::Null);
        // 显式透传当前会话/工作区作用域的已确认能力（未探测时 goal/fork/side 为 null），供前端按项目/实例隔离判断。
        view["nativeCapabilities"] = json!({
            "goal": known_goal_support,
            "compact": true,
            "fork": known_fork_support,
            "side": known_side_support,
        });
        if let Some(side) = &self.side {
            sides::decorate_side_view(&mut view, side);
        }
        view
    }
}

fn apply_waiting_requests(view: &mut Value, requests: Vec<Value>) {
    if !requests.is_empty() {
        let flags = crate::service_history::waiting_active_flags_from_requests(&requests);
        let status = json!({ "type": "waiting", "activeFlags": flags });
        view["status"] = status.clone();
        if !view["priority"].is_object() {
            view["priority"] = json!({});
        }
        view["priority"]["status"] = status;
        view["priority"]["attentionState"] = json!("waiting");
    }
    view["requests"] = json!(requests);
}

/// 参与自动更新的实例：已识别可接入、在「设置 → 会话实例」里显式启用，且未开启「禁用自动升级」。
/// Antigravity 实例默认关闭，没启用或用户已禁用自动升级的实例不替用户自动更新。
fn update_targets(
    instances: &[super::instances::Instance],
    enabled: &[String],
    disabled_auto_update: &HashSet<String>,
) -> Vec<EnvConfig> {
    instances
        .iter()
        .filter(|instance| {
            instance.backend == "antigravity"
                && instance.ready
                && enabled.iter().any(|id| *id == instance.id)
                && !disabled_auto_update.contains(&instance.id)
        })
        .map(|instance| EnvConfig {
            distribution: instance.distribution.clone(),
            user: instance.user.clone(),
            executable: instance.executable.clone(),
        })
        .collect()
}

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
    supports_steering: bool,
    dangerously_skip_permissions: bool,
}

impl ActiveRuntime {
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
            supports_steering,
            dangerously_skip_permissions,
        }
    }

    /// 距本会话最近一次收发帧过去了多久：共享宿主模式下按会话级时间戳判定，单测夹具模式沿用进程级 `client.idle_for()`。
    pub(super) fn idle_for(&self) -> Duration {
        if self.host.is_some() {
            Duration::from_millis(now_ms().saturating_sub(self.last_activity_ms.load(Ordering::Relaxed)))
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
            && (!create_new || matches!(self.bundle.key.app_data_dir, None | Some("antigravity-cli")))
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

    fn is_form(&self) -> bool { matches!(&self.kind, PendingRequestKind::Form(_)) }

    fn cancelled_response(&self) -> Value {
        if self.is_form() { json!({"action":"cancel"}) }
        else { json!({"outcome":{"outcome":"cancelled"}}) }
    }

    fn reply(&self, action: &str, payload: &Value) -> anyhow::Result<Value> {
        match &self.kind {
            PendingRequestKind::Form(form) => {
                if action != "answer" { return Err(error(400, "问题表单只能提交回答、拒绝或取消")); }
                Ok(form.reply(payload)?)
            }
            PendingRequestKind::Permission(mapped) => {
                let reply = projection::build_permission_response(mapped, action, payload);
                if mapped.is_user_input && action == "answer"
                    && reply["outcome"]["outcome"] == "cancelled" && payload["response"]["skip"] != true {
                    return Err(error(400, "请选择 Antigravity 提供的一个选项"));
                }
                Ok(reply)
            }
        }
    }
}

#[derive(Clone)]
struct CachedCatalog {
    at: Instant,
    models: Value,
    tier: Option<Value>,
    agent_info: Value,
    supports_session_fork: bool,
    supports_side_threads: bool,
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
    async fn abort_and_close(
        mut self,
        acp_pool: Arc<acp_pool::AcpPool>,
        mode: CloseRuntimeMode,
    ) {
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
                        if fail_on_session_close_err
                            && let Err(e) = close_res
                        {
                            acp_pool.detach_session_with_token(
                                host,
                                &runtime.native_session_id,
                                Some(token),
                                true,
                            );
                            return Err(error(503, format!("无法关闭空闲原生连接，本次未删除：{e}")));
                        }
                    }
                    Ok(())
                }
            };
            // 删除/维护路径紧接着会调用 `close_hosts_for_native_if_idle(..., for_deletion)`，
            // 此处关闭后台自动 5s 退出，防止抢跑进入 `Closing` 覆盖删除路径的 10s `close_idle_for_deletion`。
            let auto_close_draining = !matches!(
                mode,
                CloseRuntimeMode::IdleForMaintenanceOrDeletion { .. }
            );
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
                    if fail_on_session_close_err
                        && let Err(e) = close_res
                    {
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
    catalogs: Mutex<HashMap<String, CachedCatalog>>,
    command_catalogs: Mutex<HashMap<(String, String), CachedCommands>>,
    /// 按实例记录 `agy acp` `initialize` 实测是否宣告 `sessionCapabilities.fork`，用于会话视图快速回填。
    fork_support: Mutex<HashMap<String, bool>>,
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
    transcript_sync_inflight: std::sync::Mutex<HashMap<String, tokio::sync::watch::Receiver<Option<bool>>>>,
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
    read_occupancy_inflight: std::sync::Mutex<HashMap<(String, String, String), tokio::sync::watch::Receiver<Option<bool>>>>,
    /// 按 `(instance_id, native_id, source)` 对 `harness.antigravity_external_occupancy` 诊断日志做 30s 节流。
    occupancy_log_throttle: std::sync::Mutex<HashMap<(String, String, &'static str), Instant>>,
    controller: OnceLock<Weak<HarnessController>>,
    accepting: AtomicBool,
    lifecycle_gate: RwLock<()>,
    epoch: String,
    request_revision: AtomicU64,
    prompt_confirmations: Mutex<HashMap<String, (
        oneshot::Sender<Result<&'static str, ApiError>>,
        Option<Arc<crate::send_timing::Collector>>,
    )>>,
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
    test_passive_watchdog_override: std::sync::Mutex<Option<Duration>>,
    #[cfg(test)]
    test_rewind_override: std::sync::Mutex<
        Option<Arc<dyn Fn(&Conversation, &str) -> anyhow::Result<rewind_tui::RewindOutcome> + Send + Sync>>,
    >,
}

pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let saved: SavedStore = serde_json::from_value(value.clone())?;
    for (id, conversation) in saved.conversations {
        anyhow::ensure!(id == conversation.id && Antigravity::owns_id(&id)
            && !id.contains(['/', '\\']), "Antigravity 会话身份无效");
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

    pub(crate) fn new(directory: &Path) -> anyhow::Result<Arc<Self>> {
        let storage = crate::storage::Database::open(directory)?;
        let mut saved: SavedStore = storage.load(crate::storage::Domain::Antigravity)?;
        let turns_dir = directory.join(TURNS_DIR);
        let deletions = crate::session_deletion::Store::new(directory, "antigravity")?;
        for conversation in saved.conversations.values_mut() {
            if conversation.turns.is_empty() {
                let turn_file = turns_dir.join(format!("{}.json", conversation.id));
                if let Ok(bytes) = std::fs::read(&turn_file)
                    && let Ok(turns) = serde_json::from_slice::<Vec<Value>>(&bytes)
                {
                    conversation.turns = turns.into();
                }
            }
            conversation.remote_queue.recover();
            for turn in &mut conversation.turns {
                if let Some(obj) = turn.as_object_mut() {
                    obj.remove("_sessionMissing");
                }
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
            }
            conversation.active_turn_id = None;
            conversation.passive_wakeup.clear_active();
            conversation.compaction = json!({ "state": "idle" });
            if let Some(last) = conversation.turns.last_mut() {
                if last["status"] == "inProgress" {
                    last["status"] = json!("interrupted");
                    last["error"] = json!({
                        "source": "antigravity",
                        "statusCodeSource": "localFallback",
                        "message": "服务曾重启，请核对上下文后继续；未自动重发消息"
                    });
                    projection::finalize_turn_items(last, false, true, now_ms());
                    let interrupted_id = last["id"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("turn-index-{}", conversation.turns.len().saturating_sub(1)));
                    if !conversation.remote_queue.messages.is_empty() {
                        conversation.remote_queue.pause_for_error(
                            &interrupted_id,
                            "服务曾重启，上一轮已中断，队列已暂停；请核对后手动重试",
                        );
                    }
                } else {
                    // 被动唤醒期间若有写操作触发落盘且服务随后重启，末轮虽保持原终态但可能残留进行中非子代理条目；
                    // 启动恢复时统一收尾，若确有工具被强制中断且存在排队消息则暂停队列等待人工核对。
                    let finalized = finalize_lingering_passive_items(last, now_ms());
                    if let Some(interrupted_item) =
                        finalized.iter().find(|it| it["status"] == "interrupted")
                        && !conversation.remote_queue.messages.is_empty()
                    {
                        let turn_key = last["id"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .unwrap_or("passive");
                        let item_key = interrupted_item["id"].as_str().unwrap_or("tool");
                        let pause_key = format!("{turn_key}:passive-restart-interrupted:{item_key}");
                        conversation.remote_queue.pause_for_error(
                            &pause_key,
                            "服务曾重启，被动续跑中的工具未确认完成，队列已暂停；请核对后手动重试",
                        );
                    }
                }
            }
            if conversation.edit_history_head.is_empty() {
                conversation.edit_history_head = format!("agy-head-{}", conversation.turns.len());
            }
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
                    && deletions.barrier(&inst_id, &conversation.native_id).is_err())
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
        let deferred_deletion_notify = Arc::new(tokio::sync::Notify::new());
        let acp_pool = acp_pool::AcpPool::new(deferred_deletion_notify.clone());
        Ok(Arc::new_cyclic(|weak| Self {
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
            catalogs: Mutex::new(HashMap::new()),
            command_catalogs: Mutex::new(HashMap::new()),
            fork_support: Mutex::new(HashMap::new()),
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
            test_passive_watchdog_override: std::sync::Mutex::new(None),
            #[cfg(test)]
            test_rewind_override: std::sync::Mutex::new(None),
        }))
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
        let enabled = controller.shared_settings.enabled_antigravity_instance_ids().await;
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

    /// agy 更新成功后，按版本缓存的模型目录、命令清单与 `agy usage` 子命令支持标记作废，下次使用时重新探测。
    async fn invalidate_version_caches(&self, instance_id: &str) {
        self.catalogs.lock().await.remove(instance_id);
        self.command_catalogs
            .lock()
            .await
            .retain(|(instance, _), _| instance != instance_id);
        self.fork_support.lock().await.remove(instance_id);
        self.side_support.lock().await.remove(instance_id);
        {
            let mut saved = self.saved.lock().await;
            for conv in saved.conversations.values_mut() {
                if !conv.deleted && conv.config.instance_id() == instance_id {
                    conv.supports_native_fork = None;
                    conv.supports_native_side = None;
                }
            }
        }
        {
            let mut cache = self.quota_usage_cache.lock().await;
            self.quota_version_epoch
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            if let Some(entry) = cache.get_mut(instance_id) {
                entry.cli_usage_unsupported = false;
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
                let has_unsettled = !c.native_id.is_empty()
                    && c.turns
                        .iter()
                        .any(|turn| task_notices::has_unsettled_command(turn, &c.native_id));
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
                            let has_unsettled = !c.native_id.is_empty()
                                && c.turns.iter().any(|turn| {
                                    task_notices::has_unsettled_command(turn, &c.native_id)
                                });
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

    fn is_accepting(&self) -> bool {
        self.accepting.load(Ordering::Acquire)
            && !self
                .controller
                .get()
                .and_then(Weak::upgrade)
                .is_some_and(|c| c.closing.load(Ordering::Acquire))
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
                let _ = runtime.client.session_close(&runtime.native_session_id).await;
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
                let has_unsettled = !c.native_id.is_empty()
                    && c.turns
                        .iter()
                        .any(|turn| task_notices::has_unsettled_command(turn, &c.native_id));
                if !c.active()
                    && !c.compacting()
                    && !has_unsettled
                    && !waiting_ids.contains(&c.id)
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

    async fn persist_locked(&self, saved: &mut SavedStore, touched_turn_id: Option<&str>) -> anyhow::Result<()> {
        // 标记由 persist_locked 显式接管 published 发布，避免 storage_failed / 写入失败 / 回滚读取失败时
        // SavedGuard::drop 把未提交的脏状态发布给并发读者，也避免成功路径在 drop 时重复克隆发布。
        self.saved.suppress_drop_publish();
        if self.storage_failed.load(Ordering::Acquire) {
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
            anyhow::bail!("Antigravity 业务存储曾写入失败，已暂停新的派发；请检查磁盘后退出并重新启动 Elves");
        }
        let result = async {
            let body = touched_turn_id.and_then(|id| saved.conversations.get(id).map(|c| (id,c)))
                .map(|(id,c)| Ok::<_,anyhow::Error>((self.directory.join(TURNS_DIR).join(format!("{id}.json")),serde_json::to_vec(&c.turns)?)))
                .transpose()?;
            let metadata = serde_json::to_value(&*saved)?;
            if let Some((path, bytes)) = body {
                tokio::task::spawn_blocking(move || crate::settings::atomic_write(&path, &bytes))
                    .await
                    .context("Antigravity 正文写入任务异常")??;
            }
            // 使用异步 write_async 替代同步阻塞写，落盘期间不占用 Tokio worker 也不阻塞 published 只读快照。
            self.storage
                .write_async(crate::storage::Domain::Antigravity, metadata)
                .await
        }.await;
        if let Err(failure) = &result {
            // 用户要求写入一致性：失败后业务字段恢复为已提交版本，不复制大段正文；真实运行状态仍来自原生进程。
            // 未能确认落盘后暂停新派发，直到重新启动核对，不能由后来的状态事件把失败的队列偷偷写回。
            // 若数据库同时不可读（双故障），回退使用内存中的上一个已提交快照 published 清洗 write，
            // 防止脏业务字段残留并在后续纯内存 DerefMut 时被带出发布。
            self.storage_failed.store(true, Ordering::Release);
            let mut committed = self
                .storage
                .load::<SavedStore>(crate::storage::Domain::Antigravity)
                .unwrap_or_else(|_| (*self.saved.read_snapshot()).clone());
            for (id, old) in &mut committed.conversations {
                if let Some(current) = saved.conversations.get_mut(id) {
                    old.turns = std::mem::take(&mut current.turns);
                    old.active_turn_id = current.active_turn_id.clone();
                    old.passive_wakeup = current.passive_wakeup.clone();
                    old.compaction = current.compaction.clone();
                    old.observed_checkpoint_step = current.observed_checkpoint_step;
                    old.observed_usage_step = current.observed_usage_step;
                }
            }
            *saved = committed;
            self.saved.publish(saved);
            let _ = crate::diagnostic_log::append_diagnostic_log("antigravity.storage_failed",
                json!({"error":format!("{failure:#}"),"dispatchPaused":true}));
        } else {
            self.saved.publish(saved);
        }
        result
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
                        && env.distribution.eq_ignore_ascii_case(&c.config.distribution)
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
        self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
        if !c.discovered || c.history_loaded || self.is_externally_occupied(&c).await {
            return Ok(false);
        }
        let lock = self.lock(id).await;
        let _guard = lock.lock().await;
        let c = self.conversation(id).await?;
        self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
        if !c.discovered || c.history_loaded || self.is_externally_occupied(&c).await {
            return Ok(false);
        }
        let effective_cwd = c.effective_cwd().to_owned();
        let app_data_dir = Self::resolve_session_app_data_dir(self.resolve_gemini_root(&c.config).await, &c.native_id).await;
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
            let _init = client.initialize().await?;
            let _auth = client.authenticate("oauth-personal").await?;
            let loaded = client.session_load(&c.native_id, &effective_cwd, None).await?;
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
                && let Some(m) = models_view["defaultModel"].as_str().filter(|s| !s.is_empty())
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
            if conv.turns.is_empty() && !replay_turns.is_empty() {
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
            }
            let _ = self.persist_locked(&mut saved, Some(id)).await;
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
        let catalog_side_support = self.cached_side_support(&c.config).await;
        let mut thread = c.view_with_capabilities(
            has_waiting,
            &self.epoch,
            self.configured_context_window(&c.config.instance_id()),
            catalog_goal_support,
            catalog_fork_support,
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

    pub(crate) async fn task_records(&self, id: &str, detail: Option<&str>) -> anyhow::Result<Value> {
        // AGY 只读取所属会话现有转录；打开记录不拉起 ACP，也不把 session/cancel 当作单任务停止。
        let c = self.conversation(id).await?;
        let root = self.resolve_gemini_root(&c.config).await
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
        let parsed = tokio::task::spawn_blocking(move || local_store::read_local_transcript(&root, &native_id))
            .await?
            .ok_or_else(|| error(503, "此 AGY 会话的原生转录不存在或暂时无法读取，未将查询失败视为没有任务"))?;
        let current = self.conversation(id).await?;
        if current.native_id != conversation.native_id || current.edit_history_head != conversation.edit_history_head {
            return Err(error(409, "AGY 会话历史已变化，请重新读取任务记录"));
        }
        // 用户要求已结束的后台任务可回看：记录直接取原生任务身份，不依赖 ACP 正文的输出快照，
        // 也不按同文命令、时间或条目位置强行匹配受管理历史；不持久化第二份任务输出。
        let turns = [json!({"items":parsed.background_tasks})];
        let records = super::background_tasks::historical(&turns, detail);
        Ok(super::background_tasks::result(id, records.into_values().collect(), detail, None))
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
            let turn = c
                .turns
                .iter()
                .find(|turn| turn["id"] == turn_id)
                .ok_or_else(|| error(404, "Antigravity 会话轮次不存在"))?;
            let mut single = vec![c.displayed_turn_with_edit(turn, allow_edit)];
            if subagents::turns_have_subagent_cards(&single)
                && let Ok(discovery) = self.discover_resolved_subagents(&c, None).await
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
            Value::Null => c.turns.len(),
            Value::String(value) => value
                .parse::<usize>()
                .ok()
                .filter(|n| *n <= c.turns.len())
                .ok_or_else(|| error(400, "Antigravity 历史游标无效"))?,
            _ => return Err(error(400, "Antigravity 历史游标无效")),
        };
        // 支持前端首屏按更轻分页（如 limit=4）拉取，未传 limit 保持默认 10 轮兼容旧调用与测试；非法值返回 400。
        let page_limit = crate::service_history::parse_history_page_limit(&payload["limit"], 10)
            .map_err(|msg| error(400, msg))?;
        let start = end.saturating_sub(page_limit);
        let mut turns: Vec<Value> = c.turns[start..end]
            .iter()
            .rev()
            .map(|turn| c.displayed_turn_with_edit(turn, allow_edit))
            .collect();
        // 仅当本页包含子智能体卡片时，按子转录实时核对终态，避免未发回信的子智能体卡片长期停留“开始工作”。
        if subagents::turns_have_subagent_cards(&turns)
            && let Ok(discovery) = self.discover_resolved_subagents(&c, None).await
        {
            subagents::reconcile_turn_subagent_cards(&mut turns, &discovery.resolved);
        }
        // 用户要求 Antigravity 遵循 agy CLI 原生单轮 update_steps 语义，按轮次展示各轮自己的 turn["plan"]，
        // 不下发 Claude 式的会话级 sessionPlan，避免旧轮次清单顺延到后续未更新计划的轮次底部。
        let mut response = json!({
            "ok": true,
            "threadId": id,
            "data": turns,
            "turnIds": c.turns.iter().map(|turn| &turn["id"]).collect::<Vec<_>>(),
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
            first
                .as_deref()
                .unwrap_or("")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(36)
                .collect::<String>()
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
        let refresh = (!initial).then(|| {
            super::conversation_naming::refresh_context(
                &c.turns[c.turns.len().saturating_sub(8)..],
            )
        });
        Ok(json!({
            "title": c.title,
            "expectedName": c.title,
            "side": is_side,
            "eligible": eligible,
            "titleSource": if eligible { "preview" } else if first.is_none() { "unknown" } else { "external" },
            "firstUserMessage": if initial { first } else { None },
            "firstUserMessageRaw": first_raw,
            "firstAssistantSummary": first_assistant_summary,
            "messages": refresh.as_ref().map(|ctx| ctx.turns.clone()).unwrap_or_default(),
            "contextStats": refresh.as_ref().map(|ctx| ctx.stats_json()),
        }))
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

#[derive(Debug, PartialEq, Eq)]
enum AgyGoalCommand {
    UnsupportedControl,
    Set(String),
}

fn is_unsupported_goal_control_word(arg: &str) -> bool {
    matches!(
        arg.trim().to_ascii_lowercase().as_str(),
        "" | "clear" | "pause" | "resume" | "edit"
    )
}

fn strip_leading_goal_command(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let head = trimmed.get(..5)?;
    if !head.eq_ignore_ascii_case("/goal") {
        return None;
    }
    let rest = &trimmed[5..];
    if !rest.is_empty() && !rest.chars().next().is_some_and(char::is_whitespace) {
        return None;
    }
    Some(rest.trim())
}

/// 识别用户直接输入到 Antigravity 的 `/goal ...` 命令。
/// 携带图片/文件附件时同样校验 `queue_input::prompt`（用户原始输入），避免 `images` 不改写文本块导致 `/goal clear` 穿透执行。
/// 仅匹配 `/goal` 及紧随的空白或结尾，不误伤 `/goals`、`/goal-helper` 等自定义技能。
fn parse_antigravity_goal_prompt(payload: &Value) -> Option<AgyGoalCommand> {
    let raw = crate::queue_input::prompt(payload).as_str()?;
    let arg = strip_leading_goal_command(raw)?;
    if is_unsupported_goal_control_word(arg) {
        Some(AgyGoalCommand::UnsupportedControl)
    } else {
        Some(AgyGoalCommand::Set(arg.to_owned()))
    }
}

/// 供定时任务创建/编辑前置校验 Antigravity 提示词：拦截空 `/goal` 及不支持的 `clear/pause/resume/edit` 子命令。
pub(crate) fn validate_goal_control_prompt(prompt: &str) -> Result<(), ApiError> {
    if let Some(arg) = strip_leading_goal_command(prompt)
        && is_unsupported_goal_control_word(arg)
    {
        return Err(ApiError::new(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
    }
    Ok(())
}

/// 供定时消息创建前置校验 Antigravity 消息载荷：无论是否附带图片/文件均拦截非法 `/goal` 控制子命令。
pub(crate) fn validate_goal_control_payload(payload: &Value) -> Result<(), ApiError> {
    if matches!(
        parse_antigravity_goal_prompt(payload),
        Some(AgyGoalCommand::UnsupportedControl)
    ) {
        return Err(ApiError::new(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
    }
    Ok(())
}

/// 供定时消息创建/更新前置校验 Antigravity 临时侧边载荷：禁止临时侧边借定时消息绕过目标模式禁用边界。
pub(crate) fn validate_ephemeral_side_goal_payload(payload: &Value) -> Result<(), ApiError> {
    if matches!(parse_antigravity_goal_prompt(payload), Some(AgyGoalCommand::Set(_))) {
        return Err(ApiError::new(409, "临时侧边会话不支持目标模式"));
    }
    Ok(())
}

/// 判断排队载荷的实际投递文本是否与待核对正文 `expected` 同文（用于避免与在途/未知队列项串认）：
/// 无论实例是否支持原生 `/goal`，原串相等直接命中；若队列项为带前导空白的 `/goal <目标>`，
/// 同时比对去除前导空白后的规范化串，彻底消除 `native_goal_supported` 开关两侧的口径漂移。
pub(super) fn queue_payload_matches_expected_prompt(payload: &Value, expected: &str) -> bool {
    let Some(raw) = payload["prompt"].as_str() else {
        return false;
    };
    if raw == expected {
        return true;
    }
    matches!(parse_antigravity_goal_prompt(payload), Some(AgyGoalCommand::Set(_)))
        && raw.trim_start() == expected
}

/// 手打带前导空白的 `  /goal <目标>` 在确认按原生目标派发时，仅剥离 prompt 前导空白（保留正文及后续附件路径），
/// 避免 `agy acp` 因行首空格未识别斜杠命令而与宿主只读目标条状态割裂。
fn normalize_leading_goal_prompt_payload(payload: &Value) -> Value {
    let mut normalized = payload.clone();
    if let Some(prompt) = normalized["prompt"].as_str() {
        let trimmed_start = prompt.trim_start();
        if trimmed_start.len() != prompt.len() {
            normalized["prompt"] = json!(trimmed_start);
        }
    }
    normalized
}

/// 从 `setGoal` / `create(goalMode: true)` 载荷提取 `(目标展示文本, 原生透传 prompt)`，
/// 无论是否携带图片/文件附件，均拦截空目标与不支持的控制子命令（clear/pause/resume/edit）。
fn extract_antigravity_goal_input(payload: &Value) -> anyhow::Result<(String, String)> {
    let raw_input = crate::queue_input::prompt(payload).as_str().unwrap_or("").trim();
    let objective = strip_leading_goal_command(raw_input).unwrap_or(raw_input);
    if objective.is_empty() {
        return Err(error(400, "Antigravity 原生目标需要填写目标描述"));
    }
    if is_unsupported_goal_control_word(objective) {
        return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
    }
    let raw_dispatch = payload["prompt"].as_str().unwrap_or(raw_input).trim();
    let dispatch_body = strip_leading_goal_command(raw_dispatch).unwrap_or(raw_dispatch);
    let dispatch_prompt = if dispatch_body.is_empty() {
        format_native_goal_prompt(objective)
    } else {
        format_native_goal_prompt(dispatch_body)
    };
    Ok((objective.to_owned(), dispatch_prompt))
}

/// 组装发往 `agy acp` 的原生 `/goal` 命令文本，保持用户输入原貌。
fn format_native_goal_prompt(objective: &str) -> String {
    format!("/goal {}", objective.trim())
}

/// 构造 Antigravity 单轮运行态只读目标视图（不编造 iterations / tokenBudget / timeUsedSeconds）。
fn build_antigravity_turn_goal(objective: &str, now: u64) -> Value {
    json!({
        "objective": objective,
        "status": "active",
        "createdAt": now,
        "updatedAt": now,
        "source": "antigravity",
    })
}

fn normalize_path_key(path: &str) -> String {
    let trimmed = path.trim().replace('/', "\\");
    let trimmed = trimmed.trim_end_matches('\\');
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
}

/// 统一投影 Antigravity 会话可用权限模式：去除计划模式，保留原生三档并固定附带无限制模式（bypassPermissions），
/// 确保历史已存档的旧会话也能立即显示新菜单项。
fn exposed_permission_modes(raw: &[String]) -> Vec<String> {
    let mut modes: Vec<String> = raw
        .iter()
        .filter(|m| matches!(m.as_str(), "default" | "accept-edits" | "auto"))
        .cloned()
        .collect();
    if modes.is_empty() {
        modes = vec!["default".into(), "accept-edits".into(), "auto".into()];
    }
    if !modes.iter().any(|m| m == "bypassPermissions") {
        modes.push("bypassPermissions".into());
    }
    modes
}

#[derive(Default)]
struct SyncLocalTurnsOutcome {
    tail_changed: bool,
    latest_external_at_ms: u64,
    /// 本次同步确认并移除了被原生 `/rewind` 回退的已保存轮次。
    reverted: bool,
}

fn is_managed_turn(turn: &Value) -> bool {
    turn["id"]
        .as_str()
        .is_some_and(|id| id.starts_with("agy-turn-") || id.starts_with("agy-compact-turn-"))
}

fn is_local_turn(turn: &Value) -> bool {
    turn["id"]
        .as_str()
        .is_some_and(|id| id.starts_with("agy-local-"))
}

fn is_inherited_turn(turn: &Value) -> bool {
    turn["_agyInheritedHistory"] == true
}

/// 为“分支到新聊天”准备继承历史轮次：标记 `_agyInheritedHistory: true` 并清理运行期瞬态键，
/// 防止后续新会话独立 `transcript.jsonl` 覆写继承历史，或将继承末轮误判为可 `/rewind` 目标。
fn prepare_inherited_turns(source_turns: &[Value]) -> Vec<Value> {
    source_turns
        .iter()
        .map(|turn| {
            let mut copy = turn.clone();
            if let Some(obj) = copy.as_object_mut() {
                obj.insert("_agyInheritedHistory".into(), json!(true));
                obj.remove("_stopRequested");
                obj.remove("_pendingUserItem");
                obj.remove("_pendingPrompts");
                obj.remove("_sessionMissing");
            }
            if let Some(items) = copy["items"].as_array_mut() {
                for item in items.iter_mut() {
                    if let Some(obj) = item.as_object_mut() {
                        obj.remove("pendingSteering");
                    }
                }
            }
            copy
        })
        .collect()
}

/// 与 Codex 分支标题编号规则保持一致：同一基础标题从 `(2)` 递增，总长最多 60 字符（含省略号与编号）。
fn antigravity_fork_title(base: &str, existing_titles: &[String]) -> String {
    for number in 2.. {
        let suffix = format!(" ({number})");
        let remaining = 60_usize.saturating_sub(suffix.chars().count());
        let prefix = if base.chars().count() > remaining {
            format!(
                "{}…",
                base.chars()
                    .take(remaining.saturating_sub(1))
                    .collect::<String>()
            )
        } else {
            base.to_owned()
        };
        let title = format!("{prefix}{suffix}");
        if !existing_titles.iter().any(|existing| existing == &title) {
            return title;
        }
    }
    unreachable!()
}

fn is_manual_compact_turn(turn: &Value) -> bool {
    turn["id"].as_str().is_some_and(|id| {
        id.starts_with("agy-compact-turn-") || id.starts_with("agy-local-compact-turn-")
    }) || turn["items"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|i| i["type"] == "contextCompaction" && i["source"] == "manual")
    })
}

fn turn_start_ms(turn: &Value) -> u64 {
    turn["turnStartedAtMs"]
        .as_u64()
        .or_else(|| turn["startedAt"].as_u64())
        .or_else(|| turn["createdAt"].as_u64())
        .unwrap_or(0)
}

fn turn_end_ms(turn: &Value) -> u64 {
    turn["turnCompletedAtMs"]
        .as_u64()
        .or_else(|| turn["completedAt"].as_u64())
        .unwrap_or(0)
}

/// 仅提取轮次自身的真实时间水线（不含服务重启收尾时写入的 `item["completedAtMs"]`），
/// 避免服务重启后时间晚于命令行续聊时间而误滤掉外部新轮次。
fn prefix_turn_watermark_ms(turn: &Value) -> u64 {
    let mut best = turn_start_ms(turn).max(turn_end_ms(turn));
    for item in turn["items"].as_array().into_iter().flatten() {
        if item["type"] == "userMessage"
            && let Some(ts) = item["sentAtMs"].as_u64()
        {
            best = best.max(ts);
        }
        if item["type"] == "contextCompaction"
            && let Some(ts) = item["recordedAtMs"].as_u64()
        {
            best = best.max(ts);
        }
    }
    best
}

fn external_turn_latest_ms(turn: &Value) -> u64 {
    let mut best = turn_start_ms(turn).max(turn_end_ms(turn));
    for item in turn["items"].as_array().into_iter().flatten() {
        for key in ["recordedAtMs", "backgroundEndedAtMs"] {
            if let Some(ts) = item[key].as_u64() {
                best = best.max(ts);
            }
        }
    }
    best
}

fn latest_external_turns_ms(turns: &[Value]) -> u64 {
    turns
        .iter()
        .map(external_turn_latest_ms)
        .max()
        .unwrap_or(0)
}

fn user_message_text(item: &Value) -> String {
    item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

fn parsed_turn_user_text(turn: &Value) -> Option<String> {
    turn["items"]
        .as_array()?
        .iter()
        .find(|i| i["type"] == "userMessage")
        .map(user_message_text)
        .filter(|s| !s.is_empty())
}

fn parsed_turn_step_index(turn: &Value) -> Option<u64> {
    let id = turn["id"].as_str()?;
    id.strip_prefix("agy-local-turn-")
        .or_else(|| id.strip_prefix("agy-local-compact-turn-"))
        .and_then(|s| s.parse::<u64>().ok())
}

/// 在本地转录投影结果中定位受保护前缀某轮次对应的最后落盘位置：
/// - 本地轮次直接按稳定 `id` 精确匹配；
/// - 手动压缩轮次按起止时间窗口匹配 `agy-local-compact-turn-*`；
/// - 托管普通轮次按倒序遍历所有 `userMessage`（覆盖首条及同轮引导消息），以归一化文本 + 时间窗口锚定，
///   未命中时再回退至已验证的 `_acpUsage.lastStepIndex`。
fn match_saved_turn_in_parsed(saved: &Value, parsed_turns: &[Value]) -> Option<usize> {
    match_saved_turn(saved, parsed_turns, true)
}

/// 只按内容证据（外部轮次的 id + 文本 + 起始时间；托管轮次的文本 + 时间窗口）匹配，不使用
/// `_acpUsage.lastStepIndex` 的步骤号兜底，供回退判定使用：兜底匹配过宽，会让任何较早的生效轮次都被当作命中。
fn match_saved_turn_by_content(saved: &Value, parsed_turns: &[Value]) -> Option<usize> {
    match_saved_turn(saved, parsed_turns, false)
}

fn match_saved_turn(
    saved: &Value,
    parsed_turns: &[Value],
    allow_step_fallback: bool,
) -> Option<usize> {
    if is_local_turn(saved) {
        if !allow_step_fallback {
            // 外部轮次的 id 按步骤号生成，回退后同一步骤号会被新输入复用，必须连文本与起始时间一并核对。
            let text = parsed_turn_user_text(saved);
            let start = turn_start_ms(saved);
            return parsed_turns.iter().rposition(|pt| {
                pt["id"] == saved["id"]
                    && parsed_turn_user_text(pt) == text
                    && turn_start_ms(pt) == start
            });
        }
        return parsed_turns
            .iter()
            .rposition(|pt| pt["id"] == saved["id"]);
    }
    if is_manual_compact_turn(saved) {
        let start = turn_start_ms(saved);
        let end = turn_end_ms(saved).max(prefix_turn_watermark_ms(saved));
        if start == 0 && end == 0 {
            return None;
        }
        let base_start = if start > 0 { start } else { end };
        // 原生 created_at 为秒级精度（向下取整到整秒），下界对齐整秒并各留 1~2 秒容差。
        let win_start = (base_start / 1000 * 1000).saturating_sub(1_000);
        let win_end = end.max(base_start).saturating_add(2_000);
        return parsed_turns.iter().rposition(|pt| {
            is_manual_compact_turn(pt) && {
                let ts = turn_start_ms(pt);
                ts > 0 && ts >= win_start && ts <= win_end
            }
        });
    }
    let turn_start = turn_start_ms(saved);
    let turn_end = turn_end_ms(saved);
    if let Some(items) = saved["items"].as_array() {
        for item in items.iter().rev().filter(|i| i["type"] == "userMessage") {
            let text = user_message_text(item);
            if text.is_empty() {
                continue;
            }
            let sent = item["sentAtMs"]
                .as_u64()
                .filter(|&v| v > 0)
                .unwrap_or(turn_start);
            let base_start = match (sent > 0, turn_start > 0) {
                (true, true) => sent.min(turn_start),
                (true, false) => sent,
                (false, true) => turn_start,
                (false, false) => 0,
            };
            if base_start == 0 && turn_end == 0 {
                continue;
            }
            let anchor_start = if base_start > 0 { base_start } else { turn_end };
            // 引导消息的 `sentAtMs` 为入队时间，实际落盘可在整个轮次结束前；
            // 普通已结束轮次的上界贴近 `turn_end + 1s`，防止误吞紧随其后的外部同文输入。
            let win_start = (anchor_start / 1000 * 1000).saturating_sub(1_000);
            let win_end = if turn_end > 0 {
                turn_end.max(sent).saturating_add(1_000)
            } else {
                sent.max(anchor_start).saturating_add(30_000)
            };
            if let Some(idx) = parsed_turns.iter().rposition(|pt| {
                parsed_turn_user_text(pt).as_deref() == Some(text.as_str()) && {
                    let ts = turn_start_ms(pt);
                    ts > 0 && ts >= win_start && ts <= win_end
                }
            }) {
                return Some(idx);
            }
        }
    }
    if allow_step_fallback && let Some(last_step) = saved["_acpUsage"]["lastStepIndex"].as_u64() {
        return parsed_turns
            .iter()
            .rposition(|pt| parsed_turn_step_index(pt).is_some_and(|step| step <= last_step));
    }
    None
}

/// 定位 `parsed_turns` 中严格晚于受保护前缀（`prefix`）的外部新增轮次起点：
/// - 跳过 `_agyInheritedHistory`（编辑历史前的旧原生会话轮次，不属于当前转录文件）；
/// - 优先从当前会话的最后一轮倒序寻找内容/步骤锚点；
/// - 若最后一轮自身未落盘（如 429 拒绝或纯图片输入），必须结合前缀时间水线过滤，
///   仅接纳严格晚于水线的轮次，防止重复追加历史或误追合成测试数据。
fn find_external_tail_start(prefix: &[Value], parsed_turns: &[Value]) -> Option<usize> {
    if parsed_turns.is_empty() {
        return None;
    }
    let current: Vec<&Value> = prefix
        .iter()
        .filter(|turn| !is_inherited_turn(turn))
        .collect();
    if current.is_empty() {
        return Some(0);
    }
    let watermark_ms = current
        .iter()
        .map(|turn| prefix_turn_watermark_ms(turn))
        .max()
        .unwrap_or(0);
    for (rev_offset, saved) in current.iter().rev().enumerate() {
        let Some(matched_idx) = match_saved_turn_in_parsed(saved, parsed_turns) else {
            continue;
        };
        let mut start = matched_idx + 1;
        if rev_offset == 0 {
            if let Some(last_step) = saved["_acpUsage"]["lastStepIndex"].as_u64() {
                while start < parsed_turns.len()
                    && parsed_turn_step_index(&parsed_turns[start])
                        .is_some_and(|step| step <= last_step)
                {
                    start += 1;
                }
            }
            return Some(start);
        }
        if watermark_ms == 0 {
            return None;
        }
        while start < parsed_turns.len() {
            let ts = turn_start_ms(&parsed_turns[start]);
            if ts > watermark_ms {
                break;
            }
            start += 1;
        }
        return Some(start);
    }
    if watermark_ms == 0 {
        return None;
    }
    parsed_turns
        .iter()
        .position(|pt| turn_start_ms(pt) > watermark_ms)
}

/// 按原生输入的文本和时间归属匹配统计，不以数组长度或“最后一轮”猜测所属轮次。
fn match_usage_turns(
    saved_turns: &[Value],
    parsed_turns: &[Value],
    include_empty_native: bool,
) -> BTreeMap<usize, Vec<usize>> {
    let mut inputs: HashMap<String, Vec<(u64, usize)>> = HashMap::new();
    for (index, turn) in saved_turns.iter().enumerate() {
        if is_inherited_turn(turn) {
            continue;
        }
        for item in turn["items"].as_array().into_iter().flatten().filter(|i| i["type"] == "userMessage") {
            let at = item["sentAtMs"].as_u64().or_else(|| turn["turnStartedAtMs"].as_u64())
                .or_else(|| turn["createdAt"].as_u64()).unwrap_or(0);
            if at == 0 { continue; }
            let text = item["content"].as_array().into_iter().flatten()
                .filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n").trim().to_owned();
            // 原生 created_at 精度为秒；同秒相同文本若对应多个轮次则保持未知，不串用。
            inputs.entry(crate::hash(&text)).or_default().push((at / 1000 * 1000, index));
        }
    }
    // 预计算每个托管轮次的前序/后继有效起始秒（跳过 turnStartedAtMs == 0 的缺时间戳轮次，避免误封杀前序轮）。
    let prev_saved_sec = |index: usize| -> Option<u64> {
        saved_turns[..index]
            .iter()
            .rev()
            .find_map(|t| t["turnStartedAtMs"].as_u64().filter(|&ms| ms > 0))
            .map(|ms| ms / 1000 * 1000)
    };
    let next_saved_sec = |index: usize| -> Option<u64> {
        saved_turns[index + 1..]
            .iter()
            .find_map(|t| t["turnStartedAtMs"].as_u64().filter(|&ms| ms > 0))
            .map(|ms| ms / 1000 * 1000)
    };
    // 为每个同指纹托管输入槽位记录占用标记，实现保序分配：
    // 1) 优先未占用正向槽（*start <= at 且延迟 <= 2 分钟、不越过下一有效轮）；
    // 2) 否则优先未占用负向槽（at < *start 且 <= 10 秒 WSL 滞后、不早于前序有效轮、不越过下一有效轮）；
    // 3) 兜底已占用正向槽（仅当不落入任何未占用后继同文槽的 10 秒负向容差时），兼顾单轮重复输入与 WSL 连续同文不串账。
    let mut used_slots: HashMap<String, Vec<bool>> = inputs
        .iter()
        .map(|(fp, list)| (fp.clone(), vec![false; list.len()]))
        .collect();
    let mut matched: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (native_index, native) in parsed_turns.iter().enumerate() {
        let at = native["turnStartedAtMs"].as_u64().unwrap_or(0);
        if at == 0 { continue; }
        // 统计缓存只保留输入指纹，完整历史读取仍使用原生正文；不在 2 秒热路径长期复制用户消息。
        let fingerprint = native["_metricsUserHash"].as_str().map(str::to_owned).unwrap_or_else(|| {
            let text = native["items"].as_array().into_iter().flatten()
                .find(|i| i["type"] == "userMessage")
                .and_then(|i| i["content"].as_array())
                .map(|parts| parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"))
                .unwrap_or_default();
            crate::hash(text.trim())
        });
        let Some(candidates) = inputs.get(&fingerprint) else { continue };
        let used = used_slots.get_mut(&fingerprint).unwrap();

        let forward_ok = |start: u64, index: usize| -> bool {
            start <= at
                && at.saturating_sub(start) <= 120_000
                && next_saved_sec(index).is_none_or(|next| at < next)
        };
        let backward_ok = |start: u64, index: usize| -> bool {
            at < start
                && start.saturating_sub(at) <= 10_000
                && prev_saved_sec(index).is_none_or(|prev| at >= prev)
                && next_saved_sec(index).is_none_or(|next| at < next)
        };

        let chosen_start = candidates
            .iter()
            .enumerate()
            .filter(|(slot, (start, index))| !used[*slot] && forward_ok(*start, *index))
            .map(|(_, (start, _))| *start)
            .max()
            .or_else(|| {
                candidates
                    .iter()
                    .enumerate()
                    .filter(|(slot, (start, index))| !used[*slot] && backward_ok(*start, *index))
                    .map(|(_, (start, _))| *start)
                    .min()
            })
            .or_else(|| {
                candidates
                    .iter()
                    .filter(|(start, index)| forward_ok(*start, *index))
                    .map(|(start, _)| *start)
                    .max()
            });
        let Some(chosen_start) = chosen_start else { continue };
        let owners: HashSet<_> = candidates
            .iter()
            .filter(|(start, _)| *start == chosen_start)
            .map(|(_, index)| *index)
            .collect();
        if owners.len() == 1 {
            // 无论是否导出空用量原生轮，统一标记其占用的托管输入槽位，
            // 确保 sync_turn_usage_from_transcript 与 reconciled_session_usage 的保序归属完全一致。
            if let Some(slot) = candidates
                .iter()
                .enumerate()
                .position(|(slot, (start, _))| *start == chosen_start && !used[slot])
            {
                used[slot] = true;
            }
            if include_empty_native || native["_acpUsage"].is_object() {
                matched.entry(*owners.iter().next().unwrap()).or_default().push(native_index);
            }
        }
    }
    matched
}

fn usage_can_lead_transcript(turn: &Value) -> bool {
    let usage = &turn["_acpUsage"];
    if usage["source"] == "transcript" || usage["source"] == "usage-update"
        || usage["promptScope"] == "unknown" { return false; }
    let inputs = turn["items"].as_array().into_iter().flatten()
        .filter(|i| i["type"] == "userMessage").count();
    inputs == 1 && (turn["status"] == "inProgress"
        || (usage["source"] == "prompt" && usage["promptScope"] == "single" && usage["turnId"] == turn["id"]))
}

fn sync_turn_usage_from_transcript(saved_turns: &mut [Value], parsed_turns: &[Value]) {
    for (index, native_indices) in match_usage_turns(saved_turns, parsed_turns, false) {
        let turn = &mut saved_turns[index];
        let mut incoming = transcript_metrics::combine(&native_indices.iter()
            .map(|i| parsed_turns[*i]["_acpUsage"].clone()).collect::<Vec<_>>());
        let previous = &turn["_acpUsage"];
        if usage_can_lead_transcript(turn)
            && let Some(previous_total) = transcript_metrics::total(previous)
            && transcript_metrics::total(&incoming).is_none_or(|total| total < previous_total) {
            continue;
        }
        if let (Some(tokens), Some(started)) = (incoming["lastStepTokens"].as_u64(), incoming["lastObservedAtMs"].as_u64()) {
            if let Some(at) = turn["_acpUsageObservations"].as_array().into_iter().flatten()
                .rev().find(|o| o["tokens"] == tokens && o["atMs"].as_u64().is_some_and(|at| at >= started.saturating_add(1000)))
                .and_then(|o| o["atMs"].as_u64()) {
                // 只在用量一致且排除秒级时间歧义时采用真实通知时间；created_at 是请求开始时间，不当作响应完成时间。
                incoming["lastResponseObservedAtMs"] = json!(at);
            }
        }
        turn["_acpUsage"] = incoming;
    }
}

/// 多轮会话原位 `/rewind` 截断末轮后，从剩余有效前缀恢复末步上下文占用与步号水位：
/// - 保留既有同模型原生 `modelContextWindow` 与来源；
/// - 若剩余前缀最后一步之后存在自动/手动压缩项（`contextCompaction`），保守返回空值避免展示压缩前旧上下文。
fn restore_prefix_token_usage_after_rewind(
    remaining_turns: &[Value],
    existing_usage: &Value,
    fallback_model: &str,
) -> (Option<u64>, Value) {
    let mut found: Option<(usize, u64, Option<u64>, String)> = None;
    for (idx, turn) in remaining_turns.iter().enumerate().rev() {
        if let Some(usage) = turn.get("_acpUsage").filter(|v| v.is_object())
            && let Some(step_total) = usage["lastStepTokens"].as_u64().filter(|&v| v > 0)
        {
            let step_idx = usage["lastStepIndex"].as_u64();
            let model = usage["model"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback_model)
                .to_owned();
            found = Some((idx, step_total, step_idx, model));
            break;
        }
    }
    let Some((turn_idx, step_total, step_idx, model)) = found else {
        return (None, Value::Null);
    };
    let tail_has_compaction = remaining_turns[turn_idx..].iter().enumerate().any(|(rel, turn)| {
        let Some(items) = turn["items"].as_array() else {
            return false;
        };
        if rel > 0 {
            return items.iter().any(|item| item["type"] == "contextCompaction");
        }
        items.last().is_some_and(|item| item["type"] == "contextCompaction")
            || items.iter().any(|item| {
                item["type"] == "contextCompaction"
                    && step_idx.is_some_and(|s| {
                        item["stepIndex"]
                            .as_u64()
                            .or_else(|| item["step"].as_u64())
                            .is_some_and(|cp| cp > s)
                    })
            })
    });
    if tail_has_compaction {
        return (None, Value::Null);
    }
    let mut incoming = json!({
        "last": { "totalTokens": step_total }
    });
    if !model.is_empty()
        && let Some(window) = local_store::known_antigravity_context_window(&model)
    {
        incoming["modelContextWindow"] = json!(window);
        incoming["modelContextWindowSource"] = json!({
            "kind": "model-default",
            "key": model,
        });
    }
    let mut window_base = Value::Null;
    if existing_usage.is_object() {
        let mut obj = serde_json::Map::new();
        for key in ["modelContextWindow", "modelContextWindowSource"] {
            if let Some(v) = existing_usage.get(key)
                && !v.is_null()
            {
                obj.insert(key.to_owned(), v.clone());
            }
        }
        if !obj.is_empty() {
            window_base = Value::Object(obj);
        }
    }
    let merged = projection::merge_token_usage(&window_base, &incoming, &model);
    (step_idx, merged)
}

/// 完整原生分支提供会话覆盖；实时用量只能替换匹配输入范围，不能用全会话较大值压住回退。
fn reconciled_session_usage(saved_turns: &[Value], snapshot: &transcript_metrics::Snapshot) -> Value {
    let mut replaced = HashSet::new();
    let mut usages = Vec::new();
    // 纳入 USER_INPUT 已落盘但 PLANNER_RESPONSE 尚未刷盘的原生轮次，避免已确认的 PromptResponse.usage 被遗漏而出现 turnTokens > totalTokens。
    for (index, native_indices) in match_usage_turns(saved_turns, &snapshot.turns, true) {
        let usage = &saved_turns[index]["_acpUsage"];
        if usage_can_lead_transcript(&saved_turns[index]) && transcript_metrics::total(usage).is_some() {
            replaced.extend(native_indices);
            usages.push(usage.clone());
        }
    }
    for (index, turn) in snapshot.turns.iter().enumerate() {
        if !replaced.contains(&index) && turn["_acpUsage"].is_object() {
            usages.push(turn["_acpUsage"].clone());
        }
    }
    if snapshot.unassigned_usage.is_object() {
        usages.push(snapshot.unassigned_usage.clone());
    }
    transcript_metrics::combine(&usages)
}

/// 剥离推送给前端的 item 中的内部 ACP 投影字段，与 `displayed_turn` 保持一致。
fn sanitize_emitted_item(mut item: Value) -> Value {
    if let Some(obj) = item.as_object_mut() {
        obj.remove("_acpKind");
        obj.remove("_acpTitle");
        obj.remove("_acpRawInput");
        obj.remove("_acpRawOutput");
        obj.remove("_acpDiffFromContent");
        obj.remove("_agySubagentNativeId");
        obj.remove("_agySpawnAccepted");
        obj.remove("_agySpawnCompletedAtMs");
    }
    item
}

/// 剥离内部投影字段并将 `_agySubagentNativeId` 装饰为前端可点击的 `agentThreadId`（同步防自引用）。
fn decorate_emitted_item(thread_id: &str, parent_native_id: &str, item: Value) -> Value {
    let subagent_native = item
        .get("_agySubagentNativeId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut clean = sanitize_emitted_item(item);
    if let Some(child) = subagent_native
        && child != parent_native_id
        && let Some(tid) = subagents::child_id(thread_id, &child)
    {
        clean["agentThreadId"] = json!(tid);
    }
    clean
}

/// 对升级前已由 Elves 托管落盘的受保护前缀轮次做只增不删的 `questionAnswers` 回填：
/// 按同轮用户消息文本与题干序列严格匹配，绝不覆盖已有 `questionAnswers`，也不新增伪造项。
fn sync_turn_question_answers_from_transcript(saved_turns: &mut [Value], parsed_turns: &[Value]) {
    let turn_user_text = |turn: &Value| -> String {
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|i| i["type"] == "userMessage")
            .and_then(|i| i["content"].as_array())
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
                    .trim()
                    .to_owned()
            })
            .unwrap_or_default()
    };
    let mut parsed_cursor = 0usize;
    for saved in saved_turns.iter_mut() {
        let saved_user = turn_user_text(saved);
        if saved_user.is_empty() {
            continue;
        }
        let Some(offset) = parsed_turns[parsed_cursor..]
            .iter()
            .position(|pt| turn_user_text(pt) == saved_user)
        else {
            continue;
        };
        let parsed = &parsed_turns[parsed_cursor + offset];
        parsed_cursor += offset + 1;
        let native_answers: Vec<(Vec<String>, Value)> = parsed["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| {
                item["type"] == "dynamicToolCall"
                    && item["source"] == "antigravity"
                    && item["tool"] == "ask_question"
                    && item.get("questionAnswers").is_some_and(Value::is_array)
            })
            .filter_map(|item| {
                let answers = item["questionAnswers"].as_array()?;
                let titles = projection::extract_question_titles_from_answers(answers);
                (!titles.is_empty()).then(|| (titles, item["questionAnswers"].clone()))
            })
            .collect();
        if native_answers.is_empty() {
            continue;
        }
        let Some(saved_items) = saved["items"].as_array_mut() else {
            continue;
        };
        let mut used = vec![false; native_answers.len()];
        for item in saved_items.iter_mut() {
            if item["type"] != "dynamicToolCall"
                || item["source"] != "antigravity"
                || item["tool"] != "ask_question"
                || item["status"] != "completed"
                || item.get("questionAnswers").is_some_and(Value::is_array)
            {
                continue;
            }
            let item_titles = projection::extract_question_titles_from_args(&item["arguments"]);
            if item_titles.is_empty() {
                continue;
            }
            if let Some(match_idx) = native_answers
                .iter()
                .enumerate()
                .position(|(i, (titles, _))| !used[i] && *titles == item_titles)
            {
                used[match_idx] = true;
                item["questionAnswers"] = native_answers[match_idx].1.clone();
            }
        }
    }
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
mod tests;
