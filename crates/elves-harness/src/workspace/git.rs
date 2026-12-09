use super::*;

pub(super) fn git_marker_fingerprint(dir: &Path) -> Option<GitMarkerFingerprint> {
    let metadata = std::fs::symlink_metadata(dir.join(".git")).ok()?;
    if is_link(&metadata) || (!metadata.is_dir() && !metadata.is_file()) {
        return None;
    }
    Some(GitMarkerFingerprint {
        is_dir: metadata.is_dir(),
        len: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

pub(super) fn verify_cached_workspace_root(cwd: &Path, entry: &WorkspaceRootCacheEntry) -> Option<PathBuf> {
    let canonical_cwd = std::fs::canonicalize(cwd).ok()?;
    if canonical_cwd != entry.canonical_cwd {
        return None;
    }
    if entry.is_git_repo {
        let marker = git_marker_fingerprint(&entry.root)?;
        if Some(marker) != entry.git_marker {
            return None;
        }
        // 确认 cwd 与缓存 root 之间没有新创建的内层 .git 仓库。
        let mut cursor = canonical_cwd.as_path();
        while cursor != entry.root {
            if has_repository_marker(cursor) {
                return None;
            }
            cursor = cursor.parent()?;
        }
        if !workspace_root_matches(cwd, &entry.root) {
            return None;
        }
        return Some(entry.root.clone());
    }
    // 非 Git 工作区：若向上任意祖先目录新出现 .git 标记则失效重查。
    for ancestor in canonical_cwd.ancestors() {
        if has_repository_marker(ancestor) {
            return None;
        }
    }
    if !workspace_root_matches(cwd, &entry.root) {
        return None;
    }
    Some(entry.root.clone())
}

pub(crate) async fn resolve_workspace_root(
    cwd: PathBuf,
    authorization: &HarnessAuthorization,
) -> Result<PathBuf, ApiError> {
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let cached_entry = {
        let cache = WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let guard = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&cwd)
            .filter(|entry| entry.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL)
            .cloned()
    };
    if let Some(entry) = cached_entry {
        let cwd_check = cwd.clone();
        if let Ok(Some(verified_root)) =
            tokio::task::spawn_blocking(move || verify_cached_workspace_root(&cwd_check, &entry))
                .await
        {
            return Ok(verified_root);
        }
    }

    let output = git(
        &cwd,
        &["rev-parse", "--show-toplevel"],
        32 * 1024,
        authorization,
    )
    .await?;
    if output.truncated {
        return Err(ApiError::new(503, "Git 仓库目录超过读取上限"));
    }
    let is_git_repo = output.success;
    let root = if output.success {
        let root = String::from_utf8(output.bytes)
            .map_err(|_| ApiError::new(422, "Git 仓库路径编码无法识别"))?;
        let root = root.strip_suffix('\n').unwrap_or(&root);
        PathBuf::from(root.strip_suffix('\r').unwrap_or(root))
    } else {
        // 非 Git 的多仓库容器以会话工作目录为边界，不要求容器自身有 .git。
        cwd.clone()
    };
    let cwd_for_cache = cwd.clone();
    let (verified_root, cache_entry) = tokio::task::spawn_blocking(move || {
        let root = std::fs::canonicalize(root)
            .map_err(|_| ApiError::new(404, "当前会话的工作目录已失效"))?;
        if !workspace_root_matches(&cwd, &root) {
            return Err(ApiError::new(403, "项目目录与当前会话不一致"));
        }
        let cache_entry = std::fs::canonicalize(&cwd).ok().map(|canonical_cwd| {
            let git_marker = if is_git_repo {
                git_marker_fingerprint(&root)
            } else {
                None
            };
            WorkspaceRootCacheEntry {
                root: root.clone(),
                canonical_cwd,
                is_git_repo,
                git_marker,
                loaded_at: Instant::now(),
            }
        });
        Ok((root, cache_entry))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取项目目录"))??;

    if let Some(entry) = cache_entry
        && (!entry.is_git_repo || entry.git_marker.is_some())
    {
        let cache = WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let mut guard = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, existing| existing.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL);
        if guard.len() >= WORKSPACE_ROOT_CACHE_MAX_ENTRIES && !guard.contains_key(&cwd_for_cache)
            && let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, value)| value.loaded_at)
                .map(|(key, _)| key.clone())
        {
            guard.remove(&oldest_key);
        }
        guard.insert(cwd_for_cache, entry);
    }

    Ok(verified_root)
}

pub(super) fn has_repository_marker(root: &Path) -> bool {
    std::fs::symlink_metadata(root.join(".git"))
        .is_ok_and(|metadata| !is_link(&metadata) && (metadata.is_dir() || metadata.is_file()))
}

pub(super) async fn repository_in_workspace(
    root: &Path,
    relative: &str,
    authorization: &HarnessAuthorization,
) -> Result<Repository, ApiError> {
    let root = root.to_owned();
    let relative = relative.to_owned();
    let selected = tokio::task::spawn_blocking(move || {
        let selected = if relative.is_empty() {
            root
        } else {
            safe_local_path(&root, &relative)?
        };
        if !has_repository_marker(&selected) {
            return Err(ApiError::new(409, "仓库目录已变化，请刷新变更列表"));
        }
        Ok(selected)
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取所选仓库目录"))??;
    let repository = Repository::discover(selected.clone(), authorization.clone()).await?;
    if repository.root != selected {
        return Err(ApiError::new(409, "仓库归属已变化，请刷新变更列表"));
    }
    Ok(repository)
}

impl WorkspaceRepositories {
    pub(super) async fn discover(
        cwd: PathBuf,
        authorization: &HarnessAuthorization,
    ) -> Result<Self, ApiError> {
        let root = resolve_workspace_root(cwd, authorization).await?;
        tokio::task::spawn_blocking(move || Self::scan(root))
            .await
            .map_err(|_| ApiError::new(503, "无法发现项目内的 Git 仓库"))?
    }

    pub(super) fn scan(root: PathBuf) -> Result<Self, ApiError> {
        let started = Instant::now();
        let mut pending = VecDeque::from([String::new()]);
        let mut paths = Vec::new();
        let mut directories = 0;
        let mut entries_seen = 0;
        let mut truncated = false;
        // 独立子仓库可能被外层 .gitignore 忽略；发现阶段按目录识别 .git，
        // 每个仓库的变更仍由它自己的 Git 和忽略规则计算，不跟随目录联接越出项目。
        'scan: while let Some(relative) = pending.pop_front() {
            if directories == MAX_REPOSITORY_DIRECTORIES
                || started.elapsed() >= REPOSITORY_DISCOVERY_TIMEOUT
            {
                truncated = true;
                break;
            }
            directories += 1;
            let directory = root.join(&relative);
            if has_repository_marker(&directory) {
                if paths.len() == MAX_REPOSITORIES {
                    truncated = true;
                    break;
                }
                paths.push(relative.clone());
            }
            let entries = match std::fs::read_dir(&directory) {
                Ok(entries) => entries,
                Err(_) if relative.is_empty() => {
                    return Err(ApiError::new(404, "项目目录不存在或无法读取"));
                }
                Err(_) => {
                    truncated = true;
                    continue;
                }
            };
            for entry in entries {
                entries_seen += 1;
                if entries_seen > MAX_REPOSITORY_ENTRIES
                    || started.elapsed() >= REPOSITORY_DISCOVERY_TIMEOUT
                {
                    truncated = true;
                    break 'scan;
                }
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(_) => {
                        truncated = true;
                        continue;
                    }
                };
                let file_type = match entry.file_type() {
                    Ok(file_type) => file_type,
                    Err(_) => {
                        truncated = true;
                        continue;
                    }
                };
                if !file_type.is_dir() || file_type.is_symlink() {
                    continue;
                }
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    truncated = true;
                    continue;
                };
                // 用户要求变更页不把 .claude/、.agents/ 内的 worktree 识别为额外仓库。
                // 这里只停止子仓库发现，主仓库中这些目录的普通文件仍由 Git 正常计算变更。
                if is_search_skipped_directory(&name)
                    || name.eq_ignore_ascii_case(".claude")
                    || name.eq_ignore_ascii_case(".agents")
                    || matches!(
                        name.as_str(),
                        ".venv"
                            | "venv"
                            | "__pycache__"
                            | ".gradle"
                            | ".next"
                            | "coverage"
                            | "out"
                            | "tmp"
                    )
                {
                    continue;
                }
                let child = if relative.is_empty() {
                    name
                } else {
                    format!("{relative}/{name}")
                };
                if !safe_relative_path(&child) {
                    truncated = true;
                    continue;
                }
                // Windows 目录联接不一定被 file_type 标为 symlink，额外按重解析属性阻断。
                match std::fs::symlink_metadata(entry.path()) {
                    Ok(metadata) if !is_link(&metadata) => pending.push_back(child),
                    Ok(_) => {}
                    Err(_) => truncated = true,
                }
            }
        }
        paths.sort();
        Ok(Self {
            root,
            paths,
            truncated,
        })
    }

    pub(super) async fn listing(&self, authorization: &HarnessAuthorization) -> Result<Value, ApiError> {
        let deadline = tokio::time::Instant::now() + REPOSITORY_LIST_TIMEOUT;
        // 用户要求并发上限为 6；仍保持目录顺序，响应版本和达到列表上限后的取舍保持稳定。
        let reads = self.paths.iter().cloned().map(|path| {
            let root = self.root.clone();
            let authorization = authorization.clone();
            async move {
                let result = tokio::time::timeout_at(deadline, async {
                    let repository = repository_in_workspace(&root, &path, &authorization).await?;
                    let snapshot = repository.snapshot().await?;
                    let git = branch_metadata(&repository.root, &authorization).await;
                    Ok::<_, ApiError>((snapshot, git))
                })
                .await
                .map_err(|_| ApiError::new(504, "仓库变更读取超时，请稍后刷新"))
                .and_then(|result| result);
                (path, result)
            }
        });
        let mut snapshots = stream::iter(reads).buffered(6);
        let mut repositories = Vec::new();
        let mut files = Vec::new();
        let mut truncated = self.truncated;
        while let Some((path, snapshot)) = snapshots.next().await {
            let mut repository = json!({
                "path": &path,
                "root": self.root.join(&path).to_string_lossy(),
                "fileCount": 0,
                "truncated": false,
                "error": null,
            });
            match snapshot {
                Ok((snapshot, git)) => {
                    repository["git"] = git;
                    repository["fileCount"] = json!(snapshot.files.len());
                    repository["truncated"] = json!(snapshot.truncated);
                    truncated |= snapshot.truncated;
                    for entry in snapshot.files {
                        if files.len() == MAX_WORKSPACE_FILES {
                            truncated = true;
                            repository["truncated"] = json!(true);
                            break;
                        }
                        let mut entry = serde_json::to_value(entry)
                            .map_err(|_| ApiError::new(503, "无法生成仓库变更条目"))?;
                        entry["repository"] = json!(&path);
                        files.push(entry);
                    }
                }
                Err(error) => {
                    truncated = true;
                    repository["git"] = json!({"unavailable": true});
                    repository["error"] = json!(error.message);
                }
            }
            repositories.push(repository);
        }
        let git = repositories
            .iter()
            .find(|repository| repository["path"] == "")
            .and_then(|repository| repository.get("git"))
            .cloned()
            .unwrap_or_else(|| json!({"branch": null, "detachedHead": null}));
        Ok(json!({
            "ok": true,
            "root": self.root.to_string_lossy(),
            "git": git,
            "repositories": repositories,
            "files": files,
            "truncated": truncated,
            "message": if truncated {
                Some("部分仓库或文件未能完整读取，请查看仓库状态后刷新。")
            } else if self.paths.is_empty() {
                Some("当前项目目录及子目录中未发现 Git 仓库。")
            } else { None },
        }))
    }
}

impl Repository {
    pub(super) async fn discover(cwd: PathBuf, authorization: HarnessAuthorization) -> Result<Self, ApiError> {
        authorization
            .check()
            .await
            .map_err(crate::authorization_error)?;
        let raw_cwd = cwd.clone();
        let cwd = tokio::task::spawn_blocking(move || {
            std::fs::canonicalize(cwd)
                .map_err(|_| ApiError::new(404, "当前会话的工作目录不存在或无法读取"))
        })
        .await
        .map_err(|_| ApiError::new(503, "无法读取当前会话的工作目录"))??;
        // 优先复用 WORKSPACE_ROOT_CACHE 已核验的 Git 仓库根，省去每次变更右键重复拉起 git rev-parse --show-toplevel；
        // 后续 rev-parse --verify HEAD 仍会继续执行 dubious ownership 与最新 HEAD 校验。
        let cached_git_entry = {
            let cache = WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
            let guard = cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .get(&raw_cwd)
                .or_else(|| guard.get(&cwd))
                .filter(|entry| {
                    entry.is_git_repo && entry.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL
                })
                .cloned()
        };
        let cached_root = if let Some(entry) = cached_git_entry {
            let cwd_check = cwd.clone();
            tokio::task::spawn_blocking(move || verify_cached_workspace_root(&cwd_check, &entry))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        let root = if let Some(root) = cached_root {
            root
        } else {
            let result = git(
                &cwd,
                &["rev-parse", "--show-toplevel"],
                32 * 1024,
                &authorization,
            )
            .await?;
            if is_dubious_ownership_error(&result) {
                return Err(ApiError::new(
                    403,
                    "Git 因目录所有权校验拒绝读取该仓库，请在 Git 全局配置中添加 safe.directory 后重试",
                ));
            }
            if !result.success || result.truncated {
                return Err(ApiError::new(422, "当前会话的工作目录不在 Git 仓库中"));
            }
            let root = String::from_utf8(result.bytes)
                .map_err(|_| ApiError::new(422, "Git 仓库路径编码无法识别"))?;
            let root = root.strip_suffix('\n').unwrap_or(&root);
            let root = root.strip_suffix('\r').unwrap_or(root);
            let root = PathBuf::from(root);
            let cwd_for_entry = cwd.clone();
            let (root, marker) = tokio::task::spawn_blocking(move || {
                let canonical = std::fs::canonicalize(root)?;
                let marker = git_marker_fingerprint(&canonical);
                Ok::<_, std::io::Error>((canonical, marker))
            })
            .await
            .map_err(|_| ApiError::new(503, "无法读取 Git 仓库目录"))?
            .map_err(|_| ApiError::new(404, "Git 仓库目录已失效"))?;
            if marker.is_some() {
                let entry = WorkspaceRootCacheEntry {
                    root: root.clone(),
                    canonical_cwd: cwd_for_entry.clone(),
                    is_git_repo: true,
                    git_marker: marker,
                    loaded_at: Instant::now(),
                };
                let cache =
                    WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
                let mut guard = cache
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.retain(|_, existing| existing.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL);
                if guard.len() >= WORKSPACE_ROOT_CACHE_MAX_ENTRIES
                    && !guard.contains_key(&cwd_for_entry)
                    && let Some(oldest_key) = guard
                        .iter()
                        .min_by_key(|(_, value)| value.loaded_at)
                        .map(|(key, _)| key.clone())
                {
                    guard.remove(&oldest_key);
                }
                guard.insert(cwd_for_entry, entry);
            }
            root
        };
        let head = git(
            &root,
            &["rev-parse", "--verify", "--quiet", "HEAD"],
            256,
            &authorization,
        )
        .await?;
        if is_dubious_ownership_error(&head) {
            return Err(ApiError::new(
                403,
                "Git 因目录所有权校验拒绝读取该仓库，请在 Git 全局配置中添加 safe.directory 后重试",
            ));
        }
        let head = if head.success {
            let oid = String::from_utf8_lossy(&head.bytes).trim().to_owned();
            if !valid_oid(&oid) {
                return Err(ApiError::new(503, "Git HEAD 无效"));
            }
            Some(oid)
        } else {
            None
        };
        Ok(Self {
            root,
            head,
            authorization,
        })
    }

    pub(super) async fn snapshot(&self) -> Result<Snapshot, ApiError> {
        let output = git(
            &self.root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=all",
                "--renames",
            ],
            MAX_STATUS_BYTES,
            &self.authorization,
        )
        .await?;
        if !output.success && !output.truncated {
            return Err(ApiError::new(503, "无法读取 Git 变更，请确认仓库仍可访问"));
        }
        let mut snapshot = parse_status(&output.bytes, output.truncated)?;
        // 分区批量核对内容，不为每个文件启动 Git，也不生成文本或二进制补丁。
        for section in ["staged", "unstaged"] {
            if !snapshot
                .files
                .iter()
                .any(|entry| entry.section == section && entry.status == "M")
            {
                continue;
            }
            let mut args = vec![
                "diff",
                "-z",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--ignore-submodules=all",
                "--no-renames",
                "--diff-filter=M",
            ];
            if section == "staged" {
                args.extend(["--raw", "--no-abbrev"]);
                args.push("--cached");
                if let Some(head) = self.head.as_deref() {
                    args.push(head);
                }
            } else {
                args.push("--name-only");
            }
            args.push("--");
            // 只在本次工作区查询中忽略执行权限；不修改仓库配置，也不影响已暂存内容。
            let config = if section == "unstaged" {
                &["core.filemode=false"][..]
            } else {
                &[][..]
            };
            let output = git_configured(
                &self.root,
                &args,
                MAX_STATUS_BYTES,
                Some(&self.authorization),
                config,
            )
            .await?;
            if !output.success && !output.truncated {
                return Err(ApiError::new(503, "无法核对 Git 文件内容变化"));
            }
            snapshot.truncated |= output.truncated;
            if section == "staged" {
                let contentless = contentless_index_paths(&output.bytes);
                snapshot.files.retain(|entry| {
                    entry.section != section
                        || entry.status != "M"
                        || !contentless.contains(&entry.path)
                });
            } else if !output.truncated {
                // 只有完整结果才能用“未出现”判定内容未变，截断时保留未知条目。
                let changed: HashSet<_> = output
                    .bytes
                    .split(|byte| *byte == 0)
                    .filter_map(|path| std::str::from_utf8(path).ok())
                    .collect();
                snapshot.files.retain(|entry| {
                    entry.section != section
                        || entry.status != "M"
                        || changed.contains(entry.path.as_str())
                });
            }
        }
        Ok(snapshot)
    }

    pub(super) async fn listing(&self) -> Result<Value, ApiError> {
        let snapshot = self.snapshot().await?;
        let git = branch_metadata(&self.root, &self.authorization).await;
        Ok(json!({
            "ok": true,
            "root": self.root.to_string_lossy(),
            "git": git,
            "files": snapshot.files,
            "truncated": snapshot.truncated,
            "message": snapshot.truncated.then_some("部分文件因列表大小、路径安全或文件名编码限制未显示；请在电脑端查看完整列表。"),
        }))
    }

    pub(super) async fn index_blob(&self, path: &str, conflict: bool) -> Result<Option<Blob>, ApiError> {
        let output = git(
            &self.root,
            &["ls-files", "--stage", "-z", "--", path],
            32 * 1024,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        let mut candidates = Vec::new();
        for record in output
            .bytes
            .split(|byte| *byte == 0)
            .filter(|part| !part.is_empty())
        {
            let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
                return Err(ApiError::new(503, "Git index 返回了无效条目"));
            };
            if record[tab + 1..] != *path.as_bytes() {
                continue;
            }
            let header = std::str::from_utf8(&record[..tab])
                .map_err(|_| ApiError::new(503, "Git index 返回了无效条目"))?;
            let parts: Vec<_> = header.split(' ').collect();
            if parts.len() == 3 && valid_oid(parts[1]) {
                candidates.push((
                    parts[2].to_owned(),
                    parts[0].to_owned(),
                    parts[1].to_owned(),
                ));
            }
        }
        let candidate = candidates
            .iter()
            .find(|(stage, _, _)| stage == "0")
            .or_else(|| {
                conflict
                    .then(|| candidates.iter().find(|(stage, _, _)| stage == "2"))
                    .flatten()
            });
        if let Some((_, mode, oid)) = candidate {
            Ok(Some(self.blob_metadata(mode.clone(), oid.clone()).await?))
        } else {
            Ok(None)
        }
    }

    pub(super) async fn head_blob(&self, path: &str) -> Result<Option<Blob>, ApiError> {
        let Some(head) = self.head.as_deref() else {
            return Ok(None);
        };
        let output = git(
            &self.root,
            &["ls-tree", "-z", head, "--", path],
            32 * 1024,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        for record in output
            .bytes
            .split(|byte| *byte == 0)
            .filter(|part| !part.is_empty())
        {
            let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
                return Err(ApiError::new(503, "Git tree 返回了无效条目"));
            };
            if record[tab + 1..] != *path.as_bytes() {
                continue;
            }
            let header = std::str::from_utf8(&record[..tab])
                .map_err(|_| ApiError::new(503, "Git tree 返回了无效条目"))?;
            let parts: Vec<_> = header.split(' ').collect();
            if parts.len() == 3 && valid_oid(parts[2]) {
                return Ok(Some(
                    self.blob_metadata(parts[0].to_owned(), parts[2].to_owned())
                        .await?,
                ));
            }
        }
        Ok(None)
    }

    pub(super) async fn blob_metadata(&self, mode: String, oid: String) -> Result<Blob, ApiError> {
        // Gitlinks refer to commits, not file blobs. Never traverse a submodule.
        if mode == "160000" {
            return Ok(Blob { mode, oid, size: 0 });
        }
        let output = git(
            &self.root,
            &["cat-file", "-s", &oid],
            128,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        let size = std::str::from_utf8(&output.bytes)
            .ok()
            .and_then(|value| value.trim().parse().ok())
            .ok_or_else(|| ApiError::new(503, "无法读取 Git 文件大小"))?;
        Ok(Blob { mode, oid, size })
    }

    pub(super) async fn read_blob(&self, blob: Option<&Blob>) -> Result<Side, ApiError> {
        let Some(blob) = blob else {
            return Ok(Side::absent());
        };
        // 用户要求放开符号链接预览限制：允许读取 Git 120000 符号链接对象，仅保留 160000 子模块等非文件对象为 unsupported。
        if !matches!(blob.mode.as_str(), "100644" | "100755" | "120000") {
            return Ok(Side {
                size: blob.size,
                kind: SideKind::Unsupported,
                stamp: None,
            });
        }
        let is_symlink = blob.mode == "120000";
        let truncated = blob.size > MAX_IMAGE_BYTES as u64;
        if truncated {
            return Ok(if is_symlink {
                Side::symlink_target(blob.size, Vec::new(), true)
            } else {
                Side::regular(blob.size, Vec::new(), true, None)
            });
        }
        let output = git(
            &self.root,
            &["cat-file", "blob", &blob.oid],
            MAX_IMAGE_BYTES,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        if output.bytes.len() as u64 != blob.size {
            return Err(ApiError::new(
                409,
                "Git 文件在读取期间发生变化，请刷新后重试",
            ));
        }
        Ok(if is_symlink {
            Side::symlink_target(blob.size, output.bytes, false)
        } else {
            Side::regular(blob.size, output.bytes, false, None)
        })
    }

    pub(super) async fn read_worktree(
        &self,
        path: &str,
        tracked_file: bool,
        git_symlink: bool,
    ) -> Result<Side, ApiError> {
        self.authorization
            .check()
            .await
            .map_err(crate::authorization_error)?;
        let root = self.root.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            if git_symlink {
                read_symlink_or_local(&root, &path)
            } else if tracked_file {
                read_tracked_local(&root, &path)
            } else {
                read_local(&root, &path)
            }
        })
        .await
        .map_err(|_| ApiError::new(503, "无法读取工作目录文件"))?
    }

    pub(super) async fn load_change_sides(&self, entry: &ChangeEntry) -> Result<ChangeSides, ApiError> {
        let old_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        let conflict = entry.status == "U";
        let (before_blob, after_blob) = match entry.section.as_str() {
            "staged" => {
                tokio::try_join!(self.head_blob(old_path), self.index_blob(&entry.path, false))?
            }
            "unstaged" => (self.index_blob(old_path, conflict).await?, None),
            _ => (None, None),
        };
        // 用户要求放开符号链接与目录联接预览：普通文件变更按真实目标读取，已跟踪 120000 符号链接变更优先按链接目标文本与 Git 差异对齐。
        let tracked_file = entry.section == "unstaged"
            && old_path == entry.path
            && before_blob
                .as_ref()
                .is_some_and(|blob| matches!(blob.mode.as_str(), "100644" | "100755"));
        let git_symlink = entry.section == "unstaged"
            && before_blob
                .as_ref()
                .is_some_and(|blob| blob.mode == "120000");
        let (before, after) = if entry.section == "staged" {
            tokio::try_join!(
                self.read_blob(before_blob.as_ref()),
                self.read_blob(after_blob.as_ref())
            )?
        } else {
            tokio::try_join!(
                self.read_blob(before_blob.as_ref()),
                self.read_worktree(&entry.path, tracked_file, git_symlink)
            )?
        };
        Ok(ChangeSides {
            before_blob,
            after_blob,
            tracked_file,
            before,
            after,
        })
    }

    pub(super) async fn snapshot_entry_for_preview(
        &self,
        path: &str,
        section: &str,
    ) -> Result<Option<ChangeEntry>, ApiError> {
        // 针对右键单个变更文件改用单路径 git status 窄查，避免大仓库下触发全仓 status 与全仓 rename/diff 扫描。
        let output = git(
            &self.root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=all",
                "--no-renames",
                "--",
                path,
            ],
            MAX_STATUS_BYTES,
            &self.authorization,
        )
        .await?;
        if !output.success && !output.truncated {
            return Err(ApiError::new(503, "无法读取 Git 变更，请确认仓库仍可访问"));
        }
        let snapshot = parse_status(&output.bytes, output.truncated)?;
        let Some(entry) = snapshot
            .files
            .into_iter()
            .find(|entry| entry.path == path && entry.section == section)
        else {
            return Ok(None);
        };
        // staged 新增（A）在 --no-renames 下可能是重命名目标；为保持旧侧预览判定与全量 snapshot 100% 一致，仅此情况回退全量查 old_path。
        if section == "staged" && entry.status == "A" {
            let full = self.snapshot().await?;
            return Ok(full
                .files
                .into_iter()
                .find(|item| item.path == path && item.section == section));
        }
        if entry.status == "M" && matches!(section, "staged" | "unstaged") {
            let mut args = vec![
                "diff",
                "-z",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--ignore-submodules=all",
                "--no-renames",
                "--diff-filter=M",
            ];
            if section == "staged" {
                args.extend(["--raw", "--no-abbrev", "--cached"]);
                if let Some(head) = self.head.as_deref() {
                    args.push(head);
                }
            } else {
                args.push("--name-only");
            }
            args.push("--");
            args.push(path);
            let config = if section == "unstaged" {
                &["core.filemode=false"][..]
            } else {
                &[][..]
            };
            let diff_output = git_configured(
                &self.root,
                &args,
                MAX_STATUS_BYTES,
                Some(&self.authorization),
                config,
            )
            .await?;
            if !diff_output.success && !diff_output.truncated {
                return Err(ApiError::new(503, "无法核对 Git 文件内容变化"));
            }
            if section == "staged" {
                let contentless = contentless_index_paths(&diff_output.bytes);
                if contentless.contains(&entry.path) {
                    return Ok(None);
                }
            } else if !diff_output.truncated {
                let changed = diff_output
                    .bytes
                    .split(|byte| *byte == 0)
                    .filter_map(|item| std::str::from_utf8(item).ok())
                    .any(|item| item == entry.path);
                if !changed {
                    return Ok(None);
                }
            }
        }
        Ok(Some(entry))
    }

    pub(super) async fn change_can_preview(&self, path: &str, section: &str) -> Result<bool, ApiError> {
        let Some(entry) = self.snapshot_entry_for_preview(path, section).await? else {
            return Ok(false);
        };
        let old_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        let sides = self.load_change_sides(&entry).await?;
        Ok(classify_change_sides(&sides.before, &sides.after, old_path, &entry.path).can_preview())
    }

    pub(super) async fn detail(&self, entry: &ChangeEntry) -> Result<Value, ApiError> {
        let old_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        let conflict = entry.status == "U";
        let ChangeSides {
            before_blob,
            after_blob,
            tracked_file,
            before,
            after,
        } = self.load_change_sides(entry).await?;
        let mut truncated = before.is_truncated() || after.is_truncated();
        let mut message: Option<&str> = None;
        let mut diff = String::new();
        let kind = match classify_change_sides(&before, &after, old_path, &entry.path) {
            ChangeDiffClass::Unsupported(msg) => {
                message = Some(msg);
                "unsupported"
            }
            ChangeDiffClass::ImagePreview => "image",
            ChangeDiffClass::ImageUnsupported(msg) => {
                message = Some(msg);
                "image"
            }
            ChangeDiffClass::Binary(msg) => {
                message = Some(msg);
                "binary"
            }
            ChangeDiffClass::TextTooLarge(msg) => {
                truncated = true;
                message = Some(msg);
                "text"
            }
            ChangeDiffClass::TextDiff => {
                let output = if entry.section == "untracked" || (conflict && before_blob.is_none())
                {
                    // A delete/modify conflict can have no ours (stage 2). The
                    // selected before side is absent, so the worktree is an addition.
                    added_diff(&entry.path, after.bytes())
                } else {
                    let mut args = vec![
                        "diff",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--no-color",
                        "--ignore-submodules=all",
                        "--find-renames=50%",
                        "--src-prefix=a/",
                        "--dst-prefix=b/",
                    ];
                    if entry.section == "staged" {
                        args.push("--cached");
                        if let Some(head) = self.head.as_deref() {
                            args.push(head);
                        }
                    } else if conflict {
                        // Match index_blob's stage-2 selection with a regular
                        // two-sided patch. --cc produces @@@ hunks which cannot be
                        // rendered as the standard @@ line-numbered diff contract.
                        args.push("--ours");
                    }
                    args.extend(["--", &entry.path]);
                    if old_path != entry.path {
                        args.push(old_path);
                    }
                    let output = git(&self.root, &args, MAX_DIFF_BYTES, &self.authorization).await?;
                    if !output.success && !output.truncated {
                        return Err(ApiError::new(
                            409,
                            "文件状态已变化或无法生成差异，请刷新后重试",
                        ));
                    }
                    output
                };
                diff = String::from_utf8_lossy(&output.bytes).into_owned();
                truncated |= output.truncated;
                if truncated {
                    message = Some("差异超过 4 MiB，已截断；请在电脑端查看完整差异。");
                }
                "text"
            }
        };
        // Reject stale selections and changing source identities rather than returning a
        // preview from a different section or a mixture of two index versions.
        let current = self.snapshot().await?;
        if !current.files.iter().any(|current| current == entry)
            || (entry.section == "staged"
                && self.index_blob(&entry.path, false).await? != after_blob)
            || (entry.section == "unstaged"
                && self.index_blob(old_path, conflict).await? != before_blob)
        {
            return Err(ApiError::new(
                409,
                "文件变更状态在读取期间更新，请刷新后重试",
            ));
        }
        if let Some(stamp) = &after.stamp {
            self.authorization
                .check()
                .await
                .map_err(crate::authorization_error)?;
            let root = self.root.clone();
            let path = entry.path.clone();
            let current = tokio::task::spawn_blocking(move || {
                if tracked_file {
                    tracked_local_stamp(&root, &path)
                } else {
                    local_stamp(&root, &path)
                }
            })
            .await
            .map_err(|_| ApiError::new(503, "无法校验文件状态"))??;
            if current.as_ref() != Some(stamp) {
                return Err(ApiError::new(409, "文件内容在读取期间更新，请刷新后重试"));
            }
        }
        Ok(json!({
            "ok": true,
            "root": self.root.to_string_lossy(),
            "path": entry.path,
            "oldPath": entry.old_path,
            "section": entry.section,
            "kind": kind,
            "diff": diff,
            "before": before.public(kind == "image", old_path),
            "after": after.public(kind == "image", &entry.path),
            "truncated": truncated,
            "message": message,
        }))
    }
}

pub(super) fn contentless_index_paths(bytes: &[u8]) -> HashSet<String> {
    // --raw --no-abbrev -z：元数据与原始路径各用 NUL 结束，内容相同的 blob ID 完全一致。
    let mut records = bytes.split_inclusive(|byte| *byte == 0);
    let mut paths = HashSet::new();
    while let Some(header) = records.next().and_then(|record| record.strip_suffix(&[0])) {
        let Some(path) = records.next().and_then(|record| record.strip_suffix(&[0])) else {
            break;
        };
        let Some(header) = header.strip_prefix(b":") else {
            continue;
        };
        let fields: Vec<_> = header.split(|byte| *byte == b' ').collect();
        if fields.len() != 5 || fields[4] != b"M" || fields[2] != fields[3] {
            continue;
        }
        if !std::str::from_utf8(fields[2]).is_ok_and(valid_oid)
            || fields[2].iter().all(|byte| *byte == b'0')
        {
            continue;
        }
        if let Ok(path) = std::str::from_utf8(path)
            && !path.is_empty()
        {
            paths.insert(path.to_owned());
        }
    }
    paths
}

pub(super) fn parse_status(bytes: &[u8], input_truncated: bool) -> Result<Snapshot, ApiError> {
    // A capped command may stop inside a filename. Never turn that tail into a
    // selectable path, including the old-path half of a rename.
    let bytes = if input_truncated {
        &bytes[..bytes
            .iter()
            .rposition(|byte| *byte == 0)
            .map_or(0, |index| index + 1)]
    } else {
        bytes
    };
    let mut records = bytes.split(|byte| *byte == 0);
    let mut files = Vec::new();
    let mut truncated = input_truncated;
    while let Some(record) = records.next() {
        if record.is_empty() {
            continue;
        }
        if record.len() < 4 || record[2] != b' ' {
            return Err(ApiError::new(503, "Git 状态返回了无效条目"));
        }
        let x = record[0];
        let y = record[1];
        let renamed = matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C');
        let old_path = if renamed {
            let Some(old) = records.next() else {
                if input_truncated {
                    break;
                }
                return Err(ApiError::new(503, "Git 重命名条目不完整"));
            };
            Some(std::str::from_utf8(old))
        } else {
            None
        };
        let Ok(path) = std::str::from_utf8(&record[3..]) else {
            truncated = true;
            continue;
        };
        let old_path = match old_path {
            Some(Ok(path)) => Some(path),
            Some(Err(_)) => {
                truncated = true;
                continue;
            }
            None => None,
        };
        // Git 把未跟踪的独立子仓库表示为目录占位；由多仓库发现单独读取，不当作文件预览。
        if x == b'?'
            && y == b'?'
            && path.ends_with('/')
            && safe_relative_path(&path[..path.len() - 1])
        {
            continue;
        }
        if !safe_relative_path(path) || old_path.is_some_and(|path| !safe_relative_path(path)) {
            truncated = true;
            continue;
        }
        let mut push = |section: &str, status: u8, old_path: Option<&str>| {
            if files.len() < MAX_FILES {
                files.push(ChangeEntry {
                    path: path.to_owned(),
                    old_path: old_path.map(str::to_owned),
                    status: char::from(status).to_string(),
                    section: section.to_owned(),
                });
            } else {
                truncated = true;
            }
        };
        if x == b'?' && y == b'?' {
            push("untracked", b'A', None);
        } else if x == b'U' || y == b'U' || matches!([x, y], [b'A', b'A'] | [b'D', b'D']) {
            push("unstaged", b'U', None);
        } else {
            if x != b' ' && x != b'!' {
                push(
                    "staged",
                    x,
                    matches!(x, b'R' | b'C').then_some(old_path).flatten(),
                );
            }
            if y != b' ' && y != b'!' {
                push(
                    "unstaged",
                    y,
                    matches!(y, b'R' | b'C').then_some(old_path).flatten(),
                );
            }
        }
    }
    Ok(Snapshot { files, truncated })
}

pub(crate) fn safe_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 16 * 1024
        && !path.contains(['\\', ':', '\0'])
        && path.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.eq_ignore_ascii_case(".git")
                && !part.ends_with([' ', '.'])
        })
}

pub(super) fn valid_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(super) fn require_complete(output: &GitOutput) -> Result<(), ApiError> {
    if !output.success || output.truncated {
        return Err(ApiError::new(503, "Git 文件读取失败或返回结果超过上限"));
    }
    Ok(())
}

pub(super) async fn git(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    authorization: &HarnessAuthorization,
) -> Result<GitOutput, ApiError> {
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    git_configured(cwd, args, limit, Some(authorization), &[]).await
}

#[cfg(test)]
pub(super) async fn git_unchecked(cwd: &Path, args: &[&str], limit: usize) -> Result<GitOutput, ApiError> {
    git_configured(cwd, args, limit, None, &[]).await
}

pub(super) async fn git_configured(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    authorization: Option<&HarnessAuthorization>,
    extra_config: &[&str],
) -> Result<GitOutput, ApiError> {
    // 用户确认按白名单透传全局/系统 safe.directory：继续屏蔽全局 hooks/filters/外部命令，
    // 同时让本机已信任的异 SID / 迁移盘项目能正常识别分支与变更。
    let safe_directories = git_safe_directory_config().await?;
    let reads_worktree = matches!(args.first(), Some(&"status") | Some(&"diff"));
    let mut config = safe_directories.clone();
    if reads_worktree {
        config.extend(git_safe_read_config(cwd).await?);
    }
    config.extend(extra_config.iter().map(|value| (*value).to_owned()));
    // status/diff can invoke arbitrary clean/process filters while hashing a
    // worktree file. Clear every configured driver, not just the common LFS one.
    if reads_worktree {
        // 枚举仓库本地 filter.* 时必须携带同一份 safe_directories，否则 dubious ownership 仓库
        // 在此步会被 Git 跳过 .git/config 而漏清本地过滤器，进而在随后的主命令中执行。
        let filters = git_process(
            cwd,
            &[
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(clean|smudge|process|required)$",
            ],
            64 * 1024,
            &safe_directories,
        )
        .await?;
        if filters.truncated {
            return Err(ApiError::new(503, "Git 过滤器配置过多，无法安全读取变更"));
        }
        for key in filters
            .bytes
            .split(|byte| *byte == 0)
            .filter(|key| !key.is_empty())
        {
            let key = std::str::from_utf8(key)
                .map_err(|_| ApiError::new(503, "Git 过滤器配置编码无效"))?;
            config.push(format!(
                "{key}={}",
                if key.ends_with(".required") {
                    "false"
                } else {
                    ""
                }
            ));
        }
    }
    if let Some(authorization) = authorization {
        authorization
            .check()
            .await
            .map_err(crate::authorization_error)?;
    }
    git_process(cwd, args, limit, &config).await
}

pub(super) fn is_dubious_ownership_error(output: &GitOutput) -> bool {
    !output.success
        && output.exit_code == Some(128)
        && String::from_utf8_lossy(&output.stderr)
            .to_ascii_lowercase()
            .contains("dubious ownership")
}

pub(super) fn safe_directory_cache_key() -> SafeDirectoryCacheKey {
    let home = std::env::var_os("HOME");
    let userprofile = std::env::var_os("USERPROFILE");
    let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME");
    let mut candidate_files = Vec::with_capacity(4);
    if let Some(dir) = home.as_ref() {
        let base = PathBuf::from(dir);
        candidate_files.push(base.join(".gitconfig"));
        if xdg_config_home.is_none() {
            candidate_files.push(base.join(".config").join("git").join("config"));
        }
    }
    if let Some(dir) = userprofile.as_ref()
        && home.as_ref() != Some(dir)
    {
        let base = PathBuf::from(dir);
        candidate_files.push(base.join(".gitconfig"));
        if xdg_config_home.is_none() && home.is_none() {
            candidate_files.push(base.join(".config").join("git").join("config"));
        }
    }
    if let Some(dir) = xdg_config_home.as_ref() {
        candidate_files.push(PathBuf::from(dir).join("git").join("config"));
    }
    let global_stamps = candidate_files
        .into_iter()
        .map(|path| {
            std::fs::metadata(path)
                .ok()
                .map(|meta| (meta.len(), meta.modified().ok()))
        })
        .collect();
    SafeDirectoryCacheKey {
        home,
        userprofile,
        xdg_config_home,
        global_stamps,
    }
}

pub(super) fn parse_safe_directory_config(
    system_bytes: &[u8],
    global_bytes: &[u8],
) -> Result<Vec<String>, ApiError> {
    let mut entries = Vec::new();
    // 严格按先系统后全局的 Git 优先级求值；空值条目清空此前全部 safe.directory 记录。
    for bytes in [system_bytes, global_bytes] {
        if bytes.is_empty() {
            continue;
        }
        let trimmed = bytes.strip_suffix(b"\0").unwrap_or(bytes);
        for record in trimmed.split(|byte| *byte == 0) {
            let value = std::str::from_utf8(record)
                .map_err(|_| ApiError::new(503, "Git safe.directory 设置编码无效"))?;
            if value.is_empty() {
                entries.clear();
                continue;
            }
            if value.chars().any(char::is_control) {
                return Err(ApiError::new(503, "Git safe.directory 设置包含无效字符"));
            }
            entries.push(format!("safe.directory={value}"));
        }
    }
    if entries.len() > MAX_SAFE_DIRECTORIES {
        return Err(ApiError::new(503, "Git safe.directory 条目过多"));
    }
    Ok(entries)
}

pub(super) async fn git_safe_directory_config() -> Result<Vec<String>, ApiError> {
    let cache = SAFE_DIRECTORY_CACHE.get_or_init(|| tokio::sync::Mutex::new(None));
    let key = safe_directory_cache_key();
    let mut guard = cache.lock().await;
    if let Some(entry) = guard.as_ref()
        && entry.key == key
        && entry.loaded_at.elapsed() < SAFE_DIRECTORY_CACHE_TTL
    {
        return Ok(entry.entries.clone());
    }
    // 仅在系统临时目录中按 --system / --global 读取 safe.directory，绝不接触目标仓库的 .git/config。
    let probe_dir = std::env::temp_dir();
    let probe_dir = if probe_dir.is_dir() {
        probe_dir
    } else {
        PathBuf::from(".")
    };
    let system = git_process_with_config_sources(
        &probe_dir,
        &[
            "config",
            "--null",
            "--includes",
            "--system",
            "--get-all",
            "safe.directory",
        ],
        MAX_SAFE_DIRECTORY_BYTES,
        &[],
        true,
    )
    .await?;
    if system.truncated {
        return Err(ApiError::new(503, "Git 系统 safe.directory 配置超过读取上限"));
    }
    let global = git_process_with_config_sources(
        &probe_dir,
        &[
            "config",
            "--null",
            "--includes",
            "--global",
            "--get-all",
            "safe.directory",
        ],
        MAX_SAFE_DIRECTORY_BYTES,
        &[],
        true,
    )
    .await?;
    if global.truncated {
        return Err(ApiError::new(503, "Git 全局 safe.directory 配置超过读取上限"));
    }
    let system_bytes = if system.success {
        system.bytes.as_slice()
    } else {
        &[]
    };
    let global_bytes = if global.success {
        global.bytes.as_slice()
    } else {
        &[]
    };
    let entries = parse_safe_directory_config(system_bytes, global_bytes)?;
    *guard = Some(SafeDirectoryCache {
        key,
        loaded_at: Instant::now(),
        entries: entries.clone(),
    });
    Ok(entries)
}

pub(super) async fn git_safe_read_config(cwd: &Path) -> Result<Vec<String>, ApiError> {
    // 用户要求远程变更准确且高效：恢复换行、属性和忽略规则，
    // 避免全局 binary 属性丢失后对字体等大文件重复进行文本转换检查；
    // 仍隔离钩子、过滤器和外部命令，不能整体重新启用全局配置。
    // 按 Git 自身的 include / worktree 优先级读取，后出现的同名配置覆盖前值。
    let output = git_process_with_config_sources(
        cwd,
        &[
            "config",
            "--null",
            "--includes",
            "--type=bool-or-str",
            "--get-regexp",
            r"^core\.(autocrlf|eol)$",
        ],
        16 * 1024,
        &[],
        true,
    )
    .await?;
    if output.truncated || !matches!(output.exit_code, Some(0 | 1)) {
        return Err(ApiError::new(503, "无法读取 Git 换行设置"));
    }
    let mut config = parse_git_text_config(&output.bytes)?;
    // 属性和忽略路径合并读取，不增加每次 status/diff 的 Git 调用数。
    // 由 Git 展开 ~/ 并按 include、仓库及工作树顺序返回；未配置时保留 XDG 默认路径。
    let paths = git_process_with_config_sources(
        cwd,
        &[
            "config",
            "--null",
            "--includes",
            "--type=path",
            "--get-regexp",
            r"^core\.(excludesfile|attributesfile)$",
        ],
        32 * 1024,
        &[],
        true,
    )
    .await?;
    if paths.truncated || !matches!(paths.exit_code, Some(0 | 1)) {
        return Err(ApiError::new(503, "无法读取 Git 属性或忽略文件设置"));
    }
    config.extend(parse_git_path_config(&paths.bytes)?);
    Ok(config)
}

pub(super) fn parse_git_path_config(bytes: &[u8]) -> Result<Vec<String>, ApiError> {
    let mut excludes = None;
    let mut attributes = None;
    for record in bytes
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty())
    {
        let record = std::str::from_utf8(record)
            .map_err(|_| ApiError::new(503, "Git 属性或忽略文件路径编码无效"))?;
        let (key, path) = record
            .split_once('\n')
            .ok_or_else(|| ApiError::new(503, "Git 属性或忽略文件路径格式无效"))?;
        // 后出现的同名设置优先，显式空值也必须保留；仅放行这两个数据文件路径。
        match key {
            "core.excludesfile" => excludes = Some(format!("{key}={path}")),
            "core.attributesfile" => attributes = Some(format!("{key}={path}")),
            _ => return Err(ApiError::new(503, "Git 属性或忽略文件设置无效")),
        }
    }
    Ok([excludes, attributes].into_iter().flatten().collect())
}

pub(super) fn parse_git_text_config(bytes: &[u8]) -> Result<Vec<String>, ApiError> {
    let mut autocrlf = None;
    let mut eol = None;
    for record in bytes
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty())
    {
        let record =
            std::str::from_utf8(record).map_err(|_| ApiError::new(503, "Git 换行设置编码无效"))?;
        let (key, value) = record
            .split_once('\n')
            .ok_or_else(|| ApiError::new(503, "Git 换行设置格式无效"))?;
        let value = value.to_ascii_lowercase();
        match key {
            "core.autocrlf" if matches!(value.as_str(), "true" | "false" | "input") => {
                autocrlf = Some(value);
            }
            "core.eol" if matches!(value.as_str(), "lf" | "crlf" | "native") => {
                eol = Some(value);
            }
            _ => return Err(ApiError::new(503, "Git 换行设置包含无效值")),
        }
    }
    Ok([
        autocrlf.map(|value| format!("core.autocrlf={value}")),
        eol.map(|value| format!("core.eol={value}")),
    ]
    .into_iter()
    .flatten()
    .collect())
}

pub(super) async fn git_process(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    config: &[String],
) -> Result<GitOutput, ApiError> {
    git_process_with_config_sources(cwd, args, limit, config, false).await
}

pub(super) async fn git_process_with_config_sources(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    config: &[String],
    read_config_sources: bool,
) -> Result<GitOutput, ApiError> {
    let mut command = crate::process::hidden_tokio_command("git");
    command
        .arg("--no-pager")
        .arg("--literal-pathspecs")
        .args(["-c", "core.fsmonitor=false"])
        .args([
            "-c",
            if cfg!(windows) {
                "core.hooksPath=NUL"
            } else {
                "core.hooksPath=/dev/null"
            },
        ])
        .args(["-c", "diff.external="])
        .args(["-c", "core.quotePath=false"])
        .args(["-c", "status.submoduleSummary=false"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for setting in config {
        command.args(["-c", setting]);
    }
    command.args(args);
    // Ignore inherited Git redirection, configuration injection and helper settings.
    for (key, _) in std::env::vars_os().filter(|(key, _)| {
        key.to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
    }) {
        command.env_remove(key);
    }
    command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    if !read_config_sources {
        command.env("GIT_CONFIG_NOSYSTEM", "1").env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        );
    }
    let mut child = command
        .spawn()
        .map_err(|_| ApiError::new(503, "无法启动 Git，请在电脑端安装 Git 并确认 PATH 可用"))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let read = async {
        let (output, error, status) = tokio::join!(
            bounded_read(stdout, limit),
            bounded_read(stderr, MAX_STDERR_BYTES),
            child.wait(),
        );
        let (bytes, truncated) = output.map_err(|_| ApiError::new(503, "无法读取 Git 命令结果"))?;
        let (stderr, stderr_truncated) =
            error.map_err(|_| ApiError::new(503, "无法读取 Git 错误结果"))?;
        let status = status.map_err(|_| ApiError::new(503, "无法等待 Git 命令完成"))?;
        if stderr_truncated && !truncated {
            return Err(ApiError::new(
                503,
                "Git 错误输出超过上限，请在电脑端检查仓库",
            ));
        }
        Ok(GitOutput {
            bytes,
            stderr,
            success: status.success(),
            exit_code: status.code(),
            truncated,
        })
    };
    match tokio::time::timeout(GIT_TIMEOUT, read).await {
        Ok(result) => result,
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(ApiError::new(504, "Git 读取超时，请在电脑端检查仓库后重试"))
        }
    }
}

pub(super) async fn bounded_read(
    reader: impl AsyncRead + Unpin,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut bytes = Vec::with_capacity(limit.min(64 * 1024));
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    Ok((bytes, truncated))
}
