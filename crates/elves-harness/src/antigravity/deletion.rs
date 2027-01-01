use super::*;
use crate::input_files::{
    StagedBatchKey, collect_active_map_staged_batches,
    collect_referenced_staged_batches_from_value, collect_session_disk_staged_candidates,
    list_deferred_staged_thread_ids, purge_deleted_session_staged_batches_with_opt_controller,
    read_deferred_staged_entry_for_thread, record_deferred_staged_batches_with_affected,
    remove_deferred_staged_batches, remove_non_link_file_in_dir,
    session_store_has_any_rows_for_ids,
};
use crate::session_deletion::{self as permanent, Record};

fn collect_agy_conversation_memory_batches(
    state_dir: &Path,
    c: &Conversation,
    out: &mut HashSet<StagedBatchKey>,
) {
    // 严格使用 `loaded_arc()` 只读已加载轮次，绝不调用 `c.turns.iter()` 唤醒冷会话 `TurnSlot`。
    if let Some(turns) = c.turns.loaded_arc() {
        for turn in turns.iter() {
            collect_referenced_staged_batches_from_value(state_dir, turn.as_ref(), out);
        }
    }
    for message in &c.remote_queue.messages {
        collect_referenced_staged_batches_from_value(state_dir, &message.payload, out);
    }
    for edit in c.remote_queue.edits.values() {
        collect_referenced_staged_batches_from_value(state_dir, &edit.original.payload, out);
        collect_referenced_staged_batches_from_value(state_dir, &edit.result, out);
    }
    for pending in c.pending_steering_records.values() {
        collect_referenced_staged_batches_from_value(state_dir, &pending.payload, out);
    }
}

#[cfg(test)]
fn test_discover_lock_waiters()
-> &'static std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>> {
    static WAITERS: std::sync::OnceLock<
        std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>,
    > = std::sync::OnceLock::new();
    WAITERS.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

#[cfg(test)]
fn notify_test_discover_lock_wait(thread_id: &str) {
    if let Some(tx) = test_discover_lock_waiters()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(thread_id)
    {
        let _ = tx.send(());
    }
}

/// 主会话永久删除开始前冻结的关联侧边快照（单一真相源）：
/// - `side_native_ids`：送入 `discover` / `prepare` 的待删原生 ID（跳过已核验 `native_cleaned == true` 的临时侧边）；
/// - `side_signatures`：`thread_id -> (native_id, native_cleaned, superseded_native_ids)`，
///   在构造 `affected` 与持有 `discover:<inst_id>` 锁后均严格与该冻结快照比对，杜绝 `discover` 期间并发新增、
///   改绑或状态迁移的侧边会话漏入本地清理却逃逸原生删盘的 TOCTOU 竞态。
struct DeletionSideSnapshot {
    side_native_ids: Vec<String>,
    side_signatures: HashMap<String, (String, bool, Vec<String>)>,
}

impl DeletionSideSnapshot {
    fn from_children(side_children: &[Conversation]) -> Self {
        let mut side_native_ids = Vec::new();
        let mut side_signatures = HashMap::with_capacity(side_children.len());
        for side in side_children {
            let native_cleaned = side.side.as_ref().is_some_and(|s| s.native_cleaned);
            side_signatures.insert(
                side.id.clone(),
                (
                    side.native_id.clone(),
                    native_cleaned,
                    side.superseded_native_ids.clone(),
                ),
            );
            // 已核验清盘的临时侧边不再塞入 extraNativeIds，避免其他活跃 agy 回写幽灵摘要行后误拦主会话删除；
            // 该侧边仍保留在 side_signatures/affected 中由 clean_local 清理本地记录与 turns 文件。
            if native_cleaned {
                continue;
            }
            if !side.native_id.is_empty() && !side_native_ids.contains(&side.native_id) {
                side_native_ids.push(side.native_id.clone());
            }
            for old_id in &side.superseded_native_ids {
                if !old_id.is_empty() && !side_native_ids.contains(old_id) {
                    side_native_ids.push(old_id.clone());
                }
            }
        }
        Self {
            side_native_ids,
            side_signatures,
        }
    }

    fn matches_saved(&self, saved: &SavedStore, parent_id: &str, instance_id: &str) -> bool {
        let mut seen = 0usize;
        for child in saved.conversations.values() {
            if child.deleted
                || child.config.instance_id() != instance_id
                || child.side_parent_id() != Some(parent_id)
            {
                continue;
            }
            let Some((native_id, native_cleaned, superseded)) = self.side_signatures.get(&child.id)
            else {
                return false;
            };
            let current_cleaned = child.side.as_ref().is_some_and(|s| s.native_cleaned);
            if &child.native_id != native_id
                || current_cleaned != *native_cleaned
                || &child.superseded_native_ids != superseded
            {
                return false;
            }
            seen += 1;
        }
        seen == self.side_signatures.len()
    }
}

impl Antigravity {
    /// 只读采集当前所有存活 Antigravity 会话在内存中的暂存批次引用，并返回所有已删除会话 ID 集合；
    /// 全程使用无锁发布快照与 `loaded_arc()`，绝不唤醒冷会话 `TurnSlot`。
    pub(crate) fn collect_active_staged_batches(
        &self,
        excluded_ids: &HashSet<String>,
        out: &mut HashSet<StagedBatchKey>,
    ) -> HashSet<String> {
        let snap = self.saved.read_snapshot();
        collect_active_map_staged_batches(
            snap.conversations.iter(),
            excluded_ids,
            |conv| conv.deleted,
            |conv, acc| collect_agy_conversation_memory_batches(&self.directory, conv, acc),
            out,
        )
    }

    /// 返回当前仍处于路线 2 `state == "deferred"`（原生 `.db` 尚未删盘）的会话 ID 集合，
    /// 供 `collect_retained_staged_batches` 精确区分活跃延迟记录与已完成删盘的待补清侧表条目。
    pub(crate) fn active_deferred_deletion_thread_ids(&self) -> HashSet<String> {
        self.deletions
            .deferred_records()
            .into_iter()
            .map(|record| record.thread_id)
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn turn_cache_loaded_sessions_for_test(&self) -> usize {
        self.turn_cache.stats().loaded_sessions
    }

    async fn collect_candidates_for_ids(
        &self,
        ids: &[String],
        mut candidates: HashSet<StagedBatchKey>,
    ) -> Result<HashSet<StagedBatchKey>, &'static str> {
        let disk_found =
            collect_session_disk_staged_candidates(self.directory.clone(), TURNS_DIR, ids).await?;
        candidates.extend(disk_found);
        Ok(candidates)
    }

    /// 合并延迟表内待擦除批次与受影响 ID、执行跨会话引用保护擦除并在成功后移除延迟表条目（路线 1 与路线 2 共用）。
    /// 返回 `true` 表示本次擦除与延迟表清理均成功完成（无需继续重试）。
    async fn purge_and_clear_deferred_staged(
        &self,
        thread_id: &str,
        ids: &[String],
        mut candidates: HashSet<StagedBatchKey>,
        require_deferred_read: bool,
    ) -> bool {
        let mut all_ids_set: HashSet<String> = ids.iter().cloned().collect();
        all_ids_set.insert(thread_id.to_owned());
        let state_dir = self.directory.clone();
        let tid_read = thread_id.to_owned();
        match tokio::task::spawn_blocking(move || {
            read_deferred_staged_entry_for_thread(&state_dir, &tid_read)
        })
        .await
        {
            Ok(Ok(entry)) => {
                all_ids_set.extend(entry.affected_ids);
                candidates.extend(entry.batches);
            }
            _ if require_deferred_read => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.staged_purge_skipped",
                    json!({ "backend": "antigravity", "code": "deferred_state_unreadable" }),
                );
                return false;
            }
            _ => {}
        }
        let all_ids: Vec<String> = all_ids_set.into_iter().collect();
        let purged = purge_deleted_session_staged_batches_with_opt_controller(
            self.controller.get().and_then(Weak::upgrade),
            &self.directory,
            &all_ids,
            Some(thread_id),
            &candidates,
            |excluded, out| self.collect_active_staged_batches(excluded, out),
        )
        .await;
        match purged {
            Ok(_) => {
                let state_dir = self.directory.clone();
                let tid_rm = thread_id.to_owned();
                let removed = tokio::task::spawn_blocking(move || {
                    remove_deferred_staged_batches(&state_dir, &tid_rm)
                })
                .await
                .is_ok_and(|res| res.is_ok());
                if !removed {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "harness.staged_purge_skipped",
                        json!({ "backend": "antigravity", "code": "deferred_state_remove_failed" }),
                    );
                }
                removed
            }
            Err(code) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.staged_purge_skipped",
                    json!({ "backend": "antigravity", "code": code }),
                );
                false
            }
        }
    }

    /// 路线 2 延迟删盘完成时读取进入 `deferred` 前持久化的待清理暂存批次并执行跨会话共享保护物理擦除。
    async fn finalize_deferred_staged_purge(&self, record: &Record) -> bool {
        let mut ids = record.thread_ids.clone();
        if !ids.contains(&record.thread_id) {
            ids.push(record.thread_id.clone());
        }
        self.purge_and_clear_deferred_staged(&record.thread_id, &ids, HashSet::new(), true)
            .await
    }

    /// 单一真源判定 Antigravity 会话是否仍存在待清本地状态（零唤醒冷 `TurnSlot`、零 `view_pin`），
    /// 同时供 `clean_local` 与 `is_local_cleanup_complete_for_record` 复用，杜绝两处门禁口径漂移。
    /// 注意：`antigravity/mod.rs` 重启遍历所有会话时会统一把 `compaction` 置为 `{"state":"idle"}`，
    /// 因此 `Null` 与默认空闲态 `{"state":"idle"}` 均视为无待清活跃压缩，避免重启后永久阻塞 `retry_stale_deferred_staged_batches`。
    fn conversation_needs_local_cleanup(c: &Conversation) -> bool {
        let has_active_compaction = !c.compaction.is_null()
            && c.compaction.as_object().is_none_or(|map| {
                !(map.len() == 1 && map.get("state").and_then(Value::as_str) == Some("idle"))
            });
        // OPT-060：复用 `TurnList::loaded_is_empty()` 零唤醒判定内存非空轮次，免去多余 `Arc::clone`，
        // 冷会话（返回 `None`）继续由后续 `session-store.db` 行检查与旧侧文件清理路径覆盖。
        !c.deleted
            || c.turns.loaded_is_empty() == Some(false)
            || !c.superseded_native_ids.is_empty()
            || c.rewound_transcript_len.is_some()
            || !c.remote_queue.messages.is_empty()
            || !c.remote_queue.edits.is_empty()
            || !c.pending_steering_records.is_empty()
            || !c.goal.is_null()
            || c.active_turn_id.is_some()
            || has_active_compaction
            || c.side.as_ref().is_some_and(|s| !s.closed)
    }

    /// 核实指定删除记录的本地内存、旧侧文件与 `session-store.db` 均已全部清理完成（零唤醒冷会话 `TurnSlot`），
    /// 供 `retry_stale_deferred_staged_batches` 严守 `local_cleaned` 门禁。
    async fn is_local_cleanup_complete_for_record(
        &self,
        record: &Record,
        all_ids: &HashSet<String>,
    ) -> bool {
        // 存储进入失败保护态时严禁误判本地已清净并强推终态。
        if self.is_storage_failed() {
            return false;
        }
        let snap = self.saved.read_snapshot();
        for c in snap.conversations.values() {
            if c.config.instance_id() != record.instance_id {
                continue;
            }
            let matches = all_ids.contains(&c.id)
                || c.side_parent_id() == Some(record.thread_id.as_str())
                || record.native_ids.contains(&c.native_id)
                || c.superseded_native_ids
                    .iter()
                    .any(|old_id| record.native_ids.contains(old_id));
            if !matches {
                continue;
            }
            if Self::conversation_needs_local_cleanup(c) {
                return false;
            }
        }
        drop(snap);
        let state_dir = self.directory.clone();
        let legacy_dir = self.directory.join(TURNS_DIR);
        let check_ids: Vec<String> = all_ids.iter().cloned().collect();
        let non_subagent_ids: Vec<String> = all_ids
            .iter()
            .filter(|id| !Self::is_subagent_id(id))
            .cloned()
            .collect();
        tokio::task::spawn_blocking(move || {
            // 与 `remove_non_link_file_in_dir` 同口径：先核验父目录 `antigravity-session-turns` 本身非链接且为目录，
            // 防止父目录被换成符号链接/Junction 且目标下无 `{id}.json` 时绕过门禁误推进为 cleaned。
            match std::fs::symlink_metadata(&legacy_dir) {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Ok(meta) if !elves_core::is_link_metadata(&meta) && meta.is_dir() => {
                    for id in &check_ids {
                        let path = legacy_dir.join(format!("{id}.json"));
                        match std::fs::symlink_metadata(&path) {
                            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                            _ => return false,
                        }
                    }
                }
                _ => return false,
            }
            // OPT-058 第 2 轮 MUST-2：核实 `session-store.db` 中已无任何残留行，防止 `persist_locked`
            // 仅写完 `harness.db` 就崩溃/失败时提前推进为 `cleaned`。
            if !non_subagent_ids.is_empty()
                && !matches!(
                    session_store_has_any_rows_for_ids(&state_dir, &non_subagent_ids),
                    Ok(false)
                )
            {
                return false;
            }
            true
        })
        .await
        .unwrap_or(false)
    }

    /// 补清因暂态数据源故障未能即时清理的延迟侧表条目（OPT-058 MUST-4 / 第 2 轮 MUST-2）：
    /// 仅当持 `deletions.serial`、`self.deletions.get(&tid)` 明确存在且状态为 `"deleted"` 或 `"cleaned"`，
    /// 且本地存档、旧侧文件与 `session-store.db` 均已确认清空时才允许执行擦除并推进为 `"cleaned"`。
    async fn retry_stale_deferred_staged_batches(&self) {
        let state_dir = self.directory.clone();
        let Ok(Ok(thread_ids)) =
            tokio::task::spawn_blocking(move || list_deferred_staged_thread_ids(&state_dir)).await
        else {
            return;
        };
        if thread_ids.is_empty() {
            return;
        }
        for tid in thread_ids {
            if !self.is_accepting() {
                break;
            }
            // 先获取 `deletions.serial`（遵循 `lifecycle_gate -> deletions.serial` 锁序），
            // 避免先删侧表后因锁忙漏推进 `state = "cleaned"`。
            let Ok(_serial) = self.deletions.serial.try_lock() else {
                break;
            };
            let Some(record) = self.deletions.get(&tid) else {
                continue;
            };
            if !matches!(record.state.as_str(), "deleted" | "cleaned") {
                continue;
            }
            let state_dir = self.directory.clone();
            let tid_read = tid.clone();
            let Ok(Ok(entry)) = tokio::task::spawn_blocking(move || {
                read_deferred_staged_entry_for_thread(&state_dir, &tid_read)
            })
            .await
            else {
                continue;
            };
            let mut all_ids: HashSet<String> = record.thread_ids.iter().cloned().collect();
            all_ids.insert(tid.clone());
            all_ids.extend(entry.affected_ids);
            if !self
                .is_local_cleanup_complete_for_record(&record, &all_ids)
                .await
            {
                continue;
            }
            let ids_vec: Vec<String> = all_ids.into_iter().collect();
            if self
                .purge_and_clear_deferred_staged(&tid, &ids_vec, HashSet::new(), true)
                .await
                && let Some(mut rec) = self.deletions.get(&tid)
                && rec.state == "deleted"
            {
                rec.state = "cleaned".into();
                let _ = self.deletions.save_async(rec).await;
            }
        }
    }

    pub(super) async fn check_permanent_deletion(&self, id: &str) -> anyhow::Result<()> {
        let saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get(id)
            .filter(|c| !c.deleted)
            .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
        self.deletions.check_conversation_barriers(
            &c.config.instance_id(),
            &c.native_id,
            &c.superseded_native_ids,
        )
    }

    pub(super) async fn native_delete_call(
        &self,
        config: &EnvConfig,
        mut request: Value,
    ) -> anyhow::Result<Value> {
        crate::instances::validate_instance_env_config(config)?;
        if config.is_local() {
            let test_override = self.test_gemini_root.lock().ok().and_then(|g| g.clone());
            let root = match test_override {
                Some(path) => path,
                None => directories::BaseDirs::new()
                    .context("无法确定本机用户目录")?
                    .home_dir()
                    .join(".gemini"),
            };
            tokio::task::spawn_blocking(move || permanent::agy::call(&root, request))
                .await
                .context("本机会话清理任务异常结束")
        } else {
            request["executable"] = json!(config.executable);
            permanent::wsl(&config.distribution, &config.user, request).await
        }
    }

    pub(super) async fn deletion_plan_for_single(
        &self,
        c: &Conversation,
        check_idle: bool,
    ) -> anyhow::Result<Value> {
        self.deletion_plan_with_extras(c, &[], check_idle).await
    }

    async fn deletion_plan_with_extras(
        &self,
        c: &Conversation,
        extra_side_native_ids: &[String],
        check_idle: bool,
    ) -> anyhow::Result<Value> {
        let mut all_ids: Vec<String> = Vec::new();
        if !c.native_id.is_empty() {
            all_ids.push(c.native_id.clone());
        }
        for id in &c.superseded_native_ids {
            if !id.is_empty() && !all_ids.contains(id) {
                all_ids.push(id.clone());
            }
        }
        for id in extra_side_native_ids {
            if !id.is_empty() && !all_ids.contains(id) {
                all_ids.push(id.clone());
            }
        }
        let Some((primary_id, extra_ids)) = all_ids.split_first() else {
            return Err(error(409, "原生会话尚未建立有效磁盘标识，本次未删除"));
        };
        let mut request = json!({
            "backend": "antigravity",
            "action": if check_idle { "prepare" } else { "discover" },
            "nativeId": primary_id,
        });
        if !extra_ids.is_empty() {
            request["extraNativeIds"] = json!(extra_ids);
        }
        let reply = self
            .native_delete_call(&c.config, request)
            .await
            .map_err(|e| error(503, format!("无法准备原生会话删除，本次未删除：{e:#}")))?;
        permanent::checked(reply)
    }

    async fn collect_side_children_for_deletion(&self, parent: &Conversation) -> Vec<Conversation> {
        self.saved
            .read_snapshot()
            .conversations
            .values()
            .filter(|child| {
                !child.deleted
                    && child.config.instance_id() == parent.config.instance_id()
                    && child.side_parent_id() == Some(parent.id.as_str())
            })
            .cloned()
            .collect()
    }

    async fn ensure_side_idle_for_parent_deletion(
        &self,
        side: &Conversation,
    ) -> anyhow::Result<()> {
        if side.active() {
            return Err(error(409, "侧边会话执行中，无法删除"));
        }
        self.deletion_idle(side).await
    }

    async fn deletion_idle(&self, c: &Conversation) -> anyhow::Result<()> {
        if c.active()
            || c.compacting()
            || c.remote_queue
                .messages
                .iter()
                .any(|m| matches!(m.state.as_str(), "sending" | "unknown"))
            || c.remote_queue
                .edits
                .values()
                .any(|e| !matches!(e.state.as_str(), "editing" | "committed" | "canceled"))
            || self
                .requests
                .lock()
                .await
                .get(&c.id)
                .is_some_and(|r| !r.is_empty())
        {
            return Err(error(
                409,
                "会话或关联子会话仍在执行、等待交互或存在待核对操作，本次未删除",
            ));
        }
        Ok(())
    }

    pub(super) async fn delete_permanently(
        self: &Arc<Self>,
        c: &Conversation,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let total_started = Instant::now();
        self.deletion_idle(c).await?;
        // 删除主会话前核对并冻结全部关联侧边（临时 + 持久，含重启后尚未加载的持久侧边与未清盘临时侧边）：
        // 任一侧边执行中或存在待处理交互时直接拒绝，绝不自动中断侧边或派发主会话删除。
        let inst_id = c.config.instance_id();
        let side_children = self.collect_side_children_for_deletion(c).await;
        for side in &side_children {
            self.ensure_side_idle_for_parent_deletion(side).await?;
        }
        let side_snapshot = DeletionSideSnapshot::from_children(&side_children);
        // 先只读发现关联范围（通过 extraNativeIds 将侧边会话及其子代理一并纳入本机/WSL 原生删除计划）；
        // 本服务已确认空闲的 CLI 尚未退出时，磁盘状态可能尚未刷新。
        let discover_started = Instant::now();
        let initial = self
            .deletion_plan_with_extras(c, &side_snapshot.side_native_ids, false)
            .await?;
        let discover_ms = discover_started.elapsed().as_millis() as u64;
        let native_ids = permanent::ids(&initial)?;
        for id in &native_ids {
            self.deletions.barrier(&inst_id, id)?;
        }
        let mut affected: Vec<Conversation> = {
            let saved = self.saved.lock().await;
            if !side_snapshot.matches_saved(&saved, &c.id, &inst_id) {
                return Err(error(409, "关联侧边会话范围已变化，本次未删除，请重试"));
            }
            saved
                .conversations
                .values()
                .filter(|child| {
                    !child.deleted
                        && child.config.instance_id() == inst_id
                        && (child.id == c.id
                            || child.side_parent_id() == Some(c.id.as_str())
                            || native_ids.contains(&child.native_id)
                            || child
                                .superseded_native_ids
                                .iter()
                                .any(|old_id| native_ids.contains(old_id)))
                })
                .cloned()
                .collect()
        };
        affected.sort_by(|a, b| a.id.cmp(&b.id));
        let mut locks = Vec::new();
        for child in &affected {
            if child.id != c.id {
                locks.push(self.lock(&child.id).await.lock_owned().await);
            }
        }
        for child in &affected {
            let latest = self.conversation(&child.id).await?;
            if latest.side_parent_id() == Some(c.id.as_str()) {
                self.ensure_side_idle_for_parent_deletion(&latest).await?;
            } else {
                self.deletion_idle(&latest).await?;
            }
        }
        // 与本实例的后台只读会话发现互斥（保持 conv_lock -> discover:<inst_id> 锁顺序避免死锁），
        // 避免删除准备与落盘期间被后台发现并发重导入正待删除的会话或触碰本地摘要库。
        let lock_wait_started = Instant::now();
        let discovery_gate = self.lock(&format!("discover:{inst_id}")).await;
        #[cfg(test)]
        notify_test_discover_lock_wait(&c.id);
        let _discovery_guard = discovery_gate.lock().await;
        let discover_lock_wait_ms = lock_wait_started.elapsed().as_millis() as u64;
        // 持 discover 锁后严格用 discover 前冻结的 `side_snapshot` 二次核验关联侧边集合与原生状态未变化，
        // 彻底消除 discover 期间并发 create_side_thread / cleanup_ephemeral_side_native 的 TOCTOU 竞态。
        {
            let saved = self.saved.lock().await;
            if !side_snapshot.matches_saved(&saved, &c.id, &inst_id) {
                return Err(error(409, "关联侧边会话范围已变化，本次未删除，请重试"));
            }
        }
        let inst_id_for_owned = inst_id.clone();
        let mut owned: HashSet<String> = {
            let runtimes = self.runtimes.lock().await;
            affected
                .iter()
                .filter(|child| {
                    runtimes.get(&child.id).is_some_and(|rt| {
                        rt.client.is_live() && rt.native_session_id == child.native_id
                    })
                })
                .map(|child| child.native_id.clone())
                .collect()
        };
        // 若目标 native_id 已被空闲回收分离但仍由自家未退出共享宿主持有残留 `.db` 句柄，
        // 当 `conversation_summaries.db` 的 `status` 被原生 `ListConversations` 刷空时 `discover` 会因文件占用将其标为 busyId；
        // 纳入 `owned` 以进入后续严格 PID/环境变量级核验与终态步数复核，绝不绕过任何外部占用检查。
        for nid in &native_ids {
            if !owned.contains(nid) {
                let holding_idle = self
                    .acp_pool
                    .live_hosts_holding_any_native(&inst_id_for_owned, std::slice::from_ref(nid))
                    .iter()
                    .any(|h| h.holds_idle_native_handle(nid));
                if holding_idle {
                    owned.insert(nid.clone());
                }
            }
        }
        let mut busy: Vec<String> = serde_json::from_value(initial["busyIds"].clone())?;
        if busy.iter().any(|id| !owned.contains(id)) {
            // 若首次只读发现恰好撞上正在收尾的后台 discover_in，持有 discover 锁后只读复核一次。
            let refreshed = self
                .deletion_plan_with_extras(c, &side_snapshot.side_native_ids, false)
                .await?;
            if permanent::ids(&refreshed)? != native_ids {
                return Err(error(409, "关联子会话范围已变化，本次未删除，请重新核对"));
            }
            busy = serde_json::from_value(refreshed["busyIds"].clone())?;
        }
        // 原生子智能体（parent_conversation_id 归属本删除范围）不在 `saved.conversations` / `loaded_history` 中，
        // 但其 `.db` 句柄可能由当前仍存活的自家共享宿主握持，导致空状态摘要被 `discover` 标进 `busyIds`。
        // 在确认“无 presence 锁且仅由自家存活宿主 PID / host_id 持有”后才纳入 `owned` 放行至后续关宿主或路线 2 严格核验。
        let remaining_busy: Vec<String> = busy
            .iter()
            .filter(|id| !owned.contains(*id))
            .cloned()
            .collect();
        if !remaining_busy.is_empty() {
            let mut our_hosts = self
                .acp_pool
                .live_hosts_holding_any_native(&inst_id_for_owned, &native_ids);
            {
                let runtimes = self.runtimes.lock().await;
                for child in &affected {
                    if let Some(rt) = runtimes.get(&child.id)
                        && rt.client.is_live()
                        && let Some(host) = &rt.host
                        && our_hosts.iter().all(|h| h.id != host.id)
                    {
                        our_hosts.push(host.clone());
                    }
                }
            }
            if !our_hosts.is_empty() {
                if c.config.is_local() {
                    #[cfg(windows)]
                    if let Some(root) = self.resolve_gemini_root(&c.config).await {
                        let our_pids: Vec<u32> =
                            our_hosts.iter().filter_map(|h| h.client.os_pid()).collect();
                        if !our_pids.is_empty() {
                            let check_ids = remaining_busy.clone();
                            let verified = tokio::task::spawn_blocking(move || {
                                let mut ok_ids = Vec::new();
                                for nid in check_ids {
                                    if let Ok(Some(holders)) =
                                        super::local_store::probe_windows_session_db_holders(
                                            &root, &nid,
                                        )
                                        && !holders.is_empty()
                                        && holders.iter().all(|p| our_pids.contains(p))
                                    {
                                        ok_ids.push(nid);
                                    }
                                }
                                ok_ids
                            })
                            .await
                            .unwrap_or_default();
                            for nid in verified {
                                owned.insert(nid);
                            }
                        }
                    }
                } else {
                    let our_host_ids: Vec<String> = our_hosts
                        .iter()
                        .map(|h| h.client.host_id().to_owned())
                        .filter(|id| !id.is_empty())
                        .collect();
                    if !our_host_ids.is_empty() {
                        let mut explicit_exempt: HashMap<String, Vec<String>> = HashMap::new();
                        for nid in &remaining_busy {
                            explicit_exempt.insert(nid.clone(), our_host_ids.clone());
                        }
                        for chunk in remaining_busy.chunks(128) {
                            if let Some(states) = self
                                .wsl_occupancy_detailed(
                                    &c.config,
                                    chunk,
                                    Some(&explicit_exempt),
                                    true,
                                )
                                .await
                            {
                                for nid in chunk {
                                    if matches!(states.get(nid), Some(None)) {
                                        owned.insert(nid.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if busy.iter().any(|id| !owned.contains(id)) {
            return Err(error(
                409,
                "关联范围存在执行中或状态未知的原生会话，本次未删除",
            ));
        }
        // 只关闭本服务持有、并在 saved 写锁内原子确认空闲的连接。关闭失败不进入历史删除；不使用官方 clean 的工作区清理副作用。
        let close_started = Instant::now();
        for child in &affected {
            let runtime = {
                let saved = self.saved.lock().await;
                let conv = saved
                    .conversations
                    .get(&child.id)
                    .filter(|c| !c.deleted)
                    .ok_or_else(|| error(409, "会话状态已变化，本次未删除"))?;
                if conv.native_id != child.native_id || conv.active() || conv.compacting() {
                    return Err(error(409, "会话当前正在执行，本次未删除"));
                }
                if self
                    .requests
                    .lock()
                    .await
                    .get(&child.id)
                    .is_some_and(|map| !map.is_empty())
                {
                    return Err(error(409, "会话存在待处理审批或提问，本次未删除"));
                }
                let inst_id = conv.config.instance_id();
                let current_rt = self.runtimes.lock().await.get(&child.id).cloned();
                if let Some(rt) = current_rt {
                    if rt.native_session_id != child.native_id {
                        return Err(error(409, "原生连接身份已变化，本次未删除"));
                    }
                    if rt.has_pending_elicitation() {
                        return Err(error(409, "会话存在待处理审批或提问，本次未删除"));
                    }
                    if rt.has_in_flight_requests().await {
                        return Err(error(409, "会话存在在途原生请求，本次未删除"));
                    }
                    let mut runtimes = self.runtimes.lock().await;
                    self.remove_runtime_with_closing_lease(
                        &mut runtimes,
                        &child.id,
                        &inst_id,
                        Some(&rt),
                        "deletion_close",
                    )
                } else {
                    None
                }
            };
            if let Some((runtime, closing_lease)) = runtime {
                // 不可取消后台任务持关闭租约完成 session/close + 会话分离（共享宿主下不杀仍在跑同组其他会话的进程）。
                super::spawn_close_runtime_with_lease(
                    self.acp_pool.clone(),
                    runtime,
                    closing_lease,
                    super::CloseRuntimeMode::IdleForMaintenanceOrDeletion {
                        fail_on_session_close_err: true,
                    },
                )
                .await
                .map_err(|e| {
                    error(
                        503,
                        format!("关闭空闲原生连接任务异常中断，本次未删除：{e:#}"),
                    )
                })??;
            }
        }
        // 共享宿主处置：
        // - 若所有握有目标 `native_ids` 句柄的宿主均已空闲 → 立即优雅退出释放全部 `.db` 句柄并走现有同步删盘；
        // - 若仍有同组其他会话在忙于执行（Windows 下 `unlink` 无法删除活进程握着的 `.db`）→
        //   执行严格 PID 级外部占用核验，确认无任何外部进程占用后转入路线 2（标 Draining + 立即逻辑隐藏 + 退出/定时补删）。
        let inst_id = c.config.instance_id();
        let host_disposition = self
            .acp_pool
            .close_hosts_for_native_if_idle(&inst_id, &native_ids, true)
            .await
            .map_err(|e| {
                error(
                    503,
                    format!("无法关闭空闲共享宿主以释放句柄，本次未删除：{e:#}"),
                )
            })?;
        let close_idle_ms = close_started.elapsed().as_millis() as u64;

        if let super::acp_pool::DeletionHostDisposition::HeldByBusyHosts(busy_hosts) =
            host_disposition
        {
            return self
                .defer_deletion_for_busy_shared_hosts(
                    c,
                    payload,
                    authorization,
                    &affected,
                    &side_snapshot.side_native_ids,
                    native_ids,
                    busy_hosts,
                    discover_ms,
                    discover_lock_wait_ms,
                    close_idle_ms,
                    total_started,
                )
                .await;
        }

        let prepare_started = Instant::now();
        let plan = self
            .deletion_plan_with_extras(c, &side_snapshot.side_native_ids, true)
            .await?;
        let prepare_ms = prepare_started.elapsed().as_millis() as u64;
        if permanent::ids(&plan)? != native_ids {
            return Err(error(409, "关联子会话范围已变化，本次未删除，请重新核对"));
        }
        for child in &affected {
            let latest = self.conversation(&child.id).await?;
            if latest.side_parent_id() == Some(c.id.as_str()) {
                self.ensure_side_idle_for_parent_deletion(&latest).await?;
            } else {
                self.deletion_idle(&latest).await?;
            }
        }
        let native_id_count = native_ids.len();
        let record = Record {
            thread_id: c.id.clone(),
            instance_id: c.config.instance_id(),
            thread_ids: affected.iter().map(|c| c.id.clone()).collect(),
            native_ids,
            device_id: authorization.device.id.clone(),
            request_id: authorization.request_id.clone(),
            state: "pending".into(),
            plan,
            environment: serde_json::to_value(&c.config)?,
            payload_hash: elves_core::sha256_hex(&json!(["deleteThread", payload]).to_string()),
            deferred_at_ms: None,
            deferred_blocked_logged: false,
            root_native_ids: Vec::new(),
            deferred_step_counts: std::collections::BTreeMap::new(),
        };
        let run_result = permanent::run(self.as_ref(), record, authorization).await;
        match run_result {
            Ok(done) => {
                let deferred_trash = done.reply["deferredTrash"] == true;
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.permanent_deletion_timing",
                    json!({
                        "threadId": c.id,
                        "instanceId": c.config.instance_id(),
                        "outcome": "completed",
                        "nativeIdCount": native_id_count,
                        "discoverMs": discover_ms,
                        "discoverLockWaitMs": discover_lock_wait_ms,
                        "closeIdleMs": close_idle_ms,
                        "prepareMs": prepare_ms,
                        "executeMs": done.native_ms,
                        "finishMs": done.finish_ms,
                        "totalMs": total_started.elapsed().as_millis() as u64,
                        "deferredTrash": deferred_trash,
                    }),
                );
                Ok(done.result)
            }
            Err(err) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.permanent_deletion_timing",
                    json!({
                        "threadId": c.id,
                        "instanceId": c.config.instance_id(),
                        "outcome": "failed",
                        "error": format!("{err:#}"),
                        "nativeIdCount": native_id_count,
                        "discoverMs": discover_ms,
                        "discoverLockWaitMs": discover_lock_wait_ms,
                        "closeIdleMs": close_idle_ms,
                        "prepareMs": prepare_ms,
                        "totalMs": total_started.elapsed().as_millis() as u64,
                    }),
                );
                Err(err)
            }
        }
    }

    /// 用户要求（2026-12-07 路线 2）：当目标会话 `.db` 句柄被自家正忙于执行同组其他会话的共享 `agy acp` 宿主握住时，
    /// 先经严格 PID 级/环境变量级核验确认无任何外部进程占用、且磁盘摘要已空闲，再将旧宿主标为 `Draining`、
    /// 持久化 `deferred` 删除记录并立即逻辑隐藏（阻止重导入）；待旧宿主退出回调 / 30s 定时 / 重启恢复时自动补完物理删盘。
    #[allow(clippy::too_many_arguments)]
    async fn defer_deletion_for_busy_shared_hosts(
        self: &Arc<Self>,
        c: &Conversation,
        payload: &Value,
        authorization: &HarnessAuthorization,
        affected: &[Conversation],
        side_native_ids: &[String],
        native_ids: Vec<String>,
        busy_hosts: Vec<Arc<super::acp_pool::AcpHost>>,
        discover_ms: u64,
        discover_lock_wait_ms: u64,
        close_idle_ms: u64,
        total_started: Instant,
    ) -> anyhow::Result<Value> {
        authorization.check().await?;
        let inst_id = c.config.instance_id();

        // 1) 严格核验无任何外部进程占用（Windows 查 RmGetList PID 集合，非 Windows 本机查 presence 锁，WSL 按 128 分批查 /proc/<pid>/environ）。
        let local_gemini_root = if c.config.is_local() {
            let Some(gemini_root) = self.resolve_gemini_root(&c.config).await else {
                return Err(error(503, "无法确定本地 Antigravity 数据目录，本次未删除"));
            };
            #[cfg(windows)]
            {
                let allowed_pids: Vec<u32> = busy_hosts
                    .iter()
                    .filter_map(|h| h.client.os_pid())
                    .collect();
                for nid in &native_ids {
                    let root = gemini_root.clone();
                    let target = nid.clone();
                    let holders = tokio::task::spawn_blocking(move || {
                        super::local_store::probe_windows_session_db_holders(&root, &target)
                    })
                    .await
                    .map_err(|e| error(503, format!("核验本地会话句柄任务异常：{e:#}")))?
                    .map_err(|reason| {
                        error(
                            409,
                            format!(
                                "原生会话仍被外部进程占用或无法确认占用归属（{reason}），本次未删除"
                            ),
                        )
                    })?;
                    if let Some(pids) = holders
                        && !pids.iter().all(|pid| allowed_pids.contains(pid))
                    {
                        return Err(error(
                            409,
                            "目标会话正被外部 Antigravity 客户端占用，本次未删除",
                        ));
                    }
                }
            }
            #[cfg(not(windows))]
            {
                for nid in &native_ids {
                    let root = gemini_root.clone();
                    let target = nid.clone();
                    tokio::task::spawn_blocking(move || {
                        super::local_store::probe_local_presence_unoccupied_strict(&root, &target)
                    })
                    .await
                    .map_err(|e| error(503, format!("核验本地会话锁任务异常：{e:#}")))?
                    .map_err(|reason| {
                        error(
                            409,
                            format!(
                                "原生会话仍被外部进程占用或无法确认占用归属（{reason}），本次未删除"
                            ),
                        )
                    })?;
                }
            }
            Some(gemini_root)
        } else {
            let allowed_host_ids: Vec<String> = busy_hosts
                .iter()
                .map(|h| h.client.host_id().to_owned())
                .filter(|id| !id.is_empty())
                .collect();
            let mut explicit_exempt: HashMap<String, Vec<String>> = HashMap::new();
            for nid in &native_ids {
                explicit_exempt.insert(nid.clone(), allowed_host_ids.clone());
            }
            for chunk in native_ids.chunks(128) {
                let states = self
                    .wsl_occupancy_detailed(&c.config, chunk, Some(&explicit_exempt), false)
                    .await
                    .ok_or_else(|| error(503, "无法核验 WSL 原生会话外部占用状态，本次未删除"))?;
                for nid in chunk {
                    // Fail-Closed：仅当返回字典明确包含该 nid 且值为 None 时才判定无外部占用。
                    if !matches!(states.get(nid), Some(None)) {
                        return Err(error(409, "目标 WSL 会话正被外部客户端占用，本次未删除"));
                    }
                }
            }
            None
        };

        // 2) 短暂等待 session/close 刷盘摘要归于 IDLE 并二次核验关联范围未变化；
        //    对已通过步骤 1 确认仅由自家忙共享宿主持有句柄的空状态摘要（status == ""），
        //    本机与 WSL 均执行只读步骤终态白名单校验，防止 agy ListConversations 刷空 status 导致路线 2 误拒 409。
        let wait_deadline = Instant::now() + Duration::from_millis(1500);
        let verified_scope = loop {
            let latest_scope = self
                .deletion_plan_with_extras(c, side_native_ids, false)
                .await?;
            if permanent::ids(&latest_scope)? != native_ids {
                return Err(error(409, "关联子会话范围已变化，本次未删除，请重新核对"));
            }
            let busy_now: Vec<String> = serde_json::from_value(latest_scope["busyIds"].clone())?;
            if busy_now.is_empty() {
                break latest_scope;
            }
            let all_blank_terminal = if let Some(root) = &local_gemini_root {
                let root_clone = root.clone();
                let busy_check = busy_now.clone();
                tokio::task::spawn_blocking(move || {
                    busy_check.iter().all(|nid| {
                        super::local_store::probe_local_session_blank_status_steps_terminal(
                            &root_clone,
                            nid,
                        )
                    })
                })
                .await
                .unwrap_or(false)
            } else {
                self.native_delete_call(
                    &c.config,
                    json!({
                        "backend": "antigravity",
                        "action": "check_blank_terminal",
                        "nativeIds": busy_now,
                    }),
                )
                .await
                .is_ok_and(|reply| reply["ok"] == true && reply["allTerminal"] == true)
            };
            if all_blank_terminal {
                break latest_scope;
            }
            if Instant::now() >= wait_deadline {
                return Err(error(
                    409,
                    "原生会话尚未确认落盘空闲，本次未删除，请稍后重试",
                ));
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        };
        for child in affected {
            let latest = self.conversation(&child.id).await?;
            if latest.side_parent_id() == Some(c.id.as_str()) {
                self.ensure_side_idle_for_parent_deletion(&latest).await?;
            } else {
                self.deletion_idle(&latest).await?;
            }
        }

        // 记录原始顶层根原生会话集合（主会话 + 被替代旧主会话 + 关联侧边，不含 BFS 展开的子代理），
        // 确保后台补删重新 prepare 时与同步删除参数完全一致，绝不把子代理塞入 extraNativeIds 触发重复报错。
        let mut root_native_ids: Vec<String> = Vec::new();
        if !c.native_id.is_empty() {
            root_native_ids.push(c.native_id.clone());
        }
        for old_id in &c.superseded_native_ids {
            if !old_id.is_empty() && !root_native_ids.contains(old_id) {
                root_native_ids.push(old_id.clone());
            }
        }
        for side_id in side_native_ids {
            if !side_id.is_empty() && !root_native_ids.contains(side_id) {
                root_native_ids.push(side_id.clone());
            }
        }
        // 直接采用 Fail-Closed `discover` 计划返回的 `stepCounts` 作为外部续聊防线基线（统一覆盖本机 Windows 与 WSL，
        // 复用 1500ms busy_timeout 权威读库，杜绝另起读库遇 SQLITE_BUSY 静默返回空映射导致 Fail-Open）。
        let deferred_step_counts: std::collections::BTreeMap<String, i64> = verified_scope
            .get("stepCounts")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();

        // 3) 先将握着句柄的共享宿主全部标为 Draining，再落盘 `deferred` 删除意图并立即逻辑隐藏。
        for host in &busy_hosts {
            self.acp_pool.drain_host(host, "deferred_deletion");
        }
        let native_id_count = native_ids.len();
        let record = Record {
            thread_id: c.id.clone(),
            instance_id: inst_id.clone(),
            thread_ids: affected.iter().map(|c| c.id.clone()).collect(),
            native_ids,
            device_id: authorization.device.id.clone(),
            request_id: authorization.request_id.clone(),
            state: "deferred".into(),
            plan: Value::Null,
            environment: serde_json::to_value(&c.config)?,
            payload_hash: elves_core::sha256_hex(&json!(["deleteThread", payload]).to_string()),
            deferred_at_ms: Some(now_ms()),
            deferred_blocked_logged: false,
            root_native_ids,
            deferred_step_counts,
        };
        self.deletions
            .save_async(record.clone())
            .await
            .map_err(|e| error(503, format!("无法保存延迟删除记录，本次未删除：{e:#}")))?;

        let finish_started = Instant::now();
        let partial = !<Self as permanent::Backend>::clean_local(self, &record).await;
        let finish_ms = finish_started.elapsed().as_millis() as u64;
        // 若在准备期间旧宿主恰好已空闲退场，立刻发一次通知触发补删。
        self.deferred_deletion_notify.notify_one();

        let _ = crate::diagnostic_log::append_diagnostic_log(
            "antigravity.permanent_deletion_timing",
            json!({
                "threadId": c.id,
                "instanceId": inst_id,
                "outcome": "deferred",
                "nativeIdCount": native_id_count,
                "discoverMs": discover_ms,
                "discoverLockWaitMs": discover_lock_wait_ms,
                "closeIdleMs": close_idle_ms,
                "finishMs": finish_ms,
                "totalMs": total_started.elapsed().as_millis() as u64,
            }),
        );
        Ok(permanent::deferred_result(&c.id, partial))
    }

    /// 超过 24 小时仍无法完成延迟物理删盘时仅记一次诊断日志，覆盖 prepare/范围越权/delete 全部阻塞路径。
    async fn maybe_log_deferred_blocked(
        &self,
        latest: &mut Record,
        reason: &str,
        force_immediate: bool,
    ) {
        const BLOCKED_LOG_AFTER_MS: u64 = 24 * 60 * 60 * 1000;
        let age_ms = latest
            .deferred_at_ms
            .map(|ts| now_ms().saturating_sub(ts))
            .unwrap_or(0);
        if (force_immediate || age_ms >= BLOCKED_LOG_AFTER_MS) && !latest.deferred_blocked_logged {
            latest.deferred_blocked_logged = true;
            let _ = self.deletions.save_async(latest.clone()).await;
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.antigravity_deferred_deletion_blocked",
                json!({
                    "threadId": latest.thread_id,
                    "instanceId": latest.instance_id,
                    "nativeIdCount": latest.native_ids.len(),
                    "ageMs": age_ms,
                    "reason": reason,
                }),
            );
        }
    }

    /// 路线 2 统一延迟清盘入口（由宿主退出事件、30 秒定时巡检与启动恢复共同调用）：
    /// 顺序推进 `state == "deferred"` 的永久删除记录与因共享宿主忙而推迟清盘的临时侧边，
    /// 返回 `(已完成延迟删除数, 已完成临时侧边清盘数)`。
    pub(crate) async fn sweep_deferred_native_cleanups(&self) -> (usize, usize) {
        let deleted = self.sweep_deferred_deletions().await;
        let sides = self.sweep_pending_ephemeral_sides().await;
        (deleted, sides)
    }

    /// 路线 2 后台延迟删盘补扫（由宿主退出事件、30 秒定时扫描与启动恢复共同驱动）：
    /// 逐条检查 `state == "deferred"` 的待删记录，当握着其 `.db` 句柄的自家共享宿主已全部退出后，
    /// 校验范围未扩张、未被外部续聊推进，先落盘 `plan` 防半途崩溃失联，再执行原生 `delete` 并按 `clean_local` 结果流转。
    pub(super) async fn sweep_deferred_deletions(&self) -> usize {
        // 参与停机排空栅栏（锁序 lifecycle_gate -> deletions.serial -> discover:<inst_id>），
        // 确保 Antigravity::release() 返回后不再并发写 harness.db 或磁盘文件。
        let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
            return 0;
        };
        let pending = self.deletions.deferred_records();
        if pending.is_empty() {
            self.retry_stale_deferred_staged_batches().await;
            return 0;
        }
        let mut completed = 0usize;
        for record in pending {
            if !self.is_accepting() {
                break;
            }
            // 快速跳过仍有自家未退出共享宿主握着句柄的记录，同时确保这些宿主已标 Draining（若已空则立刻回收）。
            let holding = self
                .acp_pool
                .live_hosts_holding_any_native(&record.instance_id, &record.native_ids);
            if !holding.is_empty() {
                for host in holding {
                    self.acp_pool.drain_host(&host, "deferred_deletion_sweep");
                }
                continue;
            }

            let Ok(_serial) = self.deletions.serial.try_lock() else {
                break;
            };
            let Some(mut latest) = self.deletions.get(&record.thread_id) else {
                continue;
            };
            if latest.state != "deferred" {
                continue;
            }
            let Ok(config) = permanent::parse_deletion_config::<EnvConfig>(
                &latest,
                crate::instances::validate_instance_env_config,
                EnvConfig::instance_id,
            ) else {
                continue;
            };
            // OPT-046（1-c4）：30s 延迟删盘巡检遇已停止 WSL 保持 deferred 待下次运行再清，绝不唤醒停机 WSL。
            if !config.is_local() && !self.is_wsl_running(&config.distribution).await {
                continue;
            }
            let discovery_gate = self.lock(&format!("discover:{}", latest.instance_id)).await;
            let _discovery_guard = discovery_gate.lock().await;

            // 二次确认持有 discover 锁后仍无自家未退出宿主握句柄。
            if !self
                .acp_pool
                .live_hosts_holding_any_native(&latest.instance_id, &latest.native_ids)
                .is_empty()
            {
                continue;
            }

            // 若上次已持久化 `latest.plan` 并派发过 `delete`（可能遭遇崩溃、超时或部分变更）：
            // 严格遵守核心删除约束——未知结果只允许只读 `verify` 原计划，绝不重算 `prepare`、覆盖原计划或二次派发 `delete`。
            let mut already_physically_deleted = false;
            if !latest.plan.is_null() {
                match <Self as permanent::Backend>::native_verify(self, &latest).await {
                    Ok(verify_reply)
                        if verify_reply["ok"] == true && verify_reply["deleted"] == true =>
                    {
                        already_physically_deleted = true;
                    }
                    Ok(verify_reply) => {
                        let remaining = verify_reply["remainingPath"]
                            .as_str()
                            .or_else(|| verify_reply["message"].as_str())
                            .unwrap_or("原补删计划尚未确认完全清空");
                        self.maybe_log_deferred_blocked(
                            &mut latest,
                            &format!("延迟补删上次派发结果待核对，已停止重发删盘：{remaining}"),
                            true,
                        )
                        .await;
                        continue;
                    }
                    Err(err) => {
                        self.maybe_log_deferred_blocked(
                            &mut latest,
                            &format!("延迟补删核对原计划失败，已停止重发删盘：{err:#}"),
                            true,
                        )
                        .await;
                        continue;
                    }
                }
            }

            if !already_physically_deleted {
                // 使用原始顶层根集合重算计划（老记录缺失 root_native_ids 时仅传首根，绝不把 BFS 子代理塞进 extraNativeIds）。
                let (primary_id, extra_ids): (&str, &[String]) =
                    if let Some((first, rest)) = latest.root_native_ids.split_first() {
                        (first.as_str(), rest)
                    } else if let Some(first) = latest.native_ids.first() {
                        (first.as_str(), &[])
                    } else {
                        continue;
                    };
                let mut prep_req = json!({
                    "backend": "antigravity",
                    "action": "prepare",
                    "nativeId": primary_id,
                });
                if !extra_ids.is_empty() {
                    prep_req["extraNativeIds"] = json!(extra_ids);
                }
                let plan = match self
                    .native_delete_call(&config, prep_req)
                    .await
                    .and_then(permanent::checked)
                {
                    Ok(plan) => plan,
                    Err(err) => {
                        self.maybe_log_deferred_blocked(&mut latest, &format!("{err:#}"), false)
                            .await;
                        continue;
                    }
                };
                // 安全红线 1：重算出的目标集合必须是原用户确认 `latest.native_ids` 的子集，严禁越权删除外部新派生的子会话。
                let plan_ids = match permanent::ids(&plan) {
                    Ok(ids) => ids,
                    Err(err) => {
                        self.maybe_log_deferred_blocked(&mut latest, &format!("{err:#}"), false)
                            .await;
                        continue;
                    }
                };
                if plan_ids.iter().any(|id| !latest.native_ids.contains(id)) {
                    self.maybe_log_deferred_blocked(
                        &mut latest,
                        "延迟补删检测到原确认范围外的新增子会话，已中止静默删盘",
                        true,
                    )
                    .await;
                    continue;
                }
                // 安全红线 2：直接从 Fail-Closed `prepare` 计划的 `stepCounts` 核验步数基线（同时覆盖本机 Windows 与 WSL），
                // 若发现任意目标会话步数增长或仍含对话库却缺失 `stepCounts` 字段，按 Fail-Closed 中止静默抹盘。
                if !latest.deferred_step_counts.is_empty() {
                    let current_steps: std::collections::BTreeMap<String, i64> = plan
                        .get("stepCounts")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    let plan_files = plan.get("files").and_then(Value::as_object);
                    let has_conv_file = |nid: &str| {
                        let db_tail = format!("/conversations/{nid}.db");
                        let pb_tail = format!("/conversations/{nid}.pb");
                        plan_files.is_some_and(|map| {
                            map.keys()
                                .any(|rel| rel.ends_with(&db_tail) || rel.ends_with(&pb_tail))
                        })
                    };
                    let externally_advanced_or_unverified =
                        latest.deferred_step_counts.iter().any(|(nid, &baseline)| {
                            if !plan_ids.contains(nid) {
                                return false;
                            }
                            match current_steps.get(nid) {
                                Some(&now_steps) => now_steps > baseline,
                                None => has_conv_file(nid),
                            }
                        });
                    if externally_advanced_or_unverified {
                        self.maybe_log_deferred_blocked(
                            &mut latest,
                            "延迟补删检测到会话步数较删除确认时增长或无法核验（可能经外部客户端续聊），已中止静默删盘",
                            true,
                        )
                        .await;
                        continue;
                    }
                }
                // 派发原生 `delete` 前先持久化 `plan`，确保半途崩溃后下次重启可通过只读 `verify` 核对结果；
                // 使用临时副本 staged 落盘，失败时绝不污染 `latest.plan`（避免紧随其后的 `maybe_log_deferred_blocked`
                // 把从未派发 `delete` 的非空 plan 永久写库导致该记录永不补删）。
                let mut staged = latest.clone();
                staged.plan = plan.clone();
                if let Err(err) = self.deletions.save_async(staged).await {
                    self.maybe_log_deferred_blocked(
                        &mut latest,
                        &format!("落盘补删计划失败：{err:#}"),
                        false,
                    )
                    .await;
                    continue;
                }
                latest.plan = plan.clone();
                let del_reply = match self
                    .native_delete_call(
                        &config,
                        json!({
                            "backend": "antigravity",
                            "action": "delete",
                            "plan": plan,
                            "deferTrashCleanup": config.is_local(),
                        }),
                    )
                    .await
                {
                    Ok(reply) => reply,
                    Err(err) => {
                        // 派发结果未知（如超时/断管）：保留 `latest.plan` 禁止下次补扫重发 delete，并立即记阻断日志。
                        self.maybe_log_deferred_blocked(
                            &mut latest,
                            &format!("执行延迟删盘结果未知：{err:#}"),
                            true,
                        )
                        .await;
                        continue;
                    }
                };
                if del_reply["ok"] != true || del_reply["deleted"] != true {
                    let msg = del_reply["message"]
                        .as_str()
                        .unwrap_or("原生延迟删盘未返回确认");
                    if del_reply["changed"] == false {
                        // 原生明确确认零盘面改动（如瞬时锁冲突）：清空 plan 允许下轮重新 prepare。
                        latest.plan = Value::Null;
                        let _ = self.deletions.save_async(latest.clone()).await;
                        self.maybe_log_deferred_blocked(&mut latest, msg, false)
                            .await;
                    } else {
                        // 已发生部分改动或结果未知：保留 `latest.plan` 供只读 `verify`，严禁二次派发 delete。
                        self.maybe_log_deferred_blocked(&mut latest, msg, true)
                            .await;
                    }
                    continue;
                }
            }

            let deferred_ms = latest
                .deferred_at_ms
                .map(|ts| now_ms().saturating_sub(ts))
                .unwrap_or(0);
            let local_cleaned = <Self as permanent::Backend>::clean_local(self, &latest).await;
            // 路线 2 原生删盘已确认完成：取出进入 deferred 前记录的待擦除暂存批次，核对跨会话引用后物理擦除并驱逐缓存；
            // 若暂存擦除遇暂态故障，保持 `state = "deleted"` 并在后续补扫重试清理，绝不提前标记 `cleaned` 钉死侧表。
            let staged_cleaned = if local_cleaned {
                self.finalize_deferred_staged_purge(&latest).await
            } else {
                false
            };
            latest.state = if local_cleaned && staged_cleaned {
                "cleaned".into()
            } else {
                // 本地缓存/turns 或暂存擦除失败时降级为 deleted 而非 cleaned，保留原回执与延迟补扫继续补清。
                "deleted".into()
            };
            latest.plan = Value::Null;
            if self.deletions.save_async(latest.clone()).await.is_ok() {
                completed += 1;
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.deferred_deletion_completed",
                    json!({
                        "threadId": latest.thread_id,
                        "instanceId": latest.instance_id,
                        "nativeIdCount": latest.native_ids.len(),
                        "deferredMs": deferred_ms,
                        "localCleaned": local_cleaned,
                        "stagedCleaned": staged_cleaned,
                    }),
                );
            }
        }
        self.retry_stale_deferred_staged_batches().await;
        completed
    }

    pub(super) async fn reconcile_deletion(&self, record: Record) -> anyhow::Result<Value> {
        permanent::reconcile(self, record).await
    }

    pub(crate) async fn recover_delete_receipt(
        &self,
        receipt: &crate::Receipt,
        value: Value,
    ) -> Value {
        permanent::recover_receipt(self, receipt, value).await
    }
}

impl permanent::Backend for Antigravity {
    fn store(&self) -> &permanent::Store {
        &self.deletions
    }

    async fn native_delete(&self, record: &Record) -> anyhow::Result<Value> {
        let config: EnvConfig = permanent::parse_deletion_config(
            record,
            crate::instances::validate_instance_env_config,
            EnvConfig::instance_id,
        )?;
        self.native_delete_call(
            &config,
            json!({
                "backend": "antigravity",
                "action": "delete",
                "plan": record.plan,
                "deferTrashCleanup": config.is_local(),
            }),
        )
        .await
    }

    async fn native_verify(&self, record: &Record) -> anyhow::Result<Value> {
        let config: EnvConfig = permanent::parse_deletion_config(
            record,
            crate::instances::validate_instance_env_config,
            EnvConfig::instance_id,
        )?;
        self.native_delete_call(
            &config,
            json!({"backend":"antigravity","action":"verify","plan":record.plan}),
        )
        .await
    }

    async fn clean_local(&self, record: &Record) -> bool {
        let mut saved = self.saved.lock().await;
        let ids: Vec<String> = saved
            .conversations
            .values()
            .filter(|c| {
                c.config.instance_id() == record.instance_id
                    && (c.id == record.thread_id
                        || record.thread_ids.contains(&c.id)
                        || c.side_parent_id() == Some(record.thread_id.as_str())
                        || record.native_ids.contains(&c.native_id)
                        || c.superseded_native_ids
                            .iter()
                            .any(|old_id| record.native_ids.contains(old_id)))
            })
            .map(|c| c.id.clone())
            .collect();
        // 在清空本地正文与队列之前提取内存与磁盘待擦除暂存批次（冷会话只读 SQLite / 旧侧文件，绝不唤醒 TurnSlot）。
        let mut memory_candidates = HashSet::new();
        for id in &ids {
            if let Some(conv) = saved.conversations.get(id) {
                collect_agy_conversation_memory_batches(
                    &self.directory,
                    conv,
                    &mut memory_candidates,
                );
            }
        }
        let Ok(candidates) = self
            .collect_candidates_for_ids(&ids, memory_candidates)
            .await
        else {
            return false;
        };
        // OPT-058 MUST-4：路线 1 与路线 2 均必须在修改 `saved` / 清空 `session-store.db` 前先将非空候选批次
        // 原子持久化至 `deferred-staged-batches.json`；写侧表失败立即返回 false 中止，绝不先清空正文。
        if !candidates.is_empty() {
            let state_dir = self.directory.clone();
            let thread_id = record.thread_id.clone();
            let affected_ids = ids.clone();
            let to_record = candidates.clone();
            if tokio::task::spawn_blocking(move || {
                record_deferred_staged_batches_with_affected(
                    &state_dir,
                    &thread_id,
                    &affected_ids,
                    &to_record,
                )
            })
            .await
            .map_or(true, |res| res.is_err())
            {
                return false;
            }
        }
        let mut closed_sides_by_parent: std::collections::BTreeMap<String, Vec<String>> =
            std::collections::BTreeMap::new();
        let mut newly_deleted_ids: Vec<String> = Vec::new();
        let mut mutated_saved = false;
        for id in &ids {
            let c = saved.conversations.get_mut(id).unwrap();
            // OPT-061（第 3 轮 MUST-4）：在清空活跃轮次与内存轮次前同步清理该会话关联的 `turn_baseline_cursors`
            // 与引导信号（零水合冷会话），避免会话永久删除后残留内存游标。
            self.clear_steering_state_for_conversation(c);
            let was_deleted = c.deleted;
            // OPT-058 MUST-5：复用单一真源 `conversation_needs_local_cleanup`（严禁调用 `c.turns.is_empty()`）。
            let needs_mutation = Self::conversation_needs_local_cleanup(c);
            if !needs_mutation {
                continue;
            }
            mutated_saved = true;
            if !was_deleted {
                newly_deleted_ids.push(id.clone());
            }
            if let Some(side) = c.side.as_mut() {
                if !side.closed || !was_deleted {
                    side.closed = true;
                    let parent_key = if side.parent_id.is_empty() {
                        record.thread_id.clone()
                    } else {
                        side.parent_id.clone()
                    };
                    closed_sides_by_parent
                        .entry(parent_key)
                        .or_default()
                        .push(id.clone());
                }
            }
            c.deleted = true;
            c.turns.clear();
            c.superseded_native_ids.clear();
            c.rewound_transcript_len = None;
            c.remote_queue = queue::AntigravityQueue::default();
            c.pending_steering_records.clear();
            c.goal = Value::Null;
            c.active_turn_id = None;
            c.compaction = Value::Null;
        }
        let mut partial = false;
        // 幂等优化：路线 2 延迟补删完成时二次调用 clean_local，若内存与存档均已清理完毕，跳过冗余整库写盘与重复广播。
        if mutated_saved && self.persist_locked(&mut saved, None).await.is_err() {
            partial = true;
        }
        drop(saved);
        // OPT-058 第 2 轮 MUST-2：当 `harness.db` 已落盘 `deleted = true`（`mutated_saved == false`）但上次
        // `commit_post_meta_deletes_sync` 失败或崩溃导致 `session-store.db` 仍残留历史行时，显式幂等补删。
        if !partial && !mutated_saved {
            if self.is_storage_failed() {
                partial = true;
            } else {
                let mut non_subagent_set: HashSet<String> = ids
                    .iter()
                    .chain(record.thread_ids.iter())
                    .chain(std::iter::once(&record.thread_id))
                    .filter(|id| !Self::is_subagent_id(id))
                    .cloned()
                    .collect();
                let non_subagent_ids: Vec<String> = non_subagent_set.drain().collect();
                if !non_subagent_ids.is_empty() {
                    let state_dir = self.directory.clone();
                    let check_ids = non_subagent_ids.clone();
                    let needs_sqlite_delete = tokio::task::spawn_blocking(move || {
                        session_store_has_any_rows_for_ids(&state_dir, &check_ids)
                    })
                    .await
                    .map_or(true, |res| !matches!(res, Ok(false)));
                    if needs_sqlite_delete
                        && self
                            .session_store
                            .commit_post_meta_deletes_sync(non_subagent_ids)
                            .await
                            .is_err()
                    {
                        partial = true;
                    }
                }
            }
        }
        let legacy_dir = self.directory.join(TURNS_DIR);
        for id in &ids {
            // ARCH-R21（D7-A）：仅在 `harness.db` 元数据确认落盘删除成功后才移除旧侧文件，
            // 防止元数据写入失败时提前销毁冷会话仅存的历史正文。
            if !partial
                && remove_non_link_file_in_dir(&legacy_dir, &legacy_dir.join(format!("{id}.json")))
                    .is_err()
            {
                partial = true;
            }
            let removed_rt = {
                let mut runtimes = self.runtimes.lock().await;
                self.remove_runtime_with_closing_lease(
                    &mut runtimes,
                    id,
                    &record.instance_id,
                    None,
                    "delete_clean_local",
                )
            };
            if let Some((rt, closing_lease)) = removed_rt {
                let _ = super::spawn_close_runtime_with_lease(
                    self.acp_pool.clone(),
                    rt,
                    closing_lease,
                    super::CloseRuntimeMode::Immediate,
                )
                .await;
            }
            self.requests.lock().await.remove(id);
            self.syncing_discovered.lock().await.remove(id);
            self.subagent_discovery_cache.lock().await.remove(id);
            self.remove_live_task_tracker(id);
            if let Ok(mut tracker) = self.side_presence.lock() {
                tracker.remove_thread(id);
            }
        }
        // 与 Codex deletion.rs 一致：先发布 remote/relatedThreadsChanged 与父侧栏刷新，再发布 thread/deleted，
        // 确保手机端查看侧边整页时优先按侧边退回父会话并展示提示，不被 thread/deleted 抢占进欢迎页。
        for (parent_id, closed_side_ids) in closed_sides_by_parent {
            self.publish(json!({
                "method": "remote/relatedThreadsChanged",
                "params": {
                    "threadId": parent_id,
                    "closedThreadIds": closed_side_ids,
                }
            }));
            if parent_id != record.thread_id {
                // 单独永久删除持久侧边时刷新所属父会话侧栏角标与优先排序状态。
                self.publish(json!({
                    "method": "remote/sidebarChanged",
                    "params": {
                        "threadId": parent_id,
                        "reason": "sideDeleted",
                    }
                }));
            }
        }
        for id in &newly_deleted_ids {
            self.publish(json!({"method":"thread/deleted","params":{"threadId":id}}));
        }
        // 路线 1 立即删除或 reconcile 确认删盘完成（state != "deferred"）时，立即物理擦除无共享引用的暂存批次并驱逐缓存；
        // 仅当擦除与侧表移除均成功时才返回 true，否则保持 state = "deleted" 留待 reconcile 重试。
        if !partial
            && record.state != "deferred"
            && !self
                .purge_and_clear_deferred_staged(&record.thread_id, &ids, candidates, true)
                .await
        {
            partial = true;
        }
        !partial
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::{Connection, params};
    use serde_json::json;
    use std::path::PathBuf;

    use super::*;
    use crate::antigravity::acp::AcpClient;
    use crate::antigravity::acp_pool::{AcpHost, HostKey, HostState, ReadyHostBundle};
    use crate::antigravity::tests::audit_fixture;
    use crate::tests::{init_agy_data_dirs, open_agy_deletion_summaries_db};

    const QUIET_FIXTURE: &str =
        r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#;

    struct DeferredDeletionFixture {
        _dir: tempfile::TempDir,
        _gemini_dir: tempfile::TempDir,
        service: Arc<Antigravity>,
        auth: HarnessAuthorization,
        gemini_root: PathBuf,
        nids: Vec<String>,
    }

    impl DeferredDeletionFixture {
        async fn new(native_count: usize) -> Self {
            let (_dir, service, auth, initial_rt) =
                audit_fixture(QUIET_FIXTURE, false, false).await;
            initial_rt.client.close().await;
            service.runtimes.lock().await.clear();

            let gemini_dir = tempfile::tempdir().unwrap();
            let gemini_root = gemini_dir.path().join(".gemini");
            let nids: Vec<String> = (0..native_count)
                .map(|_| uuid::Uuid::new_v4().to_string())
                .collect();
            let nid_refs: Vec<&str> = nids.iter().map(String::as_str).collect();
            seed_local_agy_store(&gemini_root, &nid_refs);
            *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

            Self {
                _dir,
                _gemini_dir: gemini_dir,
                service,
                auth,
                gemini_root,
                nids,
            }
        }

        fn cli_dir(&self) -> PathBuf {
            self.gemini_root.join("antigravity-cli")
        }

        fn db_path(&self, nid: &str) -> PathBuf {
            self.cli_dir()
                .join("conversations")
                .join(format!("{nid}.db"))
        }

        fn brain_dir(&self, nid: &str) -> PathBuf {
            self.cli_dir().join("brain").join(nid)
        }

        fn summary_db(&self) -> Connection {
            Connection::open(self.cli_dir().join("conversation_summaries.db")).unwrap()
        }

        async fn spawn_shared_host(
            &self,
            db_nid: &str,
            cwd: &str,
            sessions: &[(&str, bool)],
        ) -> Arc<AcpHost> {
            let db_path = self.db_path(db_nid);
            spawn_db_holding_shared_host(&db_path, &self.service, cwd, sessions).await
        }

        async fn delete_permanent(&self, tid: &str) -> anyhow::Result<Value> {
            let conv = self.service.conversation(tid).await.unwrap();
            self.service
                .delete_permanently(
                    &conv,
                    &json!({"threadId": tid, "permanent": true}),
                    &self.auth,
                )
                .await
        }

        async fn detach_and_wait_exit(&self, host: &Arc<AcpHost>, busy_nid: &str) {
            self.service.acp_pool.detach_session(host, busy_nid);
            wait_host_exited(host, "Draining 宿主归零后应自动退出").await;
        }

        async fn start_deferred_and_wait_exit(
            cwd: &str,
        ) -> (Self, String, String, PathBuf, Conversation) {
            let fx = Self::new(2).await;
            let nid_del = fx.nids[0].clone();
            let nid_busy = fx.nids[1].clone();
            let db_del = fx.db_path(&nid_del);
            let host = fx
                .spawn_shared_host(&nid_del, cwd, &[(&nid_del, false), (&nid_busy, true)])
                .await;
            let tid_del = format!("antigravity-{nid_del}");
            let conv_del = fx.service.conversation(&tid_del).await.unwrap();
            let res = fx.delete_permanent(&tid_del).await.unwrap();
            assert_eq!(res["deferredNativeCleanup"], true);
            fx.detach_and_wait_exit(&host, &nid_busy).await;
            (fx, nid_del, tid_del, db_del, conv_del)
        }
    }

    fn seed_local_agy_store(gemini_root: &std::path::Path, native_ids: &[&str]) {
        let data = gemini_root.join("antigravity-cli");
        init_agy_data_dirs(&data, true);
        let db = open_agy_deletion_summaries_db(&data);
        for id in native_ids {
            db.execute(
                "INSERT INTO conversation_summaries VALUES (?,'',0,'CASCADE_RUN_STATUS_IDLE',2,'antigravity-cli')",
                params![id],
            )
            .unwrap();
            std::fs::write(
                data.join("conversations").join(format!("{id}.db")),
                format!("db-{id}"),
            )
            .unwrap();
            let brain = data.join("brain").join(id);
            std::fs::create_dir_all(&brain).unwrap();
            std::fs::write(brain.join("note.txt"), format!("note-{id}")).unwrap();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_side_conv(
        base: &Conversation,
        tid_side: &str,
        nid_side: &str,
        parent_tid: &str,
        parent_nid: &str,
        ephemeral: bool,
        closed_and_expired: bool,
        native_cleaned: bool,
        forked_at_ms: u64,
    ) -> Conversation {
        let mut side_conv = base.clone();
        side_conv.id = tid_side.to_owned();
        side_conv.native_id = nid_side.to_owned();
        side_conv.active_turn_id = None;
        side_conv.turns.clear();
        side_conv.side = Some(crate::antigravity::sides::SideConversationState {
            parent_id: parent_tid.to_owned(),
            parent_native_id: Some(parent_nid.to_owned()),
            ephemeral,
            anchor_user_turns: Some(1),
            boundary_injected: true,
            fork_parent_latest_turn_ms: None,
            forked_at_ms,
            closed: closed_and_expired,
            expired: closed_and_expired,
            idle_released: false,
            idle_release_unknown: false,
            native_cleaned,
            initial_title_applied: true,
            default_title_fallback: None,
        });
        side_conv
    }

    async fn spawn_db_holding_shared_host(
        db_path: &std::path::Path,
        service: &Arc<Antigravity>,
        cwd: &str,
        sessions: &[(&str, bool)],
    ) -> Arc<AcpHost> {
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                "const fs=require('fs'), rl=require('readline'); \
                 const fd=fs.openSync(process.argv[1],'r+'); \
                 console.log(JSON.stringify({ready:true})); \
                 rl.createInterface({input:process.stdin}).on('line',l=>{ \
                   try{const q=JSON.parse(l); if(q.id!=null) console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{}}));}catch{} \
                 }); \
                 process.stdin.on('end', () => { try{fs.closeSync(fd);}catch{} process.exit(0); });",
                db_path.to_str().unwrap(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let client = AcpClient::spawn_command_multiplexed(command).await.unwrap();
        #[cfg(windows)]
        {
            let gemini_root = db_path
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .to_path_buf();
            let nid = db_path.file_stem().unwrap().to_str().unwrap();
            let deadline = Instant::now() + Duration::from_secs(3);
            while !crate::antigravity::local_store::is_local_session_occupied(&gemini_root, nid) {
                assert!(Instant::now() < deadline, "测试共享宿主应成功打开 .db 句柄");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        let mut base = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
        base.config.distribution.clear();
        base.config.user.clear();
        let host_key = HostKey::new(&base.config, cwd, false, None, None);
        let mut bundle = Some(ReadyHostBundle {
            key: host_key.clone(),
            client,
            init: json!(null),
            auth: json!(null),
            gemini_root: None,
            account: None,
        });
        let mut host_out = None;
        for &(sid, active) in sessions {
            let tid = format!("antigravity-{sid}");
            let (res, _) = service
                .acp_pool
                .acquire_or_spawn(host_key.clone(), None, bundle.take(), || async {
                    unreachable!("共享宿主已就绪")
                })
                .await
                .unwrap();
            let attached = res.host().client.attach_session(sid);
            let host = res.commit_with_token(sid, &tid, attached.attach_token);
            host_out = Some(host.clone());
            let rt = Arc::new(ActiveRuntime {
                client: host.client.clone(),
                host: Some(host.clone()),
                attach_token: attached.attach_token,
                order: attached.order,
                last_activity_ms: attached.last_activity_ms,
                native_session_id: sid.into(),
                receipt_source: None,
                initialize_result: json!(null),
                supports_image: false,
                supports_audio: false,
                supports_embedded_context: false,
                supports_steering: false,
                dangerously_skip_permissions: false,
                active_acp_mode: std::sync::RwLock::new("default".into()),
            });
            let mut conv = base.clone();
            conv.id = tid.clone();
            conv.native_id = sid.into();
            conv.cwd = cwd.into();
            if active {
                conv.active_turn_id = Some(format!("turn-{sid}"));
                conv.turns =
                    vec![json!({"id": format!("turn-{sid}"), "status": "inProgress", "items": []})]
                        .into();
            } else {
                conv.active_turn_id = None;
                conv.turns.clear();
            }
            service
                .saved
                .lock()
                .await
                .conversations
                .insert(tid.clone(), conv);
            service.runtimes.lock().await.insert(tid, rt);
        }
        host_out.unwrap()
    }

    async fn wait_host_exited(host: &Arc<AcpHost>, message: &str) {
        let mut exited = host.client.exited_watch();
        tokio::time::timeout(Duration::from_secs(4), async {
            while !*exited.borrow_and_update() {
                if exited.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .expect(message);
    }

    #[tokio::test]
    async fn deferred_deletion_hides_immediately_drains_busy_host_and_sweeps_disk_after_host_exits()
    {
        let fx = DeferredDeletionFixture::new(2).await;
        let (nid_del, nid_busy) = (&fx.nids[0], &fx.nids[1]);
        let db_del = fx.db_path(nid_del);
        let brain_del = fx.brain_dir(nid_del);

        let host = fx
            .spawn_shared_host(
                nid_del,
                "e:\\deferred-del-proj",
                &[(nid_del, false), (nid_busy, true)],
            )
            .await;

        let tid_del = format!("antigravity-{nid_del}");
        let inst_id = fx
            .service
            .conversation(&tid_del)
            .await
            .unwrap()
            .config
            .instance_id();

        // 1) 同宿主有忙会话 nid_busy：删除 nid_del 走路线 2，立即逻辑隐藏、落盘 deferred、标宿主 Draining 且绝不打断忙会话。
        let res = fx.delete_permanent(&tid_del).await.unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["deleted"], true);
        assert_eq!(res["deferredNativeCleanup"], true);
        assert!(
            fx.service.saved.read_snapshot().conversations[&tid_del].deleted,
            "路线 2 删除必须立即逻辑隐藏本地会话"
        );
        let rec = fx.service.deletions.get(&tid_del).unwrap();
        assert_eq!(rec.state, "deferred");
        assert!(
            fx.service.deletions.deleted(&inst_id, nid_del),
            "deferred 记录必须立即阻止发现重导入"
        );
        assert_eq!(
            host.state(),
            HostState::Draining,
            "握着已删会话句柄的忙共享宿主必须被标为 Draining"
        );
        assert!(
            host.client.is_live(),
            "不得误杀同宿主仍在执行 nid_busy 的共享进程"
        );
        assert!(db_del.exists(), "宿主未退出前磁盘 .db 仍保持存在");
        assert_eq!(
            fx.service.sweep_deferred_deletions().await,
            0,
            "宿主尚未退出时补扫不得提前尝试删盘"
        );

        // 2) 同宿主忙会话结束后分离，Draining 宿主自动优雅退出释放句柄，随后补扫彻底物理清盘并流转为 cleaned。
        fx.detach_and_wait_exit(&host, nid_busy).await;
        let swept = fx.service.sweep_deferred_deletions().await;
        assert_eq!(swept, 1, "旧宿主退出后补扫应完成 1 条延迟物理删盘");
        assert!(!db_del.exists(), "延迟补删完成后 .db 必须已从磁盘物理删除");
        assert!(
            !brain_del.exists(),
            "延迟补删完成后 brain 目录必须已物理删除"
        );
        assert_eq!(
            fx.service.deletions.get(&tid_del).unwrap().state,
            "cleaned",
            "补删完成后记录状态应流转为 cleaned"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn deferred_deletion_rejects_when_external_process_also_holds_session_db() {
        let fx = DeferredDeletionFixture::new(2).await;
        let (nid_ext, nid_busy) = (&fx.nids[0], &fx.nids[1]);
        let db_ext = fx.db_path(nid_ext);

        // 1) 自家忙共享宿主握着句柄
        let host = fx
            .spawn_shared_host(
                nid_ext,
                "e:\\deferred-ext-proj",
                &[(nid_ext, false), (nid_busy, true)],
            )
            .await;

        // 2) 同时由一个完全外部的进程打开同一 .db（模拟外部 Antigravity App / 终端 CLI 同时占用）
        let mut ext_cmd = crate::process::hidden_tokio_command("node");
        ext_cmd
            .args([
                "-e",
                "const fs=require('fs'); const fd=fs.openSync(process.argv[1],'r+'); console.log('READY'); process.stdin.resume();",
                db_ext.to_str().unwrap(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        let mut ext_child = ext_cmd.spawn().unwrap();
        let ext_pid = ext_child.id().unwrap();
        // 等待外部进程确实拿到句柄（RmGetList 能看到 ext_pid）
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let holders = crate::antigravity::local_store::probe_windows_session_db_holders(
                &fx.gemini_root,
                nid_ext,
            )
            .ok()
            .flatten()
            .unwrap_or_default();
            if holders.contains(&ext_pid) {
                break;
            }
            assert!(Instant::now() < deadline, "外部测试进程应打开 .db 句柄");
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        let tid_ext = format!("antigravity-{nid_ext}");
        let err = fx
            .delete_permanent(&tid_ext)
            .await
            .expect_err("存在外部进程同时占用 .db 时必须 Fail-Closed 拒绝，绝不可走路线 2 隐藏");
        assert!(
            format!("{err:#}").contains("占用"),
            "报错应明确指出外部占用：{err:#}"
        );
        assert!(fx.service.deletions.get(&tid_ext).is_none());
        assert!(!fx.service.saved.read_snapshot().conversations[&tid_ext].deleted);
        assert!(db_ext.exists());

        let _ = ext_child.kill().await;
        host.client.close().await;
    }

    #[tokio::test]
    async fn deferred_deletion_with_native_subagent_and_blank_status_completes_sweep() {
        let fx = DeferredDeletionFixture::new(3).await;
        let (nid_main, nid_sub, nid_busy) = (&fx.nids[0], &fx.nids[1], &fx.nids[2]);

        // 1) 将 nid_main 的摘要 status 置空并用合法 SQLite steps（终态 status=3）验证空白摘要也能进入路线 2；
        //    同时将 nid_sub 挂为 nid_main 的原生子智能体（parent_conversation_id = nid_main）。
        {
            let summary = fx.summary_db();
            summary
                .execute(
                    "UPDATE conversation_summaries SET status = '' WHERE conversation_id = ?",
                    params![nid_main],
                )
                .unwrap();
            summary
                .execute(
                    "UPDATE conversation_summaries SET parent_conversation_id = ? WHERE conversation_id = ?",
                    params![nid_main, nid_sub],
                )
                .unwrap();
        }
        let db_main = fx.db_path(nid_main);
        let db_sub = fx.db_path(nid_sub);
        std::fs::remove_file(&db_main).unwrap();
        {
            let conn = Connection::open(&db_main).unwrap();
            conn.execute_batch(
                "CREATE TABLE steps (step_index INTEGER PRIMARY KEY, status INTEGER); \
                 INSERT INTO steps VALUES (0, 3), (1, 3);",
            )
            .unwrap();
        }

        let host = fx
            .spawn_shared_host(
                nid_main,
                "e:\\deferred-subagent-proj",
                &[(nid_main, false), (nid_busy, true)],
            )
            .await;

        let tid_main = format!("antigravity-{nid_main}");
        let res = fx.delete_permanent(&tid_main).await.unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["deferredNativeCleanup"], true);
        let rec = fx.service.deletions.get(&tid_main).unwrap();
        assert_eq!(rec.state, "deferred");
        assert_eq!(
            rec.root_native_ids,
            vec![nid_main.clone()],
            "root_native_ids 只能保存顶层根 ID，不能混入原生子智能体导致补扫 prepare BFS 报重复"
        );
        assert!(rec.native_ids.contains(nid_main));
        assert!(rec.native_ids.contains(nid_sub));

        // 2) 忙会话结束并分离，Draining 宿主退出后补扫应将主会话与原生子智能体一并物理删除。
        fx.detach_and_wait_exit(&host, nid_busy).await;
        let swept = fx.service.sweep_deferred_deletions().await;
        assert_eq!(swept, 1, "含原生子智能体的延迟删除必须成功补扫");
        assert!(!db_main.exists(), "主会话 .db 必须已删除");
        assert!(!db_sub.exists(), "原生子智能体 .db 必须随补扫一并删除");
        assert_eq!(
            fx.service.deletions.get(&tid_main).unwrap().state,
            "cleaned"
        );
    }

    #[tokio::test]
    async fn deferred_deletion_sweep_aborts_if_session_externally_continued() {
        let (fx, nid_del, tid_del, db_del, _conv_del) =
            DeferredDeletionFixture::start_deferred_and_wait_exit("e:\\deferred-ext-continue")
                .await;

        // 宿主退出后，模拟外部 CLI 续聊使摘要中的 step_count 从 2 增长为 5。
        {
            let summary = fx.summary_db();
            summary
                .execute(
                    "UPDATE conversation_summaries SET step_count = 5 WHERE conversation_id = ?",
                    params![&nid_del],
                )
                .unwrap();
        }

        // 补扫必须拦截并保留磁盘数据，严禁静默抹掉外部续聊新增轮次。
        let swept = fx.service.sweep_deferred_deletions().await;
        assert_eq!(swept, 0, "检测到外部续聊 step_count 增长时必须中止补扫");
        assert!(db_del.exists(), "外部续聊后的磁盘 .db 必须完整保留");
        assert_eq!(
            fx.service.deletions.get(&tid_del).unwrap().state,
            "deferred"
        );
    }

    #[tokio::test]
    async fn deferred_deletion_sweep_with_existing_plan_only_verifies_and_never_redispatches_delete()
     {
        let (fx, nid_del, tid_del, db_del, conv_del) =
            DeferredDeletionFixture::start_deferred_and_wait_exit("e:\\deferred-existing-plan")
                .await;

        // 模拟上次补扫已持久化 plan 并在派发 delete 后崩溃/超时（文件仍残留磁盘）：
        // 补扫必须只执行只读 verify，严禁重算 prepare 或再次派发 delete。
        let prepared = fx
            .service
            .native_delete_call(
                &conv_del.config,
                json!({
                    "backend": "antigravity",
                    "action": "prepare",
                    "nativeId": nid_del,
                }),
            )
            .await
            .and_then(permanent::checked)
            .unwrap();
        let mut rec = fx.service.deletions.get(&tid_del).unwrap();
        rec.plan = prepared.clone();
        fx.service.deletions.save_async(rec).await.unwrap();

        let swept = fx.service.sweep_deferred_deletions().await;
        assert_eq!(
            swept, 0,
            "已有未确认 plan 且磁盘仍残留时，必须只做只读核对绝不二次派发 delete"
        );
        assert!(
            db_del.exists(),
            "不得在已有未确认 plan 时二次派发 delete 删盘"
        );
        let after = fx.service.deletions.get(&tid_del).unwrap();
        assert_eq!(after.state, "deferred");
        assert_eq!(after.plan, prepared, "原核对 plan 必须完整保留");
        assert!(after.deferred_blocked_logged, "应立即记录阻断诊断日志");
    }

    #[tokio::test]
    async fn deferred_deletion_with_blank_status_wal_and_subagent_and_ephemeral_side_sweep() {
        let fx = DeferredDeletionFixture::new(4).await;
        let (nid_main, nid_sub, nid_side, nid_busy) =
            (&fx.nids[0], &fx.nids[1], &fx.nids[2], &fx.nids[3]);

        {
            let summary = fx.summary_db();
            summary
                .execute(
                    "UPDATE conversation_summaries SET status = '', parent_conversation_id = ? WHERE conversation_id = ?",
                    params![nid_main, nid_sub],
                )
                .unwrap();
        }
        // 用真实 WAL 模式（且保留未 checkpoint 的 .db-wal）写入终态 steps，验证临时副本读写打开重放 WAL 不会报 SQLITE_READONLY_RECOVERY。
        let db_sub = fx.db_path(nid_sub);
        std::fs::remove_file(&db_sub).unwrap();
        {
            let conn = Connection::open(&db_sub).unwrap();
            conn.pragma_update(None, "journal_mode", "WAL").unwrap();
            conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
            conn.execute_batch(
                "CREATE TABLE steps (step_index INTEGER PRIMARY KEY, status INTEGER); \
                 INSERT INTO steps VALUES (0, 3), (1, 3);",
            )
            .unwrap();
            // 拷贝未 checkpoint 时的 .db 与 .db-wal 快照并在关闭 conn 后还原（无 -shm），
            // 确保 `steps` 仅存在于 `-wal` 中，严格验证临时副本读写打开重放 WAL 不触发 SQLITE_READONLY_RECOVERY。
            let wal_src = fx
                .cli_dir()
                .join("conversations")
                .join(format!("{nid_sub}.db-wal"));
            let db_bytes = std::fs::read(&db_sub).unwrap();
            let wal_bytes = std::fs::read(&wal_src).unwrap_or_default();
            drop(conn);
            std::fs::write(&db_sub, db_bytes).unwrap();
            assert!(
                !wal_bytes.is_empty(),
                "WAL 模式未 checkpoint 时应产生非空 .db-wal"
            );
            std::fs::write(&wal_src, wal_bytes).unwrap();
        }

        // 共享宿主同时握着 subagent .db 句柄与忙会话 nid_busy，且 nid_main 在 loaded_history 中：
        // 验证空白状态子智能体不会在 delete_permanently 误报 409，并走路线 2 补删成功。
        let host = fx
            .spawn_shared_host(
                nid_sub,
                "e:\\deferred-sub-wal",
                &[(nid_main, false), (nid_busy, true)],
            )
            .await;

        let tid_main = format!("antigravity-{nid_main}");
        let res = fx.delete_permanent(&tid_main).await.unwrap();
        assert_eq!(res["deferredNativeCleanup"], true);

        // 同时构造一个因共享宿主忙碌而被推迟清盘的已关闭临时侧边，验证宿主退出后 sweep_pending_ephemeral_sides 及时补清。
        let db_side = fx.db_path(nid_side);
        let tid_side = format!("antigravity-{nid_side}");
        let tid_busy = format!("antigravity-{nid_busy}");
        host.record_loaded_native(nid_side);
        {
            let mut saved = fx.service.saved.lock().await;
            let base = saved.conversations[&tid_busy].clone();
            let side_conv = build_side_conv(
                &base, &tid_side, nid_side, &tid_busy, nid_busy, true, true, false, 1,
            );
            saved.conversations.insert(tid_side.clone(), side_conv);
        }
        assert_eq!(
            fx.service.sweep_pending_ephemeral_sides().await,
            0,
            "宿主未退出时临时侧边补清应跳过并等待"
        );

        fx.detach_and_wait_exit(&host, nid_busy).await;
        assert_eq!(
            fx.service.sweep_deferred_native_cleanups().await,
            (1, 1),
            "统一延迟清盘入口应一次推进延迟删盘记录与推迟清盘的临时侧边"
        );
        assert!(
            !db_sub.exists(),
            "含 WAL 的空白状态子智能体应随路线 2 补扫彻底物理删除"
        );
        assert!(!db_side.exists(), "临时侧边 .db 必须已被补清");
        assert!(fx.service.saved.read_snapshot().conversations[&tid_side].deleted);
    }

    #[tokio::test]
    async fn delete_permanently_rejects_concurrent_side_created_during_discover() {
        let fx = DeferredDeletionFixture::new(2).await;
        let (nid_main, nid_late_side) = (&fx.nids[0], &fx.nids[1]);

        let tid_main = format!("antigravity-{nid_main}");
        let tid_side = format!("antigravity-{nid_late_side}");
        let inst_id = EnvConfig::default().instance_id();

        let make_side_conv = |base: &Conversation, native_cleaned: bool| {
            build_side_conv(
                base,
                &tid_side,
                nid_late_side,
                &tid_main,
                nid_main,
                false,
                false,
                native_cleaned,
                100,
            )
        };

        let base_main = {
            let mut saved = fx.service.saved.lock().await;
            let mut main_conv = saved.conversations["antigravity-audit"].clone();
            main_conv.id = tid_main.clone();
            main_conv.native_id = nid_main.clone();
            main_conv.active_turn_id = None;
            main_conv.turns.clear();
            saved
                .conversations
                .insert(tid_main.clone(), main_conv.clone());
            main_conv
        };

        // 1) 直接校验 DeletionSideSnapshot 单一真相源不变量（覆盖原 Post-R3 P1 Bug #3）：
        //    discover 前冻结的快照为空时，即便新侧边在 discover 期间抢先写入 saved（早于 affected 拼装），
        //    matches_saved 仍必须返回 false；既有侧边的 native_cleaned 或 superseded_native_ids 变化同样拦截。
        let empty_snapshot = DeletionSideSnapshot::from_children(&[]);
        assert!(empty_snapshot.matches_saved(
            &fx.service.saved.read_snapshot(),
            &tid_main,
            &inst_id
        ));
        let side_v1 = make_side_conv(&base_main, false);
        let one_side_snapshot = DeletionSideSnapshot::from_children(std::slice::from_ref(&side_v1));
        {
            let mut saved = fx.service.saved.lock().await;
            saved
                .conversations
                .insert(tid_side.clone(), side_v1.clone());
            assert!(
                !empty_snapshot.matches_saved(&saved, &tid_main, &inst_id),
                "discover 期间新增侧边必须被冻结快照拦截，绝不能由事后 affected 掩盖"
            );
            assert!(one_side_snapshot.matches_saved(&saved, &tid_main, &inst_id));
            saved
                .conversations
                .get_mut(&tid_side)
                .unwrap()
                .side
                .as_mut()
                .unwrap()
                .native_cleaned = true;
            assert!(
                !one_side_snapshot.matches_saved(&saved, &tid_main, &inst_id),
                "侧边 native_cleaned 状态变化必须触发 409 重试"
            );
            saved.conversations.remove(&tid_side);
        }

        // 2) 端到端并发竞态：先持有 discover:<inst_id> 锁卡住 delete_permanently 在加锁前完成 discover，
        //    通过确定性观测信号确认 delete_permanently 已越过前置 discover 并抵达锁竞争点后，
        //    再在放锁前模拟并发 create_side_thread 写入新侧边，确认 delete_permanently 严格返回 409 且零删盘、零孤儿侧边。
        struct DiscoverWaiterGuard(String);
        impl Drop for DiscoverWaiterGuard {
            fn drop(&mut self) {
                test_discover_lock_waiters()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&self.0);
            }
        }

        let discovery_gate = fx.service.lock(&format!("discover:{inst_id}")).await;
        let discovery_guard = discovery_gate.lock_owned().await;
        let (at_lock_tx, at_lock_rx) = tokio::sync::oneshot::channel();
        test_discover_lock_waiters()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(tid_main.clone(), at_lock_tx);
        let _waiter_guard = DiscoverWaiterGuard(tid_main.clone());

        let svc_del = fx.service.clone();
        let conv_main = fx.service.conversation(&tid_main).await.unwrap();
        let auth_del = fx.auth.clone();
        let tid_main_c = tid_main.clone();
        let del_task = tokio::spawn(async move {
            svc_del
                .delete_permanently(
                    &conv_main,
                    &json!({ "threadId": tid_main_c, "permanent": true }),
                    &auth_del,
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(10), at_lock_rx)
            .await
            .expect("delete_permanently 应越过前置 discover 并抵达 discover 锁竞争点")
            .expect("discover 锁观测通道不应提前关闭");
        tokio::task::yield_now().await;
        assert!(
            !del_task.is_finished(),
            "释放 discover 锁前 delete_permanently 必须阻塞在锁竞争点上"
        );
        {
            let mut saved = fx.service.saved.lock().await;
            saved
                .conversations
                .insert(tid_side.clone(), make_side_conv(&base_main, false));
        }
        drop(discovery_guard);

        let err = del_task
            .await
            .unwrap()
            .expect_err("并发新增侧边后 delete_permanently 必须返回 409 拒绝删除");
        let api_err = err
            .downcast_ref::<ApiError>()
            .expect("应返回结构化 409 ApiError");
        assert_eq!(api_err.status_code(), 409);

        let db_main = fx.db_path(nid_main);
        let db_side = fx.db_path(nid_late_side);
        assert!(db_main.exists(), "409 拒绝后主会话 .db 不得被删除");
        assert!(
            db_side.exists(),
            "409 拒绝后新侧边 .db 不得成为孤儿或被误删"
        );
        assert!(!fx.service.saved.read_snapshot().conversations[&tid_side].deleted);
    }

    #[tokio::test]
    async fn deferred_deletion_purges_staged_attachments_only_after_sweep_completes() {
        let (_dir, auth) = crate::tests::service_dispatch_fixture().await;
        let controller = auth.controller.clone();
        let service = controller.engines.antigravity().clone();

        let gemini_dir = tempfile::tempdir().unwrap();
        let gemini_root = gemini_dir.path().join(".gemini");
        let nid_del = uuid::Uuid::new_v4().to_string();
        let nid_busy = uuid::Uuid::new_v4().to_string();
        seed_local_agy_store(&gemini_root, &[nid_del.as_str(), nid_busy.as_str()]);
        *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

        let state_dir = service.directory.clone();
        let png = crate::tests::encode_solid_rgb_png(64, 64);
        let (_batch_key, batch_dir, img_path) = crate::input_files::stage_file_batch_for_test(
            &state_dir,
            "agy-deferred-dev",
            "agy-deferred-seed.png",
            &png,
        );
        let reg_id = controller
            .workspace
            .register_image_for_test(img_path.clone());
        controller.workspace.store_staged_image_preview(
            [0x55u8; 32],
            img_path.clone(),
            Some(crate::LoadedImage {
                bytes: vec![5, 4, 3],
                mime: "image/webp",
            }),
        );

        service
            .test_create_conversation_and_save(
                "antigravity-audit",
                &uuid::Uuid::new_v4().to_string(),
                "audit-template",
                json!({"id":"t-audit","status":"completed","items":[]}),
            )
            .await
            .unwrap();
        let db_del = gemini_root
            .join("antigravity-cli")
            .join("conversations")
            .join(format!("{nid_del}.db"));
        let host = spawn_db_holding_shared_host(
            &db_del,
            &service,
            "e:\\deferred-staged-proj",
            &[(&nid_del, false), (&nid_busy, true)],
        )
        .await;
        let tid_del = format!("antigravity-{nid_del}");
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut(&tid_del).unwrap();
            conv.turns.set(vec![json!({
                "id": "turn-agy-staged",
                "status": "completed",
                "items": [{
                    "id": "u-agy-staged",
                    "type": "userMessage",
                    "content": [{ "type": "localImage", "path": img_path.to_string_lossy() }]
                }]
            })]);
            service
                .persist_locked(&mut saved, Some(&tid_del))
                .await
                .unwrap();
        }

        // 1) 进入路线 2 deferred 时原生 .db 尚未删除，暂存批次与内存缓存不得提前删除。
        let conv_del = service.conversation(&tid_del).await.unwrap();
        let res = service
            .delete_permanently(
                &conv_del,
                &json!({"threadId": tid_del, "permanent": true}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(res["deferredNativeCleanup"], true);
        assert!(
            batch_dir.exists(),
            "路线 2 尚未完成原生补删前不得提前删除暂存批次"
        );
        assert!(controller.workspace.registered_image(&reg_id).is_some());

        // 2) 同宿主忙会话退出后先注入暂态数据源故障：原生删盘完成后不得提前标记 cleaned，且保留待补清侧表。
        service.acp_pool.detach_session(&host, &nid_busy);
        wait_host_exited(&host, "Draining 宿主归零后应自动退出").await;
        let sched_path = state_dir.join("harness-scheduled-messages.json");
        std::fs::write(&sched_path, b"{corrupt-transient").unwrap();
        let swept = service.sweep_deferred_deletions().await;
        assert_eq!(swept, 1);
        assert_eq!(
            service.deletions.get(&tid_del).unwrap().state,
            "deleted",
            "暂存擦除遇暂态故障时必须保持 deleted 而非提前标 cleaned 钉死侧表"
        );
        assert!(batch_dir.exists(), "暂态故障保守中止时批次仍保留在盘面");

        // 3) 暂态故障恢复后下轮补扫自动重试补清：物理擦除批次、驱逐 ImageRegistry 与 PreviewCache、清理侧表并推进为 cleaned。
        let _ = std::fs::remove_file(&sched_path);
        let _ = service.sweep_deferred_deletions().await;
        assert_eq!(
            service.deletions.get(&tid_del).unwrap().state,
            "cleaned",
            "暂态故障恢复后重试补清必须将记录推进为 cleaned"
        );
        assert!(
            !batch_dir.exists(),
            "AGY 路线 2 延迟补删完成后必须同步物理擦除关联暂存批次"
        );
        assert!(
            controller.workspace.registered_image(&reg_id).is_none(),
            "AGY 路线 2 延迟补删完成后必须驱逐 ImageRegistry"
        );
        assert_eq!(
            controller.workspace.image_preview_stats_for_test().0,
            0,
            "AGY 路线 2 延迟补删完成后必须驱逐 PreviewCache"
        );
        assert!(
            crate::input_files::list_deferred_staged_thread_ids(&state_dir)
                .unwrap()
                .is_empty(),
            "延迟擦除完成后 deferred-staged-batches.json 侧表必须清空"
        );
    }

    #[tokio::test]
    async fn clean_local_reentry_on_cold_deleted_session_keeps_turn_cache_cold_and_clears_steering()
    {
        let dir = tempfile::tempdir().unwrap();
        let nid = uuid::Uuid::new_v4().to_string();
        let tid = format!("antigravity-{nid}");
        {
            let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
            let agy = controller.engines.antigravity();
            agy.test_create_conversation_and_save(
                &tid,
                &nid,
                "cold-reentry",
                json!({"id":"t1","status":"completed","items":[]}),
            )
            .await
            .unwrap();
            let mut saved = agy.saved.lock().await;
            let conv = saved.conversations.get_mut(&tid).unwrap();
            conv.deleted = true;
            conv.pending_steering_records.insert(
                "steer-1".into(),
                super::conversation::PendingSteeringRecord {
                    item_id: "steer-item-1".into(),
                    turn_id: "turn-1".into(),
                    message_id: "steer-1".into(),
                    payload: json!({"prompt":"残留引导"}),
                    compact: false,
                    queued_created_at: 1,
                    dispatched_at_ms: 2,
                    before_ids: Vec::new(),
                    after_ids: Vec::new(),
                    direct: true,
                    expected_text: Some("残留引导".into()),
                    media_count: 0,
                    injected_side_boundary: false,
                },
            );
            agy.persist_locked(&mut saved, None).await.unwrap();
        }
        // 重启后 conv 为已删冷会话（未加载 TurnSlot 且残留 pending_steering_records）。
        let restarted = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let agy = restarted.engines.antigravity();
        assert_eq!(agy.turn_cache_loaded_sessions_for_test(), 0);
        let rec = Record {
            thread_id: tid.clone(),
            instance_id: crate::instances::id("antigravity", "", ""),
            thread_ids: vec![tid.clone()],
            native_ids: vec![nid.clone()],
            device_id: "dev".into(),
            request_id: Some("req-cold-reentry".into()),
            state: "deleted".into(),
            plan: Value::Null,
            environment: json!({"distribution":"","user":"","executable":"C:/bin/agy.exe"}),
            payload_hash: "0".repeat(64),
            deferred_at_ms: None,
            deferred_blocked_logged: false,
            root_native_ids: vec![nid],
            deferred_step_counts: std::collections::BTreeMap::new(),
        };
        assert!(<Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await);
        assert_eq!(
            agy.turn_cache_loaded_sessions_for_test(),
            0,
            "重入 clean_local 不得唤醒已删冷会话 TurnSlot"
        );
        let snap = agy.saved.read_snapshot();
        let conv = snap.conversations.get(&tid).unwrap();
        assert!(
            !conv.turns.has_pinned_view(),
            "重入 clean_local 不得在冷会话上驻留 view_pin"
        );
        assert!(
            conv.pending_steering_records.is_empty(),
            "clean_local 必须同步清空残留 pending_steering_records"
        );
        drop(snap);

        // 模拟真实路线 2 延迟补删：首次 clean_local 已将 compaction 置 Null 并提交后，
        // 经 LRU 驱逐变为冷 TurnSlot；延迟补删完成再次幂等重入 clean_local 时，
        // 若误用 `!c.turns.is_empty()` 会同步读盘唤醒冷槽并在权威存档上永久驻留 view_pin。
        let _ = agy.turn_cache().evict_idle_to_budget(0);
        assert_eq!(agy.turn_cache_loaded_sessions_for_test(), 0);
        assert!(<Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await);
        assert_eq!(
            agy.turn_cache_loaded_sessions_for_test(),
            0,
            "纯已删冷会话幂等重入 clean_local 绝不得唤醒 TurnSlot"
        );
        {
            let saved_guard = agy.saved.lock().await;
            let conv_live = saved_guard.conversations.get(&tid).unwrap();
            assert!(
                !conv_live.turns.has_pinned_view(),
                "纯已删冷会话幂等重入 clean_local 绝不得在权威存档驻留 view_pin"
            );
        }

        // 同时验证重启后自然冷槽状态（antigravity/mod.rs 会将 compaction 置为 {"state":"idle"}）
        // 直接重入 clean_local 同样零唤醒、零 view_pin，不会误判 needs_mutation。
        let restarted_again = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let agy2 = restarted_again.engines.antigravity();
        assert_eq!(agy2.turn_cache_loaded_sessions_for_test(), 0);
        assert!(<Antigravity as permanent::Backend>::clean_local(agy2.as_ref(), &rec).await);
        assert_eq!(
            agy2.turn_cache_loaded_sessions_for_test(),
            0,
            "重启后纯已删冷会话重入 clean_local 绝不得唤醒 TurnSlot"
        );
        {
            let saved_guard = agy2.saved.lock().await;
            let conv2 = saved_guard.conversations.get(&tid).unwrap();
            assert!(
                !conv2.turns.has_pinned_view(),
                "重启后纯已删冷会话重入 clean_local 绝不得驻留 view_pin"
            );
        }
    }

    #[tokio::test]
    async fn clean_local_sidecar_failure_aborts_and_route1_purge_failure_recovers_on_retry() {
        let dir = tempfile::tempdir().unwrap();
        let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let agy = controller.engines.antigravity().clone();
        let png = crate::tests::encode_solid_rgb_png(16, 16);
        let (_, batch_dir, img_path) =
            crate::input_files::stage_file_batch_for_test(dir.path(), "agy-r1-dev", "r1.png", &png);
        let nid = uuid::Uuid::new_v4().to_string();
        let tid = format!("antigravity-{nid}");
        agy.test_create_conversation_and_save(
            &tid,
            &nid,
            "agy-r1-retry",
            json!({
                "id": "t-r1",
                "status": "completed",
                "items": [{
                    "id": "u-r1",
                    "type": "userMessage",
                    "content": [{ "type": "localImage", "path": img_path.to_string_lossy() }]
                }]
            }),
        )
        .await
        .unwrap();
        let rec = Record {
            thread_id: tid.clone(),
            instance_id: crate::instances::id("antigravity", "", ""),
            thread_ids: vec![tid.clone()],
            native_ids: vec![nid.clone()],
            device_id: "dev".into(),
            request_id: Some("req-r1-retry".into()),
            state: "deleted".into(),
            plan: Value::Null,
            environment: json!({"distribution":"","user":"","executable":"C:/bin/agy.exe"}),
            payload_hash: "0".repeat(64),
            deferred_at_ms: None,
            deferred_blocked_logged: false,
            root_native_ids: vec![nid],
            deferred_step_counts: std::collections::BTreeMap::new(),
        };

        // 0) 磁盘候选提取阶段遇定时消息损坏：绝不得吞错返回空候选，须中止且保留会话正文。
        let sched_path = dir.path().join("harness-scheduled-messages.json");
        std::fs::write(&sched_path, b"{bad").unwrap();
        assert!(
            !<Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await,
            "磁盘候选读取失败时 clean_local 必须中止返回 false"
        );
        assert!(
            !agy.saved.read_snapshot().conversations[&tid].deleted,
            "磁盘候选读取失败绝不得提前清空正文"
        );
        std::fs::remove_file(&sched_path).unwrap();

        // 1) 将 deferred-staged-batches.json 占为目录模拟侧表写入失败：clean_local 必须立即返回 false 且不得清空正文。
        let sidecar_path = dir.path().join("deferred-staged-batches.json");
        std::fs::create_dir_all(&sidecar_path).unwrap();
        assert!(
            !<Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await,
            "写待擦除侧表失败时 clean_local 必须返回 false"
        );
        assert!(
            !agy.saved.read_snapshot().conversations[&tid].deleted,
            "写侧表失败不得提前将本地会话标为 deleted 或清空正文"
        );
        assert!(batch_dir.exists());
        std::fs::remove_dir(&sidecar_path).unwrap();

        // 2) 放开侧表写入，但注入无关 Claude 旧目录损坏使首次 purge 失败（候选已成功写入侧表且本地已清）：
        //    clean_local 须返回 false 留待重试；故障解除后二次调用 clean_local 必须从侧表读回批次并彻底擦除。
        let claude_turns_blocker = dir.path().join("claude-session-turns");
        std::fs::write(&claude_turns_blocker, b"not-a-dir").unwrap();
        assert!(
            !<Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await,
            "路线 1 暂态 purge 失败时 clean_local 必须返回 false 保持 state=deleted"
        );
        assert!(agy.saved.read_snapshot().conversations[&tid].deleted);
        assert!(sidecar_path.is_file(), "purge 失败后延迟侧表必须保留");
        assert!(batch_dir.exists());
        std::fs::remove_file(&claude_turns_blocker).unwrap();
        assert!(
            <Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await,
            "故障解除后 reconcile 重试 clean_local 必须成功擦除并清理侧表"
        );
        assert!(!batch_dir.exists(), "重试后暂存批次必须物理擦除");
        assert!(!sidecar_path.exists(), "擦除成功后延迟侧表必须移除");
    }

    #[tokio::test]
    async fn sweep_deferred_does_not_promote_to_cleaned_when_clean_local_fails() {
        let (_dir, auth) = crate::tests::service_dispatch_fixture().await;
        let controller = auth.controller.clone();
        let service = controller.engines.antigravity().clone();
        let gemini_dir = tempfile::tempdir().unwrap();
        let gemini_root = gemini_dir.path().join(".gemini");
        let nid_del = uuid::Uuid::new_v4().to_string();
        let nid_busy = uuid::Uuid::new_v4().to_string();
        seed_local_agy_store(&gemini_root, &[nid_del.as_str(), nid_busy.as_str()]);
        *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

        let state_dir = service.directory.clone();
        let png = crate::tests::encode_solid_rgb_png(32, 32);
        let (_, batch_dir, img_path) = crate::input_files::stage_file_batch_for_test(
            &state_dir,
            "agy-guard-dev",
            "guard.png",
            &png,
        );
        service
            .test_create_conversation_and_save(
                "antigravity-audit",
                &uuid::Uuid::new_v4().to_string(),
                "audit-template",
                json!({"id":"t-audit","status":"completed","items":[]}),
            )
            .await
            .unwrap();
        let db_del = gemini_root
            .join("antigravity-cli")
            .join("conversations")
            .join(format!("{nid_del}.db"));
        let host = spawn_db_holding_shared_host(
            &db_del,
            &service,
            "e:\\deferred-guard-proj",
            &[(&nid_del, false), (&nid_busy, true)],
        )
        .await;
        let tid_del = format!("antigravity-{nid_del}");
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut(&tid_del).unwrap();
            conv.turns.set(vec![json!({
                "id": "turn-guard",
                "status": "completed",
                "items": [{
                    "id": "u-guard",
                    "type": "userMessage",
                    "content": [{ "type": "localImage", "path": img_path.to_string_lossy() }]
                }]
            })]);
            service
                .persist_locked(&mut saved, Some(&tid_del))
                .await
                .unwrap();
        }
        let conv_del = service.conversation(&tid_del).await.unwrap();
        let res = service
            .delete_permanently(
                &conv_del,
                &json!({"threadId": tid_del, "permanent": true}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(res["deferredNativeCleanup"], true);
        service.acp_pool.detach_session(&host, &nid_busy);
        wait_host_exited(&host, "Draining 宿主应退出").await;

        // 在 antigravity-session-turns/{tid_del}.json 位置放一个目录，导致同轮 clean_local 移除旧侧文件返回 false。
        let legacy_blocker = state_dir.join(TURNS_DIR).join(format!("{tid_del}.json"));
        std::fs::create_dir_all(&legacy_blocker).unwrap();
        let swept = service.sweep_deferred_deletions().await;
        assert_eq!(swept, 1);
        assert_eq!(
            service.deletions.get(&tid_del).unwrap().state,
            "deleted",
            "同轮 clean_local 失败时 retry_stale_deferred_staged_batches 绝不得绕过门禁强行推进为 cleaned"
        );
        assert!(batch_dir.exists(), "本地清理尚未完成时不得提前擦除暂存批次");
        std::fs::remove_dir(&legacy_blocker).unwrap();

        // 将 antigravity-session-turns 父目录本身替换为指向空外部目录的链接：
        // clean_local 的 remove_non_link_file_in_dir 会拒绝父目录链接返回 false，
        // retry_stale_deferred_staged_batches 必须同口径拒绝，严禁跟随链接误判 NotFound 强行推进为 cleaned。
        let legacy_dir = state_dir.join(TURNS_DIR);
        if legacy_dir.exists() {
            std::fs::remove_dir_all(&legacy_dir).unwrap();
        }
        let outside_empty = state_dir.join("outside-empty-turns");
        std::fs::create_dir_all(&outside_empty).unwrap();
        assert!(crate::input_files::create_test_dir_link(
            &legacy_dir,
            &outside_empty
        ));
        let _ = service.sweep_deferred_deletions().await;
        assert_eq!(
            service.deletions.get(&tid_del).unwrap().state,
            "deleted",
            "父目录 antigravity-session-turns 为符号链接/Junction 时绝不得绕过门禁强行推进为 cleaned"
        );
        assert!(batch_dir.exists());
        let _ = std::fs::remove_dir(&legacy_dir);

        // 移除父目录链接障碍并模拟服务真实重启（antigravity/mod.rs 会把已删会话 compaction 置为 {"state":"idle"}）：
        // 重启后 sweep_deferred_deletions -> retry_stale_deferred_staged_batches 仍须推进为 cleaned 并擦除批次，不被 idle 卡死。
        let restarted = crate::HarnessController::new(state_dir.clone()).unwrap();
        let restarted_service = restarted.engines.antigravity();
        let _ = restarted_service.sweep_deferred_deletions().await;
        assert_eq!(
            restarted_service.deletions.get(&tid_del).unwrap().state,
            "cleaned",
            "重启后 compaction 为默认 idle 时 retry_stale_deferred_staged_batches 绝不得卡死"
        );
        assert!(!batch_dir.exists());
    }

    #[tokio::test]
    async fn clean_local_reentry_repairs_residual_session_store_rows_and_blocks_premature_cleaned()
    {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().to_path_buf();
        let png = crate::tests::encode_solid_rgb_png(16, 16);
        let (batch_key, batch_dir, img_path) = crate::input_files::stage_file_batch_for_test(
            &state_dir,
            "agy-r2-sql",
            "sql.png",
            &png,
        );
        let nid = uuid::Uuid::new_v4().to_string();
        let tid = format!("antigravity-{nid}");
        let rec = Record {
            thread_id: tid.clone(),
            instance_id: crate::instances::id("antigravity", "", ""),
            thread_ids: vec![tid.clone()],
            native_ids: vec![nid.clone()],
            device_id: "dev".into(),
            request_id: Some("req-sql-residual".into()),
            state: "deleted".into(),
            plan: Value::Null,
            environment: json!({"distribution":"","user":"","executable":"C:/bin/agy.exe"}),
            payload_hash: "0".repeat(64),
            deferred_at_ms: None,
            deferred_blocked_logged: false,
            root_native_ids: vec![nid.clone()],
            deferred_step_counts: std::collections::BTreeMap::new(),
        };

        // 1) 创建含暂存图轮次的会话（同时写入 harness.db 与 session-store.db），
        //    再仅将 harness.db 中该会话标为 deleted=true 而故意保留 session-store.db 轮次行，
        //    模拟 persist_locked 在写完 harness.db 后、commit_post_meta_deletes_sync 前崩溃或失败的残留态。
        {
            let controller = crate::HarnessController::new(state_dir.clone()).unwrap();
            let agy = controller.engines.antigravity();
            agy.test_create_conversation_and_save(
                &tid,
                &nid,
                "agy-sql-residual",
                json!({
                    "id": "t-sql-1",
                    "status": "completed",
                    "items": [{
                        "id": "u-sql-1",
                        "type": "userMessage",
                        "content": [{ "type": "localImage", "path": img_path.to_string_lossy() }]
                    }]
                }),
            )
            .await
            .unwrap();
            let mut raw: Value = serde_json::from_slice(
                &crate::storage::test_read(&state_dir, crate::storage::Domain::Antigravity)
                    .unwrap(),
            )
            .unwrap();
            raw["conversations"][&tid]["deleted"] = json!(true);
            raw["conversations"][&tid]["compaction"] = Value::Null;
            crate::storage::test_write(
                &state_dir,
                crate::storage::Domain::Antigravity,
                serde_json::to_string(&raw).unwrap(),
            )
            .unwrap();
            agy.deletions.save_async(rec.clone()).await.unwrap();
            record_deferred_staged_batches_with_affected(
                &state_dir,
                &tid,
                std::slice::from_ref(&tid),
                &HashSet::from([batch_key.clone()]),
            )
            .unwrap();
        }

        // 2) 重启后该会话在 harness.db 中已 deleted=true（冷会话 loaded_arc() == None），
        //    但 session-store.db 仍残留行：is_local_cleanup_complete_for_record 必须返回 false，
        //    retry_stale_deferred_staged_batches 绝不得误推进为 cleaned 或提前擦除批次。
        assert_eq!(
            session_store_has_any_rows_for_ids(&state_dir, std::slice::from_ref(&tid)),
            Ok(true)
        );
        let restarted = crate::HarnessController::new(state_dir.clone()).unwrap();
        let agy = restarted.engines.antigravity().clone();
        assert_eq!(agy.turn_cache_loaded_sessions_for_test(), 0);
        let all_ids = HashSet::from([tid.clone()]);
        assert!(
            !agy.is_local_cleanup_complete_for_record(&rec, &all_ids)
                .await,
            "session-store.db 仍残留历史行时 is_local_cleanup_complete_for_record 必须返回 false"
        );
        let _ = agy.sweep_deferred_deletions().await;
        assert_eq!(
            agy.deletions.get(&tid).unwrap().state,
            "deleted",
            "session-store.db 残留行未清前 retry_stale_deferred_staged_batches 绝不得强推 cleaned"
        );
        assert!(batch_dir.exists());

        // 3) 模拟 storage_failed == true 时，clean_local 与 is_local_cleanup_complete_for_record 均须拒绝放行。
        agy.storage_failed.store(true, Ordering::Release);
        assert!(
            !agy.is_local_cleanup_complete_for_record(&rec, &all_ids)
                .await,
            "storage_failed=true 时绝不得判为本地清理完成"
        );
        assert!(
            !<Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await,
            "storage_failed=true 时重入 clean_local 必须返回 false"
        );
        agy.storage_failed.store(false, Ordering::Release);

        // 4) 重入 Antigravity::clean_local：即便 mutated_saved == false，仍须幂等补删 session-store.db 残留行、
        //    物理擦除暂存批次并移除侧表；随后 is_local_cleanup_complete_for_record 返回 true 且全程零唤醒冷槽。
        assert!(<Antigravity as permanent::Backend>::clean_local(agy.as_ref(), &rec).await);
        assert_eq!(
            session_store_has_any_rows_for_ids(&state_dir, std::slice::from_ref(&tid)),
            Ok(false),
            "重入 clean_local 必须幂等清净 session-store.db 中的残留行"
        );
        assert!(!batch_dir.exists(), "重入 clean_local 必须擦除暂存批次");
        assert!(
            !state_dir.join("deferred-staged-batches.json").exists(),
            "重入 clean_local 成功后必须移除延迟侧表"
        );
        assert!(
            agy.is_local_cleanup_complete_for_record(&rec, &all_ids)
                .await,
            "session-store.db 与本地全清净后 is_local_cleanup_complete_for_record 应返回 true"
        );
        assert_eq!(agy.turn_cache_loaded_sessions_for_test(), 0);
    }

    #[tokio::test]
    async fn opt046_1c4_sweep_deferred_deletions_skips_stopped_wsl_without_wake() {
        let dir = tempfile::tempdir().unwrap();
        let distro = "opt046-1c4-del-stopped";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let service = Antigravity::open_for_test(dir.path()).unwrap();
        let cfg = EnvConfig {
            distribution: distro.into(),
            user: "elves-test".into(),
            executable: "/home/elves-test/.local/bin/agy".into(),
        };
        let tid = "agy-deferred-stopped-wsl".to_owned();
        let nid = "11111111-1111-4111-8111-111111111111".to_owned();
        let rec = Record {
            thread_id: tid.clone(),
            instance_id: cfg.instance_id(),
            thread_ids: vec![tid.clone()],
            native_ids: vec![nid.clone()],
            device_id: "dev-1".into(),
            request_id: Some("req-1".into()),
            state: "deferred".into(),
            plan: Value::Null,
            environment: serde_json::to_value(&cfg).unwrap(),
            payload_hash: "hash-1".into(),
            deferred_at_ms: Some(now_ms().saturating_sub(60_000)),
            deferred_blocked_logged: false,
            root_native_ids: vec![nid],
            deferred_step_counts: std::collections::BTreeMap::new(),
        };
        service.deletions.save_async(rec).await.unwrap();

        let before = crate::wsl_gateway::metrics_snapshot();
        let swept = service.sweep_deferred_deletions().await;
        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(swept, 0, "Stopped WSL 延迟删盘巡检必须跳过不执行");
        let persisted = service.deletions.get(&tid).unwrap();
        assert_eq!(
            persisted.state, "deferred",
            "Stopped WSL 下必须保持 deferred 状态待下次运行再清"
        );
        assert!(
            !persisted.deferred_blocked_logged,
            "Stopped WSL 正常跳过不得误记永久阻断日志"
        );
        assert!(
            after.blocked_stopped_count > before.blocked_stopped_count,
            "Stopped WSL 延迟删盘必须命中 wsl_gateway RequireRunning 计数"
        );
        service.release().await;
    }
}
