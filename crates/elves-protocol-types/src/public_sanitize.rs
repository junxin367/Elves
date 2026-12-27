//! 对外 HTTP / WS / SSE / 回放缓存出口的统一内部字段（`_` 前缀）剥离模块。
//!
//! 设计边界（OPT-007 WP-A）：
//! - 仅清洗发往前端（Web / PWA / Android）及写入 `Journal` 回放缓存的对外副本；
//! - 不修改内存运行态与已落盘正文（`antigravity-session-turns/`、`claude-session-turns/`），
//!   也不改名任何已发布对外协议字段。
use serde_json::Value;

use crate::internal_keys::{
    KEY_CLAUDE_AUTO_TURN, KEY_NATIVE_DONE, KEY_NATIVE_ENDED_WITHOUT_REPLY, KEY_NATIVE_USER_ID,
    KEY_NATIVE_WITHDRAWN, KEY_OFFSET, KEY_ORDER, KEY_PROCESS,
};

/// 红线白名单：Claude 前端历史对齐已直接依赖的 6 个轮次级历史契约键。
/// 严禁随意剥离或改名；任何协议演进须同步修改前端与兼容旧 Android 客户端。
pub const CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS: &[&str] = &[
    KEY_NATIVE_USER_ID,
    KEY_NATIVE_DONE,
    KEY_PROCESS,
    KEY_NATIVE_ENDED_WITHOUT_REPLY,
    KEY_CLAUDE_AUTO_TURN,
    KEY_NATIVE_WITHDRAWN,
];

/// 红线白名单：第三方官方协议保留键（MCP / ACP / Codex `item._meta`、`result._meta`、`params._meta`）。
/// 另注：前端入参草稿键 `composerDraft.skills[*]._offset`、`composerDraft.*._order` 属于入参契约，不在出站轮次/条目剥离路径中，不得误伤。
pub const PROTOCOL_PUBLIC_UNDERSCORE_KEYS: &[&str] = &["_meta"];

/// ARCH-R05 阶段 A：经全仓 99 个内部 `_` 键白名单逐一核验确认不含任何 Elves 内部键的工具载荷字段常量表。
/// 这些字段承载第三方工具调用入参、结果、结构化数据、命令输出或文件补丁，整体视为不透明用户数据：
/// 清洗与守门断言均不深入其子树，原样保留 `_id`、`__typename`、`_rev` 等合法业务键。
pub const OPAQUE_TOOL_PAYLOAD_FIELDS: &[&str] = &[
    "arguments",
    "result",
    "structuredContent",
    "input",
    "output",
    "aggregatedOutput",
    "stdout",
    "stderr",
    "rawInput",
    "rawOutput",
    "changes",
    "contentItems",
    "diff",
    "patch",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SanitizeProfile {
    /// AGY 与 Codex：在 Elves 结构层中除 `_meta` 外，剥离全部 `_` 前缀内部键。
    Strict,
    /// Claude：在 Elves 结构层中除 `_meta` 与显式登记的 6 个轮次前端契约键外，剥离全部 `_` 前缀内部键。
    ClaudeCompat,
}

/// Elves 公开 JSON 结构层作用域枚举（零堆分配，替代逐节点 `format!` JSON Pointer 路径拼接）。
///
/// 清洗器仅在下列结构层顶层剥离 `_` 内部键：
/// - `Frame` / `Params` / `Thread` / `Turn` / `Item` / `ContentPart` (`content[*]`) / `Request` / `QueueItem` / `ComposerDraft`；
/// - 工具载荷字段（[`OPAQUE_TOOL_PAYLOAD_FIELDS`]）及其他任意用户数据子树均整体跳过，绝不深入篡改用户数据。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SanitizeScope {
    Frame,
    Params,
    Thread,
    Turn,
    Item,
    ContentPart,
    Request,
    QueueItem,
    ComposerDraft,
    ComposerDraftEntry,
}

/// 剥离单个对象顶层的内部 `_` 键（无 `unwrap()`，非对象时静默无操作）。
pub fn strip_object_internal_keys(value: &mut Value, allowed: &[&str]) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.retain(|key, _| !key.starts_with('_') || allowed.contains(&key.as_str()));
}

fn is_opaque_tool_payload_field(key: &str) -> bool {
    OPAQUE_TOOL_PAYLOAD_FIELDS.contains(&key)
}

fn key_allowed_in_scope(scope: SanitizeScope, key: &str, profile: SanitizeProfile) -> bool {
    if PROTOCOL_PUBLIC_UNDERSCORE_KEYS.contains(&key) {
        return true;
    }
    if scope == SanitizeScope::ComposerDraftEntry && matches!(key, KEY_OFFSET | KEY_ORDER) {
        return true;
    }
    if profile == SanitizeProfile::ClaudeCompat && scope == SanitizeScope::Turn {
        return CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS.contains(&key);
    }
    false
}

/// 按当前 Elves 结构层作用域返回子对象的目标作用域；不在 Elves 结构层内的字段返回 `None`（不深入）。
fn child_object_scope(scope: SanitizeScope, key: &str) -> Option<SanitizeScope> {
    if is_opaque_tool_payload_field(key) {
        return None;
    }
    match scope {
        SanitizeScope::Frame | SanitizeScope::Params => match key {
            "params" if scope == SanitizeScope::Frame => Some(SanitizeScope::Params),
            "thread" => Some(SanitizeScope::Thread),
            "turn" => Some(SanitizeScope::Turn),
            "item" => Some(SanitizeScope::Item),
            "request" => Some(SanitizeScope::Request),
            "composerDraft" => Some(SanitizeScope::ComposerDraft),
            _ => None,
        },
        SanitizeScope::Thread => match key {
            "turn" => Some(SanitizeScope::Turn),
            "request" => Some(SanitizeScope::Request),
            "composerDraft" => Some(SanitizeScope::ComposerDraft),
            _ => None,
        },
        SanitizeScope::Turn => match key {
            "item" => Some(SanitizeScope::Item),
            // 兼容 `turnsAround` 中 `StoredTurn { turnSeq, turnId, payload: <Turn> }` 包装形态。
            "payload" => Some(SanitizeScope::Turn),
            _ => None,
        },
        SanitizeScope::Item => None,
        SanitizeScope::ContentPart => None,
        SanitizeScope::Request => (key == "params").then_some(SanitizeScope::Params),
        SanitizeScope::QueueItem => {
            (key == "composerDraft").then_some(SanitizeScope::ComposerDraft)
        }
        SanitizeScope::ComposerDraft => Some(SanitizeScope::ComposerDraftEntry),
        SanitizeScope::ComposerDraftEntry => None,
    }
}

/// 按当前 Elves 结构层作用域返回子数组元素的目标作用域；非结构数组字段返回 `None`（不深入）。
fn child_array_elem_scope(scope: SanitizeScope, key: &str) -> Option<SanitizeScope> {
    if is_opaque_tool_payload_field(key) {
        return None;
    }
    match scope {
        SanitizeScope::Frame | SanitizeScope::Params => match key {
            "threads" | "recent" | "pinnedThreads" | "sideThreads" | "subagents" => {
                Some(SanitizeScope::Thread)
            }
            "turns" => Some(SanitizeScope::Turn),
            "items" => Some(SanitizeScope::Item),
            "requests" => Some(SanitizeScope::Request),
            "queue" => Some(SanitizeScope::QueueItem),
            _ => None,
        },
        SanitizeScope::Thread => match key {
            "turns" => Some(SanitizeScope::Turn),
            "requests" => Some(SanitizeScope::Request),
            "queue" => Some(SanitizeScope::QueueItem),
            _ => None,
        },
        SanitizeScope::Turn => (key == "items").then_some(SanitizeScope::Item),
        SanitizeScope::Item => (key == "content").then_some(SanitizeScope::ContentPart),
        SanitizeScope::ContentPart
        | SanitizeScope::Request
        | SanitizeScope::QueueItem
        | SanitizeScope::ComposerDraftEntry => None,
        SanitizeScope::ComposerDraft => Some(SanitizeScope::ComposerDraftEntry),
    }
}

/// 基于作用域枚举的零分配 Elves 结构层清洗器：
/// 只剥离结构层顶层的内部 `_` 键，工具载荷与任意非结构业务字段整体跳过，零 `format!` 路径拼接。
fn sanitize_in_scope(value: &mut Value, scope: SanitizeScope, profile: SanitizeProfile) {
    let Some(map) = value.as_object_mut() else {
        return;
    };
    map.retain(|key, _| !key.starts_with('_') || key_allowed_in_scope(scope, key, profile));

    for (key, child) in map.iter_mut() {
        match child {
            Value::Object(_) => {
                if let Some(next_scope) = child_object_scope(scope, key) {
                    sanitize_in_scope(child, next_scope, profile);
                }
            }
            Value::Array(items) => {
                if let Some(elem_scope) = child_array_elem_scope(scope, key) {
                    for elem in items.iter_mut() {
                        sanitize_in_scope(elem, elem_scope, profile);
                    }
                }
            }
            _ => {}
        }
    }
}

/// 统一结构层清洗对外条目：仅清洗 `item` 顶层与 `content[*]` 顶层，工具载荷字段整体保持不透明。
pub fn sanitize_public_item(item: &mut Value, profile: SanitizeProfile) {
    sanitize_in_scope(item, SanitizeScope::Item, profile);
}

/// 统一结构层清洗对外轮次：覆盖 `turn` 顶层、`items[*]` 顶层及 `content[*]` 顶层，工具载荷字段整体保持不透明。
/// 调用方应先完成业务投影与装饰（如读取 `_nativeEditable`、消费 `_agySubagentNativeId` 生成 `agentThreadId`），
/// 最后统一经本函数剥离内部键。
pub fn sanitize_public_turn(turn: &mut Value, profile: SanitizeProfile) {
    sanitize_in_scope(turn, SanitizeScope::Turn, profile);
}

fn extract_private_underscore_keys(
    map: &mut serde_json::Map<String, Value>,
) -> serde_json::Map<String, Value> {
    let mut extracted = serde_json::Map::new();
    let keys_to_move: Vec<String> = map
        .keys()
        .filter(|key| {
            key.starts_with('_') && !PROTOCOL_PUBLIC_UNDERSCORE_KEYS.contains(&key.as_str())
        })
        .cloned()
        .collect();
    for key in keys_to_move {
        if let Some(val) = map.remove(&key) {
            extracted.insert(key, val);
        }
    }
    extracted
}

/// 将单轮 JSON 中的 Elves 结构层内部 `_` 状态（`turn` 顶层、`items[*]` 顶层及 `items[*].content[*]` 顶层，
/// `_meta` 除外）就地剥离并返回结构化 `internal_meta` 对象，供 SQLite `session_turns` 分列存储（ARCH-R05 阶段 B）。
///
/// 严格不深入 `OPAQUE_TOOL_PAYLOAD_FIELDS` 等工具载荷字段，保证用户数据中的 `_id` 等键原样保留在公开载荷中。
pub fn split_turn_internal_meta(turn: &mut Value) -> Value {
    let Some(turn_map) = turn.as_object_mut() else {
        return Value::Object(serde_json::Map::new());
    };
    let mut meta_root = serde_json::Map::new();
    let turn_extracted = extract_private_underscore_keys(turn_map);
    if !turn_extracted.is_empty() {
        meta_root.insert("turn".to_owned(), Value::Object(turn_extracted));
    }

    let mut items_meta = serde_json::Map::new();
    let mut content_meta = serde_json::Map::new();
    if let Some(items) = turn_map.get_mut("items").and_then(Value::as_array_mut) {
        for (item_idx, item) in items.iter_mut().enumerate() {
            let Some(item_map) = item.as_object_mut() else {
                continue;
            };
            let item_extracted = extract_private_underscore_keys(item_map);
            if !item_extracted.is_empty() {
                items_meta.insert(item_idx.to_string(), Value::Object(item_extracted));
            }
            if let Some(contents) = item_map.get_mut("content").and_then(Value::as_array_mut) {
                for (content_idx, part) in contents.iter_mut().enumerate() {
                    let Some(part_map) = part.as_object_mut() else {
                        continue;
                    };
                    let part_extracted = extract_private_underscore_keys(part_map);
                    if !part_extracted.is_empty() {
                        content_meta.insert(
                            format!("{item_idx}:{content_idx}"),
                            Value::Object(part_extracted),
                        );
                    }
                }
            }
        }
    }
    if !items_meta.is_empty() {
        meta_root.insert("items".to_owned(), Value::Object(items_meta));
    }
    if !content_meta.is_empty() {
        meta_root.insert("content".to_owned(), Value::Object(content_meta));
    }
    Value::Object(meta_root)
}

/// 将 `split_turn_internal_meta` 拆离的内部状态无损合并回单轮 JSON（用于后端热加载与展示投影前还原）。
/// `internal_meta` 为空对象或非对象时零开销跳过，天然兼容旧库未分列的历史记录。
pub fn merge_turn_internal_meta(turn: &mut Value, internal_meta: &Value) {
    let Some(meta_root) = internal_meta.as_object() else {
        return;
    };
    if meta_root.is_empty() {
        return;
    }
    let Some(turn_map) = turn.as_object_mut() else {
        return;
    };
    if let Some(turn_meta) = meta_root.get("turn").and_then(Value::as_object) {
        for (k, v) in turn_meta {
            turn_map.insert(k.clone(), v.clone());
        }
    }
    if let Some(items) = turn_map.get_mut("items").and_then(Value::as_array_mut) {
        if let Some(items_meta) = meta_root.get("items").and_then(Value::as_object) {
            for (idx_str, fields) in items_meta {
                if let Ok(idx) = idx_str.parse::<usize>()
                    && let Some(item_map) = items.get_mut(idx).and_then(Value::as_object_mut)
                    && let Some(fields_map) = fields.as_object()
                {
                    for (k, v) in fields_map {
                        item_map.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        if let Some(content_meta) = meta_root.get("content").and_then(Value::as_object) {
            for (coord, fields) in content_meta {
                if let Some((item_str, content_str)) = coord.split_once(':')
                    && let (Ok(item_idx), Ok(content_idx)) =
                        (item_str.parse::<usize>(), content_str.parse::<usize>())
                    && let Some(part_map) = items
                        .get_mut(item_idx)
                        .and_then(|item| item.get_mut("content"))
                        .and_then(Value::as_array_mut)
                        .and_then(|parts| parts.get_mut(content_idx))
                        .and_then(Value::as_object_mut)
                    && let Some(fields_map) = fields.as_object()
                {
                    for (k, v) in fields_map {
                        part_map.insert(k.clone(), v.clone());
                    }
                }
            }
        }
    }
}

/// 统一结构层清洗对外会话视图：覆盖 `thread` 顶层、`turns[*]`、`items[*]`、`content[*]`、`requests[*]` 与 `queue[*]`。
pub fn sanitize_public_thread(thread: &mut Value, profile: SanitizeProfile) {
    sanitize_in_scope(thread, SanitizeScope::Thread, profile);
}

/// 统一结构层清洗对外审批/提问请求：覆盖 `request` 顶层与 `params` 顶层，不深入工具入参载荷。
pub fn sanitize_public_request(request: &mut Value) {
    sanitize_in_scope(request, SanitizeScope::Request, SanitizeProfile::Strict);
}

/// 按指定 `SanitizeProfile` 统一结构层清洗对外广播事件帧（覆盖帧顶层、`params` 顶层及其中嵌套的 Elves 结构层）。
pub fn sanitize_public_frame_with_profile(frame: &mut Value, profile: SanitizeProfile) {
    sanitize_in_scope(frame, SanitizeScope::Frame, profile);
}

/// 统一结构层清洗 Codex / AGY 等严格对外广播事件帧（等价于 `sanitize_public_frame_with_profile(frame, SanitizeProfile::Strict)`）。
pub fn sanitize_public_frame(frame: &mut Value) {
    sanitize_public_frame_with_profile(frame, SanitizeProfile::Strict);
}

#[derive(Clone, Copy)]
enum PathSegment<'a> {
    Key(&'a str),
    Index(usize),
}

fn format_path_segments(segments: &[PathSegment<'_>], leaf_key: &str) -> String {
    let mut out = String::new();
    for seg in segments {
        out.push('/');
        match seg {
            PathSegment::Key(k) => out.push_str(k),
            PathSegment::Index(i) => {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "{i}");
            }
        }
    }
    out.push('/');
    out.push_str(leaf_key);
    out
}

/// 为通用守门断言推断根对象的 Elves 结构层作用域（零分配，兼容裸 turn/item/thread/request/frame 多种调用形态）。
fn infer_root_scope(value: &Value, profile: SanitizeProfile) -> SanitizeScope {
    let Some(map) = value.as_object() else {
        return SanitizeScope::Frame;
    };
    if map.contains_key("method") || map.contains_key("params") {
        return SanitizeScope::Frame;
    }
    if map.contains_key("turns") || map.contains_key("requests") {
        return SanitizeScope::Thread;
    }
    if map.contains_key("items") {
        return SanitizeScope::Turn;
    }
    if map.contains_key("composerDraft") {
        return SanitizeScope::QueueItem;
    }
    if profile == SanitizeProfile::ClaudeCompat
        && (map.contains_key("type") || map.contains_key("content"))
    {
        return SanitizeScope::Item;
    }
    SanitizeScope::Frame
}

fn assert_no_leaked_internal_keys_in_scope<'a>(
    value: &'a Value,
    scope: SanitizeScope,
    profile: SanitizeProfile,
    path: &mut Vec<PathSegment<'a>>,
) {
    let Some(map) = value.as_object() else {
        return;
    };
    for (key, child) in map {
        if key.starts_with('_') && !key_allowed_in_scope(scope, key, profile) {
            let pointer = format_path_segments(path, key);
            panic!("检测到对外 JSON 泄漏内部键（profile={profile:?}）：{pointer}");
        }
        match child {
            Value::Object(_) => {
                if let Some(next_scope) = child_object_scope(scope, key) {
                    path.push(PathSegment::Key(key));
                    assert_no_leaked_internal_keys_in_scope(child, next_scope, profile, path);
                    path.pop();
                }
            }
            Value::Array(items) => {
                if let Some(elem_scope) = child_array_elem_scope(scope, key) {
                    path.push(PathSegment::Key(key));
                    for (index, elem) in items.iter().enumerate() {
                        path.push(PathSegment::Index(index));
                        assert_no_leaked_internal_keys_in_scope(elem, elem_scope, profile, path);
                        path.pop();
                    }
                    path.pop();
                }
            }
            _ => {}
        }
    }
}

/// 通用 Elves 结构层出口守门断言：沿 Elves 结构层检查对外 JSON，凡遇到非白名单 `_` 内部键立即 panic 并打印路径；
/// 工具载荷字段（[`OPAQUE_TOOL_PAYLOAD_FIELDS`]）整体视为不透明用户数据不误报。
///
/// 保持无 `#[cfg(test)]` 门控并对外公开，方便 `elves-harness` 等下游 crate 的 `#[cfg(test)]` 模块直接复用。
pub fn assert_no_leaked_internal_keys(payload: &Value, profile: SanitizeProfile) {
    let root_scope = infer_root_scope(payload, profile);
    let mut path = Vec::with_capacity(8);
    assert_no_leaked_internal_keys_in_scope(payload, root_scope, profile, &mut path);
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
    fn claude_compat_keeps_6_contract_keys_and_strips_all_leaked_internal_keys() {
        let mut turn = json!({
            "id": "turn-claude-1",
            "status": "completed",
            // 6 个 Claude 轮次级契约键必须保留
            "_nativeUserId": "uuid-user-1",
            "_nativeDone": true,
            "_process": "gen-1",
            "_nativeEndedWithoutReply": false,
            "_claudeAutoTurn": true,
            "_nativeWithdrawn": false,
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
                    "_sdkTaskResult": { "secret": 1 },
                    "_claudeAgentId": "agent-123",
                    "_meta": { "k": "v" }
                }
            ]
        });

        sanitize_public_turn(&mut turn, SanitizeProfile::ClaudeCompat);
        assert_no_leaked_internal_keys(&turn, SanitizeProfile::ClaudeCompat);

        assert_eq!(CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS.len(), 6);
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
    fn scoped_sanitizers_close_structural_leaks_while_preserving_opaque_tool_payloads() {
        // 1) 严格事件帧：清洗 frame / params / thread / turn / item / content[*] / request / requests / queue / composerDraft 结构层，
        //    同时原样保留工具载荷字段（arguments / result / structuredContent / input / output）中的用户业务键（如 _id / __typename / _rev）。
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
                            "_acpRawInput": { "internal": true },
                            "arguments": { "_id": "doc-1", "__typename": "Item", "nested": { "_limit": 5 } },
                            "result": {
                                "_id": "res-doc-1",
                                "__typename": "QueryResult",
                                "rows": [{ "_id": "row-1", "_rev": 3, "nested": { "_tenant": "acme" } }],
                                "_meta": { "version": 2 }
                            },
                            "structuredContent": {
                                "_id": "sc-1",
                                "items": [{ "_id": "sc-row-1" }]
                            },
                            "input": { "_id": "in-1", "_filter": "active" },
                            "output": { "_id": "out-1", "_cursor": "c-2" }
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
                "request": { "id": "r-0", "params": { "_hidden": "x", "input": { "_id": "req-user-id" } }, "_generation": "g-1" },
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
        let item = &frame["params"]["turn"]["items"][0];
        assert!(item.get("_acpRawInput").is_none());
        assert_eq!(item["text"], "contains _underscore_text");
        // 工具载荷字段中的全部用户键必须原样保留，绝不误删。
        assert_eq!(item["arguments"]["_id"], "doc-1");
        assert_eq!(item["arguments"]["nested"]["_limit"], 5);
        assert_eq!(item["result"]["_id"], "res-doc-1");
        assert_eq!(item["result"]["__typename"], "QueryResult");
        assert_eq!(item["result"]["rows"][0]["_id"], "row-1");
        assert_eq!(item["result"]["rows"][0]["_rev"], 3);
        assert_eq!(item["result"]["rows"][0]["nested"]["_tenant"], "acme");
        assert_eq!(item["result"]["_meta"]["version"], 2);
        assert_eq!(item["structuredContent"]["_id"], "sc-1");
        assert_eq!(item["structuredContent"]["items"][0]["_id"], "sc-row-1");
        assert_eq!(item["input"]["_id"], "in-1");
        assert_eq!(item["output"]["_id"], "out-1");
        assert!(
            frame["params"]["thread"]
                .get("_internalThreadFlag")
                .is_none()
        );
        assert!(
            frame["params"]["thread"]["turns"][0]["items"][0]["content"][0]
                .get("_nativePath")
                .is_none()
        );
        assert!(
            frame["params"]["request"]["params"]
                .get("_hidden")
                .is_none()
        );
        assert_eq!(
            frame["params"]["request"]["params"]["input"]["_id"],
            "req-user-id"
        );
        assert!(frame["params"]["requests"][0].get("_claude").is_none());
        assert!(
            frame["params"]["requests"][0]["params"]
                .get("_token")
                .is_none()
        );
        assert_eq!(
            frame["params"]["queue"][0]["composerDraft"]["skills"][0]["_offset"],
            3
        );
        assert_eq!(
            frame["params"]["queue"][0]["composerDraft"]["skills"][0]["_order"],
            1
        );
        assert!(
            frame["params"]["queue"][0]["composerDraft"]
                .get("_internalDraft")
                .is_none()
        );

        // 2) ClaudeCompat 事件帧与线程：仅在 turn / turns[*] 层保留 6 个契约键，item / items[*] 层除 _meta 外全部剥离，
        //    绝不放行顶层误挂的 _nativeUserId、params 中的内部键或 requests 中的 _claude，
        //    同时原样保留工具 result 里的用户业务字段（如 _id）。
        let mut claude_frame = json!({
            "method": "claude/history/updated",
            "_nativeUserId": "frame-top-must-strip",
            "_targetDevice": "dev-1",
            "params": {
                "threadId": "claude-1",
                "_internalParam": "params-must-strip",
                "turns": [
                    {
                        "id": "turn-c1",
                        "_nativeUserId": "u-1",
                        "_nativeDone": true,
                        "_metricsRequests": [1],
                        "items": [
                            {
                                "id": "a-1",
                                "_claudeAgentId": "item-agent-strip",
                                "_nativeUserId": "item-must-strip",
                                "result": { "_id": "mongo-user-obj-1", "_meta": { "ok": true } }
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
        assert!(claude_frame["params"].get("_internalParam").is_none());
        assert_eq!(claude_frame["params"]["turns"][0]["_nativeUserId"], "u-1");
        assert_eq!(claude_frame["params"]["turns"][0]["_nativeDone"], true);
        assert!(
            claude_frame["params"]["turns"][0]
                .get("_metricsRequests")
                .is_none()
        );
        assert!(
            claude_frame["params"]["turns"][0]["items"][0]
                .get("_claudeAgentId")
                .is_none()
        );
        assert!(
            claude_frame["params"]["turns"][0]["items"][0]
                .get("_nativeUserId")
                .is_none()
        );
        assert_eq!(
            claude_frame["params"]["turns"][0]["items"][0]["result"]["_id"],
            "mongo-user-obj-1"
        );
        assert_eq!(
            claude_frame["params"]["turns"][0]["items"][0]["result"]["_meta"]["ok"],
            true
        );
        assert!(
            claude_frame["params"]["requests"][0]
                .get("_claude")
                .is_none()
        );
        assert!(
            claude_frame["params"]["requests"][0]
                .get("_nativeDone")
                .is_none()
        );

        // 3) sanitize_public_thread 清洗 thread 顶层、turns、items 与 requests。
        let mut thread = json!({
            "id": "claude-thread-1",
            "_internal": true,
            "turns": [
                {
                    "id": "t-1",
                    "_nativeDone": true,
                    "_stopRequested": true,
                    "items": [{ "id": "i-1", "_claudeAgentId": "strip", "_secret": 1 }]
                }
            ],
            "requests": [{ "id": "r-1", "_claude": { "x": 1 }, "params": { "_inner": 2 } }]
        });
        sanitize_public_thread(&mut thread, SanitizeProfile::ClaudeCompat);
        assert_no_leaked_internal_keys(&thread, SanitizeProfile::ClaudeCompat);
        assert!(thread.get("_internal").is_none());
        assert_eq!(thread["turns"][0]["_nativeDone"], true);
        assert!(thread["turns"][0].get("_stopRequested").is_none());
        assert!(
            thread["turns"][0]["items"][0]
                .get("_claudeAgentId")
                .is_none()
        );
        assert!(thread["turns"][0]["items"][0].get("_secret").is_none());
        assert!(thread["requests"][0].get("_claude").is_none());
        assert!(thread["requests"][0]["params"].get("_inner").is_none());
    }

    #[test]
    fn all_known_structural_internal_keys_are_stripped_at_their_scopes() {
        // 覆盖全仓 99 个白名单内部键中所有可能出现在对外结构层（Frame / Thread / Turn / Item / Content / Request）的键。
        let frame_keys = [
            "_generation",
            "_generationIndex",
            "_generationObservedAtMs",
            "_queueRecoveryCheck",
            "_server",
            "_targetDevice",
            "_elvesTaskStartedAtMs",
            "_billingComplete",
            "_billingParts",
            "_sessionBillingComplete",
            "_sessionBillingParts",
            "_sessionFeeBook",
        ];
        let thread_keys = ["_latestTurn", "_unavailable"];
        let turn_keys_non_claude = [
            "_acpUsage",
            "_acpUsageObservations",
            "_agyCheckpoints",
            "_agyForkMessageId",
            "_agyInheritedHistory",
            "_agyNativeWaits",
            "_agyNoModelUsage",
            "_agyPromptUsageResponses",
            "_agyReplayedWithoutTimestamps",
            "_agyUsageIncomplete",
            "_claudeApiRetry",
            "_claudeMessage",
            "_claudePlanCalls",
            "_claudeTaskSeed",
            "_claudeTasks",
            "_generationTiming",
            "_metricsFirstTokenObservedAtMs",
            "_metricsGenerationRequests",
            "_metricsLlmDurationMs",
            "_metricsRequests",
            "_metricsRetired",
            "_metricsUserHash",
            "_metricsVersion",
            "_nativeEditable",
            "_nativeRequestTimestamps",
            "_pendingPrompts",
            "_pendingUserItem",
            "_promptError",
            "_promptStop",
            "_promptUsage",
            "_rejectedInputId",
            "_sessionMissing",
            "_sideBoundaryInjected",
            "_sideBoundarySteeringId",
            "_stopRequested",
        ];
        let item_keys_non_claude = [
            "_acpDiffFromContent",
            "_acpKind",
            "_acpRawInput",
            "_acpRawOutput",
            "_acpTitle",
            "_agyContentTruncated",
            "_agyExternalMedia",
            "_agySpawnAccepted",
            "_agySpawnCompletedAtMs",
            "_agySubagentNativeId",
            "_agyTimerAccepted",
            "_claudeAgentId",
            "_namingPrompt",
            "_outputTruncated",
            "_processId",
            "_quoteTitleSource",
            "_sdkTaskResult",
            "_turnId",
        ];
        let content_keys = ["_nativePath"];
        let request_keys = ["_claude", "_generation", "_generationIndex"];
        let request_param_keys = [
            "_namingInput",
            "_quoteNamingSource",
            "_quotePromptStart",
            "_quoteTitleSource",
            "_previousQuoteWorkspacePaths",
            "_workspaceMentions",
            "_agyExternalMediaBlocks",
            "_queueEditFingerprint",
        ];

        let mut content_part = json!({ "type": "image", "url": "/img/demo" });
        for key in content_keys {
            content_part[key] = json!("strip");
        }
        let mut item = json!({
            "id": "item-all",
            "type": "mcpToolCall",
            "content": [content_part],
            "result": { "_id": "keep-user-id", "nested": { "_rev": 9, "__typename": "UserRow" } },
            "structuredContent": { "_id": "keep-sc-id" },
            "arguments": { "_id": "keep-arg-id" },
            "input": { "_id": "keep-input-id" },
            "output": { "_id": "keep-output-id" },
        });
        for key in item_keys_non_claude {
            item[key] = json!("strip");
        }

        let mut turn = json!({ "id": "turn-all", "items": [item] });
        for key in turn_keys_non_claude {
            turn[key] = json!("strip");
        }
        for key in CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS {
            turn[*key] = json!(true);
        }

        let mut req_params = json!({ "threadId": "t-1", "arguments": { "_id": "keep-req-arg" } });
        for key in request_param_keys {
            req_params[key] = json!("strip");
        }
        let mut request = json!({ "id": "req-all", "params": req_params });
        for key in request_keys {
            request[key] = json!("strip");
        }

        let mut thread = json!({
            "id": "thread-all",
            "turns": [turn],
            "requests": [request],
        });
        for key in thread_keys {
            thread[key] = json!("strip");
        }

        let mut frame = json!({
            "method": "thread/updated",
            "params": { "thread": thread },
        });
        for key in frame_keys {
            frame[key] = json!("strip");
        }

        // Strict 模式：全部结构层内部键（含 Claude 契约键）均须剥离，工具载荷用户键全部保留。
        let mut strict_frame = frame.clone();
        sanitize_public_frame(&mut strict_frame);
        assert_no_leaked_internal_keys(&strict_frame, SanitizeProfile::Strict);
        for key in frame_keys {
            assert!(strict_frame.get(key).is_none(), "Strict 未剥离 frame.{key}");
        }
        let s_thread = &strict_frame["params"]["thread"];
        for key in thread_keys {
            assert!(s_thread.get(key).is_none(), "Strict 未剥离 thread.{key}");
        }
        let s_turn = &s_thread["turns"][0];
        for key in turn_keys_non_claude
            .iter()
            .chain(CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS.iter())
        {
            assert!(s_turn.get(*key).is_none(), "Strict 未剥离 turn.{key}");
        }
        let s_item = &s_turn["items"][0];
        for key in item_keys_non_claude {
            assert!(s_item.get(key).is_none(), "Strict 未剥离 item.{key}");
        }
        assert!(s_item["content"][0].get("_nativePath").is_none());
        assert_eq!(s_item["result"]["_id"], "keep-user-id");
        assert_eq!(s_item["result"]["nested"]["_rev"], 9);
        assert_eq!(s_item["structuredContent"]["_id"], "keep-sc-id");
        assert_eq!(s_item["arguments"]["_id"], "keep-arg-id");
        assert_eq!(s_item["input"]["_id"], "keep-input-id");
        assert_eq!(s_item["output"]["_id"], "keep-output-id");
        let s_req = &s_thread["requests"][0];
        for key in request_keys {
            assert!(s_req.get(key).is_none(), "Strict 未剥离 request.{key}");
        }
        for key in request_param_keys {
            assert!(
                s_req["params"].get(key).is_none(),
                "Strict 未剥离 request.params.{key}"
            );
        }
        assert_eq!(s_req["params"]["arguments"]["_id"], "keep-req-arg");

        // ClaudeCompat 模式：6 个 turn 契约键保留，其余全部结构层内部键均须剥离。
        let mut claude_frame = frame;
        sanitize_public_frame_with_profile(&mut claude_frame, SanitizeProfile::ClaudeCompat);
        assert_no_leaked_internal_keys(&claude_frame, SanitizeProfile::ClaudeCompat);
        let c_turn = &claude_frame["params"]["thread"]["turns"][0];
        for key in turn_keys_non_claude {
            assert!(c_turn.get(key).is_none(), "ClaudeCompat 未剥离 turn.{key}");
        }
        for key in CLAUDE_PUBLIC_UNDERSCORE_TURN_KEYS {
            assert!(
                c_turn.get(*key).is_some(),
                "ClaudeCompat 应保留轮次契约键 {key}"
            );
        }
        let c_item = &c_turn["items"][0];
        for key in item_keys_non_claude {
            assert!(c_item.get(key).is_none(), "ClaudeCompat 未剥离 item.{key}");
        }
        assert!(c_item["content"][0].get("_nativePath").is_none());
        assert_eq!(c_item["result"]["_id"], "keep-user-id");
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

    #[test]
    fn split_and_merge_turn_internal_meta_separates_private_keys_and_round_trips() {
        let original = json!({
            "id": "turn-split-1",
            "status": "completed",
            "_meta": { "traceId": "keep-protocol-meta" },
            "_nativeUserId": "native-u-1",
            "_nativeDone": true,
            "_acpUsage": { "inputTokens": 42, "source": "transcript" },
            "_agyCheckpoints": [{ "step": 3 }],
            "items": [
                {
                    "id": "u-1",
                    "type": "userMessage",
                    "_namingPrompt": "隐藏命名提示",
                    "_agyExternalMedia": [{ "fileName": "a.pdf" }],
                    "content": [
                        { "type": "text", "text": "hello" },
                        { "type": "image", "url": "/api/img/1", "_nativePath": "/tmp/1.png", "_meta": { "w": 10 } }
                    ]
                },
                {
                    "id": "call-1",
                    "type": "dynamicToolCall",
                    "_acpKind": "read",
                    "result": { "_id": "opaque-user-payload", "_internal": 123 }
                }
            ]
        });

        let mut public_turn = original.clone();
        let meta = split_turn_internal_meta(&mut public_turn);

        // 公开负载不含任何私有 `_` 键（协议 `_meta` 与工具载荷 `_id` 必须原样保留）
        assert_no_leaked_internal_keys(&public_turn, SanitizeProfile::Strict);
        assert_eq!(public_turn["_meta"]["traceId"], "keep-protocol-meta");
        assert_eq!(public_turn["items"][0]["content"][1]["_meta"]["w"], 10);
        assert_eq!(
            public_turn["items"][1]["result"]["_id"],
            "opaque-user-payload"
        );
        assert_eq!(public_turn["items"][1]["result"]["_internal"], 123);

        // 私有元数据精确保存三层内部键
        assert_eq!(meta["turn"]["_nativeUserId"], "native-u-1");
        assert_eq!(meta["turn"]["_nativeDone"], true);
        assert_eq!(meta["items"]["0"]["_namingPrompt"], "隐藏命名提示");
        assert_eq!(meta["content"]["0:1"]["_nativePath"], "/tmp/1.png");
        assert_eq!(meta["items"]["1"]["_acpKind"], "read");

        // 合并还原后与原轮次 100% 字节级一致
        let mut restored = public_turn.clone();
        merge_turn_internal_meta(&mut restored, &meta);
        assert_eq!(restored, original);
    }

    #[test]
    fn sanitize_preserves_pending_steering_public_fields() {
        let mut frame = json!({
            "method": "item/updated",
            "params": {
                "threadId": "t-1",
                "turnId": "turn-1",
                "item": {
                    "id": "steer-1",
                    "type": "userMessage",
                    "clientId": "c-1",
                    "turnId": "turn-1",
                    "pendingSteering": true,
                    "sentAtMs": 1_798_300_000_123_u64,
                    "_namingPrompt": "secret-internal"
                }
            }
        });
        sanitize_public_frame(&mut frame);
        let item = &frame["params"]["item"];
        assert_eq!(item["clientId"], "c-1");
        assert_eq!(item["turnId"], "turn-1");
        assert_eq!(item["pendingSteering"], true);
        assert_eq!(item["sentAtMs"], 1_798_300_000_123_u64);
        assert!(item.get("_namingPrompt").is_none());
    }
}
