use std::collections::HashSet;
use std::sync::Arc;

use anyhow::Context;
use serde_json::{Value, json};

use super::projects::assigned_index;
use super::{CodexHarness, error, required, sent_key};
use crate::codex_service::{attached_parent_id, normalize_session_response, normalize_thread};

// 40 只限制一次引擎读取的条数；执行中的轮次必须读取全部分页，不能因此隐藏“继续”等开头输入。
const HISTORY_ITEM_PAGE_LIMIT: usize = 40;
#[cfg_attr(test, allow(dead_code))]
const CODEX_SIDEBAR_SEED_FILE: &str = "codex-sidebar-cache.json";
#[cfg_attr(test, allow(dead_code))]
const CODEX_SIDEBAR_SEED_MAX_ROWS: usize = 250;
const CODEX_SIDEBAR_SEED_MAX_BYTES: u64 = 8 * 1024 * 1024;

fn default_sidebar_preferences(preferences: Value) -> Value {
    if preferences.is_object() {
        preferences
    } else {
        json!({"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"})
    }
}

fn append_thread_to_project(projects: &mut [Value], project_index: usize, thread: &Value) {
    let project = &mut projects[project_index];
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

fn collect_stored_and_projected_sides(
    projection: &super::projection::Projection,
    stored_persistent_sides: &std::collections::BTreeMap<
        String,
        super::persistent_sides::PersistentSide,
    >,
    side_ids: &mut Vec<String>,
    side_parents: &mut serde_json::Map<String, Value>,
    seen_sides: &mut HashSet<String>,
) {
    for (id, side) in stored_persistent_sides {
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
}

struct SidebarSidesBundle {
    side_ids: Vec<String>,
    side_parents: serde_json::Map<String, Value>,
    unread_sides: Vec<Value>,
    side_attention: std::collections::HashMap<String, Value>,
    seen_sides: HashSet<String>,
}

fn collect_sidebar_sides_bundle(
    projection: &super::projection::Projection,
    stored_persistent_sides: &std::collections::BTreeMap<
        String,
        super::persistent_sides::PersistentSide,
    >,
) -> anyhow::Result<SidebarSidesBundle> {
    let mut side_ids = Vec::new();
    let mut side_parents = serde_json::Map::new();
    let mut unread_sides = Vec::new();
    let mut side_attention = std::collections::HashMap::<String, Value>::new();
    let mut seen_sides = HashSet::<String>::new();
    collect_stored_and_projected_sides(
        projection,
        stored_persistent_sides,
        &mut side_ids,
        &mut side_parents,
        &mut seen_sides,
    );
    collect_ephemeral_sides_for_sidebar(
        projection,
        &mut side_ids,
        &mut side_parents,
        &mut unread_sides,
        &mut side_attention,
        Some(&mut seen_sides),
    )?;
    Ok(SidebarSidesBundle {
        side_ids,
        side_parents,
        unread_sides,
        side_attention,
        seen_sides,
    })
}

struct SidebarThreadBuildContext<'a> {
    projection: &'a super::projection::Projection,
    projects: Option<&'a mut [Value]>,
    thread_pins: &'a std::collections::BTreeSet<String>,
    active_queue_threads: &'a HashSet<String>,
    side_attention: &'a std::collections::HashMap<String, Value>,
    seen_sides: Option<&'a HashSet<String>>,
    ownership: Option<&'a std::collections::HashMap<String, bool>>,
    background_tasks: Option<&'a std::collections::HashMap<String, Vec<Value>>>,
    check_pinned_section: bool,
}

fn collect_sidebar_recent_threads(
    rows: Vec<Value>,
    mut ctx: SidebarThreadBuildContext<'_>,
) -> Vec<Value> {
    let mut recent = Vec::new();
    for row in rows {
        let raw_id = row["id"].as_str().unwrap_or("");
        if let Some(seen) = ctx.seen_sides {
            if raw_id.is_empty() || ctx.projection.is_deleted(raw_id) || seen.contains(raw_id) {
                continue;
            }
        } else if ctx.projection.is_deleted(raw_id) {
            continue;
        }
        let Ok(mut thread) = normalize_thread(&row) else {
            continue;
        };
        let project_index = ctx
            .projects
            .as_deref()
            .and_then(|projects| assigned_index(&row, projects));
        if let Some(projects) = ctx.projects.as_deref() {
            thread["projectId"] = project_index
                .map(|index| projects[index]["id"].clone())
                .unwrap_or(Value::Null);
        } else {
            // 后台未读查询不扫描目录，保留原生明确提供的 ID 以排除已移除项目的会话。
            thread["projectId"] = row["projectId"].clone();
        }
        let pinned_by_section = ctx.check_pinned_section
            && row["section"]["id"].as_str() == Some("01984de2-8f74-7c91-a3b2-5c5e937cf318");
        thread["pinned"] = json!(ctx.thread_pins.contains(raw_id) || pinned_by_section);
        thread = ctx.projection.thread(raw_id, thread);
        let thread_id = thread["id"].as_str().unwrap_or(raw_id).to_owned();
        if let Some(ownership) = ctx.ownership {
            // 仅后台已核对的外部写入者显示锁；核对失败为 null，不阻断整个目录，也不当作确认释放。
            thread["externalWriter"] = json!(ownership.get(thread_id.as_str()));
        } else {
            thread["externalWriter"] = Value::Null;
        }
        thread["hasActiveQueue"] = json!(ctx.active_queue_threads.contains(thread_id.as_str()));
        if let Some(items) = ctx
            .background_tasks
            .and_then(|map| map.get(thread_id.as_str()))
        {
            thread["backgroundTaskItems"] = json!(items);
        }
        if let Some(attention) = ctx.side_attention.get(thread_id.as_str()) {
            thread["sideThreadAttention"] = attention.clone();
        }
        if let (Some(projects), Some(index)) = (ctx.projects.as_deref_mut(), project_index) {
            append_thread_to_project(projects, index, &thread);
        }
        recent.push(thread);
    }
    recent
}

#[cfg_attr(test, allow(dead_code))]
fn persist_codex_sidebar_seed(state_dir: &std::path::Path, rows: &[Value], project_rows: &[Value]) {
    let payload = json!({
        "rows": rows,
        "projectRows": project_rows,
    });
    let Ok(bytes) = serde_json::to_vec(&payload) else {
        return;
    };
    let target = state_dir.join(CODEX_SIDEBAR_SEED_FILE);
    let tmp = state_dir.join(format!("{CODEX_SIDEBAR_SEED_FILE}.tmp"));
    if std::fs::write(&tmp, &bytes).is_ok() {
        if std::fs::rename(&tmp, &target).is_err() {
            let _ = std::fs::write(&target, &bytes);
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

fn load_codex_sidebar_seed(state_dir: &std::path::Path) -> Option<(Vec<Value>, Vec<Value>)> {
    let path = state_dir.join(CODEX_SIDEBAR_SEED_FILE);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > CODEX_SIDEBAR_SEED_MAX_BYTES {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let rows = parsed["rows"].as_array()?.clone();
    let project_rows = parsed["projectRows"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if rows.is_empty() && project_rows.is_empty() {
        return None;
    }
    Some((rows, project_rows))
}

fn read_api_model_rows(path: &std::path::Path) -> anyhow::Result<Vec<Value>> {
    // API 设置最多 128 项（见 instance_settings_api::MAX_API_MODELS），每项含内嵌指令和能力，
    // 按每项 128 KiB 留出目录空间；只向会话返回模型字段，不传递指令或配置正文。
    const MAX_API_CATALOG_BYTES: usize = 128 * 128 * 1024;
    let catalog = crate::instance_settings::read_codex_catalog_file(path, MAX_API_CATALOG_BYTES)
        .context("无法读取当前实例的 API 模型目录")?;
    let entries = catalog["models"]
        .as_array()
        .context("API 模型目录格式无效")?;
    let mut rows = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry["visibility"] != "list" || entry["supported_in_api"] != true {
            continue;
        }
        let slug = entry["slug"]
            .as_str()
            .filter(|id| !id.is_empty())
            .context("API 模型缺少标识")?;
        let efforts: Vec<_> = entry["supported_reasoning_levels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|level| {
                let effort = level["effort"].as_str()?;
                Some(json!({"reasoningEffort":effort, "description":level["description"]}))
            })
            .collect();
        rows.push(json!({
            "id":slug, "model":slug, "displayName":entry["display_name"],
            "contextWindow":elves_core::relay_config::catalog_entry_context_window(entry),
            "defaultReasoningEffort":entry["default_reasoning_level"],
            "supportedReasoningEfforts":efforts
        }));
    }
    Ok(rows)
}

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
                // 用户要求重进会话仍看见首条输入及前序波次主干对话；但 phase == "commentary" 属于折叠活动组内部与前序工具耦合的过程旁白，
                // 不得单独剥离前序工具抽到 remoteHistoryContext，否则 >40 步轮次收尾或重开时会在「用时」摘要行上方裸露逃逸过程说明。
                !loaded.contains(item["id"].as_str().unwrap_or(""))
                    && (first_user.is_some_and(|first| *index <= first)
                        || item["type"] == "userMessage"
                        || (item["type"] == "steeringUserMessage"
                            && (item["status"] == "accepted"
                                || item["serverUserMessageId"].is_string()))
                        || (item["type"] == "agentMessage" && item["phase"] != "commentary"))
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

pub(super) fn executing_history_turn(status: &Value) -> bool {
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

/// 阶段 0.6-6：从持久 `sent` 回执为原生 `userMessage` 写入权威交给 CLI 的 `sentAtMs`，
/// 优先于 `normalize_history_turn` 按原生较晚的 `startedAtMs` 推导出的回退时间戳，保证刷新前后时间与用时一致。
fn attach_stored_sent_at_ms(
    thread_id: &str,
    sent: &std::collections::BTreeMap<String, Value>,
    items: &mut [Value],
) {
    for item in items {
        if item["type"] != "userMessage" {
            continue;
        }
        let Some(client_id) = super::steering::item_client_id(item) else {
            continue;
        };
        let key = format!("{thread_id}:{client_id}");
        if let Some(ts) = sent
            .get(&key)
            .and_then(|receipt| receipt["sentAtMs"].as_u64())
            .filter(|&v| v > 0)
        {
            crate::item_ref::ItemMut::new(item).set_sent_at_ms(ts);
        }
    }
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
}

impl CodexHarness {
    pub(crate) async fn folder_sidebar(&self, lightweight: bool) -> Value {
        let preferences = self.store_read().0.preferences.clone();
        // 未启用 Codex 时的后台角标仍只读内存，不因查询托盘未读重扫项目文件。
        let (projects, warning) = if lightweight {
            (Vec::new(), None)
        } else {
            let (saved, warning) = self.sidebar_project_preferences().await;
            (saved.merge(vec![]), warning)
        };
        json!({"ok":true,"nativeBridge":"harness","complete":true,"projects":projects,"recent":[],"pinnedThreads":[],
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
        let SidebarSidesBundle {
            side_ids,
            side_parents,
            unread_sides,
            side_attention,
            seen_sides,
        } = collect_sidebar_sides_bundle(&projection, &stored_persistent_sides)?;
        let recent = collect_sidebar_recent_threads(
            rows,
            SidebarThreadBuildContext {
                projection: &projection,
                projects: None,
                thread_pins: &thread_pins,
                active_queue_threads: &active_queue_threads,
                side_attention: &side_attention,
                seen_sides: Some(&seen_sides),
                ownership: None,
                background_tasks: None,
                check_pinned_section: false,
            },
        );
        drop(projection);
        let pins: Vec<_> = recent
            .iter()
            .filter(|t| t["pinned"] == true)
            .cloned()
            .collect();
        let preferences = default_sidebar_preferences(preferences);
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
        #[cfg(not(test))]
        let seed_project_rows = project_rows.clone();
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
        #[cfg(not(test))]
        {
            let seed_dir = self.state_dir.clone();
            let seed_rows: Vec<Value> = rows
                .iter()
                .take(CODEX_SIDEBAR_SEED_MAX_ROWS)
                .cloned()
                .collect();
            tokio::task::spawn_blocking(move || {
                persist_codex_sidebar_seed(&seed_dir, &seed_rows, &seed_project_rows);
            });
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
        let recent = collect_sidebar_recent_threads(
            rows,
            SidebarThreadBuildContext {
                projection: &projection,
                projects: Some(&mut projects),
                thread_pins: &thread_pins,
                active_queue_threads: &active_queue_threads,
                side_attention: &side_attention,
                seen_sides: None,
                ownership: Some(&ownership),
                background_tasks: Some(&background_tasks),
                check_pinned_section: false,
            },
        );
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
        let preferences = default_sidebar_preferences(preferences);
        Ok(
            json!({"ok":true,"nativeBridge":"harness","complete":complete,"projects":projects,
            "recent":recent,"pinnedThreads":pins,"pinnedThreadsComplete":pinned_threads_complete,
            "nextCursor":null,"sideThreadIds":side_ids,"sideThreadParents":side_parents,"projectPreferencesWarning":project_warning,
            "sideThreadsComplete":persistent_errors.is_empty(),
            "sideThreadsError":if persistent_errors.is_empty() {Value::Null} else {json!(persistent_errors.join("；"))},
            "unreadSideThreads":unread_sides,"creationAvailable":true,"preferences":preferences}),
        )
    }

    /// 冷启动 `codex app-server` 尚未完成握手与首轮 `thread/list` 前，
    /// 从本地落盘种子叠加当前 `Store` 与 `Projection` 即时返回已知会话列表（`complete: false`），消除首屏子进程启动阻塞。
    #[cfg_attr(test, allow(dead_code))]
    pub(super) async fn cold_start_cached_sidebar(&self) -> Option<Value> {
        let seed_dir = self.state_dir.clone();
        let (rows, project_rows) =
            tokio::task::spawn_blocking(move || load_codex_sidebar_seed(&seed_dir))
                .await
                .ok()
                .flatten()?;
        let (desktop, project_warning) = self.sidebar_project_preferences().await;
        let mut projects = self.merge_local_projects(desktop.merge(project_rows)).await;
        let (
            thread_pins,
            project_pins,
            project_pin_overrides,
            project_pin_revisions,
            preferences,
            active_queue_threads,
            stored_persistent_sides,
        ) = {
            let snap = self.store_read();
            (
                snap.0.thread_pins.clone(),
                snap.0.project_pins.clone(),
                snap.0.project_pin_overrides.clone(),
                snap.0.project_pin_desktop_revisions.clone(),
                snap.0.preferences.clone(),
                snap.0.active_queue_thread_ids(),
                snap.0.persistent_sides.clone(),
            )
        };
        let projection = self.projection.read().await;
        let SidebarSidesBundle {
            side_ids,
            side_parents,
            unread_sides,
            side_attention,
            seen_sides,
        } = collect_sidebar_sides_bundle(&projection, &stored_persistent_sides).ok()?;
        let recent = collect_sidebar_recent_threads(
            rows,
            SidebarThreadBuildContext {
                projection: &projection,
                projects: Some(&mut projects),
                thread_pins: &thread_pins,
                active_queue_threads: &active_queue_threads,
                side_attention: &side_attention,
                seen_sides: Some(&seen_sides),
                ownership: None,
                background_tasks: None,
                check_pinned_section: true,
            },
        );
        drop(projection);
        desktop.apply_order(
            &mut projects,
            &project_pins,
            &project_pin_overrides,
            &project_pin_revisions,
        );
        let pins: Vec<_> = recent
            .iter()
            .filter(|t| t["pinned"] == true)
            .cloned()
            .collect();
        let preferences = default_sidebar_preferences(preferences);
        Some(json!({
            "ok": true,
            "nativeBridge": "harness",
            "complete": false,
            "projects": projects,
            "recent": recent,
            "pinnedThreads": pins,
            "pinnedThreadsComplete": false,
            "nextCursor": null,
            "sideThreadIds": side_ids,
            "sideThreadParents": side_parents,
            "projectPreferencesWarning": project_warning,
            "sideThreadsComplete": false,
            "sideThreadsError": Value::Null,
            "unreadSideThreads": unread_sides,
            "creationAvailable": true,
            "preferences": preferences,
        }))
    }

    #[cfg_attr(test, allow(dead_code))]
    pub(super) fn spawn_cold_start_sidebar_warmup(self: &Arc<Self>) {
        use std::sync::atomic::Ordering;
        if self
            .cold_start_warming
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let service = self.clone();
        super::execution::spawn_service(self.audit.clone(), "cold-start-sidebar", async move {
            struct WarmupReset<'a>(&'a std::sync::atomic::AtomicBool);
            impl Drop for WarmupReset<'_> {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::Release);
                }
            }
            let _guard = WarmupReset(&service.cold_start_warming);
            if service.start().await.is_ok() && service.sidebar_with_options(true).await.is_ok() {
                service.projection.write().await.push(json!({
                    "method": "remote/sidebarChanged",
                    "params": {"reason": "codexColdStart"}
                }));
            }
        });
    }

    pub(crate) async fn workspace_context(&self, payload: &Value) -> anyhow::Result<Value> {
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
            let (response, _) = self.read_thread_identity_or_unmaterialized(id).await?;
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
        let native = if self.runtime.connection().await.is_ok() {
            self.list_all("project/list", json!({"limit":100})).await?
        } else {
            Vec::new()
        };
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

    /// 核对 `id` 是否仍在给定连接代次 `generation` 下由本服务加载且未被删除。
    async fn is_loaded_alive_in_generation(&self, id: &str, generation: &str) -> bool {
        let loaded_in_generation = self
            .loaded
            .lock()
            .await
            .get(id)
            .is_some_and(|loaded_gen| loaded_gen == generation);
        if !loaded_in_generation {
            return false;
        }
        let projection = self.projection.read().await;
        projection.generation == generation && !projection.is_deleted(id)
    }

    /// 仅当 `id` 属于当前存活连接在未物化保护窗内通过 `thread/start` 新建、尚未观察到 `thread/read` 成功、
    /// 仍在当前代次已加载且未被删除的非临时主会话时，返回 `(generation, thread/start 原始响应)` 供空 rollout 回退。
    /// `thread/fork`、侧边、子智能体及既有会话均不命中此条件，仍严格走原生读取与报错契约。
    async fn unmaterialized_newly_started_thread(&self, id: &str) -> Option<(String, Value)> {
        let (generation, initial_response) = self.runtime.newly_started_thread_snapshot(id).await?;
        let thread = &initial_response["thread"];
        if thread["id"].as_str() != Some(id)
            || thread["ephemeral"] == true
            || attached_parent_id(thread).is_some()
            || crate::codex_service::subagent_parent_id(thread).is_some()
        {
            return None;
        }
        if !self.is_loaded_alive_in_generation(id, &generation).await {
            return None;
        }
        Some((generation, initial_response))
    }

    /// 仅当 `id` 属于当前存活连接在未物化保护窗内通过 `thread/start` 新建、尚未观察到 `thread/turns/list`
    /// 成功的非临时主会话时返回 `true`，供首轮分页索引延迟落盘时安全回退（已物化后的后续异常绝不误回退）。
    async fn can_fallback_unmaterialized_turns(&self, id: &str) -> bool {
        let Some(generation) = self
            .runtime
            .newly_started_unmaterialized_turns_generation(id)
            .await
        else {
            return false;
        };
        self.is_loaded_alive_in_generation(id, &generation).await
    }

    async fn read_thread_identity_or_unmaterialized(
        &self,
        id: &str,
    ) -> anyhow::Result<(Value, Option<String>)> {
        if let Some((generation, initial_response)) =
            self.unmaterialized_newly_started_thread(id).await
        {
            match self
                .runtime
                .probe_read_in_generation(
                    &generation,
                    "thread/read",
                    json!({"threadId":id,"includeTurns":false}),
                )
                .await
            {
                Ok(Some(response)) => return Ok((response, None)),
                Ok(None) => {}
                Err(failure) if super::runtime::is_empty_rollout_metadata_failure(&failure) => {
                    return Ok((initial_response, Some(generation)));
                }
                Err(failure) => return Err(failure),
            }
        }
        let response = self
            .runtime
            .read("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await?;
        Ok((response, None))
    }

    async fn finish_turns_history(
        &self,
        id: &str,
        mut turns: Vec<Value>,
        next_cursor: Option<&str>,
        backwards_cursor: Value,
        pagination: serde_json::Map<String, Value>,
        latest_page: bool,
        subagent: bool,
    ) -> Value {
        let store_snap = self.store_read();
        for turn in &mut turns {
            if let Some(items) = turn["items"].as_array_mut() {
                attach_stored_sent_at_ms(id, &store_snap.0.sent, items);
            }
        }
        drop(store_snap);
        let history = json!({"ok":true,"scope":"turns","threadId":id,"data":turns,
            "nextCursor":next_cursor,"backwardsCursor":backwards_cursor,
            "turnOrder":"desc","itemOrder":"asc","turnsPageComplete":true,
            "turnsComplete":next_cursor.is_none(),"itemsPaginationByTurnId":pagination,"transcriptEvents":[]});
        let history = self
            .projection
            .read()
            .await
            .history(id, history, latest_page);
        let history = self.compaction_history_details(id, history, true).await;
        self.apply_goal_history_events(id, history, latest_page, true, subagent)
            .await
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
        let (response, unmaterialized_generation) =
            match self.read_thread_identity_or_unmaterialized(id).await {
                Ok(result) => result,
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
        // 新建主会话 rollout 尚未落盘（EmptyRolloutMetadata）时跳过会失败的 latest_turn 读盘；
        // 若 `thread/goal/get` 同样报空 rollout，保持 goal=None 不以假 null 覆盖内存已有活跃目标；
        // 若 rollout 刚写出但 SQLite 分页索引仍短暂未就绪，也在未物化保护窗内降级为未物化空尾轮并置空 historyFingerprint。
        let (goal, latest, unmaterialized) = if let Some(ref generation) = unmaterialized_generation
        {
            let goal = match self
                .runtime
                .probe_read_in_generation(generation, "thread/goal/get", json!({"threadId":id}))
                .await
            {
                Ok(Some(goal)) => Some(goal),
                Ok(None) => None,
                Err(failure) if super::runtime::is_empty_rollout_metadata_failure(&failure) => None,
                Err(failure) => return Err(failure),
            };
            (goal, None, true)
        } else {
            let (goal_res, latest_res) = tokio::join!(
                self.runtime.read("thread/goal/get", json!({"threadId":id})),
                self.latest_turn(id)
            );
            let goal = Some(goal_res?);
            match latest_res {
                Ok(latest) => (goal, latest, false),
                Err(failure)
                    if (super::runtime::is_empty_rollout_metadata_failure(&failure)
                        || super::runtime::is_list_turns_unsupported_failure(&failure))
                        && self.can_fallback_unmaterialized_turns(id).await =>
                {
                    (goal, None, true)
                }
                Err(failure) => return Err(failure),
            }
        };
        let resolved_goal = {
            let mut projection = self.projection.write().await;
            // 未物化回退使用的是 `turn/start` 之前的 `thread/start` 初始快照（status=idle、latest=None），
            // 不能拿它调用 reconcile_native_activity 覆写已进入执行态的首轮。
            if !unmaterialized {
                // 用户要求重装后恢复真实执行状态；旧 thread/started 快照不能覆盖本次原生 idle，
                // 压缩开始发生在旧连接时，从同一原生轮次补回条目，保留读取期间新事件的优先级。
                projection.reconcile_native_activity(
                    id,
                    &activity_version,
                    &response["thread"],
                    latest.as_ref(),
                );
            }
            // 在同一把写锁内原子完成代次+修订号核对与回写，消除锁外二次加读锁 TOCTOU 竞态；
            // 未物化期 `thread/goal/get` 暂不可读时只读保留 projection 现有目标，绝不以假 null 覆盖活跃目标。
            let resolved_goal = if let Some(goal) = goal.as_ref() {
                projection.reconcile_native_goal(id, &goal_version, &goal["goal"])
            } else {
                projection
                    .threads
                    .get(id)
                    .and_then(|snapshot| snapshot.get("goal"))
                    .cloned()
                    .unwrap_or(Value::Null)
            };
            if let Some(latest_id) = latest.as_ref().and_then(|t| t["id"].as_str()) {
                projection.remember_latest_turn_id(id, latest_id);
            }
            thread = projection.thread(id, thread);
            if unmaterialized
                && projection.active.contains_key(id)
                && matches!(
                    thread["status"]
                        .as_str()
                        .or_else(|| thread["status"]["type"].as_str()),
                    None | Some("idle" | "notLoaded" | "unknown")
                )
            {
                let active_status = json!({"type": "active"});
                thread["status"] = active_status.clone();
                if let Some(priority) = thread["priority"].as_object_mut() {
                    priority.insert("status".to_owned(), active_status);
                }
            }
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
        // 当存在尚未落盘的投影轮次（活跃计划/未落盘压缩记录）或新建未物化回退时置 null，
        // 确保后续切回或本轮完成后前端 skipInitialHistoryIfFresh 必重新拉取已落盘权威历史；
        // 复用 executing_history_turn（包含 pending）判断 truncatable，避免非执行中超 40 条分页轮次误判失配。
        thread["historyFingerprint"] = if unmaterialized || has_unpersisted {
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
        let (identity, unmaterialized_generation) =
            match self.read_thread_identity_or_unmaterialized(id).await {
                Ok(result) => result,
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
            let store_snap = self.store_read();
            attach_stored_sent_at_ms(id, &store_snap.0.sent, &mut page.items);
            drop(store_snap);
            let history = json!({"ok":true,"scope":"items","threadId":id,"turnId":turn_id,"data":page.items,
                "itemOrder":"asc","itemDirection":"older","itemsPageComplete":true,
                "itemsComplete":page.next_cursor.is_none(),"itemsNextCursor":page.next_cursor,
                "newestSnapshotItemId":page.newest_snapshot_item_id,"pageLimit":HISTORY_ITEM_PAGE_LIMIT,"transcriptEvents":[]});
            let history = self
                .projection
                .read()
                .await
                .history(id, history, item_cursor.is_none());
            let history = self
                .compaction_history_details(id, history, item_cursor.is_none())
                .await;
            return Ok(self
                .apply_goal_history_events(id, history, false, item_cursor.is_none(), subagent)
                .await);
        }
        if unmaterialized_generation.is_some() && cursor.is_none() && !subagent && !side {
            return Ok(self
                .finish_turns_history(
                    id,
                    Vec::new(),
                    None,
                    Value::Null,
                    serde_json::Map::new(),
                    true,
                    false,
                )
                .await);
        }
        let page = match self
            .runtime
            .read(
                "thread/turns/list",
                json!({"threadId":id,"cursor":cursor,
            "limit":3,"itemsView":"notLoaded","sortDirection":"desc"}),
            )
            .await
        {
            Ok(page) => page,
            Err(failure)
                if cursor.is_none()
                    && !subagent
                    && !side
                    && (super::runtime::is_empty_rollout_metadata_failure(&failure)
                        || super::runtime::is_list_turns_unsupported_failure(&failure))
                    && self.can_fallback_unmaterialized_turns(id).await =>
            {
                return Ok(self
                    .finish_turns_history(
                        id,
                        Vec::new(),
                        None,
                        Value::Null,
                        serde_json::Map::new(),
                        true,
                        false,
                    )
                    .await);
            }
            Err(failure) => return Err(failure),
        };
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
        Ok(self
            .finish_turns_history(
                id,
                turns,
                next_cursor,
                page["backwardsCursor"].clone(),
                pagination,
                cursor.is_none(),
                subagent,
            )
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

    pub(super) async fn current_model_rows(&self, config: &Value) -> anyhow::Result<Vec<Value>> {
        use elves_core::relay_config::INSTANCE_MODEL_CATALOG_FILENAME;

        // UI-014：运行中的 app-server 会保留启动时的 model/list。只有当前 API 配置
        // 明确引用本实例生成的目录时，设置、会话和新建默认值才共同以该文件为准。
        let effective = &config["config"];
        if let Some(path) = effective["model_catalog_json"].as_str()
            && effective["model_provider"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && !id.eq_ignore_ascii_case("openai"))
        {
            let home = self.codex_home_dir().await;
            let generated = home.join(INSTANCE_MODEL_CATALOG_FILENAME);
            if home.join(path) == generated {
                return tokio::task::spawn_blocking(move || read_api_model_rows(&generated))
                    .await?;
            }
        }
        self.list_all("model/list", json!({"limit":100,"includeHidden":false}))
            .await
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
        let config = self
            .runtime
            .read("config/read", json!({"cwd":null,"includeLayers":true}))
            .await?;
        let (model_rows, fast_availability) = tokio::join!(
            self.current_model_rows(&config),
            self.fast_availability(&config, payload["forceReload"] == true)
        );
        // 本地代理已解耦为纯协议网关，不再向 Codex 目录注入快速别名；直接保留空映射。
        let aliases = serde_json::Map::new();
        let models: Vec<_> = model_rows?
            .iter()
            .filter_map(|row| super::fast::service_model(row, &aliases))
            .collect();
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
            let evidence = super::steering::lookup_send_state_evidence(&side.turns, id, client);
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
                if let Some(turns) = history["data"].as_array()
                    && let Some((accepted, result)) =
                        super::steering::lookup_send_state_evidence(turns, id, client)
                {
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

#[cfg(test)]
mod pagination_context_tests {
    use super::*;

    #[test]
    fn prepend_visible_context_keeps_user_and_final_answer_but_omits_commentary() {
        let first = HistoryItems {
            items: vec![
                json!({"id": "u-1", "type": "userMessage", "text": "安装 skill"}),
                json!({"id": "rs-1", "type": "reasoning", "summary": ["思考"]}),
                json!({"id": "c-1", "type": "agentMessage", "phase": "commentary", "text": "我会先核对目录结构"}),
                json!({"id": "mcp-1", "type": "mcpToolCall", "tool": "run_batch", "status": "completed"}),
                json!({"id": "fa-1", "type": "agentMessage", "phase": "final_answer", "text": "第一波主回复"}),
                json!({"id": "u-steer-accepted", "type": "steeringUserMessage", "status": "accepted", "text": "继续核对"}),
                json!({"id": "u-steer-pending", "type": "steeringUserMessage", "status": "pending", "text": "未生效引导"}),
                json!({"id": "c-2", "type": "agentMessage", "phase": "commentary", "text": "正在解压"}),
                json!({"id": "tail-1", "type": "mcpToolCall", "tool": "run", "status": "completed"}),
            ],
            next_cursor: Some("asc-next".to_owned()),
            newest_snapshot_item_id: Some("tail-1".to_owned()),
        };
        let mut tail_page = HistoryItems {
            items: vec![
                json!({"id": "tail-1", "type": "mcpToolCall", "tool": "run", "status": "completed"}),
                json!({"id": "fa-2", "type": "agentMessage", "phase": "final_answer", "text": "已完成安装"}),
            ],
            next_cursor: Some("desc-older".to_owned()),
            newest_snapshot_item_id: Some("fa-2".to_owned()),
        };
        tail_page.prepend_visible_context(first);
        let ids: Vec<&str> = tail_page
            .items
            .iter()
            .filter_map(|it| it["id"].as_str())
            .collect();
        assert_eq!(
            ids,
            vec!["u-1", "fa-1", "u-steer-accepted", "tail-1", "fa-2"]
        );
        assert_eq!(tail_page.items[0]["remoteHistoryContext"], json!(true));
        assert_eq!(tail_page.items[1]["remoteHistoryContext"], json!(true));
        assert_eq!(tail_page.items[2]["remoteHistoryContext"], json!(true));
        assert!(tail_page.items[3].get("remoteHistoryContext").is_none());
    }
}
