use super::*;
use crate::session_deletion::{self as permanent, Record};

impl Claude {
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

    /// 保护记录里保存的环境必须与记录所属实例一致，避免用别的实例的路径执行或核对删除。
    fn deletion_config(record: &Record) -> anyhow::Result<WslConfig> {
        let config: WslConfig = serde_json::from_value(record.environment.clone())?;
        config.validate()?;
        anyhow::ensure!(
            config.instance_id() == record.instance_id,
            "删除回执所属实例不匹配"
        );
        Ok(config)
    }
}

impl permanent::Backend for Claude {
    fn store(&self) -> &permanent::Store {
        &self.deletions
    }

    async fn native_delete(&self, record: &Record) -> anyhow::Result<Value> {
        let config = Self::deletion_config(record)?;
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
        let config = Self::deletion_config(record)?;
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
                    && record.native_ids.contains(&c.native_id)
            })
            .map(|c| c.id.clone())
            .collect();
        let saved = self
            .change(|saved| {
                for id in &ids {
                    if let Some(c) = saved.conversations.get_mut(id) {
                        c.deleted = true;
                        c.turns.clear();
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
        // 安装备份不参与业务读取或历史恢复；当前会话只清理业务库和正文投影。
        for id in &ids {
            self.processes.lock().await.remove(id);
            self.requests.lock().await.remove(id);
            self.observed.lock().await.remove(id);
            self.publish(json!({"method":"thread/deleted","params":{"threadId":id}}));
        }
        saved
    }
}
