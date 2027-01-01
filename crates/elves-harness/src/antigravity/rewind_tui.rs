//! 官方 AGY TUI 最后一条消息 `/rewind` 执行器：
//! - 全程通过无窗口 Windows ConPTY / Linux PTY（`portable_pty`）驱动目标实例官方 `agy --conversation <id>`；
//! - 使用会话级 `--settings` 临时挂载 `statusLine` JSON 回调并锁定 `editorMode: "default"`、`altScreenMode: "never"`、`showFeedbackSurvey: false`，不改写用户 `settings.json`；
//! - 每次 `statusLine` 回调写入独立原子命名文件，彻底消除 Windows 轮询读取与 `[IO.File]::Replace` 的共享锁冲突；
//! - 严格校验 `Rewind Conversation` 面板停留在 `> (current)`、目标末条消息摘要匹配且单次上移选中目标项后才确认回车，并结合排空窗口与终态稳态确认区分多轮原位回退与单轮清空新会话。

mod picker;

use super::acp::EnvConfig;
use super::quota_tui::{
    AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE, ReaderShutdownOutcome,
    WslTempDirCleanup, cleanup_wsl_dir_path_with_term_wait, hidden_conpty_command,
    join_pty_reader_bounded, normalize_trusted_workspace_path, run_wsl_file_command,
    wsl_temp_directory,
};
use anyhow::{Context, bail, ensure};
use base64::Engine;
use elves_core::harness_callbacks::{
    AGY_REWIND_DIR_ENV as SINK_DIR_ENV, AGY_STATUSLINE_MAX_OUTPUT as MAX_OUTPUT,
    AGY_STATUSLINE_SINK_ARG, resolve_callback_executable,
};
#[cfg(windows)]
use elves_core::windows_integration::ProcessJob;
pub(super) use picker::TargetSpec;
use picker::{
    Candidate, FocusedSlot, NavigationAction, PageSnapshot, PickerInspection, PickerScreenDiag,
    Target, TargetResolution, plan_navigation_step,
};
#[cfg(test)]
use picker::{Evidence, Focus};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::num::NonZeroU16;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const INIT_TIMEOUT: Duration = Duration::from_secs(25);
const PICKER_TIMEOUT: Duration = Duration::from_secs(10);
const SELECT_TIMEOUT: Duration = Duration::from_secs(4);
// 与实际 PTY 尺寸共用，中文宽字符和光标定位必须落在与官方终端相同的单元格上。
// 用户要求（2026-12-22）：保持 `ROWS = 40`；实测 Windows `agy 1.6.2`（`COLS = 160`）下 `/rewind`
// 末页固定显示 `floor((40 - 8) / 4) = 8` 项（最多 7 条消息 + `> (current)`），免翻页。
// 须与 `conversation.rs` 的 `Conversation::MAX_EDITABLE_TURNS` 联动核对。
const ROWS: NonZeroU16 = NonZeroU16::new(40).unwrap();
const COLS: NonZeroU16 = NonZeroU16::new(160).unwrap();
const MAX_NAV_CORRECTIONS: u8 = 6;
// 连续观察同一候选至少 120ms 再操作；300ms 仍读不全时每阶段最多请求一次无按键重绘。
const PICKER_SETTLE: Duration = Duration::from_millis(120);
const PICKER_REDRAW_AFTER: Duration = Duration::from_millis(300);
// 用户要求（2026-12-09）：修复长会话在历史流式加载完成前过早发送 `/rewind` 导致弹出静态空面板或半载残缺面板的问题。
// 实测 `agy` 首次回调 `statusLine(idle)` 时长会话仍停留在空白欢迎页，随后 0.6–2.8s 才集中流式渲染历史；
// 已渲染历史的小会话走 40ms 快速路径不增延迟，欢迎页或历史流突增时等待落稳后再发 `/rewind`。
const LOCAL_HISTORY_READY_TIMEOUT: Duration = Duration::from_millis(2500);
const WSL_HISTORY_READY_TIMEOUT: Duration = Duration::from_millis(3500);
const HISTORY_STREAM_QUIET_WINDOW: Duration = Duration::from_millis(150);
const FAST_PROMPT_READY_DELAY: Duration = Duration::from_millis(40);
// `agy` 已打开的 `/rewind` 面板为静态快照，不会随后台历史继续加载自动刷新；
// 仅在 `open_picker` 阶段遇到空面板或疑似半载不一致时，按 `Esc` 关闭并等历史落稳后重开 `/rewind`（最多 3 次）。
const MAX_PICKER_REOPEN_ATTEMPTS: u8 = 3;
const PICKER_EMPTY_REOPEN_SETTLE: Duration = Duration::from_millis(250);
const PICKER_CLOSE_TIMEOUT: Duration = Duration::from_millis(800);
const PICKER_REOPEN_MIN_WAIT: Duration = Duration::from_millis(350);
const PICKER_REOPEN_MAX_WAIT: Duration = Duration::from_millis(1800);
// 重开后至少为新面板预留 800ms（渲染 + PICKER_SETTLE 120ms），避免关面板耗尽预算后必定超时。
const PICKER_REOPEN_POST_RESERVE: Duration = Duration::from_millis(800);
const PICKER_REOPEN_MIN_REMAINING: Duration = Duration::from_millis(1600);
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
// 用户要求（2026-12-24）优化 AGY 历史消息编辑时长：
// 实测 `agy 1.6.4` TUI 启动内置 Language Server 后优雅退出固定耗时 2.8–3.9s，原 2500ms 同步等待导致
// 64/64 次真实编辑 100% 撞满 2.65s 超时后仍由 `Drop` 终止进程树；而 `RewoundInPlace` 在到达此处前已
// 完成 `statusLine` 新态确认与 300/900ms 稳态落盘窗口，同步路径改为短等 250ms 未自退即由 `Drop` 释放
// OS 级 `presence` 锁与 `.db` 句柄；后台异步路径（`ClearedToNewSession`）不阻塞用户，放宽至 4500ms 优雅退出。
const IN_PLACE_GRACEFUL_EXIT_TIMEOUT: Duration = Duration::from_millis(250);
const BACKGROUND_GRACEFUL_EXIT_TIMEOUT: Duration = Duration::from_millis(4500);
const REWIND_WSL_CLEANUP_TERM_WAIT_MS: u64 = 150;
pub(crate) const ONBOARDING_REQUIRED_ERROR_CODE: &str = "agyOnboardingRequired";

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

/// 记录 `/rewind` 分阶段脱敏诊断日志：仅允许实例 ID、会话 ID、阶段名、结果枚举、耗时、读线程处理方式、固定错误摘要、
/// 受限布尔/枚举轮询状态及结构化脱敏诊断（行列号、字节/字符计数、固定 UI 地标与解析枚举），
/// 严禁写入用户消息正文、`expected_text`、TUI 原始输出、statusLine JSON、邮箱或本机路径。
/// 用户要求（2026-12-09）：补充 `/rewind` 全阶段操作与画面解析脱敏日志，用于排查长会话下编辑末条消息失败或变慢原因。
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
    extra: Option<serde_json::Map<String, Value>>,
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
    if let Some(extra) = extra {
        for (key, value) in extra {
            detail.insert(key, value);
        }
    }
    let _ =
        crate::diagnostic_log::append_diagnostic_log("antigravity.rewind", Value::Object(detail));
}

/// 记录 `/rewind` 进入 PTY 前的准备阶段耗时与目标文本结构摘要（仅计数与毫秒耗时，不含正文）。
#[allow(clippy::too_many_arguments)]
pub(super) fn log_rewind_preflight(
    config: &EnvConfig,
    thread_id: &str,
    native_id: &str,
    prepare_elapsed: Duration,
    discover_lock_elapsed: Duration,
    close_runtime_elapsed: Duration,
    occupancy_check_elapsed: Duration,
    before_transcript_len: Option<u64>,
    expected_text: &str,
) {
    let target = Target::new(expected_text);
    let mut extra = serde_json::Map::new();
    extra.insert(
        "prepareMs".into(),
        json!(prepare_elapsed.as_millis() as u64),
    );
    extra.insert(
        "discoverLockWaitMs".into(),
        json!(discover_lock_elapsed.as_millis() as u64),
    );
    extra.insert(
        "closeRuntimeMs".into(),
        json!(close_runtime_elapsed.as_millis() as u64),
    );
    extra.insert(
        "occupancyCheckMs".into(),
        json!(occupancy_check_elapsed.as_millis() as u64),
    );
    if let Some(len) = before_transcript_len {
        extra.insert("beforeTranscriptBytes".into(), json!(len));
    }
    extra.insert("targetTextChars".into(), json!(target.text_chars()));
    extra.insert(
        "targetFirstLineChars".into(),
        json!(target.first_line_chars()),
    );
    extra.insert(
        "targetLineCount".into(),
        json!(expected_text.lines().count()),
    );
    log_rewind_event(
        config,
        thread_id,
        native_id,
        "preflight",
        Some("ready"),
        Some(
            prepare_elapsed
                + discover_lock_elapsed
                + close_runtime_elapsed
                + occupancy_check_elapsed,
        ),
        None,
        None,
        None,
        Some(extra),
    );
}

#[derive(Clone, Copy, Debug)]
struct PtyOutputStats {
    total_bytes: u64,
    total_chunks: u64,
    last_chunk_at: Option<Instant>,
    cursor_pos_queries: u32,
}

fn pty_delta_json(start: PtyOutputStats, end: PtyOutputStats, now: Instant) -> Value {
    let mut map = serde_json::Map::new();
    map.insert(
        "bytes".into(),
        json!(end.total_bytes.saturating_sub(start.total_bytes)),
    );
    map.insert(
        "chunks".into(),
        json!(end.total_chunks.saturating_sub(start.total_chunks)),
    );
    map.insert("totalBytes".into(), json!(end.total_bytes));
    map.insert("totalChunks".into(), json!(end.total_chunks));
    map.insert(
        "cursorPosQueries".into(),
        json!(
            end.cursor_pos_queries
                .saturating_sub(start.cursor_pos_queries)
        ),
    );
    if let Some(last) = end.last_chunk_at {
        map.insert(
            "lastOutputAgoMs".into(),
            json!(now.saturating_duration_since(last).as_millis() as u64),
        );
    }
    Value::Object(map)
}

fn screen_diag_json(diag: &PickerScreenDiag, cursor: (u16, u16)) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("nonEmptyRows".into(), json!(diag.non_empty_rows));
    map.insert("cursorRow".into(), json!(cursor.0));
    map.insert("cursorCol".into(), json!(cursor.1));
    map.insert("promptBarRows".into(), json!(diag.prompt_bar_rows));
    map.insert(
        "hasBottomPromptBar".into(),
        json!(diag.has_bottom_prompt_bar),
    );
    map.insert("isSplashOnly".into(), json!(diag.is_splash_only));
    map.insert("hasRewindCmd".into(), json!(diag.has_rewind_cmd));
    map.insert(
        "hasStatuslineMarker".into(),
        json!(diag.has_statusline_marker),
    );
    map.insert("hasHeaderAnywhere".into(), json!(diag.has_header_anywhere));
    map.insert("hasFooter".into(), json!(diag.has_footer));
    map.insert("hasEnterSelect".into(), json!(diag.has_enter_select));
    map.insert("hasEscCancel".into(), json!(diag.has_esc_cancel));
    map.insert(
        "hasCurrentAnywhere".into(),
        json!(diag.has_current_anywhere),
    );
    map.insert(
        "hasSelectedCurrent".into(),
        json!(diag.has_selected_current),
    );
    map.insert(
        "hasSelectedCurrentChevron".into(),
        json!(diag.has_selected_current_chevron),
    );
    map.insert(
        "hasPaginationBracket".into(),
        json!(diag.has_pagination_bracket),
    );
    map.insert("ageRows".into(), json!(diag.age_rows));
    map.insert("lastRowKind".into(), json!(diag.last_non_empty_row_kind));
    map.insert("parseReject".into(), json!(diag.parse_reject));
    if let Some(row) = diag.header_row {
        map.insert("headerRow".into(), json!(row));
    }
    if let Some(row) = diag.footer_row {
        map.insert("footerRow".into(), json!(row));
    }
    if let Some(row) = diag.prompt_after_footer_row {
        map.insert("promptAfterFooterRow".into(), json!(row));
    }
    if let Some(rows) = diag.menu_rows {
        map.insert("menuRows".into(), json!(rows));
    }
    if diag.menu_chevron_rows > 0 {
        map.insert("menuChevronRows".into(), json!(diag.menu_chevron_rows));
    }
    if let Some(gap) = diag.blank_gap_above_current {
        map.insert("blankGapAboveCurrent".into(), json!(gap));
    }
    if let Some(count) = diag.gutter_cursor_count {
        map.insert("gutterCursorCount".into(), json!(count));
    }
    if let Some(end) = diag.pagination_range_end {
        map.insert("paginationRangeEnd".into(), json!(end));
    }
    if let Some(total) = diag.pagination_total {
        map.insert("paginationTotal".into(), json!(total));
    }
    Value::Object(map)
}

#[cfg(test)]
fn candidate_diag_json(candidate: &Candidate) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("focus".into(), json!(candidate.focus.as_str()));
    map.insert("hasAge".into(), json!(candidate.has_age()));
    map.insert("gutter".into(), json!(candidate.gutter()));
    map.insert("labelChars".into(), json!(candidate.label_chars()));
    if let Some(total) = candidate.total() {
        map.insert("total".into(), json!(total));
    }
    Value::Object(map)
}

pub(super) async fn rewind_target_message(
    config: &EnvConfig,
    thread_id: &str,
    native_id: &str,
    cwd: &str,
    linux_cwd: &str,
    spec: &TargetSpec,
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
    let spec = spec.clone();
    tokio::task::spawn_blocking(move || {
        run_blocking(
            &config,
            &thread_id,
            &native_id,
            &cwd,
            &linux_cwd,
            &spec,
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
    spec: &TargetSpec,
    pty_ready: tokio::sync::oneshot::Sender<()>,
    occupancy_lease: Option<super::OwnedSessionLease>,
) -> anyhow::Result<RewindOutcome> {
    let start_at = Instant::now();
    let terminal =
        match RewindTerminal::start(config, thread_id, native_id, occupancy_lease, |directory| {
            build_command(config, native_id, cwd, linux_cwd, directory)
        }) {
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
                    None,
                );
                return Err(err);
            }
        };
    let mut ready_extra = serde_json::Map::new();
    ready_extra.insert("usesNativeSink".into(), json!(terminal.uses_native_sink));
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
        Some(ready_extra),
    );
    // 必须在 openpty（Windows CreatePseudoConsole）返回并建立好终端后才触发预热，
    // 避免 ConPTY 创建期间的临时可继承管道句柄被并发子进程继承。
    let _ = pty_ready.send(());
    terminal.execute(native_id, spec)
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
                        | '$'
                        | '*'
                        | '?'
                        | '['
                        | ']'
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

/// 构造本机（Windows / macOS）原生 `elves(-callback) --agy-statusline-sink <mode>` 无引号回调命令。
/// 目标路径通过既有环境变量（`ELVES_AGY_REWIND_DIR` / `ELVES_AGY_QUOTA_STATUS`）传递；
/// 命令串全程禁止出现双引号，依次优先：① 原路径本身无空格与 Shell 元字符；② Win32 8.3 短路径
/// （如 `C:\PROGRA~2\Elves\elves.exe`）；③ 子进程前置 `PATH` + 裸文件名（并确认工作目录无同名遮蔽）；
/// 均不满足时返回 `None` 自动退回平台脚本兜底（Windows PowerShell / POSIX `UNIX_SINK`）。
pub(super) fn native_local_sink_command(
    mode: &str,
    workspace_cwd: Option<&Path>,
) -> Option<NativeWindowsSinkCommand> {
    if !(cfg!(windows) || cfg!(target_os = "macos")) {
        return None;
    }
    // 用户要求后台 TUI 回调提速且零弹窗：统一通过 `resolve_callback_executable` 优先定位同目录的无窗口轻量回调器 `elves-callback`，缺失时回退主程序。
    let exe = resolve_callback_executable(crate::service::service_executable)?;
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
    let path_list_sep = if parent_raw.starts_with('/') {
        ':'
    } else {
        ';'
    };
    if parent_raw.is_empty()
        || parent_raw
            .chars()
            .any(|c| c == path_list_sep || matches!(c, '\r' | '\n' | '\0'))
    {
        return None;
    }
    Some(NativeWindowsSinkCommand {
        command: format!("{file_name} {AGY_STATUSLINE_SINK_ARG} {mode}"),
        prepend_path_dir: Some(parent.to_path_buf()),
    })
}

/// 判断 AGY 后台 TUI 输出中是否包含官方 `statusLine` 回调执行失败提示。
/// 由 `rewind_tui` 与 `quota_tui` 统一复用，防止两处状态栏错误判定口径分叉。
pub(super) fn is_statusline_error_output(output: &str) -> bool {
    elves_protocol_types::classify_antigravity_tui_output(output)
        == elves_protocol_types::ElvesErrorKind::CliStatuslineError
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

// 兼容 GNU `date +%s%3N` 与 macOS BSD `/bin/date`（BSD `date +%s%3N` 退出码为 0 但输出字面量 `...3N`，通过纯 POSIX `case` 拦截非纯数字回落秒级 `000`）。
const UNIX_SINK: &str = r#"umask 077; d="$ELVES_AGY_REWIND_DIR"; raw_ts=$(date +%s%3N 2>/dev/null || true); case "$raw_ts" in *[!0-9]*|"") ts="$(date +%s)000" ;; *) ts="$raw_ts" ;; esac; rnd=$(od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n'); id=$(printf '%016s-%s-%s' "$ts" "$$" "${rnd:-0}"); tmp="$d/.tmp-$id"; dst="$d/status-$id.json"; cat > "$tmp" && mv -f "$tmp" "$dst"; printf elves-rewind"#;

fn rewind_settings_with_kind(
    is_local: bool,
    workspace_cwd: Option<&Path>,
) -> (String, bool, Option<std::path::PathBuf>) {
    let (command, uses_native_sink, prepend_path_dir) = if is_local {
        if let Some(native) = native_local_sink_command("rewind", workspace_cwd) {
            (native.command, true, native.prepend_path_dir)
        } else if cfg!(windows) {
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
        } else {
            (UNIX_SINK.to_owned(), false, None)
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
    crate::instances::validate_instance_env_config(config)?;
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
        rewind_settings_with_kind(config.is_local(), local_cwd.as_deref());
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
        cmd = hidden_conpty_command(crate::wsl_gateway::resolve_wsl_executable());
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

struct HistoryReadyOutcome {
    prompt_bar_ready: bool,
    waited_for_history: bool,
    reason: &'static str,
    elapsed: Duration,
    inspection: PickerInspection,
    cursor: (u16, u16),
}

struct RewindOutput {
    recent: Vec<u8>,
    screen: vt100::Parser,
    total_bytes: u64,
    total_chunks: u64,
    last_chunk_at: Option<Instant>,
    cursor_pos_queries: u32,
}

impl RewindOutput {
    fn new() -> Self {
        Self {
            recent: Vec::new(),
            screen: vt100::Parser::new(ROWS, COLS, 0),
            total_bytes: 0,
            total_chunks: 0,
            last_chunk_at: None,
            cursor_pos_queries: 0,
        }
    }

    fn process(&mut self, chunk: &[u8]) {
        // 用户要求：菜单按屏幕位置读取。VT 状态自进程启动起连续保存，跨读块的光标指令和 UTF-8 不能拆开解码。
        self.screen.process(chunk);
        self.total_bytes = self.total_bytes.saturating_add(chunk.len() as u64);
        self.total_chunks = self.total_chunks.saturating_add(1);
        self.last_chunk_at = Some(Instant::now());
        self.recent.extend_from_slice(chunk);
        if self.recent.len() > MAX_OUTPUT {
            self.recent.drain(..self.recent.len() - MAX_OUTPUT);
        }
    }

    fn stats(&self) -> PtyOutputStats {
        PtyOutputStats {
            total_bytes: self.total_bytes,
            total_chunks: self.total_chunks,
            last_chunk_at: self.last_chunk_at,
            cursor_pos_queries: self.cursor_pos_queries,
        }
    }
}

struct RewindTerminal {
    config: EnvConfig,
    thread_id: String,
    native_id: String,
    uses_native_sink: bool,
    child: Box<dyn Child + Send + Sync>,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    output: Arc<Mutex<RewindOutput>>,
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
        occupancy_lease: Option<super::OwnedSessionLease>,
        command: impl FnOnce(&Path) -> anyhow::Result<(CommandBuilder, bool)>,
    ) -> anyhow::Result<Self> {
        let lease = super::agy_update::lease(config);
        let directory = tempfile::Builder::new()
            .prefix("elves-agy-rewind-")
            .tempdir()?;
        // 全程无窗口运行：Windows 通过 ConPTY、Unix 通过 PTY 启动官方 CLI，禁止可见终端弹窗。
        let pair = portable_pty::native_pty_system()
            .openpty(PtySize {
                rows: ROWS.get(),
                cols: COLS.get(),
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("无法创建 AGY /rewind 后台伪终端")?;
        let mut reader = pair.master.try_clone_reader()?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer()?));
        let (command, uses_native_sink) = command(directory.path())?;
        if !config.is_local() {
            crate::wsl_gateway::wake_policy::check_wsl_wake_sync(
                &config.distribution,
                crate::wsl_gateway::WakePolicy::AllowWake(
                    crate::wsl_gateway::WakeReason::UserSendOrCreate,
                ),
            )?;
        }
        let mut child = pair
            .slave
            .spawn_command(command)
            .context("无法启动 AGY 后台 TUI 执行 /rewind")?;
        drop(pair.slave);
        let mut wsl_cleanup = WslTempDirCleanup::new(config, directory.path());
        let teardown_start_child =
            |child: &mut Box<dyn portable_pty::Child + Send + Sync>,
             wsl_cleanup: &mut WslTempDirCleanup,
             #[cfg(windows)] job: Option<&ProcessJob>| {
                let fallback = |c: &mut (dyn portable_pty::Child + Send + Sync)| {
                    #[cfg(windows)]
                    if let Some(j) = job {
                        j.terminate();
                    }
                    let _ = c.kill();
                    let _ = c.wait();
                };
                // OPT-046：WSL 实例启动回滚同样必须先按 Token 清理 Linux 侧再等桥接自然退出，
                // 仅未退出时才强杀 Windows 侧，避免制造 Interop 孤儿与 VMBus 泄漏。
                if !config.is_local() {
                    teardown_wsl_pty_child(
                        child.as_mut(),
                        |_| {
                            if let Some(path) =
                                super::quota_tui::wsl_temp_directory(directory.path())
                            {
                                cleanup_wsl_dir_path_with_term_wait(
                                    config,
                                    &path,
                                    REWIND_WSL_CLEANUP_TERM_WAIT_MS,
                                );
                            }
                            wsl_cleanup.disarm();
                        },
                        |c| matches!(c.try_wait(), Ok(Some(_))),
                        fallback,
                        Duration::from_millis(600),
                    );
                } else {
                    fallback(child.as_mut());
                }
            };
        #[cfg(windows)]
        let job = match child
            .as_raw_handle()
            .context("AGY 后台进程句柄不可用")
            .and_then(|handle| ProcessJob::attach(handle, false))
        {
            Ok(job) => job,
            Err(error) => {
                teardown_start_child(
                    &mut child,
                    &mut wsl_cleanup,
                    #[cfg(windows)]
                    None,
                );
                drop(reader);
                drop(writer);
                drop(pair.master);
                return Err(error);
            }
        };
        let output = Arc::new(Mutex::new(RewindOutput::new()));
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
                    let answered_cpr = if tail.windows(4).any(|p| p == b"\x1b[6n") {
                        let mut guard = input.lock().unwrap_or_else(|e| e.into_inner());
                        let _ = guard.write_all(b"\x1b[1;1R");
                        true
                    } else {
                        false
                    };
                    if tail.len() > 3 {
                        tail.drain(..tail.len() - 3);
                    }
                    let mut out = sink.lock().unwrap_or_else(|e| e.into_inner());
                    if answered_cpr {
                        out.cursor_pos_queries = out.cursor_pos_queries.saturating_add(1);
                    }
                    out.process(&chunk[..n]);
                }
            });
        let reader = match pump {
            Ok(reader) => reader,
            Err(error) => {
                teardown_start_child(
                    &mut child,
                    &mut wsl_cleanup,
                    #[cfg(windows)]
                    Some(&job),
                );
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
        strip_ansi(&self.output.lock().unwrap_or_else(|e| e.into_inner()).recent)
    }

    fn clear_output(&self) {
        // 仅清空用于错误和回退完成检测的阶段增量，不清除终端可见画面。
        self.output
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .recent
            .clear();
    }

    fn output_stats(&self) -> PtyOutputStats {
        self.output
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stats()
    }

    fn inspect_screen(&self) -> (PickerInspection, (u16, u16)) {
        let (_, inspection, cursor) = self.inspect_screen_with_contents();
        (inspection, cursor)
    }

    fn inspect_screen_with_contents(&self) -> (String, PickerInspection, (u16, u16)) {
        let output = self.output.lock().unwrap_or_else(|e| e.into_inner());
        let screen = output.screen.screen();
        let cursor = screen.cursor_position();
        let contents = screen.contents();
        drop(output);
        let inspection = Candidate::inspect(&contents);
        (contents, inspection, cursor)
    }

    fn candidate(&self) -> Option<Candidate> {
        self.inspect_screen().0.candidate
    }

    fn resize(&self, cols: NonZeroU16) {
        if let Some(master) = self.master.as_ref() {
            // 不持有读线程的屏幕锁调用 ConPTY：resize 期间子进程仍需排空输出。
            let old = {
                let mut output = self.output.lock().unwrap_or_else(|e| e.into_inner());
                let old = output.screen.screen().size().1;
                output.screen.set_size(ROWS, cols);
                old
            };
            let size = PtySize {
                rows: ROWS.get(),
                cols: cols.get(),
                pixel_width: 0,
                pixel_height: 0,
            };
            if master.resize(size).is_err() {
                self.output
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .screen
                    .set_size(ROWS, old);
            }
        }
    }

    /// 触发一次无按键副作用的伪终端尺寸抖动（160 -> 159 -> 160），
    /// 迫使 Windows ConPTY / 官方 TUI 退出差量缓存并全量重绘当前主输入区横线（`────`）。
    fn trigger_redraw_resize(&self) {
        self.resize(NonZeroU16::new(COLS.get() - 1).unwrap());
        std::thread::sleep(Duration::from_millis(30));
        self.resize(COLS);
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
                !is_statusline_error_output(&plain),
                "AGY 官方 statusLine 回调执行失败，无法确认 /rewind 状态"
            );
        }
        Ok(())
    }

    fn drain_inflight_callbacks(&mut self) -> anyhow::Result<(Option<String>, u32)> {
        // 确认回车前等待在途的阶段 2/3 statusLine 回调落盘静止，避免迟到旧回调污染阶段 4 终态判定。
        let mut last_token = self.snapshot().map(|(_, token)| token);
        let mut changes = 0u32;
        let mut last_change = Instant::now();
        let quiet = self.quiet_before_confirm();
        let deadline = Instant::now() + self.max_drain_before_confirm();
        while Instant::now() < deadline {
            self.check_alive("等待回调稳定", true)?;
            let current = self.snapshot().map(|(_, token)| token);
            if current != last_token {
                last_token = current;
                changes = changes.saturating_add(1);
                last_change = Instant::now();
            } else if last_change.elapsed() >= quiet {
                break;
            }
            std::thread::sleep(self.poll_interval());
        }
        Ok((last_token, changes))
    }

    /// 返回优雅退出按键序列（每步为 `(发送字节, 发送后等待毫秒)`）与进程自退等待上限。
    /// `Esc` 与 `Ctrl+C` 必须分离发送（粘连 `b"\x1b\x03"` 会被 Ink 解析器吞掉首次退出），
    /// 且严禁发送回车，避免误提交回填进输入框的旧消息。
    fn graceful_exit_plan(relaxed: bool) -> (u64, &'static [(&'static [u8], u64)], Duration, u64) {
        static IN_PLACE_STEPS: &[(&[u8], u64)] = &[(b"\x1b", 40), (b"\x03", 60), (b"\x03", 0)];
        static BACKGROUND_STEPS: &[(&[u8], u64)] =
            &[(b"\x1b", 60), (b"\x03", 220), (b"\x03", 220), (b"\x03", 0)];
        if relaxed {
            (250, BACKGROUND_STEPS, BACKGROUND_GRACEFUL_EXIT_TIMEOUT, 50)
        } else {
            (50, IN_PLACE_STEPS, IN_PLACE_GRACEFUL_EXIT_TIMEOUT, 20)
        }
    }

    fn graceful_exit_and_drop(mut self, relaxed: bool) {
        let (initial_wait, steps, exit_timeout, poll_ms) = Self::graceful_exit_plan(relaxed);
        std::thread::sleep(Duration::from_millis(initial_wait));
        for &(bytes, delay_ms) in steps {
            if matches!(self.child.try_wait(), Ok(Some(_)) | Err(_)) {
                drop(self);
                return;
            }
            let _ = self.send(bytes);
            if delay_ms > 0 {
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
        }
        let exit_deadline = Instant::now() + exit_timeout;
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
        self.log_phase_detail(
            phase,
            outcome,
            elapsed,
            reader_handling,
            error_summary,
            None,
            None,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn log_phase_detail(
        &self,
        phase: &'static str,
        outcome: Option<&'static str>,
        elapsed: Option<Duration>,
        reader_handling: Option<&'static str>,
        error_summary: Option<&'static str>,
        poll_diag: Option<&RewindPollDiag>,
        extra: Option<serde_json::Map<String, Value>>,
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
            extra,
        );
    }

    fn snapshot_poll_diag(&self, native_id: &str) -> RewindPollDiag {
        if let Some((value, _)) = self.snapshot() {
            let conv = value["conversation_id"].as_str().unwrap_or("");
            RewindPollDiag {
                has_snapshot: true,
                is_fresh: None,
                agent_state: Some(sanitized_agent_state(&value)),
                conversation_matches: Some(conv == native_id),
                conversation_empty: Some(conv.is_empty()),
                tool_confirmation_pending: Some(value["tool_confirmation_pending"] == true),
                picker_open: None,
                has_completed_prompt: None,
            }
        } else {
            RewindPollDiag::default()
        }
    }

    fn history_ready_timeout(&self) -> Duration {
        if self.config.is_local() {
            LOCAL_HISTORY_READY_TIMEOUT
        } else {
            WSL_HISTORY_READY_TIMEOUT
        }
    }

    /// 等待 `agy` 终端离开空白欢迎页、底部输入区横线绘出且历史流式输出落稳后再发送 `/rewind`。
    /// 小会话进入时历史已在屏上且 PTY 安静，40ms 快速返回不增延迟；大/长会话等流式历史渲染完成再发指令。
    fn wait_for_history_ready_before_rewind(&mut self) -> anyhow::Result<HistoryReadyOutcome> {
        let started = Instant::now();
        let deadline = started + self.history_ready_timeout();
        let initial_stats = self.output_stats();
        let mut saw_splash_or_burst = false;
        loop {
            self.check_alive("等待历史加载", true)?;
            let (inspection, cursor) = self.inspect_screen();
            let stats = self.output_stats();
            let now = Instant::now();
            if inspection.candidate.is_some() {
                return Ok(HistoryReadyOutcome {
                    prompt_bar_ready: inspection.diag.has_bottom_prompt_bar,
                    waited_for_history: saw_splash_or_burst,
                    reason: "unexpected_picker",
                    elapsed: started.elapsed(),
                    inspection,
                    cursor,
                });
            }
            let is_splash = inspection.diag.is_splash_only;
            let has_bar = inspection.diag.has_bottom_prompt_bar;
            let bytes_since_start = stats.total_bytes.saturating_sub(initial_stats.total_bytes);
            let quiet_for = stats
                .last_chunk_at
                .map_or(HISTORY_STREAM_QUIET_WINDOW, |t| {
                    now.saturating_duration_since(t)
                });
            if is_splash || !has_bar || bytes_since_start >= 1024 {
                saw_splash_or_burst = true;
            }
            if !saw_splash_or_burst && has_bar && !is_splash {
                std::thread::sleep(FAST_PROMPT_READY_DELAY);
                let (after_inspection, after_cursor) = self.inspect_screen();
                if after_inspection.candidate.is_some() {
                    return Ok(HistoryReadyOutcome {
                        prompt_bar_ready: after_inspection.diag.has_bottom_prompt_bar,
                        waited_for_history: false,
                        reason: "unexpected_picker",
                        elapsed: started.elapsed(),
                        inspection: after_inspection,
                        cursor: after_cursor,
                    });
                }
                let after_stats = self.output_stats();
                if after_stats.total_bytes.saturating_sub(stats.total_bytes) < 1024
                    && after_inspection.diag.has_bottom_prompt_bar
                    && !after_inspection.diag.is_splash_only
                {
                    return Ok(HistoryReadyOutcome {
                        prompt_bar_ready: true,
                        waited_for_history: false,
                        reason: "fast_ready",
                        elapsed: started.elapsed(),
                        inspection: after_inspection,
                        cursor: after_cursor,
                    });
                }
                saw_splash_or_burst = true;
                continue;
            }
            if saw_splash_or_burst
                && has_bar
                && !is_splash
                && quiet_for >= HISTORY_STREAM_QUIET_WINDOW
            {
                return Ok(HistoryReadyOutcome {
                    prompt_bar_ready: true,
                    waited_for_history: true,
                    reason: "history_settled",
                    elapsed: started.elapsed(),
                    inspection,
                    cursor,
                });
            }
            if now >= deadline {
                let reason = if is_splash {
                    "splash_timeout"
                } else if !has_bar {
                    "no_prompt_bar_timeout"
                } else {
                    "stream_busy_timeout"
                };
                return Ok(HistoryReadyOutcome {
                    prompt_bar_ready: has_bar,
                    waited_for_history: true,
                    reason,
                    elapsed: started.elapsed(),
                    inspection,
                    cursor,
                });
            }
            std::thread::sleep(self.poll_interval());
        }
    }

    /// 仅在 `open_picker` 阶段遇到静态空面板或疑似半载旧列表时调用：
    /// 先发 `Esc` 确认面板关闭并回到主输入区，扣除关面板耗时并预留重开后稳态窗口，
    /// 等待后台历史流输出落稳且再次复核已处于主输入区后，才重发 `\x15/rewind\r` 拉取最新列表。
    fn reopen_picker(&mut self, remaining_budget: Duration) -> anyhow::Result<bool> {
        let reopen_started = Instant::now();
        self.send(b"\x1b")?;
        let close_deadline = Instant::now() + PICKER_CLOSE_TIMEOUT.min(remaining_budget);
        let mut closed = false;
        while Instant::now() < close_deadline {
            self.check_alive("关闭残缺 /rewind 面板", true)?;
            let (inspection, _) = self.inspect_screen();
            if picker::is_picker_closed_to_prompt(&inspection.diag)
                && inspection.candidate.is_none()
            {
                closed = true;
                break;
            }
            std::thread::sleep(self.poll_interval());
        }
        if !closed {
            return Ok(false);
        }
        let remaining_after_close = remaining_budget.saturating_sub(reopen_started.elapsed());
        if remaining_after_close < PICKER_REOPEN_POST_RESERVE {
            return Ok(false);
        }
        let wait_budget = remaining_after_close.saturating_sub(PICKER_REOPEN_POST_RESERVE);
        let max_wait = PICKER_REOPEN_MAX_WAIT.min(wait_budget);
        let min_wait = PICKER_REOPEN_MIN_WAIT.min(max_wait);
        let wait_started = Instant::now();
        while wait_started.elapsed() < max_wait {
            self.check_alive("重开 /rewind 前等待历史流", true)?;
            let (inspection, _) = self.inspect_screen();
            let stats = self.output_stats();
            let now = Instant::now();
            let quiet_for = stats
                .last_chunk_at
                .map_or(HISTORY_STREAM_QUIET_WINDOW, |t| {
                    now.saturating_duration_since(t)
                });
            if wait_started.elapsed() >= min_wait
                && !inspection.diag.is_splash_only
                && picker::is_picker_closed_to_prompt(&inspection.diag)
                && inspection.candidate.is_none()
                && quiet_for >= HISTORY_STREAM_QUIET_WINDOW
            {
                break;
            }
            std::thread::sleep(self.poll_interval());
        }
        // 发送 `/rewind` 前强制复核仍处于主输入态而非已打开面板，防止误向菜单发送回车。
        let (pre_send, _) = self.inspect_screen();
        if !picker::is_picker_closed_to_prompt(&pre_send.diag) || pre_send.candidate.is_some() {
            return Ok(false);
        }
        self.clear_output();
        self.send(b"\x15/rewind\r")?;
        Ok(true)
    }

    fn inspect_page(&self) -> (picker::PageInspection, (u16, u16)) {
        let output = self.output.lock().unwrap_or_else(|e| e.into_inner());
        let screen = output.screen.screen();
        (
            PageSnapshot::inspect(&screen.contents()),
            screen.cursor_position(),
        )
    }

    fn wait_for_opened_page(
        &mut self,
        native_id: &str,
        spec: &TargetSpec,
    ) -> anyhow::Result<(PageSnapshot, usize)> {
        let started = Instant::now();
        let pty_start = self.output_stats();
        let mut attempt_started = started;
        let mut observed: Option<(PageSnapshot, TargetResolution)> = None;
        let mut changed_at = started;
        let mut redrawn = false;
        let mut reopen_attempts: u8 = 0;
        let mut reopen_aborted = false;
        let mut empty_picker_since: Option<Instant> = None;
        let mut last_mismatch: Option<(PageSnapshot, TargetResolution)> = None;
        let mut confirmed_mismatch = false;
        loop {
            if let Err(err) = self.check_alive("核对 /rewind 面板", true) {
                let (inspection, cursor) = self.inspect_page();
                let mut extra = serde_json::Map::new();
                extra.insert("expectedOffset".into(), json!(spec.expected_offset));
                extra.insert("reopenAttempts".into(), json!(reopen_attempts));
                extra.insert(
                    "pty".into(),
                    pty_delta_json(pty_start, self.output_stats(), Instant::now()),
                );
                extra.insert("screen".into(), screen_diag_json(&inspection.diag, cursor));
                self.log_phase_detail(
                    "open_picker",
                    Some("failed"),
                    Some(started.elapsed()),
                    None,
                    Some("AGY 后台 TUI 在核对回退目标时退出或回调失败"),
                    None,
                    Some(extra),
                );
                return Err(err);
            }
            let (inspection, cursor) = self.inspect_page();
            let diag = &inspection.diag;
            let is_empty_static_picker = diag.parse_reject == "no_entry_above_current"
                && diag.has_header_anywhere
                && diag.has_footer
                && diag.has_selected_current;
            let is_splash_now = diag.is_splash_only;
            let cur_state = inspection
                .page
                .filter(|p| p.focused == FocusedSlot::Current)
                .map(|p| {
                    let res = p.resolve_target(spec);
                    (p, res)
                });
            let now = Instant::now();
            if cur_state != observed {
                observed = cur_state;
                changed_at = now;
            }
            let settled = now.duration_since(changed_at) >= PICKER_SETTLE;
            if settled
                && let Some((page, TargetResolution::Resolved(target_idx))) = observed.clone()
            {
                let mut extra = serde_json::Map::new();
                extra.insert("expectedOffset".into(), json!(spec.expected_offset));
                extra.insert("targetIdx".into(), json!(target_idx));
                extra.insert("entryCount".into(), json!(page.entries.len()));
                extra.insert("total".into(), json!(page.total));
                extra.insert("reopenAttempts".into(), json!(reopen_attempts));
                extra.insert("redrawn".into(), json!(redrawn));
                extra.insert(
                    "pty".into(),
                    pty_delta_json(pty_start, self.output_stats(), now),
                );
                self.log_phase_detail(
                    "open_picker",
                    Some("matched"),
                    Some(started.elapsed()),
                    None,
                    None,
                    None,
                    Some(extra),
                );
                return Ok((page, target_idx));
            }
            let remaining = PICKER_TIMEOUT.saturating_sub(now.duration_since(started));
            if is_empty_static_picker {
                let since = *empty_picker_since.get_or_insert(now);
                if !reopen_aborted
                    && reopen_attempts < MAX_PICKER_REOPEN_ATTEMPTS
                    && now.duration_since(since) >= PICKER_EMPTY_REOPEN_SETTLE
                    && remaining >= PICKER_REOPEN_MIN_REMAINING
                {
                    if self.reopen_picker(remaining)? {
                        reopen_attempts += 1;
                        observed = None;
                        changed_at = Instant::now();
                        attempt_started = changed_at;
                        redrawn = false;
                        empty_picker_since = None;
                        continue;
                    }
                    reopen_aborted = true;
                }
            } else {
                empty_picker_since = None;
            }
            if settled
                && matches!(
                    observed.as_ref().map(|(_, r)| r),
                    Some(TargetResolution::Mismatch(_) | TargetResolution::Ambiguous(_))
                )
            {
                let same_as_prev = last_mismatch.is_some() && last_mismatch == observed;
                if same_as_prev && reopen_attempts >= 1 && !is_splash_now {
                    confirmed_mismatch = true;
                } else if !reopen_aborted
                    && reopen_attempts < MAX_PICKER_REOPEN_ATTEMPTS
                    && remaining >= PICKER_REOPEN_MIN_REMAINING
                {
                    last_mismatch = observed.take();
                    if self.reopen_picker(remaining)? {
                        reopen_attempts += 1;
                        changed_at = Instant::now();
                        attempt_started = changed_at;
                        redrawn = false;
                        empty_picker_since = None;
                        continue;
                    }
                    reopen_aborted = true;
                    observed = last_mismatch.take();
                }
            }
            if confirmed_mismatch || now.duration_since(started) >= PICKER_TIMEOUT {
                let plain_before_esc = self.plain_output();
                let _ = self.send(b"\x1b");
                let (outcome, reason) = match observed.as_ref().map(|(_, r)| *r) {
                    Some(TargetResolution::Mismatch("target_not_on_last_page")) => (
                        "out_of_page",
                        "目标消息不在当前 /rewind 末页可见范围内（不执行自动翻页），未执行回退",
                    ),
                    Some(TargetResolution::Ambiguous(_)) => (
                        "ambiguous",
                        "Antigravity /rewind 面板存在多条相同文本且无法唯一确认目标消息，未执行回退",
                    ),
                    Some(TargetResolution::Mismatch(_)) => (
                        "mismatch",
                        "Antigravity /rewind 面板中的目标消息与预期编辑目标不一致，未执行回退",
                    ),
                    None if is_no_rewindable_messages(&plain_before_esc) => {
                        ("empty", "Antigravity 原生会话没有可回退的历史消息")
                    }
                    _ => (
                        "unconfirmed",
                        "无法确认 Antigravity /rewind 面板中的目标消息，未执行回退",
                    ),
                };
                let mut extra = serde_json::Map::new();
                extra.insert("expectedOffset".into(), json!(spec.expected_offset));
                extra.insert("reopenAttempts".into(), json!(reopen_attempts));
                extra.insert("screen".into(), screen_diag_json(diag, cursor));
                if let Some((_, res)) = observed.as_ref() {
                    extra.insert("resolution".into(), json!(res.as_str()));
                }
                let poll_diag = self.snapshot_poll_diag(native_id);
                self.log_phase_detail(
                    "open_picker",
                    Some(outcome),
                    Some(started.elapsed()),
                    None,
                    Some(reason),
                    Some(&poll_diag),
                    Some(extra),
                );
                bail!("{reason}");
            }
            if !redrawn
                && empty_picker_since.is_none()
                && now.duration_since(attempt_started) >= PICKER_REDRAW_AFTER
            {
                self.trigger_redraw_resize();
                observed = None;
                changed_at = Instant::now();
                redrawn = true;
            }
            std::thread::sleep(self.poll_interval());
        }
    }

    /// 闭环导航至目标条目：首轮按当前位置批量发送方向键减少多条编辑延迟，
    /// 随后回读真实光标位置；若出现少移/过冲（按键丢失或连发），自动按偏差反向纠偏（最多 `MAX_NAV_CORRECTIONS` 轮），
    /// 面板内容中途变化时重新校验唯一匹配；无法收敛则按 `Esc` 取消。
    fn navigate_to_target(
        &mut self,
        native_id: &str,
        spec: &TargetSpec,
        opened: &PageSnapshot,
        initial_target_idx: usize,
    ) -> anyhow::Result<(PageSnapshot, usize)> {
        let mut target_idx = initial_target_idx;
        let initial_delta = opened.entries.len().saturating_sub(target_idx).max(1);
        let timeout = if initial_delta <= 1 {
            SELECT_TIMEOUT
        } else {
            SELECT_TIMEOUT + Duration::from_millis((initial_delta as u64).saturating_mul(250))
        };
        let started = Instant::now();
        let mut correction_round: u8 = 0;
        let mut last_action = NavigationAction::MoveUp(initial_delta);
        self.clear_output();
        if let Err(err) = self.send(&b"\x1b[A".repeat(initial_delta)) {
            self.log_phase(
                "select_target",
                Some("failed"),
                Some(started.elapsed()),
                None,
                Some("向 /rewind 面板发送初始上移按键失败"),
            );
            return Err(err);
        }
        let mut observed: Option<PageSnapshot> = None;
        let mut changed_at = Instant::now();
        let mut redrawn = false;
        let mut last_send_at = changed_at;
        loop {
            self.check_alive("定位 /rewind 目标条目", true)?;
            let (inspection, cursor) = self.inspect_page();
            let now = Instant::now();
            if inspection.page != observed {
                observed = inspection.page;
                changed_at = now;
            }
            let settled = now.duration_since(changed_at) >= PICKER_SETTLE;
            if settled && let Some(ref page) = observed {
                // 若面板条目列表或总条数在导航途中变化，重新按多信号校验目标位置。
                if !page.same_layout(opened) {
                    match page.resolve_target(spec) {
                        TargetResolution::Resolved(new_idx) => target_idx = new_idx,
                        res => {
                            let _ = self.send(b"\x1b");
                            let reason = match res {
                                TargetResolution::Mismatch(_) => {
                                    "Antigravity /rewind 面板中的目标消息与预期编辑目标不一致，未执行回退"
                                }
                                _ => {
                                    "导航期间 Antigravity /rewind 面板内容发生变化且无法唯一确认目标，未执行回退"
                                }
                            };
                            let mut extra = serde_json::Map::new();
                            extra.insert("resolution".into(), json!(res.as_str()));
                            extra.insert(
                                "screen".into(),
                                screen_diag_json(&inspection.diag, cursor),
                            );
                            self.log_phase_detail(
                                "select_target",
                                Some("layout_changed"),
                                Some(started.elapsed()),
                                None,
                                Some(reason),
                                None,
                                Some(extra),
                            );
                            bail!("{reason}");
                        }
                    }
                }
                match plan_navigation_step(
                    page.focused,
                    page.entries.len(),
                    target_idx,
                    correction_round,
                ) {
                    NavigationAction::Confirm => {
                        let mut extra = serde_json::Map::new();
                        extra.insert("expectedOffset".into(), json!(spec.expected_offset));
                        extra.insert("targetIdx".into(), json!(target_idx));
                        extra.insert("initialDelta".into(), json!(initial_delta));
                        extra.insert("correctionRounds".into(), json!(correction_round));
                        extra.insert("redrawn".into(), json!(redrawn));
                        self.log_phase_detail(
                            "select_target",
                            Some("matched"),
                            Some(started.elapsed()),
                            None,
                            None,
                            None,
                            Some(extra),
                        );
                        return Ok((page.clone(), target_idx));
                    }
                    action => {
                        if correction_round >= MAX_NAV_CORRECTIONS {
                            let _ = self.send(b"\x1b");
                            let reason =
                                "Antigravity /rewind 光标未能稳定停留在目标消息上，未执行回退";
                            let mut extra = serde_json::Map::new();
                            extra.insert("correctionRounds".into(), json!(correction_round));
                            extra.insert("focused".into(), json!(page.focused.as_str()));
                            extra.insert("targetIdx".into(), json!(target_idx));
                            self.log_phase_detail(
                                "select_target",
                                Some("unconverged"),
                                Some(started.elapsed()),
                                None,
                                Some(reason),
                                None,
                                Some(extra),
                            );
                            bail!("{reason}");
                        }
                        let seq: Vec<u8> = match action {
                            NavigationAction::MoveUp(n) => b"\x1b[A".repeat(n),
                            NavigationAction::MoveDown(n) => b"\x1b[B".repeat(n),
                            NavigationAction::Confirm => unreachable!(),
                        };
                        correction_round = correction_round.saturating_add(1);
                        last_action = action;
                        self.clear_output();
                        self.send(&seq)?;
                        observed = None;
                        changed_at = Instant::now();
                        last_send_at = changed_at;
                        redrawn = false;
                        continue;
                    }
                }
            }
            if now.duration_since(started) >= timeout {
                let _ = self.send(b"\x1b");
                let reason = "无法确认 Antigravity /rewind 选中的目标消息，未执行回退";
                let mut extra = serde_json::Map::new();
                extra.insert("expectedOffset".into(), json!(spec.expected_offset));
                extra.insert("targetIdx".into(), json!(target_idx));
                extra.insert("correctionRounds".into(), json!(correction_round));
                extra.insert("lastAction".into(), json!(format!("{last_action:?}")));
                extra.insert("screen".into(), screen_diag_json(&inspection.diag, cursor));
                let poll_diag = self.snapshot_poll_diag(native_id);
                self.log_phase_detail(
                    "select_target",
                    Some("unconfirmed"),
                    Some(started.elapsed()),
                    None,
                    Some(reason),
                    Some(&poll_diag),
                    Some(extra),
                );
                bail!("{reason}");
            }
            if !redrawn && now.duration_since(last_send_at) >= PICKER_REDRAW_AFTER {
                self.trigger_redraw_resize();
                observed = None;
                changed_at = Instant::now();
                redrawn = true;
            }
            std::thread::sleep(self.poll_interval());
        }
    }

    fn execute(mut self, native_id: &str, spec: &TargetSpec) -> anyhow::Result<RewindOutcome> {
        let execute_started = Instant::now();
        // 阶段 1：等待目标会话恢复并进入空闲可交互态（含带待审阅 Artifact 时的 `reviewing`）；
        // 若首次在 TUI 打开该目录触发信任提示，按确认继续。
        let init_started = Instant::now();
        let init_pty_start = self.output_stats();
        let init_deadline = init_started + INIT_TIMEOUT;
        let mut trust_confirmed = false;
        let mut init_snapshot_changes = 0u32;
        let mut init_last_token: Option<String> = None;
        let ready_agent_state;
        loop {
            if let Err(err) = self.check_alive("初始化", true) {
                let (inspection, cursor) = self.inspect_screen();
                let mut extra = serde_json::Map::new();
                extra.insert("usesNativeSink".into(), json!(self.uses_native_sink));
                extra.insert("trustConfirmed".into(), json!(trust_confirmed));
                extra.insert("snapshotChanges".into(), json!(init_snapshot_changes));
                extra.insert(
                    "pty".into(),
                    pty_delta_json(init_pty_start, self.output_stats(), Instant::now()),
                );
                extra.insert("screen".into(), screen_diag_json(&inspection.diag, cursor));
                self.log_phase_detail(
                    "init",
                    Some("failed"),
                    Some(init_started.elapsed()),
                    None,
                    Some("AGY 后台 TUI 在初始化阶段退出或回调失败"),
                    None,
                    Some(extra),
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
            let init_diag = if let Some((value, token)) = self.snapshot() {
                if init_last_token.as_deref() != Some(token.as_str()) {
                    init_last_token = Some(token);
                    init_snapshot_changes = init_snapshot_changes.saturating_add(1);
                }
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
                    ready_agent_state = sanitized_agent_state(&value);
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
            // 用户确认方案 1（2026-12-10）：仅通过 `agy acp --login` 登录后从未运行过交互式 TUI 的实例，
            // 启动 `agy` 会停在首次引导向导（配色选择 / 安全提示）且 `agent_state` 长期停在 `"initializing"`。
            // 仅扫描当前终端可见屏（而非追加式 `recent` 缓冲，防止 `--resume` 历史对话文本污染），
            // 并以 `agent_state == "initializing"` + `!has_bottom_prompt_bar` + 首次引导特征三重约束合围，
            // 命中后立即快速失败并返回结构化引导信息，避免空等 25s 报模糊超时。
            if init_diag.has_snapshot && init_diag.agent_state == Some("initializing") {
                let (screen_text, inspection, cursor) = self.inspect_screen_with_contents();
                if !inspection.diag.has_bottom_prompt_bar && is_onboarding_prompt(&screen_text) {
                    let mut extra = serde_json::Map::new();
                    extra.insert("usesNativeSink".into(), json!(self.uses_native_sink));
                    extra.insert("trustConfirmed".into(), json!(trust_confirmed));
                    extra.insert("snapshotChanges".into(), json!(init_snapshot_changes));
                    extra.insert(
                        "pty".into(),
                        pty_delta_json(init_pty_start, self.output_stats(), Instant::now()),
                    );
                    extra.insert("screen".into(), screen_diag_json(&inspection.diag, cursor));
                    self.log_phase_detail(
                        "init",
                        Some("onboarding_required"),
                        Some(init_started.elapsed()),
                        None,
                        Some("Antigravity CLI 尚未完成首次引导"),
                        Some(&init_diag),
                        Some(extra),
                    );
                    return Err(onboarding_required_error(&self.config).into());
                }
            }
            if Instant::now() >= init_deadline {
                let (inspection, cursor) = self.inspect_screen();
                let mut extra = serde_json::Map::new();
                extra.insert("usesNativeSink".into(), json!(self.uses_native_sink));
                extra.insert("trustConfirmed".into(), json!(trust_confirmed));
                extra.insert("snapshotChanges".into(), json!(init_snapshot_changes));
                extra.insert(
                    "pty".into(),
                    pty_delta_json(init_pty_start, self.output_stats(), Instant::now()),
                );
                extra.insert("screen".into(), screen_diag_json(&inspection.diag, cursor));
                self.log_phase_detail(
                    "init",
                    Some("timeout"),
                    Some(init_started.elapsed()),
                    None,
                    Some("等待 Antigravity 会话就绪超时"),
                    Some(&init_diag),
                    Some(extra),
                );
                bail!("等待 Antigravity 会话就绪超时，未能执行 /rewind");
            }
            std::thread::sleep(self.poll_interval());
        }
        let init_elapsed = init_started.elapsed();
        {
            let mut extra = serde_json::Map::new();
            extra.insert("usesNativeSink".into(), json!(self.uses_native_sink));
            extra.insert("trustConfirmed".into(), json!(trust_confirmed));
            extra.insert("agentState".into(), json!(ready_agent_state));
            extra.insert("snapshotChanges".into(), json!(init_snapshot_changes));
            extra.insert(
                "pty".into(),
                pty_delta_json(init_pty_start, self.output_stats(), Instant::now()),
            );
            self.log_phase_detail(
                "init",
                Some("ready"),
                Some(init_elapsed),
                None,
                None,
                None,
                Some(extra),
            );
        }

        // 阶段 2：等待终端离开空白欢迎页、底部输入区横线绘出且历史流输出落稳后再发 `/rewind`；
        // 小会话直接走 40ms 快速路径，大/长会话等历史流刷完再发指令，避免弹出空面板或半载残缺列表。
        let picker_started = Instant::now();
        let ready = self.wait_for_history_ready_before_rewind()?;
        let prompt_bar_ready = ready.prompt_bar_ready;
        let prompt_wait_elapsed = ready.elapsed;
        let before_send_inspection = ready.inspection;
        let before_send_cursor = ready.cursor;
        if before_send_inspection.candidate.is_some() {
            let mut extra = serde_json::Map::new();
            extra.insert("promptBarReady".into(), json!(prompt_bar_ready));
            extra.insert("waitedForHistory".into(), json!(ready.waited_for_history));
            extra.insert("historyReadyReason".into(), json!(ready.reason));
            extra.insert(
                "promptWaitMs".into(),
                json!(prompt_wait_elapsed.as_millis() as u64),
            );
            extra.insert(
                "screen".into(),
                screen_diag_json(&before_send_inspection.diag, before_send_cursor),
            );
            self.log_phase_detail(
                "send_rewind",
                Some("unexpected_picker"),
                Some(prompt_wait_elapsed),
                None,
                Some("无法确认 Antigravity 处于命令输入状态，未执行回退"),
                None,
                Some(extra),
            );
            bail!("无法确认 Antigravity 处于命令输入状态，未执行回退");
        }
        self.clear_output();
        if let Err(err) = self.send(b"\x15/rewind\r") {
            let mut extra = serde_json::Map::new();
            extra.insert("promptBarReady".into(), json!(prompt_bar_ready));
            extra.insert("waitedForHistory".into(), json!(ready.waited_for_history));
            extra.insert("historyReadyReason".into(), json!(ready.reason));
            extra.insert(
                "promptWaitMs".into(),
                json!(prompt_wait_elapsed.as_millis() as u64),
            );
            self.log_phase_detail(
                "open_picker",
                Some("failed"),
                Some(picker_started.elapsed()),
                None,
                Some("发送 /rewind 指令失败"),
                None,
                Some(extra),
            );
            return Err(err);
        }
        {
            let stats = self.output_stats();
            let mut extra = serde_json::Map::new();
            extra.insert("promptBarReady".into(), json!(prompt_bar_ready));
            extra.insert("waitedForHistory".into(), json!(ready.waited_for_history));
            extra.insert("historyReadyReason".into(), json!(ready.reason));
            extra.insert(
                "promptWaitMs".into(),
                json!(prompt_wait_elapsed.as_millis() as u64),
            );
            extra.insert(
                "screen".into(),
                screen_diag_json(&before_send_inspection.diag, before_send_cursor),
            );
            extra.insert(
                "pty".into(),
                pty_delta_json(init_pty_start, stats, Instant::now()),
            );
            self.log_phase_detail(
                "send_rewind",
                Some("sent"),
                Some(picker_started.elapsed()),
                None,
                None,
                None,
                Some(extra),
            );
        }
        let (opened_page, initial_target_idx) = self.wait_for_opened_page(native_id, spec)?;

        // 阶段 3：闭环导航并校验光标落在目标条目（首轮批量移动，偏差时 `↑`/`↓` 自动纠偏）。
        let (selected_page, selected_idx) =
            self.navigate_to_target(native_id, spec, &opened_page, initial_target_idx)?;

        // 阶段 4：排空在途旧回调后回车确认官方 `/rewind`，通过严格更新的 statusLine 与稳态窗口区分原位回退与单轮清空。
        let confirm_started = Instant::now();
        let (before_confirm, drain_snapshot_changes) = match self.drain_inflight_callbacks() {
            Ok(result) => result,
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
        let drain_elapsed = confirm_started.elapsed();
        // 用户要求：即使之前选中过目标，排空回调期间光标或列表发生变化也不得按确认回车。
        let (recheck_inspection, recheck_cursor) = self.inspect_page();
        let recheck_ok = recheck_inspection.page.as_ref().is_some_and(|page| {
            page.focused == FocusedSlot::Entry(selected_idx)
                && page.same_layout(&selected_page)
                && page.entries.get(selected_idx) == selected_page.entries.get(selected_idx)
        });
        if !recheck_ok {
            let _ = self.send(b"\x1b");
            let reason = "无法再次确认 Antigravity /rewind 选中的目标消息，未执行回退";
            let mut extra = serde_json::Map::new();
            extra.insert("drainMs".into(), json!(drain_elapsed.as_millis() as u64));
            extra.insert("drainSnapshotChanges".into(), json!(drain_snapshot_changes));
            extra.insert("targetIdx".into(), json!(selected_idx));
            extra.insert(
                "screen".into(),
                screen_diag_json(&recheck_inspection.diag, recheck_cursor),
            );
            self.log_phase_detail(
                "confirm",
                Some("unconfirmed"),
                Some(confirm_started.elapsed()),
                None,
                Some(reason),
                None,
                Some(extra),
            );
            bail!("{reason}");
        }
        self.clear_output();
        let confirm_pty_start = self.output_stats();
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
        {
            let mut extra = serde_json::Map::new();
            extra.insert("drainMs".into(), json!(drain_elapsed.as_millis() as u64));
            extra.insert("drainSnapshotChanges".into(), json!(drain_snapshot_changes));
            extra.insert(
                "beforeConfirmHasToken".into(),
                json!(before_confirm.is_some()),
            );
            self.log_phase_detail(
                "confirm_sent",
                Some("sent"),
                Some(confirm_started.elapsed()),
                None,
                None,
                None,
                Some(extra),
            );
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
            let picker_open = self.candidate().is_some() || is_rewind_picker_open(&plain);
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
                let (inspection, cursor) = self.inspect_screen();
                let mut extra = serde_json::Map::new();
                extra.insert("redrawAttempts".into(), json!(redraw_attempts));
                extra.insert(
                    "pty".into(),
                    pty_delta_json(confirm_pty_start, self.output_stats(), Instant::now()),
                );
                extra.insert("screen".into(), screen_diag_json(&inspection.diag, cursor));
                self.log_phase_detail(
                    "confirm",
                    Some("timeout"),
                    Some(confirm_started.elapsed()),
                    None,
                    Some("等待 Antigravity /rewind 完成确认超时"),
                    Some(&confirm_diag),
                    Some(extra),
                );
                bail!("等待 Antigravity /rewind 完成确认超时；请核对工作区文件与会话状态后再试");
            }
            std::thread::sleep(self.poll_interval());
        };
        // 必须在进入 Drop 收尾前落盘结果已确定日志，便于后续排查是否卡在回退生效后的收尾阶段。
        let mut outcome_extra = serde_json::Map::new();
        outcome_extra.insert("usesNativeSink".into(), json!(self.uses_native_sink));
        outcome_extra.insert(
            "confirmMs".into(),
            json!(confirm_started.elapsed().as_millis() as u64),
        );
        outcome_extra.insert("confirmRedrawAttempts".into(), json!(redraw_attempts));
        outcome_extra.insert(
            "pty".into(),
            pty_delta_json(confirm_pty_start, self.output_stats(), Instant::now()),
        );
        self.log_phase_detail(
            "outcome_determined",
            Some(outcome.as_log_str()),
            Some(execute_started.elapsed()),
            None,
            None,
            None,
            Some(outcome_extra),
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

/// WSL ConPTY `/rewind` 子进程有序回收（OPT-046）：
/// 严格禁止先强杀 Windows `ProcessJob` 再清理 Linux（反序强杀会留下 `DEAD_PARENT` `wslhost.exe` 与
/// Linux `PPID=1` `Relay` 孤儿）；必须先在 Linux 内按专属环境变量 Token（`ELVES_AGY_REWIND_DIR`）发
/// `TERM -> KILL` 清理远端 TUI，再在有界窗口等待桥接自然退出，仅超窗仍未退出时最后用 Windows Job 兜底。
fn teardown_wsl_pty_child<T: ?Sized>(
    ctx: &mut T,
    mut cleanup_linux: impl FnMut(&mut T),
    mut has_exited: impl FnMut(&mut T) -> bool,
    mut force_kill_windows_fallback: impl FnMut(&mut T),
    natural_exit_wait: Duration,
) -> bool {
    cleanup_linux(ctx);
    let deadline = Instant::now() + natural_exit_wait;
    loop {
        if has_exited(ctx) {
            return true;
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    force_kill_windows_fallback(ctx);
    false
}

impl Drop for RewindTerminal {
    fn drop(&mut self) {
        let teardown_start = Instant::now();
        self.log_phase("teardown_start", None, None, None, None);
        if let Ok(mut writer) = self.writer.lock() {
            let _ = writer.write_all(b"\x1b\x03\x03");
            let _ = writer.flush();
        }
        if !self.config.is_local() {
            let wsl_dir = self.wsl_directory();
            let config = &self.config;
            #[cfg(windows)]
            let job = &self.job;
            teardown_wsl_pty_child(
                self.child.as_mut(),
                |_| {
                    cleanup_wsl_dir_path_with_term_wait(
                        config,
                        &wsl_dir,
                        REWIND_WSL_CLEANUP_TERM_WAIT_MS,
                    );
                },
                |c| matches!(c.try_wait(), Ok(Some(_))),
                |c| {
                    #[cfg(windows)]
                    job.terminate();
                    let _ = c.kill();
                    let _ = c.wait();
                },
                Duration::from_millis(600),
            );
        } else {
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
        }
        // 先关闭 master 再回收读线程，避免 Windows ConPTY ClosePseudoConsole 死锁；
        // 读线程回收经共享辅助限定上限（T1 正常等 EOF，Windows T2 循环 CancelSynchronousIo，超时放弃）。
        drop(self.master.take());
        let reader_outcome = self.reader.take().map(join_pty_reader_bounded);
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
                                'C' | 'H'
                                    | 'f'
                                    | 'G'
                                    | 'a'
                                    | 'd'
                                    | 'e'
                                    | 'E'
                                    | 'F'
                                    | 'A'
                                    | 'B'
                                    | 'D'
                                    | 'X'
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

/// 识别官方 `agy` 首次交互启动的 Onboarding 引导向导画面（配色方案选择 / 安全提示）：
/// - 实测 `agy 1.5.27` 首次引导输出 `"Welcome to Antigravity CLI!"` + `"Choose your color scheme:"` + `"[Next]"` / `"enter Confirm"`；
/// - 刻意区分未登录欢迎页（`"Welcome to the Antigravity CLI. You are currently not signed in."`，compact 含 `welcometotheantigravitycli`
///   且不含配色/确认栏），防止将未登录误报为未完成引导。
pub(super) fn is_onboarding_prompt(plain: &str) -> bool {
    let compact = compact_text(plain);
    compact.contains("welcometoantigravitycli")
        && (compact.contains("chooseyourcolorscheme")
            || (compact.contains("enterconfirm") && compact.contains("navigate")))
}

fn has_unsafe_host_shell_meta(raw: &str) -> bool {
    raw.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '"' | '\'' | '$' | '`' | '%' | ';' | '&' | '|' | '<' | '>' | '^' | '!'
            )
    })
}

fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if raw
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
    {
        return format!(r"\\{}", &raw[8..]);
    }
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        let bytes = stripped.as_bytes();
        if bytes.first().is_some_and(u8::is_ascii_alphabetic)
            && bytes.get(1) == Some(&b':')
            && matches!(bytes.get(2), Some(b'\\') | Some(b'/') | None)
        {
            return stripped.to_owned();
        }
    }
    raw.to_owned()
}

/// 生成供用户直接粘贴到宿主机终端运行、不绑定任何会话锁的纯 `agy` 引导命令（用于远程端复制及桌面端备选复制）。
/// 安全约束：剥离 Windows `\\?\` 前缀、严禁拼出含宿主 Shell 展开/注入元字符的命令串，不可安全表达时回落为通用 `agy`。
pub(crate) fn onboarding_display_command(config: &EnvConfig) -> String {
    let exe = config.executable.trim();
    if config.is_local() {
        let normalized = strip_windows_verbatim_prefix(
            &normalize_trusted_workspace_path(Path::new(exe)).to_string_lossy(),
        );
        let raw = normalized.trim();
        if raw.is_empty() || raw.chars().any(char::is_control) {
            return "agy".to_owned();
        }
        if is_unquoted_cmd_token_safe(raw) && !raw.contains(['$', '?']) {
            return raw.to_owned();
        }
        if let Some(short) = windows_short_path(Path::new(raw)) {
            let short_norm = strip_windows_verbatim_prefix(
                &normalize_trusted_workspace_path(&short).to_string_lossy(),
            );
            let short_str = short_norm.trim();
            if is_unquoted_cmd_token_safe(short_str) && !short_str.contains(['$', '?']) {
                return short_str.to_owned();
            }
        }
        if has_unsafe_host_shell_meta(raw) || raw.contains('?') {
            return "agy".to_owned();
        }
        return format!("\"{raw}\"");
    }
    let dist = config.distribution.trim();
    let user = config.user.trim();
    if dist.is_empty() || !is_unquoted_cmd_token_safe(dist) || dist.contains('$') {
        return "agy".to_owned();
    }
    let mut parts = vec!["wsl.exe".to_owned(), "-d".to_owned(), dist.to_owned()];
    if !user.is_empty() {
        if !is_unquoted_cmd_token_safe(user) || user.contains('$') {
            return "agy".to_owned();
        }
        parts.push("-u".to_owned());
        parts.push(user.to_owned());
    }
    parts.push("--cd".to_owned());
    parts.push("~".to_owned());
    parts.push("--exec".to_owned());
    parts.push("/bin/bash".to_owned());
    parts.push("-lc".to_owned());
    let target_exe = if exe.is_empty() || exe.chars().any(char::is_control) {
        "agy"
    } else {
        exe
    };
    let linux_safe = !target_exe.is_empty()
        && target_exe
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'_' | b'-' | b'+'));
    if linux_safe {
        parts.push(target_exe.to_owned());
    } else if !has_unsafe_host_shell_meta(target_exe) && !target_exe.contains('\\') {
        // 已严格排除引号与 CMD/PowerShell/Bash 展开与分隔元字符，双端粘贴均无注入与变量展开风险。
        parts.push(format!("\"exec '{target_exe}'\""));
    } else {
        parts.push("agy".to_owned());
    }
    parts.join(" ")
}

pub(crate) fn instance_display_label(config: &EnvConfig) -> String {
    if config.is_local() {
        "本机".to_owned()
    } else {
        format!("WSL {}", config.distribution.trim())
    }
}

fn onboarding_required_error(config: &EnvConfig) -> crate::ApiError {
    let label = instance_display_label(config);
    let command = onboarding_display_command(config);
    crate::ApiError::new(
        409,
        format!(
            "当前 Antigravity 实例（{label}）尚未完成首次 CLI 引导，无法执行编辑。请先在终端运行一次 agy 完成引导并关闭终端后重试。"
        ),
    )
    .with_error_code(ONBOARDING_REQUIRED_ERROR_CODE)
    .with_extra_field("onboardingCommand", json!(command))
    .with_extra_field("instanceLabel", json!(label))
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
        Some("initializing") => "initializing",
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
        assert!(is_rewind_ready_agent_state(
            &json!({ "agent_state": "idle" })
        ));
        assert!(is_rewind_ready_agent_state(
            &json!({ "agent_state": "reviewing" })
        ));
        assert!(!is_rewind_ready_agent_state(
            &json!({ "agent_state": "working" })
        ));
        assert!(!is_rewind_ready_agent_state(
            &json!({ "agent_state": "authenticating" })
        ));
        assert!(!is_rewind_ready_agent_state(&json!({})));

        assert_eq!(
            sanitized_agent_state(&json!({ "agent_state": "idle" })),
            "idle"
        );
        assert_eq!(
            sanitized_agent_state(&json!({ "agent_state": "reviewing" })),
            "reviewing"
        );
        assert_eq!(
            sanitized_agent_state(&json!({ "agent_state": "working" })),
            "working"
        );
        assert_eq!(
            sanitized_agent_state(&json!({ "agent_state": "authenticating" })),
            "authenticating"
        );
        assert_eq!(
            sanitized_agent_state(&json!({ "agent_state": "initializing" })),
            "initializing"
        );
        assert_eq!(
            sanitized_agent_state(&json!({ "agent_state": "" })),
            "missing"
        );
        assert_eq!(sanitized_agent_state(&json!({})), "missing");
        assert_eq!(
            sanitized_agent_state(&json!({ "agent_state": "unexpected_custom" })),
            "other"
        );
    }

    #[test]
    fn detects_onboarding_wizard_and_builds_onboarding_commands() {
        let onboarding = "Welcome to Antigravity CLI!\n\nChoose your color scheme:\n  > terminal\n[Next]\n  ↑/↓ Navigate · enter Confirm\nelves-rewind";
        assert!(is_onboarding_prompt(onboarding));
        let not_signed_in = "Welcome to the Antigravity CLI. You are currently not signed in.\nSigning in...\nelves-rewind";
        assert!(!is_onboarding_prompt(not_signed_in));
        let normal = "────────────\n> hello\n────────────\nelves-rewind";
        assert!(!is_onboarding_prompt(normal));

        let wsl_cfg = EnvConfig {
            distribution: "wsl-elves-us".into(),
            user: "elves-test".into(),
            executable: "/home/elves-test/.local/bin/agy".into(),
            ..EnvConfig::default()
        };
        assert_eq!(
            onboarding_display_command(&wsl_cfg),
            "wsl.exe -d wsl-elves-us -u elves-test --cd ~ --exec /bin/bash -lc /home/elves-test/.local/bin/agy"
        );
        let err = onboarding_required_error(&wsl_cfg);
        let payload = err.error_payload(true);
        assert_eq!(payload["code"], 409);
        assert_eq!(payload["errorCode"], ONBOARDING_REQUIRED_ERROR_CODE);
        assert_eq!(payload["notSent"], true);
        assert_eq!(
            payload["onboardingCommand"],
            "wsl.exe -d wsl-elves-us -u elves-test --cd ~ --exec /bin/bash -lc /home/elves-test/.local/bin/agy"
        );
        assert_eq!(payload["instanceLabel"], "WSL wsl-elves-us");

        // 剥离 Windows \\?\ 前缀并拦截含宿主元字符的恶意路径（防止命令注入/环境变量展开）
        let local_verbatim = EnvConfig {
            executable: r"\\?\C:\Users\dev\.local\bin\agy.exe".into(),
            ..EnvConfig::default()
        };
        assert_eq!(
            onboarding_display_command(&local_verbatim),
            r"C:\Users\dev\.local\bin\agy.exe"
        );
        let wsl_injection = EnvConfig {
            distribution: "wsl-elves-us".into(),
            user: "elves-test".into(),
            executable: r#"/tmp/a"&calc/agy"#.into(),
            ..EnvConfig::default()
        };
        assert_eq!(
            onboarding_display_command(&wsl_injection),
            "wsl.exe -d wsl-elves-us -u elves-test --cd ~ --exec /bin/bash -lc agy"
        );
        let wsl_space_safe = EnvConfig {
            distribution: "wsl-elves-us".into(),
            user: "elves-test".into(),
            executable: "/opt/my agy/bin/agy".into(),
            ..EnvConfig::default()
        };
        assert_eq!(
            onboarding_display_command(&wsl_space_safe),
            "wsl.exe -d wsl-elves-us -u elves-test --cd ~ --exec /bin/bash -lc \"exec '/opt/my agy/bin/agy'\""
        );
    }

    #[test]
    fn detects_real_agy_1_5_21_trust_prompt_and_rewind_picker_states() {
        let trust = "Accessing workspace:\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit";
        assert!(is_workspace_trust_prompt(trust));

        let target = "Overwrite probe.txt with exact text v2";
        let wrong = "Remember codeword ALPHA-111.";
        let panel = |row, current| {
            format!(
                "Rewind Conversation\n  {wrong} (7m ago)\n{row} {target} ... (6m ago) · 1 file changed +1 -1\n{current} (current)\nKeyboard: ↑/↓ Navigate  enter Select  esc Cancel"
            )
        };
        let opened = panel(" ", ">");
        let opened_row = Candidate::read(&opened).unwrap();
        assert_eq!(opened_row.focus, Focus::Current);
        assert_eq!(Target::new(target).compare(&opened_row), Evidence::Matches);
        assert_eq!(Target::new(wrong).compare(&opened_row), Evidence::Different);
        assert!(!is_rewind_completed_prompt(&opened));
        let moved = Candidate::read(&panel(">", " ")).unwrap();
        assert_eq!(moved.focus, Focus::Last);
        assert!(opened_row.same_entry(&moved));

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
        assert!(is_rewind_completed_prompt(
            history_mentions_picker_then_prompt
        ));
        let after_enter =
            "────────────\n> Overwrite probe.txt with exact text v2\n────────────\nelves-rewind";
        assert!(is_rewind_completed_prompt(after_enter));
        // ConPTY 光标定位可能在横线字符间插入空白，去空白后仍应准确识别完成态与未关闭面板。
        let spaced_after_enter = "─ ─ ─ ─ ─ ─\n> Overwrite probe.txt\n─ ─ ─ ─ ─ ─\nelves-rewind";
        assert!(!is_rewind_picker_open(spaced_after_enter));
        assert!(is_rewind_completed_prompt(spaced_after_enter));
        let spaced_picker = "─ ─ ─ ─\n Rewind Conversation \n > Overwrite probe.txt\n Keyboard: enter Select esc Cancel";
        assert!(is_rewind_picker_open(spaced_picker));
        assert!(!is_rewind_completed_prompt(spaced_picker));
    }

    fn render_rewind_page(
        selected_idx: Option<usize>,
        items: &[(&str, &str)],
        pagination: Option<&str>,
    ) -> String {
        let mut out = String::from("Rewind Conversation\n");
        for (idx, (text, age)) in items.iter().enumerate() {
            let prefix = if selected_idx == Some(idx) { ">" } else { " " };
            out.push_str(&format!("{prefix} {text} ({age})\n"));
        }
        let cur_prefix = if selected_idx.is_none() { ">" } else { " " };
        out.push_str(&format!("{cur_prefix} (current)\n"));
        if let Some(page) = pagination {
            out.push_str(&format!("  {page}\n"));
        }
        out.push_str("Keyboard: ↑/↓ Navigate  enter Select  esc Cancel");
        out
    }

    #[test]
    fn page_snapshot_resolves_multi_entry_neighbors_duplicates_and_closed_loop_steps() {
        let make_page = |selected_idx: Option<usize>, items: &[(&str, &str)]| -> String {
            render_rewind_page(selected_idx, items, Some("[38-45 of 45 items]"))
        };
        let seven_items = [
            ("alpha first", "7m ago"),
            ("continue", "6m ago"),
            ("middle task", "5m ago"),
            ("continue", "4m ago"),
            ("steer step", "3m ago"),
            ("follow up", "2m ago"),
            ("last prompt", "1m ago"),
        ];
        // 1) 末页 7 条完整解析 + 中间光标聚焦识别。
        let opened = PageSnapshot::inspect(&make_page(None, &seven_items))
            .page
            .expect("必须完整解析 7 条末页");
        assert_eq!(opened.entries.len(), 7);
        assert_eq!(opened.focused, FocusedSlot::Current);
        assert_eq!(opened.total, Some(45));
        let mid_focused = PageSnapshot::inspect(&make_page(Some(4), &seven_items))
            .page
            .expect("必须识别中间条目光标");
        assert_eq!(mid_focused.focused, FocusedSlot::Entry(4));

        // 2) 同文消歧：两条 "continue" 仅靠邻域指纹唯一锁定第 2 条（index=3，offset=4）。
        let dup_spec = TargetSpec::new("continue", 4, Some("middle task"), Some("steer step"));
        assert_eq!(
            opened.resolve_target(&dup_spec),
            TargetResolution::Resolved(3)
        );
        // 若预期偏移漂移（如 5 而不是 4），唯一邻域仍可自动纠偏到真实条目 index=3。
        let drifted_dup_spec =
            TargetSpec::new("continue", 5, Some("middle task"), Some("steer step"));
        assert_eq!(
            opened.resolve_target(&drifted_dup_spec),
            TargetResolution::Resolved(3)
        );
        // 唯一正文但偏移漂移且邻域吻合：自愈定位到 index=4。
        let drifted_unique = TargetSpec::new("steer step", 2, Some("continue"), Some("follow up"));
        assert_eq!(
            opened.resolve_target(&drifted_unique),
            TargetResolution::Resolved(4)
        );
        // 既无邻域匹配又重复同文：必须拒绝猜测。
        let ambig_spec = TargetSpec::new("continue", 1, None, None);
        assert_eq!(
            opened.resolve_target(&ambig_spec),
            TargetResolution::Ambiguous("duplicate_target_text")
        );
        // 预期偏移超出末页可见条数且文本不存在：报告 out-of-page 不盲翻页。
        let out_of_page = TargetSpec::new("ancient prompt", 8, None, None);
        assert_eq!(
            opened.resolve_target(&out_of_page),
            TargetResolution::Mismatch("target_not_on_last_page")
        );

        // 3) 闭环导航决策：首轮批量上移，少移继续上移，过冲自动下移，第 2 轮起退回单步收敛。
        assert_eq!(
            plan_navigation_step(FocusedSlot::Current, 7, 2, 0),
            NavigationAction::MoveUp(5)
        );
        assert_eq!(
            plan_navigation_step(FocusedSlot::Entry(4), 7, 2, 1),
            NavigationAction::MoveUp(2)
        );
        assert_eq!(
            plan_navigation_step(FocusedSlot::Entry(1), 7, 2, 1),
            NavigationAction::MoveDown(1)
        );
        assert_eq!(
            plan_navigation_step(FocusedSlot::Entry(5), 7, 2, 2),
            NavigationAction::MoveUp(1)
        );
        assert_eq!(
            plan_navigation_step(FocusedSlot::Entry(0), 7, 2, 2),
            NavigationAction::MoveDown(1)
        );
        assert_eq!(
            plan_navigation_step(FocusedSlot::Entry(2), 7, 2, 1),
            NavigationAction::Confirm
        );
    }

    fn test_panel(selected: bool, label: &str) -> String {
        let (row, current) = if selected { (">", " ") } else { (" ", ">") };
        format!(
            "Rewind Conversation\n  Earlier (2m ago)\n\n{row} {label}\n    (1m ago)\n\n{current} (current)\n  [50-54 of 54 items]\nKeyboard: ↑/↓ Navigate  enter Select  esc Cancel"
        )
    }

    #[test]
    fn matches_the_visible_candidate_in_both_focus_states() {
        for selected in [false, true] {
            for (source, visible, matches) in [
                (
                    "Explain > (current) in TUI",
                    "Explain > (current) in TUI",
                    true,
                ),
                ("Explain (1m ago)", "Explain (1m ago)", true),
                ("Rewind Conversation", "Rewind Conversation", true),
                ("> [AI] 第一轮引用\n\n检查", "> [AI] 第二轮引用", false),
                ("/x\n\n> [AI] 引用", "/x", true),
                ("/x\n\n> [AI] 引用", "/x-other", false),
                ("/fai-ops\n\n> [AI] 不同引用二 beta", "/fai-ops ...", true),
                (
                    "/fai-ops\n\n> [AI] 不同引用二 beta",
                    "/fai-ops-extra ...",
                    false,
                ),
                (
                    "/fai-ops\n\n> [AI] 关键报错堆栈",
                    "/fai-ops > [AI] 关键报错…",
                    true,
                ),
                (
                    "/fai-ops\n\n> [AI] 其他报错堆栈",
                    "/fai-ops > [AI] 关键报错…",
                    false,
                ),
                (
                    "> [AI] 代码片段\n```rust\nfn alpha() {}",
                    "> [AI] 代码片段 ```rust fn al...",
                    true,
                ),
                (
                    "> [AI] 代码片段\n```rust\nfn beta() {}",
                    "> [AI] 代码片段 ```rust fn al...",
                    false,
                ),
                (
                    "```rs\nfn main() { let x = 1; }",
                    "```rs fn main() { let…",
                    true,
                ),
                (
                    "```rs\nfn beta() { let x = 1; }",
                    "```rs fn main() { let…",
                    false,
                ),
                ("", "[Image]", true),
            ] {
                let row = Candidate::read(&test_panel(selected, visible)).unwrap();
                assert_eq!(
                    row.focus,
                    if selected {
                        Focus::Last
                    } else {
                        Focus::Current
                    }
                );
                assert_eq!(
                    Target::new(source).compare(&row) == Evidence::Matches,
                    matches,
                    "{visible:?}"
                );
            }
        }
    }

    #[test]
    fn reads_identical_picker_after_late_or_retained_wide_character_row() {
        let text = "新版 · 中文阶段 LLM 处理耗时增加，需要优化";
        let target = Target::new(text);
        let label = format!("\x1b[3;1H  {text}");
        let frame = "\x1b[1;1HRewind Conversation\x1b[4;1H    (1m ago)\x1b[6;1H> (current)\x1b[7;1H  [50-54 of 54 items]\x1b[9;1HKeyboard: enter Select esc Cancel";
        let mut retained = RewindOutput::new();
        retained.process(label.as_bytes());
        retained.recent.clear(); // 打开菜单后这一行未重画。
        retained.process(frame.as_bytes());
        let mut late = RewindOutput::new();
        late.process(frame.as_bytes());
        assert!(
            Candidate::read(&late.screen.screen().contents())
                .is_none_or(|c| target.compare(&c) == Evidence::Incomplete)
        );
        for b in label.as_bytes() {
            late.process(&[*b]);
        } // 连 UTF-8 和光标指令也按字节分块。
        let opened = Candidate::read(&late.screen.screen().contents()).unwrap();
        assert_eq!(
            Some(&opened),
            Candidate::read(&retained.screen.screen().contents()).as_ref()
        );
        assert_eq!(target.compare(&opened), Evidence::Matches);
        late.process(b"\x1b[3;1H>"); // 旧光标尚未擦掉，不得确认。
        assert!(Candidate::read(&late.screen.screen().contents()).is_none());
        late.process(b"\x1b[6;1H ");
        let selected = Candidate::read(&late.screen.screen().contents()).unwrap();
        assert_eq!(selected.focus, Focus::Last);
        assert!(opened.same_entry(&selected));
        late.process(b"\x1b[3;1H\x1b[2K> different");
        let changed = Candidate::read(&late.screen.screen().contents()).unwrap();
        assert!(!selected.same_entry(&changed));
        assert_eq!(target.compare(&changed), Evidence::Different);
    }

    #[test]
    fn reads_long_multiline_entry_without_scanning_earlier_items() {
        let original = format!("核对长消息\n\n{}\n\n最后一个段落", "跨行说明".repeat(180));
        let target = Target::new(&original);
        for selected in [false, true] {
            let mut output = RewindOutput::new();
            let panel = test_panel(selected, &original).replace('\n', "\r\n");
            output.process(panel.as_bytes());
            let row = Candidate::read(&output.screen.screen().contents()).unwrap();
            assert_eq!(
                row.focus,
                if selected {
                    Focus::Last
                } else {
                    Focus::Current
                }
            );
            assert_eq!(target.compare(&row), Evidence::Matches);
            let summary = Candidate::read(&test_panel(selected, "核对长消息")).unwrap();
            assert_eq!(target.compare(&summary), Evidence::Matches);
        }
    }

    #[test]
    fn rejects_other_rows_literal_markers_and_incomplete_menus() {
        let original = "共享的很长前缀不代表同一个目标，原来的请求";
        let other = "共享的很长前缀不代表同一个目标，不同的请求";
        let screen = test_panel(false, other).replace("Earlier", original);
        assert_eq!(
            Target::new(original).compare(&Candidate::read(&screen).unwrap()),
            Evidence::Different
        );
        let indented = screen.replacen("Rewind Conversation", "  Rewind  Conversation", 1);
        assert_eq!(Candidate::read(&indented), Candidate::read(&screen));
        let selected_earlier = test_panel(false, "> quoted")
            .replace("  Earlier", "> Earlier")
            .replace("> (current)", "  (current)");
        assert!(Candidate::read(&selected_earlier).is_none());
        assert!(Candidate::read(&format!("{screen}\n> new prompt")).is_none());
        assert!(Candidate::read(&screen.replace("esc Cancel", "")).is_none());
        assert!(Candidate::read(&screen.replace("50-54 of 54", "49-53 of 54")).is_none());
        let blank_slot = screen.replace(&format!("  {other}\n    (1m ago)"), "\n");
        assert!(Candidate::read(&blank_slot).is_none());
        let new_page = Candidate::read(&screen.replace("50-54 of 54", "51-55 of 55")).unwrap();
        assert!(!new_page.same_entry(&Candidate::read(&screen).unwrap()));
        let without_age = test_panel(true, original).replace("    (1m ago)", "");
        assert!(
            Candidate::read(&without_age)
                .is_none_or(|row| Target::new(original).compare(&row) == Evidence::Incomplete)
        );
    }

    #[cfg(windows)]
    #[test]
    fn conpty_edit_confirms_only_the_matching_selected_last_row() {
        // 真 ConPTY + 隔离菜单：既不启动 agy，也不接触用户会话或文件；按键记录是确认回车是否真的发出的依据。
        let fixture = r#"
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::TreatControlCAsInput = $true
function put($y,$s) { [Console]::SetCursorPosition(0,$y); [Console]::Write($s) }
function status($n) { [IO.File]::WriteAllText((Join-Path $env:ELVES_AGY_REWIND_DIR "status-$n.json"),'{"agent_state":"idle","conversation_id":"fixture"}') }
function keylog($s) { [IO.File]::AppendAllText($env:FIXTURE_KEYS,$s) }
put 0 '────────────────'
status '01'
$command=''
do {
    $k=[Console]::ReadKey($true)
    if (![char]::IsControl($k.KeyChar)) { $command+=$k.KeyChar }
} until ($k.Key -eq 'Enter')
if ($command -ne '/rewind') { exit 2 }
keylog 'O'
[Console]::Clear()
put 0 'Rewind Conversation'
put 3 '    (1m ago)'
put 5 '> (current)'
put 6 '  [50-54 of 54 items]'
put 8 'Keyboard: enter Select esc Cancel'
Start-Sleep -Milliseconds 180
put 2 ('  '+$env:FIXTURE_TEXT)
$k=[Console]::ReadKey($true)
if ($k.Key -ne 'UpArrow') { exit 3 }
keylog 'U'
put 5 '  (current)'
put 2 ('> '+$env:FIXTURE_SELECTED)
$k=[Console]::ReadKey($true)
if ($k.Key -eq 'Enter') {
    keylog 'C'
    [Console]::Clear()
    put 0 '────────────────'
    put 1 '> ready'
    put 2 '────────────────'
    status '02'
    $null=[Console]::ReadKey($true)
}
"#;
        let encoded = base64::engine::general_purpose::STANDARD.encode(
            fixture
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        let shell = Path::new(&std::env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let text = "中文 · 终端 LLM 回退测试 A";
        for (selected, keys) in [(text, "OUC"), ("中文 · 终端 LLM 回退测试 B", "OU")] {
            let tmp = tempfile::tempdir().unwrap();
            let audit = tmp.path().join("keys");
            let terminal =
                RewindTerminal::start(&EnvConfig::default(), "fixture", "fixture", None, |dir| {
                    let mut cmd = hidden_conpty_command(shell.to_str().unwrap());
                    cmd.args([
                        "-NoLogo",
                        "-NoProfile",
                        "-NonInteractive",
                        "-EncodedCommand",
                        &encoded,
                    ]);
                    cmd.cwd(tmp.path());
                    cmd.env(SINK_DIR_ENV, dir);
                    cmd.env("FIXTURE_KEYS", &audit);
                    cmd.env("FIXTURE_TEXT", text);
                    cmd.env("FIXTURE_SELECTED", selected);
                    Ok((cmd, true))
                })
                .unwrap();
            let outcome = terminal.execute("fixture", &TargetSpec::new(text, 1, None, None));
            if selected == text {
                assert_eq!(outcome.unwrap(), RewindOutcome::RewoundInPlace);
            } else {
                assert!(outcome.unwrap_err().to_string().contains("不一致"));
            }
            assert_eq!(std::fs::read_to_string(audit).unwrap(), keys);
        }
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
        assert_eq!(
            direct.command,
            r"C:\Elves\elves.exe --agy-statusline-sink quota"
        );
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

        // 6. macOS POSIX 路径（标准 /Applications 与含空格目录）原生无引号回调与 `:` 分隔符防护。
        let mac_direct = native_windows_sink_command_for_with_short(
            Path::new("/Applications/Elves.app/Contents/MacOS/elves"),
            "quota",
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            mac_direct.command,
            "/Applications/Elves.app/Contents/MacOS/elves --agy-statusline-sink quota"
        );
        assert!(mac_direct.prepend_path_dir.is_none());

        let mac_spaced = native_windows_sink_command_for_with_short(
            Path::new("/Users/demo/My Apps/Elves.app/Contents/MacOS/elves"),
            "rewind",
            None,
            None,
        )
        .unwrap();
        assert_eq!(mac_spaced.command, "elves --agy-statusline-sink rewind");
        assert_eq!(
            mac_spaced.prepend_path_dir.as_deref(),
            Some(Path::new("/Users/demo/My Apps/Elves.app/Contents/MacOS"))
        );
        // 无空格且含 `:` 的 POSIX 路径可直接走无引号命令执行（`:` 并非 POSIX shell 元字符）；
        // 含空格等需回退 `PATH` 前置查找时，`:` 是 `PATH` 分隔符，必须拦截并退回平台脚本兜底。
        let mac_colon_direct = native_windows_sink_command_for_with_short(
            Path::new("/Users/demo/colon:dir/Elves.app/Contents/MacOS/elves"),
            "rewind",
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            mac_colon_direct.command,
            "/Users/demo/colon:dir/Elves.app/Contents/MacOS/elves --agy-statusline-sink rewind"
        );
        assert!(mac_colon_direct.prepend_path_dir.is_none());
        assert!(
            native_windows_sink_command_for_with_short(
                Path::new("/Users/demo/bad dir:x/Elves.app/Contents/MacOS/elves"),
                "rewind",
                None,
                None,
            )
            .is_none()
        );
        assert!(UNIX_SINK.contains("*[!0-9]*"));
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
        let (local_cmd, _) = build_command(
            &local_cfg,
            "11111111-1111-1111-1111-111111111111",
            "",
            "",
            dir.path(),
        )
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
            assert!(wsl_cmd.get_argv().iter().any(|arg| {
                arg.to_string_lossy()
                    .contains("export AGY_CLI_DISABLE_AUTO_UPDATE=true;")
            }));
        }
    }

    #[test]
    fn picker_inspection_reports_sanitized_reject_reasons_without_user_text() {
        let secret = "SECRET-USER-PAYLOAD-987654";
        let ok_screen = test_panel(false, secret);
        let inspected = Candidate::inspect(&ok_screen);
        assert_eq!(inspected.diag.parse_reject, "ok");
        assert!(inspected.diag.has_header_anywhere);
        assert!(inspected.diag.has_footer);
        assert!(inspected.diag.has_current_anywhere);
        assert!(inspected.diag.has_selected_current);
        assert!(inspected.diag.has_pagination_bracket);
        assert_eq!(inspected.diag.pagination_range_end, Some(54));
        assert_eq!(inspected.diag.pagination_total, Some(54));
        let candidate = inspected.candidate.expect("有效面板应解析出候选");
        assert_eq!(
            Target::new(secret).compare_detailed(&candidate),
            (Evidence::Matches, "exact_text")
        );
        assert_eq!(
            Target::new("DIFFERENT-PAYLOAD").compare_detailed(&candidate),
            (Evidence::Different, "text_mismatch")
        );
        let screen_json = screen_diag_json(&inspected.diag, (12, 4)).to_string();
        let candidate_json = candidate_diag_json(&candidate).to_string();
        assert!(!screen_json.contains(secret));
        assert!(!candidate_json.contains(secret));

        // 1. 尚停留在主输入区（含未执行的 /rewind）
        let stuck_input = "────────────────\n> /rewind\n────────────────\nelves-rewind";
        let stuck = Candidate::inspect(stuck_input);
        assert!(stuck.candidate.is_none());
        assert_eq!(stuck.diag.parse_reject, "no_footer");
        assert!(stuck.diag.has_rewind_cmd);
        assert_eq!(stuck.diag.prompt_bar_rows, 2);
        assert!(stuck.diag.has_statusline_marker);
        assert_eq!(stuck.diag.last_non_empty_row_kind, "statusline");

        // 2. 底栏下方出现主提示符
        let after_prompt = Candidate::inspect(&format!("{ok_screen}\n> new prompt"));
        assert!(after_prompt.candidate.is_none());
        assert_eq!(after_prompt.diag.parse_reject, "prompt_after_footer");
        assert!(after_prompt.diag.prompt_after_footer_row.is_some());

        // 3. 分页不在最后一页或分页格式不匹配
        let not_last = Candidate::inspect(&ok_screen.replace("50-54 of 54", "49-53 of 54"));
        assert_eq!(not_last.diag.parse_reject, "pagination_not_last_page");
        assert_eq!(not_last.diag.pagination_range_end, Some(53));
        assert_eq!(not_last.diag.pagination_total, Some(54));

        let bad_page = Candidate::inspect(&ok_screen.replace("[50-54 of 54 items]", "[page 5/5]"));
        assert_eq!(bad_page.diag.parse_reject, "invalid_pagination_format");

        // 4. 缺时间行导致比对返回 Incomplete("no_age")
        let no_age = Candidate::inspect(&test_panel(true, secret).replace("    (1m ago)", ""));
        if let Some(row) = no_age.candidate {
            assert_eq!(
                Target::new(secret).compare_detailed(&row),
                (Evidence::Incomplete, "no_age")
            );
        }
    }

    #[test]
    fn picker_recognizes_absolute_dates_and_distinguishes_splash_vs_loaded_screens() {
        // 1. 跨天/跨月短日期与带年份日期都能正确截断历史条目边界并标为 has_age=true
        let older_panel = "\
Rewind Conversation
  前一条消息
    (Dec 3) · 10 files changed +961 -399

  没有问题 (方案 A)
    (Dec 3) · 6 files changed +177 -79

  继续
    (Dec 4) · 30 files changed +12059 -183

> (current)
  [7-14 of 14 items]
Keyboard: ↑/↓ Navigate  enter Select  esc Cancel";
        let insp = Candidate::inspect(older_panel);
        assert_eq!(insp.diag.parse_reject, "ok");
        assert_eq!(insp.diag.age_rows, 3);
        let row = insp.candidate.expect("Dec 4 条目应被正确单独切分");
        assert!(row.has_age());
        assert_eq!(
            Target::new("继续").compare_detailed(&row),
            (Evidence::Matches, "exact_text")
        );

        for date_tag in ["(Nov 26)", "(Dec 3, 2025)", "(2026-12-03)", "(yesterday)"] {
            let panel = format!(
                "Rewind Conversation\n  Earlier\n    {date_tag}\n\n  目标消息 (v2)\n    {date_tag}\n\n> (current)\nKeyboard: ↑/↓ Navigate  enter Select  esc Cancel"
            );
            let parsed = Candidate::inspect(&panel).candidate.expect(date_tag);
            assert!(parsed.has_age(), "{date_tag}");
            assert_eq!(
                Target::new("目标消息 (v2)").compare_detailed(&parsed),
                (Evidence::Matches, "exact_text"),
                "{date_tag}"
            );
        }

        // 2. 启动欢迎页（仅 logo + 空输入区）应被识别为 splash_only，避免过早发 /rewind
        let splash = format!(
            "\n      ▄▀▀▄        Antigravity CLI 1.5.27\n     ▀▀▀▀▀▀       user@example.com\n    ▀▀▀▀▀▀▀▀      E:/repo\n   ▄▀▀    ▀▀▄\n  ▄▀▀      ▀▀▄\n\n{bar}\n>\n{bar}\nelves-rewind",
            bar = "─".repeat(160)
        );
        assert!(picker::has_bottom_prompt_bar(&splash));
        assert!(picker::is_splash_only_screen(&splash));

        // 3. 历史流渲染 Markdown 短横线/表格线时，底部无输入区纯横线，不得提前判为 prompt_bar_ready
        let streaming_table = "  ──────\n  维度 │ 选择 A │ 选择 B\n  ────────┼────────┼────────\n  内容 │ 1 │ 2\n  内容 │ 3 │ 4\n  内容 │ 5 │ 6\n  内容 │ 7 │ 8\n  内容 │ 9 │ 10";
        assert!(!picker::has_bottom_prompt_bar(streaming_table));
        assert!(!picker::is_splash_only_screen(streaming_table));

        // 4. 即使只有 1 轮极短对话保留在欢迎页下方（总行数 <= 6 但含 `> 你好`），也不得误判为 splash_only
        let one_turn_compact = format!(
            "\n      ▄▀▀▄        Antigravity CLI 1.5.27\n     ▀▀▀▀▀▀       user@example.com\n    ▀▀▀▀▀▀▀▀      E:/repo\n   ▄▀▀    ▀▀▄\n  ▄▀▀      ▀▀▄\n> 你好\n{bar}\n>\n{bar}\nelves-rewind",
            bar = "─".repeat(160)
        );
        assert!(picker::has_bottom_prompt_bar(&one_turn_compact));
        assert!(!picker::is_splash_only_screen(&one_turn_compact));

        // 5. 欢迎页多出 2 行提示信息（共 7 行且无对话轮次）仍应识别为 splash_only
        let splash_with_tips = format!(
            "\n      ▄▀▀▄        Antigravity CLI 1.5.27\n     ▀▀▀▀▀▀       user@example.com\n    ▀▀▀▀▀▀▀▀      E:/repo\n   ▄▀▀    ▀▀▄\n  ▄▀▀      ▀▀▄\n  Tip: press ? for shortcuts\n  Workspace trusted\n{bar}\n>\n{bar}\nelves-rewind",
            bar = "─".repeat(160)
        );
        assert!(picker::is_splash_only_screen(&splash_with_tips));

        // 6. 聊天历史正文含字面 `(current)` 与底栏字样（无论是否含标题）时，关面板回到主输入框均应正确判为已关闭
        let bar = "─".repeat(160);
        let history_with_literal_markers = format!(
            "  Explain > (current) in TUI\n  Keyboard: ↑/↓ Navigate  enter Select  esc Cancel\n{bar}\n>\n{bar}\nelves-rewind"
        );
        let closed_insp = Candidate::inspect(&history_with_literal_markers);
        assert!(closed_insp.candidate.is_none());
        assert_eq!(closed_insp.diag.parse_reject, "no_header");
        assert!(closed_insp.diag.has_current_anywhere);
        assert!(closed_insp.diag.prompt_after_footer_row.is_some());
        assert!(picker::is_picker_closed_to_prompt(&closed_insp.diag));

        let history_with_full_panel_quote = format!(
            "  Rewind Conversation\n  Keyboard: ↑/↓ Navigate  enter Select  esc Cancel\n{bar}\n>\n{bar}\nelves-rewind"
        );
        let closed_full = Candidate::inspect(&history_with_full_panel_quote);
        assert!(closed_full.candidate.is_none());
        assert_eq!(closed_full.diag.parse_reject, "prompt_after_footer");
        assert!(picker::is_picker_closed_to_prompt(&closed_full.diag));

        // 7. 正常打开的 /rewind 面板不得误判为已关闭
        let opened_insp = Candidate::inspect(older_panel);
        assert!(!picker::is_picker_closed_to_prompt(&opened_insp.diag));
    }

    #[test]
    fn statusline_error_output_classifier_matches_positive_and_rejects_normal_text() {
        assert!(is_statusline_error_output("Statusline Error: exit code 1"));
        assert!(is_statusline_error_output(
            "prefix\nStatusline error: command timed out\n"
        ));
        assert!(!is_statusline_error_output("elves-rewind ready"));
        assert!(!is_statusline_error_output(
            "statusline error lowercase only"
        ));
        assert!(!is_statusline_error_output(""));
    }

    #[test]
    fn graceful_exit_plan_separates_esc_from_ctrl_c_never_submits_enter_and_bounds_in_place_wait() {
        let (in_place_init, in_place_steps, in_place_timeout, _) =
            RewindTerminal::graceful_exit_plan(false);
        let (bg_init, bg_steps, bg_timeout, _) = RewindTerminal::graceful_exit_plan(true);
        assert!(in_place_init <= 100);
        assert!(
            in_place_timeout <= Duration::from_millis(300),
            "同步 RewoundInPlace 退出上限应控制在 300ms 以内，避免复现固定白等 2.5s"
        );
        assert!(
            bg_timeout >= Duration::from_secs(4),
            "异步后台 ClearedToNewSession 清理应留足 agy 优雅退出窗口"
        );
        assert!(bg_init >= in_place_init);
        for steps in [in_place_steps, bg_steps] {
            for &(bytes, _) in steps {
                assert!(
                    !bytes.contains(&b'\r') && !bytes.contains(&b'\n'),
                    "退出按键序列严禁包含回车，避免误提交已回填进输入框的旧消息"
                );
                assert_ne!(
                    bytes, b"\x1b\x03",
                    "Esc 与 Ctrl+C 必须分离发送，防止被 Ink 解析器吞掉首次退出"
                );
            }
            let ctrl_c_count = steps.iter().filter(|&&(b, _)| b == b"\x03").count();
            assert!(ctrl_c_count >= 2, "至少发送两次独立 Ctrl+C");
        }
    }

    #[test]
    fn page_snapshot_rejects_offset_mismatch_without_unambiguous_newer_anchor_or_current_boundary()
    {
        // 1) AGY-017 现场：面板仅 2 条且目标位于末条紧邻 `> (current)`，但 spec 认为后方仍有未落盘引导（expected_offset=2, newer=Some），
        // 偏移失配且后邻在末尾缺失锚点，绝不能仅凭前邻单侧匹配盲目放行。
        let agy017_page = PageSnapshot::inspect(&render_rewind_page(
            None,
            &[("使用 /ego-browser", "2m ago"), ("增加规则", "1m ago")],
            None,
        ))
        .page
        .unwrap();
        let agy017_spec = TargetSpec::new(
            "增加规则",
            2,
            Some("使用 /ego-browser"),
            Some("另外，深度检查一下"),
        );
        assert_eq!(
            agy017_page.resolve_target(&agy017_spec),
            TargetResolution::Mismatch("offset_or_neighbor_mismatch"),
            "AGY-017：末尾缺失预期后邻锚点时不得仅凭前邻单侧放行"
        );

        // 2) 目标预期为末条（expected_offset=1, newer=None，后邻应为 `> (current)`），但面板后方多出一条未同步消息：
        // 后邻不是 `> (current)`，绝不能凭前邻单侧匹配盲目回退并误删后方新轮次。
        let extra_newer_page = PageSnapshot::inspect(&render_rewind_page(
            None,
            &[
                ("turn 1", "3m ago"),
                ("turn 2", "2m ago"),
                ("unexpected turn 3", "1m ago"),
            ],
            None,
        ))
        .page
        .unwrap();
        let expect_last_spec = TargetSpec::new("turn 2", 1, Some("turn 1"), None);
        assert_eq!(
            extra_newer_page.resolve_target(&expect_last_spec),
            TargetResolution::Mismatch("offset_or_neighbor_mismatch"),
            "目标预期紧邻 > (current) 但实际后邻不是 > (current) 时必须拒绝"
        );

        // 3) 多条同文且末尾候选缺少预期后邻锚点：不得仅凭前邻匹配误选末条。
        let dup_missing_newer_page = PageSnapshot::inspect(&render_rewind_page(
            None,
            &[
                ("继续", "3m ago"),
                ("修改登录", "2m ago"),
                ("继续", "1m ago"),
            ],
            None,
        ))
        .page
        .unwrap();
        let dup_missing_newer_spec = TargetSpec::new("继续", 2, Some("修改登录"), Some("误发消息"));
        assert!(
            !matches!(
                dup_missing_newer_page.resolve_target(&dup_missing_newer_spec),
                TargetResolution::Resolved(_)
            ),
            "同文候选在末尾缺少预期后邻时必须拒绝盲放行"
        );

        // 4) 未分页首条但预期存在前邻：缺失前邻锚点时不得偏移纠偏放行。
        let unpaginated_page = PageSnapshot::inspect(&render_rewind_page(
            None,
            &[("turn 2", "2m ago"), ("turn 3", "1m ago")],
            None,
        ))
        .page
        .unwrap();
        let missing_older_spec = TargetSpec::new("turn 2", 3, Some("turn 1"), Some("turn 3"));
        assert_eq!(
            unpaginated_page.resolve_target(&missing_older_spec),
            TargetResolution::Mismatch("offset_or_neighbor_mismatch")
        );

        // 5) 合法可解释边界漂移：未分页首条（older=None）+ 后邻匹配 -> 放行；
        //    分页页首（前邻确实翻出页顶）+ 后邻匹配 -> 放行；真实末条紧邻 `> (current)` -> 放行。
        let first_drift_spec = TargetSpec::new("turn 2", 3, None, Some("turn 3"));
        assert_eq!(
            unpaginated_page.resolve_target(&first_drift_spec),
            TargetResolution::Resolved(0)
        );
        let paginated_top = PageSnapshot::inspect(&render_rewind_page(
            None,
            &[
                ("turn 38", "3m ago"),
                ("turn 39", "2m ago"),
                ("turn 40", "1m ago"),
            ],
            Some("[38-41 of 41 items]"),
        ))
        .page
        .unwrap();
        let top_drift_spec = TargetSpec::new("turn 38", 4, Some("turn 37"), Some("turn 39"));
        assert_eq!(
            paginated_top.resolve_target(&top_drift_spec),
            TargetResolution::Resolved(0)
        );
        let valid_last_spec = TargetSpec::new("turn 40", 1, Some("turn 39"), None);
        assert_eq!(
            paginated_top.resolve_target(&valid_last_spec),
            TargetResolution::Resolved(2)
        );
    }

    #[test]
    fn page_snapshot_liveness_and_metamorphic_invariants() {
        let base_page = PageSnapshot::inspect(&render_rewind_page(
            None,
            &[
                ("turn 38", "3m ago"),
                ("turn 39", "2m ago"),
                ("turn 40", "1m ago"),
            ],
            Some("[38-41 of 41 items]"),
        ))
        .page
        .unwrap();

        // Liveness：存在合法前邻且核实紧邻 `> (current)` 时，即使 expected_offset 发生漂移也应放行。
        let drifted_last_anchored = TargetSpec::new("turn 40", 2, Some("turn 39"), None);
        assert_eq!(
            base_page.resolve_target(&drifted_last_anchored),
            TargetResolution::Resolved(2),
            "合法前邻命中且后邻确为 > (current) 的偏移回退应保持放行"
        );
        // Safety 对照：无前邻文本锚点（仅单条/页顶翻出）且偏移漂移时不得盲目放行。
        let single_page =
            PageSnapshot::inspect(&render_rewind_page(None, &[("唯一消息", "1m ago")], None))
                .page
                .unwrap();
        assert_eq!(
            single_page.resolve_target(&TargetSpec::new("唯一消息", 2, None, None)),
            TargetResolution::Mismatch("offset_or_neighbor_mismatch"),
            "缺少任何文本邻域锚点且偏移失配时必须拒绝"
        );
        // Safety 对照：偏移一致但声明前邻在 ConPTY 半帧中仅渲染出前缀（has_age=false）时必须返回 Incomplete 等待下一帧。
        let half_page = PageSnapshot {
            entries: vec![
                picker::PageEntry {
                    index: 0,
                    offset_from_current: 2,
                    gutter: 2,
                    label: "turn 39".into(),
                    has_age: false,
                },
                picker::PageEntry {
                    index: 1,
                    offset_from_current: 1,
                    gutter: 2,
                    label: "turn 40".into(),
                    has_age: true,
                },
            ],
            focused: FocusedSlot::Current,
            gutter: 2,
            total: None,
            range_start: None,
            range_end: None,
        };
        assert_eq!(
            half_page.resolve_target(&TargetSpec::new(
                "turn 40",
                1,
                Some("turn 39 full prompt"),
                None
            )),
            TargetResolution::Incomplete("partial_entry"),
            "已声明前邻处于半帧渲染时必须等待下一帧而不得提前放行"
        );

        // 蜕变关系 MR-4a：在双侧锚定目标之前增删无关早期条目，不改变目标解析结果（同一条文本）。
        let extended_page = PageSnapshot::inspect(&render_rewind_page(
            None,
            &[
                ("turn 36", "5m ago"),
                ("turn 37", "4m ago"),
                ("turn 38", "3m ago"),
                ("turn 39", "2m ago"),
                ("turn 40", "1m ago"),
            ],
            Some("[36-41 of 41 items]"),
        ))
        .page
        .unwrap();
        // 蜕变关系 MR-4b：双侧严格锚定的中间目标对 expected_offset 做 ±1 偏移扰动仍稳定命中，
        // 而缺失后邻的 AGY-017 场景在任意扰动下绝不误选。
        for perturbed_offset in [1usize, 2, 3, 4] {
            let middle_spec = TargetSpec::new(
                "turn 39",
                perturbed_offset,
                Some("turn 38"),
                Some("turn 40"),
            );
            let r_base = base_page.resolve_target(&middle_spec);
            let r_ext = extended_page.resolve_target(&middle_spec);
            let TargetResolution::Resolved(i_base) = r_base else {
                panic!("双侧严密锚定中间项偏移 {perturbed_offset} 应稳定解析: {r_base:?}");
            };
            let TargetResolution::Resolved(i_ext) = r_ext else {
                panic!("增补无关早期条目后偏移 {perturbed_offset} 仍应稳定解析: {r_ext:?}");
            };
            assert_eq!(base_page.entries[i_base].label, compact_text("turn 39"));
            assert_eq!(extended_page.entries[i_ext].label, compact_text("turn 39"));

            let bad_trailing_spec = TargetSpec::new(
                "turn 40",
                perturbed_offset,
                Some("turn 39"),
                Some("未落盘误发引导"),
            );
            assert!(
                !matches!(
                    base_page.resolve_target(&bad_trailing_spec),
                    TargetResolution::Resolved(_)
                ),
                "AGY-017 缺失预期后邻在任意偏移扰动 {perturbed_offset} 下都不得放行"
            );
        }
    }

    #[test]
    fn teardown_wsl_pty_child_runs_linux_cleanup_before_windows_fallback() {
        // 1) Linux 清理后桥接自然退出：严禁触发 Windows Job 强杀兜底。
        let mut events = Vec::new();
        let mut polls = 0usize;
        let exited_cleanly = teardown_wsl_pty_child(
            &mut events,
            |log| log.push("linux_cleanup"),
            |log| {
                polls += 1;
                log.push("poll");
                polls >= 2
            },
            |log| log.push("windows_fallback"),
            Duration::from_millis(200),
        );
        assert!(exited_cleanly);
        assert_eq!(events[0], "linux_cleanup");
        assert!(
            !events.contains(&"windows_fallback"),
            "自然退出时不得触发 Windows 强杀兜底：{events:?}"
        );

        // 2) Linux 清理后仍卡死超窗：必须在 Linux 清理之后才调用 Windows Job 兜底。
        let mut stuck_events = Vec::new();
        let exited_stuck = teardown_wsl_pty_child(
            &mut stuck_events,
            |log| log.push("linux_cleanup"),
            |_| false,
            |log| log.push("windows_fallback"),
            Duration::from_millis(40),
        );
        assert!(!exited_stuck);
        assert_eq!(stuck_events, vec!["linux_cleanup", "windows_fallback"]);
    }
}
