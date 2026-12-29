//! Elves 客户端按需 WebView2 AI 远程调试（零重启热启停、开关仅本次生效、优先复用上次回环端口）。
//!
//! 设计约束（见 docs/product-standards/clients/windows-workspace.md#elves-原生文件与帮助菜单）：
//! - 仅面向 Elves 自身 WebView2 窗口，绝不连接、启动或注入 Codex App；
//! - 开启与关闭 AI 远程调试不得重启 Elves 客户端；用户要求（2026-12-04）默认优先复用上次成功使用的对外端口，
//!   仅在该端口已被占用时更换端口，内部 WebView2 端口仍由系统动态分配；
//! - 主窗口 WebView2 启动时始终使用操作系统分配的内部随机回环端口（`127.0.0.1`，保留 Wry 默认参数，
//!   不传 `--remote-allow-origins=*`）；默认不启动对外反向代理、不写入 `devtools-endpoint.json`；
//! - 仅在用户点击「帮助 → 开启 AI 远程调试」或显式传入 `--remote-debugging-port=<port|auto>` 时，
//!   在进程内按需启动回环 HTTP/1.1 + WebSocket 反向代理（首次或上次端口被占用时绑定 `127.0.0.1:0`），
//!   校对 `Host` 与拒收跨站 `Origin` 头，重写 `/json*` 返回中的内部端口为对外代理端口，
//!   探活核对归属 Elves 后原子写入 `~/.elves/devtools-endpoint.json`，并单独保存上次端口；
//! - 点击关闭或退出客户端时立即停听对外代理、主动断开所有活跃 HTTP/WS 调试连接并清理端点文件。

use std::future::Future;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener as TokioTcpListener, TcpStream as TokioTcpStream};
use tokio::sync::{Semaphore, watch};

pub const ENDPOINT_FILE: &str = "devtools-endpoint.json";
const LAST_PORT_FILE: &str = "devtools-port.json";
pub const ARG_REMOTE_DEBUGGING_PORT: &str = "--remote-debugging-port";
#[cfg(feature = "debug-edition")]
pub const ARG_REPLAY_URL: &str = "--replay-url";
/// Wry 在 Windows 下对 WebView2 的默认参数；使用 `additional_browser_args` 会覆盖该默认值，
/// 必须显式补回禁用项及 `--autoplay-policy=no-user-gesture-required` 保持媒体行为一致。
const WRY_DEFAULT_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_HTTP_REQUEST_BODY_BYTES: usize = 1024 * 1024;
const MAX_HTTP_RESPONSE_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_CONCURRENT_PROXY_CONNECTIONS: usize = 64;
const PROXY_HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const PROXY_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const PROXY_RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteDebuggingPortArg {
    Auto,
    Fixed(u16),
}

impl RemoteDebuggingPortArg {
    /// 返回显式指定的端口；`Auto` 由绑定逻辑优先复用上次成功端口，`Fixed(p)` 必须绑定指定端口。
    pub fn bind_port(self) -> Option<u16> {
        match self {
            Self::Auto => None,
            Self::Fixed(port) => Some(port),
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

/// 进程内按需启停的本机回环 CDP 反向代理句柄。
/// 关闭或释放时通过 `watch` 通道立即通知监听任务停听并切断所有活跃 HTTP/WebSocket 连接。
pub struct DevtoolsProxyHandle {
    port: u16,
    shutdown_tx: watch::Sender<bool>,
    stopped: Arc<(Mutex<bool>, Condvar)>,
}

impl DevtoolsProxyHandle {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    /// 发出关闭信号并短暂等待监听套接字实际释放，供自动复用或显式固定端口紧接着重绑。
    pub fn shutdown_and_wait(&self, timeout: Duration) {
        self.shutdown();
        let (lock, cvar) = &*self.stopped;
        let Ok(mut done) = lock.lock() else {
            return;
        };
        let deadline = Instant::now() + timeout;
        while !*done {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let Ok((next, wait_res)) = cvar.wait_timeout(done, deadline - now) else {
                break;
            };
            done = next;
            if wait_res.timed_out() {
                break;
            }
        }
    }
}

impl Drop for DevtoolsProxyHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct StoppedGuard(Arc<(Mutex<bool>, Condvar)>);

impl Drop for StoppedGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.0;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
    }
}

pub fn endpoint_path() -> PathBuf {
    elves_core::paths::default_app_state_dir().join(ENDPOINT_FILE)
}

#[derive(Serialize, Deserialize)]
struct LastDevtoolsPort {
    port: u16,
}

fn load_last_port_from(path: &Path) -> anyhow::Result<Option<u16>> {
    let raw = match std::fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("无法读取上次 AI 远程调试端口"),
    };
    let saved: LastDevtoolsPort =
        serde_json::from_slice(&raw).context("上次 AI 远程调试端口记录损坏")?;
    anyhow::ensure!(
        saved.port >= 1024,
        "上次 AI 远程调试端口必须在 1024～65535 之间"
    );
    Ok(Some(saved.port))
}

pub fn load_last_port() -> anyhow::Result<Option<u16>> {
    load_last_port_from(&elves_core::paths::default_app_state_dir().join(LAST_PORT_FILE))
}

fn save_last_port_to(path: &Path, port: u16) -> anyhow::Result<()> {
    anyhow::ensure!(port >= 1024, "AI 远程调试端口必须在 1024～65535 之间");
    let raw = serde_json::to_vec(&LastDevtoolsPort { port })?;
    elves_core::settings::atomic_write(path, &raw)
}

/// 用户要求（2026-12-04）：只记住成功就绪的对外端口，关闭或退出后保留，供下次开启复用。
/// 端口记录与会被清理的运行态端点文件分开；不保存调试开关，也不据此自动开启监听。
pub fn save_last_port(port: u16) -> anyhow::Result<()> {
    save_last_port_to(
        &elves_core::paths::default_app_state_dir().join(LAST_PORT_FILE),
        port,
    )
}

/// 解析桌面客户端数据目录（与 `desktop.rs` 共用）。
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

/// 向操作系统申请一个当前空闲的本机回环随机端口（`127.0.0.1:0`），供 WebView2 内部 CDP 使用；
/// 排除 CLI 显式指定的对外端口，未指定时排除上次成功端口，避免内部端口占用待复用的对外端口。
pub fn pick_ephemeral_loopback_port_excluding(exclude: Option<u16>) -> anyhow::Result<u16> {
    let mut held = Vec::new();
    for _ in 0..8 {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .context("无法分配本机回环 WebView2 内部调试随机端口")?;
        let port = listener.local_addr()?.port();
        if exclude != Some(port) {
            drop(listener);
            drop(held);
            return Ok(port);
        }
        // 暂时持有冲突端口套接字，确保下一次系统分配不同端口。
        held.push(listener);
    }
    bail!("无法分配与指定端口不冲突的本机回环随机端口")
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

fn parse_cli_flag_arg<I, S, T, F>(
    args: I,
    flag: &str,
    missing_message: &str,
    parse_value: F,
) -> anyhow::Result<Option<T>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
    F: Fn(&str) -> anyhow::Result<T>,
{
    let prefix = format!("{flag}=");
    let mut iter = args.into_iter();
    let mut parsed = None;
    while let Some(arg) = iter.next() {
        let text = arg.as_ref();
        if let Some(value) = text.strip_prefix(&prefix) {
            parsed = Some(parse_value(value)?);
        } else if text == flag {
            let value = iter
                .next()
                .ok_or_else(|| anyhow::anyhow!("{missing_message}"))?;
            parsed = Some(parse_value(value.as_ref())?);
        }
    }
    Ok(parsed)
}

/// 校验并解析命令行 `--remote-debugging-port=<port|auto>`。
pub fn parse_remote_debugging_port_spec<I, S>(
    args: I,
) -> anyhow::Result<Option<RemoteDebuggingPortArg>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    parse_cli_flag_arg(
        args,
        ARG_REMOTE_DEBUGGING_PORT,
        "--remote-debugging-port 缺少端口号或 auto",
        parse_port_spec_value,
    )
}

#[cfg(feature = "debug-edition")]
fn parse_replay_url_value(raw: &str) -> anyhow::Result<url::Url> {
    let trimmed = raw.trim();
    anyhow::ensure!(!trimmed.is_empty(), "--replay-url 缺少回放地址");
    let url =
        url::Url::parse(trimmed).with_context(|| format!("--replay-url 地址无效：{trimmed}"))?;
    anyhow::ensure!(
        url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port().is_some(),
        "--replay-url 仅接受 http://127.0.0.1:<端口>/ 回环地址：{trimmed}"
    );
    Ok(url)
}

/// 仅 Debug 版（OPT-043）：校验并解析命令行 `--replay-url=http://127.0.0.1:<端口>/`。
/// 只接受本机 IPv4 回环地址，跳过本机 Harness 授权、后台守护与内置网页包缓存，直接加载回放页面。
#[cfg(feature = "debug-edition")]
pub fn parse_replay_url_spec<I, S>(args: I) -> anyhow::Result<Option<url::Url>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    parse_cli_flag_arg(
        args,
        ARG_REPLAY_URL,
        "--replay-url 缺少回放地址",
        parse_replay_url_value,
    )
}

/// 从命令行参数中提取原始 `--remote-debugging-port` 值（供单实例二次启动检测使用）。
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

/// 构造 WebView2 附加启动参数：开启内部回环 CDP 端口并保留 Wry 默认禁用项与媒体策略；不放开任意跨站 Origin。
pub fn webview_additional_browser_args(port: u16) -> String {
    format!("--remote-debugging-port={port} {WRY_DEFAULT_BROWSER_ARGS}")
}

/// 等待旧 WebView2 进程释放共享 `UserDataFolder` 的目录锁（`EBWebView/lockfile` 等），
/// 避免快速重开客户端时因 `msedgewebview2.exe` 延迟退出触发 `ERROR_INVALID_STATE (0x8007139F)`。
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

/// Windows 下 Hyper-V / WSL2 / WinNAT 动态排除端口段（`netsh interface ipv4 show excludedportrange`）
/// 或其他进程以 `SO_EXCLUSIVEADDRUSE` 独占端口时，`bind` 返回 `WSAEACCES`（os error 10013 / `PermissionDenied`），
/// 而非 `WSAEADDRINUSE`（`AddrInUse`）；`last_port` 已校验 `>= 1024`，自动复用时应视为端口不可用并回退 `127.0.0.1:0`。
/// 若进程全局被禁止绑定回环端口，回退绑定 `127.0.0.1:0` 仍会报出底层权限错误，不会吞错。
fn is_reusable_port_unavailable(error: &std::io::Error, is_windows: bool) -> bool {
    error.kind() == std::io::ErrorKind::AddrInUse
        || (is_windows
            && (error.kind() == std::io::ErrorKind::PermissionDenied
                || error.raw_os_error() == Some(10013)))
}

fn bind_devtools_listener_with<F>(
    spec: RemoteDebuggingPortArg,
    last_port: Option<u16>,
    upstream_port: u16,
    is_windows: bool,
    mut bind: F,
) -> anyhow::Result<TcpListener>
where
    F: FnMut(u16) -> std::io::Result<TcpListener>,
{
    if spec.bind_port() == Some(upstream_port) {
        bail!(
            "请求的 AI 远程调试端口 127.0.0.1:{upstream_port} 与内部 WebView2 调试端口冲突，请改用其他端口或使用 auto"
        );
    }
    // 用户要求（2026-12-04）：上次端口空闲就原样复用，仅占用冲突（含 Windows 排除端口段/独占端口返回的 WSAEACCES 10013）
    // 才换端口；其他非占用错误及全局权限失败仍需明确报告。
    // 直接绑定并持有监听套接字，不先探测后重绑，避免检查与监听之间被其他进程抢占。
    let preferred_listener = match spec {
        RemoteDebuggingPortArg::Auto => match last_port.filter(|port| *port != upstream_port) {
            Some(port) => match bind(port) {
                Ok(listener) => Some(listener),
                Err(error) if is_reusable_port_unavailable(&error, is_windows) => None,
                Err(error) => {
                    return Err(error).with_context(|| {
                        format!("无法复用上次 AI 远程调试回环端口 127.0.0.1:{port}")
                    });
                }
            },
            None => None,
        },
        RemoteDebuggingPortArg::Fixed(port) => Some(bind(port).with_context(|| {
            format!(
                "无法监听 AI 远程调试回环端口 127.0.0.1:{port}（可能已被其他程序占用或落入系统保留端口段）"
            )
        })?),
    };
    match preferred_listener {
        Some(listener) => Ok(listener),
        None => bind(0).context("无法由操作系统分配空闲的本机回环 AI 远程调试端口"),
    }
}

/// 同步绑定本机回环对外代理套接字并返回控制句柄与异步服务 Future。
/// - `Auto` 优先绑定上次成功端口；首次、端口被占用或 Windows 落入系统保留端口段时绑定 `127.0.0.1:0`，由系统分配空闲端口；
/// - `Fixed(p)` 仍必须绑定显式指定的端口，已被占用或被系统保留时立即返回明确错误；
/// - 调用方可在任意线程同步拿回实际端口，再把 Future 交给 `tauri::async_runtime::spawn` 或 `tokio::spawn` 运行。
pub fn bind_devtools_proxy(
    spec: RemoteDebuggingPortArg,
    last_port: Option<u16>,
    upstream_port: u16,
) -> anyhow::Result<(
    DevtoolsProxyHandle,
    impl Future<Output = ()> + Send + 'static,
)> {
    let std_listener =
        bind_devtools_listener_with(spec, last_port, upstream_port, cfg!(windows), |port| {
            TcpListener::bind(("127.0.0.1", port))
        })?;
    std_listener
        .set_nonblocking(true)
        .context("无法将 AI 远程调试监听套接字设置为非阻塞模式")?;
    let external_port = std_listener.local_addr()?.port();
    anyhow::ensure!(
        external_port != upstream_port,
        "对外 AI 远程调试端口与内部 WebView2 调试端口冲突（{external_port}）"
    );
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let stopped = Arc::new((Mutex::new(false), Condvar::new()));
    let handle = DevtoolsProxyHandle {
        port: external_port,
        shutdown_tx,
        stopped: stopped.clone(),
    };
    let server = serve_devtools_proxy(
        std_listener,
        external_port,
        upstream_port,
        shutdown_rx,
        stopped,
    );
    Ok((handle, server))
}

async fn wait_for_shutdown(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow_and_update() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow_and_update() {
            return;
        }
    }
}

async fn serve_devtools_proxy(
    std_listener: TcpListener,
    external_port: u16,
    upstream_port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
    stopped: Arc<(Mutex<bool>, Condvar)>,
) {
    let _stopped_guard = StoppedGuard(stopped);
    if *shutdown_rx.borrow_and_update() {
        drop(std_listener);
        return;
    }
    let Ok(listener) = TokioTcpListener::from_std(std_listener) else {
        return;
    };
    let permits = Arc::new(Semaphore::new(MAX_CONCURRENT_PROXY_CONNECTIONS));
    loop {
        let accepted = tokio::select! {
            _ = wait_for_shutdown(&mut shutdown_rx) => break,
            result = listener.accept() => result,
        };
        match accepted {
            Ok((mut stream, _peer)) => {
                let _ = stream.set_nodelay(true);
                let Ok(permit) = permits.clone().try_acquire_owned() else {
                    tokio::spawn(async move {
                        let _ = write_simple_http_error(
                            &mut stream,
                            503,
                            "Service Unavailable",
                            "Too many concurrent CDP proxy connections",
                        )
                        .await;
                    });
                    continue;
                };
                let conn_shutdown = shutdown_rx.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    handle_proxy_connection(stream, external_port, upstream_port, conn_shutdown)
                        .await;
                });
            }
            Err(_) => {
                tokio::select! {
                    _ = wait_for_shutdown(&mut shutdown_rx) => break,
                    _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                }
            }
        }
    }
    drop(listener);
}

async fn handle_proxy_connection(
    mut client: TokioTcpStream,
    external_port: u16,
    upstream_port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let head = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => {
            let _ = client.shutdown().await;
            return;
        }
        result = read_http_head(&mut client, MAX_HTTP_HEADER_BYTES, PROXY_HEAD_TIMEOUT) => result,
    };
    let Ok((head_bytes, trailing)) = head else {
        let _ = client.shutdown().await;
        return;
    };
    let Some(req) = parse_http_request_head(&head_bytes) else {
        let _ = write_simple_http_error(&mut client, 400, "Bad Request", "Malformed HTTP request")
            .await;
        return;
    };

    // 防 DNS 重绑定：仅允许回环 Host（127.0.0.1 / localhost / [::1] 且端口匹配对外代理端口）。
    let host_header = find_header(&req.headers, "host");
    match host_header {
        Some(host) if is_allowed_loopback_host(host, external_port) => {}
        None if req.version.eq_ignore_ascii_case("HTTP/1.0") => {}
        None => {
            let _ = write_simple_http_error(&mut client, 400, "Bad Request", "Missing Host header")
                .await;
            return;
        }
        Some(_) => {
            let _ = write_simple_http_error(
                &mut client,
                403,
                "Forbidden",
                "Forbidden: non-loopback Host header",
            )
            .await;
            return;
        }
    }

    // 保留无 `--remote-allow-origins=*` 安全边界：拒收任意带 Origin 头（含空值）的跨站 HTTP/WS 请求，
    // 本机 chrome-devtools MCP / Playwright / Puppeteer / curl 均不附带 Origin 头，可正常直连。
    if has_origin_header(&req.headers) {
        let _ = write_simple_http_error(
            &mut client,
            403,
            "Forbidden",
            "Forbidden: cross-origin CDP requests are not allowed",
        )
        .await;
        return;
    }

    if is_websocket_upgrade(&req.headers) {
        proxy_websocket_connection(client, req, trailing, upstream_port, shutdown_rx).await;
    } else {
        proxy_http_request(
            client,
            req,
            trailing,
            external_port,
            upstream_port,
            shutdown_rx,
        )
        .await;
    }
}

async fn proxy_websocket_connection(
    mut client: TokioTcpStream,
    req: ParsedRequestHead,
    trailing: Vec<u8>,
    upstream_port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let connect = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => {
            let _ = client.shutdown().await;
            return;
        }
        result = tokio::time::timeout(
            PROXY_CONNECT_TIMEOUT,
            TokioTcpStream::connect(("127.0.0.1", upstream_port)),
        ) => result,
    };
    let Ok(Ok(mut upstream)) = connect else {
        let _ = write_simple_http_error(
            &mut client,
            502,
            "Bad Gateway",
            "Internal WebView2 CDP port is unavailable",
        )
        .await;
        return;
    };
    let _ = upstream.set_nodelay(true);

    let mut out = Vec::with_capacity(512 + trailing.len());
    out.extend_from_slice(format!("{} {} {}\r\n", req.method, req.target, req.version).as_bytes());
    out.extend_from_slice(format!("Host: 127.0.0.1:{upstream_port}\r\n").as_bytes());
    for (name, value) in &req.headers {
        if name.eq_ignore_ascii_case("host") {
            continue;
        }
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(value.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(&trailing);

    let write_res = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => {
            let _ = client.shutdown().await;
            let _ = upstream.shutdown().await;
            return;
        }
        result = upstream.write_all(&out) => result,
    };
    if write_res.is_err() || upstream.flush().await.is_err() {
        let _ = client.shutdown().await;
        let _ = upstream.shutdown().await;
        return;
    }

    // 透明双向转发 WebSocket 握手响应与后续全部 CDP 帧（含大体积截图、堆快照与压缩扩展），
    // 一旦用户关闭 AI 远程调试或退出客户端即刻中断隧道并断开两端套接字。
    tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => {}
        _ = tokio::io::copy_bidirectional(&mut client, &mut upstream) => {}
    }
    let _ = client.shutdown().await;
    let _ = upstream.shutdown().await;
}

async fn proxy_http_request(
    mut client: TokioTcpStream,
    req: ParsedRequestHead,
    trailing: Vec<u8>,
    external_port: u16,
    upstream_port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let req_body = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => {
            let _ = client.shutdown().await;
            return;
        }
        result = read_http_body(
            &mut client,
            &req.headers,
            trailing,
            false,
            MAX_HTTP_REQUEST_BODY_BYTES,
            PROXY_HEAD_TIMEOUT,
        ) => result,
    };
    let Ok(req_body) = req_body else {
        let _ = write_simple_http_error(
            &mut client,
            400,
            "Bad Request",
            "Invalid or oversized HTTP request body",
        )
        .await;
        return;
    };

    let connect = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => {
            let _ = client.shutdown().await;
            return;
        }
        result = tokio::time::timeout(
            PROXY_CONNECT_TIMEOUT,
            TokioTcpStream::connect(("127.0.0.1", upstream_port)),
        ) => result,
    };
    let Ok(Ok(mut upstream)) = connect else {
        let _ = write_simple_http_error(
            &mut client,
            502,
            "Bad Gateway",
            "Internal WebView2 CDP port is unavailable",
        )
        .await;
        return;
    };
    let _ = upstream.set_nodelay(true);

    let mut out = Vec::with_capacity(512 + req_body.len());
    out.extend_from_slice(format!("{} {} HTTP/1.1\r\n", req.method, req.target).as_bytes());
    out.extend_from_slice(format!("Host: 127.0.0.1:{upstream_port}\r\n").as_bytes());
    out.extend_from_slice(b"Connection: close\r\n");
    out.extend_from_slice(b"Accept-Encoding: identity\r\n");
    for (name, value) in &req.headers {
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("keep-alive")
            || name.eq_ignore_ascii_case("proxy-connection")
            || name.eq_ignore_ascii_case("accept-encoding")
            || name.eq_ignore_ascii_case("transfer-encoding")
            || name.eq_ignore_ascii_case("content-length")
        {
            continue;
        }
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(value.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    if !req_body.is_empty()
        || find_header(&req.headers, "content-length").is_some()
        || is_chunked_encoding(&req.headers)
    {
        out.extend_from_slice(format!("Content-Length: {}\r\n", req_body.len()).as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(&req_body);

    let upstream_resp = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => {
            let _ = client.shutdown().await;
            let _ = upstream.shutdown().await;
            return;
        }
        result = async {
            upstream.write_all(&out).await?;
            upstream.flush().await?;
            let (resp_head_bytes, resp_trailing) =
                read_http_head(&mut upstream, MAX_HTTP_HEADER_BYTES, PROXY_RESPONSE_TIMEOUT)
                    .await?;
            let resp_head = parse_http_response_head(&resp_head_bytes)
                .ok_or_else(|| anyhow::anyhow!("上游 WebView2 CDP 响应头格式无效"))?;
            let no_body = req.method.eq_ignore_ascii_case("HEAD")
                || (100..200).contains(&resp_head.status_code)
                || resp_head.status_code == 204
                || resp_head.status_code == 304;
            let resp_body = if no_body {
                Vec::new()
            } else {
                read_http_body(
                    &mut upstream,
                    &resp_head.headers,
                    resp_trailing,
                    true,
                    MAX_HTTP_RESPONSE_BODY_BYTES,
                    PROXY_RESPONSE_TIMEOUT,
                )
                .await?
            };
            Ok::<_, anyhow::Error>((resp_head, resp_body, no_body))
        } => result,
    };
    let _ = upstream.shutdown().await;

    let Ok((resp_head, mut resp_body, no_body)) = upstream_resp else {
        let _ = write_simple_http_error(
            &mut client,
            502,
            "Bad Gateway",
            "Failed to read response from internal WebView2 CDP port",
        )
        .await;
        return;
    };

    if !no_body
        && should_rewrite_body(&resp_head.headers)
        && let Ok(text) = std::str::from_utf8(&resp_body)
    {
        let rewritten = rewrite_cdp_endpoint_urls(text, upstream_port, external_port);
        if rewritten != text {
            resp_body = rewritten.into_bytes();
        }
    }

    let mut response_bytes = Vec::with_capacity(512 + resp_body.len());
    response_bytes.extend_from_slice(resp_head.status_line.as_bytes());
    response_bytes.extend_from_slice(b"\r\n");
    for (name, value) in &resp_head.headers {
        if name.eq_ignore_ascii_case("transfer-encoding")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("keep-alive")
            || (!no_body && name.eq_ignore_ascii_case("content-length"))
        {
            continue;
        }
        let rewritten_value = if name.eq_ignore_ascii_case("location") {
            rewrite_cdp_endpoint_urls(value, upstream_port, external_port)
        } else {
            value.clone()
        };
        response_bytes.extend_from_slice(name.as_bytes());
        response_bytes.extend_from_slice(b": ");
        response_bytes.extend_from_slice(rewritten_value.as_bytes());
        response_bytes.extend_from_slice(b"\r\n");
    }
    if !no_body {
        response_bytes
            .extend_from_slice(format!("Content-Length: {}\r\n", resp_body.len()).as_bytes());
    }
    response_bytes.extend_from_slice(b"Connection: close\r\n\r\n");
    if !no_body {
        response_bytes.extend_from_slice(&resp_body);
    }

    let _ = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown_rx) => Ok(()),
        result = async {
            client.write_all(&response_bytes).await?;
            client.flush().await
        } => result,
    };
    let _ = client.shutdown().await;
}

struct ParsedRequestHead {
    method: String,
    target: String,
    version: String,
    headers: Vec<(String, String)>,
}

struct ParsedResponseHead {
    status_line: String,
    status_code: u16,
    headers: Vec<(String, String)>,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

async fn read_http_head(
    stream: &mut TokioTcpStream,
    max_bytes: usize,
    timeout: Duration,
) -> anyhow::Result<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 2048];
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(end) = find_header_end(&buf) {
            let trailing = buf.split_off(end);
            return Ok((buf, trailing));
        }
        if buf.len() >= max_bytes {
            bail!("HTTP 头部超过长度上限");
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            bail!("读取 HTTP 头部超时");
        }
        let n = tokio::time::timeout(deadline - now, stream.read(&mut tmp))
            .await
            .context("读取 HTTP 头部超时")??;
        if n == 0 {
            bail!("读取 HTTP 头部前连接已关闭");
        }
        buf.extend_from_slice(&tmp[..n]);
    }
}

fn has_forbidden_header_chars(value: &str) -> bool {
    value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
}

fn parse_headers(lines: &[&str]) -> Option<Vec<(String, String)>> {
    let mut headers = Vec::with_capacity(lines.len());
    let mut seen_content_length: Option<String> = None;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = line.split_once(':')?;
        let name = name.trim();
        let value = value.trim();
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
            || has_forbidden_header_chars(value)
        {
            return None;
        }
        if name.eq_ignore_ascii_case("content-length") {
            if let Some(prev) = &seen_content_length
                && prev != value
            {
                return None;
            }
            seen_content_length = Some(value.to_owned());
        }
        headers.push((name.to_owned(), value.to_owned()));
    }
    Some(headers)
}

fn parse_http_request_head(bytes: &[u8]) -> Option<ParsedRequestHead> {
    let text = std::str::from_utf8(bytes).ok()?;
    let head = text.strip_suffix("\r\n\r\n").unwrap_or(text);
    let mut lines = head.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split(' ');
    let method = parts.next()?.trim();
    let target = parts.next()?.trim();
    let version = parts.next()?.trim();
    if parts.next().is_some()
        || method.is_empty()
        || target.is_empty()
        || has_forbidden_header_chars(target)
        || !version.starts_with("HTTP/1.")
        || !method.bytes().all(|b| b.is_ascii_alphabetic())
    {
        return None;
    }
    let header_lines: Vec<&str> = lines.collect();
    let headers = parse_headers(&header_lines)?;
    Some(ParsedRequestHead {
        method: method.to_owned(),
        target: target.to_owned(),
        version: version.to_owned(),
        headers,
    })
}

fn parse_http_response_head(bytes: &[u8]) -> Option<ParsedResponseHead> {
    let text = std::str::from_utf8(bytes).ok()?;
    let head = text.strip_suffix("\r\n\r\n").unwrap_or(text);
    let mut lines = head.split("\r\n");
    let status_line = lines.next()?;
    let mut parts = status_line.splitn(3, ' ');
    let version = parts.next()?;
    let code_str = parts.next()?;
    if !version.starts_with("HTTP/1.") {
        return None;
    }
    let status_code = code_str.parse::<u16>().ok()?;
    let header_lines: Vec<&str> = lines.collect();
    let headers = parse_headers(&header_lines)?;
    Some(ParsedResponseHead {
        status_line: status_line.to_owned(),
        status_code,
        headers,
    })
}

fn find_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn has_origin_header(headers: &[(String, String)]) -> bool {
    headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("origin"))
}

fn is_allowed_loopback_host(raw: &str, expected_port: u16) -> bool {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((addr, suffix)) = rest.split_once(']') else {
            return false;
        };
        if addr != "::1" {
            return false;
        }
        return suffix.is_empty()
            || suffix.strip_prefix(':').and_then(|p| p.parse::<u16>().ok()) == Some(expected_port);
    }
    let (host, port) = match trimmed.rsplit_once(':') {
        Some((h, p)) => match p.parse::<u16>() {
            Ok(port) => (h, Some(port)),
            Err(_) => return false,
        },
        None => (trimmed, None),
    };
    let loopback = host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1";
    loopback && (port.is_none() || port == Some(expected_port))
}

fn header_contains_token(headers: &[(String, String)], name: &str, expected_token: &str) -> bool {
    headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case(name)
            && v.split(',')
                .any(|token| token.trim().eq_ignore_ascii_case(expected_token))
    })
}

fn is_websocket_upgrade(headers: &[(String, String)]) -> bool {
    header_contains_token(headers, "upgrade", "websocket")
        && header_contains_token(headers, "connection", "upgrade")
}

fn is_chunked_encoding(headers: &[(String, String)]) -> bool {
    headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("transfer-encoding")
            && v.split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("chunked"))
    })
}

fn should_rewrite_body(headers: &[(String, String)]) -> bool {
    match find_header(headers, "content-type") {
        None => true,
        Some(ct) => {
            let lower = ct.to_ascii_lowercase();
            lower.contains("json")
                || lower.starts_with("text/")
                || lower.contains("javascript")
                || lower.contains("xml")
        }
    }
}

async fn read_http_body(
    stream: &mut TokioTcpStream,
    headers: &[(String, String)],
    initial: Vec<u8>,
    read_until_eof_if_unspecified: bool,
    max_bytes: usize,
    timeout: Duration,
) -> anyhow::Result<Vec<u8>> {
    let deadline = tokio::time::Instant::now() + timeout;
    if is_chunked_encoding(headers) {
        return read_chunked_body(stream, initial, max_bytes, deadline).await;
    }
    if let Some(len_str) = find_header(headers, "content-length") {
        let content_length: usize = len_str.trim().parse().context("Content-Length 无效")?;
        anyhow::ensure!(content_length <= max_bytes, "HTTP 消息体超出大小限制");
        let mut body = initial;
        if body.len() > content_length {
            body.truncate(content_length);
            return Ok(body);
        }
        let mut tmp = [0u8; 8192];
        while body.len() < content_length {
            let now = tokio::time::Instant::now();
            anyhow::ensure!(now < deadline, "读取 HTTP 消息体超时");
            let remain = content_length - body.len();
            let to_read = remain.min(tmp.len());
            let n = tokio::time::timeout(deadline - now, stream.read(&mut tmp[..to_read]))
                .await
                .context("读取 HTTP 消息体超时")??;
            if n == 0 {
                bail!("读取定长 HTTP 消息体时连接提前关闭");
            }
            body.extend_from_slice(&tmp[..n]);
        }
        return Ok(body);
    }
    if !read_until_eof_if_unspecified {
        return Ok(Vec::new());
    }
    let mut body = initial;
    anyhow::ensure!(body.len() <= max_bytes, "HTTP 响应体超出大小限制");
    let mut tmp = [0u8; 8192];
    loop {
        let now = tokio::time::Instant::now();
        anyhow::ensure!(now < deadline, "读取 HTTP 响应体超时");
        let n = tokio::time::timeout(deadline - now, stream.read(&mut tmp))
            .await
            .context("读取 HTTP 响应体超时")??;
        if n == 0 {
            return Ok(body);
        }
        anyhow::ensure!(body.len() + n <= max_bytes, "HTTP 响应体超出大小限制");
        body.extend_from_slice(&tmp[..n]);
    }
}

async fn read_chunked_body(
    stream: &mut TokioTcpStream,
    mut buf: Vec<u8>,
    max_bytes: usize,
    deadline: tokio::time::Instant,
) -> anyhow::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut tmp = [0u8; 8192];
    loop {
        let line_end = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            anyhow::ensure!(buf.len() < 4096, "chunked 长度行异常过长");
            let now = tokio::time::Instant::now();
            anyhow::ensure!(now < deadline, "读取 chunked 长度行超时");
            let n = tokio::time::timeout(deadline - now, stream.read(&mut tmp))
                .await
                .context("读取 chunked 长度行超时")??;
            if n == 0 {
                bail!("读取 chunked 响应时连接提前关闭");
            }
            buf.extend_from_slice(&tmp[..n]);
        };
        let size_line = std::str::from_utf8(&buf[..line_end]).context("chunked 长度行非 UTF-8")?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16).context("chunked 块大小无效")?;
        buf.drain(..line_end + 2);
        if chunk_size == 0 {
            return Ok(out);
        }
        anyhow::ensure!(
            chunk_size <= max_bytes.saturating_sub(out.len()),
            "chunked 消息体超出大小限制"
        );
        let needed = chunk_size
            .checked_add(2)
            .context("chunked 数据块长度溢出")?;
        while buf.len() < needed {
            let now = tokio::time::Instant::now();
            anyhow::ensure!(now < deadline, "读取 chunked 数据块超时");
            let n = tokio::time::timeout(deadline - now, stream.read(&mut tmp))
                .await
                .context("读取 chunked 数据块超时")??;
            if n == 0 {
                bail!("读取 chunked 数据块时连接提前关闭");
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        out.extend_from_slice(&buf[..chunk_size]);
        anyhow::ensure!(
            &buf[chunk_size..chunk_size + 2] == b"\r\n",
            "chunked 块尾缺少 CRLF"
        );
        buf.drain(..needed);
    }
}

async fn write_simple_http_error(
    stream: &mut TokioTcpStream,
    status: u16,
    reason: &str,
    body: &str,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    stream.shutdown().await
}

/// 仅在主机名左侧非域字符且端口号右侧不紧跟数字时替换 `host:port`
/// （避免 `foo-localhost:5123` 或 `:5123` 误匹配 `:51234`）。
fn replace_host_port_boundary_safe(input: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() || !input.contains(needle) {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel) = input[cursor..].find(needle) {
        let start = cursor + rel;
        let end = start + needle.len();
        let prev_is_host_char = start > 0
            && bytes
                .get(start - 1)
                .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'.');
        let next_is_digit = bytes.get(end).is_some_and(u8::is_ascii_digit);
        if prev_is_host_char || next_is_digit {
            out.push_str(&input[cursor..end]);
        } else {
            out.push_str(&input[cursor..start]);
            out.push_str(replacement);
        }
        cursor = end;
    }
    out.push_str(&input[cursor..]);
    out
}

/// 将上游 WebView2 CDP 响应中的内部端口统一改写为对外代理回环端口（`127.0.0.1:<external_port>`）。
pub fn rewrite_cdp_endpoint_urls(input: &str, upstream_port: u16, external_port: u16) -> String {
    let plain_target = format!("127.0.0.1:{external_port}");
    let encoded_target = format!("127.0.0.1%3A{external_port}");
    let mut text = replace_host_port_boundary_safe(
        input,
        &format!("127.0.0.1:{upstream_port}"),
        &plain_target,
    );
    text = replace_host_port_boundary_safe(
        &text,
        &format!("localhost:{upstream_port}"),
        &plain_target,
    );
    text = replace_host_port_boundary_safe(&text, &format!("[::1]:{upstream_port}"), &plain_target);
    text = replace_host_port_boundary_safe(
        &text,
        &format!("127.0.0.1%3A{upstream_port}"),
        &encoded_target,
    );
    text = replace_host_port_boundary_safe(
        &text,
        &format!("127.0.0.1%3a{upstream_port}"),
        &encoded_target,
    );
    text = replace_host_port_boundary_safe(
        &text,
        &format!("localhost%3A{upstream_port}"),
        &encoded_target,
    );
    replace_host_port_boundary_safe(
        &text,
        &format!("localhost%3a{upstream_port}"),
        &encoded_target,
    )
}

fn write_endpoint_to(path: &Path, endpoint: &DevtoolsEndpoint) -> anyhow::Result<()> {
    let bytes = serde_json::to_vec_pretty(endpoint)?;
    elves_core::settings::atomic_write(path, &bytes)
}

pub fn write_endpoint(endpoint: &DevtoolsEndpoint) -> anyhow::Result<()> {
    write_endpoint_to(&endpoint_path(), endpoint)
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

/// 经对外回环代理端口探活 `/json/version` 与 `/json/list`（核对端口重写与 Elves 页面目标归属）。
/// 本函数仅做网络探活，不写磁盘；调用方在互斥锁内复核会话代次后再调用 `write_endpoint` 落盘，
/// 彻底避免热开关并发时的陈旧探活回写竞争。
pub async fn probe_devtools_endpoint<F>(
    port: u16,
    data_dir: PathBuf,
    is_cancelled: F,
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
        if is_cancelled() {
            bail!("AI 远程调试已关闭或客户端正在退出，已取消端口探活");
        }
        let last_error = match client.get(&version_url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                Ok(version) => {
                    let ws_ok = version["webSocketDebuggerUrl"]
                        .as_str()
                        .is_some_and(|url| valid_loopback_ws_url(port, url));
                    if !ws_ok {
                        format!("127.0.0.1:{port} 返回的 webSocketDebuggerUrl 与预期回环端口不匹配")
                    } else {
                        match client.get(&list_url).send().await {
                            Ok(list_resp) if list_resp.status().is_success() => {
                                match list_resp.json::<Value>().await {
                                    Ok(list)
                                        if list.as_array().is_some_and(|items| {
                                            items.iter().any(target_belongs_to_elves)
                                        }) =>
                                    {
                                        break version;
                                    }
                                    Ok(_) => "CDP 目标列表尚未出现 Elves WebView2 页面".to_owned(),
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
            Ok(resp) if resp.status() == reqwest::StatusCode::BAD_GATEWAY => {
                "内部 WebView2 CDP 端口尚未就绪（HTTP 502）".to_owned()
            }
            Ok(resp) => format!("HTTP {}", resp.status()),
            Err(err) => err.to_string(),
        };
        if tokio::time::Instant::now() >= deadline {
            bail!("等待 WebView2 CDP 端口 127.0.0.1:{port} 就绪超时（{last_error}）");
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    if is_cancelled() {
        bail!("AI 远程调试已关闭或客户端正在退出，已取消结果提交");
    }
    Ok(DevtoolsEndpoint {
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
        started_at_ms: elves_core::now_ms(),
        data_dir: data_dir.display().to_string(),
    })
}

/// 仅当端点文件成功解析且归属当前 `pid` 时删除，避免误删其他活跃客户端的端点文件。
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

/// 启动时移除上次异常退出可能残留的端点文件。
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
    fn parses_remote_debugging_port_args_and_ephemeral_ports() {
        assert_eq!(
            parse_remote_debugging_port_spec(["elves.exe"]).unwrap(),
            None
        );
        assert_eq!(
            parse_remote_debugging_port_spec(["elves.exe", "--remote-debugging-port=54321"])
                .unwrap(),
            Some(RemoteDebuggingPortArg::Fixed(54321))
        );
        assert_eq!(
            parse_remote_debugging_port_spec(["elves.exe", "--remote-debugging-port", "54322"])
                .unwrap(),
            Some(RemoteDebuggingPortArg::Fixed(54322))
        );
        let auto = parse_remote_debugging_port_spec(["elves.exe", "--remote-debugging-port=auto"])
            .unwrap();
        assert_eq!(auto, Some(RemoteDebuggingPortArg::Auto));
        assert_eq!(auto.unwrap().bind_port(), None);
        assert_eq!(
            RemoteDebuggingPortArg::Fixed(54321).bind_port(),
            Some(54321)
        );
        assert!(parse_remote_debugging_port_spec(["--remote-debugging-port=80"]).is_err());
        assert!(parse_remote_debugging_port_spec(["--remote-debugging-port=0"]).is_err());
        assert!(parse_remote_debugging_port_spec(["--remote-debugging-port"]).is_err());

        let p1 = pick_ephemeral_loopback_port_excluding(None).unwrap();
        assert!(p1 >= 1024);
        let p2 = pick_ephemeral_loopback_port_excluding(Some(p1)).unwrap();
        assert_ne!(p1, p2);

        assert_eq!(extract_raw_remote_debugging_port_arg(["elves.exe"]), None);
        assert_eq!(
            extract_raw_remote_debugging_port_arg(["elves.exe", "--remote-debugging-port=54321"])
                .as_deref(),
            Some("54321")
        );
        assert_eq!(
            extract_raw_remote_debugging_port_arg(["elves.exe", "--remote-debugging-port", "auto"])
                .as_deref(),
            Some("auto")
        );
    }

    #[test]
    fn browser_args_keep_wry_defaults_and_restrict_origins() {
        let args = webview_additional_browser_args(51234);
        assert!(args.contains("--remote-debugging-port=51234"));
        assert!(args.contains("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"));
        assert!(args.contains("--autoplay-policy=no-user-gesture-required"));
        assert!(!args.contains("--remote-allow-origins"));
        assert!(!args.contains("0.0.0.0"));
    }

    #[test]
    fn rewrites_cdp_urls_with_digit_boundary_protection() {
        let input = r#"{"webSocketDebuggerUrl":"ws://127.0.0.1:5123/devtools/browser/abc","devtoolsFrontendUrl":"/devtools/inspector.html?ws=localhost:5123/devtools/page/1","other":"http://127.0.0.1:51234/keep","sub":"http://foo-localhost:5123/keep","encoded":"ws=127.0.0.1%3A5123/devtools/page/2"}"#;
        let rewritten = rewrite_cdp_endpoint_urls(input, 5123, 60123);
        assert!(rewritten.contains("ws://127.0.0.1:60123/devtools/browser/abc"));
        assert!(rewritten.contains("ws=127.0.0.1:60123/devtools/page/1"));
        assert!(rewritten.contains("http://127.0.0.1:51234/keep"));
        assert!(rewritten.contains("http://foo-localhost:5123/keep"));
        assert!(rewritten.contains("ws=127.0.0.1%3A60123/devtools/page/2"));
    }

    #[tokio::test]
    async fn chunked_reader_rejects_overflow_chunk_size_without_panicking() {
        let listener = TokioTcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let _ = sock.write_all(b"fffffffffffffffe\r\n").await;
        });
        let mut client = TokioTcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let err = read_chunked_body(
            &mut client,
            Vec::new(),
            1024,
            tokio::time::Instant::now() + Duration::from_secs(2),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("超出大小限制"));
    }

    #[test]
    fn header_parser_rejects_conflicting_content_length_and_empty_origin() {
        let bad = b"GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:55555\r\nContent-Length: 5\r\nContent-Length: 10\r\n\r\n";
        assert!(parse_http_request_head(bad).is_none());

        let empty_origin =
            b"GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:55555\r\nOrigin:\r\n\r\n";
        let req = parse_http_request_head(empty_origin).unwrap();
        assert!(has_origin_header(&req.headers));
    }

    #[test]
    fn validates_loopback_host_and_elves_targets() {
        assert!(is_allowed_loopback_host("127.0.0.1:55555", 55555));
        assert!(is_allowed_loopback_host("localhost:55555", 55555));
        assert!(is_allowed_loopback_host("[::1]:55555", 55555));
        assert!(is_allowed_loopback_host("127.0.0.1", 55555));
        assert!(!is_allowed_loopback_host("127.0.0.1:55556", 55555));
        assert!(!is_allowed_loopback_host("evil.example:55555", 55555));

        assert!(valid_loopback_ws_url(
            55555,
            "ws://127.0.0.1:55555/devtools/browser/abc"
        ));
        assert!(!valid_loopback_ws_url(
            55555,
            "ws://127.0.0.1:9222/devtools/browser/abc"
        ));
        assert!(!valid_loopback_ws_url(
            55555,
            "ws://evil.example:55555/devtools/browser/abc"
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
        let port_path = dir.path().join(LAST_PORT_FILE);
        let endpoint = DevtoolsEndpoint {
            protocol_version: 1,
            mode: "session-only".into(),
            pid: 4242,
            port: 55555,
            browser_url: "http://127.0.0.1:55555".into(),
            web_socket_debugger_url: Some("ws://127.0.0.1:55555/devtools/browser/test".into()),
            browser: Some("Edg/Test".into()),
            cdp_protocol_version: Some("1.3".into()),
            started_at_ms: 1,
            data_dir: "C:\\test".into(),
        };
        save_last_port_to(&port_path, endpoint.port).unwrap();
        write_endpoint_to(&path, &endpoint).unwrap();
        assert!(path.exists());
        cleanup_endpoint_for_pid_at(&path, 9999);
        assert!(
            path.exists(),
            "其他 PID 不得误删当前活跃客户端的调试端点文件"
        );
        cleanup_endpoint_for_pid_at(&path, 4242);
        assert!(!path.exists(), "归属 PID 退出时必须清理调试端点文件");
        assert_eq!(
            load_last_port_from(&port_path).unwrap(),
            Some(endpoint.port),
            "关闭时只清理运行态端点，上次成功端口必须保留"
        );

        // 损坏或正在写入中的不完整 JSON 不应被旧进程盲目删除。
        std::fs::write(&path, b"{not-complete-json").unwrap();
        cleanup_endpoint_for_pid_at(&path, 4242);
        assert!(path.exists(), "无法解析归属 PID 的文件不得被误删");
    }

    #[test]
    fn last_port_record_validates_values_and_atomically_replaces_previous_port() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(LAST_PORT_FILE);
        assert_eq!(load_last_port_from(&path).unwrap(), None);

        save_last_port_to(&path, 54321).unwrap();
        save_last_port_to(&path, 54322).unwrap();
        assert_eq!(load_last_port_from(&path).unwrap(), Some(54322));
        assert_eq!(
            serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap(),
            serde_json::json!({ "port": 54322 }),
            "只持久化端口，不持久化调试开启状态或运行态端点"
        );
        assert!(save_last_port_to(&path, 0).is_err());
        assert_eq!(load_last_port_from(&path).unwrap(), Some(54322));

        for raw in [
            "{broken",
            "{}",
            r#"{"port":0}"#,
            r#"{"port":80}"#,
            r#"{"port":65536}"#,
            r#"{"port":"54321"}"#,
        ] {
            std::fs::write(&path, raw).unwrap();
            assert!(
                load_last_port_from(&path).is_err(),
                "必须拒绝无效记录：{raw}"
            );
        }
    }

    #[tokio::test]
    async fn auto_port_reuses_saved_port_after_shutdown_and_reload() {
        let dir = tempfile::tempdir().unwrap();
        let port_path = dir.path().join(LAST_PORT_FILE);
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let (handle, server) = bind_devtools_proxy(
            RemoteDebuggingPortArg::Auto,
            load_last_port_from(&port_path).unwrap(),
            upstream_port,
        )
        .unwrap();
        let port = handle.port();
        let running = tokio::spawn(server);
        save_last_port_to(&port_path, port).unwrap();

        // 等同用户关闭后立即重开；等待释放在独立线程执行，不阻塞测试运行时处理关闭信号。
        tokio::task::spawn_blocking(move || handle.shutdown_and_wait(Duration::from_secs(2)))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), running)
            .await
            .expect("关闭后应及时释放监听")
            .unwrap();

        // 重新从磁盘读取，覆盖客户端重新启动后没有旧内存状态的情况。
        let (reopened, server) = bind_devtools_proxy(
            RemoteDebuggingPortArg::Auto,
            load_last_port_from(&port_path).unwrap(),
            upstream_port,
        )
        .unwrap();
        assert_eq!(reopened.port(), port, "空闲的上次端口必须原样复用");
        assert!(!dir.path().join(ENDPOINT_FILE).exists());
        drop(server);
        drop(reopened);
    }

    #[test]
    fn auto_port_falls_back_when_occupied_and_reuses_saved_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let port_path = dir.path().join(LAST_PORT_FILE);
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let busy_port = occupied.local_addr().unwrap().port();
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        save_last_port_to(&port_path, busy_port).unwrap();
        let (handle, server) = bind_devtools_proxy(
            RemoteDebuggingPortArg::Auto,
            load_last_port_from(&port_path).unwrap(),
            upstream_port,
        )
        .unwrap();
        let replacement = handle.port();
        assert_ne!(replacement, busy_port);
        assert_ne!(replacement, upstream_port);
        save_last_port_to(&port_path, replacement).unwrap();
        drop(server);
        drop(handle);
        drop(occupied);

        let (reopened, server) = bind_devtools_proxy(
            RemoteDebuggingPortArg::Auto,
            load_last_port_from(&port_path).unwrap(),
            upstream_port,
        )
        .unwrap();
        assert_eq!(
            reopened.port(),
            replacement,
            "原端口释放后也应复用最近成功端口"
        );
        drop(server);
        drop(reopened);
    }

    #[test]
    fn auto_port_avoids_the_internal_webview_port() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let (handle, server) = bind_devtools_proxy(
            RemoteDebuggingPortArg::Auto,
            Some(upstream_port),
            upstream_port,
        )
        .unwrap();
        assert_ne!(handle.port(), upstream_port);
        drop(server);
        drop(handle);
    }

    #[test]
    fn explicit_port_takes_precedence_over_saved_port() {
        let previous = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let previous_port = previous.local_addr().unwrap().port();
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let requested_port = pick_ephemeral_loopback_port_excluding(None).unwrap();
        let (handle, server) = bind_devtools_proxy(
            RemoteDebuggingPortArg::Fixed(requested_port),
            Some(previous_port),
            upstream_port,
        )
        .unwrap();
        assert_eq!(handle.port(), requested_port);
        drop(server);
        drop(handle);
    }

    #[tokio::test]
    async fn proxy_rewrites_cdp_json_blocks_cross_origin_and_severs_ws_on_shutdown() {
        // 启动模拟 WebView2 内部 CDP 服务器（支持 /json/version、/json/list chunked 与 WS 升级回显）。
        let upstream = TokioTcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = upstream.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let Ok((head, _)) =
                        read_http_head(&mut sock, MAX_HTTP_HEADER_BYTES, Duration::from_secs(5))
                            .await
                    else {
                        return;
                    };
                    let Some(req) = parse_http_request_head(&head) else {
                        return;
                    };
                    // 校验上游收到的 Host 已被代理重写为内部回环端口。
                    assert_eq!(
                        find_header(&req.headers, "host"),
                        Some(format!("127.0.0.1:{upstream_port}").as_str())
                    );
                    if is_websocket_upgrade(&req.headers) {
                        let resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dummy\r\n\r\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                        let mut buf = [0u8; 256];
                        while let Ok(n) = sock.read(&mut buf).await {
                            if n == 0 {
                                break;
                            }
                            if sock.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    } else if req.target == "/json/version" {
                        let body = serde_json::json!({
                            "Browser": "Edg/Mock",
                            "Protocol-Version": "1.3",
                            "webSocketDebuggerUrl": format!("ws://127.0.0.1:{upstream_port}/devtools/browser/mock-guid"),
                        })
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=UTF-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else if req.target == "/json/list" {
                        let body = serde_json::json!([{
                            "id": "page-1",
                            "title": "Elves",
                            "url": "http://127.0.0.1:45223/",
                            "webSocketDebuggerUrl": format!("ws://127.0.0.1:{upstream_port}/devtools/page/page-1"),
                            "devtoolsFrontendUrl": format!("/devtools/inspector.html?ws=127.0.0.1:{upstream_port}/devtools/page/page-1"),
                        }])
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        // 动态分配对外端口（不固定），与内部端口不同。
        let (handle, server_fut) =
            bind_devtools_proxy(RemoteDebuggingPortArg::Auto, None, upstream_port).unwrap();
        let external_port = handle.port();
        assert_ne!(external_port, upstream_port);
        tokio::spawn(server_fut);

        // 1. 经由代理探活 /json/version 与 /json/list，验证端口重写和 Elves 目标校验通过。
        let endpoint =
            probe_devtools_endpoint(external_port, PathBuf::from("C:\\elves-test"), || false)
                .await
                .unwrap();
        assert_eq!(endpoint.port, external_port);
        assert_eq!(
            endpoint.web_socket_debugger_url.as_deref(),
            Some(format!("ws://127.0.0.1:{external_port}/devtools/browser/mock-guid").as_str())
        );

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let list: Value = client
            .get(format!("http://127.0.0.1:{external_port}/json/list"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            list[0]["webSocketDebuggerUrl"].as_str(),
            Some(format!("ws://127.0.0.1:{external_port}/devtools/page/page-1").as_str())
        );
        assert_eq!(
            list[0]["devtoolsFrontendUrl"].as_str(),
            Some(
                format!(
                    "/devtools/inspector.html?ws=127.0.0.1:{external_port}/devtools/page/page-1"
                )
                .as_str()
            )
        );
        // Harness 本地 URL 不得被误改写。
        assert_eq!(list[0]["url"].as_str(), Some("http://127.0.0.1:45223/"));

        // 2. 跨站 Origin 与非回环 Host（DNS 重绑定）必须被拒收 403。
        let origin_resp = client
            .get(format!("http://127.0.0.1:{external_port}/json/version"))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(origin_resp.status(), reqwest::StatusCode::FORBIDDEN);

        let mut rebind_sock = TokioTcpStream::connect(("127.0.0.1", external_port))
            .await
            .unwrap();
        rebind_sock
            .write_all(b"GET /json/version HTTP/1.1\r\nHost: evil.example:12345\r\n\r\n")
            .await
            .unwrap();
        let mut rebind_buf = Vec::new();
        rebind_sock.read_to_end(&mut rebind_buf).await.unwrap();
        assert!(String::from_utf8_lossy(&rebind_buf).starts_with("HTTP/1.1 403 Forbidden"));

        // 3. WebSocket 隧道正常双向通信，且调用 shutdown() 后立即断开连接并停听。
        let mut ws = TokioTcpStream::connect(("127.0.0.1", external_port))
            .await
            .unwrap();
        let upgrade = format!(
            "GET /devtools/browser/mock-guid HTTP/1.1\r\nHost: 127.0.0.1:{external_port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        ws.write_all(upgrade.as_bytes()).await.unwrap();
        let (ws_head, _) = read_http_head(&mut ws, MAX_HTTP_HEADER_BYTES, Duration::from_secs(3))
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&ws_head).starts_with("HTTP/1.1 101 "));
        ws.write_all(b"cdp-ping").await.unwrap();
        let mut echo = [0u8; 8];
        ws.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"cdp-ping");

        // 关闭代理后，已建立的 WebSocket 必须立即断链且新连接无法接入。
        handle.shutdown();
        let mut closed_buf = [0u8; 16];
        let read_after_shutdown =
            tokio::time::timeout(Duration::from_secs(2), ws.read(&mut closed_buf))
                .await
                .expect("关闭代理后活跃 WebSocket 隧道应在超时前立即断开");
        assert!(matches!(read_after_shutdown, Ok(0) | Err(_)));

        // 等待监听套接字释放后再尝试连接应失败。
        let mut connect_refused = false;
        for _ in 0..20 {
            if TokioTcpStream::connect(("127.0.0.1", external_port))
                .await
                .is_err()
            {
                connect_refused = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(connect_refused, "关闭代理后对外回环端口必须立即停止监听");

        // HTTP/WS 实际使用过的端口在关闭后也应立即复用，不能只有空监听场景保持端口。
        let (reopened, server) = bind_devtools_proxy(
            RemoteDebuggingPortArg::Auto,
            Some(external_port),
            upstream_port,
        )
        .unwrap();
        assert_eq!(reopened.port(), external_port);
        let running = tokio::spawn(server);
        let endpoint =
            probe_devtools_endpoint(external_port, PathBuf::from("C:\\elves-test"), || false)
                .await
                .unwrap();
        assert_eq!(endpoint.port, external_port);
        reopened.shutdown();
        tokio::time::timeout(Duration::from_secs(2), running)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn auto_port_falls_back_on_windows_excluded_port_permission_denied() {
        let mut attempted = Vec::new();
        let listener = bind_devtools_listener_with(
            RemoteDebuggingPortArg::Auto,
            Some(51922),
            51966,
            true,
            |port| {
                attempted.push(port);
                if port == 51922 {
                    Err(std::io::Error::from_raw_os_error(10013))
                } else {
                    TcpListener::bind(("127.0.0.1", port))
                }
            },
        )
        .unwrap();
        assert_eq!(attempted, vec![51922, 0]);
        assert_ne!(listener.local_addr().unwrap().port(), 51922);
        drop(listener);

        // 全局禁止绑定（包含 127.0.0.1:0）时，必须如实返回错误，不得吞错。
        let global_err = bind_devtools_listener_with(
            RemoteDebuggingPortArg::Auto,
            Some(51922),
            51966,
            true,
            |_| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "blocked",
                ))
            },
        )
        .unwrap_err();
        assert!(
            global_err.to_string().contains("无法由操作系统分配空闲"),
            "全局权限失败应继续向上报错，实际：{global_err:#}"
        );

        // 非 Windows 下的 PermissionDenied 与 Windows 下非冲突错误（如 AddrNotAvailable）不静默换端口。
        let non_win_err = bind_devtools_listener_with(
            RemoteDebuggingPortArg::Auto,
            Some(51922),
            51966,
            false,
            |_| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "denied",
                ))
            },
        )
        .unwrap_err();
        assert!(non_win_err.to_string().contains("51922"));

        let other_err = bind_devtools_listener_with(
            RemoteDebuggingPortArg::Auto,
            Some(51922),
            51966,
            true,
            |_| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::AddrNotAvailable,
                    "no addr",
                ))
            },
        )
        .unwrap_err();
        assert!(other_err.to_string().contains("51922"));

        // 显式固定端口遇到 WSAEACCES (10013) 仍不得擅自换端口，并给出清晰原因。
        let fixed_err = bind_devtools_listener_with(
            RemoteDebuggingPortArg::Fixed(51922),
            None,
            51966,
            true,
            |_| Err(std::io::Error::from_raw_os_error(10013)),
        )
        .unwrap_err();
        assert!(fixed_err.to_string().contains("51922"));
        assert!(fixed_err.to_string().contains("系统保留端口段"));
    }

    #[test]
    fn fixed_port_bind_conflict_reports_clear_error() {
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let busy_port = occupied.local_addr().unwrap().port();
        let upstream_port = pick_ephemeral_loopback_port_excluding(Some(busy_port)).unwrap();
        let err = match bind_devtools_proxy(
            RemoteDebuggingPortArg::Fixed(busy_port),
            Some(upstream_port),
            upstream_port,
        ) {
            Ok(_) => panic!("被占用的固定端口不应绑定成功"),
            Err(err) => err,
        };
        assert!(
            err.to_string().contains(&busy_port.to_string()),
            "错误信息应包含冲突端口号，实际：{err:#}"
        );
    }

    #[cfg(feature = "debug-edition")]
    #[test]
    fn parse_replay_url_accepts_loopback_ipv4_and_rejects_invalid_specs() {
        assert_eq!(parse_replay_url_spec(["elves-debug.exe"]).unwrap(), None);
        let parsed =
            parse_replay_url_spec(["elves-debug.exe", "--replay-url=http://127.0.0.1:51234/"])
                .unwrap()
                .unwrap();
        assert_eq!(parsed.as_str(), "http://127.0.0.1:51234/");
        let separated = parse_replay_url_spec([
            "elves-debug.exe",
            "--replay-url",
            "http://127.0.0.1:51235/#thread=th-1",
        ])
        .unwrap()
        .unwrap();
        assert_eq!(separated.as_str(), "http://127.0.0.1:51235/#thread=th-1");

        for invalid in [
            vec!["elves-debug.exe", "--replay-url"],
            vec!["elves-debug.exe", "--replay-url="],
            vec!["elves-debug.exe", "--replay-url=http://localhost:51234/"],
            vec!["elves-debug.exe", "--replay-url=http://[::1]:51234/"],
            vec!["elves-debug.exe", "--replay-url=http://192.168.1.2:51234/"],
            vec!["elves-debug.exe", "--replay-url=https://127.0.0.1:51234/"],
            vec!["elves-debug.exe", "--replay-url=http://127.0.0.1/"],
        ] {
            assert!(
                parse_replay_url_spec(invalid.iter().copied()).is_err(),
                "必须拒绝非法 --replay-url 参数：{invalid:?}"
            );
        }
    }
}
