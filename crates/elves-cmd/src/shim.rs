//! 零弹窗 `cmd.exe` GUI 子系统垫片模式（`<state_dir>/bin/win-hidden-cmd/cmd.exe` 或 `elves-cmd --cmd-shim`）。
//!
//! 根因与设计依据（修复 Antigravity `c75adb36-e198-4126-aba6-2e3f73649742` 会话发现的钩子弹窗）：
//! 1. `agy.exe` 内部 `hookexec.newShellCommand` 固定调用 `os/exec.CommandContext(ctx, "cmd", "/s", "/c", ...)`，
//!    且未传 `CREATE_NO_WINDOW`；在无控制台 GUI 宿主下直接命中 `System32\cmd.exe`（CONSOLE 子系统）必然分配控制台窗口；
//! 2. `elves-cmd.exe` 编译为 `windows_subsystem = "windows"`（PE Subsystem = 2 GUI），拷贝/硬链接为进程级
//!    `<state_dir>/bin/win-hidden-cmd/cmd.exe` 后置于 `PATH` 首项：Windows 加载器启动 GUI 子系统程序时**绝不分配控制台窗口**；
//! 3. 本模块直接读取 `GetCommandLineW()` 原始宽字符命令行，无损剥离 `argv[0]`（及可选 `--cmd-shim`）后将原始参数尾部
//!    经 `hidden_command_raw_tail`（`CREATE_NO_WINDOW` + `raw_arg`）原样透传给 `%SystemRoot%\System32\cmd.exe`，
//!    100% 保留 `cmd /d /s /c ""带空格路径" "嵌套引号参数""` 的特殊引号语义，并内置防递归自调用熔断与异常日志。

use std::path::Path;
use std::process::Stdio;

use crate::diag::log_shim_error;

/// 判断当前进程是否以 `cmd[.exe]` 垫片身份或显式 `--cmd-shim` 参数启动。
pub fn is_cmd_shim_invocation() -> bool {
    let mut args = std::env::args_os();
    let first = args.next();
    if let Some(ref exe) = first
        && is_cmd_executable_name(Path::new(exe))
    {
        return true;
    }
    if let Ok(curr) = std::env::current_exe()
        && is_cmd_executable_name(&curr)
    {
        return true;
    }
    args.next()
        .and_then(|arg| arg.to_str().map(|s| s == "--cmd-shim"))
        .unwrap_or(false)
}

pub fn is_cmd_executable_name(path: &Path) -> bool {
    path.file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|stem| stem.eq_ignore_ascii_case("cmd"))
}

/// 从完整原始命令行中无损剥离 `argv[0]` 可执行路径（支持带空格、括号、中文的双引号路径）以及可选的 `--cmd-shim` 开关，
/// 原样返回后续参数尾部字符串，绝不重排或破坏 `cmd /s /c "..."` 的双引号层级。
pub fn strip_shim_prefix(raw_command_line: &str) -> &str {
    let trimmed = raw_command_line.trim_start_matches([' ', '\t']);
    let after_exe = if let Some(rest) = trimmed.strip_prefix('"') {
        match rest.find('"') {
            Some(end_quote) => &rest[end_quote + 1..],
            None => "",
        }
    } else {
        match trimmed.find([' ', '\t']) {
            Some(ws) => &trimmed[ws..],
            None => "",
        }
    };
    let tail = after_exe.trim_start_matches([' ', '\t']);
    if let Some(after_flag) = tail.strip_prefix("--cmd-shim") {
        if after_flag.is_empty() {
            return "";
        }
        if after_flag.starts_with([' ', '\t']) {
            return after_flag.trim_start_matches([' ', '\t']);
        }
    }
    tail
}

pub fn paths_refer_to_same_file(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => {
            if cfg!(windows) {
                ca.to_string_lossy()
                    .eq_ignore_ascii_case(&cb.to_string_lossy())
            } else {
                ca == cb
            }
        }
        _ => {
            if cfg!(windows) {
                a.to_string_lossy()
                    .eq_ignore_ascii_case(&b.to_string_lossy())
            } else {
                false
            }
        }
    }
}

#[cfg(windows)]
fn current_raw_command_line() -> String {
    use windows::Win32::System::Environment::GetCommandLineW;
    // SAFETY: GetCommandLineW 返回当前进程生命周期内只读有效的以 NUL 结尾 UTF-16 指针。
    unsafe {
        let ptr = GetCommandLineW();
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *ptr.0.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr.0, len);
        String::from_utf16_lossy(slice)
    }
}

#[cfg(not(windows))]
fn current_raw_command_line() -> String {
    std::env::args().collect::<Vec<_>>().join(" ")
}

/// 同步极速执行无窗口 `cmd.exe` 垫片转发（不初始化 Tokio 运行时，冷启动开销 `< 2ms`）。
pub fn run_hidden_cmd_shim() -> i32 {
    let real_cmd = elves_core::tool_runtime::system_real_cmd_exe();
    if !real_cmd.is_file() {
        log_shim_error("missing_system_cmd", &real_cmd.to_string_lossy());
        return 1;
    }
    if let Ok(self_exe) = std::env::current_exe()
        && paths_refer_to_same_file(&self_exe, &real_cmd)
    {
        log_shim_error(
            "anti_recursion_blocked",
            &format!("self={} target={}", self_exe.display(), real_cmd.display()),
        );
        return 1;
    }

    let raw_line = current_raw_command_line();
    let raw_tail = strip_shim_prefix(&raw_line);
    if raw_tail.trim().is_empty() {
        // 安全兜底：禁止无参交互式死挂，记录日志后干净返回 0。
        log_shim_error("empty_interactive_cmd_blocked", "invoked_without_arguments");
        return 0;
    }

    let mut command = elves_core::process::hidden_command_raw_tail(&real_cmd, raw_tail);
    command
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    match command.spawn() {
        Ok(mut child) => match child.wait() {
            Ok(status) => status.code().unwrap_or(1),
            Err(err) => {
                log_shim_error("wait_failed", &err.to_string());
                1
            }
        },
        Err(err) => {
            log_shim_error("spawn_failed", &err.to_string());
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_shim_prefix_preserves_complex_nested_quotes_and_special_paths() {
        // 1. 含空格、括号与中文目录的双引号 argv[0] + cmd /d /s /c 嵌套双引号
        let raw = r#""C:\Users\开发者\Program Files (x86)\Elves\bin\win-hidden-cmd\cmd.exe" /d /s /c ""C:\My Hooks\run hook.cmd" --msg="hello \"world\"" && exit 0""#;
        assert_eq!(
            strip_shim_prefix(raw),
            r#"/d /s /c ""C:\My Hooks\run hook.cmd" --msg="hello \"world\"" && exit 0""#
        );

        // 2. 无引号短命令名 cmd
        assert_eq!(
            strip_shim_prefix(r#"cmd /s /c "echo 123""#),
            r#"/s /c "echo 123""#
        );

        // 3. 显式 --cmd-shim 标志剥离，但不误伤 --cmd-shim-other
        assert_eq!(
            strip_shim_prefix(r#""E:\bin\elves-cmd.exe"   --cmd-shim   /c echo ok"#),
            "/c echo ok"
        );
        assert_eq!(
            strip_shim_prefix(r#""E:\bin\cmd.exe" --cmd-shim-other"#),
            "--cmd-shim-other"
        );

        // 4. 空参数边界
        assert_eq!(strip_shim_prefix(r#""C:\bin\cmd.exe"   "#), "");
        assert_eq!(
            strip_shim_prefix(r#""C:\bin\elves-cmd.exe" --cmd-shim"#),
            ""
        );
    }

    #[test]
    fn executable_name_and_anti_recursion_checks_cover_boundaries() {
        assert!(is_cmd_executable_name(Path::new(r"C:\tmp\cmd.exe")));
        assert!(is_cmd_executable_name(Path::new(r"C:\tmp\CMD.EXE")));
        assert!(is_cmd_executable_name(Path::new("cmd")));
        assert!(!is_cmd_executable_name(Path::new(r"C:\tmp\elves-cmd.exe")));

        let temp = tempfile::tempdir().expect("tempdir");
        let f1 = temp.path().join("SameFile.exe");
        std::fs::write(&f1, b"stub").expect("write");
        assert!(paths_refer_to_same_file(
            &f1,
            &temp.path().join("samefile.EXE")
        ));
    }
}
