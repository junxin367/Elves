//! 对外 HTTP / WS / SSE / 回放缓存出口的统一内部字段（`_` 前缀）剥离模块。
//!
//! 设计边界（OPT-007 WP-A）：
//! - 仅清洗发往前端（Web / PWA / Android）及写入 `Journal` 回放缓存的对外副本；
//! - 不修改内存运行态与已落盘正文（`antigravity-session-turns/`、`claude-session-turns/`），
//!   也不改名任何已发布对外协议字段。
use serde_json::Value;

/// 红线白名单：Claude 前端历史对齐与流式预览已直接依赖的 7 个轮次级历史契约键。
/// 严禁随意剥离或改名；任何协议演进须同步修改前端与兼容旧 Android 客户端。
pub(crate) const CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS: &[&str] = &[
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
pub(crate) const CLAUDE_PUBLIC_UNDERSCORE_ITEM_KEYS: &[&str] = &["_nativePreview"];

/// 红线白名单：第三方官方协议保留键（MCP / ACP / Codex `item._meta`、`result._meta`、`params._meta`）。
/// 另注：前端入参草稿键 `composerDraft.skills[*]._offset` 属于入参契约，不在出站轮次/条目剥离路径中，不得误伤。
pub(crate) const PROTOCOL_PUBLIC_UNDERSCORE_KEYS: &[&str] = &["_meta"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SanitizeProfile {
    /// AGY 与 Codex：除 `_meta` 外，剥离 turn / item / content[*] / request 中的全部 `_` 前缀键。
    Strict,
    /// Claude：除 `_meta` 与显式登记的 8 个前端契约键外，剥离全部 `_` 前缀键。
    ClaudeCompat,
}

fn strip_object_internal_keys_with_groups(value: &mut Value, allowed_groups: &[&[&str]]) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.retain(|key, _| {
        !key.starts_with('_')
            || allowed_groups
                .iter()
                .any(|group| group.contains(&key.as_str()))
    });
}

/// 剥离单个对象顶层的内部 `_` 键（无 `unwrap()`，非对象时静默无操作）。
pub(crate) fn strip_object_internal_keys(value: &mut Value, allowed: &[&str]) {
    strip_object_internal_keys_with_groups(value, &[allowed]);
}

/// 统一清洗对外条目：
/// - 覆盖 item 顶层；
/// - 递归清理 `content[*]` 内的 `_nativePath` 等内部键（保留 `_meta`）；
/// - 保留 `item._meta` 与 `result._meta` 不被误伤。
pub(crate) fn sanitize_public_item(item: &mut Value, profile: SanitizeProfile) {
    match profile {
        SanitizeProfile::Strict => {
            strip_object_internal_keys(item, PROTOCOL_PUBLIC_UNDERSCORE_KEYS);
        }
        SanitizeProfile::ClaudeCompat => {
            strip_object_internal_keys_with_groups(
                item,
                &[
                    PROTOCOL_PUBLIC_UNDERSCORE_KEYS,
                    CLAUDE_PUBLIC_UNDERSCORE_ITEM_KEYS,
                ],
            );
        }
    }
    if let Some(parts) = item.get_mut("content").and_then(Value::as_array_mut) {
        for part in parts {
            strip_object_internal_keys(part, PROTOCOL_PUBLIC_UNDERSCORE_KEYS);
        }
    }
}

/// 统一清洗对外轮次（覆盖 turn 顶层及其 `items[*]`）。
/// 调用方应先完成业务投影与装饰（如读取 `_nativeEditable`、消费 `_agySubagentNativeId` 生成 `agentThreadId`），
/// 最后统一经本函数剥离内部键。
pub(crate) fn sanitize_public_turn(turn: &mut Value, profile: SanitizeProfile) {
    match profile {
        SanitizeProfile::Strict => {
            strip_object_internal_keys(turn, PROTOCOL_PUBLIC_UNDERSCORE_KEYS);
        }
        SanitizeProfile::ClaudeCompat => {
            strip_object_internal_keys_with_groups(
                turn,
                &[
                    PROTOCOL_PUBLIC_UNDERSCORE_KEYS,
                    CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS,
                ],
            );
        }
    }
    if let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) {
        for item in items {
            sanitize_public_item(item, profile);
        }
    }
}

/// 统一清洗对外审批/提问请求（覆盖 Claude `_claude`、Codex `_generation` / `_generationIndex` 等）。
pub(crate) fn sanitize_public_request(request: &mut Value) {
    strip_object_internal_keys(request, PROTOCOL_PUBLIC_UNDERSCORE_KEYS);
}

/// 统一清洗 Codex / Harness 对外广播事件帧顶层路由控制键（替代手写 `as_object_mut().unwrap().remove(...)`）。
pub(crate) fn sanitize_public_frame(frame: &mut Value) {
    strip_object_internal_keys(frame, PROTOCOL_PUBLIC_UNDERSCORE_KEYS);
}

#[cfg(test)]
fn key_allowed_at_pointer(pointer: &str, key: &str, profile: SanitizeProfile) -> bool {
    if PROTOCOL_PUBLIC_UNDERSCORE_KEYS.contains(&key) {
        return true;
    }
    // 入参草稿技能偏移键 `composerDraft.skills[*]._offset` 为已发布前端契约键。
    if key == "_offset" && pointer.contains("/composerDraft/") {
        return true;
    }
    if profile == SanitizeProfile::ClaudeCompat {
        let in_items = pointer.contains("/items/");
        let in_content = pointer.contains("/content/");
        let in_requests = pointer.contains("/requests/");
        if !in_items
            && !in_content
            && !in_requests
            && CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS.contains(&key)
        {
            return true;
        }
        if !in_content && !in_requests && CLAUDE_PUBLIC_UNDERSCORE_ITEM_KEYS.contains(&key) {
            return true;
        }
    }
    false
}

#[cfg(test)]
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
#[cfg(test)]
pub(crate) fn assert_no_leaked_internal_keys(payload: &Value, profile: SanitizeProfile) {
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
            sanitize_public_request(&mut non_obj);
            sanitize_public_frame(&mut non_obj);
        }
    }

    #[test]
    fn assert_guard_allows_composer_draft_offset_and_session_metrics_cost_clears_billing_keys() {
        let draft_envelope = json!({
            "composerDraft": {
                "skills": [{ "name": "demo", "_offset": 4 }]
            }
        });
        assert_no_leaked_internal_keys(&draft_envelope, SanitizeProfile::Strict);

        let mut metrics = json!({ "source": "codex", "totalTokens": 100 });
        crate::session_metrics_cost::attach(
            &mut metrics,
            json!([{ "model": "gpt-5", "inputTokens": 100, "outputTokens": 10 }]),
            true,
        );
        crate::session_metrics_cost::attach_session(
            &mut metrics,
            json!([{ "model": "gpt-5", "inputTokens": 100, "outputTokens": 10 }]),
            true,
        );
        let enriched = crate::session_metrics_cost::with_prices(metrics, &json!({}));
        assert_no_leaked_internal_keys(&enriched, SanitizeProfile::Strict);
        for key in [
            "_billingParts",
            "_billingComplete",
            "_sessionBillingParts",
            "_sessionBillingComplete",
        ] {
            assert!(
                enriched.get(key).is_none(),
                "session_metrics_cost 对外输出不得残留 {key}"
            );
        }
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
