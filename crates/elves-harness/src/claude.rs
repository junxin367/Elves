//! Claude 会话只转交原版 CLI 的输入输出；账号、工具和上下文由指定 WSL 中的 Claude 管理。
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex, RwLock, mpsc, oneshot};

use super::{ApiError, HarnessAuthorization, HarnessController, now_ms};
use crate::service_transport::{WriteFrame, guarded_write, spawn_writer};

#[path = "claude_queue.rs"]
mod remote_queue;
use remote_queue::RemoteQueue;

#[path = "claude_usage.rs"]
mod subscription_usage;

#[path = "claude_controls.rs"]
mod native_controls;

#[path = "claude_subagents.rs"]
mod subagents;

#[path = "claude_skills.rs"]
mod skills;

#[path = "claude_tools.rs"]
mod tools;

// Claude Agent SDK（stream-json）传输：取代 daemon 后台任务与终端画面解析，见模块文档。
#[path = "claude_sdk/mod.rs"]
mod sdk;
pub use sdk::local_host::{CLAUDE_HOST_ARG, run_claude_host_process};

pub(crate) fn local_claude_home_dir() -> anyhow::Result<PathBuf> {
    Claude::local_claude_home()
}

#[cfg(windows)]
pub(crate) fn local_process_identity_created(pid: u32) -> Option<u64> {
    sdk::local_host::process_identity(pid).map(|(created, _)| created)
}

// 本机 Windows Claude 原生文件系统、历史读取、占用检测与目录信任实现，零 Python / WSL 依赖。
#[path = "claude_local/mod.rs"]
pub(crate) mod local;

// 会话存档的分文件持久化与改动追踪，见模块文档。
#[path = "claude_store.rs"]
mod store;
use store::{Conversations, Turns};
#[path = "claude_deletion.rs"]
mod deletion;

// 用户要求会话被其他应用持有时，在会话内提示“已在另一个应用中打开”；与 Codex 的占用提示同文案，前端按 externalWriter 展示。
const HELD_ELSEWHERE: &str = "已在另一个应用中打开";
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(60);
// 原生 stop 最多 30 秒、退出确认最多 15 秒；预留 5 秒读取状态，与生命周期总预算 55 秒同步。
const RELEASE_TIMEOUT: Duration = Duration::from_secs(50);
// 同一会话类型实例的完整模型目录缓存五分钟；新建与历史会话共用此期限。
const MODEL_CATALOG_TTL: Duration = Duration::from_secs(300);
const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_SHARED_FRAME_BYTES: usize = 64 * 1024 * 1024;

fn error(code: u16, message: impl Into<String>) -> anyhow::Error {
    ApiError::new(code, message.into()).into()
}

/// 写诊断日志。单元测试不写用户真实的诊断日志：此前测试曾把伪造的宿主失败、占用释放和存档损坏记录
/// 写进真实日志，排查线上问题时会被误当成真实事件。
pub(super) fn diagnose_event(event: &str, detail: Value) {
    if cfg!(test) {
        return;
    }
    let _ = crate::diagnostic_log::append_diagnostic_log(event, detail);
}

fn dispatched_unknown(mut failure: ApiError) -> ApiError {
    // Claude 原生回退/发送失败保留具体原因；结果未知不等于设备授权失效，且不能触发自动重发。
    failure.outcome_unknown = true;
    failure
}

pub(super) fn api_error(failure: anyhow::Error) -> anyhow::Error {
    if failure.downcast_ref::<ApiError>().is_some() {
        crate::sanitize_backend_api_error(failure)
    } else {
        let unknown = failure
            .downcast_ref::<crate::service_transport::DispatchFailure>()
            .is_some_and(|failure| failure.dispatched);
        let error = ApiError::new(503, format!("Claude 服务操作失败：{failure}"));
        if unknown {
            dispatched_unknown(error).into()
        } else {
            error.into()
        }
    }
}

// 项目指定的 Claude 测试发行版使用 WSL 注册名；未显式配置时的默认值和真实 WSL 测试共用此名称。
pub(super) const TEST_WSL_DISTRIBUTION: &str = "wsl-elves-us";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct WslConfig {
    pub distribution: String,
    pub user: String,
    pub executable: String,
}

impl Default for WslConfig {
    fn default() -> Self {
        // 缺少显式配置时使用既有默认实例；已选实例和已创建会话始终保留自己的环境绑定。
        Self {
            distribution: TEST_WSL_DISTRIBUTION.into(),
            user: "elves-test".into(),
            executable: "/home/elves-test/.local/bin/claude".into(),
        }
    }
}

impl WslConfig {
    /// 是否为本机 Windows 原生 Claude 实例（`distribution` 为空表示本机，非空表示指定 WSL 发行版）。
    pub fn is_local(&self) -> bool {
        self.distribution.is_empty()
    }

    pub fn instance_id(&self) -> String {
        super::instances::id("claude", &self.distribution, &self.user)
    }

    pub(super) fn validate(&self) -> anyhow::Result<()> {
        if self.is_local() {
            // 用户要求支持本机 Windows Claude 完整接入：本机实例无 WSL 发行版与 Linux 用户，
            // 可执行路径必须为本机绝对路径且不含空字节。
            anyhow::ensure!(
                self.user.is_empty()
                    && !self.executable.is_empty()
                    && !self.executable.contains('\0')
                    && Path::new(&self.executable).is_absolute(),
                "本机 Claude 配置无效"
            );
            return Ok(());
        }
        // 所有发行版共用名称、用户和程序路径校验，不增加按名称区分的产品权限。
        anyhow::ensure!(
            super::preferences::valid_distribution_name(&self.distribution)
                && !self.user.is_empty()
                && !self.user.contains('\0')
                && self.executable.starts_with('/')
                && !self.executable.contains('\0'),
            "Claude WSL 配置无效"
        );
        Ok(())
    }
}

/// 手动压缩临时切换压缩模型时的恢复记录；压缩结束、失败、中断或服务重启后必须切回原会话模型。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactionModelRestore {
    original_model: String,
    #[serde(default)]
    original_effort: String,
    compaction_model: String,
    #[serde(default)]
    command_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    #[serde(default = "claude_backend")]
    backend: String,
    id: String,
    native_id: String,
    project_id: Value,
    cwd: String,
    linux_cwd: String,
    config: WslConfig,
    title: String,
    model: String,
    effort: String,
    // 用户要求权限只覆盖当前会话；缺字段的既有会话继续沿用原生权限，不自动提升访问范围。
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    permission_revision: u64,
    created_at: u64,
    updated_at: u64,
    pinned: bool,
    unread: bool,
    deleted: bool,
    resumed: bool,
    turns: Turns,
    #[serde(default)]
    shared: bool,
    // 最后一轮的状态与结果摘要；正文移到侧文件并按需懒加载后，侧栏展示和启动判断直接读取这两个轻量字段，不唤醒冷会话读盘。
    #[serde(default)]
    last_turn_status: String,
    #[serde(default)]
    last_turn_outcome: Value,
    #[serde(default)]
    native_status: Value,
    // 用户要求重连与首次读取仍显示原生最后请求用量；旧存档缺字段时保持未知，不填固定容量。
    #[serde(default)]
    token_usage: Value,
    // 目标、压缩和命令回执均来自同一原生会话；重启只恢复观察，不重发命令。
    #[serde(default)]
    native_control: Value,
    #[serde(default)]
    native_clients: BTreeMap<String, String>,
    #[serde(default)]
    queued_messages: Vec<Value>,
    #[serde(default)]
    remote_queue: RemoteQueue,
    // 终端预览只属于当前连接的内存视图；其他设置落盘也不能把它保存成原生正式历史。
    #[serde(skip)]
    live_preview: Option<SharedPreview>,
    #[serde(skip)]
    compaction_anchor: Option<native_controls::CompactionAnchor>,
    // 用户要求原生发现与网页创建区分：发现项重启/读历史只读，首次用户发送才接入原任务；本地标题修改不能被扫描覆盖。
    #[serde(default)]
    discovered: bool,
    #[serde(default)]
    native_title: String,
    // 历史编辑按原生 UUID 定位；保留回退分支已发生的数字用量，不能把历史回退当成消费撤销。
    #[serde(default)]
    native_history_head: String,
    #[serde(default)]
    spent_requests: BTreeMap<String, Value>,
    #[serde(default)]
    compaction_model_restore: Option<CompactionModelRestore>,
}

#[derive(Clone)]
struct SharedPreview {
    generation: String,
    native_user_id: String,
    basis: String,
    text: String,
}

impl SharedPreview {
    fn matches(&self, turn: &Value) -> bool {
        let turn_ref = elves_protocol_types::TurnRef::new(turn);
        matches!(
            turn["status"].as_str(),
            Some("inProgress" | "pending" | "unknown")
        ) && !turn_ref.native_done()
            && turn_ref.process() == Some(self.generation.as_str())
            && turn_ref.native_user_id() == Some(self.native_user_id.as_str())
            && turn_ref.native_preview_basis() == Some(self.basis.as_str())
    }
}

// 用户要求 Codex、Claude 与 Antigravity 的消息操作栏统一显示真实时间；
// 统一复用 service_history::project_message_timestamps，只消费原生记录时间且不给流式未完成回复提前填时间。
fn project_claude_message_timestamps(turn: &mut Value) {
    crate::service_history::project_message_timestamps(turn);
}

fn shared_preview_basis(frame: &Value) -> Option<&str> {
    frame["preview_basis"]
        .as_str()
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn claude_backend() -> String {
    "claude".into()
}

/// 判断 Claude 轮次内单条消息是否对前端可见：与 `displayed_turn()` 和 `detail_authorized` 的
/// `historyFingerprint` 共用同一过滤谓词，确保隐藏控制类 `claudeTaskNotification` 不会导致指纹假阴性。
fn is_displayed_claude_item(item: &Value) -> bool {
    item["type"] != "claudeTaskNotification"
        || item["statusOnly"] != true
            && (item["kind"] == "schedule"
                || item["kind"] == "monitor"
                    && item["status"].is_null()
                    && item["event"].is_string())
}

/// 对 Claude 轮次执行与 `Conversation::displayed_turn` 完全一致的展示投影与公开清洗：
/// - 补齐消息时间戳（`project_claude_message_timestamps`）；
/// - 按 `is_displayed_claude_item` 过滤 `statusOnly: true` 的 `claudeTaskNotification` 等内部控制项；
/// - 为可见 `userMessage` 补齐 `messageMetadata`（`turnId`、`messageId`、`editable`）；
/// - 可选叠加当前会话匹配轮次的实时 `live_preview`；
/// - 末尾统一经 `ClaudeCompat` 白名单执行公开边界清洗。
fn project_claude_displayed_turn(
    turn: &mut Value,
    shared: bool,
    live_preview: Option<&SharedPreview>,
) {
    let turn_id = turn["id"].clone();
    let native_editable = shared && elves_protocol_types::TurnRef::new(turn).native_editable();
    let preview_entry = live_preview
        .filter(|preview| preview.matches(turn))
        .map(|preview| {
            let mut item = json!({
                "id": format!("native-live-{}", preview.native_user_id),
                "type": "agentMessage",
                "text": preview.text,
                "status": if turn["status"] == "inProgress" { "inProgress" } else { "unknown" }
            });
            elves_protocol_types::ItemMut::new(&mut item).set_native_preview(true);
            item
        });
    project_claude_message_timestamps(turn);
    if let Some(items) = turn["items"].as_array_mut() {
        // 原始控制记录用于轮次归属，不是可见续跑证据；历史读取、共享推送、指纹计算与 turnsAround 窗口走同一过滤谓词。
        items.retain(is_displayed_claude_item);
        for item in items
            .iter_mut()
            .filter(|item| item["type"] == "userMessage")
        {
            // 用户要求编辑任意历史用户消息；逐条保留原生定位，原生控制记录和内部摘要不可编辑。
            item["messageMetadata"] = json!({
                "turnId": turn_id,
                "messageId": item["id"],
                "editable": native_editable,
            });
        }
        if let Some(entry) = preview_entry {
            items.push(entry);
        }
    }
    // 在完成时间戳、编辑态与流式预览投影后，统一经白名单剥离全部非契约内部 `_` 字段
    // （含 _metrics*、_claudePlan*、_claudeTasks*、_stopRequested、_nativeEditable、_claudeMessage、
    // _sdkTaskResult、_claudeAgentId 及 content[*]._nativePath），同时保留前端已依赖的 8 个契约键。
    crate::public_sanitize::sanitize_public_turn(
        turn,
        crate::public_sanitize::SanitizeProfile::ClaudeCompat,
    );
}

/// 合并单条已退役请求用量：同一请求 ID 多次写入时按分项取较大值，避免旧流式小快照阻断完整快照，
/// 并同步合并 `billingParts` 且按合并后总 Token 校验一致性，防止退役/回退补读后整会话费用退化为未知。
fn merge_spent_request(spent: &mut BTreeMap<String, Value>, id: &str, incoming: &Value) {
    let Some(existing) = spent.get_mut(id) else {
        spent.insert(id.to_owned(), incoming.clone());
        return;
    };
    let mut merged = existing.clone();
    if let (Some(dst), Some(src)) = (merged.as_object_mut(), incoming.as_object()) {
        for key in ["inputTokens", "outputTokens", "steps", "cachedInputTokens"] {
            let old = dst.get(key).and_then(Value::as_u64);
            let new = src.get(key).and_then(Value::as_u64);
            if let Some(best) = match (old, new) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            } {
                dst.insert(key.to_owned(), json!(best));
            }
        }
        let old_parts = dst.get("billingParts").filter(|v| v.is_array()).cloned();
        let new_parts = src.get("billingParts").filter(|v| v.is_array()).cloned();
        let merged_parts = match (old_parts, new_parts) {
            (Some(old), Some(new)) => crate::session_metrics_cost::merge_claude_parts(&old, new),
            (Some(old), None) => old,
            (None, Some(new)) => new,
            (None, None) => Value::Null,
        };
        let expected = dst
            .get("inputTokens")
            .and_then(Value::as_u64)
            .zip(dst.get("outputTokens").and_then(Value::as_u64))
            .and_then(|(input, output)| input.checked_add(output));
        let valid_parts = if expected
            .zip(crate::session_metrics_cost::parts_total(&merged_parts))
            .is_some_and(|(expected, total)| expected == total)
        {
            merged_parts
        } else {
            Value::Null
        };
        dst.insert("billingParts".to_owned(), valid_parts);
        *existing = merged;
    }
}

impl Conversation {
    fn apply_native_settings(&mut self, settings: &Value) {
        if !settings.is_object() {
            return;
        }
        if !self.native_control.is_object() {
            self.native_control = json!({});
        }
        self.native_control["settings"] = settings.clone();
        // 用户要求区分命令受理与实际生效；只用原生确认后的值更新会话模型，待确认选择单独展示。
        // 手动压缩临时切往独立压缩模型期间保留界面显示的原会话模型，压缩结束后自动切回。
        if self.compaction_model_restore.is_none() {
            if let Some(model) = settings["model"].as_str() {
                self.model = model.into();
            }
            if let Some(effort) = settings["effort"].as_str() {
                self.effort = effort.into();
            }
        }
    }

    fn displayed_turn(&self, turn: &Value) -> Value {
        let mut value = turn.clone();
        project_claude_displayed_turn(&mut value, self.shared, self.live_preview.as_ref());
        value
    }

    fn metrics(&self) -> Value {
        // 共享 Claude 会话在审批/提问等待态（tempo == "blocked"）仍属于活跃轮次；
        // 使用 self.active() 而非 running_for_send()，避免等待审批时 durationMs 倒退冻结。
        let live_now = self.active().then(now_ms);
        let metrics = if self.spent_requests.is_empty() {
            super::session_metrics::claude_at(&self.turns, live_now)
        } else {
            let mut turns: Vec<Arc<Value>> = self.turns.as_arcs().to_vec();
            // 标记为已退役伪轮次：计入总消费去重，但不参与活跃分支缓存倒计时。
            let mut retired = json!({});
            {
                let mut retired_mut = elves_protocol_types::TurnMut::new(&mut retired);
                retired_mut.set_metrics_retired(true);
                retired_mut.set_metrics_requests(json!(self.spent_requests));
            }
            turns.push(Arc::new(retired));
            super::session_metrics::claude_at(&turns, live_now)
        };
        super::session_metrics::with_cache_expiry(metrics, &self.native_id)
    }

    fn running_for_send(&self) -> bool {
        // 用户要求只有明确执行中才入队；共享会话的新鲜空闲/阻塞状态优先于尚未更新的历史轮次。
        if self.shared {
            // 共享状态未知时不能用旧历史的 inProgress 推断仍在执行，最终派发还会由原生入口复核。
            return self.native_status["tempo"] == "active";
        }
        self.turns
            .last()
            .is_some_and(|turn| turn["status"] == "inProgress")
    }

    fn active(&self) -> bool {
        // 原版已回复的澄清也可能标为 blocked；只按生成活动或未完成轮次显示执行中，保留真正的工具等待。
        if self.shared {
            // 与发送准入共用原生状态；已确认 idle/未知时，旧历史的 inProgress 不能继续撑住执行图标与队列。
            return self.running_for_send()
                || self.native_status["tempo"] == "blocked"
                    && self
                        .turns
                        .loaded_arc()
                        .and_then(|turns| turns.last().map(Arc::clone))
                        .is_some_and(|t| t["status"] == "inProgress");
        }
        self.turns
            .loaded_arc()
            .and_then(|turns| turns.last().map(Arc::clone))
            .is_some_and(|t| t["status"] == "inProgress")
    }

    /// 架构收敛（OPT-003 方案 B）：统一判定 Claude 共享会话是否处于原生压缩进行态。
    pub(super) fn is_compacting(&self) -> bool {
        matches!(
            self.native_control["compaction"]["state"].as_str(),
            Some("pending" | "running" | "unknown")
        )
    }

    /// 架构收敛（OPT-003 方案 B）：统一判定 Claude 共享会话是否存在待处理审批或问答交互。
    /// `native_status["needs"]` 由 `claude_sdk/state.rs` 输出为字符串（如 `"input needed"` / `"permission prompt"`）或 `Null`，
    /// 集中封装以消除调用点手写裸 JSON `.as_array()` 等类型失配缺陷（根治 R3-1）。
    pub(super) fn is_waiting_interaction(&self) -> bool {
        self.native_status["tempo"] == "blocked"
            || self.native_status["needs"]
                .as_str()
                .is_some_and(|needs| !needs.is_empty())
            || (!self.native_status["needs"].is_null() && !self.native_status["needs"].is_string())
    }

    fn view(&self) -> Value {
        self.view_at(now_ms())
    }

    fn view_at(&self, sampled_at_ms: u64) -> Value {
        // 用户要求实例显示名统一简化；wslUser、实例 ID 和实际运行用户保持原用途。
        // 子代理沿用原生身份和只读详情，侧边会话仍独立保持未适配；不能据此开放子代理写操作。
        let capabilities = json!({"sideThreads":false,"subagents":true,
            "goalComposer":self.shared && self.native_control["capabilities"]["goal"] == true,
            "goalPause":false,"goalResume":false,
            "messageEdit":self.shared && !self.native_history_head.is_empty(),
            "messageEditHistory":self.shared,"messageEditModelSettings":self.shared,
            "queue":self.shared,"queueSendNow":false,
            "remoteQueue":self.shared,"queueEditRecovery":self.shared,
            "queuedImageEditing":self.shared,"queuedImageRemoval":self.shared,"queuedDraftEditing":self.shared,
            "compact":self.shared && self.native_control["capabilities"]["compact"] == true});
        let waiting = self.shared && self.native_status["sessionStatus"] == "waiting";
        let active = self.active();
        let status = if waiting {
            // 仅对原生明确声明的等待类型填入审批/回复标记，未知 needs 保留空数组交由前端兜底，不猜成审批。
            let flags: Vec<&'static str> = match self.native_status["needs"].as_str() {
                Some("input needed") => vec!["waitingOnUserInput"],
                Some("permission prompt" | "permission" | "dialog open" | "approval") => {
                    vec!["waitingOnApproval"]
                }
                _ => Vec::new(),
            };
            json!({"type":"waiting","activeFlags":flags})
        } else {
            json!({"type":if active {"active"} else {"idle"}})
        };
        // 用户要求三端会话列表状态图标一致（标题区已按 UI-001 去除状态图标）：从持久化末轮投影 lastTurnOutcome 与 priority.attentionState，
        // 使执行失败/触发流量限制在刷新侧栏或重启服务后仍持续显示红三角，新轮次开始后自动清除。
        // 已加载正文的会话实时计算；未加载的冷会话直接复用持久化摘要，不因侧栏渲染触发全量侧文件读盘。
        let last_turn_outcome = if let Some(loaded) = self.turns.loaded_arc() {
            crate::service_history::latest_turn_outcome(&loaded, active)
        } else if active {
            Value::Null
        } else if !self.last_turn_outcome.is_null() {
            self.last_turn_outcome.clone()
        } else if self.last_turn_status == "failed" {
            json!({"status": "failed", "kind": "failed", "error": Value::Null})
        } else {
            Value::Null
        };
        let failed = crate::service_history::turn_outcome_is_failed(&last_turn_outcome);
        let priority = json!({
            "status": status,
            "active": active,
            "eligible": true,
            "attentionState": if waiting {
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
        let mut view = json!({"id":self.id,"backend":self.backend,"title":self.title,"cwd":self.cwd,
            "projectId":self.project_id,"model":self.model,"reasoningEffort":self.effort,
            "createdAt":self.created_at,"updatedAt":self.updated_at,"recencyAt":self.updated_at,
            "pinned":self.pinned,"hasUnreadTurn":self.unread,"hostId":"local","ephemeral":false,
            "status":status,
            "lastTurnOutcome":last_turn_outcome,
            "priority":priority,
            "editableMessage":null,"editHistoryHead":self.native_history_head,
            // 三实例统一队列门控口径：普通/已暂停排队消息与排队草稿不阻断编辑，仅拦截发送中或送达未知（sending/unknown）消息。
            "messageEditReady":self.shared && self.native_status["tempo"]=="idle"
                && self.native_status["needs"].is_null() && self.native_status["sessionStatus"]!="waiting"
                && !self.remote_queue.delivery_pending(),
            "queuedMessages":self.remote_queue.messages(&self.queued_messages),
            "queuedEdits":self.remote_queue.edits(),"goal":self.native_control["goal"],"tokenUsage":self.token_usage,
            "compaction":self.native_control["compaction"],
            "nativeCommands":self.native_control["commands"],
            "goalNotice":self.native_control["goalNotice"],
            "nativeSettings":self.native_control["settings"],
            "permissionMode":self.permission_mode,
            "permissionRevision":self.permission_revision,
            "permissionModes":self.native_control["capabilities"]["permissionModes"],
            "nativeDialog":self.native_control["dialog"],
            // 用户要求控制器升级后旧会话自动恢复；网页需要显示恢复中/等待当前轮次/恢复失败状态，
            // 不能让消息只停留在“发送失败”而失去可解释的处理进度。
            "versionRecovery":self.native_control["versionRecovery"],
            // CLI 汇报的后台任务摘要（如 “1 shell”），仅会话在线且有后台任务时存在，网页负责翻译展示。
            "backgroundTasks":if self.shared {self.native_status["background"].clone()} else {Value::Null},
            // 用户要求菜单显示原生任务名称和执行时间；保留旧摘要字段，不把普通工具调用当作后台任务。
            "backgroundTaskItems":if self.shared {
                background_task_items(&self.native_status, sampled_at_ms)
            } else {json!([])},
            "nativeId":self.native_id,
            "wslDistribution":if self.config.is_local() { Value::Null } else { json!(self.config.distribution) },
            "instanceId":self.config.instance_id(),
            "instanceLabel":super::instances::label("claude",&self.config.distribution,&self.config.user),
            "wslUser":if self.config.is_local() { Value::Null } else { json!(self.config.user) },
            "capabilities":capabilities});
        view["hasActiveQueue"] =
            json!(self.shared && self.remote_queue.has_active_queue(&self.queued_messages));
        view
    }
}

fn background_task_items(status: &Value, now: u64) -> Value {
    if status["sessionAlive"] != true {
        return json!([]);
    }
    let Some(items) = status["backgroundTaskItems"].as_array() else {
        return Value::Null;
    };
    json!(
        items
            .iter()
            .filter(|item| item.is_object() && item["id"].is_string())
            .map(|item| {
                let mut item = item.clone();
                // 在宿主时钟上计算基准时长，网页只续加收到快照之后的时间，避免跨设备时钟偏差。
                // 没有开始事件或原生用时证据时保留 null；不能把首次打开菜单当成任务开始。
                let elapsed = item["startedAtMs"]
                    .as_u64()
                    .and_then(|start| now.checked_sub(start))
                    .or_else(|| {
                        let elapsed = item["elapsedMs"].as_u64()?;
                        let sampled = item["sampledAtMs"].as_u64()?;
                        now.checked_sub(sampled)
                            .map(|delta| elapsed.saturating_add(delta))
                    });
                item["elapsedMs"] = json!(elapsed);
                if let Some(fields) = item.as_object_mut() {
                    fields.remove("sampledAtMs");
                }
                item
            })
            .collect::<Vec<_>>()
    )
}

/// 统一清洗对外暴露的 Claude 审批/提问请求列表，确保原始控制请求体 `_claude` 不通过
/// `list`、`detail_authorized`、`claude/history/updated` 或 `remote/requestsChanged` 外发。
fn public_requests(mut requests: Vec<Value>) -> Vec<Value> {
    for request in &mut requests {
        crate::public_sanitize::sanitize_public_request(request);
    }
    requests
}

fn apply_claude_waiting_requests(view: &mut Value, requests: Vec<Value>) {
    let requests = public_requests(requests);
    if !requests.is_empty() {
        let flags = crate::service_history::waiting_active_flags_from_requests(&requests);
        let waiting_status = json!({"type":"waiting","activeFlags":flags});
        view["status"] = waiting_status.clone();
        if !view["priority"].is_object() {
            view["priority"] = json!({});
        }
        view["priority"]["status"] = waiting_status;
        // 保留 waiting 执行/删除保护；网页再按请求方法选择审批或回复图标。
        view["priority"]["attentionState"] = json!("waiting");
    }
    view["requests"] = json!(requests);
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct Saved {
    conversations: Conversations,
}

/// Claude 会话待经单一写入者同步原子落盘至 `session-store.db` 的非删除类单会话负载（仅持 COW `Arc` 引用与脏轮次集合，零锁内深拷贝）。
enum ClaudePendingMirror {
    UpdateMeta(crate::session_store_bridge::SessionMetaInput),
    Incremental(crate::session_store_bridge::IncrementalMirrorInput),
}

struct Channel {
    live: AtomicBool,
    generation: String,
    pending: Mutex<HashMap<String, oneshot::Sender<anyhow::Result<Value>>>>,
}

struct Process {
    // 不让读取任务持有 Process，最后一个调用者释放后关闭 stdin 并回收自己启动的进程。
    _child: Mutex<Option<Box<dyn Send>>>,
    writer: mpsc::Sender<WriteFrame>,
    channel: Arc<Channel>,
    initialization: Value,
    shared: bool,
    /// 仅无状态只读读取器/探测进程为 true：控制超时时允许标记失活触发自愈重建，
    /// 有状态活跃会话宿主进程严禁超时盲置 live=false，避免误伤正在运行的任务停止与终端释放。
    stateless_reader: bool,
    /// 启动时的 `Claude::catalog_epoch`；小于当前值说明实例配置在它启动后改过，其初始化目录已过期，不得写入共享缓存。
    catalog_epoch: u64,
}

impl Process {
    async fn write(
        &self,
        frame: Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<()> {
        if !self.channel.live.load(Ordering::Acquire) {
            return Err(error(503, "Claude 进程已退出，消息尚未派发"));
        }
        let mut bytes = serde_json::to_vec(&frame)?;
        // 用户允许图片合计 12 MiB，Base64 已占 16 MiB，输入还需容纳正文与 JSON；
        // 普通输入沿用 HTTP 的 18 MiB 上限，共享初始化含已保存的待确认消息，与 64 MiB 存档/快照上限一致。
        let limit = if self.shared {
            MAX_SHARED_FRAME_BYTES
        } else {
            super::MAX_ACTION_BODY_BYTES
        };
        if bytes.len() > limit {
            return Err(error(413, "Claude 输入超过大小限制，消息尚未派发"));
        }
        bytes.push(b'\n');
        guarded_write(
            &self.writer,
            bytes,
            authorization.map(|a| a as &dyn crate::codex_service::ServiceDispatchGuard),
            WRITE_TIMEOUT,
        )
        .await
    }

    async fn control(
        &self,
        request: Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        self.channel.pending.lock().await.insert(id.clone(), sender);
        // 用户要求继续优化发送和冷启动等待：控制请求超过 1 秒才记一行（含请求类型和耗时），
        // 用真实日志定位发送路径上还有哪一步慢；快的请求不产生任何日志。
        let started = Instant::now();
        let subtype = request["subtype"].as_str().unwrap_or("").to_owned();
        let response = async {
            self.write(
                json!({"type":"control_request","request_id":id,"request":request}),
                authorization,
            )
            .await?;
            tokio::time::timeout(INITIALIZE_TIMEOUT, receiver)
                .await
                .map_err(|_| {
                    // 仅对无状态只读读取器标记失活以自愈替换，严禁误伤仍在运行的活跃会话宿主进程。
                    if self.stateless_reader {
                        self.channel.live.store(false, Ordering::Release);
                    }
                    dispatched_unknown(ApiError::new(503, "Claude 控制请求已派发，回执等待超时"))
                })?
                .map_err(|_| {
                    dispatched_unknown(ApiError::new(503, "Claude 控制请求已派发，连接已关闭"))
                })?
        }
        .await;
        self.channel.pending.lock().await.remove(&id);
        let elapsed = started.elapsed();
        if elapsed >= SLOW_CONTROL {
            diagnose_event(
                "claude.control.slow",
                json!({"subtype":subtype,"ms":elapsed.as_millis() as u64,"ok":response.is_ok()}),
            );
        }
        response
    }
}

/// 控制请求耗时达到这个值才写诊断日志。
const SLOW_CONTROL: Duration = Duration::from_secs(1);

#[derive(Default)]
struct DiscoveryState {
    config: Option<WslConfig>,
    process: Option<Arc<Process>>,
    checked: Option<Instant>,
    last_used_at: Option<Instant>,
}

#[derive(Default)]
struct FastReaderState {
    config: Option<WslConfig>,
    process: Option<Arc<Process>>,
    last_used_at: Option<Instant>,
}

/// WSL 只读读取器（慢通道 discovery 与快通道 fast）空闲回收阈值与扫描周期：
/// 连续 15 分钟无请求且该实例无活跃 Claude 会话进程时自动释放，避免空壳读取器永久钉住 WSL 发行版。
#[cfg_attr(test, allow(dead_code))]
const NATIVE_READER_IDLE_TTL: Duration = Duration::from_secs(15 * 60);
#[cfg(not(test))]
const NATIVE_READER_RECLAIM_INTERVAL: Duration = Duration::from_secs(60);

/// Claude 存档双层锁（Publish-After-Commit）：
/// - `write`：`tokio::sync::Mutex<Saved>` 串行化 `change` / `change_lazy` / `flush`，100% 保留原有 `undo` 回滚契约；
/// - `published`：`std::sync::RwLock<Arc<BTreeMap<String, Conversation>>>` 仅对外发布已提交快照（`Turns` 为 `Arc` 零深拷贝），
///   全部只读路径（conversation/detail/history/merge_sidebar/session_metrics/markRead 幂等检查）10ns 无锁并发读，
///   在 `change()` 等待 `write_locked` 落盘期间绝不阻塞读者且写失败不暴露脏数据。
struct ClaudeSavedSlot {
    write: Mutex<Saved>,
    published: std::sync::RwLock<Arc<BTreeMap<String, Conversation>>>,
    /// 仅在持有 `write` 锁期间读写：标记由调用方显式控制 published 更新，
    /// 防止 persist_locked/change_lazy 失败发布脏数据，并避免 change 成功双克隆及 flush 误克隆。
    suppress_drop_publish: AtomicBool,
    /// 延迟合并落盘路径（`change_lazy` 或释放守卫直接发布）变更过但尚未经 `flush` 镜像的会话 ID 集合；
    /// 避免仅改 `spent_requests`/`title`/`updated_at`（未改正文侧文件）时被 `flush` 静默漏镜像。
    pending_mirror_ids: std::sync::Mutex<BTreeSet<String>>,
}

struct ClaudeSavedGuard<'a> {
    guard: tokio::sync::MutexGuard<'a, Saved>,
    published: &'a std::sync::RwLock<Arc<BTreeMap<String, Conversation>>>,
    suppress_drop_publish: &'a AtomicBool,
    pending_mirror_ids: &'a std::sync::Mutex<BTreeSet<String>>,
    dirty: bool,
}

impl ClaudeSavedSlot {
    fn new(initial: Saved) -> Self {
        let published = std::sync::RwLock::new(Arc::new((*initial.conversations).clone()));
        Self {
            write: Mutex::new(initial),
            published,
            suppress_drop_publish: AtomicBool::new(false),
            pending_mirror_ids: std::sync::Mutex::new(BTreeSet::new()),
        }
    }

    fn read_snapshot(&self) -> Arc<BTreeMap<String, Conversation>> {
        self.published
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn suppress_drop_publish(&self) {
        self.suppress_drop_publish.store(true, Ordering::Release);
    }

    fn publish(&self, saved: &Saved) {
        *self.published.write().unwrap_or_else(|e| e.into_inner()) =
            Arc::new((*saved.conversations).clone());
    }

    /// 缓存驱逐后重建已发布快照：借助 `Turns::clone()` 清空旧快照上可能残留的局部 `view_pin` 强引用，
    /// 保证被驱逐空闲会话的正文堆内存立即归零释放。
    fn refresh_published_after_evict(&self) {
        let mut guard = self.published.write().unwrap_or_else(|e| e.into_inner());
        let refreshed = (**guard).clone();
        *guard = Arc::new(refreshed);
    }

    fn record_pending_mirror_ids(&self, ids: BTreeSet<String>) {
        if ids.is_empty() {
            return;
        }
        self.pending_mirror_ids
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend(ids);
    }

    fn remove_pending_mirror_ids(&self, ids: &BTreeSet<String>) {
        if ids.is_empty() {
            return;
        }
        let mut pending = self
            .pending_mirror_ids
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for id in ids {
            pending.remove(id);
        }
    }

    fn take_pending_mirror_ids(&self) -> BTreeSet<String> {
        std::mem::take(
            &mut *self
                .pending_mirror_ids
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        )
    }

    fn take_pending_mirror_ids_matching(
        &self,
        predicate: impl Fn(&str) -> bool,
    ) -> BTreeSet<String> {
        let mut pending = self
            .pending_mirror_ids
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut taken = BTreeSet::new();
        pending.retain(|id| {
            if predicate(id) {
                taken.insert(id.clone());
                false
            } else {
                true
            }
        });
        taken
    }

    async fn lock(&self) -> ClaudeSavedGuard<'_> {
        let guard = self.write.lock().await;
        self.suppress_drop_publish.store(false, Ordering::Release);
        ClaudeSavedGuard {
            guard,
            published: &self.published,
            suppress_drop_publish: &self.suppress_drop_publish,
            pending_mirror_ids: &self.pending_mirror_ids,
            dirty: false,
        }
    }
}

impl std::ops::Deref for ClaudeSavedGuard<'_> {
    type Target = Saved;
    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl std::ops::DerefMut for ClaudeSavedGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.dirty = true;
        &mut self.guard
    }
}

impl Drop for ClaudeSavedGuard<'_> {
    fn drop(&mut self) {
        if self.dirty && !self.suppress_drop_publish.swap(false, Ordering::AcqRel) {
            let prev = self
                .published
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let changed = Claude::diff_mirror_conversation_ids(&prev, &self.guard.conversations);
            *self.published.write().unwrap_or_else(|e| e.into_inner()) =
                Arc::new((*self.guard.conversations).clone());
            if !changed.is_empty() {
                self.pending_mirror_ids
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .extend(changed);
            }
        }
    }
}

pub(super) struct Claude {
    _storage: crate::storage::Database,
    directory: PathBuf,
    pub(crate) deletions: crate::session_deletion::Store,
    /// 慢通道：专职每 10 秒一次的全量 `discover` 目录扫描，按 WSL 实例隔离。
    discovery: Mutex<HashMap<String, Arc<Mutex<DiscoveryState>>>>,
    /// 快通道：专职单会话 `read_history` / `holders` / `release_holders` / 子代理只读，彻底不受慢通道目录扫描阻塞。
    fast_readers: Mutex<HashMap<String, Arc<Mutex<FastReaderState>>>>,
    saved: ClaudeSavedSlot,
    processes: Mutex<HashMap<String, Arc<Process>>>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    // 记录最近一次发现会话同步完成的时刻，合并同一次切换会话并发进入的 thread/history 双重全量 read_history。
    discovered_synced_at: std::sync::Mutex<HashMap<String, Instant>>,
    /// 统一实例模型目录三层 SWR 协调器（托管 L1 内存、精确 `fresh_until`、L2 持久化、`epoch` 与 RAII 单飞刷新）。
    catalog_store: crate::model_catalog_cache::InstanceCatalogStore<Value>,
    // SDK 传输用的原生初始化目录（模型、命令等）；按实例和项目目录缓存，避免每个会话启动都拉起一次探测进程。
    sdk_catalogs: Mutex<HashMap<String, (Instant, Value)>>,
    // 正在后台重新探测的 SDK 目录键（统一复用 `InflightRefreshTracker` RAII 守卫）。
    sdk_catalog_refreshing: crate::model_catalog_cache::InflightRefreshTracker,
    // 正在后台唤醒空闲队列的会话 ID 集合，防止重复 resumeQueued 引发并发唤醒风暴。
    queue_wakeups: std::sync::Mutex<std::collections::HashSet<String>>,
    // SDK 宿主/读取器脚本在各 WSL 实例里的路径；用来判断哪些 CLI 进程属于本程序，数据目录不变，进程生命周期内只换算一次。
    sdk_scripts: Mutex<HashMap<String, sdk::Scripts>>,
    // 测试里假读取器对 holders 请求的回答：每项 {"pid":…,"mine":bool}；传入本程序脚本标记时 mine 项不算外部持有。
    #[cfg(test)]
    test_holders: std::sync::Mutex<Vec<Value>>,
    // 单元测试默认不核对持有者（没有真实 WSL 可问）；核对占用的测试装上假读取器后把它置为 false。
    #[cfg(test)]
    test_skip_holders: AtomicBool,
    #[cfg(test)]
    pub(super) test_running_wsl: std::sync::Mutex<Option<Vec<String>>>,
    skill_metadata: Mutex<HashMap<String, (Instant, Value)>>,
    reconnect_enabled: AtomicBool,
    lifecycle_gate: RwLock<()>,
    // 用户要求账号额度按 WSL 实例隔离；只缓存白名单百分比与重置时间，不保存登录凭据。
    subscription_usage_cache: Mutex<HashMap<String, subscription_usage::CachedUsage>>,
    account_profiles: Mutex<HashMap<String, subscription_usage::AccountProfile>>,
    quota_snapshots: crate::quota_snapshot::Snapshots,
    local_usage_cache: Mutex<HashMap<String, subscription_usage::CachedLocalUsage>>,
    requests: Mutex<HashMap<String, BTreeMap<String, Value>>>,
    observed: Mutex<HashMap<String, String>>,
    /// 启动从磁盘加载时已 `resumed` 但正文侧文件缺失/损坏重建为空的会话集合，用于阻止首帧重建历史被误当作新回合触发命名。
    history_baseline_pending: std::sync::Mutex<std::collections::HashSet<String>>,
    controller: OnceLock<Weak<HarnessController>>,
    /// 独立规范化会话存储桥接（ARCH-R02 阶段 C 起为唯一主写/主读存储；使用 `Arc<OnceLock>` 供全部 `TurnSlot` 共享）。
    session_store: Arc<crate::session_store_bridge::SessionStoreBridge>,
    /// ARCH-R02 阶段 B/C / MEM-001 M1+M2：按总字节上限执行 LRU 淘汰的有界会话正文缓存。
    turn_cache: Arc<crate::turn_cache::BoundedTurnCache>,
    epoch: String,
    request_revision: AtomicU64,
    diagnostic_logger: crate::diagnostic_log::DiagnosticLogger,
    // 自身的弱引用：合并落盘任务只持弱引用，服务释放后不再续命。
    weak: Weak<Self>,
    // 所有存档文件的单一写入任务，保证写入顺序与序列化顺序一致。
    writer: store::Writer,
    flush_scheduled: AtomicBool,
    // 最近一次合并落盘的耗时（毫秒），用来按存档体量放宽下一次的间隔。
    flush_cost_ms: AtomicU64,
    // 侧栏外部占用短 TTL 缓存代次：释放占用后递增令旧占用快照立即失效。
    occupancy_cache_epoch: AtomicU64,
    // ARCH-R21（D7-A）：当两库补偿或后置 SQLite 清理失败时暂停新的写入派发并记录诊断日志，直到重启对账恢复。
    storage_failed: AtomicBool,
}

// 用户要求缩短操作等待：来自原生快照的内容（正文、状态、用量）可由原生日志重建，不必每次快照都写盘；
// 合并为最短 2 秒一次，并按上次落盘耗时的 8 倍放宽（磁盘忙或正文很大时写盘占用不超过约 1/9），上限 30 秒。
const LAZY_FLUSH_MIN: Duration = Duration::from_secs(2);
const LAZY_FLUSH_MAX: Duration = Duration::from_secs(30);

/// 模型目录探测结果的使用方式：从未探测过要同步探测；未过期直接用；过期的先用并在后台更新。
#[derive(Debug, PartialEq, Eq)]
enum CatalogPlan {
    Probe,
    Serve,
    ServeAndRefresh,
}

fn catalog_plan(age: Option<Duration>) -> CatalogPlan {
    match age {
        None => CatalogPlan::Probe,
        Some(age) if age < MODEL_CATALOG_TTL => CatalogPlan::Serve,
        Some(_) => CatalogPlan::ServeAndRefresh,
    }
}

fn lazy_flush_delay(last_cost_ms: u64) -> Duration {
    Duration::from_millis(last_cost_ms.saturating_mul(8)).clamp(LAZY_FLUSH_MIN, LAZY_FLUSH_MAX)
}

// 安装迁移只校验数据，不启动 CLI 或恢复任务。
pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let saved: Saved = serde_json::from_value(value.clone())?;
    for (id, conversation) in saved.conversations.iter() {
        anyhow::ensure!(
            id == &conversation.id && conversation.backend == "claude" && Claude::owns_id(id),
            "Claude 会话类型或身份无效，未改写记录"
        );
    }
    Ok(())
}

impl Claude {
    /// 仅测试用：打开独立测试目录内的真实 SQLite `SessionStoreBridge` 并构造 Claude 引擎（直走唯一生产构造路径）。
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
    ///    - 若已有会话的 `session-store.db` 元数据更新或末轮状态与 `harness.db` 不一致，则同步推进 `updated_at`、
    ///      `last_turn_status` 与 `last_turn_outcome`；若 SQLite 末轮已是终态而旧元数据残留陈旧活跃 `native_status`，
    ///      清空陈旧活跃态以免界面/接口与已完结正文冲突；末轮仍为 `inProgress` 时标为 `inProgress` 以触发启动加载/收尾。
    fn reconcile_saved_from_session_store(
        saved: &mut Saved,
        deletions: &crate::session_deletion::Store,
        session_store: &crate::session_store_bridge::SessionStoreBridge,
        directory: &Path,
    ) -> bool {
        let Ok(snapshots) = session_store.list_backend_recovery_snapshots_blocking("claude") else {
            return false;
        };
        if snapshots.is_empty() {
            return false;
        }
        let mut metadata_changed = false;
        let existing_configs: HashMap<String, WslConfig> = saved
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
                .unwrap_or("")
                .to_owned();
            let last_is_terminal =
                matches!(last_status.as_str(), "completed" | "failed" | "interrupted");
            let last_outcome = last_turn_val
                .as_ref()
                .map(|t| {
                    crate::service_history::latest_turn_outcome(
                        std::slice::from_ref(t),
                        last_status == "inProgress",
                    )
                })
                .unwrap_or(Value::Null);

            if let Some(existing) = saved.conversations.get_mut_silent(&sid) {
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
                let stale_active_native = last_is_terminal
                    && (existing.native_status["tempo"] == "active"
                        || existing.native_status["sessionStatus"] == "waiting");
                let status_mismatch = !last_status.is_empty()
                    && (existing.last_turn_status != last_status
                        || (last_status != "inProgress"
                            && existing.last_turn_outcome != last_outcome));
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
                if stale_active_native {
                    existing.native_status = Value::Null;
                    metadata_changed = true;
                }
                if meta_newer || status_mismatch || stale_active_native {
                    if !last_status.is_empty() {
                        existing.last_turn_status = last_status;
                    }
                    existing.last_turn_outcome = last_outcome;
                    // 非共享旧会话正文内联在主存档，崩溃窗口需一并从 SQLite 补回最新正文。
                    if !existing.shared
                        && let Ok(Some(turns)) =
                            session_store.load_session_turns_hydrated_blocking(&sid)
                    {
                        existing.turns = turns.into();
                    }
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
                    .unwrap_or_else(|| {
                        if snap.meta.instance_id == "claude:local" {
                            WslConfig {
                                distribution: String::new(),
                                user: String::new(),
                                executable: String::new(),
                            }
                        } else {
                            WslConfig::default()
                        }
                    });
                let title = if snap.meta.title.is_empty() {
                    "新会话".to_owned()
                } else {
                    snap.meta.title.clone()
                };
                // 规范 `claude-<uuid>` 会话默认按共享模型恢复，由随后的 `load_turns_with_cache` 挂接 SQLite `TurnSlot`；
                // 非规范 ID（如历史测试 ID）无法挂接侧槽，直接从 SQLite 装入正文以保证可读。
                let is_canonical = Self::turns_sidecar_path(directory, &sid).is_some();
                let initial_turns = if is_canonical {
                    Turns::default()
                } else {
                    session_store
                        .load_session_turns_hydrated_blocking(&sid)
                        .ok()
                        .flatten()
                        .map(Turns::from)
                        .unwrap_or_default()
                };
                let recovered = Conversation {
                    backend: claude_backend(),
                    id: sid.clone(),
                    native_id: snap.meta.native_id.clone(),
                    project_id: Value::Null,
                    cwd: String::new(),
                    linux_cwd: String::new(),
                    config,
                    title,
                    model: String::new(),
                    effort: String::new(),
                    permission_mode: None,
                    permission_revision: 0,
                    created_at: if meta_created_at > 0 {
                        meta_created_at
                    } else {
                        meta_updated_at
                    },
                    updated_at: meta_updated_at,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    resumed: !snap.meta.native_id.is_empty(),
                    turns: initial_turns,
                    last_turn_status: last_status,
                    shared: is_canonical,
                    native_status: Value::Null,
                    token_usage: Value::Null,
                    native_control: Value::Null,
                    native_clients: BTreeMap::new(),
                    queued_messages: Vec::new(),
                    remote_queue: RemoteQueue::default(),
                    live_preview: None,
                    compaction_anchor: None,
                    discovered: false,
                    native_title: String::new(),
                    native_history_head: String::new(),
                    spent_requests: BTreeMap::new(),
                    compaction_model_restore: None,
                    last_turn_outcome: last_outcome,
                };
                saved.conversations.insert_recovered(sid, recovered);
                metadata_changed = true;
            }
        }
        metadata_changed
    }

    /// 构造 Claude 引擎并挂载必填 `session_store`（ARCH-R02 阶段 C / ARCH-R12）：
    /// 停写旧 `{id}.json` 后，确保重启期活跃/排队 `eager` 会话与 `has_any_content` 统一读取 SQLite 真源，
    /// 仅当 SQLite 尚未入库时才惰性回退只读旧 `{id}.json`（用户要求计划退役版本：v0.1.5）。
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
        let mut saved: Saved = storage.load(crate::storage::Domain::Claude)?;
        let deletions = crate::session_deletion::Store::new(directory, "claude")?;
        let mut metadata_changed = Self::reconcile_saved_from_session_store(
            &mut saved,
            &deletions,
            &session_store,
            directory,
        );
        let turn_cache = crate::turn_cache::BoundedTurnCache::with_configured_limit();
        // 用户要求旧内联正文仅由安装程序迁移；启动期仅对已完结历史挂载轻量可驱逐 `TurnSlot`（0 字节读盘）。
        saved
            .conversations
            .load_turns_with_cache(directory, &turn_cache, &session_store)?;
        // 服务重启后不自动重发、续跑或批准；原生历史仍由 Claude 的 --resume 读取。
        // 归一化每次加载都会重复且幂等，不记入改动，避免启动后第一次落盘就重写全部正文。
        let mut history_baseline_pending = std::collections::HashSet::new();
        for conversation in saved.conversations.values_mut_untracked() {
            anyhow::ensure!(
                conversation.backend == "claude" && Self::owns_id(&conversation.id),
                "Claude 会话类型或身份无效，未改写记录"
            );
            if conversation.resumed
                && !conversation
                    .turns
                    .has_any_content(directory, &conversation.id, &session_store)
            {
                history_baseline_pending.insert(conversation.id.clone());
            }
            conversation.remote_queue.recover();
            conversation.remote_queue.pause_for_version_recovery(
                conversation.native_control["versionRecovery"]["reason"]
                    .as_str()
                    .unwrap_or_default(),
            );
            if !conversation.shared
                && conversation.turns.is_loaded()
                && conversation
                    .turns
                    .last()
                    .is_some_and(|turn| turn["status"] == "inProgress")
                && let Some(turn_arc) = conversation.turns.untracked_arcs_mut().last_mut()
            {
                let turn = Arc::make_mut(turn_arc);
                turn["status"] = json!("interrupted");
                turn["error"] = json!({"message":"服务曾重启，请核对历史后继续；未自动重发消息"});
                conversation.last_turn_status = "interrupted".into();
                if let Some(loaded) = conversation.turns.loaded_arc() {
                    conversation.last_turn_outcome =
                        crate::service_history::latest_turn_outcome(&loaded, false);
                    let _ = session_store.commit_startup_normalized_turns_blocking(
                        Self::build_session_store_meta(conversation),
                        &loaded,
                    );
                    let _ = conversation.turns.take_mirror_dirty();
                }
                metadata_changed = true;
            }
        }
        if metadata_changed {
            // 仅在崩溃窗口对账或启动中断收尾确实修正了元数据时，一次性将对齐后的元数据写回 `harness.db`。
            let _ = storage.write(crate::storage::Domain::Claude, &saved);
        }
        let catalog_store = crate::model_catalog_cache::InstanceCatalogStore::new(
            storage.clone(),
            "claude",
            MODEL_CATALOG_TTL,
        );
        let service = Arc::new_cyclic(|weak| Self {
            weak: weak.clone(),
            _storage: storage,
            writer: store::Writer::default(),
            flush_scheduled: AtomicBool::new(false),
            flush_cost_ms: AtomicU64::new(0),
            occupancy_cache_epoch: AtomicU64::new(0),
            directory: directory.to_owned(),
            deletions,
            discovery: Mutex::new(HashMap::new()),
            fast_readers: Mutex::new(HashMap::new()),
            saved: ClaudeSavedSlot::new(saved),
            processes: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
            discovered_synced_at: std::sync::Mutex::new(HashMap::new()),
            catalog_store,
            sdk_catalogs: Mutex::new(HashMap::new()),
            sdk_catalog_refreshing: crate::model_catalog_cache::InflightRefreshTracker::new(),
            queue_wakeups: std::sync::Mutex::new(std::collections::HashSet::new()),
            sdk_scripts: Mutex::new(HashMap::new()),
            #[cfg(test)]
            test_holders: std::sync::Mutex::new(Vec::new()),
            #[cfg(test)]
            test_skip_holders: AtomicBool::new(true),
            #[cfg(test)]
            test_running_wsl: std::sync::Mutex::new(None),
            skill_metadata: Mutex::new(HashMap::new()),
            reconnect_enabled: AtomicBool::new(true),
            lifecycle_gate: RwLock::new(()),
            subscription_usage_cache: Mutex::new(HashMap::new()),
            account_profiles: Mutex::new(HashMap::new()),
            quota_snapshots: crate::quota_snapshot::Snapshots::new(directory),
            local_usage_cache: Mutex::new(HashMap::new()),
            requests: Mutex::new(HashMap::new()),
            observed: Mutex::new(HashMap::new()),
            history_baseline_pending: std::sync::Mutex::new(history_baseline_pending),
            controller: OnceLock::new(),
            session_store,
            turn_cache: Arc::clone(&turn_cache),
            epoch: format!("claude-{}", uuid::Uuid::new_v4()),
            request_revision: AtomicU64::new(0),
            diagnostic_logger,
            storage_failed: AtomicBool::new(false),
        });
        let weak_evict = Arc::downgrade(&service);
        turn_cache.set_eviction_hook(Arc::new(move || {
            if let Some(svc) = weak_evict.upgrade() {
                svc.saved.refresh_published_after_evict();
            }
        }));
        Ok(service)
    }

    /// 返回有界正文内存缓存实例（供内存统计、空闲静置回收与单测验证）。
    #[allow(dead_code)]
    pub(crate) fn turn_cache(&self) -> &Arc<crate::turn_cache::BoundedTurnCache> {
        &self.turn_cache
    }

    pub(crate) fn is_storage_failed(&self) -> bool {
        self.storage_failed.load(Ordering::Acquire)
    }

    pub(super) fn storage_failed_error() -> anyhow::Error {
        error(
            503,
            "Claude 业务数据保存失败，已暂停新操作；请检查磁盘后退出并重新启动 Elves",
        )
    }

    fn mark_storage_failed(&self, stage: &str, failure: &anyhow::Error) {
        self.storage_failed.store(true, Ordering::Release);
        let _ = self.diagnostic_logger.append(
            "claude.storage_failed",
            json!({
                "stage": stage,
                "error": format!("{failure:#}"),
                "dispatchPaused": true,
            }),
        );
    }

    pub fn attach(self: &Arc<Self>, controller: Weak<HarnessController>) {
        let _ = self.controller.set(controller);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let service = Arc::downgrade(self);
        runtime.spawn(async move {
            let Some(backend) = service.upgrade() else {
                return;
            };
            backend.reconnect();
            drop(backend);
            // 用户改为远程服务调度：750ms 只检查已确认空闲的会话，每次最多投递一条，接收流独立运行。
            let mut tick = tokio::time::interval(Duration::from_millis(750));
            loop {
                tick.tick().await;
                let Some(service) = service.upgrade() else {
                    break;
                };
                service.drain_remote_queues().await;
            }
        });
        #[cfg(not(test))]
        {
            self.spawn_catalog_warmup(&runtime);
            let service = Arc::downgrade(self);
            runtime.spawn(async move {
                loop {
                    tokio::time::sleep(NATIVE_READER_RECLAIM_INTERVAL).await;
                    let Some(service) = service.upgrade() else {
                        break;
                    };
                    if !service.accepting() {
                        break;
                    }
                    service
                        .reclaim_idle_native_readers(NATIVE_READER_IDLE_TTL)
                        .await;
                }
            });
        }
    }

    /// 服务启动后错峰空闲预热已启用 Claude 实例的模型目录（延迟 8 秒，避开首屏与 Antigravity 预热高峰）。
    /// 仅对本机或当前已运行的 WSL 实例执行（循环内逐项实时核对，绝不唤醒已停止的 WSL 发行版），
    /// 纳入 `models_refreshing` 单飞去重，已有新鲜内存/磁盘缓存时跳过。
    #[cfg(not(test))]
    fn spawn_catalog_warmup(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let weak = Arc::downgrade(self);
        runtime.spawn(async move {
            tokio::time::sleep(Duration::from_secs(8)).await;
            let Some(service) = weak.upgrade() else {
                return;
            };
            if !service.accepting() {
                return;
            }
            let Some(controller) = service.controller.get().and_then(Weak::upgrade) else {
                return;
            };
            let enabled = controller
                .engines
                .shared_settings()
                .enabled_claude_instance_ids()
                .await;
            if enabled.is_empty() {
                return;
            }
            let environments = super::preferences::detect(&controller.state_dir, false).await;
            let targets: Vec<WslConfig> = super::instances::catalog(&environments)
                .into_iter()
                .filter(|instance| {
                    instance.backend == "claude"
                        && instance.ready
                        && enabled.iter().any(|id| id == &instance.id)
                })
                .map(|instance| WslConfig {
                    distribution: instance.distribution,
                    user: instance.user,
                    executable: instance.executable,
                })
                .collect();
            for config in targets {
                if !service.accepting() {
                    break;
                }
                if !config.is_local() && !service.is_wsl_running(&config).await {
                    continue;
                }
                let key = config.instance_id();
                if service.catalog_store.get_fresh(&key).await.is_some() {
                    continue;
                }
                if let Some((_, true)) = service
                    .catalog_store
                    .restore_from_disk(&key, |record| record.models)
                    .await
                {
                    continue;
                }
                let Some(_refresh_guard) = service.catalog_store.try_begin_refresh(key) else {
                    continue;
                };
                let _ = service.probe_models_if_needed(config, "").await;
            }
        });
    }

    /// 回收长时间空闲的 WSL 只读读取器（慢通道 `discovery` 与快通道 `fast`）：
    /// 仅当目标为 WSL 实例、连续 `idle_limit` 无访问且该实例下无活跃 Claude 会话连接时释放进程，
    /// 通过关闭 stdin 让 Python 读取器优雅退出，使闲置的 WSL 发行版能够正常休眠。
    #[cfg_attr(test, allow(dead_code))]
    pub(super) async fn reclaim_idle_native_readers(&self, idle_limit: Duration) -> usize {
        let active_instances: std::collections::HashSet<String> = {
            let live_ids: Vec<String> = self
                .processes
                .lock()
                .await
                .iter()
                .filter(|(_, p)| p.channel.live.load(Ordering::Acquire))
                .map(|(id, _)| id.clone())
                .collect();
            let saved = self.saved.read_snapshot();
            live_ids
                .into_iter()
                .filter_map(|id| saved.get(&id).map(|c| c.config.instance_id()))
                .collect()
        };
        let mut reclaimed = 0usize;
        let disc_states: Vec<Arc<Mutex<DiscoveryState>>> =
            self.discovery.lock().await.values().cloned().collect();
        for slot in disc_states {
            let mut state = slot.lock().await;
            let should_reclaim = state.process.is_some()
                && state.config.as_ref().is_some_and(|cfg| {
                    !cfg.is_local() && !active_instances.contains(&cfg.instance_id())
                })
                && state
                    .last_used_at
                    .is_some_and(|at| at.elapsed() >= idle_limit);
            if should_reclaim && let Some(process) = state.process.take() {
                process.channel.live.store(false, Ordering::Release);
                reclaimed += 1;
            }
        }
        let fast_states: Vec<Arc<Mutex<FastReaderState>>> =
            self.fast_readers.lock().await.values().cloned().collect();
        for slot in fast_states {
            let mut state = slot.lock().await;
            let should_reclaim = state.process.is_some()
                && state.config.as_ref().is_some_and(|cfg| {
                    !cfg.is_local() && !active_instances.contains(&cfg.instance_id())
                })
                && state
                    .last_used_at
                    .is_some_and(|at| at.elapsed() >= idle_limit);
            if should_reclaim && let Some(process) = state.process.take() {
                process.channel.live.store(false, Ordering::Release);
                reclaimed += 1;
            }
        }
        reclaimed
    }

    /// 被动后台 WSL 运行态门禁：检查目标 WSL 发行版当前是否处于 `Running` 状态（命中 5s 共享缓存），
    /// 绝不为侧栏自动发现或外部占用探测冷启动已停止的 WSL 发行版。
    /// 调用方不得持有 `discovery_state` 锁进入此方法。
    pub(super) async fn is_wsl_running(&self, config: &WslConfig) -> bool {
        if config.is_local() {
            return true;
        }
        #[cfg(test)]
        {
            if let Some(running) = self
                .test_running_wsl
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                return crate::preferences::distribution_in_running_list(
                    &config.distribution,
                    &running,
                );
            }
            // 兼容既有单元测试向 discovery_state 直接注入存活 mock 进程的场景。
            if let Ok(disc_state) = self.discovery_state(config).await {
                let disc = disc_state.lock().await;
                if disc.config.as_ref() == Some(config)
                    && disc
                        .process
                        .as_ref()
                        .is_some_and(|p| p.channel.live.load(Ordering::Acquire))
                {
                    return true;
                }
            }
        }
        crate::preferences::is_wsl_distribution_running(&config.distribution).await
    }

    pub fn reconnect(self: &Arc<Self>) {
        if !self.accepting() {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let service = Arc::downgrade(self);
        runtime.spawn(async move {
            let Some(service) = service.upgrade() else {
                return;
            };
            let conversations: Vec<_> = service
                .saved
                .read_snapshot()
                .values()
                .filter(|c| c.shared && !c.deleted && c.resumed && !c.discovered)
                .cloned()
                .collect();
            for conversation in conversations {
                if !service.accepting() {
                    break;
                }
                let lock = service.lock(&conversation.id).await;
                let _guard = lock.lock().await;
                if service
                    .processes
                    .lock()
                    .await
                    .get(&conversation.id)
                    .is_some_and(|process| process.channel.live.load(Ordering::Acquire))
                {
                    continue;
                }
                if let Ok(process) = service.spawn(&conversation).await {
                    if !service.accepting() {
                        continue;
                    }
                    service
                        .processes
                        .lock()
                        .await
                        .insert(conversation.id, process.clone());
                    // 连接登记完成后再补齐一次，避免空闲会话的首个快照早于进程登记而丢失。
                    let _ = process
                        .control(json!({"subtype":"shared_sync"}), None)
                        .await;
                }
            }
        });
    }

    pub(super) fn invalidate_occupancy_cache(&self) {
        self.occupancy_cache_epoch.fetch_add(1, Ordering::AcqRel);
    }

    /// 返回当前 Claude 侧栏轻量版本指纹（对影响侧栏展示的全部轻量元数据字段求 FNV-1a 64 位哈希），
    /// 供后台异步发现准确检测任意会话（含非最新会话及标题/模型/状态/项目变化）是否需要广播 `remote/sidebarChanged`。
    pub(crate) fn sidebar_revision_fingerprint(&self) -> u64 {
        fn mix_bytes(state: &mut u64, bytes: &[u8]) {
            for &b in bytes {
                *state ^= b as u64;
                *state = state.wrapping_mul(0x1000_0000_01b3);
            }
            *state ^= 0xff;
            *state = state.wrapping_mul(0x1000_0000_01b3);
        }
        let snapshot = self.saved.read_snapshot();
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        mix_bytes(&mut hash, &(snapshot.len() as u64).to_le_bytes());
        for c in snapshot.values() {
            mix_bytes(&mut hash, c.id.as_bytes());
            mix_bytes(&mut hash, &c.updated_at.to_le_bytes());
            mix_bytes(&mut hash, c.title.as_bytes());
            mix_bytes(&mut hash, c.native_title.as_bytes());
            mix_bytes(&mut hash, c.cwd.as_bytes());
            mix_bytes(&mut hash, c.model.as_bytes());
            mix_bytes(&mut hash, c.effort.as_bytes());
            mix_bytes(&mut hash, c.last_turn_status.as_bytes());
            mix_bytes(
                &mut hash,
                &[
                    c.shared as u8,
                    c.deleted as u8,
                    c.pinned as u8,
                    c.unread as u8,
                ],
            );
            mix_bytes(&mut hash, c.project_id.to_string().as_bytes());
            mix_bytes(&mut hash, c.native_status.to_string().as_bytes());
        }
        hash
    }

    pub fn set_reconnect_enabled(&self, enabled: bool) -> bool {
        self.reconnect_enabled.swap(enabled, Ordering::AcqRel)
    }

    fn accepting(&self) -> bool {
        // 关闭标志是最后一道准入边界；迟到的配置轮询不能重新开启派发或自动重连。
        self.reconnect_enabled.load(Ordering::Acquire)
            && !self
                .controller
                .get()
                .and_then(Weak::upgrade)
                .is_some_and(|controller| controller.tunnel.is_closing())
    }

    pub async fn release(self: &Arc<Self>) -> Value {
        self.set_reconnect_enabled(false);
        // 退出时先阻止新派发，等已进入的操作完成登记。SDK 宿主在连接断开后自行判断：
        // 执行中的任务在 WSL 里继续，空闲的会话随即收尾，所以这里没有需要逐个回收的后台任务。
        let _gate = self.lifecycle_gate.write().await;
        // 停机前先标记已知读取器失活再清空缓存，避免残留引用被复用到停机后。
        {
            let mut disc = self.discovery.lock().await;
            for state in disc.values() {
                if let Some(p) = state.lock().await.process.take() {
                    p.channel.live.store(false, Ordering::Release);
                }
            }
            disc.clear();
        }
        {
            let mut fast = self.fast_readers.lock().await;
            for state in fast.values() {
                if let Some(p) = state.lock().await.process.take() {
                    p.channel.live.store(false, Ordering::Release);
                }
            }
            fast.clear();
        }
        // 退出前把合并落盘中尚未写出的内容写完；这部分可由原生日志重建，失败只记日志不阻止退出。
        self.flush_or_retry_later().await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        self.cleanup_report()
    }

    /// 旧版安装程序和状态读取方仍按 `cleanup.complete` 判断 Claude 是否还有待回收会话，字段保持不变；
    /// SDK 传输没有需要在退出时回收的后台任务，恒为已完成。
    pub(crate) fn cleanup_report(&self) -> Value {
        json!({"complete":true,"pending":[],"lastReport":Value::Null})
    }

    /// 内存观测用的规模统计（见 memory_report.rs）：只读已提交快照且仅统计已驻留内存的正文，
    /// 绝不唤醒未加载的冷会话读盘。
    pub(crate) async fn memory_stats(&self) -> Value {
        let conversations = self.saved.read_snapshot();
        let (mut shared, mut deleted, mut loaded_conversations, mut turns, mut items) =
            (0usize, 0usize, 0usize, 0usize, 0usize);
        for conversation in conversations.values() {
            shared += usize::from(conversation.shared);
            deleted += usize::from(conversation.deleted);
            if let Some(loaded) = conversation.turns.loaded_arc() {
                loaded_conversations += 1;
                turns += loaded.len();
                items += loaded
                    .iter()
                    .map(|turn| turn["items"].as_array().map_or(0, Vec::len))
                    .sum::<usize>();
            }
        }
        let cache = self.turn_cache.stats();
        json!({"conversations":conversations.len(),"loadedTurnsConversations":loaded_conversations,
            "shared":shared,"deleted":deleted,"turns":turns,"turnItems":items,
            "turnCacheBytes":cache.total_bytes,"turnCacheMaxBytes":cache.max_bytes,
            "turnCacheEvictions":cache.evictions})
    }

    async fn shutdown_process(&self, process: &Arc<Process>) -> anyhow::Result<Value> {
        tokio::time::timeout(
            RELEASE_TIMEOUT,
            process.control(json!({"subtype":"shared_shutdown"}), None),
        )
        .await
        .context("Claude 原生后台会话关闭等待超时")?
    }

    pub fn wsl_distribution(&self) -> Option<String> {
        // 用户要求显示实际 WSL 系统名称；只读显式配置，不通过启动发行版或 Claude 获取展示名称。
        self.config().ok().map(|config| config.distribution)
    }

    pub(super) fn config(&self) -> anyhow::Result<WslConfig> {
        let config: WslConfig = match std::fs::read(self.directory.join("remote-claude-wsl.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).context("Claude WSL 配置格式无效")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => WslConfig::default(),
            Err(e) => return Err(e.into()),
        };
        config.validate()?;
        Ok(config)
    }

    pub async fn instance_id(&self, thread_id: &str) -> anyhow::Result<String> {
        let parent = subagents::parse_id(thread_id).map(|(parent, _)| parent);
        Ok(self
            .conversation(parent.as_deref().unwrap_or(thread_id))
            .await?
            .config
            .instance_id())
    }

    pub async fn add_known_instances(
        &self,
        environments: &[super::preferences::Environment],
        instances: &mut Vec<super::instances::Instance>,
    ) {
        // 用户要求 WSL 改名或移除后，旧 WSL 实例直接不显示：
        // 历史会话所属 WSL 发行版已不在当前检测到的环境中时直接跳过，不回填幽灵实例；
        // 本机默认槽位及仍存在于当前系统中的 WSL 发行版维持原有历史会话状态标注。
        let default = self.config().ok().map(|config| config.instance_id());
        let conversations = self.saved.read_snapshot();
        for c in conversations.values().filter(|c| !c.deleted) {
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
            if let Some(existing) = instances.iter_mut().find(|value| value.id == inst_id) {
                // 本机默认槽位暂未检测到可执行文件但存在历史会话时，保留未安装状态以允许一键安装，并标注历史会话提示。
                if !existing.installed {
                    existing.status = "已有会话，环境暂未检测到".into();
                }
                continue;
            }
            instances.push(super::instances::Instance {
                id: inst_id,
                backend: "claude".into(),
                // 历史保留实例与已检测实例共用简化显示名，用户信息仍用于执行路由。
                label: super::instances::label("claude", &c.config.distribution, &c.config.user),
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
                legacy_default: default.as_deref() == Some(c.config.instance_id().as_str()),
                connection_modes: vec![],
            });
        }
    }

    async fn discovery_state(
        &self,
        config: &WslConfig,
    ) -> anyhow::Result<Arc<Mutex<DiscoveryState>>> {
        config.validate()?;
        let key = serde_json::to_string(config)?;
        Ok(self.discovery.lock().await.entry(key).or_default().clone())
    }

    pub(super) fn local_home_dir() -> anyhow::Result<PathBuf> {
        let home = directories::BaseDirs::new()
            .map(|dirs| dirs.home_dir().to_path_buf())
            .filter(|path| path.is_dir())
            .context("无法确认本机用户主目录")?;
        Ok(home)
    }

    pub(crate) fn local_claude_home() -> anyhow::Result<PathBuf> {
        if let Some(custom) =
            std::env::var_os("CLAUDE_CONFIG_DIR").filter(|value| !value.is_empty())
        {
            let path = PathBuf::from(custom);
            if path.is_absolute() {
                return Ok(path);
            }
        }
        Ok(Self::local_home_dir()?.join(".claude"))
    }

    /// 构造固定工作在目标实例用户 Home 目录的无窗口 Claude CLI 命令（兼容本机与 WSL）。
    pub(super) fn home_command(config: &WslConfig) -> anyhow::Result<Command> {
        config.validate()?;
        if config.is_local() {
            let mut command = crate::process::hidden_tokio_command(&config.executable);
            command.current_dir(Self::local_home_dir()?);
            command.kill_on_drop(true);
            return Ok(command);
        }
        let mut command = Self::wsl(config)?;
        command.args(["--cd", "~"]);
        Self::wsl_login_exec(&mut command, &config.executable);
        Ok(command)
    }

    /// 构造用于只读能力/版本探测的 Claude CLI 命令：在 `home_command` 基础上禁用自动更新与非必要联网
    /// （用户要求提升设置页切换实例速度：避免 `claude doctor` / `--help` / `--version` 发起外网连通性探测）。
    pub(super) fn home_probe_command(config: &WslConfig) -> anyhow::Result<Command> {
        config.validate()?;
        if config.is_local() {
            let mut command = crate::process::hidden_tokio_command(&config.executable);
            command
                .current_dir(Self::local_home_dir()?)
                .env("DISABLE_AUTOUPDATER", "1")
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                .kill_on_drop(true);
            return Ok(command);
        }
        let mut command = Self::wsl(config)?;
        command.args([
            "--cd",
            "~",
            "--exec",
            "/bin/bash",
            "-lc",
            "DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 exec \"$@\"",
            "--",
            &config.executable,
        ]);
        Ok(command)
    }

    /// 构造工作在指定项目目录的无窗口 Claude CLI 命令（兼容本机与 WSL）。
    pub(super) fn cwd_command(config: &WslConfig, cwd: &str) -> anyhow::Result<Command> {
        config.validate()?;
        if config.is_local() {
            let mut command = crate::process::hidden_tokio_command(&config.executable);
            if cwd.is_empty() {
                command.current_dir(Self::local_home_dir()?);
            } else {
                command.current_dir(cwd);
            }
            command.kill_on_drop(true);
            return Ok(command);
        }
        let mut command = Self::wsl(config)?;
        command.args(["--cd", cwd]);
        Self::wsl_login_exec(&mut command, &config.executable);
        Ok(command)
    }

    pub(super) fn wsl(config: &WslConfig) -> anyhow::Result<Command> {
        anyhow::ensure!(cfg!(windows), "当前 Claude 接入需要 Windows WSL2");
        anyhow::ensure!(!config.is_local(), "本机 Claude 实例不使用 WSL");
        config.validate()?;
        let mut command = crate::process::hidden_tokio_command("wsl.exe");
        command.args([
            "--distribution",
            &config.distribution,
            "--user",
            &config.user,
        ]);
        command.kill_on_drop(true);
        Ok(command)
    }

    pub(super) fn wsl_login_exec(command: &mut Command, program: &str) {
        // 用户要求通过 WSL 启动的 Claude 与 WSL 登录环境使用同一时区；直用 `wsl --exec`
        // 不会加载 /etc/profile.d 等登录环境，统一经 bash 登录 shell 后 exec 实际程序，
        // 保留原有 stdin/stdout、进程身份和信号转发，不读取 Windows 主机时区。
        command.args(["--exec", "/bin/bash", "-lc", "exec \"$@\"", "--"]);
        command.arg(program);
    }

    async fn linux_cwd(config: &WslConfig, cwd: &str) -> anyhow::Result<String> {
        config.validate()?;
        if config.is_local() {
            if cwd.is_empty() {
                return Ok(crate::desktop_launch::display_path(&Self::local_home_dir()?));
            }
            if super::preferences::wsl_distribution(Path::new(cwd)).is_some() {
                anyhow::bail!("所选项目位于 WSL 文件系统，请选择本机目录或对应 WSL 实例");
            }
            let normalized = crate::desktop_launch::display_path(Path::new(cwd));
            anyhow::ensure!(
                !normalized.is_empty()
                    && !normalized.contains('\0')
                    && !normalized.contains('\n')
                    && Path::new(&normalized).is_absolute(),
                "本机 Claude 项目目录必须为绝对路径"
            );
            return Ok(normalized);
        }
        if let Some(distribution) = super::preferences::wsl_distribution(Path::new(cwd)) {
            anyhow::ensure!(
                distribution.eq_ignore_ascii_case(&config.distribution),
                "所选项目属于其他 WSL 实例，请选择同一环境中的项目"
            );
        }
        let mut command = Self::wsl(config)?;
        if cwd.is_empty() {
            // 无项目会话也使用同一测试用户的目录，不继承管理器或 WSL 默认目录。
            command.args(["--exec", "printenv", "HOME"]);
        } else {
            command.args(["--exec", "wslpath", "-a", "-u", cwd]);
        }
        let output = tokio::time::timeout(WRITE_TIMEOUT, command.output())
            .await
            .context("解析 WSL 项目目录超时")??;
        anyhow::ensure!(output.status.success(), "无法访问配置的 Claude WSL 环境");
        let path = String::from_utf8(output.stdout)?.trim().to_owned();
        anyhow::ensure!(
            path.starts_with('/') && !path.contains('\n'),
            "WSL 返回无效项目目录"
        );
        Ok(path)
    }

    pub(super) async fn local_input_paths(
        &self,
        thread_id: Option<&str>,
        selected: Option<WslConfig>,
        paths: Vec<PathBuf>,
    ) -> anyhow::Result<Vec<String>> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        // 用户要求上传本机文件后原生 CLI 可读取；路径按目标会话的发行版、用户映射，不能借用默认 WSL。
        let config = if let Some(id) = thread_id {
            self.conversation(id).await?.config
        } else {
            match selected {
                Some(config) => config,
                None => self.config()?,
            }
        };
        let mut result = Vec::new();
        for path in paths {
            result
                .push(Self::linux_cwd(&config, path.to_str().context("附件路径编码无效")?).await?);
        }
        Ok(result)
    }

    async fn lock(&self, id: &str) -> Arc<Mutex<()>> {
        self.locks
            .lock()
            .await
            .entry(id.to_owned())
            .or_default()
            .clone()
    }

    /// 持久修改：返回成功即表示本次触碰的会话已写入磁盘；写入失败时内存回到修改前，调用方看到错误。
    /// 用户要求缩短操作等待：只序列化并写入有改动的文件（主存档 + 本次触碰且正文有变的会话正文），
    /// 不再克隆与重写整份存档；其他会话尚未合并落盘的正文留给 `flush`，不拖慢这次操作。
    async fn change<T>(
        &self,
        change: impl FnOnce(&mut Saved) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        if self.storage_failed.load(Ordering::Acquire) {
            return Err(Self::storage_failed_error());
        }
        let mut saved = self.saved.lock().await;
        if self.storage_failed.load(Ordering::Acquire) {
            return Err(Self::storage_failed_error());
        }
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        saved.conversations.begin();
        let value = match change(&mut saved) {
            Ok(value) => value,
            Err(failure) => {
                saved.conversations.rollback();
                return Err(failure);
            }
        };
        match self.write_locked(&mut saved, Some(&prev_published)).await {
            Ok((mut mirror_ids, sqlite_committed, mut post_meta_delete_ids)) => {
                mirror_ids.extend(Self::diff_mirror_conversation_ids(
                    &prev_published,
                    &saved.conversations,
                ));
                saved.conversations.commit();
                self.saved.remove_pending_mirror_ids(&mirror_ids);
                let extra_commits = if sqlite_committed {
                    Vec::new()
                } else {
                    let (commits, delete_ids) = self.claim_session_store_mirrors(
                        &mut saved,
                        Some(&prev_published),
                        &mirror_ids,
                    );
                    post_meta_delete_ids.extend(delete_ids);
                    commits
                };
                self.saved.publish(&saved);
                drop(saved);
                if !extra_commits.is_empty()
                    && let Err(failure) =
                        Self::commit_session_store_sync(&self.session_store, extra_commits).await
                {
                    self.mark_storage_failed("post_meta_sqlite_failed", &failure);
                    return Err(failure);
                }
                if !post_meta_delete_ids.is_empty()
                    && let Err(failure) = self
                        .session_store
                        .commit_post_meta_deletes_sync(post_meta_delete_ids)
                        .await
                {
                    self.mark_storage_failed("post_meta_delete_failed", &failure);
                    return Err(failure);
                }
                Ok(value)
            }
            Err((failure, marks, rollback_plans)) => {
                saved.conversations.rollback();
                if let Some(marks) = marks {
                    // 文件可能已部分写入：回滚后仍把它们标为落盘状态未知，下次一定重写。
                    saved.finish(&marks, false);
                }
                if !rollback_plans.is_empty()
                    && let Err(rollback_err) = self
                        .session_store
                        .commit_rollback_plans_sync(rollback_plans)
                        .await
                {
                    self.mark_storage_failed("rollback_failed", &rollback_err);
                }
                Err(failure)
            }
        }
    }

    /// 在单一 `saved` 写锁内执行条件持久修改：仅当闭包返回 `changed == true` 时落盘并发布快照，
    /// 幂等无变更分支直接回滚并免写盘，兼顾线性一致性与零多余 IO。
    async fn change_if_changed<T>(
        &self,
        change: impl FnOnce(&mut Saved) -> anyhow::Result<(T, bool)>,
    ) -> anyhow::Result<(T, bool)> {
        if self.storage_failed.load(Ordering::Acquire) {
            return Err(Self::storage_failed_error());
        }
        let mut saved = self.saved.lock().await;
        if self.storage_failed.load(Ordering::Acquire) {
            return Err(Self::storage_failed_error());
        }
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        saved.conversations.begin();
        let (value, changed) = match change(&mut saved) {
            Ok(pair) => pair,
            Err(failure) => {
                saved.conversations.rollback();
                return Err(failure);
            }
        };
        if !changed {
            saved.conversations.rollback();
            return Ok((value, false));
        }
        match self.write_locked(&mut saved, Some(&prev_published)).await {
            Ok((mut mirror_ids, sqlite_committed, mut post_meta_delete_ids)) => {
                mirror_ids.extend(Self::diff_mirror_conversation_ids(
                    &prev_published,
                    &saved.conversations,
                ));
                saved.conversations.commit();
                self.saved.remove_pending_mirror_ids(&mirror_ids);
                let extra_commits = if sqlite_committed {
                    Vec::new()
                } else {
                    let (commits, delete_ids) = self.claim_session_store_mirrors(
                        &mut saved,
                        Some(&prev_published),
                        &mirror_ids,
                    );
                    post_meta_delete_ids.extend(delete_ids);
                    commits
                };
                self.saved.publish(&saved);
                drop(saved);
                if !extra_commits.is_empty()
                    && let Err(failure) =
                        Self::commit_session_store_sync(&self.session_store, extra_commits).await
                {
                    self.mark_storage_failed("post_meta_sqlite_failed", &failure);
                    return Err(failure);
                }
                if !post_meta_delete_ids.is_empty()
                    && let Err(failure) = self
                        .session_store
                        .commit_post_meta_deletes_sync(post_meta_delete_ids)
                        .await
                {
                    self.mark_storage_failed("post_meta_delete_failed", &failure);
                    return Err(failure);
                }
                Ok((value, true))
            }
            Err((failure, marks, rollback_plans)) => {
                saved.conversations.rollback();
                if let Some(marks) = marks {
                    saved.finish(&marks, false);
                }
                if !rollback_plans.is_empty()
                    && let Err(rollback_err) = self
                        .session_store
                        .commit_rollback_plans_sync(rollback_plans)
                        .await
                {
                    self.mark_storage_failed("rollback_failed", &rollback_err);
                }
                Err(failure)
            }
        }
    }

    /// 已持有 `saved` 锁、没有回滚需求的调用方（旧版非共享会话逐帧写入）使用；
    /// ARCH-R21（D7-A）：失败时同步回滚内存与已提交 SQLite 变更，补偿失败则置 `storage_failed` 暂停写入并写诊断日志。
    async fn persist_locked(&self, saved: &mut Saved) -> anyhow::Result<()> {
        if self.storage_failed.load(Ordering::Acquire) {
            return Err(Self::storage_failed_error());
        }
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        let mut diff_ids =
            Self::diff_mirror_conversation_ids(&prev_published, &saved.conversations);
        match self.write_locked(saved, Some(&prev_published)).await {
            Ok((mut mirror_ids, sqlite_committed, mut post_meta_delete_ids)) => {
                mirror_ids.append(&mut diff_ids);
                // 同步吸收此前仅改内存未落盘（如 stream_event 帧）的非共享/已删会话 ID，防止主存档已清脏后漏写。
                mirror_ids.extend(self.saved.take_pending_mirror_ids_matching(|id| {
                    saved
                        .conversations
                        .get(id)
                        .is_none_or(|c| !c.shared || c.deleted)
                }));
                self.saved.remove_pending_mirror_ids(&mirror_ids);
                let extra_commits = if sqlite_committed {
                    Vec::new()
                } else {
                    let (commits, delete_ids) =
                        self.claim_session_store_mirrors(saved, Some(&prev_published), &mirror_ids);
                    post_meta_delete_ids.extend(delete_ids);
                    commits
                };
                self.saved.publish(saved);
                if !extra_commits.is_empty()
                    && let Err(failure) =
                        Self::commit_session_store_sync(&self.session_store, extra_commits).await
                {
                    self.mark_storage_failed("post_meta_sqlite_failed", &failure);
                    return Err(failure);
                }
                if !post_meta_delete_ids.is_empty()
                    && let Err(failure) = self
                        .session_store
                        .commit_post_meta_deletes_sync(post_meta_delete_ids)
                        .await
                {
                    self.mark_storage_failed("post_meta_delete_failed", &failure);
                    return Err(failure);
                }
                Ok(())
            }
            Err((failure, marks, rollback_plans)) => {
                saved.conversations.restore_snapshot(&prev_published);
                if let Some(marks) = marks {
                    saved.finish(&marks, false);
                }
                if !rollback_plans.is_empty()
                    && let Err(rollback_err) = self
                        .session_store
                        .commit_rollback_plans_sync(rollback_plans)
                        .await
                {
                    self.mark_storage_failed("rollback_failed", &rollback_err);
                }
                Err(failure)
            }
        }
    }

    /// 写出当前持久修改触碰的会话。调用时必须持有 `saved` 锁，并等主存储提交完成才返回。
    /// ARCH-R02 阶段 C / ARCH-R12 / ARCH-R21（D7-A）：
    /// 非删除类正文变更先同步原子落盘 `session-store.db` WAL，并在写前捕获修改前恢复快照（不提前递增代次）；
    /// 删除类 `Delete` 延后至 `harness.db` 元数据确认落盘后才分配代次并提交，防止元数据写失败时提前删除冷会话已有正文或污染删除标记。
    async fn write_locked(
        &self,
        saved: &mut Saved,
        prev_published: Option<&BTreeMap<String, Conversation>>,
    ) -> Result<
        (BTreeSet<String>, bool, Vec<String>),
        (
            anyhow::Error,
            Option<store::Marks>,
            Vec<crate::session_store_bridge::SessionStoreRollbackPlan>,
        ),
    > {
        let touched = saved.conversations.touched_ids();
        let prepared = saved
            .prepare_sqlite_primary(
                &self.directory,
                Some(&touched),
                &self.turn_cache,
                &self.session_store,
            )
            .map_err(|failure| (failure, None, Vec::new()))?;
        let Some(prepared) = prepared else {
            return Ok((BTreeSet::new(), false, Vec::new()));
        };
        let mut commit_ids = touched;
        commit_ids.extend(prepared.sidecar_ids.iter().cloned());
        if let Some(prev) = prev_published {
            commit_ids.extend(Self::diff_mirror_conversation_ids(
                prev,
                &saved.conversations,
            ));
        }
        let (pre_meta_commits, post_meta_delete_ids) =
            self.claim_session_store_mirrors(saved, prev_published, &commit_ids);
        let rollback_plans = self.build_pre_write_rollback_plans(prev_published, &pre_meta_commits);
        // 先经单一写入者同步原子提交非删除类 SQLite WAL 轮次与大输出，再写轻量元数据表。
        if let Err((committed_count, failure)) =
            Self::commit_session_store_sync_counted(&self.session_store, pre_meta_commits).await
        {
            let partial_rollback = rollback_plans
                .into_iter()
                .take(committed_count)
                .flatten()
                .collect();
            return Err((failure, Some(prepared.marks), partial_rollback));
        }
        if let Some(main_file) = prepared.main_file {
            let outcome = match self.writer.submit(vec![main_file]).await {
                Ok(outcome) => outcome,
                Err(_) => Err(anyhow::anyhow!("Claude 会话存档写入任务已退出")),
            };
            if let Err(failure) = outcome {
                let full_rollback = rollback_plans.into_iter().flatten().collect();
                return Err((failure, Some(prepared.marks), full_rollback));
            }
        }
        saved.finish(&prepared.marks, true);
        // ARCH-R02 阶段 C / ARCH-R12：已停止写入旧 `{id}.json`，仅保留首次访问旧会话的只读惰性导入。
        Ok((commit_ids, true, post_meta_delete_ids))
    }

    /// 只改内存、合并落盘：用于来自原生快照的内容（正文、状态、用量），它们可由原生日志重建。
    /// 闭包必须先完成所有可能失败的步骤再修改状态——这里没有回滚副本，失败不会撤销已做的修改。
    async fn change_lazy<T>(
        &self,
        change: impl FnOnce(&mut Saved) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let mut saved = self.saved.lock().await;
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        let value = change(&mut saved)?;
        let changed_ids = Self::diff_mirror_conversation_ids(&prev_published, &saved.conversations);
        self.saved.publish(&saved);
        self.saved.record_pending_mirror_ids(changed_ids);
        drop(saved);
        self.schedule_flush();
        Ok(value)
    }

    /// 立即落盘；失败不影响调用方（内存状态完整），记日志并交给合并落盘任务重试。
    async fn flush_or_retry_later(&self) {
        if let Err(failure) = self.flush().await {
            diagnose_event(
                "claude.store.flush-failed",
                json!({"error":failure.to_string()}),
            );
            self.schedule_flush();
        }
    }

    fn schedule_flush(&self) {
        if self.flush_scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            self.flush_scheduled.store(false, Ordering::Release);
            return;
        };
        let weak = self.weak.clone();
        let delay = lazy_flush_delay(self.flush_cost_ms.load(Ordering::Relaxed));
        runtime.spawn(async move {
            tokio::time::sleep(delay).await;
            let Some(service) = weak.upgrade() else {
                return;
            };
            // 先放开标志再落盘：落盘期间到达的新改动会重新排下一次。
            service.flush_scheduled.store(false, Ordering::Release);
            service.flush_or_retry_later().await;
        });
    }

    /// 立即写出全部尚未落盘的改动（合并落盘任务、服务退出和测试共用）。
    pub(super) async fn flush(&self) -> anyhow::Result<()> {
        if self.storage_failed.load(Ordering::Acquire) {
            return Err(Self::storage_failed_error());
        }
        let started = Instant::now();
        let (main_file, pre_meta_commits, post_meta_delete_ids, rollback_plans, marks, mirror_ids) = {
            let mut saved = self.saved.lock().await;
            self.saved.suppress_drop_publish();
            let prepared = saved.prepare_sqlite_primary(
                &self.directory,
                None,
                &self.turn_cache,
                &self.session_store,
            )?;
            let pending_ids = self.saved.take_pending_mirror_ids();
            let Some(prepared) = prepared else {
                let (commits, delete_ids) =
                    self.claim_session_store_mirrors(&mut saved, None, &pending_ids);
                if !commits.is_empty() || !delete_ids.is_empty() {
                    self.saved.publish(&saved);
                }
                drop(saved);
                if !commits.is_empty()
                    && let Err(failure) =
                        Self::commit_session_store_sync(&self.session_store, commits).await
                {
                    self.mark_storage_failed("flush_sqlite_failed", &failure);
                    return Err(failure);
                }
                if !delete_ids.is_empty()
                    && let Err(failure) = self
                        .session_store
                        .commit_post_meta_deletes_sync(delete_ids)
                        .await
                {
                    self.mark_storage_failed("flush_post_meta_delete_failed", &failure);
                    return Err(failure);
                }
                return Ok(());
            };
            let mut mirror_ids: BTreeSet<String> = prepared.sidecar_ids.into_iter().collect();
            mirror_ids.extend(pending_ids);
            let (pre_meta_commits, post_meta_delete_ids) =
                self.claim_session_store_mirrors(&mut saved, None, &mirror_ids);
            // `flush()` 处理的可能是 `change_lazy` 已发布到内存的改动，
            // 因此写前直接以 SQLite 已落盘快照构造回滚计划，绝不把新内存态当成回滚目标。
            let rollback_plans = self.build_pre_write_rollback_plans(None, &pre_meta_commits);
            (
                prepared.main_file,
                pre_meta_commits,
                post_meta_delete_ids,
                rollback_plans,
                prepared.marks,
                mirror_ids,
            )
        };
        // 锁外经单一写入者同步提交非删除类 SQLite WAL，再等待轻量主元数据落盘。
        let sql_res =
            Self::commit_session_store_sync_counted(&self.session_store, pre_meta_commits).await;
        let outcome = match sql_res {
            Err((committed_count, failure)) => {
                let partial_rollback: Vec<_> = rollback_plans
                    .into_iter()
                    .take(committed_count)
                    .flatten()
                    .collect();
                if !partial_rollback.is_empty()
                    && let Err(rollback_err) = self
                        .session_store
                        .commit_rollback_plans_sync(partial_rollback)
                        .await
                {
                    self.mark_storage_failed("flush_rollback_failed", &rollback_err);
                }
                Err(failure)
            }
            Ok(()) => {
                let main_res = match main_file {
                    Some(file) => match self.writer.submit(vec![file]).await {
                        Ok(outcome) => outcome,
                        Err(_) => Err(anyhow::anyhow!("Claude 会话存档写入任务已退出")),
                    },
                    None => Ok(()),
                };
                match main_res {
                    Err(failure) => {
                        let full_rollback: Vec<_> = rollback_plans.into_iter().flatten().collect();
                        if !full_rollback.is_empty()
                            && let Err(rollback_err) = self
                                .session_store
                                .commit_rollback_plans_sync(full_rollback)
                                .await
                        {
                            self.mark_storage_failed("flush_rollback_failed", &rollback_err);
                        }
                        Err(failure)
                    }
                    Ok(()) => {
                        if !post_meta_delete_ids.is_empty()
                            && let Err(delete_err) = self
                                .session_store
                                .commit_post_meta_deletes_sync(post_meta_delete_ids)
                                .await
                        {
                            self.mark_storage_failed("flush_post_meta_delete_failed", &delete_err);
                            Err(delete_err)
                        } else {
                            Ok(())
                        }
                    }
                }
            }
        };
        {
            let mut saved = self.saved.lock().await;
            self.saved.suppress_drop_publish();
            saved.finish(&marks, outcome.is_ok());
            if outcome.is_ok() {
                self.saved.publish(&saved);
            } else {
                self.saved.record_pending_mirror_ids(mirror_ids);
            }
        }
        self.flush_cost_ms.store(
            started.elapsed().as_millis().min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
        outcome
    }

    /// 仅基于已加载正文指针与长度做 O(1) 变更判定，绝不触发未加载冷会话的磁盘懒加载。
    fn loaded_turns_changed(old: &Turns, new: &Turns) -> bool {
        match (old.loaded_arc(), new.loaded_arc()) {
            (Some(a), Some(b)) => {
                if a.is_empty() && b.is_empty() {
                    false
                } else {
                    !Arc::ptr_eq(&a, &b) || a.len() != b.len()
                }
            }
            (None, Some(_)) => true,
            (_, None) => false,
        }
    }

    /// 判断单个会话是否有任一影响 `session-store.db` 镜像的字段发生变化（零冷会话唤醒）。
    fn conversation_mirror_changed(old: &Conversation, new: &Conversation) -> bool {
        if old.deleted != new.deleted {
            return true;
        }
        if new.deleted {
            return false;
        }
        old.title != new.title
            || old.model != new.model
            || old.backend != new.backend
            || old.native_id != new.native_id
            || old.created_at != new.created_at
            || old.updated_at != new.updated_at
            || old.config.distribution != new.config.distribution
            || old.config.user != new.config.user
            || Self::loaded_turns_changed(&old.turns, &new.turns)
    }

    /// 对比前后两份快照，收集需要同步镜像（新增/修改/标删/移除）的会话 ID（忽略子代理，不唤醒冷会话）。
    fn diff_mirror_conversation_ids(
        prev: &BTreeMap<String, Conversation>,
        next: &BTreeMap<String, Conversation>,
    ) -> BTreeSet<String> {
        let mut changed = BTreeSet::new();
        for (id, old) in prev {
            if Self::is_subagent_id(id) {
                continue;
            }
            match next.get(id) {
                None if !old.deleted => {
                    changed.insert(id.clone());
                }
                Some(new) if Self::conversation_mirror_changed(old, new) => {
                    changed.insert(id.clone());
                }
                _ => {}
            }
        }
        for (id, new) in next {
            if Self::is_subagent_id(id) || prev.contains_key(id) {
                continue;
            }
            if new.deleted || new.turns.loaded_arc().is_some() {
                changed.insert(id.clone());
            }
        }
        changed
    }

    #[cfg(test)]
    pub(crate) async fn test_change_lazy_update_title(
        &self,
        id: &str,
        new_title: &str,
    ) -> anyhow::Result<()> {
        self.change_lazy(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("测试 Claude 会话不存在")?;
            c.title = new_title.to_owned();
            c.updated_at = c.updated_at.saturating_add(1_000);
            Ok(())
        })
        .await
    }

    #[cfg(test)]
    pub(crate) async fn test_change_conversation_title(
        &self,
        id: &str,
        new_title: &str,
    ) -> anyhow::Result<()> {
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("测试 Claude 会话不存在")?;
            c.title = new_title.to_owned();
            c.updated_at = c.updated_at.saturating_add(1_000);
            Ok(())
        })
        .await
    }

    #[cfg(test)]
    pub(crate) async fn test_push_turn_and_save(
        &self,
        id: &str,
        turn: Value,
    ) -> anyhow::Result<()> {
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("测试 Claude 会话不存在")?;
            c.turns.push(turn);
            c.updated_at = c.updated_at.saturating_add(1_000);
            Ok(())
        })
        .await
    }

    #[cfg(test)]
    pub(crate) async fn test_mutate_turn_and_save(
        &self,
        id: &str,
        turn_index: usize,
        mutate: impl FnOnce(&mut Value),
    ) -> anyhow::Result<()> {
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("测试 Claude 会话不存在")?;
            let turn = c
                .turns
                .get_mut(turn_index)
                .context("测试目标轮次下标越界")?;
            mutate(turn);
            c.updated_at = c.updated_at.saturating_add(1_000);
            Ok(())
        })
        .await
    }

    #[cfg(test)]
    pub(crate) async fn test_replace_turns_and_save(
        &self,
        id: &str,
        turns: Vec<Value>,
    ) -> anyhow::Result<()> {
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("测试 Claude 会话不存在")?;
            c.turns.set(turns);
            c.updated_at = c.updated_at.saturating_add(1_000);
            Ok(())
        })
        .await
    }

    #[cfg(test)]
    pub(crate) async fn test_persist_locked_non_shared(
        &self,
        id: &str,
        turn: Value,
        token_usage: Value,
        new_title: &str,
    ) -> anyhow::Result<()> {
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut(id)
            .context("测试非共享 Claude 会话不存在")?;
        anyhow::ensure!(!c.shared, "测试路径要求非共享会话");
        c.turns.push(turn);
        c.token_usage = token_usage;
        c.title = new_title.to_owned();
        c.updated_at = c.updated_at.saturating_add(1_000);
        self.persist_locked(&mut saved).await
    }

    #[cfg(test)]
    pub(crate) fn test_is_turns_loaded(&self, id: &str) -> Option<bool> {
        self.saved
            .read_snapshot()
            .get(id)
            .map(|c| c.turns.is_loaded())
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
            "backend": "claude",
            "id": id,
            "nativeId": native_id,
            "projectId": null,
            "cwd": "E:/workspace/r21",
            "linuxCwd": "/mnt/e/workspace/r21",
            "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
            "title": title,
            "model": "claude-sonnet-4-5",
            "effort": "high",
            "createdAt": 1_700_000_000_000u64,
            "updatedAt": 1_700_000_010_000u64,
            "pinned": false,
            "unread": false,
            "deleted": false,
            "resumed": true,
            "discovered": false,
            "lastTurnStatus": "completed",
            "turns": [],
            "shared": true
        }))?;
        conv.turns.push(initial_turn);
        self.change(|saved| {
            saved.conversations.insert(id.to_owned(), conv);
            Ok(())
        })
        .await
    }

    #[cfg(test)]
    pub(crate) fn test_read_memory_summary(
        &self,
        id: &str,
    ) -> Option<(String, bool, Option<Vec<Value>>)> {
        self.saved.read_snapshot().get(id).map(|c| {
            let loaded = c
                .turns
                .loaded_arc()
                .map(|arc| arc.iter().map(|t| (**t).clone()).collect());
            (c.title.clone(), c.deleted, loaded)
        })
    }

    /// 计算规范小写 UUID Claude 会话的正文侧文件路径（仅只读导出使用，不触碰写入逻辑）。
    fn turns_sidecar_path(directory: &Path, id: &str) -> Option<PathBuf> {
        let uuid = id.strip_prefix("claude-")?;
        (uuid::Uuid::parse_str(uuid).ok()?.hyphenated().to_string() == uuid).then(|| {
            directory
                .join("claude-session-turns")
                .join(format!("{id}.json"))
        })
    }

    fn build_session_store_meta(c: &Conversation) -> crate::session_store_bridge::SessionMetaInput {
        let backend = if c.backend.is_empty() {
            "claude"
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
    /// 会话库仅存储 4 张核心会话表，因此只传递轮次数组（Token 统计继续走各后端生产真源）。
    fn build_session_store_payload(turns: &[Value]) -> Value {
        json!({
            "turns": turns,
        })
    }

    /// SQLite 主写变更领用（ARCH-R02 / ARCH-R12 / ARCH-R21）：
    /// 在持有 `saved` 写锁时调用（须在 `publish` 之前调用以清空已领走的 `mirror_dirty`）：
    /// - 非删除变更立即分配单调镜像代次、领走增量脏轮次记录并克隆 COW `Arc` 引用；
    /// - 删除变更只收集 `post_meta_delete_ids`、不提前分配删除代次，等 `harness.db` 落盘成功后再提交，
    ///   避免元数据写盘失败时提前污染 `SessionStoreBridge` 的 `deleted` 标记或删除冷会话正文。
    fn claim_session_store_mirrors(
        &self,
        saved: &mut Saved,
        prev_published: Option<&BTreeMap<String, Conversation>>,
        candidate_ids: &BTreeSet<String>,
    ) -> (Vec<(u64, ClaudePendingMirror)>, Vec<String>) {
        let bridge = &self.session_store;
        if candidate_ids.is_empty() {
            return (Vec::new(), Vec::new());
        }
        let mut claimed = Vec::with_capacity(candidate_ids.len());
        let mut post_meta_delete_ids = Vec::new();
        for id in candidate_ids {
            if Self::is_subagent_id(id) {
                continue;
            }
            match saved.conversations.get_mut_silent(id) {
                None => {
                    post_meta_delete_ids.push(id.clone());
                }
                Some(c) if c.deleted => {
                    post_meta_delete_ids.push(id.clone());
                }
                Some(c) => {
                    let Some(turns_arc) = c.turns.loaded_arc() else {
                        let generation = bridge.next_mirror_meta_generation(id);
                        claimed.push((
                            generation,
                            ClaudePendingMirror::UpdateMeta(Self::build_session_store_meta(c)),
                        ));
                        continue;
                    };
                    let mut dirty = c.turns.take_mirror_dirty();
                    let prev = prev_published.and_then(|map| map.get(id));
                    let mut prev_active_len = None;
                    let mut prev_updated_at_ms = None;
                    match prev {
                        None => {
                            if prev_published.is_some() {
                                dirty.mark_full();
                            }
                        }
                        Some(old) if old.deleted => {
                            dirty.mark_full();
                        }
                        Some(old) => {
                            prev_updated_at_ms =
                                Some(i64::try_from(old.updated_at).unwrap_or(i64::MAX));
                            if let Some(old_arc) = old.turns.loaded_arc() {
                                prev_active_len =
                                    Some(crate::session_store_bridge::count_active_turns(&old_arc));
                                if dirty.is_empty() && !Arc::ptr_eq(&old_arc, &turns_arc) {
                                    dirty.capture_diff_baseline(&old_arc);
                                }
                            }
                        }
                    }
                    let generation = bridge.next_mirror_generation(id);
                    claimed.push((
                        generation,
                        ClaudePendingMirror::Incremental(
                            crate::session_store_bridge::IncrementalMirrorInput {
                                content_generation: generation,
                                meta: Self::build_session_store_meta(c),
                                turns: turns_arc,
                                dirty,
                                prev_active_len,
                                prev_updated_at_ms,
                            },
                        ),
                    ));
                }
            }
        }
        (claimed, post_meta_delete_ids)
    }

    /// ARCH-R21（D7-A）：在提交 `session-store.db` 之前，按修改前基线快照与写前 SQLite 状态捕获纯数据补偿计划
    /// （绝不提前递增代次，且返回 Vec 与 `pre_meta_commits` 按下标 1:1 严格对齐）：
    /// - 本次新建会话 → `Delete(id)`（仅删除本次新建，绝不波及已有会话）；
    /// - 已有会话仅改元数据 → `RestoreMeta(old_meta)`；
    /// - 已有会话改正文 → 恢复修改前轮次与元数据（热会话零 I/O 直接复用 `old.turns.loaded_arc()`，冷会话或 `flush` 查写前 SQLite）。
    fn build_pre_write_rollback_plans(
        &self,
        prev_published: Option<&BTreeMap<String, Conversation>>,
        pre_meta_commits: &[(u64, ClaudePendingMirror)],
    ) -> Vec<Option<crate::session_store_bridge::SessionStoreRollbackPlan>> {
        use crate::session_store_bridge::SessionStoreRollbackPlan;

        let bridge = &self.session_store;
        let mut plans = Vec::with_capacity(pre_meta_commits.len());
        for (_, item) in pre_meta_commits {
            let (id, is_meta_only) = match item {
                ClaudePendingMirror::Incremental(input) => (input.meta.session_id.as_str(), false),
                ClaudePendingMirror::UpdateMeta(meta) => (meta.session_id.as_str(), true),
            };
            let plan = match prev_published {
                None => bridge.capture_sqlite_rollback_plan_blocking(id, is_meta_only),
                Some(prev_map) => match prev_map.get(id) {
                    None => Some(SessionStoreRollbackPlan::Delete(id.to_owned())),
                    Some(old) if old.deleted => {
                        Some(SessionStoreRollbackPlan::Delete(id.to_owned()))
                    }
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
                },
            };
            plans.push(plan);
        }
        plans
    }

    /// ARCH-R02 阶段 B / ARCH-R21 主写提交：经单一写入者同步原子落盘本批变更至 SQLite WAL。
    async fn commit_session_store_sync(
        bridge: &Arc<crate::session_store_bridge::SessionStoreBridge>,
        commits: Vec<(u64, ClaudePendingMirror)>,
    ) -> anyhow::Result<()> {
        Self::commit_session_store_sync_counted(bridge, commits)
            .await
            .map_err(|(_, err)| err)
    }

    async fn commit_session_store_sync_counted(
        bridge: &Arc<crate::session_store_bridge::SessionStoreBridge>,
        commits: Vec<(u64, ClaudePendingMirror)>,
    ) -> Result<(), (usize, anyhow::Error)> {
        let mut committed = 0usize;
        for (generation, item) in commits {
            let step = match item {
                ClaudePendingMirror::UpdateMeta(meta) => bridge
                    .commit_update_meta_sync(generation, meta)
                    .await
                    .map(|_| ()),
                ClaudePendingMirror::Incremental(input) => {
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

    /// ARCH-R01：无锁读取内存中已加载 Claude 会话的主数据快照（绝不唤醒冷会话读盘），
    /// 供 `turnIndex` / `turnsAround` / `hydrateOutput` 在镜像落后时直接返回最新内存窗口。
    pub(crate) fn loaded_session_store_memory_snapshot(
        &self,
        thread_id: &str,
    ) -> Option<crate::session_store_bridge::LoadedSessionMemorySnapshot> {
        if !Self::owns_id(thread_id)
            || Self::is_subagent_id(thread_id)
            || self.deletions.confirmed_thread(thread_id)
        {
            return None;
        }
        let snapshot = self.saved.read_snapshot();
        let c = snapshot.get(thread_id)?;
        if c.deleted {
            return None;
        }
        let turns = c.turns.loaded_arc()?;
        Some(crate::session_store_bridge::LoadedSessionMemorySnapshot {
            backend: "claude",
            native_id: c.native_id.clone(),
            updated_at_ms: i64::try_from(c.updated_at).unwrap_or(i64::MAX),
            turns,
            has_unmirrored_turns: c.turns.has_unmirrored_dirty(),
        })
    }

    /// 对 `/api/read/turnsAround` 从 `session-store.db` 读出的 Claude 轮次执行与 `displayed_turn` 同款展示投影与清洗：
    /// 零锁读取已发布内存快照中的 `shared` 与 `live_preview`（绝不唤醒冷会话读盘），
    /// 过滤隐藏控制项、补齐消息时间戳与 `messageMetadata`，最后经 `ClaudeCompat` 清洗。
    pub(crate) fn project_session_store_turns<'a>(
        &self,
        thread_id: &str,
        turns: impl IntoIterator<Item = &'a mut Value>,
    ) {
        let snapshot = self.saved.read_snapshot();
        let conversation = snapshot.get(thread_id).filter(|c| !c.deleted);
        let shared = conversation.is_some_and(|c| c.shared);
        let live_preview = conversation.and_then(|c| c.live_preview.as_ref());
        for turn in turns {
            project_claude_displayed_turn(turn, shared, live_preview);
        }
    }

    /// 【向后兼容惰性导入（用户要求计划退役版本：v0.1.5 移除旧 `{id}.json` 兼容读；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 只读导出单个存活 Claude 会话的规范化快照供首次访问只读端点时按需导入 `session-store.db`：
    /// 内存已加载时直接读取发布快照，冷会话在 `spawn_blocking` 中只读侧文件，绝不改写内存或磁盘旧状态。
    pub(crate) async fn export_session_store_snapshot(
        &self,
        thread_id: &str,
    ) -> Option<(crate::session_store_bridge::SessionMetaInput, Value)> {
        if !Self::owns_id(thread_id)
            || Self::is_subagent_id(thread_id)
            || self.deletions.confirmed_thread(thread_id)
        {
            return None;
        }
        let conversation = {
            let snapshot = self.saved.read_snapshot();
            let c = snapshot.get(thread_id)?;
            if c.deleted {
                return None;
            }
            c.clone()
        };
        let turns: Vec<Value> = if let Some(loaded) = conversation.turns.loaded_arc() {
            loaded.iter().map(|t| (**t).clone()).collect()
        } else {
            let path = Self::turns_sidecar_path(&self.directory, &conversation.id)?;
            tokio::task::spawn_blocking(move || match std::fs::read(&path) {
                Ok(bytes) => serde_json::from_slice::<Vec<Value>>(&bytes).ok(),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
                Err(_) => None,
            })
            .await
            .ok()
            .flatten()?
        };
        let meta = Self::build_session_store_meta(&conversation);
        let payload = Self::build_session_store_payload(&turns);
        Some((meta, payload))
    }

    fn publish(&self, event: Value) {
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.publish_backend_event("claude", event);
        }
    }

    async fn conversation(&self, id: &str) -> anyhow::Result<Conversation> {
        if self.deletions.confirmed_thread(id) {
            return Err(error(404, "Claude 会话已永久删除"));
        }
        self.saved
            .read_snapshot()
            .get(id)
            .filter(|c| !c.deleted)
            .cloned()
            .ok_or_else(|| error(404, "Claude 会话不存在或已删除"))
    }

    pub fn owns_id(id: &str) -> bool {
        subagents::parse_id(id).is_some()
            || id
                .strip_prefix("claude-")
                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    }

    pub fn is_subagent_id(id: &str) -> bool {
        subagents::parse_id(id).is_some()
    }

    pub async fn workspace(&self, id: &str) -> anyhow::Result<Value> {
        let parent = subagents::parse_id(id).map(|(parent, _)| parent);
        let c = self.conversation(parent.as_deref().unwrap_or(id)).await?;
        let local = c.config.is_local();
        Ok(json!({
            "ok": true,
            "threadId": id,
            "cwd": c.cwd,
            "linuxCwd": c.linux_cwd,
            // 本机 Claude 实例不返回空串 wslDistribution，避免上层文件浏览误走 preferences::wsl_path("")。
            "wslDistribution": if local { Value::Null } else { json!(c.config.distribution) },
            "wslUser": if local { Value::Null } else { json!(c.config.user) },
            "instanceId": c.config.instance_id(),
            "hostId": "local",
            "backend": "claude"
        }))
    }

    /// “在终端 / WSL 打开”所需的启动参数，以及会话此刻由谁持有。只读核对，不停止任何进程；
    /// 真正关闭 Elves 的占用必须由用户确认后经 `release_for_terminal` 完成。
    pub(super) async fn open_in_session(
        self: &Arc<Self>,
        id: &str,
    ) -> anyhow::Result<Option<(super::open_in::CliSession, super::open_in::Occupancy)>> {
        if Self::is_subagent_id(id) {
            return Ok(None);
        }
        let c = self.conversation(id).await?;
        c.config.validate()?;
        if c.deleted || uuid::Uuid::parse_str(&c.native_id).is_err() {
            return Ok(None);
        }
        let title: String = c
            .title
            .chars()
            .filter(|value| !value.is_control())
            .take(80)
            .collect();
        let short_id = &c.native_id[..8];
        // 用户要求统一实例相关 Open in 入口：本机 Claude 开放本机 CLI 入口，WSL Claude 开放 WSL 入口，均用 --resume 进入原会话。
        let (launch, window_title) = if c.config.is_local() {
            let executable = PathBuf::from(&c.config.executable);
            if !executable.is_absolute() || !executable.is_file() {
                return Ok(None);
            }
            (
                super::open_in::CliSessionLaunch::Local { executable },
                format!("Claude CLI · {title} [{short_id}]"),
            )
        } else {
            if !c.linux_cwd.starts_with('/') || c.linux_cwd.contains('\0') {
                return Ok(None);
            }
            (
                super::open_in::CliSessionLaunch::Wsl {
                    distribution: c.config.distribution.clone(),
                    user: c.config.user.clone(),
                    linux_cwd: c.linux_cwd.clone(),
                    executable: c.config.executable.clone(),
                },
                // 同一目录可能同时存在多个对话，终端标题绑定原生会话身份，不能激活另一实例/对话的窗口。
                format!("Claude CLI · {title} [{short_id}]"),
            )
        };
        let occupancy = self.occupancy(&c).await?;
        Ok(Some((
            super::open_in::CliSession {
                backend: "claude",
                instance_id: c.config.instance_id(),
                launch,
                // 用户要求终端直接进入同一个对话：Claude 会话不再有可 attach 的后台任务，
                // 一律用原生会话 ID resume；打开前由用户确认并关闭 Elves 自己的占用，不能两个进程同时写同一份记录。
                arguments: vec!["--resume".into(), c.native_id],
                window_title,
            },
            occupancy,
        )))
    }

    /// 会话此刻由谁持有：别的应用优先于 Elves 自己；Elves 自己的 CLI 区分空闲与不可关闭（执行、等待审批问答、有后台任务）。
    /// 以原生进程登记为准，不只看内存里的连接：Harness 刚重启、尚未接回宿主时，宿主里的 CLI 仍在执行，不能当作无人持有。
    async fn occupancy(
        self: &Arc<Self>,
        c: &Conversation,
    ) -> anyhow::Result<super::open_in::Occupancy> {
        use super::open_in::Occupancy;
        if !self.external_holders(c).await?.is_empty() {
            return Ok(Occupancy::External);
        }
        if self.holders(c, false).await?.is_empty() {
            return Ok(Occupancy::Free);
        }
        let live = self
            .processes
            .lock()
            .await
            .get(&c.id)
            .is_some_and(|process| process.channel.live.load(Ordering::Acquire));
        let idle = live
            && c.native_status["sessionAlive"] == true
            && !c.active()
            && c.native_status["sessionStatus"] == "idle"
            && c.native_status["background"].is_null();
        Ok(if idle {
            Occupancy::HarnessIdle
        } else {
            Occupancy::HarnessBusy
        })
    }

    /// 用户在“关闭当前会话占用”弹窗里确认后，同步关闭 Elves 对会话的占用：只停止自己的 CLI 和宿主，
    /// 等原生登记清除后才返回，调用方随后再打开 WSL 里的 CLI。执行中、等待审批问答或有后台任务时拒绝，不中断任务。
    pub(super) async fn release_for_terminal(self: &Arc<Self>, id: &str) -> anyhow::Result<()> {
        // 与发送、编辑共用会话锁，释放期间不会有新的消息把 CLI 再拉起来。
        let lock = self.lock(id).await;
        let _guard = lock.lock().await;
        let c = self.conversation(id).await?;
        self.ensure_not_held_elsewhere(&c).await?;
        let process = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|process| process.channel.live.load(Ordering::Acquire))
            .cloned();
        if let Some(process) = process {
            let result = self.shutdown_process(&process).await?;
            if result["stopped"] != true {
                return Err(error(
                    409,
                    "会话正在执行任务，无法关闭占用。请先停止任务或等待完成后再在终端打开",
                ));
            }
        }
        // 进程退出后原生才清除登记；确认没有任何 CLI（包括刚停止的这一个）仍持有，再让终端接手。
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if self.holders(&c, false).await?.is_empty() {
                self.invalidate_occupancy_cache();
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(error(409, "Elves 的会话进程尚未退出，请稍后重试"));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    async fn fast_reader_state(
        &self,
        config: &WslConfig,
    ) -> anyhow::Result<Arc<Mutex<FastReaderState>>> {
        config.validate()?;
        let mut readers = self.fast_readers.lock().await;
        Ok(readers
            .entry(config.instance_id())
            .or_insert_with(|| Arc::new(Mutex::new(FastReaderState::default())))
            .clone())
    }

    async fn spawn_native_reader_process(
        self: &Arc<Self>,
        config: &WslConfig,
        role: &'static str,
    ) -> anyhow::Result<Arc<Process>> {
        // 停机释放期间禁止再拉起新的 WSL Python 读取进程，防止 release() 清空后复活孤儿进程。
        let _gate = self
            .lifecycle_gate
            .try_read()
            .map_err(|_| error(503, "Claude 服务正在关闭，请稍后重试"))?;
        if !self.accepting() {
            return Err(error(503, "Claude 服务正在关闭，请稍后重试"));
        }
        let probe = Conversation {
            backend: claude_backend(),
            id: String::new(),
            native_id: String::new(),
            project_id: Value::Null,
            cwd: String::new(),
            linux_cwd: String::new(),
            config: config.clone(),
            title: String::new(),
            model: String::new(),
            effort: String::new(),
            permission_mode: None,
            permission_revision: 0,
            created_at: 0,
            updated_at: 0,
            pinned: false,
            unread: false,
            deleted: false,
            resumed: false,
            turns: Turns::default(),
            last_turn_status: String::new(),
            shared: true,
            native_status: Value::Null,
            token_usage: Value::Null,
            native_control: Value::Null,
            native_clients: BTreeMap::new(),
            queued_messages: vec![],
            remote_queue: RemoteQueue::default(),
            live_preview: None,
            compaction_anchor: None,
            discovered: true,
            native_title: String::new(),
            native_history_head: String::new(),
            spent_requests: BTreeMap::new(),
            compaction_model_restore: None,
            last_turn_outcome: Value::Null,
        };
        if config.is_local() {
            // 本机 Windows Claude 不依赖 WSL / Python：使用进程内 Rust 原生发现与历史读取器复用同一控制信道。
            // ARCH-R20：统一按实例运行环境的 `claude_home` 确定发现根目录，测试通过环境夹具隔离，不保留 `#[cfg(test)]` 分叉。
            let claude_home = crate::preferences::detect(&self.directory, false)
                .await
                .into_iter()
                .find(|env| env.id == "local" && !env.claude_home.is_empty())
                .map(|env| PathBuf::from(env.claude_home));
            let (writer, reader) =
                local::discovery::spawn_local_discovery_in(config.executable.clone(), claude_home)?;
            return self
                .launch_io(&probe, writer, reader, None, None, Some(json!({})), false)
                .await;
        }
        // 用户要求发现只读：这里只启动 Python 文件读取连接，不执行 Claude、探测模型、恢复任务或复制网页登记文件。
        let path = self.directory.join("claude-shared.py");
        crate::settings::atomic_write(&path, include_bytes!("claude_shared.py"))?;
        let linux_path =
            Self::linux_cwd(config, path.to_str().context("Claude 连接端路径编码无效")?).await?;
        let mut command = Self::wsl(config)?;
        Self::wsl_login_exec(&mut command, "python3");
        // 通过 `--role` 显式区分慢通道（discovery）与快通道（fast），便于进程观测且保持向后兼容。
        command.args([
            "-u",
            &linux_path,
            "--cli",
            &config.executable,
            "--discover",
            "--role",
            role,
        ]);
        self.launch(&probe, command, Some(json!({}))).await
    }
}

fn native_project(sidebar: &Value, config: &WslConfig, linux_cwd: &str) -> (Value, String) {
    fn normalized(path: &str, config: &WslConfig) -> String {
        let mut path = path.replace('\\', "/").trim_end_matches('/').to_owned();
        if !config.distribution.is_empty() {
            for host in ["wsl.localhost", "wsl$"] {
                let prefix = format!("//{host}/{}/", config.distribution);
                if path
                    .to_ascii_lowercase()
                    .starts_with(&prefix.to_ascii_lowercase())
                {
                    path = format!("/{}", &path[prefix.len()..]);
                    break;
                }
            }
        }
        if path.starts_with("/mnt/")
            && path.as_bytes().get(6) == Some(&b'/')
            && path.as_bytes().get(5).is_some_and(u8::is_ascii_alphabetic)
        {
            path = format!("{}:/{}", &path[5..6], &path[7..]);
        }
        if path.as_bytes().get(1) == Some(&b':') {
            path.make_ascii_lowercase();
        }
        path
    }
    let cwd = normalized(linux_cwd, config);
    // 用户要求复用共用 Codex 项目原 ID；仅匹配本机已注册根目录（或其子目录，最长根优先），绝不按 WSL 路径新建 Claude 项目。
    let mut found = None;
    for project in sidebar["projects"].as_array().into_iter().flatten() {
        if project["hostId"]
            .as_str()
            .is_some_and(|host| host != "local")
        {
            continue;
        }
        for root in project["roots"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .chain(
                ["cwd", "path"]
                    .into_iter()
                    .filter_map(|key| project[key].as_str()),
            )
        {
            let root_path = normalized(root, config);
            if !root_path.is_empty()
                && (cwd == root_path || cwd.starts_with(&format!("{root_path}/")))
                && found
                    .as_ref()
                    .is_none_or(|(length, _, _)| root_path.len() > *length)
            {
                let suffix = &cwd[root_path.len()..];
                let display = format!(
                    "{}{}",
                    root.trim_end_matches(['/', '\\']),
                    if root.contains('\\') {
                        suffix.replace('/', "\\")
                    } else {
                        suffix.to_owned()
                    }
                );
                found = Some((root_path.len(), project["id"].clone(), display));
            }
        }
    }
    found
        .map(|(_, id, path)| (id, path))
        .unwrap_or_else(|| (Value::Null, linux_cwd.to_owned()))
}

mod commands;
mod discovery;
mod projection;
mod runtime;
#[cfg(test)]
pub(crate) use projection::input_content;
use projection::*;

#[cfg(test)]
mod tests;
