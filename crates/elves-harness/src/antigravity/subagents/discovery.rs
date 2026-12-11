//! Antigravity 子智能体后代扫描、安全护栏与活跃项保护策略。
//!
//! AGY-014 契约：
//! 1. 将默认安全护栏提升为单会话最多 2048 个子智能体、最大嵌套深度 16 层（配合 `visited` 严格防环），
//!    彻底消除历史 64 条 / 4 层低硬截断；
//! 2. 任一护栏被真实有效候选触发时，必须调用 `note_incomplete` 将 `complete` 置为 `false` 并记录清晰中文原因，
//!    绝不静默截断或伪报完整；
//! 3. 极端触发数量上限时，优先扫描并保留父侧未见终态（活跃/待探活）与最近激活的子智能体，
//!    并通过有界活跃抢救置换防止旧已完成项挤出正在运行的子智能体；未超限时恢复原生 BFS 相对顺序。

use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};
use std::path::Path;

use serde_json::Value;

use super::{
    ChildTranscriptProbe, ChildTranscriptSummary, DiscoveredSubagent, ScannedDiscovery,
    ScannedSubagent, SubagentObserver, child_id, collect_from_turns, inspect_child_transcript,
    is_workflow_child_rewound, local_store, needs_occupancy_check, note_incomplete,
    parent_reply_covers_latest_activation, summary_covers_latest_activation, valid_segment,
};

/// 单会话子智能体后代默认最大嵌套深度（防深层循环与失控扇出；触发时必须标记不完整）。
pub(crate) const MAX_DESCENDANT_DEPTH: usize = 16;
/// 单会话子智能体默认最大扫描数量（覆盖大型多轮/多代理会话；触发时必须标记不完整）。
pub(crate) const MAX_DESCENDANT_COUNT: usize = 2048;
/// 满额后探查队列残留 workflow 候选是否为有效溢出的最大探测次数，避免极端残留幽灵行放大磁盘 I/O。
const MAX_WORKFLOW_OVERFLOW_PROBES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ScanLimits {
    pub max_count: usize,
    pub max_depth: usize,
}

impl ScanLimits {
    pub(super) const DEFAULT: Self = Self {
        max_count: MAX_DESCENDANT_COUNT,
        max_depth: MAX_DESCENDANT_DEPTH,
    };
}

/// 仅凭父会话证据即可确认该子智能体必然落为终态（已终止、创建失败或已向父回信覆盖最后一次激活）。
/// 与 `evaluate_child_status` 保持数学一致：凡此处返回 `true` 者，后续必返回 `outcome.is_some()`，绝不可能是运行中项。
pub(super) fn is_likely_terminal_from_parent(rec: &DiscoveredSubagent) -> bool {
    rec.killed_at_ms
        .is_some_and(|k| k >= rec.last_activation_ms)
        || rec.spawn_failed
        || parent_reply_covers_latest_activation(rec).is_some()
}

/// 读取子转录后即可确认已落定终态（无需再做进程占用探活，且在极端触发数量上限时可被真活跃项置换）。
pub(super) fn is_confirmed_terminal_after_scan(
    rec: &DiscoveredSubagent,
    summary: &ChildTranscriptSummary,
) -> bool {
    if is_likely_terminal_from_parent(rec) {
        return true;
    }
    summary_covers_latest_activation(rec, summary)
        && ((summary.last_step_type == "PLANNER_RESPONSE"
            && summary.last_step_status == "DONE"
            && !summary.last_step_has_tools)
            || summary.last_step_type == "ERROR_MESSAGE"
            || matches!(
                summary.last_step_status.as_str(),
                "ERROR" | "FAILED" | "CANCELED" | "CANCELLED" | "INTERRUPTED"
            ))
}

fn candidate_activity_ts(rec: &DiscoveredSubagent) -> u64 {
    rec.last_activation_ms
        .max(rec.started_at_ms)
        .max(rec.fallback_updated_at_ms)
        .max(rec.last_reply_ms.unwrap_or(0))
        .max(rec.killed_at_ms.unwrap_or(0))
}

fn entry_activity_ts(rec: &DiscoveredSubagent, summary: &ChildTranscriptSummary) -> u64 {
    let semantic_ts = candidate_activity_ts(rec)
        .max(summary.last_step_ts_ms)
        .max(summary.first_step_ts_ms);
    if semantic_ts > 0 {
        semantic_ts
    } else {
        summary.mtime_ms
    }
}

fn workflow_discovered(
    native_id: String,
    parent_native_id: String,
    title: String,
    updated_at_ms: u64,
) -> DiscoveredSubagent {
    let display_name = if !title.trim().is_empty() {
        title
    } else {
        "Workflow 子智能体".to_owned()
    };
    DiscoveredSubagent {
        native_id,
        parent_native_id,
        name: display_name,
        type_name: "workflow".to_owned(),
        requested_model: String::new(),
        started_at_ms: 0,
        last_activation_ms: 0,
        fallback_updated_at_ms: updated_at_ms,
        activation_count: 1,
        last_reply_ms: None,
        reply_count: 0,
        killed_at_ms: None,
        spawn_failed: false,
    }
}

fn is_filtered_workflow_candidate(
    rec: &DiscoveredSubagent,
    depth: usize,
    summary: &ChildTranscriptSummary,
    parent_active: bool,
    workflow_events: &[(u64, bool)],
) -> bool {
    if rec.type_name != "workflow" {
        return false;
    }
    // 摘要库残留行或空会话在父空闲后若仍无在盘转录文件，点击详情会直接 404，不展示为幽灵子代理。
    if matches!(summary.probe, ChildTranscriptProbe::NotFound) && !parent_active {
        return true;
    }
    if depth == 0 {
        let child_ts = if summary.first_step_ts_ms > 0 {
            summary.first_step_ts_ms
        } else if summary.last_step_ts_ms > 0 {
            summary.last_step_ts_ms
        } else {
            rec.fallback_updated_at_ms
        };
        if is_workflow_child_rewound(child_ts, workflow_events) {
            return true;
        }
    }
    false
}

struct QueuedCandidate {
    rec: DiscoveredSubagent,
    depth: usize,
    likely_live: bool,
    activity_ts: u64,
    /// 确定性原生 BFS 路径 `(depth, [i_0, i_1, ..., i_depth])`，完全独立于优先队列弹出时序。
    origin_order: (usize, Vec<usize>),
    enqueue_seq: usize,
}

impl QueuedCandidate {
    fn new(
        rec: DiscoveredSubagent,
        depth: usize,
        origin_order: (usize, Vec<usize>),
        enqueue_seq: usize,
    ) -> Self {
        let likely_live = !is_likely_terminal_from_parent(&rec);
        let activity_ts = candidate_activity_ts(&rec);
        Self {
            rec,
            depth,
            likely_live,
            activity_ts,
            origin_order,
            enqueue_seq,
        }
    }

    fn priority_key(&self) -> (bool, u64, Reverse<usize>, usize) {
        // 消费优先级（最大堆）：
        // 1. 父侧未见终态（疑似运行中）严格优先于已明确终态，避免旧完成项挤出活跃子智能体；
        // 2. 最近激活/更新时间戳越新越优先；
        // 3. 嵌套层级越浅越优先；
        // 4. 同时间戳下较晚发现的新子智能体优先。
        (
            self.likely_live,
            self.activity_ts,
            Reverse(self.depth),
            self.enqueue_seq,
        )
    }
}

impl PartialEq for QueuedCandidate {
    fn eq(&self, other: &Self) -> bool {
        self.priority_key() == other.priority_key() && self.rec.native_id == other.rec.native_id
    }
}

impl Eq for QueuedCandidate {}

impl Ord for QueuedCandidate {
    fn cmp(&self, other: &Self) -> Ordering {
        self.priority_key()
            .cmp(&other.priority_key())
            .then_with(|| self.rec.native_id.cmp(&other.rec.native_id))
    }
}

impl PartialOrd for QueuedCandidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

struct OrderedEntry {
    origin_order: (usize, Vec<usize>),
    entry: ScannedSubagent,
    confirmed_terminal: bool,
    activity_ts: u64,
}

fn find_oldest_confirmed_terminal(entries: &[OrderedEntry]) -> Option<usize> {
    entries
        .iter()
        .enumerate()
        .filter(|(_, item)| item.confirmed_terminal)
        .min_by(|(_, a), (_, b)| {
            a.activity_ts
                .cmp(&b.activity_ts)
                .then_with(|| a.origin_order.cmp(&b.origin_order))
        })
        .map(|(idx, _)| idx)
}

fn record_depth_skipped(
    depth_skipped_ids: &mut HashSet<String>,
    depth_skipped_overflow: &mut bool,
    cap: usize,
    native_id: String,
) {
    if depth_skipped_ids.len() < cap {
        depth_skipped_ids.insert(native_id);
    } else {
        *depth_skipped_overflow = true;
    }
}

/// 仅当新路径 `(depth, origin_path)` 严格优于该 `native_id` 已知最优路径时才入堆：
/// 既能在 DAG 共享子孙场景中把先由深/晚活跃分支发现的节点松弛回更浅/更早的原生 BFS 路径，
/// 又保证任意环路径（深度严格增大）永不重入堆，确保算法严格收敛。
fn try_enqueue_candidate(
    root_parent_native_id: &str,
    rec: DiscoveredSubagent,
    depth: usize,
    origin_order: (usize, Vec<usize>),
    best_origin_by_id: &mut HashMap<String, (usize, Vec<usize>)>,
    heap: &mut BinaryHeap<QueuedCandidate>,
    next_seq: &mut usize,
) {
    if rec.native_id == root_parent_native_id {
        return;
    }
    let is_better = best_origin_by_id
        .get(&rec.native_id)
        .is_none_or(|best| origin_order < *best);
    if !is_better {
        return;
    }
    best_origin_by_id.insert(rec.native_id.clone(), origin_order.clone());
    let seq = *next_seq;
    *next_seq = next_seq.saturating_add(1);
    heap.push(QueuedCandidate::new(rec, depth, origin_order, seq));
}

#[allow(clippy::too_many_arguments)]
pub(super) fn scan_parent_subagents_with_limits(
    root_parent_thread_id: &str,
    root_parent_native_id: &str,
    parent_turns: &[Value],
    gemini_root: Option<&Path>,
    parent_active: bool,
    is_local: bool,
    preloaded_summary_children: Option<&BTreeMap<String, Vec<(String, String, u64)>>>,
    limits: ScanLimits,
) -> ScannedDiscovery {
    let mut initial_order: Vec<String> = Vec::new();
    let mut initial_map: BTreeMap<String, DiscoveredSubagent> = BTreeMap::new();
    let mut rewound_child_ids: HashSet<String> = HashSet::new();
    let mut workflow_events: Vec<(u64, bool)> = Vec::new();
    let mut has_run_workflow = false;
    for turn in parent_turns {
        let turn_ts = turn["turnStartedAtMs"]
            .as_u64()
            .or_else(|| turn["createdAt"].as_u64())
            .unwrap_or(0);
        if let Some(items) = turn["items"].as_array() {
            for item in items {
                if item["type"] == "dynamicToolCall"
                    && item["tool"].as_str() == Some("run_workflow")
                {
                    has_run_workflow = true;
                    let ts = item["startedAtMs"].as_u64().unwrap_or(turn_ts);
                    workflow_events.push((ts, true));
                }
            }
        }
    }
    let mut complete = true;
    let mut error: Option<String> = None;
    let mut needs_wsl_workflow_discovery = false;

    // 先从父会话本地转录提取全历史（含更早轮次），再合并内存实时轮次（覆盖尚未落盘的最新子智能体）。
    match gemini_root {
        None => {
            note_incomplete(
                &mut complete,
                &mut error,
                "无法定位此 AGY 实例的本地转录目录，子智能体列表可能不完整",
            );
        }
        Some(root) => match local_store::probe_local_transcript_file(root, root_parent_native_id) {
            local_store::TranscriptProbe::NotFound => {}
            local_store::TranscriptProbe::TooLarge => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "主会话本地转录超过 32 MiB 读取上限，子智能体列表可能不完整",
                );
            }
            local_store::TranscriptProbe::Found(path, _, _) => match std::fs::read_to_string(&path)
            {
                Err(_) => {
                    note_incomplete(
                        &mut complete,
                        &mut error,
                        "读取主会话本地转录失败，子智能体列表可能不完整",
                    );
                }
                Ok(text) => {
                    let mut observer = SubagentObserver::default();
                    let mut dummy_turns = Vec::new();
                    let mut had_corrupt = false;
                    // 与本地转录历史投影一致采用 collect_transcript_branches，/rewind 后不再列出被回退分支的幽灵子代理，
                    // 同时记录失效分支的子代理 ID 与 run_workflow 时间点，防止后续合并摘要库子会话时把已回退子代理复活。
                    let branches = local_store::collect_transcript_branches(&text);
                    for row in branches.active {
                        let Some((_, entry)) = row else {
                            had_corrupt = true;
                            observer.interrupt();
                            continue;
                        };
                        let ts_ms = entry["created_at"]
                            .as_str()
                            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                            .unwrap_or(0);
                        if entry["type"] == "PLANNER_RESPONSE"
                            && entry["tool_calls"].as_array().is_some_and(|calls| {
                                calls.iter().any(|call| {
                                    call["name"].as_str().map(str::trim) == Some("run_workflow")
                                })
                            })
                        {
                            has_run_workflow = true;
                            workflow_events.push((ts_ms, true));
                        }
                        observer.observe(root_parent_native_id, &entry, ts_ms, &mut dummy_turns);
                    }
                    for rewound_branch in branches.rewound {
                        let mut rewound_obs = SubagentObserver::default();
                        let mut rewound_dummy = Vec::new();
                        let mut branch_ts = 0u64;
                        for row in rewound_branch {
                            let Some((_, entry)) = row else {
                                rewound_obs.interrupt();
                                continue;
                            };
                            let ts_ms = entry["created_at"]
                                .as_str()
                                .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                                .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                                .unwrap_or(0);
                            if ts_ms > 0 {
                                branch_ts = if branch_ts == 0 {
                                    ts_ms
                                } else {
                                    branch_ts.min(ts_ms)
                                };
                            }
                            if entry["type"] == "PLANNER_RESPONSE"
                                && entry["tool_calls"].as_array().is_some_and(|calls| {
                                    calls.iter().any(|call| {
                                        call["name"].as_str().map(str::trim) == Some("run_workflow")
                                    })
                                })
                            {
                                workflow_events
                                    .push((if ts_ms > 0 { ts_ms } else { branch_ts }, false));
                            }
                            rewound_obs.observe(
                                root_parent_native_id,
                                &entry,
                                ts_ms,
                                &mut rewound_dummy,
                            );
                        }
                        for rec in rewound_obs.into_discovered() {
                            rewound_child_ids.insert(rec.native_id);
                        }
                    }
                    if had_corrupt {
                        note_incomplete(
                            &mut complete,
                            &mut error,
                            "主会话本地转录包含无法解析的记录，子智能体列表可能不完整",
                        );
                    }
                    for rec in observer.into_discovered() {
                        if !initial_map.contains_key(&rec.native_id) {
                            initial_order.push(rec.native_id.clone());
                        }
                        initial_map
                            .entry(rec.native_id.clone())
                            .and_modify(|existing| existing.merge_from(rec.clone()))
                            .or_insert(rec);
                    }
                }
            },
        },
    }

    for rec in collect_from_turns(root_parent_native_id, parent_turns) {
        if !initial_map.contains_key(&rec.native_id) {
            initial_order.push(rec.native_id.clone());
        }
        initial_map
            .entry(rec.native_id.clone())
            .and_modify(|existing| existing.merge_from(rec.clone()))
            .or_insert(rec);
    }

    let lookup_summary_children = |parent_id: &str,
                                   needs_wsl: &mut bool,
                                   complete: &mut bool,
                                   error: &mut Option<String>|
     -> Vec<(String, String, u64)> {
        if let Some(preloaded) = preloaded_summary_children {
            return preloaded.get(parent_id).cloned().unwrap_or_default();
        }
        if !is_local {
            *needs_wsl = true;
            return Vec::new();
        }
        match gemini_root {
            Some(root) => {
                let res =
                    local_store::find_summary_children_with_limit(root, parent_id, limits.max_count);
                if res.incomplete {
                    note_incomplete(
                        complete,
                        error,
                        res.incomplete_reason.unwrap_or_else(|| {
                            "部分摘要库暂时不可读，Workflow 子智能体列表可能不完整".to_owned()
                        }),
                    );
                }
                res.children
            }
            None => Vec::new(),
        }
    };

    // agy 1.5.22 将 `run_workflow` 子会话通过 `parent_conversation_id` 关联到父会话摘要库；
    // 当活跃父会话包含 `run_workflow` 调用时，只读补齐未在 `invoke_subagent` 出现且未被 `/rewind` 回退的 workflow 子会话。
    // 注意：workflow 子代理的 started_at_ms / last_activation_ms 置 0，仅保留 fallback_updated_at_ms 作为缺转录兜底，
    // 避免摘要库晚于末步落盘的 last_modified_time 破坏 summary_covers_latest_activation 或令耗时恒为 0ms。
    if has_run_workflow {
        for (child_native, title, updated_at_ms) in lookup_summary_children(
            root_parent_native_id,
            &mut needs_wsl_workflow_discovery,
            &mut complete,
            &mut error,
        ) {
            if !valid_segment(&child_native)
                || child_native == root_parent_native_id
                || initial_map.contains_key(&child_native)
                || rewound_child_ids.contains(&child_native)
            {
                continue;
            }
            initial_order.push(child_native.clone());
            initial_map.insert(
                child_native.clone(),
                workflow_discovered(
                    child_native,
                    root_parent_native_id.to_owned(),
                    title,
                    updated_at_ms,
                ),
            );
        }
    }

    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(root_parent_native_id.to_owned());

    // 记录每个节点已见最优原生 BFS 路径 `(depth, path)`，支持 DAG 共享子孙经更浅/更早路径松弛更新。
    let mut best_origin_by_id: HashMap<String, (usize, Vec<usize>)> = HashMap::new();
    best_origin_by_id.insert(root_parent_native_id.to_owned(), (0, Vec::new()));

    let mut heap: BinaryHeap<QueuedCandidate> = BinaryHeap::new();
    let mut next_seq: usize = 0;
    for (idx, key) in initial_order.into_iter().enumerate() {
        if let Some(rec) = initial_map.remove(&key) {
            try_enqueue_candidate(
                root_parent_native_id,
                rec,
                0,
                (0, vec![idx]),
                &mut best_origin_by_id,
                &mut heap,
                &mut next_seq,
            );
        }
    }

    let mut entries: Vec<OrderedEntry> = Vec::new();
    let mut entry_index_by_id: HashMap<String, usize> = HashMap::new();
    let mut expanded_depth_by_id: HashMap<String, usize> = HashMap::new();
    let mut truncated_by_count = false;
    let mut depth_skipped_ids: HashSet<String> = HashSet::new();
    let mut depth_skipped_overflow = false;
    let depth_skipped_cap = limits.max_count.saturating_add(64);
    let rescue_budget = limits.max_count.min(256);
    let mut rescue_probes: usize = 0;
    let mut workflow_overflow_probes: usize = 0;

    while let Some(candidate) = heap.pop() {
        let QueuedCandidate {
            rec,
            depth,
            likely_live,
            origin_order,
            ..
        } = candidate;

        // 丢弃已被更浅或更早路径取代的过时堆条目。
        if best_origin_by_id
            .get(&rec.native_id)
            .is_some_and(|best| origin_order > *best)
        {
            continue;
        }
        let Some(tid) = child_id(root_parent_thread_id, &rec.native_id) else {
            continue;
        };

        // AGY-014 DAG 松弛：若该节点此前已被深层/晚发现的活跃分支访问过，现在经严格更优的 (depth, path)
        // 再次到达，则原地修正其在 entries 中的 origin_order 与 parent_thread_id（绝不重占 max_count 名额），
        // 并在新深度落入合法展开范围时按保留的 nested_children / 摘要库子节点补展开后代。
        if visited.contains(&rec.native_id) {
            if depth >= limits.max_depth {
                continue;
            }
            let Some(&existing_idx) = entry_index_by_id.get(&rec.native_id) else {
                // 已被过滤的幽灵项或曾被活跃抢救淘汰出 entries 的终态项，保留在 visited 中绝不重占名额。
                continue;
            };
            let prev_expanded = expanded_depth_by_id.get(&rec.native_id).copied();
            let improved_origin = origin_order < entries[existing_idx].origin_order;
            let shallower = prev_expanded.is_none_or(|prev| depth < prev);
            if !improved_origin && !shallower {
                continue;
            }
            let next_parent_native = rec.parent_native_id.clone();
            let next_parent_tid = if next_parent_native == root_parent_native_id {
                root_parent_thread_id.to_owned()
            } else {
                child_id(root_parent_thread_id, &next_parent_native)
                    .unwrap_or_else(|| root_parent_thread_id.to_owned())
            };
            {
                let target = &mut entries[existing_idx];
                if improved_origin {
                    target.origin_order = origin_order.clone();
                    target.entry.parent_thread_id = next_parent_tid;
                    target.entry.summary.parent_message_count = target
                        .entry
                        .summary
                        .sender_message_counts
                        .get(&next_parent_native)
                        .copied()
                        .unwrap_or(0);
                    target.entry.rec.parent_native_id = next_parent_native;
                }
                target.entry.rec.merge_from(rec);
                target.confirmed_terminal =
                    is_confirmed_terminal_after_scan(&target.entry.rec, &target.entry.summary);
                target.activity_ts = entry_activity_ts(&target.entry.rec, &target.entry.summary);
                target.entry.needs_occupancy = needs_occupancy_check(
                    &target.entry.rec,
                    &target.entry.summary,
                    parent_active,
                );
            }
            if depth + 1 < limits.max_depth {
                let node_id = entries[existing_idx].entry.rec.native_id.clone();
                let is_workflow = entries[existing_idx].entry.rec.type_name == "workflow";
                let mut local_idx = 0usize;
                for nested in &entries[existing_idx].entry.summary.nested_children {
                    if nested.native_id != node_id {
                        let mut child_path = origin_order.1.clone();
                        child_path.push(local_idx);
                        try_enqueue_candidate(
                            root_parent_native_id,
                            nested.clone(),
                            depth + 1,
                            (depth + 1, child_path),
                            &mut best_origin_by_id,
                            &mut heap,
                            &mut next_seq,
                        );
                        local_idx = local_idx.saturating_add(1);
                    }
                }
                if is_workflow {
                    for (child_native, title, updated_at_ms) in lookup_summary_children(
                        &node_id,
                        &mut needs_wsl_workflow_discovery,
                        &mut complete,
                        &mut error,
                    ) {
                        if valid_segment(&child_native)
                            && child_native != node_id
                            && !rewound_child_ids.contains(&child_native)
                        {
                            let mut child_path = origin_order.1.clone();
                            child_path.push(local_idx);
                            try_enqueue_candidate(
                                root_parent_native_id,
                                workflow_discovered(
                                    child_native,
                                    node_id.clone(),
                                    title,
                                    updated_at_ms,
                                ),
                                depth + 1,
                                (depth + 1, child_path),
                                &mut best_origin_by_id,
                                &mut heap,
                                &mut next_seq,
                            );
                            local_idx = local_idx.saturating_add(1);
                        }
                    }
                }
                expanded_depth_by_id
                    .entry(node_id)
                    .and_modify(|prev| *prev = (*prev).min(depth))
                    .or_insert(depth);
            }
            continue;
        }

        if depth >= limits.max_depth {
            // 即使参数化传入 max_depth == 0，也必须先排除无盘幽灵或已 /rewind 回退的 workflow，避免误报深度截断。
            if rec.type_name == "workflow" {
                let summary = gemini_root
                    .map(|root| {
                        inspect_child_transcript(root, &rec.native_id, &rec.parent_native_id)
                    })
                    .unwrap_or_default();
                if is_filtered_workflow_candidate(
                    &rec,
                    depth,
                    &summary,
                    parent_active,
                    &workflow_events,
                ) {
                    visited.insert(rec.native_id);
                    continue;
                }
            }
            record_depth_skipped(
                &mut depth_skipped_ids,
                &mut depth_skipped_overflow,
                depth_skipped_cap,
                rec.native_id,
            );
            continue;
        }

        let at_capacity = entries.len() >= limits.max_count;
        let victim_idx = if at_capacity && likely_live && rescue_probes < rescue_budget {
            find_oldest_confirmed_terminal(&entries)
        } else {
            None
        };

        if at_capacity && victim_idx.is_none() {
            if truncated_by_count {
                // 已确认数量截断且无活跃抢救可能（堆顶已非疑似活跃 / 预算耗尽 / 已收录项全为活跃），立即终止扫描。
                break;
            }
            if rec.type_name != "workflow" {
                // 非 workflow 候选经去重和 ID 校验后必为有效条目，O(1) 确认数量截断并停止多余 I/O。
                truncated_by_count = true;
                break;
            }
            if workflow_overflow_probes >= MAX_WORKFLOW_OVERFLOW_PROBES {
                truncated_by_count = true;
                break;
            }
            workflow_overflow_probes = workflow_overflow_probes.saturating_add(1);
            visited.insert(rec.native_id.clone());
            let summary = gemini_root
                .map(|root| inspect_child_transcript(root, &rec.native_id, &rec.parent_native_id))
                .unwrap_or_default();
            if is_filtered_workflow_candidate(
                &rec,
                depth,
                &summary,
                parent_active,
                &workflow_events,
            ) {
                continue;
            }
            truncated_by_count = true;
            break;
        }

        if at_capacity {
            rescue_probes = rescue_probes.saturating_add(1);
        }

        visited.insert(rec.native_id.clone());
        let summary = gemini_root
            .map(|root| inspect_child_transcript(root, &rec.native_id, &rec.parent_native_id))
            .unwrap_or_default();

        if is_filtered_workflow_candidate(&rec, depth, &summary, parent_active, &workflow_events) {
            continue;
        }

        let confirmed_terminal = is_confirmed_terminal_after_scan(&rec, &summary);
        if at_capacity {
            // 通过 workflow 过滤后已确认存在超出上限的真实有效候选；若读盘结果实为终态则不置换，继续寻找真活跃项。
            truncated_by_count = true;
            if confirmed_terminal {
                continue;
            }
        }

        let parent_tid = if rec.parent_native_id == root_parent_native_id {
            root_parent_thread_id.to_owned()
        } else {
            child_id(root_parent_thread_id, &rec.parent_native_id)
                .unwrap_or_else(|| root_parent_thread_id.to_owned())
        };

        match summary.probe {
            ChildTranscriptProbe::TooLarge => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "部分子智能体本地转录超过 32 MiB 读取上限，状态或嵌套后代可能不完整",
                );
            }
            ChildTranscriptProbe::ReadError => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "读取部分子智能体本地转录失败，状态或嵌套后代可能不完整",
                );
            }
            ChildTranscriptProbe::Found if summary.had_corrupt_lines => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "部分子智能体本地转录包含无法解析的记录，状态可能不完整",
                );
            }
            _ => {}
        }

        if depth + 1 < limits.max_depth {
            let mut local_idx = 0usize;
            // 保留 summary.nested_children 不做 take 消费，以便 DAG 中同一节点后续经更浅/更早路径松弛时免重读盘即可补展开。
            for nested in &summary.nested_children {
                if nested.native_id != rec.native_id {
                    let mut child_path = origin_order.1.clone();
                    child_path.push(local_idx);
                    try_enqueue_candidate(
                        root_parent_native_id,
                        nested.clone(),
                        depth + 1,
                        (depth + 1, child_path),
                        &mut best_origin_by_id,
                        &mut heap,
                        &mut next_seq,
                    );
                    local_idx = local_idx.saturating_add(1);
                }
            }
            if rec.type_name == "workflow" {
                for (child_native, title, updated_at_ms) in lookup_summary_children(
                    &rec.native_id,
                    &mut needs_wsl_workflow_discovery,
                    &mut complete,
                    &mut error,
                ) {
                    if valid_segment(&child_native)
                        && child_native != rec.native_id
                        && !rewound_child_ids.contains(&child_native)
                    {
                        let mut child_path = origin_order.1.clone();
                        child_path.push(local_idx);
                        try_enqueue_candidate(
                            root_parent_native_id,
                            workflow_discovered(
                                child_native,
                                rec.native_id.clone(),
                                title,
                                updated_at_ms,
                            ),
                            depth + 1,
                            (depth + 1, child_path),
                            &mut best_origin_by_id,
                            &mut heap,
                            &mut next_seq,
                        );
                        local_idx = local_idx.saturating_add(1);
                    }
                }
            }
            expanded_depth_by_id.insert(rec.native_id.clone(), depth);
        } else {
            // AGY-014：到达安全深度上限时，保留 summary.nested_children 并收集所有尚未访问的合法新后代 ID；
            // 若该节点稍后经更浅路径松弛则补展开后代，扫描结束后若仍未进入 visited，则如实标记列表不完整。
            for nested in &summary.nested_children {
                if nested.native_id != rec.native_id
                    && !visited.contains(&nested.native_id)
                    && child_id(root_parent_thread_id, &nested.native_id).is_some()
                {
                    record_depth_skipped(
                        &mut depth_skipped_ids,
                        &mut depth_skipped_overflow,
                        depth_skipped_cap,
                        nested.native_id.clone(),
                    );
                }
            }
            if rec.type_name == "workflow" {
                for (child_native, _, _) in lookup_summary_children(
                    &rec.native_id,
                    &mut needs_wsl_workflow_discovery,
                    &mut complete,
                    &mut error,
                ) {
                    if child_native == rec.native_id
                        || !valid_segment(&child_native)
                        || visited.contains(&child_native)
                        || rewound_child_ids.contains(&child_native)
                        || child_id(root_parent_thread_id, &child_native).is_none()
                    {
                        continue;
                    }
                    if !parent_active
                        && let Some(root) = gemini_root
                        && matches!(
                            local_store::probe_local_transcript_file(root, &child_native),
                            local_store::TranscriptProbe::NotFound
                        )
                    {
                        continue;
                    }
                    record_depth_skipped(
                        &mut depth_skipped_ids,
                        &mut depth_skipped_overflow,
                        depth_skipped_cap,
                        child_native,
                    );
                }
            }
            expanded_depth_by_id.insert(rec.native_id.clone(), depth);
        }

        let activity_ts = entry_activity_ts(&rec, &summary);
        let needs_occupancy = needs_occupancy_check(&rec, &summary, parent_active);
        let entry_native_id = rec.native_id.clone();
        let ordered = OrderedEntry {
            origin_order,
            entry: ScannedSubagent {
                thread_id: tid,
                parent_thread_id: parent_tid,
                rec,
                summary,
                needs_occupancy,
            },
            confirmed_terminal,
            activity_ts,
        };
        if let Some(idx) = victim_idx {
            // 极端超限触发活跃项抢救置换旧终态条目（含可能作为中间父节点的旧终态项）时，
            // 同步更新 entry_index_by_id；前端与接口均以平铺列表消费，返回结果仍保持平铺可用且不误弃活跃后代。
            let evicted_id = entries[idx].entry.rec.native_id.clone();
            entry_index_by_id.remove(&evicted_id);
            entries[idx] = ordered;
            entry_index_by_id.insert(entry_native_id, idx);
        } else {
            let idx = entries.len();
            entries.push(ordered);
            entry_index_by_id.insert(entry_native_id, idx);
        }
    }

    let truncated_by_depth = depth_skipped_overflow
        || depth_skipped_ids
            .iter()
            .any(|native_id| !visited.contains(native_id));

    if truncated_by_count && truncated_by_depth {
        note_incomplete(
            &mut complete,
            &mut error,
            format!(
                "子智能体数量和嵌套深度均超过安全扫描上限（{} 个 / {} 层），列表未完整显示",
                limits.max_count, limits.max_depth
            ),
        );
    } else if truncated_by_count {
        note_incomplete(
            &mut complete,
            &mut error,
            format!(
                "子智能体数量超过安全扫描上限（{} 个），列表未完整显示",
                limits.max_count
            ),
        );
    } else if truncated_by_depth {
        note_incomplete(
            &mut complete,
            &mut error,
            format!(
                "子智能体嵌套超过安全深度上限（{} 层），部分深层后代未完整显示",
                limits.max_depth
            ),
        );
    }

    // 按确定性树路径恢复原生 BFS 相对顺序，保证任意深度未超限时与历史展示顺序完全一致。
    entries.sort_by(|a, b| a.origin_order.cmp(&b.origin_order));
    let entries = entries.into_iter().map(|item| item.entry).collect();

    ScannedDiscovery {
        entries,
        complete,
        error,
        needs_wsl_workflow_discovery,
    }
}
