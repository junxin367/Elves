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

use super::{ApiError, HarnessAuthorization, HarnessController};
use crate::service_transport::{WriteFrame, guarded_write, spawn_writer};
use crate::session_store_bridge::MirrorConversation as _;
use elves_core::now_ms;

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
    elves_core::process::process_identity(pid).map(|(created, _)| created)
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
}

impl crate::instances::InstanceEnvConfig for WslConfig {
    // 用户要求支持本机 Windows Claude 完整接入：本机实例无 WSL 发行版与 Linux 用户，
    // 可执行路径必须为本机绝对路径且不含空字节；WSL 发行版共用统一校验。
    const VALIDATION_RULES: crate::instances::InstanceEnvValidationRules =
        crate::instances::InstanceEnvValidationRules {
            invalid_executable_error: None,
            require_empty_local_user: true,
            invalid_local_error: "本机 Claude 配置无效",
            invalid_wsl_error: "Claude WSL 配置无效",
        };

    fn env_fields(&self) -> (&str, &str, &str) {
        (&self.distribution, &self.user, &self.executable)
    }
}

crate::instances::impl_known_instance_config_source!(WslConfig);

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

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Conversation {
    #[serde(default = "claude_backend")]
    backend: String,
    id: String,
    native_id: String,
    pub(crate) project_id: Value,
    pub(crate) cwd: String,
    pub(crate) linux_cwd: String,
    pub(crate) config: WslConfig,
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
    /// 本会话已发送/入队消息引用的受管暂存原图与文件批次（OPT-058 MUST-1）：
    /// Claude 出站将暂存原图转 Base64/data: URL 后，原生 JSONL 与 `session-store.db` 均不保留磁盘路径；
    /// 随会话头信息持久化于 `harness.db`，重启冷会话常驻 `self.saved` 零唤醒 `TurnSlot`，且不被 `shared_sync` 冲掉。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) staged_batches: Vec<crate::input_files::StagedBatchKey>,
    /// OPT-046（1-b1 / 1-b5）：标记外部原生 JSONL 可能已有未同步增量（如停机 WSL 离线结算或发现扫描发现更新）；
    /// 下次在实例 `Running` 时打开历史或激活前按需只读同步并清零，彻底与 `discovered` 解耦。
    #[serde(default)]
    external_transcript_dirty: bool,
    /// OPT-046（1-b5）：上次同步原生 JSONL 时的文件修改时间（毫秒）与字节大小，供钝化会话与冷统计按需比对，避免无变更重读大文件。
    #[serde(default)]
    transcript_mtime_ms: u64,
    #[serde(default)]
    transcript_size: u64,
    /// OPT-046（1-b2）：全轮次投影内容摘要（忽略终态 `_process` 代次，0 表示存量未计算），
    /// 供冷会话 `apply_shared_snapshot` 既零击穿 `TurnSlot`（兼容大输出拆离与共享图片），又 100% 捕获任意前序轮次变更。
    #[serde(default)]
    projected_turns_digest: u64,
}

impl Conversation {
    /// 提取消息载荷引用的受管暂存批次并去重排序并入 `self.staged_batches`。
    pub(crate) fn record_staged_batches_from_payload(
        &mut self,
        state_dir: &Path,
        payload: &Value,
        owner_device_id: Option<&str>,
    ) {
        merge_staged_batches_from_payload(
            state_dir,
            payload,
            owner_device_id,
            &mut self.staged_batches,
        );
    }
}

pub(crate) fn merge_staged_batches_from_payload(
    state_dir: &Path,
    payload: &Value,
    owner_device_id: Option<&str>,
    staged_batches: &mut Vec<crate::input_files::StagedBatchKey>,
) {
    let mut found = std::collections::HashSet::new();
    crate::input_files::collect_referenced_staged_batches_from_value_with_owner(
        state_dir,
        payload,
        owner_device_id,
        &mut found,
    );
    if found.is_empty() {
        return;
    }
    let mut merged: std::collections::HashSet<crate::input_files::StagedBatchKey> =
        staged_batches.iter().cloned().collect();
    merged.extend(found);
    let mut sorted: Vec<_> = merged.into_iter().collect();
    sorted.sort();
    *staged_batches = sorted;
}

crate::session_store_bridge::impl_mirror_conversation!(Conversation, "claude");
crate::session_store_bridge::impl_backend_session_store_readers!(
    Claude,
    backend = "claude",
    map = |snap| &*snap,
    legacy_path = |svc, c| store::turns_path(&svc.directory, &c.id),
    normalize_cold = |_c| None
);
#[cfg(test)]
crate::session_store_bridge::impl_backend_store_test_helpers!(
    Claude,
    Conversation,
    backend = "claude",
    executable = "C:/bin/claude.exe",
    model = "claude-sonnet-4-5",
    extra = &[
        ("resumed", json!(true)),
        ("lastTurnStatus", json!("completed")),
        ("shared", json!(true)),
    ],
    map = |snap| &*snap,
    save = |svc, id, conv| svc
        .change(|saved| {
            saved.conversations.insert(id.to_owned(), conv);
            Ok(())
        })
        .await
);

#[derive(Clone)]
struct SharedPreviewItem {
    id: String,
    text: String,
}

#[derive(Clone)]
struct SharedPreview {
    generation: String,
    native_user_id: String,
    items: Vec<SharedPreviewItem>,
}

impl SharedPreview {
    fn matches(&self, turn: &Value) -> bool {
        let turn_ref = elves_protocol_types::TurnRef::new(turn);
        let status_ok = match turn["status"].as_str() {
            Some("inProgress" | "pending" | "unknown") => !turn_ref.native_done(),
            // 阶段 0.6 返工（T16）：出字途中点停止后先到 `status == "interrupted"`（含 T7 已标 `_nativeDone`），
            // 正式正文条目可能晚到；此时仍继续叠加未落盘预览，直到同编号正式条目落盘到达或下一轮/新代次开始。
            Some("interrupted") => true,
            _ => false,
        };
        status_ok
            && turn_ref.process() == Some(self.generation.as_str())
            && turn_ref.native_user_id() == Some(self.native_user_id.as_str())
    }

    fn text_for(&self, id: &str) -> Option<&str> {
        self.items
            .iter()
            .find(|item| item.id == id)
            .map(|item| item.text.as_str())
    }

    fn upsert(&mut self, id: String, text: String) {
        if let Some(existing) = self.items.iter_mut().find(|item| item.id == id) {
            existing.text = text;
        } else {
            self.items.push(SharedPreviewItem { id, text });
        }
    }

    /// 移除已在正式轮次中落盘的同编号条目；全部接替或轮次不再匹配时返回 true 以便清理。
    fn retain_unsettled(&mut self, turn: &Value) -> bool {
        if !self.matches(turn) {
            return true;
        }
        let settled_ids: std::collections::HashSet<&str> = turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["id"].as_str())
            .collect();
        self.items
            .retain(|item| !settled_ids.contains(item.id.as_str()));
        self.items.is_empty()
    }
}

// 用户要求 Codex、Claude 与 Antigravity 的消息操作栏统一显示真实时间；
// 统一复用 service_history::project_message_timestamps，只消费原生记录时间且不给流式未完成回复提前填时间。
fn project_claude_message_timestamps(turn: &mut Value) {
    crate::service_history::project_message_timestamps(turn);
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

/// 将匹配当前轮次的未落盘实时流式正文条目（同正式编号）叠加进轮次 `items`；
/// 供 `project_claude_displayed_turn` 与 `detail_authorized` 的 `historyFingerprint` 共用，
/// 避免流式输出中切回会话时前后端 `incompleteItemCount` 失配触发多余 `/api/read/history` 重拉。
fn append_unsettled_live_preview_items(turn: &mut Value, live_preview: Option<&SharedPreview>) {
    let preview_status = match turn["status"].as_str() {
        Some("inProgress") => "inProgress",
        Some("interrupted") => "interrupted",
        _ => "unknown",
    };
    let preview_entries: Vec<Value> = live_preview
        .filter(|preview| preview.matches(turn))
        .map(|preview| {
            preview
                .items
                .iter()
                .map(|entry| {
                    json!({
                        "id": entry.id,
                        "type": "agentMessage",
                        "text": entry.text,
                        "status": preview_status,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if let Some(items) = turn["items"].as_array_mut() {
        for entry in preview_entries {
            // 同编号正式条目已落盘时不再重复追加实时预览。
            if !items.iter().any(|existing| existing["id"] == entry["id"]) {
                items.push(entry);
            }
        }
    }
}

/// 对 Claude 轮次执行与 `Conversation::displayed_turn` 完全一致的展示投影与公开清洗：
/// - 补齐消息时间戳（`project_claude_message_timestamps`）；
/// - 按 `is_displayed_claude_item` 过滤 `statusOnly: true` 的 `claudeTaskNotification` 等内部控制项；
/// - 为可见 `userMessage` 补齐 `messageMetadata`（`turnId`、`messageId`、`editable`）；
/// - 可选叠加当前会话匹配轮次的实时 `live_preview`（与流式 `item/updated` 使用同一正式编号）；
/// - 末尾统一经 `ClaudeCompat` 白名单执行公开边界清洗。
fn project_claude_displayed_turn(
    turn: &mut Value,
    shared: bool,
    live_preview: Option<&SharedPreview>,
) {
    let turn_id = turn["id"].clone();
    let native_editable = shared && elves_protocol_types::TurnRef::new(turn).native_editable();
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
    }
    append_unsettled_live_preview_items(turn, live_preview);
    // 在完成时间戳、编辑态与流式预览投影后，统一经白名单剥离全部非契约内部 `_` 字段
    // （含 _metrics*、_claudePlan*、_claudeTasks*、_stopRequested、_nativeEditable、_claudeMessage、
    // _sdkTaskResult、_claudeAgentId 及 content[*]._nativePath），同时保留前端已依赖的 6 个契约键。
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
    pub(super) fn new_empty(
        id: String,
        native_id: String,
        project_id: Value,
        cwd: String,
        linux_cwd: String,
        config: WslConfig,
        title: String,
        shared: bool,
    ) -> Self {
        let now = now_ms();
        Self {
            backend: claude_backend(),
            id,
            native_id,
            project_id,
            cwd,
            linux_cwd,
            config,
            title,
            model: String::new(),
            effort: String::new(),
            permission_mode: None,
            permission_revision: 0,
            created_at: now,
            updated_at: now,
            pinned: false,
            unread: false,
            deleted: false,
            resumed: false,
            turns: Turns::default(),
            last_turn_status: String::new(),
            shared,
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
            staged_batches: Vec::new(),
            last_turn_outcome: Value::Null,
            external_transcript_dirty: false,
            transcript_mtime_ms: 0,
            transcript_size: 0,
            projected_turns_digest: 0,
        }
    }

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

    /// 热/冷会话共用的统计基线计算入口（未叠加实时 `with_cache_expiry`，供冷回补缓存实时刷新倒计时）。
    pub(super) fn metrics_base_from_turns<T: std::borrow::Borrow<Value>>(
        &self,
        turns: &[T],
    ) -> Value {
        // 共享 Claude 会话在审批/提问等待态（tempo == "blocked"）仍属于活跃轮次；
        // 使用 self.active() 而非 running_for_send()，避免等待审批时 durationMs 倒退冻结。
        let live_now = self.active().then(now_ms);
        if self.spent_requests.is_empty() {
            super::session_metrics::claude_at(turns, live_now)
        } else {
            let mut combined: Vec<std::borrow::Cow<'_, Value>> =
                Vec::with_capacity(turns.len() + 1);
            combined.extend(turns.iter().map(|t| std::borrow::Cow::Borrowed(t.borrow())));
            // 标记为已退役伪轮次：计入总消费去重，但不参与活跃分支缓存倒计时。
            let mut retired = json!({});
            {
                let mut retired_mut = elves_protocol_types::TurnMut::new(&mut retired);
                retired_mut.set_metrics_retired(true);
                retired_mut.set_metrics_requests(json!(self.spent_requests));
            }
            combined.push(std::borrow::Cow::Owned(retired));
            super::session_metrics::claude_at(&combined, live_now)
        }
    }

    /// 热/冷会话共用的统计计算入口：直接基于调用方提供的轮次切片计算，绝不隐式触发 `TurnSlot` 冷读。
    pub(super) fn metrics_from_turns<T: std::borrow::Borrow<Value>>(&self, turns: &[T]) -> Value {
        super::session_metrics::with_cache_expiry(
            self.metrics_base_from_turns(turns),
            &self.native_id,
        )
    }

    fn metrics(&self) -> Value {
        self.metrics_from_turns(self.turns.as_arcs())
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

    /// 判断会话是否存在尚未排空的排队消息、待生效引导或排队编辑。
    pub(super) fn has_queued_work(&self) -> bool {
        self.remote_queue.has_pending_steerings()
            || !self.remote_queue.messages(&self.queued_messages).is_empty()
            || !crate::queue_edit::build_queued_edits_snapshot(
                self.remote_queue.edit_refs(&self.id),
                &self.id,
                self.remote_queue.paused,
            )
            .is_empty()
    }

    /// 统一构造 `claude/history/updated` 的事件载荷：
    /// 始终将尚未在原生记录生效的 `pending_steerings` 轮次作为末尾轮次拼入 `turns` 与 `turnIds`，
    /// 并同步带出最新队列快照，确保排队行消失与待生效正文出现在同一次更新里完成（阶段 0.6 / 0.6-3 / P12）。
    pub(super) fn build_history_update_params(
        &self,
        epoch: &str,
        view_time: u64,
        history_changed: bool,
        changed_turn_ids: &[Value],
        completed: bool,
    ) -> Value {
        let mut view = self.view_at(view_time);
        if let Some(queue_fields) = self.queue_snapshot(epoch).as_object() {
            for (key, value) in queue_fields {
                if key != "ok" && key != "threadId" {
                    view[key] = value.clone();
                }
            }
        }
        let mut params = json!({
            "threadId": self.id,
            "thread": view,
            "turns": [],
            "metadataOnly": !history_changed,
        });
        if history_changed {
            let recent_start = self.turns.len().saturating_sub(20);
            let mut turns: Vec<Value> = self.turns[recent_start..]
                .iter()
                .filter(|t| changed_turn_ids.contains(&t["id"]))
                .map(|t| self.displayed_turn(t))
                .collect();
            let pending_turns = self
                .remote_queue
                .pending_steering_turns(self.turns.as_arcs());
            let mut turn_ids: Vec<Value> = self.turns.iter().map(|t| t["id"].clone()).collect();
            for pending in pending_turns {
                turn_ids.push(pending["id"].clone());
                turns.push(self.displayed_turn(&pending));
            }
            params["turns"] = json!(turns);
            params["turnIds"] = json!(turn_ids);
            params["sessionPlan"] = tools::session_plan(&self.turns);
            params["completed"] = json!(completed);
        }
        params
    }

    /// OPT-055：冷会话核销待生效引导时复用锁外只读 SQLite 分页元信息构造 `claude/history/updated` 推送载荷，
    /// 与 `build_history_update_params(..., true, &[], false)` 字段完全同构，绝不唤醒 `TurnSlot`。
    pub(super) fn build_history_update_params_from_cold_page(
        &self,
        epoch: &str,
        view_time: u64,
        cold_turn_ids: &[String],
        cold_plan: &Value,
    ) -> Value {
        let mut params = self.build_history_update_params(epoch, view_time, false, &[], false);
        params["metadataOnly"] = json!(false);
        let mut turn_ids: Vec<Value> = cold_turn_ids.iter().map(|tid| json!(tid)).collect();
        let mut turns = Vec::new();
        for ps in &self.remote_queue.pending_steerings {
            if !cold_turn_ids.iter().any(|tid| tid == &ps.id) {
                let pending = ps.to_turn();
                turn_ids.push(pending["id"].clone());
                turns.push(self.displayed_turn(&pending));
            }
        }
        params["turns"] = json!(turns);
        params["turnIds"] = json!(turn_ids);
        params["sessionPlan"] = cold_plan.clone();
        params["completed"] = json!(false);
        params
    }

    /// 当会话已确认非活跃（进程断开、服务启动恢复空闲会话）且仍残留 `changes.permissionMode.state == "pending"` 时，
    /// 将待生效权限变更结算对齐；因队列未排空产生的 `reason == "queued"` 且队列仍非空时不提前清除。
    pub(super) fn settle_pending_permission_when_inactive(&mut self) -> bool {
        if self.deleted || self.active() {
            return false;
        }
        if self.native_control["settings"]["changes"]["permissionMode"]["state"].as_str()
            != Some("pending")
        {
            return false;
        }
        if self.native_control["settings"]["changes"]["permissionMode"]["reason"].as_str()
            == Some("queued")
            && self.has_queued_work()
        {
            return false;
        }
        if let Some(mode) = self
            .permission_mode
            .as_deref()
            .map(str::trim)
            .filter(|mode| !mode.is_empty() && *mode != "configured")
        {
            let actual = normalize_native_permission_mode(mode);
            self.native_control["settings"]["permissionMode"] = json!(actual);
            self.native_control["settings"]["changes"]["permissionMode"]["state"] =
                json!("applied");
            self.native_control["settings"]["changes"]["permissionMode"]["actual"] = json!(actual);
            if let Some(change) =
                self.native_control["settings"]["changes"]["permissionMode"].as_object_mut()
            {
                change.remove("reason");
            }
            return true;
        }
        // 未显式指定或跟随实例配置时，不伪造离线生效模式，仅移除过期的 `pending` 变更记录。
        if let Some(changes) = self.native_control["settings"]["changes"].as_object_mut() {
            changes.remove("permissionMode");
            return true;
        }
        false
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
            // 三实例统一队列门控口径：普通/已暂停排队消息与排队草稿不阻断编辑，仅拦截发送中、待生效引导或送达未知（sending/unknown）消息。
            "messageEditReady":self.shared && self.native_status["tempo"]=="idle"
                && self.native_status["needs"].is_null() && self.native_status["sessionStatus"]!="waiting"
                && !self.remote_queue.has_pending_steerings()
                && !crate::queue_input::has_unconfirmed_message_state(
                    self.remote_queue.messages.iter().map(|m| m.state.as_str()),
                ),
            "queuedMessages":self.remote_queue.messages(&self.queued_messages),
            "queuedEdits":crate::queue_edit::build_queued_edits_snapshot(
                self.remote_queue.edit_refs(&self.id),
                &self.id,
                self.remote_queue.paused,
            ),"goal":self.native_control["goal"],"tokenUsage":self.token_usage,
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

#[derive(Default, Clone, Serialize, Deserialize)]
struct Saved {
    conversations: Conversations,
}

struct Channel {
    live: AtomicBool,
    generation: String,
    pending: Mutex<HashMap<String, oneshot::Sender<anyhow::Result<Value>>>>,
}

/// 单个 `Process` 的写端主动关闭信号与读泵自然 EOF 通知句柄，按 `Channel::generation` 登记在 `Claude::process_lifecycles` 中，
/// 使 `Process` 与 `Channel` 结构体字段保持向后兼容，同时支持钝化与停机时的无损尾帧排空。
pub(super) struct ProcessLifecycleHandle {
    writer_close_tx: std::sync::Mutex<Option<oneshot::Sender<()>>>,
    reader_done: Arc<tokio::sync::Notify>,
    reader_finished: Arc<AtomicBool>,
}

impl ProcessLifecycleHandle {
    pub(super) fn new(
        writer_close_tx: oneshot::Sender<()>,
        reader_done: Arc<tokio::sync::Notify>,
        reader_finished: Arc<AtomicBool>,
    ) -> Self {
        Self {
            writer_close_tx: std::sync::Mutex::new(Some(writer_close_tx)),
            reader_done,
            reader_finished,
        }
    }

    pub(super) fn is_writer_open(&self) -> bool {
        self.writer_close_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    pub(super) fn close_writer(&self) {
        if let Some(tx) = self
            .writer_close_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
    }

    pub(super) async fn wait_reader_eof(&self, timeout: Duration) -> bool {
        if self.reader_finished.load(Ordering::Acquire) {
            return true;
        }
        tokio::time::timeout(timeout, async {
            loop {
                let notified = self.reader_done.notified();
                if self.reader_finished.load(Ordering::Acquire) {
                    return;
                }
                notified.await;
            }
        })
        .await
        .is_ok()
    }
}

struct Process {
    // 不让读取任务持有 Process；托管底层受管句柄（WSL 为 SupervisedWslChild 走 4 阶段优雅退出）。
    _child: Mutex<Option<Box<dyn std::any::Any + Send>>>,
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
    pub(super) async fn shutdown_child_guard(&self) {
        let guard = self._child.lock().await.take();
        if let Some(guard) = guard {
            match guard.downcast::<crate::wsl_gateway::SupervisedWslChild>() {
                Ok(supervised) => {
                    let _ = supervised.graceful_shutdown().await;
                }
                Err(other) => drop(other),
            }
        }
    }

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
        run_process_control(
            &self.writer,
            &self.channel,
            self.shared,
            self.stateless_reader,
            request,
            authorization,
        )
        .await
    }

    /// 派生独立后台控制请求（不要求 `&Process` 为 `'static` 或 `Arc<Process>`）：
    /// 即使调用方因有界超时提前返回，后台任务仍会完整消费回包、清理 `channel.pending` 并按需记录 `claude.control.slow`。
    fn spawn_detached_control(
        &self,
        request: Value,
    ) -> tokio::task::JoinHandle<anyhow::Result<Value>> {
        let writer = self.writer.clone();
        let channel = Arc::clone(&self.channel);
        let shared = self.shared;
        let stateless_reader = self.stateless_reader;
        tokio::spawn(async move {
            run_process_control(&writer, &channel, shared, stateless_reader, request, None).await
        })
    }
}

async fn run_process_control(
    writer: &mpsc::Sender<WriteFrame>,
    channel: &Arc<Channel>,
    shared: bool,
    stateless_reader: bool,
    request: Value,
    authorization: Option<&HarnessAuthorization>,
) -> anyhow::Result<Value> {
    if !channel.live.load(Ordering::Acquire) {
        return Err(error(503, "Claude 进程已退出，消息尚未派发"));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let (sender, receiver) = oneshot::channel();
    channel.pending.lock().await.insert(id.clone(), sender);
    // 用户要求继续优化发送和冷启动等待：控制请求超过 1 秒才记一行（含请求类型和耗时），
    // 用真实日志定位发送路径上还有哪一步慢；快的请求不产生任何日志。
    let started = Instant::now();
    let subtype = request["subtype"].as_str().unwrap_or("").to_owned();
    let frame = json!({"type":"control_request","request_id":id,"request":request});
    let response = async {
        let mut bytes = serde_json::to_vec(&frame)?;
        let limit = if shared {
            MAX_SHARED_FRAME_BYTES
        } else {
            super::MAX_ACTION_BODY_BYTES
        };
        if bytes.len() > limit {
            return Err(error(413, "Claude 输入超过大小限制，消息尚未派发"));
        }
        bytes.push(b'\n');
        guarded_write(
            writer,
            bytes,
            authorization.map(|a| a as &dyn crate::codex_service::ServiceDispatchGuard),
            WRITE_TIMEOUT,
        )
        .await?;
        tokio::time::timeout(INITIALIZE_TIMEOUT, receiver)
            .await
            .map_err(|_| {
                // 仅对无状态只读读取器标记失活以自愈替换，严禁误伤仍在运行的活跃会话宿主进程。
                if stateless_reader {
                    channel.live.store(false, Ordering::Release);
                }
                dispatched_unknown(ApiError::new(503, "Claude 控制请求已派发，回执等待超时"))
            })?
            .map_err(|_| {
                dispatched_unknown(ApiError::new(503, "Claude 控制请求已派发，连接已关闭"))
            })?
    }
    .await;
    channel.pending.lock().await.remove(&id);
    let elapsed = started.elapsed();
    if elapsed >= SLOW_CONTROL {
        diagnose_event(
            "claude.control.slow",
            json!({"subtype":subtype,"ms":elapsed.as_millis() as u64,"ok":response.is_ok()}),
        );
    }
    response
}

/// 控制请求耗时达到这个值才写诊断日志。
const SLOW_CONTROL: Duration = Duration::from_secs(1);

/// 回收满足超时且非活跃非本机条件的 Claude 只读辅助进程槽位，并标记其通道失活。
async fn reclaim_idle_native_reader_slots<T>(
    service: &Claude,
    slots: Vec<Arc<Mutex<T>>>,
    active_instances: &std::collections::HashSet<String>,
    idle_limit: Duration,
    mut parts: impl FnMut(
        &mut T,
    ) -> (
        &Option<WslConfig>,
        Option<Instant>,
        &mut Option<Arc<Process>>,
    ),
) -> usize {
    let mut reclaimed = 0usize;
    for slot in slots {
        let mut state = slot.lock().await;
        let (config, last_used_at, process_slot) = parts(&mut state);
        let should_reclaim = process_slot.is_some()
            && config.as_ref().is_some_and(|cfg| {
                !cfg.is_local() && !active_instances.contains(&cfg.instance_id())
            })
            && last_used_at.is_some_and(|at| at.elapsed() >= idle_limit);
        if should_reclaim && let Some(process) = process_slot.take() {
            drop(state);
            service
                .graceful_shutdown_process(&process, Duration::from_secs(2))
                .await;
            reclaimed += 1;
        }
    }
    reclaimed
}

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
        // 用户确认（R25-Q3）：与 Antigravity SavedGuard 对齐，若调用方在 persist_locked 之后继续修改纯内存字段，重新允许 Drop 发布最新内存态。
        self.suppress_drop_publish.store(false, Ordering::Release);
        &mut self.guard
    }
}

impl Drop for ClaudeSavedGuard<'_> {
    fn drop(&mut self) {
        // OPT-055：无论本次持锁是否写入（`dirty` 为真或假），释放写锁前必须清零权威存档残留的 `view_pin`，
        // 防止持锁只读访问提前返回后在缓存驱逐时永久滞留 `SharedTurnVec` 强引用。
        self.guard.conversations.clear_all_view_pins();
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
    /// 按 `Channel::generation` 登记的写端关闭信号与读泵 EOF 句柄（叶子锁，绝不跨 `.await` 持有）。
    process_lifecycles: std::sync::Mutex<HashMap<String, Arc<ProcessLifecycleHandle>>>,
    /// OPT-046（1-b3/1-b4）：每会话 Virtual Actor 状态与空闲钝化元数据（叶子锁，严禁跨 `.await` 持有）。
    actor_states: std::sync::Mutex<HashMap<String, reclaim::ClaudeActorEntry>>,
    /// `release()` 关闭信号：立即唤醒退出 `750ms` 队列循环、30s 钝化巡检与 15m 只读读取器回收循环。
    shutdown_notify: tokio::sync::Notify,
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
    // 正在后台核实宿主状态与待生效引导的会话集合（值表示运行期间是否收到新的复核触发请求）。
    pending_steering_verifiers: std::sync::Mutex<HashMap<String, bool>>,
    // SDK 宿主/读取器脚本在各 WSL 实例里的路径；用来判断哪些 CLI 进程属于本程序，数据目录不变，进程生命周期内只换算一次。
    sdk_scripts: Mutex<HashMap<String, sdk::Scripts>>,
    // 各 WSL 实例下宿主机目录到 Linux 路径的换算缓存 `(instance_id, normalized_host_path) -> linux_path`，消除单次新建多次启动 wslpath。
    wsl_paths: Mutex<HashMap<(String, String), String>>,
    // 本机 Claude 实例基于 `.claude.json` 文件指纹的已信任目录读穿缓存。
    local_trust_cache: local::trust::LocalTrustCache,
    // 测试里假读取器对 holders 请求的回答：每项 {"pid":…,"mine":bool}；传入本程序脚本标记时 mine 项不算外部持有。
    #[cfg(test)]
    test_holders: std::sync::Mutex<Vec<Value>>,
    // 单元测试默认不核对持有者（没有真实 WSL 可问）；核对占用的测试装上假读取器后把它置为 false。
    #[cfg(test)]
    test_skip_holders: AtomicBool,
    #[cfg(test)]
    pub(super) test_running_wsl: std::sync::Mutex<Option<Vec<String>>>,
    // 单元测试按需覆写实例默认权限模式，避免宿主机真实 WSL 配置污染用例结果。
    #[cfg(test)]
    pub(super) test_configured_claude_mode: std::sync::Mutex<Option<String>>,
    // 可选 SDK 宿主后端覆写（生产默认 None，供测试注入假宿主覆盖重启 reconnect() 与断线重接路径，无条件编译分叉）。
    sdk_backend_override: std::sync::Mutex<Option<Arc<dyn sdk::Backend>>>,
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
    /// 阶段 0.6（2.1 / 0.6-2）：撤回或 CLI 退出后核对两遍原生记录的间隔（毫秒，默认 1000ms），
    /// 作为普通运行时字段开放给测试注入短间隔，避免引入 `cfg(test)` 生产分叉。
    pub(super) steering_recheck_interval_ms: AtomicU64,
    /// OPT-055（R2-2）：冷会话 `session_metrics` 完成一次只读回补后的有界基线结果缓存（最多 256 项），
    /// 键覆盖 `(native_id, updated_at, model, spent_requests_json)`，命中后按实时 `now_ms()` 重算 `cacheRemainingMs`
    /// 并叠加 `with_cache_expiry`，既杜绝跨 WSL 全量 JSONL 重读风暴又不冻结提示词缓存倒计时。
    pub(super) cold_metrics_backfill_cache:
        std::sync::Mutex<HashMap<String, (String, u64, String, String, Value)>>,
    /// OPT-046（1-b5）：记录冷会话 `session_metrics` 最近一次已针对某 `(mtime_ms, size)` 完成只读 JSONL 检查的指纹，
    /// 防止文件未变时 15s 轮询反复跨 WSL 重读几十 MiB 原生 JSONL。
    pub(super) cold_metrics_transcript_checked: std::sync::Mutex<HashMap<String, (u64, u64)>>,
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
        struct Adapter<'a> {
            saved: &'a mut Saved,
            session_store: &'a crate::session_store_bridge::SessionStoreBridge,
            directory: &'a Path,
        }
        impl crate::session_store_bridge::ReconcileBackend for Adapter<'_> {
            type Conv = Conversation;
            type Config = WslConfig;

            fn backend_name(&self) -> &'static str {
                "claude"
            }
            fn owns_id(id: &str) -> bool {
                Claude::owns_id(id)
            }
            fn collect_configs(&self) -> HashMap<String, WslConfig> {
                crate::session_store_bridge::collect_existing_instance_configs(
                    self.saved.conversations.values(),
                    |c| (c.config.instance_id(), c.config.clone()),
                )
            }
            fn fallback_config(&self, instance_id: &str) -> WslConfig {
                if instance_id == "claude:local" {
                    WslConfig {
                        distribution: String::new(),
                        user: String::new(),
                        executable: String::new(),
                    }
                } else {
                    WslConfig::default()
                }
            }
            fn get_existing_mut(&mut self, id: &str) -> Option<&mut Conversation> {
                self.saved.conversations.get_mut_silent(id)
            }
            fn existing_barrier_info(conv: &Conversation) -> (bool, String, &str, &[String]) {
                (
                    conv.deleted,
                    conv.config.instance_id(),
                    &conv.native_id,
                    &[],
                )
            }
            fn needs_last_turn_payload(
                &self,
                id: &str,
                index_row: &elves_session_store::SessionRecoveryIndexRow,
            ) -> bool {
                let Some(existing) = self.saved.conversations.get(id) else {
                    return true;
                };
                let index_updated_at =
                    u64::try_from(index_row.meta.updated_at_ms.max(0)).unwrap_or(0);
                // OPT-060：常规已同步 `completed` 共享 Claude 会话在 `harness.db` 中 `last_turn_outcome`
                // 通常为 `Value::Null`（无失败摘要），不应因此退化单点读取 `session_turns` 大 JSON；
                // 仅当残留活跃/等待态、非共享内联正文、本地或轻索引末轮非 `completed`、SQLite `updated_at` 领先，
                // 或已有非空 `last_turn_outcome` 对象的 `turnId` 与轻索引末轮 ID 不一致时才单点按需读取。
                if existing.native_status["tempo"] == "active"
                    || existing.native_status["sessionStatus"] == "waiting"
                    || !existing.shared
                    || existing.last_turn_status != "completed"
                    || index_updated_at > existing.updated_at
                    || (index_row.last_turn_seq.is_some()
                        && index_row.last_turn_status.as_deref() != Some("completed"))
                {
                    return true;
                }
                if existing.last_turn_outcome.is_null() {
                    return false;
                }
                if !existing.last_turn_outcome.is_object() {
                    return true;
                }
                index_row
                    .last_turn_id
                    .as_deref()
                    .is_some_and(|tid| existing.last_turn_outcome["turnId"].as_str() != Some(tid))
            }
            fn finish_existing(
                &mut self,
                snap: crate::session_store_bridge::ReconcileSnapshotView,
                meta_newer: bool,
            ) -> bool {
                let Some(existing) = self.saved.conversations.get_mut_silent(&snap.session_id)
                else {
                    return false;
                };
                let last_is_terminal = matches!(
                    snap.last_status.as_str(),
                    "completed" | "failed" | "interrupted"
                );
                let last_outcome = snap.last_turn_outcome_value();
                let stale_active_native = last_is_terminal
                    && (existing.native_status["tempo"] == "active"
                        || existing.native_status["sessionStatus"] == "waiting");
                let status_mismatch = !snap.last_status.is_empty()
                    && (existing.last_turn_status != snap.last_status
                        || (snap.last_status != "inProgress"
                            && existing.last_turn_outcome != last_outcome));
                let mut changed = false;
                if stale_active_native {
                    existing.native_status = Value::Null;
                    changed = true;
                }
                if meta_newer || status_mismatch || stale_active_native {
                    if !snap.last_status.is_empty() {
                        existing.last_turn_status = snap.last_status;
                    }
                    existing.last_turn_outcome = last_outcome;
                    // 非共享旧会话正文内联在主存档，崩溃窗口需一并从 SQLite 补回最新正文。
                    if !existing.shared
                        && let Ok(Some(turns)) = self
                            .session_store
                            .load_session_turns_hydrated_blocking(&snap.session_id)
                    {
                        existing.turns = turns.into();
                    }
                    changed = true;
                }
                changed
            }
            fn insert_recovered(
                &mut self,
                snap: crate::session_store_bridge::ReconcileSnapshotView,
                config: WslConfig,
            ) {
                let last_outcome = snap.last_turn_outcome_value();
                let title = snap.default_title();
                let created_at = snap.resolved_created_at();
                // 规范 `claude-<uuid>` 会话默认按共享模型恢复，由随后的 `load_turns_with_cache` 挂接 SQLite `TurnSlot`；
                // 非规范 ID（如历史测试 ID）无法挂接侧槽，直接从 SQLite 装入正文以保证可读。
                let is_canonical = store::turns_path(self.directory, &snap.session_id).is_some();
                let initial_turns = if is_canonical {
                    Turns::default()
                } else {
                    self.session_store
                        .load_session_turns_hydrated_blocking(&snap.session_id)
                        .ok()
                        .flatten()
                        .map(Turns::from)
                        .unwrap_or_default()
                };
                let resumed = !snap.native_id.is_empty();
                let sid = snap.session_id;
                let recovered = Conversation {
                    backend: claude_backend(),
                    id: sid.clone(),
                    native_id: snap.native_id,
                    config,
                    title,
                    created_at,
                    updated_at: snap.updated_at,
                    resumed,
                    turns: initial_turns,
                    last_turn_status: snap.last_status,
                    shared: is_canonical,
                    last_turn_outcome: last_outcome,
                    ..Conversation::default()
                };
                self.saved.conversations.insert_recovered(sid, recovered);
            }
        }
        let mut adapter = Adapter {
            saved,
            session_store,
            directory,
        };
        crate::session_store_bridge::reconcile_backend_from_session_store(
            &mut adapter,
            deletions,
            session_store,
        )
    }

    /// 构造 Claude 引擎并挂载必填 `session_store`（ARCH-R02 阶段 C / ARCH-R12）：
    /// 停写旧 `{id}.json` 后，确保重启期活跃/排队 `eager` 会话与 `has_any_content` 统一读取 SQLite 真源，
    /// 仅当 SQLite 尚未入库时才惰性回退只读旧 `{id}.json`（保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：v0.3.0）。
    pub(crate) fn new_with_session_store_and_logger(
        directory: &Path,
        session_store: Arc<crate::session_store_bridge::SessionStoreBridge>,
        diagnostic_logger: crate::diagnostic_log::DiagnosticLogger,
    ) -> anyhow::Result<Arc<Self>> {
        let mut startup = crate::session_store_bridge::open_backend_startup_context::<Saved>(
            directory,
            crate::storage::Domain::Claude,
            "claude",
        )?;
        let (storage, mut saved, deletions, turn_cache) = (
            startup.storage,
            std::mem::take(&mut startup.saved),
            startup.deletions,
            startup.turn_cache,
        );
        let mut metadata_changed = Self::reconcile_saved_from_session_store(
            &mut saved,
            &deletions,
            &session_store,
            directory,
        );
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
                && !store::conversation_has_any_content(
                    &conversation.turns,
                    directory,
                    &conversation.id,
                    &session_store,
                )
            {
                history_baseline_pending.insert(conversation.id.clone());
            }
            crate::queue_input::recover_queue_after_restart(
                &mut conversation.remote_queue.messages,
                conversation.remote_queue.edits.values_mut(),
                &mut conversation.remote_queue.paused,
                &mut conversation.remote_queue.revision,
                "消息送达结果待核对，未自动重发",
                false,
            );
            // 阶段 0.6 返工（T1）：Elves 重启不等于 Claude CLI 已退出（宿主在独立会话里继续跑），
            // 只清除上次中断的 verifying_cancel 锁，绝不把未生效引导标为 released；由后续 reconnect() 经 attach_only 核实宿主状态。
            conversation.remote_queue.reset_verifying_cancels();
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
                    // 用户确认（R25-Q2a）：仅当启动中断收尾成功落盘 session-store.db 后才清 mirror_dirty，
                    // 写入失败时保留脏标记（与 Antigravity 一致），确保后续保存补齐最新终态。
                    if session_store
                        .commit_startup_normalized_turns_blocking(
                            conversation.mirror_session_meta(),
                            &loaded,
                        )
                        .is_ok()
                    {
                        let _ = conversation.turns.take_mirror_dirty();
                    }
                }
                metadata_changed = true;
            }
            // 服务启动恢复空闲非活跃会话时，结清此前残留的待生效权限变更，避免无活跃 CLI 却永久停留在 pending。
            if conversation.settle_pending_permission_when_inactive() {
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
            process_lifecycles: std::sync::Mutex::new(HashMap::new()),
            actor_states: std::sync::Mutex::new(HashMap::new()),
            shutdown_notify: tokio::sync::Notify::new(),
            locks: Mutex::new(HashMap::new()),
            discovered_synced_at: std::sync::Mutex::new(HashMap::new()),
            catalog_store,
            sdk_catalogs: Mutex::new(HashMap::new()),
            sdk_catalog_refreshing: crate::model_catalog_cache::InflightRefreshTracker::new(),
            queue_wakeups: std::sync::Mutex::new(std::collections::HashSet::new()),
            pending_steering_verifiers: std::sync::Mutex::new(HashMap::new()),
            sdk_scripts: Mutex::new(HashMap::new()),
            wsl_paths: Mutex::new(HashMap::new()),
            local_trust_cache: local::trust::LocalTrustCache::default(),
            #[cfg(test)]
            test_holders: std::sync::Mutex::new(Vec::new()),
            #[cfg(test)]
            test_skip_holders: AtomicBool::new(true),
            #[cfg(test)]
            test_running_wsl: std::sync::Mutex::new(None),
            #[cfg(test)]
            test_configured_claude_mode: std::sync::Mutex::new(None),
            sdk_backend_override: std::sync::Mutex::new(None),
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
            steering_recheck_interval_ms: AtomicU64::new(1_000),
            cold_metrics_backfill_cache: std::sync::Mutex::new(HashMap::new()),
            cold_metrics_transcript_checked: std::sync::Mutex::new(HashMap::new()),
        });
        let weak_evict = Arc::downgrade(&service);
        turn_cache.set_eviction_hook(Arc::new(move || {
            if let Some(svc) = weak_evict.upgrade() {
                crate::turn_cache::refresh_published_after_evict(&svc.saved.published);
                // OPT-055：无环双保险——非阻塞尝试清理权威写存档中可能残留的 `view_pin`；
                // 若写锁正被持有则由 `ClaudeSavedGuard::drop` 在释放前清零。
                if let Ok(mut guard) = svc.saved.write.try_lock() {
                    guard.conversations.clear_all_view_pins();
                }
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

    pub(super) fn steering_recheck_interval(&self) -> Duration {
        Duration::from_millis(self.steering_recheck_interval_ms.load(Ordering::Acquire))
    }

    pub(super) const STORAGE_FAILED_MESSAGE: &str =
        "Claude 业务数据保存失败，已暂停新操作；请检查磁盘后退出并重新启动 Elves";

    pub(super) fn storage_failed_error() -> anyhow::Error {
        error(503, Self::STORAGE_FAILED_MESSAGE)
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
        let Some(runtime) =
            crate::session_store_bridge::attach_controller_runtime(&self.controller, controller)
        else {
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
                let Some(svc) = service.upgrade() else {
                    break;
                };
                if !svc.accepting() {
                    break;
                }
                tokio::select! {
                    _ = tick.tick() => {}
                    _ = svc.shutdown_notify.notified() => break,
                }
                if !svc.accepting() {
                    break;
                }
                svc.drain_remote_queues().await;
            }
        });
        #[cfg(not(test))]
        {
            fn spawn_periodic_reclaim_loop<F, Fut>(
                this: &Arc<Claude>,
                runtime: &tokio::runtime::Handle,
                interval: Duration,
                tick: F,
            ) where
                F: Fn(Arc<Claude>) -> Fut + Send + 'static,
                Fut: std::future::Future<Output = ()> + Send + 'static,
            {
                let service = Arc::downgrade(this);
                runtime.spawn(async move {
                    loop {
                        let Some(svc) = service.upgrade() else {
                            break;
                        };
                        if !svc.accepting() {
                            break;
                        }
                        tokio::select! {
                            _ = tokio::time::sleep(interval) => {}
                            _ = svc.shutdown_notify.notified() => break,
                        }
                        if !svc.accepting() {
                            break;
                        }
                        tick(svc).await;
                    }
                });
            }

            self.spawn_catalog_warmup(&runtime);
            // 2026-12-28 OPT-046 决策 2A：每 30s 巡检 Claude Virtual Actor 空闲钝化（5 分钟热待机 + 单实例上限 8 + 30s 纯读）。
            spawn_periodic_reclaim_loop(
                self,
                &runtime,
                reclaim::CLAUDE_RECLAIM_TICK_INTERVAL,
                |svc| async move {
                    let _ = svc.reclaim_passivation_tick().await;
                },
            );
            spawn_periodic_reclaim_loop(
                self,
                &runtime,
                NATIVE_READER_RECLAIM_INTERVAL,
                |svc| async move {
                    svc.reclaim_idle_native_readers(NATIVE_READER_IDLE_TTL)
                        .await;
                },
            );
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
                .enabled_instance_ids_with_prefix("claude:")
                .await;
            if enabled.is_empty() {
                return;
            }
            let environments = super::preferences::detect(&controller.state_dir, false).await;
            let targets: Vec<WslConfig> = super::instances::catalog(&environments)
                .into_iter()
                .filter(|instance| {
                    super::instances::is_ready_enabled_backend_instance(
                        instance, "claude", &enabled,
                    )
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
                if !config.is_local()
                    && service
                        .check_wsl_wake(&config, crate::wsl_gateway::WakePolicy::RequireRunning)
                        .await
                        .is_err()
                {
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
        reclaimed += reclaim_idle_native_reader_slots(
            self,
            disc_states,
            &active_instances,
            idle_limit,
            |state| (&state.config, state.last_used_at, &mut state.process),
        )
        .await;
        let fast_states: Vec<Arc<Mutex<FastReaderState>>> =
            self.fast_readers.lock().await.values().cloned().collect();
        reclaimed += reclaim_idle_native_reader_slots(
            self,
            fast_states,
            &active_instances,
            idle_limit,
            |state| (&state.config, state.last_used_at, &mut state.process),
        )
        .await;
        reclaimed
    }

    fn register_process_lifecycle(&self, generation: String, handle: Arc<ProcessLifecycleHandle>) {
        self.process_lifecycles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(generation, handle);
    }

    fn has_open_process_writer(&self, process: &Process) -> bool {
        self.process_lifecycles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&process.channel.generation)
            .is_none_or(|handle| handle.is_writer_open())
    }

    /// 先关闭控制信道写端触发对端尾帧刷出、等读泵自然消费完所有尾帧 EOF（确保 `retired_usage` 不丢），
    /// 再置 `channel.live = false` 并对底层 `SupervisedWslChild` 执行 4 阶段优雅退出。
    async fn graceful_shutdown_process(&self, process: &Process, reader_wait: Duration) {
        let handle = self
            .process_lifecycles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&process.channel.generation);
        if let Some(handle) = handle {
            handle.close_writer();
            let _ = handle.wait_reader_eof(reader_wait).await;
        }
        process.channel.live.store(false, Ordering::Release);
        process.shutdown_child_guard().await;
    }

    fn cleanup_process_lifecycle(&self, generation: &str) {
        let mut map = self
            .process_lifecycles
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if map
            .get(generation)
            .is_some_and(|handle| handle.is_writer_open())
        {
            map.remove(generation);
        }
    }

    /// 跨 WSL 边界统一唤醒准入门控（委托 `wsl_gateway`，单测下兼容 `test_running_wsl` 与 mock `discovery_state`）。
    pub(super) async fn check_wsl_wake(
        &self,
        config: &WslConfig,
        policy: crate::wsl_gateway::WakePolicy,
    ) -> Result<(), crate::wsl_gateway::WslStoppedError> {
        if config.is_local() {
            return Ok(());
        }
        #[cfg(test)]
        {
            if let Some(running) = self
                .test_running_wsl
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                let is_running = crate::preferences::distribution_in_running_list(
                    &config.distribution,
                    &running,
                );
                return match policy {
                    crate::wsl_gateway::WakePolicy::RequireRunning => {
                        if is_running {
                            Ok(())
                        } else {
                            crate::wsl_gateway::record_blocked_stopped();
                            Err(crate::wsl_gateway::WslStoppedError::new(
                                &config.distribution,
                            ))
                        }
                    }
                    crate::wsl_gateway::WakePolicy::AllowWake(reason) => {
                        if reason.refreshes_foreground_activity() {
                            crate::wsl_gateway::record_foreground_activity(&config.distribution);
                        }
                        if !is_running {
                            crate::wsl_gateway::record_wake();
                        }
                        Ok(())
                    }
                };
            }
            // 兼容既有单元测试向 discovery_state 直接注入存活 mock 进程的场景（只读查找，不插入空槽位）。
            if let Ok(key) = serde_json::to_string(config)
                && let Some(disc_state) = self.discovery.lock().await.get(&key).cloned()
            {
                let disc = disc_state.lock().await;
                if disc.config.as_ref() == Some(config)
                    && disc
                        .process
                        .as_ref()
                        .is_some_and(|p| p.channel.live.load(Ordering::Acquire))
                {
                    if let crate::wsl_gateway::WakePolicy::AllowWake(reason) = policy
                        && reason.refreshes_foreground_activity()
                    {
                        crate::wsl_gateway::record_foreground_activity(&config.distribution);
                    }
                    return Ok(());
                }
            }
        }
        crate::wsl_gateway::check_wsl_wake(&config.distribution, policy).await
    }

    /// 被动后台 WSL 运行态门禁：检查目标 WSL 发行版当前是否处于 `Running` 状态（命中 `wsl_gateway` 共享缓存），
    /// 绝不为侧栏自动发现或外部占用探测冷启动已停止的 WSL 发行版。
    /// 调用方不得持有 `discovery_state` 锁进入此方法。
    pub(super) async fn is_wsl_running(&self, config: &WslConfig) -> bool {
        self.check_wsl_wake(config, crate::wsl_gateway::WakePolicy::RequireRunning)
            .await
            .is_ok()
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
            service.reconcile_startup_now().await;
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
        // 立即唤醒并退出 750ms 队列调度循环、30s 钝化巡检与 15m 只读读取器回收循环。
        self.shutdown_notify.notify_waiters();
        // 退出时先阻止新派发，等已进入的操作完成登记；执行中的 CLI 由独立宿主继续，
        // 本端必须停掉全部 SdkPeer/SdkReader 与实例级读取器并清空连接表，杜绝残留孤儿。
        let _gate = self.lifecycle_gate.write().await;
        let mut to_shutdown: Vec<Arc<Process>> = Vec::new();
        {
            let mut processes = self.processes.lock().await;
            for (_, p) in processes.drain() {
                to_shutdown.push(p);
            }
        }
        {
            let mut actors = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
            for entry in actors.values_mut() {
                entry.state = reclaim::ClaudeActorState::Passivated;
                entry.cli_alive = false;
            }
        }
        {
            let mut disc = self.discovery.lock().await;
            for state in disc.values() {
                if let Some(p) = state.lock().await.process.take() {
                    to_shutdown.push(p);
                }
            }
            disc.clear();
        }
        {
            let mut fast = self.fast_readers.lock().await;
            for state in fast.values() {
                if let Some(p) = state.lock().await.process.take() {
                    to_shutdown.push(p);
                }
            }
            fast.clear();
        }
        if !to_shutdown.is_empty() {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                futures_util::future::join_all(to_shutdown.into_iter().map(|p| async move {
                    self.graceful_shutdown_process(&p, Duration::from_secs(2))
                        .await
                })),
            )
            .await;
        }
        // 退出前把合并落盘中尚未写出的内容写完；这部分可由原生日志重建，失败只记日志不阻止退出。
        self.flush_or_retry_later().await;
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
        let write_guard = self.saved.write.try_lock().ok();
        let (pinned_view_sessions, pinned_view_bytes) = crate::turn_list::summarize_pinned_views(
            conversations.iter().map(|(id, c)| (id.as_str(), &c.turns)),
            write_guard.as_ref().map(|guard| {
                guard
                    .conversations
                    .iter()
                    .map(|(id, c)| (id.as_str(), &c.turns))
            }),
        );
        let cache = self.turn_cache.stats();
        json!({"conversations":conversations.len(),"loadedTurnsConversations":loaded_conversations,
            "shared":shared,"deleted":deleted,"turns":turns,"turnItems":items,
            "turnCacheBytes":cache.total_bytes,"turnCacheMaxBytes":cache.max_bytes,
            "turnCacheEvictions":cache.evictions,
            "pinnedViewSessions":pinned_view_sessions,"pinnedViewBytes":pinned_view_bytes})
    }

    async fn shutdown_process(&self, process: &Arc<Process>) -> anyhow::Result<Value> {
        self.shutdown_process_with_options(process, false).await
    }

    async fn shutdown_process_with_options(
        &self,
        process: &Arc<Process>,
        allow_stale_background: bool,
    ) -> anyhow::Result<Value> {
        let mut req = json!({"subtype":"shared_shutdown"});
        if allow_stale_background {
            req["allowStaleBackground"] = json!(true);
        }
        tokio::time::timeout(RELEASE_TIMEOUT, process.control(req, None))
            .await
            .context("Claude 原生后台会话关闭等待超时")?
    }

    /// 仅读取用户显式落盘的 `remote-claude-wsl.json`，未配置时返回 `Ok(None)`，绝不在生产环境伪造测试发行版 `wsl-elves-us`。
    pub(crate) fn explicit_config(&self) -> anyhow::Result<Option<WslConfig>> {
        let bytes = match std::fs::read(self.directory.join("remote-claude-wsl.json")) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let config: WslConfig =
            serde_json::from_slice(&bytes).context("Claude WSL 配置格式无效")?;
        crate::instances::validate_instance_env_config(&config)?;
        Ok(Some(config))
    }

    pub(crate) fn explicit_or_test_config(&self) -> Option<WslConfig> {
        match self.explicit_config() {
            Ok(Some(cfg)) => Some(cfg),
            Ok(None) => {
                #[cfg(test)]
                {
                    let cfg = WslConfig::default();
                    crate::instances::validate_instance_env_config(&cfg)
                        .ok()
                        .map(|()| cfg)
                }
                #[cfg(not(test))]
                {
                    None
                }
            }
            Err(_) => None,
        }
    }

    pub(super) fn config(&self) -> anyhow::Result<WslConfig> {
        if let Some(config) = self.explicit_config()? {
            return Ok(config);
        }
        #[cfg(test)]
        {
            let config = WslConfig::default();
            crate::instances::validate_instance_env_config(&config)?;
            Ok(config)
        }
        #[cfg(not(test))]
        {
            Err(error(
                409,
                "未配置默认 Claude 实例，请先在设置中启用 Claude 实例",
            ))
        }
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
        let default = self
            .explicit_or_test_config()
            .map(|config| config.instance_id());
        let conversations = self.saved.read_snapshot();
        use crate::instances::KnownInstanceConfigSource as _;
        super::instances::append_known_backend_instances(
            "claude",
            default.as_deref(),
            conversations
                .values()
                .filter(|c| !c.deleted)
                .filter_map(|c| c.config.known_instance_config()),
            environments,
            instances,
        );
    }

    async fn discovery_state(
        &self,
        config: &WslConfig,
    ) -> anyhow::Result<Arc<Mutex<DiscoveryState>>> {
        crate::instances::validate_instance_env_config(config)?;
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
}

/// 启动原生 Claude CLI 时须剥离的父会话环境变量戳记（共 13 项）。
///
/// 用户要求参考 Orca 清理父 Claude 会话继承的环境变量，但明确保留 `CLAUDE_EFFORT`；
/// `CLAUDE_CODE_ENTRYPOINT` 只删除父进程继承值、不覆写为自定义标识，使原生 CLI 在 `stream-json` 下
/// 保持默认 `sdk-cli`，与 `claude_local/history.rs` 和 `claude_shared.py` 的历史解析保持一致。
/// 同步核对位置：`claude_sdk/host.py`、`claude_shared.py` 中的同名集合。
pub(crate) const CLAUDE_PARENT_SESSION_ENV_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_BRIDGE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_DESKTOP_APP_VERSION",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_ENTRYPOINT",
];

pub(crate) fn is_claude_parent_session_env_var(name: &str) -> bool {
    CLAUDE_PARENT_SESSION_ENV_VARS
        .iter()
        .any(|key| key.eq_ignore_ascii_case(name))
}

/// 从同步 `std::process::Command` 剥离父 Claude 会话继承的环境变量（按大小写不敏感匹配，兼容 Windows 变体）。
pub(crate) fn strip_claude_parent_session_env_std(command: &mut std::process::Command) {
    for key in CLAUDE_PARENT_SESSION_ENV_VARS {
        command.env_remove(key);
    }
    for (key, _) in std::env::vars_os() {
        if let Some(name) = key.to_str()
            && is_claude_parent_session_env_var(name)
        {
            command.env_remove(&key);
        }
    }
}

/// 从异步 `tokio::process::Command` 剥离父 Claude 会话继承的环境变量。
pub(crate) fn strip_claude_parent_session_env(command: &mut Command) {
    strip_claude_parent_session_env_std(command.as_std_mut());
}

/// 构造 WSL `bash -lc` 启动原生 Claude CLI 前的 `unset` 命令前缀（与 `CLAUDE_PARENT_SESSION_ENV_VARS` 同源）。
pub(crate) fn claude_wsl_unset_env_prefix() -> String {
    format!("unset {}; ", CLAUDE_PARENT_SESSION_ENV_VARS.join(" "))
}

impl Claude {
    /// 构造工作在指定项目目录或目标实例用户 Home 目录的无窗口 Claude CLI 命令（兼容本机与 WSL）。
    /// 当 `cwd` 为 `None` 或空串时，本机回退 `local_home_dir`，WSL 统一回退 `"~"`。
    pub(super) fn cli_command(config: &WslConfig, cwd: Option<&str>) -> anyhow::Result<Command> {
        crate::instances::validate_instance_env_config(config)?;
        let effective_cwd = cwd.filter(|dir| !dir.is_empty());
        if config.is_local() {
            let mut command = crate::process::hidden_tokio_command(&config.executable);
            strip_claude_parent_session_env(&mut command);
            match effective_cwd {
                Some(dir) => {
                    command.current_dir(dir);
                }
                None => {
                    command.current_dir(Self::local_home_dir()?);
                }
            }
            command.kill_on_drop(true);
            return Ok(command);
        }
        let mut command = Self::wsl(config)?;
        let script = format!("{}exec \"$@\"", claude_wsl_unset_env_prefix());
        command.args([
            "--cd",
            effective_cwd.unwrap_or("~"),
            "--exec",
            "/bin/bash",
            "-lc",
            &script,
            "--",
            &config.executable,
        ]);
        Ok(command)
    }

    /// 构造用于只读能力/版本探测的 Claude CLI 命令：在 `cli_command(..., None)` 基础上禁用自动更新与非必要联网
    /// （用户要求提升设置页切换实例速度：避免 `claude doctor` / `--help` / `--version` 发起外网连通性探测）。
    pub(super) fn home_probe_command(config: &WslConfig) -> anyhow::Result<Command> {
        crate::instances::validate_instance_env_config(config)?;
        if config.is_local() {
            let mut command = crate::process::hidden_tokio_command(&config.executable);
            strip_claude_parent_session_env(&mut command);
            command
                .current_dir(Self::local_home_dir()?)
                .env("DISABLE_AUTOUPDATER", "1")
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                .kill_on_drop(true);
            return Ok(command);
        }
        let mut command = Self::wsl(config)?;
        let script = format!(
            "{}DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 exec \"$@\"",
            claude_wsl_unset_env_prefix()
        );
        command.args([
            "--cd",
            "~",
            "--exec",
            "/bin/bash",
            "-lc",
            &script,
            "--",
            &config.executable,
        ]);
        Ok(command)
    }

    pub(super) fn wsl(config: &WslConfig) -> anyhow::Result<Command> {
        anyhow::ensure!(cfg!(windows), "当前 Claude 接入需要 Windows WSL2");
        anyhow::ensure!(!config.is_local(), "本机 Claude 实例不使用 WSL");
        crate::instances::validate_instance_env_config(config)?;
        // OPT-046（1-b1）：经 wsl_gateway 去垫片寻址启动受管 WSL 命令，显式保持 kill_on_drop(false)，
        // 配合 SupervisedWslChild 4 阶段优雅关闭消除 System32 垫片放大与硬杀孤儿泄漏。
        let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
        strip_claude_parent_session_env(&mut command);
        command.args([
            "--distribution",
            &config.distribution,
            "--user",
            &config.user,
        ]);
        Ok(command)
    }

    pub(super) fn wsl_target(config: &WslConfig) -> Option<crate::wsl_gateway::WslTarget> {
        if config.is_local() {
            None
        } else {
            Some(crate::wsl_gateway::WslTarget::new(
                &config.distribution,
                Some(&config.user),
            ))
        }
    }

    /// 经 `wsl_gateway::check_wsl_wake` 准入与记账、注入唯一 `ELVES_WSL_TOKEN`、强制 `kill_on_drop(false)`
    /// 并托管为 4 阶段优雅关闭的 [`SupervisedWslChild`]。
    pub(super) async fn spawn_supervised_wsl_command(
        config: &WslConfig,
        mut command: Command,
        context_msg: &'static str,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<crate::wsl_gateway::SupervisedWslChild> {
        if !config.is_local() {
            crate::wsl_gateway::check_wsl_wake(&config.distribution, wake_policy).await?;
        }
        let token = crate::wsl_gateway::next_wsl_token();
        crate::wsl_gateway::inject_wsl_token_env(&mut command, &token);
        command.kill_on_drop(false);
        let child = command.spawn().context(context_msg)?;
        Ok(crate::wsl_gateway::SupervisedWslChild::from_spawned(
            child,
            Self::wsl_target(config),
            token,
        ))
    }

    pub(super) fn wsl_login_exec(command: &mut Command, program: &str) {
        // 用户要求通过 WSL 启动的 Claude 与 WSL 登录环境使用同一时区；直用 `wsl --exec`
        // 不会加载 /etc/profile.d 等登录环境，统一经 bash 登录 shell 后 exec 实际程序，
        // 保留原有 stdin/stdout、进程身份和信号转发，不读取 Windows 主机时区。
        command.args(["--exec", "/bin/bash", "-lc", "exec \"$@\"", "--"]);
        command.arg(program);
    }

    async fn linux_cwd_with_policy(
        config: &WslConfig,
        cwd: &str,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<String> {
        crate::instances::validate_instance_env_config(config)?;
        if config.is_local() {
            if cwd.is_empty() {
                return Ok(
                    elves_core::strip_verbatim_prefix(&Self::local_home_dir()?, false)
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            if super::preferences::wsl_distribution(Path::new(cwd)).is_some() {
                anyhow::bail!("所选项目位于 WSL 文件系统，请选择本机目录或对应 WSL 实例");
            }
            let normalized = elves_core::strip_verbatim_prefix(Path::new(cwd), false)
                .to_string_lossy()
                .into_owned();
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
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let supervised = Self::spawn_supervised_wsl_command(
            config,
            command,
            "无法启动 Claude WSL 目录解析",
            wake_policy,
        )
        .await?;
        let output =
            crate::wsl_gateway::supervision::wait_supervised_output(supervised, WRITE_TIMEOUT)
                .await?
                .ok_or_else(|| anyhow::anyhow!("解析 WSL 项目目录超时"))?;
        anyhow::ensure!(output.status.success(), "无法访问配置的 Claude WSL 环境");
        let path = String::from_utf8(output.stdout)?.trim().to_owned();
        anyhow::ensure!(
            path.starts_with('/') && !path.contains('\n'),
            "WSL 返回无效项目目录"
        );
        Ok(path)
    }

    /// 带实例级内存缓存的 `linux_cwd` 换算：本机路径零子进程直算；WSL 路径命中后免除重复 `wsl.exe --exec wslpath`。
    pub(super) async fn resolve_linux_cwd(
        &self,
        config: &WslConfig,
        cwd: &str,
    ) -> anyhow::Result<String> {
        self.resolve_linux_cwd_with_policy(
            config,
            cwd,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserSendOrCreate,
            ),
        )
        .await
    }

    pub(super) async fn resolve_linux_cwd_with_policy(
        &self,
        config: &WslConfig,
        cwd: &str,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<String> {
        if config.is_local() {
            return Self::linux_cwd_with_policy(config, cwd, wake_policy).await;
        }
        crate::instances::validate_instance_env_config(config)?;
        let cache_key = (
            config.instance_id(),
            if cwd.is_empty() {
                "$HOME".to_owned()
            } else {
                elves_core::normalize_path_key(cwd)
            },
        );
        if let Some(cached) = self.wsl_paths.lock().await.get(&cache_key).cloned() {
            return Ok(cached);
        }
        let resolved = Self::linux_cwd_with_policy(config, cwd, wake_policy).await?;
        self.wsl_paths
            .lock()
            .await
            .insert(cache_key, resolved.clone());
        Ok(resolved)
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
            result.push(
                self.resolve_linux_cwd(&config, path.to_str().context("附件路径编码无效")?)
                    .await?,
            );
        }
        Ok(result)
    }

    /// 获取 `saved` 写锁并开启可回滚事务：双检 `is_storage_failed`，抑制 Drop 发布，捕获写前快照并 `begin()`。
    async fn begin_saved_transaction(
        &self,
    ) -> anyhow::Result<(ClaudeSavedGuard<'_>, Arc<BTreeMap<String, Conversation>>)> {
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        let mut saved_guard = self.saved.lock().await;
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        saved_guard.dirty = true;
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        saved_guard.guard.conversations.begin();
        Ok((saved_guard, prev_published))
    }

    /// 主存储提交并发布快照后，按顺序同步提交待补写的 `session-store` 镜像与延后删除；
    /// 任一步失败即标记 `storage_failed` 并返回错误。
    async fn commit_post_write_session_store_mirrors(
        &self,
        extra_commits: Vec<crate::session_store_bridge::SessionStoreCommit>,
        post_meta_delete_ids: Vec<String>,
    ) -> anyhow::Result<()> {
        if !extra_commits.is_empty()
            && let Err(failure) =
                crate::session_store_bridge::commit_batch_sync(&self.session_store, extra_commits)
                    .await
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

    /// `write_locked` 失败后的统一内存与 SQLite 补偿回滚：
    /// 事务路径传 `restore_snapshot = None` 走 `rollback()`；非事务 `persist_locked` 传 `Some(&prev_published)` 恢复快照。
    async fn handle_write_locked_failure(
        &self,
        saved: &mut Saved,
        restore_snapshot: Option<&BTreeMap<String, Conversation>>,
        failure: anyhow::Error,
        marks: Option<store::Marks>,
        rollback_plans: Vec<crate::session_store_bridge::SessionStoreRollbackPlan>,
    ) -> anyhow::Error {
        if let Some(prev_published) = restore_snapshot {
            saved.conversations.restore_snapshot(prev_published);
        } else {
            saved.conversations.rollback();
        }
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
        failure
    }

    /// 统一处理事务路径（`change` / `change_if_changed`）的 `write_locked` 结果：
    /// 成功时提交内存事务、清理待镜像集合、领用补写、发布快照并在释放 `saved` 写锁后执行后置 SQLite 镜像与删除；
    /// 失败时在持锁期间完成内存与 SQLite 补偿回滚。
    async fn commit_transaction_write_result(
        &self,
        mut saved_guard: ClaudeSavedGuard<'_>,
        prev_published: Arc<BTreeMap<String, Conversation>>,
    ) -> anyhow::Result<()> {
        let write_result = self
            .write_locked(&mut saved_guard.guard, Some(&prev_published))
            .await;
        match write_result {
            Ok((mut mirror_ids, sqlite_committed, mut post_meta_delete_ids)) => {
                let saved = &mut saved_guard.guard;
                mirror_ids.extend(Self::diff_mirror_conversation_ids(
                    &prev_published,
                    &saved.conversations,
                ));
                saved.conversations.commit();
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
                drop(saved_guard);
                self.commit_post_write_session_store_mirrors(extra_commits, post_meta_delete_ids)
                    .await
            }
            Err((failure, marks, rollback_plans)) => Err(self
                .handle_write_locked_failure(
                    &mut saved_guard.guard,
                    None,
                    failure,
                    marks,
                    rollback_plans,
                )
                .await),
        }
    }

    /// 持久修改：返回成功即表示本次触碰的会话已写入磁盘；写入失败时内存回到修改前，调用方看到错误。
    /// 用户要求缩短操作等待：只序列化并写入有改动的文件（主存档 + 本次触碰且正文有变的会话正文），
    /// 不再克隆与重写整份存档；其他会话尚未合并落盘的正文留给 `flush`，不拖慢这次操作。
    async fn change<T>(
        &self,
        change: impl FnOnce(&mut Saved) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let (mut saved_guard, prev_published) = self.begin_saved_transaction().await?;
        let value = match change(&mut saved_guard.guard) {
            Ok(value) => value,
            Err(failure) => {
                saved_guard.guard.conversations.rollback();
                return Err(failure);
            }
        };
        self.commit_transaction_write_result(saved_guard, prev_published)
            .await?;
        Ok(value)
    }

    /// 在单一 `saved` 写锁内执行条件持久修改：仅当闭包返回 `changed == true` 时落盘并发布快照，
    /// 幂等无变更分支直接回滚并免写盘，兼顾线性一致性与零多余 IO。
    async fn change_if_changed<T>(
        &self,
        change: impl FnOnce(&mut Saved) -> anyhow::Result<(T, bool)>,
    ) -> anyhow::Result<(T, bool)> {
        let (mut saved_guard, prev_published) = self.begin_saved_transaction().await?;
        let (value, changed) = match change(&mut saved_guard.guard) {
            Ok(pair) => pair,
            Err(failure) => {
                saved_guard.guard.conversations.rollback();
                return Err(failure);
            }
        };
        if !changed {
            saved_guard.guard.conversations.rollback();
            return Ok((value, false));
        }
        self.commit_transaction_write_result(saved_guard, prev_published)
            .await?;
        Ok((value, true))
    }

    /// 已持有 `saved` 锁、没有回滚需求的调用方（旧版非共享会话逐帧写入）使用；
    /// ARCH-R21（D7-A）：失败时同步回滚内存与已提交 SQLite 变更，补偿失败则置 `storage_failed` 暂停写入并写诊断日志。
    async fn persist_locked(&self, saved: &mut Saved) -> anyhow::Result<()> {
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        let diff_ids = Self::diff_mirror_conversation_ids(&prev_published, &saved.conversations);
        match self.write_locked(saved, Some(&prev_published)).await {
            Ok((committed_ids, sqlite_committed, mut post_meta_delete_ids)) => {
                // 同步吸收此前仅改内存未落盘（如 stream_event 帧）的非共享/已删会话 ID，防止主存档已清脏后漏写。
                let taken_pending = self.saved.take_pending_mirror_ids_matching(|id| {
                    saved
                        .conversations
                        .get(id)
                        .is_none_or(|c| !c.shared || c.deleted)
                });
                let (extra_commits, handled_ids) = if sqlite_committed {
                    let mut extra_ids = BTreeSet::new();
                    for id in diff_ids.iter().chain(taken_pending.iter()) {
                        if !committed_ids.contains(id) {
                            extra_ids.insert(id.clone());
                        }
                    }
                    let mut handled = committed_ids;
                    handled.extend(extra_ids.iter().cloned());
                    // 用户确认（R25-Q3）：sqlite_committed == true 时仍须补写未落盘于 committed_ids 的待镜像变更；
                    // 传 None 作为 prev_published，避免此前已发布到内存快照的 pending 变更因 prev == current 被误判跳过。
                    let commits = if extra_ids.is_empty() {
                        Vec::new()
                    } else {
                        let (commits, delete_ids) =
                            self.claim_session_store_mirrors(saved, None, &extra_ids);
                        post_meta_delete_ids.extend(delete_ids);
                        commits
                    };
                    (commits, handled)
                } else {
                    let mut extra_ids = committed_ids;
                    extra_ids.extend(diff_ids);
                    extra_ids.extend(taken_pending);
                    let commits = if extra_ids.is_empty() {
                        Vec::new()
                    } else {
                        let (commits, delete_ids) = self.claim_session_store_mirrors(
                            saved,
                            Some(&prev_published),
                            &extra_ids,
                        );
                        post_meta_delete_ids.extend(delete_ids);
                        commits
                    };
                    (commits, extra_ids)
                };
                self.saved.remove_pending_mirror_ids(&handled_ids);
                self.saved.publish(saved);
                self.commit_post_write_session_store_mirrors(extra_commits, post_meta_delete_ids)
                    .await
            }
            Err((failure, marks, rollback_plans)) => Err(self
                .handle_write_locked_failure(
                    saved,
                    Some(&prev_published),
                    failure,
                    marks,
                    rollback_plans,
                )
                .await),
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
        let rollback_plans = crate::session_store_bridge::build_pre_write_rollback_plans(
            &self.session_store,
            &pre_meta_commits,
            prev_published.is_some(),
            |id| prev_published.and_then(|map| map.get(id)),
            |old| {
                (
                    old.deleted,
                    old.mirror_session_meta(),
                    old.turns.loaded_arc(),
                )
            },
        );
        // 先经单一写入者同步原子提交非删除类 SQLite WAL 轮次与大输出，再写轻量元数据表。
        if let Err((committed_count, failure)) =
            crate::session_store_bridge::commit_batch_sync_counted(
                &self.session_store,
                pre_meta_commits,
            )
            .await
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
        // 用户确认（R25-Q3）：与 change / change_if_changed 一致，存储失败熔断后禁止继续接纳新的延迟内存写入。
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        let mut saved_guard = self.saved.lock().await;
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        let saved: &mut Saved = &mut saved_guard;
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        let value = change(saved)?;
        let changed_ids = Self::diff_mirror_conversation_ids(&prev_published, &saved.conversations);
        self.saved.publish(saved);
        self.saved.record_pending_mirror_ids(changed_ids);
        drop(saved_guard);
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
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        let started = Instant::now();
        let (main_file, pre_meta_commits, post_meta_delete_ids, rollback_plans, marks, mirror_ids) = {
            let mut saved_guard = self.saved.lock().await;
            if self.is_storage_failed() {
                return Err(Self::storage_failed_error());
            }
            let saved: &mut Saved = &mut saved_guard;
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
                    self.claim_session_store_mirrors(saved, None, &pending_ids);
                if !commits.is_empty() || !delete_ids.is_empty() {
                    self.saved.publish(saved);
                }
                drop(saved_guard);
                if !commits.is_empty()
                    && let Err(failure) =
                        crate::session_store_bridge::commit_batch_sync(&self.session_store, commits)
                            .await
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
                self.claim_session_store_mirrors(saved, None, &mirror_ids);
            // `flush()` 处理的可能是 `change_lazy` 已发布到内存的改动，
            // 因此写前直接以 SQLite 已落盘快照构造回滚计划，绝不把新内存态当成回滚目标。
            let rollback_plans = crate::session_store_bridge::build_pre_write_rollback_plans(
                &self.session_store,
                &pre_meta_commits,
                false,
                |_| Option::<&Conversation>::None,
                |old| {
                    (
                        old.deleted,
                        old.mirror_session_meta(),
                        old.turns.loaded_arc(),
                    )
                },
            );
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
        let sql_res = crate::session_store_bridge::commit_batch_sync_counted(
            &self.session_store,
            pre_meta_commits,
        )
        .await;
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
            let mut saved_guard = self.saved.lock().await;
            let saved: &mut Saved = &mut saved_guard;
            self.saved.suppress_drop_publish();
            saved.finish(&marks, outcome.is_ok());
            if outcome.is_ok() {
                self.saved.publish(saved);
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
        crate::session_store_bridge::conversation_meta_mirror_changed(
            old.mirror_meta_key(),
            new.mirror_meta_key(),
        ) || Self::loaded_turns_changed(&old.turns, &new.turns)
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

    /// SQLite 主写变更领用（ARCH-R02 / ARCH-R12 / ARCH-R21 / ARCH-R25 / ARCH-R39 S1-1）：
    /// 在持有 `saved` 写锁时调用（须在 `publish` 之前调用以清空已领走的 `mirror_dirty`）：
    /// - 非删除变更立即分配单调镜像代次、领走增量脏轮次记录并克隆 COW `Arc` 引用；
    ///   对轮次未变的热会话统一走携带零拷贝 `fallback_turns` 的 `UpdateMeta`（用户确认 R25-Q3；
    ///   ARCH-R39 S1-1 消除持锁期间同步查库阻塞，由 `spawn_blocking` 单写锁按库内是否存在该行直接判定
    ///   仅更新元数据或顺带首次补入库），冷会话传 `None` 绝不唤醒读盘；
    /// - 删除变更只收集 `post_meta_delete_ids`、不提前分配删除代次，等 `harness.db` 落盘成功后再提交，
    ///   避免元数据写盘失败时提前污染 `SessionStoreBridge` 的 `deleted` 标记或删除冷会话正文。
    fn claim_session_store_mirrors(
        &self,
        saved: &mut Saved,
        prev_published: Option<&BTreeMap<String, Conversation>>,
        candidate_ids: &BTreeSet<String>,
    ) -> (
        Vec<crate::session_store_bridge::SessionStoreCommit>,
        Vec<String>,
    ) {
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
                        claimed.push(crate::session_store_bridge::claim_update_meta_commit(
                            bridge,
                            c.mirror_session_meta(),
                            None,
                        ));
                        continue;
                    };
                    let prev = prev_published.and_then(|map| map.get(id));
                    let turns_unconfirmed = c.turns.policy().apart
                        && (c.turns.policy().flushed.is_none() || c.turns.needs_corrupt_flush());
                    // 用户确认（R25-Q3）+ ARCH-R39 S1-1：轮次未变的热会话纯元数据提交统一走携带
                    // 零拷贝 `fallback_turns` 的 `UpdateMeta`，严禁在异步持有 `saved.lock().await`
                    // 期间同步查库；若库内尚未入库由 `spawn_blocking` 单写锁顺带补齐完整轮次，
                    // 若处于失败回滚待重试/损坏待修复态则继续走 `Incremental` 确保正文完整落盘。
                    let meta_only = !c.turns.has_unmirrored_dirty()
                        && !turns_unconfirmed
                        && match prev_published {
                            None => true,
                            Some(_) => prev.is_some_and(|old| {
                                !old.deleted && !Self::loaded_turns_changed(&old.turns, &c.turns)
                            }),
                        };
                    if meta_only {
                        claimed.push(crate::session_store_bridge::claim_update_meta_commit(
                            bridge,
                            c.mirror_session_meta(),
                            Some(turns_arc),
                        ));
                        continue;
                    }
                    let dirty = c.turns.take_mirror_dirty();
                    let force_full = turns_unconfirmed && dirty.is_empty();
                    claimed.push(crate::session_store_bridge::claim_incremental_commit(
                        bridge,
                        c.mirror_session_meta(),
                        turns_arc,
                        dirty,
                        prev.map(|old| (old.deleted, old.updated_at, old.turns.loaded_arc())),
                        prev_published.is_some(),
                        force_full,
                    ));
                }
            }
        }
        (claimed, post_meta_delete_ids)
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

    fn publish(&self, event: Value) {
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.publish_backend_event("claude", event);
        }
    }

    pub(crate) async fn conversation(&self, id: &str) -> anyhow::Result<Conversation> {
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

    pub(crate) fn subagent_parent_id(id: &str) -> Option<String> {
        subagents::parse_id(id).map(|(parent, _)| parent)
    }

    /// “在终端 / WSL 打开”所需的启动参数，以及会话此刻由谁持有。只读核对，不停止任何进程；
    /// 真正关闭 Elves 的占用必须由用户确认后经 `release_for_terminal` 完成。
    pub(super) async fn open_in_session(
        self: &Arc<Self>,
        id: &str,
        prepare_launch: bool,
    ) -> anyhow::Result<Option<(super::open_in::CliSession, super::open_in::Occupancy)>> {
        if Self::is_subagent_id(id) {
            return Ok(None);
        }
        let c = self.conversation(id).await?;
        // 用户拍板（R26-Q1）：与 Antigravity 对齐，会话配置失效时温和返回 Ok(None) 隐藏该终端入口而非抛 409。
        if c.deleted
            || crate::instances::validate_instance_env_config(&c.config).is_err()
            || uuid::Uuid::parse_str(&c.native_id).is_err()
        {
            return Ok(None);
        }
        // 用户要求统一实例相关 Open in 入口：本机 Claude 开放本机 CLI 入口，WSL Claude 开放 WSL 入口，均用 --resume 进入原会话。
        let Some(launch) = super::open_in::build_local_or_wsl_cli_launch(
            c.config.is_local(),
            &c.config.executable,
            &c.config.distribution,
            &c.config.user,
            &c.linux_cwd,
        ) else {
            return Ok(None);
        };
        // 同一目录可能同时存在多个对话，终端标题绑定原生会话身份，不能激活另一实例/对话的窗口。
        let window_title =
            super::open_in::format_cli_window_title("Claude CLI", &c.title, &c.native_id);
        let occupancy = self.occupancy(&c).await?;
        // 用户要求终端直接恢复同一原生会话和权限；菜单预读不能因此启动 CLI 探测。
        let mut arguments = vec!["--resume".into(), c.native_id.clone()];
        if prepare_launch && let Some(mode) = self.resolve_launch_permission_mode(&c).await {
            arguments.extend(cli_permission_args(&c.config, &mode).await?);
        }
        Ok(Some((
            super::open_in::CliSession {
                backend: "claude",
                instance_id: c.config.instance_id(),
                launch,
                // 用户要求终端直接进入同一个对话：Claude 会话不再有可 attach 的后台任务，
                // 一律用原生会话 ID resume；打开前由用户确认并关闭 Elves 自己的占用，不能两个进程同时写同一份记录。
                arguments,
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
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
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
            super::open_in::ensure_terminal_release_allowed(false, result["stopped"] != true)?;
            // OPT-046（1-b5）：终端接手已确认停止 CLI 且无 HardPin，同步关闭 SdkReader 并从 self.processes 摘除，
            // 解除对实例级 discovery / fast_readers 15m 空闲回收的反向锁死。
            let _ = self
                .drain_and_passivate_locked(
                    id,
                    &process,
                    reclaim::PassivationReason::TerminalRelease,
                    false,
                )
                .await;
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
        crate::instances::validate_instance_env_config(config)?;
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
        wake_policy: crate::wsl_gateway::WakePolicy,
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
            config: config.clone(),
            shared: true,
            discovered: true,
            ..Conversation::default()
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
        // 统一经 sdk::write_reader_script 注入 POLLHUP 2.0s 父管道自毁看门狗，并按调用方 wake_policy 门控：
        // 发现与被动扫描传 RequireRunning 零唤醒；主动新建/目录信任确认传 AllowWake(UserSendOrCreate)。
        let path = sdk::write_reader_script(&self.directory)?;
        let linux_path = self
            .resolve_linux_cwd_with_policy(
                config,
                path.to_str().context("Claude 连接端路径编码无效")?,
                wake_policy,
            )
            .await?;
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
        self.launch(&probe, command, Some(json!({})), wake_policy)
            .await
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
    found.map(|(_, id, path)| (id, path)).unwrap_or_else(|| {
        let display_cwd = if cfg!(windows) && !config.is_local() && linux_cwd.starts_with('/') {
            crate::preferences::wsl_path(&config.distribution, linux_cwd)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| linux_cwd.to_owned())
        } else {
            linux_cwd.to_owned()
        };
        (Value::Null, display_cwd)
    })
}

mod commands;
mod discovery;
mod projection;
mod quoted_mentions;
mod reclaim;
mod runtime;
#[cfg(test)]
pub(crate) use projection::input_content;
use projection::*;
pub(crate) use quoted_mentions::QuotedMentions;

#[cfg(test)]
mod tests;
