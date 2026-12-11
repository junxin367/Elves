#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() {
    // 保留独立的 `--proxy-service` 入口在 `main.rs` 内可见，供 `scripts/verify-windows-build-inputs.mjs` 预检；
    // Debug 并存版下跳过此处，交由 entrypoint::run() 统一拦截。
    if !elves_core::paths::is_debug_edition()
        && std::env::args().nth(1).as_deref()
            == Some(elves_core::local_proxy_service::PROXY_SERVICE_ARG)
    {
        if let Err(error) = elves_core::local_proxy_service::run_service_process() {
            eprintln!("独立本地代理服务启动失败：{error:#}");
            std::process::exit(1);
        }
        return;
    }
    elves::entrypoint::run();
}
