//! 跨实例扩展矩阵（MCP 与 Skills 共用）的开关/管理/导入动作编排、请求解析与列头投影公共辅助。
use std::collections::{BTreeMap, HashMap};
use std::future::Future;

use axum::response::Response;
use futures_util::future::join_all;
use serde_json::{Map, Value, json};
use tokio::sync::RwLockWriteGuard;

use super::http::{
    ExtensionError, ExtensionErrorMeta, ExtensionRequestCtx, no_store,
    parse_expected_instance_revisions, require_registry_revision,
};
use super::transport::{ExtensionTarget, WrittenInstanceSnapshot};
use super::{
    ExtensionStoreCoordinator, ToggleBatchSummary, dedup_toggle_batch_targets,
    summarize_toggle_batch_outcomes,
};
use crate::{HarnessAuthorization, WebState};

/// 单实例与批量开关共用的领域文案与授权作用域配置。
pub(crate) struct ToggleActionConfig {
    pub scope: &'static str,
    pub read_only_message: &'static str,
    pub missing_registry_rev_message: &'static str,
    pub missing_instance_rev_message: &'static str,
    pub missing_batch_rev_message: &'static str,
}

/// 持源目录/仓库读锁后加载的开关目标上下文。
pub(crate) struct ToggleLoadedContext<Extra, Domain> {
    pub current_registry_rev: String,
    pub sidebar_key: Option<Vec<String>>,
    pub targets: Vec<ExtensionTarget<Extra>>,
    pub domain: Domain,
}

/// MCP 与 Skills 开关动作（`toggle` / `toggleBatch`）的领域回调契约。
pub(crate) trait ToggleExtensionOps {
    type Live: Clone + Send + Sync + 'static;
    type TargetExtra: Sync;
    type Domain: Sync;
    type Snapshot: Send;

    const CONFIG: ToggleActionConfig;

    fn store() -> &'static ExtensionStoreCoordinator<Self::Live, ExtensionError>;
    fn validate_id(id: &str) -> Result<(), ExtensionError>;

    fn load_context<'a>(
        state: &'a WebState,
        id: &'a str,
        expected_registry_rev: &'a str,
    ) -> impl Future<
        Output = Result<ToggleLoadedContext<Self::TargetExtra, Self::Domain>, ExtensionError>,
    > + Send
    + 'a;

    fn write_target<'a>(
        target: &'a ExtensionTarget<Self::TargetExtra>,
        domain: &'a Self::Domain,
        id: &'a str,
        enabled: bool,
        expected_instance_rev: &'a str,
        authorization: &'a HarnessAuthorization,
    ) -> impl Future<Output = Result<WrittenInstanceSnapshot<Self::Snapshot>, ExtensionError>> + Send + 'a;

    fn finalize_matrix<'a>(
        ctx: &'a ExtensionRequestCtx,
        sidebar_key: Option<&'a Vec<String>>,
        current_registry_rev: &'a str,
        updated_snapshots: Option<Vec<Self::Snapshot>>,
    ) -> impl Future<Output = Result<Value, ExtensionError>> + Send + 'a;

    fn reload_after_all_failed<'a>(
        ctx: &'a ExtensionRequestCtx,
    ) -> impl Future<Output = Result<Value, ExtensionError>> + Send + 'a;
}

fn parse_toggle_header<'a, O: ToggleExtensionOps>(
    ctx: &ExtensionRequestCtx,
    payload: &'a Value,
    require_instance_id: bool,
) -> Result<(&'a str, Option<&'a str>, bool, &'a str), ExtensionError> {
    ctx.require_writable(O::CONFIG.read_only_message)?;
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    O::validate_id(id)?;
    let instance_id = if require_instance_id {
        let raw = payload["instanceId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ExtensionError::new(400, "缺少目标会话实例 ID"))?;
        Some(raw)
    } else {
        None
    };
    let enabled = payload["enabled"]
        .as_bool()
        .ok_or_else(|| ExtensionError::new(400, "开关状态必须为布尔值"))?;
    let expected_registry_rev =
        require_registry_revision(payload, O::CONFIG.missing_registry_rev_message)?;
    Ok((id, instance_id, enabled, expected_registry_rev))
}

/// 统一执行单实例启停开关（`toggle`）：
/// 严守只读校验 -> 参数校验 -> 读锁 -> 单实例互斥锁 -> 设备授权校验 -> 写入与缓存原地补丁顺序。
pub(crate) async fn execute_toggle<O: ToggleExtensionOps>(
    ctx: ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, ExtensionError> {
    let (id, instance_id_opt, enabled, expected_registry_rev) =
        parse_toggle_header::<O>(&ctx, payload, true)?;
    let instance_id = instance_id_opt.unwrap_or_default();
    let expected_instance_rev = payload["expectedInstanceRevision"]
        .as_str()
        .ok_or_else(|| ExtensionError::new(400, O::CONFIG.missing_instance_rev_message))?;

    let _registry_guard = O::store().read_registry().await;
    let inst_lock = O::store().instance_lock(instance_id);
    let _inst_guard = inst_lock.lock().await;
    let authorization = ctx.check_authorization(O::CONFIG.scope).await?;

    let loaded = O::load_context(&ctx.state, id, expected_registry_rev).await?;
    let target = loaded
        .targets
        .iter()
        .find(|t| t.id == instance_id)
        .ok_or_else(|| ExtensionError::new(404, "目标会话实例当前不可用，请重新读取"))?;

    let written = match O::write_target(
        target,
        &loaded.domain,
        id,
        enabled,
        expected_instance_rev,
        &authorization,
    )
    .await
    {
        Ok(written) => written,
        Err(err) => {
            if err.is_cache_invalidating() {
                O::store().invalidate(&ctx.state.controller.state_dir);
            }
            return Err(err);
        }
    };

    let body = O::finalize_matrix(
        &ctx,
        loaded.sidebar_key.as_ref(),
        &loaded.current_registry_rev,
        written.snapshot.map(|snap| vec![snap]),
    )
    .await?;
    Ok(no_store(body))
}

/// 统一执行跨实例并发批量开关（`toggleBatch`）：
/// 持源目录/仓库读锁，按实例独立加单实例互斥锁并发写入，最后单次汇总并原地补丁或全量重扫缓存。
pub(crate) async fn execute_toggle_batch<O: ToggleExtensionOps>(
    ctx: ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, ExtensionError> {
    let (id, _, enabled, expected_registry_rev) = parse_toggle_header::<O>(&ctx, payload, false)?;
    let dedup_targets = dedup_toggle_batch_targets(payload, O::CONFIG.missing_batch_rev_message)
        .map_err(|(code, msg)| ExtensionError::new(code, msg))?;

    let _registry_guard = O::store().read_registry().await;
    let authorization = ctx.check_authorization(O::CONFIG.scope).await?;

    let loaded = O::load_context(&ctx.state, id, expected_registry_rev).await?;
    let target_by_id: HashMap<&str, &ExtensionTarget<O::TargetExtra>> =
        loaded.targets.iter().map(|t| (t.id.as_str(), t)).collect();
    let domain_ref = &loaded.domain;
    let auth_ref = &authorization;

    let outcomes = join_all(dedup_targets.into_iter().map(|(inst_id, expected_rev)| {
        let target_opt = target_by_id.get(inst_id.as_str()).copied();
        async move {
            let Some(target) = target_opt else {
                return (
                    inst_id.clone(),
                    inst_id,
                    Err(ExtensionError::new(
                        404,
                        "目标会话实例当前不可用，请重新读取",
                    )),
                );
            };
            let inst_lock = O::store().instance_lock(&target.id);
            let _inst_guard = inst_lock.lock().await;
            let res =
                O::write_target(target, domain_ref, id, enabled, &expected_rev, auth_ref).await;
            (target.id.clone(), target.label.clone(), res)
        }
    }))
    .await;

    let ToggleBatchSummary {
        succeeded,
        failed,
        patch_snapshots,
    } = summarize_toggle_batch_outcomes(outcomes);

    let mut body_json = if !succeeded.is_empty() {
        O::finalize_matrix(
            &ctx,
            loaded.sidebar_key.as_ref(),
            &loaded.current_registry_rev,
            patch_snapshots,
        )
        .await?
    } else {
        // 全部失败时先失效缓存并实时重扫，避免 revisionConflict / outcomeUnknown 返回陈旧缓存。
        O::store().invalidate(&ctx.state.controller.state_dir);
        O::reload_after_all_failed(&ctx).await?
    };

    body_json["batchReport"] = json!({
        "succeeded": succeeded,
        "failed": failed,
    });
    Ok(no_store(body_json))
}

/// 校验并提取 `upsert` 请求的保存模式（默认 `create`，仅允许 `create` / `update`）。
pub(crate) fn parse_upsert_mode(payload: &Value) -> Result<&str, ExtensionError> {
    let mode = payload["mode"].as_str().unwrap_or("create");
    if !matches!(mode, "create" | "update") {
        return Err(ExtensionError::new(400, "保存模式仅支持 create 或 update"));
    }
    Ok(mode)
}

/// `upsert` 请求共用的版本期望与勾选实例列表字段。
pub(crate) struct UpsertTargetMeta<'a> {
    pub expected_registry_rev: &'a str,
    pub expected_instance_revs: BTreeMap<String, String>,
    pub requested_instances: Option<Vec<String>>,
}

/// 解析 `upsert` 请求中的 `expectedRegistryRevision`、`expectedInstanceRevisions` 与 `enabledInstances`。
pub(crate) fn parse_upsert_target_meta<'a>(
    payload: &'a Value,
    missing_registry_rev_msg: &'static str,
) -> Result<UpsertTargetMeta<'a>, ExtensionError> {
    let expected_registry_rev = require_registry_revision(payload, missing_registry_rev_msg)?;
    let expected_instance_revs = parse_expected_instance_revisions(payload);
    let requested_instances = payload
        .get("enabledInstances")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        });
    Ok(UpsertTargetMeta {
        expected_registry_rev,
        expected_instance_revs,
        requested_instances,
    })
}

/// 结构性写操作（`upsert` / `delete` / `import`）公共前置守卫：
/// 严格按顺序获取仓库写锁 -> 校验设备授权 -> 读取写基线快照 -> 核对源目录/仓库修订号。
pub(crate) async fn acquire_write_baseline<Live, Baseline, LoadFut>(
    store: &'static ExtensionStoreCoordinator<Live, ExtensionError>,
    ctx: &ExtensionRequestCtx,
    scope: &'static str,
    expected_registry_rev: &str,
    conflict_message: &'static str,
    load_baseline: LoadFut,
    rev_of: impl FnOnce(&Baseline) -> &str,
) -> Result<
    (
        RwLockWriteGuard<'static, ()>,
        HarnessAuthorization,
        Baseline,
    ),
    ExtensionError,
>
where
    Live: Clone + Send + Sync + 'static,
    LoadFut: Future<Output = Result<Baseline, ExtensionError>>,
{
    let write_guard = store.write_registry().await;
    let authorization = ctx.check_authorization(scope).await?;
    let baseline = load_baseline.await?;
    if rev_of(&baseline) != expected_registry_rev {
        return Err(ExtensionError::revision_conflict(None, conflict_message));
    }
    Ok((write_guard, authorization, baseline))
}

/// 批量同步/清理/导入动作的实例同步回执明细。
pub(crate) struct SyncReport {
    pub synced: Vec<String>,
    pub skipped_offline: Vec<Value>,
    pub failed: Vec<Value>,
}

/// 为提交后重新构造的矩阵 JSON 挂载可选 `importedCount` / `syncReport` 并附加 `no-store` 响应头。
pub(crate) fn build_post_commit_response(
    mut body: Value,
    imported_count: Option<usize>,
    sync_report: Option<SyncReport>,
) -> Response {
    if let Some(count) = imported_count {
        body["importedCount"] = json!(count);
    }
    if let Some(report) = sync_report {
        body["syncReport"] = json!({
            "synced": report.synced,
            "skippedOffline": report.skipped_offline,
            "failed": report.failed,
        });
    }
    no_store(body)
}

/// 构造扩展矩阵中单个实例列头的公共 JSON 字段（MCP 与 Skills 共用基础列头元信息与可用性字段）。
pub(crate) fn build_instance_column_json<Extra>(
    target: &ExtensionTarget<Extra>,
    available: bool,
    error: Option<&str>,
    revision: &str,
    enabled_count: usize,
) -> Map<String, Value> {
    let mut obj = Map::new();
    obj.insert("id".into(), json!(target.id));
    obj.insert("backend".into(), json!(target.backend));
    obj.insert("name".into(), json!(target.name));
    obj.insert("label".into(), json!(target.label));
    obj.insert("environmentId".into(), json!(target.environment_id));
    obj.insert("distribution".into(), json!(target.distribution));
    obj.insert("user".into(), json!(target.user));
    obj.insert("isWsl".into(), json!(target.is_wsl));
    obj.insert("hiddenInSidebar".into(), json!(target.hidden_in_sidebar));
    obj.insert("available".into(), json!(available));
    if let Some(err) = error {
        obj.insert("error".into(), json!(err));
    }
    obj.insert("revision".into(), json!(revision));
    obj.insert("enabledCount".into(), json!(enabled_count));
    obj
}
