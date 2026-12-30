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
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use super::{Conversation, Saved};
use crate::session_store_bridge::SessionStoreBridge;
use crate::turn_cache::{BoundedTurnCache, TurnLoader, TurnSlot};
use crate::turn_list::{SqliteTurnLoader, TurnList, TurnListPolicy, TurnLoadDiagKind};

const MAIN_FILE: &str = "remote-claude-sessions.json";
const TURNS_DIRECTORY: &str = "claude-session-turns";
/// 单个文件的大小上限；主存档与每个正文文件各自计算。
pub(super) const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;

/// Claude 专属轮次容器策略与元数据（委托共享 `turn_list::TurnList<ClaudeTurnMeta>` 实现 COW 与 LRU 缓存）。
#[derive(Default, Clone)]
pub(super) struct ClaudeTurnMeta {
    pub(super) rev: u64,
    pub(super) flushed: Option<u64>,
    pub(super) finished_serial: u64,
    pub(super) apart: bool,
    /// 记录是否因损坏侧文件解析失败而落回空正文（供共享重连识别 baseline_rebuild，直至 `set()` 重建完成）。
    pub(super) corrupt_loaded: bool,
    /// 记录损坏侧文件是否仍需回写修复，写入确认后在 `Saved::finish` 清零，避免后续每次保存无限重写。
    pub(super) corrupt_flush_pending: bool,
}

impl TurnListPolicy for ClaudeTurnMeta {
    fn on_mutate(&mut self) {
        self.rev += 1;
    }

    fn on_reset(&mut self, slot: Option<&TurnSlot>) {
        // R25-Q1b：set() 与 clear() 均统一清掉槽位的 corrupt_flush_pending，防止重置后残留旧损坏修复标记。
        if let Some(slot) = slot {
            slot.clear_corrupt_flush_pending();
        }
        self.corrupt_loaded = false;
        self.corrupt_flush_pending = false;
    }

    fn on_slot_loaded(&mut self, slot: &TurnSlot) {
        if slot.was_corrupt() {
            self.corrupt_loaded = true;
            if slot.needs_corrupt_flush() {
                self.corrupt_flush_pending = true;
                self.flushed = None;
            }
        }
    }

    fn serialize_as_empty(&self) -> bool {
        self.apart
    }

    fn policy_was_corrupt(&self) -> bool {
        self.corrupt_loaded
    }

    fn policy_needs_corrupt_flush(&self) -> bool {
        self.corrupt_flush_pending
    }

    fn clear_policy_corrupt_flush_pending(&mut self) {
        self.corrupt_flush_pending = false;
    }
}

pub(super) type Turns = TurnList<ClaudeTurnMeta>;

fn claude_turn_loader(
    id: &str,
    path: PathBuf,
    session_store: &Arc<SessionStoreBridge>,
) -> Arc<dyn TurnLoader> {
    Arc::new(SqliteTurnLoader::new(
        id.to_owned(),
        path,
        Arc::clone(session_store),
        None,
        Box::new(|kind, session_id, _legacy_path, err| {
            let event = match kind {
                TurnLoadDiagKind::SqliteUnreadable => "claude.store.sqlite-turns-unreadable",
                TurnLoadDiagKind::LegacyCorrupt => "claude.store.turns-corrupt",
                TurnLoadDiagKind::LegacyUnreadable => "claude.store.turns-unreadable",
            };
            report(event, json!({"conversation": session_id, "error": err}));
        }),
    ))
}

pub(super) fn conversation_has_any_content(
    turns: &Turns,
    directory: &Path,
    id: &str,
    session_store: &SessionStoreBridge,
) -> bool {
    turns.has_any_content_with_legacy(id, session_store, turns_path(directory, id))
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
        let meta = conversation.turns.policy_mut();
        meta.flushed = None;
        meta.finished_serial = self.next_write_serial;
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

    /// OPT-055：清零全部会话在权威存档中的瞬态只读视图强引用（`view_pin`），绝不递增 `rev` 或记入回滚日志。
    pub(super) fn clear_all_view_pins(&mut self) {
        for conversation in self.map.values_mut() {
            conversation.turns.clear_view_pin();
        }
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
            {
                let meta = conversation.turns.policy_mut();
                meta.rev = 0;
                meta.flushed = Some(0);
            }
            let Some(path) =
                turns_path(directory, &conversation.id).filter(|_| conversation.shared)
            else {
                continue;
            };
            anyhow::ensure!(
                !conversation.turns.has_inline_staged_content(),
                "Claude 存档包含旧内联正文，请运行升级安装程序"
            );
            conversation.turns.policy_mut().apart = true;
            let loader = claude_turn_loader(&conversation.id, path, session_store);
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
                        conversation.turns.policy_mut().flushed = None;
                    }
                    conversation.turns.attach_unloaded_slot(slot);
                }
                Err(()) => {
                    conversation.turns.policy_mut().flushed = None;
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
pub(super) fn turns_path(directory: &Path, id: &str) -> Option<PathBuf> {
    let uuid = id.strip_prefix("claude-")?;
    elves_core::is_canonical_uuid(uuid)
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
/// 旧 `{id}.json` 仅保留只读惰性导入（保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：v0.3.0，不删除既有用户旧文件）。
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
            let moved = conversation.turns.policy().apart != apart;
            if moved {
                conversation.turns.policy_mut().apart = apart;
                main_dirty = true;
            }
            if let Some(ref p) = path {
                let id = conversation.id.clone();
                let path = p.clone();
                conversation
                    .turns
                    .ensure_slot_with(&id, cache, || claude_turn_loader(&id, path, session_store));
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
            let unconfirmed = conversation.turns.policy().flushed.is_none()
                || conversation.turns.needs_corrupt_flush();
            let dirty =
                conversation.turns.policy().flushed != Some(conversation.turns.policy().rev);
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
            turns.push((key.clone(), conversation.turns.policy().rev));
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
            // 已确认删除落盘的会话同步注销旧缓存槽；未删会话同步清零残留 `view_pin`（即便 `!is_loaded()`）。
            for conversation in self.conversations.map.values_mut() {
                if conversation.deleted {
                    conversation.turns.clear_slot_after_commit();
                } else {
                    conversation.turns.sync_slot_active(conversation.active());
                    conversation.turns.clear_view_pin();
                }
            }
        }
        for (id, rev) in &marks.turns {
            if let Some(conversation) = self.conversations.map.get_mut(id)
                && marks.serial > conversation.turns.policy().finished_serial
            {
                conversation.turns.policy_mut().flushed = written.then_some(*rev);
                if written {
                    conversation.turns.clear_corrupt_flush_pending();
                    let active = conversation.active();
                    conversation.turns.commit_to_slot(active);
                }
                conversation.turns.policy_mut().finished_serial = marks.serial;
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
    use crate::session_store_bridge::TurnDirtyLog;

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
        assert_eq!(original.policy().rev, 1, "修改仍记入改动");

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
        assert_eq!(silent.policy().rev, 0);

        let mut iterated = copy.clone();
        for turn in &mut iterated {
            turn["status"] = json!("failed");
        }
        assert_eq!(copy[0]["status"], "inProgress");
        assert_eq!(iterated.policy().rev, 1);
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
                    let generation = self.bridge.next_mirror_generation_for(
                        id,
                        crate::session_store_bridge::MirrorGenerationKind::Content,
                    );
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

    #[test]
    fn turns_path_validates_prefix_and_canonical_uuid() {
        let dir = Path::new("/tmp/claude-store");
        let canonical = format!("claude-{A}");
        let expected = dir.join(TURNS_DIRECTORY).join(format!("{canonical}.json"));
        let cases: &[(&str, &str, Option<PathBuf>)] = &[
            ("canonical_lowercase_uuid", &canonical, Some(expected)),
            ("missing_prefix", A, None),
            (
                "uppercase_uuid",
                "claude-ABCDEF00-0000-4000-8000-000000000000",
                None,
            ),
            (
                "non_hyphenated_uuid",
                "claude-11111111111141118111111111111111",
                None,
            ),
            ("path_traversal", "claude-../escape", None),
        ];
        for (name, id, want) in cases {
            assert_eq!(&turns_path(dir, id), want, "{name}");
        }
    }
}
