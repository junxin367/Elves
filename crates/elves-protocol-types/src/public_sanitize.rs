//! 对外 HTTP / WS / SSE / 回放缓存出口的统一内部字段（`_` 前缀）剥离模块。
//!
//! 设计边界（OPT-007 WP-A）：
//! - 仅清洗发往前端（Web / PWA / Android）及写入 `Journal` 回放缓存的对外副本；
//! - 不修改内存运行态与已落盘正文（`antigravity-session-turns/`、`claude-session-turns/`），
//!   也不改名任何已发布对外协议字段。
use serde_json::Value;

/// 红线白名单：Claude 前端历史对齐与流式预览已直接依赖的 7 个轮次级历史契约键。
/// 严禁随意剥离或改名；任何协议演进须同步修改前端与兼容旧 Android 客户端。
pub const CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS: &[&str] = &[
    "_nativeUserId",
    "_nativeDone",
    "_process",
    "_nativeEndedWithoutReply",
    "_claudeAutoTurn",
    "_nativeWithdrawn",
    "_nativePreviewBasis",
];

/// 红线白名单：Claude 前端流式预览已直接依赖的条目级历史契约键。
/// 严禁随意剥离或改名；变更须同步前端。
pub const CLAUDE_PUBLIC_UNDERSCORE_ITEM_KEYS: &[&str] = &["_nativePreview"];

/// 红线白名单：第三方官方协议保留键（MCP / ACP / Codex `item._meta`、`result._meta`、`params._meta`）。
/// 另注：前端入参草稿键 `composerDraft.skills[*]._offset`、`composerDraft.*._order` 属于入参契约，不在出站轮次/条目剥离路径中，不得误伤。
pub const PROTOCOL_PUBLIC_UNDERSCORE_KEYS: &[&str] = &["_meta"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SanitizeProfile {
    /// AGY 与 Codex：除 `_meta` 外，剥离 turn / item / content[*] / request 中的全部 `_` 前缀键。
    Strict,
    /// Claude：除 `_meta` 与显式登记的 8 个前端契约键外，剥离全部 `_` 前缀键。
    ClaudeCompat,
}

/// 剥离单个对象顶层的内部 `_` 键（无 `unwrap()`，非对象时静默无操作）。
pub fn strip_object_internal_keys(value: &mut Value, allowed: &[&str]) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.retain(|key, _| !key.starts_with('_') || allowed.contains(&key.as_str()));
}

/// 第三方工具调用的自由结构入参对象（如 MCP / ACP `arguments`）可能包含合法的下划线业务键，
/// Elves 内部控制键绝不注入该字段，因此递归清洗与守门断言统一保持其内部键原样不误伤。
fn is_opaque_user_payload_key(key: &str) -> bool {
    key == "arguments"
}

fn parent_pointer_of(pointer: &str) -> &str {
    match pointer.rfind('/') {
        Some(pos) => &pointer[..pos],
        None => "",
    }
}

fn is_array_element_under(parent_pointer: &str, array_key: &str) -> bool {
    let mut parts = parent_pointer.rsplit('/');
    let Some(last) = parts.next() else {
        return false;
    };
    if last.is_empty() || !last.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    parts.next() == Some(array_key)
}

fn is_claude_turn_scope(parent_pointer: &str) -> bool {
    if parent_pointer.contains("/items/")
        || parent_pointer.contains("/content/")
        || parent_pointer.contains("/requests/")
        || parent_pointer.contains("/request/")
        || parent_pointer.contains("/result/")
    {
        return false;
    }
    parent_pointer.is_empty()
        || parent_pointer.ends_with("/turn")
        || is_array_element_under(parent_pointer, "turns")
}

fn is_claude_item_scope(parent_pointer: &str) -> bool {
    if parent_pointer.contains("/content/")
        || parent_pointer.contains("/requests/")
        || parent_pointer.contains("/request/")
        || parent_pointer.contains("/result/")
    {
        return false;
    }
    parent_pointer.is_empty()
        || parent_pointer.ends_with("/item")
        || is_array_element_under(parent_pointer, "items")
}

fn key_allowed_at_pointer(pointer: &str, key: &str, profile: SanitizeProfile) -> bool {
    if PROTOCOL_PUBLIC_UNDERSCORE_KEYS.contains(&key) {
        return true;
    }
    // 入参草稿技能偏移与顺序键 `composerDraft.*._offset` / `composerDraft.*._order` 为已发布前端契约键。
    if matches!(key, "_offset" | "_order") && pointer.contains("/composerDraft/") {
        return true;
    }
    if profile == SanitizeProfile::ClaudeCompat {
        let parent = parent_pointer_of(pointer);
        if CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS.contains(&key) && is_claude_turn_scope(parent) {
            return true;
        }
        if CLAUDE_PUBLIC_UNDERSCORE_ITEM_KEYS.contains(&key) && is_claude_item_scope(parent) {
            return true;
        }
    }
    false
}

/// 与 `assert_no_leaked_internal_keys_inner` 同构的深度递归清洗器：
/// 保留白名单协议公开下划线键（`_meta`、`composerDraft.*._offset`/`_order`、以及 `ClaudeCompat` 对应层级的 8 个契约键）
/// 与工具入参自由载荷（`arguments`），递归剥离其余所有嵌套对象中的内部 `_` 键。
fn sanitize_value_inner(value: &mut Value, profile: SanitizeProfile, pointer: &str) {
    match value {
        Value::Object(map) => {
            map.retain(|key, _| {
                if !key.starts_with('_') {
                    return true;
                }
                let child_pointer = if pointer.is_empty() {
                    format!("/{key}")
                } else {
                    format!("{pointer}/{key}")
                };
                key_allowed_at_pointer(&child_pointer, key, profile)
            });
            for (key, child) in map.iter_mut() {
                if is_opaque_user_payload_key(key) {
                    continue;
                }
                let child_pointer = if pointer.is_empty() {
                    format!("/{key}")
                } else {
                    format!("{pointer}/{key}")
                };
                sanitize_value_inner(child, profile, &child_pointer);
            }
        }
        Value::Array(items) => {
            for (index, child) in items.iter_mut().enumerate() {
                let child_pointer = format!("{pointer}/{index}");
                sanitize_value_inner(child, profile, &child_pointer);
            }
        }
        _ => {}
    }
}

/// 统一深度递归清洗对外条目：
/// - 覆盖 item 顶层、`content[*]`、`result` 及全部嵌套对象（保留 `item._meta`、`result._meta` 与 `arguments` 自由载荷）；
/// - `ClaudeCompat` 下仅在条目顶层保留 `_nativePreview`，剥离嵌套对象中的内部 `_` 键。
pub fn sanitize_public_item(item: &mut Value, profile: SanitizeProfile) {
    sanitize_value_inner(item, profile, "/item");
}

/// 统一深度递归清洗对外轮次（覆盖 turn 顶层、`items[*]`、`content[*]`、`result` 及全部嵌套对象）。
/// 调用方应先完成业务投影与装饰（如读取 `_nativeEditable`、消费 `_agySubagentNativeId` 生成 `agentThreadId`），
/// 最后统一经本函数剥离内部键。
pub fn sanitize_public_turn(turn: &mut Value, profile: SanitizeProfile) {
    sanitize_value_inner(turn, profile, "/turn");
}

/// 统一深度递归清洗对外会话视图（覆盖 thread 顶层、`turns[*]`、`items[*]`、`requests[*]` 及全部嵌套对象）。
pub fn sanitize_public_thread(thread: &mut Value, profile: SanitizeProfile) {
    sanitize_value_inner(thread, profile, "/thread");
}

/// 统一深度递归清洗对外审批/提问请求（覆盖顶层与 `params` 等嵌套对象中的 `_claude`、`_generation` 等内部键）。
pub fn sanitize_public_request(request: &mut Value) {
    sanitize_value_inner(request, SanitizeProfile::Strict, "/request");
}

/// 按指定 `SanitizeProfile` 统一深度递归清洗对外广播事件帧（覆盖顶层路由键及 `params` 内的 `turn` / `turns` / `thread` / `item` / `request` / `requests`）。
pub fn sanitize_public_frame_with_profile(frame: &mut Value, profile: SanitizeProfile) {
    sanitize_value_inner(frame, profile, "/frame");
}

/// 统一深度递归清洗 Codex / AGY 等严格对外广播事件帧（等价于 `sanitize_public_frame_with_profile(frame, SanitizeProfile::Strict)`）。
pub fn sanitize_public_frame(frame: &mut Value) {
    sanitize_public_frame_with_profile(frame, SanitizeProfile::Strict);
}

fn assert_no_leaked_internal_keys_inner(value: &Value, profile: SanitizeProfile, pointer: &str) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                let child_pointer = if pointer.is_empty() {
                    format!("/{key}")
                } else {
                    format!("{pointer}/{key}")
                };
                if key.starts_with('_') && !key_allowed_at_pointer(&child_pointer, key, profile) {
                    panic!("检测到对外 JSON 泄漏内部键（profile={profile:?}）：{child_pointer}");
                }
                if is_opaque_user_payload_key(key) {
                    continue;
                }
                assert_no_leaked_internal_keys_inner(child, profile, &child_pointer);
            }
        }
        Value::Array(items) => {
            for (index, child) in items.iter().enumerate() {
                let child_pointer = format!("{pointer}/{index}");
                assert_no_leaked_internal_keys_inner(child, profile, &child_pointer);
            }
        }
        _ => {}
    }
}

/// 通用递归出口守门断言：遍历整个对外 JSON 树，凡遇到非白名单 `_` 开头键立即 panic 并打印完整 JSON Pointer 路径。
///
/// 保持无 `#[cfg(test)]` 门控并对外公开，方便 `elves-harness` 等下游 crate 的 `#[cfg(test)]` 模块直接复用。
pub fn assert_no_leaked_internal_keys(payload: &Value, profile: SanitizeProfile) {
    assert_no_leaked_internal_keys_inner(payload, profile, "");
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn strict_profile_strips_all_internal_keys_and_preserves_protocol_meta() {
        let mut turn = json!({
            "id": "turn-1",
            "status": "completed",
            "_meta": { "traceId": "t-1" },
            "_pendingUserItem": { "id": "u-1" },
            "_pendingPrompts": 1,
            "_generationTiming": { "requests": 1 },
            "_sideBoundaryInjected": true,
            "_stopRequested": true,
            "_agyReplayedWithoutTimestamps": true,
            "_nativeUserId": "should-be-stripped-in-strict",
            "items": [
                {
                    "id": "u-1",
                    "type": "userMessage",
                    "_namingPrompt": "secret prompt",
                    "_agyExternalMedia": [{ "sourceNativeId": "native-1" }],
                    "_quoteTitleSource": "quote",
                    "_meta": { "itemMeta": true },
                    "content": [
                        { "type": "text", "text": "hello", "_internal": 1 },
                        {
                            "type": "image",
                            "url": "/api/images/abc",
                            "_nativePath": "/home/user/secret.png",
                            "_meta": { "mime": "image/png" }
                        }
                    ]
                },
                {
                    "id": "call-1",
                    "type": "collabAgentToolCall",
                    "agentThreadId": "antigravity-agent-p__c",
                    "_agySubagentNativeId": "c",
                    "_agySpawnAccepted": true,
                    "_agySpawnCompletedAtMs": 1234,
                    "_acpRawInput": "raw-in",
                    "_acpRawOutput": "raw-out",
                    "result": {
                        "text": "ok",
                        "_meta": { "mcpVersion": 1 }
                    }
                }
            ]
        });

        sanitize_public_turn(&mut turn, SanitizeProfile::Strict);
        assert_no_leaked_internal_keys(&turn, SanitizeProfile::Strict);

        assert_eq!(turn["_meta"]["traceId"], "t-1");
        assert!(turn.get("_nativeUserId").is_none());
        assert!(turn.get("_pendingUserItem").is_none());
        assert!(turn.get("_stopRequested").is_none());

        let user = &turn["items"][0];
        assert!(user.get("_namingPrompt").is_none());
        assert!(user.get("_agyExternalMedia").is_none());
        assert!(user.get("_quoteTitleSource").is_none());
        assert_eq!(user["_meta"]["itemMeta"], true);
        assert!(user["content"][0].get("_internal").is_none());
        assert!(user["content"][1].get("_nativePath").is_none());
        assert_eq!(user["content"][1]["url"], "/api/images/abc");
        assert_eq!(user["content"][1]["_meta"]["mime"], "image/png");

        let call = &turn["items"][1];
        assert_eq!(call["agentThreadId"], "antigravity-agent-p__c");
        assert!(call.get("_agySubagentNativeId").is_none());
        assert!(call.get("_agySpawnAccepted").is_none());
        assert!(call.get("_agySpawnCompletedAtMs").is_none());
        assert!(call.get("_acpRawInput").is_none());
        assert!(call.get("_acpRawOutput").is_none());
        assert_eq!(call["result"]["_meta"]["mcpVersion"], 1);
    }

    #[test]
    fn claude_compat_keeps_8_contract_keys_and_strips_all_leaked_internal_keys() {
        let mut turn = json!({
            "id": "turn-claude-1",
            "status": "completed",
            // 7 个 Claude 轮次级契约键必须保留
            "_nativeUserId": "uuid-user-1",
            "_nativeDone": true,
            "_process": "gen-1",
            "_nativeEndedWithoutReply": false,
            "_claudeAutoTurn": true,
            "_nativeWithdrawn": false,
            "_nativePreviewBasis": "hash-abc",
            // 协议保留键
            "_meta": { "source": "mcp" },
            // 必须剥离的 12+ 轮次级内部键
            "_metricsRequests": [{ "id": "r1" }],
            "_metricsFirstTokenObservedAtMs": 1000,
            "_metricsLlmDurationMs": 200,
            "_metricsGenerationRequests": 1,
            "_metricsVersion": 2,
            "_claudePlanCalls": [],
            "_claudeTasks": [],
            "_claudeTaskSeed": [],
            "_stopRequested": true,
            "_nativeEditable": true,
            "_claudeMessage": "msg-1",
            "items": [
                {
                    "id": "u-1",
                    "type": "userMessage",
                    "content": [
                        {
                            "type": "image",
                            "url": "/api/images/img1",
                            "_nativePath": "/home/elves-test/private.png"
                        }
                    ]
                },
                {
                    "id": "a-live",
                    "type": "agentMessage",
                    "text": "streaming...",
                    "_nativePreview": true,
                    "_sdkTaskResult": { "secret": 1 },
                    "_claudeAgentId": "agent-123",
                    "_meta": { "k": "v" }
                }
            ]
        });

        sanitize_public_turn(&mut turn, SanitizeProfile::ClaudeCompat);
        assert_no_leaked_internal_keys(&turn, SanitizeProfile::ClaudeCompat);

        for kept in CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS {
            assert!(
                turn.get(*kept).is_some(),
                "Claude 轮次契约键 {kept} 必须保留"
            );
        }
        assert_eq!(turn["_meta"]["source"], "mcp");
        for stripped in [
            "_metricsRequests",
            "_metricsFirstTokenObservedAtMs",
            "_metricsLlmDurationMs",
            "_metricsGenerationRequests",
            "_metricsVersion",
            "_claudePlanCalls",
            "_claudeTasks",
            "_claudeTaskSeed",
            "_stopRequested",
            "_nativeEditable",
            "_claudeMessage",
        ] {
            assert!(
                turn.get(stripped).is_none(),
                "Claude 内部轮次键 {stripped} 必须剥离"
            );
        }

        assert!(turn["items"][0]["content"][0].get("_nativePath").is_none());
        let assistant = &turn["items"][1];
        assert_eq!(assistant["_nativePreview"], true);
        assert_eq!(assistant["_meta"]["k"], "v");
        assert!(assistant.get("_sdkTaskResult").is_none());
        assert!(assistant.get("_claudeAgentId").is_none());
    }

    #[test]
    fn sanitize_public_request_and_frame_strip_internal_fields_without_panicking_on_non_objects() {
        let mut claude_req = json!({
            "id": "req-1",
            "method": "item/commandExecution/requestApproval",
            "params": { "threadId": "claude-1", "command": "Write /tmp/a" },
            "_claude": { "subtype": "can_use_tool", "tool_name": "Write", "input": { "content": "secret" } },
            "_meta": { "protocol": "acp" }
        });
        sanitize_public_request(&mut claude_req);
        assert_no_leaked_internal_keys(&claude_req, SanitizeProfile::ClaudeCompat);
        assert!(claude_req.get("_claude").is_none());
        assert_eq!(claude_req["_meta"]["protocol"], "acp");

        let mut codex_req = json!({
            "id": "req-2",
            "method": "item/commandExecution/requestApproval",
            "params": { "threadId": "codex-1" },
            "_generation": "g1",
            "_generationIndex": 2
        });
        sanitize_public_request(&mut codex_req);
        assert_no_leaked_internal_keys(&codex_req, SanitizeProfile::Strict);
        assert!(codex_req.get("_generation").is_none());
        assert!(codex_req.get("_generationIndex").is_none());

        let mut frame = json!({
            "method": "thread/goal/updated",
            "params": { "threadId": "codex-1" },
            "_generation": "g1",
            "_generationIndex": 3,
            "_generationObservedAtMs": 9999,
            "_queueRecoveryCheck": true,
            "_runtimeSource": "codex",
            "_targetDevice": "dev-1"
        });
        sanitize_public_frame(&mut frame);
        assert_no_leaked_internal_keys(&frame, SanitizeProfile::Strict);
        assert!(frame.get("_generation").is_none());
        assert!(frame.get("_generationObservedAtMs").is_none());
        assert!(frame.get("_queueRecoveryCheck").is_none());
        assert!(frame.get("_runtimeSource").is_none());
        assert!(frame.get("_targetDevice").is_none());

        // 非对象输入必须静默无操作，不 panic。
        for mut non_obj in [Value::Null, json!([]), json!("text"), json!(42)] {
            strip_object_internal_keys(&mut non_obj, PROTOCOL_PUBLIC_UNDERSCORE_KEYS);
            sanitize_public_item(&mut non_obj, SanitizeProfile::Strict);
            sanitize_public_turn(&mut non_obj, SanitizeProfile::ClaudeCompat);
            sanitize_public_thread(&mut non_obj, SanitizeProfile::ClaudeCompat);
            sanitize_public_request(&mut non_obj);
            sanitize_public_frame(&mut non_obj);
            sanitize_public_frame_with_profile(&mut non_obj, SanitizeProfile::ClaudeCompat);
        }
    }

    #[test]
    fn recursive_sanitizers_close_nested_frame_thread_item_and_request_leaks_while_keeping_valid_payloads() {
        // 1) 严格事件帧：深度剥离 params / item.result / turn / thread / request / requests 中的内部键，
        //    同时保留 _meta、composerDraft.*._offset/_order 以及工具调用 arguments 自由结构载荷。
        let mut frame = json!({
            "method": "turn/completed",
            "_generation": "g-1",
            "params": {
                "threadId": "codex-1",
                "_internalParam": true,
                "turn": {
                    "id": "t-1",
                    "_nativeUserId": "strict-must-strip",
                    "_stopRequested": true,
                    "items": [
                        {
                            "id": "call-1",
                            "type": "mcpToolCall",
                            "text": "contains _underscore_text",
                            "arguments": { "_id": "doc-1", "__typename": "Item", "nested": { "_limit": 5 } },
                            "result": {
                                "text": "ok",
                                "_meta": { "version": 2 },
                                "_rawTrace": "must-strip"
                            }
                        }
                    ]
                },
                "thread": {
                    "id": "codex-1",
                    "_internalThreadFlag": 1,
                    "turns": [
                        {
                            "id": "t-0",
                            "_metricsVersion": 2,
                            "items": [
                                {
                                    "id": "u-0",
                                    "content": [{ "type": "image", "url": "/img/1", "_nativePath": "/secret.png" }]
                                }
                            ]
                        }
                    ]
                },
                "request": { "id": "r-0", "params": { "_hidden": "x" }, "_generation": "g-1" },
                "requests": [{ "id": "r-1", "_claude": { "secret": 1 }, "params": { "_token": "y" } }],
                "queue": [
                    {
                        "id": "q-1",
                        "composerDraft": {
                            "skills": [{ "name": "demo", "_offset": 3, "_order": 1 }],
                            "_internalDraft": true
                        }
                    }
                ]
            }
        });
        sanitize_public_frame(&mut frame);
        assert_no_leaked_internal_keys(&frame, SanitizeProfile::Strict);
        assert!(frame.get("_generation").is_none());
        assert!(frame["params"].get("_internalParam").is_none());
        assert!(frame["params"]["turn"].get("_nativeUserId").is_none());
        assert!(frame["params"]["turn"].get("_stopRequested").is_none());
        assert_eq!(frame["params"]["turn"]["items"][0]["text"], "contains _underscore_text");
        assert_eq!(frame["params"]["turn"]["items"][0]["arguments"]["_id"], "doc-1");
        assert_eq!(
            frame["params"]["turn"]["items"][0]["arguments"]["nested"]["_limit"],
            5
        );
        assert_eq!(frame["params"]["turn"]["items"][0]["result"]["_meta"]["version"], 2);
        assert!(frame["params"]["turn"]["items"][0]["result"].get("_rawTrace").is_none());
        assert!(frame["params"]["thread"].get("_internalThreadFlag").is_none());
        assert!(
            frame["params"]["thread"]["turns"][0]["items"][0]["content"][0]
                .get("_nativePath")
                .is_none()
        );
        assert!(frame["params"]["request"]["params"].get("_hidden").is_none());
        assert!(frame["params"]["requests"][0].get("_claude").is_none());
        assert!(frame["params"]["requests"][0]["params"].get("_token").is_none());
        assert_eq!(
            frame["params"]["queue"][0]["composerDraft"]["skills"][0]["_offset"],
            3
        );
        assert_eq!(
            frame["params"]["queue"][0]["composerDraft"]["skills"][0]["_order"],
            1
        );
        assert!(frame["params"]["queue"][0]["composerDraft"].get("_internalDraft").is_none());

        // 2) ClaudeCompat 事件帧与线程：仅在 turn / turns[*] 层保留 7 个契约键、在 item / items[*] 层保留 _nativePreview，
        //    绝不放行顶层误挂的 _nativeUserId、result 中的 _nativePreview 或 requests 中的 _claude。
        let mut claude_frame = json!({
            "method": "claude/history/updated",
            "_nativeUserId": "frame-top-must-strip",
            "_targetDevice": "dev-1",
            "params": {
                "threadId": "claude-1",
                "_nativePreview": "params-must-strip",
                "turns": [
                    {
                        "id": "turn-c1",
                        "_nativeUserId": "u-1",
                        "_nativeDone": true,
                        "_metricsRequests": [1],
                        "items": [
                            {
                                "id": "a-1",
                                "_nativePreview": true,
                                "_nativeUserId": "item-must-strip",
                                "result": { "_nativePreview": "result-must-strip", "_meta": { "ok": true } }
                            }
                        ]
                    }
                ],
                "requests": [{ "id": "req-1", "_claude": { "raw": 1 }, "_nativeDone": true }]
            }
        });
        sanitize_public_frame_with_profile(&mut claude_frame, SanitizeProfile::ClaudeCompat);
        assert_no_leaked_internal_keys(&claude_frame, SanitizeProfile::ClaudeCompat);
        assert!(claude_frame.get("_nativeUserId").is_none());
        assert!(claude_frame.get("_targetDevice").is_none());
        assert!(claude_frame["params"].get("_nativePreview").is_none());
        assert_eq!(claude_frame["params"]["turns"][0]["_nativeUserId"], "u-1");
        assert_eq!(claude_frame["params"]["turns"][0]["_nativeDone"], true);
        assert!(claude_frame["params"]["turns"][0].get("_metricsRequests").is_none());
        assert_eq!(claude_frame["params"]["turns"][0]["items"][0]["_nativePreview"], true);
        assert!(claude_frame["params"]["turns"][0]["items"][0].get("_nativeUserId").is_none());
        assert!(
            claude_frame["params"]["turns"][0]["items"][0]["result"]
                .get("_nativePreview")
                .is_none()
        );
        assert_eq!(
            claude_frame["params"]["turns"][0]["items"][0]["result"]["_meta"]["ok"],
            true
        );
        assert!(claude_frame["params"]["requests"][0].get("_claude").is_none());
        assert!(claude_frame["params"]["requests"][0].get("_nativeDone").is_none());

        // 3) sanitize_public_thread 深度递归清洗 thread 顶层、turns、items 与 requests。
        let mut thread = json!({
            "id": "claude-thread-1",
            "_internal": true,
            "turns": [
                {
                    "id": "t-1",
                    "_nativeDone": true,
                    "_stopRequested": true,
                    "items": [{ "id": "i-1", "_nativePreview": true, "_secret": 1 }]
                }
            ],
            "requests": [{ "id": "r-1", "_claude": { "x": 1 }, "params": { "_inner": 2 } }]
        });
        sanitize_public_thread(&mut thread, SanitizeProfile::ClaudeCompat);
        assert_no_leaked_internal_keys(&thread, SanitizeProfile::ClaudeCompat);
        assert!(thread.get("_internal").is_none());
        assert_eq!(thread["turns"][0]["_nativeDone"], true);
        assert!(thread["turns"][0].get("_stopRequested").is_none());
        assert_eq!(thread["turns"][0]["items"][0]["_nativePreview"], true);
        assert!(thread["turns"][0]["items"][0].get("_secret").is_none());
        assert!(thread["requests"][0].get("_claude").is_none());
        assert!(thread["requests"][0]["params"].get("_inner").is_none());
    }

    #[test]
    fn assert_guard_allows_composer_draft_offset_and_order() {
        let draft_envelope = json!({
            "composerDraft": {
                "skills": [{ "name": "demo", "_offset": 4, "_order": 1 }],
                "attachments": [{ "id": "a-1", "_order": 2 }]
            }
        });
        assert_no_leaked_internal_keys(&draft_envelope, SanitizeProfile::Strict);
    }

    #[test]
    #[should_panic(expected = "/items/0/_order")]
    fn assert_guard_still_rejects_order_outside_composer_draft() {
        let leaked = json!({
            "items": [{ "id": "u-1", "_order": 1 }]
        });
        assert_no_leaked_internal_keys(&leaked, SanitizeProfile::Strict);
    }

    #[test]
    #[should_panic(expected = "/requests/0/_claude")]
    fn assert_guard_panics_with_pointer_on_leaked_claude_request_key() {
        let leaked = json!({
            "requests": [{ "id": "r1", "_claude": { "tool_name": "Bash" } }]
        });
        assert_no_leaked_internal_keys(&leaked, SanitizeProfile::ClaudeCompat);
    }

    #[test]
    #[should_panic(expected = "/items/0/content/0/_nativePath")]
    fn assert_guard_panics_with_pointer_on_leaked_native_path() {
        let leaked = json!({
            "id": "turn-1",
            "items": [{
                "type": "userMessage",
                "content": [{ "type": "image", "_nativePath": "/etc/passwd" }]
            }]
        });
        assert_no_leaked_internal_keys(&leaked, SanitizeProfile::ClaudeCompat);
    }

    #[test]
    #[should_panic(expected = "/items/0/_namingPrompt")]
    fn assert_guard_panics_with_pointer_on_leaked_agy_naming_prompt() {
        let leaked = json!({
            "id": "turn-1",
            "items": [{ "type": "userMessage", "_namingPrompt": "raw" }]
        });
        assert_no_leaked_internal_keys(&leaked, SanitizeProfile::Strict);
    }
}
