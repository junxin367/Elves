use super::super::*;
use crate::item_ref::FrameRef;

impl HarnessController {
    pub(crate) async fn fill_context_usage_missing(
        &self,
        thread_id: String,
        value: Value,
    ) -> Value {
        let live_home = self.engines.codex().live_codex_home_dir().await;
        let settings_path = self.state_dir.join("settings.json");
        let fallback = value.clone();
        tokio::task::spawn_blocking(move || {
            let home = live_home.unwrap_or_else(|| {
                crate::codex_home::codex_home_dir_for_settings_path(settings_path)
            });
            context_usage::fill_missing(&home, &thread_id, value)
        })
        .await
        .unwrap_or(fallback)
    }

    pub(crate) async fn codex_session_metrics_fallback(&self, id: String) -> Value {
        let live_home = self.engines.codex().live_codex_home_dir().await;
        let settings_path = self.state_dir.join("settings.json");
        let timing_directory = self.state_dir.clone();
        let first_token = self.engines.codex().session_first_token(&id).await;
        let live_turn = self.engines.codex().session_live_turn(&id).await;
        let attached = self.engines.codex().any_side(&id).await;
        tokio::task::spawn_blocking(move || {
            let home = live_home.unwrap_or_else(|| {
                crate::codex_home::codex_home_dir_for_settings_path(settings_path)
            });
            session_metrics::codex_thread_live_at(
                &timing_directory,
                &home,
                &id,
                first_token,
                attached,
                live_turn,
            )
        })
        .await
        .unwrap_or(Value::Null)
    }

    pub(crate) async fn diagnostic_enabled_instance_ids(&self) -> Vec<String> {
        let settings = self
            .engines
            .shared_settings()
            .snapshot()
            .await
            .ok()
            .and_then(|snap| snap.get("settings").cloned())
            .unwrap_or_else(|| json!({}));
        if let Some(map) = settings["sessionInstances"].as_object() {
            let mut ids: Vec<String> = map
                .iter()
                .filter_map(|(id, val)| (val.as_bool() == Some(true)).then(|| id.clone()))
                .collect();
            ids.sort_by(|a, b| {
                (a != "codex:local")
                    .cmp(&(b != "codex:local"))
                    .then_with(|| a.cmp(b))
            });
            return ids;
        }
        let session_types = settings["sessionTypes"].as_object();
        let codex_type_on = session_types
            .and_then(|m| m.get("codex"))
            .and_then(Value::as_bool)
            != Some(false);
        let claude_type_on = session_types
            .and_then(|m| m.get("claude"))
            .and_then(Value::as_bool)
            == Some(true);
        let agy_type_on = session_types
            .and_then(|m| m.get("antigravity"))
            .and_then(Value::as_bool)
            == Some(true);
        if let Some(environments) = preferences::peek_or_local(&self.state_dir).await {
            let catalog = instances::catalog(&environments);
            let mut codex_installed = catalog
                .iter()
                .any(|item| item.id == "codex:local" && item.installed);
            #[cfg(test)]
            if self.engines.test_backend().is_some() {
                codex_installed = true;
            }
            let mut ids = Vec::new();
            if codex_installed && codex_type_on {
                ids.push("codex:local".to_owned());
            }
            for item in &catalog {
                if !item.ready {
                    continue;
                }
                let allow = match item.backend.as_str() {
                    "claude" => claude_type_on || !codex_installed,
                    "antigravity" => agy_type_on || !codex_installed,
                    _ => false,
                };
                if allow && !ids.iter().any(|existing| existing == &item.id) {
                    ids.push(item.id.clone());
                }
            }
            return ids;
        }
        if codex_type_on {
            vec!["codex:local".to_owned()]
        } else {
            Vec::new()
        }
    }

    pub(crate) async fn harness_diagnostics(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let thread_id = payload["threadId"]
            .as_str()
            .filter(|id| notification_thread_id(&json!(id)).is_some())
            .map(str::to_owned);
        let mut enabled_instance_ids = self.diagnostic_enabled_instance_ids().await;
        // 目标会话所属实例若未在当前启用列表中，按需补入该实例以保证单会话定位完整。
        let target_instance_id = if let Some(id) = thread_id.as_deref() {
            if claude::Claude::owns_id(id) {
                self.engines.claude().instance_id(id).await.ok()
            } else if antigravity::Antigravity::owns_id(id) {
                self.engines.antigravity().instance_id(id).await.ok()
            } else {
                Some("codex:local".to_owned())
            }
        } else {
            None
        };
        if let Some(inst_id) = target_instance_id
            && !inst_id.is_empty()
            && !enabled_instance_ids
                .iter()
                .any(|existing| existing == &inst_id)
        {
            enabled_instance_ids.push(inst_id);
        }
        let sidebar = self
            .call_backend(
                "sidebar",
                json!({"enabledInstanceIds":enabled_instance_ids}),
                authorization,
            )
            .await?;
        let mut target = Value::Null;
        let mut detail = Value::Null;
        let mut related = Value::Null;
        let mut thread_read_error = Value::Null;
        let mut related_threads_error = Value::Null;
        let mut related_for_id = Value::Null;
        if let Some(id) = thread_id.as_deref() {
            target = ["recent", "pinnedThreads"]
                .into_iter()
                .flat_map(|key| sidebar[key].as_array().into_iter().flatten())
                .find(|row| row["id"].as_str() == Some(id))
                .cloned()
                .unwrap_or(Value::Null);
            match self
                .call_backend("thread", json!({"threadId":id}), authorization)
                .await
            {
                Ok(value) => {
                    detail = value;
                    related_for_id = detail["thread"]["parentThreadId"]
                        .as_str()
                        .or_else(|| detail["thread"]["attachedToThreadId"].as_str())
                        .unwrap_or(id)
                        .into();
                }
                Err(error) => {
                    thread_read_error = json!(format!("{error:#}"));
                    related_for_id = json!(id);
                }
            }
            let related_id = related_for_id.as_str().unwrap_or(id);
            match self
                .call_backend(
                    "relatedThreads",
                    json!({"threadId":related_id}),
                    authorization,
                )
                .await
            {
                Ok(value) => related = value,
                Err(error) => related_threads_error = json!(format!("{error:#}")),
            }
        }
        let unknown_unread_ids = ["recent", "pinnedThreads"]
            .into_iter()
            .flat_map(|key| sidebar[key].as_array().into_iter().flatten())
            .filter_map(|row| {
                row["hasUnreadTurn"]
                    .is_null()
                    .then(|| row["id"].as_str())
                    .flatten()
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>();
        Ok(json!({
            "ok":true,
            "capturedAtMs":elves_core::now_ms(),
            "buildId":crate::assets::DIAGNOSTIC_BUILD_ID,
            "version":crate::version::VERSION,
            "runtime":{
                "desktop":true,
                "desktopRunning":self.auth.is_desktop_running(),
                "serviceConnected":self.engines.is_harness_connected(),
                "codexHarnessEnabled":self.engines.codex().enabled.load(Ordering::Acquire),
                "closing":self.tunnel.is_closing(),
                "desktopPort":self.auth.desktop_port()
            },
            "priority":{
                "ids":sidebar["recentPriorityIds"],
                "clearableIds":sidebar["recentPriorityClearableIds"],
                "unknownUnreadIds":unknown_unread_ids,
                "sideThreadsComplete":sidebar["sideThreadsComplete"],
                "sideThreadsError":sidebar["sideThreadsError"]
            },
            "persistentSides":{
                "ids":sidebar["sideThreadIds"],
                "unread":sidebar["unreadSideThreads"]
            },
            "target":{
                "requestedId":thread_id,
                "foundInSidebar":!target.is_null(),
                "relatedForId":related_for_id,
                "sidebar":target,
                "threadRead":detail["thread"],
                "threadReadError":thread_read_error,
                "relatedThreads":related,
                "relatedThreadsError":related_threads_error
            }
        }))
    }

    /// 返回已登记的全部本地受信任项目根目录（纯本地存储 + 自动发现项目缓存 + .codex-global-state.json + 三端内存会话快照，零 RPC/冷启动），
    /// 供只读单文件访问与历史消息编辑保留跨项目绝对路径 mention 时做严格工作区边界校验。
    pub(crate) async fn registered_local_project_roots(&self) -> Vec<PathBuf> {
        let extra = self
            .engines
            .claude()
            .registered_conversation_roots()
            .into_iter()
            .chain(self.engines.antigravity().registered_conversation_roots());
        self.engines
            .codex()
            .registered_local_project_roots_with_sessions(extra)
            .await
    }

    pub(crate) async fn hydrate_priority_unread_state(
        &self,
        sidebar: &mut Value,
        requested: &HashSet<&str>,
        authorization: &HarnessAuthorization,
    ) {
        let targets = ["recent", "pinnedThreads"]
            .into_iter()
            .flat_map(|key| {
                sidebar[key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| {
                        let id = notification_thread_id(&row["id"])?;
                        (requested.contains(id) && row["hasUnreadTurn"].is_null())
                            .then(|| id.to_owned())
                    })
            })
            .collect::<HashSet<_>>();
        if targets.is_empty() {
            return;
        }

        // 用户要求优先事项清除必须依据实际已读状态；原生 thread/list 对 notLoaded 会话不返回已读字段，
        // 这里只补读本次目标，读取失败继续保留 null，不能把未知状态直接当成已读。
        let started = Instant::now();
        let target_count = targets.len();
        let mut resolved = HashMap::new();
        let mut failure_count = 0usize;
        let mut failure_samples = Vec::new();
        let record_failure = |samples: &mut Vec<Value>,
                              count: &mut usize,
                              thread_id: &str,
                              stage: &str,
                              detail: Value| {
            *count += 1;
            if samples.len() < 32 {
                samples.push(json!({"threadId":thread_id,"stage":stage,"detail":detail}));
            }
        };
        // 使用有界并发补读多个未加载目标，避免批量清除时按 O(N) 串行等待。
        const HYDRATE_CONCURRENCY: usize = 8;
        use futures_util::StreamExt;
        let outcomes = stream::iter(targets)
            .map(|id| async move {
                let result = self
                    .call_backend("thread", json!({"threadId":id}), authorization)
                    .await;
                (id, result)
            })
            .buffer_unordered(HYDRATE_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        for (id, result) in outcomes {
            let value = match result {
                Ok(value) => value,
                Err(error) => {
                    let message = error.to_string().chars().take(512).collect::<String>();
                    record_failure(
                        &mut failure_samples,
                        &mut failure_count,
                        &id,
                        "thread_read_error",
                        json!({"message":message}),
                    );
                    continue;
                }
            };
            let thread = &value["thread"];
            if thread["id"].as_str() != Some(id.as_str()) {
                record_failure(
                    &mut failure_samples,
                    &mut failure_count,
                    &id,
                    "thread_identity_mismatch",
                    json!({"returnedId":thread["id"]}),
                );
                continue;
            }
            let Some(unread) = thread["hasUnreadTurn"].as_bool() else {
                record_failure(
                    &mut failure_samples,
                    &mut failure_count,
                    &id,
                    "unread_state_missing",
                    json!({"hasUnreadTurn":thread["hasUnreadTurn"],"readState":thread["readState"]}),
                );
                continue;
            };
            resolved.insert(id, (unread, thread["readState"].clone()));
        }

        for key in ["recent", "pinnedThreads"] {
            for row in sidebar[key].as_array_mut().into_iter().flatten() {
                let Some(id) = notification_thread_id(&row["id"]) else {
                    continue;
                };
                let Some((unread, read_state)) = resolved.get(id) else {
                    continue;
                };
                row["hasUnreadTurn"] = json!(*unread);
                if !read_state.is_null() {
                    row["readState"] = read_state.clone();
                }
            }
        }
        let mut requested_sample = requested.iter().copied().take(32).collect::<Vec<_>>();
        requested_sample.sort_unstable();
        let _ = self.diagnostic_logger.append(
            "remote_access.priority_unread_hydration",
            json!({
                "requestId":authorization.request_id,
                "deviceId":authorization.device.id,
                "requestedCount":requested.len(),
                "requestedIdsSample":requested_sample,
                "targetCount":target_count,
                "resolvedCount":resolved.len(),
                "failureCount":failure_count,
                "failureSamples":failure_samples,
                "durationMs":started.elapsed().as_millis(),
            }),
        );
    }

    pub(crate) fn publish_backend_event(&self, source: &str, mut event: Value) {
        let should_remove_scheduled = event["method"] == "thread/deleted"
            || (event["method"] == "remote/sideIdleReleased"
                && event["params"]["ephemeral"] == true);
        if event["method"] == "thread/deleted"
            && let Some(id) = event["params"]["threadId"].as_str()
        {
            // 仅永久删除会话时清理旁路引用索引；临时侧边闲置释放（sideIdleReleased）仍可恢复历史查看，不得误删索引。
            self.engines.quote_refs().remove_thread(id);
        }
        if should_remove_scheduled && let Some(id) = event["params"]["threadId"].as_str() {
            let scheduled_messages = self.engines.scheduled_messages().clone();
            let id = id.to_owned();
            tokio::spawn(async move {
                scheduled_messages.remove_thread(&id).await;
            });
        }
        // Codex 在原生投影接受事件时维护名单；不能在轮询转发历史事件时再次加入已清除项。
        if source == "claude"
            && let Some(id) = event["params"]["threadId"].as_str()
            && claude::Claude::owns_id(id)
            && !claude::Claude::is_subagent_id(id)
        {
            let priority = &self.engines.codex().recent_priority;
            match event["method"].as_str() {
                Some("thread/deleted") => priority.forget(id),
                Some("thread/started" | "turn/started") => priority.promote(id),
                Some("remote/requestsChanged")
                    if event["params"]["requests"]
                        .as_array()
                        .is_some_and(|requests| !requests.is_empty()) =>
                {
                    priority.promote(id)
                }
                Some("remote/sidebarChanged") if event["params"]["reason"] == "unread" => {
                    // 用户要求（OPT-017）：在事件对外广播前单点 promote + 推进 revision，
                    // 保证跨窗口收到 unread 后拉取侧栏即可拿到位于队头的优先事项。
                    priority.promote(id);
                    priority.runtime_changed();
                }
                Some("turn/completed" | "remote/requestsChanged" | "remote/sidebarChanged") => {
                    priority.runtime_changed()
                }
                _ => {}
            }
        }
        if source == "antigravity"
            && let Some(id) = event["params"]["threadId"].as_str()
            && antigravity::Antigravity::owns_id(id)
            && !antigravity::Antigravity::is_subagent_id(id)
        {
            let priority = &self.engines.codex().recent_priority;
            // 侧边会话本身不进入 RecentPriority 主名单；其执行与待处理审批事件按父子归属提升所属主会话。
            let side_parent = self.engines.antigravity().side_parent_id(id);
            let target_id = side_parent.as_deref().unwrap_or(id);
            match event["method"].as_str() {
                Some("thread/deleted") => {
                    if side_parent.is_none() {
                        priority.forget(id);
                    } else {
                        priority.runtime_changed();
                    }
                }
                Some("thread/started") if side_parent.is_some() => priority.runtime_changed(),
                Some("thread/started" | "turn/started") => priority.promote(target_id),
                Some("thread/status/changed") => {
                    let status_type = event["params"]["status"]["type"]
                        .as_str()
                        .or_else(|| event["params"]["status"].as_str())
                        .unwrap_or("");
                    if matches!(status_type, "active" | "inProgress" | "running") {
                        priority.promote(target_id);
                    } else {
                        priority.runtime_changed();
                    }
                }
                Some("remote/requestsChanged")
                    if event["params"]["requests"]
                        .as_array()
                        .is_some_and(|requests| !requests.is_empty()) =>
                {
                    priority.promote(target_id);
                }
                Some("remote/sidebarChanged") if event["params"]["reason"] == "unread" => {
                    priority.promote(target_id);
                    priority.runtime_changed();
                }
                Some("turn/completed" | "remote/requestsChanged" | "remote/sidebarChanged") => {
                    priority.runtime_changed();
                }
                _ => {}
            }
        }
        // 用户要求（2026-12-04）：Codex、Claude、Antigravity 三端实时事件统一在唯一出口登记队列与正文图片/文件附件，
        // 避免统一暂存原图（localPath）在 Claude/Antigravity 的 thread/queue/changed 或 claude/history/updated 中漏掉 remoteImages。
        if let Some(tid) = event
            .pointer("/params/threadId")
            .and_then(Value::as_str)
            .or_else(|| {
                event
                    .pointer("/params/turn/threadId")
                    .and_then(Value::as_str)
            })
            .or_else(|| event.pointer("/params/thread/id").and_then(Value::as_str))
            .filter(|id| !id.is_empty())
            && !self.engines.quote_refs().is_thread_loaded(tid)
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            // 遇到冷态会话事件时在后台异步预热该会话旁路缓存（绝不阻塞实时事件热路径）。
            let quote_refs_warm = self.engines.quote_refs().clone();
            let tid_owned = tid.to_owned();
            handle.spawn_blocking(move || {
                quote_refs_warm.ensure_thread_loaded(&tid_owned);
            });
        }
        self.attach_event_images(&mut event);
        // OPT-007 WP-A：核实 `_runtimeSource` 在生产区无任何读点，停止写入广播事件与 Journal 回放缓存。
        self.publish_event(event);
    }

    pub(crate) async fn event_for_device(&self, device_id: &str, event: Arc<Value>) -> Value {
        let suppressed = FrameRef::new(event.as_ref())
            .target_device()
            .is_some_and(|id| id != device_id);
        if suppressed {
            // 设备定向事件仍保留连续序号；屏蔽其他设备的内容时用空心跳占位，且不克隆原载荷。
            return json!({"method":"remote/heartbeat","channelEpoch":event["channelEpoch"],
                "channelSequence":event["channelSequence"]});
        }
        let is_claude_event = event["method"]
            .as_str()
            .is_some_and(|method| method.starts_with("claude/"))
            || event
                .pointer("/params/threadId")
                .and_then(Value::as_str)
                .or_else(|| {
                    event
                        .pointer("/params/turn/threadId")
                        .and_then(Value::as_str)
                })
                .or_else(|| event.pointer("/params/thread/id").and_then(Value::as_str))
                .is_some_and(claude::Claude::owns_id);
        let profile = if is_claude_event {
            crate::public_sanitize::SanitizeProfile::ClaudeCompat
        } else {
            crate::public_sanitize::SanitizeProfile::Strict
        };
        let mut event = Arc::unwrap_or_clone(event);
        crate::public_sanitize::sanitize_public_frame_with_profile(&mut event, profile);
        event
    }

    pub(crate) async fn replay_for_device(&self, device_id: &str, mut replay: Value) -> Value {
        if let Some(events) = replay["events"].as_array_mut() {
            for event in events {
                let owned = std::mem::take(event);
                *event = self.event_for_device(device_id, Arc::new(owned)).await;
            }
        }
        replay
    }
}
