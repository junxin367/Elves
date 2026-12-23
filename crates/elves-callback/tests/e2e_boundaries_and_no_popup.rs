//! `elves-callback` 端到端测试：PE GUI 子系统无弹窗、TUI `statusLine` 回调、受管钩子、拒绝其他参数与诊断日志追溯。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};

fn elves_callback_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_elves-callback"))
}

fn run_managed_hook(hook_name: &str, log_path: &Path, input: &[u8]) -> Output {
    let mut child = elves_core::process::hidden_command(elves_callback_bin())
        .args(["--managed-hook", hook_name])
        .env("ELVES_CALLBACK_LOG_PATH", log_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    child.wait_with_output().unwrap()
}

#[cfg(windows)]
#[test]
fn binary_is_compiled_with_windows_gui_subsystem_zero_console_allocation() {
    let bytes = std::fs::read(elves_callback_bin()).expect("read elves-callback.exe");
    assert!(bytes.len() > 0x100 && &bytes[0..2] == b"MZ");
    let pe_offset = u32::from_le_bytes(bytes[0x3c..0x40].try_into().unwrap()) as usize;
    assert_eq!(&bytes[pe_offset..pe_offset + 4], b"PE\0\0");
    let opt_header_offset = pe_offset + 4 + 20;
    let subsystem = u16::from_le_bytes(
        bytes[opt_header_offset + 68..opt_header_offset + 70]
            .try_into()
            .unwrap(),
    );
    assert_eq!(
        subsystem, 2,
        "elves-callback.exe 必须编译为 IMAGE_SUBSYSTEM_WINDOWS_GUI (2)，实际={subsystem}"
    );
}

#[test]
fn e2e_statusline_sink_managed_hook_and_diagnostic_logs_handle_all_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("harness-callback.log");
    let quota_file = dir.path().join("quota-out.json");

    // 1. --agy-statusline-sink quota 真实子进程端到端执行
    let mut sink_child = elves_core::process::hidden_command(elves_callback_bin())
        .args(["--agy-statusline-sink", "quota"])
        .env("ELVES_AGY_QUOTA_STATUS", &quota_file)
        .env("ELVES_CALLBACK_LOG_PATH", &log_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn statusline sink");
    sink_child
        .stdin
        .take()
        .unwrap()
        .write_all(br#"{"quota":"ok"}"#)
        .unwrap();
    let sink_out = sink_child.wait_with_output().unwrap();
    assert!(sink_out.status.success());
    assert_eq!(sink_out.stdout, b"elves-quota");
    assert_eq!(
        std::fs::read_to_string(&quota_file).unwrap(),
        r#"{"quota":"ok"}"#
    );

    // 2. --agy-statusline-sink 非法模式记录错误日志且不泄露环境变量敏感值
    let bad_sink = elves_core::process::hidden_command(elves_callback_bin())
        .args([
            "--agy-statusline-sink",
            "invalid_mode --token=NEVER_LOG_ME_555",
        ])
        .env("ELVES_CALLBACK_LOG_PATH", &log_path)
        .output()
        .unwrap();
    assert!(!bad_sink.status.success());

    // 3. --managed-hook 真实子进程评估与损坏输入安全放行 + 诊断日志落盘
    let hook_out = run_managed_hook(
        "elves-antigravity-cmd-timeout",
        &log_path,
        br#"{"hookEventName":"PreToolUse","toolCall":{"name":"run_command","args":{"CommandLine":"cargo check"}}}"#,
    );
    assert!(hook_out.status.success());
    assert!(String::from_utf8_lossy(&hook_out.stdout).contains("NotificationTimeoutSeconds"));

    let bad_hook_out = run_managed_hook(
        "elves-antigravity-cmd-timeout",
        &log_path,
        b"{broken json --api-key=NEVER_LOG_ME_555",
    );
    assert!(bad_hook_out.status.success());
    assert_eq!(bad_hook_out.stdout, b"{}");

    // 4. 用户要求（2026-12-23）：只供 Harness 内部回调使用，执行命令、MCP 等其他参数一律拒绝。
    for args in [&["run", "echo --token=NEVER_LOG_ME_555"][..], &["mcp"]] {
        let rejected = elves_core::process::hidden_command(elves_callback_bin())
            .args(args)
            .env("ELVES_CALLBACK_LOG_PATH", &log_path)
            .output()
            .unwrap();
        assert_eq!(rejected.status.code(), Some(2), "应拒绝参数 {args:?}");
        assert!(rejected.stdout.is_empty());
    }

    let logs = std::fs::read_to_string(&log_path).unwrap();
    assert!(logs.contains("elves_callback.statusline_sink_error"));
    assert!(logs.contains("managed_hook.fallback_allow"));
    assert!(logs.contains("elves_callback.invalid_invocation"));
    assert!(
        !logs.contains("NEVER_LOG_ME_555"),
        "诊断日志严禁泄露敏感参数或原始 stdin 正文: {logs}"
    );
    assert!(Path::new(&log_path).is_file());
}
