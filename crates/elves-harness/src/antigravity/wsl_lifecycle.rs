//! WSL 子进程优雅退出包装、UTF-16LE `wsl.exe` 系统报错解码透传与按发行版指数退避。
//!
//! 根因与约束（AGY-012）：
//! 1. 直接给 `wsl.exe` 短命令挂 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Windows `ProcessJob`，在主进程
//!    已退出但慢退出/阻塞的 Windows Interop MCP 子进程仍存活时，Rust 侧 `Drop` `ProcessJob` 会强杀
//!    Windows 侧 `wslhost.exe` / `node.exe`，导致 Linux 侧 `/init` 与 `Relay(<pid>)` 孤儿永久滞留并
//!    耗尽 WSL 2 的 2,048 条 VMBus 通道。
//! 2. 因此所有 WSL 短命令统一在 Linux 侧以独立进程组（`setsid`）+ 唯一标记环境变量
//!    `ELVES_AGY_CMD_TOKEN` 包装运行：主进程退出后、离开 Linux 前先对同组及同标记残留子进程发
//!    `SIGTERM`（无残留则 0 延迟退出；有残留则最多等待 2.5s），超窗再发 `SIGKILL` 收尾；
//!    超时/取消路径同样坚持“先 Linux 优雅收敛、再等 `wsl.exe` 自然退出、最后 Windows `ProcessJob` 兜底”。
//! 3. `wsl.exe` 在宿主系统异常时常将 UTF-16LE 报错（如 `Wsl/Service/WSAENOBUFS`）写往 `stdout` 而非
//!    `stderr`；本模块统一解码并识别 WSL 系统级故障，对持续失败按发行版实施指数退避，避免高频重试雪上加霜。

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::process::{Child, Command};

use super::acp::EnvConfig;

/// 注入到单次 WSL 短命令 Linux 进程树的唯一标记环境变量名，用于精确清理残留子进程而不伤及无关会话。
pub(crate) const WSL_CMD_TOKEN_ENV: &str = "ELVES_AGY_CMD_TOKEN";

/// WSL 短命令单行优雅退出包装器（经 `/bin/bash -lc` 在目标登录环境运行，保留 `TZ`、`PATH` 与 `~`）：
/// - 注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 与本次唯一的 `ELVES_AGY_CMD_TOKEN`；
/// - 使用 `setsid` 让目标命令运行在独立进程组，原样继承 `stdout`/`stderr` 不混入任何杂音；
/// - 等待主进程结束并记录真实退出码；若无残留活进程立即返回（不额外 sleep）；
/// - 若存在残留同组/同标记活进程，先发 `SIGTERM` 最多等待 2.5s（每 50ms 检查，清空即刻退出），
///   仍顽固存活再发 `SIGKILL` 并最多等待 0.5s 确认收敛，最终以主进程真实退出码退出 Linux。
const WSL_GRACEFUL_WRAPPER_SCRIPT: &str = concat!(
    r#"export AGY_CLI_DISABLE_AUTO_UPDATE=true ELVES_AGY_CMD_TOKEN="$1"; shift; g=0; "#,
    r#"c(){ local s="$1" q st f a=0; "#,
    r#"[ "$g" -gt 0 ] && kill -0 -- -"$g" 2>/dev/null && { a=1; [ "$s" != 0 ] && kill -s "$s" -- -"$g" 2>/dev/null || true; }; "#,
    r#"for f in $(env -u ELVES_AGY_CMD_TOKEN grep -Fla "ELVES_AGY_CMD_TOKEN=$ELVES_AGY_CMD_TOKEN" /proc/[0-9]*/environ 2>/dev/null); do "#,
    r#"q="${f#/proc/}"; q="${q%/environ}"; [ "$q" = "$$" ] || [ "$q" = "$PPID" ] && continue; "#,
    r#"read -r st < "/proc/$q/stat" 2>/dev/null || continue; st="${st##*) }"; case "$st" in Z*|X*) continue;; esac; "#,
    r#"a=1; [ "$s" != 0 ] && kill -s "$s" "$q" 2>/dev/null || true; done; return $((1-a)); }; "#,
    r#"if command -v setsid >/dev/null 2>&1; then setsid "$@" & p=$!; g=$p; else "$@" & p=$!; fi; "#,
    r#"trap 'c SIGTERM' TERM INT; wait "$p"; rc=$?; "#,
    r#"if c SIGTERM; then i=0; while [ "$i" -lt 50 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; i=$((i+1)); done; "#,
    r#"if c 0; then c SIGKILL || true; i=0; while [ "$i" -lt 10 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; i=$((i+1)); done; fi; fi; "#,
    r#"exit "$rc""#
);

/// WSL 按专属环境变量精准清理单行脚本（`/bin/sh -c`，不依赖 Python，绝不误杀无关进程）：
/// - 参数 `$1` 为环境变量名（如 `ELVES_AGY_CMD_TOKEN` 或 `ELVES_ACP_CONN_ID`），`$2` 为唯一值；
/// - 先对匹配到的非僵尸活进程（及其作为组长的进程组）发 `SIGTERM`，最多等 1.5s；
/// - 仍存活则发 `SIGKILL` 并最多等 0.5s 确认离开活态。
const WSL_ENV_CLEANUP_SCRIPT: &str = concat!(
    r#"_k="$1"; _v="$2"; "#,
    r#"c(){ _s="$1"; _a=0; "#,
    r#"for _f in $(grep -Fla "$_k=$_v" /proc/[0-9]*/environ 2>/dev/null); do "#,
    r#"_q="${_f#/proc/}"; _q="${_q%/environ}"; [ "$_q" = "$$" ] || [ "$_q" = "$PPID" ] && continue; "#,
    r#"read -r _st < "/proc/$_q/stat" 2>/dev/null || continue; set -- ${_st##*) }; case "$1" in Z|X) continue;; esac; "#,
    r#"_a=1; if [ "$_s" != 0 ]; then [ "$3" = "$_q" ] && kill -s "$_s" -- -"$_q" 2>/dev/null || true; kill -s "$_s" "$_q" 2>/dev/null || true; fi; "#,
    r#"done; return $((1-_a)); }; "#,
    r#"if c SIGTERM; then _i=0; while [ "$_i" -lt 30 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; _i=$((_i+1)); done; "#,
    r#"if c 0; then c SIGKILL || true; _i=0; while [ "$_i" -lt 10 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; _i=$((_i+1)); done; fi; fi"#
);

const WSL_CLEANUP_COMMAND_TIMEOUT: Duration = Duration::from_secs(4);
const WSL_CHILD_GRACEFUL_WAIT: Duration = Duration::from_millis(1500);
const WSL_CHILD_KILL_WAIT: Duration = Duration::from_secs(2);
const WSL_BACKOFF_BASE: Duration = Duration::from_secs(30);
const WSL_BACKOFF_MAX: Duration = Duration::from_secs(300);
const MAX_WSL_ERROR_CHARS: usize = 240;

/// 生成单次 WSL 短命令专属标记令牌（纯 ASCII，不含 Shell 元字符）。
pub(crate) fn next_wsl_cmd_token() -> String {
    format!("elves-agy-cmd-{}", uuid::Uuid::new_v4().simple())
}

/// 跨平台封装可选的 Windows `ProcessJob`，供短命令与超时优雅清理统一托管。
#[derive(Default)]
pub(crate) struct OptionalProcessJob {
    #[cfg(windows)]
    inner: Option<super::quota_tui::ProcessJob>,
}

impl OptionalProcessJob {
    pub(crate) fn attach(child: &Child) -> Self {
        #[cfg(windows)]
        {
            Self {
                inner: super::quota_tui::ProcessJob::attach(child.raw_handle()).ok(),
            }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Self {}
        }
    }

    pub(crate) fn terminate(&self) {
        #[cfg(windows)]
        if let Some(ref job) = self.inner {
            job.terminate();
        }
    }
}

/// 判断字节序列是否为 UTF-16LE（带 BOM 或无 BOM 的 null-interleaved `wsl.exe` 系统报错）。
fn looks_like_utf16le(bytes: &[u8]) -> bool {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        return true;
    }
    if bytes.len() < 2 || !bytes.contains(&0) {
        return false;
    }
    let sample_pairs = (bytes.len() / 2).min(256);
    if sample_pairs == 0 {
        return false;
    }
    let mut odd_zero = 0usize;
    let mut even_zero = 0usize;
    let mut has_utf16le_newline = false;
    for pair in bytes.chunks_exact(2).take(sample_pairs) {
        if pair[0] != 0 && pair[1] == 0 {
            odd_zero += 1;
        } else if pair[0] == 0 && pair[1] != 0 {
            even_zero += 1;
        }
        if pair == [b'\n', 0] || pair == [b'\r', 0] {
            has_utf16le_newline = true;
        }
    }
    let has_wsl_utf16le_sig = bytes
        .windows(8)
        .any(|w| w.eq_ignore_ascii_case(b"W\0s\0l\0/\0"));
    if has_wsl_utf16le_sig {
        return true;
    }
    odd_zero > 0
        && odd_zero >= even_zero.saturating_mul(2)
        && (odd_zero.saturating_mul(4) >= sample_pairs || has_utf16le_newline)
}

/// 解码 `wsl.exe` 的 `stdout`/`stderr` 原始字节：
/// - 准确识别带 BOM (`0xFF 0xFE`) 及无 BOM 的 UTF-16LE（如 `W\0s\0l\0/\0S\0e\0r\0v\0i\0c\0e\0/...`）；
/// - 其余内容安全回退 UTF-8 lossy；
/// - 统一清理前导 BOM、残留 `\0`、`\r\n` 换行及首尾空白。
pub(crate) fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let raw = if looks_like_utf16le(bytes) {
        let body = if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
            &bytes[2..]
        } else {
            bytes
        };
        let units: Vec<u16> = body
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace('\0', "")
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    normalized.trim().to_owned()
}

fn is_ascii_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_ascii_token_case_insensitive(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return false;
    }
    for i in 0..=(h.len() - n.len()) {
        if !h[i..i + n.len()].eq_ignore_ascii_case(n) {
            continue;
        }
        let left_ok = i == 0 || !is_ascii_word_byte(h[i - 1]);
        let right_ok = i + n.len() == h.len() || !is_ascii_word_byte(h[i + n.len()]);
        if left_ok && right_ok {
            return true;
        }
    }
    false
}

/// 识别 `Wsl/<Code>` 前缀（排除路径形态如 `/wsl/foo` 或 `\\wsl.localhost\...`）。
fn contains_wsl_error_code_prefix(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 5 {
        return false;
    }
    for i in 0..=(bytes.len() - 5) {
        if !bytes[i..i + 4].eq_ignore_ascii_case(b"wsl/") {
            continue;
        }
        let left_ok = i == 0
            || !matches!(bytes[i - 1], b'/' | b'\\' | b'.' | b'-' | b'_' | b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9');
        let next = bytes[i + 4];
        if left_ok && next.is_ascii_alphabetic() {
            return true;
        }
    }
    false
}

fn looks_like_wsl_system_error_text(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    lower.contains("wsl/service/")
        || lower.contains("wsl/callvm/")
        || lower.contains("wsl/e_")
        || contains_wsl_error_code_prefix(text)
        || lower.contains("wsaenobufs")
        || contains_ascii_token_case_insensitive(text, "E_ABORT")
        || lower.contains("hcs_e_")
        || lower.contains("hcn_e_")
        || lower.contains("0x800705aa")
        || lower.contains("os error 1450")
}

fn compact_wsl_error_summary(text: &str) -> Option<String> {
    let mut parts = Vec::new();
    for raw_line in text.lines() {
        let cleaned: String = raw_line
            .chars()
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect();
        let trimmed = cleaned.trim();
        if !trimmed.is_empty() {
            parts.push(trimmed.to_owned());
        }
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join(" | ");
    let truncated = if joined.chars().count() > MAX_WSL_ERROR_CHARS {
        format!(
            "{}…",
            joined
                .chars()
                .take(MAX_WSL_ERROR_CHARS - 1)
                .collect::<String>()
        )
    } else {
        joined
    };
    Some(truncated)
}

/// 优先从 `stdout`、其次从 `stderr` 中提取 `wsl.exe` 宿主系统级报错（如 `Wsl/Service/WSAENOBUFS`、
/// `Wsl/...`、`WSAENOBUFS`、`E_ABORT` 等），自动解码 UTF-16LE 与普通 UTF-8。
pub(crate) fn extract_wsl_system_error(stdout: &[u8], stderr: &[u8]) -> Option<String> {
    let stdout_text = decode_wsl_output(stdout);
    if looks_like_wsl_system_error_text(&stdout_text)
        && let Some(summary) = compact_wsl_error_summary(&stdout_text)
    {
        return Some(summary);
    }
    let stderr_text = decode_wsl_output(stderr);
    if looks_like_wsl_system_error_text(&stderr_text)
        && let Some(summary) = compact_wsl_error_summary(&stderr_text)
    {
        return Some(summary);
    }
    None
}

/// 判定是否为 WSL 宿主系统级异常（`exit_code == Some(-1)` 或 `Wsl/Service/` / `WSAENOBUFS` / `os error 1450` 等）。
pub(crate) fn is_wsl_service_resource_error(text: &str, exit_code: Option<i32>) -> bool {
    if exit_code == Some(-1) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    lower.contains("wsl/service/")
        || lower.contains("wsl/callvm/")
        || lower.contains("wsl/e_")
        || lower.contains("wsaenobufs")
        || lower.contains("os error 1450")
        || lower.contains("0x800705aa")
        || contains_ascii_token_case_insensitive(text, "E_ABORT")
}

/// 构造带 Linux 进程组优雅退出包装的 WSL 短命令（经 `hidden_tokio_command("wsl.exe")` 无窗口启动）。
///
/// 严格保留目标 WSL 发行版、用户、Home 目录（`--cd ~`）和 `/bin/bash -lc` 登录环境（继承目标 WSL 的有效 `TZ` 与 `PATH`），
/// 同时注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 与唯一标记 `ELVES_AGY_CMD_TOKEN=<token>`。
pub(crate) fn build_wsl_graceful_command(
    config: &EnvConfig,
    token: &str,
    program_args: &[&str],
) -> anyhow::Result<Command> {
    config.validate()?;
    anyhow::ensure!(!config.is_local(), "仅 WSL 实例使用 WSL 优雅退出包装命令");
    anyhow::ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
    anyhow::ensure!(valid_env_value(token), "WSL 命令跟踪标记无效");
    let mut cmd = crate::process::hidden_tokio_command("wsl.exe");
    cmd.args([
        "--distribution",
        &config.distribution,
        "--user",
        &config.user,
        "--cd",
        "~",
        "--exec",
        "/bin/bash",
        "-lc",
        WSL_GRACEFUL_WRAPPER_SCRIPT,
        "--",
        token,
        &config.executable,
    ]);
    cmd.args(program_args);
    Ok(cmd)
}

fn valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn valid_env_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// 构造按唯一环境变量在目标 WSL 内精准执行 `SIGTERM -> SIGKILL` 清理的轻量命令。
pub(crate) fn build_wsl_env_cleanup_command(
    distribution: &str,
    user: &str,
    env_key: &str,
    env_value: &str,
) -> anyhow::Result<Command> {
    anyhow::ensure!(cfg!(windows), "WSL 清理命令仅支持 Windows 宿主");
    anyhow::ensure!(
        !distribution.is_empty()
            && !user.is_empty()
            && valid_env_key(env_key)
            && valid_env_value(env_value),
        "WSL 进程清理参数无效"
    );
    let mut cmd = crate::process::hidden_tokio_command("wsl.exe");
    cmd.args([
        "--distribution",
        distribution,
        "--user",
        user,
        "--cd",
        "~",
        "--exec",
        "/bin/sh",
        "-c",
        WSL_ENV_CLEANUP_SCRIPT,
        "--",
        env_key,
        env_value,
    ]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    Ok(cmd)
}

/// 构造按 `ELVES_AGY_CMD_TOKEN` 清理单次 WSL 短命令进程树的轻量命令。
pub(crate) fn build_wsl_token_cleanup_command(
    distribution: &str,
    user: &str,
    token: &str,
) -> anyhow::Result<Command> {
    build_wsl_env_cleanup_command(distribution, user, WSL_CMD_TOKEN_ENV, token)
}

async fn run_wsl_cleanup_command(mut cmd: Command) {
    let Ok(mut cleanup_child) = cmd.spawn() else {
        return;
    };
    if tokio::time::timeout(WSL_CLEANUP_COMMAND_TIMEOUT, cleanup_child.wait())
        .await
        .is_err()
    {
        let _ = cleanup_child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(1), cleanup_child.wait()).await;
    }
}

/// 异步在目标 WSL 发行版内按专属环境变量精准执行 `SIGTERM -> 有界等待 -> SIGKILL` 清理。
/// 供 `usage.rs` 短命令超时路径与 `acp.rs` WSL 会话宿主关闭路径共用，绝不误杀用户终端或无关会话。
pub(crate) async fn terminate_wsl_processes_by_env(
    distribution: &str,
    user: &str,
    env_key: &str,
    env_value: &str,
) {
    if !cfg!(windows) || distribution.is_empty() || user.is_empty() {
        return;
    }
    let Ok(cmd) = build_wsl_env_cleanup_command(distribution, user, env_key, env_value) else {
        return;
    };
    run_wsl_cleanup_command(cmd).await;
}

/// 超时/取消/异常路径上的 WSL 短命令分阶段优雅终止：
/// 1. 绝不先 Drop 或 `terminate()` Windows `ProcessJob` 硬杀 `wslhost.exe` / Windows Interop；
/// 2. 先向目标 WSL 发起按 `ELVES_AGY_CMD_TOKEN` 精准定位的 Linux 侧 `SIGTERM -> SIGKILL` 清理；
/// 3. 等待原 `wsl.exe` `child.wait()` 短暂自然收敛（1.5s）；
/// 4. 仅当仍未自然退出时，最后才释放/终止 `ProcessJob` 与 `child.start_kill()` 兜底。
pub(crate) async fn terminate_wsl_command_gracefully(
    distribution: &str,
    user: &str,
    token: &str,
    child: &mut Child,
    job: OptionalProcessJob,
) {
    if !distribution.is_empty() && !user.is_empty() && !token.is_empty() {
        if let Ok(cmd) = build_wsl_token_cleanup_command(distribution, user, token) {
            run_wsl_cleanup_command(cmd).await;
        }
        if tokio::time::timeout(WSL_CHILD_GRACEFUL_WAIT, child.wait())
            .await
            .is_ok()
        {
            drop(job);
            return;
        }
    }
    job.terminate();
    let _ = child.start_kill();
    let _ = tokio::time::timeout(WSL_CHILD_KILL_WAIT, child.wait()).await;
    drop(job);
}

#[derive(Debug, Clone)]
struct BackoffEntry {
    failures: u32,
    blocked_until: Instant,
    last_error: String,
}

/// 线程安全的按 WSL 发行版维度指数退避状态机（30s -> 60s -> 120s -> 240s -> 上限 300s，任一次成功立即归零）。
#[derive(Debug, Default)]
pub(crate) struct WslBackoffTracker {
    entries: Mutex<HashMap<String, BackoffEntry>>,
}

impl WslBackoffTracker {
    fn normalize_key(distribution: &str) -> String {
        distribution.trim().to_ascii_lowercase()
    }

    fn delay_for_failures(failures: u32) -> Duration {
        let shift = failures.saturating_sub(1).min(4);
        let secs = WSL_BACKOFF_BASE.as_secs().saturating_mul(1u64 << shift);
        Duration::from_secs(secs).min(WSL_BACKOFF_MAX)
    }

    pub(crate) fn check(&self, distribution: &str) -> Option<(Duration, String)> {
        self.check_at(distribution, Instant::now())
    }

    fn check_at(&self, distribution: &str, now: Instant) -> Option<(Duration, String)> {
        let key = Self::normalize_key(distribution);
        if key.is_empty() {
            return None;
        }
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(&key)?;
        let remaining = entry.blocked_until.checked_duration_since(now)?;
        (!remaining.is_zero()).then(|| (remaining, entry.last_error.clone()))
    }

    pub(crate) fn record_failure(&self, distribution: &str, detail: impl Into<String>) -> Duration {
        self.record_failure_at(distribution, detail, Instant::now())
    }

    fn record_failure_at(
        &self,
        distribution: &str,
        detail: impl Into<String>,
        now: Instant,
    ) -> Duration {
        let key = Self::normalize_key(distribution);
        if key.is_empty() {
            return Duration::ZERO;
        }
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let next_failures = guard
            .get(&key)
            .map_or(1, |entry| entry.failures.saturating_add(1));
        let delay = Self::delay_for_failures(next_failures);
        guard.insert(
            key,
            BackoffEntry {
                failures: next_failures,
                blocked_until: now + delay,
                last_error: detail.into(),
            },
        );
        delay
    }

    pub(crate) fn record_success(&self, distribution: &str) {
        let key = Self::normalize_key(distribution);
        if key.is_empty() {
            return;
        }
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&key);
    }
}

static WSL_SYSTEM_BACKOFF: OnceLock<WslBackoffTracker> = OnceLock::new();

pub(crate) fn global_wsl_backoff() -> &'static WslBackoffTracker {
    WSL_SYSTEM_BACKOFF.get_or_init(WslBackoffTracker::default)
}

pub(crate) fn check_wsl_backoff(distribution: &str) -> Option<(Duration, String)> {
    global_wsl_backoff().check(distribution)
}

pub(crate) fn record_wsl_system_failure(distribution: &str, detail: impl Into<String>) -> Duration {
    global_wsl_backoff().record_failure(distribution, detail)
}

pub(crate) fn record_wsl_success(distribution: &str) {
    global_wsl_backoff().record_success(distribution);
}

/// 统一格式化处于 WSL 系统异常退避期时的错误描述。
pub(crate) fn format_wsl_backoff_error(
    distribution: &str,
    remaining: Duration,
    last_error: &str,
) -> String {
    let secs = remaining.as_secs().max(1);
    let trimmed = last_error.trim();
    if trimmed.is_empty() {
        format!("WSL 发行版 {distribution} 处于系统异常退避期（剩余 {secs}s）")
    } else {
        format!("WSL 发行版 {distribution} 处于系统异常退避期（剩余 {secs}s）：{trimmed}")
    }
}

/// 若给定 `Child` 尚未自然退出，则区分 WSL / 本机执行清理并释放 `OptionalProcessJob`。
pub(crate) async fn finalize_child_and_job(
    config: &EnvConfig,
    token: Option<&str>,
    child: &mut Child,
    job: OptionalProcessJob,
    force_cleanup: bool,
) {
    let already_exited = !force_cleanup && matches!(child.try_wait(), Ok(Some(_)));
    if already_exited {
        drop(job);
        return;
    }
    if !config.is_local() {
        terminate_wsl_command_gracefully(
            &config.distribution,
            &config.user,
            token.unwrap_or(""),
            child,
            job,
        )
        .await;
    } else {
        job.terminate();
        let _ = child.start_kill();
        let _ = tokio::time::timeout(WSL_CHILD_KILL_WAIT, child.wait()).await;
        drop(job);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_utf16le(text: &str, with_bom: bool) -> Vec<u8> {
        let mut out = Vec::with_capacity(text.len() * 2 + 2);
        if with_bom {
            out.extend_from_slice(&[0xFF, 0xFE]);
        }
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    #[test]
    fn decode_wsl_output_handles_utf16le_with_and_without_bom_and_utf8() {
        let with_bom = encode_utf16le("Error code: Wsl/Service/WSAENOBUFS\r\n", true);
        assert_eq!(
            decode_wsl_output(&with_bom),
            "Error code: Wsl/Service/WSAENOBUFS"
        );

        let no_bom = encode_utf16le(
            "由于系统缓冲区空间不足或队列已满，不能执行套接字上的操作。\r\n错误代码: Wsl/Service/WSAENOBUFS\r\n",
            false,
        );
        assert_eq!(
            decode_wsl_output(&no_bom),
            "由于系统缓冲区空间不足或队列已满，不能执行套接字上的操作。\n错误代码: Wsl/Service/WSAENOBUFS"
        );

        let plain_ascii_utf16 = encode_utf16le("Wsl/Service/WSAENOBUFS", false);
        assert_eq!(
            decode_wsl_output(&plain_ascii_utf16),
            "Wsl/Service/WSAENOBUFS"
        );

        let utf8 = b"  {\"status\":\"SUCCESS\"}\r\n";
        assert_eq!(decode_wsl_output(utf8), "{\"status\":\"SUCCESS\"}");

        let invalid_utf8 = &[0xFF, 0x80, b'o', b'k'];
        let decoded = decode_wsl_output(invalid_utf8);
        assert!(decoded.ends_with("ok"));
    }

    #[test]
    fn extract_wsl_system_error_prefers_stdout_utf16le_and_ignores_normal_paths() {
        let stdout = encode_utf16le(
            "An operation on a socket could not be performed.\r\nError code: Wsl/Service/WSAENOBUFS\r\n",
            false,
        );
        let err = extract_wsl_system_error(&stdout, b"generic stderr")
            .expect("应从 UTF-16LE stdout 中提取 WSL 系统报错");
        assert!(err.contains("Wsl/Service/WSAENOBUFS"), "实际: {err}");

        let e_abort = encode_utf16le("Wsl/E_ABORT\r\n", true);
        let err_abort =
            extract_wsl_system_error(b"", &e_abort).expect("应支持从 stderr 提取 E_ABORT");
        assert_eq!(err_abort, "Wsl/E_ABORT");

        assert_eq!(
            extract_wsl_system_error(
                br#"{"cwd":"\\\\wsl.localhost\\wsl-cc-us\\home\\junes"}"#,
                b"path /wsl/tmp/file not found"
            ),
            None,
            "普通 UNC/Linux 路径不应误报为 WSL 系统错误"
        );
    }

    #[test]
    fn is_wsl_service_resource_error_classifies_exit_minus_one_and_resource_codes() {
        assert!(is_wsl_service_resource_error("", Some(-1)));
        assert!(is_wsl_service_resource_error(
            "Error code: Wsl/Service/WSAENOBUFS",
            Some(1)
        ));
        assert!(is_wsl_service_resource_error(
            "socket failed: WSAENOBUFS",
            None
        ));
        assert!(is_wsl_service_resource_error(
            "系统资源不足 (os error 1450)",
            Some(1)
        ));
        assert!(is_wsl_service_resource_error(
            "failed with E_ABORT",
            Some(1)
        ));
        assert!(!is_wsl_service_resource_error(
            "You are not logged into Antigravity.",
            Some(1)
        ));
        assert!(!is_wsl_service_resource_error(
            "{\"status\":\"SUCCESS\"}",
            Some(0)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn graceful_wrapper_and_cleanup_commands_are_short_single_line_and_preserve_login_env() {
        let config = EnvConfig {
            distribution: "wsl-cc-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        let token = "elves-agy-cmd-testtoken123";
        let cmd = build_wsl_graceful_command(&config, token, &["usage", "--json"]).unwrap();
        assert_eq!(cmd.as_std().get_program(), "wsl.exe");
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            &args[..9],
            [
                "--distribution",
                "wsl-cc-us",
                "--user",
                "junes",
                "--cd",
                "~",
                "--exec",
                "/bin/bash",
                "-lc",
            ]
        );
        let wrapper = &args[9];
        assert!(
            wrapper.len() < 1500 && !wrapper.contains('\n'),
            "包装脚本须为极短单行参数，实际长度: {}",
            wrapper.len()
        );
        assert!(wrapper.contains("AGY_CLI_DISABLE_AUTO_UPDATE=true"));
        assert!(wrapper.contains(WSL_CMD_TOKEN_ENV));
        let setsid_pos = wrapper.find("setsid").expect("应包含 setsid");
        let term_pos = wrapper.find("SIGTERM").expect("应包含 SIGTERM");
        let kill_pos = wrapper.find("SIGKILL").expect("应包含 SIGKILL");
        assert!(
            setsid_pos < term_pos && term_pos < kill_pos,
            "包装脚本应按 setsid -> SIGTERM -> SIGKILL 顺序执行"
        );
        assert_eq!(
            &args[10..],
            ["--", token, "/home/junes/.local/bin/agy", "usage", "--json"]
        );

        let cleanup = build_wsl_token_cleanup_command("wsl-cc-us", "junes", token).unwrap();
        assert_eq!(cleanup.as_std().get_program(), "wsl.exe");
        let cleanup_args: Vec<String> = cleanup
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let cleanup_script = &cleanup_args[9];
        assert!(cleanup_script.len() < 1024 && !cleanup_script.contains('\n'));
        let c_term = cleanup_script
            .find("SIGTERM")
            .expect("清理脚本应含 SIGTERM");
        let c_kill = cleanup_script
            .find("SIGKILL")
            .expect("清理脚本应含 SIGKILL");
        assert!(c_term < c_kill, "清理脚本须先 SIGTERM 后 SIGKILL");
        assert_eq!(&cleanup_args[10..], ["--", WSL_CMD_TOKEN_ENV, token]);
    }

    #[test]
    fn backoff_tracker_escalates_per_distribution_and_resets_on_success() {
        let tracker = WslBackoffTracker::default();
        let t0 = Instant::now();

        assert!(tracker.check_at("wsl-cc-us", t0).is_none());

        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "Wsl/Service/WSAENOBUFS", t0),
            Duration::from_secs(30)
        );
        // 发行版维度互相独立，且同发行版大小写不敏感。
        assert!(tracker.check_at("wsl-elves-us", t0).is_none());
        let (rem, msg) = tracker
            .check_at("WSL-CC-US", t0 + Duration::from_secs(10))
            .expect("10s 时应仍在 30s 退避窗口内");
        assert_eq!(rem, Duration::from_secs(20));
        assert_eq!(msg, "Wsl/Service/WSAENOBUFS");
        assert!(
            tracker
                .check_at("wsl-cc-us", t0 + Duration::from_secs(31))
                .is_none(),
            "超过退避窗口后应允许重试"
        );

        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err2", t0 + Duration::from_secs(31)),
            Duration::from_secs(60)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err3", t0 + Duration::from_secs(100)),
            Duration::from_secs(120)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err4", t0 + Duration::from_secs(230)),
            Duration::from_secs(240)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err5", t0 + Duration::from_secs(500)),
            Duration::from_secs(300)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err6", t0 + Duration::from_secs(900)),
            Duration::from_secs(300),
            "连续失败退避上限应封顶在 300s"
        );

        // 任一次成功后立即归零重置，再次失败重新从 30s 开始。
        tracker.record_success("WSL-CC-US");
        assert!(
            tracker
                .check_at("wsl-cc-us", t0 + Duration::from_secs(901))
                .is_none()
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "fresh", t0 + Duration::from_secs(905)),
            Duration::from_secs(30)
        );
    }

    #[test]
    fn split_utf16le_lines_reassembled_preserve_alignment_for_acp_stdout() {
        // 模拟 acp.rs 通过 read_until(b'\n') 逐块读取 wsl.exe 的 UTF-16LE stdout，
        // 第一块会在 0x0A 处截断，紧跟的 0x00 落到下一块开头；原样拼接后应完整还原报错。
        let raw = encode_utf16le(
            "An operation on a socket could not be performed.\r\nError code: Wsl/Service/WSAENOBUFS\r\n",
            false,
        );
        let mut reassembled = Vec::new();
        let mut start = 0;
        for (idx, &b) in raw.iter().enumerate() {
            if b == b'\n' {
                reassembled.extend_from_slice(&raw[start..=idx]);
                start = idx + 1;
            }
        }
        if start < raw.len() {
            reassembled.extend_from_slice(&raw[start..]);
        }
        let err = extract_wsl_system_error(&reassembled, b"")
            .expect("拼接后的 UTF-16LE 分片应准确还原 Wsl/Service/WSAENOBUFS");
        assert!(err.contains("Wsl/Service/WSAENOBUFS"), "实际: {err}");
    }
}
