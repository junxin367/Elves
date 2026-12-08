//! 官方 AGY TUI 最后一条消息 `/rewind` 执行器：
//! - 全程通过无窗口 Windows ConPTY / Linux PTY（`portable_pty`）驱动目标实例官方 `agy --conversation <id>`；
//! - 使用会话级 `--settings` 临时挂载 `statusLine` JSON 回调并锁定 `editorMode: "default"`、`altScreenMode: "never"`、`showFeedbackSurvey: false`，不改写用户 `settings.json`；
//! - 每次 `statusLine` 回调写入独立原子命名文件，彻底消除 Windows 轮询读取与 `[IO.File]::Replace` 的共享锁冲突；
//! - 严格校验 `Rewind Conversation` 面板停留在 `> (current)`、目标末条消息摘要匹配且单次上移选中目标项后才确认回车，并结合排空窗口与终态稳态确认区分多轮原位回退与单轮清空新会话。

use super::acp::EnvConfig;
#[cfg(windows)]
use super::quota_tui::ProcessJob;
use super::quota_tui::{
    AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE, ReaderShutdownOutcome,
    WslTempDirCleanup, cleanup_wsl_dir_path, hidden_conpty_command, join_pty_reader_bounded,
    normalize_trusted_workspace_path, run_wsl_file_command, wsl_temp_directory,
};
use anyhow::{Context, bail, ensure};
use base64::Engine;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const INIT_TIMEOUT: Duration = Duration::from_secs(25);
const PICKER_TIMEOUT: Duration = Duration::from_secs(10);
const SELECT_TIMEOUT: Duration = Duration::from_secs(4);
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(15);
// 用户要求（2026-12-03）优化 Antigravity 历史消息编辑响应速度：
// Windows 本机切换至原生 `elves.exe --agy-statusline-sink` 后单次回调耗时由 300–800ms 降至 ~10ms，
// 可安全收紧排空与原位稳态窗口；PowerShell 兜底与 WSL 路径保持原有保守窗口避免误判。
const NATIVE_QUIET_BEFORE_CONFIRM: Duration = Duration::from_millis(120);
const NATIVE_MAX_DRAIN_BEFORE_CONFIRM: Duration = Duration::from_millis(600);
const NATIVE_IN_PLACE_SETTLE_WINDOW: Duration = Duration::from_millis(300);
const QUIET_BEFORE_CONFIRM: Duration = Duration::from_millis(350);
const MAX_DRAIN_BEFORE_CONFIRM: Duration = Duration::from_millis(1500);
const IN_PLACE_SETTLE_WINDOW: Duration = Duration::from_millis(900);
const GRACEFUL_EXIT_TIMEOUT: Duration = Duration::from_millis(2500);
const MAX_OUTPUT: usize = 256 * 1024;
const SINK_DIR_ENV: &str = "ELVES_AGY_REWIND_DIR";
const QUOTA_STATUS_ENV: &str = "ELVES_AGY_QUOTA_STATUS";
pub const AGY_STATUSLINE_SINK_ARG: &str = "--agy-statusline-sink";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RewindOutcome {
    /// 多轮会话由官方 `/rewind` 原位回退末轮与工作区文件，可继续恢复原 `native_id`。
    RewoundInPlace,
    /// 单轮会话由官方 `/rewind` 回退工作区文件并将 TUI 会话清空（`conversation_id == ""`）；
    /// 原磁盘会话仍保留旧首轮，后续重发必须创建新原生会话接续。
    ClearedToNewSession,
}

impl RewindOutcome {
    fn as_log_str(self) -> &'static str {
        match self {
            Self::RewoundInPlace => "RewoundInPlace",
            Self::ClearedToNewSession => "ClearedToNewSession",
        }
    }
}

/// `/rewind` 等待超时时的脱敏轮询诊断快照：仅记录布尔值与固定枚举，严禁携带正文或原始文本。
#[derive(Default)]
struct RewindPollDiag {
    has_snapshot: bool,
    is_fresh: Option<bool>,
    agent_state: Option<&'static str>,
    conversation_matches: Option<bool>,
    conversation_empty: Option<bool>,
    tool_confirmation_pending: Option<bool>,
    picker_open: Option<bool>,
    has_completed_prompt: Option<bool>,
}

/// 记录 `/rewind` 分阶段脱敏诊断日志：仅允许实例 ID、会话 ID、阶段名、结果枚举、耗时、读线程处理方式、固定错误摘要
/// 及受限布尔/枚举轮询状态，严禁写入用户消息正文、`expected_text`、TUI 输出、statusLine JSON、邮箱或本机路径。
#[allow(clippy::too_many_arguments)]
fn log_rewind_event(
    config: &EnvConfig,
    thread_id: &str,
    native_id: &str,
    phase: &'static str,
    outcome: Option<&'static str>,
    elapsed: Option<Duration>,
    reader_handling: Option<&'static str>,
    error_summary: Option<&'static str>,
    poll_diag: Option<&RewindPollDiag>,
) {
    let mut detail = serde_json::Map::new();
    detail.insert("instanceId".into(), json!(config.instance_id()));
    if !thread_id.is_empty() {
        detail.insert("threadId".into(), json!(thread_id));
    }
    if !native_id.is_empty() {
        detail.insert("nativeSessionId".into(), json!(native_id));
    }
    detail.insert("phase".into(), json!(phase));
    if let Some(outcome) = outcome {
        detail.insert("outcome".into(), json!(outcome));
    }
    if let Some(elapsed) = elapsed {
        detail.insert("elapsedMs".into(), json!(elapsed.as_millis() as u64));
    }
    if let Some(reader_handling) = reader_handling {
        detail.insert("readerHandling".into(), json!(reader_handling));
    }
    if let Some(error_summary) = error_summary {
        detail.insert("errorSummary".into(), json!(error_summary));
    }
    if let Some(diag) = poll_diag {
        detail.insert("hasSnapshot".into(), json!(diag.has_snapshot));
        if let Some(is_fresh) = diag.is_fresh {
            detail.insert("isFresh".into(), json!(is_fresh));
        }
        if let Some(agent_state) = diag.agent_state {
            detail.insert("agentState".into(), json!(agent_state));
        }
        if let Some(matches) = diag.conversation_matches {
            detail.insert("conversationMatches".into(), json!(matches));
        }
        if let Some(empty) = diag.conversation_empty {
            detail.insert("conversationEmpty".into(), json!(empty));
        }
        if let Some(pending) = diag.tool_confirmation_pending {
            detail.insert("toolConfirmationPending".into(), json!(pending));
        }
        if let Some(picker_open) = diag.picker_open {
            detail.insert("pickerOpen".into(), json!(picker_open));
        }
        if let Some(prompt_ready) = diag.has_completed_prompt {
            detail.insert("hasCompletedPrompt".into(), json!(prompt_ready));
        }
    }
    let _ = crate::diagnostic_log::append_diagnostic_log("antigravity.rewind", Value::Object(detail));
}

pub(super) async fn rewind_last_message(
    config: &EnvConfig,
    thread_id: &str,
    native_id: &str,
    cwd: &str,
    linux_cwd: &str,
    expected_text: &str,
    pty_ready: tokio::sync::oneshot::Sender<()>,
    occupancy_lease: Option<super::OwnedSessionLease>,
) -> anyhow::Result<RewindOutcome> {
    ensure!(
        super::local_store::valid_native_id(native_id),
        "Antigravity 原生会话 ID 无效，无法执行 /rewind"
    );
    let config = config.clone();
    let thread_id = thread_id.to_owned();
    let native_id = native_id.to_owned();
    let cwd = cwd.to_owned();
    let linux_cwd = linux_cwd.to_owned();
    let expected_text = expected_text.to_owned();
    tokio::task::spawn_blocking(move || {
        run_blocking(
            &config,
            &thread_id,
            &native_id,
            &cwd,
            &linux_cwd,
            &expected_text,
            pty_ready,
            occupancy_lease,
        )
    })
    .await
    .context("Antigravity /rewind 后台执行线程异常中断")?
}

fn run_blocking(
    config: &EnvConfig,
    thread_id: &str,
    native_id: &str,
    cwd: &str,
    linux_cwd: &str,
    expected_text: &str,
    pty_ready: tokio::sync::oneshot::Sender<()>,
    occupancy_lease: Option<super::OwnedSessionLease>,
) -> anyhow::Result<RewindOutcome> {
    let start_at = Instant::now();
    let terminal = match RewindTerminal::start(
        config,
        thread_id,
        native_id,
        cwd,
        linux_cwd,
        occupancy_lease,
    ) {
        Ok(terminal) => terminal,
        Err(err) => {
            // start 失败时直接丢弃 pty_ready，通知并行预热任务取消且不启动 agy acp 进程。
            drop(pty_ready);
            log_rewind_event(
                config,
                thread_id,
                native_id,
                "pty_start",
                Some("failed"),
                Some(start_at.elapsed()),
                None,
                Some("启动 AGY /rewind 后台终端失败"),
                None,
            );
            return Err(err);
        }
    };
    log_rewind_event(
        config,
        thread_id,
        native_id,
        "pty_ready",
        Some("ready"),
        Some(start_at.elapsed()),
        None,
        None,
        None,
    );
    // 必须在 openpty（Windows CreatePseudoConsole）返回并建立好终端后才触发预热，
    // 避免 ConPTY 创建期间的临时可继承管道句柄被并发子进程继承。
    let _ = pty_ready.send(());
    terminal.execute(native_id, expected_text)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct NativeWindowsSinkCommand {
    /// 传给官方 `agy --settings` 的 `statusLine.command`，严禁包含双引号 `"`：
    /// 实机反汇编与日志证实 Windows `agy.exe`（Go）直接调用 `exec.CommandContext("cmd", "/c", cmd)`
    /// 且未设 `SysProcAttr.CmdLine`，Go 会将命令串内的 `"` 转义为 `\"`，导致 `cmd.exe` 解析必败。
    pub(super) command: String,
    /// 当安装路径含空格/括号且所在卷未启用 8.3 短路径时，由调用方前置注入到子进程 `PATH` 的可执行文件目录。
    pub(super) prepend_path_dir: Option<std::path::PathBuf>,
}

fn is_unquoted_cmd_token_safe(raw: &str) -> bool {
    !raw.is_empty()
        && !raw.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(
                    c,
                    '"' | '\''
                        | '&'
                        | '|'
                        | '<'
                        | '>'
                        | '^'
                        | '%'
                        | '!'
                        | '('
                        | ')'
                        | ';'
                        | ','
                        | '='
                        | '`'
                )
        })
}

#[cfg(windows)]
fn windows_short_path(path: &Path) -> Option<std::path::PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::Win32::Storage::FileSystem::GetShortPathNameW;
    use windows::core::PCWSTR;

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let needed = unsafe { GetShortPathNameW(PCWSTR(wide.as_ptr()), None) };
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe { GetShortPathNameW(PCWSTR(wide.as_ptr()), Some(&mut buf)) };
    if written == 0 || written as usize >= buf.len() {
        return None;
    }
    buf.truncate(written as usize);
    let short = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buf));
    short.is_file().then_some(short)
}

#[cfg(not(windows))]
fn windows_short_path(_path: &Path) -> Option<std::path::PathBuf> {
    None
}

/// 将指定目录前置拼接进子进程 `PATH`，供无引号裸文件名（如 `elves.exe`）在禁用 8.3 短名卷上可靠定位。
pub(super) fn prepend_env_path(cmd: &mut CommandBuilder, dir: &Path) {
    let mut paths = vec![dir.to_path_buf()];
    if let Some(existing) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&existing));
    }
    if let Ok(joined) = std::env::join_paths(paths) {
        cmd.env("PATH", joined);
    }
}

/// 构造 Windows 本机原生 `elves.exe --agy-statusline-sink <mode>` 无引号回调命令。
/// 目标路径通过既有环境变量（`ELVES_AGY_REWIND_DIR` / `ELVES_AGY_QUOTA_STATUS`）传递；
/// 命令串全程禁止出现双引号，依次优先：① 原路径本身无空格与 Shell 元字符；② Win32 8.3 短路径
/// （如 `C:\PROGRA~2\Elves\elves.exe`）；③ 子进程前置 `PATH` + 裸文件名（并确认工作目录无同名遮蔽）；
/// 均不满足时返回 `None` 自动退回无引号 `powershell.exe -EncodedCommand` 兜底。
pub(super) fn native_windows_sink_command(
    mode: &str,
    workspace_cwd: Option<&Path>,
) -> Option<NativeWindowsSinkCommand> {
    if !cfg!(windows) {
        return None;
    }
    let exe = crate::service::service_executable()?;
    if !exe.is_file() {
        return None;
    }
    let normalized = normalize_trusted_workspace_path(&exe);
    let short = windows_short_path(&normalized);
    native_windows_sink_command_for_with_short(&normalized, mode, short.as_deref(), workspace_cwd)
}

fn native_windows_sink_command_for_with_short(
    exe: &Path,
    mode: &str,
    short_path: Option<&Path>,
    workspace_cwd: Option<&Path>,
) -> Option<NativeWindowsSinkCommand> {
    if !matches!(mode, "rewind" | "quota") {
        return None;
    }
    let normalized = normalize_trusted_workspace_path(exe);
    let raw = normalized.to_str()?.trim();
    if is_unquoted_cmd_token_safe(raw) {
        return Some(NativeWindowsSinkCommand {
            command: format!("{raw} {AGY_STATUSLINE_SINK_ARG} {mode}"),
            prepend_path_dir: None,
        });
    }
    if let Some(short) = short_path {
        let short_normalized = normalize_trusted_workspace_path(short);
        if let Some(short_raw) = short_normalized
            .to_str()
            .map(str::trim)
            .filter(|s| is_unquoted_cmd_token_safe(s))
        {
            return Some(NativeWindowsSinkCommand {
                command: format!("{short_raw} {AGY_STATUSLINE_SINK_ARG} {mode}"),
                prepend_path_dir: None,
            });
        }
    }
    let file_name = normalized
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| is_unquoted_cmd_token_safe(s))?;
    if workspace_cwd.is_some_and(|dir| dir.join(file_name).exists()) {
        return None;
    }
    let parent = normalized.parent()?;
    let parent_raw = parent.to_str()?;
    if parent_raw.is_empty()
        || parent_raw
            .chars()
            .any(|c| matches!(c, ';' | '\r' | '\n' | '\0'))
    {
        return None;
    }
    Some(NativeWindowsSinkCommand {
        command: format!("{file_name} {AGY_STATUSLINE_SINK_ARG} {mode}"),
        prepend_path_dir: Some(parent.to_path_buf()),
    })
}

/// 原生无窗口 Antigravity `statusLine` 回调入口（`elves.exe --agy-statusline-sink rewind|quota`）：
/// 替代每次冷启 `powershell.exe -EncodedCommand`（单次 ~300–800ms），纯同步读写 stdin/文件系统后立即退出（~5–15ms）。
pub fn run_agy_statusline_sink(mode: &str) -> anyhow::Result<()> {
    let mut stdin = std::io::stdin().lock();
    let mut stdout = std::io::stdout().lock();
    run_agy_statusline_sink_with_io(mode, &mut stdin, &mut stdout, |key| std::env::var_os(key))
}

fn run_agy_statusline_sink_with_io<R, W, E>(
    mode: &str,
    stdin: &mut R,
    stdout: &mut W,
    env_var: E,
) -> anyhow::Result<()>
where
    R: Read,
    W: Write,
    E: Fn(&str) -> Option<std::ffi::OsString>,
{
    let mut body = Vec::new();
    stdin
        .take((MAX_OUTPUT + 1) as u64)
        .read_to_end(&mut body)
        .context("读取 AGY statusLine 标准输入失败")?;
    ensure!(body.len() <= MAX_OUTPUT, "AGY statusLine 负载超过大小上限");

    match mode {
        "rewind" => {
            let dir = std::path::PathBuf::from(
                env_var(SINK_DIR_ENV).context("缺少 ELVES_AGY_REWIND_DIR 环境变量")?,
            );
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            let pid = std::process::id();
            let rnd = &uuid::Uuid::new_v4().simple().to_string()[..8];
            let id = format!("{ts:016}-{pid}-{rnd}");
            let tmp = dir.join(format!(".tmp-{id}"));
            let dst = dir.join(format!("status-{id}.json"));
            std::fs::write(&tmp, &body).context("写入 AGY /rewind 状态临时文件失败")?;
            if let Err(err) = std::fs::rename(&tmp, &dst) {
                let _ = std::fs::remove_file(&tmp);
                return Err(err).context("发布 AGY /rewind 状态文件失败");
            }
            stdout.write_all(b"elves-rewind")?;
            stdout.flush()?;
            Ok(())
        }
        "quota" => {
            let path = std::path::PathBuf::from(
                env_var(QUOTA_STATUS_ENV).context("缺少 ELVES_AGY_QUOTA_STATUS 环境变量")?,
            );
            let pid = std::process::id();
            let rnd = &uuid::Uuid::new_v4().simple().to_string()[..8];
            let mut tmp_name = path.as_os_str().to_os_string();
            tmp_name.push(format!(".{pid}.{rnd}"));
            let tmp = std::path::PathBuf::from(tmp_name);
            std::fs::write(&tmp, &body).context("写入 AGY 额度状态临时文件失败")?;
            let mut last_err = None;
            for attempt in 0..4 {
                match std::fs::rename(&tmp, &path) {
                    Ok(()) => {
                        last_err = None;
                        break;
                    }
                    Err(err) => {
                        last_err = Some(err);
                        if attempt < 3 {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    }
                }
            }
            if let Some(err) = last_err {
                let _ = std::fs::remove_file(&tmp);
                return Err(err).context("原子替换 AGY 额度状态文件失败");
            }
            stdout.write_all(b"elves-quota")?;
            stdout.flush()?;
            Ok(())
        }
        other => bail!("不支持的 AGY statusLine 回调模式：{other}"),
    }
}

// 每次 statusLine 回调写入全新且仅写一次的 `status-<ts>-<pid>-<rand>.json`，避免覆盖轮询中正打开的旧文件导致 Windows 共享锁冲突。
// 仅在未注册主程序路径（如单元测试）或路径含特殊 Shell 字符时作为兜底使用。
const WINDOWS_SINK: &str = r#"$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
$body=[Console]::In.ReadToEnd()
$dir=$env:ELVES_AGY_REWIND_DIR
$ts=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$id='{0:D16}-{1}-{2}' -f $ts,$PID,[Guid]::NewGuid().ToString('N').Substring(0,8)
$tmp=Join-Path $dir ('.tmp-'+$id)
$dst=Join-Path $dir ('status-'+$id+'.json')
[IO.File]::WriteAllText($tmp,$body,[Text.UTF8Encoding]::new($false))
[IO.File]::Move($tmp,$dst)
[Console]::Write('elves-rewind')
"#;

const UNIX_SINK: &str = r#"umask 077; d="$ELVES_AGY_REWIND_DIR"; ts=$(date +%s%3N 2>/dev/null || echo "$(date +%s)000"); rnd=$(od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n'); id=$(printf '%016s-%s-%s' "$ts" "$$" "${rnd:-0}"); tmp="$d/.tmp-$id"; dst="$d/status-$id.json"; cat > "$tmp" && mv -f "$tmp" "$dst"; printf elves-rewind"#;

fn rewind_settings_with_kind(
    windows: bool,
    workspace_cwd: Option<&Path>,
) -> (String, bool, Option<std::path::PathBuf>) {
    let (command, uses_native_sink, prepend_path_dir) = if windows {
        if let Some(native) = native_windows_sink_command("rewind", workspace_cwd) {
            (native.command, true, native.prepend_path_dir)
        } else {
            let bytes: Vec<_> = WINDOWS_SINK
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect();
            (
                format!(
                    "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                ),
                false,
                None,
            )
        }
    } else {
        (UNIX_SINK.to_owned(), false, None)
    };
    let settings = json!({
        "statusLine": { "type": "command", "enabled": true, "command": command },
        // 会话级临时覆写：屏蔽 Vim 模式、altscreen 缓冲和反馈问卷，确保 `/rewind` 按键序列稳定且不改写用户设置。
        "editorMode": "default",
        "altScreenMode": "never",
        "showFeedbackSurvey": false
    })
    .to_string();
    (settings, uses_native_sink, prepend_path_dir)
}

#[cfg(test)]
fn rewind_settings(windows: bool) -> String {
    rewind_settings_with_kind(windows, None).0
}

fn build_command(
    config: &EnvConfig,
    native_id: &str,
    cwd: &str,
    linux_cwd: &str,
    directory: &Path,
) -> anyhow::Result<(CommandBuilder, bool)> {
    config.validate()?;
    let local_cwd = if config.is_local() {
        if !cwd.trim().is_empty() && Path::new(cwd).is_dir() {
            Some(std::path::PathBuf::from(cwd))
        } else {
            Some(
                directories::BaseDirs::new()
                    .context("无法确定 AGY 用户主目录")?
                    .home_dir()
                    .to_path_buf(),
            )
        }
    } else {
        None
    };
    let (settings, uses_native_sink, prepend_path_dir) =
        rewind_settings_with_kind(cfg!(windows) && config.is_local(), local_cwd.as_deref());
    let mut cmd;
    if config.is_local() {
        cmd = hidden_conpty_command(&config.executable);
        if let Some(ref resolved_cwd) = local_cwd {
            cmd.cwd(resolved_cwd);
        }
        cmd.args(["--conversation", native_id, "--settings", &settings]);
        cmd.env(SINK_DIR_ENV, directory);
        // 同步禁用官方 TUI 自动更新检查，防止 `/rewind` 后台 TUI 触发 `--bg-updater` 弹窗。
        cmd.env(AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE);
        if let Some(dir) = prepend_path_dir {
            prepend_env_path(&mut cmd, &dir);
        }
    } else {
        ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
        let name = directory
            .file_name()
            .context("AGY /rewind 临时目录无效")?
            .to_string_lossy();
        let linux_directory = format!("/tmp/{name}");
        let wsl_cd = if !linux_cwd.trim().is_empty() {
            linux_cwd
        } else {
            "~"
        };
        cmd = hidden_conpty_command("wsl.exe");
        // 目标发行版、用户、工作目录与登录环境保持一致，WSL 回调也在同一环境执行。
        cmd.args([
            "--distribution",
            &config.distribution,
            "--user",
            &config.user,
            "--cd",
            wsl_cd,
            "--exec",
            "/bin/bash",
            "-lc",
            r#"set -e; umask 077; mkdir -- "$1"; printf '%s\n' "$$" > "$1/pid"; export ELVES_AGY_REWIND_DIR="$1"; export AGY_CLI_DISABLE_AUTO_UPDATE=true; shift; exec "$@""#,
            "--",
            &linux_directory,
            &config.executable,
            "--conversation",
            native_id,
            "--settings",
            &settings,
        ]);
    }
    cmd.env("TERM", "xterm-256color");
    Ok((cmd, uses_native_sink))
}

struct RewindTerminal {
    config: EnvConfig,
    thread_id: String,
    native_id: String,
    uses_native_sink: bool,
    child: Box<dyn Child + Send + Sync>,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    output: Arc<Mutex<Vec<u8>>>,
    reader: Option<std::thread::JoinHandle<()>>,
    directory: tempfile::TempDir,
    #[cfg(windows)]
    job: ProcessJob,
    /// 回退终端存活期间登记在 `agy_update` 里，`agy update` 看到它在运行就让路（见 `agy_update`）。
    _lease: super::agy_update::AgyProcessLease,
    /// 回退终端（含 `ClearedToNewSession` 移交 `agy-rewind-cleanup` 后台线程优雅退出期间）的托管会话租约，
    /// 放在结构体末尾以确保在 `RewindTerminal::drop` 终止并回收子进程后才释放，避免误报外部占用。
    _occupancy_lease: Option<super::OwnedSessionLease>,
}

impl RewindTerminal {
    fn start(
        config: &EnvConfig,
        thread_id: &str,
        native_id: &str,
        cwd: &str,
        linux_cwd: &str,
        occupancy_lease: Option<super::OwnedSessionLease>,
    ) -> anyhow::Result<Self> {
        let lease = super::agy_update::lease(config);
        let directory = tempfile::Builder::new()
            .prefix("elves-agy-rewind-")
            .tempdir()?;
        // 全程无窗口运行：Windows 通过 ConPTY、Unix 通过 PTY 启动官方 CLI，禁止可见终端弹窗。
        let pair = portable_pty::native_pty_system()
            .openpty(PtySize {
                rows: 40,
                cols: 160,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("无法创建 AGY /rewind 后台伪终端")?;
        let mut reader = pair.master.try_clone_reader()?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer()?));
        let (command, uses_native_sink) = build_command(
            config,
            native_id,
            cwd,
            linux_cwd,
            directory.path(),
        )?;
        let mut child = pair
            .slave
            .spawn_command(command)
            .context("无法启动 AGY 后台 TUI 执行 /rewind")?;
        drop(pair.slave);
        let mut wsl_cleanup = WslTempDirCleanup::new(config, directory.path());
        #[cfg(windows)]
        let job = match ProcessJob::attach(child.as_raw_handle()) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                drop(reader);
                drop(writer);
                drop(pair.master);
                return Err(error);
            }
        };
        let output = Arc::new(Mutex::new(Vec::new()));
        let (sink, input) = (output.clone(), writer.clone());
        let pump = std::thread::Builder::new()
            .name("agy-rewind-output".into())
            .spawn(move || {
                let mut chunk = [0; 8192];
                let mut tail = Vec::new();
                while let Ok(n) = reader.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    tail.extend_from_slice(&chunk[..n]);
                    // 响应 ConPTY / TUI 光标位置查询，防止初始化卡死。
                    if tail.windows(4).any(|p| p == b"\x1b[6n") {
                        let mut guard = input.lock().unwrap_or_else(|e| e.into_inner());
                        let _ = guard.write_all(b"\x1b[1;1R");
                    }
                    if tail.len() > 3 {
                        tail.drain(..tail.len() - 3);
                    }
                    let mut bytes = sink.lock().unwrap_or_else(|e| e.into_inner());
                    bytes.extend_from_slice(&chunk[..n]);
                    if bytes.len() > MAX_OUTPUT {
                        let extra = bytes.len() - MAX_OUTPUT;
                        bytes.drain(..extra);
                    }
                }
            });
        let reader = match pump {
            Ok(reader) => reader,
            Err(error) => {
                #[cfg(windows)]
                job.terminate();
                let _ = child.kill();
                let _ = child.wait();
                drop(writer);
                drop(pair.master);
                return Err(error.into());
            }
        };
        wsl_cleanup.disarm();
        Ok(Self {
            config: config.clone(),
            thread_id: thread_id.to_owned(),
            native_id: native_id.to_owned(),
            uses_native_sink,
            child,
            master: Some(pair.master),
            writer,
            output,
            reader: Some(reader),
            directory,
            #[cfg(windows)]
            job,
            _lease: lease,
            _occupancy_lease: occupancy_lease,
        })
    }

    fn poll_interval(&self) -> Duration {
        if self.config.is_local() {
            Duration::from_millis(25)
        } else {
            Duration::from_millis(120)
        }
    }

    fn quiet_before_confirm(&self) -> Duration {
        if self.uses_native_sink {
            NATIVE_QUIET_BEFORE_CONFIRM
        } else {
            QUIET_BEFORE_CONFIRM
        }
    }

    fn max_drain_before_confirm(&self) -> Duration {
        if self.uses_native_sink {
            NATIVE_MAX_DRAIN_BEFORE_CONFIRM
        } else {
            MAX_DRAIN_BEFORE_CONFIRM
        }
    }

    fn in_place_settle_window(&self) -> Duration {
        if self.uses_native_sink {
            NATIVE_IN_PLACE_SETTLE_WINDOW
        } else {
            IN_PLACE_SETTLE_WINDOW
        }
    }

    fn send(&self, bytes: &[u8]) -> anyhow::Result<()> {
        let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        writer.write_all(bytes)?;
        writer.flush()?;
        Ok(())
    }

    fn plain_output(&self) -> String {
        strip_ansi(&self.output.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn clear_output(&self) {
        self.output.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    /// 触发一次无按键副作用的伪终端尺寸抖动（160 -> 159 -> 160），
    /// 迫使 Windows ConPTY / 官方 TUI 退出差量缓存并全量重绘当前主输入区横线（`────`）。
    fn trigger_redraw_resize(&self) {
        let Some(master) = self.master.as_ref() else {
            return;
        };
        let _ = master.resize(PtySize {
            rows: 40,
            cols: 159,
            pixel_width: 0,
            pixel_height: 0,
        });
        std::thread::sleep(Duration::from_millis(30));
        let _ = master.resize(PtySize {
            rows: 40,
            cols: 160,
            pixel_width: 0,
            pixel_height: 0,
        });
    }

    fn wsl_directory(&self) -> String {
        wsl_temp_directory(self.directory.path()).unwrap_or_default()
    }

    fn snapshot(&self) -> Option<(Value, String)> {
        if !self.config.is_local() {
            let output = run_wsl_file_command(
                &self.config,
                r#"f=$(find "$1" -maxdepth 1 -type f -name 'status-*.json' ! -lname '*' 2>/dev/null | sort | tail -n 1); [ -n "$f" ] && test "$(stat -c %s -- "$f" 2>/dev/null)" -le 262144 || exit 1; printf '%s\n' "${f##*/}"; head -c 262145 -- "$f""#,
                &self.wsl_directory(),
            )?;
            let end = output.iter().position(|c| *c == b'\n')?;
            let token = String::from_utf8(output[..end].to_vec()).ok()?;
            let value = serde_json::from_slice(&output[end + 1..]).ok()?;
            return Some((value, token));
        }
        let mut latest_name: Option<String> = None;
        let mut latest_path = None;
        for entry in std::fs::read_dir(self.directory.path()).ok()? {
            let Ok(entry) = entry else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("status-") || !name.ends_with(".json") {
                continue;
            }
            if latest_name.as_ref().is_none_or(|cur| name > *cur) {
                latest_name = Some(name);
                latest_path = Some(entry.path());
            }
        }
        let (token, path) = (latest_name?, latest_path?);
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_OUTPUT as u64 {
            return None;
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .ok()?
            .take(MAX_OUTPUT as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > MAX_OUTPUT {
            return None;
        }
        let value = serde_json::from_slice(&bytes).ok()?;
        Some((value, token))
    }

    fn check_alive(&mut self, phase: &str, check_statusline_error: bool) -> anyhow::Result<()> {
        if let Some(status) = self.child.try_wait()? {
            let plain = self.plain_output();
            if plain.to_ascii_lowercase().contains("not found") {
                bail!("Antigravity 原生会话不存在或尚未落盘，无法执行 /rewind");
            }
            bail!("AGY 后台 TUI 在{phase}阶段提前退出（{status}），未能完成 /rewind");
        }
        if check_statusline_error {
            let plain = self.plain_output();
            ensure!(
                !plain.contains("Statusline Error") && !plain.contains("Statusline error:"),
                "AGY 官方 statusLine 回调执行失败，无法确认 /rewind 状态"
            );
        }
        Ok(())
    }

    fn drain_inflight_callbacks(&mut self) -> anyhow::Result<Option<String>> {
        // 确认回车前等待在途的阶段 2/3 statusLine 回调落盘静止，避免迟到旧回调污染阶段 4 终态判定。
        let mut last_token = self.snapshot().map(|(_, token)| token);
        let mut last_change = Instant::now();
        let quiet = self.quiet_before_confirm();
        let deadline = Instant::now() + self.max_drain_before_confirm();
        while Instant::now() < deadline {
            self.check_alive("等待回调稳定", true)?;
            let current = self.snapshot().map(|(_, token)| token);
            if current != last_token {
                last_token = current;
                last_change = Instant::now();
            } else if last_change.elapsed() >= quiet {
                break;
            }
            std::thread::sleep(self.poll_interval());
        }
        Ok(last_token)
    }

    fn graceful_exit_and_drop(mut self, relaxed: bool) {
        // 留出落盘窗口，并用 Esc + Ctrl+C 优雅退出（绝不再发回车，避免误提交已回填进输入框的旧消息）。
        let initial_wait = if relaxed { 250 } else { 80 };
        let ctrl_c_gap = if relaxed { 150 } else { 60 };
        let poll_ms = if relaxed { 50 } else { 20 };
        std::thread::sleep(Duration::from_millis(initial_wait));
        let _ = self.send(b"\x1b\x03");
        std::thread::sleep(Duration::from_millis(ctrl_c_gap));
        let _ = self.send(b"\x03");
        let exit_deadline = Instant::now() + GRACEFUL_EXIT_TIMEOUT;
        while Instant::now() < exit_deadline {
            if matches!(self.child.try_wait(), Ok(Some(_)) | Err(_)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(poll_ms));
        }
        drop(self);
    }

    fn log_phase(
        &self,
        phase: &'static str,
        outcome: Option<&'static str>,
        elapsed: Option<Duration>,
        reader_handling: Option<&'static str>,
        error_summary: Option<&'static str>,
    ) {
        self.log_phase_with_diag(phase, outcome, elapsed, reader_handling, error_summary, None);
    }

    fn log_phase_with_diag(
        &self,
        phase: &'static str,
        outcome: Option<&'static str>,
        elapsed: Option<Duration>,
        reader_handling: Option<&'static str>,
        error_summary: Option<&'static str>,
        poll_diag: Option<&RewindPollDiag>,
    ) {
        log_rewind_event(
            &self.config,
            &self.thread_id,
            &self.native_id,
            phase,
            outcome,
            elapsed,
            reader_handling,
            error_summary,
            poll_diag,
        );
    }

    fn execute(mut self, native_id: &str, expected_text: &str) -> anyhow::Result<RewindOutcome> {
        let execute_started = Instant::now();
        let expected_snippet = expected_rewind_snippet_pair(expected_text);
        // 阶段 1：等待目标会话恢复并进入空闲可交互态（含带待审阅 Artifact 时的 `reviewing`）；
        // 若首次在 TUI 打开该目录触发信任提示，按确认继续。
        let init_started = Instant::now();
        let init_deadline = init_started + INIT_TIMEOUT;
        let mut trust_confirmed = false;
        loop {
            if let Err(err) = self.check_alive("初始化", true) {
                self.log_phase(
                    "init",
                    Some("failed"),
                    Some(init_started.elapsed()),
                    None,
                    Some("AGY 后台 TUI 在初始化阶段退出或回调失败"),
                );
                return Err(err);
            }
            let plain = self.plain_output();
            if !trust_confirmed && is_workspace_trust_prompt(&plain) {
                if let Err(err) = self.send(b"\r") {
                    self.log_phase(
                        "init",
                        Some("failed"),
                        Some(init_started.elapsed()),
                        None,
                        Some("向 AGY 后台 TUI 确认工作区信任失败"),
                    );
                    return Err(err);
                }
                trust_confirmed = true;
            }
            let init_diag = if let Some((value, _)) = self.snapshot() {
                let conv = value["conversation_id"].as_str().unwrap_or("");
                let tool_pending = value["tool_confirmation_pending"] == true;
                if is_rewind_ready_agent_state(&value) && conv == native_id {
                    if tool_pending {
                        self.log_phase(
                            "init",
                            Some("failed"),
                            Some(init_started.elapsed()),
                            None,
                            Some("原生会话存在待确认工具操作"),
                        );
                        bail!("Antigravity 原生会话存在待确认工具操作，无法执行 /rewind");
                    }
                    break;
                }
                RewindPollDiag {
                    has_snapshot: true,
                    is_fresh: None,
                    agent_state: Some(sanitized_agent_state(&value)),
                    conversation_matches: Some(conv == native_id),
                    conversation_empty: Some(conv.is_empty()),
                    tool_confirmation_pending: Some(tool_pending),
                    picker_open: None,
                    has_completed_prompt: None,
                }
            } else {
                RewindPollDiag::default()
            };
            if Instant::now() >= init_deadline {
                self.log_phase_with_diag(
                    "init",
                    Some("timeout"),
                    Some(init_started.elapsed()),
                    None,
                    Some("等待 Antigravity 会话就绪超时"),
                    Some(&init_diag),
                );
                bail!("等待 Antigravity 会话就绪超时，未能执行 /rewind");
            }
            std::thread::sleep(self.poll_interval());
        }

        // 阶段 2：等待主输入区横线就绪（最多 150ms）后发送 `/rewind`，替代无条件 200ms 干等。
        let picker_started = Instant::now();
        let prompt_ready_deadline = picker_started + Duration::from_millis(150);
        while Instant::now() < prompt_ready_deadline {
            if self.plain_output().contains("────") {
                std::thread::sleep(Duration::from_millis(40));
                break;
            }
            std::thread::sleep(self.poll_interval());
        }
        self.clear_output();
        if let Err(err) = self.send(b"\x15/rewind\r") {
            self.log_phase(
                "open_picker",
                Some("failed"),
                Some(picker_started.elapsed()),
                None,
                Some("发送 /rewind 指令失败"),
            );
            return Err(err);
        }
        let picker_deadline = Instant::now() + PICKER_TIMEOUT;
        loop {
            if let Err(err) = self.check_alive("打开 /rewind 面板", true) {
                self.log_phase(
                    "open_picker",
                    Some("failed"),
                    Some(picker_started.elapsed()),
                    None,
                    Some("AGY 后台 TUI 在打开 /rewind 面板阶段退出或回调失败"),
                );
                return Err(err);
            }
            let plain = self.plain_output();
            if is_no_rewindable_messages(&plain) {
                let _ = self.send(b"\x1b");
                self.log_phase(
                    "open_picker",
                    Some("failed"),
                    Some(picker_started.elapsed()),
                    None,
                    Some("Antigravity 原生会话没有可回退的历史消息"),
                );
                bail!("Antigravity 原生会话没有可回退的历史消息");
            }
            if is_rewind_picker_at_current(&plain) {
                if !expected_snippet.is_empty()
                    && !picker_last_entry_matches(&plain, &expected_snippet)
                {
                    let _ = self.send(b"\x1b");
                    self.log_phase(
                        "open_picker",
                        Some("failed"),
                        Some(picker_started.elapsed()),
                        None,
                        Some("Antigravity /rewind 面板末条消息与预期编辑目标不一致"),
                    );
                    bail!("Antigravity /rewind 面板中的末条消息与预期编辑目标不一致，已取消回退");
                }
                break;
            }
            if Instant::now() >= picker_deadline {
                self.log_phase(
                    "open_picker",
                    Some("timeout"),
                    Some(picker_started.elapsed()),
                    None,
                    Some("打开 /rewind 选择面板超时"),
                );
                bail!("未能在 Antigravity TUI 中打开 /rewind 选择面板");
            }
            std::thread::sleep(self.poll_interval());
        }

        // 阶段 3：上移一次选中最后一条用户消息，核对光标已离开 `> (current)` 且命中目标消息后再回车确认。
        let select_started = Instant::now();
        self.clear_output();
        if let Err(err) = self.send(b"\x1b[A") {
            self.log_phase(
                "select_last",
                Some("failed"),
                Some(select_started.elapsed()),
                None,
                Some("向 /rewind 面板发送上移按键失败"),
            );
            return Err(err);
        }
        let select_deadline = Instant::now() + SELECT_TIMEOUT;
        loop {
            if let Err(err) = self.check_alive("选择末条消息", true) {
                self.log_phase(
                    "select_last",
                    Some("failed"),
                    Some(select_started.elapsed()),
                    None,
                    Some("AGY 后台 TUI 在选择末条消息阶段退出或回调失败"),
                );
                return Err(err);
            }
            let plain = self.plain_output();
            if is_rewind_selection_moved_off_current(&plain, &expected_snippet) {
                break;
            }
            if Instant::now() >= select_deadline {
                let _ = self.send(b"\x1b");
                self.log_phase(
                    "select_last",
                    Some("timeout"),
                    Some(select_started.elapsed()),
                    None,
                    Some("选中目标最后一条用户消息超时"),
                );
                bail!("未能在 /rewind 面板中选中目标最后一条用户消息，已取消回退");
            }
            std::thread::sleep(self.poll_interval());
        }

        // 阶段 4：排空在途旧回调后回车确认官方 `/rewind`，通过严格更新的 statusLine 与稳态窗口区分原位回退与单轮清空。
        let confirm_started = Instant::now();
        let before_confirm = match self.drain_inflight_callbacks() {
            Ok(token) => token,
            Err(err) => {
                self.log_phase(
                    "confirm",
                    Some("failed"),
                    Some(confirm_started.elapsed()),
                    None,
                    Some("确认回退前等待回调稳定失败"),
                );
                return Err(err);
            }
        };
        self.clear_output();
        if let Err(err) = self.send(b"\r") {
            self.log_phase(
                "confirm",
                Some("failed"),
                Some(confirm_started.elapsed()),
                None,
                Some("发送 /rewind 确认回车失败"),
            );
            return Err(err);
        }
        let confirm_deadline = Instant::now() + CONFIRM_TIMEOUT;
        let settle_window = self.in_place_settle_window();
        let mut first_in_place_at: Option<Instant> = None;
        let mut waiting_redraw_since: Option<Instant> = None;
        let mut last_redraw_at: Option<Instant> = None;
        let mut redraw_attempts: u8 = 0;
        let outcome = loop {
            // 回车确认后 `/rewind` 已不可逆，仅检查子进程是否异常退出，不再因偶发状态栏提示误中止。
            if let Err(err) = self.check_alive("确认 /rewind", false) {
                self.log_phase(
                    "confirm",
                    Some("failed"),
                    Some(confirm_started.elapsed()),
                    None,
                    Some("AGY 后台 TUI 在确认 /rewind 阶段提前退出"),
                );
                return Err(err);
            }
            let plain = self.plain_output();
            let picker_open = is_rewind_picker_open(&plain);
            let prompt_ready = !picker_open && is_rewind_completed_prompt(&plain);
            let confirm_diag = if let Some((value, token)) = self.snapshot() {
                let is_fresh = before_confirm
                    .as_ref()
                    .is_none_or(|prev| token.as_str() > prev.as_str());
                let conv = value["conversation_id"].as_str().unwrap_or("");
                let tool_pending = value["tool_confirmation_pending"] == true;
                if is_fresh && is_rewind_ready_agent_state(&value) && !tool_pending {
                    if conv.is_empty() {
                        break RewindOutcome::ClearedToNewSession;
                    }
                    if conv == native_id && prompt_ready {
                        waiting_redraw_since = None;
                        let started = *first_in_place_at.get_or_insert_with(Instant::now);
                        if started.elapsed() >= settle_window {
                            break RewindOutcome::RewoundInPlace;
                        }
                    } else {
                        first_in_place_at = None;
                        // Windows ConPTY 差量刷新可能在回退首帧抑制未变化的 `────` 行，或将关闭前的面板残帧留在缓冲末尾：
                        // 若已收到全新就绪快照但仍未识别出主输入区，先清空旧缓冲再触发无按键副作用的 resize 强制全量重绘。
                        // 即使面板当时尚未关闭，重绘后的画面仍带底栏/光标标记，不会误判为回退完成。
                        if conv == native_id {
                            let wait_start = *waiting_redraw_since.get_or_insert_with(Instant::now);
                            let can_retry = redraw_attempts < 3
                                && wait_start.elapsed() >= Duration::from_millis(300)
                                && last_redraw_at
                                    .is_none_or(|at| at.elapsed() >= Duration::from_millis(1500));
                            if can_retry {
                                self.clear_output();
                                self.trigger_redraw_resize();
                                last_redraw_at = Some(Instant::now());
                                redraw_attempts += 1;
                            }
                        } else {
                            waiting_redraw_since = None;
                        }
                    }
                } else {
                    first_in_place_at = None;
                    waiting_redraw_since = None;
                }
                RewindPollDiag {
                    has_snapshot: true,
                    is_fresh: Some(is_fresh),
                    agent_state: Some(sanitized_agent_state(&value)),
                    conversation_matches: Some(conv == native_id),
                    conversation_empty: Some(conv.is_empty()),
                    tool_confirmation_pending: Some(tool_pending),
                    picker_open: Some(picker_open),
                    has_completed_prompt: Some(prompt_ready),
                }
            } else {
                RewindPollDiag {
                    has_snapshot: false,
                    picker_open: Some(picker_open),
                    has_completed_prompt: Some(prompt_ready),
                    ..Default::default()
                }
            };
            if Instant::now() >= confirm_deadline {
                self.log_phase_with_diag(
                    "confirm",
                    Some("timeout"),
                    Some(confirm_started.elapsed()),
                    None,
                    Some("等待 Antigravity /rewind 完成确认超时"),
                    Some(&confirm_diag),
                );
                bail!("等待 Antigravity /rewind 完成确认超时；请核对工作区文件与会话状态后再试");
            }
            std::thread::sleep(self.poll_interval());
        };
        // 必须在进入 Drop 收尾前落盘结果已确定日志，便于后续排查是否卡在回退生效后的收尾阶段。
        self.log_phase(
            "outcome_determined",
            Some(outcome.as_log_str()),
            Some(execute_started.elapsed()),
            None,
            None,
        );

        match outcome {
            RewindOutcome::ClearedToNewSession => {
                // 单轮回退已将 TUI 清空为新会话，后续 ACP `session/new` 使用全新 native_id，
                // 不与旧 TUI 争用原会话锁；将旧 TUI 优雅退出移交后台线程异步收尾，避免阻塞发新消息。
                // 必须捕获当前 Tokio 运行时句柄并在后台线程中 enter()，否则 WSL 实例的 `cleanup_wsl_dir_path`
                // 因 `Handle::try_current()` 返回 None 而静默跳过，导致 `/tmp/elves-agy-rewind-*` 目录泄漏。
                let runtime = tokio::runtime::Handle::try_current().ok();
                // 若后台线程创建失败，闭包被丢弃时同样会自动触发 RewindTerminal::drop 强制回收旧 TUI 与作业对象。
                let _ = std::thread::Builder::new()
                    .name("agy-rewind-cleanup".into())
                    .spawn(move || {
                        let _rt_guard = runtime.as_ref().map(tokio::runtime::Handle::enter);
                        self.graceful_exit_and_drop(true);
                    });
            }
            RewindOutcome::RewoundInPlace => {
                // 多轮原位回退必须同步等旧 TUI 退出并释放原会话 presence 锁，再由后续 ACP `session/resume` 接管。
                self.graceful_exit_and_drop(false);
            }
        }
        Ok(outcome)
    }
}

impl Drop for RewindTerminal {
    fn drop(&mut self) {
        let teardown_start = Instant::now();
        self.log_phase("teardown_start", None, None, None, None);
        if let Ok(mut writer) = self.writer.lock() {
            let _ = writer.write_all(b"\x1b\x03\x03");
            let _ = writer.flush();
        }
        #[cfg(unix)]
        if let Some(pid) = self.child.process_id() {
            unsafe {
                libc::kill(-(pid as i32), libc::SIGTERM);
            }
        }
        #[cfg(windows)]
        self.job.terminate();
        let _ = self.child.kill();
        let _ = self.child.wait();
        // 先关闭 master 再回收读线程，避免 Windows ConPTY ClosePseudoConsole 死锁；
        // 读线程回收经共享辅助限定上限（T1 正常等 EOF，Windows T2 循环 CancelSynchronousIo，超时放弃）。
        drop(self.master.take());
        let reader_outcome = self.reader.take().map(join_pty_reader_bounded);
        if !self.config.is_local() {
            cleanup_wsl_dir_path(&self.config, &self.wsl_directory());
        }
        let reader_handling = match reader_outcome {
            Some(ReaderShutdownOutcome::ReaderCancelled) => {
                Some(ReaderShutdownOutcome::ReaderCancelled.as_log_str())
            }
            Some(ReaderShutdownOutcome::ReaderAbandoned) => {
                Some(ReaderShutdownOutcome::ReaderAbandoned.as_log_str())
            }
            Some(ReaderShutdownOutcome::Joined) | None => None,
        };
        self.log_phase(
            "teardown_done",
            None,
            Some(teardown_start.elapsed()),
            reader_handling,
            None,
        );
    }
}

pub(super) fn strip_ansi(bytes: &[u8]) -> String {
    let raw = String::from_utf8_lossy(bytes);
    let mut plain = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            if matches!(
                                c,
                                'C' | 'H' | 'f' | 'G' | 'a' | 'd' | 'e' | 'E' | 'F' | 'A' | 'B'
                                    | 'D' | 'X'
                            ) {
                                plain.push(' ');
                            }
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.peek() == Some(&'\\')) {
                            if c == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        plain.push(ch);
    }
    plain
}

fn compact_text(plain: &str) -> String {
    plain
        .chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

/// `/rewind` 列表与光标选中校验使用的双层结构化指纹：
/// - `primary`：主指纹（最多 24 个非空白字符）；当首行是低熵固定标头或短句首 `/skill` 时向下拼入后续非空行以区分连续同技能/同代码片段轮次；
/// - `first_line_fallback`：仅当确实拼入了后续行（`primary != first_line_compact`）且首行非空时保留首行最多 24 字符，
///   在官方 `agy /rewind` 对多行消息单行截断（如 `/fai-ops ... (1m ago)`、`/x (1m ago)`）或多行折叠窄截断（如 `/fai-ops > [AI] 关键报错... (1m ago)`）时
///   配合截断/时间戳边界匹配，同时跳过无边界短前缀避免连续同 `/skill` 不同引用碰撞。
#[derive(Debug, Clone, PartialEq, Eq)]
struct RewindSnippet {
    primary: String,
    first_line_fallback: Option<String>,
}

impl RewindSnippet {
    fn is_empty(&self) -> bool {
        self.primary.is_empty()
    }
}

/// 从待编辑用户消息首行提取结构化 `/rewind` 匹配指纹：
/// 兼容「引用在前」的极短来源前缀（如 `> [AI] ...` 或 `` `path:L1-L2` ``）；
/// 当首行仅为低熵固定围栏、`> [角色] 代码片段` 标头，或较短的句首 `/skill` 命令（不足 24 个非空白字符）时，
/// 向下拼入紧随非空行提升连续代码引用及同技能带不同引用轮次的区分度，同时保留首行回退指纹以兼容 TUI 单行截断展示。
fn expected_rewind_snippet_pair(expected_text: &str) -> RewindSnippet {
    let mut non_empty = expected_text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let Some(first_line) = non_empty.next() else {
        return RewindSnippet {
            primary: String::new(),
            first_line_fallback: None,
        };
    };
    let is_low_entropy_header = first_line.starts_with("```")
        || (first_line.starts_with("> [") && first_line.ends_with("代码片段"));
    let first_line_raw = compact_text(first_line);
    let first_line_compact: String = first_line_raw.chars().take(24).collect();
    let mut combined = first_line_raw;
    if is_low_entropy_header || (first_line.starts_with('/') && combined.chars().count() < 24) {
        for next_line in non_empty {
            if combined.chars().count() >= 24 {
                break;
            }
            combined.push_str(&compact_text(next_line));
        }
    }
    let primary: String = combined.chars().take(24).collect();
    let first_line_fallback =
        (!first_line_compact.is_empty() && primary != first_line_compact).then_some(first_line_compact);
    RewindSnippet {
        primary,
        first_line_fallback,
    }
}

#[cfg(test)]
fn expected_rewind_snippet(expected_text: &str) -> String {
    expected_rewind_snippet_pair(expected_text).primary
}

fn last_current_is_selected(compact: &str) -> bool {
    let Some(pos) = compact.rfind("(current)") else {
        return false;
    };
    compact[..pos].ends_with('>')
}

fn is_workspace_trust_prompt(plain: &str) -> bool {
    let compact = compact_text(plain);
    compact.contains("doyoutrustthecontentsofthisproject?")
        && compact.contains("yes,itrustthisfolder")
}

fn is_no_rewindable_messages(plain: &str) -> bool {
    let compact = compact_text(plain);
    compact.contains("nomessagestorewind") || compact.contains("nothingtorewind")
}

fn is_rewind_picker_at_current(plain: &str) -> bool {
    let compact = compact_text(plain);
    let Some(current_pos) = compact.rfind(">(current)") else {
        return false;
    };
    let head = &compact[..current_pos];
    let tail = &compact[current_pos + ">(current)".len()..];
    head.contains("rewindconversation")
        && (tail.contains("enterselect") || tail.contains("esccancel"))
}

/// 在已去空白文本 `haystack` 中检查 `primary` 的带截断省略号前缀（字符长度覆盖 `min_chars..primary_chars`，
/// 涵盖单行截断 `len == fl_chars` 与多行折叠窄截断 `fl_chars < len < primary_chars`，同时兼容 ASCII `...` 与 Unicode `…`）。
fn has_truncated_primary_prefix(
    haystack: &str,
    prefix_marker: &str,
    primary: &str,
    min_chars: usize,
) -> bool {
    let mut char_count = 0usize;
    for (byte_idx, _) in primary.char_indices() {
        if char_count >= min_chars && byte_idx > 0 {
            let p = &primary[..byte_idx];
            if haystack.contains(&format!("{prefix_marker}{p}..."))
                || haystack.contains(&format!("{prefix_marker}{p}…"))
            {
                return true;
            }
        }
        char_count += 1;
    }
    false
}

fn picker_last_entry_matches(plain: &str, snippet: &RewindSnippet) -> bool {
    if snippet.is_empty() {
        return true;
    }
    let compact = compact_text(plain);
    let Some(current_pos) = compact.rfind(">(current)") else {
        return false;
    };
    // 仅检验 `> (current)` 之前紧邻的末条候选项窗口（最多回溯 260 字符），防止较早轮次同名内容误放行。
    let before = &compact[..current_pos];
    let tail_window: String = before
        .chars()
        .rev()
        .take(260)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if tail_window.contains(&snippet.primary) {
        return true;
    }
    // 未拼入后续行的常规首行继续沿用 12 字符阶梯兜底；
    // 已拼入后续行的低熵/短 `/skill` 指纹跳过无边界 12 字符短前缀（防止连续同 `/skill` 未截断碰撞），
    // 改为先检查单行时间戳边界 `{fl}(`，再按字符边界枚举 `fl_chars..primary_chars` 的带省略号截断前缀（兼容 `...` 与 `…`）。
    if let Some(ref fl) = snippet.first_line_fallback {
        if tail_window.contains(&format!("{fl}(")) {
            return true;
        }
        return has_truncated_primary_prefix(
            &tail_window,
            "",
            &snippet.primary,
            fl.chars().count(),
        );
    }
    let mid_prefix: String = snippet.primary.chars().take(12).collect();
    tail_window.contains(&mid_prefix)
}

fn is_rewind_selection_moved_off_current(plain: &str, snippet: &RewindSnippet) -> bool {
    let compact = compact_text(plain);
    if compact.is_empty() || last_current_is_selected(&compact) {
        return false;
    }
    if !snippet.is_empty() {
        // 选中末条消息后，光标标记 `>` 紧邻目标消息前缀：优先完整 24 字符主指纹。
        let needle = format!(">{}", snippet.primary);
        if compact.contains(&needle) {
            return true;
        }
        // 已拼入后续行的低熵/短 `/skill` 指纹跳过无边界 12/8 短前缀（防止连续同 `/skill` 不同引用在多行折叠下误碰），
        // 改为先检查单行时间戳边界 `>{fl}(`，再按字符边界枚举 `fl_chars..primary_chars` 的带省略号截断前缀（兼容 `...` 与 `…`）。
        if let Some(ref fl) = snippet.first_line_fallback {
            if compact.contains(&format!(">{fl}(")) {
                return true;
            }
            return has_truncated_primary_prefix(
                &compact,
                ">",
                &snippet.primary,
                fl.chars().count(),
            );
        }
        let mid_prefix: String = snippet.primary.chars().take(12).collect();
        let short_prefix: String = snippet.primary.chars().take(8).collect();
        let mid_needle = format!(">{mid_prefix}");
        let short_needle = format!(">{short_prefix}");
        return compact.contains(&mid_needle) || compact.contains(&short_needle);
    }
    // 纯图片无正文消息时：要求出现非 `> (current)` 的选中光标且不是纯状态栏刷新。
    plain.contains('>') && compact != "elves-rewind"
}

/// 判断官方 `agy` TUI `statusLine.agent_state` 是否处于可接收 `/rewind` 或已完成回退的空闲交互态：
/// - `"idle"`：常规空闲态；
/// - `"reviewing"`：当前会话末尾存在带 `requestFeedback: true` 的待审阅 Artifact
///   （底部显示 `N artifact · /artifact to review`），实测此时主输入框已恢复可交互，并非执行中或工具确认阻塞。
fn is_rewind_ready_agent_state(value: &Value) -> bool {
    matches!(value["agent_state"].as_str(), Some("idle" | "reviewing"))
}

/// 将 `statusLine.agent_state` 规约为固定脱敏枚举，避免把未知或敏感原始字符串写入诊断日志。
fn sanitized_agent_state(value: &Value) -> &'static str {
    match value["agent_state"].as_str() {
        Some("idle") => "idle",
        Some("reviewing") => "reviewing",
        Some("working") => "working",
        Some("authenticating") => "authenticating",
        Some("") | None => "missing",
        Some(_) => "other",
    }
}

/// 检测 `/rewind` 选择面板是否仍处于打开状态（覆盖阶段 2 停留在 `>(current)` 与阶段 3 上移离 `(current)` 两种态）：
/// 仅在面板底栏之后尚未重绘主输入区横线（`────`）时判定仍打开，避免历史消息正文提及 `Rewind Conversation` 引发误判。
fn is_rewind_picker_open(plain: &str) -> bool {
    let compact = compact_text(plain);
    let after_last_bar = compact
        .rfind("────")
        .map(|idx| &compact[idx + "────".len()..])
        .unwrap_or(&compact);
    if after_last_bar.contains("enterselect") && after_last_bar.contains("esccancel") {
        return true;
    }
    if is_rewind_picker_at_current(plain) || last_current_is_selected(&compact) {
        let after_current = compact
            .rfind(">(current)")
            .map(|idx| &compact[idx + ">(current)".len()..])
            .unwrap_or("");
        if !after_current.contains("────") {
            return true;
        }
    }
    false
}

fn is_rewind_completed_prompt(plain: &str) -> bool {
    if is_rewind_picker_open(plain) {
        return false;
    }
    // 回退完成后主界面必须重新绘制底部输入区横线分隔符（`────`），不再把零星 `>` 或状态栏输出误判为完成；
    // 与 `is_rewind_picker_open` 保持一致使用 `compact_text`，兼容 ConPTY 光标定位在横线字符间插入的空白。
    compact_text(plain).contains("────")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_idle_and_reviewing_as_rewind_ready_agent_states() {
        assert!(is_rewind_ready_agent_state(&json!({ "agent_state": "idle" })));
        assert!(is_rewind_ready_agent_state(&json!({ "agent_state": "reviewing" })));
        assert!(!is_rewind_ready_agent_state(&json!({ "agent_state": "working" })));
        assert!(!is_rewind_ready_agent_state(&json!({ "agent_state": "authenticating" })));
        assert!(!is_rewind_ready_agent_state(&json!({})));

        assert_eq!(sanitized_agent_state(&json!({ "agent_state": "idle" })), "idle");
        assert_eq!(sanitized_agent_state(&json!({ "agent_state": "reviewing" })), "reviewing");
        assert_eq!(sanitized_agent_state(&json!({ "agent_state": "working" })), "working");
        assert_eq!(sanitized_agent_state(&json!({ "agent_state": "authenticating" })), "authenticating");
        assert_eq!(sanitized_agent_state(&json!({ "agent_state": "" })), "missing");
        assert_eq!(sanitized_agent_state(&json!({})), "missing");
        assert_eq!(sanitized_agent_state(&json!({ "agent_state": "unexpected_custom" })), "other");
    }

    #[test]
    fn detects_real_agy_1_5_21_trust_prompt_and_rewind_picker_states() {
        let trust = "Accessing workspace:\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit";
        assert!(is_workspace_trust_prompt(trust));

        let snippet = expected_rewind_snippet_pair("Overwrite probe.txt with exact text v2");
        let wrong_snippet = expected_rewind_snippet_pair("Remember codeword ALPHA-111.");
        let opened = " Rewind Conversation   Remember codeword ALPHA-111. (7m ago)   Overwrite probe.txt with exact text v2 ... (6m ago) · 1 file changed +1 -1 > (current) Keyboard: ↑/↓ Navigate  enter Select  esc Cancel";
        assert!(is_rewind_picker_at_current(opened));
        assert!(picker_last_entry_matches(opened, &snippet));
        assert!(!is_rewind_selection_moved_off_current(opened, &snippet));
        assert!(!is_rewind_completed_prompt(opened));

        let moved_up = " > Overwrite probe.txt with exact text v2 ...   (current) Auto mode: edits & safe commands auto-approved";
        assert!(!is_rewind_picker_at_current(moved_up));
        assert!(is_rewind_selection_moved_off_current(moved_up, &snippet));
        assert!(!is_rewind_selection_moved_off_current(moved_up, &wrong_snippet));

        // 仅有状态栏或零星 `>` 不得被误判为已完成回退。
        assert!(!is_rewind_completed_prompt("elves-rewind"));
        assert!(!is_rewind_completed_prompt("> "));
        // 阶段 3 上移光标后，面板仍打开且顶部自带 `────` 分隔线时不得误判为回退完成。
        let moved_up_picker = "────────────\n Rewind Conversation \n > Overwrite probe.txt (1m ago)\n   (current)\n Keyboard: ↑/↓ Navigate  enter Select  esc Cancel\nelves-rewind";
        assert!(is_rewind_picker_open(moved_up_picker));
        assert!(!is_rewind_completed_prompt(moved_up_picker));
        // 历史对话正文包含 `Rewind Conversation` / `> (current)` 时，只要末尾已重绘主输入区横线与状态栏，应正常判为完成。
        let history_mentions_picker_then_prompt = "Rewind Conversation > (current) enter Select esc Cancel\n────────────\n> Overwrite probe.txt with exact text v2\n────────────\nelves-rewind";
        assert!(!is_rewind_picker_open(history_mentions_picker_then_prompt));
        assert!(is_rewind_completed_prompt(history_mentions_picker_then_prompt));
        let after_enter = "────────────\n> Overwrite probe.txt with exact text v2\n────────────\nelves-rewind";
        assert!(is_rewind_completed_prompt(after_enter));
        // ConPTY 光标定位可能在横线字符间插入空白，去空白后仍应准确识别完成态与未关闭面板。
        let spaced_after_enter = "─ ─ ─ ─ ─ ─\n> Overwrite probe.txt\n─ ─ ─ ─ ─ ─\nelves-rewind";
        assert!(!is_rewind_picker_open(spaced_after_enter));
        assert!(is_rewind_completed_prompt(spaced_after_enter));
        let spaced_picker = "─ ─ ─ ─\n Rewind Conversation \n > Overwrite probe.txt\n Keyboard: enter Select esc Cancel";
        assert!(is_rewind_picker_open(spaced_picker));
        assert!(!is_rewind_completed_prompt(spaced_picker));
    }

    #[test]
    fn handles_user_message_containing_literal_current_marker() {
        let text = "Explain > (current) in TUI";
        let snippet = expected_rewind_snippet_pair(text);
        let opened = " Rewind Conversation   Explain > (current) in TUI (1m ago) > (current) enter Select esc Cancel";
        assert!(is_rewind_picker_at_current(opened));
        assert!(picker_last_entry_matches(opened, &snippet));
        assert!(!is_rewind_selection_moved_off_current(opened, &snippet));

        let moved_up = " > Explain > (current) in TUI (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(moved_up, &snippet));
    }

    #[test]
    fn distinguishes_consecutive_quote_first_lines_with_24_char_rewind_snippet() {
        let round1 = "> [AI] 第一轮引用内容 alpha_111\n\n帮我看这段";
        let round2 = "> [AI] 第二轮引用内容 beta_222\n\n再看这一段";
        let s1 = expected_rewind_snippet_pair(round1);
        let s2 = expected_rewind_snippet_pair(round2);
        assert_ne!(s1.primary, s2.primary);
        assert_eq!(s1.first_line_fallback, None);
        assert_eq!(s2.first_line_fallback, None);
        let opened = " Rewind Conversation   > [AI] 第一轮引用内容 alpha_111 ... (2m ago)   > [AI] 第二轮引用内容 beta_222 ... (1m ago) > (current) enter Select esc Cancel";
        assert!(picker_last_entry_matches(opened, &s2));
        let moved_up = " > > [AI] 第二轮引用内容 beta_222 ... (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(moved_up, &s2));
        assert!(!is_rewind_selection_moved_off_current(moved_up, &s1));

        // 连续纯代码片段引用（低熵固定标头 `> [AI] 代码片段`）也必须通过后续行区分，不得碰撞。
        let code1 = "> [AI] 代码片段\n```rust\nfn alpha_one() {}\n```\n\n检查一";
        let code2 = "> [AI] 代码片段\n```rust\nfn beta_two() {}\n```\n\n检查二";
        let c1 = expected_rewind_snippet(code1);
        let c2 = expected_rewind_snippet(code2);
        assert_ne!(c1, c2);
        assert!(c1.contains("alpha_one") || c1.contains("fnalpha"));
        assert!(c2.contains("beta_two") || c2.contains("fnbeta"));

        // 句首短 `/skill` + 引用（提问在前、引用在后）也须拼接后续非空引用行，避免连续同技能轮次碰撞。
        let short_skill = expected_rewind_snippet("/x\n\n> [AI] 具体引用内容 alpha_123");
        assert!(short_skill.starts_with("/x>[ai]具体引用内容"));
        assert!(short_skill.chars().count() <= 24);
        assert!(short_skill.chars().count() > "/x".len());

        let skill_quote_1 = expected_rewind_snippet("/fai-ops\n\n> [AI] 不同引用一 alpha");
        let skill_quote_2 = expected_rewind_snippet("/fai-ops\n\n> [AI] 不同引用二 beta");
        assert_ne!(skill_quote_1, skill_quote_2);
        assert!(skill_quote_1.starts_with("/fai-ops>[ai]不同引用一"));
        assert!(skill_quote_2.starts_with("/fai-ops>[ai]不同引用二"));
    }

    #[test]
    fn rewind_snippet_handles_single_line_truncation_and_multiline_folded_skills() {
        // 1. 单行截断 TUI 画面（`/fai-ops ... (1m ago)` 与 `/x (1m ago)`）通过首行边界兜底精准匹配，且不误匹配 `/fai-ops-extra ...`。
        let fai_ops = expected_rewind_snippet_pair("/fai-ops\n\n> [AI] 帮我看线上日志 alpha");
        assert_eq!(fai_ops.first_line_fallback.as_deref(), Some("/fai-ops"));
        let opened_truncated =
            " Rewind Conversation   /fai-ops ... (1m ago) > (current) enter Select esc Cancel";
        assert!(picker_last_entry_matches(opened_truncated, &fai_ops));
        let moved_up_truncated = " > /fai-ops ... (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(
            moved_up_truncated,
            &fai_ops
        ));

        let opened_extra =
            " Rewind Conversation   /fai-ops-extra ... (1m ago) > (current) enter Select esc Cancel";
        assert!(!picker_last_entry_matches(opened_extra, &fai_ops));
        let moved_up_extra = " > /fai-ops-extra ... (1m ago)   (current)";
        assert!(!is_rewind_selection_moved_off_current(
            moved_up_extra,
            &fai_ops
        ));

        let short_x = expected_rewind_snippet_pair("/x\n\n> [AI] 极短技能命令引用");
        assert_eq!(short_x.first_line_fallback.as_deref(), Some("/x"));
        let opened_x =
            " Rewind Conversation   /x (1m ago) > (current) enter Select esc Cancel";
        assert!(picker_last_entry_matches(opened_x, &short_x));
        let moved_up_x = " > /x (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(moved_up_x, &short_x));
        let opened_x_extra =
            " Rewind Conversation   /x-other (1m ago) > (current) enter Select esc Cancel";
        assert!(!picker_last_entry_matches(opened_x_extra, &short_x));

        // 2. 多行折叠 TUI 画面下，连续两轮同 `/fai-ops` 不同引用仍可准确区分，不发生短前缀碰撞。
        let round1 = expected_rewind_snippet_pair("/fai-ops\n\n> [AI] 不同引用一 alpha");
        let round2 = expected_rewind_snippet_pair("/fai-ops\n\n> [AI] 不同引用二 beta");
        let opened_round2_only = " Rewind Conversation   /fai-ops > [AI] 不同引用二 beta ... (1m ago) > (current) enter Select esc Cancel";
        assert!(picker_last_entry_matches(opened_round2_only, &round2));
        assert!(!picker_last_entry_matches(opened_round2_only, &round1));
        let moved_up_round2 = " > /fai-ops > [AI] 不同引用二 beta ... (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(
            moved_up_round2,
            &round2
        ));
        assert!(!is_rewind_selection_moved_off_current(
            moved_up_round2,
            &round1
        ));

        // 3. 多行折叠窄截断（含 `...` 与 Unicode `…`）：`/fai-ops` 跨行指纹可精准命中，且不与不同引用碰撞。
        let narrow_skill =
            expected_rewind_snippet_pair("/fai-ops\n\n> [AI] 关键报错堆栈信息 very long detail");
        let narrow_skill_other =
            expected_rewind_snippet_pair("/fai-ops\n\n> [AI] 另一段日志内容 very long detail");
        for ellipsis in ["...", "…"] {
            let opened_narrow = format!(
                " Rewind Conversation   /fai-ops > [AI] 关键报错{ellipsis} (1m ago) > (current) enter Select esc Cancel"
            );
            assert!(
                picker_last_entry_matches(&opened_narrow, &narrow_skill),
                "窄截断省略号 {ellipsis} 下 picker_last_entry_matches 应命中"
            );
            assert!(
                !picker_last_entry_matches(&opened_narrow, &narrow_skill_other),
                "窄截断省略号 {ellipsis} 下不同引用不应碰撞"
            );
            let moved_up_narrow = format!(
                " > /fai-ops > [AI] 关键报错{ellipsis} (1m ago)   (current)"
            );
            assert!(
                is_rewind_selection_moved_off_current(&moved_up_narrow, &narrow_skill),
                "窄截断省略号 {ellipsis} 下 is_rewind_selection_moved_off_current 应命中"
            );
            assert!(
                !is_rewind_selection_moved_off_current(&moved_up_narrow, &narrow_skill_other),
                "窄截断省略号 {ellipsis} 下光标选中不同引用不应碰撞"
            );
        }

        // 4. 低熵固定标头（`> [AI] 代码片段` 与 ```rs）在 12–23 字窄截断画面下可精准命中，且不与不同代码轮次碰撞。
        let code_alpha = expected_rewind_snippet_pair(
            "> [AI] 代码片段\n```rust\nfn alpha_one_long_name() {}\n```",
        );
        let code_beta = expected_rewind_snippet_pair(
            "> [AI] 代码片段\n```rust\nfn beta_two_long_name() {}\n```",
        );
        let opened_code_alpha = " Rewind Conversation   > [AI] 代码片段 ```rust fn al... (1m ago) > (current) enter Select esc Cancel";
        assert!(picker_last_entry_matches(opened_code_alpha, &code_alpha));
        assert!(!picker_last_entry_matches(opened_code_alpha, &code_beta));
        let moved_code_alpha = " > > [AI] 代码片段 ```rust fn al... (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(
            moved_code_alpha,
            &code_alpha
        ));
        assert!(!is_rewind_selection_moved_off_current(
            moved_code_alpha,
            &code_beta
        ));

        let fence_alpha = expected_rewind_snippet_pair(
            "```rs\nfn main() { let x = 1234567890; }\n```",
        );
        let fence_beta = expected_rewind_snippet_pair(
            "```rs\nfn beta() { let y = 9876543210; }\n```",
        );
        let opened_fence_alpha =
            " Rewind Conversation   ```rs fn main() { let… (1m ago) > (current) enter Select esc Cancel";
        assert!(picker_last_entry_matches(opened_fence_alpha, &fence_alpha));
        assert!(!picker_last_entry_matches(opened_fence_alpha, &fence_beta));
        let moved_fence_alpha = " > ```rs fn main() { let… (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(
            moved_fence_alpha,
            &fence_alpha
        ));
        assert!(!is_rewind_selection_moved_off_current(
            moved_fence_alpha,
            &fence_beta
        ));
    }

    #[test]
    fn rewind_settings_disables_vim_and_altscreen_without_modifying_user_config() {
        let raw = rewind_settings(true);
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["editorMode"], "default");
        assert_eq!(parsed["altScreenMode"], "never");
        assert_eq!(parsed["showFeedbackSurvey"], false);
        assert_eq!(parsed["statusLine"]["enabled"], true);
        assert_eq!(parsed["statusLine"]["type"], "command");
        assert!(
            parsed["statusLine"]["command"]
                .as_str()
                .unwrap()
                .contains("powershell.exe")
        );
    }

    #[test]
    fn strip_ansi_preserves_words_across_conpty_cursor_moves() {
        let bytes = b"\x1b[1;37mRewind\x1b[1CConversation\x1b[0m \x1b[32m>\x1b[1C(current)\x1b[0m enter\x1b[1CSelect";
        let plain = strip_ansi(bytes);
        assert!(is_rewind_picker_at_current(&plain));
    }

    #[test]
    fn native_sink_command_avoids_quotes_via_direct_short_path_or_path_lookup() {
        // 1. 本身无空格与元字符的路径（含 \\?\ 前缀）直接无引号使用完整路径。
        let direct = native_windows_sink_command_for_with_short(
            Path::new(r"\\?\C:\Elves\elves.exe"),
            "quota",
            None,
            None,
        )
        .unwrap();
        assert_eq!(direct.command, r"C:\Elves\elves.exe --agy-statusline-sink quota");
        assert!(direct.prepend_path_dir.is_none());
        assert!(!direct.command.contains('"'));

        // 2. 含空格与括号路径（如 Program Files (x86)）优先使用无空格无元字符的 8.3 短路径。
        let short = native_windows_sink_command_for_with_short(
            Path::new(r"C:\Program Files (x86)\Elves\elves.exe"),
            "quota",
            Some(Path::new(r"C:\PROGRA~2\Elves\elves.exe")),
            None,
        )
        .unwrap();
        assert_eq!(
            short.command,
            r"C:\PROGRA~2\Elves\elves.exe --agy-statusline-sink quota"
        );
        assert!(short.prepend_path_dir.is_none());
        assert!(!short.command.contains('"'));

        // 3. 所在卷禁用 8.3 短路径时，自动回退为子进程前置 PATH + 无引号裸文件名。
        let via_path = native_windows_sink_command_for_with_short(
            Path::new(r"C:\Program Files (x86)\Elves\elves.exe"),
            "rewind",
            None,
            None,
        )
        .unwrap();
        assert_eq!(via_path.command, "elves.exe --agy-statusline-sink rewind");
        assert_eq!(
            via_path.prepend_path_dir.as_deref(),
            Some(Path::new(r"C:\Program Files (x86)\Elves"))
        );
        assert!(!via_path.command.contains('"'));

        // 4. 工作目录中存在同名 elves.exe 遮蔽时拒绝裸文件名，回退到 PowerShell。
        let shadow_ws = tempfile::tempdir().unwrap();
        std::fs::write(shadow_ws.path().join("elves.exe"), b"").unwrap();
        assert!(
            native_windows_sink_command_for_with_short(
                Path::new(r"C:\Program Files (x86)\Elves\elves.exe"),
                "rewind",
                None,
                Some(shadow_ws.path()),
            )
            .is_none()
        );

        // 5. 非法模式、文件名含空格/元字符或目录含分号均拒绝。
        assert!(
            native_windows_sink_command_for_with_short(
                Path::new(r"C:\Elves\elves.exe"),
                "other",
                None,
                None,
            )
            .is_none()
        );
        assert!(
            native_windows_sink_command_for_with_short(
                Path::new(r"C:\Program Files\Elves\my elves.exe"),
                "rewind",
                None,
                None,
            )
            .is_none()
        );
        assert!(
            native_windows_sink_command_for_with_short(
                Path::new(r"C:\Elves;bad\elves.exe"),
                "rewind",
                None,
                None,
            )
            .is_none()
        );
    }

    #[test]
    fn rewind_command_disables_auto_update_for_local_and_wsl() {
        let dir = tempfile::tempdir().unwrap();
        let fake_exe = dir.path().join("fake-agy.exe");
        std::fs::write(&fake_exe, b"").unwrap();
        let local_cfg = EnvConfig {
            executable: fake_exe.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let (local_cmd, _) =
            build_command(&local_cfg, "11111111-1111-1111-1111-111111111111", "", "", dir.path())
                .unwrap();
        assert_eq!(
            local_cmd.get_env(AGY_DISABLE_AUTO_UPDATE_ENV),
            Some(std::ffi::OsStr::new(AGY_DISABLE_AUTO_UPDATE_VALUE))
        );
        #[cfg(windows)]
        {
            let wsl_cfg = EnvConfig {
                distribution: "Ubuntu".into(),
                user: "dev".into(),
                executable: "/usr/local/bin/agy".into(),
            };
            let (wsl_cmd, _) = build_command(
                &wsl_cfg,
                "11111111-1111-1111-1111-111111111111",
                "",
                "~",
                dir.path(),
            )
            .unwrap();
            assert!(
                wsl_cmd
                    .get_argv()
                    .iter()
                    .any(|arg| arg.to_string_lossy().contains("export AGY_CLI_DISABLE_AUTO_UPDATE=true;"))
            );
        }
    }

    #[test]
    fn native_sink_writes_rewind_and_replaces_quota_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        let mut body = &b"{\"agent_state\":\"idle\",\"conversation_id\":\"abc\"}"[..];
        run_agy_statusline_sink_with_io("rewind", &mut body, &mut out, |k| {
            (k == SINK_DIR_ENV).then(|| temp.path().as_os_str().to_os_string())
        })
        .unwrap();
        assert_eq!(out, b"elves-rewind");
        let files: Vec<_> = std::fs::read_dir(temp.path())
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(files.len(), 1);
        let name = files[0].file_name().to_string_lossy().into_owned();
        assert!(name.starts_with("status-") && name.ends_with(".json"));
        assert_eq!(
            std::fs::read_to_string(files[0].path()).unwrap(),
            r#"{"agent_state":"idle","conversation_id":"abc"}"#
        );

        let quota_file = temp.path().join("quota-status.json");
        std::fs::write(&quota_file, r#"{"old":true}"#).unwrap();
        let mut out_q = Vec::new();
        let mut body_q = &b"{\"quota\":100}"[..];
        run_agy_statusline_sink_with_io("quota", &mut body_q, &mut out_q, |k| {
            (k == QUOTA_STATUS_ENV).then(|| quota_file.as_os_str().to_os_string())
        })
        .unwrap();
        assert_eq!(out_q, b"elves-quota");
        assert_eq!(
            std::fs::read_to_string(&quota_file).unwrap(),
            r#"{"quota":100}"#
        );
    }
}
