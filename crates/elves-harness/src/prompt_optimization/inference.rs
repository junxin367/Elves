use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, bail};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

use super::super::HarnessAuthorization;
use super::super::claude::{Claude, WslConfig};
use super::{EffectiveRequest, OptimizeOutcome};

const RPC_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_FRAME_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CLAUDE_OUTPUT_BYTES: u64 = 2 * 1024 * 1024;

struct ProcessKillGuard {
    child: Option<tokio::process::Child>,
}

impl ProcessKillGuard {
    fn new(child: tokio::process::Child) -> Self {
        Self { child: Some(child) }
    }

    async fn terminate_now(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
    }
}

impl Drop for ProcessKillGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

async fn write_frame(
    stdin: &tokio::sync::mpsc::Sender<crate::service_transport::WriteFrame>,
    frame: Value,
    authorization: &HarnessAuthorization,
) -> anyhow::Result<()> {
    let mut bytes = serde_json::to_vec(&frame)?;
    bytes.push(b'\n');
    crate::service_transport::guarded_write(stdin, bytes, Some(authorization), RPC_WRITE_TIMEOUT)
        .await
}

async fn read_frame(
    stdout: &mut tokio::io::BufReader<Box<dyn tokio::io::AsyncRead + Send + Sync + Unpin>>,
) -> anyhow::Result<Value> {
    let mut line = String::new();
    let bytes = stdout.take(MAX_FRAME_BYTES + 1).read_line(&mut line).await?;
    anyhow::ensure!(
        bytes > 0 && bytes as u64 <= MAX_FRAME_BYTES,
        "优化引擎已退出或输出超过限制"
    );
    Ok(serde_json::from_str(&line)?)
}

async fn rpc(
    stdin: &tokio::sync::mpsc::Sender<crate::service_transport::WriteFrame>,
    stdout: &mut tokio::io::BufReader<Box<dyn tokio::io::AsyncRead + Send + Sync + Unpin>>,
    id: u64,
    method: &str,
    params: Value,
    authorization: &HarnessAuthorization,
    mut events: Option<&mut std::collections::VecDeque<Value>>,
) -> anyhow::Result<Value> {
    write_frame(
        stdin,
        json!({"id": id, "method": method, "params": params}),
        authorization,
    )
    .await?;
    loop {
        let frame = read_frame(stdout).await?;
        if frame["id"] != id {
            if let Some(events) = events.as_mut() {
                anyhow::ensure!(events.len() < 512, "优化引擎提前返回过多事件");
                events.push_back(frame);
            }
            continue;
        }
        if frame.get("error").is_some() {
            return Err(crate::ApiError::new(
                502,
                format!(
                    "优化引擎拒绝请求：{}",
                    frame["error"]["message"].as_str().unwrap_or("原生请求失败")
                ),
            )
            .into());
        }
        return Ok(frame["result"].clone());
    }
}

fn ensure_text_only_item(item: &Value) -> anyhow::Result<()> {
    // 提示词优化只允许纯文本重写，禁止执行工具或交互操作。
    anyhow::ensure!(
        matches!(
            item["type"].as_str(),
            Some("userMessage" | "agentMessage" | "reasoning")
        ),
        "优化模型尝试调用工具或执行非文本操作，已停止本次优化"
    );
    Ok(())
}

fn extract_codex_total_tokens(frame: &Value) -> Option<u64> {
    for ptr in [
        "/params/tokenUsage/last/totalTokens",
        "/params/tokenUsage/total/totalTokens",
        "/params/turn/usage/totalTokens",
        "/params/turn/usage/total_tokens",
    ] {
        if let Some(total) = frame.pointer(ptr).and_then(Value::as_u64)
            && total > 0
        {
            return Some(total);
        }
    }
    None
}

pub(super) async fn codex(
    request: &EffectiveRequest,
    timeout: Duration,
    authorization: &HarnessAuthorization,
) -> anyhow::Result<OptimizeOutcome> {
    // 用户要求提示词优化与 Harness 实例执行体系保持一致：Codex 走独立临时 stdio app-server，
    // 不进入 Elves 私有持久化服务，也不走旧代理管理器直连。
    let service = crate::codex_service::spawn_inference_service().await?;
    codex_with_service(service, request, timeout, authorization).await
}

pub(super) async fn codex_with_service(
    service: crate::codex_service::RunningService,
    request: &EffectiveRequest,
    timeout: Duration,
    authorization: &HarnessAuthorization,
) -> anyhow::Result<OptimizeOutcome> {
    let mut guard = ProcessKillGuard::new(service.child);
    let stdin = service.stdin;
    let mut stdout = service.stdout;
    let outcome = tokio::time::timeout(timeout, async {
        rpc(
            &stdin,
            &mut stdout,
            1,
            "initialize",
            json!({
                "clientInfo": {
                    "name": elves_core::protocol_proxy::PROMPT_OPTIMIZE_CLIENT,
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {"experimentalApi": true}
            }),
            authorization,
            None,
        )
        .await?;
        write_frame(&stdin, json!({"method": "initialized", "params": {}}), authorization).await?;

        let saved = rpc(
            &stdin,
            &mut stdout,
            2,
            "config/read",
            json!({"includeLayers": false}),
            authorization,
            None,
        )
        .await?;
        let disabled_mcp = saved["config"]["mcp_servers"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, _)| (name.clone(), json!({"enabled": false})))
            .collect::<serde_json::Map<_, _>>();

        // 禁用所有内置/外部工具、Skills、Hooks、Memories 与环境上下文，确保只做纯文本重写。
        let mut config = json!({
            "project_doc_max_bytes": 0,
            "include_environment_context": false,
            "include_permissions_instructions": false,
            "include_apps_instructions": false,
            "mcp_servers": disabled_mcp,
            "apps": {"_default": {"enabled": false}},
            "skills": {"bundled": {"enabled": false}, "config": []},
            "memories": {"use_memories": false, "generate_memories": false},
            "web_search": "disabled",
            "features.hooks": false,
            "features.apps": false,
            "features.plugins": false,
            "features.shell_tool": false,
            "features.unified_exec": false,
            "features.apply_patch_freeform": false,
            "features.js_repl": false,
            "features.code_mode": false,
            "features.multi_agent": false,
            "features.multi_agent_v2": false,
            "features.memories": false,
            "features.image_generation": false,
            "features.goals": false,
            "features.view_image": false,
            "features.sleep_tool": false,
            "features.default_mode_request_user_input": false,
            "features.tool_suggest": false
        });
        let effort = (!request.reasoning_effort.is_empty()).then_some(request.reasoning_effort.as_str());
        if let Some(effort) = effort {
            config["model_reasoning_effort"] = json!(effort);
        }

        let thread = rpc(
            &stdin,
            &mut stdout,
            3,
            "thread/start",
            json!({
                "model": request.model,
                "ephemeral": true,
                "threadSource": elves_core::protocol_proxy::PROMPT_OPTIMIZE_THREAD_SOURCE,
                "baseInstructions": format!(
                    "{}{}",
                    elves_core::protocol_proxy::PROMPT_OPTIMIZE_INSTRUCTIONS_PREFIX,
                    request.instructions
                ),
                "developerInstructions": "",
                "dynamicTools": [],
                "config": config,
                "approvalPolicy": "never",
                "sandbox": "read-only",
                "cwd": std::env::temp_dir()
            }),
            authorization,
            None,
        )
        .await?;
        let thread_id = thread["thread"]["id"]
            .as_str()
            .context("优化引擎未返回临时会话 ID")?
            .to_owned();

        let mut early = std::collections::VecDeque::new();
        let mut turn_params = json!({
            "threadId": thread_id,
            "model": request.model,
            "input": [{
                "type": "text",
                "text": format!(
                    "{}{}",
                    elves_core::protocol_proxy::PROMPT_OPTIMIZE_INPUT_PREFIX,
                    request.user_input
                ),
                "text_elements": []
            }]
        });
        if let Some(effort) = effort {
            turn_params["effort"] = json!(effort);
        }

        let started = rpc(
            &stdin,
            &mut stdout,
            4,
            "turn/start",
            turn_params,
            authorization,
            Some(&mut early),
        )
        .await?;
        let mut text = String::new();
        let mut total_tokens: Option<u64> = None;
        if let Some(items) = started["turn"]["items"].as_array() {
            for item in items {
                ensure_text_only_item(item)?;
                if item["type"] == "agentMessage" {
                    text = item["text"].as_str().unwrap_or("").to_owned();
                }
            }
        }

        loop {
            let frame = if let Some(frame) = early.pop_front() {
                frame
            } else {
                read_frame(&mut stdout).await?
            };
            if frame.get("id").is_some() && frame.get("method").is_some() {
                bail!("优化模型请求了交互或工具，已停止本次优化");
            }
            if frame["params"]["threadId"] != thread_id {
                continue;
            }
            if let Some(tokens) = extract_codex_total_tokens(&frame) {
                total_tokens = Some(tokens);
            }
            if matches!(
                frame["method"].as_str(),
                Some("item/started" | "item/completed")
            ) {
                let item = &frame["params"]["item"];
                ensure_text_only_item(item)?;
                if frame["method"] == "item/completed" && item["type"] == "agentMessage" {
                    text = item["text"].as_str().unwrap_or("").to_owned();
                }
            }
            if frame["method"] == "turn/plan/updated" {
                bail!("优化模型试图执行原任务，已停止本次优化");
            }
            if frame["method"] == "turn/completed" {
                let status = frame["params"]["turn"]["status"].as_str().unwrap_or("");
                if status != "completed" {
                    let detail = frame["params"]["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("优化模型未成功完成");
                    bail!("{detail}");
                }
                return Ok(OptimizeOutcome { text, total_tokens });
            }
        }
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("优化超时，原输入未改动")));

    guard.terminate_now().await;
    outcome
}

fn extract_claude_total_tokens(value: &Value) -> Option<u64> {
    let usage = value.get("usage")?;
    let input = usage
        .get("input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_create = usage
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = usage
        .get("cache_read_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = usage
        .get("output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = input
        .saturating_add(cache_create)
        .saturating_add(cache_read)
        .saturating_add(output);
    (total > 0).then_some(total)
}

pub(super) async fn claude(
    config: &WslConfig,
    request: &EffectiveRequest,
    timeout: Duration,
    authorization: &HarnessAuthorization,
) -> anyhow::Result<OptimizeOutcome> {
    // 严格遵守 AGENTS.md 的 Claude 实例约束：经目标 WSL 发行版、用户与 Home 登录环境无窗口启动原生 CLI，
    // 通过 --safe-mode、--system-prompt、--tools "" 与空 MCP/禁用 Hooks 彻底隔离原生对话环境。
    let mut command = Claude::wsl(config)?;
    command.args(["--cd", "~"]);
    Claude::wsl_login_exec(&mut command, &config.executable);
    command.args([
        "--print",
        "--output-format",
        "json",
        "--safe-mode",
        "--no-session-persistence",
        "--model",
        &request.model,
    ]);
    if !request.reasoning_effort.is_empty() {
        command.args(["--effort", &request.reasoning_effort]);
    }
    command.args([
        "--system-prompt",
        &request.instructions,
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        r#"{"mcpServers":{}}"#,
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ]);

    let permit = authorization.prepare_dispatch().await?;
    let mut child = permit.commit(|| {
        Ok(command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?)
    })?;
    let mut writer = child.stdin.take().context("Claude 优化输入不可用")?;
    let stdout = child.stdout.take().context("Claude 优化输出不可用")?;
    let stderr = child.stderr.take().context("Claude 优化错误输出不可用")?;
    let mut guard = ProcessKillGuard::new(child);

    let outcome = tokio::time::timeout(timeout, async {
        writer.write_all(request.user_input.as_bytes()).await?;
        writer.shutdown().await?;
        drop(writer);

        let mut out_bytes = Vec::new();
        let mut err_bytes = Vec::new();
        let mut out_reader = stdout.take(MAX_CLAUDE_OUTPUT_BYTES + 1);
        let mut err_reader = stderr.take(16 * 1024);
        let (out_res, err_res) = tokio::join!(
            out_reader.read_to_end(&mut out_bytes),
            err_reader.read_to_end(&mut err_bytes)
        );
        out_res?;
        let _ = err_res;
        anyhow::ensure!(
            out_bytes.len() as u64 <= MAX_CLAUDE_OUTPUT_BYTES,
            "Claude 优化输出超过限制"
        );
        let status = guard
            .child
            .as_mut()
            .context("Claude 优化进程不可用")?
            .wait()
            .await?;
        let parsed = serde_json::from_slice::<Value>(&out_bytes).ok();
        if !status.success() {
            let detail = parsed
                .as_ref()
                .and_then(|v| v["result"].as_str())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    let err_text = String::from_utf8_lossy(&err_bytes).trim().to_owned();
                    if err_text.is_empty() {
                        "Claude 优化进程未成功结束".to_owned()
                    } else {
                        err_text
                    }
                });
            bail!("{detail}");
        }
        let value = parsed.context("Claude 优化返回格式无效")?;
        if value["is_error"] == true {
            let detail = value["result"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Claude 优化返回失败");
            bail!("{detail}");
        }
        let text = value["result"]
            .as_str()
            .context("Claude 优化没有返回文本结果")?
            .to_owned();
        let total_tokens = extract_claude_total_tokens(&value);
        Ok(OptimizeOutcome { text, total_tokens })
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("优化超时，原输入未改动")));

    guard.terminate_now().await;
    outcome
}
