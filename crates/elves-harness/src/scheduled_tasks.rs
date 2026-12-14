//! 本机 Harness 的定时任务存储与调度。
//!
//! 定时任务必须保存明确的实例和模型，执行时复用现有会话创建入口。
//! 这样 Codex 与 Claude 共用同一套 UI 和任务生命周期，同时仍由各自实例
//! 的原生目录、权限和执行适配器负责实际派发。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Context;
use chrono::{Datelike, LocalResult, TimeZone, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::{ApiError, HarnessAuthorization, HarnessController};

const MAX_TASKS: usize = 256;
const MAX_NAME_BYTES: usize = 160;
const MAX_PROMPT_BYTES: usize = 128 * 1024;
const MAX_CRON_BYTES: usize = 128;
// 最长向后搜索 8 年（覆盖闰年 2 月 29 日与世纪非闰年跨度），按本地日历天迭代毫秒级完成。
const MAX_CRON_SEARCH_DAYS: usize = 8 * 366;
// 限制起始时间不晚于 2100-01-01T00:00:00Z，防止 u64::MAX 饱和重复预览及 JS Date 溢出。
const MAX_START_AT_MS: u64 = 4_102_444_800_000;
// 用户确认保留最近 5 次运行记录（向后兼容旧版存储文件），供二级编辑页回看并直达历史会话。
const MAX_RECENT_RUNS: usize = 5;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduledTaskRunRecord {
    pub(crate) at_ms: u64,
    pub(crate) source: String,
    pub(crate) status: String,
    #[serde(default)]
    pub(crate) thread_id: Option<String>,
    #[serde(default)]
    pub(crate) error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduledTask {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) prompt: String,
    pub(crate) backend: String,
    pub(crate) instance_id: String,
    pub(crate) model: String,
    #[serde(default)]
    pub(crate) reasoning_effort: String,
    #[serde(default)]
    pub(crate) project_id: Option<String>,
    pub(crate) schedule: Schedule,
    pub(crate) enabled: bool,
    pub(crate) status: String,
    #[serde(default)]
    pub(crate) next_run_at_ms: Option<u64>,
    #[serde(default)]
    pub(crate) last_run_at_ms: Option<u64>,
    #[serde(default)]
    pub(crate) last_run_status: Option<String>,
    #[serde(default)]
    pub(crate) last_error: Option<String>,
    #[serde(default)]
    pub(crate) last_thread_id: Option<String>,
    #[serde(default)]
    pub(crate) recent_runs: Vec<ScheduledTaskRunRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) prior_status: Option<String>,
    pub(crate) created_at_ms: u64,
    pub(crate) updated_at_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Schedule {
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) start_at_ms: Option<u64>,
    #[serde(default)]
    pub(crate) interval_minutes: Option<u64>,
    #[serde(default)]
    pub(crate) cron: Option<String>,
    #[serde(default)]
    pub(crate) timezone: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    revision: u64,
    tasks: Vec<ScheduledTask>,
}

struct State {
    stored: Stored,
    load_failed: bool,
    // 每次运行分配唯一代际令牌，确保只有当前在途运行能回写终态，彻底杜绝双重记账或并发误杀。
    active_runs: HashMap<String, Uuid>,
}

pub(crate) struct ScheduledTasks {
    path: PathBuf,
    state: Mutex<State>,
}

impl ScheduledTasks {
    pub(crate) fn new(directory: &Path) -> anyhow::Result<Self> {
        let path = directory.join("harness-scheduled-tasks.json");
        let (mut stored, load_failed) = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Stored>(&bytes) {
                Ok(mut stored) => {
                    stored.tasks.retain(|task| valid_task_id(&task.id));
                    (stored, false)
                }
                Err(error) => {
                    Self::log_failure(&error);
                    (Stored::default(), true)
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (Stored::default(), false)
            }
            Err(error) => {
                Self::log_failure(&error);
                (Stored::default(), true)
            }
        };
        if !load_failed {
            let now = elves_core::now_ms();
            if recover_interrupted_running_tasks(&mut stored.tasks, now) {
                if let Some(next_rev) = stored.revision.checked_add(1) {
                    stored.revision = next_rev;
                }
                if let Ok(bytes) = serde_json::to_vec(&stored) {
                    if let Err(error) = crate::settings::atomic_write(&path, &bytes) {
                        Self::log_failure(&error);
                    }
                }
            }
        }
        Ok(Self {
            path,
            state: Mutex::new(State {
                stored,
                load_failed,
                active_runs: HashMap::new(),
            }),
        })
    }

    fn log_failure(error: impl std::fmt::Display) {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.scheduled_tasks_storage_failed",
            json!({"error":format!("{error:#}")}),
        );
    }

    pub(crate) async fn snapshot(&self) -> Result<Value, ApiError> {
        let state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时任务存储暂不可用，请重启 Harness 后重试",
            ));
        }
        Ok(json!({
            "ok":true,
            "revision":state.stored.revision,
            "tasks":sorted_tasks(&state.stored.tasks),
        }))
    }

    /// 只读计算计划的未来 N 次预计触发时刻，复用与真实调度器完全一致的 Cron/时区解析引擎。
    /// 编辑态传入可选 taskId 时按既有任务锚点与启用态校验，保证预览与 updateScheduledTask 校验一致。
    pub(crate) async fn preview_schedule(&self, payload: &Value) -> Result<Value, ApiError> {
        let schedule_value = payload.get("schedule").unwrap_or(payload).clone();
        let count = payload["count"].as_u64().unwrap_or(3).clamp(1, 5) as usize;
        let requested_task_id = payload
            .get("taskId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let (existing_schedule, existing_enabled) = if let Some(id) = requested_task_id {
            let state = self.state.lock().await;
            if state.load_failed {
                return Err(ApiError::new(
                    503,
                    "定时任务存储暂不可用，请重启 Harness 后重试",
                ));
            }
            match state.stored.tasks.iter().find(|task| task.id == id) {
                Some(task) => (Some(task.schedule.clone()), Some(task.enabled)),
                None => (None, None),
            }
        } else {
            (None, None)
        };
        let enabled = payload
            .get("enabled")
            .and_then(Value::as_bool)
            .or(existing_enabled)
            .unwrap_or(true);
        let now = elves_core::now_ms();
        let computed = tokio::task::spawn_blocking(move || {
            preview_schedule_runs(
                &schedule_value,
                existing_schedule.as_ref(),
                enabled,
                now,
                count,
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "定时任务计划预览暂时失败，请重试"))?;
        match computed {
            Ok((timezone, runs)) => Ok(json!({
                "ok": true,
                "valid": true,
                "timezone": timezone,
                "nextRunsMs": runs,
            })),
            Err(error) => Ok(json!({
                "ok": true,
                "valid": false,
                "message": error.message,
                "nextRunsMs": [],
            })),
        }
    }

    pub(crate) async fn action(
        &self,
        controller: &HarnessController,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        match action {
            "createScheduledTask" => {
                let now = elves_core::now_ms();
                let task = task_from_payload(payload.get("task").unwrap_or(payload), None, now)?;
                self.validate_target(controller, &task, authorization)
                    .await?;
                let task = self.insert(task).await?;
                controller.publish_event(json!({
                    "method":"remote/scheduledTasksChanged",
                    "params":{"taskId":task.id,"reason":"created"}
                }));
                Ok(json!({"ok":true,"task":task}))
            }
            "updateScheduledTask" => {
                let task_id = task_id(payload)?;
                let task_payload = payload.get("task").unwrap_or(payload);
                let now = elves_core::now_ms();
                let (candidate, expected_updated_at_ms) = {
                    let state = self.state.lock().await;
                    if state.load_failed {
                        return Err(ApiError::new(
                            503,
                            "定时任务存储暂不可用，请重启 Harness 后重试",
                        )
                        .into());
                    }
                    let existing = state
                        .stored
                        .tasks
                        .iter()
                        .find(|task| task.id == task_id)
                        .cloned()
                        .ok_or_else(|| ApiError::new(404, "定时任务不存在"))?;
                    if existing.status == "running" {
                        return Err(ApiError::new(
                            409,
                            "定时任务正在执行，请等待本次运行结束后再编辑",
                        )
                        .into());
                    }
                    let expected = existing.updated_at_ms;
                    let candidate = task_from_payload(task_payload, Some(&existing), now)?;
                    (candidate, expected)
                };
                self.validate_target(controller, &candidate, authorization)
                    .await?;
                // 重新加锁做版本 CAS 校验并用最新时间落库，防止异步 validate_target 期间并发运行/编辑丢失更新。
                let task = self
                    .replace_checked(&task_id, task_payload, expected_updated_at_ms)
                    .await?;
                controller.publish_event(json!({
                    "method":"remote/scheduledTasksChanged",
                    "params":{"taskId":task.id,"reason":"updated"}
                }));
                Ok(json!({"ok":true,"task":task}))
            }
            "deleteScheduledTask" => {
                let task_id = task_id(payload)?;
                self.remove(&task_id).await?;
                controller.publish_event(json!({
                    "method":"remote/scheduledTasksChanged",
                    "params":{"taskId":task_id,"reason":"deleted"}
                }));
                Ok(json!({"ok":true,"taskId":task_id}))
            }
            "toggleScheduledTask" => {
                let task_id = task_id(payload)?;
                let enabled = payload["enabled"]
                    .as_bool()
                    .ok_or_else(|| ApiError::new(400, "定时任务启用状态无效"))?;
                let task = self.toggle(&task_id, enabled, elves_core::now_ms()).await?;
                controller.publish_event(json!({
                    "method":"remote/scheduledTasksChanged",
                    "params":{"taskId":task.id,"reason":"toggled"}
                }));
                Ok(json!({"ok":true,"task":task}))
            }
            "runScheduledTask" => {
                let task_id = task_id(payload)?;
                let (task, run_id) = self.begin_manual(&task_id, elves_core::now_ms()).await?;
                // 立即广播 running 状态，让前端在首条会话创建期间就能看到“执行中”脉动徽章。
                controller.publish_event(json!({
                    "method":"remote/scheduledTasksChanged",
                    "params":{"taskId":task_id,"reason":"running"}
                }));
                match self
                    .run_one(controller, task, run_id, authorization, "manual")
                    .await
                {
                    Ok(result) => {
                        let unknown =
                            result.get("outcomeUnknown").and_then(Value::as_bool) == Some(true);
                        controller.publish_event(json!({
                            "method":"remote/scheduledTasksChanged",
                            "params":{"taskId":task_id,"reason": if unknown { "failed" } else { "run" }}
                        }));
                        if unknown {
                            Ok(result)
                        } else {
                            Ok(json!({"ok":true,"taskId":task_id,"result":result}))
                        }
                    }
                    Err(error) => {
                        controller.publish_event(json!({
                            "method":"remote/scheduledTasksChanged",
                            "params":{"taskId":task_id,"reason":"failed"}
                        }));
                        Err(error)
                    }
                }
            }
            _ => Err(ApiError::new(404, "不支持的定时任务操作").into()),
        }
    }

    pub(crate) async fn tick(self: &Arc<Self>, controller: &Arc<HarnessController>) {
        if controller.tunnel.is_closing() || !controller.auth.is_desktop_running() {
            return;
        }
        let due = self.claim_due(elves_core::now_ms()).await;
        if due.is_empty() {
            return;
        }
        // 并发派发到期任务并立即广播 running，避免多个到期任务在主后台循环中串行阻塞定时消息与彼此调度。
        for (task, run_id) in due {
            controller.publish_event(json!({
                "method":"remote/scheduledTasksChanged",
                "params":{"taskId":task.id,"reason":"running"}
            }));
            let service = Arc::clone(self);
            let controller = Arc::clone(controller);
            tokio::spawn(async move {
                let device = controller.auth.desktop_device_snapshot().await;
                let Some(device) = device else {
                    service
                        .finish_run(
                            &task.id,
                            run_id,
                            None,
                            "scheduled",
                            TaskRunOutcome::Error {
                                message: "Elves 本机授权尚未就绪",
                            },
                        )
                        .await;
                    controller.publish_event(json!({
                        "method":"remote/scheduledTasksChanged",
                        "params":{"taskId":task.id,"reason":"failed"}
                    }));
                    return;
                };
                let authorization = controller.authorization(device, Some("runScheduledTask"));
                let reason = match service
                    .run_one(
                        &controller,
                        task.clone(),
                        run_id,
                        &authorization,
                        "scheduled",
                    )
                    .await
                {
                    Ok(result)
                        if result.get("outcomeUnknown").and_then(Value::as_bool) != Some(true) =>
                    {
                        "completed"
                    }
                    Ok(_) | Err(_) => "failed",
                };
                controller.publish_event(json!({
                    "method":"remote/scheduledTasksChanged",
                    "params":{"taskId":task.id,"reason":reason}
                }));
            });
        }
    }

    async fn insert(&self, mut task: ScheduledTask) -> Result<ScheduledTask, ApiError> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时任务存储暂不可用，请重启 Harness 后重试",
            ));
        }
        if state.stored.tasks.len() >= MAX_TASKS {
            return Err(ApiError::new(409, "定时任务数量已达上限"));
        }
        task.created_at_ms = elves_core::now_ms();
        task.updated_at_ms = task.created_at_ms;
        save_locked(&self.path, &mut state, |stored| {
            stored.tasks.push(task.clone());
            Ok(())
        })?;
        Ok(task)
    }

    async fn validate_target(
        &self,
        controller: &HarnessController,
        task: &ScheduledTask,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<()> {
        let mut payload = json!({
            "backend":task.backend,
            "instanceId":task.instance_id,
            "includeAvailable":true
        });
        if let Some(project_id) = task.project_id.as_deref() {
            payload["projectId"] = json!(project_id);
        }
        let catalog = controller
            .call_backend("models", payload, authorization)
            .await?;
        let found = catalog["data"].as_array().is_some_and(|rows| {
            rows.iter().any(|row| {
                row["id"] == task.model
                    || row["model"] == task.model
                    || row["requestModel"] == task.model
            })
        });
        if !found {
            return Err(ApiError::new(409, "所选模型不属于当前实例，已拒绝保存定时任务").into());
        }
        Ok(())
    }

    async fn replace_checked(
        &self,
        task_id: &str,
        task_payload: &Value,
        expected_updated_at_ms: u64,
    ) -> Result<ScheduledTask, ApiError> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时任务存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let Some(existing) = state
            .stored
            .tasks
            .iter()
            .find(|current| current.id == task_id)
            .cloned()
        else {
            return Err(ApiError::new(404, "定时任务不存在"));
        };
        if existing.status == "running" {
            return Err(ApiError::new(
                409,
                "定时任务正在执行，请等待本次运行结束后再编辑",
            ));
        }
        if existing.updated_at_ms != expected_updated_at_ms {
            return Err(ApiError::new(
                409,
                "定时任务在保存期间已被更新或执行，请刷新后重试",
            ));
        }
        let now = elves_core::now_ms();
        let updated = task_from_payload(task_payload, Some(&existing), now)?;
        save_task_replacement_locked(&self.path, &mut state, task_id, &updated)?;
        Ok(updated)
    }

    async fn remove(&self, id: &str) -> Result<(), ApiError> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时任务存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let Some(existing) = state.stored.tasks.iter().find(|task| task.id == id) else {
            return Err(ApiError::new(404, "定时任务不存在"));
        };
        if existing.status == "running" {
            return Err(ApiError::new(
                409,
                "定时任务正在执行，请等待本次运行结束后再删除",
            ));
        }
        save_locked(&self.path, &mut state, |stored| {
            stored.tasks.retain(|task| task.id != id);
            Ok(())
        })
    }

    async fn begin_manual(&self, id: &str, now: u64) -> Result<(ScheduledTask, Uuid), ApiError> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时任务存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let mut task = state
            .stored
            .tasks
            .iter()
            .find(|task| task.id == id)
            .cloned()
            .ok_or_else(|| ApiError::new(404, "定时任务不存在"))?;
        if task.status == "running" {
            return Err(ApiError::new(409, "定时任务正在执行，请等待本次运行结束"));
        }
        let prior_status = task.status.clone();
        // 手动运行也先持久化 running 与原状态，避免连续点击、并发调度或重启恢复丢失原语义。
        task.prior_status = Some(prior_status);
        task.status = "running".into();
        task.updated_at_ms = now;
        save_task_replacement_locked(&self.path, &mut state, id, &task)?;
        let run_id = Uuid::new_v4();
        state.active_runs.insert(id.to_owned(), run_id);
        Ok((task, run_id))
    }

    async fn toggle(&self, id: &str, enabled: bool, now: u64) -> Result<ScheduledTask, ApiError> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时任务存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let mut updated = state
            .stored
            .tasks
            .iter()
            .find(|task| task.id == id)
            .cloned()
            .ok_or_else(|| ApiError::new(404, "定时任务不存在"))?;
        if updated.status == "running" {
            return Err(ApiError::new(409, "定时任务正在执行，请等待本次运行结束"));
        }
        // 重新启用一次性任务前必须核验目标时刻仍在未来，防止对已完成或已过期任务打开开关瞬间静默触发。
        if enabled
            && updated.schedule.kind == "once"
            && updated.schedule.start_at_ms.is_none_or(|at| at <= now)
        {
            return Err(ApiError::new(
                400,
                "一次性任务的执行时间已过，请编辑并重新设置未来时间",
            ));
        }
        updated.enabled = enabled;
        updated.status = if enabled { "active" } else { "paused" }.into();
        if enabled {
            // 重新启用后清理卡片顶部当前告警条，历史失败记录仍在 recent_runs 保留可查。
            updated.last_error = None;
        }
        updated.next_run_at_ms = enabled
            .then(|| next_run_at(&updated.schedule, now))
            .transpose()
            .map_err(|error| ApiError::new(400, error.to_string()))?
            .flatten();
        updated.updated_at_ms = now;
        save_task_replacement_locked(&self.path, &mut state, id, &updated)?;
        Ok(updated)
    }

    async fn claim_due(&self, now: u64) -> Vec<(ScheduledTask, Uuid)> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Vec::new();
        }
        let has_due = state.stored.tasks.iter().any(|task| {
            task.enabled
                && matches!(task.status.as_str(), "active" | "error")
                && task.next_run_at_ms.is_some_and(|at| at <= now)
        });
        if !has_due {
            return Vec::new();
        }
        // 在 save_locked 克隆体闭包内原子修改并落盘，写盘失败不污染内存也不派发会话。
        let mut claimed = Vec::new();
        if let Err(error) = save_locked(&self.path, &mut state, |stored| {
            for task in &mut stored.tasks {
                if !task.enabled
                    || !matches!(task.status.as_str(), "active" | "error")
                    || task.next_run_at_ms.is_none_or(|at| at > now)
                {
                    continue;
                }
                let run_id = Uuid::new_v4();
                let prior = task.status.clone();
                task.prior_status = Some(prior);
                task.status = "running".into();
                task.updated_at_ms = now;
                task.next_run_at_ms = if task.schedule.kind == "once" {
                    None
                } else {
                    next_run_at(&task.schedule, now).ok().flatten()
                };
                claimed.push((task.clone(), run_id));
            }
            Ok(())
        }) {
            Self::log_failure(&anyhow::anyhow!("{error}"));
            return Vec::new();
        }
        for (task, run_id) in &claimed {
            state.active_runs.insert(task.id.clone(), *run_id);
        }
        claimed
    }

    async fn run_one(
        &self,
        controller: &HarnessController,
        task: ScheduledTask,
        run_id: Uuid,
        authorization: &HarnessAuthorization,
        source: &str,
    ) -> anyhow::Result<Value> {
        if let Err(error) = authorization.check().await {
            let message = error.to_string();
            self.finish_run(
                &task.id,
                run_id,
                None,
                source,
                TaskRunOutcome::Error { message: &message },
            )
            .await;
            return Err(error);
        }
        let mut payload = json!({
            "backend":task.backend,
            "instanceId":task.instance_id,
            "model":task.model,
            "prompt":task.prompt,
        });
        if !task.reasoning_effort.is_empty() {
            payload["reasoningEffort"] = json!(task.reasoning_effort);
        }
        if let Some(project_id) = task.project_id.as_deref() {
            payload["projectId"] = json!(project_id);
        }
        let result = match controller
            .call_backend("create", payload, authorization)
            .await
        {
            Ok(result) => result,
            Err(error) => {
                let message = error.to_string();
                self.finish_run(
                    &task.id,
                    run_id,
                    None,
                    source,
                    TaskRunOutcome::Error { message: &message },
                )
                .await;
                return Err(error);
            }
        };
        let thread_id = result["conversationId"]
            .as_str()
            .or_else(|| result["threadId"].as_str())
            .map(str::to_owned);
        // 严格核验首轮发送回执 ok === true 且非 outcomeUnknown；
        // 会话已建但首轮结果待核对时必须按失败落库并保留已建会话 ID，同时向上透出 outcomeUnknown 避免误标 notSent。
        let ok = result.get("ok").and_then(Value::as_bool) == Some(true);
        let outcome_unknown = result.get("outcomeUnknown").and_then(Value::as_bool) == Some(true);
        if !ok || outcome_unknown {
            let message = result["message"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("会话已创建，但首条定时提示派发结果未确认");
            self.finish_run(
                &task.id,
                run_id,
                thread_id.clone(),
                source,
                TaskRunOutcome::Error { message },
            )
            .await;
            if outcome_unknown {
                return Ok(json!({
                    "ok": false,
                    "outcomeUnknown": true,
                    "taskId": task.id,
                    "threadId": thread_id,
                    "message": message,
                }));
            }
            return Err(ApiError::new(409, message).into());
        }
        let now = elves_core::now_ms();
        self.finish_run(
            &task.id,
            run_id,
            thread_id,
            source,
            TaskRunOutcome::Success { now },
        )
        .await;
        Ok(result)
    }

    async fn finish_run(
        &self,
        id: &str,
        run_id: Uuid,
        thread_id: Option<String>,
        source: &str,
        outcome: TaskRunOutcome<'_>,
    ) {
        let mut state = self.state.lock().await;
        if state.load_failed {
            state.active_runs.remove(id);
            return;
        }
        if state.active_runs.get(id) != Some(&run_id) {
            return;
        }
        state.active_runs.remove(id);
        let now = match outcome {
            TaskRunOutcome::Success { now } => now,
            TaskRunOutcome::Error { .. } => elves_core::now_ms(),
        };
        let Some(mut updated) = state
            .stored
            .tasks
            .iter()
            .find(|current| current.id == id)
            .cloned()
        else {
            return;
        };
        if matches!(outcome, TaskRunOutcome::Error { .. }) && updated.status != "running" {
            return;
        }
        let prior_status = updated.prior_status.take().unwrap_or_default();
        updated.last_run_at_ms = Some(now);
        if thread_id.is_some() {
            updated.last_thread_id = thread_id.clone();
        }
        updated.updated_at_ms = now;
        match outcome {
            TaskRunOutcome::Success { .. } => {
                updated.last_run_status = Some("success".into());
                updated.last_error = None;
                push_recent_run(
                    &mut updated,
                    ScheduledTaskRunRecord {
                        at_ms: now,
                        source: source.to_owned(),
                        status: "success".into(),
                        thread_id,
                        error: None,
                    },
                );
                if updated.schedule.kind == "once" {
                    // 用户确认：手动「立即运行」仅记录本次试跑结果，不取消尚在未来的原定一次性计划；
                    // 到期自动触发、过期失败重试成功或计划时刻已过时，仍标记 completed 并停用。
                    let keep_future_once = source == "manual"
                        && updated.enabled
                        && updated.schedule.start_at_ms.is_some_and(|at| at > now);
                    if keep_future_once {
                        updated.status = "active".into();
                        updated.next_run_at_ms = updated.schedule.start_at_ms;
                    } else if source == "manual" && !updated.enabled {
                        let expired = updated.schedule.start_at_ms.is_none_or(|at| at <= now);
                        updated.status = if prior_status == "completed"
                            || (prior_status == "error" && expired)
                        {
                            "completed"
                        } else {
                            "paused"
                        }
                        .into();
                        updated.next_run_at_ms = None;
                    } else {
                        updated.enabled = false;
                        updated.status = "completed".into();
                        updated.next_run_at_ms = None;
                    }
                } else if updated.enabled {
                    updated.status = "active".into();
                    updated.next_run_at_ms = next_run_at(&updated.schedule, now).ok().flatten();
                } else {
                    updated.status = "paused".into();
                    updated.next_run_at_ms = None;
                }
            }
            TaskRunOutcome::Error { message } => {
                let truncated: String = message.chars().take(512).collect();
                updated.last_run_status = Some("failed".into());
                updated.last_error = Some(truncated.clone());
                push_recent_run(
                    &mut updated,
                    ScheduledTaskRunRecord {
                        at_ms: now,
                        source: source.to_owned(),
                        status: "failed".into(),
                        thread_id,
                        error: Some(truncated),
                    },
                );
                if updated.schedule.kind == "once" {
                    let keep_future_once = source == "manual"
                        && updated.enabled
                        && updated.schedule.start_at_ms.is_some_and(|at| at > now);
                    if keep_future_once {
                        updated.status = "error".into();
                        updated.next_run_at_ms = updated.schedule.start_at_ms;
                    } else if updated.enabled {
                        updated.enabled = false;
                        updated.status = "error".into();
                        updated.next_run_at_ms = None;
                    } else {
                        // 过期一次性任务失败态（enabled=false, status=error）手动重试再失败时保留 error 语义。
                        updated.status = match prior_status.as_str() {
                            "error" => "error",
                            "completed" => "completed",
                            _ => "paused",
                        }
                        .into();
                        updated.next_run_at_ms = None;
                    }
                } else {
                    updated.status = if updated.enabled { "error" } else { "paused" }.into();
                    if updated.enabled {
                        updated.next_run_at_ms = next_run_at(&updated.schedule, now).ok().flatten();
                    } else {
                        updated.next_run_at_ms = None;
                    }
                }
            }
        }
        if let Err(error) = save_task_replacement_locked(&self.path, &mut state, id, &updated) {
            Self::log_failure(&anyhow::anyhow!("{error}"));
            // 会话已真实创建，若落盘遇瞬时错误仍更新内存终态，避免任务永久卡死在 running 且不丢失 threadId。
            if let Some(current) = state
                .stored
                .tasks
                .iter_mut()
                .find(|current| current.id == id)
            {
                *current = updated;
            }
        }
    }
}

enum TaskRunOutcome<'a> {
    Success { now: u64 },
    Error { message: &'a str },
}

fn push_recent_run(task: &mut ScheduledTask, record: ScheduledTaskRunRecord) {
    task.recent_runs.insert(0, record);
    task.recent_runs.truncate(MAX_RECENT_RUNS);
}

fn recover_interrupted_running_tasks(tasks: &mut [ScheduledTask], now: u64) -> bool {
    let mut changed = false;
    for task in tasks.iter_mut() {
        if task.status != "running" {
            continue;
        }
        changed = true;
        let prior = task.prior_status.take();
        let reason = "上次执行因服务重启中断".to_owned();
        task.last_run_at_ms = Some(now);
        task.last_run_status = Some("failed".into());
        task.last_error = Some(reason.clone());
        push_recent_run(
            task,
            ScheduledTaskRunRecord {
                at_ms: now,
                source: "recovery".into(),
                status: "failed".into(),
                thread_id: None,
                error: Some(reason),
            },
        );
        task.updated_at_ms = now;
        if !task.enabled {
            task.status = match prior.as_deref() {
                Some("completed") => "completed",
                Some("error") => "error",
                _ => "paused",
            }
            .into();
            task.next_run_at_ms = None;
        } else if task.schedule.kind == "once" {
            if task.schedule.start_at_ms.is_some_and(|at| at > now) {
                task.status = "error".into();
                task.next_run_at_ms = task.schedule.start_at_ms;
            } else {
                task.enabled = false;
                task.status = "error".into();
                task.next_run_at_ms = None;
            }
        } else {
            task.status = "error".into();
            task.next_run_at_ms = next_run_at(&task.schedule, now).ok().flatten();
        }
    }
    changed
}

fn save_locked(
    path: &Path,
    state: &mut State,
    change: impl FnOnce(&mut Stored) -> anyhow::Result<()>,
) -> Result<(), ApiError> {
    let mut next = state.stored.clone();
    change(&mut next).map_err(|error| ApiError::new(500, error.to_string()))?;
    next.revision = next
        .revision
        .checked_add(1)
        .ok_or_else(|| ApiError::new(409, "定时任务版本已达上限"))?;
    let bytes = serde_json::to_vec(&next).map_err(|error| ApiError::new(500, error.to_string()))?;
    crate::settings::atomic_write(path, &bytes)
        .map_err(|error| ApiError::new(503, format!("无法保存定时任务：{error}")))?;
    state.stored = next;
    Ok(())
}

fn save_task_replacement_locked(
    path: &Path,
    state: &mut State,
    id: &str,
    replacement: &ScheduledTask,
) -> Result<(), ApiError> {
    save_locked(path, state, |stored| {
        let current = stored
            .tasks
            .iter_mut()
            .find(|current| current.id == id)
            .context("定时任务不存在")?;
        *current = replacement.clone();
        Ok(())
    })
}

fn sorted_tasks(tasks: &[ScheduledTask]) -> Vec<ScheduledTask> {
    let mut tasks = tasks.to_vec();
    tasks.sort_by_key(|task| {
        (
            task.next_run_at_ms.unwrap_or(u64::MAX),
            task.created_at_ms,
            task.id.clone(),
        )
    });
    tasks
}

fn task_id(payload: &Value) -> Result<String, ApiError> {
    let id = payload["taskId"]
        .as_str()
        .filter(|id| valid_task_id(id))
        .ok_or_else(|| ApiError::new(400, "定时任务标识无效"))?;
    Ok(id.to_owned())
}

fn valid_task_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok()
}

fn task_from_payload(
    payload: &Value,
    existing: Option<&ScheduledTask>,
    now: u64,
) -> Result<ScheduledTask, ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "定时任务参数无效"))?;
    let string_field = |key: &str, fallback: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or(fallback)
            .trim()
            .to_owned()
    };
    let name = string_field(
        "name",
        existing.map(|task| task.name.as_str()).unwrap_or(""),
    );
    let prompt = object
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or_else(|| existing.map(|task| task.prompt.as_str()).unwrap_or(""))
        .to_owned();
    let instance_id = string_field(
        "instanceId",
        existing.map(|task| task.instance_id.as_str()).unwrap_or(""),
    );
    let model = string_field(
        "model",
        existing.map(|task| task.model.as_str()).unwrap_or(""),
    );
    let reasoning_effort = string_field(
        "reasoningEffort",
        existing
            .map(|task| task.reasoning_effort.as_str())
            .unwrap_or(""),
    );
    if name.is_empty() || name.len() > MAX_NAME_BYTES || name.chars().any(char::is_control) {
        return Err(ApiError::new(400, "任务名称需为 1–160 字节"));
    }
    // 定时任务提示是用户可编辑的多行文本；保留换行、回车和制表符，只拦截其他控制字符。
    if prompt.trim().is_empty()
        || prompt.len() > MAX_PROMPT_BYTES
        || prompt
            .chars()
            .any(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
    {
        return Err(ApiError::new(400, "执行提示需为 1–128 KiB"));
    }
    if !valid_instance_id(&instance_id) {
        return Err(ApiError::new(400, "必须先选择有效的会话实例"));
    }
    if model.is_empty() || model.len() > 256 || model.chars().any(char::is_control) {
        return Err(ApiError::new(400, "必须先选择有效的请求模型"));
    }
    // 与前端 display-labels.js 及规范对齐：允许空值（模型默认）及合法 ASCII 协议标识（含未来目录扩展档位，上限 32 字节），
    // 拦截控制字符、空白或中文误传，具体支持范围交由目标实例与模型校验。
    if !reasoning_effort.is_empty()
        && (reasoning_effort.len() > 32
            || !reasoning_effort
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
    {
        return Err(ApiError::new(400, "思考深度无效"));
    }
    let backend = instance_id.split(':').next().unwrap_or("");
    if object
        .get("backend")
        .and_then(Value::as_str)
        .is_some_and(|value| value != backend)
    {
        return Err(ApiError::new(409, "会话类型与实例不匹配"));
    }
    // 用户确认方案 A（2026-12-01）：Antigravity 定时任务创建/编辑前置拦截非法 /goal 控制子命令，避免到期派发才失败。
    if backend == "antigravity" {
        super::antigravity::validate_goal_control_prompt(&prompt)?;
    }
    // 显式传入 projectId: "" 或 null 时允许清空项目绑定回独立工作区；仅未传键时继承旧值。
    let project_id = if object.contains_key("projectId") {
        object
            .get("projectId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    } else {
        existing.and_then(|task| task.project_id.clone())
    };
    if project_id.as_deref().is_some_and(|value| {
        value.len() > 160 || !value.bytes().all(|byte| byte.is_ascii_graphic())
    }) {
        return Err(ApiError::new(400, "项目标识无效"));
    }
    let enabled = object
        .get("enabled")
        .and_then(Value::as_bool)
        .or_else(|| existing.map(|task| task.enabled))
        .unwrap_or(true);
    let schedule_value = object
        .get("schedule")
        .cloned()
        .or_else(|| existing.map(|task| serde_json::to_value(&task.schedule).unwrap()))
        .ok_or_else(|| ApiError::new(400, "缺少执行计划"))?;
    let schedule = parse_schedule(
        &schedule_value,
        existing.map(|task| &task.schedule),
        enabled,
        now,
    )?;
    let id = existing
        .map(|task| task.id.clone())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let next_run_at_ms = if enabled {
        next_run_at(&schedule, now).map_err(|error| ApiError::new(400, error.to_string()))?
    } else {
        None
    };
    let created_at_ms = existing.map(|task| task.created_at_ms).unwrap_or(now);
    let status = if enabled {
        "active"
    } else if existing.is_some_and(|task| task.status == "completed")
        && schedule.kind == "once"
        && schedule.start_at_ms.is_none_or(|at| at <= now)
    {
        "completed"
    } else {
        "paused"
    };
    Ok(ScheduledTask {
        id,
        name,
        prompt,
        backend: backend.to_owned(),
        instance_id,
        model,
        reasoning_effort,
        project_id,
        schedule,
        enabled,
        status: status.into(),
        next_run_at_ms,
        last_run_at_ms: existing.and_then(|task| task.last_run_at_ms),
        last_run_status: existing.and_then(|task| task.last_run_status.clone()),
        last_error: None,
        last_thread_id: existing.and_then(|task| task.last_thread_id.clone()),
        recent_runs: existing
            .map(|task| task.recent_runs.clone())
            .unwrap_or_default(),
        prior_status: None,
        created_at_ms,
        updated_at_ms: now,
    })
}

fn valid_instance_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b":_-".contains(&byte))
        && matches!(
            id.split(':').next().unwrap_or(""),
            "codex" | "claude" | "antigravity"
        )
}

fn parse_schedule(
    value: &Value,
    existing: Option<&Schedule>,
    enabled: bool,
    now: u64,
) -> Result<Schedule, ApiError> {
    let object = value
        .as_object()
        .ok_or_else(|| ApiError::new(400, "执行计划无效"))?;
    let kind = object
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    let start_at_ms = object.get("startAtMs").and_then(Value::as_u64);
    let interval_minutes = object.get("intervalMinutes").and_then(Value::as_u64);
    let cron = object
        .get("cron")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let timezone = object
        .get("timezone")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if timezone
        .as_deref()
        .is_some_and(|value| !elves_core::is_single_line_text(value, Some(80), false))
    {
        return Err(ApiError::new(400, "时区标识无效"));
    }
    if timezone.is_some() && parse_timezone(timezone.as_deref()).is_err() {
        return Err(ApiError::new(400, "时区标识无效"));
    }
    if start_at_ms.is_some_and(|at| at > MAX_START_AT_MS) {
        return Err(ApiError::new(400, "首次执行时间超出有效范围"));
    }
    let schedule = Schedule {
        kind,
        start_at_ms,
        interval_minutes,
        cron,
        timezone,
    };
    match schedule.kind.as_str() {
        "once" => {
            let allow_existing_past = !enabled
                && existing.is_some_and(|prev| {
                    prev.kind == "once" && prev.start_at_ms == schedule.start_at_ms
                });
            if !allow_existing_past && schedule.start_at_ms.is_none_or(|at| at <= now) {
                return Err(ApiError::new(400, "一次性任务必须选择未来时间"));
            }
        }
        "interval" => {
            let minutes = schedule.interval_minutes.unwrap_or(0);
            if !(1..=525_600).contains(&minutes) {
                return Err(ApiError::new(400, "周期必须为 1–525600 分钟"));
            }
            // 编辑已有周期任务时允许保留原历史起始锚点（由 next_run_at 自动推进到未来槽位），
            // 避免只修改提示词或模型时因 startAtMs 已过期被拒。
            let keep_existing_anchor = existing.is_some_and(|prev| {
                prev.kind == "interval"
                    && prev.start_at_ms.is_some()
                    && prev.start_at_ms == schedule.start_at_ms
            });
            if !keep_existing_anchor && schedule.start_at_ms.is_none_or(|at| at <= now) {
                return Err(ApiError::new(400, "周期任务必须选择未来的首次执行时间"));
            }
        }
        "cron" => {
            let expression = schedule.cron.as_deref().unwrap_or("");
            if expression.len() > MAX_CRON_BYTES
                || ParsedCron::parse(expression, schedule.timezone.as_deref())
                    .and_then(|parsed| parsed.next_after(now))
                    .is_none()
            {
                return Err(ApiError::new(
                    400,
                    "Cron 表达式无效或未来没有可匹配的触发时间",
                ));
            }
        }
        _ => return Err(ApiError::new(400, "执行计划类型无效")),
    }
    Ok(schedule)
}

fn preview_schedule_runs(
    value: &Value,
    existing: Option<&Schedule>,
    enabled: bool,
    now: u64,
    count: usize,
) -> Result<(String, Vec<u64>), ApiError> {
    let schedule = parse_schedule(value, existing, enabled, now)?;
    let timezone = schedule
        .timezone
        .clone()
        .unwrap_or_else(|| "UTC".to_owned());
    let mut runs = Vec::with_capacity(count);
    match schedule.kind.as_str() {
        "once" => {
            if let Some(at) = schedule.start_at_ms {
                if at > now {
                    runs.push(at);
                }
            }
        }
        "interval" => {
            let mut cursor = now;
            for _ in 0..count {
                let Some(next) = next_run_at(&schedule, cursor)
                    .map_err(|error| ApiError::new(400, error.to_string()))?
                else {
                    break;
                };
                if next > MAX_START_AT_MS {
                    break;
                }
                runs.push(next);
                cursor = next;
            }
        }
        "cron" => {
            let expression = schedule.cron.as_deref().unwrap_or("");
            if let Some(parsed) = ParsedCron::parse(expression, schedule.timezone.as_deref()) {
                let mut cursor = now;
                for _ in 0..count {
                    let Some(next) = parsed.next_after(cursor) else {
                        break;
                    };
                    runs.push(next);
                    cursor = next;
                }
            }
        }
        _ => {}
    }
    Ok((timezone, runs))
}

fn next_run_at(schedule: &Schedule, now: u64) -> anyhow::Result<Option<u64>> {
    match schedule.kind.as_str() {
        "once" => Ok(schedule.start_at_ms),
        "interval" => {
            let start = schedule.start_at_ms.context("周期任务缺少首次执行时间")?;
            let minutes = schedule
                .interval_minutes
                .filter(|minutes| *minutes > 0)
                .context("周期任务间隔无效")?;
            let step = minutes
                .checked_mul(60_000)
                .context("周期任务间隔超出范围")?;
            if start > now {
                return Ok(Some(start));
            }
            let elapsed = now.saturating_sub(start);
            let jumps = elapsed / step + 1;
            Ok(Some(start.saturating_add(jumps.saturating_mul(step))))
        }
        "cron" => Ok(next_cron_after(
            schedule.cron.as_deref().unwrap_or(""),
            schedule.timezone.as_deref(),
            now,
        )),
        _ => anyhow::bail!("执行计划类型无效"),
    }
}

fn parse_timezone(value: Option<&str>) -> anyhow::Result<Tz> {
    value
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("UTC")
        .parse::<Tz>()
        .map_err(|_| anyhow::anyhow!("时区标识无效"))
}

struct ParsedCron {
    timezone: Tz,
    minutes: Vec<u32>,
    hours: Vec<u32>,
    days: HashSet<u32>,
    months: HashSet<u32>,
    weekdays: HashSet<u32>,
    day_restricted: bool,
    weekday_restricted: bool,
}

impl ParsedCron {
    fn parse(expression: &str, timezone: Option<&str>) -> Option<Self> {
        let fields = expression.split_whitespace().collect::<Vec<_>>();
        if fields.len() != 5 {
            return None;
        }
        let timezone = parse_timezone(timezone).ok()?;
        let mut minutes: Vec<u32> = parse_cron_field(fields[0], 0, 59, false)
            .ok()?
            .into_iter()
            .collect();
        minutes.sort_unstable();
        let mut hours: Vec<u32> = parse_cron_field(fields[1], 0, 23, false)
            .ok()?
            .into_iter()
            .collect();
        hours.sort_unstable();
        let days = parse_cron_field(fields[2], 1, 31, false).ok()?;
        let months = parse_cron_field(fields[3], 1, 12, false).ok()?;
        // 允许标准 POSIX/Vixie Cron 的星期 7（周日），统一归一到 0。
        let weekdays = parse_cron_field(fields[4], 0, 7, true).ok()?;
        let day_restricted = !cron_field_is_wildcard(fields[2]);
        let weekday_restricted = !cron_field_is_wildcard(fields[4]);
        Some(Self {
            timezone,
            minutes,
            hours,
            days,
            months,
            weekdays,
            day_restricted,
            weekday_restricted,
        })
    }

    fn next_after(&self, now_ms: u64) -> Option<u64> {
        // 按本地日历天递增并直接求解 IANA 本地时刻：
        // 1) 夏令时春季跳过不存在时刻（LocalResult::None）；
        // 2) 夏令时秋季回拨仅触发最早一次（Ambiguous(earliest, _)），不重复触发；
        // 3) 覆盖 8 年跨度以支持闰年 2 月 29 日，且非法日期（如 2 月 31 日）微秒级结束。
        let min_utc_ms = (now_ms / 60_000 + 1).saturating_mul(60_000);
        let start_utc = Utc
            .timestamp_millis_opt(i64::try_from(min_utc_ms).ok()?)
            .single()?;
        let mut date = start_utc.with_timezone(&self.timezone).date_naive();
        for _ in 0..MAX_CRON_SEARCH_DAYS {
            if !self.months.contains(&date.month()) {
                let (next_year, next_month) = if date.month() == 12 {
                    (date.year().checked_add(1)?, 1)
                } else {
                    (date.year(), date.month() + 1)
                };
                date = chrono::NaiveDate::from_ymd_opt(next_year, next_month, 1)?;
                continue;
            }
            let day_matches = self.days.contains(&date.day());
            let weekday_matches = self
                .weekdays
                .contains(&date.weekday().num_days_from_sunday());
            // 标准五段 Cron 在日期和星期都受限时采用 OR；其中一项为 * 时只看另一项。
            let calendar_matches = match (self.day_restricted, self.weekday_restricted) {
                (false, false) => true,
                (true, false) => day_matches,
                (false, true) => weekday_matches,
                (true, true) => day_matches || weekday_matches,
            };
            if calendar_matches {
                for &hour in &self.hours {
                    for &minute in &self.minutes {
                        let resolved = match self.timezone.with_ymd_and_hms(
                            date.year(),
                            date.month(),
                            date.day(),
                            hour,
                            minute,
                            0,
                        ) {
                            LocalResult::Single(dt) | LocalResult::Ambiguous(dt, _) => Some(dt),
                            LocalResult::None => None,
                        };
                        if let Some(dt) = resolved {
                            if let Ok(ts) = u64::try_from(dt.timestamp_millis()) {
                                if ts >= min_utc_ms {
                                    return Some(ts);
                                }
                            }
                        }
                    }
                }
            }
            date = date.succ_opt()?;
        }
        None
    }
}

fn next_cron_after(expression: &str, timezone: Option<&str>, now: u64) -> Option<u64> {
    ParsedCron::parse(expression, timezone)?.next_after(now)
}

fn cron_field_is_wildcard(value: &str) -> bool {
    // 遵循标准 Vixie Cron：仅字面量 `*` 视为无限制通配符，`*/2` 等步长表达式属于受限字段。
    value.trim() == "*"
}

fn parse_cron_field(
    value: &str,
    min: u32,
    max: u32,
    map_seven_to_zero: bool,
) -> anyhow::Result<HashSet<u32>> {
    anyhow::ensure!(!value.is_empty(), "Cron 字段不能为空");
    let mut values = HashSet::new();
    for part in value.split(',') {
        let (base, step) = match part.split_once('/') {
            Some((base, step)) => (base, step.parse::<u32>().context("Cron 步长无效")?),
            None => (part, 1),
        };
        anyhow::ensure!(step > 0, "Cron 步长必须大于 0");
        let (start, end) = if base == "*" {
            // 星期字段 `*/N` 以 0..=6 展开（避免把 7 作为第 8 个步进槽位）。
            let wildcard_max = if map_seven_to_zero { 6 } else { max };
            (min, wildcard_max)
        } else if let Some((left, right)) = base.split_once('-') {
            (left.parse::<u32>()?, right.parse::<u32>()?)
        } else {
            let single = base.parse::<u32>()?;
            if part.contains('/') {
                let step_max = if map_seven_to_zero {
                    6.max(single)
                } else {
                    max
                };
                (single, step_max)
            } else {
                (single, single)
            }
        };
        anyhow::ensure!(start >= min && end <= max && start <= end, "Cron 范围无效");
        let mut current = start;
        while current <= end {
            let normalized = if map_seven_to_zero && current == 7 {
                0
            } else {
                current
            };
            values.insert(normalized);
            current = current.saturating_add(step);
            if current == 0 {
                break;
            }
        }
    }
    anyhow::ensure!(!values.is_empty(), "Cron 字段为空");
    Ok(values)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono_tz::Asia::Shanghai;

    #[test]
    fn multiline_prompt_is_valid_but_other_controls_are_rejected() {
        let now = 1_800_000_000_000;
        let task = task_from_payload(
            &json!({
                "name":"多行任务",
                "prompt":"第一行\n第二行\t继续",
                "instanceId":"codex:local",
                "model":"gpt-6.1-sol",
                "schedule":{"kind":"once","startAtMs":now + 60_000}
            }),
            None,
            now,
        )
        .unwrap();
        assert_eq!(task.prompt, "第一行\n第二行\t继续");

        let error = task_from_payload(
            &json!({
                "name":"非法任务",
                "prompt":"包含\u{0000}控制字符",
                "instanceId":"codex:local",
                "model":"gpt-6.1-sol",
                "schedule":{"kind":"once","startAtMs":now + 60_000}
            }),
            None,
            now,
        )
        .unwrap_err();
        assert_eq!(error.message, "执行提示需为 1–128 KiB");
    }

    #[test]
    fn cron_uses_saved_timezone_and_standard_day_or_weekday_matching() {
        let now = Utc
            .with_ymd_and_hms(2026, 11, 18, 0, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        let expected_local = Shanghai
            .with_ymd_and_hms(2026, 11, 18, 9, 0, 0)
            .single()
            .unwrap()
            .with_timezone(&Utc)
            .timestamp_millis() as u64;
        assert_eq!(
            next_cron_after("0 9 * * *", Some("Asia/Shanghai"), now),
            Some(expected_local)
        );

        let expected_day_or_weekday = Utc
            .with_ymd_and_hms(2026, 11, 20, 9, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(
            next_cron_after("0 9 20 * 1", Some("UTC"), now),
            Some(expected_day_or_weekday)
        );
    }

    #[tokio::test]
    async fn manual_run_claim_is_serialized_per_task() {
        let directory = tempfile::tempdir().unwrap();
        let service = ScheduledTasks::new(directory.path()).unwrap();
        let now = 1_800_000_000_000;
        let task = task_from_payload(
            &json!({
                "name":"手动运行",
                "prompt":"测试",
                "instanceId":"codex:local",
                "model":"gpt-6.1-sol",
                "schedule":{"kind":"once","startAtMs":now + 60_000}
            }),
            None,
            now,
        )
        .unwrap();
        let inserted = service.insert(task).await.unwrap();
        let (claimed, _run_id) = service.begin_manual(&inserted.id, now + 1).await.unwrap();
        assert_eq!(claimed.status, "running");
        assert_eq!(claimed.prior_status.as_deref(), Some("active"));
        let error = service
            .begin_manual(&inserted.id, now + 2)
            .await
            .unwrap_err();
        assert_eq!(error.status_code(), 409);
        let remove_conflict = service.remove(&inserted.id).await.unwrap_err();
        assert_eq!(remove_conflict.status_code(), 409);
    }

    #[tokio::test]
    async fn startup_recovers_interrupted_running_tasks_and_records_history() {
        let directory = tempfile::tempdir().unwrap();
        let now = elves_core::now_ms();
        let path = directory.path().join("harness-scheduled-tasks.json");
        let mut periodic = task_from_payload(
            &json!({
                "name":"周期任务",
                "prompt":"检查构建",
                "instanceId":"codex:local",
                "model":"gpt-6.1-sol",
                "schedule":{"kind":"interval","startAtMs":now + 60_000,"intervalMinutes":30}
            }),
            None,
            now,
        )
        .unwrap();
        periodic.status = "running".into();
        periodic.next_run_at_ms = None;

        let mut past_once = task_from_payload(
            &json!({
                "name":"过期一次性任务",
                "prompt":"发汇报",
                "instanceId":"codex:local",
                "model":"gpt-6.1-sol",
                "schedule":{"kind":"once","startAtMs":now + 60_000}
            }),
            None,
            now,
        )
        .unwrap();
        past_once.schedule.start_at_ms = Some(now.saturating_sub(120_000));
        past_once.status = "running".into();

        let stored = Stored {
            revision: 3,
            tasks: vec![periodic.clone(), past_once.clone()],
        };
        std::fs::write(&path, serde_json::to_vec(&stored).unwrap()).unwrap();

        let service = ScheduledTasks::new(directory.path()).unwrap();
        let snapshot = service.snapshot().await.unwrap();
        assert_eq!(snapshot["revision"].as_u64(), Some(4));
        let tasks = snapshot["tasks"].as_array().unwrap();
        let recovered_periodic = tasks.iter().find(|item| item["id"] == periodic.id).unwrap();
        assert_eq!(recovered_periodic["status"], "error");
        assert_eq!(recovered_periodic["enabled"], true);
        assert!(recovered_periodic["nextRunAtMs"].as_u64().is_some());
        assert_eq!(recovered_periodic["recentRuns"][0]["source"], "recovery");
        assert_eq!(recovered_periodic["recentRuns"][0]["status"], "failed");

        let recovered_once = tasks
            .iter()
            .find(|item| item["id"] == past_once.id)
            .unwrap();
        assert_eq!(recovered_once["status"], "error");
        assert_eq!(recovered_once["enabled"], false);
        assert!(recovered_once["nextRunAtMs"].is_null());
    }

    #[tokio::test]
    async fn edit_interval_with_past_anchor_cas_conflict_and_preview_with_task_id() {
        let directory = tempfile::tempdir().unwrap();
        let service = ScheduledTasks::new(directory.path()).unwrap();
        let now = elves_core::now_ms();
        let mut created = task_from_payload(
            &json!({
                "name":"周期巡检",
                "prompt":"巡检一次",
                "instanceId":"codex:local",
                "model":"gpt-6.1-sol",
                "projectId":"proj-alpha",
                "schedule":{"kind":"interval","startAtMs":now + 60_000,"intervalMinutes":30}
            }),
            None,
            now,
        )
        .unwrap();
        // 模拟原 startAtMs 已成历史。
        let past_anchor = now.saturating_sub(3_600_000);
        created.schedule.start_at_ms = Some(past_anchor);
        let inserted = service.insert(created).await.unwrap();

        // 传入 taskId 预览编辑中的历史锚点周期任务必须返回 valid: true 与 3 个未来时刻。
        let preview = service
            .preview_schedule(&json!({
                "taskId": inserted.id,
                "schedule": {"kind":"interval","startAtMs":past_anchor,"intervalMinutes":30,"timezone":"Asia/Shanghai"},
                "count": 3
            }))
            .await
            .unwrap();
        assert_eq!(preview["valid"], true);
        let runs = preview["nextRunsMs"].as_array().unwrap();
        assert_eq!(runs.len(), 3);
        assert!(runs[0].as_u64().unwrap() > now);

        // 显式清空 projectId + CAS 版本正确时保存成功；陈旧 updated_at_ms 返回 409 防 TOCTOU。
        let update_payload = json!({
            "name":"周期巡检（更新）",
            "prompt":"新提示词",
            "instanceId":"codex:local",
            "model":"gpt-6.1-sol",
            "projectId":"",
            "schedule":{"kind":"interval","startAtMs":past_anchor,"intervalMinutes":30}
        });
        let stale_err = service
            .replace_checked(
                &inserted.id,
                &update_payload,
                inserted.updated_at_ms.saturating_sub(1),
            )
            .await
            .unwrap_err();
        assert_eq!(stale_err.status_code(), 409);

        let updated = service
            .replace_checked(&inserted.id, &update_payload, inserted.updated_at_ms)
            .await
            .unwrap();
        assert_eq!(updated.project_id, None);
        assert!(updated.next_run_at_ms.is_some_and(|next| next > now));

        let (_running, run_id) = service.begin_manual(&updated.id, now + 1).await.unwrap();
        let conflict = service
            .replace_checked(&updated.id, &update_payload, updated.updated_at_ms)
            .await
            .unwrap_err();
        assert_eq!(conflict.status_code(), 409);
        let toggle_conflict = service
            .toggle(&updated.id, false, now + 2)
            .await
            .unwrap_err();
        assert_eq!(toggle_conflict.status_code(), 409);
        let delete_conflict = service.remove(&updated.id).await.unwrap_err();
        assert_eq!(delete_conflict.status_code(), 409);

        // 错误结束后重新启用应清理 last_error。
        service
            .finish_run(
                &updated.id,
                run_id,
                None,
                "manual",
                TaskRunOutcome::Error {
                    message: "临时失败",
                },
            )
            .await;
        let re_enabled = service.toggle(&updated.id, true, now + 3).await.unwrap();
        assert_eq!(re_enabled.status, "active");
        assert_eq!(re_enabled.last_error, None);
    }

    #[tokio::test]
    async fn manual_run_preserves_future_once_schedule_and_error_retry_semantics() {
        let directory = tempfile::tempdir().unwrap();
        let service = ScheduledTasks::new(directory.path()).unwrap();
        let now = 1_800_000_000_000u64;
        let future = now + 3_600_000;
        let created = task_from_payload(
            &json!({
                "name":"一次性上线检查",
                "prompt":"检查健康状态",
                "instanceId":"codex:local",
                "model":"gpt-6.1-sol",
                "schedule":{"kind":"once","startAtMs":future}
            }),
            None,
            now,
        )
        .unwrap();
        let inserted = service.insert(created).await.unwrap();

        // 连续手动试跑 6 次：保持原计划 active 且 recent_runs 截断保留最近 5 条。
        for index in 0..6u64 {
            let run_at = now + 1_000 + index * 1_000;
            let (claimed, run_id) = service.begin_manual(&inserted.id, run_at).await.unwrap();
            service
                .finish_run(
                    &claimed.id,
                    run_id,
                    Some(format!("thread-{index}")),
                    "manual",
                    TaskRunOutcome::Success { now: run_at + 100 },
                )
                .await;
        }
        let snapshot = service.snapshot().await.unwrap();
        let task = &snapshot["tasks"][0];
        assert_eq!(task["enabled"], true);
        assert_eq!(task["status"], "active");
        assert_eq!(task["nextRunAtMs"].as_u64(), Some(future));
        assert_eq!(task["lastThreadId"], "thread-5");
        let recent_runs = task["recentRuns"].as_array().unwrap();
        assert_eq!(recent_runs.len(), 5);
        assert_eq!(recent_runs[0]["threadId"], "thread-5");
        assert_eq!(recent_runs[0]["source"], "manual");
        assert_eq!(recent_runs[4]["threadId"], "thread-1");

        // 到期自动执行失败 -> enabled=false, status=error。
        let due = service.claim_due(future + 10).await;
        assert_eq!(due.len(), 1);
        service
            .finish_run(
                &due[0].0.id,
                due[0].1,
                None,
                "scheduled",
                TaskRunOutcome::Error {
                    message: "接口超时",
                },
            )
            .await;
        let failed = &service.snapshot().await.unwrap()["tasks"][0];
        assert_eq!(failed["enabled"], false);
        assert_eq!(failed["status"], "error");

        // 对过期一次性失败任务手动重试再失败 -> 仍保持 status=error（不退化为 paused）。
        let (retry1, run_id1) = service
            .begin_manual(&inserted.id, future + 20)
            .await
            .unwrap();
        service
            .finish_run(
                &retry1.id,
                run_id1,
                None,
                "manual",
                TaskRunOutcome::Error {
                    message: "再次超时",
                },
            )
            .await;
        assert_eq!(
            service.snapshot().await.unwrap()["tasks"][0]["status"],
            "error"
        );

        // 陈旧 run_id 不能干扰新的运行。
        let (retry2, run_id2) = service
            .begin_manual(&inserted.id, future + 30)
            .await
            .unwrap();
        service
            .finish_run(
                &retry2.id,
                run_id1,
                None,
                "manual",
                TaskRunOutcome::Error {
                    message: "陈旧令牌误杀",
                },
            )
            .await;
        assert_eq!(
            service.snapshot().await.unwrap()["tasks"][0]["status"],
            "running"
        );

        // 手动重试成功 -> 转为 completed 并保持停用。
        service
            .finish_run(
                &retry2.id,
                run_id2,
                Some("thread-retry-ok".into()),
                "manual",
                TaskRunOutcome::Success { now: future + 40 },
            )
            .await;
        let completed = &service.snapshot().await.unwrap()["tasks"][0];
        assert_eq!(completed["enabled"], false);
        assert_eq!(completed["status"], "completed");
        assert!(completed["nextRunAtMs"].is_null());

        // 对已过期一次性任务直接重新启用必须返回 400。
        let toggle_err = service
            .toggle(&inserted.id, true, future + 5_000)
            .await
            .unwrap_err();
        assert_eq!(toggle_err.status_code(), 400);
    }

    #[test]
    fn cron_step_fields_weekday_seven_leap_day_dst_and_preview_bounds() {
        // H4: */2 不得被当成通配符 *
        let nov1 = Utc
            .with_ymd_and_hms(2026, 11, 1, 10, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        let nov3 = Utc
            .with_ymd_and_hms(2026, 11, 3, 9, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(
            next_cron_after("0 9 */2 * *", Some("UTC"), nov1),
            Some(nov3)
        );

        // 0 9 * * */2 在 2026-11-01(周日) 10:00 后应命中 2026-11-03(周二) 09:00，而不是周一 11-02。
        assert_eq!(
            next_cron_after("0 9 * * */2", Some("UTC"), nov1),
            Some(nov3)
        );

        // L1: 星期 7 归一为周日 0
        let nov8 = Utc
            .with_ymd_and_hms(2026, 11, 8, 9, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(next_cron_after("0 9 * * 7", Some("UTC"), nov1), Some(nov8));

        // L2: 闰年 2 月 29 日可正确跨越 2026 -> 2028，且非法 2 月 31 日迅速返回 None
        let leap = Utc
            .with_ymd_and_hms(2028, 2, 29, 0, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(next_cron_after("0 0 29 2 *", Some("UTC"), nov1), Some(leap));
        assert_eq!(next_cron_after("0 0 31 2 *", Some("UTC"), nov1), None);

        // L2: America/New_York 2026-11-01 秋季夏令时回拨 01:30 只触发一次（EDT 05:30Z），随后直跳 11-02 01:30 EST(06:30Z)
        let before_fallback = Utc
            .with_ymd_and_hms(2026, 11, 1, 5, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        let first_dst =
            next_cron_after("30 1 * * *", Some("America/New_York"), before_fallback).unwrap();
        let expected_first = Utc
            .with_ymd_and_hms(2026, 11, 1, 5, 30, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        let second_dst =
            next_cron_after("30 1 * * *", Some("America/New_York"), first_dst).unwrap();
        let expected_second = Utc
            .with_ymd_and_hms(2026, 11, 2, 6, 30, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(first_dst, expected_first);
        assert_eq!(second_dst, expected_second);

        // L1: 非法时区与超大 startAtMs 均被拒绝
        let tz_err = preview_schedule_runs(
            &json!({"kind":"once","startAtMs":nov1 + 60_000,"timezone":"Invalid/Zone"}),
            None,
            true,
            nov1,
            3,
        )
        .unwrap_err();
        assert_eq!(tz_err.status_code(), 400);
        let cap_err = preview_schedule_runs(
            &json!({"kind":"once","startAtMs":u64::MAX,"timezone":"UTC"}),
            None,
            true,
            nov1,
            3,
        )
        .unwrap_err();
        assert_eq!(cap_err.status_code(), 400);
    }

    #[test]
    fn preview_schedule_returns_next_runs_and_validation_errors() {
        let now = Utc
            .with_ymd_and_hms(2026, 11, 18, 0, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis() as u64;
        let (tz, cron_runs) = preview_schedule_runs(
            &json!({"kind":"cron","cron":"0 9 * * 1-5","timezone":"Asia/Shanghai"}),
            None,
            true,
            now,
            3,
        )
        .unwrap();
        assert_eq!(tz, "Asia/Shanghai");
        assert_eq!(cron_runs.len(), 3);
        assert!(cron_runs[0] < cron_runs[1] && cron_runs[1] < cron_runs[2]);

        let (_, once_runs) = preview_schedule_runs(
            &json!({"kind":"once","startAtMs":now + 60_000,"timezone":"Asia/Shanghai"}),
            None,
            true,
            now,
            3,
        )
        .unwrap();
        assert_eq!(once_runs, vec![now + 60_000]);

        let err = preview_schedule_runs(
            &json!({"kind":"cron","cron":"bad cron","timezone":"Asia/Shanghai"}),
            None,
            true,
            now,
            3,
        )
        .unwrap_err();
        assert_eq!(err.status_code(), 400);
    }

    #[test]
    fn antigravity_scheduled_task_rejects_unsupported_goal_controls() {
        let now = 1_800_000_000_000;
        for bad in [
            "/goal",
            "  /goal clear",
            "/goal PAUSE",
            "/goal resume",
            "/goal edit",
        ] {
            let err = task_from_payload(
                &json!({
                    "name": "AGY 定时检查",
                    "prompt": bad,
                    "instanceId": "antigravity:local",
                    "model": "gemini-4-neon",
                    "schedule": { "kind": "once", "startAtMs": now + 60_000 }
                }),
                None,
                now,
            )
            .unwrap_err();
            assert_eq!(err.status_code(), 400, "Antigravity 定时任务应拦截 {bad}");
        }
        for allowed in ["/goal 修好单测", "/goals 列出目标"] {
            assert!(
                task_from_payload(
                    &json!({
                        "name": "AGY 定时目标",
                        "prompt": allowed,
                        "instanceId": "antigravity:local",
                        "model": "gemini-4-neon",
                        "schedule": { "kind": "once", "startAtMs": now + 60_000 }
                    }),
                    None,
                    now,
                )
                .is_ok(),
                "Antigravity 定时任务应放行 {allowed}"
            );
        }
    }

    #[tokio::test]
    async fn finish_run_covers_success_and_error_state_transitions_and_guards() {
        let now = 1_800_000_000_000u64;
        let future = now + 3_600_000;
        let long_error = "错".repeat(600);
        let truncated_expected: String = long_error.chars().take(512).collect();

        // 表驱动：覆盖 Success / Error 在 once 未来手动试跑、周期启用/暂停及 Error 512 字符截断与非 running 守卫。
        for (
            label,
            schedule,
            enabled,
            source,
            is_success,
            expect_status,
            expect_enabled,
            expect_has_next,
        ) in [
            (
                "once_future_manual_error",
                json!({"kind": "once", "startAtMs": future}),
                true,
                "manual",
                false,
                "error",
                true,
                true,
            ),
            (
                "once_scheduled_success",
                json!({"kind": "once", "startAtMs": now + 10_000}),
                true,
                "scheduled",
                true,
                "completed",
                false,
                false,
            ),
            (
                "interval_enabled_success",
                json!({"kind": "interval", "startAtMs": now + 60_000, "intervalMinutes": 30}),
                true,
                "manual",
                true,
                "active",
                true,
                true,
            ),
            (
                "interval_paused_error",
                json!({"kind": "interval", "startAtMs": now + 60_000, "intervalMinutes": 30}),
                false,
                "manual",
                false,
                "paused",
                false,
                false,
            ),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let service = ScheduledTasks::new(directory.path()).unwrap();
            let mut created = task_from_payload(
                &json!({
                    "name": label,
                    "prompt": "巡检",
                    "instanceId": "codex:local",
                    "model": "gpt-6.1-sol",
                    "schedule": schedule
                }),
                None,
                now,
            )
            .unwrap();
            if !enabled {
                created.enabled = false;
                created.status = "paused".into();
                created.next_run_at_ms = None;
            }
            let inserted = service.insert(created).await.unwrap();
            let (_claimed, run_id) = service
                .begin_manual(&inserted.id, now + 1_000)
                .await
                .unwrap();
            if is_success {
                service
                    .finish_run(
                        &inserted.id,
                        run_id,
                        Some("thread-ok".into()),
                        source,
                        TaskRunOutcome::Success { now: now + 2_000 },
                    )
                    .await;
            } else {
                service
                    .finish_run(
                        &inserted.id,
                        run_id,
                        Some("thread-err".into()),
                        source,
                        TaskRunOutcome::Error {
                            message: &long_error,
                        },
                    )
                    .await;
            }
            let snapshot = service.snapshot().await.unwrap();
            let task = &snapshot["tasks"][0];
            assert_eq!(task["status"], expect_status, "case={label}");
            assert_eq!(task["enabled"], expect_enabled, "case={label}");
            assert_eq!(
                task["nextRunAtMs"].is_u64(),
                expect_has_next,
                "case={label}"
            );
            if is_success {
                assert_eq!(task["lastRunStatus"], "success", "case={label}");
                assert!(task["lastError"].is_null(), "case={label}");
                assert_eq!(task["lastThreadId"], "thread-ok", "case={label}");
            } else {
                assert_eq!(task["lastRunStatus"], "failed", "case={label}");
                assert_eq!(task["lastError"], truncated_expected, "case={label}");
                assert_eq!(task["lastThreadId"], "thread-err", "case={label}");
            }
        }

        // 差异核验：仅 Error 分支在 status != "running" 时直接返回，Success 分支不拦截。
        let directory = tempfile::tempdir().unwrap();
        let service = ScheduledTasks::new(directory.path()).unwrap();
        let created = task_from_payload(
            &json!({
                "name": "非 running 守卫",
                "prompt": "巡检",
                "instanceId": "codex:local",
                "model": "gpt-6.1-sol",
                "schedule": {"kind": "interval", "startAtMs": now + 60_000, "intervalMinutes": 30}
            }),
            None,
            now,
        )
        .unwrap();
        let inserted = service.insert(created).await.unwrap();
        let err_run_id = Uuid::new_v4();
        {
            let mut state = service.state.lock().await;
            state.active_runs.insert(inserted.id.clone(), err_run_id);
        }
        service
            .finish_run(
                &inserted.id,
                err_run_id,
                None,
                "manual",
                TaskRunOutcome::Error {
                    message: "应被跳过",
                },
            )
            .await;
        let after_err = &service.snapshot().await.unwrap()["tasks"][0];
        assert!(after_err["lastError"].is_null());
        assert_eq!(after_err["status"], "active");

        let ok_run_id = Uuid::new_v4();
        {
            let mut state = service.state.lock().await;
            state.active_runs.insert(inserted.id.clone(), ok_run_id);
        }
        service
            .finish_run(
                &inserted.id,
                ok_run_id,
                Some("thread-non-running".into()),
                "manual",
                TaskRunOutcome::Success { now: now + 5_000 },
            )
            .await;
        let after_ok = &service.snapshot().await.unwrap()["tasks"][0];
        assert_eq!(after_ok["lastRunStatus"], "success");
        assert_eq!(after_ok["lastThreadId"], "thread-non-running");
    }
}
