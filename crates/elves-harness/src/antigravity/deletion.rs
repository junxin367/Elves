use super::*;
use crate::session_deletion::{self as permanent, Record};

impl Antigravity {
    pub(super) async fn check_permanent_deletion(&self, id: &str) -> anyhow::Result<()> {
        let saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get(id)
            .filter(|c| !c.deleted)
            .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
        let inst_id = c.config.instance_id();
        if !c.native_id.is_empty() {
            self.deletions.barrier(&inst_id, &c.native_id)?;
        }
        for old_id in &c.superseded_native_ids {
            self.deletions.barrier(&inst_id, old_id)?;
        }
        Ok(())
    }

    async fn native_delete_call(
        &self,
        config: &EnvConfig,
        mut request: Value,
    ) -> anyhow::Result<Value> {
        config.validate()?;
        if config.is_local() {
            let root = directories::BaseDirs::new()
                .context("无法确定本机用户目录")?
                .home_dir()
                .join(".gemini");
            tokio::task::spawn_blocking(move || permanent::agy::call(&root, request))
                .await
                .context("本机会话清理任务异常结束")
        } else {
            request["executable"] = json!(config.executable);
            permanent::wsl(&config.distribution, &config.user, request).await
        }
    }

    async fn deletion_plan(&self, c: &Conversation, check_idle: bool) -> anyhow::Result<Value> {
        let (primary_id, extra_ids): (String, Vec<String>) = if !c.native_id.is_empty() {
            (c.native_id.clone(), c.superseded_native_ids.clone())
        } else if let Some((first, rest)) = c.superseded_native_ids.split_first() {
            (first.clone(), rest.to_vec())
        } else {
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
            .map_err(|e| error(503, format!("无法准备原生会话删除，本次未删除：{e}")))?;
        permanent::checked(reply)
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
        // 先只读发现关联范围；本服务已确认空闲的 CLI 尚未退出时，磁盘状态可能尚未刷新。
        let discover_started = Instant::now();
        let initial = self.deletion_plan(c, false).await?;
        let discover_ms = discover_started.elapsed().as_millis() as u64;
        let native_ids = permanent::ids(&initial)?;
        for id in &native_ids {
            self.deletions.barrier(&c.config.instance_id(), id)?;
        }
        let mut affected: Vec<Conversation> = self
            .saved
            .lock()
            .await
            .conversations
            .values()
            .filter(|child| {
                !child.deleted
                    && child.config.instance_id() == c.config.instance_id()
                    && (child.id == c.id
                        || native_ids.contains(&child.native_id)
                        || child
                            .superseded_native_ids
                            .iter()
                            .any(|old_id| native_ids.contains(old_id)))
            })
            .cloned()
            .collect();
        affected.sort_by(|a, b| a.id.cmp(&b.id));
        let mut locks = Vec::new();
        for child in &affected {
            if child.id != c.id {
                locks.push(self.lock(&child.id).await.lock_owned().await);
            }
        }
        for child in &affected {
            self.deletion_idle(&self.conversation(&child.id).await?)
                .await?;
        }
        // 与本实例的后台只读会话发现互斥（保持 conv_lock -> discover:<inst_id> 锁顺序避免死锁），
        // 避免删除准备与落盘期间被后台发现并发重导入正待删除的会话或触碰本地摘要库。
        let lock_wait_started = Instant::now();
        let discovery_gate = self
            .lock(&format!("discover:{}", c.config.instance_id()))
            .await;
        let _discovery_guard = discovery_gate.lock().await;
        let discover_lock_wait_ms = lock_wait_started.elapsed().as_millis() as u64;
        let owned: HashSet<String> = {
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
        let mut busy: Vec<String> = serde_json::from_value(initial["busyIds"].clone())?;
        if busy.iter().any(|id| !owned.contains(id)) {
            // 若首次只读发现恰好撞上正在收尾的后台 discover_in，持有 discover 锁后只读复核一次。
            let refreshed = self.deletion_plan(c, false).await?;
            if permanent::ids(&refreshed)? != native_ids {
                return Err(error(409, "关联子会话范围已变化，本次未删除，请重新核对"));
            }
            busy = serde_json::from_value(refreshed["busyIds"].clone())?;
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
                let mut runtimes = self.runtimes.lock().await;
                match runtimes.get(&child.id) {
                    Some(rt) if rt.native_session_id != child.native_id => {
                        return Err(error(409, "原生连接身份已变化，本次未删除"));
                    }
                    Some(_) => runtimes.remove(&child.id),
                    None => None,
                }
            };
            if let Some(runtime) = runtime {
                if runtime.client.is_live()
                    && let Err(e) = runtime
                        .client
                        .session_close(&runtime.native_session_id)
                        .await
                {
                    // 已从 self.runtimes 摘除的空闲连接若 session/close 失败，须强制收尾防止孤儿进程永久占用会话，
                    // 同时仍 Fail-Closed 返回 503 取消本次删除。
                    runtime.client.close().await;
                    return Err(error(503, format!("无法关闭空闲原生连接，本次未删除：{e}")));
                }
                if let Err(e) = runtime.client.close_idle_for_deletion().await {
                    // stdin EOF 后 10s 未正常退出时强制终止卡死子进程以防孤儿泄露与永久自锁，仍 Fail-Closed 取消本次删除。
                    runtime.client.close().await;
                    return Err(error(
                        503,
                        format!("无法确认空闲原生连接已保存退出，本次未删除：{e}"),
                    ));
                }
            }
        }
        let close_idle_ms = close_started.elapsed().as_millis() as u64;
        let prepare_started = Instant::now();
        let plan = self.deletion_plan(c, true).await?;
        let prepare_ms = prepare_started.elapsed().as_millis() as u64;
        if permanent::ids(&plan)? != native_ids {
            return Err(error(409, "关联子会话范围已变化，本次未删除，请重新核对"));
        }
        for child in &affected {
            self.deletion_idle(&self.conversation(&child.id).await?)
                .await?;
        }
        let native_id_count = native_ids.len();
        let mut record = Record {
            thread_id: c.id.clone(),
            instance_id: c.config.instance_id(),
            thread_ids: affected.iter().map(|c| c.id.clone()).collect(),
            native_ids,
            device_id: authorization.device.id.clone(),
            request_id: authorization.request_id.clone(),
            state: "pending".into(),
            plan,
            environment: serde_json::to_value(&c.config)?,
            payload_hash: crate::hash(&json!(["deleteThread", payload]).to_string()),
        };
        authorization.check().await?;
        self.deletions
            .save_async(record.clone())
            .await
            .map_err(|e| error(503, format!("无法保存删除意图，本次未删除：{e}")))?;
        let execute_started = Instant::now();
        let reply = self
            .native_delete_call(
                &c.config,
                json!({
                    "backend": "antigravity",
                    "action": "delete",
                    "plan": record.plan,
                    "deferTrashCleanup": c.config.is_local(),
                }),
            )
            .await
            .map_err(|e| permanent::unknown(format!("原生删除结果未知：{e}")))?;
        let execute_ms = execute_started.elapsed().as_millis() as u64;
        if reply["ok"] != true || reply["deleted"] != true {
            if reply["changed"] == false {
                self.deletions
                    .remove_unsent_async(&c.id)
                    .await
                    .map_err(|e| permanent::unknown(e.to_string()))?;
                return Err(error(
                    409,
                    reply["message"].as_str().unwrap_or("原生会话未删除"),
                ));
            }
            return Err(permanent::unknown(
                reply["message"].as_str().unwrap_or("原生删除结果未知"),
            ));
        }
        let deferred_trash = reply["deferredTrash"] == true;
        record.state = "deleted".into();
        record.plan = Value::Null;
        self.deletions
            .save_async(record.clone())
            .await
            .map_err(|e| permanent::unknown(e.to_string()))?;
        let finish_started = Instant::now();
        let result = self.finish_permanent_deletion(record).await;
        let finish_ms = finish_started.elapsed().as_millis() as u64;
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "antigravity.permanent_deletion_timing",
            json!({
                "threadId": c.id,
                "instanceId": c.config.instance_id(),
                "nativeIdCount": native_id_count,
                "discoverMs": discover_ms,
                "discoverLockWaitMs": discover_lock_wait_ms,
                "closeIdleMs": close_idle_ms,
                "prepareMs": prepare_ms,
                "executeMs": execute_ms,
                "finishMs": finish_ms,
                "totalMs": total_started.elapsed().as_millis() as u64,
                "deferredTrash": deferred_trash,
            }),
        );
        Ok(result)
    }

    async fn finish_permanent_deletion(&self, mut record: Record) -> Value {
        let mut saved = self.saved.lock().await;
        let ids: Vec<String> = saved
            .conversations
            .values()
            .filter(|c| {
                c.config.instance_id() == record.instance_id
                    && (c.id == record.thread_id
                        || record.native_ids.contains(&c.native_id)
                        || c.superseded_native_ids
                            .iter()
                            .any(|old_id| record.native_ids.contains(old_id)))
            })
            .map(|c| c.id.clone())
            .collect();
        for id in &ids {
            let c = saved.conversations.get_mut(id).unwrap();
            c.deleted = true;
            c.turns.clear();
            c.superseded_native_ids.clear();
            c.rewound_transcript_len = None;
            c.remote_queue = queue::AntigravityQueue::default();
            c.goal = Value::Null;
            c.active_turn_id = None;
            c.compaction = Value::Null;
        }
        let mut partial = self.persist_locked(&mut saved, None).await.is_err();
        drop(saved);
        for id in &ids {
            match std::fs::remove_file(self.directory.join(TURNS_DIR).join(format!("{id}.json"))) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => partial = true,
            }
            self.runtimes.lock().await.remove(id);
            self.requests.lock().await.remove(id);
            self.syncing_discovered.lock().await.remove(id);
            self.subagent_discovery_cache.lock().await.remove(id);
            self.publish(json!({"method":"thread/deleted","params":{"threadId":id}}));
        }
        if !partial {
            record.state = "cleaned".into();
            record.plan = Value::Null;
            partial = self.deletions.save_async(record.clone()).await.is_err();
        }
        permanent::result(&record.thread_id, partial)
    }

    pub(super) async fn reconcile_deletion(&self, mut record: Record) -> anyhow::Result<Value> {
        if record.state == "pending" {
            let config: EnvConfig = serde_json::from_value(record.environment.clone())?;
            anyhow::ensure!(
                config.instance_id() == record.instance_id,
                "删除回执所属实例不匹配"
            );
            let value = self
                .native_delete_call(
                    &config,
                    json!({"backend":"antigravity","action":"verify","plan":record.plan}),
                )
                .await?;
            if value["ok"] != true || value["deleted"] != true {
                return Err(permanent::unknown(
                    value["message"]
                        .as_str()
                        .unwrap_or("原生删除尚未全部确认，请核对原会话；不会重发删除"),
                ));
            }
            record.state = "deleted".into();
            record.plan = Value::Null;
            self.deletions.save_async(record.clone()).await?;
        }
        Ok(self.finish_permanent_deletion(record).await)
    }

    pub(crate) async fn recover_delete_receipt(
        &self,
        receipt: &crate::Receipt,
        value: Value,
    ) -> Value {
        if self.deletions.receipt_record(receipt).is_none() {
            return value;
        }
        let Ok(_serial) = self.deletions.serial.try_lock() else {
            return value;
        };
        let Some(record) = self.deletions.receipt_record(receipt) else {
            return value;
        };
        match self.reconcile_deletion(record).await {
            Ok(result) => {
                json!({"requestId":receipt.request_id,"state":"completed","result":result})
            }
            Err(_) => value,
        }
    }
}
