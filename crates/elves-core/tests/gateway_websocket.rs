//! Magpie 风格双向解耦 WebSocket 集成测试：
//! 1. 下游 `GET /v1/responses`（WebSocket）：`generate:false` 本地预热、2 轮 `previous_response_id` 上下文补全（含跨协议翻译到 Chat）、
//!    缺失 ID 返回 `previous_response_not_found`、`response.interrupt` 实时中断；
//! 2. 上游 `UpstreamWsPool`：流式 Responses 自动走上游 WS 建链并在第 2 轮自动复用连接走增量 `ws_delta`、
//!    中转忽略 `previous_response_id` 首字节前自愈整包重发并标记 `no_delta`、握手 404 静默回退 HTTP 并冷却 `shun`、
//!    1009 报文过大首字节前静默回退 HTTP 并记录阈值 `too_big`。

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{CloseFrame, Message as AxumWsMsg, WebSocket, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::routing::{get, post};
use elves_core::gateway::Gateway;
use elves_core::gateway::upstream_ws::UpstreamWsConfig;
use elves_core::protocol_server::{LocalProxyRuntime, start_with_gateway_on_port};
use elves_core::settings::{
    BackendSettings, DetectedProtocolEndpoint, RelayProfile, RelayProtocol, SettingsStore,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message as ClientWsMsg;

fn local_test_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

async fn spawn_mock_upstream(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{addr}"), handle)
}

async fn spawn_test_gateway(
    settings: BackendSettings,
) -> (tempfile::TempDir, String, Arc<Gateway>, LocalProxyRuntime) {
    let dir = tempfile::tempdir().unwrap();
    let store = SettingsStore::new(dir.path().join("settings.json"));
    store.save(&settings).unwrap();
    let gateway = Gateway::with_config(store, UpstreamWsConfig::default(), false);
    let runtime = start_with_gateway_on_port(&settings, 0, Arc::clone(&gateway))
        .await
        .unwrap();
    let proxy_base = format!("http://{}", runtime.bound_addr());
    (dir, proxy_base, gateway, runtime)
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
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "broken-ws".into(),
            name: "断流测试".into(),
            base_url: format!("{origin}/v1"),
            api_key: "test-only".into(),
            enabled: true,
            detected_protocols: vec![DetectedProtocolEndpoint {
                protocol: RelayProtocol::Responses,
                base_url: format!("{origin}/v1"),
                supported: true,
                status_code: Some(200),
                latency_ms: None,
                message: String::new(),
            }],
            ..RelayProfile::default()
        }],
        active_relay_id: "broken-ws".into(),
        ..BackendSettings::default()
    };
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
        let (mut client, _) =
            tokio_tungstenite::connect_async(base.replace("http://", "ws://") + "/v1/responses")
                .await
                .unwrap();
        client
            .send(ClientWsMsg::Text(
                json!({"type":"response.create", "model":"gpt-5.4", "input":"ping"})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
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
                let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::convert::Infallible>>(8);
                tokio::spawn(async move {
                    if is_slow {
                        let _ = tx.send(Ok(
                            "data: {\"id\":\"chat_slow\",\"model\":\"slow-model\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"part1\"},\"finish_reason\":null}]}\n\n".to_string(),
                        )).await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        let _ = tx.send(Ok("data: [DONE]\n\n".to_string())).await;
                    } else {
                        let _ = tx.send(Ok(
                            "data: {\"id\":\"chat_1\",\"model\":\"chat-only\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hello-back\"},\"finish_reason\":null}]}\n\n".to_string(),
                        )).await;
                        let _ = tx.send(Ok(
                            "data: {\"id\":\"chat_1\",\"model\":\"chat-only\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n".to_string(),
                        )).await;
                        let _ = tx.send(Ok("data: [DONE]\n\n".to_string())).await;
                    }
                });
                let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                    rx.recv().await.map(|item| (item, rx))
                });
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    axum::body::Body::from_stream(stream),
                )
            }
        }),
    );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "chat-only".into(),
            name: "仅 Chat 渠道".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-chat".into(),
            enabled: true,
            detected_protocols: vec![DetectedProtocolEndpoint {
                protocol: RelayProtocol::ChatCompletions,
                base_url: format!("{origin}/v1"),
                supported: true,
                status_code: Some(200),
                latency_ms: Some(5),
                message: String::new(),
            }],
            ..RelayProfile::default()
        }],
        active_relay_id: "chat-only".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let ws_url = format!("{}/v1/responses", proxy_base.replace("http://", "ws://"));
    let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();

    // 1) `generate: false` 本地预热，不应触达上游，且 `response.created` 为 `in_progress` 并带 `created_at`。
    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-only",
            "generate": false,
            "input": []
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let f1: Value =
        serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    let f2: Value =
        serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(f1["type"], "response.created");
    assert_eq!(f1["response"]["status"], "in_progress");
    assert!(f1["response"]["created_at"].as_i64().unwrap_or_default() > 0);
    assert_eq!(f2["type"], "response.completed");
    assert!(seen_chat_requests.lock().await.is_empty());

    // 空闲态发 `response.interrupt` 应返回 `response.interrupt.failed`（对齐 Magpie）。
    ws.send(ClientWsMsg::Text(
        json!({"type": "response.interrupt"}).to_string().into(),
    ))
    .await
    .unwrap();
    let idle_int: Value =
        serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(idle_int["type"], "response.interrupt.failed");

    // 2) 第 1 轮正式对话：经下游 WS -> 统一网关自动翻译为 Chat Completions 上游 -> 转回 Responses WS 帧！
    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-only",
            "generate": true,
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn-1-question"}]}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let mut turn1_id = String::new();
    let mut saw_text = false;
    while let Some(Ok(ClientWsMsg::Text(txt))) = ws.next().await {
        let ev: Value = serde_json::from_str(&txt).unwrap();
        if ev["type"] == "response.output_text.delta" && ev["delta"] == "hello-back" {
            saw_text = true;
        }
        if ev["type"] == "response.completed" {
            turn1_id = ev["response"]["id"].as_str().unwrap().to_string();
            break;
        }
    }
    assert!(saw_text);
    assert!(!turn1_id.is_empty());

    // 3) 第 2 轮只发 `previous_response_id` + 新增输入：代理自动补齐第 1 轮问答再翻译给 Chat 上游！
    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-only",
            "previous_response_id": turn1_id,
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn-2-followup"}]}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    while let Some(Ok(ClientWsMsg::Text(txt))) = ws.next().await {
        let ev: Value = serde_json::from_str(&txt).unwrap();
        if ev["type"] == "response.completed" {
            break;
        }
    }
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
    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-only",
            "previous_response_id": "resp_missing_999",
            "input": []
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let err_frame: Value =
        serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(err_frame["type"], "error");
    assert_eq!(err_frame["error"]["code"], "previous_response_not_found");

    // 5) 慢流中途发送 `response.interrupt` -> 立即中止并返回 accepted + incomplete（含空 output），且支持后续凭该 ID 续传！
    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-only",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "trigger-slow-turn"}]}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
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
    ws.send(ClientWsMsg::Text(
        json!({"type": "response.interrupt", "response_id": slow_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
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
    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-only",
            "previous_response_id": slow_id,
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "after-interrupt"}]}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    while let Some(Ok(ClientWsMsg::Text(txt))) = ws.next().await {
        let ev: Value = serde_json::from_str(&txt).unwrap();
        if ev["type"] == "response.completed" {
            break;
        }
    }
    let captured = seen_chat_requests.lock().await;
    let resumed_body = captured.last().unwrap().to_string();
    assert!(resumed_body.contains("trigger-slow-turn"));
    assert!(resumed_body.contains("after-interrupt"));

    runtime.shutdown().await;
}

#[tokio::test]
async fn upstream_ws_pool_reuses_socket_with_incremental_delta_and_recovers_when_relay_ignores_delta()
 {
    let ws_connections = Arc::new(AtomicUsize::new(0));
    let received_frames = Arc::new(Mutex::new(Vec::<Value>::new()));
    let ignore_delta_mode = Arc::new(Mutex::new(false));

    let conn_c = ws_connections.clone();
    let frames_c = received_frames.clone();
    let ignore_c = ignore_delta_mode.clone();

    let router = Router::new().route(
        "/v1/responses",
        get(move |ws: WebSocketUpgrade| {
            let conn_c = conn_c.clone();
            let frames_c = frames_c.clone();
            let ignore_c = ignore_c.clone();
            async move {
                ws.on_upgrade(move |mut socket: WebSocket| async move {
                    let conn_num = conn_c.fetch_add(1, Ordering::SeqCst) + 1;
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
                        frames_c.lock().await.push(frame.clone());
                        let prev = frame.get("previous_response_id").and_then(Value::as_str);
                        let resp_id = format!("resp_c{conn_num}_t{turn_num}");
                        let should_drop_prev = *ignore_c.lock().await;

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
                        let _ = socket
                            .send(AxumWsMsg::Text(
                                json!({"type": "response.created", "response": created_resp})
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        let reply_text = format!("reply-{conn_num}-{turn_num}");
                        let item = json!({
                            "id": format!("msg_{conn_num}_{turn_num}"),
                            "type": "message",
                            "status": "completed",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": reply_text, "annotations": []}]
                        });
                        let _ = socket
                            .send(AxumWsMsg::Text(
                                json!({"type": "response.output_text.delta", "delta": reply_text})
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        let _ = socket
                            .send(AxumWsMsg::Text(
                                json!({"type": "response.output_item.done", "output_index": 0, "item": item})
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        let _ = socket
                            .send(AxumWsMsg::Text(
                                json!({
                                    "type": "response.completed",
                                    "response": {
                                        "id": resp_id,
                                        "object": "response",
                                        "status": "completed",
                                        "model": frame["model"],
                                        "output": [item]
                                    }
                                })
                                .to_string()
                                .into(),
                            ))
                            .await;
                    }
                })
            }
        }),
    );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "ws-up".into(),
            name: "支持 WS 的上游".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-ws".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "ws-up".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    // 第 1 轮：HTTP POST /v1/responses (stream:true) -> 自动走上游 WS 建链（conn 1）并入池！
    let turn1_input = json!([
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello-1"}]}
    ]);
    let r1 = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("session-id", "sess-ws-1")
        .json(&json!({
            "model": "gpt-5.4",
            "instructions": "system",
            "input": turn1_input,
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 200);
    let t1 = r1.text().await.unwrap();
    assert!(t1.contains("reply-1-1"));
    assert_eq!(ws_connections.load(Ordering::SeqCst), 1);

    // 给后台 reader 一点时间把长连接放回池中
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(gw.upstream_ws_pool().pooled_count(), 1);

    // 第 2 轮：相同 session-id 且 input 在第 1 轮 input+output 之后追加 -> 复用同一条 WS（仍为 conn 1）并自动转为增量 `previous_response_id`！
    let turn2_input = json!([
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello-1"}]},
        {"id": "msg_1_1", "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "reply-1-1", "annotations": []}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello-2"}]}
    ]);
    let r2 = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("session-id", "sess-ws-1")
        .json(&json!({
            "model": "gpt-5.4",
            "instructions": "system",
            "input": turn2_input,
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 200);
    let t2 = r2.text().await.unwrap();
    assert!(t2.contains("reply-1-2"));
    // 连接数依然是 1（复用长连接）！
    assert_eq!(ws_connections.load(Ordering::SeqCst), 1);
    {
        let frames = received_frames.lock().await;
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1]["previous_response_id"], "resp_c1_t1");
        assert_eq!(frames[1]["input"].as_array().unwrap().len(), 1);
        assert_eq!(frames[1]["input"][0]["content"][0]["text"], "hello-2");
    }

    // 第 3 轮：模拟中转忽略 previous_response_id（不在 response.created 中回显）-> 首字节前丢弃旧连接、标记 no_delta 并自动在新 WS（conn 2）整包重发成功！
    tokio::time::sleep(Duration::from_millis(50)).await;
    *ignore_delta_mode.lock().await = true;
    let turn3_input = json!([
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello-1"}]},
        {"id": "msg_1_1", "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "reply-1-1", "annotations": []}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello-2"}]},
        {"id": "msg_1_2", "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "reply-1-2", "annotations": []}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello-3"}]}
    ]);
    let r3 = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("session-id", "sess-ws-1")
        .json(&json!({
            "model": "gpt-5.4",
            "instructions": "system",
            "input": turn3_input,
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 200);
    let t3 = r3.text().await.unwrap();
    // 确认下游拿到的来自全新连接 conn 2 的整包重发结果，完全无损！
    assert!(t3.contains("reply-2-1"));
    assert_eq!(ws_connections.load(Ordering::SeqCst), 2);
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
    let settings_a = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "http-only".into(),
            name: "仅 HTTP 上游".into(),
            base_url: format!("{origin_a}/v1"),
            api_key: "sk-a".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "http-only".into(),
        ..BackendSettings::default()
    };
    let (_dir_a, proxy_a, gw_a, rt_a) = spawn_test_gateway(settings_a).await;
    let client = local_test_client();

    for _ in 0..2 {
        let resp = client
            .post(format!("{proxy_a}/v1/responses"))
            .json(&json!({"model": "gpt-5.4", "input": "hi", "stream": true}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        assert!(resp.text().await.unwrap().contains("resp_http"));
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
    let settings_b = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "big-relay".into(),
            name: "1009 测试".into(),
            base_url: format!("{origin_b}/v1"),
            api_key: "sk-b".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "big-relay".into(),
        ..BackendSettings::default()
    };
    let (_dir_b, proxy_b, gw_b, rt_b) = spawn_test_gateway(settings_b).await;
    let big_input = "x".repeat(4096);

    for _ in 0..2 {
        let resp = client
            .post(format!("{proxy_b}/v1/responses"))
            .json(&json!({"model": "gpt-5.4", "input": big_input, "stream": true}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        assert!(resp.text().await.unwrap().contains("resp_http_after_1009"));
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
    let ws_connections = Arc::new(AtomicUsize::new(0));
    let received_frames = Arc::new(Mutex::new(Vec::<Value>::new()));
    let skip_created_mode = Arc::new(Mutex::new(false));
    let conn_limit_mode = Arc::new(Mutex::new(false));
    let http_hits = Arc::new(AtomicUsize::new(0));

    let conn_c = ws_connections.clone();
    let frames_c = received_frames.clone();
    let skip_c = skip_created_mode.clone();
    let limit_c = conn_limit_mode.clone();
    let http_c = http_hits.clone();

    let router = Router::new().route(
        "/v1/responses",
        get(move |ws: WebSocketUpgrade| {
            let conn_c = conn_c.clone();
            let frames_c = frames_c.clone();
            let skip_c = skip_c.clone();
            let limit_c = limit_c.clone();
            async move {
                ws.on_upgrade(move |mut socket: WebSocket| async move {
                    let conn_num = conn_c.fetch_add(1, Ordering::SeqCst) + 1;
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
                        frames_c.lock().await.push(frame.clone());

                        if *limit_c.lock().await {
                            let _ = socket
                                .send(AxumWsMsg::Text(
                                    json!({
                                        "type": "error",
                                        "status": 429,
                                        "error": {
                                            "code": "websocket_connection_limit_reached",
                                            "message": "limit reached"
                                        }
                                    })
                                    .to_string()
                                    .into(),
                                ))
                                .await;
                            break;
                        }

                        let resp_id = format!("resp_s{conn_num}_t{turn_num}");
                        let prev = frame.get("previous_response_id").and_then(Value::as_str);
                        let skip_created = *skip_c.lock().await;

                        // 模拟中转跳过 `response.created` 直接吐 `output_text.delta`
                        if !skip_created {
                            let mut created_resp = json!({
                                "id": resp_id,
                                "object": "response",
                                "status": "in_progress",
                                "model": frame["model"],
                                "output": []
                            });
                            if let Some(p) = prev {
                                created_resp["previous_response_id"] = json!(p);
                            }
                            let _ = socket
                                .send(AxumWsMsg::Text(
                                    json!({"type": "response.created", "response": created_resp})
                                        .to_string()
                                        .into(),
                                ))
                                .await;
                        }
                        let reply_text = format!("ans-{conn_num}-{turn_num}");
                        // 上游输出带 id / status / annotations / logprobs / null / [] 等易变字段
                        let item = json!({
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
                        });
                        let _ = socket
                            .send(AxumWsMsg::Text(
                                json!({"type": "response.output_text.delta", "delta": reply_text})
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        let _ = socket
                            .send(AxumWsMsg::Text(
                                json!({"type": "response.output_item.done", "output_index": 0, "item": item})
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        let _ = socket
                            .send(AxumWsMsg::Text(
                                json!({
                                    "type": "response.completed",
                                    "response": {
                                        "id": resp_id,
                                        "object": "response",
                                        "status": "completed",
                                        "model": frame["model"],
                                        "output": [item]
                                    }
                                })
                                .to_string()
                                .into(),
                            ))
                            .await;
                    }
                })
            }
        })
        .post(move || {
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
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "ws-edge".into(),
            name: "WS 边界上游".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-edge".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "ws-edge".into(),
        ..BackendSettings::default()
    };
    let (_dir, proxy_base, gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    // 1) Turn 1 建链入池
    let r1 = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("session_id", "codex-sess-strip")
        .json(&json!({
            "model": "gpt-5.4",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q1"}]}],
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 200);
    assert!(r1.text().await.unwrap().contains("ans-1-1"));
    tokio::time::sleep(Duration::from_millis(50)).await;

    // 2) Turn 2 模拟真实 Codex CLI 回传已剥离 id/status/annotations/logprobs/phase 的精简历史项 -> 仍命中 ws_delta！
    let r2 = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("session_id", "codex-sess-strip")
        .json(&json!({
            "model": "gpt-5.4",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q1"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ans-1-1"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q2"}]}
            ],
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 200);
    assert!(r2.text().await.unwrap().contains("ans-1-2"));
    assert_eq!(ws_connections.load(Ordering::SeqCst), 1);
    {
        let frames = received_frames.lock().await;
        assert_eq!(frames[1]["previous_response_id"], "resp_s1_t1");
        assert_eq!(frames[1]["input"].as_array().unwrap().len(), 1);
    }

    // 3) Turn 3 中转跳过 `response.created` 直发 `output_text.delta` -> 严格判为 DeltaIgnored，标记 no_delta 并新建 conn 2 整包重发成功！
    tokio::time::sleep(Duration::from_millis(50)).await;
    *skip_created_mode.lock().await = true;
    let r3 = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("session_id", "codex-sess-strip")
        .json(&json!({
            "model": "gpt-5.4",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q1"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ans-1-1"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q2"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ans-1-2"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q3"}]}
            ],
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 200);
    assert!(r3.text().await.unwrap().contains("ans-2-1"));
    assert_eq!(ws_connections.load(Ordering::SeqCst), 2);
    assert!(
        gw.upstream_ws_pool()
            .is_no_delta(origin.trim_start_matches("http://"))
    );

    // 4) 调用方显式携带 `previous_response_id` 时原样透传且绕过连接池！
    *skip_created_mode.lock().await = false;
    let r4 = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("session_id", "codex-sess-strip")
        .json(&json!({
            "model": "gpt-5.4",
            "previous_response_id": "resp_caller_owned_777",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "stateful"}]}],
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r4.status().as_u16(), 200);
    let _ = r4.text().await.unwrap();
    {
        let frames = received_frames.lock().await;
        assert_eq!(
            frames.last().unwrap()["previous_response_id"],
            "resp_caller_owned_777"
        );
    }

    // 5) 新连接收到 `websocket_connection_limit_reached` -> 无论是否官方域名都静默回退 HTTP POST！
    *conn_limit_mode.lock().await = true;
    let r5 = client
        .post(format!("{proxy_base}/v1/responses"))
        .json(&json!({
            "model": "gpt-5.4",
            "input": "limit-check",
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r5.status().as_u16(), 200);
    assert!(r5.text().await.unwrap().contains("resp_http_limit_fb"));
    assert_eq!(http_hits.load(Ordering::SeqCst), 1);

    runtime.shutdown().await;
}

#[tokio::test]
async fn downstream_ws_queues_pipelined_turn_and_closes_1011_on_premature_eof() {
    let router = Router::new().route(
        "/v1/chat/completions",
        post(|axum::Json(body): axum::Json<Value>| async move {
            let text = body.to_string();
            let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::convert::Infallible>>(8);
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
                } else {
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    let label = if text.contains("second-turn") {
                        "second-ok"
                    } else {
                        "first-ok"
                    };
                    let _ = tx
                        .send(Ok(format!(
                            "data: {{\"id\":\"chat_q\",\"model\":\"chat-edge\",\"choices\":[{{\"index\":0,\"delta\":{{\"role\":\"assistant\",\"content\":\"{label}\"}},\"finish_reason\":null}}]}}\n\n"
                        )))
                        .await;
                    let _ = tx
                        .send(Ok(
                            "data: {\"id\":\"chat_q\",\"model\":\"chat-edge\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n".to_string(),
                        ))
                        .await;
                    let _ = tx.send(Ok("data: [DONE]\n\n".to_string())).await;
                }
            });
            let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                rx.recv().await.map(|item| (item, rx))
            });
            (
                StatusCode::OK,
                [("content-type", "text/event-stream; charset=utf-8")],
                axum::body::Body::from_stream(stream),
            )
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
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "edge-ds".into(),
            name: "下游 WS 边界".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-ds".into(),
            enabled: true,
            detected_protocols: vec![
                DetectedProtocolEndpoint {
                    protocol: RelayProtocol::ChatCompletions,
                    base_url: format!("{origin}/v1"),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(5),
                    message: String::new(),
                },
                DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Responses,
                    base_url: format!("{origin}/v1"),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(5),
                    message: String::new(),
                },
            ],
            ..RelayProfile::default()
        }],
        active_relay_id: "edge-ds".into(),
        ..BackendSettings::default()
    };

    // 1) 流水线发送两轮 `response.create`（第 2 轮在第 1 轮尚未结束时到达）-> 第 2 轮排队保留而非静默丢失！
    let mut settings_chat = settings.clone();
    settings_chat.relay_profiles[0]
        .detected_protocols
        .retain(|d| d.protocol == RelayProtocol::ChatCompletions);
    let (_d1, proxy_chat, _gw1, rt1) = spawn_test_gateway(settings_chat).await;
    let ws_url = format!("{}/v1/responses", proxy_chat.replace("http://", "ws://"));
    let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();

    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-edge",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "first-turn"}]}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    // 紧接着立即发送第 2 轮，不等待第 1 轮完成
    ws.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "chat-edge",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "second-turn"}]}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let mut completed_count = 0usize;
    let mut saw_first = false;
    let mut saw_second = false;
    while let Ok(Some(Ok(ClientWsMsg::Text(txt)))) =
        tokio::time::timeout(Duration::from_secs(3), ws.next()).await
    {
        let ev: Value = serde_json::from_str(&txt).unwrap();
        if ev["type"] == "response.output_text.delta" {
            if ev["delta"] == "first-ok" {
                saw_first = true;
            }
            if ev["delta"] == "second-ok" {
                saw_second = true;
            }
        }
        if ev["type"] == "response.completed" {
            completed_count += 1;
            if completed_count == 2 {
                break;
            }
        }
    }
    assert!(saw_first && saw_second && completed_count == 2);
    rt1.shutdown().await;

    // 2) 上游流缺少终态 `response.completed` 提前 EOF -> 下游 WS 主动发送 Close(1011) 而非假装成功！
    let mut settings_resp = settings;
    settings_resp.relay_profiles[0]
        .detected_protocols
        .retain(|d| d.protocol == RelayProtocol::Responses);
    let (_d2, proxy_resp, _gw2, rt2) = spawn_test_gateway(settings_resp).await;
    let ws_url2 = format!("{}/v1/responses", proxy_resp.replace("http://", "ws://"));
    let (mut ws2, _) = tokio_tungstenite::connect_async(&ws_url2).await.unwrap();
    ws2.send(ClientWsMsg::Text(
        json!({
            "type": "response.create",
            "model": "gpt-5.4",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "cut-early"}]}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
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
