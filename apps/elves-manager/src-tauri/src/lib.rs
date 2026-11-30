mod commands;

use anyhow::Context;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;
use tauri::Manager;

static COMMAND_SERIAL: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
const WINDOW_LOCK_FILE: &str = "manager-window.lock";

fn command_serial() -> &'static tokio::sync::Mutex<()> {
    COMMAND_SERIAL.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 独立代理管理器已与 CLI 配置文件解耦，修订号仅基于 Elves `settings.json` 计算，
/// 用于发现外部写入冲突，不再读取或改动 `~/.codex/config.toml` 或 `auth.json`。
fn revision() -> anyhow::Result<String> {
    let path = elves_core::paths::default_settings_path();
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    let mut hash = sha2::Sha256::new();
    use sha2::Digest;
    hash.update((bytes.len() as u64).to_le_bytes());
    hash.update(bytes);
    Ok(format!("{:x}", hash.finalize()))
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
    matches!(
        command,
        "save_settings" | "import_ccs_providers" | "delete_local_session"
    )
}

#[tauri::command]
async fn manager_command(command: String, payload: Value) -> Result<Value, String> {
    let _serial = if is_write(&command) || command == "load_settings" {
        Some(command_serial().lock().await)
    } else {
        None
    };
    let before = revision().map_err(|error| format!("读取配置版本失败：{error:#}"))?;
    if is_write(&command) && payload["revision"].as_str() != Some(before.as_str()) {
        return Err("配置已由其他客户端修改，请刷新后合并本次草稿。".to_string());
    }
    let args = &payload["args"];
    let result = match command.as_str() {
        "load_settings" => serde_json::to_value(commands::load_settings()),
        "settings_revision" => Ok(json!({"status": "ok"})),
        "save_settings" => {
            let settings = argument(args, "settings").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::save_settings(settings).await)
        }
        "probe_relay_protocols" => {
            let profile = argument(args, "profile").map_err(|error| error.to_string())?;
            let model = args.get("model").and_then(Value::as_str).map(str::to_owned);
            serde_json::to_value(commands::probe_relay_protocols(profile, model).await)
        }
        "load_ccs_providers" => serde_json::to_value(commands::load_ccs_providers()),
        "import_ccs_providers" => serde_json::to_value(commands::import_ccs_providers()),
        "list_local_sessions" => serde_json::to_value(commands::list_local_sessions()),
        "delete_local_session" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::delete_local_session(request))
        }
        "local_proxy_status" => serde_json::to_value(commands::local_proxy_status().await),
        "read_local_proxy_logs" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::read_local_proxy_logs(request).await)
        }
        "read_local_proxy_log_detail" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::read_local_proxy_log_detail(request).await)
        }
        "clear_local_proxy_logs" => serde_json::to_value(commands::clear_local_proxy_logs().await),
        _ => Err(serde_json::Error::io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("不支持的管理命令：{command}"),
        ))),
    }
    .map_err(|error| error.to_string())?;
    let mut result = result;
    if result.is_object() {
        result["revision"] = json!(
            revision().map_err(|error| format!("读取配置版本失败：{error:#}"))?
        );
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
            let _ = elves_core::local_proxy_service::sync_after_settings_change(
                &executable,
                &settings,
            )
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

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            focus_main_window(app)
        }))
        .plugin(window_instance_lock_plugin())
        .invoke_handler(tauri::generate_handler![manager_command, ensure_proxy_service])
        .setup(|app| {
            let window = app
                .get_webview_window("main")
                .ok_or(tauri::Error::WindowNotFound)?;
            window.show()?;
            window.set_focus()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Elves 代理管理器启动失败");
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
}
