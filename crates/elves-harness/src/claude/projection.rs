//! Claude 原生历史、Token 统计与流式帧投影纯函数。

use elves_protocol_types::{ContentPartMut, ContentPartRef, FrameMut, ItemRef, TurnMut, TurnRef};

use super::*;

pub(super) fn shared_history_has_new_content<T: std::borrow::Borrow<Value>>(
    previous: &[T],
    current: &[Value],
) -> bool {
    fn user_content_changed(old: &Value, current: &Value) -> bool {
        use std::borrow::Cow;
        use std::collections::HashSet;
        let accepted: Vec<_> = [old, current]
            .into_iter()
            .flat_map(|item| item["content"].as_array().into_iter().flatten())
            .filter(|part| part["type"] == "image" && ContentPartRef::new(part).has_native_path())
            .collect();
        let paths: HashSet<_> = accepted
            .iter()
            .filter_map(|image| ContentPartRef::new(image).native_path())
            .map(|path| format!("@{path}"))
            .collect();
        let urls: HashSet<_> = accepted
            .iter()
            .filter_map(|image| image["url"].as_str())
            .collect();
        fn visible<'a>(
            item: &'a Value,
            paths: &HashSet<String>,
            urls: &HashSet<&str>,
        ) -> Vec<Cow<'a, Value>> {
            item["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|part| {
                    // 用户要求修复历史缺图/隐藏上传路径不重置未读；已受理原图及内部关联元数据不是新增正文。
                    if part["type"] == "image"
                        && (ContentPartRef::new(part).has_native_path()
                            || part["url"].as_str().is_some_and(|url| urls.contains(url)))
                    {
                        return None;
                    }
                    if let Some(text) = part["text"].as_str() {
                        let text = text
                            .lines()
                            .filter(|line| !paths.contains(*line))
                            .collect::<Vec<_>>()
                            .join("\n");
                        if text.is_empty() {
                            return None;
                        }
                        if part["text"] != text {
                            let mut part = part.clone();
                            part["text"] = json!(text);
                            return Some(Cow::Owned(part));
                        }
                    }
                    Some(Cow::Borrowed(part))
                })
                .collect()
        }
        visible(old, &paths, &urls) != visible(current, &paths, &urls)
    }
    fn items<U: std::borrow::Borrow<Value>>(turns: &[U]) -> HashMap<(&str, &str, &str), &Value> {
        let mut result = HashMap::new();
        for turn in turns {
            let turn = turn.borrow();
            // 原生用户 UUID 不随网页 client ID 补齐或连接代次改变；不能用展示轮次 ID 判断新消息。
            let native_user = TurnRef::new(turn)
                .native_user_id()
                .or_else(|| turn["id"].as_str())
                .unwrap_or("");
            for item in turn["items"].as_array().into_iter().flatten() {
                let kind = match item["type"].as_str().unwrap_or("") {
                    // 用户要求升级后旧历史保持已读：续跑行只是同一原生通知的新展示，身份不能随投影类型变化。
                    "backgroundTaskContinuation" => "claudeTaskNotification",
                    kind => kind,
                };
                // 补回历史配置变更提示不算新回复；CLI 重复同步同一配置也不能制造未读消息。
                if kind == "modelChanged" && item["source"] == "claude"
                    || item["remoteCompactionLifecycle"] == true
                    || kind == "error"
                        && item["id"]
                            .as_str()
                            .is_some_and(|id| id.starts_with("native-retry-"))
                {
                    // 原生压缩与瞬态重连状态变化不是新回复；重连补回状态行不能让已读会话反复变成未读。
                    continue;
                }
                let id = if kind == "userMessage" {
                    ""
                } else {
                    item["id"].as_str().unwrap_or("")
                };
                // 用户要求过滤旧摘要后恢复工具/回复归属不重新置未读；非用户项用原生消息/工具 ID，不能绑定错误的旧轮次。
                let owner = if kind == "userMessage" || id.is_empty() {
                    native_user
                } else {
                    ""
                };
                result.insert((owner, kind, id), item);
            }
            if !turn["error"].is_null() {
                result.insert((native_user, "turnError", ""), &turn["error"]);
            }
        }
        result
    }
    let previous_agent_texts: std::collections::HashSet<(&str, &str)> = previous
        .iter()
        .flat_map(|turn| {
            let turn = turn.borrow();
            let native_user = TurnRef::new(turn)
                .native_user_id()
                .or_else(|| turn["id"].as_str())
                .unwrap_or("");
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| item["type"] == "agentMessage")
                .filter_map(move |item| {
                    item["text"]
                        .as_str()
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(|text| (native_user, text))
                })
        })
        .collect();
    let previous = items(previous);
    let previous_task_summaries: std::collections::HashSet<_> = previous
        .values()
        .filter(|item| {
            matches!(
                item["type"].as_str(),
                Some("claudeTaskNotification" | "backgroundTaskContinuation")
            )
        })
        .filter_map(|item| {
            Some((
                item["taskId"].as_str().filter(|id| !id.is_empty())?,
                item["summary"].as_str()?,
            ))
        })
        .collect();
    items(current).into_iter().any(|(key, item)| {
        if key.1 == "turnError"
            && !previous.contains_key(&key)
            && item["message"]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .is_some_and(|text| previous_agent_texts.contains(&(key.0, text)))
        {
            // 升级后旧版把 API 错误落为 agentMessage 的历史重投影为 turn.error，不制造未读复活。
            return false;
        }
        previous.get(&key).is_none_or(|old| {
            // 用户要求已读不因离线、重连恢复蓝点；后台运行/未知状态是观察元数据，不是新增正文。
            // 仅忽略状态字段，真实新增工具输出及任务完成通知仍沿用内容与消息身份判断。
            ItemRef::new(item)
                .unread_content_fields()
                .any(|(field, value)| {
                    if key.1 == "claudeTaskNotification" && field == "type" {
                        false
                    } else if field == "backgroundSummary"
                        && item["backgroundTaskId"]
                            .as_str()
                            .zip(value.as_str())
                            .is_some_and(|entry| previous_task_summaries.contains(&entry))
                    {
                        // 摘要从已读的原生通知补到原命令上，不是新输出；不同摘要及真正新增通知仍提示未读。
                        false
                    } else if key.1 == "userMessage" && field == "content" {
                        user_content_changed(old, item)
                    } else {
                        old.get(field) != Some(value)
                    }
                })
        })
    })
}

fn index_turns_by_native_user_id<'a, T: std::borrow::Borrow<Value>>(
    turns: &'a [T],
) -> HashMap<&'a str, &'a Value> {
    turns
        .iter()
        .filter_map(|turn_item| {
            let turn = turn_item.borrow();
            TurnRef::new(turn).native_user_id().map(|id| (id, turn))
        })
        .collect()
}

pub(super) fn repaired_history_baseline<T: std::borrow::Borrow<Value>>(
    previous: &[T],
    frame: &Value,
) -> Option<Vec<Value>> {
    let rows = frame["messages"].as_array()?;
    let users = index_turns_by_native_user_id(previous);
    if !rows.iter().any(|row| {
        (row["isCompactSummary"] == true
            || row["isVisibleInTranscriptOnly"] == true
            || native_interruption(row).is_some())
            && row["uuid"]
                .as_str()
                .is_some_and(|id| users.contains_key(id))
    }) {
        return None;
    }
    // 用户要求内部摘要/中断假消息修复不误报未读：只修复原快照已见消息之前的归属，其后的真正新内容仍正常判断。
    let item_ids: std::collections::HashSet<_> = previous
        .iter()
        .flat_map(|turn| turn.borrow()["items"].as_array().into_iter().flatten())
        .filter_map(|item| item["id"].as_str())
        .collect();
    let mut last_user = "";
    let mut boundary = None;
    for (index, row) in rows.iter().enumerate() {
        if row["type"] == "user"
            && row["isMeta"] != true
            && native_interruption(row).is_none()
            && (row["message"]["content"].is_string()
                || row["message"]["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|part| part["type"] != "tool_result")))
        {
            last_user = row["uuid"].as_str().unwrap_or("");
            if users.contains_key(last_user) {
                boundary = Some(index);
            }
        }
        if row["type"] == "assistant"
            && row["message"]["content"].as_array().is_some_and(|parts| {
                parts.iter().enumerate().any(|(block, part)| {
                    part["id"].as_str().is_some_and(|id| item_ids.contains(id))
                        || item_ids.contains(
                            format!(
                                "{}-{}",
                                row["message"]["id"].as_str().unwrap_or("assistant"),
                                row["apiBlockIndex"].as_u64().unwrap_or(0) + block as u64
                            )
                            .as_str(),
                        )
                })
            })
            || row["subtype"] == "turn_duration"
                && users
                    .get(last_user)
                    .is_some_and(|turn| TurnRef::new(turn).native_done())
        {
            boundary = Some(index);
        }
    }
    let mut repaired: Vec<Value> = previous.iter().map(|t| t.borrow().clone()).collect();
    for row in &rows[..=boundary?] {
        if row["type"] != "user" {
            continue;
        }
        for turn in &mut repaired {
            project_frame(turn, row);
        }
    }
    Some(repaired)
}

pub(super) fn model_context_capacity(model: &str, initialization: &Value) -> (Option<u64>, Value) {
    if model.is_empty() {
        return (None, Value::Null);
    }
    // 用户要求模型上下文优先；读取不到时，使用同一模型的配置压缩窗口作为容量，不额外折算提前压缩比例。
    let native = &initialization["contextConfiguration"]["native"];
    if native["model"] == model
        && let Some(capacity) = native["context_window_size"]
            .as_u64()
            .filter(|value| *value > 0 && *value <= 9007199254740991)
    {
        return (
            Some(capacity),
            json!({"kind":"native","key":"context_window.context_window_size","model":model}),
        );
    }
    if let Some(capacity) = initialization["modelUsage"][model]["contextWindow"]
        .as_u64()
        .filter(|value| *value > 0 && *value <= 9007199254740991)
    {
        return (
            Some(capacity),
            json!({"kind":"native","key":"modelUsage.contextWindow","model":model}),
        );
    }
    let entry = initialization["models"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["value"] == model || entry["resolvedModel"] == model);
    if let Some((capacity, key)) = entry.and_then(|entry| {
        entry["contextWindow"]
            .as_u64()
            .filter(|value| *value > 0)
            .map(|value| (value, "contextWindow"))
            .or_else(|| {
                entry["runtime"]["max_input_tokens"]
                    .as_u64()
                    .filter(|value| *value > 0)
                    .map(|value| (value, "runtime.max_input_tokens"))
            })
    }) {
        return (
            Some(capacity),
            json!({"kind":"native","key":key,"model":model}),
        );
    }
    let context = &initialization["contextConfiguration"];
    if context["model"] == model
        && let Some(capacity) = context["compaction"]["windowTokens"]
            .as_u64()
            .filter(|value| *value > 0 && *value <= 9007199254740991)
    {
        return (
            Some(capacity),
            json!({"kind":"configuration","key":"compaction.windowTokens","model":model}),
        );
    }
    (None, Value::Null)
}

pub(super) fn apply_compact_boundary(usage: &mut Value, row: &Value) {
    let post = row["compactMetadata"]["postTokens"]
        .as_u64()
        .or_else(|| row["compact_metadata"]["post_tokens"].as_u64());
    crate::compaction_facts::update_context(usage, post);
    if usage.is_object() {
        usage["messageId"] = row["uuid"].clone();
        usage["source"] = json!("claude-native-compaction");
    }
}

pub(super) fn native_token_usage(messages: &[Value], initialization: &Value) -> Value {
    let mut compacted = None;
    for row in messages.iter().rev() {
        if row["subtype"] == "compact_boundary" {
            // 只认最近的压缩边界。继续往前仅为确定原会话的模型容量，不借用旧请求或更早的 postTokens。
            compacted.get_or_insert(row);
            continue;
        }
        let message = &row["message"];
        if row["type"] != "assistant"
            || row["isUnmetered"] == true
            || row["isApiErrorMessage"] == true
            || message["model"] == "<synthetic>"
        {
            continue;
        }
        let raw = &message["usage"];
        if !raw.is_object() || !raw["input_tokens"].is_u64() {
            continue;
        }
        let count = |usage: &Value, key: &str| usage.get(key).map_or(Some(0), Value::as_u64);
        // 原版 2.1.322 的 x9e/Ice/HHr 取最后 assistant 请求；缓存读写计入输入，output 不进入上下文百分比，分块绝不相加。
        let usage = raw["iterations"]
            .as_array()
            .filter(|_| {
                [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                ]
                .iter()
                .filter_map(|key| count(raw, key))
                .any(|value| value > 0)
            })
            .and_then(|iterations| {
                iterations.iter().rev().find(|iteration| {
                    !matches!(
                        iteration["type"].as_str(),
                        Some("advisor_message" | "compaction")
                    )
                })
            })
            .filter(|iteration| {
                matches!(
                    iteration["type"].as_str(),
                    Some("message" | "fallback_message")
                ) && [
                    "input_tokens",
                    "output_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                ]
                .iter()
                .all(|key| iteration[*key].is_u64())
                    && [
                        "input_tokens",
                        "cache_read_input_tokens",
                        "cache_creation_input_tokens",
                    ]
                    .iter()
                    .any(|key| iteration[*key].as_u64().unwrap_or(0) > 0)
            })
            .unwrap_or(raw);
        let (Some(input), Some(read), Some(created), Some(output)) = (
            count(usage, "input_tokens"),
            count(usage, "cache_read_input_tokens"),
            count(usage, "cache_creation_input_tokens"),
            count(usage, "output_tokens"),
        ) else {
            continue;
        };
        let Some(total) = input
            .checked_add(read)
            .and_then(|value| value.checked_add(created))
        else {
            continue;
        };
        let model = message["model"].as_str().unwrap_or("");
        let (capacity, capacity_source) = model_context_capacity(model, initialization);
        let mut result = json!({"modelContextWindow":capacity,"modelContextWindowSource":capacity_source,"model":model,"source":"claude-native-usage",
            "messageId":message["id"],"last":{"totalTokens":total,"inputTokens":input,
            "cachedInputTokens":read,"cacheCreationInputTokens":created,"outputTokens":output}});
        let context = &initialization["contextConfiguration"];
        let native = &context["native"];
        // 原生百分比必须对应同一模型、同一次输入占用；旧 statusline 只提供容量，不覆盖新请求的百分比。
        let current = &native["current_usage"];
        let current_total = current["input_tokens"].as_u64().and_then(|input| {
            input
                .checked_add(current["cache_read_input_tokens"].as_u64()?)?
                .checked_add(current["cache_creation_input_tokens"].as_u64()?)
        });
        if capacity.is_some()
            && result["modelContextWindowSource"]["key"] == "context_window.context_window_size"
            && native["model"] == model
            && current_total == Some(total)
            && let Some(percentage) = native["used_percentage"]
                .as_f64()
                .filter(|value| value.is_finite() && *value >= 0.0 && *value <= 100.0)
        {
            result["usedPercentage"] = json!(percentage);
        }
        if context["model"] == model {
            let mut compaction = json!({});
            for (key, max) in [
                ("windowTokens", 9007199254740991_u64),
                ("triggerPercent", 100),
            ] {
                if let Some(value) = context["compaction"][key]
                    .as_u64()
                    .filter(|value| *value > 0 && *value <= max)
                {
                    compaction[key] = json!(value);
                }
            }
            if compaction
                .as_object()
                .is_some_and(|value| !value.is_empty())
            {
                result["compaction"] = compaction;
            }
        }
        if let Some(boundary) = compacted {
            apply_compact_boundary(&mut result, boundary);
        }
        return result;
    }
    if let Some(boundary) = compacted {
        let model = initialization["contextConfiguration"]["model"]
            .as_str()
            .unwrap_or("");
        let (capacity, source) = model_context_capacity(model, initialization);
        let mut result =
            json!({"model":model,"modelContextWindow":capacity,"modelContextWindowSource":source});
        apply_compact_boundary(&mut result, boundary);
        return result;
    }
    Value::Null
}

pub(super) fn restore_shared_images<T: std::borrow::Borrow<Value>>(
    previous: &[T],
    current: &mut [Value],
) {
    // 用户要求重连不丢已受理原图：原图文件暂不可读时复用已持久化的图片；不把全历史 Base64 再塞进 initialize 控制帧。
    let old_turns = index_turns_by_native_user_id(previous);
    for turn in current {
        let Some(old) = TurnRef::new(turn)
            .native_user_id()
            .and_then(|native| old_turns.get(native))
        else {
            continue;
        };
        let Some(parts) = turn["items"]
            .as_array_mut()
            .and_then(|items| items.iter_mut().find(|item| item["type"] == "userMessage"))
            .and_then(|item| item["content"].as_array_mut())
        else {
            continue;
        };
        let images: Vec<_> = old["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["type"] == "userMessage")
            .flat_map(|item| item["content"].as_array().into_iter().flatten())
            .filter(|image| {
                image["type"] == "image" && ContentPartRef::new(image).has_native_path()
            })
            .collect();
        if images.is_empty() {
            continue;
        }
        // 原生仅转录部分附件且原图暂不可读时，先去掉对应副本，再按已受理顺序恢复，避免第八张重复成第九张。
        parts.retain(|part| {
            !images.iter().any(|image| {
                let part_ref = ContentPartRef::new(part);
                let image_ref = ContentPartRef::new(image);
                part["type"] == "image"
                    && (part_ref.native_path() == image_ref.native_path()
                        || part_ref.native_path_value().is_none_or(Value::is_null)
                            && part["url"] == image["url"])
            })
        });
        let at = parts
            .iter()
            .position(|part| part["type"] == "image")
            .unwrap_or(parts.len());
        parts.splice(at..at, images.into_iter().cloned());
    }
}

pub(crate) fn interruption_response_id<'a>(row: &'a Value, field: &str) -> Option<&'a str> {
    row.get(field)
        .and_then(|v| v.get("responseId"))
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
}

pub(super) fn native_interruption(row: &Value) -> Option<(&str, &str)> {
    // 用户要求只修正经原生元数据确认的中断，不能误删用户引用或仅文字相同的消息。
    // 工具中断可能缺少直接回复 ID；连接端必须先核对同一原生 prompt、工具拒绝结果及调用链再提供关联。
    if row["type"] != "user" {
        return None;
    }
    let response = row["interruptedMessageId"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .or_else(|| interruption_response_id(row, "nativeToolInterruption"))
        // SDK 传输用 interrupt 中止回复时，读取器核对原生元数据（见 claude_shared.py native_sdk_interruption）后给出的证据。
        .or_else(|| interruption_response_id(row, "nativeSdkInterruption"))?;
    let content = row["message"]["content"].as_array()?;
    if content.len() != 1 || content[0]["type"] != "text" {
        return None;
    }
    let text = content[0]["text"].as_str()?;
    matches!(
        text.trim(),
        "[Request interrupted by user]" | "[Request interrupted by user for tool use]"
    )
    .then_some((response, text))
}

pub(super) fn native_response_placeholder(row: &Value) -> bool {
    // 只有原生合成且明确非 API 错误的占位回复不展示；真实模型同名正文和所有错误信息继续保留。
    row["type"] == "assistant"
        && row["message"]["model"] == "<synthetic>"
        && row["isApiErrorMessage"] == false
        && row["message"]["content"].as_array().is_some_and(|parts| {
            parts.len() == 1
                && parts[0]["type"] == "text"
                && parts[0]["text"]
                    .as_str()
                    .is_some_and(|text| text.trim() == "No response requested.")
        })
}

pub(super) fn native_setting_control(row: &Value) -> bool {
    ["nativeSettingCommand", "nativeSettingOutput"]
        .into_iter()
        .any(|field| {
            matches!(row[field]["name"].as_str(), Some("model" | "effort"))
                && row[field]["value"].is_string()
        })
}

pub(super) fn project_shared_setting_changes(
    frame: &Value,
    turns: &mut [Value],
    owners: &HashMap<&str, usize>,
) {
    let mut previous_model: Option<String> = None;
    let mut previous_effort: Option<String> = None;
    let mut observed_turns = std::collections::HashSet::new();
    for row in frame["messages"].as_array().into_iter().flatten() {
        // 用户要求按首次实际使用新配置的位置显示变更；启动参数也会生效，不能只靠晚到的斜杠命令。
        if row["type"] != "assistant"
            || row["isApiErrorMessage"] == true
            || row["message"]["model"] == "<synthetic>"
        {
            continue;
        }
        let model = row["requestedModel"]
            .as_str()
            .filter(|value| !value.is_empty())
            .or_else(|| {
                row["message"]["model"]
                    .as_str()
                    .filter(|value| !value.is_empty())
            });
        let effort = row["effort"].as_str().filter(|value| !value.is_empty());
        if model.is_none() && effort.is_none() {
            continue;
        }
        let model_changed = previous_model
            .as_deref()
            .zip(model)
            .is_some_and(|(previous, current)| previous != current);
        let effort_changed = previous_effort
            .as_deref()
            .zip(effort)
            .is_some_and(|(previous, current)| previous != current);
        let owner = row["uuid"]
            .as_str()
            .and_then(|id| owners.get(id))
            .or_else(|| row["message"]["id"].as_str().and_then(|id| owners.get(id)))
            .copied();
        let first_request = owner.is_some_and(|index| observed_turns.insert(index));
        if (model_changed || effort_changed)
            && let Some(turn) = owner.and_then(|index| turns.get_mut(index))
        {
            let native_user = TurnRef::new(turn).native_user_id().unwrap_or("").to_owned();
            let response = row["message"]["id"]
                .as_str()
                .or_else(|| row["uuid"].as_str())
                .unwrap_or("request");
            if let Some(items) = turn["items"].as_array_mut() {
                let input = items.iter().position(|item| item["type"] == "userMessage");
                let prefix = format!("{response}-");
                let tool_ids: Vec<_> = row["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "tool_use")
                    .filter_map(|block| block["id"].as_str())
                    .collect();
                let position = if first_request {
                    input
                } else {
                    items.iter().position(|item| {
                        item["id"]
                            .as_str()
                            .is_some_and(|id| id.starts_with(&prefix) || tool_ids.contains(&id))
                    })
                }
                .unwrap_or(items.len());
                let before = items.get(position).map(|item| item["id"].clone());
                items.insert(
                    position,
                    json!({
                        "id":format!("claude-settings:{native_user}:{response}"),
                        "type":"modelChanged","source":"claude","status":"completed",
                        "fromModel":previous_model,"toModel":model.or(previous_model.as_deref()),
                        "fromEffort":previous_effort,"toEffort":effort,
                        "beforeItemId":before,"remoteInlineEvent":!first_request,
                        "startedAtMs":row["timestampMs"]
                    }),
                );
            }
        }
        if let Some(model) = model {
            previous_model = Some(model.to_owned());
            if model_changed {
                previous_effort = effort.map(str::to_owned);
            }
        }
        if let Some(effort) = effort {
            previous_effort = Some(effort.to_owned());
        }
    }
}

pub(super) fn project_shared_history(frame: &Value, generation: &str) -> Vec<Value> {
    project_anchored_history(frame, generation).0
}

pub(super) fn project_anchored_history<'a>(
    frame: &'a Value,
    generation: &str,
) -> (
    Vec<Value>,
    Option<native_controls::CompactionAnchor>,
    std::collections::HashSet<&'a str>,
) {
    let mut projector = AnchoredHistoryProjector::new(frame, generation);
    for row in frame["messages"].as_array().into_iter().flatten() {
        projector.observe_row(row);
    }
    projector.settle_latest_turn_status();
    projector.finalize_turns();
    projector.finish()
}

struct AnchoredHistoryProjector<'a, 'g> {
    frame: &'a Value,
    generation: &'g str,
    compactions: &'a [Value],
    ended_anchors: std::collections::HashSet<String>,
    verify_replies: bool,
    turns: Vec<Value>,
    native_owners: HashMap<&'a str, usize>,
    native_positions: HashMap<String, (usize, String)>,
    previous_native_anchor: Option<String>,
    reply_evidence: remote_queue::ReplyEvidence<'a>,
    web_image_paths: std::collections::HashSet<String>,
}

impl<'a, 'g> AnchoredHistoryProjector<'a, 'g> {
    fn new(frame: &'a Value, generation: &'g str) -> Self {
        // 用户要求压缩起止位置统一（触发即定锚、压缩中与压缩后同位）：
        // 除正常 turn_duration 外，API 错误终态行（isApiErrorMessage）与原生中断行（native_interruption）
        // 同样标志着本轮已闭合结束，随后触发的压缩必须落在该轮报错/已停止与任务清单之后（afterTurn = true）。
        let ended_anchors = frame["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| {
                row["subtype"] == "turn_duration"
                    || (row["type"] == "assistant" && row["isApiErrorMessage"] == true)
                    || native_interruption(row).is_some()
            })
            .filter_map(|row| row["uuid"].as_str().map(str::to_owned))
            .collect::<std::collections::HashSet<_>>();
        let compactions = frame["native_control"]["compactionEvents"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        Self {
            frame,
            generation,
            compactions,
            ended_anchors,
            verify_replies: remote_queue::ReplyEvidence::can_confirm(frame, generation),
            turns: Vec::new(),
            native_owners: HashMap::new(),
            native_positions: HashMap::new(),
            previous_native_anchor: None,
            reply_evidence: remote_queue::ReplyEvidence::default(),
            web_image_paths: std::collections::HashSet::new(),
        }
    }

    fn push_synthetic_completed_turn(
        &mut self,
        turn_id: String,
        item: Value,
        native_user_id: Value,
    ) {
        let mut turn = json!({
            "id": turn_id,
            "status": "completed",
            "itemsComplete": true,
            "items": [item],
        });
        {
            let mut turn_mut = TurnMut::new(&mut turn);
            turn_mut.set_native_user_id(native_user_id);
            turn_mut.set_native_done(true);
        }
        self.turns.push(turn);
    }

    /// 消费单条原生历史行：按事件类型分派至专用投影分支，并更新轮次归属与锚点索引。
    fn observe_row(&mut self, row: &'a Value) {
        let agent_notification = subagents::observe_notification(&mut self.turns, row);
        // 先按通知保留后续原生回复的归属；仅通知本身不能作为正文“自动继续”的证据。
        if row["nativeTaskNotification"].is_object() {
            if let Some((index, item_id)) =
                tools::push_notification(&mut self.turns, row, self.generation)
                && let Some(id) = row["uuid"].as_str()
            {
                self.native_owners.insert(id, index);
                self.native_positions
                    .insert(id.to_owned(), (index, item_id));
            }
            return;
        }
        if agent_notification {
            return;
        }
        // 终端本地斜杠命令与原生系统提示以事件行附在当前轮次末尾，不制造用户气泡、不可编辑。
        if let Some(item) = tools::event_item(row) {
            let item_id = item["id"].as_str().unwrap_or_default().to_owned();
            match self.turns.last_mut() {
                Some(turn) => {
                    if let Some(items) = turn["items"].as_array_mut() {
                        items.push(item);
                    }
                }
                None => self.push_synthetic_completed_turn(
                    format!("event-{item_id}"),
                    item,
                    row["uuid"].clone(),
                ),
            }
            if let Some(id) = row["uuid"].as_str() {
                let idx = self.turns.len() - 1;
                self.native_owners.insert(id, idx);
                self.native_positions.insert(id.to_owned(), (idx, item_id));
            }
            return;
        }
        if tools::attach_local_output(&mut self.turns, row) {
            return;
        }
        if row["nativeControlOutput"].is_object() {
            return;
        }
        if row["attachment"]["type"] == "goal_status" {
            self.project_goal_status_row(row);
            return;
        }
        if row["subtype"] == "compact_boundary" {
            self.project_compact_boundary_row(row);
            return;
        }
        // 连接端按原生控制记录标记模型/等级命令和成对回显；用户手写相同标签仍是普通消息。
        if native_setting_control(row) {
            return;
        }
        // 用户要求仅按原生元数据隐藏自动压缩内部摘要，不修改 JSONL，也不按英文前缀误删真实用户引用。
        if row["type"] == "user"
            && (row["isCompactSummary"] == true || row["isVisibleInTranscriptOnly"] == true)
        {
            return;
        }
        if let Some((response, text)) = native_interruption(row) {
            self.project_native_interruption_row(row, response, text);
            return;
        }
        if native_response_placeholder(row) {
            return;
        }
        let mut content = row["message"]["content"].clone();
        if row["nativeControlCommand"].is_object() {
            let command = &row["nativeControlCommand"];
            let value = command["value"].as_str().unwrap_or("");
            if command["name"] != "goal"
                || value.is_empty()
                || ["clear", "stop", "off", "reset", "none", "cancel"]
                    .contains(&value.to_ascii_lowercase().as_str())
            {
                return;
            }
            // 原生接受后只展示一条目标正文，控制 XML 与回显不制造重复用户消息。
            content = json!(value);
        }
        if let Some(text) = content.as_str() {
            content = json!([{"type":"text","text":text}]);
        }
        let is_user = row["type"] == "user"
            && row["isMeta"] != true
            && content.as_array().is_some_and(|parts| {
                !parts.is_empty() && parts.iter().any(|p| p["type"] != "tool_result")
            });
        if is_user {
            self.project_user_turn(row, content);
        } else {
            self.project_turn_body_row(row, content);
        }
        self.record_row_anchor(row, is_user);
    }

    fn project_goal_status_row(&mut self, row: &'a Value) {
        // 用户要求（2026-12-09）：Claude 原生目标自动达成（非 sentinel 且 met=true）在会话流中投影为
        // 统一 `goalCompleted` 事件行（方案 A）；手动 `/goal clear` 产生的 sentinel=true 记录仍跳过，绝不误报目标达成。
        let att = &row["attachment"];
        if att["sentinel"] == true || att["met"] != true {
            return;
        }
        let cond = att["condition"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        // 避免同一轮内连续重复写入的同目标 `met=true` 评估附件投影出多条重复的 `goalCompleted` 事件行。
        let duplicate_in_last_turn = self.turns.last().is_some_and(|turn| {
            turn["items"].as_array().is_some_and(|items| {
                items.iter().rev().any(|existing| {
                    existing["type"] == "goalCompleted"
                        && existing["backend"] == "claude"
                        && existing["objective"].as_str() == cond
                })
            })
        });
        if duplicate_in_last_turn {
            return;
        }
        let native_uuid = row["uuid"].as_str().unwrap_or_default();
        let fallback_seq = self.turns.len();
        let item_id = if native_uuid.is_empty() {
            format!("claude-goal-{fallback_seq}")
        } else {
            format!("claude-goal-{native_uuid}")
        };
        let duration_ms = att["durationMs"]
            .as_u64()
            .or_else(|| {
                att["durationMs"]
                    .as_f64()
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .map(|v| v.round() as u64)
            })
            .filter(|&ms| ms > 0);
        let item = crate::service_history::build_goal_completed_item(
            crate::service_history::GoalCompletedSpec {
                id: item_id,
                backend: "claude",
                outcome: "completed",
                objective: cond,
                reason: att["reason"].as_str(),
                completed_at_ms: row["timestampMs"].as_u64(),
                duration_ms,
                duration_source: duration_ms.map(|_| "native"),
                tokens_used: att["tokens"].as_u64(),
                iterations: att["iterations"].as_u64(),
                goal_created_at: None,
            },
        );
        let event_id = item["id"].as_str().unwrap_or_default().to_owned();
        if let Some(turn) = self.turns.last_mut() {
            if let Some(items) = turn["items"].as_array_mut() {
                items.push(item);
            }
        } else {
            let turn_id = if native_uuid.is_empty() {
                format!("goal-{fallback_seq}")
            } else {
                format!("goal-{native_uuid}")
            };
            self.push_synthetic_completed_turn(turn_id, item, row["uuid"].clone());
        }
        if !native_uuid.is_empty() {
            self.native_positions
                .insert(native_uuid.to_owned(), (self.turns.len() - 1, event_id));
        }
    }

    fn project_compact_boundary_row(&mut self, row: &'a Value) {
        let mut event = self
            .compactions
            .iter()
            .find(|event| event["nativeId"] == row["uuid"])
            .cloned()
            .unwrap_or_else(|| json!({"id":row["uuid"]}));
        event["status"] = json!("completed");
        event["nativeId"] = row["uuid"].clone();
        if let Some(at) = row["timestampMs"].as_u64().filter(|n| *n > 0) {
            event["completedAtMs"] = json!(at);
        }
        if let Some(trigger) = row["compactMetadata"]["trigger"].as_str() {
            event["source"] = json!(trigger);
        }
        for key in ["preTokens", "postTokens", "durationMs"] {
            if let Some(value) = row["compactMetadata"][key].as_u64() {
                event[key] = json!(value);
                if key == "durationMs" {
                    event["compactionDurationSource"] = json!("native");
                }
            }
        }
        // 刷新历史时同样只读取这条压缩边界的显式型号；不能把后续消息或当前会话模型当作压缩模型。
        let model = ["compactionModel", "model"].iter().find_map(|key| {
            row["compactMetadata"][*key]
                .as_str()
                .and_then(crate::compaction_facts::model)
        });
        crate::compaction_facts::set_model(&mut event, model, "native");
        let Some(mut item) = native_controls::compaction_item(&event) else {
            return;
        };
        let item_id = item["id"].as_str().unwrap_or_default().to_owned();
        if let Some(turn) = self.turns.last_mut() {
            // 未观察到开始的历史按边界前的原生记录定位；仅真实轮次结束锚点允许放在文件卡片、清单之后。
            if let Some(after) = turn["items"]
                .as_array()
                .and_then(|items| items.last())
                .and_then(|item| item["id"].as_str())
            {
                native_controls::set_compaction_anchor(
                    &mut item,
                    after,
                    self.previous_native_anchor
                        .as_ref()
                        .is_some_and(|id| self.ended_anchors.contains(id)),
                );
            }
            if let Some(items) = turn["items"].as_array_mut() {
                items.push(item);
            }
        } else {
            self.push_synthetic_completed_turn(
                format!("compact-{}", row["uuid"].as_str().unwrap_or("")),
                item,
                row["uuid"].clone(),
            );
        }
        if let Some(id) = row["uuid"].as_str() {
            self.native_positions
                .insert(id.to_owned(), (self.turns.len() - 1, item_id));
        }
    }

    fn project_native_interruption_row(&mut self, row: &'a Value, response: &str, text: &str) {
        let owner = self
            .native_owners
            .get(response)
            .copied()
            .or_else(|| {
                row["parentUuid"]
                    .as_str()
                    .and_then(|id| self.native_owners.get(id).copied())
            })
            .or_else(|| {
                self.turns
                    .len()
                    .checked_sub(1)
                    .filter(|index| !TurnRef::new(&self.turns[*index]).native_done())
            });
        if let Some(index) = owner {
            let turn = &mut self.turns[index];
            if turn["status"] != "failed" {
                turn["status"] = json!("interrupted");
            }
            TurnMut::new(turn).set_native_done(true);
            turn["turnCompletedAtMs"] = row["timestampMs"].clone();
            turn["nativeInterruption"] = json!({"source":"claude","id":row["uuid"],
                "responseId":response,"text":text});
            if let Some(id) = row["uuid"].as_str() {
                self.native_owners.insert(id, index);
                if let Some(item_id) = self.turns[index]["items"]
                    .as_array()
                    .and_then(|items| items.last())
                    .and_then(|item| item["id"].as_str())
                    .map(str::to_owned)
                {
                    self.native_positions
                        .insert(id.to_owned(), (index, item_id));
                    if index + 1 == self.turns.len() {
                        self.previous_native_anchor = Some(id.to_owned());
                    }
                }
            }
        }
        // 原生控制记录只结束关联轮次，后面的工具结果仍归原问题，不能制造新的用户气泡。
    }

    /// 投影真实用户消息为新轮次：清洗内部上传路径、恢复网页图片并继承任务清单种子。
    fn project_user_turn(&mut self, row: &'a Value, mut content: Value) {
        self.web_image_paths.clear();
        // 用户要求历史回显保留全部已受理网页图片：按原始路径关联去重，正文移除全部内部 @路径，不依赖 CLI 只转录的部分附件。
        for part in content.as_array_mut().into_iter().flatten() {
            if let Some(text) = part["text"].as_str() {
                let mut text = text.to_owned();
                for path in row["remote_upload_paths"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    text = text
                        .lines()
                        .filter(|line| *line != format!("@{path}"))
                        .collect::<Vec<_>>()
                        .join("\n");
                }
                part["text"] = json!(text);
            }
        }
        for image in row["web_images"].as_array().into_iter().flatten() {
            if let Some(path) = image["filename"].as_str()
                && self.web_image_paths.insert(path.to_owned())
                && let Some(parts) = content.as_array_mut()
            {
                let mut img = json!({"type": "image", "url": image["url"]});
                ContentPartMut::new(&mut img).set_native_path(path);
                parts.push(img);
            }
        }
        for part in content.as_array_mut().into_iter().flatten() {
            if let Some(converted) = base64_image_part_to_data_url(part) {
                *part = converted;
            }
        }
        let native_user = row["uuid"].as_str().unwrap_or("");
        let client = self.frame["clients"][native_user].as_str();
        let is_merged_steer = row["attachment"]["type"] == "queued_command";
        if self.verify_replies {
            // CLI 只在把执行中的引导并进当前这一轮时才写 `queued_command`；这一轮结束后才处理的引导是普通用户消息。
            self.reply_evidence
                .begin_input(native_user, client, is_merged_steer);
        }
        // 阶段 0.6 返工（T6）：只有被并进当前这一轮的引导（`queued_command` 附件）才截断上一轮；
        // 上一轮尚无自己的 `turnCompletedAtMs` 时，将其设为这条引导的 `sentAtMs`（跨轮次普通用户消息绝不代填）。
        if is_merged_steer
            && let Some(steer_sent_at_ms) = row["timestampMs"].as_u64().filter(|&ms| ms > 0)
            && let Some(prev_turn) = self.turns.last_mut()
            && prev_turn["turnCompletedAtMs"]
                .as_u64()
                .is_none_or(|ms| ms == 0)
        {
            prev_turn["turnCompletedAtMs"] = json!(steer_sent_at_ms);
        }
        let client_id = client.unwrap_or(native_user);
        let mut turn = json!({"id":client_id,
            "status":"completed","itemsView":"full","itemsComplete":true,
            "turnStartedAtMs":row["timestampMs"],
            "items":[{"id":client_id,"clientId":client_id,"type":"userMessage",
                "content":content,"sentAtMs":row["timestampMs"]}]});
        {
            let mut turn_mut = TurnMut::new(&mut turn);
            turn_mut.set_native_user_id(json!(native_user));
            turn_mut.set_native_editable(row["nativeEditable"] == true);
            turn_mut.set_process(self.generation);
            // 原生任务清单跨轮次延续：新轮次从上一轮的最终清单开始。
            if let Some(tasks) = self.turns.last().and_then(tools::carried_tasks) {
                turn_mut.set_claude_task_seed(tasks);
            }
        }
        self.turns.push(turn);
    }

    /// 投影归属到当前末尾轮次的附件图片、耗时结束、API 重试以及助手/工具帧。
    fn project_turn_body_row(&mut self, row: &'a Value, content: Value) {
        let Some(turn) = self.turns.last_mut() else {
            return;
        };
        if row["type"] == "attachment" {
            if let Some(user) = turn["items"]
                .as_array_mut()
                .and_then(|items| items.iter_mut().find(|item| item["type"] == "userMessage"))
                && let Some(parts) = user["content"].as_array_mut()
            {
                // 用户要求继续使用现有图片展示；原版 @图片附件并回同条用户消息，不显示连接端临时路径。
                if let Some(filename) = row["filename"]
                    .as_str()
                    .filter(|_| row["remote_upload"] == true)
                {
                    for part in parts.iter_mut() {
                        if let Some(text) = part["text"].as_str() {
                            part["text"] = json!(text.replace(&format!("\n@{filename}"), ""));
                        }
                    }
                    parts.retain(|part| part["text"] != "");
                }
                if !row["filename"]
                    .as_str()
                    .is_some_and(|path| self.web_image_paths.contains(path))
                {
                    parts.extend(content.as_array().into_iter().flatten().cloned());
                }
            }
        } else if row["subtype"] == "turn_duration" {
            TurnMut::new(turn).set_native_done(true);
            turn["turnCompletedAtMs"] = row["timestampMs"].clone();
            if row["durationMs"]
                .as_u64()
                .is_some_and(|ms| ms <= 9_007_199_254_740_991)
            {
                turn["durationMs"] = row["durationMs"].clone();
            }
        } else if row["type"] == "system" && row["subtype"] == "api_retry" {
            // 记录当前轮次最新一次 API 重试信息；仅在轮次仍运行中时投影为原位重连条，不伪造终态错误。
            TurnMut::new(turn).set_claude_api_retry(row.clone());
        } else if matches!(row["type"].as_str(), Some("assistant" | "user")) {
            if row["type"] == "assistant" && row["isApiErrorMessage"] == true {
                // 用户要求统一错误展示且会话报错不能当作正常回复：API 错误行不再投影为普通 agentMessage，
                // 改为写入结构化 turn.error 与 failed 终态，保留原文、错误码及结束时间。
                let error_obj = claude_api_error_value(row, &content);
                turn["status"] = json!("failed");
                turn["error"] = error_obj;
                TurnMut::new(turn).set_native_done(true);
                if !row["timestampMs"].is_null() {
                    turn["turnCompletedAtMs"] = row["timestampMs"].clone();
                }
                TurnMut::new(turn).take_claude_api_retry();
                if self.verify_replies
                    && let Some(native_user) = TurnRef::new(turn).native_user_id()
                {
                    self.reply_evidence.observe(native_user, row);
                }
            } else {
                if self.verify_replies
                    && let Some(native_user) = TurnRef::new(turn).native_user_id()
                {
                    self.reply_evidence.observe(native_user, row);
                }
                tools::confirm_task_continuation(turn, row);
                let mut native_frame = row.clone();
                native_frame["message"]["content"] = content;
                project_frame(turn, &native_frame);
                subagents::observe_result(turn, &native_frame);
                if row["type"] == "assistant" {
                    TurnMut::new(turn).take_claude_api_retry();
                }
                if self.frame["subagentReadOnly"] == true
                    && row["type"] == "assistant"
                    && matches!(
                        row["message"]["stop_reason"].as_str(),
                        Some("end_turn" | "stop_sequence")
                    )
                {
                    // 子代理原生 end_turn 结束的是本次输入轮次；不得把多次续聊合并，或将等待下一次输入计入执行耗时。
                    TurnMut::new(turn).set_native_done(true);
                    turn["turnCompletedAtMs"] = row["timestampMs"].clone();
                }
            }
        }
    }

    fn record_row_anchor(&mut self, row: &'a Value, is_user: bool) {
        let Some(index) = self.turns.len().checked_sub(1) else {
            return;
        };
        if let Some(id) = row["uuid"].as_str() {
            self.native_owners.insert(id, index);
            if let Some(item_id) = self.turns[index]["items"]
                .as_array()
                .and_then(|items| items.last())
                .and_then(|item| item["id"].as_str())
            {
                self.native_positions
                    .insert(id.to_owned(), (index, item_id.to_owned()));
                if is_user || row["type"] == "assistant" || row["subtype"] == "turn_duration" {
                    self.previous_native_anchor = Some(id.to_owned());
                }
            }
        }
        if row["type"] == "assistant"
            && let Some(id) = row["message"]["id"].as_str()
        {
            self.native_owners.insert(id, index);
        }
    }

    /// 按实时 `native_status` 收敛末尾未标记 `_nativeDone` 轮次的运行/撤回/结束状态。
    fn settle_latest_turn_status(&mut self) {
        let Some(turn) = self.turns.last_mut() else {
            return;
        };
        if TurnRef::new(turn).native_done() || turn["status"] == "failed" {
            return;
        }
        let accepted_without_reply = TurnRef::new(turn)
            .native_user_id()
            .is_some_and(|native| self.frame["clients"][native].is_string())
            && turn["items"]
                .as_array()
                .is_some_and(|items| items.iter().all(|item| item["type"] == "userMessage"));
        // 出字前停止：连接端依据终端输入框确认原生已撤回本条输入（见 claude_shared.py withdrawn_prompt）。
        let withdrawn = TurnRef::new(turn)
            .native_user_id()
            .is_some_and(|native| self.frame["native_status"]["withdrawnPrompt"] == native)
            && turn["items"]
                .as_array()
                .is_some_and(|items| items.iter().all(|item| item["type"] == "userMessage"));
        let ended_at = self.frame["native_status"]["endedAtMs"].as_u64();
        let ended_without_reply = accepted_without_reply
            && self.frame["native_status"]["tempo"] == "idle"
            && matches!(
                self.frame["native_status"]["state"].as_str(),
                Some("done" | "ended")
            )
            && ended_at
                .zip(turn["turnStartedAtMs"].as_u64())
                .is_some_and(|(ended, started)| started > 0 && ended >= started);
        if withdrawn {
            // 用户要求如实显示“已撤回”，不能一直等待开始；沿用“结束且无回复”标记，排队续发同样暂停。
            turn["status"] = json!("completed");
            let mut turn_mut = TurnMut::new(turn);
            turn_mut.set_native_done(true);
            turn_mut.set_native_ended_without_reply(true);
            turn_mut.set_native_withdrawn(true);
        } else if ended_without_reply {
            // 用户要求取消后不无限等待：必须有晚于本条原生输入的结束时间，单独 idle 或旧完成记录均不够。
            // 原生未给出取消原因时只陈述“已结束且无回复”，不伪造成功回复，也不移除已接收正文。
            turn["status"] = json!("completed");
            {
                let mut turn_mut = TurnMut::new(turn);
                turn_mut.set_native_done(true);
                turn_mut.set_native_ended_without_reply(true);
            }
            turn["turnCompletedAtMs"] = json!(ended_at);
        } else if matches!(
            self.frame["native_status"]["tempo"].as_str(),
            Some("active" | "blocked")
        ) {
            turn["status"] = json!("inProgress");
        } else if self.frame["native_status"]["state"] == "stopped" {
            turn["status"] = json!("interrupted");
        } else if self.frame["native_status"]["state"] == "failed" {
            turn["status"] = json!("failed");
        } else {
            // 用户要求发送期间不闪现“已停止”：原生用户消息可先于工作状态落盘，idle/未知不是中断证据。
            // 已接收且尚无回复的网页输入保持待启动；缺少明确结束证据的旧历史保持未知，不能伪造完成或停止。
            turn["status"] = json!(if accepted_without_reply {
                "pending"
            } else {
                "unknown"
            });
        }
    }

    /// 回填后台任务状态、SDK 轮次错误兜底、活跃 API 重试条以及未完成项终态。
    fn finalize_turns(&mut self) {
        tools::apply_command_receipts(&mut self.turns, &self.frame["background_task_results"]);
        tools::settle_background(&mut self.turns, &self.frame["native_status"]);
        let latest = self.turns.len().checked_sub(1);
        for (index, turn) in self.turns.iter_mut().enumerate() {
            TurnMut::new(turn).set_metrics_version(4);
            let is_latest = Some(index) == latest;
            if is_latest {
                apply_sdk_turn_interrupted(turn, self.frame);
                apply_sdk_turn_error_fallback(turn, self.frame);
            }
            let recorded_retry = TurnMut::new(turn).take_claude_api_retry();
            if is_latest && turn["status"] == "inProgress" && turn["error"].is_null() {
                apply_live_claude_api_retry(turn, self.frame, recorded_retry.as_ref());
            }
            if turn["nativeInterruption"]["source"] == "claude"
                || is_latest && turn["status"] != "inProgress"
            {
                let unfinished = match turn["status"].as_str() {
                    Some("interrupted") => "interrupted",
                    Some("failed") => "failed",
                    _ => "unknown",
                };
                for item in turn["items"].as_array_mut().into_iter().flatten() {
                    if item["status"] == "inProgress" {
                        item["status"] = json!(unfinished);
                    }
                }
            }
        }
    }

    fn finish(
        mut self,
    ) -> (
        Vec<Value>,
        Option<native_controls::CompactionAnchor>,
        std::collections::HashSet<&'a str>,
    ) {
        project_shared_setting_changes(self.frame, &mut self.turns, &self.native_owners);
        // 保留最近可定位的原生 UUID 即可；无需为手机的单条开始通知常驻整份消息索引。
        let anchor = self.frame["compaction_anchor"].as_str().and_then(|uuid| {
            let (i, item) = self.native_positions.get(uuid)?;
            Some(native_controls::CompactionAnchor {
                uuid: uuid.to_owned(),
                turn: self.turns[*i]["id"].as_str()?.to_owned(),
                item: item.clone(),
                after_turn: self.ended_anchors.contains(uuid),
            })
        });
        native_controls::project_compactions(
            self.compactions,
            &mut self.turns,
            &self.native_positions,
            &self.ended_anchors,
        );
        (self.turns, anchor, self.reply_evidence.completed)
    }
}

/// 将 Claude base64 图片内容分片转换为带 `data:` URL 的展示分片；非 base64 图片分片返回 `None`。
pub(super) fn base64_image_part_to_data_url(part: &Value) -> Option<Value> {
    if part["type"] == "image" && part["source"]["type"] == "base64" {
        Some(json!({
            "type": "image",
            "url": format!(
                "data:{};base64,{}",
                part["source"]["media_type"].as_str().unwrap_or(""),
                part["source"]["data"].as_str().unwrap_or(""),
            )
        }))
    } else {
        None
    }
}

/// 判定轮次身份是否命中 SDK 帧携带的非空 `userUuids` 列表：
/// 始终比对 `native_user_id` 及其在 `frame["clients"]` 中的客户端映射，
/// 仅当 `match_turn_id` 为 `true` 时额外允许直接匹配 `turn["id"]`。
pub(super) fn turn_matches_sdk_user_uuids(
    turn: &Value,
    frame: &Value,
    users: &[Value],
    match_turn_id: bool,
) -> bool {
    let native_user = TurnRef::new(turn).native_user_id().unwrap_or("");
    let mapped_client = (!native_user.is_empty())
        .then(|| frame["clients"][native_user].as_str())
        .flatten();
    let turn_id = if match_turn_id {
        turn["id"].as_str().unwrap_or("")
    } else {
        ""
    };
    users.iter().filter_map(Value::as_str).any(|u| {
        (!native_user.is_empty() && u == native_user)
            || mapped_client.is_some_and(|client| u == client)
            || (!turn_id.is_empty() && u == turn_id)
    })
}

/// 阶段 0.6 返工（T7）：主动停止的轮次收到 CLI 回传的错误 `result` 时，
/// 对端只产出 `sdk_turn_interrupted` 而不产出 `sdk_turn_error`；此处将该轮次标为 `interrupted` 并记录结束时刻。
fn apply_sdk_turn_interrupted(turn: &mut Value, frame: &Value) {
    if !turn["error"].is_null()
        || !frame["sdk_turn_interrupted"].is_object()
        || turn["status"] == "inProgress"
    {
        return;
    }
    let interrupted = &frame["sdk_turn_interrupted"];
    let matches_user = match interrupted["userUuids"].as_array() {
        Some(users) if !users.is_empty() => turn_matches_sdk_user_uuids(turn, frame, users, true),
        _ => {
            let time_ok = match (
                interrupted["atMs"].as_u64(),
                turn["turnStartedAtMs"].as_u64(),
            ) {
                (Some(at), Some(started_at)) if started_at > 0 => at >= started_at,
                _ => true,
            };
            !TurnRef::new(turn).native_done() && time_ok
        }
    };
    if matches_user {
        turn["status"] = json!("interrupted");
        TurnMut::new(turn).set_native_done(true);
        if turn["turnCompletedAtMs"].is_null() && !interrupted["atMs"].is_null() {
            turn["turnCompletedAtMs"] = interrupted["atMs"].clone();
        }
    }
}

/// 兜底投影 SDK `result.is_error == true`（JSONL 尚未写入 isApiErrorMessage 时）。
/// 严格核对用户轮次归属：禁止在 userUuids 为空时把旧的已完成正常回复误写成失败。
fn apply_sdk_turn_error_fallback(turn: &mut Value, frame: &Value) {
    if !turn["error"].is_null()
        || !frame["sdk_turn_error"].is_object()
        || turn["status"] == "inProgress"
    {
        return;
    }
    let sdk_err = &frame["sdk_turn_error"];
    let matches_user = match sdk_err["userUuids"].as_array() {
        Some(users) if !users.is_empty() => turn_matches_sdk_user_uuids(turn, frame, users, true),
        _ => {
            let has_reply = turn["items"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .any(|item| !matches!(item["type"].as_str(), Some("userMessage" | "error")))
            });
            let unfinished_or_empty = !has_reply
                && (matches!(
                    turn["status"].as_str(),
                    Some("pending" | "unknown" | "failed")
                ) || TurnRef::new(turn).native_ended_without_reply());
            let time_ok = match (sdk_err["atMs"].as_u64(), turn["turnStartedAtMs"].as_u64()) {
                (Some(err_at), Some(started_at)) if started_at > 0 => err_at >= started_at,
                _ => true,
            };
            unfinished_or_empty && time_ok
        }
    };
    if matches_user {
        let message = sdk_err["message"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Claude 请求执行失败");
        let mut err_obj = json!({"source": "claude", "message": message});
        if let Some(code) = extract_claude_http_status_code(None, message) {
            err_obj["statusCode"] = json!(code);
        }
        if let Some(subtype) = sdk_err["subtype"].as_str().filter(|s| !s.is_empty()) {
            err_obj["errorCode"] = json!(subtype);
        }
        turn["status"] = json!("failed");
        turn["error"] = err_obj;
        TurnMut::new(turn).set_native_done(true);
        if turn["turnCompletedAtMs"].is_null() && !sdk_err["atMs"].is_null() {
            turn["turnCompletedAtMs"] = sdk_err["atMs"].clone();
        }
    }
}

/// 在运行中最新轮次末尾原位挂载当前有效的 API 重试状态行。
fn apply_live_claude_api_retry(turn: &mut Value, frame: &Value, recorded_retry: Option<&Value>) {
    let streaming_recovered = frame["sdk_api_retry_cleared"] == true;
    let live_retry = frame
        .get("sdk_api_retry")
        .filter(|retry| {
            if !retry.is_object() {
                return false;
            }
            retry["userUuids"].as_array().is_none_or(|users| {
                users.is_empty() || turn_matches_sdk_user_uuids(turn, frame, users, false)
            })
        })
        .or_else(|| (!streaming_recovered).then_some(recorded_retry).flatten());
    if let Some(turn_id) = turn["id"].as_str().map(str::to_owned)
        && let Some(retry_item) = live_retry.and_then(|retry| claude_retry_item(&turn_id, retry))
        && let Some(items) = turn["items"].as_array_mut()
    {
        items.retain(|item| item["id"] != retry_item["id"]);
        items.push(retry_item);
    }
}

/// 提取 Claude API 错误中的真实上游 HTTP 状态码（仅限 400–599；不伪造或猜测状态码）。
pub(super) fn extract_claude_http_status_code(row: Option<&Value>, message: &str) -> Option<u16> {
    if let Some(row) = row {
        for pointer in [
            "/error_status",
            "/errorStatus",
            "/statusCode",
            "/status_code",
            "/httpStatusCode",
            "/http_status_code",
            "/status",
            "/error/statusCode",
            "/error/status_code",
            "/error/status",
        ] {
            if let Some(code) = row
                .pointer(pointer)
                .and_then(crate::service_history::parse_http_status_value)
            {
                return Some(code);
            }
        }
    }
    let trimmed = message.trim();
    if let Some(code) = crate::service_history::parse_api_error_http_status(trimmed) {
        return Some(code);
    }
    if trimmed.starts_with('{')
        && trimmed.ends_with('}')
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
    {
        for pointer in [
            "/statusCode",
            "/status_code",
            "/status",
            "/error/statusCode",
            "/error/status_code",
            "/error/status",
        ] {
            if let Some(code) = parsed
                .pointer(pointer)
                .and_then(crate::service_history::parse_http_status_value)
            {
                return Some(code);
            }
        }
    }
    None
}

/// 将 Claude JSONL 的 `isApiErrorMessage == true` 行投影为结构化 `turn.error`，保留原始文案与可选上游错误码。
pub(super) fn claude_api_error_value(row: &Value, content: &Value) -> Value {
    let text = content
        .as_array()
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| {
                    (part["type"] == "text")
                        .then(|| part["text"].as_str())
                        .flatten()
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .or_else(|| content.as_str().map(str::to_owned))
        .unwrap_or_default();
    let message = if text.trim().is_empty() {
        row["error"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Claude 请求执行失败")
            .to_owned()
    } else {
        text
    };
    let mut err = json!({
        "source": "claude",
        "message": message,
    });
    if let Some(code) =
        extract_claude_http_status_code(Some(row), err["message"].as_str().unwrap_or(""))
    {
        err["statusCode"] = json!(code);
    }
    if let Some(kind) = row["error"].as_str().filter(|s| !s.trim().is_empty()) {
        err["errorCode"] = json!(kind);
    }
    err
}

/// 将 Claude `system/api_retry` 帧转换为与 Codex 一致的原位重连条目（`native-retry-{turnId}`）。
pub(super) fn claude_retry_item(turn_id: &str, retry: &Value) -> Option<Value> {
    let attempt = retry["attempt"].as_u64()?;
    let max_retries = retry["max_retries"]
        .as_u64()
        .or_else(|| retry["maxRetries"].as_u64())?;
    if attempt == 0 || max_retries == 0 {
        return None;
    }
    let status_code = retry["error_status"]
        .as_u64()
        .or_else(|| retry["errorStatus"].as_u64())
        .filter(|code| (400..=599).contains(code));
    let mut details = Vec::new();
    if let Some(status) = status_code {
        details.push(format!("HTTP {status}"));
    }
    if let Some(err) = retry["error"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown"))
    {
        details.push(err.to_owned());
    }
    if let Some(delay_ms) = retry["retry_delay_ms"]
        .as_u64()
        .or_else(|| retry["retryDelayMs"].as_u64())
        .or_else(|| retry["retryInMs"].as_u64())
        .filter(|ms| *ms > 0)
    {
        if delay_ms >= 1000 {
            details.push(format!("{:.1}s 后重试", (delay_ms as f64) / 1000.0));
        } else {
            details.push(format!("{delay_ms}ms 后重试"));
        }
    }
    let mut item = json!({
        "id": format!("native-retry-{turn_id}"),
        "type": "error",
        "message": format!("Reconnecting {attempt}/{max_retries}"),
        "status": "inProgress",
        "source": "claude",
    });
    if !details.is_empty() {
        item["additionalDetails"] = json!(details.join(" · "));
    }
    if let Some(status) = status_code {
        item["statusCode"] = json!(status);
    }
    Some(item)
}

pub(super) fn new_session_model_defaults(payload: &Value, catalog: &Value) -> Value {
    let mut initial = payload.clone();
    if payload.get("reasoningEffort").is_some() {
        return initial;
    }
    let default = catalog["defaultModel"].as_str().unwrap_or("");
    let requested = payload["model"]
        .as_str()
        .filter(|model| !model.is_empty())
        .unwrap_or(default);
    let row = catalog["data"].as_array().and_then(|rows| {
        rows.iter().find(|row| {
            row["model"] == requested
                || row["resolvedModel"].is_string() && row["resolvedModel"] == requested
        })
    });
    if let Some(effort) = catalog["defaultReasoningEffort"]
        .as_str()
        .filter(|effort| !effort.is_empty())
        && row.is_some_and(|row| {
            row["supportedReasoningEfforts"]
                .as_array()
                .is_some_and(|efforts| {
                    efforts
                        .iter()
                        .any(|value| value["reasoningEffort"] == effort)
                })
        })
    {
        initial["reasoningEffort"] = json!(effort);
    }
    initial
}

pub(super) fn model_selection<'a>(
    c: &'a Conversation,
    payload: &'a Value,
    catalog: &'a Value,
) -> anyhow::Result<(&'a str, &'a str)> {
    let model = payload["model"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if c.model.is_empty() {
                catalog["defaultModel"].as_str().unwrap_or("")
            } else {
                &c.model
            }
        });
    let rows = catalog["data"]
        .as_array()
        .ok_or_else(|| error(400, "所选模型未在当前 Claude 的可用模型列表中"))?;
    // 用户要求完整模型 ID 也能选择原生报告的推理等级；精确值优先，只用显式 resolvedModel 对齐别名，不按名称猜测能力。
    let find_model = |id: &str| {
        if id.is_empty() {
            return None;
        }
        rows.iter()
            .find(|row| row["model"] == id)
            .or_else(|| rows.iter().find(|row| row["resolvedModel"] == id))
    };
    let row =
        find_model(model).ok_or_else(|| error(400, "所选模型未在当前 Claude 的可用模型列表中"))?;
    let same_model = model == c.model
        || find_model(&c.model).is_some_and(|current| current["model"] == row["model"]);
    let effort = payload["reasoningEffort"]
        .as_str()
        // 用户要求 Sol / Max 验收：后续普通或排队消息省略设置时保留同一模型的等级；
        // 显式空字符串仍表示恢复默认，切换模型时不继承旧模型可能不支持的等级。
        .unwrap_or_else(|| if same_model { &c.effort } else { "" });
    if !effort.is_empty()
        && !row["supportedReasoningEfforts"]
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v["reasoningEffort"] == effort))
    {
        return Err(error(400, "所选思考深度不受此 Claude 模型支持"));
    }
    Ok((model, effort))
}

pub(super) async fn supported_permission_mode(
    config: &WslConfig,
    mode: &str,
) -> anyhow::Result<String> {
    let modes = crate::permissions::claude_modes(config).await;
    let selected = if modes.iter().any(|value| value == mode) {
        mode
    } else if mode == "default" && modes.iter().any(|value| value == "manual") {
        "manual"
    } else if mode == "manual" && modes.iter().any(|value| value == "default") {
        "default"
    } else {
        return Err(error(
            409,
            "当前 Claude CLI 尚未确认支持所选权限模式，请重新读取实例权限",
        ));
    };
    Ok(selected.to_owned())
}

// Open in 和后台会话必须使用同一实例实际支持的模式名称，包括 manual/default 的版本差异。
pub(super) async fn cli_permission_args(
    config: &WslConfig,
    mode: &str,
) -> anyhow::Result<Vec<String>> {
    let mode = supported_permission_mode(config, mode).await?;
    let bypass = mode == "bypassPermissions";
    let mut args = vec!["--permission-mode".to_owned(), mode];
    if bypass {
        // 只有用户为此会话明确选择完全访问时，才允许原生 CLI 提供绕过审批能力。
        args.push("--allow-dangerously-skip-permissions".to_owned());
    }
    Ok(args)
}

/// 规范化 Claude 原生权限模式名：网页里的 `manual` 对应 CLI 原生 `default`。
pub(super) fn normalize_native_permission_mode(mode: &str) -> String {
    let trimmed = mode.trim();
    if trimmed == "manual" {
        "default".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// 根据会话自身选择、原生历史权限以及实例默认配置，解析 CLI 启动 / 终端打开时应传入的权限参数。
///
/// - 会话显式权限选择（非 `configured`）直接优先；
/// - 未显式选择（`None`）或尚未接管的外部发现会话（`discovered`）若已有原生历史生效权限，
///   优先尊重原会话历史，避免被实例全局默认配置覆盖或提权；
/// - 其余 `None` / `configured` 会话读取实例默认配置：若为显式非默认模式（特别是 `bypassPermissions`），
///   将其作为启动参数传入，使冷启一步到位补齐 `--permission-mode` 与 `--allow-dangerously-skip-permissions`，
///   同时保持 `c.permission_mode` 原值继续跟随配置。
pub(super) fn resolve_launch_permission_mode_with_configured(
    c: &Conversation,
    configured_mode: Option<&str>,
) -> Option<String> {
    let explicit = c
        .permission_mode
        .as_deref()
        .map(str::trim)
        .filter(|mode| !mode.is_empty());
    if let Some(mode) = explicit
        && mode != "configured"
    {
        return Some(mode.to_owned());
    }
    let native_effective = c.native_control["settings"]["permissionMode"]
        .as_str()
        .map(str::trim)
        .filter(|mode| !mode.is_empty() && *mode != "configured");
    if (explicit.is_none() || c.discovered)
        && let Some(history_mode) = native_effective
    {
        return Some(history_mode.to_owned());
    }
    let configured = configured_mode.map(str::trim)?;
    if configured.is_empty() || matches!(configured, "configured" | "default" | "manual") {
        return None;
    }
    Some(configured.to_owned())
}

/// 在队列排队或非共享活跃早退分支保存新权限选择时，同步更新 `native_control.settings.changes.permissionMode`：
/// 保留原有 `settings.permissionMode` 不被覆盖；切回与当前原生生效模式一致时清除 `pending` 置 `applied`。
/// 返回 `(permission_pending, updated_settings)`。
pub(super) fn record_deferred_permission_change(
    native_control: &mut Value,
    requested_native_mode: &str,
    reason: &str,
) -> (bool, Value) {
    if !native_control.is_object() {
        *native_control = json!({});
    }
    if !native_control["settings"].is_object() {
        native_control["settings"] = json!({});
    }
    if !native_control["settings"]["changes"].is_object() {
        native_control["settings"]["changes"] = json!({});
    }
    let current_native_mode = native_control["settings"]["permissionMode"]
        .as_str()
        .map(normalize_native_permission_mode)
        .filter(|mode| !mode.is_empty() && mode != "configured");
    let same_as_native = current_native_mode.as_deref() == Some(requested_native_mode);
    let pending = !same_as_native;
    native_control["settings"]["changes"]["permissionMode"] = if same_as_native {
        json!({
            "requested": requested_native_mode,
            "actual": requested_native_mode,
            "state": "applied",
        })
    } else {
        json!({
            "requested": requested_native_mode,
            "state": "pending",
            "reason": reason,
        })
    };
    (pending, native_control["settings"].clone())
}

/// 运行中快照覆盖 `c.native_control` 时，保留尚未下发给 peer 的队列延后权限变更（`reason == "queued"`），
/// 防止普通流式快照把待生效提示冲掉；若新快照已带原生变更记录或已对齐到目标模式则自然放行转正。
pub(super) fn preserve_queued_permission_change_across_snapshot(
    prev_native_control: &Value,
    next_native_control: &mut Value,
    session_permission_mode: Option<&str>,
) {
    let prev_change = &prev_native_control["settings"]["changes"]["permissionMode"];
    if prev_change["state"].as_str() != Some("pending")
        || prev_change["reason"].as_str() != Some("queued")
    {
        return;
    }
    if next_native_control["settings"]["changes"]["permissionMode"].is_object() {
        return;
    }
    let next_effective = next_native_control["settings"]["permissionMode"]
        .as_str()
        .map(normalize_native_permission_mode)
        .filter(|mode| !mode.is_empty() && mode != "configured");
    let prev_requested = prev_change["requested"]
        .as_str()
        .map(normalize_native_permission_mode)
        .filter(|mode| !mode.is_empty());
    if next_effective.is_some() && next_effective == prev_requested {
        return;
    }
    if let Some(selected) = session_permission_mode
        .map(str::trim)
        .filter(|mode| !mode.is_empty() && *mode != "configured")
        && next_effective.as_deref() == Some(normalize_native_permission_mode(selected).as_str())
    {
        return;
    }
    if !next_native_control.is_object() {
        *next_native_control = json!({});
    }
    if !next_native_control["settings"].is_object() {
        next_native_control["settings"] = json!({});
    }
    if !next_native_control["settings"]["changes"].is_object() {
        next_native_control["settings"]["changes"] = json!({});
    }
    next_native_control["settings"]["changes"]["permissionMode"] = prev_change.clone();
}

pub(super) async fn apply_permissions_with_state_dir(
    process: &Process,
    c: &mut Conversation,
    payload: &Value,
    state_dir: &Path,
    auth: Option<&HarnessAuthorization>,
) -> anyhow::Result<()> {
    let Some(mode) = payload.get("permissionMode") else {
        return Ok(());
    };
    let mode = crate::permissions::validate_mode("claude", mode)?;
    let native_mode = if process.shared && mode == "configured" {
        "configured".to_owned()
    } else {
        let configured;
        let requested = if mode == "configured" {
            configured = crate::permissions::configured_claude_mode_with_policy(
                state_dir,
                &c.config.instance_id(),
                crate::wsl_gateway::WakePolicy::AllowWake(
                    crate::wsl_gateway::WakeReason::UserSendOrCreate,
                ),
            )
            .await?;
            configured.as_str()
        } else {
            mode
        };
        supported_permission_mode(&c.config, requested).await?
    };
    let result = process
        .control(
            json!({"subtype":"set_permission_mode","mode":native_mode}),
            auth,
        )
        .await?;
    merge_native_permission_settings(&mut c.native_control, &result["nativeSettings"]);
    // 用户选择与当前投递所用权限分开：旧队列消息应用自己的权限时，不能覆盖用户后来保存的会话选择。
    Ok(())
}

pub(super) async fn apply_permissions(
    process: &Process,
    c: &mut Conversation,
    payload: &Value,
    auth: &HarnessAuthorization,
) -> anyhow::Result<()> {
    apply_permissions_with_state_dir(process, c, payload, &auth.controller.state_dir, Some(auth))
        .await
}

pub(super) fn merge_native_permission_settings(
    native_control: &mut Value,
    source_settings: &Value,
) {
    let actual = source_settings["permissionMode"].as_str();
    let has_change = source_settings["changes"]["permissionMode"].is_object();
    if actual.is_none() && !has_change {
        return;
    }
    if !native_control.is_object() {
        *native_control = json!({});
    }
    if !native_control["settings"].is_object() {
        native_control["settings"] = json!({});
    }
    if let Some(actual) = actual {
        native_control["settings"]["permissionMode"] = json!(actual);
    }
    if has_change {
        if !native_control["settings"]["changes"].is_object() {
            native_control["settings"]["changes"] = json!({});
        }
        native_control["settings"]["changes"]["permissionMode"] =
            source_settings["changes"]["permissionMode"].clone();
    } else if let Some(actual) = actual
        && native_control["settings"]["changes"]["permissionMode"]["state"].as_str()
            == Some("pending")
    {
        let normalized_actual = normalize_native_permission_mode(actual);
        let matches_requested =
            native_control["settings"]["changes"]["permissionMode"]["requested"]
                .as_str()
                .map(normalize_native_permission_mode)
                .is_some_and(|req| req == normalized_actual);
        if matches_requested {
            native_control["settings"]["changes"]["permissionMode"]["state"] = json!("applied");
            native_control["settings"]["changes"]["permissionMode"]["actual"] = json!(actual);
            if let Some(change) =
                native_control["settings"]["changes"]["permissionMode"].as_object_mut()
            {
                change.remove("reason");
            }
        }
    }
}

pub(super) async fn apply_model(
    process: &Process,
    c: &mut Conversation,
    payload: &Value,
    auth: &HarnessAuthorization,
) -> anyhow::Result<()> {
    let catalog = normalize_models(&process.initialization);
    let (model, effort) = model_selection(c, payload, &catalog)?;
    let pending = |name: &str| {
        process.shared
            && matches!(
                c.native_control["settings"]["changes"][name]["state"].as_str(),
                Some("pending" | "confirmation" | "confirming")
            )
    };
    let mut applied = json!({"nativeSettings":c.native_control["settings"]});
    // 等待原生确认时继续发送普通消息，不能顺带把尚未生效的选择改回旧模型或重复发切换命令。
    if payload["model"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
        || !pending("model")
    {
        applied = process
            .control(json!({"subtype":"set_model","model":model}), Some(auth))
            .await?;
    }
    if (!effort.is_empty() || !c.effort.is_empty())
        && (payload.get("reasoningEffort").is_some() || !pending("effort") && !pending("model"))
    {
        applied = process
            .control(
                json!({"subtype":"apply_flag_settings","settings":{
            "effortLevel":if effort.is_empty() {Value::Null} else {json!(effort)}}}),
                Some(auth),
            )
            .await?;
    }
    let (model, effort) = (model.to_owned(), effort.to_owned());
    if process.shared && applied["nativeSettings"].is_object() {
        c.apply_native_settings(&applied["nativeSettings"]);
        if !applied["nativeSettings"]["model"].is_string() {
            c.model = model;
        }
        if !applied["nativeSettings"]["effort"].is_string() {
            c.effort = effort;
        }
    } else {
        c.model = model;
        c.effort = effort;
    }
    Ok(())
}

pub(super) fn normalize_models(initialization: &Value) -> Value {
    let reported = initialization["models"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let default_resolved = reported.first().and_then(|m| m["resolvedModel"].as_str());
    // CLI 额外返回 Default 别名；与明确选项指向同一模型时去重，单模型环境只展示一次。
    let rows: Vec<_> = reported
        .iter()
        .filter(|model| {
            !(model["value"] == "default"
                && default_resolved.is_some_and(|resolved| {
                    reported.iter().any(|other| {
                        other["value"] != "default"
                            && (other["value"] == resolved || other["resolvedModel"] == resolved)
                    })
                }))
        })
        .filter_map(|model| {
            let value = model["value"].as_str()?;
            let efforts: Vec<_> = model["supportedEffortLevels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|effort| json!({"reasoningEffort":effort}))
                .collect();
            Some(
                json!({"id":value,"model":value,"resolvedModel":model["resolvedModel"],
            "displayName":model["displayName"].as_str().unwrap_or(value),
            "description":model["description"],"supportedReasoningEfforts":efforts}),
            )
        })
        .collect();
    let default = rows
        .first()
        .map(|m| m["model"].clone())
        .unwrap_or(Value::Null);
    let has_command = |name: &str| {
        initialization["commands"]
            .as_array()
            .is_some_and(|commands| commands.iter().any(|command| command["name"] == name))
    };
    json!({"ok":true,"backend":"claude","data":rows,"catalogComplete":true,"defaultModel":default,"defaultReasoningEffort":"",
        "nativeCapabilities":{"goal":has_command("goal"),"compact":has_command("compact")}})
}

pub(super) fn validate_input_content(payload: &Value) -> anyhow::Result<()> {
    if payload["goalMode"] == true
        || payload["queueOnly"] == true
        || payload["skills"].as_array().is_some_and(|s| !s.is_empty())
    {
        return Err(error(
            400,
            "Claude 会话不接受 Codex 目标、队列或 Skill 路径",
        ));
    }
    let has_prompt = payload["prompt"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty());
    let images = payload["images"].as_array();
    let has_images = images.is_some_and(|items| !items.is_empty());
    if !has_prompt && !has_images {
        return Err(error(400, "请输入消息或添加图片"));
    }
    for image in images.into_iter().flatten() {
        crate::image_adapter::validate_entry_readable(
            image,
            crate::image_adapter::ImageTarget::Claude,
        )?;
    }
    Ok(())
}

pub(crate) fn input_content(payload: &Value) -> anyhow::Result<Vec<Value>> {
    if payload["goalMode"] == true
        || payload["queueOnly"] == true
        || payload["skills"].as_array().is_some_and(|s| !s.is_empty())
    {
        return Err(error(
            400,
            "Claude 会话不接受 Codex 目标、队列或 Skill 路径",
        ));
    }
    let mut content = Vec::new();
    if let Some(prompt) = payload["prompt"].as_str().filter(|s| !s.trim().is_empty()) {
        content.push(json!({"type":"text","text":prompt}));
    }
    let images: Vec<_> = payload["images"].as_array().into_iter().flatten().collect();
    let budget = crate::image_adapter::per_image_budget(
        crate::image_adapter::ImageTarget::Claude,
        images.len(),
    );
    // 用户要求无感自动压缩超限图片：暂存原图（localPath）与内联图均经统一适配器按 Claude 真实上限
    // （2000px、3.75 MiB 原字节 / Base64 <= 5 MiB）静默缩放编码，绝不修改磁盘无损原图。
    for image in images {
        let adapted = crate::image_adapter::adapt_image_entry(
            image,
            crate::image_adapter::ImageTarget::Claude,
            budget,
        )?;
        content.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": adapted.mime,
                "data": adapted.base64_data()
            }
        }));
    }
    if content.is_empty() {
        return Err(error(400, "请输入消息或添加图片"));
    }
    Ok(content)
}

pub(super) async fn input_content_async(payload: &Value) -> anyhow::Result<Vec<Value>> {
    let payload = payload.clone();
    tokio::task::spawn_blocking(move || input_content(&payload))
        .await
        .map_err(|_| error(503, "适配 Claude 图片任务已中断"))?
}

pub(super) fn claude_permission_context_from_conversation(
    c: &Conversation,
) -> crate::approval_view::ClaudePermissionRequestContext<'_> {
    let settings = &c.native_control["settings"];
    let native_effective = settings["permissionMode"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "configured");
    let change = &settings["changes"]["permissionMode"];
    let change_requested = change["requested"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "configured");
    let permission_pending = change["state"].as_str() == Some("pending");
    let requested_mode = match c.permission_mode.as_deref().map(str::trim) {
        Some(m) if !m.is_empty() && m != "configured" => Some(m),
        _ => change_requested.or(native_effective),
    };
    crate::approval_view::ClaudePermissionRequestContext {
        requested_mode,
        native_effective_mode: native_effective,
        permission_pending,
    }
}

/// 解析 Claude 会话创建完成时的实际生效权限模式，供 `create_in` 回包直返前端切入交接快照。
pub(super) fn resolved_conversation_permission_mode(
    c: &Conversation,
    initialization: Option<&Value>,
) -> Option<String> {
    if let Some(explicit) = c
        .permission_mode
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty() && *m != "configured")
    {
        return Some(explicit.to_owned());
    }
    if let Some(native_eff) = c.native_control["settings"]["permissionMode"]
        .as_str()
        .map(str::trim)
        .filter(|m| !m.is_empty() && *m != "configured")
    {
        return Some(native_eff.to_owned());
    }
    if let Some(init) = initialization {
        for candidate in [
            init["permissionMode"].as_str(),
            init["settings"]["permissionMode"].as_str(),
            init["defaultPermissionMode"].as_str(),
        ]
        .into_iter()
        .flatten()
        {
            let clean = candidate.trim();
            if !clean.is_empty() && clean != "configured" {
                return Some(clean.to_owned());
            }
        }
    }
    c.permission_mode
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
pub(super) fn permission_request(thread: &str, id: &str, request: &Value) -> anyhow::Result<Value> {
    permission_request_with_context(
        thread,
        id,
        request,
        crate::approval_view::ClaudePermissionRequestContext::default(),
    )
}

pub(super) fn permission_request_with_context(
    thread: &str,
    id: &str,
    request: &Value,
    ctx: crate::approval_view::ClaudePermissionRequestContext<'_>,
) -> anyhow::Result<Value> {
    if request["subtype"] == "native_dialog" {
        let dialog = &request["dialog"];
        // plan：计划模式审批框，批准项编号与修改意见由连接端 answer_plan 按原生交互发送。
        // rewind：原版终端打开的回退菜单；用户要求网页只能关闭（取消），确认回退只能在终端操作。
        let kind = dialog["kind"].as_str();
        let supported = dialog["remoteSupported"] == true
            && matches!(kind, Some("model" | "effort" | "plan" | "rewind"))
            && dialog["state"] == "waiting";
        let decisions = if !supported {
            json!([])
        } else if kind == Some("rewind") {
            json!(["decline"])
        } else {
            json!(["accept", "decline"])
        };
        // 复用现有审批权限、请求版本与回执；未知原生弹窗只读提示，不开放任意终端输入。
        let mut req = json!({
            "id": id,
            "method": "item/commandExecution/requestApproval",
            "params": {"threadId": thread, "nativeDialog": dialog, "availableDecisions": decisions}
        });
        FrameMut::new(&mut req).set_claude_request(request.clone());
        return Ok(req);
    }
    if request["subtype"] != "can_use_tool" {
        return Err(error(409, "Claude 发出了尚未支持的控制请求，未自动批准"));
    }
    if request["tool_name"] == "AskUserQuestion" {
        let questions: Vec<_> = request["input"]["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|q| {
                let mut q = q.clone();
                q["id"] = q["question"].clone();
                q
            })
            .collect();
        let mut req = json!({
            "id": id,
            "method": "item/tool/requestUserInput",
            "params": {"threadId": thread, "questions": questions, "nativeQuestion": request["nativeQuestion"]}
        });
        FrameMut::new(&mut req).set_claude_request(request.clone());
        return Ok(req);
    }
    // OPT-020：按工具类型（终端/文件/网络/MCP）构建统一审批视图与后端 optionId 白名单，
    // 绝不把非 Bash 工具的原始 input JSON 参数塞进命令框。
    let view = crate::approval_view::build_claude_tool_approval_view_with_context(request, ctx);
    let method = if view.category == "file" {
        "item/fileChange/requestApproval"
    } else {
        "item/commandExecution/requestApproval"
    };
    let mut params = json!({
        "threadId": thread,
        "reason": request["decision_reason"],
        "availableDecisions": ["accept", "decline", "cancel"],
    });
    if let Some(cmd) = view.command.as_deref() {
        params["command"] = json!(cmd);
    }
    let mut req = json!({
        "id": id,
        "method": method,
        "params": params
    });
    view.apply_to_request(&mut req);
    FrameMut::new(&mut req).set_claude_request(request.clone());
    Ok(req)
}

/// 区分 Claude 单次 `assistant` 帧中的工具前过渡说明（`commentary`）与无工具自然收尾的波次终态回复（`final_answer` + `waveCompleted`），
/// 防止 Stop Hook 续跑或同轮事件接续产出第二波回复时将前序已完结主回复折入用时分组。
fn classify_claude_assistant_text_phase(frame: &Value) -> (Option<&'static str>, Option<usize>) {
    let blocks = frame["message"]["content"].as_array();
    let stop_reason = frame["message"]["stop_reason"].as_str();
    let has_tool_use = stop_reason == Some("tool_use")
        || blocks.is_some_and(|arr| arr.iter().any(|b| b["type"] == "tool_use"));
    if has_tool_use {
        return (Some("commentary"), None);
    }
    if matches!(stop_reason, Some("end_turn" | "stop_sequence")) {
        let last_text_idx = blocks.and_then(|arr| {
            arr.iter().rposition(|b| {
                b["type"] == "text" && b["text"].as_str().is_some_and(|s| !s.trim().is_empty())
            })
        });
        return (Some("final_answer"), last_text_idx);
    }
    (None, None)
}

pub(super) fn project_frame(turn: &mut Value, frame: &Value) -> Vec<Value> {
    TurnMut::new(turn).set_metrics_version(4);
    crate::session_metrics::observe_claude(turn, frame);
    if !turn["items"].is_array() {
        return vec![];
    }
    let mut changes: Vec<Value> = Vec::new();
    if frame["type"] == "assistant" {
        let (text_phase, wave_final_idx) = classify_claude_assistant_text_phase(frame);
        let mut plan_calls = Vec::new();
        let Some(items) = turn["items"].as_array_mut() else {
            return changes;
        };
        let message = frame["message"]["id"].as_str().unwrap_or("assistant");
        for (index, block) in frame["message"]["content"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            // 最终 assistant 的 content 可能省略 thinking 块，索引与 stream_event 不同。
            // 使用同一原生消息中已流出的正文/思考项，避免相同回复在 UI 中出现两次。
            let kind = if block["type"] == "thinking" {
                "reasoning"
            } else {
                "agentMessage"
            };
            let full_text = if kind == "reasoning" {
                block["thinking"].as_str()
            } else {
                block["text"].as_str()
            };
            let streamed = full_text
                // 原生历史明确提供块索引时按身份合并；两个独立正文/思考块即使同前缀也不能相互覆盖。
                .filter(|_| frame["apiBlockIndex"].as_u64().is_none())
                .and_then(|text| {
                    items.iter().find(|item| {
                        let prefix = if kind == "reasoning" {
                            item["summary"][0].as_str()
                        } else {
                            item["text"].as_str()
                        };
                        item["type"] == kind
                            && item["id"]
                                .as_str()
                                .is_some_and(|id| id.starts_with(&format!("{message}-")))
                            && prefix.is_some_and(|prefix| {
                                !prefix.is_empty() && text.starts_with(prefix)
                            })
                            && !changes.iter().any(|changed| changed["id"] == item["id"])
                    })
                })
                .and_then(|item| item["id"].as_str())
                .map(str::to_owned);
            let block_index = frame["apiBlockIndex"].as_u64().unwrap_or(0) + index as u64;
            let mut id = streamed.unwrap_or_else(|| format!("{message}-{block_index}"));
            if changes.iter().any(|changed| changed["id"] == id) {
                id = format!("{message}-final-{index}");
            }
            let mut item = match block["type"].as_str() {
                Some("text") => {
                    json!({"id":id,"type":"agentMessage","text":block["text"],"status":"completed"})
                }
                Some("thinking") => {
                    json!({"id":id,"type":"reasoning","summary":[block["thinking"]],"status":"completed"})
                }
                // 用户要求按 Claude 原生工具语义渲染，映射规则见 claude_tools.rs；任务清单工具并入轮次计划。
                Some("tool_use") => match tools::tool_item(block) {
                    Some(item) => item,
                    None => {
                        plan_calls.push(block);
                        continue;
                    }
                },
                _ => continue,
            };
            if item["type"] == "agentMessage" {
                if frame["timestampMs"].is_number() {
                    item["sentAtMs"] = frame["timestampMs"].clone();
                }
                if text_phase == Some("commentary") {
                    item["phase"] = json!("commentary");
                } else if text_phase == Some("final_answer") && wave_final_idx == Some(index) {
                    item["phase"] = json!("final_answer");
                    item["waveCompleted"] = json!(true);
                }
            }
            // Claude 只提供同一工具调用和结果的原生记录时间，不当作纯执行时间。
            if block["type"] == "tool_use"
                && let Some(at) = frame["timestampMs"].as_u64().filter(|at| *at > 0)
            {
                item["toolCallAtMs"] = json!(at);
            }
            // stream_event 的部分内容与最终 assistant 使用同一个原生消息 ID，避免回复重复。
            if let Some(old) = items.iter_mut().find(|i| i["id"] == item["id"]) {
                for key in ["toolCallAtMs", "toolResultAtMs"] {
                    if !old[key].is_null() {
                        item[key] = old[key].clone();
                    }
                }
                *old = item.clone();
            } else {
                items.push(item.clone());
            }
            changes.push(item);
        }
        for block in plan_calls {
            tools::observe_plan_call(turn, block);
        }
    } else if frame["type"] == "user" {
        for block in frame["message"]["content"].as_array().into_iter().flatten() {
            if block["type"] != "tool_result" {
                continue;
            }
            let Some(items) = turn["items"].as_array_mut() else {
                return changes;
            };
            if let Some(item) = items.iter_mut().find(|i| i["id"] == block["tool_use_id"]) {
                let call = item["toolCallAtMs"].as_u64();
                let result = item["toolResultAtMs"]
                    .as_u64()
                    .or_else(|| frame["timestampMs"].as_u64().filter(|at| *at > 0));
                tools::apply_result(item, block, frame);
                if let Some(at) = call {
                    item["toolCallAtMs"] = json!(at);
                }
                // 后台工具这里只统计到原生返回“已启动”，后续任务通知不能延长原轮次。
                if let Some(at) = result.filter(|at| call.is_some_and(|call| *at >= call)) {
                    item["toolResultAtMs"] = json!(at);
                }
                changes.push(item.clone());
            } else if let Some(item) = tools::observe_plan_result(turn, block, frame) {
                // 失败的任务清单调用不改变计划，单独显示通用失败卡片保留原生报错。
                if let Some(items) = turn["items"].as_array_mut() {
                    match items.iter_mut().find(|old| old["id"] == item["id"]) {
                        Some(old) => *old = item.clone(),
                        None => items.push(item.clone()),
                    }
                }
                changes.push(item);
            }
        }
    } else if frame["type"] == "stream_event" {
        let event = &frame["event"];
        if event["type"] == "message_start" {
            TurnMut::new(turn).set_claude_message_id(event["message"]["id"].clone());
        } else if event["type"] == "content_block_delta" {
            let message = TurnRef::new(turn)
                .claude_message_id()
                .unwrap_or("assistant");
            let id = format!("{message}-{}", event["index"].as_u64().unwrap_or(0));
            let thinking = event["delta"]["type"] == "thinking_delta";
            let text = if thinking {
                event["delta"]["thinking"].as_str()
            } else {
                event["delta"]["text"].as_str()
            };
            if let Some(text) = text {
                let Some(items) = turn["items"].as_array_mut() else {
                    return changes;
                };
                let index = items.iter().position(|i| i["id"] == id).unwrap_or_else(|| {
                    items.push(if thinking {
                        json!({"id":id,"type":"reasoning","summary":[""],"status":"inProgress"})
                    } else {
                        json!({"id":id,"type":"agentMessage","text":"","status":"inProgress"})
                    });
                    items.len() - 1
                });
                let slot = if thinking {
                    &mut items[index]["summary"][0]
                } else {
                    &mut items[index]["text"]
                };
                *slot = json!(format!("{}{text}", slot.as_str().unwrap_or("")));
                changes.push(items[index].clone());
            }
        }
    }
    changes
}
