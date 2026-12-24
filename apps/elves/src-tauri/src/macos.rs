//! Elves macOS 独立原生壳（Tauri 2 + WKWebView）。
//!
//! 架构与安全硬性边界：
//! 1. 启动直接初始化并连接本机 Harness（默认 `127.0.0.1:45223`），不显示远程地址/配对页，
//!    不读取历史远程地址，也不自动修改远程会话开关；仅初始化失败时向启动页展示原因与重试。
//! 2. 独立本地代理严格按配置开关在后台随需拉起（`--proxy-service`），不依赖远程会话或管理器窗口。
//! 3. 严禁任何 Codex App 桥接、CDP/页面注入或接管第三方连接；全部外部子进程走 `elves_core::process`。
//! 4. 主窗口采用 `TitleBarStyle::Overlay` 融合红黄绿交通灯，向前端注入 `data-platform="macos"`
//!    及完整桌面桥接脚本（`theme-bridge.js` / `local-inputs-bridge.js` / `diagnostics-bridge.js` / `unread-bridge.js`），
//!    关闭主窗口隐藏至托盘/Dock 并在 Dock Reopen 或二次单实例唤醒时原地恢复几何尺寸。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::time::Duration;

use anyhow::Context;
use serde::Serialize;
use serde_json::{Value, json};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::cookie::{Cookie, SameSite};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{
    Manager, RunEvent, Theme, TitleBarStyle, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use url::{Origin, Url};

use crate::appearance::{AppBarAppearance, ThemeSnapshot, TitlebarTheme};
use crate::desktop_updates::{self, DesktopUpdateCoordinator, DesktopUpdateSnapshot};
use crate::macos_cache::MacCacheGateway;
use crate::resource_cache::{CACHE_BOOTSTRAP, CacheInfo, ResourceCache};
use crate::settings::{self, Settings, WindowState};
use elves_core::window_state::{
    WindowBoundsConstraints, apply_restored_window_geometry, sample_native_window,
};

#[cfg(not(feature = "debug-edition"))]
const TITLE: &str = "Elves";
#[cfg(feature = "debug-edition")]
const TITLE: &str = "Elves Debug";

#[cfg(not(feature = "debug-edition"))]
const TRAY_ID: &str = "elves";
#[cfg(feature = "debug-edition")]
const TRAY_ID: &str = "elves-debug";

// 与 `capabilities/connection-page.json`、`capabilities/content-appearance.json` 与
// `capabilities/about-page.json` 中的 Tauri 2 ACL 窗口标签严格一致，避免 IPC 被拒绝。
const MAIN_WINDOW_LABEL: &str = "elves-content";
const SESSION_WINDOW_PREFIX: &str = "elves-content-session-";
const ABOUT_WINDOW_LABEL: &str = "elves-about";
const STARTUP_PAGE_URL: &str = "tauri://localhost/index.html";
const MAX_WINDOW_TITLE_CHARS: usize = 200;
const COOKIE_VERIFY_MAX_ATTEMPTS: usize = 20;
const COOKIE_VERIFY_INTERVAL: Duration = Duration::from_millis(15);

const MENU_ABOUT_ID: &str = "macos_open_about";
const MENU_CHECK_UPDATES_ID: &str = "macos_check_updates";
const MENU_SHOW_ID: &str = "macos_show_main";
const MENU_ADD_FOLDER_ID: &str = "macos_add_folder";
const MENU_MANAGER_ID: &str = "macos_open_proxy_manager";
const MENU_RELOAD_ID: &str = "macos_reload_workspace";
const MENU_HARD_RELOAD_ID: &str = "macos_hard_reload_workspace";
const MENU_QUIT_ID: &str = "macos_quit_app";

/// 注入到 WKWebView 页面最前方的平台标识脚本，与 `@elves/ui` 的 `[data-platform="macos"]`
/// 交通灯留白及 `MainNavigation` 快捷键标签（⌘）保持一致；
/// 同时对齐 Windows `desktop.rs` 与 `useWorkspaceRuntime.ts` 的 F5 策略：禁用普通 F5 误刷新，
/// 仅放行纯 `Cmd+F5` / `Ctrl+F5` 强制刷新。
const MACOS_PLATFORM_INIT_SCRIPT: &str = r#"
(() => {
  try {
    document.documentElement.dataset.platform = "macos";
    window.__ELVES_PLATFORM__ = "macos";
  } catch (_) {}
  window.addEventListener("keydown", event => {
    if (event.key !== "F5" && event.code !== "F5" && event.keyCode !== 116) return;
    const purePrimaryRefresh =
      ((event.metaKey && !event.ctrlKey) || (event.ctrlKey && !event.metaKey)) &&
      !event.shiftKey &&
      !event.altKey;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (purePrimaryRefresh) {
      window.location.reload();
    }
  }, { capture: true });
})();
"#;

/// 与内置启动页 `apps/elves/web/app.js` 严格对齐的启动状态契约（`version` / `starting` / `error`）。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupInfo {
    version: &'static str,
    starting: bool,
    error: Option<String>,
}

impl StartupInfo {
    fn starting() -> Self {
        Self {
            version: env!("CARGO_PKG_VERSION"),
            starting: true,
            error: None,
        }
    }

    fn ready() -> Self {
        Self {
            version: env!("CARGO_PKG_VERSION"),
            starting: false,
            error: None,
        }
    }

    fn failed(detail: impl Into<String>) -> Self {
        Self {
            version: env!("CARGO_PKG_VERSION"),
            starting: false,
            error: Some(detail.into()),
        }
    }
}

#[derive(Clone)]
struct DesktopIdentity {
    /// WKWebView 实际访问的工作区首页（启用同源资源缓存拦截网关时为网关 URL，降级时为本机 Harness URL）。
    url: Url,
    /// 本机 Harness 真实回环首页（如 `http://127.0.0.1:45223/`），供 `ResourceCache` 与 `/api/session` 核验使用。
    upstream_url: Url,
    cookie: String,
    device_id: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectNavigation {
    request_id: String,
    project_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IndependentWindowKind {
    Session,
    Preview,
}

#[derive(Clone, Copy, Debug)]
struct IndependentWindowMeta {
    kind: IndependentWindowKind,
    focus_seq: u64,
}

struct MacClientState {
    settings_path: PathBuf,
    settings: Mutex<Settings>,
    startup: Mutex<StartupInfo>,
    identity: tokio::sync::Mutex<Option<DesktopIdentity>>,
    /// 与 `identity` 同步更新的当前已授权工作区 Origin，供同步 `on_navigation` 与命令来源校验即时读取。
    active_origin: Mutex<Option<Origin>>,
    /// 当前真实本机 Harness 上游首页，供 `ResourceCache::begin_navigation` 与 `refresh` 使用。
    upstream_home: Mutex<Option<Url>>,
    /// 与 Windows 共用同一套强校验清单协议、SHA-256 摘要校验与安全响应头真相源的静态资源缓存。
    cache: Arc<ResourceCache>,
    /// 独立会话/预览窗口各自的 `ResourceCache::fork_view` 隔离视图（键为窗口标签），
    /// 防止独立窗导航/活动状态反向污染主窗口正在使用的资源快照。
    window_caches: Mutex<HashMap<String, Arc<ResourceCache>>>,
    /// 按窗口标签跟踪当前处于 `busy` 的窗口集合，供主窗与独立窗隔离更新并保护共享网关不热切。
    busy_windows: Mutex<HashSet<String>>,
    /// macOS WKWebView 同源资源缓存拦截网关（本机回环 127.0.0.1）。
    cache_gateway: tokio::sync::Mutex<Option<MacCacheGateway>>,
    /// 当前检测到的 macOS 真实系统深浅色（`"dark"` | `"light"`），用于新窗口初始化及页面加载完成时同步。
    system_theme: Mutex<&'static str>,
    /// 按窗口标签跟踪已应用的标题栏外观版本，避免页面过渡期间异步帧倒退颜色。
    window_themes: Mutex<HashMap<String, AppBarAppearance>>,
    theme_sequence: AtomicU64,
    /// 业务键（`thread:<id>` 或 `preview:<url>`）到独立窗口标签（`elves-content-session-<seq>`）的映射。
    session_window_labels: Mutex<HashMap<String, String>>,
    /// 独立窗口元数据（区分独立会话窗口与独立预览窗口，按最后聚焦次序分槽位记忆几何）。
    window_metas: Mutex<HashMap<String, IndependentWindowMeta>>,
    /// 串行化独立会话/文件预览窗口的查表、建窗与写表流程，防止并发点击触发 TOCTOU 重复创建窗口。
    session_window_create_lock: tokio::sync::Mutex<()>,
    window_sequence: AtomicU64,
    focus_sequence: AtomicU64,
    unread_badge: Mutex<Option<u32>>,
    /// 原生菜单「打开文件夹」完成后登记的待跳转项目，由前端显式确认消费。
    project_navigation: Mutex<Option<ProjectNavigation>>,
    desktop_updates: Arc<DesktopUpdateCoordinator>,
    adding_folder: AtomicBool,
    bootstrap_in_flight: AtomicBool,
    exiting: AtomicBool,
    /// 仅在 `quit_macos_app` 完成优雅停服、准备调用 `handle.exit(0)` 前置 `true`，
    /// 防止停服期间二次 `Cmd+Q` 绕过 `prevent_exit()` 强杀正在清理的服务。
    shutdown_ready: AtomicBool,
}

impl MacClientState {
    fn new(
        settings_path: PathBuf,
        settings: Settings,
        cache: Arc<ResourceCache>,
        desktop_updates: Arc<DesktopUpdateCoordinator>,
        window_sequence: u64,
    ) -> Self {
        Self {
            settings_path,
            settings: Mutex::new(settings),
            startup: Mutex::new(StartupInfo::starting()),
            identity: tokio::sync::Mutex::new(None),
            active_origin: Mutex::new(None),
            upstream_home: Mutex::new(None),
            cache,
            window_caches: Mutex::new(HashMap::new()),
            busy_windows: Mutex::new(HashSet::new()),
            cache_gateway: tokio::sync::Mutex::new(None),
            system_theme: Mutex::new("light"),
            window_themes: Mutex::new(HashMap::new()),
            theme_sequence: AtomicU64::new(0),
            session_window_labels: Mutex::new(HashMap::new()),
            window_metas: Mutex::new(HashMap::new()),
            session_window_create_lock: tokio::sync::Mutex::new(()),
            window_sequence: AtomicU64::new(window_sequence),
            focus_sequence: AtomicU64::new(1),
            unread_badge: Mutex::new(None),
            project_navigation: Mutex::new(None),
            desktop_updates,
            adding_folder: AtomicBool::new(false),
            bootstrap_in_flight: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            shutdown_ready: AtomicBool::new(false),
        }
    }
}

struct BootstrapInFlightGuard {
    state: Arc<MacClientState>,
}

impl Drop for BootstrapInFlightGuard {
    fn drop(&mut self) {
        self.state
            .bootstrap_in_flight
            .store(false, Ordering::Release);
    }
}

fn mac_window_hwnd(_window: &tauri::WebviewWindow) -> isize {
    0
}

elves_core::define_tauri_window_adapter!(MacWindowAdapter, tauri::WebviewWindow, mac_window_hwnd);

fn desktop_data_dir() -> PathBuf {
    // 优先尊重 `ELVES_DATA_DIR`（需为绝对路径，与 Windows 客户端保持一致），
    // 默认收敛至 `elves_core::paths::default_app_state_dir()/desktop`（同时尊重 `ELVES_STATE_DIR`）。
    std::env::var_os("ELVES_DATA_DIR")
        .filter(|raw| !raw.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| elves_core::paths::default_app_state_dir().join("desktop"))
}

fn desktop_settings_path() -> PathBuf {
    desktop_data_dir().join("settings.json")
}

fn desktop_cache_dir() -> PathBuf {
    desktop_data_dir().join("resource-cache")
}

/// 格式化 macOS Dock 未读红点文案（对齐 Windows 任务栏角标规则：0 清除，1..=99 显示数字，>99 显示 `"99+"`）。
fn format_dock_badge_label(count: u32) -> Option<String> {
    if count == 0 {
        None
    } else if count > 99 {
        Some("99+".to_owned())
    } else {
        Some(count.to_string())
    }
}

/// 在 macOS 主线程同步单个 `NSWindow` 的深浅外观与窗口底色：
/// - 仅调用窗口级 `NSAppearanceCustomization::setAppearance`，严禁修改应用级 `NSApp.setAppearance`
///   （否则会覆盖 `NSApp.effectiveAppearance`，导致「自动跟随系统」模式无法感知系统主题变更或陷入死循环）；
/// - 同步 `window.set_background_color` 匹配页面 `--bg`，让 `TitleBarStyle::Overlay` 透明标题栏与页面浑然一体。
fn apply_macos_window_appearance(window: &tauri::WebviewWindow, theme: &TitlebarTheme) {
    use objc2_app_kit::{
        NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua,
        NSWindow,
    };
    if let Ok(ptr) = window.ns_window()
        && !ptr.is_null()
    {
        // SAFETY: 仅在主线程调用，且 `window` 在当前同步作用域内保持存活。
        let ns_window: &NSWindow = unsafe { &*ptr.cast::<NSWindow>() };
        let appearance_name = unsafe {
            if theme.dark {
                NSAppearanceNameDarkAqua
            } else {
                NSAppearanceNameAqua
            }
        };
        let appearance = NSAppearance::appearanceNamed(appearance_name);
        ns_window.setAppearance(appearance.as_deref());
    }
    let [r, g, b] = theme.background;
    let _ = window.set_background_color(Some(Color(r, g, b, 255)));
}

fn resolve_proxy_manager_candidates(
    current_exe: Option<&Path>,
    home_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(exe) = current_exe {
        if let Some(dir) = exe.parent() {
            // 1. 开发/同目录部署：`elves` 同级目录的 `elves-manager` 可执行文件。
            candidates.push(dir.join("elves-manager"));
            // 2. `.app` 包部署：`<Parent>/Elves.app/Contents/MacOS/elves` -> `<Parent>/Elves Proxy Manager.app`。
            if let Some(parent_of_app) = dir.parent().and_then(Path::parent).and_then(Path::parent)
            {
                candidates.push(parent_of_app.join("Elves Proxy Manager.app"));
            }
        }
    }
    candidates.push(PathBuf::from("/Applications/Elves Proxy Manager.app"));
    if let Some(home) = home_dir {
        candidates.push(home.join("Applications").join("Elves Proxy Manager.app"));
    }
    candidates
}

fn open_proxy_manager() {
    let current_exe = std::env::current_exe().ok();
    let home_dir = std::env::var_os("HOME").map(PathBuf::from);
    let candidates = resolve_proxy_manager_candidates(current_exe.as_deref(), home_dir.as_deref());
    std::thread::spawn(move || {
        for candidate in candidates {
            if !candidate.is_absolute() {
                continue;
            }
            if candidate
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
                && candidate.is_dir()
            {
                let launched = elves_core::process::hidden_command("/usr/bin/open")
                    .arg("-a")
                    .arg(&candidate)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|status| status.success());
                if launched {
                    return;
                }
            } else if candidate.is_file() {
                let request = elves_core::desktop_launch::LaunchRequest {
                    action: elves_core::desktop_launch::LaunchAction::Executable {
                        program: candidate,
                        args: Vec::new(),
                        current_dir: None,
                        target_executable: None,
                        additional_owner_exe_names: Vec::new(),
                        escape_wt_semicolon: false,
                        preserve_electron_isolation: false,
                    },
                    foreground_policy:
                        elves_core::desktop_launch::ForegroundPolicy::BrowserOrSingleInstanceFallback,
                    title_hint: Some("Elves 代理管理器".to_owned()),
                };
                if elves_core::desktop_launch::start_visible_app(&request).is_ok() {
                    return;
                }
            }
        }
    });
}

fn system_theme_name(theme: Theme) -> &'static str {
    match theme {
        Theme::Dark => "dark",
        _ => "light",
    }
}

fn current_system_theme(state: &MacClientState) -> &'static str {
    state
        .system_theme
        .lock()
        .map(|guard| *guard)
        .unwrap_or("light")
}

fn push_system_theme(window: &tauri::WebviewWindow, theme_name: &str) {
    let _ = window.eval(format!(
        "window.__ELVES_NATIVE_SYSTEM_THEME__={theme_name:?};window.__ELVES_SET_SYSTEM_THEME__?.({theme_name:?});"
    ));
}

/// 生成注入到 `theme-bridge.js` 之前的初始系统主题探测脚本：
/// 动态通过 `matchMedia('(prefers-color-scheme: dark)')` 探测真实系统外观，不再写死 `"light"`，
/// 彻底消除深色模式下首屏启动页与刷新导航时的短暂闪白（FOUC）。
fn initial_system_theme_script(fallback_theme: &'static str) -> String {
    format!(
        "(() => {{ try {{ window.__ELVES_NATIVE_SYSTEM_THEME__ = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; }} catch (_) {{ window.__ELVES_NATIVE_SYSTEM_THEME__ = {fallback_theme:?}; }} }})();"
    )
}

fn should_allow_exit(code: Option<i32>, shutdown_ready: bool) -> bool {
    code.is_some() || shutdown_ready
}

fn remove_session_window_label_if_matches(
    state: &MacClientState,
    business_key: &str,
    expected_label: &str,
) {
    if let Ok(mut labels) = state.session_window_labels.lock()
        && labels.get(business_key).map(String::as_str) == Some(expected_label)
    {
        labels.remove(business_key);
    }
}

fn has_matching_desktop_cookie<'a>(
    cookies: &[Cookie<'a>],
    host: &str,
    expected_value: &str,
) -> bool {
    cookies.iter().any(|cookie| {
        cookie.name() == "elves_desktop"
            && cookie.value() == expected_value
            && cookie
                .domain()
                .is_none_or(|domain| domain.trim_start_matches('.').eq_ignore_ascii_case(host))
            && cookie.path().is_none_or(|path| path == "/")
    })
}

fn window_title_from_document(title: &str) -> Option<String> {
    let mut normalized = String::new();
    for segment in title.split(|ch: char| ch.is_control() || ch.is_whitespace()) {
        if segment.is_empty() {
            continue;
        }
        if !normalized.is_empty() {
            normalized.push(' ');
        }
        normalized.push_str(segment);
    }
    let invalid_title = normalized.is_empty()
        || normalized == "about:blank"
        || (!normalized.contains(' ') && Url::parse(&normalized).is_ok());
    if invalid_title {
        return None;
    }
    #[cfg(feature = "debug-edition")]
    let normalized = match normalized.strip_suffix(" · Elves") {
        Some(prefix) => format!("{prefix} · {TITLE}"),
        None if normalized == "Elves" => TITLE.to_owned(),
        None => normalized,
    };
    Some(normalized.chars().take(MAX_WINDOW_TITLE_CHARS).collect())
}

fn local_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(existing) = CLIENT.get() {
        return Ok(existing);
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|err| err.to_string())?;
    Ok(CLIENT.get_or_init(|| client))
}

fn admin_response_message<'a>(value: &'a Value, fallback: &'a str) -> String {
    value["message"].as_str().unwrap_or(fallback).to_owned()
}

fn extract_desktop_cookie(headers: &reqwest::header::HeaderMap) -> Option<String> {
    for value in headers.get_all(reqwest::header::SET_COOKIE) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        if let Some(pair) = raw.split(';').next()
            && let Some(token) = pair.trim().strip_prefix("elves_desktop=")
            && !token.is_empty()
            && token.len() <= 256
            && !token
                .bytes()
                .any(|byte| byte <= 0x20 || byte == 0x7f || byte == b';')
        {
            return Some(token.to_owned());
        }
    }
    None
}

fn extract_device_id(response: &Value) -> Option<String> {
    response["device"]["id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn is_trusted_window_label(label: &str) -> bool {
    label == MAIN_WINDOW_LABEL || label.starts_with(SESSION_WINDOW_PREFIX)
}

fn is_allowed_local_origin(state: &MacClientState, url: &Url) -> bool {
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
        return false;
    }
    state
        .active_origin
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .is_some_and(|origin| origin == url.origin())
}

fn active_local_port(state: &MacClientState) -> Option<u16> {
    state
        .active_origin
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .and_then(|origin| match origin {
            Origin::Tuple(scheme, url::Host::Ipv4(ip), port)
                if scheme == "http" && ip == std::net::Ipv4Addr::LOCALHOST =>
            {
                Some(port)
            }
            _ => None,
        })
}

fn is_allowed_preview_url(state: &MacClientState, url: &Url) -> bool {
    active_local_port(state).is_some_and(|port| crate::macos_cache::is_valid_preview_url(url, port))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NavigationDecision {
    AllowStartupOrBlank,
    AllowIsolatedPreview,
    AllowWorkspace,
    DenyWithoutExternal,
    OpenExternalAndDeny,
}

fn decide_navigation(state: &MacClientState, main: bool, url: &Url) -> NavigationDecision {
    if url.as_str() == "about:blank" || (main && settings::is_startup_page(url)) {
        return NavigationDecision::AllowStartupOrBlank;
    }
    if is_allowed_preview_url(state, url) {
        return NavigationDecision::AllowIsolatedPreview;
    }
    if crate::macos_cache::is_preview_namespace_url(url) {
        // 内部隔离预览命名空间但未通过严格小写 40hex/端口/路径校验的 URL，直接拒绝且不误弹外部浏览器。
        return NavigationDecision::DenyWithoutExternal;
    }
    if is_allowed_local_origin(state, url) {
        return NavigationDecision::AllowWorkspace;
    }
    NavigationDecision::OpenExternalAndDeny
}

fn register_independent_window_cache(state: &MacClientState, label: &str) {
    if label == MAIN_WINDOW_LABEL {
        return;
    }
    let upstream = state
        .upstream_home
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .unwrap_or_else(|| Url::parse("http://127.0.0.1:45223/").expect("valid fallback url"));
    let forked = state.cache.fork_view(&upstream);
    if let Ok(mut caches) = state.window_caches.lock() {
        caches.insert(label.to_owned(), forked);
    }
}

fn unregister_independent_window_cache(state: &MacClientState, label: &str) {
    if let Ok(mut caches) = state.window_caches.lock() {
        caches.remove(label);
    }
    if let Ok(mut busy_set) = state.busy_windows.lock() {
        busy_set.remove(label);
        state.cache.set_busy(!busy_set.is_empty());
    }
}

fn set_window_cache_activity(state: &MacClientState, label: &str, busy: bool) {
    if label != MAIN_WINDOW_LABEL
        && let Ok(caches) = state.window_caches.lock()
        && let Some(view) = caches.get(label)
    {
        view.set_busy(busy);
    }
    if let Ok(mut busy_set) = state.busy_windows.lock() {
        if busy {
            busy_set.insert(label.to_owned());
        } else {
            busy_set.remove(label);
        }
        state.cache.set_busy(!busy_set.is_empty());
    }
}

/// 按窗口隔离语义处理导航时的资源缓存快照切换（对齐 Windows `fork_view` 契约）：
/// - 独立会话/预览窗口仅切换自身 `fork_view` 视图，绝不触发主窗口/共享网关 `state.cache.begin_navigation`，
///   确保主窗口在 `busy` 或旧快照运行期间不会被独立窗导航意外切换资源版本；
/// - 主窗口导航时先清除主窗口自身 `busy`，仅当不存在其他 `busy` 独立窗口时才允许切换共享网关快照。
fn begin_window_navigation(state: &MacClientState, label: &str) {
    let Some(upstream) = state
        .upstream_home
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
    else {
        return;
    };
    if label != MAIN_WINDOW_LABEL {
        if let Ok(caches) = state.window_caches.lock()
            && let Some(view) = caches.get(label)
        {
            view.begin_navigation(&upstream);
        }
        if let Ok(mut busy_set) = state.busy_windows.lock() {
            busy_set.remove(label);
            state.cache.set_busy(!busy_set.is_empty());
        }
        return;
    }
    let other_window_busy = if let Ok(mut busy_set) = state.busy_windows.lock() {
        busy_set.remove(MAIN_WINDOW_LABEL);
        !busy_set.is_empty()
    } else {
        false
    };
    if !other_window_busy {
        state.cache.begin_navigation(&upstream);
    }
    state.cache.set_busy(other_window_busy);
}

fn ensure_startup_page_caller(webview: &tauri::Webview) -> Result<(), String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    if webview.label() != MAIN_WINDOW_LABEL || !settings::is_startup_page(&url) {
        return Err("只有 Elves 内置启动页可以查看或重试本机 Harness。".into());
    }
    Ok(())
}

fn ensure_workspace_caller(
    webview: &tauri::Webview,
    state: &MacClientState,
    main_only: bool,
    allow_startup_page: bool,
) -> Result<Url, String> {
    let label = webview.label();
    if main_only {
        if label != MAIN_WINDOW_LABEL {
            return Err("只有 Elves 本机主工作区可以调用此功能。".into());
        }
    } else if !is_trusted_window_label(label) {
        return Err("只有 Elves 本机工作区窗口可以调用此功能。".into());
    }
    let url = webview.url().map_err(|error| error.to_string())?;
    let allowed = is_allowed_local_origin(state, &url)
        || (allow_startup_page && label == MAIN_WINDOW_LABEL && settings::is_startup_page(&url));
    if !allowed {
        return Err("只有当前本机 Elves 工作区页面可以调用此功能。".into());
    }
    Ok(url)
}

fn open_external_url(url: Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    let raw: String = url.into();
    std::thread::spawn(move || {
        let _ = elves_core::desktop_launch::open_browser_url(&raw);
    });
}

fn inject_desktop_cookie(
    window: &tauri::WebviewWindow,
    identity: &DesktopIdentity,
) -> Result<(), String> {
    let host = identity
        .url
        .host_str()
        .ok_or_else(|| "本机 Harness 地址缺少主机名。".to_owned())?;
    // 通过 Tauri 2 内置 `WebviewWindow::set_cookie` 写入 WKHTTPCookieStore，支持 HttpOnly 凭据且不受跨源限制。
    // 特别注意（wry 0.55.1 已知坑）：严禁显式调用 `.secure(false)`！
    // wry 0.55.1 会把 `Some(false)` 序列化成 `NSHTTPCookieSecure = "FALSE"` 放进属性字典，
    // 而 Apple Foundation 只要检测到 `NSHTTPCookieSecure` 键存在（无论字符串值是什么）就会将该 Cookie 视为
    // 仅 HTTPS 发送，导致 `http://127.0.0.1` 本机工作区请求永远不携带授权 Cookie。
    // 保持 `secure` 未设置（`None`）才不会写入 `NSHTTPCookieSecure`。
    let cookie = Cookie::build(("elves_desktop", identity.cookie.as_str()))
        .domain(host)
        .path("/")
        .http_only(true)
        .same_site(SameSite::Strict)
        .build();
    window
        .set_cookie(cookie)
        .map_err(|error| format!("注入本机工作区授权 Cookie 失败：{error}"))
}

async fn check_desktop_cookie_on_main_thread(
    app: &tauri::AppHandle,
    window_label: &str,
    url: &Url,
    host: &str,
    expected_value: &str,
) -> Result<bool, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let main_app = app.clone();
    let main_label = window_label.to_owned();
    let main_url = url.clone();
    let main_host = host.to_owned();
    let main_expected = expected_value.to_owned();
    app.run_on_main_thread(move || {
        let result = (|| {
            let Some(window) = main_app.get_webview_window(&main_label) else {
                return Err("目标窗口已关闭。".to_owned());
            };
            if let Ok(scoped) = window.cookies_for_url(main_url.clone())
                && has_matching_desktop_cookie(&scoped, &main_host, &main_expected)
            {
                return Ok(true);
            }
            // wry 0.55.1 的 WKWebView `cookies_for_url` 用 `cookie.domain() == url.domain()` 过滤，
            // 而 `url::Url::domain()` 对 `127.0.0.1` 等 IPv4 返回 `None`，会误过滤全部本机 Cookie；
            // 因此在 `cookies_for_url` 未命中时回退读取 `window.cookies()` 按 `host` 与 `value` 核验。
            let all = window
                .cookies()
                .map_err(|error| format!("读取本机工作区授权 Cookie 失败：{error}"))?;
            Ok(has_matching_desktop_cookie(
                &all,
                &main_host,
                &main_expected,
            ))
        })();
        let _ = sender.send(result);
    })
    .map_err(|error| format!("调度主线程核验本机工作区授权 Cookie 失败：{error}"))?;
    receiver
        .await
        .unwrap_or_else(|_| Err("本机工作区授权 Cookie 核验已被中断。".to_owned()))
}

/// 写入本机工作区授权 Cookie 后，通过 `run_on_main_thread` + `oneshot` 排在
/// `WebviewMessage::SetCookie` 之后并短超时轮询确认 `elves_desktop` 值已落地，
/// 消除前端拿到 `Ok(())` 立刻重试请求时再次触发 401 的异步竞态。
async fn inject_desktop_cookie_and_wait(
    app: &tauri::AppHandle,
    window_label: &str,
    identity: &DesktopIdentity,
) -> Result<(), String> {
    let host = identity
        .url
        .host_str()
        .ok_or_else(|| "本机 Harness 地址缺少主机名。".to_owned())?;
    let window = app
        .get_webview_window(window_label)
        .ok_or_else(|| "目标窗口不可用。".to_owned())?;
    inject_desktop_cookie(&window, identity)?;
    for attempt in 0..COOKIE_VERIFY_MAX_ATTEMPTS {
        if check_desktop_cookie_on_main_thread(
            app,
            window_label,
            &identity.url,
            host,
            &identity.cookie,
        )
        .await?
        {
            return Ok(());
        }
        if attempt + 1 < COOKIE_VERIFY_MAX_ATTEMPTS {
            tokio::time::sleep(COOKIE_VERIFY_INTERVAL).await;
        }
    }
    Err("等待本机工作区授权 Cookie 生效超时，请重试。".into())
}

async fn ensure_cache_gateway_for_upstream(state: &MacClientState, upstream_url: &Url) -> Url {
    state.cache.enable();
    if let Err(error) = state.cache.prepare(upstream_url, true).await {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "macos.cache.prepare_failed",
            json!({ "error": error.to_string() }),
        );
    }
    if let Ok(mut upstream_guard) = state.upstream_home.lock() {
        *upstream_guard = Some(upstream_url.clone());
    }
    let mut gateway_guard = state.cache_gateway.lock().await;
    if let Some(existing) = gateway_guard.as_ref()
        && existing.upstream_home().origin() == upstream_url.origin()
    {
        return existing.gateway_home().clone();
    }
    match MacCacheGateway::start(upstream_url.clone(), state.cache.clone()).await {
        Ok(gateway) => {
            let gateway_url = gateway.gateway_home().clone();
            *gateway_guard = Some(gateway);
            gateway_url
        }
        Err(error) => {
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "macos.cache.gateway_start_failed",
                json!({ "error": error.to_string() }),
            );
            upstream_url.clone()
        }
    }
}

async fn authorize_local_workspace(app: &tauri::AppHandle) -> Result<DesktopIdentity, String> {
    let state = app.state::<Arc<MacClientState>>();
    let mut guard = state.identity.lock().await;
    if state.exiting.load(Ordering::Acquire) {
        return Err("Elves 正在退出。".into());
    }

    // 直接启动并引导本机 Harness（127.0.0.1:45223），不触碰远程会话开关与远程配对逻辑。
    let value = elves_harness::service_admin_request("desktopBootstrap", json!({})).await;
    let raw_url = value["url"]
        .as_str()
        .ok_or_else(|| admin_response_message(&value, "Harness 本机入口尚未就绪"))?;
    let upstream_url = Url::parse(raw_url).map_err(|error| error.to_string())?;
    if upstream_url.scheme() != "http"
        || upstream_url.host_str() != Some("127.0.0.1")
        || upstream_url.path() != "/"
    {
        return Err("Harness 返回了无效的本机入口地址。".into());
    }
    let proof = value["proof"].as_str().ok_or("Harness 本机启动证明缺失")?;
    let client = local_http_client()?;

    if let Some(current) = guard
        .as_ref()
        .filter(|item| item.upstream_url.origin() == upstream_url.origin())
    {
        let check = client
            .get(
                upstream_url
                    .join("api/session")
                    .map_err(|error| error.to_string())?,
            )
            .header(
                reqwest::header::COOKIE,
                format!("elves_desktop={}", current.cookie),
            )
            .send()
            .await;
        if let Ok(resp) = check
            && resp.status().is_success()
            && let Ok(body) = resp.json::<Value>().await
            && let Some(device_id) = extract_device_id(&body)
        {
            let effective_url = ensure_cache_gateway_for_upstream(&state, &upstream_url).await;
            let refreshed = DesktopIdentity {
                url: effective_url,
                upstream_url,
                cookie: current.cookie.clone(),
                device_id,
            };
            if let Ok(mut origin_guard) = state.active_origin.lock() {
                *origin_guard = Some(refreshed.url.origin());
            }
            *guard = Some(refreshed.clone());
            return Ok(refreshed);
        }
    }

    let response = client
        .post(
            upstream_url
                .join("api/connect")
                .map_err(|error| error.to_string())?,
        )
        .header("Origin", upstream_url.origin().ascii_serialization())
        .json(&json!({ "localProof": proof }))
        .send()
        .await
        .map_err(|error| format!("无法连接本机 Harness：{error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "本机 Harness 授权失败（HTTP {}）。",
            response.status()
        ));
    }
    let cookie = extract_desktop_cookie(response.headers())
        .ok_or_else(|| "本机 Harness 未返回授权 Cookie。".to_owned())?;
    let body = response
        .json::<Value>()
        .await
        .map_err(|_| "本机 Harness 授权回执无效。".to_owned())?;
    let device_id =
        extract_device_id(&body).ok_or_else(|| "本机 Harness 设备标识缺失。".to_owned())?;
    let effective_url = ensure_cache_gateway_for_upstream(&state, &upstream_url).await;
    let identity = DesktopIdentity {
        url: effective_url,
        upstream_url,
        cookie,
        device_id,
    };
    if let Ok(mut origin_guard) = state.active_origin.lock() {
        *origin_guard = Some(identity.url.origin());
    }
    *guard = Some(identity.clone());
    Ok(identity)
}

fn navigate_main_to_workspace(
    app: &tauri::AppHandle,
    identity: &DesktopIdentity,
) -> Result<(), String> {
    let window = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "主窗口不可用。".to_owned())?;
    inject_desktop_cookie(&window, identity)?;
    let mut target = identity.url.clone();
    target.set_fragment(None);
    window
        .navigate(target)
        .map_err(|error| format!("导航至本机工作区失败：{error}"))
}

fn show_startup_page_if_needed(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let on_startup = window
        .url()
        .is_ok_and(|current| settings::is_startup_page(&current));
    if !on_startup && let Ok(startup_url) = Url::parse(STARTUP_PAGE_URL) {
        let _ = window.navigate(startup_url);
    }
}

fn record_bootstrap_failure(app: &tauri::AppHandle, state: &MacClientState, error: String) {
    if let Ok(mut startup) = state.startup.lock() {
        *startup = StartupInfo::failed(error);
    }
    if !state.exiting.load(Ordering::Acquire) {
        show_startup_page_if_needed(app);
    }
}

fn start_local_bootstrap(app: tauri::AppHandle) {
    let state = app.state::<Arc<MacClientState>>().inner().clone();
    if state.bootstrap_in_flight.swap(true, Ordering::AcqRel) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _guard = BootstrapInFlightGuard {
            state: state.clone(),
        };
        if let Ok(mut startup) = state.startup.lock() {
            *startup = StartupInfo::starting();
        }
        match authorize_local_workspace(&app).await {
            Ok(identity) => {
                if let Err(error) = navigate_main_to_workspace(&app, &identity) {
                    record_bootstrap_failure(&app, &state, error);
                } else if let Ok(mut startup) = state.startup.lock() {
                    *startup = StartupInfo::ready();
                }
            }
            Err(error) => record_bootstrap_failure(&app, &state, error),
        }
    });
}

fn start_local_proxy_supervisor_if_applicable() {
    #[cfg(not(feature = "debug-edition"))]
    if let Ok(executable) = std::env::current_exe() {
        tauri::async_runtime::spawn(async move {
            let _ = elves_core::local_proxy_service::ensure_service_process(&executable).await;
            // `spawn_supervisor` 内部自行启动后台守护 OS 线程，无需再用 `pending().await` 永久占用 Tokio 任务。
            let _ = elves_core::local_proxy_service::spawn_supervisor(executable);
        });
    }
}

fn show_and_focus_main(app: &tauri::AppHandle) {
    // 先解除 macOS `Cmd+H` 应用级隐藏（NSApplication.unhide），否则单窗 `show`/`set_focus` 无法把窗口带回前台。
    let _ = app.show();
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn collect_existing_window_positions(
    app: &tauri::AppHandle,
    exclude_label: &str,
) -> Vec<(i32, i32)> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, window)| {
            label != exclude_label
                && is_trusted_window_label(label)
                && window.is_visible().unwrap_or(false)
        })
        .filter_map(|(_, window)| window.outer_position().ok())
        .map(|pos| (pos.x, pos.y))
        .collect()
}

fn target_independent_slot_state(settings: &Settings, kind: IndependentWindowKind) -> WindowState {
    let saved = match kind {
        IndependentWindowKind::Session => settings.session_window.as_ref(),
        IndependentWindowKind::Preview => settings.preview_window.as_ref(),
    };
    match saved {
        Some(state) => state.clone(),
        None => WindowState::with_default_size(
            settings
                .window
                .width
                .max(WindowBoundsConstraints::ELVES_CLIENT.min_width),
            settings
                .window
                .height
                .max(WindowBoundsConstraints::ELVES_CLIENT.min_height),
        ),
    }
}

fn sample_independent_slot(
    settings: &mut Settings,
    kind: IndependentWindowKind,
    window: &tauri::WebviewWindow,
) {
    // 先读取 main window 尺寸（Copy 值）再可变借用 session_window / preview_window，消除 E0502 同时借用冲突。
    let width = settings
        .window
        .width
        .max(WindowBoundsConstraints::ELVES_CLIENT.min_width);
    let height = settings
        .window
        .height
        .max(WindowBoundsConstraints::ELVES_CLIENT.min_height);
    let slot = match kind {
        IndependentWindowKind::Session => settings
            .session_window
            .get_or_insert_with(|| WindowState::with_default_size(width, height)),
        IndependentWindowKind::Preview => settings
            .preview_window
            .get_or_insert_with(|| WindowState::with_default_size(width, height)),
    };
    sample_native_window(
        &MacWindowAdapter(window),
        slot,
        WindowBoundsConstraints::ELVES_CLIENT,
    );
}

fn remember_window_geometry_for_label(app: &tauri::AppHandle, label: &str, persist: bool) {
    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    let state = app.state::<Arc<MacClientState>>();
    let kind = if label == MAIN_WINDOW_LABEL {
        None
    } else {
        state
            .window_metas
            .lock()
            .ok()
            .and_then(|metas| metas.get(label).map(|meta| meta.kind))
    };
    let snapshot = {
        let Ok(mut settings_guard) = state.settings.lock() else {
            return;
        };
        match kind {
            None => {
                sample_native_window(
                    &MacWindowAdapter(&window),
                    &mut settings_guard.window,
                    WindowBoundsConstraints::ELVES_CLIENT,
                );
            }
            Some(window_kind) => sample_independent_slot(&mut settings_guard, window_kind, &window),
        }
        persist.then(|| settings_guard.clone())
    };
    if let Some(to_save) = snapshot {
        let _ = settings::save(&state.settings_path, &to_save);
    }
}

fn persist_all_window_states(app: &tauri::AppHandle) {
    let state = app.state::<Arc<MacClientState>>();
    let latest_by_kind = |target_kind: IndependentWindowKind| -> Option<String> {
        state.window_metas.lock().ok().and_then(|metas| {
            metas
                .iter()
                .filter(|(_, meta)| meta.kind == target_kind)
                .max_by_key(|(_, meta)| meta.focus_seq)
                .map(|(label, _)| label.clone())
        })
    };
    let latest_session = latest_by_kind(IndependentWindowKind::Session);
    let latest_preview = latest_by_kind(IndependentWindowKind::Preview);
    let snapshot = {
        let Ok(mut settings_guard) = state.settings.lock() else {
            return;
        };
        if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            sample_native_window(
                &MacWindowAdapter(&main_window),
                &mut settings_guard.window,
                WindowBoundsConstraints::ELVES_CLIENT,
            );
        }
        if let Some(label) = latest_session
            && let Some(window) = app.get_webview_window(&label)
        {
            sample_independent_slot(&mut settings_guard, IndependentWindowKind::Session, &window);
        }
        if let Some(label) = latest_preview
            && let Some(window) = app.get_webview_window(&label)
        {
            sample_independent_slot(&mut settings_guard, IndependentWindowKind::Preview, &window);
        }
        settings_guard.clone()
    };
    let _ = settings::save(&state.settings_path, &snapshot);
}

fn reload_focused_or_main_window(app: &tauri::AppHandle, refresh_cache: bool) {
    let state = app.state::<Arc<MacClientState>>().inner().clone();
    let target_label = app
        .webview_windows()
        .into_iter()
        .find(|(label, window)| {
            is_trusted_window_label(label) && window.is_focused().unwrap_or(false)
        })
        .map(|(label, _)| label)
        .unwrap_or_else(|| MAIN_WINDOW_LABEL.to_owned());

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let upstream = state
            .upstream_home
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        if let Some(upstream_url) = upstream {
            if refresh_cache {
                let _ = state.cache.refresh(&upstream_url).await;
            }
            begin_window_navigation(&state, &target_label);
            let reload_handle = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                if let Some(window) = reload_handle.get_webview_window(&target_label) {
                    let _ = window.reload();
                }
            });
        } else {
            start_local_bootstrap(handle);
        }
    });
}

/// 在 macOS 主线程以非阻塞 `NSAlert` Sheet（无可见主窗时回退标准弹窗）告知用户错误原因，
/// 对齐 Windows `desktop.rs` `native_message` 的错误反馈，避免静默吞错。
fn show_macos_error_alert(
    app: &tauri::AppHandle,
    title: impl Into<String>,
    detail: impl Into<String>,
) {
    let title = title.into();
    let detail = detail.into();
    let main_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        use block2::RcBlock;
        use objc2::MainThreadMarker;
        use objc2::rc::Retained;
        use objc2_app_kit::{NSAlert, NSAlertStyle, NSModalResponse, NSWindow};
        use objc2_foundation::NSString;

        let state = main_app.state::<Arc<MacClientState>>();
        if state.exiting.load(Ordering::Acquire) {
            return;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let alert = NSAlert::new(mtm);
        alert.setAlertStyle(NSAlertStyle::Warning);
        let ns_title = NSString::from_str(&title);
        let ns_detail = NSString::from_str(&detail);
        alert.setMessageText(&ns_title);
        alert.setInformativeText(&ns_detail);

        let parent_window = main_app
            .get_webview_window(MAIN_WINDOW_LABEL)
            .filter(|win| win.is_visible().unwrap_or(false))
            .and_then(|win| win.ns_window().ok())
            .filter(|ptr| !ptr.is_null());

        if let Some(ptr) = parent_window {
            // SAFETY: 仅在主线程调用，且主窗口在当前同步作用域内保持存活；
            // completion handler 持有 `Retained<NSAlert>` 直到 Sheet 结束由 `take()` 释放，避免提前销毁。
            let ns_window: &NSWindow = unsafe { &*ptr.cast::<NSWindow>() };
            let alert_holder: Mutex<Option<Retained<NSAlert>>> = Mutex::new(Some(alert.clone()));
            let handler: RcBlock<dyn Fn(NSModalResponse)> =
                RcBlock::new(move |_response: NSModalResponse| {
                    if let Ok(mut guard) = alert_holder.lock() {
                        let _ = guard.take();
                    }
                });
            alert.beginSheetModalForWindow_completionHandler(ns_window, Some(&*handler));
        } else {
            let _ = alert.runModal();
        }
    });
}

fn add_folder(app: &tauri::AppHandle) {
    let state = app.state::<Arc<MacClientState>>();
    if state.exiting.load(Ordering::Acquire)
        || state
            .active_origin
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .is_none()
        || state.adding_folder.swap(true, Ordering::AcqRel)
    {
        return;
    }
    show_and_focus_main(app);
    let chooser_app = app.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    if let Err(error) = app.run_on_main_thread(move || {
        let parent_ns_window = chooser_app
            .get_webview_window(MAIN_WINDOW_LABEL)
            .and_then(|window| window.ns_window().ok());
        // SAFETY: 在当前主线程获取存活主窗口的 `NSWindow*` 作为 Sheet 父窗口，不跨线程传递裸指针。
        unsafe {
            crate::local_inputs::picker::choose_with_mode(
                parent_ns_window,
                crate::local_inputs::Mode::Project,
                sender,
            );
        }
    }) {
        state.adding_folder.store(false, Ordering::Release);
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "macos.add_folder.failed",
            json!({ "error": error.to_string() }),
        );
        show_macos_error_alert(
            app,
            "添加文件夹失败",
            format!("无法打开文件夹选择器：{error}"),
        );
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = async {
            let paths = receiver.await?.map_err(anyhow::Error::msg)?;
            let Some(folder) = paths.into_iter().next() else {
                return Ok::<(), anyhow::Error>(());
            };
            let value = elves_harness::service_admin_request(
                "addProjectFolder",
                json!({ "path": folder.to_string_lossy() }),
            )
            .await;
            let id = value["project"]["id"]
                .as_str()
                .ok_or_else(|| {
                    anyhow::anyhow!(admin_response_message(&value, "添加文件夹失败，请重试"))
                })?
                .to_owned();
            if let Ok(mut nav) = app.state::<Arc<MacClientState>>().project_navigation.lock() {
                *nav = Some(ProjectNavigation {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    project_id: id,
                });
            }
            if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = main_window
                    .eval("window.dispatchEvent(new CustomEvent('elves:project-added'));");
            }
            Ok(())
        }
        .await;
        app.state::<Arc<MacClientState>>()
            .adding_folder
            .store(false, Ordering::Release);
        if let Err(error) = result {
            let detail = format!("{error:#}");
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "macos.add_folder.failed",
                json!({ "error": detail }),
            );
            show_macos_error_alert(&app, "添加文件夹失败", detail);
        }
    });
}

fn quit_macos_app(app: &tauri::AppHandle) {
    let state = app.state::<Arc<MacClientState>>();
    if state.exiting.swap(true, Ordering::AcqRel) {
        return;
    }
    persist_all_window_states(app);
    let handle = app.clone();
    let exit_state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        if let Some(gateway) = exit_state.cache_gateway.lock().await.take() {
            gateway.stop();
        }
        if elves_harness::owns_service() {
            let stopped_cleanly = elves_harness::prepare_service_shutdown("client_exit")
                .await
                .is_ok();
            if !stopped_cleanly && elves_harness::owns_service() {
                let _ =
                    tokio::task::spawn_blocking(elves_harness::stop_owned_unix_service_fallback)
                        .await;
            }
        }
        exit_state.shutdown_ready.store(true, Ordering::Release);
        handle.exit(0);
    });
}

fn build_macos_menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let app_submenu = Submenu::new(app, TITLE, true)?;
    // 对齐 Windows 自定义双栏关于窗口（展示程序版本、构建号与内嵌资源版本），替代无资源版本的系统默认 NSAboutPanel。
    app_submenu.append(&MenuItem::with_id(
        app,
        MENU_ABOUT_ID,
        format!("关于 {TITLE}"),
        true,
        None::<&str>,
    )?)?;
    app_submenu.append(&MenuItem::with_id(
        app,
        MENU_CHECK_UPDATES_ID,
        "检查更新...",
        true,
        None::<&str>,
    )?)?;
    app_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    app_submenu.append(&MenuItem::with_id(
        app,
        MENU_MANAGER_ID,
        "打开代理管理器",
        true,
        None::<&str>,
    )?)?;
    app_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    app_submenu.append(&PredefinedMenuItem::hide(
        app,
        Some(&format!("隐藏 {TITLE}")),
    )?)?;
    app_submenu.append(&PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?)?;
    app_submenu.append(&PredefinedMenuItem::show_all(app, Some("全部显示"))?)?;
    app_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    app_submenu.append(&MenuItem::with_id(
        app,
        MENU_QUIT_ID,
        format!("退出 {TITLE}"),
        true,
        Some("CmdOrCtrl+Q"),
    )?)?;

    // 文件菜单对齐 Windows 原生菜单「打开文件夹」与 `Cmd+W` 关闭窗口。
    let file_submenu = Submenu::new(app, "文件", true)?;
    file_submenu.append(&MenuItem::with_id(
        app,
        MENU_ADD_FOLDER_ID,
        "打开文件夹...",
        true,
        Some("CmdOrCtrl+O"),
    )?)?;
    file_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    file_submenu.append(&PredefinedMenuItem::close_window(app, Some("关闭窗口"))?)?;

    // 标准 macOS 编辑菜单是 WKWebView 内 ⌘C / ⌘V / ⌘X / ⌘Z / ⌘⇧Z / ⌘A 快捷键正常工作的必需条件。
    let edit_submenu = Submenu::new(app, "编辑", true)?;
    edit_submenu.append(&PredefinedMenuItem::undo(app, Some("撤销"))?)?;
    edit_submenu.append(&PredefinedMenuItem::redo(app, Some("重做"))?)?;
    edit_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    edit_submenu.append(&PredefinedMenuItem::cut(app, Some("剪切"))?)?;
    edit_submenu.append(&PredefinedMenuItem::copy(app, Some("拷贝"))?)?;
    edit_submenu.append(&PredefinedMenuItem::paste(app, Some("粘贴"))?)?;
    edit_submenu.append(&PredefinedMenuItem::select_all(app, Some("全选"))?)?;

    let view_submenu = Submenu::new(app, "显示", true)?;
    view_submenu.append(&MenuItem::with_id(
        app,
        MENU_RELOAD_ID,
        "重新加载",
        true,
        Some("CmdOrCtrl+R"),
    )?)?;
    view_submenu.append(&MenuItem::with_id(
        app,
        MENU_HARD_RELOAD_ID,
        "强制重新加载",
        true,
        Some("CmdOrCtrl+Shift+R"),
    )?)?;
    view_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    view_submenu.append(&PredefinedMenuItem::fullscreen(app, Some("切换全屏"))?)?;

    let window_submenu = Submenu::new(app, "窗口", true)?;
    window_submenu.append(&PredefinedMenuItem::minimize(app, Some("最小化"))?)?;
    window_submenu.append(&PredefinedMenuItem::maximize(app, Some("缩放"))?)?;
    window_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    window_submenu.append(&PredefinedMenuItem::bring_all_to_front(
        app,
        Some("前置全部窗口"),
    )?)?;

    Menu::with_items(
        app,
        &[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
        ],
    )
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let entries: [(&str, String); 6] = [
        (MENU_SHOW_ID, format!("显示 {TITLE}")),
        (MENU_ADD_FOLDER_ID, "打开文件夹...".to_owned()),
        (MENU_MANAGER_ID, "打开代理管理器".to_owned()),
        (MENU_CHECK_UPDATES_ID, "检查更新...".to_owned()),
        (MENU_RELOAD_ID, "重新加载工作区".to_owned()),
        (MENU_QUIT_ID, format!("退出 {TITLE}")),
    ];
    let tray_menu = Menu::new(app)?;
    for (id, label) in entries {
        tray_menu.append(&MenuItem::with_id(app, id, label, true, None::<&str>)?)?;
    }

    // 菜单事件统一收口到全局 `app.on_menu_event`，避免在此重复注册 `on_menu_event` 导致菜单点击被触发两次。
    // 使用 44×44（22pt @2x）分层单色蝶翼模板图标，避免把 256×256 全彩应用图标直接当成 template 染成实心色块。
    let tray_icon = tauri::image::Image::new_owned(
        elves_core::macos_env::macos_tray_template_rgba_44(),
        elves_core::macos_env::MACOS_TRAY_TEMPLATE_SIZE,
        elves_core::macos_env::MACOS_TRAY_TEMPLATE_SIZE,
    );
    TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(TITLE)
        .menu(&tray_menu)
        .icon(tray_icon)
        .icon_as_template(true)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|icon, event| {
            let is_left_click = matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            );
            if is_left_click {
                show_and_focus_main(icon.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn current_macos_about_dark(app: &tauri::AppHandle, state: &MacClientState) -> bool {
    if let Ok(themes) = state.window_themes.lock()
        && let Some(entry) = themes.get(MAIN_WINDOW_LABEL)
    {
        return entry.theme.dark;
    }
    app.get_webview_window(MAIN_WINDOW_LABEL)
        .and_then(|win| win.theme().ok())
        .map(|theme| matches!(theme, Theme::Dark))
        .unwrap_or_else(|| current_system_theme(state) == "dark")
}

fn open_macos_about_window(app: &tauri::AppHandle) {
    let main_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = main_app.state::<Arc<MacClientState>>();
        if state.exiting.load(Ordering::Acquire) {
            return;
        }
        let dark = current_macos_about_dark(&main_app, &state);
        let theme_name = if dark { "dark" } else { "light" };
        let appearance_theme = AppBarAppearance::new(dark).theme;
        if let Some(existing) = main_app.get_webview_window(ABOUT_WINDOW_LABEL) {
            apply_macos_window_appearance(&existing, &appearance_theme);
            let _ = existing.eval(format!("window.__elvesPrepareAbout?.({theme_name:?});"));
            let _ = existing.center();
            let _ = existing.show();
            let _ = existing.set_focus();
            return;
        }

        let mut parsed = Url::parse("tauri://localhost/about.html").expect("valid about url");
        let base_version = crate::updates::format_version_with_build(
            env!("CARGO_PKG_VERSION"),
            crate::updates::current_build_number(),
        );
        let display_version = if elves_core::paths::is_debug_edition() {
            format!("{base_version}-debug")
        } else {
            base_version
        };
        let platform_label = match std::env::consts::ARCH {
            "aarch64" => "macOS arm64",
            "x86_64" => "macOS x64",
            other => other,
        };
        parsed
            .query_pairs_mut()
            .append_pair("version", &display_version)
            .append_pair(
                "resourceRevision",
                &elves_assets::resource_revision().to_string(),
            )
            .append_pair("theme", theme_name)
            .append_pair("platform", platform_label);
        let app_rel = match parsed.query() {
            Some(query) => format!("about.html?{query}"),
            None => "about.html".to_owned(),
        };
        let [r, g, b] = appearance_theme.background;
        let Ok(window) = WebviewWindowBuilder::new(
            &main_app,
            ABOUT_WINDOW_LABEL,
            WebviewUrl::App(app_rel.into()),
        )
        .title(format!("关于 {TITLE}"))
        .inner_size(512.0, 288.0)
        .background_color(Color(r, g, b, 255))
        .resizable(false)
        .minimizable(false)
        .maximizable(false)
        .center()
        .visible(false)
        // 屏蔽 WKWebView 原生右键“重新加载”菜单，保持自定义关于窗口与 Windows 端一致。
        .initialization_script(
            "window.addEventListener('contextmenu', event => event.preventDefault());",
        )
        .on_navigation(|url| {
            let is_local = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                || matches!(url.host_str(), Some("tauri.localhost"));
            if is_local {
                return true;
            }
            open_external_url(url.clone());
            false
        })
        .build() else {
            return;
        };
        apply_macos_window_appearance(&window, &appearance_theme);
        let close_window = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app_handle = close_window.app_handle();
                let exiting = app_handle
                    .state::<Arc<MacClientState>>()
                    .exiting
                    .load(Ordering::Acquire);
                if !exiting {
                    api.prevent_close();
                    let _ = close_window.hide();
                }
            }
        });
        let _ = window.show();
        let _ = window.set_focus();
    });
}

fn trigger_macos_manual_update_check(app: &tauri::AppHandle) {
    show_and_focus_main(app);
    let coordinator = app.state::<Arc<MacClientState>>().desktop_updates.clone();
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = desktop_updates::run_check(app_handle, MAIN_WINDOW_LABEL, coordinator, true).await;
    });
}

fn attach_shared_window_bridges<'a>(
    builder: WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>,
    app: &tauri::AppHandle,
    window_label: &str,
    main: bool,
    initial_system_theme: &'static str,
) -> WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle> {
    let initial_theme_script = initial_system_theme_script(initial_system_theme);
    let nav_app = app.clone();
    let nav_label = window_label.to_owned();
    let page_load_app = app.clone();
    let mut builder = builder
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        // 用户要求编辑框接收图片、文件和目录拖入；禁用窗口级拦截保留 HTML 原生拖放。
        .disable_drag_drop_handler()
        // 全 frame（含同源子 iframe）注入 CACHE_BOOTSTRAP，严守 resource_cache.rs 安全不变量，
        // 禁用远程 PWA Service Worker 并向顶层暴露原生资源缓存标记（对齐 Windows desktop.rs:3001）。
        .initialization_script_for_all_frames(CACHE_BOOTSTRAP)
        .initialization_script(MACOS_PLATFORM_INIT_SCRIPT)
        .initialization_script(initial_theme_script)
        .initialization_script(include_str!("../../web/theme-bridge.js"))
        .initialization_script(include_str!("../../web/local-inputs-bridge.js"))
        .initialization_script(include_str!("../../web/diagnostics-bridge.js"))
        .on_navigation(move |url| {
            let state = nav_app.state::<Arc<MacClientState>>();
            match decide_navigation(&state, main, url) {
                NavigationDecision::AllowStartupOrBlank => true,
                NavigationDecision::AllowIsolatedPreview => {
                    // 隔离 HTML 预览子 iframe 直接放行，不触发主缓存快照切换，也不外跳外部浏览器。
                    true
                }
                NavigationDecision::AllowWorkspace => {
                    begin_window_navigation(&state, &nav_label);
                    true
                }
                NavigationDecision::DenyWithoutExternal => false,
                NavigationDecision::OpenExternalAndDeny => {
                    open_external_url(url.clone());
                    false
                }
            }
        })
        .on_new_window(|url, _| {
            open_external_url(url);
            NewWindowResponse::Deny
        })
        .on_page_load(move |window, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let state = page_load_app.state::<Arc<MacClientState>>();
                let theme = window
                    .theme()
                    .map(system_theme_name)
                    .unwrap_or_else(|_| current_system_theme(&state));
                if let Ok(mut guard) = state.system_theme.lock() {
                    *guard = theme;
                }
                push_system_theme(&window, theme);
            }
        });
    if main {
        // 仅主窗口注入未读角标桥；多窗口共享未读状态，不能累加重复上报。
        builder = builder.initialization_script(include_str!("../../web/unread-bridge.js"));
    } else {
        builder = builder.on_document_title_changed(|window, title| {
            if let Some(cleaned) = window_title_from_document(&title) {
                let _ = window.set_title(&cleaned);
            }
        });
    }
    builder
}

fn create_session_webview_window_on_main_thread(
    app: &tauri::AppHandle,
    label: &str,
    kind: IndependentWindowKind,
    initial_theme: &'static str,
) -> Result<(), String> {
    let state = app.state::<Arc<MacClientState>>();
    let restore_state = state
        .settings
        .lock()
        .map(|guard| target_independent_slot_state(&guard, kind))
        .unwrap_or_default();
    let existing_positions = collect_existing_window_positions(app, label);
    let blank = Url::parse("about:blank").expect("valid blank URL");
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(blank))
        .title(TITLE)
        .inner_size(
            restore_state
                .width
                .max(WindowBoundsConstraints::ELVES_CLIENT.min_width),
            restore_state
                .height
                .max(WindowBoundsConstraints::ELVES_CLIENT.min_height),
        )
        .min_inner_size(
            WindowBoundsConstraints::ELVES_CLIENT.min_width,
            WindowBoundsConstraints::ELVES_CLIENT.min_height,
        )
        .visible(false);
    let window = attach_shared_window_bridges(builder, app, label, false, initial_theme)
        .build()
        .map_err(|error| format!("创建独立会话窗口失败：{error}"))?;
    register_independent_window_cache(&state, label);
    let initial_appearance = AppBarAppearance::new(initial_theme == "dark").theme;
    apply_macos_window_appearance(&window, &initial_appearance);
    let _ = apply_restored_window_geometry(
        &MacWindowAdapter(&window),
        &restore_state,
        &existing_positions,
        WindowBoundsConstraints::ELVES_CLIENT,
    );
    let focus_seq = state.focus_sequence.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut metas) = state.window_metas.lock() {
        metas.insert(label.to_owned(), IndependentWindowMeta { kind, focus_seq });
    }
    let event_app = app.clone();
    let event_label = label.to_owned();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(true) => {
            let state = event_app.state::<Arc<MacClientState>>();
            let seq = state.focus_sequence.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut metas) = state.window_metas.lock()
                && let Some(meta) = metas.get_mut(&event_label)
            {
                meta.focus_seq = seq;
            }
        }
        WindowEvent::Resized(_)
        | WindowEvent::Moved(_)
        | WindowEvent::ScaleFactorChanged { .. } => {
            remember_window_geometry_for_label(&event_app, &event_label, false);
        }
        WindowEvent::CloseRequested { .. } => {
            remember_window_geometry_for_label(&event_app, &event_label, true);
        }
        WindowEvent::ThemeChanged(theme) => {
            handle_window_theme_changed(&event_app, &event_label, *theme);
        }
        WindowEvent::Destroyed => {
            let state = event_app.state::<Arc<MacClientState>>();
            if let Ok(mut labels) = state.session_window_labels.lock() {
                labels.retain(|_, value| value != &event_label);
            }
            if let Ok(mut metas) = state.window_metas.lock() {
                metas.remove(&event_label);
            }
            if let Ok(mut themes) = state.window_themes.lock() {
                themes.remove(&event_label);
            }
            unregister_independent_window_cache(&state, &event_label);
        }
        _ => {}
    });
    Ok(())
}

// ============================================================================
// 桌面前端 Tauri 命令桥（与 build.rs DESKTOP_TAURI_COMMANDS 严格一一对应）
// ============================================================================

#[tauri::command]
fn client_startup_state(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
) -> Result<StartupInfo, String> {
    ensure_startup_page_caller(&webview)?;
    Ok(state
        .startup
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_else(|_| StartupInfo::starting()))
}

#[tauri::command]
fn client_retry_startup(
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<StartupInfo, String> {
    ensure_startup_page_caller(&webview)?;
    start_local_bootstrap(app);
    Ok(StartupInfo::starting())
}

#[tauri::command]
async fn client_recover_authentication(
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let source = {
        let state = app.state::<Arc<MacClientState>>();
        ensure_workspace_caller(&webview, &state, false, false)?
    };
    if source.path() != "/" {
        return Err("只有 Elves 本机会话工作区可以恢复本机授权。".into());
    }
    let identity = authorize_local_workspace(&app).await?;
    let caller_label = webview.label().to_owned();
    // 当前窗口仍处于同一本机 Harness Origin 时仅刷新 WKHTTPCookieStore 并确认生效，不强刷整页，保留用户输入草稿。
    if source.origin() != identity.url.origin() {
        if app.get_webview_window(&caller_label).is_some() {
            let _ = inject_desktop_cookie_and_wait(&app, &caller_label, &identity).await;
        }
        navigate_main_to_workspace(&app, &identity)?;
        return Err("本机服务地址已更新，请在 Elves 主窗口继续。".into());
    }
    inject_desktop_cookie_and_wait(&app, &caller_label, &identity).await?;
    if caller_label != MAIN_WINDOW_LABEL && app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        let _ = inject_desktop_cookie_and_wait(&app, MAIN_WINDOW_LABEL, &identity).await;
    }
    Ok(())
}

#[tauri::command]
fn client_titlebar_theme(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<MacClientState>>,
    theme: TitlebarTheme,
) -> Result<(), String> {
    ensure_workspace_caller(&webview, &state, false, true)?;
    let label = webview.label().to_owned();
    let version = state.theme_sequence.fetch_add(1, Ordering::SeqCst) + 1;
    let applied = {
        let Ok(mut themes) = state.window_themes.lock() else {
            return Ok(());
        };
        let entry = themes
            .entry(label.clone())
            .or_insert_with(|| AppBarAppearance::new(theme.dark));
        entry.apply(ThemeSnapshot {
            version,
            theme: theme.clone(),
        })
    };
    if !applied {
        return Ok(());
    }
    let main_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = main_app.get_webview_window(&label) {
            apply_macos_window_appearance(&window, &theme);
        }
    });
    Ok(())
}

#[tauri::command]
fn client_unread_badge(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<MacClientState>>,
    count: Option<u32>,
) -> Result<(), String> {
    ensure_workspace_caller(&webview, &state, true, false)?;
    let normalized = count.unwrap_or(0);
    if let Ok(mut current) = state.unread_badge.lock() {
        if *current == Some(normalized) {
            return Ok(());
        }
        *current = Some(normalized);
    }
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let label = format_dock_badge_label(normalized);
        window
            .set_badge_label(label)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn client_cache_status(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
) -> Result<CacheInfo, String> {
    ensure_workspace_caller(&webview, &state, false, true)?;
    Ok(state.cache.info())
}

#[tauri::command]
async fn client_cache_refresh(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
) -> Result<CacheInfo, String> {
    ensure_workspace_caller(&webview, &state, false, false)?;
    let upstream = state
        .upstream_home
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .ok_or_else(|| "尚未连接本机工作区服务。".to_owned())?;
    state
        .cache
        .refresh(&upstream)
        .await
        .map_err(|_| "网页资源更新检查未完成，仍保留当前可用缓存。".into())
}

#[tauri::command]
async fn client_cache_activity(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
    busy: bool,
) -> Result<(), String> {
    ensure_workspace_caller(&webview, &state, false, true)?;
    set_window_cache_activity(&state, webview.label(), busy);
    Ok(())
}

#[tauri::command]
async fn client_open_session_window(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<MacClientState>>,
    thread_id: Option<String>,
    preview: Option<settings::PreviewWindowTarget>,
) -> Result<(), String> {
    let source = ensure_workspace_caller(&webview, &state, false, false)?;
    let (kind, business_key, target_url) = match (thread_id.as_deref(), preview.as_ref()) {
        (Some(id), None) => {
            let url =
                settings::session_window_url(&source, id).map_err(|error| error.to_string())?;
            (IndependentWindowKind::Session, format!("thread:{id}"), url)
        }
        (None, Some(preview_target)) => {
            let url = settings::preview_window_url(&source, preview_target)
                .map_err(|error| error.to_string())?;
            (
                IndependentWindowKind::Preview,
                format!("preview:{}", url.as_str()),
                url,
            )
        }
        _ => return Err("请选择一个会话或文件预览目标。".into()),
    };

    // 串行化查表、建窗与写表流程，消除并发打开同一会话/预览目标时的 TOCTOU 重复建窗。
    let _create_guard = state.session_window_create_lock.lock().await;
    let identity = state.identity.lock().await.clone();

    let existing_label = state
        .session_window_labels
        .lock()
        .ok()
        .and_then(|labels| labels.get(&business_key).cloned());
    if let Some(label) = existing_label {
        if let Some(existing) = app.get_webview_window(&label) {
            if let Some(ref ident) = identity {
                let _ = inject_desktop_cookie(&existing, ident);
            }
            let _ = app.show();
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            return Ok(());
        }
        remove_session_window_label_if_matches(&state, &business_key, &label);
    }

    let seq = state.window_sequence.fetch_add(1, Ordering::SeqCst);
    let label = format!("{SESSION_WINDOW_PREFIX}{seq}");
    if let Ok(mut labels) = state.session_window_labels.lock() {
        labels.insert(business_key.clone(), label.clone());
    }

    let initial_theme = current_system_theme(&state);
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let main_app = app.clone();
    let main_label = label.clone();
    let dispatch = app.run_on_main_thread(move || {
        let _ = sender.send(create_session_webview_window_on_main_thread(
            &main_app,
            &main_label,
            kind,
            initial_theme,
        ));
    });
    let created = match dispatch {
        Ok(()) => receiver
            .await
            .unwrap_or_else(|_| Err("独立窗口创建已被中断。".into())),
        Err(error) => Err(error.to_string()),
    };
    if let Err(error) = created {
        remove_session_window_label_if_matches(&state, &business_key, &label);
        return Err(error);
    }

    let Some(window) = app.get_webview_window(&label) else {
        remove_session_window_label_if_matches(&state, &business_key, &label);
        return Err("独立会话窗口创建后不可用。".into());
    };
    let setup_result: Result<(), String> = (|| {
        if let Some(ref ident) = identity {
            inject_desktop_cookie(&window, ident)?;
        }
        window
            .navigate(target_url)
            .map_err(|error| format!("导航至独立会话窗口失败：{error}"))?;
        let _ = app.show();
        let _ = window.show();
        let _ = window.set_focus();
        Ok(())
    })();
    if let Err(error) = setup_result {
        remove_session_window_label_if_matches(&state, &business_key, &label);
        unregister_independent_window_cache(&state, &label);
        let _ = window.destroy();
        return Err(error);
    }
    Ok(())
}

fn ensure_trusted_input_source(
    webview: &tauri::Webview,
    state: &MacClientState,
) -> Result<Url, String> {
    let url = ensure_workspace_caller(webview, state, false, false)?;
    if url.path() != "/" {
        return Err("请在当前独立客户端的会话输入区添加文件和文件夹。".into());
    }
    Ok(url)
}

// 用户要求文件/文件夹仅在独立客户端会话输入区开放；发起选择时要求窗口处于前台（is_focused），
// 不接受网页提供任意本机路径，也不向预览页、启动页或后台窗口开放原生文件选择。
fn trusted_input_page(webview: &tauri::Webview, state: &MacClientState) -> Result<Url, String> {
    let url = ensure_trusted_input_source(webview, state)?;
    if !webview.window().is_focused().unwrap_or(false) {
        return Err("请在当前独立客户端的会话输入区添加文件和文件夹。".into());
    }
    Ok(url)
}

fn handle_window_theme_changed(app: &tauri::AppHandle, label: &str, theme: tauri::Theme) {
    let name = system_theme_name(theme);
    let state = app.state::<Arc<MacClientState>>();
    if let Ok(mut guard) = state.system_theme.lock() {
        *guard = name;
    }
    if let Some(win) = app.get_webview_window(label) {
        push_system_theme(&win, name);
    }
}

fn verify_input_source_unchanged(
    webview: &tauri::Webview,
    state: &MacClientState,
    source: &Url,
    require_key_window: bool,
    stale_error: &str,
) -> Result<(), String> {
    if require_key_window {
        trusted_input_page(webview, state)?;
    } else {
        ensure_trusted_input_source(webview, state)?;
    }
    if webview.url().ok().as_ref() != Some(source) {
        return Err(stale_error.to_owned());
    }
    Ok(())
}

async fn resolve_staged_device_id(state: &MacClientState, source: &Url) -> Result<String, String> {
    let guard = state.identity.lock().await;
    match guard.as_ref() {
        Some(identity) if identity.url.origin() == source.origin() => {
            Ok(identity.device_id.clone())
        }
        _ => Err("本机附件授权已变化，请重新添加。".to_owned()),
    }
}

async fn local_input_payload(
    inputs: Vec<crate::local_inputs::CapturedInput>,
    staged: bool,
    clipboard: bool,
    stage_images: bool,
    state: &MacClientState,
    source: &Url,
) -> Result<Value, String> {
    if !staged {
        // 旧缓存仍读取旧格式；新页面显式请求流式回执，不能把大文件放入 IPC JSON。
        let legacy = tokio::task::spawn_blocking(move || crate::local_inputs::read_legacy(inputs))
            .await
            .map_err(|_| "读取附件任务已中断。".to_owned())??;
        return serde_json::to_value(legacy).map_err(|err| err.to_string());
    }
    if inputs.is_empty() {
        return Ok(json!([]));
    }
    let device_id = resolve_staged_device_id(state, source).await?;
    let state_dir = elves_harness::paths::default_app_state_dir();
    tokio::task::spawn_blocking(move || {
        crate::local_inputs::stage(inputs, clipboard, stage_images, &state_dir, &device_id)
    })
    .await
    .map_err(|_| "本机附件暂存任务已中断。".to_owned())?
}

#[tauri::command]
async fn client_choose_inputs(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
    folders: Option<bool>,
    staged: Option<bool>,
) -> Result<Value, String> {
    const STALE_CHOOSE_ERR: &str = "会话页面已变化，请重新选择附件。";
    let source = trusted_input_page(&webview, &state)?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let window = webview.window();
    webview
        .app_handle()
        .run_on_main_thread(move || {
            let parent_ns_window = window.ns_window().ok();
            // SAFETY: `window.ns_window()` 在当前主线程返回存活窗口的 `NSWindow*`（失败时回退 `None`），
            // `picker::choose` 仅在本次主线程调用内将其作为 Sheet 父窗口使用，不跨线程传递或长期持有裸指针。
            unsafe {
                crate::local_inputs::picker::choose(parent_ns_window, folders, sender);
            }
        })
        .map_err(|error| error.to_string())?;
    let paths = receiver.await.map_err(|_| "文件选择已中断。")??;
    // 选窗返回后复核来源（1/3）：macOS Sheet 退场动画尚未结束前 `NSWindow::isKeyWindow()` 仍可能为 false，
    // 因此后续三次复核校验受信任工作区身份、授权 Origin、根路径与 URL 未变，避免退场竞态误拒合法选择。
    verify_input_source_unchanged(&webview, &state, &source, false, STALE_CHOOSE_ERR)?;
    if paths.is_empty() {
        return Ok(json!([]));
    }
    let inputs = tokio::task::spawn_blocking(move || crate::local_inputs::capture(paths))
        .await
        .map_err(|_| "读取附件任务已中断。")??;
    // 读取 `capture` 后复核来源（2/3）
    verify_input_source_unchanged(&webview, &state, &source, false, STALE_CHOOSE_ERR)?;
    let result =
        local_input_payload(inputs, staged == Some(true), false, false, &state, &source).await?;
    // `stage` / 封装 payload 后复核来源（3/3）
    verify_input_source_unchanged(&webview, &state, &source, false, STALE_CHOOSE_ERR)?;
    Ok(result)
}

#[tauri::command]
async fn client_paste_inputs(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
    staged: Option<bool>,
    stage_images: Option<bool>,
) -> Result<Value, String> {
    const STALE_PASTE_ERR: &str = "会话页面已变化，请重新粘贴附件。";
    let source = trusted_input_page(&webview, &state)?;
    // 在 macOS 主线程安全读取 `NSPasteboard::generalPasteboard`，再交阻塞工作线程做磁盘句柄校验与暂存。
    let (sender, receiver) = tokio::sync::oneshot::channel();
    webview
        .app_handle()
        .run_on_main_thread(move || {
            let _ = sender.send(crate::local_inputs::read_clipboard_raw());
        })
        .map_err(|error| error.to_string())?;
    let raw = receiver.await.map_err(|_| "读取剪贴板附件任务已中断。")??;
    // 读取剪贴板后复核来源（1/3）：无原生弹窗焦点竞态，对齐 Windows `desktop.rs` 复核前台焦点。
    verify_input_source_unchanged(&webview, &state, &source, true, STALE_PASTE_ERR)?;
    let inputs =
        tokio::task::spawn_blocking(move || crate::local_inputs::capture_clipboard_raw(raw))
            .await
            .map_err(|_| "读取剪贴板附件任务已中断。")??;
    // `capture` 后复核来源（2/3）
    verify_input_source_unchanged(&webview, &state, &source, true, STALE_PASTE_ERR)?;
    let result = local_input_payload(
        inputs,
        staged == Some(true),
        true,
        stage_images == Some(true),
        &state,
        &source,
    )
    .await?;
    // `stage` / 封装 payload 后复核来源（3/3）
    verify_input_source_unchanged(&webview, &state, &source, true, STALE_PASTE_ERR)?;
    Ok(result)
}

#[tauri::command]
fn client_project_navigation(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
    acknowledge: Option<String>,
) -> Result<Option<ProjectNavigation>, String> {
    // 网页只可读取/确认原生菜单已经登记的项目 ID；不能提供路径、打开选择器或触发项目登记。
    ensure_workspace_caller(&webview, &state, true, false)?;
    let mut pending = state
        .project_navigation
        .lock()
        .map_err(|_| "无法读取待跳转项目状态。".to_owned())?;
    if let Some(request) = acknowledge
        && pending
            .as_ref()
            .is_some_and(|current| current.request_id == request)
    {
        *pending = None;
    }
    Ok(pending.clone())
}

#[tauri::command]
fn client_update_state(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
) -> Result<DesktopUpdateSnapshot, String> {
    ensure_workspace_caller(&webview, &state, true, false)?;
    Ok(state.desktop_updates.snapshot())
}

#[tauri::command]
fn client_update_action(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
    _action: Option<String>,
) -> Result<DesktopUpdateSnapshot, String> {
    ensure_workspace_caller(&webview, &state, true, false)?;
    Ok(desktop_updates::trigger_user_action(
        app,
        MAIN_WINDOW_LABEL,
        state.desktop_updates.clone(),
    ))
}

#[tauri::command]
fn client_update_check(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<MacClientState>>,
) -> Result<DesktopUpdateSnapshot, String> {
    ensure_workspace_caller(&webview, &state, true, false)?;
    let coordinator = state.desktop_updates.clone();
    let current = coordinator.snapshot();
    tauri::async_runtime::spawn(async move {
        let _ = desktop_updates::run_check(app, MAIN_WINDOW_LABEL, coordinator, true).await;
    });
    Ok(current)
}

#[tauri::command]
fn client_close_about(webview: tauri::Webview) -> Result<(), String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    let is_local_about = ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")))
        && url.path() == "/about.html";
    if webview.label() != ABOUT_WINDOW_LABEL || !is_local_about {
        return Err("只有 Elves 内置关于页可以关闭自身。".into());
    }
    webview.window().hide().map_err(|error| error.to_string())
}

/// 启动 Elves macOS 独立桌面壳。
pub fn run() -> anyhow::Result<()> {
    let settings_path = desktop_settings_path();
    let loaded_settings = settings::load(&settings_path).unwrap_or_default();
    let cache = ResourceCache::new(desktop_cache_dir()).context("初始化 macOS 网页资源缓存失败")?;
    let desktop_updates = Arc::new(DesktopUpdateCoordinator::new(desktop_data_dir()));
    let client_state = Arc::new(MacClientState::new(
        settings_path,
        loaded_settings.clone(),
        cache,
        desktop_updates,
        1,
    ));

    let app = tauri::Builder::default()
        .manage(client_state.clone())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // tauri-plugin-single-instance 在 macOS 的 Unix socket 监听线程中回调，统一调度回 AppKit 主线程唤醒窗口。
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                show_and_focus_main(&handle);
            });
        }))
        .invoke_handler(tauri::generate_handler![
            client_startup_state,
            client_retry_startup,
            client_recover_authentication,
            client_titlebar_theme,
            client_unread_badge,
            client_cache_status,
            client_cache_refresh,
            client_cache_activity,
            client_open_session_window,
            client_choose_inputs,
            client_paste_inputs,
            client_project_navigation,
            client_update_state,
            client_update_action,
            client_update_check,
            client_close_about,
        ])
        .setup(move |app| {
            let menu = build_macos_menu(app)?;
            app.set_menu(menu)?;
            app.on_menu_event(|app_handle, event| match event.id().as_ref() {
                MENU_ABOUT_ID => open_macos_about_window(app_handle),
                MENU_CHECK_UPDATES_ID => trigger_macos_manual_update_check(app_handle),
                MENU_SHOW_ID => show_and_focus_main(app_handle),
                MENU_ADD_FOLDER_ID => add_folder(app_handle),
                MENU_MANAGER_ID => open_proxy_manager(),
                MENU_RELOAD_ID => reload_focused_or_main_window(app_handle, false),
                MENU_HARD_RELOAD_ID => reload_focused_or_main_window(app_handle, true),
                MENU_QUIT_ID => quit_macos_app(app_handle),
                _ => {}
            });
            build_tray(app)?;

            let app_handle = app.handle().clone();
            // 先以 `.visible(false)` 建窗并恢复历史几何后再 `.show()`，消除首帧尺寸与坐标跳位闪现。
            let main_builder = WebviewWindowBuilder::new(
                &app_handle,
                MAIN_WINDOW_LABEL,
                WebviewUrl::App("index.html".into()),
            )
            .title(TITLE)
            .inner_size(
                loaded_settings
                    .window
                    .width
                    .max(WindowBoundsConstraints::ELVES_CLIENT.min_width),
                loaded_settings
                    .window
                    .height
                    .max(WindowBoundsConstraints::ELVES_CLIENT.min_height),
            )
            .min_inner_size(
                WindowBoundsConstraints::ELVES_CLIENT.min_width,
                WindowBoundsConstraints::ELVES_CLIENT.min_height,
            )
            .visible(false);
            let main_window = attach_shared_window_bridges(
                main_builder,
                &app_handle,
                MAIN_WINDOW_LABEL,
                true,
                "light",
            )
            .build()
            .context("创建 macOS 主窗口失败")?;

            let detected_theme = main_window
                .theme()
                .map(system_theme_name)
                .unwrap_or("light");
            if let Ok(mut guard) = client_state.system_theme.lock() {
                *guard = detected_theme;
            }
            let initial_appearance = AppBarAppearance::new(detected_theme == "dark").theme;
            apply_macos_window_appearance(&main_window, &initial_appearance);
            push_system_theme(&main_window, detected_theme);

            let _ = apply_restored_window_geometry(
                &MacWindowAdapter(&main_window),
                &loaded_settings.window,
                &[],
                WindowBoundsConstraints::ELVES_CLIENT,
            );
            let _ = main_window.show();
            let _ = main_window.set_focus();
            remember_window_geometry_for_label(&app_handle, MAIN_WINDOW_LABEL, false);

            let event_app = app_handle.clone();
            main_window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    let state = event_app.state::<Arc<MacClientState>>();
                    if !state.exiting.load(Ordering::Acquire) {
                        // 与 Windows 客户端保持一致：点关闭按钮隐藏主窗口保留后台与托盘/Dock，不直接退出。
                        api.prevent_close();
                        persist_all_window_states(&event_app);
                        if let Some(window) = event_app.get_webview_window(MAIN_WINDOW_LABEL) {
                            let _ = window.hide();
                        }
                    }
                }
                // 拖动/缩放期间仅更新内存态几何，严禁在 60/120Hz 事件中同步 `fsync` 写盘导致掉帧。
                WindowEvent::Resized(_)
                | WindowEvent::Moved(_)
                | WindowEvent::ScaleFactorChanged { .. } => {
                    remember_window_geometry_for_label(&event_app, MAIN_WINDOW_LABEL, false);
                }
                WindowEvent::ThemeChanged(theme) => {
                    handle_window_theme_changed(&event_app, MAIN_WINDOW_LABEL, *theme);
                }
                _ => {}
            });

            start_local_proxy_supervisor_if_applicable();
            let client = app_handle.clone();
            tauri::async_runtime::spawn(elves_harness::supervise_desktop_service(move || {
                !client
                    .state::<Arc<MacClientState>>()
                    .exiting
                    .load(Ordering::Acquire)
            }));
            let update_exit_app = app_handle.clone();
            desktop_updates::spawn_background_tasks(
                app_handle.clone(),
                MAIN_WINDOW_LABEL,
                client_state.desktop_updates.clone(),
                move || {
                    update_exit_app
                        .state::<Arc<MacClientState>>()
                        .exiting
                        .load(Ordering::Acquire)
                },
            );
            start_local_bootstrap(app_handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .context("初始化 Elves macOS Tauri 运行时失败")?;

    app.run(|app_handle, event| match event {
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            // 若用户仅保留了独立会话窗/预览窗/关于窗而把主窗口红灯关闭（隐藏）或最小化，
            // AppKit 仍会传入 has_visible_windows=true；此时点击 Dock 图标同样必须恢复主窗口。
            let main_hidden_or_minimized = app_handle
                .get_webview_window(MAIN_WINDOW_LABEL)
                .is_some_and(|window| {
                    !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false)
                });
            if !has_visible_windows || main_hidden_or_minimized {
                show_and_focus_main(app_handle);
            }
        }
        RunEvent::ExitRequested { code, api, .. } => {
            let state = app_handle.state::<Arc<MacClientState>>();
            // 仅当由 `handle.exit(...)` 带退出码触发，或优雅停服已经完成时才放行退出；
            // 停服期间再次按下 Cmd+Q 或点 Dock 退出必须继续拦截，防止强杀正在清理的后台服务。
            if !should_allow_exit(code, state.shutdown_ready.load(Ordering::Acquire)) {
                api.prevent_exit();
                quit_macos_app(app_handle);
            }
        }
        _ => {}
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_desktop_cookie_enforces_token_length_and_characters() {
        let mut ok_headers = reqwest::header::HeaderMap::new();
        ok_headers.insert(
            reqwest::header::SET_COOKIE,
            "elves_desktop=abc123_XYZ; Path=/; HttpOnly; SameSite=Strict"
                .parse()
                .unwrap(),
        );
        assert_eq!(
            extract_desktop_cookie(&ok_headers).as_deref(),
            Some("abc123_XYZ")
        );

        let mut too_long = reqwest::header::HeaderMap::new();
        let over = format!("elves_desktop={}; Path=/", "a".repeat(257));
        too_long.insert(reqwest::header::SET_COOKIE, over.parse().unwrap());
        assert!(extract_desktop_cookie(&too_long).is_none());

        let mut empty = reqwest::header::HeaderMap::new();
        empty.insert(
            reqwest::header::SET_COOKIE,
            "elves_desktop=; Path=/".parse().unwrap(),
        );
        assert!(extract_desktop_cookie(&empty).is_none());
    }

    #[test]
    fn macos_update_snapshot_matches_desktop_update_contract() {
        let snap = serde_json::to_value(DesktopUpdateSnapshot::initial(
            env!("CARGO_PKG_VERSION"),
            crate::updates::current_build_number(),
        ))
        .unwrap();
        assert!(snap.get("supported").is_none());
        assert_eq!(snap["status"], "idle");
        assert_eq!(snap["currentVersion"], env!("CARGO_PKG_VERSION"));
        assert!(snap["currentBuild"].as_u64().unwrap_or(0) >= 1);
        assert_eq!(snap["visibleOnError"], false);
    }

    #[test]
    fn startup_info_serializes_expected_fields() {
        let failed = serde_json::to_value(StartupInfo::failed("boom")).unwrap();
        assert_eq!(failed["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(failed["starting"], false);
        assert_eq!(failed["error"], "boom");
    }

    #[test]
    fn initial_system_theme_script_uses_dynamic_match_media() {
        let script = initial_system_theme_script("light");
        assert!(script.contains("prefers-color-scheme: dark"));
        assert!(script.contains("'dark' : 'light'"));
    }

    #[test]
    fn should_allow_exit_blocks_repeated_cmd_q_until_shutdown_ready() {
        assert!(!should_allow_exit(None, false));
        assert!(should_allow_exit(None, true));
        assert!(should_allow_exit(Some(0), false));
        assert!(should_allow_exit(Some(0), true));
    }

    #[test]
    fn has_matching_desktop_cookie_checks_name_value_domain_and_path() {
        let matched = Cookie::build(("elves_desktop", "token-new"))
            .domain("127.0.0.1")
            .path("/")
            .build();
        let stale = Cookie::build(("elves_desktop", "token-old"))
            .domain("127.0.0.1")
            .path("/")
            .build();
        let other_host = Cookie::build(("elves_desktop", "token-new"))
            .domain("example.com")
            .path("/")
            .build();
        assert!(has_matching_desktop_cookie(
            &[stale.clone(), matched],
            "127.0.0.1",
            "token-new"
        ));
        assert!(!has_matching_desktop_cookie(
            &[stale, other_host],
            "127.0.0.1",
            "token-new"
        ));
    }

    fn build_test_client_state(cache_dir: &Path) -> MacClientState {
        MacClientState::new(
            PathBuf::from("/tmp/settings.json"),
            Settings::default(),
            ResourceCache::new(cache_dir.to_path_buf()).unwrap(),
            Arc::new(DesktopUpdateCoordinator::new(cache_dir.to_path_buf())),
            3,
        )
    }

    #[test]
    fn remove_session_window_label_only_removes_matching_entry() {
        let cache_dir = tempfile::tempdir().unwrap();
        let state = build_test_client_state(cache_dir.path());
        state.session_window_labels.lock().unwrap().insert(
            "thread:abc".to_owned(),
            "elves-content-session-2".to_owned(),
        );
        remove_session_window_label_if_matches(&state, "thread:abc", "elves-content-session-1");
        assert_eq!(
            state
                .session_window_labels
                .lock()
                .unwrap()
                .get("thread:abc")
                .map(String::as_str),
            Some("elves-content-session-2")
        );
        remove_session_window_label_if_matches(&state, "thread:abc", "elves-content-session-2");
        assert!(
            state
                .session_window_labels
                .lock()
                .unwrap()
                .get("thread:abc")
                .is_none()
        );
    }

    #[test]
    fn decide_navigation_allows_strict_preview_iframe_and_rejects_invalid_preview_without_external_open()
     {
        let cache_dir = tempfile::tempdir().unwrap();
        let state = build_test_client_state(cache_dir.path());
        let gateway_home = Url::parse("http://127.0.0.1:45224/").unwrap();
        *state.active_origin.lock().unwrap() = Some(gateway_home.origin());

        let valid_hex = "0123456789abcdef0123456789abcdef01234567";
        let valid_preview = Url::parse(&format!(
            "http://elves-preview-{valid_hex}.localhost:45224/preview/lease-1/index.html"
        ))
        .unwrap();
        assert_eq!(
            decide_navigation(&state, true, &valid_preview),
            NavigationDecision::AllowIsolatedPreview
        );
        assert_eq!(
            decide_navigation(&state, false, &valid_preview),
            NavigationDecision::AllowIsolatedPreview
        );

        // 错误端口、长度不符、非 /preview/ 路径、凭据注入的隔离预览地址一律拦截且不得外跳浏览器。
        for invalid_preview in [
            format!("http://elves-preview-{valid_hex}.localhost:45223/preview/lease-1/index.html"),
            format!("http://elves-preview-{valid_hex}.localhost:45224/api/session"),
            format!("http://elves-preview-{valid_hex}.localhost:45224/preview/"),
            "http://elves-preview-short.localhost:45224/preview/lease-1/index.html".to_owned(),
            format!(
                "http://user:pass@elves-preview-{valid_hex}.localhost:45224/preview/lease-1/index.html"
            ),
        ] {
            let parsed = Url::parse(&invalid_preview).unwrap();
            assert_eq!(
                decide_navigation(&state, true, &parsed),
                NavigationDecision::DenyWithoutExternal,
                "非法预览地址应拦截且不外跳：{invalid_preview}"
            );
        }

        assert_eq!(
            decide_navigation(&state, true, &gateway_home),
            NavigationDecision::AllowWorkspace
        );
        assert_eq!(
            decide_navigation(&state, true, &Url::parse("https://example.com/").unwrap()),
            NavigationDecision::OpenExternalAndDeny
        );
        assert_eq!(
            decide_navigation(&state, false, &Url::parse("about:blank").unwrap()),
            NavigationDecision::AllowStartupOrBlank
        );
    }

    #[test]
    fn independent_window_cache_isolation_protects_main_snapshot_and_busy_state() {
        let cache_dir = tempfile::tempdir().unwrap();
        let state = build_test_client_state(cache_dir.path());
        let upstream = Url::parse("http://127.0.0.1:45223/").unwrap();
        *state.upstream_home.lock().unwrap() = Some(upstream.clone());
        state
            .cache
            .install_test_pending_snapshot(&upstream, "v1-main", "v2-next");

        // 1. 主窗口处于 busy 时，新建并导航独立窗口绝不能切换主窗口/共享网关快照，也不得清除主窗口 busy。
        set_window_cache_activity(&state, MAIN_WINDOW_LABEL, true);
        assert!(state.cache.is_busy());

        let session_label = "elves-content-session-1";
        register_independent_window_cache(&state, session_label);
        begin_window_navigation(&state, session_label);

        assert_eq!(
            &*state.cache.response(&upstream, "GET").unwrap().bytes,
            b"v1-main",
            "独立窗口导航不得切换主窗口正在使用的资源快照"
        );
        assert!(
            state.cache.is_busy(),
            "独立窗口导航不得清除主窗口的 busy 状态"
        );
        {
            let caches = state.window_caches.lock().unwrap();
            let view = caches.get(session_label).unwrap();
            assert_eq!(
                &*view.response(&upstream, "GET").unwrap().bytes,
                b"v2-next",
                "独立窗口自己的 fork_view 应独立推进到下一快照"
            );
        }

        // 2. 独立窗口上报 idle(false) 不得误清主窗口 busy。
        set_window_cache_activity(&state, session_label, false);
        assert!(state.cache.is_busy());

        // 3. 当主窗口空闲但独立窗口处于 busy 时，主窗口导航也不得热切共享网关快照。
        set_window_cache_activity(&state, MAIN_WINDOW_LABEL, false);
        set_window_cache_activity(&state, session_label, true);
        assert!(state.cache.is_busy());
        begin_window_navigation(&state, MAIN_WINDOW_LABEL);
        assert_eq!(
            &*state.cache.response(&upstream, "GET").unwrap().bytes,
            b"v1-main",
            "存在繁忙独立窗口时主窗口导航不得热切共享网关资源快照"
        );
        assert!(state.cache.is_busy());

        // 4. 独立窗口销毁后自动清理隔离视图与 busy 标记，随后主窗口导航平滑切换至新版快照。
        unregister_independent_window_cache(&state, session_label);
        assert!(state.window_caches.lock().unwrap().is_empty());
        assert!(!state.cache.is_busy());

        begin_window_navigation(&state, MAIN_WINDOW_LABEL);
        assert_eq!(
            &*state.cache.response(&upstream, "GET").unwrap().bytes,
            b"v2-next",
            "所有窗口空闲后主窗口导航应切换至新快照"
        );
        assert!(!state.cache.is_busy());
    }

    #[test]
    fn dock_badge_label_and_proxy_manager_candidates_follow_contract() {
        assert_eq!(format_dock_badge_label(0), None);
        assert_eq!(format_dock_badge_label(1).as_deref(), Some("1"));
        assert_eq!(format_dock_badge_label(99).as_deref(), Some("99"));
        assert_eq!(format_dock_badge_label(100).as_deref(), Some("99+"));

        let candidates = resolve_proxy_manager_candidates(
            Some(Path::new("/Applications/Elves.app/Contents/MacOS/elves")),
            Some(Path::new("/Users/tester")),
        );
        assert!(candidates.contains(&PathBuf::from(
            "/Applications/Elves.app/Contents/MacOS/elves-manager"
        )));
        assert!(candidates.contains(&PathBuf::from("/Applications/Elves Proxy Manager.app")));
        assert!(candidates.contains(&PathBuf::from(
            "/Users/tester/Applications/Elves Proxy Manager.app"
        )));
    }

    #[test]
    fn extract_device_id_parses_non_empty_id_and_rejects_missing_or_empty() {
        assert_eq!(
            extract_device_id(&json!({ "device": { "id": "mac-desktop-01" } })).as_deref(),
            Some("mac-desktop-01")
        );
        assert!(extract_device_id(&json!({ "device": { "id": "" } })).is_none());
        assert!(extract_device_id(&json!({ "device": {} })).is_none());
        assert!(extract_device_id(&json!({})).is_none());
    }
}
