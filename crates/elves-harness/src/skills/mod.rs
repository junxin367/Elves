//! 跨实例统一 Skills 管理子系统入口（`POST /api/settings/skills`）。
//!
//! 用户要求（2026-12-07 & 2026-12-09）：唯一实体数据默认保存在 `~/.agents/skills/<id>/`，各实例按原生机制共享并独立启停：
//! - `~/.agents/skills/` 直接作为唯一权威源目录，实时扫描生成规范列表与 CAS 修订号，与 `harness.db` 隔离；
//! - 原生直接读取 `~/.agents/skills/` 的实例同样支持独立开关，绝不锁定控件：
//!   - 本机 Codex：直接读取 `~/.agents/skills/`，通过 `<codex_home>/config.toml` `[[skills.config]]` 启停（不建冗余 Junction）；
//!   - 本机 Antigravity：直接读取 `~/.agents/skills/`，通过 `~/.gemini/config/skills.json` 顶层 `exclude` 启停（无损保留 `entries`/`inherits`），
//!     Windows 下对 `~/.agents/skills/` 中外部 NTFS Directory Junction 自动经独立托管清单向标准 `entries`/`include_only` 幂等桥接与回收（OPT-015）；
//!   - 共享宿主机 `.agents` 的 WSL Antigravity（如 `~/.agents -> /mnt/c/.../.agents`）：同步识别并通过 WSL `~/.gemini/config/skills.json` 顶层 `exclude` 启停；
//! - 其余实例（本机 Claude、WSL Claude、独立 WSL Antigravity）通过目录链接接入（Windows NTFS Junction / WSL Linux 软链），关闭仅移除链接不删源文件；
//! - 严格区分本机可写管理、远程脱敏切换与只读访问，写操作完成后失效 Codex/Claude/Antigravity 技能缓存并广播
//!   `remote/settingsChanged(kind:"skills")` 刷新输入区 `/` Skill 目录，绝不触发无关模型重探。
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use crate::{WebState, extension_store, preferences};

pub(crate) mod antigravity_junction;
pub(crate) mod frontmatter;
mod import;
pub(crate) mod link;
mod manage;
pub(crate) mod model;
mod query;
pub(crate) mod reconcile;
pub(crate) mod registry;
#[cfg(test)]
mod tests;
mod toggle;
pub(crate) mod transport;

use model::SkillError;
use reconcile::build_matrix_response;
use transport::{CanonicalScanHint, read_all_snapshots_with_hint, resolve_targets};

pub(crate) struct SkillsEndpoint;

// 与 MCP 共用 ExtensionStoreCell / ExtensionStoreCoordinator：统一提供源目录读写锁、实例级互斥锁、
// 单飞读缓存与写锁临界区内原子递增的 snapshotSeq，避免重复维护两套并发协调逻辑。
static SKILLS_STORE: extension_store::ExtensionStoreCell<LiveSkillsState, SkillError> =
    extension_store::ExtensionStoreCell::new();

fn skills_store() -> &'static extension_store::ExtensionStoreCoordinator<LiveSkillsState, SkillError>
{
    SKILLS_STORE.get()
}

fn format_display_path(path: &Path) -> String {
    extension_store::transport::strip_windows_prefix(&path.to_string_lossy()).replace('\\', "/")
}

#[derive(Clone)]
pub(super) struct SkillsLiveMeta {
    pub canonical_root: PathBuf,
    pub canonical_display: String,
    pub doc: model::SkillRegistryDocument,
    pub resolved_paths: BTreeMap<String, PathBuf>,
}

impl SkillsLiveMeta {
    pub(super) fn canonical_hint(&self) -> CanonicalScanHint {
        CanonicalScanHint {
            canonical_root: self.canonical_root.clone(),
            doc: self.doc.clone(),
            resolved_paths: self.resolved_paths.clone(),
        }
    }
}

pub(super) type LiveSkillsState =
    extension_store::ExtensionLiveState<SkillsLiveMeta, model::NativeSkillsSnapshot>;

async fn load_live_state_uncached(
    state: &WebState,
    force_env: bool,
    store_cache: bool,
    wake_scope: crate::extension_store::transport::ExtensionWakeScope,
) -> Result<(Arc<LiveSkillsState>, Option<Vec<String>>, u64), SkillError> {
    let started_seq = skills_store().current_seq();
    let environments = preferences::detect(&state.controller.state_dir, force_env).await;
    let canonical_root = registry::canonical_skills_root(&environments)?;
    let state_dir = state.controller.state_dir.clone();
    let canonical_for_scan = canonical_root.clone();
    let (scan_res, sidebar_ids) = tokio::join!(
        tokio::task::spawn_blocking(move || {
            registry::migrate_legacy_store_if_needed(&state_dir, &canonical_for_scan);
            registry::scan_canonical_store_with_paths(&canonical_for_scan)
        }),
        extension_store::http::enabled_sidebar_ids(state),
    );
    let (doc, rev, resolved_paths) = scan_res
        .unwrap_or_else(|_| Err(SkillError::new(503, "读取 ~/.agents/skills 源目录失败")))?;
    let targets = resolve_targets(&environments, sidebar_ids.as_ref(), Some(&canonical_root));
    let hint = Arc::new(CanonicalScanHint {
        canonical_root: canonical_root.clone(),
        doc: doc.clone(),
        resolved_paths: resolved_paths.clone(),
    });
    let snapshots = read_all_snapshots_with_hint(&targets, Some(hint), &wake_scope).await;
    let canonical_display = format_display_path(&canonical_root);
    let sidebar_key = extension_store::sorted_sidebar_key(sidebar_ids.as_ref());
    Ok(skills_store().finish_load(
        &state.controller.state_dir,
        sidebar_key,
        started_seq,
        store_cache,
        extension_store::ExtensionLiveState {
            meta: SkillsLiveMeta {
                canonical_root,
                canonical_display,
                doc,
                resolved_paths,
            },
            rev,
            snapshots,
        },
    ))
}

async fn load_live_state(
    state: &WebState,
    force_env: bool,
    wake_scope: crate::extension_store::transport::ExtensionWakeScope,
) -> Result<(Arc<LiveSkillsState>, u64), SkillError> {
    let (live, _, seq) = load_live_state_uncached(state, force_env, true, wake_scope).await?;
    Ok((live, seq))
}

/// 写操作前置基线读取：绝不回写读缓存，防止并发只读在多步写盘窗口期内命中变更前快照；
/// 仅对本次操作显式选中的目标 WSL 实例透传 `AllowWake(UserConfigSave)`，其余无关停机 WSL 保持零唤醒。
async fn load_live_state_for_write(
    state: &WebState,
    wake_scope: crate::extension_store::transport::ExtensionWakeScope,
) -> Result<Arc<LiveSkillsState>, SkillError> {
    let (live, _, _) = load_live_state_uncached(state, false, false, wake_scope).await?;
    Ok(live)
}

/// 面向只读查询（`read` / `detail`）的短期热缓存 + 单飞合并：
/// 避免导航悬停预读与点击进入双发请求重复拉起 WSL，`force=false` 保持 `RequireRunning` 零唤醒，
/// `force=true` 显式刷新走 `AllowWake(UserConfigSave)`。
async fn load_live_state_cached(
    state: &WebState,
    force: bool,
) -> Result<(Arc<LiveSkillsState>, u64), SkillError> {
    extension_store::http::load_cached_with_sidebar(
        skills_store(),
        state,
        force,
        |st, force_env| async move {
            load_live_state(
                &st,
                force_env,
                crate::extension_store::transport::ExtensionWakeScope::for_read(force_env),
            )
            .await
        },
    )
    .await
}

fn post_commit_read_error(_: SkillError) -> SkillError {
    SkillError::outcome_unknown("Skill 配置已写入，但重新读取最新状态失败，请点击重新读取核对")
}

fn build_matrix_json(live: &LiveSkillsState, seq: u64, is_desktop: bool, read_only: bool) -> Value {
    extension_store::with_snapshot_seq(
        build_matrix_response(
            &live.doc,
            &live.rev,
            &live.canonical_display,
            &live.snapshots,
            is_desktop,
            read_only,
        ),
        seq,
    )
}

async fn notify_skills_mutated(state: &WebState, invalidate_cache: bool) {
    if invalidate_cache {
        skills_store().invalidate(&state.controller.state_dir);
    }
    // 失效 Codex、Claude 与 Antigravity 服务端技能目录缓存（AGY 同步温和 Draining 旧宿主），
    // 再广播独立 skillsRevision 触发输入区 `/` 目录刷新。
    state
        .controller
        .engines
        .codex()
        .invalidate_skills_cache()
        .await;
    state
        .controller
        .engines
        .claude()
        .invalidate_skills_cache()
        .await;
    state
        .controller
        .engines
        .antigravity()
        .notify_skills_changed()
        .await;
    state
        .controller
        .engines
        .shared_settings()
        .skills_settings_changed(&state.controller);
}

async fn finalize_mutated_matrix_response(
    state: &WebState,
    sidebar_key: Option<&Vec<String>>,
    expected_registry_rev: &str,
    updated_snapshots: Option<Vec<model::NativeSkillsSnapshot>>,
    is_desktop: bool,
    read_only: bool,
) -> Result<Value, SkillError> {
    let (live_after, seq) = extension_store::http::finalize_mutated_live_state(
        skills_store(),
        state,
        sidebar_key,
        expected_registry_rev,
        updated_snapshots,
        |invalidate| notify_skills_mutated(state, invalidate),
        || {
            load_live_state(
                state,
                false,
                crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
            )
        },
        post_commit_read_error,
    )
    .await?;
    Ok(build_matrix_json(&live_after, seq, is_desktop, read_only))
}

impl extension_store::http::ExtensionEndpoint for SkillsEndpoint {
    type Live = LiveSkillsState;
    type Error = SkillError;

    fn store() -> &'static extension_store::ExtensionStoreCoordinator<Self::Live, Self::Error> {
        skills_store()
    }

    fn unsupported_action_message() -> &'static str {
        "不支持的 Skills 操作类型"
    }

    async fn handle_extra_action(
        action: &str,
        ctx: extension_store::http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Option<Result<axum::response::Response, Self::Error>> {
        match action {
            "detail" => Some(query::handle_detail(ctx, payload).await),
            _ => None,
        }
    }
}
