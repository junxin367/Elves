//! Elves 客户端按需 WebView2 AI 远程调试（仅本次运行生效、仅监听回环端口）。
//!
//! 设计约束（见 docs/product-standards/core/product-behavior.md#elves-原生文件与帮助菜单）：
//! - 仅面向 Elves 自身 WebView2 窗口，绝不连接、启动或注入 Codex App；
//! - 默认关闭，不写入持久化设置；仅通过“帮助 → 开启 AI 远程调试（仅本次）”或显式启动参数
//!   `--remote-debugging-port=<port|auto>` 在本次会话开启，下次常规启动自动关闭；
//! - 仅回环监听 `127.0.0.1`，不传 `--remote-allow-origins=*`（保留 Chromium 原生跨站 Origin 拦截，
//!   允许本机 `chrome-devtools` MCP / Playwright / CLI 脚本直连，同时阻断浏览器恶意网页跨站连入）；
//! - 开启后将当前实际端口与 WebSocket 调试地址写入 `~/.elves/devtools-endpoint.json`，退出或关闭调试时自动清理。

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_PORT: u16 = 45229;
const AUTO_PORT_END: u16 = 45239;
pub const ENDPOINT_FILE: &str = "devtools-endpoint.json";
pub const ARG_REMOTE_DEBUGGING_PORT: &str = "--remote-debugging-port";
pub const ARG_WAIT_FOR_PID: &str = "--wait-for-pid";
/// Wry 在 Windows 下对 WebView2 的默认参数；使用 `additional_browser_args` 会覆盖该默认值，
/// 必须显式补回禁用项及 `--autoplay-policy=no-user-gesture-required` 保持媒体行为一致。
const WRY_DEFAULT_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteDebuggingPortArg {
    Auto,
    Fixed(u16),
}

impl RemoteDebuggingPortArg {
    pub fn resolve(self) -> anyhow::Result<u16> {
        match self {
            Self::Auto => pick_available_loopback_port(),
            Self::Fixed(port) => Ok(port),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DevtoolsEndpoint {
    pub protocol_version: u32,
    pub mode: String,
    pub pid: u32,
    pub port: u16,
    pub browser_url: String,
    pub web_socket_debugger_url: Option<String>,
    pub browser: Option<String>,
    pub cdp_protocol_version: Option<String>,
    pub started_at_ms: u64,
    pub data_dir: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

pub fn endpoint_path() -> PathBuf {
    elves_core::paths::default_app_state_dir().join(ENDPOINT_FILE)
}

/// 解析桌面客户端数据目录（与 `desktop.rs` 共用，供重启等待 WebView2 目录锁释放时核对同一目录）。
pub fn resolve_desktop_data_dir() -> anyhow::Result<PathBuf> {
    match std::env::var_os("ELVES_DATA_DIR") {
        Some(path) => {
            let path = PathBuf::from(path);
            anyhow::ensure!(path.is_absolute(), "客户端数据目录必须为绝对路径。");
            Ok(path)
        }
        None => Ok(elves_core::paths::default_desktop_data_dir()),
    }
}

/// 挑选一个当前空闲的本机回环调试端口：优先尝试 `45229..=45239`，全被占用时回退系统分配随机端口。
pub fn pick_available_loopback_port() -> anyhow::Result<u16> {
    for port in DEFAULT_PORT..=AUTO_PORT_END {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            let chosen = listener.local_addr()?.port();
            drop(listener);
            return Ok(chosen);
        }
    }
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).context("无法分配本机回环 AI 远程调试端口")?;
    let chosen = listener.local_addr()?.port();
    drop(listener);
    Ok(chosen)
}

fn parse_port_spec_value(raw: &str) -> anyhow::Result<RemoteDebuggingPortArg> {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("auto") {
        return Ok(RemoteDebuggingPortArg::Auto);
    }
    let port: u16 = trimmed
        .parse()
        .with_context(|| format!("AI 远程调试端口无效：{trimmed}"))?;
    anyhow::ensure!(
        port >= 1024,
        "AI 远程调试端口必须在 1024～65535 之间（当前：{port}）"
    );
    Ok(RemoteDebuggingPortArg::Fixed(port))
}

/// 仅校验并解析命令行 `--remote-debugging-port=<port|auto>`，不提前探测或绑定端口（缩短重启 TOCTOU 窗口）。
pub fn parse_remote_debugging_port_spec<I, S>(
    args: I,
) -> anyhow::Result<Option<RemoteDebuggingPortArg>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    let mut parsed = None;
    while let Some(arg) = iter.next() {
        let text = arg.as_ref();
        if let Some(value) = text.strip_prefix("--remote-debugging-port=") {
            parsed = Some(parse_port_spec_value(value)?);
        } else if text == ARG_REMOTE_DEBUGGING_PORT {
            let value = iter
                .next()
                .ok_or_else(|| anyhow::anyhow!("--remote-debugging-port 缺少端口号或 auto"))?;
            parsed = Some(parse_port_spec_value(value.as_ref())?);
        }
    }
    Ok(parsed)
}

/// 从命令行参数中提取原始 `--remote-debugging-port` 值（供单实例二次启动拦截时提示用户参数未生效）。
pub fn extract_raw_remote_debugging_port_arg<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    let mut raw = None;
    while let Some(arg) = iter.next() {
        let text = arg.as_ref();
        if let Some(value) = text.strip_prefix("--remote-debugging-port=") {
            raw = Some(value.trim().to_owned());
        } else if text == ARG_REMOTE_DEBUGGING_PORT {
            raw = Some(
                iter.next()
                    .map(|value| value.as_ref().trim().to_owned())
                    .unwrap_or_default(),
            );
        }
    }
    raw
}

/// 解析重开客户端交接时使用的 `--wait-for-pid=<pid>` 或 `--wait-for-pid <pid>` 参数。
pub fn parse_wait_for_pid_arg<I, S>(args: I) -> Option<u32>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    let current = std::process::id();
    while let Some(arg) = iter.next() {
        let text = arg.as_ref();
        let raw = if let Some(value) = text.strip_prefix("--wait-for-pid=") {
            Some(value.to_owned())
        } else if text == ARG_WAIT_FOR_PID {
            iter.next().map(|v| v.as_ref().to_owned())
        } else {
            None
        };
        if let Some(value) = raw
            && let Ok(pid) = value.trim().parse::<u32>()
            && pid != 0
            && pid != current
        {
            return Some(pid);
        }
    }
    None
}

/// 构造 WebView2 附加启动参数：开启回环 CDP 端口并保留 Wry 默认禁用项与媒体策略；不放开任意跨站 Origin。
pub fn webview_additional_browser_args(port: u16) -> String {
    format!("--remote-debugging-port={port} {WRY_DEFAULT_BROWSER_ARGS}")
}

/// 等待旧 `elves.exe` 前端进程真正退出；仅当目标 PID 确为 `elves.exe` 时才等待，避免 PID 复用误等无关进程。
/// 返回 `true` 表示旧进程已确认退出（或已不存在/已被其他程序复用），`false` 表示超时仍在运行。
#[cfg(windows)]
pub fn wait_for_parent_elves_exit(pid: u32, timeout: Duration) -> bool {
    let still_elves = elves_core::windows_integration::enumerate_processes()
        .into_iter()
        .any(|process| {
            process.process_id == pid && process.exe_file.eq_ignore_ascii_case("elves.exe")
        });
    if !still_elves {
        return true;
    }
    elves_core::windows_integration::wait_for_process_exit(pid, timeout)
}

/// 等待旧 WebView2 进程释放共享 `UserDataFolder` 的目录锁（`EBWebView/lockfile` 等），
/// 避免切换 `additional_browser_args` 时因 `msedgewebview2.exe` 延迟退出触发 `ERROR_INVALID_STATE (0x8007139F)`。
/// 仅对已存在锁文件尝试无修改排他打开并立即关闭，绝不新建或截断文件。
#[cfg(windows)]
pub fn wait_for_webview_dir_release(webview_dir: &Path, timeout: Duration) -> bool {
    use std::os::windows::fs::OpenOptionsExt;

    let candidates = [
        webview_dir.join("EBWebView").join("lockfile"),
        webview_dir.join("lockfile"),
    ];
    let deadline = Instant::now() + timeout;
    loop {
        let mut locked = false;
        for lock_path in &candidates {
            let Ok(meta) = std::fs::symlink_metadata(lock_path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            match std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(lock_path)
            {
                Ok(file) => drop(file),
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        || matches!(error.raw_os_error(), Some(32 | 33)) =>
                {
                    locked = true;
                    break;
                }
                Err(_) => {}
            }
        }
        if !locked {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn write_endpoint_to(path: &Path, endpoint: &DevtoolsEndpoint) -> anyhow::Result<()> {
    let bytes = serde_json::to_vec_pretty(endpoint)?;
    elves_core::settings::atomic_write(path, &bytes)
}

fn valid_loopback_ws_url(port: u16, url: &str) -> bool {
    url.starts_with(&format!("ws://127.0.0.1:{port}/"))
}

fn target_belongs_to_elves(target: &Value) -> bool {
    let url = target["url"].as_str().unwrap_or("");
    let title = target["title"].as_str().unwrap_or("");
    url.starts_with("http://tauri.localhost/")
        || url.starts_with("http://127.0.0.1:")
        || url == "about:blank"
        || title.contains("Elves")
}

/// 探活 WebView2 回环 CDP `/json/version` 与 `/json/list`（核对端口归属与 Elves 页面目标），
/// 并在进程未进入退出流程时原子写入 `~/.elves/devtools-endpoint.json`。
pub async fn probe_and_write_endpoint<F>(
    port: u16,
    data_dir: PathBuf,
    is_exiting: F,
) -> anyhow::Result<DevtoolsEndpoint>
where
    F: Fn() -> bool,
{
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()?;
    let version_url = format!("http://127.0.0.1:{port}/json/version");
    let list_url = format!("http://127.0.0.1:{port}/json/list");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let version_payload: Value = loop {
        if is_exiting() {
            bail!("客户端正在退出，已取消 AI 远程调试端口探活");
        }
        let last_error = match client.get(&version_url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                Ok(version) => {
                    let ws_ok = version["webSocketDebuggerUrl"]
                        .as_str()
                        .is_some_and(|url| valid_loopback_ws_url(port, url));
                    if !ws_ok {
                        format!(
                            "127.0.0.1:{port} 返回的 webSocketDebuggerUrl 与预期回环端口不匹配"
                        )
                    } else {
                        match client.get(&list_url).send().await {
                            Ok(list_resp) if list_resp.status().is_success() => {
                                match list_resp.json::<Value>().await {
                                    Ok(list)
                                        if list
                                            .as_array()
                                            .is_some_and(|items| items.iter().any(target_belongs_to_elves)) =>
                                    {
                                        break version;
                                    }
                                    Ok(_) => {
                                        "CDP 目标列表尚未出现 Elves WebView2 页面".to_owned()
                                    }
                                    Err(err) => format!("解析 /json/list 失败：{err}"),
                                }
                            }
                            Ok(list_resp) => format!("/json/list HTTP {}", list_resp.status()),
                            Err(err) => format!("请求 /json/list 失败：{err}"),
                        }
                    }
                }
                Err(err) => err.to_string(),
            },
            Ok(resp) => format!("HTTP {}", resp.status()),
            Err(err) => err.to_string(),
        };
        if tokio::time::Instant::now() >= deadline {
            bail!("等待 WebView2 CDP 端口 127.0.0.1:{port} 就绪超时（{last_error}）");
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    if is_exiting() {
        bail!("客户端正在退出，已取消写入 AI 远程调试端点");
    }
    let endpoint = DevtoolsEndpoint {
        protocol_version: 1,
        mode: "session-only".into(),
        pid: std::process::id(),
        port,
        browser_url: format!("http://127.0.0.1:{port}"),
        web_socket_debugger_url: version_payload["webSocketDebuggerUrl"]
            .as_str()
            .map(str::to_owned),
        browser: version_payload["Browser"].as_str().map(str::to_owned),
        cdp_protocol_version: version_payload["Protocol-Version"]
            .as_str()
            .map(str::to_owned),
        started_at_ms: now_ms(),
        data_dir: data_dir.display().to_string(),
    };
    write_endpoint_to(&endpoint_path(), &endpoint)?;
    // 写盘后再次复核退出状态：若探活写入期间刚好开始退出/重启，立即清理归属本进程的端点文件。
    if is_exiting() {
        cleanup_endpoint_for_pid(std::process::id());
        bail!("客户端在写入 AI 远程调试端点期间已开始退出");
    }
    Ok(endpoint)
}

/// 仅当端点文件成功解析且归属当前 `pid` 时删除，避免交接重启或并发写盘时误删新客户端端点文件。
pub fn cleanup_endpoint_for_pid(pid: u32) {
    cleanup_endpoint_for_pid_at(&endpoint_path(), pid);
}

fn cleanup_endpoint_for_pid_at(path: &Path, pid: u32) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(endpoint) = serde_json::from_str::<DevtoolsEndpoint>(&raw) else {
        return;
    };
    if endpoint.pid != pid {
        return;
    }
    let _ = std::fs::remove_file(path);
}

/// 常规无调试模式启动时移除上次异常退出可能残留的端点文件。
pub fn cleanup_stale_endpoint() {
    let path = endpoint_path();
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
}

/// 将指定文本复制到 Windows 剪贴板（UTF-16 `CF_UNICODETEXT`），传入主窗口 `HWND` 归属并防范失败内存泄漏。
#[cfg(windows)]
pub fn copy_text_to_clipboard(owner_hwnd: isize, text: &str) -> anyhow::Result<()> {
    use windows_sys::Win32::Foundation::{GlobalFree, HWND};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock,
    };

    const CF_UNICODETEXT: u32 = 13;
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let byte_len = wide.len() * std::mem::size_of::<u16>();
    unsafe {
        let hwnd = owner_hwnd as HWND;
        if OpenClipboard(hwnd) == 0 {
            bail!("剪贴板正被其他程序占用，请稍后重试");
        }
        struct Guard;
        impl Drop for Guard {
            fn drop(&mut self) {
                unsafe {
                    CloseClipboard();
                }
            }
        }
        let _guard = Guard;
        if EmptyClipboard() == 0 {
            bail!("无法清空剪贴板");
        }
        let handle = GlobalAlloc(GMEM_MOVEABLE, byte_len);
        if handle.is_null() {
            bail!("无法分配剪贴板内存");
        }
        let dst = GlobalLock(handle) as *mut u16;
        if dst.is_null() {
            let _ = GlobalFree(handle);
            bail!("无法锁定剪贴板内存");
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        GlobalUnlock(handle);
        if SetClipboardData(CF_UNICODETEXT, handle).is_null() {
            // SetClipboardData 失败时所有权未移交系统，必须释放 HGLOBAL 避免内存泄漏。
            let _ = GlobalFree(handle);
            bail!("写入剪贴板失败");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_remote_debugging_port_and_wait_pid_args() {
        assert_eq!(parse_remote_debugging_port_spec(["elves.exe"]).unwrap(), None);
        assert_eq!(
            parse_remote_debugging_port_spec(["elves.exe", "--remote-debugging-port=45229"])
                .unwrap(),
            Some(RemoteDebuggingPortArg::Fixed(45229))
        );
        assert_eq!(
            parse_remote_debugging_port_spec(["elves.exe", "--remote-debugging-port", "45231"])
                .unwrap(),
            Some(RemoteDebuggingPortArg::Fixed(45231))
        );
        let auto =
            parse_remote_debugging_port_spec(["elves.exe", "--remote-debugging-port=auto"])
                .unwrap();
        assert_eq!(auto, Some(RemoteDebuggingPortArg::Auto));
        assert!(auto.unwrap().resolve().unwrap() >= 1024);
        assert!(parse_remote_debugging_port_spec(["--remote-debugging-port=80"]).is_err());
        assert!(parse_remote_debugging_port_spec(["--remote-debugging-port=0"]).is_err());
        assert!(parse_remote_debugging_port_spec(["--remote-debugging-port"]).is_err());

        assert_eq!(
            extract_raw_remote_debugging_port_arg(["elves.exe"]),
            None
        );
        assert_eq!(
            extract_raw_remote_debugging_port_arg(["elves.exe", "--remote-debugging-port=45229"])
                .as_deref(),
            Some("45229")
        );
        assert_eq!(
            extract_raw_remote_debugging_port_arg(["elves.exe", "--remote-debugging-port", "auto"])
                .as_deref(),
            Some("auto")
        );

        assert_eq!(
            parse_wait_for_pid_arg(["elves.exe", "--wait-for-pid=999999"]),
            Some(999999)
        );
        assert_eq!(
            parse_wait_for_pid_arg(["elves.exe", "--wait-for-pid", "888888"]),
            Some(888888)
        );
        assert_eq!(
            parse_wait_for_pid_arg([
                "elves.exe",
                &format!("--wait-for-pid={}", std::process::id())
            ]),
            None
        );
    }

    #[test]
    fn browser_args_keep_wry_defaults_and_restrict_origins() {
        let args = webview_additional_browser_args(45229);
        assert!(args.contains("--remote-debugging-port=45229"));
        assert!(args.contains("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"));
        assert!(args.contains("--autoplay-policy=no-user-gesture-required"));
        assert!(!args.contains("--remote-allow-origins"));
        assert!(!args.contains("0.0.0.0"));
    }

    #[test]
    fn validates_loopback_ws_url_and_elves_targets() {
        assert!(valid_loopback_ws_url(
            45229,
            "ws://127.0.0.1:45229/devtools/browser/abc"
        ));
        assert!(!valid_loopback_ws_url(
            45229,
            "ws://127.0.0.1:9222/devtools/browser/abc"
        ));
        assert!(!valid_loopback_ws_url(
            45229,
            "ws://evil.example:45229/devtools/browser/abc"
        ));
        assert!(target_belongs_to_elves(&serde_json::json!({
            "url": "http://tauri.localhost/index.html",
            "title": "Elves"
        })));
        assert!(target_belongs_to_elves(&serde_json::json!({
            "url": "http://127.0.0.1:45223/",
            "title": "会话"
        })));
        assert!(!target_belongs_to_elves(&serde_json::json!({
            "url": "https://example.com/",
            "title": "Other Browser"
        })));
    }

    #[test]
    fn cleanup_endpoint_respects_owning_pid_and_ignores_corrupt_json() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(ENDPOINT_FILE);
        let endpoint = DevtoolsEndpoint {
            protocol_version: 1,
            mode: "session-only".into(),
            pid: 4242,
            port: 45229,
            browser_url: "http://127.0.0.1:45229".into(),
            web_socket_debugger_url: Some("ws://127.0.0.1:45229/devtools/browser/test".into()),
            browser: Some("Edg/Test".into()),
            cdp_protocol_version: Some("1.3".into()),
            started_at_ms: 1,
            data_dir: "C:\\test".into(),
        };
        write_endpoint_to(&path, &endpoint).unwrap();
        assert!(path.exists());
        cleanup_endpoint_for_pid_at(&path, 9999);
        assert!(path.exists(), "其他 PID 不得误删当前活跃客户端的调试端点文件");
        cleanup_endpoint_for_pid_at(&path, 4242);
        assert!(!path.exists(), "归属 PID 退出时必须清理调试端点文件");

        // 损坏或正在写入中的不完整 JSON 不应被旧进程盲目删除。
        std::fs::write(&path, b"{not-complete-json").unwrap();
        cleanup_endpoint_for_pid_at(&path, 4242);
        assert!(path.exists(), "无法解析归属 PID 的文件不得被误删");
    }
}
