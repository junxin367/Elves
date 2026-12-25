//! 工作区路径快照并行扫描引擎（Phase A 常规树并行 BFS + Phase B 软链防环）：
//! - 仅当 `read_dir` 实际观察到 `.gitignore` 条目时才读取解析，杜绝数万次无效 `stat(".gitignore")`；
//! - 常规目录直接复用 `DirEntry::file_type()`（Windows 下 `entry.metadata()` 取自 `WIN32_FIND_DATAW` 零系统调用），零 `canonicalize`；
//! - `Primary`（非忽略层）与 `Ignored`（`.gitignore` 命中层）采用独立配额与 BFS 浅层优先顺序，
//!   既保证 `temp/*.html` 等浅层忽略文件始终被收录，又绝不挤占主源码配额。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Instant, SystemTime};

use elves_core::paths::safe_relative_path;
use elves_core::strip_verbatim_prefix;

use super::filter_policy::{IgnoreChain, is_hard_pruned_directory, resolve_git_info_exclude_paths};
use super::scanner_links::scan_phase_b_links;
use crate::ApiError;

pub(crate) const MAX_PRIMARY_INDEX_ENTRIES: usize = 100_000;
pub(crate) const MAX_IGNORED_INDEX_ENTRIES: usize = 50_000;
pub(crate) const MAX_SCAN_DIRECTORIES: usize = 30_000;
pub(crate) const MAX_IGNORED_SCAN_DIRECTORIES: usize = 8_000;
const PARALLEL_LEVEL_THRESHOLD: usize = 3;
const MAX_SCAN_WORKERS: usize = 8;
const MAX_TRACKED_SHALLOW_STAMPS: usize = 64;

const ENTRY_FLAG_IS_DIR: u8 = 1 << 0;
const ENTRY_FLAG_IGNORED: u8 = 1 << 1;
const ENTRY_FLAG_WITHIN_WORKSPACE: u8 = 1 << 2;
/// 条目自身或其任一祖先路径穿过了符号链接/重解析点（Phase B 链接子树全量置位，
/// 确保下游 `paths-exist` 自动绕开热快照并由 `workspace_index_entry_allowed` 强制复核物理规范路径）。
const ENTRY_FLAG_IS_SYMLINK: u8 = 1 << 3;
/// 仅当条目叶子节点自身是符号链接/重解析点时置位，供单次检索按父目录记忆化 `canonicalize` 时区分常规子文件与叶子链接。
const ENTRY_FLAG_LEAF_SYMLINK: u8 = 1 << 4;

/// 紧凑内存路径索引项（56 字节，仅 2 次精确容量堆分配，basename 通过字节偏移零拷贝切片）。
#[derive(Clone, Debug)]
pub(crate) struct IndexedPathEntry {
    path: Box<str>,
    path_lower: Box<str>,
    size: u64,
    name_offset: u32,
    name_lower_offset: u32,
    depth: u16,
    flags: u8,
}

impl IndexedPathEntry {
    pub(crate) fn new(
        path: String,
        size: u64,
        is_dir: bool,
        ignored: bool,
        within_workspace: bool,
        is_symlink: bool,
    ) -> Self {
        let name_offset = path.rfind('/').map_or(0, |idx| idx + 1);
        let path_lower = fold_lowercase(&path);
        let name_lower_offset = path_lower.rfind('/').map_or(0, |idx| idx + 1);
        let depth = path
            .bytes()
            .filter(|&b| b == b'/')
            .count()
            .min(u16::MAX as usize) as u16;
        let mut flags = 0u8;
        if is_dir {
            flags |= ENTRY_FLAG_IS_DIR;
        }
        if ignored {
            flags |= ENTRY_FLAG_IGNORED;
        }
        if within_workspace {
            flags |= ENTRY_FLAG_WITHIN_WORKSPACE;
        }
        if is_symlink {
            flags |= ENTRY_FLAG_IS_SYMLINK;
        }
        Self {
            path: path.into_boxed_str(),
            path_lower: path_lower.into_boxed_str(),
            size,
            name_offset: name_offset as u32,
            name_lower_offset: name_lower_offset as u32,
            depth,
            flags,
        }
    }

    #[inline]
    pub(crate) fn path(&self) -> &str {
        &self.path
    }

    #[inline]
    pub(crate) fn path_lower(&self) -> &str {
        &self.path_lower
    }

    #[inline]
    pub(crate) fn name(&self) -> &str {
        &self.path[self.name_offset as usize..]
    }

    #[inline]
    pub(crate) fn name_lower(&self) -> &str {
        &self.path_lower[self.name_lower_offset as usize..]
    }

    #[inline]
    pub(crate) fn size(&self) -> u64 {
        self.size
    }

    #[inline]
    pub(crate) fn depth(&self) -> usize {
        self.depth as usize
    }

    #[inline]
    pub(crate) fn is_dir(&self) -> bool {
        (self.flags & ENTRY_FLAG_IS_DIR) != 0
    }

    #[inline]
    pub(crate) fn is_ignored(&self) -> bool {
        (self.flags & ENTRY_FLAG_IGNORED) != 0
    }

    #[inline]
    pub(crate) fn is_within_workspace(&self) -> bool {
        (self.flags & ENTRY_FLAG_WITHIN_WORKSPACE) != 0
    }

    #[inline]
    pub(crate) fn with_leaf_symlink(mut self, is_leaf_symlink: bool) -> Self {
        if is_leaf_symlink {
            self.flags |= ENTRY_FLAG_LEAF_SYMLINK;
        }
        self
    }

    #[inline]
    pub(crate) fn is_symlink(&self) -> bool {
        (self.flags & ENTRY_FLAG_IS_SYMLINK) != 0
    }

    #[inline]
    pub(crate) fn is_leaf_symlink(&self) -> bool {
        (self.flags & ENTRY_FLAG_LEAF_SYMLINK) != 0
    }
}

/// ASCII 零查表快速小写折叠，含非 ASCII 字符时走完整 Unicode `to_lowercase()`，保证中英文与多语种文件名大小写一致。
#[inline]
pub(crate) fn fold_lowercase(input: &str) -> String {
    if input.is_ascii() {
        input.to_ascii_lowercase()
    } else {
        input.to_lowercase()
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct IndexScanLimits {
    pub(crate) max_primary_entries: usize,
    pub(crate) max_ignored_entries: usize,
    pub(crate) max_directories: usize,
    pub(crate) max_ignored_directories: usize,
}

impl IndexScanLimits {
    pub(crate) const fn production() -> Self {
        Self {
            max_primary_entries: MAX_PRIMARY_INDEX_ENTRIES,
            max_ignored_entries: MAX_IGNORED_INDEX_ENTRIES,
            max_directories: MAX_SCAN_DIRECTORIES,
            max_ignored_directories: MAX_IGNORED_SCAN_DIRECTORIES,
        }
    }
}

pub(crate) struct WorkspaceSnapshotBuild {
    pub(crate) entries: Vec<IndexedPathEntry>,
    pub(crate) dir_mtime_stamps: Vec<(PathBuf, Option<SystemTime>)>,
    pub(crate) has_git_marker: bool,
    pub(crate) primary_count: usize,
    pub(crate) ignored_count: usize,
    pub(crate) primary_truncated: bool,
    pub(crate) ignored_truncated: bool,
    pub(crate) timed_out: bool,
    pub(crate) cancelled: bool,
}

impl WorkspaceSnapshotBuild {
    pub(crate) fn timed_out_or_cancelled(&self) -> bool {
        self.timed_out || self.cancelled
    }
}

#[derive(Clone)]
struct PendingRegularDir {
    relative: String,
    ignored: bool,
    ignore_chain: Option<Arc<IgnoreChain>>,
}

pub(super) struct PendingLinkEntry {
    pub(super) relative: String,
    pub(super) name: String,
    pub(super) ignored: bool,
    pub(super) ignore_chain: Option<Arc<IgnoreChain>>,
}

#[derive(Default)]
struct DirScanBatch {
    regular_dir_rel: String,
    entries: Vec<IndexedPathEntry>,
    next_dirs: Vec<PendingRegularDir>,
    links: Vec<PendingLinkEntry>,
    root_missing: bool,
    timed_out: bool,
    cancelled: bool,
}

enum RawChildKind {
    RegularDir,
    RegularFile(u64),
    Link,
}

pub(crate) fn scan_workspace_snapshot(
    root: &Path,
    limits: IndexScanLimits,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<WorkspaceSnapshotBuild, ApiError> {
    if cancelled.load(Ordering::Acquire) {
        return Ok(empty_aborted_build(false, true));
    }
    if Instant::now() >= deadline {
        return Ok(empty_aborted_build(true, false));
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|_| ApiError::new(404, "项目目录不存在或无法读取"))?;
    if !canonical_root.is_dir() {
        return Err(ApiError::new(404, "项目目录不存在或无法读取"));
    }

    let has_git_marker = std::fs::symlink_metadata(root.join(".git")).is_ok();
    let root_ignore_chain = IgnoreChain::from_root(root);
    let gitignore_path = root.join(".gitignore");
    let mut dir_mtime_stamps = Vec::with_capacity(24);
    dir_mtime_stamps.push((root.to_path_buf(), read_path_mtime(root)));
    dir_mtime_stamps.push((gitignore_path.clone(), read_path_mtime(&gitignore_path)));
    for exclude_path in resolve_git_info_exclude_paths(root) {
        let stamp = read_path_mtime(&exclude_path);
        dir_mtime_stamps.push((exclude_path, stamp));
    }
    let mut build = WorkspaceSnapshotBuild {
        entries: Vec::with_capacity(1024),
        dir_mtime_stamps,
        has_git_marker,
        primary_count: 0,
        ignored_count: 0,
        primary_truncated: false,
        ignored_truncated: false,
        timed_out: false,
        cancelled: false,
    };

    let mut visited_dirs: HashSet<String> = HashSet::with_capacity(1024);
    visited_dirs.insert(canonical_dir_key(&canonical_root));

    let mut total_dirs_scanned = 0usize;
    let mut ignored_dirs_scanned = 0usize;
    let mut pending_links: Vec<PendingLinkEntry> = Vec::new();
    let mut current_level = vec![PendingRegularDir {
        relative: String::new(),
        ignored: false,
        ignore_chain: root_ignore_chain,
    }];

    let worker_cap =
        std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, MAX_SCAN_WORKERS));

    while !current_level.is_empty() {
        if cancelled.load(Ordering::Acquire) {
            build.cancelled = true;
            return Ok(build);
        }
        if Instant::now() >= deadline {
            build.timed_out = true;
            return Ok(build);
        }

        let mut runnable: Vec<PendingRegularDir> = Vec::with_capacity(current_level.len());
        for dir in current_level {
            if dir.ignored {
                if build.ignored_count >= limits.max_ignored_entries
                    || ignored_dirs_scanned >= limits.max_ignored_directories
                    || total_dirs_scanned >= limits.max_directories
                {
                    build.ignored_truncated = true;
                    continue;
                }
                ignored_dirs_scanned += 1;
                if build.dir_mtime_stamps.len() < MAX_TRACKED_SHALLOW_STAMPS
                    && dir.relative.bytes().filter(|&b| b == b'/').count() <= 1
                {
                    let tracked_path = join_relative_os(root, &dir.relative);
                    let stamp = read_path_mtime(&tracked_path);
                    build.dir_mtime_stamps.push((tracked_path, stamp));
                }
            } else if build.primary_count >= limits.max_primary_entries
                || total_dirs_scanned >= limits.max_directories
            {
                build.primary_truncated = true;
                continue;
            }
            total_dirs_scanned += 1;
            runnable.push(dir);
        }
        if runnable.is_empty() {
            break;
        }

        let batches = scan_level_batches(root, &runnable, worker_cap, cancelled, deadline);
        let mut next_level = Vec::new();

        for batch in batches {
            if batch.root_missing {
                return Err(ApiError::new(404, "项目目录不存在或无法读取"));
            }
            if batch.cancelled {
                build.cancelled = true;
                return Ok(build);
            }
            if batch.timed_out {
                build.timed_out = true;
                return Ok(build);
            }
            if !batch.regular_dir_rel.is_empty() {
                let canon_dir = join_relative_os(&canonical_root, &batch.regular_dir_rel);
                visited_dirs.insert(canonical_dir_key(&canon_dir));
            }
            for entry in batch.entries {
                push_entry_within_limits(&mut build, entry, limits);
            }
            for next_dir in batch.next_dirs {
                if next_dir.ignored && build.ignored_count >= limits.max_ignored_entries {
                    build.ignored_truncated = true;
                    continue;
                }
                if !next_dir.ignored && build.primary_count >= limits.max_primary_entries {
                    build.primary_truncated = true;
                    continue;
                }
                next_level.push(next_dir);
            }
            pending_links.extend(batch.links);
        }

        current_level = next_level;
    }

    if !pending_links.is_empty() {
        scan_phase_b_links(
            root,
            &canonical_root,
            pending_links,
            &mut visited_dirs,
            &mut total_dirs_scanned,
            &mut ignored_dirs_scanned,
            limits,
            cancelled,
            deadline,
            &mut build,
        );
    }

    Ok(build)
}

fn empty_aborted_build(timed_out: bool, cancelled: bool) -> WorkspaceSnapshotBuild {
    WorkspaceSnapshotBuild {
        entries: Vec::new(),
        dir_mtime_stamps: Vec::new(),
        has_git_marker: false,
        primary_count: 0,
        ignored_count: 0,
        primary_truncated: false,
        ignored_truncated: false,
        timed_out,
        cancelled,
    }
}

pub(crate) fn read_path_mtime(path: &Path) -> Option<SystemTime> {
    std::fs::symlink_metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
}

pub(super) fn push_entry_within_limits(
    build: &mut WorkspaceSnapshotBuild,
    entry: IndexedPathEntry,
    limits: IndexScanLimits,
) {
    if entry.is_ignored() {
        if build.ignored_count >= limits.max_ignored_entries {
            build.ignored_truncated = true;
            return;
        }
        build.ignored_count += 1;
        build.entries.push(entry);
    } else {
        if build.primary_count >= limits.max_primary_entries {
            build.primary_truncated = true;
            return;
        }
        build.primary_count += 1;
        build.entries.push(entry);
    }
}

fn scan_level_batches(
    root: &Path,
    runnable: &[PendingRegularDir],
    worker_cap: usize,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Vec<DirScanBatch> {
    if runnable.len() < PARALLEL_LEVEL_THRESHOLD || worker_cap <= 1 {
        return runnable
            .iter()
            .map(|dir| scan_single_regular_dir(root, dir, cancelled, deadline))
            .collect();
    }
    let workers = worker_cap.min(runnable.len());
    let cursor = AtomicUsize::new(0);
    let slots: Vec<std::sync::Mutex<Option<DirScanBatch>>> = (0..runnable.len())
        .map(|_| std::sync::Mutex::new(None))
        .collect();

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    let idx = cursor.fetch_add(1, Ordering::Relaxed);
                    if idx >= runnable.len() {
                        break;
                    }
                    let batch = scan_single_regular_dir(root, &runnable[idx], cancelled, deadline);
                    let abort_now = batch.cancelled || batch.timed_out || batch.root_missing;
                    if let Ok(mut guard) = slots[idx].lock() {
                        *guard = Some(batch);
                    }
                    if abort_now {
                        cursor.store(runnable.len(), Ordering::Release);
                        break;
                    }
                }
            });
        }
    });

    slots
        .into_iter()
        .filter_map(|slot| slot.into_inner().ok().flatten())
        .collect()
}

fn scan_single_regular_dir(
    root: &Path,
    dir: &PendingRegularDir,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> DirScanBatch {
    let mut batch = DirScanBatch {
        regular_dir_rel: dir.relative.clone(),
        ..Default::default()
    };
    if cancelled.load(Ordering::Acquire) {
        batch.cancelled = true;
        return batch;
    }
    if Instant::now() >= deadline {
        batch.timed_out = true;
        return batch;
    }

    let dir_path = join_relative_os(root, &dir.relative);
    let read_dir = match std::fs::read_dir(&dir_path) {
        Ok(iter) => iter,
        Err(_) if dir.relative.is_empty() => {
            batch.root_missing = true;
            return batch;
        }
        Err(_) => return batch,
    };

    let mut raw_children: Vec<(String, RawChildKind)> = Vec::new();
    let mut saw_local_gitignore = false;

    for (step, item) in read_dir.enumerate() {
        if step & 63 == 63 {
            if cancelled.load(Ordering::Acquire) {
                batch.cancelled = true;
                return batch;
            }
            if Instant::now() >= deadline {
                batch.timed_out = true;
                return batch;
            }
        }
        let Ok(entry) = item else {
            continue;
        };
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if name.eq_ignore_ascii_case(".git") || (ft.is_dir() && is_hard_pruned_directory(&name)) {
            continue;
        }
        let Some(kind) = classify_raw_dir_entry(&entry, ft, &name) else {
            continue;
        };
        if !dir.relative.is_empty()
            && !dir.ignored
            && matches!(kind, RawChildKind::RegularFile(_))
            && name == ".gitignore"
        {
            saw_local_gitignore = true;
        }
        raw_children.push((name, kind));
    }

    raw_children.sort_unstable_by(|a, b| a.0.cmp(&b.0));

    let active_chain = if saw_local_gitignore {
        IgnoreChain::push_dir_ignore(
            &dir.ignore_chain,
            &dir.relative,
            &dir_path.join(".gitignore"),
        )
    } else {
        dir.ignore_chain.clone()
    };

    for (name, kind) in raw_children {
        let child_rel = if dir.relative.is_empty() {
            name.clone()
        } else {
            format!("{}/{name}", dir.relative)
        };
        if !safe_relative_path(&child_rel) {
            continue;
        }
        match kind {
            RawChildKind::RegularDir => {
                let child_ignored = IgnoreChain::is_ignored(
                    active_chain.as_ref(),
                    &child_rel,
                    &name,
                    true,
                    dir.ignored,
                );
                batch.entries.push(IndexedPathEntry::new(
                    child_rel.clone(),
                    0,
                    true,
                    child_ignored,
                    true,
                    false,
                ));
                batch.next_dirs.push(PendingRegularDir {
                    relative: child_rel,
                    ignored: child_ignored,
                    ignore_chain: active_chain.clone(),
                });
            }
            RawChildKind::RegularFile(size) => {
                let child_ignored = IgnoreChain::is_ignored(
                    active_chain.as_ref(),
                    &child_rel,
                    &name,
                    false,
                    dir.ignored,
                );
                batch.entries.push(IndexedPathEntry::new(
                    child_rel,
                    size,
                    false,
                    child_ignored,
                    true,
                    false,
                ));
            }
            RawChildKind::Link => {
                batch.links.push(PendingLinkEntry {
                    relative: child_rel,
                    name,
                    ignored: dir.ignored,
                    ignore_chain: active_chain.clone(),
                });
            }
        }
    }

    batch
}

#[cfg(windows)]
fn classify_raw_dir_entry(
    entry: &std::fs::DirEntry,
    ft: std::fs::FileType,
    name: &str,
) -> Option<RawChildKind> {
    let meta = entry.metadata().ok()?;
    if ft.is_symlink() || elves_core::is_link_metadata(&meta) {
        if is_hard_pruned_directory(name) {
            return None;
        }
        return Some(RawChildKind::Link);
    }
    if meta.is_dir() {
        if is_hard_pruned_directory(name) {
            return None;
        }
        Some(RawChildKind::RegularDir)
    } else if meta.is_file() {
        Some(RawChildKind::RegularFile(meta.len()))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn classify_raw_dir_entry(
    entry: &std::fs::DirEntry,
    ft: std::fs::FileType,
    name: &str,
) -> Option<RawChildKind> {
    if ft.is_symlink() {
        if is_hard_pruned_directory(name) {
            return None;
        }
        return Some(RawChildKind::Link);
    }
    if ft.is_dir() {
        if is_hard_pruned_directory(name) {
            return None;
        }
        Some(RawChildKind::RegularDir)
    } else if ft.is_file() {
        let size = entry.metadata().map_or(0, |meta| meta.len());
        Some(RawChildKind::RegularFile(size))
    } else {
        None
    }
}

pub(super) fn join_relative_os(base: &Path, relative: &str) -> PathBuf {
    if relative.is_empty() {
        return base.to_path_buf();
    }
    let mut out = base.to_path_buf();
    for segment in relative.split('/') {
        if !segment.is_empty() {
            out.push(segment);
        }
    }
    out
}

pub(crate) fn canonical_dir_key(path: &Path) -> String {
    let stripped = strip_verbatim_prefix(path, false);
    let normalized = stripped.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        fold_lowercase(&normalized)
    } else {
        normalized
    }
}
