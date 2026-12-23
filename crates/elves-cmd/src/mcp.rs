//! 标准 stdio JSON-RPC 2.0 MCP 服务端（支持按行换行 JSON-RPC 与 `Content-Length` 头两种传输帧）。
//!
//! 暴露工具集：`run`、`run_batch`、`session`。所有工具响应同时输出紧凑可读的文本摘要与 `structuredContent`
//! 元数据，便于宿主（Codex / Claude / Antigravity）在界面 1:1 投影为原生 `commandExecution` 终端卡片。

use std::io::{self, BufRead, Write};
use std::sync::Arc;

use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::diag::log_cmd_error;
use crate::runner::{CommandRunner, RunRequest, RunResult};
use crate::session::{SessionManager, SessionRequest};

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FramingMode {
    JsonLine,
    ContentLength,
}

pub async fn serve_mcp_stdio() -> i32 {
    let runner = Arc::new(CommandRunner::new());
    let sessions = Arc::new(SessionManager::new());

    let (in_tx, mut in_rx) = mpsc::channel::<(FramingMode, Value)>(32);
    std::thread::spawn(move || {
        read_stdio_frames(in_tx);
    });

    let (out_tx, mut out_rx) = mpsc::channel::<(FramingMode, Value)>(32);
    let writer_thread = std::thread::spawn(move || {
        let stdout = io::stdout();
        let mut lock = stdout.lock();
        while let Some((mode, msg)) = out_rx.blocking_recv() {
            if write_stdio_frame(&mut lock, mode, &msg).is_err() {
                break;
            }
        }
    });

    while let Some((mode, req)) = in_rx.recv().await {
        if let Some(resp) = dispatch_rpc_message(&req, &runner, &sessions).await
            && out_tx.send((mode, resp)).await.is_err()
        {
            break;
        }
    }

    drop(out_tx);
    let _ = writer_thread.join();
    0
}

fn read_stdio_frames(tx: mpsc::Sender<(FramingMode, Value)>) {
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut line = String::new();

    loop {
        line.clear();
        let Ok(n) = reader.read_line(&mut line) else {
            break;
        };
        if n == 0 {
            break;
        }
        let trimmed = line.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed
            .strip_prefix("Content-Length:")
            .or_else(|| trimmed.strip_prefix("content-length:"))
        {
            let Ok(len) = rest.trim().parse::<usize>() else {
                continue;
            };
            loop {
                line.clear();
                let Ok(hn) = reader.read_line(&mut line) else {
                    return;
                };
                if hn == 0 || line.trim().is_empty() {
                    break;
                }
            }
            let mut body = vec![0u8; len];
            if io::Read::read_exact(&mut reader, &mut body).is_err() {
                break;
            }
            if let Ok(val) = serde_json::from_slice::<Value>(&body)
                && tx.blocking_send((FramingMode::ContentLength, val)).is_err()
            {
                break;
            }
        } else if let Ok(val) = serde_json::from_str::<Value>(trimmed)
            && tx.blocking_send((FramingMode::JsonLine, val)).is_err()
        {
            break;
        }
    }
}

fn write_stdio_frame(out: &mut dyn Write, mode: FramingMode, msg: &Value) -> io::Result<()> {
    let payload = serde_json::to_vec(msg).map_err(io::Error::other)?;
    match mode {
        FramingMode::JsonLine => {
            out.write_all(&payload)?;
            out.write_all(b"\n")?;
        }
        FramingMode::ContentLength => {
            write!(out, "Content-Length: {}\r\n\r\n", payload.len())?;
            out.write_all(&payload)?;
        }
    }
    out.flush()
}

pub async fn dispatch_rpc_message(
    msg: &Value,
    runner: &CommandRunner,
    sessions: &SessionManager,
) -> Option<Value> {
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let req_id = msg.get("id").cloned()?;

    let result = match method {
        "initialize" => {
            let client_ver = msg
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(MCP_PROTOCOL_VERSION);
            Ok(json!({
                "protocolVersion": client_ver,
                "capabilities": {
                    "tools": {}
                },
                "serverInfo": {
                    "name": "elves-cmd",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": mcp_tools_schema() })),
        "tools/call" => handle_tool_call(msg.get("params"), runner, sessions).await,
        _ => Err((-32601, format!("未实现的 MCP 方法：{method}"))),
    };

    Some(match result {
        Ok(res) => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": res,
        }),
        Err((code, err_msg)) => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {
                "code": code,
                "message": err_msg,
            }
        }),
    })
}

async fn handle_tool_call(
    params: Option<&Value>,
    runner: &CommandRunner,
    sessions: &SessionManager,
) -> Result<Value, (i32, String)> {
    let Some(params) = params else {
        return Err((-32602, "缺少 tools/call params".to_owned()));
    };
    let name = params.get("name").and_then(Value::as_str).unwrap_or("");
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));

    match name {
        "run" => {
            let req: RunRequest = serde_json::from_value(args)
                .map_err(|e| (-32602, format!("run 参数格式错误：{e}")))?;
            let res = runner.run(req).await;
            Ok(format_run_tool_result(&res))
        }
        "run_batch" => {
            let default_cwd = args
                .get("cwd")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let concurrency = args
                .get("concurrency")
                .and_then(Value::as_u64)
                .map(|v| v as usize);
            let raw_items = args
                .get("commands")
                .and_then(Value::as_array)
                .ok_or_else(|| (-32602, "run_batch 需要 commands 数组".to_owned()))?;

            let mut requests = Vec::with_capacity(raw_items.len());
            for item in raw_items {
                if let Some(cmd_str) = item.as_str() {
                    requests.push(RunRequest {
                        command: cmd_str.to_owned(),
                        cwd: default_cwd.clone(),
                        timeout_ms: None,
                        raw: false,
                        stdin: None,
                        kill_tree_on_exit: false,
                    });
                } else {
                    let mut parsed: RunRequest = serde_json::from_value(item.clone())
                        .map_err(|e| (-32602, format!("commands 条目格式错误：{e}")))?;
                    if parsed.cwd.is_none() {
                        parsed.cwd = default_cwd.clone();
                    }
                    requests.push(parsed);
                }
            }

            match runner.run_batch(requests, concurrency).await {
                Ok(results) => Ok(format_batch_tool_result(&results)),
                Err(msg) => Ok(json!({
                    "isError": true,
                    "content": [{ "type": "text", "text": msg }],
                })),
            }
        }
        "session" => {
            let req: SessionRequest = serde_json::from_value(args)
                .map_err(|e| (-32602, format!("session 参数格式错误：{e}")))?;
            match sessions.handle(req).await {
                Ok(resp) => {
                    let summary = format!(
                        "[session {} id={} running={} ready={} exit={:?}]\n{}",
                        resp.action,
                        resp.session_id.as_deref().unwrap_or("-"),
                        resp.running,
                        resp.ready,
                        resp.exit_code,
                        resp.output
                    );
                    Ok(json!({
                        "isError": false,
                        "content": [{ "type": "text", "text": summary }],
                        "structuredContent": resp,
                    }))
                }
                Err(msg) => Ok(json!({
                    "isError": true,
                    "content": [{ "type": "text", "text": msg }],
                })),
            }
        }
        other => {
            let msg = format!("未知工具：{other}");
            log_cmd_error("mcp.unknown_tool", other, &msg, 0);
            Err((-32602, msg))
        }
    }
}

fn format_run_tool_result(res: &RunResult) -> Value {
    let mut header = format!("[exit={} {}ms", res.exit_code, res.duration_ms);
    if let Some(b) = res.builtin_name {
        header.push_str(&format!(" builtin:{b}"));
    }
    if res.pipe_drained_early {
        header.push_str(" orphan-pipe-cut");
    }
    header.push(']');
    let text = if res.aggregated_output.is_empty() {
        header
    } else {
        format!("{header}\n{}", res.aggregated_output)
    };
    json!({
        "isError": res.exit_code != 0,
        "content": [{ "type": "text", "text": text }],
        "structuredContent": res,
    })
}

fn format_batch_tool_result(results: &[RunResult]) -> Value {
    let any_failed = results.iter().any(|r| r.exit_code != 0);
    let mut text = String::new();
    for (idx, r) in results.iter().enumerate() {
        text.push_str(&format!(
            "=== [#{}/{}] `{}` (exit={}, {}ms) ===\n",
            idx + 1,
            results.len(),
            r.command,
            r.exit_code,
            r.duration_ms
        ));
        if !r.aggregated_output.is_empty() {
            text.push_str(&r.aggregated_output);
            if !r.aggregated_output.ends_with('\n') {
                text.push('\n');
            }
        }
    }
    json!({
        "isError": any_failed,
        "content": [{ "type": "text", "text": text }],
        "structuredContent": {
            "results": results,
        },
    })
}

pub fn mcp_tools_schema() -> Value {
    json!([
        {
            "name": "run",
            "description": "高速无窗口命令执行器：内置 rg/fd/slice/outline/head/tail/wc/jq 内存缓存快路径，原生命令支持 150ms 孤儿管道快速截断与 <8.8KB 结构化行号蒸馏。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "要执行的命令（如 `rg -n foo crates/`、`slice src/lib.rs:10-60`、`outline src/main.rs` 或任意构建/测试命令）" },
                    "cwd": { "type": "string", "description": "可选工作目录绝对路径" },
                    "timeout_ms": { "type": "integer", "description": "超时毫秒数（默认 30000，上限 600000）" },
                    "raw": { "type": "boolean", "description": "为 true 时跳过 8.8KB 输出蒸馏" }
                },
                "required": ["command"]
            }
        },
        {
            "name": "run_batch",
            "description": "单轮并发批量执行多条独立命令（上限 16 条，默认 4 路并发），减少多轮串行工具往返；单项报错互不阻断。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "commands": {
                        "type": "array",
                        "description": "命令字符串或 {command, cwd, timeout_ms, raw} 对象数组",
                        "items": {
                            "anyOf": [
                                { "type": "string" },
                                {
                                    "type": "object",
                                    "properties": {
                                        "command": { "type": "string" },
                                        "cwd": { "type": "string" },
                                        "timeout_ms": { "type": "integer" },
                                        "raw": { "type": "boolean" }
                                    },
                                    "required": ["command"]
                                }
                            ]
                        }
                    },
                    "cwd": { "type": "string", "description": "整批命令默认工作目录" },
                    "concurrency": { "type": "integer", "description": "并发度（1..=8，默认 4）" }
                },
                "required": ["commands"]
            }
        },
        {
            "name": "session",
            "description": "常驻后台进程会话管理（开发服务器、watch、REPL）：支持 wait_for 文本/正则或 `port:NNNN` 端口就绪探测，退出时整树无残留清理。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["start", "read", "write", "kill", "list"] },
                    "session_id": { "type": "string", "description": "read/write/kill 目标会话 ID" },
                    "command": { "type": "string", "description": "start 时要启动的命令" },
                    "cwd": { "type": "string", "description": "start 时的工作目录" },
                    "input": { "type": "string", "description": "write 时写入 stdin 的内容（如需回车请附带 \\n）" },
                    "wait_for": { "type": "string", "description": "start 时等待就绪的子串/正则或 `port:5173`" },
                    "wait_timeout_ms": { "type": "integer", "description": "wait_for 超时时间（默认 10000ms）" },
                    "full": { "type": "boolean", "description": "read 时为 true 读取缓冲区全量历史，否则仅读增量输出" }
                },
                "required": ["action"]
            }
        }
    ])
}
