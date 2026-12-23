//! 同一 Harness 的本机和远程入口共用优先事项；客户端目录和已读状态不是成员清单。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::{ApiError, notification_thread_id};

// 每次只发送有限数量的会话 ID，不限制持久名单容量；与 sidebar/list.js 的操作批量一致。
pub(crate) const MAX_CLEAR_IDS: usize = 4096;

// 用户要求优先事项“状态优先”排序在会话处理排队消息的轮次切换空窗期不跳位：
// 仅当存在正在派发（sending），或整队未暂停且队头（跳过编辑草稿与直发记录）为待自动派发 queued（Antigravity 兼容旧空串）时返回 true；
// 单条手动暂停、系统暂停或送达未知均不视为活跃队列。
pub(crate) fn has_active_visible_queue<'a>(
    paused: bool,
    visible_states: impl IntoIterator<Item = &'a str>,
    allow_empty_queued: bool,
) -> bool {
    let mut first_non_editing: Option<&str> = None;
    for state in visible_states {
        if state == "sending" {
            return true;
        }
        if first_non_editing.is_none() && state != "editing" {
            first_non_editing = Some(state);
        }
    }
    if paused {
        return false;
    }
    match first_non_editing {
        Some("queued") => true,
        Some("") => allow_empty_queued,
        _ => false,
    }
}

#[cfg(test)]
type TestWriter = Arc<dyn Fn(&[String]) -> anyhow::Result<()> + Send + Sync>;

pub(crate) struct RecentPriority {
    directory: PathBuf,
    database: Option<crate::storage::Database>,
    epoch: String,
    state: Mutex<State>,
    /// 锁序约束（ARCH-002）：
    /// 1. 绝不在持有 `self.state` 锁时获取 `persist_lock` 或 `submit_lock`，
    ///    也不在持有 `self.state` 锁时执行任何文件/SQLite IO 或诊断日志写入。
    /// 2. 唯一允许的嵌套锁序为 `persist_lock -> state` 与 `persist_lock -> submit_lock`；
    ///    `state` 与 `submit_lock` 持锁期间只做纯内存/非阻塞入队，禁止再获取其他锁。
    persist_lock: Arc<Mutex<PersistGate>>,
    /// 仅保护 `Some(database)` 下 `db.submit` 的入队顺序与单调序号水位，
    /// 持锁期间只执行内存通道发送，绝不阻塞等待 SQLite fsync。
    submit_lock: Mutex<u64>,
    #[cfg(test)]
    test_writer: Option<TestWriter>,
}

#[derive(Default)]
struct State {
    ids: Vec<String>,
    revision: u64,
    load_failed: bool,
    /// 每次 `ids` 实质变化或冲突补偿时单调递增，用于锁外落盘与异步提交防乱序覆盖。
    persist_seq: u64,
}

#[derive(Default)]
struct PersistGate {
    /// 已通过 `persist_lock` 路径成功落盘（或已由同步清除确认提交）的最大持久化序号。
    last_persisted_seq: u64,
    /// 已通过 `persist_lock` 路径尝试落盘（含写盘失败，用于防旧快照反超覆盖）的最大已提交序号（P2-1）。
    /// 注意：阶段 3 同步清除失败返回 503 时绝不推进此水位，避免吞掉同 `observed_seq` 的滞后异步写。
    max_attempted_seq: u64,
}

enum ClearCommitConflict {
    LoadFailed,
    RevisionChanged {
        repair_seq: u64,
        current_ids: Vec<String>,
    },
}

fn main_id(item: &Value) -> Option<&str> {
    let id = notification_thread_id(&item["id"])?;
    (item["archived"] != true
        && item["ephemeral"] != true
        && item["serviceSide"] != true
        && item["parentThreadId"]
            .as_str()
            .is_none_or(|parent| parent == id)
        && item["attachedToThreadId"].is_null()
        && item["threadSource"] != "subagent"
        && item["source"]["subAgent"].is_null()
        && item["source"]["subagent"].is_null()
        && item["priority"]["eligible"] != false)
        .then_some(id)
}

fn status(item: &Value) -> Option<&str> {
    item["status"]
        .as_str()
        .or_else(|| item["status"]["type"].as_str())
}

fn attention(item: &Value) -> Option<u8> {
    let side = &item["sideThreadAttention"];
    let own = item["priority"]["attentionState"].as_str();
    if own == Some("waiting")
        || status(item) == Some("waiting")
        || side["waiting"] == true
        || item["requests"].as_array().is_some_and(|r| !r.is_empty())
        || crate::service_history::status_has_waiting_active_flags(&item["status"])
    {
        Some(0)
    } else if own == Some("unread") || item["hasUnreadTurn"] == true || side["unread"] == true {
        Some(1)
    } else if own == Some("active")
        || item["priority"]["active"] == true
        || side["active"] == true
        || matches!(status(item), Some("active" | "inProgress" | "running"))
    {
        Some(2)
    } else {
        None
    }
}

fn rows(sidebar: &Value) -> impl Iterator<Item = &Value> {
    sidebar["recent"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(sidebar["pinnedThreads"].as_array().into_iter().flatten())
}

fn is_error_item(item: &Value) -> bool {
    item["priority"]["attentionState"] == "error"
        || item["priority"]["error"] == true
        || crate::service_history::turn_outcome_is_failed(&item["lastTurnOutcome"])
        || item["sideThreadAttention"]["error"] == true
}

fn removable(sidebar: &Value, allow_error: bool) -> HashSet<&str> {
    let mut eligible = HashSet::new();
    let mut blocked = HashSet::new();
    for item in rows(sidebar) {
        let Some(id) = main_id(item) else { continue };
        // 用户要求安卓打开时不清出优先事项。只有点击清除/移出时才使用这组条件，
        // 且必须有明确的状态证据；侧边关系未读完整时不能判为没有待处理事项。
        // 用户要求：优先事项分组“移出分组”与分组统一清除按钮（allow_error=true）均允许移出异常状态的会话，
        // 即使该异常轮伴随未读（侧栏主图标优先级 error > unread，仅显示红三角）或 status="failed"；
        // 仅仍处于运行中、等待审批/回复/未知等待、活跃队列、非异常未读或侧边关系不完整时阻断。
        let side = &item["sideThreadAttention"];
        let own = item["priority"]["attentionState"].as_str();
        let item_status = status(item);
        let has_error = is_error_item(item);
        let is_waiting = matches!(own, Some("waiting" | "approval" | "reply"))
            || item_status == Some("waiting")
            || side["waiting"] == true
            || side["approval"] == true
            || side["reply"] == true
            || side["waitingUnknown"] == true
            || item["requests"].as_array().is_some_and(|r| !r.is_empty())
            || crate::service_history::status_has_waiting_active_flags(&item["status"]);
        let is_active = own == Some("active")
            || item["priority"]["active"] == true
            || item["running"] == true
            || side["active"] == true
            || matches!(item_status, Some("active" | "inProgress" | "running"));
        let has_active_queue = item["hasActiveQueue"] == true || side["activeQueue"] == true;
        let is_unread =
            own == Some("unread") || item["hasUnreadTurn"] == true || side["unread"] == true;
        let error_allowed = allow_error && has_error;
        let status_ok = matches!(item_status, Some("idle" | "notLoaded"))
            || (error_allowed && item_status == Some("failed"));
        let read_ok = (item["hasUnreadTurn"] == false && !is_unread) || error_allowed;
        let error_ok = !has_error || allow_error;
        let side_complete_ok = matches!(item["backend"].as_str(), Some("claude" | "antigravity"))
            || sidebar["sideThreadsComplete"] != false;
        if status_ok
            && read_ok
            && error_ok
            && item["requestsKnown"] != false
            && !is_waiting
            && !is_active
            && !has_active_queue
            && side_complete_ok
        {
            eligible.insert(id);
        } else {
            blocked.insert(id);
        }
    }
    eligible.retain(|id| !blocked.contains(id));
    eligible
}

fn clearable(sidebar: &Value) -> HashSet<&str> {
    // 用户要求优先事项分组统一清除按钮与右键“移出分组”共用同一解除限制口径，允许识别并移出异常状态会话。
    removable(sidebar, true)
}

#[derive(Debug)]
pub(crate) struct ClearOutcome {
    pub(crate) removed: usize,
    pub(crate) removed_ids: Vec<String>,
    pub(crate) recent_priority_ids: Vec<String>,
    pub(crate) revision: u64,
    pub(crate) epoch: String,
}

impl RecentPriority {
    pub(crate) fn new(directory: &Path) -> Self {
        let (database, loaded) = match crate::storage::Database::open(directory) {
            Ok(db) => {
                let loaded = db.load::<Vec<String>>(crate::storage::Domain::Priority);
                (Some(db), loaded)
            }
            Err(error) => (None, Err(error)),
        };
        let state = match loaded {
            Ok(mut ids) => {
                let mut seen = HashSet::new();
                ids.retain(|id| {
                    notification_thread_id(&json!(id)).is_some() && seen.insert(id.clone())
                });
                State {
                    ids,
                    ..State::default()
                }
            }
            Err(error) => {
                Self::log_failure(&error);
                // 损坏的清单不按空清单覆盖；仍可正常使用会话和列表。
                State {
                    load_failed: true,
                    ..State::default()
                }
            }
        };
        Self {
            directory: directory.into(),
            database,
            epoch: uuid::Uuid::new_v4().to_string(),
            state: Mutex::new(state),
            persist_lock: Arc::new(Mutex::new(PersistGate::default())),
            submit_lock: Mutex::new(0),
            #[cfg(test)]
            test_writer: None,
        }
    }

    #[cfg(test)]
    fn new_with_test_writer(directory: &Path, writer: TestWriter) -> Self {
        Self {
            directory: directory.into(),
            database: None,
            epoch: uuid::Uuid::new_v4().to_string(),
            state: Mutex::new(State::default()),
            persist_lock: Arc::new(Mutex::new(PersistGate::default())),
            submit_lock: Mutex::new(0),
            test_writer: Some(writer),
        }
    }

    #[cfg(test)]
    fn new_with_db_and_test_writer(
        directory: &Path,
        database: crate::storage::Database,
        writer: TestWriter,
    ) -> Self {
        Self {
            directory: directory.into(),
            database: Some(database),
            epoch: uuid::Uuid::new_v4().to_string(),
            state: Mutex::new(State::default()),
            persist_lock: Arc::new(Mutex::new(PersistGate::default())),
            submit_lock: Mutex::new(0),
            test_writer: Some(writer),
        }
    }

    fn log_failure(error: &anyhow::Error) {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.recent_priority_storage_failed",
            json!({"error":format!("{error:#}")}),
        );
    }

    /// 锁外同步落盘原语（仅在释放 `self.state` 锁且持有 `persist_lock` 期间调用）。
    fn write_sync_payload(&self, ids: &[String]) -> anyhow::Result<()> {
        #[cfg(test)]
        if let Some(writer) = &self.test_writer {
            return writer(ids);
        }
        if let Some(db) = &self.database {
            db.write(crate::storage::Domain::Priority, &ids)
        } else {
            crate::storage::save(&self.directory, crate::storage::Domain::Priority, &ids)
        }
    }

    /// 后台事件自动触发的锁外持久化（用于 promote/forget/annotate 与并发冲突补偿）：
    /// 调用前必须已释放 `self.state` 锁，避免在持有内存锁或 `codex::Projection` 锁期间等待磁盘/SQLite IO。
    fn persist_async(&self, seq: u64, ids: Vec<String>) {
        if let Some(db) = &self.database {
            let value = match serde_json::to_value(&ids) {
                Ok(value) => value,
                Err(error) => {
                    Self::log_failure(&anyhow::Error::from(error));
                    return;
                }
            };
            let mut last_submitted = self
                .submit_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if seq <= *last_submitted {
                return;
            }
            *last_submitted = seq;
            let _write = db.submit(crate::storage::Domain::Priority, value);
            return;
        }
        self.persist_fallback_async(seq, ids);
    }

    /// 无长驻 `Database` 时的锁外落盘回退：
    /// 有 Tokio 运行时时投递到阻塞线程池，无运行时则在 `self.state` 锁外同步串行落盘；
    /// 两者统一由 `persist_lock` 串行并比对单调序号，防止并发写盘乱序覆盖。
    fn persist_fallback_async(&self, seq: u64, ids: Vec<String>) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            // 未持有长生命周期 Database 时严禁在 Tokio worker 线程同步 Database::open + drop(db)（会触发 worker.join），
            // 改投递到阻塞线程池并在 `persist_lock` 保护下按序号落盘。
            let directory = self.directory.clone();
            let persist_lock = Arc::clone(&self.persist_lock);
            #[cfg(test)]
            let test_writer = self.test_writer.clone();
            handle.spawn_blocking(move || {
                Self::persist_fallback_serialized(
                    &directory,
                    &persist_lock,
                    seq,
                    &ids,
                    #[cfg(test)]
                    test_writer.as_ref(),
                );
            });
        } else {
            Self::persist_fallback_serialized(
                &self.directory,
                &self.persist_lock,
                seq,
                &ids,
                #[cfg(test)]
                self.test_writer.as_ref(),
            );
        }
    }

    fn persist_fallback_serialized(
        directory: &Path,
        persist_lock: &Mutex<PersistGate>,
        seq: u64,
        ids: &[String],
        #[cfg(test)] test_writer: Option<&TestWriter>,
    ) {
        let mut gate = persist_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if seq <= gate.last_persisted_seq || seq <= gate.max_attempted_seq {
            return;
        }
        // 已提交到内存的更高序号一旦开始尝试落盘即抬高 `max_attempted_seq`，
        // 避免写盘失败后被滞后的更小 `seq` 旧快照反超覆盖（P2-1）。
        gate.max_attempted_seq = gate.max_attempted_seq.max(seq);
        let result = {
            #[cfg(test)]
            {
                if let Some(writer) = test_writer {
                    writer(ids)
                } else {
                    crate::storage::save(directory, crate::storage::Domain::Priority, &ids)
                }
            }
            #[cfg(not(test))]
            {
                crate::storage::save(directory, crate::storage::Domain::Priority, &ids)
            }
        };
        match result {
            Ok(()) => {
                gate.last_persisted_seq = gate.last_persisted_seq.max(seq);
            }
            Err(error) => {
                drop(gate);
                Self::log_failure(&error);
            }
        }
    }

    pub(crate) fn revision(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .revision
    }

    pub(crate) fn runtime_changed(&self) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .revision += 1;
    }

    fn mutate_ids_and_persist(&self, mutate: impl FnOnce(&mut Vec<String>) -> bool) {
        let pending_save = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.revision += 1;
            if !state.load_failed && mutate(&mut state.ids) {
                state.revision += 1;
                state.persist_seq += 1;
                Some((state.persist_seq, state.ids.clone()))
            } else {
                None
            }
        };
        if let Some((seq, ids)) = pending_save {
            self.persist_async(seq, ids);
        }
    }

    pub(crate) fn promote(&self, id: &str) {
        if notification_thread_id(&json!(id)).is_none() {
            return;
        }
        self.mutate_ids_and_persist(|ids| {
            if ids.iter().any(|current| current == id) {
                false
            } else {
                ids.insert(0, id.to_owned());
                true
            }
        });
    }

    pub(crate) fn forget(&self, id: &str) {
        self.mutate_ids_and_persist(|ids| {
            if ids.iter().any(|current| current == id) {
                ids.retain(|current| current != id);
                true
            } else {
                false
            }
        });
    }

    pub(crate) fn annotate(&self, sidebar: &mut Value, observed: u64) -> bool {
        let (current, pending_save, snapshot, changed) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            // 启动、分页、筛选和已读刷新都不会删除成员。旧目录即使带有未读，
            // 也不得在另一端清除之后重新加入；只返回当前已保存的清单。
            let current = state.revision == observed;
            let mut changed = false;
            let mut pending_save = None;
            if current && !state.load_failed {
                let mut known: HashSet<_> = state.ids.iter().map(String::as_str).collect();
                let mut added: Vec<_> = rows(sidebar)
                    .filter_map(|item| {
                        let id = main_id(item)?;
                        let weight = attention(item)?;
                        known.insert(id).then_some((
                            weight,
                            item["recencyAt"]
                                .as_u64()
                                .or_else(|| item["updatedAt"].as_u64())
                                .unwrap_or(0),
                            id,
                        ))
                    })
                    .collect();
                drop(known);
                if !added.is_empty() {
                    added.sort_unstable_by_key(|(weight, time, id)| {
                        (*weight, std::cmp::Reverse(*time), *id)
                    });
                    state
                        .ids
                        .extend(added.into_iter().map(|(_, _, id)| id.to_owned()));
                    state.revision += 1;
                    state.persist_seq += 1;
                    pending_save = Some((state.persist_seq, state.ids.clone()));
                    changed = true;
                }
            }
            let snapshot = (!state.load_failed).then(|| (state.ids.clone(), state.revision));
            (current, pending_save, snapshot, changed)
        };
        if let Some((seq, ids)) = pending_save {
            self.persist_async(seq, ids);
        }
        if let Some((ids, revision)) = snapshot {
            let allowed = if current {
                let eligible = clearable(sidebar);
                ids.iter()
                    .filter(|id| eligible.contains(id.as_str()))
                    .map(String::as_str)
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            sidebar["recentPriorityClearableIds"] = json!(allowed);
            sidebar["recentPriorityClearableComplete"] = json!(current);
            sidebar["recentPriorityIds"] = json!(ids);
            sidebar["priorityRevision"] = json!(revision);
            sidebar["priorityEpoch"] = json!(self.epoch);
        }
        changed
    }

    #[cfg(test)]
    pub(crate) fn clear(
        &self,
        sidebar: &Value,
        requested: &HashSet<&str>,
        observed: u64,
    ) -> anyhow::Result<usize> {
        self.clear_with_snapshot(sidebar, requested, observed)
            .map(|outcome| outcome.removed)
    }

    /// 核对候选会话并同步落盘后返回移出明细与最新权威名单，供发起端直接更新列表、免二次全量刷新。
    #[cfg(test)]
    pub(crate) fn clear_with_snapshot(
        &self,
        sidebar: &Value,
        requested: &HashSet<&str>,
        observed: u64,
    ) -> anyhow::Result<ClearOutcome> {
        self.clear_with_snapshot_options(sidebar, requested, observed, false)
    }

    /// 核对候选会话并同步落盘；`allow_error` 允许移出异常状态会话（右键单条移出与分组统一清除按钮均开启）。
    pub(crate) fn clear_with_snapshot_options(
        &self,
        sidebar: &Value,
        requested: &HashSet<&str>,
        observed: u64,
        allow_error: bool,
    ) -> anyhow::Result<ClearOutcome> {
        // 严格遵守锁序 `persist_lock -> state` / `persist_lock -> submit_lock`：
        // 同步写盘全程在 `persist_lock` 保护下执行，写盘期间绝不持有 `self.state` 锁。
        let mut persist_gate = self
            .persist_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        // 阶段 1：短时获取 `self.state` 校验版本并计算候选移出集合，不提前修改内存状态。
        let (retained, removed_ids, observed_seq) = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.load_failed {
                return Err(ApiError::new(503, "优先事项存储暂不可用，未移出会话").into());
            }
            if state.revision != observed {
                return Err(ApiError::new(409, "会话状态已变化，请刷新优先事项后重试").into());
            }
            let eligible = removable(sidebar, allow_error);
            let mut retained = Vec::with_capacity(state.ids.len());
            let mut removed_ids = Vec::new();
            for id in &state.ids {
                if requested.contains(id.as_str()) && eligible.contains(id.as_str()) {
                    removed_ids.push(id.clone());
                } else {
                    retained.push(id.clone());
                }
            }
            if removed_ids.is_empty() {
                return Ok(ClearOutcome {
                    removed: 0,
                    removed_ids,
                    recent_priority_ids: state.ids.clone(),
                    revision: state.revision,
                    epoch: self.epoch.clone(),
                });
            }
            (retained, removed_ids, state.persist_seq)
        };

        // 阶段 2（仅 `Some(db)` 路径）：
        // - `None` 路径由 `persist_lock` 全程串行保护，阶段 3 期间绝无并发滞后写盘，禁止提前推高水位；
        // - `Some(db)` 路径下 `db.write` 与 `db.submit` 共用 `storage.rs` 单写者 FIFO 通道，需在 `db.write`
        //   入队前将 `submit_lock` 水位推进至 `observed_seq` 以阻断滞后 `seq <= observed_seq` 在阶段 3 后反超覆盖，
        //   同时记录是否实际抬高水位以便阶段 3 失败返回 503 时精确回补（P1-1）。
        let advanced_submit_watermark = if self.database.is_some() {
            let mut last_submitted = self
                .submit_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if observed_seq > *last_submitted {
                *last_submitted = observed_seq;
                true
            } else {
                false
            }
        } else {
            false
        };

        // 阶段 3：锁外同步持久化；若失败，因内存尚未改动，天然保持原名单与版本号不变。
        if let Err(error) = self.write_sync_payload(&retained) {
            if self.database.is_some() && advanced_submit_watermark {
                // 阶段 2 为防并发滞后反超推进了 `submit_lock` 水位，但阶段 3 同步写盘失败回滚：
                // 在仍持有 `persist_gate` 期间检查是否已有更新写操作接管（`state.persist_seq == observed_seq`），
                // 若无接管则递增 `persist_seq` 并经 `persist_async` 补齐当前内存快照，确保滞后写不被 503 吞掉（P1-1）。
                let recovery = {
                    let mut state = self
                        .state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if !state.load_failed && state.persist_seq == observed_seq {
                        state.persist_seq += 1;
                        Some((state.persist_seq, state.ids.clone()))
                    } else {
                        None
                    }
                };
                if let Some((recovery_seq, current_ids)) = recovery {
                    self.persist_async(recovery_seq, current_ids);
                }
            }
            drop(persist_gate);
            Self::log_failure(&error);
            return Err(ApiError::new(503, "无法保存优先事项，未移出会话").into());
        }

        // 阶段 4：落盘成功后重新短时获取 `self.state` 提交内存；若落盘期间状态被并发修改，
        // 则放弃本次移出并返回 409，同时在 `persist_gate` 保护下补写当前最新内存快照，
        // 避免磁盘残留已放弃的清除结果。
        let commit_result = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.load_failed {
                Err(ClearCommitConflict::LoadFailed)
            } else if state.revision != observed {
                state.persist_seq += 1;
                Err(ClearCommitConflict::RevisionChanged {
                    repair_seq: state.persist_seq,
                    current_ids: state.ids.clone(),
                })
            } else {
                let removed = removed_ids.len();
                state.ids = retained;
                state.revision += 1;
                state.persist_seq += 1;
                Ok((
                    ClearOutcome {
                        removed,
                        removed_ids,
                        recent_priority_ids: state.ids.clone(),
                        revision: state.revision,
                        epoch: self.epoch.clone(),
                    },
                    state.persist_seq,
                ))
            }
        };

        match commit_result {
            Ok((outcome, committed_seq)) => {
                if self.database.is_some() {
                    let mut last_submitted = self
                        .submit_lock
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    *last_submitted = (*last_submitted).max(committed_seq);
                } else {
                    persist_gate.last_persisted_seq =
                        persist_gate.last_persisted_seq.max(committed_seq);
                    persist_gate.max_attempted_seq =
                        persist_gate.max_attempted_seq.max(committed_seq);
                }
                Ok(outcome)
            }
            Err(ClearCommitConflict::LoadFailed) => {
                Err(ApiError::new(503, "优先事项存储暂不可用，未移出会话").into())
            }
            Err(ClearCommitConflict::RevisionChanged {
                repair_seq,
                current_ids,
            }) => {
                if let Some(db) = &self.database {
                    // 严禁提前释放 `persist_gate`（P1-2）：
                    // 1. 在 `persist_gate -> submit_lock` 保护下按单调序号向单写者 FIFO 通道入队修复写
                    //    （若期间已有更高 `seq` 入队则自动跳过，避免旧 `repair_seq` 反向覆盖最新写）；
                    // 2. 仍持 `persist_gate` 借 `db.read(Domain::Priority)` 的同域写队列 FIFO 栅栏等待落盘收敛，
                    //    确保释放 `persist_gate` 与返回 409 前 SQLite 不残留任何被放弃的清除结果。
                    self.persist_async(repair_seq, current_ids);
                    if let Err(error) = db.read(crate::storage::Domain::Priority) {
                        drop(persist_gate);
                        Self::log_failure(&error);
                    }
                } else {
                    // 无长驻 Database 时直接复用当前 `persist_lock` 同步补写最新快照，
                    // 避免已放弃的清除结果停留在磁盘或与后台回退任务乱序覆盖。
                    persist_gate.max_attempted_seq = persist_gate.max_attempted_seq.max(repair_seq);
                    match self.write_sync_payload(&current_ids) {
                        Ok(()) => {
                            persist_gate.last_persisted_seq =
                                persist_gate.last_persisted_seq.max(repair_seq);
                        }
                        Err(error) => {
                            drop(persist_gate);
                            Self::log_failure(&error);
                        }
                    }
                }
                Err(ApiError::new(409, "会话状态已变化，请刷新优先事项后重试").into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearable_blocks_error_attention_and_failed_outcomes_without_auto_promoting() {
        let sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": [
                {
                    "id": "claude-failed",
                    "backend": "claude",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "error", "error": true }
                },
                {
                    "id": "codex-side-failed",
                    "backend": "codex",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "sideThreadAttention": { "error": true }
                },
                {
                    "id": "agy-clean",
                    "backend": "antigravity",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "lastTurnOutcome": { "status": "completed", "kind": "completed" },
                    "priority": { "attentionState": "idle", "error": false }
                }
            ]
        });
        assert!(
            attention(&sidebar["recent"][0]).is_none(),
            "历史失败态不自动拉入优先事项"
        );
        let eligible = clearable(&sidebar);
        assert!(
            eligible.contains("claude-failed"),
            "已读且无运行/等待/队列的失败会话应进入可统一清除/移出名单"
        );
        assert!(
            eligible.contains("codex-side-failed"),
            "侧边异常且无运行/等待/队列的会话应进入可统一清除/移出名单"
        );
        assert!(
            eligible.contains("agy-clean"),
            "空闲已读无异常的会话允许移出优先事项"
        );
        let strict_eligible = removable(&sidebar, false);
        assert!(
            !strict_eligible.contains("claude-failed"),
            "显式 allow_error=false 时仍排除已读失败会话"
        );
        assert!(
            !strict_eligible.contains("codex-side-failed"),
            "显式 allow_error=false 时仍排除侧边异常会话"
        );
    }

    #[test]
    fn removable_with_allow_error_allows_error_states_and_keeps_active_waiting_and_plain_unread_blocked()
     {
        let sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": [
                {
                    "id": "claude-failed-read",
                    "backend": "claude",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "error", "error": true }
                },
                {
                    "id": "codex-rate-limit-unread",
                    "backend": "codex",
                    "status": { "type": "notLoaded" },
                    "hasUnreadTurn": true,
                    "lastTurnOutcome": { "status": "failed", "kind": "rateLimit" },
                    "priority": { "attentionState": "error", "error": true }
                },
                {
                    "id": "agy-failed-status-unread",
                    "backend": "antigravity",
                    "status": "failed",
                    "hasUnreadTurn": true,
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "error", "error": true }
                },
                {
                    "id": "codex-side-failed",
                    "backend": "codex",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "sideThreadAttention": { "error": true }
                },
                {
                    "id": "codex-plain-unread",
                    "backend": "codex",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": true,
                    "priority": { "attentionState": "unread", "error": false }
                },
                {
                    "id": "claude-failed-but-active",
                    "backend": "claude",
                    "status": { "type": "active" },
                    "hasUnreadTurn": false,
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "active", "active": true, "error": true }
                },
                {
                    "id": "codex-failed-but-waiting",
                    "backend": "codex",
                    "status": { "type": "waiting", "activeFlags": ["waitingOnApproval"] },
                    "hasUnreadTurn": false,
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "waiting", "error": true }
                },
                {
                    "id": "codex-failed-requests-unknown",
                    "backend": "codex",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "requestsKnown": false,
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "error", "error": true }
                },
                {
                    "id": "claude-failed-active-queue",
                    "backend": "claude",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "hasActiveQueue": true,
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "error", "error": true }
                },
                {
                    "id": "codex-failed-side-approval",
                    "backend": "codex",
                    "status": { "type": "idle" },
                    "hasUnreadTurn": false,
                    "sideThreadAttention": { "approval": true },
                    "lastTurnOutcome": { "status": "failed", "kind": "failed" },
                    "priority": { "attentionState": "error", "error": true }
                }
            ]
        });
        let eligible = removable(&sidebar, true);
        for allowed in [
            "claude-failed-read",
            "codex-rate-limit-unread",
            "agy-failed-status-unread",
            "codex-side-failed",
        ] {
            assert!(
                eligible.contains(allowed),
                "allow_error 须放行异常会话 {allowed}"
            );
        }
        for blocked in [
            "codex-plain-unread",
            "claude-failed-but-active",
            "codex-failed-but-waiting",
            "codex-failed-requests-unknown",
            "claude-failed-active-queue",
            "codex-failed-side-approval",
        ] {
            assert!(
                !eligible.contains(blocked),
                "allow_error 仍须阻断 {blocked}"
            );
        }

        let mut incomplete_sidebar = sidebar.clone();
        incomplete_sidebar["sideThreadsComplete"] = json!(false);
        let incomplete_eligible = removable(&incomplete_sidebar, true);
        assert!(
            !incomplete_eligible.contains("codex-rate-limit-unread"),
            "Codex 侧边不完整时 allow_error 仍不得放行"
        );
        assert!(
            incomplete_eligible.contains("claude-failed-read"),
            "Claude 不受 Codex sideThreadsComplete=false 阻断"
        );

        let dir = tempfile::tempdir().unwrap();
        let priority = RecentPriority::new(dir.path());
        priority.promote("codex-plain-unread");
        priority.promote("codex-rate-limit-unread");
        let observed = priority.revision();
        let outcome = priority
            .clear_with_snapshot_options(
                &sidebar,
                &HashSet::from(["codex-rate-limit-unread", "codex-plain-unread"]),
                observed,
                true,
            )
            .unwrap();
        assert_eq!(outcome.removed, 1);
        assert_eq!(outcome.removed_ids, vec!["codex-rate-limit-unread"]);
        assert_eq!(outcome.recent_priority_ids, vec!["codex-plain-unread"]);
    }

    #[test]
    fn clear_with_snapshot_returns_removed_ids_remaining_list_and_revision() {
        let dir = tempfile::tempdir().unwrap();
        let priority = RecentPriority::new(dir.path());
        priority.promote("t-keep-unread");
        priority.promote("t-remove-b");
        priority.promote("t-remove-a");
        let observed = priority.revision();
        let sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": [
                { "id": "t-remove-a", "backend": "antigravity", "status": { "type": "idle" }, "hasUnreadTurn": false },
                { "id": "t-remove-b", "backend": "claude", "status": { "type": "idle" }, "hasUnreadTurn": false },
                { "id": "t-keep-unread", "backend": "codex", "status": { "type": "idle" }, "hasUnreadTurn": true }
            ]
        });
        let requested = HashSet::from(["t-remove-a", "t-keep-unread"]);
        let outcome = priority
            .clear_with_snapshot(&sidebar, &requested, observed)
            .unwrap();
        assert_eq!(outcome.removed, 1);
        assert_eq!(outcome.removed_ids, vec!["t-remove-a"]);
        assert_eq!(
            outcome.recent_priority_ids,
            vec!["t-remove-b", "t-keep-unread"]
        );
        assert_eq!(outcome.revision, observed + 1);
    }

    #[test]
    fn persist_runs_outside_state_lock_preserves_order_and_rolls_back_on_failure() {
        use std::sync::mpsc;
        use std::time::Duration;

        struct InterceptGate {
            started: mpsc::Sender<Vec<String>>,
            release: mpsc::Receiver<anyhow::Result<()>>,
        }

        let dir = tempfile::tempdir().unwrap();
        let writes = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
        let gate = Arc::new(Mutex::new(None::<InterceptGate>));
        let writes_hook = Arc::clone(&writes);
        let gate_hook = Arc::clone(&gate);
        let writer: TestWriter = Arc::new(move |ids: &[String]| {
            let snapshot = ids.to_vec();
            let active_gate = gate_hook.lock().unwrap().take();
            if let Some(active) = active_gate {
                active.started.send(snapshot.clone()).unwrap();
                let outcome = active.release.recv().unwrap();
                if outcome.is_ok() {
                    writes_hook.lock().unwrap().push(snapshot);
                }
                return outcome;
            }
            writes_hook.lock().unwrap().push(snapshot);
            Ok(())
        });

        let priority = Arc::new(RecentPriority::new_with_test_writer(dir.path(), writer));
        priority.promote("t-keep");
        priority.promote("t-clear");
        let observed = priority.revision();
        let sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": [
                { "id": "t-clear", "backend": "antigravity", "status": { "type": "idle" }, "hasUnreadTurn": false },
                { "id": "t-keep", "backend": "codex", "status": { "type": "idle" }, "hasUnreadTurn": true }
            ]
        });

        // 1) 同步落盘期间必须已释放 `self.state` 锁，允许并发读取且写盘失败时原状态零改动。
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *gate.lock().unwrap() = Some(InterceptGate {
            started: started_tx,
            release: release_rx,
        });
        let priority_fail = Arc::clone(&priority);
        let sidebar_fail = sidebar.clone();
        let clear_fail = std::thread::spawn(move || {
            let requested = HashSet::from(["t-clear"]);
            priority_fail.clear_with_snapshot(&sidebar_fail, &requested, observed)
        });
        let attempted = started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(attempted, vec!["t-keep"]);
        assert_eq!(
            priority.revision(),
            observed,
            "同步落盘期间读取 revision 绝不能被 self.state 锁阻塞"
        );
        let mut probe_sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": []
        });
        priority.annotate(&mut probe_sidebar, observed);
        assert_eq!(
            probe_sidebar["recentPriorityIds"],
            json!(["t-clear", "t-keep"]),
            "落盘确认前不得暴露未提交的清除结果"
        );
        release_tx
            .send(Err(anyhow::anyhow!("simulated disk full")))
            .unwrap();
        let fail_err = clear_fail.join().unwrap().unwrap_err();
        assert_eq!(
            fail_err.downcast_ref::<ApiError>().unwrap().status_code(),
            503
        );
        assert_eq!(priority.revision(), observed);
        priority.annotate(&mut probe_sidebar, observed);
        assert_eq!(
            probe_sidebar["recentPriorityIds"],
            json!(["t-clear", "t-keep"])
        );

        // 2) 同步落盘期间并发 promote 不被阻塞，触发 409 冲突并自动补偿落盘收敛至最新状态。
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *gate.lock().unwrap() = Some(InterceptGate {
            started: started_tx,
            release: release_rx,
        });
        let priority_conflict = Arc::clone(&priority);
        let sidebar_conflict = sidebar.clone();
        let clear_conflict = std::thread::spawn(move || {
            let requested = HashSet::from(["t-clear"]);
            priority_conflict.clear_with_snapshot(&sidebar_conflict, &requested, observed)
        });
        let attempted = started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(attempted, vec!["t-keep"]);
        {
            let _guard = rt.enter();
            priority.promote("t-concurrent");
        }
        assert!(priority.revision() > observed);
        release_tx.send(Ok(())).unwrap();
        let conflict_err = clear_conflict.join().unwrap().unwrap_err();
        assert_eq!(
            conflict_err
                .downcast_ref::<ApiError>()
                .unwrap()
                .status_code(),
            409
        );
        rt.shutdown_timeout(Duration::from_secs(5));
        let expected_latest = vec![
            "t-concurrent".to_owned(),
            "t-clear".to_owned(),
            "t-keep".to_owned(),
        ];
        assert_eq!(
            writes.lock().unwrap().last(),
            Some(&expected_latest),
            "冲突后最终落盘必须收敛至最新内存名单，不得残留被放弃的清除结果"
        );

        // 3) 迟到的过时序号快照必须被 persist_lock 水位忽略，防止乱序覆盖。
        let write_count_before_stale = writes.lock().unwrap().len();
        RecentPriority::persist_fallback_serialized(
            dir.path(),
            &priority.persist_lock,
            1,
            &["stale-snapshot".to_owned()],
            priority.test_writer.as_ref(),
        );
        assert_eq!(writes.lock().unwrap().len(), write_count_before_stale);
        assert_eq!(writes.lock().unwrap().last(), Some(&expected_latest));

        // 4) 真实 SQLite (Some(database)) 路径下验证 submit_lock 防乱序水位与重载一致性。
        let sqlite_dir = tempfile::tempdir().unwrap();
        let sqlite_priority = RecentPriority::new(sqlite_dir.path());
        sqlite_priority.promote("db-keep");
        sqlite_priority.promote("db-clear");
        let db_observed = sqlite_priority.revision();
        let db_sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": [
                { "id": "db-clear", "backend": "claude", "status": { "type": "idle" }, "hasUnreadTurn": false },
                { "id": "db-keep", "backend": "codex", "status": { "type": "idle" }, "hasUnreadTurn": true }
            ]
        });
        let cleared = sqlite_priority
            .clear_with_snapshot(&db_sidebar, &HashSet::from(["db-clear"]), db_observed)
            .unwrap();
        assert_eq!(cleared.recent_priority_ids, vec!["db-keep"]);
        sqlite_priority.promote("db-latest");
        sqlite_priority.forget("db-keep");
        // 模拟较早序号的异步写入滞后到达，不得覆盖最新 SQLite 记录。
        sqlite_priority.persist_async(1, vec!["stale-db-snapshot".to_owned()]);
        let restored = RecentPriority::new(sqlite_dir.path());
        let mut restored_sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": []
        });
        restored.annotate(&mut restored_sidebar, restored.revision());
        assert_eq!(restored_sidebar["recentPriorityIds"], json!(["db-latest"]));
    }

    #[test]
    fn p1_1_clear_503_does_not_swallow_lagging_promote_on_fallback_and_sqlite_paths() {
        use std::sync::mpsc;
        use std::time::Duration;

        let sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": [
                { "id": "A", "backend": "antigravity", "status": { "type": "idle" }, "hasUnreadTurn": false },
                { "id": "B", "backend": "claude", "status": { "type": "idle" }, "hasUnreadTurn": true }
            ]
        });

        // 1) `None`（fallback）路径：promote("B") 拿完 seq 后挂起在写盘前 -> clear 阶段 3 返回 503
        //    -> 放行 promote("B") 后磁盘最终必须包含 "B"，绝不被阶段 2 提前抬高的水位吞掉。
        {
            let dir = tempfile::tempdir().unwrap();
            let writes = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
            let fail_next = Arc::new(Mutex::new(false));
            let writes_hook = Arc::clone(&writes);
            let fail_hook = Arc::clone(&fail_next);
            let writer: TestWriter = Arc::new(move |ids: &[String]| {
                let mut fail = fail_hook.lock().unwrap();
                if *fail {
                    *fail = false;
                    return Err(anyhow::anyhow!("simulated fallback disk full"));
                }
                writes_hook.lock().unwrap().push(ids.to_vec());
                Ok(())
            });
            let priority = Arc::new(RecentPriority::new_with_test_writer(dir.path(), writer));
            priority.promote("A");
            assert_eq!(writes.lock().unwrap().last(), Some(&vec!["A".to_owned()]));

            // 模拟 `promote("B")` 已完成 `state` 提交并拿到 seq，但在调用 `persist_async` 写盘前挂起。
            let (lagging_seq, lagging_ids, observed) = {
                let mut state = priority.state.lock().unwrap();
                state.ids.insert(0, "B".to_owned());
                state.revision += 2;
                state.persist_seq += 1;
                (state.persist_seq, state.ids.clone(), state.revision)
            };
            let (ready_tx, ready_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            let priority_lagging = Arc::clone(&priority);
            let lagging_thread = std::thread::spawn(move || {
                ready_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                priority_lagging.persist_async(lagging_seq, lagging_ids);
            });
            ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();

            *fail_next.lock().unwrap() = true;
            let err = priority
                .clear_with_snapshot(&sidebar, &HashSet::from(["A"]), observed)
                .unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().unwrap().status_code(), 503);

            release_tx.send(()).unwrap();
            lagging_thread.join().unwrap();
            assert_eq!(
                writes.lock().unwrap().last(),
                Some(&vec!["B".to_owned(), "A".to_owned()]),
                "None 路径 503 失败后放行滞后 promote(\"B\")，磁盘最终必须包含 B"
            );
        }

        // 2) `Some(db)`（真实 SQLite）路径：promote("B") 拿完 seq 后挂起在写盘前 -> clear 阶段 3 返回 503
        //    -> 放行 promote("B") 后 SQLite 最终必须包含 "B"，绝不被水位静默吞掉。
        {
            let dir = tempfile::tempdir().unwrap();
            let db = crate::storage::Database::open(dir.path()).unwrap();
            let db_hook = db.clone();
            let fail_next = Arc::new(Mutex::new(false));
            let fail_hook = Arc::clone(&fail_next);
            let writer: TestWriter = Arc::new(move |ids: &[String]| {
                let mut fail = fail_hook.lock().unwrap();
                if *fail {
                    *fail = false;
                    return Err(anyhow::anyhow!("simulated sqlite write failure"));
                }
                db_hook.write(crate::storage::Domain::Priority, &ids)
            });
            let priority = Arc::new(RecentPriority::new_with_db_and_test_writer(
                dir.path(),
                db.clone(),
                writer,
            ));
            priority.promote("A");
            assert_eq!(
                db.load::<Vec<String>>(crate::storage::Domain::Priority)
                    .unwrap(),
                vec!["A".to_owned()]
            );

            let (lagging_seq, lagging_ids, observed) = {
                let mut state = priority.state.lock().unwrap();
                state.ids.insert(0, "B".to_owned());
                state.revision += 2;
                state.persist_seq += 1;
                (state.persist_seq, state.ids.clone(), state.revision)
            };
            let (ready_tx, ready_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            let priority_lagging = Arc::clone(&priority);
            let lagging_thread = std::thread::spawn(move || {
                ready_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                priority_lagging.persist_async(lagging_seq, lagging_ids);
            });
            ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();

            *fail_next.lock().unwrap() = true;
            let err = priority
                .clear_with_snapshot(&sidebar, &HashSet::from(["A"]), observed)
                .unwrap_err();
            assert_eq!(err.downcast_ref::<ApiError>().unwrap().status_code(), 503);

            release_tx.send(()).unwrap();
            lagging_thread.join().unwrap();
            assert_eq!(
                db.load::<Vec<String>>(crate::storage::Domain::Priority)
                    .unwrap(),
                vec!["B".to_owned(), "A".to_owned()],
                "Some(db) 路径 503 失败后 SQLite 必须包含 B，不得被阶段 2 水位吞掉"
            );
            let restored = RecentPriority::new(dir.path());
            let mut restored_sidebar = json!({
                "sideThreadsComplete": true,
                "pinnedThreads": [],
                "recent": []
            });
            restored.annotate(&mut restored_sidebar, restored.revision());
            assert_eq!(restored_sidebar["recentPriorityIds"], json!(["B", "A"]));
        }
    }

    #[test]
    fn p1_2_sqlite_409_compensation_keeps_persist_gate_and_leaves_no_abandoned_clear() {
        use std::sync::mpsc;
        use std::time::Duration;

        enum SyncAction {
            GateAndWrite {
                entered: mpsc::Sender<Vec<String>>,
                proceed: mpsc::Receiver<()>,
                written: mpsc::Sender<()>,
            },
            /// C2 刚获取 `persist_gate` 进入阶段 3 瞬间触发：
            /// 使用独立只读 `rusqlite::Connection`（不走 `db.read()` 的 FIFO 栅栏）直接查 SQLite，
            /// 验证 C1 释放 `persist_gate` 前 409 补偿写已经落盘收敛，绝不残留被放弃的 `["db-keep"]`。
            InspectDiskAndFail {
                expected_write_ids: Vec<String>,
                observed_disk: mpsc::Sender<Vec<String>>,
                error_msg: String,
            },
        }

        let dir = tempfile::tempdir().unwrap();
        let db = crate::storage::Database::open(dir.path()).unwrap();
        let db_path = dir.path().join(crate::storage::FILE);
        let actions = Arc::new(Mutex::new(std::collections::VecDeque::<SyncAction>::new()));
        let actions_hook = Arc::clone(&actions);
        let db_hook = db.clone();
        let db_path_hook = db_path.clone();
        let writer: TestWriter = Arc::new(move |ids: &[String]| {
            let next = actions_hook.lock().unwrap().pop_front();
            match next {
                Some(SyncAction::GateAndWrite {
                    entered,
                    proceed,
                    written,
                }) => {
                    entered.send(ids.to_vec()).unwrap();
                    proceed.recv_timeout(Duration::from_secs(5)).unwrap();
                    let res = db_hook.write(crate::storage::Domain::Priority, &ids);
                    let _ = written.send(());
                    res
                }
                Some(SyncAction::InspectDiskAndFail {
                    expected_write_ids,
                    observed_disk,
                    error_msg,
                }) => {
                    assert_eq!(
                        ids,
                        expected_write_ids.as_slice(),
                        "应为并发重试 C2 刚接手 persist_gate 进入阶段 3 的写盘请求"
                    );
                    // 直接打开独立只读 rusqlite 连接查询 SQLite `priority_records` 表（storage.rs 中
                    // Domain::Priority 文档的物理落盘表，按 ordinal 存储 JSON 字符串），绕过 `db.read()`
                    // 的同域写队列 FIFO 栅栏，严格校验 C1 释放 persist_gate 前磁盘已收敛。
                    let ro_conn = rusqlite::Connection::open_with_flags(
                        &db_path_hook,
                        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
                    )
                    .expect("独立只读连接应能打开 SQLite 数据库");
                    ro_conn
                        .busy_timeout(Duration::from_secs(5))
                        .expect("设置独立只读连接 busy_timeout 失败");
                    let disk_ids: Vec<String> = {
                        let mut stmt = ro_conn
                            .prepare(
                                "SELECT payload FROM priority_records \
                                 WHERE domain = ?1 AND section = '' \
                                 ORDER BY ordinal, record_key",
                            )
                            .expect("准备 priority_records 只读查询失败");
                        stmt.query_map([crate::storage::Domain::Priority.name()], |row| {
                            row.get::<_, String>(0)
                        })
                        .expect("查询 priority_records 失败")
                        .map(|raw| {
                            serde_json::from_str::<String>(
                                &raw.expect("读取 priority_records 行失败"),
                            )
                            .expect("解析 priority_records payload JSON 失败")
                        })
                        .collect()
                    };
                    let doc_ids: Vec<String> =
                        crate::storage::read_document(&ro_conn, crate::storage::Domain::Priority)
                            .expect("独立只读连接解码 Priority 文档失败")
                            .map(serde_json::from_value)
                            .transpose()
                            .expect("Priority 文档反序列化失败")
                            .unwrap_or_default();
                    assert_eq!(
                        disk_ids, doc_ids,
                        "priority_records 表直查与 read_document 解码结果必须一致"
                    );
                    drop(ro_conn);
                    observed_disk.send(disk_ids).unwrap();
                    Err(anyhow::anyhow!(error_msg))
                }
                None => db_hook.write(crate::storage::Domain::Priority, &ids),
            }
        });

        let priority = Arc::new(RecentPriority::new_with_db_and_test_writer(
            dir.path(),
            db.clone(),
            writer,
        ));
        priority.promote("db-keep");
        priority.promote("db-clear");
        let observed = priority.revision();
        let sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": [
                { "id": "db-clear", "backend": "claude", "status": { "type": "idle" }, "hasUnreadTurn": false },
                { "id": "db-concurrent", "backend": "antigravity", "status": { "type": "idle" }, "hasUnreadTurn": false },
                { "id": "db-keep", "backend": "codex", "status": { "type": "idle" }, "hasUnreadTurn": true }
            ]
        });

        let expected = vec![
            "db-concurrent".to_owned(),
            "db-clear".to_owned(),
            "db-keep".to_owned(),
        ];

        let (entered_tx, entered_rx) = mpsc::channel();
        let (proceed_tx, proceed_rx) = mpsc::channel();
        let (written_tx, written_rx) = mpsc::channel();
        let (c2_disk_tx, c2_disk_rx) = mpsc::channel();
        {
            let mut q = actions.lock().unwrap();
            q.push_back(SyncAction::GateAndWrite {
                entered: entered_tx,
                proceed: proceed_rx,
                written: written_tx,
            });
            q.push_back(SyncAction::InspectDiskAndFail {
                expected_write_ids: vec!["db-clear".to_owned(), "db-keep".to_owned()],
                observed_disk: c2_disk_tx,
                error_msg: "retry 503".into(),
            });
        }

        let priority_c1 = Arc::clone(&priority);
        let sidebar_c1 = sidebar.clone();
        let c1 = std::thread::spawn(move || {
            priority_c1.clear_with_snapshot(&sidebar_c1, &HashSet::from(["db-clear"]), observed)
        });

        // C1 进入阶段 3（仍持 persist_gate）但尚未把 ["db-keep"] 写入 SQLite。
        let attempted = entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(attempted, vec!["db-keep"]);

        // 并发 promote("db-concurrent") 先落盘，使 C1 随后的阶段 3 写盘真实将 SQLite 覆写为被放弃的 ["db-keep"]。
        priority.promote("db-concurrent");
        let next_observed = priority.revision();
        assert_eq!(
            db.load::<Vec<String>>(crate::storage::Domain::Priority)
                .unwrap(),
            expected
        );

        // 提前在放行 C1 前拉起并发重试 C2，并通过启动信号与短等待确保 C2 在 C1 持 persist_gate 期间
        // 确定性阻塞争抢 persist_lock（P2-1）。
        let (c2_ready_tx, c2_ready_rx) = mpsc::channel();
        let priority_c2 = Arc::clone(&priority);
        let sidebar_c2 = sidebar.clone();
        let c2 = std::thread::spawn(move || {
            c2_ready_tx.send(()).unwrap();
            priority_c2.clear_with_snapshot(
                &sidebar_c2,
                &HashSet::from(["db-concurrent"]),
                next_observed,
            )
        });
        c2_ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        assert!(
            c2_disk_rx.try_recv().is_err(),
            "C1 仍持 persist_gate 时，C2 必须阻塞等待而不得提前进入阶段 3"
        );

        // 放行 C1 写入 ["db-keep"]；C1 阶段 4 冲突后在 persist_gate 内完成补偿落盘收敛再释放锁，
        // 紧接着 C2 接手 persist_gate 进入阶段 3 时用独立只读连接直查 SQLite 并返回 503。
        proceed_tx.send(()).unwrap();
        written_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let disk_on_c2_enter = c2_disk_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            disk_on_c2_enter, expected,
            "C2 刚获取 persist_gate 进入阶段 3 瞬间，独立只读 SQLite 连接必须已读到收敛结果，绝不残留被放弃的 [\"db-keep\"]"
        );

        let err_c1 = c1.join().unwrap().unwrap_err();
        assert_eq!(
            err_c1.downcast_ref::<ApiError>().unwrap().status_code(),
            409
        );
        let err_c2 = c2.join().unwrap().unwrap_err();
        assert_eq!(
            err_c2.downcast_ref::<ApiError>().unwrap().status_code(),
            503
        );

        assert_eq!(
            db.load::<Vec<String>>(crate::storage::Domain::Priority)
                .unwrap(),
            expected,
            "409 补偿在 persist_gate 保护下完成后，SQLite 绝不得残留被放弃的清除结果 [\"db-keep\"]"
        );
        let restored = RecentPriority::new(dir.path());
        let mut restored_sidebar = json!({
            "sideThreadsComplete": true,
            "pinnedThreads": [],
            "recent": []
        });
        restored.annotate(&mut restored_sidebar, restored.revision());
        assert_eq!(restored_sidebar["recentPriorityIds"], json!(expected));
    }

    #[test]
    fn p2_1_fallback_write_failure_blocks_older_seq_overwrite_and_allows_newer_seq() {
        let dir = tempfile::tempdir().unwrap();
        let writes = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
        let fail_next = Arc::new(Mutex::new(false));
        let writes_hook = Arc::clone(&writes);
        let fail_hook = Arc::clone(&fail_next);
        let writer: TestWriter = Arc::new(move |ids: &[String]| {
            let mut fail = fail_hook.lock().unwrap();
            if *fail {
                *fail = false;
                return Err(anyhow::anyhow!("simulated transient disk failure"));
            }
            writes_hook.lock().unwrap().push(ids.to_vec());
            Ok(())
        });

        let priority = RecentPriority::new_with_test_writer(dir.path(), writer);
        priority.promote("A");
        assert_eq!(writes.lock().unwrap().len(), 1);
        assert_eq!(writes.lock().unwrap().last(), Some(&vec!["A".to_owned()]));

        // T2(seq=3) 尝试写盘失败 -> max_attempted_seq 推进到 3。
        *fail_next.lock().unwrap() = true;
        RecentPriority::persist_fallback_serialized(
            dir.path(),
            &priority.persist_lock,
            3,
            &["A".to_owned()],
            priority.test_writer.as_ref(),
        );
        assert_eq!(writes.lock().unwrap().len(), 1);

        // 滞后的 T1(seq=2) 不得在 T2(seq=3) 写盘失败后反超覆盖旧快照 ["B", "A"]。
        RecentPriority::persist_fallback_serialized(
            dir.path(),
            &priority.persist_lock,
            2,
            &["B".to_owned(), "A".to_owned()],
            priority.test_writer.as_ref(),
        );
        assert_eq!(
            writes.lock().unwrap().len(),
            1,
            "滞后更小 seq 快照不得在更高 seq 写盘失败后反超覆盖"
        );
        assert_eq!(writes.lock().unwrap().last(), Some(&vec!["A".to_owned()]));

        // 更新的 T3(seq=4) 仍可正常落盘恢复最新状态。
        RecentPriority::persist_fallback_serialized(
            dir.path(),
            &priority.persist_lock,
            4,
            &["C".to_owned(), "A".to_owned()],
            priority.test_writer.as_ref(),
        );
        assert_eq!(writes.lock().unwrap().len(), 2);
        assert_eq!(
            writes.lock().unwrap().last(),
            Some(&vec!["C".to_owned(), "A".to_owned()])
        );
    }
}
