//! Magpie 风格双向解耦 WebSocket 集成测试：
//! 1. 下游 `GET /v1/responses`（WebSocket）：`generate:false` 本地预热、2 轮 `previous_response_id` 上下文补全（含跨协议翻译到 Chat）、
//!    缺失 ID 返回 `previous_response_not_found`、`response.interrupt` 实时中断；
//! 2. 上游 `UpstreamWsPool`：流式 Responses 自动走上游 WS 建链并在第 2 轮自动复用连接走增量 `ws_delta`、
//!    中转忽略 `previous_response_id` 首字节前自愈整包重发并标记 `no_delta`、握手 404 静默回退 HTTP 并冷却 `shun`、
//!    1009 报文过大首字节前静默回退 HTTP 并记录阈值 `too_big`。

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{CloseFrame, Message as AxumWsMsg, WebSocket, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::routing::{MethodRouter, get, post};
use common::{
    detected_endpoint, local_test_client, responses_assistant_msg, responses_user_msg,
    single_relay_settings, spawn_mock_upstream, spawn_test_gateway, sse_stream_response,
};
use elves_core::gateway::upstream_ws::UpstreamWsPool;
use elves_core::protocol_server::LocalProxyRuntime;
use elves_core::settings::RelayProtocol;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify};
use tokio_tungstenite::tungstenite::Message as ClientWsMsg;

type WsClient =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_responses_ws(proxy_base: &str) -> WsClient {
    let ws_url = format!("{}/v1/responses", proxy_base.replace("http://", "ws://"));
    tokio_tungstenite::connect_async(&ws_url).await.unwrap().0
}

async fn send_ws_json(ws: &mut WsClient, payload: Value) {
    ws.send(ClientWsMsg::Text(payload.to_string().into()))
        .await
        .unwrap();
}

async fn recv_ws_json(ws: &mut WsClient) -> Value {
    serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap()
}

async fn drain_ws_until_completed(ws: &mut WsClient) -> Vec<Value> {
    let mut events = Vec::new();
    while let Some(Ok(ClientWsMsg::Text(txt))) = ws.next().await {
        let ev: Value = serde_json::from_str(&txt).unwrap();
        let is_done = ev["type"] == "response.completed";
        events.push(ev);
        if is_done {
            break;
        }
    }
    events
}

async fn send_chat_sse_text_and_done(
    tx: &tokio::sync::mpsc::Sender<Result<String, std::convert::Infallible>>,
    id: &str,
    model: &str,
    content: &str,
) {
    let _ = tx
        .send(Ok(format!(
            "data: {{\"id\":\"{id}\",\"model\":\"{model}\",\"choices\":[{{\"index\":0,\"delta\":{{\"role\":\"assistant\",\"content\":\"{content}\"}},\"finish_reason\":null}}]}}\n\n"
        )))
        .await;
    let _ = tx
        .send(Ok(format!(
            "data: {{\"id\":\"{id}\",\"model\":\"{model}\",\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\n"
        )))
        .await;
    let _ = tx.send(Ok("data: [DONE]\n\n".to_string())).await;
}

async fn wait_for_pooled_ws_count(
    pool: &UpstreamWsPool,
    expected: usize,
    timeout: Duration,
    context: &str,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if pool.pooled_count() == expected {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{context}: 等待上游 WS 连接池数量达到 {expected} 超时（{timeout:?}），当前为 {}",
            pool.pooled_count()
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn post_responses_stream(
    client: &reqwest::Client,
    proxy_base: &str,
    session_header: Option<(&str, &str)>,
    body: Value,
) -> String {
    let mut req = client.post(format!("{proxy_base}/v1/responses"));
    if let Some((name, val)) = session_header {
        req = req.header(name, val);
    }
    let resp = req.json(&body).send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    resp.text().await.unwrap()
}

#[derive(Clone)]
struct MockResponsesWsConfig {
    id_prefix: &'static str,
    reply_prefix: &'static str,
    rich_output_item: bool,
    ws_connections: Arc<AtomicUsize>,
    received_frames: Arc<Mutex<Vec<Value>>>,
    ignore_delta_mode: Arc<Mutex<bool>>,
    skip_created_mode: Arc<Mutex<bool>>,
    conn_limit_mode: Arc<Mutex<bool>>,
}

impl MockResponsesWsConfig {
    fn new(id_prefix: &'static str, reply_prefix: &'static str, rich_output_item: bool) -> Self {
        Self {
            id_prefix,
            reply_prefix,
            rich_output_item,
            ws_connections: Arc::new(AtomicUsize::new(0)),
            received_frames: Arc::new(Mutex::new(Vec::new())),
            ignore_delta_mode: Arc::new(Mutex::new(false)),
            skip_created_mode: Arc::new(Mutex::new(false)),
            conn_limit_mode: Arc::new(Mutex::new(false)),
        }
    }
}

fn mock_responses_ws_route(cfg: MockResponsesWsConfig) -> MethodRouter {
    get(move |ws: WebSocketUpgrade| {
        let cfg = cfg.clone();
        async move { ws.on_upgrade(move |socket| handle_mock_responses_ws_socket(socket, cfg)) }
    })
}

async fn send_axum_ws_json(socket: &mut WebSocket, payload: Value) {
    let _ = socket
        .send(AxumWsMsg::Text(payload.to_string().into()))
        .await;
}

async fn handle_mock_responses_ws_socket(mut socket: WebSocket, cfg: MockResponsesWsConfig) {
    let conn_num = cfg.ws_connections.fetch_add(1, Ordering::SeqCst) + 1;
    let mut turn_num = 0usize;
    while let Some(Ok(msg)) = socket.recv().await {
        let txt = match msg {
            AxumWsMsg::Text(t) => t,
            AxumWsMsg::Ping(_) | AxumWsMsg::Pong(_) => continue,
            AxumWsMsg::Close(_) => break,
            _ => continue,
        };
        turn_num += 1;
        let frame: Value = serde_json::from_str(&txt).unwrap();
        cfg.received_frames.lock().await.push(frame.clone());

        if *cfg.conn_limit_mode.lock().await {
            send_axum_ws_json(
                &mut socket,
                json!({
                    "type": "error",
                    "status": 429,
                    "error": {
                        "code": "websocket_connection_limit_reached",
                        "message": "limit reached"
                    }
                }),
            )
            .await;
            break;
        }

        let resp_id = format!("{}{conn_num}_t{turn_num}", cfg.id_prefix);
        let prev = frame.get("previous_response_id").and_then(Value::as_str);
        let should_drop_prev = *cfg.ignore_delta_mode.lock().await;
        let skip_created = *cfg.skip_created_mode.lock().await;

        if !skip_created {
            let mut created_resp = json!({
                "id": resp_id,
                "object": "response",
                "status": "in_progress",
                "model": frame["model"],
                "output": []
            });
            if let Some(p) = prev {
                if !should_drop_prev {
                    created_resp["previous_response_id"] = json!(p);
                }
            }
            send_axum_ws_json(
                &mut socket,
                json!({"type": "response.created", "response": created_resp}),
            )
            .await;
        }

        let reply_text = format!("{}-{conn_num}-{turn_num}", cfg.reply_prefix);
        let item = if cfg.rich_output_item {
            // 上游输出带 id / status / annotations / logprobs / null / [] 等易变字段
            json!({
                "id": format!("msg_{conn_num}_{turn_num}"),
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "phase": null,
                "content": [{
                    "type": "output_text",
                    "text": reply_text,
                    "annotations": [{"type": "url_citation", "url": "https://example.com"}],
                    "logprobs": []
                }]
            })
        } else {
            json!({
                "id": format!("msg_{conn_num}_{turn_num}"),
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [{"type": "output_text", "text": reply_text, "annotations": []}]
            })
        };
        send_axum_ws_json(
            &mut socket,
            json!({"type": "response.output_text.delta", "delta": reply_text}),
        )
        .await;
        send_axum_ws_json(
            &mut socket,
            json!({"type": "response.output_item.done", "output_index": 0, "item": item}),
        )
        .await;
        send_axum_ws_json(
            &mut socket,
            json!({
                "type": "response.completed",
                "response": {
                    "id": resp_id,
                    "object": "response",
                    "status": "completed",
                    "model": frame["model"],
                    "output": [item]
                }
            }),
        )
        .await;
    }
}

async fn spawn_failing_ws_gateway(
    terminal_error: Option<Value>,
) -> (
    tempfile::TempDir,
    String,
    LocalProxyRuntime,
    tokio::task::JoinHandle<()>,
    Arc<AtomicUsize>,
) {
    let requests = Arc::new(AtomicUsize::new(0));
    let upstream_requests = Arc::clone(&requests);
    let router = Router::new().route(
        "/v1/responses",
        get(move |upgrade: WebSocketUpgrade| {
            let terminal_error = terminal_error.clone();
            let requests = Arc::clone(&upstream_requests);
            async move {
                upgrade.on_upgrade(move |mut socket| async move {
                    if !matches!(socket.recv().await, Some(Ok(AxumWsMsg::Text(_)))) {
                        return;
                    }
                    requests.fetch_add(1, Ordering::SeqCst);
                    socket
                        .send(AxumWsMsg::Text(
                            json!({
                                "type": "response.created",
                                "response": {
                                    "id": "resp_interrupted",
                                    "object": "response",
                                    "created_at": 1,
                                    "status": "in_progress",
                                    "model": "gpt-5.4",
                                    "output": []
                                }
                            })
                            .to_string()
                            .into(),
                        ))
                        .await
                        .unwrap();
                    if let Some(error) = terminal_error {
                        socket
                            .send(AxumWsMsg::Text(error.to_string().into()))
                            .await
                            .unwrap();
                    }
                    // 已发出 response.created 后直接断开，覆盖不能在首字节前自动重试的路径。
                })
            }
        }),
    );
    let (origin, upstream) = spawn_mock_upstream(router).await;
    let base_url = format!("{origin}/v1");
    let settings = single_relay_settings(
        "broken-ws",
        "断流测试",
        &base_url,
        "test-only",
        vec![detected_endpoint(RelayProtocol::Responses, &base_url, None)],
    );
    let (directory, base, _, runtime) = spawn_test_gateway(settings).await;
    (directory, base, runtime, upstream, requests)
}

#[tokio::test]
async fn downstream_ws_reports_stream_errors_and_closes_failed_connections() {
    let rate_limit = json!({
        "type": "error",
        "status": 429,
        "error": {"type": "rate_limit_error", "code": "rate_limit_exceeded", "message": "try later"},
        "headers": {"retry-after": "17"}
    });
    for terminal_error in [
        None,
        Some(json!({
            "type": "error",
            "error": {"type": "server_error", "code": "upstream_stream_error", "message": "reset"}
        })),
        Some(rate_limit),
    ] {
        let (_directory, base, runtime, upstream, requests) =
            spawn_failing_ws_gateway(terminal_error.clone()).await;
        let mut client = connect_responses_ws(&base).await;
        send_ws_json(
            &mut client,
            json!({"type":"response.create", "model":"gpt-5.4", "input":"ping"}),
        )
        .await;
        // 不能像普通收帧辅助函数那样遇到 error 就退出，必须确认连接真正结束。
        let (errors, completed, close_code) = tokio::time::timeout(Duration::from_secs(5), async {
            let mut errors = Vec::new();
            let mut completed = false;
            let mut close_code = None;
            while let Some(frame) = client.next().await {
                match frame.unwrap() {
                    ClientWsMsg::Text(text) => {
                        let event: Value = serde_json::from_str(&text).unwrap();
                        completed |= event["type"] == "response.completed";
                        if event["type"] == "error" {
                            errors.push(event);
                        }
                    }
                    ClientWsMsg::Close(frame) => {
                        close_code = frame.map(|frame| u16::from(frame.code));
                        break;
                    }
                    _ => {}
                }
            }
            (errors, completed, close_code)
        })
        .await
        .expect("断流错误后下游仍在等待，未关闭 WebSocket");
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        assert!(!completed, "失败响应不能伪装完成或缓存半截输出");
        assert_eq!(close_code, Some(1011));
        assert_eq!(errors.len(), 1);
        if let Some(original) = terminal_error {
            assert_eq!(errors[0], original, "保留上游错误及 429/Retry-After");
        } else {
            assert_eq!(errors[0]["status"], 502);
            assert_eq!(errors[0]["error"]["code"], "upstream_stream_error");
        }
        let _ = client.close(None).await;
        runtime.shutdown().await;
        upstream.abort();
    }
}

#[tokio::test]
#[ignore = "设置 ELVES_TEST_CODEX_CLI 为待验证的原生 CLI 路径后显式运行"]
async fn native_codex_exits_after_proxy_websocket_stream_failure() {
    use tokio::io::AsyncReadExt;

    let cli = std::env::var_os("ELVES_TEST_CODEX_CLI").expect("缺少 ELVES_TEST_CODEX_CLI");
    let (directory, base, runtime, upstream, requests) = spawn_failing_ws_gateway(None).await;
    let cli_home = directory.path().join("codex-home");
    std::fs::create_dir(&cli_home).unwrap();
    let provider = format!(
        r#"model_providers.ws_fixture={{name="WS fixture",base_url="{base}/v1",wire_api="responses",supports_websockets=true,requires_openai_auth=false,stream_max_retries=0,request_max_retries=0,stream_idle_timeout_ms=60000}}"#
    );
    // 只用独立 Home 和本机假上游；不读取用户凭据、配置、项目 Hooks/MCP，也不执行模型工具。
    let mut command = elves_core::process::hidden_tokio_command(cli);
    command
        .current_dir(directory.path())
        .env("CODEX_HOME", &cli_home)
        .args([
            "exec",
            "--ephemeral",
            "--ignore-user-config",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--json",
            "-m",
            "gpt-5.4",
            "-c",
            r#"model_provider="ws_fixture""#,
            "-c",
            &provider,
            "ping",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    // 原生流超时为 60 秒，20 秒内必须因实际错误退出，不能靠缩短超时掩盖等待。
    let mut child = command.spawn().expect("原生 Codex 启动失败");
    let mut stdout_pipe = child.stdout.take().unwrap();
    let mut stderr_pipe = child.stderr.take().unwrap();
    let mut stdout_bytes = Vec::new();
    let mut stderr_bytes = Vec::new();
    let execution = tokio::time::timeout(Duration::from_secs(20), async {
        let (status, _, _) = tokio::try_join!(
            child.wait(),
            stdout_pipe.read_to_end(&mut stdout_bytes),
            stderr_pipe.read_to_end(&mut stderr_bytes),
        )?;
        Ok::<_, std::io::Error>(status)
    })
    .await;
    if execution.is_err() {
        // 超时也等待本测试拥有的进程退出，避免 Windows 上工作目录占用导致临时 Home 无法清理。
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    let status = execution
        .unwrap_or_else(|_| panic!("原生 Codex 收到代理断流后仍在等待\n{stdout}\n{stderr}"))
        .expect("读取原生 Codex 结果失败");
    assert!(requests.load(Ordering::SeqCst) > 0, "{stdout}\n{stderr}");
    assert!(!status.success(), "{stdout}\n{stderr}");
    assert!(
        stdout.contains("\"type\":\"turn.failed\""),
        "{stdout}\n{stderr}"
    );
    // CLI 会把 error.code 转成面向用户的 HTTP 状态与原因，验证实际保留的诊断而非内部 JSON 字段。
    assert!(
        stdout.contains("502 Bad Gateway") && stdout.contains("upstream websocket read error"),
        "{stdout}\n{stderr}"
    );
    runtime.shutdown().await;
    upstream.abort();
}

#[tokio::test]
async fn downstream_ws_handles_warmup_delta_completion_missing_id_and_interrupt_across_chat_upstream()
 {
    let seen_chat_requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen_clone = seen_chat_requests.clone();

    let router = Router::new().route(
        "/v1/chat/completions",
        post(move |axum::Json(body): axum::Json<Value>| {
            let seen_clone = seen_clone.clone();
            async move {
                seen_clone.lock().await.push(body.clone());
                let body_str = body.to_string();
                let is_slow =
                    body_str.contains("trigger-slow-turn") && !body_str.contains("after-interrupt");
                let (tx, rx) = tokio::sync::mpsc::channel(8);
                tokio::spawn(async move {
                    if is_slow {
                        let _ = tx.send(Ok(
                            "data: {\"id\":\"chat_slow\",\"model\":\"slow-model\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"part1\"},\"finish_reason\":null}]}\n\n".to_string(),
                        )).await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        let _ = tx.send(Ok("data: [DONE]\n\n".to_string())).await;
                    } else {
                        send_chat_sse_text_and_done(&tx, "chat_1", "chat-only", "hello-back").await;
                    }
                });
                sse_stream_response(rx)
            }
        }),
    );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let base_url = format!("{origin}/v1");
    let settings = single_relay_settings(
        "chat-only",
        "仅 Chat 渠道",
        &base_url,
        "sk-chat",
        vec![detected_endpoint(
            RelayProtocol::ChatCompletions,
            &base_url,
            Some(5),
        )],
    );

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let mut ws = connect_responses_ws(&proxy_base).await;

    // 1) `generate: false` 本地预热，不应触达上游，且 `response.created` 为 `in_progress` 并带 `created_at`。
    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-only",
            "generate": false,
            "input": []
        }),
    )
    .await;
    let f1 = recv_ws_json(&mut ws).await;
    let f2 = recv_ws_json(&mut ws).await;
    assert_eq!(f1["type"], "response.created");
    assert_eq!(f1["response"]["status"], "in_progress");
    assert!(f1["response"]["created_at"].as_i64().unwrap_or_default() > 0);
    assert_eq!(f2["type"], "response.completed");
    assert!(seen_chat_requests.lock().await.is_empty());

    // 空闲态发 `response.interrupt` 应返回 `response.interrupt.failed`（对齐 Magpie）。
    send_ws_json(&mut ws, json!({"type": "response.interrupt"})).await;
    let idle_int = recv_ws_json(&mut ws).await;
    assert_eq!(idle_int["type"], "response.interrupt.failed");

    // 2) 第 1 轮正式对话：经下游 WS -> 统一网关自动翻译为 Chat Completions 上游 -> 转回 Responses WS 帧！
    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-only",
            "generate": true,
            "input": [responses_user_msg("turn-1-question")]
        }),
    )
    .await;
    let turn1_events = drain_ws_until_completed(&mut ws).await;
    let saw_text = turn1_events
        .iter()
        .any(|ev| ev["type"] == "response.output_text.delta" && ev["delta"] == "hello-back");
    let turn1_id = turn1_events.last().unwrap()["response"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(saw_text);
    assert!(!turn1_id.is_empty());

    // 3) 第 2 轮只发 `previous_response_id` + 新增输入：代理自动补齐第 1 轮问答再翻译给 Chat 上游！
    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-only",
            "previous_response_id": turn1_id,
            "input": [responses_user_msg("turn-2-followup")]
        }),
    )
    .await;
    let _ = drain_ws_until_completed(&mut ws).await;

    let captured = seen_chat_requests.lock().await;
    assert_eq!(captured.len(), 2);
    // 确认 `generate` 字段已在下游 WS 解包时剥离，未透传到上游。
    assert!(captured[0].get("generate").is_none());
    let turn2_msgs = captured[1]["messages"].as_array().unwrap();
    // 应包含：Turn1 user -> Turn1 assistant ("hello-back") -> Turn2 user ("turn-2-followup")
    assert_eq!(turn2_msgs.len(), 3);
    assert_eq!(turn2_msgs[0]["content"], "turn-1-question");
    assert_eq!(turn2_msgs[1]["content"], "hello-back");
    assert_eq!(turn2_msgs[2]["content"], "turn-2-followup");
    drop(captured);

    // 4) 引用不存在的 `previous_response_id` -> 返回标准 `previous_response_not_found`。
    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-only",
            "previous_response_id": "resp_missing_999",
            "input": []
        }),
    )
    .await;
    let err_frame = recv_ws_json(&mut ws).await;
    assert_eq!(err_frame["type"], "error");
    assert_eq!(err_frame["error"]["code"], "previous_response_not_found");

    // 5) 慢流中途发送 `response.interrupt` -> 立即中止并返回 accepted + incomplete（含空 output），且支持后续凭该 ID 续传！
    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-only",
            "input": [responses_user_msg("trigger-slow-turn")]
        }),
    )
    .await;
    // 等待首块正文到达后再发中断
    let mut slow_id = String::new();
    while let Some(Ok(ClientWsMsg::Text(txt))) = ws.next().await {
        let ev: Value = serde_json::from_str(&txt).unwrap();
        if ev["type"] == "response.created" {
            slow_id = ev["response"]["id"]
                .as_str()
                .unwrap_or_default()
                .to_string();
        }
        if ev["type"] == "response.output_text.delta" {
            break;
        }
    }
    assert!(!slow_id.is_empty());
    send_ws_json(
        &mut ws,
        json!({"type": "response.interrupt", "response_id": slow_id}),
    )
    .await;
    let mut got_accepted = false;
    let mut got_incomplete = false;
    while let Some(Ok(ClientWsMsg::Text(txt))) =
        tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
    {
        let ev: Value = serde_json::from_str(&txt).unwrap();
        if ev["type"] == "response.interrupt.accepted" {
            assert_eq!(ev["response_id"], slow_id);
            got_accepted = true;
        }
        if ev["type"] == "response.incomplete" {
            assert_eq!(ev["response"]["id"], slow_id);
            assert_eq!(ev["response"]["output"], json!([]));
            got_incomplete = true;
            break;
        }
    }
    assert!(got_accepted && got_incomplete);

    // 6) 中断后使用被中断轮的 `response_id` 作为 `previous_response_id` 续传，保留原输入上下文！
    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-only",
            "previous_response_id": slow_id,
            "input": [responses_user_msg("after-interrupt")]
        }),
    )
    .await;
    let _ = drain_ws_until_completed(&mut ws).await;

    let captured = seen_chat_requests.lock().await;
    let resumed_body = captured.last().unwrap().to_string();
    assert!(resumed_body.contains("trigger-slow-turn"));
    assert!(resumed_body.contains("after-interrupt"));

    runtime.shutdown().await;
}

#[tokio::test]
async fn upstream_ws_pool_reuses_socket_with_incremental_delta_and_recovers_when_relay_ignores_delta()
 {
    let ws_cfg = MockResponsesWsConfig::new("resp_c", "reply", false);
    let router = Router::new().route("/v1/responses", mock_responses_ws_route(ws_cfg.clone()));

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = single_relay_settings(
        "ws-up",
        "支持 WS 的上游",
        format!("{origin}/v1"),
        "sk-ws",
        Vec::new(),
    );

    let (_dir, proxy_base, gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();
    let assistant_with_id = |id: &str, text: &str| {
        json!({
            "id": id,
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": text, "annotations": []}]
        })
    };

    // 第 1 轮：HTTP POST /v1/responses (stream:true) -> 自动走上游 WS 建链（conn 1）并入池！
    let t1 = post_responses_stream(
        &client,
        &proxy_base,
        Some(("session-id", "sess-ws-1")),
        json!({
            "model": "gpt-5.4",
            "instructions": "system",
            "input": [responses_user_msg("hello-1")],
            "stream": true
        }),
    )
    .await;
    assert!(t1.contains("reply-1-1"));
    assert_eq!(ws_cfg.ws_connections.load(Ordering::SeqCst), 1);

    // 确定性等待后台 reader 将健康长连接归还到池中，避免硬编码 sleep 在高负载下竞态抖动。
    wait_for_pooled_ws_count(
        gw.upstream_ws_pool(),
        1,
        Duration::from_secs(2),
        "第 1 轮结束后等待上游 WS 归还连接池",
    )
    .await;
    assert_eq!(gw.upstream_ws_pool().pooled_count(), 1);

    // 第 2 轮：相同 session-id 且 input 在第 1 轮 input+output 之后追加 -> 复用同一条 WS（仍为 conn 1）并自动转为增量 `previous_response_id`！
    let t2 = post_responses_stream(
        &client,
        &proxy_base,
        Some(("session-id", "sess-ws-1")),
        json!({
            "model": "gpt-5.4",
            "instructions": "system",
            "input": [
                responses_user_msg("hello-1"),
                assistant_with_id("msg_1_1", "reply-1-1"),
                responses_user_msg("hello-2")
            ],
            "stream": true
        }),
    )
    .await;
    assert!(t2.contains("reply-1-2"));
    // 连接数依然是 1（复用长连接）！
    assert_eq!(ws_cfg.ws_connections.load(Ordering::SeqCst), 1);
    {
        let frames = ws_cfg.received_frames.lock().await;
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1]["previous_response_id"], "resp_c1_t1");
        assert_eq!(frames[1]["input"].as_array().unwrap().len(), 1);
        assert_eq!(frames[1]["input"][0]["content"][0]["text"], "hello-2");
    }

    // 第 3 轮：模拟中转忽略 previous_response_id（不在 response.created 中回显）-> 首字节前丢弃旧连接、标记 no_delta 并自动在新 WS（conn 2）整包重发成功！
    wait_for_pooled_ws_count(
        gw.upstream_ws_pool(),
        1,
        Duration::from_secs(2),
        "第 2 轮结束后等待上游 WS 归还连接池",
    )
    .await;
    *ws_cfg.ignore_delta_mode.lock().await = true;
    let t3 = post_responses_stream(
        &client,
        &proxy_base,
        Some(("session-id", "sess-ws-1")),
        json!({
            "model": "gpt-5.4",
            "instructions": "system",
            "input": [
                responses_user_msg("hello-1"),
                assistant_with_id("msg_1_1", "reply-1-1"),
                responses_user_msg("hello-2"),
                assistant_with_id("msg_1_2", "reply-1-2"),
                responses_user_msg("hello-3")
            ],
            "stream": true
        }),
    )
    .await;
    // 确认下游拿到的来自全新连接 conn 2 的整包重发结果，完全无损！
    assert!(t3.contains("reply-2-1"));
    assert_eq!(ws_cfg.ws_connections.load(Ordering::SeqCst), 2);
    let host_key = origin.trim_start_matches("http://");
    assert!(gw.upstream_ws_pool().is_no_delta(host_key));

    runtime.shutdown().await;
}

#[tokio::test]
async fn upstream_ws_refusal_shuns_host_and_1009_falls_back_to_http_before_first_byte() {
    // 场景 A：上游仅支持 HTTP POST /v1/responses，GET 握手返回 404 -> 首字节前静默回退 HTTP 并标记 shun。
    let ws_get_hits = Arc::new(AtomicUsize::new(0));
    let http_post_hits = Arc::new(AtomicUsize::new(0));
    let wg = ws_get_hits.clone();
    let hp = http_post_hits.clone();

    let http_only_router = Router::new().route(
        "/v1/responses",
        get(move || {
            let wg = wg.clone();
            async move {
                wg.fetch_add(1, Ordering::SeqCst);
                StatusCode::NOT_FOUND
            }
        })
        .post(move || {
            let hp = hp.clone();
            async move {
                hp.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream")],
                    "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_http\",\"status\":\"completed\",\"output\":[]}}\n\n",
                )
            }
        }),
    );

    let (origin_a, _ta) = spawn_mock_upstream(http_only_router).await;
    let settings_a = single_relay_settings(
        "http-only",
        "仅 HTTP 上游",
        format!("{origin_a}/v1"),
        "sk-a",
        Vec::new(),
    );
    let (_dir_a, proxy_a, gw_a, rt_a) = spawn_test_gateway(settings_a).await;
    let client = local_test_client();

    for _ in 0..2 {
        let body = post_responses_stream(
            &client,
            &proxy_a,
            None,
            json!({"model": "gpt-5.4", "input": "hi", "stream": true}),
        )
        .await;
        assert!(body.contains("resp_http"));
    }
    // 第 1 次握手被拒 404 后标记 shun，第 2 次直接跳过 WS 握手走 HTTP！
    assert_eq!(ws_get_hits.load(Ordering::SeqCst), 1);
    assert_eq!(http_post_hits.load(Ordering::SeqCst), 2);
    assert!(
        gw_a.upstream_ws_pool()
            .is_shunned(origin_a.trim_start_matches("http://"))
    );
    rt_a.shutdown().await;

    // 场景 B：上游 WS 收到大报文关闭 1009 -> 首字节前静默回退 HTTP 并记录主机 too_big 阈值。
    let ws_1009_hits = Arc::new(AtomicUsize::new(0));
    let w1009 = ws_1009_hits.clone();
    let too_big_router = Router::new().route(
        "/v1/responses",
        get(move |ws: WebSocketUpgrade| {
            let w1009 = w1009.clone();
            async move {
                ws.on_upgrade(move |mut socket: WebSocket| async move {
                    w1009.fetch_add(1, Ordering::SeqCst);
                    let _ = socket.recv().await;
                    let _ = socket
                        .send(AxumWsMsg::Close(Some(CloseFrame {
                            code: 1009,
                            reason: "message too big".into(),
                        })))
                        .await;
                })
            }
        })
        .post(|| async {
            (
                StatusCode::OK,
                [("content-type", "text/event-stream")],
                "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_http_after_1009\",\"status\":\"completed\",\"output\":[]}}\n\n",
            )
        }),
    );

    let (origin_b, _tb) = spawn_mock_upstream(too_big_router).await;
    let settings_b = single_relay_settings(
        "big-relay",
        "1009 测试",
        format!("{origin_b}/v1"),
        "sk-b",
        Vec::new(),
    );
    let (_dir_b, proxy_b, gw_b, rt_b) = spawn_test_gateway(settings_b).await;
    let big_input = "x".repeat(4096);

    for _ in 0..2 {
        let body = post_responses_stream(
            &client,
            &proxy_b,
            None,
            json!({"model": "gpt-5.4", "input": big_input, "stream": true}),
        )
        .await;
        assert!(body.contains("resp_http_after_1009"));
    }
    // 第一次触发 1009 后已记住阈值（JSON 帧长约 4160 字节），第二次同尺寸报文不再尝试 WS，直接走 HTTP！
    assert_eq!(ws_1009_hits.load(Ordering::SeqCst), 1);
    let host_b = origin_b.trim_start_matches("http://");
    assert!(gw_b.upstream_ws_pool().is_too_big(host_b, 4200));
    assert!(!gw_b.upstream_ws_pool().is_too_big(host_b, 1024));
    rt_b.shutdown().await;
}

#[tokio::test]
async fn upstream_ws_matches_codex_stripped_history_preserves_caller_prev_id_and_catches_skipped_created()
 {
    let ws_cfg = MockResponsesWsConfig::new("resp_s", "ans", true);
    let http_hits = Arc::new(AtomicUsize::new(0));
    let http_c = http_hits.clone();

    let router = Router::new().route(
        "/v1/responses",
        mock_responses_ws_route(ws_cfg.clone()).post(move || {
            let http_c = http_c.clone();
            async move {
                http_c.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream")],
                    "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_http_limit_fb\",\"status\":\"completed\",\"output\":[]}}\n\n",
                )
            }
        }),
    );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = single_relay_settings(
        "ws-edge",
        "WS 边界上游",
        format!("{origin}/v1"),
        "sk-edge",
        Vec::new(),
    );
    let (_dir, proxy_base, gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();
    let session = Some(("session_id", "codex-sess-strip"));

    // 1) Turn 1 建链入池
    let t1 = post_responses_stream(
        &client,
        &proxy_base,
        session,
        json!({
            "model": "gpt-5.4",
            "input": [responses_user_msg("q1")],
            "stream": true
        }),
    )
    .await;
    assert!(t1.contains("ans-1-1"));
    wait_for_pooled_ws_count(
        gw.upstream_ws_pool(),
        1,
        Duration::from_secs(2),
        "Turn 1 结束后等待上游 WS 归还连接池",
    )
    .await;

    // 2) Turn 2 模拟真实 Codex CLI 回传已剥离 id/status/annotations/logprobs/phase 的精简历史项 -> 仍命中 ws_delta！
    let t2 = post_responses_stream(
        &client,
        &proxy_base,
        session,
        json!({
            "model": "gpt-5.4",
            "input": [
                responses_user_msg("q1"),
                responses_assistant_msg("ans-1-1"),
                responses_user_msg("q2")
            ],
            "stream": true
        }),
    )
    .await;
    assert!(t2.contains("ans-1-2"));
    assert_eq!(ws_cfg.ws_connections.load(Ordering::SeqCst), 1);
    {
        let frames = ws_cfg.received_frames.lock().await;
        assert_eq!(frames[1]["previous_response_id"], "resp_s1_t1");
        assert_eq!(frames[1]["input"].as_array().unwrap().len(), 1);
    }

    // 3) Turn 3 中转跳过 `response.created` 直发 `output_text.delta` -> 严格判为 DeltaIgnored，标记 no_delta 并新建 conn 2 整包重发成功！
    wait_for_pooled_ws_count(
        gw.upstream_ws_pool(),
        1,
        Duration::from_secs(2),
        "Turn 2 结束后等待上游 WS 归还连接池",
    )
    .await;
    *ws_cfg.skip_created_mode.lock().await = true;
    let t3 = post_responses_stream(
        &client,
        &proxy_base,
        session,
        json!({
            "model": "gpt-5.4",
            "input": [
                responses_user_msg("q1"),
                responses_assistant_msg("ans-1-1"),
                responses_user_msg("q2"),
                responses_assistant_msg("ans-1-2"),
                responses_user_msg("q3")
            ],
            "stream": true
        }),
    )
    .await;
    assert!(t3.contains("ans-2-1"));
    assert_eq!(ws_cfg.ws_connections.load(Ordering::SeqCst), 2);
    assert!(
        gw.upstream_ws_pool()
            .is_no_delta(origin.trim_start_matches("http://"))
    );

    // 4) 调用方显式携带 `previous_response_id` 时原样透传且绕过连接池！
    *ws_cfg.skip_created_mode.lock().await = false;
    let _ = post_responses_stream(
        &client,
        &proxy_base,
        session,
        json!({
            "model": "gpt-5.4",
            "previous_response_id": "resp_caller_owned_777",
            "input": [responses_user_msg("stateful")],
            "stream": true
        }),
    )
    .await;
    {
        let frames = ws_cfg.received_frames.lock().await;
        assert_eq!(
            frames.last().unwrap()["previous_response_id"],
            "resp_caller_owned_777"
        );
    }

    // 5) 新连接收到 `websocket_connection_limit_reached` -> 无论是否官方域名都静默回退 HTTP POST！
    *ws_cfg.conn_limit_mode.lock().await = true;
    let t5 = post_responses_stream(
        &client,
        &proxy_base,
        None,
        json!({
            "model": "gpt-5.4",
            "input": "limit-check",
            "stream": true
        }),
    )
    .await;
    assert!(t5.contains("resp_http_limit_fb"));
    assert_eq!(http_hits.load(Ordering::SeqCst), 1);

    runtime.shutdown().await;
}

#[tokio::test]
async fn downstream_ws_queues_pipelined_turn_and_closes_1011_on_premature_eof() {
    let first_turn_in_flight = Arc::new(Notify::new());
    let release_first_turn = Arc::new(Notify::new());
    let first_turn_released = Arc::new(AtomicBool::new(false));
    let upstream_turn_order = Arc::new(Mutex::new(Vec::<String>::new()));

    let first_turn_in_flight_cb = first_turn_in_flight.clone();
    let release_first_turn_cb = release_first_turn.clone();
    let first_turn_released_cb = first_turn_released.clone();
    let upstream_turn_order_cb = upstream_turn_order.clone();

    let router = Router::new()
        .route(
            "/v1/chat/completions",
            post(move |axum::Json(body): axum::Json<Value>| {
                let first_turn_in_flight = first_turn_in_flight_cb.clone();
                let release_first_turn = release_first_turn_cb.clone();
                let first_turn_released = first_turn_released_cb.clone();
                let upstream_turn_order = upstream_turn_order_cb.clone();
                async move {
                    let text = body.to_string();
                    let (tx, rx) = tokio::sync::mpsc::channel(8);
                    tokio::spawn(async move {
                        if text.contains("cut-early") {
                            // 发送一条增量后未发 finish_reason / [DONE] 直接断流（模拟上游截断）
                            let _ = tx
                                .send(Ok(
                                    "data: {\"id\":\"chat_cut\",\"model\":\"chat-edge\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"partial\"},\"finish_reason\":null}]}\n\n".to_string(),
                                ))
                                .await;
                            // 故意直接 drop tx 触发截断，且由于 ChatStreamDecoder 只有在流正常 EOF 才刷 Finish，
                            // 这里返回畸形空流由真实 Responses 透传测试更精确，改由下方 Responses 上游验证截断。
                        } else if text.contains("second-turn") {
                            assert!(
                                first_turn_released.load(Ordering::SeqCst),
                                "第 2 轮应在排队等待第 1 轮放行后再发往上游"
                            );
                            upstream_turn_order
                                .lock()
                                .await
                                .push("second-turn".to_string());
                            send_chat_sse_text_and_done(&tx, "chat_q2", "chat-edge", "second-ok")
                                .await;
                        } else {
                            upstream_turn_order
                                .lock()
                                .await
                                .push("first-turn".to_string());
                            let _ = tx
                                .send(Ok(
                                    "data: {\"id\":\"chat_q1\",\"model\":\"chat-edge\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"first-ok\"},\"finish_reason\":null}]}\n\n".to_string(),
                                ))
                                .await;
                            first_turn_in_flight.notify_one();
                            let released = tokio::time::timeout(
                                Duration::from_secs(5),
                                release_first_turn.notified(),
                            )
                            .await;
                            assert!(released.is_ok(), "等待放行第 1 轮流式收尾超时");
                            let _ = tx
                                .send(Ok(
                                    "data: {\"id\":\"chat_q1\",\"model\":\"chat-edge\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n".to_string(),
                                ))
                                .await;
                            let _ = tx.send(Ok("data: [DONE]\n\n".to_string())).await;
                        }
                    });
                    sse_stream_response(rx)
                }
            }),
        )
        .route(
            "/v1/responses",
            post(|| async {
                // 同协议透传流：只吐 response.created 与半截 delta 就直接 EOF（没有 response.completed）
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    concat!(
                        "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_cut\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
                        "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"half\"}\n\n"
                    ),
                )
            }),
        );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let base_url = format!("{origin}/v1");
    let settings = single_relay_settings(
        "edge-ds",
        "下游 WS 边界",
        &base_url,
        "sk-ds",
        vec![
            detected_endpoint(RelayProtocol::ChatCompletions, &base_url, Some(5)),
            detected_endpoint(RelayProtocol::Responses, &base_url, Some(5)),
        ],
    );

    // 1) 流水线发送两轮 `response.create`（第 2 轮在第 1 轮尚未结束时到达）-> 第 2 轮排队保留而非静默丢失！
    let mut settings_chat = settings.clone();
    settings_chat.relay_profiles[0]
        .detected_protocols
        .retain(|d| d.protocol == RelayProtocol::ChatCompletions);
    let (_d1, proxy_chat, _gw1, rt1) = spawn_test_gateway(settings_chat).await;
    let mut ws = connect_responses_ws(&proxy_chat).await;

    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-edge",
            "input": [responses_user_msg("first-turn")]
        }),
    )
    .await;

    // 确定性屏障 1：等第 1 轮抵达上游并推回首条增量，确保下游 WS 正处于第 1 轮流式循环内。
    tokio::time::timeout(Duration::from_secs(3), first_turn_in_flight.notified())
        .await
        .expect("第 1 轮未按预期到达 mock 上游");

    let mut first_resp_id = String::new();
    let mut ordered_events = Vec::<String>::new();
    let mut completed_turns = Vec::<(String, String)>::new();
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("等待第 1 轮首条文本增量超时")
            .expect("WS 连接意外结束")
            .expect("读取 WS 帧失败");
        let ClientWsMsg::Text(txt) = frame else {
            continue;
        };
        let ev: Value = serde_json::from_str(&txt).unwrap();
        match ev["type"].as_str().unwrap_or_default() {
            "response.created" => {
                first_resp_id = ev["response"]["id"].as_str().unwrap().to_string();
            }
            "response.output_text.delta" => {
                let delta = ev["delta"].as_str().unwrap().to_string();
                ordered_events.push(format!("delta:{delta}"));
                assert_eq!(delta, "first-ok", "第 1 轮首条增量应为 first-ok");
                break;
            }
            "response.completed" => {
                panic!("第 1 轮在放行屏障触发前不应提前完成: {ev}");
            }
            _ => {}
        }
    }
    assert!(
        !first_resp_id.is_empty(),
        "应收到第 1 轮 response.created ID"
    );

    // 确定性屏障 2：在第 1 轮尚未结束时发送第 2 轮并紧跟 Ping；
    // 单条 WS 连接严格 FIFO，收到匹配 Pong 即证明第 2 轮已由流式循环读入 pending_frames 排队。
    send_ws_json(
        &mut ws,
        json!({
            "type": "response.create",
            "model": "chat-edge",
            "input": [responses_user_msg("second-turn")]
        }),
    )
    .await;
    ws.send(ClientWsMsg::Ping(b"sync-pipelined".to_vec().into()))
        .await
        .unwrap();

    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("等待流水线 Ping/Pong 同步屏障超时")
            .expect("WS 连接在同步屏障期间意外关闭")
            .expect("读取同步屏障帧失败");
        match frame {
            ClientWsMsg::Pong(payload) if payload.as_ref() == b"sync-pipelined" => break,
            ClientWsMsg::Text(txt) => {
                let ev: Value = serde_json::from_str(&txt).unwrap();
                panic!("放行第 1 轮前不应收到额外文本事件: {ev}");
            }
            _ => {}
        }
    }

    // 放行第 1 轮收尾，严格校验两轮响应先后顺序与各自内容。
    first_turn_released.store(true, Ordering::SeqCst);
    release_first_turn.notify_one();

    while completed_turns.len() < 2 {
        let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("等待流水线两轮响应完成超时")
            .expect("WS 连接在收到两轮完成前意外关闭")
            .expect("读取流水线响应帧失败");
        let ClientWsMsg::Text(txt) = frame else {
            continue;
        };
        let ev: Value = serde_json::from_str(&txt).unwrap();
        match ev["type"].as_str().unwrap_or_default() {
            "response.output_text.delta" => {
                let delta = ev["delta"].as_str().unwrap().to_string();
                ordered_events.push(format!("delta:{delta}"));
            }
            "response.completed" => {
                let resp_id = ev["response"]["id"].as_str().unwrap().to_string();
                let output_text = ev["response"]["output"][0]["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .to_string();
                completed_turns.push((resp_id, output_text.clone()));
                ordered_events.push(format!("completed:{output_text}"));
            }
            _ => {}
        }
    }

    assert_eq!(
        *upstream_turn_order.lock().await,
        vec!["first-turn".to_string(), "second-turn".to_string()],
        "上游接收两轮请求的先后顺序不匹配"
    );
    assert_eq!(completed_turns.len(), 2);
    assert_eq!(
        completed_turns[0].0, first_resp_id,
        "首个完成的必须是第 1 轮响应"
    );
    assert_ne!(
        completed_turns[0].0, completed_turns[1].0,
        "两轮流水线响应应拥有不同 response_id"
    );
    assert_eq!(completed_turns[0].1, "first-ok");
    assert_eq!(completed_turns[1].1, "second-ok");
    assert_eq!(
        ordered_events,
        vec![
            "delta:first-ok",
            "completed:first-ok",
            "delta:second-ok",
            "completed:second-ok",
        ],
        "流水线两轮事件先后顺序必须严格为第 1 轮先完成、第 2 轮后输出并完成"
    );
    rt1.shutdown().await;

    // 2) 上游流缺少终态 `response.completed` 提前 EOF -> 下游 WS 主动发送 Close(1011) 而非假装成功！
    let mut settings_resp = settings;
    settings_resp.relay_profiles[0]
        .detected_protocols
        .retain(|d| d.protocol == RelayProtocol::Responses);
    let (_d2, proxy_resp, _gw2, rt2) = spawn_test_gateway(settings_resp).await;
    let mut ws2 = connect_responses_ws(&proxy_resp).await;
    send_ws_json(
        &mut ws2,
        json!({
            "type": "response.create",
            "model": "gpt-5.4",
            "input": [responses_user_msg("cut-early")]
        }),
    )
    .await;
    let mut got_close_1011 = false;
    while let Ok(Some(Ok(frame))) = tokio::time::timeout(Duration::from_secs(3), ws2.next()).await {
        if let ClientWsMsg::Close(Some(cf)) = frame {
            if u16::from(cf.code) == 1011 {
                got_close_1011 = true;
                break;
            }
        }
    }
    assert!(got_close_1011);
    rt2.shutdown().await;
}
