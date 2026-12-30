//! 永久删除以原生回执为准；派发意图跨窗口、设备和服务重启保留，未知结果不重放。
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::store::{Data, Deletion};
use super::{ApiError, CodexHarness, error, terminal_failure_from_projection};
use crate::input_files::{
    StagedBatchKey, collect_referenced_staged_batches_from_value,
    collect_referenced_staged_batches_from_value_with_owner, collect_scheduled_messages_batches,
    purge_deleted_session_staged_batches, read_codex_pending_staged_entry_for_thread,
    record_codex_pending_staged_batches_with_affected, remove_codex_pending_staged_batches,
    restore_codex_pending_staged_entry, scan_codex_rollout_file,
};
#[cfg(test)]
use crate::input_files::{
    read_codex_pending_staged_batches_for_thread, record_codex_pending_staged_batches,
};
use crate::{HarnessAuthorization, Receipt};

fn same_dir_path(a: &Path, b: &Path) -> bool {
    let key = |path: &Path| {
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        crate::input_files::comparable_staged_path_key(&resolved)
    };
    key(a) == key(b)
}

fn collect_codex_steerings(
    state_dir: &Path,
    steerings: &[super::steering::PendingSteering],
    out: &mut HashSet<StagedBatchKey>,
) {
    for steering in steerings {
        collect_referenced_staged_batches_from_value(state_dir, &steering.item, out);
        collect_referenced_staged_batches_from_value_with_owner(
            state_dir,
            &steering.queued.payload,
            Some(&steering.queued.device_id),
            out,
        );
    }
}

fn collect_codex_data_batches_for_thread(
    state_dir: &Path,
    data: &Data,
    thread_id: &str,
    out: &mut HashSet<StagedBatchKey>,
) {
    if let Some(queue) = data.queues.get(thread_id) {
        for item in queue {
            collect_referenced_staged_batches_from_value_with_owner(
                state_dir,
                &item.payload,
                Some(&item.device_id),
                out,
            );
        }
    }
    for edit in data.edits.values() {
        if edit.thread_id == thread_id {
            collect_referenced_staged_batches_from_value_with_owner(
                state_dir,
                &edit.original.payload,
                Some(&edit.original.device_id),
                out,
            );
            collect_referenced_staged_batches_from_value(state_dir, &edit.result, out);
        }
    }
    if let Some(steerings) = data.pending_steerings.get(thread_id) {
        collect_codex_steerings(state_dir, steerings, out);
    }
}

fn collect_codex_side_batches(
    state_dir: &Path,
    side: &super::sides::SideThread,
    side_id: &str,
    out: &mut HashSet<StagedBatchKey>,
) {
    collect_referenced_staged_batches_from_value(state_dir, &side.metadata, out);
    for turn in &side.turns {
        collect_referenced_staged_batches_from_value(state_dir, turn, out);
    }
    collect_codex_data_batches_for_thread(state_dir, &side.queue, side_id, out);
}

fn side_executing(projection: &super::projection::Projection, parent: &str, id: &str) -> bool {
    let Some(side) = projection.sides.threads.get(id) else {
        return false;
    };
    if side.parent != parent || side.closed || side.expired {
        return false;
    }
    let status = &side.metadata["status"];
    projection.active.contains_key(id)
        || matches!(
            status.as_str().or_else(|| status["type"].as_str()),
            Some("active" | "inProgress" | "running" | "waiting")
        )
}

impl CodexHarness {
    /// 只读解析当前 Codex 所属 `CODEX_HOME`（绝不冷启动引擎）：
    /// 优先取活跃/最近连接记录的 `codex_home`，其次读当前 `state_dir/settings.json`（存在但损坏时返回错误触发保守中止）；
    /// 非默认隔离目录若 `settings.json` 未显式配置 `codex_home_path`，不越界回退宿主机真实 `~/.codex`。
    pub(crate) async fn staged_cleanup_codex_home(&self) -> Result<Option<PathBuf>, &'static str> {
        if let Some(home) = self.runtime.known_codex_home().await {
            return Ok(Some(home));
        }
        let is_default_state =
            same_dir_path(&self.state_dir, &crate::paths::default_app_state_dir());
        let local_settings_path = self.state_dir.join("settings.json");
        match std::fs::symlink_metadata(&local_settings_path) {
            Ok(meta) => {
                if elves_core::is_link_metadata(&meta) || !meta.is_file() {
                    return Err("codex_sessions_unreadable");
                }
                let store = crate::settings::SettingsStore::new(local_settings_path);
                let settings = store.load().map_err(|_| "codex_sessions_unreadable")?;
                if let Some(explicit) = crate::codex_home::configured_codex_home_dir(&settings) {
                    return Ok(Some(explicit));
                }
                if is_default_state {
                    return Ok(Some(crate::codex_home::codex_home_dir_for_settings(
                        &settings,
                    )));
                }
                return Ok(None);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("codex_sessions_unreadable"),
        }
        if is_default_state {
            return Ok(Some(crate::codex_home::default_codex_home_dir()));
        }
        Ok(None)
    }

    /// 采集当前全部存活 Codex 会话在持久化存储与内存投影中的暂存批次引用，并返回 `(codex_home, deleted_ids, pending_deletion_ids)`。
    pub(crate) async fn collect_active_staged_batches_and_home(
        &self,
        excluded_ids: &HashSet<String>,
        out: &mut HashSet<StagedBatchKey>,
    ) -> Result<(Option<PathBuf>, HashSet<String>, HashSet<String>), &'static str> {
        let mut deleted_ids = HashSet::new();
        let mut pending_deletion_ids = HashSet::new();
        {
            let snapshot = self.store_read();
            let data = &snapshot.0;
            for (tid, deletion) in &data.deletions {
                if deletion.state == "deleted" {
                    deleted_ids.insert(tid.clone());
                } else {
                    pending_deletion_ids.insert(tid.clone());
                }
            }
            for (tid, queue) in &data.queues {
                if excluded_ids.contains(tid) || deleted_ids.contains(tid) {
                    continue;
                }
                for item in queue {
                    collect_referenced_staged_batches_from_value_with_owner(
                        &self.state_dir,
                        &item.payload,
                        Some(&item.device_id),
                        out,
                    );
                }
            }
            for edit in data.edits.values() {
                if excluded_ids.contains(&edit.thread_id) || deleted_ids.contains(&edit.thread_id) {
                    continue;
                }
                collect_referenced_staged_batches_from_value_with_owner(
                    &self.state_dir,
                    &edit.original.payload,
                    Some(&edit.original.device_id),
                    out,
                );
                collect_referenced_staged_batches_from_value(&self.state_dir, &edit.result, out);
            }
            for (tid, steerings) in &data.pending_steerings {
                if excluded_ids.contains(tid) || deleted_ids.contains(tid) {
                    continue;
                }
                collect_codex_steerings(&self.state_dir, steerings, out);
            }
        }
        {
            let projection = self.projection.read().await;
            for (tid, thread) in &projection.threads {
                if excluded_ids.contains(tid)
                    || deleted_ids.contains(tid)
                    || projection.is_deleted(tid)
                {
                    continue;
                }
                collect_referenced_staged_batches_from_value(&self.state_dir, thread, out);
            }
            for (side_id, side) in &projection.sides.threads {
                // OPT-058 MUST-2：过期未关闭临时侧边（side.expired && !side.closed）保留内存正文供补读，
                // 凡 `!side.closed` 且父主会话未删均必须纳入存活保护集 `retained`，严禁因 `side.expired` 误删。
                if excluded_ids.contains(side_id)
                    || deleted_ids.contains(side_id)
                    || excluded_ids.contains(&side.parent)
                    || deleted_ids.contains(&side.parent)
                    || projection.is_deleted(side_id)
                    || side.closed
                {
                    continue;
                }
                collect_codex_side_batches(&self.state_dir, side, side_id, out);
            }
            for (tid, steerings) in &projection.pending_steerings {
                if excluded_ids.contains(tid)
                    || deleted_ids.contains(tid)
                    || projection.is_deleted(tid)
                {
                    continue;
                }
                collect_codex_steerings(&self.state_dir, steerings, out);
            }
        }
        let codex_home = self.staged_cleanup_codex_home().await?;
        Ok((codex_home, deleted_ids, pending_deletion_ids))
    }

    /// 临时侧边关闭前提取其正文、队列、编辑与定时消息引用的受管暂存批次及父主会话 ID（OPT-058 MUST-2）。
    pub(super) async fn collect_side_staged_candidates(
        &self,
        side_id: &str,
    ) -> (Option<String>, HashSet<StagedBatchKey>) {
        let mut candidates = HashSet::new();
        let parent_id = {
            let projection = self.projection.read().await;
            let parent = projection.sides.threads.get(side_id).map(|side| {
                collect_codex_side_batches(&self.state_dir, side, side_id, &mut candidates);
                side.parent.clone()
            });
            if let Some(steerings) = projection.pending_steerings.get(side_id) {
                collect_codex_steerings(&self.state_dir, steerings, &mut candidates);
            }
            parent
        };
        {
            let snapshot = self.store_read();
            collect_codex_data_batches_for_thread(
                &self.state_dir,
                &snapshot.0,
                side_id,
                &mut candidates,
            );
        }
        let state_dir = self.state_dir.clone();
        let id_set = HashSet::from([side_id.to_owned()]);
        let sched_found = tokio::task::spawn_blocking(move || {
            let mut found = HashSet::new();
            let _ = collect_scheduled_messages_batches(&state_dir, Some(&id_set), None, &mut found);
            found
        })
        .await
        .unwrap_or_default();
        candidates.extend(sched_found);
        (parent_id, candidates)
    }

    /// 临时侧边关闭后立即清理其定时消息并安全擦除无共享暂存批次与内存缓存；
    /// 若擦除遇暂态故障或控制器不可达，将 `(side_id, candidates)` 并入父主会话待擦除侧表兜底。
    pub(super) async fn finalize_closed_side_staged_purge(
        &self,
        side_id: &str,
        parent_id: &str,
        candidates: &HashSet<StagedBatchKey>,
    ) {
        let excluded = HashSet::from([side_id.to_owned()]);
        if let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade) {
            match purge_deleted_session_staged_batches(&controller, &excluded, None, candidates)
                .await
            {
                Ok(_) => return,
                Err(code) => {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "harness.staged_purge_skipped",
                        json!({ "backend": "codex_side", "code": code }),
                    );
                }
            }
        }
        if !parent_id.is_empty() && !candidates.is_empty() {
            let state_dir = self.state_dir.clone();
            let parent = parent_id.to_owned();
            let affected = vec![side_id.to_owned()];
            let to_record = candidates.clone();
            let _ = tokio::task::spawn_blocking(move || {
                record_codex_pending_staged_batches_with_affected(
                    &state_dir, &parent, &affected, &to_record,
                )
            })
            .await;
        }
    }

    async fn collect_staged_candidates_for_deletion(
        &self,
        id: &str,
        identity: Option<&Value>,
    ) -> (Vec<String>, HashSet<StagedBatchKey>) {
        let mut candidates = HashSet::new();
        let mut closed_side_ids = Vec::new();
        let mut rollout_path = identity.and_then(|val| {
            val["thread"]["path"]
                .as_str()
                .or_else(|| val["thread"]["rolloutPath"].as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        });
        {
            let projection = self.projection.read().await;
            if let Some(thread) = projection.threads.get(id) {
                collect_referenced_staged_batches_from_value(
                    &self.state_dir,
                    thread,
                    &mut candidates,
                );
                if rollout_path.is_none() {
                    rollout_path = thread["path"]
                        .as_str()
                        .or_else(|| thread["rolloutPath"].as_str())
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from);
                }
            }
            if let Some(steerings) = projection.pending_steerings.get(id) {
                collect_codex_steerings(&self.state_dir, steerings, &mut candidates);
            }
            for (side_id, side) in &projection.sides.threads {
                if side.parent == id && !side.closed {
                    closed_side_ids.push(side_id.clone());
                    collect_codex_side_batches(&self.state_dir, side, side_id, &mut candidates);
                }
            }
        }
        closed_side_ids.sort();
        {
            let snapshot = self.store_read();
            collect_codex_data_batches_for_thread(
                &self.state_dir,
                &snapshot.0,
                id,
                &mut candidates,
            );
            for side_id in &closed_side_ids {
                collect_codex_data_batches_for_thread(
                    &self.state_dir,
                    &snapshot.0,
                    side_id,
                    &mut candidates,
                );
            }
        }
        let codex_home = self.staged_cleanup_codex_home().await.ok().flatten();
        let state_dir = self.state_dir.clone();
        let id_owned = id.to_owned();
        let mut target_ids: HashSet<String> = closed_side_ids.iter().cloned().collect();
        target_ids.insert(id.to_owned());
        let (disk_found, has_rollout_file) = tokio::task::spawn_blocking(move || {
            let mut found = HashSet::new();
            let resolved_rollout = rollout_path.filter(|path| path.is_file()).or_else(|| {
                codex_home
                    .as_deref()
                    .and_then(|home| crate::context_usage::rollout_path(home, &id_owned))
            });
            let has_rollout = resolved_rollout.is_some();
            if let Some(path) = resolved_rollout {
                let _ = scan_codex_rollout_file(&state_dir, &path, &mut found);
            }
            let _ =
                collect_scheduled_messages_batches(&state_dir, Some(&target_ids), None, &mut found);
            (found, has_rollout)
        })
        .await
        .unwrap_or_default();
        candidates.extend(disk_found);
        // 若本地未定位到物理 rollout 文件（例如模拟 app-server 或刚启动尚未落盘索引），
        // 只读请求一次 `thread/read(includeTurns: true)` 补采待删轮次的暂存引用（失败不阻断删除）。
        if !has_rollout_file
            && identity.is_some()
            && let Ok(full) = self
                .runtime
                .request(
                    "thread/read",
                    json!({"threadId": id, "includeTurns": true}),
                    None,
                )
                .await
        {
            collect_referenced_staged_batches_from_value(&self.state_dir, &full, &mut candidates);
        }
        (closed_side_ids, candidates)
    }

    async fn persistent_descendants(&self, parent: &str) -> anyhow::Result<Vec<(String, String)>> {
        let mut pending = vec![parent.to_owned()];
        let mut seen = std::collections::HashSet::from([parent.to_owned()]);
        let mut children = Vec::new();
        while let Some(source) = pending.pop() {
            {
                let store = self.store.lock().await;
                // 后代删除超时后可能已退出原生列表；列表缺失不能解除原删除回执的未知结果保护。
                if store.data.deletions.iter().any(|(id, deletion)| {
                    deletion.state != "deleted"
                        && (deletion.attached_to_thread_id.as_deref() == Some(source.as_str())
                            || store
                                .data
                                .persistent_sides
                                .get(id)
                                .is_some_and(|side| side.parent == source))
                }) {
                    return Err(error(
                        409,
                        "持久侧边有尚未确认的删除，主会话未删除；请先核对原侧边删除回执",
                    ));
                }
            }
            // 用户要求主会话删除覆盖全部持久侧边，包含重启后未加载及已归档的后代；只读列举不会恢复执行。
            for archived in [false, true] {
                for row in self.attached_sides(&source, archived, true).await? {
                    let id = row["id"].as_str().unwrap().to_owned();
                    if !seen.insert(id.clone()) {
                        return Err(error(503, "持久侧边关联重复或形成循环，本次未删除"));
                    }
                    if seen.len() > 4096 {
                        return Err(error(503, "持久侧边数量超出单次删除范围，本次未删除"));
                    }
                    pending.push(id.clone());
                    children.push((id, source.clone()));
                }
            }
        }
        children.reverse();
        Ok(children)
    }

    async fn preflight_persistent_child(&self, id: &str, parent: &str) -> anyhow::Result<()> {
        self.check_deletion_barrier(id).await?;
        let identity = self
            .runtime
            .request(
                "thread/read",
                json!({"threadId":id,"includeTurns":false}),
                None,
            )
            .await?;
        crate::codex_service::normalize_session_response(&identity)?;
        if identity["thread"]["id"] != id
            || crate::codex_service::attached_parent_id(&identity["thread"]) != Some(parent)
        {
            return Err(error(
                409,
                "持久侧边原生身份或父会话关系已变化，主会话未删除",
            ));
        }
        let status = &identity["thread"]["status"];
        let projection = self.projection.read().await;
        let terminal_failure = terminal_failure_from_projection(&projection, id);
        let status_type = status
            .as_str()
            .or_else(|| status["type"].as_str())
            .unwrap_or("");
        // 用户要求（2026-11-21）：上游或引擎报错后原生状态为 systemError 的会话已不在执行，必须能删除；
        // 与退出判定（codex::native_execution）的“非执行”口径保持一致。
        let terminal_status = matches!(
            status_type,
            "idle" | "notLoaded" | "systemError" | "completed" | "failed" | "interrupted"
        );
        let terminal_failure_status = status_type == "unknown" && terminal_failure;
        if matches!(
            status_type,
            "active" | "inProgress" | "running" | "waiting" | "unknown"
        ) || projection.active.contains_key(id)
        {
            if terminal_failure_status {
                // 上游服务已将最后一轮明确结束为失败时，旧引擎可能只把 thread/read 标为 unknown；
                // 没有活动、压缩或待处理交互时，删除可以按终态失败继续，不能把失败轮次永久当成执行中。
            } else {
                return Err(error(409, "侧边会话执行中，无法删除"));
            }
        }
        if !terminal_status && !terminal_failure_status {
            return Err(error(409, "侧边会话执行状态未确认，无法删除"));
        }
        if projection.compactions.contains_key(id) || !projection.requests_for(id).is_empty() {
            return Err(error(409, "侧边会话仍有压缩或待处理交互，无法删除"));
        }
        drop(projection);
        let store = self.store.lock().await;
        if store
            .data
            .queues
            .get(id)
            .is_some_and(|queue| super::store::has_unconfirmed_message(queue))
            || store.data.has_unconfirmed_edit(id)
        {
            return Err(error(409, "侧边会话仍有待核对的发送或编辑，无法删除"));
        }
        Ok(())
    }

    pub(crate) async fn protected_delete_receipts(&self) -> std::collections::HashSet<String> {
        self.store
            .lock()
            .await
            .data
            .deletions
            .values()
            .filter(|deletion| deletion.state != "deleted" || deletion.cleanup_pending)
            .filter_map(|deletion| {
                crate::session_deletion::receipt_key(
                    &deletion.device_id,
                    deletion.request_id.as_deref(),
                )
            })
            .collect()
    }

    pub(crate) async fn check_deletion_barrier(&self, id: &str) -> anyhow::Result<()> {
        if self.projection.read().await.is_deleted(id) {
            return Err(error(410, "会话已永久删除，当前操作未执行。"));
        }
        if let Some(deletion) = self.store_read().0.deletions.get(id) {
            return Err(error(
                409,
                if deletion.state == "deleted" {
                    "会话已永久删除，当前操作未执行。"
                } else {
                    "此会话有尚未确认的删除，请核对原删除回执；当前操作未执行，不会重复删除。"
                },
            ));
        }
        Ok(())
    }

    async fn close_sides_for_deletion(
        &self,
        parent: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<()> {
        let mut ids: Vec<String> = self
            .projection
            .read()
            .await
            .sides
            .threads
            .iter()
            .filter(|(_, side)| side.parent == parent && !side.closed)
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        for id in ids {
            // 主会话锁只阻止新建侧边；逐个取得侧边锁，避免关闭与发送、出队或手动关闭并发。
            let lock = crate::keyed_locks::keyed_lock(&self.locks, &id).await;
            let _serial = lock.lock().await;
            // 预检后仍可能有新发送；取得侧边锁后必须再次核对，执行中不能由删除流程自动停止。
            if side_executing(&*self.projection.read().await, parent, &id) {
                return Err(error(409, "侧边会话执行中，无法删除"));
            }
            self.side_command(
                elves_protocol_types::action::CommandAction::CloseSideThread,
                &json!({"threadId":id,"parentThreadId":parent}),
                authorization,
            )
            .await
            .map_err(|failure| {
                let message = format!("关闭侧边会话失败，主会话未删除：{failure}");
                // 此处尚未派发主会话删除，因此即使侧边关闭结果未知，也能确定主会话未删除；
                // 使用 with_message 保留原错误域（避免合法 DeviceAuth 401 被误降级为 424）。
                anyhow::Error::from(failure.downcast_ref::<ApiError>().map_or_else(
                    || ApiError::new(503, message.clone()),
                    |err| {
                        err.with_message(message.clone())
                            .with_outcome_unknown(false)
                    },
                ))
            })?;
        }
        Ok(())
    }

    /// 先持久化待擦除暂存附件侧表，再原子落盘删除意图；任一步失败均中止且按原快照还原侧表（保留先关临时侧边兜底条目）。
    async fn persist_deletion_intent_with_staged(
        &self,
        id: &str,
        identity: &Value,
        authorization: &HarnessAuthorization,
        closed_side_ids: &[String],
        staged_candidates: &HashSet<StagedBatchKey>,
    ) -> anyhow::Result<Option<crate::input_files::StagedPendingEntry>> {
        let state_dir_prev = self.state_dir.clone();
        let tid_prev = id.to_owned();
        let prev_pending_entry = tokio::task::spawn_blocking(move || {
            read_codex_pending_staged_entry_for_thread(&state_dir_prev, &tid_prev)
        })
        .await
        .map_err(|_| error(503, "无法读取待擦除暂存附件记录，本次未删除。请重试。"))?
        .map_err(|_| {
            error(
                503,
                "无法读取待擦除暂存附件记录，本次未删除。请检查存储后重试。",
            )
        })?;
        let prev_pending_opt = (!prev_pending_entry.affected_ids.is_empty()
            || !prev_pending_entry.batches.is_empty())
        .then_some(prev_pending_entry);
        let has_new_staged = !staged_candidates.is_empty() || !closed_side_ids.is_empty();
        if has_new_staged {
            let state_dir = self.state_dir.clone();
            let tid_rec = id.to_owned();
            let affected = closed_side_ids.to_vec();
            let to_record = staged_candidates.clone();
            tokio::task::spawn_blocking(move || {
                record_codex_pending_staged_batches_with_affected(
                    &state_dir, &tid_rec, &affected, &to_record,
                )
            })
            .await
            .map_err(|_| error(503, "无法保存待擦除暂存附件记录，本次未删除。请重试。"))?
            .map_err(|_| {
                error(
                    503,
                    "无法保存待擦除暂存附件记录，本次未删除。请检查本机存储后重试。",
                )
            })?;
        }
        let mut store = self.store.lock().await;
        // 必须先落盘再发出唯一一次原生删除；磁盘失败属于确定未删除，不能降级成无保护派发。
        if store
            .commit(|data| {
                data.deletions.insert(
                    id.to_owned(),
                    Deletion {
                        state: "pending".into(),
                        device_id: authorization.device.id.clone(),
                        request_id: authorization.request_id.clone(),
                        cleanup_pending: false,
                        attached_to_thread_id: crate::codex_service::attached_parent_id(
                            &identity["thread"],
                        )
                        .map(str::to_owned),
                    },
                );
                Ok(())
            })
            .is_err()
        {
            drop(store);
            if has_new_staged {
                let state_dir = self.state_dir.clone();
                let tid_rm = id.to_owned();
                let prev = prev_pending_opt;
                let _ = tokio::task::spawn_blocking(move || {
                    restore_codex_pending_staged_entry(&state_dir, &tid_rm, prev)
                })
                .await;
            }
            return Err(error(
                503,
                "无法保存删除保护记录，本次未删除。请检查本机存储后重试。",
            ));
        }
        Ok(prev_pending_opt)
    }

    pub(super) async fn delete_thread(
        &self,
        id: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if self.projection.read().await.is_deleted(id) {
            return Ok(self.confirm_thread_deleted(id).await);
        }
        let previous = self.store.lock().await.data.deletions.get(id).cloned();
        if let Some(previous) = previous {
            if previous.state == "deleted" {
                return Ok(self.confirm_thread_deleted(id).await);
            }
            // 清理文件失败后，独立的成功回执可能已落盘；重启后按原设备、请求和摘要恢复，不能再删一次。
            if let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade)
                && let Some(request_id) = previous.request_id.as_ref()
            {
                let confirmed = controller
                    .auth
                    .lock_state()
                    .await
                    .receipts
                    .get(&format!("{}:{request_id}", previous.device_id))
                    .is_some_and(|receipt| receipt_confirms_deletion(receipt, id));
                if confirmed {
                    return Ok(self.confirm_thread_deleted(id).await);
                }
            }
            self.check_deletion_barrier(id).await?;
        }
        // 删除与发送/队列已共用 thread_lock；删除前只读校验，不 resume、不取消任务或抢占其他 writer。
        let identity = self
            .runtime
            .request(
                "thread/read",
                json!({"threadId":id,"includeTurns":false}),
                None,
            )
            .await
            .map_err(delete_preflight_failure)?;
        crate::codex_service::normalize_session_response(&identity)
            .map_err(delete_preflight_failure)?;
        if identity["thread"]["id"] != id {
            return Err(error(409, "删除前原生会话身份不匹配，本次未删除"));
        }
        let status = &identity["thread"]["status"];
        let terminal_failure = {
            let projection = self.projection.read().await;
            terminal_failure_from_projection(&projection, id)
        };
        let status_type = status
            .as_str()
            .or_else(|| status["type"].as_str())
            .unwrap_or("");
        // 用户要求（2026-11-21）：上游或引擎报错后原生状态为 systemError 的会话已不在执行，必须能删除；
        // 与退出判定（codex::native_execution）的“非执行”口径保持一致。
        let terminal_status = matches!(
            status_type,
            "idle" | "notLoaded" | "systemError" | "completed" | "failed" | "interrupted"
        );
        let terminal_failure_status = status_type == "unknown" && terminal_failure;
        if matches!(
            status_type,
            "active" | "inProgress" | "running" | "waiting" | "unknown"
        ) {
            if !terminal_failure_status {
                return Err(error(
                    409,
                    "会话仍在执行或执行状态未确认，本次未删除。请先停止任务并确认结束。",
                ));
            }
        }
        if !terminal_status && !terminal_failure_status {
            return Err(error(
                409,
                "会话执行状态未确认，本次未删除。请先重新读取并确认结束。",
            ));
        }
        {
            let projection = self.projection.read().await;
            if projection.active.contains_key(id)
                || projection.compactions.contains_key(id)
                || !projection.requests_for(id).is_empty()
            {
                return Err(error(
                    409,
                    "会话仍有执行、压缩或待处理交互，本次未删除。请先处理并确认结束。",
                ));
            }
            // 用户要求所有关联侧边均不在执行中才允许删除；任一活动侧边都使用指定提示。
            if projection
                .sides
                .threads
                .keys()
                .any(|side_id| side_executing(&projection, id, side_id))
            {
                return Err(error(409, "侧边会话执行中，无法删除"));
            }
        }
        let descendants = self
            .persistent_descendants(id)
            .await
            .map_err(delete_preflight_failure)?;
        for (child, parent) in &descendants {
            self.preflight_persistent_child(child, parent).await?;
        }
        // 持有全部后代写锁直至父删除完成；锁内再预检，不能让后代在预检后开始新任务。
        let mut ordered = descendants.clone();
        ordered.sort();
        let mut child_locks = Vec::new();
        for (child, _) in &ordered {
            child_locks.push(
                crate::keyed_locks::keyed_lock(&self.locks, child)
                    .await
                    .lock_owned()
                    .await,
            );
        }
        for (child, parent) in &descendants {
            self.preflight_persistent_child(child, parent).await?;
        }
        let staged_context = {
            let store = self.store.lock().await;
            if let Some(deletion) = store.data.deletions.get(id) {
                if deletion.state == "deleted" {
                    return Ok(deletion_result(id, deletion.cleanup_pending));
                }
                return Err(error(
                    409,
                    "此会话有尚未确认的删除，本次未重复删除，请核对原回执。",
                ));
            }
            // 用户要求取回草稿不锁住会话删除；未知编辑和在途发送仍须核对。
            if store
                .data
                .queues
                .get(id)
                .is_some_and(|queue| super::store::has_unconfirmed_message(queue))
                || store.data.has_unconfirmed_edit(id)
            {
                return Err(error(
                    409,
                    "会话仍有待核对的发送或编辑，本次未删除。请先核对原操作。",
                ));
            }
            drop(store);
            for (child, _) in &descendants {
                // 原生 attached 后代必须子级优先删除；每个子删除仍独立保存未知结果保护，失败不派发父删除。
                Box::pin(self.delete_thread(child, authorization))
                    .await
                    .map_err(|failure| {
                        error(503, &format!("删除持久侧边失败，主会话未删除：{failure}"))
                    })?;
            }
            // 在关闭临时侧边与发出原生删除前提取本会话及待关闭临时侧边的暂存附件候选集；
            // 关闭空闲临时侧边后，先持久化待擦除侧表（失败立即中止删除），再落盘删除意图。
            let (closed_side_ids, staged_candidates) = self
                .collect_staged_candidates_for_deletion(id, Some(&identity))
                .await;
            // 仅关闭已经确认空闲的侧边，避免主会话删除后留下孤立正文；执行中侧边已在预检和锁内复查拦截。
            self.close_sides_for_deletion(id, authorization).await?;
            let prev_pending_opt = self
                .persist_deletion_intent_with_staged(
                    id,
                    &identity,
                    authorization,
                    &closed_side_ids,
                    &staged_candidates,
                )
                .await?;
            (closed_side_ids, staged_candidates, prev_pending_opt)
        };
        let (closed_side_ids, staged_candidates, prev_pending_opt) = staged_context;
        let response = self
            .runtime
            .request("thread/delete", json!({"threadId":id}), Some(authorization))
            .await;
        let failure = match response {
            // 当前原生协议以空对象确认完成；未知结构不能被误认成完整删除成功。
            Ok(response) if response.as_object().is_some_and(serde_json::Map::is_empty) => {
                return Ok(self
                    .confirm_thread_deleted_with_staged(id, &closed_side_ids, &staged_candidates)
                    .await);
            }
            Ok(_) => ApiError::new(503, "原生删除回执格式无效")
                .with_outcome_unknown(true)
                .into(),
            Err(failure) => delete_failure(id, failure),
        };
        // 原生删除通知可能早于 RPC 错误：根会话已删除的事实不回退，但不承诺全部后代也删除成功。
        if self.projection.read().await.is_deleted(id) {
            let mut result = self
                .confirm_thread_deleted_with_staged(id, &closed_side_ids, &staged_candidates)
                .await;
            result["status"] = json!("partial");
            result["message"] =
                json!("本会话已永久删除，子会话或列表清理结果尚未全部确认，请在原生客户端核对。");
            return Ok(result);
        }
        let rejected = failure
            .downcast_ref::<ApiError>()
            .is_some_and(|failure| !failure.outcome_unknown);
        let mut store = self.store.lock().await;
        if let Some(deletion) = store
            .data
            .deletions
            .get(id)
            .filter(|deletion| deletion.state == "deleted")
        {
            return Ok(deletion_result(id, deletion.cleanup_pending));
        }
        let saved = store.commit(|data| {
            if rejected {
                data.deletions.remove(id);
            } else if let Some(deletion) = data.deletions.get_mut(id) {
                deletion.state = "unknown".into();
            }
            Ok(())
        });
        if rejected {
            let state_dir = self.state_dir.clone();
            let tid_rm = id.to_owned();
            let prev = prev_pending_opt;
            let _ = tokio::task::spawn_blocking(move || {
                restore_codex_pending_staged_entry(&state_dir, &tid_rm, prev)
            })
            .await;
        }
        if saved.is_err() {
            // 原意图已经落盘，更新失败仍保留保护；不能因内存放行使重启前后允许的操作不同。
            if let Some(deletion) = store.data.deletions.get_mut(id) {
                deletion.state = "unknown".into();
            }
            store.publish_snapshot();
            return Err(ApiError::new(
                503,
                format!("删除状态保存失败，原回执保护已保留：{failure}"),
            )
            .with_outcome_unknown(true)
            .into());
        }
        Err(failure)
    }

    pub(super) async fn confirm_thread_deleted(&self, id: &str) -> Value {
        let (closed_side_ids, candidates) =
            self.collect_staged_candidates_for_deletion(id, None).await;
        self.confirm_thread_deleted_with_staged(id, &closed_side_ids, &candidates)
            .await
    }

    async fn confirm_thread_deleted_with_staged(
        &self,
        id: &str,
        closed_side_ids: &[String],
        staged_candidates: &HashSet<StagedBatchKey>,
    ) -> Value {
        // 先登记删除事实，阻止迟到状态恢复已删除会话；不持有 thread_lock，避免事件接收与 RPC 互相等待。
        self.projection.write().await.forget_deleted_thread(id);
        self.loaded.lock().await.remove(id);
        self.idle_reclaim.lock().await.remove_main(id);
        self.queue_recovery_after.lock().await.remove(id);
        self.runtime.invalidate_read(id).await;
        self.runtime.invalidate_read("thread/list").await;
        self.runtime.invalidate_read("thread/loaded/list").await;
        let event = json!({"method":"thread/deleted","params":{"threadId":id}});
        self.catalog.observe(&event).await;
        let mut store = self.store.lock().await;
        let mut cleanup_pending = store
            .commit(|data| {
                data.forget_deleted_thread(id);
                Ok(())
            })
            .is_err();
        if cleanup_pending {
            // 原生已确认删除不能因本地文件失败降级为未知；内存仍清理并保留 tombstone，响应明确提示部分清理失败。
            store.data.forget_deleted_thread(id);
            store.data.deletions.get_mut(id).unwrap().cleanup_pending = true;
            store.publish_snapshot();
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.delete_cleanup_failed",
                json!({"threadId":id}),
            );
        }
        drop(store);
        self.projection.write().await.push(event);
        if !cleanup_pending
            && let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade)
        {
            let mut merged_candidates = staged_candidates.clone();
            let mut excluded: HashSet<String> = closed_side_ids.iter().cloned().collect();
            excluded.insert(id.to_owned());
            let state_dir = self.state_dir.clone();
            let tid_read = id.to_owned();
            let pending_read = tokio::task::spawn_blocking(move || {
                read_codex_pending_staged_entry_for_thread(&state_dir, &tid_read)
            })
            .await;
            let mut staged_purge_pending = false;
            match pending_read {
                Ok(Ok(entry)) => {
                    excluded.extend(entry.affected_ids);
                    merged_candidates.extend(entry.batches);
                }
                Ok(Err(code)) => {
                    staged_purge_pending = true;
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "harness.staged_purge_skipped",
                        json!({ "backend": "codex", "code": code }),
                    );
                }
                Err(_) => {
                    staged_purge_pending = true;
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "harness.staged_purge_skipped",
                        json!({ "backend": "codex", "code": "codex_pending_staged_panicked" }),
                    );
                }
            }
            if !staged_purge_pending {
                match purge_deleted_session_staged_batches(
                    &controller,
                    &excluded,
                    None,
                    &merged_candidates,
                )
                .await
                {
                    Ok(_) => {
                        let state_dir = self.state_dir.clone();
                        let tid_rm = id.to_owned();
                        if tokio::task::spawn_blocking(move || {
                            remove_codex_pending_staged_batches(&state_dir, &tid_rm)
                        })
                        .await
                        .map_or(true, |res| res.is_err())
                        {
                            staged_purge_pending = true;
                            let _ = crate::diagnostic_log::append_diagnostic_log(
                                "harness.staged_purge_skipped",
                                json!({ "backend": "codex", "code": "codex_pending_staged_remove_failed" }),
                            );
                        }
                    }
                    Err(code) => {
                        staged_purge_pending = true;
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "harness.staged_purge_skipped",
                            json!({ "backend": "codex", "code": code }),
                        );
                    }
                }
            }
            // 暂存侧表读取、物理擦除或侧表清除任一失败时必须标为 `cleanup_pending = true` 并落盘，
            // 响应返回 `status: "partial"` 且允许调用方后续经 `recover_delete_receipt` 重入补清缓存与侧边定时消息。
            if staged_purge_pending {
                cleanup_pending = true;
                let mut store = self.store.lock().await;
                if store
                    .commit(|data| {
                        if let Some(deletion) = data.deletions.get_mut(id) {
                            deletion.cleanup_pending = true;
                        }
                        Ok(())
                    })
                    .is_err()
                {
                    if let Some(deletion) = store.data.deletions.get_mut(id) {
                        deletion.cleanup_pending = true;
                    }
                    store.publish_snapshot();
                }
            }
        }
        deletion_result(id, cleanup_pending)
    }

    pub async fn recover_delete_receipt(&self, receipt: &Receipt, value: Value) -> Value {
        // 用户拍板（R26-Q2）：与 Claude/Antigravity 对齐，已完成永久删除回执无锁短路，
        // 只读恢复期间使用无锁快照与 try_lock 避免阻塞只读 GET；保留 Codex 既有 payload_hash 契约。
        if crate::session_deletion::is_permanently_deleted_completed_receipt(receipt, &value) {
            return value;
        }
        // 只用同一会话、设备、原请求和删除摘要对应的原生确认恢复回执；会话读不到不能证明删除成功。
        if !matches!(receipt.state.as_str(), "pending" | "unknown" | "completed") {
            return value;
        }
        let snapshot = self.store_read();
        for (id, deletion) in &snapshot.0.deletions {
            if deletion.device_id == receipt.device_id
                && deletion.request_id.as_deref() == Some(&receipt.request_id)
                && receipt.payload_hash
                    == elves_core::sha256_hex(&json!(["deleteThread", {"threadId":id}]).to_string())
            {
                if deletion.state == "deleted" && deletion.cleanup_pending {
                    let id = id.clone();
                    drop(snapshot);
                    let lock = crate::keyed_locks::keyed_lock(&self.locks, &id).await;
                    if let Ok(_serial) = lock.try_lock() {
                        let result = self.confirm_thread_deleted(&id).await;
                        return json!({"requestId":receipt.request_id,"state":"completed","result":result});
                    }
                    if receipt.state != "completed" {
                        return json!({"requestId":receipt.request_id,"state":"completed",
                            "result":deletion_result(&id, true)});
                    }
                    return value;
                }
                if receipt_confirms_deletion(receipt, id) && deletion.state != "deleted" {
                    let id = id.clone();
                    drop(snapshot);
                    let lock = crate::keyed_locks::keyed_lock(&self.locks, &id).await;
                    let Ok(_serial) = lock.try_lock() else {
                        return value;
                    };
                    let result = self.confirm_thread_deleted(&id).await;
                    return json!({"requestId":receipt.request_id,"state":"completed","result":result});
                }
                if deletion.state == "deleted" && receipt.state != "completed" {
                    return json!({"requestId":receipt.request_id,"state":"completed",
                        "result":deletion_result(id, deletion.cleanup_pending)});
                }
                break;
            }
        }
        value
    }
}

fn receipt_confirms_deletion(receipt: &Receipt, id: &str) -> bool {
    let value = super::super::receipt_value(receipt);
    let result = &value["result"];
    receipt.state == "completed"
        && receipt.payload_hash
            == elves_core::sha256_hex(&json!(["deleteThread", {"threadId":id}]).to_string())
        && result["ok"] == true
        && result["deleted"] == true
        && result["threadId"] == id
        && result["outcomeUnknown"] != true
}

impl Data {
    fn forget_deleted_thread(&mut self, id: &str) {
        self.compaction_details.remove(id);
        self.goal_completions.remove(id);
        self.generation_timings.remove(id);
        self.compaction_model_restores.remove(id);
        self.queues.remove(id);
        self.edits.retain(|_, edit| edit.thread_id != id);
        self.thread_pins.remove(id);
        self.manual_unread_threads.remove(id);
        self.settings.remove(id);
        self.fork_sources.remove(id);
        self.persistent_sides.remove(id);
        self.thread_devices.remove(id);
        self.queue_gates.remove(id);
        let prefix = format!("{id}:");
        self.sent.retain(|key, _| !key.starts_with(&prefix));
        self.sent_hashes.retain(|key, _| !key.starts_with(&prefix));
        self.answered_questions
            .retain(|key, _| !key.starts_with(&prefix));
        let deletion = self.deletions.entry(id.to_owned()).or_insert(Deletion {
            state: "deleted".into(),
            device_id: String::new(),
            request_id: None,
            cleanup_pending: false,
            attached_to_thread_id: None,
        });
        deletion.state = "deleted".into();
        deletion.cleanup_pending = false;
    }
}

fn deletion_result(id: &str, cleanup_pending: bool) -> Value {
    let mut result = json!({"ok":true,"threadId":id,"deleted":true,
        "status":if cleanup_pending {"partial"} else {"local_deleted"}});
    if cleanup_pending {
        result["message"] =
            json!("会话已永久删除，部分本地状态清理未保存。请检查本机存储；无需再次删除。");
    }
    result
}

pub(super) fn delete_preflight_failure(failure: anyhow::Error) -> anyhow::Error {
    let message = format!("删除前校验失败，本次未删除：{failure}");
    failure
        .downcast_ref::<ApiError>()
        .map_or_else(
            || ApiError::new(503, message.clone()),
            |err| {
                err.with_message(message.clone())
                    .with_outcome_unknown(false)
            },
        )
        .into()
}

fn delete_failure(id: &str, failure: anyhow::Error) -> anyhow::Error {
    if failure
        .downcast_ref::<super::runtime::UnsupportedMethod>()
        .is_some()
    {
        return error(
            409,
            "当前 Codex 引擎不支持永久删除，本次未删除。请更新 Codex 后重试。",
        );
    }
    if let Some(api) = failure.downcast_ref::<ApiError>() {
        if !api.outcome_unknown
            && api.status_code() == 409
            && api.message == format!("Codex 操作失败：thread {id} already has an active writer")
        {
            // 用户要求占用提示简洁；仅映射目标会话已确认的写入锁拒绝，不扩展到后代删除或未知结果。
            return error(409, "该会话由其他 Codex 持有，当前无法删除。");
        }
        if (api.is_device_auth() || api.is_backend_auth_required() || api.status_code() == 403)
            && !api.outcome_unknown
        {
            return failure;
        }
    }
    // 后代删除或引擎内部错误可能发生于部分写入之后，不能将所有 -32600 当作完整删除前拒绝。
    ApiError::new(503, failure.to_string())
        .with_outcome_unknown(true)
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_failed_projection_can_override_unknown_delete_status() {
        let mut projection = super::super::projection::Projection::default();
        projection.threads.insert(
            "thread".into(),
            json!({
                "status":{"type":"unknown"},
                "lastTurnOutcome":{"status":"failed","kind":"failed"}
            }),
        );
        assert!(terminal_failure_from_projection(&projection, "thread"));

        projection.active.insert("thread".into(), "turn".into());
        assert!(!terminal_failure_from_projection(&projection, "thread"));
    }

    #[test]
    fn completed_or_unknown_outcomes_do_not_override_unknown_delete_status() {
        let mut projection = super::super::projection::Projection::default();
        projection.threads.insert(
            "thread".into(),
            json!({"status":{"type":"unknown"},"lastTurnOutcome":{"status":"completed"}}),
        );
        assert!(!terminal_failure_from_projection(&projection, "thread"));
    }

    #[tokio::test]
    async fn codex_confirm_deleted_purges_staged_attachments_respecting_shared_rollout() {
        let dir = tempfile::tempdir().unwrap();
        let sessions_dir = crate::input_files::write_isolated_codex_home_for_test(dir.path());
        let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let codex = controller.engines.codex().clone();

        let png = crate::tests::encode_solid_rgb_png(32, 32);
        let (shared_key, batch_dir, img_path) = crate::input_files::stage_file_batch_for_test(
            dir.path(),
            "codex-dev",
            "codex-del.png",
            &png,
        );
        let (only_a_key, only_a_dir, file_a_path) = crate::input_files::stage_file_batch_for_test(
            dir.path(),
            "codex-dev-file",
            "only-a.txt",
            b"codex-file-attachment",
        );

        let tid_a = uuid::Uuid::new_v4().to_string();
        let tid_b = uuid::Uuid::new_v4().to_string();
        let rollout_a = sessions_dir.join(format!("rollout-2026-12-30-{tid_a}.jsonl"));
        let rollout_b = sessions_dir.join(format!("rollout-2026-12-30-{tid_b}.jsonl"));
        let line_shared = json!({
            "type": "event_msg",
            "payload": { "type": "localImage", "path": img_path.to_string_lossy() }
        })
        .to_string();
        let line_only_a = json!({
            "type": "event_msg",
            "payload": { "text": crate::input_files::format_bridged_paths_text("附件", &[file_a_path.to_string_lossy().into_owned()]) }
        })
        .to_string();
        std::fs::write(&rollout_a, format!("{line_shared}\n{line_only_a}\n")).unwrap();
        std::fs::write(&rollout_b, format!("{line_shared}\n")).unwrap();

        let reg_id = controller
            .workspace
            .register_image_for_test(img_path.clone());
        controller.workspace.store_staged_image_preview(
            [9u8; 32],
            img_path.clone(),
            Some(crate::LoadedImage {
                bytes: vec![9, 8, 7],
                mime: "image/webp",
            }),
        );

        // 1) 模拟 delete_thread 派发原生 thread/delete 前先持久化待擦除批次，且原生已先删除磁盘 rollout_a：
        let (_, cands_a) = codex
            .collect_staged_candidates_for_deletion(&tid_a, None)
            .await;
        assert!(cands_a.contains(&shared_key));
        assert!(cands_a.contains(&only_a_key));
        record_codex_pending_staged_batches(dir.path(), &tid_a, &cands_a).unwrap();
        std::fs::remove_file(&rollout_a).unwrap();

        let res_a = codex.confirm_thread_deleted(&tid_a).await;
        assert_eq!(res_a["deleted"], true);
        assert!(
            !only_a_dir.exists(),
            "原生删掉 rollout_a 后，持久化的 A 独享文件附件批次仍必须被物理擦除"
        );
        assert!(batch_dir.exists(), "分支会话 B 仍在引用时不得误删暂存批次");
        assert!(controller.workspace.registered_image(&reg_id).is_some());

        // 2) 再模拟原生先删掉 rollout_b 后经恢复/确认删除 B：最后一个引用消失后磁盘批次、缓存与侧表同步清空。
        let (_, cands_b) = codex
            .collect_staged_candidates_for_deletion(&tid_b, None)
            .await;
        record_codex_pending_staged_batches(dir.path(), &tid_b, &cands_b).unwrap();
        std::fs::remove_file(&rollout_b).unwrap();

        let res_b = codex.confirm_thread_deleted(&tid_b).await;
        assert_eq!(res_b["deleted"], true);
        assert!(
            !batch_dir.exists(),
            "最后一个共享 Codex 会话删除后必须擦除批次"
        );
        assert!(controller.workspace.registered_image(&reg_id).is_none());
        assert_eq!(controller.workspace.image_preview_stats_for_test().0, 0);
        assert!(
            read_codex_pending_staged_batches_for_thread(dir.path(), &tid_b)
                .unwrap()
                .is_empty(),
            "Codex 擦除完成后侧表条目必须移除"
        );
    }

    #[tokio::test]
    async fn codex_expired_unclosed_side_staged_batch_protected_from_orphan_sweep() {
        let dir = tempfile::tempdir().unwrap();
        let _sessions = crate::input_files::write_isolated_codex_home_for_test(dir.path());
        let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let codex = controller.engines.codex().clone();

        let png = crate::tests::encode_solid_rgb_png(16, 16);
        let (_, batch_dir, img_path) = crate::input_files::stage_file_batch_for_test(
            dir.path(),
            "codex-exp-side",
            "exp-side.png",
            &png,
        );
        let mut side = super::super::sides::SideThread::for_test_delta("side-exp-1");
        side.turns.push(json!({
            "id": "t-side-1",
            "status": "completed",
            "items": [{
                "id": "u-side-1",
                "type": "userMessage",
                "content": [{ "type": "localImage", "path": img_path.to_string_lossy() }]
            }]
        }));
        side.expire();
        assert!(side.expired && !side.closed);
        codex
            .projection
            .write()
            .await
            .sides
            .threads
            .insert("side-exp-1".into(), side);

        let fake_now = std::time::SystemTime::now() + std::time::Duration::from_secs(48 * 3600);
        let report = crate::input_files::sweep_expired_orphan_staged_batches(
            &controller,
            std::time::Duration::from_secs(24 * 3600),
            fake_now,
        )
        .await;
        assert!(report.aborted_reason.is_none());
        assert!(
            batch_dir.exists(),
            "过期未关闭临时侧边（side.expired && !side.closed）保留正文期间，其暂存批次不得被孤儿清扫误删"
        );
    }

    #[tokio::test]
    async fn codex_closed_temp_side_and_recovery_with_side_scheduled_msg_purge_staged() {
        let (dir, auth) = crate::tests::harness_fixture().await;
        let _sessions = crate::input_files::write_isolated_codex_home_for_test(dir.path());
        let controller = auth.controller.clone();
        let codex = controller.engines.codex().clone();

        let png = crate::tests::encode_solid_rgb_png(16, 16);
        let (_, side_live_batch_dir, side_live_img) = crate::input_files::stage_file_batch_for_test(
            dir.path(),
            "codex-side-live",
            "side-live.png",
            &png,
        );
        let (_, side_exp_batch_dir, side_exp_img) = crate::input_files::stage_file_batch_for_test(
            dir.path(),
            "codex-side-exp",
            "side-exp.png",
            &png,
        );
        let (sched_side_key, sched_side_dir, sched_side_img) =
            crate::input_files::stage_file_batch_for_test(
                dir.path(),
                "codex-side-sched",
                "side-sched.png",
                &png,
            );

        // 1) 场景 A1：经真实 `closeSideThread`（`CommandAction::CloseSideThread`）关闭非过期临时侧边；
        //    mock Codex 收到 `thread/unsubscribe` 会先推 `thread/closed` 事件清空侧边内存再返回 `unsubscribed`，
        //    验证提前采集候选能彻底防住竞态，关闭后立即擦除独享批次与内存双缓存。
        let created_main = controller
            .call_authorized(
                "create",
                json!({"projectId": "project-a", "prompt": "主会话"}),
                &auth,
            )
            .await
            .unwrap();
        let main_id = created_main["threadId"].as_str().unwrap().to_owned();
        codex
            .seed_test_history(json!({"threadId": main_id, "finish": true}))
            .await
            .unwrap();
        let created_side = controller
            .call_authorized("createSideThread", json!({"threadId": main_id}), &auth)
            .await
            .unwrap();
        let side_live = created_side["threadId"].as_str().unwrap().to_owned();
        {
            let mut proj = codex.projection.write().await;
            proj.sides
                .threads
                .get_mut(&side_live)
                .unwrap()
                .turns
                .push(json!({
                    "id": "t-live-img",
                    "status": "completed",
                    "items": [{
                        "id": "u-live-img",
                        "type": "userMessage",
                        "content": [{ "type": "localImage", "path": side_live_img.to_string_lossy() }]
                    }]
                }));
        }
        let reg_id = controller
            .workspace
            .register_image_for_test(side_live_img.clone());
        controller.workspace.store_staged_image_preview(
            [0x77u8; 32],
            side_live_img,
            Some(crate::LoadedImage {
                bytes: vec![7, 7],
                mime: "image/webp",
            }),
        );
        let closed_live = controller
            .call_authorized(
                "closeSideThread",
                json!({"threadId": side_live, "parentThreadId": main_id}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(closed_live["closed"], true);
        assert!(
            !side_live_batch_dir.exists(),
            "真实 closeSideThread 面对 thread/closed 先达竞态仍须物理擦除临时侧边暂存批次"
        );
        assert!(controller.workspace.registered_image(&reg_id).is_none());
        assert_eq!(controller.workspace.image_preview_stats_for_test().0, 0);

        // 2) 场景 A2：已过期未关临时侧边经真实 `side_command(CloseSideThread)` 关闭，立即擦除批次。
        let side_exp = uuid::Uuid::new_v4().to_string();
        let mut s_exp = super::super::sides::SideThread::for_test_delta(&side_exp);
        s_exp.parent = main_id.clone();
        s_exp.turns.push(json!({
            "id": "t-exp-img",
            "status": "completed",
            "items": [{
                "id": "u-exp-img",
                "type": "userMessage",
                "content": [{ "type": "localImage", "path": side_exp_img.to_string_lossy() }]
            }]
        }));
        s_exp.expire();
        codex
            .projection
            .write()
            .await
            .sides
            .threads
            .insert(side_exp.clone(), s_exp);
        let closed_exp = codex
            .side_command(
                elves_protocol_types::action::CommandAction::CloseSideThread,
                &json!({"threadId": side_exp, "parentThreadId": main_id}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(closed_exp["closed"], true);
        assert!(
            !side_exp_batch_dir.exists(),
            "已过期临时侧边经 CloseSideThread 关闭后必须立即擦除暂存批次"
        );

        // 3) 场景 B：带侧边定时消息的主会话删除在首次 confirm_thread_deleted 遇暂态故障时须置
        //    cleanup_pending = true（status = partial），故障恢复后经真实 recover_delete_receipt
        //    重入补清完成，彻底删除侧边定时消息与暂存批次并清空侧表。
        let rec_main_id = uuid::Uuid::new_v4().to_string();
        let side_with_sched = uuid::Uuid::new_v4().to_string();
        let sched_msg_id = uuid::Uuid::new_v4().to_string();
        let sched_json = json!({
            "revision": 1,
            "messages": [{
                "id": sched_msg_id,
                "threadId": side_with_sched,
                "deviceId": "codex-side-sched",
                "keyId": "k1",
                "status": "scheduled",
                "sendAtMs": elves_core::now_ms() + 3_600_000,
                "createdAtMs": elves_core::now_ms(),
                "updatedAtMs": elves_core::now_ms(),
                "payload": {
                    "prompt": "侧边定时图",
                    "images": [{ "localPath": sched_side_img.to_string_lossy() }]
                }
            }]
        });
        let sched_file = dir.path().join("harness-scheduled-messages.json");
        std::fs::write(&sched_file, serde_json::to_vec(&sched_json).unwrap()).unwrap();

        let reloaded = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let reloaded_codex = reloaded.engines.codex().clone();
        assert_eq!(
            reloaded
                .engines
                .scheduled_messages()
                .snapshot(&side_with_sched)
                .await
                .unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let req_id = "req-codex-rec-1".to_owned();
        {
            let mut store = reloaded_codex.store.lock().await;
            store
                .commit(|data| {
                    data.deletions.insert(
                        rec_main_id.clone(),
                        Deletion {
                            state: "unknown".into(),
                            device_id: "dev-rec".into(),
                            request_id: Some(req_id.clone()),
                            cleanup_pending: false,
                            attached_to_thread_id: None,
                        },
                    );
                    Ok(())
                })
                .unwrap();
        }
        record_codex_pending_staged_batches_with_affected(
            dir.path(),
            &rec_main_id,
            std::slice::from_ref(&side_with_sched),
            &HashSet::from([sched_side_key.clone()]),
        )
        .unwrap();

        // 先制造暂态数据源故障（无关 AGY 旧目录置为文件），确认 confirm_thread_deleted 返 partial + cleanup_pending=true。
        let agy_blocker = dir.path().join("antigravity-session-turns");
        std::fs::write(&agy_blocker, b"blocker").unwrap();
        let partial_res = reloaded_codex.confirm_thread_deleted(&rec_main_id).await;
        assert_eq!(partial_res["status"], "partial");
        assert!(partial_res["message"].is_string());
        assert!(
            reloaded_codex.store_read().0.deletions[&rec_main_id].cleanup_pending,
            "暂态 purge 失败必须持久化 cleanup_pending=true 以便 recover_delete_receipt 重入"
        );
        assert!(sched_side_dir.exists());
        assert!(
            read_codex_pending_staged_batches_for_thread(dir.path(), &rec_main_id)
                .unwrap()
                .contains(&sched_side_key)
        );
        std::fs::remove_file(&agy_blocker).unwrap();

        // 故障解除后经真实 `recover_delete_receipt` 重入补清：须恢复 local_deleted、删净定时消息、批次与侧表。
        let payload_hash =
            elves_core::sha256_hex(&json!(["deleteThread", {"threadId": rec_main_id}]).to_string());
        let receipt = Receipt {
            request_id: req_id.clone(),
            device_id: "dev-rec".into(),
            payload_hash,
            state: "completed".into(),
            result: Some(partial_res.clone()),
            created_at_ms: 1,
            compacted: false,
        };
        let recovered = reloaded_codex
            .recover_delete_receipt(
                &receipt,
                json!({"requestId": req_id, "state": "completed", "result": partial_res}),
            )
            .await;
        assert_eq!(recovered["result"]["deleted"], true);
        assert_eq!(recovered["result"]["status"], "local_deleted");
        assert!(recovered["result"]["message"].is_null());
        assert!(!reloaded_codex.store_read().0.deletions[&rec_main_id].cleanup_pending);
        assert!(
            !sched_side_dir.exists(),
            "recover_delete_receipt 恢复完整 excluded 后必须擦除侧边定时消息暂存批次"
        );
        assert!(
            read_codex_pending_staged_batches_for_thread(dir.path(), &rec_main_id)
                .unwrap()
                .is_empty(),
            "补清成功后必须移除 Codex 待擦除侧表记录"
        );
        // 显式核实侧边定时消息已在内存与磁盘双层彻底移除（防止仅靠 exclude_ids 跳过导致假绿）。
        assert!(
            reloaded
                .engines
                .scheduled_messages()
                .snapshot(&side_with_sched)
                .await
                .unwrap()["messages"]
                .as_array()
                .unwrap()
                .is_empty(),
            "侧边定时消息必须在 ScheduledMessages 内存中彻底清除"
        );
        let sched_disk = std::fs::read_to_string(&sched_file).unwrap_or_default();
        assert!(
            !sched_disk.contains(&side_with_sched) && !sched_disk.contains(&sched_msg_id),
            "侧边定时消息必须在 harness-scheduled-messages.json 磁盘文件中彻底清除"
        );
    }
}
