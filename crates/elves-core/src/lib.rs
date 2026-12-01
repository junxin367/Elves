mod anthropic_images;
pub mod app_paths;
pub mod assets;
pub mod cache_expiry;
pub mod ccs_import;
pub mod cli_wrapper;
pub mod codex_home;
pub mod codex_sqlite;
pub mod compaction_cache;
pub mod diagnostic_log;
pub mod env_conflicts;
pub mod gateway;
pub mod http_client;
pub mod lan_proxy;
pub mod layered_compaction;
pub mod legacy_migration;
pub mod local_proxy_service;
mod log_limits;
pub mod model_capabilities;
pub mod model_catalog;
pub mod models;
pub mod paths;
pub mod ports;
pub mod process;
pub mod prompt_optimize;
pub mod protocol_proxy;
pub mod protocol_server;
pub mod proxy;
pub mod proxy_log;
pub mod relay_config;
pub mod relay_rotation;
pub mod remote_ssh;
pub mod request_headers;
pub mod settings;
pub mod tool_runtime;
pub mod upstream_worktree;
pub mod version;
#[cfg(windows)]
pub mod windows_integration;

#[cfg(windows)]
pub fn windows_create_no_window() -> u32 {
    windows_integration::CREATE_NO_WINDOW
}

#[cfg(windows)]
pub fn windows_create_hidden_process() -> u32 {
    windows_integration::HIDDEN_PROCESS_FLAGS
}

#[cfg(not(windows))]
pub fn windows_create_hidden_process() -> u32 {
    0
}

#[cfg(windows)]
pub fn windows_open_url(url: &str) -> anyhow::Result<()> {
    windows_integration::open_url(url)
}

#[cfg(windows)]
pub fn windows_activate_process_window(process_id: u32) -> bool {
    windows_integration::activate_process_window(process_id)
}
