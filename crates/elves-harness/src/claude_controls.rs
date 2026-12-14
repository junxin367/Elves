//! 同一原生 Claude 会话的目标与压缩控制；命令受理与原生完成分开报告。
use super::*;

// 读取器生成同一身份和锚点，快照和小事件共用；只认当前原生命令或确定的自动开始。
pub(super) fn accept_live_start(control: &mut Value, event: &Value) -> bool {
    let Some(id) = event["id"].as_str().filter(|id| !id.is_empty()) else {
        return false;
    };
    if !control.is_object()
        || event["status"] != "inProgress"
        || control["compactionEvents"]
            .as_array()
            .is_some_and(|events| {
                events.iter().any(|e| {
                    e["id"] == id
                        && matches!(
                            e["status"].as_str(),
                            Some("completed" | "interrupted" | "failed")
                        )
                })
            })
    {
        return false;
    }
    match event["source"].as_str() {
        Some("manual") => {
            let Some(cmd) = control["commands"].as_array_mut().and_then(|commands| {
                commands.iter_mut().find(|c| {
                    c["name"] == "compact"
                        && c["id"] == id
                        && matches!(c["state"].as_str(), Some("pending" | "running" | "unknown"))
                })
            }) else {
                return false;
            };
            cmd["state"] = json!("running");
        }
        Some("automatic") => (),
        _ => return false,
    }
    control["compaction"] = json!({"state":"running","itemId":id});
    if !control["compactionEvents"].is_array() {
        control["compactionEvents"] = json!([]);
    }
    if let Some(events) = control["compactionEvents"].as_array_mut() {
        if let Some(existing) = events.iter_mut().find(|e| e["id"] == id) {
            *existing = event.clone();
        } else {
            events.push(event.clone());
        }
    }
    true
}

#[derive(Clone)]
pub(super) struct CompactionAnchor {
    pub uuid: String,
    pub turn: String,
    pub item: String,
    pub after_turn: bool,
}

pub(super) fn set_compaction_anchor(item: &mut Value, after: &str, after_turn: bool) {
    // 用户要求压缩起止原位更新；位置来自原生消息与轮次结束记录，不由手动来源或压缩终态推断。
    item["compactionAnchor"] = json!({"afterItemId":after,"afterTurn":after_turn});
}

impl Conversation {
    fn insert_live_compaction(&mut self, frame: &Value) -> Option<Value> {
        if self.deleted || !self.shared || frame["native_id"] != self.native_id {
            return None;
        }
        let event = &frame["event"];
        let mut item = compaction_item(event)?;
        // 只在权威投影能把 afterUuid 对到同一条可见消息时走快路；空历史、重连中的新锚点由原快照定位。
        let anchor = self.compaction_anchor.as_ref()?;
        if event["afterUuid"] != anchor.uuid {
            return None;
        }
        let index = self.turns.iter().rposition(|t| t["id"] == anchor.turn)?;
        let items = self.turns[index]["items"].as_array()?;
        let previous = items.iter().position(|i| i["id"] == item["id"]);
        if previous.is_some_and(|i| items[i]["status"] != "unknown") {
            return None;
        }
        let at = items.iter().position(|i| i["id"] == anchor.item)? + 1;
        set_compaction_anchor(&mut item, &anchor.item, anchor.after_turn);
        if !accept_live_start(&mut self.native_control, event) {
            return None;
        }
        let params =
            json!({"threadId":self.id,"turnId":anchor.turn,"afterItemId":anchor.item,"item":item});
        let items = self.turns[index]["items"].as_array_mut()?;
        if let Some(i) = previous {
            items[i] = item;
        } else {
            items.insert(at, item);
        }
        Some(json!({"method":"item/started","params":params}))
    }
}

impl Claude {
    pub(super) async fn ingest_compaction_start(&self, id: &str, generation: &str, frame: &Value) {
        let event = {
            let mut saved = self.saved.lock().await;
            // 进程正切换时交给新代次权威快照，不同时等待两个全局锁。
            let Ok(processes) = self.processes.try_lock() else {
                return;
            };
            if !processes.get(id).is_some_and(|p| {
                p.channel.generation == generation && p.channel.live.load(Ordering::Acquire)
            }) {
                return;
            }
            saved
                .conversations
                .get_mut(id)
                .and_then(|c| c.insert_live_compaction(frame))
        };
        // 先释放 saved 锁将新 compaction 条目发布到 published 快照，再广播 item/started 避免客户端读到旧快照。
        if let Some(event) = event {
            // 只先发布已确认的条目；后续权威快照及合并落盘仍按原规则执行。
            self.publish(event);
            self.schedule_flush();
        }
    }
}

pub(super) fn compaction_item(event: &Value) -> Option<Value> {
    let id = event["id"].as_str().filter(|id| !id.is_empty())?;
    let status = event["status"].as_str()?;
    if !matches!(
        status,
        "inProgress" | "unknown" | "completed" | "failed" | "interrupted"
    ) {
        return None;
    }
    let mut item = json!({"id":id,"type":"contextCompaction","backend":"claude","status":status,
        "completed":matches!(status,"completed"|"failed"|"interrupted"),
        "source":if matches!(event["source"].as_str(),Some("auto"|"automatic")) {"automatic"} else {"manual"},
        "nativeId":event["nativeId"],"phase":event["phase"],"outcome":event["outcome"],
        "startedAtMs":event["startedAtMs"],"completedAtMs":event["completedAtMs"],
        "preTokens":event["preTokens"],"postTokens":event["postTokens"],"durationMs":event["durationMs"],
        "recordedAtMs":event["recordedAtMs"],"compactionDurationSource":event["compactionDurationSource"],
        "remoteInlineEvent":true,"remoteCompactionLifecycle":true});
    crate::compaction_facts::set_model(
        &mut item,
        event["compactionModel"].as_str(),
        event["compactionModelSource"].as_str().unwrap_or("native"),
    );
    crate::compaction_facts::timing(&mut item);
    Some(item)
}

pub(super) fn project_compactions(
    events: &[Value],
    turns: &mut Vec<Value>,
    positions: &HashMap<String, (usize, String)>,
    ended_anchors: &std::collections::HashSet<String>,
) {
    // 同一原生压缩从开始到结束复用条目 ID；等待受理不进入正文，中断/失败在重连后仍保留。
    let owners = turns
        .iter()
        .enumerate()
        .flat_map(|(index, turn)| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |item| item["id"].as_str().map(|id| (id.to_owned(), index)))
        })
        .collect::<HashMap<_, _>>();
    let mut standalone = vec![];
    for event in events.iter().rev() {
        let Some(mut item) = compaction_item(event) else {
            continue;
        };
        let existing = owners.get(item["id"].as_str().unwrap()).and_then(|turn| {
            turns[*turn]["items"]
                .as_array()?
                .iter()
                .position(|i| i["id"] == item["id"])
                .map(|index| (*turn, index))
        });
        if let Some((index, after)) = event["afterUuid"].as_str().and_then(|id| positions.get(id)) {
            if !turns[*index]["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|i| i["id"] == *after))
            {
                continue;
            }
            // 完成边界保留原生统计，但仍落在开始时冻结的消息后；不能因回读到 boundary 改换轮次或位置。
            if let Some((turn, at)) = existing
                && let Some(prev_items) = turns[turn]["items"].as_array_mut()
                && at < prev_items.len()
            {
                item = prev_items.remove(at);
            }
            set_compaction_anchor(
                &mut item,
                after,
                event["afterUuid"]
                    .as_str()
                    .is_some_and(|id| ended_anchors.contains(id)),
            );
            if let Some(items) = turns[*index]["items"].as_array_mut() {
                let position = items
                    .iter()
                    .position(|item| item["id"] == after.as_str())
                    .map_or(items.len(), |position| position + 1);
                items.insert(position, item);
            }
        } else if existing.is_some() {
            // 没有开始锚点的旧历史保留 compact_boundary 的实际顺序，不根据 manual/completed 移到末尾。
            continue;
        } else if event["afterUuid"].is_null() {
            // 无可见消息时，原生已确认的活动单独成行，不伪造用户消息。
            let mut turn = json!({
                "id": format!("compact-{}", item["id"].as_str().unwrap_or("")),
                "status": "completed",
                "turnStartedAtMs": event["startedAtMs"],
                "itemsComplete": true,
                "items": [item]
            });
            let native_user_id = turn["items"][0]["id"].clone();
            {
                let mut turn_mut = elves_protocol_types::TurnMut::new(&mut turn);
                turn_mut.set_native_user_id(native_user_id);
                turn_mut.set_native_done(true);
            }
            standalone.push(turn);
        }
    }
    for turn in standalone.into_iter().rev() {
        let at = turn["turnStartedAtMs"].as_u64().unwrap_or(0);
        let position = turns
            .iter()
            .position(|existing| {
                existing["turnStartedAtMs"]
                    .as_u64()
                    .is_some_and(|time| time > at)
            })
            .unwrap_or(turns.len());
        turns.insert(position, turn);
    }
}

pub(super) fn goal_argument(payload: &Value) -> anyhow::Result<&str> {
    let text = payload["prompt"]
        .as_str()
        .or_else(|| payload["objective"].as_str())
        .unwrap_or("")
        .trim();
    // CLI 原生目标上限为 4000 个 UTF-16 单元；保留其控制词，避免目标被误当成清除命令。
    if text.is_empty()
        || text.encode_utf16().count() > 4000
        || ["clear", "stop", "off", "reset", "none", "cancel"]
            .contains(&text.to_ascii_lowercase().as_str())
        || payload["images"].as_array().is_some_and(|v| !v.is_empty())
        || payload["skills"].as_array().is_some_and(|v| !v.is_empty())
    {
        return Err(error(
            400,
            "Claude 原生目标需要 1–4000 个字符，暂不支持附件、Skill 路径或保留控制词",
        ));
    }
    Ok(text)
}

impl Claude {
    pub(super) async fn dispatch_native_command(
        &self,
        c: &Conversation,
        process: &Process,
        name: &str,
        argument: &str,
        expected_goal: Option<&Value>,
        authorization: &HarnessAuthorization,
        command_id: Option<&str>,
    ) -> anyhow::Result<Value> {
        if !c.shared
            || !process.initialization["commands"]
                .as_array()
                .is_some_and(|commands| commands.iter().any(|command| command["name"] == name))
        {
            return Err(error(409, "当前 Claude CLI 未提供此原生命令"));
        }
        // 只把本次已应用的切模绑定给本次命令；未单独指定时保存发出时的会话快照，标为推定。
        let selected = c
            .compaction_model_restore
            .as_ref()
            .filter(|r| Some(r.command_id.as_str()) == command_id);
        let model = (name == "compact")
            .then(|| {
                selected
                    .map(|r| r.compaction_model.as_str())
                    .unwrap_or(c.model.as_str())
            })
            .and_then(crate::compaction_facts::model);
        let result = process
            .control(
                json!({"subtype":"shared_native_command",
            "id":command_id.map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            "name":name,"argument":argument,"expectedGoal":expected_goal,
            "compactionModel":model,"compactionModelSource":if selected.is_some() {"specified"} else {"inferred"}}),
                Some(authorization),
            )
            .await?;
        if name == "compact"
            && result["nativeCommand"]["id"].as_str().is_none_or(|actual| {
                actual.is_empty() || command_id.is_some_and(|expected| actual != expected)
            })
        {
            return Err(dispatched_unknown(ApiError::new(
                503,
                "压缩命令身份尚未确认，请核对原回执",
            ))
            .into());
        }
        // 回执只需要控制字段，不复制完整正文；受理不能替代原生开始或结束证据。
        let saved = self.saved.read_snapshot();
        let current = saved
            .get(&c.id)
            .filter(|c| !c.deleted)
            .ok_or_else(|| error(404, "Claude 会话不存在或已删除"))?;
        Ok(
            json!({"ok":true,"backend":"claude","threadId":c.id,"status":"created",
            "nativeCommand":result["nativeCommand"],"goal":current.native_control["goal"],
            "compaction":current.native_control["compaction"]}),
        )
    }

    /// 等本次压缩前触发的设置切换（模型或思考深度）有结果；未生效则返回错误，调用方不再发送 /compact。
    async fn wait_for_setting_switch(
        &self,
        id: &str,
        name: &str,
        before: &str,
    ) -> anyhow::Result<()> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let current = self.conversation(id).await?;
            match setting_switch_state(before, &current.native_control["settings"]["changes"][name])
            {
                SettingSwitch::Done => return Ok(()),
                SettingSwitch::NeedsConfirmation => {
                    return Err(error(
                        409,
                        "原版 Claude 正在等待确认模型或思考深度切换，压缩尚未发出。请先在会话中确认，确认后再点击压缩。",
                    ));
                }
                SettingSwitch::Rejected => {
                    return Err(error(
                        409,
                        "模型或思考深度切换已被拒绝，压缩尚未发出。请重新选择后再压缩，或取消选择按当前设置压缩。",
                    ));
                }
                SettingSwitch::Waiting => {}
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(error(
                    409,
                    "模型或思考深度切换尚未得到原版 Claude 确认，压缩尚未发出。请稍后重试。",
                ));
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }

    pub(super) async fn native_command_action(
        self: &Arc<Self>,
        c: &mut Conversation,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let process = self
            .processes
            .lock()
            .await
            .get(&c.id)
            .filter(|p| p.channel.live.load(Ordering::Acquire))
            .cloned();
        let process = match process {
            Some(process) => process,
            None => {
                let process = self.spawn(c).await?;
                self.processes
                    .lock()
                    .await
                    .insert(c.id.clone(), process.clone());
                process
            }
        };
        self.execute_native_command(c, &process, action, payload, authorization, None)
            .await
    }

    /// 压缩终态或下次操作前，将临时切往独立压缩模型的会话自动切回原模型及思考深度。
    pub(super) async fn restore_compaction_model_if_needed(
        &self,
        c: &mut Conversation,
        process: &Process,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<()> {
        let Some(restore) = c.compaction_model_restore.clone() else {
            return Ok(());
        };
        if c.active()
            || matches!(
                c.native_control["compaction"]["state"].as_str(),
                Some("pending" | "running")
            )
            || c.remote_queue.is_awaiting_compaction()
        {
            return Ok(());
        }
        if !restore.original_model.is_empty() {
            let before = setting_change_id(&c.native_control["settings"]["changes"]["model"]);
            let applied = process
                .control(
                    json!({"subtype":"set_model","model":restore.original_model}),
                    authorization,
                )
                .await?;
            if process.shared && applied["nativeSettings"].is_object() {
                c.native_control["settings"] = applied["nativeSettings"].clone();
            }
            let _ = self.wait_for_setting_switch(&c.id, "model", &before).await;
        }
        let effort_value = if restore.original_effort.is_empty() {
            Value::Null
        } else {
            json!(restore.original_effort)
        };
        let _ = process
            .control(
                json!({"subtype":"apply_flag_settings","settings":{"effortLevel": effort_value}}),
                authorization,
            )
            .await;
        c.compaction_model_restore = None;
        if !restore.original_model.is_empty() {
            c.model = restore.original_model.clone();
        }
        c.effort = restore.original_effort.clone();
        let id = c.id.clone();
        let restored_model = c.model.clone();
        let restored_effort = c.effort.clone();
        self.change(|saved| {
            if let Some(current) = saved.conversations.get_mut(&id) {
                current.compaction_model_restore = None;
                current.model = restored_model;
                current.effort = restored_effort;
            }
            Ok(())
        })
        .await?;
        Ok(())
    }

    pub(super) async fn restore_compaction_model_background(self: &Arc<Self>, id: &str) {
        if !self.accepting() {
            return;
        }
        let _lifecycle = self.lifecycle_gate.read().await;
        if !self.accepting() {
            return;
        }
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let Ok(_guard) = lock.try_lock() else {
            return;
        };
        let Ok(mut c) = self.conversation(id).await else {
            return;
        };
        if c.compaction_model_restore.is_none() {
            return;
        }
        let Some(process) = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.channel.live.load(Ordering::Acquire))
            .cloned()
        else {
            return;
        };
        if let Err(failure) = self
            .restore_compaction_model_if_needed(&mut c, &process, None)
            .await
        {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.claude_compaction_model_restore_failed",
                json!({"threadId": id, "error": format!("{failure:#}")}),
            );
        }
    }

    pub(super) async fn execute_native_command(
        &self,
        c: &mut Conversation,
        process: &Process,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
        command_id: Option<&str>,
    ) -> anyhow::Result<Value> {
        let allow_queue = command_id.is_none();
        if let Some(mode) = payload["permissionMode"].as_str() {
            c.permission_mode = Some(mode.to_owned());
        }
        let (name, argument) = match action {
            // 用户要求 Claude 压缩提示词改为不支持，原生 /compact 不附加自定义提示词。
            "compact" => ("compact", ""),
            "setGoal" => ("goal", goal_argument(payload)?),
            "updateGoal" => {
                let goal = &c.native_control["goal"];
                if goal["objective"] != payload["expectedObjective"]
                    || goal["createdAt"] != payload["expectedCreatedAt"]
                    || goal["status"] != payload["expectedStatus"]
                    || !matches!(goal["status"].as_str(), Some("active" | "blocked"))
                {
                    return Err(error(409, "原生目标已变化，请重新读取后操作"));
                }
                match payload["operation"].as_str().unwrap_or("edit") {
                    "edit" => ("goal", goal_argument(payload)?),
                    "delete" => ("goal", "clear"),
                    _ => return Err(error(400, "Claude 原生目标暂不提供暂停或恢复操作")),
                }
            }
            _ => return Err(error(400, "不支持的 Claude 原生命令")),
        };
        if action == "compact" {
            if !c.shared
                || !process.initialization["commands"]
                    .as_array()
                    .is_some_and(|commands| {
                        commands.iter().any(|command| command["name"] == "compact")
                    })
            {
                return Err(error(409, "当前 Claude CLI 未提供此原生命令"));
            }
            // 用户要求执行中的手动压缩可见排队；先刷新同一原生连接，不能把旧执行状态或本地占位当作准入依据。
            process
                .control(json!({"subtype":"shared_sync"}), Some(authorization))
                .await?;
            *c = self.conversation(&c.id).await?;
            if c.active() {
                return if allow_queue {
                    self.enqueue_compaction(c, payload, authorization).await
                } else {
                    Ok(json!({"deferred":true}))
                };
            }
            if matches!(
                c.native_control["compaction"]["state"].as_str(),
                Some("pending" | "running" | "unknown")
            ) {
                return if allow_queue {
                    Err(error(409, "已有压缩正在执行或结果待确认，请先核对原操作"))
                } else {
                    Ok(json!({"deferred":true}))
                };
            }
            // 先清理上次手动压缩遗留的模型恢复状态，确保 original_model 为真实会话模型。
            self.restore_compaction_model_if_needed(c, process, Some(authorization))
                .await?;
        }
        // 用户要求压缩与发送消息、/goal 一样触发所选模型切换：网页菜单里的模型只是本地选择，
        // 不在此先应用，/compact 会沿用 CLI 当前模型而界面仍显示新选择。
        // 只有请求明确带了模型或思考深度才应用，普通压缩不依赖模型目录；应用失败（模型不在列表、
        // CLI 不接受等）直接返回错误，不再发 /compact，避免用旧模型静默压缩。
        let switch_names = compact_setting_names(action, payload);
        let switch_before = if switch_names.is_empty() {
            vec![]
        } else {
            let current = self.conversation(&c.id).await?;
            switch_names
                .iter()
                .map(|name| {
                    setting_change_id(&current.native_control["settings"]["changes"][*name])
                })
                .collect()
        };
        if action == "setGoal" || compact_requests_model_choice(action, payload) {
            if action == "setGoal" {
                apply_permissions(process, c, payload, authorization).await?;
            }
            apply_model(process, c, payload, authorization).await?;
            self.change(|saved| {
                let current = saved
                    .conversations
                    .get_mut(&c.id)
                    .context("Claude 会话不存在")?;
                current.model = c.model.clone();
                current.effort = c.effort.clone();
                current.permission_mode = c.permission_mode.clone();
                Ok(())
            })
            .await?;
        }
        // 实测 CLI 2.1.325：已有对话时 /model 会弹出“Switch model?”确认框，排在后面的 /compact 会一直排队；
        // 选 No 后 /compact 仍会按旧模型执行。所以必须等切换有结果：生效才压缩，待确认、被拒绝或超时都不发 /compact，
        // 让用户先处理确认框，避免静默按旧模型压缩。
        for (name, before) in switch_names.iter().zip(&switch_before) {
            self.wait_for_setting_switch(&c.id, name, before).await?;
        }
        if action == "compact" && !switch_names.is_empty() {
            // 切换模型可能等待原生确认；准备完成后再次核对，期间开始的任务必须让压缩回到队列。
            process
                .control(json!({"subtype":"shared_sync"}), Some(authorization))
                .await?;
            *c = self.conversation(&c.id).await?;
            if c.active() {
                return if allow_queue {
                    self.enqueue_compaction(c, payload, authorization).await
                } else {
                    Ok(json!({"deferred":true}))
                };
            }
        }
        let effective_command_id = if action == "compact" {
            Some(
                command_id
                    .map(str::to_owned)
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            )
        } else {
            command_id.map(str::to_owned)
        };
        let mut switched_restore: Option<CompactionModelRestore> = None;
        if action == "compact" {
            // 用户要求仅在手动压缩时按策略临时切换压缩模型，压缩完成后自动切回原模型；执行中自动压缩不干预。
            if let Ok(pref) = crate::instance_settings::compaction_model_preference(
                &self.directory,
                &c.config.instance_id(),
            ) && pref.enabled
                && pref.model.is_some()
            {
                let original_model = c.model.clone();
                let original_effort = c.effort.clone();
                let cache_valid = pref.needs_cache_check(&original_model)
                    && crate::session_metrics::cache_is_valid(
                        &c.metrics(),
                        &original_model,
                        now_ms(),
                    );
                if let Some(target_model) =
                    crate::instance_settings::resolve_manual_compaction_model(
                        &pref,
                        &original_model,
                        cache_valid,
                    )
                {
                    let catalog = normalize_models(&process.initialization);
                    let supported = catalog["data"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|row| row["model"] == target_model));
                    if !supported {
                        return Err(error(
                            400,
                            format!(
                                "实例配置的手动压缩模型 {target_model} 不在当前 Claude CLI 可用目录中，压缩尚未发出"
                            ),
                        ));
                    }
                    let restore = CompactionModelRestore {
                        original_model: original_model.clone(),
                        original_effort: original_effort.clone(),
                        compaction_model: target_model.clone(),
                        command_id: effective_command_id.clone().unwrap_or_default(),
                    };
                    let id = c.id.clone();
                    c.compaction_model_restore = Some(restore.clone());
                    self.change(|saved| {
                        if let Some(current) = saved.conversations.get_mut(&id) {
                            current.compaction_model_restore = Some(restore.clone());
                        }
                        Ok(())
                    })
                    .await?;
                    let before =
                        setting_change_id(&c.native_control["settings"]["changes"]["model"]);
                    let switch_res = async {
                        process
                            .control(
                                json!({"subtype":"set_model","model":target_model}),
                                Some(authorization),
                            )
                            .await?;
                        self.wait_for_setting_switch(&c.id, "model", &before).await
                    }
                    .await;
                    if let Err(failure) = switch_res {
                        c.compaction_model_restore = None;
                        let _ = self
                            .change(|saved| {
                                if let Some(current) = saved.conversations.get_mut(&id) {
                                    current.compaction_model_restore = None;
                                }
                                Ok(())
                            })
                            .await;
                        if !original_model.is_empty() {
                            let _ = process
                                .control(
                                    json!({"subtype":"set_model","model":original_model}),
                                    Some(authorization),
                                )
                                .await;
                        }
                        return Err(failure);
                    }
                    switched_restore = Some(restore);
                }
            }
        }
        let expected_goal = (action == "updateGoal").then_some(&c.native_control["goal"]);
        let dispatched = self
            .dispatch_native_command(
                c,
                process,
                name,
                argument,
                expected_goal,
                authorization,
                effective_command_id.as_deref(),
            )
            .await;
        if dispatched.is_ok() && action == "setGoal" && c.unread {
            let id = c.id.clone();
            let _ = self
                .change(|saved| {
                    if let Some(current) = saved.conversations.get_mut(&id) {
                        current.unread = false;
                    }
                    Ok(())
                })
                .await;
            c.unread = false;
        }
        if dispatched.is_err() && switched_restore.is_some() {
            // /compact 未发出时立刻切回原模型，不能停留在压缩模型。
            let _ = self
                .restore_compaction_model_if_needed(c, process, Some(authorization))
                .await;
        }
        dispatched
    }
}

/// 压缩请求是否明确带了模型或思考深度选择，带了才需要先于 /compact 应用；
/// 空字符串模型不算选择，思考深度的显式空字符串表示恢复默认，仍算选择（与发送消息一致）。
fn compact_requests_model_choice(action: &str, payload: &Value) -> bool {
    action == "compact"
        && (payload["model"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
            || payload["reasoningEffort"].is_string())
}

/// 压缩请求里需要等待结果的设置名：明确带了模型才等模型，明确带了思考深度（含显式空值）才等思考深度。
fn compact_setting_names(action: &str, payload: &Value) -> Vec<&'static str> {
    if action != "compact" {
        return vec![];
    }
    let mut names = vec![];
    if payload["model"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
    {
        names.push("model");
    }
    if payload["reasoningEffort"].is_string() {
        names.push("effort");
    }
    names
}

fn setting_change_id(change: &Value) -> String {
    change["id"].as_str().unwrap_or_default().to_owned()
}

#[derive(Debug, PartialEq)]
enum SettingSwitch {
    /// 已生效，或这次请求没有产生新的切换（选择与当前设置相同）。
    Done,
    /// 命令已交给原生，尚未看到结果。
    Waiting,
    /// 原生弹出确认框，等用户选择。
    NeedsConfirmation,
    /// 用户拒绝了本次切换。
    Rejected,
}

/// 判断本次请求触发的设置切换进展。`before` 是请求前该设置最近一次变更的 ID：
/// 同一 ID 且已结束的记录是更早的结果，不能当作本次切换的结论；每次新切换都会生成新 ID。
fn setting_switch_state(before: &str, change: &Value) -> SettingSwitch {
    let fresh = change["id"].as_str().is_some_and(|id| id != before);
    match change["state"].as_str() {
        Some("pending") => SettingSwitch::Waiting,
        Some("confirmation" | "confirming") => SettingSwitch::NeedsConfirmation,
        Some("rejected") if fresh => SettingSwitch::Rejected,
        _ => SettingSwitch::Done,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "显式提供 Elves 现有索引，仅回放指定测试 WSL 用户的压缩字段"]
    fn replays_test_wsl_compaction_controls() {
        let path = std::env::var_os("ELVES_TEST_CLAUDE_CONTROLS").unwrap();
        let root: Value = serde_json::from_reader(std::fs::File::open(path).unwrap()).unwrap();
        let rows = &root["conversations"];
        let mut counts = [0; 4];
        for c in rows
            .as_object()
            .into_iter()
            .flat_map(|s| s.values())
            .chain(rows.as_array().into_iter().flatten())
            .filter(|c| {
                c["config"]["distribution"] == TEST_WSL_DISTRIBUTION
                    && c["config"]["user"] == "elves-test"
            })
        {
            for e in c["nativeControl"]["compactionEvents"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|e| e["status"] == "completed")
            {
                let item = compaction_item(e).unwrap();
                counts[0] += 1;
                counts[1] += usize::from(item["recordedAtMs"].is_u64());
                counts[2] += usize::from(item["compactionModel"].is_string());
                counts[3] += usize::from(item["durationMs"].is_u64());
            }
        }
        assert!(counts[0] > 0 && counts[0] == counts[1]);
        eprintln!("测试 WSL 历史压缩条数/记录时间/型号/耗时：{counts:?}");
    }

    #[test]
    fn compaction_item_preserves_only_explicit_native_model() {
        let event = json!({"id":"compact","status":"completed","compactionModel":"actual-compression-model"});
        assert_eq!(
            compaction_item(&event).unwrap()["compactionModel"],
            "actual-compression-model"
        );
        for model in [
            Value::Null,
            json!(""),
            json!("invalid\nmodel"),
            json!("x".repeat(201)),
        ] {
            let mut invalid = event.clone();
            invalid["compactionModel"] = model;
            assert!(compaction_item(&invalid).unwrap()["compactionModel"].is_null());
        }
    }

    #[test]
    fn compact_applies_the_selected_model_only_when_the_request_chooses_one() {
        assert!(compact_requests_model_choice(
            "compact",
            &json!({"threadId":"t","model":"claude-haiku-5-5"})
        ));
        assert!(compact_requests_model_choice(
            "compact",
            &json!({"threadId":"t","reasoningEffort":"high"})
        ));
        assert!(compact_requests_model_choice(
            "compact",
            &json!({"threadId":"t","reasoningEffort":""})
        ));
        // 普通压缩不带选择：不依赖模型目录，也不发多余的 /model。
        assert!(!compact_requests_model_choice(
            "compact",
            &json!({"threadId":"t"})
        ));
        assert!(!compact_requests_model_choice(
            "compact",
            &json!({"threadId":"t","model":""})
        ));
        // 其他命令沿用各自既有的处理，不由这个判断接管。
        assert!(!compact_requests_model_choice(
            "setGoal",
            &json!({"threadId":"t","model":"claude-haiku-5-5"})
        ));
        assert_eq!(
            compact_setting_names(
                "compact",
                &json!({"model":"claude-haiku-5-5","reasoningEffort":"high"})
            ),
            ["model", "effort"]
        );
        assert_eq!(
            compact_setting_names("compact", &json!({"reasoningEffort":""})),
            ["effort"]
        );
        assert!(compact_setting_names("compact", &json!({"threadId":"t"})).is_empty());
        assert!(compact_setting_names("setGoal", &json!({"model":"m"})).is_empty());
    }

    #[test]
    fn compaction_waits_for_the_setting_switch_it_triggered() {
        let change = |id: &str, state: &str| json!({"id":id,"state":state});
        // 命令已交给原生但没有结果：继续等。
        assert_eq!(
            setting_switch_state("old", &change("new", "pending")),
            SettingSwitch::Waiting
        );
        // 原生弹出“Switch model?”确认框：不发 /compact，等用户处理。
        for state in ["confirmation", "confirming"] {
            assert_eq!(
                setting_switch_state("old", &change("new", state)),
                SettingSwitch::NeedsConfirmation
            );
        }
        // 本次切换生效 / 被拒绝。
        assert_eq!(
            setting_switch_state("old", &change("new", "applied")),
            SettingSwitch::Done
        );
        assert_eq!(
            setting_switch_state("old", &change("new", "rejected")),
            SettingSwitch::Rejected
        );
        // 更早的拒绝记录（同一 ID）不能阻断没有产生新切换的压缩。
        assert_eq!(
            setting_switch_state("old", &change("old", "rejected")),
            SettingSwitch::Done
        );
        assert_eq!(
            setting_switch_state("old", &change("old", "applied")),
            SettingSwitch::Done
        );
        // 选择与当前设置相同、没有任何切换记录。
        assert_eq!(setting_switch_state("", &Value::Null), SettingSwitch::Done);
        // 重复点击时同一条切换仍在等待确认，不会因为 ID 相同而被当成旧记录。
        assert_eq!(
            setting_switch_state("same", &change("same", "confirmation")),
            SettingSwitch::NeedsConfirmation
        );
    }
}
