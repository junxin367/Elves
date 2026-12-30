//! 会话正文按轮次共享与按字节上限 LRU 淘汰的有界内存缓存（ARCH-R02 阶段 B / MEM-001 M1+M2）。
//!
//! 设计要点：
//! 1. **按轮次共享写时复制（M2）**：将原有整份 `Arc<Vec<Value>>` 替换为 `SharedTurnVec = Arc<Vec<Arc<Value>>>`。
//!    克隆整个会话（`SavedSlot::publish`、`conversation(id)`、`Undo`）仍是 O(1) 原子引用计数；
//!    修改单轮（`get_mut`/`last_mut`/`index_mut`/`push`）外层仅复制指针数组（每轮 8 字节），
//!    内层仅对被修改的那 1 个轮次执行 `Arc::make_mut`，其余未改轮次严格 0 字节拷贝。
//! 2. **有界字节 LRU 缓存（替换永久 `OnceLock`）**：每个可外部持久化的会话持有轻量的 `Arc<TurnSlot>`，
//!    `SavedStore` 稳态下不滞留正文强引用；仅在写操作或兼容路径按需加载进 `TurnSlot`，
//!    超出总字节预算（默认 64 MiB，可经 `ELVES_TURN_CACHE_MAX_BYTES` 覆盖）时按最久未用顺序
//!    驱逐非活跃且已落盘的空闲会话，释放正文堆内存；被驱逐会话的只读查询直接走 SQLite（0 内存加载），
//!    后续写操作自动从 SQLite（已补水大输出）无缝重加载。
//! 3. **严格无环锁序**：`TurnSlot.state` 与 `BoundedTurnCache.inner` 互不嵌套获取；
//!    驱逐回调与旧 `SharedTurnVec` 的释放均在释放全部互斥锁后执行，杜绝死锁与阻塞。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};

use serde_json::Value;

/// 按轮次共享的不可变轮次列表类型：外层 `Arc` 支撑 O(1) 会话克隆，内层每轮 `Arc<Value>` 支撑单轮 COW。
pub(crate) type SharedTurnVec = Arc<Vec<Arc<Value>>>;

/// 零拷贝序列化包装：由于 `serde` 默认未开启 `rc` 特性，直接把 `&[Arc<Value>]` 按序序列化为 JSON 数组。
pub(crate) struct SerializeTurns<'a>(pub(crate) &'a [Arc<Value>]);

impl serde::Serialize for SerializeTurns<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(Arc::as_ref))
    }
}

/// 统一兼容 `Value` 与 `Arc<Value>` 的按需写时复制单轮访问抽象：
/// 读取时零拷贝，仅在确定修改目标轮次时对 `Arc<Value>` 执行单轮 `Arc::make_mut`。
pub(crate) trait TurnMut {
    fn as_value(&self) -> &Value;
    fn as_value_mut(&mut self) -> &mut Value;
}

impl TurnMut for Value {
    fn as_value(&self) -> &Value {
        self
    }

    fn as_value_mut(&mut self) -> &mut Value {
        self
    }
}

impl TurnMut for Arc<Value> {
    fn as_value(&self) -> &Value {
        self.as_ref()
    }

    fn as_value_mut(&mut self) -> &mut Value {
        Arc::make_mut(self)
    }
}

/// 默认单引擎会话正文内存缓存总字节预算（64 MiB）。
pub(crate) const DEFAULT_TURN_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;

/// 返回进程级共享的空轮次列表，避免空会话重复堆分配。
pub(crate) fn empty_shared_turn_vec() -> SharedTurnVec {
    static EMPTY: std::sync::OnceLock<SharedTurnVec> = std::sync::OnceLock::new();
    Arc::clone(EMPTY.get_or_init(|| Arc::new(Vec::new())))
}

/// 将 `Vec<Value>` 包装为按轮次共享的 `SharedTurnVec`。
pub(crate) fn wrap_turns(turns: Vec<Value>) -> SharedTurnVec {
    if turns.is_empty() {
        return empty_shared_turn_vec();
    }
    Arc::new(turns.into_iter().map(Arc::new).collect())
}

/// 将 `Vec<Value>` 包装为 `SharedTurnVec`，并尽可能复用旧切片中逐字相等轮次的 `Arc<Value>`（降低重复分配并保指针稳定）。
pub(crate) fn wrap_turns_reusing_old(
    turns: Vec<Value>,
    old: Option<&[Arc<Value>]>,
) -> SharedTurnVec {
    if turns.is_empty() {
        return empty_shared_turn_vec();
    }
    let Some(old_slice) = old else {
        return wrap_turns(turns);
    };
    Arc::new(
        turns
            .into_iter()
            .enumerate()
            .map(|(idx, turn)| {
                if let Some(prev) = old_slice.get(idx)
                    && **prev == turn
                {
                    Arc::clone(prev)
                } else {
                    Arc::new(turn)
                }
            })
            .collect(),
    )
}

/// 按轮次深拷贝导出为 `Vec<Value>`（仅用于需要拥有值的兼容边界与序列化转换）。
#[allow(dead_code)]
pub(crate) fn unwrap_turns_vec(turns: &[Arc<Value>]) -> Vec<Value> {
    turns.iter().map(|t| (**t).clone()).collect()
}

/// 估算单个 `serde_json::Value` 在堆上的存活字节占用（用于有界 LRU 预算控制与内存观测）。
pub(crate) fn estimate_value_heap_bytes(value: &Value) -> usize {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => 0,
        Value::String(s) => s.capacity().max(s.len()),
        Value::Array(items) => {
            let mut total = items.capacity() * std::mem::size_of::<Value>();
            for item in items {
                total = total.saturating_add(estimate_value_heap_bytes(item));
            }
            total
        }
        Value::Object(map) => {
            // `serde_json` 启用 `preserve_order`（IndexMap）时每条目含桶与哈希开销约 32 字节 + 键值槽位。
            let per_entry = std::mem::size_of::<String>() + std::mem::size_of::<Value>() + 32;
            let mut total = map.len().saturating_mul(per_entry);
            for (k, v) in map {
                total = total
                    .saturating_add(k.capacity().max(k.len()))
                    .saturating_add(estimate_value_heap_bytes(v));
            }
            total
        }
    }
}

/// 估算一组按轮次共享的正文总堆占用字节。
pub(crate) fn estimate_turns_bytes(turns: &[Arc<Value>]) -> usize {
    let base = turns
        .len()
        .saturating_mul(std::mem::size_of::<Arc<Value>>() + std::mem::size_of::<Value>() + 16);
    turns.iter().fold(base, |acc, turn| {
        acc.saturating_add(estimate_value_heap_bytes(turn))
    })
}

/// 从环境变量读取默认缓存预算（未设置或非法时回退 [`DEFAULT_TURN_CACHE_MAX_BYTES`]）。
pub(crate) fn configured_turn_cache_max_bytes() -> usize {
    std::env::var("ELVES_TURN_CACHE_MAX_BYTES")
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .filter(|&bytes| bytes > 0)
        .unwrap_or(DEFAULT_TURN_CACHE_MAX_BYTES)
}

/// 外部冷加载回调结果。
pub(crate) struct TurnLoadOutcome {
    pub(crate) turns: Vec<Value>,
    pub(crate) corrupt: bool,
}

/// 会话正文冷加载器（优先从 SQLite 主存储还原完整原文，未入库时惰性回退读旧 `{id}.json`）。
pub(crate) trait TurnLoader: Send + Sync {
    fn load_turns(&self) -> Result<TurnLoadOutcome, ()>;
}

/// 缓存实时观测快照（供 MEM-001 分项诊断与单测核验）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct TurnCacheStats {
    pub(crate) loaded_sessions: usize,
    pub(crate) total_bytes: usize,
    pub(crate) max_bytes: usize,
    pub(crate) evictions: u64,
}

struct CacheEntry {
    slot: Weak<TurnSlot>,
    bytes: usize,
    last_access: u64,
    pinned: bool,
}

struct CacheState {
    max_bytes: usize,
    access_seq: u64,
    total_bytes: usize,
    evictions: u64,
    entries: HashMap<String, CacheEntry>,
    on_evict: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// 按总字节上限执行 LRU 淘汰的有界会话正文缓存。
pub(crate) struct BoundedTurnCache {
    inner: Mutex<CacheState>,
}

impl BoundedTurnCache {
    pub(crate) fn new(max_bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(CacheState {
                max_bytes: max_bytes.max(1),
                access_seq: 0,
                total_bytes: 0,
                evictions: 0,
                entries: HashMap::new(),
                on_evict: None,
            }),
        })
    }

    pub(crate) fn with_configured_limit() -> Arc<Self> {
        Self::new(configured_turn_cache_max_bytes())
    }

    /// 绑定驱逐后回调（用于通知 `SavedSlot` 刷新发布快照，清空旧快照中可能残留的局部 `view_pin`）。
    pub(crate) fn set_eviction_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.on_evict = Some(hook);
    }

    /// 调整最大字节预算并立即按 LRU 淘汰超额空闲条目（主要用于实测与单元测试）。
    #[allow(dead_code)]
    pub(crate) fn set_max_bytes(&self, max_bytes: usize) -> usize {
        {
            let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            state.max_bytes = max_bytes.max(1);
        }
        self.evict_over_budget(None)
    }

    /// 返回当前缓存字节占用、已加载会话数与累计驱逐次数。
    pub(crate) fn stats(&self) -> TurnCacheStats {
        let state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        TurnCacheStats {
            loaded_sessions: state.entries.len(),
            total_bytes: state.total_bytes,
            max_bytes: state.max_bytes,
            evictions: state.evictions,
        }
    }

    /// 登记或更新某会话的内存占用并在超预算时按 LRU 淘汰其他最久未用的空闲会话。
    pub(crate) fn register_loaded(
        &self,
        key: &str,
        slot: &Arc<TurnSlot>,
        bytes: usize,
        pinned: bool,
    ) {
        let should_evict = {
            let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            state.access_seq = state.access_seq.saturating_add(1);
            let seq = state.access_seq;
            if let Some(prev) = state.entries.insert(
                key.to_owned(),
                CacheEntry {
                    slot: Arc::downgrade(slot),
                    bytes,
                    last_access: seq,
                    pinned,
                },
            ) {
                state.total_bytes = state.total_bytes.saturating_sub(prev.bytes);
            }
            state.total_bytes = state.total_bytes.saturating_add(bytes);
            state.total_bytes > state.max_bytes
        };
        if should_evict {
            let _ = self.evict_over_budget(Some(key));
        }
    }

    /// O(1) 刷新会话的 LRU 访问序号。
    pub(crate) fn touch(&self, key: &str) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.access_seq = state.access_seq.saturating_add(1);
        let seq = state.access_seq;
        if let Some(entry) = state.entries.get_mut(key) {
            entry.last_access = seq;
        }
    }

    /// 更新会话的受保护标记（执行中或存在未落盘脏轮次时为 `true`）；
    /// 解除保护后若当前总字节超出预算，立即按 LRU 淘汰超额空闲会话。
    pub(crate) fn set_pinned(&self, key: &str, pinned: bool) {
        let should_evict = {
            let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = state.entries.get_mut(key) {
                entry.pinned = pinned;
            }
            !pinned && state.total_bytes > state.max_bytes
        };
        if should_evict {
            let _ = self.evict_over_budget(None);
        }
    }

    /// 从缓存账本移除指定会话（例如会话被删除或清空时）。
    pub(crate) fn unregister(&self, key: &str) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = state.entries.remove(key) {
            state.total_bytes = state.total_bytes.saturating_sub(prev.bytes);
        }
    }

    /// 主动将所有非活跃且已落盘的空闲会话驱逐至目标字节以下（`target_bytes = 0` 表示全部空闲会话静置释放），
    /// 返回本次实际驱逐的会话数量。
    #[allow(dead_code)]
    pub(crate) fn evict_idle_to_budget(&self, target_bytes: usize) -> usize {
        self.evict_to_limit(target_bytes, None)
    }

    fn evict_over_budget(&self, protect_key: Option<&str>) -> usize {
        let limit = {
            let state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            state.max_bytes
        };
        self.evict_to_limit(limit, protect_key)
    }

    fn evict_to_limit(&self, target_bytes: usize, protect_key: Option<&str>) -> usize {
        let (victims, hook) = {
            let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            // 先顺带清理已自然销毁的失效弱引用槽位。
            let dead_keys: Vec<String> = state
                .entries
                .iter()
                .filter_map(|(k, e)| (e.slot.strong_count() == 0).then(|| k.clone()))
                .collect();
            for key in dead_keys {
                if let Some(prev) = state.entries.remove(&key) {
                    state.total_bytes = state.total_bytes.saturating_sub(prev.bytes);
                }
            }
            if state.total_bytes <= target_bytes {
                return 0;
            }
            let mut candidates: Vec<(u64, String, usize)> = state
                .entries
                .iter()
                .filter(|(k, e)| !e.pinned && protect_key != Some(k.as_str()))
                .map(|(k, e)| (e.last_access, k.clone(), e.bytes))
                .collect();
            candidates.sort_by_key(|(seq, _, _)| *seq);

            let mut projected_total = state.total_bytes;
            let mut selected: Vec<(String, Arc<TurnSlot>, usize)> = Vec::new();
            for (_, key, bytes) in candidates {
                if projected_total <= target_bytes {
                    break;
                }
                if let Some(entry) = state.entries.remove(&key) {
                    state.total_bytes = state.total_bytes.saturating_sub(entry.bytes);
                    projected_total = state.total_bytes;
                    if let Some(slot) = entry.slot.upgrade() {
                        selected.push((key, slot, bytes));
                    }
                }
            }
            (selected, state.on_evict.clone())
        };

        if victims.is_empty() {
            return 0;
        }

        let mut evicted_count = 0usize;
        let mut rejected: Vec<(String, Arc<TurnSlot>, usize)> = Vec::new();
        let mut dropped_arcs: Vec<SharedTurnVec> = Vec::new();
        for (key, slot, bytes) in victims {
            match slot.evict_if_clean() {
                EvictOutcome::Evicted(old_arc) => {
                    evicted_count += 1;
                    if let Some(arc) = old_arc {
                        dropped_arcs.push(arc);
                    }
                }
                EvictOutcome::Busy => {
                    rejected.push((key, slot, bytes));
                }
            }
        }
        // 在无任何缓存/槽位锁的状态下释放旧正文强引用。
        drop(dropped_arcs);

        if evicted_count > 0 || !rejected.is_empty() {
            let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            state.evictions = state.evictions.saturating_add(evicted_count as u64);
            for (key, slot, bytes) in rejected {
                if !state.entries.contains_key(&key) {
                    state.access_seq = state.access_seq.saturating_add(1);
                    let seq = state.access_seq;
                    state.entries.insert(
                        key,
                        CacheEntry {
                            slot: Arc::downgrade(&slot),
                            bytes,
                            last_access: seq,
                            pinned: true,
                        },
                    );
                    state.total_bytes = state.total_bytes.saturating_add(bytes);
                }
            }
        }

        if evicted_count > 0
            && let Some(hook) = hook
        {
            hook();
        }
        evicted_count
    }
}

enum EvictOutcome {
    Evicted(Option<SharedTurnVec>),
    Busy,
}

/// 单个会话的可驱逐正文缓存槽：彻底取代原先不可释放的永久 `OnceLock`。
pub(crate) struct TurnSlot {
    key: String,
    cache: Arc<BoundedTurnCache>,
    loader: Arc<dyn TurnLoader>,
    load_lock: Mutex<()>,
    state: RwLock<Option<SharedTurnVec>>,
    dirty: AtomicBool,
    active: AtomicBool,
    corrupt: AtomicBool,
    corrupt_flush_pending: AtomicBool,
    transient_io_error: AtomicBool,
}

impl TurnSlot {
    pub(crate) fn new(
        key: String,
        cache: Arc<BoundedTurnCache>,
        loader: Arc<dyn TurnLoader>,
    ) -> Arc<Self> {
        Arc::new(Self {
            key,
            cache,
            loader,
            load_lock: Mutex::new(()),
            state: RwLock::new(None),
            dirty: AtomicBool::new(false),
            active: AtomicBool::new(false),
            corrupt: AtomicBool::new(false),
            corrupt_flush_pending: AtomicBool::new(false),
            transient_io_error: AtomicBool::new(false),
        })
    }

    pub(crate) fn is_loaded(&self) -> bool {
        self.state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// 仅当槽位当前驻留内存时返回 `SharedTurnVec` 克隆并刷新 LRU，绝不触发冷读盘。
    pub(crate) fn get_if_loaded(&self) -> Option<SharedTurnVec> {
        let hit = self
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(Arc::clone);
        if hit.is_some() {
            self.cache.touch(&self.key);
        }
        hit
    }

    /// 按需读取槽位：命中内存直接 O(1) 返回；未命中则串行化经 `TurnLoader` 从 SQLite（或旧 JSON 兜底）加载，
    /// 并登记入有界 LRU 缓存。遇瞬时 IO 错误不写入缓存，允许后续重试并阻止覆写历史。
    pub(crate) fn try_get_or_load(self: &Arc<Self>) -> Result<SharedTurnVec, ()> {
        if let Some(hit) = self.get_if_loaded() {
            return Ok(hit);
        }
        let _load_guard = self.load_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = self.get_if_loaded() {
            return Ok(hit);
        }
        match self.loader.load_turns() {
            Ok(outcome) => {
                if outcome.corrupt {
                    self.corrupt.store(true, Ordering::Release);
                    self.corrupt_flush_pending.store(true, Ordering::Release);
                }
                self.transient_io_error.store(false, Ordering::Release);
                let arc = wrap_turns(outcome.turns);
                let bytes = estimate_turns_bytes(&arc);
                {
                    let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
                    *guard = Some(Arc::clone(&arc));
                }
                let pinned =
                    self.dirty.load(Ordering::Acquire) || self.active.load(Ordering::Acquire);
                self.cache.register_loaded(&self.key, self, bytes, pinned);
                Ok(arc)
            }
            Err(()) => {
                self.transient_io_error.store(true, Ordering::Release);
                Err(())
            }
        }
    }

    /// 提交落盘成功后将最新已提交轮次写回槽位、清除脏标记并按需触发超预算 LRU 驱逐。
    pub(crate) fn store_committed(self: &Arc<Self>, turns: SharedTurnVec, active: bool) {
        self.dirty.store(false, Ordering::Release);
        self.active.store(active, Ordering::Release);
        self.transient_io_error.store(false, Ordering::Release);
        let bytes = estimate_turns_bytes(&turns);
        let old = {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            guard.replace(turns)
        };
        drop(old);
        self.cache.register_loaded(&self.key, self, bytes, active);
    }

    /// 直接把已加载的初始轮次放进槽位（如重启活跃会话恢复），保留 `dirty` 状态并登记预算。
    pub(crate) fn seed_loaded(self: &Arc<Self>, turns: SharedTurnVec, active: bool) {
        self.active.store(active, Ordering::Release);
        let bytes = estimate_turns_bytes(&turns);
        let old = {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            guard.replace(turns)
        };
        drop(old);
        let pinned = active || self.dirty.load(Ordering::Acquire);
        self.cache.register_loaded(&self.key, self, bytes, pinned);
    }

    pub(crate) fn set_dirty(&self, dirty: bool) {
        self.dirty.store(dirty, Ordering::Release);
        let pinned = dirty || self.active.load(Ordering::Acquire);
        self.cache.set_pinned(&self.key, pinned);
    }

    pub(crate) fn set_active(&self, active: bool) {
        self.active.store(active, Ordering::Release);
        let pinned = active || self.dirty.load(Ordering::Acquire);
        self.cache.set_pinned(&self.key, pinned);
    }

    pub(crate) fn clear_and_unregister(&self) {
        self.dirty.store(false, Ordering::Release);
        self.active.store(false, Ordering::Release);
        self.corrupt.store(false, Ordering::Release);
        self.corrupt_flush_pending.store(false, Ordering::Release);
        self.transient_io_error.store(false, Ordering::Release);
        let old = {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            guard.take()
        };
        drop(old);
        self.cache.unregister(&self.key);
    }

    pub(crate) fn was_corrupt(&self) -> bool {
        self.corrupt.load(Ordering::Acquire)
    }

    pub(crate) fn needs_corrupt_flush(&self) -> bool {
        self.corrupt_flush_pending.load(Ordering::Acquire)
    }

    pub(crate) fn clear_corrupt_flush_pending(&self) {
        self.corrupt_flush_pending.store(false, Ordering::Release);
    }

    fn evict_if_clean(&self) -> EvictOutcome {
        if self.dirty.load(Ordering::Acquire) || self.active.load(Ordering::Acquire) {
            return EvictOutcome::Busy;
        }
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        if self.dirty.load(Ordering::Acquire) || self.active.load(Ordering::Acquire) {
            return EvictOutcome::Busy;
        }
        EvictOutcome::Evicted(guard.take())
    }
}

/// 缓存驱逐后重建已发布快照：借助外层快照 `Clone`（内部轮次容器克隆时清空残留的局部 `view_pin` 强引用），
/// 保证被驱逐空闲会话的正文堆内存立即归零释放（Antigravity / Claude 驱逐钩子共用）。
pub(crate) fn refresh_published_after_evict<T: Clone>(published: &RwLock<Arc<T>>) {
    let mut guard = published.write().unwrap_or_else(|e| e.into_inner());
    let refreshed = (**guard).clone();
    *guard = Arc::new(refreshed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicUsize;

    struct CountingLoader {
        turns: Vec<Value>,
        loads: AtomicUsize,
    }

    impl TurnLoader for CountingLoader {
        fn load_turns(&self) -> Result<TurnLoadOutcome, ()> {
            self.loads.fetch_add(1, Ordering::AcqRel);
            Ok(TurnLoadOutcome {
                turns: self.turns.clone(),
                corrupt: false,
            })
        }
    }

    #[test]
    fn bounded_turn_cache_evicts_lru_idle_sessions_and_protects_active_or_dirty() {
        let payload = "X".repeat(8192);
        let turns_a = vec![json!({ "id": "a-0", "output": payload })];
        let turns_b = vec![json!({ "id": "b-0", "output": payload })];
        let turns_c = vec![json!({ "id": "c-0", "output": payload })];
        let single_bytes = estimate_turns_bytes(&wrap_turns(turns_a.clone()));
        // 预算刚好容下 2 个会话但容不下 3 个，确保第 3 个加载时精确驱逐最久未用的空闲会话。
        let cache = BoundedTurnCache::new(single_bytes * 2 + 512);

        let loader_a = Arc::new(CountingLoader {
            turns: turns_a,
            loads: AtomicUsize::new(0),
        });
        let loader_b = Arc::new(CountingLoader {
            turns: turns_b,
            loads: AtomicUsize::new(0),
        });
        let loader_c = Arc::new(CountingLoader {
            turns: turns_c,
            loads: AtomicUsize::new(0),
        });

        let slot_a = TurnSlot::new("sess-a".into(), Arc::clone(&cache), loader_a.clone());
        let slot_b = TurnSlot::new("sess-b".into(), Arc::clone(&cache), loader_b.clone());
        let slot_c = TurnSlot::new("sess-c".into(), Arc::clone(&cache), loader_c.clone());

        // 1. 先加载 A，再加载 B，并 pin 住 A（模拟 A 活跃执行中），再加载 C -> B 应被驱逐而 A 受保护保留。
        let _ = slot_a.try_get_or_load().unwrap();
        slot_a.set_active(true);
        let _ = slot_b.try_get_or_load().unwrap();
        assert!(slot_a.is_loaded());
        assert!(slot_b.is_loaded());

        let _ = slot_c.try_get_or_load().unwrap();
        assert!(slot_a.is_loaded(), "活跃会话 A 受 pin 保护不得被驱逐");
        assert!(!slot_b.is_loaded(), "最久未用的空闲会话 B 应被 LRU 驱逐");
        assert!(slot_c.is_loaded());
        assert_eq!(cache.stats().evictions, 1);

        // 2. B 被驱逐后再次按需访问应自动从 loader 无缝重加载，此时驱逐最老的空闲会话 C。
        let reloaded_b = slot_b.try_get_or_load().unwrap();
        assert_eq!(reloaded_b[0]["id"], "b-0");
        assert_eq!(loader_b.loads.load(Ordering::Acquire), 2);
        assert!(!slot_c.is_loaded());

        // 3. A 任务结束释放活跃状态，静置驱逐应将全部空闲会话正文清零。
        slot_a.set_active(false);
        let freed = cache.evict_idle_to_budget(0);
        assert_eq!(freed, 2);
        assert!(!slot_a.is_loaded());
        assert!(!slot_b.is_loaded());
        assert_eq!(cache.stats().total_bytes, 0);
    }

    #[test]
    fn per_turn_arc_cow_keeps_unmodified_turns_pointer_shared() {
        let raw: Vec<Value> = (0..10)
            .map(|i| json!({ "id": format!("t-{i}"), "payload": "P".repeat(4096) }))
            .collect();
        let original = wrap_turns(raw);
        let mut modified = Arc::clone(&original);
        // 模拟持有 published 读快照的同时翻转末轮字段：外层仅复制 10 个 Arc 指针，前 9 轮共享指针 0 拷贝。
        let vec = Arc::make_mut(&mut modified);
        let last = Arc::make_mut(&mut vec[9]);
        last["status"] = json!("completed");

        for idx in 0..9 {
            assert!(
                Arc::ptr_eq(&original[idx], &modified[idx]),
                "未修改的第 {idx} 轮必须保持同一 Arc 指针（0 拷贝）"
            );
        }
        assert!(!Arc::ptr_eq(&original[9], &modified[9]));
        assert_eq!(original[9]["status"], Value::Null);
        assert_eq!(modified[9]["status"], "completed");
    }

    #[test]
    fn eviction_hook_and_write_side_view_pin_cleanup_drop_shared_turn_vec() {
        let payload = "Y".repeat(4096);
        let cache = BoundedTurnCache::new(64 * 1024);
        let loader = Arc::new(CountingLoader {
            turns: vec![json!({ "id": "evict-pin-0", "output": payload })],
            loads: AtomicUsize::new(0),
        });
        let slot = TurnSlot::new("sess-evict-pin".into(), Arc::clone(&cache), loader);

        let write_list: crate::turn_list::TurnList =
            crate::turn_list::TurnList::unloaded_with_slot(slot);
        let published = Arc::new(RwLock::new(Arc::new(write_list.clone())));
        let write_side = Arc::new(Mutex::new(write_list));

        // 模拟读快照与权威写存档两侧均做过只读访问并初始化 view_pin。
        let weak_from_write = {
            let guard = write_side.lock().unwrap();
            assert_eq!(guard.len(), 1);
            Arc::downgrade(guard.items_arc())
        };
        {
            let snap = published.read().unwrap().clone();
            assert_eq!(snap.len(), 1);
            assert!(snap.has_pinned_view());
        }

        // 绑定驱逐回调：刷新发布快照（Clone 清零读侧 view_pin）并尝试非阻塞清零写侧 view_pin。
        let pub_for_hook = Arc::clone(&published);
        let write_for_hook = Arc::clone(&write_side);
        cache.set_eviction_hook(Arc::new(move || {
            refresh_published_after_evict(&pub_for_hook);
            if let Ok(mut guard) = write_for_hook.try_lock() {
                guard.clear_view_pin();
            }
        }));

        assert_eq!(cache.evict_idle_to_budget(0), 1);
        assert!(
            weak_from_write.upgrade().is_none(),
            "驱逐钩子刷新读快照并清理写侧 view_pin 后，SharedTurnVec 强引用必须归零"
        );
        assert_eq!(published.read().unwrap().pinned_view_bytes(), 0);
        assert_eq!(write_side.lock().unwrap().pinned_view_bytes(), 0);
    }
}
