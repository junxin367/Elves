//! 实例模型目录统一协调与持久化缓存层（L1 内存 + L2 磁盘回退 + SWR + 原子失效 + RAII 单飞）。
//!
//! 设计约束：
//! - 严格按 `instanceId` 隔离，绝不跨实例共享，不保存任何登录凭据或密钥；
//! - 仅持久化所属本机/WSL 原生 CLI 采集的规范化模型目录（不含 `hiddenModelIds` / `apiModels` 等展示叠加层），
//!   读取时由各后端实时叠加最新实例展示设置；
//! - 保留原始采集时间 `collectedAtMs`，L2→L1 回填按原始剩余新鲜期计算 `fresh_until`，绝不通过重读或重启延长有效期；
//! - 超过 7 天（`PERSISTENT_MAX_AGE_MS`）或格式损坏的记录自动视为无缓存；
//! - 软失效（`soft_invalidate`）与硬驱逐（`hard_invalidate`）均在 L1 锁内递增 `epoch` 并向 SQLite 单写线程
//!   投递非阻塞 FIFO 事务，彻底消除跨 `.await` TOCTOU 及在异步互斥锁内同步阻塞 Tokio worker 的风险。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::storage::{Database, Domain};

pub(crate) const CACHE_VERSION: u32 = 1;
pub(crate) const PERSISTENT_MAX_AGE_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORD_BYTES: usize = 256 * 1024;
const MAX_FUTURE_SKEW_MS: u64 = 5 * 60 * 1000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistedModelCatalog {
    pub(crate) version: u32,
    pub(crate) instance_id: String,
    pub(crate) backend: String,
    pub(crate) collected_at_ms: u64,
    #[serde(default)]
    pub(crate) stale: bool,
    pub(crate) models: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) tier: Option<Value>,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub(crate) agent_info: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) supports_session_fork: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) supports_side_threads: Option<bool>,
    /// OPT-061：按实例持久化内置斜杠命令快照与原生 `/goal` 能力，向后兼容旧版磁盘记录。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) commands: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) supports_native_goal: Option<bool>,
    /// OPT-061（复验 #2）：独立记录内置命令快照的真实采集时间戳，防止仅更新模型目录继承旧盘命令时
    /// 被新的 `collected_at_ms` 洗白为新鲜态并跳过后台 SWR 刷新（向后兼容旧盘：缺失时回退 `collected_at_ms`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) commands_collected_at_ms: Option<u64>,
    /// OPT-061：不可逆 64 位账号范围指纹（绝不存明文邮箱），用于换号时立即隔离旧账号命令快照。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) account_scope_hash: Option<u64>,
    /// 仅运行期落盘控制标记（不序列化）：`force=true` 强刷且本次未拿到有效命令帧时禁止继承旧盘 `prev.commands`。
    #[serde(skip)]
    pub(crate) skip_command_inheritance: bool,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PersistedCatalogExtras {
    pub(crate) tier: Option<Value>,
    pub(crate) agent_info: Value,
    pub(crate) supports_session_fork: Option<bool>,
    pub(crate) supports_side_threads: Option<bool>,
}

impl PersistedModelCatalog {
    /// 从新鲜采集的模型目录 JSON 构造持久化记录；当 `models["data"]` 非数组或为空时返回 `None`。
    pub(crate) fn from_fresh_models(
        instance_id: &str,
        backend: &str,
        models: &Value,
        extras: PersistedCatalogExtras,
    ) -> Option<Self> {
        models["data"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
            .then(|| Self {
                version: CACHE_VERSION,
                instance_id: instance_id.to_owned(),
                backend: backend.to_owned(),
                collected_at_ms: elves_core::now_ms(),
                stale: false,
                models: models.clone(),
                tier: extras.tier,
                agent_info: extras.agent_info,
                supports_session_fork: extras.supports_session_fork,
                supports_side_threads: extras.supports_side_threads,
                commands: Vec::new(),
                supports_native_goal: None,
                commands_collected_at_ms: None,
                account_scope_hash: None,
                skip_command_inheritance: false,
            })
    }

    /// OPT-061（MUST-2）：显式禁止 `save` 继承旧盘 `prev.commands`（供 `force=true` 强刷命令帧超时场景使用）。
    pub(crate) fn without_command_inheritance(mut self) -> Self {
        self.skip_command_inheritance = true;
        self
    }

    /// OPT-061（H-4）：严格按“且”判定持久化内置命令快照是否完整可用（非空命令列表且明确观测到 `supports_native_goal`）。
    pub(crate) fn has_usable_commands(&self) -> bool {
        !self.commands.is_empty() && self.supports_native_goal.is_some()
    }

    /// OPT-061：附加不可逆账号范围指纹（仅更新模型目录时同样携带，供继承旧盘命令前核对是否换号）。
    pub(crate) fn with_account_scope_hash(mut self, account_scope_hash: Option<u64>) -> Self {
        self.account_scope_hash = account_scope_hash;
        self
    }

    /// OPT-061：附加同一次探测获取的实例级内置斜杠命令快照、原生 `/goal` 能力与账号范围指纹；
    /// 仅当命令非空且 `supports_native_goal.is_some()` 时写入，防止空帧或半截超时帧落盘污染。
    pub(crate) fn with_commands(
        mut self,
        commands: Vec<Value>,
        supports_native_goal: Option<bool>,
        account_scope_hash: Option<u64>,
    ) -> Self {
        self.account_scope_hash = account_scope_hash;
        if !commands.is_empty() && supports_native_goal.is_some() {
            self.commands = commands;
            self.supports_native_goal = supports_native_goal;
            self.commands_collected_at_ms = Some(self.collected_at_ms);
        } else {
            self.commands.clear();
            self.supports_native_goal = None;
            self.commands_collected_at_ms = None;
        }
        self
    }

    pub(crate) fn is_usable(&self, now_ms: u64) -> bool {
        if self.version != CACHE_VERSION {
            return false;
        }
        if self.collected_at_ms == 0
            || self.collected_at_ms > now_ms.saturating_add(MAX_FUTURE_SKEW_MS)
        {
            return false;
        }
        if now_ms.saturating_sub(self.collected_at_ms) >= PERSISTENT_MAX_AGE_MS {
            return false;
        }
        self.models["data"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
    }

    /// 计算该持久化记录相对于 `now_ms` 与 `fresh_ttl` 的精确剩余新鲜时长（已过期或软失效返回 `Duration::ZERO`）。
    pub(crate) fn remaining_fresh(&self, now_ms: u64, fresh_ttl: Duration) -> Duration {
        if self.stale || !self.is_usable(now_ms) {
            return Duration::ZERO;
        }
        let elapsed = Duration::from_millis(now_ms.saturating_sub(self.collected_at_ms));
        fresh_ttl.saturating_sub(elapsed)
    }

    /// OPT-061（复验 #2）：按内置命令独立的真实采集时间戳计算剩余新鲜时长，防止仅更新模型目录时把过期命令洗白。
    pub(crate) fn commands_remaining_fresh(&self, now_ms: u64, fresh_ttl: Duration) -> Duration {
        if self.stale || !self.has_usable_commands() || !self.is_usable(now_ms) {
            return Duration::ZERO;
        }
        let cmd_collected = self
            .commands_collected_at_ms
            .unwrap_or(self.collected_at_ms);
        if cmd_collected == 0 || cmd_collected > now_ms.saturating_add(MAX_FUTURE_SKEW_MS) {
            return Duration::ZERO;
        }
        let elapsed = Duration::from_millis(now_ms.saturating_sub(cmd_collected));
        fresh_ttl.saturating_sub(elapsed)
    }
}

/// 统一 RAII 后台单飞刷新守卫：任务完成、取消或 panic 时自动释放去重槽位，绝不永久锁死刷新。
pub(crate) struct CatalogRefreshGuard {
    inflight: Arc<StdMutex<HashSet<String>>>,
    key: String,
}

impl Drop for CatalogRefreshGuard {
    fn drop(&mut self) {
        self.inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
    }
}

/// 轻量非异步单飞刷新追踪器，供各后端模型目录与 SDK 目录后台刷新复用。
#[derive(Clone, Default)]
pub(crate) struct InflightRefreshTracker {
    inflight: Arc<StdMutex<HashSet<String>>>,
}

impl InflightRefreshTracker {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn try_acquire(&self, key: String) -> Option<CatalogRefreshGuard> {
        let mut set = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        if set.insert(key.clone()) {
            Some(CatalogRefreshGuard {
                inflight: self.inflight.clone(),
                key,
            })
        } else {
            None
        }
    }
}

#[derive(Clone)]
struct StoreEntry<T> {
    value: T,
    fresh_until: Instant,
    stale: bool,
}

impl<T> StoreEntry<T> {
    fn is_fresh(&self) -> bool {
        !self.stale && Instant::now() < self.fresh_until
    }
}

/// 后端实例模型目录统一三层 SWR 状态机：
/// 统一托管 L1 内存条目（含精确 `fresh_until` 与 `stale`）、单调失效 `epoch`、L2 SQLite 持久化读写及 RAII 单飞刷新，
/// 消除 Antigravity 与 Claude 各自手写多把锁与重复并发样板导致的状态漂移。
pub(crate) struct InstanceCatalogStore<T: Clone> {
    storage: Database,
    backend: &'static str,
    fresh_ttl: Duration,
    entries: AsyncMutex<HashMap<String, StoreEntry<T>>>,
    epoch: AtomicU64,
    refreshing: InflightRefreshTracker,
}

impl<T: Clone> InstanceCatalogStore<T> {
    pub(crate) fn new(storage: Database, backend: &'static str, fresh_ttl: Duration) -> Self {
        Self {
            storage,
            backend,
            fresh_ttl,
            entries: AsyncMutex::new(HashMap::new()),
            epoch: AtomicU64::new(0),
            refreshing: InflightRefreshTracker::new(),
        }
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    pub(crate) fn try_begin_refresh(&self, key: String) -> Option<CatalogRefreshGuard> {
        self.refreshing.try_acquire(key)
    }

    /// 读取 L1 中仍处于新鲜期的条目。
    pub(crate) async fn get_fresh(&self, key: &str) -> Option<T> {
        self.entries
            .lock()
            .await
            .get(key)
            .filter(|entry| entry.is_fresh())
            .map(|entry| entry.value.clone())
    }

    /// 读取 L1 中任意条目（含已过期或软失效条目），并返回 `(value, is_fresh)`。
    pub(crate) async fn get_any(&self, key: &str) -> Option<(T, bool)> {
        self.entries
            .lock()
            .await
            .get(key)
            .map(|entry| (entry.value.clone(), entry.is_fresh()))
    }

    /// 收集当前 L1 中全部新鲜条目的投影映射（供侧栏批量能力映射复用）。
    pub(crate) async fn collect_fresh_map<R>(
        &self,
        project: impl Fn(&T) -> R,
    ) -> HashMap<String, R> {
        self.entries
            .lock()
            .await
            .iter()
            .filter(|(_, entry)| entry.is_fresh())
            .map(|(k, entry)| (k.clone(), project(&entry.value)))
            .collect()
    }

    /// 收集当前 L1 中全部未标脏条目的投影映射（供侧栏与缓存核对当前 `agent_version`，涵盖自然过期但可 SWR 复用的条目）。
    pub(crate) async fn collect_non_stale_map<R>(
        &self,
        project: impl Fn(&T) -> R,
    ) -> HashMap<String, R> {
        self.entries
            .lock()
            .await
            .iter()
            .filter(|(_, entry)| !entry.stale)
            .map(|(k, entry)| (k.clone(), project(&entry.value)))
            .collect()
    }

    /// 在 L1 锁内原地微调某实例缓存中的派生字段（不影响新鲜度或持久化原始目录）。
    pub(crate) async fn mutate_in_place(&self, key: &str, f: impl FnOnce(&mut T)) {
        if let Some(entry) = self.entries.lock().await.get_mut(key) {
            f(&mut entry.value);
        }
    }

    /// 从 L2 SQLite 恢复指定实例的持久化目录，按原始 `collected_at_ms` 计算精确剩余新鲜期（绝不续命），
    /// 在持 L1 锁内复核 `epoch`：
    /// - 若读盘期间已发生软/硬失效（`epoch != start_epoch`），直接返回 `None` 绝不泄出旧盘数据；
    /// - 若期间并发探测已回填 L1，直接返回最新的 L1 条目避免旧盘遮蔽与多余后台刷新；
    /// - 否则回填 L1 并返回恢复结果。
    pub(crate) async fn restore_from_disk(
        &self,
        key: &str,
        decode: impl FnOnce(PersistedModelCatalog) -> T,
    ) -> Option<(T, bool)> {
        let start_epoch = self.epoch();
        let record = load(&self.storage, key, self.backend)?;
        let remaining = record.remaining_fresh(elves_core::now_ms(), self.fresh_ttl);
        let fresh = !remaining.is_zero();
        let value = decode(record);
        let now = Instant::now();
        let mut entries = self.entries.lock().await;
        if self.epoch.load(Ordering::Acquire) != start_epoch {
            return None;
        }
        if let Some(existing) = entries.get(key) {
            return Some((existing.value.clone(), existing.is_fresh()));
        }
        entries.insert(
            key.to_owned(),
            StoreEntry {
                value: value.clone(),
                fresh_until: now + remaining,
                stale: !fresh,
            },
        );
        Some((value, fresh))
    }

    /// 在持 L1 锁内复核 `expected_epoch` 后原子提交新鲜探测结果：同步更新 L1 并向 SQLite 投递非阻塞 FIFO 落盘。
    /// 若期间已发生软/硬失效则返回 `false`（丢弃陈旧结果，不污染 L1 与 L2）。
    pub(crate) async fn commit_fresh(
        &self,
        key: &str,
        expected_epoch: u64,
        value: T,
        encode: impl FnOnce(&T) -> Option<PersistedModelCatalog>,
    ) -> bool {
        self.commit_fresh_if(
            key,
            || self.epoch.load(Ordering::Acquire) == expected_epoch,
            value,
            encode,
        )
        .await
    }

    /// 仅当 L1 尚无该实例缓存且 `epoch` 一致时原子提交（用于活跃进程初始化回填，避免锁外判空 TOCTOU 覆盖更新缓存）。
    pub(crate) async fn commit_fresh_if_missing(
        &self,
        key: &str,
        expected_epoch: u64,
        value: T,
        encode: impl FnOnce(&T) -> Option<PersistedModelCatalog>,
    ) -> bool {
        let mut entries = self.entries.lock().await;
        if self.epoch.load(Ordering::Acquire) != expected_epoch || entries.contains_key(key) {
            return false;
        }
        if let Some(record) = encode(&value) {
            save(&self.storage, &record);
        }
        entries.insert(
            key.to_owned(),
            StoreEntry {
                value,
                fresh_until: Instant::now() + self.fresh_ttl,
                stale: false,
            },
        );
        true
    }

    /// 通用锁内条件提交：在持 L1 锁内由调用方复核自定义代次条件（如关联 `quota_version_epoch`）后原子写 L1 与 L2。
    pub(crate) async fn commit_fresh_if(
        &self,
        key: &str,
        guard: impl FnOnce() -> bool,
        value: T,
        encode: impl FnOnce(&T) -> Option<PersistedModelCatalog>,
    ) -> bool {
        let mut entries = self.entries.lock().await;
        if !guard() {
            return false;
        }
        if let Some(record) = encode(&value) {
            save(&self.storage, &record);
        }
        entries.insert(
            key.to_owned(),
            StoreEntry {
                value,
                fresh_until: Instant::now() + self.fresh_ttl,
                stale: false,
            },
        );
        true
    }

    /// 软失效（CLI 升级等）：在持 L1 锁内先向 SQLite 单写线程投递非阻塞原子 `mark_stale`、
    /// 标记 L1 为 `stale`（保留旧模型列表供即时过渡）并执行关联代次钩子，最后再递增 `epoch`；
    /// 该顺序通过 `Release`/`Acquire` 保证并发 `restore_from_disk` 一旦读到新 `epoch`，
    /// L2 写栅栏（`pending_async_writes` + FIFO 队列）必已就位，绝不会读到标脏前的旧记录。
    pub(crate) async fn soft_invalidate(&self, key: &str, on_locked: impl FnOnce()) {
        let mut entries = self.entries.lock().await;
        mark_stale(&self.storage, key, self.backend);
        if let Some(entry) = entries.get_mut(key) {
            entry.stale = true;
        }
        on_locked();
        self.epoch.fetch_add(1, Ordering::AcqRel);
    }

    /// 硬驱逐（修改 API 配置、切换认证模式等）：在持 L1 锁内先向 SQLite 单写线程投递非阻塞 FIFO 删除、
    /// 移除 L1 条目，最后再递增 `epoch`，确保并发 `restore_from_disk` 若读到新 `epoch` 则必经写栅栏读到已删状态，
    /// 若读到旧 `epoch` 则在入 L1 锁复核时丢弃，旧模型列表绝不复活且绝不阻塞 Tokio worker。
    pub(crate) async fn hard_invalidate(&self, key: &str) {
        let mut entries = self.entries.lock().await;
        submit_remove(&self.storage, key);
        entries.remove(key);
        self.epoch.fetch_add(1, Ordering::AcqRel);
    }

    #[cfg(test)]
    pub(crate) async fn contains_key_for_test(&self, key: &str) -> bool {
        self.entries.lock().await.contains_key(key)
    }

    #[cfg(test)]
    pub(crate) async fn seed_for_test(&self, key: String, value: T, fresh_until: Instant) {
        self.entries.lock().await.insert(
            key,
            StoreEntry {
                value,
                fresh_until,
                stale: false,
            },
        );
    }
}

fn validate_record(key: &str, value: &Value) -> anyhow::Result<PersistedModelCatalog> {
    let encoded = serde_json::to_vec(value).context("模型目录缓存记录无法序列化")?;
    ensure!(
        encoded.len() <= MAX_RECORD_BYTES,
        "模型目录缓存记录超过 256 KiB"
    );
    let record: PersistedModelCatalog =
        serde_json::from_value(value.clone()).context("模型目录缓存记录结构无效")?;
    ensure!(
        record.version == CACHE_VERSION,
        "模型目录缓存记录版本不支持"
    );
    ensure!(
        !key.is_empty() && record.instance_id == key,
        "模型目录缓存键与实例标识不匹配"
    );
    ensure!(
        matches!(record.backend.as_str(), "claude" | "antigravity"),
        "模型目录缓存后端类型无效"
    );
    ensure!(record.collected_at_ms > 0, "模型目录缓存缺少有效采集时间");
    ensure!(
        record.models["data"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty()),
        "模型目录缓存缺少非空模型列表"
    );
    Ok(record)
}

/// 供 `storage_upgrade::validate_domain` 核对 `Domain::ModelCatalogCache` 存储格式。
pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let map = value.as_object().context("模型目录缓存根节点必须是对象")?;
    for (key, record) in map {
        validate_record(key, record)?;
    }
    Ok(())
}

/// 读取指定实例在 7 天回退期内的持久化原生模型目录；不存在、已过期或损坏返回 `None`。
/// 过期记录不在此处发起无锁异步删盘，防止后发先至误删并发刚落盘的新快照（由后续 `save` 覆盖或显式 `submit_remove` 清理）。
pub(crate) fn load(
    db: &Database,
    instance_id: &str,
    expected_backend: &str,
) -> Option<PersistedModelCatalog> {
    if instance_id.is_empty() {
        return None;
    }
    let raw = db.record(Domain::ModelCatalogCache, instance_id).ok()??;
    let record = validate_record(instance_id, &raw).ok()?;
    if record.backend != expected_backend {
        return None;
    }
    let now_ms = elves_core::now_ms();
    if !record.is_usable(now_ms) {
        return None;
    }
    Some(record)
}

/// 异步持久化某实例最新采集的原生模型目录；超限或失败静默跳过，绝不阻塞主请求。
///
/// OPT-061：
/// - 若携带完整可用命令快照但总字节超过 `MAX_RECORD_BYTES`（256 KiB），降级剥离命令仅保存模型目录，绝不连带丢弃模型列表；
/// - 当本次保存仅更新模型目录（未携带完整可用命令）时，经 `submit_record_transform` 在单写事务内核对旧盘同实例、同后端、
///   未标脏、未过期、非空 `agent_info["version"]` 严格相等、且账号指纹一致的有效完整命令快照予以继承；
///   CLI 版本变化、版本号缺失（`Null`）或换号时不继承使其自然失效。
pub(crate) fn save(db: &Database, record: &PersistedModelCatalog) {
    let mut sanitized = record.clone();
    if !sanitized.has_usable_commands() {
        sanitized.commands.clear();
        sanitized.supports_native_goal = None;
        sanitized.commands_collected_at_ms = None;
    }
    let validated_full = serde_json::to_value(&sanitized)
        .ok()
        .filter(|value| validate_record(&sanitized.instance_id, value).is_ok());
    if sanitized.has_usable_commands() {
        if let Some(value) = validated_full {
            let _ = db.submit_record(
                Domain::ModelCatalogCache,
                sanitized.instance_id.clone(),
                Some(value),
            );
            return;
        }
        // 携带命令后超过 256 KiB 上限：降级剥离命令仅持久化模型目录，同时禁止回退继承旧盘同版本过时命令复活。
        sanitized.commands.clear();
        sanitized.supports_native_goal = None;
        sanitized.commands_collected_at_ms = None;
        sanitized.skip_command_inheritance = true;
    }
    let Ok(models_only_value) = serde_json::to_value(&sanitized) else {
        return;
    };
    if validate_record(&sanitized.instance_id, &models_only_value).is_err() {
        return;
    }
    if sanitized.skip_command_inheritance {
        let _ = db.submit_record(
            Domain::ModelCatalogCache,
            sanitized.instance_id.clone(),
            Some(models_only_value),
        );
        return;
    }
    let inst = sanitized.instance_id.clone();
    let next_base = sanitized;
    let _ = db.submit_record_transform(Domain::ModelCatalogCache, inst.clone(), move |current| {
        let mut next = next_base;
        let next_ver = next.agent_info["version"]
            .as_str()
            .filter(|v| !v.is_empty());
        // OPT-061（复验 R-4 / #2 / #5）：仅当当前落盘明确带已登录账号指纹且与旧盘账号及非空 CLI 版本严格一致时，
        // 才继承旧盘有效命令快照，且保留旧盘命令的原始采集时间戳（严禁被本次 `collected_at_ms` 洗白为新鲜态）。
        if let Some(raw) = current
            && let Ok(prev) = validate_record(&inst, &raw)
            && prev.backend == next.backend
            && !prev.stale
            && prev.is_usable(elves_core::now_ms())
            && prev.has_usable_commands()
            && next_ver.is_some_and(|ver| prev.agent_info["version"].as_str() == Some(ver))
            && next.account_scope_hash.is_some()
            && prev.account_scope_hash == next.account_scope_hash
        {
            next.commands = prev.commands;
            next.supports_native_goal = prev.supports_native_goal;
            next.commands_collected_at_ms =
                prev.commands_collected_at_ms.or(Some(prev.collected_at_ms));
        }
        if let Ok(merged) = serde_json::to_value(&next)
            && validate_record(&inst, &merged).is_ok()
        {
            return Some(Some(merged));
        }
        Some(Some(models_only_value))
    });
}

/// OPT-061：非阻塞原子清空指定实例磁盘缓存中的内置命令快照（保留模型列表供过渡展示），
/// 用于登出、CLI 升级与技能变更后阻断已作废命令快照从磁盘复活。
pub(crate) fn clear_commands(db: &Database, instance_id: &str, expected_backend: &str) {
    if instance_id.is_empty() {
        return;
    }
    let inst = instance_id.to_owned();
    let backend = expected_backend.to_owned();
    let _ = db.submit_record_transform(Domain::ModelCatalogCache, inst.clone(), move |current| {
        let raw = current?;
        let mut record = validate_record(&inst, &raw).ok()?;
        if record.backend != backend
            || (record.commands.is_empty()
                && record.supports_native_goal.is_none()
                && record.commands_collected_at_ms.is_none()
                && record.account_scope_hash.is_none())
        {
            return None;
        }
        record.commands.clear();
        record.supports_native_goal = None;
        record.commands_collected_at_ms = None;
        record.account_scope_hash = None;
        let next = serde_json::to_value(&record).ok()?;
        validate_record(&inst, &next).ok()?;
        Some(Some(next))
    });
}

/// OPT-061：清空指定后端全部实例的磁盘内置命令快照（用于统一技能增删改后阻断 5 分钟内旧快照复活）。
pub(crate) fn clear_all_commands_for_backend(db: &Database, expected_backend: &str) {
    let Ok(all_records) = db.load::<HashMap<String, Value>>(Domain::ModelCatalogCache) else {
        return;
    };
    for (inst_id, raw) in all_records {
        if raw.get("backend").and_then(Value::as_str) == Some(expected_backend) {
            clear_commands(db, &inst_id, expected_backend);
        }
    }
}

/// 非阻塞原子软失效：投递到单一写线程事务内执行 `SELECT -> stale = true -> UPDATE`，
/// 绝不在异步互斥锁内同步阻塞 SQLite，且与 `save` / `submit_remove` 保持严格 FIFO 线性化，不改写原始 `collected_at_ms`。
pub(crate) fn mark_stale(db: &Database, instance_id: &str, expected_backend: &str) {
    if instance_id.is_empty() {
        return;
    }
    let inst = instance_id.to_owned();
    let backend = expected_backend.to_owned();
    let _ = db.submit_record_transform(Domain::ModelCatalogCache, inst.clone(), move |current| {
        let raw = current?;
        let mut record = validate_record(&inst, &raw).ok()?;
        if record.backend != backend || record.stale {
            return None;
        }
        record.stale = true;
        let next = serde_json::to_value(&record).ok()?;
        validate_record(&inst, &next).ok()?;
        Some(Some(next))
    });
}

/// 非阻塞硬驱逐：投递到单一写线程 FIFO 队列删除记录（与 `save` 严格保序，且 `call_read` 具备待写栅栏保证读己所写），
/// 避免在持有异步互斥锁期间同步阻塞 Tokio worker 线程。
pub(crate) fn submit_remove(db: &Database, instance_id: &str) {
    if instance_id.is_empty() {
        return;
    }
    let _ = db.submit_record(Domain::ModelCatalogCache, instance_id.to_owned(), None);
}
