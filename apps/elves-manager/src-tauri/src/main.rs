#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() {
    // macOS GUI 启动代理管理器或独立代理子服务前一次性补齐用户登录 Shell PATH。
    elves_core::macos_env::hydrate_gui_path_once();

    if std::env::args().any(|arg| arg == "--proxy-service") {
        if let Err(error) = elves_manager_lib::run_proxy_service() {
            eprintln!("独立本地代理服务启动失败：{error:#}");
            std::process::exit(1);
        }
        return;
    }

    elves_manager_lib::run();
}
