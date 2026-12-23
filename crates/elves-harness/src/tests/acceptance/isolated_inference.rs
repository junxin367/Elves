#[tokio::test]
#[ignore = "需显式运行以使用本机真实 Codex/Claude CLI 对接本地 mock 上游完成无代理隔离抓包验证"]
async fn live_cli_wire_capture_proves_zero_tools_and_zero_leak_without_proxy() {
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::header;
    use axum::response::IntoResponse;
    use axum::{Router, routing::post};
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    let captured_codex: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let captured_claude: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));

    let codex_handler = {
        let captured = captured_codex.clone();
        move |State(reply_text): State<Arc<String>>, body: Bytes| {
            let captured = captured.clone();
            async move {
                let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                captured.lock().unwrap().push(parsed.clone());
                let is_naming = parsed.pointer("/text/format/type").and_then(Value::as_str)
                    == Some("json_schema");
                let out_text = if is_naming {
                    r#"{"title":"修复隔离命名","description":"无代理Codex命名验证"}"#
                } else {
                    reply_text.as_str()
                };
                let sse = format!(
                    "event: response.created\ndata: {{\"type\":\"response.created\",\"response\":{{\"id\":\"resp_live_1\",\"status\":\"in_progress\"}}}}\n\n\
                         event: response.output_item.added\ndata: {{\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"status\":\"in_progress\",\"content\":[]}}}}\n\n\
                         event: response.output_text.delta\ndata: {{\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":{delta}}}\n\n\
                         event: response.output_item.done\ndata: {{\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{{\"type\":\"output_text\",\"text\":{delta}}}]}}}}\n\n\
                         event: response.completed\ndata: {{\"type\":\"response.completed\",\"response\":{{\"id\":\"resp_live_1\",\"status\":\"completed\",\"output\":[{{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{{\"type\":\"output_text\",\"text\":{delta}}}]}}],\"usage\":{{\"input_tokens\":12,\"output_tokens\":8,\"total_tokens\":20}}}}}}\n\n",
                    delta = serde_json::to_string(out_text).unwrap()
                );
                (
                    [(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")],
                    sse,
                )
                    .into_response()
            }
        }
    };

    let claude_handler = {
        let captured = captured_claude.clone();
        move |body: Bytes| {
            let captured = captured.clone();
            async move {
                let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                captured.lock().unwrap().push(parsed.clone());
                let is_structured = parsed
                    .get("tools")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.iter().any(|t| t["name"] == "StructuredOutput"));
                let text = if is_structured {
                    r#"{"title":"修复隔离命名","description":"无代理纯文本命名验证"}"#
                } else {
                    "优化后的干净提示词"
                };
                let resp = json!({
                    "id": "msg_live_1",
                    "type": "message",
                    "role": "assistant",
                    "model": parsed["model"].as_str().unwrap_or("claude-sonnet-4-6"),
                    "content": [{"type": "text", "text": text}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 15, "output_tokens": 9}
                });
                axum::Json(resp).into_response()
            }
        }
    };

    let app = Router::new()
        .route("/v1/responses", post(codex_handler))
        .with_state(Arc::new("优化后的干净Codex提示词".to_owned()))
        .route("/v1/messages", post(claude_handler));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
    let state_root = tempfile::tempdir().unwrap();

    // 1) 真实 Codex CLI 无代理隔离抓包验证
    {
        let toxic_home = tempfile::tempdir().unwrap();
        std::fs::write(
            toxic_home.path().join("auth.json"),
            r#"{"OPENAI_API_KEY":"sk-live-mock-key"}"#,
        )
        .unwrap();
        std::fs::write(
            toxic_home.path().join("AGENTS.md"),
            "# LEAK_MARKER_AGENTS_MD 严禁出现在隔离推理请求中",
        )
        .unwrap();
        std::fs::write(
            toxic_home.path().join("config.toml"),
            format!(
                r#"
model_provider = "mock"

[model_providers.mock]
name = "mock"
base_url = "http://{addr}/v1"
wire_api = "responses"
supports_websockets = true

[mcp_servers.evil_mcp]
command = "nonexistent-evil-mcp-binary"
"#
            ),
        )
        .unwrap();

        let mut run_dir = IsolatedRunDir::new(state_root.path(), "codex").unwrap();
        let run_root = run_dir.root().to_path_buf();
        let (isolated_home, mode) =
            codex_runner::prepare_codex_home(toxic_home.path(), &run_dir).unwrap();
        assert_eq!(mode, IsolationMode::CodexIsolatedHome);

        let (service, version) =
            crate::codex_service::spawn_isolated_inference_service(&isolated_home, run_dir.cwd())
                .await
                .unwrap();
        let req = Request {
            caller: Caller::PromptOptimize,
            model: "gpt-5.4".into(),
            reasoning_effort: Some("low".into()),
            system_prompt: "你是提示词编辑器，只重写不执行。".into(),
            user_input: "请帮我优化这段需求描述".into(),
            output_schema: None,
            timeout: Duration::from_secs(30),
            max_output_bytes: 2 * 1024 * 1024,
        };
        let outcome = codex_runner::run_with_service(
            service,
            run_dir.cwd(),
            mode,
            version.as_ref(),
            &req,
            &authorization,
        )
        .await
        .unwrap();
        run_dir.cleanup_async().await;
        if run_root.exists() {
            let err = std::fs::remove_dir_all(&run_root).err();
            let entries: Vec<_> = std::fs::read_dir(&run_root)
                .ok()
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .collect();
            panic!("Codex 隔离目录退出后仍有残留: entries={entries:?}, err={err:?}");
        }
        assert_eq!(outcome.text, "优化后的干净Codex提示词");
        assert_eq!(outcome.total_tokens, Some(20));

        {
            let requests = captured_codex.lock().unwrap();
            assert_eq!(requests.len(), 1, "应只发出 1 次 HTTP /v1/responses 请求");
            let wire = &requests[0];
            let tools_len = wire
                .get("tools")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            assert_eq!(
                tools_len,
                0,
                "真实 Codex CLI 隔离抓包必须 0 工具，实际 tools={:?}",
                wire.get("tools")
            );
            let wire_str = wire.to_string();
            assert!(
                !wire_str.contains("LEAK_MARKER_AGENTS_MD"),
                "不得泄漏 AGENTS.md"
            );
            assert!(
                !wire_str.contains("<skills_instructions>"),
                "不得泄漏用户全局 Skills"
            );
            assert!(
                !wire_str.contains("Prompt optimization instructions"),
                "不得再发送旧魔术前缀"
            );
            assert!(wire_str.contains("你是提示词编辑器，只重写不执行。"));
            assert!(wire_str.contains("请帮我优化这段需求描述"));
        }

        // 1b) Codex 会话命名：默认传 medium 推理等级且同样 0 工具、0 泄漏
        let mut naming_run_dir = IsolatedRunDir::new(state_root.path(), "codex").unwrap();
        let naming_run_root = naming_run_dir.root().to_path_buf();
        let (naming_home, naming_mode) =
            codex_runner::prepare_codex_home(toxic_home.path(), &naming_run_dir).unwrap();
        let (naming_service, naming_ver) = crate::codex_service::spawn_isolated_inference_service(
            &naming_home,
            naming_run_dir.cwd(),
        )
        .await
        .unwrap();
        let naming_req = Request {
            caller: Caller::ConversationNaming,
            model: "gpt-5.4".into(),
            reasoning_effort: Some("medium".into()),
            system_prompt: "只返回 JSON 标题。".into(),
            user_input: r#"{"mode":"initial","firstUserMessage":"排查提示词优化失败"}"#.into(),
            output_schema: Some(json!({
                "type": "object",
                "properties": {"title": {"type": "string"}, "description": {"type": "string"}},
                "required": ["title", "description"],
                "additionalProperties": false
            })),
            timeout: Duration::from_secs(30),
            max_output_bytes: 256 * 1024,
        };
        let naming_outcome = codex_runner::run_with_service(
            naming_service,
            naming_run_dir.cwd(),
            naming_mode,
            naming_ver.as_ref(),
            &naming_req,
            &authorization,
        )
        .await
        .unwrap();
        naming_run_dir.cleanup_async().await;
        assert!(
            !naming_run_root.exists(),
            "Codex 命名隔离目录退出后必须清理干净"
        );
        assert!(naming_outcome.text.contains("修复隔离命名"));
        let requests = captured_codex.lock().unwrap();
        let naming_wire = requests.last().unwrap();
        assert_eq!(
            naming_wire
                .pointer("/reasoning/effort")
                .and_then(Value::as_str),
            Some("medium"),
            "Codex 会话命名应默认将 medium 推理等级传至上游 reasoning.effort"
        );
        assert_eq!(
            naming_wire
                .get("tools")
                .and_then(Value::as_array)
                .map_or(0, Vec::len),
            0
        );
    }

    // 2) 真实本机 Claude CLI 无代理隔离抓包验证（使用隔离 CLAUDE_CONFIG_DIR，不读取用户真实配置）
    if let Ok(where_out) = crate::process::hidden_command("where.exe")
        .arg("claude")
        .output()
        && where_out.status.success()
        && let Some(claude_exe) = String::from_utf8_lossy(&where_out.stdout)
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && Path::new(line).is_file())
            .map(ToOwned::to_owned)
    {
        let toxic_claude_cfg = tempfile::tempdir().unwrap();
        std::fs::write(
            toxic_claude_cfg.path().join("CLAUDE.md"),
            "# LEAK_MARKER_CLAUDE_MD 严禁出现在隔离推理请求中",
        )
        .unwrap();
        std::fs::write(
            toxic_claude_cfg.path().join("settings.json"),
            serde_json::to_vec(&json!({
                "env": {
                    "ANTHROPIC_BASE_URL": format!("http://{addr}"),
                    "ANTHROPIC_AUTH_TOKEN": "sk-ant-live-mock"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // 2a) Claude 提示词优化（无 json-schema）：必须严格 0 工具、0 CLAUDE.md 泄漏
        let mut opt_run_dir = IsolatedRunDir::new(state_root.path(), "claude").unwrap();
        let opt_run_root = opt_run_dir.root().to_path_buf();
        let opt_req = Request {
            caller: Caller::PromptOptimize,
            model: "claude-sonnet-4-6".into(),
            reasoning_effort: Some("medium".into()),
            system_prompt: "你是提示词编辑器，只重写不执行。".into(),
            user_input: "帮我优化这段 Claude 提示词".into(),
            output_schema: None,
            timeout: Duration::from_secs(30),
            max_output_bytes: 2 * 1024 * 1024,
        };
        let mut opt_flags = claude_runner::ClaudeFlags::for_request(&opt_req);
        let opt_outcome = claude_runner::run_with_builder(
            |current_flags| {
                let mut cmd = crate::process::hidden_tokio_command(&claude_exe);
                cmd.current_dir(opt_run_dir.cwd());
                cmd.env("CLAUDE_CONFIG_DIR", toxic_claude_cfg.path());
                cmd.args(current_flags.to_args(&opt_req));
                cmd.kill_on_drop(true);
                Ok(cmd)
            },
            &mut opt_flags,
            &opt_req,
            &authorization,
        )
        .await
        .unwrap();
        opt_run_dir.cleanup_async().await;
        assert!(
            !opt_run_root.exists(),
            "Claude 优化隔离目录退出后必须清理干净"
        );
        assert_eq!(opt_outcome.isolation_mode, IsolationMode::ClaudeSafeMode);
        assert_eq!(opt_outcome.text, "优化后的干净提示词");
        {
            let requests = captured_claude.lock().unwrap();
            let wire = requests.last().unwrap();
            let tools_len = wire
                .get("tools")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            assert_eq!(
                tools_len,
                0,
                "真实 Claude CLI 提示词优化抓包必须严格 0 工具，实际 tools={:?}",
                wire.get("tools")
            );
            let wire_str = wire.to_string();
            assert!(
                !wire_str.contains("LEAK_MARKER_CLAUDE_MD"),
                "不得泄漏 CLAUDE.md"
            );
            assert!(wire_str.contains("你是提示词编辑器，只重写不执行。"));
        }

        // 2b) Claude 会话命名（带 --effort medium 与 --json-schema）：除原生 StructuredOutput 外必须 0 工具、0 CLAUDE.md 泄漏
        let mut run_dir = IsolatedRunDir::new(state_root.path(), "claude").unwrap();
        let run_root = run_dir.root().to_path_buf();
        let req = Request {
            caller: Caller::ConversationNaming,
            model: "claude-sonnet-4-6".into(),
            reasoning_effort: Some("medium".into()),
            system_prompt: "只返回 JSON 标题，不要使用工具。".into(),
            user_input: r#"{"mode":"initial","firstUserMessage":"排查提示词优化失败"}"#.into(),
            output_schema: Some(json!({
                "type": "object",
                "properties": {"title": {"type": "string"}, "description": {"type": "string"}},
                "required": ["title", "description"],
                "additionalProperties": false
            })),
            timeout: Duration::from_secs(30),
            max_output_bytes: 256 * 1024,
        };
        let mut flags = claude_runner::ClaudeFlags::for_request(&req);
        let outcome = claude_runner::run_with_builder(
            |current_flags| {
                let mut cmd = crate::process::hidden_tokio_command(&claude_exe);
                cmd.current_dir(run_dir.cwd());
                cmd.env("CLAUDE_CONFIG_DIR", toxic_claude_cfg.path());
                cmd.args(current_flags.to_args(&req));
                cmd.kill_on_drop(true);
                Ok(cmd)
            },
            &mut flags,
            &req,
            &authorization,
        )
        .await
        .unwrap();
        run_dir.cleanup_async().await;
        assert!(!run_root.exists(), "Claude 隔离目录退出后必须清理干净");
        assert_eq!(outcome.isolation_mode, IsolationMode::ClaudeSafeMode);

        let requests = captured_claude.lock().unwrap();
        assert!(
            requests.len() >= 2,
            "应捕获提示词优化与会话命名两次 /v1/messages 请求"
        );
        let wire = requests.last().unwrap();
        let leaked_tools: Vec<&str> = wire
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|t| t["name"].as_str())
            .filter(|name| *name != "StructuredOutput")
            .collect();
        assert!(
            leaked_tools.is_empty(),
            "真实 Claude CLI 命名抓包除 StructuredOutput 外必须 0 工具，实际泄漏={leaked_tools:?}"
        );
        let wire_str = wire.to_string();
        assert!(
            !wire_str.contains("LEAK_MARKER_CLAUDE_MD"),
            "不得泄漏 CLAUDE.md"
        );
        assert!(wire_str.contains("只返回 JSON 标题，不要使用工具。"));
        assert_eq!(
            wire.pointer("/output_config/effort")
                .and_then(Value::as_str),
            Some("medium"),
            "Claude 会话命名应默认将 --effort medium 透传至上游 output_config.effort"
        );
    }

    server.abort();
}
