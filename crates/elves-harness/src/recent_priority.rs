//! 同一 Harness 的本机和远程入口共用优先事项；客户端目录和已读状态不是成员清单。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::{ApiError, notification_thread_id};

// 每次只发送有限数量的会话 ID，不限制持久名单容量；与 sidebar/list.js 的操作批量一致。
pub(crate) const MAX_CLEAR_IDS: usize = 4096;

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
    /// 已通过 `persist_lock` 路径落盘（或已由同步清除接管）的最大持久化序号。
    last_persisted_seq: u64,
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
        || item["status"]["activeFlags"]
            .as_array()
            .is_some_and(|flags| {
                flags
                    .iter()
                    .any(|flag| flag == "waitingOnApproval" || flag == "waitingOnUserInput")
            })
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

fn clearable(sidebar: &Value) -> HashSet<&str> {
    let mut eligible = HashSet::new();
    let mut blocked = HashSet::new();
    for item in rows(sidebar) {
        let Some(id) = main_id(item) else { continue };
        // 用户要求安卓打开时不清出优先事项。只有点击清除时才使用这组条件，
        // 且必须有明确的空闲、已读且无异常证据；侧边关系未读完整时不能判为没有待处理事项。
        let has_error = item["priority"]["attentionState"] == "error"
            || item["priority"]["error"] == true
            || crate::service_history::turn_outcome_is_failed(&item["lastTurnOutcome"])
            || item["sideThreadAttention"]["error"] == true;
        if matches!(status(item), Some("idle" | "notLoaded"))
            && item["hasUnreadTurn"] == false
            && item["requestsKnown"] != false
            && !has_error
            && attention(item).is_none()
            && (matches!(item["backend"].as_str(), Some("claude" | "antigravity"))
                || sidebar["sideThreadsComplete"] != false)
        {
            eligible.insert(id);
        } else {
            blocked.insert(id);
        }
    }
    eligible.retain(|id| !blocked.contains(id));
    eligible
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
        if seq <= gate.last_persisted_seq {
            return;
        }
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
                gate.last_persisted_seq = seq;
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

    pub(crate) fn promote(&self, id: &str) {
        if notification_thread_id(&json!(id)).is_none() {
            return;
        }
        let pending_save = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.revision += 1;
            if state.load_failed || state.ids.iter().any(|current| current == id) {
                None
            } else {
                state.ids.insert(0, id.to_owned());
                state.revision += 1;
                state.persist_seq += 1;
                Some((state.persist_seq, state.ids.clone()))
            }
        };
        if let Some((seq, ids)) = pending_save {
            self.persist_async(seq, ids);
        }
    }

    pub(crate) fn forget(&self, id: &str) {
        let pending_save = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.revision += 1;
            if !state.load_failed && state.ids.iter().any(|current| current == id) {
                state.ids.retain(|current| current != id);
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
    pub(crate) fn clear_with_snapshot(
        &self,
        sidebar: &Value,
        requested: &HashSet<&str>,
        observed: u64,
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
            let eligible = clearable(sidebar);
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

        // 阶段 2：在释放 `self.state` 锁后推进写盘水位，防止滞后的旧异步快照在本轮同步落盘之后乱序覆盖。
        if self.database.is_some() {
            let mut last_submitted = self
                .submit_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *last_submitted = (*last_submitted).max(observed_seq);
        } else {
            persist_gate.last_persisted_seq = persist_gate.last_persisted_seq.max(observed_seq);
        }

        // 阶段 3：锁外同步持久化；若失败，因内存尚未改动，天然保持原名单与版本号不变。
        if let Err(error) = self.write_sync_payload(&retained) {
            drop(persist_gate);
            Self::log_failure(&error);
            return Err(ApiError::new(503, "无法保存优先事项，未移出会话").into());
        }

        // 阶段 4：落盘成功后重新短时获取 `self.state` 提交内存；若落盘期间状态被并发修改，
        // 则放弃本次移出并返回 409，同时补写当前最新内存快照，避免磁盘残留已放弃的清除结果。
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
                if self.database.is_some() {
                    drop(persist_gate);
                    self.persist_async(repair_seq, current_ids);
                } else {
                    // 无长驻 Database 时直接复用当前 `persist_lock` 同步补写最新快照，
                    // 避免已放弃的清除结果停留在磁盘或与后台回退任务乱序覆盖。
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
            !eligible.contains("claude-failed"),
            "已读但失败的会话禁止一键清除/移出优先事项"
        );
        assert!(
            !eligible.contains("codex-side-failed"),
            "侧边异常的会话禁止一键清除/移出优先事项"
        );
        assert!(
            eligible.contains("agy-clean"),
            "空闲已读无异常的会话允许移出优先事项"
        );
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
}
