mod commands;

use anyhow::Context;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use tauri::{Manager, WindowEvent};

use elves_core::window_state::{
    WindowBoundsConstraints, WindowState, apply_restored_window_geometry, load_window_state_file,
    sample_native_window, save_window_state_file,
};

static COMMAND_SERIAL: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static REVISION_CACHE: OnceLock<Mutex<Option<CachedRevision>>> = OnceLock::new();
const WINDOW_LOCK_FILE: &str = "manager-window.lock";
// OPT-019（用户确认）：独立代理管理器窗口状态存于桌面数据目录的独立文件，
// 避免与业务共享 `settings.json` 混写，也避免与 Elves 主客户端并发写 `desktop/settings.json` 冲突。
const MANAGER_WINDOW_STATE_FILE: &str = "manager-window.json";

#[derive(Clone, PartialEq, Eq)]
struct RevisionFingerprint {
    exists: bool,
    len: u64,
    modified: Option<SystemTime>,
}

#[derive(Clone)]
struct CachedRevision {
    fingerprint: RevisionFingerprint,
    revision: String,
}

fn command_serial() -> &'static tokio::sync::Mutex<()> {
    COMMAND_SERIAL.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn revision_cache() -> &'static Mutex<Option<CachedRevision>> {
    REVISION_CACHE.get_or_init(|| Mutex::new(None))
}

fn read_revision_fingerprint(path: &Path) -> anyhow::Result<RevisionFingerprint> {
    match fs::metadata(path) {
        Ok(meta) => Ok(RevisionFingerprint {
            exists: true,
            len: meta.len(),
            modified: meta.modified().ok(),
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RevisionFingerprint {
            exists: false,
            len: 0,
            modified: None,
        }),
        Err(error) => Err(error.into()),
    }
}

/// 独立代理管理器已与 CLI 配置文件解耦，修订号仅基于 Elves `settings.json` 计算，
/// 用于发现外部写入冲突，不再读取或改动 `~/.codex/config.toml` 或 `auth.json`。
/// 经同一打开文件句柄采集元数据指纹并读出全部字节计算 SHA-256，确保缓存指纹与哈希来自同一快照。
fn revision_fresh() -> anyhow::Result<String> {
    use std::io::Read;
    let path = elves_core::paths::default_settings_path();
    let (fingerprint, bytes) = match fs::File::open(&path) {
        Ok(mut file) => {
            let meta = file.metadata()?;
            let mut bytes = Vec::with_capacity(meta.len().min(4 * 1024 * 1024) as usize);
            file.read_to_end(&mut bytes)?;
            let fingerprint = RevisionFingerprint {
                exists: true,
                len: bytes.len() as u64,
                modified: meta.modified().ok(),
            };
            (fingerprint, bytes)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (
            RevisionFingerprint {
                exists: false,
                len: 0,
                modified: None,
            },
            Vec::new(),
        ),
        Err(error) => return Err(error.into()),
    };
    let computed = elves_core::settings::compute_settings_revision(&bytes);
    if let Ok(mut guard) = revision_cache().lock() {
        *guard = Some(CachedRevision {
            fingerprint,
            revision: computed.clone(),
        });
    }
    Ok(computed)
}

fn invalidate_revision_cache() {
    if let Ok(mut guard) = revision_cache().lock() {
        *guard = None;
    }
}

/// 只读路径按文件 `(exists, len, modified)` 复用修订号，避免高频轮询和首屏并发命令重复读盘计算 SHA-256。
fn revision_cached() -> anyhow::Result<String> {
    let path = elves_core::paths::default_settings_path();
    let fingerprint = read_revision_fingerprint(&path)?;
    if let Ok(guard) = revision_cache().lock()
        && let Some(cached) = guard.as_ref()
        && cached.fingerprint == fingerprint
    {
        return Ok(cached.revision.clone());
    }
    revision_fresh()
}

fn argument<T: DeserializeOwned>(args: &Value, key: &str) -> anyhow::Result<T> {
    serde_json::from_value(
        args.get(key)
            .cloned()
            .with_context(|| format!("缺少参数：{key}"))?,
    )
    .with_context(|| format!("参数无效：{key}"))
}

fn is_write(command: &str) -> bool {
    matches!(command, "save_settings" | "import_ccs_providers")
}

#[tauri::command]
async fn manager_command(command: String, payload: Value) -> Result<Value, String> {
    let write = is_write(&command);
    let load_settings = command == "load_settings";
    let snapshot_command = write || load_settings;
    let _serial = if snapshot_command {
        Some(command_serial().lock().await)
    } else {
        None
    };
    // 写命令必须携带字符串 revision，缺失/null/非字符串直接按乐观锁冲突拒绝，绝不免校验写盘。
    let expected_revision = if write {
        Some(
            payload["revision"]
                .as_str()
                .ok_or_else(|| elves_core::settings::SettingsRevisionConflict.to_string())?,
        )
    } else {
        None
    };
    // 写命令将 expected_revision 透传至 SettingsStore::transform_with_expected_revision 在单次读盘上原子校验并落盘；
    // 15 秒冲突轮询（settings_revision）实时读盘校验；其他高频只读命令复用元数据缓存避免并发重复读盘。
    let before = if snapshot_command {
        None
    } else if command == "settings_revision" {
        Some(revision_fresh().map_err(|error| format!("读取配置版本失败：{error:#}"))?)
    } else {
        Some(revision_cached().map_err(|error| format!("读取配置版本失败：{error:#}"))?)
    };
    let args = &payload["args"];
    let result = match command.as_str() {
        "load_settings" => {
            serde_json::to_value(commands::load_settings()).map_err(|e| e.to_string())
        }
        "settings_revision" => Ok(json!({"status": "ok"})),
        "save_settings" => {
            let settings = argument(args, "settings").map_err(|error| error.to_string())?;
            let revision = expected_revision
                .ok_or_else(|| elves_core::settings::SettingsRevisionConflict.to_string())?;
            let outcome = commands::save_settings(settings, revision).await?;
            serde_json::to_value(outcome).map_err(|e| e.to_string())
        }
        "probe_relay_protocols" => {
            let profile = argument(args, "profile").map_err(|error| error.to_string())?;
            let model = args.get("model").and_then(Value::as_str).map(str::to_owned);
            serde_json::to_value(commands::probe_relay_protocols(profile, model).await)
                .map_err(|e| e.to_string())
        }
        "load_ccs_providers" => {
            serde_json::to_value(commands::load_ccs_providers()).map_err(|e| e.to_string())
        }
        "import_ccs_providers" => {
            let revision = expected_revision
                .ok_or_else(|| elves_core::settings::SettingsRevisionConflict.to_string())?;
            let outcome = commands::import_ccs_providers(revision)?;
            serde_json::to_value(outcome).map_err(|e| e.to_string())
        }
        "list_active_relay_models" => {
            let force_refresh = args
                .get("forceRefresh")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            serde_json::to_value(commands::list_active_relay_models(force_refresh).await)
                .map_err(|e| e.to_string())
        }
        "local_proxy_status" => {
            let include_summary = args
                .get("includeSummary")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            serde_json::to_value(commands::local_proxy_status(include_summary).await)
                .map_err(|e| e.to_string())
        }
        "read_local_proxy_logs" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::read_local_proxy_logs(request).await)
                .map_err(|e| e.to_string())
        }
        "read_local_proxy_log_detail" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::read_local_proxy_log_detail(request).await)
                .map_err(|e| e.to_string())
        }
        "clear_local_proxy_logs" => serde_json::to_value(commands::clear_local_proxy_logs().await)
            .map_err(|e| e.to_string()),
        _ => Err(format!("不支持的管理命令：{command}")),
    }?;
    let mut result = result;
    if result.is_object() {
        // load_settings / save_settings / import_ccs_providers 遵守同源快照契约：
        // 成功或带权威回读时已附带同源 revision；若磁盘损坏/不可读导致 status="failed" 且无权威 revision，
        // 绝不兜底调用 revision_fresh() 把损坏文件哈希嫁接到空响应上。
        let has_authoritative_revision = result
            .get("revision")
            .and_then(Value::as_str)
            .is_some_and(|rev| !rev.is_empty());
        if snapshot_command {
            if write {
                invalidate_revision_cache();
            }
            if !has_authoritative_revision
                && result.get("status").and_then(Value::as_str) != Some("failed")
            {
                let after =
                    revision_fresh().map_err(|error| format!("读取配置版本失败：{error:#}"))?;
                result["revision"] = json!(after);
            }
        } else {
            result["revision"] = json!(before.unwrap_or_default());
        }
    }
    Ok(result)
}

#[tauri::command]
async fn ensure_proxy_service() -> Result<Value, String> {
    let executable =
        std::env::current_exe().map_err(|error| format!("读取管理器路径失败：{error}"))?;
    let settings = elves_core::settings::SettingsStore::default()
        .load()
        .map_err(|error| format!("读取本地代理设置失败：{error:#}"))?;
    match elves_core::local_proxy_service::ensure_service_process_for_settings(
        &executable,
        &settings,
    )
    .await
    .map_err(|error| format!("{error:#}"))?
    {
        elves_core::local_proxy_service::EnsureServiceResult::Disabled => {
            Ok(json!({"status":"disabled","managed":false}))
        }
        elves_core::local_proxy_service::EnsureServiceResult::AlreadyRunning => {
            Ok(json!({"status":"running","managed":false}))
        }
        elves_core::local_proxy_service::EnsureServiceResult::Started { process_id } => {
            let _ =
                elves_core::local_proxy_service::sync_after_settings_change(&executable, &settings)
                    .await;
            Ok(json!({"status":"started","managed":true,"processId":process_id}))
        }
    }
}

pub fn run_proxy_service() -> anyhow::Result<()> {
    elves_core::local_proxy_service::run_service_process()
}

// 用户要求（2026-11-29）：同一时间只能打开一个代理管理器，托盘、开始菜单等任何入口再次打开都只唤回原窗口。
struct WindowInstanceLock {
    _file: fs::File,
}

fn try_lock_window_instance(directory: &Path) -> std::io::Result<Option<fs::File>> {
    fs::create_dir_all(directory)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join(WINDOW_LOCK_FILE))?;
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(file)),
        Err(error)
            if error.kind() == std::io::ErrorKind::WouldBlock
                || matches!(error.raw_os_error(), Some(32 | 33)) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

#[cfg(any(target_os = "macos", test))]
fn resolve_enclosing_app_bundle(executable: &Path) -> Option<PathBuf> {
    // `.app` 包标准结构：`<Parent>/<Name>.app/Contents/MacOS/<binary>`。
    let macos_dir = executable.parent()?;
    if macos_dir.file_name().and_then(|n| n.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|n| n.to_str()) != Some("Contents") {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let is_app = bundle_dir
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
    is_app.then(|| bundle_dir.to_path_buf())
}

#[cfg(target_os = "macos")]
fn reopen_existing_macos_app() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let Some(bundle) = resolve_enclosing_app_bundle(&exe) else {
        return false;
    };
    if !bundle.is_dir() {
        return false;
    }
    // 经 LaunchServices 发送 Reopen 事件唤回已运行实例（不创建新进程），兜底 /tmp socket 失效或瞬态竞态场景。
    elves_core::process::hidden_command("/usr/bin/open")
        .arg("-a")
        .arg(&bundle)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn window_instance_lock_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("manager-window-lock")
        .setup(|app, _| {
            match try_lock_window_instance(&elves_core::paths::default_app_state_dir()) {
                Ok(Some(file)) => {
                    app.manage(WindowInstanceLock { _file: file });
                }
                Ok(None) => {
                    #[cfg(target_os = "macos")]
                    if !reopen_existing_macos_app() {
                        report_already_open();
                    }
                    #[cfg(not(target_os = "macos"))]
                    report_already_open();
                    std::process::exit(0);
                }
                Err(error) => {
                    let _ = elves_core::diagnostic_log::append_diagnostic_log(
                        "manager.window_lock_failed",
                        json!({ "message": error.to_string() }),
                    );
                }
            }
            Ok(())
        })
        .build()
}

#[cfg(windows)]
fn report_already_open() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MB_ICONINFORMATION, MB_OK, MB_SETFOREGROUND, MessageBoxW,
    };
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            windows_sys::core::w!("代理管理器已经打开，请从任务栏切换到已打开的窗口。"),
            windows_sys::core::w!("Elves 代理管理器"),
            MB_OK | MB_ICONINFORMATION | MB_SETFOREGROUND,
        );
    }
}

#[cfg(not(windows))]
fn report_already_open() {
    eprintln!("Elves 代理管理器已经打开。");
}

struct ManagerWindowMemory {
    path: PathBuf,
    state: Mutex<WindowState>,
    #[cfg(target_os = "macos")]
    exiting: AtomicBool,
}

#[cfg(any(target_os = "macos", test))]
fn should_intercept_manager_close(is_macos: bool, exiting: bool) -> bool {
    is_macos && !exiting
}

#[cfg(any(target_os = "macos", test))]
fn manager_background_for_theme(dark: bool) -> (u8, u8, u8, u8) {
    if dark {
        (24, 24, 24, 255)
    } else {
        (248, 250, 252, 255)
    }
}

#[cfg(target_os = "macos")]
const MANAGER_TRAY_ID: &str = "elves-manager";
#[cfg(target_os = "macos")]
const MANAGER_MENU_SHOW_ID: &str = "manager_show_main";
#[cfg(target_os = "macos")]
const MANAGER_MENU_RELOAD_ID: &str = "manager_reload";
#[cfg(target_os = "macos")]
const MANAGER_MENU_QUIT_ID: &str = "manager_quit";

fn default_manager_window_state() -> WindowState {
    WindowState::with_default_size(
        WindowBoundsConstraints::ELVES_MANAGER.default_width,
        WindowBoundsConstraints::ELVES_MANAGER.default_height,
    )
}

fn manager_window_state_path() -> PathBuf {
    elves_core::paths::default_desktop_data_dir().join(MANAGER_WINDOW_STATE_FILE)
}

fn load_manager_window_state(path: &Path) -> WindowState {
    match load_window_state_file(path, default_manager_window_state()) {
        Ok(state) => state,
        Err(error) => {
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "manager.window_state_load_failed",
                json!({ "path": path.to_string_lossy(), "message": error.to_string() }),
            );
            default_manager_window_state()
        }
    }
}

fn manager_window_hwnd(window: &tauri::WebviewWindow) -> isize {
    #[cfg(windows)]
    {
        window.hwnd().map_or(0isize, |h| h.0 as isize)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        0
    }
}

elves_core::define_tauri_window_adapter!(
    ManagerWindowAdapter,
    tauri::WebviewWindow,
    manager_window_hwnd
);

fn sample_manager_window_state(window: &tauri::WebviewWindow, target: &mut WindowState) {
    sample_native_window(
        &ManagerWindowAdapter(window),
        target,
        WindowBoundsConstraints::ELVES_MANAGER,
    );
}

fn remember_manager_window(window: &tauri::WebviewWindow, persist: bool) {
    let app = window.app_handle();
    let Some(memory) = app.try_state::<ManagerWindowMemory>() else {
        return;
    };
    let snapshot = {
        let mut current = memory.state.lock().unwrap();
        sample_manager_window_state(window, &mut current);
        persist.then(|| current.clone())
    };
    if let Some(state) = snapshot
        && let Err(error) = save_window_state_file(&memory.path, &state)
    {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "manager.window_state_save_failed",
            json!({ "path": memory.path.to_string_lossy(), "message": error.to_string() }),
        );
    }
}

fn restore_manager_window(window: &tauri::WebviewWindow, state: &WindowState) -> tauri::Result<()> {
    apply_restored_window_geometry(
        &ManagerWindowAdapter(window),
        state,
        &[],
        WindowBoundsConstraints::ELVES_MANAGER,
    )
}

#[cfg(target_os = "macos")]
fn sync_macos_manager_appearance(window: &tauri::WebviewWindow, theme: tauri::Theme) {
    let dark = matches!(theme, tauri::Theme::Dark);
    let (r, g, b, a) = manager_background_for_theme(dark);
    let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, a)));
}

fn mark_manager_exiting_and_remember(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(memory) = app.try_state::<ManagerWindowMemory>() {
        memory.exiting.store(true, Ordering::Release);
    }
    if let Some(window) = app.get_webview_window("main") {
        remember_manager_window(&window, true);
    }
}

#[cfg(target_os = "macos")]
fn quit_macos_manager(app: &tauri::AppHandle) {
    mark_manager_exiting_and_remember(app);
    app.exit(0);
}

#[cfg(target_os = "macos")]
fn build_macos_manager_menu(app: &tauri::App) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

    let app_submenu = Submenu::with_items(
        app,
        "Elves 代理管理器",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("关于 Elves 代理管理器"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("隐藏 Elves 代理管理器"))?,
            &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
            &PredefinedMenuItem::show_all(app, Some("全部显示"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                MANAGER_MENU_QUIT_ID,
                "退出 Elves 代理管理器",
                true,
                Some("CmdOrCtrl+Q"),
            )?,
        ],
    )?;

    // 标准 macOS 编辑菜单是 WKWebView 内 ⌘C / ⌘V / ⌘X / ⌘Z / ⌘⇧Z / ⌘A 快捷键正常工作的必需条件。
    let edit_submenu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("撤销"))?,
            &PredefinedMenuItem::redo(app, Some("重做"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some("剪切"))?,
            &PredefinedMenuItem::copy(app, Some("拷贝"))?,
            &PredefinedMenuItem::paste(app, Some("粘贴"))?,
            &PredefinedMenuItem::select_all(app, Some("全选"))?,
        ],
    )?;

    let view_submenu = Submenu::with_items(
        app,
        "显示",
        true,
        &[
            &MenuItem::with_id(
                app,
                MANAGER_MENU_RELOAD_ID,
                "重新加载",
                true,
                Some("CmdOrCtrl+R"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, Some("切换全屏"))?,
        ],
    )?;

    let window_submenu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("最小化"))?,
            &PredefinedMenuItem::maximize(app, Some("缩放"))?,
            &PredefinedMenuItem::bring_all_to_front(app, Some("前置全部窗口"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some("关闭窗口"))?,
        ],
    )?;

    Menu::with_items(
        app,
        &[&app_submenu, &edit_submenu, &view_submenu, &window_submenu],
    )
}

#[cfg(target_os = "macos")]
fn build_macos_manager_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item = MenuItem::with_id(
        app,
        MANAGER_MENU_SHOW_ID,
        "显示 Elves 代理管理器",
        true,
        None::<&str>,
    )?;
    let reload_item =
        MenuItem::with_id(app, MANAGER_MENU_RELOAD_ID, "重新加载", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(
        app,
        MANAGER_MENU_QUIT_ID,
        "退出 Elves 代理管理器",
        true,
        None::<&str>,
    )?;
    let tray_menu = Menu::with_items(app, &[&show_item, &reload_item, &quit_item])?;

    let tray_icon = tauri::image::Image::new_owned(
        elves_core::macos_env::macos_tray_template_rgba_44(),
        elves_core::macos_env::MACOS_TRAY_TEMPLATE_SIZE,
        elves_core::macos_env::MACOS_TRAY_TEMPLATE_SIZE,
    );
    let _ = TrayIconBuilder::with_id(MANAGER_TRAY_ID)
        .menu(&tray_menu)
        .tooltip("Elves 代理管理器")
        .icon(tray_icon)
        .icon_as_template(true)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn focus_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        // 先解除 macOS `Cmd+H` 应用级隐藏（NSApplication.unhide），否则单窗 `show`/`set_focus` 无法恢复显示。
        let _ = app.show();
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            // macOS 上 tauri-plugin-single-instance 从 Tokio 异步监听任务回调，统一调度回 AppKit 主线程恢复并聚焦原窗口。
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                focus_main_window(&handle);
            });
        }))
        .plugin(window_instance_lock_plugin())
        .invoke_handler(tauri::generate_handler![
            manager_command,
            ensure_proxy_service
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                let menu = build_macos_manager_menu(app)?;
                app.set_menu(menu)?;
                app.on_menu_event(|app_handle, event| match event.id().as_ref() {
                    MANAGER_MENU_SHOW_ID => focus_main_window(app_handle),
                    MANAGER_MENU_RELOAD_ID => {
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let _ = window.reload();
                        }
                    }
                    MANAGER_MENU_QUIT_ID => quit_macos_manager(app_handle),
                    _ => {}
                });
                build_macos_manager_tray(app)?;
            }
            let state_path = manager_window_state_path();
            let saved = load_manager_window_state(&state_path);
            app.manage(ManagerWindowMemory {
                path: state_path,
                state: Mutex::new(saved.clone()),
                #[cfg(target_os = "macos")]
                exiting: AtomicBool::new(false),
            });
            let window = app
                .get_webview_window("main")
                .ok_or(tauri::Error::WindowNotFound)?;
            #[cfg(target_os = "macos")]
            if let Ok(theme) = window.theme() {
                sync_macos_manager_appearance(&window, theme);
            }
            let _ = restore_manager_window(&window, &saved);
            let event_window = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::Moved(_)
                | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. } => {
                    remember_manager_window(&event_window, false);
                }
                #[cfg(target_os = "macos")]
                WindowEvent::ThemeChanged(theme) => {
                    sync_macos_manager_appearance(&event_window, *theme);
                }
                WindowEvent::CloseRequested { api, .. } => {
                    remember_manager_window(&event_window, true);
                    #[cfg(target_os = "macos")]
                    {
                        let exiting = event_window
                            .app_handle()
                            .try_state::<ManagerWindowMemory>()
                            .is_some_and(|memory| memory.exiting.load(Ordering::Acquire));
                        if should_intercept_manager_close(true, exiting) {
                            // 对齐 Elves 主客户端：macOS 点击关闭按钮或 Cmd+W 时隐藏收进托盘/Dock，保留上次几何尺寸。
                            api.prevent_close();
                            let _ = event_window.hide();
                        }
                    }
                    #[cfg(not(target_os = "macos"))]
                    let _ = api;
                }
                _ => {}
            });
            window.show()?;
            remember_manager_window(&window, false);
            window.set_focus()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Elves 代理管理器启动失败");
    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            // 单窗代理管理器无论是红灯隐藏、Cmd+H 隐藏、最小化还是位于其他 Space，点击 Dock 或 open -a 均可靠唤回并聚焦原窗口。
            focus_main_window(app);
        }
        tauri::RunEvent::ExitRequested { .. } => {
            mark_manager_exiting_and_remember(app);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_manager_window_can_hold_the_instance_lock() {
        let directory = tempfile::tempdir().unwrap();
        let first = try_lock_window_instance(directory.path())
            .unwrap()
            .expect("first instance takes the lock");
        assert!(
            try_lock_window_instance(directory.path())
                .unwrap()
                .is_none()
        );
        drop(first);
        assert!(
            try_lock_window_instance(directory.path())
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn manager_window_state_uses_separate_desktop_file_and_manager_constraints() {
        let state_path = manager_window_state_path();
        assert_eq!(
            state_path.file_name().and_then(|n| n.to_str()),
            Some(MANAGER_WINDOW_STATE_FILE)
        );
        assert_eq!(
            state_path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str()),
            Some("desktop")
        );

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(MANAGER_WINDOW_STATE_FILE);
        let fallback = load_manager_window_state(&path);
        assert_eq!((fallback.width, fallback.height), (1180.0, 820.0));
        assert!(!fallback.maximized);

        let saved = WindowState {
            width: 1050.0,
            height: 760.0,
            x: Some(200),
            y: Some(100),
            maximized: true,
        };
        save_window_state_file(&path, &saved).unwrap();
        assert_eq!(load_manager_window_state(&path), saved);

        // 损坏文件回退默认尺寸，不崩溃、不覆盖原文件。
        fs::write(&path, b"corrupted").unwrap();
        let recovered = load_manager_window_state(&path);
        assert_eq!((recovered.width, recovered.height), (1180.0, 820.0));
        assert_eq!(fs::read(&path).unwrap(), b"corrupted");
    }

    #[test]
    fn macos_manager_close_policy_and_theme_background_match_contract() {
        assert!(should_intercept_manager_close(true, false));
        assert!(!should_intercept_manager_close(true, true));
        assert!(!should_intercept_manager_close(false, false));
        assert_eq!(manager_background_for_theme(true), (24, 24, 24, 255));
        assert_eq!(manager_background_for_theme(false), (248, 250, 252, 255));
    }

    #[test]
    fn resolve_enclosing_app_bundle_matches_macos_bundle_layout_only() {
        assert_eq!(
            resolve_enclosing_app_bundle(Path::new(
                "/Applications/Elves Proxy Manager.app/Contents/MacOS/elves-manager"
            )),
            Some(PathBuf::from("/Applications/Elves Proxy Manager.app"))
        );
        assert_eq!(
            resolve_enclosing_app_bundle(Path::new("/usr/local/bin/elves-manager")),
            None
        );
        assert_eq!(
            resolve_enclosing_app_bundle(Path::new(
                "/Applications/NotABundle/Contents/MacOS/elves-manager"
            )),
            None
        );
    }
}
