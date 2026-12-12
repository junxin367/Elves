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
    apply_antigravity_json, apply_claude_json, apply_codex_toml, build_antigravity_entry,
    build_claude_entry, parse_antigravity_json, parse_antigravity_servers_map, parse_claude_json,
    parse_claude_servers_map, parse_codex_toml,
};
use super::model::{
    InstanceTarget, McpError, McpServer, NativeInstanceSnapshot, NativeServerEntry,
};
use super::registry::compute_revision;
use crate::{HarnessAuthorization, permissions, preferences};

const CLAUDE_MAX_BYTES: u64 = 16 * 1024 * 1024;
const CLAUDE_LOCK_WAIT: Duration = Duration::from_secs(5);
const WSL_READ_TIMEOUT: Duration = Duration::from_secs(10);
const WSL_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const WSL_MAX_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const WSL_MAX_STDERR_BYTES: usize = 8 * 1024;

static WSL_MCP_FILE_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("wsl_mcp_file.py", include_str!("wsl_mcp_file.py"));

fn backend_rank(backend: &str) -> u8 {
    match backend {
        "codex" => 0,
        "claude" => 1,
        "antigravity" => 2,
        _ => 99,
    }
}

fn backend_short_name(backend: &str) -> String {
    match backend {
        "codex" => "Codex".into(),
        "claude" => "Claude".into(),
        "antigravity" => "Antigravity".into(),
        other => other.to_owned(),
    }
}

fn normalize_slash(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase()
}

/// 解析目标 Claude 实例是否配置了自定义 `CLAUDE_CONFIG_DIR` 覆盖目录。
fn claude_config_dir_override(env: &preferences::Environment) -> Option<String> {
    let claude_home = env.claude_home.trim();
    if claude_home.is_empty() {
        return None;
    }
    let default_dir = format!("{}/.claude", env.home.trim_end_matches(['/', '\\']));
    if normalize_slash(claude_home) == normalize_slash(&default_dir) {
        None
    } else {
        Some(claude_home.to_owned())
    }
}

/// 根据已检测环境解析全部「已安装且 `ready`」的同步目标实例，并按方案 B+ 环境分组稳定排序。
pub(crate) fn resolve_targets(
    environments: &[preferences::Environment],
    enabled_sidebar_ids: Option<&HashSet<String>>,
) -> Vec<InstanceTarget> {
    let mut targets = Vec::new();
    for instance in crate::instances::catalog(environments) {
        if !instance.installed || !instance.ready {
            continue;
        }
        let Some(env) = environments
            .iter()
            .find(|e| e.id == instance.environment_id && e.error.is_none())
        else {
            continue;
        };
        let is_wsl = !env.distribution.is_empty();
        // 未接入的 WSL Codex 已在 `instance.ready == false` 时被过滤；此处再次兜底仅允许本机 Codex。
        if instance.backend == "codex" && is_wsl {
            continue;
        }

        let (display, local_path, claude_override) = match instance.backend.as_str() {
            "codex" => {
                if env.codex_home.is_empty() {
                    continue;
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
                    continue;
                }
                let display = format!("{}/.claude.json", base_dir.trim_end_matches(['/', '\\']));
                // WSL 实例读写走 wsl_mcp_file.py；local_path 仅用于本机与非 Windows 测试夹具。
                let local_path = PathBuf::from(base_dir).join(".claude.json");
                (display, local_path, override_dir)
            }
            "antigravity" => {
                let agy_home = env.antigravity_home();
                if agy_home.is_empty() {
                    continue;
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
            _ => continue,
        };

        if !is_wsl && !local_path.is_absolute() {
            continue;
        }

        let hidden_in_sidebar =
            enabled_sidebar_ids.is_some_and(|enabled| !enabled.contains(&instance.id));

        targets.push(InstanceTarget {
            id: instance.id,
            name: backend_short_name(&instance.backend),
            backend: instance.backend,
            label: instance.label,
            environment_id: instance.environment_id,
            distribution: env.distribution.clone(),
            user: env.user.clone(),
            is_wsl,
            hidden_in_sidebar,
            config_path_display: display,
            local_path,
            claude_config_dir_override: claude_override,
        });
    }

    // 排序确定：本机 Windows 在前，其后按 WSL 发行版名分组；同环境内固定 Codex -> Claude -> Antigravity。
    targets.sort_by(|a, b| {
        a.is_wsl
            .cmp(&b.is_wsl)
            .then_with(|| {
                a.distribution
                    .to_ascii_lowercase()
                    .cmp(&b.distribution.to_ascii_lowercase())
            })
            .then_with(|| backend_rank(&a.backend).cmp(&backend_rank(&b.backend)))
            .then_with(|| a.user.cmp(&b.user))
            .then_with(|| a.id.cmp(&b.id))
    });
    targets
}

fn use_wsl_subprocess(target: &InstanceTarget) -> bool {
    target.is_wsl && cfg!(windows)
}

/// 并发读取全部已接入目标实例的活态原生 MCP 配置快照；同一 WSL `(distribution, user)` 合并为单次进程批量读取，
/// 单个实例离线或损坏不会阻断其余列。
pub(crate) async fn read_all_snapshots(targets: &[InstanceTarget]) -> Vec<NativeInstanceSnapshot> {
    let mut local_jobs: Vec<(usize, InstanceTarget)> = Vec::new();
    let mut wsl_groups: BTreeMap<(String, String), Vec<(usize, InstanceTarget)>> = BTreeMap::new();

    for (idx, target) in targets.iter().enumerate() {
        if use_wsl_subprocess(target) {
            wsl_groups
                .entry((target.distribution.clone(), target.user.clone()))
                .or_default()
                .push((idx, target.clone()));
        } else {
            local_jobs.push((idx, target.clone()));
        }
    }

    let local_fut = join_all(local_jobs.into_iter().map(|(idx, target)| async move {
        let target_for_read = target.clone();
        let result = tokio::task::spawn_blocking(move || read_local_instance(&target_for_read))
            .await
            .unwrap_or_else(|_| Err(McpError::new(503, "读取本机 MCP 配置失败")));
        (idx, snapshot_from_result(target, result))
    }));

    let wsl_fut = join_all(wsl_groups.into_values().map(read_wsl_batch));
    let (local_results, wsl_batch_results) = tokio::join!(local_fut, wsl_fut);

    let mut ordered: Vec<Option<NativeInstanceSnapshot>> = vec![None; targets.len()];
    for (idx, snap) in local_results {
        ordered[idx] = Some(snap);
    }
    for batch in wsl_batch_results {
        for (idx, snap) in batch {
            ordered[idx] = Some(snap);
        }
    }
    ordered
        .into_iter()
        .enumerate()
        .map(|(idx, opt)| {
            opt.unwrap_or_else(|| NativeInstanceSnapshot {
                target: targets[idx].clone(),
                available: false,
                error: Some("无法读取实例 MCP 配置".into()),
                revision: String::new(),
                entries: BTreeMap::new(),
            })
        })
        .collect()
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
    let (bytes, exists) = match fs::symlink_metadata(path) {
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
                fs::read(path).map_err(|_| McpError::new(403, format!("无法读取 {label}")))?,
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
            let entries = parse_claude_json(&text)?;
            Ok((rev, entries))
        }
        "antigravity" => {
            let (text, rev) = permissions::read_file(&target.local_path)?;
            let entries = parse_antigravity_json(&text)?;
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
            Err(err) => {
                if let Some(api_err) = err.downcast_ref::<super::super::ApiError>() {
                    if api_err.status_code() == 409 {
                        return Ok(Err(McpError::revision_conflict(
                            Some(instance_id_owned.clone()),
                            format!("{label_owned} 已在外部变化，请重新读取核对"),
                        )));
                    }
                    return Ok(Err(McpError::from(api_err.clone())));
                }
                Ok(Err(McpError::new(
                    503,
                    format!("保存 {label_owned} 失败，请检查文件权限后重试"),
                )))
            }
        }
    });
    match committed {
        Ok(Ok(())) => Ok(new_rev),
        Ok(Err(err)) => Err(err),
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}

/// 单实例 MCP 写入完成后的回执（含最新修订号及顺带产出的该实例完整快照，
/// 供 `toggle` / `toggleBatch` / `sync` 在读缓存命中时原地增量更新，避免重扫全部 WSL 实例）。
pub(crate) struct WrittenMcpInstanceSnapshot {
    pub revision: String,
    pub snapshot: Option<NativeInstanceSnapshot>,
}

/// 将单条 MCP 变更原子写入目标实例原生配置（`Some(server)` 启用/更新，`None` 取消勾选移除），返回最新修订号与实例快照。
pub(crate) async fn write_instance_entry(
    target: &InstanceTarget,
    id: &str,
    server: Option<&McpServer>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
) -> Result<WrittenMcpInstanceSnapshot, McpError> {
    if use_wsl_subprocess(target) {
        return write_wsl_instance(target, id, server, expected_revision, authorization).await;
    }
    match target.backend.as_str() {
        "codex" => {
            // 与 permissions / instance_settings 共用同实例作用域互斥锁，避免并发改写 config.toml 且不阻塞其他实例。
            let _guard = permissions::config_write_lock_for(&target.id).await;
            let (text, current_rev) = permissions::read_file(&target.local_path)?;
            if current_rev != expected_revision {
                return Err(McpError::revision_conflict(
                    Some(target.id.clone()),
                    "Codex 配置文件（config.toml）已在外部变化，请重新读取核对",
                ));
            }
            let updated = apply_codex_toml(&text, id, server)?;
            let new_rev = commit_permissions_save(
                &target.local_path,
                &target.id,
                "Codex 配置文件（config.toml）",
                &updated,
                expected_revision,
                authorization,
            )
            .await?;
            let snapshot = parse_codex_toml(&updated)
                .ok()
                .map(|entries| NativeInstanceSnapshot {
                    target: target.clone(),
                    available: true,
                    error: None,
                    revision: new_rev.clone(),
                    entries,
                });
            Ok(WrittenMcpInstanceSnapshot {
                revision: new_rev,
                snapshot,
            })
        }
        "claude" => {
            save_local_claude_json_async(target, id, server, expected_revision, authorization).await
        }
        "antigravity" => {
            // 与 instance_settings 共用同实例作用域互斥锁，防止并发改写 mcp_config.json 且不阻塞其他实例。
            let _guard = permissions::config_write_lock_for(&target.id).await;
            let (text, current_rev) = permissions::read_file(&target.local_path)?;
            if current_rev != expected_revision {
                return Err(McpError::revision_conflict(
                    Some(target.id.clone()),
                    "Antigravity 配置文件（mcp_config.json）已在外部变化，请重新读取核对",
                ));
            }
            let updated = apply_antigravity_json(&text, id, server, target.is_wsl)?;
            let new_rev = commit_permissions_save(
                &target.local_path,
                &target.id,
                "Antigravity 配置文件（mcp_config.json）",
                &updated,
                expected_revision,
                authorization,
            )
            .await?;
            let snapshot =
                parse_antigravity_json(&updated)
                    .ok()
                    .map(|entries| NativeInstanceSnapshot {
                        target: target.clone(),
                        available: true,
                        error: None,
                        revision: new_rev.clone(),
                        entries,
                    });
            Ok(WrittenMcpInstanceSnapshot {
                revision: new_rev,
                snapshot,
            })
        }
        _ => Err(McpError::new(400, "不支持的实例类型")),
    }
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
) -> Result<WrittenMcpInstanceSnapshot, McpError> {
    let path = &target.local_path;
    let instance_id = target.id.as_str();
    let is_wsl = target.is_wsl;
    // 1. 先预校验投影，避免持锁后才发现参数不合法。
    if let Some(srv) = server {
        let _ = build_claude_entry(srv, is_wsl)?;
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
    let updated = apply_claude_json(&text, id, server, is_wsl)?;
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
    let parsed_entries = parse_claude_json(&updated).ok();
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
        match fs::rename(&temp_owned, &path_owned) {
            Ok(()) => Ok(Ok(())),
            #[cfg(windows)]
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                match crate::settings::atomic_write(&path_owned, &updated_bytes) {
                    Ok(()) => {
                        let _ = fs::remove_file(&temp_owned);
                        Ok(Ok(()))
                    }
                    Err(_) => Ok(Err(McpError::new(503, "保存 Claude .claude.json 失败"))),
                }
            }
            Err(_) => Ok(Err(McpError::new(503, "保存 Claude .claude.json 失败"))),
        }
    });
    match committed {
        Ok(Ok(())) => {
            temp_guard.disarm();
            let snapshot = parsed_entries.map(|entries| NativeInstanceSnapshot {
                target: target.clone(),
                available: true,
                error: None,
                revision: new_rev.clone(),
                entries,
            });
            Ok(WrittenMcpInstanceSnapshot {
                revision: new_rev,
                snapshot,
            })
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
) -> Vec<(usize, NativeInstanceSnapshot)> {
    let Some((_, first)) = group.first() else {
        return Vec::new();
    };
    let distribution = first.distribution.clone();
    let user = first.user.clone();
    let fail_all = |err: McpError| -> Vec<(usize, NativeInstanceSnapshot)> {
        group
            .iter()
            .map(|(idx, target)| {
                (
                    *idx,
                    NativeInstanceSnapshot {
                        target: target.clone(),
                        available: false,
                        error: Some(err.message.clone()),
                        revision: String::new(),
                        entries: BTreeMap::new(),
                    },
                )
            })
            .collect()
    };

    if !preferences::valid_distribution_name(&distribution)
        || user.is_empty()
        || user.contains('\0')
    {
        return fail_all(McpError::new(400, "WSL 实例环境信息无效"));
    }

    let mut command =
        crate::wsl_python::build_wsl_python_command(&crate::wsl_python::WslPythonCommandOptions {
            distribution: &distribution,
            user: &user,
            cd: None,
            login_shell: false,
            python_args: &["-u"],
            script_label: WSL_MCP_FILE_SCRIPT.label(),
            capture_stderr: true,
        });
    let child = match command.spawn() {
        Ok(c) => c,
        Err(_) => {
            return fail_all(McpError::new(
                503,
                format!("WSL 发行版 {distribution} 不可访问或未安装 python3"),
            ));
        }
    };
    let batch_targets: Vec<Value> = group
        .iter()
        .map(|(_, target)| {
            let mut item = json!({
                "key": target.id,
                "target": target.backend,
            });
            if target.backend == "claude" {
                item["claudeConfigDir"] =
                    json!(target.claude_config_dir_override.as_deref().unwrap_or(""));
            }
            item
        })
        .collect();
    let req = json!({
        "op": "readBatch",
        "targets": batch_targets,
    });
    let stdin_payload =
        WSL_MCP_FILE_SCRIPT.encode_payload(&serde_json::to_vec(&req).unwrap_or_default());
    let output = match crate::wsl_python::run_child_with_stdin(
        child,
        stdin_payload,
        WSL_READ_TIMEOUT,
        WSL_MAX_STDOUT_BYTES,
        WSL_MAX_STDERR_BYTES,
    )
    .await
    {
        Ok(out) => out,
        Err(crate::wsl_python::RunError::Timeout(_)) => {
            return fail_all(McpError::new(
                504,
                format!("读取 WSL 发行版 {distribution} 配置超时"),
            ));
        }
        Err(crate::wsl_python::RunError::StdoutLimitExceeded { .. }) => {
            return fail_all(McpError::new(
                503,
                format!("WSL 发行版 {distribution} 返回的 MCP 配置超出大小上限"),
            ));
        }
        Err(crate::wsl_python::RunError::Io(_)) => {
            return fail_all(McpError::new(
                503,
                format!("无法读取 WSL 发行版 {distribution} 配置"),
            ));
        }
    };
    if !output.status.success() {
        let diag = crate::wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
        let msg = if diag.is_empty() {
            format!("WSL 发行版 {distribution} 未运行或无法访问配置目录")
        } else {
            format!("WSL 发行版 {distribution} 未运行或无法访问配置目录（{diag}）")
        };
        return fail_all(McpError::new(503, msg));
    }
    let response: Value = match serde_json::from_slice(&output.stdout) {
        Ok(val) => val,
        Err(_) => {
            return fail_all(McpError::new(
                503,
                format!("WSL 发行版 {distribution} 返回的 MCP 配置响应无效"),
            ));
        }
    };
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        return fail_all(McpError::new(
            code,
            response["message"]
                .as_str()
                .unwrap_or("无法读取 WSL MCP 配置"),
        ));
    }
    let results_map = response["results"].as_object();
    let empty = serde_json::Map::new();
    group
        .into_iter()
        .map(|(idx, target)| {
            let entry_result = results_map
                .and_then(|m| m.get(&target.id))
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
                        "claude" => parse_claude_servers_map(map),
                        "antigravity" => parse_antigravity_servers_map(map),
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
) -> Result<WrittenMcpInstanceSnapshot, McpError> {
    if !preferences::valid_distribution_name(&target.distribution)
        || target.user.is_empty()
        || target.user.contains('\0')
    {
        return Err(McpError::new(400, "WSL 实例环境信息无效"));
    }
    let entry = match (target.backend.as_str(), server) {
        (_, None) => Value::Null,
        ("claude", Some(srv)) => build_claude_entry(srv, true)?,
        ("antigravity", Some(srv)) => build_antigravity_entry(srv, true)?,
        _ => return Err(McpError::new(400, "不支持的 WSL MCP 实例类型")),
    };

    let mut command =
        crate::wsl_python::build_wsl_python_command(&crate::wsl_python::WslPythonCommandOptions {
            distribution: &target.distribution,
            user: &target.user,
            cd: None,
            login_shell: false,
            python_args: &["-u"],
            script_label: WSL_MCP_FILE_SCRIPT.label(),
            capture_stderr: true,
        });
    let child = command.spawn().map_err(|_| {
        McpError::new(
            503,
            format!(
                "无法启动 WSL 发行版 {} 的 MCP 配置写入程序",
                target.distribution
            ),
        )
    })?;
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
    let stdin_payload =
        WSL_MCP_FILE_SCRIPT.encode_payload(&serde_json::to_vec(&req).unwrap_or_default());
    let unknown = |detail: Option<String>| {
        let msg = match detail.filter(|d| !d.is_empty()) {
            Some(d) => format!(
                "无法确认 {} 的 MCP 保存结果，请重新读取核对（{d}）",
                target.label
            ),
            None => format!("无法确认 {} 的 MCP 保存结果，请重新读取核对", target.label),
        };
        McpError::outcome_unknown(msg)
    };
    let output = match crate::wsl_python::run_child_with_guarded_stdin(
        child,
        stdin_payload,
        authorization,
        WSL_WRITE_TIMEOUT,
        WSL_MAX_STDOUT_BYTES,
        WSL_MAX_STDERR_BYTES,
    )
    .await
    {
        Ok(out) => out,
        Err(crate::wsl_python::GuardedRunError::BeforeDispatch(failure)) => {
            return Err(McpError::from(super::super::authorization_error(failure)));
        }
        Err(crate::wsl_python::GuardedRunError::AfterDispatch(err)) => {
            return Err(unknown(Some(err.to_string())));
        }
    };
    if !output.status.success() {
        let diag = crate::wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
        return Err(unknown((!diag.is_empty()).then_some(diag)));
    }
    let response: Value = serde_json::from_slice(&output.stdout).map_err(|_| unknown(None))?;
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        let msg = response["message"]
            .as_str()
            .unwrap_or("WSL MCP 配置保存失败，请重新读取核对");
        if code == 409 || response["errorCode"].as_str() == Some("revisionConflict") {
            return Err(McpError::revision_conflict(Some(target.id.clone()), msg));
        }
        return Err(McpError::new(
            if [400, 403, 409, 413, 422, 503].contains(&code) {
                code
            } else {
                503
            },
            msg,
        ));
    }
    let revision = response["revision"].as_str().unwrap_or_default().to_owned();
    let snapshot = response
        .get("mcpServers")
        .and_then(Value::as_object)
        .map(|map| {
            let entries = match target.backend.as_str() {
                "claude" => parse_claude_servers_map(map),
                "antigravity" => parse_antigravity_servers_map(map),
                _ => BTreeMap::new(),
            };
            NativeInstanceSnapshot {
                target: target.clone(),
                available: true,
                error: None,
                revision: revision.clone(),
                entries,
            }
        });
    Ok(WrittenMcpInstanceSnapshot { revision, snapshot })
}
