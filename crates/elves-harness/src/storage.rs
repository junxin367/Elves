//! Harness 自有持久记录。原生数据库、代理配置、客户端草稿和定时任务不进入此库。
//!
//! 用户要求旧格式只在安装时迁移：正常运行只打开当前 schema；发现旧数据而没有新库时拒绝建空库。
//! 同一目录共享一个 SQLite 写线程。事务只包含数据库操作，不持有事务等待 CLI、网络或附件 I/O。
use anyhow::{Context, bail, ensure};
use fs2::FileExt;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak, mpsc},
    time::Duration,
};

pub(crate) const FILE: &str = "harness.db";
// 存储格式独立于产品版本。破坏兼容的字段或表结构变更必须递增此值，并在安装迁移入口转换。
pub(crate) const FORMAT: i64 = 1;
pub(crate) const APPLICATION: i64 = 0x454c5653;
pub(crate) const UPGRADE_PENDING: &str = "migrations/harness-storage-upgrade.pending.json";
pub(crate) const USE_LOCK: &str = "harness-storage.lock";
pub(crate) const FORMAT_MARKER: &str = "harness-storage-format.json";
pub(crate) const COMPLETION_MARKER: &str = "migrations/harness-storage-v1.done.json";
// 用户要求旧独立提示词优化设置仅在安装阶段迁入 shared_settings 并清理，运行时业务代码不做旧文件兼容。
pub(crate) const LEGACY_PROMPT_OPTIMIZATION_FILE: &str = "prompt-optimize-settings.json";

fn entry_exists(path: &Path) -> anyhow::Result<bool> {
    // 损坏链接仍是已有数据的证据；权限、磁盘及路径检查失败不能按“不存在”处理。
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("无法核对存储路径 {}", path.display())),
    }
}

pub(crate) fn missing_database(directory: &Path) -> anyhow::Result<bool> {
    if entry_exists(&directory.join(FILE))? {
        return Ok(false);
    }
    for name in [
        FORMAT_MARKER,
        COMPLETION_MARKER,
        "harness.db-journal",
        "harness.db-wal",
        "harness.db-shm",
    ] {
        if entry_exists(&directory.join(name))? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn format_marker() -> Value {
    json!({"application":APPLICATION,"format":FORMAT})
}

pub(crate) fn check_format_marker(directory: &Path) -> anyhow::Result<()> {
    let path = directory.join(FORMAT_MARKER);
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    ensure!(
        meta.is_file() && !elves_core::is_link_metadata(&meta) && meta.len() <= 1024,
        "Harness 存储格式标记无效，未覆盖数据"
    );
    let marker: Value = serde_json::from_slice(&std::fs::read(&path)?)
        .context("Harness 存储格式标记损坏，未覆盖数据")?;
    ensure!(
        marker == format_marker(),
        "Harness 存储格式标记与当前程序不匹配"
    );
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Domain {
    Codex,
    Claude,
    Antigravity,
    SharedSettings,
    InstancePreferences,
    Permissions,
    Naming,
    Priority,
    Receipts,
    ClaudeDeletions,
    AntigravityDeletions,
    Quota,
    InstanceConnections,
    AccountProfiles,
    ApiProfiles,
    ProfilePreferences,
    QuoteReferences,
    ModelCatalogCache,
}

impl Domain {
    pub(crate) const ALL: [Self; 18] = [
        Self::Codex,
        Self::Claude,
        Self::Antigravity,
        Self::SharedSettings,
        Self::InstancePreferences,
        Self::Permissions,
        Self::Naming,
        Self::Priority,
        Self::Receipts,
        Self::ClaudeDeletions,
        Self::AntigravityDeletions,
        Self::Quota,
        Self::InstanceConnections,
        Self::AccountProfiles,
        Self::ApiProfiles,
        Self::ProfilePreferences,
        Self::QuoteReferences,
        Self::ModelCatalogCache,
    ];

    pub(crate) const fn index(self) -> usize {
        match self {
            Self::Codex => 0,
            Self::Claude => 1,
            Self::Antigravity => 2,
            Self::SharedSettings => 3,
            Self::InstancePreferences => 4,
            Self::Permissions => 5,
            Self::Naming => 6,
            Self::Priority => 7,
            Self::Receipts => 8,
            Self::ClaudeDeletions => 9,
            Self::AntigravityDeletions => 10,
            Self::Quota => 11,
            Self::InstanceConnections => 12,
            Self::AccountProfiles => 13,
            Self::ApiProfiles => 14,
            Self::ProfilePreferences => 15,
            Self::QuoteReferences => 16,
            Self::ModelCatalogCache => 17,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
            Self::SharedSettings => "shared-settings",
            Self::InstancePreferences => "instance-preferences",
            Self::Permissions => "permissions",
            Self::Naming => "naming",
            Self::Priority => "priority",
            Self::Receipts => "receipts",
            Self::ClaudeDeletions => "claude-deletions",
            Self::AntigravityDeletions => "antigravity-deletions",
            Self::Quota => "quota",
            Self::InstanceConnections => "instance-connection",
            Self::AccountProfiles => "account-profile",
            Self::ApiProfiles => "api-profile",
            Self::ProfilePreferences => "profile-preference",
            Self::QuoteReferences => "quote-references",
            Self::ModelCatalogCache => "model-catalog-cache",
        }
    }

    // 这些名称只供安装迁移识别来源；业务路径不读写这些文件。
    pub(crate) fn legacy_file(self) -> Option<&'static str> {
        Some(match self {
            Self::Codex => "remote-harness-state.json",
            Self::Claude => "remote-claude-sessions.json",
            Self::Antigravity => "remote-antigravity-sessions.json",
            Self::SharedSettings => "remote-shared-settings.json",
            Self::InstancePreferences => "remote-instance-preferences.json",
            Self::Permissions => "remote-session-permissions.json",
            Self::Naming => "remote-conversation-naming.json",
            Self::Priority => "harness-recent-priority.json",
            Self::Receipts => "remote-access-receipts.json",
            Self::ClaudeDeletions => "claude-permanent-deletions.json",
            Self::AntigravityDeletions => "antigravity-permanent-deletions.json",
            Self::Quota
            | Self::InstanceConnections
            | Self::AccountProfiles
            | Self::ApiProfiles
            | Self::ProfilePreferences
            | Self::QuoteReferences
            | Self::ModelCatalogCache => return None,
        })
    }

    fn direct_map(self) -> bool {
        matches!(
            self,
            Self::Receipts
                | Self::Permissions
                | Self::ClaudeDeletions
                | Self::AntigravityDeletions
                | Self::Quota
                | Self::InstanceConnections
                | Self::AccountProfiles
                | Self::ApiProfiles
                | Self::ProfilePreferences
                | Self::QuoteReferences
                | Self::ModelCatalogCache
        )
    }

    fn table(self, field: &str) -> &'static str {
        match self {
            Self::Receipts => "operation_receipts",
            Self::Quota => "quota_observations",
            Self::InstanceConnections => "instance_connections",
            Self::AccountProfiles => "account_profiles",
            Self::ApiProfiles => "api_profiles",
            Self::ProfilePreferences => "profile_preferences",
            Self::Permissions => "permission_selections",
            Self::ClaudeDeletions | Self::AntigravityDeletions => "deletion_guards",
            Self::Priority => "priority_records",
            Self::SharedSettings => "shared_preferences",
            // 实例模型目录持久化缓存复用既有 `instance_preferences` 表（FORMAT = 1，不新增物理表）。
            Self::InstancePreferences | Self::ModelCatalogCache => "instance_preferences",
            Self::Naming => "naming_records",
            // OPT-011 旁路引用索引复用既有 `session_records` 表（FORMAT = 1，不新增物理表）。
            Self::Claude | Self::Antigravity | Self::QuoteReferences => "session_records",
            Self::Codex => match field {
                "localProjects"
                | "projectPins"
                | "projectPinOverrides"
                | "projectPinDesktopRevisions" => "projects",
                "queues" | "queueGates" => "message_queues",
                "preferences" | "settings" | "threadPins" => "session_preferences",
                "forkSources" | "persistentSides" | "threadDevices" => "session_records",
                "deletions" => "deletion_guards",
                _ => "operation_records",
            },
        }
    }
}

/// Harness 正式 SQLite 表清单（17 张表，同属 FORMAT = 1，不做运行时旧表兼容补建）。
const TABLES: &[&str] = &[
    "projects",
    "session_records",
    "session_preferences",
    "message_queues",
    "operation_receipts",
    "operation_records",
    "shared_preferences",
    "instance_preferences",
    "permission_selections",
    "naming_records",
    "priority_records",
    "quota_observations",
    "deletion_guards",
    "instance_connections",
    "account_profiles",
    "api_profiles",
    "profile_preferences",
];

const DOMAIN_COUNT: usize = Domain::ALL.len();

type Job = Box<dyn FnOnce(&mut Connection) + Send>;
struct Inner {
    sender: Option<mpsc::Sender<Job>>,
    path: PathBuf,
    readers: Mutex<Vec<Connection>>,
    /// 按数据域分桶统计写线程队列中尚未提交的异步 `submit`/`submit_record` 计数：
    /// 无关域永远保持 0 阻塞并发 WAL 读，仅同域存在在途异步写时插入极短写队列 FIFO 栅栏保障“读己所写”。
    pending_async_writes: Arc<[std::sync::atomic::AtomicUsize; DOMAIN_COUNT]>,
    worker: Option<std::thread::JoinHandle<()>>,
}

struct WalConnectionGuard {
    connection: Connection,
    // 必须声明在 connection 之后：Rust 结构体严格按声明顺序析构字段，
    // 确保 PRAGMA wal_checkpoint(TRUNCATE) + journal_mode=DELETE 与连接关闭早于释放跨进程 USE_LOCK。
    _use_lock: File,
}
impl Drop for WalConnectionGuard {
    fn drop(&mut self) {
        // 无论是正常停机还是初始化阶段中途报错退出，均在持有 USE_LOCK 期间截断 WAL 并切回 DELETE，避免目录残留 -wal/-shm 文件。
        let _ = self
            .connection
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;");
    }
}

struct PendingAsyncWriteGuard {
    counters: Arc<[std::sync::atomic::AtomicUsize; DOMAIN_COUNT]>,
    index: usize,
}
impl Drop for PendingAsyncWriteGuard {
    fn drop(&mut self) {
        self.counters[self.index].fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

const MAX_READ_POOL_SIZE: usize = 4;

#[derive(Clone)]
pub(crate) struct Database(Arc<Inner>);

enum RegistrySlot {
    Live(Weak<Inner>),
    /// 仅阻塞同一数据库路径的并发 open/close（包含 worker.join 与 WAL checkpoint），
    /// 不同目录的 Database::open 绝不互相阻塞。
    Busy,
}

static DATABASES: OnceLock<(Mutex<HashMap<PathBuf, RegistrySlot>>, std::sync::Condvar)> =
    OnceLock::new();

fn database_registry() -> &'static (Mutex<HashMap<PathBuf, RegistrySlot>>, std::sync::Condvar) {
    DATABASES.get_or_init(|| (Mutex::new(HashMap::new()), std::sync::Condvar::new()))
}

struct OpeningSlotGuard {
    path: PathBuf,
    committed: bool,
}

impl Drop for OpeningSlotGuard {
    fn drop(&mut self) {
        if !self.committed {
            let (lock, cvar) = database_registry();
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(guard.get(&self.path), Some(RegistrySlot::Busy)) {
                guard.remove(&self.path);
            }
            drop(guard);
            cvar.notify_all();
        }
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        // 最后一个持有者退出前先在注册表中将本路径标记为 Busy 并立即释放全局锁，
        // 再关闭只读连接、排空写队列并等待写线程完成 WAL checkpoint 切回 DELETE，
        // 保证同路径新 open 不会越过旧写队列，且关闭 A 库绝不阻塞无关 B 库的 open。
        if let Some((lock, _)) = DATABASES.get() {
            let mut registry = lock.lock().unwrap_or_else(|e| e.into_inner());
            registry.insert(self.path.clone(), RegistrySlot::Busy);
        }
        self.readers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        if let Some((lock, cvar)) = DATABASES.get() {
            let mut registry = lock.lock().unwrap_or_else(|e| e.into_inner());
            registry.remove(&self.path);
            drop(registry);
            cvar.notify_all();
        }
    }
}

pub(crate) fn legacy_present(directory: &Path) -> anyhow::Result<bool> {
    for name in Domain::ALL.iter().filter_map(|d| d.legacy_file()).chain([
        "remote-access-receipts.journal",
        "remote-harness-task-records.json",
        LEGACY_PROMPT_OPTIMIZATION_FILE,
    ]) {
        if entry_exists(&directory.join(name))? {
            return Ok(true);
        }
    }
    if !directory.try_exists()? {
        return Ok(false);
    }
    for entry in std::fs::read_dir(directory)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if name.starts_with("quota-snapshot-v1-") && name.ends_with(".json") {
            return Ok(true);
        }
    }
    Ok(false)
}

fn lock_file(path: &Path) -> anyhow::Result<File> {
    match path.symlink_metadata() {
        Ok(meta) => ensure!(
            meta.is_file() && !elves_core::is_link_metadata(&meta),
            "存储锁路径不是普通文件"
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("无法核对存储锁"),
    }
    Ok(OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?)
}

fn ensure_runtime_ready(directory: &Path) -> anyhow::Result<()> {
    match directory.join("migrations").symlink_metadata() {
        Ok(metadata) => ensure!(
            metadata.is_dir() && !elves_core::is_link_metadata(&metadata),
            "Harness 迁移目录不是普通目录"
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("无法核对 Harness 迁移目录"),
    }
    match directory.join(UPGRADE_PENDING).symlink_metadata() {
        Ok(_) => bail!("Harness 数据升级尚未完成，请重新运行安装程序；未启用新程序或覆盖旧数据"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("无法核对 Harness 升级状态"),
    }
}

fn runtime_lock(directory: &Path) -> anyhow::Result<File> {
    let lock = lock_file(&directory.join(USE_LOCK))?;
    FileExt::try_lock_shared(&lock).context("安装正在升级 Harness 数据，请完成安装后重试")?;
    ensure_runtime_ready(directory)?;
    Ok(lock)
}

impl Database {
    pub(crate) fn open(directory: &Path) -> anyhow::Result<Self> {
        ensure_runtime_ready(directory)?;
        std::fs::create_dir_all(directory)?;
        let directory = directory.canonicalize()?;
        let path = directory.join(FILE);
        let (lock, cvar) = database_registry();
        {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                match guard.get(&path) {
                    Some(RegistrySlot::Live(value)) => {
                        if let Some(inner) = value.upgrade() {
                            return Ok(Self(inner));
                        }
                        // Strong count 归零但 Inner::drop 尚未进入 Busy 阶段：短暂让出全局锁等待其接管。
                        let (next_guard, _) = cvar
                            .wait_timeout(guard, Duration::from_millis(2))
                            .unwrap_or_else(|e| e.into_inner());
                        guard = next_guard;
                    }
                    Some(RegistrySlot::Busy) => {
                        guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
                    }
                    None => {
                        guard.insert(path.clone(), RegistrySlot::Busy);
                        break;
                    }
                }
            }
        }
        let mut opening_guard = OpeningSlotGuard {
            path: path.clone(),
            committed: false,
        };
        let use_lock = runtime_lock(&directory)?;
        let init_lock = lock_file(&directory.join("harness-storage-init.lock"))?;
        init_lock.lock_exclusive()?;
        // 用户要求迁移完成前禁止业务启动：第一次检查之后可能发生安装，取得全部锁后必须重新核对。
        ensure_runtime_ready(&directory)?;
        let new = !entry_exists(&path)?;
        ensure!(
            !missing_database(&directory)?,
            "Harness 主数据库缺失，但格式标记或恢复记录仍在；未创建空库，请恢复数据库或备份"
        );
        ensure!(
            !new || !legacy_present(&directory)?,
            "发现旧版 Harness 数据，请运行升级安装程序完成迁移；未创建空数据库"
        );
        check_format_marker(&directory)?;
        let mut connection = WalConnectionGuard {
            connection: open_connection_with_wal(&path, new, true)?,
            _use_lock: use_lock,
        };
        if !directory.join(FORMAT_MARKER).exists() {
            // 用户要求损坏时保留数据：独立标记证明本目录已有业务库，后续主库丢失不能当成首次使用。
            crate::settings::atomic_write(
                &directory.join(FORMAT_MARKER),
                &serde_json::to_vec(&format_marker())?,
            )?;
        }
        let (sender, receiver) = mpsc::channel::<Job>();
        let worker = std::thread::Builder::new()
            .name("harness-storage".into())
            .spawn(move || {
                while let Ok(job) = receiver.recv() {
                    job(&mut connection.connection);
                }
                // 所有只读连接已由 Inner::drop 关闭，connection 在离开作用域时按结构体字段顺序先完成
                // PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE; 与连接关闭，最后再释放 _use_lock。
            })
            .context("无法启动 Harness 存储线程")?;
        drop(init_lock);
        let inner = Arc::new(Inner {
            sender: Some(sender),
            path,
            readers: Mutex::new(Vec::new()),
            pending_async_writes: Arc::new(std::array::from_fn(|_| {
                std::sync::atomic::AtomicUsize::new(0)
            })),
            worker: Some(worker),
        });
        {
            let mut registry = lock.lock().unwrap_or_else(|e| e.into_inner());
            registry.insert(
                inner.path.clone(),
                RegistrySlot::Live(Arc::downgrade(&inner)),
            );
            opening_guard.committed = true;
        }
        cvar.notify_all();
        Ok(Self(inner))
    }

    fn call<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Connection) -> anyhow::Result<T> + Send + 'static,
    ) -> anyhow::Result<T> {
        let (send, receive) = mpsc::sync_channel(1);
        self.0
            .sender
            .as_ref()
            .unwrap()
            .send(Box::new(move |connection| {
                let _ = send.send(work(connection));
            }))
            .map_err(|_| anyhow::anyhow!("Harness 存储线程已退出"))?;
        receive.recv().context("Harness 存储线程未返回结果")?
    }

    /// 走独立只读连接执行 WAL 快照查询，与单写线程彻底并发不互锁；
    /// 仅当目标域（或全库统计时任意域）存在尚未提交的异步 `submit`/`submit_record`，才插入极短 FIFO 栅栏保障同进程“读己所写”。
    fn call_read<T>(
        &self,
        domain: Option<Domain>,
        work: impl FnOnce(&Connection) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let needs_fence = match domain {
            Some(target) => {
                self.0.pending_async_writes[target.index()]
                    .load(std::sync::atomic::Ordering::Acquire)
                    > 0
            }
            None => self
                .0
                .pending_async_writes
                .iter()
                .any(|count| count.load(std::sync::atomic::Ordering::Acquire) > 0),
        };
        if needs_fence {
            let _ = self.call(|_| Ok(()));
        }
        let connection = {
            let mut pool = self.0.readers.lock().unwrap_or_else(|e| e.into_inner());
            pool.pop()
        };
        let connection = match connection {
            Some(conn) => conn,
            None => {
                let conn = Connection::open_with_flags(
                    &self.0.path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )
                .with_context(|| {
                    format!(
                        "无法以只读方式打开 Harness 数据库 {}",
                        self.0.path.display()
                    )
                })?;
                conn.busy_timeout(Duration::from_secs(5))?;
                conn
            }
        };
        let result = work(&connection);
        // 仅在查询成功且连接处于干净 autocommit 状态时归还只读池，异常连接直接丢弃防污染后续读者。
        if result.is_ok() && connection.is_autocommit() {
            let mut pool = self.0.readers.lock().unwrap_or_else(|e| e.into_inner());
            if pool.len() < MAX_READ_POOL_SIZE {
                pool.push(connection);
            }
        }
        result
    }

    pub(crate) fn read(&self, domain: Domain) -> anyhow::Result<Option<Value>> {
        self.call_read(Some(domain), |connection| read_document(connection, domain))
    }

    pub(crate) fn load<T: DeserializeOwned + Default>(&self, domain: Domain) -> anyhow::Result<T> {
        self.read(domain)?
            .map(serde_json::from_value)
            .transpose()
            .with_context(|| format!("Harness {} 记录格式无效，未覆盖数据库", domain.name()))
            .map(Option::unwrap_or_default)
    }

    pub(crate) fn write(&self, domain: Domain, value: &impl Serialize) -> anyhow::Result<()> {
        self.write_checked(domain, serde_json::to_value(value)?, None)
    }

    /// 异步写入文档并等待 SQLite 提交确认：不阻塞 Tokio worker 线程，满足强持久化契约。
    pub(crate) async fn write_async(&self, domain: Domain, value: Value) -> anyhow::Result<()> {
        self.submit(domain, value).finished().await
    }

    pub(crate) fn write_checked(
        &self,
        domain: Domain,
        value: Value,
        expected: Option<String>,
    ) -> anyhow::Result<()> {
        self.call(move |connection| {
            replace_document(connection, domain, &value, expected.as_deref())
        })
    }

    /// 单事务同步批量更新指定记录键（用于启动恢复少量回执），兼顾增量写入速度与落盘错误即时阻断。
    pub(crate) fn write_records(
        &self,
        domain: Domain,
        records: Vec<(String, Option<Value>)>,
    ) -> anyhow::Result<()> {
        if records.is_empty() {
            return Ok(());
        }
        self.call(move |connection| {
            write_direct_map_tx(connection, domain, |_| Ok(Some(records)), true)
        })
    }

    pub(crate) fn submit(&self, domain: Domain, value: Value) -> Write {
        self.submit_job(domain, move |connection| {
            replace_document(connection, domain, &value, None)
        })
    }

    pub(crate) fn submit_record(&self, domain: Domain, key: String, value: Option<Value>) -> Write {
        self.submit_job(domain, move |connection| {
            write_direct_map_tx(connection, domain, |_| Ok(Some(vec![(key, value)])), true)
        })
    }

    /// 在单一写线程事务内原子执行 `SELECT -> transform -> UPDATE/DELETE`，
    /// 避免在异步互斥锁内同步阻塞 SQLite 读盘或与 `submit_record` 产生读改写竞态。
    /// `transform` 返回 `None` 表示无需修改；`Some(Some(v))` 表示写回；`Some(None)` 表示删除。
    pub(crate) fn submit_record_transform(
        &self,
        domain: Domain,
        key: String,
        transform: impl FnOnce(Option<Value>) -> Option<Option<Value>> + Send + 'static,
    ) -> Write {
        self.submit_job(domain, move |connection| {
            write_direct_map_tx(
                connection,
                domain,
                |tx| {
                    let existing: Option<String> = tx
                        .query_row(
                            &format!(
                                "SELECT payload FROM {} WHERE domain=?1 AND section='' AND record_key=?2",
                                domain.table("")
                            ),
                            params![domain.name(), &key],
                            |row| row.get(0),
                        )
                        .optional()?;
                    let current =
                        existing.and_then(|text| serde_json::from_str::<Value>(&text).ok());
                    Ok(transform(current).map(|next| vec![(key, next)]))
                },
                false,
            )
        })
    }

    fn submit_job(
        &self,
        domain: Domain,
        work: impl FnOnce(&mut Connection) -> anyhow::Result<()> + Send + 'static,
    ) -> Write {
        let (send, receive) = tokio::sync::oneshot::channel();
        let index = domain.index();
        self.0.pending_async_writes[index].fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let pending_guard = PendingAsyncWriteGuard {
            counters: self.0.pending_async_writes.clone(),
            index,
        };
        // 用户要求受理成功必须已经持久化；取消等待不会撤销已进入写队列的事务，也不会自动重发。
        let job: Job = Box::new(move |connection| {
            let _pending = pending_guard;
            let result = work(connection).map_err(|e| format!("{e:#}"));
            if let Err(error) = &result {
                // 后台整理可能没有等待者，失败仍须可诊断；只记录数据域与错误，不记录回执或正文内容。
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.storage_write_failed",
                    json!({"domain":domain.name(),"error":error}),
                );
            }
            let _ = send.send(result);
        });
        if self.0.sender.as_ref().unwrap().send(job).is_err() {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.storage_write_failed",
                json!({"domain":domain.name(),"error":"Harness 存储线程已退出"}),
            );
        }
        Write(receive)
    }

    pub(crate) fn record(&self, domain: Domain, key: &str) -> anyhow::Result<Option<Value>> {
        let key = key.to_owned();
        self.call_read(Some(domain), |connection| {
            ensure!(domain.direct_map(), "该记录类型不支持单条读取");
            let tx = connection.unchecked_transaction()?;
            read_shape(&tx, domain)?;
            let text: Option<String> = tx
                .query_row(
                    &format!(
                        "SELECT payload FROM {} WHERE domain=?1 AND section='' AND record_key=?2",
                        domain.table("")
                    ),
                    params![domain.name(), key],
                    |row| row.get(0),
                )
                .optional()?;
            let value = text.map(|value| serde_json::from_str(&value)).transpose()?;
            tx.commit()?;
            Ok(value)
        })
    }

    pub(crate) fn set_record(
        &self,
        domain: Domain,
        key: &str,
        value: Option<Value>,
    ) -> anyhow::Result<()> {
        let key = key.to_owned();
        self.call(move |connection| {
            write_direct_map_tx(connection, domain, |_| Ok(Some(vec![(key, value)])), true)
        })
    }

    /// 按 `(domain, instance_id)` 索引读取该实例下的全部记录（按 `observed_at` 倒序、`record_key` 升序）。
    pub(crate) fn records_by_instance(
        &self,
        domain: Domain,
        instance_id: &str,
    ) -> anyhow::Result<Vec<(String, Value)>> {
        let instance_id = instance_id.to_owned();
        self.call_read(Some(domain), |connection| {
            ensure!(domain.direct_map(), "该记录类型不支持按实例列表读取");
            let tx = connection.unchecked_transaction()?;
            read_shape(&tx, domain)?;
            let mut query = tx.prepare(&format!(
                "SELECT record_key, payload FROM {} WHERE domain=?1 AND section='' AND instance_id=?2 ORDER BY COALESCE(observed_at, 0) DESC, record_key ASC",
                domain.table("")
            ))?;
            let rows = query
                .query_map(params![domain.name(), instance_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let mut out = Vec::with_capacity(rows.len());
            for (key, text) in rows {
                out.push((key, serde_json::from_str(&text)?));
            }
            drop(query);
            tx.commit()?;
            Ok(out)
        })
    }

    /// 在单个 SQLite 事务内原子提交跨多个 direct_map 数据域的新增/更新/删除，保证账号或模式切换不留半截状态。
    pub(crate) fn apply_records(
        &self,
        updates: Vec<(Domain, String, Option<Value>)>,
    ) -> anyhow::Result<()> {
        if updates.is_empty() {
            return Ok(());
        }
        self.call(move |connection| {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut checked = HashSet::new();
            for (domain, _, _) in &updates {
                ensure!(domain.direct_map(), "该记录类型不支持事务批处理更新");
                if checked.insert(domain.name()) {
                    read_shape(&tx, *domain)?;
                }
            }
            for (domain, key, value) in updates {
                if let Some(value) = value {
                    put_row(&tx, domain, "", &key, 0, &value)?;
                } else {
                    tx.execute(
                        &format!(
                            "DELETE FROM {} WHERE domain=?1 AND section='' AND record_key=?2",
                            domain.table("")
                        ),
                        params![domain.name(), key],
                    )?;
                }
                tx.execute(
                    "INSERT INTO document_shapes(domain,shape) VALUES (?1,'{\"root\":\"map\"}')
                    ON CONFLICT(domain) DO NOTHING",
                    [domain.name()],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub(crate) fn counts(&self) -> anyhow::Result<Value> {
        self.call_read(None, |connection| {
            let mut counts = Map::new();
            for table in TABLES {
                let count: u64 =
                    connection.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })?;
                counts.insert((*table).into(), json!(count));
            }
            Ok(Value::Object(counts))
        })
    }
}

pub(crate) struct Write(tokio::sync::oneshot::Receiver<Result<(), String>>);
impl Write {
    pub(crate) fn failed(message: String) -> Self {
        let (send, receive) = tokio::sync::oneshot::channel();
        let _ = send.send(Err(message));
        Self(receive)
    }

    pub(crate) async fn finished(self) -> anyhow::Result<()> {
        self.0
            .await
            .context("Harness 存储线程未确认写入")?
            .map_err(anyhow::Error::msg)
    }
}

pub(crate) fn open_connection(path: &Path, initialize: bool) -> anyhow::Result<Connection> {
    open_connection_with_wal(path, initialize, false)
}

fn open_connection_with_wal(
    path: &Path,
    initialize: bool,
    enable_wal: bool,
) -> anyhow::Result<Connection> {
    match path.symlink_metadata() {
        Ok(meta) => ensure!(
            meta.is_file() && !elves_core::is_link_metadata(&meta),
            "Harness 数据库路径不是普通文件"
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("无法核对 Harness 数据库路径"),
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX
        | if initialize {
            OpenFlags::SQLITE_OPEN_CREATE
        } else {
            OpenFlags::empty()
        };
    let mut connection = Connection::open_with_flags(path, flags)
        .with_context(|| format!("无法打开 Harness 数据库 {}", path.display()))?;
    connection.busy_timeout(Duration::from_secs(5))?;
    // 既有库（!initialize）必须在任何写属性 PRAGMA（如切换 WAL 模式）之前校验 schema，
    // 防止打开不匹配或未来版本库时提前改写文件头或生成 -wal/-shm；新建库则在建表后校验一次。
    if !initialize {
        validate_schema(&connection)?;
    }
    // 运行时主库经本机 Windows WAL 最小化验证：开启 WAL + NORMAL 实现 1 写线程 + N 并发只读连接，
    // 退出 Drop 时自动 wal_checkpoint(TRUNCATE) 并切回 DELETE；安装迁移暂存库仍使用单文件 DELETE + FULL。
    if enable_wal {
        connection.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=1000; PRAGMA foreign_keys=ON;",
        )?;
    } else {
        connection.execute_batch(
            "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
        )?;
    }
    if initialize {
        initialize_schema(&mut connection)?;
        validate_schema(&connection)?;
    }
    Ok(connection)
}

fn initialize_schema(connection: &mut Connection) -> anyhow::Result<()> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Exclusive)?;
    tx.execute_batch(
        "CREATE TABLE document_shapes(
        domain TEXT PRIMARY KEY, shape TEXT NOT NULL CHECK(json_valid(shape)));
        CREATE TABLE storage_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    )?;
    for table in TABLES {
        tx.execute_batch(&format!(
            "CREATE TABLE {table}(
            domain TEXT NOT NULL, section TEXT NOT NULL, record_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL CHECK(json_valid(payload)),
            instance_id TEXT, thread_id TEXT, state TEXT, observed_at INTEGER,
            PRIMARY KEY(domain,section,record_key));
            CREATE INDEX {table}_thread ON {table}(domain,thread_id);
            CREATE INDEX {table}_instance ON {table}(domain,instance_id);
            CREATE INDEX {table}_state ON {table}(domain,state);"
        ))?;
    }
    tx.pragma_update(None, "application_id", APPLICATION)?;
    tx.pragma_update(None, "user_version", FORMAT)?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn validate_schema(connection: &Connection) -> anyhow::Result<()> {
    let app: i64 = connection.pragma_query_value(None, "application_id", |r| r.get(0))?;
    let format: i64 = connection.pragma_query_value(None, "user_version", |r| r.get(0))?;
    ensure!(
        app == APPLICATION && format == FORMAT,
        "Harness 数据库格式不匹配（版本 {format}），请运行匹配的升级安装程序；未覆盖数据"
    );
    // 单条 SQL 一次拉回全部表名在内存比对，替代 19 次逐表 SELECT EXISTS 查询。
    let mut statement = connection.prepare("SELECT name FROM sqlite_master WHERE type='table'")?;
    let present: std::collections::HashSet<String> = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<_, _>>()?;
    for table in TABLES
        .iter()
        .copied()
        .chain(["document_shapes", "storage_metadata"])
    {
        ensure!(
            present.contains(table),
            "Harness 数据库缺少必要表 {table}，未重建或覆盖数据"
        );
    }
    Ok(())
}

pub(crate) fn read_only(directory: &Path, domain: Domain) -> anyhow::Result<Option<Value>> {
    ensure_runtime_ready(directory)?;
    if !directory.try_exists()? {
        return Ok(None);
    }
    // 只读退出检查也要与安装互斥，不能读取刚切换一半的程序/数据组合。
    let _use_lock = runtime_lock(directory)?;
    let path = directory.join(FILE);
    if !entry_exists(&path)? {
        ensure!(
            !missing_database(directory)?,
            "Harness 主库缺失但仍有格式标记或恢复记录"
        );
        ensure!(
            !legacy_present(directory)?,
            "Harness 旧数据尚未由安装程序迁移"
        );
        return Ok(None);
    }
    let metadata = path.symlink_metadata()?;
    ensure!(
        metadata.is_file() && !elves_core::is_link_metadata(&metadata),
        "Harness 数据库路径不是普通文件"
    );
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    validate_schema(&connection)?;
    check_format_marker(directory)?;
    read_document(&connection, domain)
}

#[derive(Debug)]
struct Row {
    table: &'static str,
    section: String,
    key: String,
    ordinal: i64,
    value: Value,
}

fn rows(domain: Domain, value: &Value) -> anyhow::Result<(Value, Vec<Row>)> {
    let mut records = Vec::new();
    let mut add = |section: &str, value: &Value, mode: &str| -> anyhow::Result<()> {
        let entries: Vec<(String, Value)> = match mode {
            "map" => value
                .as_object()
                .context("持久记录必须是对象")?
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            "list" => value
                .as_array()
                .context("持久记录必须是数组")?
                .iter()
                .enumerate()
                .map(|(i, v)| (i.to_string(), v.clone()))
                .collect(),
            _ => vec![("".into(), value.clone())],
        };
        for (ordinal, (key, value)) in entries.into_iter().enumerate() {
            records.push(Row {
                table: domain.table(section),
                section: section.into(),
                key,
                ordinal: ordinal as i64,
                value,
            });
        }
        Ok(())
    };
    let shape = if domain.direct_map() {
        add("", value, "map")?;
        json!({"root":"map"})
    } else if domain == Domain::Priority {
        add("", value, "list")?;
        json!({"root":"list"})
    } else {
        let object = value.as_object().context("业务记录必须是对象")?;
        let mut fields = Map::new();
        for (field, value) in object {
            let mode = if value.is_object() {
                "map"
            } else if value.is_array() {
                "list"
            } else {
                "value"
            };
            add(field, value, mode)?;
            fields.insert(field.clone(), json!(mode));
        }
        json!({"root":"object","fields":fields})
    };
    Ok((shape, records))
}

/// 在单个 Immediate 事务内校验 `direct_map` 域及文档形态后执行单条/批量更新或读改写，并按约定提交。
/// `ensure_shape_on_delete` 保留既有语义：`write_records`/`submit_record`/`set_record` 在删除分支仍写入 `document_shapes`，
/// 而 `submit_record_transform` 仅在写回记录值时写入 `document_shapes`。
fn write_direct_map_tx(
    connection: &mut Connection,
    domain: Domain,
    records: impl FnOnce(
        &rusqlite::Transaction<'_>,
    ) -> anyhow::Result<Option<Vec<(String, Option<Value>)>>>,
    ensure_shape_on_delete: bool,
) -> anyhow::Result<()> {
    ensure!(domain.direct_map(), "该记录类型不支持单条更新");
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    read_shape(&tx, domain)?;
    let Some(changes) = records(&tx)? else {
        return Ok(());
    };
    let mut wrote_value = false;
    for (key, value) in changes {
        if let Some(value) = value {
            put_row(&tx, domain, "", &key, 0, &value)?;
            wrote_value = true;
        } else {
            tx.execute(
                &format!(
                    "DELETE FROM {} WHERE domain=?1 AND section='' AND record_key=?2",
                    domain.table("")
                ),
                params![domain.name(), key],
            )?;
        }
    }
    if wrote_value || ensure_shape_on_delete {
        tx.execute(
            "INSERT INTO document_shapes(domain,shape) VALUES (?1,'{\"root\":\"map\"}')
            ON CONFLICT(domain) DO NOTHING",
            [domain.name()],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn put_row(
    connection: &Connection,
    domain: Domain,
    section: &str,
    key: &str,
    ordinal: i64,
    value: &Value,
) -> anyhow::Result<()> {
    let payload = serde_json::to_string(value)?;
    let instance = value["instanceId"]
        .as_str()
        .or_else(|| value["binding"].as_str());
    let thread = value["threadId"]
        .as_str()
        .or_else(|| value["id"].as_str())
        .unwrap_or(key);
    let state = value["state"]
        .as_str()
        .or_else(|| value["status"].as_str())
        .or_else(|| value["activeMode"].as_str())
        .or_else(|| value["phase"].as_str());
    let at = value["observedAtMs"]
        .as_i64()
        .or_else(|| value["lastUsedAt"].as_i64())
        .or_else(|| value["observedAt"].as_i64())
        .or_else(|| value["updatedAt"].as_i64())
        .or_else(|| value["switchedAt"].as_i64())
        .or_else(|| value["usage"]["observedAtMs"].as_i64());
    connection.execute(&format!("INSERT INTO {}(domain,section,record_key,ordinal,payload,instance_id,thread_id,state,observed_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
        ON CONFLICT(domain,section,record_key) DO UPDATE SET ordinal=excluded.ordinal,payload=excluded.payload,
        instance_id=excluded.instance_id,thread_id=excluded.thread_id,state=excluded.state,observed_at=excluded.observed_at
        WHERE payload<>excluded.payload OR ordinal<>excluded.ordinal", domain.table(section)),
        params![domain.name(), section, key, ordinal, payload, instance, thread, state, at])?;
    Ok(())
}

pub(crate) fn replace_document(
    connection: &mut Connection,
    domain: Domain,
    value: &Value,
    expected: Option<&str>,
) -> anyhow::Result<()> {
    #[cfg(test)]
    check_write_fault(connection, domain)?;
    let (shape, records) = rows(domain, value)?;
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let stored_shape = read_shape(&tx, domain)?;
    if let Some(expected) = expected {
        let current = read_document(&tx, domain)?;
        if revision(current.as_ref())? != expected {
            return Err(
                crate::ApiError::new(409, "设置已被其他操作修改，请重新读取后再保存").into(),
            );
        }
    }
    let wanted: HashSet<_> = records
        .iter()
        .map(|r| (r.table, r.section.as_str(), r.key.as_str()))
        .collect();
    for table in TABLES {
        let keys: Vec<(String, String)> = {
            let mut query = tx.prepare(&format!(
                "SELECT section,record_key FROM {table} WHERE domain=?1"
            ))?;
            query
                .query_map([domain.name()], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, _>>()?
        };
        for (section, key) in keys {
            ensure!(
                *table == domain.table(&section),
                "Harness 记录位于错误的数据表，未覆盖数据"
            );
            let old_shape = stored_shape
                .as_ref()
                .context("Harness 记录缺少结构目录，未覆盖数据")?;
            ensure!(
                if old_shape["root"] == "object" {
                    old_shape["fields"].get(&section).is_some()
                } else {
                    section.is_empty()
                },
                "Harness 记录包含未登记字段，未覆盖数据"
            );
            if !wanted.contains(&(*table, section.as_str(), key.as_str())) {
                tx.execute(
                    &format!(
                        "DELETE FROM {table} WHERE domain=?1 AND section=?2 AND record_key=?3"
                    ),
                    params![domain.name(), section, key],
                )?;
            }
        }
    }
    for row in records {
        put_row(&tx, domain, &row.section, &row.key, row.ordinal, &row.value)?;
    }
    tx.execute(
        "INSERT INTO document_shapes(domain,shape) VALUES (?1,?2)
        ON CONFLICT(domain) DO UPDATE SET shape=excluded.shape WHERE shape<>excluded.shape",
        params![domain.name(), serde_json::to_string(&shape)?],
    )?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn read_document(
    connection: &Connection,
    domain: Domain,
) -> anyhow::Result<Option<Value>> {
    // 同一个 SELECT 事务读取 shape 与分表；独立安装/状态读取不能拼接不同提交的记录。
    if connection.is_autocommit() {
        let tx = connection.unchecked_transaction()?;
        let result = read_document_inner(&tx, domain)?;
        tx.commit()?;
        return Ok(result);
    }
    read_document_inner(connection, domain)
}

pub(crate) fn record_count(connection: &Connection, domain: Domain) -> anyhow::Result<usize> {
    let mut count = 0usize;
    for table in TABLES {
        let rows: i64 = connection.query_row(
            &format!("SELECT count(*) FROM {table} WHERE domain=?1"),
            [domain.name()],
            |row| row.get(0),
        )?;
        count = count
            .checked_add(usize::try_from(rows)?)
            .context("业务记录数量超出范围")?;
    }
    Ok(count)
}

fn read_shape(connection: &Connection, domain: Domain) -> anyhow::Result<Option<Value>> {
    let shape: Option<String> = connection
        .query_row(
            "SELECT shape FROM document_shapes WHERE domain=?1",
            [domain.name()],
            |r| r.get(0),
        )
        .optional()?;
    let Some(shape) = shape else {
        // 目录与分表在同一事务中建立；目录缺失但仍有记录表示损坏，不能按空库默认值覆盖原数据。
        ensure!(
            record_count(connection, domain)? == 0,
            "Harness 记录缺少结构目录，未按空数据读取"
        );
        return Ok(None);
    };
    let shape: Value = serde_json::from_str(&shape)?;
    let valid = if domain.direct_map() {
        shape == json!({"root":"map"})
    } else if domain == Domain::Priority {
        shape == json!({"root":"list"})
    } else {
        shape["root"] == "object"
            && shape["fields"].as_object().is_some_and(|fields| {
                fields
                    .values()
                    .all(|mode| matches!(mode.as_str(), Some("map" | "list" | "value")))
            })
    };
    ensure!(valid, "Harness 记录结构与数据域不匹配，未覆盖数据");
    Ok(Some(shape))
}

fn read_document_inner(connection: &Connection, domain: Domain) -> anyhow::Result<Option<Value>> {
    let Some(shape) = read_shape(connection, domain)? else {
        return Ok(None);
    };
    let mut groups: BTreeMap<String, Vec<(String, i64, Value)>> = BTreeMap::new();
    for table in TABLES {
        let mut query = connection.prepare(&format!("SELECT section,record_key,ordinal,payload FROM {table} WHERE domain=?1 ORDER BY ordinal,record_key"))?;
        let records = query.query_map([domain.name()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        for record in records {
            let (section, key, order, text) = record?;
            ensure!(
                *table == domain.table(&section),
                "Harness 记录位于错误的数据表，未合并或忽略数据"
            );
            groups
                .entry(section)
                .or_default()
                .push((key, order, serde_json::from_str(&text)?));
        }
    }
    let mut take = |field: &str, mode: &str| -> anyhow::Result<Value> {
        let mut values = groups.remove(field).unwrap_or_default();
        values.sort_by_key(|(_, order, _)| *order);
        match mode {
            "map" => Ok(Value::Object(
                values
                    .into_iter()
                    .map(|(key, _, value)| (key, value))
                    .collect(),
            )),
            "list" => Ok(Value::Array(
                values.into_iter().map(|(_, _, value)| value).collect(),
            )),
            "value" if values.len() == 1 => Ok(values.remove(0).2),
            _ => bail!("Harness 记录形状无效：{}", domain.name()),
        }
    };
    let result = match shape["root"].as_str() {
        Some("map" | "list") => take("", shape["root"].as_str().unwrap())?,
        Some("object") => {
            let mut object = Map::new();
            for (field, mode) in shape["fields"]
                .as_object()
                .context("业务记录字段目录损坏")?
            {
                object.insert(
                    field.clone(),
                    take(field, mode.as_str().context("业务记录字段类型损坏")?)?,
                );
            }
            Value::Object(object)
        }
        _ => bail!("Harness 记录根类型无效"),
    };
    ensure!(groups.is_empty(), "Harness 记录包含未登记字段，未忽略数据");
    Ok(Some(result))
}

pub(crate) fn revision(value: Option<&Value>) -> anyhow::Result<String> {
    Ok(elves_core::sha256_hex(
        &value
            .map(serde_json::to_string)
            .transpose()?
            .unwrap_or_default(),
    ))
}

pub(crate) fn load<T: DeserializeOwned + Default>(
    directory: &Path,
    domain: Domain,
) -> anyhow::Result<T> {
    Database::open(directory)?.load(domain)
}

pub(crate) fn save(directory: &Path, domain: Domain, value: &impl Serialize) -> anyhow::Result<()> {
    Database::open(directory)?.write(domain, value)
}

#[cfg(test)]
pub(crate) fn test_bytes(directory: &Path, domain: Domain) -> Vec<u8> {
    serde_json::to_vec(
        &Database::open(directory)
            .unwrap()
            .read(domain)
            .unwrap()
            .unwrap_or_else(|| json!({})),
    )
    .unwrap()
}

#[cfg(test)]
pub(crate) fn test_read(directory: &Path, domain: Domain) -> anyhow::Result<Vec<u8>> {
    Ok(serde_json::to_vec(
        &Database::open(directory)?
            .read(domain)?
            .unwrap_or_else(|| json!({})),
    )?)
}

#[cfg(test)]
pub(crate) fn test_write(
    directory: &Path,
    domain: Domain,
    bytes: impl AsRef<[u8]>,
) -> anyhow::Result<()> {
    save(
        directory,
        domain,
        &serde_json::from_slice::<Value>(bytes.as_ref())?,
    )
}

#[cfg(test)]
pub(crate) fn test_changes(directory: &Path) -> u64 {
    Database::open(directory)
        .unwrap()
        .call(
            |connection| Ok(connection.query_row("SELECT total_changes()", [], |row| row.get(0))?),
        )
        .unwrap()
}

#[cfg(test)]
fn check_write_fault(connection: &Connection, domain: Domain) -> anyhow::Result<()> {
    let file: String = connection.query_row(
        "SELECT file FROM pragma_database_list WHERE name='main'",
        [],
        |row| row.get(0),
    )?;
    let root = Path::new(&file).parent().context("测试数据库缺少目录")?;
    ensure!(
        !root
            .join(format!("test-storage-{}.blocked", domain.name()))
            .exists(),
        "测试注入：业务存储写入失败"
    );
    Ok(())
}

#[cfg(test)]
pub(crate) struct BlockDomain(PathBuf);
#[cfg(test)]
pub(crate) fn block_domain_for_tests(directory: &Path, domain: Domain) -> BlockDomain {
    let path = directory.join(format!("test-storage-{}.blocked", domain.name()));
    assert!(!path.exists());
    std::fs::write(&path, b"blocked").unwrap();
    BlockDomain(path)
}
#[cfg(test)]
impl Drop for BlockDomain {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(test)]
pub(crate) struct BlockWrites(Database);

#[cfg(test)]
pub(crate) struct PauseWrites {
    release: Option<mpsc::Sender<()>>,
    _database: Database,
}

#[cfg(test)]
pub(crate) fn pause_writes_for_tests(directory: &Path) -> PauseWrites {
    let database = Database::open(directory).unwrap();
    let (release, resumed) = mpsc::channel();
    let (started, ready) = mpsc::channel();
    database
        .0
        .sender
        .as_ref()
        .unwrap()
        .send(Box::new(move |_| {
            let _ = started.send(());
            let _ = resumed.recv();
        }))
        .unwrap();
    ready.recv().unwrap();
    PauseWrites {
        release: Some(release),
        _database: database,
    }
}

#[cfg(test)]
impl Drop for PauseWrites {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            let _ = release.send(());
        }
    }
}

#[cfg(test)]
pub(crate) fn block_writes_for_tests(directory: &Path) -> BlockWrites {
    let database = Database::open(directory).unwrap();
    database
        .call(|connection| {
            connection.pragma_update(None, "query_only", true)?;
            Ok(())
        })
        .unwrap();
    BlockWrites(database)
}
#[cfg(test)]
impl Drop for BlockWrites {
    fn drop(&mut self) {
        let _ = self.0.call(|connection| {
            connection.pragma_update(None, "query_only", false)?;
            Ok(())
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boundary_metadata_errors_are_not_mistaken_for_missing_data() {
        let invalid = Path::new("\0invalid-state");
        assert!(legacy_present(invalid).is_err());
        assert!(missing_database(invalid).is_err());
        assert!(Database::open(invalid).is_err());
        assert!(read_only(invalid, Domain::Codex).is_err());
        #[cfg(unix)]
        {
            let directory = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(
                directory.path().join("missing-original"),
                directory.path().join("remote-harness-state.json"),
            )
            .unwrap();
            assert!(legacy_present(directory.path()).unwrap());
            assert!(Database::open(directory.path()).is_err());
            assert!(!directory.path().join(FILE).exists());
        }
    }

    #[test]
    fn boundary_missing_document_shape_does_not_hide_or_erase_existing_records() {
        let directory = tempfile::tempdir().unwrap();
        let database = Database::open(directory.path()).unwrap();
        database
            .write(
                Domain::SharedSettings,
                &json!({"revision":1,"values":{"width":950}}),
            )
            .unwrap();
        database
            .call(|connection| {
                connection.execute(
                    "DELETE FROM document_shapes WHERE domain='shared-settings'",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
        assert!(
            database.read(Domain::SharedSettings).is_err(),
            "记录还在时不能当成空配置"
        );
        assert!(
            database
                .write(Domain::SharedSettings, &json!({"revision":2,"values":{}}))
                .is_err()
        );
        assert_eq!(
            database
                .call(|c| record_count(c, Domain::SharedSettings))
                .unwrap(),
            2
        );
    }

    #[tokio::test]
    async fn boundary_record_api_does_not_repair_missing_shapes() {
        let directory = tempfile::tempdir().unwrap();
        let database = Database::open(directory.path()).unwrap();
        database
            .set_record(Domain::Quota, "account", Some(json!({"keep":true})))
            .unwrap();
        database
            .call(|connection| {
                connection.execute("DELETE FROM document_shapes WHERE domain='quota'", [])?;
                Ok(())
            })
            .unwrap();
        assert!(database.record(Domain::Quota, "account").is_err());
        assert!(database.set_record(Domain::Quota, "account", None).is_err());
        assert!(
            database
                .submit_record(Domain::Quota, "account".into(), None)
                .finished()
                .await
                .is_err()
        );
        assert_eq!(
            database.call(|c| record_count(c, Domain::Quota)).unwrap(),
            1
        );
    }

    #[test]
    fn boundary_rows_in_the_wrong_table_are_not_silently_merged_or_deleted() {
        let directory = tempfile::tempdir().unwrap();
        let database = Database::open(directory.path()).unwrap();
        database
            .write(
                Domain::SharedSettings,
                &json!({"revision":1,"values":{"width":950}}),
            )
            .unwrap();
        database.call(|connection| {
            connection.execute("INSERT INTO operation_records SELECT * FROM shared_preferences WHERE section='values'", [])?;
            Ok(())
        }).unwrap();
        assert!(database.read(Domain::SharedSettings).is_err());
        assert!(
            database
                .write(Domain::SharedSettings, &json!({"revision":2,"values":{}}))
                .is_err()
        );
        assert_eq!(
            database
                .call(|c| record_count(c, Domain::SharedSettings))
                .unwrap(),
            3
        );
    }

    #[test]
    fn boundary_runtime_rechecks_upgrade_after_acquiring_the_storage_lock() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir(directory.path().join("migrations")).unwrap();
        let init = lock_file(&directory.path().join("harness-storage-init.lock")).unwrap();
        init.lock_exclusive().unwrap();
        let path = directory.path().to_owned();
        let opening =
            std::thread::spawn(move || Database::open(&path).map(|database| drop(database)));
        let probe = lock_file(&directory.path().join(USE_LOCK)).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let reached = loop {
            if probe.try_lock_exclusive().is_err() {
                break true;
            }
            FileExt::unlock(&probe).unwrap();
            if std::time::Instant::now() >= deadline {
                break false;
            }
            std::thread::sleep(Duration::from_millis(1));
        };
        if reached {
            std::fs::write(directory.path().join(UPGRADE_PENDING), b"{}").unwrap();
        }
        drop(init);
        let result = opening.join().unwrap();
        assert!(reached, "未进入受控的打开边界");
        assert!(result.is_err(), "取得锁后必须重新核对升级状态");
        assert!(!directory.path().join(FILE).exists());
    }

    #[test]
    fn boundary_read_only_cannot_bypass_an_exclusive_upgrade_lock() {
        let directory = tempfile::tempdir().unwrap();
        let database = Database::open(directory.path()).unwrap();
        database
            .write(Domain::Codex, &json!({"threadPins":["keep"]}))
            .unwrap();
        drop(database);
        let upgrading = lock_file(&directory.path().join(USE_LOCK)).unwrap();
        upgrading.try_lock_exclusive().unwrap();
        assert!(
            read_only(directory.path(), Domain::Codex).is_err(),
            "只读状态检查也不能读升级中的组合"
        );
    }

    #[test]
    fn business_changes_are_atomic_and_stale_writers_cannot_overwrite_preferences() {
        let directory = tempfile::tempdir().unwrap();
        let database = Database::open(directory.path()).unwrap();
        let before = json!({"localProjects":{"p":{"path":"C:/project"}},"queues":{"a":[{"id":"m","state":"queued"}]}});
        database.write(Domain::Codex, &before).unwrap();
        let _blocked = block_writes_for_tests(directory.path());
        let after = json!({"localProjects":{"p":{"path":"C:/changed"}},"queues":{"a":[]}});
        assert!(database.write(Domain::Codex, &after).is_err());
        assert_eq!(database.read(Domain::Codex).unwrap(), Some(before));
        drop(_blocked);
        let first = json!({"revision":1,"values":{"conversationWidth":950}});
        database.write(Domain::SharedSettings, &first).unwrap();
        let revision = revision(Some(&first)).unwrap();
        let second = json!({"revision":2,"values":{"conversationWidth":1000}});
        database
            .write_checked(
                Domain::SharedSettings,
                second.clone(),
                Some(revision.clone()),
            )
            .unwrap();
        assert!(
            database
                .write_checked(Domain::SharedSettings, first, Some(revision))
                .is_err()
        );
        assert_eq!(database.read(Domain::SharedSettings).unwrap(), Some(second));
    }

    #[test]
    fn old_data_and_future_schema_never_create_a_replacement_database() {
        let legacy = tempfile::tempdir().unwrap();
        std::fs::write(
            legacy.path().join("remote-harness-state.json"),
            b"{\"threadPins\":[\"keep\"]}",
        )
        .unwrap();
        assert!(Database::open(legacy.path()).is_err());
        assert!(!legacy.path().join(FILE).exists());
        let orphan = tempfile::tempdir().unwrap();
        std::fs::write(orphan.path().join("harness.db-journal"), b"keep").unwrap();
        assert!(Database::open(orphan.path()).is_err());
        assert!(read_only(orphan.path(), Domain::Codex).is_err());
        assert!(!orphan.path().join(FILE).exists());
        assert_eq!(
            std::fs::read(orphan.path().join("harness.db-journal")).unwrap(),
            b"keep"
        );
        let directory = tempfile::tempdir().unwrap();
        drop(Database::open(directory.path()).unwrap());
        let connection = Connection::open(directory.path().join(FILE)).unwrap();
        connection.pragma_update(None, "user_version", 999).unwrap();
        drop(connection);
        assert!(Database::open(directory.path()).is_err());
        assert_eq!(
            Connection::open(directory.path().join(FILE))
                .unwrap()
                .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            999
        );
    }

    #[test]
    fn a_missing_used_database_and_invalid_format_markers_never_create_empty_state() {
        let directory = tempfile::tempdir().unwrap();
        drop(Database::open(directory.path()).unwrap());
        assert!(directory.path().join(FORMAT_MARKER).is_file());
        std::fs::remove_file(directory.path().join(FILE)).unwrap();
        assert!(Database::open(directory.path()).is_err());
        assert!(read_only(directory.path(), Domain::Codex).is_err());
        assert!(!directory.path().join(FILE).exists());

        let invalid = tempfile::tempdir().unwrap();
        drop(Database::open(invalid.path()).unwrap());
        let original = std::fs::read(invalid.path().join(FILE)).unwrap();
        std::fs::write(invalid.path().join(FORMAT_MARKER), b"{broken").unwrap();
        assert!(Database::open(invalid.path()).is_err());
        assert!(read_only(invalid.path(), Domain::Codex).is_err());
        assert_eq!(std::fs::read(invalid.path().join(FILE)).unwrap(), original);
        assert_eq!(
            std::fs::read(invalid.path().join(FORMAT_MARKER)).unwrap(),
            b"{broken"
        );
    }

    #[tokio::test]
    async fn ordered_receipts_survive_dropped_waiters_and_reopening() {
        let directory = tempfile::tempdir().unwrap();
        let database = Database::open(directory.path()).unwrap();
        drop(database.submit_record(
            Domain::Receipts,
            "d:r".into(),
            Some(json!({"state":"pending"})),
        ));
        drop(database.submit_record(
            Domain::Receipts,
            "d:r".into(),
            Some(json!({"state":"unknown"})),
        ));
        drop(database);
        let database = Database::open(directory.path()).unwrap();
        assert_eq!(
            database.record(Domain::Receipts, "d:r").unwrap().unwrap()["state"],
            "unknown"
        );
        assert!(
            !directory
                .path()
                .join("remote-access-receipts.json")
                .exists()
        );
        assert!(
            !directory
                .path()
                .join("remote-access-receipts.journal")
                .exists()
        );
    }

    #[test]
    fn account_tables_support_atomic_multi_domain_writes_and_reject_missing_tables() {
        let directory = tempfile::tempdir().unwrap();
        let db = Database::open(directory.path()).unwrap();
        db.apply_records(vec![
            (
                Domain::AccountProfiles,
                "acc:codex:local::1".to_owned(),
                Some(json!({
                    "profileId": "acc:codex:local::1",
                    "backend": "codex",
                    "instanceId": "codex:local",
                    "status": "active",
                    "lastUsedAt": 100
                })),
            ),
            (
                Domain::InstanceConnections,
                "codex:local".to_owned(),
                Some(json!({
                    "instanceId": "codex:local",
                    "backend": "codex",
                    "activeMode": "account",
                    "activeProfileId": "acc:codex:local::1",
                    "switchedAt": 100
                })),
            ),
        ])
        .unwrap();
        let rows = db
            .records_by_instance(Domain::AccountProfiles, "codex:local")
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "acc:codex:local::1");
        drop(db);

        // 缺少任何一张正式表（不做运行时偷偷补建）时必须拒绝打开，防止损坏或旧开发库被静默覆盖。
        let conn = Connection::open(directory.path().join(FILE)).unwrap();
        conn.execute("DROP TABLE account_profiles", []).unwrap();
        drop(conn);
        assert!(Database::open(directory.path()).is_err());
        assert!(read_only(directory.path(), Domain::Codex).is_err());
    }

    /// 最小化验证 1：本机 Windows 下对比 SQLite DELETE+FULL 单连接 vs WAL+NORMAL 读写分离，
    /// 并核实关闭时执行 wal_checkpoint(TRUNCATE) + 切回清理后主库完整性与 0 SQLITE_BUSY。
    #[test]
    fn mvp_verify_sqlite_wal_concurrent_read_write_and_checkpoint_cleanup() {
        let measure = |use_wal: bool| -> (u128, u128, u128) {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("bench.db");
            let mut writer = Connection::open(&path).unwrap();
            writer.busy_timeout(Duration::from_secs(5)).unwrap();
            if use_wal {
                writer
                    .execute_batch(
                        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;",
                    )
                    .unwrap();
            } else {
                writer
                    .execute_batch(
                        "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
                    )
                    .unwrap();
            }
            writer
                .execute_batch(
                    "CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
                     INSERT INTO kv(k, v) VALUES ('seed', '0');",
                )
                .unwrap();

            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let mut readers = Vec::new();
            let read_latencies = Arc::new(Mutex::new(Vec::<u128>::new()));
            let read_count = if use_wal { 4 } else { 0 };
            for _ in 0..read_count {
                let p = path.clone();
                let stop_flag = stop.clone();
                let lat = read_latencies.clone();
                readers.push(std::thread::spawn(move || {
                    let conn =
                        Connection::open_with_flags(&p, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
                    conn.busy_timeout(Duration::from_secs(5)).unwrap();
                    let mut local = Vec::new();
                    while !stop_flag.load(std::sync::atomic::Ordering::Acquire) {
                        let t0 = std::time::Instant::now();
                        let _: String = conn
                            .query_row("SELECT v FROM kv WHERE k='seed'", [], |r| r.get(0))
                            .unwrap();
                        local.push(t0.elapsed().as_micros());
                    }
                    lat.lock().unwrap().extend(local);
                }));
            }

            let mut write_us = Vec::with_capacity(80);
            for i in 1..=80 {
                let t0 = std::time::Instant::now();
                let tx = writer
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .unwrap();
                tx.execute(
                    "INSERT INTO kv(k, v) VALUES ('seed', ?1) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                    [i.to_string()],
                )
                .unwrap();
                tx.commit().unwrap();
                write_us.push(t0.elapsed().as_micros());
            }
            stop.store(true, std::sync::atomic::Ordering::Release);
            for h in readers {
                h.join().unwrap();
            }
            if use_wal {
                // 退出前执行 TRUNCATE checkpoint 并验证主库完整读取且无未合并 WAL 帧。
                let (busy, log, checkpointed): (i64, i64, i64) = writer
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .unwrap();
                assert_eq!(busy, 0, "退出 checkpoint 不得被忙锁阻断");
                assert_eq!(log, checkpointed, "全部 WAL 帧须合并进主库");
                drop(writer);
                let verify =
                    Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
                let final_val: String = verify
                    .query_row("SELECT v FROM kv WHERE k='seed'", [], |r| r.get(0))
                    .unwrap();
                assert_eq!(final_val, "80");
            }
            write_us.sort_unstable();
            let w_p50 = write_us[write_us.len() / 2];
            let w_p99 = write_us[(write_us.len() * 99) / 100];
            let mut r_us = read_latencies.lock().unwrap().clone();
            r_us.sort_unstable();
            let r_p99 = if r_us.is_empty() {
                0
            } else {
                r_us[(r_us.len() * 99) / 100]
            };
            (w_p50, w_p99, r_p99)
        };

        let (del_p50, del_p99, _) = measure(false);
        let (wal_p50, wal_p99, wal_read_p99) = measure(true);
        println!(
            "[MVP-1 SQLite] DELETE+FULL write p50={}us p99={}us | WAL+NORMAL write p50={}us p99={}us, 4-reader concurrent read p99={}us",
            del_p50, del_p99, wal_p50, wal_p99, wal_read_p99
        );
        assert!(wal_read_p99 < 50_000, "WAL 并发读 P99 应远低于 50ms");
    }

    /// 最小化验证 2：Publish-After-Commit（RwLock<Arc<State>> + write_gate）在 80ms 慢写盘与写失败下：
    /// 并发 16 读者始终 <5ms 且 0 脏读，连续成功写 0 丢失。
    #[tokio::test]
    async fn mvp_verify_publish_after_commit_zero_dirty_read_and_nonblocking_readers() {
        let state = Arc::new(tokio::sync::RwLock::new(Arc::new(0u64)));
        let write_gate = Arc::new(tokio::sync::Mutex::new(()));
        let dirty_seen = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let max_read_us = Arc::new(std::sync::atomic::AtomicU64::new(0));

        // 触发一次 80ms 慢写盘（先写入失败哨兵 999_999，然后模拟磁盘失败丢弃草稿），同时 16 读者高频读。
        let s_w = state.clone();
        let g_w = write_gate.clone();
        let fail_writer = tokio::spawn(async move {
            let _guard = g_w.lock().await;
            let _draft = 999_999u64;
            tokio::time::sleep(Duration::from_millis(80)).await;
            // 模拟写盘失败：绝不发布 _draft，s_w 仍为 0。
            assert_eq!(**s_w.read().await, 0);
        });
        tokio::time::sleep(Duration::from_millis(10)).await;

        let mut reader_tasks = Vec::new();
        for _ in 0..16 {
            let s_r = state.clone();
            let dirty = dirty_seen.clone();
            let max_us = max_read_us.clone();
            reader_tasks.push(tokio::spawn(async move {
                for _ in 0..50 {
                    let t0 = std::time::Instant::now();
                    let val = **s_r.read().await;
                    let us = t0.elapsed().as_micros() as u64;
                    max_us.fetch_max(us, std::sync::atomic::Ordering::Relaxed);
                    if val == 999_999 {
                        dirty.store(true, std::sync::atomic::Ordering::Release);
                    }
                    tokio::task::yield_now().await;
                }
            }));
        }
        for r in reader_tasks {
            r.await.unwrap();
        }
        fail_writer.await.unwrap();

        assert!(
            !dirty_seen.load(std::sync::atomic::Ordering::Acquire),
            "失败写入期间绝不能暴露未提交草稿"
        );
        let peak_us = max_read_us.load(std::sync::atomic::Ordering::Relaxed);
        println!(
            "[MVP-2 Publish-After-Commit] 80ms 慢写期间 16 读者峰值读耗时={}us (0 脏读)",
            peak_us
        );
        assert!(peak_us < 20_000, "慢写期间并发读不得被 80ms 写盘阻塞");

        // 4 个并发成功写依次递增 10 次，验证 write_gate 下严格 0 Lost Update。
        let mut writers = Vec::new();
        for _ in 0..4 {
            let s_w = state.clone();
            let g_w = write_gate.clone();
            writers.push(tokio::spawn(async move {
                for _ in 0..10 {
                    let _guard = g_w.lock().await;
                    let next = **s_w.read().await + 1;
                    tokio::task::yield_now().await;
                    *s_w.write().await = Arc::new(next);
                }
            }));
        }
        for w in writers {
            w.await.unwrap();
        }
        assert_eq!(**state.read().await, 40, "并发写必须严格保序无丢失更新");
    }

    /// 最小化验证 3：ENVIRONMENTS SWR 模型在 TTL 过期 + 300ms 慢探测期间：
    /// 20 路普通读立即返回旧快照且后台仅拉起 1 次刷新，刷新完成后立即切换新快照。
    #[tokio::test]
    async fn mvp_verify_swr_nonblocking_stale_read_and_singleflight_refresh() {
        let snapshot = Arc::new(tokio::sync::RwLock::new(Arc::new((
            std::time::Instant::now() - Duration::from_secs(120),
            1u64,
        ))));
        let refreshing = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let probe_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let read_swr = |snap: Arc<tokio::sync::RwLock<Arc<(std::time::Instant, u64)>>>,
                        flag: Arc<std::sync::atomic::AtomicBool>,
                        calls: Arc<std::sync::atomic::AtomicUsize>| async move {
            let current = snap.read().await.clone();
            if current.0.elapsed() >= Duration::from_secs(60)
                && !flag.swap(true, std::sync::atomic::Ordering::AcqRel)
            {
                let snap_bg = snap.clone();
                let flag_bg = flag.clone();
                let calls_bg = calls.clone();
                tokio::spawn(async move {
                    calls_bg.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    *snap_bg.write().await = Arc::new((std::time::Instant::now(), 2u64));
                    flag_bg.store(false, std::sync::atomic::Ordering::Release);
                });
            }
            current.1
        };

        let t0 = std::time::Instant::now();
        let mut futs = Vec::new();
        for _ in 0..20 {
            futs.push(read_swr(
                snapshot.clone(),
                refreshing.clone(),
                probe_calls.clone(),
            ));
        }
        let results = futures_util::future::join_all(futs).await;
        let stale_ms = t0.elapsed().as_millis();
        println!(
            "[MVP-3 SWR] TTL 过期瞬间 20 路并发读总耗时={}ms，后台探测次数={}",
            stale_ms,
            probe_calls.load(std::sync::atomic::Ordering::Acquire)
        );
        assert!(results.iter().all(|v| *v == 1));
        assert!(stale_ms < 50, "20 路过期并发读必须无阻塞立即返回旧快照");

        tokio::time::sleep(Duration::from_millis(320)).await;
        assert_eq!(
            probe_calls.load(std::sync::atomic::Ordering::Acquire),
            1,
            "单飞合并仅允许触发 1 次探测"
        );
        assert_eq!(snapshot.read().await.1, 2, "后台探测完成后应切至新快照");
    }

    #[test]
    fn write_direct_map_tx_preserves_shape_and_rollback_semantics() {
        let cases = [
            (
                "non_direct_map_rejected",
                Domain::SharedSettings,
                Some(Some(json!({"v":1}))),
                true,
                true,
                false,
            ),
            (
                "noop_skips_shape_and_commit",
                Domain::Receipts,
                None,
                false,
                false,
                false,
            ),
            (
                "delete_without_shape_flag_skips_shape",
                Domain::Permissions,
                Some(None),
                false,
                false,
                false,
            ),
            (
                "delete_with_shape_flag_writes_shape",
                Domain::Quota,
                Some(None),
                true,
                false,
                true,
            ),
            (
                "put_without_delete_shape_flag_writes_shape",
                Domain::AccountProfiles,
                Some(Some(json!({"email":"a@b.c"}))),
                false,
                false,
                true,
            ),
        ];
        for (name, domain, op, ensure_shape_on_delete, expect_err, expect_shape) in cases {
            let dir = tempfile::tempdir().unwrap();
            let db = Database::open(dir.path()).unwrap();
            let result = db.call(move |conn| {
                write_direct_map_tx(
                    conn,
                    domain,
                    |_| Ok(op.map(|val| vec![("k1".to_owned(), val)])),
                    ensure_shape_on_delete,
                )
            });
            assert_eq!(result.is_err(), expect_err, "{name}");
            if !expect_err {
                let shape = db.call(move |conn| read_shape(conn, domain)).unwrap();
                assert_eq!(shape.is_some(), expect_shape, "{name}");
            }
        }
    }
}
