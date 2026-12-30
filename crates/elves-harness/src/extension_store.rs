//! 跨实例扩展矩阵（Skills 与 MCP 共用）的并发锁、单飞读缓存、增量补丁、HTTP 调度与传输公共层。
//!
//! 关键并发不变式：
//! - 源目录/仓库读写锁（`read_registry` / `write_registry`）：结构性变更持写锁，开关与同步持读锁；
//! - 实例级互斥锁（`instance_lock`）：同一 `instanceId` 内串行保护原生配置与 CAS 修订号，跨实例完全并发，单锁无死锁；
//! - 写缓存与序号原子绑定：`patch_instances` / `invalidate` 均在 `read_cache` 写锁临界区内递增 `mutation_seq`，
//!   保证 `snapshotSeq` 与缓存快照包含集合严格单调一致，彻底杜绝并发补丁乱序导致前端丢弃最新状态。
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::{Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard, watch};

pub(crate) mod actions;
pub(crate) mod http;
#[cfg(test)]
pub(crate) mod tests;
pub(crate) mod transport;

#[cfg(not(test))]
pub(crate) const EXTENSION_SNAPSHOT_FRESH_TTL: Duration = Duration::from_secs(15);
#[cfg(test)]
pub(crate) const EXTENSION_SNAPSHOT_FRESH_TTL: Duration = Duration::ZERO;

struct CachedSnapshot<Live> {
    loaded_at: Instant,
    sidebar_key: Option<Vec<String>>,
    mutation_seq: u64,
    live: Arc<Live>,
}

struct InflightRead<Live, Err> {
    id: u64,
    started_at: Instant,
    force: bool,
    sidebar_key: Option<Vec<String>>,
    rx: watch::Receiver<Option<Result<(Arc<Live>, u64), Err>>>,
}

/// 懒初始化单实例协调器槽位：统一封装 `OnceLock` 与默认 `EXTENSION_SNAPSHOT_FRESH_TTL`。
pub(crate) struct ExtensionStoreCell<Live, Err>(OnceLock<ExtensionStoreCoordinator<Live, Err>>);

impl<Live, Err> ExtensionStoreCell<Live, Err>
where
    Live: Clone + Send + Sync + 'static,
    Err: Clone + Send + Sync + 'static,
{
    pub(crate) const fn new() -> Self {
        Self(OnceLock::new())
    }

    pub(crate) fn get(&'static self) -> &'static ExtensionStoreCoordinator<Live, Err> {
        self.0
            .get_or_init(|| ExtensionStoreCoordinator::new(EXTENSION_SNAPSHOT_FRESH_TTL))
    }
}

pub(crate) struct ExtensionStoreCoordinator<Live, Err> {
    ttl: Duration,
    registry_lock: RwLock<()>,
    instance_locks: std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>,
    mutation_seq: AtomicU64,
    inflight_seq: AtomicU64,
    read_cache: std::sync::RwLock<HashMap<PathBuf, CachedSnapshot<Live>>>,
    read_inflight: std::sync::Mutex<HashMap<PathBuf, InflightRead<Live, Err>>>,
}

impl<Live, Err> ExtensionStoreCoordinator<Live, Err>
where
    Live: Clone + Send + Sync + 'static,
    Err: Clone + Send + Sync + 'static,
{
    pub(crate) fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            registry_lock: RwLock::new(()),
            instance_locks: std::sync::Mutex::new(HashMap::new()),
            mutation_seq: AtomicU64::new(1),
            inflight_seq: AtomicU64::new(1),
            read_cache: std::sync::RwLock::new(HashMap::new()),
            read_inflight: std::sync::Mutex::new(HashMap::new()),
        }
    }

    pub(crate) async fn read_registry(&self) -> RwLockReadGuard<'_, ()> {
        self.registry_lock.read().await
    }

    pub(crate) async fn write_registry(&self) -> RwLockWriteGuard<'_, ()> {
        self.registry_lock.write().await
    }

    pub(crate) fn instance_lock(&self, instance_id: &str) -> Arc<Mutex<()>> {
        let mut guard = self
            .instance_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .entry(instance_id.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub(crate) fn current_seq(&self) -> u64 {
        self.mutation_seq.load(Ordering::SeqCst)
    }

    /// 必须在持有 `read_cache` 写锁时调用，保证序号分配顺序与缓存写入顺序严格一致。
    fn bump_seq_locked(&self, state_dir: &Path) -> u64 {
        let next = self.mutation_seq.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut guard) = self.read_inflight.lock() {
            guard.remove(state_dir);
        }
        next
    }

    /// 失效指定 `state_dir` 的读缓存与在途只读请求，并单调递增代次序号。
    pub(crate) fn invalidate(&self, state_dir: &Path) -> u64 {
        let mut guard = self.read_cache.write().unwrap_or_else(|e| e.into_inner());
        guard.remove(state_dir);
        self.bump_seq_locked(state_dir)
    }

    /// 仅当全量扫描期间未发生任何写入/失效（`started_seq == current_seq()`）时回写读缓存。
    pub(crate) fn store_loaded(
        &self,
        state_dir: &Path,
        sidebar_key: Option<Vec<String>>,
        started_seq: u64,
        live: &Arc<Live>,
    ) {
        if self.ttl.is_zero() || self.current_seq() != started_seq {
            return;
        }
        if let Ok(mut guard) = self.read_cache.write() {
            if self.current_seq() != started_seq {
                return;
            }
            guard.insert(
                state_dir.to_path_buf(),
                CachedSnapshot {
                    loaded_at: Instant::now(),
                    sidebar_key,
                    mutation_seq: started_seq,
                    live: live.clone(),
                },
            );
        }
    }

    /// 在 `read_cache` 写锁临界区内原子递增 `mutation_seq` 并原地补丁已修改实例快照（不延长原 `loaded_at` TTL）。
    /// 若缓存未命中、已过期、版本不匹配或补丁回调返回 `false`，则移除旧缓存并返回 `None`（由调用方全量重扫）。
    pub(crate) fn patch_instances<RevFn, PatchFn>(
        &self,
        state_dir: &Path,
        sidebar_key: Option<&Vec<String>>,
        expected_rev: &str,
        rev_of: RevFn,
        patch_fn: PatchFn,
    ) -> Option<(Arc<Live>, u64)>
    where
        RevFn: Fn(&Live) -> &str,
        PatchFn: FnOnce(&mut Live) -> bool,
    {
        let mut guard = self.read_cache.write().unwrap_or_else(|e| e.into_inner());
        let seq = self.bump_seq_locked(state_dir);
        if self.ttl.is_zero() {
            guard.remove(state_dir);
            return None;
        }
        let valid_base = guard.get(state_dir).is_some_and(|cached| {
            cached.loaded_at.elapsed() < self.ttl
                && cached.sidebar_key.as_ref() == sidebar_key
                && rev_of(&cached.live) == expected_rev
        });
        if !valid_base {
            guard.remove(state_dir);
            return None;
        }
        let existing = guard.get_mut(state_dir)?;
        let mut next_live = (*existing.live).clone();
        if !patch_fn(&mut next_live) {
            guard.remove(state_dir);
            return None;
        }
        let patched = Arc::new(next_live);
        existing.live = patched.clone();
        existing.mutation_seq = seq;
        Some((patched, seq))
    }

    /// 按实例 ID 原地替换缓存中的单/多实例快照；空更新或缺失目标时自动失效缓存回退全量重扫。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn patch_snapshot_vec<Snap, IdFn, RevFn, SnapsFn>(
        &self,
        state_dir: &Path,
        sidebar_key: Option<&Vec<String>>,
        expected_rev: &str,
        updated_snapshots: Vec<Snap>,
        id_of: IdFn,
        rev_of: RevFn,
        snaps_mut: SnapsFn,
    ) -> Option<(Arc<Live>, u64)>
    where
        IdFn: Fn(&Snap) -> &str,
        RevFn: Fn(&Live) -> &str,
        SnapsFn: Fn(&mut Live) -> &mut Vec<Snap>,
    {
        if updated_snapshots.is_empty() {
            self.invalidate(state_dir);
            return None;
        }
        let mut by_id: HashMap<String, Snap> = updated_snapshots
            .into_iter()
            .map(|snap| (id_of(&snap).to_owned(), snap))
            .collect();
        self.patch_instances(state_dir, sidebar_key, expected_rev, rev_of, |next_live| {
            for slot in snaps_mut(next_live) {
                if let Some(updated) = by_id.remove(id_of(slot)) {
                    *slot = updated;
                }
            }
            by_id.is_empty()
        })
    }

    /// 面向 `OnceLock` 静态协调器的短期热缓存 + 单飞合并读取（纯安全 Rust，零 `unsafe`）。
    pub(crate) async fn load_cached<Fut, MakeLoader>(
        &'static self,
        state_dir: &Path,
        force: bool,
        sidebar_key: Option<Vec<String>>,
        make_loader: MakeLoader,
    ) -> Result<(Arc<Live>, u64), Err>
    where
        Fut: Future<Output = Result<(Arc<Live>, u64), Err>> + Send + 'static,
        MakeLoader: Fn() -> Fut,
    {
        if !force && !self.ttl.is_zero() {
            if let Ok(guard) = self.read_cache.read()
                && let Some(cached) = guard.get(state_dir)
                && cached.loaded_at.elapsed() < self.ttl
                && cached.sidebar_key == sidebar_key
            {
                return Ok((cached.live.clone(), cached.mutation_seq));
            }
        }

        let min_started_at = force.then(Instant::now);
        let dir_buf = state_dir.to_path_buf();
        let rx = {
            let mut inflight = self.read_inflight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = inflight.get(&dir_buf)
                && (!force || existing.force)
                && (force || existing.sidebar_key == sidebar_key)
                && min_started_at.is_none_or(|min_at| existing.started_at >= min_at)
            {
                existing.rx.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                let id = self.inflight_seq.fetch_add(1, Ordering::Relaxed);
                let started_at = Instant::now();
                inflight.insert(
                    dir_buf.clone(),
                    InflightRead {
                        id,
                        started_at,
                        force,
                        sidebar_key,
                        rx: rx.clone(),
                    },
                );
                let fut = make_loader();
                let dir_owned = dir_buf.clone();
                struct InflightCleanupGuard<
                    Live: Clone + Send + Sync + 'static,
                    Err: Clone + Send + Sync + 'static,
                > {
                    coordinator: &'static ExtensionStoreCoordinator<Live, Err>,
                    dir: PathBuf,
                    id: u64,
                }
                impl<Live: Clone + Send + Sync + 'static, Err: Clone + Send + Sync + 'static> Drop
                    for InflightCleanupGuard<Live, Err>
                {
                    fn drop(&mut self) {
                        if let Ok(mut guard) = self.coordinator.read_inflight.lock()
                            && guard
                                .get(&self.dir)
                                .is_some_and(|entry| entry.id == self.id)
                        {
                            guard.remove(&self.dir);
                        }
                    }
                }
                tokio::spawn(async move {
                    let _cleanup = InflightCleanupGuard {
                        coordinator: self,
                        dir: dir_owned,
                        id,
                    };
                    let res = fut.await;
                    let _ = tx.send(Some(res));
                });
                rx
            }
        };
        let mut rx = rx;
        loop {
            if let Some(res) = rx.borrow().clone() {
                return res;
            }
            if rx.changed().await.is_err() {
                return make_loader().await;
            }
        }
    }
}

pub(crate) trait InstanceSnapshotId {
    fn instance_id(&self) -> &str;
}

#[derive(Clone)]
pub(crate) struct ExtensionLiveState<Meta, Snap> {
    pub meta: Meta,
    pub rev: String,
    pub snapshots: Vec<Snap>,
}

impl<Meta, Snap> std::ops::Deref for ExtensionLiveState<Meta, Snap> {
    type Target = Meta;

    fn deref(&self) -> &Self::Target {
        &self.meta
    }
}

pub(crate) trait PatchableLiveState {
    type Snapshot;

    fn registry_rev(&self) -> &str;
    fn snapshots_mut(&mut self) -> &mut Vec<Self::Snapshot>;
    fn snapshot_id(snap: &Self::Snapshot) -> &str;
}

impl<Meta, Snap: InstanceSnapshotId> PatchableLiveState for ExtensionLiveState<Meta, Snap> {
    type Snapshot = Snap;

    fn registry_rev(&self) -> &str {
        &self.rev
    }

    fn snapshots_mut(&mut self) -> &mut Vec<Self::Snapshot> {
        &mut self.snapshots
    }

    fn snapshot_id(snap: &Self::Snapshot) -> &str {
        snap.instance_id()
    }
}

impl<Live, Err> ExtensionStoreCoordinator<Live, Err>
where
    Live: Clone + Send + Sync + 'static,
    Err: Clone + Send + Sync + 'static,
{
    /// 按条件回写本次全量扫描结果并返回标准 `(live, sidebar_key, started_seq)` 元组。
    pub(crate) fn finish_load(
        &self,
        state_dir: &Path,
        sidebar_key: Option<Vec<String>>,
        started_seq: u64,
        store_cache: bool,
        live: Live,
    ) -> (Arc<Live>, Option<Vec<String>>, u64) {
        let live = Arc::new(live);
        if store_cache {
            self.store_loaded(state_dir, sidebar_key.clone(), started_seq, &live);
        }
        (live, sidebar_key, started_seq)
    }

    pub(crate) fn patch_live_snapshots(
        &self,
        state_dir: &Path,
        sidebar_key: Option<&Vec<String>>,
        expected_rev: &str,
        updated_snapshots: Vec<Live::Snapshot>,
    ) -> Option<(Arc<Live>, u64)>
    where
        Live: PatchableLiveState,
    {
        self.patch_snapshot_vec(
            state_dir,
            sidebar_key,
            expected_rev,
            updated_snapshots,
            Live::snapshot_id,
            Live::registry_rev,
            Live::snapshots_mut,
        )
    }
}

pub(crate) fn sorted_sidebar_key(ids: Option<&HashSet<String>>) -> Option<Vec<String>> {
    ids.map(|set| {
        let mut v: Vec<String> = set.iter().cloned().collect();
        v.sort();
        v
    })
}

pub(crate) fn with_snapshot_seq(mut body: Value, seq: u64) -> Value {
    if let Some(obj) = body.as_object_mut() {
        obj.insert("snapshotSeq".into(), json!(seq));
    }
    body
}

/// 校验并按 `instanceId` 去重保序解析 `toggleBatch` 的 `targets` 列表（单次上限 64 个实例）。
pub(crate) fn dedup_toggle_batch_targets(
    payload: &Value,
    missing_rev_message: &'static str,
) -> Result<Vec<(String, String)>, (u16, &'static str)> {
    let raw_targets = payload["targets"]
        .as_array()
        .filter(|arr| !arr.is_empty() && arr.len() <= 64)
        .ok_or((400, "请指定至少 1 个目标会话实例"))?;
    let mut dedup = Vec::with_capacity(raw_targets.len());
    let mut seen = HashSet::new();
    for item in raw_targets {
        let inst_id = item["instanceId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or((400, "批量开关项缺少目标会话实例 ID"))?;
        let expected_rev = item["expectedInstanceRevision"]
            .as_str()
            .ok_or((400, missing_rev_message))?;
        if seen.insert(inst_id.to_owned()) {
            dedup.push((inst_id.to_owned(), expected_rev.to_owned()));
        }
    }
    Ok(dedup)
}

/// 统一构造 `toggleBatch` 中单个实例失败项 JSON（供前端识别冲突/未知结果并提示）。
pub(crate) fn batch_failure_item(
    instance_id: String,
    label: String,
    code: u16,
    message: String,
    error_code: Option<&'static str>,
    outcome_unknown: bool,
    conflict_instance_id: Option<String>,
) -> Value {
    let mut item = json!({
        "instanceId": instance_id,
        "label": label,
        "code": code,
        "message": message,
    });
    if let Some(ec) = error_code {
        item["errorCode"] = json!(ec);
    }
    if outcome_unknown {
        item["outcomeUnknown"] = json!(true);
    }
    if let Some(cid) = conflict_instance_id {
        item["conflictInstanceId"] = json!(cid);
    }
    item
}

/// `toggleBatch` 多实例并发写入的汇总结果：
/// 仅当全部目标实例均成功且均产出完整快照时，才保留 `patch_snapshots` 供原地增量更新读缓存。
pub(crate) struct ToggleBatchSummary<S> {
    pub succeeded: Vec<String>,
    pub failed: Vec<Value>,
    pub patch_snapshots: Option<Vec<S>>,
}

/// 统一汇总 MCP 与 Skills `toggleBatch` 各实例并发写入结果，提取成功实例 ID、失败项与原地补丁快照。
pub(crate) fn summarize_toggle_batch_outcomes<S>(
    outcomes: Vec<(
        String,
        String,
        Result<transport::WrittenInstanceSnapshot<S>, http::ExtensionError>,
    )>,
) -> ToggleBatchSummary<S> {
    let mut succeeded = Vec::new();
    let mut failed = Vec::new();
    let mut updated_snapshots = Vec::new();
    let mut all_succeeded_have_snapshots = true;
    for (inst_id, label, res) in outcomes {
        match res {
            Ok(written) => {
                succeeded.push(inst_id);
                if let Some(snap) = written.snapshot {
                    updated_snapshots.push(snap);
                } else {
                    all_succeeded_have_snapshots = false;
                }
            }
            Err(err) => failed.push(batch_failure_item(
                inst_id,
                label,
                err.status_code(),
                err.message.clone(),
                err.error_code,
                err.outcome_unknown,
                err.conflict_instance_id,
            )),
        }
    }
    // 仅当全部目标实例均成功且返回完整实例快照时才原地补丁缓存；
    // 存在任何失败项（尤其外部冲突或结果未知）时返回 None，由调用方强制失效缓存并全量重扫。
    let patch_snapshots =
        (failed.is_empty() && all_succeeded_have_snapshots).then_some(updated_snapshots);
    ToggleBatchSummary {
        succeeded,
        failed,
        patch_snapshots,
    }
}

/// 按导入项指定的 `source_id` 查找在线源快照：
/// 仅当 `source_id` 为空时才自动回退首个包含目标条目的在线实例；
/// 指定 `source_id` 时严格按用户审阅确认的实例匹配，源失效时返回 `None`，绝不静默换源。
pub(crate) fn find_import_source_snapshot<'a, S, AvailFn, HasEntryFn>(
    snapshots: &'a [S],
    source_id: &str,
    is_available: AvailFn,
    has_entry: HasEntryFn,
) -> Option<&'a S>
where
    S: InstanceSnapshotId,
    AvailFn: Fn(&S) -> bool,
    HasEntryFn: Fn(&S) -> bool,
{
    if source_id.is_empty() {
        snapshots
            .iter()
            .find(|snap| is_available(snap) && has_entry(snap))
    } else {
        snapshots
            .iter()
            .find(|snap| is_available(snap) && snap.instance_id() == source_id && has_entry(snap))
    }
}

/// 统一解析单个会话的 Skills 列表：子智能体直接返回空数组，非子智能体委托调用方异步回调加载。
pub(crate) async fn resolve_session_skills<F, Fut>(
    backend: &str,
    is_subagent: bool,
    load: F,
) -> anyhow::Result<Value>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = anyhow::Result<Value>>,
{
    if is_subagent {
        return Ok(json!({ "ok": true, "backend": backend, "data": [], "errors": [] }));
    }
    load().await
}
