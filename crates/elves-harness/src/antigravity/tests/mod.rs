//! Antigravity 模块单元测试入口：按主题拆分为同目录子模块。
//!
//! `AUDIT_ACTION_TIMEOUT` 与 `audit_fixture` 继续在 `antigravity::tests` 顶层导出，
//! 保持同级模块（`deletion`、`runtime_reclaim`、`steering`）既有夹具引用路径不变。

mod helpers;
pub(super) use helpers::{
    AUDIT_ACTION_TIMEOUT, audit_fixture, test_conversation, write_fake_node_wrapper,
};

mod discovery;
mod elicitation_and_queue;
mod fork_and_sides;
mod goals_and_rewind;
mod metrics_and_history;
mod passive_wakeup;
mod passive_wakeup_watermarks;
mod permission_modes;
mod turn_dispatch_and_stop;
