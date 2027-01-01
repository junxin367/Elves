//! 本机与 WSL 实例原生 MCP 配置文件的统一传输层。
//!
//! - 本机 Codex：复用 `permissions::config_write_lock_for` + `permissions::read_file` / `save_file`；
//! - 本机 Claude：复用与 `claude_local/trust.rs` 一致的 `.claude.json.lock` 目录锁 + 原子替换；
//! - 本机 Antigravity：原子读写 `~/.gemini/config/mcp_config.json`；
//! - WSL Claude 与 WSL Antigravity：共用单一嵌入式 `wsl_mcp_file.py`，经 `crate::wsl_python`
//!   （短 `-c` 引导 + `stdin` 并发有界管道 + 无窗口 `wsl.exe`）在目标 WSL 用户内原子读写，
//!   保留 Linux `0600` 权限与 `.claude.json.lock`，绝不经 UNC 重建文件。
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde_json::{Value, json};

use super::driver::{
    JsonMcpCodec, NativeBackendKind, apply_codex_toml, apply_json_mcp, build_json_mcp_entry,
    parse_codex_toml, parse_json_mcp_servers, parse_native_servers_map,
};
use super::model::{
    InstanceTarget, McpError, McpServer, McpTargetMeta, NativeInstanceSnapshot, NativeServerEntry,
};
use super::registry::compute_revision;
use crate::extension_store::transport::{
    PermissionsSaveError, WrittenInstanceSnapshot, WslBatchReadSpec, assemble_ordered_snapshots,
    build_wsl_batch_targets, claude_config_dir_override, collect_sorted_targets,
    map_permissions_save_error, partition_local_and_wsl_targets, run_wsl_batch_read,
    run_wsl_guarded_json_write, use_wsl_subprocess,
};
use crate::{HarnessAuthorization, permissions, preferences};

const CLAUDE_MAX_BYTES: u64 = 16 * 1024 * 1024;
const CLAUDE_LOCK_WAIT: Duration = Duration::from_secs(5);
const WSL_READ_TIMEOUT: Duration = Duration::from_secs(10);
const WSL_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const WSL_MAX_STDOUT_BYTES: usize = 4 * 1024 * 1024;

static WSL_MCP_FILE_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("wsl_mcp_file.py", include_str!("wsl_mcp_file.py"));

/// 根据已检测环境解析全部「已安装且 `ready`」的同步目标实例，并按方案 B+ 环境分组稳定排序。
pub(crate) fn resolve_targets(
    environments: &[preferences::Environment],
    enabled_sidebar_ids: Option<&HashSet<String>>,
) -> Vec<InstanceTarget> {
    collect_sorted_targets(environments, enabled_sidebar_ids, |backend, env, is_wsl| {
        let (display, local_path, claude_override) = match backend {
            "codex" => {
                if env.codex_home.is_empty() {
                    return None;
                }
                let root = PathBuf::from(&env.codex_home);
                let display = format!(
                    "{}/config.toml",
                    env.codex_home.trim_end_matches(['/', '\\'])
                );
                (display, root.join("config.toml"), None)
            }
            "claude" => {
                let override_dir = claude_config_dir_override(env);
                let base_dir = override_dir.as_deref().unwrap_or(env.home.as_str());
                if base_dir.is_empty() {
                    return None;
                }
                let display = format!("{}/.claude.json", base_dir.trim_end_matches(['/', '\\']));
                // WSL 实例读写走 wsl_mcp_file.py；local_path 仅用于本机与非 Windows 测试夹具。
                let local_path = PathBuf::from(base_dir).join(".claude.json");
                (display, local_path, override_dir)
            }
            "antigravity" => {
                let agy_home = env.antigravity_home();
                if agy_home.is_empty() {
                    return None;
                }
                let display = format!(
                    "{}/config/mcp_config.json",
                    agy_home.trim_end_matches(['/', '\\'])
                );
                let local_path = PathBuf::from(&agy_home)
                    .join("config")
                    .join("mcp_config.json");
                (display, local_path, None)
            }
            _ => return None,
        };

        if !is_wsl && !local_path.is_absolute() {
            return None;
        }

        Some(McpTargetMeta {
            config_path_display: display,
            local_path,
            claude_config_dir_override: claude_override,
        })
    })
}

/// 并发读取全部已接入目标实例的活态原生 MCP 配置快照；同一 WSL `(distribution, user)` 合并为单次进程批量读取，
/// 按 `wake_scope` 仅唤醒本次显式选中的目标 WSL 分组，单个实例离线或损坏不会阻断其余列。
pub(crate) async fn read_all_snapshots(
    targets: &[InstanceTarget],
    wake_scope: &crate::extension_store::transport::ExtensionWakeScope,
) -> Vec<NativeInstanceSnapshot> {
    let (local_jobs, wsl_groups) = partition_local_and_wsl_targets(targets);

    let local_fut = join_all(local_jobs.into_iter().map(|(idx, target)| async move {
        let target_for_read = target.clone();
        let result = tokio::task::spawn_blocking(move || read_local_instance(&target_for_read))
            .await
            .unwrap_or_else(|_| Err(McpError::new(503, "读取本机 MCP 配置失败")));
        (idx, snapshot_from_result(target, result))
    }));

    let wsl_fut = join_all(wsl_groups.into_values().map(|group| {
        let group_policy =
            wake_scope.policy_for_group(group.iter().map(|(_, target)| target.id.as_str()));
        read_wsl_batch(group, group_policy)
    }));
    let (local_results, wsl_batch_results) = tokio::join!(local_fut, wsl_fut);

    assemble_ordered_snapshots(targets, local_results, wsl_batch_results, |target| {
        NativeInstanceSnapshot {
            target: target.clone(),
            available: false,
            error: Some("无法读取实例 MCP 配置".into()),
            revision: String::new(),
            entries: BTreeMap::new(),
        }
    })
}

fn snapshot_from_result(
    target: InstanceTarget,
    result: Result<(String, BTreeMap<String, NativeServerEntry>), McpError>,
) -> NativeInstanceSnapshot {
    match result {
        Ok((revision, entries)) => NativeInstanceSnapshot {
            target,
            available: true,
            error: None,
            revision,
            entries,
        },
        Err(error) => NativeInstanceSnapshot {
            target,
            available: false,
            error: Some(error.into_api_error().message),
            revision: String::new(),
            entries: BTreeMap::new(),
        },
    }
}

fn read_local_file_checked(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<(String, String), McpError> {
    let (bytes, exists) = match elves_core::retry_on_file_locked(|| fs::symlink_metadata(path)) {
        Ok(meta) => {
            if crate::claude::local::is_reparse_or_symlink(path) || !meta.is_file() {
                return Err(McpError::new(
                    403,
                    format!("{label} 必须为普通文件，拒绝读取符号链接"),
                ));
            }
            if meta.len() > max_bytes {
                return Err(McpError::new(413, format!("{label} 超出大小上限")));
            }
            (
                elves_core::read_bytes_with_lock_retry(path)
                    .map_err(|_| McpError::new(403, format!("无法读取 {label}")))?,
                true,
            )
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(_) => return Err(McpError::new(403, format!("无法读取 {label}"))),
    };
    if bytes.len() as u64 > max_bytes {
        return Err(McpError::new(413, format!("{label} 超出大小上限")));
    }
    let revision = compute_revision(exists, &bytes);
    let text = String::from_utf8(bytes)
        .map_err(|_| McpError::new(422, format!("{label} 需要使用 UTF-8 编码")))?;
    Ok((text, revision))
}

fn read_local_instance(
    target: &InstanceTarget,
) -> Result<(String, BTreeMap<String, NativeServerEntry>), McpError> {
    match target.backend.as_str() {
        "codex" => {
            let (text, rev) = permissions::read_file(&target.local_path)?;
            let entries = parse_codex_toml(&text)?;
            Ok((rev, entries))
        }
        "claude" => {
            let (text, rev) = read_local_file_checked(
                &target.local_path,
                CLAUDE_MAX_BYTES,
                "Claude .claude.json",
            )?;
            let entries = parse_json_mcp_servers(&text, JsonMcpCodec::Claude)?;
            Ok((rev, entries))
        }
        "antigravity" => {
            let (text, rev) = permissions::read_file(&target.local_path)?;
            let entries = parse_json_mcp_servers(&text, JsonMcpCodec::Antigravity)?;
            Ok((rev, entries))
        }
        _ => Err(McpError::new(400, "不支持的实例类型")),
    }
}

async fn commit_permissions_save(
    path: &Path,
    instance_id: &str,
    label: &str,
    updated: &str,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
) -> Result<String, McpError> {
    let new_rev = compute_revision(true, updated.as_bytes());
    let path_owned = path.to_path_buf();
    let instance_id_owned = instance_id.to_owned();
    let label_owned = label.to_owned();
    let updated_owned = updated.to_owned();
    let expected_owned = expected_revision.to_owned();
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    let committed = permit.commit(move || -> anyhow::Result<Result<(), McpError>> {
        match permissions::save_file(&path_owned, &updated_owned, &expected_owned) {
            Ok(()) => Ok(Ok(())),
            Err(err) => match map_permissions_save_error(err, &instance_id_owned, &label_owned) {
                PermissionsSaveError::Conflict {
                    instance_id,
                    message,
                } => Ok(Err(McpError::revision_conflict(Some(instance_id), message))),
                PermissionsSaveError::Api(api_err) => Ok(Err(McpError::from(api_err))),
                PermissionsSaveError::Other(_) => Ok(Err(McpError::new(
                    503,
                    format!("保存 {label_owned} 失败，请检查文件权限后重试"),
                ))),
            },
        }
    });
    match committed {
        Ok(Ok(())) => Ok(new_rev),
        Ok(Err(err)) => Err(err),
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}

fn written_snapshot_from_entries(
    target: &InstanceTarget,
    new_rev: String,
    parsed_entries: Option<BTreeMap<String, NativeServerEntry>>,
) -> WrittenInstanceSnapshot<NativeInstanceSnapshot> {
    let snapshot = parsed_entries.map(|entries| NativeInstanceSnapshot {
        target: target.clone(),
        available: true,
        error: None,
        revision: new_rev.clone(),
        entries,
    });
    WrittenInstanceSnapshot {
        revision: new_rev,
        snapshot,
    }
}

async fn write_local_permissions_config(
    target: &InstanceTarget,
    label: &str,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
    apply_fn: impl FnOnce(&str) -> Result<String, McpError>,
    parse_fn: impl FnOnce(&str) -> Result<BTreeMap<String, NativeServerEntry>, McpError>,
) -> Result<WrittenInstanceSnapshot<NativeInstanceSnapshot>, McpError> {
    // 与 permissions / instance_settings 共用同实例作用域互斥锁，避免并发改写原生配置且不阻塞其他实例。
    let _guard = permissions::config_write_lock_for(&target.id).await;
    let (text, current_rev) = permissions::read_file(&target.local_path)?;
    if current_rev != expected_revision {
        return Err(McpError::revision_conflict(
            Some(target.id.clone()),
            format!("{label}已在外部变化，请重新读取核对"),
        ));
    }
    let updated = apply_fn(&text)?;
    let new_rev = commit_permissions_save(
        &target.local_path,
        &target.id,
        label,
        &updated,
        expected_revision,
        authorization,
    )
    .await?;
    Ok(written_snapshot_from_entries(
        target,
        new_rev,
        parse_fn(&updated).ok(),
    ))
}

/// 将单条 MCP 变更原子写入目标实例原生配置（`Some(server)` 启用/更新，`None` 取消勾选移除），返回最新修订号与实例快照。
pub(crate) async fn write_instance_entry(
    target: &InstanceTarget,
    id: &str,
    server: Option<&McpServer>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
) -> Result<WrittenInstanceSnapshot<NativeInstanceSnapshot>, McpError> {
    if use_wsl_subprocess(target.is_wsl) {
        return write_wsl_instance(target, id, server, expected_revision, authorization).await;
    }
    match target.backend.as_str() {
        "codex" => {
            write_local_permissions_config(
                target,
                "Codex 配置文件（config.toml）",
                expected_revision,
                authorization,
                |text| apply_codex_toml(text, id, server),
                parse_codex_toml,
            )
            .await
        }
        "claude" => {
            save_local_claude_json_async(target, id, server, expected_revision, authorization).await
        }
        "antigravity" => {
            write_local_permissions_config(
                target,
                "Antigravity 配置文件（mcp_config.json）",
                expected_revision,
                authorization,
                |text| apply_json_mcp(text, id, server, target.is_wsl, JsonMcpCodec::Antigravity),
                |text| parse_json_mcp_servers(text, JsonMcpCodec::Antigravity),
            )
            .await
        }
        _ => Err(McpError::new(400, "不支持的实例类型")),
    }
}

/// 并发向一批在线目标实例写入或移除单条 MCP 配置（`Some(server)` 启用/覆盖，`None` 移除）。
///
/// - `lock_per_instance == true`：外层仅持仓库读锁时（如 `sync`），各实例先独立获取单实例互斥锁再写入；
/// - `lock_per_instance == false`：外层已持仓库写锁时（如 `upsert`/`delete`），直接并发写入不加单实例锁。
pub(crate) async fn write_instance_entries_batch<'a>(
    snapshots: impl IntoIterator<Item = &'a NativeInstanceSnapshot>,
    id: &str,
    server: Option<&McpServer>,
    lock_per_instance: bool,
    authorization: &HarnessAuthorization,
) -> Vec<(
    String,
    String,
    Result<WrittenInstanceSnapshot<NativeInstanceSnapshot>, McpError>,
)> {
    join_all(snapshots.into_iter().map(|snap| async move {
        let _inst_guard = if lock_per_instance {
            let inst_lock = super::mcp_store().instance_lock(&snap.target.id);
            Some(inst_lock.lock_owned().await)
        } else {
            None
        };
        let res =
            write_instance_entry(&snap.target, id, server, &snap.revision, authorization).await;
        (snap.target.id.clone(), snap.target.label.clone(), res)
    }))
    .await
}

struct ClaudeDirLock(PathBuf);

impl Drop for ClaudeDirLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

struct TempFileGuard(Option<PathBuf>);

impl TempFileGuard {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

async fn acquire_claude_dir_lock_async(
    cfg_path: &Path,
    instance_id: &str,
) -> Result<ClaudeDirLock, McpError> {
    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent).map_err(|_| McpError::new(503, "无法创建 Claude 配置目录"))?;
    }
    let lock_path = PathBuf::from(format!("{}.lock", cfg_path.display()));
    let deadline = Instant::now() + CLAUDE_LOCK_WAIT;
    // 与 Claude 原生 CLI 及 claude_local/trust.rs 共用 `.claude.json.lock` 目录锁；
    // 在获取全局授权锁之前以异步 sleep 等待，绝不阻塞 Tokio worker 或持授权锁轮询。
    loop {
        match fs::create_dir(&lock_path) {
            Ok(()) => return Ok(ClaudeDirLock(lock_path)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                if Instant::now() >= deadline {
                    return Err(McpError::revision_conflict(
                        Some(instance_id.to_owned()),
                        "Claude 正在更新 .claude.json，请稍后重试",
                    ));
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(_) => {
                return Err(McpError::new(
                    503,
                    "无法锁定 Claude .claude.json，请稍后重试",
                ));
            }
        }
    }
}

async fn save_local_claude_json_async(
    target: &InstanceTarget,
    id: &str,
    server: Option<&McpServer>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
) -> Result<WrittenInstanceSnapshot<NativeInstanceSnapshot>, McpError> {
    let path = &target.local_path;
    let instance_id = target.id.as_str();
    let is_wsl = target.is_wsl;
    // 1. 先预校验投影，避免持锁后才发现参数不合法。
    if let Some(srv) = server {
        let _ = build_json_mcp_entry(srv, is_wsl, JsonMcpCodec::Claude)?;
    }
    // 2. 在获取 HarnessDispatchPermit 之前完成目录锁等待、内容渲染与临时文件 fsync。
    let _lock = acquire_claude_dir_lock_async(path, instance_id).await?;
    let (text, current_rev) =
        read_local_file_checked(path, CLAUDE_MAX_BYTES, "Claude .claude.json")?;
    if current_rev != expected_revision {
        return Err(McpError::revision_conflict(
            Some(instance_id.to_owned()),
            "Claude 配置文件（.claude.json）已在外部变化，请重新读取核对",
        ));
    }
    let permissions_opt = fs::metadata(path).ok().map(|m| m.permissions());
    if permissions_opt
        .as_ref()
        .is_some_and(fs::Permissions::readonly)
    {
        return Err(McpError::new(
            403,
            "Claude .claude.json 为只读，未修改原文件",
        ));
    }
    let updated = apply_json_mcp(&text, id, server, is_wsl, JsonMcpCodec::Claude)?;
    if updated.len() as u64 > CLAUDE_MAX_BYTES {
        return Err(McpError::new(413, "Claude .claude.json 超过 16 MiB 上限"));
    }
    let parent = path
        .parent()
        .ok_or_else(|| McpError::new(400, "Claude 配置目录无效"))?;
    let temp = parent.join(format!(".claude-mcp-{}.tmp", uuid::Uuid::new_v4()));
    let mut temp_guard = TempFileGuard(Some(temp.clone()));
    {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&temp)
            .map_err(|_| McpError::new(503, "无法创建 Claude 临时配置文件"))?;
        if let Some(perms) = permissions_opt {
            let _ = fs::set_permissions(&temp, perms);
        }
        file.write_all(updated.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| McpError::new(503, "写入 Claude 临时配置文件失败"))?;
    }

    // 3. 仅将瞬时的修订复核 + 原子替换放入 permit.commit，避免长时间持有全局认证锁。
    let path_owned = path.to_path_buf();
    let temp_owned = temp.clone();
    let instance_id_owned = instance_id.to_owned();
    let expected_owned = expected_revision.to_owned();
    let parsed_entries = parse_json_mcp_servers(&updated, JsonMcpCodec::Claude).ok();
    let updated_bytes = updated.into_bytes();
    let new_rev = compute_revision(true, &updated_bytes);

    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    let committed = permit.commit(move || -> anyhow::Result<Result<(), McpError>> {
        let (_, recheck_rev) =
            match read_local_file_checked(&path_owned, CLAUDE_MAX_BYTES, "Claude .claude.json") {
                Ok(pair) => pair,
                Err(err) => return Ok(Err(err)),
            };
        if recheck_rev != expected_owned {
            return Ok(Err(McpError::revision_conflict(
                Some(instance_id_owned),
                "Claude 配置文件（.claude.json）在保存期间被修改，请重新读取核对",
            )));
        }
        match elves_core::replace_file_with_lock_retry(&temp_owned, &path_owned) {
            Ok(()) => Ok(Ok(())),
            Err(_) => Ok(Err(McpError::new(503, "保存 Claude .claude.json 失败"))),
        }
    });
    match committed {
        Ok(Ok(())) => {
            temp_guard.disarm();
            Ok(written_snapshot_from_entries(
                target,
                new_rev,
                parsed_entries,
            ))
        }
        Ok(Err(err)) => Err(err),
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}

/* ============================================================================
WSL 单一 Python 传输层（覆盖 WSL Claude 与 WSL Antigravity）
============================================================================ */

async fn read_wsl_batch(
    group: Vec<(usize, InstanceTarget)>,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Vec<(usize, NativeInstanceSnapshot)> {
    let Some((_, first)) = group.first() else {
        return Vec::new();
    };
    let batch_targets = build_wsl_batch_targets(&group, |target| {
        (
            target.id.as_str(),
            target.backend.as_str(),
            target.claude_config_dir_override.as_deref(),
        )
    });
    let req = json!({
        "op": "readBatch",
        "targets": batch_targets,
    });
    // 用户确认（OPT-046 1-c2 / MUST-4）：MCP 首屏只读透传 RequireRunning 零唤醒，
    // 显式刷新与写操作基线/同步透传 AllowWake(UserConfigSave) 不被误归入离线跳过。
    let batch_result = run_wsl_batch_read(&WslBatchReadSpec {
        distribution: &first.distribution,
        user: &first.user,
        script: &WSL_MCP_FILE_SCRIPT,
        req: &req,
        timeout: WSL_READ_TIMEOUT,
        max_stdout_bytes: WSL_MAX_STDOUT_BYTES,
        read_subject: "配置",
        access_target: "配置目录",
        stdout_limit_subject: "MCP 配置",
        response_subject: "MCP 配置",
        default_fail_message: "无法读取 WSL MCP 配置",
        wake_policy,
    })
    .await;
    let results_map = match batch_result {
        Ok(map) => map,
        Err(err) => {
            return group
                .into_iter()
                .map(|(idx, target)| (idx, snapshot_from_result(target, Err(err.clone()))))
                .collect();
        }
    };
    let empty = serde_json::Map::new();
    group
        .into_iter()
        .map(|(idx, target)| {
            let entry_result = results_map
                .get(&target.id)
                .ok_or_else(|| McpError::new(503, "WSL MCP 批量读取缺少该实例结果"))
                .and_then(|item| {
                    if item["ok"] != true {
                        let code = item["code"].as_u64().unwrap_or(503) as u16;
                        return Err(McpError::new(
                            code,
                            item["message"].as_str().unwrap_or("无法读取 WSL MCP 配置"),
                        ));
                    }
                    let revision = item["revision"].as_str().unwrap_or_default().to_owned();
                    let map = item["mcpServers"].as_object().unwrap_or(&empty);
                    let entries = match target.backend.as_str() {
                        "claude" => parse_native_servers_map(map, NativeBackendKind::Claude),
                        "antigravity" => {
                            parse_native_servers_map(map, NativeBackendKind::Antigravity)
                        }
                        _ => BTreeMap::new(),
                    };
                    Ok((revision, entries))
                });
            (idx, snapshot_from_result(target, entry_result))
        })
        .collect()
}

async fn write_wsl_instance(
    target: &InstanceTarget,
    id: &str,
    server: Option<&McpServer>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
) -> Result<WrittenInstanceSnapshot<NativeInstanceSnapshot>, McpError> {
    let entry = match (target.backend.as_str(), server) {
        (_, None) => Value::Null,
        ("claude", Some(srv)) => build_json_mcp_entry(srv, true, JsonMcpCodec::Claude)?,
        ("antigravity", Some(srv)) => build_json_mcp_entry(srv, true, JsonMcpCodec::Antigravity)?,
        _ => return Err(McpError::new(400, "不支持的 WSL MCP 实例类型")),
    };
    let mut req = json!({
        "op": "write",
        "target": target.backend,
        "expectedRevision": expected_revision,
        "serverId": id,
        "entry": entry,
    });
    if target.backend == "claude" {
        req["claudeConfigDir"] = json!(target.claude_config_dir_override.as_deref().unwrap_or(""));
    }
    let response = run_wsl_guarded_json_write(
        &target.distribution,
        &target.user,
        &target.id,
        &target.label,
        " MCP 保存结果",
        "WSL MCP 配置保存失败，请重新读取核对",
        &WSL_MCP_FILE_SCRIPT,
        &req,
        authorization,
        WSL_WRITE_TIMEOUT,
        WSL_MAX_STDOUT_BYTES,
    )
    .await
    .map_err(|err| err.into_extension_error(&target.distribution, Some("MCP 配置写入程序")))?;
    let revision = response["revision"].as_str().unwrap_or_default().to_owned();
    let entries = response
        .get("mcpServers")
        .and_then(Value::as_object)
        .map(|map| match target.backend.as_str() {
            "claude" => parse_native_servers_map(map, NativeBackendKind::Claude),
            "antigravity" => parse_native_servers_map(map, NativeBackendKind::Antigravity),
            _ => BTreeMap::new(),
        });
    Ok(written_snapshot_from_entries(target, revision, entries))
}

#[cfg(all(test, windows))]
mod opt046_tests {
    use super::*;
    use crate::extension_store::transport::ExtensionWakeScope;

    #[tokio::test]
    async fn opt046_1c2_mcp_read_all_snapshots_skips_stopped_wsl_without_wake() {
        let d_claude = "opt046-r2m1-mcp-claude";
        let d_agy = "opt046-r2m1-mcp-agy";
        let _s1 = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(d_claude, false);
        let _s2 = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(d_agy, false);
        let dir = tempfile::tempdir().unwrap();
        let envs = preferences::test_mixed_extension_environments(dir.path(), d_claude, d_agy);
        let targets = resolve_targets(&envs, None);
        assert_eq!(targets.len(), 3);
        let wc0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(d_claude);
        let wa0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(d_agy);
        let wsl_claude_id = crate::instances::id("claude", d_claude, "elves-test");
        assert!(targets.iter().any(|t| t.id == wsl_claude_id));

        // 1) 首屏只读 / 仅选本机 create / 批量 update/delete/sync / 写后回读：两个无关停机 WSL 均保持 0 唤醒。
        for scope in [
            ExtensionWakeScope::for_read(false),
            ExtensionWakeScope::for_upsert("create", Some(&["codex:local".into()])),
            ExtensionWakeScope::for_upsert("update", None),
            ExtensionWakeScope::RequireRunningAll,
        ] {
            let snaps = read_all_snapshots(&targets, &scope).await;
            assert!(
                snaps
                    .iter()
                    .filter(|s| s.target.is_wsl)
                    .all(|s| !s.available)
            );
        }
        assert_eq!(
            crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(d_claude),
            wc0
        );
        assert_eq!(
            crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(d_agy),
            wa0
        );

        // 2) 仅显式勾选/导入源指向 wsl_claude_id：仅唤醒 d_claude，无关 d_agy 保持 0 唤醒。
        let import_scope = ExtensionWakeScope::for_import_items(&[
            json!({"id": "srv", "sourceInstanceId": wsl_claude_id}),
        ]);
        let _ = read_all_snapshots(&targets, &import_scope).await;
        assert!(crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(d_claude) > wc0);
        assert_eq!(
            crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(d_agy),
            wa0
        );
    }
}
