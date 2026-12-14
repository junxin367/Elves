use std::collections::HashSet;
use std::sync::Arc;

use anyhow::Context;
use serde_json::{Value, json};

use super::projects::assigned_index;
use super::{CodexHarness, error, required, sent_key};
use crate::codex_service::{attached_parent_id, normalize_session_response, normalize_thread};

// 40 只限制一次引擎读取的条数；执行中的轮次必须读取全部分页，不能因此隐藏“继续”等开头输入。
const HISTORY_ITEM_PAGE_LIMIT: usize = 40;

pub(super) struct HistoryItems {
    items: Vec<Value>,
    next_cursor: Option<String>,
    newest_snapshot_item_id: Option<String>,
}

impl HistoryItems {
    pub(super) fn pagination(&self) -> Value {
        json!({"nextCursor":self.next_cursor,"hasMore":self.next_cursor.is_some(),
            "complete":self.next_cursor.is_none(),"pageComplete":true,"direction":"older","order":"asc",
            "pageLimit":HISTORY_ITEM_PAGE_LIMIT,"newestSnapshotItemId":self.newest_snapshot_item_id})
    }

    pub(super) fn apply_to(self, turn: &mut Value) {
        let complete = self.next_cursor.is_none();
        turn["items"] = json!(self.items);
        // 网页直接读取每轮字段；不能只填写 itemsPaginationByTurnId，否则“加载更早”没有可用游标。
        turn["itemsView"] = json!(if complete { "full" } else { "summary" });
        turn["itemsPageComplete"] = json!(true);
        turn["itemsComplete"] = json!(complete);
        turn["itemsNextCursor"] = json!(self.next_cursor);
        turn["newestSnapshotItemId"] = json!(self.newest_snapshot_item_id);
    }

    fn prepend_visible_context(&mut self, first: Self) {
        let loaded: HashSet<_> = self
            .items
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        let first_user = first.items.iter().position(|item| {
            item["type"] == "userMessage"
                || item["type"] == "steeringUserMessage"
                    && (item["status"] == "accepted" || item["serverUserMessageId"].is_string())
        });
        let mut context: Vec<_> = first
            .items
            .into_iter()
            .enumerate()
            .filter(|(index, item)| {
                !loaded.contains(item["id"].as_str().unwrap_or(""))
                    && (first_user.is_some_and(|first| *index <= first)
                        || item["type"] == "agentMessage")
            })
            .map(|(_, mut item)| {
                // 用户要求重进会话仍看见首条输入；补回的开头不是连续分页内容，不能充当下一页定位点。
                item["remoteHistoryContext"] = json!(true);
                item
            })
            .collect();
        context.append(&mut self.items);
        self.items = context;
    }
}

pub(super) fn history_cursor<'a>(value: &'a Value, label: &str) -> anyhow::Result<Option<&'a str>> {
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_str()
        .filter(|cursor| cursor.len() <= 4096)
        .map(Some)
        .ok_or_else(|| error(400, &format!("{label}无效")))
}

pub(super) fn next_page_cursor(
    page: &Value,
    seen: &mut HashSet<String>,
    duplicate_msg: &str,
    invalid_msg: &str,
) -> anyhow::Result<Option<String>> {
    match &page["nextCursor"] {
        Value::Null => Ok(None),
        Value::String(cursor) if !cursor.is_empty() && cursor.len() <= 4096 => {
            anyhow::ensure!(seen.insert(cursor.clone()), "{duplicate_msg}");
            Ok(Some(cursor.clone()))
        }
        _ => Err(error(503, invalid_msg)),
    }
}

fn executing_history_turn(status: &Value) -> bool {
    matches!(
        status.as_str().or_else(|| status["type"].as_str()),
        Some("active" | "inProgress" | "running" | "pending")
    )
}

fn merge_side_waiting_kinds(flags: &mut Value, summary: &Value, waiting: bool) {
    // 用户确认同父会话聚合后审批优先于回复；只聚合类型，不传递侧边的审批参数或问题正文。
    let mut approval = false;
    let mut reply = false;
    let mut unknown = false;
    let requests = summary["requests"].as_array();
    for request in requests.into_iter().flatten() {
        match request["method"].as_str() {
            Some("item/tool/requestUserInput" | "remote/requestUserInputAsync") => reply = true,
            Some(
                "item/commandExecution/requestApproval"
                | "item/fileChange/requestApproval"
                | "item/permissions/requestApproval",
            ) => approval = true,
            _ => unknown = true,
        }
    }
    if requests.is_none_or(Vec::is_empty) {
        for flag in summary["status"]["activeFlags"]
            .as_array()
            .into_iter()
            .flatten()
        {
            approval |= flag == "waitingOnApproval";
            reply |= flag == "waitingOnUserInput";
        }
    }
    flags["approval"] = json!(flags["approval"] == true || approval);
    flags["reply"] = json!(flags["reply"] == true || reply);
    flags["waitingUnknown"] =
        json!(flags["waitingUnknown"] == true || unknown || waiting && !approval && !reply);
}

fn find_turn_send_evidence(turn: &Value, id: &str, client: &str) -> Option<(bool, Value)> {
    turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|item| {
            let matches_client =
                item["clientUserMessageId"] == client || item["clientId"] == client;
            if !matches_client {
                return None;
            }
            if item["type"] == "userMessage"
                || (item["type"] == "steeringUserMessage" && item["status"] == "accepted")
            {
                Some((
                    true,
                    json!({"ok":true,"confirmed":true,"deliveryState":"accepted","threadId":id,
                        "clientUserMessageId":client,"turnId":turn["id"],"messageId":item["id"]}),
                ))
            } else if item["type"] == "steeringUserMessage"
                && matches!(
                    item["status"].as_str(),
                    Some("rejected" | "failed" | "cancelled")
                )
            {
                // OPT-003：原生历史已明确记录引导消息为拒绝终态时核销待核对保护项（含主会话 direct-unknown / unknown 与侧边队列），防止永久锁死会话。
                Some((
                    false,
                    json!({"ok":true,"confirmed":true,"deliveryState":"notSent","rejected":true,"threadId":id,
                        "clientUserMessageId":client,"turnId":turn["id"],"messageId":item["id"]}),
                ))
            } else {
                None
            }
        })
}

fn collect_ephemeral_sides_for_sidebar(
    projection: &super::projection::Projection,
    side_ids: &mut Vec<String>,
    side_parents: &mut serde_json::Map<String, Value>,
    unread_sides: &mut Vec<Value>,
    side_attention: &mut std::collections::HashMap<String, Value>,
    mut seen_sides: Option<&mut HashSet<String>>,
) -> anyhow::Result<()> {
    for (id, side) in &projection.sides.threads {
        if side.closed {
            continue;
        }
        let summary = projection.thread(id, side.view()?);
        let active = summary["priority"]["active"] == true;
        let waiting = summary["priority"]["attentionState"] == "waiting";
        let unread = side.unread && !active && !waiting;
        let has_active_queue = !side.expired && !side.closing && side.queue.has_active_queue(id);
        let should_record_side = match seen_sides.as_deref_mut() {
            Some(seen) => seen.insert(id.clone()),
            None => true,
        };
        if should_record_side {
            side_ids.push(id.clone());
            side_parents.insert(id.clone(), json!(side.parent));
        }
        if unread {
            unread_sides.push(json!({"id":id,"parentThreadId":side.parent}));
        }
        let flags = side_attention
            .entry(side.parent.clone())
            .or_insert_with(|| json!({"active":false,"waiting":false,"unread":false}));
        flags["active"] = json!(flags["active"] == true || active);
        flags["waiting"] = json!(flags["waiting"] == true || waiting);
        merge_side_waiting_kinds(flags, &summary, waiting);
        flags["unread"] = json!(flags["unread"] == true || unread);
        flags["error"] =
            json!(flags["error"] == true || summary["priority"]["attentionState"] == "error");
        flags["activeQueue"] = json!(flags["activeQueue"] == true || has_active_queue);
    }
    Ok(())
}

#[cfg(test)]
mod session_status_tests {
    use super::*;

    #[test]
    fn side_waiting_kinds_keep_approval_reply_and_unknown_without_request_payloads() {
        let mut flags = json!({});
        merge_side_waiting_kinds(
            &mut flags,
            &json!({"requests":[
                {"method":"item/tool/requestUserInput","params":{"questions":["private"]}}
            ]}),
            true,
        );
        assert_eq!(
            flags,
            json!({"approval":false,"reply":true,"waitingUnknown":false})
        );
        merge_side_waiting_kinds(
            &mut flags,
            &json!({"requests":[
                {"method":"item/permissions/requestApproval","params":{"command":"private"}}
            ]}),
            true,
        );
        assert_eq!(
            flags,
            json!({"approval":true,"reply":true,"waitingUnknown":false})
        );
        merge_side_waiting_kinds(
            &mut flags,
            &json!({"requests":[{"method":"new/request"}]}),
            true,
        );
        assert_eq!(
            flags,
            json!({"approval":true,"reply":true,"waitingUnknown":true})
        );
    }

    #[test]
    fn side_waiting_kinds_use_native_flags_and_fresh_snapshots_clear_old_requests() {
        let mut flags = json!({});
        merge_side_waiting_kinds(
            &mut flags,
            &json!({
                "status":{"activeFlags":["waitingOnApproval","waitingOnUserInput"]},"requests":[]
            }),
            true,
        );
        assert_eq!(
            flags,
            json!({"approval":true,"reply":true,"waitingUnknown":false})
        );
        let mut fresh = json!({});
        merge_side_waiting_kinds(
            &mut fresh,
            &json!({"requests":[],"status":{"type":"idle"}}),
            false,
        );
        assert_eq!(
            fresh,
            json!({"approval":false,"reply":false,"waitingUnknown":false})
        );
        merge_side_waiting_kinds(&mut fresh, &json!({}), true);
        assert_eq!(fresh["waitingUnknown"], true);
    }

    #[test]
    fn find_turn_send_evidence_cases() {
        let turn = json!({
            "id": "turn-1",
            "items": [
                {"id": "item-user", "type": "userMessage", "clientUserMessageId": "c-user"},
                {"id": "item-steer-ok", "type": "steeringUserMessage", "status": "accepted", "clientId": "c-steer-ok"},
                {"id": "item-steer-rej", "type": "steeringUserMessage", "status": "rejected", "clientUserMessageId": "c-steer-rej"},
                {"id": "item-steer-fail", "type": "steeringUserMessage", "status": "failed", "clientId": "c-steer-fail"},
                {"id": "item-steer-cancel", "type": "steeringUserMessage", "status": "cancelled", "clientUserMessageId": "c-steer-cancel"},
                {"id": "item-steer-pending", "type": "steeringUserMessage", "status": "pending", "clientUserMessageId": "c-steer-pending"}
            ]
        });

        for (client, expected) in [
            ("c-user", Some((true, "accepted", "item-user"))),
            ("c-steer-ok", Some((true, "accepted", "item-steer-ok"))),
            ("c-steer-rej", Some((false, "notSent", "item-steer-rej"))),
            ("c-steer-fail", Some((false, "notSent", "item-steer-fail"))),
            (
                "c-steer-cancel",
                Some((false, "notSent", "item-steer-cancel")),
            ),
            ("c-steer-pending", None),
            ("c-missing", None),
        ] {
            let actual = find_turn_send_evidence(&turn, "t1", client);
            match expected {
                Some((accepted, state, item_id)) => {
                    let (got_accepted, receipt) = actual.unwrap();
                    assert_eq!(got_accepted, accepted);
                    assert_eq!(receipt["deliveryState"], state);
                    assert_eq!(receipt["messageId"], item_id);
                    assert_eq!(receipt["turnId"], "turn-1");
                    assert_eq!(receipt["rejected"] == true, !accepted);
                }
                None => assert!(actual.is_none()),
            }
        }
    }

    #[test]
    fn next_page_cursor_cases() {
        let max_len_cursor = "a".repeat(4096);
        let over_len_cursor = "a".repeat(4097);
        let cases: [(
            &str,
            Value,
            &[&str],
            &str,
            &str,
            Result<Option<&str>, (Option<u16>, &str)>,
        ); 8] = [
            (
                "null_cursor_ends_pagination",
                json!({"nextCursor": null}),
                &[],
                "dup",
                "inv",
                Ok(None),
            ),
            (
                "missing_cursor_treated_as_null",
                json!({}),
                &[],
                "dup",
                "inv",
                Ok(None),
            ),
            (
                "valid_cursor_inserted",
                json!({"nextCursor": "c-1"}),
                &[],
                "原生置顶分页游标重复",
                "原生置顶分页游标无效",
                Ok(Some("c-1")),
            ),
            (
                "max_4096_bytes_allowed",
                json!({"nextCursor": max_len_cursor}),
                &[],
                "dup",
                "inv",
                Ok(Some(max_len_cursor.as_str())),
            ),
            (
                "duplicate_cursor_uses_pins_message",
                json!({"nextCursor": "c-1"}),
                &["c-1"],
                "原生置顶分页游标重复",
                "原生置顶分页游标无效",
                Err((None, "原生置顶分页游标重复")),
            ),
            (
                "duplicate_cursor_uses_subagent_message",
                json!({"nextCursor": "c-2"}),
                &["c-2"],
                "子智能体分页游标循环",
                "子智能体分页游标无效",
                Err((None, "子智能体分页游标循环")),
            ),
            (
                "empty_or_over_4096_cursor_returns_503",
                json!({"nextCursor": over_len_cursor}),
                &[],
                "子智能体分页游标循环",
                "子智能体分页游标无效",
                Err((Some(503), "子智能体分页游标无效")),
            ),
            (
                "non_string_cursor_returns_503",
                json!({"nextCursor": 42}),
                &[],
                "原生置顶分页游标重复",
                "原生置顶分页游标无效",
                Err((Some(503), "原生置顶分页游标无效")),
            ),
        ];
        for (name, page, initial_seen, dup_msg, inv_msg, expected) in cases {
            let mut seen: HashSet<String> = initial_seen.iter().map(|s| (*s).to_owned()).collect();
            let result = next_page_cursor(&page, &mut seen, dup_msg, inv_msg);
            match expected {
                Ok(want) => {
                    let got = result.unwrap_or_else(|e| panic!("case {name} unexpected err: {e}"));
                    assert_eq!(got.as_deref(), want, "case {name}");
                    if let Some(c) = want {
                        assert!(seen.contains(c), "case {name} should record cursor");
                    }
                }
                Err((want_status, want_msg)) => {
                    let err = result.expect_err(&format!("case {name} expected err"));
                    assert_eq!(
                        err.downcast_ref::<super::super::ApiError>()
                            .map(|api| api.status_code()),
                        want_status,
                        "case {name}"
                    );
                    assert!(
                        err.to_string().contains(want_msg),
                        "case {name} err={} want={want_msg}",
                        err
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn collect_ephemeral_sides_for_sidebar_cases() {
        let (_directory, authorization) = crate::tests::harness_fixture().await;
        let controller = &authorization.controller;
        let main = controller
            .call_authorized(
                "create",
                json!({"projectId": "project-a", "prompt": "main"}),
                &authorization,
            )
            .await
            .unwrap();
        let parent_id = main["threadId"].as_str().unwrap().to_owned();
        let side_open_id = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId": parent_id}),
                &authorization,
            )
            .await
            .unwrap()["threadId"]
            .as_str()
            .unwrap()
            .to_owned();
        let side_closed_id = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId": parent_id}),
                &authorization,
            )
            .await
            .unwrap()["threadId"]
            .as_str()
            .unwrap()
            .to_owned();

        let codex = controller.engines.codex();
        {
            let mut proj = codex.projection.write().await;
            proj.active.remove(&side_open_id);
            if let Some(side) = proj.sides.threads.get_mut(&side_open_id) {
                side.unread = true;
            }
            if let Some(side) = proj.sides.threads.get_mut(&side_closed_id) {
                side.closed = true;
                side.unread = true;
            }
        }

        let proj = codex.projection.read().await;
        for with_seen in [true, false] {
            let mut side_ids = Vec::new();
            let mut side_parents = serde_json::Map::new();
            let mut unread_sides = Vec::new();
            let mut side_attention = std::collections::HashMap::new();
            let mut seen = HashSet::from([side_open_id.clone()]);
            collect_ephemeral_sides_for_sidebar(
                &proj,
                &mut side_ids,
                &mut side_parents,
                &mut unread_sides,
                &mut side_attention,
                with_seen.then_some(&mut seen),
            )
            .unwrap();
            assert_eq!(side_ids.is_empty(), with_seen);
            assert_eq!(
                side_parents.get(&side_open_id),
                (!with_seen).then(|| json!(parent_id)).as_ref()
            );
            assert!(!side_parents.contains_key(&side_closed_id));
            assert_eq!(unread_sides.len(), 1);
            assert_eq!(unread_sides[0]["id"], side_open_id);
            assert_eq!(side_attention[&parent_id]["unread"], true);
        }
        drop(proj);
        codex.release().await;
    }

    #[tokio::test]
    async fn hydrate_history_turns_respects_decorate_message_edits_flag() {
        let (_directory, authorization) = crate::tests::harness_fixture().await;
        let controller = &authorization.controller;
        let main = controller
            .call_authorized(
                "create",
                json!({"projectId": "project-a", "prompt": "hello hydrate"}),
                &authorization,
            )
            .await
            .unwrap();
        let thread_id = main["threadId"].as_str().unwrap().to_owned();
        let codex = controller.engines.codex();
        let page = codex
            .runtime
            .read(
                "thread/turns/list",
                json!({"threadId": thread_id, "limit": 3, "itemsView": "notLoaded", "sortDirection": "desc"}),
            )
            .await
            .unwrap();
        let raw_turns = page["data"].as_array().unwrap().clone();
        assert!(!raw_turns.is_empty());

        for decorate_message_edits in [true, false] {
            let mut turns = raw_turns.clone();
            let pagination = codex
                .hydrate_history_turns(&thread_id, &mut turns, decorate_message_edits)
                .await
                .unwrap();
            let turn_id = turns[0]["id"].as_str().unwrap();
            assert!(pagination.contains_key(turn_id));
            let user_item = turns[0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["type"] == "userMessage")
                .expect("应加载出 userMessage");
            assert_eq!(
                user_item.get("messageMetadata").is_some(),
                decorate_message_edits,
                "decorate_message_edits={decorate_message_edits}"
            );
            if decorate_message_edits {
                assert_eq!(user_item["messageMetadata"]["turnId"], json!(turn_id));
                assert_eq!(user_item["messageMetadata"]["editable"], json!(true));
            }
        }
        codex.release().await;
    }
}

impl CodexHarness {
    pub(crate) async fn folder_sidebar(&self) -> Value {
        let preferences = self.store_read().0.preferences.clone();
        let (saved, warning) = self.sidebar_project_preferences().await;
        json!({"ok":true,"complete":true,"projects":saved.merge(vec![]),"recent":[],"pinnedThreads":[],
        "pinnedThreadsComplete":true,"nextCursor":null,"sideThreadIds":[],
        "unreadSideThreads":[],"creationAvailable":true,"projectPreferencesWarning":warning,
        "preferences":if preferences.is_object() { preferences } else {
            json!({"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"})
        }})
    }

    pub(super) async fn list_all(
        &self,
        method: &str,
        mut params: Value,
    ) -> anyhow::Result<Vec<Value>> {
        let mut all = Vec::new();
        let mut seen = HashSet::new();
        loop {
            let page = self.runtime.read(method, params.clone()).await?;
            all.extend(page["data"].as_array().into_iter().flatten().cloned());
            let Some(cursor) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
                break;
            };
            if !seen.insert(cursor.to_owned()) {
                return Err(error(503, "会话分页游标重复"));
            }
            params["cursor"] = json!(cursor);
        }
        if method == "project/list" {
            self.projection
                .write()
                .await
                .record_native_project_roots(&all);
        }
        Ok(all)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) async fn sidebar(&self) -> anyhow::Result<Value> {
        self.sidebar_with_options(true).await
    }

    /// 托盘后台未读角标轮询专用纯内存侧栏聚合：
    /// 绝不启动引擎、绝不发起 `thread/list`/`project/list`/外部占用 RPC、绝不重读 `.codex-global-state.json`，
    /// 避免后台 60s 角标轮询打断 Codex 阶段 2 的 10 分钟私有服务全空闲换代计时。
    pub(super) async fn sidebar_lightweight(&self) -> anyhow::Result<Value> {
        let (rows, complete) = self.catalog.cached_snapshot().await;
        let (thread_pins, preferences, active_queue_threads, stored_persistent_sides) = {
            let snap = self.store_read();
            (
                snap.0.thread_pins.clone(),
                snap.0.preferences.clone(),
                snap.0.active_queue_thread_ids(),
                snap.0.persistent_sides.clone(),
            )
        };
        let projection = self.projection.read().await;
        let mut side_ids = Vec::new();
        let mut side_parents = serde_json::Map::new();
        let mut unread_sides = Vec::new();
        let mut side_attention = std::collections::HashMap::<String, Value>::new();
        let mut seen_sides = std::collections::HashSet::<String>::new();
        for (id, side) in &stored_persistent_sides {
            if projection.is_deleted(id) || !seen_sides.insert(id.clone()) {
                continue;
            }
            side_ids.push(id.clone());
            side_parents.insert(id.clone(), json!(side.parent));
        }
        for (id, parent) in &projection.persistent_sides {
            if projection.is_deleted(id) || !seen_sides.insert(id.clone()) {
                continue;
            }
            side_ids.push(id.clone());
            side_parents.insert(id.clone(), json!(parent));
        }
        collect_ephemeral_sides_for_sidebar(
            &projection,
            &mut side_ids,
            &mut side_parents,
            &mut unread_sides,
            &mut side_attention,
            Some(&mut seen_sides),
        )?;
        let mut recent = Vec::new();
        for row in rows {
            let raw_id = row["id"].as_str().unwrap_or("");
            if raw_id.is_empty() || projection.is_deleted(raw_id) || seen_sides.contains(raw_id) {
                continue;
            }
            let Ok(mut thread) = normalize_thread(&row) else {
                continue;
            };
            thread["projectId"] = Value::Null;
            thread["pinned"] = json!(thread_pins.contains(raw_id));
            thread = projection.thread(raw_id, thread);
            thread["externalWriter"] = Value::Null;
            thread["hasActiveQueue"] = json!(active_queue_threads.contains(raw_id));
            if let Some(attention) = side_attention.get(raw_id) {
                thread["sideThreadAttention"] = attention.clone();
            }
            recent.push(thread);
        }
        drop(projection);
        let pins: Vec<_> = recent
            .iter()
            .filter(|t| t["pinned"] == true)
            .cloned()
            .collect();
        let preferences = if preferences.is_object() {
            preferences
        } else {
            json!({"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"})
        };
        Ok(json!({
            "ok": true,
            "nativeBridge": "harness",
            "complete": complete,
            "projects": [],
            "recent": recent,
            "pinnedThreads": pins,
            "pinnedThreadsComplete": complete,
            "nextCursor": null,
            "sideThreadIds": side_ids,
            "sideThreadParents": side_parents,
            "projectPreferencesWarning": Value::Null,
            "sideThreadsComplete": true,
            "sideThreadsError": Value::Null,
            "unreadSideThreads": unread_sides,
            "creationAvailable": true,
            "preferences": preferences,
        }))
    }

    pub(super) async fn sidebar_with_options(
        &self,
        include_occupancy: bool,
    ) -> anyhow::Result<Value> {
        // 会话与项目互不依赖；首屏只等最近一页，后续目录由服务后台补齐。
        let ((mut rows, complete), project_rows, native_pins, (desktop, project_warning)) = tokio::try_join!(
            self.catalog.snapshot(&self.runtime, &self.projection),
            self.list_all("project/list", json!({"limit":100})),
            self.native_pinned_threads(),
            async { Ok::<_, anyhow::Error>(self.sidebar_project_preferences().await) }
        )?;
        // 用户要求 App 添加的项目也进入目录；只合并明确保存的项目，不从会话 cwd 合成。
        let mut projects = self.merge_local_projects(desktop.merge(project_rows)).await;
        // 侧栏只需要置顶、排序与轻量活跃队列标识，不能复制整份消息队列、图片和历史回执。
        let (
            mut thread_pins,
            project_pins,
            project_pin_overrides,
            project_pin_revisions,
            preferences,
            active_queue_threads,
        ) = {
            // 先走无锁只读快照检查是否存在过期 desktop revision；绝大多数侧栏读取无需抢 store 写锁。
            let snap = self.store_read();
            let needs_retire = desktop.revision().is_some_and(|revision| {
                snap.0
                    .project_pin_desktop_revisions
                    .values()
                    .any(|previous| *previous != revision)
            });
            if needs_retire {
                drop(snap);
                let mut store = self.store.lock().await;
                if let Some(revision) = desktop.revision() {
                    let expired: Vec<_> = store
                        .data
                        .project_pin_desktop_revisions
                        .iter()
                        .filter(|(_, previous)| **previous != revision)
                        .map(|(id, _)| id.clone())
                        .collect();
                    if !expired.is_empty() {
                        // App 调整后永久退役旧覆盖，避免之后改回相同顺序时旧远程选择再次复活。
                        store.commit(|data| {
                            for id in expired {
                                data.project_pin_desktop_revisions.remove(&id);
                                data.project_pin_overrides.remove(&id);
                                data.project_pins.remove(&id);
                            }
                            Ok(())
                        })?;
                    }
                }
                (
                    store.data.thread_pins.clone(),
                    store.data.project_pins.clone(),
                    store.data.project_pin_overrides.clone(),
                    store.data.project_pin_desktop_revisions.clone(),
                    store.data.preferences.clone(),
                    store.data.active_queue_thread_ids(),
                )
            } else {
                (
                    snap.0.thread_pins.clone(),
                    snap.0.project_pins.clone(),
                    snap.0.project_pin_overrides.clone(),
                    snap.0.project_pin_desktop_revisions.clone(),
                    snap.0.preferences.clone(),
                    snap.0.active_queue_thread_ids(),
                )
            }
        };
        let pinned_threads_complete = native_pins.is_some() || complete;
        let native_pin_order = native_pins.as_ref().map(|pins| {
            pins.iter()
                .map(|row| row["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        });
        if let Some(pins) = native_pins {
            thread_pins = pins
                .iter()
                .map(|row| row["id"].as_str().unwrap().to_owned())
                .collect();
            // 置顶会话不受最近列表分页影响；合并时使用原生置顶读取的最新元数据，并按 ID 去重。
            rows.retain(|row| !thread_pins.contains(row["id"].as_str().unwrap_or("")));
            rows.extend(pins);
        }
        let owned = self.loaded.lock().await.clone();
        // 托盘后台未读角标等轻量侧栏读取跳过外部写入者探测，避免后台周期扫描进程句柄。
        let ownership = if include_occupancy {
            self.runtime
                .external_thread_writers(
                    rows.iter()
                        .filter_map(|row| row["id"].as_str().map(str::to_owned))
                        .collect(),
                    &owned,
                )
                .await
                .unwrap_or_default()
        } else {
            std::collections::HashMap::new()
        };
        let mut recent = Vec::new();
        let (persistent, persistent_errors) = self.persistent_sidebar_rows().await;
        // 用户要求三端会话列表统一显示已确认的后台任务终端图标：
        // 在持有 projection 锁之前批量核对当前活跃连接已加载的主会话与持久侧边运行中后台终端。
        let background_candidates: Vec<String> = rows
            .iter()
            .chain(persistent.iter())
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .collect();
        let background_tasks = self
            .sidebar_background_tasks(&background_candidates, &owned)
            .await;
        let projection = self.projection.read().await;
        let mut side_ids = Vec::new();
        let mut side_parents = serde_json::Map::new();
        let mut unread_sides = Vec::new();
        let mut side_attention = std::collections::HashMap::<String, Value>::new();
        for summary in persistent {
            let id = summary["id"].as_str().unwrap_or("");
            let parent = summary["parentThreadId"].as_str().unwrap_or("");
            side_ids.push(id.to_owned());
            side_parents.insert(id.to_owned(), json!(parent));
            let active = summary["priority"]["active"] == true;
            let waiting = summary["priority"]["attentionState"] == "waiting";
            let unread = summary["hasUnreadTurn"] == true && !active && !waiting;
            let has_background = background_tasks
                .get(id)
                .is_some_and(|items| !items.is_empty());
            if unread {
                unread_sides.push(json!({"id":id,"parentThreadId":parent}));
            }
            let flags = side_attention
                .entry(parent.to_owned())
                .or_insert_with(|| json!({"active":false,"waiting":false,"unread":false}));
            flags["active"] = json!(flags["active"] == true || active);
            flags["waiting"] = json!(flags["waiting"] == true || waiting);
            merge_side_waiting_kinds(flags, &summary, waiting);
            flags["unread"] = json!(flags["unread"] == true || unread);
            flags["error"] =
                json!(flags["error"] == true || summary["priority"]["attentionState"] == "error");
            flags["background"] = json!(flags["background"] == true || has_background);
            flags["activeQueue"] =
                json!(flags["activeQueue"] == true || active_queue_threads.contains(id));
        }
        collect_ephemeral_sides_for_sidebar(
            &projection,
            &mut side_ids,
            &mut side_parents,
            &mut unread_sides,
            &mut side_attention,
            None,
        )?;
        for row in rows {
            if projection.is_deleted(row["id"].as_str().unwrap_or("")) {
                continue;
            }
            let Ok(mut thread) = normalize_thread(&row) else {
                continue;
            };
            let project_index = assigned_index(&row, &projects);
            thread["projectId"] = project_index
                .map(|index| projects[index]["id"].clone())
                .unwrap_or(Value::Null);
            thread["pinned"] = json!(thread_pins.contains(thread["id"].as_str().unwrap_or("")));
            thread = projection.thread(thread["id"].as_str().unwrap_or(""), thread.clone());
            let thread_id = thread["id"].as_str().unwrap_or("").to_owned();
            // 仅后台已核对的外部写入者显示锁；核对失败为 null，不阻断整个目录，也不当作确认释放。
            thread["externalWriter"] = json!(ownership.get(thread_id.as_str()));
            thread["hasActiveQueue"] = json!(active_queue_threads.contains(thread_id.as_str()));
            if let Some(items) = background_tasks.get(thread_id.as_str()) {
                thread["backgroundTaskItems"] = json!(items);
            }
            if let Some(attention) = side_attention.get(thread_id.as_str()) {
                thread["sideThreadAttention"] = attention.clone();
            }
            if let Some(index) = project_index {
                let project = &mut projects[index];
                if let Some(entries) = project["threads"].as_array_mut() {
                    entries.push(thread.clone());
                }
                project["recencyAt"] = json!(
                    project["recencyAt"]
                        .as_u64()
                        .unwrap_or(0)
                        .max(thread["recencyAt"].as_u64().unwrap_or(0))
                );
            }
            recent.push(thread);
        }
        drop(projection);
        desktop.apply_order(
            &mut projects,
            &project_pins,
            &project_pin_overrides,
            &project_pin_revisions,
        );
        let mut pins: Vec<_> = recent
            .iter()
            .filter(|t| t["pinned"] == true)
            .cloned()
            .collect();
        if let Some(order) = native_pin_order {
            let positions: std::collections::HashMap<_, _> = order
                .iter()
                .enumerate()
                .map(|(index, id)| (id.as_str(), index))
                .collect();
            pins.sort_by_key(|thread| positions[thread["id"].as_str().unwrap()]);
        }
        let preferences = if preferences.is_object() {
            preferences
        } else {
            json!({"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"})
        };
        Ok(
            json!({"ok":true,"nativeBridge":"harness","complete":complete,"projects":projects,
            "recent":recent,"pinnedThreads":pins,"pinnedThreadsComplete":pinned_threads_complete,
            "nextCursor":null,"sideThreadIds":side_ids,"sideThreadParents":side_parents,"projectPreferencesWarning":project_warning,
            "sideThreadsComplete":persistent_errors.is_empty(),
            "sideThreadsError":if persistent_errors.is_empty() {Value::Null} else {json!(persistent_errors.join("；"))},
            "unreadSideThreads":unread_sides,"creationAvailable":true,"preferences":preferences}),
        )
    }

    pub(super) async fn workspace_context(&self, payload: &Value) -> anyhow::Result<Value> {
        if let Some(id) = payload["threadId"].as_str() {
            // 优先命中内存 projection（临时侧边会话 + 已同步的活跃主会话/子智能体），
            // 消除每次右键探测 /api/workspace/file-capabilities 或 open-in-targets 的跨进程 thread/read IPC 往返。
            if let Some(cached_cwd) = {
                let projection = self.projection.read().await;
                projection
                    .sides
                    .threads
                    .get(id)
                    .filter(|side| !side.closed)
                    .and_then(|side| side.metadata["cwd"].as_str())
                    .filter(|cwd| !cwd.is_empty())
                    .or_else(|| projection.cached_thread_cwd(id))
                    .map(str::to_owned)
            } {
                return Ok(json!({
                    "ok": true,
                    "hostId": "local",
                    "threadId": id,
                    "cwd": cached_cwd,
                    "backend": "codex",
                    "instanceId": "codex:local"
                }));
            }
            let response = self
                .runtime
                .read("thread/read", json!({"threadId":id,"includeTurns":false}))
                .await?;
            return Ok(json!({
                "ok": true,
                "hostId": "local",
                "threadId": id,
                "cwd": response["thread"]["cwd"],
                "backend": "codex",
                "instanceId": "codex:local"
            }));
        }
        let id = required(payload, "projectId")?;
        if let Some(context) = self.local_project_context(id).await {
            return Ok(context);
        }
        // App 已保存但尚未迁入引擎的项目也可读文件；写入前重新读记录，不使用展示缓存。
        let native = self.list_all("project/list", json!({"limit":100})).await?;
        // 原生项目可独立使用；App 文件损坏不能阻断已知原生项目的配置、文件或新建。
        // 只有解析 App 别名或 App 独有项目时，才要求重新读取有效的 App 项目记录。
        let desktop = if native.iter().any(|project| project["id"] == id) {
            super::projects::ProjectPreferences::default()
        } else {
            self.project_preferences().await?
        };
        let projects = desktop.merge(native);
        let project = projects
            .iter()
            .find(|project| super::projects::matches_project_id(project, id))
            .ok_or_else(|| error(404, "项目不存在"))?;
        let cwd = project["roots"]
            .as_array()
            .and_then(|roots| roots.first())
            .and_then(Value::as_str)
            .ok_or_else(|| error(404, "项目没有可用工作目录"))?;
        Ok(json!({"ok":true,"hostId":"local","projectId":project["id"],
            "serverProjectId":project["serverProjectId"],"cwd":cwd,
            "roots":project["roots"],"name":project["name"]}))
    }

    pub(super) async fn thread(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        if self.known_side(id).await {
            return self.side_detail(id).await;
        }
        let (activity_version, goal_version) = {
            let proj = self.projection.read().await;
            (proj.activity_version(id), proj.goal_version(id))
        };
        let response = match self
            .runtime
            .read("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await
        {
            Ok(response) => response,
            Err(failure) => return Err(self.subagent_read_error(id, failure).await),
        };
        if crate::codex_service::subagent_parent_id(&response["thread"]).is_some() {
            return self.subagent_detail(id, &response["thread"]).await;
        }
        let mut thread = normalize_session_response(&response)?;
        if let Some(settings) = self.store_read().0.settings.get(id) {
            for key in ["model", "reasoningEffort", "serviceTier"] {
                if thread[key].is_null() {
                    thread[key] = settings[key].clone();
                }
            }
        }
        // 只读独立引擎的目标与历史，读取不恢复会话或连接桌面。
        let (goal, latest) = tokio::try_join!(
            self.runtime.read("thread/goal/get", json!({"threadId":id})),
            self.latest_turn(id)
        )?;
        let resolved_goal = {
            let mut projection = self.projection.write().await;
            // 用户要求重装后恢复真实执行状态；旧 thread/started 快照不能覆盖本次原生 idle，
            // 压缩开始发生在旧连接时，从同一原生轮次补回条目，保留读取期间新事件的优先级。
            projection.reconcile_native_activity(
                id,
                &activity_version,
                &response["thread"],
                latest.as_ref(),
            );
            // 在同一把写锁内原子完成代次+修订号核对与回写，消除锁外二次加读锁 TOCTOU 竞态。
            let resolved_goal = projection.reconcile_native_goal(id, &goal_version, &goal["goal"]);
            if let Some(latest_id) = latest.as_ref().and_then(|t| t["id"].as_str()) {
                projection.remember_latest_turn_id(id, latest_id);
            }
            thread = projection.thread(id, thread);
            resolved_goal
        };
        thread["goal"] = resolved_goal;
        // 用户要求 Codex 任意历史轮次可编辑；逐条标记由 history 提供，不能再只暴露最后一条。
        thread["capabilities"]["messageEdit"] = json!(true);
        thread["capabilities"]["messageEditHistory"] = json!(true);
        // 用户要求临时侧边和只读子智能体不出现分支入口；只有此持久主会话路径发布能力。
        thread["capabilities"]["forkThread"] = json!(true);
        thread["forkedFrom"] = self
            .store_read()
            .0
            .fork_sources
            .get(id)
            .cloned()
            .unwrap_or(Value::Null);
        thread["editHistoryHead"] = super::message_edit::history_head(latest.as_ref());
        let message_edit_ready = latest.is_some() && self.message_edit_ready(id, &thread).await;
        thread["messageEditReady"] = json!(message_edit_ready);
        let normalized_latest = latest
            .as_ref()
            .map(|turn| crate::service_history::normalize_history_turn(turn.clone()));
        let has_unpersisted = {
            let proj = self.projection.read().await;
            proj.decorate_compaction(id, &mut thread);
            proj.has_unpersisted_latest_turn(id, normalized_latest.as_ref())
        };
        thread["editableMessage"] = Value::Null;
        // 对齐 history() 的 normalize_history_turn 归一化后构造轻量指纹；
        // 当存在尚未落盘的投影轮次（活跃计划/未落盘压缩记录）时置 null，由前端静默补拉历史确保一致；
        // 复用 executing_history_turn（包含 pending）判断 truncatable，避免非执行中超 40 条分页轮次误判失配。
        thread["historyFingerprint"] = if has_unpersisted {
            Value::Null
        } else {
            let truncatable = normalized_latest.as_ref().is_some_and(|turn| {
                !executing_history_turn(&turn["status"])
                    && turn["items"]
                        .as_array()
                        .is_some_and(|items| items.len() > HISTORY_ITEM_PAGE_LIMIT)
            });
            crate::service_history::build_history_fingerprint(
                None,
                normalized_latest.as_ref(),
                truncatable,
            )
        };
        if let Some(turn) = &latest {
            let turn_id = turn
                .get("id")
                .or_else(|| turn.get("turnId"))
                .cloned()
                .unwrap_or(Value::Null);
            let items = turn["items"].as_array().cloned().unwrap_or_default();
            if turn["status"] != "inProgress"
                && !items.iter().any(|i| i["type"] == "steeringUserMessage")
            {
                if let Some(message) = items.iter().find(|i| i["type"] == "userMessage") {
                    thread["editableMessage"] =
                        json!({"turnId":turn_id,"messageId":message["id"],"editable":true});
                }
            }
            if turn["status"] == "inProgress" {
                let requests = thread["requests"].as_array_mut();
                if let Some(requests) = requests {
                    for item in &items {
                        if let Some(request) = super::projection::async_question(id, &turn_id, item)
                        {
                            if !requests.iter().any(|r| r["id"] == request["id"]) {
                                requests.push(request);
                            }
                        }
                    }
                }
            }
        }
        {
            let store = self.store_read();
            if let Some(requests) = thread["requests"].as_array_mut() {
                requests.retain(|r| {
                    !store
                        .0
                        .answered_questions
                        .contains_key(&format!("{id}:{}", r["id"].as_str().unwrap_or("")))
                });
            }
        }
        let queue = self.queue(id).await;
        // 用户要求（2026-12-09）：兼容字段 editableMessage 与 messageEditReady 保持同口径，
        // 不再因存在普通/已暂停排队消息或排队编辑草稿而清零，仅在会话未就绪（含未确认发送/队列编辑事务）时置空。
        if !message_edit_ready {
            thread["editableMessage"] = Value::Null;
        }
        for key in [
            "queuedMessages",
            "queuedEdits",
            "queueEpoch",
            "queueRevision",
        ] {
            thread[key] = queue[key].clone();
        }
        thread["fastMode"] = json!(self.fast_preference(id).await);
        self.decorate_persistent_side(&response["thread"], &mut thread)
            .await;
        self.decorate_idle_release(id, &mut thread).await;
        let owned_generation = self.loaded.lock().await.get(id).cloned();
        // 详情接口与侧栏/关联列表保持同口径返回 backgroundTaskItems，避免持久侧边每 2 秒 reloadThread 抹除后台终端图标。
        if let Some(generation) = owned_generation.as_ref() {
            let owned_single =
                std::collections::HashMap::from([(id.to_owned(), generation.clone())]);
            let bg = self
                .sidebar_background_tasks(&[id.to_owned()], &owned_single)
                .await;
            if let Some(items) = bg.get(id) {
                thread["backgroundTaskItems"] = json!(items);
            }
        }
        let external_writer = self
            .runtime
            .external_thread_writer(id, owned_generation.as_deref())
            .await?;
        thread["externalWriter"] = json!(external_writer);
        if external_writer {
            // 用户要求外部占用时用提示替换编辑器；只读保护复用所有输入入口，草稿和队列不清理。
            thread["readOnly"] = json!(true);
            thread["readOnlyReason"] = json!("请先在那边关闭会话，才能在这里继续。");
        }
        Ok(json!({"ok":true,"thread":thread,"nativeBridge":"harness"}))
    }

    pub(super) async fn latest_turn(&self, id: &str) -> anyhow::Result<Option<Value>> {
        let history = self
            .runtime
            .read(
                "thread/turns/list",
                json!({"threadId":id,"limit":1,"itemsView":"full","sortDirection":"desc"}),
            )
            .await?;
        Ok(history["data"]
            .as_array()
            .and_then(|turns| turns.first())
            .cloned())
    }

    pub(super) async fn history(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        if self.known_side(id).await {
            return self.side_history(payload).await;
        }
        let identity = match self
            .runtime
            .read("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await
        {
            Ok(identity) => identity,
            Err(failure) => {
                return Err(self.subagent_read_error(id, failure).await);
            }
        };
        anyhow::ensure!(identity["thread"]["id"] == id, "会话历史身份不匹配");
        let subagent = crate::codex_service::subagent_parent_id(&identity["thread"]).is_some();
        let side = attached_parent_id(&identity["thread"]).is_some();
        if subagent {
            crate::codex_service::normalize_subagent_thread(&identity["thread"])?;
            if identity["thread"]["ephemeral"] == true {
                return self.ephemeral_subagent_history(id, payload).await;
            }
        } else {
            normalize_session_response(&identity)?;
        }
        let cursor = history_cursor(&payload["cursor"], "会话分页游标")?;
        if let Some(turn_id) = payload["turnId"].as_str() {
            // 用户要求服务模式可以实际翻页；网页用 itemCursor 表示消息游标，不能误读成轮次 cursor。
            let item_cursor = history_cursor(&payload["itemCursor"], "消息分页游标")?;
            let mut page = self
                .history_turn_items(id, turn_id, &payload["turnStatus"], item_cursor)
                .await?;
            if !subagent && !side {
                super::message_edit::decorate_items(turn_id, &mut page.items);
            }
            let history = json!({"ok":true,"scope":"items","threadId":id,"turnId":turn_id,"data":page.items,
                "itemOrder":"asc","itemDirection":"older","itemsPageComplete":true,
                "itemsComplete":page.next_cursor.is_none(),"itemsNextCursor":page.next_cursor,
                "newestSnapshotItemId":page.newest_snapshot_item_id,"pageLimit":HISTORY_ITEM_PAGE_LIMIT,"transcriptEvents":[]});
            let history = self.projection.read().await.history(id, history, false);
            let history = self
                .compaction_history_details(id, history, item_cursor.is_none())
                .await;
            return Ok(self
                .apply_goal_history_events(id, history, false, item_cursor.is_none(), subagent)
                .await);
        }
        let page = self
            .runtime
            .read(
                "thread/turns/list",
                json!({"threadId":id,"cursor":cursor,
            "limit":3,"itemsView":"notLoaded","sortDirection":"desc"}),
            )
            .await?;
        let mut turns = page["data"]
            .as_array()
            .ok_or_else(|| error(503, "会话历史分页返回无效"))?
            .clone();
        let next_cursor = history_cursor(&page["nextCursor"], "引擎会话分页游标")
            .map_err(|_| error(503, "引擎会话分页游标无效"))?;
        if cursor.is_some() && next_cursor == cursor {
            return Err(error(503, "会话历史分页游标未前进"));
        }
        let pagination = self
            .hydrate_history_turns(id, &mut turns, !subagent && !side)
            .await?;
        let history = json!({"ok":true,"scope":"turns","threadId":id,"data":turns,
            "nextCursor":next_cursor,"backwardsCursor":page["backwardsCursor"],
            "turnOrder":"desc","itemOrder":"asc","turnsPageComplete":true,
            "turnsComplete":next_cursor.is_none(),"itemsPaginationByTurnId":pagination,"transcriptEvents":[]});
        let history = self
            .projection
            .read()
            .await
            .history(id, history, cursor.is_none());
        let history = self.compaction_history_details(id, history, true).await;
        Ok(self
            .apply_goal_history_events(id, history, cursor.is_none(), true, subagent)
            .await)
    }

    /// 并发按需拉取窗口/页内各轮消息（复用既有 40 条分页 + 升序补首条可见上下文规则），
    /// 保留轮次和消息原有顺序，原地写入消息、归一化轮次并按需叠加编辑元数据，返回按 `turnId` 索引的分页映射。
    pub(super) async fn hydrate_history_turns(
        &self,
        thread_id: &str,
        turns: &mut [Value],
        decorate_message_edits: bool,
    ) -> anyhow::Result<serde_json::Map<String, Value>> {
        let item_reads = turns.iter().map(|turn| async move {
            let turn_id = required(turn, "id")?;
            self.history_turn_items(thread_id, turn_id, &turn["status"], None)
                .await
        });
        let loaded_items = futures_util::future::try_join_all(item_reads).await?;
        let mut pagination = serde_json::Map::new();
        for (turn, items) in turns.iter_mut().zip(loaded_items) {
            let turn_id = required(turn, "id")?.to_owned();
            pagination.insert(turn_id.clone(), items.pagination());
            items.apply_to(turn);
            *turn = crate::service_history::normalize_history_turn(turn.clone());
            if decorate_message_edits && let Some(arr) = turn["items"].as_array_mut() {
                super::message_edit::decorate_items(&turn_id, arr);
            }
        }
        Ok(pagination)
    }

    async fn history_items_page(
        &self,
        id: &str,
        turn_id: &str,
        cursor: Option<&str>,
        direction: &str,
    ) -> anyhow::Result<HistoryItems> {
        let page = self
            .runtime
            .read(
                "thread/items/list",
                json!({"threadId":id,"turnId":turn_id,"cursor":cursor,
                "limit":HISTORY_ITEM_PAGE_LIMIT,"sortDirection":direction}),
            )
            .await?;
        let entries = page["data"]
            .as_array()
            .ok_or_else(|| error(503, "会话消息分页返回无效"))?;
        history_cursor(&page["nextCursor"], "引擎消息分页游标")
            .map_err(|_| error(503, "引擎消息分页游标无效"))?;
        for entry in entries {
            let item = entry.get("item").unwrap_or(entry);
            if !item.is_object()
                || item["id"].as_str().is_none_or(str::is_empty)
                || entry.get("item").is_some()
                    && entry.get("turnId").is_some_and(|value| value != turn_id)
            {
                return Err(error(503, "会话消息内容或分页归属无效"));
            }
        }
        // 首屏、升序开头与单轮翻页共用新版包装解析，仍兼容旧版裸 item 数组。
        let (mut items, next_cursor) =
            crate::codex_service::normalize_history_items_page(&page, cursor)?;
        for (item, entry) in items.iter_mut().zip(entries.iter().rev()) {
            if entry.get("item").is_some() {
                for field in ["startedAtMs", "completedAtMs"] {
                    if item[field].is_null() && entry[field].is_number() {
                        item[field] = entry[field].clone();
                    }
                }
            }
        }
        if direction == "asc" {
            items.reverse();
        }
        let newest_snapshot_item_id = items
            .last()
            .and_then(|item| item["id"].as_str())
            .map(str::to_owned);
        Ok(HistoryItems {
            items,
            next_cursor,
            newest_snapshot_item_id,
        })
    }

    pub(super) async fn history_turn_items(
        &self,
        id: &str,
        turn_id: &str,
        status: &Value,
        cursor: Option<&str>,
    ) -> anyhow::Result<HistoryItems> {
        let mut page = self.history_items_page(id, turn_id, cursor, "desc").await?;
        if !executing_history_turn(status) {
            if cursor.is_none() && page.next_cursor.is_some() {
                let first = self.history_items_page(id, turn_id, None, "asc").await?;
                page.prepend_visible_context(first);
            }
            return Ok(page);
        }
        // 用户要求停止后“继续”的输入在重开时可见；执行中读完全部页，终态轮次仍按原方式懒加载。
        let newest_snapshot_item_id = page.newest_snapshot_item_id;
        let mut pages = vec![page.items];
        let mut next_cursor = page.next_cursor;
        let mut seen = HashSet::new();
        if let Some(cursor) = cursor {
            seen.insert(cursor.to_owned());
        }
        while let Some(cursor) = next_cursor {
            if !seen.insert(cursor.clone()) {
                return Err(error(503, "会话消息分页游标循环"));
            }
            page = self
                .history_items_page(id, turn_id, Some(&cursor), "desc")
                .await?;
            pages.push(page.items);
            next_cursor = page.next_cursor;
        }
        let mut loaded = HashSet::new();
        let items = pages
            .into_iter()
            .rev()
            .flatten()
            .filter(|item| loaded.insert(item["id"].as_str().unwrap_or("").to_owned()))
            .collect();
        Ok(HistoryItems {
            items,
            next_cursor: None,
            newest_snapshot_item_id,
        })
    }

    pub(super) async fn models(&self, payload: &Value) -> anyhow::Result<Value> {
        if payload["forceReload"] == true {
            self.runtime.invalidate_read("model/list").await;
            self.runtime.invalidate_read("config/read").await;
            self.runtime.invalidate_read("account/read").await;
            self.runtime
                .invalidate_read("configRequirements/read")
                .await;
        }
        let (model_rows, config) = tokio::try_join!(
            self.list_all("model/list", json!({"limit":100,"includeHidden":false})),
            self.runtime
                .read("config/read", json!({"cwd":null,"includeLayers":true}))
        )?;
        // 本地代理已解耦为纯协议网关，不再向 Codex 目录注入快速别名；直接保留空映射。
        let aliases = serde_json::Map::new();
        let models: Vec<_> = model_rows
            .iter()
            .filter_map(|row| super::fast::service_model(row, &aliases))
            .collect();
        let fast_availability = self
            .fast_availability(&config, payload["forceReload"] == true)
            .await;
        Ok(
            json!({"ok":true,"data":models,"ultraReasoningEnabled":models.iter().any(|m|
            m["supportedReasoningEfforts"].as_array().is_some_and(|efforts|
                efforts.iter().any(|e|e["reasoningEffort"]=="ultra"))),
            "fastModeAvailability":fast_availability,"fastModelAliases":aliases,
            "defaultModel":config["config"]["model"],
            "defaultReasoningEffort":config["config"]["model_reasoning_effort"]}),
        )
    }

    pub(super) async fn skills(&self, payload: &Value) -> anyhow::Result<Value> {
        let context = self.workspace_context(payload).await?;
        let cwd = required(&context, "cwd")?;
        let params = json!({"cwds":[cwd],"forceReload":payload["forceReload"]==true});
        let response = if payload["forceReload"] == true {
            self.runtime.invalidate_read("skills").await;
            self.runtime.request("skills/list", params, None).await?
        } else {
            self.runtime.read("skills/list", params).await?
        };
        let entry = response["data"]
            .as_array()
            .and_then(|entries| entries.iter().find(|e| e["cwd"] == cwd));
        Ok(
            json!({"ok":true,"cwd":cwd,"data":entry.map(|e|e["skills"].clone()).unwrap_or_else(||json!([])),
            "errors":entry.map(|e|e["errors"].clone()).unwrap_or_else(||json!([]))}),
        )
    }

    pub(super) async fn send_state(self: &Arc<Self>, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        let client = required(payload, "clientUserMessageId")?;
        if self.known_side(id).await {
            let mut projection = self.projection.write().await;
            let side = projection.sides.threads.get_mut(id).unwrap();
            let evidence = side
                .turns
                .iter()
                .find_map(|turn| find_turn_send_evidence(turn, id, client));
            if let Some((accepted, result)) = evidence {
                let naming_message = if accepted {
                    side.queue
                        .queues
                        .get(id)
                        .into_iter()
                        .flatten()
                        .find(|message| {
                            !message.compact
                                && message.payload["clientUserMessageId"] == client
                                && matches!(message.state.as_str(), "sending" | "unknown")
                        })
                        .cloned()
                } else {
                    None
                };
                if let Some(sent) = side.sent.get_mut(client) {
                    sent.1 = result.clone();
                }
                // 只以同一原生消息的明确终态证据移除待核对条目，不重放发送。
                if let Some(queue) = side.queue.queues.get_mut(id) {
                    let before = queue.len();
                    queue.retain(|message| message.payload["clientUserMessageId"] != client);
                    if queue.len() != before {
                        side.queue_revision += 1;
                        projection.side_changed(id);
                    }
                }
                if let Some(message) = naming_message
                    && let Some(controller) =
                        self.controller.get().and_then(std::sync::Weak::upgrade)
                {
                    controller.engines.conversation_naming().accepted(
                        "send",
                        &message.payload,
                        &result,
                        &message.device_id,
                    );
                }
                return Ok(result);
            }
            if let Some(message) = side
                .queue
                .queues
                .get(id)
                .into_iter()
                .flatten()
                .find(|message| {
                    message.payload["clientUserMessageId"] == client
                        && matches!(message.state.as_str(), "queued" | "paused" | "editing")
                })
            {
                let mut response = side.queue_snapshot();
                response["messageId"] = json!(&message.id);
                response["clientUserMessageId"] = json!(client);
                response["deliveryState"] = json!("queued");
                response["confirmed"] = json!(true);
                return Ok(response);
            }
            return Ok(side.sent.get(client).map(|(_, result)| result.clone()).unwrap_or_else(||
                json!({"ok":true,"confirmed":false,"deliveryState":"unknown","threadId":id,"clientUserMessageId":client})));
        }
        let key = sent_key(id, payload);
        let store_snap = self.store_read();
        if let Some(result) = store_snap.0.sent.get(&key).cloned() {
            return Ok(result);
        }
        let queued = store_snap
            .0
            .queues
            .get(id)
            .into_iter()
            .flatten()
            .find(|q| q.payload["clientUserMessageId"] == payload["clientUserMessageId"])
            .cloned();
        if let Some(message) = queued.as_ref().filter(|q| {
            matches!(
                q.state.as_str(),
                "sending" | "unknown" | "direct-sending" | "direct-unknown"
            )
        }) {
            // 断线后只用同一客户端消息 ID 的历史证据确认送达；找不到证据继续保留未知状态。
            if let Ok(history) = self
                .runtime
                .request(
                    "thread/turns/list",
                    json!({"threadId":id,"limit":10,"itemsView":"full","sortDirection":"desc"}),
                    None,
                )
                .await
            {
                for turn in history["data"].as_array().into_iter().flatten() {
                    if let Some((accepted, result)) = find_turn_send_evidence(turn, id, client) {
                        let harness = self.clone();
                        let id_owned = id.to_owned();
                        let result_owned = result.clone();
                        let message_owned = message.clone();
                        // Read-Over-WS 的 rpcCancel 可能在 store.commit 移除队列项后中断外层任务；
                        // 将落盘提交、queue_changed 广播与自动命名计数放入独立不可取消任务原子收尾。
                        return tokio::spawn(async move {
                            harness.store.lock().await.commit(|data| {
                                data.record_sent_and_remove_queued(
                                    &id_owned,
                                    &message_owned,
                                    result_owned.clone(),
                                );
                                Ok(())
                            })?;
                            harness.queue_changed(&id_owned).await;
                            // 同一待核对消息补到原生接收证据后才计数；被拒终态不计入自动命名。
                            if accepted
                                && !message_owned.compact
                                && let Some(controller) =
                                    harness.controller.get().and_then(std::sync::Weak::upgrade)
                            {
                                controller.engines.conversation_naming().accepted(
                                    "send",
                                    &message_owned.payload,
                                    &result_owned,
                                    &message_owned.device_id,
                                );
                            }
                            Ok::<Value, anyhow::Error>(result_owned)
                        })
                        .await
                        .context("Codex 待核对消息确认任务异常")?;
                    }
                }
            }
        }
        Ok(match queued {
            Some(message) if matches!(message.state.as_str(), "queued" | "editing" | "paused") => {
                json!({
                "ok":true,"confirmed":true,"deliveryState":"queued","threadId":id,
                "clientUserMessageId":payload["clientUserMessageId"],"messageId":message.id})
            }
            _ => json!({"ok":true,"confirmed":false,"deliveryState":"unknown","threadId":id,
                "clientUserMessageId":payload["clientUserMessageId"]}),
        })
    }

    pub(super) async fn queue_edit(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        let edit_id = required(payload, "editId")?;
        let snapshot = self.queue(id).await;
        let side_edit = self
            .projection
            .read()
            .await
            .sides
            .threads
            .get(id)
            .map(|side| side.queue.edits.get(edit_id).cloned());
        let edit = match side_edit {
            Some(edit) => edit,
            None => self.store_read().0.edits.get(edit_id).cloned(),
        };
        Ok(crate::queue_edit::build_queue_edit_state_view(
            snapshot,
            id,
            edit_id,
            edit.as_ref().map(|entry| entry.as_edit_ref(edit_id)),
            false,
        )?)
    }
}
