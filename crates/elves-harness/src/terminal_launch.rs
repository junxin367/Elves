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
use crate::desktop_launch::ForegroundPolicy;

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
