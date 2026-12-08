//! Claude 会话只转交原版 CLI 的输入输出；账号、工具和上下文由指定 WSL 中的 Claude 管理。
use std::collections::{BTreeMap, HashMap};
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
        failure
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
    // 最后一轮的状态；共享会话的正文移到侧文件后，独立服务判断“是否仍有执行中会话”只能读主存档里的这个字段。
    #[serde(default)]
    last_turn_status: String,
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
        matches!(
            turn["status"].as_str(),
            Some("inProgress" | "pending" | "unknown")
        ) && turn["_nativeDone"] != true
            && turn["_process"].as_str() == Some(self.generation.as_str())
            && turn["_nativeUserId"].as_str() == Some(self.native_user_id.as_str())
            && turn["_nativePreviewBasis"].as_str() == Some(self.basis.as_str())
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
        project_claude_message_timestamps(&mut value);
        if let Some(fields) = value.as_object_mut() {
            fields.remove("_metricsRequests");
            fields.remove("_metricsFirstTokenObservedAtMs");
            fields.remove("_metricsLlmDurationMs");
            fields.remove("_metricsGenerationRequests");
            fields.remove("_metricsVersion");
            // 任务清单的原始调用与跨轮次状态只用于合成 plan，不发给网页。
            fields.remove("_claudePlanCalls");
            fields.remove("_claudeTasks");
            fields.remove("_claudeTaskSeed");
        }
        if let Some(items) = value["items"].as_array_mut() {
            // 原始控制记录用于轮次归属，不是可见续跑证据；历史读取、共享推送和指纹计算走同一过滤谓词。
            items.retain(is_displayed_claude_item);
            for item in items
                .iter_mut()
                .filter(|item| item["type"] == "userMessage")
            {
                // 用户要求编辑任意历史用户消息；逐条保留原生定位，原生控制记录和内部摘要不可编辑。
                item["messageMetadata"] = json!({"turnId":turn["id"],"messageId":item["id"],
                    "editable":self.shared && turn["_nativeEditable"] == true});
            }
        }
        if let Some(preview) = self
            .live_preview
            .as_ref()
            .filter(|preview| preview.matches(turn))
            && let Some(items) = value["items"].as_array_mut()
        {
            items.push(json!({"id":format!("native-live-{}",preview.native_user_id),
                "type":"agentMessage","text":preview.text,
                "status":if turn["status"]=="inProgress" {"inProgress"} else {"unknown"},"_nativePreview":true}));
        }
        value
    }

    fn metrics(&self) -> Value {
        // 共享 Claude 会话在审批/提问等待态（tempo == "blocked"）仍属于活跃轮次；
        // 使用 self.active() 而非 running_for_send()，避免等待审批时 durationMs 倒退冻结。
        let live_now = self.active().then(now_ms);
        let metrics = if self.spent_requests.is_empty() {
            super::session_metrics::claude_at(&self.turns, live_now)
        } else {
            let mut turns = self.turns.clone();
            // 标记为已退役伪轮次：计入总消费去重，但不参与活跃分支缓存倒计时。
            turns.push(json!({"_metricsRetired":true,"_metricsRequests":self.spent_requests}));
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
                        .last()
                        .is_some_and(|t| t["status"] == "inProgress");
        }
        self.turns
            .last()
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
        let last_turn_outcome = crate::service_history::latest_turn_outcome(&self.turns, active);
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
            "messageEditReady":self.shared && self.native_status["tempo"]=="idle"
                && self.native_status["needs"].is_null() && self.native_status["sessionStatus"]!="waiting",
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
    json!(items.iter().filter(|item| item.is_object() && item["id"].is_string()).map(|item| {
        let mut item = item.clone();
        // 在宿主时钟上计算基准时长，网页只续加收到快照之后的时间，避免跨设备时钟偏差。
        // 没有开始事件或原生用时证据时保留 null；不能把首次打开菜单当成任务开始。
        let elapsed = item["startedAtMs"].as_u64().and_then(|start| now.checked_sub(start))
            .or_else(|| {
                let elapsed = item["elapsedMs"].as_u64()?;
                let sampled = item["sampledAtMs"].as_u64()?;
                now.checked_sub(sampled).map(|delta| elapsed.saturating_add(delta))
            });
        item["elapsedMs"] = json!(elapsed);
        if let Some(fields) = item.as_object_mut() {
            fields.remove("sampledAtMs");
        }
        item
    }).collect::<Vec<_>>())
}

fn apply_claude_waiting_requests(view: &mut Value, requests: Vec<Value>) {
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
}

#[derive(Default)]
struct FastReaderState {
    config: Option<WslConfig>,
    process: Option<Arc<Process>>,
}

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
}

struct ClaudeSavedGuard<'a> {
    guard: tokio::sync::MutexGuard<'a, Saved>,
    published: &'a std::sync::RwLock<Arc<BTreeMap<String, Conversation>>>,
    suppress_drop_publish: &'a AtomicBool,
    dirty: bool,
}

impl ClaudeSavedSlot {
    fn new(initial: Saved) -> Self {
        let published = std::sync::RwLock::new(Arc::new((*initial.conversations).clone()));
        Self {
            write: Mutex::new(initial),
            published,
            suppress_drop_publish: AtomicBool::new(false),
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

    async fn lock(&self) -> ClaudeSavedGuard<'_> {
        let guard = self.write.lock().await;
        self.suppress_drop_publish.store(false, Ordering::Release);
        ClaudeSavedGuard {
            guard,
            published: &self.published,
            suppress_drop_publish: &self.suppress_drop_publish,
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
            *self.published.write().unwrap_or_else(|e| e.into_inner()) =
                Arc::new((*self.guard.conversations).clone());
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
    metadata: Mutex<HashMap<String, (Instant, Value)>>,
    // 实例原生配置（API 设置等）改变模型目录的代数：在代数变化之前开始的探测、启动的 CLI 进程，其目录结果已过期，
    // 不能再写入 metadata / sdk_catalogs 共享缓存，否则保存 API 设置后旧模型列表会被重新缓存。
    catalog_epoch: AtomicU64,
    // SDK 传输用的原生初始化目录（模型、命令等）；按实例和项目目录缓存，避免每个会话启动都拉起一次探测进程。
    sdk_catalogs: Mutex<HashMap<String, (Instant, Value)>>,
    // 正在后台重新探测的目录键，避免同一目录同时起多个探测进程。
    sdk_catalog_refreshing: Mutex<std::collections::HashSet<String>>,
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
    epoch: String,
    request_revision: AtomicU64,
    // 自身的弱引用：合并落盘任务只持弱引用，服务释放后不再续命。
    weak: Weak<Self>,
    // 所有存档文件的单一写入任务，保证写入顺序与序列化顺序一致。
    writer: store::Writer,
    flush_scheduled: AtomicBool,
    // 最近一次合并落盘的耗时（毫秒），用来按存档体量放宽下一次的间隔。
    flush_cost_ms: AtomicU64,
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
        anyhow::ensure!(id == &conversation.id
            && conversation.backend == "claude" && Claude::owns_id(id),
            "Claude 会话类型或身份无效，未改写记录");
    }
    Ok(())
}

impl Claude {
    pub fn new(directory: &Path) -> anyhow::Result<Arc<Self>> {
        let storage = crate::storage::Database::open(directory)?;
        let mut saved: Saved = storage.load(crate::storage::Domain::Claude)?;
        // 用户要求旧内联正文仅由安装程序迁移；业务只读取当前正文侧文件。
        saved.conversations.load_turns(directory)?;
        // 服务重启后不自动重发、续跑或批准；原生历史仍由 Claude 的 --resume 读取。
        // 归一化每次加载都会重复且幂等，不记入改动，避免启动后第一次落盘就重写全部正文。
        let mut history_baseline_pending = std::collections::HashSet::new();
        for conversation in saved.conversations.values_mut_untracked() {
            anyhow::ensure!(
                conversation.backend == "claude" && Self::owns_id(&conversation.id),
                "Claude 会话类型或身份无效，未改写记录"
            );
            if conversation.resumed && conversation.turns.is_empty() {
                history_baseline_pending.insert(conversation.id.clone());
            }
            conversation.remote_queue.recover();
            conversation.remote_queue.pause_for_version_recovery(
                conversation.native_control["versionRecovery"]["reason"]
                    .as_str()
                    .unwrap_or_default(),
            );
            if !conversation.shared
                && let Some(turn) = conversation.turns.untracked().last_mut()
                && turn["status"] == "inProgress"
            {
                turn["status"] = json!("interrupted");
                turn["error"] = json!({"message":"服务曾重启，请核对历史后继续；未自动重发消息"});
            }
        }
        let deletions = crate::session_deletion::Store::new(directory, "claude")?;
        Ok(Arc::new_cyclic(|weak| Self {
            weak: weak.clone(),
            _storage: storage,
            writer: store::Writer::default(),
            flush_scheduled: AtomicBool::new(false),
            flush_cost_ms: AtomicU64::new(0),
            directory: directory.to_owned(),
            deletions,
            discovery: Mutex::new(HashMap::new()),
            fast_readers: Mutex::new(HashMap::new()),
            saved: ClaudeSavedSlot::new(saved),
            processes: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
            discovered_synced_at: std::sync::Mutex::new(HashMap::new()),
            metadata: Mutex::new(HashMap::new()),
            catalog_epoch: AtomicU64::new(0),
            sdk_catalogs: Mutex::new(HashMap::new()),
            sdk_catalog_refreshing: Mutex::new(std::collections::HashSet::new()),
            queue_wakeups: std::sync::Mutex::new(std::collections::HashSet::new()),
            sdk_scripts: Mutex::new(HashMap::new()),
            #[cfg(test)]
            test_holders: std::sync::Mutex::new(Vec::new()),
            #[cfg(test)]
            test_skip_holders: AtomicBool::new(true),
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
            epoch: format!("claude-{}", uuid::Uuid::new_v4()),
            request_revision: AtomicU64::new(0),
        }))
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

    pub fn set_reconnect_enabled(&self, enabled: bool) {
        self.reconnect_enabled.store(enabled, Ordering::Release);
    }

    fn accepting(&self) -> bool {
        // 关闭标志是最后一道准入边界；迟到的配置轮询不能重新开启派发或自动重连。
        self.reconnect_enabled.load(Ordering::Acquire)
            && !self
                .controller
                .get()
                .and_then(Weak::upgrade)
                .is_some_and(|controller| controller.closing.load(Ordering::Acquire))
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

    /// 内存观测用的规模统计（见 memory_report.rs）：只读已提交快照，不阻塞写入、不复制正文。
    pub(crate) async fn memory_stats(&self) -> Value {
        let conversations = self.saved.read_snapshot();
        let (mut shared, mut deleted, mut turns, mut items) = (0usize, 0usize, 0usize, 0usize);
        for conversation in conversations.values() {
            shared += usize::from(conversation.shared);
            deleted += usize::from(conversation.deleted);
            turns += conversation.turns.len();
            items += conversation
                .turns
                .iter()
                .map(|turn| turn["items"].as_array().map_or(0, Vec::len))
                .sum::<usize>();
        }
        json!({"conversations":conversations.len(),"shared":shared,"deleted":deleted,
            "turns":turns,"turnItems":items})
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
                        && env.distribution.eq_ignore_ascii_case(&c.config.distribution)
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

    pub(super) fn local_claude_home() -> anyhow::Result<PathBuf> {
        if let Some(custom) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|value| !value.is_empty())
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
        let mut saved = self.saved.lock().await;
        self.saved.suppress_drop_publish();
        saved.conversations.begin();
        let value = match change(&mut saved) {
            Ok(value) => value,
            Err(failure) => {
                saved.conversations.rollback();
                return Err(failure);
            }
        };
        match self.write_locked(&mut saved).await {
            Ok(()) => {
                saved.conversations.commit();
                self.saved.publish(&saved);
                Ok(value)
            }
            Err((failure, marks)) => {
                saved.conversations.rollback();
                if let Some(marks) = marks {
                    // 文件可能已部分写入：回滚后仍把它们标为落盘状态未知，下次一定重写。
                    saved.finish(&marks, false);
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
        let mut saved = self.saved.lock().await;
        self.saved.suppress_drop_publish();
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
        match self.write_locked(&mut saved).await {
            Ok(()) => {
                saved.conversations.commit();
                self.saved.publish(&saved);
                Ok((value, true))
            }
            Err((failure, marks)) => {
                saved.conversations.rollback();
                if let Some(marks) = marks {
                    saved.finish(&marks, false);
                }
                Err(failure)
            }
        }
    }

    /// 已持有 `saved` 锁、没有回滚需求的调用方（旧版逐帧写入）使用；失败只把落盘状态标为未知并返回错误。
    async fn persist_locked(&self, saved: &mut Saved) -> anyhow::Result<()> {
        self.saved.suppress_drop_publish();
        match self.write_locked(saved).await {
            Ok(()) => {
                self.saved.publish(saved);
                Ok(())
            }
            Err((failure, marks)) => {
                if let Some(marks) = marks {
                    saved.finish(&marks, false);
                }
                Err(failure)
            }
        }
    }

    /// 写出当前持久修改触碰的会话。调用时必须持有 `saved` 锁，并等写入完成才返回。
    async fn write_locked(
        &self,
        saved: &mut Saved,
    ) -> Result<(), (anyhow::Error, Option<store::Marks>)> {
        let touched = saved.conversations.touched_ids();
        let prepared = saved
            .prepare(&self.directory, Some(&touched))
            .map_err(|failure| (failure, None))?;
        let Some(prepared) = prepared else {
            return Ok(());
        };
        let outcome = match self.writer.submit(prepared.files).await {
            Ok(outcome) => outcome,
            Err(_) => Err(anyhow::anyhow!("Claude 会话存档写入任务已退出")),
        };
        match outcome {
            Ok(()) => {
                saved.finish(&prepared.marks, true);
                Ok(())
            }
            Err(failure) => Err((failure, Some(prepared.marks))),
        }
    }

    /// 只改内存、合并落盘：用于来自原生快照的内容（正文、状态、用量），它们可由原生日志重建。
    /// 闭包必须先完成所有可能失败的步骤再修改状态——这里没有回滚副本，失败不会撤销已做的修改。
    async fn change_lazy<T>(
        &self,
        change: impl FnOnce(&mut Saved) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let mut saved = self.saved.lock().await;
        self.saved.suppress_drop_publish();
        let value = change(&mut saved)?;
        self.saved.publish(&saved);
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
        let started = Instant::now();
        let (receiver, marks) = {
            let mut saved = self.saved.lock().await;
            self.saved.suppress_drop_publish();
            let Some(prepared) = saved.prepare(&self.directory, None)? else {
                return Ok(());
            };
            // 在锁内提交写入顺序，锁外等待完成；等待期间其他请求照常读写。
            (self.writer.submit(prepared.files), prepared.marks)
        };
        let outcome = match receiver.await {
            Ok(outcome) => outcome,
            Err(_) => Err(anyhow::anyhow!("Claude 会话存档写入任务已退出")),
        };
        {
            let mut saved = self.saved.lock().await;
            self.saved.suppress_drop_publish();
            saved.finish(&marks, outcome.is_ok());
        }
        self.flush_cost_ms.store(
            started.elapsed().as_millis().min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
        outcome
    }

    fn publish(&self, event: Value) {
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.publish_backend_event("claude", event);
        }
    }

    async fn conversation(&self, id: &str) -> anyhow::Result<Conversation> {
        if self.deletions.confirmed_thread(id) { return Err(error(404, "Claude 会话已永久删除")); }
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
        };
        if config.is_local() {
            // 本机 Windows Claude 不依赖 WSL / Python：使用进程内 Rust 原生发现与历史读取器复用同一控制信道。
            let (writer, reader) =
                local::discovery::spawn_local_discovery(config.executable.clone())?;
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
        command.args(["-u", &linux_path, "--cli", &config.executable, "--discover"]);
        self.launch(&probe, command, Some(json!({}))).await
    }

    /// 慢通道读取器：专用于每 10 秒的全量目录发现扫描（`discover_in`）。
    async fn native_discovery_reader(
        self: &Arc<Self>,
        config: &WslConfig,
    ) -> anyhow::Result<Arc<Process>> {
        // 配置仅来自服务端检测或已保存会话；按实例缓存读取器，不能复用另一发行版的进程。
        let state = self.discovery_state(config).await?;
        let mut state = state.lock().await;
        if state.config.as_ref() != Some(config) {
            state.config = Some(config.clone());
            state.process = None;
            state.checked = None;
        }
        if let Some(process) = state
            .process
            .as_ref()
            .filter(|process| process.channel.live.load(Ordering::Acquire))
        {
            return Ok(process.clone());
        }
        let process = self.spawn_native_reader_process(config).await?;
        state.process = Some(process.clone());
        Ok(process)
    }

    /// 快通道读取器：专用于单会话 `read_history`、`holders`、`release_holders`、子代理与指标回填，
    /// 与全量 `discover` 目录扫描物理隔离在不同 Python 进程中，消除后台扫描卡死用户切会话。
    async fn native_fast_reader(
        self: &Arc<Self>,
        config: &WslConfig,
    ) -> anyhow::Result<Arc<Process>> {
        #[cfg(test)]
        {
            // 兼容既有单元测试向 discovery_state 注入的 mock 读取进程。
            if let Ok(disc_state) = self.discovery_state(config).await {
                let disc = disc_state.lock().await;
                if disc.config.as_ref() == Some(config)
                    && let Some(process) = disc
                        .process
                        .as_ref()
                        .filter(|p| p.channel.live.load(Ordering::Acquire))
                {
                    return Ok(process.clone());
                }
            }
        }
        let state = self.fast_reader_state(config).await?;
        let mut state = state.lock().await;
        if state.config.as_ref() != Some(config) {
            state.config = Some(config.clone());
            state.process = None;
        }
        if let Some(process) = state
            .process
            .as_ref()
            .filter(|process| process.channel.live.load(Ordering::Acquire))
        {
            return Ok(process.clone());
        }
        let process = self.spawn_native_reader_process(config).await?;
        state.process = Some(process.clone());
        Ok(process)
    }

    pub async fn discover(self: &Arc<Self>, sidebar: &Value) -> anyhow::Result<()> {
        let config = self.config()?;
        self.discover_in(&config, sidebar).await
    }

    pub async fn discover_in(
        self: &Arc<Self>,
        config: &WslConfig,
        sidebar: &Value,
    ) -> anyhow::Result<()> {
        let lock = self
            .lock(&format!("native-discovery:{}", config.instance_id()))
            .await;
        let guard = lock.lock_owned().await;
        let discovery_state = self.discovery_state(config).await?;
        {
            let state = discovery_state.lock().await;
            if state.config.as_ref() == Some(config)
                && state
                    .checked
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(10))
            {
                return Ok(());
            }
        }
        // 将 10s 冷却写入、WSL 发现读取器启动、discover 扫描、水位推进（register_native_sessions）与已打开会话补读
        // 统一放入持有发现串行锁的不可取消任务：既避免 rpcCancel 提前毒化 10s 冷却并腰斩冷启读取器，
        // 也防止水位推进后被取消截断导致已打开会话永久跳过补读。
        let service = self.clone();
        let config_owned = config.clone();
        let sidebar_owned = sidebar.clone();
        tokio::spawn(async move {
            let _guard = guard;
            {
                let mut state = discovery_state.lock().await;
                if state.config.as_ref() != Some(&config_owned) {
                    state.process = None;
                    state.config = Some(config_owned.clone());
                }
                // 用户要求普通列表高频刷新不能反复扫描：同一显式 WSL 最多十秒发现一次，失败也按相同间隔退避。
                state.checked = Some(Instant::now());
            }
            let process = service.native_discovery_reader(&config_owned).await?;
            let result = process.control(json!({"subtype":"discover"}), None).await?;
            let rows = result["sessions"]
                .as_array()
                .context("Claude 原生发现返回格式无效")?;
            // 并发首次打开中的发现会话虽尚未写回 turns，但其会话锁已处于占用态：
            // 将其一并纳入 opened，待首开旧读释放锁后按 bypass_recent_dedup=true 补读 >= T2，防漏同步。
            let busy_ids: std::collections::HashSet<String> = {
                let locks = service.locks.lock().await;
                locks
                    .iter()
                    .filter_map(|(k, m)| m.try_lock().is_err().then(|| k.clone()))
                    .collect()
            };
            // 用户要求首次网页发送前也同步 CLI 后续内容；只在原生正文时间/状态变化时补读已打开会话，避免轮询重发旧快照。
            let mut opened: Vec<_> = service
                .saved
                .read_snapshot()
                .values()
                .filter(|c| {
                    c.config.instance_id() == config_owned.instance_id()
                        && c.discovered
                        && !c.deleted
                        && (!c.turns.is_empty() || busy_ids.contains(&c.id))
                        && rows.iter().any(|row| {
                            row["nativeId"] == c.native_id
                                && (row["updatedAt"].as_u64().unwrap_or(0) > c.updated_at
                                    || row["nativeStatus"] != c.native_status)
                        })
                })
                .map(|c| c.id.clone())
                .collect();
            service
                .register_native_sessions(&config_owned, rows, &sidebar_owned)
                .await?;
            opened.extend(
                service
                    .saved
                    .read_snapshot()
                    .values()
                    .filter(|c| {
                        c.config.instance_id() == config_owned.instance_id()
                            && c.discovered
                            && !c.deleted
                            && c.native_title.is_empty()
                            && c.turns.is_empty()
                    })
                    .map(|c| c.id.clone()),
            );
            for id in opened {
                // 发现结果已确认磁盘时间/状态变化并推进了水位：持会话锁后强制绕过 1500ms 读去重缓存，
                // 彻底消除锁外 remove 与并发旧读回写 discovered_synced_at 之间的 TOCTOU。
                let _ = service.sync_discovered_inner(&id, None, true, true).await;
            }
            Ok::<(), anyhow::Error>(())
        })
        .await
        .context("Claude 原生发现提交任务异常")?
    }

    async fn register_native_sessions(
        &self,
        config: &WslConfig,
        rows: &[Value],
        sidebar: &Value,
    ) -> anyhow::Result<()> {
        let connected: std::collections::HashSet<_> = self
            .processes
            .lock()
            .await
            .iter()
            .filter(|(_, process)| process.channel.live.load(Ordering::Acquire))
            .map(|(id, _)| id.clone())
            .collect();
        // 发现结果可由原生会话列表重建，所以只改内存并合并落盘；同一显式 WSL 每十秒才发现一次，
        // 未变化的会话不记入改动，避免每次发现都重写存档。确有变化时统一 `touch`。
        let mut saved = self.saved.lock().await;
        let mut changed = false;
        let mut inserted = false;
        for row in rows {
            let Some(native) = row["nativeId"]
                .as_str()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
            else {
                continue;
            };
            let Some(linux_cwd) = row["cwd"].as_str().filter(|cwd| {
                if config.is_local() {
                    !cwd.is_empty() && !cwd.contains('\0') && Path::new(cwd).is_absolute()
                } else {
                    cwd.starts_with('/')
                }
            }) else {
                continue;
            };
            if self.deletions.deleted(&config.instance_id(), native) { continue; }
            let (project_id, cwd) = native_project(sidebar, config, linux_cwd);
            let title = row["title"]
                .as_str()
                .filter(|title| !title.is_empty())
                .unwrap_or("Claude 会话");
            // 发行版+Linux 用户+原生 UUID 是登记键；删除墓碑也参与去重，不能靠再次扫描复活旧会话。
            let existing = saved
                .conversations
                .iter()
                .find(|(_, c)| {
                    c.native_id == native
                        && c.config
                            .distribution
                            .eq_ignore_ascii_case(&config.distribution)
                        && c.config.user == config.user
                })
                .map(|(existing_key, _)| existing_key.clone());
            if let Some(existing_key) = existing {
                let c = saved
                    .conversations
                    .get_mut_silent(&existing_key)
                    .expect("刚在会话表中找到的键");
                if c.deleted {
                    continue;
                }
                // 旧网页明确选择的“无项目”和手动标题必须保留；只有原生自动命名来源随目录补归属。
                if c.discovered
                    && !c.native_title.is_empty()
                    && c.project_id.is_null()
                    && !project_id.is_null()
                {
                    c.project_id = project_id;
                    c.cwd = cwd;
                    changed = true;
                }
                // 用户要求早期 print 登记也读取完整原生历史，保留原 web ID；不接管仍连接或执行中的进程。
                if !c.shared && !c.active() && !connected.contains(&c.id) {
                    c.shared = true;
                    c.resumed = true;
                    c.discovered = true;
                    c.turns.clear();
                    changed = true;
                }
                if c.discovered {
                    let automatic_title = !c.native_title.is_empty();
                    if automatic_title && c.title == c.native_title && c.title != title {
                        c.title = title.into();
                        changed = true;
                    }
                    if automatic_title && c.native_title != title {
                        c.native_title = title.into();
                        changed = true;
                    }
                    let at = row["updatedAt"].as_u64().unwrap_or(0);
                    if at > c.updated_at {
                        c.updated_at = at;
                        changed = true;
                    }
                    for (target, key) in [(&mut c.model, "model"), (&mut c.effort, "effort")] {
                        if let Some(value) = row[key].as_str().filter(|value| !value.is_empty())
                            && target.as_str() != value
                        {
                            *target = value.into();
                            changed = true;
                        }
                    }
                    if row["nativeStatus"].is_object() && c.native_status != row["nativeStatus"] {
                        c.native_status = row["nativeStatus"].clone();
                        changed = true;
                    }
                }
                continue;
            }
            let c = Conversation {
                backend: claude_backend(),
                id: format!("claude-{}", uuid::Uuid::new_v4()),
                native_id: native.into(),
                project_id,
                cwd,
                linux_cwd: linux_cwd.into(),
                config: config.clone(),
                title: title.into(),
                model: row["model"].as_str().unwrap_or("").into(),
                effort: row["effort"].as_str().unwrap_or("").into(),
                permission_mode: None,
                permission_revision: 0,
                created_at: row["createdAt"].as_u64().unwrap_or(0),
                updated_at: row["updatedAt"].as_u64().unwrap_or(0),
                pinned: false,
                unread: false,
                deleted: false,
                resumed: true,
                turns: Turns::default(),
                last_turn_status: String::new(),
                shared: true,
                    native_status: row["nativeStatus"].clone(),
                token_usage: Value::Null,
                native_control: Value::Null,
                native_clients: BTreeMap::new(),
                queued_messages: vec![],
                remote_queue: RemoteQueue::default(),
                live_preview: None,
                compaction_anchor: None,
                discovered: true,
                native_title: title.into(),
                native_history_head: String::new(),
                spent_requests: BTreeMap::new(),
            compaction_model_restore: None,
            };
            saved.conversations.insert(c.id.clone(), c);
            changed = true;
            inserted = true;
        }
        if changed {
            saved.conversations.touch();
            drop(saved);
            if inserted {
                // 新会话的网页 ID 是随机生成的，崩溃后重新发现会换一个 ID，已打开的页面和书签会失效，所以立即落盘；
                // 放在独立不可取消任务中执行，避免 /api/read/sidebar 被 rpcCancel 中止时丢失本次落盘与失败重排。
                if let Some(service) = self.weak.upgrade() {
                    let _ = tokio::spawn(async move {
                        service.flush_or_retry_later().await;
                    })
                    .await;
                } else {
                    self.flush_or_retry_later().await;
                }
            } else {
                self.schedule_flush();
            }
        }
        Ok(())
    }

    /// 会话有尚未确认的原生命令（目标、压缩）：读取时需要补读原生记录来核对。
    fn has_pending_native_control(c: &Conversation) -> bool {
        c.native_control["commands"]
            .as_array()
            .is_some_and(|commands| {
                commands.iter().any(|command| {
                    matches!(
                        command["state"].as_str(),
                        Some("pending" | "running" | "unknown")
                    )
                })
            })
    }

    /// 读取前是否需要补读原生历史：只有发现项或有待确认原生命令、且本程序没有接入这个会话时才需要。
    async fn needs_discovery_sync(&self, id: &str) -> anyhow::Result<bool> {
        let wanted = {
            let conversations = self.saved.read_snapshot();
            let c = conversations
                .get(id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Claude 会话不存在或已删除"))?;
            c.discovered || Self::has_pending_native_control(c)
        };
        Ok(wanted
            && !self
                .processes
                .lock()
                .await
                .get(id)
                .is_some_and(|p| p.channel.live.load(Ordering::Acquire)))
    }

    async fn sync_discovered(
        self: &Arc<Self>,
        id: &str,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<()> {
        self.sync_discovered_inner(id, authorization, true, false).await
    }

    async fn sync_discovered_inner(
        self: &Arc<Self>,
        id: &str,
        authorization: Option<&HarnessAuthorization>,
        clear_unread_on_missing: bool,
        bypass_recent_dedup: bool,
    ) -> anyhow::Result<()> {
        // 用户要求缩短操作等待：多数读取（会话已由本程序接入，或本来就不是发现项）不需要补读，
        // 不能为了做这个判断而排在可能持续数十秒的发送、停止之后；确实要补读时才取会话锁并重新判断。
        if !self.needs_discovery_sync(id).await? {
            return Ok(());
        }
        let lock = self.lock(id).await;
        let guard = lock.lock_owned().await;
        let c = self.conversation(id).await?;
        let pending_control = Self::has_pending_native_control(&c);
        if (!c.discovered && !pending_control)
            || self
                .processes
                .lock()
                .await
                .get(id)
                .is_some_and(|p| p.channel.live.load(Ordering::Acquire))
        {
            return Ok(());
        }
        // 切换会话时前端并发请求 /api/read/thread 与 /api/read/history，两者会在 self.lock(id) 上先后进入此处；
        // 1500ms 内刚成功同步且无待确认原生控制指令时直接复用最新快照，避免对同一大 JSONL 连做两次全量传输与投影。
        if !bypass_recent_dedup
            && !pending_control
            && !c.turns.is_empty()
            && self
                .discovered_synced_at
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(id)
                .is_some_and(|at| at.elapsed() < Duration::from_millis(1500))
        {
            return Ok(());
        }
        // 已通过去重判定准备重新同步（含 bypass_recent_dedup=true）：先在持锁状态下作废旧时间戳，
        // 覆盖 native_fast_reader / read_history / apply_shared_snapshot 失败或取消的全部路径。
        self.discovered_synced_at
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let process = self.native_fast_reader(&c.config).await?;
        let mut pending = c.queued_messages.clone();
        pending.extend(c.remote_queue.native_intents());
        let result = process
            .control(
                json!({"subtype":"read_history","native_id":c.native_id,
            "clients":c.native_clients,"pending":pending,"model":c.model,"native_control":c.native_control}),
                None,
            )
            .await;
        let frame = match result {
            Ok(frame) => frame,
            Err(failure) => {
                self.discovered_synced_at
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(id);
                // 后台命名等只读调用传入 clear_unread_on_missing = false，避免绕过权限校验静默清除未读。
                if clear_unread_on_missing {
                    self.clear_missing_history_unread(&c, &failure, authorization)
                        .await?;
                }
                return Err(failure);
            }
        };
        // 初次导入的旧历史不置未读；之后真正新增正文仍沿用已有判断。稳定代次使重启/重复读取不会回弹未读。
        // 拿到原生快照后的整段提交（内存投影、回退落盘、requests 同步、事件广播与同步时间戳）在独立不可取消任务中
        // 连同会话锁一起原子完成，防止 Read-Over-WS 的 rpcCancel 在中途截断导致事件/落盘永久丢失。
        let service = self.clone();
        let id_owned = id.to_owned();
        let generation = format!("native-history-{}", c.native_id);
        let track_unread = !c.turns.is_empty();
        tokio::spawn(async move {
            let _guard = guard;
            let applied = service
                .apply_shared_snapshot(&id_owned, &generation, &frame, json!({}), track_unread)
                .await;
            if applied.is_ok() {
                let mut synced = service
                    .discovered_synced_at
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if synced.len() >= 256 && !synced.contains_key(&id_owned) {
                    synced.retain(|_, at| at.elapsed() < Duration::from_secs(5));
                    if synced.len() >= 256 {
                        synced.clear();
                    }
                }
                synced.insert(id_owned, Instant::now());
            }
            applied
        })
        .await
        .context("Claude 发现会话快照提交任务异常")?
    }

    async fn clear_missing_history_unread(
        &self,
        observed: &Conversation,
        failure: &anyhow::Error,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<()> {
        // 用户要求此类无有效原生历史的会话也消除未读；只匹配读取器明确回报的缺失历史错误，超时、断网等错误仍保留未读。
        // 本机文案与 `claude_local/discovery.rs::LocalNativeDiscovery::refresh_native` 强联动。
        if !observed.unread
            || !failure.downcast_ref::<ApiError>().is_some_and(|failure| {
                failure.code == 503
                    && matches!(
                        failure.message.as_str(),
                        "Claude 控制请求失败：指定 WSL 内没有该原生会话的有效历史"
                            | "Claude 控制请求失败：本机 Claude 内没有该原生会话的有效历史"
                    )
            })
        {
            return Ok(());
        }
        // 本机读取按本机身份确认已读，不受远程只读开关影响；只读或已撤销的远程身份仍不能修改未读。
        if let Some(authorization) = authorization {
            if authorization
                .controller
                .authorization(authorization.device.clone(), Some("markRead"))
                .check()
                .await
                .is_err()
            {
                return Ok(());
            }
        } else if let Some(controller) = self.controller.get().and_then(Weak::upgrade)
            && controller.access_policy.read().unwrap().read_only
        {
            return Ok(());
        }
        // 只读路径可能被 Read-Over-WS 的 rpcCancel 中止；把持锁落盘段连同 remote/sidebarChanged 广播
        // 放到同一独立不可取消任务中原子收尾，保证 ClaudeSavedGuard 完整执行且未读消除事件不丢失。
        if let Some(service) = self.weak.upgrade() {
            let observed_snapshot = observed.clone();
            tokio::spawn(async move {
                let acknowledged = service
                    .change(|saved| {
                        let unchanged = saved
                            .conversations
                            .get(&observed_snapshot.id)
                            .is_some_and(|current| {
                                !current.deleted
                                    && current.unread
                                    && current.native_id == observed_snapshot.native_id
                                    && current.config == observed_snapshot.config
                                    && current.updated_at == observed_snapshot.updated_at
                                    && current.turns == observed_snapshot.turns
                            });
                        // 只确认本次读取所见的内容；较早失败不能消除读取期间新到达回复的未读标记。
                        if !unchanged {
                            return Ok(false);
                        }
                        saved.conversations.get_mut(&observed_snapshot.id).unwrap().unread = false;
                        Ok(true)
                    })
                    .await?;
                if acknowledged {
                    service.publish(json!({"method":"remote/sidebarChanged","params":{"threadId":observed_snapshot.id}}));
                }
                Ok::<(), anyhow::Error>(())
            })
            .await
            .context("Claude 已读同步任务异常")??;
        }
        Ok(())
    }

    pub async fn merge_sidebar(self: &Arc<Self>, sidebar: &mut Value) {
        let ids: Vec<_> = self
            .config()
            .ok()
            .map(|config| config.instance_id())
            .into_iter()
            .collect();
        self.merge_sidebar_instances(sidebar, Some(&ids)).await;
    }

    /// 供 `clearRecentPriority` 使用的纯内存轻量投影：仅读取命中 `requested` 的已保存会话与挂起请求，
    /// 不触发 WSL/本机原生发现（`discover_in`）或外部进程占用扫描（`external_writers_for_sidebar`），
    /// 因为 `recent_priority::clearable` 仅依赖空闲/已读/异常/等待状态，不读取 `externalWriter`。
    pub async fn priority_clear_rows(
        &self,
        enabled: Option<&[String]>,
        requested: &std::collections::HashSet<&str>,
    ) -> Vec<Value> {
        if !requested.iter().any(|id| Self::owns_id(id)) {
            return Vec::new();
        }
        let rows: Vec<Value> = {
            let conversations = self.saved.read_snapshot();
            conversations
                .values()
                .filter(|c| {
                    requested.contains(c.id.as_str())
                        && !c.deleted
                        && !self.deletions.deleted(&c.config.instance_id(), &c.native_id)
                        && enabled.is_none_or(|ids| ids.contains(&c.config.instance_id()))
                })
                .map(Conversation::view)
                .collect()
        };
        if rows.is_empty() {
            return rows;
        }
        let waiting: HashMap<String, Vec<Value>> = self
            .requests
            .lock()
            .await
            .iter()
            .filter(|(id, requests)| requested.contains(id.as_str()) && !requests.is_empty())
            .map(|(id, requests)| {
                (
                    id.clone(),
                    requests
                        .values()
                        .map(|request| json!({"method":request["method"]}))
                        .collect(),
                )
            })
            .collect();
        rows.into_iter()
            .map(|mut row| {
                let row_requests = waiting
                    .get(row["id"].as_str().unwrap_or(""))
                    .cloned()
                    .unwrap_or_default();
                apply_claude_waiting_requests(&mut row, row_requests);
                row
            })
            .collect()
    }

    pub async fn merge_sidebar_instances(self: &Arc<Self>, sidebar: &mut Value, enabled: Option<&[String]>) {
        // 先读取会话快照再紧接读取挂起请求，缩小两者间的状态竞态窗口；只投影请求方法，不把正文带入目录。
        let (rows, instances) = {
            let conversations = self.saved.read_snapshot();
            let mut instances = BTreeMap::<String, (WslConfig, Vec<String>)>::new();
            let rows: Vec<_> = conversations
                .values()
                .filter(|c| {
                    !c.deleted && !self.deletions.deleted(&c.config.instance_id(), &c.native_id)
                        && enabled.is_none_or(|ids| ids.contains(&c.config.instance_id()))
                })
                .map(|c| {
                    if c.resumed && uuid::Uuid::parse_str(&c.native_id).is_ok() {
                        instances.entry(c.config.instance_id()).or_insert_with(|| (c.config.clone(), Vec::new()))
                            .1.push(c.native_id.clone());
                    }
                    c.view()
                })
                .collect();
            (rows, instances)
        };
        let waiting: HashMap<String, Vec<Value>> = self.requests.lock().await.iter()
            .filter(|(_, requests)| !requests.is_empty())
            .map(|(id, requests)| (id.clone(), requests.values()
                .map(|request| json!({"method":request["method"]})).collect())).collect();
        let mut rows = rows;
        // 用户要求列表无需先打开正文即可显示占用；每实例批量只读核对，不持有会话存储锁等待 WSL。
        let mut ownership = HashMap::new();
        for (instance, (config, ids)) in instances {
            for chunk in ids.chunks(4096) {
                if let Ok(states) = self.external_writers_for_sidebar(&config, chunk).await {
                    ownership.extend(states.into_iter().map(|(id, held)| ((instance.clone(), id), held)));
                }
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row["updatedAt"].as_u64().unwrap_or(0)));
        for mut row in rows {
            row["externalWriter"] = json!(ownership.get(&(
                row["instanceId"].as_str().unwrap_or("").to_owned(),
                row["nativeId"].as_str().unwrap_or("").to_owned(),
            )));
            let row_requests = waiting.get(row["id"].as_str().unwrap_or("")).cloned().unwrap_or_default();
            apply_claude_waiting_requests(&mut row, row_requests);
            // 用户要求共享 App 添加的项目；历史 Claude 记录中的 App 项目 ID 映射到同一目录的原生 ID。
            if let Some(project) =
                sidebar["projects"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|project| {
                        ["id", "desktopProjectId", "serverProjectId"]
                            .iter()
                            .any(|key| {
                                row["projectId"].is_string() && project[*key] == row["projectId"]
                            })
                    })
            {
                row["projectId"] = project["id"].clone();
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
                // 用户要求共享 Codex 项目及其原 ID；不根据 WSL 路径生成另一份项目。
                threads.push(row);
            }
        }
    }

    pub async fn naming_context(
        self: &Arc<Self>,
        id: &str,
        initial: bool,
        sync: bool,
    ) -> anyhow::Result<Value> {
        anyhow::ensure!(!Self::is_subagent_id(id), "子智能体会话不参与自动命名");
        let mut c = self.conversation(id).await?;
        // 仅在允许同步且需要最新轮次（刷新模式或首次命名尚无首条文字）时按需只读补读磁盘历史；
        // unknown 核对（sync=false）直接读本地元数据，且绝不在此路径静默清除未读标记。
        if sync
            && (!initial || super::conversation_naming::first_user_message(&c.turns).is_none())
        {
            self.sync_discovered_inner(id, None, false, false).await?;
            c = self.conversation(id).await?;
        }
        let first = super::conversation_naming::first_user_message(&c.turns);
        let first_raw = super::conversation_naming::first_user_message_raw(&c.turns);
        let fallback = first
            .as_deref()
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(30)
            .collect::<String>();
        let eligible = c.native_title.is_empty()
            && (c.title.is_empty()
                || c.title == fallback
                || first_raw
                    .as_deref()
                    .or(first.as_deref())
                    .is_some_and(|raw| super::quote_refs::matches_default_title(&c.title, raw, 30)));
        let first_assistant_summary = if initial {
            super::conversation_naming::first_turn_assistant_summary(&c.turns)
        } else {
            None
        };
        let refresh = (!initial).then(|| {
            super::conversation_naming::refresh_context(
                &c.turns[c.turns.len().saturating_sub(8)..],
            )
        });
        Ok(json!({"title":c.title,"expectedName":c.title,
        "eligible":eligible,
        "titleSource":if eligible {"preview"} else if c.native_title.is_empty() && first.is_none() {"unknown"} else {"external"},
        "firstUserMessage":if initial { first } else { None },
        "firstUserMessageRaw": first_raw,
        "firstAssistantSummary":first_assistant_summary,
        "messages":refresh.as_ref().map(|ctx| ctx.turns.clone()).unwrap_or_default(),
        "contextStats":refresh.as_ref().map(|ctx| ctx.stats_json())}))
    }

    #[cfg(test)]
    pub async fn detail(self: &Arc<Self>, id: &str) -> anyhow::Result<Value> {
        self.detail_authorized(id, None).await
    }

    pub async fn detail_authorized(
        self: &Arc<Self>,
        id: &str,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return self.subagent_detail(id).await;
        }
        self.sync_discovered(id, authorization).await?;
        let c = self.conversation(id).await?;
        let mut thread = c.view();
        for (key, value) in c.queue_snapshot(&self.epoch).as_object().unwrap() {
            if key != "ok" && key != "threadId" {
                thread[key] = value.clone();
            }
        }
        // 克隆请求列表后立即释放 self.requests 锁，严禁跨越后续 WSL 异步占用检测持锁。
        let req_list: Vec<Value> = {
            let requests = self.requests.lock().await;
            requests
                .get(id)
                .map(|r| r.values().cloned().collect::<Vec<_>>())
                .unwrap_or_default()
        };
        apply_claude_waiting_requests(&mut thread, req_list);
        thread["requestsKnown"] = json!(true);
        thread["requestsEpoch"] = json!(self.epoch);
        thread["requestsRevision"] = json!(self.request_revision.load(Ordering::Acquire));
        // 按与 displayed_turn() 一致的可见条目谓词过滤（不含瞬态 live_preview）构造历史校验指纹，
        // 避免隐藏控制类 claudeTaskNotification 引发假阴性误重拉。
        let latest_projected = c.turns.last().map(|turn| {
            let mut filtered = turn.clone();
            if let Some(items) = filtered["items"].as_array_mut() {
                items.retain(is_displayed_claude_item);
            }
            filtered
        });
        thread["historyFingerprint"] = crate::service_history::build_history_fingerprint(
            Some(c.turns.len()),
            latest_projected.as_ref(),
            false,
        );
        // 用户要求参考 Codex：会话被别的应用持有时输入区原位提示“已在另一个应用中打开”，并只读保护所有输入入口；
        // 草稿和排队消息不清理。核对失败（例如 WSL 暂时不可用）不能挡住历史读取，发送时会再次核对。
        let holders = self.external_holders(&c).await.unwrap_or_default();
        let held = !holders.is_empty();
        thread["externalWriter"] = json!(held);
        if held {
            thread["readOnly"] = json!(true);
            thread["readOnlyReason"] = json!("请先在那边关闭会话，才能在这里继续。");
            // 用户要求在提示旁提供“关闭其他占用”，并让人知道是什么在占用：只给进程类型和 PID，
            // 不含命令行、工作目录或环境；网页据此在确认弹窗里说明，也以该字段判断本会话支持关闭。
            thread["externalHolders"] = json!(
                holders
                    .iter()
                    .take(8)
                    .map(|holder| json!({
                        "pid": holder["pid"],
                        "kind": holder["kind"],
                        "entrypoint": holder["entrypoint"],
                    }))
                    .collect::<Vec<_>>()
            );
        }
        Ok(json!({"ok":true,"thread":thread,"nativeBridge":"claude"}))
    }

    pub async fn session_metrics(self: &Arc<Self>, id: &str) -> anyhow::Result<Value> {
        let backfill = {
            let conversations = self.saved.read_snapshot();
            let c = conversations
                .get(id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Claude 会话不存在"))?;
            // 空 turns 场景（如已发现但尚未打开历史，或 sidecar 缺失/损坏）不能因 `.all(...)` 空真直接跳过补读。
            let needs_backfill = c.shared
                && !c.native_id.is_empty()
                && (c.turns.is_empty() || c.turns.iter().any(|turn| turn["_metricsVersion"] != 2));
            if !needs_backfill {
                return Ok(c.metrics());
            }
            (
                c.config.clone(),
                c.native_id.clone(),
                c.native_clients.clone(),
                c.model.clone(),
            )
        };
        // 旧存档只在独立统计请求中按需补读一次当前 JSONL；不进入 thread/send 路径，不取得发送锁、不启动 Claude。
        let reader = self.native_fast_reader(&backfill.0).await?;
        let frame = reader
            .control(
                json!({"subtype":"read_history","native_id":backfill.1,
            "clients":backfill.2,"pending":[],"model":backfill.3}),
                None,
            )
            .await?;
        anyhow::ensure!(
            frame["native_id"] == backfill.1 && frame["messages"].is_array(),
            "Claude 统计原生身份不匹配"
        );
        let projected = project_shared_history(&frame, "metrics-readonly");
        let retired_requests = frame["retired_usage"]
            .as_array()
            .filter(|rows| !rows.is_empty())
            .map(|rows| {
                let mut ledger = json!({"_metricsRequests":{}});
                for usage in rows {
                    super::session_metrics::observe_claude(&mut ledger, usage);
                }
                ledger["_metricsRequests"].clone()
            });
        // 仅收录实际包含非空用量对象的轮次，避免 user 行已落盘但 assistant 用量未落盘的进行中轮次
        // 以 Value::Null 命中 by_id 并提前封顶 _metricsVersion = 2。
        let by_id: HashMap<_, _> = projected
            .iter()
            .filter_map(|turn| {
                let id = turn["id"].as_str()?;
                let requests = turn["_metricsRequests"].is_object().then(|| turn["_metricsRequests"].clone())?;
                Some((id, requests))
            })
            .collect();
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut_silent(id)
            .filter(|c| !c.deleted && c.native_id == backfill.1)
            .ok_or_else(|| error(404, "Claude 会话不存在"))?;
        // 补读期间原生快照或另一页可能已补齐数字，不能让较早的只读结果覆盖新统计。
        if !c.turns.is_empty() && c.turns.iter().all(|turn| turn["_metricsVersion"] == 2) {
            return Ok(c.metrics());
        }
        // 同步吸收本次只读补读中的 retired_usage 到内存 spent_requests（仅补全缺失或更大值，不改动正文与未读状态）。
        if let Some(retired) = retired_requests.as_ref().and_then(Value::as_object) {
            for (req_id, usage) in retired {
                merge_spent_request(&mut c.spent_requests, req_id, usage);
            }
        }
        if c.turns.is_empty() {
            // 正文尚未加载进内存时，直接基于只读投影与退役账本返回统计，不改写正文、未读或回执状态。
            let mut readonly_turns = projected;
            if !c.spent_requests.is_empty() {
                readonly_turns.push(json!({"_metricsRetired":true,"_metricsRequests":c.spent_requests}));
            }
            return Ok(super::session_metrics::with_cache_expiry(
                super::session_metrics::claude_at(&readonly_turns, c.active().then(now_ms)),
                &c.native_id,
            ));
        }
        let last_index = c.turns.len().saturating_sub(1);
        for (idx, turn) in c.turns.untracked().iter_mut().enumerate() {
            // 已为 v2 的轮次（包括正在流式写入的最新轮）直接跳过，避免滞后磁盘快照覆写实时统计。
            if turn["_metricsVersion"] == 2 {
                continue;
            }
            if let Some(requests) = turn["id"].as_str().and_then(|id| by_id.get(id)) {
                turn["_metricsRequests"] = requests.clone();
                turn["_metricsVersion"] = json!(2);
            } else {
                // 仅对执行中/待定轮次（或缺少状态的末轮）保持未封顶等待日志落盘；
                // 已终态（completed/failed/interrupted）的历史未命中旧轮封顶标记，杜绝 2 秒全量重读风暴。
                let still_pending = matches!(
                    turn["status"].as_str(),
                    Some("inProgress" | "pending" | "unknown")
                ) || (idx == last_index && turn["status"].is_null());
                if !still_pending {
                    turn["_metricsVersion"] = json!(2);
                }
            }
        }
        // 只补内存数字，不持久化整份正文、不发布历史更新，也不改变未读、执行或回执状态。
        Ok(c.metrics())
    }

    #[cfg(test)]
    pub async fn history(self: &Arc<Self>, payload: &Value) -> anyhow::Result<Value> {
        self.history_authorized(payload, None).await
    }

    pub async fn history_authorized(
        self: &Arc<Self>,
        payload: &Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Claude 会话 ID")?;
        if Self::is_subagent_id(id) {
            return self.subagent_history(payload).await;
        }
        self.sync_discovered(id, authorization).await?;
        let c = self.conversation(id).await?;
        // 与 Codex/Antigravity 一致支持按 turnId 返回 scope="items"，供重试失效图片重新向内存注册。
        if !payload["turnId"].is_null() {
            let turn_id = payload["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| error(400, "Claude 轮次标识无效"))?;
            if !payload["itemCursor"].is_null() {
                return Err(error(400, "Claude 消息分页游标无效"));
            }
            let turn = c
                .turns
                .iter()
                .find(|turn| turn["id"] == turn_id)
                .ok_or_else(|| error(404, "Claude 会话轮次不存在"))?;
            let items = c.displayed_turn(turn)["items"]
                .as_array()
                .cloned()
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
                "backend": "claude",
            }));
        }
        let end = match &payload["cursor"] {
            Value::Null => c.turns.len(),
            Value::String(value) => value
                .parse::<usize>()
                .ok()
                .filter(|n| *n <= c.turns.len())
                .ok_or_else(|| error(400, "Claude 历史游标无效"))?,
            _ => return Err(error(400, "Claude 历史游标无效")),
        };
        // 支持前端首屏按更轻分页（如 limit=4）拉取，未传 limit 保持默认 10 轮兼容旧调用与测试；非法值返回 400。
        let page_limit = crate::service_history::parse_history_page_limit(&payload["limit"], 10)
            .map_err(|msg| error(400, msg))?;
        let start = end.saturating_sub(page_limit);
        let turns: Vec<_> = c.turns[start..end]
            .iter()
            .rev()
            .map(|turn| c.displayed_turn(turn))
            .collect();
        Ok(json!({"ok":true,"threadId":id,"data":turns,
            // 用户要求修复中断假消息；HTTP 分页也提供完整有效 ID，旧缓存无需等待事件流才能退役错误轮次。
            "turnIds":c.turns.iter().map(|turn| &turn["id"]).collect::<Vec<_>>(),
            "nextCursor":if start == 0 {Value::Null} else {json!(start.to_string())},
            "transcriptEvents":[],"backend":"claude","sessionPlan":tools::session_plan(&c.turns)}))
    }

    pub async fn background_tasks(self:&Arc<Self>, action:&str, payload:&Value, auth:&HarnessAuthorization) -> anyhow::Result<Value> {
        let id=payload["threadId"].as_str().context("缺少会话标识")?;
        let detail=payload["taskId"].as_str();
        if action=="backgroundTaskRecords" { self.sync_discovered(id,Some(auth)).await?; }
        let c=self.conversation(id).await?;
        let process=self.processes.lock().await.get(id)
            .filter(|p|p.shared && p.channel.live.load(Ordering::Acquire)).cloned();
        let items=background_task_items(&c.native_status,now_ms());
        if action=="backgroundTasks" {
            return Ok(json!({"ok":true,"threadId":id,"items":if process.is_some(){items}else{Value::Null}}));
        }
        let mut rows=super::background_tasks::historical(&c.turns,detail);
        for receipt in c.native_status["taskReceipts"].as_array().into_iter().flatten() {
            let Some(task)=receipt["taskId"].as_str().filter(|t|detail.is_none_or(|d|d==*t)) else {continue};
            if receipt["confirmedBackground"]!=true && !rows.contains_key(task) {continue;}
            let Some(status)=super::background_tasks::terminal(&receipt["status"]) else {continue};
            let row=rows.entry(task.into()).or_insert_with(||super::background_tasks::describe(task,
                receipt["kind"].as_str().unwrap_or("task"),&receipt["name"]));
            if row["status"]!="failed" || status!="completed" {row["status"]=json!(status);}
            for field in ["name","startedAtMs","completedAtMs"] {
                if row[field].is_null() && !receipt[field].is_null() {row[field]=receipt[field].clone();}
            }
            if detail.is_some() && row["summary"].is_null() {row["summary"]=receipt["summary"].clone();}
            if detail.is_some() && receipt["output"].is_string() {
                row["output"]=receipt["output"].clone();row["outputKind"]=json!("final");
                row["outputTruncated"]=receipt["outputTruncated"].clone();
            }
            if detail.is_some() {
                row["outputPending"]=json!(receipt["outputPending"]==true && process.is_some());
                if receipt["outputError"].is_string(){row["outputError"]=receipt["outputError"].clone();}
            }
        }
        if let (Some(task),Some(proc),Some(active))=(detail,process.as_ref(),
            items.as_array().and_then(|items|items.iter().find(|row|row["id"]==payload["taskId"]))) {
            let row=rows.entry(task.into()).or_insert_with(||json!({}));
            for field in ["id","name","kind","status","startedAtMs","elapsedMs"] {
                row[field]=active[field].clone();
            }
            let run=active["runId"].as_str().unwrap_or_default();
            let token=format!("{}:{run}",proc.channel.generation);
            let allowed=!run.is_empty() && active["kind"]=="local_bash";
            row["stopRequested"]=json!(active["stopRequested"]==true);
            row["canStop"]=json!(allowed && active["stopRequested"]!=true && c.native_status["taskStopSupported"]==true);
            row["token"]=json!(token);
            if allowed {
                match proc.control(json!({"subtype":"get_task_output","task_id":task,"run_id":run}),None).await {
                    Ok(reply) if reply["output"].is_string() => {
                        row["output"]=reply["output"].clone(); row["outputKind"]=json!("live");
                        row["outputTruncated"]=reply["truncated"].clone();
                    }
                    Ok(_) => { row["canStop"]=json!(false); row["outputError"]=json!("原生 CLI 未返回任务输出"); }
                    Err(e) => { row["canStop"]=json!(false); row["outputError"]=json!(e.to_string()); }
                }
            }
        }
        Ok(super::background_tasks::result(id,rows.into_values().collect(),detail,None))
    }

    pub async fn queue(&self, id: &str) -> anyhow::Result<Value> {
        if let Some((parent, _)) = subagents::parse_id(id) {
            self.conversation(&parent).await?;
            return Ok(json!({"ok":true,"threadId":id,"queueEpoch":self.epoch,
                "queueRevision":0,"queuedMessages":[],"queuedEdits":[],"queuePaused":false}));
        }
        let conversation = self.conversation(id).await?;
        Ok(conversation.queue_snapshot(&self.epoch))
    }

    async fn spawn_stdio(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<Arc<Process>> {
        // 用户要求保持原生系统提示、MCP、Skills、Hooks 和权限；不传 bare、替代提示或跳过审批参数。
        let mut command = Self::cwd_command(&c.config, &c.linux_cwd)?;
        command.args([
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
        ]);
        if c.resumed {
            command.args(["--resume", &c.native_id]);
        } else {
            command.args(["--session-id", &c.native_id]);
        }
        if !c.id.is_empty()
            && let Some(mode) = c
                .permission_mode
                .as_deref()
                .filter(|mode| *mode != "configured")
        {
            let mode = supported_permission_mode(&c.config, mode).await?;
            command.args(["--permission-mode", &mode]);
            if mode == "bypassPermissions" {
                // 只有用户为此会话明确选择完全访问时，才允许原生 CLI 提供绕过审批能力。
                command.arg("--allow-dangerously-skip-permissions");
            }
        }
        self.launch(c, command, None).await
    }

    /// Claude Agent SDK 传输：由 WSL 内宿主持有的原版 CLI 经 stream-json 控制协议执行，
    /// 上层沿用共享连接端的帧协议（见 claude_sdk 模块）。
    ///
    /// 用户要求改用 Claude Agent SDK 对接，新版本不再有 daemon 后台任务和终端画面识别，也不兼容旧版本遗留的后台任务：
    /// 旧版 Elves 的后台任务仍持有会话时，按“已在另一个应用中打开”处理，既不迁移也不停止它们。
    async fn spawn(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<Arc<Process>> {
        self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
        let catalog = {
            let _stage = crate::send_timing::stage("claudeSpawnCatalogMs");
            let mut catalog = self.sdk_catalog(c).await?;
            catalog["permissionModes"] = json!(super::permissions::claude_modes(&c.config).await);
            catalog
        };
        // 用户要求别的应用持有会话时不能在这里继续：两个 CLI 写同一份记录会损坏历史。
        // 接回自己宿主里仍在执行的 CLI 不受影响（WSL 按脚本路径识别，本机按 `--claude-host` / 当前进程识别）。
        let backend: Arc<dyn sdk::Backend> = if c.config.is_local() {
            {
                let _stage = crate::send_timing::stage("claudeSpawnHolderCheckMs");
                self.ensure_not_held_elsewhere(c).await?;
            }
            Arc::new(sdk::LocalBackend {
                config: c.config.clone(),
                cwd: c.linux_cwd.clone(),
            })
        } else {
            let scripts = {
                let _stage = crate::send_timing::stage("claudeSpawnScriptsMs");
                self.sdk_scripts(&c.config).await?
            };
            {
                let _stage = crate::send_timing::stage("claudeSpawnHolderCheckMs");
                self.ensure_not_held_elsewhere(c).await?;
            }
            Arc::new(sdk::WslBackend {
                config: c.config.clone(),
                linux_cwd: c.linux_cwd.clone(),
                scripts,
            })
        };
        let (writer, reader) = sdk::connect(backend, &c.native_id, c.resumed);
        // 重启前仍在执行（或有后台任务）的会话：接回 WSL 内继续运行的宿主；空闲会话不启动 CLI。
        let attach = c.resumed
            && (c.active()
                || matches!(
                    c.native_status["tempo"].as_str(),
                    Some("active" | "blocked")
                )
                || c.native_status["background"].is_string());
        let _stage = crate::send_timing::stage("claudeSpawnLaunchIoMs");
        self.launch_io(c, writer, reader, None, None, Some(catalog), attach)
            .await
    }

    /// 宿主和读取器脚本写入数据目录并换算成该实例里的路径（每个实例只换算一次，脚本内容随程序版本固定）。
    async fn sdk_scripts(&self, config: &WslConfig) -> anyhow::Result<sdk::Scripts> {
        let key = config.instance_id();
        if let Some(scripts) = self.sdk_scripts.lock().await.get(&key) {
            return Ok(scripts.clone());
        }
        let scripts = sdk::install_scripts(&self.directory, config).await?;
        self.sdk_scripts.lock().await.insert(key, scripts.clone());
        Ok(scripts)
    }

    async fn own_holder_markers(&self, config: &WslConfig) -> anyhow::Result<Vec<String>> {
        if config.is_local() {
            return Ok(local::local_own_markers());
        }
        let scripts = self.sdk_scripts(config).await?;
        Ok(vec![scripts.host, scripts.reader])
    }

    /// 别的进程（用户终端里的 claude、旧版 Elves 的后台任务、其他应用的 SDK 宿主等）是否持有这个原生会话。
    /// 只读核对 CLI 的进程登记，不恢复会话、不抢占、不停止对方；本程序自己的宿主和 CLI 不算在内。
    async fn external_holders(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<Vec<Value>> {
        self.holders(c, true).await
    }

    async fn external_writers_for_sidebar(
        self: &Arc<Self>, config: &WslConfig, ids: &[String],
    ) -> anyhow::Result<HashMap<String, bool>> {
        #[cfg(test)]
        if self.test_skip_holders.load(Ordering::Relaxed) {
            return Ok(ids.iter().cloned().map(|id| (id, false)).collect());
        }
        let own = self.own_holder_markers(config).await?;
        let reader = self.native_fast_reader(config).await?;
        let response = reader.control(json!({
            "subtype":"holders", "native_ids":ids, "own":own
        }), None).await?;
        let states = response["externalWriters"].as_object().context("Claude 会话占用摘要格式无效")?;
        Ok(ids.iter().filter_map(|id| states.get(id).and_then(Value::as_bool)
            .map(|held| (id.clone(), held))).collect())
    }

    /// 登记为这个原生会话的全部 CLI 进程；`exclude_own` 为真时去掉 Elves 自己的宿主、CLI 和它们的子进程。
    async fn holders(
        self: &Arc<Self>,
        c: &Conversation,
        exclude_own: bool,
    ) -> anyhow::Result<Vec<Value>> {
        if c.deleted || uuid::Uuid::parse_str(&c.native_id).is_err() || !c.resumed {
            return Ok(Vec::new());
        }
        #[cfg(test)]
        if self.test_skip_holders.load(Ordering::Relaxed) {
            return Ok(Vec::new());
        }
        let own = if exclude_own {
            self.own_holder_markers(&c.config).await?
        } else {
            Vec::new()
        };
        let reader = self.native_fast_reader(&c.config).await?;
        let result = reader
            .control(
                json!({"subtype":"holders","native_id":c.native_id,"own":own}),
                None,
            )
            .await?;
        Ok(result["holders"].as_array().cloned().unwrap_or_default())
    }

    /// 用户在会话提示“已在另一个应用中打开”旁确认“关闭其他占用”后，结束别的进程对这个会话的持有：
    /// 用户终端里的 claude、旧版 Elves 的后台任务、其他应用的 SDK 宿主等。持有者由读取器重新枚举，
    /// 不信任页面给出的任何进程信息；Elves 自己的宿主和 CLI 不受影响，仍在执行的任务照常继续。
    /// 用户要求本机客户端、网页、PWA、手机和 Android 一样可用，这里不按设备区分；只读访问由 HTTP 入口统一拒绝。
    async fn release_external_holders(
        self: &Arc<Self>,
        c: &Conversation,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if c.deleted || uuid::Uuid::parse_str(&c.native_id).is_err() || !c.resumed {
            return Ok(json!({"ok":true,"threadId":c.id,"released":0}));
        }
        let own = self.own_holder_markers(&c.config).await?;
        let reader = self.native_fast_reader(&c.config).await?;
        let result = reader
            .control(
                json!({"subtype":"release_holders","native_id":c.native_id,"own":own}),
                Some(authorization),
            )
            .await?;
        let released = result["released"].as_array().map_or(0, Vec::len);
        let remaining = result["remaining"].as_array().map_or(0, Vec::len);
        let stop_failed = result["stopFailed"].as_array().map_or(0, Vec::len);
        diagnose_event(
            "claude.holders.release",
            json!({"native_id":c.native_id.chars().take(8).collect::<String>(),
                "released":released,"remaining":remaining,"stopFailed":stop_failed}),
        );
        if remaining > 0 {
            return Err(error(
                409,
                format!(
                    "仍有 {remaining} 个进程没有退出，未能关闭其他占用{}",
                    if stop_failed > 0 {
                        "（其中旧版后台任务未能通过 claude stop 停止）"
                    } else {
                        ""
                    }
                ),
            ));
        }
        Ok(json!({"ok":true,"threadId":c.id,"released":released}))
    }

    async fn ensure_not_held_elsewhere(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<()> {
        let holders = self
            .external_holders(c)
            .await
            .context("无法确认会话是否已在另一个应用中打开")?;
        if holders.is_empty() {
            return Ok(());
        }
        Err(error(409, HELD_ELSEWHERE))
    }

    /// 模型目录、命令目录仍由同一 WSL 的原生 CLI 初始化响应提供（探测进程不恢复会话、不发送模型消息）。
    /// 同一实例和项目目录五分钟内共用一次探测结果；用户要求缩短操作等待：过期的结果先继续使用并在后台重新探测，
    /// 发送和重连不再为了更新目录多等一次完整的 CLI 启动（实测冷启动一次 6–29 秒）。只有从未探测过才同步等待。
    async fn sdk_catalog(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<Value> {
        let key = format!("{}\n{}", c.config.instance_id(), c.linux_cwd);
        let cached = self.sdk_catalogs.lock().await.get(&key).cloned();
        match catalog_plan(cached.as_ref().map(|(at, _)| at.elapsed())) {
            CatalogPlan::Serve => return Ok(cached.unwrap().1),
            CatalogPlan::ServeAndRefresh => {
                self.refresh_sdk_catalog_in_background(c, key);
                return Ok(cached.unwrap().1);
            }
            CatalogPlan::Probe => {}
        }
        let gate = self.lock(&format!("sdk-catalog:{key}")).await;
        let _serial = gate.lock().await;
        // 等锁期间别的调用可能已经探测完成。
        if let Some((_, catalog)) = self.sdk_catalogs.lock().await.get(&key) {
            return Ok(catalog.clone());
        }
        let epoch = self.catalog_epoch.load(Ordering::Acquire);
        let catalog = self.probe_sdk_catalog(c).await?;
        if self.catalog_epoch.load(Ordering::Acquire) == epoch {
            self.sdk_catalogs
                .lock()
                .await
                .insert(key, (Instant::now(), catalog.clone()));
        }
        Ok(catalog)
    }

    async fn probe_sdk_catalog(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<Value> {
        let probe = Conversation {
            id: String::new(),
            shared: false,
            resumed: false,
            native_id: uuid::Uuid::new_v4().to_string(),
            permission_mode: None,
            ..c.clone()
        };
        Ok(self.spawn_stdio(&probe).await?.initialization.clone())
    }

    /// 后台重新探测过期的目录；同一目录同时只探测一次，失败保留旧结果，下次使用时再试。
    fn refresh_sdk_catalog_in_background(self: &Arc<Self>, c: &Conversation, key: String) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (service, conversation) = (self.clone(), c.clone());
        runtime.spawn(async move {
            if !service
                .sdk_catalog_refreshing
                .lock()
                .await
                .insert(key.clone())
            {
                return;
            }
            let epoch = service.catalog_epoch.load(Ordering::Acquire);
            let probed = service.probe_sdk_catalog(&conversation).await;
            service.sdk_catalog_refreshing.lock().await.remove(&key);
            // 探测开始后实例配置被改写（保存 API 设置）：这份目录已过期，丢弃，下次启动会话时重新探测。
            if let Ok(catalog) = probed
                && service.catalog_epoch.load(Ordering::Acquire) == epoch
            {
                service
                    .sdk_catalogs
                    .lock()
                    .await
                    .insert(key, (Instant::now(), catalog));
            }
        });
    }

    async fn launch(
        self: &Arc<Self>,
        c: &Conversation,
        mut command: Command,
        shared_catalog: Option<Value>,
    ) -> anyhow::Result<Arc<Process>> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // 发现读取器和初始化探测进程都只属于本次 Harness 运行：继续使用 wsl() 的隐藏窗口和随 Harness 回收设置，
        // 不再像旧版共享会话那样脱离作业对象；执行中的 Claude 任务由 WSL 内的宿主保留，与这里无关。
        let mut child = command.spawn().with_context(|| {
            if c.config.is_local() {
                "无法启动本机 Claude CLI"
            } else {
                "无法启动指定 WSL 中的 Claude CLI"
            }
        })?;
        let stdin = child.stdin.take().context("Claude stdin 不可用")?;
        let stdout = child.stdout.take().context("Claude stdout 不可用")?;
        let stderr: Box<dyn AsyncRead + Send + Unpin> =
            Box::new(child.stderr.take().context("Claude stderr 不可用")?);
        self.launch_io(
            c,
            stdin,
            stdout,
            Some(stderr),
            Some(Box::new(child)),
            shared_catalog,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn launch_io(
        self: &Arc<Self>,
        c: &Conversation,
        stdin: impl AsyncWrite + Send + Unpin + 'static,
        stdout: impl AsyncRead + Send + Unpin + 'static,
        stderr: Option<Box<dyn AsyncRead + Send + Unpin>>,
        guard: Option<Box<dyn Send>>,
        shared_catalog: Option<Value>,
        attach: bool,
    ) -> anyhow::Result<Arc<Process>> {
        let (writer, _) = spawn_writer(stdin, WRITE_TIMEOUT);
        let channel = Arc::new(Channel {
            live: AtomicBool::new(true),
            generation: uuid::Uuid::new_v4().to_string(),
            pending: Mutex::new(HashMap::new()),
        });
        let read_channel = channel.clone();
        // 共享帧包含整段原生历史投影，与已有 64 MiB 会话存储上限一致；stdio 单消息仍为 16 MiB。
        let frame_limit = if shared_catalog.is_some() {
            MAX_SHARED_FRAME_BYTES
        } else {
            MAX_FRAME_BYTES
        };
        let weak = Arc::downgrade(self);
        let id = c.id.clone();
        if let Some(stderr) = stderr {
            let errors = Arc::new(Mutex::new(String::new()));
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    // stderr 只用于本次启动失败说明，不写包含用户配置或凭据的诊断日志。
                    let mut output = errors.lock().await;
                    if output.len() < 8192 {
                        output.push_str(&line);
                        output.push('\n');
                    }
                }
            });
        }
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let outcome: anyhow::Result<()> = async {
                loop {
                    line.clear();
                    // 每个 JSON 帧限长；不能让异常进程在换行前无限占用内存。
                    let size = tokio::io::AsyncReadExt::take(&mut reader, (frame_limit + 1) as u64)
                        .read_until(b'\n', &mut line)
                        .await?;
                    if size == 0 {
                        break;
                    }
                    anyhow::ensure!(size <= frame_limit, "Claude 输出帧超过大小限制");
                    let frame: Value =
                        serde_json::from_slice(&line).context("Claude 输出不是有效 JSON")?;
                    if frame["type"] == "control_response" {
                        let response = &frame["response"];
                        if let Some(id) = response["request_id"].as_str()
                            && let Some(sender) = read_channel.pending.lock().await.remove(id)
                        {
                            let result = if response["subtype"] == "success" {
                                Ok(response["response"].clone())
                            } else {
                                let message = format!(
                                    "Claude 控制请求失败：{}",
                                    response["error"].as_str().unwrap_or("原生请求失败")
                                );
                                let failure = ApiError::new(
                                    match response["code"].as_str() {
                                        Some(
                                            "EBUSY" | "EUNSUPPORTED" | "EDIALOGCHANGED" | "ESTALE"
                                            | "ESESSION" | "EQUESTIONCHANGED",
                                        ) => 409,
                                        Some("EINVAL" | "EIMAGE") => 400,
                                        Some("ENOENT") => 404,
                                        _ => 503,
                                    },
                                    message,
                                );
                                Err(if response["not_sent"] == true {
                                    failure.into()
                                } else {
                                    dispatched_unknown(failure).into()
                                })
                            };
                            let _ = sender.send(result);
                        }
                    } else if let Some(service) = weak.upgrade() {
                        service.ingest(&id, &read_channel.generation, frame).await?;
                    } else {
                        break;
                    }
                }
                Ok(())
            }
            .await;
            read_channel.live.store(false, Ordering::Release);
            let detail = outcome
                .err()
                .map(|e| e.to_string())
                .unwrap_or_else(|| "Claude 进程已退出，请检查新测试环境中的安装和登录".into());
            // CLI 的 stderr 可能包含配置内容；不把原文传到远程页面或写入通用读取失败日志。
            for (_, sender) in read_channel.pending.lock().await.drain() {
                let _ = sender.send(Err(
                    dispatched_unknown(ApiError::new(503, detail.clone())).into()
                ));
            }
            if let Some(service) = weak.upgrade() {
                let mut processes = service.processes.lock().await;
                if processes
                    .get(&id)
                    .is_some_and(|p| p.channel.generation == read_channel.generation)
                {
                    processes.remove(&id);
                }
                drop(processes);
                if let Ok(conversation) = service.conversation(&id).await
                    && !conversation.shared
                {
                    let _ = service
                        .finish(&id, Some(&detail), true, Some(&read_channel.generation))
                        .await;
                }
            }
        });
        let mut process = Process {
            _child: Mutex::new(guard),
            writer,
            channel,
            initialization: Value::Null,
            shared: shared_catalog.is_some(),
            stateless_reader: c.id.is_empty(),
            catalog_epoch: self.catalog_epoch.load(Ordering::Acquire),
        };
        process.initialization = process
            .control(if let Some(catalog) = shared_catalog {
                let mut pending = c.queued_messages.clone();
                pending.extend(c.remote_queue.native_intents());
                json!({"subtype":"initialize","catalog":catalog,"model":c.model,"effort":c.effort,
                    "permission_mode":c.permission_mode,"attach":attach,
                    "clients":c.native_clients,"pending":pending,"native_control":c.native_control})
            } else {json!({"subtype":"initialize"})}, None)
            .await?;
        // 触发式更新：会话或模型目录启动时原生 initialize 已返回所属 WSL 账号信息，顺带更新持久化账号档案并在缺失版本标签时按需补齐。
        self.observe_native_account_init(&c.config, &process.initialization)
            .await;
        Ok(Arc::new(process))
    }

    /// 实例的 API 设置等原生配置已改写：丢弃该实例全部模型目录缓存。
    /// 除 `metadata` 外还必须清掉 `sdk_catalogs`（会话启动时交给 CLI 宿主的目录，按“实例\n项目目录”缓存）：
    /// 它过期后仍会先返回旧结果，不清除则保存 API 设置后新启动的会话仍用旧模型列表，新增模型发送时被判为不在可用列表。
    /// 同时推进代数，使保存前已开始的探测与已启动的 CLI 进程不会再把旧目录写回共享缓存。
    pub async fn invalidate_models_cache(&self, instance_id: &str) {
        self.catalog_epoch.fetch_add(1, Ordering::AcqRel);
        self.metadata.lock().await.remove(instance_id);
        let prefix = format!("{instance_id}\n");
        self.sdk_catalogs
            .lock()
            .await
            .retain(|key, _| !key.starts_with(&prefix));
    }

    pub async fn models(self: &Arc<Self>, cwd: &str, force: bool) -> anyhow::Result<Value> {
        let config = self.config()?;
        self.models_in(config, cwd, force).await
    }

    pub async fn models_in(
        self: &Arc<Self>,
        config: WslConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<Value> {
        config.validate()?;
        // 用户要求同一类型实例共用模型目录；项目及会话不参与缓存键，刷新仍沿用五分钟有效期。
        let key = config.instance_id();
        let probe_lock = self.lock(&format!("models:{key}")).await;
        let _probe_guard = probe_lock.lock().await;
        if !force
            && let Some((at, data)) = self.metadata.lock().await.get(&key)
            && at.elapsed() < MODEL_CATALOG_TTL
        {
            return self.model_visibility(&key, data.clone()).await;
        }
        let epoch = self.catalog_epoch.load(Ordering::Acquire);
        let process = self.catalog_process(config, cwd).await?;
        let data = normalize_models(&process.initialization);
        anyhow::ensure!(
            data["data"].as_array().is_some_and(|m| !m.is_empty()),
            "Claude 未返回可用模型"
        );
        // 探测期间实例配置又被改写时，这次结果只返回给本次调用，不写入缓存，下一次读取重新探测。
        if self.catalog_epoch.load(Ordering::Acquire) == epoch {
            self.metadata
                .lock()
                .await
                .insert(key.clone(), (Instant::now(), data.clone()));
        }
        self.model_visibility(&key, data).await
    }

    async fn model_visibility(&self, instance: &str, catalog: Value) -> anyhow::Result<Value> {
        // 仅在目标 Claude 实例当前原生配置确为 API 模式时叠加 apiModels 显示名，
        // 切回账号登录后即使残留旧 apiModels 偏好也不覆盖账号原生目录。
        let environments = crate::preferences::detect(&self.directory, false).await;
        let is_api_mode = super::permissions::config_target(&environments, instance)
            .ok()
            .and_then(|target| super::permissions::read_file(&target.path).ok())
            .and_then(|(text, _)| crate::instance_settings::native_document("claude", &text).ok())
            .is_some_and(|doc| crate::instance_settings::is_claude_api_mode(&doc));
        // 模型能力仍来自同一 WSL CLI；展示偏好按请求时的实例重新叠加，不污染五分钟原生目录缓存。
        Ok(
            crate::instance_settings::decorate_claude_model_visibility_for_mode(
                &self.directory,
                instance,
                catalog,
                is_api_mode,
            )?,
        )
    }

    async fn catalog_process(
        self: &Arc<Self>,
        config: WslConfig,
        cwd: &str,
    ) -> anyhow::Result<Arc<Process>> {
        let c = Conversation {
            backend: claude_backend(),
            id: String::new(),
            native_id: uuid::Uuid::new_v4().to_string(),
            project_id: Value::Null,
            cwd: cwd.into(),
            linux_cwd: Self::linux_cwd(&config, cwd).await?,
            config,
            title: String::new(),
            model: String::new(),
            effort: String::new(),
            permission_mode: None,
            permission_revision: 0,
            created_at: now_ms(),
            updated_at: now_ms(),
            pinned: false,
            unread: false,
            deleted: false,
            resumed: false,
            turns: Turns::default(),
            last_turn_status: String::new(),
            shared: false,
            native_status: Value::Null,
            token_usage: Value::Null,
            native_control: Value::Null,
            native_clients: BTreeMap::new(),
            queued_messages: vec![],
            remote_queue: RemoteQueue::default(),
            live_preview: None,
            compaction_anchor: None,
            discovered: false,
            native_title: String::new(),
            native_history_head: String::new(),
            spent_requests: BTreeMap::new(),
            compaction_model_restore: None,
        };
        // 模型与 Skill 目录共用原生初始化方式；探测不恢复已有会话，不发送模型消息。
        self.spawn_stdio(&c).await
    }

    pub async fn session_models(
        self: &Arc<Self>,
        id: &str,
        include_available: bool,
        force: bool,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            let catalog = self.subagent_models(id).await?;
            return self.model_visibility(&self.instance_id(id).await?, catalog).await;
        }
        let c = self.conversation(id).await?;
        let key = c.config.instance_id();
        if let Some((at, data)) = self.metadata.lock().await.get(&key)
            && (!include_available || !force && at.elapsed() < MODEL_CATALOG_TTL)
        {
            // 浏览历史只复用实例目录，不启动 CLI；显式打开选择器时按相同有效期核对完整选项。
            return self.model_visibility(&key, data.clone()).await;
        }
        let process = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.channel.live.load(Ordering::Acquire))
            .cloned();
        if let Some(process) = process {
            let data = normalize_models(&process.initialization);
            if data["data"].as_array().is_some_and(|rows| !rows.is_empty()) {
                // 进程在实例配置（API 设置）改写之前启动时，它的目录仍是旧的：本会话继续按它自己的目录展示与校验，
                // 但不能写成实例共享目录，否则新建会话和设置页会在五分钟内读到已被替换的旧模型。
                if process.catalog_epoch == self.catalog_epoch.load(Ordering::Acquire) {
                    self.metadata
                        .lock()
                        .await
                        .insert(key.clone(), (Instant::now(), data.clone()));
                }
                return self.model_visibility(&key, data).await;
            }
        }
        if c.discovered && !include_available {
            // 浏览历史及自动刷新保持只读；完整选项仅在用户打开模型选择器时初始化同一实例的 CLI。
            let efforts: Vec<_> = (!c.effort.is_empty())
                .then(|| json!({"reasoningEffort":c.effort}))
                .into_iter()
                .collect();
            let rows: Vec<_> = (!c.model.is_empty())
                .then(|| {
                    json!({"id":c.model,"model":c.model,
                "displayName":c.model,"supportedReasoningEfforts":efforts})
                })
                .into_iter()
                .collect();
            return self.model_visibility(&key,
                json!({"ok":true,"backend":"claude","data":rows,"catalogComplete":false,
                "defaultModel":c.model,"defaultReasoningEffort":c.effort}),
            ).await;
        }
        // 历史与新建共用同一实例目录及默认值，当前模型/等级仍由各会话自身保存。
        self.models_in(c.config.clone(), &c.cwd, force).await
    }

    pub async fn project_trust(
        &self,
        config: WslConfig,
        cwd: &str,
        confirmed_path: Option<&str>,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        if confirmed_path.is_some() && authorization.is_none() {
            return Err(error(403, "确认目录信任需要当前写入授权"));
        }
        config.validate()?;
        let managed = cwd.is_empty();
        let directory = if managed {
            self.directory.join("claude-workspaces")
        } else {
            PathBuf::from(cwd)
        };
        let linux_cwd = Self::linux_cwd(
            &config,
            directory.to_str().context("Claude 项目目录编码无效")?,
        )
        .await?;
        if config.is_local() {
            if confirmed_path.is_some()
                && let Some(auth) = authorization
            {
                auth.check().await?;
            }
            let cwd_owned = linux_cwd.clone();
            let expected_owned = confirmed_path.map(str::to_owned);
            let mut result = tokio::time::timeout(
                Duration::from_secs(15),
                tokio::task::spawn_blocking(move || {
                    local::trust::inspect_or_confirm(
                        &cwd_owned,
                        managed,
                        expected_owned.as_deref(),
                    )
                }),
            )
            .await
            .map_err(|_| error(503, "目录信任检查超时，首条消息尚未发送"))?
            .map_err(|_| error(503, "目录信任检查失败，首条消息尚未发送"))?;
            if result["ok"] != true {
                return Err(error(
                    409,
                    "无法安全确认或保存 Claude 目录信任，首条消息尚未发送，请核对后重试",
                ));
            }
            result["instanceId"] = json!(config.instance_id());
            result["instanceLabel"] = json!(super::instances::label(
                "claude",
                &config.distribution,
                &config.user
            ));
            return Ok(result);
        }
        let script = self.directory.join("claude-project-trust.py");
        crate::settings::atomic_write(&script, include_bytes!("claude_project_trust.py"))?;
        let linux_script = Self::linux_cwd(
            &config,
            script.to_str().context("Claude 信任连接端路径编码无效")?,
        )
        .await?;
        let mut command = Self::wsl(&config)?;
        command.args(["--cd", &linux_cwd]);
        Self::wsl_login_exec(&mut command, "python3");
        command.args(["-u", &linux_script]);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("无法检查 Claude 项目目录信任，首条消息尚未发送")?;
        let (writer, _) = spawn_writer(
            child.stdin.take().context("目录信任连接不可用")?,
            WRITE_TIMEOUT,
        );
        let mut bytes = serde_json::to_vec(&json!({
            "cwd":linux_cwd,"managed":managed,
            "confirm":confirmed_path.is_some(),"expectedPath":confirmed_path
        }))?;
        bytes.push(b'\n');
        // 信任写入只由用户确认后的 create 携带；提交到所选实例前复核设备和当前策略。
        guarded_write(
            &writer,
            bytes,
            authorization.map(|value| value as &dyn crate::codex_service::ServiceDispatchGuard),
            WRITE_TIMEOUT,
        )
        .await
        .map_err(|_| error(503, "无法确认目录信任操作，首条消息尚未发送，请重试"))?;
        drop(writer);
        let output = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
            .await
            .map_err(|_| error(503, "目录信任检查超时，首条消息尚未发送"))??;
        if !output.status.success() || output.stdout.len() > 32 * 1024 {
            return Err(error(503, "目录信任检查失败，首条消息尚未发送"));
        }
        let mut result: Value = serde_json::from_slice(&output.stdout)
            .map_err(|_| error(503, "目录信任检查结果无效，首条消息尚未发送"))?;
        if result["ok"] != true {
            return Err(error(
                409,
                "无法安全确认或保存 Claude 目录信任，首条消息尚未发送，请核对后重试",
            ));
        }
        result["instanceId"] = json!(config.instance_id());
        result["instanceLabel"] = json!(super::instances::label(
            "claude",
            &config.distribution,
            &config.user
        ));
        Ok(result)
    }

    pub async fn create(
        self: &Arc<Self>,
        payload: &Value,
        cwd: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let config = self.config()?;
        self.create_in(config, payload, cwd, authorization).await
    }

    pub async fn create_in(
        self: &Arc<Self>,
        config: WslConfig,
        payload: &Value,
        cwd: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.accepting(),
            "远程服务正在关闭，Claude 首条消息尚未发送"
        );
        config.validate()?;
        crate::send_timing::set_cold_start(true);
        crate::send_timing::set_instance_id(&config.instance_id());
        if let Some(mode) = payload.get("permissionMode") {
            let _stage = crate::send_timing::stage("claudeValidatePermMs");
            let mode = super::permissions::validate_mode("claude", mode)?;
            if mode != "configured" {
                supported_permission_mode(&config, mode).await?;
            }
        }
        let goal = payload["goalMode"] == true;
        let content = if goal {
            native_controls::goal_argument(payload)?;
            vec![]
        } else {
            input_content_async(payload).await?
        };
        // 用户要求在远程页面确认目录信任；先检查/保存，再启动 CLI 或登记会话，拒绝和取消不留下空会话。
        if payload
            .get("trustProject")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err(error(400, "目录信任确认参数无效"));
        }
        let confirmed = if payload["trustProject"] == true {
            Some(
                payload["expectedProjectPath"]
                    .as_str()
                    .filter(|path| !path.is_empty() && path.len() <= 4096)
                    .ok_or_else(|| error(400, "缺少已确认的项目目录"))?,
            )
        } else {
            None
        };
        let trust = {
            let _stage = crate::send_timing::stage("claudeProjectTrustMs");
            self.project_trust(config.clone(), cwd, confirmed, Some(authorization))
                .await?
        };
        if trust["trusted"] != true {
            return Err(error(
                409,
                "项目目录尚未被 Claude 信任，请在远程页面确认信任后继续；首条消息尚未发送",
            ));
        }
        let native_id = uuid::Uuid::new_v4().to_string();
        let standalone;
        let cwd = if cwd.is_empty() {
            standalone = self.directory.join("claude-workspaces").join(&native_id);
            std::fs::create_dir_all(&standalone)?;
            standalone.to_str().context("无项目工作目录编码无效")?
        } else {
            cwd
        };
        let linux_cwd = {
            let _stage = crate::send_timing::stage("claudeLinuxCwdMs");
            Self::linux_cwd(&config, cwd).await?
        };
        let mut c = Conversation {
            backend: claude_backend(),
            id: format!("claude-{}", uuid::Uuid::new_v4()),
            native_id,
            project_id: payload["projectId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map_or(Value::Null, |s| json!(s)),
            cwd: cwd.into(),
            linux_cwd,
            config,
            // 用户要求附件路径与引用前缀不进入会话标题；含引用时取纯提问（空正文回退首条引用摘要）。
            title: super::queue_input::title_prompt(payload)
                .as_str()
                .filter(|text| !text.trim().is_empty())
                .unwrap_or("Claude 会话")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(30)
                .collect(),
            model: String::new(),
            effort: String::new(),
            permission_mode: payload
                .get("permissionMode")
                .and_then(Value::as_str)
                .map(str::to_owned),
            permission_revision: u64::from(payload.get("permissionMode").is_some()),
            created_at: now_ms(),
            updated_at: now_ms(),
            pinned: false,
            unread: false,
            deleted: false,
            resumed: false,
            turns: Turns::default(),
            last_turn_status: String::new(),
            // 用户要求继续共用原版 CLI 会话；待发送消息先由远程服务保存，实际投递时才进入原生会话。
            shared: true,
            native_status: Value::Null,
            token_usage: Value::Null,
            native_control: Value::Null,
            native_clients: BTreeMap::new(),
            queued_messages: vec![],
            remote_queue: RemoteQueue::default(),
            live_preview: None,
            compaction_anchor: None,
            discovered: false,
            native_title: String::new(),
            native_history_head: String::new(),
            spent_requests: BTreeMap::new(),
            compaction_model_restore: None,
        };
        let process = {
            let _stage = crate::send_timing::stage("claudeSpawnMs");
            self.spawn(&c).await?
        };
        // 用户要求实例默认思考深度用于后续新会话；仅首条消息补齐缺省值，显式等级和显式恢复默认保持优先。
        {
            let _stage = crate::send_timing::stage("claudeApplyModelMs");
            let catalog = self.model_visibility(&c.config.instance_id(), normalize_models(&process.initialization)).await?;
            let initial_payload = new_session_model_defaults(payload, &catalog);
            apply_model(&process, &mut c, &initial_payload, authorization).await?;
        }
        crate::send_timing::set_thread_id(&c.id);
        crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
        authorization.check().await?;
        {
            let _stage = crate::send_timing::stage("claudePersistConversationMs");
            self.change(|saved| {
                saved.conversations.insert(c.id.clone(), c.clone());
                Ok(())
            })
            .await?;
        }
        self.processes
            .lock()
            .await
            .insert(c.id.clone(), process.clone());
        self.publish(
            json!({"method":"thread/started","params":{"threadId":c.id,"thread":c.view()}}),
        );
        // 派发首轮前先登记 owner，避免极速快回合先于外层 accepted("create") 结束而丢弃首轮终态标记。
        authorization
            .controller
            .conversation_naming
            .remember_owner(&c.id, &authorization.device.id);
        let started = if goal {
            self.dispatch_native_command(
                &c,
                &process,
                "goal",
                native_controls::goal_argument(payload)?,
                None,
                authorization,
                None,
            )
            .await
        } else {
            self.start_turn(&c.id, &process, content, payload, authorization)
                .await
        };
        match started {
            Ok(value) => Ok(value),
            Err(failure) => {
                // 创建记录与发送是两步；失败回执保留原会话 ID，不能让网页盲目重建另一条会话。
                Ok(
                    json!({"ok":false,"threadId":c.id,"status":"created","confirmed":true,
                    "outcomeUnknown":true,"message":format!("Claude 会话已登记，首条消息结果待核对：{failure}")}),
                )
            }
        }
    }

    pub async fn command(
        self: &Arc<Self>,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.command_inner(
            crate::action::HarnessAction::parse(action).as_command(),
            payload,
            authorization,
        )
        .await
    }

    pub(crate) async fn command_action(
        self: &Arc<Self>,
        action: crate::action::CommandAction,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.command_inner(Some(action), payload, authorization)
            .await
    }

    async fn command_inner(
        self: &Arc<Self>,
        action: Option<crate::action::CommandAction>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use crate::action::CommandAction;

        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(self.accepting(), "远程服务正在关闭，Claude 操作尚未派发");
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Claude 会话 ID")?;
        if action == Some(CommandAction::DeleteThread) && payload["permanent"] != true {
            return Err(error(409, "永久删除需要新版确认，请刷新页面后重新确认；本次未删除"));
        }
        // 删除串行锁先于会话锁；其他写入和自动队列也必须遵守跨重启删除保护。
        let _deletion_serial = if action == Some(CommandAction::DeleteThread) {
            Some(self.deletions.serial.lock().await)
        } else { None };
        if action == Some(CommandAction::DeleteThread) && let Some(record) = self.deletions.get(id) {
            return self.reconcile_deletion(record).await;
        }
        self.check_permanent_deletion(id).await?;
        if payload
            .get("backend")
            .is_some_and(|backend| backend != "claude")
        {
            // 只读校验放在取会话锁之前，排队等锁不能改变它的结果。
            self.conversation_exists(id).await?;
            return Err(error(409, "已创建的 Claude 会话不能切换后端"));
        }
        // 用户要求缩短操作等待：已读、置顶、重命名只改会话记录，由 `change` 保证原子，
        // 不取会话锁；否则会排在可能持续数十秒的发送冷启动之后（实测已读最长等了 43 秒）。
        if let Some(cmd) = action
            && cmd.is_metadata()
        {
            self.conversation_exists(id).await?;
            return self
                .change_metadata(cmd.as_str(), id, payload, authorization)
                .await;
        }
        let lock = self.lock(id).await;
        let _guard = {
            let _stage = crate::send_timing::stage("claudeLockWaitMs");
            lock.lock().await
        };
        self.discovered_synced_at
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let mut c = self.conversation(id).await?;
        crate::send_timing::set_instance_id(&c.config.instance_id());
        // 用户要求别的应用持有会话时不能继续写入；这些动作都会向同一份原生记录追加内容。
        if matches!(
            action,
            Some(
                CommandAction::Send
                    | CommandAction::EditMessage
                    | CommandAction::Compact
                    | CommandAction::SetGoal
                    | CommandAction::UpdateGoal
                    | CommandAction::StopBackgroundTask
            )
        ) {
            let _stage = crate::send_timing::stage("claudeExternalHolderCheckMs");
            self.ensure_not_held_elsewhere(&c).await?;
        }
        let Some(cmd) = action else {
            return Err(error(409, "此功能尚未适配 Claude 会话"));
        };
        // 穷尽匹配全部 CommandAction（禁止 `_ =>` 通配臂），确保新增写动作时三后端同步受编译器检查。
        match cmd {
            CommandAction::StopBackgroundTask => {
                if c.native_status["taskStopSupported"]!=true{return Err(error(409,"此 Claude CLI 尚未验证单任务停止"));}
                let proc=self.processes.lock().await.get(id)
                    .filter(|p|p.shared && p.channel.live.load(Ordering::Acquire)).cloned()
                    .ok_or_else(||error(409,"此会话没有已连接的 Claude 后台任务"))?;
                let active=c.native_status["backgroundTaskItems"].as_array().and_then(|rows|rows.iter()
                    .find(|row|row["id"]==payload["taskId"] && row["kind"]=="local_bash"))
                    .ok_or_else(||error(409,"此任务已结束或不能单独停止"))?;
                let run=active["runId"].as_str().filter(|s|!s.is_empty()).ok_or_else(||error(409,"缺少原生任务运行身份"))?;
                if payload["token"]!=format!("{}:{run}",proc.channel.generation) {return Err(error(409,"任务身份已变化，请重新查看"));}
                proc.control(json!({"subtype":"stop_task","task_id":payload["taskId"],"run_id":run}),Some(authorization)).await?;
                // CLI 对不存在的任务也可能返回 {}；不能以控制回执替代任务的原生结束通知。
                Ok(json!({"ok":true,"threadId":id,"taskId":payload["taskId"],"status":"requested"}))
            }
            CommandAction::EditMessage => {
                // 执行中禁止编辑，提交与普通发送共用已有会话锁；不停止任务、不把编辑重发放入队列。
                if !c.shared || c.active() {
                    return Err(error(409, "请等待 Claude 结束当前执行后再编辑历史消息"));
                }
                let turn = c
                    .turns
                    .iter()
                    .find(|turn| {
                        turn["id"] == payload["turnId"]
                            && turn["_nativeEditable"] == true
                            && turn["items"].as_array().is_some_and(|items| {
                                items.iter().any(|item| {
                                    item["type"] == "userMessage"
                                        && item["id"] == payload["messageId"]
                                })
                            })
                    })
                    .ok_or_else(|| error(409, "原生历史消息已变化，请重新打开编辑"))?;
                if c.native_history_head.is_empty()
                    || payload["historyHead"] != c.native_history_head
                {
                    return Err(error(409, "原生历史已变化，请重新打开编辑"));
                }
                let edit = json!({"native_user_id":turn["_nativeUserId"],"history_head":c.native_history_head});
                let original = turn["items"].as_array().unwrap().iter()
                    .find(|item| item["id"] == payload["messageId"]).unwrap();
                let edited_payload = super::input_files::retain_history_files(&self.directory, original, payload)?;
                let payload = &edited_payload;
                let existing = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .filter(|process| process.channel.live.load(Ordering::Acquire))
                    .cloned();
                let process = match existing {
                    Some(process) => process,
                    None => {
                        let process = self.spawn(&c).await?;
                        self.processes
                            .lock()
                            .await
                            .insert(id.into(), process.clone());
                        process
                    }
                };
                self.enqueue_shared_edit(id, &process, payload, edit, authorization)
                    .await
            }
            CommandAction::Compact | CommandAction::SetGoal | CommandAction::UpdateGoal => {
                self.native_command_action(&mut c, cmd.as_str(), payload, authorization)
                    .await
            }
            CommandAction::Send => {
                if c.active() && !c.shared {
                    return Err(error(409, "请等待 Claude 完成本轮或先停止生成"));
                }
                // 共享会话入队前仅做快速头校验，真正向 CLI 派发时再执行无感压缩，避免多轮重复解码。
                validate_input_content(payload)?;
                if let Some(mode) = payload["permissionMode"].as_str() {
                    c.permission_mode = Some(mode.to_owned());
                }
                let process = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .filter(|p| p.channel.live.load(Ordering::Acquire))
                    .cloned();
                let process = match process {
                    Some(process) => {
                        crate::send_timing::set_cold_start(false);
                        process
                    }
                    None => {
                        crate::send_timing::set_cold_start(true);
                        let process = {
                            let _stage = crate::send_timing::stage("claudeSpawnMs");
                            self.spawn(&c).await?
                        };
                        self.processes
                            .lock()
                            .await
                            .insert(id.into(), process.clone());
                        process
                    }
                };
                if c.shared {
                    return self
                        .enqueue_shared(id, &process, payload, authorization)
                        .await;
                }
                let content = input_content_async(payload).await?;
                {
                    let _stage = crate::send_timing::stage("claudeApplyPermissionsMs");
                    apply_permissions(&process, &mut c, payload, authorization).await?;
                }
                {
                    let _stage = crate::send_timing::stage("claudeApplyModelMs");
                    apply_model(&process, &mut c, payload, authorization).await?;
                }
                crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
                {
                    let _stage = crate::send_timing::stage("claudePersistConversationMs");
                    self.change(|saved| {
                        // CLI 可在网页切换模型期间继续产生消息；只更新设置，不能用旧快照覆盖实时历史。
                        let current = saved
                            .conversations
                            .get_mut(id)
                            .context("Claude 会话不存在")?;
                        current.model = c.model;
                        current.effort = c.effort;
                        current.permission_mode = c.permission_mode;
                        Ok(())
                    })
                    .await?;
                }
                self.start_turn(id, &process, content, payload, authorization)
                    .await
            }
            CommandAction::SteerQueued if c.shared => {
                // 用户要求选哪条只投递哪条；其余网页消息仍保存在服务端，不能再释放原生整队。
                let message_id = payload["messageId"].as_str().context("缺少消息标识")?;
                // 架构收敛（OPT-003 方案 B / R3-1）：复用 Conversation::is_compacting / is_waiting_interaction
                // 并联合实时 self.requests 守卫，杜绝压缩中或待处理审批/问答期间手动引导破坏队列状态。
                let has_live_requests = self
                    .requests
                    .lock()
                    .await
                    .get(id)
                    .is_some_and(|requests| !requests.is_empty());
                if c.is_compacting() || c.is_waiting_interaction() || has_live_requests {
                    return Err(error(
                        409,
                        "当前正在压缩或存在待处理审批与问答，不能引导消息",
                    ));
                }
                let process = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .cloned()
                    .ok_or_else(|| error(409, "原生会话尚未连接，请稍后核对队列"))?;
                let prev_steer = self
                    .change(|saved| {
                        let conversation = saved
                            .conversations
                            .get_mut(id)
                            .context("Claude 会话不存在")?;
                        let prev = conversation.remote_queue.mark_steer(message_id)?;
                        // 引导入口没有正文；从刚选中的队列消息补齐诊断计数，不改队列或发送语义。
                        conversation.remote_queue.record_input_timing(message_id);
                        Ok(prev)
                    })
                    .await?;
                self.dispatch_remote_with_steer_restore(
                    id,
                    message_id,
                    &process,
                    true,
                    authorization,
                    false,
                    Some(prev_steer),
                )
                .await
            }
            CommandAction::Queue(q) if c.shared => {
                self.edit_remote_queue(id, q.as_str(), payload, authorization)
                    .await
            }
            CommandAction::WarmSession => {
                authorization.check().await?;
                self.warm_session(id, &c, authorization).await
            }
            CommandAction::Stop => {
                authorization.check().await?;
                self.change(|saved| {
                    saved
                        .conversations
                        .get_mut(id)
                        .context("Claude 会话不存在")?
                        .remote_queue
                        .pause();
                    Ok(())
                })
                .await?;
                self.remote_queue_changed(id).await;
                // 远程队列空闲时只暂停待发内容；不能把已完成回复改成“已停止”，也不向空闲 CLI 发送按键。
                if c.shared
                    && !c.active()
                    && c.native_status["tempo"] == "idle"
                    && c.native_status["needs"].is_null()
                {
                    return self.queue(id).await;
                }
                let mut forced = false;
                if let Some(process) = self.processes.lock().await.get(id).cloned() {
                    self.change(|saved| {
                        if let Some(turn) = saved
                            .conversations
                            .get_mut(id)
                            .and_then(|c| c.turns.last_mut())
                            .filter(|t| t["status"] == "inProgress")
                        {
                            turn["_stopRequested"] = json!(true);
                        }
                        Ok(())
                    })
                    .await?;
                    let reply = process
                        .control(json!({"subtype":"interrupt"}), Some(authorization))
                        .await?;
                    // 原生 CLI 一直没有响应停止请求时，对端已强制结束它的进程（见 peer.rs 的 interrupt）；
                    // 带回给网页，让用户知道这次停止是强制的，而不是静默成功。
                    forced = reply["forced"] == true;
                } else {
                    self.finish(id, None, true, None).await?;
                }
                // 停止回执只确认请求已接受；等待原轮次的 result，避免迟到结果结束下一轮。
                Ok(json!({"ok":true,"threadId":id,"forced":forced}))
            }
            // 与发送、编辑共用上面取得的会话锁，关闭期间不会有新的写入同时进行。
            CommandAction::ReleaseExternalHolders => {
                self.release_external_holders(&c, authorization).await
            }
            CommandAction::Approve | CommandAction::Answer => {
                self.respond(id, payload, authorization).await
            }
            CommandAction::DeleteThread => {
                self.delete_permanently(&c, payload, authorization).await
            }
            CommandAction::MarkRead | CommandAction::PinThread | CommandAction::Rename => {
                self.change_metadata(cmd.as_str(), id, payload, authorization)
                    .await
            }
            // 非共享会话的队列动作及 Claude 尚未适配的写动作显式拒绝。
            CommandAction::SteerQueued
            | CommandAction::Queue(_)
            | CommandAction::RetryTurn
            | CommandAction::Create
            | CommandAction::ForkThread
            | CommandAction::CreateSideThread
            | CommandAction::CloseSideThread
            | CommandAction::PinProject
            | CommandAction::Sort
            | CommandAction::SetPermissions
            | CommandAction::SetFast => Err(error(409, "此功能尚未适配 Claude 会话")),
        }
    }

    /// 用户要求缩短首条消息的等待（CLI 冷启动实测 6–29 秒）：网页输入框开始输入时提前启动 CLI。
    /// 只对已有原生会话、当前空闲、没有被别的应用持有的共享会话生效；任何一项不满足、或启动失败都静默跳过，
    /// 不报错也不影响之后的发送（发送时会照常启动并再次核对占用）。预热的 CLI 没有被使用时 2 分钟收回。
    async fn warm_session(
        self: &Arc<Self>,
        id: &str,
        c: &Conversation,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let skipped = |reason: &str| json!({"ok":true,"threadId":id,"warm":false,"reason":reason});
        if !c.shared || !c.resumed || c.deleted || c.active() {
            return Ok(skipped("not-idle"));
        }
        // 核对不了占用（WSL 暂时不可用）和确实被占用一样跳过，不去抢别的应用正在使用的会话。
        match self.external_holders(c).await {
            Ok(holders) if holders.is_empty() => {}
            Ok(_) => return Ok(skipped("held-elsewhere")),
            Err(_) => return Ok(skipped("unavailable")),
        }
        let existing = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|process| process.channel.live.load(Ordering::Acquire))
            .cloned();
        let process = match existing {
            Some(process) => process,
            None => {
                let Ok(process) = self.spawn(c).await else {
                    return Ok(skipped("unavailable"));
                };
                self.processes
                    .lock()
                    .await
                    .insert(id.into(), process.clone());
                process
            }
        };
        match process
            .control(json!({"subtype":"shared_warm"}), Some(authorization))
            .await
        {
            Ok(reply) => Ok(json!({"ok":true,"threadId":id,"warm":reply["warm"] == true})),
            Err(_) => Ok(skipped("unavailable")),
        }
    }

    async fn conversation_exists(&self, id: &str) -> anyhow::Result<()> {
        self.saved
            .read_snapshot()
            .get(id)
            .filter(|c| !c.deleted)
            .map(|_| ())
            .ok_or_else(|| error(404, "Claude 会话不存在或已删除"))
    }

    /// 已读、置顶、重命名、删除：只修改会话记录。已读等三项不取会话锁（见 `command`），删除仍在会话锁内。
    async fn change_metadata(
        &self,
        action: &str,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        authorization.check().await?;
        if action == "markRead" {
            // 已读会话切入也会上报 markRead：权威状态本就是已读时幂等短路，
            // 避免无意义的 SQLite 同步落盘与 remote/sidebarChanged 广播引发全员重拉侧栏。
            let conversations = self.saved.read_snapshot();
            let c = conversations
                .get(id)
                .filter(|c| !c.deleted)
                .context("Claude 会话不存在")?;
            self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
            if !c.unread {
                return Ok(json!({"ok":true,"threadId":id,"status":"ok"}));
            }
        }
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("Claude 会话不存在")?;
            // 元数据快路径不取会话锁，仍须在真正写入时复核删除保护。
            self.deletions.barrier(&c.config.instance_id(), &c.native_id)?;
            match action {
                "markRead" => c.unread = false,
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
                    c.title = title.into();
                }
                _ => unreachable!(),
            }
            Ok(())
        })
        .await?;
        self.publish(json!({"method":"remote/sidebarChanged","params":{"threadId":id}}));
        Ok(json!({"ok":true,"threadId":id,"status":"ok"}))
    }

    pub async fn permission_selection(
        &self,
        id: &str,
    ) -> anyhow::Result<Option<super::permissions::Selection>> {
        let c = self.conversation(id).await?;
        Ok(c.permission_mode.map(|mode| super::permissions::Selection {
            instance_id: c.config.instance_id(),
            mode,
            revision: c.permission_revision,
        }))
    }

    pub async fn set_permissions(
        self: &Arc<Self>,
        id: &str,
        mode: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(self.accepting(), "远程服务正在关闭，Claude 权限尚未修改");
        let lock = self.lock(id).await;
        let _guard = lock.lock().await;
        let mut c = self.conversation(id).await?;
        let queued = !c.remote_queue.messages(&c.queued_messages).is_empty()
            || !c.remote_queue.edits().is_empty();
        if queued || c.active() && !c.shared {
            // 用户要求执行中允许选择权限且不影响会话；旧 stdio 会话保留下一轮生效，
            // 共享 CLI 则交给连接端安全切换，遇到审批、草稿等交互时记录待生效，不停止任务。
            // 已有待发消息保留入队时的权限；新选择仅保存给后续新消息，不能被旧队列投递覆盖。
            let requested = if mode == "configured" {
                super::permissions::configured_claude_mode(&self.directory, &c.config.instance_id())
                    .await?
            } else {
                mode.to_owned()
            };
            supported_permission_mode(&c.config, &requested).await?;
            authorization.check().await?;
            c.permission_mode = Some(mode.to_owned());
            let revision = c
                .permission_revision
                .checked_add(1)
                .ok_or_else(|| error(409, "会话权限版本已达上限"))?;
            self.change(|saved| {
                let current = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                current.permission_mode = Some(mode.to_owned());
                current.permission_revision = revision;
                Ok(())
            })
            .await?;
            let result = json!({"ok":true,"threadId":id,"instanceId":c.config.instance_id(),
                "permissionMode":mode,"permissionRevision":revision,
                "permissionPending":true,"appliesTo":"nextTurn"});
            self.publish(json!({"method":"thread/settings/updated","params":result}));
            return Ok(result);
        }
        let process = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|process| process.channel.live.load(Ordering::Acquire))
            .cloned();
        let process = match process {
            Some(process) => process,
            None => {
                c.permission_mode = Some(mode.to_owned());
                let process = self.spawn(&c).await?;
                self.processes
                    .lock()
                    .await
                    .insert(id.to_owned(), process.clone());
                process
            }
        };
        apply_permissions(
            &process,
            &mut c,
            &json!({"permissionMode":mode}),
            authorization,
        )
        .await?;
        let revision = c
            .permission_revision
            .checked_add(1)
            .ok_or_else(|| error(409, "会话权限版本已达上限"))?;
        self.change(|saved| {
            let current = saved
                .conversations
                .get_mut(id)
                .context("Claude 会话不存在")?;
            current.permission_mode = Some(mode.to_owned());
            current.permission_revision = revision;
            if let Some(actual) = c.native_control["settings"]["permissionMode"].as_str() {
                if !current.native_control.is_object() {
                    current.native_control = json!({});
                }
                if !current.native_control["settings"].is_object() {
                    current.native_control["settings"] = json!({});
                }
                current.native_control["settings"]["permissionMode"] = json!(actual);
            }
            if c.native_control["settings"]["changes"]["permissionMode"].is_object() {
                if !current.native_control.is_object() {
                    current.native_control = json!({});
                }
                if !current.native_control["settings"].is_object() {
                    current.native_control["settings"] = json!({});
                }
                if !current.native_control["settings"]["changes"].is_object() {
                    current.native_control["settings"]["changes"] = json!({});
                }
                current.native_control["settings"]["changes"]["permissionMode"] =
                    c.native_control["settings"]["changes"]["permissionMode"].clone();
            }
            Ok(())
        })
        .await?;
        let pending =
            c.native_control["settings"]["changes"]["permissionMode"]["state"] == "pending";
        let result = json!({"ok":true,"threadId":id,"instanceId":c.config.instance_id(),
            "permissionMode":mode,"permissionRevision":revision,
            "permissionPending":pending,
            "nativePermissionMode":c.native_control["settings"]["permissionMode"],
            "appliesTo":if pending {"whenReady"} else {"immediate"}});
        self.publish(json!({"method":"thread/settings/updated","params":result}));
        Ok(result)
    }

    async fn start_turn(
        &self,
        id: &str,
        process: &Process,
        content: Vec<Value>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.check_permanent_deletion(id).await?;
        if process.shared {
            return self
                .enqueue_shared(id, process, payload, authorization)
                .await;
        }
        let turn_id = uuid::Uuid::new_v4().to_string();
        let user_id = payload["clientUserMessageId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let view_content: Vec<_> = content
            .iter()
            .map(|part| {
                if part["type"] == "image" {
                    json!({"type":"image","url":format!("data:{};base64,{}",
                    part["source"]["media_type"].as_str().unwrap_or(""),
                    part["source"]["data"].as_str().unwrap_or(""))})
                } else {
                    part.clone()
                }
            })
            .collect();
        let started_at_ms = now_ms();
        let turn = json!({"id":turn_id,"status":"inProgress","itemsView":"full","itemsComplete":true,
            "_process":process.channel.generation,
            "startedAt":started_at_ms,"turnStartedAtMs":started_at_ms,
            "items":[{"type":"userMessage","id":user_id,"clientId":user_id,
                "content":view_content,"sentAtMs":started_at_ms}]});
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("Claude 会话不存在")?;
            let mut turn = turn.clone();
            // 原生任务清单跨轮次延续：新轮次从上一轮的最终清单开始。
            if let Some(tasks) = c.turns.last().and_then(tools::carried_tasks) {
                turn["_claudeTaskSeed"] = tasks;
            }
            c.turns.push(turn);
            c.updated_at = now_ms();
            // 发送前持久保存原生会话身份和派发意图；成功写入后不再因另一次落盘失败误报“未发送”。
            c.resumed = true;
            Ok(())
        })
        .await?;
        self.publish(json!({"method":"turn/started","params":{"threadId":id,"turn":turn}}));
        let conv = self.conversation(id).await?;
        let native_id = conv.native_id;
        let is_local = conv.config.is_local();
        crate::send_timing::set_turn_id(&turn_id);
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller
                .send_timing_tracker
                .register_current(id, Some(&turn_id));
        }
        let write_result = {
            let _stage = crate::send_timing::stage("claudeWriteInputMs");
            process
                .write(
                    json!({"type":"user","session_id":native_id,
                "uuid":user_id,"parent_tool_use_id":null,"message":{"role":"user","content":content}}),
                    Some(authorization),
                )
                .await
        };
        if let Err(failure) = write_result {
            let _ = self
                .finish(
                    id,
                    Some("消息派发结果待核对，未自动重发"),
                    true,
                    Some(&process.channel.generation),
                )
                .await;
            return Err(failure);
        }
        let transport = if is_local {
            "claude-local-stdio"
        } else {
            "claude-wsl-stdio"
        };
        Ok(
            json!({"ok":true,"threadId":id,"confirmed":true,"turnId":turn_id,
            "clientUserMessageId":user_id,"executionTransport":transport}),
        )
    }

    async fn ingest(&self, id: &str, generation: &str, mut frame: Value) -> anyhow::Result<()> {
        if self.deletions.confirmed_thread(id) { return Ok(()); }
        if id.is_empty() {
            return Ok(());
        } // 模型能力探测没有用户会话，不产生列表记录。
        if frame["type"] == "shared_snapshot" {
            return self.ingest_shared(id, generation, &frame).await;
        }
        if frame["type"] == "shared_preview" {
            return self.ingest_shared_preview(id, generation, &frame).await;
        }
        if frame["type"] == "shared_compaction_started" {
            self.ingest_compaction_start(id, generation, &frame).await;
            return Ok(());
        }
        if frame["type"] == "shared_edit_progress" {
            if let Some(stage) = frame["stage"].as_str() {
                self.publish(json!({
                    "method": "thread/editProgress",
                    "params": { "threadId": id, "stage": stage }
                }));
            }
            return Ok(());
        }
        if frame["type"] == "shared_native_command_intent" {
            if self
                .processes
                .lock()
                .await
                .get(id)
                .is_some_and(|p| p.channel.generation == generation)
            {
                self.change(|saved| {
                    saved
                        .conversations
                        .get_mut(id)
                        .context("Claude 会话不存在")?
                        .native_control = frame["native_control"].clone();
                    Ok(())
                })
                .await?;
            }
            return Ok(());
        }
        if frame["type"] == "shared_delivery_intent" {
            if self
                .processes
                .lock()
                .await
                .get(id)
                .is_some_and(|p| p.channel.generation == generation)
            {
                self.change(|saved| {
                    saved
                        .conversations
                        .get_mut(id)
                        .context("Claude 会话不存在")?
                        .remote_queue
                        .remember_intent(&frame["intent"]);
                    Ok(())
                })
                .await?;
            }
            return Ok(());
        }
        // 每轮绑定实际进程代次；退出或重连中的旧进程不能修改新轮次、审批和正文。
        if !self
            .saved
            .read_snapshot()
            .get(id)
            .and_then(|c| c.turns.last())
            .is_some_and(|t| t["status"] == "inProgress" && t["_process"] == generation)
        {
            return Ok(());
        }
        if frame["type"] == "control_request" {
            let request_id = frame["request_id"].as_str().context("Claude 请求缺少 ID")?;
            let request = permission_request(id, request_id, &frame["request"])?;
            self.requests
                .lock()
                .await
                .entry(id.into())
                .or_default()
                .insert(request_id.into(), request);
            self.requests_changed(id).await;
            return Ok(());
        }
        if frame["type"] == "control_cancel_request" {
            if let Some(requests) = self.requests.lock().await.get_mut(id) {
                requests.remove(frame["request_id"].as_str().unwrap_or(""));
            }
            self.requests_changed(id).await;
            return Ok(());
        }
        if frame["type"] == "result" {
            // SDK 的 modelUsage.contextWindow 是原生报告；只补最后请求所属模型的容量，不拿结果累计 tokens 替换请求用量。
            let usage = self
                .change(|saved| {
                    let Some(c) = saved.conversations.get_mut(id).filter(|c| !c.deleted) else {
                        return Ok(None);
                    };
                    let model = c.token_usage["model"].as_str().unwrap_or("");
                    let (capacity, source) =
                        model_context_capacity(model, &json!({"modelUsage":frame["modelUsage"]}));
                    let Some(capacity) = capacity else {
                        return Ok(None);
                    };
                    let previous = c.token_usage.clone();
                    c.token_usage["modelContextWindow"] = json!(capacity);
                    c.token_usage["modelContextWindowSource"] = source;
                    if let Some(usage) = c.token_usage.as_object_mut() {
                        usage.remove("usedPercentage");
                    }
                    Ok((previous != c.token_usage).then(|| c.token_usage.clone()))
                })
                .await?;
            if let Some(usage) = usage {
                self.publish(json!({"method":"thread/tokenUsage/updated","params":{"threadId":id,"tokenUsage":usage}}));
            }
            let failure = (frame["is_error"] == true).then(|| {
                frame["result"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| frame["errors"].to_string())
            });
            return self
                .finish(id, failure.as_deref(), false, Some(generation))
                .await;
        }
        let usage = if frame["type"] == "assistant" {
            let initialization = self
                .processes
                .lock()
                .await
                .get(id)
                .map(|process| process.initialization.clone())
                .unwrap_or(Value::Null);
            native_token_usage(std::slice::from_ref(&frame), &initialization)
        } else {
            Value::Null
        };
        let mut saved = self.saved.lock().await;
        let Some(c) = saved.conversations.get_mut(id).filter(|c| !c.deleted) else {
            return Ok(());
        };
        if frame["type"] == "system"
            && frame["subtype"] == "init"
            && c.model.is_empty()
            && let Some(model) = frame["model"].as_str()
        {
            c.model = model.into();
        }
        let Some(turn) = c.turns.last_mut().filter(|t| t["status"] == "inProgress") else {
            return Ok(());
        };
        if frame["type"] == "stream_event"
            && frame["event"]["type"] == "content_block_delta"
            && frame["timestampMs"].is_null()
        {
            // 原生流式片段没有时间戳时，以独立服务实际收到片段的毫秒时间记录首 Token；不用完整回复时间替代。
            frame["timestampMs"] = json!(now_ms());
        }
        let turn_id = turn["id"].clone();
        let previous_plan = turn["plan"].clone();
        let changed = project_frame(turn, &frame);
        // 任务清单合成的计划沿用 Codex 计划事件推送，网页按轮次字段版本合并。
        let plan = (turn["plan"] != previous_plan).then(|| turn["plan"].clone());
        c.updated_at = now_ms();
        let usage_changed = !usage.is_null() && c.token_usage != usage;
        if usage_changed {
            c.token_usage = usage.clone();
        }
        if frame["type"] != "stream_event" {
            self.persist_locked(&mut saved).await?;
        }
        drop(saved);
        for item in changed {
            self.publish(json!({"method":"item/updated","params":{"threadId":id,"turnId":turn_id,"item":item}}));
        }
        if let Some(plan) = plan {
            self.publish(json!({"method":"turn/plan/updated","params":{"threadId":id,"turnId":turn_id,"plan":plan}}));
        }
        if usage_changed {
            self.publish(json!({"method":"thread/tokenUsage/updated","params":{"threadId":id,"tokenUsage":usage}}));
        }
        Ok(())
    }

    async fn ingest_shared(&self, id: &str, generation: &str, frame: &Value) -> anyhow::Result<()> {
        if self.deletions.confirmed_thread(id) { return Ok(()); }
        let initialization = {
            let processes = self.processes.lock().await;
            let Some(process) = processes
                .get(id)
                .filter(|p| p.channel.generation == generation)
            else {
                return Ok(());
            };
            process.initialization.clone()
        };
        self.apply_shared_snapshot(id, generation, frame, initialization, true)
            .await
    }

    async fn apply_shared_snapshot(
        &self,
        id: &str,
        generation: &str,
        frame: &Value,
        mut initialization: Value,
        track_unread: bool,
    ) -> anyhow::Result<()> {
        if self.deletions.confirmed_thread(id) { return Ok(()); }
        // 用户要求重连及配置变化后容量同步更新；只使用本代 WSL 桥接报告，空配置也明确清除旧值，不能串到其他模型/环境。
        if let Some(context) = frame.get("context_configuration") {
            initialization["contextConfiguration"] = context.clone();
        }
        let usage = native_token_usage(
            frame["messages"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default(),
            &initialization,
        );
        let native_id = frame["native_id"]
            .as_str()
            .context("共享会话缺少原生身份")?;
        anyhow::ensure!(
            uuid::Uuid::parse_str(native_id).is_ok(),
            "Claude 原生会话身份无效"
        );
        // 用户要求缩短操作等待：先在持锁之外完成会话无关的解析与投影（实测 19 MB 历史约 0.3 秒），
        // 持锁期间只做与当前会话状态相关的合并，其他请求不再排在整段投影之后。
        let native_clients: BTreeMap<String, String> =
            serde_json::from_value(frame["clients"].clone())?;
        let (mut projected, anchor, completed_replies) = project_anchored_history(frame, generation);
        subagents::decorate_turns(id, &mut projected);
        let update = self
            .change_lazy(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                anyhow::ensure!(c.shared && !c.deleted, "会话不使用共享传输");
                let spent_before = c.spent_requests.clone();
                // 用户要求没有后台 job 也可读原生历史；UUID 必须始终是原会话，不能伪造 job 或换 UUID 掩盖恢复失败。
                anyhow::ensure!(
                    !c.resumed || c.native_id == native_id,
                    "原生会话 UUID 不匹配，未替换原历史"
                );
                let initial_import = c.discovered && c.turns.is_empty();
                // 仅当磁盘加载阶段标记了正文侧文件待重建（history_baseline_pending）或原生发现导入时跳过首帧全量 diff，
                // 避免新建共享会话首帧空快照提前把 c.resumed 置 true 后误吞首轮单帧快回合。
                let needs_baseline = self
                    .history_baseline_pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(id);
                let baseline_rebuild = c.turns.is_empty() && (c.discovered || needs_baseline);
                c.compaction_anchor = anchor;
                // 同一次快照前后使用同一计时基准，不能仅因后台任务多运行了几毫秒就重发整段历史。
                let view_time = now_ms();
                let previous_view = c.view_at(view_time);
                if frame["native_control"].is_object() {
                    c.native_control = frame["native_control"].clone();
                    c.apply_native_settings(&frame["native_control"]["settings"]);
                    c.remote_queue.pause_for_version_recovery(
                        c.native_control["versionRecovery"]["reason"]
                            .as_str()
                            .unwrap_or_default(),
                    );
                }
                let previous_queue = c.queue_snapshot(&self.epoch);
                c.native_id = native_id.into();
                c.native_status = frame["native_status"].clone();
                if let Some(receipts)=frame["background_task_results"].as_array()
                    && let Some(map)=c.native_status.as_object_mut() {
                    map.insert("taskReceipts".into(),json!(receipts));
                }
                let usage_changed = c.token_usage != usage;
                c.token_usage = usage.clone();
                c.native_clients = native_clients;
                let pending = frame["pending"].as_array().cloned().unwrap_or_default();
                let naming_accepted = c.remote_queue.naming_confirmations(&c.native_clients, &pending);
                c.remote_queue.reconcile(&c.native_clients, &pending);
                let accepted: Vec<_> = pending
                    .into_iter()
                    .filter(|p| p["deliveryConfirmed"] != false)
                    .collect();
                if c.queued_messages != accepted {
                    c.remote_queue.changed();
                }
                c.queued_messages = accepted;
                c.resumed = true;
                restore_shared_images(&c.turns, &mut projected);
                // 计时独立于正文：两份同源投影在比较前补同一数字，单独的耗时回执不刷新正文、侧栏和未读。
                let receipt = &frame["api_timing"];
                if let Some((index, ms)) = super::session_metrics::claude_api_timing_update(&c.turns, receipt, native_id) {
                    c.turns[index]["_metricsLlmDurationMs"] = json!(ms);
                }
                super::session_metrics::retain_claude_api_timings(&mut projected, &c.turns);
                if let Some((index, ms)) = super::session_metrics::claude_api_timing_update(&projected, receipt, native_id) {
                    projected[index]["_metricsLlmDurationMs"] = json!(ms);
                }
                let generation_receipt = &frame["generation_timings"];
                super::session_metrics::observe_claude_generation_timings(&mut c.turns, generation_receipt, native_id);
                super::session_metrics::retain_claude_generation_timings(&mut projected, &c.turns);
                super::session_metrics::observe_claude_generation_timings(&mut projected, generation_receipt, native_id);
                tools::retain_command_receipts(&c.turns, &mut projected);
                let reverted = frame.get("history_head").is_some()
                    && c.turns.iter().any(|old| {
                        old["items"].as_array().is_some_and(|items| {
                            items.iter().any(|item| item["type"] == "userMessage")
                        }) && !projected.iter().any(|turn| turn["id"] == old["id"])
                    });
                if reverted {
                    for old in c
                        .turns
                        .iter()
                        .filter(|old| !projected.iter().any(|turn| turn["id"] == old["id"]))
                    {
                        for (request, usage) in
                            old["_metricsRequests"].as_object().into_iter().flatten()
                        {
                            merge_spent_request(&mut c.spent_requests, request, usage);
                        }
                    }
                }
                if let Some(retired) = frame["retired_usage"]
                    .as_array()
                    .filter(|rows| !rows.is_empty())
                {
                    let mut ledger = json!({"_metricsRequests":c.spent_requests});
                    for usage in retired {
                        super::session_metrics::observe_claude(&mut ledger, usage);
                    }
                    c.spent_requests = serde_json::from_value(ledger["_metricsRequests"].clone())?;
                }
                if let Some(head) = frame.get("history_head") {
                    c.native_history_head = head.as_str().unwrap_or("").into();
                }
                for turn in &mut projected {
                    // 已确认结束且无回复的输入保留正文与终态；后续新轮次不能让它再次等待启动。
                    if let Some(old) = c.turns.iter().find(|old| {
                        old["id"] == turn["id"] && old["_nativeEndedWithoutReply"] == true
                    }) && matches!(
                        turn["status"].as_str(),
                        Some("completed" | "pending" | "unknown")
                    ) && turn["items"]
                        .as_array()
                        .is_some_and(|items| items.iter().all(|item| item["type"] == "userMessage"))
                    {
                        turn["status"] = json!("completed");
                        turn["_nativeDone"] = json!(true);
                        turn["_nativeEndedWithoutReply"] = json!(true);
                        turn["turnCompletedAtMs"] = old["turnCompletedAtMs"].clone();
                        if old["_nativeWithdrawn"] == true {
                            turn["_nativeWithdrawn"] = json!(true);
                        }
                    }
                    if c.turns.iter().any(|old| {
                        old["id"] == turn["id"]
                            && old["_stopRequested"] == true
                            && old["_nativeDone"] != true
                    }) {
                        turn["_stopRequested"] = json!(true);
                        if turn["status"] != "inProgress" {
                            turn["status"] = json!("interrupted");
                        }
                    }
                }
                let completed = projected.iter().any(|t| {
                    matches!(
                        t["status"].as_str(),
                        Some("completed" | "failed" | "interrupted")
                    ) && c
                        .turns
                        .iter()
                        .any(|old| old["id"] == t["id"] && old["status"] == "inProgress")
                });
                let history_changed = projected != c.turns;
                if history_changed {
                    // 用户要求服务重启只恢复原生历史，不改变最近会话顺序；
                    // 快照没有可信原生时间戳时保留旧值，不能用服务当前时间伪造活动。
                    if let Some(at) = frame["updated_at"].as_u64() {
                        c.updated_at = c.updated_at.max(at);
                    }
                    // 用户要求已读不因重连、状态变化或预览替换恢复蓝点；首次发现导入不置未读，后续新增正文仍沿用原判断。
                    if track_unread && !initial_import {
                        let repaired = repaired_history_baseline(&c.turns, frame);
                        c.unread = c.unread
                            || shared_history_has_new_content(
                                repaired.as_deref().unwrap_or(&c.turns),
                                &projected,
                            );
                    }
                }
                if !generation.starts_with("native-history-") {
                    c.discovered = false;
                }
                // 冷启动时所有轮次的内部进程代次都会改变。已结束正文完全相同时，不为它重传旧消息。
                let changed_turns: Vec<_> = if history_changed {
                    projected.iter().rev().take(20).filter(|t| {
                        let Some(old) = c.turns.iter().rev().take(20).find(|old| old["id"] == t["id"]) else { return true };
                        if old == *t { return false; }
                        !(matches!(t["status"].as_str(), Some("completed" | "interrupted" | "failed"))
                            && old.as_object().zip(t.as_object()).is_some_and(|(a,b)| a.len() == b.len()
                                && b.iter().all(|(k,v)| k == "_process" || a.get(k) == Some(v))))
                    }).map(|t| t["id"].clone()).collect()
                } else { vec![] };
                let (naming_settled, naming_compactions) = if history_changed
                    && !baseline_rebuild
                    && !reverted
                    && !Self::is_subagent_id(id)
                {
                    super::conversation_naming::diff_settled_and_compactions(&c.turns, &projected)
                } else {
                    (Vec::new(), Vec::new())
                };
                if history_changed {
                    if !projected.is_empty() {
                        self.history_baseline_pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(id);
                    }
                    c.turns.set(projected);
                }
                // 用户要求正文不反复出现/隐藏：元数据快照沿用同一预览，正式正文或轮次变化时一次性退役。
                if c.live_preview.as_ref().is_some_and(|preview| {
                    !c.turns.last().is_some_and(|turn| preview.matches(turn))
                }) {
                    c.live_preview = None;
                }
                c.remote_queue.observe_turns(&c.turns, &c.native_status);
                c.remote_queue.observe_final_reply(&completed_replies);
                c.remote_queue.observe_compaction(&c.native_control);
                let needs_compaction_restore = c.compaction_model_restore.is_some()
                    && !c.active()
                    && !matches!(
                        c.native_control["compaction"]["state"].as_str(),
                        Some("pending" | "running")
                    )
                    && !c.remote_queue.is_awaiting_compaction();
                let mut view = c.view_at(view_time);
                let changed = history_changed
                    || previous_view != view
                    || previous_queue != c.queue_snapshot(&self.epoch);
                // 没有变化时不整理发布内容：最近 20 轮的展示副本、全部轮次 ID 和计划都要遍历正文。
                let update = changed.then(|| {
                    for (key, value) in c.queue_snapshot(&self.epoch).as_object().unwrap() {
                        if key != "ok" && key != "threadId" {
                            view[key] = value.clone();
                        }
                    }
                    // 状态或队列变化只带会话元数据；不让它们排在真正的压缩开始事件前占用手机带宽。
                    let mut params = json!({"threadId":id,"thread":view,"turns":[],"metadataOnly":!history_changed});
                    if history_changed {
                        params["turns"] = json!(c.turns.iter().rev().take(20)
                            .filter(|t| changed_turns.contains(&t["id"])).map(|t| c.displayed_turn(t)).collect::<Vec<_>>());
                        params["turnIds"] = json!(c.turns.iter().map(|t| &t["id"]).collect::<Vec<_>>());
                        params["sessionPlan"] = tools::session_plan(&c.turns);
                        params["completed"] = json!(completed);
                    }
                    params
                });
                // 回退分支已消耗的用量只能在回退发生时由旧正文算出；写盘前崩溃可能让旧正文先于账本被替换，
                // 所以账本变化时不等合并落盘（用户要求回退不能被当成消费撤销）。
                let ledger_changed = c.spent_requests != spent_before;
                Ok((
                    update,
                    usage_changed,
                    reverted,
                    naming_accepted,
                    naming_settled,
                    naming_compactions,
                    ledger_changed,
                    needs_compaction_restore,
                ))
            })
            .await?;
        let (
            update,
            usage_changed,
            reverted,
            naming_accepted,
            naming_settled,
            naming_compactions,
            ledger_changed,
            needs_compaction_restore,
        ) = update;
        if reverted || ledger_changed {
            self.flush_or_retry_later().await;
        }
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            for (payload, owner) in naming_accepted {
                controller.conversation_naming.accepted("send", &payload, &json!({
                    "ok":true,"threadId":id,"clientUserMessageId":payload["clientUserMessageId"],
                    "deliveryState":"accepted","confirmed":true
                }), &owner);
            }
            // 按时间正序发射权威回合终态与独立手动 `/compact` 领域事件，消除跨轮队列串消费与倒序快照猜测。
            for settled in naming_settled {
                controller.conversation_naming.on_turn_settled(id, settled);
            }
            for compaction_id in naming_compactions {
                controller
                    .conversation_naming
                    .on_standalone_compaction(id, &compaction_id);
            }
        }
        self.observed
            .lock()
            .await
            .insert(id.into(), generation.into());
        let mut requests = BTreeMap::new();
        for (request_id, raw) in frame["requests"].as_object().into_iter().flatten() {
            requests.insert(request_id.clone(), permission_request(id, request_id, raw)?);
        }
        let snapshot_requests: Vec<Value> = requests.values().cloned().collect();
        let mut all_requests = self.requests.lock().await;
        let requests_changed = all_requests.get(id) != Some(&requests);
        all_requests.insert(id.into(), requests);
        drop(all_requests);
        if requests_changed {
            self.requests_changed(id).await;
        }
        // 用户要求沿用网页聊天组件；共享消息按原生 UUID 投影成完整轮次，不把终端画面塞进聊天区。
        if reverted {
            // 显式原生回退沿用已有缓存失效事件；已确认消息的防丢逻辑不能把被回退的旧分支补回来。
            self.publish(json!({"method":"remote/threadReverted","params":{"threadId":id}}));
        }
        if let Some(mut params) = update {
            // 将本帧挂起请求同步写入 thread 视图，避免晚于 remote/requestsChanged 发送的快照覆盖精确等待状态。
            apply_claude_waiting_requests(&mut params["thread"], snapshot_requests);
            self.publish(json!({"method":"claude/history/updated","params":params}));
            self.publish(json!({"method":"remote/sidebarChanged","params":{"threadId":id}}));
        }
        if usage_changed {
            self.publish(json!({"method":"thread/tokenUsage/updated","params":{"threadId":id,"tokenUsage":usage}}));
        }
        if needs_compaction_restore && let Some(service) = self.weak.upgrade() {
            let thread_id = id.to_owned();
            tokio::spawn(async move {
                service.restore_compaction_model_background(&thread_id).await;
            });
        }
        Ok(())
    }

    async fn ingest_shared_preview(
        &self,
        id: &str,
        generation: &str,
        frame: &Value,
    ) -> anyhow::Result<()> {
        if self
            .processes
            .lock()
            .await
            .get(id)
            .is_none_or(|p| p.channel.generation != generation)
        {
            return Ok(());
        }
        let mut saved = self.saved.lock().await;
        // 终端预览只属于当前连接的内存视图（`live_preview` 不序列化），不记入改动，避免每个预览帧都触发落盘。
        let Some(c) = saved
            .conversations
            .get_mut_silent(id)
            .filter(|c| c.shared && !c.deleted)
        else {
            return Ok(());
        };
        let (Some(basis), Some(text), Some(native_user_id)) = (
            shared_preview_basis(frame),
            frame["text"].as_str(),
            frame["native_user_id"].as_str(),
        ) else {
            return Ok(());
        };
        // 预览最多 64 KiB，超过时等待正式历史；不把不完整终端数据扩展成无界正文。
        if text.trim().is_empty() || text.len() > 64 * 1024 {
            return Ok(());
        }
        let preview = SharedPreview {
            generation: generation.into(),
            native_user_id: native_user_id.into(),
            basis: basis.into(),
            text: text.into(),
        };
        let Some(turn) = c
            .turns
            .last()
            .filter(|turn| turn["status"] == "inProgress" && preview.matches(turn))
        else {
            return Ok(());
        };
        if let Some(previous) = c
            .live_preview
            .as_ref()
            .filter(|previous| previous.matches(turn))
        {
            let compact = |text: &str| {
                text.chars()
                    .filter(|character| !character.is_whitespace())
                    .collect::<String>()
            };
            let old = compact(&previous.text);
            let next = compact(text);
            if next == old || !next.starts_with(&old) {
                return Ok(());
            }
        }
        c.live_preview = Some(preview);
        let turn = c.displayed_turn(c.turns.last().unwrap());
        let thread = c.view();
        drop(saved);
        self.publish(json!({"method":"claude/history/updated","params":{
            "threadId":id,"thread":thread,"turns":[turn],"preview":true}}));
        Ok(())
    }

    async fn finish(
        &self,
        id: &str,
        failure: Option<&str>,
        interrupted: bool,
        generation: Option<&str>,
    ) -> anyhow::Result<()> {
        if self.deletions.confirmed_thread(id) { return Ok(()); }
        if id.is_empty() {
            return Ok(());
        }
        if !self
            .saved
            .read_snapshot()
            .get(id)
            .is_some_and(|c| {
                c.active()
                    && generation.is_none_or(|g| c.turns.last().is_some_and(|t| t["_process"] == g))
            })
        {
            return Ok(());
        }
        let turn = self
            .change(|saved| {
                let Some(c) = saved.conversations.get_mut(id).filter(|c| !c.deleted) else {
                    return Ok(None);
                };
                let Some(turn) = c.turns.last_mut().filter(|t| {
                    t["status"] == "inProgress"
                        && generation.is_none_or(|generation| t["_process"] == generation)
                }) else {
                    return Ok(None);
                };
                let interrupted = interrupted || turn["_stopRequested"] == true;
                turn["status"] = json!(if interrupted {
                    "interrupted"
                } else if failure.is_some() {
                    "failed"
                } else {
                    "completed"
                });
                turn["turnCompletedAtMs"] = json!(now_ms());
                if let Some(message) = failure {
                    turn["error"] = json!({"message":message});
                }
                for item in turn["items"].as_array_mut().into_iter().flatten() {
                    if item["status"] == "inProgress" {
                        item["status"] = json!(if interrupted {
                            "interrupted"
                        } else {
                            "completed"
                        });
                    }
                }
                c.updated_at = now_ms();
                c.unread = true;
                Ok(Some(turn.clone()))
            })
            .await?;
        self.requests.lock().await.remove(id);
        self.requests_changed(id).await;
        if let Some(turn) = turn {
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.conversation_naming.on_turn_settled(
                    id,
                    super::conversation_naming::SettledTurn::from_turn(&turn, None),
                );
            }
            self.publish(json!({"method":"turn/completed","params":{"threadId":id,"turn":turn}}));
        }
        Ok(())
    }

    async fn requests_changed(&self, id: &str) {
        let guard = self.requests.lock().await;
        let requests: Vec<_> = guard
            .get(id)
            .map(|r| r.values().cloned().collect())
            .unwrap_or_default();
        let revision = self.request_revision.fetch_add(1, Ordering::AcqRel) + 1;
        drop(guard);
        self.publish(json!({"method":"remote/requestsChanged","params":{
            "threadId":id,"requests":requests,"requestsKnown":true,
            "requestsEpoch":self.epoch,"requestsRevision":revision}}));
    }

    async fn respond(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let request_id = payload["requestId"]
            .as_str()
            .context("缺少 Claude 审批 ID")?;
        let request = self
            .requests
            .lock()
            .await
            .get(id)
            .and_then(|r| r.get(request_id))
            .cloned()
            .ok_or_else(|| error(409, "Claude 请求已经结束，请刷新会话"))?;
        let process = self
            .processes
            .lock()
            .await
            .get(id)
            .cloned()
            .context("Claude 进程已退出")?;
        let original = &request["_claude"];
        if original["nativeQuestion"].is_object()
            && original["nativeQuestion"]["state"] != "waiting"
        {
            return Err(error(409, "回答已经提交，正在核对原生结果，不会重复提交"));
        }
        if original["subtype"] == "native_dialog"
            && (original["dialog"]["remoteSupported"] != true
                || original["dialog"]["state"] != "waiting"
                || !matches!(payload["decision"].as_str(), Some("accept" | "decline")))
        {
            return Err(error(
                409,
                "该原生确认已提交或需在 Claude CLI 中处理，请重新读取状态",
            ));
        }
        // 用户要求网页只能关闭终端回退菜单（decline），不能从网页确认回退。
        if original["subtype"] == "native_dialog"
            && original["dialog"]["kind"] == "rewind"
            && payload["decision"] != "decline"
        {
            return Err(error(
                409,
                "网页只能关闭终端回退菜单，确认回退请在原版 Claude CLI 中操作",
            ));
        }
        let response = if request["method"] == "item/tool/requestUserInput" {
            let answers = payload["response"]["answers"]
                .as_object()
                .context("问题回答格式无效")?;
            let mut values = serde_json::Map::new();
            for question in original["input"]["questions"]
                .as_array()
                .context("Claude 问题格式无效")?
            {
                let key = question["question"]
                    .as_str()
                    .context("Claude 问题缺少文字")?;
                let answer = answers
                    .get(key)
                    .and_then(|a| a["answers"].as_array())
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .filter(|answer| !answer.trim().is_empty())
                    .context("请回答所有问题")?;
                values.insert(key.into(), json!(answer));
            }
            let mut input = original["input"].clone();
            input["answers"] = json!(values);
            json!({"behavior":"allow","updatedInput":input})
        } else {
            let mut response = match payload["decision"].as_str() {
                Some("accept") => json!({"behavior":"allow","updatedInput":original["input"]}),
                Some("decline" | "cancel") => {
                    json!({"behavior":"deny","message":"用户拒绝本次操作",
                    "interrupt":payload["decision"]=="cancel"})
                }
                _ => return Err(error(400, "Claude 仅支持本次允许、拒绝或取消")),
            };
            // 计划审批：批准时带所选原生编号，拒绝时带修改意见；只发给共享连接端，不进入 print 控制协议。
            if original["subtype"] == "native_dialog" && original["dialog"]["kind"] == "plan" {
                response["option"] = payload["option"].clone();
                response["feedback"] = payload["feedback"].clone();
            }
            response
        };
        let response = json!({"subtype":"success","request_id":request_id,"response":response});
        if process.shared {
            process
                .control(
                    json!({"subtype":"shared_answer","response":response}),
                    Some(authorization),
                )
                .await?;
        } else {
            process
                .write(
                    json!({"type":"control_response","response":response}),
                    Some(authorization),
                )
                .await?;
        }
        if let Some(requests) = self.requests.lock().await.get_mut(id) {
            requests.remove(request_id);
        }
        self.requests_changed(id).await;
        Ok(json!({"ok":true,"threadId":id,"requestId":request_id,"approvalState":"submitted"}))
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


mod projection;
#[cfg(test)]
pub(crate) use projection::input_content;
use projection::*;

#[cfg(test)]
mod tests;
