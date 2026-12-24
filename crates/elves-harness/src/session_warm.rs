//! 跨后端统一会话预热契约（Codex / Claude / Antigravity 共用唯一真源）。
//!
//! 用户要求（2026-12-24）：预热逻辑在架构层面统一，不按后端各自维护一套。
//! - 统一入口：`POST /api/action/warmSession`，同时支持已有会话（`threadId`）与新建/待切换目标
//!   （`backend` / `instanceId` + `projectId` + 可选 `permissionMode`）；
//! - 统一行为：只做尽力而为的运行宿主/CLI 提前拉起或保活续期，不发送消息、不改写会话历史或归属、
//!   不抢占外部应用持有的会话；任一条件不满足或启动失败均静默跳过，绝不阻断后续正式发送；
//! - 统一短回收周期：仅由预热拉起、尚未承载过用户消息或会话挂载的进程/宿主，空置 `WARM_IDLE_RECLAIM`
//!   （120 秒）后自动收回；前端按 90 秒节流持续输入续期，真正开始使用后恢复各后端正常空闲策略。

use std::time::Duration;

use serde_json::{Value, json};

use crate::{ApiError, notification_thread_id};

/// 仅由预热启动且尚未被真正使用（未写入用户消息 / 未挂载会话）的进程或宿主空闲回收上限。
/// 前端按 90 秒节流续期，服务端 120 秒收回，既避免持续打字反复冷启，又防止弃写时长期占用内存。
pub(crate) const WARM_IDLE_RECLAIM: Duration = Duration::from_secs(120);

/// `warmSession` 预热意图（跨三后端统一口径）：
/// - `Default`：普通输入或新建会话预热，可复用当前健康热宿主/连接；
/// - `Edit`：历史已发送消息行内编辑预热（仅限已有 `threadId`）；对需要回退后切到干净宿主的引擎（如 AGY），
///   跳过曾加载过目标 `native_id` 的旧宿主并预热干净的 `warm_only` 宿主，且绝不提前降级旧宿主。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WarmIntent {
    Default,
    Edit,
}

/// 从已通过白名单校验的 `warmSession` 载荷解析预热意图。
pub(crate) fn parse_warm_intent(payload: &Value) -> WarmIntent {
    match payload.get("intent").and_then(Value::as_str) {
        Some("edit") => WarmIntent::Edit,
        _ => WarmIntent::Default,
    }
}

/// `warmSession` 静默跳过的标准原因枚举（跨三后端统一口径）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WarmSkipReason {
    /// 已有健康热宿主或已连接的 CLI（同时已刷新空闲保活计时）。
    AlreadyWarm,
    /// 会话不处于可预热的空闲状态（执行中、压缩中、已删除、只读或无原生恢复身份）。
    NotIdle,
    /// 会话当前被外部应用或终端占用，绝不抢占。
    HeldElsewhere,
    /// 新建/目标预热缺少已确认的工作区项目目录（无项目会话会在创建时生成随机临时目录，无法提前对齐宿主）。
    MissingProject,
    /// 目标后端或当前目标模式无需/不支持预热（例如 Claude 新建会话受目录信任与独立目录限制）。
    Unsupported,
    /// 暂时无法核对占用或拉起宿主失败，静默跳过并在后续正式发送时照常启动。
    Unavailable,
}

impl WarmSkipReason {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::AlreadyWarm => "already-warm",
            Self::NotIdle => "not-idle",
            Self::HeldElsewhere => "held-elsewhere",
            Self::MissingProject => "missing-project",
            Self::Unsupported => "unsupported",
            Self::Unavailable => "unavailable",
        }
    }
}

/// 跨后端统一预热结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WarmOutcome {
    pub(crate) warmed: bool,
    pub(crate) reason: Option<WarmSkipReason>,
}

impl WarmOutcome {
    /// 本次预热实际拉起了新的运行宿主或 CLI。
    pub(crate) const fn warmed() -> Self {
        Self {
            warmed: true,
            reason: None,
        }
    }

    /// 目标宿主或 CLI 已经处于热就绪状态（已顺带刷新空闲保活计时）。
    pub(crate) const fn already_warm() -> Self {
        Self {
            warmed: false,
            reason: Some(WarmSkipReason::AlreadyWarm),
        }
    }

    /// 满足静默跳过条件（不报错、不影响后续正式发送）。
    pub(crate) const fn skipped(reason: WarmSkipReason) -> Self {
        Self {
            warmed: false,
            reason: Some(reason),
        }
    }

    /// 序列化为统一的 `/api/action/warmSession` JSON 响应，兼容既有 `threadId` 字段约定。
    pub(crate) fn into_json(self, thread_id: Option<&str>, instance_id: Option<&str>) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("ok".into(), json!(true));
        if let Some(tid) = thread_id.filter(|s| !s.is_empty()) {
            obj.insert("threadId".into(), json!(tid));
        }
        if let Some(inst) = instance_id.filter(|s| !s.is_empty()) {
            obj.insert("instanceId".into(), json!(inst));
        }
        obj.insert("warm".into(), json!(self.warmed));
        if let Some(reason) = self.reason {
            obj.insert("reason".into(), json!(reason.as_str()));
        }
        Value::Object(obj)
    }
}

/// 校验 `POST /api/action/warmSession` 载荷白名单与基础字段格式。
/// 允许目标形态：
/// 1) 已有会话：`{ threadId, intent? }`（可附带 `backend` / `instanceId`，由后续路由校验归属一致；`intent` 仅允许 `"edit"`）；
/// 2) 新建/待切换目标：`{ backend?, instanceId?, projectId?, permissionMode? }`（至少提供 `backend` 或 `instanceId`）。
pub(crate) fn validate_warm_session_payload(payload: &Value) -> Result<(), ApiError> {
    let Some(object) = payload.as_object() else {
        return Err(ApiError::new(400, "会话预热参数必须为对象"));
    };
    let all_allowed = object.keys().all(|key| {
        matches!(
            key.as_str(),
            "threadId" | "backend" | "instanceId" | "projectId" | "permissionMode" | "intent"
        )
    });
    if !all_allowed {
        return Err(ApiError::new(400, "会话预热包含不支持的参数字段"));
    }
    let has_thread = match object.get("threadId") {
        None | Some(Value::Null) => false,
        Some(value) => {
            if notification_thread_id(value).is_none() {
                return Err(ApiError::new(400, "会话预热的会话标识无效"));
            }
            true
        }
    };
    let has_backend = match object.get("backend") {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 64 => true,
        Some(_) => return Err(ApiError::new(400, "会话预热的后端类型无效")),
    };
    let has_instance = match object.get("instanceId") {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 160 => true,
        Some(_) => return Err(ApiError::new(400, "会话预热的实例标识无效")),
    };
    if let Some(value) = object.get("projectId")
        && !value.is_null()
        && value
            .as_str()
            .map(str::trim)
            .is_none_or(|s| s.is_empty() || s.len() > 256)
    {
        return Err(ApiError::new(400, "会话预热的项目标识无效"));
    }
    if let Some(value) = object.get("permissionMode")
        && !value.is_null()
        && value
            .as_str()
            .map(str::trim)
            .is_none_or(|s| s.is_empty() || s.len() > 64)
    {
        return Err(ApiError::new(400, "会话预热的权限模式无效"));
    }
    if let Some(value) = object.get("intent")
        && !value.is_null()
    {
        if value.as_str() != Some("edit") {
            return Err(ApiError::new(400, "会话预热的意图类型无效"));
        }
        if !has_thread {
            return Err(ApiError::new(400, "编辑预热需要指定已创建的会话标识"));
        }
    }
    if !has_thread && !has_backend && !has_instance {
        return Err(ApiError::new(400, "会话预热缺少会话或目标实例标识"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcome_json_serializes_warmed_and_skipped_consistently() {
        assert_eq!(
            WarmOutcome::warmed().into_json(Some("claude-1"), None),
            json!({ "ok": true, "threadId": "claude-1", "warm": true })
        );
        assert_eq!(
            WarmOutcome::already_warm().into_json(Some("antigravity-1"), Some("antigravity:local")),
            json!({
                "ok": true,
                "threadId": "antigravity-1",
                "instanceId": "antigravity:local",
                "warm": false,
                "reason": "already-warm"
            })
        );
        assert_eq!(
            WarmOutcome::skipped(WarmSkipReason::MissingProject)
                .into_json(None, Some("antigravity:local")),
            json!({
                "ok": true,
                "instanceId": "antigravity:local",
                "warm": false,
                "reason": "missing-project"
            })
        );
    }

    #[test]
    fn validate_payload_accepts_thread_and_target_and_rejects_unknown_or_empty() {
        assert!(validate_warm_session_payload(&json!({ "threadId": "claude-1" })).is_ok());
        assert_eq!(
            parse_warm_intent(&json!({ "threadId": "claude-1" })),
            WarmIntent::Default
        );
        assert!(
            validate_warm_session_payload(&json!({
                "threadId": "antigravity-1",
                "intent": "edit"
            }))
            .is_ok()
        );
        assert_eq!(
            parse_warm_intent(&json!({ "threadId": "antigravity-1", "intent": "edit" })),
            WarmIntent::Edit
        );
        assert!(
            validate_warm_session_payload(&json!({
                "backend": "antigravity",
                "instanceId": "antigravity:local",
                "projectId": "proj-1",
                "permissionMode": "bypassPermissions"
            }))
            .is_ok()
        );
        assert!(validate_warm_session_payload(&json!({})).is_err());
        assert!(
            validate_warm_session_payload(&json!({
                "threadId": "claude-1",
                "intent": "invalid"
            }))
            .is_err()
        );
        assert!(
            validate_warm_session_payload(&json!({
                "backend": "antigravity",
                "instanceId": "antigravity:local",
                "projectId": "proj-1",
                "intent": "edit"
            }))
            .is_err()
        );
        assert!(
            validate_warm_session_payload(&json!({
                "threadId": "claude-1",
                "prompt": "not-allowed"
            }))
            .is_err()
        );
        assert!(validate_warm_session_payload(&json!({ "threadId": "" })).is_err());
        assert!(
            validate_warm_session_payload(&json!({
                "instanceId": "antigravity:local",
                "projectId": ""
            }))
            .is_err()
        );
    }
}
