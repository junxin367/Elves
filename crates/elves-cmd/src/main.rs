//! `elves-cmd`：Elves 自研极简无窗口高速命令引擎与 `cmd.exe` 零弹窗 GUI 子系统垫片。
//!
//! 关键特性：
//! 1. `#![cfg_attr(windows, windows_subsystem = "windows")]`（PE Subsystem = 2 GUI），零 Tauri/WebView2 依赖：
//!    即使被无控制台外部进程或 `agy.exe` 钩子以 `CreationFlags = 0` 直接拉起，操作系统也**绝不分配控制台弹窗**；
//! 2. 当文件名为 `cmd.exe`（位于进程级 `<state_dir>/bin/win-hidden-cmd/`）或首参为 `--cmd-shim` 时，
//!    不启动 Tokio 运行时，直接走 `< 2ms` 原生宽字符命令行透传垫片；
//! 3. `elves-cmd mcp` 提供常驻进程内 `rg`/`fd`/`slice`/`outline`/`head`/`tail`/`wc`/`jq` 内存缓存快路径、
//!    150ms 孤儿管道快速截断、`< 8.8 KB` 结构化行号蒸馏、`run_batch` 并发批处理与 `session` 就绪探测。
#![cfg_attr(windows, windows_subsystem = "windows")]

pub mod builtins;
pub mod cache;
pub mod diag;
pub mod distill;
pub mod mcp;
pub mod runner;
pub mod session;
pub mod shim;

use std::io::Write;

use runner::{CommandRunner, RunRequest};

fn main() {
    if shim::is_cmd_shim_invocation() {
        std::process::exit(shim::run_hidden_cmd_shim());
    }
    let code = run_cli_entrypoint();
    std::process::exit(code);
}

fn run_cli_entrypoint() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let first = args.first().map(String::as_str).unwrap_or("mcp");

    match first {
        "--version" | "-V" => {
            let _ = writeln!(std::io::stdout(), "elves-cmd {}", env!("CARGO_PKG_VERSION"));
            0
        }
        "--help" | "-h" | "help" => {
            print_usage();
            0
        }
        "mcp" => {
            let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .enable_all()
                .build()
            else {
                diag::log_cmd_error("runtime_init", "mcp", "初始化 Tokio 运行时失败", 0);
                return 1;
            };
            rt.block_on(mcp::serve_mcp_stdio())
        }
        "run" => run_oneshot_cli(&args[1..]),
        "batch" => run_batch_cli(&args[1..]),
        other => {
            diag::log_cmd_error(
                "unknown_subcommand",
                other,
                &format!("未知子命令：{other}"),
                0,
            );
            let _ = writeln!(
                std::io::stderr(),
                "未知子命令 `{other}`，请使用 `elves-cmd --help` 查看用法。"
            );
            2
        }
    }
}

fn run_oneshot_cli(args: &[String]) -> i32 {
    let mut cwd: Option<String> = None;
    let mut timeout_ms: Option<u64> = None;
    let mut raw = false;
    let mut json_out = false;
    let mut cmd_parts = Vec::new();

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--cwd" => {
                i += 1;
                cwd = args.get(i).cloned();
            }
            "--timeout-ms" => {
                i += 1;
                timeout_ms = args.get(i).and_then(|v| v.parse::<u64>().ok());
            }
            "--raw" => raw = true,
            "--json" => json_out = true,
            "--" => {
                cmd_parts.extend_from_slice(&args[i + 1..]);
                break;
            }
            _ => {
                cmd_parts.extend_from_slice(&args[i..]);
                break;
            }
        }
        i += 1;
    }

    let command = cmd_parts.join(" ");
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return 1;
    };
    let runner = CommandRunner::new();
    let res = rt.block_on(runner.run(RunRequest {
        command,
        cwd,
        timeout_ms,
        raw,
        stdin: None,
        kill_tree_on_exit: false,
    }));

    if json_out {
        if let Ok(s) = serde_json::to_string(&res) {
            let _ = writeln!(std::io::stdout(), "{s}");
        }
    } else if !res.aggregated_output.is_empty() {
        let _ = write!(std::io::stdout(), "{}", res.aggregated_output);
        if !res.aggregated_output.ends_with('\n') {
            let _ = writeln!(std::io::stdout());
        }
    }
    res.exit_code
}

fn run_batch_cli(args: &[String]) -> i32 {
    let raw_json = if let Some(first) = args.first() {
        first.clone()
    } else {
        let mut buf = String::new();
        if std::io::Read::read_to_string(&mut std::io::stdin(), &mut buf).is_err() {
            return 1;
        }
        buf
    };
    let Ok(items) = serde_json::from_str::<Vec<String>>(&raw_json) else {
        diag::log_cmd_error("batch_cli_parse", "batch", "batch 需要 JSON 字符串数组", 0);
        let _ = writeln!(std::io::stderr(), "batch 参数需为 JSON 命令字符串数组");
        return 2;
    };
    let requests: Vec<RunRequest> = items
        .into_iter()
        .map(|command| RunRequest {
            command,
            cwd: None,
            timeout_ms: None,
            raw: false,
            stdin: None,
            kill_tree_on_exit: false,
        })
        .collect();

    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
    else {
        return 1;
    };
    let runner = CommandRunner::new();
    match rt.block_on(runner.run_batch(requests, None)) {
        Ok(results) => {
            let any_fail = results.iter().any(|r| r.exit_code != 0);
            if let Ok(s) = serde_json::to_string(&results) {
                let _ = writeln!(std::io::stdout(), "{s}");
            }
            if any_fail { 1 } else { 0 }
        }
        Err(msg) => {
            let _ = writeln!(std::io::stderr(), "{msg}");
            2
        }
    }
}

fn print_usage() {
    let _ = writeln!(
        std::io::stdout(),
        "elves-cmd {}\n用法：\n  elves-cmd mcp                           启动常驻 stdio MCP 命令加速服务\n  elves-cmd run [--cwd DIR] [--raw] CMD   单次高速执行命令\n  elves-cmd batch '[\"cmd1\",\"cmd2\"]'       有界并发批量执行命令\n  elves-cmd --cmd-shim /c ...             无窗口 cmd.exe 垫片透传模式",
        env!("CARGO_PKG_VERSION")
    );
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use serde_json::json;

    use crate::builtins::{BuiltinCommand, BuiltinOutcome, BuiltinRegistry};
    use crate::cache::FileReadCache;
    use crate::mcp::dispatch_rpc_message;
    use crate::runner::{CommandRunner, RunRequest};
    use crate::session::{SessionManager, SessionRequest};

    /// 自定义扩展示例命令：验证后续新增内建命令只需实现 `BuiltinCommand` 并注册即可无缝接管，且支持别名与自定义报错日志。
    struct CustomEchoExtBuiltin;

    impl BuiltinCommand for CustomEchoExtBuiltin {
        fn name(&self) -> &'static str {
            "hello-ext"
        }

        fn aliases(&self) -> &'static [&'static str] {
            &["hext"]
        }

        fn execute(&self, args: &[String], _cwd: &Path, _cache: &FileReadCache) -> BuiltinOutcome {
            if args.first().map(String::as_str) == Some("--fail") {
                return BuiltinOutcome::Error {
                    exit_code: 9,
                    message: "扩展命令主动报错用于日志追溯测试".to_owned(),
                };
            }
            if args.first().map(String::as_str) == Some("--fallback") {
                return BuiltinOutcome::FallbackToShell("ext_requested_native_shell");
            }
            BuiltinOutcome::Handled {
                exit_code: 0,
                stdout: format!("EXT_OK:{}\n", args.join("|")),
                stderr: String::new(),
            }
        }
    }

    #[tokio::test]
    async fn builtin_commands_cover_special_paths_cache_distill_and_extensibility() {
        let temp = tempfile::tempdir().expect("tempdir");
        let log_file = temp.path().join("elves-cmd-test.log");
        // SAFETY: 单测进程内隔离设置诊断日志路径以便校验错误与回退落盘。
        unsafe {
            std::env::set_var("ELVES_CMD_LOG_PATH", &log_file);
        }

        // 构造含中文、空格与括号的边界目录与源码/JSON 文件
        let weird_dir = temp.path().join("目录 (Special Path) 测试");
        std::fs::create_dir_all(&weird_dir).expect("mkdir");
        let rs_file = weird_dir.join("demo_mod.rs");
        std::fs::write(
            &rs_file,
            "pub struct FastEngine {\n    pub count: usize,\n}\n\npub async fn execute_task(token_val: &str) -> bool {\n    !token_val.is_empty()\n}\n",
        )
        .expect("write rs");
        let json_file = weird_dir.join("config.json");
        std::fs::write(
            &json_file,
            r#"{"app":{"name":"elves","ports":[45221,46223]}}"#,
        )
        .expect("write json");

        let mut registry = BuiltinRegistry::with_defaults();
        registry.register(Arc::new(CustomEchoExtBuiltin));
        let runner = CommandRunner::with_registry(registry);
        let cwd_str = weird_dir.to_string_lossy().into_owned();

        // 1) 动态扩展命令主名、别名与错误日志落盘
        let r_ext = runner
            .run(RunRequest {
                command: r#"hext "参数 1" alpha"#.to_owned(),
                cwd: Some(cwd_str.clone()),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_eq!(r_ext.exit_code, 0);
        assert_eq!(r_ext.engine, "builtin");
        assert_eq!(r_ext.builtin_name, Some("hello-ext"));
        assert_eq!(r_ext.aggregated_output, "EXT_OK:参数 1|alpha\n");

        let r_ext_fail = runner
            .run(RunRequest {
                command: "hello-ext --fail --secret=DO_NOT_LEAK_777".to_owned(),
                cwd: Some(cwd_str.clone()),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_eq!(r_ext_fail.exit_code, 9);

        // 2) rg / fd / outline / slice / jq 全链路在特殊目录内零进程执行
        let r_rg = runner
            .run(RunRequest {
                command: "rg -n execute_task".to_owned(),
                cwd: Some(cwd_str.clone()),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_eq!(r_rg.exit_code, 0);
        assert_eq!(r_rg.engine, "builtin");
        assert!(
            r_rg.aggregated_output
                .contains("5:pub async fn execute_task")
        );

        let r_outline = runner
            .run(RunRequest {
                command: "outline demo_mod.rs".to_owned(),
                cwd: Some(cwd_str.clone()),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_eq!(r_outline.exit_code, 0);
        assert!(
            r_outline
                .aggregated_output
                .contains("L0001: pub struct FastEngine")
        );
        assert!(
            r_outline
                .aggregated_output
                .contains("L0005: pub async fn execute_task")
        );

        let abs_slice_cmd = format!("slice \"{}\":1-3", rs_file.display());
        let r_slice = runner
            .run(RunRequest {
                command: abs_slice_cmd,
                cwd: Some(cwd_str.clone()),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_eq!(r_slice.exit_code, 0);
        assert!(
            r_slice
                .aggregated_output
                .contains("L0001: pub struct FastEngine")
        );

        let r_jq = runner
            .run(RunRequest {
                command: "jq -r .app.ports[1] config.json".to_owned(),
                cwd: Some(cwd_str.clone()),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_eq!(r_jq.exit_code, 0);
        assert_eq!(r_jq.aggregated_output.trim(), "46223");

        // 3) 复杂 Shell 管道与不支持参数自动回退原生 Shell，并留存 fallback 日志（且绝不泄露敏感参数）
        let r_pipe = runner
            .run(RunRequest {
                command: "echo alpha_pipe && echo beta_pipe".to_owned(),
                cwd: Some(cwd_str.clone()),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_eq!(r_pipe.exit_code, 0);
        assert_eq!(r_pipe.engine, "native");
        assert!(r_pipe.aggregated_output.contains("alpha_pipe"));
        assert!(r_pipe.aggregated_output.contains("beta_pipe"));

        let _ = runner
            .run(RunRequest {
                command: "hello-ext --fallback --token=TOP_SECRET_888".to_owned(),
                cwd: Some(cwd_str.clone()),
                timeout_ms: Some(3_000),
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;

        // 4) 非法工作目录与超时错误必须记录日志
        let r_bad_cwd = runner
            .run(RunRequest {
                command: "echo test".to_owned(),
                cwd: Some(
                    weird_dir
                        .join("not_exist_dir")
                        .to_string_lossy()
                        .into_owned(),
                ),
                timeout_ms: None,
                raw: false,
                stdin: None,
                kill_tree_on_exit: false,
            })
            .await;
        assert_ne!(r_bad_cwd.exit_code, 0);

        let logged = std::fs::read_to_string(&log_file).expect("读取诊断日志");
        assert!(
            logged.contains("elves_cmd.error"),
            "报错必须写入诊断日志: {logged}"
        );
        assert!(
            logged.contains("elves_cmd.builtin_fallback"),
            "回退必须写入诊断日志: {logged}"
        );
        assert!(
            !logged.contains("DO_NOT_LEAK_777") && !logged.contains("TOP_SECRET_888"),
            "诊断日志必须严格脱敏命令参数: {logged}"
        );
    }

    #[tokio::test]
    async fn mcp_run_batch_partial_failure_isolation_and_session_readiness_work_cleanly() {
        let runner = CommandRunner::new();
        let sessions = SessionManager::new();

        // 1) MCP run_batch：中间命令失败不阻断前后兄弟命令
        let batch_rpc = json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "run_batch",
                "arguments": {
                    "commands": [
                        "echo batch_one",
                        "exit 3",
                        "echo batch_three"
                    ],
                    "concurrency": 3
                }
            }
        });
        let resp = dispatch_rpc_message(&batch_rpc, &runner, &sessions)
            .await
            .expect("rpc response");
        assert_eq!(resp["result"]["isError"], true);
        let items = resp["result"]["structuredContent"]["results"]
            .as_array()
            .expect("results array");
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["exitCode"], 0);
        assert!(
            items[0]["aggregatedOutput"]
                .as_str()
                .unwrap()
                .contains("batch_one")
        );
        assert_eq!(items[1]["exitCode"], 3);
        assert_eq!(items[2]["exitCode"], 0);
        assert!(
            items[2]["aggregatedOutput"]
                .as_str()
                .unwrap()
                .contains("batch_three")
        );

        // 2) Session start + wait_for 文本就绪探测 + kill 整树清理
        let start_resp = sessions
            .handle(SessionRequest {
                action: "start".to_owned(),
                session_id: None,
                command: Some("echo SERVER_READY_991".to_owned()),
                cwd: None,
                input: None,
                wait_for: Some("SERVER_READY_991".to_owned()),
                wait_timeout_ms: Some(5_000),
                full: false,
            })
            .await
            .expect("session start");
        assert!(start_resp.ready, "wait_for 应立即捕获就绪文本");
        assert!(start_resp.output.contains("SERVER_READY_991"));
        let sid = start_resp.session_id.expect("session id");
        let kill_resp = sessions
            .handle(SessionRequest {
                action: "kill".to_owned(),
                session_id: Some(sid),
                command: None,
                cwd: None,
                input: None,
                wait_for: None,
                wait_timeout_ms: None,
                full: false,
            })
            .await
            .expect("session kill");
        assert!(!kill_resp.running);
    }
}
