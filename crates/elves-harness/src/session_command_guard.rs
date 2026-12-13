//! Antigravity 与 Claude 共享的会话写命令前导门控、锁序守卫与外部占用探测辅助。
//!
//! 严格维持 `lifecycle_gate -> deletions.serial -> thread_lock` 锁序；
//! 用户拍板（R26-Q3）：统一在进锁前执行授权校验、拒绝显式不匹配的 `payload["backend"]`，
//! 并在可能耗时的 WSL 外部占用探测完成后强制重读最新会话快照。

use std::future::Future;

use anyhow::Context;
use elves_protocol_types::action::CommandAction;
use serde_json::Value;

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
