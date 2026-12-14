//! 本机 Windows Claude 原生会话永久删除（1:1 对应 `native_delete.py` 的 `backend == "claude"` 路径）。
//!
//! 只清理明确 UUID 的原生会话记录、子代理目录与原生索引项，绝不触碰项目工作区；
//! 全程防符号链接/重解析点越界、校验文件指纹与持有者占用、区分 `changed == false` 与未知结果。

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{Context, bail, ensure};
use serde_json::{Map, Value, json};

const MAX_INDEX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FILES: usize = 100_000;
const MAX_IDS: usize = 4096;

fn validate_uuid(sid: &str) -> anyhow::Result<String> {
    let parsed = uuid::Uuid::parse_str(sid).context("原生会话 ID 无效")?;
    ensure!(parsed.to_string() == sid, "原生会话 ID 无效");
    Ok(sid.to_owned())
}

fn safe_path(root: &Path, relative: &str) -> anyhow::Result<PathBuf> {
    let rel = Path::new(relative);
    ensure!(!rel.is_absolute(), "删除路径越界");
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        let Component::Normal(part) = comp else {
            bail!("删除路径越界");
        };
        cur.push(part);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => ensure!(
                !elves_core::is_link_metadata(&meta),
                "会话数据包含链接或重解析点，未删除"
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    let root_key = elves_core::normalized_fs_path_key(root);
    let cur_key = elves_core::normalized_fs_path_key(&cur);
    let prefix = if root_key.ends_with('/') {
        root_key.clone()
    } else {
        format!("{root_key}/")
    };
    ensure!(
        cur_key == root_key || cur_key.starts_with(&prefix),
        "删除路径越界"
    );
    Ok(cur)
}

fn rel_slash(path: &Path, root: &Path) -> anyhow::Result<String> {
    let rel = path.strip_prefix(root).context("删除路径越界")?;
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

fn file_stamp(path: &Path) -> anyhow::Result<Value> {
    let meta = fs::metadata(path)?;
    let size = meta.len();
    let mtime_ns = meta
        .modified()?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        .to_string();
    #[cfg(windows)]
    let (vol, hi, lo) = {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let f = fs::OpenOptions::new().read(true).share_mode(7).open(path)?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let ok =
            unsafe { GetFileInformationByHandle(HANDLE(f.as_raw_handle()), &mut info).is_ok() };
        ensure!(ok, "无法读取会话文件指纹");
        (
            u64::from(info.dwVolumeSerialNumber),
            u64::from(info.nFileIndexHigh),
            u64::from(info.nFileIndexLow),
        )
    };
    #[cfg(not(windows))]
    let (vol, hi, lo) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), 0u64, meta.ino())
    };
    Ok(json!([vol, hi, lo, size, mtime_ns]))
}

/// 从 Claude 会话锁文件 JSON 的 `pid` 字段（数字或数字字符串）解析 PID，缺失或无效时回退解析文件名主干。
pub(crate) fn parse_session_lock_pid(pid_value: Option<&Value>, path: &Path) -> Option<u32> {
    pid_value
        .and_then(|v| {
            v.as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .or_else(|| v.as_str().and_then(|s| s.parse::<u32>().ok()))
        })
        .or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| s.parse::<u32>().ok())
        })
}

fn filter_index(kind: &str, data: &[u8], ids: &HashSet<&str>) -> anyhow::Result<Vec<u8>> {
    if kind == "jsonl" {
        let mut out = Vec::with_capacity(data.len());
        let mut start = 0;
        while start < data.len() {
            let end = data[start..]
                .iter()
                .position(|&b| b == b'\n')
                .map(|p| start + p + 1)
                .unwrap_or(data.len());
            let line = &data[start..end];
            start = end;
            if line.iter().all(|b| b.is_ascii_whitespace()) {
                out.extend_from_slice(line);
                continue;
            }
            let row: Value = serde_json::from_slice(line).context("原生历史索引格式无效")?;
            let obj = row.as_object().context("原生历史索引格式无效")?;
            let matches = obj
                .get("sessionId")
                .and_then(Value::as_str)
                .is_some_and(|sid| ids.contains(sid));
            if !matches {
                out.extend_from_slice(line);
            }
        }
        return Ok(out);
    }
    if kind == "claude-index" {
        let mut value: Value = serde_json::from_slice(data).context("Claude 会话索引格式无效")?;
        let entries = value
            .get_mut("entries")
            .and_then(Value::as_array_mut)
            .context("Claude 会话索引格式无效")?;
        entries.retain(|row| {
            !row.get("sessionId")
                .and_then(Value::as_str)
                .is_some_and(|sid| ids.contains(sid))
        });
        let mut out = serde_json::to_vec(&value)?;
        out.push(b'\n');
        return Ok(out);
    }
    bail!("不支持的 Claude 索引类型：{kind}")
}

/// 项目 `sessions-index.json` 是否记录了该会话；`claude-index` 过滤会重排格式，不能用“过滤后字节不同”判断。
fn claude_index_mentions(data: &[u8], sid: &str) -> anyhow::Result<bool> {
    let value: Value = serde_json::from_slice(data).context("Claude 会话索引格式无效")?;
    let entries = value
        .get("entries")
        .and_then(Value::as_array)
        .context("Claude 会话索引格式无效")?;
    Ok(entries
        .iter()
        .any(|row| row.get("sessionId").and_then(Value::as_str) == Some(sid)))
}

fn canonical_root(root: &Path) -> anyhow::Result<PathBuf> {
    let meta = fs::symlink_metadata(root).context("原生会话目录不存在，未删除")?;
    ensure!(
        !elves_core::is_link_metadata(&meta),
        "原生会话目录是符号链接，未删除"
    );
    ensure!(meta.is_dir(), "原生会话目录不存在，未删除");
    Ok(elves_core::strip_verbatim_prefix(
        &fs::canonicalize(root)?,
        false,
    ))
}

fn collect_tree(
    root: &Path,
    dir: &Path,
    files: &mut BTreeMap<String, Value>,
    directories: &mut Vec<String>,
    file_counter: &mut usize,
) -> anyhow::Result<()> {
    directories.push(rel_slash(dir, root)?);
    let mut entries = fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let child = entry.path();
        let rel = rel_slash(&child, root)?;
        let safe_child = safe_path(root, &rel)?;
        let meta = fs::symlink_metadata(&safe_child)?;
        ensure!(
            !elves_core::is_link_metadata(&meta),
            "会话数据包含链接或重解析点，未删除"
        );
        if meta.is_dir() {
            collect_tree(root, &safe_child, files, directories, file_counter)?;
        } else {
            ensure!(meta.is_file(), "会话目录包含特殊文件");
            *file_counter += 1;
            ensure!(*file_counter <= MAX_FILES, "会话文件数量过多");
            files.insert(rel, file_stamp(&safe_child)?);
        }
    }
    Ok(())
}

pub(crate) fn prepare_in(root: &Path, sid: &str) -> anyhow::Result<Value> {
    validate_uuid(sid)?;
    let root = canonical_root(root)?;
    let projects = safe_path(&root, "projects")?;
    ensure!(projects.is_dir(), "无法唯一定位 Claude 原生会话，未删除");

    let target_name = format!("{sid}.jsonl");
    let mut logs = Vec::new();
    for entry in fs::read_dir(&projects)?.flatten() {
        let dir_path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&dir_path) else {
            continue;
        };
        if elves_core::is_link_metadata(&meta) || !meta.is_dir() {
            continue;
        }
        let candidate = dir_path.join(&target_name);
        if candidate.exists() {
            let rel = rel_slash(&candidate, &root)?;
            let checked = safe_path(&root, &rel)?;
            if checked.is_file() {
                logs.push(checked);
            }
        }
    }
    // 用户要求（AGY-001 扩展到所有实例）：Elves 里仍有记录、原生 `<id>.jsonl` 已被外部清理的 Claude 会话
    // 仍须能被永久删除，不能因找不到会话文件永远停在“无法唯一定位”。必须保留的约束
    // （与 `native_delete.py` 的 Claude 分支保持一致，共享夹具 `scripts/fixtures/session-deletion/claude-prepare-cases.json`）：
    // 1) `projects` 目录必须存在（上方已校验），否则可能是环境或用户目录错误，仍拒绝；
    // 2) 多个项目目录下都有同名 jsonl 仍拒绝（无法确定归属）；
    // 3) 仅剩残留时清理范围只限各项目目录下的 `<id>` 子代理目录、tasks/file-history/session-env/debug/todos 中该 ID 的残留，
    //    以及确实记录了该 ID 的项目 `sessions-index.json` 条目和 `history.jsonl` 条目；占用仍由原生进程登记核对。
    ensure!(logs.len() <= 1, "无法唯一定位 Claude 原生会话，未删除");
    let mut paths: Vec<String> = Vec::new();
    let mut project_indexes: Vec<PathBuf> = Vec::new();
    if let Some(log_path) = logs.first() {
        let parent = log_path.parent().context("无法定位会话所属项目目录")?;
        paths.push(rel_slash(log_path, &root)?);
        paths.push(rel_slash(&parent.join(sid), &root)?);
        project_indexes.push(parent.join("sessions-index.json"));
    } else {
        let mut project_dirs: Vec<PathBuf> = fs::read_dir(&projects)?
            .flatten()
            .map(|entry| entry.path())
            .collect();
        project_dirs.sort();
        for dir in project_dirs {
            let Ok(meta) = fs::symlink_metadata(&dir) else {
                continue;
            };
            if elves_core::is_link_metadata(&meta) || !meta.is_dir() {
                continue;
            }
            paths.push(rel_slash(&dir.join(sid), &root)?);
            let index = dir.join("sessions-index.json");
            if index.exists() {
                let checked = safe_path(&root, &rel_slash(&index, &root)?)?;
                if claude_index_mentions(
                    &super::read_bounded_index(
                        &checked,
                        MAX_INDEX_BYTES,
                        "会话索引过大，无法安全清理",
                    )?,
                    sid,
                )? {
                    project_indexes.push(index);
                }
            }
        }
    }
    paths.extend([
        format!("tasks/{sid}"),
        format!("file-history/{sid}"),
        format!("session-env/{sid}"),
        format!("debug/{sid}.txt"),
    ]);

    let todos_dir = safe_path(&root, "todos")?;
    if todos_dir.is_dir() {
        let prefix = format!("{sid}-");
        let mut todo_entries: Vec<String> = fs::read_dir(&todos_dir)?
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                if name.starts_with(&prefix) && name.ends_with(".json") {
                    Some(format!("todos/{name}"))
                } else {
                    None
                }
            })
            .collect();
        todo_entries.sort();
        paths.extend(todo_entries);
    }

    let mut indexes: Vec<Value> = Vec::new();
    for sessions_index in &project_indexes {
        if sessions_index.exists() {
            indexes.push(json!({
                "path": rel_slash(sessions_index, &root)?,
                "kind": "claude-index",
            }));
        }
    }
    let history_jsonl = root.join("history.jsonl");
    if history_jsonl.exists() {
        indexes.push(json!({
            "path": "history.jsonl",
            "kind": "jsonl",
        }));
    }

    let mut files = BTreeMap::new();
    let mut directories = Vec::new();
    let mut file_counter = 0usize;
    for relative in &paths {
        let target = safe_path(&root, relative)?;
        if !target.exists() {
            continue;
        }
        let meta = fs::symlink_metadata(&target)?;
        ensure!(
            !elves_core::is_link_metadata(&meta),
            "会话数据包含链接或重解析点，未删除"
        );
        if meta.is_dir() {
            collect_tree(
                &root,
                &target,
                &mut files,
                &mut directories,
                &mut file_counter,
            )?;
        } else {
            ensure!(meta.is_file(), "会话记录不是普通文件");
            file_counter += 1;
            ensure!(file_counter <= MAX_FILES, "会话文件数量过多");
            files.insert(relative.clone(), file_stamp(&target)?);
        }
    }

    let id_set: HashSet<&str> = [sid].into_iter().collect();
    for idx in &mut indexes {
        let rel = idx["path"].as_str().context("索引路径无效")?;
        let kind = idx["kind"].as_str().context("索引类型无效")?;
        let path = safe_path(&root, rel)?;
        let raw = super::read_bounded_index(&path, MAX_INDEX_BYTES, "会话索引过大，无法安全清理")?;
        filter_index(kind, &raw, &id_set)?;
        idx["stamp"] = file_stamp(&path)?;
    }

    let files_map: Map<String, Value> = files.into_iter().collect();
    Ok(json!({
        "backend": "claude",
        "root": root.to_string_lossy(),
        "ids": [sid],
        "paths": paths,
        "indexes": indexes,
        "databases": [],
        "files": Value::Object(files_map),
        "directories": directories,
        "busyIds": [],
    }))
}

fn ensure_no_holders(root: &Path, ids: &[String]) -> anyhow::Result<()> {
    let sessions_dir = safe_path(root, "sessions")?;
    if !sessions_dir.is_dir() {
        return Ok(());
    }
    let id_set: HashSet<String> = ids.iter().cloned().collect();
    for entry in fs::read_dir(&sessions_dir)?.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(row) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(sid) = row.get("sessionId").and_then(Value::as_str) else {
            continue;
        };
        if !id_set.contains(sid) {
            continue;
        }
        let pid = parse_session_lock_pid(row.get("pid"), &path);
        let Some(pid) = pid else {
            continue;
        };
        if pid <= 1 {
            continue;
        }
        #[cfg(windows)]
        {
            if let Some(created_ft) = crate::claude::local_process_identity_created(pid) {
                if let Some(proc_start) = row.get("procStart").filter(|v| !v.is_null()) {
                    let expected = match proc_start {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    if expected != created_ft.to_string() {
                        continue;
                    }
                }
                bail!("Claude 会话仍被原生进程持有，请先释放占用");
            }
        }
    }
    Ok(())
}

fn validate_plan(root: &Path, plan: &Value) -> anyhow::Result<Vec<String>> {
    ensure!(
        plan["backend"].as_str() == Some("claude"),
        "原生会话所属环境已变化"
    );
    let plan_root = plan["root"].as_str().context("原生会话所属环境已变化")?;
    ensure!(
        elves_core::normalized_fs_path_key(Path::new(plan_root))
            == elves_core::normalized_fs_path_key(root),
        "原生会话所属环境已变化"
    );
    let ids: Vec<String> = serde_json::from_value(plan["ids"].clone())?;
    ensure!(
        !ids.is_empty() && ids.len() <= MAX_IDS,
        "原生会话清理条件未满足"
    );
    for sid in &ids {
        validate_uuid(sid)?;
    }
    Ok(ids)
}

pub(crate) fn verify_in(root: &Path, plan: &Value) -> anyhow::Result<bool> {
    let root = canonical_root(root)?;
    let ids = validate_plan(&root, plan)?;
    ensure!(
        plan.get("discoverOnly") != Some(&Value::Bool(true)),
        "仅发现计划不能用于删除结果核对"
    );
    if let Some(paths) = plan["paths"].as_array() {
        for p in paths {
            let rel = p.as_str().context("删除路径无效")?;
            if safe_path(&root, rel)?.exists() {
                return Ok(false);
            }
        }
    }
    let id_set: HashSet<&str> = ids.iter().map(String::as_str).collect();
    if let Some(indexes) = plan["indexes"].as_array() {
        for idx in indexes {
            let rel = idx["path"].as_str().context("索引路径无效")?;
            let kind = idx["kind"].as_str().context("索引类型无效")?;
            let path = safe_path(&root, rel)?;
            if !path.exists() {
                continue;
            }
            let content =
                super::read_bounded_index(&path, MAX_INDEX_BYTES, "会话索引过大，无法安全清理")?;
            let filtered = filter_index(kind, &content, &id_set)?;
            if kind == "jsonl" {
                if filtered != content {
                    return Ok(false);
                }
            } else {
                let a: Value = serde_json::from_slice(&filtered)?;
                let b: Value = serde_json::from_slice(&content)?;
                if a != b {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}

pub(crate) fn delete_in(root: &Path, plan: &Value) -> Value {
    let mut changed = false;
    let res = (|| -> anyhow::Result<()> {
        let root = canonical_root(root)?;
        let ids = validate_plan(&root, plan)?;
        ensure!(
            plan.get("discoverOnly") != Some(&Value::Bool(true)),
            "删除计划未完整准备，本次未删除"
        );
        let current = prepare_in(&root, &ids[0])?;
        ensure!(current == *plan, "删除前会话数据已变化，本次未删除");
        ensure_no_holders(&root, &ids)?;

        let id_set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut replacements = Vec::new();
        if let Some(indexes) = plan["indexes"].as_array() {
            for idx in indexes {
                let rel = idx["path"].as_str().context("索引路径无效")?;
                let kind = idx["kind"].as_str().context("索引类型无效")?;
                let expected = &idx["stamp"];
                let path = safe_path(&root, rel)?;
                ensure!(
                    &file_stamp(&path)? == expected,
                    "会话索引已变化，本次未删除"
                );
                let filtered = filter_index(
                    kind,
                    &super::read_bounded_index(
                        &path,
                        MAX_INDEX_BYTES,
                        "会话索引过大，无法安全清理",
                    )?,
                    &id_set,
                )?;
                replacements.push((path, filtered, expected.clone()));
            }
        }
        ensure_no_holders(&root, &ids)?;

        changed = true;
        for (path, content, expected) in replacements {
            ensure!(file_stamp(&path)? == expected, "会话索引并发变化，停止清理");
            crate::settings::atomic_write(&path, &content)?;
        }
        if let Some(files) = plan["files"].as_object() {
            for (rel, expected) in files {
                let path = safe_path(&root, rel)?;
                ensure!(
                    path.exists() && &file_stamp(&path)? == expected,
                    "会话文件在清理时发生变化"
                );
                fs::remove_file(&path)?;
            }
        }
        if let Some(dirs) = plan["directories"].as_array() {
            let mut sorted: Vec<&str> = dirs.iter().filter_map(Value::as_str).collect();
            sorted.sort_by_key(|p| std::cmp::Reverse(Path::new(p).components().count()));
            for rel in sorted {
                let dir = safe_path(&root, rel)?;
                if dir.exists() {
                    fs::remove_dir(&dir)?;
                }
            }
        }
        ensure!(verify_in(&root, plan)?, "删除后的原生会话数据核对未通过");
        Ok(())
    })();

    match res {
        Ok(()) => json!({"ok": true, "deleted": true}),
        Err(err) => json!({
            "ok": false,
            "changed": changed,
            "message": format!("{err:#}"),
        }),
    }
}

fn default_root() -> anyhow::Result<PathBuf> {
    crate::claude::local_claude_home_dir()
}

pub(crate) fn prepare(sid: &str) -> Value {
    match default_root().and_then(|root| prepare_in(&root, sid)) {
        Ok(plan) => json!({"ok": true, "plan": plan}),
        Err(err) => json!({"ok": false, "changed": false, "message": format!("{err:#}")}),
    }
}

pub(crate) fn delete(plan: &Value) -> Value {
    match default_root() {
        Ok(root) => delete_in(&root, plan),
        Err(err) => json!({"ok": false, "changed": false, "message": format!("{err:#}")}),
    }
}

pub(crate) fn verify(plan: &Value) -> Value {
    match default_root().and_then(|root| verify_in(&root, plan)) {
        Ok(deleted) => json!({"ok": true, "deleted": deleted}),
        Err(err) => json!({"ok": false, "changed": false, "message": format!("{err:#}")}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_claude_delete_removes_session_subagents_and_index_entries_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "11111111-2222-3333-4444-555555555555";
        let other = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let proj = root.join("projects").join("E--demo");
        fs::create_dir_all(proj.join(sid).join("subagents")).unwrap();
        fs::create_dir_all(root.join("todos")).unwrap();
        fs::create_dir_all(root.join("debug")).unwrap();

        fs::write(proj.join(format!("{sid}.jsonl")), "{\"type\":\"user\"}\n").unwrap();
        fs::write(proj.join(format!("{other}.jsonl")), "{\"type\":\"user\"}\n").unwrap();
        fs::write(
            proj.join(sid).join("subagents").join("agent-a1.jsonl"),
            "{}\n",
        )
        .unwrap();
        fs::write(root.join("todos").join(format!("{sid}-todo.json")), "[]").unwrap();
        fs::write(root.join("debug").join(format!("{sid}.txt")), "dbg").unwrap();
        fs::write(
            proj.join("sessions-index.json"),
            serde_json::to_string(&json!({
                "entries": [
                    {"sessionId": sid, "title": "remove"},
                    {"sessionId": other, "title": "keep"}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            root.join("history.jsonl"),
            format!("{{\"sessionId\":\"{sid}\",\"display\":\"a\"}}\n{{\"sessionId\":\"{other}\",\"display\":\"b\"}}\n"),
        )
        .unwrap();

        let plan = prepare_in(root, sid).unwrap();
        let outcome = delete_in(root, &plan);
        assert_eq!(outcome["ok"], true, "{outcome}");
        assert_eq!(outcome["deleted"], true);
        assert!(verify_in(root, &plan).unwrap());

        assert!(!proj.join(format!("{sid}.jsonl")).exists());
        assert!(!proj.join(sid).exists());
        assert!(!root.join("todos").join(format!("{sid}-todo.json")).exists());
        assert!(!root.join("debug").join(format!("{sid}.txt")).exists());
        // 无关会话和索引项必须原样保留。
        assert!(proj.join(format!("{other}.jsonl")).exists());
        let idx: Value =
            serde_json::from_str(&fs::read_to_string(proj.join("sessions-index.json")).unwrap())
                .unwrap();
        assert_eq!(idx["entries"].as_array().unwrap().len(), 1);
        assert_eq!(idx["entries"][0]["sessionId"], other);
        let hist = fs::read_to_string(root.join("history.jsonl")).unwrap();
        assert!(!hist.contains(sid));
        assert!(hist.contains(other));
    }

    /// 与 `scripts/session-deletion.test.py` 读同一份夹具：本机（Rust）与 WSL（Python）两套实现
    /// 对同一目录必须给出相同的计划（ids、文件、索引）或相同的拒绝原因。
    /// 修改任一实现的计划规则时必须同步另一套并更新夹具；夹具说明见 JSON 的“说明”字段。
    #[test]
    fn prepare_matches_shared_fixture() {
        let spec: Value = serde_json::from_str(include_str!(
            "../../../../scripts/fixtures/session-deletion/claude-prepare-cases.json"
        ))
        .unwrap();
        let ids = spec["ids"].as_object().unwrap();
        let sub = |text: &str| {
            let mut out = text.to_owned();
            for (key, value) in ids {
                out = out.replace(&format!("{{{key}}}"), value.as_str().unwrap());
            }
            out
        };
        let sorted = |mut items: Vec<String>| {
            items.sort();
            items
        };
        for case in spec["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            for item in case["files"].as_array().unwrap() {
                let (relative, content) = match item.as_str() {
                    Some(path) => (path, "x"),
                    None => (
                        item["path"].as_str().unwrap(),
                        item["content"].as_str().unwrap(),
                    ),
                };
                let path = root.join(sub(relative));
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, sub(content)).unwrap();
            }
            let sid = ids[case["target"].as_str().unwrap()].as_str().unwrap();
            let outcome = prepare_in(root, sid);
            let expect = &case["expect"];
            if expect["ok"] == true {
                let plan = outcome.unwrap_or_else(|e| panic!("{name}: {e:#}"));
                let expected_ids: Vec<Value> = expect["ids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|key| ids[key.as_str().unwrap()].clone())
                    .collect();
                assert_eq!(plan["ids"], json!(expected_ids), "{name}");
                let expected = |key: &str| {
                    sorted(
                        expect[key]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|item| sub(item.as_str().unwrap()))
                            .collect(),
                    )
                };
                assert_eq!(
                    sorted(plan["files"].as_object().unwrap().keys().cloned().collect()),
                    expected("files"),
                    "{name}"
                );
                assert_eq!(
                    sorted(
                        plan["indexes"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|index| index["path"].as_str().unwrap().to_owned())
                            .collect()
                    ),
                    expected("indexes"),
                    "{name}"
                );
            } else {
                let failure = outcome.expect_err(name);
                let expected = expect["message"].as_str().unwrap();
                assert!(
                    format!("{failure:#}").contains(expected),
                    "{name}: {failure:#}"
                );
            }
        }
    }

    #[test]
    fn residue_only_claude_session_without_jsonl_can_be_deleted() {
        // 原生 jsonl 已被外部清理、Elves 里仍有记录的会话：清理残留与索引条目，其他会话与项目文件不受影响。
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "11111111-2222-3333-4444-555555555555";
        let other = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let proj = root.join("projects").join("E--demo");
        fs::create_dir_all(proj.join(sid).join("subagents")).unwrap();
        fs::create_dir_all(root.join("tasks").join(sid)).unwrap();
        fs::write(
            proj.join(sid).join("subagents").join("agent-a1.jsonl"),
            "{}\n",
        )
        .unwrap();
        fs::write(root.join("tasks").join(sid).join("t.json"), "{}").unwrap();
        fs::write(proj.join(format!("{other}.jsonl")), "{\"type\":\"user\"}\n").unwrap();
        fs::write(
            proj.join("sessions-index.json"),
            json!({"entries":[{"sessionId":sid},{"sessionId":other,"keep":true}]}).to_string(),
        )
        .unwrap();
        fs::write(
            root.join("history.jsonl"),
            format!("{{\"sessionId\":\"{sid}\"}}\n{{\"sessionId\":\"{other}\"}}\n"),
        )
        .unwrap();

        let plan = prepare_in(root, sid).unwrap();
        let outcome = delete_in(root, &plan);
        assert_eq!(outcome["ok"], true, "{outcome}");
        assert!(verify_in(root, &plan).unwrap());
        assert!(!proj.join(sid).exists());
        assert!(!root.join("tasks").join(sid).exists());
        assert!(proj.join(format!("{other}.jsonl")).exists());
        let index: Value =
            serde_json::from_str(&fs::read_to_string(proj.join("sessions-index.json")).unwrap())
                .unwrap();
        assert_eq!(index["entries"], json!([{"sessionId":other,"keep":true}]));
        let history = fs::read_to_string(root.join("history.jsonl")).unwrap();
        assert!(!history.contains(sid) && history.contains(other));
    }

    #[test]
    fn parse_session_lock_pid_resolves_json_and_filename_stem() {
        let cases = [
            ("json_u64", Some(json!(4242)), "9999.json", Some(4242)),
            ("json_str", Some(json!("12345")), "9999.json", Some(12345)),
            (
                "json_u64_overflow_falls_back_to_stem",
                Some(json!(u64::from(u32::MAX) + 1)),
                "777.json",
                Some(777),
            ),
            (
                "json_invalid_str_falls_back_to_stem",
                Some(json!("not-a-pid")),
                "888.json",
                Some(888),
            ),
            (
                "json_null_falls_back_to_stem",
                Some(Value::Null),
                "555.json",
                Some(555),
            ),
            (
                "missing_field_falls_back_to_stem",
                None,
                "666.json",
                Some(666),
            ),
            (
                "both_invalid_returns_none",
                Some(json!("abc")),
                "non-numeric.json",
                None,
            ),
        ];
        for (name, pid_val, filename, expected) in cases {
            assert_eq!(
                parse_session_lock_pid(pid_val.as_ref(), Path::new(filename)),
                expected,
                "{name}"
            );
        }
    }
}
