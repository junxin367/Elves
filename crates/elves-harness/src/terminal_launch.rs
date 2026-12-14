//! Windows 终端启动共享辅助层（供 `open_in/windows.rs` 与 `instance_settings_api.rs` 共用）。
//!
//! 收敛边界：
//! - 统一 `wt.exe` / `cmd.exe` / `wsl.exe` 探测顺序与 `wt.exe -w new new-tab ...` 参数封装；
//! - 统一终端窗口归属进程名与前台激活策略（`StrictNewTitled` / `FreshOnly`）；
//! - 统一 WSL `/bin/bash -l` 零双引号命令封装，规避 `wt.exe` 二次重拼子命令行时未转义内嵌双引号 `"` 导致的拆词/截断；
//! - 统一复用 `agy_update::AGY_DISABLE_AUTO_UPDATE_ENV/VALUE` 常量，防止手写环境变量漂移。

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::antigravity::agy_update::{AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE};
use crate::desktop_launch::{ForegroundPolicy, LaunchAction, LaunchRequest};

/// 零双引号 Bash `exec "$@"` 封装：经 `wt.exe` 重拼命令行传给 `wsl.exe` 时不会丢失引号保护。
pub(crate) const BASH_EXEC_ARGS_ZERO_DQ: &str = r"eval $'exec \x22$@\x22'";

/// 零双引号 Bash `"$@"` 封装：保留后续退出码捕获与收尾语句，且不污染 `IFS` / `set -f`。
pub(crate) const BASH_RUN_ARGS_ZERO_DQ: &str = r"eval $'\x22$@\x22'";

/// WSL `/bin/bash` 登录环境启动方式。
pub(crate) enum WslBashInvocation<'a> {
    /// 经临时 LF `.sh` 脚本文件执行（`/bin/bash -l -- <script> <exe> <args...>`），参数零内联引号与分号。
    ScriptFile(&'a str),
    /// 经内联 `-lc` 执行（`/bin/bash -lc <script> -- <exe> <args...>`），调用方须确保脚本不含双引号 `"`。
    InlineCommand(&'a str),
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        let candidate = dir.join(name);
        if candidate.is_absolute()
            && candidate
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
            && candidate.is_file()
        {
            return Some(candidate);
        }
    }
    None
}

/// 定位 Windows Terminal（优先 `PATH` 中的 `wt.exe`，回退 `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe`）。
pub(crate) fn find_windows_terminal() -> Option<PathBuf> {
    find_in_path("wt.exe").or_else(|| {
        let base = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
        let candidate = base.join(r"Microsoft\WindowsApps\wt.exe");
        (candidate.is_absolute() && candidate.is_file()).then_some(candidate)
    })
}

/// 定位 `cmd.exe`（优先 `%ComSpec%`，回退 `%WINDIR%\System32\cmd.exe`）。
pub(crate) fn windows_cmd_exe() -> PathBuf {
    std::env::var_os("ComSpec")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
        .or_else(|| {
            std::env::var_os("WINDIR").map(|base| PathBuf::from(base).join(r"System32\cmd.exe"))
        })
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32\cmd.exe"))
}

/// 定位 `wsl.exe`（优先 `PATH`，回退 `%WINDIR%\System32\wsl.exe`）。
pub(crate) fn windows_wsl_exe() -> PathBuf {
    find_in_path("wsl.exe")
        .or_else(|| {
            std::env::var_os("WINDIR")
                .map(|base| PathBuf::from(base).join(r"System32\wsl.exe"))
                .filter(|path| path.is_file())
        })
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32\wsl.exe"))
}

/// 构造 `wt.exe` 新建终端窗口标签页的参数前缀（含目标可执行文件）。
pub(crate) fn wt_new_tab_prefix(
    working_dir: &Path,
    title: &str,
    direct_program: &Path,
) -> Vec<OsString> {
    let working_dir_display = elves_core::strip_verbatim_prefix(working_dir, false)
        .to_string_lossy()
        .into_owned();
    let mut args: Vec<OsString> = [
        "-w",
        "new",
        "new-tab",
        "-d",
        working_dir_display.as_str(),
        "--title",
        title,
        "--suppressApplicationTitle",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    args.push(direct_program.as_os_str().to_os_string());
    args
}

/// 终端类入口的额外前台窗口归属进程列表。
pub(crate) fn terminal_owner_exe_names(terminal: Option<&Path>) -> Vec<String> {
    if terminal.is_some() {
        vec!["WindowsTerminal.exe".into()]
    } else {
        vec![
            "WindowsTerminal.exe".into(),
            "OpenConsole.exe".into(),
            "conhost.exe".into(),
        ]
    }
}

/// 终端类入口的前台窗口激活策略：经 `wt.exe` 启动严格按新窗口+标题匹配，直启控制台仅匹配本次新窗口。
pub(crate) fn terminal_foreground_policy(terminal: Option<&Path>) -> ForegroundPolicy {
    if terminal.is_some() {
        ForegroundPolicy::StrictNewTitled
    } else {
        ForegroundPolicy::FreshOnly
    }
}

/// 构造 WSL CLI 直接替换执行的零双引号 Bash `-lc` 脚本；Antigravity 入口同步注入禁自更新环境变量。
pub(crate) fn wsl_bash_exec_script(disable_agy_auto_update: bool) -> String {
    if disable_agy_auto_update {
        format!(
            "export {AGY_DISABLE_AUTO_UPDATE_ENV}={AGY_DISABLE_AUTO_UPDATE_VALUE}; {BASH_EXEC_ARGS_ZERO_DQ}"
        )
    } else {
        BASH_EXEC_ARGS_ZERO_DQ.to_owned()
    }
}

/// 构造经 WSL `/bin/bash -l` 继承目标发行版登录环境与有效时区的参数序列。
pub(crate) fn build_wsl_login_exec_args<S: AsRef<str>>(
    distribution: &str,
    user: &str,
    linux_cwd: &str,
    invocation: WslBashInvocation<'_>,
    executable: &str,
    extra_args: &[S],
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        OsString::from("--distribution"),
        OsString::from(distribution),
    ];
    if !user.is_empty() {
        args.push(OsString::from("--user"));
        args.push(OsString::from(user));
    }
    args.push(OsString::from("--cd"));
    args.push(OsString::from(linux_cwd));
    args.push(OsString::from("--exec"));
    args.push(OsString::from("/bin/bash"));
    match invocation {
        WslBashInvocation::ScriptFile(script_path) => {
            args.push(OsString::from("-l"));
            args.push(OsString::from("--"));
            args.push(OsString::from(script_path));
        }
        WslBashInvocation::InlineCommand(script) => {
            args.push(OsString::from("-lc"));
            args.push(OsString::from(script));
            args.push(OsString::from("--"));
        }
    }
    args.push(OsString::from(executable));
    args.extend(extra_args.iter().map(|arg| OsString::from(arg.as_ref())));
    args
}

/// 检查文本是否包含 Windows `cmd.exe`（及可选 POSIX Shell）不安全字符或控制字符。
/// - `block_posix_shell == false`：拦截 `cmd.exe` 元字符与控制字符，允许合法 Windows 可执行路径中的 `'`、`$`、`` ` ``、`;`；
/// - `block_posix_shell == true`：额外拦截 `'`、`$`、`` ` ``、`;`，供会同时嵌入 `.cmd` 与 WSL `.sh` 的信号/脚本路径使用。
pub(crate) fn has_unsafe_cmd_chars(text: &str, block_posix_shell: bool) -> bool {
    text.chars().any(|ch| {
        matches!(ch, '"' | '&' | '|' | '<' | '>' | '^' | '%' | '\r' | '\n')
            || (block_posix_shell && matches!(ch, '\'' | '$' | '`' | ';'))
            || ch.is_control()
    })
}

/// 校验并规范化用于 Windows `.cmd` / WSL `.sh` 的盘符绝对信号或脚本路径：
/// 先剥离 Windows Verbatim `\\?\` 前缀并强制要求盘符绝对路径（`X:\` 或 `X:/`），
/// 避免相对 `state_dir` 与 `local_home` 错位，或 `\\?\` / UNC 破坏 `cmd.exe /c` 与 WSL `/mnt/<drive>/` 转换。
pub(crate) fn safe_windows_shell_signal_path(path: &Path) -> Option<String> {
    let raw = elves_core::strip_verbatim_prefix(path, false)
        .to_string_lossy()
        .into_owned();
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
        || has_unsafe_cmd_chars(trimmed, true)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// 将校验通过的 Windows 盘符绝对路径转换为 WSL `/mnt/<drive>/...` 路径。
pub(crate) fn windows_path_to_wsl_mnt(path: &Path) -> Option<String> {
    let raw = safe_windows_shell_signal_path(path)?;
    let drive = (raw.as_bytes()[0] as char).to_ascii_lowercase();
    let rest = raw[3..].replace('\\', "/");
    Some(format!("/mnt/{drive}/{rest}"))
}

/// 校验并创建 Windows 终端信号/脚本目录：剥离 `\\?\` 前缀、按本机或 WSL 规则校验安全路径，
/// 并通过写入后删除 `.write-probe-<uuid>.tmp` 验证目录真实可写。
pub(crate) fn pick_windows_signal_dir(candidate: PathBuf, is_local: bool) -> Option<PathBuf> {
    let normalized = elves_core::strip_verbatim_prefix(&candidate, false);
    let probe = normalized.join(format!(".write-probe-{}.tmp", uuid::Uuid::new_v4()));
    let usable = if is_local {
        safe_windows_shell_signal_path(&probe).is_some()
    } else {
        windows_path_to_wsl_mnt(&probe).is_some()
    };
    if !usable {
        return None;
    }
    std::fs::create_dir_all(&normalized).ok()?;
    std::fs::write(&probe, b"").ok()?;
    let _ = std::fs::remove_file(&probe);
    Some(normalized)
}

/// Windows 可见终端的目标执行模式（供 `build_windows_terminal_launch_request` 统一包装本机/WSL 与 `wt.exe` 启动请求）。
pub(crate) enum WindowsTerminalTarget<'a> {
    /// 本机 Windows 临时批处理脚本（`.cmd`/`.bat`）：有 `wt.exe` 时走 `cmd.exe /c <batch>`，无 `wt.exe` 时直启批处理。
    LocalBatch(&'a Path),
    /// 本机 Windows 直接可执行命令（无临时批处理回退）：有 `wt.exe` 时走 `cmd.exe /c <exe> <args...>`，无 `wt.exe` 时直启。
    LocalDirect {
        executable: &'a str,
        args: &'a [&'a str],
    },
    /// WSL 登录终端：经 `wsl.exe` + `/bin/bash -l` 运行（参数由 `build_wsl_terminal_script_args` 生成）。
    Wsl { args: Vec<OsString> },
}

/// 统一组装 Windows 本机或 WSL 可见终端（可选经 `wt.exe` 新标签页包装）的 `LaunchRequest`。
pub(crate) fn build_windows_terminal_launch_request(
    target: WindowsTerminalTarget<'_>,
    current_dir: PathBuf,
    window_title: String,
    terminal: Option<&Path>,
) -> LaunchRequest {
    let (direct_program, args) = match target {
        WindowsTerminalTarget::LocalBatch(batch) => {
            if terminal.is_some() {
                (
                    windows_cmd_exe(),
                    vec![OsString::from("/c"), batch.as_os_str().to_os_string()],
                )
            } else {
                (batch.to_path_buf(), Vec::new())
            }
        }
        WindowsTerminalTarget::LocalDirect { executable, args } => {
            if terminal.is_some() {
                let mut cmd_args = Vec::with_capacity(args.len() + 2);
                cmd_args.push(OsString::from("/c"));
                cmd_args.push(OsString::from(executable));
                cmd_args.extend(args.iter().map(OsString::from));
                (windows_cmd_exe(), cmd_args)
            } else {
                (
                    PathBuf::from(executable),
                    args.iter().map(OsString::from).collect(),
                )
            }
        }
        WindowsTerminalTarget::Wsl { args } => (windows_wsl_exe(), args),
    };
    let (program, final_args) = if let Some(wt) = terminal {
        let mut wt_args = wt_new_tab_prefix(&current_dir, &window_title, &direct_program);
        wt_args.extend(args);
        (wt.to_path_buf(), wt_args)
    } else {
        (direct_program.clone(), args)
    };
    LaunchRequest {
        action: LaunchAction::Executable {
            program,
            args: final_args,
            current_dir: Some(current_dir),
            target_executable: Some(direct_program),
            additional_owner_exe_names: terminal_owner_exe_names(terminal),
            escape_wt_semicolon: terminal.is_some(),
            preserve_electron_isolation: true,
        },
        foreground_policy: terminal_foreground_policy(terminal),
        title_hint: Some(window_title),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_unsafe_cmd_chars_respects_posix_shell_flag() {
        let cases = [
            (r"C:\Program Files\App\agy.exe", false, false),
            (r"C:\Program Files\App\agy.exe", true, false),
            (r"C:\Users\O'Brien\a$b`c;d\agy.exe", false, false),
            (r"C:\Users\O'Brien\agy.exe", true, true),
            (r"C:\Users\a$b\agy.exe", true, true),
            (r"C:\Users\a`b\agy.exe", true, true),
            (r"C:\Users\a;b\agy.exe", true, true),
            (r#"C:\Users\a"b\agy.exe"#, false, true),
            (r"C:\Users\a&b\agy.exe", false, true),
            (r"C:\Users\a|b\agy.exe", false, true),
            (r"C:\Users\a<b\agy.exe", false, true),
            (r"C:\Users\a>b\agy.exe", false, true),
            (r"C:\Users\a^b\agy.exe", false, true),
            (r"C:\Users\a%b\agy.exe", false, true),
            ("C:\\Users\\a\nb\\agy.exe", false, true),
            ("C:\\Users\\a\rb\\agy.exe", false, true),
            ("C:\\Users\\a\x07b\\agy.exe", false, true),
            ("C:\\Users\\a\tb\\agy.exe", true, true),
        ];
        for (input, block_posix, expected) in cases {
            assert_eq!(
                has_unsafe_cmd_chars(input, block_posix),
                expected,
                "input={input:?}, block_posix={block_posix}"
            );
        }
    }

    #[test]
    fn safe_windows_shell_signal_path_and_wsl_mnt_cases() {
        let cases = [
            (
                r"\\?\C:\Users\First Last\.elves\sig.done",
                Some(r"C:\Users\First Last\.elves\sig.done"),
                Some("/mnt/c/Users/First Last/.elves/sig.done"),
            ),
            (
                "  D:/dev/中文/sig.sh  ",
                Some("D:/dev/中文/sig.sh"),
                Some("/mnt/d/dev/中文/sig.sh"),
            ),
            (r"\\server\share\sig.done", None, None),
            (r"relative\sig.done", None, None),
            (r"1:\bad\sig.done", None, None),
            (r"C:\Users\bad'name\sig.sh", None, None),
            ("C:\\Users\\ctrl\x1f\\sig.sh", None, None),
        ];
        for (raw, expected_safe, expected_mnt) in cases {
            let path = Path::new(raw);
            assert_eq!(
                safe_windows_shell_signal_path(path).as_deref(),
                expected_safe,
                "safe_windows_shell_signal_path({raw:?})"
            );
            assert_eq!(
                windows_path_to_wsl_mnt(path).as_deref(),
                expected_mnt,
                "windows_path_to_wsl_mnt({raw:?})"
            );
        }
    }

    #[test]
    fn pick_windows_signal_dir_validates_and_cleans_probe() {
        let temp = tempfile::tempdir().unwrap();
        let cases = [
            (temp.path().join("local-signals"), true, true),
            (temp.path().join("wsl-signals"), false, true),
            (temp.path().join("bad'dir"), true, false),
            (temp.path().join("bad;dir"), false, false),
            (PathBuf::from(r"relative\signals"), true, false),
            (PathBuf::from(r"\\server\share\signals"), false, false),
        ];
        for (candidate, is_local, expect_some) in cases {
            let picked = pick_windows_signal_dir(candidate.clone(), is_local);
            assert_eq!(
                picked.is_some(),
                expect_some,
                "candidate={candidate:?}, is_local={is_local}"
            );
            if let Some(dir) = picked {
                assert!(dir.is_dir());
                assert!(
                    std::fs::read_dir(&dir).unwrap().next().is_none(),
                    "probe file must be cleaned up"
                );
            }
        }
    }

    #[test]
    fn build_windows_terminal_launch_request_modes() {
        let home = PathBuf::from(r"C:\Users\dev");
        let wt = Path::new(r"C:\Apps\wt.exe");
        let batch = Path::new(r"C:\Users\dev\.elves\run.cmd");
        let direct_args = ["login"];
        let wsl_args = vec![OsString::from("--distribution"), OsString::from("Ubuntu")];

        let cases = [
            (
                "local_batch_wt",
                WindowsTerminalTarget::LocalBatch(batch),
                Some(wt),
                wt.to_path_buf(),
                windows_cmd_exe(),
                ForegroundPolicy::StrictNewTitled,
                true,
            ),
            (
                "local_batch_direct",
                WindowsTerminalTarget::LocalBatch(batch),
                None,
                batch.to_path_buf(),
                batch.to_path_buf(),
                ForegroundPolicy::FreshOnly,
                false,
            ),
            (
                "local_direct_wt",
                WindowsTerminalTarget::LocalDirect {
                    executable: r"C:\Apps\codex.cmd",
                    args: &direct_args,
                },
                Some(wt),
                wt.to_path_buf(),
                windows_cmd_exe(),
                ForegroundPolicy::StrictNewTitled,
                true,
            ),
            (
                "local_direct_no_wt",
                WindowsTerminalTarget::LocalDirect {
                    executable: r"C:\Apps\codex.cmd",
                    args: &direct_args,
                },
                None,
                PathBuf::from(r"C:\Apps\codex.cmd"),
                PathBuf::from(r"C:\Apps\codex.cmd"),
                ForegroundPolicy::FreshOnly,
                false,
            ),
            (
                "wsl_wt",
                WindowsTerminalTarget::Wsl {
                    args: wsl_args.clone(),
                },
                Some(wt),
                wt.to_path_buf(),
                windows_wsl_exe(),
                ForegroundPolicy::StrictNewTitled,
                true,
            ),
            (
                "wsl_no_wt",
                WindowsTerminalTarget::Wsl { args: wsl_args },
                None,
                windows_wsl_exe(),
                windows_wsl_exe(),
                ForegroundPolicy::FreshOnly,
                false,
            ),
        ];

        for (
            name,
            target,
            terminal,
            expected_program,
            expected_target_exe,
            expected_policy,
            expected_escape,
        ) in cases
        {
            let req = build_windows_terminal_launch_request(
                target,
                home.clone(),
                "Title".to_owned(),
                terminal,
            );
            assert_eq!(req.foreground_policy, expected_policy, "{name}");
            assert_eq!(req.title_hint.as_deref(), Some("Title"), "{name}");
            let LaunchAction::Executable {
                program,
                current_dir,
                target_executable,
                additional_owner_exe_names,
                escape_wt_semicolon,
                preserve_electron_isolation,
                ..
            } = req.action
            else {
                panic!("expected Executable action for {name}");
            };
            assert_eq!(program, expected_program, "{name}");
            assert_eq!(current_dir.as_deref(), Some(home.as_path()), "{name}");
            assert_eq!(target_executable, Some(expected_target_exe), "{name}");
            assert_eq!(
                additional_owner_exe_names,
                terminal_owner_exe_names(terminal),
                "{name}"
            );
            assert_eq!(escape_wt_semicolon, expected_escape, "{name}");
            assert!(preserve_electron_isolation, "{name}");
        }
    }
}
