//! 只读当前实例本地轨迹。只解码计时、用量及归属字段；不解析提示词、工具参数或响应头。
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use prost::Message;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use super::{local_store, transcript_metrics::Snapshot, turn_sync};
use crate::request_metrics::{RequestTotals, SessionSpeedAverage};

type PairedStepMap = BTreeMap<u64, (u64, u64, u64)>;

const MAX_SESSION_WITNESSES: usize = 4096;

#[derive(Clone, Default)]
struct PairedSnapshot {
    paired: PairedStepMap,
    ineligible: HashSet<u64>,
}

pub(super) struct TurnWitnessGroup {
    pub witnesses: Vec<Witness>,
    /// 失败/中断/取消轮次仅排除出多轮平均速度（与 Claude / Codex 统一口径）。
    pub exclude_from_avg: bool,
}

pub(super) struct SessionWitnesses {
    pub turns: Vec<TurnWitnessGroup>,
    pub current_turn_index: Option<usize>,
}

pub(super) struct SessionRequestTiming {
    pub current: RequestTotals,
    pub session_avg: SessionSpeedAverage,
}

/// 区分“成功读库并完成结算（含确认 0 步配对）”与“瞬态读库失败/一致性放弃/超时”，
/// 使上层与前端仅在确认无计时时清零速度，遇到瞬态不可用时保留当前轮已有快照不闪隐。
pub(super) enum TimingRead {
    Ok(SessionRequestTiming),
    Unavailable,
}

impl SessionRequestTiming {
    pub(super) fn apply(&self, metrics: &mut Value) {
        self.current.apply(metrics);
        self.session_avg.apply(metrics);
    }

    pub(super) fn apply_current_only(&self, metrics: &mut Value) {
        self.current.apply(metrics);
        if let Some(fields) = metrics.as_object_mut() {
            fields.remove("avgTokensPerSecond");
            fields.remove("avgSpeedTurns");
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Witness {
    pub step: u64,
    pub output: u64,
    pub at: u64,
}

#[derive(Clone, PartialEq, Message)]
struct Time {
    #[prost(int64, tag = "1")]
    seconds: i64,
    #[prost(int32, tag = "2")]
    nanos: i32,
}
impl Time {
    fn micros(&self) -> Option<u64> {
        if !(0..1_000_000_000).contains(&self.nanos) {
            return None;
        }
        u64::try_from(self.seconds)
            .ok()?
            .checked_mul(1_000_000)?
            .checked_add(self.nanos as u64 / 1000)
    }
}
#[derive(Clone, PartialEq, Message)]
struct Usage {
    #[prost(uint64, optional, tag = "3")]
    output: Option<u64>,
    #[prost(string, tag = "7")]
    message: String,
    #[prost(string, tag = "11")]
    response: String,
}
#[derive(Clone, PartialEq, Message)]
struct Step {
    #[prost(message, optional, tag = "1")]
    created: Option<Time>,
    #[prost(message, optional, tag = "7")]
    finished: Option<Time>,
    #[prost(message, optional, tag = "9")]
    usage: Option<Usage>,
    #[prost(string, tag = "12")]
    execution: String,
}
#[derive(Clone, PartialEq, Message)]
struct Chat {
    #[prost(message, optional, tag = "4")]
    usage: Option<Usage>,
    #[prost(message, optional, tag = "11")]
    first: Option<Time>,
    #[prost(message, optional, tag = "12")]
    stream: Option<Time>,
    #[prost(uint32, tag = "14")]
    retries: u32,
    #[prost(message, repeated, tag = "17")]
    attempts: Vec<Attempt>,
}
#[derive(Clone, PartialEq, Message)]
struct Attempt {
    #[prost(string, tag = "3")]
    error: String,
    #[prost(int32, tag = "5")]
    reason: i32,
}
#[derive(Clone, PartialEq, Message)]
struct Generation {
    #[prost(message, optional, tag = "1")]
    chat: Option<Chat>,
    #[prost(uint32, repeated, tag = "2")]
    indices: Vec<u32>,
    #[prost(string, tag = "4")]
    execution: String,
    #[prost(string, tag = "5")]
    error: String,
    #[prost(bytes = "vec", optional, tag = "7")]
    injected: Option<Vec<u8>>,
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct Key {
    idx: u64,
    execution: String,
    message: String,
    response: String,
    output: u64,
    created: u64,
    finished: u64,
}
type Cache = HashMap<PathBuf, HashMap<Key, i64>>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

enum GenMatch<'a> {
    Paired(&'a Key, u64, u64),
    Ineligible(&'a Key),
}

fn paired_generation<'a>(data: &[u8], keys: &'a BTreeMap<u64, Key>) -> Option<GenMatch<'a>> {
    let g = Generation::decode(data).ok()?;
    let mut candidates = g.indices.iter().filter_map(|i| keys.get(&u64::from(*i)));
    let (Some(k), None) = (candidates.next(), candidates.next()) else {
        return None;
    };
    if g.execution != k.execution {
        return None;
    }
    if !g.error.is_empty() || g.injected.is_some() {
        return Some(GenMatch::Ineligible(k));
    }
    let chat = g.chat?;
    let u = chat.usage?;
    if u.response != k.response || u.message != k.message || u.output != Some(k.output) {
        return None;
    }
    if chat.retries != 0
        || chat.attempts.len() > 1
        || chat
            .attempts
            .iter()
            .any(|a| !a.error.is_empty() || a.reason != 0)
    {
        return Some(GenMatch::Ineligible(k));
    }
    let Some(first_us) = chat.first.and_then(|t| t.micros()) else {
        return Some(GenMatch::Ineligible(k));
    };
    let Some(micros) = chat
        .stream
        .and_then(|t| t.micros())
        .and_then(|s| first_us.checked_add(s))
        .filter(|&m| m > 0)
    else {
        return Some(GenMatch::Ineligible(k));
    };
    Some(GenMatch::Paired(k, micros, first_us))
}

#[derive(Debug, PartialEq)]
struct DbState {
    dir: String,
    path: PathBuf,
    wal: bool,
    immutable: bool,
    stamp: Option<(u64, SystemTime)>,
    db_stamp: Option<(u64, SystemTime)>,
    wal_stamp: Option<(u64, SystemTime)>,
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct WslCacheKey {
    distribution: String,
    user: String,
    dir: String,
    id: String,
}

#[cfg(windows)]
#[derive(Clone)]
struct WslCacheEntry {
    db_stamp: (u64, SystemTime),
    wal_stamp: Option<(u64, SystemTime)>,
    witnesses: Vec<Witness>,
    snapshot: PairedSnapshot,
    step_hints: BTreeMap<u64, i64>,
    step_fps: BTreeMap<u64, String>,
}

#[cfg(windows)]
static WSL_CACHE: OnceLock<Mutex<HashMap<WslCacheKey, WslCacheEntry>>> = OnceLock::new();
/// 经 `crate::wsl_python::CachedScript` 短 `-c` 引导与 `stdin` 首行 Base64 传输 17.7 KiB 计时查询脚本，
/// 规避 Windows `CreateProcessW` 命令行长度限制与并发管道死锁。
#[cfg(windows)]
static WSL_REQUEST_TIMING_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new(
        "wsl_request_timing.py",
        include_str!("wsl_request_timing.py"),
    );

#[cfg(windows)]
fn is_unc_path(path: &Path) -> bool {
    path.components().any(|c| {
        matches!(
            c,
            std::path::Component::Prefix(p)
                if matches!(
                    p.kind(),
                    std::path::Prefix::UNC(..) | std::path::Prefix::VerbatimUNC(..)
                )
        )
    })
}

fn db_path(root: &Path, id: &str) -> Option<DbState> {
    let (transcript, _, _) = local_store::find_metrics_transcript_file(root, id)?;
    let dir = transcript
        .strip_prefix(root)
        .ok()?
        .components()
        .next()?
        .as_os_str()
        .to_str()?;
    if !local_store::valid_native_id(id) || !local_store::valid_app_data_dir(dir) {
        return None;
    }
    let name = format!("{id}.db");
    let (path, meta) =
        local_store::safe_descendant_path_checked(root, &[dir, "conversations", &name]).ok()??;
    if !meta.is_file() {
        return None;
    }
    let mut sidecars = [false; 3];
    let mut wal_stamp = None;
    for (idx, (present, suffix)) in sidecars
        .iter_mut()
        .zip(["-wal", "-shm", "-journal"])
        .enumerate()
    {
        let side = format!("{name}{suffix}");
        match std::fs::symlink_metadata(path.with_file_name(&side)) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Ok(_) => {
                let Some((_, m)) =
                    local_store::safe_descendant_path_checked(root, &[dir, "conversations", &side])
                        .ok()
                        .flatten()
                        .filter(|(_, m)| m.is_file())
                else {
                    return None;
                };
                *present = true;
                if idx == 0 {
                    wal_stamp = m.modified().ok().map(|t| (m.len(), t));
                }
            }
            _ => return None,
        }
    }
    let [wal, shm, journal] = sidecars;
    if wal != shm || wal && journal {
        // mode=ro 也可能创建缺失的 WAL 配套文件。官方 CLI 切换/回收文件期间不打开库，留给下一次统计。
        return None;
    }
    let mut header = [0u8; 20];
    std::fs::File::open(&path)
        .ok()?
        .read_exact(&mut header)
        .ok()?;
    if &header[..16] != b"SQLite format 3\0" {
        return None;
    }
    let immutable = match &header[18..] {
        [1, 1] if !wal && !journal => false,
        [2, 2] if wal && !journal => false,
        [2, 2] if !wal && !journal => true,
        _ => return None,
    };
    let db_stamp = meta.modified().ok().map(|t| (meta.len(), t));
    let stamp = if wal { None } else { Some(db_stamp?) };
    Some(DbState {
        dir: dir.to_owned(),
        path,
        wal,
        immutable,
        stamp,
        db_stamp,
        wal_stamp,
    })
}

#[cfg(test)]
pub(super) fn session_witnesses<T: std::borrow::Borrow<Value>>(
    turns: &[T],
    snapshot: &Snapshot,
) -> SessionWitnesses {
    session_witnesses_with_guard(turns, snapshot, None)
}

/// 收集当前会话有效分支中各轮（跳过侧边继承父轮、手动 `/compact` 轮，以及侧边早于分叉水位的父历史原生轮）
/// 的模型请求 witness，供本轮输出速度与多轮算术平均速度（用户要求 2026-12-10）共用同一原生轨迹快照核对。
pub(super) fn session_witnesses_with_guard<T: std::borrow::Borrow<Value>>(
    turns: &[T],
    snapshot: &Snapshot,
    side_fork_guard: Option<(Option<u64>, u64)>,
) -> SessionWitnesses {
    let user_step = |t: &Value| {
        t["id"]
            .as_str()?
            .strip_prefix("agy-local-turn-")?
            .parse::<u64>()
            .ok()
    };
    let skip_turn =
        |t: &Value| turn_sync::is_inherited_turn(t) || turn_sync::is_manual_compact_turn(t);
    // 先登记全部本地轮占用的原生 owner，防止混合会话中托管轮重复认领同一原生轮导致双算。
    let mut claimed_owners: HashSet<u64> = turns
        .iter()
        .map(std::borrow::Borrow::borrow)
        .filter(|t| !skip_turn(t))
        .filter_map(user_step)
        .collect();
    let eligible_snapshot_turns: Vec<Value> = match side_fork_guard {
        Some((Some(parent_last_ms), forked_at_ms)) => snapshot
            .turns
            .iter()
            .filter(|turn| {
                let ts = turn["turnStartedAtMs"].as_u64().filter(|&v| v > 0);
                match ts {
                    Some(ts) => !(ts <= parent_last_ms && ts < forked_at_ms),
                    None => true,
                }
            })
            .cloned()
            .collect(),
        _ => snapshot.turns.clone(),
    };
    let needs_match = turns
        .iter()
        .map(std::borrow::Borrow::borrow)
        .any(|t| !skip_turn(t) && user_step(t).is_none());
    let mut matched = if needs_match {
        turn_sync::match_usage_turns(turns, &eligible_snapshot_turns, false)
    } else {
        BTreeMap::new()
    };
    let last_index = turns.len().checked_sub(1);
    let mut result_turns = Vec::new();
    let mut current_turn_index = None;
    for (idx, turn) in turns.iter().enumerate() {
        let turn = turn.borrow();
        if skip_turn(turn) {
            continue;
        }
        let owners: Vec<u64> = if let Some(step) = user_step(turn) {
            vec![step]
        } else {
            matched
                .remove(&idx)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|i| eligible_snapshot_turns.get(i).and_then(user_step))
                .filter(|owner| claimed_owners.insert(*owner))
                .collect()
        };
        let mut seen_steps = HashSet::new();
        let mut turn_steps = Vec::new();
        for owner in owners {
            if let Some(steps) = snapshot.request_steps.get(&owner) {
                for &w in steps {
                    if seen_steps.insert(w.step) {
                        turn_steps.push(w);
                    }
                }
            }
        }
        if !turn_steps.is_empty() {
            if last_index == Some(idx) {
                current_turn_index = Some(result_turns.len());
            }
            let exclude_from_avg = matches!(
                turn["status"].as_str(),
                Some("failed" | "interrupted" | "cancelled")
            );
            result_turns.push(TurnWitnessGroup {
                witnesses: turn_steps,
                exclude_from_avg,
            });
        }
    }
    SessionWitnesses {
        turns: result_turns,
        current_turn_index,
    }
}

fn flatten_session_witnesses(session: &SessionWitnesses) -> Vec<Witness> {
    // 优先保证最新轮及尽可能多的近期轮次不超过 4096 步上限（与 WSL 脚本一致）。
    let mut by_step: BTreeMap<u64, Witness> = BTreeMap::new();
    for (idx, group) in session.turns.iter().enumerate().rev() {
        let is_current = session.current_turn_index == Some(idx);
        let new_steps = group
            .witnesses
            .iter()
            .filter(|w| !by_step.contains_key(&w.step))
            .count();
        if by_step.len() + new_steps <= MAX_SESSION_WITNESSES {
            for &w in &group.witnesses {
                by_step.entry(w.step).or_insert(w);
            }
        } else if is_current && by_step.is_empty() {
            for &w in group.witnesses.iter().rev().take(MAX_SESSION_WITNESSES) {
                by_step.entry(w.step).or_insert(w);
            }
        } else {
            break;
        }
    }
    by_step.into_values().collect()
}

fn aggregate_session_timing(
    session: &SessionWitnesses,
    snapshot: &PairedSnapshot,
) -> SessionRequestTiming {
    let mut current = RequestTotals::default();
    let mut session_avg = SessionSpeedAverage::default();
    for (idx, group) in session.turns.iter().enumerate() {
        let is_current = session.current_turn_index == Some(idx);
        let mut turn_totals = RequestTotals::default();
        let mut ok = true;
        let mut has_unresolved = false;
        for w in &group.witnesses {
            if let Some(&(output, micros, first_us)) = snapshot.paired.get(&w.step) {
                if output == w.output
                    && turn_totals
                        .add_with_first_token(output, micros, Some(first_us), 1)
                        .is_none()
                {
                    ok = false;
                    break;
                }
            } else if !snapshot.ineligible.contains(&w.step) {
                has_unresolved = true;
            }
        }
        if !ok {
            continue;
        }
        if is_current {
            current = turn_totals;
        }
        // 跳过非当前轮仍含未解决步的“半轮”（如 32 MiB 冷扫描截断或原生记录缺失），防止残缺历史轮污染均值；
        // 已确认不合资格的重试/错误步不计入 has_unresolved，当前轮允许按已结算步即时更新。
        if !group.exclude_from_avg && (is_current || !has_unresolved) {
            session_avg.add_turn(turn_totals);
        }
    }
    SessionRequestTiming {
        current,
        session_avg,
    }
}

#[cfg(test)]
pub(super) fn read(root: &Path, id: &str, witnesses: &[Witness]) -> Option<RequestTotals> {
    read_snapshot(root, id, witnesses, || {})
}

/// 读取指定实例与会话（当前轮及有效历史轮）的模型请求计时，同时结算本轮输出速度与多轮平均速度：
/// - 本机或静止 `immutable=1` 库直接用 `rusqlite` 只读打开；
/// - 用户要求（2026-12-09）：Windows 下 WSL 活跃会话库（带 `-wal`/`-shm` 等非 `immutable` UNC 路径）
///   不能经 9P 持有 SQLite 锁，改为在目标 WSL 发行版与用户内经无窗口 `python3` 只读查询，
///   并以 Windows 侧 `.db` / `-wal` 文件水位与 `witnesses` 做内存缓存，活跃期间仅增量解码新增步与当前轮。
pub(super) async fn read_session_for_config(
    config: &super::EnvConfig,
    root: &Path,
    id: &str,
    session: &SessionWitnesses,
) -> TimingRead {
    #[cfg(not(windows))]
    let _ = config;
    let all_witnesses = flatten_session_witnesses(session);
    if all_witnesses.is_empty() {
        return TimingRead::Ok(SessionRequestTiming {
            current: RequestTotals::default(),
            session_avg: SessionSpeedAverage::default(),
        });
    }
    let root_owned = root.to_path_buf();
    let id_owned = id.to_owned();
    let witnesses_owned = all_witnesses.clone();
    enum Dispatch {
        Done(Option<PairedSnapshot>),
        #[cfg(windows)]
        WslActive(DbState),
    }
    let Ok(dispatch) = tokio::task::spawn_blocking(move || {
        let Some(state) = db_path(&root_owned, &id_owned) else {
            return Dispatch::Done(None);
        };
        #[cfg(windows)]
        if !state.immutable && is_unc_path(&state.path) {
            return Dispatch::WslActive(state);
        }
        Dispatch::Done(read_paired_with_state(
            &root_owned,
            state,
            &id_owned,
            &witnesses_owned,
            || {},
        ))
    })
    .await
    else {
        return TimingRead::Unavailable;
    };
    let snapshot = match dispatch {
        Dispatch::Done(Some(snapshot)) => snapshot,
        Dispatch::Done(None) => return TimingRead::Unavailable,
        #[cfg(windows)]
        Dispatch::WslActive(state) => {
            if config.is_local() {
                return TimingRead::Unavailable;
            }
            let current_steps: HashSet<u64> = session
                .current_turn_index
                .and_then(|idx| session.turns.get(idx))
                .map(|g| g.witnesses.iter().map(|w| w.step).collect())
                .unwrap_or_default();
            let Some(snapshot) =
                read_wsl_paired(config, state, id, &all_witnesses, &current_steps).await
            else {
                return TimingRead::Unavailable;
            };
            snapshot
        }
    };
    TimingRead::Ok(aggregate_session_timing(session, &snapshot))
}

#[cfg(any(windows, test))]
#[allow(clippy::type_complexity)]
fn parse_wsl_timing_paired(
    bytes: &[u8],
    witnesses: &[Witness],
    prev_paired: Option<&PairedSnapshot>,
    prev_hints: Option<&BTreeMap<u64, i64>>,
    prev_fps: Option<&BTreeMap<u64, String>>,
) -> Option<(PairedSnapshot, BTreeMap<u64, i64>, BTreeMap<u64, String>)> {
    let parsed: Value = serde_json::from_slice(bytes).ok()?;
    let rows = parsed.get("paired")?.as_array()?;
    let wanted: BTreeMap<u64, u64> = witnesses.iter().map(|w| (w.step, w.output)).collect();
    let mut paired = PairedStepMap::new();
    let mut ineligible = HashSet::new();
    let mut step_hints = BTreeMap::new();
    for row in rows {
        let arr = row.as_array()?;
        if arr.len() != 5 {
            return None;
        }
        let step = arr[0].as_u64()?;
        let output = arr[1].as_u64()?;
        let micros = arr[2].as_u64()?;
        let first_us = arr[3].as_u64()?;
        let gen_idx = arr[4].as_i64()?;
        if micros == 0 || wanted.get(&step) != Some(&output) || paired.contains_key(&step) {
            return None;
        }
        paired.insert(step, (output, micros, first_us));
        step_hints.insert(step, gen_idx);
    }
    if let Some(items) = parsed.get("ineligible").and_then(Value::as_array) {
        for item in items {
            let arr = item.as_array()?;
            if arr.len() != 2 {
                return None;
            }
            let step = arr[0].as_u64()?;
            let gen_idx = arr[1].as_i64()?;
            if !wanted.contains_key(&step) || paired.contains_key(&step) {
                return None;
            }
            ineligible.insert(step);
            step_hints.insert(step, gen_idx);
        }
    }
    let mut step_fps = BTreeMap::new();
    if let Some(fps) = parsed.get("fingerprints").and_then(Value::as_object) {
        for (k, v) in fps {
            if let (Ok(step), Some(fp)) = (k.parse::<u64>(), v.as_str())
                && wanted.contains_key(&step)
                && fp.len() == 16
            {
                step_fps.insert(step, fp.to_owned());
            }
        }
    }
    if let Some(reused) = parsed.get("reused").and_then(Value::as_array) {
        for item in reused {
            let step = item.as_u64()?;
            let expected_out = *wanted.get(&step)?;
            if paired.contains_key(&step) || ineligible.contains(&step) {
                return None;
            }
            let prev = prev_paired?;
            if let Some(&(out, micros, first_us)) = prev.paired.get(&step) {
                if out != expected_out || micros == 0 {
                    return None;
                }
                paired.insert(step, (out, micros, first_us));
            } else if prev.ineligible.contains(&step) {
                ineligible.insert(step);
            } else {
                return None;
            }
            if let Some(&hint) = prev_hints.and_then(|m| m.get(&step)) {
                step_hints.insert(step, hint);
            }
            if let Some(fp) = prev_fps.and_then(|m| m.get(&step)) {
                step_fps.entry(step).or_insert_with(|| fp.clone());
            }
        }
    }
    Some((PairedSnapshot { paired, ineligible }, step_hints, step_fps))
}

#[cfg(test)]
fn parse_wsl_timing_output(
    bytes: &[u8],
    witnesses: &[Witness],
) -> Option<(RequestTotals, Vec<i64>)> {
    let (snapshot, step_hints, _) = parse_wsl_timing_paired(bytes, witnesses, None, None, None)?;
    let mut totals = RequestTotals::default();
    for &(output, micros, first_us) in snapshot.paired.values() {
        totals.add_with_first_token(output, micros, Some(first_us), 1)?;
    }
    let hints: Vec<i64> = step_hints.into_values().collect();
    Some((totals, hints))
}

#[cfg(windows)]
async fn read_wsl_paired(
    config: &super::EnvConfig,
    state: DbState,
    id: &str,
    witnesses: &[Witness],
    current_turn_steps: &HashSet<u64>,
) -> Option<PairedSnapshot> {
    if !local_store::valid_native_id(id)
        || !local_store::valid_app_data_dir(&state.dir)
        || !crate::preferences::valid_distribution_name(&config.distribution)
        || !local_store::valid_wsl_username(&config.user)
    {
        return None;
    }
    let key = WslCacheKey {
        distribution: config.distribution.clone(),
        user: config.user.clone(),
        dir: state.dir.clone(),
        id: id.to_owned(),
    };
    let cache = WSL_CACHE.get_or_init(Default::default);
    let prev_entry = {
        let guard = cache.lock().ok()?;
        if let Some(entry) = guard.get(&key) {
            if let Some(db_stamp) = state.db_stamp
                && (!state.wal || state.wal_stamp.is_some())
                && entry.db_stamp == db_stamp
                && entry.wal_stamp == state.wal_stamp
                && entry.witnesses == witnesses
            {
                return Some(entry.snapshot.clone());
            }
            Some(entry.clone())
        } else {
            None
        }
    };

    // 仅对已解析且不属于当前轮的历史步发送 steps 指纹做轻量核验，
    // 跳过重解码历史 gen_metadata 大 BLOB，避免长会话活跃轮询超过 4 秒超时。
    let mut cached_fps: BTreeMap<String, String> = BTreeMap::new();
    let mut cached_ineligible: Vec<u64> = Vec::new();
    let mut hints: Vec<i64> = Vec::new();
    if let Some(entry) = &prev_entry {
        let prev_by_step: HashMap<u64, Witness> =
            entry.witnesses.iter().map(|w| (w.step, *w)).collect();
        let mut reused_candidates = HashSet::new();
        for w in witnesses {
            if current_turn_steps.contains(&w.step) {
                continue;
            }
            let is_ineligible = entry.snapshot.ineligible.contains(&w.step);
            let resolved = entry.snapshot.paired.contains_key(&w.step) || is_ineligible;
            if resolved
                && prev_by_step.get(&w.step) == Some(w)
                && let Some(fp) = entry.step_fps.get(&w.step)
            {
                cached_fps.insert(w.step.to_string(), fp.clone());
                if is_ineligible {
                    cached_ineligible.push(w.step);
                }
                reused_candidates.insert(w.step);
            }
        }
        let mut seen_hints = HashSet::new();
        for w in witnesses {
            if !reused_candidates.contains(&w.step)
                && let Some(&gidx) = entry.step_hints.get(&w.step)
                && seen_hints.insert(gidx)
            {
                hints.push(gidx);
            }
        }
    }

    let payload = serde_json::to_vec(&serde_json::json!({
        "dir": state.dir,
        "id": id,
        "witnesses": witnesses
            .iter()
            .map(|w| [w.step, w.output, w.at])
            .collect::<Vec<_>>(),
        "hints": hints,
        "cached_fps": cached_fps,
        "cached_ineligible": cached_ineligible,
    }))
    .ok()?;

    let mut command =
        crate::wsl_python::build_wsl_python_command(&crate::wsl_python::WslPythonCommandOptions {
            distribution: &config.distribution,
            user: &config.user,
            cd: Some("~"),
            login_shell: false,
            python_args: &[],
            script_label: WSL_REQUEST_TIMING_SCRIPT.label(),
            capture_stderr: true,
        });
    let child = command.spawn().ok()?;
    let stdin_payload = WSL_REQUEST_TIMING_SCRIPT.encode_payload(&payload);
    let output = crate::wsl_python::run_child_with_stdin(
        child,
        stdin_payload,
        Duration::from_secs(4),
        512 * 1024,
        4 * 1024,
    )
    .await
    .ok()?;
    if !output.status.success() {
        let wsl_err =
            super::wsl_lifecycle::extract_wsl_system_error(&output.stdout, &output.stderr);
        let stdout_decoded = super::wsl_lifecycle::decode_wsl_output(&output.stdout);
        let stderr_decoded = super::wsl_lifecycle::decode_wsl_output(&output.stderr);
        if wsl_err.is_some()
            || super::wsl_lifecycle::is_wsl_service_resource_error(
                &stdout_decoded,
                output.status.code(),
            )
            || super::wsl_lifecycle::is_wsl_service_resource_error(
                &stderr_decoded,
                output.status.code(),
            )
        {
            let detail = wsl_err
                .or_else(|| (!stderr_decoded.is_empty()).then_some(stderr_decoded))
                .or_else(|| (!stdout_decoded.is_empty()).then_some(stdout_decoded))
                .unwrap_or_else(|| format!("wsl.exe 异常退出（{}）", output.status));
            super::wsl_lifecycle::record_wsl_system_failure(&config.distribution, &detail);
        }
        return None;
    }
    super::wsl_lifecycle::record_wsl_success(&config.distribution);
    let out_buf = output.stdout;
    let (snapshot, next_hints, next_fps) = parse_wsl_timing_paired(
        &out_buf,
        witnesses,
        prev_entry.as_ref().map(|e| &e.snapshot),
        prev_entry.as_ref().map(|e| &e.step_hints),
        prev_entry.as_ref().map(|e| &e.step_fps),
    )?;
    if let Some(db_stamp) = state.db_stamp
        && (!state.wal || state.wal_stamp.is_some())
        && let Ok(mut guard) = cache.lock()
    {
        if guard.len() >= 64 && !guard.contains_key(&key) {
            guard.clear();
        }
        guard.insert(
            key,
            WslCacheEntry {
                db_stamp,
                wal_stamp: state.wal_stamp,
                witnesses: witnesses.to_vec(),
                snapshot: snapshot.clone(),
                step_hints: next_hints,
                step_fps: next_fps,
            },
        );
    }
    Some(snapshot)
}

#[cfg(test)]
fn read_snapshot(
    root: &Path,
    id: &str,
    witnesses: &[Witness],
    after_steps: impl FnOnce(),
) -> Option<RequestTotals> {
    if witnesses.is_empty() {
        return None;
    }
    let state = db_path(root, id)?;
    let snapshot = read_paired_with_state(root, state, id, witnesses, after_steps)?;
    let mut totals = RequestTotals::default();
    for &(output, micros, first_us) in snapshot.paired.values() {
        totals.add_with_first_token(output, micros, Some(first_us), 1)?;
    }
    Some(totals)
}

fn read_paired_with_state(
    root: &Path,
    state: DbState,
    id: &str,
    witnesses: &[Witness],
    after_steps: impl FnOnce(),
) -> Option<PairedSnapshot> {
    let path = &state.path;
    #[cfg(windows)]
    if !state.immutable && is_unc_path(path) {
        // 活跃 WSL 库不能从 Windows 经 9P 取 SQLite 锁；同步入口仅用于本机/测试，WSL 活跃库须走 read_for_config。
        return None;
    }
    let uri = local_store::sqlite_discovery_uri(path, state.immutable).ok()?;
    let db = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    // 本机活跃 WAL 只读快照允许短暂等待 100ms 跨过 agy 检查点表头锁；非 WAL 维持 0ms 避免阻塞写方。
    db.busy_timeout(if state.wal {
        Duration::from_millis(100)
    } else {
        Duration::ZERO
    })
    .ok()?;
    // WAL 快照不挡写方提交。回滚日志不持跨查询的事务：每次取出一块数据即释放语句，再解码或拿缓存锁。
    let tx = if state.wal {
        Some(db.unchecked_transaction().ok()?)
    } else {
        None
    };
    let conn: &Connection = tx.as_deref().unwrap_or(&db);
    let version = || {
        conn.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
            .ok()
    };
    let before = version()?;
    let cascade: String = conn
        .query_row("SELECT cascade_id FROM trajectory_meta", [], |r| r.get(0))
        .ok()?;
    if cascade != id {
        return None;
    }
    let wanted: BTreeMap<_, _> = witnesses.iter().map(|w| (w.step, w)).collect();
    let mut keys = BTreeMap::new();
    {
        // agy 会对超出活跃窗口的早期步骤执行滑动归档，把 steps.status 从 3（DONE）改写为 5（CLEARED）
        // 但仍保留完整 metadata 与 gen_metadata；witnesses 已在转录层按 status=="DONE" 过滤错误步，
        // 纳入归档态 5 避免长会话早期有效轮次从平均速度持续漏算，同时继续排除取消（6）与错误（7）。
        let mut stmt = conn.prepare("SELECT metadata FROM steps WHERE idx=?1 AND step_type=15 AND status IN (3, 5) AND length(metadata)<=65536").ok()?;
        for (&idx, w) in &wanted {
            use rusqlite::OptionalExtension;
            let Some(bytes) = stmt
                .query_row([idx], |r| r.get::<_, Vec<u8>>(0))
                .optional()
                .ok()?
            else {
                continue;
            };
            let Ok(s) = Step::decode(&bytes[..]) else {
                continue;
            };
            let (Some(usage), Some(created), Some(finished)) = (
                s.usage,
                s.created.and_then(|t| t.micros()),
                s.finished.and_then(|t| t.micros()),
            ) else {
                continue;
            };
            if usage.output != Some(w.output)
                || created / 1_000_000 != w.at / 1000
                || finished <= created
                || [&usage.response, &usage.message, &s.execution]
                    .iter()
                    .any(|v| v.is_empty() || v.len() > 512)
            {
                continue;
            }
            keys.insert(
                idx,
                Key {
                    idx,
                    execution: s.execution,
                    message: usage.message,
                    response: usage.response,
                    output: w.output,
                    created,
                    finished,
                },
            );
        }
    }
    after_steps();
    let cache = CACHE.get_or_init(Default::default);
    let hints: Vec<i64> = {
        let all = cache.lock().ok()?;
        keys.values()
            .filter_map(|k| all.get(path)?.get(k).copied())
            .collect()
    };
    let mut paired = HashMap::new();
    let mut ineligible: HashSet<&Key> = HashSet::new();
    let mut locations = HashMap::new();
    let mut checked = HashSet::new();
    // 只缓存查找位置（含已确认因重试/错误不合资格的 gen_idx）。每次读取仍重新按主键核对身份，
    // 既杜绝过期缓存，又避免单个历史重试步触发每 2 秒 32 MiB 全表扫描。
    let mut by_idx = conn
        .prepare("SELECT data FROM gen_metadata WHERE idx=?1 AND length(data)<=8388608")
        .ok()?;
    for index in hints {
        if !checked.insert(index) {
            continue;
        }
        use rusqlite::OptionalExtension;
        if let Some(data) = by_idx
            .query_row([index], |r| r.get::<_, Vec<u8>>(0))
            .optional()
            .ok()?
            && let Some(hit) = paired_generation(&data, &keys)
        {
            match hit {
                GenMatch::Paired(k, us, first_us) => {
                    ineligible.remove(k);
                    paired.insert(k, (us, first_us));
                    locations.insert(k.clone(), index);
                }
                GenMatch::Ineligible(k) => {
                    if !paired.contains_key(k) {
                        ineligible.insert(k);
                        locations.insert(k.clone(), index);
                    }
                }
            }
        }
    }
    // 其余只查实际 gen.step_indices；冷读有界，不能用数组位置或下一步的开始时间补缺。
    if paired.len() + ineligible.len() < keys.len() {
        let mut stmt = conn.prepare("SELECT idx FROM gen_metadata WHERE length(data)<=8388608 ORDER BY idx DESC LIMIT 8192").ok()?;
        let indexes = stmt
            .query_map([], |r| r.get::<_, i64>(0))
            .ok()?
            .collect::<rusqlite::Result<Vec<_>>>()
            .ok()?;
        let mut bytes = 0;
        for index in indexes {
            if checked.contains(&index) {
                continue;
            }
            use rusqlite::OptionalExtension;
            let Some(data) = by_idx
                .query_row([index], |r| r.get::<_, Vec<u8>>(0))
                .optional()
                .ok()?
            else {
                continue;
            };
            bytes += data.len();
            if bytes > 32 * 1024 * 1024 {
                break;
            }
            if let Some(hit) = paired_generation(&data, &keys) {
                match hit {
                    GenMatch::Paired(k, us, first_us) => {
                        ineligible.remove(k);
                        paired.insert(k, (us, first_us));
                        locations.insert(k.clone(), index);
                    }
                    GenMatch::Ineligible(k) => {
                        if !paired.contains_key(k) {
                            ineligible.insert(k);
                            locations.insert(k.clone(), index);
                        }
                    }
                }
            }
            if paired.len() + ineligible.len() == keys.len() {
                break;
            }
        }
    }
    let mut result = PairedStepMap::new();
    let mut ids = HashSet::new();
    for (k, &(us, first_us)) in &paired {
        if !ids.insert(&k.response) {
            return None;
        }
        result.insert(k.idx, (k.output, us, first_us));
    }
    let ineligible_steps: HashSet<u64> = ineligible.into_iter().map(|k| k.idx).collect();
    if !state.wal && (version()? != before || db_path(root, id)? != state) {
        // 任一外部提交、主文件替换或 WAL/日志模式切换都不能拼成半旧半新的请求样本。
        return None;
    }
    drop(by_idx);
    drop(tx);
    let mut all = cache.lock().ok()?;
    if all.len() >= 64 && !all.contains_key(path) {
        all.clear();
    }
    // 增量合并位置缓存，避免局部截断覆盖丢失先前已缓存的历史轮位置。
    let entry = all.entry(path.clone()).or_default();
    if entry.len() + locations.len() > 8192 {
        entry.clear();
    }
    entry.extend(locations);
    Some(PairedSnapshot {
        paired: result,
        ineligible: ineligible_steps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_generation_time_joins_explicit_steps_and_admits_new_settlements() {
        let dir = tempfile::tempdir().unwrap();
        let product = dir.path().join("antigravity-cli");
        let logs = product.join("brain/test/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("transcript_full.jsonl"), "{}\n").unwrap();
        std::fs::create_dir_all(product.join("conversations")).unwrap();
        let db = Connection::open(product.join("conversations/test.db")).unwrap();
        db.execute_batch("CREATE TABLE trajectory_meta(cascade_id TEXT); INSERT INTO trajectory_meta VALUES('test');
            CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata BLOB);
            CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);").unwrap();
        let w = [
            Witness {
                step: 10,
                output: 70,
                at: 100_000,
            },
            Witness {
                step: 20,
                output: 130,
                at: 200_000,
            },
        ];
        let make = |idx: u32, o: u64, sec: i64, ms: i32| {
            let usage = Usage {
                output: Some(o),
                message: format!("msg-{idx}"),
                response: format!("resp-{idx}"),
            };
            let step = Step {
                created: Some(Time {
                    seconds: sec,
                    nanos: 0,
                }),
                finished: Some(Time {
                    seconds: sec + 1,
                    nanos: ms * 1_000_000,
                }),
                execution: "exec".into(),
                usage: Some(usage.clone()),
            };
            let generation = Generation {
                indices: vec![idx, idx + 1],
                execution: "exec".into(),
                chat: Some(Chat {
                    usage: Some(usage),
                    first: Some(Time {
                        seconds: 0,
                        nanos: ms * 1_000_000,
                    }),
                    stream: Some(Time {
                        seconds: 1,
                        nanos: 0,
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            };
            (step, generation)
        };
        let (a, ga) = make(10, 70, 100, 750);
        let (b, gb) = make(20, 130, 200, 250);
        db.execute("INSERT INTO steps VALUES(10,15,3,?1)", [a.encode_to_vec()])
            .unwrap();
        db.execute(
            "INSERT INTO gen_metadata VALUES(1,?1)",
            [ga.encode_to_vec()],
        )
        .unwrap();
        let mut v = json!({});
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["tokensPerSecond"], 40.0);
        db.execute("INSERT INTO steps VALUES(20,15,3,?1)", [b.encode_to_vec()])
            .unwrap();
        let mut wrong = gb.clone();
        wrong
            .chat
            .as_mut()
            .unwrap()
            .usage
            .as_mut()
            .unwrap()
            .response = "wrong".into();
        db.execute(
            "INSERT INTO gen_metadata VALUES(2,?1)",
            [wrong.encode_to_vec()],
        )
        .unwrap();
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["timedRequests"], 1);
        db.execute(
            "INSERT INTO gen_metadata VALUES(3,?1)",
            [gb.encode_to_vec()],
        )
        .unwrap();
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["timedRequests"], 2);
        assert_eq!(v["requestDurationMs"], 3000.0);
        assert_eq!(v["tokensPerSecond"], 200.0 / 3.0);
        db.busy_timeout(Duration::ZERO).unwrap();
        let mode: String = db
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "delete");
        let changing = read_snapshot(dir.path(), "test", &w, || {
            // 在两段读取之间从另一个连接立即提交；若统计仍持读事务，这里会直接得到 SQLITE_BUSY。
            db.execute(
                "UPDATE gen_metadata SET data=?1 WHERE idx=3",
                [wrong.encode_to_vec()],
            )
            .unwrap();
        });
        assert!(changing.is_none(), "不能采用跨过一次外部提交的混合快照");
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(
            v["timedRequests"], 1,
            "原生记录被改写后缓存位置不能恢复旧速度"
        );
        db.execute("DELETE FROM gen_metadata WHERE idx=1", [])
            .unwrap();
        v["outputTokens"] = json!(200);
        v["steps"] = json!(2);
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert!(v.get("tokensPerSecond").is_none() && v.get("requestDurationMs").is_none());
        assert_eq!(
            (v["outputTokens"].as_u64(), v["steps"].as_u64()),
            (Some(200), Some(2))
        );
        db.execute(
            "INSERT INTO gen_metadata VALUES(1,?1)",
            [ga.encode_to_vec()],
        )
        .unwrap();
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(
            v["tokensPerSecond"], 40.0,
            "证据重现时由原生数据恢复，不用旧速度"
        );
        db.execute_batch("PRAGMA journal_mode=WAL; UPDATE trajectory_meta SET cascade_id='test';")
            .unwrap();
        let file = product.join("conversations/test.db");
        assert!(file.with_extension("db-wal").exists() && file.with_extension("db-shm").exists());
        assert!(db_path(dir.path(), "test").unwrap().wal);
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["timedRequests"], 1);
        drop(db);
        assert!(db_path(dir.path(), "test").unwrap().immutable);
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        let (wal, shm) = (file.with_extension("db-wal"), file.with_extension("db-shm"));
        assert!(
            !wal.exists() && !shm.exists(),
            "只读已关闭的库不能创建配套文件"
        );
        std::fs::write(wal, []).unwrap();
        assert!(read(dir.path(), "test", &w).is_none());
        assert!(!shm.exists(), "配套文件不全时不打开原生库");
    }

    #[test]
    fn parse_wsl_timing_output_validates_witnesses_and_computes_speed() {
        let w = [
            Witness {
                step: 10,
                output: 70,
                at: 100_000,
            },
            Witness {
                step: 20,
                output: 130,
                at: 200_000,
            },
        ];
        let payload = br#"{"paired":[[10,70,1750000,750000,1],[20,130,1250000,250000,2]]}"#;
        let (totals, hints) = parse_wsl_timing_output(payload, &w).unwrap();
        assert_eq!(hints, vec![1, 2]);
        let mut metrics = json!({});
        totals.apply(&mut metrics);
        // (70 + 130) / (1.75 + 1.25) = 200 / 3 = 66.6667 tk/s，平均首字 = (750 + 250) / 2 = 500ms
        assert_eq!(metrics["timedRequests"], 2);
        assert_eq!(metrics["timedOutputTokens"], 200);
        assert_eq!(metrics["requestDurationMs"], 3000.0);
        assert_eq!(metrics["avgFirstTokenMs"], 500);
        assert!((metrics["tokensPerSecond"].as_f64().unwrap() - 200.0 / 3.0).abs() < 1e-6);

        // 拒绝 null、未请求的 step、篡改的 output、重复 step、零耗时或非法格式。
        assert!(parse_wsl_timing_output(b"null", &w).is_none());
        assert!(parse_wsl_timing_output(br#"{"paired":[[99,70,1000000,100000,1]]}"#, &w).is_none());
        assert!(parse_wsl_timing_output(br#"{"paired":[[10,71,1000000,100000,1]]}"#, &w).is_none());
        assert!(
            parse_wsl_timing_output(
                br#"{"paired":[[10,70,1000000,100000,1],[10,70,1000000,100000,2]]}"#,
                &w
            )
            .is_none()
        );
        assert!(parse_wsl_timing_output(br#"{"paired":[[10,70,0,0,1]]}"#, &w).is_none());
        // 首字耗时大于总耗时时不计入 avgFirstTokenMs，但保留速度。
        let (bad_ft, _) =
            parse_wsl_timing_output(br#"{"paired":[[10,70,1000000,2000000,1]]}"#, &w).unwrap();
        let mut m2 = json!({});
        bad_ft.apply(&mut m2);
        assert_eq!(m2["tokensPerSecond"], 70.0);
        assert!(m2.get("avgFirstTokenMs").is_none());
    }

    #[test]
    fn session_average_speed_skips_inherited_compact_failed_zero_and_truncated_turns() {
        let snap = Snapshot {
            turns: vec![
                json!({"id": "agy-local-turn-1", "turnStartedAtMs": 10_000, "_metricsUserHash": elves_core::sha256_hex("hi")}),
                json!({"id": "agy-local-turn-5", "turnStartedAtMs": 20_000, "_metricsUserHash": elves_core::sha256_hex("q1")}),
                json!({"id": "agy-local-turn-10", "turnStartedAtMs": 30_000, "_metricsUserHash": elves_core::sha256_hex("q2")}),
            ],
            request_steps: BTreeMap::from([
                (
                    1,
                    vec![Witness {
                        step: 2,
                        output: 1000,
                        at: 10_000,
                    }],
                ),
                (
                    3,
                    vec![Witness {
                        step: 4,
                        output: 800,
                        at: 15_000,
                    }],
                ),
                (
                    5,
                    vec![
                        Witness {
                            step: 6,
                            output: 100,
                            at: 20_000,
                        },
                        Witness {
                            step: 7,
                            output: 200,
                            at: 25_000,
                        },
                    ],
                ),
                (
                    8,
                    vec![Witness {
                        step: 9,
                        output: 0,
                        at: 27_000,
                    }],
                ),
                (
                    10,
                    vec![Witness {
                        step: 11,
                        output: 40,
                        at: 30_000,
                    }],
                ),
                (
                    12,
                    vec![Witness {
                        step: 13,
                        output: 500,
                        at: 35_000,
                    }],
                ),
            ]),
            checkpoints: vec![],
            usage: json!({}),
            unassigned_usage: json!({}),
            last_context_usage: None,
            complete: true,
        };
        // 第 1 轮为侧边继承父轮、第 2 轮为手动压缩轮（均跳过）；第 3 轮 300tk/3s = 100tk/s；
        // 第 4 轮为 0 输出轮（不进均值）；第 5 轮为失败轮（不进均值）；第 6 轮 40tk/1s = 40tk/s。
        let turns = vec![
            json!({"id": "agy-local-turn-1", "_agyInheritedHistory": true}),
            json!({"id": "agy-local-turn-3", "items": [{"type": "contextCompaction", "source": "manual"}]}),
            json!({"id": "agy-local-turn-5"}),
            json!({"id": "agy-local-turn-8"}),
            json!({"id": "agy-local-turn-12", "status": "failed"}),
            json!({"id": "agy-local-turn-10"}),
        ];
        let session = session_witnesses(&turns, &snap);
        assert_eq!(session.turns.len(), 4);
        assert_eq!(session.current_turn_index, Some(3));
        let paired_snap = PairedSnapshot {
            paired: BTreeMap::from([
                (2, (1000, 1_000_000, 100_000)),
                (4, (800, 1_000_000, 100_000)),
                (6, (100, 1_000_000, 200_000)),
                (7, (200, 2_000_000, 400_000)),
                (9, (0, 1_000_000, 100_000)),
                (11, (40, 1_000_000, 300_000)),
                (13, (500, 1_000_000, 100_000)),
            ]),
            ineligible: HashSet::new(),
        };
        let mut metrics = json!({});
        aggregate_session_timing(&session, &paired_snap).apply(&mut metrics);
        assert_eq!(metrics["tokensPerSecond"], 40.0);
        assert_eq!(metrics["avgTokensPerSecond"], 70.0);
        assert_eq!(metrics["avgSpeedTurns"], 2);

        // 历史轮存在未解决步（既非 paired 也非 ineligible，例如截断或记录缺失）时，跳过该残缺半轮；
        // 但若缺失步已被确认为 ineligible（重试/错误步），仍用该轮其余有效步参与均值。
        let half_turn_snap = PairedSnapshot {
            paired: BTreeMap::from([
                (6, (100, 1_000_000, 200_000)),
                (11, (40, 1_000_000, 300_000)),
            ]),
            ineligible: HashSet::new(),
        };
        let mut trunc_metrics = json!({});
        aggregate_session_timing(&session, &half_turn_snap).apply(&mut trunc_metrics);
        assert_eq!(trunc_metrics["tokensPerSecond"], 40.0);
        assert_eq!(trunc_metrics["avgTokensPerSecond"], 40.0);
        assert_eq!(trunc_metrics["avgSpeedTurns"], 1);

        let inelig_turn_snap = PairedSnapshot {
            paired: BTreeMap::from([
                (6, (100, 1_000_000, 200_000)),
                (11, (40, 1_000_000, 300_000)),
            ]),
            ineligible: HashSet::from([7]),
        };
        let mut inelig_metrics = json!({});
        aggregate_session_timing(&session, &inelig_turn_snap).apply(&mut inelig_metrics);
        assert_eq!(inelig_metrics["tokensPerSecond"], 40.0);
        assert_eq!(inelig_metrics["avgTokensPerSecond"], 70.0);
        assert_eq!(inelig_metrics["avgSpeedTurns"], 2);

        // 单轮有效时同样输出平均速度
        let single_turns = vec![json!({"id": "agy-local-turn-10"})];
        let single_session = session_witnesses(&single_turns, &snap);
        let mut single_metrics = json!({});
        aggregate_session_timing(&single_session, &paired_snap).apply(&mut single_metrics);
        assert_eq!(single_metrics["tokensPerSecond"], 40.0);
        assert_eq!(single_metrics["avgTokensPerSecond"], 40.0);
        assert_eq!(single_metrics["avgSpeedTurns"], 1);

        // WSL 增量复用（reused）与 ineligible 解析联动校验
        let wsl_witnesses = vec![
            Witness {
                step: 6,
                output: 100,
                at: 20_000,
            },
            Witness {
                step: 7,
                output: 200,
                at: 25_000,
            },
            Witness {
                step: 11,
                output: 40,
                at: 30_000,
            },
        ];
        let prev_hints = BTreeMap::from([(6, 101), (7, 102)]);
        let prev_fps = BTreeMap::from([
            (6, "0123456789abcdef".to_owned()),
            (7, "fedcba9876543210".to_owned()),
        ]);
        let wsl_bytes = br#"{"paired":[[11,40,1000000,300000,103]],"ineligible":[],"reused":[6,7],"fingerprints":{"11":"1111222233334444"},"truncated":false}"#;
        let (wsl_snap, next_hints, _) = parse_wsl_timing_paired(
            wsl_bytes,
            &wsl_witnesses,
            Some(&paired_snap),
            Some(&prev_hints),
            Some(&prev_fps),
        )
        .unwrap();
        assert_eq!(next_hints.get(&6), Some(&101));
        assert_eq!(next_hints.get(&11), Some(&103));
        let mut wsl_metrics = json!({});
        let two_turn_session = session_witnesses(
            &[
                json!({"id": "agy-local-turn-5"}),
                json!({"id": "agy-local-turn-10"}),
            ],
            &snap,
        );
        aggregate_session_timing(&two_turn_session, &wsl_snap).apply(&mut wsl_metrics);
        assert_eq!(wsl_metrics["tokensPerSecond"], 40.0);
        assert_eq!(wsl_metrics["avgTokensPerSecond"], 70.0);
        assert_eq!(wsl_metrics["avgSpeedTurns"], 2);
    }

    #[test]
    fn read_paired_accepts_cleared_status_5_and_rejects_canceled_and_error_statuses() {
        let dir = tempfile::tempdir().unwrap();
        let product = dir.path().join("antigravity-cli");
        let logs = product.join("brain/archived/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("transcript_full.jsonl"), "{}\n").unwrap();
        std::fs::create_dir_all(product.join("conversations")).unwrap();
        let db = Connection::open(product.join("conversations/archived.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE trajectory_meta(cascade_id TEXT); INSERT INTO trajectory_meta VALUES('archived');
             CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata BLOB);
             CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);",
        )
        .unwrap();
        let insert = |idx: u32, status: i64, out: u64, sec: i64| {
            let usage = Usage {
                output: Some(out),
                message: format!("m-{idx}"),
                response: format!("r-{idx}"),
            };
            let step = Step {
                created: Some(Time {
                    seconds: sec,
                    nanos: 0,
                }),
                finished: Some(Time {
                    seconds: sec + 1,
                    nanos: 0,
                }),
                execution: "exec".into(),
                usage: Some(usage.clone()),
            };
            let generation = Generation {
                indices: vec![idx],
                execution: "exec".into(),
                chat: Some(Chat {
                    usage: Some(usage),
                    first: Some(Time {
                        seconds: 0,
                        nanos: 200_000_000,
                    }),
                    stream: Some(Time {
                        seconds: 0,
                        nanos: 800_000_000,
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            };
            db.execute(
                "INSERT INTO steps VALUES(?1,15,?2,?3)",
                rusqlite::params![idx, status, step.encode_to_vec()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO gen_metadata VALUES(?1,?2)",
                rusqlite::params![idx, generation.encode_to_vec()],
            )
            .unwrap();
        };
        // status=5（滑动归档 CLEARED）与 status=3（DONE）均应配对；status=6（取消）与 status=7（错误）保持排除。
        insert(1, 5, 100, 100);
        insert(2, 3, 200, 200);
        insert(3, 6, 300, 300);
        insert(4, 7, 400, 400);
        let w = [
            Witness {
                step: 1,
                output: 100,
                at: 100_000,
            },
            Witness {
                step: 2,
                output: 200,
                at: 200_000,
            },
            Witness {
                step: 3,
                output: 300,
                at: 300_000,
            },
            Witness {
                step: 4,
                output: 400,
                at: 400_000,
            },
        ];
        let mut metrics = json!({});
        read(dir.path(), "archived", &w)
            .unwrap()
            .apply(&mut metrics);
        assert_eq!(metrics["timedRequests"], 2);
        assert_eq!(metrics["timedOutputTokens"], 300);
        assert_eq!(metrics["tokensPerSecond"], 150.0);
    }

    #[tokio::test]
    async fn read_session_distinguishes_transient_unavailable_from_confirmed_empty_timing() {
        let dir = tempfile::tempdir().unwrap();
        let product = dir.path().join("antigravity-cli");
        let logs = product.join("brain/empty-check/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("transcript_full.jsonl"), "{}\n").unwrap();
        std::fs::create_dir_all(product.join("conversations")).unwrap();
        let db_file = product.join("conversations/empty-check.db");
        {
            let db = Connection::open(&db_file).unwrap();
            db.execute_batch(
                "CREATE TABLE trajectory_meta(cascade_id TEXT); INSERT INTO trajectory_meta VALUES('empty-check');
                 CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata BLOB);
                 CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);",
            )
            .unwrap();
        }
        let session = SessionWitnesses {
            turns: vec![TurnWitnessGroup {
                witnesses: vec![Witness {
                    step: 1,
                    output: 100,
                    at: 100_000,
                }],
                exclude_from_avg: false,
            }],
            current_turn_index: Some(0),
        };
        let cfg = super::super::EnvConfig::default();
        // 成功打开库但未匹配到任何有效计时 -> TimingRead::Ok(current.is_empty())
        match read_session_for_config(&cfg, dir.path(), "empty-check", &session).await {
            TimingRead::Ok(t) => assert!(t.current.is_empty() && t.session_avg.average().is_none()),
            TimingRead::Unavailable => panic!("成功读库但 0 步配对应返回 Ok(empty)"),
        }
        // 仅存在残缺 -wal 无 -shm（切换瞬间）-> TimingRead::Unavailable
        std::fs::write(db_file.with_extension("db-wal"), []).unwrap();
        assert!(matches!(
            read_session_for_config(&cfg, dir.path(), "empty-check", &session).await,
            TimingRead::Unavailable
        ));
    }

    #[test]
    #[ignore = "显式指定本机原生会话、输入步骤与可选的末步水位，离线回放，不请求模型"]
    fn replay_native_request_metrics() {
        let root = PathBuf::from(std::env::var_os("ELVES_REPLAY_GEMINI_ROOT").unwrap());
        let id = std::env::var("ELVES_REPLAY_AGY_ID").unwrap();
        let start: u64 = std::env::var("ELVES_REPLAY_USER_STEP")
            .unwrap()
            .parse()
            .unwrap();
        let end = std::env::var("ELVES_REPLAY_LAST_STEP")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(u64::MAX);
        let snap = super::super::transcript_metrics::read(&root, &id)
            .unwrap()
            .unwrap();
        let steps: Vec<_> = snap.request_steps[&start]
            .iter()
            .copied()
            .filter(|w| w.step <= end)
            .collect();
        let mut metrics = json!({});
        read(&root, &id, &steps).unwrap().apply(&mut metrics);
        assert!(
            metrics["timedRequests"]
                .as_u64()
                .is_some_and(|n| n > 0 && n <= steps.len() as u64)
        );
        println!("witnesses={} final={metrics}", steps.len());
        if std::env::var_os("ELVES_REPLAY_TRACE").is_some() {
            let (mut previous, mut clears, mut drops, mut above90) = (0, 0, 0, 0);
            let (mut peak, mut peak_step) = (0.0, 0);
            for (i, w) in steps.iter().enumerate() {
                let mut point = json!({});
                if let Some(totals) = read(&root, &id, &steps[..=i]) {
                    totals.apply(&mut point);
                }
                let count = point["timedRequests"].as_u64().unwrap_or(0);
                let rate = point["tokensPerSecond"].as_f64();
                clears += u64::from(previous > 0 && rate.is_none());
                drops += u64::from(count < previous);
                above90 += u64::from(rate.is_some_and(|v| v >= 90.0));
                if let Some(r) = rate.filter(|r| *r > peak) {
                    (peak, peak_step) = (r, w.step);
                }
                if i == 0 {
                    println!("first={point}");
                }
                previous = count;
            }
            println!(
                "prefixes={} becameUnknown={clears} coverageDrops={drops} cumulativeAtLeast90={above90} peakStep={peak_step} peak={peak:.4}",
                steps.len()
            );
        }
    }
}
