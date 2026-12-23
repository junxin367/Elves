//! Harness 集成与路由单元测试模块入口。
//! 按主题拆分测试子模块，并保持 crate 内其他模块对 `crate::tests::*` 夹具路径的兼容。

mod auth_and_transport;
mod deletion;
mod diagnostics_and_instances;
mod helpers;
mod history_and_permissions;
mod queue_and_compaction;
mod r02_crash_window_recovery;
mod r02_phase_b_write_and_memory;
mod r02_sqlite_history_read;
mod r26_shared_primitives;
mod remote_api_and_media;
mod service_side_lifecycle;
mod service_side_queue;
mod ui027_boundaries;

// 供 crate 内其他模块单元测试复用的既有夹具入口，保持原 `crate::tests::*` 路径与 `pub(crate)` 可见性不变。
pub(crate) use helpers::{
    LOGIN_TEST_KEY, SpawnedTestWebServer, TEST_PNG_1X1, bind_loopback_std_listener,
    bind_loopback_tokio_listener, desktop_authorization, encode_solid_rgb_png, harness_fixture,
    init_agy_data_dirs, install_test_access_key, local_no_proxy_client,
    open_agy_deletion_summaries_db, open_agy_discovery_summaries_db, service_dispatch_fixture,
    spawn_test_web_server, test_png_with_dimensions,
};
