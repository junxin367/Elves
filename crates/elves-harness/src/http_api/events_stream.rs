use super::*;

pub(crate) async fn events(
    State(state): State<WebState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<impl IntoResponse, ApiError> {
    let device = authorized(&state, &headers).await?;
    let notifications_only = uri.query().is_some_and(|query| {
        query
            .split('&')
            .any(|parameter| parameter == "notifications=true")
    });
    let receiver = state.controller.events.subscribe();
    let controller = state.controller.clone();
    let id = device.id.clone();
    let stream = stream::unfold(
        (
            receiver,
            controller,
            id,
            false,
            false,
            tokio::time::Instant::now() + Duration::from_secs(15),
        ),
        move |(mut receiver, controller, id, done, verified, mut heartbeat)| async move {
            if done {
                return None;
            }
            // 仅首轮尚未核验时在阻塞等待前检查一次；后续每条事件在发送前已核验，避免连续流式 delta 重复触发 2 次鉴权 IO。
            if !verified {
                let active = controller.device_active(&id).await;
                if !active {
                    return Some((
                        Ok::<_, Infallible>(
                            Event::default().data(r#"{"method":"remote/unauthorized"}"#),
                        ),
                        (receiver, controller, id, true, true, heartbeat),
                    ));
                }
                if !controller.accepting_requests() {
                    return Some((
                        Ok(Event::default().data(r#"{"method":"remote/disconnected"}"#)),
                        (receiver, controller, id, true, true, heartbeat),
                    ));
                }
            }
            if !notifications_only {
                heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
            }
            let mut event = loop {
                let received = if tokio::time::Instant::now() >= heartbeat {
                    None
                } else {
                    tokio::time::timeout_at(heartbeat, receiver.recv())
                        .await
                        .ok()
                };
                let event = match received {
                    Some(Ok(event)) => event,
                    Some(Err(broadcast::error::RecvError::Lagged(_))) => {
                        json!({"method":"remote/resync"})
                    }
                    Some(Err(_)) => return None,
                    None => {
                        heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
                        json!({"method":"remote/heartbeat"})
                    }
                };
                let event = controller.event_for_device(&id, event).await;
                if notifications_only {
                    let Some(event) = notification_stream_event(&event) else {
                        continue;
                    };
                    break event;
                }
                heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
                break event;
            };
            let authorized = controller.device_active(&id).await;
            let done = !authorized || !controller.accepting_requests();
            if !authorized {
                event = json!({"method":"remote/unauthorized"});
            } else if done {
                event = json!({"method":"remote/disconnected"});
            }
            Some((
                Ok(Event::default().data(serde_json::to_string(&event).unwrap())),
                (receiver, controller, id, done, true, heartbeat),
            ))
        },
    );
    // 禁止反向代理/网关对 SSE 流做响应体缓冲，确保流式事件即刻下发客户端。
    Ok((
        [(
            header::HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        )],
        Sse::new(stream).keep_alive(KeepAlive::default()),
    ))
}

pub(crate) fn notification_stream_event(event: &Value) -> Option<Value> {
    let method = event["method"].as_str()?;
    match method {
        "remote/notification" => {
            if valid_notification_event(&event["params"], None, MAX_NOTIFICATION_SEQUENCE) {
                Some(json!({"method":method,"params":event["params"]}))
            } else {
                Some(json!({"method":"remote/resync"}))
            }
        }
        "remote/heartbeat"
        | "remote/resync"
        | "remote/reconnected"
        | "remote/disconnected"
        | "remote/authorizationChanged"
        | "remote/unauthorized" => Some(json!({"method":method})),
        "remote/settingsChanged" => Some(json!({"method":method})),
        "thread/deleted" => notification_thread_id(&event["params"]["threadId"])
            .map(|id| json!({"method":method,"params":{"threadId":id}})),
        _ => None,
    }
}

pub(crate) struct AbortMapGuard(HashMap<String, (u64, tokio::task::AbortHandle, Arc<AtomicBool>)>);
impl Drop for AbortMapGuard {
    fn drop(&mut self) {
        for (_, (_, handle, cancelled)) in self.0.drain() {
            cancelled.store(true, Ordering::Release);
            handle.abort();
        }
    }
}

pub(crate) async fn events_ws(
    ws: WebSocketUpgrade,
    State(state): State<WebState>,
    diagnostic: Option<Extension<ConnectionDiagnosticContext>>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ApiError> {
    let device = authorized(&state, &headers).await?;
    let secondary_channel = channels::bearer(&headers).is_some();
    Ok(ws
        .max_message_size(256 * 1024)
        .protocols(["elves-channel-v1"])
        .on_upgrade(move |socket| {
            stream_websocket_events(
                socket,
                state,
                device,
                secondary_channel,
                uri,
                diagnostic.map(|Extension(context)| context),
            )
        })
        .into_response())
}

pub(crate) async fn stream_websocket_events(
    mut socket: WebSocket,
    state: WebState,
    device: Device,
    secondary_channel: bool,
    uri: Uri,
    diagnostic: Option<ConnectionDiagnosticContext>,
) {
    let controller = state.controller.clone();
    let allow_binary_gzip = ws_accepts_binary_gzip(&uri) && !ws_gzip_disabled();
    let id = device.id.clone();
    let mut diagnostic = diagnostic.map(WebSocketConnectionDiagnostic::start);
    let mut close = |reason, code| {
        if let Some(diagnostic) = &mut diagnostic {
            diagnostic.close_reason = reason;
            diagnostic.close_code = code;
        }
    };
    let mut receiver = controller.events.subscribe();
    let ready = controller
        .replay_for_device(&id, channels::replay(&controller, &uri))
        .await;
    if !controller.device_active(&id).await || !controller.accepting_requests() {
        close("inactive_at_upgrade", None);
        let _ = socket.close().await;
        return;
    }
    let ready_text = ready.to_string();
    let ready_frame = if allow_binary_gzip && ready_text.len() >= WS_GZIP_THRESHOLD_BYTES {
        tokio::task::spawn_blocking(move || encode_ws_json_frame(ready_text, true))
            .await
            .unwrap_or_else(|_| WsOutboundFrame::Text(ready.to_string()))
    } else {
        WsOutboundFrame::Text(ready_text)
    };
    if socket
        .send(ready_frame.into_ws_message())
        .await
        .is_err()
    {
        close("initial_send_failed", None);
        return;
    }
    // 复用既有 /api/events/ws 双向通道承载白名单只读 JSON 查询（Read-Over-WS）：
    // 突破浏览器 HTTP/1.1 同源 6 连接限制并支持 rpcCancel 穿透取消后端任务；
    // 通过单调 seq 隔离同名 req_id 复用防串包，有界通道防内存堆积，>=4 KiB 支持 6 字节头二进制 gzip，超限回 413 引导改走 HTTP。
    let mut inflight_rpc = AbortMapGuard(HashMap::new());
    let mut next_rpc_seq: u64 = 0;
    let mut last_ping_at: Option<tokio::time::Instant> = None;
    let (rpc_tx, mut rpc_rx) = tokio::sync::mpsc::channel::<(String, u64, WsOutboundFrame)>(64);
    let heartbeat = tokio::time::sleep(Duration::from_secs(15));
    tokio::pin!(heartbeat);
    'ws_loop: loop {
        // 升级时与每帧下发前均执行 device_active 核验，去掉循环顶部的紧邻重复检查以将热路径开销减半。
        // 保持 Tokio select! 默认公平随机调度，避免高频 RPC 饿死实时事件流或 15s 心跳/撤销检查。
        let mut event = tokio::select! {
            Some((done_id, done_seq, frame)) = rpc_rx.recv() => {
                let matched = inflight_rpc
                    .0
                    .get(&done_id)
                    .is_some_and(|(seq, _, _)| *seq == done_seq);
                if !matched {
                    // 旧请求已被 rpcCancel 并被同名 req_id 复用：静默丢弃过期结果，绝不误删新句柄或串包。
                    continue;
                }
                inflight_rpc.0.remove(&done_id);
                let authorized = controller.device_active(&id).await;
                if !authorized {
                    let _ = socket
                        .send(WebSocketMessage::Text(
                            r#"{"method":"remote/unauthorized"}"#.into(),
                        ))
                        .await;
                    close("authorization_inactive", None);
                    let _ = socket.close().await;
                    break;
                }
                if !controller.accepting_requests() {
                    let _ = socket
                        .send(WebSocketMessage::Text(
                            r#"{"method":"remote/disconnected"}"#.into(),
                        ))
                        .await;
                    close("server_stopped", None);
                    let _ = socket.close().await;
                    break;
                }
                if socket
                    .send(frame.into_ws_message())
                    .await
                    .is_err()
                {
                    close("send_failed", None);
                    break;
                }
                continue;
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(WebSocketMessage::Close(frame))) => {
                        close("peer_close", frame.map(|frame| frame.code));
                        let _ = socket.close().await;
                        break;
                    }
                    Some(Ok(WebSocketMessage::Ping(_))) => {
                        if !controller.device_active(&id).await {
                            let _ = socket
                                .send(WebSocketMessage::Text(
                                    r#"{"method":"remote/unauthorized"}"#.into(),
                                ))
                                .await;
                            close("authorization_inactive", None);
                            let _ = socket.close().await;
                            break;
                        }
                        if socket.flush().await.is_err() {
                            close("flush_failed", None);
                            break;
                        }
                    }
                    Some(Ok(WebSocketMessage::Text(text))) => {
                        if let Ok(frame) = serde_json::from_str::<Value>(&text) {
                            match frame["type"].as_str() {
                                Some("ping") => {
                                    // 手机端 Wi-Fi 切换或半开静默探测：轻量应用层 ping 立即回复 remote/pong 并校验授权状态，
                                    // 不进入事件序号或日志、不阻塞业务锁；单连接按 250ms 最小间隔节流（前端另有 1000ms 间隔/延迟补发留 4 倍余量），
                                    // 既防止高频 ping 放大磁盘 stat 与全局 auth 锁争用，又杜绝节流误杀健康探测。
                                    let now = tokio::time::Instant::now();
                                    if last_ping_at.is_some_and(|prev| {
                                        now.saturating_duration_since(prev)
                                            < Duration::from_millis(250)
                                    }) {
                                        continue 'ws_loop;
                                    }
                                    last_ping_at = Some(now);
                                    if !controller.device_active(&id).await {
                                        let _ = socket
                                            .send(WebSocketMessage::Text(
                                                r#"{"method":"remote/unauthorized"}"#.into(),
                                            ))
                                            .await;
                                        close("authorization_inactive", None);
                                        let _ = socket.close().await;
                                        break 'ws_loop;
                                    }
                                    if !controller.accepting_requests() {
                                        let _ = socket
                                            .send(WebSocketMessage::Text(
                                                r#"{"method":"remote/disconnected"}"#.into(),
                                            ))
                                            .await;
                                        close("server_stopped", None);
                                        let _ = socket.close().await;
                                        break 'ws_loop;
                                    }
                                    let ping_id = frame["id"]
                                        .as_str()
                                        .filter(|s| {
                                            !s.is_empty()
                                                && s.len() <= 64
                                                && s.bytes().all(|b| b.is_ascii_graphic())
                                        });
                                    let pong = match ping_id {
                                        Some(pid) => json!({ "method": "remote/pong", "id": pid }),
                                        None => json!({ "method": "remote/pong" }),
                                    };
                                    if socket
                                        .send(WebSocketMessage::Text(pong.to_string().into()))
                                        .await
                                        .is_err()
                                    {
                                        close("send_failed", None);
                                        break 'ws_loop;
                                    }
                                    heartbeat.as_mut().reset(
                                        tokio::time::Instant::now() + Duration::from_secs(15),
                                    );
                                }
                                Some("rpcCancel") => {
                                    if let Some(req_id) = frame["id"].as_str()
                                        && let Some((_, handle, cancelled)) =
                                            inflight_rpc.0.remove(req_id)
                                    {
                                        // 先标取消再 abort，防止被主动取消的任务向有界 rpc_tx 注入无意义 503 垃圾帧。
                                        cancelled.store(true, Ordering::Release);
                                        handle.abort();
                                    }
                                }
                                Some("rpc") => {
                                    let req_id = frame["id"]
                                        .as_str()
                                        .filter(|s| !s.is_empty() && s.len() <= 64);
                                    let action = frame["action"]
                                        .as_str()
                                        .filter(|s| !s.is_empty() && s.len() <= 64);
                                    if let (Some(req_id), Some(action)) = (req_id, action) {
                                        let req_id = req_id.to_owned();
                                        let action = action.to_owned();
                                        // 接收新 rpc 前先非阻塞排空已完成结果并回收槽位，既保留公平 select! 不饿死事件流，又防假 429 与堆积。
                                        for _ in 0..64 {
                                            let Ok((done_id, done_seq, done_frame)) = rpc_rx.try_recv() else {
                                                break;
                                            };
                                            if !inflight_rpc
                                                .0
                                                .get(&done_id)
                                                .is_some_and(|(seq, _, _)| *seq == done_seq)
                                            {
                                                continue;
                                            }
                                            inflight_rpc.0.remove(&done_id);
                                            if !controller.device_active(&id).await {
                                                let _ = socket
                                                    .send(WebSocketMessage::Text(
                                                        r#"{"method":"remote/unauthorized"}"#.into(),
                                                    ))
                                                    .await;
                                                close("authorization_inactive", None);
                                                let _ = socket.close().await;
                                                break 'ws_loop;
                                            }
                                            if !controller.accepting_requests() {
                                                let _ = socket
                                                    .send(WebSocketMessage::Text(
                                                        r#"{"method":"remote/disconnected"}"#.into(),
                                                    ))
                                                    .await;
                                                close("server_stopped", None);
                                                let _ = socket.close().await;
                                                break 'ws_loop;
                                            }
                                            if socket
                                                .send(done_frame.into_ws_message())
                                                .await
                                                .is_err()
                                            {
                                                close("send_failed", None);
                                                break 'ws_loop;
                                            }
                                        }
                                        if !controller.device_active(&id).await {
                                            let reply = json!({
                                                "method": "remote/rpcResult",
                                                "id": req_id,
                                                "status": 401,
                                                "body": { "ok": false, "message": "访问授权已失效，请重新连接", "notSent": true }
                                            });
                                            let _ = socket
                                                .send(WebSocketMessage::Text(reply.to_string().into()))
                                                .await;
                                            let _ = socket
                                                .send(WebSocketMessage::Text(
                                                    r#"{"method":"remote/unauthorized"}"#.into(),
                                                ))
                                                .await;
                                            close("authorization_inactive", None);
                                            let _ = socket.close().await;
                                            break;
                                        }
                                        if !controller.accepting_requests() {
                                            let reply = json!({
                                                "method": "remote/rpcResult",
                                                "id": req_id,
                                                "status": 503,
                                                "body": { "ok": false, "message": "服务正在关闭，请稍后重试", "notSent": true }
                                            });
                                            if socket
                                                .send(WebSocketMessage::Text(reply.to_string().into()))
                                                .await
                                                .is_err()
                                            {
                                                close("send_failed", None);
                                                break;
                                            }
                                            continue;
                                        }
                                        if inflight_rpc.0.len() >= MAX_WS_INFLIGHT_RPCS
                                            || inflight_rpc.0.contains_key(&req_id)
                                        {
                                            let reply = json!({
                                                "method": "remote/rpcResult",
                                                "id": req_id,
                                                "status": 429,
                                                "body": { "ok": false, "message": "并发读取请求过多，请稍后重试", "notSent": true }
                                            });
                                            if socket
                                                .send(WebSocketMessage::Text(reply.to_string().into()))
                                                .await
                                                .is_err()
                                            {
                                                close("send_failed", None);
                                                break;
                                            }
                                            continue;
                                        }
                                        let payload = if frame["payload"].is_object() {
                                            frame["payload"].clone()
                                        } else {
                                            json!({})
                                        };
                                        next_rpc_seq = next_rpc_seq.wrapping_add(1);
                                        let seq = next_rpc_seq;
                                        let rpc_state = state.clone();
                                        let dev = device.clone();
                                        let tx = rpc_tx.clone();
                                        let task_id = req_id.clone();
                                        let cancelled = Arc::new(AtomicBool::new(false));
                                        let task_cancelled = cancelled.clone();
                                        let handle = tokio::spawn(async move {
                                            struct RpcSlotReleaseGuard {
                                                sent: bool,
                                                cancelled: Arc<AtomicBool>,
                                                task_id: String,
                                                seq: u64,
                                                tx: tokio::sync::mpsc::Sender<(
                                                    String,
                                                    u64,
                                                    WsOutboundFrame,
                                                )>,
                                            }
                                            impl Drop for RpcSlotReleaseGuard {
                                                fn drop(&mut self) {
                                                    if !self.sent
                                                        && !self.cancelled.load(Ordering::Acquire)
                                                    {
                                                        // 仅未主动取消的任务异常 panic/编码失败时补发 503 归还槽位，
                                                        // 严格保证活跃消息 <= MAX_WS_INFLIGHT_RPCS(32) < 通道容量(64)。
                                                        let fallback = json!({
                                                            "method": "remote/rpcResult",
                                                            "id": self.task_id,
                                                            "status": 503,
                                                            "body": { "ok": false, "message": "读取任务异常中断", "notSent": true }
                                                        })
                                                        .to_string();
                                                        let _ = self.tx.try_send((
                                                            self.task_id.clone(),
                                                            self.seq,
                                                            WsOutboundFrame::Text(fallback),
                                                        ));
                                                    }
                                                }
                                            }
                                            let mut slot_guard = RpcSlotReleaseGuard {
                                                sent: false,
                                                cancelled: task_cancelled,
                                                task_id: task_id.clone(),
                                                seq,
                                                tx: tx.clone(),
                                            };
                                            let reply = match execute_ws_rpc_value(
                                                rpc_state,
                                                dev,
                                                secondary_channel,
                                                action,
                                                payload,
                                            )
                                            .await
                                            {
                                                Ok((value, timing)) => json!({
                                                    "method": "remote/rpcResult",
                                                    "id": task_id,
                                                    "status": 200,
                                                    "body": value,
                                                    "serverTiming": timing
                                                }),
                                                Err(err) => {
                                                    let mut err_body = json!({
                                                        "ok": false,
                                                        "message": err.message
                                                    });
                                                    if err.outcome_unknown {
                                                        err_body["outcomeUnknown"] = json!(true);
                                                    } else {
                                                        err_body["notSent"] = json!(true);
                                                    }
                                                    json!({
                                                        "method": "remote/rpcResult",
                                                        "id": task_id,
                                                        "status": err.code,
                                                        "body": err_body
                                                    })
                                                }
                                            };
                                            let fallback_id = task_id.clone();
                                            // JSON 序列化与 fast gzip 放入 blocking 池避免阻塞 Tokio worker；
                                            // 压缩后超 1 MiB（或明文超 8 MiB / 未开启压缩超 256 KiB）回 413 引导前端改走 HTTP。
                                            let encoded = tokio::task::spawn_blocking(move || {
                                                encode_ws_rpc_frame(
                                                    &reply,
                                                    &fallback_id,
                                                    allow_binary_gzip,
                                                )
                                            })
                                            .await
                                            .ok()
                                            .flatten();
                                            if let Some(encoded) = encoded
                                                && !slot_guard.cancelled.load(Ordering::Acquire)
                                            {
                                                slot_guard.sent = true;
                                                let _ = tx.send((task_id, seq, encoded)).await;
                                            }
                                        })
                                        .abort_handle();
                                        inflight_rpc.0.insert(req_id, (seq, handle, cancelled));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) => {
                        close("receive_failed", None);
                        break;
                    }
                    None => {
                        close("peer_eof", None);
                        break;
                    }
                }
                continue;
            }
            received = receiver.recv() => match received {
                Ok(event) => event,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    json!({"method":"remote/resync"})
                }
                Err(_) => {
                    close("event_channel_closed", None);
                    break;
                }
            },
            _ = &mut heartbeat => {
                heartbeat.as_mut().reset(
                    tokio::time::Instant::now() + Duration::from_secs(15)
                );
                json!({"method":"remote/heartbeat"})
            }
        };
        event = controller.event_for_device(&id, event).await;
        let authorized = controller.device_active(&id).await;
        let done = !authorized || !controller.accepting_requests();
        if !authorized {
            event = json!({"method":"remote/unauthorized"});
        } else if done {
            event = json!({"method":"remote/disconnected"});
        }
        let Ok(text) = serde_json::to_string(&event) else {
            close("serialization_failed", None);
            break;
        };
        let outbound = if allow_binary_gzip && text.len() >= WS_GZIP_THRESHOLD_BYTES {
            let text_for_fallback = text.clone();
            tokio::task::spawn_blocking(move || encode_ws_json_frame(text, true))
                .await
                .unwrap_or(WsOutboundFrame::Text(text_for_fallback))
        } else {
            WsOutboundFrame::Text(text)
        };
        if socket
            .send(outbound.into_ws_message())
            .await
            .is_err()
        {
            close("send_failed", None);
            break;
        }
        if done {
            close(
                if authorized {
                    "server_stopped"
                } else {
                    "authorization_inactive"
                },
                None,
            );
            let _ = socket.close().await;
            break;
        }
    }
}
