//! 历史消息编辑只经独立 app-server 回退并重发，不读取或驱动 Codex App。
use std::collections::HashSet;

use serde_json::{Value, json};

use super::commands::payload_hash;
use super::store::Queued;
use super::{CodexHarness, HarnessAuthorization, error, required, sent_key};

pub(super) fn history_head(latest: Option<&Value>) -> Value {
    latest
        .map(|turn| json!(format!("codex:{}", payload_hash(turn))))
        .unwrap_or(Value::Null)
}

pub(super) fn decorate_items(turn_id: &str, items: &mut [Value]) {
    // Codex 的编辑单位是轮次的原始输入；引导消息不能冒充该输入，否则会误删同轮之前的内容。
    let mut found = false;
    for item in items {
        if item["type"] == "userMessage" {
            let editable = !found && item["content"].is_array();
            found = true;
            item["messageMetadata"]["turnId"] = json!(turn_id);
            item["messageMetadata"]["messageId"] = item["id"].clone();
            item["messageMetadata"]["editable"] = json!(editable);
        }
    }
}

fn definite_failure(failure: &anyhow::Error) -> bool {
    failure
        .downcast_ref::<super::super::ApiError>()
        .is_some_and(|failure| !failure.outcome_unknown)
        || failure
            .downcast_ref::<crate::service_transport::DispatchFailure>()
            .is_some_and(|failure| !failure.dispatched)
}

impl CodexHarness {
    pub(super) async fn message_edit_ready(&self, id: &str, thread: &Value) -> bool {
        let status = &thread["status"];
        // 原生状态 systemError（上游或引擎报错后）同样不在执行，允许编辑重发；与退出判定口径一致。
        if !matches!(
            status.as_str().or_else(|| status["type"].as_str()),
            Some("idle" | "systemError" | "completed" | "failed" | "interrupted" | "notLoaded")
        ) {
            return false;
        }
        let projection = self.projection.read().await;
        if projection.active.contains_key(id)
            || projection.compactions.contains_key(id)
            || !projection.requests_for(id).is_empty()
        {
            return false;
        }
        drop(projection);
        let store = self.store_read();
        // 用户要求（2026-12-09）：Codex 历史消息编辑的队列门控对齐 Claude——
        // 存在排队消息（含点击停止/出错后已暂停或单条手动暂停项）及排队取回草稿（editing）时仍允许编辑历史；
        // 仅拦截发送中/送达未知消息（sending/unknown/direct-sending/direct-unknown）及未确认的队列编辑事务。
        !store
            .0
            .queues
            .get(id)
            .is_some_and(|queue| super::store::has_unconfirmed_message(queue))
            && !store.0.edits.values().any(|edit| {
                edit.thread_id == id
                    && !matches!(edit.state.as_str(), "editing" | "committed" | "canceled")
            })
    }

    pub(super) async fn edit_message(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let turn_id = required(payload, "turnId")?;
        let message_id = required(payload, "messageId")?;
        let mut followup = payload.clone();
        if followup["clientUserMessageId"]
            .as_str()
            .is_none_or(str::is_empty)
        {
            followup["clientUserMessageId"] = json!(uuid::Uuid::new_v4().to_string());
        }
        let key = sent_key(id, &followup);
        {
            let store = self.store.lock().await;
            if let Some(result) = store.data.sent.get(&key) {
                if store.data.sent_hashes.get(&key) != Some(&payload_hash(&followup)) {
                    return Err(error(409, "消息标识已用于其他内容"));
                }
                return Ok(result.clone());
            }
            if store
                .data
                .queues
                .get(id)
                .into_iter()
                .flatten()
                .any(|message| {
                    message.payload["clientUserMessageId"] == followup["clientUserMessageId"]
                })
            {
                return Ok(
                    json!({"ok":false,"code":409,"outcomeUnknown":true,"threadId":id,
                    "clientUserMessageId":followup["clientUserMessageId"],
                    "message":"历史编辑结果待核对，不会重复回退或发送"}),
                );
            }
        }
        // 恢复写入归属后再直读原生状态；分页历史不支持 includeTurns，不能只校验当前可见的三轮。
        self.ensure_loaded(id, authorization).await?;
        let identity = self
            .runtime
            .request(
                "thread/read",
                json!({"threadId":id,"includeTurns":false}),
                None,
            )
            .await?;
        crate::codex_service::normalize_thread_response(&identity)?;
        if !self.message_edit_ready(id, &identity["thread"]).await {
            return Err(error(
                409,
                "会话仍有执行、压缩、未确认消息或待确认操作，暂不能编辑历史",
            ));
        }
        let mut cursor = Value::Null;
        let mut seen = HashSet::new();
        let mut removed = Vec::new();
        let mut latest = None;
        let target = loop {
            let page = self.runtime.request("thread/turns/list", json!({
                "threadId":id,"cursor":cursor,"limit":100,"itemsView":"notLoaded","sortDirection":"desc"
            }), None).await?;
            let turns = page["data"]
                .as_array()
                .ok_or_else(|| error(503, "历史轮次返回无效"))?;
            if latest.is_none() {
                latest = turns.first().cloned();
            }
            let mut target = None;
            for turn in turns {
                let current = required(turn, "id")?;
                if turn["status"] == "inProgress" {
                    return Err(error(409, "会话正在执行，暂不能编辑历史"));
                }
                removed.push(current.to_owned());
                if current == turn_id {
                    target = Some(turn.clone());
                    break;
                }
            }
            if let Some(target) = target {
                break target;
            }
            let Some(next) = page["nextCursor"]
                .as_str()
                .filter(|value| !value.is_empty())
            else {
                return Err(error(409, "历史消息已变化，请重新读取后编辑"));
            };
            if !seen.insert(next.to_owned()) {
                return Err(error(503, "历史轮次分页游标未前进"));
            }
            cursor = json!(next);
        };
        let latest_id = latest
            .as_ref()
            .and_then(|turn| turn["id"].as_str())
            .unwrap_or("");
        if !payload["historyHead"].is_string() && latest_id != turn_id {
            // 旧网页没有历史头，只保留其原有的最后一轮编辑，不能隐式开放历史回退。
            return Err(error(409, "会话历史已变化，请取消后重新编辑"));
        }
        // 用户要求（2026-12-03）优化历史消息编辑响应速度：
        // - 编辑最后一轮（最高频）时，直接复用 `thread/turns/list(limit: 1, itemsView: "full")` 返回的完整 items，
        //   省去一次冗余的 `thread/items/list` RPC；仅当 `items` 未加载、不含 userMessage 或 content 非数组时兜底调用。
        // - 编辑更早轮次时，将 `thread/turns/list(limit: 1, itemsView: "full")` 与 `thread/items/list` 并行发出（tokio::join!），
        //   且优先核验 `latest`/`historyHead` 冲突，避免目标轮次已被他端回退时 `thread/items/list` 报错掩盖标准 409 提示。
        let (latest_page, prefetched_items) = if latest_id == turn_id {
            let page = self
                .runtime
                .request(
                    "thread/turns/list",
                    json!({
                        "threadId":id,"limit":1,"itemsView":"full","sortDirection":"desc"
                    }),
                    None,
                )
                .await?;
            (page, None)
        } else {
            let (page_res, items_res) = tokio::join!(
                self.runtime.request(
                    "thread/turns/list",
                    json!({
                        "threadId":id,"limit":1,"itemsView":"full","sortDirection":"desc"
                    }),
                    None,
                ),
                self.runtime.request(
                    "thread/items/list",
                    json!({
                        "threadId":id,"turnId":turn_id,"limit":40,"sortDirection":"asc"
                    }),
                    None,
                ),
            );
            (page_res?, Some(items_res))
        };
        let latest = latest_page["data"]
            .as_array()
            .and_then(|turns| turns.first());
        if latest.and_then(|turn| turn["id"].as_str()) != Some(latest_id)
            || (payload["historyHead"].is_string()
                && payload["historyHead"] != history_head(latest))
        {
            return Err(error(409, "会话历史已变化，请取消后重新编辑"));
        }
        let inline_latest_message = if latest_id == turn_id {
            latest
                .and_then(|turn| turn["items"].as_array())
                .and_then(|items| items.iter().find(|item| item["type"] == "userMessage"))
                .filter(|item| item["id"] != message_id || item["content"].is_array())
        } else {
            None
        };
        let mut input = if let Some(message) = inline_latest_message {
            if message["id"] != message_id {
                return Err(error(409, "原消息已变化或不是该轮原始输入"));
            }
            message["content"]
                .as_array()
                .cloned()
                .ok_or_else(|| error(409, "原消息输入尚未完整加载"))?
        } else {
            let mut first = match prefetched_items {
                Some(items_res) => items_res?,
                None => {
                    self.runtime
                        .request(
                            "thread/items/list",
                            json!({
                                "threadId":id,"turnId":turn_id,"limit":40,"sortDirection":"asc"
                            }),
                            None,
                        )
                        .await?
                }
            };
            let entries = first["data"]
                .as_array_mut()
                .ok_or_else(|| error(503, "原消息输入读取失败"))?;
            let message = entries
                .iter()
                .map(|entry| entry.get("item").unwrap_or(entry))
                .find(|item| item["type"] == "userMessage")
                .filter(|item| item["id"] == message_id)
                .ok_or_else(|| error(409, "原消息已变化或不是该轮原始输入"))?;
            // 包装项必须属于原轮次；修改文字仍保留图片、Skill 等全部非文字输入。
            if entries
                .iter()
                .any(|entry| entry["turnId"].is_string() && entry["turnId"] != target["id"])
            {
                return Err(error(503, "原消息输入归属无效"));
            }
            message["content"]
                .as_array()
                .cloned()
                .ok_or_else(|| error(409, "原消息输入尚未完整加载"))?
        };
        // 用户选择方案 A：覆写 `text["text"]` 之前先提取原消息正文，用于识别原行内 `@path` 提及对应的工作区路径，
        // 防止编辑删掉 `@path` 后在原生 `input` 中残留幽灵 mention，同时绝不误删位于暂存目录的用户上传附件。
        let original_text = input
            .iter()
            .find(|item| item["type"] == "text")
            .and_then(|item| item["text"].as_str())
            .unwrap_or("")
            .to_owned();
        if let Some(text) = input.iter_mut().find(|item| item["type"] == "text") {
            text["text"] = payload["prompt"].clone();
            text["text_elements"] = json!([]);
        } else {
            input.insert(
                0,
                json!({"type":"text","text":payload["prompt"],"text_elements":[]}),
            );
        }
        // OPT-011 + 方案 A：历史原地编辑时，先按 `_previousQuoteWorkspacePaths` 与原正文行内 `@path` 解析出的工作区候选路径
        // （含词法 `ws_root.join(&rel)`、`canon_root.join(&rel)`、工作区内 `canonicalize` 及 `cwd.join(&rel)`）
        // 精准移除旧工作区 mention（绝不误删位于应用暂存目录的用户上传附件），再追加本次编辑保留的 `_workspaceMentions`。
        let normalize_cmp_path = crate::quote_refs::normalize_mention_cmp_path;
        let is_abs_normalized = |p: &str| -> bool {
            let bytes = p.as_bytes();
            p.starts_with('/')
                || (bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && bytes[2] == b'/')
        };
        let cwd_raw = identity["thread"]["cwd"].as_str().filter(|s| !s.is_empty());
        let cwd_norm = cwd_raw.map(normalize_cmp_path);
        let mut prev_quote_targets: HashSet<String> = payload
            [elves_protocol_types::internal_keys::KEY_PREVIOUS_QUOTE_WORKSPACE_PATHS]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter_map(|entry| {
                let norm = normalize_cmp_path(entry);
                if norm.is_empty() {
                    return None;
                }
                if is_abs_normalized(&norm) {
                    return Some(norm);
                }
                let rel_clean = norm.trim_start_matches('/');
                let cwd_prefix = cwd_norm.as_deref()?;
                let full = format!("{cwd_prefix}/{rel_clean}");
                Some(if cfg!(windows) {
                    full.to_ascii_lowercase()
                } else {
                    full
                })
            })
            .collect();
        let prev_inline_rels = crate::quote_refs::extract_inline_workspace_mentions(&original_text);
        // 同步提取旧消息中的跨项目绝对路径 `@path`（如 `@E:/projA/README.md`、`@/mnt/e/...`），
        // 确保历史编辑删除跨项目 `@file` 时从原生 `input` 彻底移除对应的旧 `UserInput::Mention`。
        for abs_path in
            crate::quote_refs::extract_inline_absolute_workspace_mentions(&original_text)
        {
            let norm = normalize_cmp_path(&abs_path);
            if !norm.is_empty() {
                prev_quote_targets.insert(norm);
            }
            let bytes = abs_path.as_bytes();
            if bytes.len() > 6
                && abs_path.to_ascii_lowercase().starts_with("/mnt/")
                && bytes[5].is_ascii_alphabetic()
                && bytes[6] == b'/'
            {
                let win = format!(
                    "{}:{}",
                    (bytes[5] as char).to_ascii_uppercase(),
                    &abs_path[6..]
                );
                let win_norm = normalize_cmp_path(&win);
                if !win_norm.is_empty() {
                    prev_quote_targets.insert(win_norm);
                }
            }
        }
        if !prev_inline_rels.is_empty()
            && let Some(cwd_str) = cwd_raw
        {
            let cwd = std::path::PathBuf::from(cwd_str);
            let ws_root = if cwd.is_absolute() {
                crate::workspace::resolve_workspace_root(cwd.clone(), authorization)
                    .await
                    .ok()
            } else {
                None
            };
            let rels_for_fs = prev_inline_rels;
            let inline_candidates = tokio::task::spawn_blocking(move || {
                let mut paths = Vec::new();
                if let Some(ws_root) = ws_root {
                    let canon_root = std::fs::canonicalize(&ws_root).ok();
                    for rel in &rels_for_fs {
                        let joined = ws_root.join(rel);
                        paths.push(joined.to_string_lossy().into_owned());
                        if let Some(canon) = &canon_root {
                            paths.push(canon.join(rel).to_string_lossy().into_owned());
                            if let Ok(canon_target) = std::fs::canonicalize(&joined)
                                && canon_target.starts_with(canon)
                            {
                                paths.push(canon_target.to_string_lossy().into_owned());
                            }
                        }
                    }
                }
                let canon_cwd = std::fs::canonicalize(&cwd).ok();
                for rel in &rels_for_fs {
                    let cwd_joined = cwd.join(rel);
                    paths.push(cwd_joined.to_string_lossy().into_owned());
                    if let Some(canon) = &canon_cwd {
                        paths.push(canon.join(rel).to_string_lossy().into_owned());
                        if let Ok(canon_target) = std::fs::canonicalize(&cwd_joined)
                            && canon_target.starts_with(canon)
                        {
                            paths.push(canon_target.to_string_lossy().into_owned());
                        }
                    }
                }
                paths
            })
            .await
            .unwrap_or_default();
            for candidate in inline_candidates {
                let norm = normalize_cmp_path(&candidate);
                if !norm.is_empty() {
                    prev_quote_targets.insert(norm);
                }
            }
        }
        if !prev_quote_targets.is_empty() {
            input.retain(|item| {
                if item["type"] != "mention" {
                    return true;
                }
                let Some(path) = item["path"].as_str() else {
                    return true;
                };
                !prev_quote_targets.contains(&normalize_cmp_path(path))
            });
        }
        let mut existing_mentions: HashSet<String> = input
            .iter()
            .filter(|item| item["type"] == "mention")
            .filter_map(|item| item["path"].as_str())
            .map(normalize_cmp_path)
            .collect();
        for mention in payload[elves_protocol_types::internal_keys::KEY_WORKSPACE_MENTIONS]
            .as_array()
            .into_iter()
            .flatten()
        {
            if let (Some(name), Some(path)) = (mention["name"].as_str(), mention["path"].as_str())
                && existing_mentions.insert(normalize_cmp_path(path))
            {
                input.push(json!({"type":"mention","name":name,"path":path}));
            }
        }
        // 先持久保存同一客户端消息 ID，异常退出或新请求重试均不能再次回退历史。
        let mut intent = Queued::new(followup.clone(), authorization);
        intent.state = "direct-sending".into();
        let permit = authorization.prepare_dispatch().await?;
        {
            let mut store = self.store.lock().await;
            permit.commit(|| {
                store.commit(|data| {
                    data.queues
                        .entry(id.to_owned())
                        .or_default()
                        .push(intent.clone());
                    Ok(())
                })
            })?;
        }
        self.projection.write().await.push(
            json!({"method":"thread/editProgress","params":{"threadId":id,"stage":"rewinding"}}),
        );
        let reverted = self
            .runtime
            .request(
                "thread/revert",
                json!({"threadId":id,"beforeTurnId":turn_id}),
                Some(authorization),
            )
            .await;
        let result = match reverted {
            Ok(response) if response["thread"]["id"] == id => {
                let mut projection = self.projection.write().await;
                projection.retire_history_turns(id, &removed);
                projection.push(json!({"method":"remote/threadReverted","params":{"threadId":id}}));
                projection.push(json!({"method":"thread/editProgress","params":{"threadId":id,"stage":"sending"}}));
                drop(projection);
                // 仅在 thread/revert 实际成功后才冻结原 paused / recovering 队列，避免回退前失败误改旧队列门禁与排队状态；
                // 先固化残留未冻结项（含编辑原件）为系统 paused，再执行 start_input -> wait_queue，防止新轮次结束误放行旧项。
                let paused_legacy_queue = self.store.lock().await.commit(|data| {
                    if data
                        .generation_timings
                        .get(id)
                        .is_some_and(|timing| removed.contains(&timing.turn_id))
                    {
                        data.generation_timings.remove(id);
                    }
                    if let Some(rows) = data.goal_completions.get_mut(id) {
                        rows.retain(|row| {
                            row["turnId"]
                                .as_str()
                                .is_none_or(|tid| !removed.iter().any(|r| r == tid))
                        });
                        if rows.is_empty() {
                            data.goal_completions.remove(id);
                        }
                    }
                    let paused_legacy = if let Some(reason) = data
                        .queue_gates
                        .get(id)
                        .filter(|gate| matches!(gate.phase.as_str(), "paused" | "recovering"))
                        .map(|gate| {
                            if gate.reason.is_empty() {
                                "上次任务未确认正常结束，待发送消息已暂停；请手动重试。".to_owned()
                            } else {
                                gate.reason.clone()
                            }
                        }) {
                        data.pause_queue(id, &reason)
                    } else {
                        false
                    };
                    Ok(paused_legacy)
                })?;
                if paused_legacy_queue {
                    self.queue_changed(id).await;
                }
                self.start_input(id, &followup, input, authorization).await
            }
            Ok(_) => Err(anyhow::anyhow!(
                "历史回退回执不完整，请核对原操作；不会自动重发"
            )),
            Err(failure) => Err(failure),
        };
        let mut marked_unknown = false;
        self.store.lock().await.commit(|data| {
            let queue = data.queues.entry(id.to_owned()).or_default();
            match &result {
                Ok(response) => {
                    queue.retain(|message| message.id != intent.id);
                    data.sent.insert(key.clone(), response.clone());
                    data.sent_hashes
                        .insert(key.clone(), payload_hash(&followup));
                }
                Err(failure) if definite_failure(failure) => {
                    queue.retain(|message| message.id != intent.id);
                }
                Err(_) => {
                    if let Some(message) = queue.iter_mut().find(|message| message.id == intent.id)
                    {
                        message.state = "direct-unknown".into();
                        marked_unknown = true;
                    }
                }
            }
            Ok(())
        })?;
        if marked_unknown {
            self.queue_changed(id).await;
        }
        result
    }
}
