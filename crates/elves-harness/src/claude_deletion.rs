use std::collections::HashSet;

use super::*;
use crate::input_files::{
    StagedBatchKey, collect_active_map_staged_batches,
    collect_referenced_staged_batches_from_value, collect_session_disk_staged_candidates,
    purge_deleted_session_staged_batches_with_opt_controller,
    read_claude_pending_staged_entry_for_thread, record_claude_pending_staged_batches,
    remove_claude_pending_staged_batches, remove_non_link_file_in_dir,
};
use crate::session_deletion::{self as permanent, Record};

fn collect_claude_conversation_memory_batches(
    state_dir: &Path,
    c: &Conversation,
    out: &mut HashSet<StagedBatchKey>,
) {
    // OPT-058 MUST-1：优先并入持久化的会话级 `staged_batches`（冷会话重启后零唤醒 TurnSlot 仍可保护与擦除）。
    out.extend(c.staged_batches.iter().cloned());
    // 严格使用 `loaded_arc()` 只读内存已加载轮次，绝不调用 `c.turns.iter()` 唤醒冷会话 `TurnSlot`。
    if let Some(turns) = c.turns.loaded_arc() {
        for turn in turns.iter() {
            collect_referenced_staged_batches_from_value(state_dir, turn.as_ref(), out);
        }
    }
    if (!c.remote_queue.messages.is_empty()
        || !c.remote_queue.edits.is_empty()
        || !c.remote_queue.pending_steerings.is_empty())
        && let Ok(queue_val) = serde_json::to_value(&c.remote_queue)
    {
        collect_referenced_staged_batches_from_value(state_dir, &queue_val, out);
    }
    for queued in &c.queued_messages {
        collect_referenced_staged_batches_from_value(state_dir, queued, out);
    }
}

impl Claude {
    /// 只读采集当前所有存活 Claude 会话在内存中的暂存批次引用，并返回所有已删除会话 ID 集合；
    /// 全程使用无锁发布快照与 `loaded_arc()`，绝不唤醒冷会话 `TurnSlot`。
    pub(crate) fn collect_active_staged_batches(
        &self,
        excluded_ids: &HashSet<String>,
        out: &mut HashSet<StagedBatchKey>,
    ) -> HashSet<String> {
        let snap = self.saved.read_snapshot();
        collect_active_map_staged_batches(
            snap.iter(),
            excluded_ids,
            |conv| conv.deleted,
            |conv, acc| collect_claude_conversation_memory_batches(&self.directory, conv, acc),
            out,
        )
    }

    #[cfg(test)]
    pub(crate) fn turn_cache_loaded_sessions_for_test(&self) -> usize {
        self.turn_cache.stats().loaded_sessions
    }

    async fn collect_candidates_for_ids(
        &self,
        ids: &[String],
    ) -> Result<HashSet<StagedBatchKey>, &'static str> {
        let mut candidates = HashSet::new();
        {
            let saved = self.saved.lock().await;
            for id in ids {
                if let Some(conv) = saved.conversations.get(id) {
                    collect_claude_conversation_memory_batches(
                        &self.directory,
                        conv,
                        &mut candidates,
                    );
                }
            }
        }
        let disk_found = collect_session_disk_staged_candidates(
            self.directory.clone(),
            "claude-session-turns",
            ids,
        )
        .await?;
        candidates.extend(disk_found);
        Ok(candidates)
    }

    async fn purge_staged_for_deleted_ids(
        &self,
        thread_id: &str,
        ids: &[String],
        candidates: &HashSet<StagedBatchKey>,
    ) -> bool {
        let state_dir = self.directory.clone();
        let tid_read = thread_id.to_owned();
        let entry = match tokio::task::spawn_blocking(move || {
            read_claude_pending_staged_entry_for_thread(&state_dir, &tid_read)
        })
        .await
        {
            Ok(Ok(entry)) => entry,
            _ => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.staged_purge_skipped",
                    json!({ "backend": "claude", "code": "claude_pending_staged_unreadable" }),
                );
                return false;
            }
        };
        let mut all_ids_set: HashSet<String> = ids.iter().cloned().collect();
        all_ids_set.insert(thread_id.to_owned());
        all_ids_set.extend(entry.affected_ids);
        let all_ids: Vec<String> = all_ids_set.into_iter().collect();
        let mut merged_candidates = candidates.clone();
        merged_candidates.extend(entry.batches);
        match purge_deleted_session_staged_batches_with_opt_controller(
            self.controller.get().and_then(Weak::upgrade),
            &self.directory,
            &all_ids,
            None,
            &merged_candidates,
            |excluded, out| self.collect_active_staged_batches(excluded, out),
        )
        .await
        {
            Ok(_) => {
                let state_dir = self.directory.clone();
                let tid_rm = thread_id.to_owned();
                let removed = tokio::task::spawn_blocking(move || {
                    remove_claude_pending_staged_batches(&state_dir, &tid_rm)
                })
                .await
                .is_ok_and(|res| res.is_ok());
                if !removed {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "harness.staged_purge_skipped",
                        json!({ "backend": "claude", "code": "claude_pending_staged_remove_failed" }),
                    );
                }
                removed
            }
            Err(code) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.staged_purge_skipped",
                    json!({ "backend": "claude", "code": code }),
                );
                false
            }
        }
    }
    pub(super) async fn check_permanent_deletion(&self, id: &str) -> anyhow::Result<()> {
        // 已读、置顶和命名属于高频元数据操作；只读取身份，不能为了删除保护复制整份正文。
        let saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get(id)
            .filter(|c| !c.deleted)
            .ok_or_else(|| error(404, "Claude 会话不存在或已删除"))?;
        self.deletions
            .check_conversation_barriers(&c.config.instance_id(), &c.native_id, &[])
    }

    async fn deletion_plan(&self, c: &Conversation) -> anyhow::Result<Value> {
        let reply = if c.config.is_local() {
            let sid = c.native_id.clone();
            tokio::task::spawn_blocking(move || permanent::claude::prepare(&sid))
                .await
                .map_err(|e| error(503, &format!("无法准备原生会话删除，本次未删除：{e:#}")))?
        } else {
            permanent::wsl(
                &c.config.distribution,
                &c.config.user,
                json!({"backend":"claude","action":"prepare","nativeId":c.native_id}),
            )
            .await
            .map_err(|e| error(503, &format!("无法准备原生会话删除，本次未删除：{e:#}")))?
        };
        permanent::checked(reply)
    }

    fn deletion_idle(c: &Conversation) -> anyhow::Result<()> {
        if c.active()
            || crate::queue_input::has_unconfirmed_message_state(
                c.remote_queue.messages.iter().map(|m| m.state.as_str()),
            )
            || Self::has_pending_native_control(c)
            || c.native_control["settings"]["changes"]
                .as_object()
                .is_some_and(|changes| {
                    changes.values().any(|change| {
                        matches!(
                            change["state"].as_str(),
                            Some("pending" | "unknown" | "confirmation" | "confirming")
                        )
                    })
                })
            || matches!(
                c.native_control["compaction"]["state"].as_str(),
                Some("pending" | "running" | "unknown")
            )
        {
            return Err(error(
                409,
                "会话仍在执行或存在待核对操作，请先停止或核对后再删除",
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
        Self::deletion_idle(c)?;
        if self
            .requests
            .lock()
            .await
            .get(&c.id)
            .is_some_and(|requests| !requests.is_empty())
        {
            return Err(error(409, "会话仍有待处理审批或提问，本次未删除"));
        }
        self.ensure_not_held_elsewhere(c).await?;
        // 用户要求删除不能停止正在执行的任务；shared_shutdown 只允许原生确认空闲且无后台任务时退出。
        let process = self.processes.lock().await.get(&c.id).cloned();
        if let Some(process) = process {
            let result = self
                .shutdown_process(&process)
                .await
                .map_err(|e| error(503, &format!("无法确认 Claude 已释放，本次未删除：{e:#}")))?;
            if result["stopped"] != true {
                return Err(error(409, "Claude 仍有执行或后台任务，本次未删除"));
            }
        }
        self.processes.lock().await.remove(&c.id);
        if !self.holders(c, false).await?.is_empty() {
            return Err(error(409, "Claude 会话仍被其他进程占用，本次未删除"));
        }
        Self::deletion_idle(&self.conversation(&c.id).await?)?;
        let plan = self.deletion_plan(c).await?;
        let record = Record {
            thread_id: c.id.clone(),
            instance_id: c.config.instance_id(),
            thread_ids: vec![c.id.clone()],
            native_ids: permanent::ids(&plan)?,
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
        Ok(permanent::run(self.as_ref(), record, authorization)
            .await?
            .result)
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

impl permanent::Backend for Claude {
    fn store(&self) -> &permanent::Store {
        &self.deletions
    }

    async fn native_delete(&self, record: &Record) -> anyhow::Result<Value> {
        let config: WslConfig = permanent::parse_deletion_config(
            record,
            crate::instances::validate_instance_env_config,
            WslConfig::instance_id,
        )?;
        if config.is_local() {
            let plan = record.plan.clone();
            Ok(tokio::task::spawn_blocking(move || permanent::claude::delete(&plan)).await?)
        } else {
            permanent::wsl(
                &config.distribution,
                &config.user,
                json!({"backend":"claude","action":"delete","plan":record.plan}),
            )
            .await
        }
    }

    async fn native_verify(&self, record: &Record) -> anyhow::Result<Value> {
        let config: WslConfig = permanent::parse_deletion_config(
            record,
            crate::instances::validate_instance_env_config,
            WslConfig::instance_id,
        )?;
        if config.is_local() {
            let plan = record.plan.clone();
            tokio::task::spawn_blocking(move || permanent::claude::verify(&plan))
                .await
                .map_err(|e| permanent::unknown(format!("无法核对原生删除状态：{e:#}")))
        } else {
            permanent::wsl(
                &config.distribution,
                &config.user,
                json!({"backend":"claude","action":"verify","plan":record.plan}),
            )
            .await
        }
    }

    async fn clean_local(&self, record: &Record) -> bool {
        let ids: Vec<String> = self
            .saved
            .lock()
            .await
            .conversations
            .values()
            .filter(|c| {
                c.config.instance_id() == record.instance_id
                    && (c.id == record.thread_id
                        || record.thread_ids.contains(&c.id)
                        || record.native_ids.contains(&c.native_id))
            })
            .map(|c| c.id.clone())
            .collect();
        // 本地正文、队列与定时消息清零前先提取待擦除暂存批次（冷会话只读 SQLite / 旧侧文件，绝不唤醒 TurnSlot）；
        // 若磁盘候选提取失败（如 SQLite 锁竞争或旧侧文件不可读），立即中止返回 false，绝不提前清空正文。
        let Ok(candidates) = self.collect_candidates_for_ids(&ids).await else {
            return false;
        };
        // OPT-058 MUST-4：清空 session-store.db / harness.db 前先将非空候选批次原子写入待擦除侧表；
        // 写侧表失败立即返回 false 中止，绝不提前清空正文导致后续 reconcile 重试丢批次。
        if !candidates.is_empty() {
            let state_dir = self.directory.clone();
            let thread_id = record.thread_id.clone();
            let affected_ids = ids.clone();
            let to_record = candidates.clone();
            if tokio::task::spawn_blocking(move || {
                record_claude_pending_staged_batches(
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
        let mut saved = self
            .change(|saved| {
                for id in &ids {
                    if let Some(c) = saved.conversations.get_mut(id) {
                        c.deleted = true;
                        c.turns.clear();
                        c.staged_batches.clear();
                        c.remote_queue = RemoteQueue::default();
                        c.queued_messages.clear();
                        c.native_control = Value::Null;
                        c.native_status = Value::Null;
                        c.live_preview = None;
                        c.spent_requests.clear();
                        c.native_clients.clear();
                    }
                }
                Ok(())
            })
            .await
            .is_ok();
        // 安装备份不参与业务读取或历史恢复；仅在业务库确认删除落盘后移除旧 `claude-session-turns/{id}.json` 侧文件
        // （逐级校验非符号链接/非重解析点，对齐 antigravity/deletion.rs）。
        if saved {
            let legacy_dir = self.directory.join("claude-session-turns");
            for id in &ids {
                if let Some(legacy_path) = store::turns_path(&self.directory, id)
                    && remove_non_link_file_in_dir(&legacy_dir, &legacy_path).is_err()
                {
                    saved = false;
                }
            }
        }
        for id in &ids {
            self.processes.lock().await.remove(id);
            self.requests.lock().await.remove(id);
            self.observed.lock().await.remove(id);
            self.publish(json!({"method":"thread/deleted","params":{"threadId":id}}));
        }
        if saved {
            saved = self
                .purge_staged_for_deleted_ids(&record.thread_id, &ids, &candidates)
                .await;
        }
        saved
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stage_test_png_and_file(
        state_dir: &std::path::Path,
        device_id: &str,
    ) -> (String, std::path::PathBuf, std::path::PathBuf) {
        let png = crate::tests::encode_solid_rgb_png(300, 300);
        let src_png = state_dir.join("seed-img.png");
        let src_txt = state_dir.join("seed-doc.txt");
        std::fs::write(&src_png, &png).unwrap();
        std::fs::write(&src_txt, b"hello-attachment").unwrap();
        let manifest = json!([
            {
                "kind": "file",
                "name": "seed-img.png",
                "size": png.len(),
                "directories": [],
                "files": [{ "path": "seed-img.png", "size": png.len() }]
            },
            {
                "kind": "file",
                "name": "seed-doc.txt",
                "size": 16,
                "directories": [],
                "files": [{ "path": "seed-doc.txt", "size": 16 }]
            }
        ]);
        let staged = crate::input_files::stage_desktop_files(
            state_dir,
            device_id,
            manifest,
            vec![
                std::fs::File::open(&src_png).unwrap(),
                std::fs::File::open(&src_txt).unwrap(),
            ],
        )
        .unwrap();
        let _ = std::fs::remove_file(&src_png);
        let _ = std::fs::remove_file(&src_txt);
        let batch_id = staged[0]["staged"]["id"].as_str().unwrap().to_owned();
        let owner_hash = elves_core::sha256_hex(device_id);
        let batch_dir = state_dir
            .join("desktop-input-files")
            .join(&owner_hash)
            .join(&batch_id);
        let img_path = batch_dir.join("0").join("seed-img.png");
        let txt_path = batch_dir.join("1").join("seed-doc.txt");
        (batch_id, img_path, txt_path)
    }

    fn make_claude_turn(img_path: &std::path::Path, txt_path: &std::path::Path) -> Value {
        let prompt = crate::input_files::format_bridged_paths_text(
            "看图和文件",
            &[txt_path.to_string_lossy().into_owned()],
        );
        json!({
            "id": "turn-1",
            "status": "completed",
            "items": [{
                "id": "u-1",
                "type": "userMessage",
                "content": [
                    { "type": "text", "text": prompt },
                    { "type": "localImage", "path": img_path.to_string_lossy() }
                ]
            }]
        })
    }

    fn make_record(thread_id: &str, native_id: &str, cfg: &WslConfig) -> Record {
        Record {
            thread_id: thread_id.to_owned(),
            instance_id: cfg.instance_id(),
            thread_ids: vec![thread_id.to_owned()],
            native_ids: vec![native_id.to_owned()],
            device_id: "test-device".into(),
            request_id: Some(format!("req-{native_id}")),
            state: "deleted".into(),
            plan: Value::Null,
            environment: serde_json::to_value(cfg).unwrap(),
            payload_hash: "0".repeat(64),
            deferred_at_ms: None,
            deferred_blocked_logged: false,
            root_native_ids: Vec::new(),
            deferred_step_counts: std::collections::BTreeMap::new(),
        }
    }

    fn make_claude_id_pair() -> ((String, String), (String, String)) {
        let nid_a = uuid::Uuid::new_v4().to_string();
        let nid_b = uuid::Uuid::new_v4().to_string();
        (
            (format!("claude-{nid_a}"), nid_a),
            (format!("claude-{nid_b}"), nid_b),
        )
    }

    #[tokio::test]
    async fn claude_clean_local_purges_legacy_turns_file_and_shared_staged_batch() {
        let dir = tempfile::tempdir().unwrap();
        let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let claude = controller.engines.claude().clone();
        let (batch_id, img_path, txt_path) = stage_test_png_and_file(dir.path(), "claude-dev");
        let batch_dir = img_path.parent().unwrap().parent().unwrap().to_path_buf();
        let turn = make_claude_turn(&img_path, &txt_path);

        let cfg = WslConfig::default();
        let ((tid_a, nid_a), (tid_b, nid_b)) = make_claude_id_pair();
        for (tid, nid) in [(&tid_a, &nid_a), (&tid_b, &nid_b)] {
            let mut conv = Conversation::default();
            conv.id = tid.clone();
            conv.native_id = nid.clone();
            conv.config = cfg.clone();
            conv.shared = true;
            conv.turns.set(vec![turn.clone()]);
            claude
                .change(|saved| {
                    saved.conversations.insert(tid.clone(), conv.clone());
                    Ok(())
                })
                .await
                .unwrap();
        }
        // 为会话 A 构造残留旧侧文件 claude-session-turns/{id}.json，并向 ImageRegistry 与 PreviewCache 登记暂存原图。
        let legacy_path = store::turns_path(dir.path(), &tid_a).unwrap();
        std::fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
        std::fs::write(&legacy_path, serde_json::to_vec(&vec![turn]).unwrap()).unwrap();
        let reg_id = controller
            .workspace
            .register_image_for_test(img_path.clone());
        let preview_key = [7u8; 32];
        controller.workspace.store_staged_image_preview(
            preview_key,
            img_path.clone(),
            Some(crate::LoadedImage {
                bytes: vec![1, 2, 3, 4],
                mime: "image/webp",
            }),
        );
        assert!(controller.workspace.registered_image(&reg_id).is_some());
        assert_eq!(controller.workspace.image_preview_stats_for_test().0, 1);

        // 1) 永久删除父会话 A：旧侧文件必须消失，但因分支会话 B 仍共享同一 batch_id，暂存目录与缓存必须保留。
        let rec_a = make_record(&tid_a, &nid_a, &cfg);
        assert!(<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec_a).await);
        assert!(
            !legacy_path.exists(),
            "永久删除 Claude 会话后旧 claude-session-turns/{{id}}.json 必须同步删除"
        );
        assert!(
            batch_dir.exists(),
            "分支会话 B 仍共享引用 {batch_id} 时不得误删暂存批次"
        );
        assert!(controller.workspace.registered_image(&reg_id).is_some());
        assert_eq!(controller.workspace.image_preview_stats_for_test().0, 1);

        // 2) 再永久删除分支会话 B：最后一个引用消失后，暂存目录、ImageRegistry 与 PreviewCache 必须同步物理擦除。
        let rec_b = make_record(&tid_b, &nid_b, &cfg);
        assert!(<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec_b).await);
        assert!(
            !batch_dir.exists(),
            "最后一个共享会话删除后暂存批次目录必须彻底物理擦除"
        );
        assert!(
            controller.workspace.registered_image(&reg_id).is_none(),
            "暂存原图擦除后必须同步从 ImageRegistry 驱逐"
        );
        assert_eq!(
            controller.workspace.image_preview_stats_for_test().0,
            0,
            "暂存原图擦除后必须同步从 PreviewCache 驱逐缩略图"
        );
    }

    #[tokio::test]
    async fn claude_cold_session_clean_local_purges_staged_without_waking_turn_cache() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = WslConfig {
            distribution: String::new(),
            user: String::new(),
            executable: "C:/bin/claude.exe".into(),
        };
        let ((tid_a, nid_a), (tid_b, nid_b)) = make_claude_id_pair();
        let (_batch_a, img_a, txt_a) = stage_test_png_and_file(dir.path(), "claude-cold-a");
        let (_batch_b, img_b, txt_b) = stage_test_png_and_file(dir.path(), "claude-cold-b");
        let batch_dir_a = img_a.parent().unwrap().parent().unwrap().to_path_buf();
        let batch_dir_b = img_b.parent().unwrap().parent().unwrap().to_path_buf();
        {
            let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
            let claude = controller.engines.claude();
            claude
                .test_create_conversation_and_save(
                    &tid_a,
                    &nid_a,
                    "claude-cold-a",
                    make_claude_turn(&img_a, &txt_a),
                )
                .await
                .unwrap();
            claude
                .test_create_conversation_and_save(
                    &tid_b,
                    &nid_b,
                    "claude-cold-b",
                    make_claude_turn(&img_b, &txt_b),
                )
                .await
                .unwrap();
        }
        // 重启后两会话均为未加载冷会话（turn_cache.loaded_sessions == 0），
        // 提取待删引用与构建存活保护集必须走只读 SQLite，严禁唤醒任何冷会话 TurnSlot。
        let restarted = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let claude = restarted.engines.claude().clone();
        assert_eq!(claude.turn_cache_loaded_sessions_for_test(), 0);
        assert_eq!(claude.test_is_turns_loaded(&tid_a), Some(false));
        assert_eq!(claude.test_is_turns_loaded(&tid_b), Some(false));

        let candidates = claude
            .collect_candidates_for_ids(std::slice::from_ref(&tid_a))
            .await
            .unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(
            claude.turn_cache_loaded_sessions_for_test(),
            0,
            "提取冷会话待删暂存批次不得唤醒任何 TurnSlot"
        );

        let rec = make_record(&tid_a, &nid_a, &cfg);
        assert!(<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
        assert!(
            !batch_dir_a.exists(),
            "冷会话 A 永久删除后必须擦除其暂存批次"
        );
        assert!(batch_dir_b.exists(), "存活冷会话 B 的暂存批次必须完好保留");
        assert_eq!(
            claude.test_is_turns_loaded(&tid_b),
            Some(false),
            "删除冷会话 A 构建存活保护集不得唤醒无关冷会话 B 的 TurnSlot"
        );

        // 核验非链接旧侧文件清理拒绝父目录链接越界删除外部目标。
        let outside = tempfile::tempdir().unwrap();
        let victim = outside.path().join("outside.json");
        std::fs::write(&victim, b"{}").unwrap();
        let link_parent = dir.path().join("linked-legacy-dir");
        assert!(crate::input_files::create_test_dir_link(
            &link_parent,
            outside.path(),
        ));
        assert!(
            remove_non_link_file_in_dir(&link_parent, &link_parent.join("outside.json")).is_err(),
            "父目录为链接时必须拒绝清理旧侧文件"
        );
        assert!(victim.exists(), "不得跟随链接删除外部文件");
        let _ = std::fs::remove_dir(&link_parent);
    }

    #[tokio::test]
    async fn claude_real_outbound_base64_image_turn_purges_staged_on_delete_and_cold_restart() {
        let (dir, auth) = crate::tests::service_dispatch_fixture().await;
        let device_id = auth.device.id.clone();
        let cfg = WslConfig {
            distribution: String::new(),
            user: String::new(),
            executable: "C:/bin/claude.exe".into(),
        };
        let png = crate::tests::encode_solid_rgb_png(32, 32);
        let (shared_key, shared_batch_dir, shared_img_path) =
            crate::input_files::stage_file_batch_for_test(
                dir.path(),
                &device_id,
                "real-shared.png",
                &png,
            );
        let (direct_key, direct_batch_dir, direct_img_path) =
            crate::input_files::stage_file_batch_for_test(
                dir.path(),
                &device_id,
                "real-direct.png",
                &png,
            );
        let (unsent_key, unsent_batch_dir, _) = crate::input_files::stage_file_batch_for_test(
            dir.path(),
            &device_id,
            "unsent-direct.png",
            &png,
        );
        // 1) 严格走真实 desktop_images::resolve -> projection::input_content -> display_content_from_raw / base64_image_part_to_data_url，
        //    确保生成的 Claude 轮次正文仅含 `data:image/png;base64,...`，0 处保存 localPath 或 localImage。
        let mut shared_payload = json!({
            "prompt": "看这张真实出站截图",
            "images": [{
                "name": "real-shared.png",
                "mime": "image/png",
                "size": png.len(),
                "staged": { "id": shared_key.batch_id, "index": 0, "entries": 1 }
            }]
        });
        crate::desktop_images::resolve(dir.path().to_path_buf(), &mut shared_payload, &auth)
            .await
            .unwrap();
        assert_eq!(
            shared_payload["images"][0]["localPath"].as_str(),
            Some(shared_img_path.to_string_lossy().as_ref())
        );
        let outbound_parts = super::projection::input_content(&shared_payload).unwrap();
        let display_parts = super::remote_queue::display_content_from_raw(
            &Value::Array(outbound_parts),
            &shared_payload,
        );
        let shared_turn = json!({
            "id": "turn-b64-shared",
            "status": "completed",
            "items": [{
                "id": "u-b64-shared",
                "type": "userMessage",
                "content": display_parts
            }]
        });
        assert!(
            !shared_turn.to_string().contains("desktop-input-files"),
            "真实 Claude 共享轮次正文中不含任何暂存磁盘路径"
        );

        let mut direct_payload = json!({
            "prompt": "非共享直发出站截图",
            "images": [{
                "name": "real-direct.png",
                "mime": "image/png",
                "size": png.len(),
                "staged": { "id": direct_key.batch_id, "index": 0, "entries": 1 }
            }]
        });
        crate::desktop_images::resolve(dir.path().to_path_buf(), &mut direct_payload, &auth)
            .await
            .unwrap();
        let direct_outbound = super::projection::input_content(&direct_payload).unwrap();
        let direct_view: Vec<_> = direct_outbound
            .iter()
            .map(|part| {
                super::projection::base64_image_part_to_data_url(part)
                    .unwrap_or_else(|| part.clone())
            })
            .collect();
        let direct_turn = json!({
            "id": "turn-b64-direct",
            "status": "completed",
            "items": [{
                "id": "u-b64-direct",
                "type": "userMessage",
                "content": direct_view
            }]
        });
        assert!(!direct_turn.to_string().contains("desktop-input-files"));

        let mut unsent_payload = json!({
            "prompt": "准入前未发送失败",
            "images": [{
                "name": "unsent-direct.png",
                "mime": "image/png",
                "size": png.len(),
                "staged": { "id": unsent_key.batch_id, "index": 0, "entries": 1 }
            }]
        });
        crate::desktop_images::resolve(dir.path().to_path_buf(), &mut unsent_payload, &auth)
            .await
            .unwrap();

        let (reconcile_key, reconcile_batch_dir, reconcile_img_path) =
            crate::input_files::stage_file_batch_for_test(
                dir.path(),
                &device_id,
                "real-reconcile.png",
                &png,
            );
        let reconcile_client_id = uuid::Uuid::new_v4().to_string();
        let mut reconcile_payload = json!({
            "clientUserMessageId": reconcile_client_id,
            "prompt": "原生对账接替截图",
            "images": [{
                "name": "real-reconcile.png",
                "mime": "image/png",
                "size": png.len(),
                "staged": { "id": reconcile_key.batch_id, "index": 0, "entries": 1 }
            }]
        });
        crate::desktop_images::resolve(dir.path().to_path_buf(), &mut reconcile_payload, &auth)
            .await
            .unwrap();

        let ((tid_shared, nid_shared), (tid_direct, nid_direct)) = make_claude_id_pair();
        {
            let claude = auth.controller.engines.claude();
            claude
                .test_create_conversation_and_save(
                    &tid_shared,
                    &nid_shared,
                    "claude-b64-shared",
                    shared_turn,
                )
                .await
                .unwrap();
            claude
                .test_create_conversation_and_save(
                    &tid_direct,
                    &nid_direct,
                    "claude-b64-direct",
                    direct_turn,
                )
                .await
                .unwrap();
            // 2a) 共享会话：先验证直发未送达被移除时不残留未发绑定，再验证确认送达写入 staged_batches，
            //     并通过真实 `apply_shared_snapshot` 触发 `claude/runtime.rs::reconcile_with_staged` 生产接替路径。
            let unsent_msg: super::remote_queue::Message = serde_json::from_value(json!({
                "id": uuid::Uuid::new_v4().to_string(),
                "payload": unsent_payload,
                "createdAt": 1,
                "deviceId": device_id,
                "keyId": "k1",
                "state": "sending",
                "direct": true
            }))
            .unwrap();
            let sent_msg: super::remote_queue::Message = serde_json::from_value(json!({
                "id": uuid::Uuid::new_v4().to_string(),
                "payload": shared_payload,
                "createdAt": 2,
                "deviceId": device_id,
                "keyId": "k1",
                "state": "sending",
                "direct": true
            }))
            .unwrap();
            let reconcile_msg: super::remote_queue::Message = serde_json::from_value(json!({
                "id": reconcile_client_id,
                "payload": reconcile_payload,
                "createdAt": 3,
                "deviceId": device_id,
                "keyId": "k1",
                "state": "sending",
                "direct": true
            }))
            .unwrap();
            let not_sent_err: anyhow::Result<Value> = Err(ApiError::new(503, "未投递").into());
            let ok_reply: anyhow::Result<Value> =
                Ok(json!({"nativeUuid": "u-native-1", "sentAtMs": 3}));
            claude
                .change(|saved| {
                    let c_shared = saved.conversations.get_mut(&tid_shared).unwrap();
                    c_shared.shared = true;
                    c_shared.remote_queue.messages.push(unsent_msg.clone());
                    let _ = super::remote_queue::apply_dispatch_result_to_conversation_for_test(
                        dir.path(),
                        c_shared,
                        &unsent_msg,
                        &not_sent_err,
                    );
                    assert!(
                        !c_shared.staged_batches.contains(&unsent_key),
                        "直发明确未送达并移除队列项时不得在 staged_batches 中残留未发绑定"
                    );
                    c_shared.remote_queue.messages.push(sent_msg.clone());
                    let _ = super::remote_queue::apply_dispatch_result_to_conversation_for_test(
                        dir.path(),
                        c_shared,
                        &sent_msg,
                        &ok_reply,
                    );
                    assert!(c_shared.staged_batches.contains(&shared_key));
                    c_shared.remote_queue.messages.push(reconcile_msg.clone());
                    Ok(())
                })
                .await
                .unwrap();

            let reconcile_snapshot = json!({
                "type": "shared_snapshot",
                "native_id": nid_shared,
                "job_id": "",
                "clients": {},
                "native_status": { "tempo": "idle" },
                "pending": [{
                    "clientUserMessageId": reconcile_client_id,
                    "deliveryConfirmed": true,
                    "content": [{ "type": "text", "text": "原生对账接替截图" }]
                }],
                "messages": []
            });
            claude
                .apply_shared_snapshot(
                    &tid_shared,
                    "gen-reconcile",
                    &reconcile_snapshot,
                    json!({}),
                    false,
                )
                .await
                .unwrap();
            assert!(
                claude
                    .saved
                    .read_snapshot()
                    .get(&tid_shared)
                    .unwrap()
                    .staged_batches
                    .contains(&reconcile_key),
                "真实 apply_shared_snapshot -> reconcile_with_staged 必须把原生接替批次固化进 staged_batches"
            );

            // 2b) 非共享直发：走真实 `claude/runtime.rs::start_turn` 生产入口落盘新轮次并写入 `staged_batches`。
            let (input_pipe, mut host_end) = tokio::io::duplex(64 * 1024);
            let (writer, _) = spawn_writer(input_pipe, WRITE_TIMEOUT);
            let direct_proc = Process {
                _child: Mutex::new(None),
                writer,
                channel: Arc::new(Channel {
                    live: AtomicBool::new(true),
                    generation: "gen-direct".into(),
                    pending: Mutex::new(HashMap::new()),
                }),
                initialization: json!({}),
                shared: false,
                stateless_reader: false,
                catalog_epoch: 0,
            };
            let drain_task = tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut buf = [0u8; 4096];
                while let Ok(n) = host_end.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                }
            });
            claude
                .start_turn(
                    &tid_direct,
                    &direct_proc,
                    direct_outbound,
                    &direct_payload,
                    &auth,
                )
                .await
                .unwrap();
            drop(direct_proc);
            let _ = drain_task.await;
            assert!(
                claude
                    .saved
                    .read_snapshot()
                    .get(&tid_direct)
                    .unwrap()
                    .staged_batches
                    .contains(&direct_key),
                "真实非共享 start_turn 落盘后必须把暂存批次持久化到 staged_batches"
            );
            // 将 start_turn 启动的新轮次标记为 completed，模拟正常完结后重启进入冷会话态。
            claude
                .change(|saved| {
                    if let Some(c_direct) = saved.conversations.get_mut(&tid_direct) {
                        for turn in c_direct.turns.tracked_arcs_mut() {
                            if turn["status"] == "inProgress" {
                                Arc::make_mut(turn)["status"] = json!("completed");
                            }
                        }
                    }
                    if let Some(c_shared) = saved.conversations.get_mut(&tid_shared) {
                        c_shared.queued_messages.clear();
                    }
                    Ok(())
                })
                .await
                .unwrap();
            claude.flush().await.unwrap();
        }

        // 3) 重启后均为未加载冷会话：孤儿清扫保留全部已发存活批次且清掉未绑定孤儿，全程零唤醒 TurnSlot。
        let restarted = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let claude = restarted.engines.claude().clone();
        assert_eq!(claude.turn_cache_loaded_sessions_for_test(), 0);
        let fake_now = std::time::SystemTime::now() + std::time::Duration::from_secs(48 * 3600);
        let sweep = crate::input_files::sweep_expired_orphan_staged_batches(
            &restarted,
            std::time::Duration::from_secs(24 * 3600),
            fake_now,
        )
        .await;
        assert!(sweep.aborted_reason.is_none());
        assert!(
            shared_batch_dir.exists() && reconcile_batch_dir.exists() && direct_batch_dir.exists(),
            "冷 Claude 会话真实 Base64 轮次（直发/派发/原生对账）引用的暂存原图必须受孤儿清扫保护"
        );
        assert!(
            !unsent_batch_dir.exists(),
            "直发未送达未绑定批次超 24h 后必须能被孤儿清扫正常回收"
        );
        assert_eq!(claude.turn_cache_loaded_sessions_for_test(), 0);

        // 4) 永久删除共享与非共享冷会话，均须物理擦除磁盘批次并驱逐 ImageRegistry 与 PreviewCache。
        for (tid, nid, img_path, batch_dir, extra_dir, key_byte) in [
            (
                &tid_shared,
                &nid_shared,
                shared_img_path,
                shared_batch_dir,
                Some((reconcile_img_path, reconcile_batch_dir)),
                0x66u8,
            ),
            (
                &tid_direct,
                &nid_direct,
                direct_img_path,
                direct_batch_dir,
                None,
                0x67u8,
            ),
        ] {
            let reg_id = restarted
                .workspace
                .register_image_for_test(img_path.clone());
            let extra_reg = extra_dir.as_ref().map(|(extra_img, _)| {
                restarted
                    .workspace
                    .register_image_for_test(extra_img.clone())
            });
            restarted.workspace.store_staged_image_preview(
                [key_byte; 32],
                img_path,
                Some(crate::LoadedImage {
                    bytes: vec![key_byte, key_byte],
                    mime: "image/webp",
                }),
            );
            let rec = make_record(tid, nid, &cfg);
            assert!(<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
            assert!(
                !batch_dir.exists(),
                "永久删除真实 Base64 轮次 Claude 会话后必须物理擦除暂存原图批次"
            );
            if let Some((_, ref extra_batch_dir)) = extra_dir {
                assert!(
                    !extra_batch_dir.exists(),
                    "原生对账接替绑定的暂存原图批次必须同步物理擦除"
                );
            }
            assert!(restarted.workspace.registered_image(&reg_id).is_none());
            if let Some(ref extra_id) = extra_reg {
                assert!(restarted.workspace.registered_image(extra_id).is_none());
            }
            assert_eq!(restarted.workspace.image_preview_stats_for_test().0, 0);
        }
    }

    #[tokio::test]
    async fn claude_clean_local_persists_sidecar_before_clear_and_recovers_on_retry() {
        let dir = tempfile::tempdir().unwrap();
        let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let claude = controller.engines.claude().clone();
        let (_, img_path, txt_path) = stage_test_png_and_file(dir.path(), "claude-sidecar-dev");
        let batch_dir = img_path.parent().unwrap().parent().unwrap().to_path_buf();
        let ((tid, nid), _) = make_claude_id_pair();
        claude
            .test_create_conversation_and_save(
                &tid,
                &nid,
                "claude-sidecar",
                make_claude_turn(&img_path, &txt_path),
            )
            .await
            .unwrap();
        let cfg = WslConfig {
            distribution: String::new(),
            user: String::new(),
            executable: "C:/bin/claude.exe".into(),
        };
        let rec = make_record(&tid, &nid, &cfg);
        let sidecar = dir.path().join("claude-pending-staged-batches.json");

        // 1) 磁盘候选提取阶段遇定时消息损坏：绝不得吞错返回空候选，须中止且保留会话正文。
        let sched_path = dir.path().join("harness-scheduled-messages.json");
        std::fs::write(&sched_path, b"{bad").unwrap();
        assert!(!<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
        assert!(
            !claude.saved.read_snapshot().get(&tid).unwrap().deleted,
            "磁盘候选读取报错时 clean_local 必须中止，绝不得提前清空正文"
        );
        assert!(!sidecar.exists());
        std::fs::remove_file(&sched_path).unwrap();

        // 2) 侧表写入失败时，clean_local 立即返回 false 且不清空本地会话。
        std::fs::create_dir_all(&sidecar).unwrap();
        assert!(!<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
        assert!(!claude.saved.read_snapshot().get(&tid).unwrap().deleted);
        std::fs::remove_dir(&sidecar).unwrap();

        // 3) 候选提取与写侧表成功、正文已清空，但 purge 阶段因无关 AGY 旧目录损坏失败：
        //    clean_local 必须返回 false 且保留侧表；故障解除后若批次因物理障碍/链接未删完，
        //    同样返回 false 并保留侧表；彻底解除后重试必须擦除批次并清空侧表。
        let agy_turns_blocker = dir.path().join("antigravity-session-turns");
        std::fs::write(&agy_turns_blocker, b"not-a-dir").unwrap();
        assert!(!<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
        assert!(claude.saved.read_snapshot().get(&tid).unwrap().deleted);
        assert!(sidecar.is_file(), "purge 失败后待擦除侧表必须保留");
        assert!(batch_dir.exists());
        std::fs::remove_file(&agy_turns_blocker).unwrap();

        // 4) 注入非空目录/子链接使物理删除返回 incomplete_batches > 0 -> 仍返 false 且保留侧表。
        let outside = dir.path().join("outside-claude-link");
        std::fs::create_dir_all(&outside).unwrap();
        let injected_link = batch_dir.join("0").join("link-blocker");
        assert!(crate::input_files::create_test_dir_link(
            &injected_link,
            &outside
        ));
        assert!(
            !<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await,
            "物理删除未删净（incomplete_batches > 0）时绝不得误判成功并删除侧表"
        );
        assert!(sidecar.is_file());
        assert!(batch_dir.exists());
        let _ = std::fs::remove_dir(&injected_link);

        assert!(<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
        assert!(
            !batch_dir.exists(),
            "重试后必须经侧表物理擦除 Claude 暂存批次"
        );
        assert!(!sidecar.exists(), "擦除成功后必须清理侧表文件");
    }
}
