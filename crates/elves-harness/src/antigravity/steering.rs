//! 引导送达与执行完成分开确认；只认所属原生会话新增的完整输入或本条 ACP 成功回执。
use super::*;

impl Antigravity {
    pub(super) async fn steering_receipt(
        &self,
        c: &Conversation,
        runtime: &ActiveRuntime,
        blocks: &[Value],
        message_id: &str,
    ) -> Option<(input_receipt::Cursor, input_receipt::ExpectedInput)> {
        let source = runtime
            .receipt_source
            .clone()
            .filter(|_| c.native_id == runtime.native_session_id)?;
        let expected = input_receipt::matchable_input(blocks, &c.turns)?;
        if c.remote_queue.messages.iter().any(|m| {
            m.id != message_id
                && matches!(m.state.as_str(), "sending" | "unknown")
                && m.payload["prompt"].as_str() == Some(expected.text.as_str())
        }) {
            return None;
        }
        Some((source.baseline(false, false).await?, expected))
    }

    pub(super) async fn deliver_steering(
        self: &Arc<Self>,
        id: String,
        runtime: Arc<ActiveRuntime>,
        message: queue::QueuedMessage,
        turn_id: String,
        position: usize,
        blocks: Vec<Value>,
        proof: Option<(input_receipt::Cursor, input_receipt::ExpectedInput)>,
    ) -> anyhow::Result<Value> {
        let (sender, received) = oneshot::channel();
        let service = self.clone();
        let recovery_id = id.clone();
        let recovery_message = message.id.clone();
        // 用户要求引导收到即结束发送等待：独立任务持有原 RPC，调用方取消等待也不取消原请求或丢失结果。
        // 此处到 spawn 之间不得加入 await；该写操作的通道也不能被后台命名的只读查询覆盖。
        crate::execution::transport("antigravity-acp-stdio", "steerQueued", true);
        let timing = crate::send_timing::current();
        tokio::spawn(crate::send_timing::optional_scope(timing, async move {
            let (written, write_observed) = oneshot::channel();
            let dispatched_at = now_ms();
            let prompt = runtime.client.session_prompt_observing_write(
                &runtime.native_session_id,
                blocks,
                Some(written),
            );
            tokio::pin!(prompt);
            let verify = async {
                // 与普通发送共用 15 秒转录观察预算；证据不完整后继续等本条原 RPC，不猜成功或重发。
                let matched = input_receipt::verify(proof, write_observed, dispatched_at, true).await;
                matched
                    && runtime.client.is_live()
                    && service
                        .runtimes
                        .lock()
                        .await
                        .get(&id)
                        .is_some_and(|current| Arc::ptr_eq(current, &runtime))
            };
            tokio::pin!(verify);
            let mut sender = Some(sender);
            let mut accepted = false;
            let reply = tokio::select! {
                biased;
                reply = &mut prompt => reply,
                matched = &mut verify => {
                    if matched {
                        accepted = true;
                        let result = service.confirm_steering_message(
                            &id, &runtime.native_session_id, &turn_id, position, &message, true).await;
                        if let Err(failure) = &result {
                            service.steering_delivery_failed(&id, &message.id, failure).await;
                        }
                        let _ = sender.take().unwrap().send(result);
                    }
                    prompt.await
                }
            };
            let steering_session_missing = reply
                .as_ref()
                .err()
                .is_some_and(super::acp::is_session_not_found);
            let finish = if !accepted {
                let (result, finish) = match reply {
                    Ok(value) => (
                        service
                            .confirm_steering_message(
                                &id,
                                &runtime.native_session_id,
                                &turn_id,
                                position,
                                &message,
                                false,
                            )
                            .await,
                        Ok(value),
                    ),
                    Err(failure) => (Err(failure), Ok(json!({}))),
                };
                if let Err(failure) = &result {
                    service
                        .steering_delivery_failed(&id, &message.id, failure)
                        .await;
                }
                let _ = sender.take().unwrap().send(result);
                finish
            } else {
                reply
            };
            // 已接收后的原生失败属于执行失败，保留已展示输入并交给原轮次汇总；
            // 尚未接收就被拒绝时，只处理本条引导，不能把仍在执行的原任务标为失败。
            // 若主 prompt 或本条引导任一命中 -32002 且本调用为最后一笔收尾，则在轮次空闲后摘除失效运行时。
            let should_evict = service
                .finish_turn_checking_missing_session(&id, &turn_id, finish, steering_session_missing)
                .await;
            if should_evict {
                service
                    .evict_stale_runtime_on_missing_session(&id, &runtime)
                    .await;
            }
        }));
        let result = match {
            let _stage = crate::send_timing::stage("agyWaitConfirmationMs");
            received.await
        } {
            Ok(result) => result,
            Err(_) => {
                let mut failure = ApiError::new(503, "引导请求结果待核对，未自动重发");
                failure.outcome_unknown = true;
                let failure = anyhow::Error::from(failure);
                self.steering_delivery_failed(&recovery_id, &recovery_message, &failure)
                    .await;
                Err(failure)
            }
        };
        crate::execution::transport("antigravity-acp-stdio", "steerQueued", true);
        result
    }

    async fn confirm_steering_message(
        &self,
        id: &str,
        native_id: &str,
        turn_id: &str,
        position: usize,
        message: &queue::QueuedMessage,
        require_active: bool,
    ) -> anyhow::Result<Value> {
        let confirm_by = if require_active { "transcript_receipt" } else { "prompt_complete" };
        crate::send_timing::set_confirm_by(confirm_by);
        crate::send_timing::checkpoint("agy_confirmation_evidence", json!({"confirmBy":confirm_by}));
        let failure = |text: &str| {
            let mut error = ApiError::new(503, text);
            error.outcome_unknown = true;
            anyhow::Error::from(error)
        };
        let mut content = Vec::new();
        if let Some(text) = message.payload["prompt"].as_str() {
            content.push(json!({"type":"text","text":text}));
        }
        for image in message.payload["images"].as_array().into_iter().flatten() {
            if let Some(path) = image["localPath"].as_str() {
                content.push(json!({"type":"localImage","path":path}));
            } else if let Some(url) = image["dataUrl"].as_str() {
                content.push(json!({"type":"image","url":url}));
            }
        }
        let item_id = format!("{turn_id}-steer-{}", message.id);
        let item = json!({"id":item_id,"clientId":message.id,"type":"userMessage",
            "content":content,"sentAtMs":message.created_at,
            // 引导消息不属于单条原始用户末轮，保持不可编辑（仅空闲末轮原始用户消息允许经 `/rewind` 编辑）。
            "messageMetadata":{"turnId":turn_id,"messageId":item_id,"editable":false}});
        let inserted = {
            let mut saved = {
                let _stage = crate::send_timing::stage("agyConfirmationLockWaitMs");
                self.saved.lock().await
            };
            let c = saved
                .conversations
                .get_mut(id)
                .filter(|c| !c.deleted && c.native_id == native_id)
                .ok_or_else(|| failure("引导所属原生会话已变化，送达结果待核对"))?;
            if require_active && c.active_turn_id.as_deref() != Some(turn_id) {
                return Err(failure("引导所属轮次已变化，送达结果待核对"));
            }
            let turn = c
                .turns
                .iter_mut()
                .find(|turn| turn["id"] == turn_id)
                .ok_or_else(|| failure("引导所属轮次已不存在，送达结果待核对"))?;
            let items = turn["items"]
                .as_array_mut()
                .ok_or_else(|| failure("引导正文状态无效，送达结果待核对"))?;
            let inserted = !items
                .iter()
                .any(|item| item["id"] == item_id && item["clientId"] == message.id);
            if inserted {
                items.insert(position.min(items.len()), item.clone());
            }
            c.remote_queue.confirm_sent(&message.id);
            {
                let _stage = crate::send_timing::stage("agyConfirmationPersistMs");
                let persisted = self.persist_locked(&mut saved, Some(id)).await;
                crate::send_timing::checkpoint("agy_confirmation_saved", json!({"ok":persisted.is_ok()}));
                persisted.map_err(|err| failure(&format!("引导已接收，但回执保存失败：{err}")))?;
            }
            inserted
        };
        if inserted {
            self.publish(json!({"method":"item/updated","params":{"threadId":id,"turnId":turn_id,"item":item}}));
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.conversation_naming.accepted_existing(id, &message.payload,
                    &json!({"ok":true,"threadId":id,"clientUserMessageId":message.id,"confirmed":true,"deliveryState":"accepted"}));
            }
        }
        self.queue_changed(id).await;
        crate::send_timing::checkpoint("agy_delivery_confirmed", json!({"confirmBy":confirm_by}));
        Ok(
            json!({"ok":true,"threadId":id,"turnId":turn_id,"steered":true,
            "messageId":message.id,"clientUserMessageId":message.id,"confirmed":true,
            "deliveryState":"accepted","executionTransport":"antigravity-acp-stdio"}),
        )
    }

    async fn steering_delivery_failed(&self, id: &str, message_id: &str, failure: &anyhow::Error) {
        let unknown = failure
            .downcast_ref::<ApiError>()
            .is_some_and(|error| error.outcome_unknown);
        let mut saved = self.saved.lock().await;
        if let Some(c) = saved.conversations.get_mut(id) {
            c.remote_queue
                .delivery_failed(message_id, unknown, &failure.to_string());
            let _ = self.persist_locked(&mut saved, None).await;
        }
        drop(saved);
        self.queue_changed(id).await;
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{AUDIT_ACTION_TIMEOUT, audit_fixture};
    use super::*;

    fn diagnostic_scope() -> (tempfile::TempDir, crate::diagnostic_log::TestDiagnosticLogGuard) {
        let directory = tempfile::tempdir().unwrap();
        // 本组非日志断言用例同样会产生日志，全部持同一守卫，避免并发写入其他测试的全局落点。
        let guard = crate::diagnostic_log::test_log_guard(directory.path().join("steering.jsonl"));
        (directory, guard)
    }

    const SCRIPT: &str = r#"
        function receive(p) {
            const model={step_index:++globalThis.step,source:'MODEL',type:'GENERIC',status:'DONE'};
            const user={step_index:++globalThis.step,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
                created_at:new Date().toISOString(),content:'<USER_REQUEST>\n'+p.params.prompt[0].text+'\n</USER_REQUEST>'};
            require('fs').appendFileSync(globalThis.receiptPath,JSON.stringify(model)+'\n'+JSON.stringify(user)+'\n');
        }
        if(q.method==='fixture/path') {
            globalThis.receiptPath=q.params.path;globalThis.automatic=q.params.automatic;
            globalThis.step=5;globalThis.prompts=[];
        }
        if(q.method==='session/prompt') {
            globalThis.prompts.push(q);
            if(globalThis.finishNext) {
                globalThis.finishNext=false;
                console.log(JSON.stringify({id:q.id,result:{stopReason:'end_turn'}}));
                return;
            }
            if(globalThis.automatic)receive(q);
            return;
        }
        if(q.method==='fixture/finishNext')globalThis.finishNext=true;
        if(q.method==='fixture/accept')receive(globalThis.prompts[0]);
        if(q.method==='fixture/output')console.log(JSON.stringify({method:'session/update',params:{sessionId:'audit',
            update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'原任务输出'}}}}));
        if(q.method==='fixture/finish') {
            const p=globalThis.prompts.shift();
            console.log(JSON.stringify(q.params.failure?{id:p.id,error:{code:-32603,message:'late native failure'}}
                :{id:p.id,result:{stopReason:'end_turn'}}));
        }
        console.log(JSON.stringify({id:q.id,result:{pending:(globalThis.prompts||[]).length}}));
    "#;

    async fn fixture(
        automatic: bool,
    ) -> (
        tempfile::TempDir,
        Arc<Antigravity>,
        HarnessAuthorization,
        Arc<ActiveRuntime>,
        PathBuf,
    ) {
        let (dir, service, auth, runtime) = audit_fixture(SCRIPT, true, true).await;
        let path = dir
            .path()
            .join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
        runtime
            .client
            .request_with_timeout(
                "fixture/path",
                json!({"path":path,"automatic":automatic}),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
        service
            .saved
            .lock()
            .await
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .remote_queue
            .enqueue(
                json!({"clientUserMessageId":"queued-1","prompt":"引导内容"}),
                now_ms(),
            );
        (dir, service, auth, runtime, path)
    }

    async fn pending(runtime: &ActiveRuntime) {
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let result = runtime
                    .client
                    .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                    .await
                    .unwrap();
                if result["pending"] == 1 {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    fn send(
        service: &Arc<Antigravity>,
        auth: &HarnessAuthorization,
    ) -> tokio::task::JoinHandle<anyhow::Result<Value>> {
        let service = service.clone();
        let auth = auth.clone();
        let timing = crate::send_timing::current();
        tokio::spawn(crate::send_timing::optional_scope(timing, async move {
            service
                .command(
                    "steerQueued",
                    &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
                    &auth,
                )
                .await
        }))
    }

    async fn finish(service: &Antigravity, runtime: &ActiveRuntime, failure: bool) {
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({"stopReason":"end_turn"})),
            )
            .await;
        assert!(
            service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .active(),
            "原 prompt 返回后，引导的执行尚未结束，不能提前清空执行状态"
        );
        runtime
            .client
            .request_with_timeout(
                "fixture/finish",
                json!({"failure":failure}),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .active()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn steering_ack_returns_on_native_input_and_preserves_later_execution_outcome() {
        let (_logs, mut log_guard) = diagnostic_scope();
        for failed in [false, true] {
            let (dir, service, auth, runtime, _) = fixture(true).await;
            let log_path = dir.path().join("steering-timing.jsonl");
            log_guard.set_path(log_path.clone());
            let timing = crate::send_timing::Collector::new(
                "req-steering-timing".into(), "steerQueued".into(), "test-device".into(), true,
                &json!({"threadId":"antigravity-audit","messageId":"queued-1"}), Instant::now());
            let result = crate::send_timing::scope(timing.clone(), async {
                tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send(&service, &auth)).await
            })
                .await
                .expect("原生已接收，引导不应等整轮结束")
                .unwrap()
                .unwrap();
            timing.absorb_response("completed", Some(&result), None);
            timing.emit();
            let before_finish = std::fs::read_to_string(&log_path).unwrap();
            assert!(before_finish.contains("agy_prompt_written"));
            assert!(before_finish.contains("agy_transcript_changed"));
            assert!(before_finish.contains("agy_transcript_matched"));
            assert!(before_finish.contains("agy_confirmation_saved"));
            assert!(!before_finish.contains("agy_prompt_completed"), "收到引导不等于原 RPC 结束");
            assert!(!before_finish.contains("引导内容"), "诊断不得包含消息正文");
            assert_eq!(result["deliveryState"], "accepted");
            assert_eq!(result["executionTransport"], "antigravity-acp-stdio");
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert!(current.active());
            assert_eq!(current.turns[0]["_pendingPrompts"], 2);
            assert!(current.remote_queue.messages.is_empty());
            assert_eq!(current.turns[0]["items"].as_array().unwrap().len(), 1);
            let restored = Antigravity::new(dir.path()).unwrap();
            let state = restored
                .queue_send_state(
                    &json!({"threadId":"antigravity-audit","clientUserMessageId":"queued-1"}),
                )
                .await
                .unwrap();
            assert_eq!(state["deliveryState"], "accepted", "接收确认须能跨重启恢复");
            finish(&service, &runtime, failed).await;
            let after_finish = std::fs::read_to_string(&log_path).unwrap();
            let records: Vec<Value> = after_finish.lines().filter_map(|line| serde_json::from_str(line).ok()).collect();
            let complete = records.iter().find(|row| row["event"] == "send_timing.checkpoint"
                && row["detail"]["phase"] == "agy_prompt_completed").expect("原 RPC 结束仍保留原请求关联");
            assert_eq!(complete["detail"]["requestId"], "req-steering-timing");
            assert_eq!(complete["detail"]["ok"], !failed);
            let backend = records.iter().find(|row| row["event"] == "send_timing.backend").unwrap();
            assert_eq!(backend["detail"]["confirmBy"], "transcript_receipt");
            assert_eq!(backend["detail"]["messageId"], "queued-1");
            assert!(backend["detail"]["stages"]["agyTranscriptReadMs"].is_u64());
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert_eq!(
                current.turns[0]["status"],
                if failed { "failed" } else { "completed" }
            );
            if failed {
                assert_eq!(
                    current.turns[0]["error"]["nativeMessage"],
                    "late native failure"
                );
            }
            assert_eq!(current.turns[0]["items"].as_array().unwrap().len(), 1);
            assert!(
                current.remote_queue.messages.is_empty(),
                "执行失败不能把已接收引导重新排队"
            );
            runtime.client.close().await;
        }
    }

    #[tokio::test]
    async fn steering_ack_does_not_use_original_output_repeated_text_or_another_user_input() {
        use std::io::Write;
        let (_logs, _log_guard) = diagnostic_scope();
        for case in ["no-record", "repeated", "other-input"] {
            let (_dir, service, auth, runtime, path) = fixture(false).await;
            if case == "repeated" {
                service
                    .saved
                    .lock()
                    .await
                    .conversations
                    .get_mut("antigravity-audit")
                    .unwrap()
                    .turns[0]["items"] = json!([{"id":"old","clientId":"old","type":"userMessage","content":[{"type":"text","text":"引导内容"}]}]);
            }
            let mut sending = send(&service, &auth);
            pending(&runtime).await;
            runtime
                .client
                .request_with_timeout("fixture/output", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            if case == "other-input" {
                let mut file = std::fs::OpenOptions::new()
                    .append(true)
                    .open(&path)
                    .unwrap();
                writeln!(file, "{}", json!({"step_index":6,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
                    "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n另一条输入\n</USER_REQUEST>"})).unwrap();
            }
            if case != "no-record" {
                runtime
                    .client
                    .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                    .await
                    .unwrap();
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(350), &mut sending)
                    .await
                    .is_err(),
                "{case}"
            );
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert_eq!(current.remote_queue.messages[0].state, "sending");
            assert!(
                !current.turns[0]["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["clientId"] == "queued-1")
            );
            finish(&service, &runtime, false).await;
            assert_eq!(sending.await.unwrap().unwrap()["deliveryState"], "accepted");
            runtime.client.close().await;
        }
    }

    #[tokio::test]
    async fn steering_ack_survives_cancelled_waiter_without_repeating_the_prompt() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        sending.abort();
        let _ = sending.await;
        runtime
            .client
            .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while !service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .remote_queue
                .messages
                .is_empty()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let state = service
            .queue_send_state(
                &json!({"threadId":"antigravity-audit","clientUserMessageId":"queued-1"}),
            )
            .await
            .unwrap();
        assert_eq!(state["deliveryState"], "accepted");
        assert_eq!(
            runtime
                .client
                .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap()["pending"],
            1
        );
        finish(&service, &runtime, false).await;
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_ack_rejects_a_changed_native_session() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        service
            .saved
            .lock()
            .await
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .native_id = "different-native".into();
        runtime
            .client
            .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(current.remote_queue.messages[0].state, "unknown");
        assert!(current.turns[0]["items"].as_array().unwrap().is_empty());
        finish(&service, &runtime, false).await;
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_ack_idle_fallback_applies_queued_options_without_reopening_the_old_turn() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, _auth, runtime, _) = fixture(false).await;
        let lifecycle = service.lifecycle_gate.read().await;
        let guard = service.lock("antigravity-audit").await.lock_owned().await;
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({"stopReason":"end_turn"})),
            )
            .await;
        let message = {
            let mut saved = service.saved.lock().await;
            let message = &mut saved
                .conversations
                .get_mut("antigravity-audit")
                .unwrap()
                .remote_queue
                .messages[0];
            message.payload["model"] = json!("new-model");
            message.payload["reasoningEffort"] = json!("low");
            message.payload["permissionMode"] = json!("auto");
            message.clone()
        };
        runtime
            .client
            .request_with_timeout("fixture/finishNext", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let result = tokio::time::timeout(
            AUDIT_ACTION_TIMEOUT,
            service.deliver_queued("antigravity-audit", message, true, guard, lifecycle),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(result["deliveryState"], "accepted");
        assert_ne!(result["turnId"], "turn-1");
        assert!(result["steered"].is_null());
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(current.model, "new-model");
        assert_eq!(current.effort, "low");
        assert_eq!(current.permission_mode.as_deref(), Some("auto"));
        assert_eq!(current.turns[0]["status"], "completed");
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_ack_storage_failure_keeps_the_queue_protected() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (dir, service, auth, runtime, _) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        let blocked =
            crate::storage::block_domain_for_tests(dir.path(), crate::storage::Domain::Antigravity);
        runtime
            .client
            .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
        assert!(service.storage_failed.load(Ordering::Acquire));
        assert_eq!(
            service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .remote_queue
                .messages[0]
                .id,
            "queued-1"
        );
        drop(blocked);
        finish(&service, &runtime, false).await;
        runtime.client.close().await;
    }
}
