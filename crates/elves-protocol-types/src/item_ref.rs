//! 会话条目、轮次、线程、事件帧、命令载荷与指标对象的强类型访问视图（ARCH-001 前段 / ARCH-R05）。
//!
//! 定位边界：
//! - 仅包装 `&'a Value` / `&'a mut Value`（以及极少数直接持有 `&'a Map<String, Value>` / `&'a mut Map<String, Value>` 的场景），
//!   零额外协议字段、不改变底层 JSON 形状与已发布对外协议；
//! - 全仓 91 个内部 `_` 键的业务读写一律通过本模块的逐字段强类型方法完成，不再在业务模块散落 `[KEY_*]`、
//!   `.get(KEY_*)` / `.insert(KEY_*, ...)` 或 `set_field(KEY_*, ...)` 通用键值访问。
use serde_json::{Map, Value, json};

use crate::internal_keys::*;

/// 归一化状态值读取：兼容裸字符串及 `{"type": ...}` / `{"status": ...}` 对象形态。
pub fn value_status_str(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value.get("type").and_then(Value::as_str))
        .or_else(|| value.get("status").and_then(Value::as_str))
}

#[inline]
fn set_obj_field(target: &mut Value, key: &str, value: Value) {
    if let Some(map) = target.as_object_mut() {
        map.insert(key.to_owned(), value);
    }
}

#[inline]
fn remove_obj_field(target: &mut Value, key: &str) -> Option<Value> {
    target.as_object_mut().and_then(|map| map.remove(key))
}

#[inline]
fn ensure_obj_array_mut<'a>(target: &'a mut Value, key: &str) -> Option<&'a mut Vec<Value>> {
    let map = target.as_object_mut()?;
    let entry = map
        .entry(key.to_owned())
        .or_insert_with(|| Value::Array(Vec::new()));
    if !entry.is_array() {
        *entry = Value::Array(Vec::new());
    }
    entry.as_array_mut()
}

#[inline]
fn ensure_obj_map_mut<'a>(target: &'a mut Value, key: &str) -> Option<&'a mut Map<String, Value>> {
    let map = target.as_object_mut()?;
    let entry = map
        .entry(key.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    entry.as_object_mut()
}

// ============================================================================
// ItemRef / ItemMut / ItemMapMut —— 会话条目强类型访问器
// ============================================================================

/// 会话条目的零拷贝只读视图：集中高频公共字段与全部条目级内部 `_` 键强类型读取。
#[derive(Clone, Copy, Debug)]
pub struct ItemRef<'a>(&'a Value);

impl<'a> ItemRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    #[inline]
    pub const fn as_value(self) -> &'a Value {
        self.0
    }

    pub fn id(self) -> Option<&'a str> {
        self.0.get("id").and_then(Value::as_str)
    }

    pub fn kind(self) -> Option<&'a str> {
        self.0.get("type").and_then(Value::as_str)
    }

    pub fn status(self) -> Option<&'a str> {
        self.0.get("status").and_then(Value::as_str)
    }

    pub fn status_str(self) -> Option<&'a str> {
        self.0.get("status").and_then(value_status_str)
    }

    pub fn display_status(self) -> Option<&'a str> {
        self.0.get("displayStatus").and_then(Value::as_str)
    }

    pub fn display_status_str(self) -> Option<&'a str> {
        self.0.get("displayStatus").and_then(value_status_str)
    }

    pub fn source(self) -> Option<&'a str> {
        self.0.get("source").and_then(Value::as_str)
    }

    pub fn tool(self) -> Option<&'a str> {
        self.0.get("tool").and_then(Value::as_str)
    }

    pub fn agent_thread_id(self) -> Option<&'a str> {
        self.0.get("agentThreadId").and_then(Value::as_str)
    }

    pub fn started_at_ms(self) -> Option<u64> {
        self.0.get("startedAtMs").and_then(Value::as_u64)
    }

    pub fn completed_at_ms(self) -> Option<u64> {
        self.0.get("completedAtMs").and_then(Value::as_u64)
    }

    pub fn sent_at_ms(self) -> Option<u64> {
        self.0.get("sentAtMs").and_then(Value::as_u64)
    }

    pub fn client_id(self) -> Option<&'a str> {
        self.0.get("clientId").and_then(Value::as_str)
    }

    pub fn pending_steering(self) -> bool {
        self.0.get("pendingSteering").and_then(Value::as_bool) == Some(true)
    }

    pub fn turn_id(self) -> Option<&'a str> {
        self.0.get("turnId").and_then(Value::as_str)
    }

    /// 统一终态谓词，与三后端状态机保持一致。
    pub fn is_terminal(self) -> bool {
        matches!(
            self.status(),
            Some("completed" | "failed" | "interrupted" | "declined")
        )
    }

    pub fn is_failed_or_interrupted(self) -> bool {
        matches!(self.status(), Some("failed" | "interrupted"))
    }

    pub fn is_type(self, expected: &str) -> bool {
        self.kind() == Some(expected)
    }

    // ---- 条目级内部键强类型只读访问器（ARCH-R05） ----

    pub fn agy_subagent_native_id(self) -> Option<&'a str> {
        self.0
            .get(KEY_AGY_SUBAGENT_NATIVE_ID)
            .and_then(Value::as_str)
    }

    pub fn agy_spawn_accepted(self) -> bool {
        self.0.get(KEY_AGY_SPAWN_ACCEPTED).and_then(Value::as_bool) == Some(true)
    }

    pub fn agy_spawn_completed_at_ms(self) -> Option<u64> {
        self.0
            .get(KEY_AGY_SPAWN_COMPLETED_AT_MS)
            .and_then(Value::as_u64)
    }

    pub fn has_agy_spawn_completed_at_ms(self) -> bool {
        self.0.get(KEY_AGY_SPAWN_COMPLETED_AT_MS).is_some()
    }

    pub fn agy_timer_accepted(self) -> bool {
        self.0.get(KEY_AGY_TIMER_ACCEPTED).and_then(Value::as_bool) == Some(true)
    }

    pub fn agy_content_truncated(self) -> bool {
        self.0
            .get(KEY_AGY_CONTENT_TRUNCATED)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn agy_external_media(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_AGY_EXTERNAL_MEDIA)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    pub fn agy_external_media_value(self) -> Option<&'a Value> {
        self.0.get(KEY_AGY_EXTERNAL_MEDIA)
    }

    pub fn acp_kind(self) -> Option<&'a str> {
        self.0.get(KEY_ACP_KIND).and_then(Value::as_str)
    }

    pub fn acp_title(self) -> Option<&'a str> {
        self.0.get(KEY_ACP_TITLE).and_then(Value::as_str)
    }

    pub fn acp_raw_input(self) -> Option<&'a Value> {
        self.0.get(KEY_ACP_RAW_INPUT)
    }

    pub fn acp_raw_output(self) -> Option<&'a Value> {
        self.0.get(KEY_ACP_RAW_OUTPUT)
    }

    pub fn acp_diff_from_content(self) -> bool {
        self.0
            .get(KEY_ACP_DIFF_FROM_CONTENT)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn side_boundary_steering_id(self) -> Option<&'a str> {
        self.0
            .get(KEY_SIDE_BOUNDARY_STEERING_ID)
            .and_then(Value::as_str)
    }

    pub fn claude_agent_id(self) -> Option<&'a str> {
        self.0.get(KEY_CLAUDE_AGENT_ID).and_then(Value::as_str)
    }

    pub fn sdk_task_result(self) -> Option<&'a Value> {
        self.0.get(KEY_SDK_TASK_RESULT)
    }

    pub fn is_sdk_task_result(self) -> bool {
        self.0.get(KEY_SDK_TASK_RESULT).and_then(Value::as_bool) == Some(true)
    }

    pub fn is_output_truncated(self) -> bool {
        self.0.get(KEY_OUTPUT_TRUNCATED).and_then(Value::as_bool) == Some(true)
    }

    pub fn naming_prompt(self) -> Option<&'a str> {
        self.0.get(KEY_NAMING_PROMPT).and_then(Value::as_str)
    }

    pub fn quote_title_source(self) -> Option<&'a str> {
        self.0.get(KEY_QUOTE_TITLE_SOURCE).and_then(Value::as_str)
    }

    pub fn quote_title_source_value(self) -> Option<&'a Value> {
        self.0.get(KEY_QUOTE_TITLE_SOURCE)
    }

    /// 遍历条目中参与“是否产生新增正文（未读判定）”比对的内容字段，
    /// 过滤掉状态、时间戳及后台任务结果等观察元数据。
    pub fn unread_content_fields(self) -> impl Iterator<Item = (&'a str, &'a Value)> {
        self.0
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(field, _)| {
                !matches!(
                    field.as_str(),
                    "id" | "clientId"
                        | "status"
                        | "sentAtMs"
                        | "pendingSteering"
                        | "turnId"
                        | "backgroundStatus"
                        | "statusOnly"
                        | "ambient"
                        | KEY_SDK_TASK_RESULT
                        | "startedAtMs"
                        | "backgroundEndedAtMs"
                        | "phase"
                        | "waveCompleted"
                        | "waveDurationMs"
                )
            })
            .map(|(field, value)| (field.as_str(), value))
    }
}

/// 会话条目的类型化可变视图（逐字段强类型写入，不暴露通用键名入参方法）。
pub struct ItemMut<'a>(&'a mut Value);

impl<'a> ItemMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    #[inline]
    pub fn as_ref(&self) -> ItemRef<'_> {
        ItemRef::new(self.0)
    }

    pub fn set_client_id(&mut self, client_id: impl Into<String>) {
        set_obj_field(self.0, "clientId", json!(client_id.into()));
    }

    pub fn set_pending_steering(&mut self, pending: bool) {
        if pending {
            set_obj_field(self.0, "pendingSteering", json!(true));
        } else {
            remove_obj_field(self.0, "pendingSteering");
        }
    }

    pub fn set_sent_at_ms(&mut self, ms: u64) {
        set_obj_field(self.0, "sentAtMs", json!(ms));
    }

    pub fn set_turn_id(&mut self, turn_id: impl Into<String>) {
        set_obj_field(self.0, "turnId", json!(turn_id.into()));
    }

    pub fn clear_turn_id(&mut self) -> Option<Value> {
        remove_obj_field(self.0, "turnId")
    }

    pub fn set_agy_subagent_native_id(&mut self, native_id: impl Into<String>) {
        set_obj_field(self.0, KEY_AGY_SUBAGENT_NATIVE_ID, json!(native_id.into()));
    }

    pub fn clear_agy_subagent_native_id(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_AGY_SUBAGENT_NATIVE_ID)
    }

    pub fn set_agy_spawn_accepted(&mut self, accepted: bool) {
        if accepted {
            set_obj_field(self.0, KEY_AGY_SPAWN_ACCEPTED, json!(true));
        } else {
            remove_obj_field(self.0, KEY_AGY_SPAWN_ACCEPTED);
        }
    }

    pub fn set_agy_spawn_completed_at_ms(&mut self, ms: u64) {
        set_obj_field(self.0, KEY_AGY_SPAWN_COMPLETED_AT_MS, json!(ms));
    }

    pub fn set_agy_spawn_completed_at_ms_value(&mut self, value: Value) {
        set_obj_field(self.0, KEY_AGY_SPAWN_COMPLETED_AT_MS, value);
    }

    pub fn set_agy_timer_accepted(&mut self, accepted: bool) {
        if accepted {
            set_obj_field(self.0, KEY_AGY_TIMER_ACCEPTED, json!(true));
        } else {
            remove_obj_field(self.0, KEY_AGY_TIMER_ACCEPTED);
        }
    }

    pub fn set_agy_content_truncated(&mut self, truncated: bool) {
        if truncated {
            set_obj_field(self.0, KEY_AGY_CONTENT_TRUNCATED, json!(true));
        } else {
            remove_obj_field(self.0, KEY_AGY_CONTENT_TRUNCATED);
        }
    }

    pub fn clear_agy_content_truncated(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_AGY_CONTENT_TRUNCATED)
    }

    pub fn set_agy_external_media(&mut self, media: Value) {
        set_obj_field(self.0, KEY_AGY_EXTERNAL_MEDIA, media);
    }

    pub fn set_acp_kind(&mut self, kind: impl Into<String>) {
        set_obj_field(self.0, KEY_ACP_KIND, json!(kind.into()));
    }

    pub fn set_acp_title(&mut self, title: impl Into<String>) {
        set_obj_field(self.0, KEY_ACP_TITLE, json!(title.into()));
    }

    pub fn set_acp_raw_input(&mut self, raw_input: Value) {
        set_obj_field(self.0, KEY_ACP_RAW_INPUT, raw_input);
    }

    pub fn set_acp_raw_output(&mut self, raw_output: Value) {
        set_obj_field(self.0, KEY_ACP_RAW_OUTPUT, raw_output);
    }

    pub fn remove_acp_raw_output(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_ACP_RAW_OUTPUT)
    }

    pub fn set_acp_diff_from_content(&mut self, from_content: bool) {
        if from_content {
            set_obj_field(self.0, KEY_ACP_DIFF_FROM_CONTENT, json!(true));
        } else {
            remove_obj_field(self.0, KEY_ACP_DIFF_FROM_CONTENT);
        }
    }

    pub fn set_claude_agent_id(&mut self, agent_id: impl Into<String>) {
        set_obj_field(self.0, KEY_CLAUDE_AGENT_ID, json!(agent_id.into()));
    }

    pub fn set_sdk_task_result(&mut self, is_result: bool) {
        if is_result {
            set_obj_field(self.0, KEY_SDK_TASK_RESULT, json!(true));
        } else {
            remove_obj_field(self.0, KEY_SDK_TASK_RESULT);
        }
    }

    pub fn set_naming_prompt(&mut self, prompt: Value) {
        set_obj_field(self.0, KEY_NAMING_PROMPT, prompt);
    }

    pub fn set_quote_title_source(&mut self, source: Value) {
        set_obj_field(self.0, KEY_QUOTE_TITLE_SOURCE, source);
    }
}

/// 统一为三实例“已接收、待生效” `userMessage` 条目补齐协议字段（阶段 0.6 第 2.2 节）：
/// `clientId`（全程不变）、`pendingSteering: true`、`turnId` 与 `sentAtMs`（交给 CLI 的时刻）。
pub fn apply_pending_steering_item_fields(
    item: &mut Value,
    client_id: &str,
    turn_id: &str,
    sent_at_ms: u64,
) {
    let mut mutator = ItemMut::new(item);
    if !client_id.is_empty() {
        mutator.set_client_id(client_id);
    }
    mutator.set_pending_steering(true);
    if !turn_id.is_empty() {
        mutator.set_turn_id(turn_id);
    }
    if sent_at_ms > 0 {
        mutator.set_sent_at_ms(sent_at_ms);
    }
}

/// 引导生效归位时移除条目上的 `pendingSteering` 标记，返回移除前是否为待生效态。
pub fn clear_pending_steering_item_flag(item: &mut Value) -> bool {
    let was_pending = ItemRef::new(item).pending_steering();
    if was_pending {
        ItemMut::new(item).set_pending_steering(false);
    }
    was_pending
}

/// 统一为三实例发送/引导 HTTP 回执补齐 `clientUserMessageId`、`clientId`、`turnId`、`sentAtMs` 与 `pendingSteering` 字段。
pub fn apply_steering_receipt_fields(
    receipt: &mut Value,
    client_id: &str,
    turn_id: Option<&str>,
    sent_at_ms: u64,
    pending_steering: bool,
) {
    let Some(map) = receipt.as_object_mut() else {
        return;
    };
    if !client_id.is_empty() {
        if map
            .get("clientUserMessageId")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        {
            map.insert("clientUserMessageId".to_owned(), json!(client_id));
        }
        map.insert("clientId".to_owned(), json!(client_id));
    }
    if let Some(tid) = turn_id.filter(|s| !s.is_empty()) {
        map.insert("turnId".to_owned(), json!(tid));
    }
    if sent_at_ms > 0 {
        map.insert("sentAtMs".to_owned(), json!(sent_at_ms));
    }
    map.insert("pendingSteering".to_owned(), json!(pending_steering));
}

/// 已解包为 `&mut Map<String, Value>` 的条目可变视图。
pub struct ItemMapMut<'a>(&'a mut Map<String, Value>);

impl<'a> ItemMapMut<'a> {
    #[inline]
    pub fn new(map: &'a mut Map<String, Value>) -> Self {
        Self(map)
    }

    pub fn acp_raw_output(&self) -> Option<&Value> {
        self.0.get(KEY_ACP_RAW_OUTPUT)
    }

    pub fn remove_acp_raw_output(&mut self) -> Option<Value> {
        self.0.remove(KEY_ACP_RAW_OUTPUT)
    }

    pub fn has_agy_spawn_completed_at_ms(&self) -> bool {
        self.0.contains_key(KEY_AGY_SPAWN_COMPLETED_AT_MS)
    }

    pub fn set_agy_spawn_completed_at_ms_value(&mut self, value: Value) {
        self.0
            .insert(KEY_AGY_SPAWN_COMPLETED_AT_MS.to_owned(), value);
    }

    pub fn clear_agy_subagent_native_id(&mut self) -> Option<Value> {
        self.0.remove(KEY_AGY_SUBAGENT_NATIVE_ID)
    }
}

// ============================================================================
// ContentPartRef / ContentPartMut —— 消息内容块（图像等）强类型访问器
// ============================================================================

/// 消息内容块（如图片 `content[*]`）只读视图。
#[derive(Clone, Copy, Debug)]
pub struct ContentPartRef<'a>(&'a Value);

impl<'a> ContentPartRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    pub fn native_path(self) -> Option<&'a str> {
        self.0.get(KEY_NATIVE_PATH).and_then(Value::as_str)
    }

    pub fn native_path_value(self) -> Option<&'a Value> {
        self.0.get(KEY_NATIVE_PATH)
    }

    pub fn has_native_path(self) -> bool {
        self.native_path().is_some()
    }
}

/// 消息内容块可变视图。
pub struct ContentPartMut<'a>(&'a mut Value);

impl<'a> ContentPartMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    pub fn set_native_path(&mut self, path: impl Into<String>) {
        set_obj_field(self.0, KEY_NATIVE_PATH, json!(path.into()));
    }
}

// ============================================================================
// TurnRef / TurnMut —— 轮次强类型访问器
// ============================================================================

/// 轮次只读视图（基于 `&Value`，暴露公共字段及全部轮次级内部 `_` 键强类型读取）。
#[derive(Clone, Copy, Debug)]
pub struct TurnRef<'a>(&'a Value);

impl<'a> TurnRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    #[inline]
    pub const fn as_value(self) -> &'a Value {
        self.0
    }

    pub fn id(self) -> Option<&'a str> {
        self.0.get("id").and_then(Value::as_str)
    }

    pub fn turn_id(self) -> Option<&'a str> {
        self.id()
            .or_else(|| self.0.get("turnId").and_then(Value::as_str))
    }

    pub fn status_str(self) -> Option<&'a str> {
        self.0.get("status").and_then(value_status_str)
    }

    pub fn items(self) -> impl Iterator<Item = ItemRef<'a>> + 'a {
        self.0
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(ItemRef::new)
    }

    // ---- `_native*` 键族 ----

    pub fn native_user_id(self) -> Option<&'a str> {
        self.0.get(KEY_NATIVE_USER_ID).and_then(Value::as_str)
    }

    pub fn native_user_id_value(self) -> Option<&'a Value> {
        self.0.get(KEY_NATIVE_USER_ID)
    }

    pub fn native_done(self) -> bool {
        self.0.get(KEY_NATIVE_DONE).and_then(Value::as_bool) == Some(true)
    }

    pub fn native_editable(self) -> bool {
        self.0.get(KEY_NATIVE_EDITABLE).and_then(Value::as_bool) == Some(true)
    }

    pub fn native_ended_without_reply(self) -> bool {
        self.0
            .get(KEY_NATIVE_ENDED_WITHOUT_REPLY)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn native_request_timestamps(self) -> Option<&'a Value> {
        self.0.get(KEY_NATIVE_REQUEST_TIMESTAMPS)
    }

    pub fn has_native_request_timestamps(self) -> bool {
        self.0
            .get(KEY_NATIVE_REQUEST_TIMESTAMPS)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn native_withdrawn(self) -> bool {
        self.0.get(KEY_NATIVE_WITHDRAWN).and_then(Value::as_bool) == Some(true)
    }

    // ---- `_metrics*` 键族 ----

    pub fn is_metrics_retired(self) -> bool {
        self.0.get(KEY_METRICS_RETIRED).and_then(Value::as_bool) == Some(true)
    }

    pub fn metrics_requests(self) -> Option<&'a Value> {
        self.0.get(KEY_METRICS_REQUESTS)
    }

    pub fn metrics_requests_map(self) -> Option<&'a Map<String, Value>> {
        self.0.get(KEY_METRICS_REQUESTS).and_then(Value::as_object)
    }

    pub fn metrics_request(self, id: &str) -> Option<&'a Value> {
        self.metrics_requests_map().and_then(|map| map.get(id))
    }

    pub fn metrics_llm_duration_ms(self) -> Option<u64> {
        self.0
            .get(KEY_METRICS_LLM_DURATION_MS)
            .and_then(Value::as_u64)
    }

    pub fn metrics_generation_requests(self) -> Option<&'a Value> {
        self.0.get(KEY_METRICS_GENERATION_REQUESTS)
    }

    pub fn metrics_generation_request(self, id: &str) -> Option<&'a Value> {
        self.0
            .get(KEY_METRICS_GENERATION_REQUESTS)
            .and_then(Value::as_object)
            .and_then(|map| map.get(id))
    }

    pub fn metrics_first_token_observed_at_ms(self) -> Option<&'a Value> {
        self.0.get(KEY_METRICS_FIRST_TOKEN_OBSERVED_AT_MS)
    }

    pub fn has_metrics_first_token_observed_at_ms(self) -> bool {
        self.0
            .get(KEY_METRICS_FIRST_TOKEN_OBSERVED_AT_MS)
            .is_some_and(|v| !v.is_null())
    }

    pub fn metrics_version(self) -> Option<u64> {
        self.0.get(KEY_METRICS_VERSION).and_then(Value::as_u64)
    }

    pub fn metrics_user_hash(self) -> Option<&'a str> {
        self.0.get(KEY_METRICS_USER_HASH).and_then(Value::as_str)
    }

    // ---- `_acp*` 键族 ----

    pub fn acp_usage(self) -> Option<&'a Value> {
        self.0.get(KEY_ACP_USAGE)
    }

    pub fn has_acp_usage(self) -> bool {
        self.0.get(KEY_ACP_USAGE).is_some_and(Value::is_object)
    }

    pub fn acp_usage_last_step_index(self) -> Option<u64> {
        self.0
            .get(KEY_ACP_USAGE)
            .and_then(|u| u.get("lastStepIndex"))
            .and_then(Value::as_u64)
    }

    pub fn acp_usage_observations(self) -> Option<&'a Value> {
        self.0.get(KEY_ACP_USAGE_OBSERVATIONS)
    }

    // ---- `_agy*` 键族 ----

    pub fn agy_inherited_history(self) -> bool {
        self.0
            .get(KEY_AGY_INHERITED_HISTORY)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn agy_replayed_without_timestamps(self) -> bool {
        self.0
            .get(KEY_AGY_REPLAYED_WITHOUT_TIMESTAMPS)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn agy_fork_message_id(self) -> Option<&'a str> {
        self.0.get(KEY_AGY_FORK_MESSAGE_ID).and_then(Value::as_str)
    }

    pub fn agy_checkpoints(self) -> Option<&'a Value> {
        self.0.get(KEY_AGY_CHECKPOINTS)
    }

    pub fn agy_native_waits(self) -> Option<&'a Value> {
        self.0.get(KEY_AGY_NATIVE_WAITS)
    }

    pub fn agy_native_waits_array(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_AGY_NATIVE_WAITS)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    pub fn has_agy_native_waits(self) -> bool {
        self.0.get(KEY_AGY_NATIVE_WAITS).is_some()
    }

    pub fn agy_no_model_usage(self) -> bool {
        self.0.get(KEY_AGY_NO_MODEL_USAGE).and_then(Value::as_bool) == Some(true)
    }

    pub fn agy_prompt_usage_responses(self) -> Option<u64> {
        self.0
            .get(KEY_AGY_PROMPT_USAGE_RESPONSES)
            .and_then(Value::as_u64)
    }

    pub fn agy_usage_incomplete(self) -> bool {
        self.0
            .get(KEY_AGY_USAGE_INCOMPLETE)
            .and_then(Value::as_bool)
            == Some(true)
    }

    // ---- `_claude*` 键族 ----

    pub fn is_claude_auto_turn(self) -> bool {
        self.0.get(KEY_CLAUDE_AUTO_TURN).and_then(Value::as_bool) == Some(true)
    }

    pub fn claude_message_id(self) -> Option<&'a str> {
        self.0.get(KEY_CLAUDE_MESSAGE).and_then(Value::as_str)
    }

    pub fn claude_plan_calls(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_CLAUDE_PLAN_CALLS)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    pub fn claude_task_seed(self) -> Option<&'a Value> {
        self.0.get(KEY_CLAUDE_TASK_SEED)
    }

    pub fn claude_tasks(self) -> Option<&'a Value> {
        self.0.get(KEY_CLAUDE_TASKS)
    }

    // ---- 其余轮次级控制键 ----

    pub fn generation(self) -> Option<&'a str> {
        self.0.get(KEY_GENERATION).and_then(Value::as_str)
    }

    pub fn generation_index(self) -> Option<u64> {
        self.0.get(KEY_GENERATION_INDEX).and_then(Value::as_u64)
    }

    pub fn generation_timing(self) -> Option<&'a Value> {
        self.0.get(KEY_GENERATION_TIMING)
    }

    pub fn pending_prompts(self) -> u64 {
        self.0
            .get(KEY_PENDING_PROMPTS)
            .and_then(Value::as_u64)
            .unwrap_or(0)
    }

    pub fn pending_prompts_opt(self) -> Option<u64> {
        self.0.get(KEY_PENDING_PROMPTS).and_then(Value::as_u64)
    }

    pub fn pending_user_item(self) -> Option<&'a Value> {
        self.0.get(KEY_PENDING_USER_ITEM)
    }

    pub fn has_pending_user_item(self) -> bool {
        self.0.get(KEY_PENDING_USER_ITEM).is_some()
    }

    pub fn stop_requested(self) -> bool {
        self.0.get(KEY_STOP_REQUESTED).and_then(Value::as_bool) == Some(true)
    }

    pub fn process(self) -> Option<&'a str> {
        self.0.get(KEY_PROCESS).and_then(Value::as_str)
    }

    pub fn rejected_input_id(self) -> Option<&'a str> {
        self.0.get(KEY_REJECTED_INPUT_ID).and_then(Value::as_str)
    }

    pub fn prompt_error(self) -> Option<&'a Value> {
        self.0.get(KEY_PROMPT_ERROR)
    }

    pub fn prompt_stop(self) -> Option<&'a str> {
        self.0.get(KEY_PROMPT_STOP).and_then(Value::as_str)
    }

    pub fn prompt_usage(self) -> Option<&'a Value> {
        self.0.get(KEY_PROMPT_USAGE)
    }

    pub fn session_missing(self) -> bool {
        self.0.get(KEY_SESSION_MISSING).and_then(Value::as_bool) == Some(true)
    }

    pub fn side_boundary_injected(self) -> bool {
        self.0
            .get(KEY_SIDE_BOUNDARY_INJECTED)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn side_boundary_steering_id(self) -> Option<&'a str> {
        self.0
            .get(KEY_SIDE_BOUNDARY_STEERING_ID)
            .and_then(Value::as_str)
    }

    /// 判断两轮对象是否除内部进程代次外其余字段完全相同（冷启动进程切换时不重推已结束旧轮）。
    pub fn differs_only_by_process_from(self, other: TurnRef<'_>) -> bool {
        self.0
            .as_object()
            .zip(other.0.as_object())
            .is_some_and(|(a, b)| {
                a.len() == b.len()
                    && b.iter()
                        .all(|(k, v)| k == KEY_PROCESS || a.get(k) == Some(v))
            })
    }

    /// 零拷贝遍历轮次顶层字段并按需跳过纯运行时内部进程代次键，供冷摘要计算复用唯一真源边界。
    pub fn for_each_field_ignoring_process(
        self,
        skip_process: bool,
        mut visit: impl FnMut(&'a str, &'a Value),
    ) {
        if let Some(map) = self.0.as_object() {
            for (k, v) in map {
                if skip_process && k == KEY_PROCESS {
                    continue;
                }
                visit(k.as_str(), v);
            }
        }
    }
}

/// 轮次的类型化可变视图（逐字段强类型写入，不暴露通用键名入参方法）。
pub struct TurnMut<'a>(&'a mut Value);

impl<'a> TurnMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    #[inline]
    pub fn as_ref(&self) -> TurnRef<'_> {
        TurnRef::new(self.0)
    }

    // ---- `_native*` 键族 ----

    pub fn set_native_user_id(&mut self, value: Value) {
        set_obj_field(self.0, KEY_NATIVE_USER_ID, value);
    }

    pub fn set_native_done(&mut self, done: bool) {
        set_obj_field(self.0, KEY_NATIVE_DONE, json!(done));
    }

    pub fn set_native_editable(&mut self, editable: bool) {
        set_obj_field(self.0, KEY_NATIVE_EDITABLE, json!(editable));
    }

    pub fn set_native_ended_without_reply(&mut self, ended: bool) {
        if ended {
            set_obj_field(self.0, KEY_NATIVE_ENDED_WITHOUT_REPLY, json!(true));
        } else {
            remove_obj_field(self.0, KEY_NATIVE_ENDED_WITHOUT_REPLY);
        }
    }

    pub fn set_native_request_timestamps(&mut self, enabled: bool) {
        if enabled {
            set_obj_field(self.0, KEY_NATIVE_REQUEST_TIMESTAMPS, json!(true));
        } else {
            remove_obj_field(self.0, KEY_NATIVE_REQUEST_TIMESTAMPS);
        }
    }

    pub fn set_native_withdrawn(&mut self, withdrawn: bool) {
        if withdrawn {
            set_obj_field(self.0, KEY_NATIVE_WITHDRAWN, json!(true));
        } else {
            remove_obj_field(self.0, KEY_NATIVE_WITHDRAWN);
        }
    }

    // ---- `_metrics*` 键族 ----

    pub fn set_metrics_retired(&mut self, retired: bool) {
        if retired {
            set_obj_field(self.0, KEY_METRICS_RETIRED, json!(true));
        } else {
            remove_obj_field(self.0, KEY_METRICS_RETIRED);
        }
    }

    pub fn set_metrics_requests(&mut self, requests: Value) {
        set_obj_field(self.0, KEY_METRICS_REQUESTS, requests);
    }

    pub fn set_metrics_request(&mut self, id: &str, entry: Value) {
        if let Some(map) = ensure_obj_map_mut(self.0, KEY_METRICS_REQUESTS) {
            map.insert(id.to_owned(), entry);
        }
    }

    pub fn metrics_requests_mut(&mut self) -> Option<&mut Map<String, Value>> {
        self.0
            .as_object_mut()
            .and_then(|map| map.get_mut(KEY_METRICS_REQUESTS))
            .and_then(Value::as_object_mut)
    }

    pub fn set_metrics_llm_duration_ms(&mut self, ms: u64) {
        set_obj_field(self.0, KEY_METRICS_LLM_DURATION_MS, json!(ms));
    }

    pub fn clear_metrics_llm_duration_ms(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_METRICS_LLM_DURATION_MS)
    }

    pub fn set_metrics_first_token_observed_at_ms(&mut self, at_ms: u64) {
        set_obj_field(self.0, KEY_METRICS_FIRST_TOKEN_OBSERVED_AT_MS, json!(at_ms));
    }

    pub fn set_metrics_generation_requests(&mut self, timings: Map<String, Value>) {
        set_obj_field(
            self.0,
            KEY_METRICS_GENERATION_REQUESTS,
            Value::Object(timings),
        );
    }

    pub fn insert_metrics_generation_request_if_absent(&mut self, id: &str, ms: u64) {
        if let Some(map) = ensure_obj_map_mut(self.0, KEY_METRICS_GENERATION_REQUESTS)
            && map.get(id).is_none_or(Value::is_null)
        {
            map.insert(id.to_owned(), json!(ms));
        }
    }

    pub fn set_metrics_version(&mut self, version: u64) {
        set_obj_field(self.0, KEY_METRICS_VERSION, json!(version));
    }

    pub fn set_metrics_user_hash(&mut self, hash: impl Into<String>) {
        set_obj_field(self.0, KEY_METRICS_USER_HASH, json!(hash.into()));
    }

    // ---- `_acp*` 键族 ----

    pub fn set_acp_usage(&mut self, usage: Value) {
        set_obj_field(self.0, KEY_ACP_USAGE, usage);
    }

    pub fn ensure_acp_usage_observations_mut(&mut self) -> Option<&mut Vec<Value>> {
        ensure_obj_array_mut(self.0, KEY_ACP_USAGE_OBSERVATIONS)
    }

    // ---- `_agy*` 键族 ----

    pub fn ensure_agy_checkpoints_mut(&mut self) -> Option<&mut Vec<Value>> {
        ensure_obj_array_mut(self.0, KEY_AGY_CHECKPOINTS)
    }

    pub fn take_agy_checkpoints(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_AGY_CHECKPOINTS)
    }

    pub fn set_agy_fork_message_id(&mut self, id: impl Into<String>) {
        set_obj_field(self.0, KEY_AGY_FORK_MESSAGE_ID, json!(id.into()));
    }

    pub fn set_agy_inherited_history(&mut self, inherited: bool) {
        if inherited {
            set_obj_field(self.0, KEY_AGY_INHERITED_HISTORY, json!(true));
        } else {
            remove_obj_field(self.0, KEY_AGY_INHERITED_HISTORY);
        }
    }

    pub fn set_agy_native_waits(&mut self, waits: Value) {
        set_obj_field(self.0, KEY_AGY_NATIVE_WAITS, waits);
    }

    pub fn ensure_agy_native_waits_mut(&mut self) -> Option<&mut Vec<Value>> {
        ensure_obj_array_mut(self.0, KEY_AGY_NATIVE_WAITS)
    }

    pub fn set_agy_no_model_usage(&mut self, no_usage: bool) {
        if no_usage {
            set_obj_field(self.0, KEY_AGY_NO_MODEL_USAGE, json!(true));
        } else {
            remove_obj_field(self.0, KEY_AGY_NO_MODEL_USAGE);
        }
    }

    pub fn set_agy_prompt_usage_responses(&mut self, count: u64) {
        set_obj_field(self.0, KEY_AGY_PROMPT_USAGE_RESPONSES, json!(count));
    }

    pub fn increment_agy_prompt_usage_responses(&mut self) -> u64 {
        let next = self
            .as_ref()
            .agy_prompt_usage_responses()
            .unwrap_or(0)
            .saturating_add(1);
        self.set_agy_prompt_usage_responses(next);
        next
    }

    pub fn set_agy_replayed_without_timestamps(&mut self, replayed: bool) {
        if replayed {
            set_obj_field(self.0, KEY_AGY_REPLAYED_WITHOUT_TIMESTAMPS, json!(true));
        } else {
            remove_obj_field(self.0, KEY_AGY_REPLAYED_WITHOUT_TIMESTAMPS);
        }
    }

    pub fn set_agy_usage_incomplete(&mut self, incomplete: bool) {
        if incomplete {
            set_obj_field(self.0, KEY_AGY_USAGE_INCOMPLETE, json!(true));
        } else {
            remove_obj_field(self.0, KEY_AGY_USAGE_INCOMPLETE);
        }
    }

    // ---- `_claude*` 键族 ----

    pub fn set_claude_api_retry(&mut self, retry: Value) {
        set_obj_field(self.0, KEY_CLAUDE_API_RETRY, retry);
    }

    pub fn take_claude_api_retry(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_CLAUDE_API_RETRY)
    }

    pub fn set_claude_auto_turn(&mut self, auto_turn: bool) {
        if auto_turn {
            set_obj_field(self.0, KEY_CLAUDE_AUTO_TURN, json!(true));
        } else {
            remove_obj_field(self.0, KEY_CLAUDE_AUTO_TURN);
        }
    }

    pub fn set_claude_message_id(&mut self, message_id: Value) {
        set_obj_field(self.0, KEY_CLAUDE_MESSAGE, message_id);
    }

    pub fn ensure_claude_plan_calls_mut(&mut self) -> Option<&mut Vec<Value>> {
        ensure_obj_array_mut(self.0, KEY_CLAUDE_PLAN_CALLS)
    }

    pub fn claude_plan_calls_mut(&mut self) -> Option<&mut Vec<Value>> {
        self.0
            .as_object_mut()
            .and_then(|map| map.get_mut(KEY_CLAUDE_PLAN_CALLS))
            .and_then(Value::as_array_mut)
    }

    pub fn set_claude_task_seed(&mut self, tasks: Value) {
        set_obj_field(self.0, KEY_CLAUDE_TASK_SEED, tasks);
    }

    pub fn set_claude_tasks(&mut self, tasks: Value) {
        set_obj_field(self.0, KEY_CLAUDE_TASKS, tasks);
    }

    // ---- 其余轮次级控制键 ----

    pub fn set_generation_timing(&mut self, timing: Value) {
        set_obj_field(self.0, KEY_GENERATION_TIMING, timing);
    }

    pub fn set_stop_requested(&mut self, requested: bool) {
        if requested {
            set_obj_field(self.0, KEY_STOP_REQUESTED, json!(true));
        } else {
            remove_obj_field(self.0, KEY_STOP_REQUESTED);
        }
    }

    pub fn clear_stop_requested(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_STOP_REQUESTED)
    }

    pub fn set_pending_prompts(&mut self, count: u64) {
        set_obj_field(self.0, KEY_PENDING_PROMPTS, json!(count));
    }

    pub fn clear_pending_prompts(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_PENDING_PROMPTS)
    }

    pub fn set_pending_user_item(&mut self, item: Value) {
        set_obj_field(self.0, KEY_PENDING_USER_ITEM, item);
    }

    pub fn clear_pending_user_item(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_PENDING_USER_ITEM)
    }

    pub fn set_process(&mut self, generation: impl Into<String>) {
        set_obj_field(self.0, KEY_PROCESS, json!(generation.into()));
    }

    pub fn set_prompt_error(&mut self, err: Value) {
        set_obj_field(self.0, KEY_PROMPT_ERROR, err);
    }

    pub fn set_prompt_stop(&mut self, stop: Value) {
        set_obj_field(self.0, KEY_PROMPT_STOP, stop);
    }

    pub fn set_prompt_usage(&mut self, usage: Value) {
        set_obj_field(self.0, KEY_PROMPT_USAGE, usage);
    }

    pub fn set_rejected_input_id(&mut self, id: Value) {
        set_obj_field(self.0, KEY_REJECTED_INPUT_ID, id);
    }

    pub fn set_session_missing(&mut self, missing: bool) {
        if missing {
            set_obj_field(self.0, KEY_SESSION_MISSING, json!(true));
        } else {
            remove_obj_field(self.0, KEY_SESSION_MISSING);
        }
    }

    pub fn take_session_missing(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_SESSION_MISSING)
    }

    pub fn set_side_boundary_injected(&mut self, injected: bool) {
        if injected {
            set_obj_field(self.0, KEY_SIDE_BOUNDARY_INJECTED, json!(true));
        } else {
            remove_obj_field(self.0, KEY_SIDE_BOUNDARY_INJECTED);
        }
    }

    pub fn clear_side_boundary_injected(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_SIDE_BOUNDARY_INJECTED)
    }

    pub fn set_side_boundary_steering_id(&mut self, id: impl Into<String>) {
        set_obj_field(self.0, KEY_SIDE_BOUNDARY_STEERING_ID, json!(id.into()));
    }

    pub fn clear_side_boundary_steering_id(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_SIDE_BOUNDARY_STEERING_ID)
    }
}

// ============================================================================
// ThreadRef / ThreadMut —— 线程与子智能体会话级强类型访问器
// ============================================================================

/// 线程/子智能体摘要对象只读视图。
#[derive(Clone, Copy, Debug)]
pub struct ThreadRef<'a>(&'a Value);

impl<'a> ThreadRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    pub fn latest_turn(self) -> Option<&'a Value> {
        self.0.get(KEY_LATEST_TURN).filter(|v| !v.is_null())
    }

    pub fn latest_turn_raw(self) -> Option<&'a Value> {
        self.0.get(KEY_LATEST_TURN)
    }

    pub fn is_unavailable(self) -> bool {
        self.0.get(KEY_UNAVAILABLE).and_then(Value::as_bool) == Some(true)
    }
}

/// 线程/子智能体摘要对象可变视图。
pub struct ThreadMut<'a>(&'a mut Value);

impl<'a> ThreadMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    pub fn set_latest_turn(&mut self, turn: Value) {
        set_obj_field(self.0, KEY_LATEST_TURN, turn);
    }

    pub fn set_unavailable(&mut self, unavailable: bool) {
        set_obj_field(self.0, KEY_UNAVAILABLE, json!(unavailable));
    }
}

// ============================================================================
// FrameRef / FrameMut / FrameMapMut —— 事件帧、连接帧、审批请求帧强类型访问器
// ============================================================================

/// 内部事件帧/连接帧/审批请求帧只读视图。
#[derive(Clone, Copy, Debug)]
pub struct FrameRef<'a>(&'a Value);

impl<'a> FrameRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    pub fn generation(self) -> Option<&'a str> {
        self.0.get(KEY_GENERATION).and_then(Value::as_str)
    }

    pub fn generation_index(self) -> Option<u64> {
        self.0.get(KEY_GENERATION_INDEX).and_then(Value::as_u64)
    }

    pub fn generation_observed_at_ms(self) -> Option<u64> {
        self.0
            .get(KEY_GENERATION_OBSERVED_AT_MS)
            .and_then(Value::as_u64)
    }

    pub fn server(self) -> Option<&'a str> {
        self.0.get(KEY_SERVER).and_then(Value::as_str)
    }

    pub fn target_device(self) -> Option<&'a str> {
        self.0.get(KEY_TARGET_DEVICE).and_then(Value::as_str)
    }

    pub fn is_queue_recovery_check(self) -> bool {
        self.0
            .get(KEY_QUEUE_RECOVERY_CHECK)
            .and_then(Value::as_bool)
            == Some(true)
    }

    pub fn elves_task_started_at_ms(self) -> Option<u64> {
        self.0
            .get(KEY_ELVES_TASK_STARTED_AT_MS)
            .and_then(Value::as_u64)
    }

    pub fn is_anchor_resolved(self) -> bool {
        self.0.get(KEY_ANCHOR_RESOLVED).and_then(Value::as_bool) == Some(true)
    }

    pub fn claude_request(self) -> Option<&'a Value> {
        self.0.get(KEY_CLAUDE)
    }
}

/// 内部事件帧/连接帧/审批请求帧可变视图。
pub struct FrameMut<'a>(&'a mut Value);

impl<'a> FrameMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    pub fn set_generation(&mut self, generation: impl Into<String>) {
        set_obj_field(self.0, KEY_GENERATION, json!(generation.into()));
    }

    pub fn set_generation_index(&mut self, index: u64) {
        set_obj_field(self.0, KEY_GENERATION_INDEX, json!(index));
    }

    pub fn set_generation_observed_at_ms(&mut self, ms: u64) {
        set_obj_field(self.0, KEY_GENERATION_OBSERVED_AT_MS, json!(ms));
    }

    pub fn set_server(&mut self, server: Option<String>) {
        set_obj_field(self.0, KEY_SERVER, json!(server));
    }

    pub fn set_queue_recovery_check(&mut self, check: bool) {
        set_obj_field(self.0, KEY_QUEUE_RECOVERY_CHECK, json!(check));
    }

    pub fn set_elves_task_started_at_ms(&mut self, ms: u64) {
        set_obj_field(self.0, KEY_ELVES_TASK_STARTED_AT_MS, json!(ms));
    }

    pub fn set_anchor_resolved(&mut self, resolved: bool) {
        set_obj_field(self.0, KEY_ANCHOR_RESOLVED, json!(resolved));
    }

    pub fn set_claude_request(&mut self, request: Value) {
        set_obj_field(self.0, KEY_CLAUDE, request);
    }
}

/// 已解包为 `&mut Map<String, Value>` 的事件帧可变视图。
pub struct FrameMapMut<'a>(&'a mut Map<String, Value>);

impl<'a> FrameMapMut<'a> {
    #[inline]
    pub fn new(map: &'a mut Map<String, Value>) -> Self {
        Self(map)
    }

    pub fn is_anchor_resolved(&self) -> bool {
        self.0.get(KEY_ANCHOR_RESOLVED).and_then(Value::as_bool) == Some(true)
    }

    pub fn set_anchor_resolved(&mut self, resolved: bool) {
        self.0
            .insert(KEY_ANCHOR_RESOLVED.to_owned(), json!(resolved));
    }

    pub fn set_elves_task_started_at_ms(&mut self, ms: u64) {
        self.0
            .insert(KEY_ELVES_TASK_STARTED_AT_MS.to_owned(), json!(ms));
    }
}

// ============================================================================
// PayloadRef / PayloadMut / PayloadMapMut —— 输入载荷、引用槽位与后台任务收据强类型访问器
// ============================================================================

/// 命令/输入载荷、引用槽位及后台任务收据只读视图。
#[derive(Clone, Copy, Debug)]
pub struct PayloadRef<'a>(&'a Value);

impl<'a> PayloadRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    pub fn agy_external_media_blocks(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_AGY_EXTERNAL_MEDIA_BLOCKS)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    pub fn is_naming_input(self) -> bool {
        self.0.get(KEY_NAMING_INPUT).and_then(Value::as_bool) == Some(true)
    }

    pub fn previous_quote_workspace_paths(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_PREVIOUS_QUOTE_WORKSPACE_PATHS)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    pub fn previous_quote_workspace_paths_value(self) -> Option<&'a Value> {
        self.0.get(KEY_PREVIOUS_QUOTE_WORKSPACE_PATHS)
    }

    pub fn queue_edit_fingerprint(self) -> Option<&'a str> {
        self.0
            .get(KEY_QUEUE_EDIT_FINGERPRINT)
            .and_then(Value::as_str)
    }

    pub fn queue_edit_fingerprint_value(self) -> Option<&'a Value> {
        self.0.get(KEY_QUEUE_EDIT_FINGERPRINT)
    }

    pub fn quote_naming_source(self) -> Option<&'a str> {
        self.0.get(KEY_QUOTE_NAMING_SOURCE).and_then(Value::as_str)
    }

    pub fn quote_naming_source_value(self) -> Option<&'a Value> {
        self.0.get(KEY_QUOTE_NAMING_SOURCE)
    }

    /// 引用要单独成段发送时，提问在 `prompt` 里从第几个字节开始。
    pub fn quote_prompt_start(self) -> Option<u64> {
        self.0.get(KEY_QUOTE_PROMPT_START).and_then(Value::as_u64)
    }

    pub fn quote_title_source(self) -> Option<&'a str> {
        self.0.get(KEY_QUOTE_TITLE_SOURCE).and_then(Value::as_str)
    }

    pub fn quote_title_source_value(self) -> Option<&'a Value> {
        self.0.get(KEY_QUOTE_TITLE_SOURCE)
    }

    pub fn workspace_mentions(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_WORKSPACE_MENTIONS)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    pub fn workspace_mentions_value(self) -> Option<&'a Value> {
        self.0.get(KEY_WORKSPACE_MENTIONS)
    }

    pub fn offset(self) -> Option<u64> {
        self.0.get(KEY_OFFSET).and_then(Value::as_u64)
    }

    pub fn order(self) -> Option<u64> {
        self.0.get(KEY_ORDER).and_then(Value::as_u64)
    }

    pub fn order_value(self) -> Option<&'a Value> {
        self.0.get(KEY_ORDER)
    }

    pub fn is_output_truncated(self) -> bool {
        self.0.get(KEY_OUTPUT_TRUNCATED).and_then(Value::as_bool) == Some(true)
    }

    pub fn process_id(self) -> Option<&'a str> {
        self.0.get(KEY_PROCESS_ID).and_then(Value::as_str)
    }

    pub fn process_id_value(self) -> Option<&'a Value> {
        self.0.get(KEY_PROCESS_ID)
    }

    pub fn turn_id(self) -> Option<&'a str> {
        self.0.get(KEY_TURN_ID).and_then(Value::as_str)
    }

    pub fn turn_id_value(self) -> Option<&'a Value> {
        self.0.get(KEY_TURN_ID)
    }
}

/// 命令/输入载荷、引用槽位及后台任务收据可变视图。
pub struct PayloadMut<'a>(&'a mut Value);

impl<'a> PayloadMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    pub fn set_agy_external_media_blocks(&mut self, blocks: Value) {
        set_obj_field(self.0, KEY_AGY_EXTERNAL_MEDIA_BLOCKS, blocks);
    }

    pub fn clear_agy_external_media_blocks(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_AGY_EXTERNAL_MEDIA_BLOCKS)
    }

    pub fn set_naming_input(&mut self, enabled: bool) {
        set_obj_field(self.0, KEY_NAMING_INPUT, json!(enabled));
    }

    pub fn set_previous_quote_workspace_paths(&mut self, paths: Value) {
        set_obj_field(self.0, KEY_PREVIOUS_QUOTE_WORKSPACE_PATHS, paths);
    }

    pub fn set_queue_edit_fingerprint(&mut self, fingerprint: Value) {
        set_obj_field(self.0, KEY_QUEUE_EDIT_FINGERPRINT, fingerprint);
    }

    pub fn set_quote_naming_source(&mut self, source: Value) {
        set_obj_field(self.0, KEY_QUOTE_NAMING_SOURCE, source);
    }

    pub fn set_quote_prompt_start(&mut self, start: usize) {
        set_obj_field(self.0, KEY_QUOTE_PROMPT_START, json!(start));
    }

    pub fn set_quote_title_source(&mut self, source: Value) {
        set_obj_field(self.0, KEY_QUOTE_TITLE_SOURCE, source);
    }

    pub fn set_workspace_mentions(&mut self, mentions: Value) {
        set_obj_field(self.0, KEY_WORKSPACE_MENTIONS, mentions);
    }

    pub fn clear_workspace_mentions(&mut self) -> Option<Value> {
        remove_obj_field(self.0, KEY_WORKSPACE_MENTIONS)
    }

    pub fn set_output_truncated(&mut self, truncated: bool) {
        set_obj_field(self.0, KEY_OUTPUT_TRUNCATED, json!(truncated));
    }

    pub fn set_process_id(&mut self, handle: impl Into<String>) {
        set_obj_field(self.0, KEY_PROCESS_ID, json!(handle.into()));
    }

    pub fn set_turn_id(&mut self, turn_id: impl Into<String>) {
        set_obj_field(self.0, KEY_TURN_ID, json!(turn_id.into()));
    }

    /// 剥离外部客户端不得伪造的服务端内部输入控制字段（在授权分发最前端调用）。
    pub fn strip_client_forged_internal_fields(&mut self) {
        let Some(obj) = self.0.as_object_mut() else {
            return;
        };
        obj.remove(KEY_WORKSPACE_MENTIONS);
        obj.remove(KEY_PREVIOUS_QUOTE_WORKSPACE_PATHS);
        obj.remove(KEY_QUOTE_TITLE_SOURCE);
        obj.remove(KEY_QUOTE_NAMING_SOURCE);
        obj.remove(KEY_QUOTE_PROMPT_START);
        obj.remove(KEY_NAMING_INPUT);
        obj.remove(KEY_QUEUE_EDIT_FINGERPRINT);
        obj.remove(KEY_AGY_EXTERNAL_MEDIA_BLOCKS);
    }
}

/// 已解包为 `&Map<String, Value>` 的载荷/槽位只读视图。
#[derive(Clone, Copy, Debug)]
pub struct PayloadMapRef<'a>(&'a Map<String, Value>);

impl<'a> PayloadMapRef<'a> {
    #[inline]
    pub const fn new(map: &'a Map<String, Value>) -> Self {
        Self(map)
    }

    pub fn offset(self) -> Option<u64> {
        self.0.get(KEY_OFFSET).and_then(Value::as_u64)
    }

    pub fn order(self) -> Option<u64> {
        self.0.get(KEY_ORDER).and_then(Value::as_u64)
    }

    pub fn order_value(self) -> Option<&'a Value> {
        self.0.get(KEY_ORDER)
    }

    /// 校验草稿行内 `@` 工作区文件/目录提及对象是否仅包含允许的公开字段及行内位置内部键。
    pub fn has_only_allowed_draft_file_mention_keys(self) -> bool {
        self.0.keys().all(|k| {
            matches!(
                k.as_str(),
                "path" | "name" | "isDir" | "projectId" | "promptRange" | KEY_OFFSET | KEY_ORDER
            )
        })
    }

    /// 校验草稿行内短引用对象是否仅包含允许的公开字段及行内位置内部键。
    pub fn has_only_allowed_draft_inline_quote_keys(self) -> bool {
        self.0.keys().all(|k| {
            matches!(
                k.as_str(),
                "id" | "kind"
                    | "role"
                    | "label"
                    | "sourceMessageId"
                    | "sourceThreadId"
                    | "language"
                    | "text"
                    | "preview"
                    | "placement"
                    | KEY_OFFSET
                    | KEY_ORDER
            )
        })
    }
}

/// 已解包为 `&mut Map<String, Value>` 的载荷/槽位可变视图。
pub struct PayloadMapMut<'a>(&'a mut Map<String, Value>);

impl<'a> PayloadMapMut<'a> {
    #[inline]
    pub fn new(map: &'a mut Map<String, Value>) -> Self {
        Self(map)
    }

    pub fn clear_agy_external_media_blocks(&mut self) -> Option<Value> {
        self.0.remove(KEY_AGY_EXTERNAL_MEDIA_BLOCKS)
    }

    pub fn set_workspace_mentions(&mut self, mentions: Value) {
        self.0.insert(KEY_WORKSPACE_MENTIONS.to_owned(), mentions);
    }

    pub fn clear_workspace_mentions(&mut self) -> Option<Value> {
        self.0.remove(KEY_WORKSPACE_MENTIONS)
    }

    pub fn clear_offset(&mut self) -> Option<Value> {
        self.0.remove(KEY_OFFSET)
    }

    pub fn clear_order(&mut self) -> Option<Value> {
        self.0.remove(KEY_ORDER)
    }

    /// 编辑排队消息时，将编辑载荷中的引用来源内部元数据同步覆盖到目标载荷（旧值先清除，新值存在时写入）。
    pub fn sync_quote_source_metadata_from(&mut self, source: PayloadRef<'_>) {
        self.0.remove(KEY_WORKSPACE_MENTIONS);
        if let Some(value) = source.workspace_mentions_value() {
            self.0
                .insert(KEY_WORKSPACE_MENTIONS.to_owned(), value.clone());
        }
        self.0.remove(KEY_QUOTE_TITLE_SOURCE);
        if let Some(value) = source.quote_title_source_value() {
            self.0
                .insert(KEY_QUOTE_TITLE_SOURCE.to_owned(), value.clone());
        }
        self.0.remove(KEY_QUOTE_NAMING_SOURCE);
        if let Some(value) = source.quote_naming_source_value() {
            self.0
                .insert(KEY_QUOTE_NAMING_SOURCE.to_owned(), value.clone());
        }
        self.0.remove(KEY_QUOTE_PROMPT_START);
        if let Some(start) = source.quote_prompt_start() {
            self.0
                .insert(KEY_QUOTE_PROMPT_START.to_owned(), json!(start));
        }
    }
}

// ============================================================================
// MetricsRef / MetricsMut / MetricsMapMut —— 会话计费与费用账本强类型访问器
// ============================================================================

/// 会话指标对象只读视图。
#[derive(Clone, Copy, Debug)]
pub struct MetricsRef<'a>(&'a Value);

impl<'a> MetricsRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    pub fn session_fee_book(self) -> Option<&'a Value> {
        self.0.get(KEY_SESSION_FEE_BOOK)
    }

    pub fn billing_parts(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_BILLING_PARTS)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }

    pub fn session_billing_parts(self) -> Option<&'a [Value]> {
        self.0
            .get(KEY_SESSION_BILLING_PARTS)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
    }
}

/// 会话指标对象可变视图。
pub struct MetricsMut<'a>(&'a mut Value);

impl<'a> MetricsMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    pub fn set_billing_parts(&mut self, parts: Value) {
        set_obj_field(self.0, KEY_BILLING_PARTS, parts);
    }

    pub fn set_billing_complete(&mut self, complete: bool) {
        set_obj_field(self.0, KEY_BILLING_COMPLETE, json!(complete));
    }
}

/// 已解包为 `&mut Map<String, Value>` 的会话指标可变视图。
pub struct MetricsMapMut<'a>(&'a mut Map<String, Value>);

impl<'a> MetricsMapMut<'a> {
    #[inline]
    pub fn new(map: &'a mut Map<String, Value>) -> Self {
        Self(map)
    }

    pub fn take_billing_parts(&mut self) -> Option<Value> {
        self.0.remove(KEY_BILLING_PARTS)
    }

    pub fn take_billing_complete(&mut self) -> Option<Value> {
        self.0.remove(KEY_BILLING_COMPLETE)
    }

    pub fn set_session_billing_parts(&mut self, parts: Value) {
        self.0.insert(KEY_SESSION_BILLING_PARTS.to_owned(), parts);
    }

    pub fn take_session_billing_parts(&mut self) -> Option<Value> {
        self.0.remove(KEY_SESSION_BILLING_PARTS)
    }

    pub fn set_session_billing_complete(&mut self, complete: bool) {
        self.0
            .insert(KEY_SESSION_BILLING_COMPLETE.to_owned(), json!(complete));
    }

    pub fn take_session_billing_complete(&mut self) -> Option<Value> {
        self.0.remove(KEY_SESSION_BILLING_COMPLETE)
    }

    pub fn set_session_fee_book(&mut self, book: Value) {
        self.0.insert(KEY_SESSION_FEE_BOOK.to_owned(), book);
    }

    pub fn take_session_fee_book(&mut self) -> Option<Value> {
        self.0.remove(KEY_SESSION_FEE_BOOK)
    }
}

// ============================================================================
// LocalIntentRef / LocalIntentMut —— Claude 本地队列意图对象强类型访问器
// ============================================================================

/// Claude 本地队列意图只读视图。
#[derive(Clone, Copy, Debug)]
pub struct LocalIntentRef<'a>(&'a Value);

impl<'a> LocalIntentRef<'a> {
    #[inline]
    pub const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    pub fn after(self) -> Option<usize> {
        self.0
            .get(KEY_AFTER)
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
    }

    pub fn after_offset(self) -> Option<u64> {
        self.0.get(KEY_AFTER_OFFSET).and_then(Value::as_u64)
    }

    pub fn native_text(self) -> Option<&'a str> {
        self.0.get(KEY_NATIVE_TEXT).and_then(Value::as_str)
    }

    pub fn native_uuid(self) -> Option<&'a str> {
        self.0.get(KEY_NATIVE_UUID).and_then(Value::as_str)
    }
}

/// Claude 本地队列意图可变视图。
pub struct LocalIntentMut<'a>(&'a mut Value);

impl<'a> LocalIntentMut<'a> {
    #[inline]
    pub fn new(value: &'a mut Value) -> Self {
        Self(value)
    }

    pub fn set_after(&mut self, after: usize) {
        set_obj_field(self.0, KEY_AFTER, json!(after));
    }

    pub fn set_after_offset(&mut self, offset: u64) {
        set_obj_field(self.0, KEY_AFTER_OFFSET, json!(offset));
    }

    pub fn set_native_text(&mut self, text: impl Into<String>) {
        set_obj_field(self.0, KEY_NATIVE_TEXT, json!(text.into()));
    }

    pub fn set_native_uuid(&mut self, uuid: Value) {
        set_obj_field(self.0, KEY_NATIVE_UUID, uuid);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn item_ref_reads_common_fields_and_terminal_predicates() {
        let raw = json!({
            "id": "call-1",
            "type": "collabAgentToolCall",
            "status": "completed",
            "displayStatus": "completed",
            "source": "antigravity",
            "tool": "invoke_subagent",
            "agentThreadId": "antigravity-agent-p__c",
            "startedAtMs": 1000,
            "completedAtMs": 2000,
            "sentAtMs": 1050
        });
        let item = ItemRef::new(&raw);
        assert_eq!(item.as_value(), &raw);
        assert_eq!(item.id(), Some("call-1"));
        assert_eq!(item.kind(), Some("collabAgentToolCall"));
        assert!(item.is_type("collabAgentToolCall"));
        assert!(!item.is_type("userMessage"));
        assert_eq!(item.status(), Some("completed"));
        assert_eq!(item.status_str(), Some("completed"));
        assert_eq!(item.display_status(), Some("completed"));
        assert_eq!(item.display_status_str(), Some("completed"));
        assert_eq!(item.source(), Some("antigravity"));
        assert_eq!(item.tool(), Some("invoke_subagent"));
        assert_eq!(item.agent_thread_id(), Some("antigravity-agent-p__c"));
        assert_eq!(item.started_at_ms(), Some(1000));
        assert_eq!(item.completed_at_ms(), Some(2000));
        assert_eq!(item.sent_at_ms(), Some(1050));
        assert!(item.is_terminal());
        assert!(!item.is_failed_or_interrupted());

        for terminal in ["completed", "failed", "interrupted", "declined"] {
            let v = json!({ "status": terminal });
            assert!(ItemRef::new(&v).is_terminal());
        }
        for active in ["inProgress", "pending", "active", "running"] {
            let v = json!({ "status": active });
            assert!(!ItemRef::new(&v).is_terminal());
            assert!(!ItemRef::new(&v).is_failed_or_interrupted());
        }
        for bad in ["failed", "interrupted"] {
            let v = json!({ "status": bad });
            assert!(ItemRef::new(&v).is_failed_or_interrupted());
        }
        let nested =
            json!({ "status": { "type": "inProgress" }, "displayStatus": { "status": "active" } });
        assert_eq!(ItemRef::new(&nested).status(), None);
        assert_eq!(ItemRef::new(&nested).status_str(), Some("inProgress"));
        assert_eq!(ItemRef::new(&nested).display_status_str(), Some("active"));
    }

    #[test]
    fn turn_ref_handles_status_variants_and_items_iteration() {
        let turn_str = json!({
            "id": "turn-1",
            "status": "completed",
            "items": [
                { "id": "u-1", "type": "userMessage" },
                { "id": "a-1", "type": "agentMessage", "status": "completed" }
            ]
        });
        let r = TurnRef::new(&turn_str);
        assert_eq!(r.id(), Some("turn-1"));
        assert_eq!(r.turn_id(), Some("turn-1"));
        assert_eq!(r.status_str(), Some("completed"));
        let ids: Vec<_> = r.items().filter_map(ItemRef::id).collect();
        assert_eq!(ids, vec!["u-1", "a-1"]);

        let turn_obj_type = json!({ "turnId": "t-2", "status": { "type": "inProgress" } });
        let r2 = TurnRef::new(&turn_obj_type);
        assert_eq!(r2.id(), None);
        assert_eq!(r2.turn_id(), Some("t-2"));
        assert_eq!(r2.status_str(), Some("inProgress"));
        assert_eq!(r2.items().count(), 0);

        let turn_obj_status = json!({ "status": { "status": "failed" }, "items": "invalid" });
        let r3 = TurnRef::new(&turn_obj_status);
        assert_eq!(r3.status_str(), Some("failed"));
        assert_eq!(r3.items().count(), 0);
    }

    #[test]
    fn turn_item_thread_frame_payload_metrics_and_intent_accessors_roundtrip() {
        let mut turn = json!({ "id": "t-1", "status": "inProgress", "items": [] });
        {
            let mut tm = TurnMut::new(&mut turn);
            tm.set_stop_requested(true);
            tm.set_native_done(true);
            tm.set_pending_prompts(2);
            tm.set_acp_usage(json!({ "source": "transcript", "lastStepIndex": 7 }));
            tm.set_pending_user_item(json!({ "id": "u-1" }));
            tm.set_metrics_llm_duration_ms(1234);
            tm.set_metrics_first_token_observed_at_ms(5678);
            tm.insert_metrics_generation_request_if_absent("req-1", 42);
            tm.set_metrics_request("req-1", json!({ "inputTokens": 10 }));
            tm.set_agy_fork_message_id("step-9");
            assert_eq!(tm.increment_agy_prompt_usage_responses(), 1);
            tm.set_claude_auto_turn(true);
            tm.set_process("gen-1");
            tm.set_session_missing(true);
            tm.set_side_boundary_injected(true);
            tm.set_side_boundary_steering_id("steer-1");
        }
        let tr = TurnRef::new(&turn);
        assert!(tr.stop_requested());
        assert!(tr.native_done());
        assert_eq!(tr.pending_prompts(), 2);
        assert!(tr.has_pending_user_item());
        assert_eq!(tr.metrics_llm_duration_ms(), Some(1234));
        assert!(tr.has_metrics_first_token_observed_at_ms());
        assert_eq!(tr.metrics_generation_request("req-1"), Some(&json!(42)));
        assert_eq!(
            tr.metrics_request("req-1")
                .and_then(|v| v["inputTokens"].as_u64()),
            Some(10)
        );
        assert_eq!(tr.acp_usage_last_step_index(), Some(7));
        assert_eq!(tr.agy_fork_message_id(), Some("step-9"));
        assert_eq!(tr.agy_prompt_usage_responses(), Some(1));
        assert!(tr.is_claude_auto_turn());
        assert_eq!(tr.process(), Some("gen-1"));
        assert!(tr.session_missing());
        assert!(tr.side_boundary_injected());
        assert_eq!(tr.side_boundary_steering_id(), Some("steer-1"));

        {
            let mut tm = TurnMut::new(&mut turn);
            assert!(tm.clear_pending_user_item().is_some());
            assert!(tm.clear_metrics_llm_duration_ms().is_some());
            assert!(tm.take_session_missing().is_some());
            assert!(tm.clear_side_boundary_injected().is_some());
            assert!(tm.clear_side_boundary_steering_id().is_some());
            tm.set_stop_requested(false);
        }
        let tr2 = TurnRef::new(&turn);
        assert!(!tr2.stop_requested());
        assert!(!tr2.has_pending_user_item());
        assert_eq!(tr2.metrics_llm_duration_ms(), None);
        assert!(!tr2.session_missing());

        let mut item = json!({ "id": "i-1", "type": "collabAgentToolCall" });
        {
            let mut im = ItemMut::new(&mut item);
            im.set_agy_subagent_native_id("child-42");
            im.set_acp_kind("execute");
            im.set_acp_title("Run build");
            im.set_acp_raw_input(json!({ "cmd": "cargo check" }));
            im.set_acp_raw_output(json!({ "ok": true }));
            im.set_acp_diff_from_content(true);
            im.set_agy_timer_accepted(true);
            im.set_sdk_task_result(true);
        }
        let ir = ItemRef::new(&item);
        assert_eq!(ir.agy_subagent_native_id(), Some("child-42"));
        assert_eq!(ir.acp_kind(), Some("execute"));
        assert_eq!(ir.acp_title(), Some("Run build"));
        assert!(ir.acp_diff_from_content());
        assert!(ir.agy_timer_accepted());
        assert!(ir.is_sdk_task_result());
        assert!(ItemMut::new(&mut item).remove_acp_raw_output().is_some());
        assert!(ItemRef::new(&item).acp_raw_output().is_none());

        let mut thread = json!({ "id": "th-1" });
        ThreadMut::new(&mut thread).set_latest_turn(json!({ "id": "t-9" }));
        ThreadMut::new(&mut thread).set_unavailable(true);
        assert_eq!(
            ThreadRef::new(&thread)
                .latest_turn()
                .and_then(|v| v["id"].as_str()),
            Some("t-9")
        );
        assert!(ThreadRef::new(&thread).is_unavailable());

        let mut frame = json!({});
        {
            let mut fm = FrameMut::new(&mut frame);
            fm.set_generation("g-1");
            fm.set_generation_index(3);
            fm.set_generation_observed_at_ms(999);
            fm.set_server(Some("srv-1".to_owned()));
            fm.set_queue_recovery_check(true);
            fm.set_elves_task_started_at_ms(123);
        }
        let fr = FrameRef::new(&frame);
        assert_eq!(fr.generation(), Some("g-1"));
        assert_eq!(fr.generation_index(), Some(3));
        assert_eq!(fr.generation_observed_at_ms(), Some(999));
        assert_eq!(fr.server(), Some("srv-1"));
        assert!(fr.is_queue_recovery_check());
        assert_eq!(fr.elves_task_started_at_ms(), Some(123));

        let mut payload = json!({});
        {
            let mut pm = PayloadMut::new(&mut payload);
            pm.set_naming_input(true);
            pm.set_queue_edit_fingerprint(json!("fp-1"));
            pm.set_workspace_mentions(json!([{ "path": "a.rs" }]));
            pm.set_process_id("proc-1");
            pm.set_turn_id("turn-1");
            pm.set_output_truncated(true);
        }
        let pr = PayloadRef::new(&payload);
        assert!(pr.is_naming_input());
        assert_eq!(pr.queue_edit_fingerprint(), Some("fp-1"));
        assert_eq!(pr.workspace_mentions().map(<[Value]>::len), Some(1));
        assert_eq!(pr.process_id(), Some("proc-1"));
        assert_eq!(pr.turn_id(), Some("turn-1"));
        assert!(pr.is_output_truncated());

        let mut intent = json!({});
        {
            let mut lm = LocalIntentMut::new(&mut intent);
            lm.set_after(5);
            lm.set_after_offset(1024);
            lm.set_native_text("hello");
            lm.set_native_uuid(json!("u-9"));
        }
        let lr = LocalIntentRef::new(&intent);
        assert_eq!(lr.after(), Some(5));
        assert_eq!(lr.after_offset(), Some(1024));
        assert_eq!(lr.native_text(), Some("hello"));
        assert_eq!(lr.native_uuid(), Some("u-9"));
    }

    #[test]
    fn business_named_helpers_handle_unread_process_diff_quote_metadata_and_draft_keys() {
        let item = json!({
            "id": "i-1",
            "status": "completed",
            KEY_SDK_TASK_RESULT: true,
            "startedAtMs": 100,
            "phase": "final_answer",
            "waveCompleted": true,
            "waveDurationMs": 337_000,
            "text": "hello",
            "output": "ok"
        });
        let mut unread_keys: Vec<_> = ItemRef::new(&item)
            .unread_content_fields()
            .map(|(k, _)| k)
            .collect();
        unread_keys.sort_unstable();
        assert_eq!(unread_keys, vec!["output", "text"]);

        let old_turn = json!({ "id": "t-1", "status": "completed", KEY_PROCESS: "gen-1" });
        let new_turn_same = json!({ "id": "t-1", "status": "completed", KEY_PROCESS: "gen-2" });
        let new_turn_diff = json!({ "id": "t-1", "status": "failed", KEY_PROCESS: "gen-2" });
        assert!(TurnRef::new(&old_turn).differs_only_by_process_from(TurnRef::new(&new_turn_same)));
        assert!(
            !TurnRef::new(&old_turn).differs_only_by_process_from(TurnRef::new(&new_turn_diff))
        );

        let mut forged = json!({
            "prompt": "hi",
            KEY_WORKSPACE_MENTIONS: [],
            KEY_PREVIOUS_QUOTE_WORKSPACE_PATHS: [],
            KEY_QUOTE_TITLE_SOURCE: "a",
            KEY_QUOTE_NAMING_SOURCE: "b",
            KEY_QUOTE_PROMPT_START: 3,
            KEY_NAMING_INPUT: true,
            KEY_QUEUE_EDIT_FINGERPRINT: "fp",
            KEY_AGY_EXTERNAL_MEDIA_BLOCKS: []
        });
        PayloadMut::new(&mut forged).strip_client_forged_internal_fields();
        assert_eq!(forged, json!({ "prompt": "hi" }));

        let mut updated = json!({
            "prompt": "old",
            KEY_WORKSPACE_MENTIONS: [{"path": "a.rs"}],
            KEY_QUOTE_TITLE_SOURCE: "old-title",
            KEY_QUOTE_NAMING_SOURCE: "old-name",
            KEY_QUOTE_PROMPT_START: 3
        });
        let edit = json!({
            KEY_WORKSPACE_MENTIONS: [{"path": "b.rs"}],
            KEY_QUOTE_TITLE_SOURCE: "new-title"
        });
        PayloadMapMut::new(updated.as_object_mut().unwrap())
            .sync_quote_source_metadata_from(PayloadRef::new(&edit));
        assert_eq!(
            PayloadRef::new(&updated).workspace_mentions_value(),
            Some(&json!([{"path": "b.rs"}]))
        );
        assert_eq!(
            PayloadRef::new(&updated).quote_title_source(),
            Some("new-title")
        );
        assert_eq!(PayloadRef::new(&updated).quote_naming_source(), None);
        // 旧的提问位置不能留给改过的正文，否则会从错误的地方切开。
        assert_eq!(PayloadRef::new(&updated).quote_prompt_start(), None);

        let mention_ok = json!({
            "path": "src/lib.rs",
            "name": "lib.rs",
            "isDir": false,
            KEY_OFFSET: 1,
            KEY_ORDER: 0
        });
        let mention_bad = json!({ "path": "src/lib.rs", "extra": 1 });
        assert!(
            PayloadMapRef::new(mention_ok.as_object().unwrap())
                .has_only_allowed_draft_file_mention_keys()
        );
        assert!(
            !PayloadMapRef::new(mention_bad.as_object().unwrap())
                .has_only_allowed_draft_file_mention_keys()
        );

        let inline_ok = json!({
            "id": "q-1",
            "kind": "text",
            "text": "abc",
            KEY_OFFSET: 2,
            KEY_ORDER: 1
        });
        let inline_bad = json!({ "id": "q-1", "unknown": true });
        assert!(
            PayloadMapRef::new(inline_ok.as_object().unwrap())
                .has_only_allowed_draft_inline_quote_keys()
        );
        assert!(
            !PayloadMapRef::new(inline_bad.as_object().unwrap())
                .has_only_allowed_draft_inline_quote_keys()
        );
    }

    #[test]
    fn steering_protocol_fields_helpers_round_trip_and_skip_unread_diff() {
        let mut item = json!({
            "id": "steer-1",
            "type": "userMessage",
            "content": [{ "type": "text", "text": "继续检查" }]
        });
        apply_pending_steering_item_fields(&mut item, "client-1", "turn-1", 1_798_300_000_123);
        let ir = ItemRef::new(&item);
        assert_eq!(ir.client_id(), Some("client-1"));
        assert!(ir.pending_steering());
        assert_eq!(ir.turn_id(), Some("turn-1"));
        assert_eq!(ir.sent_at_ms(), Some(1_798_300_000_123));

        let unread_keys: Vec<_> = ir.unread_content_fields().map(|(k, _)| k).collect();
        assert!(!unread_keys.contains(&"pendingSteering"));
        assert!(!unread_keys.contains(&"turnId"));

        assert!(clear_pending_steering_item_flag(&mut item));
        assert!(!ItemRef::new(&item).pending_steering());
        assert!(item.get("pendingSteering").is_none());
        assert!(!clear_pending_steering_item_flag(&mut item));

        let mut receipt = json!({ "ok": true, "deliveryState": "accepted" });
        apply_steering_receipt_fields(
            &mut receipt,
            "client-1",
            Some("turn-1"),
            1_798_300_000_123,
            true,
        );
        assert_eq!(receipt["clientUserMessageId"], "client-1");
        assert_eq!(receipt["clientId"], "client-1");
        assert_eq!(receipt["turnId"], "turn-1");
        assert_eq!(receipt["sentAtMs"], 1_798_300_000_123_u64);
        assert_eq!(receipt["pendingSteering"], true);

        apply_steering_receipt_fields(
            &mut receipt,
            "client-1",
            Some("turn-1"),
            1_798_300_000_456,
            false,
        );
        assert_eq!(receipt["pendingSteering"], false);
        assert_eq!(receipt["sentAtMs"], 1_798_300_000_456_u64);
    }
}
