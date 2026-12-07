//! Antigravity 会话执行后端：调用官方运行时与上游在线能力严格经官方 CLI 的 ACP（Agent Client Protocol）协议处理；
//! 本地用户配置文件与本地已落盘对话转录按本机或所属 WSL 实例直接只读/安全写入（见 AGENTS.md）。

pub(crate) mod agy_update;
pub(crate) mod acp;
mod checkpoints;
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
    /// 由“分支到新聊天”创建时保存的来源聊天信息（与 Codex `forkedFrom` 对齐）。
    #[serde(default)]
    forked_from: Option<Value>,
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
    fn active(&self) -> bool {
        self.active_turn_id.is_some()
            || self.passive_wakeup.is_active()
            || self
                .turns
                .last()
                .is_some_and(|t| t["status"] == "inProgress")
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

    fn merge_local_turns(
        &mut self,
        turns: Vec<Value>,
        checkpoints: &[checkpoints::Checkpoint],
        subagent_spawns: &[subagents::SubagentSpawnCandidate],
    ) -> SyncLocalTurnsOutcome {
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
        )
    }

    fn view_with_capabilities(
        &self,
        has_waiting_request: bool,
        queue_epoch: &str,
        configured_context_window: Option<u64>,
        catalog_supports_goal: Option<bool>,
        catalog_supports_fork: Option<bool>,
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
        let editable_target = if has_waiting_request {
            None
        } else {
            self.editable_last_message()
        };
        let capabilities = json!({
            "sideThreads": false,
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
        // 显式透传当前会话/工作区作用域的已确认能力（未探测时 goal/fork 为 null），供前端按项目/实例隔离判断。
        view["nativeCapabilities"] = json!({
            "goal": known_goal_support,
            "compact": true,
            "fork": known_fork_support,
        });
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
mod update_target_tests {
    use super::*;

    fn instance(backend: &str, distribution: &str, ready: bool) -> super::super::instances::Instance {
        let user = if distribution.is_empty() { "" } else { "tester" };
        super::super::instances::Instance {
            id: super::super::instances::id(backend, distribution, user),
            backend: backend.into(),
            label: String::new(),
            environment_id: String::new(),
            distribution: distribution.into(),
            user: user.into(),
            executable: "/usr/bin/agy".into(),
            installed: true,
            ready,
            status: String::new(),
            legacy_default: false,
            connection_modes: Vec::new(),
        }
    }

    #[test]
    fn only_enabled_ready_antigravity_instances_are_updated() {
        let enabled_local = instance("antigravity", "", true);
        let enabled_wsl = instance("antigravity", "enabled-distro", true);
        let disabled = instance("antigravity", "disabled-distro", true);
        let not_ready = instance("antigravity", "broken-distro", false);
        let claude = instance("claude", "", true);
        let enabled_ids = vec![
            enabled_local.id.clone(),
            enabled_wsl.id.clone(),
            not_ready.id.clone(),
            claude.id.clone(),
        ];
        let targets = update_targets(
            &[
                enabled_local.clone(),
                enabled_wsl.clone(),
                disabled,
                not_ready,
                claude,
            ],
            &enabled_ids,
            &HashSet::new(),
        );
        assert_eq!(
            targets.iter().map(|config| config.distribution.as_str()).collect::<Vec<_>>(),
            vec!["", "enabled-distro"],
            "默认关闭（未启用）、尚未就绪和其他后端的实例都不能被更新"
        );
        let suppressed = HashSet::from([enabled_wsl.id.clone()]);
        let after_disable = update_targets(
            &[enabled_local, enabled_wsl],
            &enabled_ids,
            &suppressed,
        );
        assert_eq!(
            after_disable
                .iter()
                .map(|config| config.distribution.as_str())
                .collect::<Vec<_>>(),
            vec![""],
            "用户在设置中禁用自动升级的 Antigravity 实例必须被后台更新调度跳过"
        );
        assert!(
            update_targets(&[instance("antigravity", "", true)], &[], &HashSet::new()).is_empty()
        );
    }
}

struct ActiveRuntime {
    client: Arc<AcpClient>,
    native_session_id: String,
    receipt_source: Option<input_receipt::Source>,
    #[allow(dead_code)]
    initialize_result: Value,
    supports_image: bool,
    supports_steering: bool,
    dangerously_skip_permissions: bool,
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
    client: Arc<AcpClient>,
    channels: AcpChannels,
    init: Value,
    auth: Value,
    gemini_root: Option<PathBuf>,
    app_data_dir: Option<&'static str>,
    account: Option<quota_identity::Identity>,
    dangerously_skip_permissions: bool,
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
        self.client.is_live()
            && self.dangerously_skip_permissions == want_skip
            && self.effective_cwd == c.effective_cwd()
            && (!create_new || matches!(self.app_data_dir, None | Some("antigravity-cli")))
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
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    requests: Mutex<HashMap<String, BTreeMap<String, PendingRequest>>>,
    catalogs: Mutex<HashMap<String, CachedCatalog>>,
    command_catalogs: Mutex<HashMap<(String, String), CachedCommands>>,
    /// 按实例记录 `agy acp` `initialize` 实测是否宣告 `sessionCapabilities.fork`，用于会话视图快速回填。
    fork_support: Mutex<HashMap<String, bool>>,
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
    /// 仅用于只读展示路径（detail/history）的 WSL 外部占用短 TTL 缓存与并发合并；写路径始终实时核对。
    read_occupancy_cache: std::sync::Mutex<HashMap<(String, String), (Instant, bool)>>,
    read_occupancy_inflight: std::sync::Mutex<HashMap<(String, String), tokio::sync::watch::Receiver<Option<bool>>>>,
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
        }
        let deletions = crate::session_deletion::Store::new(directory, "antigravity")?;
        Ok(Arc::new_cyclic(|weak| Self {
            weak: weak.clone(),
            directory: directory.to_owned(),
            storage,
            storage_failed: AtomicBool::new(false),
            deletions,
            saved: SavedSlot::new(saved),
            runtimes: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
            requests: Mutex::new(HashMap::new()),
            catalogs: Mutex::new(HashMap::new()),
            command_catalogs: Mutex::new(HashMap::new()),
            fork_support: Mutex::new(HashMap::new()),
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
            read_occupancy_cache: std::sync::Mutex::new(HashMap::new()),
            read_occupancy_inflight: std::sync::Mutex::new(HashMap::new()),
            controller: OnceLock::new(),
            accepting: AtomicBool::new(true),
            lifecycle_gate: RwLock::new(()),
            epoch: format!("antigravity-{}", uuid::Uuid::new_v4()),
            request_revision: AtomicU64::new(0),
            prompt_confirmations: Mutex::new(HashMap::new()),
            passive_settle_gen: std::sync::Mutex::new(HashMap::new()),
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
        {
            let mut saved = self.saved.lock().await;
            for conv in saved.conversations.values_mut() {
                if !conv.deleted && conv.config.instance_id() == instance_id {
                    conv.supports_native_fork = None;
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
            .filter(|c| !c.deleted && c.config.instance_id() == instance_id)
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
                    || rt.client.has_pending_elicitation().await
                    || rt.client.has_in_flight_requests().await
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
            let runtime = {
                let saved = self.saved.lock().await;
                let idle = saved.conversations.get(&id).is_some_and(|c| {
                    let has_unsettled = !c.native_id.is_empty()
                        && c.turns
                            .iter()
                            .any(|turn| task_notices::has_unsettled_command(turn, &c.native_id));
                    !c.deleted && !c.active() && !c.compacting() && !has_unsettled
                });
                let has_request = self
                    .requests
                    .lock()
                    .await
                    .get(&id)
                    .is_some_and(|map| !map.is_empty());
                let quiet = !candidate_rt.client.has_pending_elicitation().await
                    && !candidate_rt.client.has_in_flight_requests().await;
                if !idle || has_request || !quiet {
                    None
                } else {
                    let mut runtimes = self.runtimes.lock().await;
                    if runtimes
                        .get(&id)
                        .is_some_and(|current| Arc::ptr_eq(current, &candidate_rt))
                    {
                        runtimes.remove(&id)
                    } else {
                        None
                    }
                }
            };
            if let Some(rt) = runtime {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    rt.client.session_close(&rt.native_session_id),
                )
                .await;
                rt.client
                    .close_gracefully(std::time::Duration::from_secs(5))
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
            let _ = runtime.client.session_close(&runtime.native_session_id).await;
            runtime.client.close().await;
        }
        self.requests.lock().await.clear();
    }

    fn publish(&self, event: Value) {
        #[cfg(test)]
        if let Ok(mut events) = self.published_events.lock() {
            events.push(event.clone());
        }
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.publish_backend_event("antigravity", event);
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
                if !c.active() && !c.compacting() && !waiting_ids.contains(&c.id) {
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
            let runtime = {
                // 严格遵循全局锁序 `saved -> requests / runtimes`，在 saved 写锁内原子核对空闲并摘除旧连接，
                // 避免释放 saved 锁后刚进入被动唤醒的 ACP 连接被误杀。
                let saved = self.saved.lock().await;
                let idle = saved
                    .conversations
                    .get(&id)
                    .is_some_and(|c| !c.deleted && !c.active() && !c.compacting());
                if !idle {
                    None
                } else {
                    let has_request = self
                        .requests
                        .lock()
                        .await
                        .get(&id)
                        .is_some_and(|map| !map.is_empty());
                    if has_request {
                        None
                    } else {
                        self.runtimes.lock().await.remove(&id)
                    }
                }
            };
            if let Some(rt) = runtime {
                rt.client.close().await;
            }
        }
        for (thread_id, token_usage) in usage_updates {
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": token_usage },
            }));
        }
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
        if self.deletions.confirmed_thread(id) { return Err(error(404, "Antigravity 会话已永久删除")); }
        self.saved
            .read_snapshot()
            .conversations
            .get(id)
            .filter(|c| !c.deleted)
            .cloned()
            .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))
    }

    pub(crate) async fn instance_id(&self, thread_id: &str) -> anyhow::Result<String> {
        let parent = subagents::parse_id(thread_id).map(|(p, _)| p);
        Ok(self
            .conversation(parent.as_deref().unwrap_or(thread_id))
            .await?
            .config
            .instance_id())
    }

    pub(crate) async fn add_known_instances(&self, instances: &mut Vec<super::instances::Instance>) {
        let saved = self.saved.read_snapshot();
        for c in saved.conversations.values().filter(|c| !c.deleted) {
            if c.config.validate().is_err() {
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

    /// 记录实例配置解析或只读发现失败并写入 60s 退避冷却，避免侧栏热路径在实例不可用时反复触发环境探测。
    pub(crate) async fn record_discovery_error(&self, instance_id: &str, message: String) {
        self.discoveries.lock().await.insert(
            instance_id.to_owned(),
            DiscoveryState {
                next_allowed_at: Instant::now() + DISCOVERY_FAILURE_COOLDOWN,
                last_error: Some(message),
            },
        );
    }

    /// 纯只读扫描指定本机或 WSL Antigravity 实例的已落盘会话索引（`conversation_summaries.db`），
    /// 绝不启动 `agy acp`、不拉起 MCP、不触碰凭据或上游网络。
    async fn read_only_discover_sessions(
        &self,
        config: &EnvConfig,
    ) -> anyhow::Result<local_store::DiscoveryOutcome> {
        if config.is_local() {
            let Some(root) = self.resolve_gemini_root(config).await else {
                return Ok(local_store::DiscoveryOutcome::default());
            };
            tokio::task::spawn_blocking(move || local_store::discover_local_sessions(&root))
                .await
                .context("Antigravity 本地只读发现任务异常退出")?
        } else {
            local_store::discover_wsl_sessions(&config.distribution, &config.user).await
        }
    }

    /// 测试辅助入口：直接执行一次纯只读发现。
    #[cfg(test)]
    pub(crate) async fn discover_in(
        self: &Arc<Self>,
        config: &EnvConfig,
        sidebar: &Value,
    ) -> anyhow::Result<()> {
        let _inflight = self.try_acquire_discovery_inflight(&config.instance_id());
        self.discover_in_core(config, sidebar).await.map(|_| ())
    }

    /// 执行纯只读会话发现并在检测到新增或元数据变化时广播 `remote/sidebarChanged`，供启动预热与侧栏后台刷新使用。
    pub(crate) async fn discover_in_and_notify(
        self: &Arc<Self>,
        config: &EnvConfig,
        sidebar: &Value,
    ) -> anyhow::Result<bool> {
        let changed = self.discover_in_core(config, sidebar).await?;
        if changed && self.is_accepting() {
            self.publish(json!({ "method": "remote/sidebarChanged" }));
        }
        Ok(changed)
    }

    async fn discover_in_core(
        self: &Arc<Self>,
        config: &EnvConfig,
        sidebar: &Value,
    ) -> anyhow::Result<bool> {
        config.validate()?;
        if !self.is_accepting() {
            return Ok(false);
        }
        let inst_id = config.instance_id();
        {
            let now = Instant::now();
            let cache = self.discoveries.lock().await;
            if cache
                .get(&inst_id)
                .is_some_and(|state| now < state.next_allowed_at)
            {
                return Ok(false);
            }
        }
        let gate = self.lock(&format!("discover:{inst_id}")).await;
        let _guard = gate.lock().await;
        if !self.is_accepting() {
            return Ok(false);
        }
        {
            let now = Instant::now();
            let cache = self.discoveries.lock().await;
            if cache
                .get(&inst_id)
                .is_some_and(|state| now < state.next_allowed_at)
            {
                return Ok(false);
            }
        }
        let started = Instant::now();
        let outcome = match self.read_only_discover_sessions(config).await {
            Ok(outcome) => outcome,
            Err(err) => {
                self.record_discovery_error(&inst_id, err.to_string()).await;
                return Err(err);
            }
        };
        // 所有产品目录都读取失败、没有任何会话可用时，与单目录失败一致：整次失败并进入退避冷却。
        if outcome.sessions.is_empty() && !outcome.errors.is_empty() {
            let message = outcome.errors.join("；");
            self.record_discovery_error(&inst_id, message.clone()).await;
            return Err(anyhow::anyhow!(message));
        }
        // 用户要求（AGY-002）：单个产品目录（CLI / 桌面 App / IDE）读取失败时，其余目录的会话照常导入，
        // 失败原因不能被吞掉：写入发现错误状态（侧栏可见）并记诊断日志；错误文本变化时才记日志，避免固定失败反复刷屏。
        let partial_error = (!outcome.errors.is_empty()).then(|| {
            format!(
                "部分产品目录读取失败，其余会话已正常更新：{}",
                outcome.errors.join("；")
            )
        });
        let sessions = outcome.sessions;
        // I/O 完成后以非阻塞 try_read 参与 lifecycle_gate 并复核 is_accepting：
        // 绝不阻塞在等待写锁的 release() 上（无死锁风险），同时彻底阻止关停后继续落盘或广播。
        let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
            return Ok(false);
        };
        if !self.is_accepting() {
            return Ok(false);
        }
        let session_count = sessions.len();
        let mut saved = self.saved.lock().await;
        let mut changed = false;
        for entry in sessions {
            let Some(native_id) = entry["sessionId"]
                .as_str()
                .filter(|s| local_store::valid_native_id(s))
            else {
                continue;
            };
            if self.deletions.deleted(&config.instance_id(), native_id) {
                continue;
            }
            changed |= Self::merge_discovered_session(&mut saved, config, &entry, sidebar);
        }
        if changed
            && let Err(err) = self.persist_locked(&mut saved, None).await
        {
            drop(saved);
            self.record_discovery_error(&inst_id, err.to_string()).await;
            return Err(err);
        }
        drop(saved);
        let ttl = if config.is_local() {
            DISCOVERY_TTL
        } else {
            WSL_DISCOVERY_TTL
        };
        let previous_error = self
            .discoveries
            .lock()
            .await
            .insert(
                inst_id.clone(),
                DiscoveryState {
                    next_allowed_at: Instant::now() + ttl,
                    last_error: partial_error.clone(),
                },
            )
            .and_then(|state| state.last_error);
        if let Some(message) = partial_error
            && previous_error.as_deref() != Some(message.as_str())
        {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.discovery_partial_failure",
                json!({"instanceId": inst_id, "message": message}),
            );
        }
        if changed {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.discovery",
                json!({
                    "instanceId": inst_id,
                    "source": "local_readonly_db",
                    "sessionCount": session_count,
                    "changed": changed,
                    "elapsedMs": started.elapsed().as_millis() as u64,
                }),
            );
        }
        Ok(changed)
    }

    fn merge_discovered_session(
        saved: &mut SavedStore,
        config: &EnvConfig,
        entry: &Value,
        sidebar: &Value,
    ) -> bool {
        let Some(native_id) = entry["sessionId"].as_str().filter(|s| !s.is_empty()) else {
            return false;
        };
        let instance_id = config.instance_id();
        // 单轮 `/rewind` 清空后新建原生会话接续时，旧原生 ID 已记入 superseded_native_ids，禁止历史发现重复导入。
        if saved.conversations.values().any(|c| {
            c.config.instance_id() == instance_id
                && c.superseded_native_ids.iter().any(|old| old == native_id)
        }) {
            return false;
        }
        // 用户要求历史编辑后仍只有原 Elves 会话：内部 ID 保持不变，发现时须按同一实例的原生 ID 复用。
        // 已移出的记录仍阻止重复导入；其他实例中恰好同名的原生 ID 不能接替本实例的会话。
        let id = saved.conversations.values()
            .filter(|c| c.native_id == native_id && c.config.instance_id() == instance_id)
            .min_by_key(|c| c.deleted)
            .map(|c| c.id.clone())
            .unwrap_or_else(|| format!("antigravity-{native_id}"));
        let raw_cwd = entry["cwd"].as_str().unwrap_or("");
        let normalized_cwd = projection::normalize_acp_cwd(raw_cwd, !config.is_local());
        let display_cwd = if !config.is_local() && normalized_cwd.starts_with('/') {
            super::preferences::wsl_path(&config.distribution, &normalized_cwd)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| normalized_cwd.clone())
        } else {
            normalized_cwd.clone()
        };
        let native_updated_at = entry["updatedAt"]
            .as_str()
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok());
        let updated_at = native_updated_at.unwrap_or_else(now_ms);
        let project_id = Self::resolve_project_id_for_cwd(sidebar, &display_cwd);

        if let Some(existing) = saved.conversations.get_mut(&id) {
            // 旧原生 ID 对应的内部 ID 可能已被编辑后的会话继续使用，旧条目不能再更新它的元数据。
            if existing.deleted || existing.native_id != native_id
                || existing.config.instance_id() != instance_id {
                return false;
            }
            let mut changed = false;
            let current_project_matches_canonical = !existing.project_id.is_null()
                && sidebar["projects"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|p| p["id"] == existing.project_id);
            if !project_id.is_null()
                && (existing.project_id.is_null()
                    || (!current_project_matches_canonical && existing.project_id != project_id))
            {
                existing.project_id = project_id;
                changed = true;
            }
            // 用户要求 Elves 会话经外部命令行继续执行后同步更新：原生列表返回明确更晚的时间戳时，
            // 空闲托管会话同样推进 `updated_at`（缺失原生时间时不借 `now_ms` 伪造排序跳动）。
            if let Some(native_at) = native_updated_at
                && (existing.discovered || !existing.active())
                && native_at > existing.updated_at
            {
                existing.updated_at = native_at;
                changed = true;
            }
            return changed;
        }
        let title = entry["title"].as_str().map(str::trim).filter(|s| !s.is_empty())
            .unwrap_or("Antigravity 会话").to_owned();
        let linux_cwd = if config.is_local() { String::new() } else { normalized_cwd };
        saved.conversations.insert(id.clone(), Conversation {
            backend: antigravity_backend(),
            id,
            native_id: native_id.to_owned(),
            project_id,
            cwd: display_cwd,
            linux_cwd,
            config: config.clone(),
            title,
            model: String::new(),
            effort: String::new(),
            permission_mode: Some("default".into()),
            permission_revision: 0,
            available_modes: vec!["default".into(), "accept-edits".into(), "auto".into(), "bypassPermissions".into()],
            created_at: updated_at,
            updated_at,
            pinned: false,
            unread: false,
            deleted: false,
            discovered: true,
            history_loaded: false,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: 0,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            edit_history_head: "agy-head-0".into(),
            token_usage: Value::Null,
            goal: Value::Null,
            supports_native_goal: None,
            supports_native_fork: None,
            forked_from: None,
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::default(),
            compaction: json!({ "state": "idle" }),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            turns: SharedTurns::default(),
        });
        true
    }

    pub(crate) async fn merge_sidebar_instances(
        &self,
        sidebar: &mut Value,
        enabled: Option<&[String]>,
    ) {
        let live: HashSet<_> = self.runtimes.lock().await.iter()
            .filter(|(_, rt)| rt.client.is_live()).map(|(id, _)| id.clone()).collect();
        let configured_windows =
            super::instance_settings::antigravity_context_window_map(&self.directory)
                .unwrap_or_default();
        let command_goal_support: HashMap<(String, String), bool> = self
            .command_catalogs
            .lock()
            .await
            .iter()
            .filter(|(_, cmds)| cmds.at.elapsed() < CATALOG_TTL)
            .filter_map(|(key, cmds)| cmds.supports_native_goal.map(|val| (key.clone(), val)))
            .collect();
        let instance_fork_support: HashMap<String, bool> = {
            let mut map: HashMap<String, bool> = self
                .catalogs
                .lock()
                .await
                .iter()
                .filter(|(_, cat)| cat.at.elapsed() < CATALOG_TTL)
                .map(|(inst, cat)| (inst.clone(), cat.supports_session_fork))
                .collect();
            for (inst, supported) in self.fork_support.lock().await.iter() {
                map.entry(inst.clone()).or_insert(*supported);
            }
            map
        };
        // 先完成无锁/读盘准备，再紧凑读取 requests 与 saved 缩小两者状态竞态窗口。
        let waiting: HashMap<String, Vec<Value>> = self
            .requests
            .lock()
            .await
            .iter()
            .filter(|(_, map)| !map.is_empty())
            // 用户要求未打开的会话也区分审批和问答；仅投影原生已映射的方法，不携带请求正文。
            .map(|(id, map)| (id.clone(), map.values()
                .map(|pending| json!({"method":pending.view()["method"]})).collect()))
            .collect();
        let saved = self.saved.read_snapshot();
        let mut instances = BTreeMap::<String, (EnvConfig, Vec<String>)>::new();
        let mut rows: Vec<Value> = saved
            .conversations
            .values()
            .filter(|c| {
                !c.deleted && !self.deletions.deleted(&c.config.instance_id(), &c.native_id)
                    && enabled.is_none_or(|ids| ids.contains(&c.config.instance_id()))
            })
            .map(|c| {
                if !live.contains(&c.id) && local_store::valid_native_id(&c.native_id) {
                    instances.entry(c.config.instance_id()).or_insert_with(|| (c.config.clone(), Vec::new()))
                        .1.push(c.native_id.clone());
                }
                let inst_id = c.config.instance_id();
                let cmd_key = (inst_id.clone(), Self::command_catalog_cwd_key(&c.config, &c.cwd));
                let mut view = c.view_with_capabilities(
                    waiting.contains_key(&c.id),
                    &self.epoch,
                    configured_windows.get(&inst_id).copied(),
                    command_goal_support.get(&cmd_key).copied(),
                    instance_fork_support.get(&inst_id).copied(),
                );
                apply_waiting_requests(&mut view, waiting.get(&c.id).cloned().unwrap_or_default());
                view
            })
            .collect();
        drop(saved);
        // 用户要求已确认的外部占用在列表显示锁；Elves 自己的 ACP 不算占用，同一实例批量读取避免逐行启动 WSL。
        let mut ownership = HashMap::new();
        for (instance, (config, ids)) in instances {
            if config.is_local() {
                if let Some(root) = self.resolve_gemini_root(&config).await {
                    let states = tokio::task::spawn_blocking(move ||
                        local_store::local_session_occupancy(&root, &ids)).await.unwrap_or_default();
                    ownership.extend(states.into_iter().map(|(id, held)| ((instance.clone(), id), held)));
                }
            } else {
                for chunk in ids.chunks(128) {
                    if let Some(states) = local_store::wsl_session_occupancy(&config.distribution, &config.user, chunk).await {
                        ownership.extend(states.into_iter().map(|(id, held)| ((instance.clone(), id), held)));
                    }
                }
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row["updatedAt"].as_u64().unwrap_or(0)));
        for mut row in rows {
            row["externalWriter"] = if live.contains(row["id"].as_str().unwrap_or("")) { json!(false) }
                else { json!(ownership.get(&(
                    row["instanceId"].as_str().unwrap_or("").to_owned(),
                    row["nativeId"].as_str().unwrap_or("").to_owned(),
                ))) };
            // 对齐 Claude 侧栏项目映射：先把历史/启动期写入的 desktopProjectId / serverProjectId 等规范化为当前 project.id，
            // 若仍未命中当前任一项目再按 cwd 回退归组，防止项目视图漏挂。
            if let Some(project) = sidebar["projects"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|project| {
                    ["id", "desktopProjectId", "serverProjectId", "harnessProjectId"]
                        .iter()
                        .any(|key| {
                            row["projectId"].is_string() && project[*key] == row["projectId"]
                        })
                })
            {
                row["projectId"] = project["id"].clone();
            } else if let Some(cwd) = row["cwd"].as_str() {
                let matched = Self::resolve_project_id_for_cwd(sidebar, cwd);
                if !matched.is_null() {
                    row["projectId"] = matched;
                }
            }
            if let Some(recent) = sidebar["recent"].as_array_mut() {
                recent.push(row.clone());
            }
            if row["pinned"] == true
                && let Some(pins) = sidebar["pinnedThreads"].as_array_mut()
            {
                pins.push(row.clone());
            }
            if let Some(projects) = sidebar["projects"].as_array_mut()
                && let Some(project) = projects.iter_mut().find(|p| p["id"] == row["projectId"])
                && let Some(threads) = project["threads"].as_array_mut()
            {
                threads.push(row);
            }
        }
    }

    fn command_catalog_cwd_key(config: &EnvConfig, cwd: &str) -> String {
        if !cwd.trim().is_empty() {
            return normalize_path_key(cwd);
        }
        if config.is_local() {
            let home = directories::BaseDirs::new()
                .map(|d| d.home_dir().to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".into());
            normalize_path_key(&home)
        } else {
            "~".into()
        }
    }

    /// 通过 ACP 探测实例模型目录、思考深度、权限模式、按工作区 `cwd` 隔离的原生斜杠命令及官方订阅等级（`_meta.antigravity.tier`）。
    async fn probe_catalog(
        self: &Arc<Self>,
        config: &EnvConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<(CachedCatalog, CachedCommands)> {
        config.validate()?;
        let inst_id = config.instance_id();
        let cwd_key = Self::command_catalog_cwd_key(config, cwd);
        let cmd_cache_key = (inst_id.clone(), cwd_key.clone());
        if !force
            && let Some(cached) = self.catalogs.lock().await.get(&inst_id).cloned()
            && cached.at.elapsed() < CATALOG_TTL
            && let Some(cmds) = self.command_catalogs.lock().await.get(&cmd_cache_key).cloned()
            && cmds.is_fresh()
        {
            return Ok((cached, cmds));
        }
        let gate = self.lock(&format!("catalog:{inst_id}")).await;
        let guard = gate.lock_owned().await;
        if !force
            && let Some(cached) = self.catalogs.lock().await.get(&inst_id).cloned()
            && cached.at.elapsed() < CATALOG_TTL
            && let Some(cmds) = self.command_catalogs.lock().await.get(&cmd_cache_key).cloned()
            && cmds.is_fresh()
        {
            return Ok((cached, cmds));
        }

        let trimmed_cwd = cwd.trim();
        let probe_cwd = if !trimmed_cwd.is_empty() {
            trimmed_cwd.to_owned()
        } else if config.is_local() {
            directories::BaseDirs::new()
                .map(|d| d.home_dir().to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".into())
        } else {
            "~".into()
        };
        let linux_cwd = Self::linux_cwd(config, &probe_cwd).await?;
        let effective_cwd = if config.is_local() {
            probe_cwd.clone()
        } else {
            linux_cwd.clone()
        };

        let account = self.quota_identity(config).await;
        let service = self.clone();
        let config_owned = config.clone();
        // Read-Over-WS 的 rpcCancel 可能在 session_new 创建临时磁盘会话后中止探测请求；
        // 将 ACP 临时会话创建、1.2s 命令采集、优雅关闭、临时轨迹删除与缓存写入放入独立不可取消任务，
        // 彻底避免磁盘残留空白会话并复用本次探测缓存。
        tokio::spawn(async move {
            let _guard = guard;
            let (client, mut channels) =
                AcpClient::spawn_helper(&config_owned, &probe_cwd, &linux_cwd, None, false, None).await?;
            let mut temp_session_id: Option<String> = None;
            let outcome = async {
                let init = client.initialize().await?;
                // 先调用只读 session/list 确认已登录；未登录时会立即返回 -32000，不触发 authenticate 的交互式 OAuth 阻塞。
                let _sessions = client.session_list().await?;
                let auth = client
                    .authenticate("oauth-personal")
                    .await
                    .unwrap_or(Value::Null);
                let mut tier = projection::extract_tier(&auth);
                // 直接创建轻量临时 ACP 会话获取完整模型/思考深度/模式目录及 available_commands_update，
                // 绝不对 session/list 中的任意桌面 App 历史会话调用 session/load（跨 app-data-dir 或外部占用会报 404 trajectory not found）。
                let setup = client.session_new(&effective_cwd).await?;
                temp_session_id = setup["sessionId"]
                    .as_str()
                    .filter(|s| local_store::valid_native_id(s))
                    .map(str::to_owned);
                if tier.is_none() {
                    tier = projection::extract_tier(&setup);
                }
                // 在关闭临时会话前等待并接收 available_commands_update（最多 1200ms，收到即提前结束）。
                // 若 1200ms 超时未收到，supports_native_goal 保持 None（仅短退避 15s），避免冷启动假阴性固化 300s。
                let mut commands = Vec::new();
                let mut supports_native_goal: Option<bool> = None;
                let deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
                while let Ok(Some(frame)) =
                    tokio::time::timeout_at(deadline, channels.updates.recv()).await
                {
                    if frame["method"] == "session/update" {
                        let update = &frame["params"]["update"];
                        if update["sessionUpdate"] == "available_commands_update"
                            && let Some(list) = update["availableCommands"].as_array()
                        {
                            supports_native_goal = Some(projection::has_native_goal_command(list));
                            commands = projection::normalize_available_commands(list);
                            break;
                        }
                    }
                }
                if let Some(sid) = temp_session_id.as_deref() {
                    let _ = client.session_close(sid).await;
                }
                let mut models = projection::normalize_models_from_setup(&setup);
                if models["data"].as_array().is_none_or(Vec::is_empty)
                    && let Some(fallback) = usage::probe_models_cli(&config_owned).await
                {
                    models = fallback;
                }
                let supports_session_fork = projection::supports_session_fork(&init);
                let now = Instant::now();
                Ok::<_, anyhow::Error>((
                    CachedCatalog {
                        at: now,
                        models,
                        tier,
                        agent_info: init["agentInfo"].clone(),
                        supports_session_fork,
                    },
                    CachedCommands {
                        at: now,
                        commands,
                        supports_native_goal,
                    },
                ))
            }
            .await;
            client.close().await;
            // 清理本次目录探测产生的空临时会话轨迹，不在用户历史中留下空白记录。
            if let Some(sid) = temp_session_id
                && let Some(gemini_root) = service.resolve_gemini_root(&config_owned).await
            {
                tokio::task::spawn_blocking(move || {
                    let cli_root = gemini_root.join("antigravity-cli");
                    for ext in ["db", "pb"] {
                        let p = cli_root.join("conversations").join(format!("{sid}.{ext}"));
                        if std::fs::symlink_metadata(&p).is_ok_and(|m| !m.file_type().is_symlink() && m.is_file()) {
                            let _ = std::fs::remove_file(&p);
                        }
                    }
                    let brain = cli_root.join("brain").join(&sid);
                    if std::fs::symlink_metadata(&brain).is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir()) {
                        let _ = std::fs::remove_dir_all(&brain);
                    }
                })
                .await
                .ok();
            }
            if outcome.as_ref().is_err_and(acp::needs_login) {
                service
                    .update_quota_identity(&config_owned, Some((&account.scope, None, None, true)))
                    .await;
            }
            let (catalog, cmds) = outcome?;
            service
                .remember_quota_login(&config_owned, &account.scope, &client, catalog.tier.as_ref())
                .await;
            let probed_fork_support = catalog.supports_session_fork;
            service
                .fork_support
                .lock()
                .await
                .insert(inst_id.clone(), probed_fork_support);
            service
                .catalogs
                .lock()
                .await
                .insert(inst_id.clone(), catalog.clone());
            service
                .command_catalogs
                .lock()
                .await
                .insert(cmd_cache_key, cmds.clone());
            // 同步更新同实例已加载会话的内存能力标记，避免手动升级 CLI 后旧落盘的 Some(false) 继续压制分支入口。
            {
                let mut saved = service.saved.lock().await;
                for conv in saved.conversations.values_mut() {
                    if !conv.deleted && conv.config.instance_id() == inst_id {
                        conv.supports_native_fork = Some(probed_fork_support);
                    }
                }
            }
            Ok((catalog, cmds))
        })
        .await
        .context("Antigravity 目录探测任务异常")?
    }

    async fn cached_goal_support(&self, config: &EnvConfig, cwd: &str) -> Option<bool> {
        let key = (
            config.instance_id(),
            Self::command_catalog_cwd_key(config, cwd),
        );
        self.command_catalogs
            .lock()
            .await
            .get(&key)
            .filter(|c| c.at.elapsed() < CATALOG_TTL)
            .and_then(|c| c.supports_native_goal)
    }

    async fn cached_fork_support(&self, config: &EnvConfig) -> Option<bool> {
        let inst_id = config.instance_id();
        if let Some(supported) = self
            .catalogs
            .lock()
            .await
            .get(&inst_id)
            .filter(|c| c.at.elapsed() < CATALOG_TTL)
            .map(|c| c.supports_session_fork)
        {
            return Some(supported);
        }
        self.fork_support.lock().await.get(&inst_id).copied()
    }

    async fn record_fork_support(&self, instance_id: &str, thread_id: Option<&str>, supported: bool) {
        self.fork_support
            .lock()
            .await
            .insert(instance_id.to_owned(), supported);
        if let Some(cat) = self.catalogs.lock().await.get_mut(instance_id) {
            cat.supports_session_fork = supported;
        }
        if let Some(tid) = thread_id.filter(|s| !s.is_empty() && !s.starts_with("antigravity-pending-")) {
            let changed = {
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(tid).filter(|c| !c.deleted) {
                    let changed = conv.supports_native_fork != Some(supported);
                    conv.supports_native_fork = Some(supported);
                    changed
                } else {
                    false
                }
            };
            if changed {
                self.publish(json!({
                    "method": "thread/settings/updated",
                    "params": {
                        "threadId": tid,
                        "nativeCapabilities": {
                            "fork": supported,
                        }
                    }
                }));
            }
        }
    }

    /// 判定目标实例在指定工作区 `cwd` 下是否确认支持原生 `/goal`：
    /// 优先使用当前会话 ACP 上报，其次读 `(instance_id, cwd)` 命令缓存，必要时触发一次探测。
    async fn native_goal_supported(
        self: &Arc<Self>,
        config: &EnvConfig,
        cwd: &str,
        conv_support: Option<bool>,
    ) -> bool {
        if let Some(known) = conv_support {
            return known;
        }
        if let Some(cached) = self.cached_goal_support(config, cwd).await {
            return cached;
        }
        self.probe_catalog(config, cwd, false)
            .await
            .is_ok_and(|(_, cmds)| cmds.supports_native_goal == Some(true))
    }

    pub(crate) async fn models_in(
        self: &Arc<Self>,
        config: EnvConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<Value> {
        let (catalog, cmds) = self.probe_catalog(&config, cwd, force).await?;
        let inst_id = config.instance_id();
        let mut decorated = super::instance_settings::decorate_antigravity_model_visibility(
            &self.directory,
            &inst_id,
            catalog.models,
        )?;
        decorated["nativeCapabilities"] = json!({
            "goal": cmds.supports_native_goal,
            "compact": true,
            "fork": catalog.supports_session_fork,
        });
        Ok(decorated)
    }

    pub(crate) async fn session_models(
        self: &Arc<Self>,
        id: &str,
        _include_available: bool,
        force: bool,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return self.subagent_models(id).await;
        }
        let c = self.conversation(id).await?;
        self.models_in(c.config, &c.cwd, force).await
    }

    pub(crate) async fn skills_in(
        self: &Arc<Self>,
        config: EnvConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<Value> {
        let (catalog, cmds) = self.probe_catalog(&config, cwd, force).await?;
        let inst_id = config.instance_id();
        let gemini_root = self.resolve_gemini_root(&config).await;
        let trimmed_cwd = cwd.trim();
        let workspace_path = (!trimmed_cwd.is_empty()).then(|| PathBuf::from(trimmed_cwd));
        let local_skills = if let Some(root) = gemini_root {
            let user_home = root.parent().map(Path::to_path_buf);
            let ws = workspace_path.clone();
            tokio::task::spawn_blocking(move || {
                local_store::scan_slash_skills(&root, user_home.as_deref(), ws.as_deref())
            })
            .await
            .unwrap_or_default()
        } else {
            Vec::new()
        };
        let supports_native_goal = cmds.supports_native_goal;
        let mut seen = std::collections::BTreeSet::new();
        let mut merged = Vec::new();
        for item in cmds.commands.into_iter().chain(local_skills) {
            if let Some(name) = item["name"].as_str() {
                let key = name.to_ascii_lowercase();
                if seen.insert(key) {
                    merged.push(item);
                }
            }
        }
        Ok(json!({
            "ok": true,
            "backend": "antigravity",
            "instanceId": inst_id,
            "cwd": cwd,
            "globalPaths": [],
            "data": merged,
            "nativeCapabilities": {
                "goal": supports_native_goal,
                "compact": true,
                "fork": catalog.supports_session_fork,
            },
        }))
    }

    pub(crate) async fn session_skills(
        self: &Arc<Self>,
        id: &str,
        force: bool,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return Ok(json!({ "ok": true, "backend": "antigravity", "data": [], "errors": [] }));
        }
        let c = self.conversation(id).await?;
        self.skills_in(c.config, &c.cwd, force).await
    }

    /// 严格通过 ACP 获取 Antigravity 实例的官方订阅等级、CLI 版本、认证状态与 ACP 会话 Token 统计。
    ///
    /// 重要约束：官方 `agy acp` 协议不提供 5h/7d 剩余额度百分比、重置时间及 Google 账号邮箱，
    /// 因此本接口如实返回 `quotaPercentSupported: false` 与 `accountEmailSupported: false`，绝不绕过 CLI 窃取凭据。
    pub(crate) async fn account_usage(
        self: &Arc<Self>,
        config: EnvConfig,
        allow_probe: bool,
    ) -> anyhow::Result<Value> {
        config.validate()?;
        let inst_id = config.instance_id();
        let inst_label =
            super::instances::label("antigravity", &config.distribution, &config.user);

        // 聚合该实例所有会话通过 ACP usage_update / PromptResponse 采集的真实 Token 统计。
        let configured_window = self.configured_context_window(&inst_id);
        let token_stats = {
            let saved = self.saved.read_snapshot();
            let mut per_session = BTreeMap::new();
            for c in saved
                .conversations
                .values()
                .filter(|c| !c.deleted && c.config.instance_id() == inst_id)
            {
                let effective_usage = projection::apply_configured_context_window(
                    &c.token_usage,
                    &c.model,
                    configured_window,
                );
                // 实例级累计统计跳过 `_agyInheritedHistory` 继承前缀，避免源会话历史 Token 在每个分支会话中被重复累计；
                // 尚未产生自有新轮次的分支会话（全部轮次均为继承历史）直接跳过，避免 `Value::Null` 污染整个实例的 `totalIncomplete`。
                let own_turns: Vec<Value> = c
                    .turns
                    .iter()
                    .filter(|t| !is_inherited_turn(t))
                    .cloned()
                    .collect();
                if own_turns.is_empty() && !c.turns.is_empty() {
                    continue;
                }
                let metrics = projection::compute_session_metrics(
                    &own_turns,
                    &effective_usage,
                    &c.model,
                    now_ms(),
                );
                per_session.insert(c.id.clone(), metrics);
            }
            projection::aggregate_instance_acp_tokens(&per_session)
        };

        if let Some(cached) = self.usage_cache.lock().await.get(&inst_id).cloned()
            && cached.at.elapsed() < USAGE_TTL
        {
            let mut response = cached.response;
            response["usage"]["sessionTokens"] = json!({
                "sessionCount": token_stats["sessions"],
                "totalTokens": token_stats["totalTokens"],
                "inputTokens": token_stats["inputTokens"],
                "outputTokens": token_stats["outputTokens"],
                "cachedInputTokens": token_stats["cachedInputTokens"],
                "reasoningTokens": token_stats["reasoningTokens"],
            });
            response["usage"]["acpSessionTokens"] = token_stats;
            return Ok(response);
        }

        if !allow_probe {
            return Ok(json!({
                "ok": true,
                "backend": "antigravity",
                "instanceId": inst_id,
                "usage": Value::Null,
            }));
        }

        let probe_result = self.probe_catalog(&config, "", false).await;
        let now = now_ms();
        let response = match probe_result {
            Ok((catalog, _)) => {
                let tier = catalog.tier.clone();
                let tier_name = tier
                    .as_ref()
                    .and_then(|t| t["name"].as_str())
                    .unwrap_or("");
                let tier_id = tier.as_ref().and_then(|t| t["id"].as_str()).unwrap_or("");
                let agent_version = catalog.agent_info["version"].as_str().unwrap_or("");
                json!({
                    "ok": true,
                    "backend": "antigravity",
                    "instanceId": inst_id,
                    "instanceLabel": inst_label,
                    "usage": {
                        "source": "antigravity-acp",
                        "observedAtMs": now,
                        "authenticated": true,
                        "authRequired": false,
                        "instanceLabel": inst_label,
                        "tierName": if !tier_name.is_empty() { json!(tier_name) } else { Value::Null },
                        "tierId": if !tier_id.is_empty() { json!(tier_id) } else { Value::Null },
                        "subscriptionTier": tier,
                        "subscriptionType": if !tier_name.is_empty() { json!(tier_name) } else { Value::Null },
                        "subscriptionTierId": if !tier_id.is_empty() { json!(tier_id) } else { Value::Null },
                        "agentVersion": if !agent_version.is_empty() { json!(agent_version) } else { Value::Null },
                        "agentInfo": catalog.agent_info,
                        "sessionTokens": {
                            "sessionCount": token_stats["sessions"],
                            "totalTokens": token_stats["totalTokens"],
                            "inputTokens": token_stats["inputTokens"],
                            "outputTokens": token_stats["outputTokens"],
                            "cachedInputTokens": token_stats["cachedInputTokens"],
                            "reasoningTokens": token_stats["reasoningTokens"],
                        },
                        "acpSessionTokens": token_stats,
                        "quotaPercentSupported": false,
                        "accountEmailSupported": false,
                        "acpLimitationNote": "官方 Antigravity ACP 协议暂未开放 5 小时 / 7 天剩余额度百分比、重置时间与账号邮箱接口，此处仅展示 ACP 官方返回的订阅等级与会话 Token 用量。",
                    }
                })
            }
            Err(failure) => {
                let message = failure.to_string();
                let auth_required = failure
                    .downcast_ref::<ApiError>()
                    .is_some_and(|e| e.code == 401);
                json!({
                    "ok": true,
                    "backend": "antigravity",
                    "instanceId": inst_id,
                    "instanceLabel": inst_label,
                    "usage": {
                        "source": "antigravity-acp",
                        "observedAtMs": now,
                        "authenticated": false,
                        "authRequired": auth_required,
                        "authMessage": message,
                        "instanceLabel": inst_label,
                        "error": message,
                        "sessionTokens": {
                            "sessionCount": token_stats["sessions"],
                            "totalTokens": token_stats["totalTokens"],
                            "inputTokens": token_stats["inputTokens"],
                            "outputTokens": token_stats["outputTokens"],
                            "cachedInputTokens": token_stats["cachedInputTokens"],
                            "reasoningTokens": token_stats["reasoningTokens"],
                        },
                        "acpSessionTokens": token_stats,
                        "quotaPercentSupported": false,
                        "accountEmailSupported": false,
                        "acpLimitationNote": "官方 Antigravity ACP 协议暂未开放 5 小时 / 7 天剩余额度百分比、重置时间与账号邮箱接口。",
                    }
                })
            }
        };
        self.usage_cache.lock().await.insert(
            inst_id,
            CachedUsage {
                at: Instant::now(),
                response: response.clone(),
            },
        );
        Ok(response)
    }

    pub(crate) async fn session_account_usage(
        self: &Arc<Self>,
        id: &str,
        allow_probe: bool,
    ) -> anyhow::Result<Value> {
        let parent = subagents::parse_id(id).map(|(parent, _)| parent);
        let c = self.conversation(parent.as_deref().unwrap_or(id)).await?;
        self.account_usage(c.config, allow_probe).await
    }

    pub(crate) async fn session_metrics(&self, id: &str) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return Ok(Value::Null);
        }
        let c = self.conversation(id).await?;
        let root = self.resolve_gemini_root(&c.config).await;
        self.session_metrics_from_root(c, root).await
    }

    async fn session_metrics_from_root(
        &self, mut c: Conversation, root: Option<PathBuf>,
    ) -> anyhow::Result<Value> {
        // 与其他实例共用 2 秒刷新：执行中只读当前会话追加的统计记录，不同步正文、不取得发送锁。
        // 若刚完成 `/rewind` 且原生转录文件尚未增长超过回退水位，跳过旧尾部统计避免把已回退轮次用量写回。
        let snapshot = if let Some(root) = root {
            let native_id = c.native_id.clone();
            let rewound_len = c.rewound_transcript_len;
            let directory = self.directory.clone();
            tokio::task::spawn_blocking(move || {
                if let Some(min_len) = rewound_len
                    && let Some((_, _, file_len)) =
                        local_store::find_metrics_transcript_file(&root, &native_id)
                    && file_len <= min_len
                {
                    return Ok(None);
                }
                transcript_metrics::read_persisted(&root, &native_id, &directory)
            })
            .await
            .context("AGY Token 采集任务失败")?
            .context("读取或保存 AGY Token 账本失败")?
        } else {
            None
        };
        if let Some(snapshot) = &snapshot {
            if c.turns.is_empty() {
                c.turns = snapshot.turns.clone().into();
            } else {
                sync_turn_usage_from_transcript(&mut c.turns, &snapshot.turns);
            }
        }
        // 历史编辑/新轮次在读取期间改变身份时丢弃旧快照；前端会按当前轮次立即再读。
        let mut usage_broadcast: Option<(Value, Value, String, String)> = None;
        let new_checkpoint = {
            let mut saved = self.saved.lock().await;
            let Some(current) = saved.conversations.get_mut(&c.id).filter(|current|
                !current.deleted && current.native_id == c.native_id && current.edit_history_head == c.edit_history_head)
            else { return Ok(Value::Null); };
            // 空闲或外部进程运行中，若增量尾读发现更新的末步 PLANNER_RESPONSE（且其后无更新的自动压缩），
            // 同步更新单步上下文占用并在显示口径变化时立即广播，避免必须重新点击会话或等下一轮才刷新；
            // Elves 托管执行/压缩期间不回写，防止迟落盘的旧步骤覆盖实时 ACP usage_update。
            if !current.active()
                && !current.compacting()
                && let Some((step, lu)) = snapshot.as_ref().and_then(|s| s.last_context_usage.as_ref())
                && (current.observed_usage_step.is_none_or(|prev| *step > prev) || current.token_usage.is_null())
            {
                let before = current.token_usage.clone();
                let merged = projection::merge_token_usage(&before, lu, &current.model);
                current.observed_usage_step = Some(*step);
                if merged != before {
                    current.token_usage = merged.clone();
                    c.token_usage = merged.clone();
                    usage_broadcast = Some((before, merged, current.model.clone(), current.config.instance_id()));
                }
            }
            // 仅在当前托管轮已经确认所属输入时添加只读展示标记，不碰流式 items、压缩锁或发送队列。
            // 前台正在执行时复用已有增量尾读；最后一次轮询也能补到迟落盘的完成检查点。
            snapshot.as_ref().and_then(|s| current.observe_checkpoints(&s.checkpoints))
        };
        if let Some((before, after, model, inst_id)) = usage_broadcast {
            let configured_window = self.configured_context_window(&inst_id);
            let effective_before = projection::apply_configured_context_window(&before, &model, configured_window);
            let effective_after = projection::apply_configured_context_window(&after, &model, configured_window);
            if projection::context_usage_display_changed(&effective_before, &effective_after) {
                self.publish(json!({
                    "method": "thread/tokenUsage/updated",
                    "params": { "threadId": c.id, "tokenUsage": effective_after },
                }));
            }
        }
        if let Some(updates) = new_checkpoint {
            // 只发布原生已完成的检查点；不推测开始，不解除其他手动压缩锁。旧网页仍可按 resync 恢复。
            let mut params = json!({"threadId":c.id,"reason":"antigravity_checkpoint"});
            if !updates.is_empty() && updates.len() <= 32 { params["transcriptUpdates"] = json!(updates); }
            self.publish(json!({"method":"remote/resync","params":params}));
        }
        let effective_usage = projection::apply_configured_context_window(
            &c.token_usage,
            &c.model,
            self.configured_context_window(&c.config.instance_id()),
        );
        let mut metrics = projection::compute_session_metrics(
            &c.turns,
            &effective_usage,
            &c.model,
            now_ms(),
        );
        if metrics.is_object() {
            let usage = snapshot.as_ref().filter(|s| s.complete)
                .map(|s| reconciled_session_usage(&c.turns, s));
            if let Some((usage, total)) = usage.and_then(|u| transcript_metrics::total(&u).map(|n| (u, n))) {
                // UI-002：累计以完整有效分支为底，仅在同一输入范围有证据时覆盖实时回执；
                // 不再对整会话取 max，回退及日志补正都允许累计下降。
                metrics["totalTokens"] = json!(total);
                metrics.as_object_mut().unwrap().remove("totalIncomplete");
                metrics["sessionTokens"] = json!({
                    "inputTokens":usage["inputTokens"],"outputTokens":usage["outputTokens"],
                    "cachedInputTokens":usage["cachedReadTokens"],"reasoningTokens":usage["thoughtTokens"],
                });
                crate::session_metrics_cost::attach_session(
                    &mut metrics,
                    usage["billingParts"].clone(),
                    usage["billingComplete"] != false,
                );
            } else {
                metrics["totalTokens"] = Value::Null;
                metrics["totalIncomplete"] = json!(true);
                metrics.as_object_mut().unwrap().remove("sessionTokens");
                crate::session_metrics_cost::attach_session(&mut metrics, Value::Null, false);
            }
        }
        Ok(metrics)
    }

    pub(crate) async fn workspace(&self, id: &str) -> anyhow::Result<Value> {
        let parent = subagents::parse_id(id).map(|(p, _)| p);
        let c = self.conversation(parent.as_deref().unwrap_or(id)).await?;
        Ok(json!({
            "ok": true,
            "threadId": id,
            "hostId": "local",
            "backend": "antigravity",
            "instanceId": c.config.instance_id(),
            "cwd": c.cwd,
            "linuxCwd": c.linux_cwd,
            "wslDistribution": if c.config.is_local() { Value::Null } else { json!(c.config.distribution) },
            "wslUser": if c.config.is_local() { Value::Null } else { json!(c.config.user) },
            "projectId": c.project_id,
        }))
    }

    pub(crate) async fn related_threads(&self, id: &str) -> anyhow::Result<Value> {
        self.related_threads_impl(id, None).await
    }

    pub(crate) async fn queue(&self, id: &str) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return Ok(AntigravityQueue::default().snapshot(id, &self.epoch));
        }
        let c = self.conversation(id).await?;
        Ok(c.remote_queue.snapshot(id, &self.epoch))
    }

    pub(crate) async fn queue_edit_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = payload["threadId"].as_str().context("缺少 Antigravity 会话 ID")?;
        let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
        let c = self.conversation(id).await?;
        let mut state = c.remote_queue.snapshot(id, &self.epoch);
        state["editId"] = json!(edit_id);
        state["operationPending"] = json!(false);
        if let Some(edit) = c.remote_queue.edits.get(edit_id) {
            state["messageId"] = json!(edit.original.id);
            state["editState"] = json!(edit.state);
            state["operationFingerprint"] = json!(edit.fingerprint);
            state["canResume"] = json!(edit.state == "editing");
            state["canDismiss"] = json!(edit.state != "editing");
            state["message"] = if edit.state == "editing" {
                edit.original.view(c.remote_queue.paused)
            } else {
                Value::Null
            };
            state["result"] = edit.result.clone();
            return Ok(state);
        }
        state["editState"] = json!("missing");
        state["operationFingerprint"] = Value::Null;
        state["canResume"] = json!(false);
        state["canDismiss"] = json!(true);
        state["message"] = Value::Null;
        state["result"] = Value::Null;
        Ok(state)
    }

    pub(crate) async fn queue_send_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = payload["threadId"].as_str().context("缺少 Antigravity 会话 ID")?;
        let client_id = payload["clientUserMessageId"].as_str().filter(|s| !s.is_empty())
            .ok_or_else(|| error(400, "缺少客户端消息标识"))?;
        let saved = self.saved.read_snapshot();
        let c = saved.conversations.get(id).filter(|c| !c.deleted)
            .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
        // 原生用户项才表示送达；本地轮次、投递中的队列和未知结果都不能解除回执锁。
        let mut rejection = None;
        for turn in c.turns.iter().rev() {
            if let Some(item) = turn["items"].as_array().and_then(|items| items.iter().find(|i|
                i["type"] == "userMessage" && i["clientId"] == client_id && i["remotePendingInput"] != true))
            {
                return Ok(json!({"ok":true,"threadId":id,"clientUserMessageId":client_id,
                    "state":"delivered","confirmed":true,"deliveryState":"accepted","turnId":turn["id"],"messageId":item["id"]}));
            }
            if turn["_rejectedInputId"] == client_id && turn["error"]["source"] == "antigravity" {
                rejection.get_or_insert(&turn["error"]);
            }
        }
        if let Some(native) = rejection {
            return Ok(json!({"ok":true,"threadId":id,"clientUserMessageId":client_id,"confirmed":false,
                "state":"failed","deliveryState":"failed","code":native["statusCode"],"message":native["nativeMessage"]}));
        }
        let queued = c.remote_queue.messages.iter().any(|m| !m.compact && m.id == client_id
            && matches!(m.state.as_str(), "" | "queued" | "paused" | "editing"));
        let mut state = if queued { c.remote_queue.snapshot(id, &self.epoch) } else { json!({"ok":true,"threadId":id}) };
        state["clientUserMessageId"] = json!(client_id);
        state["confirmed"] = json!(queued);
        state["deliveryState"] = json!(if queued { "queued" } else { "unknown" });
        state["state"] = state["deliveryState"].clone();
        if queued { state["messageId"] = json!(client_id); }
        Ok(state)
    }

    /// 定位目标 Antigravity 实例的 `~/.gemini` 本地配置与转录根目录（本机或 WSL UNC）。
    async fn resolve_gemini_root(&self, config: &EnvConfig) -> Option<PathBuf> {
        #[cfg(test)]
        if let Some(root) = self.test_gemini_root.lock().unwrap().clone() {
            return Some(root);
        }
        if config.is_local() {
            return directories::BaseDirs::new().map(|d| d.home_dir().join(".gemini"));
        }
        let envs = super::preferences::detect(&self.directory, false).await;
        if let Some(env) = envs.iter().find(|e| {
            e.error.is_none()
                && e.distribution.eq_ignore_ascii_case(&config.distribution)
                && (config.user.is_empty() || e.user == config.user)
        }) {
            let home = env.antigravity_home();
            if !home.is_empty()
                && let Ok(path) = super::preferences::wsl_path(&config.distribution, &home)
            {
                return Some(path);
            }
        }
        let fallback_home = if config.user == "root" {
            "/root/.gemini".to_owned()
        } else if !config.user.is_empty() {
            format!("/home/{}/.gemini", config.user)
        } else {
            return None;
        };
        super::preferences::wsl_path(&config.distribution, &fallback_home).ok()
    }

    async fn probe_transcript_file_len(&self, c: &Conversation) -> Option<u64> {
        if c.native_id.is_empty() {
            return None;
        }
        let root = self.resolve_gemini_root(&c.config).await?;
        let native_id = c.native_id.clone();
        tokio::task::spawn_blocking(move || {
            local_store::find_metrics_transcript_file(&root, &native_id).map(|(_, _, len)| len)
        })
        .await
        .ok()
        .flatten()
    }

    async fn rewind_last_message_via_tui(
        &self,
        c: &Conversation,
        expected_text: &str,
        pty_ready: tokio::sync::oneshot::Sender<()>,
    ) -> anyhow::Result<rewind_tui::RewindOutcome> {
        #[cfg(test)]
        if let Some(handler) = self.test_rewind_override.lock().unwrap().clone() {
            let _ = pty_ready.send(());
            return handler(c, expected_text);
        }
        rewind_tui::rewind_last_message(
            &c.config,
            &c.id,
            &c.native_id,
            &c.cwd,
            &c.linux_cwd,
            expected_text,
            pty_ready,
        )
        .await
    }

    /// 末条消息执行不可逆 `/rewind` 前强制核对并同步最新本地原生转录（Fail-Closed）：
    /// 转录缺失、超 32 MiB、损坏或不含可回退用户轮次时一律拒绝，避免把外部新增轮次或上一轮误回退。
    async fn sync_local_transcript_strict_for_edit(
        &self,
        id: &str,
        c: &Conversation,
    ) -> anyhow::Result<()> {
        let start_settle_gen = self.current_passive_settle_gen(id);
        let gemini_root = self
            .resolve_gemini_root(&c.config)
            .await
            .ok_or_else(|| error(503, "无法定位该实例的 Antigravity 本地目录，已取消 /rewind 编辑"))?;
        let native_id = c.native_id.clone();
        let probe_root = gemini_root.clone();
        let probe_id = native_id.clone();
        let found = tokio::task::spawn_blocking(move || {
            local_store::find_metrics_transcript_file(&probe_root, &probe_id)
        })
        .await
        .context("本地转录预检任务异常")?;
        if let Some((_, _, file_len)) = found
            && c.rewound_transcript_len
                .is_some_and(|rewound_len| file_len <= rewound_len)
        {
            // 文件尚未增长超过上次 `/rewind` 水位，无外部新追加内容，保留当前托管轮次视图继续校验。
            return Ok(());
        }
        let read_root = gemini_root.clone();
        let read_id = native_id.clone();
        let (read_result, tail_snap) = tokio::task::spawn_blocking(move || {
            let read_result = local_store::read_local_transcript_checked(&read_root, &read_id);
            let tail = local_store::read_local_transcript_tail_snapshot(&read_root, &read_id);
            (read_result, tail)
        })
        .await
        .context("本地转录读取任务异常")?;
        let parsed = match read_result {
            local_store::LocalTranscriptRead::Ok(parsed) => parsed,
            local_store::LocalTranscriptRead::NotFound => {
                return Err(error(
                    503,
                    "未找到该 Antigravity 会话的本地转录记录，无法确认末条消息已落盘，已取消 /rewind 编辑",
                ));
            }
            local_store::LocalTranscriptRead::TooLarge => {
                return Err(error(
                    413,
                    "该 Antigravity 会话的本地转录超过 32 MiB，无法确认末条消息同步状态，已取消 /rewind 编辑",
                ));
            }
            local_store::LocalTranscriptRead::Unreadable => {
                return Err(error(
                    422,
                    "该 Antigravity 会话的本地转录损坏或无法解析，已取消 /rewind 编辑",
                ));
            }
        };
        if parsed.turns.is_empty() {
            return Err(error(
                409,
                "Antigravity 原生转录中尚未记录可回退的用户消息，已取消 /rewind 编辑",
            ));
        }
        let (tail_changed, reverted) = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .filter(|conv| !conv.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            // 编辑前严格同步读盘期间若并发发生被动唤醒激活/收敛或新受管执行，
            // 严禁拿过期读盘覆写刚清零的转录水位并放行不可逆 /rewind，立即返回 409。
            if conv.active()
                || conv.compacting()
                || self.current_passive_settle_gen(id) != start_settle_gen
            {
                return Err(error(
                    409,
                    "Antigravity 会话在核对期间发生了新的原生执行，请取消后重新编辑",
                ));
            }
            if conv.native_id == c.native_id && conv.edit_history_head == c.edit_history_head {
                let outcome = conv.sync_local_turns_with_spawns(
                    parsed.turns,
                    &parsed.checkpoints,
                    &parsed.subagent_spawns,
                    &parsed.rewound_turns,
                );
                if let Some(last) = parsed.checkpoints.last() {
                    conv.observed_checkpoint_step = Some(
                        conv.observed_checkpoint_step
                            .unwrap_or_default()
                            .max(last.signature()),
                    );
                }
                let prev_canonical_watermark = conv.passive_wakeup.effective_canonical_watermark(
                    conv.local_transcript_mtime_ms,
                    conv.local_transcript_len,
                );
                conv.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
                conv.history_loaded = true;
                conv.local_transcript_mtime_ms = parsed.mtime_ms;
                conv.local_transcript_len = parsed.file_len;
                conv.passive_wakeup.record_observed_tail(
                    &tail_snap,
                    prev_canonical_watermark,
                    Some((parsed.mtime_ms, parsed.file_len)),
                );
                if conv.rewound_transcript_len.is_some_and(|rewound_len| {
                    found.map_or(parsed.file_len, |(_, _, len)| len) > rewound_len
                }) {
                    conv.rewound_transcript_len = None;
                }
                if outcome.tail_changed && outcome.latest_external_at_ms > conv.updated_at {
                    conv.updated_at = outcome.latest_external_at_ms;
                }
                let persisted = self.persist_locked(&mut saved, Some(id)).await.is_ok();
                (outcome.tail_changed, persisted && outcome.reverted)
            } else {
                (false, false)
            }
        };
        if reverted {
            // 外部 `/rewind` 让已展示的轮次被移除：先通知前端清掉该会话的缓存与待确认展示，再触发重读。
            self.publish(json!({
                "method": "remote/threadReverted",
                "params": { "threadId": id }
            }));
        }
        if tail_changed {
            self.publish(json!({
                "method": "remote/resync",
                "params": { "threadId": id, "reason": "antigravity_external_turns_synced" }
            }));
        }
        Ok(())
    }

    /// 为外部/本地转录同步而来的带图用户消息安全还原 `.user_uploaded/` 下的图片 data URL；
    /// 任一外部图片无法安全读取时 Fail-Closed 拒绝编辑，防止编辑后静默丢图。
    async fn resolve_external_media_images(
        &self,
        c: &Conversation,
        original: &Value,
    ) -> anyhow::Result<Vec<Value>> {
        let Some(media) = original["_agyExternalMedia"].as_array() else {
            return Ok(Vec::new());
        };
        if media.is_empty() {
            return Ok(Vec::new());
        }
        let gemini_root = self
            .resolve_gemini_root(&c.config)
            .await
            .ok_or_else(|| error(409, "无法访问该外部消息的图片附件，已取消编辑以避免丢失图片"))?;
        let native_id = c.native_id.clone();
        let entries: Vec<(String, String)> = media
            .iter()
            .map(|entry| {
                (
                    entry["mimeType"].as_str().unwrap_or("").to_owned(),
                    entry["fileName"].as_str().unwrap_or("").to_owned(),
                )
            })
            .collect();
        tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<Value>> {
            use base64::Engine;
            const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
            let mut images = Vec::with_capacity(entries.len());
            for (mime, file_name) in entries {
                if !mime.starts_with("image/")
                    || mime.len() <= "image/".len()
                    || file_name.is_empty()
                    || file_name.contains(['/', '\\', '\0'])
                    || matches!(file_name.as_str(), "." | "..")
                {
                    return Err(error(
                        409,
                        "该外部消息包含无法识别或越界的图片附件，已取消编辑以避免丢失图片",
                    ));
                }
                let mut resolved_path = None;
                for dir in ["antigravity-cli", "antigravity", "antigravity-ide"] {
                    let candidate = gemini_root
                        .join(dir)
                        .join("brain")
                        .join(&native_id)
                        .join(".user_uploaded")
                        .join(&file_name);
                    let Ok(meta) = std::fs::symlink_metadata(&candidate) else {
                        continue;
                    };
                    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_IMAGE_BYTES {
                        return Err(error(
                            409,
                            "该外部消息包含受限或过大的图片附件，已取消编辑以避免丢失图片",
                        ));
                    }
                    resolved_path = Some(candidate);
                    break;
                }
                let Some(path) = resolved_path else {
                    return Err(error(
                        409,
                        "该外部消息附带的本地图片已缺失，已取消编辑以避免丢失图片",
                    ));
                };
                let bytes = std::fs::read(&path).map_err(|_| {
                    error(409, "无法读取该外部消息附带的本地图片，已取消编辑以避免丢失图片")
                })?;
                if bytes.len() as u64 > MAX_IMAGE_BYTES {
                    return Err(error(
                        409,
                        "该外部消息包含过大的图片附件，已取消编辑以避免丢失图片",
                    ));
                }
                let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
                images.push(json!({ "dataUrl": format!("data:{mime};base64,{encoded}") }));
            }
            Ok(images)
        })
        .await
        .context("外部图片读取任务异常")?
    }

    /// 优先直接读取本地 Antigravity JSONL 转录文件（毫秒级完成），避免打开历史会话时阻塞在 `agy acp session/load` 冷启动上。
    /// 同一会话并发进入（如切会话同时请求 detail + history）经 singleflight 合并，避免双读 32 MiB 转录与双落盘。
    /// 返回 `true` 表示本次同步实际新增或更新了外部轮次正文。
    async fn sync_local_transcript_if_available(&self, id: &str) -> bool {
        for _ in 0..2 {
            let rx = {
                let mut inflight = self
                    .transcript_sync_inflight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(existing) = inflight.get(id) {
                    Some(existing.clone())
                } else if let Some(service) = self.weak.upgrade() {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    inflight.insert(id.to_owned(), rx.clone());
                    let thread_id = id.to_owned();
                    // 将整个 singleflight 领跑者（含清理守卫与结果广播）下沉到不可取消任务：
                    // 即使只读领跑者收到 rpcCancel，后台仍会完整跑完落盘、广播与旧 ACP 释放后再唤醒写路径 follower。
                    tokio::spawn(async move {
                        let guard = TranscriptSyncInflightGuard {
                            service: service.clone(),
                            key: Some(thread_id.clone()),
                        };
                        let result = service
                            .run_sync_local_transcript_if_available(&thread_id)
                            .await;
                        // 先摘除 inflight 条目再广播结果，确保新进入者不会复用已完成旧结果。
                        drop(guard);
                        let _ = tx.send(Some(result));
                    });
                    Some(rx)
                } else {
                    None
                }
            };
            let Some(mut rx) = rx else {
                return self.run_sync_local_transcript_if_available(id).await;
            };
            loop {
                if let Some(done) = *rx.borrow() {
                    return done;
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
        self.run_sync_local_transcript_if_available(id).await
    }

    async fn run_sync_local_transcript_if_available(&self, id: &str) -> bool {
        let Ok(c) = self.conversation(id).await else {
            return false;
        };
        if c.active() || !local_store::valid_native_id(&c.native_id) {
            return false;
        }
        let Some(gemini_root) = self.resolve_gemini_root(&c.config).await else {
            return false;
        };
        self.sync_local_transcript_from_root(id, c, gemini_root).await
    }

    /// 空闲会话发起新轮次或手动压缩前先同步本地转录，防止外部命令行续聊产生的新轮次被夹在中间漏同步；
    /// 若确有外部新轮次补入，立即通知前端刷新正文与侧栏时间。
    async fn sync_local_transcript_before_write(&self, id: &str) {
        if self.sync_local_transcript_if_available(id).await {
            self.publish(json!({
                "method": "remote/resync",
                "params": { "threadId": id, "reason": "antigravity_external_turns_synced" }
            }));
        }
    }

    async fn sync_local_transcript_from_root(
        &self,
        id: &str,
        c: Conversation,
        gemini_root: PathBuf,
    ) -> bool {
        let start_settle_gen = self.current_passive_settle_gen(id);
        let native_id = c.native_id.clone();
        let probe_root = gemini_root.clone();
        let probe_id = native_id.clone();
        let found = tokio::task::spawn_blocking(move || {
            let local = local_store::find_local_transcript_file(&probe_root, &probe_id);
            let metrics_len = local_store::find_metrics_transcript_file(&probe_root, &probe_id)
                .map(|(_, _, len)| len);
            let confirmed_absent = local.is_none()
                && metrics_len.is_none()
                && local_store::confirm_transcript_absent(&probe_root, &probe_id);
            (local, metrics_len, confirmed_absent)
        })
        .await
        .ok();
        let Some((local, metrics_len, confirmed_absent)) = found else {
            return false;
        };
        let Some((_path, mtime_ms, file_len)) = local else {
            if let Some(large_len) = metrics_len {
                // 转录超过 32 MiB 跳过全量重读，但仍走 O(1) 有界尾读统一驱动 `record_observed_tail`
                // 并在越过 `/rewind` 水位后清除 `rewound_transcript_len`，杜绝大文件永久卡脏或失效。
                if c.rewound_transcript_len
                    .is_some_and(|rewound_len| large_len <= rewound_len)
                {
                    return false;
                }
                let need_tail = c.passive_wakeup.last_known_tail.is_none()
                    && !c.active()
                    && !c.compacting();
                let need_clear_rewind = c
                    .rewound_transcript_len
                    .is_some_and(|rewound_len| large_len > rewound_len)
                    && !c.active()
                    && !c.compacting();
                if need_tail || need_clear_rewind {
                    let tail_snap = if need_tail {
                        Some(
                            tokio::task::spawn_blocking(move || {
                                local_store::read_local_transcript_tail_snapshot(
                                    &gemini_root,
                                    &native_id,
                                )
                            })
                            .await
                            .unwrap_or_else(|_| local_store::TranscriptTailSnapshot::unknown()),
                        )
                    } else {
                        None
                    };
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id).filter(|conv| {
                        !conv.deleted
                            && !conv.active()
                            && !conv.compacting()
                            && conv.native_id == c.native_id
                            && conv.edit_history_head == c.edit_history_head
                            && conv.rewound_transcript_len == c.rewound_transcript_len
                            && self.current_passive_settle_gen(id) == start_settle_gen
                    }) {
                        if let Some(snap) = tail_snap
                            && conv.passive_wakeup.last_known_tail.is_none()
                        {
                            let prev_canonical =
                                conv.passive_wakeup.effective_canonical_watermark(
                                    conv.local_transcript_mtime_ms,
                                    conv.local_transcript_len,
                                );
                            conv.passive_wakeup
                                .record_observed_tail(&snap, prev_canonical, None);
                        }
                        if conv
                            .rewound_transcript_len
                            .is_some_and(|rewound_len| large_len > rewound_len)
                        {
                            conv.rewound_transcript_len = None;
                            let _ = self.persist_locked(&mut saved, Some(id)).await;
                        }
                    }
                }
            } else if confirmed_absent {
                // 仅在严格核实 `gemini_root` 可达、非符号链接且确无转录文件时置位，
                // 杜绝 WSL 停机/9P 瞬时不可达将已有历史会话误判为无转录并放行旧 DONE。
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(id).filter(|conv| {
                    !conv.deleted
                        && !conv.active()
                        && !conv.compacting()
                        && conv.native_id == c.native_id
                        && conv.edit_history_head == c.edit_history_head
                        && conv.rewound_transcript_len == c.rewound_transcript_len
                        && conv.local_transcript_mtime_ms == 0
                        && conv.local_transcript_len == 0
                        && conv.passive_wakeup.last_known_tail.is_none()
                        && conv.passive_wakeup.pre_dirty_baseline.is_none()
                        && conv.passive_wakeup.last_canonical_watermark.is_none()
                        && self.current_passive_settle_gen(id) == start_settle_gen
                }) {
                    conv.passive_wakeup.confirmed_no_transcript_on_disk = true;
                }
            }
            return false;
        };
        let canonical_len = metrics_len.unwrap_or(file_len);
        if c.rewound_transcript_len
            .is_some_and(|rewound_len| canonical_len <= rewound_len)
        {
            return false;
        }
        let needs_read = c.local_projection_version != TRANSCRIPT_PROJECTION_VERSION
            || !c.history_loaded
            || c.turns.is_empty()
            || mtime_ms != c.local_transcript_mtime_ms
            || file_len != c.local_transcript_len;
        if !needs_read {
            // 内存缺少 `last_known_tail`（服务重启后，或脏态等待清脏自愈，例如 `editMessage` 预同步推进水位后 409、
            // 或 `transcript_full.jsonl` 先落盘而 `transcript.jsonl` 随后补全）时执行 O(1) 有界尾读，
            // 同时若 `canonical_len` 已严格越过 `/rewind` 水位则一并清零 `rewound_transcript_len`，
            // 并校验 `passive_settle_gen` 防并发被动唤醒 TOCTOU。
            let need_tail =
                c.passive_wakeup.last_known_tail.is_none() && !c.active() && !c.compacting();
            let need_clear_rewind = c
                .rewound_transcript_len
                .is_some_and(|rewound_len| canonical_len > rewound_len)
                && !c.active()
                && !c.compacting();
            if need_tail || need_clear_rewind {
                let tail_snap = if need_tail {
                    Some(
                        tokio::task::spawn_blocking(move || {
                            local_store::read_local_transcript_tail_snapshot(
                                &gemini_root,
                                &native_id,
                            )
                        })
                        .await
                        .unwrap_or_else(|_| local_store::TranscriptTailSnapshot::unknown()),
                    )
                } else {
                    None
                };
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(id).filter(|conv| {
                    !conv.deleted
                        && !conv.active()
                        && !conv.compacting()
                        && conv.native_id == c.native_id
                        && conv.edit_history_head == c.edit_history_head
                        && conv.rewound_transcript_len == c.rewound_transcript_len
                        && conv.local_transcript_mtime_ms == c.local_transcript_mtime_ms
                        && conv.local_transcript_len == c.local_transcript_len
                        && self.current_passive_settle_gen(id) == start_settle_gen
                }) {
                    conv.passive_wakeup.confirmed_no_transcript_on_disk = false;
                    if let Some(tail_snap) = tail_snap
                        && conv.passive_wakeup.last_known_tail.is_none()
                    {
                        if conv.passive_wakeup.dirty_since_sync {
                            conv.passive_wakeup
                                .record_observed_tail(&tail_snap, None, None);
                        } else if conv.passive_wakeup.can_capture_idle_tail(&tail_snap) {
                            conv.passive_wakeup.last_known_tail = Some(tail_snap.cursor());
                            conv.passive_wakeup.dirty_since_sync = false;
                            conv.passive_wakeup.pre_dirty_baseline = None;
                            conv.passive_wakeup.allow_unbaselined_idle_capture = false;
                            conv.passive_wakeup.dirty_authorization_consumed = false;
                            conv.passive_wakeup.last_canonical_watermark = None;
                        }
                    }
                    if conv
                        .rewound_transcript_len
                        .is_some_and(|rewound_len| canonical_len > rewound_len)
                    {
                        conv.rewound_transcript_len = None;
                        let _ = self.persist_locked(&mut saved, Some(id)).await;
                    }
                }
            }
            return false;
        }
        // 读盘前捕获当前空闲旧 ACP runtime 指针：只有磁盘确有外部新增且 persist_locked 成功时，
        // 才在同一 saved 锁内按 Arc::ptr_eq 精准摘除该旧连接，绝不误杀写路径刚通过 ensure_runtime 建好的新连接。
        let captured_stale_runtime = self.runtimes.lock().await.get(id).cloned();
        let (parsed, tail_snap) = tokio::task::spawn_blocking(move || {
            let parsed = local_store::read_local_transcript(&gemini_root, &native_id);
            let tail = local_store::read_local_transcript_tail_snapshot(&gemini_root, &native_id);
            (parsed, tail)
        })
        .await
        .ok()
        .unwrap_or((None, local_store::TranscriptTailSnapshot::unknown()));
        let Some(parsed) = parsed else {
            return false;
        };
        // 只读切会话路径可能被 Read-Over-WS 的 rpcCancel 随时中止：
        // 将“持 saved 写锁更新 + persist_locked 落盘 + published 发布/回滚 + 用量广播 + 过期 ACP runtime 释放”
        // 放入同一独立不可取消任务，避免落盘推进水位后被取消导致旧 ACP 永久残留或广播丢失。
        let Some(service) = self.weak.upgrade() else {
            return false;
        };
        let thread_id_owned = id.to_owned();
        tokio::spawn(async move {
            let (tail_changed, stale_runtime, usage_broadcast) = {
                let mut saved = service.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(&thread_id_owned)
                    && !conv.deleted
                    && !conv.active()
                    && conv.native_id == c.native_id
                    && conv.edit_history_head == c.edit_history_head
                    && conv.local_projection_version == c.local_projection_version
                    && conv.local_transcript_mtime_ms == c.local_transcript_mtime_ms
                    && conv.local_transcript_len == c.local_transcript_len
                    && service.current_passive_settle_gen(&thread_id_owned) == start_settle_gen
                {
                    let outcome = conv.sync_local_turns_with_spawns(
                        parsed.turns,
                        &parsed.checkpoints,
                        &parsed.subagent_spawns,
                        &parsed.rewound_turns,
                    );
                    if let Some(last) = parsed.checkpoints.last() {
                        conv.observed_checkpoint_step = Some(
                            conv.observed_checkpoint_step
                                .unwrap_or_default()
                                .max(last.signature()),
                        );
                    }
                    let prev_canonical_watermark = conv.passive_wakeup.effective_canonical_watermark(
                        conv.local_transcript_mtime_ms,
                        conv.local_transcript_len,
                    );
                    conv.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
                    conv.history_loaded = true;
                    conv.local_transcript_mtime_ms = parsed.mtime_ms;
                    conv.local_transcript_len = parsed.file_len;
                    conv.passive_wakeup.record_observed_tail(
                        &tail_snap,
                        prev_canonical_watermark,
                        Some((parsed.mtime_ms, parsed.file_len)),
                    );
                    if conv.rewound_transcript_len.is_some_and(|rewound_len| {
                        metrics_len.unwrap_or(parsed.file_len) > rewound_len
                    }) {
                        conv.rewound_transcript_len = None;
                    }
                    if outcome.tail_changed && outcome.latest_external_at_ms > conv.updated_at {
                        conv.updated_at = outcome.latest_external_at_ms;
                    }
                    if conv.model.is_empty() && !parsed.model.is_empty() {
                        conv.model = parsed.model;
                    }
                    if conv.effort.is_empty() && !parsed.effort.is_empty() {
                        conv.effort = parsed.effort;
                    }
                    let mut usage_ev = None;
                    if !parsed.token_usage.is_null() {
                        let before = conv.token_usage.clone();
                        let merged = projection::merge_token_usage(
                            &before,
                            &parsed.token_usage,
                            &conv.model,
                        );
                        if merged != before {
                            conv.token_usage = merged.clone();
                            usage_ev = Some((before, merged, conv.model.clone(), conv.config.instance_id()));
                        }
                    }
                    let release_idle = outcome.tail_changed && !conv.active() && !conv.compacting();
                    if service
                        .persist_locked(&mut saved, Some(&thread_id_owned))
                        .await
                        .is_ok()
                    {
                        // 落盘成功后仍在同一 saved 锁内按 ptr_eq 摘除同步前捕获的旧空闲连接（锁序严格为 saved -> runtimes），
                        // 消除锁外 TOCTOU；若 persist_locked 失败回滚，则绝不广播已回滚用量也不摘除连接。
                        let stale = if release_idle
                            && let Some(old_rt) = captured_stale_runtime
                        {
                            let mut runtimes = service.runtimes.lock().await;
                            if runtimes
                                .get(&thread_id_owned)
                                .is_some_and(|cur| Arc::ptr_eq(cur, &old_rt))
                            {
                                runtimes.remove(&thread_id_owned)
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        if outcome.reverted {
                            // 外部 `/rewind` 让已展示的轮次被移除：落盘成功后先通知前端清缓存，再由调用方广播重读。
                            service.publish(json!({
                                "method": "remote/threadReverted",
                                "params": { "threadId": thread_id_owned }
                            }));
                        }
                        (outcome.tail_changed, stale, usage_ev)
                    } else {
                        (false, None, None)
                    }
                } else {
                    (false, None, None)
                }
            };
            if let Some((before, after, model, inst_id)) = usage_broadcast {
                let configured_window = service.configured_context_window(&inst_id);
                let effective_before = projection::apply_configured_context_window(&before, &model, configured_window);
                let effective_after = projection::apply_configured_context_window(&after, &model, configured_window);
                if projection::context_usage_display_changed(&effective_before, &effective_after) {
                    service.publish(json!({
                        "method": "thread/tokenUsage/updated",
                        "params": { "threadId": thread_id_owned, "tokenUsage": effective_after },
                    }));
                }
            }
            if let Some(rt) = stale_runtime {
                // 外部 CLI 已推进磁盘轨迹时释放空闲中的旧 ACP 连接，避免下一次在 Elves 续聊复用过期内存上下文。
                let _ = rt.client.session_close(&rt.native_session_id).await;
                rt.client.close().await;
            }
            tail_changed
        })
        .await
        .unwrap_or(false)
    }

    /// 本地无可用转录时，在后台异步触发一次 ACP `session/load` 补齐历史与元数据，绝不阻塞 `detail`/`history` 响应。
    async fn spawn_background_acp_sync(self: &Arc<Self>, id: &str) {
        {
            let mut syncing = self.syncing_discovered.lock().await;
            if !syncing.insert(id.to_owned()) {
                return;
            }
        }
        let service = self.clone();
        let tid = id.to_owned();
        tokio::spawn(async move {
            let changed = service.sync_discovered_if_needed(&tid).await.unwrap_or(false);
            service.syncing_discovered.lock().await.remove(&tid);
            if changed {
                service.publish(json!({
                    "method": "remote/resync",
                    "params": { "threadId": tid, "reason": "antigravity_discovered_synced" }
                }));
            }
        });
    }

    /// 三态核对指定 `(config, native_id)` 是否正被外部进程或其他本地会话连接占用。
    /// - 仅当 `exempt_thread_id` 当前持有的活跃 ACP 连接的 `native_session_id` 与目标 `native_id` 精确匹配时才视为本连接豁免；
    /// - 若同实例下其他会话已持有指向 `native_id` 的活跃 ACP 连接，直接判定 `Occupied`；
    /// - 本地目录不可解析或 WSL 占用探测超时/失败时返回 `Unknown`（维护写路径按 Fail-Closed 拒绝）。
    async fn external_occupancy_for(
        &self,
        exempt_thread_id: Option<&str>,
        config: &EnvConfig,
        native_id: &str,
    ) -> ExternalOccupancy {
        if !local_store::valid_native_id(native_id) {
            return ExternalOccupancy::Free;
        }
        {
            let saved = self.saved.read_snapshot();
            let runtimes = self.runtimes.lock().await;
            if let Some(tid) = exempt_thread_id
                && runtimes
                    .get(tid)
                    .is_some_and(|rt| rt.client.is_live() && rt.native_session_id == native_id)
            {
                return ExternalOccupancy::Free;
            }
            let inst_id = config.instance_id();
            let held_by_other = runtimes.iter().any(|(tid, rt)| {
                Some(tid.as_str()) != exempt_thread_id
                    && rt.client.is_live()
                    && rt.native_session_id == native_id
                    && saved
                        .conversations
                        .get(tid)
                        .is_some_and(|conv| conv.config.instance_id() == inst_id)
            });
            if held_by_other {
                return ExternalOccupancy::Occupied;
            }
        }
        if config.is_local() {
            let Some(gemini_root) = self.resolve_gemini_root(config).await else {
                return ExternalOccupancy::Unknown;
            };
            let target = native_id.to_owned();
            match tokio::task::spawn_blocking(move || {
                local_store::is_local_session_occupied(&gemini_root, &target)
            })
            .await
            {
                Ok(true) => ExternalOccupancy::Occupied,
                Ok(false) => ExternalOccupancy::Free,
                Err(_) => ExternalOccupancy::Unknown,
            }
        } else {
            match local_store::wsl_session_occupancy(
                &config.distribution,
                &config.user,
                &[native_id.to_owned()],
            )
            .await
            {
                Some(states) => match states.get(native_id).copied() {
                    Some(true) => ExternalOccupancy::Occupied,
                    Some(false) => ExternalOccupancy::Free,
                    None => ExternalOccupancy::Unknown,
                },
                None => ExternalOccupancy::Unknown,
            }
        }
    }

    /// 只读检查指定 Antigravity 会话是否正被其他应用（Antigravity App / IDE / 终端 `agy` CLI / 其他 ACP 进程）占用。
    /// 本服务自己持有的同 `native_id` 活跃 ACP 连接不算外部占用。
    async fn is_externally_occupied(&self, c: &Conversation) -> bool {
        matches!(
            self.external_occupancy_for(Some(&c.id), &c.config, &c.native_id)
                .await,
            ExternalOccupancy::Occupied
        )
    }

    /// 供只读展示路径（detail/history）使用的占用检测：WSL 下对确定的 Free/Occupied 结果做 2 秒短 TTL 缓存
    /// 与并发 singleflight 合并，避免一次切换会话同时拉起多个 `wsl.exe python3` 扫描 `/proc/*/fd`；
    /// 写路径（`ensure_not_externally_occupied`）继续实时核对，不走缓存。
    async fn is_externally_occupied_for_read(&self, c: &Conversation) -> bool {
        if c.config.is_local() || !local_store::valid_native_id(&c.native_id) {
            return self.is_externally_occupied(c).await;
        }
        let key = (c.config.instance_id(), c.native_id.clone());
        for _ in 0..2 {
            if let Some((at, occupied)) = self
                .read_occupancy_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&key)
                .copied()
                && at.elapsed() < READ_OCCUPANCY_CACHE_TTL
            {
                return occupied;
            }
            let mut follower: Option<tokio::sync::watch::Receiver<Option<bool>>> = None;
            let tx = {
                let mut inflight = self
                    .read_occupancy_inflight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(existing) = inflight.get(&key) {
                    follower = Some(existing.clone());
                    None
                } else {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    inflight.insert(key.clone(), rx);
                    Some(tx)
                }
            };
            if let Some(mut rx) = follower {
                loop {
                    if let Some(occupied) = *rx.borrow() {
                        return occupied;
                    }
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
                continue;
            }
            let _guard = InflightMapGuard {
                map: &self.read_occupancy_inflight,
                key: Some(key.clone()),
            };
            let state = self
                .external_occupancy_for(Some(&c.id), &c.config, &c.native_id)
                .await;
            let occupied = matches!(state, ExternalOccupancy::Occupied);
            if matches!(state, ExternalOccupancy::Free | ExternalOccupancy::Occupied) {
                let mut cache = self
                    .read_occupancy_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if cache.len() >= 128 && !cache.contains_key(&key) {
                    cache.retain(|_, (at, _)| at.elapsed() < READ_OCCUPANCY_CACHE_TTL);
                    if cache.len() >= 128 {
                        cache.clear();
                    }
                }
                cache.insert(key, (Instant::now(), occupied));
            }
            if let Some(tx) = tx {
                let _ = tx.send(Some(occupied));
            }
            return occupied;
        }
        self.is_externally_occupied(c).await
    }

    /// 写操作或启动 ACP 前的强制占用保护：只要检测到外部 Antigravity App / CLI 占用，立即拒绝写入。
    async fn ensure_not_externally_occupied(&self, c: &Conversation) -> anyhow::Result<()> {
        if self.is_externally_occupied(c).await {
            return Err(error(
                409,
                "此 Antigravity 会话已在另一个应用（Antigravity App 或 agy CLI）中打开，请先在那边关闭会话后再继续。",
            ));
        }
        Ok(())
    }

    /// 检测已有原生会话实际归属的 Antigravity 数据目录（`antigravity` / `antigravity-cli` / `antigravity-ide`），
    /// 供 `agy acp --app-data-dir` 定位轨迹库，避免桌面 App 会话续聊时触发 `trajectory not found`。
    async fn resolve_session_app_data_dir(root: Option<PathBuf>, native_id: &str) -> Option<&'static str> {
        if !local_store::valid_native_id(native_id) {
            return None;
        }
        let gemini_root = root?;
        let native_id = native_id.to_owned();
        tokio::task::spawn_blocking(move || {
            local_store::detect_session_app_data_dir(&gemini_root, &native_id)
        })
        .await
        .ok()
        .flatten()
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
        let (client, mut channels) =
            AcpClient::spawn(&c.config, &c.cwd, &c.linux_cwd, app_data_dir, false, None).await?;
        let mut updates = Vec::new();
        let outcome = async {
            let _init = client.initialize().await?;
            let _auth = client.authenticate("oauth-personal").await?;
            let loaded = client.session_load(&c.native_id, &effective_cwd).await?;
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
        let occupied = self.is_externally_occupied_for_read(&c).await;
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
        let mut thread = c.view_with_capabilities(
            has_waiting,
            &self.epoch,
            self.configured_context_window(&c.config.instance_id()),
            catalog_goal_support,
            catalog_fork_support,
        );
        apply_waiting_requests(&mut thread, req_list);
        thread["requestsKnown"] = json!(true);
        thread["requestsEpoch"] = json!(self.epoch);
        thread["requestsRevision"] = json!(self.request_revision.load(Ordering::Acquire));
        // 提供与 history_authorized 展示出口完全对齐的轻量校验指纹（包含 _agyCheckpoints 与子智能体卡片终态核对），
        // 供前端热切会话静默核对是否需要补拉 /api/read/history。
        // 涉及子智能体时增加 800ms 超时护栏：冷扫描慢（如 WSL /proc 探活）时直接回退 null 指纹，
        // 避免 /api/read/thread 慢请求拖垮切会话首屏。
        let allow_edit = !has_waiting && !occupied;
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
        let occupied = self.is_externally_occupied_for_read(&c).await;
        if c.discovered && !c.history_loaded && !occupied {
            self.spawn_background_acp_sync(id).await;
        }
        let has_waiting = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|m| !m.is_empty());
        let allow_edit = !has_waiting && !occupied;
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
        Ok(json!({
            "ok": true,
            "threadId": id,
            "data": turns,
            "turnIds": c.turns.iter().map(|turn| &turn["id"]).collect::<Vec<_>>(),
            "nextCursor": if start == 0 { Value::Null } else { json!(start.to_string()) },
            "transcriptEvents": [],
            "backend": "antigravity",
            "nativeCheckpointTimeline": c.local_projection_version > 0,
        }))
    }

    /// 为自动命名服务提供 Antigravity 会话的当前标题与首条/近期对话文本，不启动 ACP 进程。
    pub(crate) async fn naming_context(&self, id: &str, initial: bool) -> anyhow::Result<Value> {
        anyhow::ensure!(!Self::is_subagent_id(id), "子智能体会话不参与自动命名");
        let c = self.conversation(id).await?;
        let first = super::conversation_naming::first_user_message(&c.turns);
        let fallback = first
            .as_deref()
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(36)
            .collect::<String>();
        let eligible = c.title.is_empty()
            || c.title == "Antigravity 会话"
            || c.title == "新会话"
            || (!fallback.is_empty() && c.title == fallback);
        let refresh = (!initial).then(|| {
            super::conversation_naming::refresh_context(
                &c.turns[c.turns.len().saturating_sub(8)..],
            )
        });
        Ok(json!({
            "title": c.title,
            "expectedName": c.title,
            "eligible": eligible,
            "titleSource": if eligible { "preview" } else if first.is_none() { "unknown" } else { "external" },
            "firstUserMessage": if initial { first } else { None },
            "messages": refresh.as_ref().map(|ctx| ctx.turns.clone()).unwrap_or_default(),
            "contextStats": refresh.as_ref().map(|ctx| ctx.stats_json()),
        }))
    }

    /// 已完成进程启动、`initialize` 与 `authenticate` 握手但尚未绑定具体会话（未触碰任何 `.db` 或 `presence/*.lock`）
    /// 的预热 ACP 连接，供 `/rewind` 期间并行预热并在回退完成后直接执行 `session/resume` 或 `session/new`。
    async fn prewarm_acp_client(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
    ) -> anyhow::Result<PrewarmedAcpClient> {
        let effective_cwd = c.effective_cwd().to_owned();
        let (gemini_root, app_data_dir, account, dangerously_skip_permissions, auto_compact_override) = {
            let _stage = crate::send_timing::stage("agyResolveEnvMs");
            let gemini_root = self.resolve_gemini_root(&c.config).await;
            let app_data_dir = if create_new || c.native_id.is_empty() {
                None
            } else {
                Self::resolve_session_app_data_dir(gemini_root.clone(), &c.native_id).await
            };
            // /usage 使用默认 CLI 数据目录；桌面或 IDE 专用目录的登录结果不能给 CLI 额度标注账号或等级。
            let account = if matches!(app_data_dir, None | Some("antigravity-cli")) {
                Some(self.quota_identity(&c.config).await)
            } else {
                None
            };
            let dangerously_skip_permissions =
                c.permission_mode.as_deref() == Some("bypassPermissions");
            let auto_compact_override = super::instance_settings::antigravity_auto_compact_override(
                &self.directory,
                &c.config.instance_id(),
            )?;
            (
                gemini_root,
                app_data_dir,
                account,
                dangerously_skip_permissions,
                auto_compact_override,
            )
        };
        let (client, channels) = {
            let _stage = crate::send_timing::stage("agyAcpSpawnMs");
            AcpClient::spawn(
                &c.config,
                &c.cwd,
                &c.linux_cwd,
                app_data_dir,
                dangerously_skip_permissions,
                auto_compact_override.as_deref(),
            )
            .await?
        };
        let handshake = async {
            let init = {
                let _stage = crate::send_timing::stage("agyAcpInitializeMs");
                client.initialize().await?
            };
            let auth = {
                let _stage = crate::send_timing::stage("agyAcpAuthenticateMs");
                client.authenticate("oauth-personal").await?
            };
            Ok::<_, anyhow::Error>((init, auth))
        }
        .await;
        match handshake {
            Ok((init, auth)) => {
                let supports_fork = projection::supports_session_fork(&init);
                self.record_fork_support(
                    &c.config.instance_id(),
                    (!c.id.starts_with("antigravity-pending-")).then_some(c.id.as_str()),
                    supports_fork,
                )
                .await;
                Ok(PrewarmedAcpClient {
                    client,
                    channels,
                    init,
                    auth,
                    gemini_root,
                    app_data_dir,
                    account,
                    dangerously_skip_permissions,
                    effective_cwd,
                })
            }
            Err(err) => {
                if let Some(account) = &account
                    && acp::needs_login(&err)
                {
                    self.update_quota_identity(&c.config, Some((&account.scope, None, None, true)))
                        .await;
                }
                client.close().await;
                Err(err)
            }
        }
    }

    /// 在已完成 `initialize` + `authenticate` 的预热 ACP 连接上绑定会话（`session/new` / `session/resume` / `session/load`）。
    async fn finish_start_runtime(
        self: &Arc<Self>,
        prewarmed: PrewarmedAcpClient,
        c: &Conversation,
        create_new: bool,
    ) -> anyhow::Result<(
        Arc<ActiveRuntime>,
        Value,
        AcpChannels,
        Option<(Vec<Value>, bool)>,
    )> {
        let PrewarmedAcpClient {
            client,
            mut channels,
            init,
            auth,
            gemini_root,
            app_data_dir,
            account,
            dangerously_skip_permissions,
            effective_cwd,
        } = prewarmed;
        let setup_res = async {
            let setup = if create_new || c.native_id.is_empty() {
                let _stage = crate::send_timing::stage("agyAcpSessionNewMs");
                client.session_new(&effective_cwd).await?
            } else {
                let resume_res = {
                    let _stage = crate::send_timing::stage("agyAcpSessionResumeMs");
                    client.session_resume(&c.native_id, &effective_cwd).await
                };
                match resume_res {
                    Ok(res) => res,
                    // agy 1.5.20/1.5.23 对未知 sessionId 及跨应用会话统一返回标准 -32002（404），
                    // 登录态失效返回 -32000（401），均无需再发一次注定失败的 session/load。
                    Err(err) if acp::is_session_not_found(&err) || acp::needs_login(&err) => {
                        return Err(err);
                    }
                    Err(_) => {
                        let _stage = crate::send_timing::stage("agyAcpSessionLoadMs");
                        client.session_load(&c.native_id, &effective_cwd).await?
                    }
                }
            };
            let tier =
                projection::extract_tier(&auth).or_else(|| projection::extract_tier(&setup));
            Ok::<_, anyhow::Error>((setup, tier))
        }
        .await;
        let setup = match setup_res {
            Ok((setup, tier)) => {
                if let Some(account) = &account {
                    let _stage = crate::send_timing::stage("agyQuotaRememberMs");
                    self.remember_quota_login(&c.config, &account.scope, &client, tier.as_ref())
                        .await;
                }
                setup
            }
            Err(err) => {
                if let Some(account) = &account
                    && acp::needs_login(&err)
                {
                    self.update_quota_identity(&c.config, Some((&account.scope, None, None, true)))
                        .await;
                }
                client.close().await;
                return Err(err);
            }
        };
        // load/resume 返回前的历史回放属于恢复过程，不能被下一次发送误认成接收证据；
        // 但握手期随 session/new/load/resume 到达的 available_commands_update 属于最新能力宣告，必须截留保存。
        let mut initial_commands: Option<(Vec<Value>, bool)> = None;
        while let Ok(frame) = channels.updates.try_recv() {
            if frame["method"] == "session/update" {
                let update = &frame["params"]["update"];
                if update["sessionUpdate"] == "available_commands_update"
                    && let Some(list) = update["availableCommands"].as_array()
                {
                    initial_commands = Some((
                        projection::normalize_available_commands(list),
                        projection::has_native_goal_command(list),
                    ));
                }
            }
        }

        let native_session_id = setup["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| c.native_id.clone());
        let supports_image = init["agentCapabilities"]["promptCapabilities"]["image"] == true;
        let supports_steering = projection::supports_prompt_steering(&init);
        let has_own_turns = c.turns.iter().any(|t| !is_inherited_turn(t));
        let receipt_source = gemini_root.and_then(|root| {
            input_receipt::Source::new(
                root,
                app_data_dir.unwrap_or("antigravity-cli"),
                &native_session_id,
                create_new || c.native_id.is_empty() || (!has_own_turns && c.local_transcript_len == 0),
            )
        });
        let runtime = Arc::new(ActiveRuntime {
            client: client.clone(),
            native_session_id,
            receipt_source,
            initialize_result: init,
            supports_image,
            supports_steering,
            dangerously_skip_permissions,
        });
        Ok((runtime, setup, channels, initial_commands))
    }

    /// 启动新的 `agy acp` 进程并完成初始化与建/恢会话，返回尚未挂载监听泵的通道，
    /// 供新建会话在写入正式会话 ID 后再绑定 `spawn_runtime_pumps`，避免事件误投到临时 ID。
    async fn start_runtime(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
    ) -> anyhow::Result<(
        Arc<ActiveRuntime>,
        Value,
        AcpChannels,
        Option<(Vec<Value>, bool)>,
    )> {
        let prewarmed = self.prewarm_acp_client(c, create_new).await?;
        self.finish_start_runtime(prewarmed, c, create_new).await
    }

    /// 确保目标会话已有活跃的 `agy acp` 进程，并绑定更新和审批监听任务。
    async fn ensure_runtime(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
    ) -> anyhow::Result<(Arc<ActiveRuntime>, Value)> {
        self.ensure_runtime_with_prewarm(c, create_new, None).await
    }

    async fn ensure_runtime_with_prewarm(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
        mut prewarmed: Option<PrewarmedAcpClient>,
    ) -> anyhow::Result<(Arc<ActiveRuntime>, Value)> {
        let _ensure_stage = crate::send_timing::stage("agyEnsureRuntimeMs");
        if let Err(err) = self.deletions.barrier(&c.config.instance_id(), &c.native_id) {
            if let Some(p) = prewarmed.take() {
                p.client.close().await;
            }
            return Err(err);
        }
        let want_skip = c.permission_mode.as_deref() == Some("bypassPermissions");
        // 克隆后立即释放表锁；后续切换启动参数会移除旧连接，不能在同一分支重复持锁。
        let existing = self.runtimes.lock().await.get(&c.id).cloned();
        if !create_new
            && let Some(existing) = existing
            && existing.client.is_live()
        {
            if existing.dangerously_skip_permissions == want_skip || c.active() {
                if let Some(p) = prewarmed.take() {
                    p.client.close().await;
                }
                crate::send_timing::set_cold_start(false);
                return Ok((existing, Value::Null));
            }
            // 切入或切出“无限制模式”需调整官方 `--dangerously-skip-permissions` 启动参数：
            // 在 saved 写锁内按 `saved -> requests / runtimes` 锁序核对 !active() 且无待处理审批/表单后再原子摘除旧连接。
            let old_rt = {
                let saved = self.saved.lock().await;
                let live_active = saved
                    .conversations
                    .get(&c.id)
                    .is_some_and(Conversation::active);
                let has_requests = self
                    .requests
                    .lock()
                    .await
                    .get(&c.id)
                    .is_some_and(|map| !map.is_empty());
                if live_active || has_requests {
                    drop(saved);
                    if let Some(p) = prewarmed.take() {
                        p.client.close().await;
                    }
                    crate::send_timing::set_cold_start(false);
                    return Ok((existing, Value::Null));
                }
                let mut runtimes = self.runtimes.lock().await;
                if runtimes
                    .get(&c.id)
                    .is_some_and(|cur| Arc::ptr_eq(cur, &existing))
                {
                    runtimes.remove(&c.id)
                } else {
                    None
                }
            };
            if let Some(old_rt) = old_rt {
                let _close_stage = crate::send_timing::stage("agyRuntimeReuseCloseMs");
                let _ = old_rt.client.session_close(&old_rt.native_session_id).await;
                old_rt.client.close().await;
            }
        }
        crate::send_timing::set_cold_start(true);
        if !create_new && !c.native_id.is_empty() {
            let _stage = crate::send_timing::stage("agyExternalOccupiedCheckMs");
            if let Err(err) = self.ensure_not_externally_occupied(c).await {
                if let Some(p) = prewarmed.take() {
                    p.client.close().await;
                }
                return Err(err);
            }
            // 冷启动恢复 ACP 连接前，若内存尚未缓存 `last_known_tail` 且非脏，先以 O(1) 有界尾读捕获精确 `step_index` 基线，
            // 防止 `deliver_queued` 等路径在 `sync_local_transcript_before_write` 前建连触发即时被动唤醒时回退到单水位比较。
            if !c.active()
                && !c.compacting()
                && !c.passive_wakeup.dirty_since_sync
                && c.passive_wakeup.last_known_tail.is_none()
            {
                let start_settle_gen = self.current_passive_settle_gen(&c.id);
                let snap = self.probe_passive_transcript_tail(&c.id).await;
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(&c.id).filter(|conv| {
                    !conv.deleted
                        && !conv.active()
                        && !conv.compacting()
                        && !conv.passive_wakeup.dirty_since_sync
                        && conv.passive_wakeup.last_known_tail.is_none()
                        && conv.native_id == c.native_id
                        && conv.edit_history_head == c.edit_history_head
                        && conv.rewound_transcript_len == c.rewound_transcript_len
                        && self.current_passive_settle_gen(&c.id) == start_settle_gen
                }) {
                    let prev_canonical = conv.passive_wakeup.effective_canonical_watermark(
                        conv.local_transcript_mtime_ms,
                        conv.local_transcript_len,
                    );
                    if matches!(
                        snap.state,
                        local_store::TranscriptTailState::IdleYielded
                            | local_store::TranscriptTailState::ActiveOrPending
                    ) {
                        conv.passive_wakeup
                            .record_observed_tail(&snap, prev_canonical, None);
                    } else if prev_canonical.is_some() {
                        // 冷启动预读返回 Unknown（如 WSL 停机 / 瞬时 9P 错误 / 超 1 MiB 尾行）时，
                        // 不得继续沿用 DB 遗留的旧轮水位当权威基线，立即失效旧水位并置脏维持 Fail-Closed。
                        conv.local_transcript_mtime_ms = 0;
                        conv.local_transcript_len = 0;
                        conv.passive_wakeup.dirty_since_sync = true;
                        conv.passive_wakeup.pre_dirty_baseline = None;
                        conv.passive_wakeup.allow_unbaselined_idle_capture = false;
                        conv.passive_wakeup.dirty_authorization_consumed = false;
                        conv.passive_wakeup.last_canonical_watermark = None;
                    }
                }
            }
        }
        let (runtime, setup, channels, initial_commands) = match prewarmed.take() {
            Some(p) if p.is_compatible(c, create_new) => {
                self.finish_start_runtime(p, c, create_new).await?
            }
            Some(p) => {
                p.client.close().await;
                self.start_runtime(c, create_new).await?
            }
            None => self.start_runtime(c, create_new).await?,
        };
        if c.native_id.is_empty() && !runtime.native_session_id.is_empty() {
            // 单轮 `/rewind` 清空后若首次拉起新会话失败导致 native_id 为空，后续正常发送成功建连后即刻落盘新 native_id。
            let mut saved = self.saved.lock().await;
            if let Some(conv) = saved
                .conversations
                .get_mut(&c.id)
                .filter(|conv| !conv.deleted && conv.native_id.is_empty())
            {
                conv.native_id = runtime.native_session_id.clone();
                if let Err(err) = self.persist_locked(&mut saved, None).await {
                    let _ = runtime.client.session_close(&runtime.native_session_id).await;
                    runtime.client.close().await;
                    return Err(err);
                }
            }
        }
        self.runtimes
            .lock()
            .await
            .insert(c.id.clone(), runtime.clone());
        if let Some((commands, supports_goal)) = initial_commands {
            self.record_available_commands(&c.id, commands, supports_goal).await;
        }
        self.spawn_runtime_pumps(c.id.clone(), runtime.clone(), channels);
        Ok((runtime, setup))
    }

    fn spawn_runtime_pumps(
        self: &Arc<Self>,
        thread_id: String,
        runtime: Arc<ActiveRuntime>,
        channels: AcpChannels,
    ) {
        self.spawn_runtime_pumps_with_buffered(thread_id, runtime, channels, Vec::new());
    }

    fn spawn_runtime_pumps_with_buffered(
        self: &Arc<Self>,
        thread_id: String,
        runtime: Arc<ActiveRuntime>,
        mut channels: AcpChannels,
        buffered_updates: Vec<Value>,
    ) {
        let weak_updates = Arc::downgrade(self);
        let tid_updates = thread_id.clone();
        let update_runtime = runtime.clone();
        // 用户要求（AGY-009）：同一条原生回复不得被拆成两条消息，审批/问答卡也不能早于所属工具卡出现。
        // 泵挂载后，`session/prompt` 回执和 Agent 反向请求要等本泵处理完排在它们之前的全部通知才继续；
        // 守卫随泵任务释放，泵退出时放行所有等待。通知泵自己从不等待回执或请求（见 order_barrier.rs）。
        let pump_guard = runtime.client.order().attach();
        tokio::spawn(async move {
            let _pump_guard = pump_guard;
            for frame in buffered_updates {
                let Some(service) = weak_updates.upgrade() else {
                    return;
                };
                let current = service.runtimes.lock().await.get(&tid_updates).cloned();
                if !current.is_some_and(|rt| Arc::ptr_eq(&rt, &update_runtime)) {
                    return;
                }
                if frame["method"] == "session/update" {
                    let update = &frame["params"]["update"];
                    service.handle_session_update(&tid_updates, update).await;
                } else if let Some(barrier_id) = order_barrier::barrier_id(&frame) {
                    update_runtime.client.order().release(barrier_id);
                }
            }
            while let Some(frame) = channels.updates.recv().await {
                let Some(service) = weak_updates.upgrade() else {
                    break;
                };
                let current = service.runtimes.lock().await.get(&tid_updates).cloned();
                if !current.is_some_and(|rt| Arc::ptr_eq(&rt, &update_runtime)) {
                    break;
                }
                if frame["method"] == "session/update" {
                    let update = &frame["params"]["update"];
                    service.handle_session_update(&tid_updates, update).await;
                } else if let Some(barrier_id) = order_barrier::barrier_id(&frame) {
                    update_runtime.client.order().release(barrier_id);
                }
            }
            if let Some(service) = weak_updates.upgrade() {
                let is_still_owner = {
                    let runtimes = service.runtimes.lock().await;
                    runtimes
                        .get(&tid_updates)
                        .is_none_or(|cur| Arc::ptr_eq(cur, &update_runtime))
                };
                if is_still_owner {
                    let abnormal = service.is_accepting();
                    service
                        .settle_passive_active(&tid_updates, None, true, None, abnormal)
                        .await;
                }
            }
        });

        let weak_reqs = Arc::downgrade(self);
        let tid_reqs = thread_id;
        tokio::spawn(async move {
            while let Some(OrderedRequest { request, order }) = channels.requests.recv().await {
                // 先等通知泵处理完排在本请求之前的通知（例如它所属的工具调用卡），再登记审批/问答。
                // 等待期间不持有服务引用或任何锁，也不影响通知泵继续处理后续通知；通知泵退出会放行等待，
                // 泵异常卡住时最多等到 5 秒超时，之后仍按原行为登记，不让审批永久挂起。
                if let Some(order) = order {
                    order.wait("request").await;
                }
                let Some(service) = weak_reqs.upgrade() else {
                    break;
                };
                let current = service.runtimes.lock().await.get(&tid_reqs).cloned();
                if !current.is_some_and(|rt| Arc::ptr_eq(&rt, &runtime)) {
                    break;
                }
                service
                    .handle_incoming_request(&tid_reqs, &runtime, request)
                    .await;
            }
            if let Some(service) = weak_reqs.upgrade() {
                // `update_tx` 与 `request_tx` 由同一 stdout 读取任务在退出时一并 drop；
                // 仅由 `updates` 泵排空全部缓冲 `session/update` 后执行 `settle_passive_active`，
                // 防止 `requests` 泵抢跑提前结算导致死连接复活被动活跃态与消息撕裂。
                service.expire_runtime_requests(&tid_reqs, &runtime).await;
            }
        });
    }

    /// 记录 ACP `available_commands_update` 结果到当前会话与 `(instance_id, cwd)` 命令缓存；
    /// 空命令列表同样覆盖旧缓存，原生 `/goal` 能力变化时通知前端刷新菜单。
    async fn record_available_commands(
        &self,
        thread_id: &str,
        commands: Vec<Value>,
        supports_goal: bool,
    ) {
        let updated = {
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted) {
                let changed = c.supports_native_goal != Some(supports_goal);
                c.supports_native_goal = Some(supports_goal);
                let cache_key = (
                    c.config.instance_id(),
                    Self::command_catalog_cwd_key(&c.config, &c.cwd),
                );
                Some((cache_key, changed))
            } else {
                None
            }
        };
        if let Some((cache_key, changed)) = updated {
            self.command_catalogs.lock().await.insert(
                cache_key,
                CachedCommands {
                    at: Instant::now(),
                    commands,
                    supports_native_goal: Some(supports_goal),
                },
            );
            if changed {
                self.publish(json!({
                    "method": "thread/settings/updated",
                    "params": {
                        "threadId": thread_id,
                        "nativeCapabilities": {
                            "goal": supports_goal,
                            "compact": true,
                        }
                    }
                }));
            }
        }
    }

    async fn handle_session_update(&self, thread_id: &str, update: &Value) {
        if self.deletions.confirmed_thread(thread_id) { return; }
        // ACP 没有独立接收回执；空闲发送只有当前原生执行的输出/工具证据或最终成功才能进入正文。
        if matches!(update["sessionUpdate"].as_str(),
            Some("agent_message_chunk" | "agent_message" | "agent_thought_chunk" | "agent_thought" | "tool_call"))
        {
            self.confirm_active_turn_message(thread_id, "first_event").await;
        }
        let now = now_ms();
        let mut events = Vec::new();
        let mut related_threads_changed = false;
        let mut usage_context: Option<(String, String, Value)> = None;
        let mut needs_live_subagent_bind = false;
        let mut passive_settle: Option<(u64, PassiveSettleMode)> = None;
        let mut late_tail_diag: Option<Value> = None;
        if update["sessionUpdate"] == "available_commands_update"
            && let Some(list) = update["availableCommands"].as_array()
        {
            let supports_goal = projection::has_native_goal_command(list);
            let normalized = projection::normalize_available_commands(list);
            self.record_available_commands(thread_id, normalized, supports_goal)
                .await;
            return;
        }
        {
            let mut saved = self.saved.lock().await;
            let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted) else {
                return;
            };
            let turn_idx = c
                .effective_active_turn_id()
                .and_then(|aid| c.turns.iter().position(|t| t["id"] == aid))
                .or_else(|| c.turns.len().checked_sub(1));
            let Some(idx) = turn_idx else {
                return;
            };
            let turn_id = c.turns[idx]["id"].clone();
            let in_cooldown = c.active_turn_id.is_none()
                && !c.compacting()
                && !c.passive_wakeup.is_active()
                && c.passive_wakeup.in_post_stop_cooldown(now);
            // 用户要求（AGY-009）保留取证线索：连接层已保证“回执之前入队的通知先于轮次收尾处理”，
            // 因此轮次自然完成后才出现的文字帧，只可能是 CLI 在回执之后才发出（或屏障等待超时，另有诊断）。
            // 仅在它会接在已完成助手消息之后新建一条消息时记录一次，只含标识、时间差和字数，不含正文。
            if c.active_turn_id.is_none()
                && !c.compacting()
                && !c.passive_wakeup.is_active()
                && matches!(update["sessionUpdate"].as_str(), Some("agent_message_chunk" | "agent_message"))
                && c.turns[idx]["status"] == "completed"
                && c.turns[idx]["items"].as_array().and_then(|items| items.last()).is_some_and(|item| {
                    item["type"] == "agentMessage" && item["status"] == "completed"
                })
                && let Some(since_ms) = c.turns[idx]["turnCompletedAtMs"].as_u64()
                    .map(|done| now.saturating_sub(done))
                    .filter(|since| *since <= LATE_TAIL_DIAGNOSTIC_WINDOW_MS)
            {
                late_tail_diag = Some(json!({
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "sinceTurnCompletedMs": since_ms,
                    "textChars": projection::extract_content_text(&update["content"]).chars().count(),
                }));
            }
            let mut effect = if in_cooldown {
                projection::apply_session_update_in_cooldown(&mut c.turns[idx], update, now)
            } else {
                projection::apply_session_update(&mut c.turns[idx], update, now)
            };
            c.updated_at = now;
            if c.active_turn_id.is_none() && !c.compacting() {
                let has_error_chunk = effect.changed_items.iter().any(|item| item["type"] == "error");
                let is_active_passive_update = match update["sessionUpdate"].as_str() {
                    Some("agent_message_chunk" | "agent_message" | "agent_thought_chunk" | "agent_thought") => {
                        effect.changed_items.iter().any(|item| item["type"] != "error")
                    }
                    Some("tool_call" | "tool_call_update") => effect.changed_items.iter().any(|item| {
                        item["type"] != "collabAgentToolCall"
                            && matches!(item["status"].as_str(), Some("inProgress" | "running" | "pending"))
                    }),
                    _ => false,
                };
                if !c.passive_wakeup.is_active() {
                    // 用户要求最小化兼容 Antigravity 原生异步唤醒（后台任务/子代理回信在主 session/prompt 返回后继续推送）：
                    // 仅在空闲态收到真实执行流（非空思考/正文或进行中非子代理工具）且未处于手动停止后的残余尾帧冷却期时，
                    // 才进入被动活跃态并广播 active；冷却期内的残余尾帧就地合并定稿，绝不复活被动活跃态或遗留 inProgress 项。
                    if is_active_passive_update {
                        if in_cooldown {
                            for finalized in finalize_lingering_passive_items(&mut c.turns[idx], now) {
                                if let Some(slot) = effect
                                    .changed_items
                                    .iter_mut()
                                    .find(|it| it["id"] == finalized["id"])
                                {
                                    *slot = finalized;
                                } else {
                                    effect.changed_items.push(finalized);
                                }
                            }
                        } else if let Some(tid_str) = turn_id.as_str().filter(|s| !s.is_empty()) {
                            c.passive_wakeup.on_enter_passive_wave();
                            c.passive_wakeup.turn_id = Some(tid_str.to_owned());
                            c.passive_wakeup.started_at_ms = Some(now);
                            c.passive_wakeup.stop_requested = false;
                            c.passive_wakeup.stop_deadline_ms = None;
                            c.passive_wakeup.recent_stopped_at_ms = None;
                            // 若内存尚未捕获 last_known_tail 且未经历未同步的新受管轮次/回退，
                            // 则以同源规范水位 `(local_transcript_mtime_ms, local_transcript_len)` 作为回退基线，兼顾 WSL 跨时钟场景。
                            c.passive_wakeup.baseline_tail = c.passive_wakeup.effective_baseline(
                                c.local_transcript_mtime_ms,
                                c.local_transcript_len,
                            );
                            let settle_gen = self.bump_passive_settle_gen(thread_id);
                            passive_settle = Some((settle_gen, PassiveSettleMode::ActivityWatchdog));
                            events.push(json!({
                                "method": "thread/status/changed",
                                "params": {
                                    "threadId": thread_id,
                                    "status": { "type": "active" },
                                    "passiveActiveTurnId": tid_str,
                                    "passiveStartedAtMs": now,
                                }
                            }));
                        }
                    }
                } else if c.passive_wakeup.stop_requested {
                    // 被动唤醒期间点击停止后，原生取消回推的残余帧不得作废 AfterStop 退化回 60 秒看门狗；
                    // 仅在绝对截止上限内做短静默防抖，到达截止上限后不再递增代次，确保立即收敛并收尾残留工具。
                    if effect.token_usage.is_some()
                        || is_active_passive_update
                        || has_error_chunk
                        || matches!(
                            update["sessionUpdate"].as_str(),
                            Some("tool_call" | "tool_call_update" | "plan" | "plan_update")
                        )
                    {
                        let remaining_ms = c
                            .passive_wakeup
                            .stop_deadline_ms
                            .map(|deadline| deadline.saturating_sub(now))
                            .unwrap_or(0);
                        if remaining_ms > 0 {
                            let delay = Duration::from_millis(remaining_ms).min(PASSIVE_STOP_SETTLE_DELAY);
                            let settle_gen = self.bump_passive_settle_gen(thread_id);
                            passive_settle = Some((settle_gen, PassiveSettleMode::AfterStop(delay)));
                        }
                    }
                } else if effect.token_usage.is_some() {
                    let settle_gen = self.bump_passive_settle_gen(thread_id);
                    passive_settle = Some((settle_gen, PassiveSettleMode::UsageBoundary));
                } else if is_active_passive_update
                    || has_error_chunk
                    || matches!(
                        update["sessionUpdate"].as_str(),
                        Some("tool_call" | "tool_call_update" | "plan" | "plan_update")
                    )
                {
                    let settle_gen = self.bump_passive_settle_gen(thread_id);
                    passive_settle = Some((settle_gen, PassiveSettleMode::ActivityWatchdog));
                }
            }
            // ACP 空闲后送来的用量边界仅触发现有的历史刷新，不能用它伪造续跑。只核对本会话仍待收尾的后台命令。
            if effect.token_usage.is_some() && !c.active() && task_notices::has_unsettled_command(&c.turns[idx], &c.native_id) {
                if !c.passive_wakeup.dirty_since_sync && c.local_transcript_mtime_ms > 0 {
                    c.passive_wakeup.last_canonical_watermark =
                        Some((c.local_transcript_mtime_ms, c.local_transcript_len));
                }
                c.local_transcript_mtime_ms = 0;
                c.local_transcript_len = 0;
                events.push(json!({"method":"remote/resync","params":{"threadId":thread_id}}));
            }
            if let Some(title) = effect.title_updated
                && (c.title.is_empty() || c.title == "Antigravity 会话" || c.title == "新会话")
            {
                c.title = title.clone();
                events.push(json!({
                    "method": "thread/name/updated",
                    "params": { "threadId": thread_id, "name": title, "title": title }
                }));
            }
            if let Some(mode) = effect.mode_updated {
                c.permission_mode = Some(mode);
            }
            if let Some(usage) = effect.token_usage {
                let mut merged = projection::merge_token_usage(&c.token_usage, &usage, &c.model);
                // 临时切换到独立压缩模型执行 /compact 期间，保留原会话模型的上下文窗口容量，避免容量环跳变。
                if c.compacting()
                    && c.compaction_model_restore.is_some()
                    && !c.token_usage["modelContextWindow"].is_null()
                {
                    merged["modelContextWindow"] = c.token_usage["modelContextWindow"].clone();
                    merged["modelContextWindowSource"] =
                        c.token_usage["modelContextWindowSource"].clone();
                }
                c.token_usage = merged.clone();
                // 仅当通知携带真实输入/输出 Token 明细时更新 `_acpUsage`；纯上下文窗口通知（`{used, size}`）不得将轮次 Token 置零。
                if let Some(used) = update["used"].as_u64() {
                    let turn = &mut c.turns[idx];
                    if !turn["_acpUsageObservations"].is_array() {
                        turn["_acpUsageObservations"] = json!([]);
                    }
                    let observations = turn["_acpUsageObservations"].as_array_mut().unwrap();
                    if observations.last().is_none_or(|previous| previous["tokens"] != used) {
                        // 每轮只保留最近 64 次原生上下文通知，用于匹配末次模型调用的实测完成时间。
                        if observations.len() == 64 { observations.remove(0); }
                        observations.push(json!({"tokens":used,"atMs":now}));
                    }
                }
                if update["inputTokens"].is_u64() || update["outputTokens"].is_u64() {
                    let mut actual = update.clone();
                    actual["lastObservedAtMs"] = json!(now);
                    actual["model"] = json!(c.model);
                    actual["source"] = json!("usage-update");
                    // 原生缺少缓存字段时保留未知；不能把 normalizer 的占位零写入计费明细。
                    c.turns[idx]["_acpUsage"] = actual;
                }
                usage_context = Some((c.model.clone(), c.config.instance_id(), merged));
            }
            let should_persist_idle_turn = c.active_turn_id.is_none()
                && !c.passive_wakeup.is_active()
                && !c.compacting()
                && (!effect.closed_items.is_empty() || !effect.changed_items.is_empty());
            for item in effect.closed_items.into_iter().chain(effect.changed_items) {
                if item["type"] == "collabAgentToolCall"
                    && item["source"] == "antigravity"
                    && item["_agySubagentNativeId"].is_null()
                    && item["displayStatus"] == "active"
                    && (item["_agySpawnAccepted"] == true || item["completedAtMs"].is_u64())
                {
                    needs_live_subagent_bind = true;
                }
                let clean = decorate_emitted_item(thread_id, &c.native_id, item);
                events.push(json!({
                    "method": "item/updated",
                    "params": { "threadId": thread_id, "turnId": turn_id, "item": clean }
                }));
            }
            if effect.related_threads_changed {
                related_threads_changed = true;
            }
            if let Some(plan) = effect.plan_changed {
                events.push(json!({
                    "method": "turn/plan/updated",
                    "params": { "threadId": thread_id, "turnId": turn_id, "plan": plan }
                }));
            }
            // 空闲态收到的孤立错误帧、迟到工具完成更新或停止冷却期残余条目不会再走 settle_passive_active，
            // 此处同步落盘 turns/<id>.json，确保用户已看到的内容跨服务重启不丢失。
            if should_persist_idle_turn
                && self.is_accepting()
                && let Ok(_gate) = self.lifecycle_gate.try_read()
            {
                let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            }
            // 在释放 saved 写锁前同步发布快照与状态/条目 SSE 事件，保证与 settle_passive_active / dispatch_turn_releasing 严格按提交序串行。
            saved.publish_now();
            for event in events {
                self.publish(event);
            }
        }
        if related_threads_changed {
            // 先在释放 saved 锁后清空子代理发现缓存再发通知，避免前端立即重查 /api/read/relatedThreads 时命中旧空缓存。
            self.subagent_discovery_cache.lock().await.remove(thread_id);
            self.publish(json!({
                "method": "remote/relatedThreadsChanged",
                "params": { "threadId": thread_id }
            }));
        }
        if let Some(detail) = late_tail_diag {
            let _ = crate::diagnostic_log::append_diagnostic_log("harness.antigravity_late_text_after_turn", detail);
        }
        if let Some((model, inst_id, merged)) = usage_context {
            let configured_window = self.configured_context_window(&inst_id);
            let effective = projection::apply_configured_context_window(
                &merged,
                &model,
                configured_window,
            );
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": effective }
            }));
        }
        if let Some((settle_gen, mode)) = passive_settle {
            self.spawn_passive_settle(thread_id, settle_gen, mode);
        }
        if needs_live_subagent_bind {
            self.spawn_live_subagent_bind(thread_id);
        }
    }

    fn bump_passive_settle_gen(&self, thread_id: &str) -> u64 {
        let mut gens = self
            .passive_settle_gen
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let next = gens
            .get(thread_id)
            .copied()
            .unwrap_or(0)
            .wrapping_add(1)
            .max(1);
        gens.insert(thread_id.to_owned(), next);
        next
    }

    fn current_passive_settle_gen(&self, thread_id: &str) -> u64 {
        self.passive_settle_gen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(thread_id)
            .copied()
            .unwrap_or(0)
    }

    fn passive_settle_gen_matches(&self, thread_id: &str, expected: u64) -> bool {
        self.passive_settle_gen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(thread_id)
            .copied()
            == Some(expected)
    }

    async fn probe_passive_transcript_tail(
        &self,
        thread_id: &str,
    ) -> local_store::TranscriptTailSnapshot {
        let Ok(c) = self.conversation(thread_id).await else {
            return local_store::TranscriptTailSnapshot::unknown();
        };
        if !local_store::valid_native_id(&c.native_id) {
            return local_store::TranscriptTailSnapshot::unknown();
        }
        let Some(root) = self.resolve_gemini_root(&c.config).await else {
            return local_store::TranscriptTailSnapshot::unknown();
        };
        let native_id = c.native_id.clone();
        let rewound_len = c.rewound_transcript_len;
        let snap = tokio::task::spawn_blocking(move || {
            // 多轮 `/rewind` 原位回退按 `find_metrics_transcript_file`（优先 `transcript_full.jsonl` 且无 32 MiB 截断）
            // 同源核对是否严格越过旧水位，既避免拿紧凑版长度误拦，也避免文件越过 32 MiB 后永久返回 Unknown。
            if let Some(rewound) = rewound_len {
                let Some((_path, _mtime, canonical_len)) =
                    local_store::find_metrics_transcript_file(&root, &native_id)
                else {
                    return local_store::TranscriptTailSnapshot::unknown();
                };
                if canonical_len <= rewound {
                    return local_store::TranscriptTailSnapshot::unknown();
                }
            }
            local_store::read_local_transcript_tail_snapshot(&root, &native_id)
        })
        .await
        .unwrap_or_else(|_| local_store::TranscriptTailSnapshot::unknown());
        snap
    }

    async fn probe_advanced_idle_tail(
        &self,
        thread_id: &str,
    ) -> Option<local_store::TranscriptTailCursor> {
        let (baseline, local_started_at_ms) = {
            let snap = self.saved.read_snapshot();
            let c = snap.conversations.get(thread_id)?;
            if !c.passive_wakeup.is_active() {
                return None;
            }
            // 一旦处于脏态且缺少 `baseline_tail`，本机实例同样必须 Fail-Closed 禁传 `local_started_at_ms`，
            // 防止上一轮/上一波延迟落盘的旧 DONE 命中 50ms 容忍窗将当前被动唤醒提前结算为空闲。
            let local_started = (c.config.is_local() && !c.passive_wakeup.dirty_since_sync)
                .then_some(c.passive_wakeup.started_at_ms)
                .flatten();
            (c.passive_wakeup.baseline_tail, local_started)
        };
        let tail = self.probe_passive_transcript_tail(thread_id).await;
        tail.is_advanced_past(baseline, local_started_at_ms)
            .then_some(tail.cursor())
    }

    /// 受管轮次或手动压缩结束后异步记录当前本地原生转录的 `IdleYielded` 尾游标：
    /// - 仅采纳严格推进于本轮启动前 `pre_dirty_baseline` 的 `IdleYielded`（新会话首轮或已越过 `/rewind` 水位除外），
    ///   遇异步刷盘滞后时短等重试一次，仍未推进则保持 Fail-Closed（`dirty_since_sync = true`），绝不回填旧轮 DONE；
    /// - 写回前严格核对 `native_id` / `edit_history_head` / `rewound_transcript_len` / `pre_dirty_baseline`，防并发污染。
    fn spawn_capture_idle_transcript_tail(&self, thread_id: &str) {
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        // 派发前同步抓取 `passive_settle_gen`，防止后台重试期间并发发生被动唤醒激活/收敛导致旧尾游标反向清脏。
        let expected_settle_gen = self.current_passive_settle_gen(thread_id);
        let tid = thread_id.to_owned();
        tokio::spawn(async move {
            let expected = {
                let snap = service.saved.read_snapshot();
                snap.conversations
                    .get(&tid)
                    .filter(|c| !c.deleted && !c.active() && !c.compacting())
                    .map(|c| {
                        (
                            c.native_id.clone(),
                            c.edit_history_head.clone(),
                            c.rewound_transcript_len,
                            c.local_transcript_mtime_ms,
                            c.local_transcript_len,
                            c.passive_wakeup.pre_dirty_baseline,
                            c.passive_wakeup.allow_unbaselined_idle_capture,
                        )
                    })
            };
            let Some((
                expected_native_id,
                expected_edit_head,
                expected_rewound_len,
                expected_local_mtime,
                expected_local_len,
                pre_dirty_baseline,
                allow_initial_capture,
            )) = expected
            else {
                return;
            };
            #[cfg(not(test))]
            const RETRY_DELAY: Duration = Duration::from_millis(180);
            #[cfg(test)]
            const RETRY_DELAY: Duration = Duration::from_millis(20);
            let mut captured = None;
            for attempt in 0..2 {
                if attempt > 0 {
                    tokio::time::sleep(RETRY_DELAY).await;
                }
                if service.current_passive_settle_gen(&tid) != expected_settle_gen {
                    return;
                }
                let snap = service.probe_passive_transcript_tail(&tid).await;
                if snap.state == local_store::TranscriptTailState::IdleYielded && snap.file_len > 0 {
                    let progressed = match pre_dirty_baseline {
                        Some(prev) => snap.is_advanced_past(Some(prev), None),
                        None => allow_initial_capture,
                    };
                    if progressed {
                        captured = Some(snap);
                        break;
                    }
                    // 磁盘尚未将刚结束轮次的新 DONE 刷盘（仍停留在旧轮 DONE），短等一次重试；仍未推进则保持 dirty_since_sync。
                    continue;
                }
                if snap.state != local_store::TranscriptTailState::ActiveOrPending
                    && !(allow_initial_capture
                        && snap.state == local_store::TranscriptTailState::Unknown)
                {
                    break;
                }
            }
            let Some(snap) = captured else {
                return;
            };
            let mut saved = service.saved.lock().await;
            if let Some(c) = saved.conversations.get_mut(&tid).filter(|c| {
                !c.deleted
                    && !c.active()
                    && !c.compacting()
                    && c.native_id == expected_native_id
                    && c.edit_history_head == expected_edit_head
                    && c.rewound_transcript_len == expected_rewound_len
                    && c.local_transcript_mtime_ms == expected_local_mtime
                    && c.local_transcript_len == expected_local_len
                    && c.passive_wakeup.pre_dirty_baseline == pre_dirty_baseline
                    && service.current_passive_settle_gen(&tid) == expected_settle_gen
                    && c.passive_wakeup.can_capture_idle_tail(&snap)
            }) {
                c.passive_wakeup.last_known_tail = Some(snap.cursor());
                c.passive_wakeup.dirty_since_sync = false;
                c.passive_wakeup.pre_dirty_baseline = None;
                c.passive_wakeup.allow_unbaselined_idle_capture = false;
                c.passive_wakeup.dirty_authorization_consumed = false;
                c.passive_wakeup.confirmed_no_transcript_on_disk = false;
                c.passive_wakeup.last_canonical_watermark = None;
            }
        });
    }

    /// 调度 Antigravity 被动唤醒态的收敛检查：
    /// - `UsageBoundary`：每次模型步骤结束的 `usage_update` 触发短防抖，在确认无待审批/提问、无进行中非子代理工具且
    ///   本地原生转录尾行严格推进至 `PLANNER_RESPONSE(DONE, tool_calls=[])` 后立即退出；若处于重试/未推进则交看门狗兜底。
    /// - `AfterStop`：用户对被动活跃会话下发 `session/cancel` 后经短静默（受绝对截止上限约束）即退出并收尾残留进行中条目。
    /// - `ActivityWatchdog`：无本地转录或异常中断时的防卡死兜底；若存在待审批/提问或活跃非子代理工具且转录未推进至交回控制权则顺延。
    fn passive_watchdog_timeout(&self) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = *self
            .test_passive_watchdog_override
            .lock()
            .unwrap_or_else(|e| e.into_inner())
        {
            return timeout;
        }
        PASSIVE_WATCHDOG_IDLE_TIMEOUT
    }

    fn spawn_passive_settle(&self, thread_id: &str, settle_gen: u64, mode: PassiveSettleMode) {
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        let watchdog_timeout = self.passive_watchdog_timeout();
        let tid = thread_id.to_owned();
        tokio::spawn(async move {
            match mode {
                PassiveSettleMode::UsageBoundary => {
                    for delay in [PASSIVE_USAGE_SETTLE_DELAY, PASSIVE_USAGE_RECHECK_DELAY] {
                        tokio::time::sleep(delay).await;
                        if !service.passive_settle_gen_matches(&tid, settle_gen) {
                            return;
                        }
                        if service.requests.lock().await.get(&tid).is_some_and(|m| !m.is_empty()) {
                            continue;
                        }
                        let has_running_tool = service
                            .saved
                            .read_snapshot()
                            .conversations
                            .get(&tid)
                            .is_some_and(Conversation::has_active_passive_tool);
                        if has_running_tool {
                            continue;
                        }
                        if let Some(cursor) = service.probe_advanced_idle_tail(&tid).await {
                            service
                                .settle_passive_active(&tid, Some(settle_gen), false, Some(cursor), false)
                                .await;
                            return;
                        }
                    }
                    let mut wait = watchdog_timeout
                        .saturating_sub(PASSIVE_USAGE_SETTLE_DELAY + PASSIVE_USAGE_RECHECK_DELAY);
                    let mut tool_silent_rounds: u32 = 0;
                    loop {
                        tokio::time::sleep(wait).await;
                        wait = watchdog_timeout;
                        if !service.passive_settle_gen_matches(&tid, settle_gen) {
                            return;
                        }
                        if service.requests.lock().await.get(&tid).is_some_and(|m| !m.is_empty()) {
                            continue;
                        }
                        let (has_running_tool, has_error_tail) = {
                            let snap = service.saved.read_snapshot();
                            snap.conversations
                                .get(&tid)
                                .map(|c| {
                                    let error_tail = c
                                        .passive_wakeup
                                        .turn_id()
                                        .and_then(|pt| {
                                            c.turns
                                                .iter()
                                                .enumerate()
                                                .rev()
                                                .find(|(_, t)| t["id"].as_str() == Some(pt))
                                        })
                                        .is_some_and(|(idx, t)| {
                                            turn_ended_with_acp_error_key(t, idx).is_some()
                                        });
                                    (c.has_active_passive_tool(), error_tail)
                                })
                                .unwrap_or((false, false))
                        };
                        let advanced_cursor = service.probe_advanced_idle_tail(&tid).await;
                        if has_running_tool
                            && advanced_cursor.is_none()
                            && !has_error_tail
                            && tool_silent_rounds < PASSIVE_TOOL_WATCHDOG_MAX_EXTENSIONS
                        {
                            tool_silent_rounds += 1;
                            continue;
                        }
                        service
                            .settle_passive_active(&tid, Some(settle_gen), true, advanced_cursor, false)
                            .await;
                        return;
                    }
                }
                PassiveSettleMode::AfterStop(delay) => {
                    tokio::time::sleep(delay).await;
                    if !service.passive_settle_gen_matches(&tid, settle_gen) {
                        return;
                    }
                    service
                        .settle_passive_active(&tid, Some(settle_gen), true, None, false)
                        .await;
                }
                PassiveSettleMode::ActivityWatchdog => {
                    let mut tool_silent_rounds: u32 = 0;
                    loop {
                        tokio::time::sleep(watchdog_timeout).await;
                        if !service.passive_settle_gen_matches(&tid, settle_gen) {
                            return;
                        }
                        if service.requests.lock().await.get(&tid).is_some_and(|m| !m.is_empty()) {
                            continue;
                        }
                        let (has_running_tool, has_error_tail) = {
                            let snap = service.saved.read_snapshot();
                            snap.conversations
                                .get(&tid)
                                .map(|c| {
                                    let error_tail = c
                                        .passive_wakeup
                                        .turn_id()
                                        .and_then(|pt| {
                                            c.turns
                                                .iter()
                                                .enumerate()
                                                .rev()
                                                .find(|(_, t)| t["id"].as_str() == Some(pt))
                                        })
                                        .is_some_and(|(idx, t)| {
                                            turn_ended_with_acp_error_key(t, idx).is_some()
                                        });
                                    (c.has_active_passive_tool(), error_tail)
                                })
                                .unwrap_or((false, false))
                        };
                        let advanced_cursor = service.probe_advanced_idle_tail(&tid).await;
                        if has_running_tool
                            && advanced_cursor.is_none()
                            && !has_error_tail
                            && tool_silent_rounds < PASSIVE_TOOL_WATCHDOG_MAX_EXTENSIONS
                        {
                            tool_silent_rounds += 1;
                            continue;
                        }
                        service
                            .settle_passive_active(&tid, Some(settle_gen), true, advanced_cursor, false)
                            .await;
                        return;
                    }
                }
            }
        });
    }

    async fn settle_passive_active(
        &self,
        thread_id: &str,
        expected_gen: Option<u64>,
        allow_with_running_tools: bool,
        settled_tail: Option<local_store::TranscriptTailCursor>,
        abnormal_disconnect: bool,
    ) {
        if self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let now = now_ms();
        let (settled, cancel_stopped_turn_id) = {
            let mut saved = self.saved.lock().await;
            if let Some(settle_gen) = expected_gen
                && !self.passive_settle_gen_matches(thread_id, settle_gen)
            {
                return;
            }
            let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted) else {
                return;
            };
            if c.active_turn_id.is_some() {
                c.passive_wakeup.clear_active();
                return;
            }
            if !c.passive_wakeup.is_active() {
                return;
            }
            // 在 saved 锁内做最终 TOCTOU 防护：非停止/断连路径若刚到达待审批/提问或工具调用，立即放弃收敛。
            if expected_gen.is_some() && !c.passive_wakeup.stop_requested {
                if self.requests.lock().await.get(thread_id).is_some_and(|m| !m.is_empty()) {
                    return;
                }
                if !allow_with_running_tools && c.has_active_passive_tool() {
                    return;
                }
            }
            let was_stop_requested = c.passive_wakeup.stop_requested;
            let turn_id = c.passive_wakeup.turn_id.clone().unwrap();
            if let Some(cursor) = settled_tail {
                c.passive_wakeup.last_known_tail = Some(cursor);
                c.passive_wakeup.dirty_since_sync = false;
                c.passive_wakeup.pre_dirty_baseline = None;
                c.passive_wakeup.allow_unbaselined_idle_capture = false;
                c.passive_wakeup.dirty_authorization_consumed = false;
                c.passive_wakeup.confirmed_no_transcript_on_disk = false;
                c.passive_wakeup.last_canonical_watermark = None;
            } else {
                // 无新游标收敛（AfterStop/看门狗/断连）时，先将进入本波前的未消费基线保留到 pre_dirty_baseline，
                // 若上一脏态工作单元已消费过旧基线/一次性许可则同步撤销并置脏，确保后续同步拒绝回填更早轮次旧 DONE。
                let was_consumed_dirty =
                    c.passive_wakeup.dirty_since_sync && c.passive_wakeup.dirty_authorization_consumed;
                // 与 `effective_baseline()` 保持同一不变式：仅在非脏态允许参考 `local_transcript_mtime_ms/len`，
                // 防止脏态经 `on_enter_passive_wave()` 撤销授权后在 `settle_passive_active(None)` 复活旧水位。
                let canonical = (!c.passive_wakeup.dirty_since_sync)
                    .then(|| {
                        c.passive_wakeup.effective_canonical_watermark(
                            c.local_transcript_mtime_ms,
                            c.local_transcript_len,
                        )
                    })
                    .flatten();
                let preserved_prev = if was_consumed_dirty {
                    None
                } else {
                    c.passive_wakeup
                        .baseline_tail
                        .or(c.passive_wakeup.last_known_tail)
                        .or(c.passive_wakeup.pre_dirty_baseline)
                        .or_else(|| {
                            canonical.map(|(mtime_ms, file_len)| {
                                local_store::TranscriptTailCursor::from_canonical_watermark(
                                    mtime_ms, file_len,
                                )
                            })
                        })
                };
                let allow_unbaselined = !was_consumed_dirty
                    && preserved_prev.is_none()
                    && (c.passive_wakeup.confirmed_no_transcript_on_disk
                        || c.passive_wakeup.allow_unbaselined_idle_capture);
                c.passive_wakeup.last_known_tail = None;
                c.passive_wakeup.dirty_since_sync = true;
                c.passive_wakeup.pre_dirty_baseline = preserved_prev;
                c.passive_wakeup.allow_unbaselined_idle_capture = allow_unbaselined;
                // 所有经 settle_passive_active(None) 透传给事后同步的脏态授权（含 pre_dirty_baseline 与 allow_unbaselined）
                // 均为一次性：若事后同步清脏前再次进入新一波被动唤醒或新受管轮次，立即撤销回退 Fail-Closed。
                c.passive_wakeup.dirty_authorization_consumed =
                    preserved_prev.is_some() || allow_unbaselined;
                c.passive_wakeup.confirmed_no_transcript_on_disk = false;
                c.passive_wakeup.last_canonical_watermark = canonical;
            }
            c.passive_wakeup.clear_active();
            if was_stop_requested {
                c.passive_wakeup.recent_stopped_at_ms = Some(now);
            }
            let _ = self.bump_passive_settle_gen(thread_id);
            let mut events = Vec::new();
            let target_idx = c
                .turns
                .iter()
                .rposition(|t| t["id"].as_str() == Some(turn_id.as_str()))
                .or_else(|| c.turns.len().checked_sub(1));
            let mut paused_for_error = false;
            if let Some(idx) = target_idx
                && let Some(turn) = c.turns.get_mut(idx)
            {
                let actual_turn_id = turn["id"].clone();
                let actual_turn_id_str = actual_turn_id.as_str().unwrap_or("passive").to_owned();
                let mut interrupted_item_id: Option<String> = None;
                // 退出回空闲并落盘前统一收尾所有非子代理的残留进行中条目，绝不将进行中卡片留在已空闲轮次中。
                for item in finalize_lingering_passive_items(turn, now) {
                    if item["status"] == "interrupted" && interrupted_item_id.is_none() {
                        interrupted_item_id = item["id"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                    }
                    let clean = decorate_emitted_item(thread_id, &c.native_id, item);
                    events.push(json!({
                        "method": "item/updated",
                        "params": { "threadId": thread_id, "turnId": actual_turn_id, "item": clean }
                    }));
                }
                // 被动唤醒以实时 ACP 错误项、被强行中断的运行中工具或意外断连异常收尾时，
                // 暂停后续排队消息并等待人工核对；若旧错误键已去重返回 false，不得吞掉本波新发生的断连或工具中断。
                if let Some(error_key) = turn_ended_with_acp_error_key(turn, idx) {
                    paused_for_error = c.remote_queue.pause_for_error(
                        &error_key,
                        "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
                    );
                }
                if !paused_for_error && !was_stop_requested && !c.remote_queue.messages.is_empty() {
                    if let Some(item_id) = interrupted_item_id {
                        let pause_key = format!("{actual_turn_id_str}:passive-interrupted:{item_id}");
                        paused_for_error = c.remote_queue.pause_for_error(
                            &pause_key,
                            "被动续跑中的工具调用未正常结束，队列已暂停；请核对后手动重试",
                        );
                    } else if abnormal_disconnect {
                        let pause_key = format!("{actual_turn_id_str}:passive-disconnect:{now}");
                        paused_for_error = c.remote_queue.pause_for_error(
                            &pause_key,
                            "Antigravity 连接在被动续跑期间意外断开，队列已暂停；请核对后手动重试",
                        );
                    }
                }
            }
            let _ = paused_for_error;
            // 清零本地转录水位，使前端收到 idle 后的 scheduleReload 自动回填最新统计、后台命令回执与子代理身份。
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.updated_at = now;
            c.unread = true;
            if self.is_accepting()
                && let Ok(_gate) = self.lifecycle_gate.try_read()
            {
                let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            }
            events.push(json!({
                "method": "thread/status/changed",
                "params": {
                    "threadId": thread_id,
                    "status": { "type": "idle" },
                    "passiveActiveTurnId": Value::Null,
                    "passiveStartedAtMs": Value::Null,
                    "passiveSettled": true,
                }
            }));
            // 在释放 saved 锁（及跨异步 cancel_turn_requests().await）前立即发布快照与 SSE，防止与后续新轮次或新一波唤醒事件倒挂。
            saved.publish_now();
            for event in events {
                self.publish(event);
            }
            (true, was_stop_requested.then_some(turn_id))
        };
        if settled {
            if let Some(stopped_turn_id) = cancel_stopped_turn_id {
                let current_rt = self.runtimes.lock().await.get(thread_id).cloned();
                if let Some(rt) = current_rt.filter(|rt| rt.client.is_live()) {
                    let _ = self
                        .cancel_turn_requests(thread_id, &rt, Some(stopped_turn_id.as_str()))
                        .await;
                }
            }
            self.queue_changed(thread_id).await;
        }
    }

    /// 用户要求 AGY 会话正文子代理卡片实时可点击：当 `agy acp` 的 `invoke_subagent` 完成更新未携带
    /// `rawOutput`/`content` 时，异步只读本机/WSL 同源 `transcript.jsonl` 将 `conversationId` 回填到托管卡片；
    /// 遵循 `/rewind` 水位保护与 `(native_id, mtime_ms, file_len, unbound_sig)` 扫描缓存，避免回退误绑或重复全量读盘。
    pub(super) async fn backfill_unbound_subagents_from_transcript(
        &self,
        thread_id: &str,
        gemini_root_override: Option<PathBuf>,
        emit_item_updates: bool,
        emit_related_changed: bool,
    ) -> usize {
        if self.deletions.confirmed_thread(thread_id) {
            return 0;
        }
        let Ok(c) = self.conversation(thread_id).await else {
            return 0;
        };
        if c.deleted
            || !local_store::valid_native_id(&c.native_id)
            || !subagents::turns_have_completed_unbound_subagent_cards(
                &c.turns,
                c.effective_active_turn_id(),
            )
        {
            return 0;
        }
        let use_scan_cache = gemini_root_override.is_none();
        let gemini_root = match gemini_root_override {
            Some(root) => Some(root),
            None => self.resolve_gemini_root(&c.config).await,
        };
        let Some(root) = gemini_root else {
            return 0;
        };
        let native_id = c.native_id.clone();
        let probe_root = root.clone();
        let probe_native = native_id.clone();
        let probed = tokio::task::spawn_blocking(move || {
            match local_store::probe_local_transcript_file(&probe_root, &probe_native) {
                local_store::TranscriptProbe::Found(_, mtime_ms, file_len) => {
                    let metrics_len =
                        local_store::find_metrics_transcript_file(&probe_root, &probe_native)
                            .map(|(_, _, len)| len);
                    Some((mtime_ms, file_len, metrics_len))
                }
                _ => None,
            }
        })
        .await
        .ok()
        .flatten();
        let Some((mtime_ms, file_len, metrics_len)) = probed else {
            return 0;
        };
        // 与 sync_local_transcript_from_root 对齐：/rewind 原位回退后按无上限同源文件核对是否已越过旧水位，
        // 避免 transcript_full.jsonl 越过 32 MiB 降级读紧凑版时误拦实时子代理绑定。
        if c.rewound_transcript_len
            .is_some_and(|rewound_len| metrics_len.unwrap_or(file_len) <= rewound_len)
        {
            return 0;
        }
        let unbound_sig =
            subagents::unbound_subagent_cards_signature(&c.turns, c.effective_active_turn_id());
        let scan_key = (native_id.clone(), mtime_ms, file_len, unbound_sig);
        if use_scan_cache
            && self
                .subagent_bind_scans
                .lock()
                .unwrap()
                .get(thread_id)
                .is_some_and(|prev| *prev == scan_key)
        {
            return 0;
        }
        let scan_native = native_id.clone();
        let candidates = tokio::task::spawn_blocking(move || {
            subagents::scan_transcript_spawn_candidates(&root, &scan_native)
        })
        .await
        .unwrap_or_default();
        if candidates.is_empty() {
            if use_scan_cache {
                let mut cache = self.subagent_bind_scans.lock().unwrap();
                if cache.len() >= 64 && !cache.contains_key(thread_id) {
                    cache.clear();
                }
                cache.insert(thread_id.to_owned(), scan_key);
            }
            return 0;
        }
        let Some(service) = self.weak.upgrade() else {
            return 0;
        };
        let thread_id_owned = thread_id.to_owned();
        let expected_native_id = c.native_id.clone();
        let expected_edit_head = c.edit_history_head.clone();
        let expected_rewound_len = c.rewound_transcript_len;
        // 只读回填可能受 rpcCancel 中止：将持锁落盘段连同扫描缓存更新与 item/updated 广播放入同一不可取消任务，
        // 避免落盘完成后外层取消导致子代理卡片事件永久丢失。
        tokio::spawn(async move {
            let (mut events, bound_count, next_unbound_sig, matched) = {
                let mut events = Vec::new();
                let mut saved = service.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(&thread_id_owned).filter(|conv| {
                    !conv.deleted
                        && conv.native_id == expected_native_id
                        && conv.edit_history_head == expected_edit_head
                        && conv.rewound_transcript_len == expected_rewound_len
                }) {
                    let active_turn_id = conv.effective_active_turn_id().map(str::to_owned);
                    let bound = subagents::bind_managed_turn_subagents(
                        &conv.native_id,
                        &mut conv.turns,
                        &candidates,
                        active_turn_id.as_deref(),
                    );
                    if !bound.is_empty() {
                        if emit_item_updates {
                            for &(t_idx, i_idx) in &bound {
                                if let Some(turn) = conv.turns.get(t_idx)
                                    && let Some(item) =
                                        turn["items"].as_array().and_then(|arr| arr.get(i_idx))
                                {
                                    let clean =
                                        decorate_emitted_item(&thread_id_owned, &conv.native_id, item.clone());
                                    events.push(json!({
                                        "method": "item/updated",
                                        "params": { "threadId": thread_id_owned, "turnId": turn["id"], "item": clean }
                                    }));
                                }
                            }
                        }
                    }
                    let next_sig = subagents::unbound_subagent_cards_signature(
                        &conv.turns,
                        conv.effective_active_turn_id(),
                    );
                    let should_persist = !bound.is_empty() && !conv.active();
                    let bound_len = bound.len();
                    if should_persist
                        && service.is_accepting()
                        && let Ok(_gate) = service.lifecycle_gate.try_read()
                    {
                        let _ = service.persist_locked(&mut saved, Some(&thread_id_owned)).await;
                    }
                    (events, bound_len, next_sig, true)
                } else {
                    (events, 0, unbound_sig, false)
                }
            };
            // 仅在会话通过 TOCTOU 校验且实际完成绑定扫描时才写入负缓存，防止并发修改跳过绑定却固化负缓存。
            if use_scan_cache && matched {
                let mut cache = service.subagent_bind_scans.lock().unwrap();
                if cache.len() >= 64 && !cache.contains_key(&thread_id_owned) {
                    cache.clear();
                }
                cache.insert(
                    thread_id_owned.clone(),
                    (native_id, mtime_ms, file_len, next_unbound_sig),
                );
            }
            if bound_count > 0 {
                service.subagent_discovery_cache.lock().await.remove(&thread_id_owned);
                if emit_related_changed {
                    events.push(json!({
                        "method": "remote/relatedThreadsChanged",
                        "params": { "threadId": thread_id_owned }
                    }));
                }
                for event in events {
                    service.publish(event);
                }
            }
            bound_count
        })
        .await
        .unwrap_or(0)
    }

    /// 将完整核对后的子代理真实状态（已完成/失败/已中断/执行中）同步写回托管轮次卡片并推送 `item/updated`，
    /// 校验会话身份、历史头、子代理签名与活跃态防 TOCTOU，并同步刷新发现缓存签名避免缓存击穿。
    pub(super) async fn sync_live_subagent_card_statuses(
        &self,
        thread_id: &str,
        expected_native_id: &str,
        expected_edit_head: &str,
        expected_sig: u64,
        expected_active: bool,
        resolved: &[subagents::ResolvedSubagent],
    ) {
        if resolved.is_empty() || self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        let thread_id_owned = thread_id.to_owned();
        let expected_native_owned = expected_native_id.to_owned();
        let expected_head_owned = expected_edit_head.to_owned();
        let resolved_owned = resolved.to_vec();
        // 只读子代理状态回填可能受 rpcCancel 中止：把持锁落盘段连同发现缓存签名更新与 item/updated 广播
        // 放入同一独立不可取消任务中原子收尾，防止取消后其他端卡片永久卡在旧状态。
        let _ = tokio::spawn(async move {
            let (events, updated_sig) = {
                let mut events = Vec::new();
                let mut updated_sig = None;
                let mut saved = service.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(&thread_id_owned).filter(|conv| {
                    !conv.deleted
                        && conv.native_id == expected_native_owned
                        && conv.edit_history_head == expected_head_owned
                        && conv.active() == expected_active
                        && subagents::turns_subagent_signature(&conv.turns) == expected_sig
                }) {
                    let outcome = subagents::reconcile_turn_subagent_cards_with_changes(
                        &mut conv.turns,
                        &resolved_owned,
                    );
                    if outcome.persisted_any {
                        for &(t_idx, i_idx) in &outcome.visible_changes {
                            if let Some(turn) = conv.turns.get(t_idx)
                                && let Some(item) =
                                    turn["items"].as_array().and_then(|arr| arr.get(i_idx))
                            {
                                let clean =
                                    decorate_emitted_item(&thread_id_owned, &conv.native_id, item.clone());
                                events.push(json!({
                                    "method": "item/updated",
                                    "params": { "threadId": thread_id_owned, "turnId": turn["id"], "item": clean }
                                }));
                            }
                        }
                        updated_sig = Some(subagents::turns_subagent_signature(&conv.turns));
                        if !conv.active()
                            && service.is_accepting()
                            && let Ok(_gate) = service.lifecycle_gate.try_read()
                        {
                            let _ = service
                                .persist_locked(&mut saved, Some(&thread_id_owned))
                                .await;
                        }
                    }
                }
                (events, updated_sig)
            };
            if let Some(next_sig) = updated_sig {
                if let Some(entry) = service
                    .subagent_discovery_cache
                    .lock()
                    .await
                    .get_mut(&thread_id_owned)
                    && entry.parent_native_id == expected_native_owned
                    && entry.memory_subagents_sig == expected_sig
                {
                    entry.memory_subagents_sig = next_sig;
                }
            }
            for event in events {
                service.publish(event);
            }
        })
        .await;
    }

    /// 按会话合并去重的实时子代理卡片回填任务：入口同步登记去重并配 RAII Drop 清理，
    /// 容忍 ACP 完成事件与原生 `transcript.jsonl` 落盘间的短暂毫秒差；文件未增长时由扫描缓存 O(1) 跳过。
    fn spawn_live_subagent_bind(&self, thread_id: &str) {
        if !self.is_accepting() || self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let tid = thread_id.to_owned();
        {
            let mut binds = service.live_subagent_binds.lock().unwrap();
            if let Some(rerun) = binds.get_mut(&tid) {
                *rerun = true;
                return;
            }
            binds.insert(tid.clone(), false);
        }
        struct LiveBindGuard {
            service: Arc<Antigravity>,
            tid: String,
        }
        impl Drop for LiveBindGuard {
            fn drop(&mut self) {
                if let Ok(mut binds) = self.service.live_subagent_binds.lock() {
                    binds.remove(&self.tid);
                }
            }
        }
        handle.spawn(async move {
            let guard = LiveBindGuard {
                service: service.clone(),
                tid: tid.clone(),
            };
            const RETRY_DELAYS_MS: [u64; 4] = [0, 150, 450, 1000];
            loop {
                for &delay_ms in &RETRY_DELAYS_MS {
                    if !service.is_accepting() || service.deletions.confirmed_thread(&tid) {
                        break;
                    }
                    let has_pending = service.conversation(&tid).await.ok().is_some_and(|c| {
                        subagents::turns_have_completed_unbound_subagent_cards(
                            &c.turns,
                            c.effective_active_turn_id(),
                        )
                    });
                    if !has_pending {
                        break;
                    }
                    if delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    }
                    let _ = service
                        .backfill_unbound_subagents_from_transcript(&tid, None, true, true)
                        .await;
                    let still_pending = service.conversation(&tid).await.ok().is_some_and(|c| {
                        subagents::turns_have_completed_unbound_subagent_cards(
                            &c.turns,
                            c.effective_active_turn_id(),
                        )
                    });
                    if !still_pending {
                        break;
                    }
                }
                let should_rerun = {
                    let mut binds = service.live_subagent_binds.lock().unwrap();
                    if binds.get(&tid).copied() == Some(true)
                        && service.is_accepting()
                        && !service.deletions.confirmed_thread(&tid)
                    {
                        binds.insert(tid.clone(), false);
                        true
                    } else {
                        false
                    }
                };
                if !should_rerun {
                    break;
                }
            }
            drop(guard);
        });
    }

    async fn handle_incoming_request(
        &self,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        req: AcpIncomingRequest,
    ) {
        if req.method == "$/cancel_request" {
            let pending = self.requests.lock().await.get(thread_id).and_then(|requests|
                requests.iter().find(|(_, pending)| pending.rpc_id == req.id
                    && Arc::ptr_eq(&pending.runtime, runtime))
                    .map(|(id, pending)| (id.clone(), pending.clone())));
            if let Some((id, pending)) = pending {
                let _ = self.cancel_pending_request(thread_id, &id, &pending).await;
            }
            return;
        }
        if !matches!(req.method.as_str(), "session/request_permission" | "elicitation/create") {
            let _ = runtime
                .client
                .respond_error(
                    req.id,
                    -32601,
                    &format!("Elves ACP client does not support {}", req.method),
                )
                .await;
            return;
        }
        let request_id = format!("agy-req-{}", uuid::Uuid::new_v4());
        let kind = if req.method == "elicitation/create" {
            match elicitation::Form::parse(thread_id, &request_id, &runtime.native_session_id, &req.params) {
                Ok(form) => PendingRequestKind::Form(form),
                Err(failure) => {
                    let _ = runtime.client.respond_error(req.id, -32602, &failure.message).await;
                    return;
                }
            }
        } else {
            PendingRequestKind::Permission(projection::map_permission_request(thread_id, &request_id, &req.params))
        };
        // 同一原生连接重放同一 RPC 时复用已有表单，不能清空草稿或重复答复。
        if self.requests.lock().await.get(thread_id).is_some_and(|requests|
            requests.values().any(|pending| pending.rpc_id == req.id && Arc::ptr_eq(&pending.runtime, runtime))) {
            return;
        }
        let turn_id = self.conversation(thread_id).await.ok().and_then(|c| {
            c.effective_active_turn_id()
                .map(str::to_owned)
                .or_else(|| c.turns.last().and_then(|turn| turn["id"].as_str()).map(str::to_owned))
        });
        if let Some(turn_id) = &turn_id {
            self.confirm_matching_turn_message(thread_id, turn_id, Some(&runtime.native_session_id), "approval_or_form").await;
        }
        let request_id_key = request_id.clone();
        self.requests
            .lock()
            .await
            .entry(thread_id.to_owned())
            .or_default()
            .insert(
                request_id,
                PendingRequest {
                    rpc_id: req.id,
                    runtime: runtime.clone(),
                    turn_id: turn_id.clone(),
                    response_gate: Arc::new(Mutex::new(())),
                    kind,
                },
            );
        // 用户要求停止以原生结果为准；取消通知之后迟到的审批也须答复取消，不能让原生轮次继续等用户。
        // 受管轮次仍在途时按原轮次 `_stopRequested`/终态判定；非受管状态下，已进入被动唤醒只看独立 `stop_requested`，
        // 尚未收到 updates 激活帧时仅在手动停止后的短冷却窗内取消，绝不因历史 400 failed 末轮误取消新一轮 Reactive Wakeup 审批。
        let now = now_ms();
        let should_cancel = |c: &Conversation| {
            if c.active_turn_id.is_some() {
                return c.turns.iter().any(|turn| {
                    turn_id.as_deref().is_some_and(|id| turn["id"] == id)
                        && (turn["_stopRequested"] == true
                            || matches!(turn["status"].as_str(), Some("interrupted" | "failed")))
                });
            }
            if c.passive_wakeup.is_active() {
                return c.passive_wakeup.stop_requested;
            }
            c.passive_wakeup.in_post_stop_cooldown(now)
        };
        let mut cancelled_incoming = false;
        if self.conversation(thread_id).await.is_ok_and(|c| should_cancel(&c)) {
            let lock = self.lock(thread_id).await;
            let _guard = lock.lock().await;
            let current = self.runtimes.lock().await.get(thread_id).cloned();
            if current.is_some_and(|rt| Arc::ptr_eq(&rt, runtime))
                && self.conversation(thread_id).await.is_ok_and(|c| should_cancel(&c))
            {
                cancelled_incoming = true;
                if let Err(failure) = self.cancel_turn_requests(thread_id, runtime, turn_id.as_deref()).await {
                    // 写入失败保留审批和执行状态；现有等待提示仍可操作，不伪造取消完成。
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "harness.antigravity_cancel_permission_failed",
                        json!({"threadId":thread_id,"error":failure.to_string()}),
                    );
                }
            }
        }
        if !cancelled_incoming {
            // 若存活 ACP 在空闲态抢先经 requests 通道发来合法审批/提问（早于 updates 通道的 tool_call），
            // 在 saved 锁内二次核对连接仍存活且仍为当前连接、本请求未被并发 stop/cancel 移除且未落入最新停止冷却窗，
            // 再拉起被动活跃态或刷新看门狗，彻底杜绝已停/死连接幽灵复活 60s。
            let passive_gen = {
                let mut saved = self.saved.lock().await;
                let fresh_now = now_ms();
                let still_valid_live = runtime.client.is_live()
                    && self
                        .runtimes
                        .lock()
                        .await
                        .get(thread_id)
                        .is_some_and(|cur| Arc::ptr_eq(cur, runtime))
                    && self
                        .requests
                        .lock()
                        .await
                        .get(thread_id)
                        .is_some_and(|map| map.contains_key(&request_id_key));
                if still_valid_live
                    && let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted)
                    && c.active_turn_id.is_none()
                    && !c.compacting()
                {
                    if !c.passive_wakeup.is_active() {
                        if !c.passive_wakeup.in_post_stop_cooldown(fresh_now)
                            && let Some(tid_str) = turn_id.as_deref().filter(|s| !s.is_empty())
                        {
                            c.passive_wakeup.on_enter_passive_wave();
                            c.passive_wakeup.turn_id = Some(tid_str.to_owned());
                            c.passive_wakeup.started_at_ms = Some(fresh_now);
                            c.passive_wakeup.stop_requested = false;
                            c.passive_wakeup.stop_deadline_ms = None;
                            c.passive_wakeup.recent_stopped_at_ms = None;
                            c.passive_wakeup.baseline_tail = c.passive_wakeup.effective_baseline(
                                c.local_transcript_mtime_ms,
                                c.local_transcript_len,
                            );
                            let settle_gen = self.bump_passive_settle_gen(thread_id);
                            let ev = json!({
                                "method": "thread/status/changed",
                                "params": {
                                    "threadId": thread_id,
                                    "status": { "type": "active" },
                                    "passiveActiveTurnId": tid_str,
                                    "passiveStartedAtMs": fresh_now,
                                }
                            });
                            saved.publish_now();
                            self.publish(ev);
                            Some(settle_gen)
                        } else {
                            None
                        }
                    } else if !c.passive_wakeup.stop_requested {
                        Some(self.bump_passive_settle_gen(thread_id))
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(settle_gen) = passive_gen {
                self.spawn_passive_settle(thread_id, settle_gen, PassiveSettleMode::ActivityWatchdog);
            }
        }
        self.requests_changed(thread_id).await;
    }

    async fn has_pending_form(&self, thread_id: &str) -> bool {
        if self.requests.lock().await.get(thread_id).is_some_and(|requests| requests.values().any(PendingRequest::is_form)) {
            return true;
        }
        // 原生请求可能已收帧、业务登记仍在等待落盘；此时同样禁止派发普通消息。
        let runtime = self.runtimes.lock().await.get(thread_id).cloned();
        if let Some(runtime) = runtime {
            runtime.client.is_live() && runtime.client.has_pending_elicitation().await
        } else { false }
    }

    async fn pending_request_exists(&self, thread_id: &str, id: &str, pending: &PendingRequest) -> bool {
        self.requests.lock().await.get(thread_id).and_then(|requests| requests.get(id))
            .is_some_and(|current| current.rpc_id == pending.rpc_id && Arc::ptr_eq(&current.runtime, &pending.runtime))
    }

    async fn cancel_pending_request(&self, thread_id: &str, id: &str, pending: &PendingRequest) -> anyhow::Result<()> {
        let _response = pending.response_gate.lock().await;
        if !self.pending_request_exists(thread_id, id, pending).await { return Ok(()); }
        pending.runtime.client.respond_result(pending.rpc_id.clone(), pending.cancelled_response()).await?;
        // 严格遵守全局锁序 `saved -> requests / passive_settle_gen`：
        // 若 Agent 经 `$/cancel_request` 主动取消被动唤醒中的待处理请求（非用户手动停止），
        // 在移除请求前先原子递增 passive_settle_gen 并重挂看门狗，防止旧周期看门狗趁 requests 变空瞬间误判空闲。
        let passive_gen = {
            let saved = self.saved.lock().await;
            let next_gen = saved.conversations.get(thread_id).and_then(|conv| {
                (conv.active_turn_id.is_none()
                    && conv.passive_wakeup.is_active()
                    && !conv.passive_wakeup.stop_requested)
                    .then(|| self.bump_passive_settle_gen(thread_id))
            });
            if let Some(requests) = self.requests.lock().await.get_mut(thread_id) {
                requests.remove(id);
            }
            next_gen
        };
        if let Some(settle_gen) = passive_gen {
            self.spawn_passive_settle(thread_id, settle_gen, PassiveSettleMode::ActivityWatchdog);
        }
        self.publish(json!({"method":"serverRequest/resolved","params":{"threadId":thread_id,"requestId":id}}));
        self.requests_changed(thread_id).await;
        Ok(())
    }

    async fn expire_runtime_requests(&self, thread_id: &str, runtime: &Arc<ActiveRuntime>) {
        // 断开的旧连接只撤销自己的表单，不能删除重连后新建的问题，也不能把旧答复交给新进程。
        let changed = {
            let mut requests = self.requests.lock().await;
            if let Some(requests) = requests.get_mut(thread_id) {
                let before = requests.len();
                requests.retain(|_, pending| !Arc::ptr_eq(&pending.runtime, runtime));
                before != requests.len()
            } else { false }
        };
        if changed { self.requests_changed(thread_id).await; }
    }

    async fn cancel_pending_permissions(
        &self,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
    ) -> anyhow::Result<()> {
        // 调用方持有会话操作锁，与用户答复、停止及迟到审批串行，避免同一 RPC 被重复答复。
        let pending = self.requests.lock().await.get(thread_id).cloned().unwrap_or_default();
        for (request_id, request) in pending {
            if !Arc::ptr_eq(&request.runtime, runtime) { continue; }
            self.cancel_pending_request(thread_id, &request_id, &request).await.map_err(|failure| {
                let mut error = ApiError::new(
                    503, format!("Antigravity 取消审批失败，停止结果待确认：{failure}"),
                );
                error.outcome_unknown = true;
                error
            })?;
        }
        self.requests_changed(thread_id).await;
        Ok(())
    }

    async fn cancel_turn_requests(&self, thread_id: &str, runtime: &Arc<ActiveRuntime>, turn_id: Option<&str>) -> anyhow::Result<()> {
        let pending = self.requests.lock().await.get(thread_id).cloned().unwrap_or_default();
        for (id, request) in pending {
            if Arc::ptr_eq(&request.runtime, runtime) && request.turn_id.as_deref() == turn_id {
                self.cancel_pending_request(thread_id, &id, &request).await?;
            }
        }
        Ok(())
    }

    async fn requests_changed(&self, thread_id: &str) {
        let rev = self.request_revision.fetch_add(1, Ordering::AcqRel) + 1;
        let list: Vec<Value> = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .map(|map| map.values().map(|p| p.view().clone()).collect())
            .unwrap_or_default();
        self.publish(json!({
            "method": "remote/requestsChanged",
            "params": {
                "threadId": thread_id,
                "requests": list,
                "requestsEpoch": self.epoch,
                "requestsRevision": rev,
            }
        }));
    }

    async fn queue_changed(&self, thread_id: &str) {
        if let Ok(snapshot) = self.queue(thread_id).await {
            self.publish(json!({
                "method": "thread/queue/changed",
                "params": snapshot,
            }));
        }
    }

    async fn apply_acp_options(
        runtime: &Arc<ActiveRuntime>,
        c: &mut Conversation,
        payload: &Value,
    ) -> anyhow::Result<()> {
        let _apply_stage = crate::send_timing::stage("agyApplyOptionsMs");
        // 先校验无限制模式与当前存活连接的启动参数是否兼容，避免后续报 409 前先半途篡改模型/思考深度。
        if let Some(mode) = payload["permissionMode"]
            .as_str()
            .or(c.permission_mode.as_deref())
            .map(str::trim)
            .filter(|s| matches!(*s, "default" | "accept-edits" | "auto" | "bypassPermissions"))
            && (mode == "bypassPermissions") != runtime.dangerously_skip_permissions
        {
            return Err(error(409, "权限模式将在当前任务结束并重新连接后生效"));
        }
        if let Some(restore) = c.compaction_model_restore.take() {
            // 若上次手动压缩切模型后尚未切回（例如服务重启或连接中断），下次发送前先按原模型恢复。
            if c.model.is_empty() && !restore.original_model.is_empty() {
                c.model = restore.original_model;
            }
            if c.effort.is_empty() && !restore.original_effort.is_empty() {
                c.effort = restore.original_effort;
            }
        }
        let saved_effort = c.effort.clone();
        let mut restore_effort = true;
        if let Some(model) = payload["model"]
            .as_str()
            .or_else(|| (!c.model.is_empty()).then_some(c.model.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let changing_model = model != c.model;
            let updated = {
                let _stage = crate::send_timing::stage("agySetModelMs");
                runtime
                    .client
                    .session_set_config_option(&runtime.native_session_id, "model", model)
                    .await?
            };
            c.model = model.to_owned();
            // 更换模型后采用该模型实际返回的默认思考深度；无 thought_level 的模型不能继承旧模型等级。
            restore_effort = !changing_model;
            if let Some(options) = updated["configOptions"].as_array() {
                let thought = options.iter().find(|o| o["id"] == "thought_level" || o["category"] == "thought_level");
                c.effort = thought.and_then(|o| o["currentValue"].as_str()).unwrap_or("").to_owned();
                restore_effort &= thought.is_some();
            } else if changing_model {
                c.effort.clear();
            }
        }
        if let Some(effort) = payload["reasoningEffort"]
            .as_str()
            .or_else(|| (restore_effort && !saved_effort.is_empty()).then_some(saved_effort.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            // 用户选择必须以原生成功回执为准；重连后也重新应用，不能拿本地保存值当作实际状态。
            let _stage = crate::send_timing::stage("agySetEffortMs");
            runtime
                .client
                .session_set_config_option(&runtime.native_session_id, "thought_level", effort)
                .await?;
            c.effort = effort.to_owned();
        }
        if let Some(mode) = payload["permissionMode"]
            .as_str()
            .or(c.permission_mode.as_deref())
            .map(str::trim)
            .filter(|s| matches!(*s, "default" | "accept-edits" | "auto" | "bypassPermissions"))
        {
            // 无限制模式由启动参数 `--dangerously-skip-permissions` 控制，不调用 session/set_mode 发送非原生值。
            if (mode == "bypassPermissions") != runtime.dangerously_skip_permissions {
                return Err(error(409, "权限模式将在当前任务结束并重新连接后生效"));
            }
            if mode != "bypassPermissions" {
                let _stage = crate::send_timing::stage("agySetModeMs");
                Self::set_native_mode(runtime, mode).await?;
            }
            c.permission_mode = Some(mode.to_owned());
            c.permission_revision += 1;
        }
        Ok(())
    }

    async fn set_native_mode(runtime: &ActiveRuntime, mode: &str) -> anyhow::Result<()> {
        match runtime.client.session_set_mode(&runtime.native_session_id, mode).await {
            Ok(_) => Ok(()),
            // 只对官方未实现的设置入口使用另一个公开入口；参数拒绝、登录或连接失败必须原样返回。
            Err(err) if err.downcast_ref::<ApiError>().is_some_and(|e| e.code == 501) => {
                runtime.client.session_set_config_option(&runtime.native_session_id, "mode", mode).await?;
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    /// 存活 ACP 连接收到 agy 1.5.20/1.5.23 `-32002`（会话不存在）时，在严格 `saved -> requests -> runtimes` 锁序下
    /// 仅当该连接仍为当前登记句柄且无活跃执行/待处理审批时摘除并关闭，防止失效 sessionId 持续污染后续操作。
    async fn evict_stale_runtime_on_missing_session(
        &self,
        id: &str,
        runtime: &Arc<ActiveRuntime>,
    ) {
        let evicted = {
            let saved = self.saved.lock().await;
            let is_active = saved
                .conversations
                .get(id)
                .is_some_and(|conv| conv.active() || conv.compacting());
            let has_requests = self
                .requests
                .lock()
                .await
                .get(id)
                .is_some_and(|map| !map.is_empty());
            if !is_active && !has_requests {
                let mut runtimes = self.runtimes.lock().await;
                if runtimes
                    .get(id)
                    .is_some_and(|current| Arc::ptr_eq(current, runtime))
                {
                    runtimes.remove(id)
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(old_rt) = evicted {
            old_rt.client.close().await;
        }
    }

    async fn restore_acp_options(
        runtime: &Arc<ActiveRuntime>,
        prev_model: &str,
        prev_effort: &str,
        prev_mode: Option<&str>,
        applied: &Conversation,
    ) {
        if !prev_model.is_empty() && prev_model != applied.model {
            let _ = runtime
                .client
                .session_set_config_option(&runtime.native_session_id, "model", prev_model)
                .await;
        }
        if !prev_effort.is_empty() && (prev_effort != applied.effort || prev_model != applied.model) {
            let _ = runtime
                .client
                .session_set_config_option(&runtime.native_session_id, "thought_level", prev_effort)
                .await;
        }
        if let Some(mode) = prev_mode
            && mode != "bypassPermissions"
            && Some(mode) != applied.permission_mode.as_deref()
        {
            let _ = Self::set_native_mode(runtime, mode).await;
        }
    }

    async fn save_options(&self, c: &Conversation) -> anyhow::Result<()> {
        let mut saved = self.saved.lock().await;
        let current = saved.conversations.get_mut(&c.id)
            .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
        current.model = c.model.clone();
        current.effort = c.effort.clone();
        current.permission_mode = c.permission_mode.clone();
        current.permission_revision = c.permission_revision;
        current.compaction_model_restore = c.compaction_model_restore.clone();
        self.persist_locked(&mut saved, None).await
    }

    /// 经官方 ACP `/compact` 执行 Antigravity 手动上下文压缩：
    /// 仅在空闲时按实例「压缩模型」策略临时切换模型，压缩完成后无论成功、取消或失败均自动切回原模型。
    async fn start_compaction(
        self: &Arc<Self>,
        thread_id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let mut c = self.conversation(thread_id).await?;
        if c.compacting() {
            return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
        }
        if c.active() {
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        self.sync_local_transcript_before_write(thread_id).await;
        c = self.conversation(thread_id).await?;
        if c.compacting() {
            return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
        }
        if c.active() {
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        let (runtime, _) = self.ensure_runtime(&c, false).await?;
        c = self.conversation(thread_id).await?;
        if c.compacting() {
            return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
        }
        if c.active() {
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        // 确保原会话模型与残留的恢复状态先就位。
        let (prev_model, prev_effort, prev_mode) = (
            c.model.clone(),
            c.effort.clone(),
            c.permission_mode.clone(),
        );
        if let Err(err) = Self::apply_acp_options(&runtime, &mut c, payload).await {
            if acp::is_session_not_found(&err) {
                self.evict_stale_runtime_on_missing_session(thread_id, &runtime)
                    .await;
            }
            return Err(err);
        }
        let mut settings_changed = false;
        let active_after_options = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.compacting() || conv.active() {
                true
            } else {
                settings_changed = conv.model != c.model || conv.effort != c.effort;
                conv.model = c.model.clone();
                conv.effort = c.effort.clone();
                conv.permission_mode = c.permission_mode.clone();
                conv.permission_revision = c.permission_revision;
                conv.compaction_model_restore = c.compaction_model_restore.clone();
                self.persist_locked(&mut saved, None).await?;
                false
            }
        };
        if active_after_options {
            Self::restore_acp_options(
                &runtime,
                &prev_model,
                &prev_effort,
                prev_mode.as_deref(),
                &c,
            )
            .await;
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        if settings_changed {
            // 手动压缩前顺带应用了输入区新选的模型或思考深度时，同步广播给各客户端刷新模型按钮（含排队压缩出队场景）。
            self.publish(json!({
                "method": "thread/settings/updated",
                "params": {
                    "threadId": thread_id,
                    "model": c.model,
                    "reasoningEffort": c.effort,
                }
            }));
        }

        let original_model = c.model.clone();
        let original_effort = c.effort.clone();
        let mut actual_model = original_model.clone();
        let mut switched_restore: Option<CompactionModelRestore> = None;

        // 用户要求仅在手动压缩时按策略临时切换压缩模型；执行中由原生自动压缩处理，不走此逻辑。
        if let Ok(pref) = super::instance_settings::compaction_model_preference(
            &self.directory,
            &c.config.instance_id(),
        ) && pref.enabled && pref.model.is_some()
        {
            let cache_valid = pref.needs_cache_check(&original_model)
                && super::session_metrics::cache_is_valid(
                    &self.session_metrics(thread_id).await.unwrap_or(Value::Null), &original_model, now_ms());
            if let Some(target_model) = super::instance_settings::resolve_manual_compaction_model(
                &pref,
                &original_model,
                cache_valid,
            ) {
                let restore = CompactionModelRestore {
                    original_model: original_model.clone(),
                    original_effort: original_effort.clone(),
                    compaction_model: target_model.clone(),
                };
                {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(thread_id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    if conv.compacting() {
                        return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
                    }
                    if conv.active() {
                        return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
                    }
                    conv.compaction_model_restore = Some(restore.clone());
                    self.persist_locked(&mut saved, None).await?;
                }
                if let Err(failure) = runtime
                    .client
                    .session_set_config_option(&runtime.native_session_id, "model", &target_model)
                    .await
                {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(thread_id) {
                        conv.compaction_model_restore = None;
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                    drop(saved);
                    if acp::is_session_not_found(&failure) {
                        self.evict_stale_runtime_on_missing_session(thread_id, &runtime)
                            .await;
                    }
                    // 压缩准备被原生拒绝时同样返回实例原文，不在错误前后追加说明。
                    return Err(failure);
                }
                actual_model = target_model;
                switched_restore = Some(restore);
            }
        }

        let now = now_ms();
        let turn_id = format!("agy-compact-turn-{}", uuid::Uuid::new_v4());
        let item_id = format!("agy-compact-{}", uuid::Uuid::new_v4());
        let mut item = json!({
            "id": item_id,
            "type": "contextCompaction",
            "backend": "antigravity",
            "status": "inProgress",
            "completed": false,
            "source": "manual",
            "startedAtMs": now,
            "recordedAtMs": now,
            "remoteInlineEvent": true,
            "remoteCompactionLifecycle": true,
        });
        crate::compaction_facts::set_model(&mut item, Some(&actual_model),
            if switched_restore.is_some() { "specified" } else { "inferred" });
        let turn = json!({
            "id": turn_id,
            "status": "inProgress",
            "turnStartedAtMs": now,
            "startedAt": now,
            "items": [item.clone()],
        });
        let compaction_state = json!({
            "state": "running",
            "turnId": turn_id,
            "itemId": item_id,
        });
        let abort_compaction_due_to_active = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.compacting() || conv.active() {
                true
            } else {
                conv.turns.push(turn.clone());
                conv.active_turn_id = Some(turn_id.clone());
                let prev_mtime = conv.local_transcript_mtime_ms;
                let prev_len = conv.local_transcript_len;
                conv.passive_wakeup
                    .mark_dirty_for_new_work(prev_mtime, prev_len);
                // 失效持久化到 DB 的旧轮水位（运行期同源水位已保留在 passive_wakeup 中），
                // 避免服务重启且冷启动预读返回 Unknown 时误将更早轮次的水位当作最新基线造成 Fail-Open。
                conv.local_transcript_mtime_ms = 0;
                conv.local_transcript_len = 0;
                let _ = self.bump_passive_settle_gen(thread_id);
                conv.compaction = compaction_state.clone();
                conv.updated_at = now;
                conv.edit_history_head = format!("agy-head-{}", conv.turns.len());
                self.persist_locked(&mut saved, Some(thread_id)).await?;
                // 在释放 saved 写锁前同步发布快照与 turn/started / item/started，确保与后续流式帧和被动唤醒严格按提交序串行。
                saved.publish_now();
                self.publish(json!({
                    "method": "turn/started",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "turn": turn,
                        "startedAtMs": now,
                    }
                }));
                self.publish(json!({
                    "method": "item/started",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "item": item,
                    }
                }));
                false
            }
        };
        if abort_compaction_due_to_active {
            // 与 finish_compaction 对齐：必须先切回原模型/思考深度并确认成功（或连接已断开重连后会重设）再清除 compaction_model_restore。
            if let Some(restore) = switched_restore {
                let mut restored_cleanly = restore.original_model.is_empty() || !runtime.client.is_live();
                if !restore.original_model.is_empty() && runtime.client.is_live() {
                    if let Ok(updated) = runtime
                        .client
                        .session_set_config_option(
                            &runtime.native_session_id,
                            "model",
                            &restore.original_model,
                        )
                        .await
                    {
                        let supports_thought = updated["configOptions"]
                            .as_array()
                            .is_some_and(|opts| {
                                opts.iter().any(|o| {
                                    o["id"] == "thought_level" || o["category"] == "thought_level"
                                })
                            });
                        if supports_thought && !restore.original_effort.is_empty() {
                            let _ = runtime
                                .client
                                .session_set_config_option(
                                    &runtime.native_session_id,
                                    "thought_level",
                                    &restore.original_effort,
                                )
                                .await;
                        }
                        restored_cleanly = true;
                    }
                }
                if restored_cleanly {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(thread_id)
                        && conv.compaction_model_restore.as_ref() == Some(&restore)
                    {
                        conv.compaction_model_restore = None;
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                }
            }
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }

        let service = self.clone();
        let tid = thread_id.to_owned();
        let active_turn_id = turn_id.clone();
        let active_item_id = item_id.clone();
        let rt = runtime.clone();
        tokio::spawn(async move {
            let clock = Instant::now();
            let prompt_res = rt
                .client
                .session_prompt(
                    &rt.native_session_id,
                    vec![json!({ "type": "text", "text": "/compact" })],
                )
                .await;
            let session_missing = prompt_res
                .as_ref()
                .err()
                .is_some_and(acp::is_session_not_found);
            service
                .finish_compaction(
                    &tid,
                    &active_turn_id,
                    &active_item_id,
                    &rt,
                    switched_restore,
                    now_ms(),
                    clock.elapsed().as_millis() as u64,
                    prompt_res,
                )
                .await;
            if session_missing {
                service
                    .evict_stale_runtime_on_missing_session(&tid, &rt)
                    .await;
            }
        });

        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "backend": "antigravity",
            "compaction": compaction_state,
            "model": original_model,
            "reasoningEffort": original_effort,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_compaction(
        &self,
        thread_id: &str,
        turn_id: &str,
        item_id: &str,
        runtime: &Arc<ActiveRuntime>,
        restore: Option<CompactionModelRestore>,
        now: u64,
        duration_ms: u64,
        result: anyhow::Result<Value>,
    ) {
        // 时间和型号绑定本次 /compact。ACP 返回即停表，不把恢复会话模型的时间算入压缩。
        let reported_duration = result.as_ref().ok().and_then(|r| r["durationMs"].as_u64());
        let reported_model = result.as_ref().ok().and_then(|r| r["compactionModel"].as_str().or_else(|| r["model"].as_str()))
            .and_then(crate::compaction_facts::model).map(str::to_owned);
        let mut restored_cleanly = restore.is_none();
        if let Some(restore) = &restore {
            if !restore.original_model.is_empty() && runtime.client.is_live() {
                match runtime
                    .client
                    .session_set_config_option(
                        &runtime.native_session_id,
                        "model",
                        &restore.original_model,
                    )
                    .await
                {
                    Ok(updated) => {
                        let supports_thought = updated["configOptions"]
                            .as_array()
                            .is_some_and(|opts| {
                                opts.iter().any(|o| {
                                    o["id"] == "thought_level" || o["category"] == "thought_level"
                                })
                            });
                        if supports_thought && !restore.original_effort.is_empty() {
                            let _ = runtime
                                .client
                                .session_set_config_option(
                                    &runtime.native_session_id,
                                    "thought_level",
                                    &restore.original_effort,
                                )
                                .await;
                        }
                        restored_cleanly = true;
                    }
                    Err(failure) => {
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "remote_access.antigravity_compaction_model_restore_failed",
                            json!({"threadId": thread_id, "model": restore.original_model, "error": format!("{failure:#}")}),
                        );
                    }
                }
            }
        }

        let (status, error_obj, failed, interrupted, prompt_usage) = match result {
            Ok(value) => {
                let stop = value["stopReason"].as_str().unwrap_or("end_turn");
                let usage = value.get("usage").filter(|u| u.is_object()).cloned();
                if matches!(stop, "cancelled" | "canceled") {
                    ("interrupted", Value::Null, false, true, usage)
                } else {
                    ("completed", Value::Null, false, false, usage)
                }
            }
            Err(err) => (
                "failed",
                // 压缩与普通发送共用原生错误投影，保留原文及扩展详情，不退回统一限额模板。
                acp::turn_error(&err),
                true,
                false,
                None,
            ),
        };

        let token_usage_event = {
            let mut saved = self.saved.lock().await;
            let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted) else {
                return;
            };
            if restored_cleanly {
                c.compaction_model_restore = None;
            }
            if c.active_turn_id.as_deref() == Some(turn_id) {
                c.active_turn_id = None;
            }
            c.compaction = json!({ "state": "idle" });
            let mut usage_ev = None;
            // 手动 `/compact` 的 PromptResponse.usage 是压缩摘要调用本身的输入输出（压缩前规模），
            // 不能覆写上下文占用；仅当原生明确携带单次上下文占用（used）或窗口容量（size）时才合并。
            if let Some(ref u) = prompt_usage
                && let Some(normalized) = projection::normalize_context_usage_from_prompt(u)
            {
                let mut merged = projection::merge_token_usage(&c.token_usage, &normalized, &c.model);
                if restore.is_some() && !c.token_usage["modelContextWindow"].is_null() {
                    merged["modelContextWindow"] = c.token_usage["modelContextWindow"].clone();
                    merged["modelContextWindowSource"] =
                        c.token_usage["modelContextWindowSource"].clone();
                }
                c.token_usage = merged.clone();
                usage_ev = Some((merged, c.model.clone(), c.config.instance_id()));
            }
            let mut item_snapshot = Value::Null;
            let mut turn_snapshot = Value::Null;
            let mut stop_requested = false;
            if let Some(turn) = c.turns.iter_mut().find(|t| t["id"] == turn_id) {
                stop_requested = turn["_stopRequested"] == true;
                turn.as_object_mut().unwrap().remove("_stopRequested");
                turn["status"] = json!(status);
                turn["turnCompletedAtMs"] = json!(now);
                turn["completedAt"] = json!(now);
                if !error_obj.is_null() {
                    turn["error"] = error_obj;
                }
                if let Some(items) = turn["items"].as_array_mut()
                    && let Some(item) = items.iter_mut().find(|it| it["id"] == item_id)
                {
                    item["status"] = json!(status);
                    item["completed"] = json!(true);
                    item["completedAtMs"] = json!(now);
                    item["recordedAtMs"] = json!(now);
                    if let Some(ms) = reported_duration.or_else(|| (duration_ms > 0).then_some(duration_ms)) {
                        item["durationMs"] = json!(ms);
                        item["compactionDurationSource"] = json!(if reported_duration.is_some() { "native" } else { "observed" });
                    }
                    crate::compaction_facts::set_model(item, reported_model.as_deref(), "native");
                    if !failed && !interrupted && let Some(u) = &prompt_usage {
                        // ACP inputTokens 与缓存读取互斥；缺失不补零，更不能拿本轮或前一轮的用量作前后容量。
                          if let Some(input) = transcript_metrics::input(u) { item["summaryInputTokens"] = json!(input); }
                        if let Some(output) = u["outputTokens"].as_u64() { item["summaryOutputTokens"] = json!(output); }
                    }
                    item_snapshot = item.clone();
                }
                turn_snapshot = turn.clone();
            }
            c.updated_at = now;
            if interrupted || stop_requested {
                // 使用释放 active_turn_id 当下的新鲜时间戳而非切回压缩模型前的旧 now，避免模型恢复耗时提前耗尽冷却窗。
                c.passive_wakeup.recent_stopped_at_ms = Some(now_ms());
            }
            if failed || interrupted {
                c.remote_queue.pause_for_error(
                    turn_id,
                    "压缩未确认完成，后续操作已暂停；请核对后手动重试",
                );
            }
            let displayed = if turn_snapshot.is_object() {
                c.displayed_turn(&turn_snapshot)
            } else {
                Value::Null
            };
            let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            // 在释放 saved 写锁前同步发布快照与压缩完成事件，确保紧随其后的被动唤醒 thread/status/changed(active) 绝不抢先到达。
            saved.publish_now();
            if item_snapshot.is_object() {
                self.publish(json!({
                    "method": "item/completed",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "item": item_snapshot,
                    }
                }));
            }
            if displayed.is_object() {
                self.publish(json!({
                    "method": "turn/completed",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "turn": displayed,
                        "completedAtMs": now,
                    }
                }));
            }
            usage_ev
        };

        if let Some((usage, model, inst_id)) = token_usage_event {
            let effective = projection::apply_configured_context_window(
                &usage,
                &model,
                self.configured_context_window(&inst_id),
            );
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": effective }
            }));
        }
        self.spawn_capture_idle_transcript_tail(thread_id);
        self.queue_changed(thread_id).await;
    }

    /// 创建新 Antigravity 会话并发送首条消息（或首条目标）。
    pub(crate) async fn create_in(
        self: &Arc<Self>,
        config: EnvConfig,
        payload: &Value,
        cwd: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(self.is_accepting(), "远程服务正在关闭，Antigravity 操作尚未派发");
        config.validate()?;
        crate::send_timing::set_cold_start(true);
        crate::send_timing::set_instance_id(&config.instance_id());
        authorization.check().await?;

        let goal_mode = payload["goalMode"] == true;
        let resolved_cwd = if cwd.is_empty() {
            if config.is_local() {
                let dir = self.directory.join("antigravity-workspaces");
                std::fs::create_dir_all(&dir)?;
                dir.to_string_lossy().into_owned()
            } else {
                String::new()
            }
        } else {
            cwd.to_owned()
        };
        let typed_goal_input = if goal_mode {
            Some(extract_antigravity_goal_input(payload)?)
        } else {
            match parse_antigravity_goal_prompt(payload) {
                Some(AgyGoalCommand::UnsupportedControl) => {
                    return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                }
                Some(AgyGoalCommand::Set(objective)) => Some((objective, String::new())),
                None => None,
            }
        };
        let mut confirmed_goal_support = self.cached_goal_support(&config, &resolved_cwd).await;
        if goal_mode {
            let supported = self
                .native_goal_supported(&config, &resolved_cwd, confirmed_goal_support)
                .await;
            confirmed_goal_support = Some(supported);
            if !supported {
                return Err(error(409, AGY_GOAL_UNAVAILABLE_MSG));
            }
        }
        let linux_cwd = {
            let _stage = crate::send_timing::stage("agyLinuxCwdMs");
            Self::linux_cwd(&config, &resolved_cwd).await?
        };
        let now = now_ms();
        // 用户要求附件路径不进入会话标题；默认标题只使用暂存路径拼接前的用户原文。
        let prompt_preview = crate::queue_input::prompt(payload)
            .as_str()
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(36)
            .collect::<String>();
        let inst_id = config.instance_id();
        let mut effective_payload = payload.clone();
        if effective_payload["permissionMode"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
            && let Ok(default_mode) =
                super::instance_settings::antigravity_default_permission_mode(&self.directory, &inst_id)
            && !default_mode.is_empty()
            && default_mode != "default"
        {
            effective_payload["permissionMode"] = json!(default_mode);
        }
        let temp_conv = Conversation {
            backend: antigravity_backend(),
            id: format!("antigravity-pending-{}", uuid::Uuid::new_v4()),
            native_id: String::new(),
            project_id: payload["projectId"].clone(),
            cwd: resolved_cwd.clone(),
            linux_cwd: linux_cwd.clone(),
            config: config.clone(),
            title: if prompt_preview.is_empty() {
                "Antigravity 会话".into()
            } else {
                prompt_preview
            },
            model: String::new(),
            effort: String::new(),
            permission_mode: effective_payload["permissionMode"].as_str().map(str::to_owned),
            permission_revision: u64::from(effective_payload["permissionMode"].is_string()),
            available_modes: vec![
                "default".into(),
                "accept-edits".into(),
                "auto".into(),
                "plan".into(),
            ],
            created_at: now,
            updated_at: now,
            pinned: false,
            unread: false,
            deleted: false,
            discovered: false,
            history_loaded: true,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: 0,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            edit_history_head: "agy-head-0".into(),
            token_usage: Value::Null,
            goal: Value::Null,
            supports_native_goal: None,
            supports_native_fork: None,
            forked_from: None,
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::new_without_transcript(),
            compaction: json!({ "state": "idle" }),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            turns: SharedTurns::default(),
        };

        let (runtime, setup, mut channels, mut initial_commands) = {
            let _stage = crate::send_timing::stage("agyEnsureRuntimeMs");
            self.start_runtime(&temp_conv, true).await?
        };
        // 冷启动直接手打 `/goal <objective>` 创建新会话时，若握手期尚未收到 available_commands_update，
        // 在挂载泵前短暂等待该帧（最多 500ms），避免漏挂首轮只读目标条或额外再起一个探测进程；
        // 期间收到的其他 session/update 帧完整暂存并在挂载泵时按序重放，绝不丢帧。
        let mut buffered_updates: Vec<Value> = Vec::new();
        if initial_commands.is_none()
            && !goal_mode
            && typed_goal_input.is_some()
            && confirmed_goal_support.is_none()
        {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
            while let Ok(Some(frame)) =
                tokio::time::timeout_at(deadline, channels.updates.recv()).await
            {
                if frame["method"] == "session/update" {
                    let update = &frame["params"]["update"];
                    if update["sessionUpdate"] == "available_commands_update"
                        && let Some(list) = update["availableCommands"].as_array()
                    {
                        initial_commands = Some((
                            projection::normalize_available_commands(list),
                            projection::has_native_goal_command(list),
                        ));
                        break;
                    }
                }
                buffered_updates.push(frame);
            }
        }
        if let Some((commands, supports_goal)) = initial_commands {
            let cache_key = (
                inst_id.clone(),
                Self::command_catalog_cwd_key(&config, &resolved_cwd),
            );
            self.command_catalogs.lock().await.insert(
                cache_key,
                CachedCommands {
                    at: Instant::now(),
                    commands,
                    supports_native_goal: Some(supports_goal),
                },
            );
            confirmed_goal_support = Some(supports_goal);
        }
        let native_id = runtime.native_session_id.clone();
        let id = format!("antigravity-{native_id}");
        crate::send_timing::set_thread_id(&id);

        let models_view = projection::normalize_models_from_setup(&setup);
        let mut c = temp_conv;
        c.id = id.clone();
        c.native_id = native_id;
        c.model = models_view["defaultModel"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        c.effort = models_view["defaultReasoningEffort"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        if let Some(modes) = models_view["permissionModes"].as_array() {
            c.available_modes = modes
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
        }
        if let Err(err) = Self::apply_acp_options(&runtime, &mut c, &effective_payload).await {
            runtime.client.close().await;
            return Err(err);
        }
        crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());

        let mut dispatch_payload = payload.clone();
        let active_goal = if let Some((objective, goal_prompt)) = typed_goal_input {
            let use_native_goal = if goal_mode {
                true
            } else {
                confirmed_goal_support.unwrap_or(false)
            };
            if goal_mode {
                // 用户确认方案 A（2026-12-01）：原生透传 `/goal <objective>` 给 agy acp，不改写提示词或注入完成标记。
                dispatch_payload["prompt"] = json!(goal_prompt);
            } else if use_native_goal {
                // 手打前导空白的 `  /goal <目标>` 同步去除前导空白，确保发往 agy acp 的文本严格以 `/goal` 开头。
                dispatch_payload = normalize_leading_goal_prompt_payload(&dispatch_payload);
            }
            if use_native_goal {
                Some(build_antigravity_turn_goal(&objective, now))
            } else {
                None
            }
        } else {
            None
        };
        if confirmed_goal_support.is_some() {
            c.supports_native_goal = confirmed_goal_support;
        }
        let confirmed_fork_support = projection::supports_session_fork(&runtime.initialize_result);
        c.supports_native_fork = Some(confirmed_fork_support);

        {
            let _stage = crate::send_timing::stage("agyPersistCreateMs");
            let mut saved = self.saved.lock().await;
            saved.conversations.insert(id.clone(), c.clone());
            if let Err(err) = self.persist_locked(&mut saved, Some(&id)).await {
                saved.conversations.remove(&id);
                drop(saved);
                runtime.client.close().await;
                return Err(err);
            }
        }
        // 必须在正式会话写入 saved 后，再以正式会话 ID 注册 runtime 并启动监听泵，
        // 避免 session/update（思考、工具、回复）与 session/request_permission 误投到临时占位 ID 而丢失。
        self.runtimes
            .lock()
            .await
            .insert(id.clone(), runtime.clone());
        self.spawn_runtime_pumps_with_buffered(
            id.clone(),
            runtime.clone(),
            channels,
            buffered_updates,
        );

        let thread_view = c.view_with_capabilities(
            false,
            &self.epoch,
            self.configured_context_window(&c.config.instance_id()),
            confirmed_goal_support,
            Some(confirmed_fork_support),
        );
        self.publish(json!({
            "method": "thread/started",
            "params": { "threadId": id, "thread": thread_view },
        }));

        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.conversation_naming.remember_owner(&id, &authorization.device.id);
        }
        let mut no_guard = None;
        let mut lifecycle_slot = Some(lifecycle);
        let mut started = self
            .dispatch_turn_releasing(
                &id,
                &runtime,
                &dispatch_payload,
                active_goal.clone(),
                &mut no_guard,
                &mut lifecycle_slot,
            )
            .await?;
        started["conversationId"] = json!(id);
        started["threadId"] = json!(id);
        if goal_mode {
            // 返回前复核实时轮次状态：若首轮极快完成并已被 finish_turn 清空，不得把已结束的旧目标回填给前端复活目标条。
            let live_goal = {
                let saved = self.saved.lock().await;
                saved
                    .conversations
                    .get(&id)
                    .filter(|conv| {
                        conv.active()
                            && conv.active_turn_id.as_deref() == started["turnId"].as_str()
                            && !conv.goal.is_null()
                    })
                    .map(|conv| conv.goal.clone())
            };
            started["goal"] = live_goal.unwrap_or(Value::Null);
            started["goalSubmission"] = json!({
                "action": "create",
                "threadId": id,
                "phase": "complete",
                "firstTurnAccepted": true,
                "goalSet": "succeeded",
            });
        }
        Ok(started)
    }

    #[cfg(test)]
    async fn dispatch_turn(
        self: &Arc<Self>,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let mut no_guard = None;
        let mut no_lifecycle = None;
        self.dispatch_turn_releasing(
            thread_id,
            runtime,
            payload,
            None,
            &mut no_guard,
            &mut no_lifecycle,
        )
        .await
    }

    async fn dispatch_turn_releasing(
        self: &Arc<Self>,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        payload: &Value,
        turn_goal: Option<Value>,
        guard: &mut Option<tokio::sync::OwnedMutexGuard<()>>,
        lifecycle: &mut Option<tokio::sync::RwLockReadGuard<'_, ()>>,
    ) -> anyhow::Result<Value> {
        if self.has_pending_form(thread_id).await {
            return Err(error(409, "Antigravity 正在等待问题答复，请先回答或取消当前表单"));
        }
        let blocks = {
            let _stage = crate::send_timing::stage("agyBuildBlocksMs");
            projection::build_prompt_blocks_async(payload, runtime.supports_image).await?
        };
        let now = now_ms();
        let client_msg_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let turn_id = format!("agy-turn-{}", uuid::Uuid::new_v4());
        crate::send_timing::set_turn_id(&turn_id);

        let mut user_content = Vec::new();
        if let Some(text) = payload["prompt"].as_str().filter(|s| !s.trim().is_empty()) {
            user_content.push(json!({ "type": "text", "text": text }));
        }
        for image in payload["images"].as_array().into_iter().flatten() {
            if let Some(path) = image["localPath"].as_str() {
                // 统一暂存原图直接记为 localImage 路径引用，既避免 SQLite 存档存入巨型 Base64，也由历史投影统一注册缩略图。
                user_content.push(json!({ "type": "localImage", "path": path }));
            } else if let Some(url) = image["dataUrl"].as_str() {
                user_content.push(json!({ "type": "image", "url": url }));
            }
        }
        let mut user_item = json!({
            "id": format!("{turn_id}-user"),
            "clientId": client_msg_id,
            "type": "userMessage",
            "content": user_content,
            "sentAtMs": now,
            "messageMetadata": {
                "turnId": turn_id,
                "messageId": format!("{turn_id}-user"),
                // 执行中的轮次不可编辑；仅在轮次完成且空闲时由 displayed_turn_with_edit 对末条原始用户消息开放 `/rewind` 编辑。
                "editable": false,
            }
        });
        if payload["_namingInput"] == true {
            // 取回编辑后按本次真正派发的原文统计，不能沿用入队时的旧文字。
            user_item["_namingPrompt"] = crate::queue_input::prompt(payload).clone();
        }
        let turn = json!({
            "id": turn_id,
            "status": "inProgress",
            "turnStartedAtMs": now,
            "startedAt": now,
            "items": [],
            "_pendingUserItem": user_item,
            "_pendingPrompts": 1,
            "_generationTiming": crate::generation_metrics::GenerationTiming::new(&turn_id),
        });

        let (first, allow_rewind_step_reset, expected_input, native_at_start) = {
            let saved = self.saved.lock().await;
            let c = saved.conversations.get(thread_id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if c.active() {
                return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束或使用队列引导"));
            }
            let first = !c.turns.iter().any(|t| !is_inherited_turn(t));
            let allow_rewind_step_reset = c.rewound_transcript_len.is_some();
            let expected = runtime.receipt_source.as_ref().filter(|_| c.native_id == runtime.native_session_id)
                .and_then(|_| input_receipt::matchable_input(&blocks, &c.turns))
                // 另一条在途或结果未知的队列消息也可能迟到落盘；同文时仍由原 ACP 请求确认。
                .filter(|expected| !c.remote_queue.messages.iter().any(|m| m.id != client_msg_id
                    && matches!(m.state.as_str(), "unknown" | "sending")
                    && m.payload["prompt"].as_str() == Some(expected.text.as_str())));
            (first, allow_rewind_step_reset, expected, c.native_id.clone())
        };
        let proof = {
            let _stage = crate::send_timing::stage("agyReceiptBaselineMs");
            match (runtime.receipt_source.clone(), expected_input) {
                (Some(source), Some(expected)) => source
                    .baseline(first, allow_rewind_step_reset)
                    .await
                    .map(|cursor| (cursor, expected)),
                _ => None,
            }
        };
        crate::send_timing::checkpoint("agy_receipt_probe_ready", json!({"ready":proof.is_some()}));
        let (confirmation, received) = oneshot::channel();
        {
            let _stage = crate::send_timing::stage("agyPersistTurnMs");
            let mut saved = self.saved.lock().await;
            let c = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if c.active() || c.native_id != native_at_start {
                return Err(error(409, "Antigravity 会话状态已改变，本条消息未派发"));
            }
            c.turns.push(turn.clone());
            c.active_turn_id = Some(turn_id.clone());
            let prev_mtime = c.local_transcript_mtime_ms;
            let prev_len = c.local_transcript_len;
            c.passive_wakeup
                .mark_dirty_for_new_work(prev_mtime, prev_len);
            // 失效持久化到 DB 的旧轮水位（运行期同源水位已保留在 passive_wakeup 中），
            // 避免服务重启且冷启动预读返回 Unknown 时误将更早轮次的水位当作最新基线造成 Fail-Open。
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            let _ = self.bump_passive_settle_gen(thread_id);
            if let Some(goal) = turn_goal.as_ref() {
                c.goal = goal.clone();
            }
            c.updated_at = now;
            c.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
            self.persist_locked(&mut saved, Some(thread_id)).await?;
            self.prompt_confirmations.lock().await.insert(
                turn_id.clone(), (confirmation, crate::send_timing::current()));
            let mut emitted_turn = turn.clone();
            emitted_turn.as_object_mut().unwrap().remove("_pendingUserItem");
            emitted_turn.as_object_mut().unwrap().remove("_pendingPrompts");
            emitted_turn.as_object_mut().unwrap().remove("_generationTiming");
            // 在释放 saved 写锁前同步发布快照与 turn/started，杜绝与前序 settle_passive_active 或后续通知乱序。
            saved.publish_now();
            self.publish(json!({
                "method": "turn/started",
                "params": {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "turn": emitted_turn,
                    "startedAtMs": now,
                }
            }));
            if let Some(goal) = turn_goal {
                // 严格在 spawn session/prompt 之前广播 thread/goal/updated，
                // 确保绝对早于 finish_turn 的 thread/goal/cleared，避免极快结束的轮次复活残留目标条。
                self.publish(json!({
                    "method": "thread/goal/updated",
                    "params": {
                        "threadId": thread_id,
                        "goal": goal,
                    }
                }));
            }
        }

        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller
                .send_timing_tracker
                .register_current(thread_id, Some(&turn_id));
        }

        // 异步执行 ACP `session/prompt`，流式更新由 pump 实时投影并推送 SSE；完成后更新终态。
        let service = self.clone();
        let tid = thread_id.to_owned();
        let active_turn_id = turn_id.clone();
        let rt = runtime.clone();
        let prompt_timing = crate::send_timing::current();
        let (written, write_observed) = oneshot::channel();
        let dispatched_at = now_ms();
        // 独立原生任务继承本次计时；收到送达回执后仍保留 RPC 结束事件，不与后续请求串线。
        tokio::spawn(crate::send_timing::optional_scope(prompt_timing, async move {
            let prompt_res = rt.client.session_prompt_observing_write(&rt.native_session_id, blocks, Some(written)).await;
            let session_missing = prompt_res
                .as_ref()
                .err()
                .is_some_and(acp::is_session_not_found);
            if prompt_res.is_ok() {
                service.confirm_turn_message(&tid, &active_turn_id, "prompt_complete").await;
            }
            // 无论成功路径因会话变化提前返回还是 RPC 失败，都须结清确认通道，防止等待方挂死；
            // 明确原生拒绝保留 outcome_unknown=false，连接中断等未知终态保持 outcome_unknown=true。
            if let Some((sender, _)) = service.prompt_confirmations.lock().await.remove(&active_turn_id) {
                let api = match &prompt_res {
                    Err(failure) => failure.downcast_ref::<ApiError>().cloned()
                        .unwrap_or_else(|| ApiError::new(503, failure.to_string())),
                    Ok(_) => {
                        let mut err = ApiError::new(503, "Antigravity 消息送达结果待核对，未自动重发");
                        err.outcome_unknown = true;
                        err
                    }
                };
                let _ = sender.send(Err(api));
            }
            let should_evict = service
                .finish_turn_checking_missing_session(&tid, &active_turn_id, prompt_res, session_missing)
                .await;
            if should_evict {
                service
                    .evict_stale_runtime_on_missing_session(&tid, &rt)
                    .await;
            }
        }));

        // 轮次已持久化并交给原生 ACP：此时才释放会话锁与生命周期锁（pre-commit 失败路径保持持锁供调用方原子回滚）。
        guard.take();
        lifecycle.take();

        // 遵循产品规范“等待时长本身不触发回执提示”：15 秒仅限制本地转录快速核对预算，
        // 超预算后继续等待原 ACP 首段输出、审批/问答、完成或真正断线（由外层回执 40 秒窗口返回 pending），
        // 不再把存活连接上的慢首包提前转为 outcome_unknown。
        let mut received = received;
        let verify = async {
            let matched = input_receipt::verify(proof, write_observed, dispatched_at, false).await;
            matched
                && runtime.client.is_live()
                && self.runtimes.lock().await.get(thread_id)
                    .is_some_and(|rt| Arc::ptr_eq(rt, runtime))
        };
        let outcome = {
            let _stage = crate::send_timing::stage("agyWaitConfirmationMs");
            tokio::select! {
                biased;
                result = &mut received => result,
                matched = verify => {
                    if matched {
                        self.confirm_matching_turn_message(thread_id, &turn_id, Some(&runtime.native_session_id), "transcript_receipt").await;
                    }
                    received.await
                },
            }
        };
        match outcome {
            Ok(Ok(confirm_by)) => {
                crate::send_timing::set_confirm_by(confirm_by);
                crate::send_timing::checkpoint("agy_delivery_confirmed", json!({"confirmBy":confirm_by}));
            }
            Ok(Err(err)) => {
                crate::send_timing::set_confirm_by("error");
                return Err(err.into());
            }
            Err(_) => {
                crate::send_timing::set_confirm_by("channel_closed");
                let mut failure = ApiError::new(503, "Antigravity 消息送达结果待核对，未自动重发");
                failure.outcome_unknown = true;
                return Err(failure.into());
            }
        }
        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "turnId": turn_id,
            "clientUserMessageId": client_msg_id,
            "confirmed": true,
            "deliveryState": "accepted",
            "item": user_item,
            "backend": "antigravity",
        }))
    }

    async fn confirm_active_turn_message(&self, thread_id: &str, confirm_by: &'static str) {
        // 流式通知只读取当前轮次标识，走只读快照避免与写锁竞争或复制整段会话历史。
        let turn_id = self
            .saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .and_then(|c| c.active_turn_id.clone());
        if let Some(turn_id) = turn_id {
            self.confirm_turn_message(thread_id, &turn_id, confirm_by).await;
        }
    }

    async fn confirm_turn_message(&self, thread_id: &str, turn_id: &str, confirm_by: &'static str) {
        self.confirm_matching_turn_message(thread_id, turn_id, None, confirm_by).await;
    }

    async fn confirm_matching_turn_message(
        &self,
        thread_id: &str,
        turn_id: &str,
        native: Option<&str>,
        confirm_by: &'static str,
    ) {
        let timing = self.prompt_confirmations.lock().await.get(turn_id).and_then(|(_, timing)| timing.clone());
        let item = {
            let lock_started = Instant::now();
            let mut saved = self.saved.lock().await;
            if let Some(timing) = &timing {
                timing.add_stage_duration("agyConfirmationLockWaitMs", lock_started.elapsed());
            }
            let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted) else { return };
            if native.is_some_and(|id| c.native_id != id || c.active_turn_id.as_deref() != Some(turn_id)) { return; }
            let Some(turn) = c.turns.iter_mut().find(|t| t["id"] == turn_id) else { return };
            if native.is_some() && (turn["_pendingPrompts"] != 1 || turn["_promptError"].is_object()) { return; }
            let Some(item) = turn.as_object_mut().and_then(|t| t.remove("_pendingUserItem")) else { return };
            if let Some(timing) = &timing {
                timing.checkpoint("agy_confirmation_evidence", json!({"confirmBy":confirm_by}));
            }
            turn["items"].as_array_mut().unwrap().insert(0, item.clone());
            if let Some(client_id) = item["clientId"].as_str() {
                c.remote_queue.confirm_sent(client_id);
            }
            let persist_started = Instant::now();
            let persisted = self.persist_locked(&mut saved, Some(thread_id)).await.is_ok();
            if let Some(timing) = &timing {
                timing.add_stage_duration("agyConfirmationPersistMs", persist_started.elapsed());
                timing.checkpoint("agy_confirmation_saved", json!({"ok":persisted}));
            }
            item
        };
        self.publish(json!({"method":"item/updated",
            "params":{"threadId":thread_id,"turnId":turn_id,"item":item}}));
        if let Some(prompt) = item["_namingPrompt"].as_str()
            && let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.conversation_naming.accepted_existing(thread_id,
                &json!({"threadId":thread_id,"clientUserMessageId":item["clientId"],"prompt":prompt}),
                &json!({"ok":true,"threadId":thread_id,"clientUserMessageId":item["clientId"],
                    "confirmed":true,"deliveryState":"accepted"}));
        }
        if let Some((sender, _)) = self.prompt_confirmations.lock().await.remove(turn_id) {
            let _ = sender.send(Ok(confirm_by));
        }
        self.queue_changed(thread_id).await;
    }

    async fn finish_turn(&self, thread_id: &str, turn_id: &str, result: anyhow::Result<Value>) {
        let _ = self
            .finish_turn_checking_missing_session(thread_id, turn_id, result, false)
            .await;
    }

    /// 结束一笔在途 prompt 并在最后一个 `_pendingPrompts` 归零时收尾轮次；
    /// 返回本次收尾后是否曾命中 ACP `-32002`（会话不存在），供调用方在轮次完全空闲后摘除失效运行时。
    pub(super) async fn finish_turn_checking_missing_session(
        &self,
        thread_id: &str,
        turn_id: &str,
        result: anyhow::Result<Value>,
        session_missing_hint: bool,
    ) -> bool {
        if self.deletions.confirmed_thread(thread_id) {
            return false;
        }
        // 引导复用原轮次；前一个 prompt 提前返回时仍等待所有在途 prompt，避免把继续执行显示为空闲。
        let (result, turn_missing_session) = {
            let mut saved = self.saved.lock().await;
            let Some(turn) = saved.conversations.get_mut(thread_id)
                .and_then(|c| c.turns.iter_mut().find(|t| t["id"] == turn_id)) else { return false };
            if session_missing_hint {
                turn["_sessionMissing"] = json!(true);
            }
            match result {
                Ok(value) => {
                    if value["usage"].is_object() {
                        turn["_promptUsage"] = value["usage"].clone();
                        turn["_agyPromptUsageResponses"] = json!(
                            turn["_agyPromptUsageResponses"].as_u64().unwrap_or(0).saturating_add(1));
                    }
                    if matches!(value["stopReason"].as_str(), Some("cancelled" | "canceled")) {
                        turn["_promptStop"] = value["stopReason"].clone();
                    }
                }
                // 原生最终错误连同来源一起保存，重进会话仍显示原文；不把 CLI 内部重试日志投影为失败。
                Err(err) => {
                    if acp::is_session_not_found(&err) {
                        turn["_sessionMissing"] = json!(true);
                    }
                    turn["_promptError"] = acp::turn_error(&err);
                }
            }
            let remaining = turn["_pendingPrompts"].as_u64().unwrap_or(1).saturating_sub(1);
            turn["_pendingPrompts"] = json!(remaining);
            if remaining > 0 {
                let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
                return false;
            }
            let turn_missing_session = turn
                .as_object_mut()
                .and_then(|obj| obj.remove("_sessionMissing"))
                .is_some_and(|v| v == true);
            // 回执观察期结束后才返回原生拒绝，也要让同一条消息的只读查询结案。已经有接受证据或仅断线均不能据此判拒绝。
            if let Some(pending) = turn.as_object_mut().unwrap().remove("_pendingUserItem")
                && turn["_promptError"]["source"] == "antigravity" && pending["clientId"].is_string() {
                turn["_rejectedInputId"] = pending["clientId"].clone();
            }
            let outcome = if turn["_promptError"].is_object() {
                Err(turn["_promptError"].clone())
            } else {
                Ok(json!({"stopReason":turn["_promptStop"].as_str().unwrap_or("end_turn"),"usage":turn["_promptUsage"]}))
            };
            (outcome, turn_missing_session)
        };
        let now = now_ms();
        let ended = result.is_err() || result.as_ref().is_ok_and(|value|
            matches!(value["stopReason"].as_str(), Some("cancelled" | "canceled")));
        if ended {
            let pending = self.requests.lock().await.get(thread_id).cloned().unwrap_or_default();
            for (id, request) in pending.into_iter().filter(|(_, request)|
                request.is_form() && request.turn_id.as_deref() == Some(turn_id)) {
                let _ = self.cancel_pending_request(thread_id, &id, &request).await;
            }
        }
        // 用户要求问答不会随轮次结束消失：表单仅在原生答复写入、明确取消或所属连接失效后移除。
        let removed_requests = {
            let mut all = self.requests.lock().await;
            if let Some(requests) = all.get_mut(thread_id) {
                let before = requests.len();
                // 旧轮次迟到的结束结果不能清除下一轮的审批或问答。
                requests.retain(|_, request| request.is_form() || request.turn_id.as_deref() != Some(turn_id));
                let removed = before != requests.len();
                if requests.is_empty() { all.remove(thread_id); }
                removed
            } else { false }
        };
        if removed_requests {
            self.requests_changed(thread_id).await;
        }
        let (final_turn, token_usage_event, goal_event) = {
            let mut saved = self.saved.lock().await;
            let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| !c.deleted) else {
                return false;
            };
            let Some(turn) = c.turns.iter_mut().find(|t| t["id"] == turn_id) else {
                if c.active_turn_id.as_deref() == Some(turn_id) {
                    c.active_turn_id = None;
                }
                return turn_missing_session;
            };
            let (status, error_obj, interrupted, failed, prompt_usage) = match result {
                Ok(value) => {
                    let stop = value["stopReason"].as_str().unwrap_or("end_turn");
                    // 停止通知写入成功也不等于轮次已取消；与停止同时自然结束时保留原生完成结果。
                    let was_cancelled = matches!(stop, "cancelled" | "canceled");
                    let usage = value.get("usage").filter(|u| u.is_object()).cloned();
                    if was_cancelled {
                        ("interrupted", Value::Null, true, false, usage)
                    } else {
                        ("completed", Value::Null, false, false, usage)
                    }
                }
                Err(error_obj) => (
                    "failed",
                    error_obj,
                    false,
                    true,
                    None,
                ),
            };
            turn["status"] = json!(status);
            turn["turnCompletedAtMs"] = json!(now);
            turn["completedAt"] = json!(now);
            if !error_obj.is_null() {
                turn["error"] = error_obj;
            }
            projection::finalize_turn_items(turn, failed, interrupted, now);

            let mut usage_ev = None;
            if let Some(mut u) = prompt_usage
                && projection::normalize_usage_update(&u).is_some()
            {
                u["lastObservedAtMs"] = json!(now);
                u["source"] = json!("prompt");
                u["turnId"] = turn["id"].clone();
                // UI-002：只给已确认单次 prompt 的最终回执授予本轮覆盖，旧存量数字和
                // 多 prompt 共用轮次均不能靠取最大值冒充全轮；后者等待原生逐调用账本。
                let single = turn["_agyPromptUsageResponses"].as_u64() == Some(1)
                    && turn["items"].as_array().into_iter().flatten()
                        .filter(|i| i["type"] == "userMessage").count() == 1;
                u["promptScope"] = json!(if single { "single" } else { "unknown" });
                if !c.model.is_empty() {
                    u["model"] = json!(c.model);
                }
                turn["_acpUsage"] = u.clone();
                // PromptResponse.usage 是整轮所有模型调用的累计总和，不能覆盖单次请求上下文占用 c.token_usage.last；
                // 仅当原生明确提供上下文占用（used）或窗口容量（size）时才更新上下文视图并广播。
                if let Some(normalized) = projection::normalize_context_usage_from_prompt(&u) {
                    let merged = projection::merge_token_usage(&c.token_usage, &normalized, &c.model);
                    c.token_usage = merged.clone();
                    usage_ev = Some((merged, c.model.clone(), c.config.instance_id()));
                }
            }

            if c.active_turn_id.as_deref() == Some(turn_id) {
                c.active_turn_id = None;
            }
            // 受管轮次由用户手动停止结束时同步写入停止冷却时间戳，阻止紧随其后的迟到审批被误放行。
            if interrupted || turn["_stopRequested"] == true {
                c.passive_wakeup.recent_stopped_at_ms = Some(now);
            }
            // 不在 finish_turn 提前清零 rewound_transcript_len：ACP PromptResponse 可能先于 JSONL 落盘，
            // 仅在 sync_local_transcript_from_root 确认文件长度严格增长超过回退水位后才解除保护。
            c.updated_at = now;
            c.unread = true;
            // 官方 `agy acp` 经 agent_message_chunk 下发错误后常以 end_turn 收尾；若本轮末项本身即为实时错误，
            // 同样视为执行出错并按错误项专属键暂停队列，绝不把报错当正常回复继续派发后续排队消息。
            let acp_error_key = turn_ended_with_acp_error_key(turn, 0);
            if failed || interrupted || !turn["error"].is_null() {
                c.remote_queue.pause_for_error(
                    turn_id,
                    "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
                );
            } else if let Some(error_key) = acp_error_key {
                c.remote_queue.pause_for_error(
                    &error_key,
                    "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
                );
            }
            // 用户确认方案 A（2026-12-01）：Antigravity ACP 不上报目标状态，原生 `/goal` 仅覆盖当前这一轮；
            // 本轮无论完成、失败还是中断，结束时立即清除单轮运行态目标并通知前端移除只读目标条。
            let goal_cleared = !c.goal.is_null();
            if goal_cleared {
                c.goal = Value::Null;
            }
            let turn_snapshot = turn.clone();
            let has_waiting = self
                .requests
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|m| !m.is_empty());
            let displayed = c.displayed_turn_with_edit(&turn_snapshot, !has_waiting);
            let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            // 在释放 saved 写锁前同步发布快照与 turn/completed，确保紧随其后的被动唤醒 thread/status/changed(active) 绝不抢先到达。
            saved.publish_now();
            if goal_cleared {
                self.publish(json!({
                    "method": "thread/goal/cleared",
                    "params": { "threadId": thread_id }
                }));
            }
            self.publish(json!({
                "method": "turn/completed",
                "params": {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "turn": displayed,
                    "completedAtMs": now,
                }
            }));
            (displayed, usage_ev, goal_cleared)
        };
        let _ = goal_event;

        if let Some((usage, model, inst_id)) = token_usage_event {
            let effective = projection::apply_configured_context_window(
                &usage,
                &model,
                self.configured_context_window(&inst_id),
            );
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": effective }
            }));
        }
        let needs_post_turn_subagent_bind =
            subagents::turns_have_unbound_subagent_cards(std::slice::from_ref(&final_turn));
        if needs_post_turn_subagent_bind {
            self.spawn_live_subagent_bind(thread_id);
        }
        self.spawn_capture_idle_transcript_tail(thread_id);
        self.queue_changed(thread_id).await;
        turn_missing_session
    }

    async fn deliver_queued(
        self: &Arc<Self>,
        id: &str,
        msg: queue::QueuedMessage,
        allow_steering: bool,
        guard: tokio::sync::OwnedMutexGuard<()>,
        lifecycle: tokio::sync::RwLockReadGuard<'_, ()>,
    ) -> anyhow::Result<Value> {
        if self.has_pending_form(id).await {
            return Err(error(409, "Antigravity 正在等待问题答复，请先回答或取消当前表单"));
        }
        let mut steering_dispatched = false;
        let mut waiting_for_form = false;
        let mut deferred_for_active = false;
        // 严格遵守全局锁序 `lifecycle_gate -> thread_lock`：调用方已先取 lifecycle 再取 guard，
        // 在真正提交轮次或移交 steering 前始终保持两者持锁，确保 pre-commit 409 回滚原子且与关停/并发命令互斥。
        let mut guard_slot = Some(guard);
        let mut lifecycle_slot = Some(lifecycle);
        let result = async {
            anyhow::ensure!(self.is_accepting(), "远程服务正在关闭，Antigravity 操作尚未派发");
            let mut c = self.conversation(id).await?;
            if msg.compact {
                if c.active() || c.compacting() {
                    deferred_for_active = true;
                    return Err(error(409, "手动压缩需等待当前任务结束，不能引导执行"));
                }
                {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    if conv.active() || conv.compacting() {
                        deferred_for_active = true;
                        return Err(error(409, "手动压缩需等待当前任务结束，不能引导执行"));
                    }
                    conv.remote_queue.mark_sending(&msg.id)?;
                    self.persist_locked(&mut saved, None).await?;
                }
                self.queue_changed(id).await;
                let mut response = match self.start_compaction(id, &msg.payload).await {
                    Ok(resp) => resp,
                    Err(err) => {
                        if err
                            .downcast_ref::<ApiError>()
                            .is_some_and(|e| e.code == 409 && !e.outcome_unknown)
                        {
                            let mut saved = self.saved.lock().await;
                            if let Some(conv) = saved.conversations.get_mut(id) {
                                conv.remote_queue.requeue_sending(&msg.id);
                                let _ = self.persist_locked(&mut saved, None).await;
                            }
                            deferred_for_active = true;
                        }
                        return Err(err);
                    }
                };
                {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        conv.remote_queue.confirm_sent(&msg.id);
                        self.persist_locked(&mut saved, None).await?;
                    }
                }
                response["messageId"] = json!(msg.id);
                response["confirmed"] = json!(true);
                response["deliveryState"] = json!("accepted");
                return Ok(response);
            }
            // 无论空闲派发还是运行中 steerQueued 引导，均在派发前拦截非法 /goal 控制子命令，
            // 并对合法 `/goal <目标>` 提前去除前导空白，避免运行中引导支路把前导空格原样发给 agy acp。
            let effective_queued_payload = match parse_antigravity_goal_prompt(&msg.payload) {
                Some(AgyGoalCommand::UnsupportedControl) => {
                    return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                }
                Some(AgyGoalCommand::Set(_)) => normalize_leading_goal_prompt_payload(&msg.payload),
                None => msg.payload.clone(),
            };
            if !c.active() && let Some(mode) = effective_queued_payload["permissionMode"].as_str() {
                c.permission_mode = Some(mode.to_owned());
            }
            // 被动唤醒态下并无受管 session/prompt 在途，提前拒绝立即引导并保留队列为 queued，不得误触发 delivery_failed 暂停整条队列。
            if allow_steering && c.active_turn_id.is_none() && c.passive_wakeup.is_active() {
                deferred_for_active = true;
                return Err(error(409, "Antigravity 当前处于原生异步续跑中，暂不支持立即引导；消息已保留，请等待当前步骤结束或先点击停止"));
            }
            let (runtime, _) = self.ensure_runtime(&c, false).await?;
            crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
            if let Some(timing) = crate::send_timing::current() {
                timing.set_input(&effective_queued_payload, &msg.id);
            }
            let blocks = {
                let _stage = crate::send_timing::stage("agyBuildBlocksMs");
                projection::build_prompt_blocks_async(&effective_queued_payload, runtime.supports_image).await?
            };
            // 异步准备后重读当前轮次，不能按点击时的旧状态取消任务或错误引导。
            c = self.conversation(id).await?;
            if self.has_pending_form(id).await {
                waiting_for_form = true;
                return Err(error(409, "Antigravity 正在等待问题答复，请先回答或取消当前表单"));
            }
            if allow_steering && c.active_turn_id.is_none() && c.passive_wakeup.is_active() {
                deferred_for_active = true;
                return Err(error(409, "Antigravity 当前处于原生异步续跑中，暂不支持立即引导；消息已保留，请等待当前步骤结束或先点击停止"));
            }
            let proof = if c.active_turn_id.is_some() && allow_steering && runtime.supports_steering {
                let _stage = crate::send_timing::stage("agyReceiptBaselineMs");
                self.steering_receipt(&c, &runtime, &blocks, &msg.id).await
            } else { None };
            crate::send_timing::checkpoint("agy_receipt_probe_ready", json!({"ready":proof.is_some()}));
            let active = {
                let _stage = crate::send_timing::stage("agyPersistTurnMs");
                let mut saved = self.saved.lock().await;
                let c = saved.conversations.get_mut(id).ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                let active_turn_idx = if c.active() {
                    if !allow_steering || !runtime.supports_steering {
                        deferred_for_active = true;
                        return Err(error(409, "当前 Antigravity 不支持运行中引导，消息已保留，请等待本轮结束"));
                    }
                    // 被动唤醒态下并无受管 session/prompt 在途，不能递增 _pendingPrompts 走常规引导，避免计数永不归零。
                    if c.active_turn_id.is_none() && c.passive_wakeup.is_active() {
                        deferred_for_active = true;
                        return Err(error(409, "Antigravity 当前处于原生异步续跑中，暂不支持立即引导；消息已保留，请等待当前步骤结束或先点击停止"));
                    }
                    let Some(idx) = c.turns.iter().position(|t| Some(t["id"].as_str().unwrap_or("")) == c.active_turn_id.as_deref()) else {
                        deferred_for_active = true;
                        return Err(error(409, "当前轮次状态待核对，消息已保留"));
                    };
                    Some(idx)
                } else { None };
                // 先通过 mark_sending 校验后再修改 turn 字段，避免 mark_sending 失败留下半成品内存态。
                c.remote_queue.mark_sending(&msg.id)?;
                let active = active_turn_idx.map(|idx| {
                    let turn = &mut c.turns[idx];
                    let index = turn["items"].as_array().map_or(0, Vec::len);
                    turn["_pendingPrompts"] = json!(turn["_pendingPrompts"].as_u64().unwrap_or(1) + 1);
                    // ACP 引导与原请求共用输出通道且缺少逐请求身份；不能把交错输出合成可靠生成时长。
                    crate::generation_metrics::update_turn(turn, |timing| timing.disconnect());
                    (turn["id"].as_str().unwrap().to_owned(), index)
                });
                self.persist_locked(&mut saved, Some(id)).await?;
                active
            };
            self.queue_changed(id).await;
            let mut response = if let Some((turn_id, position)) = active {
                crate::send_timing::set_turn_id(&turn_id);
                // 用户要求统一引导：收到本条原生输入证据即可返回送达，原 RPC 继续处理执行终态。
                // 释放会话锁与生命周期锁，等待接收或最终回执期间审批、停止及服务退出仍可使用。
                guard_slot.take();
                lifecycle_slot.take();
                steering_dispatched = true;
                return self.deliver_steering(id.to_owned(), runtime, msg.clone(), turn_id, position, blocks, proof).await;
            } else {
                // 转录基线准备期间原任务可能刚结束；派发前同步可能存在的外部 CLI 新增轮次，
                // 再按最新空闲状态重新应用这条消息的模型和权限，避免中间轮次被后续托管轮次越过。
                self.sync_local_transcript_before_write(id).await;
                let mut current = self.conversation(id).await?;
                if current.active() {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        conv.remote_queue.requeue_sending(&msg.id);
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                    deferred_for_active = true;
                    return Err(error(409, "Antigravity 当前正在执行，消息已保留在队列中等待当前步骤结束"));
                }
                let queued_goal = match parse_antigravity_goal_prompt(&msg.payload) {
                    Some(AgyGoalCommand::UnsupportedControl) => {
                        return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                    }
                    Some(AgyGoalCommand::Set(objective))
                        if self
                            .native_goal_supported(&current.config, &current.cwd, current.supports_native_goal)
                            .await =>
                    {
                        Some(build_antigravity_turn_goal(&objective, now_ms()))
                    }
                    _ => None,
                };
                let (prev_model, prev_effort, prev_mode, prev_perm_rev, prev_compaction_restore) = (
                    current.model.clone(),
                    current.effort.clone(),
                    current.permission_mode.clone(),
                    current.permission_revision,
                    current.compaction_model_restore.clone(),
                );
                if let Some(mode) = msg.payload["permissionMode"].as_str() {
                    current.permission_mode = Some(mode.to_owned());
                }
                let (runtime, _) = self.ensure_runtime(&current, false).await?;
                if self.conversation(id).await?.active() {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        conv.remote_queue.requeue_sending(&msg.id);
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                    deferred_for_active = true;
                    return Err(error(409, "Antigravity 当前正在执行，消息已保留在队列中等待当前步骤结束"));
                }
                if let Err(err) = Self::apply_acp_options(&runtime, &mut current, &msg.payload).await {
                    if acp::is_session_not_found(&err) {
                        self.evict_stale_runtime_on_missing_session(id, &runtime)
                            .await;
                    }
                    if err
                        .downcast_ref::<ApiError>()
                        .is_some_and(|e| e.code == 409 && !e.outcome_unknown)
                    {
                        Self::restore_acp_options(
                            &runtime,
                            &prev_model,
                            &prev_effort,
                            prev_mode.as_deref(),
                            &current,
                        )
                        .await;
                        let mut saved = self.saved.lock().await;
                        if let Some(conv) = saved.conversations.get_mut(id) {
                            conv.remote_queue.requeue_sending(&msg.id);
                            let _ = self.persist_locked(&mut saved, None).await;
                        }
                        deferred_for_active = true;
                    }
                    return Err(err);
                }
                let became_active_before_dispatch = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    if conv.active() {
                        conv.remote_queue.requeue_sending(&msg.id);
                        let _ = self.persist_locked(&mut saved, None).await;
                        true
                    } else {
                        conv.model = current.model.clone();
                        conv.effort = current.effort.clone();
                        conv.permission_mode = current.permission_mode.clone();
                        conv.permission_revision = current.permission_revision;
                        conv.compaction_model_restore = current.compaction_model_restore.clone();
                        self.persist_locked(&mut saved, None).await?;
                        false
                    }
                };
                if became_active_before_dispatch {
                    Self::restore_acp_options(
                        &runtime,
                        &prev_model,
                        &prev_effort,
                        prev_mode.as_deref(),
                        &current,
                    )
                    .await;
                    deferred_for_active = true;
                    return Err(error(409, "Antigravity 当前正在执行，消息已保留在队列中等待当前步骤结束"));
                }
                let dispatch_payload = if queued_goal.is_some() {
                    normalize_leading_goal_prompt_payload(&msg.payload)
                } else {
                    msg.payload.clone()
                };
                match self
                    .dispatch_turn_releasing(
                        id,
                        &runtime,
                        &dispatch_payload,
                        queued_goal,
                        &mut guard_slot,
                        &mut lifecycle_slot,
                    )
                    .await
                {
                    Ok(resp) => resp,
                    Err(err) => {
                        // guard_slot 仍为 Some 即精确证明尚未提交轮次且全程持有 thread_lock 与 lifecycle_gate：
                        // 在持锁状态下原子恢复 ACP 选项、会话配置与队列状态，绝不误暂停整条队列或与并发命令竞态。
                        let pre_commit_409 = guard_slot.is_some()
                            && err
                                .downcast_ref::<ApiError>()
                                .is_some_and(|e| e.code == 409 && !e.outcome_unknown);
                        if pre_commit_409 {
                            Self::restore_acp_options(
                                &runtime,
                                &prev_model,
                                &prev_effort,
                                prev_mode.as_deref(),
                                &current,
                            )
                            .await;
                            let mut saved = self.saved.lock().await;
                            if let Some(conv) = saved.conversations.get_mut(id) {
                                conv.model = prev_model;
                                conv.effort = prev_effort;
                                conv.permission_mode = prev_mode;
                                conv.permission_revision = prev_perm_rev;
                                conv.compaction_model_restore = prev_compaction_restore;
                                conv.remote_queue.requeue_sending(&msg.id);
                                let _ = self.persist_locked(&mut saved, None).await;
                            }
                            deferred_for_active = true;
                        }
                        return Err(err);
                    }
                }
            };
            {
                let mut saved = self.saved.lock().await;
                if let Some(c) = saved.conversations.get_mut(id) {
                    c.remote_queue.confirm_sent(&msg.id);
                    if let Err(err) = self.persist_locked(&mut saved, None).await {
                        let mut failure = ApiError::new(503, format!("消息已投递，但回执保存失败：{err}"));
                        failure.outcome_unknown = true;
                        return Err(failure.into());
                    }
                }
            }
            response["messageId"] = json!(msg.id);
            response["clientUserMessageId"] = json!(msg.id);
            response["confirmed"] = json!(true);
            response["deliveryState"] = json!("accepted");
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.conversation_naming.accepted_existing(id, &msg.payload, &response);
            }
            Ok(response)
        }.await;
        if let Err(failure) = &result && !steering_dispatched && !waiting_for_form && !deferred_for_active {
            let unknown = failure.downcast_ref::<ApiError>().is_some_and(|e| e.outcome_unknown);
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved.conversations.get_mut(id) {
                c.remote_queue.delivery_failed(&msg.id, unknown, &failure.to_string());
                let _ = self.persist_locked(&mut saved, None).await;
            }
        }
        guard_slot.take();
        lifecycle_slot.take();
        self.queue_changed(id).await;
        result
    }

    /// 定期检查空闲 Antigravity 会话的待发送队列并顺序派发。
    /// 用户确认方案 A（2026-12-01）：目标改走原生 `/goal`，不再由宿主定时器循环续跑。
    async fn drain_queues(self: &Arc<Self>) {
        if self.storage_failed.load(Ordering::Acquire) { return; }
        let candidates: Vec<String> = {
            let saved = self.saved.read_snapshot();
            saved
                .conversations
                .values()
                .filter(|c| {
                    !c.deleted
                        && !c.active()
                        && !c.compacting()
                        && !c.remote_queue.paused
                        && c.remote_queue.next_ready().is_some()
                })
                .map(|c| c.id.clone())
                .collect()
        };
        for id in candidates {
            // 严格遵守全局锁序 `lifecycle_gate -> thread_lock`，杜绝与关停/并发命令形成 AB-BA 死锁。
            let lifecycle = self.lifecycle_gate.read().await;
            if !self.is_accepting() || self.storage_failed.load(Ordering::Acquire) {
                return;
            }
            let lock = self.lock(&id).await;
            let Ok(guard) = lock.try_lock_owned() else {
                continue;
            };
            let has_reqs = self
                .requests
                .lock()
                .await
                .get(&id)
                .is_some_and(|m| !m.is_empty());
            if has_reqs {
                continue;
            }
            if let Ok(candidate_conv) = self.conversation(&id).await
                && self.is_externally_occupied(&candidate_conv).await
            {
                let paused = {
                    let mut saved = self.saved.lock().await;
                    if let Some(c) = saved.conversations.get_mut(&id) {
                        let mut changed = false;
                        if !c.remote_queue.paused && !c.remote_queue.messages.is_empty() {
                            c.remote_queue.pause("会话已在另一个应用中打开，队列已暂停");
                            changed = true;
                        }
                        if changed {
                            let _ = self.persist_locked(&mut saved, None).await;
                        }
                        changed
                    } else {
                        false
                    }
                };
                if paused {
                    self.queue_changed(&id).await;
                }
                continue;
            }
            let (next, paused_for_error) = {
                let mut saved = self.saved.lock().await;
                let Some(c) = saved
                    .conversations
                    .get_mut(&id)
                    .filter(|c| !c.deleted && !c.active() && !c.compacting())
                else {
                    continue;
                };
                // 队列自动续发前再次核对末轮结果：若最新轮次失败或带有错误且尚未触发暂停，
                // 必须立即暂停队列并落盘，绝不把报错轮次当正常回复继续续发后续消息。
                let last_idx = c.turns.len().saturating_sub(1);
                let last_failed_id = c.turns.last().and_then(|turn| {
                    let failed = matches!(turn["status"].as_str(), Some("failed" | "interrupted"))
                        || !turn["error"].is_null();
                    if failed {
                        Some(
                            turn["id"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("turn-index-{last_idx}")),
                        )
                    } else {
                        turn_ended_with_acp_error_key(turn, last_idx)
                    }
                });
                if let Some(failed_id) = last_failed_id
                    && c.remote_queue.pause_for_error(
                        &failed_id,
                        "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
                    )
                {
                    let _ = self.persist_locked(&mut saved, None).await;
                    (None, true)
                } else {
                    (c.remote_queue.next_ready(), false)
                }
            };
            if paused_for_error {
                self.queue_changed(&id).await;
                continue;
            }
            if let Some(msg) = next {
                let _ = self.deliver_queued(&id, msg, false, guard, lifecycle).await;
            }
        }
    }

    /// 在持有 `saved` 写锁时二次核对真实执行状态：仅当会话确处于执行中（受管或被动唤醒）才入队并返回 `Some(snap)`，
    /// 若异步准备期间已转为空闲则返回 `None` 交由调用方继续直接发送，严格遵守禁止空闲误入队约束。
    async fn enqueue_send_if_active(&self, id: &str, payload: &Value) -> anyhow::Result<Option<Value>> {
        let msg = {
            let _stage = crate::send_timing::stage("agyPersistQueueMs");
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if !conv.active() {
                return Ok(None);
            }
            conv.remote_queue.freeze_pending_if_paused();
            conv.remote_queue.paused = false;
            let msg = conv.remote_queue.enqueue(payload.clone(), now_ms());
            self.persist_locked(&mut saved, None).await?;
            msg
        };
        crate::send_timing::set_delivery_state("queued");
        self.queue_changed(id).await;
        let mut snap = self.queue(id).await?;
        snap["queued"] = json!(true);
        snap["queuedMessage"] = msg.view(false);
        Ok(Some(snap))
    }

    async fn enqueue_compact_if_active(&self, id: &str, payload: &Value) -> anyhow::Result<Option<Value>> {
        let msg = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.compacting() {
                return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
            }
            if !conv.active() {
                return Ok(None);
            }
            conv.remote_queue.freeze_pending_if_paused();
            conv.remote_queue.paused = false;
            let msg = conv.remote_queue.enqueue_compact(payload.clone(), now_ms());
            self.persist_locked(&mut saved, None).await?;
            msg
        };
        self.queue_changed(id).await;
        let mut snap = self.queue(id).await?;
        snap["messageId"] = json!(msg.id);
        snap["confirmed"] = json!(true);
        snap["deliveryState"] = json!("queued");
        Ok(Some(snap))
    }

    pub(crate) async fn command(
        self: &Arc<Self>,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if self.storage_failed.load(Ordering::Acquire) && action != "stop" {
            return Err(error(503, "Antigravity 业务数据保存失败，已暂停新操作；请检查磁盘后退出并重新启动 Elves"));
        }
        let lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(self.is_accepting(), "远程服务正在关闭，Antigravity 操作尚未派发");
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Antigravity 会话 ID")?;
        if action == "deleteThread" && payload["permanent"] != true {
            return Err(error(409, "永久删除需要新版确认，请刷新页面后重新确认；本次未删除"));
        }
        authorization.check().await?;

        let _deletion_serial = if action == "deleteThread" {
            Some(self.deletions.serial.lock().await)
        } else { None };
        if action == "deleteThread" && let Some(record) = self.deletions.get(id) {
            return self.reconcile_deletion(record).await;
        }
        self.check_permanent_deletion(id).await?;
        if matches!(action, "markRead" | "pinThread" | "rename") {
            return self.change_metadata(action, id, payload).await;
        }

        let lock = self.lock(id).await;
        let _guard = {
            let _stage = crate::send_timing::stage("agyLockWaitMs");
            lock.lock_owned().await
        };
        let mut c = self.conversation(id).await?;
        crate::send_timing::set_instance_id(&c.config.instance_id());
        // 若该会话正被 Antigravity App 或外部 agy CLI 占用，禁止 Harness 发起任何发送/压缩/目标/编辑/权限/删除写操作。
        // updateGoal 已按方案 A 固定返回 409 拒绝，无需先触发外部占用探测。
        if matches!(
            action,
            "send"
                | "steerQueued"
                | "compact"
                | "setGoal"
                | "editMessage"
                | "setPermissions"
                | "forkThread"
                | "deleteThread"
        ) {
            let _stage = crate::send_timing::stage("agyExternalOccupiedCheckMs");
            self.ensure_not_externally_occupied(&c).await?;
            // 外部占用探测（尤其 WSL 下）可能耗时数百 ms；完成后立即重读最新内存态，避免沿用过期 active() 快照。
            c = self.conversation(id).await?;
        }

        match action {
            "send" => {
                // 用户确认方案 A（2026-12-01）：拦截发往 agy 的非法 /goal 控制子命令，避免被当成新目标执行。
                let parsed_goal = match parse_antigravity_goal_prompt(payload) {
                    Some(AgyGoalCommand::UnsupportedControl) => {
                        return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                    }
                    other => other,
                };
                // 仅在 saved 锁内明确确认当前会话正在执行时允许入队；空闲时直接通过 ACP 发送。
                if let Some(queued) = self.enqueue_send_if_active(id, payload).await? {
                    return Ok(queued);
                }
                // 空闲会话续发前先同步本地转录，防止外部命令行续聊产生的新轮次被夹在中间而无法追回。
                self.sync_local_transcript_before_write(id).await;
                if let Some(queued) = self.enqueue_send_if_active(id, payload).await? {
                    return Ok(queued);
                }
                c = self.conversation(id).await?;
                let active_goal = match parsed_goal {
                    Some(AgyGoalCommand::Set(objective))
                        if self
                            .native_goal_supported(&c.config, &c.cwd, c.supports_native_goal)
                            .await =>
                    {
                        Some(build_antigravity_turn_goal(&objective, now_ms()))
                    }
                    _ => None,
                };
                let (prev_model, prev_effort, prev_mode, prev_perm_rev, prev_compaction_restore) = (
                    c.model.clone(),
                    c.effort.clone(),
                    c.permission_mode.clone(),
                    c.permission_revision,
                    c.compaction_model_restore.clone(),
                );
                if let Some(mode) = payload["permissionMode"]
                    .as_str()
                    .map(str::trim)
                    .filter(|m| matches!(*m, "default" | "accept-edits" | "auto" | "bypassPermissions"))
                {
                    c.permission_mode = Some(mode.to_owned());
                }
                let (runtime, _) = self.ensure_runtime(&c, false).await?;
                // ensure_runtime 期间若存活 ACP 刚被原生异步唤醒，提前转向入队而不篡改运行中会话的模型/权限配置。
                if let Some(queued) = self.enqueue_send_if_active(id, payload).await? {
                    return Ok(queued);
                }
                if let Err(err) = Self::apply_acp_options(&runtime, &mut c, payload).await {
                    if acp::is_session_not_found(&err) {
                        self.evict_stale_runtime_on_missing_session(id, &runtime)
                            .await;
                    }
                    return Err(err);
                }
                crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
                let (queued_mid_flight, prev_queue_before_unpause) = {
                    let _stage = crate::send_timing::stage("agyPersistOptionsMs");
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        if conv.active() {
                            conv.remote_queue.freeze_pending_if_paused();
                            conv.remote_queue.paused = false;
                            let msg = conv.remote_queue.enqueue(payload.clone(), now_ms());
                            self.persist_locked(&mut saved, None).await?;
                            (Some(msg), None)
                        } else {
                            let prev_queue = conv.remote_queue.paused.then(|| conv.remote_queue.clone());
                            conv.model = c.model.clone();
                            conv.effort = c.effort.clone();
                            conv.permission_mode = c.permission_mode.clone();
                            conv.permission_revision = c.permission_revision;
                            conv.compaction_model_restore = c.compaction_model_restore.clone();
                            if conv.remote_queue.paused {
                                // 直接发送新消息只解除全局暂停标志，先前因失败暂停的旧排队消息及进行中编辑原件仍保持系统 paused 等待人工核对。
                                conv.remote_queue.freeze_pending_if_paused();
                                conv.remote_queue.paused = false;
                            }
                            self.persist_locked(&mut saved, None).await?;
                            (None, prev_queue)
                        }
                    } else {
                        (None, None)
                    }
                };
                if let Some(msg) = queued_mid_flight {
                    // 刚在 apply_acp_options 改过存活连接选项但转入排队时，尽力恢复原模型/权限避免运行中会话配置分裂。
                    Self::restore_acp_options(
                        &runtime,
                        &prev_model,
                        &prev_effort,
                        prev_mode.as_deref(),
                        &c,
                    )
                    .await;
                    crate::send_timing::set_delivery_state("queued");
                    self.queue_changed(id).await;
                    let mut snap = self.queue(id).await?;
                    snap["queued"] = json!(true);
                    snap["queuedMessage"] = msg.view(false);
                    return Ok(snap);
                }
                let dispatch_payload = if active_goal.is_some() {
                    normalize_leading_goal_prompt_payload(payload)
                } else {
                    payload.clone()
                };
                let mut guard_slot = Some(_guard);
                let mut lifecycle_slot = Some(lifecycle);
                match self
                    .dispatch_turn_releasing(
                        id,
                        &runtime,
                        &dispatch_payload,
                        active_goal,
                        &mut guard_slot,
                        &mut lifecycle_slot,
                    )
                    .await
                {
                    Ok(sent) => Ok(sent),
                    Err(err) => {
                        let pre_commit_409 = guard_slot.is_some()
                            && err
                                .downcast_ref::<ApiError>()
                                .is_some_and(|e| e.code == 409 && !e.outcome_unknown);
                        if pre_commit_409 {
                            Self::restore_acp_options(
                                &runtime,
                                &prev_model,
                                &prev_effort,
                                prev_mode.as_deref(),
                                &c,
                            )
                            .await;
                            let (queued_after_409, restored_queue) = {
                                let mut saved = self.saved.lock().await;
                                if let Some(conv) = saved.conversations.get_mut(id) {
                                    conv.model = prev_model;
                                    conv.effort = prev_effort;
                                    conv.permission_mode = prev_mode;
                                    conv.permission_revision = prev_perm_rev;
                                    conv.compaction_model_restore = prev_compaction_restore;
                                    let mut restored_queue = false;
                                    if let Some(prev_queue) = prev_queue_before_unpause
                                        && !conv.remote_queue.paused
                                    {
                                        conv.remote_queue = prev_queue;
                                        restored_queue = true;
                                    }
                                    if conv.active() {
                                        conv.remote_queue.freeze_pending_if_paused();
                                        conv.remote_queue.paused = false;
                                        let msg = conv.remote_queue.enqueue(payload.clone(), now_ms());
                                        self.persist_locked(&mut saved, None).await?;
                                        (Some(msg), false)
                                    } else {
                                        let _ = self.persist_locked(&mut saved, None).await;
                                        (None, restored_queue)
                                    }
                                } else {
                                    (None, false)
                                }
                            };
                            guard_slot.take();
                            lifecycle_slot.take();
                            if let Some(msg) = queued_after_409 {
                                crate::send_timing::set_delivery_state("queued");
                                self.queue_changed(id).await;
                                let mut snap = self.queue(id).await?;
                                snap["queued"] = json!(true);
                                snap["queuedMessage"] = msg.view(false);
                                return Ok(snap);
                            }
                            if restored_queue {
                                self.queue_changed(id).await;
                            }
                        }
                        Err(err)
                    }
                }
            }
            "steerQueued" => {
                let message_id = payload["messageId"].as_str().context("缺少队列消息标识")?;
                let msg = c.remote_queue.ready_by_id(message_id)?;
                self.deliver_queued(id, msg, true, _guard, lifecycle).await
            }
            "removeQueued" => {
                let message_id = payload["messageId"].as_str().context("缺少消息 ID")?;
                {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    conv.remote_queue.remove(message_id)?;
                    self.persist_locked(&mut saved, None).await?;
                }
                self.queue_changed(id).await;
                let mut view = self.queue(id).await?;
                view["messageId"] = json!(message_id);
                Ok(view)
            }
            "pauseQueued" => {
                let message_id = payload["messageId"].as_str().context("缺少消息 ID")?;
                let changed = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    let changed = conv.remote_queue.pause_item(message_id)?;
                    if changed {
                        self.persist_locked(&mut saved, None).await?;
                    }
                    changed
                };
                if changed {
                    self.queue_changed(id).await;
                }
                let mut view = self.queue(id).await?;
                view["messageId"] = json!(message_id);
                Ok(view)
            }
            "resumeQueued" => {
                let message_id = payload["messageId"].as_str().context("缺少消息 ID")?;
                let changed = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    let changed = conv.remote_queue.resume_item(message_id)?;
                    if changed {
                        self.persist_locked(&mut saved, None).await?;
                    }
                    changed
                };
                if changed {
                    self.queue_changed(id).await;
                }
                let mut view = self.queue(id).await?;
                view["messageId"] = json!(message_id);
                Ok(view)
            }
            "reorderQueued" => {
                let ids: Vec<String> = payload["messageIds"]
                    .as_array()
                    .ok_or_else(|| error(400, "缺少排序列表"))?
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                let expected: Option<Vec<String>> = payload["expectedMessageIds"].as_array().map(|arr| {
                    arr.iter().filter_map(Value::as_str).map(str::to_owned).collect()
                });
                {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    conv.remote_queue.reorder_with_expected(expected.as_deref(), &ids)?;
                    self.persist_locked(&mut saved, None).await?;
                }
                self.queue_changed(id).await;
                self.queue(id).await
            }
            "beginQueuedEdit" => {
                let message_id = payload["messageId"].as_str().context("缺少消息 ID")?;
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                let result = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    let res = conv.remote_queue.begin_edit(message_id, edit_id, payload)?;
                    let mut response = conv.remote_queue.snapshot(id, &self.epoch);
                    if let (Some(dst), Some(src)) = (response.as_object_mut(), res.as_object()) {
                        for (k, v) in src { dst.insert(k.clone(), v.clone()); }
                    }
                    response["messageId"] = json!(message_id);
                    self.persist_locked(&mut saved, None).await?;
                    response
                };
                self.queue_changed(id).await;
                Ok(result)
            }
            "editQueued" => {
                if matches!(
                    parse_antigravity_goal_prompt(payload),
                    Some(AgyGoalCommand::UnsupportedControl)
                ) {
                    return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                }
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                let result = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    let res = conv.remote_queue.commit_edit(edit_id, payload)?;
                    let mut response = conv.remote_queue.snapshot(id, &self.epoch);
                    if let (Some(dst), Some(src)) = (response.as_object_mut(), res.as_object()) {
                        for (k, v) in src { dst.insert(k.clone(), v.clone()); }
                    }
                    self.persist_locked(&mut saved, None).await?;
                    response
                };
                self.queue_changed(id).await;
                Ok(result)
            }
            "cancelQueuedEdit" => {
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                let result = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    let res = conv.remote_queue.cancel_edit(edit_id, payload)?;
                    let mut response = conv.remote_queue.snapshot(id, &self.epoch);
                    if let (Some(dst), Some(src)) = (response.as_object_mut(), res.as_object()) {
                        for (k, v) in src { dst.insert(k.clone(), v.clone()); }
                    }
                    self.persist_locked(&mut saved, None).await?;
                    response
                };
                self.queue_changed(id).await;
                Ok(result)
            }
            "dismissQueuedEdit" => {
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                let result = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    if payload["confirmed"] != true {
                        return Err(error(409, "编辑尚未结束，不能清除取回草稿"));
                    }
                    let res = conv.remote_queue.dismiss_edit(edit_id)?;
                    let mut response = conv.remote_queue.snapshot(id, &self.epoch);
                    if let (Some(dst), Some(src)) = (response.as_object_mut(), res.as_object()) {
                        for (k, v) in src { dst.insert(k.clone(), v.clone()); }
                    }
                    self.persist_locked(&mut saved, None).await?;
                    response
                };
                self.queue_changed(id).await;
                Ok(result)
            }
            "setGoal" => {
                if c.active() || c.compacting() {
                    return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
                }
                if !self
                    .native_goal_supported(&c.config, &c.cwd, c.supports_native_goal)
                    .await
                {
                    return Err(error(409, AGY_GOAL_UNAVAILABLE_MSG));
                }
                let (objective, goal_prompt) = extract_antigravity_goal_input(payload)?;
                let now = now_ms();
                let goal = build_antigravity_turn_goal(&objective, now);
                // 空闲会话续发前先同步本地转录，防止外部命令行续聊产生的新轮次被夹在中间而无法追回。
                self.sync_local_transcript_before_write(id).await;
                c = self.conversation(id).await?;
                if c.active() || c.compacting() {
                    return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
                }
                let (prev_model, prev_effort, prev_mode, prev_perm_rev, prev_compaction_restore) = (
                    c.model.clone(),
                    c.effort.clone(),
                    c.permission_mode.clone(),
                    c.permission_revision,
                    c.compaction_model_restore.clone(),
                );
                if let Some(mode) = payload["permissionMode"]
                    .as_str()
                    .map(str::trim)
                    .filter(|m| matches!(*m, "default" | "accept-edits" | "auto" | "bypassPermissions"))
                {
                    c.permission_mode = Some(mode.to_owned());
                }
                let (runtime, _) = self.ensure_runtime(&c, false).await?;
                if self.conversation(id).await?.active() {
                    return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
                }
                if let Err(err) = Self::apply_acp_options(&runtime, &mut c, payload).await {
                    if acp::is_session_not_found(&err) {
                        self.evict_stale_runtime_on_missing_session(id, &runtime)
                            .await;
                    }
                    return Err(err);
                }
                let became_active_for_goal = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    if conv.active() || conv.compacting() {
                        true
                    } else {
                        conv.model = c.model.clone();
                        conv.effort = c.effort.clone();
                        conv.permission_mode = c.permission_mode.clone();
                        conv.permission_revision = c.permission_revision;
                        conv.compaction_model_restore = c.compaction_model_restore.clone();
                        self.persist_locked(&mut saved, None).await?;
                        false
                    }
                };
                if became_active_for_goal {
                    Self::restore_acp_options(
                        &runtime,
                        &prev_model,
                        &prev_effort,
                        prev_mode.as_deref(),
                        &c,
                    )
                    .await;
                    return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
                }
                let mut goal_payload = payload.clone();
                // 用户确认方案 A（2026-12-01）：原文透传 `/goal <objective>` 交给 agy 原生目标机制执行。
                goal_payload["prompt"] = json!(goal_prompt);
                let mut guard_slot = Some(_guard);
                let mut lifecycle_slot = Some(lifecycle);
                let mut sent = match self
                    .dispatch_turn_releasing(
                        id,
                        &runtime,
                        &goal_payload,
                        Some(goal),
                        &mut guard_slot,
                        &mut lifecycle_slot,
                    )
                    .await
                {
                    Ok(sent) => sent,
                    Err(err) => {
                        let pre_commit_409 = guard_slot.is_some()
                            && err
                                .downcast_ref::<ApiError>()
                                .is_some_and(|e| e.code == 409 && !e.outcome_unknown);
                        if pre_commit_409 {
                            Self::restore_acp_options(
                                &runtime,
                                &prev_model,
                                &prev_effort,
                                prev_mode.as_deref(),
                                &c,
                            )
                            .await;
                            let mut saved = self.saved.lock().await;
                            if let Some(conv) = saved.conversations.get_mut(id) {
                                conv.model = prev_model;
                                conv.effort = prev_effort;
                                conv.permission_mode = prev_mode;
                                conv.permission_revision = prev_perm_rev;
                                conv.compaction_model_restore = prev_compaction_restore;
                                let _ = self.persist_locked(&mut saved, None).await;
                            }
                        }
                        return Err(err);
                    }
                };
                // 返回前复核实时轮次状态：若本轮极快完成并已被 finish_turn 清空，不得把旧目标回填复活目标条。
                let live_goal = {
                    let saved = self.saved.lock().await;
                    saved
                        .conversations
                        .get(id)
                        .filter(|conv| {
                            conv.active()
                                && conv.active_turn_id.as_deref() == sent["turnId"].as_str()
                                && !conv.goal.is_null()
                        })
                        .map(|conv| conv.goal.clone())
                };
                sent["goal"] = live_goal.unwrap_or(Value::Null);
                sent["goalSubmission"] = json!({
                    "action": "setGoal",
                    "threadId": id,
                    "phase": "complete",
                    "firstTurnAccepted": true,
                    "goalSet": "succeeded",
                });
                Ok(sent)
            }
            "updateGoal" => {
                // 用户确认方案 A（2026-12-01）：官方 agy acp 仅支持 `/goal <objective>`，不提供目标编辑/暂停/恢复/清除接口。
                Err(error(409, AGY_GOAL_UPDATE_UNSUPPORTED_MSG))
            }
            "editMessage" => {
                // 用户要求（2026-12-02）：Antigravity 仅开放最后一条原始用户消息通过官方 `/rewind` 编辑，
                // 并连带回退本轮工作区已修改文件（由前端编辑框按钮行左侧明示）。
                let parsed_goal = match parse_antigravity_goal_prompt(payload) {
                    Some(AgyGoalCommand::UnsupportedControl) => {
                        return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                    }
                    other => other,
                };
                if c.active() || c.compacting() {
                    return Err(error(409, "请等待 Antigravity 结束当前执行后再编辑最后一条消息"));
                }
                if !c.remote_queue.messages.is_empty()
                    || c.remote_queue.edits.values().any(|e| e.state == "editing")
                    || self.requests.lock().await.get(id).is_some_and(|r| !r.is_empty())
                {
                    return Err(error(409, "请先处理待发送消息、队列编辑和审批，再编辑最后一条消息"));
                }
                // 回退前强制校验并同步最新本地转录（Fail-Closed），避免外部新增轮次或未落盘轮次导致误回退上一轮。
                self.sync_local_transcript_strict_for_edit(id, &c).await?;
                c = self.conversation(id).await?;
                if c.active() || c.compacting() {
                    return Err(error(409, "请等待 Antigravity 结束当前执行后再编辑最后一条消息"));
                }
                if !c.remote_queue.messages.is_empty()
                    || c.remote_queue.edits.values().any(|e| e.state == "editing")
                    || self.requests.lock().await.get(id).is_some_and(|r| !r.is_empty())
                {
                    return Err(error(409, "请先处理待发送消息、队列编辑和审批，再编辑最后一条消息"));
                }
                if !c.edit_history_head.is_empty()
                    && payload["historyHead"].as_str() != Some(c.edit_history_head.as_str())
                {
                    return Err(error(409, "最后一条消息已变化，请取消后重新编辑。"));
                }
                let Some((editable_turn_id, editable_msg_id)) = c.editable_last_message() else {
                    return Err(error(409, "当前仅支持编辑 Antigravity 空闲会话的最后一条原始用户消息"));
                };
                if payload["turnId"].as_str() != Some(editable_turn_id.as_str())
                    || payload["messageId"].as_str() != Some(editable_msg_id.as_str())
                {
                    return Err(error(409, "Antigravity 仅支持编辑最后一条消息，请取消后重新编辑。"));
                }
                let target_idx = c.turns.len() - 1;
                let original = c.turns[target_idx]["items"]
                    .as_array()
                    .and_then(|items| {
                        items.iter().find(|item| {
                            item["type"] == "userMessage"
                                && item["id"].as_str() == Some(editable_msg_id.as_str())
                        })
                    })
                    .ok_or_else(|| error(409, "最后一条消息已变化，请取消后重新编辑。"))?;
                let original_text = original["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|part| part["type"] == "text")
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let mut edited_payload =
                    crate::input_files::retain_history_files(&self.directory, original, payload)?;
                // 保留原消息附带图片（含统一暂存 localImage、内联 image 与外部本地转录同步而来的图片；外部图片无法安全还原时 Fail-Closed 拦截）。
                let mut preserved_images: Vec<Value> = original["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|part| match part["type"].as_str() {
                        Some("localImage") => part["path"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .map(|path| json!({ "localPath": path })),
                        Some("image") => part["url"]
                            .as_str()
                            .or_else(|| part["dataUrl"].as_str())
                            .filter(|s| !s.is_empty())
                            .map(|url| json!({ "dataUrl": url })),
                        _ => None,
                    })
                    .collect();
                if preserved_images.is_empty() {
                    preserved_images = self.resolve_external_media_images(&c, original).await?;
                }
                edited_payload["images"] = json!(preserved_images);
                // 在触发不可逆 `/rewind` 前按当前实例已知图片能力完成提示词块校验，避免无效载荷先回退磁盘与历史。
                let known_supports_image = self
                    .runtimes
                    .lock()
                    .await
                    .get(id)
                    .map(|rt| rt.supports_image)
                    .unwrap_or(true);
                projection::validate_prompt_inputs(&edited_payload, known_supports_image)?;

                let active_goal = match parsed_goal {
                    Some(AgyGoalCommand::Set(objective))
                        if self
                            .native_goal_supported(&c.config, &c.cwd, c.supports_native_goal)
                            .await =>
                    {
                        Some(build_antigravity_turn_goal(&objective, now_ms()))
                    }
                    _ => None,
                };
                if let Some(mode) = edited_payload["permissionMode"]
                    .as_str()
                    .map(str::trim)
                    .filter(|m| matches!(*m, "default" | "accept-edits" | "auto" | "bypassPermissions"))
                {
                    c.permission_mode = Some(mode.to_owned());
                }

                // 遵守 `lifecycle_gate -> thread_lock -> discover:<inst_id>` 严格锁序：
                // 优雅关闭自身持有的空闲 ACP 连接后，再做一次无豁免 Fail-Closed 外部占用复核，确认无外部客户端持有句柄后才执行 `/rewind`。
                let discovery_gate =
                    self.lock(&format!("discover:{}", c.config.instance_id())).await;
                let discovery_guard = discovery_gate.lock().await;
                self.publish(json!({
                    "method": "thread/editProgress",
                    "params": { "threadId": id, "stage": "rewinding" }
                }));
                self.close_idle_runtime_for_maintenance(id, &c.native_id)
                    .await?;
                self.ensure_maintenance_unoccupied(None, &c.config, &c.native_id, "目标会话")
                    .await?;

                let before_transcript_len = self.probe_transcript_file_len(&c).await;
                // 用户要求（2026-12-03）优化 Antigravity 历史编辑响应速度：
                // 实测 `agy acp` 冷启动耗时 90% 以上在 `initialize + authenticate`（3.3–11.6s），且此阶段不触碰任何会话 `.db` 或锁；
                // 预热仍与 `/rewind` TUI 并行，但必须在 `openpty` 返回并通知就绪后再启动，
                // 因为 Windows ConPTY 创建期间的临时可继承句柄会被并发子进程继承并导致 PTY 收尾阻塞。
                let (pty_ready_tx, pty_ready_rx) = tokio::sync::oneshot::channel();
                let mut prewarm_task = AbortOnDrop::new(tokio::spawn({
                    let service = self.clone();
                    let prewarm_conv = c.clone();
                    async move {
                        run_prewarm_after_pty_ready(pty_ready_rx, || async move {
                            service.prewarm_acp_client(&prewarm_conv, false).await
                        })
                        .await
                    }
                }));
                let outcome = match self
                    .rewind_last_message_via_tui(&c, &original_text, pty_ready_tx)
                    .await
                {
                    Ok(outcome) => outcome,
                    Err(err) => {
                        if let Some(handle) = prewarm_task.take() {
                            if handle.is_finished() {
                                if let Ok(Ok(prewarmed)) = handle.await {
                                    prewarmed.client.close().await;
                                }
                            } else {
                                // AcpClient 子进程配置了 kill_on_drop(true)，中止任务会立即回收未绑定会话的空 ACP 进程。
                                handle.abort();
                            }
                        }
                        return Err(err);
                    }
                };

                let dispatch_payload = if active_goal.is_some() {
                    normalize_leading_goal_prompt_payload(&edited_payload)
                } else {
                    edited_payload.clone()
                };

                self.publish(json!({
                    "method": "thread/editProgress",
                    "params": { "threadId": id, "stage": "reconnecting" }
                }));
                let prewarmed = match prewarm_task.take() {
                    Some(handle) => match handle.await {
                        Ok(Ok(client)) => Some(client),
                        Ok(Err(_)) | Err(_) => None,
                    },
                    None => None,
                };

                let runtime = match outcome {
                    rewind_tui::RewindOutcome::RewoundInPlace => {
                        let persist_res: anyhow::Result<()> = async {
                            let mut saved = self.saved.lock().await;
                            let conv = saved
                                .conversations
                                .get_mut(id)
                                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                            conv.turns.truncate(target_idx);
                            conv.passive_wakeup.reset_all();
                            conv.passive_wakeup.dirty_since_sync = true;
                            conv.passive_wakeup.allow_unbaselined_idle_capture = true;
                            conv.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
                            conv.updated_at = now_ms();
                            conv.rewound_transcript_len =
                                before_transcript_len.or(Some(conv.local_transcript_len));
                            // 清零回退前旧水位，避免重发首轮把回退前 mtime/len 当基线，同时首捕许可仅限紧后单次派发消费一次。
                            conv.local_transcript_mtime_ms = 0;
                            conv.local_transcript_len = 0;
                            conv.observed_checkpoint_step = None;
                            conv.observed_usage_step = None;
                            conv.token_usage = Value::Null;
                            conv.goal = Value::Null;
                            conv.permission_mode = c.permission_mode.clone();
                            self.persist_locked(&mut saved, Some(id)).await?;
                            Ok(())
                        }
                        .await;
                        if let Err(err) = persist_res {
                            if let Some(p) = prewarmed {
                                p.client.close().await;
                            }
                            return Err(err);
                        }
                        self.subagent_discovery_cache.lock().await.remove(id);
                        drop(discovery_guard);
                        self.publish(json!({
                            "method": "remote/threadReverted",
                            "params": { "threadId": id }
                        }));
                        c = match self.conversation(id).await {
                            Ok(conv) => conv,
                            Err(err) => {
                                if let Some(p) = prewarmed {
                                    p.client.close().await;
                                }
                                return Err(err);
                            }
                        };
                        let (rt, _) = self
                            .ensure_runtime_with_prewarm(&c, false, prewarmed)
                            .await?;
                        if let Err(err) = Self::apply_acp_options(&rt, &mut c, &edited_payload).await {
                            if acp::is_session_not_found(&err) {
                                self.evict_stale_runtime_on_missing_session(id, &rt).await;
                            }
                            return Err(err);
                        }
                        self.save_options(&c).await?;
                        rt
                    }
                    rewind_tui::RewindOutcome::ClearedToNewSession => {
                        // 单轮会话回退已不可逆地还原工作区并清空官方 TUI 会话（原磁盘轨迹仍保留旧首轮）：
                        // 先立即把旧 native_id 移入 superseded_native_ids 并清空轮次与指标落盘，
                        // 确保即便后续建连/派发失败，会话也已与工作区事实一致且无法触发二次 `/rewind`。
                        let persist_res: anyhow::Result<()> = async {
                            let mut saved = self.saved.lock().await;
                            let conv = saved
                                .conversations
                                .get_mut(id)
                                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                            let old_native = conv.native_id.clone();
                            if !old_native.is_empty()
                                && !conv.superseded_native_ids.iter().any(|s| s == &old_native)
                            {
                                conv.superseded_native_ids.push(old_native);
                            }
                            conv.native_id.clear();
                            conv.turns.clear();
                            conv.passive_wakeup.reset_all();
                            conv.passive_wakeup.confirmed_no_transcript_on_disk = true;
                            conv.local_transcript_len = 0;
                            conv.local_transcript_mtime_ms = 0;
                            conv.local_projection_version = 0;
                            conv.rewound_transcript_len = None;
                            conv.observed_checkpoint_step = None;
                            conv.observed_usage_step = None;
                            conv.token_usage = Value::Null;
                            conv.goal = Value::Null;
                            conv.supports_native_goal = None;
            conv.supports_native_fork = None;
                            conv.compaction_model_restore = None;
                            conv.history_loaded = true;
                            conv.permission_mode = c.permission_mode.clone();
                            conv.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
                            conv.updated_at = now_ms();
                            self.persist_locked(&mut saved, Some(id)).await?;
                            Ok(())
                        }
                        .await;
                        if let Err(err) = persist_res {
                            if let Some(p) = prewarmed {
                                p.client.close().await;
                            }
                            return Err(err);
                        }
                        self.subagent_discovery_cache.lock().await.remove(id);
                        self.publish(json!({
                            "method": "remote/threadReverted",
                            "params": { "threadId": id }
                        }));
                        c = match self.conversation(id).await {
                            Ok(conv) => conv,
                            Err(err) => {
                                if let Some(p) = prewarmed {
                                    p.client.close().await;
                                }
                                return Err(err);
                            }
                        };
                        let (new_runtime, _, channels, initial_commands) = match prewarmed {
                            Some(p) if p.is_compatible(&c, true) => {
                                self.finish_start_runtime(p, &c, true).await?
                            }
                            Some(p) => {
                                p.client.close().await;
                                self.start_runtime(&c, true).await?
                            }
                            None => self.start_runtime(&c, true).await?,
                        };
                        let prepared = async {
                            Self::apply_acp_options(&new_runtime, &mut c, &edited_payload).await?;
                            projection::validate_prompt_inputs(
                                &dispatch_payload,
                                new_runtime.supports_image,
                            )?;
                            let mut saved = self.saved.lock().await;
                            let conv = saved
                                .conversations
                                .get_mut(id)
                                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                            conv.native_id = new_runtime.native_session_id.clone();
                            conv.model = c.model.clone();
                            conv.effort = c.effort.clone();
                            conv.permission_mode = c.permission_mode.clone();
                            conv.permission_revision = c.permission_revision;
                            conv.compaction_model_restore = c.compaction_model_restore.clone();
                            conv.updated_at = now_ms();
                            self.persist_locked(&mut saved, None).await?;
                            Ok::<_, anyhow::Error>(())
                        }
                        .await;
                        if let Err(err) = prepared {
                            let _ = new_runtime
                                .client
                                .session_close(&new_runtime.native_session_id)
                                .await;
                            new_runtime.client.close().await;
                            return Err(err);
                        }
                        drop(discovery_guard);
                        self.runtimes
                            .lock()
                            .await
                            .insert(id.into(), new_runtime.clone());
                        if let Some((commands, supports_goal)) = initial_commands {
                            self.record_available_commands(id, commands, supports_goal)
                                .await;
                        }
                        self.spawn_runtime_pumps(id.into(), new_runtime.clone(), channels);
                        new_runtime
                    }
                };

                self.publish(json!({
                    "method": "thread/editProgress",
                    "params": { "threadId": id, "stage": "sending" }
                }));
                let mut guard_slot = Some(_guard);
                let mut lifecycle_slot = Some(lifecycle);
                let mut sent = self
                    .dispatch_turn_releasing(
                        id,
                        &runtime,
                        &dispatch_payload,
                        active_goal,
                        &mut guard_slot,
                        &mut lifecycle_slot,
                    )
                    .await?;
                sent["edited"] = json!(true);
                Ok(sent)
            }
            "setPermissions" => {
                // 用户要求 Antigravity 去除计划模式，增加无限制模式（bypassPermissions）；
                // 切入/切出无限制模式时，若当前会话空闲则关闭旧 ACP 连接，使下一轮按新启动参数接回。
                let mode = payload["permissionMode"]
                    .as_str()
                    .filter(|m| matches!(*m, "default" | "accept-edits" | "auto" | "bypassPermissions"))
                    .ok_or_else(|| error(400, "Antigravity 权限模式无效"))?;
                let want_skip = mode == "bypassPermissions";
                let mut applied_live = false;
                let current_runtime = self.runtimes.lock().await.get(id).cloned();
                if let Some(rt) = current_runtime
                    && rt.client.is_live()
                {
                    if rt.dangerously_skip_permissions == want_skip {
                        if !want_skip {
                            if let Err(err) = Self::set_native_mode(&rt, mode).await {
                                if acp::is_session_not_found(&err) {
                                    self.evict_stale_runtime_on_missing_session(id, &rt).await;
                                }
                                return Err(err);
                            }
                        }
                        applied_live = true;
                    } else {
                        // 在 saved 写锁内按 `saved -> requests / runtimes` 锁序核对 !active() 且无待处理审批/表单后再原子摘除旧 runtime。
                        let old_rt = {
                            let saved = self.saved.lock().await;
                            let is_active = saved
                                .conversations
                                .get(id)
                                .is_none_or(Conversation::active);
                            let has_requests = self
                                .requests
                                .lock()
                                .await
                                .get(id)
                                .is_some_and(|map| !map.is_empty());
                            if !is_active && !has_requests {
                                self.runtimes.lock().await.remove(id)
                            } else {
                                None
                            }
                        };
                        if let Some(old_rt) = old_rt {
                            let _ = old_rt.client.session_close(&old_rt.native_session_id).await;
                            old_rt.client.close().await;
                        }
                    }
                }
                let instance_id = c.config.instance_id();
                let rev = {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    conv.permission_mode = Some(mode.to_owned());
                    conv.permission_revision += 1;
                    let rev = conv.permission_revision;
                    self.persist_locked(&mut saved, None).await?;
                    rev
                };
                // 必须同时返回并广播 instanceId 与 appliesTo，以通过前端 changeComposerPermissions 回执核对。
                let applies_to = if applied_live { "immediate" } else { "nextTurn" };
                self.publish(json!({
                    "method": "thread/settings/updated",
                    "params": {
                        "threadId": id,
                        "instanceId": instance_id,
                        "permissionMode": mode,
                        "permissionRevision": rev,
                        "appliesTo": applies_to,
                    }
                }));
                Ok(json!({
                    "ok": true,
                    "threadId": id,
                    "instanceId": instance_id,
                    "permissionMode": mode,
                    "permissionRevision": rev,
                    "appliesTo": applies_to,
                }))
            }
            "stop" => {
                let mut storage_error = None;
                let mut cleared_idle_goal = false;
                let turn_id = {
                    let mut saved = self.saved.lock().await;
                    let pause = |conv: &mut Conversation| {
                        conv.remote_queue.pause("收到停止请求，队列已暂停");
                    };
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        // 用户要求停止失败不能假成功；先暂停后续派发，不能在原生取消前声称任务已停止。
                        pause(conv);
                        let turn_id = conv
                            .active_turn_id
                            .clone()
                            .or_else(|| conv.passive_wakeup.turn_id.clone())
                            .or_else(|| {
                                conv.turns
                                    .last()
                                    .filter(|turn| turn["status"] == "inProgress")
                                    .and_then(|turn| turn["id"].as_str())
                                    .map(str::to_owned)
                            });
                        // 会话已空闲时清理任何残留的单轮运行态目标；执行中则等待 finish_turn 随原生终态一并清除。
                        let prev_goal = conv.goal.clone();
                        if turn_id.is_none() && !conv.goal.is_null() {
                            conv.goal = Value::Null;
                            cleared_idle_goal = true;
                        }
                        if let Err(failure) = self.persist_locked(&mut saved, Some(id)).await {
                            // 存储故障已全局阻止自动派发，仍允许请求原生停止；不把未保存的暂停或 goal 清理报告为成功。
                            // persist_locked 已将业务字段恢复为干净基线（或早退回滚）：这里先还原未落盘的 goal，
                            // 再保留本进程的暂停意图并显式发布到 published，保证 queue_changed 与空闲/断连早退路径一致。
                            storage_error = Some(format!("{failure:#}"));
                            if let Some(conv) = saved.conversations.get_mut(id) {
                                if cleared_idle_goal {
                                    conv.goal = prev_goal;
                                }
                                pause(conv);
                            }
                            cleared_idle_goal = false;
                            self.saved.publish(&saved);
                            self.saved.suppress_drop_publish();
                        }
                        turn_id
                    } else {
                        None
                    }
                };
                self.queue_changed(id).await;
                if cleared_idle_goal && storage_error.is_none() {
                    self.publish(json!({
                        "method": "thread/goal/cleared",
                        "params": { "threadId": id },
                    }));
                }
                let has_requests = self.requests.lock().await.get(id).is_some_and(|r| !r.is_empty());
                if turn_id.is_none() && !has_requests {
                    if let Some(failure) = storage_error {
                        return Err(error(503, format!("Antigravity 队列暂停状态保存失败：{failure}")));
                    }
                    return Ok(json!({"ok":true,"threadId":id,"stopped":true}));
                }
                let runtime = self.runtimes.lock().await.get(id).cloned()
                    .filter(|rt| rt.client.is_live())
                    .ok_or_else(|| error(503, "Antigravity ACP 连接已断开，无法确认任务已停止"))?;
                runtime.client.session_cancel(&runtime.native_session_id).await.map_err(|failure| {
                    let mut error = ApiError::new(
                        503, format!("Antigravity 停止请求发送失败：{failure}"),
                    );
                    error.outcome_unknown = failure
                        .downcast_ref::<crate::service_transport::DispatchFailure>()
                        .is_some_and(|dispatch| dispatch.dispatched);
                    error
                })?;
                let mut passive_stop_gen = None;
                {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        if let Some(turn) = conv.turns.iter_mut().find(|turn| {
                            turn["status"] == "inProgress"
                                && turn_id.as_deref().is_some_and(|id| turn["id"] == id)
                        }) {
                            turn["_stopRequested"] = json!(true);
                            if storage_error.is_none()
                                && let Err(failure) = self.persist_locked(&mut saved, Some(id)).await {
                                storage_error = Some(format!("{failure:#}"));
                            }
                        } else if conv.active_turn_id.is_none() && conv.passive_wakeup.is_active() {
                            // 实时核对而非沿用 session_cancel 前旧快照：受管轮次刚结束转入被动唤醒时同样触发 AfterStop。
                            conv.passive_wakeup.stop_requested = true;
                            conv.passive_wakeup.stop_deadline_ms = Some(
                                now_ms().saturating_add(PASSIVE_STOP_MAX_DELAY.as_millis() as u64),
                            );
                            passive_stop_gen = Some(self.bump_passive_settle_gen(id));
                        } else {
                            // 即使本次停止仅命中待审批请求或会话刚在 session_cancel 期间结束，
                            // 仍写入停止冷却戳，阻止紧随取消帧到达的尾部残帧误重入被动活跃态。
                            conv.passive_wakeup.recent_stopped_at_ms = Some(now_ms());
                        }
                    }
                }
                if let Some(settle_gen) = passive_stop_gen {
                    self.spawn_passive_settle(
                        id,
                        settle_gen,
                        PassiveSettleMode::AfterStop(PASSIVE_STOP_SETTLE_DELAY),
                    );
                }
                self.cancel_pending_permissions(id, &runtime).await?;
                if let Some(failure) = storage_error {
                    let mut error = ApiError::new(
                        503, format!("Antigravity 停止请求已发送，但状态保存失败：{failure}"),
                    );
                    error.outcome_unknown = true;
                    return Err(error.into());
                }
                // 此回执只确认取消通知已写入；执行状态及工具终态仍由原生 prompt 最终结果收尾。
                Ok(json!({ "ok": true, "threadId": id, "stopRequested": true }))
            }
            "approve" | "answer" => {
                let req_id = payload["requestId"]
                    .as_str()
                    .or_else(|| payload["id"].as_str())
                    .context("缺少请求标识")?;
                let pending = self
                    .requests
                    .lock()
                    .await
                    .get(id)
                    .and_then(|map| map.get(req_id))
                    .cloned()
                    .ok_or_else(|| error(404, "该审批或提问请求已处理或已过期"))?;
                let _response = pending.response_gate.lock().await;
                if !self.pending_request_exists(id, req_id, &pending).await {
                    return Err(error(404, "该审批或提问请求已处理或已过期"));
                }
                let rt = self
                    .runtimes
                    .lock()
                    .await
                    .get(id)
                    .cloned()
                    .ok_or_else(|| error(409, "Antigravity ACP 会话连接已断开"))?;
                if !Arc::ptr_eq(&rt, &pending.runtime) || rt.native_session_id != c.native_id || !rt.client.is_live() {
                    return Err(error(409, "问题所属的原生连接已变化，请重新核对"));
                }
                let reply = pending.reply(action, payload)?;
                let question_answers = match &pending.kind {
                    PendingRequestKind::Form(form) => form.answers_summary(&reply),
                    PendingRequestKind::Permission(mapped) => {
                        elicitation::permission_question_answers(mapped, &reply)
                    }
                };
                // 连接/写入失败保留原请求；只有原生管道接收答复后才移除，避免提问凭空消失。
                rt.client.respond_result(pending.rpc_id.clone(), reply).await.map_err(|failure| {
                    let mut error = ApiError::new(503, format!("Antigravity 答复未确认：{failure}"));
                    error.outcome_unknown = failure.downcast_ref::<crate::service_transport::DispatchFailure>()
                        .is_some_and(|dispatch| dispatch.dispatched);
                    anyhow::Error::from(error)
                })?;
                // 严格遵守全局锁序 `saved -> requests / passive_settle_gen`：
                // 在移除待审批请求与持久化问答项之前先刷新 passive_settle_gen，防止旧看门狗在中间窗口趁 requests 为空误判空闲。
                let passive_gen = {
                    let saved = self.saved.lock().await;
                    let next_gen = saved.conversations.get(id).and_then(|conv| {
                        (conv.active_turn_id.is_none()
                            && conv.passive_wakeup.is_active()
                            && !conv.passive_wakeup.stop_requested)
                            .then(|| self.bump_passive_settle_gen(id))
                    });
                    if let Some(requests) = self.requests.lock().await.get_mut(id) {
                        requests.remove(req_id);
                    }
                    next_gen
                };
                if let Some(settle_gen) = passive_gen {
                    self.spawn_passive_settle(id, settle_gen, PassiveSettleMode::ActivityWatchdog);
                }
                if let Some(answers) = question_answers {
                    // 用户要求补齐 Antigravity 问答回复气泡：答复被原生管道确认接收后，
                    // 就地把已确认的结构化问答写入对应 ask_question 工具项（无匹配工具项时补写稳定已完成项）、
                    // 持久化当前会话轮次到磁盘并清理内部字段后推送前端；若后台流已抢先写入匹配的原生气泡则直接复用避免竞态双气泡。
                    let answer_titles = projection::extract_question_titles_from_answers(&answers);
                    let mut emitted: Option<(String, Value)> = None;
                    {
                        let mut saved = self.saved.lock().await;
                        if let Some(conv) = saved.conversations.get_mut(id) {
                            let target_turn_idx = pending
                                .turn_id
                                .as_deref()
                                .and_then(|tid| conv.turns.iter().rposition(|t| t["id"].as_str() == Some(tid)))
                                .or_else(|| conv.turns.len().checked_sub(1));
                            if let Some(t_idx) = target_turn_idx {
                                let turn = &mut conv.turns[t_idx];
                                let turn_id = turn["id"].as_str().unwrap_or("").to_owned();
                                if !turn["items"].is_array() {
                                    turn["items"] = json!([]);
                                }
                                let items = turn["items"].as_array_mut().unwrap();
                                // 1) 竞态防护：若后台 handle_session_update 在本分支拿锁前已写入匹配的原生 ask_question 气泡，直接复用，绝不重复追加兜底项。
                                let already_projected_native_idx = match &pending.kind {
                                    PendingRequestKind::Permission(mapped) => {
                                        let tool_item_id = format!("agy-tool-{}", mapped.tool_call_id);
                                        items.iter().rposition(|item| {
                                            item["id"] == tool_item_id
                                                && item.get("questionAnswers").is_some_and(Value::is_array)
                                        })
                                    }
                                    PendingRequestKind::Form(_) => (!answer_titles.is_empty()).then(|| {
                                        items.iter().rposition(|item| {
                                            item["type"] == "dynamicToolCall"
                                                && item["source"] == "antigravity"
                                                && item["tool"] == "ask_question"
                                                && !item["id"].as_str().is_some_and(|s| s.starts_with("agy-question-reply-"))
                                                && item.get("questionAnswers").and_then(Value::as_array)
                                                    .is_some_and(|existing| projection::extract_question_titles_from_answers(existing) == answer_titles)
                                        })
                                    }).flatten(),
                                };
                                let mut should_persist = false;
                                let updated_item = if let Some(native_idx) = already_projected_native_idx {
                                    items[native_idx].clone()
                                } else {
                                    // 2) 仅匹配当前进行中且未绑定答案的 ask_question（优先按题干精准匹配），防止覆写同轮已跳过/失败的旧问答。
                                    let existing_idx = match &pending.kind {
                                        PendingRequestKind::Permission(mapped) => {
                                            let tool_item_id = format!("agy-tool-{}", mapped.tool_call_id);
                                            items.iter().rposition(|item| item["id"] == tool_item_id)
                                        }
                                        PendingRequestKind::Form(_) => {
                                            let title_match = (!answer_titles.is_empty()).then(|| {
                                                items.iter().rposition(|item| {
                                                    item["type"] == "dynamicToolCall"
                                                        && item["source"] == "antigravity"
                                                        && item["tool"] == "ask_question"
                                                        && item["status"] == "inProgress"
                                                        && item.get("questionAnswers").is_none()
                                                        && projection::extract_question_titles_from_args(&item["arguments"]) == answer_titles
                                                })
                                            }).flatten();
                                            title_match.or_else(|| {
                                                let open_unscoped: Vec<usize> = items
                                                    .iter()
                                                    .enumerate()
                                                    .filter(|(_, item)| {
                                                        item["type"] == "dynamicToolCall"
                                                            && item["source"] == "antigravity"
                                                            && item["tool"] == "ask_question"
                                                            && item["status"] == "inProgress"
                                                            && item.get("questionAnswers").is_none()
                                                            && projection::extract_question_titles_from_args(&item["arguments"]).is_empty()
                                                    })
                                                    .map(|(i, _)| i)
                                                    .collect();
                                                (open_unscoped.len() == 1).then(|| open_unscoped[0])
                                            })
                                        }
                                    };
                                    should_persist = true;
                                    let completed_at = now_ms();
                                    if let Some(item_idx) = existing_idx {
                                        let item = &mut items[item_idx];
                                        item["type"] = json!("dynamicToolCall");
                                        item["source"] = json!("antigravity");
                                        item["tool"] = json!("ask_question");
                                        item["status"] = json!("completed");
                                        item["success"] = json!(true);
                                        if item.get("completedAtMs").is_none() {
                                            item["completedAtMs"] = json!(completed_at);
                                        }
                                        item["questionAnswers"] = json!(answers);
                                        item.clone()
                                    } else {
                                        let item = json!({
                                            "id": format!("agy-question-reply-{req_id}"),
                                            "type": "dynamicToolCall",
                                            "source": "antigravity",
                                            "tool": "ask_question",
                                            "status": "completed",
                                            "success": true,
                                            "completedAtMs": completed_at,
                                            "questionAnswers": answers,
                                        });
                                        items.push(item.clone());
                                        item
                                    }
                                };
                                if should_persist
                                    && let Err(err) = self.persist_locked(&mut saved, Some(id)).await
                                {
                                    eprintln!("[elves-harness] antigravity questionAnswers 持久化失败 ({id}): {err}");
                                }
                                emitted = Some((turn_id, sanitize_emitted_item(updated_item)));
                            }
                        }
                    }
                    if let Some((turn_id, item)) = emitted {
                        self.publish(json!({
                            "method": "item/completed",
                            "params": { "threadId": id, "turnId": turn_id, "item": item }
                        }));
                    }
                }
                self.requests_changed(id).await;
                self.publish(json!({
                    "method": "serverRequest/resolved",
                    "params": { "threadId": id, "requestId": req_id }
                }));
                Ok(json!({ "ok": true, "threadId": id, "requestId": req_id }))
            }
            "forkThread" => self.fork_thread(id, payload, authorization).await,
            "deleteThread" => self.delete_permanently(&c, payload, authorization).await,
            "warmSession" => Ok(json!({ "ok": true, "threadId": id, "warm": false })),
            "compact" => {
                // 在 saved 写锁内复核执行中状态：执行中入队、空闲直接启动压缩，避免异步占用探测后误入队。
                if let Some(queued) = self.enqueue_compact_if_active(id, payload).await? {
                    return Ok(queued);
                }
                self.start_compaction(id, payload).await
            }
            _ => Err(error(409, "此操作暂不支持 Antigravity 会话")),
        }
    }

    /// 用户要求（2026-12-07）：通过官方 `agy acp` 标准 `session/fork` 在当前工作区从最新进度分支出新会话。
    /// - 只允许源会话当前工作区，拒绝客户端指定 cwd/worktree/destination/beforeTurnId 等字段；
    /// - 官方 `agy acp` 仅支持从最新进度分支（不支持从较早历史回复截断），因此传入 `turnId` 时必须核对为当前最后一轮且已结束，
    ///   较早历史轮次或运行中轮次明确返回 409；
    /// - 创建成功后的模型/权限同步失败仅记为 warning，绝不把已创建的分支报失败诱发重复创建。
    async fn fork_thread(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
        _authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if [
            "cwd",
            "workspaceRoots",
            "worktree",
            "destination",
            "ephemeral",
            "beforeTurnId",
        ]
        .iter()
        .any(|key| payload.get(key).is_some())
        {
            return Err(error(400, "分支只支持源会话的当前工作区"));
        }
        let turn_id = match payload.get("turnId") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|value| !value.is_empty() && value.len() <= 120)
                    .ok_or_else(|| error(400, "分支轮次无效"))?
                    .to_owned(),
            ),
        };
        let initial = self.conversation(id).await?;
        self.deletions
            .barrier(&initial.config.instance_id(), &initial.native_id)?;
        if initial.native_id.is_empty() {
            return Err(error(409, "当前 Antigravity 会话尚未建立原生会话，暂不能分支"));
        }
        if initial.active() {
            return Err(error(409, "当前 Antigravity 会话正在执行中，请等待本轮结束或停止后再分支"));
        }
        if initial.compacting() {
            return Err(error(409, "当前 Antigravity 会话正在压缩上下文，请在压缩完成后再分支"));
        }
        if self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|map| !map.is_empty())
        {
            return Err(error(409, "当前 Antigravity 会话存在待处理审批或问答，请先处理后再分支"));
        }

        // 先同步源会话最新本地转录，保证分支继承的历史与末轮核对基于磁盘最新状态。
        self.sync_local_transcript_before_write(id).await;
        let c = self.conversation(id).await?;
        self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
        if c.native_id.is_empty() {
            return Err(error(409, "当前 Antigravity 会话尚未建立原生会话，暂不能分支"));
        }
        if c.active() {
            return Err(error(409, "当前 Antigravity 会话正在执行中，请等待本轮结束或停止后再分支"));
        }
        if c.compacting() {
            return Err(error(409, "当前 Antigravity 会话正在压缩上下文，请在压缩完成后再分支"));
        }
        if self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|map| !map.is_empty())
        {
            return Err(error(409, "当前 Antigravity 会话存在待处理审批或问答，请先处理后再分支"));
        }
        if let Some(target) = turn_id.as_deref() {
            let Some(idx) = c.turns.iter().position(|turn| turn["id"] == target) else {
                return Err(error(409, "分支回复已不在源会话中，请重新读取后操作"));
            };
            if !matches!(
                c.turns[idx]["status"].as_str(),
                Some("completed" | "failed" | "interrupted")
            ) {
                return Err(error(409, "该回复所属轮次尚未结束，暂不能从此处分支"));
            }
            if idx + 1 != c.turns.len() {
                return Err(error(
                    409,
                    "当前 Antigravity ACP 仅支持从最新进度分支，暂不支持从较早历史回复分支",
                ));
            }
        }

        // 为新分支启动独立 `agy acp` 进程，绝不与源会话共享进程或影响源会话生命周期。
        let prewarmed = self.prewarm_acp_client(&c, false).await?;
        if !projection::supports_session_fork(&prewarmed.init) {
            prewarmed.client.close().await;
            return Err(error(
                409,
                "当前 Antigravity CLI 版本不支持 ACP session/fork，请先升级 agy CLI 后再试",
            ));
        }
        let PrewarmedAcpClient {
            client,
            mut channels,
            init,
            auth,
            gemini_root,
            app_data_dir,
            account,
            dangerously_skip_permissions,
            effective_cwd,
        } = prewarmed;
        // 与本实例后台发现互斥（沿用 deletion.rs 的 conv_lock -> discover:<inst_id> -> saved 锁序），
        // 防止 `session/fork` 在磁盘落盘新会话后、`saved.conversations.insert` 完成前被 `discover_in_core`
        // 并发抢注为空壳会话并导致此处误报身份冲突。
        let discovery_gate = self
            .lock(&format!("discover:{}", c.config.instance_id()))
            .await;
        let _discovery_guard = discovery_gate.lock().await;
        let setup = match client.session_fork(&c.native_id, &effective_cwd).await {
            Ok(setup) => setup,
            Err(err) => {
                if let Some(account) = &account
                    && acp::needs_login(&err)
                {
                    self.update_quota_identity(&c.config, Some((&account.scope, None, None, true)))
                        .await;
                }
                client.close().await;
                return Err(err);
            }
        };
        let tier = projection::extract_tier(&auth).or_else(|| projection::extract_tier(&setup));
        if let Some(account) = &account {
            self.remember_quota_login(&c.config, &account.scope, &client, tier.as_ref())
                .await;
        }
        let mut initial_commands: Option<(Vec<Value>, bool)> = None;
        while let Ok(frame) = channels.updates.try_recv() {
            if frame["method"] == "session/update" {
                let update = &frame["params"]["update"];
                if update["sessionUpdate"] == "available_commands_update"
                    && let Some(list) = update["availableCommands"].as_array()
                {
                    initial_commands = Some((
                        projection::normalize_available_commands(list),
                        projection::has_native_goal_command(list),
                    ));
                }
            }
        }
        let Some(new_native_id) = setup["sessionId"]
            .as_str()
            .filter(|s| local_store::valid_native_id(s))
            .map(str::to_owned)
        else {
            client.close().await;
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "原生分支未返回新会话身份，请核对会话列表；不要重复创建",
            }));
        };
        if new_native_id == c.native_id {
            client.close().await;
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "原生分支返回身份无效，请核对会话列表；不要重复创建",
            }));
        }
        let new_id = format!("antigravity-{new_native_id}");
        if new_id == id || self.saved.read_snapshot().conversations.contains_key(&new_id) {
            client.close().await;
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "原生分支返回身份与已有会话冲突，请核对会话列表；不要重复创建",
            }));
        }

        let supports_image = init["agentCapabilities"]["promptCapabilities"]["image"] == true;
        let supports_steering = projection::supports_prompt_steering(&init);
        let receipt_source = gemini_root.and_then(|root| {
            input_receipt::Source::new(
                root,
                app_data_dir.unwrap_or("antigravity-cli"),
                &new_native_id,
                // 实测 `agy acp` `session/fork` 创建的新会话在发出首条新消息前尚未生成 `transcript_full.jsonl`。
                true,
            )
        });
        let runtime = Arc::new(ActiveRuntime {
            client: client.clone(),
            native_session_id: new_native_id.clone(),
            receipt_source,
            initialize_result: init,
            supports_image,
            supports_steering,
            dangerously_skip_permissions,
        });

        let source_title = {
            let trimmed = c.title.trim();
            if trimmed.is_empty() {
                "Antigravity 会话".to_owned()
            } else {
                trimmed.to_owned()
            }
        };
        let base_title = c
            .forked_from
            .as_ref()
            .and_then(|origin| origin["baseTitle"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&source_title)
            .to_owned();
        let existing_titles: Vec<String> = self
            .saved
            .read_snapshot()
            .conversations
            .values()
            .filter(|conv| !conv.deleted)
            .map(|conv| conv.title.clone())
            .collect();
        let title = antigravity_fork_title(&base_title, &existing_titles);
        let origin = json!({
            "threadId": id,
            "title": source_title,
            "baseTitle": base_title,
            "turnId": turn_id,
        });

        let models_view = projection::normalize_models_from_setup(&setup);
        let setup_model = models_view["defaultModel"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let setup_effort = models_view["defaultReasoningEffort"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let available_modes = models_view["permissionModes"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| c.available_modes.clone());
        let inherited_turns = prepare_inherited_turns(&c.turns);
        let needs_replay_sync = c.discovered && !c.history_loaded && inherited_turns.is_empty();
        let now = now_ms();
        let confirmed_goal_support = initial_commands
            .as_ref()
            .map(|(_, supports_goal)| *supports_goal)
            .or(c.supports_native_goal);
        let mut new_conv = Conversation {
            backend: antigravity_backend(),
            id: new_id.clone(),
            native_id: new_native_id.clone(),
            project_id: c.project_id.clone(),
            cwd: c.cwd.clone(),
            linux_cwd: c.linux_cwd.clone(),
            config: c.config.clone(),
            title,
            // 调用 `apply_acp_options` 前暂不把 `setup` 默认模型/思考深度填入 `new_conv`，
            // 防止源会话未显式配置模型（`c.model == ""`）时对默认模型发出多余 `set_config_option` RPC。
            model: String::new(),
            effort: String::new(),
            permission_mode: c.permission_mode.clone(),
            permission_revision: 0,
            available_modes,
            created_at: now,
            updated_at: now,
            pinned: false,
            unread: false,
            deleted: false,
            discovered: needs_replay_sync,
            history_loaded: !needs_replay_sync,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: c.local_projection_version,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            edit_history_head: format!("agy-head-{}", inherited_turns.len()),
            token_usage: c.token_usage.clone(),
            goal: Value::Null,
            supports_native_goal: confirmed_goal_support,
            supports_native_fork: Some(true),
            forked_from: Some(origin.clone()),
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::new_without_transcript(),
            compaction: json!({ "state": "idle" }),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            turns: inherited_turns.into(),
        };

        // 独立进程 `session/fork` 返回的新会话使用默认模型和默认模式；尝试立即同步继承源会话的模型、思考深度与权限模式。
        // 创建成功之后的选项同步失败仅作附加 warning 并关闭热连接（待下次发送再重连应用），绝不报失败诱发重复创建。
        let mut warnings = Vec::new();
        let mut inherit_payload = serde_json::Map::new();
        if !c.model.is_empty() {
            inherit_payload.insert("model".into(), json!(c.model));
        }
        if !c.effort.is_empty() {
            inherit_payload.insert("reasoningEffort".into(), json!(c.effort));
        }
        let setup_mode = setup["modes"]["currentModeId"].as_str().unwrap_or("");
        if let Some(mode) = c.permission_mode.as_deref()
            && (mode == "bypassPermissions" || mode != setup_mode)
        {
            inherit_payload.insert("permissionMode".into(), json!(mode));
        }
        let mut keep_runtime = true;
        if !inherit_payload.is_empty()
            && let Err(err) =
                Self::apply_acp_options(&runtime, &mut new_conv, &Value::Object(inherit_payload))
                    .await
        {
            warnings.push(format!("分支已创建，模型或权限同步未确认：{err}"));
            if !c.model.is_empty() {
                new_conv.model = c.model.clone();
            }
            if !c.effort.is_empty() {
                new_conv.effort = c.effort.clone();
            }
            new_conv.permission_mode = c.permission_mode.clone();
            new_conv.permission_revision = u64::from(c.permission_mode.is_some());
            keep_runtime = false;
        }
        if new_conv.model.is_empty() {
            new_conv.model = setup_model;
            if new_conv.effort.is_empty() {
                new_conv.effort = setup_effort;
            }
        }
        if new_conv.permission_revision == 0 && new_conv.permission_mode.is_some() {
            new_conv.permission_revision = 1;
        }

        if let Some((commands, supports_goal)) = initial_commands {
            let cache_key = (
                c.config.instance_id(),
                Self::command_catalog_cwd_key(&c.config, &c.cwd),
            );
            self.command_catalogs.lock().await.insert(
                cache_key,
                CachedCommands {
                    at: Instant::now(),
                    commands,
                    supports_native_goal: Some(supports_goal),
                },
            );
        }

        {
            let mut saved = self.saved.lock().await;
            if saved.conversations.contains_key(&new_id) {
                drop(saved);
                runtime.client.close().await;
                return Ok(json!({
                    "ok": false,
                    "outcomeUnknown": true,
                    "message": "原生分支返回身份与已有会话冲突，请核对会话列表；不要重复创建",
                }));
            }
            // 在写锁内用最新会话列表再核一次标题去重，防止并发分支产生同名标题。
            let live_titles: Vec<String> = saved
                .conversations
                .values()
                .filter(|conv| !conv.deleted)
                .map(|conv| conv.title.clone())
                .collect();
            new_conv.title = antigravity_fork_title(&base_title, &live_titles);
            saved.conversations.insert(new_id.clone(), new_conv.clone());
            if let Err(err) = self.persist_locked(&mut saved, Some(&new_id)).await {
                saved.conversations.remove(&new_id);
                drop(saved);
                runtime.client.close().await;
                return Ok(json!({
                    "ok": false,
                    "outcomeUnknown": true,
                    "message": format!("分支已由原生创建，但本地会话保存失败：{err}；请核对会话列表，不要重复创建"),
                }));
            }
        }
        drop(_discovery_guard);
        if keep_runtime {
            self.runtimes
                .lock()
                .await
                .insert(new_id.clone(), runtime.clone());
            self.spawn_runtime_pumps(new_id.clone(), runtime.clone(), channels);
        } else {
            runtime.client.close().await;
        }

        let catalog_goal_support = self.cached_goal_support(&new_conv.config, &new_conv.cwd).await;
        let thread_view = new_conv.view_with_capabilities(
            false,
            &self.epoch,
            self.configured_context_window(&new_conv.config.instance_id()),
            catalog_goal_support,
            Some(true),
        );
        self.publish(json!({
            "method": "thread/started",
            "params": { "threadId": new_id, "thread": thread_view },
        }));
        self.publish(json!({
            "method": "remote/sidebarChanged",
            "params": { "threadId": new_id, "reason": "fork" },
        }));

        Ok(json!({
            "ok": true,
            "status": "created",
            "threadId": new_id,
            "conversationId": new_id,
            "sourceThreadId": id,
            "forkedFrom": origin,
            "warning": warnings.join("；"),
        }))
    }

    async fn change_metadata(
        &self,
        action: &str,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        if action == "markRead" {
            // 切会话高频 markRead 幂等快速路径：走无锁快照，已读时免抢 write 锁、免落盘、免广播。
            let snap = self.saved.read_snapshot();
            let c = snap
                .conversations
                .get(id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
            self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
            if !c.unread {
                return Ok(json!({
                    "ok": true,
                    "threadId": id,
                    "status": "ok",
                }));
            }
        }
        let mut renamed_title: Option<String> = None;
        {
            let mut saved = self.saved.lock().await;
            let c = saved
                .conversations
                .get_mut(id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
            self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
            match action {
                "markRead" => {
                    // 已读会话切入也会上报 markRead：权威状态本就是已读时幂等短路，
                    // 跳过 persist_locked 全量落盘与 remote/sidebarChanged 全员侧栏刷新广播。
                    if !c.unread {
                        return Ok(json!({
                            "ok": true,
                            "threadId": id,
                            "status": "ok",
                        }));
                    }
                    c.unread = false;
                }
                "pinThread" => c.pinned = payload["pinned"] == true,
                "rename" => {
                    if let Some(expected) = payload["expectedName"].as_str()
                        && c.title != expected
                    {
                        return Err(error(409, "会话名称已变化，已丢弃自动命名结果"));
                    }
                    let title = payload["title"].as_str().unwrap_or("").trim();
                    if title.is_empty() || title.chars().count() > 200 {
                        return Err(error(400, "标题需为 1–200 个字符"));
                    }
                    c.title = title.to_owned();
                    renamed_title = Some(c.title.clone());
                }
                _ => unreachable!(),
            }
            self.persist_locked(&mut saved, None).await?;
        }
        {
            if let Some(title) = renamed_title {
                self.publish(json!({
                    "method": "thread/name/updated",
                    "params": { "threadId": id, "name": title, "title": title }
                }));
            }
            self.publish(json!({
                "method": "remote/sidebarChanged",
                "params": { "threadId": id, "reason": if action == "markRead" { "read" } else { "metadata" } }
            }));
        }
        Ok(json!({
            "ok": true,
            "threadId": id,
            "status": "ok",
        }))
    }

    /// 本机 `/admin/diagnostics` 只读单会话体检：汇总内存 `SavedStore`、磁盘 `harness.db`、运行中 ACP 连接、
    /// 当前绑定原生转录及同实例最近原生轨迹候选，支持 AI 在不退出 Elves 的情况下排查会话指向与缓存偏差。
    pub(crate) async fn admin_inspect_thread(
        self: &Arc<Self>,
        thread_id: &str,
    ) -> anyhow::Result<Value> {
        let (c, bound_by_native) = {
            let saved = self.saved.lock().await;
            let c = saved
                .conversations
                .get(thread_id)
                .cloned()
                .ok_or_else(|| error(404, format!("Antigravity 会话不存在：{thread_id}")))?;
            let inst_id = c.config.instance_id();
            let map: HashMap<String, String> = saved
                .conversations
                .values()
                .filter(|other| !other.deleted && other.config.instance_id() == inst_id)
                .map(|other| (other.native_id.clone(), other.id.clone()))
                .collect();
            (c, map)
        };
        let runtime_info = {
            let runtimes = self.runtimes.lock().await;
            runtimes.get(thread_id).map(|rt| {
                json!({
                    "attached": true,
                    "live": rt.client.is_live(),
                    "nativeSessionId": rt.native_session_id,
                    "dangerouslySkipPermissions": rt.dangerously_skip_permissions,
                })
            })
        }
        .unwrap_or_else(|| json!({ "attached": false, "live": false }));
        let pending_requests = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .map_or(0, BTreeMap::len);
        let external_occupancy = self
            .external_occupancy_for(Some(&c.id), &c.config, &c.native_id)
            .await;
        let external_occupied = match external_occupancy {
            ExternalOccupancy::Occupied => json!(true),
            ExternalOccupancy::Free => json!(false),
            ExternalOccupancy::Unknown => Value::Null,
        };

        let storage = self.storage.clone();
        let tid_for_db = thread_id.to_owned();
        let disk_record = tokio::task::spawn_blocking(move || {
            storage
                .load::<SavedStore>(crate::storage::Domain::Antigravity)
                .ok()
                .and_then(|store| store.conversations.get(&tid_for_db).cloned())
        })
        .await
        .ok()
        .flatten();
        let memory_matches_disk = disk_record.as_ref().is_some_and(|disk| {
            disk.native_id == c.native_id
                && disk.deleted == c.deleted
                && disk.local_transcript_len == c.local_transcript_len
                && disk.local_transcript_mtime_ms == c.local_transcript_mtime_ms
                && disk.local_projection_version == c.local_projection_version
        });
        let disk_view = disk_record.as_ref().map(|disk| {
            json!({
                "nativeId": disk.native_id,
                "deleted": disk.deleted,
                "updatedAt": disk.updated_at,
                "localTranscriptLen": disk.local_transcript_len,
                "localTranscriptMtimeMs": disk.local_transcript_mtime_ms,
                "localProjectionVersion": disk.local_projection_version,
                "historyLoaded": disk.history_loaded,
                "discovered": disk.discovered,
            })
        });

        let gemini_root = self.resolve_gemini_root(&c.config).await;
        let (transcript_view, candidates) = if let Some(root) = gemini_root {
            let native_id = c.native_id.clone();
            tokio::task::spawn_blocking(move || {
                let app_data_dir = local_store::detect_session_app_data_dir(&root, &native_id);
                let transcript = match local_store::probe_local_transcript_file(&root, &native_id) {
                    local_store::TranscriptProbe::Found(path, mtime_ms, file_len) => {
                        let projected_turns = local_store::read_local_transcript(&root, &native_id)
                            .map(|parsed| parsed.turns.len());
                        json!({
                            "exists": true,
                            "tooLarge": false,
                            "appDataDir": app_data_dir,
                            "path": path.display().to_string(),
                            "fileLen": file_len,
                            "mtimeMs": mtime_ms,
                            "projectedTurnsCount": projected_turns,
                        })
                    }
                    local_store::TranscriptProbe::TooLarge => json!({
                        "exists": true,
                        "tooLarge": true,
                        "appDataDir": app_data_dir,
                    }),
                    local_store::TranscriptProbe::NotFound => json!({
                        "exists": false,
                        "tooLarge": false,
                        "appDataDir": app_data_dir,
                    }),
                };
                let candidates = local_store::list_local_transcript_candidates(&root, 20);
                (transcript, candidates)
            })
            .await
            .unwrap_or_else(|_| (json!({ "exists": false }), Vec::new()))
        } else {
            (json!({ "exists": false, "reason": "gemini_root_unavailable" }), Vec::new())
        };
        let candidates: Vec<Value> = candidates
            .into_iter()
            .map(|mut item| {
                let bound = item["nativeId"]
                    .as_str()
                    .and_then(|nid| bound_by_native.get(nid))
                    .cloned();
                item["boundToThreadId"] = match bound {
                    Some(tid) => json!(tid),
                    None => Value::Null,
                };
                item
            })
            .collect();

        Ok(json!({
            "threadId": c.id,
            "instanceId": c.config.instance_id(),
            "storageFailed": self.storage_failed.load(Ordering::Acquire),
            "memoryMatchesDisk": memory_matches_disk,
            "externalOccupied": external_occupied,
            "pendingRequests": pending_requests,
            "runtime": runtime_info,
            "memory": {
                "nativeId": c.native_id,
                "cwd": c.cwd,
                "title": c.title,
                "model": c.model,
                "effort": c.effort,
                "permissionMode": c.permission_mode,
                "deleted": c.deleted,
                "discovered": c.discovered,
                "historyLoaded": c.history_loaded,
                "active": c.active(),
                "activeTurnId": c.active_turn_id,
                "passiveActiveTurnId": c.passive_wakeup.turn_id,
                "passiveStartedAtMs": c.passive_wakeup.started_at_ms,
                "passiveStopRequested": c.passive_wakeup.stop_requested,
                "compacting": c.compacting(),
                "goal": c.goal,
                "supportsNativeGoal": c.supports_native_goal,
                "turnsCount": c.turns.len(),
                "queueCount": c.remote_queue.messages.len(),
                "queuePaused": c.remote_queue.paused,
                "localTranscriptLen": c.local_transcript_len,
                "localTranscriptMtimeMs": c.local_transcript_mtime_ms,
                "localProjectionVersion": c.local_projection_version,
                "editHistoryHead": c.edit_history_head,
                "updatedAt": c.updated_at,
            },
            "disk": disk_view,
            "transcript": transcript_view,
            "recentNativeCandidates": candidates,
        }))
    }

    async fn ensure_idle_for_maintenance(
        &self,
        thread_id: &str,
        c: &Conversation,
        require_empty_queue: bool,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            !self.storage_failed.load(Ordering::Acquire),
            error(503, "Antigravity 业务存储曾写入失败，已暂停维护写入；请先核对磁盘后重启 Elves")
        );
        anyhow::ensure!(
            self.is_accepting(),
            error(503, "Harness 正在关闭，无法执行在线维护操作")
        );
        anyhow::ensure!(!c.deleted, error(409, "目标会话已删除，拒绝在线维护"));
        anyhow::ensure!(
            !c.active() && !c.compacting(),
            error(409, "目标会话当前正在执行或压缩中，请等待空闲后再执行在线维护")
        );
        if require_empty_queue {
            anyhow::ensure!(
                c.remote_queue.messages.is_empty() && c.remote_queue.edits.is_empty(),
                error(409, "目标会话仍有待发送或编辑中的队列消息，请先清空队列后再重绑 nativeId")
            );
        } else {
            let has_in_flight_queue = c
                .remote_queue
                .messages
                .iter()
                .any(|m| matches!(m.state.as_str(), "sending" | "unknown"))
                || c.remote_queue
                    .edits
                    .values()
                    .any(|e| !matches!(e.state.as_str(), "editing" | "committed" | "canceled"));
            anyhow::ensure!(
                !has_in_flight_queue,
                error(409, "目标会话存在在途或结果待核对的队列消息，请先核对后再维护")
            );
        }
        let has_requests = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|m| !m.is_empty());
        anyhow::ensure!(
            !has_requests,
            error(409, "目标会话仍有待处理审批或问答表单，请先处理后再维护")
        );
        Ok(())
    }

    async fn ensure_maintenance_unoccupied(
        &self,
        exempt_thread_id: Option<&str>,
        config: &EnvConfig,
        native_id: &str,
        label: &str,
    ) -> anyhow::Result<()> {
        match self
            .external_occupancy_for(exempt_thread_id, config, native_id)
            .await
        {
            ExternalOccupancy::Free => Ok(()),
            ExternalOccupancy::Occupied => Err(error(
                409,
                format!("{label}正被外部 Antigravity App、CLI 或其他连接占用，请先关闭后再维护"),
            )),
            ExternalOccupancy::Unknown => Err(error(
                503,
                format!("无法确认{label}的外部占用状态（WSL 探测失败或本地目录不可解析），已按安全策略拒绝在线维护"),
            )),
        }
    }

    /// 参照 `deletion.rs` 优雅关闭空闲 ACP 连接：先在 `saved` 写锁内原子核对空闲且无待审批并摘除连接，
    /// 再发送 `session/close` 并经 `close_idle_for_deletion` 等待原生 CLI 安全退出，避免误杀刚进入被动唤醒的连接。
    async fn close_idle_runtime_for_maintenance(
        &self,
        thread_id: &str,
        expected_native_id: &str,
    ) -> anyhow::Result<()> {
        let runtime = {
            let saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get(thread_id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.native_id != expected_native_id || conv.active() || conv.compacting() {
                return Err(error(409, "目标会话当前正在执行或状态已变化，本次在线维护已取消"));
            }
            if self
                .requests
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|map| !map.is_empty())
            {
                return Err(error(409, "目标会话存在待处理审批或提问，本次在线维护已取消"));
            }
            let mut runtimes = self.runtimes.lock().await;
            match runtimes.get(thread_id) {
                Some(rt) if rt.native_session_id != expected_native_id => {
                    return Err(error(409, "原生连接身份已变化，本次在线维护已取消"));
                }
                Some(_) => runtimes.remove(thread_id),
                None => None,
            }
        };
        let Some(rt) = runtime else {
            return Ok(());
        };
        if rt.client.is_live() {
            let _ = rt.client.session_close(&rt.native_session_id).await;
        }
        if let Err(err) = rt.client.close_idle_for_deletion().await {
            // 连接已从 self.runtimes 摘除：优雅退出失败时必须强制清理子进程，避免脱离托管成为孤儿进程永久占用原生会话。
            rt.client.close().await;
            return Err(error(
                503,
                format!("无法确认空闲原生连接已安全退出，本次维护已取消：{err}"),
            ));
        }
        Ok(())
    }

    fn apply_preloaded_transcript(
        conv: &mut Conversation,
        parsed: local_store::LocalTranscript,
        preserve_existing_model_if_set: bool,
    ) {
        let latest_external_at_ms = latest_external_turns_ms(&parsed.turns);
        conv.turns = parsed.turns.into();
        conv.passive_wakeup.reset_all();
        conv.observed_checkpoint_step = parsed.checkpoints.last().map(|cp| cp.signature());
        conv.observed_usage_step = None;
        conv.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        conv.history_loaded = true;
        conv.local_transcript_mtime_ms = parsed.mtime_ms;
        conv.local_transcript_len = parsed.file_len;
        conv.rewound_transcript_len = None;
        conv.goal = Value::Null;
        conv.edit_history_head = "agy-head-0".into();
        if latest_external_at_ms > conv.updated_at {
            conv.updated_at = latest_external_at_ms;
        }
        if !parsed.model.is_empty() && (!preserve_existing_model_if_set || conv.model.is_empty()) {
            conv.model = parsed.model;
        }
        if !parsed.effort.is_empty() && (!preserve_existing_model_if_set || conv.effort.is_empty())
        {
            conv.effort = parsed.effort;
        }
        conv.token_usage = if parsed.token_usage.is_null() {
            Value::Null
        } else {
            projection::merge_token_usage(&Value::Null, &parsed.token_usage, &conv.model)
        };
    }

    /// 受控在线从磁盘原生转录重载指定空闲 Antigravity 会话：
    /// 遵循 `lifecycle_gate -> deletions.serial -> thread_lock -> discover:<inst_id>` 严格锁序，
    /// 先预读并校验磁盘转录（不存在/超 32 MiB/解析失败均 Fail-Closed 保留原内容），再单次持锁原子提交并落盘。
    pub(crate) async fn admin_reload_thread_from_disk(
        self: &Arc<Self>,
        thread_id: &str,
    ) -> anyhow::Result<Value> {
        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.is_accepting(),
            error(503, "Harness 正在关闭，无法执行在线维护操作")
        );
        let _deletion_serial = self.deletions.serial.lock().await;
        let lock = self.lock(thread_id).await;
        let _guard = lock.lock_owned().await;
        let initial = self.conversation(thread_id).await?;
        let inst_id = initial.config.instance_id();
        let discover_lock = self.lock(&format!("discover:{inst_id}")).await;
        let _discover_guard = discover_lock.lock_owned().await;

        let c = self.conversation(thread_id).await?;
        self.ensure_idle_for_maintenance(thread_id, &c, false)
            .await?;
        self.deletions.barrier(&inst_id, &c.native_id)?;
        self.ensure_maintenance_unoccupied(Some(thread_id), &c.config, &c.native_id, "目标会话")
            .await?;

        let gemini_root = self
            .resolve_gemini_root(&c.config)
            .await
            .ok_or_else(|| error(503, "无法解析该实例的 Antigravity 本地目录，已取消重载并保留现有内容"))?;
        let read_root = gemini_root.clone();
        let read_native_id = c.native_id.clone();
        let parsed = match tokio::task::spawn_blocking(move || {
            local_store::read_local_transcript_checked(&read_root, &read_native_id)
        })
        .await
        .context("磁盘转录预读任务异常")?
        {
            local_store::LocalTranscriptRead::Ok(parsed) => parsed,
            local_store::LocalTranscriptRead::NotFound => {
                return Err(error(
                    404,
                    "磁盘中未找到该会话的原生转录文件，已取消重载并保留现有内容",
                ));
            }
            local_store::LocalTranscriptRead::TooLarge => {
                return Err(error(
                    413,
                    "目标原生转录文件超过 32 MiB 读取上限，已取消重载并保留现有内容",
                ));
            }
            local_store::LocalTranscriptRead::Unreadable => {
                return Err(error(
                    422,
                    "无法解析目标原生转录文件或内容为空，已取消重载并保留现有内容",
                ));
            }
        };

        self.close_idle_runtime_for_maintenance(thread_id, &c.native_id)
            .await?;

        let (native_id, turns_count, file_len, mtime_ms) = {
            let mut saved = self.saved.lock().await;
            anyhow::ensure!(
                !self.storage_failed.load(Ordering::Acquire) && self.is_accepting(),
                error(503, "存储状态或服务生命周期已变化，取消本次重载")
            );
            let has_requests = self
                .requests
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|m| !m.is_empty());
            anyhow::ensure!(
                !has_requests,
                error(409, "目标会话出现待处理交互，取消本次重载")
            );
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .filter(|conv| !conv.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            anyhow::ensure!(
                conv.native_id == c.native_id && !conv.active() && !conv.compacting(),
                error(409, "目标会话状态已变化，取消本次重载")
            );
            self.deletions.barrier(&inst_id, &conv.native_id)?;
            let previous = conv.clone();
            Self::apply_preloaded_transcript(conv, parsed, true);
            let summary = (
                conv.native_id.clone(),
                conv.turns.len(),
                conv.local_transcript_len,
                conv.local_transcript_mtime_ms,
            );
            if let Err(err) = self.persist_locked(&mut saved, Some(thread_id)).await {
                if let Some(slot) = saved.conversations.get_mut(thread_id) {
                    *slot = previous;
                }
                return Err(err);
            }
            summary
        };
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.maintenance.antigravity_reload_thread_from_disk",
            json!({
                "threadId": thread_id,
                "nativeId": native_id,
                "reloaded": true,
                "turnsCount": turns_count,
                "localTranscriptLen": file_len,
            }),
        );
        self.publish(json!({
            "method": "remote/threadReverted",
            "params": { "threadId": thread_id },
        }));
        self.publish(json!({ "method": "remote/sidebarChanged" }));
        Ok(json!({
            "threadId": thread_id,
            "nativeId": native_id,
            "reloaded": true,
            "turnsCount": turns_count,
            "localTranscriptLen": file_len,
            "localTranscriptMtimeMs": mtime_ms,
        }))
    }

    /// 受控在线重绑指定空闲 Antigravity 会话的 `nativeId`（替代退出 Elves 后手工改 `harness.db`）：
    /// 遵循 `lifecycle_gate -> deletions.serial -> thread_lock -> discover:<inst_id>` 严格锁序，
    /// 必须通过空闲/空队列/无审批/无删除屏障/无重复归属/原与目标均无外部占用（Fail-Closed）与预读核验，
    /// 先以 `create_new` 写入唯一备份并清理过期备份，再单次持锁原子切换并落盘（失败自动回滚内存）。
    pub(crate) async fn admin_rebind_native_id(
        self: &Arc<Self>,
        thread_id: &str,
        new_native_id: &str,
        reason: Option<&str>,
    ) -> anyhow::Result<Value> {
        let new_native_id = new_native_id.trim();
        anyhow::ensure!(
            local_store::valid_native_id(new_native_id),
            error(400, "目标 nativeId 格式无效")
        );
        let sanitized_reason = sanitize_maintenance_reason(reason);

        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.is_accepting(),
            error(503, "Harness 正在关闭，无法执行在线维护操作")
        );
        let _deletion_serial = self.deletions.serial.lock().await;
        let lock = self.lock(thread_id).await;
        let _guard = lock.lock_owned().await;
        let initial = self.conversation(thread_id).await?;
        let inst_id = initial.config.instance_id();
        let discover_lock = self.lock(&format!("discover:{inst_id}")).await;
        let _discover_guard = discover_lock.lock_owned().await;

        let c = self.conversation(thread_id).await?;
        self.ensure_idle_for_maintenance(thread_id, &c, true)
            .await?;
        anyhow::ensure!(
            c.native_id != new_native_id,
            error(409, "目标会话已指向该 nativeId，无需重绑；如需重新投影请使用 reloadThreadFromDisk")
        );
        self.deletions.barrier(&inst_id, &c.native_id)?;
        self.deletions.barrier(&inst_id, new_native_id)?;
        {
            let saved = self.saved.lock().await;
            if let Some(conflict) = saved.conversations.values().find(|other| {
                !other.deleted
                    && other.id != thread_id
                    && other.config.instance_id() == inst_id
                    && other.native_id == new_native_id
            }) {
                return Err(error(
                    409,
                    format!(
                        "目标 nativeId 已被另一会话 {} 占用，拒绝重复绑定",
                        conflict.id
                    ),
                ));
            }
        }
        // 原会话允许当前线程自己持有的同 native_id 连接豁免；目标 new_native_id 绝不允许任何已有连接豁免！
        self.ensure_maintenance_unoccupied(Some(thread_id), &c.config, &c.native_id, "原会话")
            .await?;
        self.ensure_maintenance_unoccupied(None, &c.config, new_native_id, "目标 nativeId")
            .await?;

        let gemini_root = self
            .resolve_gemini_root(&c.config)
            .await
            .ok_or_else(|| error(503, "无法解析该实例的 Antigravity 本地目录，拒绝盲目重绑"))?;
        let verify_root = gemini_root.clone();
        let verify_id = new_native_id.to_owned();
        let (target_app_dir, target_transcript_read) = tokio::task::spawn_blocking(move || {
            let app_dir = local_store::detect_session_app_data_dir(&verify_root, &verify_id);
            let read = local_store::read_local_transcript_checked(&verify_root, &verify_id);
            (app_dir, read)
        })
        .await
        .context("目标原生轨迹预检任务异常")?;

        let preloaded_transcript = match target_transcript_read {
            local_store::LocalTranscriptRead::Ok(parsed) => Some(parsed),
            local_store::LocalTranscriptRead::TooLarge => {
                return Err(error(
                    413,
                    format!(
                        "目标 nativeId={new_native_id} 的本地转录超过 32 MiB 读取上限，拒绝重绑以避免清空正文"
                    ),
                ));
            }
            local_store::LocalTranscriptRead::Unreadable => {
                return Err(error(
                    422,
                    format!(
                        "目标 nativeId={new_native_id} 的本地转录损坏或无法解析，拒绝重绑"
                    ),
                ));
            }
            local_store::LocalTranscriptRead::NotFound => {
                anyhow::ensure!(
                    target_app_dir.is_some(),
                    error(
                        404,
                        format!(
                            "目标实例本地目录中未找到 nativeId={new_native_id} 的轨迹或转录，拒绝重绑"
                        )
                    )
                );
                None
            }
        };

        let now = now_ms();
        let backup_dir = self.directory.join("maintenance-backups");
        let safe_tid: String = thread_id
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        let backup_payload = json!({
            "backedUpAtMs": now,
            "action": "rebindAntigravityNativeId",
            "threadId": thread_id,
            "oldNativeId": c.native_id,
            "newNativeId": new_native_id,
            "reason": sanitized_reason,
            "previousConversation": c,
            "previousTurns": c.turns,
        });
        let backup_bytes = serde_json::to_vec_pretty(&backup_payload)?;
        let backup_path = tokio::task::spawn_blocking(move || {
            write_unique_maintenance_backup(&backup_dir, &safe_tid, now, &backup_bytes)
        })
        .await
        .context("维护备份任务异常")??;

        self.close_idle_runtime_for_maintenance(thread_id, &c.native_id)
            .await?;

        let old_native_id = c.native_id.clone();
        let reloaded = preloaded_transcript.is_some();
        let (final_native_id, turns_count, file_len, mtime_ms) = {
            let mut saved = self.saved.lock().await;
            anyhow::ensure!(
                !self.storage_failed.load(Ordering::Acquire) && self.is_accepting(),
                error(503, "存储状态或服务生命周期已变化，取消本次重绑")
            );
            let has_requests = self
                .requests
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|m| !m.is_empty());
            anyhow::ensure!(
                !has_requests,
                error(409, "目标会话出现待处理交互，取消本次重绑")
            );
            if let Some(conflict) = saved.conversations.values().find(|other| {
                !other.deleted
                    && other.id != thread_id
                    && other.config.instance_id() == inst_id
                    && other.native_id == new_native_id
            }) {
                return Err(error(
                    409,
                    format!(
                        "目标 nativeId 已被另一会话 {} 占用，拒绝重复绑定",
                        conflict.id
                    ),
                ));
            }
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .filter(|conv| !conv.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            anyhow::ensure!(
                conv.native_id == old_native_id
                    && !conv.active()
                    && !conv.compacting()
                    && conv.remote_queue.messages.is_empty()
                    && conv.remote_queue.edits.is_empty(),
                error(409, "目标会话状态或队列已变化，取消本次重绑")
            );
            self.deletions.barrier(&inst_id, &old_native_id)?;
            self.deletions.barrier(&inst_id, new_native_id)?;
            let previous = conv.clone();
            conv.native_id = new_native_id.to_owned();
            conv.passive_wakeup.reset_all();
            // 清除旧轨迹残留的模型、思考深度、压缩模型回退与原生 /goal 能力缓存，避免串用旧状态。
            conv.model.clear();
            conv.effort.clear();
            conv.compaction_model_restore = None;
            conv.supports_native_goal = None;
            conv.supports_native_fork = None;
            conv.goal = Value::Null;
            conv.token_usage = Value::Null;
            conv.observed_usage_step = None;
            conv.rewound_transcript_len = None;
            conv.edit_history_head = "agy-head-0".into();
            conv.updated_at = now;
            if let Some(parsed) = preloaded_transcript {
                Self::apply_preloaded_transcript(conv, parsed, false);
            } else {
                conv.local_transcript_mtime_ms = 0;
                conv.local_transcript_len = 0;
                conv.local_projection_version = 0;
                conv.observed_checkpoint_step = None;
                conv.turns.clear();
                conv.history_loaded = false;
            }
            let summary = (
                conv.native_id.clone(),
                conv.turns.len(),
                conv.local_transcript_len,
                conv.local_transcript_mtime_ms,
            );
            if let Err(err) = self.persist_locked(&mut saved, Some(thread_id)).await {
                if let Some(slot) = saved.conversations.get_mut(thread_id) {
                    *slot = previous;
                }
                return Err(err);
            }
            summary
        };
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.maintenance.antigravity_rebind_native_id",
            json!({
                "threadId": thread_id,
                "oldNativeId": old_native_id,
                "newNativeId": final_native_id,
                "backupPath": backup_path.display().to_string(),
                "reason": sanitized_reason,
                "reloaded": reloaded,
                "turnsCount": turns_count,
            }),
        );
        self.publish(json!({
            "method": "remote/threadReverted",
            "params": { "threadId": thread_id },
        }));
        self.publish(json!({ "method": "remote/sidebarChanged" }));
        Ok(json!({
            "threadId": thread_id,
            "oldNativeId": old_native_id,
            "newNativeId": final_native_id,
            "backupPath": backup_path.display().to_string(),
            "reloaded": reloaded,
            "turnsCount": turns_count,
            "localTranscriptLen": file_len,
            "localTranscriptMtimeMs": mtime_ms,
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
mod tests {
    use super::*;

    fn discovery_entry(native_id: &str, updated_at: &str) -> Value {
        json!({"sessionId": native_id, "cwd": "/work/project",
            "title": "原生标题", "updatedAt": updated_at})
    }

    fn edited_discovery_store(config: &EnvConfig) -> SavedStore {
        let mut saved = SavedStore::default();
        assert!(Antigravity::merge_discovered_session(&mut saved, config,
            &discovery_entry("before-edit", "2026-11-30T01:00:00Z"), &json!({})));
        let c = saved.conversations.get_mut("antigravity-before-edit").unwrap();
        c.native_id = "after-edit".into();
        c.title = "保留用户标题".into();
        c.pinned = true;
        c.permission_mode = Some("bypassPermissions".into());
        c.active_turn_id = Some("managed-turn".into());
        c.turns = vec![json!({"id":"managed-turn","status":"inProgress",
            "items":[{"id":"kept","type":"userMessage"}],"_agyInheritedHistory":true})].into();
        saved
    }

    #[test]
    fn agy_discovery_reuses_edited_identity_without_reimporting_or_resetting_state() {
        let config = EnvConfig::default();
        let mut saved = edited_discovery_store(&config);
        let turns = saved.conversations["antigravity-before-edit"].turns.clone();
        let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
        assert!(Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
        assert_eq!(saved.conversations.len(), 1, "原生 ID 更换后仍只有原 Elves 会话");
        let c = &saved.conversations["antigravity-before-edit"];
        assert_eq!(c.native_id, "after-edit");
        assert_eq!(c.title, "保留用户标题");
        assert!(c.pinned);
        assert_eq!(c.permission_mode.as_deref(), Some("bypassPermissions"));
        assert_eq!(c.active_turn_id.as_deref(), Some("managed-turn"));
        assert_eq!(c.turns, turns);
        assert!(!Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
        let mut restored: SavedStore = serde_json::from_value(serde_json::to_value(&saved).unwrap()).unwrap();
        assert!(!Antigravity::merge_discovered_session(&mut restored, &config, &entry, &json!({})));
        assert_eq!(restored.conversations.len(), 1, "重读持久化身份后仍不能重复导入");
    }

    #[test]
    fn agy_discovery_old_native_entry_cannot_update_rebound_record() {
        let config = EnvConfig::default();
        let mut saved = edited_discovery_store(&config);
        let before = serde_json::to_value(&saved).unwrap();
        assert!(!Antigravity::merge_discovered_session(&mut saved, &config,
            &discovery_entry("before-edit", "2026-11-30T03:00:00Z"), &json!({})));
        assert_eq!(serde_json::to_value(&saved).unwrap(), before);
    }

    #[test]
    fn agy_discovery_native_identity_is_scoped_to_instance_not_executable() {
        let config = EnvConfig::default();
        let mut saved = edited_discovery_store(&config);
        let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
        let moved_cli = EnvConfig { executable: "another-agy-executable".into(), ..config.clone() };
        assert!(Antigravity::merge_discovered_session(&mut saved, &moved_cli, &entry, &json!({})));
        assert_eq!(saved.conversations.len(), 1, "同一实例升级 CLI 不改变会话身份");
        let wsl = EnvConfig {
            distribution: "isolated-wsl".into(), user: "tester".into(), executable: "/bin/agy".into(),
        };
        assert!(Antigravity::merge_discovered_session(&mut saved, &wsl, &entry, &json!({})));
        assert_eq!(saved.conversations.len(), 2, "其他实例的同名原生 ID 不得合并进本机");
        assert_eq!(saved.conversations["antigravity-before-edit"].config, config);
        assert_eq!(saved.conversations["antigravity-after-edit"].config, wsl);
        let before = serde_json::to_value(&saved).unwrap();
        assert!(!Antigravity::merge_discovered_session(&mut saved, &wsl,
            &discovery_entry("before-edit", "2026-11-30T03:00:00Z"), &json!({})));
        assert_eq!(serde_json::to_value(&saved).unwrap(), before, "内部 ID 冲突时不能更新其他实例");
    }

    #[test]
    fn agy_discovery_does_not_revive_removed_alias_or_override_live_binding() {
        let config = EnvConfig::default();
        let mut saved = edited_discovery_store(&config);
        let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
        saved.conversations.get_mut("antigravity-before-edit").unwrap().deleted = true;
        let before = serde_json::to_value(&saved).unwrap();
        assert!(!Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
        assert_eq!(serde_json::to_value(&saved).unwrap(), before);
        let mut removed = saved.conversations["antigravity-before-edit"].clone();
        removed.id = "antigravity-after-edit".into();
        saved.conversations.insert(removed.id.clone(), removed);
        saved.conversations.get_mut("antigravity-before-edit").unwrap().deleted = false;
        assert!(Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
        assert_eq!(saved.conversations.len(), 2);
        assert!(saved.conversations["antigravity-after-edit"].deleted);
        assert!(!saved.conversations["antigravity-before-edit"].deleted);
        assert_eq!(saved.conversations["antigravity-before-edit"].title, "保留用户标题");
    }

    #[test]
    fn agy_metrics_same_text_next_day_and_corrected_transcript_do_not_keep_stale_total() {
        let mut saved = vec![json!({"id":"managed","turnStartedAtMs":1000,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}],
            "_acpUsage":{"source":"transcript","totalTokens":900}})];
        let mut native = json!({"id":"agy-local-turn-0","turnStartedAtMs":86_401_000,
            "_metricsUserHash":crate::hash("继续"),
            "_acpUsage":{"inputTokens":10,"uncachedInputTokens":10,"cachedReadTokens":0,
                "outputTokens":1,"totalTokens":11,"source":"transcript"}});
        sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
        assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 900, "隔天同文不能匹配旧轮");
        native["turnStartedAtMs"] = json!(1000);
        sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
        assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 11, "同身份原生补正可以降低错误累计");
        saved[0]["_acpUsage"] = json!({"totalTokens":900});
        sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
        assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 11, "无来源范围的旧存量数字也不能压住补正");
        saved[0]["status"] = json!("inProgress");
        saved[0]["_acpUsage"] = json!({"totalTokens":900,"source":"usage-update"});
        sync_turn_usage_from_transcript(&mut saved, &[native]);
        assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 11, "单次通知不能冒充整轮累计");
    }

    #[tokio::test]
    async fn agy_metrics_complete_native_branch_overrides_unmatched_old_totals_and_missing_source_is_unknown() {
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let rows = [
            json!({"type":"USER_INPUT","step_index":0,"created_at":"1970-01-01T00:00:01Z","content":"新分支"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:02Z",
                "input_tokens":10,"cache_read_tokens":0,"output_tokens":1}),
        ];
        std::fs::write(logs.join("transcript_full.jsonl"), format!("{}\n", rows.map(|r| r.to_string()).join("\n"))).unwrap();
        let mut c = ag.conversation("antigravity-audit").await.unwrap();
        c.turns = vec![json!({"id":"old","turnStartedAtMs":1000,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"旧分支"}]}],
            "_acpUsage":{"inputTokens":800,"cachedReadTokens":0,"outputTokens":100,"totalTokens":900}})].into();
        let metrics = ag.session_metrics_from_root(c.clone(), Some(dir.path().to_owned())).await.unwrap();
        assert_eq!(metrics["totalTokens"], 11, "完整有效分支不能被旧分支更大总数压住");
        assert_ne!(metrics["totalIncomplete"], true);
        let missing = ag.session_metrics_from_root(c, None).await.unwrap();
        assert!(missing["totalTokens"].is_null(), "无原生覆盖证据时不把托管数字冒充会话全量");
        assert_eq!(missing["turnTokens"], 900, "已确认本轮数字仍可单独保留");
        assert_eq!(missing["totalIncomplete"], true);
        rt.client.close().await;
    }

    #[test]
    fn agy_metrics_delayed_transcript_does_not_fill_the_next_turn() {
        let mut saved = vec![
            json!({"id":"first","turnStartedAtMs":1000,"items":[{"type":"userMessage","content":[{"type":"text","text":"first"}]}]}),
            json!({"id":"second","turnStartedAtMs":5000,"status":"inProgress",
                "items":[{"type":"userMessage","content":[{"type":"text","text":"second"}]}]}),
        ];
        let parsed = vec![json!({"id":"agy-local-turn-0","turnStartedAtMs":1100,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"first"}]}],
            "_acpUsage":{"inputTokens":100,"outputTokens":10,"totalTokens":110}})];
        sync_turn_usage_from_transcript(&mut saved, &parsed);
        assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 110);
        assert!(saved[1]["_acpUsage"].is_null(), "迟到的上一轮日志不能填进本轮");
    }

    #[test]
    fn token_001_rewound_resets_observed_step_and_reconciled_handles_empty_native_and_wsl_clock_lag() {
        // 1. retire_rewound_turns 回退时必须清空 observed_usage_step，避免新分支步号倒退被忽略。
        let mut conv = edited_discovery_store(&EnvConfig::default())
            .conversations
            .remove("antigravity-before-edit")
            .unwrap();
        conv.observed_usage_step = Some(9);
        conv.turns = vec![
            json!({"id":"t0","turnStartedAtMs":1000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q0"}]}]}),
            json!({"id":"t1","turnStartedAtMs":2000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q1"}]}]}),
        ]
        .into();
        let active = vec![json!({"id":"agy-local-turn-0","turnStartedAtMs":1000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q0"}]}]})];
        let rewound = vec![json!({"id":"agy-local-turn-1","turnStartedAtMs":2000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q1"}]}]})];
        assert!(conv.retire_rewound_turns(&active, &rewound));
        assert_eq!(
            conv.observed_usage_step, None,
            "原生回退清空后续轮次后必须重置 observed_usage_step"
        );

        // 2. reconciled_session_usage：USER_INPUT 已落盘但 PLANNER_RESPONSE 尚未落盘（空原生轮）时，
        //    允许通过 include_empty_native 匹配并保留 ACP PromptResponse.usage，同时容忍 2 秒负向 WSL 时钟偏差。
        let saved_turns = vec![json!({
            "id": "managed-1",
            "turnStartedAtMs": 100_000,
            "items": [{"type": "userMessage", "content": [{"type": "text", "text": "wsl clock test"}]}],
            "_acpUsage": {
                "inputTokens": 300,
                "uncachedInputTokens": 200,
                "cachedReadTokens": 100,
                "outputTokens": 50,
                "totalTokens": 350,
                "source": "prompt",
                "promptScope": "single",
                "turnId": "managed-1"
            }
        })];
        let snapshot = transcript_metrics::Snapshot {
            turns: vec![json!({
                "id": "agy-local-turn-0",
                // 比宿主机 turnStartedAtMs 早 2 秒（模拟 WSL 时钟偏移）
                "turnStartedAtMs": 98_000,
                "_metricsUserHash": crate::hash("wsl clock test"),
                "_acpUsage": null
            })],
            checkpoints: Vec::new(),
            usage: Value::Null,
            unassigned_usage: Value::Null,
            last_context_usage: None,
            complete: true,
        };
        let reconciled = reconciled_session_usage(&saved_turns, &snapshot);
        assert_eq!(
            reconciled["totalTokens"], 350,
            "原生空轮且 WSL 时钟早 2s 时应能匹配并带出托管 PromptResponse 用量"
        );

        // 超出 10s 负向容差（如早 20s）不得误匹配历史轮。
        let too_old = transcript_metrics::Snapshot {
            turns: vec![json!({
                "id": "agy-local-turn-0",
                "turnStartedAtMs": 80_000,
                "_metricsUserHash": crate::hash("wsl clock test"),
                "_acpUsage": {"totalTokens": 999, "source": "transcript"}
            })],
            checkpoints: Vec::new(),
            usage: Value::Null,
            unassigned_usage: Value::Null,
            last_context_usage: None,
            complete: true,
        };
        let mut copy = saved_turns.clone();
        sync_turn_usage_from_transcript(&mut copy, &too_old.turns);
        assert_eq!(
            copy[0]["_acpUsage"]["totalTokens"], 350,
            "早于 turnStartedAtMs 20s 的历史记录不能误匹配新轮"
        );

        // 3. 无时钟偏差时 5 秒内连发两条相同文本，第 1 轮原生转录必须精准命中第 1 轮而非被负向容差吸给第 2 轮。
        let mut two_same = vec![
            json!({
                "id": "m-1",
                "turnStartedAtMs": 100_000,
                "items": [{"type": "userMessage", "content": [{"type": "text", "text": "继续"}]}]
            }),
            json!({
                "id": "m-2",
                "status": "inProgress",
                "turnStartedAtMs": 105_000,
                "items": [{"type": "userMessage", "content": [{"type": "text", "text": "继续"}]}],
                "_acpUsage": {
                    "inputTokens": 250, "uncachedInputTokens": 250, "cachedReadTokens": 0,
                    "outputTokens": 50, "totalTokens": 300, "source": "prompt",
                    "promptScope": "single", "turnId": "m-2"
                }
            }),
        ];
        let first_native = vec![json!({
            "id": "agy-local-turn-0",
            "turnStartedAtMs": 100_000,
            "_metricsUserHash": crate::hash("继续"),
            "_acpUsage": {
                "inputTokens": 4500, "uncachedInputTokens": 4500, "cachedReadTokens": 0,
                "outputTokens": 500, "totalTokens": 5000, "source": "transcript"
            }
        })];
        sync_turn_usage_from_transcript(&mut two_same, &first_native);
        assert_eq!(two_same[0]["_acpUsage"]["totalTokens"], 5000, "第 1 轮必须拿到 5000");
        assert_eq!(two_same[1]["_acpUsage"]["totalTokens"], 300, "第 2 轮不得抢占第 1 轮用量");
        let snap_two = transcript_metrics::Snapshot {
            turns: first_native,
            checkpoints: Vec::new(),
            usage: Value::Null,
            unassigned_usage: Value::Null,
            last_context_usage: None,
            complete: true,
        };
        let combined_two = reconciled_session_usage(&two_same, &snap_two);
        assert_eq!(combined_two["totalTokens"], 5000, "第 2 轮不得通过错配把第 1 轮 5000 覆盖成 300");

        // 4. WSL -2s 时钟滞后下 5 秒内连发两轮同文（98s 与 103s 对应 100s 与 105s）：
        //    必须一对一精准归属第 1 轮与第 2 轮，不得将两轮合并进第 1 轮或吞掉第 2 轮。
        let mut wsl_two = vec![
            json!({"id":"w1","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
            json!({"id":"w2","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
        ];
        let wsl_native = vec![
            json!({"id":"n0","turnStartedAtMs":98_000,"_metricsUserHash":crate::hash("继续"),
                "_acpUsage":{"inputTokens":4500,"uncachedInputTokens":4500,"cachedReadTokens":0,"outputTokens":500,"totalTokens":5000,"source":"transcript"}}),
            json!({"id":"n1","turnStartedAtMs":103_000,"_metricsUserHash":crate::hash("继续"),
                "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
        ];
        sync_turn_usage_from_transcript(&mut wsl_two, &wsl_native);
        assert_eq!(wsl_two[0]["_acpUsage"]["totalTokens"], 5000);
        assert_eq!(wsl_two[1]["_acpUsage"]["totalTokens"], 300);

        // 4b. WSL -2s 滞后下第 1 轮为空用量原生轮（如取消/无回复），5 秒后同文重发第 2 轮成功：
        //     空用量原生轮也必须占用第 1 轮槽位，确保第 2 轮的 300 Token 精准归属第 2 轮而非串账进第 1 轮。
        let mut wsl_empty_then_retry = vec![
            json!({"id":"e1","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
            json!({"id":"e2","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
        ];
        let wsl_empty_native = vec![
            json!({"id":"ne0","turnStartedAtMs":98_000,"_metricsUserHash":crate::hash("继续"),"_acpUsage":null}),
            json!({"id":"ne1","turnStartedAtMs":103_000,"_metricsUserHash":crate::hash("继续"),
                "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
        ];
        sync_turn_usage_from_transcript(&mut wsl_empty_then_retry, &wsl_empty_native);
        assert!(wsl_empty_then_retry[0]["_acpUsage"].is_null(), "第 2 轮用量不得串账进空用量第 1 轮");
        assert_eq!(wsl_empty_then_retry[1]["_acpUsage"]["totalTokens"], 300);

        // 5. 负向容差不得越过前序不同文本轮次吸附早于前序轮的旧原生记录；且后续 turnStartedAtMs == 0 不封杀前序轮。
        let saved_with_prev = vec![
            json!({"id":"p0","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"问题A"}]}]}),
            json!({"id":"p1","status":"inProgress","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}],
                "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"prompt","promptScope":"single","turnId":"p1"}}),
            json!({"id":"p2","turnStartedAtMs":0,"items":[{"type":"userMessage","content":[{"type":"text","text":"无时间戳轮"}]}]}),
        ];
        let snap_prev = transcript_metrics::Snapshot {
            turns: vec![
                json!({"id":"n-old","turnStartedAtMs":97_000,"_metricsUserHash":crate::hash("继续"),
                    "_acpUsage":{"inputTokens":4500,"uncachedInputTokens":4500,"cachedReadTokens":0,"outputTokens":500,"totalTokens":5000,"source":"transcript"}}),
                json!({"id":"n-a","turnStartedAtMs":100_000,"_metricsUserHash":crate::hash("问题A"),
                    "_acpUsage":{"inputTokens":90,"uncachedInputTokens":90,"cachedReadTokens":0,"outputTokens":10,"totalTokens":100,"source":"transcript"}}),
                json!({"id":"n-b","turnStartedAtMs":105_000,"_metricsUserHash":crate::hash("继续"),
                    "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
            ],
            checkpoints: Vec::new(),
            usage: Value::Null,
            unassigned_usage: Value::Null,
            last_context_usage: None,
            complete: true,
        };
        let combined_prev = reconciled_session_usage(&saved_with_prev, &snap_prev);
        assert_eq!(combined_prev["totalTokens"], 5400, "97s 旧记录不得越过 100s 前序轮被 105s 吞掉，且 0 时间戳后继轮不得封杀 105s");
    }

    #[tokio::test]
    async fn background_task_records_read_native_identity_without_replacing_managed_history() {
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let id = "antigravity-audit";
        let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let path = logs.join("transcript_full.jsonl");
        let rows = [
            json!({"type":"USER_INPUT","step_index":0,"content":"测试"}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
                "tool_calls":[{"name":"run_command","args":{"CommandLine":"test"}}]}),
            json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":2,
                "content":"Tool is running as a background task with task id: audit/task-2"}),
            json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":3,
                "content":"The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T01:00:05Z sender=audit/task-2 priority=MESSAGE_PRIORITY_LOW content=Task id \"audit/task-2\" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>"}),
        ];
        std::fs::write(&path, rows.map(|row| row.to_string()).join("\n")).unwrap();
        let before = ag.conversation(id).await.unwrap();
        let view = ag.task_records_from_root(id, &before, dir.path().to_owned(), None).await.unwrap();
        assert_eq!(view["records"].as_array().unwrap().len(), 1);
        assert_eq!(view["records"][0]["id"], "audit/task-2");
        assert_eq!(view["records"][0]["status"], "cancelled");
        let detail = ag.task_records_from_root(id, &before, dir.path().to_owned(), Some("audit/task-2")).await.unwrap();
        assert_eq!(detail["task"]["command"], "test");
        assert_eq!(detail["task"]["canStop"], false);
        let foreign = ag.task_records_from_root(id, &before, dir.path().to_owned(), Some("other/task-2")).await.unwrap();
        assert!(foreign["task"].is_null());
        assert_eq!(ag.conversation(id).await.unwrap().turns, before.turns);
        let mut stale = before.clone();
        stale.edit_history_head.push_str("-old");
        assert!(ag.task_records_from_root(id, &stale, dir.path().to_owned(), None).await.is_err());
        std::fs::remove_file(&path).unwrap();
        assert!(ag.task_records_from_root(id, &before, dir.path().to_owned(), None).await.is_err(),
            "读取失败不能变成空任务列表");
        rt.client.close().await;
    }

    #[tokio::test]
    async fn automatic_checkpoint_live_projection_is_scoped_idempotent_and_survives_reread() {
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let id = "antigravity-audit";
        let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let path = logs.join("transcript_full.jsonl");
        let rows = [
            json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"1970-01-01T00:00:02Z","content":"检查"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:03Z","content":"before"}),
            json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":2,"created_at":"1970-01-01T00:00:04Z"}),
            json!({"type":"PLANNER_RESPONSE","step_index":3,"created_at":"1970-01-01T00:00:05Z","content":"after"}),
        ];
        std::fs::write(&path, format!("{}\n",rows.map(|r| r.to_string()).join("\n"))).unwrap();
        let raw = json!([
            {"type":"userMessage","id":"input","sentAtMs":2090,"content":[{"type":"text","text":"检查"}]},
            {"type":"commandExecution","id":"tool","startedAtMs":3012},
            {"type":"agentMessage","id":"reply","startedAtMs":5488,"text":"after","status":"inProgress"}]);
        {
            let mut held = ag.saved.lock().await;
            let c = held.conversations.get_mut(id).unwrap();
            c.active_turn_id = Some("agy-turn-test".into());
            c.turns[0] = json!({"id":"agy-turn-test","status":"inProgress","turnStartedAtMs":2090,"items":raw});
        }
        let evidence = transcript_metrics::read(dir.path(),"audit").unwrap().unwrap();
        let mut sample = ag.conversation(id).await.unwrap();
        let updates = sample.observe_checkpoints(&evidence.checkpoints).unwrap();
        assert_eq!(updates.len(),1);
        assert_eq!(updates[0]["turnId"],"agy-turn-test");
        assert_eq!(updates[0]["item"]["beforeItemId"],"reply");
        assert_eq!(updates[0]["item"]["completed"],true);
        assert_eq!(updates[0]["item"]["durationMs"], 1_000);
        assert_eq!(updates[0]["item"]["compactionDurationSource"], "calculated");
        assert!(serde_json::to_vec(&updates).unwrap().len() < 1024);
        assert!(sample.observe_checkpoints(&evidence.checkpoints).is_none());
        for _ in 0..2 {
            ag.session_metrics_from_root(ag.conversation(id).await.unwrap(),Some(dir.path().to_owned())).await.unwrap();
        }
        let c = ag.conversation(id).await.unwrap();
        assert_eq!(c.turns[0]["items"],raw, "侧带标记不能拆开正在流式更新的回复");
        let shown = c.displayed_turn(&c.turns[0]);
        assert!(shown.get("_agyCheckpoints").is_none());
        assert_eq!(shown["items"].as_array().unwrap().len(),4);
        assert_eq!(shown["items"][2]["source"],"automatic");
        assert_eq!(shown["items"][2]["beforeItemId"],"reply");
        let snapshot = transcript_metrics::read_file(&path).unwrap();
        let mut external = c.clone();
        external.discovered = true;
        external.turns.clear();
        assert_eq!(external.observe_checkpoints(&snapshot.checkpoints), Some(vec![]), "无锚点的外部会话仍补读");
        assert!(external.observe_checkpoints(&snapshot.checkpoints).is_none(), "同一检查点不重复刷新");
        assert!(external.turns.is_empty(), "外部会话等待所属原生历史，不在当前页猜造一轮");
        let mut ambiguous = vec![c.turns[0].clone(),c.turns[0].clone()];
        for t in &mut ambiguous {t.as_object_mut().unwrap().remove("_agyCheckpoints");}
        assert!(!checkpoints::merge(&mut ambiguous,&snapshot.checkpoints));
        assert!(checkpoints::recent_updates(&mut ambiguous,&snapshot.checkpoints).is_empty());
        let mut wrong = ambiguous.remove(0);
        wrong["items"][0]["content"][0]["text"] = json!("别的输入");
        assert!(!checkpoints::merge(std::slice::from_mut(&mut wrong),&snapshot.checkpoints));
        // 旧转录缓存长度/时间完全相同但投影版本落后时，重新读取；不需要改动原生文件。
        let (_,mtime,len) = local_store::find_local_transcript_file(dir.path(),"audit").unwrap();
        {
            let mut held = ag.saved.lock().await;
            let c = held.conversations.get_mut(id).unwrap();
            c.active_turn_id=None; c.discovered=true;
            c.turns=vec![json!({"id":"agy-local-turn-0","items":[],"status":"completed"})].into();
            c.local_transcript_mtime_ms=mtime; c.local_transcript_len=len;
        }
        ag.sync_local_transcript_from_root(id,ag.conversation(id).await.unwrap(),dir.path().to_owned()).await;
        let c=ag.conversation(id).await.unwrap();
        assert_eq!(c.turns.len(),1);
        assert_eq!(c.displayed_turn(&c.turns[0])["items"][2]["source"],"automatic");
        assert_eq!(c.displayed_turn(&c.turns[0])["items"][2]["durationMs"], 1_000);
        assert_eq!(Antigravity::new(dir.path()).unwrap().conversation(id).await.unwrap().turns,c.turns);
        rt.client.close().await;
    }

    #[tokio::test]
    async fn automatic_checkpoint_uses_acp_observation_before_next_step_flushes() {
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let id = "antigravity-audit";
        let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let path = logs.join("transcript_full.jsonl");
        let rows = [
            json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"1970-01-01T00:00:02Z","content":"继续"}),
            json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":2,"created_at":"1970-01-01T00:00:04Z","input_tokens":500000,"cache_read_tokens":16524,"output_tokens":4894}),
        ];
        std::fs::write(
            &path,
            format!(
                "{}\n",
                rows.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
            ),
        )
        .unwrap();
        {
            let mut held = ag.saved.lock().await;
            let c = held.conversations.get_mut(id).unwrap();
            c.active_turn_id = Some("agy-turn-live".into());
            c.turns[0] = json!({
                "id": "agy-turn-live",
                "status": "inProgress",
                "turnStartedAtMs": 2000,
                "_acpUsageObservations": [
                    {"tokens": 509453, "atMs": 2500},
                    {"tokens": 521418, "atMs": 53458}
                ],
                "items": [{"type":"userMessage","id":"u1","sentAtMs":2000,"content":[{"type":"text","text":"继续"}]}]
            });
        }
        let evidence = transcript_metrics::read(dir.path(), "audit").unwrap().unwrap();
        let mut sample = ag.conversation(id).await.unwrap();
        let updates = sample.observe_checkpoints(&evidence.checkpoints).unwrap();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["item"]["durationMs"], 49_000);
        assert_eq!(updates[0]["item"]["compactionDurationSource"], "calculated");
        assert!(sample.observe_checkpoints(&evidence.checkpoints).is_none());

        // 下一步 PLANNER_RESPONSE 刷盘后计算结果与 ACP 观测一致，且补齐推定型号。
        let flushed = [
            rows[0].clone(),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","step_index":1,"created_at":"1970-01-01T00:00:03Z","model":"gemini-4-neon","content":"a"}),
            rows[1].clone(),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","step_index":3,"created_at":"1970-01-01T00:00:53Z","model":"gemini-4-neon","content":"b"}),
        ];
        std::fs::write(&path, format!("{}\n", flushed.map(|r| r.to_string()).join("\n"))).unwrap();
        let evidence2 = transcript_metrics::read_file(&path).unwrap();
        let updates2 = sample.observe_checkpoints(&evidence2.checkpoints).unwrap();
        assert_eq!(updates2[0]["item"]["durationMs"], 49_000);
        assert_eq!(updates2[0]["item"]["compactionModel"], "gemini-4-neon");
        rt.client.close().await;
    }

    #[tokio::test]
    async fn discovered_session_manual_compaction_duration_survives_local_transcript_sync() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let id = "antigravity-audit";
        {
            let mut held = ag.saved.lock().await;
            let c = held.conversations.get_mut(id).unwrap();
            c.discovered = true;
            c.turns = vec![
                json!({"id":"agy-local-turn-0","status":"completed","items":[{"type":"userMessage","id":"agy-local-user-0","content":[{"type":"text","text":"hi"}]}]}),
                json!({"id":"agy-compact-turn-1","status":"completed","items":[{
                    "id":"agy-compact-1","type":"contextCompaction","backend":"antigravity","source":"manual",
                    "status":"completed","completed":true,"durationMs":12345,"compactionDurationSource":"observed",
                    "compactionModel":"gemini-4-flash","compactionModelSource":"specified"
                }]}),
            ].into();
            let local_reread = vec![
                json!({"id":"agy-local-turn-0","status":"completed","items":[{"type":"userMessage","id":"agy-local-user-0","content":[{"type":"text","text":"hi"}]}]}),
                json!({"id":"agy-local-compact-turn-3","status":"completed","items":[{
                    "id":"agy-local-compact-3","type":"contextCompaction","backend":"antigravity","source":"manual",
                    "status":"completed","completed":true
                }]}),
            ];
            c.sync_local_turns(local_reread, &[]);
            assert_eq!(c.turns.len(), 2);
            assert_eq!(c.turns[1]["id"], "agy-compact-turn-1");
            assert_eq!(c.turns[1]["items"][0]["durationMs"], 12345);
            assert_eq!(c.turns[1]["items"][0]["compactionDurationSource"], "observed");
            assert_eq!(c.turns[1]["items"][0]["compactionModelSource"], "specified");
        }
        rt.client.close().await;
    }

    #[test]
    fn agy_metrics_same_length_transcript_still_checks_message_identity() {
        let mut saved = vec![json!({"id":"current","turnStartedAtMs":5000,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"new"}]}]})];
        let parsed = vec![json!({"id":"agy-local-turn-0","turnStartedAtMs":1000,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"old"}]}],
            "_acpUsage":{"inputTokens":100,"outputTokens":10,"totalTokens":110}})];
        sync_turn_usage_from_transcript(&mut saved, &parsed);
        assert!(saved[0]["_acpUsage"].is_null());
    }

    #[tokio::test]
    async fn agy_metrics_reads_model_steps_while_running_without_replacing_messages() {
        use std::io::Write;
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let path = logs.join("transcript_full.jsonl");
        let first = concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"first\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":100,\"cache_read_tokens\":20,\"output_tokens\":10}\n"
        );
        std::fs::write(&path, first).unwrap();
        {
            let mut saved = ag.saved.lock().await;
            let turn = &mut saved.conversations.get_mut("antigravity-audit").unwrap().turns[0];
            turn["turnStartedAtMs"] = json!(1000);
            turn["firstTokenAtMs"] = json!(1200);
            turn["items"] = json!([{"id":"live-user","type":"userMessage","content":[{"type":"text","text":"first"}]}]);
            turn["_acpUsageObservations"] = json!([{"tokens":130,"atMs":3000},{"tokens":150,"atMs":5000}]);
        }
        let c = ag.conversation("antigravity-audit").await.unwrap();
        let first_metrics = ag.session_metrics_from_root(c, Some(dir.path().to_owned())).await.unwrap();
        assert_eq!(first_metrics["turnTokens"], 130);
        assert_eq!(first_metrics["steps"], 1);
        assert_eq!(first_metrics["tokensPerSecond"], 5.0);
        assert_eq!(first_metrics["cacheObservedAtMs"], 3000);
        let mut completed = ag.conversation("antigravity-audit").await.unwrap();
        completed.turns[0]["_acpUsage"] = json!({
            "inputTokens":210,"cachedReadTokens":45,"outputTokens":25,"totalTokens":280
        });
        let before_log_flush = ag.session_metrics_from_root(completed.clone(), Some(dir.path().to_owned())).await.unwrap();
        assert_eq!(before_log_flush["turnTokens"], 280);
        assert_eq!(before_log_flush["totalTokens"], 280, "最终回执先于日志落盘时不能回退已确认累计");
        assert_eq!(before_log_flush["sessionTokens"]["inputTokens"], 255);
        completed.turns[0]["status"] = json!("completed");
        completed.turns[0]["_acpUsage"]["source"] = json!("prompt");
        completed.turns[0]["_acpUsage"]["promptScope"] = json!("single");
        let prompt_turn_id = completed.turns[0]["id"].clone();
        completed.turns[0]["_acpUsage"]["turnId"] = prompt_turn_id;
        let final_before_flush = ag.session_metrics_from_root(completed, Some(dir.path().to_owned())).await.unwrap();
        assert_eq!(final_before_flush["totalTokens"], 280, "已完成且范围已确认的最终回执仍可先于日志");
        let second = "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":3,\"created_at\":\"1970-01-01T00:00:03Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":110,\"cache_read_tokens\":25,\"output_tokens\":15}\n";
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(second.as_bytes()).unwrap();
        let c = ag.conversation("antigravity-audit").await.unwrap();
        let second_metrics = ag.session_metrics_from_root(c, Some(dir.path().to_owned())).await.unwrap();
        assert_eq!(second_metrics["turnTokens"], 280);
        assert_eq!(second_metrics["totalTokens"], 280);
        assert_eq!(second_metrics["cachedInputTokens"], 45);
        assert_eq!(second_metrics["steps"], 2);
        assert_eq!(second_metrics["tokensPerSecond"], 6.25);
        assert_eq!(second_metrics["cacheObservedAtMs"], 5000);
        assert_eq!(second_metrics["_billingParts"].as_array().unwrap().len(), 2);
        file.write_all(second.as_bytes()).unwrap();
        let c = ag.conversation("antigravity-audit").await.unwrap();
        let repeated = ag.session_metrics_from_root(c, Some(dir.path().to_owned())).await.unwrap();
        let saved = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert_eq!(repeated["totalTokens"], 280);
        assert_eq!(repeated["steps"], 2);
        assert!(saved.active());
        assert_eq!(saved.turns[0]["items"].as_array().unwrap().len(), 1);
        assert_eq!(saved.turns[0]["items"][0]["id"], "live-user");
        assert!(saved.turns[0]["_acpUsage"].is_null(), "统计读取不写回正文或伪造完成状态");
    }

    #[test]
    fn agy_metrics_incremental_reader_waits_for_newline_and_detects_rewrite() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let user = "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"first\"}\n";
        let call = "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":100,\"cache_read_tokens\":20,\"output_tokens\":10}";
        std::fs::write(&path, format!("{user}{call}")).unwrap();
        let pending = transcript_metrics::read_file(&path).unwrap();
        assert!(pending.usage.is_null());
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"\n").unwrap();
        let complete = transcript_metrics::read_file(&path).unwrap();
        assert_eq!(complete.usage["totalTokens"], 130);
        assert!(complete.turns[0].get("items").is_none(), "统计缓存只存输入指纹，不复制正文");
        let cached = transcript_metrics::read_file(&path).unwrap();
        assert!(Arc::ptr_eq(&complete, &cached), "未变化文件复用统计快照");
        writeln!(file, "{}", json!({"type":"USER_INPUT","step_index":2,
            "created_at":"1970-01-01T00:00:03Z","content":"second"})).unwrap();
        writeln!(file, "{call}").unwrap();
        let repeated = transcript_metrics::read_file(&path).unwrap();
        assert_eq!(repeated.turns[0]["_acpUsage"]["totalTokens"], 130, "迟到旧步骤仍属于原输入");
        assert!(repeated.turns[1]["_acpUsage"].is_null(), "旧步骤重复写入不能转移到新轮次");
        assert_eq!(repeated.usage["totalTokens"], 130);
        drop(file);
        std::fs::write(&path, user).unwrap();
        let rewritten = transcript_metrics::read_file(&path).unwrap();
        assert!(rewritten.usage.is_null(), "截断后的原文件不能沿用旧累计");
    }

    #[test]
    fn agy_metrics_large_transcript_tail_does_not_claim_a_session_total() {
        use std::io::{Seek, SeekFrom, Write};
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let path = logs.join("transcript_full.jsonl");
        let mut file = std::fs::File::create(&path).unwrap();
        file.set_len(33 * 1024 * 1024).unwrap();
        file.seek(SeekFrom::End(0)).unwrap();
        file.write_all(concat!("\n",
            "{\"type\":\"USER_INPUT\",\"step_index\":100,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"tail\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":101,\"created_at\":\"1970-01-01T00:00:01Z\",\"input_tokens\":10,\"cache_read_tokens\":5,\"output_tokens\":2}\n"
        ).as_bytes()).unwrap();
        let snapshot = transcript_metrics::read(dir.path(), "audit").unwrap().unwrap();
        assert!(!snapshot.complete);
        assert_eq!(snapshot.turns[0]["_acpUsage"]["totalTokens"], 17);
    }

    #[test]
    fn agy_metrics_retiring_call_details_keeps_totals_and_deduplicates_old_steps() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let mut file = std::fs::File::create(&path).unwrap();
        writeln!(file, "{}", json!({"type":"USER_INPUT","step_index":0,
            "created_at":"1970-01-01T00:00:01Z","content":"long"})).unwrap();
        let count = crate::session_metrics_cost::MAX_PARTS as u64 + 2;
        for step in 1..=count {
            writeln!(file, "{}", json!({"type":"PLANNER_RESPONSE","step_index":step,
                "created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-high",
                "input_tokens":1,"cache_read_tokens":1,"output_tokens":1})).unwrap();
        }
        let before = transcript_metrics::read_file(&path).unwrap();
        assert!(before.complete);
        assert_eq!(before.usage["totalTokens"], count * 3);
        assert_eq!(before.turns[0]["_acpUsage"]["steps"], count);
        assert_eq!(before.turns[0]["_acpUsage"]["billingComplete"], false);
        writeln!(file, "{}", json!({"type":"PLANNER_RESPONSE","step_index":1,
            "created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-high",
            "input_tokens":1,"cache_read_tokens":1,"output_tokens":1})).unwrap();
        let repeated = transcript_metrics::read_file(&path).unwrap();
        assert_eq!(repeated.usage["totalTokens"], count * 3);
        assert_eq!(repeated.turns[0]["_acpUsage"]["steps"], count);
    }

    #[tokio::test]
    async fn agy_metrics_rejects_snapshot_after_native_session_changes() {
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let old = ag.conversation("antigravity-audit").await.unwrap();
        ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap().native_id = "changed".into();
        let stale = ag.session_metrics_from_root(old, Some(dir.path().to_owned())).await.unwrap();
        rt.client.close().await;
        assert!(stale.is_null());
    }

    #[test]
    fn agy_metrics_ambiguous_repeated_input_does_not_cross_turns() {
        let mut turns = vec![json!({"id":"one","turnStartedAtMs":1100,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}]}),
            json!({"id":"two","turnStartedAtMs":1500,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}]})];
        let parsed = vec![json!({"turnStartedAtMs":1000,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}],
            "_acpUsage":{"inputTokens":10,"uncachedInputTokens":5,"cachedReadTokens":5,"outputTokens":2,"totalTokens":12}})];
        sync_turn_usage_from_transcript(&mut turns, &parsed);
        assert!(turns.iter().all(|t| t["_acpUsage"].is_null()));
    }

    // Windows 并行用例的进程启动和首次写盘不计入动作死锁判断；5 秒仍可检测锁重入，避免 2 秒调度抖动误报。
    pub(super) const AUDIT_ACTION_TIMEOUT: Duration = Duration::from_secs(5);

    pub(super) async fn audit_fixture(
        reply: &str,
        active: bool,
        steering: bool,
    ) -> (tempfile::TempDir, Arc<Antigravity>, HarnessAuthorization, Arc<ActiveRuntime>) {
        let (dir, auth) = crate::tests::service_dispatch_fixture().await;
        let ag = Antigravity::new(dir.path()).unwrap();
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", &format!(
                "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);if(q.id===undefined)return;if(q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}{reply}}});"
            )])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
        client.request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10))).await.unwrap();
        let rt = Arc::new(ActiveRuntime {
            client,
            native_session_id: "audit".into(),
            receipt_source: input_receipt::Source::new(dir.path().to_owned(), "antigravity-cli", "audit", true),
            initialize_result: Value::Null,
            supports_image: false,
            supports_steering: steering,
            dangerously_skip_permissions: false,
        });
        let c: Conversation = serde_json::from_value(json!({
            "id":"antigravity-audit", "nativeId":"audit", "projectId":null,
            "cwd":dir.path(), "linuxCwd":"",
            "config":{"executable":dir.path().join("missing-agy.exe")},
            "title":"隔离协议验证", "model":"test-model", "effort":"high",
            "permissionMode":"default", "createdAt":1, "updatedAt":1,
            "pinned":false, "unread":false, "deleted":false, "historyLoaded":true,
            "activeTurnId":if active {json!("turn-1")} else {Value::Null},
            "turns":if active {json!([{"id":"turn-1","status":"inProgress","items":[]}])} else {json!([])},
        })).unwrap();
        ag.saved.lock().await.conversations.insert(c.id.clone(), c);
        {
            let mut saved = ag.saved.lock().await;
            ag.persist_locked(&mut saved, Some("antigravity-audit")).await.unwrap();
        }
        ag.runtimes.lock().await.insert("antigravity-audit".into(), rt.clone());
        ag.spawn_runtime_pumps("antigravity-audit".into(), rt.clone(), channels);
        (dir, ag, auth, rt)
    }

    const AUDIT_REJECT: &str = r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,error:{code:-32602,message:"rejected for regression"}}));"#;
    const AUDIT_ACCEPT: &str = r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#;

    const ELICITATION_AUDIT: &str = r#"
        if(!q.method){(globalThis.replies??=[]).push(q);return;}
        if(q.method==="initialize")globalThis.capabilities=q.params.clientCapabilities;
        if(q.method==="session/prompt")globalThis.prompts=(globalThis.prompts??0)+1;
        if(q.method==="fixture/emit")for(const frame of q.params.frames)console.log(JSON.stringify(frame));
        console.log(JSON.stringify({id:q.id,result:q.method==="fixture/state"
            ?{replies:globalThis.replies??[],prompts:globalThis.prompts??0,capabilities:globalThis.capabilities}:{}}));
    "#;

    fn elicitation_frame(id: Value) -> Value {
        json!({"jsonrpc":"2.0","id":id,"method":"elicitation/create",
            "params":{"sessionId":"audit","mode":"form","message":"请分别作答",
                "requestedSchema":{"type":"object","properties":{
                    "branch":{"type":"string","oneOf":[{"const":"a","title":"主分支"},{"const":"b","title":"开发分支"}]},
                    "checks":{"type":"array","items":{"anyOf":[{"const":"1","title":"编译"},{"const":"2","title":"测试"}]}},
                    "other":{"type":"string","title":"其他说明"}}}}})
    }

    async fn emit_elicitation(runtime: &Arc<ActiveRuntime>, frames: Vec<Value>) {
        runtime.client.request_with_timeout("fixture/emit", json!({"frames":frames}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    }

    async fn wait_elicitations(ag: &Antigravity, count: usize) {
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                if ag.requests.lock().await.get("antigravity-audit").map_or(0, |map| map.len()) == count { break; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.unwrap();
    }

    async fn elicitation_state(runtime: &ActiveRuntime) -> Value {
        runtime.client.request_with_timeout("fixture/state", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap()
    }

    #[tokio::test]
    async fn agy_elicitation_roundtrip_uses_original_rpc_and_typed_answers() {
        let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        rt.client.initialize().await.unwrap();
        emit_elicitation(&rt, vec![elicitation_frame(json!("native-question"))]).await;
        wait_elicitations(&ag, 1).await;
        let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();
        assert_eq!(request["method"], "item/tool/requestUserInput");
        assert_eq!(request["params"]["nativeForm"], true);
        emit_elicitation(&rt, vec![elicitation_frame(json!("native-question"))]).await;
        let payload = json!({"threadId":"antigravity-audit","requestId":request["id"],
            "response":{"action":"accept","content":{"branch":"开发分支","checks":"1, 2"}}});
        assert!(ag.command("answer", &payload, &auth).await.is_err());
        assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
        let payload = json!({"threadId":"antigravity-audit","requestId":request["id"],
            "response":{"action":"accept","content":{"branch":"b","checks":["1","2"],"other":"保留配置"}}});
        ag.command("answer", &payload, &auth).await.unwrap();
        assert!(ag.command("answer", &payload, &auth).await.is_err());
        let state = elicitation_state(&rt).await;
        rt.client.close().await;
        assert_eq!(state["capabilities"]["elicitation"], json!({"form":{}}));
        assert_eq!(state["replies"].as_array().unwrap().len(), 1);
        assert_eq!(state["replies"][0]["id"], "native-question");
        assert_eq!(state["replies"][0]["result"], payload["response"]);
        assert_eq!(state["prompts"], 0);
    }

    #[tokio::test]
    async fn agy_elicitation_accept_emits_question_answers_and_dedups_on_tool_completion() {
        let (dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        rt.client.initialize().await.unwrap();
        let paired_frame = json!({
            "jsonrpc": "2.0",
            "id": "native-bubble-1",
            "method": "elicitation/create",
            "params": {
                "sessionId": "audit",
                "mode": "form",
                "message": "The agent has 2 questions.",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "q1": {
                            "type": "string",
                            "title": "优先解决哪项体验问题？",
                            "oneOf": [
                                {"const": "1", "title": "统一弹窗样式"},
                                {"const": "2", "title": "补齐回答气泡"}
                            ]
                        },
                        "q1_other": { "type": "string", "title": "Other" },
                        "q2": {
                            "type": "array",
                            "title": "需要覆盖哪些场景？",
                            "items": {
                                "anyOf": [
                                    {"const": "1", "title": "实时问答"},
                                    {"const": "2", "title": "历史记录"}
                                ]
                            }
                        }
                    },
                    "required": ["q1", "q2"]
                }
            }
        });
        emit_elicitation(&rt, vec![paired_frame]).await;
        wait_elicitations(&ag, 1).await;
        let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();
        let payload = json!({
            "threadId": "antigravity-audit",
            "requestId": request["id"],
            "response": {
                "action": "accept",
                "content": { "q1": "2", "q1_other": "同时兼容手机端", "q2": ["1", "2"] }
            }
        });
        ag.command("answer", &payload, &auth).await.unwrap();

        let expected_answers = json!([
            { "question": "优先解决哪项体验问题？", "answer": "补齐回答气泡, 同时兼容手机端" },
            { "question": "需要覆盖哪些场景？", "answer": "实时问答, 历史记录" }
        ]);
        let completed_events: Vec<Value> = ag.published_events.lock().unwrap().iter()
            .filter(|ev| ev["method"] == "item/completed" && ev["params"]["item"]["tool"] == "ask_question")
            .cloned()
            .collect();
        assert_eq!(completed_events.len(), 1, "确认提交后应立即推送 ask_question 气泡完成事件");
        assert_eq!(completed_events[0]["params"]["item"]["source"], "antigravity");
        assert_eq!(completed_events[0]["params"]["item"]["questionAnswers"], expected_answers);
        assert!(completed_events[0]["params"]["item"].get("_acpRawInput").is_none(), "推送项不得泄露内部 _acp* 字段");

        // 重建服务读盘验证：确认答复气泡已实际落盘到 antigravity-session-turns/{id}.json，重启不丢失。
        let reloaded = Antigravity::new(dir.path()).unwrap();
        let disk_conv = reloaded.conversation("antigravity-audit").await.unwrap();
        assert!(
            disk_conv.turns[0]["items"].as_array().unwrap().iter().any(|item|
                item["id"].as_str().is_some_and(|id| id.starts_with("agy-question-reply-"))
                    && item["questionAnswers"] == expected_answers),
            "确认答复后必须落盘 turns 防止重启丢失气泡"
        );

        // 随后原生 ask_question tool_call 完成到达时，应精准原位替换临时兜底项且无重复气泡。
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-ask-1",
            "name": "ask_question",
            "title": "ask_question",
            "status": "completed",
            "rawInput": {
                "questions": serde_json::to_string(&json!([
                    {"question": "优先解决哪项体验问题？", "options": ["统一弹窗样式", "补齐回答气泡"]},
                    {"question": "需要覆盖哪些场景？", "options": ["实时问答", "历史记录"], "is_multi_select": true}
                ])).unwrap()
            },
            "rawOutput": "A1: 补齐回答气泡, 同时兼容手机端\nA2: 1, 2"
        })).await;

        let conv_after = ag.conversation("antigravity-audit").await.unwrap();
        let ask_items: Vec<&Value> = conv_after.turns[0]["items"].as_array().unwrap().iter()
            .filter(|item| item["tool"] == "ask_question")
            .collect();
        assert_eq!(ask_items.len(), 1, "原生 ask_question 完成到达后不应残留临时兜底气泡");
        assert_eq!(ask_items[0]["id"], "agy-tool-tc-ask-1");
        assert_eq!(ask_items[0]["questionAnswers"], expected_answers);
        rt.client.close().await;
    }

    #[tokio::test]
    async fn agy_elicitation_answer_race_with_native_completion_avoids_duplicate_bubble() {
        let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        rt.client.initialize().await.unwrap();
        let frame = json!({
            "jsonrpc": "2.0",
            "id": "race-1",
            "method": "elicitation/create",
            "params": {
                "sessionId": "audit",
                "mode": "form",
                "message": "请选择",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "q1": {
                            "type": "string",
                            "title": "竞态确认题？",
                            "oneOf": [{"const": "1", "title": "保留原生"}]
                        }
                    },
                    "required": ["q1"]
                }
            }
        });
        emit_elicitation(&rt, vec![frame]).await;
        wait_elicitations(&ag, 1).await;
        let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();

        // 模拟后台 handle_session_update 在 command("answer") 拿 saved 锁前抢先落位原生已完成 ask_question。
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-race-1",
            "name": "ask_question",
            "status": "completed",
            "rawInput": { "questions": [{"question": "竞态确认题？", "options": ["保留原生"]}] },
            "rawOutput": "A1: 1"
        })).await;

        ag.command("answer", &json!({
            "threadId": "antigravity-audit",
            "requestId": request["id"],
            "response": { "action": "accept", "content": { "q1": "1" } }
        }), &auth).await.unwrap();

        let conv = ag.conversation("antigravity-audit").await.unwrap();
        let ask_items: Vec<&Value> = conv.turns[0]["items"].as_array().unwrap().iter()
            .filter(|item| item["tool"] == "ask_question")
            .collect();
        assert_eq!(ask_items.len(), 1, "后台先落位原生气泡后不得再追加 agy-question-reply-* 造成永久双气泡");
        assert_eq!(ask_items[0]["id"], "agy-tool-tc-race-1");
        rt.client.close().await;
    }

    #[test]
    fn agy_sync_local_turns_backfills_managed_history_question_answers() {
        let mut saved_turns = vec![json!({
            "id": "agy-turn-1",
            "status": "completed",
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "旧托管会话提问" }] },
                {
                    "id": "agy-tool-old-1",
                    "type": "dynamicToolCall",
                    "source": "antigravity",
                    "tool": "ask_question",
                    "status": "completed",
                    "arguments": { "questions": [{ "question": "升级前旧问题？", "options": ["方案一"] }] }
                }
            ]
        })];
        let parsed_turns = vec![json!({
            "id": "agy-local-turn-0",
            "status": "completed",
            "items": [
                { "id": "lu0", "type": "userMessage", "content": [{ "type": "text", "text": "旧托管会话提问" }] },
                {
                    "id": "agy-local-tool-1-0",
                    "type": "dynamicToolCall",
                    "source": "antigravity",
                    "tool": "ask_question",
                    "status": "completed",
                    "questionAnswers": [{ "question": "升级前旧问题？", "answer": "方案一" }]
                }
            ]
        })];
        sync_turn_question_answers_from_transcript(&mut saved_turns, &parsed_turns);
        assert_eq!(
            saved_turns[0]["items"][1]["questionAnswers"],
            json!([{ "question": "升级前旧问题？", "answer": "方案一" }]),
            "升级后应为受保护历史托管轮次只增不删地回填 questionAnswers"
        );
    }

    #[tokio::test]
    async fn agy_elicitation_decline_and_cancel_do_not_create_question_reply_item() {
        let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        rt.client.initialize().await.unwrap();
        for (idx, action) in ["decline", "cancel"].iter().enumerate() {
            emit_elicitation(&rt, vec![elicitation_frame(json!(format!("skip-{idx}")))]).await;
            wait_elicitations(&ag, 1).await;
            let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();
            ag.command("answer", &json!({
                "threadId": "antigravity-audit",
                "requestId": request["id"],
                "response": { "action": action }
            }), &auth).await.unwrap();
        }
        let conv = ag.conversation("antigravity-audit").await.unwrap();
        let ask_items: Vec<&Value> = conv.turns[0]["items"].as_array().unwrap().iter()
            .filter(|item| item["tool"] == "ask_question" || item.get("questionAnswers").is_some())
            .collect();
        assert!(ask_items.is_empty(), "拒绝或取消问答时不得伪造用户回答气泡");
        rt.client.close().await;
    }

    #[tokio::test]
    async fn agy_elicitation_blocks_transport_before_business_registration() {
        let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        let saved = ag.saved.lock().await;
        emit_elicitation(&rt, vec![elicitation_frame(json!(7))]).await;
        assert!(ag.has_pending_form("antigravity-audit").await);
        let failure = rt.client.session_prompt("audit", vec![]).await.unwrap_err();
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 409);
        assert_eq!(elicitation_state(&rt).await["prompts"], 0);
        drop(saved);
        wait_elicitations(&ag, 1).await;
        emit_elicitation(&rt, vec![json!({"method":"$/cancel_request","params":{"requestId":7}})]).await;
        wait_elicitations(&ag, 0).await;
        rt.client.session_prompt("audit", vec![]).await.unwrap();
        let state = elicitation_state(&rt).await;
        rt.client.close().await;
        assert_eq!(state["replies"][0], json!({"jsonrpc":"2.0","id":7,"result":{"action":"cancel"}}));
        assert_eq!(state["prompts"], 1);
    }

    #[tokio::test]
    async fn agy_elicitation_ordered_cancel_and_invalid_schema_release_waiting_gate() {
        let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        let mut invalid = elicitation_frame(json!("foreign"));
        invalid["params"]["sessionId"] = json!("foreign-session");
        emit_elicitation(&rt, vec![elicitation_frame(json!("immediate")),
            json!({"method":"$/cancel_request","params":{"requestId":"immediate"}}), invalid]).await;
        let state = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let state = elicitation_state(&rt).await;
                if state["replies"].as_array().unwrap().len() == 2 { break state; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.unwrap();
        assert_eq!(state["replies"][0]["result"]["action"], "cancel");
        assert_eq!(state["replies"][1]["error"]["code"], -32602);
        wait_elicitations(&ag, 0).await;
        rt.client.session_prompt("audit", vec![]).await.unwrap();
        rt.client.close().await;
    }

    #[tokio::test]
    async fn agy_elicitation_queue_waits_without_consuming_messages() {
        let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        emit_elicitation(&rt, vec![elicitation_frame(json!("waiting"))]).await;
        wait_elicitations(&ag, 1).await;
        let sent = ag.command("send", &json!({"threadId":"antigravity-audit",
            "clientUserMessageId":"queued-form","prompt":"下一步"}), &auth).await.unwrap();
        assert_eq!(sent["queued"], true);
        let before = ag.conversation("antigravity-audit").await.unwrap().remote_queue;
        let failure = ag.command("steerQueued", &json!({"threadId":"antigravity-audit","messageId":"queued-form"}), &auth).await.unwrap_err();
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 409);
        let after = ag.conversation("antigravity-audit").await.unwrap().remote_queue;
        assert_eq!(serde_json::to_value(before).unwrap(), serde_json::to_value(after).unwrap());
        assert_eq!(elicitation_state(&rt).await["prompts"], 0);
        ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
        wait_elicitations(&ag, 0).await;
        assert_eq!(elicitation_state(&rt).await["replies"][0]["result"]["action"], "cancel");
        rt.client.close().await;
    }

    #[tokio::test]
    async fn agy_elicitation_turn_completion_keeps_forms_and_isolates_new_turn() {
        let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        emit_elicitation(&rt, vec![elicitation_frame(json!("first"))]).await;
        wait_elicitations(&ag, 1).await;
        ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"end_turn"}))).await;
        assert!(ag.has_pending_form("antigravity-audit").await);
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.turns.push(json!({"id":"turn-2","status":"inProgress","items":[]}));
            c.active_turn_id = Some("turn-2".into());
        }
        emit_elicitation(&rt, vec![elicitation_frame(json!("second"))]).await;
        wait_elicitations(&ag, 2).await;
        ag.finish_turn("antigravity-audit", "turn-1", Err(anyhow::anyhow!("late failure"))).await;
        assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
        assert_eq!(ag.requests.lock().await["antigravity-audit"].values().next().unwrap().rpc_id, "second");
        ag.finish_turn("antigravity-audit", "turn-2", Ok(json!({"stopReason":"cancelled"}))).await;
        wait_elicitations(&ag, 0).await;
        let state = elicitation_state(&rt).await;
        rt.client.close().await;
        assert_eq!(state["replies"].as_array().unwrap().len(), 2);
        assert!(state["replies"].as_array().unwrap().iter().all(|reply| reply["result"]["action"] == "cancel"));
    }

    #[tokio::test]
    async fn agy_elicitation_disconnect_expires_only_the_owning_runtime() {
        let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        emit_elicitation(&rt, vec![elicitation_frame(json!("old"))]).await;
        wait_elicitations(&ag, 1).await;
        let old = ag.requests.lock().await["antigravity-audit"].keys().next().unwrap().clone();
        let replacement = Arc::new(ActiveRuntime { client: rt.client.clone(), native_session_id: "audit".into(),
            receipt_source: None, initialize_result: Value::Null, supports_image: false,
            supports_steering: true, dangerously_skip_permissions: false });
        ag.runtimes.lock().await.insert("antigravity-audit".into(), replacement.clone());
        assert!(ag.command("answer", &json!({"threadId":"antigravity-audit","requestId":old,
            "response":{"action":"cancel"}}), &auth).await.is_err());
        let next = elicitation_frame(json!("new"));
        ag.handle_incoming_request("antigravity-audit", &replacement, AcpIncomingRequest {
            id: next["id"].clone(), method: "elicitation/create".into(), params: next["params"].clone(),
        }).await;
        ag.expire_runtime_requests("antigravity-audit", &rt).await;
        assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
        assert_eq!(ag.requests.lock().await["antigravity-audit"].values().next().unwrap().rpc_id, "new");
        ag.expire_runtime_requests("antigravity-audit", &replacement).await;
        rt.client.close().await;
        wait_elicitations(&ag, 0).await;
    }

    #[tokio::test]
    async fn agy_elicitation_closed_connection_does_not_keep_queue_blocked() {
        let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        emit_elicitation(&rt, vec![elicitation_frame(json!("disconnected"))]).await;
        wait_elicitations(&ag, 1).await;
        rt.client.close().await;
        wait_elicitations(&ag, 0).await;
        assert!(!ag.has_pending_form("antigravity-audit").await);
    }

    #[tokio::test]
    async fn agy_elicitation_after_cancelled_turn_is_cancelled_without_reopening_question() {
        let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
        ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"cancelled"}))).await;
        emit_elicitation(&rt, vec![elicitation_frame(json!("late"))]).await;
        let state = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let state = elicitation_state(&rt).await;
                if state["replies"].as_array().unwrap().len() == 1 { break state; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.unwrap();
        assert_eq!(state["replies"][0]["result"]["action"], "cancel");
        wait_elicitations(&ag, 0).await;
        rt.client.close().await;
    }

    #[tokio::test]
    async fn agy_elicitation_write_failure_preserves_request_and_does_not_confirm_answer() {
        let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
        emit_elicitation(&rt, vec![elicitation_frame(json!("pending"))]).await;
        wait_elicitations(&ag, 1).await;
        let unavailable = Arc::new(ActiveRuntime { client: AcpClient::test_closed_writer(), native_session_id: "audit".into(),
            receipt_source: None, initialize_result: Value::Null, supports_image: false,
            supports_steering: true, dangerously_skip_permissions: false });
        ag.runtimes.lock().await.insert("antigravity-audit".into(), unavailable.clone());
        let id = {
            let mut requests = ag.requests.lock().await;
            let (id, request) = requests.get_mut("antigravity-audit").unwrap().iter_mut().next().unwrap();
            request.runtime = unavailable;
            id.clone()
        };
        let failure = ag.command("answer", &json!({"threadId":"antigravity-audit","requestId":id,
            "response":{"action":"accept","content":{"branch":"b"}}}), &auth).await.unwrap_err();
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 503);
        assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
        assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
        assert_eq!(elicitation_state(&rt).await["replies"], json!([]));
        rt.client.close().await;
    }

    #[tokio::test]
    async fn failed_business_commit_restores_queue_and_pauses_further_dispatch() {
        let (directory, service, auth, runtime) = audit_fixture(AUDIT_ACCEPT, true, false).await;
        let before = service.conversation("antigravity-audit").await.unwrap().remote_queue.messages.len();
        let blocked = crate::storage::block_writes_for_tests(directory.path());
        let result = service.command("send",
            &json!({"threadId":"antigravity-audit","prompt":"不能保存的队列","clientUserMessageId":"not-committed"}), &auth).await;
        assert!(result.is_err());
        assert!(service.storage_failed.load(Ordering::Acquire));
        assert_eq!(service.conversation("antigravity-audit").await.unwrap().remote_queue.messages.len(), before);
        drop(blocked);
        assert!(service.command("send",
            &json!({"threadId":"antigravity-audit","prompt":"不得自动重试"}), &auth).await.is_err());
        let persisted = crate::storage::read_only(directory.path(), crate::storage::Domain::Antigravity).unwrap().unwrap();
        assert!(!persisted.to_string().contains("not-committed"));
        let failure = service.command("stop",
            &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap_err();
        let api = failure.downcast_ref::<ApiError>().unwrap();
        assert!(api.message.contains("停止请求已发送，但状态保存失败"));
        assert!(api.outcome_unknown);
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert!(current.active(), "没有原生终态时不能伪造已经停止");
        assert!(current.stop_requested(), "存储保护不能阻止向原生发送取消");
        assert!(current.remote_queue.paused);
        let queue_event = service
            .published_events
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|event| event["method"] == "thread/queue/changed")
            .cloned()
            .expect("stop 应广播 thread/queue/changed");
        assert_eq!(
            queue_event["params"]["queuePaused"], true,
            "storage_failed 下 stop 广播的队列快照必须同步反映 queuePaused=true"
        );
        // 空闲态带 goal 在 storage_failed 下执行 stop：必须保持未落盘的 goal 不被污染且不误广播 goal/cleared，同时保留 paused=true。
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
            conv.active_turn_id = None;
            if let Some(last) = conv.turns.last_mut() {
                last["status"] = json!("completed");
            }
            conv.remote_queue.paused = false;
            conv.goal = json!({"status":"active","objective":"keep-on-storage-fail"});
        }
        service.published_events.lock().unwrap().clear();
        let idle_stop = service
            .command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
            .await
            .unwrap_err();
        assert!(idle_stop.to_string().contains("队列暂停状态保存失败"));
        let after_idle_stop = service.conversation("antigravity-audit").await.unwrap();
        assert!(after_idle_stop.remote_queue.paused, "空闲态 stop 落盘失败仍须在 published 保留 paused=true");
        assert_eq!(
            after_idle_stop.goal["objective"], "keep-on-storage-fail",
            "storage_failed 下空闲态 stop 不得把未落盘的 goal=null 泄露到 published"
        );
        assert!(
            !service
                .published_events
                .lock()
                .unwrap()
                .iter()
                .any(|event| event["method"] == "thread/goal/cleared"),
            "goal 未落盘时不得误广播 thread/goal/cleared"
        );
        assert_eq!(crate::storage::read_only(directory.path(), crate::storage::Domain::Antigravity).unwrap().unwrap(), persisted);
        runtime.client.close().await;
    }

    #[test]
    fn agy_native_error_preserves_text_and_only_explicit_details() {
        let message = "RESOURCE_EXHAUSTED";
        let detail = "Your weekly quota is exhausted.\nResets 2:40pm (America/Los_Angeles)";
        for data in [json!(detail), json!({"message":detail}), json!({"details":detail}),
            json!({"error":{"message":detail}}), json!({"message":"","details":detail}),
            json!({"message":message,"details":detail})] {
            let failure = acp::map_acp_rpc_error(-32603, message, Some(&data));
            let api = failure.downcast_ref::<ApiError>().unwrap();
            assert!(!api.outcome_unknown);
            assert_eq!(api.message, message, "HTTP 回执也不能拼接或改写实例主错误");
            let projected = acp::turn_error(&failure);
            assert_eq!(projected["source"], "antigravity");
            assert_eq!(projected["nativeMessage"], message);
            assert_eq!(projected["nativeDetails"].as_array().unwrap().last().unwrap(), detail);
            assert_eq!(projected["code"], -32603);
        }
        let opaque = json!({"headers":{"Authorization":"fixture-secret"},"retryAfter":60});
        let failure = acp::map_acp_rpc_error(429, message, Some(&opaque));
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 429);
        assert_eq!(acp::turn_error(&failure)["nativeMessage"], message);
        assert!(!acp::turn_error(&failure).to_string().contains("fixture-secret"));
        let duplicate = acp::map_acp_rpc_error(429, detail, Some(&json!({"message":detail})));
        assert_eq!(acp::turn_error(&duplicate)["nativeMessage"], detail);
        assert!(acp::turn_error(&duplicate).get("nativeDetails").is_none());
        for (code, raw) in [
            (-32603, " \tQuota  exceeded\r\n重置时间：2:40pm (America/Los_Angeles)  \n"),
            (-32602, "Invalid params"),
            (-32601, "Method not found"),
            (-32000, "Authentication required"),
            (-32603, "subscription_required"),
            (-32603, "trajectory not found"),
        ] {
            let failure = acp::map_acp_rpc_error(code, raw, None);
            assert_eq!(failure.to_string(), raw, "不翻译、不补前后缀、不裁剪空白");
            assert_eq!(failure.downcast_ref::<ApiError>().unwrap().message, raw);
            assert_eq!(acp::turn_error(&failure)["nativeMessage"], raw);
        }
        let transport = anyhow::Error::new(ApiError::new(503, "connection closed"));
        assert!(acp::turn_error(&transport).get("nativeMessage").is_none());
        let auth = acp::map_acp_rpc_error(-32000, "Authentication required", None);
        assert_eq!(auth.downcast_ref::<ApiError>().unwrap().code, 401);
    }

    #[tokio::test]
    async fn agy_quota_terminal_error_is_persisted_without_retry_or_unknown_receipt() {
        let script = r#"if(q.method==="session/prompt"){
            globalThis.prompts=(globalThis.prompts||0)+1;
            console.log(JSON.stringify({id:q.id,error:{code:-32603,message:"RESOURCE_EXHAUSTED",
                data:{message:"Weekly quota exhausted.\nResets 2:40pm (America/Los_Angeles)"}}}));
        } else {console.log(JSON.stringify({id:q.id,result:{prompts:globalThis.prompts||0}}));}"#;
        let (dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.goal = json!({"status":"active","objective":"fixture","iterations":1});
            c.remote_queue.enqueue(json!({"clientUserMessageId":"later","prompt":"queued"}), 1);
        }
        let result = ag.dispatch_turn("antigravity-audit", &rt, &json!({
            "prompt":"limited","clientUserMessageId":"limited"
        })).await;
        let failure = result.unwrap_err();
        assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown,
            "原生明确拒绝即使映射到 503 也不属于送达未知");
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        ag.drain_queues().await;
        let count = rt.client.request_with_timeout("fixture/count", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        rt.client.close().await;
        assert_eq!(count["prompts"], 1, "限额后不得自动续发或派发后续队列");
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(c.turns.len(), 1);
        assert_eq!(c.turns[0]["status"], "failed");
        assert_eq!(c.turns[0]["error"]["nativeMessage"], "RESOURCE_EXHAUSTED");
        assert_eq!(c.turns[0]["error"]["nativeDetails"], json!([
            "Weekly quota exhausted.\nResets 2:40pm (America/Los_Angeles)"
        ]));
        assert!(c.turns[0]["items"].as_array().unwrap().is_empty(), "拒绝不能伪造已接收的用户消息");
        assert!(c.remote_queue.paused);
        assert!(c.goal.is_null(), "单轮目标失败结束时应自动清空，不伪造 paused");
        let reopened = Antigravity::new(dir.path()).unwrap();
        let history = reopened.history_authorized(&json!({"threadId":"antigravity-audit"}), None).await.unwrap();
        assert_eq!(history["data"][0]["error"], c.turns[0]["error"]);
        assert!(history["data"][0].get("_promptError").is_none());
    }

    #[tokio::test]
    async fn agy_quota_error_survives_pending_prompts_and_local_history_refresh() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.discovered = true;
            c.turns[0]["id"] = json!("agy-turn-managed");
            c.active_turn_id = Some("agy-turn-managed".into());
            c.turns[0]["_pendingPrompts"] = json!(2);
            c.turns[0]["items"] = json!([{"id":"reply","type":"agentMessage","text":"partial reply"}]);
        }
        let failure = acp::map_acp_rpc_error(429, "Quota exceeded", None);
        ag.finish_turn("antigravity-audit", "agy-turn-managed", Err(failure)).await;
        assert!(ag.conversation("antigravity-audit").await.unwrap().active());
        ag.finish_turn("antigravity-audit", "agy-turn-managed", Ok(json!({"stopReason":"end_turn"}))).await;
        rt.client.close().await;
        let mut c = ag.conversation("antigravity-audit").await.unwrap();
        let before = c.turns.clone();
        c.sync_local_turns(vec![json!({"id":"agy-local-turn-0","status":"completed","items":[]})], &[]);
        assert_eq!(c.turns, before, "转录刷新不能清除已确认正文与最终原生错误");
        assert_eq!(c.turns[0]["status"], "failed");
        assert_eq!(c.turns[0]["error"]["nativeMessage"], "Quota exceeded");
        c.turns.clear();
        c.sync_local_turns(vec![json!({"id":"agy-local-turn-0","items":[]})], &[]);
        assert_eq!(c.turns[0]["id"], "agy-local-turn-0", "尚未接续执行的外部历史仍正常导入");
        c.sync_local_turns(vec![json!({"id":"agy-local-turn-1","items":[]})], &[]);
        assert_eq!(c.turns[0]["id"], "agy-local-turn-1");
    }

    #[tokio::test]
    async fn agy_compaction_failure_preserves_native_error_and_history() {
        let raw = " \tQuota exhausted\r\n原生错误  ";
        let detail = "  Resets 2:40pm (America/Los_Angeles)\r\n";
        let response_error = json!({"code":-32603,"message":raw,"data":{"message":detail}});
        let script = format!(
            "if(q.method==='session/prompt')console.log(JSON.stringify({{id:q.id,error:{response_error}}}));"
        );
        let (dir, ag, _auth, rt) = audit_fixture(&script, false, true).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.active_turn_id = Some("agy-compact-audit".into());
            c.compaction = json!({"state":"running"});
            c.turns.push(json!({"id":"agy-compact-audit","status":"inProgress","items":[
                {"id":"compact-item","type":"contextCompaction","status":"inProgress","completed":false}
            ]}));
            c.remote_queue.enqueue(json!({"clientUserMessageId":"later","prompt":"queued"}), 1);
        }
        let result = rt.client.session_prompt("audit", vec![json!({"type":"text","text":"/compact"})]).await;
        assert!(result.is_err());
        ag.finish_compaction(
            "antigravity-audit", "agy-compact-audit", "compact-item", &rt, None, 1200, 200, result,
        ).await;
        rt.client.close().await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(!c.active());
        assert!(c.remote_queue.paused);
        assert_eq!(c.turns[0]["status"], "failed");
        assert_eq!(c.turns[0]["items"][0]["status"], "failed");
        let event=&c.turns[0]["items"][0];
        assert_eq!(event["durationMs"],200);
        assert_eq!(event["recordedAtMs"],1200);
        assert_eq!(event["compactionDurationSource"],"observed");
        assert!(event["postTokens"].is_null() && event["summaryOutputTokens"].is_null());
        assert_eq!(c.turns[0]["error"]["source"], "antigravity");
        assert_eq!(c.turns[0]["error"]["nativeMessage"], raw);
        assert_eq!(c.turns[0]["error"]["nativeDetails"], json!([detail]));
        let reopened = Antigravity::new(dir.path()).unwrap();
        let history = reopened.history_authorized(&json!({"threadId":"antigravity-audit"}), None).await.unwrap();
        assert_eq!(history["data"][0]["error"], c.turns[0]["error"]);
    }

    #[tokio::test]
    async fn agy_start_compaction_applies_selected_model_and_publishes_settings_update() {
        let script = r#"if(q.method==='session/set_config_option')console.log(JSON.stringify({id:q.id,result:{configOptions:[{id:'thought_level',currentValue:'medium'}]}}));else if(q.method==='session/prompt')setTimeout(()=>console.log(JSON.stringify({id:q.id,result:{stopReason:'end_turn'}})),40);else console.log(JSON.stringify({id:q.id,result:{}}));"#;
        let (_dir, ag, auth, rt) = audit_fixture(script, false, true).await;
        let tid = "antigravity-audit";
        let resp = ag
            .command(
                "compact",
                &json!({
                    "threadId": tid,
                    "model": "gemini-4-pro",
                    "reasoningEffort": "xhigh"
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(resp["model"], "gemini-4-pro");
        assert_eq!(resp["reasoningEffort"], "xhigh");
        let conv = ag.conversation(tid).await.unwrap();
        assert_eq!(conv.model, "gemini-4-pro");
        assert_eq!(conv.effort, "xhigh");
        {
            let events = ag.published_events.lock().unwrap();
            assert!(
                events.iter().any(|ev| ev["method"] == "thread/settings/updated"
                    && ev["params"]["threadId"] == tid
                    && ev["params"]["model"] == "gemini-4-pro"
                    && ev["params"]["reasoningEffort"] == "xhigh"),
                "手动压缩应用新模型/思考深度后必须广播 thread/settings/updated"
            );
        }
        // 等待后台压缩任务收尾再关闭 mock client，避免悬空日志干扰。
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        rt.client.close().await;
    }

    #[tokio::test]
    async fn audit_rejected_options_do_not_claim_applied() {
        let script = r#"const reject=q.method==="session/set_mode"||q.params.value==="max";
            console.log(JSON.stringify({id:q.id,...(reject?{error:{code:-32602,message:"rejected"}}:{result:{}})}));"#;
        let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
        let mut c = ag.conversation("antigravity-audit").await.unwrap();
        let mode = Antigravity::apply_acp_options(&rt, &mut c, &json!({"permissionMode":"auto"})).await;
        let effort = Antigravity::apply_acp_options(&rt, &mut c, &json!({"reasoningEffort":"max"})).await;
        rt.client.close().await;
        assert!(mode.is_err(), "原生权限拒绝必须传回调用者");
        assert!(effort.is_err(), "原生思考深度拒绝必须传回调用者");
        assert_eq!(c.permission_mode.as_deref(), Some("default"));
        assert_eq!(c.effort, "high");
    }

    #[tokio::test]
    async fn audit_rejected_permission_command_preserves_previous_mode() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_REJECT, false, true).await;
        let result = ag.command("setPermissions", &json!({
            "threadId":"antigravity-audit","permissionMode":"auto"
        }), &auth).await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert!(result.is_err(), "不能把原生拒绝伪装成下一轮生效");
        assert_eq!(c.permission_mode.as_deref(), Some("default"));
    }

    #[tokio::test]
    async fn audit_idle_bypass_transition_releases_runtime_without_deadlock() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.command("setPermissions", &json!({
            "threadId":"antigravity-audit","permissionMode":"bypassPermissions"
        }), &auth)).await;
        rt.client.close().await;
        assert!(result.is_ok(), "切换无限制模式不能重复持有 runtimes 锁");
        assert_eq!(result.unwrap().unwrap()["appliesTo"], "nextTurn");
    }

    #[tokio::test]
    async fn audit_queued_preparation_failure_preserves_message() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
            .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"image",
                "images":[{"dataUrl":"data:image/png;base64,AQ=="}]}), 1);
        let result = ag.command("steerQueued", &json!({
            "threadId":"antigravity-audit","messageId":"queued-1"
        }), &auth).await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert!(result.is_err());
        assert_eq!(c.remote_queue.messages.len(), 1, "图片预检失败不能丢失队列");
        assert_eq!(c.active_turn_id.as_deref(), Some("turn-1"));
    }

    #[tokio::test]
    async fn audit_rejected_steering_does_not_claim_success() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_REJECT, true, true).await;
        ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
            .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
        let result = ag.command("steerQueued", &json!({
            "threadId":"antigravity-audit","messageId":"queued-1"
        }), &auth).await;
        rt.client.close().await;
        assert!(result.is_err(), "引导 RPC 被拒绝时不得立即返回 steered=true");
        assert_eq!(ag.conversation("antigravity-audit").await.unwrap().remote_queue.messages.len(), 1);
    }

    #[tokio::test]
    async fn audit_unsupported_steering_preserves_running_turn() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
        ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
            .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
        let result = ag.command("steerQueued", &json!({
            "threadId":"antigravity-audit","messageId":"queued-1"
        }), &auth).await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert!(result.is_err(), "不支持引导时不能取消原任务另开一轮");
        assert_eq!(c.active_turn_id.as_deref(), Some("turn-1"));
        assert_eq!(c.remote_queue.messages.len(), 1);
    }

    #[tokio::test]
    async fn audit_automatic_queue_runtime_failure_preserves_message() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        rt.client.close().await;
        ag.runtimes.lock().await.clear();
        ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
            .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
        ag.drain_queues().await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(c.remote_queue.messages.len(), 1, "运行时启动失败不能吞掉待发消息");
        assert!(c.remote_queue.paused);
    }

    #[tokio::test]
    async fn audit_idle_queue_only_does_not_enqueue() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let result = ag.command("send", &json!({
            "threadId":"antigravity-audit","prompt":"direct","queueOnly":true
        }), &auth).await;
        rt.client.close().await;
        assert_ne!(result.unwrap()["queued"], true, "空闲会话不因旧 queueOnly 入队");
        assert!(ag.conversation("antigravity-audit").await.unwrap().remote_queue.messages.is_empty());
    }

    #[tokio::test]
    async fn audit_history_keeps_per_turn_plan_without_session_plan() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        ag.saved
            .lock()
            .await
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .turns = vec![
            json!({"id":"turn-1","status":"completed","items":[],"plan":[{"step":"old","status":"completed"}]}),
            json!({"id":"turn-2","status":"completed","items":[]}),
            json!({"id":"turn-3","status":"completed","items":[],"plan":[]}),
        ].into();
        let history = ag
            .history_authorized(&json!({"threadId":"antigravity-audit"}), None)
            .await
            .unwrap();
        rt.client.close().await;
        assert!(
            history.get("sessionPlan").is_none(),
            "Antigravity 按轮次展示 update_steps，不应下发会话级 sessionPlan"
        );
        let data = history["data"].as_array().unwrap();
        assert_eq!(data.len(), 3);
        assert_eq!(data[0]["id"], "turn-3");
        assert_eq!(data[0]["plan"], json!([]));
        assert_eq!(data[1]["id"], "turn-2");
        assert!(data[1].get("plan").is_none(), "未更新计划的后续轮次不得继承前序轮次清单");
        assert_eq!(data[2]["id"], "turn-1");
        assert_eq!(data[2]["plan"], json!([{"step":"old","status":"completed"}]));
    }

    #[test]
    fn audit_zero_cache_is_known_but_missing_cache_is_unknown() {
        let base = json!({"id":"t","_acpUsage":{"inputTokens":100,"outputTokens":10,"cachedReadTokens":0}});
        let metrics = projection::compute_session_metrics(&[base.clone()], &Value::Null, "", 1);
        assert_eq!(metrics["cacheHitRate"], 0.0);
        let mut missing = base;
        missing["_acpUsage"].as_object_mut().unwrap().remove("cachedReadTokens");
        let metrics = projection::compute_session_metrics(&[missing], &Value::Null, "", 1);
        assert!(metrics["cacheHitRate"].is_null());
    }

    #[test]
    fn audit_invalid_reorder_does_not_change_queue() {
        let mut q = AntigravityQueue::default();
        for id in ["c", "a", "b"] {
            q.enqueue(json!({"clientUserMessageId":id,"prompt":id}), 1);
        }
        assert!(q.reorder(&["a".into(), "a".into(), "b".into()]).is_err());
        assert_eq!(q.messages.iter().map(|m|m.id.as_str()).collect::<Vec<_>>(), ["c","a","b"]);
    }

    #[test]
    fn audit_question_accepts_shared_frontend_response_shape() {
        let mapped = projection::map_permission_request("thread", "request", &json!({
            "toolCall":{"toolCallId":"interaction_1","title":"选择"},
            "options":[{"optionId":"one","kind":"allow_once","name":"第一项"}]
        }));
        let response = projection::build_permission_response(&mapped, "answer", &json!({
            "response":{"answers":{"interaction_1":{"answers":["one"]}}}
        }));
        assert_eq!(response["outcome"]["optionId"], "one");
        assert_eq!(mapped.elves_request["params"]["questions"][0]["optionsOnly"], true);
    }

    #[tokio::test]
    async fn audit_rejected_send_does_not_insert_user_message() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_REJECT, false, true).await;
        let result = ag.dispatch_turn("antigravity-audit", &rt, &json!({
            "prompt":"direct","clientUserMessageId":"direct-1"
        })).await;
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() { tokio::task::yield_now().await; }
        }).await.unwrap();
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert!(result.is_err());
        assert!(c.turns.iter().all(|t| t["items"].as_array().unwrap().is_empty()));
        assert!(c.turns.iter().all(|t| c.displayed_turn(t).get("_pendingUserItem").is_none()));
        let restored = Antigravity::new(_dir.path()).unwrap();
        let state = restored.queue_send_state(&json!({"threadId":"antigravity-audit",
            "clientUserMessageId":"direct-1"})).await.unwrap();
        assert_eq!(state["deliveryState"], "failed", "迟到或重连后的明确拒绝也要结束核对");
        assert_eq!(state["confirmed"], false);
        assert_eq!(state["message"], "rejected for regression");
    }

    #[tokio::test]
    async fn audit_send_confirms_on_native_activity_before_completion() {
        let script = r#"if(q.method==="session/prompt"){
            console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                sessionUpdate:"agent_message_chunk",content:{type:"text",text:"native"}}}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
        let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
        let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
            ag.dispatch_turn("antigravity-audit", &rt, &json!({"prompt":"direct","clientUserMessageId":"direct-1"}))).await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert!(result.unwrap().is_ok());
        assert!(c.active());
        assert_eq!(c.turns[0]["items"][0]["clientId"], "direct-1");
    }

    // 用户要求（AGY-009）：同一条原生回复不得因轮次先收尾而被拆成两条助手消息，否则 Markdown 链接会被切成两段。
    // 复现方式：占住 saved 锁让通知泵停在第一帧，模拟会话很大时通知处理慢于结束回执；
    // 修复前结束回执会先拿到锁并收尾，第二帧随后落成新的 agentMessage。
    #[tokio::test]
    async fn audit_reply_tail_chunks_are_processed_before_turn_finishes() {
        let script = r#"if(q.method==="session/prompt"){
            for(const text of ["前半段 [构建信息](file:///E:/dist/Elves-1.0.0-windows","-x64-build-info.json)"])
                console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                    sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}}));
            console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
        let (_dir, ag, _auth, rt) = audit_fixture(script, true, false).await;
        let held = ag.saved.lock().await;
        let service = ag.clone();
        let runtime = rt.clone();
        let finished = tokio::spawn(async move {
            let result = runtime.client
                .session_prompt("audit", vec![json!({"type":"text","text":"go"})]).await;
            service.finish_turn("antigravity-audit", "turn-1", result).await;
        });
        // 给模拟进程足够时间写出两帧通知和回执；此时通知泵被 saved 锁挡在第一帧。
        tokio::time::sleep(Duration::from_millis(600)).await;
        drop(held);
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, finished).await.unwrap().unwrap();
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        let messages: Vec<&Value> = c.turns[0]["items"].as_array().unwrap().iter()
            .filter(|item| item["type"] == "agentMessage").collect();
        assert_eq!(messages.len(), 1, "回执前到达的通知必须先于轮次收尾处理，不能另起第二条消息");
        assert_eq!(messages[0]["text"],
            "前半段 [构建信息](file:///E:/dist/Elves-1.0.0-windows-x64-build-info.json)");
        assert_eq!(c.turns[0]["status"], "completed");
        assert!(!c.passive_wakeup.is_active(), "尾帧不应被当成被动唤醒而让会话重新显示执行中");
    }

    // 通知泵已退出（例如连接已被新连接替换）时，屏障必须立即放行，不能让发送任务白等 5 秒上限。
    #[tokio::test]
    async fn audit_prompt_barrier_is_released_when_update_pump_exits() {
        let script = r#"console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));"#;
        let (_dir, ag, _auth, rt) = audit_fixture(script, true, false).await;
        // 摘掉当前连接登记：泵读到屏障帧时发现自己已不是当前连接并退出，由守卫放行等待方。
        ag.runtimes.lock().await.remove("antigravity-audit");
        let started = Instant::now();
        let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
            rt.client.session_prompt("audit", vec![json!({"type":"text","text":"go"})])).await;
        rt.client.close().await;
        assert!(result.unwrap().is_ok());
        // 阈值必须明显小于屏障上限：守卫放行被删掉时，等待会停在上限处，3 秒这类大于上限的阈值抓不到。
        let limit = order_barrier::ORDER_BARRIER_TIMEOUT.saturating_sub(Duration::from_millis(500));
        assert!(started.elapsed() < limit, "泵退出后不应等到屏障超时，实际 {:?}", started.elapsed());
    }

    // 通知泵被长时间卡住（例如落盘极慢）时，屏障等待到上限就放行并按原行为收尾，不能把整轮结束永久挡住；
    // 泵恢复后积压的通知仍会被处理，不丢帧、不报错。
    #[tokio::test]
    async fn audit_prompt_barrier_times_out_when_update_pump_is_stalled() {
        let script = r#"if(q.method==="session/prompt"){
            console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                sessionUpdate:"agent_message_chunk",content:{type:"text",text:"尾帧"}}}}));
            console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
        let (_dir, ag, _auth, rt) = audit_fixture(script, true, false).await;
        let held = ag.saved.lock().await;
        let started = Instant::now();
        // 外层 8 秒只是防止修复失效时测试挂死；正常应在约 2 秒屏障上限处放行。
        let result = tokio::time::timeout(Duration::from_secs(8),
            rt.client.session_prompt("audit", vec![json!({"type":"text","text":"go"})])).await;
        let waited = started.elapsed();
        assert!(result.expect("屏障必须有上限").is_ok());
        assert!(waited >= Duration::from_millis(1800), "泵被卡住时应先等屏障上限，实际 {waited:?}");
        assert!(waited < Duration::from_secs(6), "放行不应远超屏障上限，实际 {waited:?}");
        drop(held);
        // 泵恢复后积压的尾帧照常处理。
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let c = ag.conversation("antigravity-audit").await.unwrap();
                if c.turns[0]["items"].as_array().is_some_and(|items| items.iter()
                    .any(|item| item["type"] == "agentMessage" && item["text"] == "尾帧")) { break; }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.unwrap();
        rt.client.close().await;
    }

    // 同一连接上同时有两个 `session/prompt`（引导场景）时，每个回执各自等自己之前的通知，互不串扰。
    #[tokio::test]
    async fn audit_concurrent_prompts_each_wait_for_their_own_preceding_updates() {
        let script = r#"if(q.method==="session/prompt"){
            (globalThis.pending??=[]).push(q.id);
            if(globalThis.pending.length===2){
                const [first,second]=globalThis.pending;
                const chunk=text=>console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                    sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}}));
                chunk("甲");
                console.log(JSON.stringify({id:first,result:{stopReason:"end_turn"}}));
                chunk("乙");
                console.log(JSON.stringify({id:second,result:{stopReason:"end_turn"}}));
            }
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
        let (_dir, ag, _auth, rt) = audit_fixture(script, true, true).await;
        let prompt = |client: Arc<AcpClient>| tokio::spawn(async move {
            client.session_prompt("audit", vec![json!({"type":"text","text":"go"})]).await
        });
        let first = prompt(rt.client.clone());
        tokio::time::sleep(Duration::from_millis(100)).await;
        let second = prompt(rt.client.clone());
        // 第二个回执的屏障排在第一个之后，只在两个都返回后断言会掩盖“第一个根本没等”；
        // 所以第一个回执一返回就核对它之前的通知（“甲”）已经处理。
        let first = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, first).await.unwrap();
        assert!(first.unwrap().is_ok());
        let at_first_return: String = ag.conversation("antigravity-audit").await.unwrap().turns[0]["items"]
            .as_array().unwrap().iter()
            .filter(|item| item["type"] == "agentMessage")
            .map(|item| item["text"].as_str().unwrap_or("")).collect();
        assert!(at_first_return.starts_with('甲'), "第一个回执返回时，它之前的通知必须已处理，实际 {at_first_return:?}");
        let second = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, second).await.unwrap();
        assert!(second.unwrap().is_ok());
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        let text: String = c.turns[0]["items"].as_array().unwrap().iter()
            .filter(|item| item["type"] == "agentMessage")
            .map(|item| item["text"].as_str().unwrap_or("")).collect();
        assert_eq!(text, "甲乙", "两个回执返回时，各自之前的通知都已处理");
    }

    // 用户要求（AGY-009 / 同源问题）：审批卡不能早于它所属的工具调用卡出现。
    // 通知泵被占住的这段时间里请求已经到达；请求必须等通知泵处理完排在它之前的 tool_call 更新后才登记，
    // 所以一旦审批请求出现，对应的工具卡一定已经在轮次里。
    #[tokio::test]
    async fn audit_permission_request_is_registered_after_its_tool_call_item() {
        let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, false).await;
        let held = ag.saved.lock().await;
        emit_elicitation(&rt, vec![
            json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"audit","update":{
                "sessionUpdate":"tool_call","toolCallId":"t1","kind":"execute","title":"运行命令","status":"pending"}}}),
            json!({"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{
                "sessionId":"audit","toolCall":{"toolCallId":"t1","title":"运行命令"},
                "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]}}),
        ]).await;
        // 给读取任务足够时间把两帧交付到各自队列，此时通知泵仍被 saved 锁挡着。
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(ag.requests.lock().await.get("antigravity-audit").is_none_or(|map| map.is_empty()),
            "通知泵尚未处理 tool_call 时，审批请求不能先登记");
        drop(held);
        wait_elicitations(&ag, 1).await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        let has_tool = c.turns[0]["items"].as_array().unwrap().iter().any(|item| item["id"] == "agy-tool-t1");
        rt.client.close().await;
        assert!(has_tool, "审批请求登记时，所属工具卡必须已经存在");
    }

    #[tokio::test]
    async fn audit_send_confirms_new_native_input_without_waiting_for_output() {
        // 隔离 CLI 只向本次临时转录追加用户输入，不发任何思考、工具或 prompt 成功回包。
        let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){globalThis.promptId=q.id;
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,content:'<USER_REQUEST>\n'+q.params.prompt[0].text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA></ADDITIONAL_METADATA>'})+'\n');}
            if(q.method==='fixture/reject'){console.log(JSON.stringify({id:globalThis.promptId,error:{code:-32603,message:'fixture native failure'}}));
                console.log(JSON.stringify({id:q.id,result:{}}));}"#;
        let (dir, ag, _auth, rt) = audit_fixture(script, false, false).await;
        let path = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
        rt.client.request_with_timeout("fixture/path", json!({"path":path}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        let payload = json!({"threadId":"antigravity-audit","clientUserMessageId":"client-native","prompt":"精确核对\n第二行"});
        let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.dispatch_turn("antigravity-audit", &rt, &payload))
            .await.expect("原生输入已落盘，无需等首条输出").unwrap();
        let state = ag.queue_send_state(&payload).await.unwrap();
        assert_eq!(state["deliveryState"], "accepted");
        assert_eq!(state["confirmed"], true);
        assert_eq!(state["turnId"], result["turnId"]);
        assert_eq!(state["messageId"], result["item"]["id"]);
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(c.active());
        assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
        assert!(c.turns[0]["firstTokenAtMs"].is_null(), "原生输入不能算作首 Token");
        rt.client.request_with_timeout("fixture/reject", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() { tokio::task::yield_now().await; }
        }).await.unwrap();
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(c.turns[0]["error"]["nativeMessage"], "fixture native failure");
        assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
        rt.client.close().await;
    }

    #[tokio::test]
    async fn audit_send_confirms_text_with_images_via_native_transcript_without_waiting_for_output() {
        let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){globalThis.promptId=q.id;
                const text=q.params.prompt.find(b=>b.type==='text').text;
                const images=q.params.prompt.filter(b=>b.type==='image');
                const media=images.map((_,i)=>({mime_type:i===0?'image/png':'image/jpeg',
                    uri:`C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/uploaded_media_${i}.jpg`}));
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,
                    content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded '+images.length+' image(s):\n</ADDITIONAL_METADATA>',
                    media})+'\n');}"#;
        let (dir, ag, _auth, base_rt) = audit_fixture(script, false, false).await;
        let rt = Arc::new(ActiveRuntime {
            client: base_rt.client.clone(),
            native_session_id: base_rt.native_session_id.clone(),
            receipt_source: base_rt.receipt_source.clone(),
            initialize_result: Value::Null,
            supports_image: true,
            supports_steering: false,
            dangerously_skip_permissions: false,
        });
        ag.runtimes.lock().await.insert("antigravity-audit".into(), rt.clone());
        let path = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
        rt.client.request_with_timeout("fixture/path", json!({"path":path}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        let payload = json!({
            "threadId": "antigravity-audit",
            "clientUserMessageId": "client-img-2",
            "prompt": "优化 / 菜单",
            "images": [
                {"dataUrl": "data:image/png;base64,iVBORw0KGgo="},
                {"dataUrl": "data:image/png;base64,iVBORw0KGgo="}
            ]
        });
        let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.dispatch_turn("antigravity-audit", &rt, &payload))
            .await.expect("带图片原生输入落盘后应直接确认送达，不等待首段输出").unwrap();
        let state = ag.queue_send_state(&payload).await.unwrap();
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert_eq!(state["deliveryState"], "accepted");
        assert_eq!(state["confirmed"], true);
        assert_eq!(state["turnId"], result["turnId"]);
        assert!(c.active());
        assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
        assert_eq!(c.turns[0]["items"][0]["content"].as_array().unwrap().len(), 3);
        assert!(c.turns[0]["firstTokenAtMs"].is_null());
    }

    #[tokio::test]
    async fn audit_send_confirms_repeated_text_after_completed_turn_without_waiting_for_output() {
        let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,
                    content:'<USER_REQUEST>\n'+q.params.prompt[0].text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA></ADDITIONAL_METADATA>'})+'\n');}"#;
        let (dir, ag, _auth, rt) = audit_fixture(script, false, false).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.turns.push(json!({
                "id": "turn-prev",
                "status": "completed",
                "_pendingPrompts": 0,
                "items": [{"id": "prev-u", "type": "userMessage", "content": [{"type": "text", "text": "提交相关代码"}]}]
            }));
        }
        let path = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
        rt.client.request_with_timeout("fixture/path", json!({"path":path}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        let payload = json!({"threadId":"antigravity-audit","clientUserMessageId":"repeat-2","prompt":"提交相关代码"});
        let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.dispatch_turn("antigravity-audit", &rt, &payload))
            .await.expect("已完成历史后的同文指令仍可通过基线后新增转录快速确认").unwrap();
        let state = ag.queue_send_state(&payload).await.unwrap();
        rt.client.close().await;
        assert_eq!(state["deliveryState"], "accepted");
        assert_eq!(state["confirmed"], true);
        assert_eq!(state["turnId"], result["turnId"]);
    }

    #[tokio::test]
    async fn audit_slow_send_without_transcript_releases_locks_for_stop_and_shutdown() {
        let spawn_hold = |cancel_replies: bool| async move {
            let (dir, auth) = crate::tests::service_dispatch_fixture().await;
            let ag = Antigravity::new(dir.path()).unwrap();
            let mut command = crate::process::hidden_tokio_command("node");
            let on_cancel = if cancel_replies {
                "if(q.method==='session/cancel'&&globalThis.promptId!==undefined){console.log(JSON.stringify({id:globalThis.promptId,result:{stopReason:'cancelled'}}));return;}"
            } else { "" };
            command
                .args(["-e", &format!(
                    "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);{on_cancel}if(q.id===undefined)return;if(q.method==='session/prompt'){{globalThis.promptId=q.id;return;}}console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));}});"
                )])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true);
            let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
            client.request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10))).await.unwrap();
            let rt = Arc::new(ActiveRuntime {
                client, native_session_id: "audit".into(), receipt_source: None,
                initialize_result: Value::Null, supports_image: false,
                supports_steering: false, dangerously_skip_permissions: false,
            });
            let c: Conversation = serde_json::from_value(json!({
                "id":"antigravity-audit", "nativeId":"audit", "projectId":null,
                "cwd":dir.path(), "linuxCwd":"",
                "config":{"executable":dir.path().join("missing-agy.exe")},
                "title":"隔离协议验证", "model":"test-model", "effort":"high",
                "permissionMode":"default", "createdAt":1, "updatedAt":1,
                "pinned":false, "unread":false, "deleted":false, "historyLoaded":true,
                "activeTurnId":null, "turns":[]
            })).unwrap();
            ag.saved.lock().await.conversations.insert(c.id.clone(), c);
            {
                let mut saved = ag.saved.lock().await;
                ag.persist_locked(&mut saved, Some("antigravity-audit")).await.unwrap();
            }
            ag.runtimes.lock().await.insert("antigravity-audit".into(), rt.clone());
            ag.spawn_runtime_pumps("antigravity-audit".into(), rt.clone(), channels);
            (dir, ag, auth, rt)
        };

        // 1) 无快速转录且首包未到达时：不阻塞停止，停止取消原 prompt 后可干净结案。
        let (_dir1, ag1, auth1, rt1) = spawn_hold(true).await;
        let send_ag = ag1.clone();
        let send_auth = auth1.clone();
        let send = tokio::spawn(async move {
            send_ag.command("send", &json!({
                "threadId": "antigravity-audit", "clientUserMessageId": "slow-1", "prompt": "/slow"
            }), &send_auth).await
        });
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while !ag1.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        let stop = tokio::time::timeout(
            AUDIT_ACTION_TIMEOUT,
            ag1.command("stop", &json!({"threadId": "antigravity-audit"}), &auth1),
        ).await.expect("等待确认不得持有会话锁阻塞停止").unwrap();
        assert_eq!(stop["stopRequested"], true);
        let send_res = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send)
            .await.expect("取消后原发送应结束等待").unwrap();
        assert!(send_res.is_ok(), "原生取消成功返回不应标为送达未知");
        rt1.client.close().await;

        // 2) 服务释放期间：不阻塞 lifecycle_gate，连接真正断开后原发送按 outcome_unknown=true 结案。
        let (_dir2, ag2, auth2, _rt2) = spawn_hold(false).await;
        let send_ag2 = ag2.clone();
        let send_auth2 = auth2.clone();
        let send2 = tokio::spawn(async move {
            send_ag2.command("send", &json!({
                "threadId": "antigravity-audit", "clientUserMessageId": "slow-2", "prompt": "/slow"
            }), &send_auth2).await
        });
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while !ag2.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag2.release())
            .await.expect("等待确认不得持有生命周期锁阻塞服务释放");
        let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send2)
            .await.expect("连接关闭后等待方应立即唤醒").unwrap().unwrap_err();
        assert!(
            failure.downcast_ref::<ApiError>().is_some_and(|e| e.outcome_unknown),
            "ACP 连接真正断开时必须保留 outcome_unknown=true 防止重复发送"
        );
    }

    #[tokio::test]
    async fn audit_send_state_does_not_confirm_placeholders_or_uncertain_queue() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
        let id = "antigravity-audit";
        let query = |client| json!({"threadId":id,"clientUserMessageId":client});
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(id).unwrap();
            c.turns[0]["_pendingUserItem"] = json!({"type":"userMessage","clientId":"unwritten"});
            c.turns[0]["items"] = json!([{"type":"reasoning","clientId":"tool"},
                {"type":"userMessage","clientId":"placeholder","remotePendingInput":true}]);
            for key in ["waiting", "inflight", "uncertain"] { c.remote_queue.enqueue(query(key), now_ms()); }
            c.remote_queue.mark_sending("inflight").unwrap();
            c.remote_queue.delivery_failed("uncertain", true, "unknown");
        }
        for key in ["turn-1","unwritten","tool","placeholder","inflight","uncertain"] {
            let r = ag.queue_send_state(&query(key)).await.unwrap();
            assert_eq!(r["deliveryState"], "unknown", "{key}");
            assert_eq!(r["confirmed"], false, "{key}");
        }
        let queued = ag.queue_send_state(&query("waiting")).await.unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(queued["confirmed"], true);
        assert!(queued["queuedMessages"].is_array());
        rt.client.close().await;
    }

    #[tokio::test]
    async fn audit_steering_disconnect_is_unknown_and_not_retryable() {
        let (_dir, ag, auth, rt) = audit_fixture("process.exit(0);", true, true).await;
        ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
            .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
        let result = ag.command("steerQueued", &json!({
            "threadId":"antigravity-audit","messageId":"queued-1"
        }), &auth).await;
        rt.client.close().await;
        assert!(result.unwrap_err().downcast_ref::<ApiError>().unwrap().outcome_unknown);
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(c.remote_queue.messages[0].state, "unknown");
        assert!(c.remote_queue.ready_by_id("queued-1").is_err());
        assert!(c.remote_queue.next_ready().is_none());
    }

    #[tokio::test]
    async fn audit_pending_steering_does_not_block_stop_or_finish_original_early() {
        let (_dir, ag, auth, rt) = audit_fixture("if(q.method!=='session/prompt')console.log(JSON.stringify({id:q.id,result:{}}));", true, true).await;
        ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
            .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
        let service = ag.clone();
        let steering_auth = auth.clone();
        let send = tokio::spawn(async move {
            service.command("steerQueued", &json!({"threadId":"antigravity-audit","messageId":"queued-1"}), &steering_auth).await
        });
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                if ag.conversation("antigravity-audit").await.unwrap().remote_queue.messages[0].state == "sending" { break }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.unwrap();
        ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"end_turn"}))).await;
        let active_before_stop = ag.conversation("antigravity-audit").await.unwrap().active();
        let stop = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
            ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth)).await;
        let released = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.release()).await;
        rt.client.close().await;
        let _ = send.await;
        assert!(active_before_stop, "原 prompt 返回时引导尚未结束，不能显示空闲");
        assert!(stop.unwrap().is_ok(), "等待引导回执不应占用停止所需会话锁");
        assert!(released.is_ok(), "等待引导回执不应阻塞服务释放");
    }

    #[tokio::test]
    async fn audit_stop_disconnected_or_missing_runtime_preserves_native_state() {
        for remove_runtime in [false, true] {
            let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
            {
                let mut saved = ag.saved.lock().await;
                let c = saved.conversations.get_mut("antigravity-audit").unwrap();
                c.remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
                c.goal = json!({"status":"active","objective":"continue"});
            }
            rt.client.close().await;
            if remove_runtime {
                ag.runtimes.lock().await.remove("antigravity-audit");
            }
            let result = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await;
            assert!(result.unwrap_err().to_string().contains("无法确认任务已停止"));
            let c = ag.conversation("antigravity-audit").await.unwrap();
            assert!(c.active());
            assert!(!c.stop_requested());
            assert_eq!(c.turns[0]["status"], "inProgress");
            assert!(c.remote_queue.paused);
            assert_eq!(c.remote_queue.messages.len(), 1);
            assert!(!c.remote_queue.messages[0].reason.contains("已停止"));
            assert_eq!(c.goal["status"], "active", "执行中停止失败不应提前将单轮目标改写为 paused");
            ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"end_turn"}))).await;
            let ended = ag.conversation("antigravity-audit").await.unwrap();
            assert_eq!(ended.turns[0]["status"], "completed");
            assert!(ended.goal.is_null(), "本轮结束后自动清空单轮运行态目标");
        }
    }

    #[tokio::test]
    async fn audit_stop_closed_writer_returns_failure_without_marking_cancelled() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let unavailable = Arc::new(ActiveRuntime {
            client: AcpClient::test_closed_writer(),
            native_session_id: rt.native_session_id.clone(),
            receipt_source: None,
            initialize_result: Value::Null,
            supports_image: false,
            supports_steering: true,
            dangerously_skip_permissions: false,
        });
        ag.runtimes.lock().await.insert("antigravity-audit".into(), unavailable);
        rt.client.close().await;
        let failure = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap_err();
        let api = failure.downcast_ref::<ApiError>().unwrap();
        assert_eq!(api.code, 503);
        assert!(api.message.contains("停止请求发送失败"));
        assert!(!api.outcome_unknown, "写入队列未接收取消请求时仍可明确返回发送失败");
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(c.active());
        assert!(!c.stop_requested());
        assert!(c.turns[0]["completedAt"].is_null());
    }

    #[tokio::test]
    async fn audit_stop_acceptance_waits_for_native_terminal_result() {
        for (stop_reason, expected_status) in [("cancelled", "interrupted"), ("end_turn", "completed")] {
            let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
            let response = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
            assert_eq!(response["stopRequested"], true);
            assert_ne!(response["stopped"], true);
            let c = ag.conversation("antigravity-audit").await.unwrap();
            assert!(c.active());
            assert!(c.stop_requested());
            assert_eq!(c.turns[0]["status"], "inProgress");
            ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":stop_reason}))).await;
            let c = ag.conversation("antigravity-audit").await.unwrap();
            rt.client.close().await;
            assert!(!c.active());
            assert_eq!(c.turns[0]["status"], expected_status);
        }
    }

    #[tokio::test]
    async fn audit_stop_cancels_pending_and_late_permissions_without_touching_next_turn() {
        let script = r#"
            if(!q.method){(globalThis.replies??=[]).push(q);return;}
            console.log(JSON.stringify({id:q.id,result:q.method==="fixture/replies"?(globalThis.replies??[]):{}}));
        "#;
        let (_dir, ag, auth, rt) = audit_fixture(script, true, true).await;
        let permission = |id: &str| AcpIncomingRequest {
            id: json!(id), method: "session/request_permission".into(),
            params: json!({"toolCall":{"toolCallId":id,"title":"执行命令"},
                "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]}),
        };
        ag.handle_incoming_request("antigravity-audit", &rt, permission("before-stop")).await;
        ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
        ag.handle_incoming_request("antigravity-audit", &rt, permission("after-stop")).await;
        assert!(ag.requests.lock().await["antigravity-audit"].is_empty());
        assert!(ag.conversation("antigravity-audit").await.unwrap().active());
        let replies = rt.client.request_with_timeout(
            "fixture/replies", json!({}), Some(AUDIT_ACTION_TIMEOUT),
        ).await.unwrap();
        assert_eq!(replies.as_array().unwrap().len(), 2);
        assert_eq!(replies[0]["id"], "before-stop");
        assert_eq!(replies[1]["id"], "after-stop");
        assert!(replies.as_array().unwrap().iter().all(|reply|
            reply["result"]["outcome"]["outcome"] == "cancelled"));
        ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"cancelled"}))).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.turns.push(json!({"id":"turn-2","status":"inProgress","items":[]}));
            c.active_turn_id = Some("turn-2".into());
        }
        ag.handle_incoming_request("antigravity-audit", &rt, permission("next-turn")).await;
        assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
        rt.client.close().await;
    }

    #[tokio::test]
    async fn audit_stop_failed_permission_reply_keeps_pending_request() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        ag.handle_incoming_request("antigravity-audit", &rt, AcpIncomingRequest {
            id:json!("pending"), method:"session/request_permission".into(),
            params:json!({"toolCall":{"toolCallId":"pending","title":"确认"},
                "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]}),
        }).await;
        let unavailable = Arc::new(ActiveRuntime {
            client: AcpClient::test_closed_writer(),
            native_session_id: "audit".into(),
            receipt_source: None,
            initialize_result: Value::Null,
            supports_image: false,
            supports_steering: true,
            dangerously_skip_permissions: false,
        });
        // 写入失败必须属于原问题的连接；不能借另一个 runtime 取消它。
        for pending in ag.requests.lock().await.get_mut("antigravity-audit").unwrap().values_mut() {
            pending.runtime = unavailable.clone();
        }
        let lock = ag.lock("antigravity-audit").await;
        let _guard = lock.lock().await;
        let failure = ag.cancel_pending_permissions("antigravity-audit", &unavailable).await.unwrap_err();
        assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
        assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
        assert!(ag.conversation("antigravity-audit").await.unwrap().active());
        rt.client.close().await;
    }

    #[tokio::test]
    async fn audit_stop_idle_session_only_pauses_future_dispatch() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
            c.goal = json!({"status":"active","objective":"continue"});
        }
        ag.runtimes.lock().await.remove("antigravity-audit");
        rt.client.close().await;
        let response = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
        assert_eq!(response["stopped"], true);
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(c.remote_queue.paused);
        assert!(c.goal.is_null(), "空闲会话停止时应清理残留单轮目标，不伪造 paused");
        assert!(c.turns.is_empty());
    }

    #[tokio::test]
    async fn audit_failed_answer_keeps_request() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let params = json!({"toolCall":{"toolCallId":"interaction_1","title":"选择"},
            "options":[{"optionId":"one","kind":"allow_once","name":"第一项"}]});
        ag.handle_incoming_request("antigravity-audit", &rt, AcpIncomingRequest {
            id:json!("rpc-1"), method:"session/request_permission".into(), params
        }).await;
        let request_id = ag.requests.lock().await["antigravity-audit"].keys().next().unwrap().clone();
        let invalid = ag.command("answer", &json!({"threadId":"antigravity-audit",
            "requestId":request_id,"response":{"answers":{"interaction_1":{"answers":["not-an-option"]}}}}), &auth).await;
        let retained = ag.requests.lock().await["antigravity-audit"].contains_key(&request_id);
        rt.client.close().await;
        assert!(invalid.is_err());
        assert!(retained);
    }

    #[tokio::test]
    async fn antigravity_native_goal_plan_a_passthrough_lifecycle_and_guardrails() {
        let script = r#"
            if(q.method==="session/prompt"){
                (globalThis.prompts??=[]).push(q.params.prompt);
                if(globalThis.holdPrompt){
                    globalThis.heldId=q.id;
                    return;
                }
                console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
                return;
            }
            if(q.method==="fixture/release"&&globalThis.heldId){
                console.log(JSON.stringify({id:globalThis.heldId,result:{stopReason:"end_turn"}}));
                globalThis.heldId=null;
                console.log(JSON.stringify({id:q.id,result:{ok:true}}));
                return;
            }
            if(q.method==="fixture/hold"){
                globalThis.holdPrompt=!!q.params.hold;
                console.log(JSON.stringify({id:q.id,result:{ok:true}}));
                return;
            }
            console.log(JSON.stringify({id:q.id,result:{prompts:globalThis.prompts??[]}}));
        "#;
        let (dir, ag, auth, rt) = audit_fixture(script, false, true).await;

        // 1. 能力探测：ACP 未宣告原生 /goal 时关闭能力并拒绝 setGoal。
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                { "name": "compact", "description": "Compact the conversation now." }
            ]
        })).await;
        let initial_view = ag.conversation("antigravity-audit").await.unwrap().view(false, "audit", None, None);
        assert_eq!(initial_view["capabilities"]["goalComposer"], false);
        assert_eq!(initial_view["capabilities"]["goalPause"], false);
        assert_eq!(initial_view["capabilities"]["goalResume"], false);
        assert_eq!(initial_view["capabilities"]["goalClear"], false);
        assert_eq!(initial_view["capabilities"]["goalEdit"], false);
        let rejected = ag.command("setGoal", &json!({
            "threadId": "antigravity-audit",
            "goalMode": true,
            "prompt": "修好所有单测",
        }), &auth).await.unwrap_err();
        assert_eq!(rejected.downcast_ref::<ApiError>().unwrap().code, 409);

        // 2. 重名冲突校验：存在 2 条同名 goal 时不启用原生 goal；唯一原生 goal 才启用。
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                { "name": "goal", "description": "Run until the specified goal is completely finished." },
                { "name": "goal", "description": "User custom goal skill" }
            ]
        })).await;
        assert_eq!(
            ag.conversation("antigravity-audit").await.unwrap().view(false, "audit", None, None)["capabilities"]["goalComposer"],
            false,
            "存在同名自定义 goal 命令时应关闭原生目标以避免冲突"
        );
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                { "name": "goal", "description": "Run until the specified goal is completely finished." },
                { "name": "compact", "description": "Compact the conversation now." }
            ]
        })).await;
        let enabled_view = ag.conversation("antigravity-audit").await.unwrap().view(false, "audit", None, None);
        assert_eq!(enabled_view["capabilities"]["goalComposer"], true);
        assert_eq!(enabled_view["capabilities"]["goalPause"], false);
        assert_eq!(enabled_view["capabilities"]["goalResume"], false);
        assert_eq!(enabled_view["capabilities"]["goalClear"], false);
        assert_eq!(enabled_view["capabilities"]["goalEdit"], false);

        // 3. 非法 /goal 控制子命令防呆拦截（send / setGoal 均拦截，且不误伤 /goals）。
        for bad in ["/goal", "/goal clear", "/goal PAUSE", "/goal resume", "/goal edit"] {
            let err = ag.command("send", &json!({
                "threadId": "antigravity-audit",
                "prompt": bad,
            }), &auth).await.unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().unwrap().code, 400, "send 应拦截 {bad}");
        }
        for bad_arg in ["", "clear", "pause", "resume", "edit", "/goal clear"] {
            let err = ag.command("setGoal", &json!({
                "threadId": "antigravity-audit",
                "goalMode": true,
                "prompt": bad_arg,
            }), &auth).await.unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().unwrap().code, 400, "setGoal 应拦截 {bad_arg}");
        }
        // updateGoal 一律返回 409 拒绝。
        for op in ["edit", "pause", "resume", "delete"] {
            let err = ag.command("updateGoal", &json!({
                "threadId": "antigravity-audit",
                "objective": "修好所有单测",
                "expectedCreatedAt": 1,
                "expectedObjective": "修好所有单测",
                "expectedStatus": "active",
                "operation": op,
            }), &auth).await.unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().unwrap().code, 409, "updateGoal({op}) 应拒绝");
        }

        // 4. 合法 setGoal：原文透传 `/goal <objective>`，运行中挂单轮只读目标，本轮结束后自动清空且不自动续跑。
        rt.client.request_with_timeout("fixture/hold", json!({"hold":true}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        let ag_set = ag.clone();
        let auth_set = auth.clone();
        let set_task = tokio::spawn(async move {
            ag_set.command("setGoal", &json!({
                "threadId": "antigravity-audit",
                "goalMode": true,
                "prompt": "修好所有单测",
            }), &auth_set).await
        });
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while !ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        ag.confirm_active_turn_message("antigravity-audit", "first_event").await;
        let set_res = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, set_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(set_res["goal"]["objective"], "修好所有单测");
        assert_eq!(set_res["goal"]["status"], "active");
        assert_eq!(set_res["goal"]["source"], "antigravity");
        assert!(set_res["goal"].get("iterations").is_none(), "不得编造宿主 iterations");
        assert_eq!(set_res["goalSubmission"]["action"], "setGoal");
        assert_eq!(set_res["goalSubmission"]["goalSet"], "succeeded");

        let running = ag.conversation("antigravity-audit").await.unwrap();
        let running_view = running.view(false, "audit", None, None);
        assert_eq!(running_view["goal"]["objective"], "修好所有单测");
        assert_eq!(running_view["goal"]["status"], "active");

        rt.client.request_with_timeout("fixture/release", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        let ended = ag.conversation("antigravity-audit").await.unwrap();
        assert!(ended.goal.is_null(), "本轮结束后单轮目标必须自动清除");
        assert!(ended.view(false, "audit", None, None)["goal"].is_null());

        // 5. drain_queues 绝不自动续跑 goal；确认发给 ACP 的是原生 `/goal 修好所有单测` 而非 [GOAL_COMPLETE]。
        ag.drain_queues().await;
        let recorded = rt.client.request_with_timeout("fixture/prompts", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        let prompts = recorded["prompts"].as_array().unwrap();
        assert_eq!(prompts.len(), 1, "不得触发宿主多轮自动续跑");
        assert_eq!(prompts[0][0]["text"], "/goal 修好所有单测");

        // 6. 普通斜杠技能 `/goals` 不应被误拦。
        rt.client.request_with_timeout("fixture/hold", json!({"hold":false}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        let slash_ok = ag.command("send", &json!({
            "threadId": "antigravity-audit",
            "prompt": "/goals 列出目标清单",
        }), &auth).await;
        assert!(slash_ok.is_ok(), "/goals 自定义技能不应被 /goal 护栏误拦");
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();

        // 7. 服务重启恢复时清空历史残留 goal（不恢复为假 paused）。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.goal = json!({"status":"active","objective":"legacy"});
            ag.persist_locked(&mut saved, None).await.unwrap();
        }
        rt.client.close().await;
        let reopened = Antigravity::new(dir.path()).unwrap();
        assert!(reopened.conversation("antigravity-audit").await.unwrap().goal.is_null());
    }

    #[tokio::test]
    async fn antigravity_native_goal_edge_cases_race_cwd_isolation_and_attachments() {
        let script = r#"
            const prompts = (globalThis.prompts ??= []);
            if (q.method === "fixture/prompts") {
                console.log(JSON.stringify({ id: q.id, result: { prompts } }));
                return;
            }
            if (q.method === "session/prompt") {
                prompts.push(q.params?.prompt ?? []);
                // 立即返回 end_turn，复现“极快完成轮次”场景。
                console.log(JSON.stringify({ id: q.id, result: { stopReason: "end_turn" } }));
                return;
            }
            console.log(JSON.stringify({ id: q.id, result: {} }));
        "#;
        let (_dir, ag, auth, rt) = audit_fixture(script, false, true).await;

        // 1. 静态模型归一化不再硬编码 goal: true；has_native_goal_command 兼容前导 `/` 且识别重名冲突。
        assert_eq!(
            projection::normalize_models_from_setup(&json!({}))["nativeCapabilities"]["goal"],
            false
        );
        assert!(projection::has_native_goal_command(&[
            json!({ "name": "/goal", "description": "Native goal" }),
            json!({ "name": "/compact", "description": "Compact" }),
        ]));
        assert!(!projection::has_native_goal_command(&[
            json!({ "name": "/goal", "description": "Native goal" }),
            json!({ "name": "goal", "description": "Custom skill" }),
        ]));
        let normalized_cmds = projection::normalize_available_commands(&[
            json!({ "name": "/goal" }),
            json!({ "name": "/compact" }),
            json!({ "name": "/review", "description": "Code review" }),
        ]);
        assert_eq!(normalized_cmds.len(), 1);
        assert_eq!(normalized_cmds[0]["name"], "review");

        // 2. 按 (instance_id, cwd) 隔离命令缓存；空命令列表清旧缓存；未收到能力帧仅短退避不固化 300s。
        let cfg = ag.conversation("antigravity-audit").await.unwrap().config;
        let inst = cfg.instance_id();
        {
            let mut map = ag.command_catalogs.lock().await;
            map.insert(
                (inst.clone(), Antigravity::command_catalog_cwd_key(&cfg, r"E:\proj-a")),
                CachedCommands {
                    at: Instant::now(),
                    commands: vec![json!({"name": "lint"})],
                    supports_native_goal: Some(true),
                },
            );
            map.insert(
                (inst.clone(), Antigravity::command_catalog_cwd_key(&cfg, r"E:\proj-b")),
                CachedCommands {
                    at: Instant::now(),
                    commands: vec![],
                    supports_native_goal: Some(false),
                },
            );
        }
        assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-a").await, Some(true));
        assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-b").await, Some(false));
        assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-c").await, None);
        let timed_out_old = CachedCommands {
            at: Instant::now() - Duration::from_secs(20),
            commands: vec![],
            supports_native_goal: None,
        };
        assert!(!timed_out_old.is_fresh(), "超时未收到能力帧不得固化 300s 假阴性");
        let confirmed_old = CachedCommands {
            at: Instant::now() - Duration::from_secs(20),
            commands: vec![],
            supports_native_goal: Some(false),
        };
        assert!(confirmed_old.is_fresh(), "明确观测到的 false 在 CATALOG_TTL 内有效");

        // 实时 available_commands_update 触发能力变化通知，且空列表覆盖旧命令缓存。
        ag.published_events.lock().unwrap().clear();
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                { "name": "/goal", "description": "Native goal" },
                { "name": "deploy", "description": "Deploy" }
            ]
        })).await;
        {
            let events = ag.published_events.lock().unwrap();
            assert!(
                events.iter().any(|ev| ev["method"] == "thread/settings/updated"
                    && ev["params"]["nativeCapabilities"]["goal"] == true),
                "能力首次确认应通知前端刷新"
            );
        }
        let conv_cwd = ag.conversation("antigravity-audit").await.unwrap().cwd;
        let conv_key = (inst.clone(), Antigravity::command_catalog_cwd_key(&cfg, &conv_cwd));
        assert_eq!(ag.command_catalogs.lock().await.get(&conv_key).unwrap().commands.len(), 1);
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": []
        })).await;
        assert!(
            ag.command_catalogs.lock().await.get(&conv_key).unwrap().commands.is_empty(),
            "空命令列表必须清空旧缓存命令"
        );
        // 恢复支持原生 goal 供后续测试使用。
        ag.handle_session_update("antigravity-audit", &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{ "name": "goal", "description": "Native goal" }]
        })).await;

        // 3. 带图片/文件附件的非法 /goal 控制子命令不得穿透（send / setGoal / editQueued / deliver_queued）。
        let tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let send_img_err = ag.command("send", &json!({
            "threadId": "antigravity-audit",
            "prompt": "/goal clear",
            "images": [{ "dataUrl": tiny_png }]
        }), &auth).await.unwrap_err();
        assert_eq!(send_img_err.downcast_ref::<ApiError>().unwrap().code, 400);

        let set_img_err = ag.command("setGoal", &json!({
            "threadId": "antigravity-audit",
            "goalMode": true,
            "prompt": "/goal pause",
            "images": [{ "dataUrl": tiny_png }]
        }), &auth).await.unwrap_err();
        assert_eq!(set_img_err.downcast_ref::<ApiError>().unwrap().code, 400);

        let edit_q_err = ag.command("editQueued", &json!({
            "threadId": "antigravity-audit",
            "editId": "edit-1",
            "prompt": "/goal resume",
            "images": [{ "dataUrl": tiny_png }]
        }), &auth).await.unwrap_err();
        assert_eq!(edit_q_err.downcast_ref::<ApiError>().unwrap().code, 400);

        // 带图片发送合法 `/goal <objective>` 仍能正确识别为 Set。
        assert_eq!(
            parse_antigravity_goal_prompt(&json!({
                "prompt": "/goal 修好样式",
                "images": [{ "dataUrl": tiny_png }]
            })),
            Some(AgyGoalCommand::Set("修好样式".into()))
        );
        // 模拟遗留队列中存在 `/goal clear`：deliver_queued 无论空闲或引导均须拦截。
        let legacy_msg = {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.remote_queue.enqueue(json!({
                "prompt": "/goal clear",
                "images": [{ "dataUrl": tiny_png }]
            }), now_ms())
        };
        let lifecycle = ag.lifecycle_gate.read().await;
        let lock = ag.lock("antigravity-audit").await.lock_owned().await;
        let queued_err = ag
            .deliver_queued("antigravity-audit", legacy_msg, true, lock, lifecycle)
            .await
            .unwrap_err();
        assert_eq!(queued_err.downcast_ref::<ApiError>().unwrap().code, 400);

        // 4. 极快完成轮次竞态回归：thread/goal/updated 必须严格早于 thread/goal/cleared，且不会复活已结束的目标条。
        ag.published_events.lock().unwrap().clear();
        let set_res = ag.command("setGoal", &json!({
            "threadId": "antigravity-audit",
            "goalMode": true,
            "prompt": "快速完成目标",
        }), &auth).await.unwrap();
        assert_eq!(set_res["goalSubmission"]["goalSet"], "succeeded");
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        assert!(ag.conversation("antigravity-audit").await.unwrap().goal.is_null());
        {
            let events = ag.published_events.lock().unwrap();
            let updated_idx = events.iter().position(|e| e["method"] == "thread/goal/updated")
                .expect("应发布 thread/goal/updated");
            let cleared_idx = events.iter().position(|e| e["method"] == "thread/goal/cleared")
                .expect("应发布 thread/goal/cleared");
            assert!(
                updated_idx < cleared_idx,
                "thread/goal/updated ({updated_idx}) 必须严格早于 thread/goal/cleared ({cleared_idx})"
            );
            assert!(
                !events[cleared_idx + 1..].iter().any(|e| e["method"] == "thread/goal/updated"),
                "cleared 之后不得再补发 thread/goal/updated 复活目标条"
            );
        }

        // 5. 前导空白手打 `/goal` 派发给 ACP 时必须剥离前导空白，且定时消息/定时任务前置校验一致拦截非法控制子命令。
        let leading_ws_res = ag.command("send", &json!({
            "threadId": "antigravity-audit",
            "prompt": "   /goal 清理前导空格目标",
        }), &auth).await.unwrap();
        assert_eq!(leading_ws_res["confirmed"], true);
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        let recorded = rt.client.request_with_timeout("fixture/prompts", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
        let last_prompt = recorded["prompts"].as_array().unwrap().last().unwrap()[0]["text"].as_str().unwrap();
        assert_eq!(last_prompt, "/goal 清理前导空格目标");

        for bad in ["/goal", "  /goal clear", "/goal PAUSE", "/goal resume", "/goal edit"] {
            assert_eq!(validate_goal_control_prompt(bad).unwrap_err().code, 400);
            assert_eq!(
                validate_goal_control_payload(&json!({ "prompt": bad, "images": [{ "dataUrl": tiny_png }] })).unwrap_err().code,
                400
            );
        }
        assert!(validate_goal_control_prompt("/goal 修好测试").is_ok());
        assert!(validate_goal_control_prompt("/goals 列出清单").is_ok());
        rt.client.close().await;
    }

    #[tokio::test]
    async fn antigravity_admin_inspect_reload_and_rebind_native_id_safely() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let fake_gemini = tempfile::tempdir().unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());

        let write_transcript = |root: &Path, native_id: &str, lines: &[Value]| {
            let logs_dir = root
                .join("antigravity-cli")
                .join("brain")
                .join(native_id)
                .join(".system_generated")
                .join("logs");
            std::fs::create_dir_all(&logs_dir).unwrap();
            let content = lines
                .iter()
                .map(|v| serde_json::to_string(v).unwrap())
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            std::fs::write(logs_dir.join("transcript.jsonl"), content).unwrap();
        };

        // 为原 nativeId ("audit") 与目标完整轨迹 ("full-native-48e9") 分别构造本地转录文件。
        write_transcript(
            fake_gemini.path(),
            "audit",
            &[
                json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T10:00:00Z","content":"旧分支消息"}),
                json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T10:00:02Z","content":"旧回复"}),
            ],
        );
        write_transcript(
            fake_gemini.path(),
            "full-native-48e9",
            &[
                json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T09:00:00Z","content":"完整第一轮"}),
                json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:00:02Z","content":"完整第一回复"}),
                json!({"step_index":2,"type":"USER_INPUT","created_at":"2026-12-01T09:05:00Z","content":"完整第二轮"}),
                json!({"step_index":3,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:05:02Z","content":"完整第二回复"}),
            ],
        );
        // 写入另一条会话占用 "occupied-native"，验证重绑禁止重复归属。
        {
            let mut saved = ag.saved.lock().await;
            let mut other = saved.conversations.get("antigravity-audit").unwrap().clone();
            other.id = "antigravity-other".into();
            other.native_id = "occupied-native".into();
            saved.conversations.insert(other.id.clone(), other);
            ag.persist_locked(&mut saved, Some("antigravity-audit")).await.unwrap();
        }

        // 1. 只读 inspectThread 准确返回内存/磁盘对比、转录投影轮次与最近轨迹候选。
        let inspected = ag.admin_inspect_thread("antigravity-audit").await.unwrap();
        assert_eq!(inspected["memory"]["nativeId"], "audit");
        assert_eq!(inspected["disk"]["nativeId"], "audit");
        assert_eq!(inspected["memoryMatchesDisk"], true);
        assert_eq!(inspected["transcript"]["exists"], true);
        assert_eq!(inspected["transcript"]["projectedTurnsCount"], 1);
        let candidates = inspected["recentNativeCandidates"].as_array().unwrap();
        assert!(candidates.iter().any(|c| c["nativeId"] == "full-native-48e9" && c["boundToThreadId"].is_null()));
        assert!(candidates.iter().any(|c| c["nativeId"] == "audit" && c["boundToThreadId"] == "antigravity-audit"));

        // 2. 重绑安全门禁校验：非法格式 / 同值 / 不存在 / 已被他会话占用 / 活跃中均拒绝。
        assert_eq!(
            ag.admin_rebind_native_id("antigravity-audit", "../bad", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
            400
        );
        assert_eq!(
            ag.admin_rebind_native_id("antigravity-audit", "audit", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
            409
        );
        assert_eq!(
            ag.admin_rebind_native_id("antigravity-audit", "missing-id", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
            404
        );
        assert_eq!(
            ag.admin_rebind_native_id("antigravity-audit", "occupied-native", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
            409
        );
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.get_mut("antigravity-audit").unwrap().active_turn_id = Some("busy-turn".into());
        }
        assert_eq!(
            ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
            409
        );
        {
            let mut saved = ag.saved.lock().await;
            let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
            conv.active_turn_id = None;
            // 验证待发送队列非空时拒绝重绑（409），避免原队列误投到新轨迹。
            conv.remote_queue.enqueue(json!({ "prompt": "queued-old" }), 10);
        }
        assert_eq!(
            ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
            409
        );
        {
            let mut saved = ag.saved.lock().await;
            let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
            conv.remote_queue.messages.clear();
            conv.model = "stale-old-model".into();
            conv.effort = "xhigh".into();
            conv.supports_native_goal = Some(true);
            conv.compaction_model_restore = Some(CompactionModelRestore {
                original_model: "stale-old-model".into(),
                original_effort: "xhigh".into(),
                compaction_model: "stale-compact".into(),
            });
        }

        // 验证原连接持有的是 "audit"，不得豁免对目标 "full-native-48e9" 的真实外部占用检查（模拟外部 OS 排他锁）。
        let target_lock_dir = fake_gemini.path().join("antigravity-cli").join("presence");
        std::fs::create_dir_all(&target_lock_dir).unwrap();
        let target_lock_path = target_lock_dir.join("full-native-48e9.lock");
        let held_target_lock = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&target_lock_path)
            .unwrap();
        held_target_lock.try_lock().unwrap();
        assert_eq!(
            ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None)
                .await
                .unwrap_err()
                .downcast_ref::<ApiError>()
                .unwrap()
                .code,
            409,
            "旧连接 live 不得豁免新目标 nativeId 的外部锁占用检查"
        );
        drop(held_target_lock);
        let _ = std::fs::remove_file(&target_lock_path);

        // 3. 合法在线重绑：生成备份（清洗控制字符）、优雅关闭旧空闲连接、清除旧模型/能力缓存、原子切换并投影 2 轮历史。
        ag.published_events.lock().unwrap().clear();
        let rebound = ag
            .admin_rebind_native_id(
                "antigravity-audit",
                "full-native-48e9",
                Some("恢复原完整轨迹\r\n注入换行\t测试"),
            )
            .await
            .unwrap();
        assert_eq!(rebound["oldNativeId"], "audit");
        assert_eq!(rebound["newNativeId"], "full-native-48e9");
        assert_eq!(rebound["reloaded"], true);
        assert_eq!(rebound["turnsCount"], 2);
        let backup_path = PathBuf::from(rebound["backupPath"].as_str().unwrap());
        assert!(backup_path.is_file(), "重绑前必须生成可回滚备份文件");
        let backup_json: Value = serde_json::from_str(&std::fs::read_to_string(&backup_path).unwrap()).unwrap();
        assert_eq!(backup_json["oldNativeId"], "audit");
        assert_eq!(backup_json["newNativeId"], "full-native-48e9");
        assert_eq!(backup_json["reason"], "恢复原完整轨迹 注入换行 测试");
        assert!(!ag.runtimes.lock().await.contains_key("antigravity-audit"), "重绑后必须释放旧空闲 ACP 连接");

        let conv_after_rebind = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(conv_after_rebind.model, "");
        assert_eq!(conv_after_rebind.effort, "");
        assert_eq!(conv_after_rebind.supports_native_goal, None);
        assert_eq!(conv_after_rebind.compaction_model_restore, None);

        let inspected_after = ag.admin_inspect_thread("antigravity-audit").await.unwrap();
        assert_eq!(inspected_after["memory"]["nativeId"], "full-native-48e9");
        assert_eq!(inspected_after["disk"]["nativeId"], "full-native-48e9");
        assert_eq!(inspected_after["memoryMatchesDisk"], true);
        assert_eq!(inspected_after["memory"]["turnsCount"], 2);
        {
            let events = ag.published_events.lock().unwrap();
            assert!(events.iter().any(|e| e["method"] == "remote/threadReverted" && e["params"]["threadId"] == "antigravity-audit"));
            assert!(events.iter().any(|e| e["method"] == "remote/sidebarChanged"));
        }

        // 4. 在线磁盘重载：转录新增第 3 轮后，不退出服务直接 reloadThreadFromDisk 即可同步到内存与磁盘。
        write_transcript(
            fake_gemini.path(),
            "full-native-48e9",
            &[
                json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T09:00:00Z","content":"完整第一轮"}),
                json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:00:02Z","content":"完整第一回复"}),
                json!({"step_index":2,"type":"USER_INPUT","created_at":"2026-12-01T09:05:00Z","content":"完整第二轮"}),
                json!({"step_index":3,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:05:02Z","content":"完整第二回复"}),
                json!({"step_index":4,"type":"USER_INPUT","created_at":"2026-12-01T09:10:00Z","content":"新增第三轮"}),
                json!({"step_index":5,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:10:02Z","content":"新增第三回复"}),
            ],
        );
        let reloaded = ag.admin_reload_thread_from_disk("antigravity-audit").await.unwrap();
        assert_eq!(reloaded["reloaded"], true);
        assert_eq!(reloaded["turnsCount"], 3);
        assert_eq!(ag.conversation("antigravity-audit").await.unwrap().turns.len(), 3);

        // 5. 磁盘转录缺失时，reloadThreadFromDisk 必须 Fail-Closed 返回 404 且完整保留现有 3 轮正文！
        let transcript_file = fake_gemini
            .path()
            .join("antigravity-cli")
            .join("brain")
            .join("full-native-48e9")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        std::fs::remove_file(&transcript_file).unwrap();
        assert_eq!(
            ag.admin_reload_thread_from_disk("antigravity-audit")
                .await
                .unwrap_err()
                .downcast_ref::<ApiError>()
                .unwrap()
                .code,
            404
        );
        assert_eq!(
            ag.conversation("antigravity-audit").await.unwrap().turns.len(),
            3,
            "预读失败时不得清空已有会话正文"
        );
        rt.client.close().await;
    }

    #[tokio::test]
    async fn audit_completion_clears_pending_approval_without_deadlock() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        ag.handle_incoming_request("antigravity-audit", &rt, AcpIncomingRequest {
            id:json!("rpc-1"), method:"session/request_permission".into(),
            params:json!({"toolCall":{"toolCallId":"tool","title":"审批"},
                "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]})
        }).await;
        let finished = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
            ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"cancelled"})))).await;
        rt.client.close().await;
        assert!(finished.is_ok());
        assert!(ag.requests.lock().await.get("antigravity-audit").is_none());
        assert!(!ag.conversation("antigravity-audit").await.unwrap().active());
    }

    #[tokio::test]
    async fn antigravity_last_message_edit_via_rewind_enforces_gates_and_handles_both_outcomes() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let fake_gemini = tempfile::tempdir().unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
        // 构造真实可启动的伪 ACP CLI 垫片，验证 editMessage 关闭旧连接后重新起进程执行 session/resume 与 session/new。
        let fake_acp_js = fake_gemini.path().join("fake-acp.js");
        std::fs::write(
            &fake_acp_js,
            r#"const readline=require('readline');
let n=0;
const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
rl.on('line',line=>{
  if(!line.trim())return;
  const q=JSON.parse(line);
  if(q.method==='initialize'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{
      protocolVersion:1,
      agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}},promptCapabilities:{image:true}}
    }}));
  }else if(q.method==='session/resume'||q.method==='session/load'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:q.params.sessionId}}));
  }else if(q.method==='session/new'){
    n+=1;
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:'native-new-after-rewind-'+n}}));
  }else if(q.method==='session/prompt'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
  }else if(q.id!==undefined){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{}}));
  }
});
"#,
        )
        .unwrap();
        #[cfg(windows)]
        let fake_exe = {
            let cmd = fake_gemini.path().join("fake-agy.cmd");
            std::fs::write(&cmd, format!("@echo off\r\nnode \"{}\"\r\n", fake_acp_js.display())).unwrap();
            cmd
        };
        #[cfg(not(windows))]
        let fake_exe = {
            use std::os::unix::fs::PermissionsExt;
            let sh = fake_gemini.path().join("fake-agy.sh");
            std::fs::write(&sh, format!("#!/bin/sh\nexec node \"{}\"\n", fake_acp_js.display())).unwrap();
            std::fs::set_permissions(&sh, std::fs::Permissions::from_mode(0o755)).unwrap();
            sh
        };
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.get_mut("antigravity-audit").unwrap().config.executable =
                fake_exe.to_string_lossy().into_owned();
        }
        let old_native_id = ag.conversation("antigravity-audit").await.unwrap().native_id;
        let tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let logs_dir = fake_gemini
            .path()
            .join("antigravity-cli")
            .join("brain")
            .join(&old_native_id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let initial_transcript = [
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T00:50:00Z", "content": "<USER_REQUEST>\nturn1\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T00:50:02Z", "content": "ok1"
            }),
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T00:51:00Z", "content": "<USER_REQUEST>\nturn2\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T00:51:02Z", "content": "ok2"
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");
        std::fs::write(logs_dir.join("transcript_full.jsonl"), format!("{initial_transcript}\n")).unwrap();

        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.turns = vec![
                json!({
                    "id": "turn-1", "status": "completed",
                    "items": [{"id": "user-1", "type": "userMessage", "content": [{"type": "text", "text": "turn1"}]}]
                }),
                json!({
                    "id": "turn-2", "status": "completed",
                    "items": [{"id": "user-2", "type": "userMessage", "content": [
                        {"type": "text", "text": "turn2"},
                        {"type": "image", "url": tiny_png}
                    ]}]
                }),
            ].into();
            c.edit_history_head = "agy-head-2".into();
        }

        // 1. 仅最后一条已正常完成消息标记 editable: true，较早轮次与异常/未落盘/继承轮次均不可编辑。
        let c = ag.conversation("antigravity-audit").await.unwrap();
        let view = c.view(false, "audit", None, None);
        assert_eq!(view["capabilities"]["messageEdit"], true);
        assert_eq!(view["capabilities"]["messageEditHistory"], false);
        assert_eq!(view["capabilities"]["messageEditRevertsFiles"], true);
        assert_eq!(view["capabilities"]["messageEditModelSettings"], true);
        assert_eq!(view["messageEditReady"], true);
        assert_eq!(view["editableMessage"]["turnId"], "turn-2");
        assert_eq!(view["editableMessage"]["messageId"], "user-2");
        assert_eq!(c.displayed_turn(&c.turns[0])["items"][0]["messageMetadata"]["editable"], false);
        assert_eq!(c.displayed_turn(&c.turns[1])["items"][0]["messageMetadata"]["editable"], true);
        assert_eq!(c.displayed_turn_with_edit(&c.turns[1], false)["items"][0]["messageMetadata"]["editable"], false);
        // 存在等待审批时 messageEditReady 必须为 false。
        assert_eq!(c.view(true, "audit", None, None)["messageEditReady"], false);
        // 失败/服务重启补记的中断/未落盘/历史继承轮次一律禁止进入 /rewind 编辑，防止误回退上一轮。
        // 用户点“停止”后原生确认取消、无 error 的 interrupted 末轮可编辑（AGY-003），见 `editable_last_message_allows_native_cancelled_last_turn`。
        for bad_turn in [
            json!({"id":"t-fail","status":"failed","items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
            json!({"id":"t-int","status":"interrupted","error":{"source":"antigravity","statusCodeSource":"localFallback","message":"服务曾重启，请核对上下文后继续；未自动重发消息"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
            json!({"id":"t-err","status":"completed","error":{"message":"boom"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
            json!({"id":"t-pend","status":"completed","_pendingUserItem":{"id":"u"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
            json!({"id":"t-cnt","status":"completed","_pendingPrompts":1,"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
            json!({"id":"t-inh","status":"completed","_agyInheritedHistory":true,"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        ] {
            let mut probe = c.clone();
            probe.turns = vec![bad_turn].into();
            assert!(probe.editable_last_message().is_none());
        }

        // 2. 缺省/过期 historyHead 及尝试编辑第一条（非最后一条）消息必须在触发 /rewind 前直接被拒，且不关闭现有 ACP 连接。
        let rewind_calls = Arc::new(AtomicU64::new(0));
        let seen_expected_texts = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let calls_for_hook = rewind_calls.clone();
        let texts_for_hook = seen_expected_texts.clone();
        *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, expected_text| {
            calls_for_hook.fetch_add(1, Ordering::SeqCst);
            texts_for_hook.lock().unwrap().push(expected_text.to_owned());
            Ok(rewind_tui::RewindOutcome::RewoundInPlace)
        }));
        let err_missing_head = ag.command("editMessage", &json!({
            "threadId": "antigravity-audit", "turnId": "turn-2", "messageId": "user-2", "prompt": "edited-no-head"
        }), &auth).await.unwrap_err();
        assert!(err_missing_head.to_string().contains("最后一条消息已变化"));
        let err_first = ag.command("editMessage", &json!({
            "threadId": "antigravity-audit", "turnId": "turn-1", "messageId": "user-1",
            "historyHead": "agy-head-2", "prompt": "edited-1"
        }), &auth).await.unwrap_err();
        assert!(err_first.to_string().contains("仅支持编辑最后一条消息"));
        assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);
        assert!(ag.runtimes.lock().await.get("antigravity-audit").is_some_and(|cur| Arc::ptr_eq(cur, &rt)));

        // 2.5 实例运行态 supports_image == false 时，带图末条消息必须在触发 `/rewind` 前被预检拦截。
        let err_no_image = ag.command("editMessage", &json!({
            "threadId": "antigravity-audit",
            "turnId": "turn-2",
            "messageId": "user-2",
            "historyHead": "agy-head-2",
            "prompt": "edited-2-no-image-cap"
        }), &auth).await.unwrap_err();
        assert!(err_no_image.to_string().contains("图片"));
        assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);
        // 替换为支持图片输入的空闲运行态继续验证多轮原位回退。
        ag.runtimes.lock().await.insert(
            "antigravity-audit".into(),
            Arc::new(ActiveRuntime {
                client: rt.client.clone(),
                native_session_id: rt.native_session_id.clone(),
                receipt_source: rt.receipt_source.clone(),
                initialize_result: rt.initialize_result.clone(),
                supports_image: true,
                supports_steering: rt.supports_steering,
                dangerously_skip_permissions: rt.dangerously_skip_permissions,
            }),
        );

        // 3. 多轮原位回退（RewoundInPlace）：优雅释放旧连接 -> 无豁免占用校验 -> 执行 /rewind -> 截断末轮并设置 rewound_transcript_len -> 续接原 native_id 重发且保留原图。
        ag.published_events.lock().unwrap().clear();
        let res_in_place = ag.command("editMessage", &json!({
            "threadId": "antigravity-audit",
            "turnId": "turn-2",
            "messageId": "user-2",
            "historyHead": "agy-head-2",
            "prompt": "edited-2"
        }), &auth).await.unwrap();
        assert_eq!(res_in_place["edited"], true);
        assert_eq!(rewind_calls.load(Ordering::SeqCst), 1);
        assert_eq!(seen_expected_texts.lock().unwrap().as_slice(), ["turn2"]);
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        let after_in_place = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(after_in_place.native_id, old_native_id, "多轮原位回退应继续复用原 native_id");
        assert_ne!(after_in_place.edit_history_head, "agy-head-2", "重发后 historyHead 必须更新为唯一标识");
        assert!(after_in_place.rewound_transcript_len.is_some(), "转录文件未增长前 finish_turn 不得提前清除 rewound_transcript_len");
        assert_eq!(after_in_place.turns.len(), 2, "原 turn-1 保留 + 编辑后新 turn-2");
        assert_eq!(after_in_place.turns[0]["id"], "turn-1");
        assert_ne!(after_in_place.turns[1]["id"], "turn-2");
        let new_user_content = after_in_place.turns[1]["items"][0]["content"].as_array().unwrap();
        assert!(new_user_content.iter().any(|p| p["type"] == "text" && p["text"] == "edited-2"));
        assert!(new_user_content.iter().any(|p| p["type"] == "image" && p["url"] == tiny_png), "编辑必须保留原消息附带图片");
        assert!(
            ag.published_events.lock().unwrap().iter().any(|e| e["method"] == "remote/threadReverted"),
            "回退后必须广播 remote/threadReverted"
        );
        // 验证 rewound_transcript_len 保护：在文件未增长时，sync_local_transcript_if_available 与 session_metrics 均不得把旧磁盘尾部补回。
        {
            let mut saved = ag.saved.lock().await;
            let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
            conv.turns.truncate(1);
            conv.rewound_transcript_len = Some(std::fs::metadata(logs_dir.join("transcript_full.jsonl")).unwrap().len());
            conv.local_transcript_len = 0;
        }
        assert!(!ag.sync_local_transcript_if_available("antigravity-audit").await);
        assert_eq!(ag.conversation("antigravity-audit").await.unwrap().turns.len(), 1);
        let metrics_while_rewound = ag.session_metrics("antigravity-audit").await.unwrap();
        assert!(metrics_while_rewound["totalTokens"].is_null(), "rewound 水位未突破前轮询指标不得读回旧尾部用量");

        // 4. 单轮清空回退（ClearedToNewSession）：先落盘旧 native_id 到 superseded_native_ids 并清空状态，再新建原生会话接续。
        let sole_conv = ag.conversation("antigravity-audit").await.unwrap();
        let sole_turn_id = sole_conv.turns[0]["id"].as_str().unwrap().to_owned();
        let sole_msg_id = sole_conv.turns[0]["items"][0]["id"].as_str().unwrap().to_owned();
        let sole_head = sole_conv.edit_history_head.clone();
        let calls_for_single = rewind_calls.clone();
        let texts_for_single = seen_expected_texts.clone();
        *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, expected_text| {
            calls_for_single.fetch_add(1, Ordering::SeqCst);
            texts_for_single.lock().unwrap().push(expected_text.to_owned());
            Ok(rewind_tui::RewindOutcome::ClearedToNewSession)
        }));
        let res_single = ag.command("editMessage", &json!({
            "threadId": "antigravity-audit",
            "turnId": sole_turn_id,
            "messageId": sole_msg_id,
            "historyHead": sole_head,
            "prompt": "edited-sole"
        }), &auth).await.unwrap();
        assert_eq!(res_single["edited"], true);
        assert_eq!(rewind_calls.load(Ordering::SeqCst), 2);
        assert_eq!(seen_expected_texts.lock().unwrap().as_slice(), ["turn2", "turn1"]);
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while ag.conversation("antigravity-audit").await.unwrap().active() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        let after_single = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(after_single.id, "antigravity-audit");
        assert_eq!(after_single.native_id, "native-new-after-rewind-1");
        assert!(after_single.superseded_native_ids.iter().any(|s| s == &old_native_id));
        assert_eq!(after_single.turns.len(), 1);
        assert_eq!(after_single.turns[0]["items"][0]["content"][0]["text"], "edited-sole");
        // superseded_native_ids 中的旧原生 ID 不得被历史发现重新导入。
        {
            let mut saved = ag.saved.lock().await;
            let (cfg_clone, cwd_clone) = {
                let conv = saved.conversations.get("antigravity-audit").unwrap();
                (conv.config.clone(), conv.cwd.clone())
            };
            let imported = Antigravity::merge_discovered_session(
                &mut saved,
                &cfg_clone,
                &json!({"sessionId": old_native_id, "cwd": cwd_clone}),
                &json!({"projects": []}),
            );
            assert!(!imported, "superseded_native_ids 中的旧原生 ID 不得被历史发现重新导入");
        }

        // 5. 外部带图用户消息编辑时须安全还原 .user_uploaded 图片；若图片缺失则 Fail-Closed 拒绝避免静默丢图。
        let ext_native = "11111111-2222-4333-8444-555555555555";
        let ext_upload_dir = fake_gemini
            .path()
            .join("antigravity-cli")
            .join("brain")
            .join(ext_native)
            .join(".user_uploaded");
        std::fs::create_dir_all(&ext_upload_dir).unwrap();
        std::fs::write(ext_upload_dir.join("pic.png"), [137u8, 80, 78, 71]).unwrap();
        let ext_row = json!({
            "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-02T01:00:00Z", "content": "<USER_REQUEST>\n带图外部消息\n</USER_REQUEST>",
            "media": [{"mime_type": "image/png", "uri": format!("file:///C:/Users/demo/.gemini/antigravity-cli/brain/{ext_native}/.user_uploaded/pic.png")}]
        });
        let ext_parsed = local_store::parse_transcript_jsonl(&format!("{ext_row}\n"), ext_native);
        let ext_user_item = &ext_parsed.turns[0]["items"][0];
        let mut ext_conv = ag.conversation("antigravity-audit").await.unwrap();
        ext_conv.native_id = ext_native.into();
        let restored = ag.resolve_external_media_images(&ext_conv, ext_user_item).await.unwrap();
        assert_eq!(restored.len(), 1);
        assert!(restored[0]["dataUrl"].as_str().unwrap().starts_with("data:image/png;base64,"));
        std::fs::remove_file(ext_upload_dir.join("pic.png")).unwrap();
        assert!(ag.resolve_external_media_images(&ext_conv, ext_user_item).await.is_err(), "外部图片缺失时必须 Fail-Closed 拒绝编辑");

        // 6. 永久删除计划（session_deletion::agy::call）同步纳入 extraNativeIds（superseded_native_ids）一并清理。
        let del_root = tempfile::tempdir().unwrap();
        let prod_dir = del_root.path().join("antigravity-cli");
        let conv_dir = prod_dir.join("conversations");
        let brain_dir = prod_dir.join("brain");
        std::fs::create_dir_all(&conv_dir).unwrap();
        let cur_uuid = "22222222-2222-4222-8222-222222222222";
        let old_uuid = "33333333-3333-4333-8333-333333333333";
        let gone_uuid = "44444444-4444-4444-8444-444444444444";
        std::fs::write(conv_dir.join(format!("{cur_uuid}.pb")), b"cur").unwrap();
        std::fs::write(conv_dir.join(format!("{old_uuid}.pb")), b"old").unwrap();
        std::fs::create_dir_all(brain_dir.join(old_uuid)).unwrap();
        let summary_db = rusqlite::Connection::open(prod_dir.join("conversation_summaries.db")).unwrap();
        summary_db.execute_batch(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, not_fully_idle INTEGER, status TEXT, step_count INTEGER, app_data_dir TEXT);"
        ).unwrap();
        summary_db.execute(
            "INSERT INTO conversation_summaries VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 'antigravity-cli')",
            [cur_uuid],
        ).unwrap();
        summary_db.execute(
            "INSERT INTO conversation_summaries VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 'antigravity-cli')",
            [old_uuid],
        ).unwrap();
        drop(summary_db);
        let prepared = crate::session_deletion::agy::call(del_root.path(), json!({
            "backend": "antigravity", "action": "prepare", "nativeId": cur_uuid,
            "extraNativeIds": [old_uuid, gone_uuid]
        }));
        assert_eq!(prepared["ok"], true, "应兼容已不在磁盘的旧 ID 并纳入尚存的 superseded ID：{prepared}");
        let plan_ids: Vec<&str> = prepared["plan"]["ids"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert!(plan_ids.contains(&cur_uuid) && plan_ids.contains(&old_uuid) && !plan_ids.contains(&gone_uuid));
        let deleted = crate::session_deletion::agy::call(del_root.path(), json!({
            "backend": "antigravity", "action": "delete", "plan": prepared["plan"]
        }));
        assert_eq!(deleted["ok"], true);
        assert_eq!(deleted["deleted"], true);
        assert!(!conv_dir.join(format!("{cur_uuid}.pb")).exists());
        assert!(!conv_dir.join(format!("{old_uuid}.pb")).exists());
        assert!(!brain_dir.join(old_uuid).exists());

        if let Some(live_rt) = ag.runtimes.lock().await.remove("antigravity-audit") {
            live_rt.client.close().await;
        }
        rt.client.close().await;
    }

    #[tokio::test]
    async fn audit_model_without_thought_option_does_not_inherit_previous_effort() {
        let script = r#"if(q.params.configId==="thought_level"){
            console.log(JSON.stringify({id:q.id,error:{code:-32602,message:"unexpected effort"}}));
        }else{console.log(JSON.stringify({id:q.id,result:{configOptions:[]}}));}"#;
        let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
        let mut c = ag.conversation("antigravity-audit").await.unwrap();
        let result = Antigravity::apply_acp_options(&rt, &mut c, &json!({"model":"no-thinking"})).await;
        rt.client.close().await;
        assert!(result.is_ok());
        assert_eq!(c.model, "no-thinking");
        assert!(c.effort.is_empty());
    }

    #[test]
    fn normalizes_windows_uri_and_wsl_acp_cwds() {
        assert_eq!(
            projection::normalize_acp_cwd("/e%3A/code/junes/github/CodexPlusPlus", false),
            r"E:\code\junes\github\CodexPlusPlus"
        );
        assert_eq!(
            projection::normalize_acp_cwd("/C:/Users/junes", false),
            r"C:\Users\junes"
        );
        assert_eq!(
            projection::normalize_acp_cwd("/home/junes/repo", true),
            "/home/junes/repo"
        );
    }

    #[test]
    fn extracts_models_efforts_modes_and_tier_from_real_acp_setup() {
        let setup = json!({
            "sessionId": "s1",
            "models": {
                "availableModels": [
                    { "modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)" },
                    { "modelId": "gemini-4-neon-xhigh", "name": "Gemini 4 Neon (XHigh)" },
                    { "modelId": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)" },
                    { "modelId": "claude-opus-5-5-medium", "name": "Claude Opus 5.5 (Medium)" },
                    { "modelId": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)" },
                    { "modelId": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)" }
                ],
                "currentModelId": "gemini-4-neon-high"
            },
            "modes": {
                "currentModeId": "default",
                "availableModes": [
                    { "id": "default", "name": "Default" },
                    { "id": "accept-edits", "name": "Accept edits" },
                    { "id": "auto", "name": "Auto" },
                    { "id": "plan", "name": "Plan" }
                ]
            },
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "gemini-4-neon",
                    "options": [
                        { "value": "gemini-4-neon", "name": "Gemini 4 Neon" },
                        { "value": "claude-opus-5-5", "name": "Claude Opus 5.5" },
                        { "value": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)" }
                    ]
                },
                {
                    "id": "thought_level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "high",
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" },
                        { "value": "xhigh", "name": "Extra" }
                    ]
                }
            ],
            "_meta": {
                "antigravity": {
                    "tier": { "id": "g1-pro-tier", "name": "Google AI Pro" }
                }
            }
        });
        let normalized = projection::normalize_models_from_setup(&setup);
        assert_eq!(normalized["backend"], "antigravity");
        assert_eq!(normalized["defaultModel"], "gemini-4-neon");
        assert_eq!(normalized["defaultReasoningEffort"], "high");
        assert_eq!(
            normalized["permissionModes"],
            json!(["default", "accept-edits", "auto", "bypassPermissions"])
        );
        let rows = normalized["data"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows[0]["supportedReasoningEfforts"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        assert_eq!(
            rows[1]["supportedReasoningEfforts"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            rows[2]["supportedReasoningEfforts"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        let tier = projection::extract_tier(&setup).unwrap();
        assert_eq!(tier["name"], "Google AI Pro");
    }

    #[test]
    fn projects_acp_updates_and_permission_requests_cleanly() {
        let mut turn = json!({ "id": "t1", "status": "inProgress", "items": [] });
        let e1 = projection::apply_session_update(
            &mut turn,
            &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "thinking..." } }),
            1000,
        );
        assert_eq!(e1.changed_items.len(), 1);
        assert_eq!(e1.changed_items[0]["type"], "reasoning");

        let e2 = projection::apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_1",
                "kind": "execute",
                "title": "Run tests",
                "status": "in_progress",
                "rawInput": { "CommandLine": "cargo test" }
            }),
            1010,
        );
        assert_eq!(e2.changed_items[0]["type"], "commandExecution");
        assert_eq!(e2.changed_items[0]["command"], "cargo test");

        let e3 = projection::apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "plan",
                "entries": [
                    { "content": "Inspect ACP", "status": "completed" },
                    { "content": "Wire backend", "status": "in_progress" }
                ]
            }),
            1020,
        );
        assert_eq!(e3.plan_changed.as_ref().unwrap().len(), 2);
        assert_eq!(e3.plan_changed.as_ref().unwrap()[1]["status"], "inProgress");

        let e4 = projection::apply_session_update(
            &mut turn,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "All done." } }),
            1030,
        );
        assert_eq!(e4.changed_items[0]["type"], "agentMessage");
        assert_eq!(e4.changed_items[0]["text"], "All done.");

        let mapped_q = projection::map_permission_request(
            "antigravity-s1",
            "req-1",
            &json!({
                "toolCall": { "toolCallId": "interaction_1", "title": "Choose branch?" },
                "options": [
                    { "optionId": "opt_main", "kind": "allow_once", "name": "main" },
                    { "optionId": "opt_dev", "kind": "allow_once", "name": "dev" }
                ]
            }),
        );
        assert!(mapped_q.is_user_input);
        assert_eq!(mapped_q.elves_request["method"], "item/tool/requestUserInput");
        let resp = projection::build_permission_response(
            &mapped_q,
            "answer",
            &json!({ "answers": { "interaction_1": "opt_dev" } }),
        );
        assert_eq!(resp["outcome"]["optionId"], "opt_dev");
    }

    #[test]
    fn queue_supports_enqueue_reorder_edit_and_pause() {
        let mut q = AntigravityQueue::default();
        let m1 = q.enqueue(json!({ "prompt": "first", "clientUserMessageId": "m1" }), 10);
        let m2 = q.enqueue(json!({ "prompt": "second", "clientUserMessageId": "m2" }), 20);
        assert_eq!(m1.id, "m1");
        assert_eq!(m2.id, "m2");
        q.reorder(&["m2".into(), "m1".into()]).unwrap();
        assert_eq!(q.messages[0].id, "m2");
        q.begin_edit("m2", "edit-1", &json!({"originalText":"second","clientUserMessageId":"m2","createdAt":20})).unwrap();
        assert_eq!(q.snapshot("thread", "epoch")["queuedMessages"].as_array().unwrap().len(), 1);
        assert_eq!(q.next_ready().unwrap().id, "m1", "取回草稿不能阻塞其他消息");
        q.reorder(&["m1".into()]).unwrap();
        q.commit_edit("edit-1", &json!({ "prompt": "second edited" }))
            .unwrap();
        assert_eq!(q.messages[0].payload["prompt"], "second edited");
        assert!(q.commit_edit("edit-1", &json!({"prompt":"second edited","skills":[]})).is_err(),
            "完成后的不同输入不得当作同一次提交");
        let next = q.next_ready().unwrap();
        assert_eq!(next.id, "m2");
        q.mark_sending(&next.id).unwrap();
        assert!(q.next_ready().is_none());
        q.confirm_sent(&next.id);
        q.pause("stopped");
        assert!(q.next_ready().is_none());

        let mut cq = AntigravityQueue::default();
        let compact_item = cq.enqueue_compact(json!({ "command": "compact" }), 30);
        assert!(compact_item.compact);
        let view = compact_item.view(false);
        assert_eq!(view["action"], "compact");
        assert_eq!(view["text"], "压缩上下文");
        let err = cq.begin_edit(&compact_item.id, "edit-compact", &json!({"originalText":null,"clientUserMessageId":null,"createdAt":30})).unwrap_err();
        assert_eq!(err.code, 400);
    }

    #[test]
    fn validates_local_and_wsl_configs_and_edit_replay_prompt() {
        let local = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: if cfg!(windows) {
                r"C:\Users\junes\AppData\Local\agy\bin\agy.exe".into()
            } else {
                "/usr/local/bin/agy".into()
            },
        };
        assert!(local.is_local());
        assert_eq!(local.instance_id(), "antigravity:local");
        assert!(local.validate().is_ok());

        let wsl = EnvConfig {
            distribution: "claude-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        assert!(!wsl.is_local());
        assert!(wsl.instance_id().starts_with("antigravity:wsl:"));
        assert!(wsl.validate().is_ok());

        let replayed = projection::collect_replay_turns(
            &[
                json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "Ping" } }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Pong" } }),
            ],
            1234,
        );
        assert_eq!(replayed.len(), 1);
        assert_eq!(replayed[0]["items"][0]["content"][0]["text"], "Ping");
        assert_eq!(replayed[0]["items"][1]["text"], "Pong");
    }

    #[tokio::test]
    #[ignore = "需要本机或 WSL 已安装官方 agy CLI 的真实 ACP 联调验收"]
    async fn live_real_agy_acp_local_and_wsl_smoke() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let envs = crate::preferences::detect(dir.path(), true).await;
        let instances: Vec<_> = crate::instances::catalog(&envs)
            .into_iter()
            .filter(|inst| inst.backend == "antigravity")
            .collect();
        eprintln!(
            "Detected Antigravity instances: {}",
            serde_json::to_string_pretty(&instances).unwrap()
        );
        assert!(
            !instances.is_empty(),
            "至少应识别到一个本机或 WSL Antigravity 实例"
        );
        for inst in &instances {
            assert!(inst.ready, "Antigravity 实例应就绪: {}", inst.id);
            assert_eq!(inst.connection_modes, vec!["acp"]);
            let cfg = EnvConfig {
                distribution: inst.distribution.clone(),
                user: inst.user.clone(),
                executable: inst.executable.clone(),
            };
            let usage = ag.account_usage(cfg.clone(), true).await.unwrap();
            eprintln!(
                "Usage for {}: {}",
                inst.id,
                serde_json::to_string(&usage).unwrap()
            );
            assert_eq!(usage["ok"], true);
            assert_eq!(usage["backend"], "antigravity");
            assert_eq!(usage["usage"]["source"], "antigravity-acp");

            if usage["usage"]["authenticated"] == true {
                let models = ag.models_in(cfg.clone(), "", true).await.unwrap();
                let count = models["data"].as_array().map_or(0, Vec::len);
                eprintln!("Models for {} ({}): default={}", inst.id, count, models["defaultModel"]);
                assert!(count > 0, "已登录实例应通过 ACP 返回至少一个模型");

                let sidebar_stub = json!({"projects": [], "recent": [], "pinnedThreads": []});
                ag.discover_in(&cfg, &sidebar_stub).await.unwrap();
                let mut merged = sidebar_stub;
                ag.merge_sidebar_instances(&mut merged, Some(&[inst.id.clone()]))
                    .await;
                let recents = merged["recent"].as_array().cloned().unwrap_or_default();
                eprintln!("Discovered recent count for {}: {}", inst.id, recents.len());
                for row in &recents {
                    if let Some(tid) = row["id"].as_str() {
                        let started = Instant::now();
                        let detail = ag.detail_authorized(tid, None).await.unwrap();
                        let history = ag
                            .history_authorized(&json!({"threadId": tid}), None)
                            .await
                            .unwrap();
                        let elapsed_ms = started.elapsed().as_millis();
                        let turn_count = history["data"].as_array().map_or(0, Vec::len);
                        eprintln!(
                            "Session {tid}: externalWriter={}, readOnly={}, turns={}, elapsed={}ms",
                            detail["thread"]["externalWriter"],
                            detail["thread"]["readOnly"],
                            turn_count,
                            elapsed_ms
                        );
                        assert_eq!(detail["ok"], true);
                        assert_eq!(detail["thread"]["instanceId"], inst.id);
                        assert!(elapsed_ms < 2500, "打开已发现会话不得被 ACP 冷启动阻塞: {elapsed_ms}ms");
                        if turn_count > 0 {
                            let sm = ag.session_metrics(tid).await.unwrap();
                            eprintln!("Session metrics for {tid}: {sm}");
                            assert_eq!(sm["source"], "antigravity-acp");
                            assert!(sm["turnId"].as_str().is_some_and(|s| !s.is_empty()));
                        }
                    }
                }

                let skills = ag.skills_in(cfg.clone(), "", false).await.unwrap();
                let skill_rows = skills["data"].as_array().unwrap();
                eprintln!("Skills for {}: count={}", inst.id, skill_rows.len());
                assert_eq!(skills["instanceId"], inst.id);
                assert!(skills["globalPaths"].is_array());
                assert!(!skill_rows.is_empty(), "已登录实例应返回可用斜杠命令或 Skills");
                assert!(skill_rows.iter().all(|s| {
                    s["backend"] == "antigravity"
                        && s["command"] == s["name"]
                        && s["path"] == format!("antigravity-skill:{}", s["command"].as_str().unwrap_or(""))
                }));

                let quota = ag.subscription_usage(cfg.clone(), true, true, true).await.unwrap();
                eprintln!("Quota for {}: {}", inst.id, serde_json::to_string(&quota).unwrap());
                assert_eq!(quota["ok"], true);
                assert_eq!(quota["backend"], "antigravity");
                assert_eq!(quota["usage"]["source"], "antigravity-native-usage");
                assert!(
                    quota["usage"]["groups"].as_array().is_some_and(|g| !g.is_empty()),
                    "官方 /usage 应返回模型额度分组"
                );
            }
        }
    }

    #[tokio::test]
    async fn set_permissions_response_includes_instance_id_and_applies_to() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let id = "antigravity-perm-test-1";
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\agy\bin\agy.exe".into(),
        };
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.into(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.into(),
                    native_id: "perm-test-1".into(),
                    project_id: Value::Null,
                    cwd: r"C:\work".into(),
                    linux_cwd: String::new(),
                    config: cfg.clone(),
                    title: "Perm Test".into(),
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
                    created_at: 1,
                    updated_at: 1,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: 0,
                    observed_checkpoint_step: None,
            observed_usage_step: None,
                    edit_history_head: "agy-head-0".into(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: Vec::new().into(),
                },
            );
        }
        let detail = ag.detail_authorized(id, None).await.unwrap();
        assert_eq!(detail["thread"]["instanceId"], "antigravity:local");
        assert_eq!(detail["thread"]["capabilities"]["compact"], true);
        assert_eq!(detail["thread"]["permissionMode"], "default");
        assert_eq!(
            detail["thread"]["permissionModes"],
            json!(["default", "accept-edits", "auto", "bypassPermissions"])
        );
        assert_eq!(cfg.instance_id(), "antigravity:local");
    }

    #[test]
    fn syncs_multi_step_turn_usage_and_computes_complete_session_metrics() {
        let mut saved_turns = vec![json!({
            "id": "agy-turn-1",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "firstTokenAtMs": 1_400,
            "turnCompletedAtMs": 3_400,
            "items": [{
                "id": "agy-turn-1-user",
                "type": "userMessage",
                "content": [{ "type": "text", "text": "排查问题" }]
            }, {
                "id": "agy-turn-1-msg",
                "type": "agentMessage",
                "text": "已完成"
            }]
        })];
        let parsed = local_store::parse_transcript_jsonl(
            &[
                r#"{"type":"USER_INPUT","step_index":0,"created_at":"1970-01-01T00:00:01Z","content":"<USER_REQUEST>排查问题</USER_REQUEST>"}"#,
                r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:01Z","model":"gemini-4-neon-xhigh","input_tokens":1000,"cache_read_tokens":9000,"output_tokens":200,"thinking":"step1","tool_calls":[{"name":"read_file","args":{"Path":"a.rs"}}]}"#,
                r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-xhigh","input_tokens":1200,"cache_read_tokens":9500,"output_tokens":300,"content":"已完成"}"#,
            ]
            .join("\n"),
            "test",
        );
        assert_eq!(parsed.token_usage["modelContextWindow"], 1_048_576);
        sync_turn_usage_from_transcript(&mut saved_turns, &parsed.turns);
        let now = chrono::DateTime::parse_from_rfc3339("1970-01-01T00:01:04Z")
            .unwrap()
            .timestamp_millis() as u64;
        let metrics = projection::compute_session_metrics(
            &saved_turns,
            &parsed.token_usage,
            "gemini-4-neon",
            now,
        );
        assert_eq!(metrics["source"], "antigravity-acp");
        assert_eq!(metrics["turnId"], "agy-turn-1");
        assert_eq!(metrics["steps"], 2);
        assert_eq!(metrics["turnTokens"], 21_200);
        assert_eq!(metrics["totalTokens"], 21_200);
        assert_eq!(metrics["firstTokenMs"], 400);
        assert_eq!(metrics["durationMs"], 2_400);
        assert!((metrics["tokensPerSecond"].as_f64().unwrap() - 500.0 / 2.4).abs() < 1e-6);
        assert!(metrics["cacheHitRate"].as_f64().unwrap() <= 1.0);
        assert_eq!(metrics["cacheExpirySource"], "model-default");
        assert_eq!(metrics["cacheObservedAtMs"], 3_400, "缓存依据实际结束时间，不采用原生请求开始时间");
        assert!(metrics["cacheRemainingMs"].as_u64().unwrap() > 0);
    }

    #[tokio::test]
    async fn naming_context_and_rename_expected_name_support_antigravity() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let id = "antigravity-naming-1";
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\agy\bin\agy.exe".into(),
        };
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.into(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.into(),
                    native_id: "naming-1".into(),
                    project_id: Value::Null,
                    cwd: r"C:\work".into(),
                    linux_cwd: String::new(),
                    config: cfg,
                    title: "检查自动命名为什么失败".into(),
                    model: String::new(),
                    effort: String::new(),
                    permission_mode: Some("default".into()),
                    permission_revision: 0,
                    available_modes: vec!["default".into()],
                    created_at: 1,
                    updated_at: 1,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: 0,
                    observed_checkpoint_step: None,
            observed_usage_step: None,
                    edit_history_head: "agy-head-1".into(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": "t1",
                        "status": "completed",
                        "items": [
                            { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "检查自动命名为什么失败" }] },
                            { "id": "a1", "type": "agentMessage", "text": "已定位" }
                        ]
                    })].into(),
                },
            );
        }
        let ctx = ag.naming_context(id, true).await.unwrap();
        assert_eq!(ctx["eligible"], true);
        assert_eq!(ctx["expectedName"], "检查自动命名为什么失败");
        assert_eq!(ctx["firstUserMessage"], "检查自动命名为什么失败");

        // expectedName 匹配时允许自动命名改名。
        ag.change_metadata(
            "rename",
            id,
            &json!({ "title": "排查自动命名失败", "expectedName": "检查自动命名为什么失败" }),
        )
        .await
        .unwrap();
        assert_eq!(ag.conversation(id).await.unwrap().title, "排查自动命名失败");

        // 标题已变后，迟到的旧 expectedName 必须返回 409 拒绝覆盖。
        let stale = ag
            .change_metadata(
                "rename",
                id,
                &json!({ "title": "迟到标题", "expectedName": "检查自动命名为什么失败" }),
            )
            .await
            .unwrap_err();
        assert_eq!(
            stale.downcast_ref::<ApiError>().map(|e| e.code),
            Some(409)
        );
        // 已有自定义标题后，初始自动命名 eligible 为 false。
        let ctx_after = ag.naming_context(id, true).await.unwrap();
        assert_eq!(ctx_after["eligible"], false);
    }

    #[tokio::test]
    async fn handle_session_update_delivers_streaming_reply_to_final_thread_id() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let id = "antigravity-final-stream-1";
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\agy\bin\agy.exe".into(),
        };
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.into(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.into(),
                    native_id: "final-stream-1".into(),
                    project_id: Value::Null,
                    cwd: r"C:\work".into(),
                    linux_cwd: String::new(),
                    config: cfg,
                    title: "Antigravity 会话".into(),
                    model: String::new(),
                    effort: String::new(),
                    permission_mode: Some("default".into()),
                    permission_revision: 0,
                    available_modes: vec!["default".into()],
                    created_at: 1,
                    updated_at: 1,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: 0,
                    observed_checkpoint_step: None,
            observed_usage_step: None,
                    edit_history_head: "agy-head-1".into(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: Some("agy-turn-1".into()),
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": "agy-turn-1",
                        "status": "inProgress",
                        "items": [
                            { "id": "agy-turn-1-user", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] }
                        ]
                    })].into(),
                },
            );
        }
        ag.handle_session_update(
            id,
            &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "thinking..." } }),
        )
        .await;
        ag.handle_session_update(
            id,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "你好！" } }),
        )
        .await;
        let conv = ag.conversation(id).await.unwrap();
        assert_eq!(conv.turns[0]["items"].as_array().unwrap().len(), 3);
        assert_eq!(conv.turns[0]["items"][1]["type"], "reasoning");
        assert_eq!(conv.turns[0]["items"][2]["type"], "agentMessage");
        assert_eq!(conv.turns[0]["items"][2]["text"], "你好！");
    }

    #[tokio::test]
    async fn configured_context_window_updates_detail_metrics_and_closes_idle_runtime() {
        let (dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.model = "gemini-4-neon-high".into();
            c.turns = vec![json!({
                "id": "turn-1",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 120_000,
                    "uncachedInputTokens": 20_000,
                    "cachedReadTokens": 100_000,
                    "outputTokens": 1_000,
                    "totalTokens": 121_000
                }
            })].into();
            c.token_usage = json!({
                "last": { "totalTokens": 120_000 },
                "modelContextWindow": 1_048_576,
                "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
            });
        }
        // 未设置 contextWindow 时保留原生 1M 上下文窗口。
        let before = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
        assert_eq!(before["thread"]["tokenUsage"]["modelContextWindow"], 1_048_576);

        // 设置实例 contextWindow = 600,000 后，detail 与 session_metrics 均按 min(600k, 1M) = 600k 显示。
        crate::storage::test_write(
            dir.path(),
            crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({
                "instances": { "antigravity:local": { "contextWindow": 600_000 } }
            }))
            .unwrap(),
        )
        .unwrap();
        let after = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
        assert_eq!(after["thread"]["tokenUsage"]["modelContextWindow"], 600_000);
        assert_eq!(after["thread"]["tokenUsage"]["modelContextWindowSource"]["kind"], "instance-setting");
        let metrics = ag.session_metrics("antigravity-audit").await.unwrap();
        assert_eq!(metrics["modelContextWindow"], 600_000);

        // 切到原生 200k 模型时，取 min(600k, 200k) = 200k，不误显示为 600k。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.model = "claude-sonnet-4-6".into();
            c.token_usage["modelContextWindow"] = json!(200_000);
        }
        let small_model = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
        assert_eq!(small_model["thread"]["tokenUsage"]["modelContextWindow"], 200_000);

        // 切回 1M 模型并清空 contextWindow 后，恢复原生 1M（未丢失原窗口）。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.model = "gemini-4-neon-high".into();
            c.token_usage["modelContextWindow"] = json!(1_048_576);
        }
        crate::storage::test_write(
            dir.path(),
            crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({ "instances": { "antigravity:local": {} } })).unwrap(),
        )
        .unwrap();
        let cleared = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
        assert_eq!(cleared["thread"]["tokenUsage"]["modelContextWindow"], 1_048_576);

        // on_context_settings_changed 应关闭空闲 runtime，避免沿用旧 AGY_CLI_AUTO_COMPACT_OVERRIDE 环境变量。
        assert!(ag.runtimes.lock().await.contains_key("antigravity-audit"));
        ag.on_context_settings_changed("antigravity:local").await;
        assert!(!ag.runtimes.lock().await.contains_key("antigravity-audit"));
        rt.client.close().await;
    }

    #[tokio::test]
    async fn external_rewind_on_disk_removes_displayed_turn_and_publishes_thread_reverted() {
        // AGY-008：外部 CLI `/rewind` 后重新发送，读取路径必须移除 Elves 已展示的旧轮次，
        // 并按“先 threadReverted、再由调用方 resync”的顺序通知前端（threadReverted 才会清掉前端缓存与已发送展示）。
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let id = "antigravity-audit";
        let logs = dir
            .path()
            .join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let rows = [
            json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:00:00Z","content":"<USER_REQUEST>\n第一轮保留\n</USER_REQUEST>"}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:00:03Z","model":"gemini-4-neon","content":"回答一"}),
            json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:01:00Z","content":"<USER_REQUEST>\n被回退的旧第二轮\n</USER_REQUEST>"}),
            json!({"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:01:03Z","model":"gemini-4-neon","content":"旧回答"}),
            json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:10:00Z","content":"<USER_REQUEST>\n回退后的新第二轮\n</USER_REQUEST>"}),
            json!({"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:10:03Z","model":"gemini-4-neon","content":"新回答"}),
        ];
        std::fs::write(
            logs.join("transcript_full.jsonl"),
            format!(
                "{}\n",
                rows.iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        )
        .unwrap();
        let ts = |s: &str| {
            u64::try_from(
                chrono::DateTime::parse_from_rfc3339(s)
                    .unwrap()
                    .timestamp_millis(),
            )
            .unwrap()
        };
        let old_head;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(id).unwrap();
            c.discovered = false;
            c.history_loaded = true;
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.turns = vec![
                managed_saved_turn(
                    "agy-turn-1",
                    "第一轮保留",
                    "2026-12-02T00:00:00Z",
                    "2026-12-02T00:00:05Z",
                ),
                managed_saved_turn(
                    "agy-turn-2",
                    "被回退的旧第二轮",
                    "2026-12-02T00:01:00Z",
                    "2026-12-02T00:01:05Z",
                ),
            ]
            .into();
            c.updated_at = ts("2026-12-02T00:01:05Z");
            old_head = c.edit_history_head.clone();
        }
        ag.published_events.lock().unwrap().clear();
        let c0 = ag.conversation(id).await.unwrap();
        assert!(
            ag.sync_local_transcript_from_root(id, c0, dir.path().to_path_buf())
                .await
        );
        let c1 = ag.conversation(id).await.unwrap();
        assert_eq!(turn_user_texts(&c1), ["第一轮保留", "回退后的新第二轮"]);
        assert_eq!(c1.turns[0]["id"], "agy-turn-1");
        assert_ne!(c1.edit_history_head, old_head);
        let reverted_events = ag
            .published_events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["method"] == "remote/threadReverted" && e["params"]["threadId"] == id)
            .count();
        assert_eq!(reverted_events, 1, "回退只通知一次，且必须在落盘之后发出");

        // 同一份转录再读一遍：不再重复通知。
        ag.published_events.lock().unwrap().clear();
        let c2 = ag.conversation(id).await.unwrap();
        ag.sync_local_transcript_from_root(id, c2, dir.path().to_path_buf())
            .await;
        assert!(
            !ag.published_events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["method"] == "remote/threadReverted"),
            "已稳定的会话不得重复发 threadReverted"
        );
        rt.client.close().await;
    }

    #[tokio::test]
    async fn managed_session_appends_and_updates_external_cli_turns_preserving_managed_prefix() {
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let id = "antigravity-audit";
        let logs = dir
            .path()
            .join("antigravity-cli/brain/audit/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let path = logs.join("transcript_full.jsonl");

        // 构造真实混合场景：第 1 轮含引导消息，第 2 轮重复同一文本且失败，第 3 轮普通完成，之后在外部 CLI 续聊 2 轮。
        let rows_v1 = [
            json!({"step_index":10,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:20:00Z","content":"<USER_REQUEST>\n安装程序优化\n</USER_REQUEST>"}),
            json!({"step_index":11,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T02:20:05Z","model":"gemini-4-neon","content":"处理中"}),
            json!({"step_index":12,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:30:05Z","content":"<USER_REQUEST>\n离线升级\n</USER_REQUEST>"}),
            json!({"step_index":13,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:30:18Z","content":"<USER_REQUEST>\n离线升级\n</USER_REQUEST>"}),
            json!({"step_index":14,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:36:23Z","content":"<USER_REQUEST>\n给我命令行\n</USER_REQUEST>"}),
            json!({"step_index":15,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T02:36:52Z","model":"gemini-4-neon","content":"agy --resume audit"}),
            json!({"step_index":20,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:38:05Z","content":"<USER_REQUEST>\n可以继续了\n</USER_REQUEST>"}),
            json!({"step_index":21,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T02:38:10Z","model":"gemini-4-neon","content":"命令行第一步完成"}),
            json!({"step_index":30,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:13:46Z","content":"<USER_REQUEST>\n完成了吗\n</USER_REQUEST>"}),
            json!({"step_index":31,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:13:50Z","model":"gemini-4-neon","input_tokens":100,"cache_read_tokens":200,"output_tokens":50,"content":"已完成"}),
        ];
        std::fs::write(
            &path,
            format!(
                "{}\n",
                rows_v1.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
            ),
        )
        .unwrap();
        let (_, mtime_v1, len_v1) = local_store::find_local_transcript_file(dir.path(), "audit").unwrap();

        let ts = |s: &str| {
            u64::try_from(chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis())
                .unwrap()
        };
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(id).unwrap();
            c.discovered = false;
            c.history_loaded = true;
            // 模拟旧版 v4 已缓存当前文件的 mtime/len 但尚未补回外部轮次的状态，验证版本升级会自动回补。
            c.local_projection_version = 4;
            c.local_transcript_mtime_ms = mtime_v1;
            c.local_transcript_len = len_v1;
            c.updated_at = ts("2026-12-01T02:37:04Z");
            c.edit_history_head = "agy-head-3".into();
            c.turns = vec![
                json!({
                    "id": "agy-turn-1",
                    "status": "interrupted",
                    "turnStartedAtMs": ts("2026-12-01T02:20:00Z") + 200,
                    "turnCompletedAtMs": ts("2026-12-01T02:30:10Z"),
                    "items": [
                        {"id":"agy-turn-1-user","type":"userMessage","sentAtMs":ts("2026-12-01T02:20:00Z") + 200,"content":[{"type":"text","text":"安装程序优化"}]},
                        {"id":"agy-turn-1-steer-1","type":"userMessage","sentAtMs":ts("2026-12-01T02:28:00Z"),"content":[{"type":"text","text":"离线升级"}]}
                    ]
                }),
                json!({
                    "id": "agy-turn-2",
                    "status": "failed",
                    "turnStartedAtMs": ts("2026-12-01T02:30:18Z") + 500,
                    "turnCompletedAtMs": ts("2026-12-01T02:32:59Z"),
                    "error": {"source":"antigravity","nativeMessage":"ACP exited"},
                    "items": [
                        {"id":"agy-turn-2-user","type":"userMessage","sentAtMs":ts("2026-12-01T02:30:18Z") + 500,"content":[{"type":"text","text":"离线升级"}]}
                    ]
                }),
                json!({
                    "id": "agy-turn-3",
                    "status": "completed",
                    "turnStartedAtMs": ts("2026-12-01T02:36:22Z") + 900,
                    "turnCompletedAtMs": ts("2026-12-01T02:37:04Z"),
                    "items": [
                        {"id":"agy-turn-3-user","type":"userMessage","sentAtMs":ts("2026-12-01T02:36:22Z") + 900,"content":[{"type":"text","text":"给我命令行"}]},
                        {"id":"agy-turn-3-msg","type":"agentMessage","text":"agy --resume audit"}
                    ]
                }),
            ].into();
        }

        assert!(ag.runtimes.lock().await.contains_key(id));
        let c0 = ag.conversation(id).await.unwrap();
        let synced = ag.sync_local_transcript_from_root(id, c0, dir.path().to_path_buf()).await;
        assert!(synced, "v4 缓存升级到 v5 后必须触发重读并补回外部轮次");
        assert!(
            !ag.runtimes.lock().await.contains_key(id),
            "外部新增轮次后应关闭旧的空闲 ACP runtime"
        );
        let c1 = ag.conversation(id).await.unwrap();
        assert_eq!(c1.turns.len(), 5, "3 条托管轮次 + 2 条 CLI 新增轮次");
        assert_eq!(c1.turns[0]["id"], "agy-turn-1");
        assert_eq!(c1.turns[1]["id"], "agy-turn-2");
        assert_eq!(c1.turns[1]["error"]["nativeMessage"], "ACP exited", "保留原有托管错误");
        assert_eq!(c1.turns[2]["id"], "agy-turn-3");
        assert_eq!(c1.turns[3]["id"], "agy-local-turn-20");
        assert_eq!(c1.turns[4]["id"], "agy-local-turn-30");
        assert_eq!(c1.updated_at, ts("2026-12-01T04:13:50Z"));
        assert_ne!(c1.edit_history_head, "agy-head-3");

        // 外部 CLI 在 step 30 继续补充回复并新增 step 40：尾部应就地更新并继续追加。
        let mut rows_v2 = rows_v1.to_vec();
        rows_v2.push(json!({"step_index":32,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:14:10Z","model":"gemini-4-neon","content":"补充说明"}));
        rows_v2.push(json!({"step_index":40,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:15:00Z","content":"<USER_REQUEST>\n再查一次\n</USER_REQUEST>"}));
        rows_v2.push(json!({"step_index":41,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:15:05Z","model":"gemini-4-neon","content":"核对完毕"}));
        std::fs::write(
            &path,
            format!(
                "{}\n",
                rows_v2.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
            ),
        )
        .unwrap();
        let synced2 = ag.sync_local_transcript_from_root(id, c1, dir.path().to_path_buf()).await;
        assert!(synced2);
        let c2 = ag.conversation(id).await.unwrap();
        assert_eq!(c2.turns.len(), 6);
        assert_eq!(c2.turns[4]["id"], "agy-local-turn-30");
        assert!(
            c2.turns[4]["items"].as_array().unwrap().iter().any(|i| i["text"] == "补充说明"),
            "尾部未完结的外部轮次应同步最新追加回复"
        );
        assert_eq!(c2.turns[5]["id"], "agy-local-turn-40");
        assert_eq!(c2.updated_at, ts("2026-12-01T04:15:05Z"));

        // 交替执行：回到 Elves 发托管轮 agy-turn-4，随后又去 CLI 续聊 step 60。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(id).unwrap();
            c.turns.push(json!({
                "id": "agy-turn-4",
                "status": "completed",
                "turnStartedAtMs": ts("2026-12-01T04:16:00Z"),
                "turnCompletedAtMs": ts("2026-12-01T04:16:10Z"),
                "items": [
                    {"id":"agy-turn-4-user","type":"userMessage","sentAtMs":ts("2026-12-01T04:16:00Z"),"content":[{"type":"text","text":"Elves 接回"}]},
                    {"id":"agy-turn-4-msg","type":"agentMessage","text":"已接回"}
                ]
            }));
        }
        let mut rows_v3 = rows_v2;
        rows_v3.push(json!({"step_index":50,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:16:00Z","content":"<USER_REQUEST>\nElves 接回\n</USER_REQUEST>"}));
        rows_v3.push(json!({"step_index":51,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:16:09Z","model":"gemini-4-neon","content":"已接回"}));
        rows_v3.push(json!({"step_index":60,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:18:00Z","content":"<USER_REQUEST>\n又去命令行了\n</USER_REQUEST>"}));
        rows_v3.push(json!({"step_index":61,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:18:06Z","model":"gemini-4-neon","content":"命令行再续"}));
        std::fs::write(
            &path,
            format!(
                "{}\n",
                rows_v3.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
            ),
        )
        .unwrap();
        let c3_before = ag.conversation(id).await.unwrap();
        assert!(ag.sync_local_transcript_from_root(id, c3_before, dir.path().to_path_buf()).await);
        let c3 = ag.conversation(id).await.unwrap();
        let ids: Vec<&str> = c3
            .turns
            .iter()
            .filter_map(|t| t["id"].as_str())
            .collect();
        assert_eq!(
            ids,
            vec![
                "agy-turn-1",
                "agy-turn-2",
                "agy-turn-3",
                "agy-local-turn-20",
                "agy-local-turn-30",
                "agy-local-turn-40",
                "agy-turn-4",
                "agy-local-turn-60",
            ]
        );
        rt.client.close().await;
    }

    #[test]
    fn sync_local_turns_handles_manual_compact_unflushed_failure_and_inherited_history() {
        let mk_conv = |turns: Vec<Value>, discovered: bool| Conversation {
            backend: antigravity_backend(),
            id: "antigravity-edge".into(),
            native_id: "edge".into(),
            project_id: Value::Null,
            cwd: String::new(),
            linux_cwd: String::new(),
            config: EnvConfig::default(),
            title: String::new(),
            model: String::new(),
            effort: String::new(),
            permission_mode: None,
            permission_revision: 0,
            available_modes: vec![],
            created_at: 1_000,
            updated_at: 1_000,
            pinned: false,
            unread: false,
            deleted: false,
            discovered,
            history_loaded: true,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            edit_history_head: "agy-head-0".into(),
            token_usage: Value::Null,
            goal: Value::Null,
            supports_native_goal: None,
            supports_native_fork: None,
            forked_from: None,
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::default(),
            compaction: json!({"state":"idle"}),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            turns: turns.into(),
        };

        // 1) 已发现会话含手动 /compact（带实测耗时与指定模型），之后在 CLI 续聊一轮。
        let mut compact_conv = mk_conv(
            vec![
                json!({"id":"agy-local-turn-0","status":"completed","createdAt":10_000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"hi"}]}]}),
                json!({"id":"agy-compact-turn-1","status":"completed","turnStartedAtMs":20_000,"turnCompletedAtMs":25_000,"items":[{
                    "id":"c1","type":"contextCompaction","source":"manual","durationMs":5000,
                    "compactionDurationSource":"observed","compactionModel":"gemini-4-flash","compactionModelSource":"specified"
                }]}),
            ],
            true,
        );
        let parsed_after_compact = vec![
            json!({"id":"agy-local-turn-0","status":"completed","createdAt":10_000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"hi"}]}]}),
            json!({"id":"agy-local-compact-turn-3","status":"completed","createdAt":20_000,"turnStartedAtMs":20_000,"items":[{"id":"lc3","type":"contextCompaction","source":"manual"}]}),
            json!({"id":"agy-local-turn-5","status":"completed","createdAt":30_000,"turnStartedAtMs":30_000,"completedAt":31_000,"items":[{"id":"u5","type":"userMessage","content":[{"type":"text","text":"CLI 续聊"}]}]}),
        ];
        let out = compact_conv.sync_local_turns(parsed_after_compact, &[]);
        assert!(out.tail_changed);
        assert_eq!(out.latest_external_at_ms, 31_000);
        assert_eq!(compact_conv.turns.len(), 3);
        assert_eq!(compact_conv.turns[1]["id"], "agy-compact-turn-1");
        assert_eq!(compact_conv.turns[1]["items"][0]["durationMs"], 5000);
        assert_eq!(compact_conv.turns[2]["id"], "agy-local-turn-5");

        // 2) 末轮 429 拒绝未落盘（且带重启收尾写入的更晚 item.completedAtMs）：未续聊不重复追加，之后 CLI 续聊仅追加晚于水线的新轮。
        let mut failed_conv = mk_conv(
            vec![
                json!({"id":"agy-turn-1","status":"completed","turnStartedAtMs":10_000,"turnCompletedAtMs":12_000,"items":[{"id":"u1","type":"userMessage","sentAtMs":10_000,"content":[{"type":"text","text":"第一轮"}]}]}),
                json!({"id":"agy-turn-2","status":"failed","turnStartedAtMs":20_000,"turnCompletedAtMs":21_000,"error":{"nativeMessage":"RESOURCE_EXHAUSTED"},"items":[{"id":"tool","type":"commandExecution","completedAtMs":99_000}]}),
            ],
            false,
        );
        let only_old = vec![
            json!({"id":"agy-local-turn-1","status":"completed","createdAt":10_000,"turnStartedAtMs":10_000,"items":[{"id":"u1","type":"userMessage","content":[{"type":"text","text":"第一轮"}]}]}),
        ];
        assert!(!failed_conv.sync_local_turns(only_old.clone(), &[]).tail_changed);
        assert_eq!(failed_conv.turns.len(), 2);

        let mut with_cli = only_old;
        with_cli.push(json!({"id":"agy-local-turn-8","status":"completed","createdAt":30_000,"turnStartedAtMs":30_000,"completedAt":32_000,"items":[{"id":"u8","type":"userMessage","content":[{"type":"text","text":"CLI 新轮"}]}]}));
        let out2 = failed_conv.sync_local_turns(with_cli, &[]);
        assert!(out2.tail_changed);
        assert_eq!(failed_conv.turns.len(), 3);
        assert_eq!(failed_conv.turns[1]["error"]["nativeMessage"], "RESOURCE_EXHAUSTED");
        assert_eq!(failed_conv.turns[2]["id"], "agy-local-turn-8");

        // 3) 历史编辑后（仅含继承旧轮次 + 新原生会话 1 轮托管），新原生会话经 CLI 续聊只追加新轮，不破坏继承历史。
        let mut edited_conv = mk_conv(
            vec![
                json!({"id":"agy-turn-old","status":"completed","_agyInheritedHistory":true,"turnStartedAtMs":50_000,"items":[{"id":"uo","type":"userMessage","sentAtMs":50_000,"content":[{"type":"text","text":"旧历史"}]}]}),
                json!({"id":"agy-turn-edited","status":"completed","turnStartedAtMs":60_000,"turnCompletedAtMs":62_000,"items":[{"id":"ue","type":"userMessage","sentAtMs":60_000,"content":[{"type":"text","text":"编辑后发送"}]}]}),
            ],
            false,
        );
        let new_native_parsed = vec![
            json!({"id":"agy-local-turn-0","status":"completed","createdAt":60_000,"turnStartedAtMs":60_000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"编辑后发送"}]}]}),
            json!({"id":"agy-local-turn-2","status":"completed","createdAt":70_000,"turnStartedAtMs":70_000,"completedAt":72_000,"items":[{"id":"u2","type":"userMessage","content":[{"type":"text","text":"新原生 CLI 续聊"}]}]}),
        ];
        assert!(edited_conv.sync_local_turns(new_native_parsed, &[]).tail_changed);
        assert_eq!(edited_conv.turns.len(), 3);
        assert_eq!(edited_conv.turns[0]["id"], "agy-turn-old");
        assert_eq!(edited_conv.turns[1]["id"], "agy-turn-edited");
        assert_eq!(edited_conv.turns[2]["id"], "agy-local-turn-2");
    }

    /// AGY-008：用真实解析器处理含 `/rewind` 的转录，再按真实调用口径合并到已保存会话。
    fn rewind_sync_conversation(turns: Vec<Value>, discovered: bool) -> Conversation {
        Conversation {
            backend: antigravity_backend(),
            id: "antigravity-rewind".into(),
            native_id: "rewind".into(),
            project_id: Value::Null,
            cwd: String::new(),
            linux_cwd: String::new(),
            config: EnvConfig::default(),
            title: String::new(),
            model: String::new(),
            effort: String::new(),
            permission_mode: None,
            permission_revision: 0,
            available_modes: vec![],
            created_at: 1_000,
            updated_at: 1_000,
            pinned: false,
            unread: false,
            deleted: false,
            discovered,
            history_loaded: true,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            edit_history_head: "agy-head-0".into(),
            token_usage: Value::Null,
            goal: Value::Null,
            supports_native_goal: None,
            supports_native_fork: None,
            forked_from: None,
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::default(),
            compaction: json!({"state":"idle"}),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            turns: turns.into(),
        }
    }

    fn rewind_transcript(rows: &[(u64, &str, &str, &str)]) -> local_store::LocalTranscript {
        let text = rows
            .iter()
            .map(|(step, ty, ts, content)| {
                let user = *ty == "USER_INPUT";
                serde_json::to_string(&json!({
                    "step_index": step,
                    "source": if user { "USER_EXPLICIT" } else { "MODEL" },
                    "type": ty, "status": "DONE", "created_at": ts,
                    "content": if user {
                        format!("<USER_REQUEST>\n{content}\n</USER_REQUEST>")
                    } else {
                        (*content).to_owned()
                    },
                }))
                .unwrap()
            })
            .collect::<Vec<_>>()
            .join("\n");
        local_store::parse_transcript_jsonl(&text, "rewind")
    }

    fn rfc_ms(ts: &str) -> u64 {
        u64::try_from(
            chrono::DateTime::parse_from_rfc3339(ts)
                .unwrap()
                .timestamp_millis(),
        )
        .unwrap()
    }

    fn managed_saved_turn(id: &str, text: &str, started: &str, completed: &str) -> Value {
        json!({
            "id": id, "status": "completed",
            "turnStartedAtMs": rfc_ms(started), "turnCompletedAtMs": rfc_ms(completed),
            "items": [{
                "id": format!("{id}-user"), "type": "userMessage", "sentAtMs": rfc_ms(started),
                "content": [{"type": "text", "text": text}]
            }]
        })
    }

    fn turn_user_texts(conv: &Conversation) -> Vec<String> {
        conv.turns
            .iter()
            .map(|turn| parsed_turn_user_text(turn).unwrap_or_default())
            .collect()
    }

    fn sync_parsed(
        conv: &mut Conversation,
        parsed: local_store::LocalTranscript,
    ) -> SyncLocalTurnsOutcome {
        conv.sync_local_turns_with_spawns(
            parsed.turns,
            &parsed.checkpoints,
            &parsed.subagent_spawns,
            &parsed.rewound_turns,
        )
    }

    #[test]
    fn external_rewind_retires_displayed_managed_turn_and_appends_new_branch() {
        // 复现事故形态：Elves 托管会话的第二轮被外部 CLI `/rewind` 回退并改写。
        let mut conv = rewind_sync_conversation(
            vec![
                managed_saved_turn(
                    "agy-turn-1",
                    "第一轮保留",
                    "2026-12-02T00:00:00Z",
                    "2026-12-02T00:00:05Z",
                ),
                managed_saved_turn(
                    "agy-turn-2",
                    "被回退的旧第二轮",
                    "2026-12-02T00:01:00Z",
                    "2026-12-02T00:01:05Z",
                ),
            ],
            false,
        );
        // 真实事故里旧托管轮次带 `_acpUsage.lastStepIndex`：旧逻辑靠它把旧轮次兜底匹配到新分支，外部新轮次因此一直追加不进来。
        conv.turns[0]["_acpUsage"] = json!({"lastStepIndex": 1});
        conv.turns[1]["_acpUsage"] = json!({"lastStepIndex": 3});
        let parsed = rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:01:00Z", "被回退的旧第二轮"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
            (2, "USER_INPUT", "2026-12-02T00:10:00Z", "回退后的新第二轮"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
        ]);
        let old_head = conv.edit_history_head.clone();
        let outcome = sync_parsed(&mut conv, parsed);
        assert!(outcome.reverted && outcome.tail_changed);
        assert_eq!(turn_user_texts(&conv), ["第一轮保留", "回退后的新第二轮"]);
        assert_eq!(
            conv.turns[0]["id"], "agy-turn-1",
            "未被回退的托管轮次必须原样保留"
        );
        assert_ne!(
            conv.edit_history_head, old_head,
            "回退后历史头必须换成新的唯一值"
        );

        // 再次读到同一份转录：已稳定，不再重复判定为回退。
        let again = rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:01:00Z", "被回退的旧第二轮"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
            (2, "USER_INPUT", "2026-12-02T00:10:00Z", "回退后的新第二轮"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
        ]);
        let head_after = conv.edit_history_head.clone();
        let outcome = sync_parsed(&mut conv, again);
        assert!(!outcome.reverted && !outcome.tail_changed);
        assert_eq!(conv.edit_history_head, head_after);
        assert_eq!(turn_user_texts(&conv), ["第一轮保留", "回退后的新第二轮"]);
    }

    #[test]
    fn external_rewind_with_same_text_resent_still_retires_old_turn() {
        // 回退后重新发送同一句话：旧轮次靠时间窗口与新轮次区分，不能因为文本相同而被误当成同一轮保留。
        let mut conv = rewind_sync_conversation(
            vec![
                managed_saved_turn(
                    "agy-turn-1",
                    "第一轮保留",
                    "2026-12-02T00:00:00Z",
                    "2026-12-02T00:00:05Z",
                ),
                managed_saved_turn(
                    "agy-turn-2",
                    "同一句话",
                    "2026-12-02T00:01:00Z",
                    "2026-12-02T00:01:05Z",
                ),
            ],
            false,
        );
        let parsed = rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:01:00Z", "同一句话"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
            (2, "USER_INPUT", "2026-12-02T00:10:00Z", "同一句话"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
        ]);
        let outcome = sync_parsed(&mut conv, parsed);
        assert!(outcome.reverted);
        assert_eq!(conv.turns.len(), 2);
        assert_eq!(conv.turns[0]["id"], "agy-turn-1");
        assert_eq!(
            conv.turns[1]["id"], "agy-local-turn-2",
            "旧托管轮次被新的原生轮次接替"
        );
        assert_eq!(
            turn_start_ms(&conv.turns[1]),
            rfc_ms("2026-12-02T00:10:00Z")
        );
    }

    #[test]
    fn external_rewind_keeps_running_and_inherited_turns_and_plain_appends() {
        // 正在执行的轮次即使内容出现在失效分支中也不移除；继承历史轮次不属于当前转录，永不移除。
        let mut conv = rewind_sync_conversation(
            vec![
                json!({"id":"agy-turn-old","status":"completed","_agyInheritedHistory":true,"turnStartedAtMs":rfc_ms("2026-11-30T00:00:00Z"),"items":[{"id":"uo","type":"userMessage","sentAtMs":rfc_ms("2026-11-30T00:00:00Z"),"content":[{"type":"text","text":"旧历史"}]}]}),
                managed_saved_turn(
                    "agy-turn-1",
                    "第一轮保留",
                    "2026-12-02T00:00:00Z",
                    "2026-12-02T00:00:05Z",
                ),
                managed_saved_turn(
                    "agy-turn-2",
                    "执行中的轮次",
                    "2026-12-02T00:01:00Z",
                    "2026-12-02T00:01:05Z",
                ),
            ],
            false,
        );
        conv.active_turn_id = Some("agy-turn-2".into());
        let parsed = rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:01:00Z", "执行中的轮次"),
            (2, "USER_INPUT", "2026-12-02T00:10:00Z", "另一边的新输入"),
        ]);
        let outcome = sync_parsed(&mut conv, parsed);
        assert!(!outcome.reverted, "正在执行的轮次不得被移除");
        assert!(conv.turns.iter().any(|t| t["id"] == "agy-turn-old"));
        assert!(conv.turns.iter().any(|t| t["id"] == "agy-turn-2"));

        // 没有 `/rewind` 的普通外部续聊：已保存轮次一个不少，只追加新轮。
        let mut plain = rewind_sync_conversation(
            vec![managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            )],
            false,
        );
        let outcome = sync_parsed(
            &mut plain,
            rewind_transcript(&[
                (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
                (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
                (2, "USER_INPUT", "2026-12-02T00:10:00Z", "外部续聊"),
            ]),
        );
        assert!(!outcome.reverted && outcome.tail_changed);
        assert_eq!(turn_user_texts(&plain), ["第一轮保留", "外部续聊"]);
    }

    #[test]
    fn external_rewind_replaces_longer_external_tail_without_shrink_guard() {
        // 已展示的尾部含多个外部轮次：回退后新分支更短，也必须以新分支为准，而不是被“不得缩短”保护拦下。
        let mut conv = rewind_sync_conversation(
            vec![managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            )],
            false,
        );
        let before = rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:05:00Z", "外部旧二"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:05:03Z", "答二"),
            (4, "USER_INPUT", "2026-12-02T00:06:00Z", "外部旧三"),
            (5, "PLANNER_RESPONSE", "2026-12-02T00:06:03Z", "答三"),
        ]);
        assert!(sync_parsed(&mut conv, before).tail_changed);
        assert_eq!(
            turn_user_texts(&conv),
            ["第一轮保留", "外部旧二", "外部旧三"]
        );

        let after = rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:05:00Z", "外部旧二"),
            (3, "PLANNER_RESPONSE", "2026-12-02T00:05:03Z", "答二"),
            (4, "USER_INPUT", "2026-12-02T00:06:00Z", "外部旧三"),
            (5, "PLANNER_RESPONSE", "2026-12-02T00:06:03Z", "答三"),
            (
                2,
                "USER_INPUT",
                "2026-12-02T00:20:00Z",
                "回退到第二轮后的新输入",
            ),
        ]);
        let outcome = sync_parsed(&mut conv, after);
        assert!(outcome.reverted);
        assert_eq!(
            turn_user_texts(&conv),
            ["第一轮保留", "回退到第二轮后的新输入"]
        );
    }

    #[test]
    fn merge_discovered_session_updates_idle_managed_updated_at_only_with_native_timestamp() {
        let config = EnvConfig::default();
        let mut saved = SavedStore::default();
        assert!(Antigravity::merge_discovered_session(
            &mut saved,
            &config,
            &discovery_entry("managed-ext", "2026-12-01T02:00:00Z"),
            &json!({})
        ));
        let c = saved.conversations.get_mut("antigravity-managed-ext").unwrap();
        c.discovered = false;
        let base_updated = c.updated_at;

        // 缺少原生 updatedAt 时不得用当前时间推进已有托管会话。
        assert!(!Antigravity::merge_discovered_session(
            &mut saved,
            &config,
            &json!({"sessionId":"managed-ext","cwd":"/work/project","title":"原生标题"}),
            &json!({})
        ));
        assert_eq!(saved.conversations["antigravity-managed-ext"].updated_at, base_updated);

        // 正在 Elves 执行中时不被外部列表推进。
        saved.conversations.get_mut("antigravity-managed-ext").unwrap().active_turn_id = Some("agy-turn-live".into());
        assert!(!Antigravity::merge_discovered_session(
            &mut saved,
            &config,
            &discovery_entry("managed-ext", "2026-12-01T04:00:00Z"),
            &json!({})
        ));
        assert_eq!(saved.conversations["antigravity-managed-ext"].updated_at, base_updated);

        // 空闲托管会话收到明确更晚的原生 updatedAt 时推进排序时间。
        saved.conversations.get_mut("antigravity-managed-ext").unwrap().active_turn_id = None;
        assert!(Antigravity::merge_discovered_session(
            &mut saved,
            &config,
            &discovery_entry("managed-ext", "2026-12-01T04:00:00Z"),
            &json!({})
        ));
        assert!(saved.conversations["antigravity-managed-ext"].updated_at > base_updated);
    }

    #[tokio::test]
    async fn history_turn_items_scope_returns_single_turn_and_validates_cursor() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let id = "antigravity-audit";
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(id).unwrap();
            c.turns = vec![
                json!({
                    "id": "agy-turn-first",
                    "status": "completed",
                    "items": [{
                        "id": "agy-turn-first-user",
                        "type": "userMessage",
                        "content": [{"type": "text", "text": "第一轮"}]
                    }]
                }),
                json!({
                    "id": "agy-turn-image",
                    "status": "interrupted",
                    "items": [{
                        "id": "agy-turn-image-user",
                        "type": "userMessage",
                        "content": [
                            {"type": "text", "text": "这个是什么问题"},
                            {"type": "image", "url": "data:image/png;base64,iVBORw0KGgo="}
                        ]
                    }]
                }),
            ].into();
        }

        let res = ag
            .history_authorized(
                &json!({"threadId": id, "turnId": "agy-turn-image", "itemCursor": null}),
                None,
            )
            .await
            .unwrap();
        assert_eq!(res["scope"], "items");
        assert_eq!(res["threadId"], id);
        assert_eq!(res["turnId"], "agy-turn-image");
        assert_eq!(res["itemsComplete"], true);
        assert!(res["itemsNextCursor"].is_null());
        let items = res["data"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "agy-turn-image-user");
        assert_eq!(items[0]["content"][1]["url"], "data:image/png;base64,iVBORw0KGgo=");

        // 未知轮次、空轮次标识与非空消息游标均明确报错。
        assert!(
            ag.history_authorized(&json!({"threadId": id, "turnId": "missing-turn"}), None)
                .await
                .is_err()
        );
        assert!(
            ag.history_authorized(&json!({"threadId": id, "turnId": ""}), None)
                .await
                .is_err()
        );
        assert!(
            ag.history_authorized(
                &json!({"threadId": id, "turnId": "agy-turn-image", "itemCursor": "cursor-1"}),
                None,
            )
            .await
            .is_err()
        );
        rt.client.close().await;
    }

    #[tokio::test]
    async fn finish_turn_preserves_last_context_usage_instead_of_overwriting_with_turn_cumulative_prompt_usage() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let id = "antigravity-context-preserve-1";
        let turn_id = "agy-turn-1";
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\agy\bin\agy.exe".into(),
        };
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.into(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.into(),
                    native_id: "context-preserve-1".into(),
                    project_id: Value::Null,
                    cwd: r"C:\work".into(),
                    linux_cwd: String::new(),
                    config: cfg,
                    title: "上下文保护测试".into(),
                    model: "gemini-4-neon".into(),
                    effort: "xhigh".into(),
                    permission_mode: Some("bypassPermissions".into()),
                    permission_revision: 1,
                    available_modes: vec!["default".into(), "bypassPermissions".into()],
                    created_at: 1,
                    updated_at: 1,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: "agy-head-1".into(),
                    token_usage: json!({
                        "last": { "totalTokens": 349_666 },
                        "total": { "totalTokens": 349_666 },
                        "modelContextWindow": 1_048_576,
                        "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
                    }),
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: Some(turn_id.into()),
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": turn_id,
                        "status": "inProgress",
                        "turnStartedAtMs": 1_000,
                        "items": [{
                            "id": "u1",
                            "type": "userMessage",
                            "content": [{"type": "text", "text": "五步任务"}]
                        }]
                    })].into(),
                },
            );
        }

        // 模拟多步轮次结束：PromptResponse.usage 返回整轮 5 步总和 1,727,496（不含 used/size）。
        ag.finish_turn(
            id,
            turn_id,
            Ok(json!({
                "stopReason": "end_turn",
                "usage": {
                    "inputTokens": 14_023,
                    "cachedReadTokens": 1_707_895,
                    "outputTokens": 5_578,
                    "totalTokens": 1_727_496
                }
            })),
        )
        .await;

        let conv = ag.conversation(id).await.unwrap();
        assert_eq!(
            conv.token_usage["last"]["totalTokens"], 349_666,
            "整轮累计 PromptResponse.usage 不得覆盖最后一次请求上下文占用"
        );
        assert_eq!(conv.token_usage["modelContextWindow"], 1_048_576);
        assert_eq!(
            conv.turns[0]["_acpUsage"]["totalTokens"], 1_727_496,
            "底栏累计统计仍须保留完整整轮 PromptResponse.usage"
        );
    }

    #[tokio::test]
    async fn session_metrics_syncs_context_usage_when_idle_and_skips_when_active_or_post_checkpoint() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini");
        let native_id = "context-poll-sync-1";
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join(native_id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_path = logs_dir.join("transcript.jsonl");
        std::fs::write(
            &transcript_path,
            concat!(
                "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"2026-12-01T04:00:00Z\",\"content\":\"hi\"}\n",
                "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"2026-12-01T04:00:01Z\",\"model\":\"gemini-4-neon-xhigh\",\"input_tokens\":100,\"cache_read_tokens\":200,\"output_tokens\":50}\n",
                "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":2,\"created_at\":\"2026-12-01T04:00:05Z\",\"model\":\"gemini-4-neon-xhigh\",\"input_tokens\":200,\"cache_read_tokens\":300,\"output_tokens\":60}\n"
            ),
        )
        .unwrap();

        let ag = Antigravity::new(dir.path()).unwrap();
        let id = "antigravity-context-poll-sync-1";
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\agy\bin\agy.exe".into(),
        };
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.into(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.into(),
                    native_id: native_id.into(),
                    project_id: Value::Null,
                    cwd: r"C:\work".into(),
                    linux_cwd: String::new(),
                    config: cfg,
                    title: "转录同步测试".into(),
                    model: "gemini-4-neon".into(),
                    effort: "xhigh".into(),
                    permission_mode: Some("default".into()),
                    permission_revision: 1,
                    available_modes: vec!["default".into()],
                    created_at: 1,
                    updated_at: 1,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: "agy-head-1".into(),
                    token_usage: json!({
                        "last": { "totalTokens": 999 },
                        "modelContextWindow": 1_048_576,
                        "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
                    }),
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: Some("agy-turn-active".into()),
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": "agy-turn-active",
                        "status": "inProgress",
                        "turnStartedAtMs": 1_000,
                        "items": []
                    })].into(),
                },
            );
        }

        // 1) Elves 托管执行中：统计轮询不能用滞后的本地转录覆写实时 ACP usage_update（999）。
        let active_conv = ag.conversation(id).await.unwrap();
        let _ = ag
            .session_metrics_from_root(active_conv, Some(gemini_root.clone()))
            .await
            .unwrap();
        assert_eq!(ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"], 999);

        // 2) 空闲/外部推进状态：统计轮询同步最新末步单次占用（560，而非两步之和 910），且保留原生窗口来源。
        {
            let mut saved = ag.saved.lock().await;
            let conv = saved.conversations.get_mut(id).unwrap();
            conv.active_turn_id = None;
            conv.turns[0]["status"] = json!("completed");
        }
        let idle_conv = ag.conversation(id).await.unwrap();
        let _ = ag
            .session_metrics_from_root(idle_conv, Some(gemini_root.clone()))
            .await
            .unwrap();
        let synced = ag.conversation(id).await.unwrap();
        assert_eq!(synced.token_usage["last"]["totalTokens"], 560);
        assert_eq!(synced.token_usage["modelContextWindow"], 1_048_576);
        assert_eq!(synced.token_usage["modelContextWindowSource"]["kind"], "native");

        // 3) 末步之后紧跟自动压缩 CHECKPOINT 且尚未落盘下一步骤时，不拿压缩前步骤覆写已缩小的上下文。
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().append(true).open(&transcript_path).unwrap();
            writeln!(
                f,
                "{{\"type\":\"CHECKPOINT\",\"source\":\"SYSTEM\",\"status\":\"DONE\",\"step_index\":3,\"created_at\":\"2026-12-01T04:00:10Z\",\"content\":\"# Resuming from a compaction\"}}"
            )
            .unwrap();
            let mut saved = ag.saved.lock().await;
            let conv = saved.conversations.get_mut(id).unwrap();
            conv.token_usage["last"]["totalTokens"] = json!(24_000);
            conv.observed_usage_step = None;
        }
        let post_cp_conv = ag.conversation(id).await.unwrap();
        let _ = ag
            .session_metrics_from_root(post_cp_conv, Some(gemini_root))
            .await
            .unwrap();
        assert_eq!(
            ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"],
            24_000,
            "自动压缩检查点之后尚无新模型调用时，不得把上下文回退到压缩前步数"
        );
    }

    #[tokio::test]
    async fn agy_displayed_turn_projects_real_timestamps_and_skips_streaming_or_replay() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let id = "antigravity-ts-display";
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.to_owned(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.to_owned(),
                    native_id: "native-ts-display".to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: EnvConfig {
                        distribution: String::new(),
                        user: String::new(),
                        executable: r"C:\agy\bin\agy.exe".into(),
                    },
                    title: "时间展示测试".to_owned(),
                    model: "gemini-3-pro".to_owned(),
                    effort: String::new(),
                    permission_mode: Some("default".to_owned()),
                    permission_revision: 1,
                    available_modes: vec!["default".to_owned()],
                    created_at: 1_700_000_000_000,
                    updated_at: 1_700_000_010_000,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: String::new(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![].into(),
                },
            );
        }
        let conv = ag.conversation(id).await.unwrap();

        // 1) 流式进行中：用户消息有 sentAtMs，流式 agentMessage 不提前投影 sentAtMs。
        let streaming = conv.displayed_turn(&json!({
            "id": "agy-turn-live",
            "status": "inProgress",
            "turnStartedAtMs": 1_700_000_001_000u64,
            "items": [
                { "id": "u-live", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "你好" }] },
                { "id": "a-live", "type": "agentMessage", "status": "inProgress", "startedAtMs": 1_700_000_002_000u64, "text": "正在回复" },
            ]
        }));
        assert_eq!(streaming["items"][0]["sentAtMs"], 1_700_000_001_000u64);
        assert_eq!(streaming["items"][0]["messageMetadata"]["editable"], false);
        assert!(streaming["items"][1].get("sentAtMs").is_none());

        // 2) 旧版已落盘托管轮次（升级前未写 item.sentAtMs）：自动从 startedAtMs / turnCompletedAtMs 恢复；async 保持隐藏。
        let legacy_started = conv.displayed_turn(&json!({
            "id": "agy-turn-legacy-1",
            "status": "completed",
            "turnStartedAtMs": 1_700_000_010_000u64,
            "turnCompletedAtMs": 1_700_000_015_000u64,
            "items": [
                { "id": "u-1", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮次 1" }] },
                { "id": "a-1", "type": "agentMessage", "status": "completed", "startedAtMs": 1_700_000_012_000u64, "text": "有 startedAtMs" },
                { "id": "a-async", "type": "agentMessage", "delivery": "async", "status": "completed", "startedAtMs": 1_700_000_013_000u64, "text": "后台通知" },
            ]
        }));
        assert_eq!(legacy_started["items"][0]["sentAtMs"], 1_700_000_010_000u64);
        assert_eq!(legacy_started["items"][1]["sentAtMs"], 1_700_000_012_000u64);
        assert!(legacy_started["items"][2].get("sentAtMs").is_none());

        let legacy_turn_end = conv.displayed_turn(&json!({
            "id": "agy-turn-legacy-2",
            "status": "completed",
            "turnStartedAtMs": 1_700_000_020_000u64,
            "turnCompletedAtMs": 1_700_000_026_000u64,
            "items": [
                { "id": "u-2", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮次 2" }] },
                { "id": "a-2", "type": "agentMessage", "status": "completed", "text": "仅有轮次完成时间" },
            ]
        }));
        assert_eq!(legacy_turn_end["items"][1]["sentAtMs"], 1_700_000_026_000u64);

        // 3) ACP session/load 无时间戳回放轮次：剥离内部标记且绝不投影伪造时间。
        let replayed_turns = projection::collect_replay_turns(
            &[
                json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "回放问" } }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "回放答" } }),
            ],
            1_799_999_999_000,
        );
        let displayed_replay = conv.displayed_turn(&replayed_turns[0]);
        assert!(displayed_replay.get("_agyReplayedWithoutTimestamps").is_none());
        assert!(displayed_replay["items"][0].get("sentAtMs").is_none());
        assert!(displayed_replay["items"][1].get("sentAtMs").is_none());
    }

    #[tokio::test]
    async fn agy_sidebar_projects_persistent_error_rate_limit_and_exact_waiting_flags() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let id = "antigravity-status-sync";
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\agy\bin\agy.exe".into(),
        };
        let inst_id = cfg.instance_id();
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.to_owned(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.to_owned(),
                    native_id: "native-status-sync".to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: cfg,
                    title: "状态图标测试".to_owned(),
                    model: "gemini-3-pro".to_owned(),
                    effort: String::new(),
                    permission_mode: Some("default".to_owned()),
                    permission_revision: 1,
                    available_modes: vec!["default".to_owned()],
                    created_at: 1_700_000_000_000,
                    updated_at: 1_700_000_010_000,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: String::new(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": "agy-turn-failed",
                        "status": "failed",
                        "turnCompletedAtMs": 1_700_000_010_000u64,
                        "error": {
                            "source": "antigravity",
                            "nativeMessage": "RESOURCE_EXHAUSTED",
                            "message": "Weekly quota exhausted"
                        }
                    })].into(),
                },
            );
        }

        // 1) 空闲失败轮次即使已读，侧栏也持续投影 lastTurnOutcome(rateLimit) 与 priority.attentionState = error。
        let mut sidebar = json!({"recent": [], "pinnedThreads": [], "projects": []});
        ag.merge_sidebar_instances(&mut sidebar, Some(&[inst_id.clone()]))
            .await;
        let row = &sidebar["recent"][0];
        assert_eq!(row["lastTurnOutcome"]["status"], "failed");
        assert_eq!(row["lastTurnOutcome"]["kind"], "rateLimit");
        assert_eq!(row["priority"]["attentionState"], "error");
        assert_eq!(row["priority"]["error"], true);

        // 2) apply_waiting_requests 精确区分问答与审批，未知方法不猜成审批。
        let conv = ag.conversation(id).await.unwrap();
        let mut reply_view = conv.view(true, "audit", None, None);
        assert_eq!(reply_view["status"]["activeFlags"], json!([]));
        apply_waiting_requests(
            &mut reply_view,
            vec![json!({ "method": "item/tool/requestUserInput" })],
        );
        assert_eq!(reply_view["status"]["type"], "waiting");
        assert_eq!(reply_view["status"]["activeFlags"], json!(["waitingOnUserInput"]));
        assert_eq!(reply_view["priority"]["attentionState"], "waiting");

        let mut approval_view = conv.view(true, "audit", None, None);
        apply_waiting_requests(
            &mut approval_view,
            vec![json!({ "method": "item/fileChange/requestApproval" })],
        );
        assert_eq!(approval_view["status"]["activeFlags"], json!(["waitingOnApproval"]));

        // 3) 新一轮运行中时立即清除旧异常标志。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(id).unwrap();
            c.active_turn_id = Some("agy-turn-next".into());
            c.turns.push(json!({ "id": "agy-turn-next", "status": "inProgress" }));
        }
        let mut active_sidebar = json!({"recent": [], "pinnedThreads": [], "projects": []});
        ag.merge_sidebar_instances(&mut active_sidebar, Some(&[inst_id]))
            .await;
        let active_row = &active_sidebar["recent"][0];
        assert!(active_row["lastTurnOutcome"].is_null());
        assert_eq!(active_row["priority"]["attentionState"], "active");
        assert_eq!(active_row["priority"]["error"], false);
    }

    #[tokio::test]
    async fn antigravity_detail_history_fingerprint_and_page_limit() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        // 隔离宿主机真实 ~/.gemini 目录，避免测试触及开发者本机数据。
        *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
        let id = "agy-12345678-1234-4123-8123-123456789abc";
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: r"C:\agy\bin\agy.exe".into(),
        };
        let turns: Vec<Value> = (1..=6)
            .map(|i| {
                json!({
                    "id": format!("agy-turn-{i}"),
                    "status": "completed",
                    "items": [
                        {
                            "id": format!("agy-user-{i}"),
                            "type": "userMessage",
                            "status": "completed",
                            "content": [{ "type": "text", "text": format!("问题 {i}") }]
                        },
                        {
                            "id": format!("agy-msg-{i}"),
                            "type": "agentMessage",
                            "status": "completed",
                            "text": format!("回复 {i}")
                        }
                    ]
                })
            })
            .collect();
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.to_owned(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.to_owned(),
                    native_id: "12345678-1234-4123-8123-123456789abc".to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: cfg,
                    title: "指纹与轻分页测试".to_owned(),
                    model: "gemini-4-neon".to_owned(),
                    effort: "high".to_owned(),
                    permission_mode: Some("default".to_owned()),
                    permission_revision: 1,
                    available_modes: vec!["default".to_owned()],
                    created_at: 1_700_000_000_000,
                    updated_at: 1_700_000_060_000,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: String::new(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: turns.into(),
                },
            );
        }

        // 1) detail_authorized 返回与展示出口对齐的完整 historyFingerprint（含 UTF-16 长度与非终态计数）
        let detail = ag.detail_authorized(id, None).await.unwrap();
        let fp = &detail["thread"]["historyFingerprint"];
        assert_eq!(fp["turnCount"], 6);
        assert_eq!(fp["latestTurnId"], "agy-turn-6");
        assert_eq!(fp["latestTurnStatus"], "completed");
        assert_eq!(fp["latestItemCount"], 2);
        assert_eq!(fp["latestItemId"], "agy-msg-6");
        assert_eq!(fp["latestItemStatus"], "completed");
        assert_eq!(fp["incompleteItemCount"], 0);
        assert_eq!(fp["latestItemContentLen"], "回复 6".encode_utf16().count());
        assert_eq!(fp["truncatable"], false);

        // 2) history_authorized 首屏 limit=4 返回最近 4 轮且游标衔接剩余 2 轮；非法 limit 返回 400
        let first = ag
            .history_authorized(&json!({ "threadId": id, "cursor": Value::Null, "limit": 4 }), None)
            .await
            .unwrap();
        let first_ids: Vec<&str> = first["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(first_ids, vec!["agy-turn-6", "agy-turn-5", "agy-turn-4", "agy-turn-3"]);
        assert_eq!(first["nextCursor"], "2");

        let second = ag
            .history_authorized(&json!({ "threadId": id, "cursor": "2" }), None)
            .await
            .unwrap();
        let second_ids: Vec<&str> = second["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(second_ids, vec!["agy-turn-2", "agy-turn-1"]);
        assert!(second["nextCursor"].is_null());

        for bad in [json!(0), json!(-1), json!("4"), json!(true)] {
            assert!(
                ag.history_authorized(&json!({ "threadId": id, "cursor": Value::Null, "limit": bad }), None)
                    .await
                    .is_err(),
                "非法 limit {bad} 必须被拒绝"
            );
        }

        // 3) 未传 limit 保持默认 10 轮兼容旧调用
        let default_page = ag
            .history_authorized(&json!({ "threadId": id, "cursor": Value::Null }), None)
            .await
            .unwrap();
        assert_eq!(default_page["data"].as_array().unwrap().len(), 6);
        assert!(default_page["nextCursor"].is_null());

        // 4) 子智能体发现缓存真实命中、活跃态 has_live_subagents() 及 1500ms 短 TTL 失效验证
        let conv = ag.conversation(id).await.unwrap();
        let mem_sig = subagents::turns_subagent_signature(&conv.turns);
        let active_sentinel = subagents::ResolvedSubagent::test_sentinel(
            id,
            "12345678-1234-4123-8123-123456789abc",
            "active",
            None,
        );
        let active_discovery = subagents::ResolvedDiscovery {
            resolved: vec![active_sentinel],
            complete: true,
            error: None,
        };
        assert!(
            active_discovery.has_live_subagents(),
            "status=active 且 outcome=None 的子智能体必须被判定为活跃态"
        );
        let done_discovery = subagents::ResolvedDiscovery {
            resolved: vec![subagents::ResolvedSubagent::test_sentinel(
                id,
                "12345678-1234-4123-8123-123456789abc",
                "idle",
                Some("completed"),
            )],
            complete: true,
            error: None,
        };
        assert!(!done_discovery.has_live_subagents());

        {
            let mut cache = ag.subagent_discovery_cache.lock().await;
            cache.insert(
                id.to_owned(),
                CachedSubagentDiscovery {
                    created_at: Instant::now(),
                    last_accessed_at: Instant::now(),
                    scan_seq: 1,
                    parent_native_id: "12345678-1234-4123-8123-123456789abc".to_owned(),
                    parent_turn_count: 6,
                    parent_active: false,
                    transcript_sig: None,
                    summary_db_sig: 0,
                    memory_subagents_sig: mem_sig,
                    discovery: active_discovery,
                },
            );
        }
        // 1500ms 内应真实命中返回 sentinel 子代理
        let hit = ag.discover_resolved_subagents(&conv, None).await.unwrap();
        assert_eq!(hit.resolved.len(), 1, "TTL 内应真实命中缓存返回 sentinel 子代理");

        // 超过 1500ms 后活跃态缓存自动失效并触发重扫（测试隔离目录无子转录 -> 空列表）
        {
            let mut cache = ag.subagent_discovery_cache.lock().await;
            cache.get_mut(id).unwrap().created_at = Instant::now() - std::time::Duration::from_secs(2);
        }
        let expired = ag.discover_resolved_subagents(&conv, None).await.unwrap();
        assert!(expired.resolved.is_empty(), "活跃态或无父转录超过 1500ms 后必须失效重扫");

        // 5) /rewind 缩减轮次后，缓存不得被旧 parent_turn_count 永久锁死，新扫描 scan_seq 更大应正常写回
        let mut rewound = conv.clone();
        rewound.turns.truncate(3);
        let rewound_res = ag.discover_resolved_subagents(&rewound, None).await.unwrap();
        assert!(rewound_res.complete);
        {
            let cache = ag.subagent_discovery_cache.lock().await;
            let entry = cache.get(id).expect("缩轮后新扫描必须成功写回缓存");
            assert_eq!(entry.parent_turn_count, 3, "缩轮后的缓存条目必须更新为新的轮次数");
        }

        // 6) turns_subagent_signature 必须覆盖 AGY collect_from_turns 实际读取的全部字段
        let base_turn = vec![json!({
            "id": "t1",
            "turnStartedAtMs": 1000,
            "items": [{
                "id": "call-1",
                "type": "dynamicToolCall",
                "tool": "invoke_subagent",
                "status": "completed",
                "displayStatus": "active",
                "displayName": "Worker",
                "_agySubagentNativeId": "child-1",
                "startedAtMs": 1000,
                "completedAtMs": 1200,
                "result": { "text": "Created" },
                "_acpRawOutput": "raw-1",
                "arguments": { "Role": "Worker", "Action": "kill", "Recipient": "child-1", "ConversationIds": ["child-1"] }
            }]
        })];
        let base_sig = subagents::turns_subagent_signature(&base_turn);
        let mut mutated_output = base_turn.clone();
        mutated_output[0]["items"][0]["result"]["text"] = json!("Created-2");
        assert_ne!(base_sig, subagents::turns_subagent_signature(&mutated_output));
        let mut mutated_arg = base_turn.clone();
        mutated_arg[0]["items"][0]["arguments"]["Action"] = json!("kill_all");
        assert_ne!(base_sig, subagents::turns_subagent_signature(&mutated_arg));
        let mut mutated_native = base_turn.clone();
        mutated_native[0]["items"][0]["_agySubagentNativeId"] = json!("child-2");
        assert_ne!(base_sig, subagents::turns_subagent_signature(&mutated_native));

        // 7) 并发 discover_resolved_subagents 单飞去重后 inflight 表必须清空无残留
        ag.subagent_discovery_cache.lock().await.remove(id);
        let (r1, r2) = tokio::join!(
            ag.discover_resolved_subagents(&rewound, None),
            ag.discover_resolved_subagents(&rewound, None),
        );
        assert!(r1.unwrap().complete);
        assert!(r2.unwrap().complete);
        assert!(
            ag.subagent_inflight.lock().unwrap().is_empty(),
            "并发单飞完成后 subagent_inflight 不得残留键"
        );
    }

    #[tokio::test]
    async fn mark_read_short_circuits_when_already_read_and_shared_turns_cow() {
        // 1) SharedTurns：clone 零深拷贝共享 Arc，写入时写时复制互不干扰。
        let shared_a: SharedTurns = vec![json!({ "id": "t-1", "status": "completed" })].into();
        let mut shared_b = shared_a.clone();
        assert!(
            Arc::ptr_eq(&shared_a.0, &shared_b.0),
            "SharedTurns clone 必须共享底层 Arc 指针避免锁内深拷贝历史"
        );
        shared_b.push(json!({ "id": "t-2", "status": "completed" }));
        assert!(!Arc::ptr_eq(&shared_a.0, &shared_b.0), "写入时应触发 Arc::make_mut 写时复制");
        assert_eq!(shared_a.len(), 1);
        assert_eq!(shared_b.len(), 2);

        // 2) 已读会话 markRead 幂等短路：不写盘也不广播 remote/sidebarChanged。
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
        let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
        let id = "agy-mark-read-idempotent";
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.insert(
                id.to_owned(),
                Conversation {
                    backend: antigravity_backend(),
                    id: id.to_owned(),
                    native_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: EnvConfig {
                        distribution: String::new(),
                        user: String::new(),
                        executable: r"C:\agy\bin\agy.exe".into(),
                    },
                    title: "已读幂等测试".to_owned(),
                    model: "gemini-4-neon".to_owned(),
                    effort: "high".to_owned(),
                    permission_mode: Some("default".to_owned()),
                    permission_revision: 1,
                    available_modes: vec!["default".to_owned()],
                    created_at: 1_700_000_000_000,
                    updated_at: 1_700_000_060_000,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: String::new(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    forked_from: None,
                    remote_queue: AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: PassiveWakeupState::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: shared_a,
                },
            );
            ag.persist_locked(&mut saved, None).await.unwrap();
        }
        let before_changes = crate::storage::test_changes(dir.path());
        let mut events = auth.controller.events.subscribe();

        let resp = ag
            .command("markRead", &json!({ "threadId": id }), &auth)
            .await
            .unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(
            crate::storage::test_changes(dir.path()),
            before_changes,
            "已读 Antigravity 会话重复 markRead 不得触发写盘"
        );
        assert!(
            matches!(events.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)),
            "已读 Antigravity 会话重复 markRead 不得广播 remote/sidebarChanged"
        );

        // 未读会话仍须正常清除未读并写盘。
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.get_mut(id).unwrap().unread = true;
            ag.persist_locked(&mut saved, None).await.unwrap();
        }
        let after_unread = crate::storage::test_changes(dir.path());
        let resp_unread = ag
            .command("markRead", &json!({ "threadId": id }), &auth)
            .await
            .unwrap();
        assert_eq!(resp_unread["ok"], true);
        assert!(!ag.conversation(id).await.unwrap().unread);
        assert!(
            crate::storage::test_changes(dir.path()) > after_unread,
            "未读 Antigravity 会话 markRead 必须落盘清除未读"
        );
    }

    #[tokio::test]
    async fn discovery_reads_local_sqlite_summaries_without_spawning_acp() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let gemini_root = dir.path().join("fake-gemini");
        let cli_dir = gemini_root.join("antigravity-cli");
        let conv_dir = cli_dir.join("conversations");
        std::fs::create_dir_all(&conv_dir).unwrap();
        // 在盘存在对话轨迹文件（.db 与 .pb 两种均支持）；missing-on-disk 不在盘必须过滤。
        for name in [
            "sess-top-1.db",
            "sess-preview-2.pb",
            "sess-subagent-3.db",
            "sess-empty-4.db",
            "sess-desktop-5.db",
        ] {
            std::fs::write(conv_dir.join(name), b"").unwrap();
        }
        let db_path = cli_dir.join("conversation_summaries.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time DATETIME NOT NULL,
                    workspace_uris TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    app_data_dir TEXT NOT NULL DEFAULT ''
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                rusqlite::params![
                    "sess-top-1",
                    "顶层标题",
                    "旧预览",
                    12,
                    "2026-12-02 10:00:00.1234567+00:00",
                    r#"["file:///e%3A/demo/project"]"#,
                    "",
                    0,
                    "antigravity-cli"
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                rusqlite::params![
                    "sess-preview-2",
                    "",
                    "回退预览标题",
                    3,
                    "2026-12-02 09:30:00+00:00",
                    r#"["file:///E:/demo/other%20dir"]"#,
                    "",
                    0,
                    ""
                ],
            )
            .unwrap();
            // 子代理必须排除。
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                rusqlite::params![
                    "sess-subagent-3",
                    "子代理",
                    "",
                    5,
                    "2026-12-02 10:05:00+00:00",
                    r#"["file:///E:/demo/project"]"#,
                    "sess-top-1",
                    1,
                    "antigravity-cli"
                ],
            )
            .unwrap();
            // 0 步且无标题/预览的空壳行必须排除。
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                rusqlite::params![
                    "sess-empty-4",
                    "",
                    "",
                    0,
                    "0001-01-01 00:00:00+00:00",
                    "",
                    "",
                    0,
                    "antigravity-cli"
                ],
            )
            .unwrap();
            // 桌面 App 专用目录行不得混入 CLI 默认目录发现结果。
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                rusqlite::params![
                    "sess-desktop-5",
                    "桌面会话",
                    "",
                    10,
                    "2026-12-02 10:06:00+00:00",
                    r#"["file:///E:/demo/project"]"#,
                    "",
                    0,
                    "antigravity"
                ],
            )
            .unwrap();
            // 磁盘已删的幽灵索引行必须排除。
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                rusqlite::params![
                    "sess-missing-6",
                    "已删幽灵",
                    "",
                    4,
                    "2026-12-02 10:07:00+00:00",
                    r#"["file:///E:/demo/project"]"#,
                    "",
                    0,
                    "antigravity-cli"
                ],
            )
            .unwrap();
        }
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            // 故意指向不存在的可执行文件：若尝试启动 agy acp 必然报错，借此证明 100% 纯只读。
            executable: dir.path().join("missing-agy.exe").to_string_lossy().into_owned(),
        };
        let sidebar = json!({
            "projects": [{ "id": "proj-1", "cwd": r"E:\demo\project" }],
            "recent": [],
            "pinnedThreads": []
        });
        ag.published_events.lock().unwrap().clear();
        let changed = ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap();
        assert!(changed, "首次只读发现应导入外部会话并返回 changed=true");
        let s1 = ag.conversation("antigravity-sess-top-1").await.unwrap();
        assert_eq!(s1.title, "顶层标题");
        assert_eq!(s1.cwd, r"E:\demo\project");
        assert_eq!(s1.project_id, json!("proj-1"));
        assert!(s1.discovered);
        let s2 = ag.conversation("antigravity-sess-preview-2").await.unwrap();
        assert_eq!(s2.title, "回退预览标题");
        assert_eq!(s2.cwd, r"E:\demo\other dir");
        assert!(ag.conversation("antigravity-sess-subagent-3").await.is_err());
        assert!(ag.conversation("antigravity-sess-empty-4").await.is_err());
        assert!(ag.conversation("antigravity-sess-desktop-5").await.is_err());
        assert!(ag.conversation("antigravity-sess-missing-6").await.is_err());
        {
            let events = ag.published_events.lock().unwrap();
            assert!(
                events.iter().any(|e| e["method"] == "remote/sidebarChanged"),
                "只读发现新增会话后应广播 remote/sidebarChanged"
            );
        }

        // TTL 内再次触发必须短路，不重复扫库也不广播事件。
        assert!(!ag.should_schedule_discovery("antigravity:local").await);
        ag.published_events.lock().unwrap().clear();
        let changed_again = ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap();
        assert!(!changed_again);
        assert!(ag.published_events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn discovery_handles_missing_or_corrupt_sqlite_safely_with_cooldown() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let gemini_root = dir.path().join("empty-gemini");
        std::fs::create_dir_all(&gemini_root).unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: dir.path().join("missing-agy.exe").to_string_lossy().into_owned(),
        };
        let sidebar = json!({ "projects": [], "recent": [], "pinnedThreads": [] });

        // 1) 未初始化的全新环境（无 conversation_summaries.db）应静默返回空列表而非报错。
        ag.discover_in(&cfg, &sidebar).await.unwrap();
        assert!(ag.last_discovery_error("antigravity:local").await.is_none());

        // 2) 损坏的 SQLite 文件应报错并写入 60s 退避冷却，防止高频重复打开损坏文件。
        ag.discoveries.lock().await.clear();
        let cli_dir = gemini_root.join("antigravity-cli");
        std::fs::create_dir_all(cli_dir.join("conversations")).unwrap();
        std::fs::write(cli_dir.join("conversations/s1.db"), b"").unwrap();
        std::fs::write(cli_dir.join("conversation_summaries.db"), b"not-a-sqlite-file").unwrap();
        assert!(ag.discover_in(&cfg, &sidebar).await.is_err());
        assert!(!ag.should_schedule_discovery("antigravity:local").await);
        assert!(ag.last_discovery_error("antigravity:local").await.is_some());
        // 冷却期内再次调用必须直接短路。
        ag.discover_in(&cfg, &sidebar).await.unwrap();
    }

    #[tokio::test]
    async fn discovery_imports_app_sessions_and_reports_partial_directory_failure() {
        // AGY-002：桌面 App 目录的会话必须进入列表；某个产品目录读取失败时其余目录照常导入，
        // 失败原因写入发现错误状态（侧栏可见），目录恢复后错误清除。
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let gemini_root = dir.path().join("fake-gemini");
        let write_db = |product: &str, id: &str, title: &str| {
            let product_dir = gemini_root.join(product);
            std::fs::create_dir_all(product_dir.join("conversations")).unwrap();
            std::fs::write(
                product_dir.join("conversations").join(format!("{id}.db")),
                b"",
            )
            .unwrap();
            let conn =
                rusqlite::Connection::open(product_dir.join("conversation_summaries.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time DATETIME NOT NULL,
                    workspace_uris TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    app_data_dir TEXT NOT NULL DEFAULT ''
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,'',3,'2026-12-02 10:00:00+00:00','','',0,?3)",
                rusqlite::params![id, title, product],
            )
            .unwrap();
        };
        write_db("antigravity-cli", "sess-cli-1", "CLI 会话");
        write_db("antigravity", "sess-app-1", "App 独有会话");
        let ide_db = gemini_root.join("antigravity-ide/conversation_summaries.db");
        std::fs::create_dir_all(ide_db.parent().unwrap()).unwrap();
        std::fs::write(&ide_db, b"not-a-sqlite-file").unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: dir
                .path()
                .join("missing-agy.exe")
                .to_string_lossy()
                .into_owned(),
        };
        let sidebar = json!({ "projects": [], "recent": [], "pinnedThreads": [] });

        assert!(ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap());
        assert_eq!(
            ag.conversation("antigravity-sess-cli-1")
                .await
                .unwrap()
                .title,
            "CLI 会话"
        );
        let app = ag.conversation("antigravity-sess-app-1").await.unwrap();
        assert_eq!(app.title, "App 独有会话");
        assert!(app.discovered);
        let failure = ag.last_discovery_error("antigravity:local").await.unwrap();
        assert!(
            failure.contains("部分产品目录读取失败") && failure.contains("antigravity-ide"),
            "{failure}"
        );
        // 部分失败不进入 60 秒退避冷却，按正常节流周期继续发现。
        assert!(!ag.should_schedule_discovery("antigravity:local").await);

        // 目录恢复后错误清除。
        std::fs::remove_file(&ide_db).unwrap();
        ag.discoveries.lock().await.clear();
        ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap();
        assert!(ag.last_discovery_error("antigravity:local").await.is_none());
    }

    #[tokio::test]
    async fn discovery_inflight_guard_deduplicates_concurrent_triggers() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        assert!(ag.should_schedule_discovery("antigravity:local").await);
        let guard = ag
            .try_acquire_discovery_inflight("antigravity:local")
            .expect("首次应成功拿到在途守卫");
        assert!(
            ag.try_acquire_discovery_inflight("antigravity:local")
                .is_none(),
            "并发第二次申请必须被去重"
        );
        assert!(!ag.should_schedule_discovery("antigravity:local").await);
        drop(guard);
        assert!(ag.should_schedule_discovery("antigravity:local").await);
    }

    #[tokio::test]
    async fn discovery_canonicalizes_legacy_desktop_project_id_and_handles_persist_failure() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let gemini_root = dir.path().join("gemini-proj");
        let cli_dir = gemini_root.join("antigravity-cli");
        let conv_dir = cli_dir.join("conversations");
        std::fs::create_dir_all(&conv_dir).unwrap();
        std::fs::write(conv_dir.join("sess-proj-1.db"), b"").unwrap();
        {
            let conn = rusqlite::Connection::open(cli_dir.join("conversation_summaries.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time DATETIME NOT NULL,
                    workspace_uris TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    app_data_dir TEXT NOT NULL DEFAULT ''
                 );
                 INSERT INTO conversation_summaries VALUES (
                    'sess-proj-1', '项目归组测试', '', 2,
                    '2026-12-02 10:00:00+00:00',
                    '[\"file:///E:/demo/shared\"]', '', 0, 'antigravity-cli'
                 );",
            )
            .unwrap();
        }
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
        let cfg = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: dir.path().join("missing-agy.exe").to_string_lossy().into_owned(),
        };

        // 1) 启动期仅有 desktopProjectId，随后正式 sidebar 拥有规范 serverProjectId：
        //    merge_sidebar_instances 须映射到规范 id 并挂入 project.threads；下次发现同步升级持久化 project_id。
        let startup_sidebar = json!({
            "projects": [{ "id": "desktop-proj-old", "cwd": r"E:\demo\shared", "threads": [] }],
            "recent": [],
            "pinnedThreads": []
        });
        assert!(ag.discover_in_and_notify(&cfg, &startup_sidebar).await.unwrap());
        assert_eq!(
            ag.conversation("antigravity-sess-proj-1").await.unwrap().project_id,
            json!("desktop-proj-old")
        );
        let mut full_sidebar = json!({
            "projects": [{
                "id": "server-proj-canonical",
                "desktopProjectId": "desktop-proj-old",
                "cwd": r"E:\demo\shared",
                "threads": []
            }],
            "recent": [],
            "pinnedThreads": []
        });
        ag.merge_sidebar_instances(&mut full_sidebar, Some(&["antigravity:local".into()]))
            .await;
        assert_eq!(full_sidebar["projects"][0]["threads"].as_array().unwrap().len(), 1);
        assert_eq!(
            full_sidebar["projects"][0]["threads"][0]["projectId"],
            json!("server-proj-canonical")
        );

        // 冷却过后再次发现时，持久化 project_id 也自动升级为规范 id。
        ag.discoveries.lock().await.clear();
        assert!(ag.discover_in_and_notify(&cfg, &full_sidebar).await.unwrap());
        assert_eq!(
            ag.conversation("antigravity-sess-proj-1").await.unwrap().project_id,
            json!("server-proj-canonical")
        );

        // 2) 当 persist_locked 失败（storage_failed=true）时必须返回 Err、写入冷却且不得误广播 remote/sidebarChanged。
        std::fs::write(conv_dir.join("sess-proj-2.db"), b"").unwrap();
        {
            let conn = rusqlite::Connection::open(cli_dir.join("conversation_summaries.db")).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('sess-proj-2','落盘失败测试','',1,'2026-12-02 10:05:00+00:00','[\"file:///E:/demo/shared\"]','',0,'antigravity-cli')",
                [],
            )
            .unwrap();
        }
        ag.discoveries.lock().await.clear();
        ag.storage_failed.store(true, Ordering::Release);
        ag.published_events.lock().unwrap().clear();
        assert!(ag.discover_in_and_notify(&cfg, &full_sidebar).await.is_err());
        assert!(ag.published_events.lock().unwrap().is_empty());
        assert!(!ag.should_schedule_discovery("antigravity:local").await);
        assert!(ag.last_discovery_error("antigravity:local").await.is_some());
    }

    #[tokio::test]
    async fn passive_wakeup_enters_active_guards_send_and_steer_and_settles_on_yielded_transcript() {
        let (dir, ag, auth, _rt) = audit_fixture("", false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = dir.path().join("gemini-passive");
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_path = logs_dir.join("transcript.jsonl");
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

        // 初始化一个已完成的托管末轮（模拟 400 错误后 session/prompt 提前返回，active_turn_id = None）。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-completed",
                "status": "completed",
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] },
                    { "id": "agy-msg-1", "type": "agentMessage", "status": "completed", "text": "⚠ FAILED_PRECONDITION" }
                ]
            })]
            .into();
            c.active_turn_id = None;
            c.passive_wakeup.clear_active();
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.published_events.lock().unwrap().clear();

        // 1) 空闲态下单独收到 usage_update 或已终态 tool_call_update 不得误进入被动活跃态。
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "usage_update", "used": 1000, "size": 1000000 }),
        )
        .await;
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "late-done",
                "status": "completed",
                "title": "read_file"
            }),
        )
        .await;
        assert!(!ag.conversation(tid).await.unwrap().active());

        // 2) 收到真实执行流（agent_message_chunk）立即进入被动活跃态并广播 thread/status/changed(active)。
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "后台任务完成，自动继续执行。" }
            }),
        )
        .await;
        let active_conv = ag.conversation(tid).await.unwrap();
        assert!(active_conv.active());
        assert_eq!(active_conv.passive_wakeup.turn_id(), Some("agy-turn-completed"));
        assert!(active_conv.passive_wakeup.started_at_ms.is_some());
        assert!(active_conv.editable_last_message().is_none());
        let view = active_conv.view(false, "ep", None, Some(false));
        assert_eq!(view["status"]["type"], "active");
        assert_eq!(view["priority"]["active"], true);
        assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
            ev["method"] == "thread/status/changed"
                && ev["params"]["threadId"] == tid
                && ev["params"]["status"]["type"] == "active"
        }));

        // 3) 被动活跃态下发送新消息必须走入队，且 steerQueued 返回 409 并保留队列。
        let queued_resp = ag
            .command("send", &json!({ "threadId": tid, "prompt": "稍后检查" }), &auth)
            .await
            .unwrap();
        assert_eq!(queued_resp["queued"], true);
        let msg_id = queued_resp["queuedMessage"]["id"].as_str().unwrap().to_owned();
        let steer_err = ag
            .command("steerQueued", &json!({ "threadId": tid, "messageId": msg_id }), &auth)
            .await
            .unwrap_err();
        assert!(steer_err.to_string().contains("原生异步续跑中"));
        let after_steer_409 = ag.conversation(tid).await.unwrap();
        assert_eq!(after_steer_409.remote_queue.messages.len(), 1);
        assert!(
            !after_steer_409.remote_queue.paused,
            "被动活跃态拒绝 steerQueued(409) 不得误暂停整条队列"
        );
        assert_eq!(
            after_steer_409.remote_queue.messages[0].state, "queued",
            "被动活跃态拒绝 steerQueued(409) 后消息必须保持 queued"
        );

        // 4) 若转录尾行处于 ERROR_MESSAGE（如 4s EOF 重试），usage_update 后必须保持活跃、不闪退空闲。
        std::fs::write(
            &transcript_path,
            concat!(
                r#"{"step_index":10,"type":"PLANNER_RESPONSE","status":"ERROR"}"#,
                "\n",
                r#"{"step_index":11,"type":"ERROR_MESSAGE","status":"DONE","error":"EOF"}"#,
                "\n"
            ),
        )
        .unwrap();
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "usage_update", "used": 2000, "size": 1000000 }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(160)).await;
        assert!(
            ag.conversation(tid).await.unwrap().active(),
            "ERROR_MESSAGE 重试期不得误判已结束"
        );

        // 5) 转录尾行落盘 PLANNER_RESPONSE(DONE, tool_calls=[]) 后收到 usage_update，快速收敛回 idle 并收尾 inProgress 文本。
        ag.published_events.lock().unwrap().clear();
        std::fs::write(
            &transcript_path,
            r#"{"step_index":12,"type":"PLANNER_RESPONSE","status":"DONE","content":"后台任务完成，自动继续执行。"}"#,
        )
        .unwrap();
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "usage_update", "used": 3000, "size": 1000000 }),
        )
        .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while ag.conversation(tid).await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("被动唤醒应在转录确认 DONE 后收敛回 idle");

        let settled = ag.conversation(tid).await.unwrap();
        assert_eq!(settled.passive_wakeup.turn_id, None);
        assert_eq!(settled.turns[0]["status"], "completed");
        let last_msg = settled.turns[0]["items"].as_array().unwrap().last().unwrap();
        assert_eq!(last_msg["type"], "agentMessage");
        assert_eq!(last_msg["status"], "completed");
        assert!(last_msg["sentAtMs"].as_u64().is_some());
        assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
            ev["method"] == "thread/status/changed"
                && ev["params"]["threadId"] == tid
                && ev["params"]["status"]["type"] == "idle"
        }));
    }

    #[tokio::test]
    async fn passive_wakeup_stop_sends_session_cancel_and_disconnect_finalizes_non_subagent_tools() {
        let dir = tempfile::tempdir().unwrap();
        let cancel_marker = dir.path().join("cancel-called.txt");
        let marker_js = serde_json::to_string(&cancel_marker.to_string_lossy().into_owned()).unwrap();
        let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
        let ag = Antigravity::new(dir.path()).unwrap();
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                &format!(
                    "const fs=require('fs');require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);if(q.method==='session/cancel'){{fs.writeFileSync({marker_js},q.params?.sessionId||'ok');return;}}if(q.id===undefined)return;if(q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}}});"
                ),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
        client
            .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
            .await
            .unwrap();
        let tid = "antigravity-passive-stop";
        let rt = Arc::new(ActiveRuntime {
            client,
            native_session_id: "passive-stop-native".into(),
            receipt_source: None,
            initialize_result: Value::Null,
            supports_image: false,
            supports_steering: true,
            dangerously_skip_permissions: false,
        });
        let c: Conversation = serde_json::from_value(json!({
            "id": tid, "nativeId": "passive-stop-native", "projectId": null,
            "cwd": dir.path(), "linuxCwd": "",
            "config": { "executable": dir.path().join("missing-agy.exe") },
            "title": "被动唤醒停止测试", "model": "test-model", "effort": "high",
            "permissionMode": "default", "createdAt": 1, "updatedAt": 1,
            "pinned": false, "unread": false, "deleted": false, "historyLoaded": true,
            "activeTurnId": null,
            "turns": [{
                "id": "agy-turn-1", "status": "completed", "turnStartedAtMs": 1000, "completedAt": 2000,
                "items": [{
                    "id": "agy-tool-sub-1", "type": "collabAgentToolCall", "source": "antigravity",
                    "status": "inProgress", "_agySpawnAccepted": true
                }]
            }]
        }))
        .unwrap();
        ag.saved.lock().await.conversations.insert(c.id.clone(), c);
        {
            let mut saved = ag.saved.lock().await;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.runtimes.lock().await.insert(tid.into(), rt.clone());
        ag.spawn_runtime_pumps(tid.into(), rt.clone(), channels);

        // 收到进行中的非子代理工具调用，进入被动活跃态。
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "cmd-1",
                "kind": "execute",
                "title": "cargo test",
                "status": "in_progress"
            }),
        )
        .await;
        assert!(ag.conversation(tid).await.unwrap().active());

        // 点击停止必须向存活 ACP 连接下发真实 session/cancel，并在短静默后收敛回 idle。
        let stop_res = ag
            .command("stop", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap();
        assert_eq!(stop_res["stopRequested"], true);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !cancel_marker.exists() || ag.conversation(tid).await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("被动活跃态点击停止应发送 session/cancel 并收敛回 idle");
        assert_eq!(std::fs::read_to_string(&cancel_marker).unwrap(), "passive-stop-native");

        // 核实残留命令工具被标为 interrupted，独立生命周期的 collabAgentToolCall 不被误改。
        let settled = ag.conversation(tid).await.unwrap();
        let items = settled.turns[0]["items"].as_array().unwrap();
        let sub = items.iter().find(|it| it["id"] == "agy-tool-sub-1").unwrap();
        let cmd = items.iter().find(|it| it["id"] == "agy-tool-cmd-1").unwrap();
        assert_eq!(sub["status"], "inProgress");
        assert_eq!(cmd["status"], "interrupted");

        // 无本地转录可读时，看门狗也必须能自动收敛回 idle，绝不永久卡死（先清除停止后冷却模拟冷却期结束后的二次唤醒）。
        ag.saved
            .lock()
            .await
            .conversations
            .get_mut(tid)
            .unwrap()
            .passive_wakeup
            .recent_stopped_at_ms = None;
        *ag.test_passive_watchdog_override.lock().unwrap() = Some(Duration::from_millis(120));
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "二次唤醒思考" }
            }),
        )
        .await;
        assert!(ag.conversation(tid).await.unwrap().active());
        tokio::time::timeout(Duration::from_secs(3), async {
            while ag.conversation(tid).await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("无转录时看门狗必须自动收敛回 idle");
    }

    #[tokio::test]
    async fn passive_wakeup_round1_regressions_failed_turn_permission_stale_done_afterstop_and_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let cancel_log = dir.path().join("rpc-log.jsonl");
        let log_js = serde_json::to_string(&cancel_log.to_string_lossy().into_owned()).unwrap();
        let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
        let ag = Antigravity::new(dir.path()).unwrap();
        let gemini_root = dir.path().join("gemini-r1");
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("passive-r1-native")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_path = logs_dir.join("transcript.jsonl");
        // 先在磁盘预埋旧轮遗留的 PLANNER_RESPONSE(DONE, step_index=5)
        std::fs::write(
            &transcript_path,
            r#"{"step_index":5,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完成"}"#,
        )
        .unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                &format!(
                    "const fs=require('fs');require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);fs.appendFileSync({log_js},line+'\\n');if(q.id!==undefined&&q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}}});"
                ),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
        client
            .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
            .await
            .unwrap();

        let tid = "antigravity-passive-r1";
        let rt = Arc::new(ActiveRuntime {
            client,
            native_session_id: "passive-r1-native".into(),
            receipt_source: None,
            initialize_result: Value::Null,
            supports_image: false,
            supports_steering: true,
            dangerously_skip_permissions: false,
        });
        let baseline_snap =
            local_store::read_local_transcript_tail_snapshot(&dir.path().join("gemini-r1"), "passive-r1-native");
        assert_eq!(baseline_snap.step_index, Some(5));

        // 构造一个因 400 失败的末轮（status = "failed"，且 last_known_tail = step 5）
        let mut c: Conversation = serde_json::from_value(json!({
            "id": tid, "nativeId": "passive-r1-native", "projectId": null,
            "cwd": dir.path(), "linuxCwd": "",
            "config": { "executable": dir.path().join("missing-agy.exe") },
            "title": "Round1回归测试", "model": "test-model", "effort": "high",
            "permissionMode": "default", "createdAt": 1, "updatedAt": 1,
            "pinned": false, "unread": false, "deleted": false, "historyLoaded": true,
            "activeTurnId": null,
            "turns": [{
                "id": "agy-turn-failed", "status": "failed",
                "error": { "source": "antigravity", "message": "HTTP 400" },
                "turnStartedAtMs": 1000, "completedAt": 2000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] },
                    { "id": "agy-tool-sub-keep", "type": "collabAgentToolCall", "source": "antigravity", "status": "inProgress" }
                ]
            }]
        }))
        .unwrap();
        c.passive_wakeup.last_known_tail = Some(baseline_snap.cursor());
        ag.saved.lock().await.conversations.insert(c.id.clone(), c);
        {
            let mut saved = ag.saved.lock().await;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.runtimes.lock().await.insert(tid.into(), rt.clone());
        ag.spawn_runtime_pumps(tid.into(), rt.clone(), channels);
        ag.published_events.lock().unwrap().clear();

        // 1) 推送思考后紧跟工具调用：验证进入被动活跃态携带 passiveActiveTurnId，且前序 reasoning 同步发 item/updated(completed)（Frontend P2-5）
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "先核对结果" } }),
        )
        .await;
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "cmd-r1",
                "kind": "execute",
                "title": "cargo test",
                "status": "in_progress"
            }),
        )
        .await;
        {
            let events = ag.published_events.lock().unwrap();
            assert!(events.iter().any(|ev| {
                ev["method"] == "thread/status/changed"
                    && ev["params"]["status"]["type"] == "active"
                    && ev["params"]["passiveActiveTurnId"] == "agy-turn-failed"
                    && ev["params"]["passiveStartedAtMs"].is_u64()
            }));
            assert!(events.iter().any(|ev| {
                ev["method"] == "item/updated"
                    && ev["params"]["item"]["type"] == "reasoning"
                    && ev["params"]["item"]["status"] == "completed"
            }), "切入 tool_call 时必须对被关闭的 reasoning 发送 item/updated(completed)");
        }

        // 2) P0-1：failed 末轮的被动唤醒期间，合法 session/request_permission 不得被旧 failed 终态自动取消
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(901),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-r1", "title": "cargo test" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        let pending_req_id = {
            let reqs = ag.requests.lock().await;
            let map = reqs.get(tid).expect("failed 末轮被动唤醒的合法审批必须保留，绝不能被误取消");
            assert_eq!(map.len(), 1);
            map.keys().next().unwrap().clone()
        };

        // 3) P0-3：旧 step_index=5 的 DONE 仍在磁盘 + 有活跃工具与待审批时，usage_update 绝不能提前误判 idle
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "usage_update", "used": 2500, "size": 1000000 }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(220)).await;
        assert!(ag.conversation(tid).await.unwrap().active(), "旧 DONE 与活跃工具/待审批期间绝不能闪退回 idle");

        // 4) P1-3：批准后刷新看门狗且仍保持活跃（即便此时把工具结束且磁盘仍是旧 step 5 的 DONE，也不得提前误判）
        ag.command(
            "approve",
            &json!({ "threadId": tid, "requestId": pending_req_id, "decision": "accept" }),
            &auth,
        )
        .await
        .unwrap();
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "tool_call_update", "toolCallId": "cmd-r1", "status": "completed" }),
        )
        .await;
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "usage_update", "used": 2600, "size": 1000000 }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(220)).await;
        assert!(
            ag.conversation(tid).await.unwrap().active(),
            "磁盘仍停留在进入被动唤醒前的旧 step 5 DONE 时，UsageBoundary 不得提前误判 idle"
        );

        // 5) P0-2：点停止后即便连续收到残余工具与 usage_update 帧，也必须在截止上限内按 AfterStop 收敛并收尾工具
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "cmd-r2",
                "kind": "execute",
                "title": "long_task",
                "status": "in_progress"
            }),
        )
        .await;
        ag.published_events.lock().unwrap().clear();
        let stop_res = ag.command("stop", &json!({ "threadId": tid }), &auth).await.unwrap();
        assert_eq!(stop_res["stopRequested"], true);
        // 模拟取消后原生持续吐出残余 chunk / tool / usage 帧，验证不会作废 AfterStop 退化为 60s 看门狗
        for i in 0..4 {
            tokio::time::sleep(Duration::from_millis(45)).await;
            ag.handle_session_update(
                tid,
                &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("残余{i}") } }),
            )
            .await;
            ag.handle_session_update(
                tid,
                &json!({ "sessionUpdate": "usage_update", "used": 2700 + i, "size": 1000000 }),
            )
            .await;
        }
        // 验证被动停止后迟到的新审批请求会被立即自动取消（P0-1 对称路径）
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(902),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-r2", "title": "long_task" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        assert!(
            ag.requests.lock().await.get(tid).is_none_or(|m| m.is_empty()),
            "被动停止后迟到的审批必须自动取消，不能残留僵尸等待"
        );
        tokio::time::timeout(Duration::from_secs(2), async {
            while ag.conversation(tid).await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("点停后即便有残余更新帧也必须在 AfterStop 截止上限内收敛回 idle");
        let settled = ag.conversation(tid).await.unwrap();
        let items = settled.turns[0]["items"].as_array().unwrap();
        assert_eq!(
            items.iter().find(|it| it["id"] == "agy-tool-cmd-r2").unwrap()["status"],
            "interrupted"
        );
        assert_eq!(
            items.iter().find(|it| it["id"] == "agy-tool-sub-keep").unwrap()["status"],
            "inProgress"
        );
        assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
            ev["method"] == "thread/status/changed"
                && ev["params"]["status"]["type"] == "idle"
                && ev["params"]["passiveSettled"] == true
                && ev["params"]["passiveActiveTurnId"].is_null()
        }));

        // 6) P2-1：模拟崩溃重启时 completed 末轮中残留进行中非子代理工具，Antigravity::new 必须自愈收尾
        {
            let mut saved = ag.saved.lock().await;
            let conv = saved.conversations.get_mut(tid).unwrap();
            conv.turns[0]["status"] = json!("completed");
            conv.turns[0]["items"].as_array_mut().unwrap().push(json!({
                "id": "agy-tool-orphan",
                "type": "commandExecution",
                "command": "echo orphan",
                "status": "inProgress"
            }));
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        let reloaded = Antigravity::new(dir.path()).unwrap();
        let recovered = reloaded.conversation(tid).await.unwrap();
        let rec_items = recovered.turns[0]["items"].as_array().unwrap();
        assert_eq!(
            rec_items.iter().find(|it| it["id"] == "agy-tool-orphan").unwrap()["status"],
            "interrupted",
            "重启恢复必须收尾非 inProgress 末轮中的残留非子代理进行中工具"
        );
        assert_eq!(
            rec_items.iter().find(|it| it["id"] == "agy-tool-sub-keep").unwrap()["status"],
            "inProgress",
            "重启恢复不得误改独立生命周期的 collabAgentToolCall"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round2_regressions_cross_channel_request_cooldown_merge_error_pause_and_isolation() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-failed-r2",
                "status": "failed",
                "error": { "source": "antigravity", "message": "HTTP 400" },
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "继续检查" }] }
                ]
            })]
            .into();
            c.active_turn_id = None;
            c.passive_wakeup.reset_all();
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.published_events.lock().unwrap().clear();

        // 1) R2-4：failed 末轮在尚未收到 updates 通道激活帧时，requests 通道抢先送来合法审批：
        //    必须放行并直接拉起被动活跃态，绝不被旧 failed 终态误取消。
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(910),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-first", "title": "run_command" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        let req_id = {
            let reqs = ag.requests.lock().await;
            let map = reqs.get(tid).expect("跨通道先到的合法审批必须保留");
            assert_eq!(map.len(), 1);
            map.keys().next().unwrap().clone()
        };
        assert!(
            ag.conversation(tid).await.unwrap().passive_wakeup.is_active(),
            "空闲态收到合法审批必须直接进入被动活跃态"
        );
        // R2-3：被动活跃态下在线维护关闭连接必须返回 409 拦截，绝不误杀运行中 ACP 连接。
        let close_err = ag
            .close_idle_runtime_for_maintenance(tid, "audit")
            .await
            .unwrap_err();
        assert_eq!(
            close_err.downcast_ref::<ApiError>().map(|e| e.code),
            Some(409)
        );
        assert!(ag.runtimes.lock().await.contains_key(tid));

        // 批准后入队一条新消息，再以 ACP 实时错误帧收尾并结算：验证 R2-7 自动暂停队列。
        ag.command(
            "approve",
            &json!({ "threadId": tid, "requestId": req_id, "decision": "accept" }),
            &auth,
        )
        .await
        .unwrap();
        let queued = ag
            .command("send", &json!({ "threadId": tid, "prompt": "稍后跟进" }), &auth)
            .await
            .unwrap();
        assert_eq!(queued["queued"], true);
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "\n⚠ FAILED_PRECONDITION (code 400): region blocked\n" }
            }),
        )
        .await;
        ag.settle_passive_active(tid, None, true, None, false).await;
        let after_err_settle = ag.conversation(tid).await.unwrap();
        assert!(!after_err_settle.active());
        assert!(
            after_err_settle.remote_queue.paused,
            "被动唤醒以 ACP 实时错误项收尾后必须暂停后续排队消息"
        );

        // 2) R2-6：停止冷却期内连续 3 帧流式文本必须合并到同一条 completed 消息泡且同步落盘跨重启保留。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.passive_wakeup.recent_stopped_at_ms = Some(now_ms());
        }
        for part in ["残余", "分片", "合并"] {
            ag.handle_session_update(
                tid,
                &json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": part }
                }),
            )
            .await;
        }
        let after_cooldown = ag.conversation(tid).await.unwrap();
        assert!(!after_cooldown.active(), "停止冷却期内残余文本不得复活被动活跃态");
        let msg_items: Vec<&Value> = after_cooldown.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|it| it["type"] == "agentMessage")
            .collect();
        assert_eq!(msg_items.len(), 1, "冷却期多帧流式文本不得裂变成多条碎片气泡");
        assert_eq!(msg_items[0]["text"], "残余分片合并");
        assert_eq!(msg_items[0]["status"], "completed");
        let reloaded = Antigravity::new(_dir.path()).unwrap();
        let persisted_msg = reloaded.conversation(tid).await.unwrap().turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|it| it["type"] == "agentMessage")
            .cloned()
            .expect("冷却期收尾条目必须落盘并跨重启保留");
        assert_eq!(persisted_msg["text"], "残余分片合并");
    }

    #[tokio::test]
    async fn passive_wakeup_round3_regressions_queue_409_stale_baseline_and_request_owner_guard() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = _dir.path().join("gemini-r3");
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_path = logs_dir.join("transcript.jsonl");
        std::fs::write(
            &transcript_path,
            r#"{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
        )
        .unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-r3",
                "status": "completed",
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "首轮" }] }
                ]
            })]
            .into();
            c.active_turn_id = None;
            c.local_transcript_mtime_ms = 1_000;
            c.passive_wakeup.reset_all();
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }

        // 1) R3-3：dirty_since_sync=true 时，旧轮遗留的 local_transcript_mtime_ms 不得被当作有效基线，
        //    防止新轮次无新转录落盘时误把旧 DONE 视为“已推进”。
        let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
        {
            let mut pw = PassiveWakeupState::default();
            pw.dirty_since_sync = true;
            assert!(pw.effective_baseline(1_000, 100).is_none());
            assert!(
                !old_snap.is_advanced_past(pw.effective_baseline(1_000, 100), None),
                "dirty_since_sync 期间必须 Fail-Closed，不得拿旧 local_transcript_mtime_ms 兜底"
            );
            pw.dirty_since_sync = false;
            assert_eq!(
                pw.effective_baseline(1_000, 100).map(|c| c.mtime_ms),
                Some(1_000)
            );
        }

        // 2) R3-1：被动活跃态下，deliver_queued(allow_steering=false) 与 compact 队列项撞上 409 时，
        //    必须保留原队列 queued 且绝不误暂停整条队列。
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "后台续跑中" }
            }),
        )
        .await;
        assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
        let normal_queued = ag
            .command("send", &json!({ "threadId": tid, "prompt": "自动排队的普通消息" }), &auth)
            .await
            .unwrap();
        assert_eq!(normal_queued["queued"], true);
        let compact_queued = ag
            .command("compact", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap();
        assert_eq!(compact_queued["deliveryState"], "queued");
        let (normal_msg, compact_msg) = {
            let conv = ag.conversation(tid).await.unwrap();
            (
                conv.remote_queue.messages[0].clone(),
                conv.remote_queue.messages[1].clone(),
            )
        };
        let lock = ag.lock(tid).await;
        let lc1 = ag.lifecycle_gate.read().await;
        let guard = lock.clone().lock_owned().await;
        let normal_err = ag
            .deliver_queued(tid, normal_msg, false, guard, lc1)
            .await
            .unwrap_err();
        assert_eq!(normal_err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));
        let lc2 = ag.lifecycle_gate.read().await;
        let guard2 = lock.lock_owned().await;
        let compact_err = ag
            .deliver_queued(tid, compact_msg, false, guard2, lc2)
            .await
            .unwrap_err();
        assert_eq!(compact_err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));
        let after_defer = ag.conversation(tid).await.unwrap();
        assert!(!after_defer.remote_queue.paused, "409 延后不得暂停整条队列");
        assert_eq!(after_defer.remote_queue.messages[0].state, "queued");
        assert_eq!(after_defer.remote_queue.messages[1].state, "queued");

        // 3) R3-2：空闲态非当前 owner 的旧 runtime 送来请求，不得误把会话拉进幽灵被动活跃态。
        ag.settle_passive_active(tid, None, true, None, false).await;
        assert!(!ag.conversation(tid).await.unwrap().active());
        // 先记录 stop 仅命中待审批请求时的冷却戳逻辑：先放入一条无活跃轮次的请求再 stop，随后尾帧不得唤醒。
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(920),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-r3", "title": "check" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        // 模拟会话虽无 active_turn_id 且 passive_wakeup 已清，但 requests 仍非空时执行 stop。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.passive_wakeup.clear_active();
            c.passive_wakeup.recent_stopped_at_ms = None;
        }
        let stop_res = ag.command("stop", &json!({ "threadId": tid }), &auth).await.unwrap();
        assert_eq!(stop_res["stopRequested"], true);
        assert!(
            ag.conversation(tid).await.unwrap().passive_wakeup.recent_stopped_at_ms.is_some(),
            "仅命中待审批请求的 stop 也必须写入停止冷却戳"
        );
        // 清除冷却戳并移除 runtime 后，脱管旧 runtime 即使直接回调 handle_incoming_request 也不得激活被动活跃态。
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.get_mut(tid).unwrap().passive_wakeup.recent_stopped_at_ms = None;
        }
        ag.runtimes.lock().await.remove(tid);
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(921),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-stale", "title": "stale" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        assert!(
            !ag.conversation(tid).await.unwrap().active(),
            "已从 runtimes 摘除的旧 runtime 回调不得把会话拉进幽灵被动活跃态"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round4_regressions_tool_watchdog_bound_rewound_cross_file_and_stale_tail_clear() {
        let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = _dir.path().join("gemini-r4");
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-r4",
                "status": "completed",
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] }
                ]
            })]
            .into();
            c.active_turn_id = None;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.last_known_tail = Some(local_store::TranscriptTailCursor {
                mtime_ms: 1_000,
                file_len: 100,
                step_index: Some(5),
                is_compact: true,
                from_canonical_watermark: false,
            });
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }

        // 1) R4-1：dispatch_turn_releasing 在 pre-commit 409 失败时必须保留调用方传入的 thread_lock 与 lifecycle_gate，
        //    绝不提前 drop 导致无锁回滚竞态。
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "cmd-r4-bound",
                "kind": "execute",
                "title": "silent_cmd",
                "status": "in_progress"
            }),
        )
        .await;
        assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
        {
            let lc = ag.lifecycle_gate.read().await;
            let g = ag.lock(tid).await.lock_owned().await;
            let mut guard_slot = Some(g);
            let mut lc_slot = Some(lc);
            let err = ag
                .dispatch_turn_releasing(
                    tid,
                    &rt,
                    &json!({ "prompt": "撞上被动活跃" }),
                    None,
                    &mut guard_slot,
                    &mut lc_slot,
                )
                .await
                .unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));
            assert!(
                guard_slot.is_some() && lc_slot.is_some(),
                "pre-commit 409 返回时必须保留 thread_lock 与 lifecycle_gate 供调用方原子回滚"
            );
        }

        // 2) R4-3 & R4-4：存在孤悬进行中工具且无新转录落盘时，看门狗必须有界顺延后自动收尾退出，
        //    且无新游标收敛必须清空陈旧 last_known_tail 并置 dirty_since_sync=true。
        *ag.test_passive_watchdog_override.lock().unwrap() = Some(Duration::from_millis(60));
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "cmd-r4-bound",
                "status": "in_progress"
            }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert!(
            ag.conversation(tid).await.unwrap().active(),
            "第 1 次看门狗周期内仍在进行中的工具应允许顺延一次"
        );
        tokio::time::timeout(Duration::from_secs(2), async {
            while ag.conversation(tid).await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("孤悬工具超过最大顺延次数后必须自动收敛回 idle，绝不永久卡死");
        let settled = ag.conversation(tid).await.unwrap();
        assert!(
            settled.passive_wakeup.last_known_tail.is_none()
                && settled.passive_wakeup.dirty_since_sync,
            "无新游标收敛必须清理旧轮 last_known_tail 并标脏，避免污染下一次被动唤醒"
        );
        let cmd_item = settled.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|it| it["id"] == "agy-tool-cmd-r4-bound")
            .unwrap();
        assert_eq!(cmd_item["status"], "interrupted");

        // 3) R4-6：/rewind 按完整版 transcript_full.jsonl 记录水位后，即使紧凑版 transcript.jsonl 更小且同 mtime，
        //    probe_passive_transcript_tail 必须按同源完整文件校验水位而不误判 Unknown。
        let compact_path = logs_dir.join("transcript.jsonl");
        let full_path = logs_dir.join("transcript_full.jsonl");
        let compact_line = r#"{"step_index":9,"type":"PLANNER_RESPONSE","status":"DONE","content":"ok"}"#;
        let full_line = format!(
            r#"{{"step_index":9,"type":"PLANNER_RESPONSE","status":"DONE","content":"{}"}}"#,
            "x".repeat(480)
        );
        std::fs::write(&full_path, &full_line).unwrap();
        std::fs::write(&compact_path, compact_line).unwrap();
        assert!(compact_line.len() < 400 && full_line.len() > 400);
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.rewound_transcript_len = Some(400);
        }
        let tail = ag.probe_passive_transcript_tail(tid).await;
        assert_eq!(
            tail.state,
            local_store::TranscriptTailState::IdleYielded,
            "同源 transcript_full.jsonl 已超过 rewound_transcript_len 时，不得被紧凑版更小长度误拦"
        );
        assert_eq!(tail.step_index, Some(9));
    }

    #[tokio::test]
    async fn passive_wakeup_round5_regressions_abnormal_settle_pause_approve_gen_and_compaction_stop() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-r5",
                "status": "completed",
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] }
                ]
            })]
            .into();
            c.active_turn_id = None;
            c.passive_wakeup.reset_all();
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }

        // 1) R5-3c：正常静默仅将 agentMessage 收尾为 completed 时，不得误暂停后续排队消息。
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "正常续跑完成" }
            }),
        )
        .await;
        ag.command("send", &json!({ "threadId": tid, "prompt": "M-clean" }), &auth)
            .await
            .unwrap();
        ag.settle_passive_active(tid, None, true, None, false).await;
        assert!(
            !ag.conversation(tid).await.unwrap().remote_queue.paused,
            "正常静默仅收尾文本完成不应暂停队列"
        );

        // 2) R5-3a：被动唤醒期间 ACP 意外断连（abnormal_disconnect=true）必须暂停队列防止自动续发。
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "续跑中断前" }
            }),
        )
        .await;
        ag.settle_passive_active(tid, None, true, None, true).await;
        assert!(
            ag.conversation(tid).await.unwrap().remote_queue.paused,
            "被动唤醒意外断连收尾必须暂停已有排队消息"
        );

        // 3) R5-3b：被动唤醒看门狗强制将进行中非子代理工具标为 interrupted 时，必须暂停队列。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.remote_queue.paused = false;
            for m in &mut c.remote_queue.messages {
                m.state = "queued".into();
            }
        }
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "cmd-r5-stuck",
                "kind": "execute",
                "title": "stuck_cmd",
                "status": "in_progress"
            }),
        )
        .await;
        ag.settle_passive_active(tid, None, true, None, false).await;
        assert!(
            ag.conversation(tid).await.unwrap().remote_queue.paused,
            "被看门狗强制中断运行中非子代理工具后必须暂停队列"
        );

        // 4) R5-2：approve 必须在移除请求前先递增 passive_settle_gen，防止旧看门狗抢先结算。
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(950),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-r5-approve", "title": "run" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        let gen_before_approve = ag
            .passive_settle_gen
            .lock()
            .unwrap()
            .get(tid)
            .copied()
            .unwrap_or(0);
        let req_id = ag
            .requests
            .lock()
            .await
            .get(tid)
            .unwrap()
            .keys()
            .next()
            .unwrap()
            .clone();
        ag.command(
            "approve",
            &json!({ "threadId": tid, "requestId": req_id, "decision": "accept" }),
            &auth,
        )
        .await
        .unwrap();
        let gen_after_approve = ag
            .passive_settle_gen
            .lock()
            .unwrap()
            .get(tid)
            .copied()
            .unwrap_or(0);
        assert!(
            gen_after_approve > gen_before_approve,
            "approve 必须刷新 passive_settle_gen 使旧看门狗失效"
        );
        assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
        ag.settle_passive_active(tid, None, true, None, false).await;

        // 5) R5-1：压缩轮带 _stopRequested=true 但以 end_turn 返回时，finish_compaction 仍须写入冷却戳。
        let compact_turn_id = "agy-compact-turn-r5";
        let compact_item_id = "agy-compact-item-r5";
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.passive_wakeup.recent_stopped_at_ms = None;
            c.active_turn_id = Some(compact_turn_id.into());
            c.compaction = json!({ "state": "running", "turnId": compact_turn_id, "itemId": compact_item_id });
            c.turns.push(json!({
                "id": compact_turn_id,
                "status": "inProgress",
                "_stopRequested": true,
                "items": [{ "id": compact_item_id, "type": "contextCompaction", "status": "inProgress" }]
            }));
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.finish_compaction(
            tid,
            compact_turn_id,
            compact_item_id,
            &rt,
            None,
            now_ms(),
            10,
            Ok(json!({ "stopReason": "end_turn" })),
        )
        .await;
        assert!(
            ag.conversation(tid)
                .await
                .unwrap()
                .passive_wakeup
                .recent_stopped_at_ms
                .is_some(),
            "带 _stopRequested 的压缩轮即使以 end_turn 返回也必须写入停止冷却戳"
        );

        // 6) R5-3d：服务重启自愈收尾 completed 末轮中的进行中非子代理工具时，同样必须暂停已有排队消息。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.remote_queue.paused = false;
            for m in &mut c.remote_queue.messages {
                m.state = "queued".into();
            }
            c.turns.last_mut().unwrap()["status"] = json!("completed");
            c.turns
                .last_mut()
                .unwrap()["items"]
                .as_array_mut()
                .unwrap()
                .push(json!({
                    "id": "agy-tool-r5-restart",
                    "type": "commandExecution",
                    "command": "echo restart",
                    "status": "inProgress"
                }));
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        let reloaded = Antigravity::new(_dir.path()).unwrap();
        let rec = reloaded.conversation(tid).await.unwrap();
        assert!(
            rec.remote_queue.paused,
            "重启自愈强行中断被动续跑工具时必须暂停已有排队消息"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round6_regressions_stale_tail_capture_old_error_disconnect_cancel_req_and_requests_guard() {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = _dir.path().join("gemini-r6");
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_path = logs_dir.join("transcript.jsonl");
        std::fs::write(
            &transcript_path,
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮1完成"}"#,
        )
        .unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
        assert_eq!(old_snap.step_index, Some(2));

        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![
                json!({
                    "id": "agy-turn-r6-1",
                    "status": "completed",
                    "turnStartedAtMs": 1_000,
                    "completedAt": 2_000,
                    "items": [
                        { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮1" }] },
                        { "id": "agy-error-1", "type": "error", "source": "antigravity", "message": "HTTP 400" }
                    ]
                }),
                json!({
                    "id": "agy-turn-r6-2",
                    "status": "completed",
                    "turnStartedAtMs": 3_000,
                    "completedAt": 4_000,
                    "items": [
                        { "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "新轮2" }] },
                        { "id": "agy-error-old", "type": "error", "source": "antigravity", "message": "旧错" }
                    ]
                }),
            ]
            .into();
            c.active_turn_id = None;
            c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
            c.history_loaded = true;
            c.local_transcript_mtime_ms = old_snap.mtime_ms;
            c.local_transcript_len = old_snap.file_len;
            c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
            // 模拟新轮2启动并标脏，但磁盘仍停留在旧轮1的 step_index=2 DONE。
            c.passive_wakeup
                .mark_dirty_for_new_work(old_snap.mtime_ms, old_snap.file_len);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }

        // 1) R6-2a：磁盘未推进于 pre_dirty_baseline(step=2) 时，spawn_capture_idle_transcript_tail 不得回填旧 DONE 清脏。
        ag.spawn_capture_idle_transcript_tail(tid);
        tokio::time::sleep(Duration::from_millis(80)).await;
        let still_dirty = ag.conversation(tid).await.unwrap();
        assert!(
            still_dirty.passive_wakeup.last_known_tail.is_none()
                && still_dirty.passive_wakeup.dirty_since_sync,
            "新轮次尚未刷盘时不得误采旧轮 DONE 覆盖 dirty_since_sync"
        );

        // 2) R6-2b：sync_local_transcript_from_root 在 !needs_read 且 dirty_since_sync=true 时同样不得回填旧 DONE。
        let synced = ag
            .sync_local_transcript_from_root(tid, still_dirty, gemini_root.clone())
            .await;
        assert!(!synced);
        let still_dirty2 = ag.conversation(tid).await.unwrap();
        assert!(
            still_dirty2.passive_wakeup.last_known_tail.is_none()
                && still_dirty2.passive_wakeup.dirty_since_sync
        );

        // 磁盘刷盘推进到 step_index=4 后，spawn_capture_idle_transcript_tail 正确捕获并清脏。
        std::fs::write(
            &transcript_path,
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新轮2完成"}"#,
        )
        .unwrap();
        ag.spawn_capture_idle_transcript_tail(tid);
        tokio::time::timeout(Duration::from_secs(2), async {
            while ag.conversation(tid).await.unwrap().passive_wakeup.dirty_since_sync {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("磁盘推进到 step 4 后应成功捕获最新 IdleYielded 并清脏");
        assert_eq!(
            ag.conversation(tid)
                .await
                .unwrap()
                .passive_wakeup
                .last_known_tail
                .and_then(|c| c.step_index),
            Some(4)
        );

        // 3) R6-3：末轮尾部仍是旧去重错误键（pause_for_error 返回 false）时，本波新发生的意外断连仍须暂停队列。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.remote_queue.pause_for_error("agy-turn-r6-2:agy-error-old", "旧错已暂停");
            c.remote_queue.paused = false;
            c.remote_queue.enqueue(json!({ "prompt": "M-r6" }), now_ms());
            c.passive_wakeup.turn_id = Some("agy-turn-r6-2".into());
            c.passive_wakeup.started_at_ms = Some(now_ms());
        }
        ag.settle_passive_active(tid, None, true, None, true).await;
        assert!(
            ag.conversation(tid).await.unwrap().remote_queue.paused,
            "旧错误键去重返回 false 时不得吞掉本波意外断连的队列暂停"
        );

        // 4) R6-5：Agent 经 $/cancel_request 主动取消被动唤醒中的待处理请求时，必须先递增 passive_settle_gen。
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(960),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-r6-cancel", "title": "check" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        let gen_before_cancel = ag
            .passive_settle_gen
            .lock()
            .unwrap()
            .get(tid)
            .copied()
            .unwrap_or(0);
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(960),
                method: "$/cancel_request".into(),
                params: json!({}),
            },
        )
        .await;
        let gen_after_cancel = ag
            .passive_settle_gen
            .lock()
            .unwrap()
            .get(tid)
            .copied()
            .unwrap_or(0);
        assert!(
            gen_after_cancel > gen_before_cancel,
            "$/cancel_request 移除被动唤醒挂起请求前必须递增 passive_settle_gen 防止旧看门狗误结算"
        );
        assert!(ag.requests.lock().await.get(tid).is_none_or(|m| m.is_empty()));
        assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
        ag.settle_passive_active(tid, None, true, None, false).await;

        // 5) R6-6：空闲会话仍存在挂起请求时，setPermissions 切换 bypassPermissions 不得误杀承载该请求的存活连接。
        ag.handle_incoming_request(
            tid,
            &rt,
            acp::AcpIncomingRequest {
                id: json!(961),
                method: "session/request_permission".into(),
                params: json!({
                    "toolCall": { "toolCallId": "cmd-r6-perm", "title": "perm" },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
                }),
            },
        )
        .await;
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.get_mut(tid).unwrap().passive_wakeup.clear_active();
        }
        assert!(!ag.conversation(tid).await.unwrap().active());
        assert!(ag.requests.lock().await.get(tid).is_some_and(|m| !m.is_empty()));
        let perm_res = ag
            .command(
                "setPermissions",
                &json!({ "threadId": tid, "permissionMode": "bypassPermissions" }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(perm_res["appliesTo"], "nextTurn");
        assert!(
            ag.runtimes.lock().await.contains_key(tid) && rt.client.is_live(),
            "存在挂起审批/表单时切换 bypassPermissions 绝不得关闭承载该请求的存活 ACP 连接"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round7_regressions_needs_read_stale_guard_and_queue_error_key_preservation() {
        let (_dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = _dir.path().join("gemini-r7");
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_path = logs_dir.join("transcript.jsonl");
        std::fs::write(
            &transcript_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
        assert_eq!(old_snap.step_index, Some(2));

        // 1) R7-1A：settle_passive_active(settled_tail=None) 归零本地水位后，
        //    sync_local_transcript_from_root 走 needs_read=true 若读到的仍是旧轮 step=2 DONE，
        //    必须拒绝把旧 step=2 写回 last_known_tail 并保持 dirty_since_sync=true 与 pre_dirty_baseline=Some(step=2)。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-r7-1",
                "status": "failed",
                "error": { "source": "antigravity", "message": "HTTP 400" },
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] },
                    { "id": "agy-error-r7", "type": "error", "source": "antigravity", "message": "旧错" }
                ]
            })]
            .into();
            c.active_turn_id = None;
            c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
            c.history_loaded = true;
            c.local_transcript_mtime_ms = old_snap.mtime_ms;
            c.local_transcript_len = old_snap.file_len;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
            c.passive_wakeup.turn_id = Some("agy-turn-r7-1".into());
            c.passive_wakeup.started_at_ms = Some(now_ms());
            c.passive_wakeup.baseline_tail = Some(old_snap.cursor());
            // 先记录原失败轮次键 + 旧 ACP 错误键，再由被动唤醒以断连派生键暂停。
            c.remote_queue.pause_for_error("agy-turn-r7-1", "原失败轮已暂停");
            c.remote_queue.pause_for_error("agy-turn-r7-1:agy-error-r7", "旧错误项已暂停");
            c.remote_queue.paused = false;
            c.remote_queue.enqueue(json!({ "prompt": "M-r7" }), now_ms());
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.settle_passive_active(tid, None, true, None, true).await;
        let after_settle = ag.conversation(tid).await.unwrap();
        assert_eq!(
            after_settle.passive_wakeup.pre_dirty_baseline.and_then(|c| c.step_index),
            Some(2),
            "无游标收敛必须将进入本波前的基线保留至 pre_dirty_baseline"
        );
        assert!(after_settle.passive_wakeup.dirty_since_sync);
        assert!(after_settle.remote_queue.paused);

        let _ = ag
            .sync_local_transcript_from_root(tid, after_settle, gemini_root.clone())
            .await;
        let after_stale_sync = ag.conversation(tid).await.unwrap();
        assert!(
            after_stale_sync.passive_wakeup.last_known_tail.is_none()
                && after_stale_sync.passive_wakeup.dirty_since_sync
                && after_stale_sync
                    .passive_wakeup
                    .pre_dirty_baseline
                    .and_then(|c| c.step_index)
                    == Some(2),
            "needs_read=true 读到未推进的旧轮 DONE 时，不得清脏或反向写入旧 last_known_tail"
        );

        // 2) R7-1B：磁盘半途刷盘写入 ActiveOrPending 中间行时，sync_local_transcript_from_root 同样不得清脏或抹掉 pre_dirty_baseline。
        std::fs::write(
            &transcript_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
                "\n",
                r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新推进中间行"}"#,
                "\n"
            ),
        )
        .unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, after_stale_sync, gemini_root.clone())
            .await;
        let after_partial_sync = ag.conversation(tid).await.unwrap();
        assert!(
            after_partial_sync.passive_wakeup.last_known_tail.is_none()
                && after_partial_sync.passive_wakeup.dirty_since_sync
                && after_partial_sync
                    .passive_wakeup
                    .pre_dirty_baseline
                    .and_then(|c| c.step_index)
                    == Some(2),
            "半途 ActiveOrPending 刷盘同步不得清脏或抹掉 pre_dirty_baseline"
        );

        // 真正写入推进后的 step=4 DONE 后，同步即成功捕获并清脏。
        std::fs::write(
            &transcript_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
                "\n",
                r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新推进中间行"}"#,
                "\n",
                r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新推进完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, after_partial_sync, gemini_root.clone())
            .await;
        let after_fresh_sync = ag.conversation(tid).await.unwrap();
        assert_eq!(
            after_fresh_sync.passive_wakeup.last_known_tail.and_then(|c| c.step_index),
            Some(4)
        );
        assert!(!after_fresh_sync.passive_wakeup.dirty_since_sync);
        assert!(after_fresh_sync.passive_wakeup.pre_dirty_baseline.is_none());

        // 3) R7-2：派生被动暂停子键不得覆写原 failed/error 错误键，用户恢复队列后 drain_queues 复检不得误重暂停。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.remote_queue.paused = false;
            assert!(
                !c.remote_queue.pause_for_error("agy-turn-r7-1", "drain_queues 复检原失败键"),
                "原失败轮次键被派生断连子键之后仍须保持去重，不得误重暂停已恢复的队列"
            );
            assert!(
                !c.remote_queue
                    .pause_for_error("agy-turn-r7-1:agy-error-r7", "drain_queues 复检旧 ACP 错误键"),
                "原 ACP 错误项键被派生断连子键之后仍须保持去重，不得误重暂停已恢复的队列"
            );
            assert!(!c.remote_queue.paused);
        }
    }

    #[tokio::test]
    async fn handle_session_update_acp_error_chunk_does_not_fake_passive_active_and_pauses_queue() {
        let (_dir, ag, _auth, _rt) = audit_fixture("", false, true).await;
        let tid = "antigravity-audit";
        let turn_id = "agy-turn-live-err";
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": turn_id,
                "status": "completed",
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "检查" }] }
                ]
            })]
            .into();
            c.active_turn_id = None;
            c.passive_wakeup.clear_active();
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.published_events.lock().unwrap().clear();

        // 1) 空闲态收到孤立 ACP 错误帧：拆成独立 error 项并通过 item/updated 推送，但不误触发被动活跃态。
        let err_text = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": format!("\n⚠ {err_text}\n") }
            }),
        )
        .await;
        let idle_conv = ag.conversation(tid).await.unwrap();
        assert!(!idle_conv.active(), "孤立错误帧不得把空闲会话误标为被动活跃态");
        assert_eq!(idle_conv.turns[0]["items"][1]["type"], "error");
        assert_eq!(idle_conv.turns[0]["items"][1]["message"], err_text);
        assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
            ev["method"] == "item/updated"
                && ev["params"]["item"]["type"] == "error"
                && ev["params"]["item"]["message"] == err_text
        }));

        // 2) 运行中轮次在正文后收到错误帧并以 end_turn 收尾：前序正文收尾且不拼接错误，同时暂停后续排队消息。
        let active_turn_id = "agy-turn-active-err";
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns.push(json!({
                "id": active_turn_id,
                "status": "inProgress",
                "turnStartedAtMs": 3_000,
                "items": [
                    { "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "继续审查" }] }
                ]
            }));
            c.active_turn_id = Some(active_turn_id.into());
            c.remote_queue.enqueue(json!({ "prompt": "下一条排队消息" }), 3_100);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "等待审查结果返回。" }
            }),
        )
        .await;
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": format!("\n⚠ {err_text}\n") }
            }),
        )
        .await;
        ag.finish_turn(tid, active_turn_id, Ok(json!({ "stopReason": "end_turn" })))
            .await;

        let finished = ag.conversation(tid).await.unwrap();
        let items = finished.turns[1]["items"].as_array().unwrap();
        assert_eq!(items[1]["type"], "agentMessage");
        assert_eq!(items[1]["text"], "等待审查结果返回。");
        assert_eq!(items[2]["type"], "error");
        assert_eq!(items[2]["message"], err_text);
        assert!(
            finished.remote_queue.paused,
            "以实时 ACP 错误帧收尾的轮次必须暂停后续排队消息"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round8_regressions_cross_file_watermark_dirty_recovery_and_no_transcript_retry() {
        let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = dir.path().join("gemini-r8");
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let full_path = logs_dir.join("transcript_full.jsonl");
        let compact_path = logs_dir.join("transcript.jsonl");

        // 1) R8-1A：多轮非脏会话重读遇到半途 ActiveOrPending 刷盘时，必须保留旧基线到 pre_dirty_baseline，
        //    磁盘后续完成落盘新 DONE 后可正常清脏，绝不进入 (dirty=true, pre_dirty_baseline=None) 永久锁死。
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![
                json!({
                    "id": "agy-turn-r8-1",
                    "status": "completed",
                    "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] }]
                }),
                json!({
                    "id": "agy-turn-r8-2",
                    "status": "completed",
                    "items": [{ "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "第二轮" }] }]
                }),
            ]
            .into();
            c.active_turn_id = None;
            c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
            c.history_loaded = true;
            c.local_transcript_mtime_ms = old_snap.mtime_ms;
            c.local_transcript_len = old_snap.file_len;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
                "\n",
                r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"第二轮半途落盘"}"#,
                "\n"
            ),
        )
        .unwrap();
        let c_before_partial = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_before_partial, gemini_root.clone())
            .await;
        let after_partial = ag.conversation(tid).await.unwrap();
        assert!(after_partial.passive_wakeup.dirty_since_sync);
        assert_eq!(
            after_partial
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index),
            Some(2),
            "非脏重读遇到半途 ActiveOrPending 置脏前必须保留旧基线到 pre_dirty_baseline"
        );
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
                "\n",
                r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"第二轮半途落盘"}"#,
                "\n",
                r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"第二轮完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, after_partial, gemini_root.clone())
            .await;
        let recovered_1a = ag.conversation(tid).await.unwrap();
        assert!(
            !recovered_1a.passive_wakeup.dirty_since_sync
                && recovered_1a
                    .passive_wakeup
                    .last_known_tail
                    .and_then(|cur| cur.step_index)
                    == Some(4),
            "多轮会话在磁盘落盘新 DONE 后必须正常清脏并捕获 step=4"
        );

        // 2) R8-3B：双文件同毫秒交错落盘（transcript_full.jsonl 先落盘 step=6 DONE，transcript.jsonl 同时间戳先半途 ActiveOrPending），
        //    随后仅 transcript.jsonl 补全为 step=6 DONE 且 transcript_full.jsonl 未再变化（!needs_read）时，必须由 !needs_read O(1) 尾读自愈清脏。
        let t_dual = std::time::SystemTime::now();
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            let prev_mtime = c.local_transcript_mtime_ms;
            let prev_len = c.local_transcript_len;
            c.passive_wakeup.mark_dirty_for_new_work(prev_mtime, prev_len);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"第二轮完成"}"#,
                "\n",
                r#"{"step_index":5,"type":"USER_INPUT","status":"DONE","content":"第三轮"}"#,
                "\n",
                r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"第三轮完整完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        std::fs::write(&compact_path, r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"RUN"#)
            .unwrap();
        std::fs::OpenOptions::new().write(true).open(&full_path).unwrap().set_modified(t_dual).unwrap();
        std::fs::OpenOptions::new().write(true).open(&compact_path).unwrap().set_modified(t_dual).unwrap();
        let c_before_dual = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_before_dual, gemini_root.clone())
            .await;
        let after_half_dual = ag.conversation(tid).await.unwrap();
        assert!(
            after_half_dual.passive_wakeup.dirty_since_sync
                && after_half_dual.passive_wakeup.last_known_tail.is_none(),
            "compact 半行 JSON 导致 ActiveOrPending 时必须保持脏态"
        );
        // 仅更新 compact 完成落盘（保持 full 的 mtime/len 不变，使下一次 sync 命中 !needs_read）
        std::fs::write(
            &compact_path,
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"第三轮紧凑完成"}"#,
        )
        .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&compact_path)
            .unwrap()
            .set_modified(t_dual + std::time::Duration::from_millis(20))
            .unwrap();
        let synced_dual = ag
            .sync_local_transcript_from_root(tid, after_half_dual, gemini_root.clone())
            .await;
        assert!(!synced_dual, "full 未变化应走 !needs_read 路径");
        let after_dual_heal = ag.conversation(tid).await.unwrap();
        assert!(
            !after_dual_heal.passive_wakeup.dirty_since_sync
                && after_dual_heal
                    .passive_wakeup
                    .last_known_tail
                    .and_then(|cur| cur.step_index)
                    == Some(6),
            "!needs_read 路径必须在推进门禁放行后自愈清脏并捕获 step=6"
        );

        // 3) R8-2B：settle_passive_active(None) 回退保存同源 canonical 水位时，
        //    即使旧轮 compact 比 full 晚 50ms，sync_local_transcript_from_root 也必须拒绝误采旧 DONE。
        let t_old_full = std::time::SystemTime::now() - std::time::Duration::from_secs(3);
        let t_old_compact = t_old_full + std::time::Duration::from_millis(50);
        std::fs::write(
            &full_path,
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮6完整"}"#,
        )
        .unwrap();
        std::fs::write(
            &compact_path,
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮6紧凑"}"#,
        )
        .unwrap();
        std::fs::OpenOptions::new().write(true).open(&full_path).unwrap().set_modified(t_old_full).unwrap();
        std::fs::OpenOptions::new().write(true).open(&compact_path).unwrap().set_modified(t_old_compact).unwrap();
        let (_, old_full_mtime, old_full_len) =
            local_store::find_local_transcript_file(&gemini_root, "audit").unwrap();
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.local_transcript_mtime_ms = old_full_mtime;
            c.local_transcript_len = old_full_len;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.turn_id = Some("agy-turn-r8-2".into());
            c.passive_wakeup.started_at_ms = Some(now_ms());
            c.passive_wakeup.baseline_tail = c
                .passive_wakeup
                .effective_baseline(c.local_transcript_mtime_ms, c.local_transcript_len);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.settle_passive_active(tid, None, true, None, false).await;
        let after_skew_settle = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, after_skew_settle, gemini_root.clone())
            .await;
        let after_skew_sync = ag.conversation(tid).await.unwrap();
        assert!(
            after_skew_sync.passive_wakeup.dirty_since_sync
                && after_skew_sync.passive_wakeup.last_known_tail.is_none(),
            "compact 比 full 晚 50ms 的同一旧轮不得击穿同源 canonical 水位防护"
        );

        // 4) R8-1B：新建会话首轮尚未落盘转录即失败，第 2 轮（turns.len()==2）首次成功落盘时，
        //    不受 `turns.len() <= 1` 误拦，经 `confirmed_no_transcript_on_disk` / `allow_unbaselined_idle_capture` 正常首捕并清脏。
        let _ = std::fs::remove_file(&full_path);
        let _ = std::fs::remove_file(&compact_path);
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.passive_wakeup.reset_all();
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        // 模拟重启后第 2 轮派发前 sync 确认磁盘尚无任何转录文件，再调用 mark_dirty_for_new_work。
        let c_no_file = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_no_file, gemini_root.clone())
            .await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            assert!(
                c.passive_wakeup.confirmed_no_transcript_on_disk,
                "磁盘确认无转录文件后必须记录 confirmed_no_transcript_on_disk"
            );
            c.passive_wakeup.mark_dirty_for_new_work(0, 0);
            assert!(c.passive_wakeup.allow_unbaselined_idle_capture);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第2轮首次落盘"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第2轮完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        let c_after_retry_write = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_after_retry_write, gemini_root.clone())
            .await;
        let recovered_1b = ag.conversation(tid).await.unwrap();
        assert!(
            !recovered_1b.passive_wakeup.dirty_since_sync
                && recovered_1b
                    .passive_wakeup
                    .last_known_tail
                    .and_then(|cur| cur.step_index)
                    == Some(2),
            "首轮无转录失败后第 2 轮（turns.len()>=2）首次落盘必须正常捕获 step=2 并清脏"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round9_regressions_settle_gen_toctou_unreachable_root_and_unbaselined_dirty_recovery() {
        let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = dir.path().join("gemini-r9");
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let full_path = logs_dir.join("transcript_full.jsonl");

        // 1) R9-3：根目录不可达（如 WSL 停机 / 9P 瞬断）时，sync_local_transcript_from_root 绝不得误置 confirmed_no_transcript_on_disk=true。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.passive_wakeup.reset_all();
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        let unreachable_root = dir.path().join("nonexistent-wsl-root");
        let c_snap = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_snap, unreachable_root)
            .await;
        assert!(
            !ag.conversation(tid)
                .await
                .unwrap()
                .passive_wakeup
                .confirmed_no_transcript_on_disk,
            "根目录不可达时绝不能误将已有会话标为 confirmed_no_transcript_on_disk=true"
        );

        // 2) R9-4：spawn_capture_idle_transcript_tail 必须核对 passive_settle_gen，
        //    并发经历被动唤醒激活并 settle_passive_active(None) 后，旧尾捕获不得反向清脏写回旧 step。
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-r9-1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] }]
            })]
            .into();
            c.active_turn_id = None;
            c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
            c.history_loaded = true;
            c.local_transcript_mtime_ms = old_snap.mtime_ms;
            c.local_transcript_len = old_snap.file_len;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
            c.passive_wakeup
                .mark_dirty_for_new_work(old_snap.mtime_ms, old_snap.file_len);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        // 触发异步尾捕获（此时磁盘仍停留 step=2，进入 20ms 重试窗口）。
        ag.spawn_capture_idle_transcript_tail(tid);
        // 在重试完成前，模拟并发推进到 step=4 并经历一次被动唤醒 + settle_passive_active(None)（递增 passive_settle_gen）。
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.passive_wakeup.turn_id = Some("agy-turn-r9-1".into());
            c.passive_wakeup.started_at_ms = Some(now_ms());
            let _ = ag.bump_passive_settle_gen(tid);
        }
        ag.settle_passive_active(tid, None, true, None, false).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        let after_race = ag.conversation(tid).await.unwrap();
        assert!(
            after_race.passive_wakeup.dirty_since_sync
                && after_race.passive_wakeup.last_known_tail.is_none(),
            "并发被动唤醒已递增 passive_settle_gen 后，早先派发的 spawn_capture_idle_transcript_tail 绝不得反向清脏"
        );

        // 3) R9-5A：处于 `(dirty=true, pre_dirty_baseline=None, allow_unbaselined=false)` 时，
        //    首次读到来源不明的 IdleYielded(step=4) 应保持脏态并锚定 pre_dirty_baseline=Some(step=4)，
        //    下一次真正推进到 step=6 时正常清脏；且一次性 allow_unbaselined 在第二波激活时必须撤销。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.dirty_since_sync = true;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        let c_stuck = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_stuck, gemini_root.clone())
            .await;
        let after_anchor = ag.conversation(tid).await.unwrap();
        assert!(
            after_anchor.passive_wakeup.dirty_since_sync
                && after_anchor.passive_wakeup.last_known_tail.is_none()
                && after_anchor
                    .passive_wakeup
                    .pre_dirty_baseline
                    .and_then(|cur| cur.step_index)
                    == Some(4),
            "来源不明的 IdleYielded(step=4) 必须保守保持脏态并锚定 pre_dirty_baseline=Some(4)"
        );
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
                "\n",
                r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2完成"}"#,
                "\n",
                r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"推进完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, after_anchor, gemini_root.clone())
            .await;
        let after_heal_5a = ag.conversation(tid).await.unwrap();
        assert!(
            !after_heal_5a.passive_wakeup.dirty_since_sync
                && after_heal_5a
                    .passive_wakeup
                    .last_known_tail
                    .and_then(|cur| cur.step_index)
                    == Some(6),
            "锚定 pre_dirty_baseline 后磁盘推进到 step=6 必须正常清脏"
        );
        // 验证一次性 allow_unbaselined 在跨波进入 Wave 2 时被撤销。
        {
            let mut pw = PassiveWakeupState::default();
            pw.dirty_since_sync = true;
            pw.allow_unbaselined_idle_capture = true;
            pw.dirty_authorization_consumed = true;
            pw.on_enter_passive_wave();
            assert!(!pw.allow_unbaselined_idle_capture);
            assert!(!pw.dirty_authorization_consumed);
        }

        // 4) R9-2A & R9-2B：转录越过 32 MiB 后，from_canonical_watermark 基线可经 canonical_any 正常清脏，
        //    且 rewound_transcript_len 在越过 32 MiB 后能被 probe_passive_transcript_tail 放行并由 sync 清零。
        let large_base_len: u64 = 33 * 1024 * 1024;
        {
            let mut f = std::fs::File::create(&full_path).unwrap();
            f.set_len(large_base_len).unwrap();
            use std::io::{Seek, Write};
            f.seek(std::io::SeekFrom::End(0)).unwrap();
            f.write_all(
                b"\n{\"step_index\":10,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"33MiB\xE5\xAE\x8C\xE6\x88\x90\"}\n",
            )
            .unwrap();
        }
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.local_transcript_mtime_ms = 1_000;
            c.local_transcript_len = 31 * 1024 * 1024;
            c.rewound_transcript_len = Some(31 * 1024 * 1024);
            c.passive_wakeup.reset_all();
            c.passive_wakeup.dirty_since_sync = true;
            c.passive_wakeup.pre_dirty_baseline = Some(
                local_store::TranscriptTailCursor::from_canonical_watermark(1_000, 31 * 1024 * 1024),
            );
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        let large_probe = ag.probe_passive_transcript_tail(tid).await;
        assert_eq!(
            large_probe.state,
            local_store::TranscriptTailState::IdleYielded,
            "文件越过 32 MiB 且大于 rewound_transcript_len 时 probe_passive_transcript_tail 不得永久返回 Unknown"
        );
        assert_eq!(large_probe.step_index, Some(10));
        let c_large = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_large, gemini_root.clone())
            .await;
        let after_large_sync = ag.conversation(tid).await.unwrap();
        assert!(
            !after_large_sync.passive_wakeup.dirty_since_sync
                && after_large_sync
                    .passive_wakeup
                    .last_known_tail
                    .and_then(|cur| cur.step_index)
                    == Some(10),
            "越过 32 MiB 后 from_canonical_watermark 必须经 canonical_any 正常清脏并捕获 step=10"
        );
        assert!(
            after_large_sync.rewound_transcript_len.is_none(),
            "越过 32 MiB 且大于旧回退水位后 sync_local_transcript_from_root 必须清零 rewound_transcript_len"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round10_regressions_oneshot_allow_revocation_stale_db_watermark_and_large_rewind_sync() {
        let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = dir.path().join("gemini-r10");
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let full_path = logs_dir.join("transcript_full.jsonl");
        let compact_path = logs_dir.join("transcript.jsonl");

        // 1) R10-2：新建会话（confirmed_no_transcript_on_disk=true）启动 Turn 1 后紧接进入 Wave 1，
        //    on_enter_passive_wave() 必须撤销一次性许可与 confirmed_no_transcript_on_disk，
        //    绝不让 Wave 1 settle_passive_active(None) 后的同步误采 Turn 1 旧 DONE (step=2) 清脏。
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-r10-1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
            })]
            .into();
            c.active_turn_id = None;
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.passive_wakeup = PassiveWakeupState::new_without_transcript();
            c.passive_wakeup.mark_dirty_for_new_work(0, 0);
            assert!(c.passive_wakeup.allow_unbaselined_idle_capture);
            assert!(c.passive_wakeup.dirty_authorization_consumed);
            assert!(!c.passive_wakeup.confirmed_no_transcript_on_disk);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Wave 1 续跑中" }
            }),
        )
        .await;
        let during_wave1 = ag.conversation(tid).await.unwrap();
        assert!(during_wave1.passive_wakeup.is_active());
        assert!(
            !during_wave1.passive_wakeup.allow_unbaselined_idle_capture,
            "进入 Wave 1 时必须撤销 Turn 1 的一次性无基线许可"
        );
        ag.settle_passive_active(tid, None, true, None, false).await;
        let after_wave1_settle = ag.conversation(tid).await.unwrap();
        assert!(!after_wave1_settle.passive_wakeup.allow_unbaselined_idle_capture);
        let _ = ag
            .sync_local_transcript_from_root(tid, after_wave1_settle, gemini_root.clone())
            .await;
        let after_stale_t1_sync = ag.conversation(tid).await.unwrap();
        assert!(
            after_stale_t1_sync.passive_wakeup.dirty_since_sync
                && after_stale_t1_sync.passive_wakeup.last_known_tail.is_none()
                && after_stale_t1_sync
                    .passive_wakeup
                    .pre_dirty_baseline
                    .and_then(|cur| cur.step_index)
                    == Some(2),
            "Wave 1 未刷盘前读到 Turn 1 旧 DONE(step=2) 必须保持脏态并锚定 pre_dirty_baseline=Some(2)"
        );

        // 验证 record_observed_tail(ActiveOrPending) 与 RewoundInPlace 同样受一次性撤销保护。
        {
            let mut pw = PassiveWakeupState::default();
            let active_snap = local_store::TranscriptTailSnapshot {
                state: local_store::TranscriptTailState::ActiveOrPending,
                step_index: Some(3),
                file_len: 100,
                mtime_ms: 1_000,
                is_compact: false,
                canonical_mtime_ms: Some(1_000),
                canonical_file_len: 100,
            };
            pw.record_observed_tail(&active_snap, None, None);
            assert!(pw.allow_unbaselined_idle_capture);
            assert!(pw.dirty_authorization_consumed);
            pw.on_enter_passive_wave();
            assert!(!pw.allow_unbaselined_idle_capture);

            let mut rw_pw = PassiveWakeupState::default();
            rw_pw.dirty_since_sync = true;
            rw_pw.allow_unbaselined_idle_capture = true;
            rw_pw.mark_dirty_for_new_work(0, 0);
            assert!(rw_pw.allow_unbaselined_idle_capture);
            assert!(rw_pw.dirty_authorization_consumed);
            rw_pw.on_enter_passive_wave();
            assert!(!rw_pw.allow_unbaselined_idle_capture);
            let done_snap = local_store::TranscriptTailSnapshot {
                state: local_store::TranscriptTailState::IdleYielded,
                step_index: Some(4),
                file_len: 200,
                mtime_ms: 2_000,
                is_compact: false,
                canonical_mtime_ms: Some(2_000),
                canonical_file_len: 200,
            };
            assert!(
                !rw_pw.can_capture_idle_tail(&done_snap),
                "撤销许可后即使 rewound_transcript_len 仍存在也不得绕过一次性门禁放行旧 DONE"
            );
        }

        // 2) R10-3：受管轮次 dispatch_turn_releasing 启动后必须失效持久化到 DB 的旧水位 local_transcript_mtime_ms/len
        //    （同时运行期 pre_dirty_baseline 完整保留），防止服务重启后拿陈旧水位误放行旧 DONE。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.active_turn_id = None;
            c.passive_wakeup.reset_all();
            c.local_transcript_mtime_ms = 1_234_567;
            c.local_transcript_len = 9_876;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        {
            let lc = ag.lifecycle_gate.read().await;
            let g = ag.lock(tid).await.lock_owned().await;
            let mut guard_slot = Some(g);
            let mut lc_slot = Some(lc);
            let _ = ag
                .dispatch_turn_releasing(
                    tid,
                    &rt,
                    &json!({ "prompt": "测试水位失效" }),
                    None,
                    &mut guard_slot,
                    &mut lc_slot,
                )
                .await
                .unwrap();
        }
        let after_dispatch = ag.conversation(tid).await.unwrap();
        assert_eq!(
            (
                after_dispatch.local_transcript_mtime_ms,
                after_dispatch.local_transcript_len
            ),
            (0, 0),
            "dispatch_turn_releasing 必须失效持久化旧水位以防服务重启后 Fail-Open"
        );
        assert_eq!(
            after_dispatch
                .passive_wakeup
                .pre_dirty_baseline
                .map(|cur| (cur.mtime_ms, cur.file_len)),
            Some((1_234_567, 9_876)),
            "运行期 pre_dirty_baseline 仍须完整保留启动前旧水位"
        );
        // 等待测试夹具 turn 结束再测 R10-4。
        tokio::time::timeout(Duration::from_secs(3), async {
            while ag.conversation(tid).await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("测试夹具受管轮次应在短时间内结束");

        // 3) R10-4：transcript_full.jsonl 越过 32 MiB 且 transcript.jsonl <= 32 MiB 时，
        //    sync_local_transcript_strict_for_edit 与 !needs_read 均按无上限同源文件长度清零 rewound_transcript_len。
        let large_len: u64 = 33 * 1024 * 1024;
        {
            let mut f = std::fs::File::create(&full_path).unwrap();
            f.set_len(large_len).unwrap();
            use std::io::{Seek, Write};
            f.seek(std::io::SeekFrom::End(0)).unwrap();
            f.write_all(
                b"\n{\"step_index\":8,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"33MiB\"}\n",
            )
            .unwrap();
        }
        std::fs::write(
            &compact_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"回退后消息"}"#,
                "\n",
                r#"{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"紧凑版回复"}"#,
                "\n"
            ),
        )
        .unwrap();
        let (_, compact_mtime, compact_len) =
            local_store::find_local_transcript_file(&gemini_root, "audit").unwrap();
        assert!(compact_len < 31 * 1024 * 1024);
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.active_turn_id = None;
            c.passive_wakeup.reset_all();
            c.rewound_transcript_len = Some(31 * 1024 * 1024);
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        let c_for_edit = ag.conversation(tid).await.unwrap();
        ag.sync_local_transcript_strict_for_edit(tid, &c_for_edit)
            .await
            .unwrap();
        assert!(
            ag.conversation(tid).await.unwrap().rewound_transcript_len.is_none(),
            "sync_local_transcript_strict_for_edit 必须按无上限同源 full 长度清零 rewound_transcript_len"
        );
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
            c.history_loaded = true;
            c.local_transcript_mtime_ms = compact_mtime;
            c.local_transcript_len = compact_len;
            c.rewound_transcript_len = Some(31 * 1024 * 1024);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        let c_no_read = ag.conversation(tid).await.unwrap();
        let synced = ag
            .sync_local_transcript_from_root(tid, c_no_read, gemini_root.clone())
            .await;
        assert!(!synced);
        assert!(
            ag.conversation(tid).await.unwrap().rewound_transcript_len.is_none(),
            "!needs_read 路径在 canonical_len 越过回退水位时也必须清零 rewound_transcript_len"
        );
    }

    #[tokio::test]
    async fn passive_wakeup_round11_regressions_local_dirty_fail_closed_oneshot_pre_dirty_and_rewind_no_resurrect() {
        let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = dir.path().join("gemini-r11");
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let full_path = logs_dir.join("transcript_full.jsonl");

        // 1) R11-1：本机 Windows 实例在 dirty_since_sync=true && baseline_tail=None 时，
        //    probe_advanced_idle_tail 绝不得传递 local_started_at_ms 绕过 Fail-Closed 提前收敛。
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
                "\n",
                r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"Turn2"}"#,
                "\n",
                r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2刚落盘"}"#,
                "\n"
            ),
        )
        .unwrap();
        let snap4 = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            assert!(c.config.is_local(), "夹具必须为本机实例");
            c.turns = vec![json!({
                "id": "agy-turn-r11-1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
            })]
            .into();
            c.active_turn_id = None;
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.dirty_since_sync = true;
            c.passive_wakeup.turn_id = Some("agy-turn-r11-1".into());
            c.passive_wakeup.started_at_ms = Some(snap4.mtime_ms.saturating_add(10));
            c.passive_wakeup.baseline_tail = None;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        assert!(
            ag.probe_advanced_idle_tail(tid).await.is_none(),
            "本机实例在 dirty_since_sync=true && baseline_tail=None 时必须 Fail-Closed，不得放行旧 DONE"
        );

        // 2) R11-2：多轮会话 Turn 1(step=2) -> Turn 2(dirty, pre=2) -> 未捕 step=4 即进入 Wave 1 -> settle(None) -> sync，
        //    on_enter_passive_wave() 必须撤销已消费的 pre_dirty_baseline=Some(2)，防止 sync 误采 Turn 2 的 step=4 清脏；
        //    且连续 Turn 2 -> Turn 3 时 mark_dirty_for_new_work 同样必须撤销已消费的 pre_dirty_baseline=Some(2)。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.passive_wakeup.reset_all();
            c.passive_wakeup.last_known_tail = Some(local_store::TranscriptTailCursor {
                step_index: Some(2),
                file_len: 100,
                mtime_ms: 1_000,
                is_compact: false,
                from_canonical_watermark: false,
            });
            c.passive_wakeup.mark_dirty_for_new_work(0, 0);
            assert_eq!(
                c.passive_wakeup.pre_dirty_baseline.and_then(|cur| cur.step_index),
                Some(2)
            );
            assert!(c.passive_wakeup.dirty_authorization_consumed);
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Wave 1 紧随 Turn 2 启动" }
            }),
        )
        .await;
        assert!(
            ag.conversation(tid)
                .await
                .unwrap()
                .passive_wakeup
                .pre_dirty_baseline
                .is_none(),
            "进入 Wave 1 时必须撤销 Turn 2 已消费的 pre_dirty_baseline=Some(2)"
        );
        ag.settle_passive_active(tid, None, true, None, false).await;
        let after_wave1 = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, after_wave1, gemini_root.clone())
            .await;
        let after_sync = ag.conversation(tid).await.unwrap();
        assert!(
            after_sync.passive_wakeup.dirty_since_sync
                && after_sync.passive_wakeup.last_known_tail.is_none()
                && after_sync
                    .passive_wakeup
                    .pre_dirty_baseline
                    .and_then(|cur| cur.step_index)
                    == Some(4)
                && !after_sync.passive_wakeup.dirty_authorization_consumed,
            "Wave 1 事后同步读到 Turn 2 旧 DONE(step=4) 必须维持脏态并锚定为未消费的 pre_dirty_baseline=Some(4)"
        );

        {
            let mut pw = PassiveWakeupState::default();
            pw.last_known_tail = Some(local_store::TranscriptTailCursor {
                step_index: Some(2),
                file_len: 100,
                mtime_ms: 1_000,
                is_compact: false,
                from_canonical_watermark: false,
            });
            pw.mark_dirty_for_new_work(0, 0);
            assert_eq!(pw.pre_dirty_baseline.and_then(|c| c.step_index), Some(2));
            pw.mark_dirty_for_new_work(0, 0);
            assert!(
                pw.pre_dirty_baseline.is_none() && !pw.allow_unbaselined_idle_capture,
                "连续脏态受管轮次不得续借前序轮次已消费的 pre_dirty_baseline"
            );
        }

        // 3) R11-3：RewoundInPlace 后首轮重发消费一次性许可；未越过旧长度前再派发 Turn 3 / compact
        //    绝不得复活 allow_unbaselined_idle_capture，且已捕获 last_known_tail 不会被清空。
        {
            let mut pw = PassiveWakeupState::default();
            pw.reset_all();
            pw.dirty_since_sync = true;
            pw.allow_unbaselined_idle_capture = true;
            pw.mark_dirty_for_new_work(0, 0);
            assert!(pw.allow_unbaselined_idle_capture);
            assert!(pw.dirty_authorization_consumed);
            pw.mark_dirty_for_new_work(0, 0);
            assert!(
                !pw.allow_unbaselined_idle_capture && pw.pre_dirty_baseline.is_none(),
                "RewoundInPlace 首轮之后再发新轮不得复活已消费的无基线许可"
            );
            pw.reset_all();
            pw.last_known_tail = Some(local_store::TranscriptTailCursor {
                step_index: Some(10),
                file_len: 5_500,
                mtime_ms: 2_000,
                is_compact: false,
                from_canonical_watermark: false,
            });
            pw.mark_dirty_for_new_work(0, 0);
            assert_eq!(
                pw.pre_dirty_baseline.and_then(|c| c.step_index),
                Some(10),
                "已有 last_known_tail 时不得被 rewound 状态误清"
            );
            assert!(!pw.allow_unbaselined_idle_capture);
        }
    }

    #[tokio::test]
    async fn passive_wakeup_round12_regressions_dirty_canonical_no_resurrect_and_edit_sync_settle_gen_guard() {
        let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let gemini_root = dir.path().join("gemini-r12");
        *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        let logs_dir = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("audit")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let full_path = logs_dir.join("transcript_full.jsonl");

        // 1) R12-1A：脏态经 sync 写回旧 local_transcript_mtime_ms/len 后进入 Wave 1（on_enter_passive_wave 撤销授权并置 consumed=false），
        //    Wave 1 经 settle_passive_active(None) 退出时绝不得拿旧 local_transcript_mtime_ms/len 复活 pre_dirty_baseline。
        std::fs::write(
            &full_path,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        let snap2 = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "agy-turn-r12-1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
            })]
            .into();
            c.active_turn_id = None;
            c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
            c.history_loaded = true;
            c.passive_wakeup.reset_all();
            c.passive_wakeup.last_known_tail = Some(snap2.cursor());
            c.passive_wakeup.mark_dirty_for_new_work(snap2.mtime_ms, snap2.file_len);
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        // 前端刷新读到旧 Turn 1 文件，写回 local_transcript_mtime_ms/len 但保持 dirty=true, consumed=true。
        let c_dirty = ag.conversation(tid).await.unwrap();
        let _ = ag
            .sync_local_transcript_from_root(tid, c_dirty, gemini_root.clone())
            .await;
        let after_stale_read = ag.conversation(tid).await.unwrap();
        assert!(after_stale_read.local_transcript_mtime_ms > 0);
        assert!(after_stale_read.passive_wakeup.dirty_since_sync);
        // 进入 Wave 1（on_enter_passive_wave 撤销授权并把 consumed 归 false），随后无游标收敛。
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Wave 1 续跑" }
            }),
        )
        .await;
        ag.settle_passive_active(tid, None, true, None, false).await;
        let after_wave1_settle = ag.conversation(tid).await.unwrap();
        assert!(
            after_wave1_settle.passive_wakeup.dirty_since_sync
                && after_wave1_settle.passive_wakeup.pre_dirty_baseline.is_none()
                && after_wave1_settle.passive_wakeup.last_canonical_watermark.is_none(),
            "脏态经 on_enter_passive_wave 撤销授权后，settle_passive_active(None) 绝不得拿旧 local_transcript_mtime_ms 复活 pre_dirty_baseline"
        );

        // 2) R12-1B：处于 Fail-Closed 脏态 (dirty=true, pre=None, allow=false, consumed=false) 时，
        //    mark_dirty_for_new_work 绝不得拿残留 local_transcript_mtime_ms/len 复活 pre_dirty_baseline。
        {
            let mut pw = PassiveWakeupState::default();
            pw.dirty_since_sync = true;
            pw.mark_dirty_for_new_work(1_000, 100);
            assert!(
                pw.pre_dirty_baseline.is_none()
                    && pw.last_canonical_watermark.is_none()
                    && !pw.allow_unbaselined_idle_capture,
                "脏态下 mark_dirty_for_new_work 绝不得复活旧 local_transcript_mtime_ms/len"
            );
        }

        // 3) R12-2：sync_local_transcript_strict_for_edit 读盘期间若并发发生被动唤醒并收敛（passive_settle_gen 变化），
        //    必须外层直接返回 409，绝不拿过期读盘覆写刚清零的 local_transcript_mtime_ms/len。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.active_turn_id = None;
            c.passive_wakeup.reset_all();
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        }
        // 在 sync_local_transcript_strict_for_edit 执行期间抢先推进 passive_settle_gen：
        // 为稳定触发读盘后写锁前代次变化，先持住 saved 锁让 edit sync 停在获取 saved 锁处，期间递增 passive_settle_gen。
        let c_for_edit = ag.conversation(tid).await.unwrap();
        let saved_guard = ag.saved.lock().await;
        let ag_clone = ag.clone();
        let edit_sync_task = tokio::spawn(async move {
            ag_clone
                .sync_local_transcript_strict_for_edit(tid, &c_for_edit)
                .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = ag.bump_passive_settle_gen(tid);
        drop(saved_guard);
        let edit_err = edit_sync_task
            .await
            .unwrap()
            .expect_err("并发 passive_settle_gen 变化时 sync_local_transcript_strict_for_edit 必须返回 409");
        assert!(
            edit_err.to_string().contains("核对期间发生了新的原生执行"),
            "错误信息应明确提示并发原生执行: {edit_err}"
        );
        let after_aborted_edit = ag.conversation(tid).await.unwrap();
        assert_eq!(
            (
                after_aborted_edit.local_transcript_mtime_ms,
                after_aborted_edit.local_transcript_len
            ),
            (0, 0),
            "被 409 拒绝的过期编辑同步绝不得覆写已清零的 local_transcript_mtime_ms/len"
        );
    }

    #[tokio::test]
    async fn editable_last_message_blocks_acp_trailing_error_and_allows_mid_turn_error() {
        let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let fake_gemini = tempfile::tempdir().unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
        let native_id = ag.conversation(tid).await.unwrap().native_id;
        let logs_dir = fake_gemini
            .path()
            .join("antigravity-cli")
            .join("brain")
            .join(&native_id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_row = json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": "2026-12-04T00:00:00Z",
            "content": "<USER_REQUEST>\ntest prompt\n</USER_REQUEST>"
        });
        std::fs::write(
            logs_dir.join("transcript_full.jsonl"),
            format!("{}\n", serde_json::to_string(&transcript_row).unwrap()),
        )
        .unwrap();
        let meta = std::fs::metadata(logs_dir.join("transcript_full.jsonl")).unwrap();
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        // 1) 末轮 status=completed、error=null，但尾项为 ACP 拆出的 error 项：禁止编辑、视图 editableMessage 为 null、editMessage 返回 409。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "turn-acp-err",
                "status": "completed",
                "items": [
                    { "id": "user-err", "type": "userMessage", "content": [{ "type": "text", "text": "test prompt" }] },
                    { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "HTTP 400" }
                ]
            })]
            .into();
            c.edit_history_head = "agy-head-err".into();
            c.local_transcript_mtime_ms = mtime_ms;
            c.local_transcript_len = meta.len();
            c.history_loaded = true;
        }
        let rewind_calls = Arc::new(AtomicU64::new(0));
        let calls_hook = rewind_calls.clone();
        *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, _| {
            calls_hook.fetch_add(1, Ordering::SeqCst);
            Ok(rewind_tui::RewindOutcome::RewoundInPlace)
        }));
        let err_conv = ag.conversation(tid).await.unwrap();
        assert!(
            err_conv.editable_last_message().is_none(),
            "尾项为 ACP error 的已完成末轮必须禁止编辑"
        );
        let err_view = err_conv.view(false, "audit", None, None);
        assert!(err_view["editableMessage"].is_null());
        assert_eq!(err_view["messageEditReady"], false);
        assert_eq!(err_view["lastTurnOutcome"]["status"], "failed");
        assert_eq!(err_view["lastTurnOutcome"]["kind"], "failed");
        assert_eq!(err_view["priority"]["attentionState"], "error");
        assert_eq!(err_view["priority"]["error"], true);
        assert_eq!(
            err_conv.displayed_turn(&err_conv.turns[0])["items"][0]["messageMetadata"]["editable"],
            false
        );
        let edit_err = ag
            .command(
                "editMessage",
                &json!({
                    "threadId": tid,
                    "turnId": "turn-acp-err",
                    "messageId": "user-err",
                    "historyHead": "agy-head-err",
                    "prompt": "retry prompt"
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(
            edit_err.downcast_ref::<ApiError>().map(|e| e.code),
            Some(409),
            "报错末轮调用 editMessage 必须返回 409: {edit_err:#}"
        );
        assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);

        // 2) 中途出现 ACP error 项但尾项为正常助手回复的已完成末轮：仍允许编辑。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![json!({
                "id": "turn-mid-err",
                "status": "completed",
                "items": [
                    { "id": "user-mid", "type": "userMessage", "content": [{ "type": "text", "text": "test prompt" }] },
                    { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "transient error" },
                    { "id": "agy-msg-3", "type": "agentMessage", "status": "completed", "text": "final ok" }
                ]
            })]
            .into();
        }
        let ok_conv = ag.conversation(tid).await.unwrap();
        assert_eq!(
            ok_conv.editable_last_message(),
            Some(("turn-mid-err".into(), "user-mid".into())),
            "中途出现 error 项但尾项正常收尾的末轮仍应允许编辑"
        );
        let ok_view = ok_conv.view(false, "audit", None, None);
        assert_eq!(ok_view["editableMessage"]["turnId"], "turn-mid-err");
        assert_eq!(ok_view["editableMessage"]["messageId"], "user-mid");
        assert_eq!(ok_view["messageEditReady"], true);
        assert_eq!(ok_view["lastTurnOutcome"]["status"], "completed");
        assert_eq!(ok_view["lastTurnOutcome"]["kind"], "completed");
        assert_eq!(ok_view["priority"]["error"], false);
    }

    /// 用户要求（AGY-003，2026-12-06）：点击“停止”后原生确认取消的最后一条消息仍可编辑。
    /// 真实 agy 1.5.24 隔离验证过停止后的末轮能被官方 `/rewind` 原位回退（见 `editable_last_message` 注释），
    /// 这里锁定 Elves 侧的边界：只放行无错误的 `interrupted`；服务重启补记的中断（带 error）与 `failed` 继续拒绝。
    #[tokio::test]
    async fn editable_last_message_allows_native_cancelled_last_turn() {
        let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        // editMessage 在门禁前会先同步本地转录，必须有与已保存水位一致的转录文件，否则返回的是“找不到转录”而不是门禁错误。
        let fake_gemini = tempfile::tempdir().unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
        let native_id = ag.conversation(tid).await.unwrap().native_id;
        let logs_dir = fake_gemini
            .path()
            .join("antigravity-cli")
            .join("brain")
            .join(&native_id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_row = json!({
            "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-06T00:00:00Z", "content": "<USER_REQUEST>\n写一篇长文\n</USER_REQUEST>"
        });
        std::fs::write(
            logs_dir.join("transcript_full.jsonl"),
            format!("{}\n", serde_json::to_string(&transcript_row).unwrap()),
        )
        .unwrap();
        let meta = std::fs::metadata(logs_dir.join("transcript_full.jsonl")).unwrap();
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let transcript_len = meta.len();
        let user = |id: &str| json!({ "id": id, "type": "userMessage", "content": [{ "type": "text", "text": "写一篇长文" }] });
        let set_last_turn = |turn: Value| {
            let ag = ag.clone();
            async move {
                let mut saved = ag.saved.lock().await;
                let c = saved.conversations.get_mut(tid).unwrap();
                c.turns = vec![turn].into();
                c.edit_history_head = "agy-head-stop".into();
                c.local_transcript_mtime_ms = mtime_ms;
                c.local_transcript_len = transcript_len;
                c.history_loaded = true;
            }
        };

        // 1) 用户点“停止”：原生 stopReason=cancelled → 末轮 interrupted、无 error，且保留 _stopRequested 标记。
        set_last_turn(json!({
            "id": "turn-stopped", "status": "interrupted", "_stopRequested": true,
            "items": [user("user-stopped"), { "id": "agy-msg-1", "type": "agentMessage", "status": "interrupted", "text": "第一小节……" }]
        })).await;
        let stopped = ag.conversation(tid).await.unwrap();
        assert_eq!(
            stopped.editable_last_message(),
            Some(("turn-stopped".into(), "user-stopped".into())),
            "原生确认取消的末轮必须开放编辑"
        );
        let view = stopped.view(false, "audit", None, None);
        assert_eq!(view["messageEditReady"], true);
        assert_eq!(view["editableMessage"]["turnId"], "turn-stopped");
        assert_eq!(view["editableMessage"]["messageId"], "user-stopped");
        assert_eq!(stopped.displayed_turn(&stopped.turns[0])["items"][0]["messageMetadata"]["editable"], true);
        // 等待审批时仍不可编辑，与已完成末轮一致。
        assert_eq!(stopped.view(true, "audit", None, None)["messageEditReady"], false);

        // 2) 停止时模型还没输出任何内容（只有用户消息）也可编辑。
        set_last_turn(json!({ "id": "turn-stopped-early", "status": "interrupted", "_stopRequested": true, "items": [user("user-early")] })).await;
        assert_eq!(
            ag.conversation(tid).await.unwrap().editable_last_message(),
            Some(("turn-stopped-early".into(), "user-early".into()))
        );

        // 3) 其余中断/失败来源继续拒绝，并且 editMessage 在触发 /rewind 前返回 409。
        let rewind_calls = Arc::new(AtomicU64::new(0));
        let calls_hook = rewind_calls.clone();
        *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, _| {
            calls_hook.fetch_add(1, Ordering::SeqCst);
            Ok(rewind_tui::RewindOutcome::RewoundInPlace)
        }));
        for (label, turn) in [
            ("服务重启补记的中断（带 error）", json!({
                "id": "turn-restart", "status": "interrupted",
                "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启，请核对上下文后继续；未自动重发消息" },
                "items": [user("user-restart")]
            })),
            ("失败轮次", json!({ "id": "turn-failed", "status": "failed", "error": { "message": "boom" }, "items": [user("user-failed")] })),
            ("仍在进行中", json!({ "id": "turn-running", "status": "inProgress", "items": [user("user-running")] })),
        ] {
            let message_id = turn["items"][0]["id"].as_str().unwrap().to_owned();
            let turn_id = turn["id"].as_str().unwrap().to_owned();
            set_last_turn(turn).await;
            let conv = ag.conversation(tid).await.unwrap();
            assert!(conv.editable_last_message().is_none(), "{label}必须继续禁止编辑");
            assert_eq!(conv.view(false, "audit", None, None)["messageEditReady"], false, "{label}");
            let err = ag
                .command(
                    "editMessage",
                    &json!({ "threadId": tid, "turnId": turn_id, "messageId": message_id, "historyHead": "agy-head-stop", "prompt": "改一下" }),
                    &auth,
                )
                .await
                .unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().map(|e| e.code), Some(409), "{label}应返回 409: {err:#}");
        }
        assert_eq!(rewind_calls.load(Ordering::SeqCst), 0, "被拒绝的编辑不得触发 /rewind");
    }

    #[tokio::test]
    async fn run_prewarm_after_pty_ready_waits_for_signal_and_skips_when_dropped() {
        // 1) 通知被丢弃时直接返回 Err，不调用预热。
        let (tx_drop, rx_drop) = tokio::sync::oneshot::channel::<()>();
        drop(tx_drop);
        let calls_drop = Arc::new(AtomicU64::new(0));
        let calls_drop_clone = calls_drop.clone();
        let res_drop: anyhow::Result<u32> = run_prewarm_after_pty_ready(rx_drop, || async move {
            calls_drop_clone.fetch_add(1, Ordering::SeqCst);
            Ok(42)
        })
        .await;
        assert!(res_drop.is_err());
        assert_eq!(calls_drop.load(Ordering::SeqCst), 0);

        // 2) 收到通知后恰好调用一次预热并返回结果。
        let (tx_ok, rx_ok) = tokio::sync::oneshot::channel::<()>();
        let calls_ok = Arc::new(AtomicU64::new(0));
        let calls_ok_clone = calls_ok.clone();
        let task = tokio::spawn(async move {
            run_prewarm_after_pty_ready(rx_ok, || async move {
                calls_ok_clone.fetch_add(1, Ordering::SeqCst);
                Ok(7u32)
            })
            .await
        });
        tokio::task::yield_now().await;
        assert_eq!(calls_ok.load(Ordering::SeqCst), 0, "收到 PTY 就绪通知前不得提前启动预热");
        tx_ok.send(()).unwrap();
        assert_eq!(task.await.unwrap().unwrap(), 7);
        assert_eq!(calls_ok.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn fork_thread_supports_acp_session_fork_and_enforces_latest_turn_and_inheritance() {
        // 1) 校验 ACP initialize 能力判定（支持 camelCase 与 snake_case，拒绝未宣告或 false）。
        assert!(projection::supports_session_fork(&json!({
            "agentCapabilities": { "sessionCapabilities": { "fork": {} } }
        })));
        assert!(projection::supports_session_fork(&json!({
            "agentCapabilities": { "session_capabilities": { "fork": {} } }
        })));
        assert!(!projection::supports_session_fork(&json!({
            "agentCapabilities": { "sessionCapabilities": { "load": {} } }
        })));
        assert!(!projection::supports_session_fork(&json!({
            "agentCapabilities": { "sessionCapabilities": { "fork": false } }
        })));

        let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
        let tid = "antigravity-audit";
        let fake_gemini = tempfile::tempdir().unwrap();
        *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
        let calls_log = fake_gemini.path().join("acp-calls.jsonl");
        let mode_file = fake_gemini.path().join("acp-mode.txt");
        std::fs::write(&mode_file, "ok").unwrap();
        let fake_acp_js = fake_gemini.path().join("fake-fork-acp.js");
        std::fs::write(
            &fake_acp_js,
            format!(
                r#"
const fs = require('fs');
const readline = require('readline');
const callsPath = {calls_path};
const modePath = {mode_path};
const statePath = {state_path};
function nextCounter() {{
  let n = 0;
  try {{ n = parseInt(fs.readFileSync(statePath, 'utf8'), 10) || 0; }} catch {{}}
  n += 1;
  fs.writeFileSync(statePath, String(n));
  return n;
}}
readline.createInterface({{ input: process.stdin }}).on('line', line => {{
  let q;
  try {{ q = JSON.parse(line); }} catch {{ return; }}
  if (q.id === undefined) return;
  fs.appendFileSync(callsPath, JSON.stringify({{ method: q.method, params: q.params }}) + '\n');
  const mode = fs.readFileSync(modePath, 'utf8').trim();
  if (q.method === 'initialize') {{
    const sessionCapabilities = mode === 'unsupported'
      ? {{ resume: {{}}, close: {{}}, load: {{}}, list: {{}} }}
      : {{ resume: {{}}, close: {{}}, load: {{}}, list: {{}}, fork: {{}} }};
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        protocolVersion: 1,
        agentCapabilities: {{ sessionCapabilities }},
        agentInfo: {{ name: 'Antigravity ACP Server', version: '1.5.25' }}
      }}
    }}));
    return;
  }}
  if (q.method === 'authenticate') {{
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
    return;
  }}
  if (q.method === 'session/fork') {{
    if (mode === 'disconnect-on-fork') {{
      process.exit(0);
    }}
    if (mode === 'rpc-error-on-fork') {{
      console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, error: {{ code: -32602, message: 'session fork rejected' }} }}));
      return;
    }}
    const n = nextCounter();
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        sessionId: 'forked-native-' + n,
        models: {{ currentModelId: 'gemini-4-neon-high', availableModels: [] }},
        modes: {{ currentModeId: 'default', availableModes: [{{ id: 'default' }}, {{ id: 'accept-edits' }}, {{ id: 'auto' }}] }},
        configOptions: [
          {{ id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }}, {{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }}] }},
          {{ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{{ value: 'low', name: 'Low' }}, {{ value: 'high', name: 'High' }}] }},
          {{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{{ value: 'default' }}, {{ value: 'accept-edits' }}, {{ value: 'auto' }}] }}
        ]
      }}
    }}));
    return;
  }}
  if (q.method === 'session/set_config_option') {{
    if (mode === 'fail-option') {{
      console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, error: {{ code: -32602, message: 'option rejected' }} }}));
      return;
    }}
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        configOptions: [
          {{ id: 'model', category: 'model', currentValue: q.params.configId === 'model' ? q.params.value : 'gemini-4-carbon' }},
          {{ id: 'thought_level', category: 'thought_level', currentValue: q.params.configId === 'thought_level' ? q.params.value : 'low' }}
        ]
      }}
    }}));
    return;
  }}
  if (q.method === 'session/set_mode') {{
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
    return;
  }}
  console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
}});
"#,
                calls_path = serde_json::to_string(&calls_log.to_string_lossy().into_owned()).unwrap(),
                mode_path = serde_json::to_string(&mode_file.to_string_lossy().into_owned()).unwrap(),
                state_path = serde_json::to_string(&fake_gemini.path().join("fork-counter.txt").to_string_lossy().into_owned()).unwrap(),
            ),
        )
        .unwrap();
        #[cfg(windows)]
        let fake_exe = {
            let cmd = fake_gemini.path().join("fake-fork-agy.cmd");
            std::fs::write(&cmd, format!("@echo off\r\nnode \"{}\"\r\n", fake_acp_js.display())).unwrap();
            cmd
        };
        #[cfg(not(windows))]
        let fake_exe = {
            use std::os::unix::fs::PermissionsExt;
            let sh = fake_gemini.path().join("fake-fork-agy.sh");
            std::fs::write(&sh, format!("#!/bin/sh\nexec node \"{}\"\n", fake_acp_js.display())).unwrap();
            std::fs::set_permissions(&sh, std::fs::Permissions::from_mode(0o755)).unwrap();
            sh
        };

        // 准备含 2 轮已完成历史的源会话，设置非默认模型/思考深度/权限模式与上下文用量。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.config.executable = fake_exe.to_string_lossy().into_owned();
            c.model = "gemini-4-carbon".into();
            c.effort = "low".into();
            c.permission_mode = Some("accept-edits".into());
            c.supports_native_fork = Some(true);
            c.token_usage = json!({ "total": { "totalTokens": 20000 }, "modelContextWindow": 1000000 });
            c.turns = vec![
                json!({
                    "id": "turn-1",
                    "status": "completed",
                    "turnStartedAtMs": 1_700_000_001_000u64,
                    "turnCompletedAtMs": 1_700_000_002_000u64,
                    "items": [
                        { "id": "u1", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "第一轮问题" }] },
                        { "id": "a1", "type": "agentMessage", "status": "completed", "text": "第一轮回复" }
                    ]
                }),
                json!({
                    "id": "turn-2",
                    "status": "completed",
                    "turnStartedAtMs": 1_700_000_010_000u64,
                    "turnCompletedAtMs": 1_700_000_012_000u64,
                    "items": [
                        { "id": "u2", "type": "userMessage", "sentAtMs": 1_700_000_010_000u64, "content": [{ "type": "text", "text": "第二轮问题" }] },
                        { "id": "a2", "type": "agentMessage", "status": "completed", "text": "第二轮回复" }
                    ]
                }),
            ]
            .into();
        }

        // 2) 参数边界：拒绝 worktree / cwd 等目的地字段（400），拒绝较早轮次 turn-1（409），拒绝未知轮次（409）。
        for bad_payload in [
            json!({ "threadId": tid, "cwd": "C:\\other" }),
            json!({ "threadId": tid, "worktree": true }),
            json!({ "threadId": tid, "beforeTurnId": "turn-2" }),
            json!({ "threadId": tid, "turnId": "" }),
        ] {
            let err = ag.command("forkThread", &bad_payload, &auth).await.unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().map(|e| e.code), Some(400), "非法载荷应返回 400: {bad_payload}");
        }
        let early_err = ag
            .command("forkThread", &json!({ "threadId": tid, "turnId": "turn-1" }), &auth)
            .await
            .unwrap_err();
        assert_eq!(early_err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));
        assert!(early_err.to_string().contains("仅支持从最新进度分支"));

        let missing_err = ag
            .command("forkThread", &json!({ "threadId": tid, "turnId": "turn-missing" }), &auth)
            .await
            .unwrap_err();
        assert_eq!(missing_err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));

        // 3) 运行中与压缩中必须返回 409 拒绝分支。
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-2".into());
        }
        let active_err = ag.command("forkThread", &json!({ "threadId": tid }), &auth).await.unwrap_err();
        assert_eq!(active_err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.active_turn_id = None;
            c.compaction = json!({ "state": "running" });
        }
        let compact_err = ag.command("forkThread", &json!({ "threadId": tid }), &auth).await.unwrap_err();
        assert_eq!(compact_err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));
        {
            let mut saved = ag.saved.lock().await;
            saved.conversations.get_mut(tid).unwrap().compaction = json!({ "state": "idle" });
        }

        // 4) 从最后一条已结束回复（turn-2）分支成功：继承历史、模型、思考深度、权限模式、上下文占用并设置递增标题与 forkedFrom。
        let forked1 = ag
            .command("forkThread", &json!({ "threadId": tid, "turnId": "turn-2" }), &auth)
            .await
            .unwrap();
        assert_eq!(forked1["ok"], true);
        assert_eq!(forked1["status"], "created");
        assert_eq!(forked1["sourceThreadId"], tid);
        let fork1_id = forked1["threadId"].as_str().unwrap().to_owned();
        assert_eq!(fork1_id, "antigravity-forked-native-1");
        assert_eq!(forked1["conversationId"], fork1_id);
        assert_eq!(forked1["forkedFrom"]["threadId"], tid);
        assert_eq!(forked1["forkedFrom"]["baseTitle"], "隔离协议验证");
        assert_eq!(forked1["forkedFrom"]["turnId"], "turn-2");
        assert_eq!(forked1["warning"], "");

        let fork1_conv = ag.conversation(&fork1_id).await.unwrap();
        assert_eq!(fork1_conv.title, "隔离协议验证 (2)");
        assert_eq!(fork1_conv.model, "gemini-4-carbon");
        assert_eq!(fork1_conv.effort, "low");
        assert_eq!(fork1_conv.permission_mode.as_deref(), Some("accept-edits"));
        assert_eq!(fork1_conv.turns.len(), 2);
        assert!(fork1_conv.turns.iter().all(is_inherited_turn), "分支继承历史必须全部标为 _agyInheritedHistory");
        assert!(fork1_conv.editable_last_message().is_none(), "刚分支未发新消息前，继承末轮不得开放 /rewind 编辑");
        let fork1_view = fork1_conv.view_with_capabilities(false, "audit", None, None, None);
        assert_eq!(fork1_view["capabilities"]["forkThread"], true);
        assert_eq!(fork1_view["capabilities"]["forkHistory"], false);
        assert_eq!(fork1_view["forkedFrom"]["threadId"], tid);

        // 验证发给 ACP 的请求包含 session/fork 及继承选项设置。
        let logged: Vec<Value> = std::fs::read_to_string(&calls_log)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert!(logged.iter().any(|c| c["method"] == "session/fork" && c["params"]["sessionId"] == "audit"));
        assert!(logged.iter().any(|c| c["method"] == "session/set_config_option" && c["params"]["configId"] == "model" && c["params"]["value"] == "gemini-4-carbon"));
        assert!(logged.iter().any(|c| c["method"] == "session/set_config_option" && c["params"]["configId"] == "thought_level" && c["params"]["value"] == "low"));
        assert!(logged.iter().any(|c| c["method"] == "session/set_mode" && c["params"]["modeId"] == "accept-edits"));

        // 5) 在新分支上继续二次分支（不传 turnId，等价 /fork）：标题递增为 (3) 且保留原 baseTitle，不产生 (2) (2)。
        let forked2 = ag
            .command("forkThread", &json!({ "threadId": fork1_id }), &auth)
            .await
            .unwrap();
        assert_eq!(forked2["ok"], true);
        let fork2_id = forked2["threadId"].as_str().unwrap().to_owned();
        let fork2_conv = ag.conversation(&fork2_id).await.unwrap();
        assert_eq!(fork2_conv.title, "隔离协议验证 (3)");
        assert_eq!(fork2_conv.forked_from.as_ref().unwrap()["threadId"], fork1_id);
        assert_eq!(fork2_conv.forked_from.as_ref().unwrap()["baseTitle"], "隔离协议验证");

        // 6) 新分支后续产生仅包含分支点后新步骤的独立 transcript.jsonl 时，merge_local_turns 必须保留 2 轮继承历史并追加新轮次。
        let mut fork1_sync = fork1_conv.clone();
        let new_branch_turns = vec![json!({
            "id": "agy-local-turn-4",
            "status": "completed",
            "turnStartedAtMs": 1_700_000_099_000u64,
            "turnCompletedAtMs": 1_700_000_100_000u64,
            "items": [
                { "id": "u-new", "type": "userMessage", "sentAtMs": 1_700_000_099_000u64, "content": [{ "type": "text", "text": "分支后的新消息" }] },
                { "id": "a-new", "type": "agentMessage", "status": "completed", "text": "分支后的新回复" }
            ]
        })];
        let sync_outcome = fork1_sync.merge_local_turns(new_branch_turns, &[], &[]);
        assert!(sync_outcome.tail_changed);
        assert_eq!(fork1_sync.turns.len(), 3, "必须完整保留 2 轮继承历史并追加新分支轮次");
        assert_eq!(fork1_sync.turns[0]["id"], "turn-1");
        assert_eq!(fork1_sync.turns[1]["id"], "turn-2");
        assert_eq!(fork1_sync.turns[2]["id"], "agy-local-turn-4");

        // 7) 创建成功但模型同步失败：不得报整次失败诱发重复创建，应返回 ok:true + warning 且不挂载坏热连接。
        std::fs::write(&mode_file, "fail-option").unwrap();
        let forked_warn = ag
            .command("forkThread", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap();
        assert_eq!(forked_warn["ok"], true);
        let warn_id = forked_warn["threadId"].as_str().unwrap();
        assert!(forked_warn["warning"].as_str().unwrap().contains("模型或权限同步未确认"));
        assert!(!ag.runtimes.lock().await.contains_key(warn_id), "选项同步失败时应关闭热连接待下次发送重连");

        // 8) 源会话 model/effort 为空且 permissionMode 为 default（与 setup 默认一致）时，不得多发 session/set_config_option / set_mode RPC。
        std::fs::write(&mode_file, "ok").unwrap();
        let before_empty_model_calls = std::fs::read_to_string(&calls_log).unwrap().lines().count();
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.model.clear();
            c.effort.clear();
            c.permission_mode = Some("default".into());
        }
        let forked_default = ag
            .command("forkThread", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap();
        assert_eq!(forked_default["ok"], true);
        let default_fork_id = forked_default["threadId"].as_str().unwrap().to_owned();
        let default_fork_conv = ag.conversation(&default_fork_id).await.unwrap();
        assert_eq!(default_fork_conv.model, "gemini-4-neon", "空模型源会话分支后应回填 setup 默认模型");
        assert_eq!(default_fork_conv.effort, "high");
        assert_eq!(default_fork_conv.permission_mode.as_deref(), Some("default"));
        let added_calls: Vec<Value> = std::fs::read_to_string(&calls_log)
            .unwrap()
            .lines()
            .skip(before_empty_model_calls)
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert!(
            !added_calls.iter().any(|c| matches!(c["method"].as_str(), Some("session/set_config_option" | "session/set_mode"))),
            "空模型且默认权限源会话分支不应多发 set_config_option / set_mode: {added_calls:?}"
        );

        // 9) 源会话为 bypassPermissions 时正确继承无限制模式，且热连接以 dangerously_skip_permissions=true 启动。
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.permission_mode = Some("bypassPermissions".into());
        }
        let forked_bypass = ag
            .command("forkThread", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap();
        assert_eq!(forked_bypass["ok"], true);
        let bypass_id = forked_bypass["threadId"].as_str().unwrap().to_owned();
        assert_eq!(ag.conversation(&bypass_id).await.unwrap().permission_mode.as_deref(), Some("bypassPermissions"));
        assert_eq!(
            ag.runtimes.lock().await.get(&bypass_id).map(|rt| rt.dangerously_skip_permissions),
            Some(true)
        );

        // 10) 旧版 CLI 未宣告 sessionCapabilities.fork：返回 409 并自动将源会话 supports_native_fork 更新为 Some(false)；
        //     随后实时实例级 catalog_supports_fork 变为 Some(true)（如用户手动升级 CLI）时，视图必须优先采用新探测结果。
        std::fs::write(&mode_file, "unsupported").unwrap();
        let unsup_err = ag
            .command("forkThread", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap_err();
        assert_eq!(unsup_err.downcast_ref::<ApiError>().map(|e| e.code), Some(409));
        let downgraded = ag.conversation(tid).await.unwrap();
        assert_eq!(downgraded.supports_native_fork, Some(false));
        assert_eq!(
            downgraded.view_with_capabilities(false, "audit", None, None, Some(true))["capabilities"]["forkThread"],
            true,
            "实时实例级 catalog_supports_fork=true 必须优先于会话历史落盘的 Some(false)"
        );

        // 11) account_usage 实例汇总跳过 _agyInheritedHistory 继承轮次与尚未产生自有轮次的分支会话：
        //     既不重复计入源会话历史 Token，也不被空自有轮的新分支污染为 totalIncomplete。
        let cfg_for_usage = ag.conversation(tid).await.unwrap().config;
        let inst_id_for_usage = cfg_for_usage.instance_id();
        {
            let mut saved = ag.saved.lock().await;
            for conv_id in [tid, fork1_id.as_str()] {
                if let Some(c) = saved.conversations.get_mut(conv_id) {
                    c.turns[0]["_acpUsage"] = json!({
                        "inputTokens": 1000, "outputTokens": 100, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 1100
                    });
                    c.turns[1]["_acpUsage"] = json!({
                        "inputTokens": 500, "outputTokens": 50, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 550
                    });
                }
            }
            // fork1 新增一条自有轮次（200 in + 20 out = 220），其余新分支保持 0 条自有轮次。
            if let Some(c) = saved.conversations.get_mut(fork1_id.as_str()) {
                c.turns.push(json!({
                    "id": "fork1-own-turn-3",
                    "status": "completed",
                    "_acpUsage": {
                        "inputTokens": 200, "outputTokens": 20, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 220
                    },
                    "items": [
                        { "id": "u3", "type": "userMessage", "content": [{ "type": "text", "text": "分支新问题" }] },
                        { "id": "a3", "type": "agentMessage", "status": "completed", "text": "分支新答复" }
                    ]
                }));
            }
        }
        ag.usage_cache.lock().await.insert(
            inst_id_for_usage.clone(),
            CachedUsage {
                at: Instant::now(),
                response: json!({
                    "ok": true,
                    "backend": "antigravity",
                    "instanceId": inst_id_for_usage,
                    "usage": { "source": "antigravity-acp" }
                }),
            },
        );
        let usage_res = ag.account_usage(cfg_for_usage, false).await.unwrap();
        assert_eq!(usage_res["ok"], true);
        assert_eq!(
            usage_res["usage"]["acpSessionTokens"]["totalIncomplete"], false,
            "仅有继承历史的空自有轮分支会话不得把实例汇总污染为 totalIncomplete"
        );
        assert_eq!(
            usage_res["usage"]["acpSessionTokens"]["sessions"], 2,
            "仅统计存在自有轮次的源会话 tid 与 fork1，跳过无自有轮次的其余分支"
        );
        assert_eq!(
            usage_res["usage"]["acpSessionTokens"]["totalTokens"], 1870,
            "实例总 Token 应仅计入 tid(1650) + fork1自有轮(220)，不重复计入继承历史"
        );

        // 12) R2 回归：`session/fork` 写出后子进程断开连接（503）必须标记 outcome_unknown=true，防止幂等回执被判未发送而放行重复分支。
        std::fs::write(&mode_file, "disconnect-on-fork").unwrap();
        let disc_err = ag
            .command("forkThread", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap_err();
        let disc_api = disc_err.downcast_ref::<ApiError>().expect("应返回 ApiError");
        assert_eq!(disc_api.code, 503);
        assert!(
            disc_api.outcome_unknown,
            "session/fork 写出后断连必须标记 outcome_unknown=true，阻止重复创建"
        );

        // 13) R2 回归：`session/fork` 收到明确原生 JSON-RPC 拒绝时必须保持 outcome_unknown=false（确认未创建，允许修复后重试）。
        std::fs::write(&mode_file, "rpc-error-on-fork").unwrap();
        let rpc_err = ag
            .command("forkThread", &json!({ "threadId": tid }), &auth)
            .await
            .unwrap_err();
        let rpc_api = rpc_err.downcast_ref::<ApiError>().expect("应返回 ApiError");
        assert!(
            !rpc_api.outcome_unknown,
            "明确的原生 JSON-RPC 错误拒绝不得误标为 outcome_unknown"
        );

        // 清理新创建的测试热连接。
        for rt in ag.runtimes.lock().await.drain().map(|(_, rt)| rt) {
            rt.client.close().await;
        }
    }
}
