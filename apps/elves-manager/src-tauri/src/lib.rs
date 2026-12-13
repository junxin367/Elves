mod commands;

use anyhow::Context;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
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

fn window_instance_lock_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("manager-window-lock")
        .setup(|app, _| {
            match try_lock_window_instance(&elves_core::paths::default_app_state_dir()) {
                Ok(Some(file)) => {
                    app.manage(WindowInstanceLock { _file: file });
                }
                Ok(None) => {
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
}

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

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            focus_main_window(app)
        }))
        .plugin(window_instance_lock_plugin())
        .invoke_handler(tauri::generate_handler![
            manager_command,
            ensure_proxy_service
        ])
        .setup(|app| {
            let state_path = manager_window_state_path();
            let saved = load_manager_window_state(&state_path);
            app.manage(ManagerWindowMemory {
                path: state_path,
                state: Mutex::new(saved.clone()),
            });
            let window = app
                .get_webview_window("main")
                .ok_or(tauri::Error::WindowNotFound)?;
            let _ = restore_manager_window(&window, &saved);
            let event_window = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::Moved(_)
                | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. } => {
                    remember_manager_window(&event_window, false);
                }
                WindowEvent::CloseRequested { .. } => {
                    remember_manager_window(&event_window, true);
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
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::ExitRequested { .. })
            && let Some(window) = app.get_webview_window("main")
        {
            remember_manager_window(&window, true);
        }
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
}
