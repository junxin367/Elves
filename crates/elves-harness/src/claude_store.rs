//! Claude 会话存档的分文件持久化与改动追踪。
//!
//! 用户要求缩短操作等待：原先每次状态变更都整份重写 `remote-claude-sessions.json`，
//! 实测该文件已达 62 MB（逼近 64 MiB 上限），克隆、序列化和同步落盘合计约 1.1 秒，持锁期间其他请求全部排队。
//! 现在的约定（改动前先核对这里，不要把正文放回主存档）：
//! - 会话元数据进入 Harness SQLite，旧内联布局只由安装迁移处理；业务不会双写 JSON。
//! - 规范 ID 的共享会话（`shared`）正文是原生 JSONL 的投影缓存，单独放在 `claude-session-turns/<会话 ID>.json`，
//!   仅在该会话正文改动后才重写；非共享会话、不能安全生成规范侧文件名的身份，正文随会话持久记录保留。
//! - 改动由 `Turns` 与 `Conversations` 的可变访问自动记录，调用方不需要手工标记；
//!   每个文件各自限制 64 MiB，不再由所有会话共用一个上限。
//! - 写入统一经单个写入任务按提交顺序执行，序列化发生在持锁期间，较晚的内容不会被较早的内容覆盖。

use anyhow::Context;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::{Deref, Index, IndexMut, Range, RangeFrom, RangeFull, RangeTo, RangeToInclusive};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use super::{Conversation, Saved};
use crate::session_store_bridge::{SessionStoreBridge, TurnDirtyLog};
use crate::turn_cache::{
    BoundedTurnCache, SharedTurnVec, TurnLoadOutcome, TurnLoader, TurnSlot, empty_shared_turn_vec,
    wrap_turns, wrap_turns_reusing_old,
};

const MAIN_FILE: &str = "remote-claude-sessions.json";
const TURNS_DIRECTORY: &str = "claude-session-turns";
/// 单个文件的大小上限；主存档与每个正文文件各自计算。
pub(super) const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;

/// Claude 共享会话正文冷加载器（ARCH-R02 阶段 B / ARCH-R12）：
/// 1. 优先从必填 `session_store` SQLite 主存储读回并解压还原完整原文；
/// 2. SQLite 尚未入库时惰性回退只读旧 `claude-session-turns/<id>.json`（不删除、不截断旧文件；用户要求计划退役版本：v0.1.5）；
/// 3. 遇瞬时 IO/SQLite 占锁错误返回 `Err(())` 绝不缓存空结果，防止后续覆盖历史。
struct ClaudeTurnLoader {
    path: PathBuf,
    conversation_id: String,
    session_store: Arc<SessionStoreBridge>,
}

impl TurnLoader for ClaudeTurnLoader {
    fn load_turns(&self) -> Result<TurnLoadOutcome, ()> {
        match self
            .session_store
            .load_session_turns_hydrated_blocking(&self.conversation_id)
        {
            Ok(Some(turns)) => {
                return Ok(TurnLoadOutcome {
                    turns,
                    corrupt: false,
                });
            }
            Ok(None) => {}
            Err(failure) => {
                report(
                    "claude.store.sqlite-turns-unreadable",
                    json!({"conversation": self.conversation_id, "error": failure.to_string()}),
                );
                return Err(());
            }
        }
        match std::fs::read(&self.path) {
            Ok(bytes) => match serde_json::from_slice::<Vec<Value>>(&bytes) {
                Ok(turns) => Ok(TurnLoadOutcome {
                    turns,
                    corrupt: false,
                }),
                Err(failure) => {
                    report(
                        "claude.store.turns-corrupt",
                        json!({"conversation": self.conversation_id, "error": failure.to_string()}),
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
                report(
                    "claude.store.turns-unreadable",
                    json!({"conversation": self.conversation_id, "error": failure.to_string()}),
                );
                Err(())
            }
        }
    }
}

/// 会话正文（ARCH-R02 阶段 B / MEM-001 M1+M2）：
/// - 按轮次共享写时复制：`SharedTurnVec = Arc<Vec<Arc<Value>>>`。克隆整个会话为 O(1) 外层引用计数；
///   修改单轮（`get_mut`/`last_mut`/`index_mut`/`push`）仅复制外层指针数组与被改单轮，其余未改轮次严格 0 拷贝。
/// - 可驱逐有界缓存：已持久化的共享会话由 `slot: Option<Arc<TurnSlot>>` 托管，`staged` 在提交落盘后清空，
///   `view_pin` 在 `Clone` 时永远重置为空，保证 `SavedStore` 稳态不滞留强引用、`BoundedTurnCache` 可真实释放内存。
pub(super) struct Turns {
    /// 仅在持写锁修改期间或非侧文件内联/测试会话中持有正文；托管于 `slot` 且已提交落盘后为 `None`。
    staged: Option<SharedTurnVec>,
    /// 指向 `BoundedTurnCache` 中的可驱逐按需槽位（彻底替换永久 `OnceLock`）。
    slot: Option<Arc<TurnSlot>>,
    /// 局部借用视图缓存（供 `Deref`/`Index` 返回 `&Value`）；`Clone` 时永远重置为空，绝不向 `published` 传染强引用。
    view_pin: OnceLock<SharedTurnVec>,
    rev: u64,
    flushed: Option<u64>,
    finished_serial: u64,
    apart: bool,
    /// 记录是否因损坏侧文件解析失败而落回空正文（供共享重连识别 baseline_rebuild，直至 `set()` 重建完成）。
    corrupt_loaded: bool,
    /// 记录损坏侧文件是否仍需回写修复，写入确认后在 `Saved::finish` 清零，避免后续每次保存无限重写。
    corrupt_flush_pending: bool,
    /// 记录是否在 materialize 时遭遇瞬时 IO 读取失败，落盘前拒绝覆盖非空侧文件以保护历史。
    io_load_failed: bool,
    /// ARCH-R01：记录自上次领走镜像任务以来变更的原始轮次下标，仅同步脏轮次而不重写整会话。
    mirror_dirty: TurnDirtyLog,
}

impl Default for Turns {
    fn default() -> Self {
        Self {
            staged: Some(empty_shared_turn_vec()),
            slot: None,
            view_pin: OnceLock::new(),
            rev: 0,
            flushed: None,
            finished_serial: 0,
            apart: false,
            corrupt_loaded: false,
            corrupt_flush_pending: false,
            io_load_failed: false,
            mirror_dirty: TurnDirtyLog::default(),
        }
    }
}

impl Clone for Turns {
    fn clone(&self) -> Self {
        Self {
            staged: self.staged.clone(),
            slot: self.slot.clone(),
            // 关键：克隆绝不传染局部 `view_pin` 强引用，确保 `SavedSlot::publish` 后的快照可随缓存驱逐彻底释放内存。
            view_pin: OnceLock::new(),
            rev: self.rev,
            flushed: self.flushed,
            finished_serial: self.finished_serial,
            apart: self.apart,
            corrupt_loaded: self.corrupt_loaded,
            corrupt_flush_pending: self.corrupt_flush_pending,
            io_load_failed: self.io_load_failed,
            mirror_dirty: self.mirror_dirty.clone(),
        }
    }
}

impl Turns {
    fn attach_unloaded_slot(&mut self, slot: Arc<TurnSlot>) {
        self.staged = None;
        self.slot = Some(slot);
        self.view_pin = OnceLock::new();
    }

    /// 写入提交落盘成功后调用：将最新 `SharedTurnVec` 存回有界缓存槽并释放 `SavedStore` 上的 `staged` 强引用。
    pub(super) fn commit_to_slot(&mut self, active: bool) {
        if let Some(slot) = self.slot.as_ref() {
            if let Some(arc) = self.staged.take() {
                slot.store_committed(arc, active);
            } else {
                slot.set_dirty(false);
                slot.set_active(active);
            }
            self.view_pin = OnceLock::new();
        }
    }

    /// 若尚未挂载 `TurnSlot`（例如新建共享会话首次落盘），为其绑定有界缓存槽。
    pub(super) fn ensure_slot(
        &mut self,
        id: &str,
        path: PathBuf,
        cache: &Arc<BoundedTurnCache>,
        session_store: &Arc<SessionStoreBridge>,
    ) {
        if self.slot.is_none() {
            let loader = Arc::new(ClaudeTurnLoader {
                path,
                conversation_id: id.to_owned(),
                session_store: Arc::clone(session_store),
            });
            self.slot = Some(TurnSlot::new(id.to_owned(), Arc::clone(cache), loader));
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
        if self.staged.is_some() {
            if self.io_load_failed {
                return Err(());
            }
            return Ok(self.staged.as_ref().unwrap());
        }
        if let Some(slot) = self.slot.as_ref() {
            match slot.try_get_or_load() {
                Ok(arc) => {
                    if slot.was_corrupt() {
                        self.corrupt_loaded = true;
                        if slot.needs_corrupt_flush() {
                            self.corrupt_flush_pending = true;
                            self.flushed = None;
                        }
                    }
                    self.io_load_failed = false;
                    self.view_pin = OnceLock::new();
                    self.staged = Some(arc);
                    Ok(self.staged.as_ref().unwrap())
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
    ) -> (
        &mut Vec<Arc<Value>>,
        &mut crate::session_store_bridge::TurnDirtyLog,
    ) {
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

    pub(super) fn sync_slot_active(&self, active: bool) {
        if let Some(slot) = self.slot.as_ref() {
            slot.set_active(active);
        }
    }

    /// 固有只读方法（优先级高于 `Deref<Target = [Arc<Value>]>`，无缝返回 `&Value`）。
    pub(super) fn len(&self) -> usize {
        self.current_arc().len()
    }

    pub(super) fn is_empty(&self) -> bool {
        self.current_arc().is_empty()
    }

    #[allow(dead_code)]
    pub(super) fn first(&self) -> Option<&Value> {
        self.current_arc().first().map(Arc::as_ref)
    }

    pub(super) fn last(&self) -> Option<&Value> {
        self.current_arc().last().map(Arc::as_ref)
    }

    #[allow(dead_code)]
    pub(super) fn get(&self, index: usize) -> Option<&Value> {
        self.current_arc().get(index).map(Arc::as_ref)
    }

    pub(super) fn iter(&self) -> impl DoubleEndedIterator<Item = &Value> + ExactSizeIterator {
        self.current_arc().iter().map(Arc::as_ref)
    }

    pub(super) fn as_arcs(&self) -> &[Arc<Value>] {
        self.current_arc().as_slice()
    }

    #[allow(dead_code)]
    pub(super) fn to_vec(&self) -> Vec<Value> {
        self.current_arc().iter().map(|t| (**t).clone()).collect()
    }

    /// 以新内容整体替换并记入改动；已加载时优先复用未变轮次的 `Arc<Value>` 并通过纯内存逐轮比对精确记录变化下标。
    pub(super) fn set(&mut self, items: Vec<Value>) {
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
            slot.clear_corrupt_flush_pending();
        }
        self.corrupt_loaded = false;
        self.corrupt_flush_pending = false;
        self.io_load_failed = false;
        self.rev += 1;
    }

    /// 固有清空方法：避免删除/重绑冷会话时触发无意义冷读盘；
    /// ARCH-R21（D7-A）：写盘确认前不得销毁与回滚副本共享的 `Arc<TurnSlot>`，
    /// 仅在落盘成功后的 `finish` / `clear_slot_after_commit` 才注销旧缓存槽。
    pub(super) fn clear(&mut self) {
        self.mirror_dirty.mark_truncated();
        if let Some(slot) = self.slot.as_ref() {
            slot.set_dirty(true);
        }
        self.staged = Some(empty_shared_turn_vec());
        self.view_pin = OnceLock::new();
        self.corrupt_loaded = false;
        self.corrupt_flush_pending = false;
        self.io_load_failed = false;
        self.rev += 1;
    }

    /// 落盘确认删除成功后释放旧有界缓存槽强引用。
    pub(super) fn clear_slot_after_commit(&mut self) {
        if let Some(slot) = self.slot.as_ref() {
            slot.clear_and_unregister();
        }
    }

    /// 固有追加方法：O(1) 仅将新增轮次下标标脏，其余既有轮次保持原 `Arc` 指针零拷贝。
    pub(super) fn push(&mut self, value: Value) {
        self.rev += 1;
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let new_idx = vec.len();
        vec.push(Arc::new(value));
        dirty.mark_index(new_idx);
    }

    /// 固有末轮可变引用：O(1) 外层指针复制 + 仅对末轮单轮 `Arc::make_mut`，其余轮次 0 拷贝。
    pub(super) fn last_mut(&mut self) -> Option<&mut Value> {
        self.rev += 1;
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let len = vec.len();
        if len > 0 {
            dirty.mark_index(len - 1);
        }
        vec.last_mut().map(Arc::make_mut)
    }

    /// 固有按索引可变引用：O(1) 外层指针复制 + 仅对目标轮次单轮 `Arc::make_mut`。
    #[allow(dead_code)]
    pub(super) fn get_mut(&mut self, index: usize) -> Option<&mut Value> {
        self.rev += 1;
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        if index < vec.len() {
            dirty.mark_index(index);
        }
        vec.get_mut(index).map(Arc::make_mut)
    }

    /// 固有截断方法：仅记录缩容标记而不把未变前缀标脏。
    #[allow(dead_code)]
    pub(super) fn truncate(&mut self, len: usize) {
        self.rev += 1;
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        if len < vec.len() {
            dirty.mark_truncated();
            vec.truncate(len);
        }
    }

    /// 固有弹出末轮方法：仅记录缩容标记。
    #[allow(dead_code)]
    pub(super) fn pop(&mut self) -> Option<Value> {
        self.rev += 1;
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        let popped = vec.pop().map(|arc| Arc::unwrap_or_clone(arc));
        if popped.is_some() {
            dirty.mark_truncated();
        }
        popped
    }

    /// 仅当正文已在内存（`staged` 或 `TurnSlot` 缓存命中）时返回按轮次共享 `SharedTurnVec`，绝不唤醒冷会话读盘。
    pub(super) fn loaded_arc(&self) -> Option<SharedTurnVec> {
        if let Some(ref staged) = self.staged {
            return Some(Arc::clone(staged));
        }
        self.slot.as_ref().and_then(|slot| slot.get_if_loaded())
    }

    /// 是否存在尚未被镜像/提交领走的内存轮次改动。
    pub(super) fn has_unmirrored_dirty(&self) -> bool {
        !self.mirror_dirty.is_empty()
    }

    /// 领走并清空已累积的脏轮次记录（在提交增量写入时调用）。
    pub(super) fn take_mirror_dirty(&mut self) -> TurnDirtyLog {
        std::mem::take(&mut self.mirror_dirty)
    }

    /// 可失败的物化入口：确保正文可用并返回 `SharedTurnVec`，遇瞬时 IO/SQLite 读错时拒绝写盘保护历史。
    pub(super) fn try_materialize_arc(&mut self) -> Result<SharedTurnVec, ()> {
        self.try_materialize_staged().map(Arc::clone)
    }

    pub(super) fn was_corrupt(&self) -> bool {
        self.corrupt_loaded || self.slot.as_ref().is_some_and(|slot| slot.was_corrupt())
    }

    pub(super) fn needs_corrupt_flush(&self) -> bool {
        self.corrupt_flush_pending
            || self
                .slot
                .as_ref()
                .is_some_and(|slot| slot.needs_corrupt_flush())
    }

    pub(super) fn clear_corrupt_flush_pending(&mut self) {
        self.corrupt_flush_pending = false;
        if let Some(slot) = self.slot.as_ref() {
            slot.clear_corrupt_flush_pending();
        }
    }

    /// 当前会话正文是否已加载到内存（绝不唤醒冷会话读盘）。
    pub(super) fn is_loaded(&self) -> bool {
        self.staged.is_some() || self.slot.as_ref().is_none_or(|slot| slot.is_loaded())
    }

    /// 轻量判断会话是否已有正文内容：已加载看内存；未加载时优先按主键查 SQLite `session_meta.turn_count`（阶段 C 真源），
    /// 尚未入库时才惰性回退检查旧侧文件长度是否大于空数组 `[]`（2 字节；用户要求计划退役版本：v0.1.5），不读盘解析 JSON。
    pub(super) fn has_any_content(
        &self,
        directory: &Path,
        id: &str,
        session_store: &SessionStoreBridge,
    ) -> bool {
        if let Some(loaded) = self.loaded_arc() {
            return !loaded.is_empty();
        }
        if let Some(turn_count) = session_store.session_turn_count_blocking(id) {
            return turn_count > 0;
        }
        turns_path(directory, id)
            .is_some_and(|path| std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 2))
    }

    /// 不记入改动的按轮次共享可变切片（启动归一化与统计回填使用；调用方经 `TurnMut` 仅克隆实际改动的轮次）。
    pub(super) fn untracked_arcs_mut(&mut self) -> &mut Vec<Arc<Value>> {
        self.ensure_staged_mut(false)
    }

    /// 记入改动的按轮次共享可变切片（仅供需跨多轮按需 COW 的 `observe_claude_generation_timings` 等调用）。
    pub(super) fn tracked_arcs_mut(&mut self) -> &mut Vec<Arc<Value>> {
        if self.try_materialize_staged().is_err() && self.staged.is_none() {
            self.staged = Some(empty_shared_turn_vec());
        }
        if let Some(ref staged) = self.staged {
            self.mirror_dirty.capture_diff_baseline(staged);
        }
        self.rev += 1;
        self.ensure_staged_mut(true)
    }
}

impl From<Vec<Value>> for Turns {
    fn from(items: Vec<Value>) -> Self {
        let mut mirror_dirty = TurnDirtyLog::default();
        if !items.is_empty() {
            mirror_dirty.mark_full();
        }
        Self {
            staged: Some(wrap_turns(items)),
            slot: None,
            view_pin: OnceLock::new(),
            mirror_dirty,
            ..Self::default()
        }
    }
}

impl Deref for Turns {
    type Target = [Arc<Value>];

    fn deref(&self) -> &[Arc<Value>] {
        self.current_arc().as_slice()
    }
}

impl Index<usize> for Turns {
    type Output = Value;

    fn index(&self, index: usize) -> &Self::Output {
        self.current_arc()[index].as_ref()
    }
}

impl Index<Range<usize>> for Turns {
    type Output = [Arc<Value>];

    fn index(&self, range: Range<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl Index<RangeFrom<usize>> for Turns {
    type Output = [Arc<Value>];

    fn index(&self, range: RangeFrom<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl Index<RangeTo<usize>> for Turns {
    type Output = [Arc<Value>];

    fn index(&self, range: RangeTo<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl Index<RangeToInclusive<usize>> for Turns {
    type Output = [Arc<Value>];

    fn index(&self, range: RangeToInclusive<usize>) -> &Self::Output {
        &self.current_arc()[range]
    }
}

impl Index<RangeFull> for Turns {
    type Output = [Arc<Value>];

    fn index(&self, _: RangeFull) -> &Self::Output {
        self.current_arc().as_slice()
    }
}

impl IndexMut<usize> for Turns {
    fn index_mut(&mut self, index: usize) -> &mut Self::Output {
        self.rev += 1;
        let (vec, dirty) = self.ensure_staged_with_dirty(true);
        if index < vec.len() {
            dirty.mark_index(index);
        }
        Arc::make_mut(&mut vec[index])
    }
}

impl<'a> IntoIterator for &'a Turns {
    type Item = &'a Value;
    type IntoIter =
        std::iter::Map<std::slice::Iter<'a, Arc<Value>>, fn(&'a Arc<Value>) -> &'a Value>;

    fn into_iter(self) -> Self::IntoIter {
        self.current_arc().iter().map(Arc::as_ref)
    }
}

impl<'a> IntoIterator for &'a mut Turns {
    type Item = &'a mut Value;
    type IntoIter = std::iter::Map<
        std::slice::IterMut<'a, Arc<Value>>,
        fn(&'a mut Arc<Value>) -> &'a mut Value,
    >;

    fn into_iter(self) -> Self::IntoIter {
        self.tracked_arcs_mut().iter_mut().map(Arc::make_mut)
    }
}

impl PartialEq for Turns {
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

impl PartialEq<Vec<Value>> for Turns {
    fn eq(&self, other: &Vec<Value>) -> bool {
        let a = self.current_arc();
        a.len() == other.len() && a.iter().zip(other.iter()).all(|(x, y)| x.as_ref() == y)
    }
}

impl PartialEq<Turns> for Vec<Value> {
    fn eq(&self, other: &Turns) -> bool {
        other == self
    }
}

impl std::fmt::Debug for Turns {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.current_arc().fmt(formatter)
    }
}

impl Serialize for Turns {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.apart {
            // 当前会话结构保留 `turns` 数组；分离正文只存 SQLite/侧文件，不把正文重复写入元数据记录。
            serializer.collect_seq(std::iter::empty::<&Value>())
        } else {
            crate::turn_cache::SerializeTurns(self.current_arc().as_slice()).serialize(serializer)
        }
    }
}

impl<'de> Deserialize<'de> for Turns {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Vec::<Value>::deserialize(deserializer).map(|items| Self {
            staged: Some(wrap_turns(items)),
            slot: None,
            view_pin: OnceLock::new(),
            ..Self::default()
        })
    }
}

/// 一次持久修改开始后各会话改动前的样子；`None` 表示该会话原先不存在。
#[derive(Clone)]
struct Undo {
    rev: u64,
    touched: BTreeMap<String, Option<Conversation>>,
}

/// 会话表。只读访问沿用 `BTreeMap` 的方法；修改必须经本类型的方法，才能被持久化与回滚逻辑看到
/// （没有实现 `DerefMut`，漏掉的写法会在编译期报错）。
#[derive(Default, Clone)]
pub(super) struct Conversations {
    map: BTreeMap<String, Conversation>,
    /// 主存档版本：任何会话被可变访问、新增或显式 `touch` 时递增。
    rev: u64,
    flushed: Option<u64>,
    // 仅内存的写入批次顺序，不随业务回滚；每个文件分别记录已处理确认，防止迟到确认覆盖新状态。
    next_write_serial: u64,
    finished_serial: u64,
    undo: Option<Undo>,
}

impl Deref for Conversations {
    type Target = BTreeMap<String, Conversation>;

    fn deref(&self) -> &Self::Target {
        &self.map
    }
}

impl Serialize for Conversations {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.map.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Conversations {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        BTreeMap::deserialize(deserializer).map(|map| Self {
            map,
            ..Self::default()
        })
    }
}

impl Conversations {
    /// 取得可变会话并记入改动；持久修改进行中还会保存改动前的副本，写盘失败时据此回滚。
    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut Conversation> {
        if !self.map.contains_key(id) {
            return None;
        }
        self.rev += 1;
        if let Some(undo) = &mut self.undo
            && !undo.touched.contains_key(id)
        {
            undo.touched
                .insert(id.to_owned(), self.map.get(id).cloned());
        }
        self.map.get_mut(id)
    }

    /// 不记入改动的可变访问，只用于只改内存视图的字段（如终端预览）或调用方自己精确判断是否改动的场合；
    /// 确有需要落盘的改动时，调用方必须再调用 `touch`。
    pub(super) fn get_mut_silent(&mut self, id: &str) -> Option<&mut Conversation> {
        self.map.get_mut(id)
    }

    /// 标记主存档需要重写，不保存回滚副本；与 `get_mut_silent` 配合使用。
    pub(super) fn touch(&mut self) {
        self.rev += 1;
    }

    /// 写盘失败且未启用 `begin/rollback` 事务时（如 `persist_locked`），从已发布基线快照恢复内存会话表。
    pub(super) fn restore_snapshot(&mut self, snapshot: &BTreeMap<String, Conversation>) {
        self.map = snapshot.clone();
        self.undo = None;
    }

    pub(super) fn insert(
        &mut self,
        id: String,
        mut conversation: Conversation,
    ) -> Option<Conversation> {
        // 放入的对象可能是较早读出的副本，版本号与磁盘上的正文已经对不上：一律按落盘状态未知处理，下次写出。
        conversation.turns.flushed = None;
        conversation.turns.finished_serial = self.next_write_serial;
        self.rev += 1;
        if let Some(undo) = &mut self.undo
            && !undo.touched.contains_key(&id)
        {
            undo.touched.insert(id.clone(), self.map.get(&id).cloned());
        }
        self.map.insert(id, conversation)
    }

    /// 全部会话的可变访问（记入改动，持久修改进行中会保存每个会话的回滚副本，代价与全部正文相当）。
    /// 生产路径应按 ID 取单个会话；这里只给批量修改的测试使用，不进入正式构建。
    #[cfg(test)]
    pub(super) fn values_mut(&mut self) -> impl Iterator<Item = &mut Conversation> {
        self.rev += 1;
        if let Some(undo) = &mut self.undo {
            for (id, conversation) in &self.map {
                undo.touched
                    .entry(id.clone())
                    .or_insert_with(|| Some(conversation.clone()));
            }
        }
        self.map.values_mut()
    }

    /// 启动归一化专用：不记入改动，归一化每次加载都会重复执行，不需要因此重写存档。
    pub(super) fn values_mut_untracked(&mut self) -> impl Iterator<Item = &mut Conversation> {
        self.map.values_mut()
    }

    /// ARCH-R02 复核补充：启动期两库崩溃窗口对账专用，将仅落盘于 `session-store.db` 的会话元数据
    /// 恢复入内存列表，不强制重写已有 SQLite 正文，下次正常写入时自然同步主存档。
    pub(super) fn insert_recovered(&mut self, id: String, conversation: Conversation) {
        self.map.insert(id, conversation);
    }

    /// 开始一次持久修改：此后被修改的会话会保存改动前副本。
    pub(super) fn begin(&mut self) {
        self.undo = Some(Undo {
            rev: self.rev,
            touched: BTreeMap::new(),
        });
    }

    /// 本次持久修改触碰过的会话 ID，用于只写这些会话的正文。
    pub(super) fn touched_ids(&self) -> BTreeSet<String> {
        self.undo
            .as_ref()
            .map(|undo| undo.touched.keys().cloned().collect())
            .unwrap_or_default()
    }

    pub(super) fn commit(&mut self) {
        self.undo = None;
    }

    /// 放弃本次持久修改：被触碰的会话恢复为改动前，新增的会话移除。
    pub(super) fn rollback(&mut self) {
        if let Some(undo) = self.undo.take() {
            for (id, before) in undo.touched {
                match before {
                    Some(conversation) => {
                        self.map.insert(id, conversation);
                    }
                    None => {
                        self.map.remove(&id);
                    }
                }
            }
            self.rev = undo.rev;
        }
    }

    /// 绑定共享会话的正文有界缓存槽（ARCH-R02 阶段 B / MEM-001 M1）：
    /// 仅对重启前处于活跃/排队状态的极少数会话按需预载，其余全部已完结历史会话仅挂轻量 `TurnSlot`，
    /// 0 字节读盘、0 字节 JSON 解析；超出预算时按 LRU 淘汰空闲会话。
    pub(super) fn load_turns_with_cache(
        &mut self,
        directory: &Path,
        cache: &Arc<BoundedTurnCache>,
        session_store: &Arc<SessionStoreBridge>,
    ) -> anyhow::Result<()> {
        self.rev = 0;
        self.flushed = Some(0);
        self.undo = None;
        for conversation in self.map.values_mut() {
            conversation.turns.rev = 0;
            conversation.turns.flushed = Some(0);
            let Some(path) =
                turns_path(directory, &conversation.id).filter(|_| conversation.shared)
            else {
                continue;
            };
            anyhow::ensure!(
                conversation
                    .turns
                    .staged
                    .as_ref()
                    .is_none_or(|arc| arc.is_empty()),
                "Claude 存档包含旧内联正文，请运行升级安装程序"
            );
            conversation.turns.apart = true;
            let loader = Arc::new(ClaudeTurnLoader {
                path: path.clone(),
                conversation_id: conversation.id.clone(),
                session_store: Arc::clone(session_store),
            });
            let slot = TurnSlot::new(conversation.id.clone(), Arc::clone(cache), loader);
            let eager = conversation.native_status["tempo"] == "active"
                || conversation.last_turn_status == "inProgress"
                || conversation.remote_queue.has_messages();
            if !eager {
                conversation.turns.attach_unloaded_slot(slot);
                continue;
            }
            match slot.try_get_or_load() {
                Ok(_) => {
                    if slot.was_corrupt() {
                        conversation.turns.flushed = None;
                    }
                    conversation.turns.attach_unloaded_slot(slot);
                }
                Err(()) => {
                    conversation.turns.flushed = None;
                    conversation.turns.attach_unloaded_slot(slot);
                }
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn load_turns(
        &mut self,
        directory: &Path,
        session_store: &Arc<SessionStoreBridge>,
    ) -> anyhow::Result<()> {
        let cache = BoundedTurnCache::with_configured_limit();
        self.load_turns_with_cache(directory, &cache, session_store)
    }
}

/// 会话正文侧文件的路径；只接受规范小写 UUID 的会话 ID，文件名不可能含路径分隔符或保留字。
fn turns_path(directory: &Path, id: &str) -> Option<PathBuf> {
    let uuid = id.strip_prefix("claude-")?;
    (uuid::Uuid::parse_str(uuid).ok()?.hyphenated().to_string() == uuid)
        .then(|| directory.join(TURNS_DIRECTORY).join(format!("{id}.json")))
}

fn report(event: &str, detail: Value) {
    super::diagnose_event(event, detail);
}

pub(super) struct Marks {
    serial: u64,
    main: Option<u64>,
    turns: Vec<(String, u64)>,
}

/// ARCH-R02 阶段 C / ARCH-R12 SQLite 主写准备结果：
/// 仅序列化轻量元数据记录（不含正文），正文经单一写入者直写 SQLite WAL，已彻底移除旧 `{id}.json` 写入路径；
/// 旧 `{id}.json` 仅保留只读惰性导入（用户要求计划退役版本：v0.1.5，不删除既有用户旧文件）。
pub(super) struct PreparedSqlitePrimary {
    pub(super) main_file: Option<(PathBuf, Vec<u8>)>,
    pub(super) sidecar_ids: Vec<String>,
    pub(super) marks: Marks,
}

impl Saved {
    /// ARCH-R02 阶段 C / ARCH-R12 唯一主写准备：
    /// 不再序列化或写入旧 `{id}.json`，仅校验物化与元数据一致性，正文经 SQLite 单一写入者按脏轮次原子提交。
    pub(super) fn prepare_sqlite_primary(
        &mut self,
        directory: &Path,
        only: Option<&BTreeSet<String>>,
        cache: &Arc<BoundedTurnCache>,
        session_store: &Arc<SessionStoreBridge>,
    ) -> anyhow::Result<Option<PreparedSqlitePrimary>> {
        let conversations = &mut self.conversations;
        let main_rev = conversations.rev;
        let mut main_dirty = conversations.flushed != Some(main_rev);
        let mut sidecar_ids = Vec::new();
        let mut turns = Vec::new();
        for (key, conversation) in conversations.map.iter_mut() {
            let path = turns_path(directory, &conversation.id).filter(|_| conversation.shared);
            let apart = path.is_some();
            let moved = conversation.turns.apart != apart;
            if moved {
                conversation.turns.apart = apart;
                main_dirty = true;
            }
            if let Some(ref p) = path {
                conversation
                    .turns
                    .ensure_slot(&conversation.id, p.clone(), cache, session_store);
            }
            if let Some(loaded) = conversation.turns.loaded_arc() {
                let last = loaded
                    .last()
                    .and_then(|turn| turn["status"].as_str())
                    .unwrap_or("");
                if conversation.last_turn_status != last {
                    conversation.last_turn_status = last.to_owned();
                    main_dirty = true;
                }
                let outcome = crate::service_history::latest_turn_outcome(&loaded, false);
                if conversation.last_turn_outcome != outcome {
                    conversation.last_turn_outcome = outcome;
                    main_dirty = true;
                }
            }
            if path.is_none() {
                continue;
            }
            let unconfirmed =
                conversation.turns.flushed.is_none() || conversation.turns.needs_corrupt_flush();
            let dirty = conversation.turns.flushed != Some(conversation.turns.rev);
            let targeted = only.is_some_and(|ids| ids.contains(key));
            if !(moved || unconfirmed || dirty && (only.is_none() || targeted)) {
                continue;
            }
            if conversation.turns.try_materialize_arc().is_err() {
                if moved || targeted {
                    anyhow::bail!(
                        "Claude 会话 {} 正文读取失败，已阻止覆盖写入以保护历史记录",
                        conversation.id
                    );
                }
                report(
                    "claude.store.turns-flush-skipped",
                    json!({"conversation": conversation.id}),
                );
                continue;
            }
            sidecar_ids.push(key.clone());
            turns.push((key.clone(), conversation.turns.rev));
        }
        let main_file = if main_dirty {
            let bytes = serde_json::to_vec(&*self)?;
            anyhow::ensure!(
                bytes.len() <= MAX_FILE_BYTES,
                "Claude 会话记录已达 64 MiB，未截断历史"
            );
            Some((directory.join(MAIN_FILE), bytes))
        } else {
            None
        };
        if main_file.is_none() && sidecar_ids.is_empty() {
            return Ok(None);
        }
        let serial = self
            .conversations
            .next_write_serial
            .checked_add(1)
            .context("Claude 存档写入批次已达上限")?;
        self.conversations.next_write_serial = serial;
        Ok(Some(PreparedSqlitePrimary {
            main_file,
            sidecar_ids,
            marks: Marks {
                serial,
                main: main_dirty.then_some(main_rev),
                turns,
            },
        }))
    }

    /// 写入结束后更新落盘版本；写入成功时将已落盘会话正文提交回有界缓存槽并释放 `SavedStore` 强引用。
    pub(super) fn finish(&mut self, marks: &Marks, written: bool) {
        if let Some(rev) = marks.main
            && marks.serial > self.conversations.finished_serial
        {
            self.conversations.flushed = written.then_some(rev);
            self.conversations.finished_serial = marks.serial;
        }
        if written {
            // 同步全部会话的活跃态标记，确保仅发生状态切换（active → idle）未改正文时也能立即允许 LRU 驱逐；
            // 已确认删除落盘的会话同步注销旧缓存槽。
            for conversation in self.conversations.map.values_mut() {
                if conversation.deleted {
                    conversation.turns.clear_slot_after_commit();
                } else {
                    conversation.turns.sync_slot_active(conversation.active());
                }
            }
        }
        for (id, rev) in &marks.turns {
            if let Some(conversation) = self.conversations.map.get_mut(id)
                && marks.serial > conversation.turns.finished_serial
            {
                conversation.turns.flushed = written.then_some(*rev);
                if written {
                    conversation.turns.clear_corrupt_flush_pending();
                    let active = conversation.active();
                    conversation.turns.commit_to_slot(active);
                }
                conversation.turns.finished_serial = marks.serial;
            }
        }
    }
}

pub(super) fn write_files(files: &[(PathBuf, Vec<u8>)]) -> anyhow::Result<()> {
    for (path, bytes) in files {
        if path.file_name().is_some_and(|name| name == MAIN_FILE) {
            let directory = path.parent().context("Claude 状态目录无效")?;
            let value: Value = serde_json::from_slice(bytes)?;
            crate::storage::save(directory, crate::storage::Domain::Claude, &value)?;
        } else {
            crate::settings::atomic_write(path, bytes)?;
        }
    }
    Ok(())
}

struct Batch {
    files: Vec<(PathBuf, Vec<u8>)>,
    ack: oneshot::Sender<anyhow::Result<()>>,
}

/// 单个写入任务：所有批次按提交顺序逐个写入，同一文件不会被两个线程同时替换。
#[derive(Default)]
pub(super) struct Writer {
    queue: StdMutex<Option<mpsc::UnboundedSender<Batch>>>,
}

impl Writer {
    /// 排队写入并返回完成回执。必须在持有会话锁时提交，写入顺序才与序列化顺序一致。
    pub(super) fn submit(
        &self,
        files: Vec<(PathBuf, Vec<u8>)>,
    ) -> oneshot::Receiver<anyhow::Result<()>> {
        let (ack, receiver) = oneshot::channel();
        let mut batch = Batch { files, ack };
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for _ in 0..2 {
            if let Some(sender) = queue.as_ref() {
                match sender.send(batch) {
                    Ok(()) => return receiver,
                    Err(failed) => batch = failed.0,
                }
            }
            // 首次使用，或原先承载写入任务的运行时已经退出：在当前运行时重新启动写入任务。
            *queue = Some(spawn_writer());
        }
        receiver
    }
}

fn spawn_writer() -> mpsc::UnboundedSender<Batch> {
    let (sender, mut queue) = mpsc::unbounded_channel::<Batch>();
    tokio::spawn(async move {
        while let Some(Batch { files, ack }) = queue.recv().await {
            let result = match tokio::task::spawn_blocking(move || write_files(&files)).await {
                Ok(result) => result,
                Err(failure) => Err(anyhow::anyhow!("Claude 会话存档写入线程异常：{failure}")),
            };
            let _ = ack.send(result);
        }
    });
    sender
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "11111111-1111-4111-8111-111111111111";
    const B: &str = "22222222-2222-4222-8222-222222222222";

    fn conversation(uuid: &str, shared: bool, turns: Value) -> Conversation {
        serde_json::from_value(json!({
            "id":format!("claude-{uuid}"),"nativeId":uuid,"projectId":null,"cwd":"/w","linuxCwd":"/w",
            "config":{},"title":"t","model":"m","effort":"e","createdAt":1,"updatedAt":2,
            "pinned":false,"unread":false,"deleted":false,"resumed":true,"turns":turns,"shared":shared
        }))
        .unwrap()
    }

    fn turns(status: &str) -> Value {
        json!([{"id":"turn-1","status":status,"items":[{"id":"item-1","type":"agentMessage","text":"正文"}]}])
    }

    #[test]
    fn cloned_turns_share_the_body_until_one_copy_is_written() {
        let mut original = Turns::from(vec![
            json!({"id":"turn-1","status":"inProgress"}),
            json!({"id":"turn-keep","status":"completed"}),
        ]);
        let copy = original.clone();
        assert!(
            Arc::ptr_eq(&original.loaded_arc().unwrap(), &copy.loaded_arc().unwrap()),
            "克隆只增加外层引用，不复制正文"
        );

        original.push(json!({"id":"turn-2"}));
        assert_eq!(original.len(), 3);
        assert_eq!(copy.len(), 2, "修改一份不能影响仍在使用的副本");
        assert!(
            Arc::ptr_eq(&original.as_arcs()[0], &copy.as_arcs()[0]),
            "追加新轮次时既有轮次必须保持按轮次共享 0 拷贝"
        );
        assert!(Arc::ptr_eq(&original.as_arcs()[1], &copy.as_arcs()[1]));
        assert_eq!(original.rev, 1, "修改仍记入改动");

        // 修改第 0 轮仅分离第 0 轮，第 1 轮继续零拷贝共享。
        let mut single_edit = copy.clone();
        single_edit[0]["status"] = json!("completed");
        assert!(!Arc::ptr_eq(&single_edit.as_arcs()[0], &copy.as_arcs()[0]));
        assert!(Arc::ptr_eq(&single_edit.as_arcs()[1], &copy.as_arcs()[1]));

        let mut silent = copy.clone();
        Arc::make_mut(&mut silent.untracked_arcs_mut()[0])["status"] = json!("completed");
        assert_eq!(
            copy[0]["status"], "inProgress",
            "不记改动的写入同样先按单轮复制"
        );
        assert!(Arc::ptr_eq(&silent.as_arcs()[1], &copy.as_arcs()[1]));
        assert_eq!(silent.rev, 0);

        let mut iterated = copy.clone();
        for turn in &mut iterated {
            turn["status"] = json!("failed");
        }
        assert_eq!(copy[0]["status"], "inProgress");
        assert_eq!(iterated.rev, 1);
        assert_eq!(
            copy,
            vec![
                json!({"id":"turn-1","status":"inProgress"}),
                json!({"id":"turn-keep","status":"completed"})
            ]
        );
    }

    #[test]
    fn rollback_restores_the_body_shared_with_the_undo_copy() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("inProgress"))]);
        env.write_all(directory.path(), &mut saved);
        let id = format!("claude-{A}");
        saved.conversations.begin();
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("completed");
        assert_eq!(saved.conversations[&id].turns[0]["status"], "completed");
        saved.conversations.rollback();
        assert_eq!(saved.conversations[&id].turns[0]["status"], "inProgress");
    }

    fn state(conversations: Vec<Conversation>) -> Saved {
        let mut saved = Saved::default();
        for conversation in conversations {
            saved
                .conversations
                .insert(conversation.id.clone(), conversation);
        }
        saved
    }

    struct SqliteStoreEnv {
        cache: Arc<BoundedTurnCache>,
        bridge: Arc<SessionStoreBridge>,
        rt: tokio::runtime::Runtime,
    }

    impl SqliteStoreEnv {
        fn open(directory: &Path) -> Self {
            Self {
                cache: BoundedTurnCache::with_configured_limit(),
                bridge: Arc::new(SessionStoreBridge::open_in_dir(directory).unwrap()),
                rt: tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap(),
            }
        }

        fn prepare(
            &self,
            directory: &Path,
            saved: &mut Saved,
            only: Option<&BTreeSet<String>>,
        ) -> anyhow::Result<Option<PreparedSqlitePrimary>> {
            saved.prepare_sqlite_primary(directory, only, &self.cache, &self.bridge)
        }

        fn commit(&self, saved: &Saved, prepared: &PreparedSqlitePrimary) -> anyhow::Result<()> {
            for id in &prepared.sidecar_ids {
                if let Some(conv) = saved.conversations.get(id)
                    && let Some(turns) = conv.turns.loaded_arc()
                {
                    let generation = self.bridge.next_mirror_generation(id);
                    let mut dirty = TurnDirtyLog::default();
                    dirty.mark_full();
                    let meta = crate::session_store_bridge::SessionMetaInput::new(
                        conv.id.clone(),
                        if conv.backend.is_empty() {
                            "claude"
                        } else {
                            conv.backend.as_str()
                        },
                        conv.config.instance_id(),
                        conv.native_id.clone(),
                        conv.title.clone(),
                        i64::try_from(conv.created_at).unwrap_or(i64::MAX),
                        i64::try_from(conv.updated_at).unwrap_or(i64::MAX),
                    );
                    self.rt.block_on(self.bridge.commit_incremental_sync(
                        crate::session_store_bridge::IncrementalMirrorInput {
                            content_generation: generation,
                            meta,
                            turns,
                            dirty,
                            prev_active_len: None,
                            prev_updated_at_ms: None,
                        },
                    ))?;
                }
            }
            if let Some(ref main_file) = prepared.main_file {
                write_files(std::slice::from_ref(main_file))?;
            }
            Ok(())
        }

        fn write_all(&self, directory: &Path, saved: &mut Saved) {
            let prepared = self.prepare(directory, saved, None).unwrap().unwrap();
            self.commit(saved, &prepared).unwrap();
            saved.finish(&prepared.marks, true);
        }

        /// 与 `Claude::new_with_session_store` 读取步骤一致：解析主存档，再挂载 SQLite + 旧侧文件惰性加载器。
        fn reopen(&self, directory: &Path) -> Saved {
            let mut saved: Saved =
                crate::storage::load(directory, crate::storage::Domain::Claude).unwrap();
            saved
                .conversations
                .load_turns(directory, &self.bridge)
                .unwrap();
            saved
        }
    }

    fn batch_targets(prepared: &PreparedSqlitePrimary) -> Vec<String> {
        let mut names = prepared.sidecar_ids.clone();
        if let Some((ref path, _)) = prepared.main_file {
            names.push(path.file_name().unwrap().to_string_lossy().into_owned());
        }
        names
    }

    fn sidecar(directory: &Path, uuid: &str) -> PathBuf {
        directory
            .join(TURNS_DIRECTORY)
            .join(format!("claude-{uuid}.json"))
    }

    #[test]
    fn storage_handoff_ack_older_success_does_not_regress_a_newer_confirmed_batch() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("inProgress"))]);
        let first = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        env.commit(&saved, &first).unwrap();
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns[0]["status"] = json!("completed");
        let second = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        env.commit(&saved, &second).unwrap();
        saved.finish(&second.marks, true);
        saved.finish(&first.marks, true);
        saved.finish(&first.marks, false);
        assert!(
            env.prepare(directory.path(), &mut saved, None)
                .unwrap()
                .is_none(),
            "迟到的旧成功或失败确认都不能让已经完成的新版本再次变脏"
        );
    }

    #[test]
    fn storage_handoff_ack_tracks_each_conversation_body_independently() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![
            conversation(A, true, turns("inProgress")),
            conversation(B, true, turns("inProgress")),
        ]);
        env.write_all(directory.path(), &mut saved);
        let a = format!("claude-{A}");
        let b = format!("claude-{B}");
        saved.conversations.get_mut(&a).unwrap().turns[0]["status"] = json!("completed");
        saved.conversations.get_mut(&b).unwrap().turns[0]["status"] = json!("failed");
        let first = env
            .prepare(
                directory.path(),
                &mut saved,
                Some(&BTreeSet::from([a.clone()])),
            )
            .unwrap()
            .unwrap();
        env.commit(&saved, &first).unwrap();
        let second = env
            .prepare(
                directory.path(),
                &mut saved,
                Some(&BTreeSet::from([b.clone()])),
            )
            .unwrap()
            .unwrap();
        env.commit(&saved, &second).unwrap();
        saved.finish(&second.marks, true);
        saved.finish(&first.marks, true);
        assert!(
            env.prepare(directory.path(), &mut saved, None)
                .unwrap()
                .is_none(),
            "主存档的新确认不能丢弃其他会话正文尚未处理的有效旧确认"
        );
        let reopened = env.reopen(directory.path());
        assert_eq!(reopened.conversations[&a].turns[0]["status"], "completed");
        assert_eq!(reopened.conversations[&b].turns[0]["status"], "failed");
    }

    #[test]
    fn storage_handoff_ack_cannot_confirm_a_replaced_conversation_body() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        let first = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        env.commit(&saved, &first).unwrap();
        let id = format!("claude-{A}");
        let mut replacement = saved.conversations[&id].clone();
        Arc::make_mut(&mut replacement.turns.untracked_arcs_mut()[0])["items"][0]["text"] =
            json!("重新读取的正文");
        saved.conversations.insert(id.clone(), replacement);
        saved.finish(&first.marks, true);
        let pending = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        assert!(
            pending.sidecar_ids.contains(&id),
            "相同会话 ID 和修订号不能让旧确认认证新放入的正文"
        );
        env.commit(&saved, &pending).unwrap();
        saved.finish(&pending.marks, true);
        assert_eq!(
            env.reopen(directory.path()).conversations[&id].turns[0]["items"][0]["text"],
            "重新读取的正文"
        );
    }

    #[test]
    fn storage_handoff_ack_old_success_does_not_hide_a_later_partial_write_failure() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("inProgress"))]);
        let first = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        env.commit(&saved, &first).unwrap();
        let id = format!("claude-{A}");
        saved.conversations.begin();
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("failed");
        let second = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        let blocked = crate::storage::block_domain_for_tests(
            directory.path(),
            crate::storage::Domain::Claude,
        );
        assert!(env.commit(&saved, &second).is_err());
        drop(blocked);
        saved.conversations.rollback();
        saved.finish(&second.marks, false);
        saved.finish(&first.marks, true);
        let repair = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .expect("较晚批次部分写入失败后仍必须修复正文，旧成功回执不能解除修复标记");
        env.commit(&saved, &repair).unwrap();
        saved.finish(&repair.marks, true);
        assert_eq!(
            env.reopen(directory.path()).conversations[&id].turns[0]["status"],
            "inProgress"
        );
    }

    #[test]
    fn clean_state_and_reads_prepare_nothing() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        env.write_all(directory.path(), &mut saved);

        let mut loaded = env.reopen(directory.path());
        // 只读访问（遍历、取末项、长度、整体比较）不能让存档变脏。
        let id = format!("claude-{A}");
        let conversation = &loaded.conversations[&id];
        assert_eq!(conversation.turns.len(), 1);
        assert!(conversation.turns.last().is_some());
        assert_eq!(
            conversation.turns,
            turns("completed").as_array().unwrap().clone()
        );
        assert!(
            env.prepare(directory.path(), &mut loaded, None)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn turns_change_writes_that_sidecar_and_main_without_shared_turns() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![
            conversation(A, true, turns("completed")),
            conversation(B, true, turns("completed")),
        ]);
        env.write_all(directory.path(), &mut saved);
        assert!(
            !sidecar(directory.path(), A).exists() && !sidecar(directory.path(), B).exists(),
            "SQLite 主存储不再写入旧 claude-session-turns/{{id}}.json"
        );

        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns[0]["status"] = json!("inProgress");
        let prepared = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            batch_targets(&prepared),
            [format!("claude-{A}"), MAIN_FILE.to_owned()],
            "只写正文有变的会话，主存档放最后"
        );
        env.commit(&saved, &prepared).unwrap();
        saved.finish(&prepared.marks, true);
        assert!(
            env.prepare(directory.path(), &mut saved, None)
                .unwrap()
                .is_none()
        );

        let main: Value = serde_json::from_slice(
            &crate::storage::test_read(directory.path(), crate::storage::Domain::Claude).unwrap(),
        )
        .unwrap();
        for uuid in [A, B] {
            let stored = &main["conversations"][format!("claude-{uuid}")];
            assert_eq!(stored["turns"], json!([]), "共享会话的正文不写入主存档");
        }
        assert_eq!(
            main["conversations"][format!("claude-{A}")]["lastTurnStatus"],
            "inProgress"
        );
        let loaded = env.reopen(directory.path());
        assert_eq!(
            loaded.conversations[&format!("claude-{A}")].turns[0]["status"],
            "inProgress"
        );
        assert_eq!(
            loaded.conversations[&format!("claude-{B}")].turns[0]["status"],
            "completed"
        );
    }

    #[test]
    fn metadata_change_rewrites_main_only() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        env.write_all(directory.path(), &mut saved);
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .pinned = true;
        let prepared = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        assert_eq!(batch_targets(&prepared), [MAIN_FILE]);
    }

    #[test]
    fn scoped_prepare_leaves_other_dirty_turns_for_the_next_flush() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![
            conversation(A, true, turns("completed")),
            conversation(B, true, turns("completed")),
        ]);
        env.write_all(directory.path(), &mut saved);
        for uuid in [A, B] {
            saved
                .conversations
                .get_mut(&format!("claude-{uuid}"))
                .unwrap()
                .turns[0]["status"] = json!("failed");
        }
        // 持久修改只等自己触碰的会话；另一个会话的正文留给合并落盘，不拖慢这次操作。
        let only = BTreeSet::from([format!("claude-{A}")]);
        let prepared = env
            .prepare(directory.path(), &mut saved, Some(&only))
            .unwrap()
            .unwrap();
        assert_eq!(
            batch_targets(&prepared),
            [format!("claude-{A}"), MAIN_FILE.to_owned()]
        );
        env.commit(&saved, &prepared).unwrap();
        saved.finish(&prepared.marks, true);

        let rest = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        assert_eq!(batch_targets(&rest), [format!("claude-{B}")]);
    }

    #[test]
    fn failed_write_keeps_everything_dirty() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        env.write_all(directory.path(), &mut saved);
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns[0]["status"] = json!("failed");
        let first = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        saved.finish(&first.marks, false);
        let again = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            batch_targets(&first),
            batch_targets(&again),
            "写入失败后下一次必须重写同样的会话与主存档"
        );
    }

    #[test]
    fn unconfirmed_sidecars_ride_along_with_any_main_write() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![
            conversation(A, true, turns("completed")),
            conversation(B, true, turns("completed")),
        ]);
        // 第一次整体写入失败：两个会话的正文都还没有确认落盘。
        let failed = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        saved.finish(&failed.marks, false);
        saved
            .conversations
            .get_mut(&format!("claude-{B}"))
            .unwrap()
            .pinned = true;
        // 之后只触碰 B 的持久修改仍要带上 A 的正文，否则主存档会指向尚未写入 SQLite 的会话。
        let only = BTreeSet::from([format!("claude-{B}")]);
        let prepared = env
            .prepare(directory.path(), &mut saved, Some(&only))
            .unwrap()
            .unwrap();
        assert_eq!(
            batch_targets(&prepared),
            [
                format!("claude-{A}"),
                format!("claude-{B}"),
                MAIN_FILE.to_owned()
            ]
        );
    }

    #[test]
    fn inserting_a_stale_copy_forces_its_turns_to_be_rewritten() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        env.write_all(directory.path(), &mut saved);
        let id = format!("claude-{A}");
        let stale = saved.conversations[&id].clone();
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("failed");
        env.write_all(directory.path(), &mut saved);
        // 把较早读出的副本放回去：版本号相同但内容不同，必须重写正文。
        saved.conversations.insert(id.clone(), stale);
        let prepared = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        assert_eq!(batch_targets(&prepared), [id, MAIN_FILE.to_owned()]);
    }

    #[test]
    fn changes_made_while_a_batch_is_being_written_stay_dirty() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        env.write_all(directory.path(), &mut saved);
        let id = format!("claude-{A}");
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("failed");
        let batch = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        // 合并落盘等待写入时锁已放开，其间到达的新快照把正文又改了一次。
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("interrupted");
        saved.finish(&batch.marks, true);
        let rest = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        assert_eq!(batch_targets(&rest), [id, MAIN_FILE.to_owned()]);
    }

    #[test]
    fn rollback_restores_conversations_new_entries_and_dirty_state() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        env.write_all(directory.path(), &mut saved);
        let id = format!("claude-{A}");

        saved.conversations.begin();
        saved.conversations.get_mut(&id).unwrap().pinned = true;
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("failed");
        saved.conversations.insert(
            format!("claude-{B}"),
            conversation(B, true, turns("completed")),
        );
        assert_eq!(
            saved.conversations.touched_ids(),
            BTreeSet::from([id.clone(), format!("claude-{B}")])
        );
        saved.conversations.rollback();

        assert!(!saved.conversations[&id].pinned);
        assert_eq!(saved.conversations[&id].turns[0]["status"], "completed");
        assert!(!saved.conversations.contains_key(&format!("claude-{B}")));
        assert!(
            env.prepare(directory.path(), &mut saved, None)
                .unwrap()
                .is_none(),
            "回滚后与磁盘一致，不应再写任何文件"
        );
    }

    #[test]
    fn non_shared_and_non_canonical_ids_keep_turns_in_main() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let mut odd = conversation(A, true, turns("completed"));
        odd.id = "claude-ABCDEF00-0000-4000-8000-000000000000".into();
        let mut saved = state(vec![
            conversation(B, false, turns("completed")),
            odd.clone(),
        ]);
        env.write_all(directory.path(), &mut saved);
        assert!(!directory.path().join(TURNS_DIRECTORY).exists());
        let loaded = env.reopen(directory.path());
        assert_eq!(loaded.conversations[&format!("claude-{B}")].turns.len(), 1);
        assert_eq!(loaded.conversations[&odd.id].turns.len(), 1);
        let upgrade = tempfile::tempdir().unwrap();
        let upgrade_env = SqliteStoreEnv::open(upgrade.path());
        std::fs::write(
            upgrade.path().join(MAIN_FILE),
            serde_json::to_vec(&saved).unwrap(),
        )
        .unwrap();
        crate::storage_upgrade::migrate_fixture(upgrade.path()).unwrap();
        let migrated = upgrade_env.reopen(upgrade.path());
        assert_eq!(
            migrated.conversations[&format!("claude-{B}")].turns,
            loaded.conversations[&format!("claude-{B}")].turns
        );
        assert_eq!(
            migrated.conversations[&odd.id].turns,
            loaded.conversations[&odd.id].turns
        );
        assert!(!upgrade.path().join(TURNS_DIRECTORY).exists());
    }

    #[test]
    fn installer_migrates_inline_turns_and_cleans_the_committed_backup() {
        let directory = tempfile::tempdir().unwrap();
        let value = json!({"conversations":{
            format!("claude-{A}"):serde_json::to_value(conversation(A,true,turns("completed"))).unwrap(),
            format!("claude-{B}"):serde_json::to_value(conversation(B,false,turns("failed"))).unwrap()}});
        let bytes = serde_json::to_vec(&value).unwrap();
        std::fs::write(directory.path().join(MAIN_FILE), &bytes).unwrap();
        assert!(crate::storage::Database::open(directory.path()).is_err());
        let report = crate::storage_upgrade::migrate_fixture(directory.path()).unwrap();
        assert!(!report.backup_directory.exists());
        assert!(report.cleanup.warnings.is_empty());
        assert!(!directory.path().join(MAIN_FILE).exists());
        assert!(sidecar(directory.path(), A).is_file());
        assert!(!sidecar(directory.path(), B).exists());
        let env = SqliteStoreEnv::open(directory.path());
        let reloaded = env.reopen(directory.path());
        assert_eq!(
            reloaded.conversations[&format!("claude-{A}")].turns,
            turns("completed").as_array().unwrap().clone()
        );
        assert_eq!(
            reloaded.conversations[&format!("claude-{B}")].turns,
            turns("failed").as_array().unwrap().clone()
        );
        assert!(
            crate::storage_upgrade::migrate_fixture(directory.path())
                .unwrap()
                .already_current
        );
    }

    #[test]
    fn installer_uses_inline_turns_over_the_older_sidecar() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir(directory.path().join(TURNS_DIRECTORY)).unwrap();
        std::fs::write(
            sidecar(directory.path(), A),
            serde_json::to_vec(&turns("completed")).unwrap(),
        )
        .unwrap();
        let value = json!({"conversations":{format!("claude-{A}"):
            serde_json::to_value(conversation(A,true,turns("failed"))).unwrap()}});
        std::fs::write(
            directory.path().join(MAIN_FILE),
            serde_json::to_vec(&value).unwrap(),
        )
        .unwrap();
        crate::storage_upgrade::migrate_fixture(directory.path()).unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        let reloaded = env.reopen(directory.path());
        assert_eq!(
            reloaded.conversations[&format!("claude-{A}")].turns[0]["status"],
            "failed"
        );
    }

    #[test]
    fn corrupt_or_missing_sidecars_load_as_empty_and_are_rewritten() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        // 模拟老版本升级前仅存主存档 + 旧侧文件（SQLite 尚未导入）：A 侧文件损坏，B 侧文件缺失。
        let mut saved = state(vec![
            conversation(A, true, json!([])),
            conversation(B, true, json!([])),
        ]);
        let prepared = env
            .prepare(directory.path(), &mut saved, None)
            .unwrap()
            .unwrap();
        if let Some(ref main_file) = prepared.main_file {
            write_files(std::slice::from_ref(main_file)).unwrap();
        }
        std::fs::create_dir_all(directory.path().join(TURNS_DIRECTORY)).unwrap();
        std::fs::write(sidecar(directory.path(), A), b"{broken").unwrap();

        let mut loaded = env.reopen(directory.path());
        for uuid in [A, B] {
            assert!(
                loaded.conversations[&format!("claude-{uuid}")]
                    .turns
                    .is_empty()
            );
        }
        // 缺失的旧侧文件等同空正文，不必补写；损坏的旧侧文件在下一次落盘时仅标记该会话待写入修复，不无故重写主存档。
        let prepared = env
            .prepare(directory.path(), &mut loaded, None)
            .unwrap()
            .unwrap();
        assert_eq!(batch_targets(&prepared), [format!("claude-{A}")]);
        loaded
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns
            .set(turns("completed").as_array().unwrap().clone());
        env.write_all(directory.path(), &mut loaded);
        let reloaded = env.reopen(directory.path());
        assert_eq!(
            reloaded.conversations[&format!("claude-{A}")].turns.len(),
            1
        );
    }

    #[test]
    fn oversized_turns_are_refused_per_file_instead_of_truncated() {
        let directory = tempfile::tempdir().unwrap();
        let env = SqliteStoreEnv::open(directory.path());
        // 非共享会话仍随主存档落盘，超过 64 MiB 限制时必须拒绝写入而不截断。
        let mut saved = state(vec![
            conversation(A, false, json!([])),
            conversation(B, true, turns("completed")),
        ]);
        let huge = "x".repeat(MAX_FILE_BYTES + 1);
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns
            .push(json!({"id":"huge","text":huge}));
        let failure = env
            .prepare(directory.path(), &mut saved, None)
            .err()
            .expect("超过单文件上限必须拒绝");
        assert!(failure.to_string().contains("64 MiB"), "{failure}");
        // 清空超限会话后其他会话仍可正常保存。
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns
            .clear();
        assert!(
            env.prepare(directory.path(), &mut saved, None)
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn writer_applies_batches_in_submission_order() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ordered.json");
        let writer = Writer::default();
        let mut receivers = Vec::new();
        for index in 0..20 {
            receivers.push(writer.submit(vec![(path.clone(), format!("{index}").into_bytes())]));
        }
        for receiver in receivers {
            receiver.await.unwrap().unwrap();
        }
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "19",
            "较晚提交的内容不能被较早的覆盖"
        );
    }

    #[tokio::test]
    async fn writer_reports_failures_to_the_waiting_caller() {
        let directory = tempfile::tempdir().unwrap();
        let blocked = directory.path().join("blocked.json");
        let _blocked = crate::settings::block_atomic_writes_for_tests(&blocked);
        let writer = Writer::default();
        let failure = writer
            .submit(vec![(blocked, b"x".to_vec())])
            .await
            .unwrap()
            .unwrap_err();
        assert!(failure.to_string().contains("temp file"), "{failure:#}");
    }
}
