//! 持久化 Token 消耗流水账本（`session_token_ledger`）。
//!
//! 用户红线与核心不变量：
//! 1. **历史真实总消费永不丢弃**：多轮回退（`mark_branch_inactive`）仅将已回退分支标记为
//!    `active_branch = 0`，聚合投影 `total` 仍完整累计该会话的全部真实已消费记录，
//!    防止回退、重启或长历史退役造成总消耗缩水；
//! 2. **对外投影严格克制**：[`TokenUsageProjection`] 仅暴露简洁的 `total`（历史真实总消费）、
//!    `latest_turn`（当前生效分支最新一轮消费）与 `coverage`（`Complete` / `Partial` / `Unknown`），
//!    不引入任何破坏现有底栏与 Token 弹窗 UI 展示的新文案字段；
//! 3. **防双算与防伪完整**：
//!    - 同 `(session_id, entry_id)` 幂等 UPSERT，支持 Gemini/AGY 晚到修订快照原地覆写而不双算；
//!    - 只要存在任一 `Partial`、`Unknown` 记录或缺失 usage 缺口（`record_missing_usage_gap`），
//!      聚合投影绝不输出 `Complete`，彻底根治伪 `complete=true` 缺陷。

use anyhow::{Context, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

/// 账本条目或整会话投影的覆盖完整度状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CoverageStatus {
    /// 已知全部请求均取得了完整 usage 证据。
    Complete,
    /// 已取得部分真实消耗，但存在部分字段不完整、坏行或无 usage 的缺口请求。
    Partial,
    /// 无任何有效 usage 记录，或所有记录均缺少 usage 证据。
    Unknown,
}

impl CoverageStatus {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::Partial => "partial",
            Self::Unknown => "unknown",
        }
    }

    pub fn from_db_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "complete" => Self::Complete,
            "partial" => Self::Partial,
            _ => Self::Unknown,
        }
    }
}

/// 纯数值 Token 分项汇总（不夹带展示文案字段）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageBreakdown {
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_creation_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
}

impl TokenUsageBreakdown {
    pub fn saturating_add_assign(&mut self, other: Self) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.cached_input_tokens = self
            .cached_input_tokens
            .saturating_add(other.cached_input_tokens);
        self.cache_creation_tokens = self
            .cache_creation_tokens
            .saturating_add(other.cache_creation_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(other.reasoning_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
    }

    pub const fn is_all_zero(self) -> bool {
        self.input_tokens == 0
            && self.cached_input_tokens == 0
            && self.cache_creation_tokens == 0
            && self.output_tokens == 0
            && self.reasoning_tokens == 0
            && self.total_tokens == 0
    }
}

/// 单条持久化 Token 流水账本记录（对应 `session_token_ledger` 表）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenLedgerEntry {
    pub session_id: String,
    pub entry_id: String,
    pub turn_seq: Option<i64>,
    pub source: String,
    pub model: String,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_creation_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
    pub recorded_at_ms: i64,
    pub active_branch: bool,
    pub coverage_status: CoverageStatus,
}

impl TokenLedgerEntry {
    pub const fn breakdown(&self) -> TokenUsageBreakdown {
        TokenUsageBreakdown {
            input_tokens: self.input_tokens,
            cached_input_tokens: self.cached_input_tokens,
            cache_creation_tokens: self.cache_creation_tokens,
            output_tokens: self.output_tokens,
            reasoning_tokens: self.reasoning_tokens,
            total_tokens: self.total_tokens,
        }
    }
}

/// 面向调用方与既有底栏/弹窗契约的简洁 Token 消耗投影。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageProjection {
    /// 会话历史真实总消费（包含活跃分支与已回退/退役分支的全部真实消耗）。
    pub total: TokenUsageBreakdown,
    /// 当前生效分支最新一轮的消耗；若尚无活跃轮次或最新一轮仅有缺失 usage 缺口，则为 `None`。
    pub latest_turn: Option<TokenUsageBreakdown>,
    /// 整会话覆盖完整度：仅当存在至少一条记录且全部记录均为 `Complete` 时才为 `Complete`。
    pub coverage: CoverageStatus,
}

/// 幂等写入或修订单条 Token 流水账本记录（同 `(session_id, entry_id)` 原地覆写，不双算）。
pub fn upsert_token_entry(conn: &Connection, entry: &TokenLedgerEntry) -> anyhow::Result<()> {
    ensure!(!entry.session_id.trim().is_empty(), "session_id 不能为空");
    ensure!(!entry.entry_id.trim().is_empty(), "entry_id 不能为空");

    conn.execute(
        "INSERT INTO session_token_ledger (
            session_id, entry_id, turn_seq, source, model,
            input_tokens, cached_input_tokens, cache_creation_tokens,
            output_tokens, reasoning_tokens, total_tokens,
            recorded_at_ms, active_branch, coverage_status
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
        ON CONFLICT(session_id, entry_id) DO UPDATE SET
            turn_seq = excluded.turn_seq,
            source = excluded.source,
            model = excluded.model,
            input_tokens = excluded.input_tokens,
            cached_input_tokens = excluded.cached_input_tokens,
            cache_creation_tokens = excluded.cache_creation_tokens,
            output_tokens = excluded.output_tokens,
            reasoning_tokens = excluded.reasoning_tokens,
            total_tokens = excluded.total_tokens,
            recorded_at_ms = excluded.recorded_at_ms,
            active_branch = excluded.active_branch,
            coverage_status = excluded.coverage_status",
        params![
            entry.session_id,
            entry.entry_id,
            entry.turn_seq,
            entry.source,
            entry.model,
            u64_to_sql_i64(entry.input_tokens),
            u64_to_sql_i64(entry.cached_input_tokens),
            u64_to_sql_i64(entry.cache_creation_tokens),
            u64_to_sql_i64(entry.output_tokens),
            u64_to_sql_i64(entry.reasoning_tokens),
            u64_to_sql_i64(entry.total_tokens),
            entry.recorded_at_ms,
            i64::from(entry.active_branch),
            entry.coverage_status.as_db_str(),
        ],
    )
    .with_context(|| {
        format!(
            "写入 Token 账本条目失败：session={}, entry={}",
            entry.session_id, entry.entry_id
        )
    })?;
    Ok(())
}

/// 记录一次已发生（或失败/中断/坏行）但缺失 usage 的缺口条目，阻断聚合投影输出伪 `Complete`。
///
/// 若后续晚到修订拿到了该 `entry_id` 的完整 usage，直接用同一 `entry_id` 调用 [`upsert_token_entry`]
/// 即可原地修复缺口，无需手工删除。
#[allow(clippy::too_many_arguments)]
pub fn record_missing_usage_gap(
    conn: &Connection,
    session_id: &str,
    entry_id: &str,
    turn_seq: Option<i64>,
    source: &str,
    model: &str,
    recorded_at_ms: i64,
    active_branch: bool,
) -> anyhow::Result<()> {
    let gap = TokenLedgerEntry {
        session_id: session_id.to_owned(),
        entry_id: entry_id.to_owned(),
        turn_seq,
        source: source.to_owned(),
        model: model.to_owned(),
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: 0,
        recorded_at_ms,
        active_branch,
        coverage_status: CoverageStatus::Unknown,
    };
    upsert_token_entry(conn, &gap)
}

/// 会话发生多轮回退时，将 `turn_seq >= from_turn_seq` 的账本记录标记为非活跃分支（`active_branch = 0`）。
///
/// **关键语义**：仅改变分支标记，绝不删除历史消费记录，确保 [`project_token_usage`] 中的
/// `total` 始终忠实反映会话历史真实总消费。
pub fn mark_branch_inactive(
    conn: &Connection,
    session_id: &str,
    from_turn_seq: i64,
) -> anyhow::Result<usize> {
    let changed = conn
        .execute(
            "UPDATE session_token_ledger
             SET active_branch = 0
             WHERE session_id = ?1
               AND turn_seq IS NOT NULL
               AND turn_seq >= ?2
               AND active_branch != 0",
            params![session_id, from_turn_seq],
        )
        .with_context(|| {
            format!("标记回退分支为非活跃失败：session={session_id}, from_turn_seq={from_turn_seq}")
        })?;
    Ok(changed)
}

/// 列出指定会话的全部 Token 流水账本记录（按 `turn_seq`、`recorded_at_ms`、`entry_id` 稳定排序）。
pub fn list_token_entries(
    conn: &Connection,
    session_id: &str,
) -> anyhow::Result<Vec<TokenLedgerEntry>> {
    let mut stmt = conn.prepare(
        "SELECT session_id, entry_id, turn_seq, source, model,
                input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, total_tokens,
                recorded_at_ms, active_branch, coverage_status
         FROM session_token_ledger
         WHERE session_id = ?1
         ORDER BY COALESCE(turn_seq, -1) ASC, recorded_at_ms ASC, entry_id ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        let coverage_raw: String = row.get(13)?;
        Ok(TokenLedgerEntry {
            session_id: row.get(0)?,
            entry_id: row.get(1)?,
            turn_seq: row.get(2)?,
            source: row.get(3)?,
            model: row.get(4)?,
            input_tokens: sql_i64_to_u64(row.get(5)?),
            cached_input_tokens: sql_i64_to_u64(row.get(6)?),
            cache_creation_tokens: sql_i64_to_u64(row.get(7)?),
            output_tokens: sql_i64_to_u64(row.get(8)?),
            reasoning_tokens: sql_i64_to_u64(row.get(9)?),
            total_tokens: sql_i64_to_u64(row.get(10)?),
            recorded_at_ms: row.get(11)?,
            active_branch: row.get::<_, i64>(12)? != 0,
            coverage_status: CoverageStatus::from_db_str(&coverage_raw),
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>()
        .with_context(|| format!("读取会话 Token 账本记录失败：{session_id}"))
}

/// 汇总指定会话的持久化 Token 投影：
/// - `total`：全量账本（含已回退/退役分支）的历史真实总消费；
/// - `latest_turn`：当前生效分支最大 `turn_seq` 对应轮次的消费合计；
/// - `coverage`：严格完整度归并，只要存在任一 `Partial` 或 `Unknown` 缺口即不得标为 `Complete`。
pub fn project_token_usage(
    conn: &Connection,
    session_id: &str,
) -> anyhow::Result<TokenUsageProjection> {
    let entries = list_token_entries(conn, session_id)?;
    if entries.is_empty() {
        return Ok(TokenUsageProjection {
            total: TokenUsageBreakdown::default(),
            latest_turn: None,
            coverage: CoverageStatus::Unknown,
        });
    }

    let mut total = TokenUsageBreakdown::default();
    let mut complete_count = 0usize;
    let mut partial_count = 0usize;
    let mut unknown_count = 0usize;
    let mut latest_active_turn_seq: Option<i64> = None;

    for entry in &entries {
        total.saturating_add_assign(entry.breakdown());
        match entry.coverage_status {
            CoverageStatus::Complete => complete_count += 1,
            CoverageStatus::Partial => partial_count += 1,
            CoverageStatus::Unknown => unknown_count += 1,
        }
        if entry.active_branch
            && let Some(seq) = entry.turn_seq
        {
            latest_active_turn_seq = Some(match latest_active_turn_seq {
                Some(prev) => prev.max(seq),
                None => seq,
            });
        }
    }

    let coverage = if partial_count == 0 && unknown_count == 0 && complete_count == entries.len() {
        CoverageStatus::Complete
    } else if complete_count == 0 && partial_count == 0 && unknown_count == entries.len() {
        CoverageStatus::Unknown
    } else {
        CoverageStatus::Partial
    };

    let latest_turn = latest_active_turn_seq.and_then(|target_seq| {
        let mut turn_total = TokenUsageBreakdown::default();
        let mut has_observed_usage = false;
        for entry in &entries {
            if entry.active_branch && entry.turn_seq == Some(target_seq) {
                let breakdown = entry.breakdown();
                turn_total.saturating_add_assign(breakdown);
                if entry.coverage_status != CoverageStatus::Unknown || !breakdown.is_all_zero() {
                    has_observed_usage = true;
                }
            }
        }
        has_observed_usage.then_some(turn_total)
    });

    Ok(TokenUsageProjection {
        total,
        latest_turn,
        coverage,
    })
}

fn u64_to_sql_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn sql_i64_to_u64(value: i64) -> u64 {
    u64::try_from(value.max(0)).unwrap_or(0)
}
