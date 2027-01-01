//! 工作区路径索引统一服务（`WorkspaceIndexService`）：
//! 作为工作区文件检索、`@` 文件提及补全与对话正文 `paths-exist` 探测的单一事实源：
//! - 按规范化工作区根维护 LRU 快照缓存（最多 12 个活跃工作区）与同根单飞（Single-Flight）构建锁，杜绝并发重复扫盘；
//! - 与 `live.rs`（`notify` 文件监听）拓扑版本号（`topology_version`）、内容代际（`generation`）及 `mark_dirty` 事件打通，
//!   并在全局锁外对未纳入 `notify` 监听的浅层忽略目录（如 `temp/`、`dist/`）与 `.git/info/exclude` 做轻量 `mtime` 校验；
//! - 内置轻量 Git 变更状态微缓存（`CachedGitStatusSnapshot`），消除 `@` 提及连续输入在未打开变更页时重复拉起 `git.exe` 子进程；
//! - 提供 `O(1)` 内存路径哈希查表（`lookup_relative`），在 `paths-exist` 热路径零磁盘 I/O 短路命中。

pub(crate) mod filter_policy;
pub(crate) mod ranker;
pub(crate) mod scanner;
mod scanner_links;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime};

use tokio::sync::Mutex as AsyncMutex;

use crate::ApiError;
pub(crate) use filter_policy::is_background_watch_excluded_directory;
pub(crate) use ranker::{RankSearchParams, SearchConsumer, rank_entries};
pub(crate) use scanner::{
    IndexScanLimits, IndexedPathEntry, WorkspaceSnapshotBuild, canonical_dir_key, fold_lowercase,
    read_path_mtime, scan_workspace_snapshot,
};

const MAX_CACHED_WORKSPACE_ROOTS: usize = 12;
const MAX_CACHED_ROOT_KEY_ENTRIES: usize = MAX_CACHED_WORKSPACE_ROOTS * 8;
/// 本地 `notify` 监听就绪且无拓扑事件时的快照最大保鲜期
const WATCHED_SNAPSHOT_TTL: Duration = Duration::from_secs(120);
/// WSL / 网络挂载或监听未就绪时的快照回退保鲜期
const UNWATCHED_SNAPSHOT_TTL: Duration = Duration::from_secs(12);
/// `notify` 就绪时 Git 变更状态微缓存保鲜期（文件写盘触发 `generation` 变化或 `mark_git_status_dirty` 立即失效）
const WATCHED_GIT_STATUS_TTL: Duration = Duration::from_secs(20);
/// 未开启 `notify` 监听时的 Git 变更状态短时合并保鲜期（消除 `@` 连续击键在数秒内重复启动 `git status` 子进程）
const UNWATCHED_GIT_STATUS_TTL: Duration = Duration::from_secs(4);
/// 同一渲染帧内并发 `paths-exist` 批次的浅层目录 `mtime` 合并窗口（毫秒）
const STAMP_REVERIFY_COALESCE_MS: u64 = 15;

/// `live::Registry` 提供的轻量监听状态（纯内存非阻塞读取）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WorkspaceWatchTopology {
    pub(crate) topology_version: u64,
    pub(crate) generation: u64,
    pub(crate) watch_ready: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct CachedGitStatusSnapshot {
    pub(crate) loaded_at: Instant,
    pub(crate) topology: Option<WorkspaceWatchTopology>,
    pub(crate) exact: Arc<HashMap<String, String>>,
    pub(crate) untracked_dirs: Arc<Vec<String>>,
    dirty: Arc<AtomicBool>,
}

impl CachedGitStatusSnapshot {
    pub(crate) fn from_arcs(
        exact: Arc<HashMap<String, String>>,
        untracked_dirs: Arc<Vec<String>>,
        topology: Option<WorkspaceWatchTopology>,
    ) -> Self {
        Self {
            loaded_at: Instant::now(),
            topology,
            exact,
            untracked_dirs,
            dirty: Arc::new(AtomicBool::new(false)),
        }
    }

    fn is_fresh(&self, current_topology: Option<WorkspaceWatchTopology>) -> bool {
        if self.dirty.load(Ordering::Acquire) {
            return false;
        }
        let ttl = match (self.topology, current_topology) {
            (Some(saved), Some(now)) => {
                if saved.topology_version != now.topology_version
                    || saved.generation != now.generation
                {
                    return false;
                }
                if now.watch_ready {
                    WATCHED_GIT_STATUS_TTL
                } else {
                    UNWATCHED_GIT_STATUS_TTL
                }
            }
            (Some(_), None) | (None, Some(_)) => return false,
            (None, None) => UNWATCHED_GIT_STATUS_TTL,
        };
        self.loaded_at.elapsed() < ttl
    }

    #[inline]
    pub(crate) fn contains_changed_path(&self, path: &str) -> bool {
        if self.exact.contains_key(path) {
            return true;
        }
        self.untracked_dirs.iter().any(|dir| {
            path == dir
                || (path.len() > dir.len()
                    && path.starts_with(dir.as_str())
                    && path.as_bytes()[dir.len()] == b'/')
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct WorkspaceSnapshot {
    pub(crate) loaded_at: Instant,
    pub(crate) topology: Option<WorkspaceWatchTopology>,
    pub(crate) entries: Arc<Vec<IndexedPathEntry>>,
    lookup: Arc<HashMap<Box<str>, u32>>,
    dir_mtime_stamps: Arc<Vec<(PathBuf, Option<SystemTime>)>>,
    last_stamp_verified_ms: Arc<AtomicU64>,
    pub(crate) has_git_marker: bool,
    pub(crate) primary_truncated: bool,
    pub(crate) ignored_truncated: bool,
    dirty: Arc<AtomicBool>,
}

impl WorkspaceSnapshot {
    pub(crate) fn from_build(
        build: WorkspaceSnapshotBuild,
        topology: Option<WorkspaceWatchTopology>,
    ) -> Self {
        let mut lookup = HashMap::with_capacity(build.entries.len());
        for (idx, entry) in build.entries.iter().enumerate() {
            if let Ok(idx_u32) = u32::try_from(idx) {
                lookup.insert(entry.path().into(), idx_u32);
            }
        }
        Self {
            loaded_at: Instant::now(),
            topology,
            entries: Arc::new(build.entries),
            lookup: Arc::new(lookup),
            dir_mtime_stamps: Arc::new(build.dir_mtime_stamps),
            last_stamp_verified_ms: Arc::new(AtomicU64::new(0)),
            has_git_marker: build.has_git_marker,
            primary_truncated: build.primary_truncated,
            ignored_truncated: build.ignored_truncated,
            dirty: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 纯内存快速校验（零系统调用，仅检查 `topology_version`，普通文件内容修改不触发全量目录重扫）。
    #[inline]
    fn is_memory_fresh(&self, current_topology: Option<WorkspaceWatchTopology>) -> bool {
        if self.dirty.load(Ordering::Acquire) {
            return false;
        }
        let ttl = match (self.topology, current_topology) {
            (Some(saved), Some(now)) => {
                if saved.topology_version != now.topology_version {
                    return false;
                }
                if now.watch_ready {
                    WATCHED_SNAPSHOT_TTL
                } else {
                    UNWATCHED_SNAPSHOT_TTL
                }
            }
            (Some(_), None) | (None, Some(_)) => return false,
            (None, None) => UNWATCHED_SNAPSHOT_TTL,
        };
        self.loaded_at.elapsed() < ttl
    }

    /// 在全局缓存锁外核对浅层忽略目录、根 `.gitignore` 与 `.git/info/exclude` 的 `mtime`：
    /// 避免在 `StdMutex` 内执行文件系统元数据读取阻塞跨工作区并发请求，并对同帧突发 `paths-exist` 做 15ms 合并。
    fn verify_dir_stamps_outside_lock(&self) -> bool {
        if self.dirty.load(Ordering::Acquire) {
            return false;
        }
        let elapsed_ms = u64::try_from(self.loaded_at.elapsed().as_millis()).unwrap_or(u64::MAX);
        let last_ms = self.last_stamp_verified_ms.load(Ordering::Acquire);
        if elapsed_ms.saturating_sub(last_ms) < STAMP_REVERIFY_COALESCE_MS {
            return true;
        }
        let stamps_match = self.dir_mtime_stamps.iter().all(|(path, expected)| {
            if crate::wsl_gateway::guard_wsl_unc_path_sync(
                path,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .is_err()
            {
                return false;
            }
            read_path_mtime(path) == *expected
        });
        if stamps_match {
            self.last_stamp_verified_ms
                .store(elapsed_ms, Ordering::Release);
            true
        } else {
            self.dirty.store(true, Ordering::Release);
            false
        }
    }

    /// 按规范化工作区相对路径 `O(1)` 查询已缓存条目（供 `paths-exist` 内存快路径使用）。
    #[inline]
    pub(crate) fn lookup_relative(&self, relative: &str) -> Option<&IndexedPathEntry> {
        let idx = *self.lookup.get(relative)?;
        self.entries.get(idx as usize)
    }

    #[inline]
    pub(crate) fn truncated_for(&self, include_ignored: bool) -> bool {
        if include_ignored {
            self.primary_truncated || self.ignored_truncated
        } else {
            self.primary_truncated
        }
    }
}

struct CachedRootSlot {
    last_used: Instant,
    snapshot: WorkspaceSnapshot,
}

#[derive(Default)]
pub(crate) struct WorkspaceIndexService {
    cache: StdMutex<HashMap<String, CachedRootSlot>>,
    git_status_cache: StdMutex<HashMap<String, CachedGitStatusSnapshot>>,
    inflight: StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    root_keys: StdMutex<HashMap<PathBuf, String>>,
}

impl WorkspaceIndexService {
    fn resolve_root_key(&self, root: &Path) -> String {
        {
            let map = self.root_keys.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = map.get(root) {
                return existing.clone();
            }
        }
        // OPT-046（1-c1）：Stopped WSL UNC 路径禁止触发 9P std::fs::canonicalize，直接退回词法规范键，
        // 且不写入 self.root_keys 永久缓存，待后续 WSL 唤醒后可重新解析真实规范路径。
        if crate::wsl_gateway::guard_wsl_unc_path_sync(
            root,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .is_err()
        {
            return canonical_dir_key(root);
        }
        let computed = match std::fs::canonicalize(root) {
            Ok(canon) => canonical_dir_key(&canon),
            Err(_) => canonical_dir_key(root),
        };
        let mut map = self.root_keys.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_CACHED_ROOT_KEY_ENTRIES {
            map.clear();
        }
        map.insert(root.to_path_buf(), computed.clone());
        computed
    }

    /// 当 `live.rs` 监听到文件增删改名或 `.gitignore` 修改时立即标脏工作区路径快照与 Git 变更微缓存。
    pub(crate) fn mark_dirty(&self, root: &Path) {
        let key = self.resolve_root_key(root);
        {
            let map = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(slot) = map.get(&key) {
                slot.snapshot.dirty.store(true, Ordering::Release);
            }
        }
        let git_map = self
            .git_status_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(git_slot) = git_map.get(&key) {
            git_slot.dirty.store(true, Ordering::Release);
        }
    }

    /// 当 `live.rs` 监听到普通文件内容写盘（不改变目录树路径拓扑）时仅标脏 Git 变更微缓存，保留路径索引免重扫。
    pub(crate) fn mark_git_status_dirty(&self, root: &Path) {
        let key = self.resolve_root_key(root);
        let git_map = self
            .git_status_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(git_slot) = git_map.get(&key) {
            git_slot.dirty.store(true, Ordering::Release);
        }
    }

    pub(crate) fn peek_fresh_git_status(
        &self,
        root: &Path,
        current_topology: Option<WorkspaceWatchTopology>,
    ) -> Option<CachedGitStatusSnapshot> {
        let key = self.resolve_root_key(root);
        let mut map = self
            .git_status_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let ok = map
            .get(&key)
            .is_some_and(|slot| slot.is_fresh(current_topology));
        if !ok {
            map.remove(&key);
            return None;
        }
        map.get(&key).cloned()
    }

    pub(crate) fn insert_git_status(&self, root: &Path, snapshot: CachedGitStatusSnapshot) {
        let key = self.resolve_root_key(root);
        let mut map = self
            .git_status_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.retain(|_, item| {
            !item.dirty.load(Ordering::Acquire) && item.loaded_at.elapsed() < WATCHED_GIT_STATUS_TTL
        });
        if !map.contains_key(&key)
            && map.len() >= MAX_CACHED_WORKSPACE_ROOTS
            && let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, item)| item.loaded_at)
                .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        }
        map.insert(key, snapshot);
    }

    /// 非阻塞探查当前工作区是否存在新鲜快照（不触发全量扫盘），锁内零磁盘 I/O，供 `paths-exist` 与搜索热路径复用。
    pub(crate) fn peek_fresh(
        &self,
        root: &Path,
        current_topology: Option<WorkspaceWatchTopology>,
    ) -> Option<WorkspaceSnapshot> {
        let key = self.resolve_root_key(root);
        let candidate = {
            let mut map = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            let memory_ok = map
                .get(&key)
                .is_some_and(|slot| slot.snapshot.is_memory_fresh(current_topology));
            if !memory_ok {
                map.remove(&key);
                return None;
            }
            let slot = map.get_mut(&key)?;
            slot.last_used = Instant::now();
            slot.snapshot.clone()
        };

        if candidate.verify_dir_stamps_outside_lock() {
            return Some(candidate);
        }

        let mut map = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if map
            .get(&key)
            .is_some_and(|slot| slot.snapshot.loaded_at == candidate.loaded_at)
        {
            map.remove(&key);
        }
        None
    }

    pub(crate) fn insert(&self, root: &Path, snapshot: WorkspaceSnapshot) {
        let key = self.resolve_root_key(root);
        let mut map = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, slot| {
            !slot.snapshot.dirty.load(Ordering::Acquire)
                && slot.loaded_at_elapsed() < WATCHED_SNAPSHOT_TTL
        });
        if !map.contains_key(&key)
            && map.len() >= MAX_CACHED_WORKSPACE_ROOTS
            && let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, slot)| slot.last_used)
                .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        }
        map.insert(
            key,
            CachedRootSlot {
                last_used: Instant::now(),
                snapshot,
            },
        );
    }

    fn inflight_lock(&self, root: &Path) -> Arc<AsyncMutex<()>> {
        let key = self.resolve_root_key(root);
        let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() > MAX_CACHED_WORKSPACE_ROOTS * 4 {
            map.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        map.entry(key)
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// 获取新鲜快照或在同根单飞锁保护下并行构建快照；超时/取消产生的残缺结果绝不写入缓存。
    pub(crate) async fn get_or_build<F, Fut>(
        &self,
        root: &Path,
        limits: IndexScanLimits,
        build_timeout: Duration,
        cancelled: Arc<AtomicBool>,
        read_topology: F,
    ) -> Result<WorkspaceSnapshot, ApiError>
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = Option<WorkspaceWatchTopology>>,
    {
        let topo_before = read_topology().await;
        if let Some(snapshot) = self.peek_fresh(root, topo_before) {
            return Ok(snapshot);
        }

        let root_lock = self.inflight_lock(root);
        let _guard = root_lock.lock().await;

        let topo_locked = read_topology().await;
        if let Some(snapshot) = self.peek_fresh(root, topo_locked) {
            return Ok(snapshot);
        }

        let scan_root = root.to_path_buf();
        let scan_deadline = Instant::now() + build_timeout;
        let scan_cancelled = cancelled.clone();
        let build = tokio::task::spawn_blocking(move || {
            scan_workspace_snapshot(&scan_root, limits, &scan_cancelled, scan_deadline)
        })
        .await
        .map_err(|_| ApiError::new(503, "工作区文件索引构建失败"))??;

        finalize_snapshot_build(self, root, topo_locked, build)
    }
}

impl CachedRootSlot {
    fn loaded_at_elapsed(&self) -> Duration {
        self.snapshot.loaded_at.elapsed()
    }
}

pub(crate) fn finalize_snapshot_build(
    service: &WorkspaceIndexService,
    root: &Path,
    topology: Option<WorkspaceWatchTopology>,
    build: WorkspaceSnapshotBuild,
) -> Result<WorkspaceSnapshot, ApiError> {
    if build.timed_out_or_cancelled() {
        if build.entries.is_empty() {
            return Err(ApiError::new(
                503,
                if build.cancelled && !build.timed_out {
                    "工作区文件检索已取消，请稍后重试"
                } else {
                    "工作区文件检索超时，请稍后重试"
                },
            ));
        }
        // 超时或取消中途退出的残缺快照仅用于当前降级返回，严禁写入共享缓存。
        let mut partial = WorkspaceSnapshot::from_build(build, topology);
        partial.primary_truncated = true;
        return Ok(partial);
    }
    let snapshot = WorkspaceSnapshot::from_build(build, topology);
    service.insert(root, snapshot.clone());
    Ok(snapshot)
}
