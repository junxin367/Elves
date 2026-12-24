//! 本机 Windows Claude 项目目录信任检查与原子更新（1:1 对应 `claude_shared.py` 目录信任模块）。
//!
//! - 不启动 Claude CLI、不发送消息、不改动工具审批权限，仅读写 `.claude.json["projects"][path].hasTrustDialogAccepted`；
//! - 读取时同时兼容 Windows 正斜杠（`E:/...`）与历史反斜杠（`E:\...`）键名，且忽略盘符大小写；
//! - 写入时与原生 CLI 共用 `.claude.json.lock` 目录锁，优先沿用已有键名否则按原生正斜杠格式新增，并在替换前复核文件指纹防止并发覆盖。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use serde_json::{Map, Value, json};

use super::{FileStat, file_stat, is_reparse_or_symlink, is_valid_local_cwd};

pub(crate) const MAX_CONFIG_BYTES: u64 = 16 * 1024 * 1024;
const LOCK_WAIT: Duration = Duration::from_secs(5);
const GIT_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) fn default_config_path() -> anyhow::Result<PathBuf> {
    if let Ok(override_dir) = std::env::var("CLAUDE_CONFIG_DIR")
        && !override_dir.trim().is_empty()
    {
        let root = PathBuf::from(override_dir.trim());
        if !root.is_absolute() {
            bail!("Claude 配置目录必须为绝对路径");
        }
        return Ok(root.join(".claude.json"));
    }
    Ok(super::super::Claude::local_home_dir()?.join(".claude.json"))
}

/// 格式化为本机 Claude `.claude.json` 规范路径键（剥离 `\\?\`、统一 `/`、Windows 盘符大写）。
pub(super) fn canonical_claude_project_key(path: &Path) -> String {
    let stripped = elves_core::strip_verbatim_prefix(path, false);
    let mut text = stripped.to_string_lossy().replace('\\', "/");
    let bytes = text.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_lowercase() && bytes[1] == b':' {
        let upper = (bytes[0] as char).to_ascii_uppercase();
        text = format!("{upper}{}", &text[1..]);
    }
    while text.len() > 1 && text.ends_with('/') && !text.ends_with(":/") {
        text.pop();
    }
    text
}

fn resolve_path(path: &Path, strict: bool) -> anyhow::Result<PathBuf> {
    if path.exists() {
        return Ok(elves_core::strip_verbatim_prefix(
            &fs::canonicalize(path)?,
            false,
        ));
    }
    if strict {
        bail!("项目目录不存在");
    }
    // 对尚待创建的托管目录，规范化最长已有祖先再拼回剩余相对段。
    let mut missing = Vec::new();
    let mut cur = path.to_path_buf();
    while !cur.exists() {
        let Some(name) = cur.file_name().map(|n| n.to_os_string()) else {
            bail!("项目目录无效");
        };
        missing.push(name);
        let Some(parent) = cur.parent() else {
            bail!("项目目录无效");
        };
        cur = parent.to_path_buf();
    }
    let mut resolved = elves_core::strip_verbatim_prefix(&fs::canonicalize(&cur)?, false);
    for seg in missing.into_iter().rev() {
        resolved.push(seg);
    }
    Ok(resolved)
}

fn run_git_toplevel(directory: &Path) -> Option<PathBuf> {
    let mut child = crate::process::hidden_command("git")
        .args(["-C"])
        .arg(directory)
        .args(["rev-parse", "--show-toplevel"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + GIT_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let output = child.wait_with_output().ok()?;
                let text = String::from_utf8(output.stdout).ok()?;
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return None;
                }
                return Some(PathBuf::from(trimmed));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

fn is_ancestor_or_same(ancestor: &Path, child: &Path) -> bool {
    let anc_key = elves_core::normalized_fs_path_key(ancestor);
    let child_key = elves_core::normalized_fs_path_key(child);
    if anc_key == child_key {
        return true;
    }
    let prefix = if anc_key.ends_with('/') {
        anc_key
    } else {
        format!("{anc_key}/")
    };
    child_key.starts_with(&prefix)
}

fn project_paths(cwd: &str, managed: bool) -> anyhow::Result<(PathBuf, PathBuf)> {
    if !is_valid_local_cwd(cwd) {
        bail!("项目目录无效");
    }
    let directory = resolve_path(Path::new(cwd), !managed)?;
    if directory.exists() && !directory.is_dir() {
        bail!("项目路径不是目录");
    }
    let mut boundary = directory.clone();
    if directory.is_dir()
        && let Some(git_top) = run_git_toplevel(&directory)
    {
        let resolved_top = resolve_path(&git_top, true)?;
        if !is_ancestor_or_same(&resolved_top, &directory) {
            bail!("项目的 Git 信任边界已变化");
        }
        boundary = resolved_top;
    }
    // 用户只确认具体项目；禁止将一次信任扩大到盘符根或整个用户主目录。
    let is_root = boundary.parent().is_none();
    let is_home = super::super::Claude::local_home_dir()
        .ok()
        .and_then(|h| resolve_path(&h, true).ok())
        .is_some_and(|h| {
            elves_core::normalized_fs_path_key(&boundary) == elves_core::normalized_fs_path_key(&h)
        });
    if is_root || is_home {
        bail!("请选择具体项目目录，不能在此确认整个主目录或磁盘");
    }
    Ok((directory, boundary))
}

fn read_config(path: &Path, writable: bool) -> anyhow::Result<(Value, Option<FileStat>)> {
    if writable && is_reparse_or_symlink(path) {
        bail!("Claude 配置为符号链接，未自动修改目录信任");
    }
    if !path.exists() {
        return Ok((json!({}), None));
    }
    let meta = fs::metadata(path)?;
    if !meta.is_file() || meta.len() > MAX_CONFIG_BYTES {
        bail!("Claude 配置无法安全读取，未修改目录信任");
    }
    let stat = file_stat(path)?;
    let raw = fs::read_to_string(path)?;
    let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let value: Value = serde_json::from_str(text)?;
    let Some(obj) = value.as_object() else {
        bail!("Claude 配置格式无效，未修改目录信任");
    };
    if let Some(projects) = obj.get("projects")
        && !projects.is_object()
    {
        bail!("Claude 配置格式无效，未修改目录信任");
    }
    Ok((value, Some(stat)))
}

fn is_path_trusted_in_projects(projects: &Map<String, Value>, target: &Path) -> bool {
    let target_key = elves_core::normalized_fs_path_key(target);
    projects.iter().any(|(k, entry)| {
        elves_core::normalized_fs_path_key(Path::new(k)) == target_key
            && entry
                .as_object()
                .and_then(|o| o.get("hasTrustDialogAccepted"))
                == Some(&Value::Bool(true))
    })
}

pub(super) fn inspect_in(cwd: &str, managed: bool, file: Option<&Path>) -> anyhow::Result<Value> {
    let (directory, boundary) = project_paths(cwd, managed)?;
    let cfg_path = match file {
        Some(p) => p.to_path_buf(),
        None => default_config_path()?,
    };
    let (value, _) = read_config(&cfg_path, false)?;
    let projects = value.get("projects").and_then(Value::as_object);
    let mut trusted = false;
    if let Some(projects) = projects {
        let mut current = directory.clone();
        let boundary_key = elves_core::normalized_fs_path_key(&boundary);
        loop {
            if is_path_trusted_in_projects(projects, &current) {
                trusted = true;
                break;
            }
            if elves_core::normalized_fs_path_key(&current) == boundary_key {
                break;
            }
            let Some(parent) = current.parent() else {
                break;
            };
            current = parent.to_path_buf();
        }
    }
    Ok(json!({
        "ok": true,
        "trusted": trusted,
        "projectPath": canonical_claude_project_key(&directory),
        "trustPath": canonical_claude_project_key(&boundary),
    }))
}

pub(super) fn confirm_in(
    cwd: &str,
    expected: &str,
    managed: bool,
    file: Option<&Path>,
) -> anyhow::Result<Value> {
    let cfg_path = match file {
        Some(p) => p.to_path_buf(),
        None => default_config_path()?,
    };
    let (directory, boundary) = project_paths(cwd, managed)?;
    let trust_path_str = canonical_claude_project_key(&boundary);
    if elves_core::normalized_fs_path_key(Path::new(expected))
        != elves_core::normalized_fs_path_key(&boundary)
        || expected != trust_path_str
    {
        bail!("项目目录已变化，请重新确认信任");
    }
    if managed {
        fs::create_dir_all(&directory)?;
    }
    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let lock_path = PathBuf::from(format!("{}.lock", cfg_path.display()));
    let deadline = Instant::now() + LOCK_WAIT;
    // 与原生 CLI 使用同一个 `.claude.json.lock` 目录锁；不删除或接管其他进程持有的锁。
    loop {
        match fs::create_dir(&lock_path) {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if Instant::now() >= deadline {
                    bail!("Claude 正在更新配置，请稍后重试目录信任");
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(e).context("创建 Claude 配置锁失败"),
        }
    }

    struct DirLockGuard(PathBuf);
    impl Drop for DirLockGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir(&self.0);
        }
    }
    let _guard = DirLockGuard(lock_path);

    let (mut value, before_stat) = read_config(&cfg_path, true)?;
    let root_obj = value
        .as_object_mut()
        .context("Claude 配置格式无效，未修改目录信任")?;
    let projects_val = root_obj
        .entry("projects".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let projects = projects_val
        .as_object_mut()
        .context("Claude 项目配置格式无效，未修改目录信任")?;

    // 优先沿用与规范正斜杠一致的已有键，其次复用任意大小写/反斜杠等价键，否则写入正斜杠新键。
    let boundary_norm = elves_core::normalized_fs_path_key(&boundary);
    let target_key = if projects.contains_key(&trust_path_str) {
        trust_path_str.clone()
    } else if let Some(existing_key) = projects
        .keys()
        .find(|k| elves_core::normalized_fs_path_key(Path::new(k)) == boundary_norm)
        .cloned()
    {
        existing_key
    } else {
        trust_path_str.clone()
    };

    let entry_val = projects
        .entry(target_key)
        .or_insert_with(|| Value::Object(Map::new()));
    let entry = entry_val
        .as_object_mut()
        .context("Claude 项目配置格式无效，未修改目录信任")?;

    if entry.get("hasTrustDialogAccepted") != Some(&Value::Bool(true)) {
        entry.insert("hasTrustDialogAccepted".to_owned(), Value::Bool(true));
        let mut serialized = serde_json::to_vec_pretty(&value)?;
        serialized.push(b'\n');

        // 替换前再次校验配置指纹，防止持锁期间被外部写入覆盖。
        let current_stat = if cfg_path.exists() {
            Some(file_stat(&cfg_path)?)
        } else {
            None
        };
        if before_stat != current_stat {
            bail!("Claude 配置已变化，请重新确认目录信任");
        }
        crate::settings::atomic_write(&cfg_path, &serialized)?;
    }

    Ok(json!({
        "ok": true,
        "trusted": true,
        "projectPath": canonical_claude_project_key(&directory),
        "trustPath": trust_path_str,
    }))
}

#[derive(Clone)]
struct CachedLocalTrust {
    directory: PathBuf,
    project_path: String,
    trust_path: String,
    config_stat: FileStat,
}

/// 本机 Claude 已信任项目目录的指纹读穿缓存：
/// - 仅缓存 `trusted == true` 的目录；键绑定 `(cfg_path, managed, cwd)`；
/// - 命中时仅做一次微秒级 `file_stat(.claude.json)` 校验指纹，未变则跳过 `git rev-parse` 子进程与 JSON 解析；
/// - 一旦用户外部修改 `.claude.json`（如手动撤销信任），文件指纹失配立即失效并重走完整校验，保证与原生配置唯一真源严格一致。
#[derive(Default)]
pub(crate) struct LocalTrustCache {
    entries: std::sync::Mutex<std::collections::HashMap<(String, bool, String), CachedLocalTrust>>,
}

impl LocalTrustCache {
    fn lock_entries(
        &self,
    ) -> std::sync::MutexGuard<
        '_,
        std::collections::HashMap<(String, bool, String), CachedLocalTrust>,
    > {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn record_trusted(&self, cfg_path: &Path, cwd: &str, managed: bool, value: &Value) {
        if value["ok"] != true || value["trusted"] != true {
            return;
        }
        let (Some(project_path), Some(trust_path)) =
            (value["projectPath"].as_str(), value["trustPath"].as_str())
        else {
            return;
        };
        let Ok(directory) = resolve_path(Path::new(cwd), !managed) else {
            return;
        };
        let Ok(stat) = file_stat(cfg_path) else {
            return;
        };
        let key = (
            elves_core::normalized_fs_path_key(cfg_path),
            managed,
            elves_core::normalized_fs_path_key(Path::new(cwd)),
        );
        self.lock_entries().insert(
            key,
            CachedLocalTrust {
                directory,
                project_path: project_path.to_owned(),
                trust_path: trust_path.to_owned(),
                config_stat: stat,
            },
        );
    }

    fn try_read_trusted(&self, cfg_path: &Path, cwd: &str, managed: bool) -> Option<Value> {
        let cfg_key = elves_core::normalized_fs_path_key(cfg_path);
        let key = (
            cfg_key.clone(),
            managed,
            elves_core::normalized_fs_path_key(Path::new(cwd)),
        );
        let cached = self.lock_entries().get(&key).cloned()?;
        let current_stat = file_stat(cfg_path).ok();
        if current_stat.as_ref() != Some(&cached.config_stat) {
            self.lock_entries().retain(|k, _| k.0 != cfg_key);
            return None;
        }
        let dir_valid = if cached.directory.exists() {
            cached.directory.is_dir()
        } else {
            managed
        };
        if !dir_valid {
            self.lock_entries().remove(&key);
            return None;
        }
        Some(json!({
            "ok": true,
            "trusted": true,
            "projectPath": cached.project_path,
            "trustPath": cached.trust_path,
        }))
    }
}

pub(crate) fn inspect_or_confirm(cwd: &str, managed: bool, confirmed_path: Option<&str>) -> Value {
    let result = match confirmed_path {
        Some(expected) => confirm_in(cwd, expected, managed, None),
        None => inspect_in(cwd, managed, None),
    };
    match result {
        Ok(value) => value,
        Err(_) => json!({
            "ok": false,
            "code": 409,
            "message": "无法安全确认或保存 Claude 目录信任，首条消息尚未发送，请核对后重试",
        }),
    }
}

pub(crate) fn inspect_or_confirm_cached(
    cache: &LocalTrustCache,
    cwd: &str,
    managed: bool,
    confirmed_path: Option<&str>,
) -> Value {
    if confirmed_path.is_none()
        && is_valid_local_cwd(cwd)
        && let Ok(cfg_path) = default_config_path()
        && let Some(hit) = cache.try_read_trusted(&cfg_path, cwd, managed)
    {
        return hit;
    }
    let result = match confirmed_path {
        Some(expected) => confirm_in(cwd, expected, managed, None),
        None => inspect_in(cwd, managed, None),
    };
    match result {
        Ok(value) => {
            if let Ok(cfg_path) = default_config_path() {
                cache.record_trusted(&cfg_path, cwd, managed, &value);
            }
            value
        }
        Err(_) => json!({
            "ok": false,
            "code": 409,
            "message": "无法安全确认或保存 Claude 目录信任，首条消息尚未发送，请核对后重试",
        }),
    }
}
