//! Magpie 风格的下游 Responses WebSocket 入口（参考 `responses_ws.go`）。
//!
//! 接受 Codex 等客户端对 `GET /v1/responses`（`Upgrade: websocket`）的 WebSocket 连接：
//! - 单连接保留最近 2 轮 `heldTurn`（`SOCKET_KEEP = 2`），将增量 `previous_response_id` 还原为完整上下文；
//! - 本地处理 `generate: false` 预热帧与 `response.interrupt` 中断帧（含首字节等待期取消、ID 校验与中断后续聊）；
//! - 缺失 `previous_response_id` 时返回标准 `previous_response_not_found` 错误帧；
//! - 维护待处理帧队列，流式完成期间提前到达的下一轮 `response.create` 绝不丢弃；
//! - 每轮 `response.create` 剥离 WS 专属字段（`type`/`previous_response_id`/`generate`）后重放进统一 `Gateway`。

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::StreamExt;
use serde_json::{Map, Value, json};
use tokio_tungstenite::tungstenite::http::HeaderMap;

use crate::gateway::ir::{SseParser, generate_id};
use crate::gateway::{Gateway, GatewayResponse, InboundGatewayRequest};
use crate::proxy_log::ProxyRequestTransport;
use crate::request_headers::ResponsesRequestOperation;
use crate::settings::RelayProtocol;

const SOCKET_KEEP: usize = 2;

struct HeldTurn {
    id: String,
    items: Vec<Value>,
}

/// 处理已升级成功的下游 `GET /v1/responses` WebSocket 连接。
pub async fn handle_downstream_websocket(
    mut socket: WebSocket,
    gateway: Arc<Gateway>,
    path: String,
    upgrade_headers: HeaderMap,
    remote_addr: Option<String>,
) {
    let mut held_turns: VecDeque<HeldTurn> = VecDeque::with_capacity(SOCKET_KEEP + 1);
    let mut pending_frames: VecDeque<String> = VecDeque::new();

    loop {
        let text = if let Some(queued) = pending_frames.pop_front() {
            queued
        } else {
            let Some(incoming) = socket.recv().await else {
                break;
            };
            match incoming {
                Ok(Message::Text(text)) => text.to_string(),
                Ok(Message::Ping(payload)) => {
                    let _ = socket.send(Message::Pong(payload)).await;
                    continue;
                }
                Ok(Message::Pong(_)) => continue,
                Ok(Message::Close(_)) => break,
                Ok(Message::Binary(_)) => {
                    let _ = send_ws_error(
                        &mut socket,
                        400,
                        "invalid_request",
                        "WebSocket endpoint only accepts JSON text frames.",
                        None,
                    )
                    .await;
                    continue;
                }
                Err(_) => break,
            }
        };

        let mut payload = match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => map,
            _ => {
                let _ = send_ws_error(
                    &mut socket,
                    400,
                    "invalid_json",
                    "WebSocket message must be a JSON object.",
                    None,
                )
                .await;
                continue;
            }
        };

        let frame_type = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();

        match frame_type.as_str() {
            "response.interrupt" => {
                // 空闲时没有正在进行的轮次：对齐 Magpie 返回 `response.interrupt.failed`。
                let req_resp_id = payload
                    .get("response_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let _ = socket
                    .send(Message::Text(
                        json!({
                            "type": "response.interrupt.failed",
                            "response_id": req_resp_id
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
                continue;
            }
            "response.create" => {}
            _ => {
                let _ = send_ws_error(
                    &mut socket,
                    400,
                    "invalid_request",
                    &format!("Unsupported WebSocket event type: {frame_type}"),
                    None,
                )
                .await;
                continue;
            }
        }

        // 先解析并拼接 `previous_response_id`（即使后续是 `generate: false` 预热帧也保持校验一致）。
        let incoming_items = normalize_input_items(payload.get("input"));
        let full_input_items = if let Some(prev_id) = payload
            .get("previous_response_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            match held_turns.iter().rev().find(|turn| turn.id == prev_id) {
                Some(held) => {
                    let mut combined = held.items.clone();
                    combined.extend(incoming_items);
                    combined
                }
                None => {
                    if send_ws_error(
                        &mut socket,
                        400,
                        "previous_response_not_found",
                        &format!(
                            "Previous response '{prev_id}' was not found on this WebSocket connection."
                        ),
                        Some("previous_response_id"),
                    )
                    .await
                    .is_err()
                    {
                        break;
                    }
                    continue;
                }
            }
        } else {
            incoming_items
        };

        // 处理 Codex 连接预热帧：`generate: false` 本地直接应答并登记轮次，不发往上游。
        if payload.get("generate").and_then(Value::as_bool) == Some(false) {
            let warmup_id = generate_id("resp");
            let model = payload
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let created_at = unix_now_seconds();
            push_held_turn(
                &mut held_turns,
                HeldTurn {
                    id: warmup_id.clone(),
                    items: full_input_items,
                },
            );
            let created_obj = json!({
                "id": warmup_id,
                "object": "response",
                "created_at": created_at,
                "status": "in_progress",
                "model": model,
                "output": [],
            });
            let completed_obj = json!({
                "id": warmup_id,
                "object": "response",
                "created_at": created_at,
                "status": "completed",
                "model": model,
                "output": [],
                "usage": {
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "total_tokens": 0
                }
            });
            if socket
                .send(Message::Text(
                    json!({"type": "response.created", "response": created_obj})
                        .to_string()
                        .into(),
                ))
                .await
                .is_err()
            {
                break;
            }
            if socket
                .send(Message::Text(
                    json!({"type": "response.completed", "response": completed_obj})
                        .to_string()
                        .into(),
                ))
                .await
                .is_err()
            {
                break;
            }
            continue;
        }

        payload.remove("type");
        payload.remove("previous_response_id");
        payload.remove("generate");
        payload.insert("input".into(), Value::Array(full_input_items.clone()));
        payload.insert("stream".into(), Value::Bool(true));

        let body_bytes = match serde_json::to_vec(&Value::Object(payload)) {
            Ok(bytes) => Bytes::from(bytes),
            Err(err) => {
                let _ = send_ws_error(&mut socket, 400, "invalid_request", &err.to_string(), None)
                    .await;
                continue;
            }
        };

        // 首字节等待阶段同样监听下游 `response.interrupt` 与断连，避免推理模型思考期无法中止。
        let gw_fut = gateway.handle_model_request(InboundGatewayRequest {
            inbound_protocol: RelayProtocol::Responses,
            responses_operation: ResponsesRequestOperation::Create,
            is_count_tokens: false,
            method: "POST".to_string(),
            path: path.clone(),
            headers: upgrade_headers.clone(),
            body: body_bytes,
            remote_addr: remote_addr.clone(),
            transport: ProxyRequestTransport::Ws,
        });
        tokio::pin!(gw_fut);

        let mut pre_interrupted = false;
        let mut disconnected = false;
        let mut pre_interrupt_id: Option<String> = None;

        let response = loop {
            tokio::select! {
                biased;
                ws_in = socket.recv() => {
                    match ws_in {
                        Some(Ok(Message::Text(txt))) => {
                            if let Some(req_id) = parse_interrupt_request_id(&txt) {
                                pre_interrupted = true;
                                let resp_id = req_id
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or_else(|| generate_id("resp"));
                                pre_interrupt_id = Some(resp_id.clone());
                                let _ = send_interrupt_outcome(&mut socket, &resp_id).await;
                                break None;
                            } else {
                                pending_frames.push_back(txt.to_string());
                            }
                        }
                        Some(Ok(Message::Ping(p))) => {
                            let _ = socket.send(Message::Pong(p)).await;
                        }
                        Some(Ok(Message::Pong(_))) => {}
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                            disconnected = true;
                            break None;
                        }
                        _ => {}
                    }
                }
                resp = &mut gw_fut => break Some(resp),
            }
        };

        if disconnected {
            break;
        }
        if pre_interrupted {
            if let Some(id) = pre_interrupt_id {
                push_held_turn(
                    &mut held_turns,
                    HeldTurn {
                        id,
                        items: full_input_items,
                    },
                );
            }
            continue;
        }

        let Some(response) = response else {
            continue;
        };

        match response {
            GatewayResponse::Buffered {
                status,
                content_type,
                headers,
                body,
            } => {
                if (200..300).contains(&status) {
                    if content_type
                        .to_ascii_lowercase()
                        .contains("text/event-stream")
                    {
                        // 兼容 2xx Buffered SSE 响应（例如本地压缩或 Claude wait-for-user），
                        // 按 SSE 逐帧转发为 WS 事件并同步更新 held_turns，避免误按单 JSON 解析报 502。
                        if forward_buffered_sse_to_ws(
                            &mut socket,
                            &body,
                            full_input_items,
                            &mut held_turns,
                        )
                        .await
                        {
                            break;
                        }
                        continue;
                    }
                    let Ok(val) = serde_json::from_slice::<Value>(&body) else {
                        let _ = send_ws_error(
                            &mut socket,
                            502,
                            "invalid_upstream_response",
                            "Upstream returned non-JSON 2xx response.",
                            None,
                        )
                        .await;
                        continue;
                    };
                    let id = val
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    let Some(id) = id else {
                        let _ = send_ws_error(
                            &mut socket,
                            502,
                            "invalid_upstream_response",
                            "Upstream response JSON is missing a valid id.",
                            None,
                        )
                        .await;
                        continue;
                    };

                    // 上游无视 stream: true 返回单 JSON 时，按 Codex WS 期望顺序合成 created -> output_item.done -> 终态事件。
                    let mut created_resp = val.clone();
                    if let Some(map) = created_resp.as_object_mut() {
                        map.insert("status".into(), json!("in_progress"));
                        map.insert("output".into(), json!([]));
                    }
                    if socket
                        .send(Message::Text(
                            json!({"type": "response.created", "response": created_resp})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .is_err()
                    {
                        break;
                    }
                    if let Some(outputs) = val.get("output").and_then(Value::as_array) {
                        for (idx, item) in outputs.iter().enumerate() {
                            if socket
                                .send(Message::Text(
                                    json!({
                                        "type": "response.output_item.done",
                                        "output_index": idx,
                                        "item": item
                                    })
                                    .to_string()
                                    .into(),
                                ))
                                .await
                                .is_err()
                            {
                                disconnected = true;
                                break;
                            }
                        }
                    }
                    if disconnected {
                        break;
                    }

                    let resp_status = val
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    let terminal_type = match resp_status {
                        "failed" => "response.failed",
                        "incomplete" => "response.incomplete",
                        "cancelled" => "response.cancelled",
                        _ => "response.completed",
                    };
                    if resp_status == "completed" {
                        let mut combined = full_input_items;
                        if let Some(out) = val.get("output").and_then(Value::as_array) {
                            combined.extend(out.iter().cloned());
                        }
                        push_held_turn(
                            &mut held_turns,
                            HeldTurn {
                                id,
                                items: combined,
                            },
                        );
                    }
                    if socket
                        .send(Message::Text(
                            json!({"type": terminal_type, "response": val})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .is_err()
                    {
                        break;
                    }
                } else {
                    let error_payload = build_ws_error_from_http(status, &headers, &body);
                    if socket
                        .send(Message::Text(error_payload.to_string().into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
            GatewayResponse::Stream { mut stream, .. } => {
                let mut sse = SseParser::default();
                let mut turn_output_items: Vec<Value> = Vec::new();
                let mut current_response_id: Option<String> = None;
                let mut completed_id: Option<String> = None;
                let mut turn_ended = false;
                let mut interrupted = false;

                loop {
                    tokio::select! {
                        biased;
                        ws_in = socket.recv() => {
                            match ws_in {
                                Some(Ok(Message::Text(txt))) => {
                                    if let Some(req_id) = parse_interrupt_request_id(&txt) {
                                        let active_id = current_response_id.as_deref();
                                        let matches_active = match (req_id.as_deref(), active_id) {
                                            (None, _) | (Some(""), _) => true,
                                            (Some(r), Some(a)) => r == a,
                                            (Some(_), None) => true,
                                        };
                                        if matches_active {
                                            interrupted = true;
                                            turn_ended = true;
                                            let target_id = current_response_id
                                                .clone()
                                                .or(req_id.filter(|s| !s.is_empty()))
                                                .unwrap_or_else(|| generate_id("resp"));
                                            current_response_id = Some(target_id.clone());
                                            let _ = send_interrupt_outcome(&mut socket, &target_id).await;
                                            break;
                                        } else {
                                            let _ = socket.send(Message::Text(
                                                json!({
                                                    "type": "response.interrupt.failed",
                                                    "response_id": req_id.unwrap_or_default()
                                                })
                                                .to_string()
                                                .into(),
                                            )).await;
                                        }
                                    } else {
                                        // 保护在终态前后毫秒级到达的下一轮 `response.create`：入队留给外层循环消费，绝不丢弃。
                                        pending_frames.push_back(txt.to_string());
                                    }
                                }
                                Some(Ok(Message::Ping(p))) => {
                                    let _ = socket.send(Message::Pong(p)).await;
                                }
                                Some(Ok(Message::Pong(_))) => {}
                                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                    disconnected = true;
                                    break;
                                }
                                _ => {}
                            }
                        }
                        chunk = stream.next() => {
                            match chunk {
                                Some(Ok(bytes)) => {
                                    for frame in sse.push(&bytes) {
                                        match forward_sse_frame_to_ws(
                                            &mut socket,
                                            frame.event.as_deref(),
                                            &frame.data,
                                            &mut turn_output_items,
                                            &mut current_response_id,
                                            &mut completed_id,
                                        ).await {
                                            ForwardResult::Continue => {}
                                            ForwardResult::Terminal => {
                                                turn_ended = true;
                                                break;
                                            }
                                            ForwardResult::Disconnected => {
                                                disconnected = true;
                                                break;
                                            }
                                        }
                                    }
                                    if disconnected || turn_ended {
                                        break;
                                    }
                                }
                                Some(Err(err)) => {
                                    let _ = send_ws_error(
                                        &mut socket,
                                        502,
                                        "upstream_stream_error",
                                        &err.to_string(),
                                        None,
                                    ).await;
                                    close_failed_stream(&mut socket).await;
                                    disconnected = true;
                                    break;
                                }
                                None => {
                                    for frame in sse.finish() {
                                        match forward_sse_frame_to_ws(
                                            &mut socket,
                                            frame.event.as_deref(),
                                            &frame.data,
                                            &mut turn_output_items,
                                            &mut current_response_id,
                                            &mut completed_id,
                                        ).await {
                                            ForwardResult::Continue => {}
                                            ForwardResult::Terminal => {
                                                turn_ended = true;
                                                break;
                                            }
                                            ForwardResult::Disconnected => {
                                                disconnected = true;
                                                break;
                                            }
                                        }
                                    }
                                    break;
                                }
                            }
                        }
                    }
                }

                if disconnected {
                    break;
                }

                // 上游未下发任何终态事件即关闭流：发送 1011 关闭连接触发客户端重连重试，绝不静默挂死。
                if !interrupted && !turn_ended {
                    let _ = socket
                        .send(Message::Close(Some(CloseFrame {
                            code: 1011,
                            reason: "the reply ended before response.completed".into(),
                        })))
                        .await;
                    break;
                }

                if interrupted {
                    // 对齐 Magpie：中断轮次保留 `(id, full_input_items)`（不保留被丢弃的 partial output）以支持 Codex 中断后续聊。
                    if let Some(id) = current_response_id.filter(|s| !s.is_empty()) {
                        push_held_turn(
                            &mut held_turns,
                            HeldTurn {
                                id,
                                items: full_input_items,
                            },
                        );
                    }
                } else if let Some(id) = completed_id.filter(|s| !s.is_empty()) {
                    let mut combined = full_input_items;
                    combined.extend(turn_output_items);
                    push_held_turn(
                        &mut held_turns,
                        HeldTurn {
                            id,
                            items: combined,
                        },
                    );
                }
            }
        }
    }
}

enum ForwardResult {
    Continue,
    Terminal,
    Disconnected,
}

/// 将 2xx Buffered SSE 字节流逐帧转发为 WS 事件，并在收到 `response.completed` 时更新 `held_turns`。
/// 返回 `true` 表示连接已断开或因缺少终态事件主动关闭，需要结束外层 WS 循环。
async fn forward_buffered_sse_to_ws(
    socket: &mut WebSocket,
    body: &[u8],
    full_input_items: Vec<Value>,
    held_turns: &mut VecDeque<HeldTurn>,
) -> bool {
    let mut sse = SseParser::default();
    let mut turn_output_items: Vec<Value> = Vec::new();
    let mut current_response_id: Option<String> = None;
    let mut completed_id: Option<String> = None;
    let mut turn_ended = false;
    let mut disconnected = false;
    let mut frames = sse.push(body);
    frames.extend(sse.finish());
    for frame in frames {
        match forward_sse_frame_to_ws(
            socket,
            frame.event.as_deref(),
            &frame.data,
            &mut turn_output_items,
            &mut current_response_id,
            &mut completed_id,
        )
        .await
        {
            ForwardResult::Continue => {}
            ForwardResult::Terminal => {
                turn_ended = true;
                break;
            }
            ForwardResult::Disconnected => {
                disconnected = true;
                break;
            }
        }
    }
    if disconnected {
        return true;
    }
    if !turn_ended {
        let _ = socket
            .send(Message::Close(Some(CloseFrame {
                code: 1011,
                reason: "the reply ended before response.completed".into(),
            })))
            .await;
        return true;
    }
    if let Some(id) = completed_id.filter(|s| !s.is_empty()) {
        let mut combined = full_input_items;
        combined.extend(turn_output_items);
        push_held_turn(
            held_turns,
            HeldTurn {
                id,
                items: combined,
            },
        );
    }
    false
}

async fn forward_sse_frame_to_ws(
    socket: &mut WebSocket,
    event_name: Option<&str>,
    data: &str,
    turn_output_items: &mut Vec<Value>,
    current_response_id: &mut Option<String>,
    completed_id: &mut Option<String>,
) -> ForwardResult {
    let trimmed = data.trim();
    if trimmed.is_empty() || trimmed == "[DONE]" {
        return ForwardResult::Continue;
    }
    let Ok(mut val) = serde_json::from_str::<Value>(trimmed) else {
        // 丢弃非 JSON 文本保活行（如 `data: ping`），防止严格客户端解析失败。
        return ForwardResult::Continue;
    };
    let Some(map) = val.as_object_mut() else {
        return ForwardResult::Continue;
    };

    // 若上游 SSE 将事件类型写在 `event:` 而 JSON 内部漏了 `type`，自动补齐。
    if !map
        .get("type")
        .is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty()))
    {
        if let Some(ev) = event_name.map(str::trim).filter(|s| !s.is_empty()) {
            map.insert("type".to_string(), Value::String(ev.to_string()));
        }
    }

    let ev_type = map
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    if matches!(
        ev_type.as_str(),
        "response.created" | "response.in_progress"
    ) {
        if let Some(id) = val
            .pointer("/response/id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            *current_response_id = Some(id.to_string());
        }
    } else if ev_type == "response.output_item.done" {
        if let Some(item) = val.get("item") {
            turn_output_items.push(item.clone());
        }
    } else if matches!(ev_type.as_str(), "response.completed" | "response.done") {
        if let Some(id) = val
            .pointer("/response/id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            *current_response_id = Some(id.to_string());
            *completed_id = Some(id.to_string());
        }
        // 中转未单独发 `response.output_item.done` 时，从 `response.completed.response.output` 兜底收集助手历史。
        if turn_output_items.is_empty() {
            if let Some(arr) = val.pointer("/response/output").and_then(Value::as_array) {
                turn_output_items.extend(arr.iter().cloned());
            }
        }
    }

    let is_terminal = matches!(
        ev_type.as_str(),
        "response.completed"
            | "response.done"
            | "response.incomplete"
            | "response.failed"
            | "response.cancelled"
    );

    let out_text = serde_json::to_string(&val).unwrap_or_else(|_| trimmed.to_string());
    if socket.send(Message::Text(out_text.into())).await.is_err() {
        return ForwardResult::Disconnected;
    }
    if ev_type == "error" {
        // 用户要求上游断流不能让会话持续执行中：保留错误原文（含 429/Retry-After）后关闭连接，
        // 即使原生客户端不识别该 error 帧，也会收到断链；失败输出不能进入 held_turns。
        // 流式与 Buffered SSE 共用此分支，不能只把 error 当成终态后继续等待下一轮请求。
        close_failed_stream(socket).await;
        return ForwardResult::Disconnected;
    }
    if is_terminal {
        ForwardResult::Terminal
    } else {
        ForwardResult::Continue
    }
}

async fn close_failed_stream(socket: &mut WebSocket) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: 1011,
            reason: "upstream response stream failed".into(),
        })))
        .await;
}

fn parse_interrupt_request_id(txt: &str) -> Option<Option<String>> {
    let val = serde_json::from_str::<Value>(txt).ok()?;
    if val.get("type").and_then(Value::as_str) == Some("response.interrupt") {
        let id = val
            .get("response_id")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string());
        Some(id)
    } else {
        None
    }
}

async fn send_interrupt_outcome(
    socket: &mut WebSocket,
    response_id: &str,
) -> Result<(), axum::Error> {
    socket
        .send(Message::Text(
            json!({
                "type": "response.interrupt.accepted",
                "response_id": response_id
            })
            .to_string()
            .into(),
        ))
        .await?;
    socket
        .send(Message::Text(
            json!({
                "type": "response.incomplete",
                "response": {
                    "id": response_id,
                    "object": "response",
                    "created_at": unix_now_seconds(),
                    "status": "incomplete",
                    "incomplete_details": {"reason": "interrupted"},
                    "output": []
                }
            })
            .to_string()
            .into(),
        ))
        .await
}

fn unix_now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn push_held_turn(held_turns: &mut VecDeque<HeldTurn>, turn: HeldTurn) {
    while held_turns.len() >= SOCKET_KEEP {
        held_turns.pop_front();
    }
    held_turns.push_back(turn);
}

fn normalize_input_items(input: Option<&Value>) -> Vec<Value> {
    match input {
        Some(Value::Array(items)) => items.clone(),
        Some(item @ Value::Object(_)) => vec![item.clone()],
        Some(Value::String(text)) => vec![json!({
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": text}]
        })],
        _ => Vec::new(),
    }
}

async fn send_ws_error(
    socket: &mut WebSocket,
    status: u16,
    code: &str,
    message: &str,
    param: Option<&str>,
) -> Result<(), axum::Error> {
    let mut err_obj = json!({
        "type": "invalid_request_error",
        "code": code,
        "message": message
    });
    if let Some(p) = param {
        err_obj["param"] = json!(p);
    }
    let frame = json!({
        "type": "error",
        "status": status,
        "error": err_obj
    });
    socket.send(Message::Text(frame.to_string().into())).await
}

fn build_ws_error_from_http(status: u16, headers: &[(String, String)], body: &[u8]) -> Value {
    let mut frame = if let Ok(val) = serde_json::from_slice::<Value>(body) {
        if let Some(err) = val.get("error") {
            json!({
                "type": "error",
                "status": status,
                "error": err
            })
        } else {
            json!({
                "type": "error",
                "status": status,
                "error": {
                    "type": "upstream_error",
                    "message": String::from_utf8_lossy(body).trim()
                }
            })
        }
    } else {
        json!({
            "type": "error",
            "status": status,
            "error": {
                "type": "upstream_error",
                "message": String::from_utf8_lossy(body).trim()
            }
        })
    };

    let mut hdr_map = Map::new();
    for (k, v) in headers {
        hdr_map.insert(k.clone(), Value::String(v.clone()));
    }
    if !hdr_map.is_empty() {
        if let Some(obj) = frame.as_object_mut() {
            obj.insert("headers".to_string(), Value::Object(hdr_map));
        }
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::upstream_ws::UpstreamWsConfig;
    use crate::settings::{BackendSettings, RelayProfile, SettingsStore};
    use axum::Router;
    use axum::extract::ws::WebSocketUpgrade;
    use axum::routing::get;
    use futures_util::SinkExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::Message as ClientWsMessage;

    async fn read_ws_turn_frames(
        ws_stream: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Vec<Value> {
        let mut frames = Vec::new();
        while let Some(Ok(msg)) = ws_stream.next().await {
            let ClientWsMessage::Text(txt) = msg else {
                continue;
            };
            let val: Value = serde_json::from_str(&txt).unwrap();
            let ev_type = val
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            frames.push(val);
            if matches!(
                ev_type.as_str(),
                "response.completed" | "response.failed" | "response.incomplete" | "error"
            ) {
                break;
            }
        }
        frames
    }

    #[tokio::test]
    async fn downstream_ws_handles_local_compaction_and_wait_for_user_without_502() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = upstream_listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            let header_end = loop {
                let n = stream.read(&mut tmp).await.unwrap();
                if n == 0 {
                    break buf.len();
                }
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&buf[..header_end]);
            let content_len = head
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            while buf.len().saturating_sub(header_end) < content_len {
                let n = stream.read(&mut tmp).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
            }
            let resp_body = serde_json::to_vec(&json!({
                "id": "resp_ws_cmp_1",
                "object": "response",
                "status": "completed",
                "model": "gpt-5.6",
                "output": [{
                    "id": "msg_ws_cmp_1",
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "<summary>WS 压缩摘要成功</summary>"}]
                }]
            }))
            .unwrap();
            let reply = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                resp_body.len()
            );
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.write_all(&resp_body).await;
            let _ = stream.shutdown().await;
        });

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::new(dir.path().join("settings.json"));
        let settings = BackendSettings {
            relay_profiles_enabled: true,
            layered_compaction_enabled: true,
            active_relay_id: "r1".to_string(),
            relay_profiles: vec![RelayProfile {
                id: "r1".to_string(),
                name: "Test".to_string(),
                base_url: format!("http://127.0.0.1:{}/v1", upstream_addr.port()),
                api_key: "sk-test".to_string(),
                enabled: true,
                ..RelayProfile::default()
            }],
            ..BackendSettings::default()
        };
        store.save(&settings).unwrap();

        let gateway = Gateway::with_config(store, UpstreamWsConfig::default(), false);
        let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_addr = ws_listener.local_addr().unwrap();
        let app = Router::new().route(
            "/v1/responses",
            get({
                let gateway = Arc::clone(&gateway);
                move |ws: WebSocketUpgrade| {
                    let gateway = Arc::clone(&gateway);
                    async move {
                        ws.on_upgrade(move |socket| {
                            handle_downstream_websocket(
                                socket,
                                gateway,
                                "/v1/responses".to_string(),
                                HeaderMap::new(),
                                None,
                            )
                        })
                    }
                }
            }),
        );
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(ws_listener, app).await;
        });

        let (mut client, _) =
            connect_async(format!("ws://127.0.0.1:{}/v1/responses", ws_addr.port()))
                .await
                .unwrap();

        // 1) 下游 WS 触发本地压缩，应按 SSE 逐帧返回 completed 且不报 502。
        client
            .send(ClientWsMessage::Text(
                json!({
                    "type": "response.create",
                    "model": "gpt-5.6",
                    "input": [
                        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "旧任务"}]},
                        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "旧回复"}]},
                        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": format!("{}. Summarize.", crate::layered_compaction::COMPACTION_PROMPT_PREFIX)}]}
                    ]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let cmp_frames = read_ws_turn_frames(&mut client).await;
        assert!(cmp_frames.iter().all(|f| f["type"] != "error"));
        let cmp_terminal = cmp_frames.last().unwrap();
        assert_eq!(cmp_terminal["type"], "response.completed");
        let cmp_resp_id = cmp_terminal["response"]["id"].as_str().unwrap().to_string();
        assert!(!cmp_resp_id.is_empty());

        // 2) 使用上一轮压缩响应的 id 作为 previous_response_id，验证 held_turns 已更新。
        client
            .send(ClientWsMessage::Text(
                json!({
                    "type": "response.create",
                    "model": "gpt-5.6",
                    "previous_response_id": cmp_resp_id,
                    "generate": false,
                    "input": []
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let warmup_frames = read_ws_turn_frames(&mut client).await;
        assert!(warmup_frames.iter().all(|f| f["type"] != "error"));
        assert_eq!(warmup_frames.last().unwrap()["type"], "response.completed");

        // 3) 下游 WS 触发 Claude wait-for-user，应返回空 completed 而非 502。
        client
            .send(ClientWsMessage::Text(
                json!({
                    "type": "response.create",
                    "model": "claude-sonnet-4-6",
                    "input": [
                        {"type": "compaction", "encrypted_content": "elves-compaction-v2:交接摘要"}
                    ]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let wait_frames = read_ws_turn_frames(&mut client).await;
        assert!(wait_frames.iter().all(|f| f["type"] != "error"));
        let wait_terminal = wait_frames.last().unwrap();
        assert_eq!(wait_terminal["type"], "response.completed");
        assert_eq!(wait_terminal["response"]["id"], "resp_elves_wait_user");
        assert_eq!(wait_terminal["response"]["output"], json!([]));

        let _ = client.close(None).await;
        server_task.abort();
    }

    #[tokio::test]
    async fn forward_buffered_sse_to_ws_streams_frames_and_updates_held_turns() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = oneshot::channel::<(bool, Vec<String>)>();
        let tx_slot = Arc::new(std::sync::Mutex::new(Some(tx)));

        let app = Router::new().route(
            "/buffered-sse",
            get({
                let tx_slot = Arc::clone(&tx_slot);
                move |ws: WebSocketUpgrade| {
                    let tx_slot = Arc::clone(&tx_slot);
                    async move {
                        ws.on_upgrade(move |mut socket| async move {
                            let mut held_turns = VecDeque::new();
                            let sse_body = crate::layered_compaction::local_compaction_wait_for_user_sse(
                                &json!({"model": "claude-sonnet-4-6"}),
                            );
                            let disconnected = forward_buffered_sse_to_ws(
                                &mut socket,
                                sse_body.as_bytes(),
                                vec![json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello"}]})],
                                &mut held_turns,
                            )
                            .await;
                            let ids = held_turns.into_iter().map(|t| t.id).collect();
                            if let Some(sender) = tx_slot.lock().unwrap().take() {
                                let _ = sender.send((disconnected, ids));
                            }
                        })
                    }
                }
            }),
        );
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let (mut client, _) = connect_async(format!("ws://127.0.0.1:{}/buffered-sse", addr.port()))
            .await
            .unwrap();
        let frames = read_ws_turn_frames(&mut client).await;
        assert!(frames.iter().all(|f| f["type"] != "error"));
        assert_eq!(frames.last().unwrap()["type"], "response.completed");
        assert_eq!(
            frames.last().unwrap()["response"]["id"],
            "resp_elves_wait_user"
        );

        let (disconnected, held_ids) = rx.await.unwrap();
        assert!(!disconnected);
        assert_eq!(held_ids, vec!["resp_elves_wait_user".to_string()]);

        let _ = client.close(None).await;
        server_task.abort();
    }

    #[tokio::test]
    async fn downstream_ws_handles_single_object_compaction_trigger_input() {
        let single_trigger = json!({"type": "compaction_trigger"});
        assert_eq!(
            normalize_input_items(Some(&single_trigger)),
            vec![single_trigger.clone()]
        );

        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let (req_tx, req_rx) = oneshot::channel::<(String, Value)>();
        tokio::spawn(async move {
            let (mut stream, _) = upstream_listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            let header_end = loop {
                let n = stream.read(&mut tmp).await.unwrap();
                if n == 0 {
                    break buf.len();
                }
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&buf[..header_end]);
            let request_path = head
                .lines()
                .next()
                .unwrap_or_default()
                .split_whitespace()
                .nth(1)
                .unwrap_or_default()
                .to_string();
            let content_len = head
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            while buf.len().saturating_sub(header_end) < content_len {
                let n = stream.read(&mut tmp).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
            }
            let body_slice = &buf[header_end..buf.len().min(header_end + content_len)];
            let captured_body = serde_json::from_slice::<Value>(body_slice).unwrap_or(Value::Null);
            let _ = req_tx.send((request_path, captured_body));

            let resp_body = serde_json::to_vec(&json!({
                "id": "msg_ws_single_obj_1",
                "type": "message",
                "role": "assistant",
                "model": "claude-sonnet-4-6",
                "stop_reason": "end_turn",
                "content": [{
                    "type": "text",
                    "text": "<summary>单对象触发摘要</summary>"
                }],
                "usage": {"input_tokens": 60, "output_tokens": 15}
            }))
            .unwrap();
            let reply = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                resp_body.len()
            );
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.write_all(&resp_body).await;
            let _ = stream.shutdown().await;
        });

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::new(dir.path().join("settings.json"));
        let settings = BackendSettings {
            relay_profiles_enabled: true,
            layered_compaction_enabled: false,
            active_relay_id: "r1".to_string(),
            relay_profiles: vec![RelayProfile {
                id: "r1".to_string(),
                name: "Test".to_string(),
                base_url: format!("http://127.0.0.1:{}/v1", upstream_addr.port()),
                api_key: "sk-test".to_string(),
                enabled: true,
                ..RelayProfile::default()
            }],
            ..BackendSettings::default()
        };
        store.save(&settings).unwrap();

        let gateway = Gateway::with_config(store, UpstreamWsConfig::default(), false);
        let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_addr = ws_listener.local_addr().unwrap();
        let app = Router::new().route(
            "/v1/responses",
            get({
                let gateway = Arc::clone(&gateway);
                move |ws: WebSocketUpgrade| {
                    let gateway = Arc::clone(&gateway);
                    async move {
                        ws.on_upgrade(move |socket| {
                            handle_downstream_websocket(
                                socket,
                                gateway,
                                "/v1/responses".to_string(),
                                HeaderMap::new(),
                                None,
                            )
                        })
                    }
                }
            }),
        );
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(ws_listener, app).await;
        });

        let (mut client, _) =
            connect_async(format!("ws://127.0.0.1:{}/v1/responses", ws_addr.port()))
                .await
                .unwrap();

        // 先通过 generate:false 登记上一轮上下文，再以单对象 input 发送 compaction_trigger。
        client
            .send(ClientWsMessage::Text(
                json!({
                    "type": "response.create",
                    "model": "claude-sonnet-4-6",
                    "generate": false,
                    "input": [
                        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "历史需求"}]},
                        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "历史答复"}]}
                    ]
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let warmup_frames = read_ws_turn_frames(&mut client).await;
        let warmup_id = warmup_frames.last().unwrap()["response"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        client
            .send(ClientWsMessage::Text(
                json!({
                    "type": "response.create",
                    "model": "claude-sonnet-4-6",
                    "previous_response_id": warmup_id,
                    "input": single_trigger
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let cmp_frames = read_ws_turn_frames(&mut client).await;
        assert!(cmp_frames.iter().all(|f| f["type"] != "error"));
        let terminal = cmp_frames.last().unwrap();
        assert_eq!(terminal["type"], "response.completed");
        assert_eq!(terminal["response"]["output"][0]["type"], "compaction");
        assert!(
            terminal["response"]["output"][0]["encrypted_content"]
                .as_str()
                .unwrap()
                .contains("单对象触发摘要")
        );

        let (upstream_path, upstream_body) = req_rx.await.unwrap();
        assert_eq!(upstream_path, "/v1/messages");
        let body_text = upstream_body.to_string();
        assert!(body_text.contains("历史需求"));
        assert!(!body_text.contains("compaction_trigger"));

        let _ = client.close(None).await;
        server_task.abort();
    }
}
