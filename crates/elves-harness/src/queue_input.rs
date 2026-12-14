//! 排队编辑与普通发送共用的输入内容；恢复用元数据不参与原生执行。
use serde_json::{Value, json};

use super::ApiError;
use crate::item_ref::{PayloadMapMut, PayloadMapRef, PayloadRef};

/// 用户选择方案 A：草稿中行内 `@` 工作区文件/目录提及上限，与后端行内提取上限保持一致。
pub(crate) const MAX_FILE_MENTIONS: usize = 32;

/// 用户要求（2026-12-10）：排队消息取回为普通草稿时记录原队列位置锚点（后续消息 ID 列表），上限与单会话队列容量 100 对齐。
pub(crate) const MAX_QUEUE_INSERT_BEFORE_IDS: usize = 100;

/// 重启恢复与整队系统暂停共用的统一重启暂停原因文案（R33-Q26）。
pub(crate) const RESTART_PAUSED_REASON: &str = "服务曾重启，队列已暂停，请核对后手动重试";
/// 重启恢复将未完成的旧版服务端 `editing` 槽位转为可见系统暂停时的统一原因文案。
const RESTART_EDITING_PAUSED_REASON: &str =
    "服务曾重启，未完成的排队编辑已恢复为暂停项，请核对后重试或重新取回编辑";

/// 跨后端队列消息状态字段的可变引用视图，供共享暂停与重启恢复逻辑原地更新。
pub(crate) struct QueueMessageMut<'a> {
    pub(crate) direct: bool,
    pub(crate) state: &'a mut String,
    pub(crate) manual_paused: &'a mut bool,
    pub(crate) reason: &'a mut String,
    pub(crate) since: Option<&'a mut u64>,
}

/// 供跨后端队列暂停与重启恢复共享逻辑访问排队消息状态的轻量适配 trait。
pub(crate) trait QueueMessageAccess {
    fn as_queue_message_mut(&mut self) -> QueueMessageMut<'_>;
}

/// 供跨后端队列暂停与重启恢复共享逻辑访问排队编辑记录的轻量适配 trait。
pub(crate) trait QueueEditAccess {
    type Message: QueueMessageAccess;

    fn as_queue_edit_mut(&mut self) -> (&mut String, &mut Self::Message);
}

/// 判断队列中是否存在尚未确认送达结果的在途或未知消息（含隐藏直发保护项）。
pub(crate) fn has_unconfirmed_message_state<'a>(states: impl IntoIterator<Item = &'a str>) -> bool {
    states
        .into_iter()
        .any(|state| matches!(state, "sending" | "unknown"))
}

/// 将单条非直发的待发送或手动暂停消息（兼容旧存档空串状态）升级为系统暂停；
/// 仅在原为手动暂停或原原因为空时写入 `reason`，避免覆盖已有系统暂停原因。
/// 返回 `true` 表示发生了实际状态变更。
pub(crate) fn freeze_pending_message<M: QueueMessageAccess>(message: &mut M, reason: &str) -> bool {
    let fields = message.as_queue_message_mut();
    if fields.direct {
        return false;
    }
    let was_manual = fields.state == "paused" && *fields.manual_paused;
    if !(fields.state.is_empty() || fields.state == "queued" || was_manual) {
        return false;
    }
    *fields.state = "paused".into();
    *fields.manual_paused = false;
    if was_manual || fields.reason.is_empty() {
        *fields.reason = reason.to_owned();
    }
    true
}

/// 批量冻结队列中所有非直发的待发/手动暂停消息与进行中编辑原件为系统暂停：
/// 避免后续直接发送、单条引导或撤销并发编辑（Ctrl+Z）时误放行旧消息或掩盖真实系统暂停原因。
pub(crate) fn freeze_pending_messages_and_edits<'a, M, E>(
    messages: impl IntoIterator<Item = &'a mut M>,
    edits: impl IntoIterator<Item = &'a mut E>,
    reason: &str,
) -> bool
where
    M: QueueMessageAccess + 'a,
    E: QueueEditAccess<Message = M> + 'a,
{
    let mut changed = false;
    for message in messages {
        if freeze_pending_message(message, reason) {
            changed = true;
        }
    }
    // 多条并发编辑期间发生暂停：同步将进行中的原始消息状态标记为系统暂停，
    // 避免后续提交其中一条并清除 paused 后，撤销另一条（Ctrl+Z）误复活为可执行 queued 或掩盖系统原因。
    for edit in edits {
        let (edit_state, original) = edit.as_queue_edit_mut();
        if edit_state == crate::queue_edit::EDIT_STATE_EDITING
            && freeze_pending_message(original, reason)
        {
            changed = true;
        }
    }
    changed
}

/// 服务重启后恢复队列状态：
/// - 用户要求断线不丢消息：派发中断只能待核对，服务重启绝不能把未知结果恢复成可自动发送；
///   所有 `sending` 项（含 `direct`）统一转为 `unknown`、保留 `direct` 标志并暂停整队（R33-Q26 方案 A）；
/// - 用户要求（2026-12-09）：重启后不再保留旧版服务端 `editing` 事务，恢复为可见系统暂停项并将活跃 `edits` 置为 `canceled`；
/// - 当 `prune_non_unknown_direct` 为 `true` 时，清理未进入 `sending` 的僵尸 `direct` 保护项（不误删刚转为 `unknown` 的 `direct` 项）；
/// - 整队处于暂停时，统一冻结剩余非直发的待发/手动暂停项（兼容空串状态）并写入统一重启暂停文案。
pub(crate) fn recover_queue_after_restart<'a, M, E>(
    messages: &mut Vec<M>,
    edits: impl IntoIterator<Item = &'a mut E>,
    paused: &mut bool,
    revision: &mut u64,
    sending_unknown_reason: &str,
    prune_non_unknown_direct: bool,
) -> bool
where
    M: QueueMessageAccess,
    E: QueueEditAccess<Message = M> + 'a,
{
    let mut changed = false;
    for message in messages.iter_mut() {
        let fields = message.as_queue_message_mut();
        if fields.state == "sending" {
            *fields.state = "unknown".into();
            *fields.reason = sending_unknown_reason.to_owned();
            if let Some(since) = fields.since {
                // 从服务重启起算：重启后对端重新接上原生会话，这段时间里仍可能出现接收记录。
                *since = elves_core::now_ms();
            }
            *paused = true;
            changed = true;
        } else if fields.state == crate::queue_edit::EDIT_STATE_EDITING {
            *fields.state = "paused".into();
            *fields.manual_paused = false;
            *fields.reason = RESTART_EDITING_PAUSED_REASON.into();
            changed = true;
        }
    }
    for edit in edits {
        let (edit_state, _) = edit.as_queue_edit_mut();
        if edit_state == crate::queue_edit::EDIT_STATE_EDITING {
            *edit_state = "canceled".into();
            changed = true;
        }
    }
    if prune_non_unknown_direct {
        let before = messages.len();
        messages.retain_mut(|message| {
            let fields = message.as_queue_message_mut();
            !fields.direct || fields.state == "unknown"
        });
        if messages.len() != before {
            changed = true;
        }
    }
    if *paused {
        for message in messages.iter_mut() {
            if freeze_pending_message(message, RESTART_PAUSED_REASON) {
                changed = true;
            }
        }
    }
    if changed {
        *revision += 1;
    }
    changed
}

/// 按 `payload["queueInsertBeforeIds"]` 计算重新入队的插入位置：
/// 依次匹配第一个仍在当前队列中且允许插在其前面的非在途消息，命中则插到其前方，否则回退队尾。
/// 仅影响排队顺序，不改变消息校验、执行或直发语义。
/// 构造空队列只读快照（Antigravity 与 Claude 子智能体 `queue()` 共用）。
pub(crate) fn empty_queue_snapshot(thread_id: &str, epoch: &str) -> Value {
    json!({
        "ok": true,
        "threadId": thread_id,
        "queueEpoch": epoch,
        "queueRevision": 0,
        "queuedMessages": [],
        "queuedEdits": [],
        "queuePaused": false,
    })
}

/// 构造三后端统一的远程队列变更推送事件（方法名与负载结构单一来源）。
pub(crate) fn queue_changed_event(snapshot: Value) -> Value {
    json!({
        "method": "thread/queue/changed",
        "params": snapshot,
    })
}

/// 异步读取最新队列快照并推送三后端统一的 `thread/queue/changed` 变更事件（读取失败时静默跳过）。
pub(crate) async fn publish_queue_changed<F, E>(queue_fut: F, publish: impl FnOnce(Value))
where
    F: std::future::Future<Output = Result<Value, E>>,
{
    if let Ok(snapshot) = queue_fut.await {
        publish(queue_changed_event(snapshot));
    }
}

pub(crate) fn insert_index_for_anchors<T>(
    items: &[T],
    payload: &Value,
    is_eligible: impl Fn(&T) -> bool,
    item_id: impl Fn(&T) -> &str,
) -> usize {
    let Some(anchors) = payload
        .get("queueInsertBeforeIds")
        .and_then(Value::as_array)
    else {
        return items.len();
    };
    for anchor in anchors.iter().take(MAX_QUEUE_INSERT_BEFORE_IDS) {
        let Some(anchor_id) = anchor.as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(pos) = items
            .iter()
            .position(|item| is_eligible(item) && item_id(item) == anchor_id)
        {
            return pos;
        }
    }
    items.len()
}

/// 当直发引导保护项降级翻转为可见排队项时，若携带 `queueInsertBeforeIds`，将其从队尾移回对应锚点位置。
pub(crate) fn reposition_for_anchors<T>(
    items: &mut Vec<T>,
    target_id: &str,
    is_eligible: impl Fn(&T) -> bool,
    item_id: impl Fn(&T) -> &str,
    item_payload: impl Fn(&T) -> &Value,
) {
    let Some(current_pos) = items.iter().position(|item| item_id(item) == target_id) else {
        return;
    };
    let has_anchors = item_payload(&items[current_pos])
        .get("queueInsertBeforeIds")
        .and_then(Value::as_array)
        .is_some_and(|list| !list.is_empty());
    if !has_anchors {
        return;
    }
    let item = items.remove(current_pos);
    let insert_idx = insert_index_for_anchors(items, item_payload(&item), is_eligible, item_id);
    items.insert(insert_idx, item);
}

pub(crate) fn prompt(payload: &Value) -> &Value {
    payload.get("inputPrompt").unwrap_or(&payload["prompt"])
}

/// 供会话默认标题（侧边 15 字 / Claude 30 字 / AGY 36 字）使用的纯净源文本：
/// 含引用时优先取纯提问（空正文仅引用时取首条引用脱壳摘要），避免首行 `> [AI]` 污染标题。
pub(crate) fn title_prompt(payload: &Value) -> &Value {
    PayloadRef::new(payload)
        .quote_title_source_value()
        .unwrap_or_else(|| prompt(payload))
}

/// 供 AI 自动命名使用的源文本：纯提问置于最前避免被截断，末尾附极简引用出处摘要。
pub(crate) fn naming_prompt(payload: &Value) -> &Value {
    PayloadRef::new(payload)
        .quote_naming_source_value()
        .unwrap_or_else(|| title_prompt(payload))
}

pub(crate) fn file_source(file: &Value) -> String {
    elves_core::sha256_hex(&serde_json::to_string(file).unwrap_or_default())
}

pub(crate) fn image_source(image: &Value) -> String {
    if let Some(path) = image["localPath"].as_str() {
        return path.to_owned();
    }
    inline_image_source(image)
}

pub(crate) fn inline_image_source(image: &Value) -> String {
    image["dataUrl"]
        .as_str()
        .and_then(|s| super::decode_data_image(s, super::MAX_INPUT_IMAGE_BYTES).ok())
        .map(|i| format!("inline:{}", elves_core::sha256_hex(&i.bytes)))
        .unwrap_or_default()
}

/// 从队列消息载荷中映射前端视图所需的图片附件列表，优先取 `localPath` 兜底 `dataUrl`（R33-D8）。
pub(crate) fn image_attachments(payload: &Value) -> Vec<Value> {
    payload["images"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|image| {
            json!({
                "src": image.get("localPath").unwrap_or(&image["dataUrl"]),
                "name": image["name"],
            })
        })
        .collect()
}

/// 跨后端排队消息只读视图输入参数（R33-Q28 统一模型，纯数据无后端名分支）。
pub(crate) struct QueuedMessageViewInput<'a> {
    pub(crate) id: &'a str,
    pub(crate) payload: &'a Value,
    pub(crate) compact: bool,
    pub(crate) created_at: u64,
    pub(crate) state: &'a str,
    pub(crate) manual_paused: bool,
    pub(crate) reason: &'a str,
    pub(crate) queue_paused: bool,
}

/// 构造三后端统一的排队消息只读视图（R33-Q28 方案 B）。
/// `pausedReason` 优先级：`reason` 非空 > `unknown` > `manual_paused` > `paused` 默认兜底 > `null`。
pub(crate) fn build_queued_message_view(input: QueuedMessageViewInput<'_>) -> Value {
    let prompt_value = prompt(input.payload);
    let paused = input.state == "paused" || input.queue_paused;
    let manual_paused = input.state == "paused" && input.manual_paused;
    let paused_reason = if !input.reason.is_empty() {
        json!(input.reason)
    } else if input.state == "unknown" {
        json!("消息送达状态待核对")
    } else if manual_paused {
        json!("已暂停自动发送，点击重试恢复")
    } else if paused {
        json!("队列已暂停")
    } else {
        Value::Null
    };
    let status = match input.state {
        "sending" => "sending",
        "unknown" => "outcome-unknown",
        _ => "queued",
    };
    json!({
        "id": input.id,
        "clientUserMessageId": input.payload["clientUserMessageId"],
        "action": if input.compact { "compact" } else { "send" },
        "text": if input.compact { json!("压缩上下文") } else { prompt_value.clone() },
        "prompt": prompt_value,
        "createdAt": input.created_at,
        "remoteQueueSource": "remote",
        "canSendNow": matches!(input.state, "queued" | "paused" | ""),
        "paused": paused,
        "manualPaused": manual_paused,
        "pausedReason": paused_reason,
        "remoteDeliveryState": if input.state == "unknown" { "outcome-unknown" } else { "queued" },
        "submission": { "status": status },
        "context": {
            "prompt": prompt_value,
            "imageAttachments": image_attachments(input.payload),
            "fileAttachments": files(input.payload),
            "skills": input.payload["skills"],
            "quotes": input.payload["quotes"],
            "composerDraft": input.payload["composerDraft"],
            "completeInput": true,
        },
        "submissionOptions": {
            "clientUserMessageId": input.payload["clientUserMessageId"],
            "model": input.payload["model"],
            "reasoningEffort": input.payload["reasoningEffort"],
        },
    })
}

/// 校验并原地重排队列中的可见待发项（`queued` / `paused`），隐藏项或编辑中槽位保留在原位（R33-Q29）。
pub(crate) fn reorder_visible_items<T: Clone>(
    items: &mut [T],
    payload: &Value,
    is_visible: impl Fn(&T) -> bool,
    item_id: impl Fn(&T) -> &str,
    item_state: impl Fn(&T) -> &str,
) -> Result<(), ApiError> {
    let visible: Vec<_> = items.iter().filter(|item| is_visible(item)).collect();
    let ids = payload["messageIds"]
        .as_array()
        .ok_or_else(|| ApiError::new(400, "队列顺序无效"))?;
    let expected = payload["expectedMessageIds"]
        .as_array()
        .ok_or_else(|| ApiError::new(400, "缺少队列顺序基线"))?;
    if ids.len() != visible.len()
        || expected.len() != visible.len()
        || visible
            .iter()
            .zip(expected)
            .any(|(item, id)| id != &json!(item_id(item)))
        || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
        || visible
            .iter()
            .any(|item| !matches!(item_state(item), "queued" | "paused"))
        || ids
            .iter()
            .any(|id| !visible.iter().any(|item| id == &json!(item_id(item))))
    {
        return Err(ApiError::new(409, "队列顺序已变化，请刷新后重试"));
    }
    // 只重排仍可见的待发项，取回草稿的槽位留在原处。
    let mut reordered: Vec<_> = visible.into_iter().cloned().collect();
    reordered.sort_by_key(|item| {
        ids.iter()
            .position(|id| id == &json!(item_id(item)))
            .unwrap_or(usize::MAX)
    });
    for (slot, message) in items
        .iter_mut()
        .filter(|item| is_visible(item))
        .zip(reordered)
    {
        *slot = message;
    }
    Ok(())
}

pub(crate) fn files(payload: &Value) -> Vec<Value> {
    payload["files"].as_array().into_iter().flatten().map(|file| {
        json!({"kind":file["kind"],"name":file["name"],"size":file["size"],"path":file["path"],"staged":file["staged"],
            "source":file_source(file)})
    }).collect()
}

pub(crate) fn fingerprint(action: &str, payload: &Value) -> String {
    // 在附件落盘/路径映射前计算，浏览器只读核对使用相同原始输入；未知回执不能重发。
    let images: Vec<_> = payload["images"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|i| json!([i["name"], i["mime"], i["dataUrl"], i["size"]]))
        .collect();
    let mut parts = vec![
        json!(action),
        if action == "editQueued" {
            json!(payload["prompt"].as_str().map(str::trim))
        } else {
            Value::Null
        },
        payload["retainedImageSources"].clone(),
        json!(images),
    ];
    let has_staged_or_local_images = payload["images"].as_array().is_some_and(|list| {
        list.iter()
            .any(|image| image.get("staged").is_some() || image.get("localPath").is_some())
    });
    if has_staged_or_local_images
        || [
            "skills",
            "files",
            "retainedFileSources",
            "composerDraft",
            "quotes",
        ]
        .iter()
        .any(|key| payload.get(key).is_some())
    {
        parts.push(json!({
            "skills": payload["skills"],
            "files": payload["files"],
            "retainedFileSources": payload["retainedFileSources"],
            "composerDraft": payload["composerDraft"],
            "quotes": payload["quotes"],
            "stagedImages": payload["images"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|image| {
                    if image.get("staged").is_some() {
                        image["staged"].clone()
                    } else {
                        image["localPath"].clone()
                    }
                })
                .collect::<Vec<_>>()
        }));
    }
    elves_core::sha256_hex(&serde_json::to_string(&parts).unwrap_or_default())
}

pub(crate) fn operation_fingerprint(action: &str, payload: &Value) -> String {
    PayloadRef::new(payload)
        .queue_edit_fingerprint()
        .map(str::to_owned)
        .unwrap_or_else(|| fingerprint(action, payload))
}

const MAX_DRAFT_ORDER: u64 = 100_000;

fn has_valid_optional_order(obj: &serde_json::Map<String, Value>) -> bool {
    PayloadMapRef::new(obj)
        .order_value()
        .is_none_or(|value| value.as_u64().is_some_and(|n| n <= MAX_DRAFT_ORDER))
}

pub(crate) fn validate_draft(payload: &Value) -> Result<(), ApiError> {
    if let Some(skills) = payload.get("skills") {
        let Some(skills) = skills.as_array().filter(|skills| skills.len() <= 16) else {
            return Err(ApiError::new(400, "Skill 选择无效，最多选择 16 项"));
        };
        for skill in skills {
            if skill["name"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s.len() > 256)
                || skill["path"]
                    .as_str()
                    .is_none_or(|s| s.is_empty() || s.len() > 4096)
            {
                return Err(ApiError::new(400, "Skill 选择无效"));
            }
        }
    }
    if let Some(quotes) = payload.get("quotes") {
        crate::quote_refs::validate_draft_quotes(quotes)?;
    }
    if let Some(draft) = payload.get("composerDraft") {
        if draft.as_object().is_none_or(|o| {
            o.keys().any(|k| {
                !["text", "skills", "quotes", "fileMentions", "inlineQuotes"].contains(&k.as_str())
            })
        }) || draft["text"].as_str().is_none_or(|s| s.len() > 128 * 1024)
            || draft["skills"].as_array().is_none_or(|skills| {
                skills.len() > 16
                    || skills.iter().any(|s| {
                        s.as_object()
                            .is_none_or(|obj| !has_valid_optional_order(obj))
                            || PayloadRef::new(s).offset().is_none_or(|n| n > 128 * 1024)
                            || s["name"]
                                .as_str()
                                .is_none_or(|s| s.is_empty() || s.len() > 256)
                            || s["path"]
                                .as_str()
                                .is_none_or(|s| s.is_empty() || s.len() > 4096)
                    })
            })
        {
            return Err(ApiError::new(400, "输入草稿格式无效"));
        }
        // 用户选择方案 A + 对齐 Codex App 跨项目单草稿：草稿允许携带可选 fileMentions（行内 @ 工作区文件/目录提及元数据），
        // 严格白名单校验 4 个必需字段及可选 `projectId` / `_order` 与工作区相对路径安全边界，不合法统一返回 400。
        if let Some(file_mentions) = draft.get("fileMentions") {
            let Some(mentions) = file_mentions
                .as_array()
                .filter(|items| items.len() <= MAX_FILE_MENTIONS)
            else {
                return Err(ApiError::new(400, "输入草稿格式无效"));
            };
            for item in mentions {
                let Some(obj) = item.as_object() else {
                    return Err(ApiError::new(400, "输入草稿格式无效"));
                };
                if !PayloadMapRef::new(obj).has_only_allowed_draft_file_mention_keys() {
                    return Err(ApiError::new(400, "输入草稿格式无效"));
                }
                let path_ok = obj
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .is_some_and(|p| {
                        crate::quote_refs::validate_workspace_relative_path(p).is_ok()
                    });
                let name_ok = obj.get("name").and_then(Value::as_str).is_some_and(|n| {
                    !n.is_empty()
                        && n.chars().count() <= 256
                        && !n
                            .chars()
                            .any(|c| c.is_control() || c == '\u{7f}' || c == '\u{200b}')
                });
                let is_dir_ok = obj.get("isDir").is_some_and(Value::is_boolean);
                let project_id_ok = match obj.get("projectId") {
                    None => true,
                    Some(v) => v.as_str().is_some_and(|pid| {
                        !pid.is_empty()
                            && pid.len() <= 160
                            && !pid.chars().any(|c| c.is_control() || c == '\u{7f}')
                    }),
                };
                let offset_ok = PayloadMapRef::new(obj)
                    .offset()
                    .is_some_and(|n| n <= 128 * 1024);
                let order_ok = has_valid_optional_order(obj);
                // 携带 projectId 的跨项目提及必须附带前端序列化产出的精确 promptRange，杜绝无定位信息静默落为当前工作区相对路径。
                let range_ok = match obj.get("promptRange") {
                    None => obj.get("projectId").is_none(),
                    Some(v) => v.as_array().is_some_and(|pair| {
                        pair.len() == 2
                            && match (pair[0].as_u64(), pair[1].as_u64()) {
                                (Some(s), Some(e)) => s < e && e <= 128 * 1024,
                                _ => false,
                            }
                    }),
                };
                if !(path_ok
                    && name_ok
                    && is_dir_ok
                    && project_id_ok
                    && offset_ok
                    && order_ok
                    && range_ok)
                {
                    return Err(ApiError::new(400, "输入草稿格式无效"));
                }
            }
        }
        if let Some(quotes) = draft.get("quotes") {
            crate::quote_refs::validate_draft_quotes(quotes)?;
            if quotes.as_array().is_some_and(|l| !l.is_empty())
                && !crate::quote_refs::has_quotes(payload)
            {
                return Err(ApiError::new(
                    400,
                    "携带引用的请求必须同时提供顶层 quotes 字段",
                ));
            }
        }
        // 用户要求（2026-12-09）：短内容引用可内联在编辑信息中，草稿同步保存带偏移与顺序的 inlineQuotes 供排队/定时无损恢复。
        if let Some(inline_quotes) = draft.get("inlineQuotes") {
            crate::quote_refs::validate_draft_inline_quotes(inline_quotes)?;
            if inline_quotes.as_array().is_some_and(|l| !l.is_empty())
                && !crate::quote_refs::has_quotes(payload)
            {
                return Err(ApiError::new(
                    400,
                    "携带引用的请求必须同时提供顶层 quotes 字段",
                ));
            }
        }
    }
    if let Some(sources) = payload.get("retainedFileSources") {
        if sources.as_array().is_none_or(|values| {
            values.len() > 16
                || values.iter().any(|s| {
                    s.as_str()
                        .is_none_or(|s| !elves_core::is_hex_len(s, 64, false))
                })
                || values
                    .iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    != values.len()
        }) {
            return Err(ApiError::new(400, "保留文件的来源无效"));
        }
    }
    Ok(())
}

pub(crate) fn edit_content(
    original: &Value,
    edit: &Value,
    native_paths: bool,
) -> anyhow::Result<Value> {
    validate_draft(edit)?;
    let mut updated = original.clone();
    if !updated.is_object() {
        return Err(ApiError::new(400, "排队消息载荷必须是对象").into());
    }
    updated["prompt"] = prompt(edit).clone();
    if let Some(obj) = updated.as_object_mut() {
        obj.remove("inputPrompt");
    }
    // 用户要求明确增删 Skill/文件/引用；新协议的空数组表示清空，旧客户端省略字段仍保留原内容。
    if let Some(skills) = edit.get("skills") {
        updated["skills"] = skills.clone();
    }
    if let Some(quotes) = edit.get("quotes") {
        if quotes.as_array().is_some_and(|list| !list.is_empty()) {
            updated["quotes"] = quotes.clone();
        } else {
            if crate::quote_refs::has_composer_draft_quotes(edit) {
                return Err(ApiError::new(
                    400,
                    "编辑排队消息时顶层 quotes 与 composerDraft.quotes 不一致",
                )
                .into());
            }
            if let Some(obj) = updated.as_object_mut() {
                obj.remove("quotes");
            }
        }
    } else {
        // 严禁省略顶层 quotes 仅通过 composerDraft.quotes 写入引用（避免绕过顶层组装、/goal 目标模式拒绝与 128 KiB 校验）。
        if crate::quote_refs::has_composer_draft_quotes(edit) {
            return Err(
                ApiError::new(400, "编辑含引用的排队消息时必须同时提供顶层 quotes 字段").into(),
            );
        }
        // 无论是否携带旧版 composerDraft（如 OPT-011 前支持 queuedDraftEditing 但不知 quotes 的旧客户端），
        // 省略顶层 quotes 时绝不允许静默清空或撕裂原排队消息的引用与原生 mention，一律返回 409。
        if crate::quote_refs::has_quotes(original) {
            return Err(
                ApiError::new(409, "该排队消息包含引用内容，请更新客户端或撤回后重新编辑").into(),
            );
        }
        if edit.get("composerDraft").is_some()
            && let Some(obj) = updated.as_object_mut()
        {
            obj.remove("quotes");
        }
    }
    let updated_obj = updated
        .as_object_mut()
        .ok_or_else(|| ApiError::new(400, "排队消息载荷必须是对象"))?;
    let mut updated_payload = PayloadMapMut::new(updated_obj);
    updated_payload.clear_agy_external_media_blocks();
    updated_payload.sync_quote_source_metadata_from(PayloadRef::new(edit));
    updated_obj.remove("composerDraft");
    if let Some(draft) = edit.get("composerDraft") {
        updated_obj.insert("composerDraft".into(), draft.clone());
    }
    let originals: Vec<_> = original["files"].as_array().into_iter().flatten().collect();
    let retained = edit["retainedFileSources"].as_array();
    if let Some(sources) = retained {
        if sources
            .iter()
            .any(|source| !originals.iter().any(|f| *source == json!(file_source(f))))
        {
            return Err(ApiError::new(409, "保留文件的来源已变化，请重新核对队列").into());
        }
    }
    let mut files: Vec<_> = originals
        .into_iter()
        .filter(|file| retained.is_none_or(|sources| sources.contains(&json!(file_source(file)))))
        .cloned()
        .collect();
    files.extend(edit["files"].as_array().into_iter().flatten().cloned());
    if files.len() > 16 {
        return Err(ApiError::new(400, "每条消息最多包含 16 个文件或文件夹附件").into());
    }
    // 取回的附件与新增附件合并后仍受普通输入上限约束；本机流式附件不计入内联字节上限。
    if files
        .iter()
        .map(|f| f["entries"].as_u64().unwrap_or(1))
        .sum::<u64>()
        > 512
        || files
            .iter()
            .filter(|f| f["staged"].is_null())
            .map(|f| f["size"].as_u64().unwrap_or(0))
            .fold(0_u64, u64::saturating_add)
            > 12 * 1024 * 1024
    {
        return Err(ApiError::new(400, "保留和新增附件合计超过单条消息的附件上限").into());
    }
    if original.get("files").is_some() || edit.get("files").is_some() || retained.is_some() {
        updated["files"] = json!(files);
        if native_paths {
            let paths = files
                .iter()
                .filter_map(|file| file["path"].as_str().map(str::to_owned))
                .collect();
            super::input_files::append_paths(&mut updated, paths);
        }
    }
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_draft_accepts_and_rejects_file_mentions_boundaries() {
        // 缺省 fileMentions 与空数组均放行
        assert!(
            validate_draft(&json!({
                "composerDraft": { "text": "hello", "skills": [] }
            }))
            .is_ok()
        );
        assert!(
            validate_draft(&json!({
                "composerDraft": { "text": "hello", "skills": [], "fileMentions": [] }
            }))
            .is_ok()
        );

        // 合法 fileMentions（文件与目录，含边界 _offset = 128*1024 与 32 项上限）
        let max_items: Vec<Value> = (0..MAX_FILE_MENTIONS)
            .map(|i| {
                json!({
                    "path": format!("src/f{i}.rs"),
                    "name": format!("f{i}.rs"),
                    "isDir": i % 2 == 0,
                    "_offset": if i == 0 { 128 * 1024 } else { i as u64 }
                })
            })
            .collect();
        assert!(
            validate_draft(&json!({
                "composerDraft": {
                    "text": "@src/f0.rs",
                    "skills": [],
                    "fileMentions": max_items
                }
            }))
            .is_ok()
        );

        // 可选 `_order` 放行合法非负整数（0..=100_000）且向后兼容无 `_order` 旧草稿
        assert!(validate_draft(&json!({
            "composerDraft": {
                "text": "@src/f0.rs $my-skill",
                "skills": [{"name": "my-skill", "path": "skills/my-skill/SKILL.md", "_offset": 11, "_order": 1}],
                "fileMentions": [
                    {"path": "src/f0.rs", "name": "f0.rs", "isDir": false, "_offset": 0, "_order": 0},
                    {"path": "src", "name": "src", "isDir": true, "_offset": 0, "_order": MAX_DRAFT_ORDER}
                ]
            }
        }))
        .is_ok());

        // 各类非法边界统一返回 400 "输入草稿格式无效"
        let over_limit: Vec<Value> = (0..=MAX_FILE_MENTIONS)
            .map(|i| json!({"path": format!("src/f{i}.rs"), "name": format!("f{i}.rs"), "isDir": false, "_offset": 0}))
            .collect();
        let long_name = "a".repeat(257);
        let invalid_cases = [
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": "not-array"}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": over_limit}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "../secret", "name": "secret", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": ".git/config", "name": "config", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "/etc/passwd", "name": "passwd", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "", "name": "a", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": long_name, "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a\nb.rs", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": "false", "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 128 * 1024 + 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": -1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": -1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": MAX_DRAFT_ORDER + 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": "0"}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": 1.5}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": null}]}}),
            json!({"composerDraft": {"text": "x", "skills": [{"name": "s", "path": "skills/s/SKILL.md", "_offset": 0, "_order": -1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [{"name": "s", "path": "skills/s/SKILL.md", "_offset": 0, "_order": MAX_DRAFT_ORDER + 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "extra": 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "_offset": 0}]}}),
        ];
        for bad in invalid_cases {
            let err = validate_draft(&bad).expect_err(&format!("应拒绝非法草稿: {bad}"));
            assert_eq!(err.status_code(), 400);
            assert_eq!(err.message, "输入草稿格式无效");
        }
    }

    #[derive(Clone)]
    struct TestQueueMessage {
        id: &'static str,
        direct: bool,
        state: String,
        manual_paused: bool,
        reason: String,
        track_since: bool,
        since: u64,
    }

    impl TestQueueMessage {
        fn new(id: &'static str, state: &str) -> Self {
            Self {
                id,
                direct: false,
                state: state.to_owned(),
                manual_paused: false,
                reason: String::new(),
                track_since: false,
                since: 0,
            }
        }
    }

    impl QueueMessageAccess for TestQueueMessage {
        fn as_queue_message_mut(&mut self) -> QueueMessageMut<'_> {
            QueueMessageMut {
                direct: self.direct,
                state: &mut self.state,
                manual_paused: &mut self.manual_paused,
                reason: &mut self.reason,
                since: self.track_since.then_some(&mut self.since),
            }
        }
    }

    struct TestQueueEdit {
        state: String,
        original: TestQueueMessage,
    }

    impl QueueEditAccess for TestQueueEdit {
        type Message = TestQueueMessage;

        fn as_queue_edit_mut(&mut self) -> (&mut String, &mut Self::Message) {
            (&mut self.state, &mut self.original)
        }
    }

    #[test]
    fn recover_queue_after_restart_cases() {
        let make_msg =
            |id: &'static str, state: &str, direct: bool, manual: bool, track_since: bool| {
                let mut m = TestQueueMessage::new(id, state);
                m.direct = direct;
                m.manual_paused = manual;
                m.track_since = track_since;
                m
            };

        // 1) prune_non_unknown_direct = true (AGY): 保留 direct+sending 为 unknown、清理僵尸 direct+queued、
        //    取消 editing 并冻结其余待发项；since=None 不改写。
        let mut agy_msgs = vec![
            make_msg("d-send", "sending", true, false, false),
            make_msg("d-zombie", "queued", true, false, false),
            make_msg("empty", "", false, false, false),
            make_msg("manual", "paused", false, true, false),
            make_msg("editing", "editing", false, false, false),
        ];
        let mut agy_edits = vec![TestQueueEdit {
            state: "editing".into(),
            original: TestQueueMessage::new("editing", "queued"),
        }];
        let mut agy_paused = false;
        let mut agy_rev = 0;
        assert!(recover_queue_after_restart(
            &mut agy_msgs,
            &mut agy_edits,
            &mut agy_paused,
            &mut agy_rev,
            "服务曾重启，消息送达结果待核对，未自动重发",
            true,
        ));
        assert!(agy_paused);
        assert_eq!(agy_rev, 1);
        assert_eq!(agy_edits[0].state, "canceled");
        let agy_summary: Vec<_> = agy_msgs
            .iter()
            .map(|m| {
                (
                    m.id,
                    m.direct,
                    m.state.as_str(),
                    m.manual_paused,
                    m.reason.as_str(),
                    m.since,
                )
            })
            .collect();
        assert_eq!(
            agy_summary,
            vec![
                (
                    "d-send",
                    true,
                    "unknown",
                    false,
                    "服务曾重启，消息送达结果待核对，未自动重发",
                    0
                ),
                ("empty", false, "paused", false, RESTART_PAUSED_REASON, 0),
                ("manual", false, "paused", false, RESTART_PAUSED_REASON, 0),
                (
                    "editing",
                    false,
                    "paused",
                    false,
                    RESTART_EDITING_PAUSED_REASON,
                    0
                ),
            ]
        );

        // 2) prune_non_unknown_direct = false (Claude) 与无变更空操作对比
        for (msgs_in, prune, expected_changed, expected_rev, expect_since_set) in [
            (
                vec![
                    make_msg("c-send", "sending", true, false, true),
                    make_msg("c-queued", "queued", true, false, false),
                ],
                false,
                true,
                6u64,
                true,
            ),
            (
                vec![make_msg("idle", "queued", false, false, false)],
                true,
                false,
                5,
                false,
            ),
        ] {
            let mut msgs = msgs_in;
            let mut edits: Vec<TestQueueEdit> = Vec::new();
            let mut paused = false;
            let mut rev = 5;
            assert_eq!(
                recover_queue_after_restart(
                    &mut msgs,
                    &mut edits,
                    &mut paused,
                    &mut rev,
                    "消息送达结果待核对，未自动重发",
                    prune,
                ),
                expected_changed
            );
            assert_eq!(rev, expected_rev);
            assert_eq!(paused, expected_changed);
            assert_eq!(msgs[0].since > 0, expect_since_set);
            if expected_changed {
                assert_eq!(msgs.len(), 2);
                assert_eq!(msgs[0].state, "unknown");
                assert_eq!(msgs[0].reason, "消息送达结果待核对，未自动重发");
                assert_eq!(msgs[1].state, "queued");
            }
        }
    }

    #[test]
    fn build_queued_message_view_cases() {
        let payload = json!({
            "prompt": "p0", "inputPrompt": "p1", "clientUserMessageId": "c1", "model": "m",
            "reasoningEffort": "high", "skills": ["s"], "quotes": ["q"], "composerDraft": {"text": "d"},
            "files": [{"name": "a.txt"}],
            "images": [{"localPath": "/a.png", "dataUrl": "d1", "name": "a"}, {"dataUrl": "d2", "name": "b"}]
        });
        let expected_imgs = json!([
            {"src": "/a.png", "name": "a"},
            {"src": "d2", "name": "b"}
        ]);
        for (state, manual, reason, q_paused, compact, can_send, expected_reason) in [
            ("", false, "", false, false, true, None),
            ("queued", false, "", true, true, true, Some("队列已暂停")),
            (
                "paused",
                true,
                "",
                false,
                false,
                true,
                Some("已暂停自动发送，点击重试恢复"),
            ),
            ("paused", false, "", false, false, true, Some("队列已暂停")),
            (
                "unknown",
                false,
                "",
                false,
                false,
                false,
                Some("消息送达状态待核对"),
            ),
            (
                "unknown",
                true,
                "自定义",
                true,
                false,
                false,
                Some("自定义"),
            ),
            ("sending", false, "", false, false, false, None),
        ] {
            let v = build_queued_message_view(QueuedMessageViewInput {
                id: "m1",
                payload: &payload,
                compact,
                created_at: 42,
                state,
                manual_paused: manual,
                reason,
                queue_paused: q_paused,
            });
            assert_eq!(v["action"], if compact { "compact" } else { "send" });
            assert_eq!(v["text"], if compact { "压缩上下文" } else { "p1" });
            assert_eq!(v["canSendNow"], can_send);
            assert_eq!(v["paused"], state == "paused" || q_paused);
            assert_eq!(v["manualPaused"], state == "paused" && manual);
            assert_eq!(v["pausedReason"], json!(expected_reason));
            assert_eq!(v["context"]["imageAttachments"], expected_imgs);
        }
    }

    #[test]
    fn reorder_visible_items_cases() {
        let base = || {
            vec![
                ("d", "direct-sending"),
                ("a", "queued"),
                ("e", "editing"),
                ("b", "paused"),
            ]
        };
        let is_vis = |x: &(&str, &str)| x.1 != "editing" && !x.1.starts_with("direct-");
        let conflict = "队列顺序已变化，请刷新后重试";
        for (mut items, vis_all, payload, expected) in [
            (
                base(),
                false,
                json!({"expectedMessageIds": ["a", "b"]}),
                Err((400u16, "队列顺序无效")),
            ),
            (
                base(),
                false,
                json!({"messageIds": ["b", "a"]}),
                Err((400, "缺少队列顺序基线")),
            ),
            (
                base(),
                false,
                json!({"messageIds": ["a"], "expectedMessageIds": ["a", "b"]}),
                Err((409, conflict)),
            ),
            (
                base(),
                false,
                json!({"messageIds": ["b", "a"], "expectedMessageIds": ["b", "a"]}),
                Err((409, conflict)),
            ),
            (
                base(),
                false,
                json!({"messageIds": ["a", "a"], "expectedMessageIds": ["a", "b"]}),
                Err((409, conflict)),
            ),
            (
                base(),
                false,
                json!({"messageIds": ["a", "x"], "expectedMessageIds": ["a", "b"]}),
                Err((409, conflict)),
            ),
            (
                vec![("a", "sending"), ("b", "queued")],
                true,
                json!({"messageIds": ["b", "a"], "expectedMessageIds": ["a", "b"]}),
                Err((409, conflict)),
            ),
            (
                base(),
                false,
                json!({"messageIds": ["b", "a"], "expectedMessageIds": ["a", "b"]}),
                Ok(vec![
                    ("d", "direct-sending"),
                    ("b", "paused"),
                    ("e", "editing"),
                    ("a", "queued"),
                ]),
            ),
        ] {
            let res = reorder_visible_items(
                &mut items,
                &payload,
                |x| vis_all || is_vis(x),
                |x| x.0,
                |x| x.1,
            );
            match expected {
                Ok(exp_items) => {
                    res.unwrap();
                    assert_eq!(items, exp_items);
                }
                Err((code, msg)) => {
                    let err = res.unwrap_err();
                    assert_eq!((err.status_code(), err.message.as_str()), (code, msg));
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) async fn assert_remove_queued_return_draft_preflight<F, Fut>(
    thread_id: &str,
    compact_id: &str,
    mut run_remove: F,
) where
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<Value>>,
{
    // 1) 空 messageId 返 400
    let empty_id_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": "",
        "returnDraft": true,
    }))
    .await
    .unwrap_err();
    assert_eq!(
        empty_id_err
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        400
    );

    // 2) 不存在与 direct 隐藏项统一返 409 "队列消息已变化"
    for target in ["no-such", "rd-direct"] {
        let missing_err = run_remove(json!({
            "threadId": thread_id,
            "messageId": target,
            "returnDraft": true,
        }))
        .await
        .unwrap_err();
        let api_err = missing_err.downcast_ref::<ApiError>().unwrap();
        assert_eq!(api_err.status_code(), 409);
        assert_eq!(api_err.message, "队列消息已变化");
    }

    // 3) sending 状态返 409 "消息正在编辑、发送或等待核对"
    let busy_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": "rd-sending",
        "returnDraft": true,
    }))
    .await
    .unwrap_err();
    let busy_api = busy_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(busy_api.status_code(), 409);
    assert_eq!(busy_api.message, "消息正在编辑、发送或等待核对");

    // 4) 压缩项返 400 "排队压缩不能编辑，只能删除或调整顺序"
    let compact_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": compact_id,
        "returnDraft": true,
    }))
    .await
    .unwrap_err();
    let compact_api = compact_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(compact_api.status_code(), 400);
    assert_eq!(compact_api.message, "排队压缩不能编辑，只能删除或调整顺序");

    // 5) expectedCreatedAt / expectedClientUserMessageId 冲突返 409
    let conflict_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": "rd-empty",
        "returnDraft": true,
        "expectedCreatedAt": 999,
    }))
    .await
    .unwrap_err();
    let conflict_api = conflict_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(conflict_api.status_code(), 409);
    assert_eq!(conflict_api.message, "队列消息的内容或身份已变化");

    // 6) 旧空串状态 state=="" 放行并原子返回 draft 与后续可见锚点 queueInsertBeforeIds
    let returned = run_remove(json!({
        "threadId": thread_id,
        "messageId": "rd-empty",
        "returnDraft": true,
        "expectedClientUserMessageId": "rd-empty",
        "expectedCreatedAt": 100,
    }))
    .await
    .unwrap();
    assert_eq!(returned["messageId"], "rd-empty");
    assert_eq!(returned["draft"]["prompt"], "旧空状态草稿");
    let before_ids = returned["queueInsertBeforeIds"].as_array().unwrap();
    assert!(before_ids.iter().any(|id| id == "rd-tail"));
}
