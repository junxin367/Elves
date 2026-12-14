//! Antigravity 与 Claude 共享的会话写命令前导门控、锁序守卫与外部占用探测辅助。
//!
//! 严格维持 `lifecycle_gate -> deletions.serial -> thread_lock` 锁序；
//! 用户拍板（R26-Q3）：统一在进锁前执行授权校验、拒绝显式不匹配的 `payload["backend"]`，
//! 并在可能耗时的 WSL 外部占用探测完成后强制重读最新会话快照。

use std::future::Future;

use anyhow::Context;
use elves_protocol_types::action::CommandAction;
use serde_json::{Value, json};

use crate::{ApiError, HarnessAuthorization};

pub(crate) struct CommandGuardSpec<'a> {
    pub missing_id_message: &'a str,
    pub closing_message: &'a str,
    pub storage_failed_message: &'a str,
}

/// 已通过入口门控并持有前两级锁的上下文。
/// Rust 按字段声明顺序 drop，因此 `deletion_serial` 声明在 `lifecycle` 之前，
/// 保证释锁顺序严格与获取顺序（`lifecycle -> deletions.serial`）相反。
pub(crate) struct CommandGateEntry<'a> {
    pub id: &'a str,
    pub deletion_serial: Option<tokio::sync::MutexGuard<'a, ()>>,
    pub lifecycle: tokio::sync::RwLockReadGuard<'a, ()>,
}

/// Antigravity 与 Claude 共享的写命令入口前导校验与锁获取：
/// 1. 存储熔断门控（仅放行 `Stop`）；
/// 2. 获取 `lifecycle_gate` 读锁并核对 `accepting`；
/// 3. 提取 `threadId` 与校验 `DeleteThread` 必须携带 `permanent == true`；
/// 4. 统一在取删除串行锁/会话锁前校验 `authorization.check()`（用户拍板 R26-Q3）；
/// 5. 若为 `DeleteThread`，按锁序获取 `deletions.serial` 互斥锁。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn enter_command_gate<'a>(
    spec: &CommandGuardSpec<'_>,
    action: Option<CommandAction>,
    payload: &'a Value,
    authorization: &HarnessAuthorization,
    storage_failed: bool,
    lifecycle_gate: &'a tokio::sync::RwLock<()>,
    is_accepting: impl FnOnce() -> bool,
    deletions_serial: &'a tokio::sync::Mutex<()>,
) -> anyhow::Result<CommandGateEntry<'a>> {
    if storage_failed && action != Some(CommandAction::Stop) {
        return Err(ApiError::new(503, spec.storage_failed_message).into());
    }
    let lifecycle = lifecycle_gate.read().await;
    anyhow::ensure!(is_accepting(), "{}", spec.closing_message);
    let id = payload["threadId"]
        .as_str()
        .context(spec.missing_id_message.to_owned())?;
    if action == Some(CommandAction::DeleteThread) && payload["permanent"] != true {
        return Err(ApiError::new(
            409,
            "永久删除需要新版确认，请刷新页面后重新确认；本次未删除",
        )
        .into());
    }
    authorization.check().await?;
    let deletion_serial = if action == Some(CommandAction::DeleteThread) {
        Some(deletions_serial.lock().await)
    } else {
        None
    };
    Ok(CommandGateEntry {
        id,
        deletion_serial,
        lifecycle,
    })
}

/// 拒绝显式携带跨后端 `payload["backend"]` 的写命令（取会话锁前核对会话存在再返 409）。
pub(crate) async fn reject_mismatched_payload_backend<Fut>(
    payload: &Value,
    expected_backend: &str,
    mismatch_message: &str,
    ensure_exists: impl FnOnce() -> Fut,
) -> anyhow::Result<()>
where
    Fut: Future<Output = anyhow::Result<()>>,
{
    if payload
        .get("backend")
        .is_some_and(|backend| backend != expected_backend)
    {
        // 只读校验放在取会话锁之前，排队等锁不能改变它的结果。
        ensure_exists().await?;
        return Err(ApiError::new(409, mismatch_message).into());
    }
    Ok(())
}

/// 执行外部占用探测并立即重读最新内存会话快照，防止耗时 WSL 探测后沿用过期 `active()` 状态。
pub(crate) async fn probe_external_occupancy_and_reload<T, CheckFut, ReloadFut>(
    stage_name: &'static str,
    check: CheckFut,
    reload: ReloadFut,
) -> anyhow::Result<T>
where
    CheckFut: Future<Output = anyhow::Result<()>>,
    ReloadFut: Future<Output = anyhow::Result<T>>,
{
    {
        let _stage = crate::send_timing::stage(stage_name);
        check.await?;
    }
    reload.await
}

/// 三后端共用的元数据幂等短路响应（未发生状态变更时返回 `changed: false`）。
pub(crate) fn metadata_unchanged_response(id: &str) -> Value {
    json!({
        "ok": true,
        "threadId": id,
        "status": "ok",
        "changed": false,
    })
}

/// 高频 `markRead` / `markUnread` 无锁快照幂等快路径：
/// 先通过 `load_state` 完成存在性与删除屏障校验；
/// `markRead` 本已已读直接短路；`markUnread` 先异步校验资格，通过且本已未读时短路返回 `changed: false`，
/// 跳过后续写锁、落盘与侧栏广播。
pub(crate) async fn try_metadata_read_fast_path<T, Fut>(
    action: &str,
    id: &str,
    load_state: impl FnOnce() -> anyhow::Result<(bool, T)>,
    check_mark_unread_eligible: impl FnOnce(T) -> Fut,
) -> anyhow::Result<Option<Value>>
where
    Fut: Future<Output = anyhow::Result<()>>,
{
    if !matches!(action, "markRead" | "markUnread") {
        return Ok(None);
    }
    let (unread, state) = load_state()?;
    if action == "markRead" {
        return Ok((!unread).then(|| metadata_unchanged_response(id)));
    }
    check_mark_unread_eligible(state).await?;
    Ok(unread.then(|| metadata_unchanged_response(id)))
}

/// 用户要求（OPT-017）：三后端共用的手动标记未读资格校验——仅主会话且空闲无待处理请求时允许。
pub(crate) fn check_mark_unread_eligibility(
    is_side: bool,
    is_active: bool,
    has_pending_requests: bool,
) -> anyhow::Result<()> {
    if is_side {
        return Err(ApiError::new(409, "侧边会话不支持标记为未读").into());
    }
    if is_active || has_pending_requests {
        return Err(ApiError::new(409, "执行中或等待处理的会话暂不支持标记为未读").into());
    }
    Ok(())
}

/// Antigravity 与 Claude 共享的重命名标题校验（自动命名 `expectedName` 并发防覆盖 + 1–200 字符长度限制）。
pub(crate) fn validate_rename_title(
    current_title: &str,
    payload: &Value,
) -> anyhow::Result<String> {
    if let Some(expected) = payload["expectedName"].as_str()
        && current_title != expected
    {
        return Err(ApiError::new(409, "会话名称已变化，已丢弃自动命名结果").into());
    }
    let title = payload["title"].as_str().unwrap_or("").trim();
    if title.is_empty() || title.chars().count() > 200 {
        return Err(ApiError::new(400, "标题需为 1–200 个字符").into());
    }
    Ok(title.to_owned())
}

/// 用户要求（2026-12-10 & OPT-017）：主会话元数据变更统一广播 reason 口径
///（`markRead` -> `"read"`，`markUnread` -> `"unread"`，其余 -> `"metadata"`）。
pub(crate) fn metadata_sidebar_reason(action: &str) -> &'static str {
    match action {
        "markRead" => "read",
        "markUnread" => "unread",
        _ => "metadata",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn try_metadata_read_fast_path_handles_actions_and_eligibility() {
        let cases = [
            (
                "non_read_action_skips",
                "rename",
                Ok((false, false)),
                Ok(()),
                Ok(false),
                false,
                false,
            ),
            (
                "load_error_propagates",
                "markRead",
                Err("missing"),
                Ok(()),
                Err("missing"),
                true,
                false,
            ),
            (
                "mark_read_already_read_short_circuits",
                "markRead",
                Ok((false, false)),
                Ok(()),
                Ok(true),
                true,
                false,
            ),
            (
                "mark_read_unread_continues",
                "markRead",
                Ok((true, false)),
                Ok(()),
                Ok(false),
                true,
                false,
            ),
            (
                "mark_unread_ineligible_propagates",
                "markUnread",
                Ok((true, true)),
                Err("busy"),
                Err("busy"),
                true,
                true,
            ),
            (
                "mark_unread_already_unread_short_circuits",
                "markUnread",
                Ok((true, false)),
                Ok(()),
                Ok(true),
                true,
                true,
            ),
            (
                "mark_unread_read_continues",
                "markUnread",
                Ok((false, false)),
                Ok(()),
                Ok(false),
                true,
                true,
            ),
        ];
        for (name, action, load_res, elig_res, expected, expect_load, expect_elig) in cases {
            let load_called = AtomicBool::new(false);
            let elig_called = AtomicBool::new(false);
            let actual = try_metadata_read_fast_path(
                action,
                "thr-1",
                || {
                    load_called.store(true, Ordering::SeqCst);
                    load_res.map_err(|msg| anyhow::anyhow!(msg))
                },
                |_| {
                    elig_called.store(true, Ordering::SeqCst);
                    async move { elig_res.map_err(|msg| anyhow::anyhow!(msg)) }
                },
            )
            .await;
            assert_eq!(load_called.load(Ordering::SeqCst), expect_load, "{name}");
            assert_eq!(elig_called.load(Ordering::SeqCst), expect_elig, "{name}");
            match expected {
                Ok(true) => assert_eq!(
                    actual.unwrap(),
                    Some(metadata_unchanged_response("thr-1")),
                    "{name}"
                ),
                Ok(false) => assert_eq!(actual.unwrap(), None, "{name}"),
                Err(msg) => assert_eq!(actual.unwrap_err().to_string(), msg, "{name}"),
            }
        }
    }
}
