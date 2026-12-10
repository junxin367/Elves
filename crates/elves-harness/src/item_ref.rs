//! 会话条目与轮次的零拷贝只读视图（OPT-007 WP-C 最小试点）。
//!
//! 定位边界：
//! - 仅包装 `&'a Value`，零堆分配、不改变底层 JSON 形状与已发布对外协议字段名；
//! - 集中跨模块只读热点（`service_history.rs`、`antigravity/subagents.rs`）的高频字段名与终态口径，
//!   避免拼写错误与样板重复；不向高频写路径全库铺开。
use serde_json::Value;

/// 归一化状态值读取：兼容裸字符串及 `{"type": ...}` / `{"status": ...}` 对象形态。
pub(crate) fn value_status_str(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value.get("type").and_then(Value::as_str))
        .or_else(|| value.get("status").and_then(Value::as_str))
}

/// 会话条目的零拷贝只读视图：集中高频公共字段名与终态口径，不改变底层 `Value` 形状。
#[derive(Clone, Copy, Debug)]
pub(crate) struct ItemRef<'a>(&'a Value);

#[allow(dead_code)]
impl<'a> ItemRef<'a> {
    #[inline]
    pub(crate) const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    #[inline]
    pub(crate) const fn as_value(self) -> &'a Value {
        self.0
    }

    pub(crate) fn id(self) -> Option<&'a str> {
        self.0.get("id").and_then(Value::as_str)
    }

    pub(crate) fn kind(self) -> Option<&'a str> {
        self.0.get("type").and_then(Value::as_str)
    }

    pub(crate) fn status(self) -> Option<&'a str> {
        self.0.get("status").and_then(Value::as_str)
    }

    pub(crate) fn status_str(self) -> Option<&'a str> {
        self.0.get("status").and_then(value_status_str)
    }

    pub(crate) fn display_status(self) -> Option<&'a str> {
        self.0.get("displayStatus").and_then(Value::as_str)
    }

    pub(crate) fn display_status_str(self) -> Option<&'a str> {
        self.0.get("displayStatus").and_then(value_status_str)
    }

    pub(crate) fn source(self) -> Option<&'a str> {
        self.0.get("source").and_then(Value::as_str)
    }

    pub(crate) fn tool(self) -> Option<&'a str> {
        self.0.get("tool").and_then(Value::as_str)
    }

    pub(crate) fn agent_thread_id(self) -> Option<&'a str> {
        self.0.get("agentThreadId").and_then(Value::as_str)
    }

    pub(crate) fn started_at_ms(self) -> Option<u64> {
        self.0.get("startedAtMs").and_then(Value::as_u64)
    }

    pub(crate) fn completed_at_ms(self) -> Option<u64> {
        self.0.get("completedAtMs").and_then(Value::as_u64)
    }

    pub(crate) fn sent_at_ms(self) -> Option<u64> {
        self.0.get("sentAtMs").and_then(Value::as_u64)
    }

    /// 统一终态谓词，与三后端状态机保持一致。
    pub(crate) fn is_terminal(self) -> bool {
        matches!(
            self.status(),
            Some("completed" | "failed" | "interrupted" | "declined")
        )
    }

    pub(crate) fn is_failed_or_interrupted(self) -> bool {
        matches!(self.status(), Some("failed" | "interrupted"))
    }

    pub(crate) fn is_type(self, expected: &str) -> bool {
        self.kind() == Some(expected)
    }
}

/// 轮次只读视图（基于 `&Value`，暴露 `id` / `turn_id` / `status_str` / `items` 迭代）。
#[derive(Clone, Copy, Debug)]
pub(crate) struct TurnRef<'a>(&'a Value);

#[allow(dead_code)]
impl<'a> TurnRef<'a> {
    #[inline]
    pub(crate) const fn new(value: &'a Value) -> Self {
        Self(value)
    }

    #[inline]
    pub(crate) const fn as_value(self) -> &'a Value {
        self.0
    }

    pub(crate) fn id(self) -> Option<&'a str> {
        self.0.get("id").and_then(Value::as_str)
    }

    pub(crate) fn turn_id(self) -> Option<&'a str> {
        self.id()
            .or_else(|| self.0.get("turnId").and_then(Value::as_str))
    }

    pub(crate) fn status_str(self) -> Option<&'a str> {
        self.0.get("status").and_then(value_status_str)
    }

    pub(crate) fn items(self) -> impl Iterator<Item = ItemRef<'a>> + 'a {
        self.0
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(ItemRef::new)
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
}
