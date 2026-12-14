//! Codex 原生 `app-server` 导航目录（`turnIndex`）与双向定位（`turnsAround`）实现（ARCH-R04 / OPT-012）。
//!
//! 约束边界：
//! - 严格仅通过 Codex 原生 `app-server` 公开 JSON-RPC（`thread/read`、`thread/turns/list`、`thread/items/list`）获取数据，
//!   严禁桥接或驱动 Codex App；
//! - `turnIndex` 使用 `thread/turns/list(itemsView: "summary", sortDirection: "asc")` 轻量拉取全量轮次摘要，
//!   绝不加载工具/命令/文件变更/推理正文；
//! - `turnsAround` 先以 `thread/turns/list(itemsView: "notLoaded", sortDirection: "asc")` 定位目标轮次区间，
//!   严格遵守 `docs/product-standards/sessions/display-cache-and-recovery.md` 分页上限：
//!   单次最多加载 **3 个轮次**，每轮经 `history_turn_items` 按每页最多 **40 条**（执行中轮次读全页）按需加载，
//!   绝不加载中间无关轮次的正文。

use std::collections::HashSet;
use std::sync::atomic::Ordering;

use serde_json::{Value, json};

use super::reads::history_cursor;
use super::{CodexHarness, error, required};
use crate::codex_service::{attached_parent_id, normalize_session_response};
use crate::session_store_bridge::{
    DEFAULT_DEFER_OUTPUT_BYTES, StoredTurn, TurnIndexEntry, TurnWindow, build_user_index_from_turns,
};

/// Codex `app-server` `thread/turns/list` 单页最大条数（实测服务端上限钳制为 100）。
const CODEX_NAV_INDEX_PAGE_LIMIT: usize = 100;
/// 单次轻目录扫描最大翻页次数（覆盖至多 10,000 轮，防异常游标死循环）。
const CODEX_NAV_MAX_INDEX_PAGES: usize = 100;
/// 遵循 `docs/product-standards/sessions/display-cache-and-recovery.md`：
/// Codex 主会话、持久子智能体与服务侧边单次窗口最多读取 3 个轮次。
const CODEX_TURNS_AROUND_MAX_TURNS: usize = 3;

/// 在 Codex 最多 3 轮的窗口上限内，按锚点与请求的 `before`/`after` 预算计算闭区间 `[start, end]`。
///
/// 分配策略：
/// - 锚点轮次必占 1 个名额，其余最多 2 个名额分配给 `before` / `after`；
/// - 两侧均有请求且均有空间时优先锚点居中 `[anchor - 1, anchor, anchor + 1]`；
/// - 锚点靠近首尾导致某侧可用轮次不足时，将富余名额按请求上限补偿给另一侧，最多共 3 轮。
pub(super) fn compute_codex_window_bounds(
    total: usize,
    anchor_idx: usize,
    before: usize,
    after: usize,
) -> (usize, usize) {
    debug_assert!(total > 0 && anchor_idx < total);
    let max_extra = CODEX_TURNS_AROUND_MAX_TURNS.saturating_sub(1);
    let max_before = before.min(anchor_idx);
    let max_after = after.min(total.saturating_sub(1).saturating_sub(anchor_idx));

    let (mut take_before, mut take_after) = if max_before + max_after <= max_extra {
        (max_before, max_after)
    } else if max_before == 0 {
        (0, max_after.min(max_extra))
    } else if max_after == 0 {
        (max_before.min(max_extra), 0)
    } else {
        let half = max_extra / 2;
        (max_before.min(half), max_after.min(half))
    };

    let mut remaining = max_extra.saturating_sub(take_before + take_after);
    if remaining > 0 {
        let extra_after = (max_after.saturating_sub(take_after)).min(remaining);
        take_after += extra_after;
        remaining -= extra_after;
    }
    if remaining > 0 {
        let extra_before = (max_before.saturating_sub(take_before)).min(remaining);
        take_before += extra_before;
    }

    (anchor_idx - take_before, anchor_idx + take_after)
}

/// 从 Codex 原生轮次提取毫秒级时间戳（兼容 `createdAtMs` 与秒级 `startedAt`/`completedAt`）。
fn codex_turn_timestamp_ms(turn: &Value) -> i64 {
    for key in ["createdAtMs", "startedAtMs", "updatedAtMs", "completedAtMs"] {
        if let Some(ms) = turn.get(key).and_then(Value::as_i64)
            && ms > 0
        {
            return ms;
        }
    }
    for key in ["startedAt", "completedAt"] {
        if let Some(secs) = turn.get(key).and_then(Value::as_i64)
            && secs > 0
        {
            return secs.saturating_mul(1000);
        }
    }
    0
}

fn build_codex_stored_turn(thread_id: &str, turn_seq: usize, mut payload: Value) -> StoredTurn {
    elves_protocol_types::public_sanitize::sanitize_public_turn(
        &mut payload,
        elves_protocol_types::public_sanitize::SanitizeProfile::Strict,
    );
    let seq = i64::try_from(turn_seq).unwrap_or(i64::MAX);
    let tid = payload["id"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("turn-{seq}"));
    let updated_at_ms = codex_turn_timestamp_ms(&payload);
    StoredTurn {
        session_id: thread_id.to_owned(),
        turn_seq: seq,
        turn_id: tid,
        payload,
        internal_meta: Value::Null,
        updated_at_ms,
        has_deferred_output: false,
    }
}

fn empty_window(session_id: &str, total_turns: usize) -> TurnWindow {
    TurnWindow {
        session_id: session_id.to_owned(),
        anchor_turn_seq: None,
        turns: Vec::new(),
        has_older: false,
        has_newer: false,
        total_turns: i64::try_from(total_turns).unwrap_or(i64::MAX),
    }
}

fn resolve_anchor_index(
    turns: &[Value],
    turn_seq: Option<i64>,
    turn_id: Option<&str>,
) -> Option<usize> {
    if turns.is_empty() {
        return None;
    }
    if let Some(target_id) = turn_id {
        if let Some(pos) = turns
            .iter()
            .position(|turn| turn["id"].as_str() == Some(target_id))
        {
            return Some(pos);
        }
        // 未命中 turnId 且调用方未提供兜底 turnSeq 时，绝不误跳相邻轮次。
        let seq = turn_seq?;
        return Some(clamp_seq_to_index(seq, turns.len()));
    }
    turn_seq.map(|seq| clamp_seq_to_index(seq, turns.len()))
}

fn clamp_seq_to_index(seq: i64, total: usize) -> usize {
    if seq <= 0 {
        0
    } else {
        usize::try_from(seq)
            .unwrap_or(usize::MAX)
            .min(total.saturating_sub(1))
    }
}

/// 读取线程身份元数据并确认其角色类型（主会话 / 持久子智能体 / 临时子智能体 / 侧边）。
struct CodexNavIdentity {
    subagent: bool,
    side: bool,
    ephemeral: bool,
}

impl CodexHarness {
    /// 判断指定非 Claude/AGY `thread_id` 是否应路由至 Codex 原生 `app-server` 导航接口。
    ///
    /// 仅当 Codex 实例已启用且满足以下任一条件时路由：
    /// 1）该 ID 为已知内存服务侧边会话；
    /// 2）该 ID 为合法 UUID（Codex 原生持久会话标识）；
    /// 3）单测环境已显式注入模拟 `app-server` 子进程。
    pub(crate) async fn should_query_navigation(&self, thread_id: &str) -> bool {
        if !self.enabled.load(Ordering::Acquire) {
            return false;
        }
        if self.known_side(thread_id).await {
            return true;
        }
        if uuid::Uuid::parse_str(thread_id).is_ok() {
            return true;
        }
        #[cfg(test)]
        if self.runtime.has_test_process() {
            return true;
        }
        false
    }

    async fn read_nav_identity(&self, thread_id: &str) -> anyhow::Result<CodexNavIdentity> {
        let identity = match self
            .runtime
            .read(
                "thread/read",
                json!({ "threadId": thread_id, "includeTurns": false }),
            )
            .await
        {
            Ok(identity) => identity,
            Err(failure) => {
                return Err(self.subagent_read_error(thread_id, failure).await);
            }
        };
        anyhow::ensure!(identity["thread"]["id"] == thread_id, "会话历史身份不匹配");
        let subagent = crate::codex_service::subagent_parent_id(&identity["thread"]).is_some();
        let side = attached_parent_id(&identity["thread"]).is_some();
        let ephemeral = identity["thread"]["ephemeral"] == true;
        if subagent {
            crate::codex_service::normalize_subagent_thread(&identity["thread"])?;
        } else {
            normalize_session_response(&identity)?;
        }
        Ok(CodexNavIdentity {
            subagent,
            side,
            ephemeral,
        })
    }

    /// 以升序分页遍历 Codex 原生 `thread/turns/list`（`itemsView` 为 `"summary"` 或 `"notLoaded"`），
    /// 含游标循环检测、最大页数上限与 `turn.id` 稳定去重。
    async fn list_codex_turns_paginated(
        &self,
        thread_id: &str,
        items_view: &str,
    ) -> anyhow::Result<Vec<Value>> {
        let mut cursor: Option<String> = None;
        let mut seen_cursors = HashSet::new();
        let mut seen_turn_ids = HashSet::new();
        let mut turns = Vec::new();
        let mut pages = 0usize;

        loop {
            if pages >= CODEX_NAV_MAX_INDEX_PAGES {
                break;
            }
            let page = self
                .runtime
                .read(
                    "thread/turns/list",
                    json!({
                        "threadId": thread_id,
                        "cursor": cursor,
                        "limit": CODEX_NAV_INDEX_PAGE_LIMIT,
                        "itemsView": items_view,
                        "sortDirection": "asc",
                    }),
                )
                .await?;
            let batch = page["data"]
                .as_array()
                .ok_or_else(|| error(503, "会话历史分页返回无效"))?;
            let next_cursor = history_cursor(&page["nextCursor"], "引擎会话分页游标")
                .map_err(|_| error(503, "引擎会话分页游标无效"))?
                .map(str::to_owned);
            if cursor.is_some() && next_cursor == cursor {
                return Err(error(503, "会话历史分页游标未前进"));
            }
            for turn in batch {
                let Some(turn_id) = turn["id"].as_str().filter(|id| !id.trim().is_empty()) else {
                    continue;
                };
                if seen_turn_ids.insert(turn_id.to_owned()) {
                    turns.push(turn.clone());
                }
            }
            pages += 1;
            let Some(next) = next_cursor else {
                break;
            };
            if !seen_cursors.insert(next.clone()) {
                return Err(error(503, "会话历史分页游标循环"));
            }
            cursor = Some(next);
        }

        Ok(turns)
    }

    fn build_index_entries(thread_id: &str, turns: &[Value]) -> Vec<TurnIndexEntry> {
        let mut entries =
            build_user_index_from_turns(thread_id, turns, 0, DEFAULT_DEFER_OUTPUT_BYTES);
        for (entry, raw_turn) in entries.iter_mut().zip(turns.iter()) {
            if entry.created_at_ms == 0 {
                entry.created_at_ms = codex_turn_timestamp_ms(raw_turn);
            }
            // Codex summary 视图不含大工具输出，不标记本地 SQLite 延迟存根。
            entry.has_deferred_output = false;
        }
        entries
    }

    /// 受鉴权只读能力：经原生 Codex `app-server` 读取全量轻量用户消息目录（`/api/read/turnIndex`）。
    pub(crate) async fn read_turn_index(
        &self,
        thread_id: &str,
    ) -> anyhow::Result<Vec<TurnIndexEntry>> {
        self.check_deletion_barrier(thread_id).await?;
        if self.known_side(thread_id).await {
            let projection = self.projection.read().await;
            let side = projection
                .sides
                .threads
                .get(thread_id)
                .ok_or_else(|| error(404, "侧边会话不存在"))?;
            if side.closed {
                return Err(error(410, "侧边会话已关闭，内容已释放"));
            }
            return Ok(Self::build_index_entries(thread_id, &side.turns));
        }

        let identity = self.read_nav_identity(thread_id).await?;
        if identity.subagent && identity.ephemeral {
            let snapshot = self
                .ephemeral_subagent_history(thread_id, &json!({ "threadId": thread_id }))
                .await?;
            let mut turns = snapshot["data"].as_array().cloned().unwrap_or_default();
            if snapshot["turnOrder"] == "desc" {
                turns.reverse();
            }
            return Ok(Self::build_index_entries(thread_id, &turns));
        }

        let summary_turns = self
            .list_codex_turns_paginated(thread_id, "summary")
            .await?;
        Ok(Self::build_index_entries(thread_id, &summary_turns))
    }

    /// 受鉴权只读能力：经原生 Codex `app-server` 按 `turnId` 或 `turnSeq` 双向定位轻量窗口（`/api/read/turnsAround`）。
    ///
    /// 严格遵守 `display-cache-and-recovery.md` 分页上限：单次最多加载 3 个轮次，每轮非执行中最多 40 条消息。
    pub(crate) async fn read_turns_around(
        &self,
        thread_id: &str,
        turn_seq: Option<i64>,
        turn_id: Option<&str>,
        before: usize,
        after: usize,
    ) -> anyhow::Result<TurnWindow> {
        self.check_deletion_barrier(thread_id).await?;
        if self.known_side(thread_id).await {
            return self
                .read_side_turns_around(thread_id, turn_seq, turn_id, before, after)
                .await;
        }

        let identity = self.read_nav_identity(thread_id).await?;
        if identity.subagent && identity.ephemeral {
            return self
                .read_ephemeral_turns_around(thread_id, turn_seq, turn_id, before, after)
                .await;
        }

        // 先以极轻 `notLoaded` 定位目标区间，绝不拉取无关轮次正文。
        let all_turns = self
            .list_codex_turns_paginated(thread_id, "notLoaded")
            .await?;
        let total = all_turns.len();
        let Some(anchor_idx) = resolve_anchor_index(&all_turns, turn_seq, turn_id) else {
            return Ok(empty_window(thread_id, total));
        };
        let (start, end) = compute_codex_window_bounds(total, anchor_idx, before, after);
        let mut selected: Vec<Value> = all_turns[start..=end].to_vec();

        // 仅对窗口内的 1～3 轮并发按需加载消息（复用既有 40 条分页 + 升序补首条可见上下文规则）。
        let item_reads = selected.iter().map(|turn| async move {
            let tid = required(turn, "id")?;
            self.history_turn_items(thread_id, tid, &turn["status"], None)
                .await
        });
        let loaded_items = futures_util::future::try_join_all(item_reads).await?;

        let mut pagination = serde_json::Map::new();
        for (turn, items) in selected.iter_mut().zip(loaded_items) {
            let tid = required(turn, "id")?.to_owned();
            pagination.insert(tid.clone(), items.pagination());
            items.apply_to(turn);
            *turn = crate::service_history::normalize_history_turn(turn.clone());
            if !identity.subagent
                && !identity.side
                && let Some(arr) = turn["items"].as_array_mut()
            {
                super::message_edit::decorate_items(&tid, arr);
            }
        }

        let has_older = start > 0;
        let has_newer = end + 1 < total;
        // 与 `history()` 一致：在降序包装上叠加实时投影、压缩详情与目标事件，再还原升序输出。
        let mut desc_turns = selected;
        desc_turns.reverse();
        let wrapped = json!({
            "ok": true,
            "scope": "turns",
            "threadId": thread_id,
            "data": desc_turns,
            "turnOrder": "desc",
            "itemOrder": "asc",
            "turnsPageComplete": true,
            "turnsComplete": !has_older,
            "itemsPaginationByTurnId": pagination,
            "transcriptEvents": [],
        });
        let wrapped = self
            .projection
            .read()
            .await
            .history(thread_id, wrapped, !has_newer);
        let wrapped = self
            .compaction_history_details(thread_id, wrapped, true)
            .await;
        let wrapped = self
            .apply_goal_history_events(thread_id, wrapped, !has_newer, true, identity.subagent)
            .await;

        let mut asc_turns = wrapped["data"].as_array().cloned().unwrap_or_default();
        asc_turns.reverse();

        let stored_turns = asc_turns
            .into_iter()
            .enumerate()
            .map(|(offset, payload)| build_codex_stored_turn(thread_id, start + offset, payload))
            .collect();

        Ok(TurnWindow {
            session_id: thread_id.to_owned(),
            anchor_turn_seq: Some(i64::try_from(anchor_idx).unwrap_or(i64::MAX)),
            turns: stored_turns,
            has_older,
            has_newer,
            total_turns: i64::try_from(total).unwrap_or(i64::MAX),
        })
    }

    async fn read_side_turns_around(
        &self,
        thread_id: &str,
        turn_seq: Option<i64>,
        turn_id: Option<&str>,
        before: usize,
        after: usize,
    ) -> anyhow::Result<TurnWindow> {
        let turns = {
            let projection = self.projection.read().await;
            let side = projection
                .sides
                .threads
                .get(thread_id)
                .ok_or_else(|| error(404, "侧边会话不存在"))?;
            if side.closed {
                return Err(error(410, "侧边会话已关闭，内容已释放"));
            }
            side.turns.clone()
        };
        Ok(Self::slice_in_memory_window(
            thread_id, turns, turn_seq, turn_id, before, after,
        ))
    }

    async fn read_ephemeral_turns_around(
        &self,
        thread_id: &str,
        turn_seq: Option<i64>,
        turn_id: Option<&str>,
        before: usize,
        after: usize,
    ) -> anyhow::Result<TurnWindow> {
        let snapshot = self
            .ephemeral_subagent_history(thread_id, &json!({ "threadId": thread_id }))
            .await?;
        let mut turns = snapshot["data"].as_array().cloned().unwrap_or_default();
        if snapshot["turnOrder"] == "desc" {
            turns.reverse();
        }
        Ok(Self::slice_in_memory_window(
            thread_id, turns, turn_seq, turn_id, before, after,
        ))
    }

    fn slice_in_memory_window(
        thread_id: &str,
        turns: Vec<Value>,
        turn_seq: Option<i64>,
        turn_id: Option<&str>,
        before: usize,
        after: usize,
    ) -> TurnWindow {
        let total = turns.len();
        let Some(anchor_idx) = resolve_anchor_index(&turns, turn_seq, turn_id) else {
            return empty_window(thread_id, total);
        };
        let (start, end) = compute_codex_window_bounds(total, anchor_idx, before, after);
        let stored_turns = turns[start..=end]
            .iter()
            .enumerate()
            .map(|(offset, raw)| {
                build_codex_stored_turn(
                    thread_id,
                    start + offset,
                    crate::service_history::normalize_history_turn(raw.clone()),
                )
            })
            .collect();
        TurnWindow {
            session_id: thread_id.to_owned(),
            anchor_turn_seq: Some(i64::try_from(anchor_idx).unwrap_or(i64::MAX)),
            turns: stored_turns,
            has_older: start > 0,
            has_newer: end + 1 < total,
            total_turns: i64::try_from(total).unwrap_or(i64::MAX),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::RemoteAccessSettings;
    use crate::{COOKIE_NAME, Device, HarnessController, web_router};
    use elves_core::{now_ms, sha256_hex};
    use std::sync::Arc;

    const MOCK_NAV_APP_SERVER: &str = r#"
const fs = require('fs');
const readline = require('readline');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const logPath = process.argv[3];
const record = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  if (!line.trim()) return;
  const q = JSON.parse(line);
  if (q.id === undefined) return;
  const p = q.params || {};
  record({ method: q.method, params: p });
  let result;
  switch (q.method) {
    case 'initialize':
      result = { userAgent: 'mock-codex-nav-server/0.174.0' };
      break;
    case 'thread/read': {
      const th = cfg.threads[p.threadId];
      if (!th) {
        process.stdout.write(JSON.stringify({ id: q.id, error: { code: -32602, message: 'thread not found' } }) + '\n');
        return;
      }
      result = { thread: { id: p.threadId, cwd: 'E:/demo', ephemeral: !!th.ephemeral, source: 'appServer', threadSource: 'user' } };
      break;
    }
    case 'thread/turns/list': {
      const th = cfg.threads[p.threadId];
      if (!th) {
        process.stdout.write(JSON.stringify({ id: q.id, error: { code: -32602, message: 'thread not found' } }) + '\n');
        return;
      }
      if (th.cursorLoop) {
        result = { data: th.turns.slice(0, 2).map(t => ({ id: t.id, status: t.status, items: [], itemsView: 'notLoaded' })), nextCursor: 'loop-cursor' };
        break;
      }
      const pageSize = th.pageSize || 4;
      const start = p.cursor ? Number(p.cursor) : 0;
      const slice = th.turns.slice(start, start + pageSize);
      const nextCursor = start + slice.length < th.turns.length ? String(start + slice.length) : null;
      const view = p.itemsView || 'summary';
      const data = slice.map((t) => ({
        id: t.id,
        status: t.status || 'completed',
        startedAt: t.startedAt || 1700000000,
        itemsView: view,
        items: view === 'notLoaded' ? [] : (view === 'summary' ? (t.summaryItems || []) : (t.fullItems || [])),
      }));
      result = { data, nextCursor, backwardsCursor: null };
      break;
    }
    case 'thread/items/list': {
      const th = cfg.threads[p.threadId];
      const turn = th && th.turns.find(t => t.id === p.turnId);
      if (!turn) {
        process.stdout.write(JSON.stringify({ id: q.id, error: { code: -32602, message: 'turn not found' } }) + '\n');
        return;
      }
      const limit = Math.min(Number(p.limit || 40), 40);
      const all = turn.fullItems || [];
      let entries;
      let nextCursor = null;
      if (p.sortDirection === 'asc') {
        entries = all.slice(0, limit).map(item => ({ turnId: turn.id, item }));
        if (all.length > limit) nextCursor = 'asc-more';
      } else {
        const rev = [...all].reverse();
        entries = rev.slice(0, limit).map(item => ({ turnId: turn.id, item }));
        if (rev.length > limit) nextCursor = 'desc-older-cursor';
      }
      result = { data: entries, nextCursor };
      break;
    }
    default:
      process.stdout.write(JSON.stringify({ id: q.id, error: { code: -32601, message: 'unsupported: ' + q.method } }) + '\n');
      return;
  }
  process.stdout.write(JSON.stringify({ id: q.id, result }) + '\n');
});
"#;

    fn sample_mock_config(thread_id: &str) -> Value {
        let mut turns = Vec::new();
        for idx in 0..12usize {
            let tid = format!("turn-{idx:02}");
            if idx == 3 {
                // 模拟 Codex 原生 contextCompaction 轮：summary 无 userMessage。
                turns.push(json!({
                    "id": tid,
                    "status": "completed",
                    "startedAt": 1_700_000_000 + (idx as i64) * 60,
                    "summaryItems": [],
                    "fullItems": [
                        { "id": format!("cmp-{idx}"), "type": "contextCompaction" }
                    ]
                }));
                continue;
            }
            let user_item = json!({
                "id": format!("u-{idx:02}"),
                "type": "userMessage",
                "content": [{ "type": "text", "text": format!("第 {idx} 轮用户提问") }]
            });
            let agent_item = json!({
                "id": format!("a-{idx:02}"),
                "type": "agentMessage",
                "text": format!("第 {idx} 轮助手回复")
            });
            let mut full_items = vec![user_item.clone()];
            if idx == 5 {
                // 第 5 轮模拟 45 条中间过程记录（超过 40 条分页上限），验证严格遵循每页 40 条 + 补首条输入。
                for step in 0..43usize {
                    full_items.push(json!({
                        "id": format!("cmd-5-{step:02}"),
                        "type": "commandExecution",
                        "status": "completed",
                        "aggregatedOutput": format!("output-{step}")
                    }));
                }
            } else {
                full_items.push(json!({
                    "id": format!("cmd-{idx:02}"),
                    "type": "commandExecution",
                    "status": "completed",
                    "aggregatedOutput": "X".repeat(8192)
                }));
            }
            full_items.push(agent_item.clone());
            turns.push(json!({
                "id": tid,
                "status": "completed",
                "startedAt": 1_700_000_000 + (idx as i64) * 60,
                "summaryItems": [user_item, agent_item],
                "fullItems": full_items
            }));
        }
        json!({
            "threads": {
                thread_id: {
                    "pageSize": 4,
                    "turns": turns
                },
                "01a24071-2574-7de3-9592-e34666ec0001": {
                    "cursorLoop": true,
                    "turns": [
                        { "id": "t0", "status": "completed" },
                        { "id": "t1", "status": "completed" }
                    ]
                }
            }
        })
    }

    fn spawn_mock_codex_server(
        dir: &std::path::Path,
        config: &Value,
        log_path: &std::path::Path,
    ) -> crate::codex_service::RunningService {
        // 遵守命令行传参约束：大配置与脚本文本写入 tempdir 临时文件，命令行只传简短文件路径。
        let script_path = dir.join("mock-codex-nav-server.cjs");
        let config_path = dir.join("mock-codex-nav-config.json");
        std::fs::write(&script_path, MOCK_NAV_APP_SERVER).unwrap();
        std::fs::write(&config_path, serde_json::to_vec(config).unwrap()).unwrap();
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .arg(&script_path)
            .arg(&config_path)
            .arg(log_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap()
    }

    fn read_rpc_log(path: &std::path::Path) -> Vec<Value> {
        std::fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect()
    }

    #[test]
    fn compute_codex_window_bounds_enforces_three_turn_cap() {
        // 中间锚点请求大窗口 -> 居中最多 3 轮 [anchor-1, anchor, anchor+1]
        assert_eq!(compute_codex_window_bounds(12, 5, 12, 12), (4, 6));
        // 首轮锚点 -> 向后补齐至 3 轮 [0, 1, 2]
        assert_eq!(compute_codex_window_bounds(12, 0, 12, 12), (0, 2));
        // 尾轮锚点 -> 向前补齐至 3 轮 [9, 10, 11]
        assert_eq!(compute_codex_window_bounds(12, 11, 12, 12), (9, 11));
        // 仅锚点单条
        assert_eq!(compute_codex_window_bounds(12, 5, 0, 0), (5, 5));
        // 单侧请求
        assert_eq!(compute_codex_window_bounds(12, 5, 10, 0), (3, 5));
        assert_eq!(compute_codex_window_bounds(12, 5, 0, 10), (5, 7));
        // 极短会话（总计 2 轮）
        assert_eq!(compute_codex_window_bounds(2, 0, 12, 12), (0, 1));
        assert_eq!(compute_codex_window_bounds(1, 0, 12, 12), (0, 0));
    }

    #[tokio::test]
    async fn codex_turn_index_and_turns_around_via_mock_app_server_respect_pagination_limits() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("rpc.jsonl");
        let thread_id = "01a24071-2574-7de3-9592-e34666ec4f97";
        let config = sample_mock_config(thread_id);

        let service = CodexHarness::new(dir.path()).unwrap();
        service.enabled.store(true, Ordering::Release);
        service
            .install_test_process(spawn_mock_codex_server(dir.path(), &config, &log_path))
            .await;
        service.prepare().await.unwrap();

        // 1) read_turn_index：仅用 itemsView=summary 翻页取得全量 12 轮轻目录，零 thread/items/list 调用！
        let entries = service.read_turn_index(thread_id).await.unwrap();
        assert_eq!(entries.len(), 12);
        assert_eq!(entries[0].turn_seq, 0);
        assert_eq!(entries[0].turn_id, "turn-00");
        assert_eq!(entries[0].role, "user");
        assert_eq!(entries[0].user_preview, "第 0 轮用户提问");
        assert_eq!(entries[0].created_at_ms, 1_700_000_000_000);
        // 第 3 轮为 contextCompaction（无 userMessage）：role 非 user 且预览为空，前端导航栏自动忽略且保留正确 turn_seq。
        assert_eq!(entries[3].turn_seq, 3);
        assert_eq!(entries[3].turn_id, "turn-03");
        assert_ne!(entries[3].role, "user");
        assert!(entries[3].user_preview.is_empty());
        assert_eq!(entries[11].turn_seq, 11);
        assert_eq!(entries[11].user_preview, "第 11 轮用户提问");

        let log_after_index = read_rpc_log(&log_path);
        let summary_calls: Vec<&Value> = log_after_index
            .iter()
            .filter(|e| e["method"] == "thread/turns/list")
            .collect();
        assert_eq!(summary_calls.len(), 3, "12 轮按每页 4 轮应翻 3 页");
        assert!(
            summary_calls
                .iter()
                .all(|e| e["params"]["itemsView"] == "summary"),
            "turnIndex 必须全部使用 summary 视图，不得请求 full"
        );
        assert!(
            log_after_index
                .iter()
                .all(|e| e["method"] != "thread/items/list"),
            "turnIndex 严禁触发任何 thread/items/list 正文读取"
        );

        // 2) read_turns_around：跳到中间第 5 轮（请求 before=12, after=12），
        //    必须严格钳制为 3 轮 [turn-04, turn-05, turn-06]，仅对这 3 轮调用 thread/items/list(limit: 40)！
        std::fs::write(&log_path, "").unwrap();
        let win = service
            .read_turns_around(thread_id, None, Some("turn-05"), 12, 12)
            .await
            .unwrap();
        assert_eq!(win.anchor_turn_seq, Some(5));
        assert_eq!(win.total_turns, 12);
        assert!(win.has_older);
        assert!(win.has_newer);
        assert_eq!(win.turns.len(), 3, "必须遵守 Codex 每页最多 3 轮的规范上限");
        assert_eq!(
            win.turns
                .iter()
                .map(|t| t.turn_id.as_str())
                .collect::<Vec<_>>(),
            vec!["turn-04", "turn-05", "turn-06"]
        );
        assert_eq!(
            win.turns.iter().map(|t| t.turn_seq).collect::<Vec<_>>(),
            vec![4, 5, 6]
        );
        // 第 5 轮共 45 条消息 -> 非执行中按每页 40 条分页，并补回首条 userMessage + 保留 itemsNextCursor！
        let turn5 = &win.turns[1].payload;
        assert_eq!(turn5["itemsComplete"], json!(false));
        assert_eq!(turn5["itemsNextCursor"], json!("desc-older-cursor"));
        let turn5_items = turn5["items"].as_array().unwrap();
        assert_eq!(turn5_items[0]["id"], json!("u-05"));
        assert_eq!(turn5_items[0]["remoteHistoryContext"], json!(true));
        assert_eq!(
            turn5_items[0]["messageMetadata"]["turnId"],
            json!("turn-05")
        );

        let log_after_around = read_rpc_log(&log_path);
        let turns_list_calls: Vec<&Value> = log_after_around
            .iter()
            .filter(|e| e["method"] == "thread/turns/list")
            .collect();
        assert!(
            turns_list_calls
                .iter()
                .all(|e| e["params"]["itemsView"] == "notLoaded"),
            "turnsAround 定位轮次目录必须使用最轻的 notLoaded 视图"
        );
        let item_turn_ids: HashSet<String> = log_after_around
            .iter()
            .filter(|e| e["method"] == "thread/items/list")
            .filter_map(|e| e["params"]["turnId"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(
            item_turn_ids,
            HashSet::from([
                "turn-04".to_owned(),
                "turn-05".to_owned(),
                "turn-06".to_owned()
            ]),
            "绝不能加载目标 3 轮窗口之外的任何轮次正文"
        );
        assert!(
            log_after_around
                .iter()
                .filter(|e| e["method"] == "thread/items/list")
                .all(|e| e["params"]["limit"] == 40),
            "必须严格遵守每页最多 40 条消息的规范上限"
        );

        // 3) 未命中的 turnId 且无 turnSeq -> 返回空窗口与准确 totalTurns，不误跳相邻轮。
        let miss = service
            .read_turns_around(thread_id, None, Some("turn-does-not-exist"), 12, 12)
            .await
            .unwrap();
        assert_eq!(miss.anchor_turn_seq, None);
        assert!(miss.turns.is_empty());
        assert_eq!(miss.total_turns, 12);

        // 4) 游标循环检测必须返回 503 错误而非死循环。
        let loop_err = service
            .read_turn_index("01a24071-2574-7de3-9592-e34666ec0001")
            .await
            .expect_err("重复游标必须报错");
        assert_eq!(
            loop_err
                .downcast_ref::<crate::ApiError>()
                .map(|e| e.status_code()),
            Some(503)
        );
    }

    #[tokio::test]
    async fn http_endpoints_route_codex_turn_index_and_turns_around_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("http-rpc.jsonl");
        let thread_id = "01a24071-2574-7de3-9592-e34666ec4f97";
        let config = sample_mock_config(thread_id);

        crate::tests::install_test_access_key(dir.path());
        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller.tunnel.set_running(true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.enabled = true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.read_only = true);
        {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            auth.devices.push(Device {
                id: "codex-nav-device".into(),
                name: "Codex导航只读设备".into(),
                token_hash: sha256_hex("codex-nav-device-token"),
                client_id_hash: String::new(),
                key_id,
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }

        controller
            .engines
            .codex()
            .enabled
            .store(true, Ordering::Release);
        controller
            .engines
            .codex()
            .install_test_process(spawn_mock_codex_server(dir.path(), &config, &log_path))
            .await;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = web_router(
            Arc::clone(&controller),
            RemoteAccessSettings {
                enabled: true,
                read_only: true,
                port: address.port(),
                ..RemoteAccessSettings::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let origin = format!("http://{address}");
        let cookie = format!("{COOKIE_NAME}=codex-nav-device-token");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let idx_res: Value = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": thread_id }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(idx_res["ok"], json!(true));
        assert_eq!(idx_res["entries"].as_array().map(Vec::len), Some(12));
        assert_eq!(
            idx_res["entries"][0]["userPreview"],
            json!("第 0 轮用户提问")
        );

        let win_res: Value = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({
                "threadId": thread_id,
                "turnId": "turn-00",
                "before": 12,
                "after": 12
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(win_res["ok"], json!(true));
        assert_eq!(win_res["anchorTurnSeq"], json!(0));
        assert_eq!(win_res["hasOlder"], json!(false));
        assert_eq!(win_res["hasNewer"], json!(true));
        assert_eq!(win_res["totalTurns"], json!(12));
        assert_eq!(win_res["turns"].as_array().map(Vec::len), Some(3));
        assert_eq!(win_res["turns"][0]["turnId"], json!("turn-00"));
        assert_eq!(win_res["turns"][2]["turnId"], json!("turn-02"));

        server.abort();
    }

    #[test]
    fn build_codex_stored_turn_assigns_id_fallback_timestamp_and_strict_sanitize() {
        let cases = [
            (
                3usize,
                json!({ "id": "turn-explicit", "startedAt": 1700, "items": [] }),
                "turn-explicit",
                1_700_000,
            ),
            (
                7usize,
                json!({ "id": "   ", "createdAtMs": 9876, "items": [] }),
                "turn-7",
                9876,
            ),
        ];
        for (seq, payload, expected_id, expected_ts) in cases {
            let stored = build_codex_stored_turn("codex-t1", seq, payload);
            assert_eq!(stored.session_id, "codex-t1");
            assert_eq!(stored.turn_seq, seq as i64);
            assert_eq!(stored.turn_id, expected_id);
            assert_eq!(stored.updated_at_ms, expected_ts);
            assert_eq!(stored.internal_meta, Value::Null);
            assert!(!stored.has_deferred_output);
        }
    }
}
