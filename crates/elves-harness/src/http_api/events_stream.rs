use super::*;

const UNAUTHORIZED_FRAME: &str = r#"{"method":"remote/unauthorized"}"#;
const DISCONNECTED_FRAME: &str = r#"{"method":"remote/disconnected"}"#;

enum StreamGate {
    Active,
    Unauthorized,
    Disconnected,
}

impl StreamGate {
    fn terminal_notice(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Active => None,
            Self::Unauthorized => Some((UNAUTHORIZED_FRAME, "authorization_inactive")),
            Self::Disconnected => Some((DISCONNECTED_FRAME, "server_stopped")),
        }
    }

    fn terminal_event(self) -> Option<(Value, &'static str)> {
        match self {
            Self::Active => None,
            Self::Unauthorized => Some((
                json!({"method":"remote/unauthorized"}),
                "authorization_inactive",
            )),
            Self::Disconnected => Some((json!({"method":"remote/disconnected"}), "server_stopped")),
        }
    }
}

async fn check_stream_gate(controller: &HarnessController, device_id: &str) -> StreamGate {
    if !controller.device_active(device_id).await {
        StreamGate::Unauthorized
    } else if !controller.accepting_requests() {
        StreamGate::Disconnected
    } else {
        StreamGate::Active
    }
}

fn record_ws_close(
    diagnostic: &mut Option<WebSocketConnectionDiagnostic>,
    reason: &'static str,
    code: Option<u16>,
) {
    if let Some(diag) = diagnostic.as_mut() {
        diag.close_reason = reason;
        diag.close_code = code;
    }
}

async fn close_ws_with_notice(
    socket: &mut WebSocket,
    diagnostic: &mut Option<WebSocketConnectionDiagnostic>,
    notice_json: &'static str,
    reason: &'static str,
) {
    let _ = socket
        .send(WebSocketMessage::Text(notice_json.into()))
        .await;
    record_ws_close(diagnostic, reason, None);
    let _ = socket.close().await;
}

/// 核验设备授权与可选服务接收状态；失效时下发对应终止通知、写入诊断原因并关闭套接字，返回 `false`。
async fn ensure_ws_active(
    socket: &mut WebSocket,
    controller: &HarnessController,
    device_id: &str,
    diagnostic: &mut Option<WebSocketConnectionDiagnostic>,
    check_accepting: bool,
) -> bool {
    if !controller.device_active(device_id).await {
        close_ws_with_notice(
            socket,
            diagnostic,
            UNAUTHORIZED_FRAME,
            "authorization_inactive",
        )
        .await;
        return false;
    }
    if check_accepting && !controller.accepting_requests() {
        close_ws_with_notice(socket, diagnostic, DISCONNECTED_FRAME, "server_stopped").await;
        return false;
    }
    true
}

async fn encode_ws_event_frame(text: String, allow_binary_gzip: bool) -> WsOutboundFrame {
    if allow_binary_gzip && text.len() >= WS_GZIP_THRESHOLD_BYTES {
        let fallback = text.clone();
        tokio::task::spawn_blocking(move || encode_ws_json_frame(text, true))
            .await
            .unwrap_or(WsOutboundFrame::Text(fallback))
    } else {
        WsOutboundFrame::Text(text)
    }
}

fn rpc_error_reply_text(req_id: &str, status: u16, message: &str) -> String {
    json!({
        "method": "remote/rpcResult",
        "id": req_id,
        "status": status,
        "body": { "ok": false, "message": message, "notSent": true }
    })
    .to_string()
}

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
    let receiver = state.controller.tunnel.subscribe_events();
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
                if let Some((notice, _)) =
                    check_stream_gate(&controller, &id).await.terminal_notice()
                {
                    return Some((
                        Ok::<_, Infallible>(Event::default().data(notice)),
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
                        Arc::new(json!({"method":"remote/resync"}))
                    }
                    Some(Err(_)) => return None,
                    None => {
                        heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
                        Arc::new(json!({"method":"remote/heartbeat"}))
                    }
                };
                if notifications_only {
                    let Some(event) = filter_notification_stream_event(&id, event, |ev| {
                        controller.event_for_device(&id, ev)
                    })
                    .await
                    else {
                        continue;
                    };
                    break event;
                }
                let event = controller.event_for_device(&id, event).await;
                heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
                break event;
            };
            let done = match check_stream_gate(&controller, &id).await.terminal_event() {
                Some((terminal, _)) => {
                    event = terminal;
                    true
                }
                None => false,
            };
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

/// OPT-053：通知专用 SSE（`notifications=true`）在进入 `event_for_device` 公开清洗前于 `&Value` 上做 O(1) 零分配预判。
/// 仅当 `method` 属于 `notification_stream_event` 允许的通知/生命周期方法，或发给其他设备的 `targetDevice`
/// （将被 `event_for_device` 替换为保留序号的 `remote/heartbeat`）时才继续向下游传递。
pub(crate) fn notification_stream_may_emit(event: &Value, device_id: &str) -> bool {
    if crate::item_ref::FrameRef::new(event)
        .target_device()
        .is_some_and(|id| id != device_id)
    {
        return true;
    }
    matches!(
        event["method"].as_str(),
        Some(
            "remote/notification"
                | "remote/heartbeat"
                | "remote/resync"
                | "remote/reconnected"
                | "remote/disconnected"
                | "remote/authorizationChanged"
                | "remote/unauthorized"
                | "remote/settingsChanged"
                | "thread/deleted"
        )
    )
}

pub(crate) async fn filter_notification_stream_event<F, Fut>(
    device_id: &str,
    event: Arc<Value>,
    sanitize: F,
) -> Option<Value>
where
    F: FnOnce(Arc<Value>) -> Fut,
    Fut: std::future::Future<Output = Value>,
{
    if !notification_stream_may_emit(event.as_ref(), device_id) {
        return None;
    }
    let sanitized = sanitize(event).await;
    notification_stream_event(&sanitized)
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

struct WsSessionCtx {
    state: WebState,
    controller: Arc<HarnessController>,
    device: Device,
    secondary_channel: bool,
    allow_binary_gzip: bool,
    diagnostic: Option<WebSocketConnectionDiagnostic>,
    inflight_rpc: AbortMapGuard,
    next_rpc_seq: u64,
    last_ping_at: Option<tokio::time::Instant>,
    rpc_tx: tokio::sync::mpsc::Sender<(String, u64, WsOutboundFrame)>,
}

/// 将已完成的单条 Read-Over-WS RPC 结果写回套接字；
/// 返回 `false` 表示连接已关闭或发送失败，调用方应终止主循环。
async fn deliver_ws_rpc_result(
    socket: &mut WebSocket,
    ws: &mut WsSessionCtx,
    done_id: String,
    done_seq: u64,
    frame: WsOutboundFrame,
) -> bool {
    let matched = ws
        .inflight_rpc
        .0
        .get(&done_id)
        .is_some_and(|(seq, _, _)| *seq == done_seq);
    if !matched {
        // 旧请求已被 rpcCancel 并被同名 req_id 复用：静默丢弃过期结果，绝不误删新句柄或串包。
        return true;
    }
    ws.inflight_rpc.0.remove(&done_id);
    if !ensure_ws_active(
        socket,
        &ws.controller,
        &ws.device.id,
        &mut ws.diagnostic,
        true,
    )
    .await
    {
        return false;
    }
    if socket.send(frame.into_ws_message()).await.is_err() {
        record_ws_close(&mut ws.diagnostic, "send_failed", None);
        return false;
    }
    true
}

fn spawn_ws_rpc_task(ws: &mut WsSessionCtx, req_id: String, action: String, payload: Value) {
    ws.next_rpc_seq = ws.next_rpc_seq.wrapping_add(1);
    let seq = ws.next_rpc_seq;
    let rpc_state = ws.state.clone();
    let dev = ws.device.clone();
    let secondary_channel = ws.secondary_channel;
    let allow_binary_gzip = ws.allow_binary_gzip;
    let tx = ws.rpc_tx.clone();
    let task_id = req_id.clone();
    let cancelled = Arc::new(AtomicBool::new(false));
    let task_cancelled = cancelled.clone();
    let handle = tokio::spawn(async move {
        struct RpcSlotReleaseGuard {
            sent: bool,
            cancelled: Arc<AtomicBool>,
            task_id: String,
            seq: u64,
            tx: tokio::sync::mpsc::Sender<(String, u64, WsOutboundFrame)>,
        }
        impl Drop for RpcSlotReleaseGuard {
            fn drop(&mut self) {
                if !self.sent && !self.cancelled.load(Ordering::Acquire) {
                    // 仅未主动取消的任务异常 panic/编码失败时补发 503 归还槽位，
                    // 严格保证活跃消息 <= MAX_WS_INFLIGHT_RPCS(32) < 通道容量(64)。
                    let fallback = rpc_error_reply_text(&self.task_id, 503, "读取任务异常中断");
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
        let reply =
            match execute_ws_rpc_value(rpc_state, dev, secondary_channel, action, payload).await {
                Ok((value, timing)) => json!({
                    "method": "remote/rpcResult",
                    "id": task_id,
                    "status": 200,
                    "body": value,
                    "serverTiming": timing
                }),
                Err(err) => {
                    let err_body = err.error_payload(false);
                    json!({
                        "method": "remote/rpcResult",
                        "id": task_id,
                        "status": err.status_code(),
                        "body": err_body
                    })
                }
            };
        let fallback_id = task_id.clone();
        // JSON 序列化与 fast gzip 放入 blocking 池避免阻塞 Tokio worker；
        // 压缩后超 1 MiB（或明文超 8 MiB / 未开启压缩超 256 KiB）回 413 引导前端改走 HTTP。
        let encoded = tokio::task::spawn_blocking(move || {
            encode_ws_rpc_frame(&reply, &fallback_id, allow_binary_gzip)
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
    ws.inflight_rpc.0.insert(req_id, (seq, handle, cancelled));
}

async fn handle_ws_ping(
    socket: &mut WebSocket,
    ws: &mut WsSessionCtx,
    frame: &Value,
    heartbeat: &mut std::pin::Pin<&mut tokio::time::Sleep>,
) -> bool {
    // 手机端 Wi-Fi 切换或半开静默探测：轻量应用层 ping 立即回复 remote/pong 并校验授权状态，
    // 不进入事件序号或日志、不阻塞业务锁；单连接按 250ms 最小间隔节流（前端另有 1000ms 间隔/延迟补发留 4 倍余量），
    // 既防止高频 ping 放大磁盘 stat 与全局 auth 锁争用，又杜绝节流误杀健康探测。
    let now = tokio::time::Instant::now();
    if ws
        .last_ping_at
        .is_some_and(|prev| now.saturating_duration_since(prev) < Duration::from_millis(250))
    {
        return true;
    }
    ws.last_ping_at = Some(now);
    if !ensure_ws_active(
        socket,
        &ws.controller,
        &ws.device.id,
        &mut ws.diagnostic,
        true,
    )
    .await
    {
        return false;
    }
    let ping_id = frame["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_graphic()));
    let pong = match ping_id {
        Some(pid) => json!({ "method": "remote/pong", "id": pid }),
        None => json!({ "method": "remote/pong" }),
    };
    if socket
        .send(WebSocketMessage::Text(pong.to_string().into()))
        .await
        .is_err()
    {
        record_ws_close(&mut ws.diagnostic, "send_failed", None);
        return false;
    }
    heartbeat
        .as_mut()
        .reset(tokio::time::Instant::now() + Duration::from_secs(15));
    true
}

async fn handle_ws_rpc_frame(
    socket: &mut WebSocket,
    ws: &mut WsSessionCtx,
    rpc_rx: &mut tokio::sync::mpsc::Receiver<(String, u64, WsOutboundFrame)>,
    frame: &Value,
) -> bool {
    let req_id = frame["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 64);
    let action = frame["action"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 64);
    let (Some(req_id), Some(action)) = (req_id, action) else {
        return true;
    };
    let req_id = req_id.to_owned();
    let action = action.to_owned();
    // 接收新 rpc 前先非阻塞排空已完成结果并回收槽位，既保留公平 select! 不饿死事件流，又防假 429 与堆积。
    for _ in 0..64 {
        let Ok((done_id, done_seq, done_frame)) = rpc_rx.try_recv() else {
            break;
        };
        if !deliver_ws_rpc_result(socket, ws, done_id, done_seq, done_frame).await {
            return false;
        }
    }
    if !ws.controller.device_active(&ws.device.id).await {
        let reply = rpc_error_reply_text(&req_id, 401, "访问授权已失效，请重新连接");
        let _ = socket.send(WebSocketMessage::Text(reply.into())).await;
        close_ws_with_notice(
            socket,
            &mut ws.diagnostic,
            UNAUTHORIZED_FRAME,
            "authorization_inactive",
        )
        .await;
        return false;
    }
    if !ws.controller.accepting_requests() {
        let reply = rpc_error_reply_text(&req_id, 503, "服务正在关闭，请稍后重试");
        if socket
            .send(WebSocketMessage::Text(reply.into()))
            .await
            .is_err()
        {
            record_ws_close(&mut ws.diagnostic, "send_failed", None);
            return false;
        }
        return true;
    }
    if ws.inflight_rpc.0.len() >= MAX_WS_INFLIGHT_RPCS || ws.inflight_rpc.0.contains_key(&req_id) {
        let reply = rpc_error_reply_text(&req_id, 429, "并发读取请求过多，请稍后重试");
        if socket
            .send(WebSocketMessage::Text(reply.into()))
            .await
            .is_err()
        {
            record_ws_close(&mut ws.diagnostic, "send_failed", None);
            return false;
        }
        return true;
    }
    let payload = if frame["payload"].is_object() {
        frame["payload"].clone()
    } else {
        json!({})
    };
    spawn_ws_rpc_task(ws, req_id, action, payload);
    true
}

async fn handle_ws_incoming(
    socket: &mut WebSocket,
    ws: &mut WsSessionCtx,
    rpc_rx: &mut tokio::sync::mpsc::Receiver<(String, u64, WsOutboundFrame)>,
    heartbeat: &mut std::pin::Pin<&mut tokio::time::Sleep>,
    incoming: Option<Result<WebSocketMessage, axum::Error>>,
) -> bool {
    match incoming {
        Some(Ok(WebSocketMessage::Close(frame))) => {
            record_ws_close(&mut ws.diagnostic, "peer_close", frame.map(|f| f.code));
            let _ = socket.close().await;
            false
        }
        Some(Ok(WebSocketMessage::Ping(_))) => {
            if !ensure_ws_active(
                socket,
                &ws.controller,
                &ws.device.id,
                &mut ws.diagnostic,
                false,
            )
            .await
            {
                return false;
            }
            if socket.flush().await.is_err() {
                record_ws_close(&mut ws.diagnostic, "flush_failed", None);
                return false;
            }
            true
        }
        Some(Ok(WebSocketMessage::Text(text))) => {
            if let Ok(frame) = serde_json::from_str::<Value>(&text) {
                match frame["type"].as_str() {
                    Some("ping") => return handle_ws_ping(socket, ws, &frame, heartbeat).await,
                    Some("rpcCancel") => {
                        if let Some(req_id) = frame["id"].as_str()
                            && let Some((_, handle, cancelled)) = ws.inflight_rpc.0.remove(req_id)
                        {
                            // 先标取消再 abort，防止被主动取消的任务向有界 rpc_tx 注入无意义 503 垃圾帧。
                            cancelled.store(true, Ordering::Release);
                            handle.abort();
                        }
                    }
                    Some("rpc") => return handle_ws_rpc_frame(socket, ws, rpc_rx, &frame).await,
                    _ => {}
                }
            }
            true
        }
        Some(Ok(_)) => true,
        Some(Err(error)) => {
            record_ws_close(&mut ws.diagnostic, "receive_failed", None);
            if let Some(diag) = ws.diagnostic.as_mut() {
                diag.close_detail = Some(super::request_diag::sanitize_diag_text(
                    &error.to_string(),
                    super::request_diag::MAX_DIAG_CLOSE_DETAIL_CHARS,
                ));
            }
            false
        }
        None => {
            record_ws_close(&mut ws.diagnostic, "peer_eof", None);
            false
        }
    }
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
    let mut diagnostic = diagnostic.map(WebSocketConnectionDiagnostic::start);
    let mut receiver = controller.tunnel.subscribe_events();
    let ready = controller
        .replay_for_device(&device.id, channels::replay(&controller, &uri))
        .await;
    if !controller.device_active(&device.id).await || !controller.accepting_requests() {
        record_ws_close(&mut diagnostic, "inactive_at_upgrade", None);
        let _ = socket.close().await;
        return;
    }
    let ready_frame = encode_ws_event_frame(ready.to_string(), allow_binary_gzip).await;
    if socket.send(ready_frame.into_ws_message()).await.is_err() {
        record_ws_close(&mut diagnostic, "initial_send_failed", None);
        return;
    }
    // 复用既有 /api/events/ws 双向通道承载白名单只读 JSON 查询（Read-Over-WS）：
    // 突破浏览器 HTTP/1.1 同源 6 连接限制并支持 rpcCancel 穿透取消后端任务；
    // 通过单调 seq 隔离同名 req_id 复用防串包，有界通道防内存堆积，>=4 KiB 支持 6 字节头二进制 gzip，超限回 413 引导改走 HTTP。
    let (rpc_tx, mut rpc_rx) = tokio::sync::mpsc::channel::<(String, u64, WsOutboundFrame)>(64);
    let mut ws = WsSessionCtx {
        state,
        controller,
        device,
        secondary_channel,
        allow_binary_gzip,
        diagnostic,
        inflight_rpc: AbortMapGuard(HashMap::new()),
        next_rpc_seq: 0,
        last_ping_at: None,
        rpc_tx,
    };
    let heartbeat = tokio::time::sleep(Duration::from_secs(15));
    tokio::pin!(heartbeat);
    loop {
        // 升级时与每帧下发前均执行 device_active 核验，去掉循环顶部的紧邻重复检查以将热路径开销减半。
        // 保持 Tokio select! 默认公平随机调度，避免高频 RPC 饿死实时事件流或 15s 心跳/撤销检查。
        let raw_event = tokio::select! {
            Some((done_id, done_seq, frame)) = rpc_rx.recv() => {
                if !deliver_ws_rpc_result(&mut socket, &mut ws, done_id, done_seq, frame).await {
                    break;
                }
                continue;
            }
            incoming = socket.recv() => {
                if !handle_ws_incoming(&mut socket, &mut ws, &mut rpc_rx, &mut heartbeat, incoming).await {
                    break;
                }
                continue;
            }
            received = receiver.recv() => match received {
                Ok(event) => event,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    Arc::new(json!({"method":"remote/resync"}))
                }
                Err(_) => {
                    record_ws_close(&mut ws.diagnostic, "event_channel_closed", None);
                    break;
                }
            },
            _ = &mut heartbeat => {
                heartbeat.as_mut().reset(
                    tokio::time::Instant::now() + Duration::from_secs(15)
                );
                Arc::new(json!({"method":"remote/heartbeat"}))
            }
        };
        let mut event = ws
            .controller
            .event_for_device(&ws.device.id, raw_event)
            .await;
        let terminal_reason = match check_stream_gate(&ws.controller, &ws.device.id)
            .await
            .terminal_event()
        {
            Some((terminal, reason)) => {
                event = terminal;
                Some(reason)
            }
            None => None,
        };
        let Ok(text) = serde_json::to_string(&event) else {
            record_ws_close(&mut ws.diagnostic, "serialization_failed", None);
            break;
        };
        let outbound = encode_ws_event_frame(text, ws.allow_binary_gzip).await;
        if socket.send(outbound.into_ws_message()).await.is_err() {
            record_ws_close(&mut ws.diagnostic, "send_failed", None);
            break;
        }
        if let Some(reason) = terminal_reason {
            record_ws_close(&mut ws.diagnostic, reason, None);
            let _ = socket.close().await;
            break;
        }
    }
}
