use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

use super::{CodexHarness, error, required};
use crate::codex_service::{normalize_subagent_thread, normalize_thread, subagent_parent_id};
use crate::item_ref::{ThreadMut, ThreadRef};

// 只保留当前连接的少量子智能体元数据；正文通过只读接口读取，不在服务状态文件持久化临时会话。
const MAX_OBSERVED_CHILDREN: usize = 512;
const READ_CONCURRENCY: usize = 4;

// 用户要求（2026-11-29）降低关联会话补读开销：网页查看子智能体或侧边会话时每 2 秒补读一次
// （related.js，频率保留不变），原先每次都要发 5 个以上引擎请求，实测 90 分位 0.8 秒、最长 9.5 秒。
// 现在按主会话缓存子智能体汇总：同一连接代次内，投影没有再为该主会话发出 `remote/relatedThreadsChanged`
// （子智能体启动、结束、状态变化都会发出），且距上次重建不到 10 秒时直接返回缓存，执行时长按当前时间重算。
// 结果不完整（部分读取失败）时不缓存，下一次补读照常重试；侧边会话部分每次仍实时读取。
const RELATED_CACHE_TTL: Duration = crate::cache::RELATED_TTL;
// 缓存只服务正在查看的少量主会话；超过此数时先丢掉已过期的条目，仍超出就整体清空。
const MAX_RELATED_CACHE_ENTRIES: usize = crate::cache::RELATED_ENTRIES;

struct RelatedEntry {
    generation: String,
    version: u64,
    built: Instant,
    value: Value,
}

/// 关联子智能体汇总的服务端缓存，规则见 `RELATED_CACHE_TTL`。
#[derive(Default)]
pub(super) struct RelatedCache {
    entries: HashMap<String, RelatedEntry>,
    /// 同一主会话同一时间只重建一次；并发补读等这次重建完成后直接取用新结果。
    builds: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

impl RelatedCache {
    fn fresh(&self, root: &str, generation: &str, version: u64) -> Option<Value> {
        let entry = self.entries.get(root)?;
        (entry.generation == generation
            && entry.version == version
            && entry.built.elapsed() < RELATED_CACHE_TTL)
            .then(|| entry.value.clone())
    }

    fn build_lock(&mut self, root: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.builds.entry(root.to_owned()).or_default().clone()
    }

    fn store(&mut self, root: &str, generation: String, version: u64, value: Value) {
        if self.entries.len() >= MAX_RELATED_CACHE_ENTRIES && !self.entries.contains_key(root) {
            self.entries
                .retain(|_, entry| entry.built.elapsed() < RELATED_CACHE_TTL);
            if self.entries.len() >= MAX_RELATED_CACHE_ENTRIES {
                self.entries.clear();
            }
            self.builds
                .retain(|id, lock| self.entries.contains_key(id) || Arc::strong_count(lock) > 1);
        }
        self.entries.insert(
            root.to_owned(),
            RelatedEntry {
                generation,
                version,
                built: Instant::now(),
                value,
            },
        );
    }

    /// 测试向隔离引擎注入状态时不经事件通知，注入后清空，下一次读取按新状态重建。
    #[cfg(test)]
    pub(super) fn clear(&mut self) {
        self.entries.clear();
    }
}

/// 缓存的汇总按当前时间重算执行时长，与重新读取时的口径一致。
fn refresh_elapsed(value: &mut Value, now_ms: u64) {
    for key in ["subagents", "completedSubagents"] {
        for item in value[key].as_array_mut().into_iter().flatten() {
            if let Some(started) = item["startedAtMs"].as_u64() {
                item["elapsedMs"] = json!(now_ms.saturating_sub(started));
            }
        }
    }
}

pub(super) fn missing_thread_read(failure: &anyhow::Error) -> bool {
    failure
        .downcast_ref::<super::super::ApiError>()
        .is_some_and(|error| {
            error.status_code() == 409
                && super::is_missing_or_unloaded_thread_message(&error.message)
        })
}

#[derive(Default)]
pub(super) struct SubagentState {
    pub threads: HashMap<String, Value>,
    pub candidates: HashMap<String, HashSet<String>>,
    /// 同连接代次内已确认不属于子智能体的线程 ID（如其他无关主会话），避免每次切会话都对 thread/loaded/list 重复扇出 thread/read。
    pub non_subagents: HashSet<String>,
}

pub(super) fn candidate_ids(item: &Value) -> HashSet<String> {
    let kind = item["type"]
        .as_str()
        .unwrap_or("")
        .replace('_', "")
        .to_lowercase();
    if !matches!(
        kind.as_str(),
        "subagentactivity" | "collabagenttoolcall" | "multiagentaction"
    ) {
        return HashSet::new();
    }
    let mut ids = HashSet::new();
    for key in ["agentThreadId", "agent_thread_id"] {
        if let Some(id) = item[key].as_str() {
            ids.insert(id.to_owned());
        }
    }
    for key in ["receiverThreadIds", "receiver_thread_ids"] {
        for id in item[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            ids.insert(id.to_owned());
        }
    }
    for row in item["receiverThreads"].as_array().into_iter().flatten() {
        if let Some(id) = row["threadId"].as_str() {
            ids.insert(id.to_owned());
        }
    }
    for key in ["agentsStates", "agents_states"] {
        ids.extend(
            item[key]
                .as_object()
                .into_iter()
                .flat_map(|states| states.keys())
                .cloned(),
        );
    }
    ids.retain(|id| !id.is_empty() && id.len() <= 120);
    ids
}

impl SubagentState {
    pub fn remember(&mut self, raw: &Value) {
        if normalize_subagent_thread(raw).is_err() {
            return;
        }
        let id = raw["id"].as_str().unwrap();
        if self.threads.len() >= MAX_OBSERVED_CHILDREN && !self.threads.contains_key(id) {
            if let Some(oldest) = self.threads.keys().next().cloned() {
                self.threads.remove(&oldest);
            }
        }
        let entry = self
            .threads
            .entry(id.to_owned())
            .or_insert_with(|| json!({}));
        ThreadMut::new(entry).set_unavailable(ThreadRef::new(raw).is_unavailable());
        for key in [
            "id",
            "cwd",
            "name",
            "title",
            "source",
            "threadSource",
            "parentThreadId",
            "ephemeral",
            "agentNickname",
            "agentRole",
            "status",
            "createdAt",
            "updatedAt",
            "model",
            "reasoningEffort",
        ] {
            if let Some(value) = raw.get(key) {
                entry[key] = value.clone();
            }
        }
        if let Some(value) = ThreadRef::new(raw).latest_turn_raw() {
            ThreadMut::new(entry).set_latest_turn(value.clone());
        }
    }

    pub fn ancestors(&self, id: &str) -> Vec<String> {
        let mut seen = HashSet::from([id.to_owned()]);
        let mut result = Vec::new();
        let mut current = id;
        while let Some(parent) = self.threads.get(current).and_then(subagent_parent_id) {
            if !seen.insert(parent.to_owned()) {
                break;
            }
            result.push(parent.to_owned());
            current = parent;
        }
        result
    }

    pub fn observe(&mut self, frame: &Value) -> (bool, Vec<String>) {
        let method = frame["method"].as_str().unwrap_or("");
        let id = frame["params"]["threadId"]
            .as_str()
            .or_else(|| frame["params"]["thread"]["id"].as_str())
            .unwrap_or("");
        if method == "thread/started" {
            self.remember(&frame["params"]["thread"]);
        }
        let mut changed = Vec::new();
        let candidates = candidate_ids(&frame["params"]["item"]);
        if !id.is_empty() && !candidates.is_empty() {
            if self.candidates.len() < MAX_OBSERVED_CHILDREN || self.candidates.contains_key(id) {
                let remembered = self.candidates.entry(id.to_owned()).or_default();
                for candidate in candidates {
                    if remembered.len() >= MAX_OBSERVED_CHILDREN {
                        break;
                    }
                    remembered.insert(candidate);
                }
            }
            changed.push(id.to_owned());
        }
        let Some(thread) = self.threads.get_mut(id) else {
            return (false, changed);
        };
        match method {
            "thread/closed" | "thread/unloaded" => {
                ThreadMut::new(thread).set_unavailable(true);
                thread["status"] = json!({"type":"notLoaded"});
            }
            "thread/status/changed" => thread["status"] = frame["params"]["status"].clone(),
            "turn/started" | "turn/completed" => {
                let turn = &frame["params"]["turn"];
                ThreadMut::new(thread)
                    .set_latest_turn(json!({"id":turn["id"],"status":turn["status"],
                    "turnStartedAtMs":turn["turnStartedAtMs"],"startedAt":turn["startedAt"]}));
            }
            "thread/settings/updated" => {
                let settings = frame["params"]
                    .get("threadSettings")
                    .unwrap_or(&frame["params"]);
                for key in ["model", "reasoningEffort"] {
                    if let Some(value) = settings.get(key) {
                        thread[key] = value.clone();
                    }
                }
            }
            _ => {}
        }
        // 文本 delta 直接刷新只读正文；只有状态或轮次变化才刷新父列表，避免每个输出片段都触发目录补读。
        if matches!(
            method,
            "thread/started"
                | "thread/closed"
                | "thread/unloaded"
                | "thread/status/changed"
                | "turn/started"
                | "turn/completed"
                | "thread/settings/updated"
        ) {
            changed.extend(self.ancestors(id));
        }
        (true, changed)
    }
}

fn belongs_to(root: &str, id: &str, rows: &HashMap<String, Value>) -> bool {
    let mut seen = HashSet::from([id]);
    let mut current = id;
    while let Some(parent) = rows.get(current).and_then(subagent_parent_id) {
        if parent == root {
            return true;
        }
        if !seen.insert(parent) {
            return false;
        }
        current = parent;
    }
    false
}

impl CodexHarness {
    async fn read_subagent_candidate(&self, id: &str) -> anyhow::Result<Value> {
        let response = self
            .runtime
            .read("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await?;
        anyhow::ensure!(response["thread"]["id"] == id, "子智能体读取身份不匹配");
        Ok(response["thread"].clone())
    }
    pub(super) async fn known_subagent(&self, id: &str) -> Option<Value> {
        self.projection
            .read()
            .await
            .subagents
            .threads
            .get(id)
            .cloned()
    }

    pub(super) async fn subagent_read_error(
        &self,
        id: &str,
        failure: anyhow::Error,
    ) -> anyhow::Error {
        if missing_thread_read(&failure)
            && self
                .known_subagent(id)
                .await
                .is_some_and(|raw| raw["ephemeral"] == true)
        {
            error(410, "临时子智能体已不可读取，请返回主会话；不会重新启动它")
        } else {
            failure
        }
    }

    pub(super) async fn subagent_detail(&self, id: &str, raw: &Value) -> anyhow::Result<Value> {
        anyhow::ensure!(raw["id"] == id, "子智能体身份不匹配");
        let metadata = raw.clone();
        self.projection.write().await.subagents.remember(&metadata);
        let mut thread = normalize_subagent_thread(&metadata)?;
        thread["nativeBridge"] = json!("harness");
        thread["goal"] = Value::Null;
        Ok(json!({"ok":true,"thread":thread,"nativeBridge":"harness"}))
    }

    pub(super) async fn ephemeral_subagent_history(
        &self,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        // 临时子会话只读取当前快照；不会为查看内容 resume、接管或重新启动已结束的子智能体。
        if !payload["cursor"].is_null() || !payload["itemCursor"].is_null() {
            return Err(error(400, "临时子智能体使用当前完整快照，请刷新后读取"));
        }
        let response = match self
            .runtime
            .read("thread/read", json!({"threadId":id,"includeTurns":true}))
            .await
        {
            Ok(response) => response,
            Err(failure) if missing_thread_read(&failure) => {
                return Err(error(
                    410,
                    "临时子智能体已不可读取，请返回主会话；不会重新启动它",
                ));
            }
            Err(failure) => {
                // 当前引擎可能禁止临时会话 includeTurns；能力不足或短暂断连不是会话失效，不能误返回 410。
                if failure
                    .downcast_ref::<super::super::ApiError>()
                    .is_some_and(|api| {
                        api.status_code() == 409
                            && (api.error_kind()
                                == elves_protocol_types::ElvesErrorKind::EphemeralIncludeTurnsUnsupported
                                || elves_protocol_types::classify_codex_rpc_error(
                                    None,
                                    Some(api.status_code()),
                                    &api.message,
                                ) == elves_protocol_types::ElvesErrorKind::EphemeralIncludeTurnsUnsupported)
                    })
                {
                    return Err(error(
                        503,
                        "当前独立引擎未提供该临时子智能体的内容快照，无法读取",
                    ));
                }
                return Err(failure);
            }
        };
        let raw = &response["thread"];
        anyhow::ensure!(raw["id"] == id, "临时子智能体快照身份不匹配");
        normalize_subagent_thread(raw)?;
        let mut turns = raw["turns"]
            .as_array()
            .ok_or_else(|| error(503, "临时子智能体尚无可读取的历史快照"))?
            .clone();
        let mut pagination = serde_json::Map::new();
        for turn in &mut turns {
            let turn_id = required(turn, "id")?.to_owned();
            if turn["itemsView"] == "notLoaded" || turn["itemsComplete"] == false {
                return Err(error(503, "临时子智能体快照内容尚未完整"));
            }
            let items = turn["items"]
                .as_array()
                .ok_or_else(|| error(503, "临时子智能体快照内容无效"))?;
            let reversed: Vec<_> = items.iter().rev().cloned().collect();
            let (items, _) = crate::codex_service::normalize_history_items_page(
                &json!({"data":reversed,"nextCursor":null}),
                None,
            )?;
            turn["items"] = json!(items);
            turn["itemsView"] = json!("full");
            turn["itemsComplete"] = json!(true);
            turn["itemsPageComplete"] = json!(true);
            turn["itemsNextCursor"] = Value::Null;
            pagination.insert(
                turn_id,
                json!({"complete":true,"pageComplete":true,
                "hasMore":false,"nextCursor":null,"direction":"older","order":"asc"}),
            );
        }
        if let Some(turn_id) = payload["turnId"].as_str() {
            let turn = turns
                .iter()
                .find(|turn| turn["id"] == turn_id)
                .ok_or_else(|| error(404, "子智能体轮次已不可读取"))?;
            return Ok(
                json!({"ok":true,"scope":"items","threadId":id,"turnId":turn_id,
                "data":turn["items"],"itemsComplete":true,"itemsPageComplete":true,
                "itemsNextCursor":null,"itemOrder":"asc","itemDirection":"older","transcriptEvents":[]}),
            );
        }
        turns.reverse();
        let history = json!({"ok":true,"scope":"turns","threadId":id,"data":turns,"nextCursor":null,
            "turnOrder":"desc","itemOrder":"asc","turnsComplete":true,"turnsPageComplete":true,
            "itemsPaginationByTurnId":pagination,"transcriptEvents":[],"nativeBridge":"harness"});
        Ok(self.projection.read().await.history(id, history, true))
    }

    async fn subagent_list_pages(
        &self,
        method: &str,
        mut params: Value,
    ) -> anyhow::Result<Vec<Value>> {
        let mut rows = Vec::new();
        let mut seen = HashSet::new();
        loop {
            let page = self.runtime.read(method, params.clone()).await?;
            rows.extend(
                page["data"]
                    .as_array()
                    .context("子智能体列表返回无效")?
                    .iter()
                    .cloned(),
            );
            let Some(cursor) = super::reads::next_page_cursor(
                &page,
                &mut seen,
                "子智能体分页游标循环",
                "子智能体分页游标无效",
            )?
            else {
                return Ok(rows);
            };
            params["cursor"] = json!(cursor);
        }
    }

    /// 子智能体状态只需要最近一轮的状态和开始时间：按 `itemsView: notLoaded` 读取，不拉取条目正文。
    /// 协议保证该读法仍返回轮次的 id、status、startedAt、completedAt。
    async fn latest_turn_meta(&self, id: &str) -> anyhow::Result<Option<Value>> {
        let page = self
            .runtime
            .read(
                "thread/turns/list",
                json!({"threadId":id,"limit":1,"itemsView":"notLoaded","sortDirection":"desc"}),
            )
            .await?;
        Ok(page["data"]
            .as_array()
            .and_then(|turns| turns.first())
            .cloned())
    }

    async fn cached_related_subagents(&self, root: &str) -> Option<Value> {
        let (generation, version) = {
            let projection = self.projection.read().await;
            (
                projection.generation.clone(),
                projection.related_version(root),
            )
        };
        let mut value = self
            .related_cache
            .lock()
            .await
            .fresh(root, &generation, version)?;
        crate::cache::hit(crate::cache::Kind::Related);
        refresh_elapsed(&mut value, elves_core::now_ms());
        Some(value)
    }

    pub(super) async fn related_subagents(&self, payload: &Value) -> anyhow::Result<Value> {
        let root = required(payload, "threadId")?;
        if let Some(value) = self.cached_related_subagents(root).await {
            return Ok(value);
        }
        let build = self.related_cache.lock().await.build_lock(root);
        let _building = build.lock().await;
        if let Some(value) = self.cached_related_subagents(root).await {
            return Ok(value);
        }
        // 版本在重建开始前取：重建期间若有新的关联事件，存下的结果版本已落后，下一次读取会再重建。
        let (generation, version) = {
            let projection = self.projection.read().await;
            (
                projection.generation.clone(),
                projection.related_version(root),
            )
        };
        crate::cache::load(crate::cache::Kind::Related);
        let value = self
            .build_related_subagents(root)
            .await
            .inspect_err(|_| crate::cache::failed(crate::cache::Kind::Related))?;
        if value["subagentsComplete"] == true {
            self.related_cache
                .lock()
                .await
                .store(root, generation, version, value.clone());
        }
        Ok(value)
    }

    async fn build_related_subagents(&self, root: &str) -> anyhow::Result<Value> {
        let generation = self.runtime.connection().await?.generation.clone();
        let root_read = self
            .runtime
            .read("thread/read", json!({"threadId":root,"includeTurns":false}))
            .await?;
        let parent = &root_read["thread"];
        anyhow::ensure!(parent["id"] == root, "父会话读取身份不匹配");
        normalize_thread(parent).or_else(|_| normalize_subagent_thread(parent))?;
        let source_kinds = json!([
            "cli",
            "vscode",
            "exec",
            "appServer",
            "subAgent",
            "subAgentReview",
            "subAgentCompact",
            "subAgentThreadSpawn",
            "subAgentOther",
            "unknown"
        ]);
        let mut rows = HashMap::new();
        let mut expected = HashSet::new();
        let mut complete = true;
        // 用户要求完整父子关系：读取所有后代及归档页；临时子智能体从同一引擎的已加载目录与事件补齐。
        for archived in [false, true] {
            let page = self
                .subagent_list_pages(
                    "thread/list",
                    json!({
                        "ancestorThreadId":root,"sourceKinds":source_kinds,"modelProviders":[],
                        "archived":archived,"limit":100,"cursor":null,"useStateDbOnly":true
                    }),
                )
                .await?;
            for row in page {
                if normalize_subagent_thread(&row).is_ok() {
                    let id = required(&row, "id")?.to_owned();
                    expected.insert(id.clone());
                    rows.insert(id, row);
                } else {
                    complete = false;
                }
            }
        }
        let (mut candidates, known_non_subagents) = {
            let projection = self.projection.read().await;
            for (id, row) in &projection.subagents.threads {
                if !rows.contains_key(id) {
                    rows.insert(id.clone(), row.clone());
                }
            }
            let mut non_subagents = projection.subagents.non_subagents.clone();
            non_subagents.extend(projection.sides.threads.keys().cloned());
            non_subagents.extend(projection.persistent_sides.keys().cloned());
            (
                projection
                    .subagents
                    .candidates
                    .get(root)
                    .cloned()
                    .unwrap_or_default(),
                non_subagents,
            )
        };
        match self
            .subagent_list_pages("thread/loaded/list", json!({"limit":100,"cursor":null}))
            .await
        {
            Ok(ids) => {
                for id in ids {
                    let loaded_id = id.as_str().context("已加载子会话 ID 无效")?;
                    if !known_non_subagents.contains(loaded_id) {
                        candidates.insert(loaded_id.to_owned());
                    }
                }
            }
            Err(_) => complete = false,
        }
        // 主会话已持久化的最近活动可能包含子智能体 ID；读取不会 resume 或争抢执行归属。
        if let Ok(Some(turn)) = self.latest_turn(root).await {
            for item in turn["items"].as_array().into_iter().flatten() {
                candidates.extend(candidate_ids(item));
            }
        }
        candidates.remove(root);
        for id in rows.keys() {
            candidates.insert(id.clone());
        }
        let reads = stream::iter(candidates)
            .map(|id| async move {
                let result = self.read_subagent_candidate(&id).await;
                (id, result)
            })
            .buffer_unordered(READ_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        let mut newly_non_subagents = Vec::new();
        for (id, result) in reads {
            match result {
                Ok(result) if result["id"] == id => {
                    if normalize_subagent_thread(&result).is_ok() {
                        let mut fresh = result;
                        if ThreadRef::new(&fresh).latest_turn().is_none()
                            && let Some(latest) = rows
                                .get(&id)
                                .and_then(|row| ThreadRef::new(row).latest_turn_raw())
                        {
                            ThreadMut::new(&mut fresh).set_latest_turn(latest.clone());
                        }
                        rows.insert(id, fresh);
                    } else {
                        rows.remove(&id);
                        newly_non_subagents.push(id);
                    }
                }
                _ => {
                    if let Some(row) = rows.get_mut(&id) {
                        ThreadMut::new(row).set_unavailable(true);
                    }
                    complete = false;
                }
            }
        }
        // 缺失中间父节点时逐层只读核实；不以工具调用里的 ID 直接建立父子归属。
        for _ in 0..64 {
            let missing: HashSet<_> = rows
                .values()
                .filter_map(subagent_parent_id)
                .filter(|parent| *parent != root && !rows.contains_key(*parent))
                .map(str::to_owned)
                .collect();
            if missing.is_empty() {
                break;
            }
            let mut added = false;
            for id in missing {
                if let Ok(read) = self.read_subagent_candidate(&id).await {
                    if normalize_subagent_thread(&read).is_ok() {
                        rows.insert(id, read);
                        added = true;
                    }
                }
            }
            if !added {
                break;
            }
        }
        let confirmed: Vec<_> = rows
            .iter()
            .filter(|(id, _)| belongs_to(root, id, &rows))
            .map(|(_, row)| row.clone())
            .collect();
        complete &= expected
            .iter()
            .all(|id| confirmed.iter().any(|row| row["id"] == *id));
        let summaries = stream::iter(confirmed).map(|raw| async move {
            let id = required(&raw, "id")?;
            let latest = self.latest_turn_meta(id).await;
            let turn = latest
                .as_ref()
                .ok()
                .and_then(Option::as_ref)
                .or_else(|| ThreadRef::new(&raw).latest_turn_raw())
                .unwrap_or(&Value::Null);
            let status = raw["status"].as_str().or_else(|| raw["status"]["type"].as_str()).unwrap_or("");
            let waiting = status == "waiting"
                || crate::service_history::status_has_waiting_active_flags(&raw["status"]);
            let terminal = matches!(turn["status"].as_str(), Some("completed" | "failed" | "interrupted" | "cancelled" | "canceled"));
            let state = if ThreadRef::new(&raw).is_unavailable() && !terminal { "unknown" }
                else if waiting { "waiting" } else if status == "active" || turn["status"] == "inProgress" { "active" }
                else if terminal { "done" } else { "unknown" };
            let normalized = normalize_subagent_thread(&raw)?;
            let started = crate::service_history::timestamp_ms(&turn["turnStartedAtMs"])
                .or_else(|| crate::service_history::timestamp_ms(&turn["startedAt"]));
            let completed = crate::service_history::timestamp_ms(&turn["completedAtMs"])
                .or_else(|| crate::service_history::timestamp_ms(&turn["completedAt"]));
            let updated = [
                crate::service_history::timestamp_ms(&turn["updatedAtMs"]),
                crate::service_history::timestamp_ms(&turn["updatedAt"]),
                completed,
                started,
                crate::service_history::timestamp_ms(&normalized["updatedAt"]),
                crate::service_history::timestamp_ms(&normalized["createdAt"]),
            ]
            .into_iter()
            .flatten()
            .max();
            let mut summary = json!({
                "id":id,"name":normalized["agentName"],"parentThreadId":subagent_parent_id(&raw),
                "ephemeral":raw["ephemeral"].as_bool().unwrap_or(false),"status":state,
                "outcome":turn["status"],"startedAtMs":started,"updatedAtMs":updated,
                "elapsedMs":started.map(|time| elves_core::now_ms().saturating_sub(time))
            });
            if let Some(done_at) = completed {
                summary["completedAtMs"] = json!(done_at);
            }
            Ok::<_, anyhow::Error>((raw.clone(), summary, state != "unknown"))
        }).buffer_unordered(READ_CONCURRENCY).collect::<Vec<_>>().await;
        let mut active = Vec::new();
        let mut finished = Vec::new();
        {
            let mut projection = self.projection.write().await;
            anyhow::ensure!(
                projection.generation == generation,
                "子智能体读取期间连接已变化，请重试"
            );
            for id in newly_non_subagents {
                if projection.subagents.non_subagents.len() >= 2048
                    && !projection.subagents.non_subagents.contains(&id)
                {
                    projection.subagents.non_subagents.clear();
                }
                projection.subagents.non_subagents.insert(id);
            }
            for result in summaries {
                let (raw, summary, known) = result?;
                projection.subagents.remember(&raw);
                complete &= known;
                if summary["status"] == "done" {
                    finished.push(summary);
                } else {
                    active.push(summary);
                }
            }
        }
        // 用户要求（2026-12-17）：子智能体分组内按最近执行时间倒序排列（三端后端共用排序口径）。
        for items in [&mut active, &mut finished] {
            crate::service_history::sort_subagent_list_by_recent(items);
        }
        anyhow::ensure!(
            self.runtime.connection().await?.generation == generation,
            "子智能体读取期间连接已变化，请重试"
        );
        Ok(
            json!({"ok":true,"threadId":root,"subagents":active,"completedSubagentCount":finished.len(),
            "completedSubagents":finished,"subagentsComplete":complete,"subagentsLoading":false,
            "subagentsError":if complete {Value::Null} else {json!("部分子智能体状态暂不可用，请重试")},
            "sideThreads":[],"canCreateSideThread":false}),
        )
    }
}
