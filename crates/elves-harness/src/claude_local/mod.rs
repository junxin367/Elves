//! 本机 Windows Claude 原生文件系统与会话读取器模块。
//!
//! 取代 WSL 下的 `claude_shared.py` 与 `claude_project_trust.py`，在零 Python / POSIX 依赖下
//! 提供与 WSL 链路完全等价的：
//! - 原生 JSONL 历史归一化、父子链回退裁剪、子代理只读投影与图片附件恢复（`history`）；
//! - 原生会话外部进程占用枚举与释放（`holders`）；
//! - 进程内 SDK 历史读取器 `LocalSdkReader`（`reader`）；
//! - 进程内原生会话发现与快通道读取器 `LocalNativeDiscovery`（`discovery`）；
//! - 本机项目目录信任检查与原子更新（`trust`）。

pub(super) mod discovery;
pub(super) mod history;
pub(super) mod holders;
pub(super) mod reader;
pub(super) mod session;
pub(super) mod trust;
pub(super) mod usage_stats;

use std::fmt;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;
use tokio::io::AsyncWriteExt;

/// 与 `claude_shared.py::NativeError` / `RuntimeError` 对应的结构化错误。
/// `code` 为 `Some` 表示带原生错误码（如 `ENOENT` -> HTTP 404）；`None` 表示普通运行时错误（HTTP 503）。
#[derive(Debug, Clone)]
pub(super) struct NativeError {
    pub code: Option<&'static str>,
    pub message: String,
}

impl NativeError {
    pub(super) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code),
            message: message.into(),
        }
    }

    pub(super) fn runtime(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }
}

impl fmt::Display for NativeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for NativeError {}

/// 文件稳定身份：Windows 下取 `GetFileInformationByHandle` 的 `(卷序列号, FileIndexHigh, FileIndexLow)`，
/// 避免仅依赖长度/mtime 漏判同尺寸替换；非 Windows 回退 `(dev, ino)`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct FileIdentity {
    pub volume: u64,
    pub index_high: u64,
    pub index_low: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FileStat {
    pub identity: FileIdentity,
    pub size: u64,
    pub mtime_ns: u128,
}

/// 检查路径本身是否为符号链接或 Windows 危险重解析点（symlink/junction/LX_SYMLINK/AppExecLink 等）。
/// Windows 下采用严格白名单：通过 `CreateFileW(FILE_FLAG_OPEN_REPARSE_POINT)` + `FileAttributeTagInfo`
/// 仅放行透明云盘/压缩重解析点（`IO_REPARSE_TAG_CLOUD*` / `WOF` / `DEDUP`），保留 `\\?\` 长路径支持，
/// 其余重解析点及查询失败均保守拦截，避免安全门禁回退或长路径 OneDrive 用户统计全空。
pub(crate) fn is_reparse_or_symlink(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !elves_core::is_link_metadata(&meta) {
        return false;
    }
    #[cfg(windows)]
    {
        is_windows_disallowed_reparse_point(path)
    }
    #[cfg(not(windows))]
    {
        true
    }
}

#[cfg(windows)]
fn is_windows_disallowed_reparse_point(path: &Path) -> bool {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        FileAttributeTagInfo, GetFileInformationByHandleEx,
    };

    const IO_REPARSE_TAG_DEDUP: u32 = 0x8000_0013;
    const IO_REPARSE_TAG_WOF: u32 = 0x8000_0017;
    // Microsoft 分配给 OneDrive / Cloud Files 的 16 个连续云文件重解析标签（0x9000_001A .. 0x9000_F01A）。
    fn is_safe_transparent_reparse_tag(tag: u32) -> bool {
        (tag & !0x0000_F000) == 0x9000_001A
            || matches!(tag, IO_REPARSE_TAG_WOF | IO_REPARSE_TAG_DEDUP)
    }

    // 经由 std::fs::OpenOptions 打开重解析点本身（dwDesiredAccess = 0，无需读写权限），
    // 自动复用 Rust std 的 maybe_verbatim 处理 >260 字符无 `\\?\` 的 OneDrive 长路径与 UNC 路径，并由 RAII 自动释放句柄。
    let Ok(file) = fs::OpenOptions::new()
        .access_mode(0)
        .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0 | FILE_SHARE_DELETE.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_BACKUP_SEMANTICS.0)
        .open(path)
    else {
        // 无法打开重解析点读取标签时保守拦截，不放宽符号链接安全边界。
        return true;
    };
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    let queried = unsafe {
        GetFileInformationByHandleEx(
            HANDLE(file.as_raw_handle()),
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast::<c_void>(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    if queried.is_err() {
        return true;
    }
    if (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0) == 0 {
        return false;
    }
    !is_safe_transparent_reparse_tag(info.ReparseTag)
}

/// 校验 `path` 规范化后位于 `root` 目录之内（防跨目录与符号链接越界）。
pub(super) fn is_within_root(path: &Path, root: &Path) -> bool {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return false;
    };
    let Ok(canon_path) = fs::canonicalize(path) else {
        return false;
    };
    let root_key = elves_core::normalized_fs_path_key(&canon_root);
    let path_key = elves_core::normalized_fs_path_key(&canon_path);
    if path_key == root_key {
        return true;
    }
    let prefix = if root_key.ends_with('/') {
        root_key
    } else {
        format!("{root_key}/")
    };
    path_key.starts_with(&prefix)
}

/// 判断本机 Claude 会话记录里的 `cwd` 是否合法（绝对路径且非 WSL UNC 路径）。
pub(super) fn is_valid_local_cwd(cwd: &str) -> bool {
    if cwd.is_empty() || cwd.contains('\0') {
        return false;
    }
    let lower = cwd.to_ascii_lowercase();
    if lower.starts_with(r"\\wsl.localhost\") || lower.starts_with(r"\\wsl$\") {
        return false;
    }
    Path::new(cwd).is_absolute()
}

/// 以允许并发读写删除的共享模式打开只读文件（避免与正在写入 JSONL 的 Claude CLI 句柄冲突）。
pub(super) fn open_shared_read(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ (1) | FILE_SHARE_WRITE (2) | FILE_SHARE_DELETE (4) = 7
        opts.share_mode(7);
    }
    opts.open(path)
}

/// 获取文件的稳定身份、大小和纳秒修改时间。
pub(super) fn file_stat(path: &Path) -> std::io::Result<FileStat> {
    let meta = fs::metadata(path)?;
    let size = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let identity = file_identity(path)?;
    Ok(FileStat {
        identity,
        size,
        mtime_ns,
    })
}

#[cfg(windows)]
pub(super) fn file_identity(path: &Path) -> std::io::Result<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    let file = open_shared_read(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let ok = unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info).is_ok() };
    if !ok {
        return Err(std::io::Error::last_os_error());
    }
    Ok(FileIdentity {
        volume: u64::from(info.dwVolumeSerialNumber),
        index_high: u64::from(info.nFileIndexHigh),
        index_low: u64::from(info.nFileIndexLow),
    })
}

#[cfg(not(windows))]
pub(super) fn file_identity(path: &Path) -> std::io::Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(path)?;
    Ok(FileIdentity {
        volume: meta.dev(),
        index_high: 0,
        index_low: meta.ino(),
    })
}

/// 枚举 `<projects>/*/<native_id>.jsonl` 匹配的普通会话日志文件，自动跳过符号链接/重解析点。
pub(super) fn find_session_jsonl(projects: &Path, native_id: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(projects) else {
        return out;
    };
    let target_name = format!("{native_id}.jsonl");
    for entry in entries.flatten() {
        let dir_path = entry.path();
        if is_reparse_or_symlink(&dir_path) || !dir_path.is_dir() {
            continue;
        }
        let candidate = dir_path.join(&target_name);
        if candidate.is_file()
            && !is_reparse_or_symlink(&candidate)
            && is_within_root(&candidate, projects)
        {
            out.push(candidate);
        }
    }
    out.sort();
    out
}

/// 枚举 `<projects>/*/*.jsonl` 下所有以标准 UUID 命名的会话日志文件。
pub(super) fn list_all_project_jsonl(projects: &Path) -> Vec<(PathBuf, String)> {
    let mut out = Vec::new();
    let Ok(project_dirs) = fs::read_dir(projects) else {
        return out;
    };
    for dir_entry in project_dirs.flatten() {
        let dir_path = dir_entry.path();
        if is_reparse_or_symlink(&dir_path) || !dir_path.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&dir_path) else {
            continue;
        };
        for file_entry in files.flatten() {
            let file_path = file_entry.path();
            if is_reparse_or_symlink(&file_path) {
                continue;
            }
            if file_path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(stem) = file_path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let Ok(parsed) = uuid::Uuid::parse_str(stem) else {
                continue;
            };
            if file_path.is_file() && is_within_root(&file_path, projects) {
                out.push((file_path, parsed.to_string()));
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// 解析 `<CLAUDE_CONFIG_DIR>`，默认 `%USERPROFILE%\.claude`。
pub(super) fn default_claude_root() -> PathBuf {
    super::Claude::local_claude_home().unwrap_or_else(|_| PathBuf::from(".claude"))
}

/// 解码常见 HTML 实体（供原生 `<task-notification>`、`<local-command-stdout>`、`preview_text_key` 使用）。
pub(super) fn html_unescape(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&'
            && let Some(rel_end) = bytes[i + 1..].iter().position(|&b| b == b';')
            && rel_end <= 12
        {
            let entity = &input[i + 1..i + 1 + rel_end];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                i += rel_end + 2;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 去除终端 ANSI CSI 控制序列（等价于 `\x1b\[[0-9;?]*[ -/]*[@-~]`）。
pub(super) fn strip_ansi(input: &str) -> String {
    if !input.contains('\x1b') {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            let mut j = i + 2;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || matches!(bytes[j], b';' | b'?'))
            {
                j += 1;
            }
            while j < bytes.len() && (0x20..=0x2f).contains(&bytes[j]) {
                j += 1;
            }
            if j < bytes.len() && (0x40..=0x7e).contains(&bytes[j]) {
                i = j + 1;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 当前进程内可用来标记“属于本程序”的 marker 列表（供 `holders` / `release_holders` 豁免）。
pub(super) fn local_own_markers() -> Vec<String> {
    vec![
        super::sdk::local_host::CLAUDE_HOST_ARG.to_owned(),
        format!("__elves_pid__:{}", std::process::id()),
    ]
}

pub(super) fn is_image_content_part(part: &Value) -> bool {
    part.get("type").and_then(Value::as_str) == Some("image")
}

/// 从 Claude 消息的 `content` 数组提取 `type == "text"` 的文本分片；`skip_empty` 为 `true` 时过滤空串。
pub(super) fn content_text_parts(parts: &[Value], skip_empty: bool) -> Vec<&str> {
    parts
        .iter()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .filter(|text| !skip_empty || !text.is_empty())
        .collect()
}

/// 将 Claude 消息 `content` 数组中 `type == "text"` 的文本分片按指定分隔符 `sep` 拼接。
pub(super) fn join_content_text_parts(parts: &[Value], sep: &str) -> String {
    content_text_parts(parts, false).join(sep)
}

/// 判定 Claude 本机原生命令条目是否处于指定 `expected_name` 的活跃态；
/// `include_stopping` 控制是否将 `"stopping"` 视为活跃态。
pub(super) fn is_active_native_command(
    cmd: &Value,
    expected_name: &str,
    include_stopping: bool,
) -> bool {
    if cmd.get("name").and_then(Value::as_str) != Some(expected_name) {
        return false;
    }
    match cmd.get("state").and_then(Value::as_str) {
        Some("pending" | "running" | "unknown") => true,
        Some("stopping") => include_stopping,
        _ => false,
    }
}

pub(super) fn spawn_duplex_write_pump(
    mut writer: tokio::io::DuplexStream,
    mut out_rx: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
) {
    tokio::spawn(async move {
        while let Some(bytes) = out_rx.recv().await {
            if writer.write_all(&bytes).await.is_err() {
                break;
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn history_rewind_parallel_tools_and_queued_prompt_match_shared_semantics() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "11111111-2222-3333-4444-555555555555";
        let proj = root.join("projects").join("E--repo");
        fs::create_dir_all(&proj).unwrap();
        let log_path = proj.join(format!("{sid}.jsonl"));

        let cwd = dir.path().to_string_lossy().into_owned();
        let rows = [
            json!({
                "type": "user",
                "uuid": "u1",
                "parentUuid": null,
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-03T01:00:00.000Z",
                "message": {"role": "user", "content": "你好"}
            }),
            json!({
                "type": "assistant",
                "uuid": "a1",
                "parentUuid": "u1",
                "sessionId": sid,
                "timestamp": "2026-12-03T01:00:05.000Z",
                "message": {
                    "role": "assistant",
                    "id": "msg_01",
                    "model": "claude-sonnet-4-6",
                    "stop_reason": "tool_use",
                    "content": [
                        {"type": "thinking", "thinking": "plan", "signature": "secret-sig"},
                        {"type": "redacted_thinking", "data": "secret"},
                        {"type": "tool_use", "id": "tu1", "name": "Read", "input": {}},
                        {"type": "tool_use", "id": "tu2", "name": "Grep", "input": {}}
                    ],
                    "usage": {"input_tokens": 100, "output_tokens": 50}
                }
            }),
            // 并行工具结果：两者父节点均为 a1，应同时保留。
            json!({
                "type": "user",
                "uuid": "tr1",
                "parentUuid": "a1",
                "sessionId": sid,
                "timestamp": "2026-12-03T01:00:06.000Z",
                "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu1", "content": "ok1"}]}
            }),
            json!({
                "type": "user",
                "uuid": "tr2",
                "parentUuid": "a1",
                "sessionId": sid,
                "timestamp": "2026-12-03T01:00:07.000Z",
                "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu2", "content": "ok2"}]}
            }),
            // v2.1.332 形态引导消息（hostsOwnTurn=true + 内容块数组）。
            json!({
                "type": "attachment",
                "uuid": "q1",
                "parentUuid": "tr2",
                "sessionId": sid,
                "timestamp": "2026-12-03T01:00:08.000Z",
                "attachment": {
                    "type": "queued_command",
                    "commandMode": "prompt",
                    "hostsOwnTurn": true,
                    "source_uuid": "src-q1",
                    "prompt": [{"type": "text", "text": "继续补充"}]
                }
            }),
            json!({
                "type": "assistant",
                "uuid": "a2",
                "parentUuid": "q1",
                "sessionId": sid,
                "timestamp": "2026-12-03T01:00:09.000Z",
                "message": {
                    "role": "assistant",
                    "id": "msg_02",
                    "model": "claude-sonnet-4-6",
                    "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "已完成"}],
                    "usage": {"input_tokens": 120, "output_tokens": 40}
                }
            }),
        ];
        let body: String = rows
            .iter()
            .map(|r| format!("{}\n", serde_json::to_string(r).unwrap()))
            .collect();
        fs::write(&log_path, &body).unwrap();

        let mut disc = discovery::LocalNativeDiscovery::new("", Some(root.to_path_buf()));
        let discovered = disc.scan(true);
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0]["nativeId"], sid);
        assert_eq!(discovered[0]["title"], "你好");
        assert_eq!(discovered[0]["cwd"], cwd);

        let snap = disc
            .control(&json!({"subtype": "read_history", "native_id": sid}))
            .unwrap();
        let msgs = snap["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 6);
        // thinking 必须剔除 signature，redacted_thinking 必须被过滤。
        let a1_content = msgs[1]["message"]["content"].as_array().unwrap();
        assert_eq!(a1_content[0]["type"], "thinking");
        assert!(a1_content[0].get("signature").is_none());
        assert!(!a1_content.iter().any(|p| p["type"] == "redacted_thinking"));
        // 并行工具结果 tr1 与 tr2 均在当前链中保留。
        assert!(msgs.iter().any(|m| m["uuid"] == "tr1"));
        assert!(msgs.iter().any(|m| m["uuid"] == "tr2"));
        // queued_command 转为 user 消息且保留 source_uuid。
        let q_msg = msgs.iter().find(|m| m["uuid"] == "q1").unwrap();
        assert_eq!(q_msg["type"], "user");
        assert_eq!(q_msg["attachment"]["source_uuid"], "src-q1");

        // 追加 rewind 标记（切到 q1 之前）：q1 与 a2 退出主链，a2 用量进入 retired_usage。
        let rewind_line = format!(
            "{}\n",
            serde_json::to_string(&json!({
                "type": "last-prompt",
                "explicit": true,
                "rewound": true,
                "cutUuid": "q1"
            }))
            .unwrap()
        );
        let mut f = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
        use std::io::Write as _;
        f.write_all(rewind_line.as_bytes()).unwrap();
        drop(f);

        let snap2 = disc
            .control(&json!({"subtype": "read_history", "native_id": sid}))
            .unwrap();
        let msgs2 = snap2["messages"].as_array().unwrap();
        assert!(!msgs2.iter().any(|m| m["uuid"] == "q1"));
        assert!(!msgs2.iter().any(|m| m["uuid"] == "a2"));
        let retired = snap2["retired_usage"].as_array().unwrap();
        assert_eq!(retired.len(), 1);
        assert_eq!(retired[0]["uuid"], "a2");
    }

    #[test]
    fn local_project_trust_reads_mixed_slashes_and_writes_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("MyRepo");
        let sub = project.join("nested");
        fs::create_dir_all(&sub).unwrap();
        let config = dir.path().join(".claude.json");

        // 历史反斜杠键必须能被识别为已信任。
        let backslash_key =
            elves_core::strip_verbatim_prefix(&fs::canonicalize(&project).unwrap(), false)
                .to_string_lossy()
                .into_owned();
        fs::write(
            &config,
            serde_json::to_string_pretty(&json!({
                "oauthAccount": {"emailAddress": "keep@example.com"},
                "projects": {
                    backslash_key: {"hasTrustDialogAccepted": true}
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let inspected =
            trust::inspect_in(&project.to_string_lossy(), false, Some(&config)).unwrap();
        assert_eq!(inspected["ok"], true);
        assert_eq!(inspected["trusted"], true);

        // 对未信任的新目录执行 confirm，写入后保留既有字段且再次 inspect 为 true。
        let project2 = dir.path().join("AnotherRepo");
        fs::create_dir_all(&project2).unwrap();
        let before = trust::inspect_in(&project2.to_string_lossy(), false, Some(&config)).unwrap();
        assert_eq!(before["trusted"], false);
        let expected = before["trustPath"].as_str().unwrap().to_owned();
        let confirmed =
            trust::confirm_in(&project2.to_string_lossy(), &expected, false, Some(&config))
                .unwrap();
        assert_eq!(confirmed["trusted"], true);

        let saved: Value = serde_json::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
        assert_eq!(saved["oauthAccount"]["emailAddress"], "keep@example.com");
        assert_eq!(saved["projects"][&expected]["hasTrustDialogAccepted"], true);
    }

    #[test]
    fn local_usage_ledger_scans_incrementally_and_prices_claude_models() {
        let dir = tempfile::tempdir().unwrap();
        let projects = dir.path().join("projects");
        let proj = projects.join("E--demo");
        fs::create_dir_all(&proj).unwrap();
        let log_path = proj.join("11111111-2222-3333-4444-555555555555.jsonl");
        let cache = dir.path().join("ledger.sqlite");

        let now = 1_760_000_000_000u64;
        let reset = now + 3_600_000;
        let row1 = json!({
            "type": "assistant",
            "uuid": "u-a1",
            "timestamp": now - 60_000,
            "message": {
                "id": "msg_100",
                "model": "claude-opus-4-6",
                "usage": {
                    "input_tokens": 1000,
                    "output_tokens": 500,
                    "cache_read_input_tokens": 200,
                    "cache_creation_input_tokens": 0
                }
            }
        });
        fs::write(&log_path, format!("{row1}\n")).unwrap();

        let windows = json!([{"key": "fiveHour", "durationMs": 18_000_000u64, "resetsAt": reset}]);
        let prices = json!({
            "anthropic/claude-opus-4.6": {
                "input_cost_per_token": 0.000015,
                "output_cost_per_token": 0.000075,
                "cache_read_input_token_cost": 0.0000015,
                "cache_creation_input_token_cost": 0.00001875
            }
        });

        let out1 = usage_stats::collect_in(now, &windows, &prices, &projects, &cache).unwrap();
        assert_eq!(out1["fiveHour"]["source"], "claude-local-journal");
        assert_eq!(out1["fiveHour"]["usedTokens"], 1700);
        let cost1 = out1["fiveHour"]["usedCostUsd"].as_f64().unwrap();
        assert!((cost1 - (1000.0 * 0.000015 + 500.0 * 0.000075 + 200.0 * 0.0000015)).abs() < 1e-9);

        // 追加同一消息的完整流式计数（output_tokens 增至 800）后应增量去重更新。
        let row2 = json!({
            "type": "assistant",
            "uuid": "u-a1-final",
            "timestamp": now - 55_000,
            "message": {
                "id": "msg_100",
                "model": "claude-opus-4-6",
                "usage": {
                    "input_tokens": 1000,
                    "output_tokens": 800,
                    "cache_read_input_tokens": 200,
                    "cache_creation_input_tokens": 0
                }
            }
        });
        let mut f = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
        use std::io::Write as _;
        f.write_all(format!("{row2}\n").as_bytes()).unwrap();
        drop(f);

        let out2 =
            usage_stats::collect_in(now + 1000, &windows, &prices, &projects, &cache).unwrap();
        assert_eq!(out2["fiveHour"]["usedTokens"], 2000);
    }

    #[test]
    fn missing_native_history_returns_runtime_error_without_enoent_code() {
        let dir = tempfile::tempdir().unwrap();
        let missing_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let mut disc = discovery::LocalNativeDiscovery::new("", Some(dir.path().to_path_buf()));
        let err = disc
            .control(&json!({"subtype": "read_history", "native_id": missing_id}))
            .unwrap_err();
        assert_eq!(err.code, None);
        assert_eq!(err.message, "本机 Claude 内没有该原生会话的有效历史");
    }

    #[test]
    fn sdk_edit_lock_release_respects_emit_snapshot_flag() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "22222222-3333-4444-5555-666666666666";
        let proj = root.join("projects").join("E--repo");
        fs::create_dir_all(&proj).unwrap();
        let log_path = proj.join(format!("{sid}.jsonl"));
        let cwd = dir.path().to_string_lossy().into_owned();
        let row = json!({
            "type": "user",
            "uuid": "u1",
            "parentUuid": null,
            "sessionId": sid,
            "cwd": cwd,
            "timestamp": "2026-12-03T01:00:00.000Z",
            "message": {"role": "user", "content": "首条消息"}
        });
        fs::write(&log_path, format!("{row}\n")).unwrap();

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut reader =
            reader::LocalSdkReader::new("unused", sid, Some(root.to_path_buf()), Some(tx));
        reader
            .control(&json!({
                "subtype": "initialize",
                "model": "claude-sonnet-4-6",
                "effort": ""
            }))
            .unwrap();
        reader.poll(true, true);
        // 清空初始快照。
        while rx.try_recv().is_ok() {}

        // emit_snapshot: false 时不得推送冗余 shared_snapshot。
        reader
            .control(&json!({
                "subtype": "sdk_edit_lock_release",
                "rewound": true,
                "emit_snapshot": false
            }))
            .unwrap();
        assert!(
            rx.try_recv().is_err(),
            "emit_snapshot=false 不应触发 shared_snapshot 推送"
        );

        // 省略 emit_snapshot（默认 true）时应立即推送 shared_snapshot。
        reader
            .control(&json!({
                "subtype": "sdk_edit_lock_release",
                "rewound": true
            }))
            .unwrap();
        let raw = rx
            .try_recv()
            .expect("emit_snapshot 默认 true 应推送 shared_snapshot");
        let frame: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(frame["type"], "shared_snapshot");
    }

    #[test]
    fn native_slash_commands_with_quotes_reconcile_pending_and_preserve_multiline_model_command() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "33333333-4444-5555-6666-777777777777";
        let proj = root.join("projects").join("E--repo");
        fs::create_dir_all(&proj).unwrap();
        let log_path = proj.join(format!("{sid}.jsonl"));
        let cwd = dir.path().to_string_lossy().into_owned();

        let compact_text = "/compact\n\n> [AI] 请保留这段上下文";
        let status_text = "/status\n\n> [AI] 当前会话状态引用";
        let model_multiline_text = "/model sonnet\n\n> [AI] 带多行引用的模型命令";
        let model_normal_text = "/model sonnet";

        let rows = [
            json!({
                "type": "user",
                "uuid": "u-init",
                "parentUuid": null,
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T01:00:00.000Z",
                "entrypoint": "sdk-cli",
                "promptSource": "sdk",
                "message": {"role": "user", "content": "开始会话"}
            }),
            json!({
                "type": "user",
                "uuid": "cmd-compact",
                "parentUuid": "u-init",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T01:01:00.000Z",
                "entrypoint": "sdk-cli",
                "message": {
                    "role": "user",
                    "content": "<command-name>/compact</command-name><command-message>compact</command-message><command-args>> [AI] 请保留这段上下文</command-args>"
                }
            }),
            json!({
                "type": "user",
                "uuid": "cmd-status",
                "parentUuid": "cmd-compact",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T01:02:00.000Z",
                "entrypoint": "sdk-cli",
                "message": {
                    "role": "user",
                    "content": "<command-name>/status</command-name><command-message>status</command-message><command-args>> [AI] 当前会话状态引用</command-args>"
                }
            }),
            json!({
                "type": "user",
                "uuid": "cmd-model-multiline",
                "parentUuid": "cmd-status",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T01:03:00.000Z",
                "entrypoint": "sdk-cli",
                "message": {
                    "role": "user",
                    "content": "<command-name>/model</command-name><command-message>model</command-message><command-args>sonnet\n\n> [AI] 带多行引用的模型命令</command-args>"
                }
            }),
            json!({
                "type": "user",
                "uuid": "cmd-model-normal",
                "parentUuid": "cmd-model-multiline",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T01:04:00.000Z",
                "entrypoint": "sdk-cli",
                "message": {
                    "role": "user",
                    "content": "<command-name>/model</command-name><command-message>model</command-message><command-args>sonnet</command-args>"
                }
            }),
        ];
        let body: String = rows
            .iter()
            .map(|r| format!("{}\n", serde_json::to_string(r).unwrap()))
            .collect();
        fs::write(&log_path, &body).unwrap();

        let mut sess = session::NativeSession::with_root("unused", sid, root.to_path_buf());
        sess.pending = vec![
            json!({"clientUserMessageId": "cid-compact", "_nativeText": compact_text, "_afterOffset": 0}),
            json!({"clientUserMessageId": "cid-status", "_nativeText": status_text, "_afterOffset": 0}),
            json!({"clientUserMessageId": "cid-model-multi", "_nativeText": model_multiline_text, "_afterOffset": 0}),
            json!({"clientUserMessageId": "cid-model-norm", "_nativeText": model_normal_text, "_afterOffset": 0}),
        ];
        sess.read_messages();

        // 所有内置斜杠命令待确认意图均应被核销，不得残留 pending。
        assert!(
            sess.pending.is_empty(),
            "内置斜杠命令落盘后 pending 应清空，剩余: {:?}",
            sess.pending
        );
        assert_eq!(
            sess.clients.get("cmd-compact").map(String::as_str),
            Some("cid-compact")
        );
        assert_eq!(
            sess.clients.get("cmd-status").map(String::as_str),
            Some("cid-status")
        );
        assert_eq!(
            sess.clients.get("cmd-model-multiline").map(String::as_str),
            Some("cid-model-multi")
        );
        assert_eq!(
            sess.clients.get("cmd-model-normal").map(String::as_str),
            Some("cid-model-norm")
        );

        // `/model` + 多行引用不得满足 nativeSettingCommand，应落入 nativeLocalCommand 正常展示而非静默丢弃。
        let model_multi = sess
            .messages
            .iter()
            .find(|m| m["uuid"] == "cmd-model-multiline")
            .expect("带多行引用的 /model 行应保留在历史中");
        assert!(model_multi.get("nativeSettingCommand").is_none());
        assert_eq!(model_multi["nativeLocalCommand"]["name"], "/model");
        assert_eq!(model_multi["nativeLocalCommand"]["via"], "sdk");

        // 正常单行 `/model sonnet` 仍归类为 nativeSettingCommand，不产生重复 nativeLocalCommand。
        let model_norm = sess
            .messages
            .iter()
            .find(|m| m["uuid"] == "cmd-model-normal")
            .expect("普通 /model 行应保留在历史中");
        assert!(model_norm.get("nativeLocalCommand").is_none());
        assert_eq!(model_norm["nativeSettingCommand"]["name"], "model");
        assert_eq!(model_norm["nativeSettingCommand"]["value"], "sonnet");
    }

    #[test]
    fn normalized_skill_with_quote_persists_across_repeated_reads_and_matches_quote_store() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "44444444-5555-6666-7777-888888888888";
        let proj = root.join("projects").join("E--repo");
        fs::create_dir_all(&proj).unwrap();
        let log_path = proj.join(format!("{sid}.jsonl"));
        let cwd = dir.path().to_string_lossy().into_owned();

        let db = crate::storage::Database::open(&dir.path().join("db")).unwrap();
        let quote_store = crate::quote_refs::QuoteStore::new(db);
        let quote_input = crate::quote_refs::QuotedReferenceInput {
            id: "q-1".into(),
            kind: "message".into(),
            role: Some("assistant".into()),
            label: Some("AI".into()),
            source_message_id: Some("m-1".into()),
            source_thread_id: None,
            source_project_id: None,
            path: None,
            line_start: None,
            line_end: None,
            language: None,
            section: None,
            repository: None,
            location: None,
            file_kind: None,
            placement: None,
            prompt_range: None,
            text: "线上告警详情 alpha".into(),
        };
        let assembled = crate::quote_refs::assemble_message(
            "/fai-ops",
            vec![quote_input],
            Some("cid-fai".into()),
        )
        .unwrap();
        quote_store.register("thread-claude-skill", assembled.entry.clone());

        let raw_literal_xml = "<command-message>other</command-message><command-name>/other</command-name><command-args>raw</command-args>";
        let rows = [
            json!({
                "type": "user",
                "uuid": "u-skill",
                "parentUuid": null,
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T02:00:00.000Z",
                "entrypoint": "sdk-cli",
                "promptId": "p-skill",
                "message": {
                    "role": "user",
                    "content": "<command-message>fai-ops</command-message><command-name>/fai-ops</command-name><command-args>> [AI] 线上告警详情 alpha</command-args>"
                }
            }),
            // 用户明确发送字面 XML 引用时，normalize_skill_records 须移除 nativeSkillCommand 且同步回写 all_messages。
            json!({
                "type": "user",
                "uuid": "u-raw-xml",
                "parentUuid": "u-skill",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T02:01:00.000Z",
                "entrypoint": "sdk-cli",
                "promptId": "p-raw",
                "message": {
                    "role": "user",
                    "content": raw_literal_xml
                }
            }),
        ];
        let body: String = rows
            .iter()
            .map(|r| format!("{}\n", serde_json::to_string(r).unwrap()))
            .collect();
        fs::write(&log_path, &body).unwrap();

        let mut sess = session::NativeSession::with_root("unused", sid, root.to_path_buf());
        sess.pending = vec![
            json!({
                "clientUserMessageId": "cid-fai",
                "_nativeText": assembled.assembled_prompt,
                "_afterOffset": 0
            }),
            json!({
                "clientUserMessageId": "cid-raw",
                "_nativeText": raw_literal_xml,
                "_afterOffset": 0
            }),
        ];

        // 第一次读取：归一化 skill、核销 pending，并同步 last_clients_count 与 all_messages。
        sess.read_messages();
        assert!(sess.pending.is_empty());
        assert_eq!(
            sess.clients.get("u-skill").map(String::as_str),
            Some("cid-fai")
        );
        assert_eq!(
            sess.clients.get("u-raw-xml").map(String::as_str),
            Some("cid-raw")
        );
        assert_eq!(
            sess.last_clients_count,
            sess.clients.len(),
            "last_clients_count 必须在 pending 核销写入 clients 后更新"
        );

        let check_normalized = |msgs: &[Value], label: &str| {
            let skill_row = msgs
                .iter()
                .find(|m| m["uuid"] == "u-skill")
                .expect("u-skill 应存在");
            assert_eq!(
                skill_row["message"]["content"], "/fai-ops > [AI] 线上告警详情 alpha",
                "{label}: 不得退回原始 <command-message> XML"
            );
            assert_eq!(skill_row["nativeSkillCommand"]["accepted"], true);
            let raw_row = msgs
                .iter()
                .find(|m| m["uuid"] == "u-raw-xml")
                .expect("u-raw-xml 应存在");
            assert_eq!(raw_row["message"]["content"], raw_literal_xml);
            assert!(
                raw_row.get("nativeSkillCommand").is_none(),
                "{label}: 字面 XML 行移除 nativeSkillCommand 后不得在重选时复活"
            );
        };
        check_normalized(&sess.messages, "第一次读取 messages");
        check_normalized(&sess.all_messages, "第一次读取 all_messages");

        // 模拟 250ms 后在 offset_changed == false 条件下再次触发 read_messages()（挂入一个未落盘新意图强迫重跑 history.select）。
        sess.pending.push(json!({
            "clientUserMessageId": "cid-next-unwritten",
            "_nativeText": "下一条尚未落盘的消息",
            "_afterOffset": sess.log_offset
        }));
        sess.read_messages();
        check_normalized(&sess.messages, "第二次轮询（offset_changed=false）messages");

        // 确认第二次读取后的正文仍可精准命中 QuoteStore::attach_item。
        let normalized_text = sess
            .messages
            .iter()
            .find(|m| m["uuid"] == "u-skill")
            .unwrap()["message"]["content"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut item = json!({
            "type": "userMessage",
            "id": "u-skill",
            "clientUserMessageId": "cid-fai",
            "content": [{"type": "text", "text": normalized_text}]
        });
        quote_store.attach_item(Some("thread-claude-skill"), &mut item);
        assert_eq!(item["quotePromptText"], "/fai-ops");
        assert_eq!(item["quotedReferences"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn command_args_containing_literal_closing_tag_parse_and_reconcile_pending() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "55555555-6666-7777-8888-999999999999";
        let proj = root.join("projects").join("E--repo");
        fs::create_dir_all(&proj).unwrap();
        let log_path = proj.join(format!("{sid}.jsonl"));
        let cwd = dir.path().to_string_lossy().into_owned();

        let quote_with_closing = "> [AI] 引用正文中包含 </command-args> 字面闭合标签";
        let skill_text = format!("/fai-ops\n\n{quote_with_closing}");
        let compact_text = format!("/compact\n\n{quote_with_closing}");
        let status_text = format!("/status\n\n{quote_with_closing}");

        let rows = [
            json!({
                "type": "user",
                "uuid": "u-skill-close",
                "parentUuid": null,
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T03:00:00.000Z",
                "entrypoint": "sdk-cli",
                "promptId": "p-close",
                "message": {
                    "role": "user",
                    "content": format!("<command-message>fai-ops</command-message><command-name>/fai-ops</command-name><command-args>{quote_with_closing}</command-args>")
                }
            }),
            json!({
                "type": "user",
                "uuid": "u-compact-close",
                "parentUuid": "u-skill-close",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T03:01:00.000Z",
                "entrypoint": "sdk-cli",
                "message": {
                    "role": "user",
                    "content": format!("<command-name>/compact</command-name><command-message>compact</command-message><command-args>{quote_with_closing}</command-args>")
                }
            }),
            json!({
                "type": "user",
                "uuid": "u-status-close",
                "parentUuid": "u-compact-close",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T03:02:00.000Z",
                "entrypoint": "sdk-cli",
                "message": {
                    "role": "user",
                    "content": format!("<command-name>/status</command-name><command-message>status</command-message><command-args>{quote_with_closing}</command-args>")
                }
            }),
        ];
        let body: String = rows
            .iter()
            .map(|r| format!("{}\n", serde_json::to_string(r).unwrap()))
            .collect();
        fs::write(&log_path, &body).unwrap();

        let mut sess = session::NativeSession::with_root("unused", sid, root.to_path_buf());
        sess.pending = vec![
            json!({"clientUserMessageId": "cid-skill-c", "_nativeText": skill_text, "_afterOffset": 0}),
            json!({"clientUserMessageId": "cid-compact-c", "_nativeText": compact_text, "_afterOffset": 0}),
            json!({"clientUserMessageId": "cid-status-c", "_nativeText": status_text, "_afterOffset": 0}),
        ];
        sess.read_messages();

        assert!(
            sess.pending.is_empty(),
            "含字面 </command-args> 的斜杠命令均应核销 pending，剩余: {:?}",
            sess.pending
        );
        assert_eq!(
            sess.clients.get("u-skill-close").map(String::as_str),
            Some("cid-skill-c")
        );
        assert_eq!(
            sess.clients.get("u-compact-close").map(String::as_str),
            Some("cid-compact-c")
        );
        assert_eq!(
            sess.clients.get("u-status-close").map(String::as_str),
            Some("cid-status-c")
        );

        let skill_row = sess
            .messages
            .iter()
            .find(|m| m["uuid"] == "u-skill-close")
            .unwrap();
        assert_eq!(skill_row["nativeSkillCommand"]["accepted"], true);
        assert_eq!(
            skill_row["message"]["content"],
            format!("/fai-ops {quote_with_closing}")
        );

        let compact_row = sess
            .messages
            .iter()
            .find(|m| m["uuid"] == "u-compact-close")
            .unwrap();
        assert_eq!(compact_row["nativeControlCommand"]["name"], "compact");
        assert_eq!(
            compact_row["nativeControlCommand"]["value"],
            quote_with_closing
        );

        let status_row = sess
            .messages
            .iter()
            .find(|m| m["uuid"] == "u-status-close")
            .unwrap();
        assert_eq!(status_row["nativeLocalCommand"]["name"], "/status");
        assert_eq!(status_row["nativeLocalCommand"]["args"], quote_with_closing);
    }

    #[test]
    fn system_local_command_with_long_quote_reconciles_pending_after_slim() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
        let proj = root.join("projects").join("E--repo");
        fs::create_dir_all(&proj).unwrap();
        let log_path = proj.join(format!("{sid}.jsonl"));
        let cwd = dir.path().to_string_lossy().into_owned();

        let long_body = format!("> [AI] {} 尾部标记END", "长引用正文片段".repeat(80));
        assert!(long_body.chars().count() > 400);
        let pending_text = format!("/status\n\n{long_body}");

        let rows = [
            json!({
                "type": "user",
                "uuid": "u-init-sys",
                "parentUuid": null,
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T04:00:00.000Z",
                "entrypoint": "sdk-cli",
                "promptSource": "sdk",
                "message": {"role": "user", "content": "初始化"}
            }),
            json!({
                "type": "system",
                "subtype": "local_command",
                "uuid": "sys-cmd-long",
                "parentUuid": "u-init-sys",
                "sessionId": sid,
                "cwd": cwd,
                "timestamp": "2026-12-08T04:01:00.000Z",
                "content": format!("<command-name>/status</command-name><command-message>status</command-message><command-args>{long_body}</command-args>")
            }),
        ];
        let body: String = rows
            .iter()
            .map(|r| format!("{}\n", serde_json::to_string(r).unwrap()))
            .collect();
        fs::write(&log_path, &body).unwrap();

        let mut sess = session::NativeSession::with_root("unused", sid, root.to_path_buf());
        sess.pending = vec![json!({
            "clientUserMessageId": "cid-sys-long",
            "_nativeText": pending_text,
            "_afterOffset": 0
        })];
        sess.read_messages();

        assert!(
            sess.pending.is_empty(),
            "新格式 system/local_command 含超长引用应通过 command_input_keys 核销 pending，剩余: {:?}",
            sess.pending
        );
        assert_eq!(
            sess.clients.get("sys-cmd-long").map(String::as_str),
            Some("cid-sys-long")
        );
        assert!(sess.command_input_keys.contains_key("sys-cmd-long"));

        let sys_row = sess
            .messages
            .iter()
            .find(|m| m["uuid"] == "sys-cmd-long")
            .expect("system/local_command 行应保留在历史中");
        assert!(
            sys_row.get("content").is_none(),
            "slim 后不得将顶层 content 泄漏到前端下发对象"
        );
        assert_eq!(sys_row["nativeLocalCommand"]["name"], "/status");
        assert_eq!(
            sys_row["nativeLocalCommand"]["args"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            400
        );
    }

    #[test]
    fn transition_compact_command_states_transitions_matching_states_only() {
        let pu: &[&str] = &["pending", "unknown"];
        for (name, from, to, init, want) in [
            ("compact", &["running"][..], "unknown", "running", "unknown"),
            ("compact", pu, "running", "pending", "running"),
            ("compact", pu, "running", "unknown", "running"),
            ("compact", &["running"], "stopping", "running", "stopping"),
            ("compact", &["running"], "stopping", "pending", "pending"),
            ("model", &["running"], "unknown", "running", "running"),
        ] {
            let mut cmds = vec![json!({"name": name, "state": init})];
            reader::transition_compact_command_states(&mut cmds, from, to);
            assert_eq!(cmds[0]["state"], want);
        }
    }

    #[test]
    fn content_text_parts_and_join_preserve_separator_and_empty_filtering() {
        let parts = vec![
            json!({"type": "text", "text": "alpha"}),
            json!({"type": "image", "source": {}}),
            json!({"type": "text", "text": ""}),
            json!({"type": "text", "text": "  "}),
            json!({"type": "text", "text": 42}),
            json!({"type": "text"}),
            json!({"text": "no-type"}),
            json!({"type": "text", "text": "beta"}),
        ];
        for (skip_empty, want) in [
            (false, vec!["alpha", "", "  ", "beta"]),
            (true, vec!["alpha", "  ", "beta"]),
        ] {
            assert_eq!(content_text_parts(&parts, skip_empty), want);
        }
        for (sep, want) in [("\n", "alpha\n\n  \nbeta"), (" ", "alpha     beta")] {
            assert_eq!(join_content_text_parts(&parts, sep), want);
        }
    }

    #[test]
    fn is_active_native_command_respects_name_and_stopping_flag() {
        for (cmd, expected_name, include_stopping, want) in [
            (
                json!({"name": "compact", "state": "pending"}),
                "compact",
                true,
                true,
            ),
            (
                json!({"name": "compact", "state": "running"}),
                "compact",
                false,
                true,
            ),
            (
                json!({"name": "compact", "state": "unknown"}),
                "compact",
                false,
                true,
            ),
            (
                json!({"name": "compact", "state": "stopping"}),
                "compact",
                true,
                true,
            ),
            (
                json!({"name": "compact", "state": "stopping"}),
                "compact",
                false,
                false,
            ),
            (
                json!({"name": "compact", "state": "completed"}),
                "compact",
                true,
                false,
            ),
            (
                json!({"name": "goal", "state": "pending"}),
                "goal",
                true,
                true,
            ),
            (
                json!({"name": "goal", "state": "pending"}),
                "compact",
                true,
                false,
            ),
            (json!({"state": "pending"}), "compact", true, false),
        ] {
            assert_eq!(
                is_active_native_command(&cmd, expected_name, include_stopping),
                want
            );
        }
    }

    #[test]
    fn complete_matching_native_commands_respects_states_bounds_and_predicate() {
        let dir = tempfile::tempdir().unwrap();
        let cases: &[(&str, &[&str], Value, bool, &str, Option<&str>)] = &[
            (
                "goal",
                &["pending", "unknown"],
                json!({"name": "goal", "state": "pending", "issuedAt": 100, "baseline": "old", "argument": "keep"}),
                true,
                "completed",
                Some("row-1"),
            ),
            (
                "goal",
                &["pending", "unknown"],
                json!({"name": "goal", "state": "pending", "issuedAt": 100, "baseline": "old", "argument": "drop"}),
                false,
                "pending",
                None,
            ),
            (
                "goal",
                &["pending", "unknown"],
                json!({"name": "goal", "state": "running", "issuedAt": 100, "baseline": "old"}),
                true,
                "running",
                None,
            ),
            (
                "compact",
                &["pending", "running", "stopping", "unknown"],
                json!({"name": "compact", "state": "stopping", "issuedAt": 100, "baseline": "old"}),
                true,
                "completed",
                Some("row-1"),
            ),
            (
                "compact",
                &["pending", "running", "stopping", "unknown"],
                json!({"name": "compact", "state": "running", "issuedAt": 101, "baseline": "old"}),
                true,
                "running",
                None,
            ),
            (
                "compact",
                &["pending", "running", "stopping", "unknown"],
                json!({"name": "compact", "state": "running", "issuedAt": 100, "baseline": "row-1"}),
                true,
                "running",
                None,
            ),
        ];
        for (name, allowed, cmd, pred_allow, want_state, want_native_id) in cases {
            let mut sess =
                session::NativeSession::with_root("unused", "sid", dir.path().to_path_buf());
            sess.native_commands = vec![cmd.clone(), json!("non-object")];
            sess.complete_matching_native_commands(name, allowed, "row-1", 100, |_| *pred_allow);
            assert_eq!(sess.native_commands[0]["state"], *want_state);
            assert_eq!(
                sess.native_commands[0]
                    .get("nativeId")
                    .and_then(Value::as_str),
                *want_native_id
            );
            assert_eq!(sess.native_commands[1], json!("non-object"));
        }
    }

    #[test]
    fn parse_native_xml_command_cases() {
        let sdk_row = |content: &str| {
            json!({
                "type": "user",
                "entrypoint": "sdk-cli",
                "message": {"content": content}
            })
        };
        let invalid_source_row = json!({
            "type": "user",
            "entrypoint": "web",
            "message": {"content": "<command-name>/model</command-name><command-message>model</command-message><command-args>sonnet</command-args>"}
        });
        let cases: &[(&str, Value, &[&str], bool, Option<Value>)] = &[
            (
                "strict_setting_valid",
                sdk_row(
                    "<command-name>/model</command-name><command-message>model</command-message><command-args> sonnet </command-args>",
                ),
                &["model", "effort"],
                true,
                Some(json!({"name": "model", "value": "sonnet"})),
            ),
            (
                "strict_setting_rejects_multiline",
                sdk_row(
                    "<command-name>/effort</command-name><command-message>effort</command-message><command-args>high\nextra</command-args>",
                ),
                &["model", "effort"],
                true,
                None,
            ),
            (
                "strict_setting_rejects_angle_bracket",
                sdk_row(
                    "<command-name>/model</command-name><command-message>model</command-message><command-args>a<b</command-args>",
                ),
                &["model", "effort"],
                true,
                None,
            ),
            (
                "strict_setting_rejects_trailing_text",
                sdk_row(
                    "<command-name>/model</command-name><command-message>model</command-message><command-args>sonnet</command-args>tail",
                ),
                &["model", "effort"],
                true,
                None,
            ),
            (
                "control_allows_multiline_and_nested_closing_tag",
                sdk_row(
                    "<command-name>/goal</command-name><command-message>goal</command-message><command-args>line1\n<tag>x</command-args></command-args>",
                ),
                &["goal", "compact"],
                false,
                Some(json!({"name": "goal", "value": "line1\n<tag>x</command-args>"})),
            ),
            (
                "disallowed_command_name",
                sdk_row(
                    "<command-name>/goal</command-name><command-message>goal</command-message><command-args>x</command-args>",
                ),
                &["model", "effort"],
                true,
                None,
            ),
            (
                "mismatched_command_message",
                sdk_row(
                    "<command-name>/compact</command-name><command-message>goal</command-message><command-args></command-args>",
                ),
                &["goal", "compact"],
                false,
                None,
            ),
            (
                "invalid_source_rejected",
                invalid_source_row,
                &["model", "effort"],
                true,
                None,
            ),
        ];
        for (name, row, allowed, strict, want) in cases {
            assert_eq!(
                history::parse_native_xml_command(row, allowed, *strict),
                *want,
                "{name}"
            );
        }
    }
}
