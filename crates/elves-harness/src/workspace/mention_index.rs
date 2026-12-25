//! 工作区行内 `@` 文件与目录提及索引、Git 变更融合与模糊搜索。

use super::*;

#[cfg(test)]
#[derive(Clone, Debug)]
pub(super) struct MentionIndexEntry {
    pub(super) path: String,
    pub(super) path_lower: String,
    pub(super) name: String,
    pub(super) name_lower: String,
    pub(super) is_dir: bool,
    pub(super) depth: usize,
}

#[derive(Clone, Debug)]
pub(super) struct MentionChangeSet {
    pub(super) exact: Arc<HashMap<String, String>>,
    /// `--untracked-files=normal` 返回的未跟踪目录前缀（不含尾 `/`），用于标记其下全部文件/目录为新增变更。
    pub(super) untracked_dirs: Arc<Vec<String>>,
}

impl MentionChangeSet {
    pub(super) fn empty() -> Self {
        Self {
            exact: Arc::new(HashMap::new()),
            untracked_dirs: Arc::new(Vec::new()),
        }
    }

    pub(super) fn from_cached(cached: super::index_service::CachedGitStatusSnapshot) -> Self {
        Self {
            exact: cached.exact,
            untracked_dirs: cached.untracked_dirs,
        }
    }

    pub(super) fn status_for(&self, path: &str) -> Option<&str> {
        if let Some(status) = self.exact.get(path) {
            return Some(status.as_str());
        }
        for dir in self.untracked_dirs.iter() {
            if path == dir
                || (path.len() > dir.len()
                    && path.starts_with(dir.as_str())
                    && path.as_bytes()[dir.len()] == b'/')
            {
                return Some("A");
            }
        }
        None
    }
}

#[cfg(test)]
#[derive(Clone, Debug)]
pub(super) struct MentionIndexSnapshot {
    pub(super) loaded_at: Instant,
    pub(super) last_used: Instant,
    pub(super) watch_generation: Option<u64>,
    pub(super) entries: Arc<Vec<MentionIndexEntry>>,
    pub(super) truncated: bool,
    #[allow(dead_code)]
    pub(super) changes: Arc<MentionChangeSet>,
}

/// 保留供历史边界单测直接断言残缺索引不入缓存；生产环境已统一收敛至 `WorkspaceIndexService`。
#[cfg(test)]
#[derive(Default)]
pub(crate) struct MentionIndexCache {
    pub(super) entries: std::sync::Mutex<HashMap<PathBuf, MentionIndexSnapshot>>,
}

#[cfg(test)]
impl MentionIndexCache {
    pub(super) fn get(
        &self,
        root: &Path,
        watch_generation: Option<u64>,
    ) -> Option<MentionIndexSnapshot> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let valid = map.get(root).is_some_and(|snapshot| {
            snapshot.loaded_at.elapsed() < MENTION_INDEX_CACHE_TTL
                && snapshot.watch_generation == watch_generation
        });
        if !valid {
            map.remove(root);
            return None;
        }
        let snapshot = map.get_mut(root)?;
        snapshot.last_used = Instant::now();
        Some(snapshot.clone())
    }

    pub(super) fn insert(&self, root: PathBuf, snapshot: MentionIndexSnapshot) {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, item| item.loaded_at.elapsed() < MENTION_INDEX_CACHE_TTL);
        if !map.contains_key(&root)
            && map.len() >= MAX_MENTION_INDEX_CACHE_ROOTS
            && let Some(oldest) = map
                .iter()
                .min_by_key(|(_, item)| item.last_used)
                .map(|(key, _)| key.clone())
        {
            map.remove(&oldest);
        }
        map.insert(root, snapshot);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MentionSearchItem {
    pub(super) path: String,
    pub(super) name: String,
    pub(super) kind: &'static str,
    pub(super) changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) change_status: Option<String>,
}

#[cfg(test)]
pub(super) fn canonical_within_workspace_no_git(
    canonical_root: &Path,
    canonical_target: &Path,
) -> bool {
    super::index_service::canonical_within_workspace(canonical_root, canonical_target)
}

#[cfg(test)]
pub(super) fn make_mention_entry(path: String, is_dir: bool) -> MentionIndexEntry {
    let name = path.rsplit('/').next().unwrap_or(&path).to_owned();
    let depth = path.bytes().filter(|&b| b == b'/').count();
    let path_lower = path.to_ascii_lowercase();
    let name_lower = name.to_ascii_lowercase();
    MentionIndexEntry {
        path,
        path_lower,
        name,
        name_lower,
        is_dir,
        depth,
    }
}

#[cfg(test)]
pub(super) struct MentionIndexBuild {
    pub(super) entries: Vec<MentionIndexEntry>,
    pub(super) limit_truncated: bool,
    pub(super) timed_out: bool,
    pub(super) cancelled: bool,
}

#[cfg(test)]
impl MentionIndexBuild {
    pub(super) fn truncated(&self) -> bool {
        self.limit_truncated || self.timed_out || self.cancelled
    }

    pub(super) fn timed_out_or_cancelled(&self) -> bool {
        self.timed_out || self.cancelled
    }
}

#[cfg(test)]
pub(super) fn index_from_git_ls_files(
    root: &Path,
    bytes: &[u8],
    input_truncated: bool,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<MentionIndexBuild, ApiError> {
    let canonical_root =
        std::fs::canonicalize(root).map_err(|_| ApiError::new(404, "项目目录不存在或无法读取"))?;
    let bytes = if input_truncated {
        &bytes[..bytes
            .iter()
            .rposition(|byte| *byte == 0)
            .map_or(0, |index| index + 1)]
    } else {
        bytes
    };
    let mut entries = Vec::new();
    let mut seen_paths = HashSet::new();
    // 缓存父目录安全校验结果（路径 -> 是否合法且在工作区内），避免对共享父目录重复 stat/canonicalize。
    let mut parent_allowed: HashMap<String, bool> = HashMap::new();
    let mut limit_truncated = input_truncated;
    let mut timed_out = false;
    let mut is_cancelled = false;

    let check_parent_chain = |rel_path: &str,
                              parent_allowed: &mut HashMap<String, bool>,
                              seen_paths: &mut HashSet<String>,
                              entries: &mut Vec<MentionIndexEntry>,
                              limit_truncated: &mut bool|
     -> bool {
        let mut dirs_to_check = Vec::new();
        let mut cursor = rel_path;
        while let Some((parent, _)) = cursor.rsplit_once('/') {
            if let Some(&ok) = parent_allowed.get(parent) {
                if !ok {
                    return false;
                }
                break;
            }
            dirs_to_check.push(parent);
            cursor = parent;
        }
        // 从浅到深校验父目录
        for parent in dirs_to_check.into_iter().rev() {
            let full = root.join(parent);
            let allowed = match std::fs::symlink_metadata(&full) {
                Ok(meta) if elves_core::is_link_metadata(&meta) => {
                    match (std::fs::metadata(&full), std::fs::canonicalize(&full)) {
                        (Ok(target_meta), Ok(canon)) => {
                            target_meta.is_dir()
                                && canonical_within_workspace_no_git(&canonical_root, &canon)
                        }
                        _ => false,
                    }
                }
                Ok(meta) => meta.is_dir(),
                Err(_) => false,
            };
            parent_allowed.insert(parent.to_owned(), allowed);
            if !allowed {
                return false;
            }
            if seen_paths.insert(parent.to_owned()) {
                if entries.len() < MAX_MENTION_INDEX_ENTRIES {
                    entries.push(make_mention_entry(parent.to_owned(), true));
                } else {
                    *limit_truncated = true;
                }
            }
        }
        true
    };

    for (idx, record) in bytes.split(|&b| b == 0).enumerate() {
        if record.is_empty() {
            continue;
        }
        if idx % 256 == 0 {
            if cancelled.load(Ordering::Acquire) {
                is_cancelled = true;
                break;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                break;
            }
        }
        if entries.len() >= MAX_MENTION_INDEX_ENTRIES {
            limit_truncated = true;
            break;
        }
        let Ok(raw_path) = std::str::from_utf8(record) else {
            continue;
        };
        let path = raw_path.trim_end_matches('/');
        if !safe_relative_path(path) {
            continue;
        }
        if !check_parent_chain(
            path,
            &mut parent_allowed,
            &mut seen_paths,
            &mut entries,
            &mut limit_truncated,
        ) {
            continue;
        }
        let full = root.join(path);
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            continue;
        };
        let is_dir = if elves_core::is_link_metadata(&meta) {
            let (Ok(target_meta), Ok(canon)) =
                (std::fs::metadata(&full), std::fs::canonicalize(&full))
            else {
                continue;
            };
            if !canonical_within_workspace_no_git(&canonical_root, &canon) {
                continue;
            }
            if target_meta.is_dir() {
                true
            } else if target_meta.is_file() {
                false
            } else {
                continue;
            }
        } else if meta.is_dir() {
            true
        } else if meta.is_file() {
            false
        } else {
            continue;
        };
        if seen_paths.insert(path.to_owned()) {
            if entries.len() < MAX_MENTION_INDEX_ENTRIES {
                entries.push(make_mention_entry(path.to_owned(), is_dir));
            } else {
                limit_truncated = true;
                break;
            }
        }
    }
    Ok(MentionIndexBuild {
        entries,
        limit_truncated,
        timed_out,
        cancelled: is_cancelled,
    })
}

/// 统一委托 `index_service::scan_workspace_snapshot` 构建工作区提及快照：
#[cfg(test)]
pub(super) fn index_from_bfs_scan(
    root: &Path,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<MentionIndexBuild, ApiError> {
    let limits = super::index_service::IndexScanLimits {
        max_primary_entries: MAX_MENTION_INDEX_ENTRIES,
        max_ignored_entries: 0,
        max_directories: MAX_MENTION_BFS_DIRECTORIES,
        max_ignored_directories: 0,
    };
    let build = super::index_service::scan_workspace_snapshot(root, limits, cancelled, deadline)?;
    let entries = build
        .entries
        .into_iter()
        .filter(|entry| entry.is_within_workspace() && !entry.is_ignored())
        .map(|entry| make_mention_entry(entry.path().to_owned(), entry.is_dir()))
        .collect();
    Ok(MentionIndexBuild {
        entries,
        limit_truncated: build.primary_truncated,
        timed_out: build.timed_out,
        cancelled: build.cancelled,
    })
}

pub(super) fn parse_mention_change_statuses(
    bytes: &[u8],
    input_truncated: bool,
) -> MentionChangeSet {
    let bytes = if input_truncated {
        &bytes[..bytes
            .iter()
            .rposition(|byte| *byte == 0)
            .map_or(0, |index| index + 1)]
    } else {
        bytes
    };
    let mut exact = HashMap::new();
    let mut untracked_dirs = Vec::new();
    let mut records = bytes.split(|&b| b == 0);
    while let Some(record) = records.next() {
        if record.len() < 4 || record[2] != b' ' {
            continue;
        }
        let x = record[0];
        let y = record[1];
        let renamed = matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C');
        if renamed && records.next().is_none() {
            break;
        }
        let Ok(raw_path) = std::str::from_utf8(&record[3..]) else {
            continue;
        };
        if x == b'?' && y == b'?' {
            if let Some(dir) = raw_path.strip_suffix('/') {
                if safe_relative_path(dir) {
                    exact
                        .entry(dir.to_owned())
                        .or_insert_with(|| "A".to_owned());
                    untracked_dirs.push(dir.to_owned());
                }
            } else if safe_relative_path(raw_path) {
                exact
                    .entry(raw_path.to_owned())
                    .or_insert_with(|| "A".to_owned());
            }
            continue;
        }
        if !safe_relative_path(raw_path) {
            continue;
        }
        let status = if x == b'U' || y == b'U' || matches!([x, y], [b'A', b'A'] | [b'D', b'D']) {
            "U".to_owned()
        } else if y != b' ' && y != b'!' {
            char::from(y).to_string()
        } else if x != b' ' && x != b'!' {
            char::from(x).to_string()
        } else {
            continue;
        };
        exact.entry(raw_path.to_owned()).or_insert(status);
    }
    MentionChangeSet {
        exact: Arc::new(exact),
        untracked_dirs: Arc::new(untracked_dirs),
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct MentionSearchBudgets {
    pub(super) request_timeout: Duration,
    pub(super) index_build_timeout: Duration,
    pub(super) scan_min_timeout: Duration,
    #[allow(dead_code)]
    pub(super) git_ls_timeout: Duration,
    pub(super) git_status_timeout: Duration,
}

impl MentionSearchBudgets {
    pub(super) const fn production() -> Self {
        Self {
            request_timeout: MENTION_SEARCH_REQUEST_TIMEOUT,
            index_build_timeout: MENTION_INDEX_BUILD_TIMEOUT,
            scan_min_timeout: MENTION_SCAN_MIN_TIMEOUT,
            git_ls_timeout: MENTION_GIT_LS_TIMEOUT,
            git_status_timeout: MENTION_GIT_STATUS_TIMEOUT,
        }
    }
}

pub(super) async fn load_mention_change_set_with_fetcher<F, Fut>(
    state: &WebState,
    root: &Path,
    is_git_repo: bool,
    timeout: Duration,
    fetch_status: F,
) -> MentionChangeSet
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<GitOutput, ApiError>>,
{
    let changes_reg = state.controller.workspace.changes();
    if let Some(hot) = changes_reg.hot_change_statuses(root, state.desktop).await {
        return MentionChangeSet {
            exact: Arc::new(hot),
            untracked_dirs: Arc::new(Vec::new()),
        };
    }
    if !is_git_repo || timeout.is_zero() {
        return MentionChangeSet::empty();
    }
    let path_index = state.controller.workspace.path_index();
    let current_topo = changes_reg.current_topology(root).await;
    if let Some(cached) = path_index.peek_fresh_git_status(root, current_topo) {
        return MentionChangeSet::from_cached(cached);
    }
    let output = tokio::time::timeout(timeout, fetch_status()).await;
    match output {
        Ok(Ok(out)) if out.success || out.truncated => {
            let parsed = parse_mention_change_statuses(&out.bytes, out.truncated);
            path_index.insert_git_status(
                root,
                super::index_service::CachedGitStatusSnapshot::from_arcs(
                    parsed.exact.clone(),
                    parsed.untracked_dirs.clone(),
                    current_topo,
                ),
            );
            parsed
        }
        _ => MentionChangeSet::empty(),
    }
}

#[cfg(test)]
pub(super) async fn load_mention_change_set(
    state: &WebState,
    root: &Path,
    is_git_repo: bool,
    timeout: Duration,
    authorization: &HarnessAuthorization,
) -> MentionChangeSet {
    load_mention_change_set_with_fetcher(state, root, is_git_repo, timeout, || {
        git(
            root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=normal",
                "--ignore-submodules=all",
            ],
            MAX_STATUS_BYTES,
            authorization,
        )
    })
    .await
}

#[cfg(test)]
pub(super) fn subsequence_fuzzy_bonus(target: &str, query: &str) -> Option<i32> {
    super::index_service::ranker::subsequence_fuzzy_bonus(target, query)
}

#[cfg(test)]
pub(super) fn score_mention_entry(
    entry: &MentionIndexEntry,
    query_lower: &str,
    changed: bool,
) -> Option<i32> {
    let base_score = if entry.name_lower == query_lower {
        if entry.path_lower == query_lower {
            650
        } else {
            600
        }
    } else if entry.path_lower == query_lower {
        650
    } else if entry.name_lower.starts_with(query_lower) {
        500
    } else if let Some(pos) = entry.name_lower.find(query_lower) {
        let boundary_bonus = if pos > 0
            && entry.name_lower[..pos]
                .chars()
                .next_back()
                .is_some_and(|c| matches!(c, '-' | '_' | '.'))
        {
            15
        } else {
            0
        };
        400 + boundary_bonus
    } else if entry.path_lower.starts_with(query_lower)
        || entry
            .path_lower
            .find(query_lower)
            .is_some_and(|pos| pos > 0 && entry.path_lower.as_bytes()[pos - 1] == b'/')
        || (!query_lower.contains('/')
            && entry
                .path_lower
                .split('/')
                .any(|seg| seg.starts_with(query_lower)))
    {
        300
    } else if entry.path_lower.contains(query_lower) {
        200
    } else {
        100 + subsequence_fuzzy_bonus(&entry.path_lower, query_lower)?
    };
    Some(base_score + if changed { 25 } else { 0 })
}

#[cfg(test)]
fn build_mention_search_item(
    entry: &MentionIndexEntry,
    changes: &MentionChangeSet,
) -> MentionSearchItem {
    let status = changes.status_for(&entry.path).map(str::to_owned);
    MentionSearchItem {
        path: entry.path.clone(),
        name: entry.name.clone(),
        kind: if entry.is_dir { "directory" } else { "file" },
        changed: status.is_some(),
        change_status: status,
    }
}

#[cfg(test)]
pub(super) fn select_mention_items(
    entries: &[MentionIndexEntry],
    changes: &MentionChangeSet,
    query: &str,
    limit: usize,
) -> (Vec<MentionSearchItem>, bool) {
    let normalized_query = query.trim().replace('\\', "/");
    let query_clean = normalized_query
        .strip_prefix("./")
        .filter(|rest| !rest.is_empty())
        .unwrap_or(&normalized_query);

    if query_clean.is_empty() {
        // 空查询：优先 Git 变更项，再输出工作区顶层目录与顶层文件，最后按浅层级补足。
        let mut ranked: Vec<(u8, usize, bool, usize)> = entries
            .iter()
            .enumerate()
            .map(|(idx, entry)| {
                let is_changed = changes.status_for(&entry.path).is_some();
                let group = if is_changed {
                    0u8
                } else if entry.depth == 0 && entry.is_dir {
                    1u8
                } else if entry.depth == 0 {
                    2u8
                } else {
                    3u8
                };
                (group, entry.depth, !entry.is_dir, idx)
            })
            .collect();
        let total = ranked.len();
        let cmp = |a: &(u8, usize, bool, usize), b: &(u8, usize, bool, usize)| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| a.2.cmp(&b.2))
                .then_with(|| entries[a.3].path_lower.cmp(&entries[b.3].path_lower))
        };
        if ranked.len() > limit {
            ranked.select_nth_unstable_by(limit, cmp);
            ranked.truncate(limit);
        }
        ranked.sort_by(cmp);
        let items = ranked
            .into_iter()
            .map(|(_, _, _, idx)| build_mention_search_item(&entries[idx], changes))
            .collect();
        return (items, total > limit);
    }

    let query_lower = query_clean.to_ascii_lowercase();
    let mut scored: Vec<(i32, usize, usize, usize)> = Vec::new();
    for (idx, entry) in entries.iter().enumerate() {
        let changed = changes.status_for(&entry.path).is_some();
        if let Some(score) = score_mention_entry(entry, &query_lower, changed) {
            scored.push((score, entry.depth, entry.path.len(), idx));
        }
    }
    let total = scored.len();
    let cmp = |a: &(i32, usize, usize, usize), b: &(i32, usize, usize, usize)| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| entries[a.3].path_lower.cmp(&entries[b.3].path_lower))
    };
    if scored.len() > limit {
        scored.select_nth_unstable_by(limit, cmp);
        scored.truncate(limit);
    }
    scored.sort_by(cmp);
    let items = scored
        .into_iter()
        .map(|(_, _, _, idx)| build_mention_search_item(&entries[idx], changes))
        .collect();
    (items, total > limit)
}

#[cfg(test)]
pub(super) fn finalize_mention_index_build(
    state: &WebState,
    root: PathBuf,
    watch_generation: Option<u64>,
    build: MentionIndexBuild,
    changes: MentionChangeSet,
) -> Result<(PathBuf, MentionIndexSnapshot), ApiError> {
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
        // 超时或取消导致的残缺索引严禁写入 9 秒缓存，仅在已有部分条目时返回受限响应。
        let now = Instant::now();
        return Ok((
            root,
            MentionIndexSnapshot {
                loaded_at: now,
                last_used: now,
                watch_generation,
                entries: Arc::new(build.entries),
                truncated: true,
                changes: Arc::new(changes),
            },
        ));
    }
    let truncated = build.truncated();
    let now = Instant::now();
    let snapshot = MentionIndexSnapshot {
        loaded_at: now,
        last_used: now,
        watch_generation,
        entries: Arc::new(build.entries),
        truncated,
        changes: Arc::new(changes),
    };
    state
        .controller
        .workspace
        .mention_index()
        .insert(root.clone(), snapshot.clone());
    Ok((root, snapshot))
}

// 用户选择方案 A：行内 `@` 工作区文件/目录模糊检索接口（只读），严格限制于当前会话/项目物理工作区根内部，
// 绝不回退引擎目录或暴露工作区外软链接；经短 TTL + workspace_changes generation 缓存与 4 并发信号量保护热路径性能。
pub(crate) async fn mention_search_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    mention_search_value_with_options(
        state,
        device,
        payload,
        MentionSearchBudgets::production(),
        |root, authorization| {
            let root = root.to_path_buf();
            let authorization = authorization.clone();
            async move {
                git(
                    &root,
                    &[
                        "status",
                        "--porcelain=v1",
                        "-z",
                        "--untracked-files=normal",
                        "--ignore-submodules=all",
                    ],
                    MAX_STATUS_BYTES,
                    &authorization,
                )
                .await
            }
        },
    )
    .await
}

pub(super) async fn mention_search_value_with_options<F, Fut>(
    state: &WebState,
    device: crate::Device,
    payload: Value,
    budgets: MentionSearchBudgets,
    fetch_status: F,
) -> Result<Value, ApiError>
where
    F: FnOnce(&Path, &HarnessAuthorization) -> Fut,
    Fut: std::future::Future<Output = Result<GitOutput, ApiError>>,
{
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let obj = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "工作区检索参数无效"))?;
    if obj
        .keys()
        .any(|key| !matches!(key.as_str(), "threadId" | "projectId" | "query" | "limit"))
    {
        return Err(ApiError::new(400, "工作区检索包含不支持的参数"));
    }
    let query = match obj.get("query") {
        None => String::new(),
        Some(Value::String(s)) if s.len() <= 256 && !s.contains('\0') => s.clone(),
        Some(_) => return Err(ApiError::new(400, "工作区检索关键词无效")),
    };
    let limit = match obj.get("limit") {
        None => MENTION_SEARCH_DEFAULT_LIMIT,
        Some(value) => value
            .as_u64()
            .map(|n| (n.min(MENTION_SEARCH_MAX_LIMIT as u64) as usize).max(1))
            .ok_or_else(|| ApiError::new(400, "工作区检索数量上限无效"))?,
    };
    let mut identity = serde_json::Map::new();
    if let Some(value) = obj.get("threadId") {
        identity.insert("threadId".into(), value.clone());
    }
    if let Some(value) = obj.get("projectId") {
        identity.insert("projectId".into(), value.clone());
    }
    let identity = Value::Object(identity);
    crate::workspace_identity(&identity)?;

    let request_deadline = Instant::now() + budgets.request_timeout;
    let (root, context, snapshot, changes) = tokio::time::timeout(budgets.request_timeout, async {
        let (cwd, context) =
            crate::workspace_file_context(state, &identity, &authorization).await?;
        let root = match resolve_workspace_root(cwd, &authorization).await {
            Ok(root) => root,
            Err(error) if error.status_code() == 504 => {
                return Err(ApiError::new(503, error.message));
            }
            Err(error) => return Err(error),
        };
        let changes_reg = state.controller.workspace.changes();
        let path_index = state.controller.workspace.path_index();
        let cancelled = Arc::new(AtomicBool::new(false));
        let _cancel_guard = CancelGuard(cancelled.clone());

        let initial_topo = changes_reg.current_topology(&root).await;
        let hot_snapshot = path_index.peek_fresh(&root, initial_topo);
        let is_git_repo = if let Some(ref hot) = hot_snapshot {
            hot.has_git_marker
        } else {
            let root_for_marker = root.clone();
            tokio::task::spawn_blocking(move || has_repository_marker(&root_for_marker))
                .await
                .unwrap_or(false)
        };

        let remaining = request_deadline.saturating_duration_since(Instant::now());
        let git_status_timeout = budgets
            .git_status_timeout
            .min(remaining.saturating_sub(budgets.scan_min_timeout));

        let changes_fut = load_mention_change_set_with_fetcher(
            state,
            &root,
            is_git_repo,
            git_status_timeout,
            || fetch_status(&root, &authorization),
        );

        let index_fut = async {
            if let Some(hot) = hot_snapshot {
                return Ok::<_, ApiError>(hot);
            }
            let _permit = state
                .controller
                .workspace
                .acquire_mention_search_slot()
                .await
                .map_err(|_| ApiError::new(503, "工作区文件检索繁忙，请稍后重试"))?;
            let build_budget = request_deadline
                .saturating_duration_since(Instant::now())
                .min(budgets.index_build_timeout);
            path_index
                .get_or_build(
                    &root,
                    super::index_service::IndexScanLimits::production(),
                    build_budget,
                    cancelled.clone(),
                    || changes_reg.current_topology(&root),
                )
                .await
        };

        let (snapshot_res, changes) = tokio::join!(index_fut, changes_fut);
        Ok::<_, ApiError>((root, context, snapshot_res?, changes))
    })
    .await
    .map_err(|_| ApiError::new(503, "工作区文件检索超时，请稍后重试"))??;

    let policy =
        PathAccessPolicy::for_workspace_request(state, Some(&context), Some(&root), &authorization)
            .await;
    let root_for_rank = root.clone();
    let query_for_rank = query.clone();
    let rank_cancelled = Arc::new(AtomicBool::new(false));
    let _rank_cancel_guard = CancelGuard(rank_cancelled.clone());
    let (items, truncated) = policy
        .run_blocking(move || {
            let active_policy = path_security::current_thread_policy();
            let mut entry_filter = WorkspaceIndexEntryFilter::new(&root_for_rank, &active_policy);
            let outcome = super::index_service::rank_entries(
                &snapshot.entries,
                super::index_service::RankSearchParams {
                    consumer: super::index_service::SearchConsumer::MentionPopup,
                    query: &query_for_rank,
                    limit,
                    include_ignored: false,
                    is_changed: |path| changes.status_for(path).is_some(),
                    is_allowed: |entry| entry_filter.is_allowed(entry),
                    cancelled: Some(&rank_cancelled),
                },
            );
            if outcome.cancelled {
                return Err(ApiError::new(503, "工作区文件检索已取消，请稍后重试"));
            }
            let items: Vec<MentionSearchItem> = outcome
                .indices
                .into_iter()
                .map(|idx| {
                    let entry = &snapshot.entries[idx];
                    let status = changes.status_for(entry.path()).map(str::to_owned);
                    MentionSearchItem {
                        path: entry.path().to_owned(),
                        name: entry.name().to_owned(),
                        kind: if entry.is_dir() { "directory" } else { "file" },
                        changed: status.is_some(),
                        change_status: status,
                    }
                })
                .collect();
            let result_truncated = outcome.total_matches > limit;
            Ok::<_, ApiError>((
                items,
                snapshot.truncated_for(outcome.auto_included_ignored) || result_truncated,
            ))
        })
        .await
        .map_err(|_| ApiError::new(503, "工作区文件检索失败，请稍后重试"))??;
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    Ok(json!({
        "ok": true,
        "root": elves_core::strip_verbatim_prefix(&root, false)
            .to_string_lossy()
            .replace('\\', "/"),
        "query": query,
        "truncated": truncated,
        "items": items,
    }))
}

pub(crate) async fn mention_search(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = crate::authorized(&state, &headers).await?;
    Ok(no_store(
        mention_search_value(&state, device, payload).await?,
    ))
}
