//! 变更页共享只读快照：文件通知使缓存失效，遗漏通知由可见页面定时核对。
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::Mutex;

use super::*;

// 用户要求隐藏页不持续扫描。45 秒租约与 15 秒清理间隔，使闲置监听在 60 秒内释放；
// 每个服务最多 8 个工作目录，每目录最多 8 MiB 只读响应，避免随标签数增长。
const LEASE_MS: u64 = 45_000;
const CACHE_BYTES: usize = 8 * 1024 * 1024;
const CHECK_MS: u64 = 15_000;
const FALLBACK_MS: u64 = 5_000;

#[derive(Default)]
pub(crate) struct Registry {
    inner: Arc<RegistryInner>,
}

// 文件和变更共用工作目录监听，文件正文不进入 Git 缓存；读取期间再次变化时由可见页补读。
pub(super) struct FileWatch(Option<(Arc<Entry>, u64)>);

impl FileWatch {
    pub(super) async fn start(
        state: &WebState,
        payload: &Value,
        root: &Path,
        outside_workspace: bool,
    ) -> Result<Self, ApiError> {
        if !live_options(payload)?.0 || outside_workspace {
            return Ok(Self(None));
        }
        let entry = state
            .controller
            .workspace
            .changes()
            .retain(root.to_path_buf(), Arc::downgrade(&state.controller))
            .await;
        let generation = entry.generation.load(Ordering::Acquire);
        Ok(Self(Some((entry, generation))))
    }

    pub(super) fn attach(self, mut value: Value) -> Value {
        if let Some((entry, generation)) = self.0 {
            entry.attach(&mut value, generation);
        }
        value
    }
}

#[derive(Default)]
struct RegistryInner {
    entries: Mutex<HashMap<PathBuf, Arc<Entry>>>,
    sweeping: AtomicBool,
}

struct Cached {
    value: Value,
    generation: u64,
    at: Instant,
    bytes: usize,
    max_age_ms: u64,
}

struct Entry {
    id: String,
    root: PathBuf,
    last_used: AtomicU64,
    generation: AtomicU64,
    pending_event: AtomicBool,
    runtime: tokio::runtime::Handle,
    topology: AtomicU64,
    watch_ready: AtomicBool,
    watch_dirty: AtomicBool,
    watch_starting: AtomicBool,
    watcher: StdMutex<Option<RecommendedWatcher>>,
    cache: Mutex<HashMap<String, Cached>>,
    /// 按 `(root, key)` 细粒度单飞锁：让 `list:*` 慢速 Git 变更扫描与单文件 `diff:*` 查询互不阻塞，
    /// 同时仅在读写内存表瞬间持有 `cache` 短锁，避免 `hot_change_statuses` 撞锁回退。
    inflight: StdMutex<HashMap<String, Arc<Mutex<()>>>>,
    discovery: Mutex<Option<(u64, u64, WorkspaceRepositories)>>,
    /// OPT-046（1-c1）：WSL UNC 目录禁用 `RecommendedWatcher` 后，仅保留上次按需 `stat` 指纹用于变更感知。
    wsl_root_stamp: StdMutex<Option<(Option<SystemTime>, u64)>>,
    controller: std::sync::Weak<crate::HarnessController>,
}

fn now() -> u64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

impl Registry {
    /// 读取工作区监听器的目录拓扑版本与就绪标记（纯内存非阻塞），供统一 `WorkspaceIndexService` 判断快照新鲜度。
    pub(super) async fn current_topology(
        &self,
        root: &Path,
    ) -> Option<super::index_service::WorkspaceWatchTopology> {
        let entry = self.inner.entries.lock().await.get(root).cloned()?;
        Some(super::index_service::WorkspaceWatchTopology {
            topology_version: entry.topology.load(Ordering::Acquire),
            generation: entry.generation.load(Ordering::Acquire),
            watch_ready: entry.watch_ready.load(Ordering::Acquire),
        })
    }

    /// 尝试零阻塞复用变更页热缓存中的 Git 变更路径及状态映射；未命中或正持锁刷新时返回 `None`，
    /// 绝不阻塞 `@` 模糊检索等待慢速全量 Git 变更扫描。按桌面/远程作用域隔离缓存键，防止跨端命中或泄露敏感变更状态。
    pub(super) async fn hot_change_statuses(
        &self,
        root: &Path,
        desktop: bool,
    ) -> Option<HashMap<String, String>> {
        let entry = self.inner.entries.lock().await.get(root).cloned()?;
        let cache = entry.cache.try_lock().ok()?;
        let generation = entry.generation.load(Ordering::Acquire);
        let scope = if desktop { "desktop" } else { "remote" };
        let scoped_keys = [format!("{scope}:list:true"), format!("{scope}:list:false")];
        let cached = scoped_keys.iter().find_map(|key| {
            cache.get(key.as_str()).filter(|item| {
                item.generation == generation
                    && item.at.elapsed() < Duration::from_millis(item.max_age_ms)
            })
        })?;
        let files = cached.value.get("files")?.as_array()?;
        let mut statuses = HashMap::with_capacity(files.len());
        for file in files {
            let Some(path) = file.get("path").and_then(Value::as_str) else {
                continue;
            };
            let repo = file.get("repository").and_then(Value::as_str).unwrap_or("");
            let full_rel = if repo.is_empty() {
                path.to_owned()
            } else {
                format!("{repo}/{path}")
            };
            if !safe_relative_path(&full_rel) {
                continue;
            }
            let status = file
                .get("status")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("M")
                .to_owned();
            statuses.entry(full_rel).or_insert(status);
        }
        Some(statuses)
    }

    pub(super) async fn repositories(
        &self,
        root: PathBuf,
        policy: crate::wsl_gateway::WakePolicy,
    ) -> Result<WorkspaceRepositories, ApiError> {
        crate::wsl_gateway::guard_wsl_unc_path(&root, policy)
            .await
            .map_err(super::wsl_stopped_api_error)?;
        let entry = self.inner.entries.lock().await.get(&root).cloned();
        if let Some(entry) = entry {
            let mut discovery = entry.discovery.lock().await;
            let generation = entry.topology.load(Ordering::Acquire);
            if let Some((at, version, value)) = discovery.as_ref()
                && *version == generation
                && now().saturating_sub(*at) < CHECK_MS
            {
                return Ok(value.clone());
            }
            let value = tokio::task::spawn_blocking(move || WorkspaceRepositories::scan(root))
                .await
                .map_err(|_| ApiError::new(503, "无法发现项目内的 Git 仓库"))??;
            *discovery = Some((now(), generation, value.clone()));
            Ok(value)
        } else {
            tokio::task::spawn_blocking(move || WorkspaceRepositories::scan(root))
                .await
                .map_err(|_| ApiError::new(503, "无法发现项目内的 Git 仓库"))?
        }
    }

    async fn retain(
        &self,
        root: PathBuf,
        controller: std::sync::Weak<crate::HarnessController>,
    ) -> Arc<Entry> {
        if !self.inner.sweeping.swap(true, Ordering::Relaxed) {
            let weak = Arc::downgrade(&self.inner);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(15)).await;
                    let Some(inner) = weak.upgrade() else { return };
                    inner.entries.lock().await.retain(|_, entry| {
                        now().saturating_sub(entry.last_used.load(Ordering::Relaxed)) < LEASE_MS
                    });
                }
            });
        }
        let entry = {
            let mut entries = self.inner.entries.lock().await;
            if !entries.contains_key(&root) && entries.len() >= 8 {
                if let Some(oldest) = entries
                    .iter()
                    .min_by_key(|(_, e)| e.last_used.load(Ordering::Relaxed))
                    .map(|(root, _)| root.clone())
                {
                    entries.remove(&oldest);
                }
            }
            entries
                .entry(root.clone())
                .or_insert_with(|| {
                    Arc::new(Entry {
                        id: uuid::Uuid::new_v4().to_string(),
                        root,
                        last_used: AtomicU64::new(now()),
                        generation: AtomicU64::new(0),
                        pending_event: AtomicBool::new(false),
                        runtime: tokio::runtime::Handle::current(),
                        topology: AtomicU64::new(0),
                        watch_ready: AtomicBool::new(false),
                        watch_dirty: AtomicBool::new(true),
                        watch_starting: AtomicBool::new(false),
                        watcher: StdMutex::new(None),
                        cache: Mutex::new(HashMap::new()),
                        inflight: StdMutex::new(HashMap::new()),
                        discovery: Mutex::new(None),
                        wsl_root_stamp: StdMutex::new(None),
                        controller,
                    })
                })
                .clone()
        };
        entry.last_used.store(now(), Ordering::Relaxed);
        entry.start_watch();
        entry.refresh_wsl_stat_if_running().await;
        entry
    }

    pub(super) async fn read<F, Fut>(
        &self,
        root: PathBuf,
        key: String,
        fresh: bool,
        controller: std::sync::Weak<crate::HarnessController>,
        load: F,
    ) -> Result<Value, ApiError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Value, ApiError>>,
    {
        let entry = self.retain(root, controller).await;
        // 同目录同 key 细粒度单飞合并；不同 key（如 list 与单文件 diff）并行不互斥，且不跨 load().await 持有 cache 锁。
        let requested_at = Instant::now();
        let key_lock = {
            let mut inflight = entry
                .inflight
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if inflight.len() >= 64 {
                inflight.retain(|_, lock| Arc::strong_count(lock) > 1);
            }
            inflight
                .entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _key_guard = key_lock.lock().await;
        let generation = entry.generation.load(Ordering::Acquire);
        let interval = entry.interval();
        let reusable = {
            let cache = entry.cache.lock().await;
            cache
                .get(&key)
                .filter(|value| {
                    value.generation == generation
                        && value.at.elapsed() < Duration::from_millis(value.max_age_ms)
                        && (!fresh || value.at >= requested_at)
                })
                .map(|value| value.value.clone())
        };
        let mut value = if let Some(value) = reusable {
            value
        } else {
            // 主动核对失败后不能再次把上一份服务缓存作为新鲜成功回执；页面自行保留带说明的旧内容。
            entry.cache.lock().await.remove(&key);
            let value = load().await?;
            let bytes = serde_json::to_vec(&value).map_or(CACHE_BYTES + 1, |value| value.len());
            if bytes <= CACHE_BYTES {
                let mut cache = entry.cache.lock().await;
                while cache.values().map(|value| value.bytes).sum::<usize>() + bytes > CACHE_BYTES {
                    let Some(oldest) = cache
                        .iter()
                        .min_by_key(|(_, value)| value.at)
                        .map(|(key, _)| key.clone())
                    else {
                        break;
                    };
                    cache.remove(&oldest);
                }
                cache.insert(
                    key,
                    Cached {
                        value: value.clone(),
                        generation,
                        at: Instant::now(),
                        bytes,
                        max_age_ms: interval,
                    },
                );
            }
            value
        };
        entry.attach(&mut value, generation);
        Ok(value)
    }
}

impl Entry {
    fn interval(&self) -> u64 {
        if self.watch_ready.load(Ordering::Acquire) {
            CHECK_MS
        } else {
            FALLBACK_MS
        }
    }

    fn attach(&self, value: &mut Value, generation: u64) {
        value["watchId"] = json!(self.id);
        value["watchVersion"] = json!(generation);
        value["watchDirty"] = json!(generation != self.generation.load(Ordering::Acquire));
        value["watchIntervalMs"] = json!(self.interval());
    }

    fn changed(self: &Arc<Self>, topology: bool) {
        if topology {
            self.watch_dirty.store(true, Ordering::Release);
            self.topology.fetch_add(1, Ordering::AcqRel);
            if let Some(controller) = self.controller.upgrade() {
                controller.workspace.path_index().mark_dirty(&self.root);
            }
        } else if let Some(controller) = self.controller.upgrade() {
            controller
                .workspace
                .path_index()
                .mark_git_status_dirty(&self.root);
        }
        self.generation.fetch_add(1, Ordering::AcqRel);
        // 通知只含随机监听 ID，不广播目录、文件名或所属会话；300ms 合并写入风暴。
        if !self.pending_event.swap(true, Ordering::AcqRel) {
            let weak = Arc::downgrade(self);
            self.runtime.spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                let Some(entry) = weak.upgrade() else { return };
                entry.pending_event.store(false, Ordering::Release);
                if now().saturating_sub(entry.last_used.load(Ordering::Relaxed)) < LEASE_MS
                    && let Some(controller) = entry.controller.upgrade()
                {
                    controller.publish_event(json!({
                        "method": "workspace/changed", "params": {"watchId": entry.id}
                    }));
                }
            });
        }
    }

    /// 用户确认（OPT-046 1-c1）：对 WSL UNC 路径禁用 `notify::RecommendedWatcher` 后，
    /// 改为按需轻量根目录 `stat` 比对且前置 `guard_wsl_unc_path(..., RequireRunning)`；
    /// `Stopped` 发行版零 9P 访问、零唤醒。
    async fn refresh_wsl_stat_if_running(self: &Arc<Self>) {
        if crate::wsl_gateway::extract_wsl_unc_distro(&self.root).is_none() {
            return;
        }
        if crate::wsl_gateway::guard_wsl_unc_path(
            &self.root,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .is_err()
        {
            return;
        }
        let root = self.root.clone();
        let Ok(Ok(meta)) = tokio::task::spawn_blocking(move || std::fs::metadata(&root)).await
        else {
            return;
        };
        let stamp = (meta.modified().ok(), meta.len());
        let mut guard = self
            .wsl_root_stamp
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let changed = guard.is_some_and(|prev| prev != stamp);
        *guard = Some(stamp);
        drop(guard);
        if changed {
            self.changed(true);
        }
    }

    fn start_watch(self: &Arc<Self>) {
        // 用户确认（OPT-046 1-c1）：对 `\\wsl.localhost\` / `\\wsl$\`（含 `\\?\UNC\wsl...`）路径
        // 一律禁止创建 `notify::RecommendedWatcher`（0 个 9P 目录句柄），避免挂载多达 2048 个无效 9P 句柄钉死 WSL。
        if crate::wsl_gateway::extract_wsl_unc_distro(&self.root).is_some() {
            self.watch_ready.store(false, Ordering::Release);
            self.watch_dirty.store(false, Ordering::Release);
            self.watch_starting.store(false, Ordering::Release);
            return;
        }
        if !self.watch_dirty.load(Ordering::Acquire)
            || self.watch_starting.swap(true, Ordering::AcqRel)
        {
            return;
        }
        let weak = Arc::downgrade(self);
        tokio::task::spawn_blocking(move || {
            let Some(entry) = weak.upgrade() else { return };
            let generation = entry.generation.load(Ordering::Acquire);
            let callback = Arc::downgrade(&entry);
            let watcher = RecommendedWatcher::new(
                move |event: notify::Result<notify::Event>| {
                    let Some(entry) = callback.upgrade() else {
                        return;
                    };
                    match event {
                        Ok(event) if !matches!(event.kind, EventKind::Access(_)) => {
                            if event.paths.is_empty()
                                || event
                                    .paths
                                    .iter()
                                    .any(|path| relevant_path(&entry.root, path))
                            {
                                let ignore_rule_edited = event.paths.iter().any(|path| {
                                    path.file_name().is_some_and(|name| {
                                        name == ".gitignore" || name == "exclude"
                                    })
                                });
                                entry.changed(
                                    ignore_rule_edited
                                        || !matches!(
                                            event.kind,
                                            EventKind::Modify(notify::event::ModifyKind::Data(_))
                                        ),
                                );
                            }
                        }
                        Err(_) => {
                            entry.watch_ready.store(false, Ordering::Release);
                            entry.changed(true);
                        }
                        _ => {}
                    }
                },
                notify::Config::default().with_follow_symlinks(false),
            );
            let mut ready = false;
            if let Ok(mut watcher) = watcher {
                let (paths, complete) = watch_paths(&entry.root);
                ready = complete;
                for (path, recursive) in paths {
                    if watcher.watch(&path, recursive).is_err() {
                        ready = false;
                    }
                }
                // WSL/网络目录的通知不能保证完整，始终保留 5 秒共享核对。
                if entry
                    .root
                    .to_string_lossy()
                    .trim_start_matches(r"\\?\")
                    .starts_with(r"\\")
                    || entry.root.to_string_lossy().starts_with(r"\\?\UNC\")
                {
                    ready = false;
                }
                if let Ok(mut slot) = entry.watcher.lock() {
                    *slot = Some(watcher);
                }
            }
            entry.watch_ready.store(ready, Ordering::Release);
            entry.watch_dirty.store(
                generation != entry.generation.load(Ordering::Acquire),
                Ordering::Release,
            );
            entry.watch_starting.store(false, Ordering::Release);
        });
    }
}

fn relevant_path(root: &Path, path: &Path) -> bool {
    // 工作树外只注册 Git 确认的 metadata/refs；不能按其宿主目录名 temp 再次过滤。
    let Ok(relative) = path.strip_prefix(root) else {
        return true;
    };
    let parts: Vec<_> = relative
        .components()
        .map(|p| p.as_os_str().to_string_lossy())
        .collect();
    if let Some(git) = parts
        .iter()
        .position(|part| part.eq_ignore_ascii_case(".git"))
    {
        return parts.get(git + 1).is_none_or(|part| {
            matches!(
                part.as_ref(),
                "HEAD" | "index" | "refs" | "packed-refs" | "config" | "commondir"
            )
        });
    }
    !parts
        .iter()
        .any(|part| super::index_service::is_background_watch_excluded_directory(part))
}

fn watch_paths(root: &Path) -> (Vec<(PathBuf, RecursiveMode)>, bool) {
    let mut paths = Vec::new();
    let mut pending = VecDeque::from([root.to_path_buf()]);
    let mut seen = HashSet::new();
    let started = Instant::now();
    let mut complete = true;
    // 不递归注册依赖和构建目录，也不跟随符号链接；目录树超限仍由定时读取补齐。
    while let Some(directory) = pending.pop_front() {
        if paths.len() >= 2048 || started.elapsed() > Duration::from_secs(2) {
            complete = false;
            break;
        }
        if !seen.insert(directory.clone()) {
            continue;
        }
        paths.push((directory.clone(), RecursiveMode::NonRecursive));
        let marker = directory.join(".git");
        if let Ok(metadata) = std::fs::symlink_metadata(&marker) {
            if metadata.is_file()
                && !elves_core::is_link_metadata(&metadata)
                && metadata.len() <= 16_384
            {
                if let Ok(text) = std::fs::read_to_string(&marker) {
                    if let Some(path) = text.trim().strip_prefix("gitdir: ") {
                        if let Ok(git_dir) = std::fs::canonicalize(directory.join(path)) {
                            add_git_paths(&git_dir, &mut paths);
                            let common = git_dir.join("commondir");
                            if std::fs::metadata(&common).is_ok_and(|m| m.len() <= 16_384) {
                                if let Ok(text) = std::fs::read_to_string(common) {
                                    if let Ok(common) =
                                        std::fs::canonicalize(git_dir.join(text.trim()))
                                    {
                                        add_git_paths(&common, &mut paths);
                                    }
                                }
                            }
                        }
                    }
                }
            } else if metadata.is_dir() && !elves_core::is_link_metadata(&metadata) {
                add_git_paths(&marker, &mut paths);
            }
        }
        let Ok(entries) = std::fs::read_dir(&directory) else {
            complete = false;
            continue;
        };
        for child in entries {
            if started.elapsed() > Duration::from_secs(2) {
                complete = false;
                break;
            }
            let Ok(child) = child else {
                complete = false;
                continue;
            };
            let path = child.path();
            if relevant_path(root, &path)
                && child.file_name() != ".git"
                && std::fs::symlink_metadata(&path)
                    .is_ok_and(|m| m.is_dir() && !elves_core::is_link_metadata(&m))
            {
                pending.push_back(path);
            }
        }
    }
    if paths.len() > 2048 {
        paths.truncate(2048);
        complete = false;
    }
    (paths, complete)
}

fn add_git_paths(root: &Path, paths: &mut Vec<(PathBuf, RecursiveMode)>) {
    paths.push((root.to_path_buf(), RecursiveMode::NonRecursive));
    let refs = root.join("refs");
    if std::fs::symlink_metadata(&refs)
        .is_ok_and(|m| m.is_dir() && !elves_core::is_link_metadata(&m))
    {
        paths.push((refs, RecursiveMode::Recursive));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn opt046_1c1_wsl_unc_never_creates_recommended_watcher() {
        let (_dir, auth) = crate::tests::harness_fixture().await;
        let reg = Registry::default();

        // 先对本机临时目录确认探针装置有效：本机目录确实会完成异步建监听。
        let local_tmp = tempfile::tempdir().unwrap();
        let local_entry = reg
            .retain(
                local_tmp.path().to_path_buf(),
                Arc::downgrade(&auth.controller),
            )
            .await;
        for _ in 0..100 {
            if !local_entry.watch_starting.load(Ordering::Acquire) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(
            !local_entry.watch_starting.load(Ordering::Acquire),
            "本机目录监听初始化必须完成（避免测量装置超时误判）"
        );
        assert!(
            local_entry.watcher.lock().unwrap().is_some(),
            "本机目录应成功创建 RecommendedWatcher，证明下方 WSL UNC 为 0 并非探针失效"
        );

        let distro = "opt046-1c1-live-stopped";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let before = crate::wsl_gateway::metrics_snapshot();
        for raw in [
            format!(r"\\wsl.localhost\{distro}\home\elves-test\docs"),
            format!(r"\\wsl$\{distro}\home\elves-test\docs"),
            format!(r"\\?\UNC\wsl.localhost\{distro}\home\elves-test\docs"),
        ] {
            let entry = reg
                .retain(PathBuf::from(&raw), Arc::downgrade(&auth.controller))
                .await;
            assert!(
                !entry.watch_starting.load(Ordering::Acquire),
                "WSL UNC 路径 {raw} 必须同步短路不进入 spawn_blocking 建监听"
            );
            assert!(
                entry.watcher.lock().unwrap().is_none(),
                "OPT-046 1-c1：WSL UNC 路径 {raw} 禁止创建 notify::RecommendedWatcher（0 个 9P 目录句柄）"
            );
            assert!(
                !entry.watch_ready.load(Ordering::Acquire),
                "WSL UNC 路径应保持按需核对模式而非原生监听就绪态"
            );
        }
        let after = crate::wsl_gateway::metrics_snapshot();
        assert!(
            after.blocked_stopped_count >= before.blocked_stopped_count + 3,
            "Stopped WSL UNC 按需 stat 必须前置 guard_wsl_unc_path RequireRunning 拦截"
        );
    }
}
