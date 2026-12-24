//! macOS 本机工作区应用探测与受控打开实现。
//!
//! 全部外部进程调用统一经 `elves_core::process::hidden_command("/usr/bin/open")` 执行，
//! 不绕过命令策略门禁，也不直接触发任何 Codex App 桥接。

use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::process::Stdio;
#[cfg(target_os = "macos")]
use std::time::Instant;
use std::time::{Duration, SystemTime};

use super::{ApiError, CliSession, CliSessionLaunch};
#[cfg(target_os = "macos")]
use super::{Application, FileTarget};

const COMMAND_SCRIPT_STALE_TTL: Duration = Duration::from_secs(6 * 60 * 60);

fn macos_app_roots() -> Vec<PathBuf> {
    let mut roots = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join("Applications"));
    }
    roots
}

fn find_app_bundle_in_roots(roots: &[PathBuf], bundle_names: &[&str]) -> Option<PathBuf> {
    for root in roots {
        for bundle in bundle_names {
            let candidate = root.join(bundle);
            // macOS `.app` 是目录包（bundle），校验 `is_dir()` 避免误命中同名普通文件。
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_app_bundle(bundle_names: &[&str]) -> Option<PathBuf> {
    let roots = macos_app_roots();
    find_app_bundle_in_roots(&roots, bundle_names)
}

/// 根据目标 ID 与实际探测到的 `.app` 包名返回展示标签，避免探测到 `iTerm.app` 时误标为 `"Terminal"`。
pub(super) fn display_label(
    target: &str,
    executable: &Path,
    fallback: &'static str,
) -> &'static str {
    match target {
        "fileManager" => "Finder",
        "powershell" => {
            if executable
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("iTerm.app"))
            {
                "iTerm"
            } else {
                "Terminal"
            }
        }
        _ => fallback,
    }
}

#[allow(dead_code)]
pub(super) fn find_terminal_app() -> Option<PathBuf> {
    // macOS 上终端入口优先选用 iTerm，否则回退系统 Terminal.app。
    find_app_bundle(&["iTerm.app", "Terminal.app"])
}

#[allow(dead_code)]
pub(super) fn find_application(target: &str) -> Option<PathBuf> {
    match target {
        "fileManager" => Some(PathBuf::from("/System/Library/CoreServices/Finder.app")),
        "vscode" => find_app_bundle(&[
            "Visual Studio Code.app",
            "Visual Studio Code - Insiders.app",
        ]),
        "intellij" => find_app_bundle(&["IntelliJ IDEA.app", "IntelliJ IDEA CE.app"]),
        "sublimeText" => find_app_bundle(&["Sublime Text.app"]),
        "githubDesktop" => find_app_bundle(&["GitHub Desktop.app"]),
        "rider" => find_app_bundle(&["Rider.app"]),
        "winc" => find_app_bundle(&["Winc.app", "winc.app"]),
        "powershell" => find_terminal_app(),
        _ => None,
    }
}

/// POSIX shell 严格单引号转义，防止文件名、目录或 CLI 参数中的空白、引号、`$()` 与换行被 shell 解释。
pub(super) fn shell_single_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// 剥离窗口标题中的所有 ASCII 控制字符（含 ESC/BEL/换行），避免向终端注入任意 ANSI 控制序列。
pub(super) fn sanitize_terminal_title(title: &str) -> String {
    title
        .chars()
        .filter(|ch| !ch.is_control())
        .take(120)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// 清理超过 6 小时的临时 `.command` / `.done` / `.tmp` 引导和会话启动脚本。
pub(super) fn cleanup_stale_command_scripts(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|v| v.to_str()) else {
            continue;
        };
        let managed = name.starts_with("elves-cli-")
            || name.starts_with("elves-agy-onboarding-")
            || name.starts_with("agy-onboarding-")
            || name.starts_with("elves-login-")
            || (name.starts_with("agy-") && (name.ends_with(".done") || name.ends_with(".tmp")));
        if !managed {
            continue;
        }
        let stale = entry
            .metadata()
            .ok()
            .and_then(|meta| meta.modified().ok())
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= COMMAND_SCRIPT_STALE_TTL);
        if stale {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn ensure_valid_cli_text(value: &str, field: &str) -> Result<(), ApiError> {
    if value.is_empty() || value.contains('\0') {
        return Err(ApiError::new(400, format!("{field} 包含非法空字符")));
    }
    Ok(())
}

/// 渲染受控 macOS `.command` 脚本用于在 Terminal.app / iTerm.app 中恢复本机 CLI 会话。
///
/// 约束：
/// - macOS 绝不走 WSL 分支，收到 `CliSessionLaunch::Wsl` 立即拒绝；
/// - Antigravity CLI 必须设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（见 AGENTS.md 强约束）；
/// - 全部路径与参数统一经 `shell_single_quote` 转义，避免 AppleScript/eval 注入风险。
pub(super) fn render_session_cli_command_script(
    root: &Path,
    session: &CliSession,
) -> Result<String, ApiError> {
    let executable = match &session.launch {
        CliSessionLaunch::Local { executable } => executable,
        CliSessionLaunch::Wsl { .. } => {
            return Err(ApiError::new(400, "macOS 不支持启动 WSL 会话"));
        }
    };
    let root_text = root
        .to_str()
        .ok_or_else(|| ApiError::new(400, "工作区目录包含无效 UTF-8 路径"))?;
    let exe_text = executable
        .to_str()
        .ok_or_else(|| ApiError::new(400, "CLI 可执行路径包含无效 UTF-8"))?;
    ensure_valid_cli_text(root_text, "工作区目录")?;
    ensure_valid_cli_text(exe_text, "CLI 可执行路径")?;
    for arg in &session.arguments {
        if arg.contains('\0') {
            return Err(ApiError::new(400, "CLI 参数包含非法空字符"));
        }
    }
    let title = sanitize_terminal_title(&session.window_title);
    let mut script = String::from("#!/bin/zsh -l\nset -u\n");
    if !title.is_empty() {
        script.push_str(&format!(
            "printf '\\033]0;%s\\007' {}\n",
            shell_single_quote(&title)
        ));
    }
    if session.backend == "antigravity" {
        use crate::antigravity::agy_update::{
            AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE,
        };
        script.push_str(&format!(
            "export {AGY_DISABLE_AUTO_UPDATE_ENV}={}\n",
            shell_single_quote(AGY_DISABLE_AUTO_UPDATE_VALUE)
        ));
    }
    script.push_str(&format!(
        "cd -- {} || exit 1\n",
        shell_single_quote(root_text)
    ));
    script.push_str("exec ");
    script.push_str(&shell_single_quote(exe_text));
    for arg in &session.arguments {
        script.push(' ');
        script.push_str(&shell_single_quote(arg));
    }
    script.push('\n');
    Ok(script)
}

/// 渲染受控 macOS Antigravity 首次引导 `.command` 脚本（带 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 与退出信号）。
pub(super) fn render_agy_onboarding_command_script(
    executable: &str,
    home_dir: &Path,
    window_title: &str,
    signal_path: Option<&Path>,
) -> Result<String, ApiError> {
    use crate::antigravity::agy_update::{
        AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE,
    };
    let exe = executable.trim();
    if exe.is_empty() || exe.chars().any(|ch| ch.is_control()) {
        return Err(ApiError::new(
            409,
            "未检测到当前 Antigravity 实例的有效可执行文件",
        ));
    }
    let home_text = home_dir
        .to_str()
        .ok_or_else(|| ApiError::new(400, "主目录包含无效 UTF-8 路径"))?;
    ensure_valid_cli_text(home_text, "主目录")?;
    let title = sanitize_terminal_title(window_title);
    let mut script = String::from("#!/bin/zsh -l\nset -u\n");
    if !title.is_empty() {
        script.push_str(&format!(
            "printf '\\033]0;%s\\007' {}\n",
            shell_single_quote(&title)
        ));
    }
    script.push_str(&format!(
        "export {AGY_DISABLE_AUTO_UPDATE_ENV}={}\n",
        shell_single_quote(AGY_DISABLE_AUTO_UPDATE_VALUE)
    ));
    if let Some(sig) = signal_path
        && let Some(sig_text) = sig.to_str()
    {
        let quoted_sig = shell_single_quote(sig_text);
        script.push_str(&format!(
            "finish_onboarding() {{ : > {quoted_sig}; }}\ntrap finish_onboarding EXIT INT TERM HUP\n"
        ));
    }
    script.push_str(&format!(
        "cd -- {} || true\n",
        shell_single_quote(home_text)
    ));
    script.push_str(&format!("{}\n", shell_single_quote(exe)));
    script.push_str("echo ''\n");
    script.push_str("echo 'Antigravity CLI 已退出，可关闭此终端窗口并回到 Elves 重试。'\n");
    Ok(script)
}

pub(crate) struct MacosLoginScriptSpec<'a> {
    pub executable: &'a str,
    pub args: &'a [&'a str],
    pub home_dir: &'a Path,
    pub window_title: &'a str,
    pub disable_agy_auto_update: bool,
    pub interactive_agy_onboarding: bool,
    pub signal_path: Option<&'a Path>,
}

/// 渲染受控 macOS 会话实例登录 `.command` 脚本（零 Python 依赖，避免未装 Xcode CLT 时触发 `/usr/bin/python3` 系统弹窗；
/// 登录成功 `code == 0` 时写 `ok` 信号并立即自动退出关闭会话，失败时写 `fail` 并停留等待用户查看错误输出）。
pub(crate) fn render_instance_login_command_script(
    spec: &MacosLoginScriptSpec<'_>,
) -> Result<String, ApiError> {
    use crate::antigravity::agy_update::{
        AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE,
    };
    let exe = spec.executable.trim();
    if exe.is_empty() || exe.chars().any(char::is_control) {
        return Err(ApiError::new(
            409,
            "未检测到当前实例的可执行文件，请先确认安装状态",
        ));
    }
    for arg in spec.args {
        if arg.contains('\0') {
            return Err(ApiError::new(400, "登录命令参数包含非法空字符"));
        }
    }
    let home_text = spec
        .home_dir
        .to_str()
        .ok_or_else(|| ApiError::new(400, "主目录包含无效 UTF-8 路径"))?;
    ensure_valid_cli_text(home_text, "主目录")?;
    let quoted_sig = match spec.signal_path {
        Some(sig) => {
            let sig_text = sig
                .to_str()
                .ok_or_else(|| ApiError::new(400, "登录信号路径包含无效 UTF-8"))?;
            ensure_valid_cli_text(sig_text, "登录信号路径")?;
            Some(shell_single_quote(sig_text))
        }
        None => None,
    };

    let capture_agy_email =
        spec.disable_agy_auto_update && !spec.interactive_agy_onboarding && quoted_sig.is_some();
    let title = sanitize_terminal_title(spec.window_title);
    let mut script =
        String::from("#!/bin/zsh -l\nset -u\nself_script=\"$0\"\nsignaled=0\nlogin_log=\"\"\n");
    if !title.is_empty() {
        script.push_str(&format!(
            "printf '\\033]0;%s\\007' {}\n",
            shell_single_quote(&title)
        ));
    }
    if spec.disable_agy_auto_update {
        script.push_str(&format!(
            "export {AGY_DISABLE_AUTO_UPDATE_ENV}={}\n",
            shell_single_quote(AGY_DISABLE_AUTO_UPDATE_VALUE)
        ));
    }
    let default_trap_state = if spec.interactive_agy_onboarding {
        "ok"
    } else {
        "fail"
    };
    if let Some(ref sig_q) = quoted_sig {
        script.push_str(&format!(
            "cleanup_on_exit() {{\n  rm -f -- \"$self_script\" 2>/dev/null || true\n  if [ -n \"$login_log\" ]; then rm -f -- \"$login_log\" 2>/dev/null || true; fi\n  if [ \"$signaled\" -eq 0 ]; then\n    sig={sig_q}\n    (printf '{default_trap_state}\\n' > \"${{sig}}.tmp\" && mv -f \"${{sig}}.tmp\" \"$sig\") 2>/dev/null || true\n  fi\n}}\ntrap cleanup_on_exit EXIT HUP INT TERM\n"
        ));
    } else {
        script.push_str(
            "cleanup_on_exit() { rm -f -- \"$self_script\" 2>/dev/null || true; }\ntrap cleanup_on_exit EXIT HUP INT TERM\n",
        );
    }
    script.push_str(&format!(
        "cd -- {} || true\n",
        shell_single_quote(home_text)
    ));
    if spec.interactive_agy_onboarding {
        script.push_str(
            "echo '正在启动 Antigravity CLI，请按界面提示依次完成登录与首次引导；完成后输入 /exit 或按 Ctrl+C 退出并关闭窗口，回到 Elves 将自动刷新状态。'\necho ''\n",
        );
    }
    let mut cmd_invocation = shell_single_quote(exe);
    for arg in spec.args {
        cmd_invocation.push(' ');
        cmd_invocation.push_str(&shell_single_quote(arg));
    }
    if capture_agy_email {
        // 使用 macOS 系统自带 `/usr/bin/script -q` 分配真实 PTY 伪终端镜像输出（零 Python 依赖、100% 保持原生 TTY 交互与退出码），
        // 仅在退出码为 0 时剥离 ANSI 控制序列提取 `Logged in as <email>` 写入信号文件，临时日志随 EXIT trap 立即销毁。
        script.push_str(&format!(
            "login_log=\"$(mktemp \"${{TMPDIR:-/tmp}}/elves-agy-login.XXXXXX\" 2>/dev/null || printf '')\"\nif [ -n \"$login_log\" ] && [ -x /usr/bin/script ]; then\n  /usr/bin/script -q \"$login_log\" {cmd_invocation}\n  code=$?\nelse\n  {cmd_invocation}\n  code=$?\nfi\necho ''\n"
        ));
    } else {
        script.push_str(&cmd_invocation);
        script.push_str("\ncode=$?\necho ''\n");
    }
    if spec.interactive_agy_onboarding {
        if let Some(ref sig_q) = quoted_sig {
            script.push_str(&format!(
                "signaled=1\nsig={sig_q}\n(printf 'ok\\n' > \"${{sig}}.tmp\" && mv -f \"${{sig}}.tmp\" \"$sig\") 2>/dev/null || true\n"
            ));
        }
        script.push_str("echo 'Antigravity CLI 已退出，可按回车键关闭窗口。'\nread -r _\nexit 0\n");
    } else {
        script.push_str("if [ \"$code\" -eq 0 ]; then\n");
        if let Some(ref sig_q) = quoted_sig {
            if capture_agy_email {
                script.push_str(&format!(
                    "  agy_email=\"\"\n  if [ -n \"$login_log\" ] && [ -f \"$login_log\" ]; then\n    agy_email=\"$(LC_ALL=C tr -d '\\r' < \"$login_log\" | sed -E $'s/\\x1b\\[[0-9;?]*[ -/]*[@-~]//g' | sed -nE 's/.*[Ll]ogged in as ([^[:space:]<>()\"'\\''\\,;]+@[^[:space:]<>()\"'\\''\\,;]+).*/\\1/p' | tail -n 1 | sed -E 's/[.:;,]+$//')\"\n  fi\n  signaled=1\n  sig={sig_q}\n  if [ -n \"$agy_email\" ]; then\n    (printf 'ok\\nemail=%s\\n' \"$agy_email\" > \"${{sig}}.tmp\" && mv -f \"${{sig}}.tmp\" \"$sig\") 2>/dev/null || true\n  else\n    (printf 'ok\\n' > \"${{sig}}.tmp\" && mv -f \"${{sig}}.tmp\" \"$sig\") 2>/dev/null || true\n  fi\n"
                ));
            } else {
                script.push_str(&format!(
                    "  signaled=1\n  sig={sig_q}\n  (printf 'ok\\n' > \"${{sig}}.tmp\" && mv -f \"${{sig}}.tmp\" \"$sig\") 2>/dev/null || true\n"
                ));
            }
        }
        script.push_str("  echo '登录已完成，正在关闭窗口…'\n  exit 0\nelse\n");
        if let Some(ref sig_q) = quoted_sig {
            script.push_str(&format!(
                "  signaled=1\n  sig={sig_q}\n  (printf 'fail\\n' > \"${{sig}}.tmp\" && mv -f \"${{sig}}.tmp\" \"$sig\") 2>/dev/null || true\n"
            ));
        }
        script.push_str(
            "  echo \"登录未完成（退出码 $code），请查看上方输出后按回车键关闭窗口。\"\n  read -r _\n  exit \"$code\"\nfi\n",
        );
    }
    Ok(script)
}

#[cfg(target_os = "macos")]
pub(crate) fn pick_macos_login_signal_dir(state_dir: &Path) -> Option<PathBuf> {
    for candidate in [
        state_dir.join("login-signals"),
        std::env::temp_dir().join("elves-login-signals"),
    ] {
        if !candidate.is_absolute() {
            continue;
        }
        if std::fs::create_dir_all(&candidate).is_ok() {
            cleanup_stale_command_scripts(&candidate);
            return Some(candidate);
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub(crate) fn prepare_and_open_login_script(
    signal_dir: &Path,
    spec: &MacosLoginScriptSpec<'_>,
) -> Result<(PathBuf, crate::desktop_launch::PendingForeground), ApiError> {
    let terminal_app = find_terminal_app()
        .ok_or_else(|| ApiError::new(422, "未检测到可用的 macOS 终端应用（iTerm / Terminal）"))?;
    let content = render_instance_login_command_script(spec)?;
    let script_path = write_executable_command_script(signal_dir, "elves-login", &content)?;
    match run_open_command(&[
        std::ffi::OsStr::new("-a"),
        terminal_app.as_os_str(),
        script_path.as_os_str(),
    ]) {
        Ok(pending) => Ok((script_path, pending)),
        Err(err) => {
            let _ = std::fs::remove_file(&script_path);
            Err(err)
        }
    }
}

#[allow(dead_code)]
fn write_executable_command_script(
    dir: &Path,
    prefix: &str,
    content: &str,
) -> Result<PathBuf, ApiError> {
    std::fs::create_dir_all(dir)
        .map_err(|error| ApiError::new(500, format!("无法创建终端启动脚本目录：{error}")))?;
    cleanup_stale_command_scripts(dir);
    let script_path = dir.join(format!("{prefix}-{}.command", uuid::Uuid::new_v4()));
    std::fs::write(&script_path, content)
        .map_err(|error| ApiError::new(500, format!("无法写入终端启动脚本：{error}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| ApiError::new(500, format!("无法设置终端脚本执行权限：{error}")))?;
    }
    Ok(script_path)
}

/// 强制校验传入 `/usr/bin/open` 的路径为绝对路径，杜绝以 `-` 开头的相对路径被解析为命令行选项注入。
fn ensure_absolute_path(path: &Path) -> Result<(), ApiError> {
    #[cfg(unix)]
    let is_abs = path.is_absolute();
    #[cfg(not(unix))]
    let is_abs = path.is_absolute() || path.to_str().is_some_and(|text| text.starts_with('/'));
    if !is_abs {
        return Err(ApiError::new(400, "打开工作区目标路径必须是绝对路径"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn run_open_command(
    args: &[&std::ffi::OsStr],
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    let status = elves_core::process::hidden_command("/usr/bin/open")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|error| ApiError::new(500, format!("启动 macOS 应用失败：{error}")))?;
    if !status.success() {
        return Err(ApiError::new(500, "macOS 未能打开目标应用或路径"));
    }
    Ok(crate::desktop_launch::PendingForeground::immediate(true))
}

fn finder_directory_open_args(dir: &Path) -> [&std::ffi::OsStr; 3] {
    // 显式指定 `-a Finder` 打开目录，防止名称以 `.app` 等包扩展名结尾的目录被 LaunchServices 当作应用误启动。
    [
        std::ffi::OsStr::new("-a"),
        std::ffi::OsStr::new("Finder"),
        dir.as_os_str(),
    ]
}

#[cfg(target_os = "macos")]
pub(super) fn start_launch(
    application: &Application,
    root: &Path,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    ensure_absolute_path(&application.executable)?;
    if let Some(session) = application.cli_session.as_ref() {
        ensure_absolute_path(root)?;
        let script_content = render_session_cli_command_script(root, session)?;
        let script_dir = std::env::temp_dir().join("elves-macos-cli-launch");
        let script_path =
            write_executable_command_script(&script_dir, "elves-cli", &script_content)?;
        let result = run_open_command(&[
            std::ffi::OsStr::new("-a"),
            application.executable.as_os_str(),
            script_path.as_os_str(),
        ]);
        if result.is_err() {
            let _ = std::fs::remove_file(&script_path);
        }
        return result;
    }
    if application.target == "fileManager" {
        if let Some(file) = application.file.as_ref() {
            let full_path = file.root.join(&file.relative);
            ensure_absolute_path(&full_path)?;
            return run_open_command(&[std::ffi::OsStr::new("-R"), full_path.as_os_str()]);
        }
        ensure_absolute_path(root)?;
        let args = finder_directory_open_args(root);
        return run_open_command(&args);
    }

    let target_path = application
        .file
        .as_ref()
        .map(|file| file.root.join(&file.relative))
        .unwrap_or_else(|| root.to_path_buf());
    ensure_absolute_path(&target_path)?;
    run_open_command(&[
        std::ffi::OsStr::new("-a"),
        application.executable.as_os_str(),
        target_path.as_os_str(),
    ])
}

#[cfg(target_os = "macos")]
fn spawn_onboarding_signal_watcher(
    lease: crate::antigravity::agy_update::AgyProcessLease,
    antigravity: std::sync::Arc<crate::antigravity::Antigravity>,
    signal_path: std::path::PathBuf,
) {
    tokio::spawn(async move {
        let _lease = lease;
        let deadline = Instant::now() + Duration::from_secs(300);
        while antigravity.is_accepting() && Instant::now() < deadline && !signal_path.is_file() {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        let _ = std::fs::remove_file(&signal_path);
    });
}

#[cfg(target_os = "macos")]
pub(super) async fn launch_agy_onboarding(
    config: &crate::antigravity::acp::EnvConfig,
    state_dir: &Path,
    antigravity: std::sync::Arc<crate::antigravity::Antigravity>,
) -> Result<(bool, String), ApiError> {
    if !config.is_local() {
        return Err(ApiError::new(400, "macOS 仅支持本机 Antigravity 实例引导"));
    }
    let terminal_app = find_terminal_app()
        .ok_or_else(|| ApiError::new(409, "未检测到可用的 macOS 终端应用（iTerm / Terminal）"))?;
    let instance_label = "本机".to_owned();
    let window_title = format!("Antigravity 首次引导 · {instance_label}");
    let home_dir = directories::BaseDirs::new()
        .map(|dirs| dirs.home_dir().to_path_buf())
        .filter(|path| path.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    let signal_dir = state_dir.join("onboarding-signals");
    std::fs::create_dir_all(&signal_dir)
        .map_err(|error| ApiError::new(500, format!("无法准备引导信号目录：{error}")))?;
    cleanup_stale_command_scripts(&signal_dir);
    let signal_path = signal_dir.join(format!("agy-onboarding-{}.done", uuid::Uuid::new_v4()));
    let script_content = render_agy_onboarding_command_script(
        &config.executable,
        &home_dir,
        &window_title,
        Some(&signal_path),
    )?;
    let script_path =
        write_executable_command_script(&signal_dir, "elves-agy-onboarding", &script_content)?;

    let lease = crate::antigravity::agy_update::lease_helper(config);
    let launch_terminal = terminal_app.clone();
    let launch_script = script_path.clone();
    let pending = match tokio::task::spawn_blocking(move || {
        run_open_command(&[
            std::ffi::OsStr::new("-a"),
            launch_terminal.as_os_str(),
            launch_script.as_os_str(),
        ])
    })
    .await
    .map_err(|error| ApiError::new(503, format!("无法打开引导终端：{error}")))
    .and_then(|res| res)
    {
        Ok(pending) => pending,
        Err(error) => {
            drop(lease);
            let _ = std::fs::remove_file(&script_path);
            return Err(error);
        }
    };

    spawn_onboarding_signal_watcher(lease, antigravity, signal_path);

    let foreground = tokio::task::spawn_blocking(move || pending.wait_foreground().foreground)
        .await
        .unwrap_or(false);
    Ok((foreground, instance_label))
}

#[cfg(target_os = "macos")]
pub(super) fn start_default_file(
    _root: &Path,
    file: &FileTarget,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    let full_path = file.root.join(&file.relative);
    ensure_absolute_path(&full_path)?;
    run_open_command(&[full_path.as_os_str()])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_label_distinguishes_iterm_and_terminal() {
        assert_eq!(
            display_label(
                "powershell",
                Path::new("/Applications/iTerm.app"),
                "PowerShell"
            ),
            "iTerm"
        );
        assert_eq!(
            display_label(
                "powershell",
                Path::new("/System/Applications/Utilities/Terminal.app"),
                "PowerShell"
            ),
            "Terminal"
        );
        assert_eq!(
            display_label(
                "fileManager",
                Path::new("/System/Library/CoreServices/Finder.app"),
                "File Explorer"
            ),
            "Finder"
        );
    }

    #[test]
    fn ensure_absolute_path_rejects_relative_and_flag_like_paths() {
        assert!(ensure_absolute_path(Path::new("/Users/test/repo")).is_ok());
        assert!(ensure_absolute_path(Path::new("-a")).is_err());
        assert!(ensure_absolute_path(Path::new("relative/path")).is_err());
    }

    #[test]
    fn find_app_bundle_requires_directory_and_finder_open_uses_finder_app() {
        let root = tempfile::tempdir().unwrap();
        // 同名普通文件不能被识别为 `.app` 目录包。
        std::fs::write(root.path().join("Fake.app"), b"not a bundle").unwrap();
        assert!(find_app_bundle_in_roots(&[root.path().to_path_buf()], &["Fake.app"]).is_none());
        let real_bundle = root.path().join("Real.app");
        std::fs::create_dir(&real_bundle).unwrap();
        assert_eq!(
            find_app_bundle_in_roots(&[root.path().to_path_buf()], &["Fake.app", "Real.app"]),
            Some(real_bundle)
        );

        let args = finder_directory_open_args(Path::new("/Users/test/Sample.app"));
        assert_eq!(
            args,
            [
                std::ffi::OsStr::new("-a"),
                std::ffi::OsStr::new("Finder"),
                std::ffi::OsStr::new("/Users/test/Sample.app"),
            ]
        );
    }

    #[test]
    fn shell_single_quote_and_session_cli_script_prevent_injection_and_reject_wsl() {
        assert_eq!(
            shell_single_quote("it's $(rm -rf /)"),
            "'it'\\''s $(rm -rf /)'"
        );
        assert_eq!(
            sanitize_terminal_title("Elves\x1b]0;pwn\x07 · 会话\n标题"),
            "Elves]0;pwn · 会话标题"
        );

        let wsl_session = CliSession {
            backend: "codex",
            instance_id: "codex:wsl:Ubuntu".to_owned(),
            launch: CliSessionLaunch::Wsl {
                distribution: "Ubuntu".to_owned(),
                user: "dev".to_owned(),
                linux_cwd: "/home/dev/repo".to_owned(),
                executable: "/usr/local/bin/codex".to_owned(),
            },
            arguments: vec!["resume".to_owned(), "abc".to_owned()],
            window_title: "Codex · test".to_owned(),
        };
        assert!(
            render_session_cli_command_script(Path::new("/Users/dev/repo"), &wsl_session).is_err(),
            "macOS SessionCli 必须拒绝 WSL 启动配置"
        );

        let agy_session = CliSession {
            backend: "antigravity",
            instance_id: "antigravity:local".to_owned(),
            launch: CliSessionLaunch::Local {
                executable: PathBuf::from("/usr/local/bin/agy"),
            },
            arguments: vec![
                "--resume".to_owned(),
                "thread'1".to_owned(),
                "--mode".to_owned(),
                "auto".to_owned(),
            ],
            window_title: "Antigravity · Demo".to_owned(),
        };
        let script =
            render_session_cli_command_script(Path::new("/Users/dev/my repo"), &agy_session)
                .expect("应生成受控 Antigravity .command 脚本");
        assert!(script.starts_with("#!/bin/zsh -l\n"));
        assert!(
            script.contains("export AGY_CLI_DISABLE_AUTO_UPDATE='true'"),
            "Antigravity 启动脚本必须强制禁用 CLI 自更新"
        );
        assert!(script.contains("cd -- '/Users/dev/my repo' || exit 1"));
        assert!(
            script.contains("exec '/usr/local/bin/agy' '--resume' 'thread'\\''1' '--mode' 'auto'")
        );

        let onboarding = render_agy_onboarding_command_script(
            "/usr/local/bin/agy",
            Path::new("/Users/dev"),
            "Antigravity 首次引导 · 本机",
            Some(Path::new("/Users/dev/.elves/onboarding-signals/done.done")),
        )
        .expect("应生成受控引导脚本");
        assert!(onboarding.contains("export AGY_CLI_DISABLE_AUTO_UPDATE='true'"));
        assert!(onboarding.contains("trap finish_onboarding EXIT INT TERM HUP"));

        let login_ok = render_instance_login_command_script(&MacosLoginScriptSpec {
            executable: "/opt/homebrew/bin/agy",
            args: &["login"],
            home_dir: Path::new("/Users/dev"),
            window_title: "Antigravity 登录 · 本机",
            disable_agy_auto_update: true,
            interactive_agy_onboarding: false,
            signal_path: Some(Path::new("/Users/dev/.elves/login-signals/agy-1.done")),
        })
        .expect("应生成受控 macOS 实例登录脚本");
        assert!(login_ok.starts_with("#!/bin/zsh -l\n"));
        assert!(login_ok.contains("export AGY_CLI_DISABLE_AUTO_UPDATE='true'"));
        assert!(
            login_ok.contains("/usr/bin/script -q \"$login_log\" '/opt/homebrew/bin/agy' 'login'")
        );
        assert!(login_ok.contains("printf 'ok\\nemail=%s\\n' \"$agy_email\""));
        assert!(login_ok.contains("echo '登录已完成，正在关闭窗口…'\n  exit 0"));
        assert!(login_ok.contains("read -r _"));
        assert!(!login_ok.contains("python3"));

        let codex_login = render_instance_login_command_script(&MacosLoginScriptSpec {
            executable: "/Users/dev/.local/bin/codex",
            args: &["login"],
            home_dir: Path::new("/Users/dev"),
            window_title: "Codex 登录 · 本机",
            disable_agy_auto_update: false,
            interactive_agy_onboarding: false,
            signal_path: Some(Path::new("/Users/dev/.elves/login-signals/codex-1.done")),
        })
        .expect("应生成受控 Codex 登录脚本");
        assert!(!codex_login.contains("/usr/bin/script"));
        assert!(!codex_login.contains("agy_email"));
    }
}
