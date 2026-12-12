//! 会话条目与轮次的零拷贝只读视图（OPT-007 WP-C 最小试点）。
//!
//! 定位边界：
//! - 仅包装 `&'a Value`，零堆分配、不改变底层 JSON 形状与已发布对外协议字段名；
//! - 集中跨模块只读热点（`service_history.rs`、`antigravity/subagents.rs`）的高频字段名与终态口径，
//!   避免拼写错误与样板重复；不向高频写路径全库铺开。
use serde_json::{Value, json};

use crate::internal_keys::*;

/// 归一化状态值读取：兼容裸字符串及 `{"type": ...}` / `{"status": ...}` 对象形态。
pub fn value_status_str(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value.get("type").and_then(Value::as_str))
        .or_else(|| value.get("status").and_then(Value::as_str))
}

/// 会话条目的零拷贝只读视图：集中高频公共字段名与终态口径，不改变底层 `Value` 形状。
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

    // ---- 键族强类型只读访问器（ARCH-R05 阶段 B） ----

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
}

/// 会话条目的类型化可变视图（避免散落裸字符串键与 `as_object_mut().unwrap()`）。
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

    pub fn set_field(&mut self, key: &str, value: Value) {
        if let Some(map) = self.0.as_object_mut() {
            map.insert(key.to_owned(), value);
        }
    }

    pub fn remove_field(&mut self, key: &str) -> Option<Value> {
        self.0.as_object_mut().and_then(|map| map.remove(key))
    }

    pub fn set_agy_subagent_native_id(&mut self, native_id: impl Into<String>) {
        self.set_field(KEY_AGY_SUBAGENT_NATIVE_ID, json!(native_id.into()));
    }

    pub fn set_acp_kind(&mut self, kind: impl Into<String>) {
        self.set_field(KEY_ACP_KIND, json!(kind.into()));
    }

    pub fn set_acp_title(&mut self, title: impl Into<String>) {
        self.set_field(KEY_ACP_TITLE, json!(title.into()));
    }

    pub fn set_acp_raw_input(&mut self, raw_input: Value) {
        self.set_field(KEY_ACP_RAW_INPUT, raw_input);
    }

    pub fn remove_acp_raw_output(&mut self) -> Option<Value> {
        self.remove_field(KEY_ACP_RAW_OUTPUT)
    }
}

/// 轮次只读视图（基于 `&Value`，暴露 `id` / `turn_id` / `status_str` / `items` 迭代）。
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

    // ---- 键族强类型只读访问器（ARCH-R05 阶段 B） ----

    pub fn native_user_id(self) -> Option<&'a str> {
        self.0.get(KEY_NATIVE_USER_ID).and_then(Value::as_str)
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

    pub fn is_metrics_retired(self) -> bool {
        self.0.get(KEY_METRICS_RETIRED).and_then(Value::as_bool) == Some(true)
    }

    pub fn metrics_requests(self) -> Option<&'a Value> {
        self.0.get(KEY_METRICS_REQUESTS)
    }

    pub fn metrics_llm_duration_ms(self) -> Option<u64> {
        self.0
            .get(KEY_METRICS_LLM_DURATION_MS)
            .and_then(Value::as_u64)
    }

    pub fn metrics_generation_requests(self) -> Option<&'a Value> {
        self.0.get(KEY_METRICS_GENERATION_REQUESTS)
    }

    pub fn metrics_version(self) -> Option<u64> {
        self.0.get(KEY_METRICS_VERSION).and_then(Value::as_u64)
    }

    pub fn acp_usage(self) -> Option<&'a Value> {
        self.0.get(KEY_ACP_USAGE)
    }

    pub fn acp_usage_observations(self) -> Option<&'a Value> {
        self.0.get(KEY_ACP_USAGE_OBSERVATIONS)
    }

    pub fn generation(self) -> Option<&'a str> {
        self.0.get(KEY_GENERATION).and_then(Value::as_str)
    }

    pub fn generation_index(self) -> Option<u64> {
        self.0.get(KEY_GENERATION_INDEX).and_then(Value::as_u64)
    }

    pub fn pending_prompts(self) -> u64 {
        self.0
            .get(KEY_PENDING_PROMPTS)
            .and_then(Value::as_u64)
            .unwrap_or(0)
    }

    pub fn has_pending_user_item(self) -> bool {
        self.0.get(KEY_PENDING_USER_ITEM).is_some()
    }

    pub fn stop_requested(self) -> bool {
        self.0.get(KEY_STOP_REQUESTED).and_then(Value::as_bool) == Some(true)
    }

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

    pub fn rejected_input_id(self) -> Option<&'a str> {
        self.0.get(KEY_REJECTED_INPUT_ID).and_then(Value::as_str)
    }

    pub fn prompt_error(self) -> Option<&'a Value> {
        self.0.get(KEY_PROMPT_ERROR)
    }
}

/// 轮次的类型化可变视图（避免散落裸字符串内部键与 `as_object_mut().unwrap()`）。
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

    pub fn set_field(&mut self, key: &str, value: Value) {
        if let Some(map) = self.0.as_object_mut() {
            map.insert(key.to_owned(), value);
        }
    }

    pub fn remove_field(&mut self, key: &str) -> Option<Value> {
        self.0.as_object_mut().and_then(|map| map.remove(key))
    }

    pub fn set_stop_requested(&mut self, requested: bool) {
        if requested {
            self.set_field(KEY_STOP_REQUESTED, json!(true));
        } else {
            self.remove_field(KEY_STOP_REQUESTED);
        }
    }

    pub fn set_native_done(&mut self, done: bool) {
        self.set_field(KEY_NATIVE_DONE, json!(done));
    }

    pub fn set_pending_prompts(&mut self, count: u64) {
        self.set_field(KEY_PENDING_PROMPTS, json!(count));
    }

    pub fn clear_pending_user_item(&mut self) -> Option<Value> {
        self.remove_field(KEY_PENDING_USER_ITEM)
    }

    pub fn set_acp_usage(&mut self, usage: Value) {
        self.set_field(KEY_ACP_USAGE, usage);
    }

    pub fn clear_metrics_llm_duration_ms(&mut self) -> Option<Value> {
        self.remove_field(KEY_METRICS_LLM_DURATION_MS)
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
    fn turn_and_item_typed_accessors_read_write_and_clear_internal_keys() {
        let mut turn = json!({ "id": "t-1", "status": "inProgress", "items": [] });
        {
            let mut tm = TurnMut::new(&mut turn);
            tm.set_stop_requested(true);
            tm.set_native_done(true);
            tm.set_pending_prompts(2);
            tm.set_acp_usage(json!({ "source": "transcript", "lastStepIndex": 7 }));
            tm.set_field(KEY_PENDING_USER_ITEM, json!({ "id": "u-1" }));
            tm.set_field(KEY_METRICS_LLM_DURATION_MS, json!(1234));
        }
        let tr = TurnRef::new(&turn);
        assert!(tr.stop_requested());
        assert!(tr.native_done());
        assert_eq!(tr.pending_prompts(), 2);
        assert!(tr.has_pending_user_item());
        assert_eq!(tr.metrics_llm_duration_ms(), Some(1234));
        assert_eq!(
            tr.acp_usage().and_then(|u| u["lastStepIndex"].as_u64()),
            Some(7)
        );

        {
            let mut tm = TurnMut::new(&mut turn);
            assert!(tm.clear_pending_user_item().is_some());
            assert!(tm.clear_metrics_llm_duration_ms().is_some());
            tm.set_stop_requested(false);
        }
        let tr2 = TurnRef::new(&turn);
        assert!(!tr2.stop_requested());
        assert!(!tr2.has_pending_user_item());
        assert_eq!(tr2.metrics_llm_duration_ms(), None);

        let mut item = json!({ "id": "i-1", "type": "collabAgentToolCall" });
        {
            let mut im = ItemMut::new(&mut item);
            im.set_agy_subagent_native_id("child-42");
            im.set_acp_kind("execute");
            im.set_acp_title("Run build");
            im.set_acp_raw_input(json!({ "cmd": "cargo check" }));
            im.set_field(KEY_ACP_RAW_OUTPUT, json!({ "ok": true }));
        }
        let ir = ItemRef::new(&item);
        assert_eq!(ir.agy_subagent_native_id(), Some("child-42"));
        assert_eq!(ir.acp_kind(), Some("execute"));
        assert_eq!(ir.acp_title(), Some("Run build"));
        assert_eq!(
            ir.acp_raw_input().and_then(|v| v["cmd"].as_str()),
            Some("cargo check")
        );
        assert!(ItemMut::new(&mut item).remove_acp_raw_output().is_some());
        assert!(ItemRef::new(&item).acp_raw_output().is_none());
    }
}
