//! Antigravity 本机维护诊断命令（单会话体检、磁盘重载与原生 ID 重绑）。

use super::*;

/// 校验同一实例下是否存在其他未删除会话已绑定目标 `new_native_id`，存在时返回 409 冲突错误。
fn ensure_no_rebind_native_id_conflict(
    saved: &SavedStore,
    thread_id: &str,
    inst_id: &str,
    new_native_id: &str,
) -> anyhow::Result<()> {
    if let Some(conflict) = saved.conversations.values().find(|other| {
        !other.deleted
            && other.id != thread_id
            && other.config.instance_id() == inst_id
            && other.native_id == new_native_id
    }) {
        return Err(error(
            409,
            format!(
                "目标 nativeId 已被另一会话 {} 占用，拒绝重复绑定",
                conflict.id
            ),
        ));
    }
    Ok(())
}

impl Antigravity {
    /// 本机 `/admin/diagnostics` 只读单会话体检：汇总内存 `SavedStore`、磁盘 `harness.db`、运行中 ACP 连接、
    /// 当前绑定原生转录及同实例最近原生轨迹候选，支持 AI 在不退出 Elves 的情况下排查会话指向与缓存偏差。
    pub(crate) async fn admin_inspect_thread(
        self: &Arc<Self>,
        thread_id: &str,
    ) -> anyhow::Result<Value> {
        let (c, bound_by_native) = {
            let saved = self.saved.lock().await;
            let c = saved
                .conversations
                .get(thread_id)
                .cloned()
                .ok_or_else(|| error(404, format!("Antigravity 会话不存在：{thread_id}")))?;
            let inst_id = c.config.instance_id();
            let map: HashMap<String, String> = saved
                .conversations
                .values()
                .filter(|other| !other.deleted && other.config.instance_id() == inst_id)
                .map(|other| (other.native_id.clone(), other.id.clone()))
                .collect();
            (c, map)
        };
        let runtime_info = {
            let runtimes = self.runtimes.lock().await;
            runtimes.get(thread_id).map(|rt| {
                json!({
                    "attached": true,
                    "live": rt.client.is_live(),
                    "nativeSessionId": rt.native_session_id,
                    "dangerouslySkipPermissions": rt.dangerously_skip_permissions,
                })
            })
        }
        .unwrap_or_else(|| json!({ "attached": false, "live": false }));
        let pending_requests = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .map_or(0, BTreeMap::len);
        let external_occupancy = self
            .external_occupancy_for(Some(&c.id), &c.config, &c.native_id)
            .await;
        let external_occupied = match external_occupancy {
            ExternalOccupancy::Occupied => json!(true),
            ExternalOccupancy::Free => json!(false),
            ExternalOccupancy::Unknown => Value::Null,
        };

        let loaded_turns_count = c.turns.loaded_len();
        let storage = self.storage.clone();
        let session_store = self.session_store.clone();
        let tid_for_db = thread_id.to_owned();
        let (disk_record, turns_count) = tokio::task::spawn_blocking(move || {
            let disk = storage
                .load::<SavedStore>(crate::storage::Domain::Antigravity)
                .ok()
                .and_then(|store| store.conversations.get(&tid_for_db).cloned());
            // OPT-060：只读诊断严禁调用 `c.turns.len()` 唤醒冷会话 `TurnSlot` 或驻留 `view_pin`；
            // 优先使用内存 `loaded_len()`，冷态回退查 SQLite 轻元数据 `session_meta.turn_count`，
            // SQLite 无记录时保守返回 0 而不读盘解析大 JSON。
            let turns_count = loaded_turns_count.unwrap_or_else(|| {
                session_store
                    .session_turn_count_blocking(&tid_for_db)
                    .and_then(|count| usize::try_from(count).ok())
                    .unwrap_or(0)
            });
            (disk, turns_count)
        })
        .await
        .unwrap_or((None, loaded_turns_count.unwrap_or(0)));
        let memory_matches_disk = disk_record.as_ref().is_some_and(|disk| {
            disk.native_id == c.native_id
                && disk.deleted == c.deleted
                && disk.local_transcript_len == c.local_transcript_len
                && disk.local_transcript_mtime_ms == c.local_transcript_mtime_ms
                && disk.local_projection_version == c.local_projection_version
        });
        let disk_view = disk_record.as_ref().map(|disk| {
            json!({
                "nativeId": disk.native_id,
                "deleted": disk.deleted,
                "updatedAt": disk.updated_at,
                "localTranscriptLen": disk.local_transcript_len,
                "localTranscriptMtimeMs": disk.local_transcript_mtime_ms,
                "localProjectionVersion": disk.local_projection_version,
                "historyLoaded": disk.history_loaded,
                "discovered": disk.discovered,
            })
        });

        let gemini_root = self.resolve_gemini_root(&c.config).await;
        let (transcript_view, candidates) = if let Some(root) = gemini_root {
            let native_id = c.native_id.clone();
            tokio::task::spawn_blocking(move || {
                let app_data_dir = local_store::detect_session_app_data_dir(&root, &native_id);
                let transcript = match local_store::probe_local_transcript_file(&root, &native_id) {
                    local_store::TranscriptProbe::Found(path, mtime_ms, file_len) => {
                        let projected_turns = local_store::read_local_transcript(&root, &native_id)
                            .map(|parsed| parsed.turns.len());
                        json!({
                            "exists": true,
                            "tooLarge": false,
                            "appDataDir": app_data_dir,
                            "path": path.display().to_string(),
                            "fileLen": file_len,
                            "mtimeMs": mtime_ms,
                            "projectedTurnsCount": projected_turns,
                        })
                    }
                    local_store::TranscriptProbe::TooLarge => json!({
                        "exists": true,
                        "tooLarge": true,
                        "appDataDir": app_data_dir,
                    }),
                    local_store::TranscriptProbe::NotFound => json!({
                        "exists": false,
                        "tooLarge": false,
                        "appDataDir": app_data_dir,
                    }),
                };
                let candidates = local_store::list_local_transcript_candidates(&root, 20);
                (transcript, candidates)
            })
            .await
            .unwrap_or_else(|_| (json!({ "exists": false }), Vec::new()))
        } else {
            (
                json!({ "exists": false, "reason": "gemini_root_unavailable" }),
                Vec::new(),
            )
        };
        let candidates: Vec<Value> = candidates
            .into_iter()
            .map(|mut item| {
                let bound = item["nativeId"]
                    .as_str()
                    .and_then(|nid| bound_by_native.get(nid))
                    .cloned();
                item["boundToThreadId"] = match bound {
                    Some(tid) => json!(tid),
                    None => Value::Null,
                };
                item
            })
            .collect();

        Ok(json!({
            "threadId": c.id,
            "instanceId": c.config.instance_id(),
            "storageFailed": self.storage_failed.load(Ordering::Acquire),
            "memoryMatchesDisk": memory_matches_disk,
            "externalOccupied": external_occupied,
            "pendingRequests": pending_requests,
            "runtime": runtime_info,
            "memory": {
                "nativeId": c.native_id,
                "cwd": c.cwd,
                "title": c.title,
                "model": c.model,
                "effort": c.effort,
                "permissionMode": c.permission_mode,
                "deleted": c.deleted,
                "discovered": c.discovered,
                "historyLoaded": c.history_loaded,
                "active": c.active(),
                "activeTurnId": c.active_turn_id,
                "passiveActiveTurnId": c.passive_wakeup.turn_id,
                "passiveStartedAtMs": c.passive_wakeup.started_at_ms,
                "passiveStopRequested": c.passive_wakeup.stop_requested,
                "compacting": c.compacting(),
                "goal": c.goal,
                "supportsNativeGoal": c.supports_native_goal,
                "turnsCount": turns_count,
                "queueCount": c.remote_queue.messages.len(),
                "queuePaused": c.remote_queue.paused,
                "localTranscriptLen": c.local_transcript_len,
                "localTranscriptMtimeMs": c.local_transcript_mtime_ms,
                "localProjectionVersion": c.local_projection_version,
                "editHistoryHead": c.edit_history_head,
                "updatedAt": c.updated_at,
            },
            "disk": disk_view,
            "transcript": transcript_view,
            "recentNativeCandidates": candidates,
        }))
    }

    pub(super) async fn ensure_idle_for_maintenance(
        &self,
        thread_id: &str,
        c: &Conversation,
        require_empty_queue: bool,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            !self.storage_failed.load(Ordering::Acquire),
            error(
                503,
                "Antigravity 业务存储曾写入失败，已暂停维护写入；请先核对磁盘后重启 Elves"
            )
        );
        anyhow::ensure!(
            self.is_accepting(),
            error(503, "Harness 正在关闭，无法执行在线维护操作")
        );
        anyhow::ensure!(!c.deleted, error(409, "目标会话已删除，拒绝在线维护"));
        anyhow::ensure!(
            !c.active() && !c.compacting(),
            error(
                409,
                "目标会话当前正在执行或压缩中，请等待空闲后再执行在线维护"
            )
        );
        if require_empty_queue {
            anyhow::ensure!(
                c.remote_queue.messages.is_empty() && c.remote_queue.edits.is_empty(),
                error(
                    409,
                    "目标会话仍有待发送或编辑中的队列消息，请先清空队列后再重绑 nativeId"
                )
            );
        } else {
            let has_in_flight_queue = c
                .remote_queue
                .messages
                .iter()
                .any(|m| matches!(m.state.as_str(), "sending" | "unknown"))
                || c.remote_queue
                    .edits
                    .values()
                    .any(|e| !matches!(e.state.as_str(), "editing" | "committed" | "canceled"));
            anyhow::ensure!(
                !has_in_flight_queue,
                error(
                    409,
                    "目标会话存在在途或结果待核对的队列消息，请先核对后再维护"
                )
            );
        }
        let has_requests = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|m| !m.is_empty());
        anyhow::ensure!(
            !has_requests,
            error(409, "目标会话仍有待处理审批或问答表单，请先处理后再维护")
        );
        Ok(())
    }

    pub(super) async fn ensure_maintenance_unoccupied(
        &self,
        exempt_thread_id: Option<&str>,
        config: &EnvConfig,
        native_id: &str,
        label: &str,
    ) -> anyhow::Result<()> {
        match self
            .external_occupancy_for(exempt_thread_id, config, native_id)
            .await
        {
            ExternalOccupancy::Free => Ok(()),
            ExternalOccupancy::Occupied => Err(error(
                409,
                format!("{label}正被外部 Antigravity App、CLI 或其他连接占用，请先关闭后再维护"),
            )),
            ExternalOccupancy::Unknown => Err(error(
                503,
                format!(
                    "无法确认{label}的外部占用状态（WSL 探测失败或本地目录不可解析），已按安全策略拒绝在线维护"
                ),
            )),
        }
    }

    /// 参照 `deletion.rs` 优雅关闭空闲 ACP 连接：先在 `saved` 写锁内原子核对空闲且无待审批并摘除连接，
    /// 再发送 `session/close` 并经 `close_idle_for_deletion` 等待原生 CLI 安全退出，避免误杀刚进入被动唤醒的连接。
    pub(super) async fn close_idle_runtime_for_maintenance(
        &self,
        thread_id: &str,
        expected_native_id: &str,
    ) -> anyhow::Result<()> {
        let (inst_id, runtime) = {
            let saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get(thread_id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.native_id != expected_native_id || conv.active() || conv.compacting() {
                return Err(error(
                    409,
                    "目标会话当前正在执行或状态已变化，本次在线维护已取消",
                ));
            }
            if self
                .requests
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|map| !map.is_empty())
            {
                return Err(error(
                    409,
                    "目标会话存在待处理审批或提问，本次在线维护已取消",
                ));
            }
            let inst_id = conv.config.instance_id();
            let mut runtimes = self.runtimes.lock().await;
            let removed = match runtimes.get(thread_id) {
                Some(rt) if rt.native_session_id != expected_native_id => {
                    return Err(error(409, "原生连接身份已变化，本次在线维护已取消"));
                }
                Some(_) => self.remove_runtime_with_closing_lease(
                    &mut runtimes,
                    thread_id,
                    &inst_id,
                    None,
                    "maintenance_close",
                ),
                None => None,
            };
            (inst_id, removed)
        };
        if let Some((rt, closing_lease)) = runtime {
            // 先于 `session/close` 将该宿主标为 Draining，阻止同项目新会话趁维护关闭窗口抢占旧宿主；
            // 此时目标会话仍在 `attached` 中且下方 `auto_close_draining == false`，不会抢先启动异步关闭。
            if let Some(host) = rt.host.as_ref() {
                self.acp_pool.drain_host(host, "maintenance_rewind");
            }
            spawn_close_runtime_with_lease(
                self.acp_pool.clone(),
                rt,
                closing_lease,
                CloseRuntimeMode::IdleForMaintenanceOrDeletion {
                    fail_on_session_close_err: false,
                },
            )
            .await
            .map_err(|err| error(503, format!("关闭空闲原生连接任务异常中断：{err}")))??;
        }
        // 共享宿主模式下：若握着目标会话 `.db` 句柄的宿主当前无其他活跃会话，则立刻优雅关闭释放句柄；
        // 若同宿主仍有其他会话运行中，则在同一把宿主锁内原子标为 Draining（零打断），后续 `/rewind` 经 PID 级豁免放行并在新一代宿主恢复。
        let _ = self
            .acp_pool
            .close_hosts_for_native_if_idle_and_drain_busy(
                &inst_id,
                &[expected_native_id.to_owned()],
                false,
                Some("maintenance_rewind"),
            )
            .await?;
        Ok(())
    }

    pub(super) fn apply_preloaded_transcript(
        conv: &mut Conversation,
        parsed: local_store::LocalTranscript,
        preserve_existing_model_if_set: bool,
    ) {
        let filtered_turns = if let Some(side) = conv.side.as_mut() {
            let (cleaned, saw_boundary) = sides::sanitize_side_local_turns(side, parsed.turns);
            if saw_boundary {
                side.boundary_injected = true;
            }
            cleaned
        } else {
            parsed.turns
        };
        let latest_external_at_ms = latest_external_turns_ms(&filtered_turns);
        conv.turns = filtered_turns.into();
        conv.passive_wakeup.reset_all();
        conv.observed_checkpoint_step = parsed.checkpoints.last().map(|cp| cp.signature());
        conv.observed_usage_step = None;
        conv.context_updated_at_ms = 0;
        conv.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        conv.history_loaded = true;
        conv.local_transcript_mtime_ms = parsed.mtime_ms;
        conv.local_transcript_len = parsed.file_len;
        conv.rewound_transcript_len = None;
        conv.goal = Value::Null;
        conv.edit_history_head = "agy-head-0".into();
        if latest_external_at_ms > conv.updated_at {
            conv.updated_at = latest_external_at_ms;
        }
        if !parsed.model.is_empty() && (!preserve_existing_model_if_set || conv.model.is_empty()) {
            conv.model = parsed.model;
        }
        if !parsed.effort.is_empty() && (!preserve_existing_model_if_set || conv.effort.is_empty())
        {
            conv.effort = parsed.effort;
        }
        conv.token_usage = if parsed.token_usage.is_null() {
            Value::Null
        } else {
            projection::merge_token_usage(&Value::Null, &parsed.token_usage, &conv.model)
        };
    }

    /// 受控在线从磁盘原生转录重载指定空闲 Antigravity 会话：
    /// 遵循 `lifecycle_gate -> deletions.serial -> thread_lock -> discover:<inst_id>` 严格锁序，
    /// 先预读并校验磁盘转录（不存在/超 32 MiB/解析失败均 Fail-Closed 保留原内容），再单次持锁原子提交并落盘。
    pub(crate) async fn admin_reload_thread_from_disk(
        self: &Arc<Self>,
        thread_id: &str,
    ) -> anyhow::Result<Value> {
        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.is_accepting(),
            error(503, "Harness 正在关闭，无法执行在线维护操作")
        );
        let _deletion_serial = self.deletions.serial.lock().await;
        let lock = self.lock(thread_id).await;
        let _guard = lock.lock_owned().await;
        let initial = self.conversation(thread_id).await?;
        let inst_id = initial.config.instance_id();
        let discover_lock = self.lock(&format!("discover:{inst_id}")).await;
        let _discover_guard = discover_lock.lock_owned().await;

        let c = self.conversation(thread_id).await?;
        self.ensure_idle_for_maintenance(thread_id, &c, false)
            .await?;
        self.deletions.barrier(&inst_id, &c.native_id)?;
        self.ensure_maintenance_unoccupied(Some(thread_id), &c.config, &c.native_id, "目标会话")
            .await?;

        let gemini_root = self.resolve_gemini_root(&c.config).await.ok_or_else(|| {
            error(
                503,
                "无法解析该实例的 Antigravity 本地目录，已取消重载并保留现有内容",
            )
        })?;
        let read_root = gemini_root.clone();
        let read_native_id = c.native_id.clone();
        let parsed = match tokio::task::spawn_blocking(move || {
            local_store::read_local_transcript_checked(&read_root, &read_native_id)
        })
        .await
        .context("磁盘转录预读任务异常")?
        {
            local_store::LocalTranscriptRead::Ok(parsed) => parsed,
            local_store::LocalTranscriptRead::NotFound => {
                return Err(error(
                    404,
                    "磁盘中未找到该会话的原生转录文件，已取消重载并保留现有内容",
                ));
            }
            local_store::LocalTranscriptRead::TooLarge => {
                return Err(error(
                    413,
                    "目标原生转录文件超过 32 MiB 读取上限，已取消重载并保留现有内容",
                ));
            }
            local_store::LocalTranscriptRead::Unreadable => {
                return Err(error(
                    422,
                    "无法解析目标原生转录文件或内容为空，已取消重载并保留现有内容",
                ));
            }
        };

        self.close_idle_runtime_for_maintenance(thread_id, &c.native_id)
            .await?;

        let (native_id, turns_count, file_len, mtime_ms) = {
            let mut saved = self.saved.lock().await;
            anyhow::ensure!(
                !self.storage_failed.load(Ordering::Acquire) && self.is_accepting(),
                error(503, "存储状态或服务生命周期已变化，取消本次重载")
            );
            let has_requests = self
                .requests
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|m| !m.is_empty());
            anyhow::ensure!(
                !has_requests,
                error(409, "目标会话出现待处理交互，取消本次重载")
            );
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .filter(|conv| !conv.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            anyhow::ensure!(
                conv.native_id == c.native_id && !conv.active() && !conv.compacting(),
                error(409, "目标会话状态已变化，取消本次重载")
            );
            self.deletions.barrier(&inst_id, &conv.native_id)?;
            let previous = conv.clone();
            Self::apply_preloaded_transcript(conv, parsed, true);
            let summary = (
                conv.native_id.clone(),
                conv.turns.len(),
                conv.local_transcript_len,
                conv.local_transcript_mtime_ms,
            );
            if let Err(err) = self.persist_locked(&mut saved, Some(thread_id)).await {
                if let Some(slot) = saved.conversations.get_mut(thread_id) {
                    *slot = previous;
                }
                return Err(err);
            }
            summary
        };
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.maintenance.antigravity_reload_thread_from_disk",
            json!({
                "threadId": thread_id,
                "nativeId": native_id,
                "reloaded": true,
                "turnsCount": turns_count,
                "localTranscriptLen": file_len,
            }),
        );
        self.remove_live_task_tracker(thread_id);
        self.publish(json!({
            "method": "remote/threadReverted",
            "params": { "threadId": thread_id },
        }));
        self.publish(json!({ "method": "remote/sidebarChanged" }));
        Ok(json!({
            "threadId": thread_id,
            "nativeId": native_id,
            "reloaded": true,
            "turnsCount": turns_count,
            "localTranscriptLen": file_len,
            "localTranscriptMtimeMs": mtime_ms,
        }))
    }

    /// 受控在线重绑指定空闲 Antigravity 会话的 `nativeId`（替代退出 Elves 后手工改 `harness.db`）：
    /// 遵循 `lifecycle_gate -> deletions.serial -> thread_lock -> discover:<inst_id>` 严格锁序，
    /// 必须通过空闲/空队列/无审批/无删除屏障/无重复归属/原与目标均无外部占用（Fail-Closed）与预读核验，
    /// 先以 `create_new` 写入唯一备份并清理过期备份，再单次持锁原子切换并落盘（失败自动回滚内存）。
    pub(crate) async fn admin_rebind_native_id(
        self: &Arc<Self>,
        thread_id: &str,
        new_native_id: &str,
        reason: Option<&str>,
    ) -> anyhow::Result<Value> {
        let new_native_id = new_native_id.trim();
        anyhow::ensure!(
            local_store::valid_native_id(new_native_id),
            error(400, "目标 nativeId 格式无效")
        );
        let sanitized_reason = sanitize_maintenance_reason(reason);

        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.is_accepting(),
            error(503, "Harness 正在关闭，无法执行在线维护操作")
        );
        let _deletion_serial = self.deletions.serial.lock().await;
        let lock = self.lock(thread_id).await;
        let _guard = lock.lock_owned().await;
        let initial = self.conversation(thread_id).await?;
        let inst_id = initial.config.instance_id();
        let discover_lock = self.lock(&format!("discover:{inst_id}")).await;
        let _discover_guard = discover_lock.lock_owned().await;

        let c = self.conversation(thread_id).await?;
        if c.is_side() {
            return Err(error(409, "侧边会话不支持重建原生绑定"));
        }
        self.ensure_idle_for_maintenance(thread_id, &c, true)
            .await?;
        anyhow::ensure!(
            c.native_id != new_native_id,
            error(
                409,
                "目标会话已指向该 nativeId，无需重绑；如需重新投影请使用 reloadThreadFromDisk"
            )
        );
        self.deletions.barrier(&inst_id, &c.native_id)?;
        self.deletions.barrier(&inst_id, new_native_id)?;
        {
            let saved = self.saved.lock().await;
            ensure_no_rebind_native_id_conflict(&saved, thread_id, &inst_id, new_native_id)?;
        }
        // 原会话允许当前线程自己持有的同 native_id 连接豁免；目标 new_native_id 绝不允许任何已有连接豁免！
        self.ensure_maintenance_unoccupied(Some(thread_id), &c.config, &c.native_id, "原会话")
            .await?;
        self.ensure_maintenance_unoccupied(None, &c.config, new_native_id, "目标 nativeId")
            .await?;

        let gemini_root = self
            .resolve_gemini_root(&c.config)
            .await
            .ok_or_else(|| error(503, "无法解析该实例的 Antigravity 本地目录，拒绝盲目重绑"))?;
        let verify_root = gemini_root.clone();
        let verify_id = new_native_id.to_owned();
        let (target_app_dir, target_transcript_read) = tokio::task::spawn_blocking(move || {
            let app_dir = local_store::detect_session_app_data_dir(&verify_root, &verify_id);
            let read = local_store::read_local_transcript_checked(&verify_root, &verify_id);
            (app_dir, read)
        })
        .await
        .context("目标原生轨迹预检任务异常")?;

        let preloaded_transcript = match target_transcript_read {
            local_store::LocalTranscriptRead::Ok(parsed) => Some(parsed),
            local_store::LocalTranscriptRead::TooLarge => {
                return Err(error(
                    413,
                    format!(
                        "目标 nativeId={new_native_id} 的本地转录超过 32 MiB 读取上限，拒绝重绑以避免清空正文"
                    ),
                ));
            }
            local_store::LocalTranscriptRead::Unreadable => {
                return Err(error(
                    422,
                    format!("目标 nativeId={new_native_id} 的本地转录损坏或无法解析，拒绝重绑"),
                ));
            }
            local_store::LocalTranscriptRead::NotFound => {
                anyhow::ensure!(
                    target_app_dir.is_some(),
                    error(
                        404,
                        format!(
                            "目标实例本地目录中未找到 nativeId={new_native_id} 的轨迹或转录，拒绝重绑"
                        )
                    )
                );
                None
            }
        };

        let now = now_ms();
        let backup_dir = self.directory.join("maintenance-backups");
        let safe_tid: String = thread_id
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        let backup_payload = json!({
            "backedUpAtMs": now,
            "action": "rebindAntigravityNativeId",
            "threadId": thread_id,
            "oldNativeId": c.native_id,
            "newNativeId": new_native_id,
            "reason": sanitized_reason,
            "previousConversation": c,
            "previousTurns": c.turns,
        });
        let backup_bytes = serde_json::to_vec_pretty(&backup_payload)?;
        let backup_path = tokio::task::spawn_blocking(move || {
            write_unique_maintenance_backup(&backup_dir, &safe_tid, now, &backup_bytes)
        })
        .await
        .context("维护备份任务异常")??;

        self.close_idle_runtime_for_maintenance(thread_id, &c.native_id)
            .await?;

        let old_native_id = c.native_id.clone();
        let reloaded = preloaded_transcript.is_some();
        let (final_native_id, turns_count, file_len, mtime_ms) = {
            let mut saved = self.saved.lock().await;
            anyhow::ensure!(
                !self.storage_failed.load(Ordering::Acquire) && self.is_accepting(),
                error(503, "存储状态或服务生命周期已变化，取消本次重绑")
            );
            let has_requests = self
                .requests
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|m| !m.is_empty());
            anyhow::ensure!(
                !has_requests,
                error(409, "目标会话出现待处理交互，取消本次重绑")
            );
            ensure_no_rebind_native_id_conflict(&saved, thread_id, &inst_id, new_native_id)?;
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .filter(|conv| !conv.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            anyhow::ensure!(
                conv.native_id == old_native_id
                    && !conv.active()
                    && !conv.compacting()
                    && conv.remote_queue.messages.is_empty()
                    && conv.remote_queue.edits.is_empty(),
                error(409, "目标会话状态或队列已变化，取消本次重绑")
            );
            self.deletions.barrier(&inst_id, &old_native_id)?;
            self.deletions.barrier(&inst_id, new_native_id)?;
            let previous = conv.clone();
            conv.native_id = new_native_id.to_owned();
            conv.passive_wakeup.reset_all();
            // 清除旧轨迹残留的模型、思考深度、压缩模型回退与原生 /goal 能力缓存，避免串用旧状态。
            conv.model.clear();
            conv.effort.clear();
            conv.compaction_model_restore = None;
            conv.supports_native_goal = None;
            conv.supports_native_fork = None;
            conv.supports_native_fork_history = None;
            conv.supports_native_side = None;
            conv.goal = Value::Null;
            conv.token_usage = Value::Null;
            conv.observed_usage_step = None;
            conv.context_updated_at_ms = 0;
            conv.rewound_transcript_len = None;
            conv.edit_history_head = "agy-head-0".into();
            conv.updated_at = now;
            if let Some(parsed) = preloaded_transcript {
                Self::apply_preloaded_transcript(conv, parsed, false);
            } else {
                conv.local_transcript_mtime_ms = 0;
                conv.local_transcript_len = 0;
                conv.local_projection_version = 0;
                conv.observed_checkpoint_step = None;
                conv.turns.clear();
                conv.history_loaded = false;
            }
            let summary = (
                conv.native_id.clone(),
                conv.turns.len(),
                conv.local_transcript_len,
                conv.local_transcript_mtime_ms,
            );
            if let Err(err) = self.persist_locked(&mut saved, Some(thread_id)).await {
                if let Some(slot) = saved.conversations.get_mut(thread_id) {
                    *slot = previous;
                }
                return Err(err);
            }
            summary
        };
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.maintenance.antigravity_rebind_native_id",
            json!({
                "threadId": thread_id,
                "oldNativeId": old_native_id,
                "newNativeId": final_native_id,
                "backupPath": backup_path.display().to_string(),
                "reason": sanitized_reason,
                "reloaded": reloaded,
                "turnsCount": turns_count,
            }),
        );
        self.remove_live_task_tracker(thread_id);
        self.publish(json!({
            "method": "remote/threadReverted",
            "params": { "threadId": thread_id },
        }));
        self.publish(json!({ "method": "remote/sidebarChanged" }));
        Ok(json!({
            "threadId": thread_id,
            "oldNativeId": old_native_id,
            "newNativeId": final_native_id,
            "backupPath": backup_path.display().to_string(),
            "reloaded": reloaded,
            "turnsCount": turns_count,
            "localTranscriptLen": file_len,
            "localTranscriptMtimeMs": mtime_ms,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_turn(turn_id: &str, text: &str) -> Value {
        json!({
            "id": turn_id,
            "status": "completed",
            "items": [
                {
                    "id": format!("{turn_id}-u"),
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": text }]
                },
                {
                    "id": format!("{turn_id}-a"),
                    "type": "agentMessage",
                    "text": format!("回复：{text}")
                }
            ]
        })
    }

    #[tokio::test]
    async fn opt060_h1_admin_inspect_thread_cold_session_zero_hydration() {
        let dir = tempfile::tempdir().unwrap();
        let fake_gemini = tempfile::tempdir().unwrap();
        let nid = "a060a060-1111-4222-8333-444444444401";
        let tid = format!("antigravity-{nid}");

        {
            let ctrl = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
            let agy = ctrl.engines.antigravity();
            agy.test_create_conversation_and_save(
                &tid,
                nid,
                "OPT-060 冷会话诊断",
                sample_turn("t-0", "第一轮"),
            )
            .await
            .unwrap();
            agy.test_push_turn_and_save(&tid, sample_turn("t-1", "第二轮"))
                .await
                .unwrap();
        }

        // 重启后该会话处于未加载冷态（TurnSlot 未唤醒、session-store.db 有 2 轮元数据）。
        let restarted = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let agy = restarted.engines.antigravity();
        *agy.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
        assert_eq!(agy.turn_cache.stats().loaded_sessions, 0);
        assert_eq!(agy.test_is_turns_loaded(&tid), Some(false));

        let inspected = agy.admin_inspect_thread(&tid).await.unwrap();
        assert_eq!(
            inspected["memory"]["turnsCount"],
            json!(2),
            "冷会话 inspect_thread 必须通过 SQLite 轻元数据返回精确 turnsCount"
        );
        assert_eq!(
            agy.turn_cache.stats().loaded_sessions,
            0,
            "OPT-060 H-1：只读 admin_inspect_thread 绝不得唤醒冷会话 TurnSlot"
        );
        {
            let snap = agy.saved.read_snapshot();
            let conv = snap.conversations.get(&tid).unwrap();
            assert!(!conv.turns.has_pinned_view(), "读快照上绝不得驻留 view_pin");
            let saved = agy.saved.lock().await;
            let live_conv = saved.conversations.get(&tid).unwrap();
            assert!(
                !live_conv.turns.has_pinned_view(),
                "权威存档上绝不得驻留 view_pin"
            );
        }

        // SQLite 无 session_meta 记录的冷会话保守返回 0，同样零唤醒、零 view_pin。
        {
            let conn = rusqlite::Connection::open(
                dir.path()
                    .join(crate::session_store_bridge::SESSION_STORE_DB_FILE),
            )
            .unwrap();
            conn.execute(
                "DELETE FROM session_meta WHERE session_id = ?1",
                rusqlite::params![&tid],
            )
            .unwrap();
        }
        let inspected_missing_meta = agy.admin_inspect_thread(&tid).await.unwrap();
        assert_eq!(
            inspected_missing_meta["memory"]["turnsCount"],
            json!(0),
            "SQLite 无记录的冷会话应保守返回 0 而不读盘解析"
        );
        assert_eq!(agy.turn_cache.stats().loaded_sessions, 0);
        assert!(
            !agy.saved
                .read_snapshot()
                .conversations
                .get(&tid)
                .unwrap()
                .turns
                .has_pinned_view()
        );

        // 热态（内存中已加载 3 轮）时直接读取 loaded_len()，返回最新内存轮数。
        {
            let mut saved = agy.saved.lock().await;
            let conv = saved.conversations.get_mut(&tid).unwrap();
            conv.turns = vec![
                sample_turn("t-hot-0", "热一"),
                sample_turn("t-hot-1", "热二"),
                sample_turn("t-hot-2", "热三"),
            ]
            .into();
        }
        let inspected_hot = agy.admin_inspect_thread(&tid).await.unwrap();
        assert_eq!(inspected_hot["memory"]["turnsCount"], json!(3));
    }
}
