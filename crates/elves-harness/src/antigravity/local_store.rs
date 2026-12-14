//! Antigravity 本地配置与本地会话历史读取工具（本机 Windows 与 WSL 共用）。
//!
//! 边界说明（见 AGENTS.md）：
//! - 调用官方运行时与上游在线能力必须经 `agy acp`；
//! - 本地用户配置文件（`~/.gemini/GEMINI.md`、`~/.gemini/config/mcp_config.json`、
//!   `~/.gemini/config/hooks.json`、`~/.gemini/config/skills/`、`~/.gemini/antigravity/skills/`）
//!   以及本地已落盘对话日志（`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/<id>/.system_generated/logs/transcript[_full].jsonl`）
//!   仅涉及本机/WSL 本地文件，可直接读写，读写时严格校验路径边界与并发版本。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{Value, json};

use super::super::{ApiError, HarnessAuthorization, permissions};

const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SKILL_BYTES: u64 = 64 * 1024;
const MAX_CANDIDATE_SCAN_ENTRIES: usize = 2000;

/// 逐级校验目标路径的所有中间目录与末级条目均不是符号链接或 Windows NTFS Junction（重解析点），
/// 并通过 `canonicalize` 确认最终真实路径严格位于 `root` 之内，防止路径穿越。
fn safe_descendant_path(root: &Path, components: &[&str]) -> Option<(PathBuf, std::fs::Metadata)> {
    safe_descendant_path_checked(root, components)
        .ok()
        .flatten()
}

pub(super) fn safe_descendant_path_checked(
    root: &Path,
    components: &[&str],
) -> std::io::Result<Option<(PathBuf, std::fs::Metadata)>> {
    let optional = |result: std::io::Result<_>| match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    };
    if !root.is_absolute() || components.is_empty() {
        return Ok(None);
    }
    let canon_root = match std::fs::canonicalize(root) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut current = root.to_path_buf();
    let mut last_meta = None;
    for (idx, part) in components.iter().enumerate() {
        if part.is_empty() || matches!(*part, "." | "..") || part.contains(['/', '\\', '\0']) {
            return Ok(None);
        }
        current.push(part);
        let Some(meta) = optional(std::fs::symlink_metadata(&current))? else {
            return Ok(None);
        };
        if elves_core::is_link_metadata(&meta) {
            return Ok(None);
        }
        if idx + 1 < components.len() && !meta.is_dir() {
            return Ok(None);
        }
        last_meta = Some(meta);
    }
    let canon_target = std::fs::canonicalize(&current)?;
    if !canon_target.starts_with(&canon_root) {
        return Ok(None);
    }
    Ok(last_meta.map(|meta| (current, meta)))
}

/// Antigravity 三个官方产品形态对应的本地数据子目录（见官方 customization hooks 文档）。
const PRODUCT_DATA_DIRS: &[&str] = &["antigravity", "antigravity-cli", "antigravity-ide"];

/// Antigravity `hooks.json` 官方支持的生命周期事件键。
const HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "PreInvocation",
    "PostInvocation",
    "Stop",
];

#[derive(Debug, Clone)]
pub(crate) struct LocalTranscript {
    pub turns: Vec<Value>,
    pub background_tasks: Vec<Value>,
    pub(super) checkpoints: Vec<super::checkpoints::Checkpoint>,
    pub(super) subagent_spawns: Vec<super::subagents::SubagentSpawnCandidate>,
    pub model: String,
    pub effort: String,
    pub token_usage: Value,
    pub mtime_ms: u64,
    pub file_len: u64,
    /// 被官方 `/rewind` 截掉的失效分支所对应的轮次（仅用于核对 Harness 已保存的轮次是否已被原生回退；
    /// 绝不展示、不参与正文投影）。仅主会话解析填充，子智能体与测试辅助解析为空。
    pub(super) rewound_turns: Vec<Value>,
}

pub(crate) fn valid_native_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// 校验官方 `agy acp --app-data-dir` 允许的产品数据子目录白名单，禁止传入任意路径。
pub(crate) fn valid_app_data_dir(dir: &str) -> bool {
    PRODUCT_DATA_DIRS.contains(&dir)
}

/// 按本地会话库归属检测指定原生会话 ID 实际所属的 Antigravity 数据目录（`antigravity-cli` / `antigravity` / `antigravity-ide`）。
///
/// 背景：`agy acp` 默认使用 `--app-data-dir antigravity-cli`，但其 `session/list` 会跨目录列出桌面 App
/// （`~/.gemini/antigravity/conversations/<id>.db`）中的历史会话；若恢复/续聊时不传对应 `--app-data-dir`，
/// `session/prompt` 会因找不到轨迹而报 `not_found: trajectory not found`。
pub(crate) fn detect_session_app_data_dir(
    gemini_root: &Path,
    native_id: &str,
) -> Option<&'static str> {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return None;
    }
    let order = ["antigravity-cli", "antigravity", "antigravity-ide"];
    for dir in order {
        for ext in ["db", "pb"] {
            let file_name = format!("{native_id}.{ext}");
            if let Some((_, meta)) =
                safe_descendant_path(gemini_root, &[dir, "conversations", &file_name])
                && meta.is_file()
            {
                return Some(dir);
            }
        }
    }
    for dir in order {
        if let Some((_, meta)) = safe_descendant_path(gemini_root, &[dir, "brain", native_id])
            && meta.is_dir()
        {
            return Some(dir);
        }
    }
    None
}

const MAX_DISCOVERY_TITLE_CHARS: usize = 512;
const MAX_DISCOVERY_CWD_CHARS: usize = 4096;
const MAX_DISCOVERY_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_DISCOVERY_STDERR_BYTES: usize = 64 * 1024;

fn truncate_chars(input: &str, limit: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= limit {
        trimmed.to_owned()
    } else {
        trimmed.chars().take(limit).collect()
    }
}

/// 从 `conversation_summaries.workspace_uris`（JSON 数组、单 JSON 字符串或裸 URI）提取首个工作区路径：
/// - 合法空 JSON 数组 `"[]"`、`"null"`、`"{}"` 返回空串，绝不把字面量 `"[]"` 当作 `cwd`；
/// - 统一交由 `projection::normalize_acp_cwd` 处理本机与 WSL 的 `file://` / `file://localhost/` / UNC / 百分号解码与 NUL 拦截。
fn extract_workspace_cwd(workspace_uris: &str, is_wsl: bool) -> String {
    let trimmed = workspace_uris.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let first_uri = match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Array(items)) => match items.into_iter().find_map(|v| {
            v.as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        }) {
            Some(uri) => uri,
            None => return String::new(),
        },
        Ok(Value::String(s)) => s,
        Ok(_) => return String::new(),
        Err(_) => trimmed.to_owned(),
    };
    let normalized = super::projection::normalize_acp_cwd(&first_uri, is_wsl);
    if normalized.contains('\0') {
        return String::new();
    }
    truncate_chars(&normalized, MAX_DISCOVERY_CWD_CHARS)
}

/// 将 `conversation_summaries.last_modified_time` 规整为标准 RFC3339 字符串：
/// - 兼容 `YYYY-MM-DD HH:MM:SS[.f]+00:00`、`YYYY-MM-DD HH:MM:SS[.f] +0000 UTC`、无时区 UTC、小写 `t` 分隔、±HHMM / ±HH 偏移及 Unix 秒/毫秒数字；
/// - 明确过滤 Go 零值时间（`0001-01-01...`）与非正纪元时间戳，避免被下游误用或触发 `now_ms()` 伪置顶。
fn normalize_summary_timestamp(raw: &str) -> String {
    use chrono::Datelike;

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // 兼容部分 SQLite 版本或自定义工具写入的纯数字 Unix 时间戳（秒或毫秒）。
    if trimmed.bytes().all(|b| b.is_ascii_digit())
        && let Ok(num) = trimmed.parse::<i64>()
    {
        let dt = if num >= 100_000_000_000 {
            chrono::DateTime::<chrono::Utc>::from_timestamp_millis(num)
        } else {
            chrono::DateTime::<chrono::Utc>::from_timestamp(num, 0)
        };
        return dt
            .filter(|dt| dt.year() > 1 && dt.timestamp_millis() > 0)
            .map(|dt| dt.to_rfc3339())
            .unwrap_or_default();
    }

    // 剥离 Go `time.Time.String()` 末尾可能附带的时区缩写或 monotonic 后缀（如 ` +0000 UTC`、` +0800 CST m=+0.1`）。
    let mut cleaned = trimmed.to_owned();
    if cleaned.len() > 10 && matches!(cleaned.as_bytes()[10], b' ' | b't' | b'T') {
        cleaned.replace_range(10..11, "T");
    }
    // 处理 `2026-11-23T04:17:51.228 +0000 UTC` 形态：合并时间与偏移之间的空格并丢弃偏移后的附加标记。
    if cleaned.len() > 11 && cleaned.as_bytes()[10] == b'T' {
        let mut parts = cleaned[11..].split_whitespace();
        let time_core = parts.next().unwrap_or("");
        if let Some(second) = parts.next()
            && (second.starts_with('+') || second.starts_with('-'))
        {
            cleaned = format!("{}T{}{}", &cleaned[..10], time_core, second);
        } else {
            cleaned = format!("{}T{}", &cleaned[..10], time_core);
        }
        let time_part = &cleaned[11..];
        let tz_pos = time_part.rfind(['+', '-']);
        if time_part.ends_with('Z') || time_part.ends_with('z') {
            if time_part.ends_with('z') {
                cleaned.pop();
                cleaned.push('Z');
            }
        } else if let Some(rel) = tz_pos {
            let tz = &time_part[rel..];
            if tz.len() == 5 && tz[1..].bytes().all(|b| b.is_ascii_digit()) {
                // ±HHMM -> ±HH:MM
                let abs = 11 + rel;
                cleaned = format!("{}{}:{}", &cleaned[..abs + 3], "", &cleaned[abs + 3..]);
            } else if tz.len() == 3 && tz[1..].bytes().all(|b| b.is_ascii_digit()) {
                // ±HH -> ±HH:00
                cleaned.push_str(":00");
            }
        } else {
            cleaned.push('Z');
        }
    }
    chrono::DateTime::parse_from_rfc3339(&cleaned)
        .ok()
        .filter(|dt| dt.year() > 1 && dt.timestamp_millis() > 0)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_default()
}

pub(super) fn sqlite_discovery_uri(path: &Path, immutable: bool) -> anyhow::Result<String> {
    let raw = path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Antigravity 会话索引路径编码无效"))?;
    #[cfg(windows)]
    let normalized = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!("//{}", unc.replace('\\', "/"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.replace('\\', "/")
    } else {
        raw.replace('\\', "/")
    };
    #[cfg(not(windows))]
    let normalized = raw.to_owned();
    let mut encoded = String::with_capacity(normalized.len() + 38);
    // SQLite URI 解析器仅接受空 authority 或 `localhost`：Windows UNC（`//host/share/...`）与 POSIX 绝对路径（`/...`）
    // 均须前置 `file://`（使 UNC 生成四斜杠 `file:////host/share/...`），若对 UNC 只拼 `file:` 会触发 `invalid uri authority`。
    if normalized.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for ch in normalized.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    encoded.push_str(if immutable {
        "?mode=ro&immutable=1"
    } else {
        "?mode=ro"
    });
    Ok(encoded)
}

fn sql_value_to_string(val: rusqlite::types::ValueRef<'_>) -> String {
    match val {
        rusqlite::types::ValueRef::Null => String::new(),
        rusqlite::types::ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        rusqlite::types::ValueRef::Integer(i) => i.to_string(),
        rusqlite::types::ValueRef::Real(f) => f.to_string(),
        rusqlite::types::ValueRef::Blob(_) => String::new(),
    }
}

fn sql_value_to_i64(val: rusqlite::types::ValueRef<'_>) -> i64 {
    match val {
        rusqlite::types::ValueRef::Integer(i) => i,
        rusqlite::types::ValueRef::Real(f) => f as i64,
        rusqlite::types::ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .ok()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0),
        _ => 0,
    }
}

/// 会话发现要扫描的产品数据目录，顺序即同一会话重复出现时的优先顺序（与 `detect_session_app_data_dir` 一致）。
/// 用户要求（AGY-002）：AGY 实例的会话来自 `agy` CLI、桌面 App 与 IDE 三个产品目录，三者都要被发现；
/// 发现入口改成本地只读索引（2026-12-02）后曾只读 CLI 目录，导致 App 独有的会话进不了列表。
const DISCOVERY_PRODUCTS: [&str; 3] = ["antigravity-cli", "antigravity", "antigravity-ide"];

/// 一次发现的结果：`sessions` 为已去重的会话，`errors` 为读取失败的目录及原因。
/// 单个目录读取失败（例如 App 正在运行而锁库）不能让其余目录的会话停止更新，也不能被吞掉：
/// 调用方须把 `errors` 记入发现错误状态与诊断日志。
#[derive(Debug, Default)]
pub(crate) struct DiscoveryOutcome {
    pub sessions: Vec<Value>,
    pub errors: Vec<String>,
}

/// 同一会话 ID 出现在多个摘要库（跨产品副本）时只保留一条：更新时间较新的优先，相同则保留先出现的。
pub(crate) fn merge_discovery_entries(entries: Vec<Value>) -> Vec<Value> {
    let mut merged: Vec<Value> = Vec::with_capacity(entries.len());
    let mut position: HashMap<String, usize> = HashMap::new();
    for entry in entries {
        let Some(id) = entry["sessionId"].as_str().map(str::to_owned) else {
            continue;
        };
        match position.get(&id) {
            Some(&index) => {
                if elves_core::rfc3339_field_ms(&entry, "updatedAt").unwrap_or(0)
                    > elves_core::rfc3339_field_ms(&merged[index], "updatedAt").unwrap_or(0)
                {
                    merged[index] = entry;
                }
            }
            None => {
                position.insert(id, merged.len());
                merged.push(entry);
            }
        }
    }
    merged
}

/// 本机纯只读发现 Antigravity 原生顶层会话（CLI、桌面 App、IDE 三个产品目录）：
/// 用户要求（2026-12-02）与 Claude 对齐，会话发现仅走本地只读逻辑，绝不冷启动 `agy acp`、不拉起 MCP、不复用任何活跃会话连接。
/// 每个产品目录的摘要库单独读取，会话的归属目录以摘要行声明的 `app_data_dir` 为准（为空则取所在摘要库的目录），
/// 并以归属目录下 `conversations/<id>.{db,pb}` 在盘存在为收录条件——摘要库里有大量没有对话文件的残留行，不能只看摘要行。
pub(crate) fn discover_local_sessions(gemini_root: &Path) -> anyhow::Result<DiscoveryOutcome> {
    let mut outcome = DiscoveryOutcome::default();
    if !gemini_root.is_absolute() {
        return Ok(outcome);
    }
    let mut entries = Vec::new();
    for product in DISCOVERY_PRODUCTS {
        match discover_product_sessions(gemini_root, product) {
            Ok(found) => entries.extend(found),
            Err(err) => outcome.errors.push(format!("{product}：{err:#}")),
        }
    }
    outcome.sessions = merge_discovery_entries(entries);
    Ok(outcome)
}

/// 读取单个产品目录的摘要库：
/// 1. 逐级校验主库与 `-wal`/`-shm` 旁路文件非符号链接/NTFS Junction；无活跃 WAL/SHM 时以 `immutable=1` 打开避免写入或生成 `-shm`；
/// 2. 先查 `PRAGMA table_info` 适配列演进，将 `COALESCE` 过滤下推至 SQL `WHERE`（在 `LIMIT 2000` 之前），并按行容错解码；
/// 3. 先查库得到有序候选集，再逐条经 `safe_descendant_path` 核对归属目录下的对话文件在盘存在，避免无序目录预扫截断丢失最新会话。
/// 探测 `gemini_root` 下指定目录段内是否存在至少一个满足路径安全校验的普通候选文件（非符号链接/Junction）。
fn has_any_safe_descendant_file(
    gemini_root: &Path,
    dir_components: &[&str],
    candidates: &[impl AsRef<str>],
) -> bool {
    let mut components = Vec::with_capacity(dir_components.len() + 1);
    components.extend_from_slice(dir_components);
    candidates.iter().any(|file| {
        components.truncate(dir_components.len());
        components.push(file.as_ref());
        safe_descendant_path(gemini_root, &components).is_some_and(|(_, meta)| meta.is_file())
    })
}

/// 校验 `conversation_summaries.db` 的 SQLite WAL 旁路文件（`-wal`/`-shm`）：
/// - 存在 `-wal`/`-shm` 且为符号链接/Junction/非普通文件或元数据读取失败（非 `NotFound`）时返回 `None`，拒绝打开该库；
/// - 全部安全时返回 `Some(has_active_wal_or_shm)`：存在 `-shm`（哪怕 0 字节）或非空 `-wal` 时为 `true`，不得使用 `immutable=1`。
fn inspect_summary_db_sidecars(gemini_root: &Path, db_path: &Path, product: &str) -> Option<bool> {
    let mut has_active_wal_or_shm = false;
    for sidecar in [
        "conversation_summaries.db-wal",
        "conversation_summaries.db-shm",
    ] {
        let side_path = db_path.parent().unwrap_or(gemini_root).join(sidecar);
        match std::fs::symlink_metadata(&side_path) {
            Ok(_) => {
                let (_, meta) = safe_descendant_path(gemini_root, &[product, sidecar])?;
                if !meta.is_file() {
                    return None;
                }
                if sidecar.ends_with("-shm") || meta.len() > 0 {
                    has_active_wal_or_shm = true;
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    Some(has_active_wal_or_shm)
}

fn discover_product_sessions(
    gemini_root: &Path,
    product: &'static str,
) -> anyhow::Result<Vec<Value>> {
    let Some((db_path, db_meta)) =
        safe_descendant_path(gemini_root, &[product, "conversation_summaries.db"])
    else {
        return Ok(Vec::new());
    };
    if !db_meta.is_file() {
        return Ok(Vec::new());
    }
    let Some(has_active_wal_or_shm) = inspect_summary_db_sidecars(gemini_root, &db_path, product)
    else {
        return Ok(Vec::new());
    };

    let uri = sqlite_discovery_uri(&db_path, !has_active_wal_or_shm)?;
    let conn = rusqlite::Connection::open_with_flags(
        uri,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_URI
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
    let _ = conn.pragma_update(None, "query_only", true);
    let table_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries')",
        [],
        |row| row.get::<_, i64>(0),
    )? != 0;
    if !table_exists {
        return Ok(Vec::new());
    }
    let mut cols = std::collections::HashSet::new();
    {
        let mut info = conn.prepare("PRAGMA table_info(conversation_summaries)")?;
        let mut rows = info.query([])?;
        while let Some(row) = rows.next()? {
            if let Ok(name) = row.get::<_, String>(1) {
                cols.insert(name);
            }
        }
    }
    if !cols.contains("conversation_id") {
        return Ok(Vec::new());
    }
    let col_or = |name: &'static str, fallback: &'static str| -> &'static str {
        if cols.contains(name) { name } else { fallback }
    };
    let title_expr = col_or("title", "''");
    let preview_expr = col_or("preview", "''");
    let step_expr = col_or("step_count", "0");
    let lmt_expr = col_or("last_modified_time", "''");
    let uris_expr = col_or("workspace_uris", "''");
    let parent_expr = col_or("parent_conversation_id", "''");
    let depth_expr = col_or("nesting_depth", "0");
    let app_dir_expr = col_or("app_data_dir", "''");
    let sql = format!(
        "SELECT conversation_id, {title_expr}, {preview_expr}, {step_expr}, {lmt_expr}, {uris_expr}, {app_dir_expr} \
         FROM conversation_summaries \
         WHERE COALESCE({parent_expr}, '') = '' \
           AND COALESCE({depth_expr}, 0) = 0 \
           AND (TRIM(COALESCE({title_expr}, '')) != '' OR TRIM(COALESCE({preview_expr}, '')) != '' OR COALESCE({step_expr}, 0) > 0) \
         ORDER BY {lmt_expr} DESC \
         LIMIT 2000"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    let mut sessions = Vec::new();
    while let Some(row) = rows.next()? {
        let Ok(cid_ref) = row.get_ref(0) else {
            continue;
        };
        let cid = sql_value_to_string(cid_ref);
        if !valid_native_id(&cid) {
            continue;
        }
        // 归属目录：摘要行声明了合法产品目录就以它为准，为空则取所在摘要库的目录；声明了未知目录的行不收录。
        let declared = row.get_ref(6).map(sql_value_to_string).unwrap_or_default();
        let owner = if declared.trim().is_empty() {
            product
        } else {
            let Some(owner) = DISCOVERY_PRODUCTS
                .iter()
                .copied()
                .find(|candidate| *candidate == declared.trim())
            else {
                continue;
            };
            owner
        };
        // 按需校验归属目录下的轨迹文件在盘存在且非符号链接/Junction，彻底消除无序目录预扫截断问题。
        let on_disk = has_any_safe_descendant_file(
            gemini_root,
            &[owner, "conversations"],
            &[format!("{cid}.db"), format!("{cid}.pb")],
        );
        if !on_disk {
            continue;
        }
        let raw_title = row.get_ref(1).map(sql_value_to_string).unwrap_or_default();
        let raw_preview = row.get_ref(2).map(sql_value_to_string).unwrap_or_default();
        let step_count = row.get_ref(3).map(sql_value_to_i64).unwrap_or(0);
        let title = if !raw_title.trim().is_empty() {
            truncate_chars(&raw_title, MAX_DISCOVERY_TITLE_CHARS)
        } else {
            truncate_chars(&raw_preview, MAX_DISCOVERY_TITLE_CHARS)
        };
        if title.is_empty() && step_count <= 0 {
            continue;
        }
        let lmt = row.get_ref(4).map(sql_value_to_string).unwrap_or_default();
        let workspace_uris = row.get_ref(5).map(sql_value_to_string).unwrap_or_default();
        sessions.push(json!({
            "sessionId": cid,
            "cwd": extract_workspace_cwd(&workspace_uris, false),
            "title": title,
            "updatedAt": normalize_summary_timestamp(&lmt),
        }));
    }
    Ok(sessions)
}

/// 计算 `conversation_summaries.db` 及 `-wal` 旁路文件的元数据水位签名（仅 `symlink_metadata`，绝不打开 SQLite），
/// 供子代理发现缓存在父会话空闲后及时感知晚到的 `run_workflow` 摘要库落盘。无摘要库文件时返回 `0`。
pub(super) fn probe_summary_db_watermark(gemini_root: &Path) -> u64 {
    use std::hash::{Hash, Hasher};
    if !gemini_root.is_absolute() {
        return 0;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let mut found_any = false;
    for product in DISCOVERY_PRODUCTS {
        for name in ["conversation_summaries.db", "conversation_summaries.db-wal"] {
            let path = gemini_root.join(product).join(name);
            if let Ok(meta) = std::fs::symlink_metadata(&path)
                && !elves_core::is_link_metadata(&meta)
                && meta.is_file()
            {
                found_any = true;
                product.hash(&mut hasher);
                name.hash(&mut hasher);
                meta.len().hash(&mut hasher);
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .and_then(|d| u64::try_from(d.as_millis()).ok())
                    .unwrap_or(0);
                mtime_ms.hash(&mut hasher);
            }
        }
    }
    if !found_any {
        0
    } else {
        hasher.finish().max(1)
    }
}

fn summary_child_has_on_disk_files(gemini_root: &Path, owner: &str, cid: &str) -> bool {
    has_any_safe_descendant_file(
        gemini_root,
        &[owner, "conversations"],
        &[format!("{cid}.db"), format!("{cid}.pb")],
    ) || has_any_safe_descendant_file(
        gemini_root,
        &[owner, "brain", cid, ".system_generated", "logs"],
        &["transcript_full.jsonl", "transcript.jsonl"],
    )
}

pub(super) struct SummaryChildrenLookup {
    pub children: Vec<(String, String, u64)>,
    pub incomplete: bool,
    pub incomplete_reason: Option<String>,
}

/// 只读查询本机 `conversation_summaries.db` 中归属于 `parent_native_id` 的直接子会话（供 `agy 1.5.22` `run_workflow` 等
/// 通过 `parent_conversation_id` 关联到父会话的工作子代理发现使用）。
/// 绝不修改数据库，严格复用 `discover_product_sessions` 的 `-wal`/`-shm` 旁路安全校验与 `app_data_dir` + 在盘文件校验，
/// 跳过无本地文件的残留幽灵行；若存在非空摘要库却因锁库、读异常或超过安全数量上限而未完整返回，
/// 必须返回 `incomplete = true` 与具体原因，避免不完整结果静默截断或写入缓存；
/// WSL 实例必须走 `wsl_find_summary_children`，禁止经 Windows 9P 直接打开 WAL SQLite。
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn find_summary_children(
    gemini_root: &Path,
    parent_native_id: &str,
) -> SummaryChildrenLookup {
    find_summary_children_with_limit(
        gemini_root,
        parent_native_id,
        super::subagents::MAX_DESCENDANT_COUNT,
    )
}

/// AGY-014：支持参数化数量上限的本机摘要库直接子会话只读查询（默认与 `subagents::MAX_DESCENDANT_COUNT` = 2048 对齐）。
/// 逐行流式过滤非法 ID、跨产品库重复项及无盘幽灵行后，仅当真实在盘的唯一子会话超出 `max_children`
/// 或原始候选行触及安全扫描上限时，严格置 `incomplete = true` 并填写具体中文原因。
pub(super) fn find_summary_children_with_limit(
    gemini_root: &Path,
    parent_native_id: &str,
    max_children: usize,
) -> SummaryChildrenLookup {
    if !gemini_root.is_absolute() || !valid_native_id(parent_native_id) {
        return SummaryChildrenLookup {
            children: Vec::new(),
            incomplete: false,
            incomplete_reason: None,
        };
    }
    let raw_row_cap: i64 =
        i64::try_from(max_children.saturating_mul(8).max(4096)).unwrap_or(i64::MAX - 1);
    let mut by_id: BTreeMap<String, (String, u64)> = BTreeMap::new();
    let mut read_incomplete = false;
    let mut truncated_by_limit = false;
    let mut raw_scan_overflow = false;
    for product in DISCOVERY_PRODUCTS {
        let (db_path, meta) = match safe_descendant_path_checked(
            gemini_root,
            &[product, "conversation_summaries.db"],
        ) {
            Ok(Some(found)) => found,
            Ok(None) => continue,
            Err(_) => {
                read_incomplete = true;
                continue;
            }
        };
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        let Some(has_active_wal_or_shm) =
            inspect_summary_db_sidecars(gemini_root, &db_path, product)
        else {
            read_incomplete = true;
            continue;
        };
        let Ok(uri) = sqlite_discovery_uri(&db_path, !has_active_wal_or_shm) else {
            read_incomplete = true;
            continue;
        };
        let Ok(conn) = rusqlite::Connection::open_with_flags(
            uri,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                | rusqlite::OpenFlags::SQLITE_OPEN_URI
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            read_incomplete = true;
            continue;
        };
        let _ = conn.busy_timeout(std::time::Duration::from_millis(300));
        let _ = conn.pragma_update(None, "query_only", true);
        let mut cols = std::collections::HashSet::new();
        let mut pragma_failed = false;
        match conn.prepare("PRAGMA table_info(conversation_summaries)") {
            Ok(mut info) => match info.query([]) {
                Ok(mut rows) => loop {
                    match rows.next() {
                        Ok(Some(row)) => {
                            if let Ok(name) = row.get::<_, String>(1) {
                                cols.insert(name);
                            }
                        }
                        Ok(None) => break,
                        Err(_) => {
                            pragma_failed = true;
                            break;
                        }
                    }
                },
                Err(_) => pragma_failed = true,
            },
            Err(_) => pragma_failed = true,
        }
        if pragma_failed {
            read_incomplete = true;
            continue;
        }
        if !cols.contains("conversation_id") || !cols.contains("parent_conversation_id") {
            continue;
        }
        let title_expr = if cols.contains("title") {
            "title"
        } else {
            "''"
        };
        let preview_expr = if cols.contains("preview") {
            "preview"
        } else {
            "''"
        };
        let lmt_expr = if cols.contains("last_modified_time") {
            "last_modified_time"
        } else {
            "''"
        };
        let app_dir_expr = if cols.contains("app_data_dir") {
            "app_data_dir"
        } else {
            "''"
        };
        let sql = format!(
            "SELECT conversation_id, {title_expr}, {preview_expr}, {lmt_expr}, {app_dir_expr} \
             FROM conversation_summaries \
             WHERE parent_conversation_id = ?1 \
             ORDER BY {lmt_expr} DESC \
             LIMIT ?2"
        );
        let Ok(mut stmt) = conn.prepare(&sql) else {
            read_incomplete = true;
            continue;
        };
        let Ok(mut rows) = stmt.query(rusqlite::params![
            parent_native_id,
            raw_row_cap.saturating_add(1)
        ]) else {
            read_incomplete = true;
            continue;
        };
        let mut raw_seen: i64 = 0;
        loop {
            let row = match rows.next() {
                Ok(Some(row)) => row,
                Ok(None) => break,
                Err(_) => {
                    read_incomplete = true;
                    break;
                }
            };
            raw_seen = raw_seen.saturating_add(1);
            if raw_seen > raw_row_cap {
                raw_scan_overflow = true;
                break;
            }
            let Ok(cid_ref) = row.get_ref(0) else {
                continue;
            };
            let cid = sql_value_to_string(cid_ref);
            if !valid_native_id(&cid) || cid == parent_native_id {
                continue;
            }
            let declared = row.get_ref(4).map(sql_value_to_string).unwrap_or_default();
            let owner = if declared.trim().is_empty() {
                product
            } else {
                let Some(owner) = DISCOVERY_PRODUCTS
                    .iter()
                    .copied()
                    .find(|candidate| *candidate == declared.trim())
                else {
                    continue;
                };
                owner
            };
            // 仅收录在盘仍存在真实会话或转录文件的子会话，过滤摘要库中的已删残留幽灵行。
            if !summary_child_has_on_disk_files(gemini_root, owner, &cid) {
                continue;
            }
            let raw_title = row.get_ref(1).map(sql_value_to_string).unwrap_or_default();
            let raw_preview = row.get_ref(2).map(sql_value_to_string).unwrap_or_default();
            let title = if !raw_title.trim().is_empty() {
                truncate_chars(&raw_title, MAX_DISCOVERY_TITLE_CHARS)
            } else {
                truncate_chars(&raw_preview, MAX_DISCOVERY_TITLE_CHARS)
            };
            let lmt = row.get_ref(3).map(sql_value_to_string).unwrap_or_default();
            let ts_ms = {
                let norm = normalize_summary_timestamp(&lmt);
                chrono::DateTime::parse_from_rfc3339(&norm)
                    .ok()
                    .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                    .unwrap_or(0)
            };
            if let Some((existing_title, existing_ts)) = by_id.get_mut(&cid) {
                if ts_ms >= *existing_ts {
                    *existing_ts = ts_ms;
                    if !title.is_empty() {
                        *existing_title = title;
                    }
                } else if existing_title.is_empty() && !title.is_empty() {
                    *existing_title = title;
                }
            } else if by_id.len() < max_children {
                by_id.insert(cid, (title, ts_ms));
            } else {
                // 发现超过 max_children 的真实在盘唯一子会话：标记不完整且不提前 break（仍受 raw_row_cap 保护），
                // 允许后续行合并更新已有 ID 的较新时间或非空标题，并按 (ts_ms, Reverse(cid)) 确定性保留全局最优条目。
                truncated_by_limit = true;
                if max_children > 0
                    && let Some((oldest_id, oldest_ts)) = by_id
                        .iter()
                        .min_by(|(a_id, (_, a_ts)), (b_id, (_, b_ts))| {
                            a_ts.cmp(b_ts).then_with(|| b_id.cmp(a_id))
                        })
                        .map(|(k, (_, ts))| (k.clone(), *ts))
                    && (ts_ms, std::cmp::Reverse(cid.as_str()))
                        > (oldest_ts, std::cmp::Reverse(oldest_id.as_str()))
                {
                    by_id.remove(&oldest_id);
                    by_id.insert(cid, (title, ts_ms));
                }
            }
        }
    }
    let mut out: Vec<(String, String, u64)> = by_id
        .into_iter()
        .map(|(cid, (title, ts_ms))| (cid, title, ts_ms))
        .collect();
    out.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
    let incomplete = read_incomplete || truncated_by_limit || raw_scan_overflow;
    let incomplete_reason = if truncated_by_limit {
        Some(format!(
            "摘要库中 Workflow 子智能体数量超过安全扫描上限（{max_children} 个），列表未完整显示"
        ))
    } else if raw_scan_overflow {
        Some("摘要库候选记录超过安全扫描上限，Workflow 子智能体列表可能不完整".to_owned())
    } else if read_incomplete {
        Some("部分摘要库暂时不可读，Workflow 子智能体列表可能不完整".to_owned())
    } else {
        None
    };
    SummaryChildrenLookup {
        children: out,
        incomplete,
        incomplete_reason,
    }
}

/// `wsl_find_summary_children` 经 `crate::wsl_python::CachedScript` 短 `-c` 引导与 `stdin` 首行 Base64 传输，
/// 规避内联脚本直接塞入 `-c` 与 `.take(MAX_ERR_BYTES)` 后未排空 stderr 引发的管道阻塞。
/// AGY-014：默认安全上限与 Rust 侧 `subagents::discovery` 统一为 `2048` 条 / `16` 层，支持位置参数传入自定义上限；
/// 任一数量或深度上限被真实在盘新候选触发时严格置 `incomplete = True` 并回传细粒度截断标志，严禁静默截断。
const WSL_SUMMARY_CHILDREN_SCRIPT_SOURCE: &str = r#"import collections, datetime, json, os, pathlib, re, sqlite3, stat, sys
root_parent = sys.argv[1] if len(sys.argv) > 1 else ""
max_count = 2048
max_depth = 16
if len(sys.argv) > 2:
    try:
        max_count = max(0, min(int(sys.argv[2]), 100000))
    except ValueError:
        pass
if len(sys.argv) > 3:
    try:
        max_depth = max(0, min(int(sys.argv[3]), 64))
    except ValueError:
        pass
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
PRODUCTS = ("antigravity-cli", "antigravity", "antigravity-ide")
if not ID_RE.match(root_parent):
    print(json.dumps({
        "children": {},
        "incomplete": False,
        "truncatedByCount": False,
        "truncatedByDepth": False,
        "rawScanOverflow": False,
        "hadReadError": False,
    }))
    sys.exit(0)
home = os.path.expanduser("~")
gemini_root = os.path.realpath(os.path.join(home, ".gemini"))

def safe_inside(base, target):
    if os.path.islink(target):
        return False
    real = os.path.realpath(target)
    return real == base or real.startswith(base + os.sep)

def to_str(v):
    if v is None or isinstance(v, (bytes, bytearray)):
        return ""
    return v if isinstance(v, str) else str(v)

def parse_ts_ms(raw):
    s = raw.strip()
    if not s:
        return 0
    if s.isdigit():
        num = int(s)
        ms = num if num >= 100_000_000_000 else num * 1000
        return ms if ms > 0 else 0
    if len(s) > 10 and s[10] in (" ", "t", "T"):
        s = s[:10] + "T" + s[11:]
    if len(s) > 11 and s[10] == "T":
        parts = s[11:].split()
        if parts:
            time_core = parts[0]
            if len(parts) > 1 and parts[1].startswith(("+", "-")):
                s = s[:10] + "T" + time_core + parts[1]
            else:
                s = s[:10] + "T" + time_core
        time_part = s[11:]
        if time_part.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        else:
            tz_pos = max(time_part.rfind("+"), time_part.rfind("-"))
            if tz_pos >= 0:
                tz = time_part[tz_pos:]
                if len(tz) == 5 and tz[1:].isdigit():
                    s = s[:11 + tz_pos + 3] + ":" + s[11 + tz_pos + 3:]
                elif len(tz) == 3 and tz[1:].isdigit():
                    s = s + ":00"
            else:
                s = s + "+00:00"
        m_frac = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d+)([+-]\d{2}:\d{2})$", s)
        if m_frac:
            frac = (m_frac.group(2)[:6]).ljust(6, "0")
            s = f"{m_frac.group(1)}.{frac}{m_frac.group(3)}"
    try:
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        ms = int(dt.timestamp() * 1000)
        return ms if dt.year > 1 and ms > 0 else 0
    except Exception:
        return 0

def has_on_disk(owner, cid):
    try:
        conv_dir = os.path.join(gemini_root, owner, "conversations")
        for ext in (".db", ".pb"):
            fp = os.path.join(conv_dir, cid + ext)
            if os.path.lexists(fp) and safe_inside(conv_dir, fp) and os.path.isfile(fp):
                return True
        logs_dir = os.path.join(gemini_root, owner, "brain", cid, ".system_generated", "logs")
        for name in ("transcript_full.jsonl", "transcript.jsonl"):
            fp = os.path.join(logs_dir, name)
            if os.path.lexists(fp) and safe_inside(gemini_root, fp) and os.path.isfile(fp):
                return True
    except OSError:
        return False
    return False

conns = []
had_error = False
try:
    for product in PRODUCTS:
        prod_dir = os.path.join(gemini_root, product)
        db_path = os.path.join(prod_dir, "conversation_summaries.db")
        try:
            p_lst = os.lstat(prod_dir)
        except FileNotFoundError:
            continue
        except OSError:
            had_error = True
            continue
        if stat.S_ISLNK(p_lst.st_mode) or not stat.S_ISDIR(p_lst.st_mode):
            continue
        try:
            if not safe_inside(gemini_root, prod_dir):
                continue
            d_lst = os.lstat(db_path)
        except FileNotFoundError:
            continue
        except OSError:
            had_error = True
            continue
        if stat.S_ISLNK(d_lst.st_mode) or not stat.S_ISREG(d_lst.st_mode) or d_lst.st_size == 0:
            continue
        try:
            if not safe_inside(gemini_root, db_path):
                continue
        except OSError:
            had_error = True
            continue
        has_active = False
        unsafe = False
        for side in ("conversation_summaries.db-wal", "conversation_summaries.db-shm"):
            sp = os.path.join(prod_dir, side)
            try:
                s_lst = os.lstat(sp)
            except FileNotFoundError:
                continue
            except OSError:
                unsafe = True
                break
            try:
                if stat.S_ISLNK(s_lst.st_mode) or not stat.S_ISREG(s_lst.st_mode) or not safe_inside(gemini_root, sp):
                    unsafe = True
                    break
            except OSError:
                unsafe = True
                break
            if side.endswith("-shm") or s_lst.st_size > 0:
                has_active = True
        if unsafe:
            had_error = True
            continue
        uri = pathlib.Path(db_path).as_uri() + ("?mode=ro" if has_active else "?mode=ro&immutable=1")
        try:
            con = sqlite3.connect(uri, uri=True, timeout=0.3)
            con.execute("PRAGMA query_only = ON")
            cols = {r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)").fetchall() if len(r) > 1}
            if "conversation_id" not in cols or "parent_conversation_id" not in cols:
                con.close()
                continue
            t_col = "title" if "title" in cols else "''"
            p_col = "preview" if "preview" in cols else "''"
            m_col = "last_modified_time" if "last_modified_time" in cols else "''"
            a_col = "app_data_dir" if "app_data_dir" in cols else "''"
            sql = (f"SELECT conversation_id, {t_col}, {p_col}, {m_col}, {a_col} "
                   f"FROM conversation_summaries WHERE parent_conversation_id = ? "
                   f"ORDER BY {m_col} DESC LIMIT ?")
            parents_with_children = None
            try:
                parents_with_children = {
                    to_str(r[0])
                    for r in con.execute(
                        "SELECT DISTINCT parent_conversation_id FROM conversation_summaries "
                        "WHERE COALESCE(parent_conversation_id, '') != ''"
                    ).fetchall()
                    if r and r[0] is not None
                }
            except Exception:
                had_error = True
                parents_with_children = None
            conns.append((product, con, sql, parents_with_children))
        except Exception:
            had_error = True
            continue

    raw_row_cap = max(max_count * 8, 4096)
    tree = {}
    visited = {root_parent}
    queue = collections.deque([(root_parent, 0)])
    total = 0
    truncated_by_count = False
    raw_scan_overflow = False
    depth_skipped_ids = set()
    depth_skipped_overflow = False
    depth_skipped_cap = max_count + 64

    while queue:
        parent_id, depth = queue.popleft()
        if depth >= max_depth:
            if not depth_skipped_overflow:
                found_deep = False
                for product, con, sql, parents_with_children in conns:
                    if parents_with_children is not None and parent_id not in parents_with_children:
                        continue
                    try:
                        cur = con.execute(sql, (parent_id, raw_row_cap + 1))
                        raw_seen = 0
                        for cid, title, preview, lmt, declared in cur:
                            raw_seen += 1
                            if raw_seen > raw_row_cap:
                                raw_scan_overflow = True
                                break
                            cid = to_str(cid)
                            if not ID_RE.match(cid) or cid == parent_id or cid in visited:
                                continue
                            declared = to_str(declared).strip()
                            owner = product if not declared else (declared if declared in PRODUCTS else None)
                            if owner is None or not has_on_disk(owner, cid):
                                continue
                            if len(depth_skipped_ids) < depth_skipped_cap:
                                depth_skipped_ids.add(cid)
                            else:
                                depth_skipped_overflow = True
                            found_deep = True
                            break
                    except Exception:
                        had_error = True
                        continue
                    if found_deep:
                        break
            continue

        if total >= max_count:
            if truncated_by_count:
                continue
            for product, con, sql, parents_with_children in conns:
                if parents_with_children is not None and parent_id not in parents_with_children:
                    continue
                try:
                    cur = con.execute(sql, (parent_id, raw_row_cap + 1))
                    raw_seen = 0
                    for cid, title, preview, lmt, declared in cur:
                        raw_seen += 1
                        if raw_seen > raw_row_cap:
                            raw_scan_overflow = True
                            break
                        cid = to_str(cid)
                        if not ID_RE.match(cid) or cid == parent_id or cid in visited:
                            continue
                        declared = to_str(declared).strip()
                        owner = product if not declared else (declared if declared in PRODUCTS else None)
                        if owner is None or not has_on_disk(owner, cid):
                            continue
                        truncated_by_count = True
                        break
                except Exception:
                    had_error = True
                    continue
                if truncated_by_count:
                    break
            continue

        found = {}
        remaining = max_count - total
        for product, con, sql, parents_with_children in conns:
            if parents_with_children is not None and parent_id not in parents_with_children:
                continue
            try:
                cur = con.execute(sql, (parent_id, raw_row_cap + 1))
                raw_seen = 0
                for cid, title, preview, lmt, declared in cur:
                    raw_seen += 1
                    if raw_seen > raw_row_cap:
                        raw_scan_overflow = True
                        break
                    cid = to_str(cid)
                    if not ID_RE.match(cid) or cid == parent_id or cid in visited:
                        continue
                    declared = to_str(declared).strip()
                    owner = product if not declared else (declared if declared in PRODUCTS else None)
                    if owner is None or not has_on_disk(owner, cid):
                        continue
                    t = (to_str(title).strip() or to_str(preview).strip())[:512]
                    m = to_str(lmt)[:128]
                    ts_ms = parse_ts_ms(m)
                    prev = found.get(cid)
                    if prev is None:
                        found[cid] = {"id": cid, "title": t, "lastModifiedTime": m, "tsMs": ts_ms}
                    elif ts_ms >= prev["tsMs"]:
                        found[cid] = {
                            "id": cid,
                            "title": t or prev["title"],
                            "lastModifiedTime": m if (ts_ms > prev["tsMs"] or m >= prev["lastModifiedTime"]) else prev["lastModifiedTime"],
                            "tsMs": ts_ms,
                        }
                    elif not prev["title"] and t:
                        prev["title"] = t
            except Exception:
                had_error = True
                continue
        if found:
            items = list(found.values())
            items.sort(key=lambda item: item["id"])
            items.sort(key=lambda item: item["tsMs"], reverse=True)
            kept = []
            for item in items:
                cid = item["id"]
                if cid in visited:
                    continue
                if len(kept) < remaining and total < max_count:
                    visited.add(cid)
                    total += 1
                    kept.append({
                        "id": cid,
                        "title": item["title"],
                        "lastModifiedTime": item["lastModifiedTime"],
                    })
                    queue.append((cid, depth + 1))
                else:
                    truncated_by_count = True
                    break
            if kept:
                tree[parent_id] = kept
    truncated_by_depth = depth_skipped_overflow or any(cid not in visited for cid in depth_skipped_ids)
    incomplete = had_error or truncated_by_count or truncated_by_depth or raw_scan_overflow
    print(json.dumps({
        "children": tree,
        "incomplete": incomplete,
        "truncatedByCount": truncated_by_count,
        "truncatedByDepth": truncated_by_depth,
        "rawScanOverflow": raw_scan_overflow,
        "hadReadError": had_error,
    }, ensure_ascii=False))
finally:
    for _, con, _, _ in conns:
        try:
            con.close()
        except Exception:
            pass
"#;

static WSL_SUMMARY_CHILDREN_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new(
        "wsl_summary_children.py",
        WSL_SUMMARY_CHILDREN_SCRIPT_SOURCE,
    );

static WSL_DISCOVER_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("wsl_discover.py", include_str!("wsl_discover.py"));

/// WSL 摘要库子会话树读取上限：支持 2048 条含完整中文标题（最长 512 字符）的 JSON 输出，触顶必标记不完整。
const WSL_SUMMARY_CHILDREN_MAX_BYTES: usize = 4 * 1024 * 1024;

pub(super) struct WslSummaryChildrenResult {
    pub tree: BTreeMap<String, Vec<(String, String, u64)>>,
    pub incomplete: bool,
    pub incomplete_reason: Option<String>,
}

fn parse_wsl_summary_children_output(
    out_buf: &[u8],
    max_count: usize,
    max_depth: usize,
) -> Option<WslSummaryChildrenResult> {
    let parsed: Value = serde_json::from_slice(out_buf).ok()?;
    let obj = parsed.get("children")?.as_object()?;
    let truncated_by_count = parsed["truncatedByCount"].as_bool().unwrap_or(false);
    let truncated_by_depth = parsed["truncatedByDepth"].as_bool().unwrap_or(false);
    let raw_scan_overflow = parsed["rawScanOverflow"].as_bool().unwrap_or(false);
    let had_read_error = parsed["hadReadError"].as_bool().unwrap_or(false);
    let incomplete = parsed["incomplete"].as_bool().unwrap_or(false)
        || truncated_by_count
        || truncated_by_depth
        || raw_scan_overflow
        || had_read_error;
    let mut tree: BTreeMap<String, Vec<(String, String, u64)>> = BTreeMap::new();
    for (parent_id, entries) in obj {
        if !valid_native_id(parent_id) {
            continue;
        }
        let mut list = Vec::new();
        for item in entries.as_array().into_iter().flatten() {
            let Some(cid) = item["id"].as_str().filter(|id| valid_native_id(id)) else {
                continue;
            };
            let title = truncate_chars(
                item["title"].as_str().unwrap_or(""),
                MAX_DISCOVERY_TITLE_CHARS,
            );
            let raw_lmt = item["lastModifiedTime"].as_str().unwrap_or("");
            let ts_ms = {
                let norm = normalize_summary_timestamp(raw_lmt);
                chrono::DateTime::parse_from_rfc3339(&norm)
                    .ok()
                    .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                    .unwrap_or(0)
            };
            list.push((cid.to_owned(), title, ts_ms));
        }
        list.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
        tree.insert(parent_id.clone(), list);
    }
    let incomplete_reason = if truncated_by_count && truncated_by_depth {
        Some(format!(
            "WSL 摘要库中 Workflow 子智能体数量和嵌套深度均超过安全扫描上限（{max_count} 个 / {max_depth} 层），列表未完整显示"
        ))
    } else if truncated_by_count {
        Some(format!(
            "WSL 摘要库中 Workflow 子智能体数量超过安全扫描上限（{max_count} 个），列表未完整显示"
        ))
    } else if truncated_by_depth {
        Some(format!(
            "WSL 摘要库中 Workflow 子智能体嵌套超过安全深度上限（{max_depth} 层），部分深层后代未完整显示"
        ))
    } else if raw_scan_overflow {
        Some("WSL 摘要库候选记录超过安全扫描上限，Workflow 子智能体列表可能不完整".to_owned())
    } else if incomplete {
        Some("部分 WSL 摘要库暂时不可读，Workflow 子智能体列表可能不完整".to_owned())
    } else {
        None
    };
    Some(WslSummaryChildrenResult {
        tree,
        incomplete,
        incomplete_reason,
    })
}

/// WSL 内纯只读批量查询 `conversation_summaries.db` 中归属于 `root_parent_native_id` 的后代子会话树
/// （单次无窗口 `python3` 调用完成最多 `max_depth` 层 / `max_count` 条 BFS，默认 16 层 / 2048 条），
/// 彻底避免 Windows 跨 9P 直接打开 WAL SQLite；触及数量、深度或 4 MiB 输出上限时严格返回 `incomplete = true`。
/// 命令超时/启动或解析失败返回 `None`。
pub(super) async fn wsl_find_summary_children(
    distribution: &str,
    user: &str,
    root_parent_native_id: &str,
    max_count: usize,
    max_depth: usize,
) -> Option<WslSummaryChildrenResult> {
    if !cfg!(windows)
        || !valid_native_id(root_parent_native_id)
        || !super::super::preferences::valid_distribution_name(distribution)
        || !valid_wsl_username(user)
    {
        return None;
    }
    if super::wsl_lifecycle::check_wsl_backoff(distribution).is_some() {
        return None;
    }
    let mut command =
        crate::wsl_python::build_wsl_python_command(&crate::wsl_python::WslPythonCommandOptions {
            distribution,
            user,
            cd: Some("~"),
            login_shell: false,
            python_args: &[],
            script_label: WSL_SUMMARY_CHILDREN_SCRIPT.label(),
            capture_stderr: true,
        });
    // 位置参数追加在 `-c <bootstrap>` 之后，保留 `sys.argv[1..=3] == (root_parent, max_count, max_depth)`。
    command.args([
        root_parent_native_id,
        &max_count.to_string(),
        &max_depth.to_string(),
    ]);
    let child = command.spawn().ok()?;
    const MAX_ERR_BYTES: usize = 16 * 1024;
    let stdin_payload = WSL_SUMMARY_CHILDREN_SCRIPT.encode_payload(b"");
    let output = match crate::wsl_python::run_child_with_stdin(
        child,
        stdin_payload,
        std::time::Duration::from_secs(6),
        WSL_SUMMARY_CHILDREN_MAX_BYTES,
        MAX_ERR_BYTES,
    )
    .await
    {
        Ok(output) => output,
        Err(crate::wsl_python::RunError::StdoutLimitExceeded { limit }) => {
            return Some(WslSummaryChildrenResult {
                tree: BTreeMap::new(),
                incomplete: true,
                incomplete_reason: Some(format!(
                    "WSL 摘要库子智能体输出超过 {} MiB 安全上限，Workflow 子智能体列表未完整显示",
                    (limit / (1024 * 1024)).max(1)
                )),
            });
        }
        Err(_) => return None,
    };
    let status = output.status;
    let out_buf = output.stdout;
    let err_buf = output.stderr;
    if !status.success() {
        if let Some(detail) = super::wsl_lifecycle::classify_and_record_wsl_output(
            distribution,
            status,
            &out_buf,
            &err_buf,
            false,
            |text| (!text.is_empty()).then(|| text.to_owned()),
        ) {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.local_store_wsl_error",
                json!({
                    "op": "subagent_tree",
                    "distribution": distribution,
                    "statusCode": status.code(),
                    "error": detail,
                }),
            );
        }
        return None;
    }
    super::wsl_lifecycle::record_wsl_success(distribution);
    parse_wsl_summary_children_output(&out_buf, max_count, max_depth)
}

pub(super) fn valid_wsl_username(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 64
        && !user.starts_with('-')
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

/// WSL 内纯只读发现 Antigravity 原生顶层会话：
/// 在目标发行版与用户内经无窗口轻量只读 `python3` 查询 `~/.gemini/` 下 CLI、桌面 App、IDE 三个产品目录的
/// `conversation_summaries.db`（归属规则与 `discover_local_sessions` 一致，两处必须同步修改），
/// 避免 Windows 跨 9P 直接打开 WAL SQLite，同时绝不启动 `agy acp`、不拉起 MCP、不触碰凭据或网络；
/// 原始 `workspaceUris` 与 `lastModifiedTime` 回传给 Rust 统一解析，并对 stdout/stderr 实施有界读取防 OOM；
/// 单个产品目录读取失败只记入 `errors`，其余目录的会话照常返回。
pub(crate) async fn discover_wsl_sessions(
    distribution: &str,
    user: &str,
) -> anyhow::Result<DiscoveryOutcome> {
    anyhow::ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
    anyhow::ensure!(
        super::super::preferences::valid_distribution_name(distribution)
            && valid_wsl_username(user),
        "Antigravity WSL 配置无效"
    );
    if let Some((remaining, last_err)) = super::wsl_lifecycle::check_wsl_backoff(distribution) {
        anyhow::bail!(
            "{}",
            super::wsl_lifecycle::format_wsl_backoff_error(distribution, remaining, &last_err)
        );
    }
    let mut command =
        crate::wsl_python::build_wsl_python_command(&crate::wsl_python::WslPythonCommandOptions {
            distribution,
            user,
            cd: Some("~"),
            login_shell: false,
            python_args: &[],
            script_label: WSL_DISCOVER_SCRIPT.label(),
            capture_stderr: true,
        });
    let child = command.spawn()?;
    let stdin_payload = WSL_DISCOVER_SCRIPT.encode_payload(b"");
    let output = match crate::wsl_python::run_child_with_stdin(
        child,
        stdin_payload,
        std::time::Duration::from_secs(8),
        MAX_DISCOVERY_STDOUT_BYTES,
        MAX_DISCOVERY_STDERR_BYTES,
    )
    .await
    {
        Ok(out) => out,
        Err(crate::wsl_python::RunError::Timeout(_)) => {
            anyhow::bail!("WSL Antigravity 只读会话发现超时");
        }
        Err(crate::wsl_python::RunError::StdoutLimitExceeded { .. }) => {
            anyhow::bail!("WSL Antigravity 只读会话发现输出超过 4 MiB 上限");
        }
        Err(crate::wsl_python::RunError::Io(err)) => {
            return Err(err.into());
        }
    };
    let status = output.status;
    let out_buf = output.stdout;
    let err_buf = output.stderr;
    if !status.success() {
        let wsl_err = super::wsl_lifecycle::extract_wsl_system_error(&out_buf, &err_buf);
        let stderr_text = super::wsl_lifecycle::decode_wsl_output(&err_buf);
        let stdout_text = super::wsl_lifecycle::decode_wsl_output(&out_buf);
        let is_wsl_sys = wsl_err.is_some()
            || super::wsl_lifecycle::is_wsl_service_resource_error(&stdout_text, status.code())
            || super::wsl_lifecycle::is_wsl_service_resource_error(&stderr_text, status.code());
        let detail = wsl_err
            .or_else(|| (!stderr_text.is_empty()).then(|| stderr_text.chars().take(240).collect()))
            .or_else(|| (!stdout_text.is_empty()).then(|| stdout_text.chars().take(240).collect()))
            .unwrap_or_else(|| format!("退出状态 {status}"));
        if is_wsl_sys {
            super::wsl_lifecycle::record_wsl_system_failure(distribution, &detail);
            anyhow::bail!("WSL Antigravity 只读会话发现失败（WSL 系统异常）：{detail}");
        }
        super::wsl_lifecycle::record_wsl_success(distribution);
        anyhow::bail!("WSL Antigravity 只读会话发现失败：{detail}");
    }
    super::wsl_lifecycle::record_wsl_success(distribution);
    let parsed: Value = serde_json::from_slice(&out_buf)?;
    let raw_rows: Vec<Value> = parsed["sessions"].as_array().cloned().unwrap_or_default();
    let errors: Vec<String> = parsed["errors"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let mut sessions = Vec::with_capacity(raw_rows.len());
    for row in raw_rows {
        let Some(cid) = row["sessionId"].as_str().filter(|id| valid_native_id(id)) else {
            continue;
        };
        let title = truncate_chars(
            row["title"].as_str().unwrap_or(""),
            MAX_DISCOVERY_TITLE_CHARS,
        );
        let raw_uris = row["workspaceUris"].as_str().unwrap_or("");
        let raw_lmt = row["lastModifiedTime"].as_str().unwrap_or("");
        sessions.push(json!({
            "sessionId": cid,
            "cwd": extract_workspace_cwd(raw_uris, true),
            "title": title,
            "updatedAt": normalize_summary_timestamp(raw_lmt),
        }));
    }
    Ok(DiscoveryOutcome {
        sessions: merge_discovery_entries(sessions),
        errors,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TranscriptProbe {
    Found(PathBuf, u64, u64),
    NotFound,
    TooLarge,
}

#[derive(Debug)]
pub(crate) enum SubagentTranscriptRead {
    Ok(LocalTranscript),
    NotFound,
    TooLarge,
    IoError,
}

/// 探测某原生会话 ID 对应的本地 JSONL 转录文件状态，区分不存在与超过 32 MiB 上限。
pub(crate) fn probe_local_transcript_file(gemini_root: &Path, native_id: &str) -> TranscriptProbe {
    if let Some((path, mtime_ms, len)) =
        find_transcript_file(gemini_root, native_id, Some(MAX_TRANSCRIPT_BYTES))
    {
        return TranscriptProbe::Found(path, mtime_ms, len);
    }
    if find_transcript_file(gemini_root, native_id, None).is_some() {
        return TranscriptProbe::TooLarge;
    }
    TranscriptProbe::NotFound
}

/// 查找某原生会话 ID 对应的本地 JSONL 转录文件（优先完整版 `transcript_full.jsonl`，超限时回退紧凑版）。
pub(crate) fn find_local_transcript_file(
    gemini_root: &Path,
    native_id: &str,
) -> Option<(PathBuf, u64, u64)> {
    find_transcript_file(gemini_root, native_id, Some(MAX_TRANSCRIPT_BYTES))
}

pub(super) fn find_metrics_transcript_file(
    gemini_root: &Path,
    native_id: &str,
) -> Option<(PathBuf, u64, u64)> {
    // 统计采用有界尾读，不因完整历史超过 32 MiB 就停止更新。
    find_transcript_file(gemini_root, native_id, None)
}

/// 尾部只读核对结果：供 Antigravity 空闲态被动唤醒（Reactive Wakeup）判断当前轮段是否已自然结束。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TranscriptTailState {
    /// 末条有效记录为 `PLANNER_RESPONSE(status="DONE")` 且无 `tool_calls`，表示模型已交出控制权。
    IdleYielded,
    /// 末条有效记录仍在执行、等待工具/系统回执，或处于 `ERROR` / `ERROR_MESSAGE`（可能 4 秒重试中）。
    ActiveOrPending,
    /// 未找到转录文件、读取失败或单行超出有界尾读窗口。
    Unknown,
}

/// 本地原生转录尾部的可比对游标，用于确认当前观测到的 `PLANNER_RESPONSE(DONE)`
/// 严格推进于进入本次被动唤醒之前的旧终态，避免误把旧轮结果当成本次完成。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct TranscriptTailCursor {
    pub step_index: Option<u64>,
    pub file_len: u64,
    pub mtime_ms: u64,
    pub is_compact: bool,
    /// 为 true 时表示该游标仅来自 DB 持久化的 `local_transcript_mtime_ms/len`（与 `find_local_transcript_file` 同源），
    /// 只能与 `TranscriptTailSnapshot::canonical_mtime_ms/canonical_file_len` 同源比对，
    /// 绝不跨文件拿紧凑版 `transcript.jsonl` 的晚 1~2ms 修改时间与完整版 `transcript_full.jsonl` 水位比较。
    pub from_canonical_watermark: bool,
}

impl TranscriptTailCursor {
    pub(super) const fn from_canonical_watermark(mtime_ms: u64, file_len: u64) -> Self {
        Self {
            step_index: None,
            file_len,
            mtime_ms,
            is_compact: false,
            from_canonical_watermark: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct TranscriptTailSnapshot {
    pub state: TranscriptTailState,
    pub step_index: Option<u64>,
    pub file_len: u64,
    pub mtime_ms: u64,
    pub is_compact: bool,
    /// 与 `find_local_transcript_file`（优先 `<= MAX_TRANSCRIPT_BYTES` 的 `transcript_full.jsonl`，否则 `transcript.jsonl`）
    /// 同源的文件修改时间与长度，供重启后无内存尾游标时做同源比对。
    pub canonical_mtime_ms: Option<u64>,
    pub canonical_file_len: u64,
}

impl TranscriptTailSnapshot {
    pub(super) const fn unknown() -> Self {
        Self {
            state: TranscriptTailState::Unknown,
            step_index: None,
            file_len: 0,
            mtime_ms: 0,
            is_compact: true,
            canonical_mtime_ms: None,
            canonical_file_len: 0,
        }
    }

    pub(super) const fn cursor(&self) -> TranscriptTailCursor {
        TranscriptTailCursor {
            step_index: self.step_index,
            file_len: self.file_len,
            mtime_ms: self.mtime_ms,
            is_compact: self.is_compact,
            from_canonical_watermark: false,
        }
    }

    /// 核对当前 `IdleYielded` 尾快照是否严格推进于本次被动唤醒前的基线（Fail-Closed）：
    /// - 若基线来自 DB 持久化同源水位（`from_canonical_watermark`），仅与 `canonical_mtime_ms/len` 同源比对，
    ///   彻底消除双文件先后落盘 1~2ms 偏差导致的旧 `DONE` 误判；
    /// - 若基线来自真实尾快照，有 `step_index` 时要求严格递增，无 `step_index` 时仅在同文件下比对长度/修改时间，跨文件保守返回 `false`；
    /// - 无基线游标且为本机实例时，要求有效 `mtime_ms > 0` 且不早于唤醒起点（容忍 50ms 时钟粒度）；
    /// - 若两者皆无（如重启后从未同步过且尚无基线的 WSL 实例），保守返回 `false` 交由看门狗兜底，绝不误判旧 `DONE`。
    pub(super) fn is_advanced_past(
        &self,
        baseline: Option<TranscriptTailCursor>,
        local_started_at_ms: Option<u64>,
    ) -> bool {
        if self.state != TranscriptTailState::IdleYielded {
            return false;
        }
        if let Some(base) = baseline {
            if base.from_canonical_watermark {
                return self.canonical_mtime_ms.is_some_and(|cur_mtime| {
                    cur_mtime > base.mtime_ms
                        || (base.file_len > 0
                            && self.canonical_file_len > 0
                            && cur_mtime >= base.mtime_ms
                            && self.canonical_file_len != base.file_len)
                });
            }
            let progressed = match (self.step_index, base.step_index) {
                (Some(cur), Some(prev)) => cur > prev,
                _ if base.file_len > 0 && self.is_compact == base.is_compact => {
                    self.file_len != base.file_len || self.mtime_ms > base.mtime_ms
                }
                _ if self.is_compact == base.is_compact => self.mtime_ms > base.mtime_ms,
                _ => false,
            };
            return progressed;
        }
        if let Some(started_ms) = local_started_at_ms {
            return self.mtime_ms > 0 && self.mtime_ms.saturating_add(50) >= started_ms;
        }
        false
    }
}

enum SingleTailRead {
    Parsed {
        state: TranscriptTailState,
        step_index: Option<u64>,
        effective_len: u64,
        actual_mtime_ms: u64,
        actual_file_len: u64,
    },
    Oversized {
        actual_mtime_ms: u64,
    },
    EmptyOrUnreadable,
}

fn read_single_transcript_tail_file(path: &Path) -> SingleTailRead {
    const INITIAL_TAIL_WINDOW_BYTES: u64 = 256 * 1024;
    const MAX_TAIL_WINDOW_BYTES: u64 = 1024 * 1024;
    let Ok(mut file) = std::fs::File::open(path) else {
        return SingleTailRead::EmptyOrUnreadable;
    };
    let Ok(meta) = file.metadata() else {
        return SingleTailRead::EmptyOrUnreadable;
    };
    let actual_len = meta.len();
    if actual_len == 0 {
        return SingleTailRead::EmptyOrUnreadable;
    }
    let actual_mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut oversized_tail = false;
    let mut parsed_line: Option<(Vec<u8>, u64)> = None;
    for window in [INITIAL_TAIL_WINDOW_BYTES, MAX_TAIL_WINDOW_BYTES] {
        let start_offset = actual_len.saturating_sub(window);
        if std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(start_offset)).is_err() {
            break;
        }
        let mut buf = Vec::new();
        if std::io::Read::read_to_end(&mut file, &mut buf).is_err() || buf.is_empty() {
            break;
        }
        let effective_len = start_offset.saturating_add(buf.len() as u64);
        let slice = if start_offset > 0 {
            // 从非 0 偏移开始读取时跳过首段可能截断的残行，只解析完整行。
            match buf.iter().position(|&b| b == b'\n') {
                Some(pos) => &buf[pos + 1..],
                None => {
                    if window < MAX_TAIL_WINDOW_BYTES && actual_len > window {
                        continue;
                    }
                    oversized_tail = true;
                    break;
                }
            }
        } else {
            &buf[..]
        };
        let Some(last_line) = slice
            .rsplit(|&b| b == b'\n')
            .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
            .find(|line| !line.iter().all(|b| b.is_ascii_whitespace()))
        else {
            if start_offset > 0 && window < MAX_TAIL_WINDOW_BYTES && actual_len > window {
                continue;
            }
            if start_offset > 0 {
                oversized_tail = true;
            }
            break;
        };
        parsed_line = Some((last_line.to_vec(), effective_len));
        break;
    }
    let Some((last_line, effective_len)) = parsed_line else {
        if oversized_tail {
            return SingleTailRead::Oversized { actual_mtime_ms };
        }
        return SingleTailRead::EmptyOrUnreadable;
    };
    // 末行非完整 JSON 说明原生 CLI 正在半途落盘，保守按活跃中处理，不得跳过并误用上一条旧 DONE。
    let Ok(row) = serde_json::from_slice::<Value>(&last_line) else {
        return SingleTailRead::Parsed {
            state: TranscriptTailState::ActiveOrPending,
            step_index: None,
            effective_len,
            actual_mtime_ms,
            actual_file_len: actual_len,
        };
    };
    let row_type = row["type"].as_str().unwrap_or("");
    let status = row["status"].as_str().unwrap_or("");
    let has_tool_calls = row["tool_calls"]
        .as_array()
        .is_some_and(|calls| !calls.is_empty());
    // agy 1.5.22 起被取消/中断的步骤正式写入 transcript[_full].jsonl；
    // 末行为 PLANNER_RESPONSE(DONE, 无工具) 或被明确取消/中断的 PLANNER_RESPONSE/USER_INPUT 时视为已交回空闲，
    // 而单条 GENERIC(CANCELED) 仍保守按 ActiveOrPending 处理（防止拒绝单个工具后模型继续回复时提前结束被动唤醒）。
    let state = if (row_type == "PLANNER_RESPONSE" && status == "DONE" && !has_tool_calls)
        || (matches!(row_type, "PLANNER_RESPONSE" | "USER_INPUT")
            && is_canceled_step_status(status))
    {
        TranscriptTailState::IdleYielded
    } else {
        TranscriptTailState::ActiveOrPending
    };
    SingleTailRead::Parsed {
        state,
        step_index: row["step_index"].as_u64(),
        effective_len,
        actual_mtime_ms,
        actual_file_len: actual_len,
    }
}

/// O(1) 有界尾读原生转录（默认 256 KiB，单行超窗时最多扩大一次至 1 MiB），
/// 优先检查最新修改的转录（同时间戳优先紧凑版 `transcript.jsonl`，并在同毫秒存在对端文件时联合核验避免误读旧 `DONE`）；
/// 打开文件后以句柄自身 `metadata()` 计算偏移消除 TOCTOU，且最新文件单行超上限时绝不回退到更旧时间戳文件。
pub(super) fn read_local_transcript_tail_snapshot(
    gemini_root: &Path,
    native_id: &str,
) -> TranscriptTailSnapshot {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return TranscriptTailSnapshot::unknown();
    }
    let mut candidates: Vec<(PathBuf, u64, bool)> = Vec::new();
    // 优先按与 `find_local_transcript_file` 一致的 `<= MAX_TRANSCRIPT_BYTES` 规则记录同源规范文件水位；
    // 当该会话所有转录文件均已越过 32 MiB 上限时，回退到同源无上限文件（`find_metrics_transcript_file` 规则），
    // 防止早先 `<= 32 MiB` 留下的 `from_canonical_watermark` 基线在文件越过 32 MiB 后永久锁死 `dirty_since_sync`。
    let mut canonical_within_limit: Option<(PathBuf, u64, u64)> = None;
    let mut canonical_any: Option<(PathBuf, u64, u64)> = None;
    for dir in PRODUCT_DATA_DIRS {
        let mut dir_within_limit_found = false;
        let mut dir_any_found = false;
        for (filename, is_compact) in [("transcript_full.jsonl", false), ("transcript.jsonl", true)]
        {
            let Some((candidate, meta)) = safe_descendant_path(
                gemini_root,
                &[
                    dir,
                    "brain",
                    native_id,
                    ".system_generated",
                    "logs",
                    filename,
                ],
            ) else {
                continue;
            };
            let file_len = meta.len();
            if !meta.is_file() || file_len == 0 {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            if !dir_any_found {
                dir_any_found = true;
                if canonical_any
                    .as_ref()
                    .is_none_or(|(_, prev_mtime, _)| mtime_ms > *prev_mtime)
                {
                    canonical_any = Some((candidate.clone(), mtime_ms, file_len));
                }
            }
            if !dir_within_limit_found && file_len <= MAX_TRANSCRIPT_BYTES {
                dir_within_limit_found = true;
                if canonical_within_limit
                    .as_ref()
                    .is_none_or(|(_, prev_mtime, _)| mtime_ms > *prev_mtime)
                {
                    canonical_within_limit = Some((candidate.clone(), mtime_ms, file_len));
                }
            }
            candidates.push((candidate, mtime_ms, is_compact));
        }
    }
    let canonical = canonical_within_limit.or(canonical_any);
    let canonical_path = canonical.as_ref().map(|(p, _, _)| p.clone());
    let mut canonical_mtime_ms = canonical.as_ref().map(|(_, m, _)| *m);
    let mut canonical_file_len = canonical.as_ref().map_or(0, |(_, _, l)| *l);
    // 优先核对最新修改的转录；时间相同时优先紧凑版。
    candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    if let Some(((path, _, is_compact), peers)) = candidates.split_first() {
        match read_single_transcript_tail_file(path) {
            SingleTailRead::EmptyOrUnreadable | SingleTailRead::Oversized { .. } => {
                // 最新（或同毫秒优先）的候选非空转录文件不可读、仅空白或末行超 1 MiB 无法确认状态，
                // 必须直接 Fail-Closed 返回 Unknown，绝不回退或把其预扫的新 canonical 水位嫁接到旧对端文件上。
                return TranscriptTailSnapshot::unknown();
            }
            SingleTailRead::Parsed {
                state,
                step_index,
                effective_len,
                actual_mtime_ms,
                actual_file_len,
            } => {
                if canonical_path.as_deref() == Some(path.as_path()) {
                    canonical_mtime_ms = Some(actual_mtime_ms);
                    canonical_file_len = actual_file_len;
                }
                let mut best = TranscriptTailSnapshot {
                    state,
                    step_index,
                    file_len: effective_len,
                    mtime_ms: actual_mtime_ms,
                    is_compact: *is_compact,
                    canonical_mtime_ms,
                    canonical_file_len,
                };
                // 同毫秒下若另一个转录文件已推进到 `ActiveOrPending`（新轮刚开始落盘）、超 1 MiB 无法确认、
                // 或更高 `step_index` / 更晚 `mtime_ms`，不得被仍停留旧轮的同毫秒 `transcript.jsonl` 遮蔽。
                if best.state == TranscriptTailState::IdleYielded {
                    for (peer_path, peer_stat_mtime, peer_is_compact) in peers {
                        if *peer_stat_mtime < best.mtime_ms {
                            continue;
                        }
                        match read_single_transcript_tail_file(peer_path) {
                            SingleTailRead::Parsed {
                                state: peer_state,
                                step_index: peer_step,
                                effective_len: peer_eff_len,
                                actual_mtime_ms: peer_mtime,
                                actual_file_len: peer_file_len,
                            } => {
                                if canonical_path.as_deref() == Some(peer_path.as_path()) {
                                    canonical_mtime_ms = Some(peer_mtime);
                                    canonical_file_len = peer_file_len;
                                    best.canonical_mtime_ms = canonical_mtime_ms;
                                    best.canonical_file_len = canonical_file_len;
                                }
                                if peer_state == TranscriptTailState::ActiveOrPending {
                                    return TranscriptTailSnapshot {
                                        state: TranscriptTailState::ActiveOrPending,
                                        step_index: peer_step,
                                        file_len: peer_eff_len,
                                        mtime_ms: peer_mtime,
                                        is_compact: *peer_is_compact,
                                        canonical_mtime_ms,
                                        canonical_file_len,
                                    };
                                }
                                if peer_state == TranscriptTailState::IdleYielded
                                    && (matches!((peer_step, best.step_index), (Some(p), Some(b)) if p > b)
                                        || peer_mtime > best.mtime_ms)
                                {
                                    best = TranscriptTailSnapshot {
                                        state: peer_state,
                                        step_index: peer_step,
                                        file_len: peer_eff_len,
                                        mtime_ms: peer_mtime,
                                        is_compact: *peer_is_compact,
                                        canonical_mtime_ms,
                                        canonical_file_len,
                                    };
                                }
                            }
                            SingleTailRead::Oversized {
                                actual_mtime_ms: peer_mtime,
                                ..
                            } => {
                                // 同毫秒或更晚的对端文件单行超 1 MiB 无法确认状态，直接 Fail-Closed 返回 Unknown，
                                // 绝不把超限对端的新 canonical 水位覆写到旧 `IdleYielded` 快照上造成 Fail-Open。
                                if peer_mtime >= best.mtime_ms {
                                    return TranscriptTailSnapshot::unknown();
                                }
                            }
                            SingleTailRead::EmptyOrUnreadable => {
                                // 同毫秒或更晚的对端文件突然不可读/截断/仅空白，直接 Fail-Closed 返回 Unknown，
                                // 绝不携带该对端的预扫新 canonical 水位返回旧 IdleYielded。
                                return TranscriptTailSnapshot::unknown();
                            }
                        }
                    }
                }
                return best;
            }
        }
    }
    TranscriptTailSnapshot::unknown()
}

/// 严格核实 `gemini_root` 当前实际可达、非符号链接且对应 `native_id` 在所有官方产品目录下确实不存在转录文件。
/// 当根目录不可达（如 WSL 停机、`\\wsl.localhost` 瞬时不可用、9P I/O 错）或路径经符号链接/Junction 时返回 `false`（Fail-Closed）。
pub(super) fn confirm_transcript_absent(gemini_root: &Path, native_id: &str) -> bool {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return false;
    }
    let Ok(root_meta) = std::fs::symlink_metadata(gemini_root) else {
        return false;
    };
    if !root_meta.is_dir() || elves_core::is_link_metadata(&root_meta) {
        return false;
    }
    if std::fs::canonicalize(gemini_root).is_err() || std::fs::read_dir(gemini_root).is_err() {
        return false;
    }
    for dir in PRODUCT_DATA_DIRS {
        let mut current = gemini_root.to_path_buf();
        let mut dir_missing = false;
        for part in [dir, "brain", native_id, ".system_generated", "logs"] {
            current.push(part);
            match std::fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if elves_core::is_link_metadata(&meta) {
                        return false;
                    }
                    if !meta.is_dir() {
                        dir_missing = true;
                        break;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    dir_missing = true;
                    break;
                }
                Err(_) => return false,
            }
        }
        if dir_missing {
            continue;
        }
        for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
            let candidate = current.join(filename);
            match std::fs::symlink_metadata(&candidate) {
                Ok(meta) => {
                    if elves_core::is_link_metadata(&meta) || meta.is_file() {
                        return false;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return false,
            }
        }
    }
    true
}

#[cfg(test)]
pub(super) fn read_local_transcript_tail_state(
    gemini_root: &Path,
    native_id: &str,
) -> TranscriptTailState {
    read_local_transcript_tail_snapshot(gemini_root, native_id).state
}

fn find_transcript_file(
    gemini_root: &Path,
    native_id: &str,
    max_bytes: Option<u64>,
) -> Option<(PathBuf, u64, u64)> {
    find_transcript_file_checked(gemini_root, native_id, max_bytes, false)
        .ok()
        .flatten()
}

/// 统计采集必须区分没有源文件与权限/IO 失败；不能在无声降级后采信旧托管累计。
pub(super) fn find_metrics_transcript_file_checked(
    root: &Path,
    native_id: &str,
) -> std::io::Result<Option<(PathBuf, u64, u64)>> {
    find_transcript_file_checked(root, native_id, None, true)
}

fn find_transcript_file_checked(
    gemini_root: &Path,
    native_id: &str,
    max_bytes: Option<u64>,
    report_errors: bool,
) -> std::io::Result<Option<(PathBuf, u64, u64)>> {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return Ok(None);
    }
    let mut best: Option<(PathBuf, u64, u64)> = None;
    let mut first_err: Option<std::io::Error> = None;
    let mut transient_io_err: Option<std::io::Error> = None;
    for dir in PRODUCT_DATA_DIRS {
        for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
            let candidate = safe_descendant_path_checked(
                gemini_root,
                &[
                    dir,
                    "brain",
                    native_id,
                    ".system_generated",
                    "logs",
                    filename,
                ],
            );
            let Some((candidate, meta)) = (match candidate {
                Ok(candidate) => candidate,
                Err(error) => {
                    // 单个产品目录权限错误不得阻断后续产品目录（如 antigravity-cli）的查找；
                    // 但非权限类瞬时 I/O 错误在 report_errors=true 时必须保留上报，避免静默降级到旧目录陈旧副本。
                    if report_errors {
                        if error.kind() != std::io::ErrorKind::PermissionDenied
                            && transient_io_err.is_none()
                        {
                            transient_io_err =
                                Some(std::io::Error::new(error.kind(), error.to_string()));
                        }
                        if first_err.is_none() {
                            first_err = Some(error);
                        }
                    }
                    continue;
                }
            }) else {
                continue;
            };
            if !meta.is_file() || meta.len() == 0 {
                continue;
            }
            if max_bytes.is_some_and(|limit| meta.len() > limit) {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            if best
                .as_ref()
                .is_none_or(|(_, prev_mtime, _)| mtime_ms > *prev_mtime)
            {
                best = Some((candidate, mtime_ms, meta.len()));
            }
            // 同目录下优先选 transcript_full.jsonl，命中即不再降级读紧凑版。
            break;
        }
    }
    if let Some(err) = transient_io_err {
        return Err(err);
    }
    if best.is_none()
        && let Some(err) = first_err
    {
        return Err(err);
    }
    Ok(best)
}

pub(crate) enum LocalTranscriptRead {
    Ok(LocalTranscript),
    NotFound,
    TooLarge,
    Unreadable,
}

/// 区分“文件不存在 / 超过 32 MiB 上限 / 解析或 IO 失败”的受控本地转录读取，
/// 供在线维护路径在改动内存与数据库前预读核验，防止损坏或超限文件清空已有会话正文。
pub(crate) fn read_local_transcript_checked(
    gemini_root: &Path,
    native_id: &str,
) -> LocalTranscriptRead {
    let (path, mtime_ms, file_len) = match probe_local_transcript_file(gemini_root, native_id) {
        TranscriptProbe::Found(path, mtime_ms, file_len) => (path, mtime_ms, file_len),
        TranscriptProbe::NotFound => return LocalTranscriptRead::NotFound,
        TranscriptProbe::TooLarge => return LocalTranscriptRead::TooLarge,
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return LocalTranscriptRead::Unreadable;
    };
    let mut parsed = parse_transcript_jsonl(&text, native_id);
    if parsed.turns.is_empty() {
        return LocalTranscriptRead::Unreadable;
    }
    parsed.mtime_ms = mtime_ms;
    parsed.file_len = file_len;
    LocalTranscriptRead::Ok(parsed)
}

/// 直接读取本地 Antigravity JSONL 转录并投影为 Elves 轮次列表（仅只读本地文件，不阻塞于 ACP 冷启动）。
pub(crate) fn read_local_transcript(
    gemini_root: &Path,
    native_id: &str,
) -> Option<LocalTranscript> {
    match read_local_transcript_checked(gemini_root, native_id) {
        LocalTranscriptRead::Ok(parsed) => Some(parsed),
        _ => None,
    }
}

/// 只读扫描指定 Antigravity 实例本地数据目录下的原生转录候选列表（按修改时间倒序，最多返回 `limit` 条），
/// 供 `/admin/diagnostics` 的 `inspectThread` 比对当前绑定与磁盘完整轨迹；绝不读取任何凭据文件。
/// 与 `find_transcript_file` 统一受 32 MiB 大小限制、逐级防符号链接/Junction 校验与目录项扫描上限保护。
pub(crate) fn list_local_transcript_candidates(gemini_root: &Path, limit: usize) -> Vec<Value> {
    if !gemini_root.is_absolute() || limit == 0 {
        return Vec::new();
    }
    let mut by_id: std::collections::HashMap<String, (u64, u64, &'static str, PathBuf)> =
        std::collections::HashMap::new();
    let mut scanned = 0usize;
    'dirs: for dir in PRODUCT_DATA_DIRS {
        let Some((brain_dir, brain_meta)) = safe_descendant_path(gemini_root, &[dir, "brain"])
        else {
            continue;
        };
        if !brain_meta.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&brain_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            scanned += 1;
            if scanned > MAX_CANDIDATE_SCAN_ENTRIES {
                break 'dirs;
            }
            let Ok(entry_meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if elves_core::is_link_metadata(&entry_meta) || !entry_meta.is_dir() {
                continue;
            }
            let Some(native_id) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !valid_native_id(&native_id) {
                continue;
            }
            for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
                let Some((candidate, meta)) = safe_descendant_path(
                    gemini_root,
                    &[
                        dir,
                        "brain",
                        &native_id,
                        ".system_generated",
                        "logs",
                        filename,
                    ],
                ) else {
                    continue;
                };
                if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_TRANSCRIPT_BYTES {
                    continue;
                }
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let replace = by_id
                    .get(&native_id)
                    .is_none_or(|(prev_mtime, _, _, _)| mtime_ms > *prev_mtime);
                if replace {
                    by_id.insert(native_id.clone(), (mtime_ms, meta.len(), dir, candidate));
                }
                break;
            }
        }
    }
    let mut rows: Vec<(String, u64, u64, &'static str, PathBuf)> = by_id
        .into_iter()
        .map(|(id, (mtime, len, dir, path))| (id, mtime, len, dir, path))
        .collect();
    rows.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.cmp(&b.0))
    });
    rows.truncate(limit);
    rows.into_iter()
        .map(|(native_id, mtime_ms, file_len, app_data_dir, path)| {
            json!({
                "nativeId": native_id,
                "appDataDir": app_data_dir,
                "transcriptPath": path.display().to_string(),
                "fileLen": file_len,
                "mtimeMs": mtime_ms,
            })
        })
        .collect()
}

/// 直接读取本地 Antigravity 子智能体 JSONL 转录并保留精确失败原因（不存在 / 超限 / IO 错误）。
pub(crate) fn read_subagent_local_transcript_checked(
    gemini_root: &Path,
    child_native_id: &str,
    parent_native_id: &str,
) -> SubagentTranscriptRead {
    let (path, mtime_ms, file_len) = match probe_local_transcript_file(gemini_root, child_native_id)
    {
        TranscriptProbe::Found(path, mtime_ms, file_len) => (path, mtime_ms, file_len),
        TranscriptProbe::NotFound => return SubagentTranscriptRead::NotFound,
        TranscriptProbe::TooLarge => return SubagentTranscriptRead::TooLarge,
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => return SubagentTranscriptRead::IoError,
    };
    let mut parsed =
        parse_transcript_jsonl_internal(&text, child_native_id, Some(parent_native_id));
    parsed.mtime_ms = mtime_ms;
    parsed.file_len = file_len;
    SubagentTranscriptRead::Ok(parsed)
}

/// 直接读取本地 Antigravity 子智能体 JSONL 转录：除常规步骤外，将父会话发来的原生 `<SYSTEM_MESSAGE>`
/// 派发指令与后续消息投影为只读用户轮次，便于在子智能体详情页完整回看任务上下文。
#[cfg(test)]
pub(crate) fn read_subagent_local_transcript(
    gemini_root: &Path,
    child_native_id: &str,
    parent_native_id: &str,
) -> Option<LocalTranscript> {
    match read_subagent_local_transcript_checked(gemini_root, child_native_id, parent_native_id) {
        SubagentTranscriptRead::Ok(parsed) => Some(parsed),
        _ => None,
    }
}

mod extensions;
mod occupancy;
pub(super) use occupancy::safe_descendant_path_strict;
mod transcript_parser;
pub(crate) use extensions::*;
pub(crate) use occupancy::*;
pub(crate) use transcript_parser::*;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod r43_p09_local_store_tests {
    use super::*;

    #[test]
    fn has_any_safe_descendant_file_table_cases() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let conv_dir = root.join("antigravity-cli").join("conversations");
        let logs_dir = root
            .join("antigravity-cli")
            .join("brain")
            .join("cid-1")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&conv_dir).unwrap();
        std::fs::create_dir_all(&logs_dir).unwrap();
        std::fs::write(conv_dir.join("a.db"), b"db").unwrap();
        std::fs::write(conv_dir.join("b.pb"), b"pb").unwrap();
        std::fs::create_dir_all(conv_dir.join("dir_as_file.db")).unwrap();
        std::fs::write(logs_dir.join("transcript.jsonl"), b"{}\n").unwrap();

        struct Case<'a> {
            name: &'a str,
            base: &'a Path,
            dirs: &'a [&'a str],
            candidates: &'a [&'a str],
            expected: bool,
        }
        let cases = [
            Case {
                name: "first candidate file exists",
                base: root,
                dirs: &["antigravity-cli", "conversations"],
                candidates: &["a.db", "a.pb"],
                expected: true,
            },
            Case {
                name: "second candidate file exists",
                base: root,
                dirs: &["antigravity-cli", "conversations"],
                candidates: &["b.db", "b.pb"],
                expected: true,
            },
            Case {
                name: "nested brain logs transcript matches",
                base: root,
                dirs: &[
                    "antigravity-cli",
                    "brain",
                    "cid-1",
                    ".system_generated",
                    "logs",
                ],
                candidates: &["transcript_full.jsonl", "transcript.jsonl"],
                expected: true,
            },
            Case {
                name: "missing candidates return false",
                base: root,
                dirs: &["antigravity-cli", "conversations"],
                candidates: &["missing.db", "missing.pb"],
                expected: false,
            },
            Case {
                name: "directory matching candidate name is rejected",
                base: root,
                dirs: &["antigravity-cli", "conversations"],
                candidates: &["dir_as_file.db"],
                expected: false,
            },
            Case {
                name: "empty candidate list returns false",
                base: root,
                dirs: &["antigravity-cli", "conversations"],
                candidates: &[],
                expected: false,
            },
            Case {
                name: "path traversal component is rejected",
                base: root,
                dirs: &["antigravity-cli", "..", "antigravity-cli", "conversations"],
                candidates: &["a.db"],
                expected: false,
            },
            Case {
                name: "relative root is rejected",
                base: Path::new("relative-gemini-root"),
                dirs: &["antigravity-cli", "conversations"],
                candidates: &["a.db"],
                expected: false,
            },
        ];
        for case in cases {
            assert_eq!(
                has_any_safe_descendant_file(case.base, case.dirs, case.candidates),
                case.expected,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn inspect_summary_db_sidecars_table_cases() {
        enum Setup {
            None,
            EmptyWal,
            NonEmptyWal,
            EmptyShm,
            DirAsWal,
            DirAsShm,
        }
        let cases = [
            ("no sidecars", Setup::None, Some(false)),
            ("empty wal is inactive", Setup::EmptyWal, Some(false)),
            ("non-empty wal is active", Setup::NonEmptyWal, Some(true)),
            ("empty shm is active", Setup::EmptyShm, Some(true)),
            ("dir as wal is unsafe", Setup::DirAsWal, None),
            ("dir as shm is unsafe", Setup::DirAsShm, None),
        ];
        for (name, setup, expected) in cases {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            let prod_dir = root.join("antigravity-cli");
            std::fs::create_dir_all(&prod_dir).unwrap();
            let db_path = prod_dir.join("conversation_summaries.db");
            std::fs::write(&db_path, b"sqlite").unwrap();
            match setup {
                Setup::None => {}
                Setup::EmptyWal => {
                    std::fs::write(prod_dir.join("conversation_summaries.db-wal"), b"").unwrap();
                }
                Setup::NonEmptyWal => {
                    std::fs::write(prod_dir.join("conversation_summaries.db-wal"), b"wal").unwrap();
                }
                Setup::EmptyShm => {
                    std::fs::write(prod_dir.join("conversation_summaries.db-shm"), b"").unwrap();
                }
                Setup::DirAsWal => {
                    std::fs::create_dir_all(prod_dir.join("conversation_summaries.db-wal"))
                        .unwrap();
                }
                Setup::DirAsShm => {
                    std::fs::create_dir_all(prod_dir.join("conversation_summaries.db-shm"))
                        .unwrap();
                }
            }
            assert_eq!(
                inspect_summary_db_sidecars(root, &db_path, "antigravity-cli"),
                expected,
                "{name}"
            );
        }
    }
}
