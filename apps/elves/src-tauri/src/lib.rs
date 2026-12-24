pub mod appearance;
#[cfg(windows)]
pub mod bundled_tools;
pub mod entrypoint;
mod local_inputs;
pub mod resource_cache;
pub mod settings;
pub mod updates;

#[cfg(windows)]
pub mod app_bar;

#[cfg(windows)]
pub mod app_menu;

#[cfg(windows)]
pub mod desktop;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(any(target_os = "macos", test))]
pub mod macos_cache;

#[cfg(any(windows, target_os = "macos"))]
pub mod desktop_updates;

#[cfg(windows)]
pub mod devtools_debug;

#[cfg(windows)]
pub mod native_cache;

#[cfg(windows)]
pub mod taskbar;
