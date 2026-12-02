//! 官方 AGY TUI 最后一条消息 `/rewind` 执行器：
//! - 全程通过无窗口 Windows ConPTY / Linux PTY（`portable_pty`）驱动目标实例官方 `agy --conversation <id>`；
//! - 使用会话级 `--settings` 临时挂载 `statusLine` JSON 回调并锁定 `editorMode: "default"`、`altScreenMode: "never"`、`showFeedbackSurvey: false`，不改写用户 `settings.json`；
//! - 每次 `statusLine` 回调写入独立原子命名文件，彻底消除 Windows 轮询读取与 `[IO.File]::Replace` 的共享锁冲突；
//! - 严格校验 `Rewind Conversation` 面板停留在 `> (current)`、目标末条消息摘要匹配且单次上移选中目标项后才确认回车，并结合排空窗口与终态稳态确认区分多轮原位回退与单轮清空新会话。

use super::acp::EnvConfig;
#[cfg(windows)]
use super::quota_tui::ProcessJob;
use super::quota_tui::{
    WslTempDirCleanup, cleanup_wsl_dir_path, hidden_conpty_command, run_wsl_file_command,
    wsl_temp_directory,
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
const QUIET_BEFORE_CONFIRM: Duration = Duration::from_millis(350);
const MAX_DRAIN_BEFORE_CONFIRM: Duration = Duration::from_millis(1500);
const IN_PLACE_SETTLE_WINDOW: Duration = Duration::from_millis(900);
const GRACEFUL_EXIT_TIMEOUT: Duration = Duration::from_millis(2500);
const MAX_OUTPUT: usize = 256 * 1024;
const SINK_DIR_ENV: &str = "ELVES_AGY_REWIND_DIR";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RewindOutcome {
    /// 多轮会话由官方 `/rewind` 原位回退末轮与工作区文件，可继续恢复原 `native_id`。
    RewoundInPlace,
    /// 单轮会话由官方 `/rewind` 回退工作区文件并将 TUI 会话清空（`conversation_id == ""`）；
    /// 原磁盘会话仍保留旧首轮，后续重发必须创建新原生会话接续。
    ClearedToNewSession,
}

pub(super) async fn rewind_last_message(
    config: &EnvConfig,
    native_id: &str,
    cwd: &str,
    linux_cwd: &str,
    expected_text: &str,
) -> anyhow::Result<RewindOutcome> {
    ensure!(
        super::local_store::valid_native_id(native_id),
        "Antigravity 原生会话 ID 无效，无法执行 /rewind"
    );
    let config = config.clone();
    let native_id = native_id.to_owned();
    let cwd = cwd.to_owned();
    let linux_cwd = linux_cwd.to_owned();
    let expected_text = expected_text.to_owned();
    tokio::task::spawn_blocking(move || {
        run_blocking(&config, &native_id, &cwd, &linux_cwd, &expected_text)
    })
    .await
    .context("Antigravity /rewind 后台执行线程异常中断")?
}

fn run_blocking(
    config: &EnvConfig,
    native_id: &str,
    cwd: &str,
    linux_cwd: &str,
    expected_text: &str,
) -> anyhow::Result<RewindOutcome> {
    let mut terminal = RewindTerminal::start(config, native_id, cwd, linux_cwd)?;
    terminal.execute(native_id, expected_text)
}

// 每次 statusLine 回调写入全新且仅写一次的 `status-<ts>-<pid>-<rand>.json`，避免覆盖轮询中正打开的旧文件导致 Windows 共享锁冲突。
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

fn rewind_settings(windows: bool) -> String {
    let command = if windows {
        let bytes: Vec<_> = WINDOWS_SINK
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        format!(
            "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )
    } else {
        UNIX_SINK.to_owned()
    };
    json!({
        "statusLine": { "type": "command", "enabled": true, "command": command },
        // 会话级临时覆写：屏蔽 Vim 模式、altscreen 缓冲和反馈问卷，确保 `/rewind` 按键序列稳定且不改写用户设置。
        "editorMode": "default",
        "altScreenMode": "never",
        "showFeedbackSurvey": false
    })
    .to_string()
}

fn build_command(
    config: &EnvConfig,
    native_id: &str,
    cwd: &str,
    linux_cwd: &str,
    directory: &Path,
) -> anyhow::Result<CommandBuilder> {
    config.validate()?;
    let settings = rewind_settings(cfg!(windows) && config.is_local());
    let mut cmd;
    if config.is_local() {
        cmd = hidden_conpty_command(&config.executable);
        if !cwd.trim().is_empty() && Path::new(cwd).is_dir() {
            cmd.cwd(cwd);
        } else {
            cmd.cwd(
                directories::BaseDirs::new()
                    .context("无法确定 AGY 用户主目录")?
                    .home_dir(),
            );
        }
        cmd.args(["--conversation", native_id, "--settings", &settings]);
        cmd.env(SINK_DIR_ENV, directory);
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
            r#"set -e; umask 077; mkdir -- "$1"; export ELVES_AGY_REWIND_DIR="$1"; shift; exec "$@""#,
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
    Ok(cmd)
}

struct RewindTerminal {
    config: EnvConfig,
    child: Box<dyn Child + Send + Sync>,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    output: Arc<Mutex<Vec<u8>>>,
    reader: Option<std::thread::JoinHandle<()>>,
    directory: tempfile::TempDir,
    #[cfg(windows)]
    job: ProcessJob,
}

impl RewindTerminal {
    fn start(
        config: &EnvConfig,
        native_id: &str,
        cwd: &str,
        linux_cwd: &str,
    ) -> anyhow::Result<Self> {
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
        let mut child = pair
            .slave
            .spawn_command(build_command(
                config,
                native_id,
                cwd,
                linux_cwd,
                directory.path(),
            )?)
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
            child,
            master: Some(pair.master),
            writer,
            output,
            reader: Some(reader),
            directory,
            #[cfg(windows)]
            job,
        })
    }

    fn poll_interval(&self) -> Duration {
        if self.config.is_local() {
            Duration::from_millis(60)
        } else {
            Duration::from_millis(200)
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
        let deadline = Instant::now() + MAX_DRAIN_BEFORE_CONFIRM;
        while Instant::now() < deadline {
            self.check_alive("等待回调稳定", true)?;
            let current = self.snapshot().map(|(_, token)| token);
            if current != last_token {
                last_token = current;
                last_change = Instant::now();
            } else if last_change.elapsed() >= QUIET_BEFORE_CONFIRM {
                break;
            }
            std::thread::sleep(self.poll_interval());
        }
        Ok(last_token)
    }

    fn execute(&mut self, native_id: &str, expected_text: &str) -> anyhow::Result<RewindOutcome> {
        let expected_snippet = expected_rewind_snippet(expected_text);
        // 阶段 1：等待目标会话恢复并进入空闲态；若首次在 TUI 打开该目录触发信任提示，按确认继续。
        let init_deadline = Instant::now() + INIT_TIMEOUT;
        let mut trust_confirmed = false;
        loop {
            self.check_alive("初始化", true)?;
            let plain = self.plain_output();
            if !trust_confirmed && is_workspace_trust_prompt(&plain) {
                self.send(b"\r")?;
                trust_confirmed = true;
            }
            if let Some((value, _)) = self.snapshot() {
                if value["agent_state"] == "idle"
                    && value["conversation_id"].as_str() == Some(native_id)
                {
                    ensure!(
                        value["tool_confirmation_pending"] != true,
                        "Antigravity 原生会话存在待确认工具操作，无法执行 /rewind"
                    );
                    break;
                }
            }
            ensure!(
                Instant::now() < init_deadline,
                "等待 Antigravity 会话就绪超时，未能执行 /rewind"
            );
            std::thread::sleep(self.poll_interval());
        }

        // 阶段 2：发送 `/rewind`，等待面板明确停留在 `> (current)`，并核对末条待回退消息与目标文本一致。
        std::thread::sleep(Duration::from_millis(200));
        self.clear_output();
        self.send(b"\x15/rewind\r")?;
        let picker_deadline = Instant::now() + PICKER_TIMEOUT;
        loop {
            self.check_alive("打开 /rewind 面板", true)?;
            let plain = self.plain_output();
            if is_no_rewindable_messages(&plain) {
                let _ = self.send(b"\x1b");
                bail!("Antigravity 原生会话没有可回退的历史消息");
            }
            if is_rewind_picker_at_current(&plain) {
                if !expected_snippet.is_empty()
                    && !picker_last_entry_matches(&plain, &expected_snippet)
                {
                    let _ = self.send(b"\x1b");
                    bail!("Antigravity /rewind 面板中的末条消息与预期编辑目标不一致，已取消回退");
                }
                break;
            }
            ensure!(
                Instant::now() < picker_deadline,
                "未能在 Antigravity TUI 中打开 /rewind 选择面板"
            );
            std::thread::sleep(self.poll_interval());
        }

        // 阶段 3：上移一次选中最后一条用户消息，核对光标已离开 `> (current)` 且命中目标消息后再回车确认。
        self.clear_output();
        self.send(b"\x1b[A")?;
        let select_deadline = Instant::now() + SELECT_TIMEOUT;
        loop {
            self.check_alive("选择末条消息", true)?;
            let plain = self.plain_output();
            if is_rewind_selection_moved_off_current(&plain, &expected_snippet) {
                break;
            }
            if Instant::now() >= select_deadline {
                let _ = self.send(b"\x1b");
                bail!("未能在 /rewind 面板中选中目标最后一条用户消息，已取消回退");
            }
            std::thread::sleep(self.poll_interval());
        }

        // 阶段 4：排空在途旧回调后回车确认官方 `/rewind`，通过严格更新的 statusLine 与稳态窗口区分原位回退与单轮清空。
        let before_confirm = self.drain_inflight_callbacks()?;
        self.clear_output();
        self.send(b"\r")?;
        let confirm_deadline = Instant::now() + CONFIRM_TIMEOUT;
        let mut first_in_place_at: Option<Instant> = None;
        let outcome = loop {
            // 回车确认后 `/rewind` 已不可逆，仅检查子进程是否异常退出，不再因偶发状态栏提示误中止。
            self.check_alive("确认 /rewind", false)?;
            let plain = self.plain_output();
            if let Some((value, token)) = self.snapshot() {
                let is_fresh = before_confirm
                    .as_ref()
                    .is_none_or(|prev| token.as_str() > prev.as_str());
                if is_fresh && value["agent_state"] == "idle" {
                    let conv = value["conversation_id"].as_str().unwrap_or("");
                    if conv.is_empty() {
                        break RewindOutcome::ClearedToNewSession;
                    }
                    if conv == native_id && is_rewind_completed_prompt(&plain) {
                        let started = *first_in_place_at.get_or_insert_with(Instant::now);
                        if started.elapsed() >= IN_PLACE_SETTLE_WINDOW {
                            break RewindOutcome::RewoundInPlace;
                        }
                    } else {
                        first_in_place_at = None;
                    }
                }
            }
            ensure!(
                Instant::now() < confirm_deadline,
                "等待 Antigravity /rewind 完成确认超时；请核对工作区文件与会话状态后再试"
            );
            std::thread::sleep(self.poll_interval());
        };

        // 留出落盘窗口，并用 Esc + Ctrl+C 优雅退出（绝不再发回车，避免误提交已回填进输入框的旧消息）。
        std::thread::sleep(Duration::from_millis(250));
        let _ = self.send(b"\x1b\x03");
        std::thread::sleep(Duration::from_millis(150));
        let _ = self.send(b"\x03");
        let exit_deadline = Instant::now() + GRACEFUL_EXIT_TIMEOUT;
        while Instant::now() < exit_deadline {
            if self.child.try_wait()?.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(outcome)
    }
}

impl Drop for RewindTerminal {
    fn drop(&mut self) {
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
        // 先关闭 master 再 join reader，避免 Windows ConPTY ClosePseudoConsole 死锁。
        drop(self.master.take());
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        if !self.config.is_local() {
            cleanup_wsl_dir_path(&self.config, &self.wsl_directory());
        }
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

/// 从待编辑用户消息首行提取最多 12 个非空白字符作为 `/rewind` 列表匹配指纹，
/// 避免消息过长被 TUI 省略号截断，同时拦截前后端失步误回退上一轮的风险。
fn expected_rewind_snippet(expected_text: &str) -> String {
    let first_line = expected_text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    compact_text(first_line).chars().take(12).collect()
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

fn picker_last_entry_matches(plain: &str, expected_snippet: &str) -> bool {
    if expected_snippet.is_empty() {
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
    tail_window.contains(expected_snippet)
}

fn is_rewind_selection_moved_off_current(plain: &str, expected_snippet: &str) -> bool {
    let compact = compact_text(plain);
    if compact.is_empty() || last_current_is_selected(&compact) {
        return false;
    }
    if !expected_snippet.is_empty() {
        // 选中末条消息后，光标标记 `>` 紧邻目标消息前缀（或前 8 字符防极窄截断）。
        let short_prefix: String = expected_snippet.chars().take(8).collect();
        let needle = format!(">{expected_snippet}");
        let short_needle = format!(">{short_prefix}");
        return compact.contains(&needle) || compact.contains(&short_needle);
    }
    // 纯图片无正文消息时：要求出现非 `> (current)` 的选中光标且不是纯状态栏刷新。
    plain.contains('>') && compact != "elves-rewind"
}

fn is_rewind_completed_prompt(plain: &str) -> bool {
    if is_rewind_picker_at_current(plain) {
        return false;
    }
    let compact = compact_text(plain);
    if last_current_is_selected(&compact) {
        return false;
    }
    // 回退完成后主界面必须重新绘制底部输入区横线分隔符（`────`），不再把零星 `>` 或状态栏输出误判为完成。
    plain.contains("────")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_real_agy_1_5_21_trust_prompt_and_rewind_picker_states() {
        let trust = "Accessing workspace:\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit";
        assert!(is_workspace_trust_prompt(trust));

        let snippet = expected_rewind_snippet("Overwrite probe.txt with exact text v2");
        let wrong_snippet = expected_rewind_snippet("Remember codeword ALPHA-111.");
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
        let after_enter = "────────────\n> Overwrite probe.txt with exact text v2\n────────────\nelves-rewind";
        assert!(is_rewind_completed_prompt(after_enter));
    }

    #[test]
    fn handles_user_message_containing_literal_current_marker() {
        let text = "Explain > (current) in TUI";
        let snippet = expected_rewind_snippet(text);
        let opened = " Rewind Conversation   Explain > (current) in TUI (1m ago) > (current) enter Select esc Cancel";
        assert!(is_rewind_picker_at_current(opened));
        assert!(picker_last_entry_matches(opened, &snippet));
        assert!(!is_rewind_selection_moved_off_current(opened, &snippet));

        let moved_up = " > Explain > (current) in TUI (1m ago)   (current)";
        assert!(is_rewind_selection_moved_off_current(moved_up, &snippet));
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
}
