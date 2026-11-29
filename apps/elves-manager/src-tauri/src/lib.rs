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

fn revision() -> anyhow::Result<String> {
    let path = elves_core::paths::default_settings_path();
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    // 修订号只用于发现外部改动。设置文件无法解析时仍要能算出修订号，否则管理器所有命令（含读取设置）
    // 都会失败、看不到原因；这里只用读取结果定位 config.toml / auth.json（2026-11-29）。
    let settings = elves_core::settings::SettingsStore::default()
        .load_or_last_good()
        .unwrap_or_default();
    let home = elves_core::codex_home::codex_home_dir_for_settings(&settings);
    let mut hash = sha2::Sha256::new();
    use sha2::Digest;
    hash.update((bytes.len() as u64).to_le_bytes());
    hash.update(bytes);
    for name in ["config.toml", "auth.json"] {
        let contents = match fs::read(home.join(name)) {
            Ok(contents) => contents,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        hash.update((contents.len() as u64).to_le_bytes());
        hash.update(contents);
    }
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
        "save_settings"
            | "save_relay_file"
            | "switch_relay_profile"
            | "import_ccs_providers"
            | "probe_relay_profile_responses_websocket"
            | "delete_local_session"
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
        "settings_revision" => Ok(json!({"status":"ok"})),
        "save_settings" => {
            let settings = argument(args, "settings").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::save_settings(settings).await)
        }
        "read_relay_files" => serde_json::to_value(commands::read_relay_files()),
        "load_ccs_providers" => serde_json::to_value(commands::load_ccs_providers()),
        "import_ccs_providers" => serde_json::to_value(commands::import_ccs_providers()),
        "list_local_sessions" => serde_json::to_value(commands::list_local_sessions()),
        "delete_local_session" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::delete_local_session(request))
        }
        "check_env_conflicts" => serde_json::to_value(commands::check_env_conflicts()),
        "remove_env_conflicts" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::remove_env_conflicts(request))
        }
        "save_relay_file" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::save_relay_file(request))
        }
        "switch_relay_profile" => {
            let request = argument(args, "request").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::switch_relay_profile(request).await)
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
        "test_relay_profile" => {
            let profile = argument(args, "profile").map_err(|error| error.to_string())?;
            serde_json::to_value(
                commands::test_relay_profile(
                    profile,
                    args["model"].as_str().map(str::to_owned),
                    args["speedTest"].as_bool(),
                )
                .await,
            )
        }
        "fetch_relay_profile_models" => {
            let profile = argument(args, "profile").map_err(|error| error.to_string())?;
            serde_json::to_value(commands::fetch_relay_profile_models(profile).await)
        }
        "probe_relay_profile_responses_websocket" => {
            let profile = argument(args, "profile").map_err(|error| error.to_string())?;
            serde_json::to_value(
                commands::probe_relay_profile_responses_websocket(profile).await,
            )
        }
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
// 单实例插件负责唤回；它靠命名互斥量识别已有实例，而安装完成页拉起的提权实例会让普通权限进程打不开
// 该互斥量，所以再用状态目录里的文件锁兜底。`--proxy-service` 模式不经过 `run()`，不受这两者限制。
struct WindowInstanceLock {
    _file: fs::File,
}

/// `Ok(None)` 表示另一个管理器窗口进程正持有锁。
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

/// 插件按注册顺序在任何窗口创建前初始化，这里发现重复实例可以直接退出而不闪窗口。
fn window_instance_lock_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("manager-window-lock")
        .setup(|app, _| {
            match try_lock_window_instance(&elves_core::paths::default_app_state_dir()) {
                Ok(Some(file)) => {
                    app.manage(WindowInstanceLock { _file: file });
                }
                Ok(None) => {
                    // 单实例插件没认出已有实例时才会走到这里，无法代它唤回窗口，只能说明原因。
                    report_already_open();
                    std::process::exit(0);
                }
                // 锁文件本身不可用时不能因此打不开管理器。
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
        // 须最先注册：第二次启动在这里把前台权限交给已打开的实例后退出。
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            focus_main_window(app)
        }))
        .plugin(window_instance_lock_plugin())
        .invoke_handler(tauri::generate_handler![manager_command, ensure_proxy_service])
        .setup(|app| {
            // Tauri 配置已声明 main 窗口；启动钩子只能复用它，不能再次创建同一 label。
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
        // 进程退出（文件关闭）后下一次打开可以重新取得。
        drop(first);
        assert!(
            try_lock_window_instance(directory.path())
                .unwrap()
                .is_some()
        );
    }
}
