//! 工作区路径快照 Phase B 扫描：符号链接与 Windows 目录联接（Reparse Point）安全展开与防环。
//! 在 Phase A 全部常规目录登记完成后运行，确保深层常规路径永远优先于浅层链接，并按 `canonical_within_workspace`
//! 精确区分工作区内目标（供 `@` 提及检索与文件树搜索共享）与工作区外合法本机链接（仅供文件树浏览与搜索使用）。

use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use elves_core::paths::safe_relative_path;

use super::filter_policy::{IgnoreChain, is_hard_pruned_directory};
use super::scanner::{
    IndexScanLimits, IndexedPathEntry, PendingLinkEntry, WorkspaceSnapshotBuild, canonical_dir_key,
    join_relative_os, push_entry_within_limits,
};
use crate::workspace::fs_policy::{EntryTarget, classify_entry};
use crate::workspace::path_has_git_component;

#[allow(clippy::too_many_arguments)]
pub(super) fn scan_phase_b_links(
    root: &Path,
    canonical_root: &Path,
    initial_links: Vec<PendingLinkEntry>,
    visited_dirs: &mut HashSet<String>,
    total_dirs_scanned: &mut usize,
    ignored_dirs_scanned: &mut usize,
    limits: IndexScanLimits,
    cancelled: &AtomicBool,
    deadline: Instant,
    build: &mut WorkspaceSnapshotBuild,
) {
    let mut queue: VecDeque<(String, bool, Option<Arc<IgnoreChain>>, bool)> = VecDeque::new();

    for link in initial_links {
        if cancelled.load(Ordering::Acquire) {
            build.cancelled = true;
            return;
        }
        if Instant::now() >= deadline {
            build.timed_out = true;
            return;
        }
        let link_path = join_relative_os(root, &link.relative);
        match classify_entry(root, &link_path, true) {
            Ok(EntryTarget::File { size, .. }) => {
                let within_ws = std::fs::canonicalize(&link_path)
                    .is_ok_and(|canon| canonical_within_workspace(canonical_root, &canon));
                let child_ignored = IgnoreChain::is_ignored(
                    link.ignore_chain.as_ref(),
                    &link.relative,
                    &link.name,
                    false,
                    link.ignored,
                );
                push_entry_within_limits(
                    build,
                    IndexedPathEntry::new(
                        link.relative,
                        size,
                        false,
                        child_ignored,
                        within_ws,
                        true,
                    )
                    .with_leaf_symlink(true),
                    limits,
                );
            }
            Ok(EntryTarget::Directory { canonical, .. }) => {
                let Some(canon_dir) = canonical else {
                    continue;
                };
                let within_ws = canonical_within_workspace(canonical_root, &canon_dir);
                let child_ignored = IgnoreChain::is_ignored(
                    link.ignore_chain.as_ref(),
                    &link.relative,
                    &link.name,
                    true,
                    link.ignored,
                );
                push_entry_within_limits(
                    build,
                    IndexedPathEntry::new(
                        link.relative.clone(),
                        0,
                        true,
                        child_ignored,
                        within_ws,
                        true,
                    )
                    .with_leaf_symlink(true),
                    limits,
                );
                if visited_dirs.insert(canonical_dir_key(&canon_dir)) {
                    queue.push_back((link.relative, child_ignored, link.ignore_chain, within_ws));
                }
            }
            Ok(EntryTarget::Unsupported) | Err(_) => {}
        }
    }

    while let Some((dir_rel, dir_ignored, ignore_chain, parent_within_ws)) = queue.pop_front() {
        if cancelled.load(Ordering::Acquire) {
            build.cancelled = true;
            return;
        }
        if Instant::now() >= deadline {
            build.timed_out = true;
            return;
        }
        if dir_ignored {
            if build.ignored_count >= limits.max_ignored_entries
                || *ignored_dirs_scanned >= limits.max_ignored_directories
                || *total_dirs_scanned >= limits.max_directories
            {
                build.ignored_truncated = true;
                continue;
            }
            *ignored_dirs_scanned += 1;
        } else if build.primary_count >= limits.max_primary_entries
            || *total_dirs_scanned >= limits.max_directories
        {
            build.primary_truncated = true;
            continue;
        }
        *total_dirs_scanned += 1;

        let dir_path = join_relative_os(root, &dir_rel);
        let Ok(read_dir) = std::fs::read_dir(&dir_path) else {
            continue;
        };
        let mut children = Vec::new();
        for item in read_dir.flatten() {
            if let Some(name) = item.file_name().to_str().map(str::to_owned)
                && !name.is_empty()
                && name != "."
                && name != ".."
                && !name.eq_ignore_ascii_case(".git")
            {
                children.push((name, item.path()));
            }
        }
        children.sort_unstable_by(|a, b| a.0.cmp(&b.0));

        for (name, entry_path) in children {
            if cancelled.load(Ordering::Acquire) {
                build.cancelled = true;
                return;
            }
            if Instant::now() >= deadline {
                build.timed_out = true;
                return;
            }
            let child_rel = format!("{dir_rel}/{name}");
            if !safe_relative_path(&child_rel) {
                continue;
            }
            match classify_entry(root, &entry_path, true) {
                Ok(EntryTarget::Directory {
                    canonical,
                    is_symlink,
                }) => {
                    if is_hard_pruned_directory(&name) {
                        continue;
                    }
                    let Some(canon_dir) = canonical else {
                        continue;
                    };
                    let within_ws = parent_within_ws
                        && (!is_symlink || canonical_within_workspace(canonical_root, &canon_dir));
                    let child_ignored = IgnoreChain::is_ignored(
                        ignore_chain.as_ref(),
                        &child_rel,
                        &name,
                        true,
                        dir_ignored,
                    );
                    // Phase B 链接子树产出的所有后代目录均将 `is_symlink` 置为 true（语义为“条目自身或任一祖先路径穿过了符号链接/重解析点”），
                    // 确保下游 `paths-exist` 自动跳过热快照且 `workspace_index_entry_allowed` 强制复核物理规范路径。
                    push_entry_within_limits(
                        build,
                        IndexedPathEntry::new(
                            child_rel.clone(),
                            0,
                            true,
                            child_ignored,
                            within_ws,
                            true,
                        )
                        .with_leaf_symlink(is_symlink),
                        limits,
                    );
                    if visited_dirs.insert(canonical_dir_key(&canon_dir)) {
                        queue.push_back((
                            child_rel,
                            child_ignored,
                            ignore_chain.clone(),
                            within_ws,
                        ));
                    }
                }
                Ok(EntryTarget::File { size, is_symlink }) => {
                    let within_ws = parent_within_ws
                        && (!is_symlink
                            || std::fs::canonicalize(&entry_path).is_ok_and(|canon| {
                                canonical_within_workspace(canonical_root, &canon)
                            }));
                    let child_ignored = IgnoreChain::is_ignored(
                        ignore_chain.as_ref(),
                        &child_rel,
                        &name,
                        false,
                        dir_ignored,
                    );
                    // Phase B 链接子树产出的所有后代文件均将 `is_symlink` 置为 true（语义为“条目自身或任一祖先路径穿过了符号链接/重解析点”），
                    // 阻断工作区内指向 `.claude`/`.ssh`/`.elves` 的别名目录链接在索引搜索与 `paths-exist` 中绕过物理策略校验。
                    push_entry_within_limits(
                        build,
                        IndexedPathEntry::new(
                            child_rel,
                            size,
                            false,
                            child_ignored,
                            within_ws,
                            true,
                        )
                        .with_leaf_symlink(is_symlink),
                        limits,
                    );
                }
                Ok(EntryTarget::Unsupported) | Err(_) => {}
            }
        }
    }
}

pub(crate) fn canonical_within_workspace(canonical_root: &Path, canonical_target: &Path) -> bool {
    if !canonical_target.starts_with(canonical_root) {
        return false;
    }
    canonical_target
        .strip_prefix(canonical_root)
        .ok()
        .is_some_and(|rel| !path_has_git_component(rel))
}
