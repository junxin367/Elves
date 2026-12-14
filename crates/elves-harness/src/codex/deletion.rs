//! 永久删除以原生回执为准；派发意图跨窗口、设备和服务重启保留，未知结果不重放。
use serde_json::{Value, json};

use super::store::{Data, Deletion};
use super::{ApiError, CodexHarness, error, terminal_failure_from_projection};
use crate::{HarnessAuthorization, Receipt};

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
        if store.data.queues.get(id).is_some_and(|queue| {
            queue.iter().any(|message| {
                matches!(
                    message.state.as_str(),
                    "sending" | "unknown" | "direct-sending" | "direct-unknown"
                )
            })
        }) || store.data.edits.values().any(|edit| {
            edit.thread_id == id
                && !matches!(edit.state.as_str(), "editing" | "committed" | "canceled")
        }) {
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
                deletion
                    .request_id
                    .as_ref()
                    .map(|request| format!("{}:{request}", deletion.device_id))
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
        {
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
            if store.data.queues.get(id).is_some_and(|queue| {
                queue.iter().any(|message| {
                    matches!(
                        message.state.as_str(),
                        "sending" | "unknown" | "direct-sending" | "direct-unknown"
                    )
                })
            }) || store.data.edits.values().any(|edit| {
                // 用户要求取回草稿不锁住会话删除；未知编辑和在途发送仍须核对。
                edit.thread_id == id
                    && !matches!(edit.state.as_str(), "editing" | "committed" | "canceled")
            }) {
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
            // 仅关闭已经确认空闲的侧边，避免主会话删除后留下孤立正文；执行中侧边已在预检和锁内复查拦截。
            self.close_sides_for_deletion(id, authorization).await?;
            let mut store = self.store.lock().await;
            // 必须先落盘再发出唯一一次原生删除；磁盘失败属于确定未删除，不能降级成无保护派发。
            store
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
                .map_err(|_| {
                    error(
                        503,
                        "无法保存删除保护记录，本次未删除。请检查本机存储后重试。",
                    )
                })?;
        }
        let response = self
            .runtime
            .request("thread/delete", json!({"threadId":id}), Some(authorization))
            .await;
        let failure = match response {
            // 当前原生协议以空对象确认完成；未知结构不能被误认成完整删除成功。
            Ok(response) if response.as_object().is_some_and(serde_json::Map::is_empty) => {
                return Ok(self.confirm_thread_deleted(id).await);
            }
            Ok(_) => ApiError::new(503, "原生删除回执格式无效")
                .with_outcome_unknown(true)
                .into(),
            Err(failure) => delete_failure(id, failure),
        };
        // 原生删除通知可能早于 RPC 错误：根会话已删除的事实不回退，但不承诺全部后代也删除成功。
        if self.projection.read().await.is_deleted(id) {
            let mut result = self.confirm_thread_deleted(id).await;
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
        let cleanup_pending = store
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
                if receipt_confirms_deletion(receipt, id)
                    && (deletion.state != "deleted" || deletion.cleanup_pending)
                {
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
}
