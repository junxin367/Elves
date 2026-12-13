use serde_json::{Value, json};

use super::CodexHarness;

impl CodexHarness {
    pub async fn naming_context(&self, id: &str, initial: bool) -> anyhow::Result<Value> {
        let scope = super::execution::Scope::service(
            self.audit.clone(),
            "naming-context",
            &json!({ "threadId": id }),
            None,
        );
        scope.run(self.naming_context_inner(id, initial)).await
    }

    async fn naming_context_inner(&self, id: &str, initial: bool) -> anyhow::Result<Value> {
        // 首条消息接收后即后台命名；复用本连接新会话的元数据只读重试，不等待首轮完成，
        // 也不重放创建、发送或标题生成请求。重试范围与时限统一由 runtime::Connection::read 控制。
        if self.known_side(id).await {
            return self.side_naming_context(id, initial).await;
        }
        let (thread, name, turns, side) = {
            let raw = self
                .runtime
                .read(
                    "thread/read",
                    json!({ "threadId": id, "includeTurns": false }),
                )
                .await?;
            let side = crate::codex_service::attached_parent_id(&raw["thread"]).is_some();
            let thread = if side {
                crate::codex_service::normalize_thread_metadata(&raw["thread"])?
            } else {
                crate::codex_service::normalize_thread_response(&raw)?
            };
            let mut params = json!({
                "threadId": id,
                "limit": if initial { 16 } else { 8 },
                "itemsView": "full",
                "sortDirection": if initial { "asc" } else { "desc" }
            });
            let mut turns = Vec::new();
            let mut seen = std::collections::HashSet::new();
            loop {
                let page = self
                    .runtime
                    .read("thread/turns/list", params.clone())
                    .await?;
                turns.extend(page["data"].as_array().into_iter().flatten().cloned());
                // 用户要求首条只有图片时等待后续首条文字，不能被第一页或内部侧边边界永久挡住。
                let has_first_user_message =
                    super::super::conversation_naming::first_user_message(&turns).is_some();
                if !initial || has_first_user_message {
                    break;
                }
                let Some(cursor) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
                    break;
                };
                anyhow::ensure!(seen.insert(cursor.to_owned()), "命名历史分页游标重复");
                params["cursor"] = json!(cursor);
            }
            if !initial {
                turns.reverse();
            }
            let name = raw["thread"]["name"].as_str().unwrap_or("").to_owned();
            (thread, name, turns, side)
        };
        let first = if side {
            super::super::conversation_naming::first_side_user_message(&turns)
        } else {
            super::super::conversation_naming::first_user_message(&turns)
        };
        let first_raw = super::super::conversation_naming::first_user_message_raw(&turns);
        let default_side_title = first
            .as_deref()
            .map(super::super::conversation_naming::side_title_from_message);
        let eligible = if side {
            name.trim().is_empty()
                || name == "侧边聊天"
                || default_side_title.as_deref() == Some(name.as_str())
                || first_raw
                    .as_deref()
                    .or(first.as_deref())
                    .is_some_and(|raw| {
                        super::super::quote_refs::matches_default_title(&name, raw, 15)
                    })
        } else {
            name.trim().is_empty()
        };
        // 持久侧边的正文可能晚于默认名写回；缺少首条文字时只等待同步，不能登记外部或手动保护。
        let source = if eligible {
            "default"
        } else if side && first.is_none() {
            "unknown"
        } else {
            "external"
        };
        let first_assistant_summary = if initial && !side {
            super::super::conversation_naming::first_turn_assistant_summary(&turns)
        } else {
            None
        };
        let refresh =
            (!initial).then(|| super::super::conversation_naming::refresh_context(&turns));
        Ok(
            super::super::conversation_naming::build_naming_context_value(
                super::super::conversation_naming::NamingContextPayload {
                    title: thread["title"].clone(),
                    expected_name: json!(name),
                    eligible,
                    title_source: source,
                    side: Some(side),
                    first_user_message: if initial { first } else { None },
                    first_user_message_raw: first_raw,
                    omit_null_raw: false,
                    first_assistant_summary: Some(first_assistant_summary),
                    refresh,
                },
            ),
        )
    }
}
