//! Elves 对外协议强类型与零拷贝只读视图叶级 crate（ARCH-001）。
//!
//! 架构边界约束：
//! - 仅依赖 `serde` 与 `serde_json`，零反向依赖（不引入 `tokio`、`axum`、`rusqlite` 或 `elves-core`），
//!   在编译期锁死对外协议契约层与运行时/存储层的单向依赖关系；
//! - 收敛三组纯协议原语，供 `elves-harness` 及后续 workspace crate 统一复用：
//!   - [`action`]：Harness 后端动作强类型枚举（55 个已知读写动作及未知动作透传）；
//!   - [`item_ref`]：会话条目与轮次的零拷贝只读视图；
//!   - [`public_sanitize`]：对外 HTTP / WS / SSE / 回放缓存出口的统一内部 `_` 字段剥离与红线白名单守门。

pub mod action;
pub mod error_kind;
pub mod internal_keys;
pub mod item_ref;
pub mod kernel;
pub mod public_sanitize;

pub use action::{CommandAction, HarnessAction, QueueAction, ReadAction};
pub use error_kind::{
    ANTHROPIC_EFFORT_ORDER, ElvesErrorKind, classify_anthropic_http_error,
    classify_antigravity_acp_error, classify_antigravity_tui_output,
    classify_claude_mcp_list_output, classify_cli_effort_error, classify_codex_rpc_error,
    classify_http_status, classify_jsonrpc_code, classify_websocket_error_text,
    classify_ws_close_code, classify_zrok_diagnostic_output, matches_conversation_not_found_phrase,
    step_down_anthropic_effort_from_error,
};
pub use item_ref::{
    ContentPartMut, ContentPartRef, FrameMapMut, FrameMut, FrameRef, ItemMapMut, ItemMut, ItemRef,
    LocalIntentMut, LocalIntentRef, MetricsMapMut, MetricsMut, MetricsRef, PayloadMapMut,
    PayloadMapRef, PayloadMut, PayloadRef, ThreadMut, ThreadRef, TurnMut, TurnRef,
    apply_pending_steering_item_fields, apply_steering_receipt_fields,
    clear_pending_steering_item_flag, value_status_str,
};
pub use public_sanitize::{
    CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS, OPAQUE_TOOL_PAYLOAD_FIELDS,
    PROTOCOL_PUBLIC_UNDERSCORE_KEYS, SanitizeProfile, assert_no_leaked_internal_keys,
    merge_turn_internal_meta, sanitize_public_frame, sanitize_public_frame_with_profile,
    sanitize_public_item, sanitize_public_request, sanitize_public_thread, sanitize_public_turn,
    split_turn_internal_meta, strip_object_internal_keys,
};
