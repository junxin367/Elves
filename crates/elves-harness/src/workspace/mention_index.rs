//! 工作区行内 `@` 文件与目录提及索引、Git 变更融合与模糊搜索。

use super::*;

#[cfg(test)]
#[derive(Clone, Debug)]
pub(super) struct MentionIndexEntry {
    pub(super) path: String,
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

pub(super) fn mention_search_item_from_entry(
    entry: &super::index_service::IndexedPathEntry,
    changes: &MentionChangeSet,
) -> MentionSearchItem {
    let status = changes.status_for(entry.path()).map(str::to_owned);
    MentionSearchItem {
        path: entry.path().to_owned(),
        name: entry.name().to_owned(),
        kind: if entry.is_dir() { "directory" } else { "file" },
        changed: status.is_some(),
        change_status: status,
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
        .map(|entry| MentionIndexEntry {
            path: entry.path().to_owned(),
        })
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
                .map(|idx| mention_search_item_from_entry(&snapshot.entries[idx], &changes))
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
