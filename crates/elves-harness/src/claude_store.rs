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
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use super::{Conversation, Saved};

const MAIN_FILE: &str = "remote-claude-sessions.json";
const TURNS_DIRECTORY: &str = "claude-session-turns";
/// 单个文件的大小上限；主存档与每个正文文件各自计算。
pub(super) const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;

/// 共享会话正文按需懒加载单元：启动期不反序列化已完结冷会话的 `claude-session-turns/<id>.json`，
/// 首次通过 `Deref`/`DerefMut` 访问该会话正文时再单次读盘加载；
/// 仅在成功解析、明确 `NotFound` 或明确 JSON 损坏时落入 `OnceLock`，遇到瞬时 IO 占锁错误绝不缓存，
/// 既允许后续读重试，又在写盘前阻止以空数组覆盖未确认的非空侧文件。
pub(super) struct LazyTurnsCell {
    path: PathBuf,
    conversation_id: String,
    /// 串行化未命中 `OnceLock` 时的冷读盘与状态写入，消除并发读者/写者之间的 TOCTOU 竞态。
    load_lock: StdMutex<()>,
    loaded: OnceLock<Arc<Vec<Value>>>,
    corrupt: AtomicBool,
    /// 独立追踪“损坏侧文件尚未回写修复”，写盘确认后清零；与 `corrupt` 解耦以免破坏重连首帧 `baseline_rebuild`。
    corrupt_flush_pending: AtomicBool,
    transient_io_error: AtomicBool,
    empty_fallback: Arc<Vec<Value>>,
}

impl LazyTurnsCell {
    fn new(path: PathBuf, conversation_id: String) -> Self {
        Self {
            path,
            conversation_id,
            load_lock: StdMutex::new(()),
            loaded: OnceLock::new(),
            corrupt: AtomicBool::new(false),
            corrupt_flush_pending: AtomicBool::new(false),
            transient_io_error: AtomicBool::new(false),
            empty_fallback: Arc::new(Vec::new()),
        }
    }

    fn try_get_or_load(&self) -> Result<&Arc<Vec<Value>>, ()> {
        if let Some(arc) = self.loaded.get() {
            return Ok(arc);
        }
        let _guard = self.load_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(arc) = self.loaded.get() {
            return Ok(arc);
        }
        match std::fs::read(&self.path) {
            Ok(bytes) => match serde_json::from_slice::<Vec<Value>>(&bytes) {
                Ok(items) => {
                    let _ = self.loaded.set(Arc::new(items));
                    self.transient_io_error.store(false, Ordering::Release);
                    Ok(self.loaded.get().unwrap())
                }
                Err(failure) => {
                    self.corrupt.store(true, Ordering::Release);
                    self.corrupt_flush_pending.store(true, Ordering::Release);
                    report(
                        "claude.store.turns-corrupt",
                        json!({"conversation": self.conversation_id, "error": failure.to_string()}),
                    );
                    let _ = self.loaded.set(Arc::new(Vec::new()));
                    self.transient_io_error.store(false, Ordering::Release);
                    Ok(self.loaded.get().unwrap())
                }
            },
            Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {
                let _ = self.loaded.set(Arc::new(Vec::new()));
                self.transient_io_error.store(false, Ordering::Release);
                Ok(self.loaded.get().unwrap())
            }
            Err(failure) => {
                // 瞬时 IO 占锁错误不写入 OnceLock，允许后续访问重试；同时标记瞬时失败防止写盘覆写历史。
                self.transient_io_error.store(true, Ordering::Release);
                report(
                    "claude.store.turns-unreadable",
                    json!({"conversation": self.conversation_id, "error": failure.to_string()}),
                );
                Err(())
            }
        }
    }

    fn get_or_load(&self) -> &Arc<Vec<Value>> {
        self.try_get_or_load().unwrap_or(&self.empty_fallback)
    }
}

/// 会话正文。可变访问（`DerefMut`、`&mut` 迭代）都会递增 `rev`，`flushed` 记录已写入侧文件的版本，
/// 两者不同即表示侧文件落后。`apart` 为真时主存档只写空数组，正文由侧文件保存。
///
/// 正文按写时复制共享（2026-11-29 内存优化）：`conversation(id)` 取副本、启动重连收集会话、持久修改保存回滚副本
/// 都会克隆整个会话，原先每次都深拷贝全部正文（最大的会话侧文件 26 MB，解析后约为其数倍）。现在克隆只增加引用计数，
/// 只有经 `DerefMut`、`untracked` 或 `&mut` 迭代真正修改、且正文仍被其他副本共享时才复制一次。
/// 不要改回直接持有 `Vec<Value>`，也不要用 `Arc::get_mut` 之类在共享时静默失败的写法。
#[derive(Default, Clone)]
pub(super) struct Turns {
    items: Arc<Vec<Value>>,
    lazy: Option<Arc<LazyTurnsCell>>,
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
}

impl Turns {
    /// 以新内容整体替换并记入改动；调用方已确认内容有变化时使用，省去再比较一遍整份正文。
    pub(super) fn set(&mut self, items: Vec<Value>) {
        self.items = Arc::new(items);
        self.lazy = None;
        self.corrupt_loaded = false;
        self.corrupt_flush_pending = false;
        self.io_load_failed = false;
        self.rev += 1;
    }

    /// 固有清空方法：优先于 `DerefMut` 拦截 `turns.clear()`，避免删除/重绑冷会话时触发无意义冷读盘
    /// 或在瞬时 IO 读锁错误释放后从保留的 `lazy` 单元格复活已清空历史。
    pub(super) fn clear(&mut self) {
        self.set(Vec::new());
    }

    /// 可失败的物化入口：将懒加载态安全提升到 `self.items` 并返回权威切片；
    /// 遇瞬时 IO 读锁错误时保留 `self.lazy` 允许锁释放后自愈，若内存已在空兜底上发生写入分叉则拒绝写盘。
    pub(super) fn try_materialize(&mut self) -> Result<&[Value], ()> {
        if self.io_load_failed && !self.items.is_empty() {
            return Err(());
        }
        if let Some(cell) = self.lazy.as_ref() {
            match cell.try_get_or_load() {
                Ok(arc) => {
                    self.items = arc.clone();
                    if cell.corrupt.load(Ordering::Acquire) {
                        self.corrupt_loaded = true;
                        if cell.corrupt_flush_pending.load(Ordering::Acquire) {
                            self.corrupt_flush_pending = true;
                            self.flushed = None;
                        }
                    }
                    self.io_load_failed = false;
                    self.lazy = None;
                    Ok(self.items.as_slice())
                }
                Err(()) => {
                    self.io_load_failed = true;
                    Err(())
                }
            }
        } else if self.io_load_failed {
            Err(())
        } else {
            Ok(self.items.as_slice())
        }
    }

    /// 内部将懒加载态提升到已加载的 `self.items`，供不可失败的 `DerefMut` / `untracked` 使用。
    fn materialize(&mut self) {
        let _ = self.try_materialize();
    }

    pub(super) fn was_corrupt(&self) -> bool {
        self.corrupt_loaded
            || self
                .lazy
                .as_ref()
                .is_some_and(|cell| cell.corrupt.load(Ordering::Acquire))
    }

    pub(super) fn needs_corrupt_flush(&self) -> bool {
        self.corrupt_flush_pending
            || self
                .lazy
                .as_ref()
                .is_some_and(|cell| cell.corrupt_flush_pending.load(Ordering::Acquire))
    }

    pub(super) fn clear_corrupt_flush_pending(&mut self) {
        self.corrupt_flush_pending = false;
        if let Some(cell) = self.lazy.as_ref() {
            cell.corrupt_flush_pending.store(false, Ordering::Release);
        }
    }

    fn current_arc(&self) -> &Arc<Vec<Value>> {
        match &self.lazy {
            Some(cell) if !(self.io_load_failed && !self.items.is_empty()) => cell.get_or_load(),
            _ => &self.items,
        }
    }

    /// 当前会话正文是否已加载到内存（供侧栏、保存元数据与内存统计判断，不唤醒冷会话读盘）。
    pub(super) fn is_loaded(&self) -> bool {
        self.lazy
            .as_ref()
            .is_none_or(|cell| cell.loaded.get().is_some())
    }

    /// 仅当正文已在内存时返回切片，绝不触发磁盘懒加载。
    pub(super) fn loaded_slice(&self) -> Option<&[Value]> {
        match &self.lazy {
            None => Some(self.items.as_slice()),
            Some(cell) => cell.loaded.get().map(|arc| arc.as_slice()),
        }
    }

    /// 轻量判断会话是否已有正文内容：已加载看内存切片，未加载仅检查侧文件长度是否大于空数组 `[]`（2 字节），不读盘解析 JSON。
    pub(super) fn has_any_content(&self) -> bool {
        if let Some(slice) = self.loaded_slice() {
            return !slice.is_empty();
        }
        self.lazy
            .as_ref()
            .is_some_and(|cell| std::fs::metadata(&cell.path).is_ok_and(|meta| meta.len() > 2))
    }

    /// 不记入改动的可变访问：启动归一化（每次加载都会重复且幂等）和只补内存数字的统计回填使用，
    /// 它们自己不应触发写盘，改动会随后续任意一次落盘一并写出。
    pub(super) fn untracked(&mut self) -> &mut Vec<Value> {
        self.materialize();
        Arc::make_mut(&mut self.items)
    }
}

impl From<Vec<Value>> for Turns {
    fn from(items: Vec<Value>) -> Self {
        Self {
            items: Arc::new(items),
            lazy: None,
            ..Self::default()
        }
    }
}

impl Deref for Turns {
    type Target = Vec<Value>;

    fn deref(&self) -> &Vec<Value> {
        self.current_arc().as_ref()
    }
}

impl DerefMut for Turns {
    fn deref_mut(&mut self) -> &mut Vec<Value> {
        self.materialize();
        self.rev += 1;
        Arc::make_mut(&mut self.items)
    }
}

impl<'a> IntoIterator for &'a Turns {
    type Item = &'a Value;
    type IntoIter = std::slice::Iter<'a, Value>;

    fn into_iter(self) -> Self::IntoIter {
        self.current_arc().iter()
    }
}

impl<'a> IntoIterator for &'a mut Turns {
    type Item = &'a mut Value;
    type IntoIter = std::slice::IterMut<'a, Value>;

    fn into_iter(self) -> Self::IntoIter {
        self.materialize();
        self.rev += 1;
        Arc::make_mut(&mut self.items).iter_mut()
    }
}

impl PartialEq for Turns {
    fn eq(&self, other: &Self) -> bool {
        self.current_arc().as_slice() == other.current_arc().as_slice()
    }
}

impl PartialEq<Vec<Value>> for Turns {
    fn eq(&self, other: &Vec<Value>) -> bool {
        self.current_arc().as_slice() == other.as_slice()
    }
}

impl PartialEq<Turns> for Vec<Value> {
    fn eq(&self, other: &Turns) -> bool {
        self.as_slice() == other.current_arc().as_slice()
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
            // 当前会话结构保留 `turns` 数组；分离正文只存侧文件，不把正文重复写入元数据记录。
            serializer.collect_seq(std::iter::empty::<&Value>())
        } else {
            self.current_arc().as_slice().serialize(serializer)
        }
    }
}

impl<'de> Deserialize<'de> for Turns {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Vec::<Value>::deserialize(deserializer).map(Self::from)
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

    /// 绑定共享会话的正文侧文件，并把刚从主存档读出的内容标记为已落盘。
    /// 启动优化：仅对重启前处于活跃/排队状态的极少数会话立即读盘收尾，其余已完结历史会话挂载 `LazyTurnsCell` 按需懒加载，
    /// 避免 45223 监听前同步反序列化全部历史正文。
    pub(super) fn load_turns(&mut self, directory: &Path) -> anyhow::Result<()> {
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
                conversation.turns.items.is_empty(),
                "Claude 存档包含旧内联正文，请运行升级安装程序"
            );
            conversation.turns.apart = true;
            let eager = conversation.native_status["tempo"] == "active"
                || conversation.last_turn_status == "inProgress"
                || conversation.remote_queue.has_messages();
            if !eager {
                conversation.turns.lazy =
                    Some(Arc::new(LazyTurnsCell::new(path, conversation.id.clone())));
                continue;
            }
            match std::fs::read(&path) {
                Ok(bytes) => match serde_json::from_slice::<Vec<Value>>(&bytes) {
                    Ok(items) => {
                        conversation.turns.items = Arc::new(items);
                        conversation.turns.lazy = None;
                    }
                    Err(failure) => {
                        // 侧文件只是缓存：损坏时按空正文处理，等原生历史重新投影后覆盖。
                        conversation.turns.flushed = None;
                        report(
                            "claude.store.turns-corrupt",
                            json!({"conversation":conversation.id,"error":failure.to_string()}),
                        );
                    }
                },
                // 没有侧文件等同空正文（新发现的会话，或尚未读取过历史）。
                Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {}
                Err(failure) => {
                    conversation.turns.flushed = None;
                    report(
                        "claude.store.turns-unreadable",
                        json!({"conversation":conversation.id,"error":failure.to_string()}),
                    );
                }
            }
        }
        Ok(())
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

/// 已序列化、等待写入的一批文件，以及写入成功后需要更新的落盘版本。
pub(super) struct Prepared {
    pub(super) files: Vec<(PathBuf, Vec<u8>)>,
    pub(super) marks: Marks,
}

pub(super) struct Marks {
    serial: u64,
    main: Option<u64>,
    turns: Vec<(String, u64)>,
}

impl Saved {
    /// 序列化尚未落盘的改动。`only` 为 `Some` 时只写这些会话的正文（持久修改只等自己触碰的会话，
    /// 其余会话的正文留给合并落盘），为 `None` 时写出全部。必须在持有会话锁时调用。
    pub(super) fn prepare(
        &mut self,
        directory: &Path,
        only: Option<&BTreeSet<String>>,
    ) -> anyhow::Result<Option<Prepared>> {
        let conversations = &mut self.conversations;
        let main_rev = conversations.rev;
        let mut main_dirty = conversations.flushed != Some(main_rev);
        let mut files = Vec::new();
        let mut turns = Vec::new();
        for (key, conversation) in conversations.map.iter_mut() {
            let path = turns_path(directory, &conversation.id).filter(|_| conversation.shared);
            let apart = path.is_some();
            let moved = conversation.turns.apart != apart;
            if moved {
                conversation.turns.apart = apart;
                main_dirty = true;
            }
            // 供独立服务判断安装前是否仍有执行中的会话与侧栏红三角展示：
            // 仅当正文已在内存时重算并同步回元数据；未加载的冷会话沿用已持久化的字段，绝不因保存其他会话而读盘唤醒全部历史。
            if let Some(loaded) = conversation.turns.loaded_slice() {
                let last = loaded
                    .last()
                    .and_then(|turn| turn["status"].as_str())
                    .unwrap_or("");
                if conversation.last_turn_status != last {
                    conversation.last_turn_status = last.to_owned();
                    main_dirty = true;
                }
                let outcome = crate::service_history::latest_turn_outcome(loaded, false);
                if conversation.last_turn_outcome != outcome {
                    conversation.last_turn_outcome = outcome;
                    main_dirty = true;
                }
            }
            let Some(path) = path else {
                continue;
            };
            // 刚改为侧文件存放的会话，以及落盘状态未知（从未确认、上次写入失败、或损坏待回写修复）的会话，
            // 必须随任何一次主存档写入一起写出，否则主存档已清空正文而侧文件缺失或过期。
            let unconfirmed =
                conversation.turns.flushed.is_none() || conversation.turns.needs_corrupt_flush();
            let dirty = conversation.turns.flushed != Some(conversation.turns.rev);
            let targeted = only.is_some_and(|ids| ids.contains(key));
            if !(moved || unconfirmed || dirty && (only.is_none() || targeted)) {
                continue;
            }
            // 先执行可失败物化再序列化，彻底消除 Check-Before-Load 漏洞：
            // 针对当前显式修改的目标会话或内联迁移，读失败必须整体中止并回滚；
            // 全局合并落盘（only == None）或顺带修复其他会话时遇单会话瞬时读锁错误，仅跳过该会话等待锁释放重试，不阻塞其他健康会话。
            let Ok(slice) = conversation.turns.try_materialize() else {
                if moved || targeted {
                    anyhow::bail!(
                        "Claude 会话 {} 正文侧文件读取失败，已阻止覆盖写入以保护历史记录",
                        conversation.id
                    );
                }
                report(
                    "claude.store.turns-flush-skipped",
                    json!({"conversation": conversation.id}),
                );
                continue;
            };
            let bytes = serde_json::to_vec(slice)?;
            anyhow::ensure!(
                bytes.len() <= MAX_FILE_BYTES,
                "Claude 会话正文已达 64 MiB，未截断历史"
            );
            files.push((path, bytes));
            turns.push((key.clone(), conversation.turns.rev));
        }
        if main_dirty {
            let bytes = serde_json::to_vec(&*self)?;
            anyhow::ensure!(
                bytes.len() <= MAX_FILE_BYTES,
                "Claude 会话记录已达 64 MiB，未截断历史"
            );
            // 主存档放最后：侧文件先落盘，崩溃时不会出现主存档已清空正文而侧文件缺失的状态。
            files.push((directory.join(MAIN_FILE), bytes));
        }
        if files.is_empty() {
            return Ok(None);
        }
        let serial = self
            .conversations
            .next_write_serial
            .checked_add(1)
            .context("Claude 存档写入批次已达上限")?;
        self.conversations.next_write_serial = serial;
        Ok(Some(Prepared {
            files,
            marks: Marks {
                serial,
                main: main_dirty.then_some(main_rev),
                turns,
            },
        }))
    }

    /// 写入结束后更新落盘版本。失败时把对应文件标为“落盘状态未知”，下次一定重写。
    pub(super) fn finish(&mut self, marks: &Marks, written: bool) {
        // 用户要求失败后可恢复：较晚失败也推进确认顺序，旧成功回执不能解除侧文件的修复标记。
        if let Some(rev) = marks.main
            && marks.serial > self.conversations.finished_serial
        {
            self.conversations.flushed = written.then_some(rev);
            self.conversations.finished_serial = marks.serial;
        }
        for (id, rev) in &marks.turns {
            if let Some(conversation) = self.conversations.map.get_mut(id)
                && marks.serial > conversation.turns.finished_serial
            {
                conversation.turns.flushed = written.then_some(*rev);
                if written {
                    conversation.turns.clear_corrupt_flush_pending();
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
        let mut original = Turns::from(vec![json!({"id":"turn-1","status":"inProgress"})]);
        let copy = original.clone();
        assert!(
            Arc::ptr_eq(&original.items, &copy.items),
            "克隆只增加引用，不复制正文"
        );

        original.push(json!({"id":"turn-2"}));
        assert_eq!(original.len(), 2);
        assert_eq!(copy.len(), 1, "修改一份不能影响仍在使用的副本");
        assert!(!Arc::ptr_eq(&original.items, &copy.items));
        assert_eq!(original.rev, 1, "经 DerefMut 的修改仍记入改动");

        let mut silent = copy.clone();
        silent.untracked()[0]["status"] = json!("completed");
        assert_eq!(copy[0]["status"], "inProgress", "不记改动的写入同样先复制");
        assert_eq!(silent.rev, 0);

        let mut iterated = copy.clone();
        for turn in &mut iterated {
            turn["status"] = json!("failed");
        }
        assert_eq!(copy[0]["status"], "inProgress");
        assert_eq!(iterated.rev, 1);
        assert_eq!(copy, vec![json!({"id":"turn-1","status":"inProgress"})]);
    }

    #[test]
    fn rollback_restores_the_body_shared_with_the_undo_copy() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("inProgress"))]);
        write_all(directory.path(), &mut saved);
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

    /// 与 `Claude::new` 的读取步骤一致：解析主存档，再读取侧文件。
    fn reopen(directory: &Path) -> Saved {
        let mut saved: Saved =
            crate::storage::load(directory, crate::storage::Domain::Claude).unwrap();
        saved.conversations.load_turns(directory).unwrap();
        saved
    }

    fn write_all(directory: &Path, saved: &mut Saved) {
        let prepared = saved.prepare(directory, None).unwrap().unwrap();
        write_files(&prepared.files).unwrap();
        saved.finish(&prepared.marks, true);
    }

    fn file_names(prepared: &Prepared) -> Vec<String> {
        prepared
            .files
            .iter()
            .map(|(path, _)| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect()
    }

    fn sidecar(directory: &Path, uuid: &str) -> PathBuf {
        directory
            .join(TURNS_DIRECTORY)
            .join(format!("claude-{uuid}.json"))
    }

    #[test]
    fn storage_handoff_ack_older_success_does_not_regress_a_newer_confirmed_batch() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("inProgress"))]);
        let first = saved.prepare(directory.path(), None).unwrap().unwrap();
        write_files(&first.files).unwrap();
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns[0]["status"] = json!("completed");
        let second = saved.prepare(directory.path(), None).unwrap().unwrap();
        write_files(&second.files).unwrap();
        saved.finish(&second.marks, true);
        saved.finish(&first.marks, true);
        saved.finish(&first.marks, false);
        assert!(
            saved.prepare(directory.path(), None).unwrap().is_none(),
            "迟到的旧成功或失败确认都不能让已经完成的新版本再次变脏"
        );
    }

    #[test]
    fn storage_handoff_ack_tracks_each_conversation_body_independently() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![
            conversation(A, true, turns("inProgress")),
            conversation(B, true, turns("inProgress")),
        ]);
        write_all(directory.path(), &mut saved);
        let a = format!("claude-{A}");
        let b = format!("claude-{B}");
        saved.conversations.get_mut(&a).unwrap().turns[0]["status"] = json!("completed");
        saved.conversations.get_mut(&b).unwrap().turns[0]["status"] = json!("failed");
        let first = saved
            .prepare(directory.path(), Some(&BTreeSet::from([a.clone()])))
            .unwrap()
            .unwrap();
        write_files(&first.files).unwrap();
        let second = saved
            .prepare(directory.path(), Some(&BTreeSet::from([b.clone()])))
            .unwrap()
            .unwrap();
        write_files(&second.files).unwrap();
        saved.finish(&second.marks, true);
        saved.finish(&first.marks, true);
        assert!(
            saved.prepare(directory.path(), None).unwrap().is_none(),
            "主存档的新确认不能丢弃其他会话正文尚未处理的有效旧确认"
        );
        let reopened = reopen(directory.path());
        assert_eq!(reopened.conversations[&a].turns[0]["status"], "completed");
        assert_eq!(reopened.conversations[&b].turns[0]["status"], "failed");
    }

    #[test]
    fn storage_handoff_ack_cannot_confirm_a_replaced_conversation_body() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        let first = saved.prepare(directory.path(), None).unwrap().unwrap();
        write_files(&first.files).unwrap();
        let id = format!("claude-{A}");
        let mut replacement = saved.conversations[&id].clone();
        replacement.turns.untracked()[0]["items"][0]["text"] = json!("重新读取的正文");
        saved.conversations.insert(id.clone(), replacement);
        saved.finish(&first.marks, true);
        let pending = saved.prepare(directory.path(), None).unwrap().unwrap();
        assert!(
            pending
                .files
                .iter()
                .any(|(path, _)| path == &sidecar(directory.path(), A)),
            "相同会话 ID 和修订号不能让旧确认认证新放入的正文"
        );
        write_files(&pending.files).unwrap();
        saved.finish(&pending.marks, true);
        assert_eq!(
            reopen(directory.path()).conversations[&id].turns[0]["items"][0]["text"],
            "重新读取的正文"
        );
    }

    #[test]
    fn storage_handoff_ack_old_success_does_not_hide_a_later_partial_write_failure() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("inProgress"))]);
        let first = saved.prepare(directory.path(), None).unwrap().unwrap();
        write_files(&first.files).unwrap();
        let id = format!("claude-{A}");
        saved.conversations.begin();
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("failed");
        let second = saved.prepare(directory.path(), None).unwrap().unwrap();
        let blocked = crate::storage::block_domain_for_tests(
            directory.path(),
            crate::storage::Domain::Claude,
        );
        assert!(write_files(&second.files).is_err());
        drop(blocked);
        saved.conversations.rollback();
        saved.finish(&second.marks, false);
        saved.finish(&first.marks, true);
        let repair = saved
            .prepare(directory.path(), None)
            .unwrap()
            .expect("较晚批次部分写入失败后仍必须修复侧文件，旧成功回执不能解除修复标记");
        write_files(&repair.files).unwrap();
        saved.finish(&repair.marks, true);
        assert_eq!(
            reopen(directory.path()).conversations[&id].turns[0]["status"],
            "inProgress"
        );
    }

    #[test]
    fn clean_state_and_reads_prepare_nothing() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        write_all(directory.path(), &mut saved);

        let mut loaded = reopen(directory.path());
        // 只读访问（遍历、取末项、长度、整体比较）不能让存档变脏。
        let id = format!("claude-{A}");
        let conversation = &loaded.conversations[&id];
        assert_eq!(conversation.turns.len(), 1);
        assert!(conversation.turns.last().is_some());
        assert_eq!(
            conversation.turns,
            turns("completed").as_array().unwrap().clone()
        );
        assert!(loaded.prepare(directory.path(), None).unwrap().is_none());
    }

    #[test]
    fn turns_change_writes_that_sidecar_and_main_without_shared_turns() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![
            conversation(A, true, turns("completed")),
            conversation(B, true, turns("completed")),
        ]);
        write_all(directory.path(), &mut saved);
        assert!(sidecar(directory.path(), A).exists() && sidecar(directory.path(), B).exists());

        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns[0]["status"] = json!("inProgress");
        let prepared = saved.prepare(directory.path(), None).unwrap().unwrap();
        assert_eq!(
            file_names(&prepared),
            [format!("claude-{A}.json"), MAIN_FILE.to_owned()],
            "只写正文有变的会话，主存档放最后"
        );
        write_files(&prepared.files).unwrap();
        saved.finish(&prepared.marks, true);
        assert!(saved.prepare(directory.path(), None).unwrap().is_none());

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
        let loaded = reopen(directory.path());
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
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        write_all(directory.path(), &mut saved);
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .pinned = true;
        let prepared = saved.prepare(directory.path(), None).unwrap().unwrap();
        assert_eq!(file_names(&prepared), [MAIN_FILE]);
    }

    #[test]
    fn scoped_prepare_leaves_other_dirty_turns_for_the_next_flush() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![
            conversation(A, true, turns("completed")),
            conversation(B, true, turns("completed")),
        ]);
        write_all(directory.path(), &mut saved);
        for uuid in [A, B] {
            saved
                .conversations
                .get_mut(&format!("claude-{uuid}"))
                .unwrap()
                .turns[0]["status"] = json!("failed");
        }
        // 持久修改只等自己触碰的会话；另一个会话的正文留给合并落盘，不拖慢这次操作。
        let only = BTreeSet::from([format!("claude-{A}")]);
        let prepared = saved
            .prepare(directory.path(), Some(&only))
            .unwrap()
            .unwrap();
        assert_eq!(
            file_names(&prepared),
            [format!("claude-{A}.json"), MAIN_FILE.to_owned()]
        );
        write_files(&prepared.files).unwrap();
        saved.finish(&prepared.marks, true);

        let rest = saved.prepare(directory.path(), None).unwrap().unwrap();
        assert_eq!(file_names(&rest), [format!("claude-{B}.json")]);
    }

    #[test]
    fn failed_write_keeps_everything_dirty() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        write_all(directory.path(), &mut saved);
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns[0]["status"] = json!("failed");
        let first = saved.prepare(directory.path(), None).unwrap().unwrap();
        saved.finish(&first.marks, false);
        let again = saved.prepare(directory.path(), None).unwrap().unwrap();
        assert_eq!(
            file_names(&first),
            file_names(&again),
            "写入失败后下一次必须重写同样的文件"
        );
    }

    #[test]
    fn unconfirmed_sidecars_ride_along_with_any_main_write() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![
            conversation(A, true, turns("completed")),
            conversation(B, true, turns("completed")),
        ]);
        // 第一次整体写入失败：两个会话的正文都还没有确认落盘。
        let failed = saved.prepare(directory.path(), None).unwrap().unwrap();
        saved.finish(&failed.marks, false);
        saved
            .conversations
            .get_mut(&format!("claude-{B}"))
            .unwrap()
            .pinned = true;
        // 之后只触碰 B 的持久修改仍要带上 A 的正文，否则主存档会指向不存在的侧文件。
        let only = BTreeSet::from([format!("claude-{B}")]);
        let prepared = saved
            .prepare(directory.path(), Some(&only))
            .unwrap()
            .unwrap();
        assert_eq!(
            file_names(&prepared),
            [
                format!("claude-{A}.json"),
                format!("claude-{B}.json"),
                MAIN_FILE.to_owned()
            ]
        );
    }

    #[test]
    fn inserting_a_stale_copy_forces_its_turns_to_be_rewritten() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        write_all(directory.path(), &mut saved);
        let id = format!("claude-{A}");
        let stale = saved.conversations[&id].clone();
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("failed");
        write_all(directory.path(), &mut saved);
        // 把较早读出的副本放回去：版本号相同但内容不同，必须重写正文。
        saved.conversations.insert(id.clone(), stale);
        let prepared = saved.prepare(directory.path(), None).unwrap().unwrap();
        assert_eq!(
            file_names(&prepared),
            [format!("{id}.json"), MAIN_FILE.to_owned()]
        );
    }

    #[test]
    fn changes_made_while_a_batch_is_being_written_stay_dirty() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        write_all(directory.path(), &mut saved);
        let id = format!("claude-{A}");
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("failed");
        let batch = saved.prepare(directory.path(), None).unwrap().unwrap();
        // 合并落盘等待写入时锁已放开，其间到达的新快照把正文又改了一次。
        saved.conversations.get_mut(&id).unwrap().turns[0]["status"] = json!("interrupted");
        saved.finish(&batch.marks, true);
        let rest = saved.prepare(directory.path(), None).unwrap().unwrap();
        assert_eq!(
            file_names(&rest),
            [format!("{id}.json"), MAIN_FILE.to_owned()]
        );
    }

    #[test]
    fn rollback_restores_conversations_new_entries_and_dirty_state() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![conversation(A, true, turns("completed"))]);
        write_all(directory.path(), &mut saved);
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
            saved.prepare(directory.path(), None).unwrap().is_none(),
            "回滚后与磁盘一致，不应再写任何文件"
        );
    }

    #[test]
    fn non_shared_and_non_canonical_ids_keep_turns_in_main() {
        let directory = tempfile::tempdir().unwrap();
        let mut odd = conversation(A, true, turns("completed"));
        odd.id = "claude-ABCDEF00-0000-4000-8000-000000000000".into();
        let mut saved = state(vec![
            conversation(B, false, turns("completed")),
            odd.clone(),
        ]);
        write_all(directory.path(), &mut saved);
        assert!(!directory.path().join(TURNS_DIRECTORY).exists());
        let loaded = reopen(directory.path());
        assert_eq!(loaded.conversations[&format!("claude-{B}")].turns.len(), 1);
        assert_eq!(loaded.conversations[&odd.id].turns.len(), 1);
        let upgrade = tempfile::tempdir().unwrap();
        std::fs::write(
            upgrade.path().join(MAIN_FILE),
            serde_json::to_vec(&saved).unwrap(),
        )
        .unwrap();
        crate::storage_upgrade::migrate_fixture(upgrade.path()).unwrap();
        let migrated = reopen(upgrade.path());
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
        let reloaded = reopen(directory.path());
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
        let reloaded = reopen(directory.path());
        assert_eq!(
            reloaded.conversations[&format!("claude-{A}")].turns[0]["status"],
            "failed"
        );
    }

    #[test]
    fn corrupt_or_missing_sidecars_load_as_empty_and_are_rewritten() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![
            conversation(A, true, turns("completed")),
            conversation(B, true, turns("completed")),
        ]);
        write_all(directory.path(), &mut saved);
        std::fs::write(sidecar(directory.path(), A), b"{broken").unwrap();
        std::fs::remove_file(sidecar(directory.path(), B)).unwrap();

        let mut loaded = reopen(directory.path());
        for uuid in [A, B] {
            assert!(
                loaded.conversations[&format!("claude-{uuid}")]
                    .turns
                    .is_empty()
            );
        }
        // 缺失的侧文件等同空正文，不必补写；损坏的侧文件在下一次落盘时用空正文覆盖，
        // 主存档里的最后一轮状态同步更新为空（两者都会在原生历史重新投影后恢复）。
        let prepared = loaded.prepare(directory.path(), None).unwrap().unwrap();
        assert_eq!(
            file_names(&prepared),
            [format!("claude-{A}.json"), MAIN_FILE.to_owned()]
        );
        loaded
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns
            .set(turns("completed").as_array().unwrap().clone());
        write_all(directory.path(), &mut loaded);
        let reloaded = reopen(directory.path());
        assert_eq!(
            reloaded.conversations[&format!("claude-{A}")].turns.len(),
            1
        );
    }

    #[test]
    fn oversized_turns_are_refused_per_file_instead_of_truncated() {
        let directory = tempfile::tempdir().unwrap();
        let mut saved = state(vec![
            conversation(A, true, json!([])),
            conversation(B, true, turns("completed")),
        ]);
        let huge = "x".repeat(MAX_FILE_BYTES + 1);
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns
            .push(json!({"id":"huge","text":huge}));
        let failure = saved
            .prepare(directory.path(), None)
            .err()
            .expect("超过单文件上限必须拒绝");
        assert!(failure.to_string().contains("64 MiB"), "{failure}");
        // 只有超限的那个会话受影响；上限按文件计算，其他会话仍可保存。
        saved
            .conversations
            .get_mut(&format!("claude-{A}"))
            .unwrap()
            .turns
            .clear();
        assert!(saved.prepare(directory.path(), None).unwrap().is_some());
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
