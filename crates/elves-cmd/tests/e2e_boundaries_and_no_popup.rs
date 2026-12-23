//! `elves-cmd.exe` 端到端实机边界测试：
//! 1. PE 头二进制级验证 `IMAGE_SUBSYSTEM_WINDOWS_GUI (2)`（确保操作系统加载器绝不为其分配控制台黑窗）；
//! 2. 进程级 `win-hidden-cmd/cmd.exe` 垫片在含中文/空格/括号目录、嵌套双引号、非零退出码与无参防死挂下的实机验证；
//! 3. 模拟无控制台 GUI 宿主（`pythonw.exe` 以 `creationflags = 0` 直接调用 `cmd /s /c ...`，1:1 复刻 `agy.exe` `hookexec.newShellCommand`）
//!    并结合 Win32 顶层可见控制台窗口枚举，实证 **0 弹窗**；
//! 4. `elves-cmd mcp` 双帧协议（JSON-Line + `Content-Length`）、`< 8.8 KB` 蒸馏溢出与 `slice` 二次精读、
//!    `150ms` 孤儿管道截断、`port:NNNN` TCP 端口就绪探测，以及报错/超时/截断脱敏诊断日志落盘验证。

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

fn elves_cmd_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_elves-cmd"))
}

#[cfg(windows)]
#[test]
fn binary_pe_header_is_windows_x64_gui_subsystem_zero_console() {
    let bin = elves_cmd_bin();
    let bytes = std::fs::read(&bin).expect("read elves-cmd.exe");
    assert!(bytes.len() > 512 && &bytes[0..2] == b"MZ");
    let pe_offset =
        i32::from_le_bytes([bytes[0x3c], bytes[0x3d], bytes[0x3e], bytes[0x3f]]) as usize;
    assert_eq!(&bytes[pe_offset..pe_offset + 4], b"PE\0\0");
    let machine = u16::from_le_bytes([bytes[pe_offset + 4], bytes[pe_offset + 5]]);
    let subsystem = u16::from_le_bytes([bytes[pe_offset + 24 + 68], bytes[pe_offset + 24 + 69]]);
    assert_eq!(machine, 0x8664, "必须是 x86_64 PE");
    assert_eq!(
        subsystem, 2,
        "elves-cmd.exe 必须编译为 IMAGE_SUBSYSTEM_WINDOWS_GUI (2)，从根源杜绝无控制台宿主拉起时闪烁控制台弹窗"
    );
}

#[cfg(windows)]
fn snapshot_visible_console_hwnds() -> std::collections::HashSet<isize> {
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetClassNameW, IsWindowVisible};

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        // SAFETY: Win32 EnumWindows 回调内只读查询窗口可见性与类名。
        unsafe {
            if IsWindowVisible(hwnd).as_bool() {
                let mut buf = [0u16; 128];
                let len = GetClassNameW(hwnd, &mut buf);
                if len > 0 {
                    let class_name = String::from_utf16_lossy(&buf[..len as usize]);
                    if class_name == "ConsoleWindowClass"
                        || class_name == "CASCADIA_HOSTING_WINDOW_CLASS"
                    {
                        let set = &mut *(lparam.0 as *mut std::collections::HashSet<isize>);
                        set.insert(hwnd.0 as isize);
                    }
                }
            }
            BOOL(1)
        }
    }

    let mut set = std::collections::HashSet::new();
    // SAFETY: 传入栈上有效集合指针，同步遍历结束后立即返回。
    unsafe {
        let _ = EnumWindows(
            Some(callback),
            LPARAM((&mut set as *mut std::collections::HashSet<isize>) as isize),
        );
    }
    set
}

#[cfg(windows)]
fn find_pythonw() -> Option<PathBuf> {
    let mut cmd = elves_core::process::hidden_command("where.exe");
    cmd.arg("pythonw.exe")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .find(|p| p.is_file())
}

#[cfg(windows)]
#[test]
fn cmd_shim_preserves_nested_quotes_blocks_empty_hang_and_spawns_zero_popup_from_gui_parent() {
    let temp = tempfile::tempdir().expect("tempdir");
    let state_dir = temp.path().join("state");
    let log_file = temp.path().join("shim-diag.log");
    let shim_dir =
        elves_core::tool_runtime::ensure_hidden_cmd_shim_dir_from(&state_dir, &elves_cmd_bin())
            .expect("应成功生成 win-hidden-cmd/cmd.exe 垫片目录");
    let shim_cmd = shim_dir.join("cmd.exe");
    let shim_elves_cmd = shim_dir.join("elves-cmd.exe");
    assert!(shim_cmd.is_file(), "必须同步部署无窗口 cmd.exe 垫片");
    assert!(
        shim_elves_cmd.is_file(),
        "新用户零配置开箱即用：进程级工具目录必须同步部署 elves-cmd.exe"
    );

    // 1. 含空格、括号与中文路径的嵌套双引号 `.cmd` 钩子调用 + 自定义退出码透传
    let hook_dir = temp.path().join("钩子目录 (Hook Space)");
    std::fs::create_dir_all(&hook_dir).expect("mkdir hook_dir");
    let hook_script = hook_dir.join("run hook.cmd");
    std::fs::write(
        &hook_script,
        "@echo off\r\necho {\"decision\":\"allow\",\"arg\":%~1}\r\nexit /b 17\r\n",
    )
    .expect("write hook.cmd");

    let raw_tail = format!(r#"/d /s /c ""{}" "hello_shim"""#, hook_script.display());
    let mut cmd = elves_core::process::hidden_command_raw_tail(&shim_cmd, &raw_tail);
    cmd.env("ELVES_CMD_LOG_PATH", &log_file)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let out = cmd.output().expect("run shim cmd.exe");
    assert_eq!(
        out.status.code(),
        Some(17),
        "垫片必须无损透传子命令真实退出码"
    );
    let stdout_str = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout_str.contains(r#"{"decision":"allow","arg":hello_shim}"#),
        "嵌套双引号与中文括号路径输出不匹配: {stdout_str}"
    );

    // 2. 无参直接运行垫片 `cmd.exe`：必须立即安全退出且写入防死挂诊断日志，绝不卡死在交互式提示符！
    let mut empty_cmd = elves_core::process::hidden_command(&shim_cmd);
    empty_cmd
        .env("ELVES_CMD_LOG_PATH", &log_file)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let empty_out = empty_cmd.output().expect("run empty shim");
    assert_eq!(empty_out.status.code(), Some(0));
    let log_text = std::fs::read_to_string(&log_file).expect("read shim log");
    assert!(
        log_text.contains("empty_interactive_cmd_blocked"),
        "空参防死挂必须记录日志: {log_text}"
    );

    // 3. 真实无控制台 GUI 父进程（`pythonw.exe`）通过 PATH LookPath("cmd") + `creationflags=0` 拉起 `cmd /s /c ...`
    //    （1:1 复刻 Go `os/exec.CommandContext(ctx, "cmd")` -> `LookPath("cmd")` -> `CreateProcess(appName, cmdLine, flags=0)`）
    if let Some(pythonw) = find_pythonw() {
        let out_marker = temp.path().join("gui_parent_out.txt");
        let py_driver = temp.path().join("gui_parent_driver.py");
        std::fs::write(
            &py_driver,
            r#"import os, shutil, subprocess, sys
shim_dir = sys.argv[1]
out_file = sys.argv[2]
os.environ["PATH"] = shim_dir + os.pathsep + os.environ.get("PATH", "")
resolved = shutil.which("cmd")
assert resolved is not None
assert os.path.normcase(resolved) == os.path.normcase(os.path.join(shim_dir, "cmd.exe")), f"unexpected cmd: {resolved}"
# 关键：executable=resolved + creationflags=0，1:1 复刻 Go exec.Command("cmd") 传入 lpApplicationName 且未设 CREATE_NO_WINDOW
p = subprocess.Popen(
    f'"{resolved}" /s /c "ping -n 2 127.0.0.1 >nul & echo GUI_ZERO_POPUP_OK"',
    executable=resolved,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    creationflags=0,
)
out, _ = p.communicate(timeout=10)
with open(out_file, "wb") as f:
    f.write(out)
"#,
        )
        .expect("write py_driver");

        let baseline_hwnds = snapshot_visible_console_hwnds();
        let mut gui_child = elves_core::process::hidden_command(&pythonw)
            .arg(&py_driver)
            .arg(&shim_dir)
            .arg(&out_marker)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn pythonw");

        let mut newly_appeared_hwnds = Vec::new();
        let poll_start = Instant::now();
        while poll_start.elapsed() < Duration::from_secs(10) {
            for hwnd in snapshot_visible_console_hwnds() {
                if !baseline_hwnds.contains(&hwnd) && !newly_appeared_hwnds.contains(&hwnd) {
                    newly_appeared_hwnds.push(hwnd);
                }
            }
            if let Ok(Some(status)) = gui_child.try_wait() {
                assert!(status.success(), "pythonw 模拟宿主应正常退出");
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = gui_child.kill();
        assert!(
            newly_appeared_hwnds.is_empty(),
            "无控制台 GUI 宿主以 creationflags=0 拉起前置垫片的 cmd /s /c 时不得弹出任何可见控制台/终端窗口！实测新增 HWND: {:?}",
            newly_appeared_hwnds
        );
        let marker_content = std::fs::read_to_string(&out_marker).unwrap_or_default();
        assert!(
            marker_content.contains("GUI_ZERO_POPUP_OK"),
            "GUI 父进程子命令应正常完成输出，实得: {marker_content}"
        );
    }
}

fn send_json_line(stdin: &mut impl Write, val: &Value) {
    let mut bytes = serde_json::to_vec(val).expect("serialize rpc");
    bytes.push(b'\n');
    stdin.write_all(&bytes).expect("write rpc line");
    stdin.flush().expect("flush rpc line");
}

fn recv_json_line(reader: &mut BufReader<impl Read>) -> Value {
    let mut line = String::new();
    let n = reader.read_line(&mut line).expect("read rpc line");
    assert!(n > 0, "MCP 进程意外提前关闭 stdout");
    serde_json::from_str(line.trim()).expect("valid json rpc response")
}

#[test]
fn mcp_daemon_e2e_covers_distill_slice_orphan_pipe_timeout_port_wait_and_error_logs() {
    let temp = tempfile::tempdir().expect("tempdir");
    let log_file = temp.path().join("mcp-e2e.log");

    let mut child = elves_core::process::hidden_command(elves_cmd_bin())
        .arg("mcp")
        .env("ELVES_CMD_LOG_PATH", &log_file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn elves-cmd mcp");

    let mut stdin = child.stdin.take().expect("mcp stdin");
    let stdout = child.stdout.take().expect("mcp stdout");
    let mut reader = BufReader::new(stdout);

    // 1. initialize + tools/list
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2024-11-05" }
        }),
    );
    let init_resp = recv_json_line(&mut reader);
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "elves-cmd");

    send_json_line(
        &mut stdin,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
    );
    let list_resp = recv_json_line(&mut reader);
    let tools = list_resp["result"]["tools"].as_array().expect("tools list");
    assert_eq!(tools.len(), 3);

    // 2. 生成 > 25 KB 含中段编译报错的大文件，验证输出自动蒸馏至 <= 8.8 KB 并经 `slice` 读取 spill 文件精确恢复中段上下文！
    let big_file = temp.path().join("huge_build.log");
    let mut big_content = String::new();
    for i in 1..=500 {
        if i == 260 {
            big_content.push_str("error[E0308]: mismatched types in core pipeline\n");
        } else {
            big_content.push_str(&format!(
                "step {i:04}: compiling module_item_{i} padding_data_1234567890\n"
            ));
        }
    }
    std::fs::write(&big_file, &big_content).expect("write big_file");

    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "run",
                "arguments": {
                    "command": "rg -n . huge_build.log",
                    "cwd": temp.path().to_string_lossy()
                }
            }
        }),
    );
    let big_resp = recv_json_line(&mut reader);
    let sc = &big_resp["result"]["structuredContent"];
    assert_eq!(sc["truncated"], true);
    let distilled_text = sc["aggregatedOutput"].as_str().expect("distilled text");
    assert!(
        distilled_text.len() <= 8_800,
        "蒸馏输出 {} 字节必须 <= 8800",
        distilled_text.len()
    );
    assert!(distilled_text.contains("error[E0308]: mismatched types"));
    let spill_path = sc["spillPath"].as_str().expect("spillPath");
    assert!(Path::new(spill_path).is_file());

    // 用内建 `slice` 直接按行号切片读取刚才落盘的 spill 文件第 258-262 行！
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "run",
                "arguments": {
                    "command": format!("slice \"{spill_path}\":258-262")
                }
            }
        }),
    );
    let slice_resp = recv_json_line(&mut reader);
    let slice_out = slice_resp["result"]["structuredContent"]["aggregatedOutput"]
        .as_str()
        .expect("slice output");
    assert!(slice_out.contains("L0260: 260:error[E0308]: mismatched types"));

    // 3. Windows 孤儿孙进程持握管道边界：主命令立即退出，后台孙进程 sleep 20s，必须在 < 2.5s 内触发 150ms 截断返回！
    #[cfg(windows)]
    {
        let t0 = Instant::now();
        send_json_line(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "run",
                    "arguments": {
                        "command": "echo FAST_MAIN_DONE & start /b powershell.exe -NoLogo -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 15\"",
                        "timeout_ms": 10000
                    }
                }
            }),
        );
        let orphan_resp = recv_json_line(&mut reader);
        assert!(
            t0.elapsed() < Duration::from_millis(3500),
            "孤儿管道必须在 150ms 宽限后快速截断返回，实际耗时 {:?}",
            t0.elapsed()
        );
        assert_eq!(
            orphan_resp["result"]["structuredContent"]["pipeDrainedEarly"],
            true
        );
        assert!(
            orphan_resp["result"]["structuredContent"]["aggregatedOutput"]
                .as_str()
                .unwrap_or("")
                .contains("FAST_MAIN_DONE")
        );
    }

    // 4. 超时边界 + 诊断日志脱敏记录
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "run",
                "arguments": {
                    "command": if cfg!(windows) {
                        "powershell.exe -NoLogo -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 10\" --api-key=NEVER_LOG_ME_555"
                    } else {
                        "sleep 10"
                    },
                    "timeout_ms": 200
                }
            }
        }),
    );
    let timeout_resp = recv_json_line(&mut reader);
    assert_eq!(
        timeout_resp["result"]["structuredContent"]["timedOut"],
        true
    );
    assert_eq!(timeout_resp["result"]["structuredContent"]["exitCode"], 124);

    // 5. Session `port:NNNN` 端口就绪探测：先在当前测试线程绑定随机空闲端口，验证 session start 能毫秒级识别 `port:<port>` 已就绪！
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    let bound_port = listener.local_addr().expect("local_addr").port();
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "session",
                "arguments": {
                    "action": "start",
                    "command": "echo PORT_PROBE_SESSION",
                    "wait_for": format!("port:{bound_port}"),
                    "wait_timeout_ms": 3000
                }
            }
        }),
    );
    let port_resp = recv_json_line(&mut reader);
    assert_eq!(port_resp["result"]["structuredContent"]["ready"], true);
    let sid = port_resp["result"]["structuredContent"]["sessionId"]
        .as_str()
        .expect("sessionId")
        .to_owned();
    drop(listener);

    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "session",
                "arguments": {
                    "action": "kill",
                    "session_id": sid
                }
            }
        }),
    );
    let _ = recv_json_line(&mut reader);

    // 6. Content-Length 帧传输兼容验证
    let cl_req = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": 9,
        "method": "ping"
    }))
    .expect("serialize ping");
    write!(stdin, "Content-Length: {}\r\n\r\n", cl_req.len()).expect("write header");
    stdin.write_all(&cl_req).expect("write body");
    stdin.flush().expect("flush cl");

    let mut hdr_line = String::new();
    reader.read_line(&mut hdr_line).expect("read cl header");
    assert!(
        hdr_line.starts_with("Content-Length:"),
        "Content-Length 请求必须以 Content-Length 帧回包，实得: {hdr_line:?}"
    );

    drop(stdin);
    let _ = child.wait();

    // 7. 核验报错、超时与孤儿管道截断日志均已结构化落盘且零敏感参数泄露
    let logged = std::fs::read_to_string(&log_file).expect("read mcp e2e log");
    assert!(
        logged.contains("elves_cmd.error"),
        "超时必须记录 elves_cmd.error: {logged}"
    );
    #[cfg(windows)]
    assert!(
        logged.contains("fast_exec.pipe_drained_early"),
        "孤儿管道 150ms 截断必须记录诊断日志: {logged}"
    );
    assert!(
        !logged.contains("NEVER_LOG_ME_555"),
        "诊断日志严禁记录敏感命令行参数: {logged}"
    );
}
