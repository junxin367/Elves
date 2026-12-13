use super::super::*;

enum ReceiptReservation {
    Replayed(Value),
    Reserved(receipts::ReceiptWrite),
}

struct ReservedCommandTask {
    key: String,
    digest: String,
    action: String,
    payload: Value,
    operation_id: String,
    written: receipts::ReceiptWrite,
    dispatch_authorization: HarnessAuthorization,
    task_timing: Option<Arc<send_timing::Collector>>,
}

impl HarnessController {
    pub(crate) async fn execute(
        self: &Arc<Self>,
        device: Device,
        request_id: String,
        action: String,
        payload: Value,
    ) -> Result<Value, ApiError> {
        self.execute_with_timing(device, request_id, action, payload, Instant::now(), false)
            .await
    }

    pub(crate) async fn execute_with_timing(
        self: &Arc<Self>,
        device: Device,
        request_id: String,
        action: String,
        payload: Value,
        http_started_at: Instant,
        desktop_channel: bool,
    ) -> Result<Value, ApiError> {
        // 用户要求发送与引导都可追踪：统一 requestId 贯穿前后端，不记录正文或敏感内容。
        let timing = send_timing::is_tracked_action(&action).then(|| {
            let collector = send_timing::Collector::new(
                request_id.clone(),
                action.clone(),
                device.id.clone(),
                desktop_channel,
                &payload,
                http_started_at,
            );
            collector.add_stage_duration("httpValidateMs", http_started_at.elapsed());
            collector.checkpoint("request_received", json!({}));
            collector
        });
        let auth_check_started = Instant::now();
        let mut authorization = self.authorization(device.clone(), Some(&action));
        authorization.request_id = Some(request_id.clone());
        authorization.check().await.map_err(authorization_error)?;
        if request_id.is_empty()
            || request_id.len() > 100
            || !request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(ApiError::new(400, "需要稳定的客户端请求 ID"));
        }
        let key = format!("{}:{request_id}", device.id);
        let digest =
            elves_core::sha256_hex(serde_json::to_string(&json!([action, payload])).unwrap());
        // 未完成删除清理仍依赖原成功回执；换设备或原授权过期不能先淘汰唯一的持久确认。
        let protected_deletions = self.protected_delete_receipts().await;
        if let Some(t) = &timing {
            t.add_stage_duration("authCheckMs", auth_check_started.elapsed());
        }
        let reserve_started = Instant::now();
        let written = match self
            .reserve_or_replay_receipt(&device, &request_id, &key, &digest, &protected_deletions)
            .await?
        {
            ReceiptReservation::Replayed(value) => {
                self.authorization(device, None)
                    .check()
                    .await
                    .map_err(|error| authorization_error(error).after_admission())?;
                return Ok(value);
            }
            ReceiptReservation::Reserved(written) => written,
        };
        if let Some(t) = &timing {
            t.add_stage_duration("receiptReserveMs", reserve_started.elapsed());
        }
        let controller = self.clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let task = ReservedCommandTask {
            key,
            digest,
            action,
            payload,
            operation_id: request_id.clone(),
            written,
            dispatch_authorization: authorization,
            task_timing: timing.clone(),
        };
        // 用户要求受理和持久化一致：排队后由独立任务接管写盘确认及失败清理，
        // 客户端取消等待不能留下永远 pending 的回执；只有受理回执刷盘成功才派发。
        tokio::spawn(async move {
            controller.run_reserved_command(task, sender).await;
        });
        let value = match tokio::time::timeout(Duration::from_secs(40), receiver).await {
            Ok(Ok(Ok(value))) => value,
            Ok(Ok(Err(error))) => return Err(error),
            _ => {
                if let Some(t) = &timing {
                    t.mark_returned_pending();
                    t.checkpoint("response_pending", json!({}));
                }
                json!({"requestId":request_id,"state":"pending"})
            }
        };
        self.authorization(device, None)
            .check()
            .await
            .map_err(|error| authorization_error(error).after_admission())?;
        Ok(value)
    }

    /// 持锁校验设备授权、执行回执淘汰留空，并处理同请求 ID 幂等重放或新占位写盘。
    async fn reserve_or_replay_receipt(
        &self,
        device: &Device,
        request_id: &str,
        key: &str,
        digest: &str,
        protected_deletions: &HashSet<String>,
    ) -> Result<ReceiptReservation, ApiError> {
        match self
            .auth
            .reserve_or_replay_receipt(device, request_id, key, digest, protected_deletions)
            .await?
        {
            runtime_contexts::AuthReceiptReservation::Replayed { receipt, value } => {
                let value = self.recover_delete_receipt(&receipt, value).await;
                Ok(ReceiptReservation::Replayed(value))
            }
            runtime_contexts::AuthReceiptReservation::Reserved(written) => {
                Ok(ReceiptReservation::Reserved(written))
            }
        }
    }

    /// 独立后台任务：等待占位回执刷盘 → 派发执行 → 收敛终态回执并持久化。
    async fn run_reserved_command(
        self: Arc<Self>,
        task: ReservedCommandTask,
        sender: tokio::sync::oneshot::Sender<Result<Value, ApiError>>,
    ) {
        let ReservedCommandTask {
            key,
            digest,
            action,
            payload,
            operation_id,
            written,
            dispatch_authorization,
            task_timing,
        } = task;
        let flush_started = Instant::now();
        let flushed = written.finished().await;
        if let Some(t) = &task_timing {
            t.add_stage_duration("receiptFlushMs", flush_started.elapsed());
        }
        if let Err(error) = flushed {
            self.auth.rollback_pending_receipt(&key, &digest).await;
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.receipt_save_failed",
                json!({"action":action,"error":format!("{error:#}")}),
            );
            if let Some(t) = &task_timing {
                t.absorb_response("failed", None, Some(503));
                t.emit();
            }
            let _ = sender.send(Err(ApiError::new(503, "无法保存回执，操作未发送")));
            return;
        }
        let result = match &task_timing {
            Some(t) => {
                t.checkpoint("backend_dispatch", json!({}));
                send_timing::scope(
                    t.clone(),
                    self.call_authorized(&action, payload, &dispatch_authorization),
                )
                .await
            }
            None => {
                self.call_authorized(&action, payload, &dispatch_authorization)
                    .await
            }
        };
        let finalize_started = Instant::now();
        let mut timing_error_code = None;
        let (final_state, final_payload) = match result {
            Ok(mut value) => {
                // 在获取 auth.state 锁之前登记响应图片，避免持 auth.state 锁期间再申请 workspace.images 锁。
                self.attach_response_images(&mut value);
                let state = if value["outcomeUnknown"] == true {
                    "unknown"
                } else if value["ok"] == true {
                    "completed"
                } else {
                    "failed"
                };
                (state, value)
            }
            Err(error)
                if error
                    .downcast_ref::<ApiError>()
                    .is_some_and(|error| !error.outcome_unknown) =>
            {
                let error = error.downcast_ref::<ApiError>().unwrap();
                timing_error_code = Some(error.status_code());
                ("failed", error.error_payload(true))
            }
            Err(error) => {
                timing_error_code = error.downcast_ref::<ApiError>().map(ApiError::status_code);
                // 服务引擎可能已接受操作；连接中断不能据此宣告失败或自动重发。
                ("unknown", unknown_outcome_receipt_payload(&action, &error))
            }
        };
        let (written, response, receipt_result_snapshot) = self
            .auth
            .commit_receipt_outcome(&key, final_state, final_payload)
            .await;
        let finalize_ok = written.finished().await.is_ok();
        if let Some(t) = &task_timing {
            self.record_receipt_finalize_timing(
                t,
                finalize_started,
                finalize_ok,
                final_state,
                receipt_result_snapshot.as_ref(),
                timing_error_code,
                &operation_id,
            );
        }
        if !finalize_ok {
            let _ = sender.send(Ok(json!({"requestId":operation_id,"state":"unknown","result":{"message":"回执保存失败，请查看会话确认结果"}})));
        } else {
            let _ = sender.send(Ok(response));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn record_receipt_finalize_timing(
        &self,
        timing: &Arc<send_timing::Collector>,
        finalize_started: Instant,
        finalize_ok: bool,
        receipt_state_snapshot: &str,
        receipt_result_snapshot: Option<&Value>,
        timing_error_code: Option<u16>,
        operation_id: &str,
    ) {
        timing.add_stage_duration("receiptFinalizeMs", finalize_started.elapsed());
        let final_state = if finalize_ok {
            receipt_state_snapshot
        } else {
            "unknown"
        };
        timing.absorb_response(final_state, receipt_result_snapshot, timing_error_code);
        timing.checkpoint(
            "receipt_ready",
            json!({"ok":finalize_ok && final_state == "completed"}),
        );
        let accepted = receipt_result_snapshot
            .is_some_and(crate::service_transport::is_confirmed_accepted_send_result);
        if final_state == "completed" && accepted {
            let tid = receipt_result_snapshot
                .and_then(|v| {
                    v["threadId"]
                        .as_str()
                        .or_else(|| v["conversationId"].as_str())
                })
                .unwrap_or("");
            let turn_id = receipt_result_snapshot.and_then(|v| v["turnId"].as_str());
            self.tunnel
                .send_timing_tracker()
                .bind_turn_and_accepted(tid, operation_id, turn_id);
        } else {
            self.tunnel
                .send_timing_tracker()
                .cancel_request(operation_id);
        }
        timing.emit();
    }
}

/// 按具体写操作语义构造 `outcomeUnknown` 回执提示，避免把创建/删除/停止套用为通用发送提示。
fn unknown_outcome_receipt_payload(action: &str, error: &anyhow::Error) -> Value {
    // 用户要求删除失败能定位原因；删除回执不能套用发送提示，类型化原生错误也不能被吞掉。
    if action == "deleteThread" {
        let message = error.downcast_ref::<ApiError>().map_or_else(
            || "删除结果尚未确认，请在原生客户端核对，勿重复删除。".to_owned(),
            |error| {
                format!(
                    "删除结果尚未确认：{}。请在原生客户端核对，勿重复删除。",
                    error.message
                )
            },
        );
        return json!({"ok":false,"outcomeUnknown":true,"message":message});
    }
    if action == "forkThread" {
        // 分支创建属于有副作用的创建操作：结果未确认时明确提示核对会话列表、不要重复创建，不套用通用“不要重复发送”。
        let detail = error
            .downcast_ref::<ApiError>()
            .map(|error| format!("：{}", error.message))
            .unwrap_or_default();
        return json!({
            "ok": false,
            "outcomeUnknown": true,
            "message": format!("分支创建结果尚未确认{detail}，请核对会话列表，不要重复创建"),
        });
    }
    if action == "createSideThread" {
        // 侧边会话创建同样具备原生落盘副作用：结果未确认时明确提示核对关联会话列表、不要重复创建。
        let detail = error
            .downcast_ref::<ApiError>()
            .map(|error| format!("：{}", error.message))
            .unwrap_or_default();
        return json!({
            "ok": false,
            "outcomeUnknown": true,
            "message": format!("侧边会话创建结果尚未确认{detail}，请核对关联会话列表，不要重复创建"),
        });
    }
    if action == "stop" {
        // 停止可以重复提交，没有重复执行的风险：如实说明没有得到确认并允许再点一次。
        // 不能沿用“请查看原生会话”——那是让用户替 Harness 去原生客户端核对结果。
        let detail = error
            .downcast_ref::<ApiError>()
            .map(|error| format!("（{}）", error.message))
            .unwrap_or_default();
        return json!({"message":format!("停止请求没有得到确认{detail}，可以再点一次停止")});
    }
    json!({"message":"送达状态未知，请查看原生会话，不要重复发送"})
}
