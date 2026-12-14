use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
};

use anyhow::Context;
use serde::Serialize;
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, PhysicalPosition, WebviewUrl, WindowEvent};
use url::Url;

use crate::app_bar;
use crate::appearance::{BarStatusTone, ThemeSnapshot, TitlebarTheme};
use crate::desktop_updates::{self, DesktopUpdateCoordinator, DesktopUpdateSnapshot};
use crate::resource_cache::{CacheInfo, ResourceCache};
use crate::settings::{self, Settings, WindowState};
use elves_core::window_state::{
    WindowBoundsConstraints, apply_restored_window_geometry, sample_native_window,
};

// 用户要求（2026-12-11）：Debug 独立并存版在窗口标题、托盘与任务栏明确标为「Elves Debug」，
// 配合独立调试图标与原生顶栏 DEBUG 橙色角标，供人类与 AI CUA 100% 区分正式版防误触。
#[cfg(not(feature = "debug-edition"))]
const TITLE: &str = "Elves";
#[cfg(feature = "debug-edition")]
const TITLE: &str = "Elves Debug";
#[cfg(not(feature = "debug-edition"))]
const TRAY_ID: &str = "elves";
#[cfg(feature = "debug-edition")]
const TRAY_ID: &str = "elves-debug";
const WINDOW_LABEL: &str = "main";
const CONTENT_LABEL: &str = "elves-content";

/// 仅本次运行态的 WebView2 AI 远程调试状态机（不持久化）：
/// 同步驱动 36px 顶栏右侧状态区（方案 2 无底框圆点 + 文字）与原生「帮助」菜单三态。
#[derive(Debug, Clone, PartialEq, Eq)]
enum DevtoolsDebugState {
    Disabled,
    Probing { port: u16 },
    Ready { port: u16, browser_url: String },
    Failed { port: u16, reason: String },
}

impl DevtoolsDebugState {
    fn status_bar_badge(&self) -> Option<app_bar::BarStatus> {
        match self {
            Self::Disabled => None,
            Self::Probing { port } => Some(app_bar::BarStatus {
                tone: BarStatusTone::Warning,
                text: format!("AI 调试 · 检测中 127.0.0.1:{port}"),
                action_id: None,
            }),
            Self::Ready { port, .. } => Some(app_bar::BarStatus {
                tone: BarStatusTone::Warning,
                text: format!("AI 调试 · 127.0.0.1:{port}"),
                action_id: Some("help_copy_ai_devtools_url".into()),
            }),
            Self::Failed { port: 0, .. } => Some(app_bar::BarStatus {
                tone: BarStatusTone::Error,
                text: "AI 调试未就绪".into(),
                action_id: Some("help_inspect_ai_devtools_error".into()),
            }),
            Self::Failed { port, .. } => Some(app_bar::BarStatus {
                tone: BarStatusTone::Error,
                text: format!("AI 调试端口未就绪（127.0.0.1:{port}）"),
                action_id: Some("help_inspect_ai_devtools_error".into()),
            }),
        }
    }

    fn os_window_title(&self) -> String {
        match self {
            Self::Disabled => TITLE.to_owned(),
            Self::Probing { port } | Self::Ready { port, .. } => {
                format!("{TITLE} · AI 调试 127.0.0.1:{port}")
            }
            Self::Failed { .. } => format!("{TITLE} · AI 调试端口未就绪"),
        }
    }
}
// 代理管理器与客户端安装在同一目录。
const MANAGER_EXECUTABLE: &str = "elves-manager.exe";
// 原生窗口标题长度上限（字符数）；任务栏本身会截断，这里只防止异常页面标题无限增长。
const MAX_WINDOW_TITLE_CHARS: usize = 200;

// 用户要求独立窗口在任务栏显示与内容对应的标题（会话窗口为会话标题，文件预览窗口为文件标题），
// 标题取自页面 document.title：会话页跟随顶部会话标题，文件预览页自行设置文件名。
// 页面标题是展示文本：控制字符和连续空白折叠为单个空格；空白页、无标题页会让 WebView2 返回地址，
// 地址不是内容标题，一律忽略并保留当前窗口标题。主窗口不使用此规则，固定显示程序标题。
fn window_title_from_document(title: &str) -> Option<String> {
    let cleaned = title
        .split(|ch: char| ch.is_control() || ch.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty()
        || cleaned == "about:blank"
        || (!cleaned.contains(' ') && Url::parse(&cleaned).is_ok())
    {
        return None;
    }
    #[cfg(feature = "debug-edition")]
    let cleaned = if let Some(prefix) = cleaned.strip_suffix(" · Elves") {
        format!("{prefix} · {TITLE}")
    } else if cleaned == "Elves" {
        TITLE.to_owned()
    } else {
        cleaned
    };
    Some(cleaned.chars().take(MAX_WINDOW_TITLE_CHARS).collect())
}

#[derive(Clone)]
struct SharedWebviewEnvironment(
    webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment,
);

// Wry 对 Windows 新窗口 opener 的同一 Environment 也采用此跨线程边界；
// 仅为放入共享状态而标记，读取、克隆和创建 Controller 都在 Tauri 主线程，不能在工作线程直接调用 COM。
unsafe impl Send for SharedWebviewEnvironment {}
unsafe impl Sync for SharedWebviewEnvironment {}

const LIFECYCLE_RUNNING: u8 = 0;
const LIFECYCLE_QUITTING: u8 = 1;
const LIFECYCLE_INSTALLER_CLOSING: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstallerCloseTransition {
    Start,
    AlreadyClosing,
    BlockedByQuit,
}

/// 桌面客户端退出生命周期状态机：严格互斥常规退出（`quit_app`）与安装器先关客户端退出
/// （`begin_installer_client_close`），并支持解绑失败回滚与重复安装消息幂等响应。
struct LifecycleState(AtomicU8);

impl LifecycleState {
    const fn new() -> Self {
        Self(AtomicU8::new(LIFECYCLE_RUNNING))
    }

    fn is_exiting(&self) -> bool {
        self.0.load(Ordering::Acquire) != LIFECYCLE_RUNNING
    }

    fn begin_quit(&self) -> bool {
        self.0
            .compare_exchange(
                LIFECYCLE_RUNNING,
                LIFECYCLE_QUITTING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    fn begin_installer_close(&self) -> InstallerCloseTransition {
        match self.0.compare_exchange(
            LIFECYCLE_RUNNING,
            LIFECYCLE_INSTALLER_CLOSING,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => InstallerCloseTransition::Start,
            Err(LIFECYCLE_INSTALLER_CLOSING) => InstallerCloseTransition::AlreadyClosing,
            Err(_) => InstallerCloseTransition::BlockedByQuit,
        }
    }

    fn rollback_installer_close(&self) {
        let _ = self.0.compare_exchange(
            LIFECYCLE_INSTALLER_CLOSING,
            LIFECYCLE_RUNNING,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }
}

struct ClientState {
    directory: PathBuf,
    // Debug 版运行期间独占持有 `<state_dir>/elves-gui.lock`，防止 `--reset-debug-state` 在窗口打开时停服删库。
    #[cfg(feature = "debug-edition")]
    _debug_gui_lock: Option<std::fs::File>,
    settings: Mutex<Settings>,
    home: Mutex<Option<Url>>,
    // 仅本次会话生效的本机回环 WebView2 CDP 调试状态（默认 Disabled，不持久化）。
    devtools_debug_state: Mutex<DevtoolsDebugState>,
    // 开启/关闭 AI 远程调试不得重启客户端；内部端口动态分配，对外端口优先复用上次成功值。
    // 启动时由系统分配的 WebView2 内部随机回环 CDP 端口（仅进程内反代访问，不对外展示也不落盘）。
    internal_cdp_port: Option<u16>,
    // 用户要求（2026-12-04）：跨开关、跨重启记住成功端口；只保存端口，不保存调试开启状态。
    last_devtools_port: Mutex<Option<u16>>,
    // 仅在 AI 远程调试开启期间存活的对外回环反代句柄；关闭或退出时立即停听并切断所有活跃连接。
    devtools_proxy: Mutex<Option<crate::devtools_debug::DevtoolsProxyHandle>>,
    // 单调递增热切换代次：关闭或重新开启时立即令旧在途探活失效，避免陈旧结果回写状态或端点文件。
    devtools_session_seq: AtomicU64,
    devtools_copy_feedback_seq: AtomicU64,
    // Windows WebView2 要求共用同一用户数据目录的 WebView 复用同一 Environment；
    // 独立会话窗口沿用主窗口环境及登录 profile。独立窗口无响应的实测根因是原生顶栏跨线程创建，
    // 见 client_open_session_window 的主线程说明，不能只靠共享环境规避。
    webview_environment: Mutex<Option<SharedWebviewEnvironment>>,
    lifecycle: LifecycleState,
    starting: AtomicBool,
    startup_error: Mutex<Option<String>>,
    navigation_id: AtomicU64,
    titlebar_theme: Mutex<HashMap<String, ThemeSnapshot>>,
    unread_badge: Mutex<Option<u32>>,
    // 按窗口标签记录子 WebView2 最近一次同步的可见状态，避免普通拖动缩放反复调用 SetIsVisible。
    content_webview_visible: Mutex<HashMap<String, bool>>,
    session_windows: Mutex<HashMap<String, SessionWindow>>,
    window_sequence: AtomicU64,
    // 单调递增激活序号：退出时用于在同一独立窗口类型内选举最后活跃的窗口保存其几何。
    focus_sequence: AtomicU64,
    cache: Arc<ResourceCache>,
    // 标记主窗口原生缓存接管与旧 Service Worker 清理完成，阻止 open_workspace 抢跑导航导致桌面端误注册 sw.js。
    cache_ready: tokio::sync::watch::Receiver<bool>,
    // 主窗口首次导航认领标志：open_workspace、show_startup_page 与 native_cache 220ms 延迟任务
    // 统一在主 UI 线程事件循环串行检查/置位并调用 navigate()，无互斥锁、零 AB-BA 死锁与 COM STA 重入风险。
    initial_navigation_claimed: Arc<AtomicBool>,
    adding_folder: AtomicBool,
    project_navigation: Mutex<Option<ProjectNavigation>>,
    // 本机凭据仅留在原生内存，串行恢复并复用仍有效的令牌，避免多个窗口互相撤销授权。
    desktop_identity: tokio::sync::Mutex<Option<DesktopIdentity>>,
    // PC 独立客户端自动更新状态机（GitHub Latest Release 检测、圆环进度下载、本地安装包复用与旧包清理）。
    desktop_updates: Arc<DesktopUpdateCoordinator>,
}

struct DesktopIdentity {
    url: Url,
    cookie: String,
    device_id: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectNavigation {
    request_id: String,
    project_id: String,
}

#[tauri::command]
fn client_project_navigation(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
    acknowledge: Option<String>,
) -> Result<Option<ProjectNavigation>, String> {
    // 网页只可读取/确认原生菜单已经登记的项目 ID；不能提供路径、打开选择器或触发项目登记。
    if webview.label() != CONTENT_LABEL
        || webview.window().label() != WINDOW_LABEL
        || !allows_service_url(
            &state,
            WINDOW_LABEL,
            &webview.url().map_err(|error| error.to_string())?,
        )
    {
        return Err("只有 Elves 本机主工作区可以接收菜单项目。".into());
    }
    let mut pending = state.project_navigation.lock().unwrap();
    if let Some(request) = acknowledge
        && pending
            .as_ref()
            .is_some_and(|current| current.request_id == request)
    {
        *pending = None;
    }
    Ok(pending.clone())
}

fn ensure_main_workspace_caller(
    webview: &tauri::Webview,
    state: &ClientState,
) -> Result<(), String> {
    if webview.label() != CONTENT_LABEL
        || webview.window().label() != WINDOW_LABEL
        || !allows_service_url(
            state,
            WINDOW_LABEL,
            &webview.url().map_err(|error| error.to_string())?,
        )
    {
        return Err("只有 Elves 本机主工作区可以访问桌面自动更新功能。".into());
    }
    Ok(())
}

#[tauri::command]
fn client_update_state(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
) -> Result<DesktopUpdateSnapshot, String> {
    ensure_main_workspace_caller(&webview, &state)?;
    Ok(state.desktop_updates.snapshot())
}

#[tauri::command]
fn client_update_action(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
) -> Result<DesktopUpdateSnapshot, String> {
    ensure_main_workspace_caller(&webview, &state)?;
    Ok(desktop_updates::trigger_user_action(
        app,
        CONTENT_LABEL,
        state.desktop_updates.clone(),
    ))
}

#[tauri::command]
fn client_update_check(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
) -> Result<DesktopUpdateSnapshot, String> {
    ensure_main_workspace_caller(&webview, &state)?;
    let coordinator = state.desktop_updates.clone();
    let current = coordinator.snapshot();
    tauri::async_runtime::spawn(async move {
        let _ = desktop_updates::run_check(app, CONTENT_LABEL, coordinator, true).await;
    });
    Ok(current)
}

/// OPT-019（用户确认）：独立会话窗口与独立文件预览窗口按类型分槽位记忆大小、最大化状态与位置。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IndependentWindowKind {
    Session,
    Preview,
}

struct SessionWindow {
    origin: url::Origin,
    cache: Arc<ResourceCache>,
    kind: IndependentWindowKind,
    window_state: WindowState,
    last_focused_seq: u64,
}

fn initial_independent_window_state(
    settings: &Settings,
    kind: IndependentWindowKind,
) -> WindowState {
    let saved = match kind {
        IndependentWindowKind::Session => settings.session_window.as_ref(),
        IndependentWindowKind::Preview => settings.preview_window.as_ref(),
    };
    if let Some(state) = saved {
        return state.clone();
    }
    // 首次无记忆时继承主窗口逻辑尺寸并居中打开。
    WindowState {
        width: settings.window.width,
        height: settings.window.height,
        x: None,
        y: None,
        maximized: false,
    }
}

fn store_independent_window_slot(
    settings: &mut Settings,
    kind: IndependentWindowKind,
    state: WindowState,
) {
    match kind {
        IndependentWindowKind::Session => settings.session_window = Some(state),
        IndependentWindowKind::Preview => settings.preview_window = Some(state),
    }
}

fn select_latest_independent_states(
    windows: &HashMap<String, SessionWindow>,
) -> (Option<WindowState>, Option<WindowState>) {
    let pick = |kind: IndependentWindowKind| {
        windows
            .values()
            .filter(|entry| entry.kind == kind)
            .max_by_key(|entry| entry.last_focused_seq)
            .map(|entry| entry.window_state.clone())
    };
    (
        pick(IndependentWindowKind::Session),
        pick(IndependentWindowKind::Preview),
    )
}

fn content_label(window: &str) -> String {
    if window == WINDOW_LABEL {
        CONTENT_LABEL.into()
    } else {
        format!("{CONTENT_LABEL}-{window}")
    }
}

fn allows_service_url(state: &ClientState, window: &str, url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    if window == WINDOW_LABEL {
        state
            .home
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|home| home.origin() == url.origin())
    } else {
        state
            .session_windows
            .lock()
            .unwrap()
            .get(window)
            .is_some_and(|entry| entry.origin == url.origin())
    }
}

fn window_cache(state: &ClientState, window: &str) -> Result<Arc<ResourceCache>, String> {
    if window == WINDOW_LABEL {
        Ok(state.cache.clone())
    } else {
        state
            .session_windows
            .lock()
            .unwrap()
            .get(window)
            .map(|entry| entry.cache.clone())
            .ok_or_else(|| "独立会话窗口已关闭。".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupInfo {
    version: &'static str,
    starting: bool,
    error: Option<String>,
}
fn trusted_startup_page(webview: &tauri::Webview) -> Result<(), String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    if webview.label() != CONTENT_LABEL
        || webview.window().label() != WINDOW_LABEL
        || !settings::is_startup_page(&url)
    {
        return Err("只有 Elves 内置启动页可以重试本机 Harness。".into());
    }
    Ok(())
}
#[tauri::command]
async fn client_startup_state(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
) -> Result<StartupInfo, String> {
    trusted_startup_page(&webview)?;
    Ok(StartupInfo {
        version: env!("CARGO_PKG_VERSION"),
        starting: state.starting.load(Ordering::Acquire),
        error: state.startup_error.lock().unwrap().clone(),
    })
}
#[tauri::command]
async fn client_retry_startup(
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<(), String> {
    trusted_startup_page(&webview)?;
    open_workspace(app).await
}

#[tauri::command]
async fn client_recover_authentication(
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let state = app.state::<ClientState>();
    let source = webview.url().map_err(|error| error.to_string())?;
    let window = webview.window();
    // 用户要求独立客户端免密：只有原生已绑定的本机会话页能恢复自己的 Cookie，不能指定地址或取得凭据。
    if state.lifecycle.is_exiting()
        || webview.label() != content_label(window.label())
        || !allows_service_url(&state, window.label(), &source)
        || source.path() != "/"
    {
        return Err("只有 Elves 本机会话工作区可以恢复本机授权。".into());
    }
    let url = authorize_workspace(&app).await?;
    if source.origin() != url.origin() {
        if let Some(content) = app.get_webview(CONTENT_LABEL) {
            content.navigate(url).map_err(|error| error.to_string())?;
        }
        return Err("本机服务地址已更新，请在 Elves 主窗口继续。".into());
    }
    Ok(())
}

async fn open_workspace(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<ClientState>();
    if state.starting.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    *state.startup_error.lock().unwrap() = None;
    let result: Result<(), String> = async {
        let url = authorize_workspace(&app).await?;
        // 必须等待主窗口 native_cache::install 完成（清理旧 SW、注册 CACHE_BOOTSTRAP、启用 ResourceCache）
        // 再执行 prepare 与导航；若超时或通道中断绝不继续抢跑导航，转入启动错误与重试页。
        let mut ready = state.cache_ready.clone();
        if !*ready.borrow() {
            match tokio::time::timeout(
                std::time::Duration::from_secs(10),
                ready.wait_for(|done| *done),
            )
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(_)) => {
                    return Err("桌面端网页资源初始化通道已关闭，请点击重试。".into());
                }
                Err(_) => {
                    return Err("等待桌面端网页资源初始化超时，请点击重试。".into());
                }
            }
        }
        // 本机入口与当前客户端为同一可执行文件，且刚经 localProof 与 /api/connect 强验证，
        // 首启直接使用内嵌 builtin 快照免去同步请求 /app-resources.json，后台延迟 8s 静默核对。
        state
            .cache
            .prepare(&url, true)
            .await
            .map_err(|error| error.to_string())?;
        // 经主 UI 线程事件循环串行置位 initial_navigation_claimed 并调用 navigate()，
        // 与 native_cache 220ms 延迟任务及 show_startup_page 绝对串行且绝不持锁阻塞主线程。
        let (nav_tx, nav_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let nav_app = app.clone();
        let nav_url = url.clone();
        app.run_on_main_thread(move || {
            let nav_state = nav_app.state::<ClientState>();
            nav_state
                .initial_navigation_claimed
                .store(true, Ordering::Release);
            let outcome = nav_app
                .get_webview(CONTENT_LABEL)
                .ok_or_else(|| "Elves 工作区窗口尚未就绪".to_string())
                .and_then(|view| view.navigate(nav_url).map_err(|error| error.to_string()));
            let _ = nav_tx.send(outcome);
        })
        .map_err(|error| error.to_string())?;
        nav_rx
            .await
            .map_err(|_| "主窗口导航线程未返回结果".to_string())??;
        Ok(())
    }
    .await;
    state.starting.store(false, Ordering::Release);
    if let Err(error) = &result {
        *state.startup_error.lock().unwrap() = Some(error.clone());
        show_startup_page(&app);
    }
    result
}

/// 复用本机工作区鉴权 HTTP 客户端，避免每次启动/恢复授权重复构建 reqwest::Client 连接池。
fn local_auth_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let created = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|error| error.to_string())?;
    let _ = CLIENT.set(created);
    Ok(CLIENT.get().expect("local auth http client initialized"))
}

async fn authorize_workspace(app: &tauri::AppHandle) -> Result<Url, String> {
    let state = app.state::<ClientState>();
    let mut identity = state.desktop_identity.lock().await;
    if state.lifecycle.is_exiting() {
        return Err("Elves 正在退出。".into());
    }
    // 用户要求直接进入 Elves：只启动本机 Harness，不读取远程地址、不打开远程开关、不要求访问密钥。
    // service_admin_request 内部已统一完成 ensure_running_endpoint 与直连发包，省去前置重复 /health。
    let value =
        elves_harness::service_admin_request("desktopBootstrap", serde_json::json!({})).await;
    let url = Url::parse(value["url"].as_str().ok_or_else(|| {
        value["message"]
            .as_str()
            .unwrap_or("Harness 本机入口尚未就绪")
            .to_owned()
    })?)
    .map_err(|error| error.to_string())?;
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.path() != "/" {
        return Err("Harness 返回了无效的本机入口。".into());
    }
    let proof = value["proof"].as_str().ok_or("Harness 启动证明缺失")?;
    let client = local_auth_http_client()?;
    let device_id_from = |response: &serde_json::Value| {
        response["device"]["id"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let mut credentials = None;
    if let Some(current) = identity
        .as_ref()
        .filter(|current| current.url.origin() == url.origin())
    {
        let response = client
            .get(url.join("api/session").map_err(|error| error.to_string())?)
            .header(
                reqwest::header::COOKIE,
                format!("elves_desktop={}", current.cookie),
            )
            .send()
            .await;
        if let Ok(response) = response
            && response.status().is_success()
            && let Ok(body) = response.json::<serde_json::Value>().await
            && let Some(id) = device_id_from(&body)
        {
            credentials = Some((current.cookie.clone(), id));
        }
    }
    let (cookie, device_id) = match credentials {
        Some(credentials) => credentials,
        None => {
            let response = client
                .post(url.join("api/connect").map_err(|error| error.to_string())?)
                .header("Origin", url.origin().ascii_serialization())
                .json(&serde_json::json!({"localProof":proof}))
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if !response.status().is_success() {
                return Err(format!(
                    "Harness 本机授权失败（HTTP {}）",
                    response.status()
                ));
            }
            let cookie = response
                .headers()
                .get("set-cookie")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(';').next())
                .and_then(|value| value.strip_prefix("elves_desktop="))
                .filter(|value| !value.is_empty() && value.len() <= 256)
                .ok_or("Harness 本机授权回执缺失")?
                .to_owned();
            let body = response
                .json::<serde_json::Value>()
                .await
                .map_err(|_| "Harness 本机授权回执无效")?;
            let device_id = device_id_from(&body).ok_or("Harness 本机设备标识缺失")?;
            (cookie, device_id)
        }
    };
    let view = app
        .get_webview(CONTENT_LABEL)
        .ok_or("Elves 工作区窗口尚未就绪")?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let stored_cookie = cookie.clone();
    view.with_webview(move |view| {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT, ICoreWebView2_2,
        };
        use windows::core::{HSTRING, Interface};
        let outcome = (|| -> windows::core::Result<()> {
            unsafe {
                let core = view.controller().CoreWebView2()?;
                let manager = core.cast::<ICoreWebView2_2>()?.CookieManager()?;
                let credential = manager.CreateCookie(
                    &HSTRING::from("elves_desktop"),
                    &HSTRING::from(cookie),
                    &HSTRING::from("127.0.0.1"),
                    &HSTRING::from("/"),
                )?;
                credential.SetIsHttpOnly(true)?;
                // 该凭据只用于经原生确认的 HTTP 回环入口；显式设置属性，不依赖 WebView 的 Cookie 默认值。
                credential.SetIsSecure(false)?;
                credential.SetSameSite(COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT)?;
                manager.AddOrUpdateCookie(&credential)?;
                Ok(())
            }
        })();
        let _ = sender.send(outcome.map_err(|error| error.to_string()));
    })
    .map_err(|error| error.to_string())?;
    receiver
        .await
        .map_err(|_| "Elves 工作区初始化未完成".to_owned())??;
    *state.home.lock().unwrap() = Some(url.clone());
    *identity = Some(DesktopIdentity {
        url: url.clone(),
        cookie: stored_cookie,
        device_id,
    });
    Ok(url)
}

fn trusted_service_page(webview: &tauri::Webview, state: &ClientState) -> Result<Url, String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    let window = webview.window();
    if webview.label() != content_label(window.label())
        || !(window.label() == WINDOW_LABEL && settings::is_startup_page(&url)
            || allows_service_url(state, window.label(), &url))
    {
        return Err("只有当前服务页面可以管理网页资源缓存。".into());
    }
    Ok(url)
}

#[tauri::command]
async fn client_cache_status(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
) -> Result<CacheInfo, String> {
    trusted_service_page(&webview, &state)?;
    Ok(window_cache(&state, webview.window().label())?.info())
}

#[tauri::command]
async fn client_cache_refresh(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
) -> Result<CacheInfo, String> {
    let mut url = trusted_service_page(&webview, &state)?;
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    window_cache(&state, webview.window().label())?
        .refresh(&url)
        .await
        .map_err(|_| "网页资源更新检查未完成，仍保留当前可用缓存。".into())
}

#[tauri::command]
async fn client_cache_activity(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
    busy: bool,
) -> Result<(), String> {
    trusted_service_page(&webview, &state)?;
    window_cache(&state, webview.window().label())?.set_busy(busy);
    Ok(())
}

// 用户要求文件/文件夹仅在独立客户端输入区开放；只允许当前会话页选择或粘贴，
// 不接受网页提供路径，也不向预览页、连接页及后台窗口开放剪贴板文件读取。
fn trusted_input_page(webview: &tauri::Webview, state: &ClientState) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let url = trusted_service_page(webview, state)?;
    let window = webview.window();
    // 会话输入区的键盘焦点在子 WebView，Tao 的 is_focused() 不能代表顶层窗口是否在前台。
    // 选择和粘贴都只认发起操作的原生会话窗口，不接受其他 Elves 窗口或系统弹窗的句柄。
    if settings::is_startup_page(&url)
        || !allows_service_url(state, window.label(), &url)
        || url.path() != "/"
        || !matches!(url.scheme(), "http" | "https")
        || !window
            .hwnd()
            .is_ok_and(|hwnd| unsafe { GetForegroundWindow() == hwnd.0 })
    {
        return Err("请在当前独立客户端的会话输入区添加文件和文件夹。".into());
    }
    Ok(())
}

async fn local_input_payload(
    inputs: Vec<crate::local_inputs::CapturedInput>,
    staged: bool,
    clipboard: bool,
    stage_images: bool,
    state: &ClientState,
    source: &Url,
) -> Result<serde_json::Value, String> {
    if !staged {
        // 旧缓存仍读取旧格式；新页面显式请求流式回执，不能把大文件放入 IPC JSON。
        return tokio::task::spawn_blocking(move || {
            serde_json::to_value(crate::local_inputs::read_legacy(inputs)?)
                .map_err(|error| error.to_string())
        })
        .await
        .map_err(|_| "读取附件任务已中断。")?;
    }
    if inputs.is_empty() {
        return Ok(serde_json::json!([]));
    }
    let device_id = {
        let identity = state.desktop_identity.lock().await;
        let identity = identity
            .as_ref()
            .filter(|identity| identity.url.origin() == source.origin())
            .ok_or("本机附件授权已变化，请重新添加。")?;
        identity.device_id.clone()
    };
    let directory = elves_harness::paths::default_app_state_dir();
    tokio::task::spawn_blocking(move || {
        crate::local_inputs::stage(inputs, clipboard, stage_images, &directory, &device_id)
    })
    .await
    .map_err(|_| "本机附件暂存任务已中断。")?
}

#[tauri::command]
async fn client_choose_inputs(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
    folders: Option<bool>,
    staged: Option<bool>,
) -> Result<serde_json::Value, String> {
    trusted_input_page(&webview, &state)?;
    let source = webview.url().map_err(|error| error.to_string())?;
    let parent = webview
        .window()
        .hwnd()
        .map_err(|error| error.to_string())?
        .0 as isize;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    webview
        .app_handle()
        .run_on_main_thread(move || {
            let _ = sender.send(crate::local_inputs::choose(parent, folders));
        })
        .map_err(|error| error.to_string())?;
    let paths = receiver.await.map_err(|_| "文件选择已中断。")??;
    // 文件选择器关闭后再次核对来源；读取在工作线程执行，不能阻塞 WebView 和原生顶栏。
    if webview.url().ok().as_ref() != Some(&source) {
        return Err("会话页面已变化，请重新选择附件。".into());
    }
    let inputs = tokio::task::spawn_blocking(move || crate::local_inputs::capture(paths))
        .await
        .map_err(|_| "读取附件任务已中断。")??;
    trusted_input_page(&webview, &state)?;
    if webview.url().ok().as_ref() != Some(&source) {
        return Err("会话页面已变化，请重新选择附件。".into());
    }
    let result =
        local_input_payload(inputs, staged == Some(true), false, false, &state, &source).await?;
    trusted_input_page(&webview, &state)?;
    if webview.url().ok().as_ref() != Some(&source) {
        return Err("会话页面已变化，请重新选择附件。".into());
    }
    Ok(result)
}

#[tauri::command]
async fn client_paste_inputs(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
    staged: Option<bool>,
    stage_images: Option<bool>,
) -> Result<serde_json::Value, String> {
    trusted_input_page(&webview, &state)?;
    let source = webview.url().map_err(|error| error.to_string())?;
    let inputs = tokio::task::spawn_blocking(|| {
        crate::local_inputs::capture(crate::local_inputs::clipboard()?)
    })
    .await
    .map_err(|_| "读取剪贴板附件任务已中断。")??;
    trusted_input_page(&webview, &state)?;
    if webview.url().ok().as_ref() != Some(&source) {
        return Err("会话页面已变化，请重新粘贴附件。".into());
    }
    let result = local_input_payload(
        inputs,
        staged == Some(true),
        true,
        stage_images == Some(true),
        &state,
        &source,
    )
    .await?;
    trusted_input_page(&webview, &state)?;
    if webview.url().ok().as_ref() != Some(&source) {
        return Err("会话页面已变化，请重新粘贴附件。".into());
    }
    Ok(result)
}

#[tauri::command]
async fn client_open_session_window(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
    thread_id: Option<String>,
    preview: Option<settings::PreviewWindowTarget>,
) -> Result<(), String> {
    let source = trusted_service_page(&webview, &state)?;
    let (kind, url) = match (thread_id.as_deref(), preview.as_ref()) {
        (Some(id), None) => (
            IndependentWindowKind::Session,
            settings::session_window_url(&source, id),
        ),
        (None, Some(target)) => (
            IndependentWindowKind::Preview,
            settings::preview_window_url(&source, target),
        ),
        _ => return Err("请选择一个会话或文件预览目标。".into()),
    };
    let url = url.map_err(|error| error.to_string())?;
    let cache = window_cache(&state, webview.window().label())?.fork_view(&source);
    let label = format!(
        "session-{}",
        state.window_sequence.fetch_add(1, Ordering::SeqCst)
    );
    let initial_state = {
        let settings = state.settings.lock().unwrap();
        initial_independent_window_state(&settings, kind)
    };
    let focus_seq = state.focus_sequence.fetch_add(1, Ordering::SeqCst) + 1;
    // 独立窗口固定创建时的服务来源，共用同一 WebView 登录目录；不能改变主窗口连接地址或借用其他来源的权限。
    state.session_windows.lock().unwrap().insert(
        label.clone(),
        SessionWindow {
            origin: source.origin(),
            cache: cache.clone(),
            kind,
            window_state: initial_state.clone(),
            last_focused_seq: focus_seq,
        },
    );
    let app = webview.app_handle().clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let window_app = app.clone();
    let window_label = label.clone();
    // 用户反馈点击“打开独立窗口”后整个客户端无响应：异步命令运行在 tokio 工作线程，
    // 在此直接创建会把原生应用顶栏及按钮（Win32 子窗口）归属到不处理消息的工作线程，
    // 主线程随后调整窗口尺寸时跨线程 SendMessage 永久阻塞（WER 记为 Cross-thread 挂起）。
    // 因此整段窗口创建必须与 setup 中的主窗口一样在 Tauri 主线程执行，命令这里只异步等待回执，
    // 不能阻塞等待，也不能改回在命令线程内直接调用 create_client_window / restore_window。
    let dispatched = app.run_on_main_thread(move || {
        let _ = sender.send(open_session_window(
            &window_app,
            &window_label,
            kind,
            initial_state,
            url,
            cache,
        ));
    });
    let result = match dispatched {
        Ok(()) => receiver
            .await
            .unwrap_or_else(|_| Err("窗口创建已被客户端中断。".into())),
        Err(error) => Err(error.to_string()),
    };
    if let Err(error) = result {
        state.session_windows.lock().unwrap().remove(&label);
        state.titlebar_theme.lock().unwrap().remove(&label);
        return Err(format!("无法打开独立会话窗口：{error}"));
    }
    Ok(())
}

fn existing_independent_window_positions(
    app: &tauri::AppHandle,
    exclude_label: &str,
    kind: IndependentWindowKind,
) -> Vec<(i32, i32)> {
    let state = app.state::<ClientState>();
    let labels: Vec<String> = state
        .session_windows
        .lock()
        .unwrap()
        .iter()
        .filter(|(label, entry)| label.as_str() != exclude_label && entry.kind == kind)
        .map(|(label, _)| label.clone())
        .collect();
    labels
        .into_iter()
        .filter_map(|label| app.get_window(&label))
        .filter(|window| {
            !window.is_minimized().unwrap_or(false) && !window.is_maximized().unwrap_or(false)
        })
        .filter_map(|window| window.outer_position().ok().map(|pos| (pos.x, pos.y)))
        .collect()
}

fn open_session_window(
    app: &tauri::AppHandle,
    label: &str,
    kind: IndependentWindowKind,
    initial_state: WindowState,
    url: Url,
    cache: Arc<ResourceCache>,
) -> Result<(), String> {
    let state = app.state::<ClientState>();
    // WebView2 Environment 只在主线程克隆和使用，与主窗口共用同一登录 profile。
    let environment = state
        .webview_environment
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Elves 工作区环境尚未就绪，请稍后重试。".to_owned())?;
    let existing_positions = if initial_state.maximized {
        Vec::new()
    } else {
        existing_independent_window_positions(app, label, kind)
    };
    let result = (|| -> tauri::Result<()> {
        let window =
            create_client_window(app, label, url, cache, Some(environment.0), false, None)?;
        restore_window_state(&window, &initial_state, &existing_positions)?;
        // 打开落位后同步当前实际几何到独立窗口运行态缓存，确保未再拖动直接关闭也能记住当前位置。
        remember_independent_window(&window, false);
        let _ = window.set_focus();
        Ok(())
    })();
    if let Err(error) = result {
        // 创建失败时直接销毁半成品窗口，不经过关闭事件；服务来源登记由调用方统一清除。
        if let Some(window) = app.get_window(label) {
            let _ = window.destroy();
        }
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
async fn client_titlebar_theme(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
    theme: TitlebarTheme,
) -> Result<(), String> {
    trusted_service_page(&webview, &state)?;
    let window = webview.window();
    // 沿用旧网页的命令名以兼容缓存；只传实际颜色帧，原生应用顶栏不向网页开放窗口控制。
    let snapshot = {
        let mut current = state.titlebar_theme.lock().unwrap();
        if current
            .get(window.label())
            .is_some_and(|value| value.theme == theme)
        {
            return Ok(());
        }
        let snapshot = ThemeSnapshot {
            version: current
                .get(window.label())
                .map_or(1, |value| value.version.saturating_add(1)),
            theme,
        };
        current.insert(window.label().to_owned(), snapshot.clone());
        snapshot
    };
    app_bar::update_theme(&window, snapshot.clone()).map_err(|error| error.to_string())?;
    if window.label() == WINDOW_LABEL
        && let Some(about_window) = webview.app_handle().get_webview_window("elves-about")
    {
        apply_about_window_state(&about_window, snapshot.theme.dark, false);
    }
    Ok(())
}

#[tauri::command]
fn client_unread_badge(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
    count: u32,
) -> Result<(), String> {
    trusted_service_page(&webview, &state)?;
    let window = webview.window();
    // 对照 Codex：任务栏使用主窗口的未读会话总数，独立会话/预览窗口不能重复上报或覆盖它。
    if window.label() != WINDOW_LABEL || webview.label() != CONTENT_LABEL {
        return Err("仅主窗口可以同步未读会话角标。".into());
    }
    let mut current = state.unread_badge.lock().unwrap();
    if *current == Some(count) {
        return Ok(());
    }
    let icon = crate::taskbar::icon(count).map_err(|error| error.to_string())?;
    window
        .set_overlay_icon(icon)
        .map_err(|error| error.to_string())?;
    *current = Some(count);
    Ok(())
}

/// 同步 `add_child` 挂载的子 WebView2 可见性：
/// Tauri 2 的 `Window::hide()` 仅隐藏宿主 Win32 HWND，不会向子 WebView2 转发 `ICoreWebView2Controller::SetIsVisible(false)`，
/// 导致主窗口收进托盘或窗口最小化后 Chromium 合成器、CSS 动画与前台轮询永不休眠、持续消耗核显 3D 与 CPU。
/// 这里仅同步 WebView2 可见性（不调用 `TrySuspend`），让渲染/合成立即休眠并触发 `document.hidden`，
/// 同时保留后台 60s 轻量托盘未读角标轮询与实时事件通道正常工作。
fn sync_content_webview_visibility(window: &tauri::Window, visible: bool) {
    let label = window.label();
    let app = window.app_handle();
    let Some(content) = app.get_webview(&content_label(label)) else {
        return;
    };
    let state = app.state::<ClientState>();
    let previous = {
        let mut map = state.content_webview_visible.lock().unwrap();
        let prev = map.get(label).copied();
        if prev == Some(visible) {
            return;
        }
        map.insert(label.to_owned(), visible);
        prev
    };
    let result = if visible {
        content.show()
    } else {
        content.hide()
    };
    if result.is_err() {
        let mut map = state.content_webview_visible.lock().unwrap();
        match previous {
            Some(prev) => {
                map.insert(label.to_owned(), prev);
            }
            None => {
                map.remove(label);
            }
        }
    }
}

fn show_window(app: &tauri::AppHandle) {
    if app.state::<ClientState>().lifecycle.is_exiting() {
        return;
    }
    if let Some(window) = app.get_window(WINDOW_LABEL) {
        // 先尽早唤醒子 WebView2 合成器，再按是否最小化安排恢复与布局顺序，避免唤回首帧闪现父窗口空白底板，
        // 同时仅在确为最小化时调用 unminimize，避免最大化收进托盘唤回触发 tao 冗余闪切。
        sync_content_webview_visibility(&window, true);
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = layout_webviews(&window);
        } else {
            let _ = layout_webviews(&window);
            let _ = window.show();
        }
        let _ = window.set_focus();
        restore_content_focus(&window);
        // 收进托盘期间可能已更新未读数；重新显示任务栏按钮时恢复最后确认的角标。
        let count = *app.state::<ClientState>().unread_badge.lock().unwrap();
        if let Some(count) = count
            && let Ok(icon) = crate::taskbar::icon(count)
        {
            let _ = window.set_overlay_icon(icon);
        }
    }
}

fn show_startup_page(app: &tauri::AppHandle) {
    let state = app.state::<ClientState>();
    if state.lifecycle.is_exiting() {
        return;
    }
    state
        .initial_navigation_claimed
        .store(true, Ordering::Release);
    let nav_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        let nav_state = nav_app.state::<ClientState>();
        if nav_state.lifecycle.is_exiting() {
            return;
        }
        nav_state
            .initial_navigation_claimed
            .store(true, Ordering::Release);
        if let Some(view) = nav_app.get_webview(CONTENT_LABEL)
            && let Ok(url) = Url::parse("http://tauri.localhost/index.html")
        {
            let _ = view.navigate(url);
        }
    });
}
fn install_navigation_recovery(
    content: &tauri::Webview,
    cache: Arc<ResourceCache>,
) -> tauri::Result<()> {
    let app = content.app_handle().clone();
    let main = content.window().label() == WINDOW_LABEL;
    content.with_webview(move |view| {
        let error = unsafe {
            view.controller()
                .CoreWebView2()
                .and_then(|core| register_navigation_recovery(core, app.clone(), cache, main))
        }
        .err();
        if let Some(error) = error {
            *app.state::<ClientState>().startup_error.lock().unwrap() =
                Some(format!("工作区加载监听失败：{error}"));
        }
    })
}
unsafe fn register_navigation_recovery(
    core: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    app: tauri::AppHandle,
    cache: Arc<ResourceCache>,
    main: bool,
) -> windows::core::Result<()> {
    use webview2_com::{
        NavigationCompletedEventHandler, NavigationStartingEventHandler, take_pwstr,
    };
    let start_app = app.clone();
    let mut token = 0;
    unsafe {
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, value| {
                let Some(value) = value else { return Ok(()) };
                let mut raw = Default::default();
                let mut id = 0;
                value.Uri(&mut raw)?;
                value.NavigationId(&mut id)?;
                if main {
                    start_app
                        .state::<ClientState>()
                        .navigation_id
                        .store(id, Ordering::Release);
                }
                if let Ok(url) = Url::parse(&take_pwstr(raw)) {
                    if !settings::is_startup_page(&url) {
                        cache.begin_navigation(&url);
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, value| {
                let Some(value) = value else { return Ok(()) };
                if !main {
                    return Ok(());
                }
                let mut successful = Default::default();
                let mut id = 0;
                value.IsSuccess(&mut successful)?;
                value.NavigationId(&mut id)?;
                if !successful.as_bool()
                    && app
                        .state::<ClientState>()
                        .navigation_id
                        .load(Ordering::Acquire)
                        == id
                {
                    *app.state::<ClientState>().startup_error.lock().unwrap() =
                        Some("Harness 本机工作区未加载成功，请重试启动。".into());
                    show_startup_page(&app);
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

fn client_window_hwnd(window: &tauri::Window) -> isize {
    window.hwnd().map_or(0isize, |h| h.0 as isize)
}

elves_core::define_tauri_window_adapter!(ClientWindowAdapter, tauri::Window, client_window_hwnd);

fn sample_client_window_state(window: &tauri::Window, target: &mut WindowState) {
    sample_native_window(
        &ClientWindowAdapter(window),
        target,
        WindowBoundsConstraints::ELVES_CLIENT,
    );
}

fn remember_window(window: &tauri::Window, persist: bool) {
    let app = window.app_handle();
    let state = app.state::<ClientState>();
    let mut current = state.settings.lock().unwrap();
    sample_client_window_state(window, &mut current.window);
    // 移动/缩放只更新内存，收起和退出时再原子保存，避免拖动窗口时持续写磁盘。
    if persist {
        let _ = settings::save(&state.directory.join("settings.json"), &current);
    }
}

/// 采集独立会话窗或文件预览窗的当前几何：
/// - 移动/缩放阶段只写该窗口独立缓存，避免多窗口并存相互覆盖；
/// - 关闭窗口时（`persist = true`）将本窗口最新几何写入对应类型槽位并原子落盘（最后关闭者胜出）。
fn remember_independent_window(window: &tauri::Window, persist: bool) {
    let app = window.app_handle();
    let state = app.state::<ClientState>();
    let updated = {
        let mut sessions = state.session_windows.lock().unwrap();
        let Some(entry) = sessions.get_mut(window.label()) else {
            return;
        };
        sample_client_window_state(window, &mut entry.window_state);
        persist.then(|| (entry.kind, entry.window_state.clone()))
    };
    if let Some((kind, window_state)) = updated {
        let mut current = state.settings.lock().unwrap();
        store_independent_window_slot(&mut current, kind, window_state);
        let _ = settings::save(&state.directory.join("settings.json"), &current);
    }
}

/// 退出前统一采集主窗口与全部存活独立窗口的几何，并按各独立窗口类型最近激活顺序一次性原子落盘。
fn persist_all_window_states(app: &tauri::AppHandle) {
    for (label, window) in app.windows() {
        if label != WINDOW_LABEL {
            remember_independent_window(&window, false);
        }
    }
    let state = app.state::<ClientState>();
    let (latest_session, latest_preview) = {
        let sessions = state.session_windows.lock().unwrap();
        select_latest_independent_states(&sessions)
    };
    let mut current = state.settings.lock().unwrap();
    if let Some(main_window) = app.get_window(WINDOW_LABEL) {
        sample_client_window_state(&main_window, &mut current.window);
    }
    if let Some(session_state) = latest_session {
        current.session_window = Some(session_state);
    }
    if let Some(preview_state) = latest_preview {
        current.preview_window = Some(preview_state);
    }
    let _ = settings::save(&state.directory.join("settings.json"), &current);
}

fn restore_window_state(
    window: &tauri::Window,
    state: &WindowState,
    existing_positions: &[(i32, i32)],
) -> tauri::Result<()> {
    apply_restored_window_geometry(
        &ClientWindowAdapter(window),
        state,
        existing_positions,
        WindowBoundsConstraints::ELVES_CLIENT,
    )?;
    layout_webviews(window)?;
    #[cfg(debug_assertions)]
    if std::env::var("ELVES_REMOTE_TEST_HIDDEN").as_deref() == Ok("1") {
        // 调试验收可隐藏独立测试窗口，避免打断用户的实际会话；发布版不启用此入口。
        return Ok(());
    }
    sync_content_webview_visibility(window, true);
    window.show()?;
    Ok(())
}

fn restore_window(window: &tauri::Window, settings: &Settings) -> tauri::Result<()> {
    restore_window_state(window, &settings.window, &[])
}

fn layout_webviews(window: &tauri::Window) -> tauri::Result<()> {
    if window.is_minimized()? {
        return Ok(());
    }
    let size = window.inner_size()?;
    let scale = window.scale_factor()?;
    let title_height = ((app_bar::HEIGHT * scale).round() as u32).min(size.height);
    // 原生应用顶栏与网页共用物理像素边界；跨 DPI、最大化及还原时仍固定为 36 个逻辑像素。
    app_bar::resize(window, size.width, title_height, scale)?;
    if let Some(webview) = window
        .app_handle()
        .get_webview(&content_label(window.label()))
    {
        webview.set_bounds(tauri::Rect {
            position: tauri::PhysicalPosition::new(0, title_height as i32).into(),
            size: tauri::PhysicalSize::new(size.width, size.height.saturating_sub(title_height))
                .into(),
        })?;
    }
    Ok(())
}

fn install_tray(app: &tauri::App) -> tauri::Result<()> {
    #[cfg(not(feature = "debug-edition"))]
    let show = MenuItem::with_id(app, "show", "打开 Elves", true, None::<&str>)?;
    #[cfg(feature = "debug-edition")]
    let show = MenuItem::with_id(app, "show", "打开 Elves Debug", true, None::<&str>)?;
    // 用户要求（2026-11-29）托盘菜单提供代理管理器入口，与“打开 Elves”相邻。
    let manager = MenuItem::with_id(app, "open_manager", "打开代理管理器", true, None::<&str>)?;
    // 用户要求（2026-12-08）精简托盘菜单：移除“最小化到托盘”“最大化 / 还原”“刷新页面”三项，
    // 仅保留打开、打开代理管理器、检查更新与退出（检查更新同步在顶栏「帮助」菜单提供）。
    // Debug 并存版禁用检查更新，避免误拉起正式版安装包覆盖生产环境。
    let check_update = MenuItem::with_id(
        app,
        "check_update",
        "检查更新",
        !elves_core::paths::is_debug_edition(),
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出程序", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &manager, &check_update, &separator, &quit])?;
    let icon = app
        .default_window_icon()
        .cloned()
        .context("missing application icon")
        .map_err(|error| tauri::Error::Anyhow(error))?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(TITLE)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                show_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn build_file_menu_spec(ready: bool) -> crate::app_menu::PopupMenuSpec {
    // 用户要求文件菜单使用“打开文件夹”作为入口名称；内部命令仍沿用既有 ID，
    // 以保持原生目录选择、项目登记和后续会话跳转行为不变。
    crate::app_menu::PopupMenuSpec {
        width_logical: 172.0,
        status_strip: None,
        entries: vec![crate::app_menu::MenuEntry::Item {
            id: "file_add_folder".into(),
            icon: crate::app_menu::MenuIcon::Folder,
            label: "打开文件夹".into(),
            tail: None,
            tail_monospace: false,
            enabled: ready,
        }],
    }
}

/// 构造用户确认的「帮助」菜单结构：
/// - 去除与 DevTools / 关于页重复的「Harness 诊断快照」「打开项目地址」（保留控制台诊断桥接与关于页项目主页链接）；
/// - 用户要求（2026-12-08）在「帮助」菜单补充手动「检查更新」入口，与系统托盘入口共用同一检查逻辑；
/// - 主列表恒定为 4 项等高 32px 条目（打开 DevTools、开启/关闭 AI 远程调试、分隔线、检查更新、关于 Elves）；
/// - 用户要求（2026-12-02）：开启 AI 远程调试后不在帮助菜单中追加顶部状态条或额外菜单项，
///   由 36px 顶栏「帮助」右侧状态区直接展示并支持点击即复制（失败态点击查看原因），同时开启就绪后自动复制。
fn build_help_menu_spec(
    debug_state: &DevtoolsDebugState,
    exiting: bool,
) -> crate::app_menu::PopupMenuSpec {
    use crate::app_menu::{MenuEntry, MenuIcon, PopupMenuSpec};

    let debug_toggle_item = if matches!(debug_state, DevtoolsDebugState::Disabled) {
        MenuEntry::Item {
            id: "help_enable_ai_devtools".into(),
            icon: MenuIcon::AiDebug,
            label: "开启 AI 远程调试".into(),
            tail: Some("仅本次".into()),
            tail_monospace: false,
            enabled: !exiting,
        }
    } else {
        // 用户要求（2026-12-02）：关闭 AI 远程调试经进程内反代热切换即时生效，不重启界面，不再显示“重启界面”尾标。
        MenuEntry::Item {
            id: "help_disable_ai_devtools".into(),
            icon: MenuIcon::Power,
            label: "关闭 AI 远程调试".into(),
            tail: None,
            tail_monospace: false,
            enabled: !exiting,
        }
    };

    PopupMenuSpec {
        width_logical: if elves_core::paths::is_debug_edition() {
            264.0
        } else {
            248.0
        },
        status_strip: None,
        entries: vec![
            MenuEntry::Item {
                id: "help_devtools".into(),
                icon: MenuIcon::DevTools,
                label: "打开 DevTools".into(),
                tail: None,
                tail_monospace: false,
                enabled: true,
            },
            debug_toggle_item,
            MenuEntry::Separator,
            MenuEntry::Item {
                id: "help_check_update".into(),
                icon: MenuIcon::Update,
                label: "检查更新".into(),
                tail: elves_core::paths::is_debug_edition().then(|| "Debug 禁用".into()),
                tail_monospace: false,
                enabled: !exiting && !elves_core::paths::is_debug_edition(),
            },
            MenuEntry::Item {
                id: "help_about".into(),
                icon: MenuIcon::Info,
                label: format!("关于 {TITLE}"),
                tail: Some(crate::updates::format_short_version_with_build(
                    env!("CARGO_PKG_VERSION"),
                    crate::updates::current_build_number(),
                )),
                tail_monospace: true,
                enabled: true,
            },
        ],
    }
}

pub(crate) fn popup_app_menu(
    window: &tauri::Window,
    trigger_button_id: i32,
    anchor_screen_left: i32,
    anchor_screen_bottom: i32,
    anchor_screen_top: i32,
) -> tauri::Result<()> {
    let app = window.app_handle();
    let state = app.state::<ClientState>();
    let theme = app_bar::current_theme(window).unwrap_or_else(|| {
        let dark = window
            .theme()
            .is_ok_and(|value| value == tauri::Theme::Dark);
        crate::appearance::AppBarAppearance::new(dark).theme
    });
    let spec = if trigger_button_id == app_bar::FILE_MENU {
        let ready = !state.starting.load(Ordering::Acquire)
            && !state.lifecycle.is_exiting()
            && !state.adding_folder.load(Ordering::Acquire)
            && state.home.lock().unwrap().is_some();
        build_file_menu_spec(ready)
    } else {
        let debug_state = state.devtools_debug_state.lock().unwrap().clone();
        build_help_menu_spec(&debug_state, state.lifecycle.is_exiting())
    };
    crate::app_menu::show_popup(
        window,
        trigger_button_id,
        anchor_screen_left,
        anchor_screen_bottom,
        anchor_screen_top,
        theme,
        spec,
    )
}

fn open_devtools(app: &tauri::AppHandle) -> tauri::Result<()> {
    show_window(app);
    let content = app
        .get_webview(CONTENT_LABEL)
        .ok_or(tauri::Error::WebviewNotFound)?;
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    content
        .with_webview(move |view| {
            let result = unsafe {
                view.controller()
                    .CoreWebView2()
                    .and_then(|core| core.OpenDevToolsWindow())
            };
            let _ = sender.send(result.map_err(|error| error.to_string()));
        })
        .map_err(|error| tauri::Error::Anyhow(anyhow::anyhow!(error.to_string())))?;
    receiver
        .recv()
        .map_err(|_| tauri::Error::Anyhow(anyhow::anyhow!("DevTools 调用未返回结果")))?
        .map_err(|error| tauri::Error::Anyhow(anyhow::anyhow!(error)))?;
    Ok(())
}

pub(crate) fn report_native_error(window: &tauri::Window, message: &str) {
    let title: Vec<u16> = "Elves\0".encode_utf16().collect();
    let text: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW(
            window
                .hwnd()
                .map_or(std::ptr::null_mut(), |hwnd| hwnd.0 as _),
            text.as_ptr(),
            title.as_ptr(),
            windows_sys::Win32::UI::WindowsAndMessaging::MB_OK
                | windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONERROR,
        );
    }
}

async fn native_message(
    app: &tauri::AppHandle,
    text: String,
    question: bool,
) -> anyhow::Result<bool> {
    let target = app.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let state = target.state::<ClientState>();
        if state.lifecycle.is_exiting() {
            let _ = sender.send(false);
            return;
        }
        let parent = target
            .get_window(WINDOW_LABEL)
            .and_then(|window| window.hwnd().ok());
        let text: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        let result = unsafe {
            MessageBoxW(
                parent.map_or(std::ptr::null_mut(), |hwnd| hwnd.0 as _),
                text.as_ptr(),
                windows_sys::core::w!("Elves"),
                if question {
                    MB_YESNO | MB_ICONINFORMATION | MB_DEFBUTTON2
                } else {
                    MB_OK | MB_ICONINFORMATION
                },
            )
        };
        let _ = sender.send(result == IDYES);
    })?;
    Ok(receiver.await?)
}

fn add_folder(app: &tauri::AppHandle) {
    let state = app.state::<ClientState>();
    if state.lifecycle.is_exiting()
        || state.home.lock().unwrap().is_none()
        || state.adding_folder.swap(true, Ordering::AcqRel)
    {
        return;
    }
    show_window(app);
    let chooser = app.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    if app
        .run_on_main_thread(move || {
            let selected = chooser
                .get_window(WINDOW_LABEL)
                .ok_or("主窗口已关闭".to_owned())
                .and_then(|window| window.hwnd().map_err(|error| error.to_string()))
                .and_then(|hwnd| crate::local_inputs::choose_project_folder(hwnd.0 as isize));
            let _ = sender.send(selected);
        })
        .is_err()
    {
        state.adding_folder.store(false, Ordering::Release);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = async {
            let Some(folder) = receiver.await?.map_err(anyhow::Error::msg)? else {
                return Ok::<(), anyhow::Error>(());
            };
            let value = elves_harness::service_admin_request(
                "addProjectFolder",
                serde_json::json!({"path":folder.to_string_lossy()}),
            )
            .await;
            let id = value["project"]["id"]
                .as_str()
                .context(
                    value["message"]
                        .as_str()
                        .unwrap_or("添加文件夹失败，请重试")
                        .to_owned(),
                )?
                .to_owned();
            *app.state::<ClientState>()
                .project_navigation
                .lock()
                .unwrap() = Some(ProjectNavigation {
                request_id: uuid::Uuid::new_v4().to_string(),
                project_id: id,
            });
            // 通知只是一种唤醒；待打开项目由原生保存并显式确认，页面加载或刷新不会丢失选择。
            if let Some(content) = app.get_webview(CONTENT_LABEL) {
                let _ =
                    content.eval("window.dispatchEvent(new CustomEvent('elves:project-added'));");
            }
            Ok(())
        }
        .await;
        app.state::<ClientState>()
            .adding_folder
            .store(false, Ordering::Release);
        if let Err(error) = result {
            let _ = native_message(&app, format!("添加文件夹失败：{error:#}"), false).await;
        }
    });
}

fn center_about_window(window: &tauri::WebviewWindow, parent: &tauri::Window) -> tauri::Result<()> {
    let parent_position = parent.outer_position()?;
    let parent_size = parent.outer_size()?;
    // 用户要求关于弹窗位于软件中央；先移到主窗口所在屏幕，让跨屏 DPI 更新后再读取实际外框尺寸。
    // 全程使用物理像素，标题栏和边框一并计入；新窗口在定位完成前保持隐藏，避免闪到默认位置。
    window.set_position(parent_position)?;
    let size = window.outer_size()?;
    let mut x =
        i64::from(parent_position.x) + (i64::from(parent_size.width) - i64::from(size.width)) / 2;
    let mut y =
        i64::from(parent_position.y) + (i64::from(parent_size.height) - i64::from(size.height)) / 2;
    if let Some(monitor) = parent.current_monitor()? {
        // 主窗口部分移出屏幕时，仅平移必要距离，保证弹窗仍可在同屏工作区操作。
        let area = monitor.work_area();
        let left = i64::from(area.position.x);
        let top = i64::from(area.position.y);
        x = x.clamp(
            left,
            left + i64::from(area.size.width.saturating_sub(size.width)),
        );
        y = y.clamp(
            top,
            top + i64::from(area.size.height.saturating_sub(size.height)),
        );
    }
    window.set_position(PhysicalPosition::new(x as i32, y as i32))
}

#[tauri::command]
fn client_close_about(
    webview: tauri::Webview,
    state: tauri::State<'_, ClientState>,
) -> Result<(), String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    // “确认”与 Esc 仅关闭/隐藏内置关于窗口自身，不接受目标标签，也不向会话页开放主窗口控制权限。
    if webview.label() != "elves-about"
        || webview.window().label() != "elves-about"
        || url.origin().ascii_serialization() != "http://tauri.localhost"
        || url.path() != "/about.html"
    {
        return Err("只有 Elves 内置关于页可以关闭自身。".into());
    }
    let window = webview.window();
    if state.lifecycle.is_exiting() {
        return window.close().map_err(|error| error.to_string());
    }
    // 非退出期隐藏复用已加载的关于窗口，消除再次打开时的 WebView 创建与页面渲染延迟。
    window.hide().map_err(|error| error.to_string())?;
    restore_parent_focus_after_about_hide(webview.app_handle());
    Ok(())
}

fn restore_parent_focus_after_about_hide(app: &tauri::AppHandle) {
    if let Some(parent) = app.get_window(WINDOW_LABEL)
        && parent.is_visible().unwrap_or(false)
        && !parent.is_minimized().unwrap_or(false)
    {
        let _ = parent.set_focus();
    }
}

fn current_about_dark(parent: &tauri::Window) -> bool {
    app_bar::current_theme(parent).map_or_else(
        || {
            parent
                .theme()
                .is_ok_and(|value| value == tauri::Theme::Dark)
        },
        |theme| theme.dark,
    )
}

fn about_background_color(dark: bool) -> tauri::window::Color {
    if dark {
        tauri::window::Color(23, 23, 23, 255)
    } else {
        tauri::window::Color(255, 255, 255, 255)
    }
}

/// 仅通过 Win32 DWM 属性设置关于窗口的原生标题栏深浅色，禁止调用 `window.set_theme(Some(...))`：
/// - 关于窗口与主窗口共用同一 WebView2 Environment/Profile；
/// - `tauri::Window::set_theme` 会触发 `TaoWindowEvent::ThemeChanged` 并由 `tauri-runtime-wry` 写入静态
///   `SetPreferredColorScheme(LIGHT/DARK)` 落盘污染主窗口共享 Profile，导致独立客户端「自动」主题失效。
fn apply_native_titlebar_dark_mode(window: &tauri::WebviewWindow, dark: bool) {
    use std::mem::size_of;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Dwm::{DWMWA_USE_IMMERSIVE_DARK_MODE, DwmSetWindowAttribute};

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let enabled: i32 = i32::from(dark);
    unsafe {
        let hr = DwmSetWindowAttribute(
            hwnd.0 as HWND,
            DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
            std::ptr::from_ref(&enabled).cast(),
            size_of::<i32>() as u32,
        );
        if hr != 0 {
            // 兼容 Windows 10 1809–1909 使用的旧属性 ID 19。
            let _ = DwmSetWindowAttribute(
                hwnd.0 as HWND,
                19,
                std::ptr::from_ref(&enabled).cast(),
                size_of::<i32>() as u32,
            );
        }
    }
}

fn system_theme_name(theme: tauri::Theme) -> &'static str {
    match theme {
        tauri::Theme::Dark => "dark",
        _ => "light",
    }
}

fn window_system_theme_name(window: &tauri::Window) -> &'static str {
    window.theme().map(system_theme_name).unwrap_or("light")
}

fn about_window_theme_script(dark: bool, prepare_for_show: bool) -> &'static str {
    match (prepare_for_show, dark) {
        (false, true) => "window.__elvesApplyAboutTheme?.('dark');",
        (false, false) => "window.__elvesApplyAboutTheme?.('light');",
        (true, true) => "window.__elvesPrepareAbout?.('dark');",
        (true, false) => "window.__elvesPrepareAbout?.('light');",
    }
}

fn apply_about_window_state(window: &tauri::WebviewWindow, dark: bool, prepare_for_show: bool) {
    apply_native_titlebar_dark_mode(window, dark);
    let _ = window.set_background_color(Some(about_background_color(dark)));
    let _ = window.eval(about_window_theme_script(dark, prepare_for_show));
}

/// 强制共享 WebView2 Profile 的 PreferredColorScheme 保持 AUTO（跟随 Windows 系统深浅主题）：
/// - tauri-runtime-wry 创建 WebView 时会把窗口当前静态主题写成 LIGHT/DARK 而非 AUTO，导致系统切换深浅色时 WebView2 不再触发 prefers-color-scheme 变化；
/// - 关于窗口（elves-about）复用主窗口同一 WebView2 Environment/Profile，若在构建期传入 .theme(Some(Light/Dark)) 也会覆写共享 Profile，污染主窗口的 matchMedia("(prefers-color-scheme: dark)")；
/// - 主窗口、独立窗口与关于窗口在创建后统一把共享 Profile 恢复为 AUTO；关于窗口的原生标题栏与正文仍分别由 window.set_theme 与 data-theme 独立控制。
unsafe fn ensure_webview_auto_color_scheme(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
) -> windows::core::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO, ICoreWebView2_13,
    };
    use windows::core::Interface;
    let Ok(webview13) = core.cast::<ICoreWebView2_13>() else {
        // 旧版 WebView2 运行时不支持 ICoreWebView2_13 时安全跳过，避免阻断窗口初始化。
        return Ok(());
    };
    let profile = unsafe { webview13.Profile()? };
    unsafe { profile.SetPreferredColorScheme(COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO) }
}

fn ensure_about_window(
    app: &tauri::AppHandle,
    parent: &tauri::Window,
    dark: bool,
) -> tauri::Result<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window("elves-about") {
        return Ok(window);
    }
    let mut address = Url::parse("http://tauri.localhost/about.html").unwrap();
    address
        .query_pairs_mut()
        .append_pair("version", &{
            let base = crate::updates::format_version_with_build(
                env!("CARGO_PKG_VERSION"),
                crate::updates::current_build_number(),
            );
            if elves_core::paths::is_debug_edition() {
                format!("{base}-debug")
            } else {
                base
            }
        })
        // 用户要求独立程序可直接对比安装内容；程序版本不变时，用内嵌网页资源版本识别实际构建。
        .append_pair(
            "resourceRevision",
            &elves_assets::resource_revision().to_string(),
        )
        // 用户选定方案 C 关于弹窗跟随当前工作区深浅主题，避免浅色主题下出现硬编码黑窗。
        .append_pair("theme", if dark { "dark" } else { "light" });
    let state = app.state::<ClientState>();
    let shared_environment = state.webview_environment.lock().unwrap().clone();
    let mut builder =
        tauri::WebviewWindowBuilder::new(app, "elves-about", WebviewUrl::External(address))
            .title(format!("关于 {TITLE}"))
            // 用户选定方案 C（双栏工作台极简风）：512×288 逻辑像素（左 152px 品牌栏 + 右侧信息与底栏）。
            .inner_size(512.0, 288.0)
            // 不在 WebviewWindowBuilder 上设静态 .theme(Some(Light/Dark))，避免 tauri-runtime-wry 在构建期把共享 WebView2 Profile
            // 改写为固定 LIGHT/DARK 导致主窗口“自动”模式无法跟随系统主题；原生标题栏深浅色在窗口仍隐藏时由下方 window.set_theme 设置。
            .background_color(about_background_color(dark))
            .resizable(false)
            // 用户要求关于弹窗标题栏只保留关闭，不提供最小化、最大化或拖边缩放。
            .minimizable(false)
            .maximizable(false)
            .skip_taskbar(true)
            .visible(false)
            .on_navigation(|url| {
                if matches!(url.host_str(), Some("tauri.localhost")) {
                    return true;
                }
                open_external(url.clone());
                false
            });
    if let Some(environment) = shared_environment {
        // 复用主窗口已常驻的 WebView2 Environment，避免为小弹窗冷启动独立的 msedgewebview2 进程树；
        // about.html 仅访问 http://tauri.localhost 且 capability 仅授予 about-close，与本机工作区 Cookie 严格跨源隔离。
        builder = builder.with_environment(environment.0);
    } else {
        // 主窗口环境尚未就绪时的兜底路径，数据目录仍收敛在桌面数据目录内。
        builder = builder.data_directory(state.directory.join("about-webview"));
    }
    builder = builder.owner_raw(parent.hwnd()?);
    let window = builder.build()?;
    // 仅通过 DWM 属性设置关于窗口原生标题栏深浅色，不再调用 window.set_theme 防止反向污染共享 WebView2 Profile。
    apply_native_titlebar_dark_mode(&window, dark);
    // 关于弹窗同样屏蔽 WebView2 原生系统右键菜单、禁用普通 F5（仅开放纯 Ctrl+F5），
    // 并恢复共享 Profile 为 AUTO 防止污染主窗口 prefers-color-scheme。
    if let Err(error) = window.with_webview(|webview| unsafe {
        let controller = webview.controller();
        if let Err(error) = register_accelerator_keys(&controller) {
            eprintln!("配置关于窗口 F5 快捷键策略失败：{error}");
        }
        match controller.CoreWebView2() {
            Ok(core) => {
                if let Err(error) = ensure_webview_auto_color_scheme(&core) {
                    eprintln!("恢复关于窗口 WebView2 系统配色策略失败：{error}");
                }
                if let Err(error) = register_context_menu(&core) {
                    eprintln!("屏蔽关于窗口原生右键菜单失败：{error}");
                }
            }
            Err(error) => eprintln!("读取关于窗口 WebView2 核心实例失败：{error}"),
        }
    }) {
        eprintln!("注册关于窗口右键菜单策略失败：{error}");
    }
    // 拦截标题栏关闭按钮：客户端正常运行期间隐藏复用实现秒开，真正退出或安装升级关闭时放行销毁。
    let close_window = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let app = close_window.app_handle();
            if !app.state::<ClientState>().lifecycle.is_exiting() {
                api.prevent_close();
                let _ = close_window.hide();
                restore_parent_focus_after_about_hide(app);
            }
        }
    });
    Ok(window)
}

fn schedule_about_window_prewarm(app: &tauri::AppHandle) {
    let prewarm_app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 避让主窗口冷启动渲染与首屏交互高峰，延后 8 秒再在主线程静默预热隐藏的关于窗口，
        // 避免 1.5s 时恰好撞上工作区 DOM 构建；若用户此前点击「关于 Elves」仍由 ensure_about_window 兜底创建。
        tokio::time::sleep(std::time::Duration::from_secs(8)).await;
        if prewarm_app.state::<ClientState>().lifecycle.is_exiting() {
            return;
        }
        let ui_app = prewarm_app.clone();
        let _ = prewarm_app.run_on_main_thread(move || {
            if ui_app.state::<ClientState>().lifecycle.is_exiting()
                || ui_app.get_webview_window("elves-about").is_some()
            {
                return;
            }
            if let Some(parent) = ui_app.get_window(WINDOW_LABEL) {
                let dark = current_about_dark(&parent);
                if let Err(error) = ensure_about_window(&ui_app, &parent, dark) {
                    eprintln!("静默预热关于窗口失败：{error}");
                }
            }
        });
    });
}

fn open_about(app: &tauri::AppHandle) -> tauri::Result<()> {
    let parent = app
        .get_window(WINDOW_LABEL)
        .ok_or(tauri::Error::WindowNotFound)?;
    // 仅当主窗口处于托盘隐藏或最小化态时才唤回主窗口，避免正常点击顶栏菜单时触发冗余的重绘与焦点抖动。
    if !parent.is_visible().unwrap_or(false) || parent.is_minimized().unwrap_or(false) {
        show_window(app);
    }
    let dark = current_about_dark(&parent);
    let already_exists = app.get_webview_window("elves-about").is_some();
    let window = ensure_about_window(app, &parent, dark)?;
    if already_exists {
        apply_about_window_state(&window, dark, true);
    }
    center_about_window(&window, &parent)?;
    if !window.is_visible().unwrap_or(false) {
        window.show()?;
    }
    window.set_focus()
}

/// 隐藏并关闭客户端窗口前，先向本进程拥有的顶层模态对话框（如原生 MessageBox、文件选择器）
/// 投递 `WM_CLOSE`，解除模态消息循环阻塞，防止退出卡顿或延迟。
fn close_owned_modal_dialogs() {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GW_OWNER, GetWindow, GetWindowThreadProcessId, PostMessageW, WM_CLOSE,
    };

    unsafe extern "system" fn close_modal_proc(
        hwnd: HWND,
        lparam: LPARAM,
    ) -> windows_sys::core::BOOL {
        let target_pid = lparam as u32;
        let mut window_pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut window_pid);
            if window_pid == target_pid && !GetWindow(hwnd, GW_OWNER).is_null() {
                let _ = PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
        1
    }

    let current_pid = std::process::id();
    unsafe {
        let _ = EnumWindows(Some(close_modal_proc), current_pid as LPARAM);
    }
}

/// 在停止 Harness 服务端前先关闭模态弹窗、记住主窗口位置、隐藏/关闭全部客户端窗口并移除托盘图标，
/// 避免后端停服期间客户端界面先变成“连接失败”。
fn hide_and_close_client_windows(app: &tauri::AppHandle) {
    crate::app_menu::close_active();
    close_owned_modal_dialogs();
    persist_all_window_states(app);
    if let Some(window) = app.get_window(WINDOW_LABEL) {
        let _ = window.hide();
        sync_content_webview_visibility(&window, false);
    }
    for (label, window) in app.windows() {
        if label != WINDOW_LABEL {
            let _ = window.hide();
            sync_content_webview_visibility(&window, false);
            let _ = window.close();
        }
    }
    for (label, window) in app.webview_windows() {
        if label != WINDOW_LABEL {
            let _ = window.hide();
            let _ = window.close();
        }
    }
    let _ = app.remove_tray_by_id(TRAY_ID);
}

const INSTALLER_CLOSE_SUBCLASS_ID: usize = 0x454C_5653;

struct InstallerCloseHook {
    app: tauri::AppHandle,
    message: u32,
}

/// 响应安装/卸载程序发来的 `Elves.InstallerCloseClient` 消息：
/// 用户要求（2026-12-01）先关闭 Harness 客户端再关闭服务端，避免客户端变成连接失败。
/// 与 `quit_app` 通过原子生命周期状态严格互斥；必须先成功解除 `OWNED_SERVICE_JOB` 的
/// `KILL_ON_JOB_CLOSE` 绑定，再隐藏/关闭窗口、移除托盘并安排退出。
/// 若解绑失败则回滚状态并保持 UI 完整可用（返回 false），避免退化为无头僵尸进程；
/// 重复收到关闭指令时幂等返回 true，不再重复写盘或安排退出。
fn begin_installer_client_close(app: &tauri::AppHandle) -> bool {
    let state = app.state::<ClientState>();
    match state.lifecycle.begin_installer_close() {
        InstallerCloseTransition::AlreadyClosing => return true,
        InstallerCloseTransition::BlockedByQuit => return false,
        InstallerCloseTransition::Start => {}
    }
    if !elves_harness::detach_owned_service_job() {
        state.lifecycle.rollback_installer_close();
        return false;
    }
    shutdown_ai_devtools_for_exit(app);
    hide_and_close_client_windows(app);
    let exit_app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 先让 SendMessageTimeoutW 收到确认值，再退出客户端进程。
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        exit_app.exit(0);
    });
    true
}

unsafe extern "system" fn installer_close_subclass_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    message: u32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
    id: usize,
    reference: usize,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::WM_NCDESTROY;

    let hook = reference as *mut InstallerCloseHook;
    if message == WM_NCDESTROY {
        unsafe {
            RemoveWindowSubclass(hwnd, Some(installer_close_subclass_proc), id);
            if !hook.is_null() {
                drop(Box::from_raw(hook));
            }
            return DefSubclassProc(hwnd, message, wparam, lparam);
        }
    }
    if !hook.is_null() {
        let hook_ref = unsafe { &*hook };
        // 同时校验消息魔数与状态目录中的短期随机关闭令牌（有效 10 秒），
        // 防止其他本地进程仅凭公开常量触发客户端解绑退出。
        if message == hook_ref.message
            && wparam == elves_core::windows_integration::INSTALLER_CLOSE_CLIENT_MAGIC
            && elves_core::windows_integration::verify_installer_close_token(lparam)
        {
            if begin_installer_client_close(&hook_ref.app) {
                return elves_core::windows_integration::INSTALLER_CLOSE_CLIENT_ACK;
            }
            return 0;
        }
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

fn install_installer_close_hook(
    window: &tauri::Window,
    app: tauri::AppHandle,
) -> tauri::Result<()> {
    let Some(message) = elves_core::windows_integration::installer_close_client_message_id() else {
        return Ok(());
    };
    let hwnd = window.hwnd()?.0 as windows_sys::Win32::Foundation::HWND;
    let hook = Box::into_raw(Box::new(InstallerCloseHook { app, message }));
    let installed = unsafe {
        windows_sys::Win32::UI::Shell::SetWindowSubclass(
            hwnd,
            Some(installer_close_subclass_proc),
            INSTALLER_CLOSE_SUBCLASS_ID,
            hook as usize,
        )
    };
    if installed == 0 {
        unsafe {
            drop(Box::from_raw(hook));
        }
        return Err(tauri::Error::Anyhow(anyhow::anyhow!(
            "无法注册安装关停窗口钩子：{}",
            std::io::Error::last_os_error()
        )));
    }
    Ok(())
}

fn quit_app(app: &tauri::AppHandle) {
    let state = app.state::<ClientState>();
    if !state.lifecycle.begin_quit() {
        return;
    }
    shutdown_ai_devtools_for_exit(app);
    // 先关闭并隐藏所有客户端窗口再停止服务端，避免退出等待期间客户端界面先变成连接失败。
    hide_and_close_client_windows(app);
    if elves_harness::owns_service() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            // 用户要求 Elves 使用本机 Harness；仅回收本客户端拥有的后台，保留未确认回执。
            let result = elves_harness::prepare_service_shutdown("client_exit").await;
            if let Err(error) = result {
                // 用户第三次确认（2026-11-21）：退出一律放行。Harness 没能完成关停确认（无响应、请求失败）时
                // 也照常退出，不再弹窗把用户留在托盘。客户端退出后作业对象回收 Harness；私有 Codex 服务
                // （CREATE_BREAKAWAY_FROM_JOB）和独立本地代理都不在该作业里，执行中的任务不受影响，
                // 未完成的保存由下次启动补偿。原因只写诊断日志。
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "harness.client_exit_pending",
                    serde_json::json!({"message":format!("{error:#}"),"exit":"continued"}),
                );
            }
            // 用户要求（2026-11-21，第二次确认）：退出一律放行。Codex 在执行就留在 Elves 私有服务里继续，
            // 下次启动自动接上；没有执行中的会话时 Codex 一并关闭。
            app.exit(0);
        });
    } else {
        app.exit(0);
    }
}

/// 零重启热开启本次运行态 WebView2 AI 远程调试（不重启前端窗口、不刷新页面、不中断任何后台会话）。
/// 用户要求（2026-12-02）：采用方案 A，启动时 WebView2 已绑定操作系统分配的内部随机回环 CDP 端口；
/// 用户要求（2026-12-04）：开启时优先复用上次成功的对外端口，首次或已被占用时才动态分配，
/// 探活核对 `/json/version` 与 `/json/list` 归属 Elves 后原子写入 `~/.elves/devtools-endpoint.json`。
fn enable_ai_devtools(app: &tauri::AppHandle, spec: crate::devtools_debug::RemoteDebuggingPortArg) {
    let state = app.state::<ClientState>();
    if state.lifecycle.is_exiting() {
        return;
    }
    let seq = state
        .devtools_session_seq
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
    let _ = state
        .devtools_copy_feedback_seq
        .fetch_add(1, Ordering::AcqRel);
    let last_port = *state.last_devtools_port.lock().unwrap();
    let preferred_port = spec.bind_port().or(last_port);
    if let Some(old_proxy) = state.devtools_proxy.lock().unwrap().take() {
        // 固定端口与自动复用都需等本进程旧监听释放，避免把自己的关闭尾迹误判成其他程序占用。
        if preferred_port == Some(old_proxy.port()) {
            old_proxy.shutdown_and_wait(std::time::Duration::from_millis(200));
        } else {
            old_proxy.shutdown();
        }
    }

    let Some(internal_port) = state.internal_cdp_port else {
        let failed_port = preferred_port.unwrap_or(0);
        let reason =
            "启动时未能分配内部 WebView2 调试回环端口，无法在当前会话开启 AI 远程调试。".to_owned();
        {
            let mut debug_state = state.devtools_debug_state.lock().unwrap();
            *debug_state = DevtoolsDebugState::Failed {
                port: failed_port,
                reason: reason.clone(),
            };
            crate::devtools_debug::cleanup_endpoint_for_pid(std::process::id());
        }
        sync_devtools_debug_ui(app);
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "elves.devtools_debug_bind_failed",
            serde_json::json!({
                "port": failed_port,
                "message": reason,
            }),
        );
        return;
    };

    let (proxy_handle, server_fut) =
        match crate::devtools_debug::bind_devtools_proxy(spec, last_port, internal_port) {
            Ok(pair) => pair,
            Err(error) => {
                let failed_port = preferred_port.unwrap_or(0);
                let reason = format!("{error:#}");
                {
                    let mut debug_state = state.devtools_debug_state.lock().unwrap();
                    *debug_state = DevtoolsDebugState::Failed {
                        port: failed_port,
                        reason: reason.clone(),
                    };
                    crate::devtools_debug::cleanup_endpoint_for_pid(std::process::id());
                }
                sync_devtools_debug_ui(app);
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "elves.devtools_debug_bind_failed",
                    serde_json::json!({
                        "port": failed_port,
                        "message": reason,
                    }),
                );
                return;
            }
        };

    let external_port = proxy_handle.port();
    *state.devtools_proxy.lock().unwrap() = Some(proxy_handle);
    tauri::async_runtime::spawn(server_fut);
    {
        let mut debug_state = state.devtools_debug_state.lock().unwrap();
        *debug_state = DevtoolsDebugState::Probing {
            port: external_port,
        };
        crate::devtools_debug::cleanup_endpoint_for_pid(std::process::id());
    }
    sync_devtools_debug_ui(app);
    let _ = elves_core::diagnostic_log::append_diagnostic_log(
        "elves.devtools_debug_enabled",
        serde_json::json!({
            "port": external_port,
            "previousPort": last_port,
            "portMode": match spec {
                crate::devtools_debug::RemoteDebuggingPortArg::Auto if last_port == Some(external_port) => "reused",
                crate::devtools_debug::RemoteDebuggingPortArg::Auto => "ephemeral",
                crate::devtools_debug::RemoteDebuggingPortArg::Fixed(_) => "fixed",
            },
            "restarted": false,
            "pid": std::process::id(),
        }),
    );

    let data_dir = state.directory.clone();
    let probe_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let cancel_app = probe_app.clone();
        let is_cancelled = move || {
            let s = cancel_app.state::<ClientState>();
            s.lifecycle.is_exiting() || s.devtools_session_seq.load(Ordering::Acquire) != seq
        };
        match crate::devtools_debug::probe_devtools_endpoint(external_port, data_dir, is_cancelled)
            .await
        {
            Ok(endpoint) => {
                let state = probe_app.state::<ClientState>();
                let commit_result = {
                    let mut debug_state = state.devtools_debug_state.lock().unwrap();
                    if state.lifecycle.is_exiting()
                        || state.devtools_session_seq.load(Ordering::Acquire) != seq
                    {
                        return;
                    }
                    match crate::devtools_debug::write_endpoint(&endpoint) {
                        Ok(()) => {
                            // 仅当前代次探活成功后更新端口；失败或取消不能覆盖上次可用值。
                            // 磁盘保存失败时仍保留内存值，保证本进程关开复用，并记录原因便于排查跨重启失效。
                            *state.last_devtools_port.lock().unwrap() = Some(endpoint.port);
                            if let Err(error) = crate::devtools_debug::save_last_port(endpoint.port)
                            {
                                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                                    "elves.devtools_debug_port_save_failed",
                                    serde_json::json!({
                                        "port": endpoint.port,
                                        "message": format!("{error:#}"),
                                    }),
                                );
                            }
                            *debug_state = DevtoolsDebugState::Ready {
                                port: endpoint.port,
                                browser_url: endpoint.browser_url.clone(),
                            };
                            Ok(())
                        }
                        Err(write_err) => {
                            let reason = format!("写入调试端点文件失败：{write_err:#}");
                            *debug_state = DevtoolsDebugState::Failed {
                                port: external_port,
                                reason: reason.clone(),
                            };
                            Err(reason)
                        }
                    }
                };
                match commit_result {
                    Ok(()) => {
                        // 在主线程统一应用最新状态并执行自动复制，避免 tokio 线程捕获过期快照造成顶栏乱序。
                        // 用户要求（2026-12-02）：开启 AI 远程调试就绪后自动复制调试地址到剪贴板，
                        // 并支持点击顶栏右侧状态区随时再次复制；自动复制若遇剪贴板暂被占用则静默降级不弹报错框。
                        let ui_app = probe_app.clone();
                        let auto_copy_port = endpoint.port;
                        let auto_copy_url = endpoint.browser_url.clone();
                        let _ = probe_app.run_on_main_thread(move || {
                            let state = ui_app.state::<ClientState>();
                            if state.lifecycle.is_exiting()
                                || state.devtools_session_seq.load(Ordering::Acquire) != seq
                            {
                                return;
                            }
                            sync_devtools_debug_ui_on_main_thread(&ui_app);
                            copy_ai_devtools_url(
                                &ui_app,
                                auto_copy_port,
                                &auto_copy_url,
                                Some(seq),
                                true,
                            );
                        });
                        let _ = elves_core::diagnostic_log::append_diagnostic_log(
                            "elves.devtools_debug_ready",
                            serde_json::json!({
                                "port": endpoint.port,
                                "browserUrl": endpoint.browser_url,
                                "browser": endpoint.browser,
                            }),
                        );
                    }
                    Err(reason) => {
                        sync_devtools_debug_ui(&probe_app);
                        let _ = elves_core::diagnostic_log::append_diagnostic_log(
                            "elves.devtools_debug_probe_failed",
                            serde_json::json!({
                                "port": external_port,
                                "message": reason,
                            }),
                        );
                    }
                }
            }
            Err(error) => {
                let state = probe_app.state::<ClientState>();
                let reason = format!("{error:#}");
                {
                    let mut debug_state = state.devtools_debug_state.lock().unwrap();
                    if state.lifecycle.is_exiting()
                        || state.devtools_session_seq.load(Ordering::Acquire) != seq
                    {
                        return;
                    }
                    *debug_state = DevtoolsDebugState::Failed {
                        port: external_port,
                        reason: reason.clone(),
                    };
                }
                sync_devtools_debug_ui(&probe_app);
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "elves.devtools_debug_probe_failed",
                    serde_json::json!({
                        "port": external_port,
                        "message": reason,
                    }),
                );
            }
        }
    });
}

fn reset_ai_devtools_runtime(state: &ClientState, wait_timeout: Option<std::time::Duration>) {
    let _ = state.devtools_session_seq.fetch_add(1, Ordering::AcqRel);
    let _ = state
        .devtools_copy_feedback_seq
        .fetch_add(1, Ordering::AcqRel);
    if let Some(proxy_handle) = state.devtools_proxy.lock().unwrap().take() {
        match wait_timeout {
            Some(timeout) => proxy_handle.shutdown_and_wait(timeout),
            None => proxy_handle.shutdown(),
        }
    }
    let mut debug_state = state.devtools_debug_state.lock().unwrap();
    *debug_state = DevtoolsDebugState::Disabled;
    crate::devtools_debug::cleanup_endpoint_for_pid(std::process::id());
}

/// 零重启热关闭本次运行态 AI 远程调试：立即取消在途探活、停听对外回环代理、
/// 断开所有活跃调试连接、清理归属本进程的 `devtools-endpoint.json` 并还原顶栏与窗口标题。
fn disable_ai_devtools(app: &tauri::AppHandle) {
    let state = app.state::<ClientState>();
    if state.lifecycle.is_exiting() {
        return;
    }
    // 用户可立即再次开启；短暂等待本进程释放监听，避免自动复用误判为端口冲突。
    reset_ai_devtools_runtime(&state, Some(std::time::Duration::from_millis(200)));
    sync_devtools_debug_ui(app);
    let _ = elves_core::diagnostic_log::append_diagnostic_log(
        "elves.devtools_debug_disabled",
        serde_json::json!({
            "restarted": false,
            "pid": std::process::id(),
        }),
    );
}

/// 进程退出路径统一回收对外回环代理与调试端点文件。
fn shutdown_ai_devtools_for_exit(app: &tauri::AppHandle) {
    let state = app.state::<ClientState>();
    reset_ai_devtools_runtime(&state, None);
}

/// 将 AI 远程调试地址写入系统剪贴板，并在 36px 顶栏短暂显示 1.5s 绿色“已复制”反馈后恢复。
/// - `silent_on_error = true`：用于开启就绪时的自动复制，剪贴板暂被占用时仅写诊断日志不弹错误框；
/// - `silent_on_error = false`：用于用户主动点击顶栏右侧状态区复制，失败时明确弹出错误提示。
fn copy_ai_devtools_url(
    app: &tauri::AppHandle,
    port: u16,
    browser_url: &str,
    expected_session_seq: Option<u64>,
    silent_on_error: bool,
) {
    let state = app.state::<ClientState>();
    if state.lifecycle.is_exiting() {
        return;
    }
    if let Some(expected) = expected_session_seq
        && state.devtools_session_seq.load(Ordering::Acquire) != expected
    {
        return;
    }
    let Some(window) = app.get_window(WINDOW_LABEL) else {
        return;
    };
    let owner_hwnd = window.hwnd().map_or(0isize, |h| h.0 as isize);
    match crate::devtools_debug::copy_text_to_clipboard(owner_hwnd, browser_url) {
        Ok(()) => {
            let feedback_seq = state
                .devtools_copy_feedback_seq
                .fetch_add(1, Ordering::AcqRel)
                .wrapping_add(1);
            let _ = app_bar::set_status(
                &window,
                Some(app_bar::BarStatus {
                    tone: BarStatusTone::Success,
                    text: format!("已复制 127.0.0.1:{port}"),
                    action_id: Some("help_copy_ai_devtools_url".into()),
                }),
            );
            let restore_app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                let ui_app = restore_app.clone();
                let _ = restore_app.run_on_main_thread(move || {
                    let state = ui_app.state::<ClientState>();
                    if state.devtools_copy_feedback_seq.load(Ordering::Acquire) == feedback_seq
                        && !state.lifecycle.is_exiting()
                    {
                        sync_devtools_debug_ui_on_main_thread(&ui_app);
                    }
                });
            });
        }
        Err(error) => {
            if silent_on_error {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "elves.devtools_debug_auto_copy_failed",
                    serde_json::json!({
                        "port": port,
                        "message": format!("{error:#}"),
                    }),
                );
            } else {
                report_native_error(&window, &format!("复制 AI 调试地址失败：{error:#}"));
            }
        }
    }
}

fn sync_devtools_debug_ui_on_main_thread(app: &tauri::AppHandle) {
    let state = app.state::<ClientState>();
    if state.lifecycle.is_exiting() {
        return;
    }
    let snapshot = state.devtools_debug_state.lock().unwrap().clone();
    if let Some(window) = app.get_window(WINDOW_LABEL) {
        let _ = window.set_title(&snapshot.os_window_title());
        let _ = app_bar::set_status(&window, snapshot.status_bar_badge());
    }
}

/// 始终在主线程读取最新 `DevtoolsDebugState` 并同步顶栏与窗口标题，防止后台线程持有陈旧快照造成跨线程乱序覆盖。
fn sync_devtools_debug_ui(app: &tauri::AppHandle) {
    let ui_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        sync_devtools_debug_ui_on_main_thread(&ui_app);
    });
}

fn handle_menu_event(app: &tauri::AppHandle, event: MenuEvent) {
    dispatch_app_menu_action(app, event.id.as_ref());
}

pub(crate) fn dispatch_app_menu_action(app: &tauri::AppHandle, action_id: &str) {
    match action_id {
        "file_add_folder" => add_folder(app),
        "help_devtools" => {
            if let Err(error) = open_devtools(app)
                && let Some(window) = app.get_window(WINDOW_LABEL)
            {
                report_native_error(&window, &format!("无法打开开发者工具：{error}"));
            }
        }
        "help_enable_ai_devtools" => {
            enable_ai_devtools(app, crate::devtools_debug::RemoteDebuggingPortArg::Auto);
        }
        "help_disable_ai_devtools" => disable_ai_devtools(app),
        "help_copy_ai_devtools_url" => {
            let state = app.state::<ClientState>();
            let seq = state.devtools_session_seq.load(Ordering::Acquire);
            let debug_state = state.devtools_debug_state.lock().unwrap().clone();
            if let DevtoolsDebugState::Ready { port, browser_url } = debug_state {
                copy_ai_devtools_url(app, port, &browser_url, Some(seq), false);
            }
        }
        "help_inspect_ai_devtools_error" => {
            let debug_state = app
                .state::<ClientState>()
                .devtools_debug_state
                .lock()
                .unwrap()
                .clone();
            if let DevtoolsDebugState::Failed { port, reason } = debug_state
                && let Some(window) = app.get_window(WINDOW_LABEL)
            {
                let detail = if port == 0 {
                    format!(
                        "AI 远程调试未就绪：\n\n{reason}\n\n请点击「帮助 → 关闭 AI 远程调试」切回正常模式后重试。"
                    )
                } else {
                    format!(
                        "AI 远程调试端口 127.0.0.1:{port} 未就绪：\n\n{reason}\n\n请点击「帮助 → 关闭 AI 远程调试」后重试；重新开启会优先复用上次成功端口，已被占用时自动更换。"
                    )
                };
                report_native_error(&window, &detail);
            }
        }
        "help_about" => {
            if let Err(error) = open_about(app)
                && let Some(window) = app.get_window(WINDOW_LABEL)
            {
                report_native_error(&window, &format!("无法打开关于页面：{error}"));
            }
        }
        "show" => show_window(app),
        "open_manager" => open_manager(app),
        "help_check_update" | "check_update" => {
            show_window(app);
            let coordinator = app.state::<ClientState>().desktop_updates.clone();
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ =
                    desktop_updates::run_check(app_handle, CONTENT_LABEL, coordinator, true).await;
            });
        }
        "quit" => quit_app(app),
        _ => {}
    }
}

fn manager_executable_beside(client: &std::path::Path) -> anyhow::Result<PathBuf> {
    let manager = client.with_file_name(MANAGER_EXECUTABLE);
    anyhow::ensure!(
        manager.is_file(),
        "未找到代理管理器：{}。请重新运行 Elves 安装包修复安装。",
        manager.display()
    );
    Ok(manager)
}

/// 是否已经打开由管理器自身判断（再次启动只唤回原窗口后退出），客户端不跟踪它的进程，
/// 客户端退出也不关闭管理器。
fn launch_manager() -> anyhow::Result<()> {
    use std::process::Stdio;

    let manager = manager_executable_beside(&std::env::current_exe()?)?;
    // 管理器是图形程序，不会弹终端；仍按项目约定经统一无窗口命令工具启动。
    let child = elves_core::process::hidden_command(&manager)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("启动失败：{}", manager.display()))?;
    // 点击托盘菜单时客户端持有前台权限，转给新进程后，管理器窗口（含已打开的那个）才能弹到最前。
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(child.id()) };
    Ok(())
}

fn open_manager(app: &tauri::AppHandle) {
    let Err(error) = launch_manager() else {
        return;
    };
    let message = format!("无法打开代理管理器：{error:#}");
    let _ = elves_core::diagnostic_log::append_diagnostic_log(
        "elves.manager_open_failed",
        serde_json::json!({ "message": message }),
    );
    if let Some(window) = app.get_window(WINDOW_LABEL) {
        report_native_error(&window, &message);
    }
}

const MAX_EXTERNAL_URL_QUEUE: usize = 16;

struct ExternalUrlQueueState {
    pending: std::collections::VecDeque<(u64, Url)>,
    latest_generation: u64,
}

impl ExternalUrlQueueState {
    fn try_enqueue(&mut self, url: Url, limit: usize) -> Option<u64> {
        // 仅在确认入队成功后才递增代际号；满队丢弃不得改动代际号，
        // 避免误中止队列中最后一条合法外链的前台激活等待。
        if self.pending.len() >= limit {
            return None;
        }
        self.latest_generation = self.latest_generation.saturating_add(1);
        let generation = self.latest_generation;
        self.pending.push_back((generation, url));
        Some(generation)
    }
}

struct ExternalUrlQueue {
    shared: Arc<(Mutex<ExternalUrlQueueState>, std::sync::Condvar)>,
    latest_generation: Arc<AtomicU64>,
    worker_started: bool,
}

fn external_url_queue() -> &'static ExternalUrlQueue {
    static QUEUE: std::sync::OnceLock<ExternalUrlQueue> = std::sync::OnceLock::new();
    QUEUE.get_or_init(|| {
        // 单工作线程 + 有界队列串行打开外链：避免连续触发 window.open 时无上限创建 OS 线程及并发争抢前台；
        // 有更新请求成功入队时才递增代际号，自动中止前一个未完成的前台等待，只把最新打开的浏览器标签置顶。
        let shared = Arc::new((
            Mutex::new(ExternalUrlQueueState {
                pending: std::collections::VecDeque::new(),
                latest_generation: 0,
            }),
            std::sync::Condvar::new(),
        ));
        let latest_generation = Arc::new(AtomicU64::new(0));
        let worker_shared = Arc::clone(&shared);
        let worker_latest = Arc::clone(&latest_generation);
        let worker_started = std::thread::Builder::new()
            .name("elves-open-external".into())
            .spawn(move || {
                loop {
                    let (generation, url) = {
                        let (lock, condvar) = &*worker_shared;
                        let mut guard = lock.lock().unwrap_or_else(|poison| poison.into_inner());
                        while guard.pending.is_empty() {
                            guard = condvar
                                .wait(guard)
                                .unwrap_or_else(|poison| poison.into_inner());
                        }
                        guard.pending.pop_front().expect("pending queue checked non-empty")
                    };
                    let request = elves_core::desktop_launch::LaunchRequest {
                        action: elves_core::desktop_launch::LaunchAction::DefaultBrowserUrl {
                            url: url.as_str().to_owned(),
                        },
                        foreground_policy: elves_core::desktop_launch::ForegroundPolicy::BrowserOrSingleInstanceFallback,
                        title_hint: None,
                    };
                    match elves_core::desktop_launch::start_visible_app(&request) {
                        Ok(pending) => {
                            let _ = pending.wait_foreground_while(|| {
                                worker_latest.load(Ordering::Acquire) == generation
                            });
                        }
                        Err(error) => {
                            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                                "elves.external_url_open_failed",
                                serde_json::json!({
                                    "scheme": url.scheme(),
                                    "host": url.host_str(),
                                    "error": error.to_string(),
                                }),
                            );
                        }
                    }
                }
            })
            .is_ok();
        ExternalUrlQueue {
            shared,
            latest_generation,
            worker_started,
        }
    })
}

fn open_external(url: Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    // 远程网页的新窗口只交给默认浏览器打开 HTTP(S)，不执行文件、自定义协议或网页提供的命令行；
    // 经统一 desktop_launch 引擎唤醒并前置浏览器窗口，确保浏览器被遮挡或最小化时也能自动显示在前台。
    let queue = external_url_queue();
    if !queue.worker_started {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "elves.external_url_queue_dropped",
            serde_json::json!({ "reason": "worker thread failed to start" }),
        );
        return;
    }
    let (lock, condvar) = &*queue.shared;
    let enqueued = {
        let mut guard = lock.lock().unwrap_or_else(|poison| poison.into_inner());
        if let Some(generation) = guard.try_enqueue(url, MAX_EXTERNAL_URL_QUEUE) {
            queue.latest_generation.store(generation, Ordering::Release);
            condvar.notify_one();
            true
        } else {
            false
        }
    };
    if !enqueued {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "elves.external_url_queue_dropped",
            serde_json::json!({ "reason": "queue full" }),
        );
    }
}

// 用户要求禁用普通 F5 刷新，仅开放纯 Ctrl+F5 强制刷新；
// 须与前端 assets/harness/features/global-input.js 及 workspace-preview.js 的 keydown 拦截规则同步核对。
fn should_block_f5_accelerator(
    virtual_key: u32,
    ctrl: bool,
    shift: bool,
    alt: bool,
    meta: bool,
) -> bool {
    virtual_key == windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_F5 as u32
        && !(ctrl && !shift && !alt && !meta)
}

unsafe fn register_accelerator_keys(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
) -> windows::core::Result<()> {
    use webview2_com::{
        AcceleratorKeyPressedEventHandler,
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
        },
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
    };

    unsafe {
        let mut token = 0;
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = Default::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                {
                    return Ok(());
                }
                let mut virtual_key = 0;
                args.VirtualKey(&mut virtual_key)?;
                let key_pressed = |vk: u16| (GetKeyState(vk as i32) as u16 & 0x8000) != 0;
                let ctrl = key_pressed(VK_CONTROL);
                let shift = key_pressed(VK_SHIFT);
                let alt = key_pressed(VK_MENU);
                let meta = key_pressed(VK_LWIN) || key_pressed(VK_RWIN);
                if should_block_f5_accelerator(virtual_key, ctrl, shift, alt, meta) {
                    args.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut token,
        )
    }
}

unsafe fn register_context_menu(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
) -> windows::core::Result<()> {
    use webview2_com::{
        ContextMenuRequestedEventHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2_11,
    };
    use windows::core::Interface;

    unsafe {
        let settings = core.Settings()?;
        // 用户选定方案 B 统一右键/复制菜单：保留 WebView2 默认菜单事件派发以便网页 DOM contextmenu 正常触发，
        // 但彻底屏蔽 WebView2 原生系统右键菜单（不再放行原生 copy），由前端 HTML 弹层统一承接正文选区、输入框及各业务右键菜单。
        // 若较旧的 WebView2 Runtime 不支持 ICoreWebView2_11，回退关闭默认右键菜单避免露出原生系统菜单。
        match core.cast::<ICoreWebView2_11>() {
            Ok(core11) => {
                settings.SetAreDefaultContextMenusEnabled(true)?;
                let mut token = 0;
                if let Err(error) = core11.add_ContextMenuRequested(
                    &ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()) };
                        args.SetHandled(true)?;
                        Ok(())
                    })),
                    &mut token,
                ) {
                    let _ = settings.SetAreDefaultContextMenusEnabled(false);
                    return Err(error);
                }
                Ok(())
            }
            Err(_) => settings.SetAreDefaultContextMenusEnabled(false),
        }
    }
}

unsafe fn register_clipboard_read_permission(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    app: tauri::AppHandle,
    window_label: String,
) -> windows::core::Result<()> {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
            COREWEBVIEW2_PERMISSION_STATE_DENY, ICoreWebView2PermissionRequestedEventArgs3,
        },
        PermissionRequestedEventHandler, take_pwstr,
    };
    use windows::core::Interface;

    unsafe {
        let mut token = 0;
        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = Default::default();
                args.PermissionKind(&mut kind)?;
                if kind != COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ {
                    return Ok(());
                }
                // 禁止将单次剪贴板放行/拒绝结果持久化到 WebView2 Profile，
                // 防止后续同源非用户主动脚本绕过校验静默读取剪贴板。
                if let Ok(args3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                    let _ = args3.SetSavesInProfile(false);
                }
                let mut user_initiated = Default::default();
                args.IsUserInitiated(&mut user_initiated)?;
                let mut uri = Default::default();
                args.Uri(&mut uri)?;
                let uri = take_pwstr(uri);
                // 仅允许受信任本机 Harness 来源在用户主动交互（如右键点击 HTML“粘贴”）时读取剪贴板，
                // 非用户主动或非受信任来源必须显式 DENY，防止回落为系统级权限对话框或越权读取。
                let allowed = user_initiated.as_bool()
                    && Url::parse(&uri).is_ok_and(|url| {
                        allows_service_url(&app.state::<ClientState>(), &window_label, &url)
                    });
                if allowed {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                } else {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                }
                Ok(())
            })),
            &mut token,
        )
    }
}

fn restore_content_focus(window: &tauri::Window) {
    let Ok(parent) = window.hwnd() else { return };
    let parent = parent.0 as isize;
    let Some(content) = window
        .app_handle()
        .get_webview(&content_label(window.label()))
    else {
        return;
    };
    // 用户要求切换程序后恢复编辑与粘贴：add_child 模式不会继承 Wry 普通窗口的 WM_SETFOCUS 转发。
    // 在实际执行的 UI 回调内确认前台窗口及焦点，只有焦点停在父窗口时才交还 WebView；
    // 已聚焦的网页控件、原生菜单按钮及其他程序都不能被覆盖，主窗口与独立会话窗口共用此边界。
    let _ = content.with_webview(move |view| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC;
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetFocus;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let parent = parent as windows_sys::Win32::Foundation::HWND;
        if GetForegroundWindow() != parent || GetFocus() != parent {
            return;
        }
        if let Err(error) = view
            .controller()
            .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
        {
            eprintln!("恢复会话页面键盘焦点失败：{error}");
        }
    });
}

fn create_client_window(
    app: &tauri::AppHandle,
    label: &str,
    initial_url: Url,
    cache: Arc<ResourceCache>,
    environment: Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment>,
    clear_service_workers: bool,
    cache_ready: Option<tokio::sync::watch::Sender<bool>>,
) -> tauri::Result<tauri::Window> {
    let state = app.state::<ClientState>();
    let directory = state.directory.clone();
    let main = label == WINDOW_LABEL;
    let debug_state = state.devtools_debug_state.lock().unwrap().clone();
    let os_window_title = if main {
        debug_state.os_window_title()
    } else {
        TITLE.to_owned()
    };
    let window = tauri::window::WindowBuilder::new(app, label)
        .title(&os_window_title)
        .inner_size(1280.0, 860.0)
        .min_inner_size(520.0, 420.0)
        .decorations(false)
        .shadow(true)
        .resizable(true)
        .minimizable(true)
        .maximizable(true)
        .visible(false)
        .build()?;
    // 左侧标题框固定 47px 仅显示“Elves”；AI 远程调试状态通过右侧拖动空白区独立绘制（方案 2 无底框圆点 + 文字）。
    app_bar::install(&window, TITLE, main)?;
    if main {
        let _ = app_bar::set_status(&window, debug_state.status_bar_badge());
    }
    let webview_dir = directory.join("webview");
    // 用户要求独立桌面客户端「自动」主题严格跟随 Windows 真实系统深浅色（与手机 App 光感/时间逻辑独立）：
    // 在 theme-bridge.js 执行前注入初始系统主题，避免共享 WebView2 Profile 历史缓存或建窗竞态导致首帧误判浅/深色。
    let initial_system_theme = window_system_theme_name(&window);
    let initial_system_theme_script =
        format!("window.__ELVES_NATIVE_SYSTEM_THEME__={initial_system_theme:?};");
    let build_content_builder =
        |env: Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment>| {
            let navigation_app = app.clone();
            let navigation_window = label.to_owned();
            let mut content_builder = tauri::webview::WebviewBuilder::new(
                content_label(label),
                WebviewUrl::External(Url::parse("about:blank").expect("valid blank URL")),
            )
            // 用户要求新程序窗口沿用同一登录状态；内容共用用户目录，窗口、原生应用顶栏与资源快照分别管理。
            // 全 frame 前置注入 CACHE_BOOTSTRAP 屏蔽 Service Worker 并暴露原生缓存标记，
            // 既免去异步 AddScriptToExecuteOnDocumentCreated 往返，又确保未来升级 wry 后子 frame 仍保持防 SW。
            .data_directory(webview_dir.clone())
            .initialization_script_for_all_frames(crate::native_cache::CACHE_BOOTSTRAP)
            .initialization_script(&initial_system_theme_script)
            .initialization_script(include_str!("../../web/theme-bridge.js"))
            .initialization_script(include_str!("../../web/local-inputs-bridge.js"))
            .initialization_script(include_str!("../../web/diagnostics-bridge.js"))
            // 用户要求编辑框接收图片、文件和目录拖入；保留 HTML 拖放，不能让窗口级处理抢走 DOM 目录入口。
            .disable_drag_drop_handler()
            .on_navigation(move |url| {
                if url.as_str() == "about:blank" || main && settings::is_startup_page(url) {
                    return true;
                }
                if allows_service_url(
                    &navigation_app.state::<ClientState>(),
                    &navigation_window,
                    url,
                ) {
                    return true;
                }
                open_external(url.clone());
                false
            })
            .on_new_window(|url, _| {
                open_external(url);
                tauri::webview::NewWindowResponse::Deny
            });
            if !main {
                // 页面标题变化在主线程回调；只改自身窗口的原生标题（任务栏、Alt+Tab），不向网页开放窗口命令。
                content_builder = content_builder.on_document_title_changed(|webview, title| {
                    if let Some(title) = window_title_from_document(&title) {
                        let _ = webview.window().set_title(&title);
                    }
                });
            }
            if let Some(environment) = env {
                // 子窗口与主窗口共享登录 Cookie、IndexedDB 和资源 profile；必须复用同一 WebView2 环境。
                content_builder = content_builder.with_environment(environment);
            } else if main && let Some(internal_port) = state.internal_cdp_port {
                // 开启/关闭 AI 远程调试不得重启客户端；内部调试端口仍动态分配，对外端口另行记忆与复用。
                // 主窗口 WebView2 启动时始终使用系统动态分配的内部回环 CDP 端口（保留 Wry 默认禁用项，
                // 不传 `--remote-allow-origins=*`）；对外代理默认关闭，待用户在「帮助」菜单开启后按需转发。
                // 独立会话窗口复用主窗口 Environment，天然纳入同一 CDP 目标列表。
                content_builder = content_builder.additional_browser_args(
                    &crate::devtools_debug::webview_additional_browser_args(internal_port),
                );
            }
            if main {
                content_builder = content_builder
                    .initialization_script(include_str!("../../web/unread-bridge.js"));
            }
            content_builder
        };
    let content = if main && environment.is_none() {
        // 快速关闭重开或升级后，旧 msedgewebview2.exe 可能存在短暂目录释放尾迹（触发 0x8007139F）；
        // 主窗口对共享 UserDataFolder 初始化提供有界重试，避免偶发启动报错。
        let retry_delays_ms = [300u64, 600, 1000];
        let mut attempt = 0usize;
        loop {
            match window.add_child(
                build_content_builder(None),
                tauri::LogicalPosition::new(0.0, app_bar::HEIGHT),
                tauri::LogicalSize::new(1280.0, 860.0 - app_bar::HEIGHT),
            ) {
                Ok(view) => break view,
                Err(error) if attempt < retry_delays_ms.len() => {
                    let delay = std::time::Duration::from_millis(retry_delays_ms[attempt]);
                    attempt += 1;
                    let _ = elves_core::diagnostic_log::append_diagnostic_log(
                        "elves.webview_init_retry",
                        serde_json::json!({
                            "attempt": attempt,
                            "error": error.to_string(),
                        }),
                    );
                    let _ =
                        crate::devtools_debug::wait_for_webview_dir_release(&webview_dir, delay);
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                Err(error) => return Err(error),
            }
        }
    } else {
        window.add_child(
            build_content_builder(environment),
            tauri::LogicalPosition::new(0.0, app_bar::HEIGHT),
            tauri::LogicalSize::new(1280.0, 860.0 - app_bar::HEIGHT),
        )?
    };
    // 主窗口、独立会话窗口、文件预览窗口及其中 iframe 彻底屏蔽原生系统右键菜单，改由前端统一 HTML 菜单承接；
    // 禁用普通 F5 刷新、仅开放纯 Ctrl+F5 强制刷新；
    // 同步对受信任本机来源的用户主动剪贴板读取放行，避免点击 HTML“粘贴”弹出系统权限对话框。
    // 与主窗口 SharedWebviewEnvironment 保存合并为单次 with_webview 回调，减少建窗期 COM 派发。
    let permission_app = app.clone();
    let permission_window = label.to_owned();
    content.with_webview(move |webview| unsafe {
        if main {
            *permission_app
                .state::<ClientState>()
                .webview_environment
                .lock()
                .unwrap() = Some(SharedWebviewEnvironment(webview.environment()));
            schedule_about_window_prewarm(&permission_app);
        }
        let controller = webview.controller();
        if let Err(error) = register_accelerator_keys(&controller) {
            eprintln!("配置 WebView2 F5 快捷键策略失败：{error}");
        }
        match controller.CoreWebView2() {
            Ok(core) => {
                if let Err(error) = ensure_webview_auto_color_scheme(&core) {
                    eprintln!("配置 WebView2 跟随系统深浅配色失败：{error}");
                }
                if let Err(error) = register_context_menu(&core) {
                    eprintln!("屏蔽原生右键菜单失败：{error}");
                }
                if let Err(error) = register_clipboard_read_permission(
                    &core,
                    permission_app.clone(),
                    permission_window.clone(),
                ) {
                    eprintln!("配置本机剪贴板读取权限失败：{error}");
                }
            }
            Err(error) => eprintln!("读取 WebView2 核心实例失败：{error}"),
        }
    })?;
    install_navigation_recovery(&content, cache.clone())?;
    // 一次性 SW 清理标记存入 webview_dir，与 WebView2 Profile 生命周期绑定；替换/恢复 webview/ 目录后会重新清理旧 SW。
    let sw_clear_marker = clear_service_workers.then(|| webview_dir.join("sw-cleared-v1"));
    let initial_navigation_claimed = main.then(|| state.initial_navigation_claimed.clone());
    crate::native_cache::install(
        &content,
        cache,
        initial_url,
        clear_service_workers,
        sw_clear_marker,
        cache_ready,
        initial_navigation_claimed,
    )?;
    let event_window = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_) => {
            if main {
                remember_window(&event_window, false);
            } else {
                remember_independent_window(&event_window, false);
            }
        }
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            let minimized = event_window.is_minimized().unwrap_or(false);
            let window_visible = event_window.is_visible().unwrap_or(false);
            if minimized {
                sync_content_webview_visibility(&event_window, false);
            } else if window_visible {
                sync_content_webview_visibility(&event_window, true);
            }
            let _ = layout_webviews(&event_window);
            if main {
                remember_window(&event_window, false);
            } else {
                remember_independent_window(&event_window, false);
            }
        }
        WindowEvent::Focused(active) => {
            app_bar::set_active(&event_window, *active);
            if *active {
                if !main {
                    let state = event_window.app_handle().state::<ClientState>();
                    let seq = state.focus_sequence.fetch_add(1, Ordering::SeqCst) + 1;
                    if let Some(entry) = state
                        .session_windows
                        .lock()
                        .unwrap()
                        .get_mut(event_window.label())
                    {
                        entry.last_focused_seq = seq;
                    }
                }
                if event_window.is_visible().unwrap_or(false)
                    && !event_window.is_minimized().unwrap_or(false)
                {
                    sync_content_webview_visibility(&event_window, true);
                }
                restore_content_focus(&event_window);
            }
        }
        WindowEvent::ThemeChanged(theme) => {
            let system_theme = system_theme_name(*theme);
            let label_for_theme = event_window.label().to_owned();
            let app = event_window.app_handle().clone();
            let target_app = app.clone();
            // tauri-runtime-wry 会在用户 WindowEvent::ThemeChanged 回调之后将共享 WebView2 Profile 覆写为静态 DARK/LIGHT；
            // 排队到下一轮主线程事件循环立即拉回 AUTO，并向本窗口网页推送最新的 Windows 真实系统深浅色。
            let _ = app.run_on_main_thread(move || {
                if let Some(content_view) = target_app.get_webview(&content_label(&label_for_theme))
                {
                    let _ = content_view.with_webview(|webview| unsafe {
                        if let Ok(core) = webview.controller().CoreWebView2() {
                            let _ = ensure_webview_auto_color_scheme(&core);
                        }
                    });
                    let _ = content_view.eval(format!(
                        "window.__ELVES_SET_SYSTEM_THEME__?.({system_theme:?});"
                    ));
                }
            });
        }
        WindowEvent::CloseRequested { api, .. } if main => {
            let app = event_window.app_handle();
            if !app.state::<ClientState>().lifecycle.is_exiting() {
                // 主窗口关闭继续收进托盘；独立窗口关闭只销毁自身，不停止后台会话，也不改主窗口位置。
                // 先隐藏顶层窗口再通知子 WebView2 SetIsVisible(false)：避免先撤走 WebView Surface 闪现空白底板，
                // 且 SW_HIDE 不触发 WM_SIZE 或 Focused(true)，不会反向恢复可见态。
                api.prevent_close();
                remember_window(&event_window, true);
                let _ = event_window.hide();
                sync_content_webview_visibility(&event_window, false);
            }
        }
        WindowEvent::CloseRequested { .. } if !main => {
            // OPT-019：常规单窗关闭前（HWND 仍有效）持久化该独立窗口几何至对应类型槽位；
            // 整体退出阶段已由 hide_and_close_client_windows 按最后活跃顺序统一落盘，跳过单窗写盘避免乱序覆盖。
            let app = event_window.app_handle();
            if !app.state::<ClientState>().lifecycle.is_exiting() {
                remember_independent_window(&event_window, true);
            }
        }
        WindowEvent::Destroyed if !main => {
            let state = event_window.app_handle().state::<ClientState>();
            state
                .content_webview_visible
                .lock()
                .unwrap()
                .remove(event_window.label());
            state
                .session_windows
                .lock()
                .unwrap()
                .remove(event_window.label());
            state
                .titlebar_theme
                .lock()
                .unwrap()
                .remove(event_window.label());
        }
        _ => {}
    });
    Ok(window)
}

pub fn run(
    remote_debugging_port_spec: Option<crate::devtools_debug::RemoteDebuggingPortArg>,
) -> anyhow::Result<()> {
    let last_devtools_port = match crate::devtools_debug::load_last_port() {
        Ok(port) => port,
        Err(error) => {
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "elves.devtools_debug_port_load_failed",
                serde_json::json!({ "message": format!("{error:#}") }),
            );
            None
        }
    };
    // 用户要求（2026-12-04）：跨重启优先复用上次对外端口，但不能自动开启调试。
    // 内部端口仍动态分配，并避让 CLI 显式端口或上次成功端口，避免自己抢占待复用端口；
    // 若系统回环端口分配异常，不影响正常打开工作区，仅在用户主动开启 AI 远程调试时报错提示。
    let internal_cdp_port = match crate::devtools_debug::pick_ephemeral_loopback_port_excluding(
        remote_debugging_port_spec
            .and_then(|spec| spec.bind_port())
            .or(last_devtools_port),
    ) {
        Ok(port) => Some(port),
        Err(error) => {
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "elves.devtools_internal_port_failed",
                serde_json::json!({ "message": format!("{error:#}") }),
            );
            None
        }
    };
    let app = tauri::Builder::default()
        // 用户要求再次启动唤回托盘中的同一窗口，不额外创建客户端进程或连接；
        // 若二次启动显式传入 `--remote-debugging-port`，未开启时直接零重启热开启，已开启且指定不同固定端口时明确提示。
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            show_window(app);
            if let Some(raw_port) =
                crate::devtools_debug::extract_raw_remote_debugging_port_arg(&args)
            {
                match crate::devtools_debug::parse_remote_debugging_port_spec(&args) {
                    Err(error) => {
                        let notify_app = app.clone();
                        let message = format!("AI 远程调试命令行参数无效：{error}");
                        tauri::async_runtime::spawn(async move {
                            let _ = native_message(&notify_app, message, false).await;
                        });
                    }
                    Ok(Some(spec)) => {
                        let current_state = app
                            .state::<ClientState>()
                            .devtools_debug_state
                            .lock()
                            .unwrap()
                            .clone();
                        match current_state {
                            DevtoolsDebugState::Disabled | DevtoolsDebugState::Failed { .. } => {
                                enable_ai_devtools(app, spec);
                            }
                            DevtoolsDebugState::Ready { port, .. }
                            | DevtoolsDebugState::Probing { port } => {
                                let different_fixed_port = matches!(
                                    spec,
                                    crate::devtools_debug::RemoteDebuggingPortArg::Fixed(req)
                                        if req != port
                                );
                                if different_fixed_port {
                                    let arg_label = format!("--remote-debugging-port={raw_port}");
                                    let message = format!(
                                        "Elves 已在运行并已开启 AI 远程调试（当前端口 127.0.0.1:{port}），新的命令行参数 {arg_label} 未切换端口。\n\n如需改用其他端口，请先点击主窗口顶栏「帮助 → 关闭 AI 远程调试」后再重试。"
                                    );
                                    let notify_app = app.clone();
                                    tauri::async_runtime::spawn(async move {
                                        let _ = native_message(&notify_app, message, false).await;
                                    });
                                }
                            }
                        }
                    }
                    Ok(None) => {}
                }
            }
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
            client_close_about
        ])
        .on_menu_event(handle_menu_event)
        .setup(move |app| {
            // 用户要求桌面客户端数据统一收敛到 `~/.elves/desktop`，不再在启动时直接回退读写
            // 旧版 `%LOCALAPPDATA%\com.elves.app`；旧数据由安装包阶段单向同步。
            let directory = crate::devtools_debug::resolve_desktop_data_dir()?;
            std::fs::create_dir_all(&directory)?;
            #[cfg(feature = "debug-edition")]
            let debug_gui_lock = elves_core::debug_baseline::acquire_debug_gui_lock(
                &elves_core::paths::default_app_state_dir(),
            )
            .ok();
            // 启动时先清理上次异常退出可能残留的旧调试端点文件，防止 AI 读到过期端口。
            crate::devtools_debug::cleanup_stale_endpoint();
            let settings = settings::load(&directory.join("settings.json"))?;
            let cache = ResourceCache::new(directory.join("web-resources"))?;
            let (cache_ready_tx, cache_ready_rx) = tokio::sync::watch::channel(false);
            let desktop_updates = Arc::new(DesktopUpdateCoordinator::new(directory.clone()));
            app.manage(ClientState {
                directory: directory.clone(),
                #[cfg(feature = "debug-edition")]
                _debug_gui_lock: debug_gui_lock,
                settings: Mutex::new(settings.clone()),
                home: Mutex::new(None),
                devtools_debug_state: Mutex::new(DevtoolsDebugState::Disabled),
                internal_cdp_port,
                last_devtools_port: Mutex::new(last_devtools_port),
                devtools_proxy: Mutex::new(None),
                devtools_session_seq: AtomicU64::new(0),
                devtools_copy_feedback_seq: AtomicU64::new(0),
                webview_environment: Mutex::new(None),
                lifecycle: LifecycleState::new(),
                starting: AtomicBool::new(false),
                startup_error: Mutex::new(None),
                navigation_id: AtomicU64::new(0),
                titlebar_theme: Mutex::new(HashMap::new()),
                unread_badge: Mutex::new(None),
                content_webview_visible: Mutex::new(HashMap::new()),
                session_windows: Mutex::new(HashMap::new()),
                window_sequence: AtomicU64::new(1),
                focus_sequence: AtomicU64::new(0),
                cache: cache.clone(),
                cache_ready: cache_ready_rx,
                initial_navigation_claimed: Arc::new(AtomicBool::new(false)),
                adding_folder: AtomicBool::new(false),
                project_navigation: Mutex::new(None),
                desktop_identity: tokio::sync::Mutex::new(None),
                desktop_updates: desktop_updates.clone(),
            });
            // Windows Tauri 本地资源默认 Origin；先完成原生缓存接管，再打开内置启动页并准备本机 Harness。
            let home = Url::parse("http://tauri.localhost/index.html")?;
            let window = create_client_window(
                app.handle(),
                WINDOW_LABEL,
                home,
                cache,
                None,
                true,
                Some(cache_ready_tx),
            )?;
            install_installer_close_hook(&window, app.handle().clone())?;
            // 用户要求独立程序不显示“连接”“窗口”菜单栏；窗口唤回、代理管理器、检查更新和退出统一保留在托盘。
            install_tray(app)?;
            restore_window(&window, &settings)?;
            if let Some(spec) = remote_debugging_port_spec {
                enable_ai_devtools(app.handle(), spec);
            }
            let startup_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = open_workspace(startup_app).await;
            });
            // 用户要求“随 Elves 启动”独立拉起本地代理并在客户端存活期间守护：
            // 放在单实例门禁和主窗口展示之后异步执行，不阻塞建窗、不拖慢二次唤回，也避免在 T0 与主界面争抢冷启 I/O。
            // 用户要求（2026-12-11）：Debug 并存版跳过拉起与守护 45221 本地代理，直接复用正式版已在运行的代理服务，避免互相干扰。
            #[cfg(not(feature = "debug-edition"))]
            tauri::async_runtime::spawn(async move {
                if let Ok(executable) = std::env::current_exe() {
                    if let Err(error) =
                        elves_core::local_proxy_service::ensure_service_process(&executable).await
                    {
                        let _ = elves_core::diagnostic_log::append_diagnostic_log(
                            "elves.local_proxy_start_failed",
                            serde_json::json!({"message":format!("{error:#}")}),
                        );
                    }
                    if let Err(error) =
                        elves_core::local_proxy_service::spawn_supervisor(executable)
                    {
                        let _ = elves_core::diagnostic_log::append_diagnostic_log(
                            "elves.local_proxy_supervisor_failed",
                            serde_json::json!({"message":format!("{error}")}),
                        );
                    }
                }
            });
            let update_app = app.handle().clone();
            let exit_probe_app = app.handle().clone();
            desktop_updates::spawn_background_tasks(
                update_app,
                CONTENT_LABEL,
                desktop_updates,
                move || exit_probe_app.state::<ClientState>().lifecycle.is_exiting(),
            );
            Ok(())
        })
        .build({
            #[cfg(not(feature = "debug-edition"))]
            {
                tauri::generate_context!()
            }
            #[cfg(feature = "debug-edition")]
            {
                tauri::generate_context!("tauri.debug.conf.json")
            }
        })?;
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
            shutdown_ai_devtools_for_exit(app);
            persist_all_window_states(app);
        }
    });
    Ok(())
}

pub fn show_startup_error(message: &str) {
    let title: Vec<u16> = TITLE.encode_utf16().chain(Some(0)).collect();
    let text: Vec<u16> =
        format!("Elves 启动失败：{message}\n\n请确认 Microsoft Edge WebView2 Runtime 已安装。")
            .encode_utf16()
            .chain(Some(0))
            .collect();
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            windows_sys::Win32::UI::WindowsAndMessaging::MB_OK
                | windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONERROR,
        );
    }
}

#[cfg(test)]
mod window_title_tests {
    use super::window_title_from_document;

    #[test]
    fn independent_window_title_follows_page_title_but_ignores_addresses_and_blank_pages() {
        assert_eq!(
            window_title_from_document("修复登录 · Elves").as_deref(),
            Some(if elves_core::paths::is_debug_edition() {
                "修复登录 · Elves Debug"
            } else {
                "修复登录 · Elves"
            })
        );
        assert_eq!(
            window_title_from_document("  说明.md \n · 变更\t· Elves ").as_deref(),
            Some(if elves_core::paths::is_debug_edition() {
                "说明.md · 变更 · Elves Debug"
            } else {
                "说明.md · 变更 · Elves"
            })
        );
        for title in [
            "",
            "   \n\t",
            "about:blank",
            "http://127.0.0.1:45222/",
            "https://remote.example.com/?sessionWindow=1",
        ] {
            assert_eq!(window_title_from_document(title), None, "{title:?}");
        }
        let long = "长".repeat(500);
        assert_eq!(
            window_title_from_document(&long).unwrap().chars().count(),
            200
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manager_is_resolved_beside_the_client_executable() {
        let directory = tempfile::tempdir().unwrap();
        let client = directory.path().join("elves.exe");
        let missing = manager_executable_beside(&client).unwrap_err();
        assert!(missing.to_string().contains(MANAGER_EXECUTABLE));
        let manager = directory.path().join(MANAGER_EXECUTABLE);
        std::fs::write(&manager, b"").unwrap();
        assert_eq!(manager_executable_beside(&client).unwrap(), manager);
    }

    fn restore_geometry(
        state: &WindowState,
        monitors: &[(i32, i32, u32, u32, f64)],
        fallback_scale: f64,
    ) -> elves_core::window_state::RestoreGeometry {
        let rects: Vec<elves_core::window_state::MonitorRect> = monitors
            .iter()
            .copied()
            .map(elves_core::window_state::MonitorRect::from)
            .collect();
        elves_core::window_state::restore_geometry(
            state,
            &rects,
            fallback_scale,
            WindowBoundsConstraints::ELVES_CLIENT,
        )
    }

    #[test]
    fn restore_geometry_preserves_same_monitor_size_and_position() {
        let state = WindowState {
            width: 900.0,
            height: 700.0,
            x: Some(100),
            y: Some(80),
            maximized: false,
        };
        let restored = restore_geometry(&state, &[(0, 0, 1920, 1080, 1.0)], 1.0);
        assert_eq!(
            restored,
            elves_core::window_state::RestoreGeometry {
                width: 900,
                height: 700,
                position: Some((100, 80)),
                scale: 1.0,
            }
        );
    }

    #[test]
    fn restore_geometry_uses_target_monitor_dpi_without_moving_visible_window() {
        let state = WindowState {
            width: 1000.0,
            height: 800.0,
            x: Some(2000),
            y: Some(100),
            maximized: false,
        };
        let restored = restore_geometry(&state, &[(1920, 0, 2560, 1440, 1.5)], 1.0);
        assert_eq!(
            restored,
            elves_core::window_state::RestoreGeometry {
                width: 1500,
                height: 1200,
                position: Some((2000, 100)),
                scale: 1.5,
            }
        );
    }

    #[test]
    fn restore_geometry_fits_current_monitor_and_centers_offscreen_position() {
        let mut state = WindowState {
            width: 1400.0,
            height: 900.0,
            x: Some(1700),
            y: Some(900),
            maximized: false,
        };
        let restored = restore_geometry(&state, &[(0, 0, 1920, 1080, 1.0)], 1.0);
        assert_eq!(
            restored,
            elves_core::window_state::RestoreGeometry {
                width: 1400,
                height: 900,
                position: Some((520, 180)),
                scale: 1.0,
            }
        );
        state.x = Some(4000);
        assert_eq!(
            restore_geometry(&state, &[(0, 0, 1920, 1080, 1.0)], 1.0).position,
            None
        );
    }

    #[test]
    fn independent_window_slots_inherit_main_size_on_first_open_and_pick_latest_focused_on_exit() {
        let mut settings = Settings::default();
        settings.window = WindowState {
            width: 1360.0,
            height: 900.0,
            x: Some(120),
            y: Some(80),
            maximized: true,
        };

        // 首次打开无记忆时，两类独立窗口均继承主窗口逻辑尺寸且居中、非最大化。
        let first_session =
            initial_independent_window_state(&settings, IndependentWindowKind::Session);
        assert_eq!(
            first_session,
            WindowState {
                width: 1360.0,
                height: 900.0,
                x: None,
                y: None,
                maximized: false,
            }
        );
        let first_preview =
            initial_independent_window_state(&settings, IndependentWindowKind::Preview);
        assert_eq!(first_preview, first_session);

        // 写入对应槽位后各自独立记忆，互不覆盖主窗口。
        let saved_session = WindowState {
            width: 960.0,
            height: 720.0,
            x: Some(300),
            y: Some(150),
            maximized: false,
        };
        let saved_preview = WindowState {
            width: 1100.0,
            height: 820.0,
            x: Some(2000),
            y: Some(100),
            maximized: true,
        };
        store_independent_window_slot(
            &mut settings,
            IndependentWindowKind::Session,
            saved_session.clone(),
        );
        store_independent_window_slot(
            &mut settings,
            IndependentWindowKind::Preview,
            saved_preview.clone(),
        );
        assert_eq!(
            initial_independent_window_state(&settings, IndependentWindowKind::Session),
            saved_session
        );
        assert_eq!(
            initial_independent_window_state(&settings, IndependentWindowKind::Preview),
            saved_preview
        );
        assert_eq!(settings.window.x, Some(120));

        // 退出前按同类窗口最近激活序号选举，不受 HashMap 遍历顺序影响。
        let dir = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(dir.path().to_path_buf()).unwrap();
        let origin = Url::parse("http://127.0.0.1:45223/").unwrap().origin();
        let mut active = HashMap::new();
        active.insert(
            "session-1".into(),
            SessionWindow {
                origin: origin.clone(),
                cache: cache.clone(),
                kind: IndependentWindowKind::Session,
                window_state: WindowState {
                    width: 800.0,
                    height: 600.0,
                    x: Some(100),
                    y: Some(100),
                    maximized: false,
                },
                last_focused_seq: 2,
            },
        );
        active.insert(
            "session-2".into(),
            SessionWindow {
                origin: origin.clone(),
                cache: cache.clone(),
                kind: IndependentWindowKind::Session,
                window_state: saved_session.clone(),
                last_focused_seq: 5,
            },
        );
        active.insert(
            "session-3".into(),
            SessionWindow {
                origin,
                cache,
                kind: IndependentWindowKind::Preview,
                window_state: saved_preview.clone(),
                last_focused_seq: 3,
            },
        );
        assert_eq!(
            select_latest_independent_states(&active),
            (Some(saved_session), Some(saved_preview))
        );
    }

    #[test]
    fn lifecycle_state_enforces_mutual_exclusion_idempotency_and_rollback() {
        let state = LifecycleState::new();
        assert!(!state.is_exiting());

        // 安装器关闭与常规退出严格互斥；解绑失败可安全回滚回运行态。
        assert_eq!(
            state.begin_installer_close(),
            InstallerCloseTransition::Start
        );
        assert!(state.is_exiting());
        assert!(!state.begin_quit());
        assert_eq!(
            state.begin_installer_close(),
            InstallerCloseTransition::AlreadyClosing
        );

        state.rollback_installer_close();
        assert!(!state.is_exiting());

        // 常规退出一旦开始，安装器关闭不能抢占。
        assert!(state.begin_quit());
        assert!(state.is_exiting());
        assert!(!state.begin_quit());
        assert_eq!(
            state.begin_installer_close(),
            InstallerCloseTransition::BlockedByQuit
        );

        assert_eq!(DevtoolsDebugState::Disabled.os_window_title(), "Elves");
        assert_eq!(DevtoolsDebugState::Disabled.status_bar_badge(), None);
        let ready = DevtoolsDebugState::Ready {
            port: 54321,
            browser_url: "http://127.0.0.1:54321".into(),
        };
        assert_eq!(ready.os_window_title(), "Elves · AI 调试 127.0.0.1:54321");
        assert_eq!(
            ready.status_bar_badge(),
            Some(app_bar::BarStatus {
                tone: BarStatusTone::Warning,
                text: "AI 调试 · 127.0.0.1:54321".into(),
                action_id: Some("help_copy_ai_devtools_url".into()),
            })
        );
        let failed = DevtoolsDebugState::Failed {
            port: 54321,
            reason: "port busy".into(),
        };
        assert_eq!(failed.os_window_title(), "Elves · AI 调试端口未就绪");
        assert_eq!(
            failed.status_bar_badge(),
            Some(app_bar::BarStatus {
                tone: BarStatusTone::Error,
                text: "AI 调试端口未就绪（127.0.0.1:54321）".into(),
                action_id: Some("help_inspect_ai_devtools_error".into()),
            })
        );
        let failed_unbound = DevtoolsDebugState::Failed {
            port: 0,
            reason: "no internal port".into(),
        };
        assert_eq!(
            failed_unbound.status_bar_badge(),
            Some(app_bar::BarStatus {
                tone: BarStatusTone::Error,
                text: "AI 调试未就绪".into(),
                action_id: Some("help_inspect_ai_devtools_error".into()),
            })
        );
        let probing = DevtoolsDebugState::Probing { port: 54321 };
        assert_eq!(
            probing.status_bar_badge(),
            Some(app_bar::BarStatus {
                tone: BarStatusTone::Warning,
                text: "AI 调试 · 检测中 127.0.0.1:54321".into(),
                action_id: None,
            })
        );
    }

    #[test]
    fn help_menu_spec_keeps_four_items_without_status_strip_in_all_states() {
        use crate::app_menu::MenuEntry;

        let item_ids = |spec: &crate::app_menu::PopupMenuSpec| -> Vec<String> {
            spec.entries
                .iter()
                .filter_map(|entry| match entry {
                    MenuEntry::Item { id, .. } => Some(id.clone()),
                    MenuEntry::Separator => None,
                })
                .collect()
        };

        let disabled = build_help_menu_spec(&DevtoolsDebugState::Disabled, false);
        assert!(disabled.status_strip.is_none());
        assert_eq!(
            item_ids(&disabled),
            vec![
                "help_devtools",
                "help_enable_ai_devtools",
                "help_check_update",
                "help_about",
            ]
        );

        let probing = build_help_menu_spec(&DevtoolsDebugState::Probing { port: 54321 }, false);
        assert!(probing.status_strip.is_none());
        assert_eq!(
            item_ids(&probing),
            vec![
                "help_devtools",
                "help_disable_ai_devtools",
                "help_check_update",
                "help_about",
            ]
        );

        let ready = build_help_menu_spec(
            &DevtoolsDebugState::Ready {
                port: 54321,
                browser_url: "http://127.0.0.1:54321".into(),
            },
            false,
        );
        assert!(ready.status_strip.is_none());
        assert_eq!(
            item_ids(&ready),
            vec![
                "help_devtools",
                "help_disable_ai_devtools",
                "help_check_update",
                "help_about",
            ]
        );
        // 零重启热切换不再显示“重启界面”尾标。
        assert!(matches!(
            &ready.entries[1],
            MenuEntry::Item {
                id,
                tail: None,
                ..
            } if id == "help_disable_ai_devtools"
        ));
        assert!(matches!(
            &ready.entries[3],
            MenuEntry::Item {
                id,
                label,
                enabled,
                ..
            } if id == "help_check_update"
                && label == "检查更新"
                && *enabled == !elves_core::paths::is_debug_edition()
        ));

        let failed = build_help_menu_spec(
            &DevtoolsDebugState::Failed {
                port: 54321,
                reason: "timeout".into(),
            },
            false,
        );
        assert!(failed.status_strip.is_none());
        assert_eq!(
            item_ids(&failed),
            vec![
                "help_devtools",
                "help_disable_ai_devtools",
                "help_check_update",
                "help_about",
            ]
        );

        // 退出中禁用检查更新与 AI 调试切换，防止退出过程中触发新任务。
        let exiting = build_help_menu_spec(&DevtoolsDebugState::Disabled, true);
        assert!(matches!(
            &exiting.entries[3],
            MenuEntry::Item {
                id,
                enabled: false,
                ..
            } if id == "help_check_update"
        ));
    }

    #[test]
    fn external_url_queue_drop_does_not_advance_latest_generation() {
        let mut state = ExternalUrlQueueState {
            pending: std::collections::VecDeque::new(),
            latest_generation: 0,
        };
        let url_a = Url::parse("https://example.com/a").unwrap();
        let url_b = Url::parse("https://example.com/b").unwrap();
        let url_c = Url::parse("https://example.com/c").unwrap();

        assert_eq!(state.try_enqueue(url_a, 2), Some(1));
        assert_eq!(state.try_enqueue(url_b, 2), Some(2));
        assert_eq!(state.try_enqueue(url_c, 2), None);
        assert_eq!(state.latest_generation, 2);
        assert_eq!(state.pending.len(), 2);
    }

    #[test]
    fn f5_accelerator_blocks_plain_and_non_ctrl_combos_only_allows_ctrl_f5() {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_F5, VK_R};

        let f5 = VK_F5 as u32;
        assert!(should_block_f5_accelerator(f5, false, false, false, false));
        assert!(should_block_f5_accelerator(f5, false, true, false, false));
        assert!(should_block_f5_accelerator(f5, false, false, true, false));
        assert!(should_block_f5_accelerator(f5, false, false, false, true));
        assert!(should_block_f5_accelerator(f5, true, true, false, false));
        assert!(should_block_f5_accelerator(f5, true, false, true, false));
        assert!(should_block_f5_accelerator(f5, true, false, false, true));
        assert!(
            !should_block_f5_accelerator(f5, true, false, false, false),
            "纯 Ctrl+F5 必须放行以允许强制刷新"
        );
        assert!(!should_block_f5_accelerator(
            VK_R as u32,
            true,
            false,
            false,
            false
        ));
    }

    #[test]
    fn about_window_theme_script_matches_mode_and_theme() {
        let cases = [
            (false, false, "window.__elvesApplyAboutTheme?.('light');"),
            (true, false, "window.__elvesApplyAboutTheme?.('dark');"),
            (false, true, "window.__elvesPrepareAbout?.('light');"),
            (true, true, "window.__elvesPrepareAbout?.('dark');"),
        ];
        for (dark, prepare_for_show, expected) in cases {
            assert_eq!(
                about_window_theme_script(dark, prepare_for_show),
                expected,
                "dark={dark}, prepare_for_show={prepare_for_show}"
            );
        }
    }

    #[tokio::test]
    async fn reset_ai_devtools_runtime_handles_wait_and_non_blocking_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(dir.path().join("web-resources")).unwrap();
        let (_tx, rx) = tokio::sync::watch::channel(true);
        let state = ClientState {
            directory: dir.path().to_path_buf(),
            #[cfg(feature = "debug-edition")]
            _debug_gui_lock: None,
            settings: Mutex::new(Settings::default()),
            home: Mutex::new(None),
            devtools_debug_state: Mutex::new(DevtoolsDebugState::Disabled),
            internal_cdp_port: None,
            last_devtools_port: Mutex::new(None),
            devtools_proxy: Mutex::new(None),
            devtools_session_seq: AtomicU64::new(0),
            devtools_copy_feedback_seq: AtomicU64::new(0),
            webview_environment: Mutex::new(None),
            lifecycle: LifecycleState::new(),
            starting: AtomicBool::new(false),
            startup_error: Mutex::new(None),
            navigation_id: AtomicU64::new(0),
            titlebar_theme: Mutex::new(HashMap::new()),
            unread_badge: Mutex::new(None),
            content_webview_visible: Mutex::new(HashMap::new()),
            session_windows: Mutex::new(HashMap::new()),
            window_sequence: AtomicU64::new(1),
            focus_sequence: AtomicU64::new(0),
            cache,
            cache_ready: rx,
            initial_navigation_claimed: Arc::new(AtomicBool::new(false)),
            adding_folder: AtomicBool::new(false),
            project_navigation: Mutex::new(None),
            desktop_identity: tokio::sync::Mutex::new(None),
            desktop_updates: Arc::new(DesktopUpdateCoordinator::new(dir.path().to_path_buf())),
        };
        let cases = [
            ("wait_200ms", Some(std::time::Duration::from_millis(200))),
            ("non_blocking", None),
        ];
        for (idx, (label, wait_timeout)) in cases.into_iter().enumerate() {
            let upstream =
                crate::devtools_debug::pick_ephemeral_loopback_port_excluding(None).unwrap();
            let (proxy_handle, server_fut) = crate::devtools_debug::bind_devtools_proxy(
                crate::devtools_debug::RemoteDebuggingPortArg::Auto,
                None,
                upstream,
            )
            .unwrap();
            let port = proxy_handle.port();
            let server_task = tokio::spawn(server_fut);
            *state.devtools_proxy.lock().unwrap() = Some(proxy_handle);
            *state.devtools_debug_state.lock().unwrap() = DevtoolsDebugState::Ready {
                port,
                browser_url: format!("http://127.0.0.1:{port}"),
            };

            reset_ai_devtools_runtime(&state, wait_timeout);

            let expected_seq = (idx + 1) as u64;
            assert_eq!(
                state.devtools_session_seq.load(Ordering::Acquire),
                expected_seq,
                "{label}"
            );
            assert_eq!(
                state.devtools_copy_feedback_seq.load(Ordering::Acquire),
                expected_seq,
                "{label}"
            );
            assert!(state.devtools_proxy.lock().unwrap().is_none(), "{label}");
            assert_eq!(
                *state.devtools_debug_state.lock().unwrap(),
                DevtoolsDebugState::Disabled,
                "{label}"
            );
            tokio::time::timeout(std::time::Duration::from_secs(2), server_task)
                .await
                .unwrap()
                .unwrap();
        }
    }
}
