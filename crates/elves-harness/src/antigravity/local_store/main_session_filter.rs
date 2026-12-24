//! Antigravity 原生只读会话发现的主会话准入过滤器（本机 Rust 侧单一真源）。
//!
//! 用户要求（2026-12-23）：Antigravity 会话扫描仅准入真实主会话，严禁把子智能体（`invoke_subagent`）、
//! 隐藏 `run_workflow` 工作会话、`/swarm` 成员 worker、无头单次命令行调用（`agy -p` / `--input-format stream-json`）、
//! `/btw` 侧边提问、Battle 对比分支及跨产品摘要库漏失父会话字段的副本识别为主会话；
//! 同时仅拦截新扫描的候选会话，不清理、不删除已经进入 `SavedStore` 的既有会话。
//!
//! 跨端一致性契约（AGY-002）：本模块的准入与排除规则必须与 `antigravity/wsl_discover.py` 完全一致，
//! 并由共享夹具 `scripts/fixtures/agy-discovery/cases.json` 双端回归守护。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;

use serde_json::{Value, json};

use super::{
    DISCOVERY_PRODUCTS, DiscoveryOutcome, MAX_DISCOVERY_TITLE_CHARS, extract_workspace_cwd,
    has_any_safe_descendant_file, inspect_summary_db_sidecars, merge_discovery_entries,
    normalize_summary_timestamp, safe_descendant_path, sql_value_to_i64, sql_value_to_string,
    sqlite_discovery_uri, truncate_chars, valid_native_id,
};

const MAX_EXCLUSION_SCAN_ROWS: usize = 20_000;
const MAX_CANDIDATE_SCAN_ROWS: usize = 2_000;
const PK_VERIFY_CHUNK_SIZE: usize = 400;
const MAX_RAW_SUMMARY_BYTES: usize = 8 * 1024 * 1024;
const MAX_SWARM_MEMBERS_BYTES: u64 = 256 * 1024;
const MAX_REGISTERED_CHILDREN_PER_ROOT: usize = 4_096;
const MAX_RAW_SUBAGENT_DIR_ENTRIES: usize = 8_192;
const MAX_BRAIN_ROOT_SCAN_ENTRIES: usize = 8_192;
const MAX_STEP0_PREFIX_BYTES: u64 = 64 * 1024;
const SYSTEM_DISPATCH_PREFIX: &str =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user.";

struct SummaryCandidate {
    cid: String,
    owner: &'static str,
    cwd: String,
    title: String,
    updated_at: String,
}

/// `raw_summary`（`CascadeTrajectorySummary` -> field 17 `CortexTrajectoryMetadata`）的主会话准入分类：
/// - `PermanentNonMain`：具有永久子会话/工具派生/Battle 分支/隐藏脚本属性，跨库无条件排除；
/// - `HiddenUntilResumed`：仅标记 `hide_from_conversation_list = true`（如无头 `agy -p` / `stream-json`），
///   默认排除；但若用户后续交互式 `agy --resume` 在更新的时间戳写入了显式可见的 `CortexTrajectoryMetadata`，允许恢复展示；
/// - `ExplicitVisibleMain`：携带 `CortexTrajectoryMetadata` 且未命中任何隐藏或非主会话标记；
/// - `Unknown`：缺少 `raw_summary` 或未携带 `CortexTrajectoryMetadata`（如精简表或旧同步副本）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RawSummaryClass {
    PermanentNonMain,
    HiddenUntilResumed,
    ExplicitVisibleMain,
    Unknown,
}

#[derive(Default)]
struct VisibilityTimeline {
    latest_hidden_ms: Option<i64>,
    latest_visible_ms: Option<i64>,
}

impl VisibilityTimeline {
    fn observe(&mut self, class: RawSummaryClass, ts_ms: i64) {
        match class {
            RawSummaryClass::HiddenUntilResumed => {
                self.latest_hidden_ms =
                    Some(self.latest_hidden_ms.map_or(ts_ms, |prev| prev.max(ts_ms)));
            }
            RawSummaryClass::ExplicitVisibleMain => {
                self.latest_visible_ms =
                    Some(self.latest_visible_ms.map_or(ts_ms, |prev| prev.max(ts_ms)));
            }
            RawSummaryClass::PermanentNonMain | RawSummaryClass::Unknown => {}
        }
    }

    fn is_currently_hidden(&self) -> bool {
        let Some(hidden_ms) = self.latest_hidden_ms else {
            return false;
        };
        match self.latest_visible_ms {
            Some(visible_ms) => visible_ms <= hidden_ms,
            None => true,
        }
    }
}

enum ProtoValue<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed,
}

fn read_proto_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    for _ in 0..10 {
        let byte = *buf.get(*pos)?;
        *pos += 1;
        if shift == 63 && byte > 1 {
            return None;
        }
        result |= u64::from(byte & 0x7F) << shift;
        if byte & 0x80 == 0 {
            return Some(result);
        }
        shift += 7;
    }
    None
}

fn next_proto_field<'a>(buf: &'a [u8], pos: &mut usize) -> Option<(u64, ProtoValue<'a>)> {
    if *pos >= buf.len() {
        return None;
    }
    let tag = read_proto_varint(buf, pos)?;
    let field_no = tag >> 3;
    let wire_type = tag & 0x07;
    if field_no == 0 {
        return None;
    }
    match wire_type {
        0 => Some((field_no, ProtoValue::Varint(read_proto_varint(buf, pos)?))),
        1 => {
            let end = pos.checked_add(8)?;
            if end > buf.len() {
                return None;
            }
            *pos = end;
            Some((field_no, ProtoValue::Fixed))
        }
        2 => {
            let len = usize::try_from(read_proto_varint(buf, pos)?).ok()?;
            let end = pos.checked_add(len)?;
            let slice = buf.get(*pos..end)?;
            *pos = end;
            Some((field_no, ProtoValue::Bytes(slice)))
        }
        5 => {
            let end = pos.checked_add(4)?;
            if end > buf.len() {
                return None;
            }
            *pos = end;
            Some((field_no, ProtoValue::Fixed))
        }
        _ => None,
    }
}

fn agent_script_marks_non_main(buf: &[u8]) -> bool {
    let mut pos = 0;
    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        if matches!(field_no, 10 | 12)
            && let ProtoValue::Varint(v) = val
            && v != 0
        {
            return true;
        }
    }
    false
}

fn classify_source_metadata(buf: &[u8]) -> RawSummaryClass {
    let mut pos = 0;
    let mut hide_list = false;
    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        match (field_no, val) {
            (1 | 2, ProtoValue::Bytes(_)) => return RawSummaryClass::PermanentNonMain,
            (9, ProtoValue::Varint(2)) => return RawSummaryClass::PermanentNonMain,
            (3, ProtoValue::Varint(v)) if v != 0 => hide_list = true,
            _ => {}
        }
    }
    if hide_list {
        RawSummaryClass::HiddenUntilResumed
    } else {
        RawSummaryClass::ExplicitVisibleMain
    }
}

fn classify_trajectory_metadata(buf: &[u8]) -> RawSummaryClass {
    let mut pos = 0;
    let mut hidden_until_resumed = false;
    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        match (field_no, val) {
            (4, ProtoValue::Bytes(sub)) if agent_script_marks_non_main(sub) => {
                return RawSummaryClass::PermanentNonMain;
            }
            (5, ProtoValue::Bytes(sub))
                if std::str::from_utf8(sub)
                    .ok()
                    .is_some_and(|s| !s.trim().is_empty()) =>
            {
                return RawSummaryClass::PermanentNonMain;
            }
            (12, ProtoValue::Bytes(sub)) => match classify_source_metadata(sub) {
                RawSummaryClass::PermanentNonMain => return RawSummaryClass::PermanentNonMain,
                RawSummaryClass::HiddenUntilResumed => hidden_until_resumed = true,
                RawSummaryClass::ExplicitVisibleMain | RawSummaryClass::Unknown => {}
            },
            (16, ProtoValue::Varint(v)) if v != 0 => return RawSummaryClass::PermanentNonMain,
            _ => {}
        }
    }
    if hidden_until_resumed {
        RawSummaryClass::HiddenUntilResumed
    } else {
        RawSummaryClass::ExplicitVisibleMain
    }
}

pub(crate) fn classify_raw_summary(raw_summary: &[u8]) -> RawSummaryClass {
    if raw_summary.is_empty() || raw_summary.len() > MAX_RAW_SUMMARY_BYTES {
        return RawSummaryClass::Unknown;
    }
    let mut pos = 0;
    let mut saw_metadata = false;
    let mut hidden_until_resumed = false;
    while let Some((field_no, val)) = next_proto_field(raw_summary, &mut pos) {
        if field_no == 17
            && let ProtoValue::Bytes(meta) = val
        {
            saw_metadata = true;
            match classify_trajectory_metadata(meta) {
                RawSummaryClass::PermanentNonMain => return RawSummaryClass::PermanentNonMain,
                RawSummaryClass::HiddenUntilResumed => hidden_until_resumed = true,
                RawSummaryClass::ExplicitVisibleMain | RawSummaryClass::Unknown => {}
            }
        }
    }
    if hidden_until_resumed {
        RawSummaryClass::HiddenUntilResumed
    } else if saw_metadata {
        RawSummaryClass::ExplicitVisibleMain
    } else {
        RawSummaryClass::Unknown
    }
}

pub(crate) fn raw_summary_marks_non_main_session(raw_summary: &[u8]) -> bool {
    matches!(
        classify_raw_summary(raw_summary),
        RawSummaryClass::PermanentNonMain | RawSummaryClass::HiddenUntilResumed
    )
}

fn parse_normalized_ts_ms(normalized_rfc3339: &str) -> i64 {
    if normalized_rfc3339.is_empty() {
        return 0;
    }
    chrono::DateTime::parse_from_rfc3339(normalized_rfc3339)
        .ok()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0)
}

fn sql_value_to_bool(val: rusqlite::types::ValueRef<'_>) -> bool {
    match val {
        rusqlite::types::ValueRef::Integer(i) => i != 0,
        rusqlite::types::ValueRef::Real(f) => f != 0.0,
        rusqlite::types::ValueRef::Text(bytes) => {
            let trimmed = String::from_utf8_lossy(bytes);
            let s = trimmed.trim();
            s.eq_ignore_ascii_case("true") || s.parse::<i64>().is_ok_and(|n| n != 0)
        }
        _ => false,
    }
}

fn open_readonly_summary_db(
    gemini_root: &Path,
    product: &'static str,
) -> anyhow::Result<Option<(rusqlite::Connection, HashSet<String>)>> {
    let Some((db_path, db_meta)) =
        safe_descendant_path(gemini_root, &[product, "conversation_summaries.db"])
    else {
        return Ok(None);
    };
    if !db_meta.is_file() {
        return Ok(None);
    }
    let Some(has_active_wal_or_shm) = inspect_summary_db_sidecars(gemini_root, &db_path, product)
    else {
        return Ok(None);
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
        return Ok(None);
    }
    let mut cols = HashSet::new();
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
        return Ok(None);
    }
    Ok(Some((conn, cols)))
}

fn killed_sql_predicate(killed_expr: &str) -> String {
    // 兼容 SQLite INTEGER(0/1)、BOOLEAN 与 TEXT('false'/'true'/'0'/'1'/'')，避免 TEXT 与整数 0 直接比较恒不等的亲和性陷阱。
    format!(
        "(CAST(COALESCE({killed_expr}, 0) AS INTEGER) != 0 OR LOWER(TRIM(CAST(COALESCE({killed_expr}, '') AS TEXT))) = 'true')"
    )
}

fn scan_product_summary_db(
    gemini_root: &Path,
    product: &'static str,
    conn: &rusqlite::Connection,
    cols: &HashSet<String>,
    excluded_ids: &mut HashSet<String>,
    visibility: &mut HashMap<String, VisibilityTimeline>,
) -> anyhow::Result<Vec<SummaryCandidate>> {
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
    let killed_expr = col_or("killed", "0");
    let app_dir_expr = col_or("app_data_dir", "''");
    let raw_summary_expr = col_or("raw_summary", "NULL");
    let is_killed_sql = killed_sql_predicate(killed_expr);

    if cols.contains("parent_conversation_id")
        || cols.contains("nesting_depth")
        || cols.contains("killed")
    {
        let excl_sql = format!(
            "SELECT conversation_id FROM conversation_summaries \
             WHERE TRIM(COALESCE({parent_expr}, '')) != '' \
                OR CAST(COALESCE({depth_expr}, 0) AS INTEGER) != 0 \
                OR {is_killed_sql} \
             ORDER BY {lmt_expr} DESC \
             LIMIT {MAX_EXCLUSION_SCAN_ROWS}"
        );
        let mut excl_stmt = conn.prepare(&excl_sql)?;
        let mut excl_rows = excl_stmt.query([])?;
        while let Some(row) = excl_rows.next()? {
            if let Ok(cid_ref) = row.get_ref(0) {
                let cid = sql_value_to_string(cid_ref);
                if valid_native_id(&cid) {
                    excluded_ids.insert(cid);
                }
            }
        }
    }

    let sql = format!(
        "SELECT conversation_id, {title_expr}, {preview_expr}, {step_expr}, {lmt_expr}, {uris_expr}, {app_dir_expr}, {raw_summary_expr} \
         FROM conversation_summaries \
         WHERE TRIM(COALESCE({parent_expr}, '')) = '' \
           AND CAST(COALESCE({depth_expr}, 0) AS INTEGER) = 0 \
           AND NOT {is_killed_sql} \
           AND (TRIM(COALESCE({title_expr}, '')) != '' OR TRIM(COALESCE({preview_expr}, '')) != '' OR CAST(COALESCE({step_expr}, 0) AS INTEGER) > 0) \
         ORDER BY {lmt_expr} DESC \
         LIMIT {MAX_CANDIDATE_SCAN_ROWS}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    let mut candidates = Vec::new();
    while let Some(row) = rows.next()? {
        let Ok(cid_ref) = row.get_ref(0) else {
            continue;
        };
        let cid = sql_value_to_string(cid_ref);
        if !valid_native_id(&cid) {
            continue;
        }
        let lmt = row.get_ref(4).map(sql_value_to_string).unwrap_or_default();
        let updated_at = normalize_summary_timestamp(&lmt);
        let ts_ms = parse_normalized_ts_ms(&updated_at);
        if let Ok(rusqlite::types::ValueRef::Blob(blob)) = row.get_ref(7) {
            let class = classify_raw_summary(blob);
            if class == RawSummaryClass::PermanentNonMain {
                excluded_ids.insert(cid);
                continue;
            }
            visibility
                .entry(cid.clone())
                .or_default()
                .observe(class, ts_ms);
            if class == RawSummaryClass::HiddenUntilResumed {
                continue;
            }
        }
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
        let workspace_uris = row.get_ref(5).map(sql_value_to_string).unwrap_or_default();
        candidates.push(SummaryCandidate {
            cid,
            owner,
            cwd: extract_workspace_cwd(&workspace_uris, false),
            title,
            updated_at,
        });
    }
    Ok(candidates)
}

/// 按主键 `conversation_id IN (...)` 对跨库候选集做 O(K log N) 精确点查，彻底消除大库 `LIMIT 2000` / `LIMIT 20000` 窗口外漏检。
fn verify_candidates_by_primary_key(
    conn: &rusqlite::Connection,
    cols: &HashSet<String>,
    candidate_ids: &[String],
    excluded_ids: &mut HashSet<String>,
    visibility: &mut HashMap<String, VisibilityTimeline>,
) {
    if candidate_ids.is_empty() {
        return;
    }
    let col_or = |name: &'static str, fallback: &'static str| -> &'static str {
        if cols.contains(name) { name } else { fallback }
    };
    let lmt_expr = col_or("last_modified_time", "''");
    let parent_expr = col_or("parent_conversation_id", "''");
    let depth_expr = col_or("nesting_depth", "0");
    let killed_expr = col_or("killed", "0");
    let raw_summary_expr = col_or("raw_summary", "NULL");
    for chunk in candidate_ids.chunks(PK_VERIFY_CHUNK_SIZE) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT conversation_id, {lmt_expr}, {parent_expr}, {depth_expr}, {killed_expr}, {raw_summary_expr} \
             FROM conversation_summaries WHERE conversation_id IN ({placeholders})"
        );
        let Ok(mut stmt) = conn.prepare(&sql) else {
            continue;
        };
        let Ok(mut rows) = stmt.query(rusqlite::params_from_iter(chunk.iter())) else {
            continue;
        };
        while let Ok(Some(row)) = rows.next() {
            let Ok(cid_ref) = row.get_ref(0) else {
                continue;
            };
            let cid = sql_value_to_string(cid_ref);
            if !valid_native_id(&cid) {
                continue;
            }
            let parent = row.get_ref(2).map(sql_value_to_string).unwrap_or_default();
            let depth = row.get_ref(3).map(sql_value_to_i64).unwrap_or(0);
            let killed = row.get_ref(4).is_ok_and(sql_value_to_bool);
            if !parent.trim().is_empty() || depth != 0 || killed {
                excluded_ids.insert(cid);
                continue;
            }
            if let Ok(rusqlite::types::ValueRef::Blob(blob)) = row.get_ref(5) {
                let class = classify_raw_summary(blob);
                if class == RawSummaryClass::PermanentNonMain {
                    excluded_ids.insert(cid);
                    continue;
                }
                let lmt = row.get_ref(1).map(sql_value_to_string).unwrap_or_default();
                let ts_ms = parse_normalized_ts_ms(&normalize_summary_timestamp(&lmt));
                visibility.entry(cid).or_default().observe(class, ts_ms);
            }
        }
    }
}

fn inspect_brain_root_children(
    gemini_root: &Path,
    product: &'static str,
    root_id: &str,
    excluded_ids: &mut HashSet<String>,
) {
    if let Some((subagents_dir, meta)) = safe_descendant_path(
        gemini_root,
        &[product, "brain", root_id, ".system_generated", "subagents"],
    ) && meta.is_dir()
        && let Ok(entries) = std::fs::read_dir(&subagents_dir)
    {
        let mut accepted_json = 0usize;
        for entry in entries.flatten().take(MAX_RAW_SUBAGENT_DIR_ENTRIES) {
            if accepted_json >= MAX_REGISTERED_CHILDREN_PER_ROOT {
                break;
            }
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            let Some(child_id) = name.strip_suffix(".json") else {
                continue;
            };
            if !valid_native_id(child_id) || child_id == root_id {
                continue;
            }
            if safe_descendant_path(
                gemini_root,
                &[
                    product,
                    "brain",
                    root_id,
                    ".system_generated",
                    "subagents",
                    name,
                ],
            )
            .is_some_and(|(_, child_meta)| child_meta.is_file())
            {
                accepted_json += 1;
                excluded_ids.insert(child_id.to_owned());
            }
        }
    }

    if let Some((members_path, meta)) = safe_descendant_path(
        gemini_root,
        &[
            product,
            "brain",
            root_id,
            ".system_generated",
            "swarm",
            "members.json",
        ],
    ) && meta.is_file()
        && meta.len() > 0
        && meta.len() <= MAX_SWARM_MEMBERS_BYTES
        && let Ok(raw) = std::fs::read_to_string(&members_path)
        && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
        && let Some(members) = parsed["members"].as_object()
    {
        for (member_name, member_val) in members {
            let is_coord_role = member_val["role"]
                .as_str()
                .is_some_and(|r| r.trim().eq_ignore_ascii_case("coordinator"));
            if member_name.trim().eq_ignore_ascii_case("coordinator") || is_coord_role {
                continue;
            }
            if let Some(worker_id) = member_val["conversation_id"].as_str().map(str::trim)
                && valid_native_id(worker_id)
                && worker_id != root_id
            {
                excluded_ids.insert(worker_id.to_owned());
            }
        }
    }
}

fn collect_brain_non_main_ids(
    gemini_root: &Path,
    candidates: &[SummaryCandidate],
    excluded_ids: &mut HashSet<String>,
) {
    if candidates.is_empty() {
        return;
    }
    let mut visited: HashSet<(&'static str, String)> = HashSet::new();
    for cand in candidates {
        if excluded_ids.contains(&cand.cid) {
            continue;
        }
        for product in DISCOVERY_PRODUCTS {
            if visited.insert((product, cand.cid.clone())) {
                inspect_brain_root_children(gemini_root, product, &cand.cid, excluded_ids);
            }
        }
    }
    let mut scanned = 0usize;
    'products: for product in DISCOVERY_PRODUCTS {
        let Some((brain_dir, meta)) = safe_descendant_path(gemini_root, &[product, "brain"]) else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&brain_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            scanned += 1;
            if scanned > MAX_BRAIN_ROOT_SCAN_ENTRIES {
                break 'products;
            }
            let Ok(entry_meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if elves_core::is_link_metadata(&entry_meta) || !entry_meta.is_dir() {
                continue;
            }
            let Some(root_id) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !valid_native_id(&root_id) || !visited.insert((product, root_id.clone())) {
                continue;
            }
            inspect_brain_root_children(gemini_root, product, &root_id, excluded_ids);
        }
    }
}

fn unwrap_optional_json_string(value: &Value) -> Option<String> {
    let raw = value.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.len() >= 2
        && raw.starts_with('"')
        && raw.ends_with('"')
        && let Ok(decoded) = serde_json::from_str::<String>(raw)
    {
        return Some(decoded);
    }
    Some(raw.to_owned())
}

/// 解析可能未在 64 KiB 处闭合的 JSON 字符串字面量前缀（从开引号之后的位置开始），
/// 返回 `(解码后的前 max_chars 个字符, 若字符串已正常闭合则返回闭引号后的位置)`。
fn decode_json_string_prefix(s: &str, mut idx: usize, max_chars: usize) -> (String, Option<usize>) {
    let bytes = s.as_bytes();
    let mut out = String::new();
    let mut count = 0usize;
    while idx < bytes.len() {
        let ch = s[idx..].chars().next().unwrap_or('\0');
        idx += ch.len_utf8();
        if ch == '"' {
            return (out, Some(idx));
        }
        let decoded = if ch == '\\' {
            if idx >= bytes.len() {
                return (out, None);
            }
            let esc = s[idx..].chars().next().unwrap_or('\0');
            idx += esc.len_utf8();
            match esc {
                '"' | '\\' | '/' => esc,
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                'b' => '\u{0008}',
                'f' => '\u{000C}',
                'u' => {
                    if idx + 4 > bytes.len() {
                        return (out, None);
                    }
                    let code = u32::from_str_radix(&s[idx..idx + 4], 16).unwrap_or(0xFFFD);
                    idx += 4;
                    char::from_u32(code).unwrap_or('\u{FFFD}')
                }
                other => other,
            }
        } else {
            ch
        };
        if count < max_chars {
            out.push(decoded);
            count += 1;
        }
    }
    (out, None)
}

/// 对超过 64 KiB 未闭合的首条 JSONL 对象执行仅限顶层（`depth == 1`）的键值流式扫描，
/// 杜绝用户超长提示词正文中提及 `<SYSTEM_MESSAGE>` 或 `"type": "SYSTEM_MESSAGE"` 时发生子串误判。
fn scan_truncated_top_level_step0(line: &str) -> Option<bool> {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('{') {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let mut idx = 1usize;
    let mut depth = 1usize;
    let mut expecting_key = true;
    let mut step_index: Option<u64> = None;
    let mut step_type: Option<String> = None;
    let mut source: Option<String> = None;
    let mut content_prefix: Option<String> = None;

    while idx < bytes.len() {
        let b = bytes[idx];
        if b.is_ascii_whitespace() {
            idx += 1;
            continue;
        }
        if depth == 1 && expecting_key {
            if b == b'}' {
                break;
            }
            if b == b',' {
                idx += 1;
                continue;
            }
            if b != b'"' {
                return None;
            }
            let (key, Some(after_key)) = decode_json_string_prefix(trimmed, idx + 1, 64) else {
                break;
            };
            idx = after_key;
            while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                idx += 1;
            }
            if idx >= bytes.len() || bytes[idx] != b':' {
                return None;
            }
            idx += 1;
            while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                idx += 1;
            }
            if idx >= bytes.len() {
                break;
            }
            match key.as_str() {
                "step_index" => {
                    let start = idx;
                    while idx < bytes.len() && (bytes[idx].is_ascii_digit() || bytes[idx] == b'-') {
                        idx += 1;
                    }
                    let num_str = &trimmed[start..idx];
                    let Ok(parsed_step) = num_str.parse::<i64>() else {
                        return Some(false);
                    };
                    if parsed_step != 0 {
                        return Some(false);
                    }
                    step_index = Some(0);
                    expecting_key = true;
                    continue;
                }
                "type" | "source" | "content" if bytes[idx] == b'"' => {
                    let (mut val_prefix, closed_at) =
                        decode_json_string_prefix(trimmed, idx + 1, 160);
                    if key == "content" && val_prefix.starts_with('"') {
                        let (unwrapped, _) = decode_json_string_prefix(&val_prefix, 1, 160);
                        if !unwrapped.is_empty() {
                            val_prefix = unwrapped;
                        }
                    }
                    match key.as_str() {
                        "type" => step_type = Some(val_prefix),
                        "source" => source = Some(val_prefix),
                        "content" => content_prefix = Some(val_prefix),
                        _ => {}
                    }
                    let Some(next_idx) = closed_at else {
                        break;
                    };
                    idx = next_idx;
                    expecting_key = true;
                    continue;
                }
                _ => {
                    expecting_key = false;
                    continue;
                }
            }
        }

        match b {
            b'"' => {
                let (_, Some(next_idx)) = decode_json_string_prefix(trimmed, idx + 1, 0) else {
                    break;
                };
                idx = next_idx;
            }
            b'{' | b'[' => {
                depth += 1;
                idx += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                idx += 1;
                if depth == 0 {
                    break;
                }
            }
            b',' if depth == 1 => {
                expecting_key = true;
                idx += 1;
            }
            _ => {
                idx += 1;
            }
        }
    }

    if step_index.unwrap_or(0) != 0 {
        return Some(false);
    }
    let is_sys = step_type.as_deref() == Some("SYSTEM_MESSAGE")
        || source.as_deref() == Some("SYSTEM")
        || content_prefix
            .as_deref()
            .is_some_and(|c| c.trim_start().starts_with(SYSTEM_DISPATCH_PREFIX));
    if is_sys {
        Some(true)
    } else if step_type.is_some() || source.is_some() || content_prefix.is_some() {
        Some(false)
    } else {
        None
    }
}

fn classify_first_transcript_line(path: &Path) -> Option<bool> {
    let file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::new();
    if file
        .take(MAX_STEP0_PREFIX_BYTES)
        .read_to_end(&mut buf)
        .is_err()
        || buf.is_empty()
    {
        return None;
    }
    let text = String::from_utf8_lossy(&buf);
    let first_line = text
        .lines()
        .map(|line| line.trim_start_matches('\u{feff}').trim())
        .find(|line| !line.is_empty())?;
    if let Ok(record) = serde_json::from_str::<Value>(first_line) {
        if !record.is_object() {
            return None;
        }
        let step_idx = match record.get("step_index") {
            None => 0,
            Some(v) if v.is_null() => 0,
            Some(v) => match v.as_u64() {
                Some(n) => n,
                None => return Some(false),
            },
        };
        if step_idx != 0 {
            return Some(false);
        }
        if record["type"].as_str() == Some("SYSTEM_MESSAGE")
            || record["source"].as_str() == Some("SYSTEM")
        {
            return Some(true);
        }
        return Some(
            unwrap_optional_json_string(&record["content"])
                .is_some_and(|content| content.trim_start().starts_with(SYSTEM_DISPATCH_PREFIX)),
        );
    }
    scan_truncated_top_level_step0(first_line)
}

fn candidate_transcript_starts_with_system_dispatch(
    gemini_root: &Path,
    owner: &'static str,
    cid: &str,
) -> bool {
    let ordered_dirs = std::iter::once(owner).chain(
        DISCOVERY_PRODUCTS
            .iter()
            .copied()
            .filter(move |dir| *dir != owner),
    );
    for dir in ordered_dirs {
        for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
            if let Some((path, meta)) = safe_descendant_path(
                gemini_root,
                &[dir, "brain", cid, ".system_generated", "logs", filename],
            ) && meta.is_file()
                && meta.len() > 0
                && let Some(is_sys) = classify_first_transcript_line(&path)
            {
                return is_sys;
            }
        }
    }
    false
}

pub(crate) fn discover_local_main_sessions(gemini_root: &Path) -> anyhow::Result<DiscoveryOutcome> {
    let mut outcome = DiscoveryOutcome::default();
    if !gemini_root.is_absolute() {
        return Ok(outcome);
    }
    let mut excluded_ids = HashSet::new();
    let mut visibility: HashMap<String, VisibilityTimeline> = HashMap::new();
    let mut candidates = Vec::new();
    let mut opened_dbs: Vec<(rusqlite::Connection, HashSet<String>)> = Vec::new();

    for product in DISCOVERY_PRODUCTS {
        match open_readonly_summary_db(gemini_root, product) {
            Ok(Some((conn, cols))) => {
                match scan_product_summary_db(
                    gemini_root,
                    product,
                    &conn,
                    &cols,
                    &mut excluded_ids,
                    &mut visibility,
                ) {
                    Ok(found) => {
                        candidates.extend(found);
                        opened_dbs.push((conn, cols));
                    }
                    Err(err) => outcome.errors.push(format!("{product}：{err:#}")),
                }
            }
            Ok(None) => {}
            Err(err) => outcome.errors.push(format!("{product}：{err:#}")),
        }
    }

    if opened_dbs.len() > 1 && !candidates.is_empty() {
        let mut unique_cids: Vec<String> = candidates
            .iter()
            .filter(|c| !excluded_ids.contains(&c.cid))
            .map(|c| c.cid.clone())
            .collect();
        unique_cids.sort();
        unique_cids.dedup();
        for (conn, cols) in &opened_dbs {
            verify_candidates_by_primary_key(
                conn,
                cols,
                &unique_cids,
                &mut excluded_ids,
                &mut visibility,
            );
        }
    }
    drop(opened_dbs);

    for (cid, timeline) in &visibility {
        if timeline.is_currently_hidden() {
            excluded_ids.insert(cid.clone());
        }
    }

    collect_brain_non_main_ids(gemini_root, &candidates, &mut excluded_ids);

    let mut step0_cache: HashMap<(&'static str, String), bool> = HashMap::new();
    let mut entries = Vec::with_capacity(candidates.len());
    for cand in candidates {
        if excluded_ids.contains(&cand.cid) {
            continue;
        }
        let is_system_dispatch = *step0_cache
            .entry((cand.owner, cand.cid.clone()))
            .or_insert_with(|| {
                candidate_transcript_starts_with_system_dispatch(gemini_root, cand.owner, &cand.cid)
            });
        if is_system_dispatch {
            excluded_ids.insert(cand.cid);
            continue;
        }
        entries.push(json!({
            "sessionId": cand.cid,
            "cwd": cand.cwd,
            "title": cand.title,
            "updatedAt": cand.updated_at,
        }));
    }
    outcome.sessions = merge_discovery_entries(entries);
    Ok(outcome)
}
