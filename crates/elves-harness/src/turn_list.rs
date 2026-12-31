//! Claude 与 Antigravity 共享的按轮次写时复制（COW）+ LRU 可驱逐轮次容器与 SQLite 优先冷加载器（ARCH-R25）。
//!
//! 严格保持 `ARCH-001`、`MEM-001` 与 `ARCH-R21`（D7-A）确立的内存与并发边界：
//! - 克隆整个容器为 O(1) 外层 `Arc` 引用计数，且 `Clone` 永远重置局部 `view_pin`，绝不向已发布快照传染强引用；
//! - 单轮变更（`push`/`last_mut`/`get_mut`/`index_mut`）仅复制外层指针数组与目标单轮，其余未改轮次零拷贝；
//! - `clear()` 在写盘确认前不销毁与回滚副本共享的 `Arc<TurnSlot>`，仅在落盘成功后经 `clear_slot_after_commit` 注销旧缓存槽；
//! - 冷加载器优先读 SQLite 主存储，尚未入库时只读惰性回退旧 `*-session-turns/<id>.json`（保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：v0.3.0）。

use std::ops::{Deref, Index, IndexMut, Range, RangeFrom, RangeFull, RangeTo, RangeToInclusive};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::session_store_bridge::{SessionStoreBridge, TurnDirtyLog};
use crate::turn_cache::{
    BoundedTurnCache, SerializeTurns, SharedTurnVec, TurnLoadOutcome, TurnLoader, TurnSlot,
    empty_shared_turn_vec, wrap_turns, wrap_turns_reusing_old,
};

/// 冷加载器错误分类，便于各后端保留既有诊断事件名与字段契约。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TurnLoadDiagKind {
    SqliteUnreadable,
    LegacyCorrupt,
    LegacyUnreadable,
}

type PostLoadFn = Box<dyn Fn(&mut Vec<Value>) + Send + Sync>;
type OnLoadErrorFn = Box<dyn Fn(TurnLoadDiagKind, &str, &Path, &str) + Send + Sync>;

/// Claude 与 Antigravity 共享的历史正文冷加载器（ARCH-R02 阶段 B / ARCH-R12 / ARCH-R25）：
/// 1. 优先从必填 `session_store` SQLite 主存储读回并补水还原完整原文；
/// 2. SQLite 尚未入库时惰性回退只读旧 `*-session-turns/<id>.json`（不删除、不截断旧文件；保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：v0.3.0）；
/// 3. 遇瞬时 IO/SQLite 占锁错误返回 `Err(())` 绝不缓存空结果，防止后续覆盖历史。
pub(crate) struct SqliteTurnLoader {
    session_id: String,
    legacy_path: PathBuf,
    session_store: Arc<SessionStoreBridge>,
    post_load: Option<PostLoadFn>,
    on_error: OnLoadErrorFn,
}

impl SqliteTurnLoader {
    pub(crate) fn new(
        session_id: String,
        legacy_path: PathBuf,
        session_store: Arc<SessionStoreBridge>,
        post_load: Option<PostLoadFn>,
        on_error: OnLoadErrorFn,
    ) -> Self {
        Self {
            session_id,
            legacy_path,
            session_store,
            post_load,
            on_error,
        }
    }
}

impl TurnLoader for SqliteTurnLoader {
    fn load_turns(&self) -> Result<TurnLoadOutcome, ()> {
        match self
            .session_store
            .load_session_turns_hydrated_blocking(&self.session_id)
        {
            Ok(Some(mut turns)) => {
                if let Some(post_load) = self.post_load.as_ref() {
                    post_load(&mut turns);
                }
                return Ok(TurnLoadOutcome {
                    turns,
                    corrupt: false,
                });
            }
            Ok(None) => {}
            Err(failure) => {
                (self.on_error)(
                    TurnLoadDiagKind::SqliteUnreadable,
                    &self.session_id,
                    &self.legacy_path,
                    &failure.to_string(),
                );
                return Err(());
            }
        }
        match std::fs::read(&self.legacy_path) {
            Ok(bytes) => match serde_json::from_slice::<Vec<Value>>(&bytes) {
                Ok(mut turns) => {
                    if let Some(post_load) = self.post_load.as_ref() {
                        post_load(&mut turns);
                    }
                    Ok(TurnLoadOutcome {
                        turns,
                        corrupt: false,
                    })
                }
                Err(failure) => {
                    (self.on_error)(
                        TurnLoadDiagKind::LegacyCorrupt,
                        &self.session_id,
                        &self.legacy_path,
                        &failure.to_string(),
                    );
                    Ok(TurnLoadOutcome {
                        turns: Vec::new(),
                        corrupt: true,
                    })
                }
            },
            Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => Ok(TurnLoadOutcome {
                turns: Vec::new(),
                corrupt: false,
            }),
            Err(failure) => {
                (self.on_error)(
                    TurnLoadDiagKind::LegacyUnreadable,
                    &self.session_id,
                    &self.legacy_path,
                    &failure.to_string(),
                );
                Err(())
            }
        }
    }
}

/// 轮次容器策略钩子：允许后端在共享容器上挂载专属元数据（例如 Claude 的 `rev`/`apart`/损坏待回写标志）。
pub(crate) trait TurnListPolicy: Default + Clone {
    /// 任何写入变更（`set`/`clear`/`push`/`extend_from_slice`/`last_mut`/`get_mut`/`truncate`/`pop`/`retain`/`index_mut`/`tracked_arcs_mut`）时触发。
    fn on_mutate(&mut self) {}
    /// `set()` / `clear()` 重置整份正文时触发。
    fn on_reset(&mut self, _slot: Option<&TurnSlot>) {}
    /// 从 `TurnSlot` 成功加载正文后触发。
    fn on_slot_loaded(&mut self, _slot: &TurnSlot) {}
    /// 是否将容器序列化为空数组 `[]`（用于 Claude `apart == true` 的分离存储语义）。
    fn serialize_as_empty(&self) -> bool {
        false
    }
    fn policy_was_corrupt(&self) -> bool {
        false
    }
    fn policy_needs_corrupt_flush(&self) -> bool {
        false
    }
    fn clear_policy_corrupt_flush_pending(&mut self) {}
}

/// 无额外元数据的默认策略（供 Antigravity 等直接使用）。
#[derive(Default, Clone)]
pub(crate) struct PlainTurnPolicy;

impl TurnListPolicy for PlainTurnPolicy {}

/// 按轮次共享写时复制 + 按字节上限 LRU 可驱逐的通用轮次容器。
pub(crate) struct TurnList<P: TurnListPolicy = PlainTurnPolicy> {
    /// 仅在持写锁修改期间或尚未挂载缓存槽的会话中持有正文；提交落盘回 `slot` 后为 `None`。
    staged: Option<SharedTurnVec>,
    /// 指向 `BoundedTurnCache` 中的可驱逐按需槽位。
    slot: Option<Arc<TurnSlot>>,
    /// 局部借用视图缓存（供 `Deref`/`Index` 返回 `&Value`）；`Clone` 时永远重置为空，绝不向已发布快照传染强引用。
    view_pin: OnceLock<SharedTurnVec>,
    /// 记录是否在 materialize 时遭遇瞬时 IO/SQLite 读取失败，落盘前拒绝覆盖非空历史。
    io_load_failed: bool,
    /// ARCH-R01：记录自上次领走写入/镜像任务以来发生变化的原始轮次下标，仅增量同步变化轮次。
    mirror_dirty: TurnDirtyLog,
    /// 后端专属策略与元数据。
    policy: P,
}

impl<P: TurnListPolicy> Default for TurnList<P> {
    fn default() -> Self {
        Self {
            staged: Some(empty_shared_turn_vec()),
            slot: None,
            view_pin: OnceLock::new(),
            io_load_failed: false,
            mirror_dirty: TurnDirtyLog::default(),
            policy: P::default(),
        }
    }
}

impl<P: TurnListPolicy> Clone for TurnList<P> {
    fn clone(&self) -> Self {
        Self {
            staged: self.staged.clone(),
            slot: self.slot.clone(),
            // 关键：克隆绝不传染局部 `view_pin` 强引用，确保 `SavedSlot::publish` 后的快照可随缓存驱逐彻底释放内存。
            view_pin: OnceLock::new(),
            io_load_failed: self.io_load_failed,
            mirror_dirty: self.mirror_dirty.clone(),
            policy: self.policy.clone(),
        }
    }
}

impl<P: TurnListPolicy> TurnList<P> {
    pub(crate) fn unloaded_with_slot(slot: Arc<TurnSlot>) -> Self {
        Self {
            staged: None,
            slot: Some(slot),
            view_pin: OnceLock::new(),
            io_load_failed: false,
            mirror_dirty: TurnDirtyLog::default(),
            policy: P::default(),
        }
    }

    pub(crate) fn policy(&self) -> &P {
        &self.policy
    }

    pub(crate) fn policy_mut(&mut self) -> &mut P {
        &mut self.policy
    }

    pub(crate) fn has_inline_staged_content(&self) -> bool {
        self.staged.as_ref().is_some_and(|arc| !arc.is_empty())
    }

    /// 是否处于未提交内存暂存态（`staged.is_some()`）；用于纯内存无脏回补后归还缓存槽避免 `staged` 逃逸驱逐。
    pub(crate) fn has_staged(&self) -> bool {
        self.staged.is_some()
    }

    /// 是否已挂载有界缓存槽（`TurnSlot`）。
    pub(crate) fn has_slot(&self) -> bool {
        self.slot.is_some()
    }

    pub(crate) fn attach_unloaded_slot(&mut self, slot: Arc<TurnSlot>) {
        self.staged = None;
        self.slot = Some(slot);
        self.view_pin = OnceLock::new();
    }

    /// 若尚未挂载 `TurnSlot`（例如新建会话首次落盘），为其绑定有界缓存槽。
    pub(crate) fn ensure_slot_with(
        &mut self,
        session_id: &str,
        cache: &Arc<BoundedTurnCache>,
        make_loader: impl FnOnce() -> Arc<dyn TurnLoader>,
    ) {
        if self.slot.is_none() {
            let loader = make_loader();
            self.slot = Some(TurnSlot::new(
                session_id.to_owned(),
                Arc::clone(cache),
                loader,
            ));
        }
    }

    /// 启动期已预载的活跃会话：挂入有界缓存槽并在收尾后允许按 LRU 驱逐。
    pub(crate) fn seed_into_slot_with(
        &mut self,
        session_id: &str,
        cache: &Arc<BoundedTurnCache>,
        active: bool,
        make_loader: impl FnOnce() -> Arc<dyn TurnLoader>,
    ) {
        self.ensure_slot_with(session_id, cache, make_loader);
        if let Some(slot) = self.slot.as_ref() {
            if let Some(arc) = self.staged.take() {
                slot.seed_loaded(arc, active);
            }
            self.view_pin = OnceLock::new();
        }
    }

    /// 写入提交落盘成功后将最新 `SharedTurnVec` 交回有界缓存槽并释放 `SavedStore` 上的 `staged` 强引用与残留 `view_pin`。
    pub(crate) fn commit_to_slot(&mut self, active: bool) {
        if let Some(slot) = self.slot.as_ref() {
            if let Some(arc) = self.staged.take() {
                slot.store_committed(arc, active);
            } else {
                slot.set_dirty(false);
                slot.set_active(active);
            }
        }
        self.clear_view_pin();
    }

    /// 显式清零局部只读视图强引用（`view_pin`），杜绝持写锁只读访问或缓存驱逐后在权威存档中永久滞留 `SharedTurnVec`。
    pub(crate) fn clear_view_pin(&mut self) {
        if self.view_pin.get().is_some() {
            self.view_pin = OnceLock::new();
        }
    }

    /// 当前是否持有已初始化的局部只读视图强引用 `view_pin`。
    pub(crate) fn has_pinned_view(&self) -> bool {
        self.view_pin.get().is_some()
    }

    /// 量化逃逸 `TurnSlot` 管辖的悬空 `view_pin` 强引用估算字节：
    /// 仅当 `staged.is_none()` 且底层缓存槽已被驱逐（`!slot.is_loaded()`）却仍滞留 `view_pin` 时返回估算字节，否则返回 `0`。
    pub(crate) fn pinned_view_bytes(&self) -> usize {
        if self.staged.is_some() || self.slot.as_ref().is_none_or(|slot| slot.is_loaded()) {
            return 0;
        }
        self.view_pin
            .get()
            .map_or(0, |arc| crate::turn_cache::estimate_turns_bytes(arc))
    }

    pub(crate) fn sync_slot_active(&self, active: bool) {
        if let Some(slot) = self.slot.as_ref() {
            slot.set_active(active);
        }
    }

    fn current_arc(&self) -> &SharedTurnVec {
        if let Some(ref staged) = self.staged {
            return staged;
        }
        self.view_pin.get_or_init(|| {
            if let Some(slot) = self.slot.as_ref() {
                slot.try_get_or_load()
                    .unwrap_or_else(|()| empty_shared_turn_vec())
            } else {
                empty_shared_turn_vec()
            }
        })
    }

    fn try_materialize_staged(&mut self) -> Result<&SharedTurnVec, ()> {
        if self.io_load_failed && self.staged.as_ref().is_some_and(|s| !s.is_empty()) {
            return Err(());
        }
        if let Some(ref staged) = self.staged {
            if self.io_load_failed {
                return Err(());
            }
            return Ok(staged);
        }
        if let Some(slot) = self.slot.as_ref() {
            match slot.try_get_or_load() {
                Ok(arc) => {
                    self.policy.on_slot_loaded(slot);
                    self.io_load_failed = false;
                    self.view_pin = OnceLock::new();
                    Ok(self.staged.insert(arc))
                }
                Err(()) => {
                    self.io_load_failed = true;
                    Err(())
                }
            }
        } else {
            self.staged = Some(empty_shared_turn_vec());
            Ok(self.staged.as_ref().unwrap())
        }
    }

    fn ensure_staged_with_dirty(
        &mut self,
        mark_dirty: bool,
    ) -> (&mut Vec<Arc<Value>>, &mut TurnDirtyLog) {
        if self.try_materialize_staged().is_err() && self.staged.is_none() {
            self.staged = Some(empty_shared_turn_vec());
        }
        self.view_pin = OnceLock::new();
        if mark_dirty && let Some(slot) = self.slot.as_ref() {
            slot.set_dirty(true);
        }
        (
            Arc::make_mut(self.staged.as_mut().unwrap()),
            &mut self.mirror_dirty,
        )
    }

    fn ensure_staged_mut(&mut self, mark_dirty: bool) -> &mut Vec<Arc<Value>> {
        self.ensure_staged_with_dirty(mark_dirty).0
    }

    /// 固有只读方法（优先级高于 `Deref<Target = [Arc<Value>]>`，无缝返回 `&Value`）。
    pub(crate) fn len(&self) -> usize {
        self.current_arc().len()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.current_arc().is_empty()
    }

    #[allow(dead_code)]
    pub(crate) fn first(&self) -> Option<&Value> {
        self.current_arc().first().map(Arc::as_ref)
    }

    pub(crate) fn last(&self) -> Option<&Value> {
        self.current_arc().last().map(Arc::as_ref)
    }

    pub(crate) fn get(&self, index: usize) -> Option<&Value> {
        self.current_arc().get(index).map(Arc::as_ref)
    }

    pub(crate) fn iter(&self) -> impl DoubleEndedIterator<Item = &Value> + ExactSizeIterator {
        self.current_arc().iter().map(Arc::as_ref)
    }

    pub(crate) fn as_arcs(&self) -> &[Arc<Value>] {
        self.current_arc().as_slice()
    }

    #[allow(dead_code)]
    pub(crate) fn to_vec(&self) -> Vec<Value> {
        self.current_arc().iter().map(|t| (**t).clone()).collect()
    }

    /// 以新内容整体替换并记入改动；已加载时优先复用未变轮次的 `Arc<Value>` 并通过纯内存逐轮比对精确记录变化下标。
    pub(crate) fn set(&mut self, items: Vec<Value>) {
        let old_arc = self.loaded_arc();
        if let Some(ref old) = old_arc {
            if items.len() < old.len() {
                self.mirror_dirty.mark_truncated();
            }
            for (idx, item) in items.iter().enumerate() {
                if old.get(idx).map(Arc::as_ref) != Some(item) {
                    self.mirror_dirty.mark_index(idx);
                }
            }
        } else {
            self.mirror_dirty.mark_full();
        }
        let wrapped = wrap_turns_reusing_old(items, old_arc.as_deref().map(Vec::as_slice));
        self.staged = Some(wrapped);
        self.view_pin = OnceLock::new();
        if let Some(slot) = self.slot.as_ref() {
            slot.set_dirty(true);
        }
        self.policy.on_reset(self.slot.as_deref());
        self.io_load_failed = false;
        self.policy.on_mutate();
    }

    /// 固有清空方法：避免删除/重绑冷会话时触发无意义冷读盘；
    /// ARCH-R21（D7-A）：写盘确认前不得销毁与已发布/回滚快照共享的 `Arc<TurnSlot>`，
    /// 仅在落盘成功后经 `clear_slot_after_commit` 注销旧缓存槽。
    pub(crate) fn clear(&mut self) {
        self.mirror_dirty.mark_truncated();
        if let Some(slot) = self.slot.as_ref() {
            slot.set_dirty(true);
        }
        self.staged = Some(empty_shared_turn_vec());
        self.view_pin = OnceLock::new();
        self.policy.on_reset(self.slot.as_deref());
        self.io_load_failed = false;
        self.policy.on_mutate();
    }

    /// 落盘确认删除成功后释放旧有界缓存槽强引用并清零残留 `view_pin`。
    pub(crate) fn clear_slot_after_commit(&mut self) {
        if let Some(slot) = self.slot.as_ref() {
            slot.clear_and_unregister();
        }
        self.clear_view_pin();
    }

    /// 固有追加方法：O(1) 仅将新增轮次下标标脏，其余既有轮次保持原 `Arc` 指针零拷贝。
    pub(crate) fn push(&mut self, value: Value) {
        self.policy.on_mutate();
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let new_idx = vec.len();
        vec.push(Arc::new(value));
        dirty.mark_index(new_idx);
    }

    /// 批量追加多轮（避免触发全量 `capture_diff_baseline`，逐项精确标脏新下标）。
    pub(crate) fn extend_from_slice(&mut self, tail: &[Value]) {
        if tail.is_empty() {
            return;
        }
        self.policy.on_mutate();
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let start = vec.len();
        vec.reserve(tail.len());
        for (offset, turn) in tail.iter().enumerate() {
            vec.push(Arc::new(turn.clone()));
            dirty.mark_index(start + offset);
        }
    }

    /// COW 暂存并标脏单个目标下标，返回其可变引用；
    /// 即使目标下标为空或越界，也先触发 `on_mutate` 与 `ensure_staged_with_dirty(true)` 以保持既有副作用顺序。
    fn get_mut_by_index(
        &mut self,
        resolve_index: impl FnOnce(usize) -> Option<usize>,
    ) -> Option<&mut Value> {
        self.policy.on_mutate();
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let index = resolve_index(vec.len())?;
        if index < vec.len() {
            dirty.mark_index(index);
        }
        vec.get_mut(index).map(Arc::make_mut)
    }

    /// 固有末轮可变引用：O(1) 外层指针复制 + 仅对末轮单轮 `Arc::make_mut`，其余轮次 0 拷贝。
    pub(crate) fn last_mut(&mut self) -> Option<&mut Value> {
        self.get_mut_by_index(|len| len.checked_sub(1))
    }

    /// 固有按索引可变引用：O(1) 外层指针复制 + 仅对目标轮次单轮 `Arc::make_mut`。
    pub(crate) fn get_mut(&mut self, index: usize) -> Option<&mut Value> {
        self.get_mut_by_index(|_| Some(index))
    }

    /// 先只读查找首个满足条件的轮次下标，仅命中时对该单轮触发 `Arc::make_mut` 与精确单轮脏标记。
    pub(crate) fn find_mut(
        &mut self,
        mut predicate: impl FnMut(&Value) -> bool,
    ) -> Option<&mut Value> {
        let idx = self
            .current_arc()
            .iter()
            .position(|t| predicate(t.as_ref()))?;
        self.get_mut(idx)
    }

    /// 倒序只读查找首个满足条件的轮次下标，仅命中时对该单轮触发 `Arc::make_mut` 与精确单轮脏标记。
    pub(crate) fn rfind_mut(
        &mut self,
        mut predicate: impl FnMut(&Value) -> bool,
    ) -> Option<&mut Value> {
        let idx = self
            .current_arc()
            .iter()
            .rposition(|t| predicate(t.as_ref()))?;
        self.get_mut(idx)
    }

    /// 过滤保留轮次：若无任何轮次被淘汰则 0 拷贝返回；仅发生删除时才标全量变更。
    pub(crate) fn retain(&mut self, mut keep: impl FnMut(&Value) -> bool) {
        let keep_flags: Vec<bool> = self
            .current_arc()
            .iter()
            .map(|t| keep(t.as_ref()))
            .collect();
        if keep_flags.iter().all(|&k| k) {
            return;
        }
        self.policy.on_mutate();
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let mut iter = keep_flags.into_iter();
        vec.retain(|_| iter.next().unwrap_or(true));
        dirty.mark_full();
    }

    /// 固有截断方法：仅记录缩容标记而不把未变前缀标脏。
    pub(crate) fn truncate(&mut self, len: usize) {
        self.policy.on_mutate();
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        if len < vec.len() {
            dirty.mark_truncated();
            vec.truncate(len);
        }
    }

    /// 固有弹出末轮方法：仅记录缩容标记。
    #[allow(dead_code)]
    pub(crate) fn pop(&mut self) -> Option<Value> {
        self.policy.on_mutate();
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let popped = vec.pop().map(Arc::unwrap_or_clone);
        if popped.is_some() {
            dirty.mark_truncated();
        }
        popped
    }

    /// 仅当正文已在内存（`staged` 或 `TurnSlot` 缓存命中）时返回按轮次共享 `SharedTurnVec`，绝不唤醒冷会话读盘。
    pub(crate) fn loaded_arc(&self) -> Option<SharedTurnVec> {
        if let Some(ref staged) = self.staged {
            return Some(Arc::clone(staged));
        }
        self.slot.as_ref().and_then(|slot| slot.get_if_loaded())
    }

    /// OPT-060：显式非唤醒只读长度查询。
    /// 仅检查 `staged` 与 `TurnSlot::get_if_loaded()`，绝不调用 `try_get_or_load` / `current_arc`，
    /// 绝不写入 `view_pin`；冷态返回 `None`，供只读诊断与清理路径安全回退到 SQLite 轻元数据。
    pub(crate) fn loaded_len(&self) -> Option<usize> {
        if let Some(ref staged) = self.staged {
            return Some(staged.len());
        }
        self.slot
            .as_ref()
            .and_then(|slot| slot.get_if_loaded())
            .map(|arc| arc.len())
    }

    /// OPT-060：显式非唤醒只读判空查询，语义与 `loaded_len()` 一致，绝不唤醒冷槽或写入 `view_pin`。
    pub(crate) fn loaded_is_empty(&self) -> Option<bool> {
        self.loaded_len().map(|len| len == 0)
    }

    /// 是否存在尚未被镜像/提交领走的内存轮次改动。
    pub(crate) fn has_unmirrored_dirty(&self) -> bool {
        !self.mirror_dirty.is_empty()
    }

    /// 领走并清空已累积的脏轮次记录（在提交增量写入时调用）。
    pub(crate) fn take_mirror_dirty(&mut self) -> TurnDirtyLog {
        std::mem::take(&mut self.mirror_dirty)
    }

    /// 可失败的物化入口：确保正文可用并返回 `SharedTurnVec`，遇瞬时 IO/SQLite 读错时拒绝写盘保护历史。
    pub(crate) fn try_materialize_arc(&mut self) -> Result<SharedTurnVec, ()> {
        self.try_materialize_staged().map(Arc::clone)
    }

    /// 兼容原切片物化入口。
    pub(crate) fn try_materialize(&mut self) -> Result<&[Arc<Value>], ()> {
        self.try_materialize_staged().map(|arc| arc.as_slice())
    }

    pub(crate) fn was_corrupt(&self) -> bool {
        self.policy.policy_was_corrupt()
            || self.slot.as_ref().is_some_and(|slot| slot.was_corrupt())
    }

    pub(crate) fn needs_corrupt_flush(&self) -> bool {
        self.policy.policy_needs_corrupt_flush()
            || self
                .slot
                .as_ref()
                .is_some_and(|slot| slot.needs_corrupt_flush())
    }

    pub(crate) fn clear_corrupt_flush_pending(&mut self) {
        self.policy.clear_policy_corrupt_flush_pending();
        if let Some(slot) = self.slot.as_ref() {
            slot.clear_corrupt_flush_pending();
        }
    }

    /// 当前会话正文是否已加载到内存（绝不唤醒冷会话读盘）。
    pub(crate) fn is_loaded(&self) -> bool {
        self.staged.is_some() || self.slot.as_ref().is_none_or(|slot| slot.is_loaded())
    }

    /// 轻量判断会话是否已有正文内容：已加载看内存；未加载时优先按主键查 SQLite `session_meta.turn_count`（阶段 C 真源），
    /// 尚未入库时才惰性回退检查旧侧文件长度是否大于空数组 `[]`（2 字节；保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：v0.3.0），不读盘解析 JSON。
    pub(crate) fn has_any_content_with_legacy(
        &self,
        id: &str,
        session_store: &SessionStoreBridge,
        legacy_path: Option<PathBuf>,
    ) -> bool {
        if let Some(loaded) = self.loaded_arc() {
            return !loaded.is_empty();
        }
        if let Some(turn_count) = session_store.session_turn_count_blocking(id) {
            return turn_count > 0;
        }
        legacy_path.is_some_and(|path| std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 2))
    }

    /// 不记入改动的按轮次共享可变切片（启动归一化与统计回填使用；调用方经 `TurnMut` 仅克隆实际改动的轮次）。
    pub(crate) fn untracked_arcs_mut(&mut self) -> &mut Vec<Arc<Value>> {
        self.ensure_staged_mut(false)
    }

    /// 记入改动的按轮次共享可变切片（调用方经 `TurnMut` 仅对实际改动轮次触发单轮 COW）。
    pub(crate) fn tracked_arcs_mut(&mut self) -> &mut Vec<Arc<Value>> {
        if self.try_materialize_staged().is_err() && self.staged.is_none() {
            self.staged = Some(empty_shared_turn_vec());
        }
        if let Some(ref staged) = self.staged {
            self.mirror_dirty.capture_diff_baseline(staged);
        }
        self.policy.on_mutate();
        self.ensure_staged_mut(true)
    }

    /// 仅供单元测试核验写时复制（COW）底层 `Arc` 指针共享与分离。
    #[cfg(test)]
    pub(crate) fn items_arc(&self) -> &SharedTurnVec {
        self.current_arc()
    }
}

/// 汇总已发布读快照与可选权威写存档两侧逃逸 `TurnSlot` 的悬空 `view_pin` 会话数与总字节数
/// （按会话 ID 去重取较大值；稳态全为 `0` 时零堆分配）。
pub(crate) fn summarize_pinned_views<'a, 'b, P: TurnListPolicy + 'a + 'b>(
    snap_iter: impl IntoIterator<Item = (&'a str, &'a TurnList<P>)>,
    write_iter: Option<impl IntoIterator<Item = (&'b str, &'b TurnList<P>)>>,
) -> (usize, usize) {
    let mut by_id: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (id, turns) in snap_iter {
        let bytes = turns.pinned_view_bytes();
        if bytes > 0 {
            by_id.insert(id.to_owned(), bytes);
        }
    }
    if let Some(write_iter) = write_iter {
        for (id, turns) in write_iter {
            let bytes = turns.pinned_view_bytes();
            if bytes > 0 {
                by_id
                    .entry(id.to_owned())
                    .and_modify(|prev| *prev = (*prev).max(bytes))
                    .or_insert(bytes);
            }
        }
    }
    (by_id.len(), by_id.values().copied().sum())
}

impl<P: TurnListPolicy> From<Vec<Value>> for TurnList<P> {
    fn from(items: Vec<Value>) -> Self {
        let mut mirror_dirty = TurnDirtyLog::default();
        if !items.is_empty() {
            mirror_dirty.mark_full();
        }
        Self {
            staged: Some(wrap_turns(items)),
            slot: None,
            view_pin: OnceLock::new(),
            io_load_failed: false,
            mirror_dirty,
            policy: P::default(),
        }
    }
}

impl<P: TurnListPolicy> Deref for TurnList<P> {
    type Target = [Arc<Value>];

    fn deref(&self) -> &[Arc<Value>] {
        self.current_arc().as_slice()
    }
}

impl<P: TurnListPolicy> Index<usize> for TurnList<P> {
    type Output = Value;

    fn index(&self, index: usize) -> &Self::Output {
        self.current_arc()[index].as_ref()
    }
}

impl<P: TurnListPolicy> Index<Range<usize>> for TurnList<P> {
    type Output = [Arc<Value>];

    fn index(&self, range: Range<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl<P: TurnListPolicy> Index<RangeFrom<usize>> for TurnList<P> {
    type Output = [Arc<Value>];

    fn index(&self, range: RangeFrom<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl<P: TurnListPolicy> Index<RangeTo<usize>> for TurnList<P> {
    type Output = [Arc<Value>];

    fn index(&self, range: RangeTo<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl<P: TurnListPolicy> Index<RangeToInclusive<usize>> for TurnList<P> {
    type Output = [Arc<Value>];

    fn index(&self, range: RangeToInclusive<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl<P: TurnListPolicy> Index<RangeFull> for TurnList<P> {
    type Output = [Arc<Value>];

    fn index(&self, _: RangeFull) -> &Self::Output {
        self.current_arc().as_slice()
    }
}

impl<P: TurnListPolicy> IndexMut<usize> for TurnList<P> {
    fn index_mut(&mut self, index: usize) -> &mut Self::Output {
        self.get_mut_by_index(|_| Some(index))
            .expect("turn index out of bounds")
    }
}

impl<'a, P: TurnListPolicy> IntoIterator for &'a TurnList<P> {
    type Item = &'a Value;
    type IntoIter =
        std::iter::Map<std::slice::Iter<'a, Arc<Value>>, fn(&'a Arc<Value>) -> &'a Value>;

    fn into_iter(self) -> Self::IntoIter {
        self.current_arc().iter().map(Arc::as_ref)
    }
}

impl<'a, P: TurnListPolicy> IntoIterator for &'a mut TurnList<P> {
    type Item = &'a mut Value;
    type IntoIter = std::iter::Map<
        std::slice::IterMut<'a, Arc<Value>>,
        fn(&'a mut Arc<Value>) -> &'a mut Value,
    >;

    fn into_iter(self) -> Self::IntoIter {
        self.tracked_arcs_mut().iter_mut().map(Arc::make_mut)
    }
}

impl<P: TurnListPolicy> PartialEq for TurnList<P> {
    fn eq(&self, other: &Self) -> bool {
        let a = self.current_arc();
        let b = other.current_arc();
        Arc::ptr_eq(a, b)
            || (a.len() == b.len()
                && a.iter()
                    .zip(b.iter())
                    .all(|(x, y)| Arc::ptr_eq(x, y) || x == y))
    }
}

impl<P: TurnListPolicy> Eq for TurnList<P> {}

impl<P: TurnListPolicy> PartialEq<Vec<Value>> for TurnList<P> {
    fn eq(&self, other: &Vec<Value>) -> bool {
        let a = self.current_arc();
        a.len() == other.len() && a.iter().zip(other.iter()).all(|(x, y)| x.as_ref() == y)
    }
}

impl<P: TurnListPolicy> PartialEq<TurnList<P>> for Vec<Value> {
    fn eq(&self, other: &TurnList<P>) -> bool {
        other == self
    }
}

impl<P: TurnListPolicy> std::fmt::Debug for TurnList<P> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.current_arc().fmt(formatter)
    }
}

impl<P: TurnListPolicy> Serialize for TurnList<P> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.policy.serialize_as_empty() {
            // 分离正文只存 SQLite/侧文件，不把正文重复写入元数据记录。
            serializer.collect_seq(std::iter::empty::<&Value>())
        } else {
            SerializeTurns(self.current_arc().as_slice()).serialize(serializer)
        }
    }
}

impl<'de, P: TurnListPolicy> Deserialize<'de> for TurnList<P> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Vec::<Value>::deserialize(deserializer).map(|items| Self {
            staged: Some(wrap_turns(items)),
            slot: None,
            view_pin: OnceLock::new(),
            io_load_failed: false,
            mirror_dirty: TurnDirtyLog::default(),
            policy: P::default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::panic::{AssertUnwindSafe, catch_unwind};

    use serde_json::json;

    use super::*;

    #[derive(Default, Clone)]
    struct CountingPolicy {
        mutated: usize,
    }

    impl TurnListPolicy for CountingPolicy {
        fn on_mutate(&mut self) {
            self.mutated += 1;
        }
    }

    #[test]
    fn get_mut_by_index_preserves_mutation_side_effects_and_dirty_marks() {
        #[derive(Clone, Copy)]
        enum Op {
            GetMut(usize),
            LastMut,
            IndexMut(usize),
        }

        let cases = [
            ("get_mut_hit", 2usize, Op::GetMut(1), Some(1usize), false),
            ("get_mut_oob", 2, Op::GetMut(5), None, false),
            ("last_mut_non_empty", 2, Op::LastMut, Some(1), false),
            ("last_mut_empty", 0, Op::LastMut, None, false),
            ("index_mut_hit", 2, Op::IndexMut(0), Some(0), false),
            ("index_mut_oob_panics", 1, Op::IndexMut(2), None, true),
        ];

        for (name, count, op, expected_idx, expect_panic) in cases {
            let initial: Vec<Value> = (0..count)
                .map(|i| json!({"id": format!("t-{i}")}))
                .collect();
            let mut list: TurnList<CountingPolicy> = TurnList::from(initial);
            // 清空 staged 外的脏记录，并保留未修改轮次指针以校验单轮 COW。
            let _ = list.take_mirror_dirty();
            let ptrs_before: Vec<*const Value> = list.as_arcs().iter().map(Arc::as_ptr).collect();

            let result = catch_unwind(AssertUnwindSafe(|| match op {
                Op::GetMut(i) => {
                    if let Some(v) = list.get_mut(i) {
                        v["touched"] = json!(true);
                        true
                    } else {
                        false
                    }
                }
                Op::LastMut => {
                    if let Some(v) = list.last_mut() {
                        v["touched"] = json!(true);
                        true
                    } else {
                        false
                    }
                }
                Op::IndexMut(i) => {
                    list[i]["touched"] = json!(true);
                    true
                }
            }));

            assert_eq!(result.is_err(), expect_panic, "case {name}");
            // 无论命中、空表、越界还是 panic，都必须先触发 on_mutate() 与 staging。
            assert_eq!(list.policy().mutated, 1, "case {name}");
            assert!(list.staged.is_some(), "case {name}");
            let dirty = list.take_mirror_dirty();
            match expected_idx {
                Some(idx) => {
                    assert_eq!(result.unwrap(), true, "case {name}");
                    assert_eq!(list[idx]["touched"], json!(true), "case {name}");
                    assert_eq!(
                        dirty.indices.iter().copied().collect::<Vec<_>>(),
                        vec![idx],
                        "case {name}"
                    );
                    for (i, ptr) in ptrs_before.iter().enumerate() {
                        if i != idx {
                            assert_eq!(
                                Arc::as_ptr(&list.as_arcs()[i]),
                                *ptr,
                                "case {name} 其余轮次应 0 拷贝"
                            );
                        }
                    }
                }
                None => {
                    if !expect_panic {
                        assert_eq!(result.unwrap(), false, "case {name}");
                    }
                    assert!(dirty.is_empty(), "case {name}");
                }
            }
        }
    }

    struct StaticLoader(Vec<Value>);

    impl TurnLoader for StaticLoader {
        fn load_turns(&self) -> Result<TurnLoadOutcome, ()> {
            Ok(TurnLoadOutcome {
                turns: self.0.clone(),
                corrupt: false,
            })
        }
    }

    #[test]
    fn view_pin_eviction_is_detected_and_cleared_by_clear_commit_and_slot_drop() {
        let payload = "Z".repeat(4096);
        let sample = vec![json!({ "id": "t-pin-1", "output": payload })];

        for mode in [
            "clear_view_pin",
            "commit_to_slot",
            "clear_slot_after_commit",
        ] {
            let cache = BoundedTurnCache::new(64 * 1024);
            let slot = TurnSlot::new(
                format!("sess-{mode}"),
                Arc::clone(&cache),
                Arc::new(StaticLoader(sample.clone())),
            );
            let mut list: TurnList<CountingPolicy> = TurnList::unloaded_with_slot(slot);

            // 通过 &TurnList 只读访问触发冷加载并初始化局部 view_pin。
            assert_eq!(list.len(), 1);
            assert!(
                list.has_pinned_view(),
                "mode {mode}: 只读访问后应初始化 view_pin"
            );
            let weak = Arc::downgrade(list.items_arc());
            // 槽位仍驻留缓存时，view_pin 尚未逃逸 TurnSlot 管辖，pinned_view_bytes 应为 0。
            assert_eq!(list.pinned_view_bytes(), 0, "mode {mode}");

            // 驱逐全部空闲槽位后，TurnSlot 释放强引用，但未清理的 view_pin 仍钉住整份 SharedTurnVec。
            assert_eq!(cache.evict_idle_to_budget(0), 1, "mode {mode}");
            assert!(!list.is_loaded(), "mode {mode}");
            assert!(list.has_pinned_view(), "mode {mode}");
            let leaked_bytes = list.pinned_view_bytes();
            assert!(
                leaked_bytes > 4000,
                "mode {mode}: 驱逐后残留 view_pin 应精确上报逃逸字节，actual={leaked_bytes}"
            );
            assert!(
                weak.upgrade().is_some(),
                "mode {mode}: 未清理 view_pin 时底层 SharedTurnVec 仍被强引用滞留"
            );

            // 验证 summarize_pinned_views 对双侧去重并准确汇总。
            let (sessions, bytes) = summarize_pinned_views([("s1", &list)], Some([("s1", &list)]));
            assert_eq!((sessions, bytes), (1, leaked_bytes), "mode {mode}");

            match mode {
                "clear_view_pin" => list.clear_view_pin(),
                "commit_to_slot" => list.commit_to_slot(false),
                "clear_slot_after_commit" => list.clear_slot_after_commit(),
                _ => unreachable!(),
            }

            assert!(
                !list.has_pinned_view(),
                "mode {mode}: 清理后 has_pinned_view 必须为 false"
            );
            assert_eq!(
                list.pinned_view_bytes(),
                0,
                "mode {mode}: 清理后 pinned_view_bytes 必须归零"
            );
            assert!(
                weak.upgrade().is_none(),
                "mode {mode}: 清理后 SharedTurnVec 强引用计数必须彻底归零释放"
            );
            let (after_sessions, after_bytes) =
                summarize_pinned_views([("s1", &list)], Some([("s1", &list)]));
            assert_eq!((after_sessions, after_bytes), (0, 0), "mode {mode}");
        }
    }

    #[test]
    fn opt060_h1_loaded_len_and_is_empty_never_wake_cold_slot_or_pin_view() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingLoader {
            turns: Vec<Value>,
            loads: Arc<AtomicUsize>,
        }

        impl TurnLoader for CountingLoader {
            fn load_turns(&self) -> Result<TurnLoadOutcome, ()> {
                self.loads.fetch_add(1, Ordering::Relaxed);
                Ok(TurnLoadOutcome {
                    turns: self.turns.clone(),
                    corrupt: false,
                })
            }
        }

        // 1. 冷态 TurnList：loaded_len/loaded_is_empty 返回 None，0 次触发 TurnLoader，且不置 view_pin。
        let cache = BoundedTurnCache::new(64 * 1024);
        let loads = Arc::new(AtomicUsize::new(0));
        let slot = TurnSlot::new(
            "sess-cold".to_owned(),
            Arc::clone(&cache),
            Arc::new(CountingLoader {
                turns: vec![json!({ "id": "t-1" }), json!({ "id": "t-2" })],
                loads: Arc::clone(&loads),
            }),
        );
        let cold_list: TurnList<CountingPolicy> = TurnList::unloaded_with_slot(slot);
        assert_eq!(cold_list.loaded_len(), None);
        assert_eq!(cold_list.loaded_is_empty(), None);
        assert_eq!(loads.load(Ordering::Relaxed), 0);
        assert!(!cold_list.is_loaded());
        assert!(!cold_list.has_pinned_view());

        // 2. staged 态（空与非空）：直接返回精确 Some(len) / Some(is_empty)，且不置 view_pin。
        let empty_staged: TurnList<CountingPolicy> = TurnList::default();
        assert_eq!(empty_staged.loaded_len(), Some(0));
        assert_eq!(empty_staged.loaded_is_empty(), Some(true));
        assert!(!empty_staged.has_pinned_view());

        let mut hot_list: TurnList<CountingPolicy> =
            TurnList::from(vec![json!({ "id": "t-a" }), json!({ "id": "t-b" })]);
        assert_eq!(hot_list.loaded_len(), Some(2));
        assert_eq!(hot_list.loaded_is_empty(), Some(false));
        assert!(!hot_list.has_pinned_view());

        // 3. 交回热态 TurnSlot（staged=None、slot 在缓存内）：精确返回 Some(2) / Some(false)，0 次 view_pin。
        let hot_loads = Arc::new(AtomicUsize::new(0));
        hot_list.seed_into_slot_with("sess-hot", &cache, false, || {
            Arc::new(CountingLoader {
                turns: vec![json!({ "id": "t-a" }), json!({ "id": "t-b" })],
                loads: Arc::clone(&hot_loads),
            })
        });
        assert!(!hot_list.has_staged());
        assert!(hot_list.is_loaded());
        assert_eq!(hot_list.loaded_len(), Some(2));
        assert_eq!(hot_list.loaded_is_empty(), Some(false));
        assert_eq!(hot_loads.load(Ordering::Relaxed), 0);
        assert!(!hot_list.has_pinned_view());

        // 4. 空热态 TurnSlot：精确返回 Some(0) / Some(true)。
        let mut empty_hot: TurnList<CountingPolicy> = TurnList::from(Vec::new());
        empty_hot.seed_into_slot_with("sess-hot-empty", &cache, false, || {
            Arc::new(CountingLoader {
                turns: Vec::new(),
                loads: Arc::new(AtomicUsize::new(0)),
            })
        });
        assert!(!empty_hot.has_staged());
        assert_eq!(empty_hot.loaded_len(), Some(0));
        assert_eq!(empty_hot.loaded_is_empty(), Some(true));
        assert!(!empty_hot.has_pinned_view());

        // 5. LRU 驱逐回冷态后：loaded_len/loaded_is_empty 再次返回 None，0 次重新加载、0 次 view_pin。
        assert!(cache.evict_idle_to_budget(0) >= 1);
        assert!(!hot_list.is_loaded());
        assert_eq!(hot_list.loaded_len(), None);
        assert_eq!(hot_list.loaded_is_empty(), None);
        assert_eq!(hot_loads.load(Ordering::Relaxed), 0);
        assert!(!hot_list.has_pinned_view());
    }
}
