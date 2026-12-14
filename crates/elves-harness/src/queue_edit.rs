//! 三后端（Claude / Antigravity / Codex）共用排队编辑状态机与只读视图底座。
//!
//! 设计约束（ARCH-R42 / R33-Q30）：
//! 1. 零 SQLite 存档迁移：通过 `QueuedEditMessage` 与 `QueuedEditStore` Trait 适配三端既有持久化结构体；
//! 2. 禁止在公共状态机内按后端名或调用方名分支，所有行为差异通过 Trait 方法表达；
//! 3. `commit_edit` 先在克隆副本上完成全部内容/图片/载荷校验，全部通过后再原子落态；
//! 4. 已结束编辑仅保留精简回执与操作指纹，并按 `MAX_COMPLETED_QUEUE_EDITS` 裁剪上限，避免持久库膨胀。

use std::collections::{BTreeMap, HashSet};

use serde_json::{Value, json};

use crate::ApiError;

/// 已结束排队编辑记录最大保留条数（超出按编辑 ID 字典序淘汰最早条目）。
pub(crate) const MAX_COMPLETED_QUEUE_EDITS: usize = 256;

pub(crate) const EDIT_STATE_EDITING: &str = "editing";
pub(crate) const EDIT_STATE_COMMITTED: &str = "committed";
pub(crate) const EDIT_STATE_CANCELED: &str = "canceled";
pub(crate) const EDIT_STATE_MISSING: &str = "missing";

const ERR_EDIT_ID_USED: &str = "编辑标识已使用";
const ERR_EDIT_ID_WRONG_THREAD: &str = "编辑标识不属于此会话";
const ERR_QUEUE_MESSAGE_CHANGED: &str = "队列消息已变化";
const ERR_QUEUE_MESSAGE_BUSY: &str = "消息正在编辑、发送或等待核对";
const ERR_COMPACT_NOT_EDITABLE: &str = "排队压缩不能编辑，只能删除或调整顺序";
const ERR_QUEUE_CONTENT_CHANGED: &str = "队列消息的内容或身份已变化";
const ERR_QUEUE_IMAGES_CHANGED: &str = "队列图片已变化";
const ERR_EDIT_EXPIRED: &str = "队列编辑已失效";
const ERR_EDIT_CONFLICT: &str = "此次编辑已按其他内容完成";
const ERR_EDITING_MESSAGE_CHANGED: &str = "编辑中的消息已变化";
const ERR_RETAINED_IMAGES_CHANGED: &str = "保留图片的来源已变化";
const ERR_DISMISS_UNFINISHED: &str = "编辑尚未结束，不能清除取回草稿";

/// 排队消息视图适配器：屏蔽三端各自持久化结构体字段差异，不改动既有落盘格式。
pub(crate) trait QueuedEditMessage: Clone {
    /// 消息唯一 ID。
    fn message_id(&self) -> &str;
    /// 消息原始载荷。
    fn payload(&self) -> &Value;
    /// 是否为排队压缩项（压缩项禁止编辑或取回草稿）。
    fn is_compact(&self) -> bool;
    /// 创建时间戳（毫秒）。
    fn created_at(&self) -> u64;
    /// 当前排队状态字符串（`""` / `"queued"` / `"paused"` / `"editing"` / `"sending"` / `"unknown"`）。
    fn state(&self) -> &str;
    /// 是否为对外不可见的直发保护项。
    fn is_direct(&self) -> bool;
    /// `commit_edit` 落态时应用已校验的新载荷，并恢复为可排队状态（清暂停原因与手动暂停标记）。
    fn apply_committed_payload(&mut self, payload: Value);
    /// 渲染供快照、即时响应与恢复读取使用的消息 JSON 视图。
    fn render_view(&self, queue_paused: bool) -> Value;
}

/// 排队编辑记录的统一内存视图（桥接各后端既有持久化 `Edit` / `QueuedEdit` 结构体）。
#[derive(Clone, Debug)]
pub(crate) struct QueuedEditRecord<M> {
    pub(crate) thread_id: String,
    pub(crate) message_id: String,
    pub(crate) state: String,
    pub(crate) original: M,
    pub(crate) result: Value,
    pub(crate) fingerprint: Option<String>,
}

/// 排队编辑记录的零拷贝只读借用视图（供快照与 `/api/read/queueEdit` 视图构造使用）。
pub(crate) struct QueuedEditRef<'a, M: QueuedEditMessage> {
    pub(crate) edit_id: &'a str,
    pub(crate) thread_id: &'a str,
    pub(crate) message_id: &'a str,
    pub(crate) state: &'a str,
    pub(crate) original: &'a M,
    pub(crate) result: &'a Value,
    pub(crate) fingerprint: Option<&'a str>,
}

/// 排队编辑状态机写操作结果：区分实际变更与幂等空操作，供外层免除多余写盘与广播。
#[derive(Clone, Debug)]
pub(crate) struct QueueEditOutcome {
    pub(crate) response: Value,
    pub(crate) mutated: bool,
}

/// 三后端排队编辑状态机存储适配器：通过 Trait 方法表达后端差异，杜绝按名称分支。
pub(crate) trait QueuedEditStore {
    type Message: QueuedEditMessage;

    /// 当前会话是否处于整队级系统暂停。
    fn is_queue_paused(&self) -> bool;

    /// 合并附件时是否需要追加原生文件路径（透传给 `queue_input::edit_content`）。
    fn native_paths(&self) -> bool;

    /// 按 `thread_id` 与 `message_id` 查找目标排队消息。
    fn find_message(&self, thread_id: &str, message_id: &str) -> Option<&Self::Message>;

    /// 将目标排队消息切换为 `"editing"` 状态。
    fn mark_message_editing(&mut self, thread_id: &str, message_id: &str) -> Result<(), ApiError>;

    /// 查找处于 `"editing"` 状态的原位槽位并替换为新消息；槽位不存在或状态已变时返回 409。
    fn replace_editing_message(
        &mut self,
        thread_id: &str,
        message_id: &str,
        replacement: Self::Message,
    ) -> Result<(), ApiError>;

    /// 读取指定 `edit_id` 对应的编辑记录。
    fn get_edit(&self, edit_id: &str) -> Option<QueuedEditRecord<Self::Message>>;

    /// 写入或更新指定 `edit_id` 对应的编辑记录。
    fn put_edit(&mut self, edit_id: &str, record: QueuedEditRecord<Self::Message>);

    /// 移除指定 `edit_id` 的编辑记录，返回是否实际移除了记录。
    fn remove_edit(&mut self, edit_id: &str) -> bool;

    /// 后端特定的提交后载荷校验（在全部通用校验通过后、任何状态写入前执行）。
    fn validate_committed_payload(&self, edited_payload: &Value) -> anyhow::Result<()>;

    /// `commit_edit` 落态成功后的队列级联动（如解除整队暂停并冻结兄弟项与并发编辑，或更新队列门禁授权）。
    fn on_edit_committed(&mut self, thread_id: &str, committed_message_id: &str);

    /// `cancel_edit` 还原原件前的暂停态归一化（如编辑期间队列转为系统暂停时同步升级为系统暂停）。
    fn normalize_canceled_message(&self, thread_id: &str, message: &mut Self::Message);

    /// 终态落盘后压缩已结束编辑记录（释放历史载荷并按 `MAX_COMPLETED_QUEUE_EDITS` 裁剪上限）。
    fn compact_completed_edits(&mut self);
}

fn is_editable_queue_state(state: &str) -> bool {
    matches!(state, "" | "queued" | "paused")
}

/// 开始编辑指定排队消息：
/// - 同会话同消息重复调用幂等返回 200（`mutated = false`）；
/// - 异消息复用 `edit_id` 返回 409 `"编辑标识已使用"`；
/// - 跨会话复用 `edit_id` 返回 409 `"编辑标识不属于此会话"`；
/// - 缺目标或直发保护项返回 409 `"队列消息已变化"`；
/// - 压缩项返回 400 `"排队压缩不能编辑，只能删除或调整顺序"`；
/// - `originalText` 统一经 `queue_input::prompt` 比对。
pub(crate) fn begin_edit<S: QueuedEditStore>(
    store: &mut S,
    thread_id: &str,
    message_id: &str,
    edit_id: &str,
    payload: &Value,
) -> Result<QueueEditOutcome, ApiError> {
    if let Some(existing) = store.get_edit(edit_id) {
        if existing.thread_id != thread_id {
            return Err(ApiError::new(409, ERR_EDIT_ID_WRONG_THREAD));
        }
        if existing.message_id != message_id {
            return Err(ApiError::new(409, ERR_EDIT_ID_USED));
        }
        let message_view = if existing.state == EDIT_STATE_EDITING {
            existing.original.render_view(store.is_queue_paused())
        } else {
            Value::Null
        };
        return Ok(QueueEditOutcome {
            response: json!({
                "ok": true,
                "editId": edit_id,
                "messageId": existing.message_id,
                "editState": existing.state,
                "message": message_view,
            }),
            mutated: false,
        });
    }
    let target = store
        .find_message(thread_id, message_id)
        .filter(|message| !message.is_direct())
        .cloned()
        .ok_or_else(|| ApiError::new(409, ERR_QUEUE_MESSAGE_CHANGED))?;
    if !is_editable_queue_state(target.state()) {
        return Err(ApiError::new(409, ERR_QUEUE_MESSAGE_BUSY));
    }
    if target.is_compact() {
        return Err(ApiError::new(400, ERR_COMPACT_NOT_EDITABLE));
    }
    if &payload["originalText"] != crate::queue_input::prompt(target.payload())
        || payload["clientUserMessageId"] != target.payload()["clientUserMessageId"]
        || payload["createdAt"] != target.created_at()
    {
        return Err(ApiError::new(409, ERR_QUEUE_CONTENT_CHANGED));
    }
    // 用户要求参考 Codex App 的队列编辑逻辑：允许编辑某条排队消息时继续取回编辑其他排队消息，
    // 不再按会话互斥阻断；各条通过独立 editId 保留各自原位槽位与原始附件快照。
    if let Some(expected) = payload["expectedImageSources"].as_array() {
        let current: Vec<Value> = target.payload()["images"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|image| json!(crate::queue_input::image_source(image)))
            .collect();
        if expected != &current {
            return Err(ApiError::new(409, ERR_QUEUE_IMAGES_CHANGED));
        }
    }
    // 用户要求取回只暂停该条，后续消息可继续；保留槽位供编辑完成后按剩余原位置续发。
    let view = target.render_view(store.is_queue_paused());
    store.mark_message_editing(thread_id, message_id)?;
    store.put_edit(
        edit_id,
        QueuedEditRecord {
            thread_id: thread_id.to_owned(),
            message_id: message_id.to_owned(),
            state: EDIT_STATE_EDITING.to_owned(),
            original: target,
            result: Value::Null,
            fingerprint: None,
        },
    );
    Ok(QueueEditOutcome {
        response: json!({
            "ok": true,
            "editId": edit_id,
            "messageId": message_id,
            "editState": EDIT_STATE_EDITING,
            "message": view,
        }),
        mutated: true,
    })
}

/// 提交排队消息编辑：
/// - 缺 `editId` 返回 409 `"队列编辑已失效"`，跨会话返回 409 `"编辑标识不属于此会话"`；
/// - 终态同指纹幂等重放（`mutated = false`），异指纹返回 409 `"此次编辑已按其他内容完成"`；
/// - 先在克隆副本上完成正文/附件/引用合并、`retainedImageSources` 存在与查重校验、
///   统一 `validate_merged_input_images` 及后端载荷校验，全部通过后再原子落态；
/// - 即时响应含最新 `message` 视图，持久化 `edit.result` 仅保留精简元数据以防存档膨胀。
pub(crate) fn commit_edit<S: QueuedEditStore>(
    store: &mut S,
    thread_id: &str,
    edit_id: &str,
    payload: &Value,
) -> anyhow::Result<QueueEditOutcome> {
    let Some(mut edit) = store.get_edit(edit_id) else {
        return Err(ApiError::new(409, ERR_EDIT_EXPIRED).into());
    };
    if edit.thread_id != thread_id {
        return Err(ApiError::new(409, ERR_EDIT_ID_WRONG_THREAD).into());
    }
    let fingerprint = crate::queue_input::operation_fingerprint("editQueued", payload);
    if edit.state != EDIT_STATE_EDITING {
        if edit.fingerprint.as_deref() != Some(fingerprint.as_str()) {
            return Err(ApiError::new(409, ERR_EDIT_CONFLICT).into());
        }
        return Ok(QueueEditOutcome {
            response: edit.result,
            mutated: false,
        });
    }
    let slot_valid = store
        .find_message(thread_id, &edit.message_id)
        .is_some_and(|message| message.state() == EDIT_STATE_EDITING);
    if !slot_valid {
        return Err(ApiError::new(409, ERR_EDITING_MESSAGE_CHANGED).into());
    }
    // 先在克隆副本上完成全部编辑合并与校验，任何失败绝不污染原队列槽位与编辑记录。
    let mut updated = edit.original.clone();
    let mut edited_payload =
        crate::queue_input::edit_content(updated.payload(), payload, store.native_paths())?;
    let original_images: Vec<&Value> = edit.original.payload()["images"]
        .as_array()
        .into_iter()
        .flatten()
        .collect();
    let retained = payload["retainedImageSources"].as_array();
    // 用户要求最多 8 张原图完整编辑；每张只解码并计算一次摘要，校验与筛选复用，保留原图片顺序。
    let original_sources: Vec<Value> = if retained.is_some() {
        original_images
            .iter()
            .map(|image| json!(crate::queue_input::image_source(image)))
            .collect()
    } else {
        Vec::new()
    };
    if let Some(retained_sources) = retained {
        let has_unknown = retained_sources
            .iter()
            .any(|source| !original_sources.contains(source));
        let has_duplicate =
            retained_sources.iter().collect::<HashSet<_>>().len() != retained_sources.len();
        if has_unknown || has_duplicate {
            return Err(ApiError::new(409, ERR_RETAINED_IMAGES_CHANGED).into());
        }
    }
    let mut merged_images: Vec<Value> = original_images
        .into_iter()
        .enumerate()
        .filter(|(index, _)| {
            retained.is_none_or(|sources| sources.contains(&original_sources[*index]))
        })
        .map(|(_, image)| image.clone())
        .collect();
    merged_images.extend(payload["images"].as_array().into_iter().flatten().cloned());
    edited_payload["images"] = json!(merged_images);
    // 用户要求保留+新增仍共用 8 张、12 MiB 内联总量上限；暂存原图（localPath）不计入内联额度。
    crate::validate_merged_input_images(&edited_payload)?;
    store.validate_committed_payload(&edited_payload)?;

    updated.apply_committed_payload(edited_payload);
    let committed_id = edit.message_id.clone();
    store.replace_editing_message(thread_id, &committed_id, updated.clone())?;
    // 已结束回执只存精简元数据，不重复保存完整 base64 图片避免 SQLite 存档膨胀。
    let stored_result = json!({
        "ok": true,
        "editId": edit_id,
        "messageId": committed_id,
        "editState": EDIT_STATE_COMMITTED,
    });
    edit.state = EDIT_STATE_COMMITTED.to_owned();
    edit.fingerprint = Some(fingerprint);
    edit.result = stored_result;
    store.put_edit(edit_id, edit);
    store.on_edit_committed(thread_id, &committed_id);
    store.compact_completed_edits();
    let view = updated.render_view(store.is_queue_paused());
    Ok(QueueEditOutcome {
        response: json!({
            "ok": true,
            "editId": edit_id,
            "messageId": committed_id,
            "editState": EDIT_STATE_COMMITTED,
            "message": view,
        }),
        mutated: true,
    })
}

/// 取消排队消息编辑：
/// - 终态同指纹幂等重放（`mutated = false`），异指纹返回 409 `"此次编辑已按其他内容完成"`；
/// - 还原原始消息前调用 `normalize_canceled_message`，确保编辑期间转入系统暂停时不得绕过保护。
pub(crate) fn cancel_edit<S: QueuedEditStore>(
    store: &mut S,
    thread_id: &str,
    edit_id: &str,
    payload: &Value,
) -> Result<QueueEditOutcome, ApiError> {
    let Some(mut edit) = store.get_edit(edit_id) else {
        return Err(ApiError::new(409, ERR_EDIT_EXPIRED));
    };
    if edit.thread_id != thread_id {
        return Err(ApiError::new(409, ERR_EDIT_ID_WRONG_THREAD));
    }
    let fingerprint = crate::queue_input::operation_fingerprint("cancelQueuedEdit", payload);
    if edit.state != EDIT_STATE_EDITING {
        if edit.fingerprint.as_deref() != Some(fingerprint.as_str()) {
            return Err(ApiError::new(409, ERR_EDIT_CONFLICT));
        }
        return Ok(QueueEditOutcome {
            response: edit.result,
            mutated: false,
        });
    }
    let mut restored = edit.original.clone();
    let canceled_id = edit.message_id.clone();
    store.normalize_canceled_message(thread_id, &mut restored);
    store.replace_editing_message(thread_id, &canceled_id, restored)?;
    let response = json!({
        "ok": true,
        "editId": edit_id,
        "messageId": canceled_id,
        "editState": EDIT_STATE_CANCELED,
    });
    edit.state = EDIT_STATE_CANCELED.to_owned();
    edit.fingerprint = Some(fingerprint);
    edit.result = response.clone();
    store.put_edit(edit_id, edit);
    store.compact_completed_edits();
    Ok(QueueEditOutcome {
        response,
        mutated: true,
    })
}

/// 确认清除已结束的取回编辑草稿记录：
/// - `!confirmed` 或记录仍处于 `"editing"` 均返回 409 `"编辑尚未结束，不能清除取回草稿"`；
/// - 跨会话返回 409 `"编辑标识不属于此会话"`；
/// - 已清除与本就缺失均统一返回 `editState: "missing"`（与 `/api/read/queueEdit` 对齐）。
pub(crate) fn dismiss_edit<S: QueuedEditStore>(
    store: &mut S,
    thread_id: &str,
    edit_id: &str,
    confirmed: bool,
) -> Result<QueueEditOutcome, ApiError> {
    if !confirmed {
        return Err(ApiError::new(409, ERR_DISMISS_UNFINISHED));
    }
    let mut mutated = false;
    if let Some(existing) = store.get_edit(edit_id) {
        if existing.thread_id != thread_id {
            return Err(ApiError::new(409, ERR_EDIT_ID_WRONG_THREAD));
        }
        if existing.state == EDIT_STATE_EDITING {
            return Err(ApiError::new(409, ERR_DISMISS_UNFINISHED));
        }
        mutated = store.remove_edit(edit_id);
    }
    // 服务端已无该编辑记录（与 /api/read/queueEdit 的 editState: missing / canDismiss: true 对齐），幂等返回。
    Ok(QueueEditOutcome {
        response: json!({
            "ok": true,
            "editId": edit_id,
            "editState": EDIT_STATE_MISSING,
        }),
        mutated,
    })
}

/// 构造队列快照中的 `queuedEdits` 列表（三端统一包含 `editState`，`originalText` 走 `queue_input::prompt`）。
pub(crate) fn build_queued_edits_snapshot<'a, M, I>(
    edits: I,
    thread_id: &str,
    queue_paused: bool,
) -> Vec<Value>
where
    M: QueuedEditMessage + 'a,
    I: IntoIterator<Item = QueuedEditRef<'a, M>>,
{
    edits
        .into_iter()
        .filter(|edit| edit.thread_id == thread_id && edit.state == EDIT_STATE_EDITING)
        .map(|edit| {
            json!({
                "editId": edit.edit_id,
                "messageId": edit.message_id,
                "state": edit.state,
                "editState": edit.state,
                "originalText": crate::queue_input::prompt(edit.original.payload()),
                "createdAt": edit.original.created_at(),
                "message": edit.original.render_view(queue_paused),
            })
        })
        .collect()
}

/// 基于队列快照构造 `/api/read/queueEdit` 三端统一超集视图。
pub(crate) fn build_queue_edit_state_view<M: QueuedEditMessage>(
    mut snapshot: Value,
    thread_id: &str,
    edit_id: &str,
    edit: Option<QueuedEditRef<'_, M>>,
    queue_paused: bool,
) -> Result<Value, ApiError> {
    if let Some(record) = &edit
        && record.thread_id != thread_id
    {
        return Err(ApiError::new(409, ERR_EDIT_ID_WRONG_THREAD));
    }
    snapshot["editId"] = json!(edit_id);
    snapshot["operationPending"] = json!(false);
    if let Some(record) = edit {
        let is_editing = record.state == EDIT_STATE_EDITING;
        let draft_text = match crate::queue_input::prompt(record.original.payload()) {
            Value::String(text) => Value::String(text.clone()),
            _ => json!(""),
        };
        snapshot["messageId"] = json!(record.message_id);
        snapshot["editState"] = json!(record.state);
        snapshot["canResume"] = json!(is_editing);
        snapshot["canDismiss"] = json!(!is_editing);
        snapshot["operationFingerprint"] = json!(record.fingerprint);
        snapshot["message"] = if is_editing {
            record.original.render_view(queue_paused)
        } else {
            Value::Null
        };
        snapshot["draftText"] = draft_text;
        snapshot["result"] = record.result.clone();
    } else {
        snapshot["messageId"] = Value::Null;
        snapshot["editState"] = json!(EDIT_STATE_MISSING);
        snapshot["canResume"] = json!(false);
        snapshot["canDismiss"] = json!(true);
        snapshot["operationFingerprint"] = Value::Null;
        snapshot["message"] = Value::Null;
        snapshot["draftText"] = json!("");
        snapshot["result"] = Value::Null;
    }
    Ok(snapshot)
}

/// 压缩已结束的排队编辑表：释放非 `"editing"` 条目的原载荷，并按 `MAX_COMPLETED_QUEUE_EDITS` 裁剪上限。
pub(crate) fn compact_edits_map<E>(
    edits: &mut BTreeMap<String, E>,
    edit_state: impl Fn(&E) -> &str,
    clear_original_payload: impl Fn(&mut E),
) {
    let mut ended = Vec::new();
    for (id, edit) in edits.iter_mut() {
        if edit_state(edit) != EDIT_STATE_EDITING {
            // 已结束编辑只保留回执和指纹，释放原载荷中的内联图片避免持久库膨胀。
            clear_original_payload(edit);
            ended.push(id.clone());
        }
    }
    let overflow = ended.len().saturating_sub(MAX_COMPLETED_QUEUE_EDITS);
    for id in ended.into_iter().take(overflow) {
        edits.remove(&id);
    }
}

/// 预检 `removeQueued(returnDraft=true)` 目标消息状态、压缩标记与客户端期望身份。
pub(crate) fn validate_return_draft_preflight<M: QueuedEditMessage>(
    msg: &M,
    payload: &Value,
) -> Result<(), ApiError> {
    if msg.is_direct() {
        return Err(ApiError::new(409, ERR_QUEUE_MESSAGE_CHANGED));
    }
    if !is_editable_queue_state(msg.state()) {
        return Err(ApiError::new(409, ERR_QUEUE_MESSAGE_BUSY));
    }
    if msg.is_compact() {
        return Err(ApiError::new(400, ERR_COMPACT_NOT_EDITABLE));
    }
    if let Some(expected_cid) = payload.get("expectedClientUserMessageId")
        && !expected_cid.is_null()
        && expected_cid != &msg.payload()["clientUserMessageId"]
    {
        return Err(ApiError::new(409, ERR_QUEUE_CONTENT_CHANGED));
    }
    if let Some(expected_created) = payload.get("expectedCreatedAt")
        && !expected_created.is_null()
        && expected_created != &json!(msg.created_at())
    {
        return Err(ApiError::new(409, ERR_QUEUE_CONTENT_CHANGED));
    }
    Ok(())
}

/// 持锁提交 `removeQueued(returnDraft=true)` 前二次校验目标消息未被并发篡改。
pub(crate) fn validate_return_draft_commit<M: QueuedEditMessage>(
    msg: &M,
    expected_created_at: u64,
    expected_payload: &Value,
) -> Result<(), ApiError> {
    if msg.is_direct() {
        return Err(ApiError::new(409, ERR_QUEUE_MESSAGE_CHANGED));
    }
    if !is_editable_queue_state(msg.state()) {
        return Err(ApiError::new(409, ERR_QUEUE_MESSAGE_BUSY));
    }
    if msg.is_compact() {
        return Err(ApiError::new(400, ERR_COMPACT_NOT_EDITABLE));
    }
    if msg.created_at() != expected_created_at || msg.payload() != expected_payload {
        return Err(ApiError::new(409, ERR_QUEUE_CONTENT_CHANGED));
    }
    Ok(())
}

/// 取回普通草稿的异步附件暂存与二次鉴权收尾：二次鉴权失败时立即清理本次生成的孤儿附件。
pub(crate) async fn restage_return_draft(
    directory: std::path::PathBuf,
    authorization: &crate::HarnessAuthorization,
    target_payload: Value,
    expected_created_at: u64,
) -> anyhow::Result<(crate::input_files::RestagedDraft, u64, Value)> {
    let restaged = crate::input_files::restage_queued_draft_async(
        directory,
        authorization.device.id.clone(),
        target_payload.clone(),
    )
    .await?;
    if let Err(err) = authorization.check().await {
        restaged.cleanup_orphans();
        return Err(err);
    }
    Ok((restaged, expected_created_at, target_payload))
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    use super::*;

    #[derive(Clone, Debug)]
    struct MockMessage {
        id: String,
        payload: Value,
        compact: bool,
        created_at: u64,
        state: String,
        reason: String,
        manual_paused: bool,
        direct: bool,
    }

    impl MockMessage {
        fn new(id: &str, prompt: &str, cid: &str, created_at: u64) -> Self {
            Self {
                id: id.to_owned(),
                payload: json!({
                    "prompt": prompt,
                    "clientUserMessageId": cid,
                }),
                compact: false,
                created_at,
                state: "queued".to_owned(),
                reason: String::new(),
                manual_paused: false,
                direct: false,
            }
        }
    }

    impl QueuedEditMessage for MockMessage {
        fn message_id(&self) -> &str {
            &self.id
        }

        fn payload(&self) -> &Value {
            &self.payload
        }

        fn is_compact(&self) -> bool {
            self.compact
        }

        fn created_at(&self) -> u64 {
            self.created_at
        }

        fn state(&self) -> &str {
            &self.state
        }

        fn is_direct(&self) -> bool {
            self.direct
        }

        fn apply_committed_payload(&mut self, payload: Value) {
            self.payload = payload;
            self.state = "queued".to_owned();
            self.reason.clear();
            self.manual_paused = false;
        }

        fn render_view(&self, queue_paused: bool) -> Value {
            json!({
                "id": self.id,
                "text": crate::queue_input::prompt(&self.payload),
                "state": self.state,
                "paused": self.state == "paused" || queue_paused,
                "manualPaused": self.state == "paused" && self.manual_paused,
                "reason": self.reason,
                "createdAt": self.created_at,
            })
        }
    }

    #[derive(Default)]
    struct MockStore {
        queues: BTreeMap<String, Vec<MockMessage>>,
        edits: BTreeMap<String, QueuedEditRecord<MockMessage>>,
        paused: bool,
        native_paths: bool,
        reject_payload_message: Option<String>,
        committed_hooks: Vec<(String, String)>,
        compact_calls: usize,
    }

    impl MockStore {
        fn push(&mut self, thread_id: &str, msg: MockMessage) {
            self.queues
                .entry(thread_id.to_owned())
                .or_default()
                .push(msg);
        }

        fn edit_refs(&self) -> Vec<QueuedEditRef<'_, MockMessage>> {
            self.edits
                .iter()
                .map(|(edit_id, record)| QueuedEditRef {
                    edit_id,
                    thread_id: &record.thread_id,
                    message_id: &record.message_id,
                    state: &record.state,
                    original: &record.original,
                    result: &record.result,
                    fingerprint: record.fingerprint.as_deref(),
                })
                .collect()
        }
    }

    impl QueuedEditStore for MockStore {
        type Message = MockMessage;

        fn is_queue_paused(&self) -> bool {
            self.paused
        }

        fn native_paths(&self) -> bool {
            self.native_paths
        }

        fn find_message(&self, thread_id: &str, message_id: &str) -> Option<&Self::Message> {
            self.queues
                .get(thread_id)?
                .iter()
                .find(|message| message.id == message_id)
        }

        fn mark_message_editing(
            &mut self,
            thread_id: &str,
            message_id: &str,
        ) -> Result<(), ApiError> {
            let slot = self
                .queues
                .get_mut(thread_id)
                .and_then(|items| items.iter_mut().find(|message| message.id == message_id))
                .ok_or_else(|| ApiError::new(409, ERR_QUEUE_MESSAGE_CHANGED))?;
            slot.state = EDIT_STATE_EDITING.to_owned();
            Ok(())
        }

        fn replace_editing_message(
            &mut self,
            thread_id: &str,
            message_id: &str,
            replacement: Self::Message,
        ) -> Result<(), ApiError> {
            let slot = self
                .queues
                .get_mut(thread_id)
                .and_then(|items| {
                    items.iter_mut().find(|message| {
                        message.id == message_id && message.state == EDIT_STATE_EDITING
                    })
                })
                .ok_or_else(|| ApiError::new(409, ERR_EDITING_MESSAGE_CHANGED))?;
            *slot = replacement;
            Ok(())
        }

        fn get_edit(&self, edit_id: &str) -> Option<QueuedEditRecord<Self::Message>> {
            self.edits.get(edit_id).cloned()
        }

        fn put_edit(&mut self, edit_id: &str, record: QueuedEditRecord<Self::Message>) {
            self.edits.insert(edit_id.to_owned(), record);
        }

        fn remove_edit(&mut self, edit_id: &str) -> bool {
            self.edits.remove(edit_id).is_some()
        }

        fn validate_committed_payload(&self, edited_payload: &Value) -> anyhow::Result<()> {
            if let Some(msg) = &self.reject_payload_message {
                return Err(ApiError::new(400, msg.clone()).into());
            }
            if edited_payload["prompt"]
                .as_str()
                .is_none_or(|text| text.trim().is_empty())
                && edited_payload["images"]
                    .as_array()
                    .is_none_or(Vec::is_empty)
            {
                return Err(ApiError::new(400, "消息内容不能为空").into());
            }
            Ok(())
        }

        fn on_edit_committed(&mut self, thread_id: &str, committed_message_id: &str) {
            self.committed_hooks
                .push((thread_id.to_owned(), committed_message_id.to_owned()));
            if self.paused {
                if let Some(items) = self.queues.get_mut(thread_id) {
                    for other in items {
                        if other.direct || other.id == committed_message_id {
                            continue;
                        }
                        if other.state.is_empty()
                            || other.state == "queued"
                            || (other.state == "paused" && other.manual_paused)
                        {
                            other.state = "paused".to_owned();
                            other.manual_paused = false;
                            other.reason = "原队列已暂停，请手动重试".to_owned();
                        }
                    }
                }
                self.paused = false;
            }
        }

        fn normalize_canceled_message(&self, _thread_id: &str, message: &mut Self::Message) {
            if self.paused
                && !message.direct
                && (message.state.is_empty()
                    || message.state == "queued"
                    || (message.state == "paused" && message.manual_paused))
            {
                let was_manual = message.manual_paused;
                message.state = "paused".to_owned();
                message.manual_paused = false;
                if was_manual || message.reason.is_empty() {
                    message.reason = "原队列已暂停，请手动重试".to_owned();
                }
            }
        }

        fn compact_completed_edits(&mut self) {
            self.compact_calls += 1;
            compact_edits_map(
                &mut self.edits,
                |record| &record.state,
                |record| record.original.payload = Value::Null,
            );
        }
    }

    fn sample_inline_png(name: &str, seed: u8) -> Value {
        let mut png = Vec::new();
        let img = image::RgbaImage::from_pixel(1, 1, image::Rgba([seed, 128, 255, 255]));
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .expect("编码测试 PNG 失败");
        let data_url = format!("data:image/png;base64,{}", STANDARD.encode(&png));
        json!({
            "name": name,
            "mime": "image/png",
            "dataUrl": data_url,
            "size": png.len(),
        })
    }

    #[test]
    fn begin_edit_covers_idempotency_conflicts_compact_and_input_prompt() {
        let mut store = MockStore::default();
        let mut m1 = MockMessage::new("m1", "渲染后正文", "c1", 100);
        m1.payload["inputPrompt"] = json!("用户原始输入");
        let m2 = MockMessage::new("m2", "第二条", "c2", 200);
        let mut compact_msg = MockMessage::new("mc", "压缩上下文", "cc", 300);
        compact_msg.compact = true;
        let mut direct_msg = MockMessage::new("md", "直发保护项", "cd", 400);
        direct_msg.direct = true;
        let mut sending_msg = MockMessage::new("ms", "发送中", "cs", 500);
        sending_msg.state = "sending".to_owned();
        let mut legacy_empty_state = MockMessage::new("m_empty", "旧存档空状态", "ce", 600);
        legacy_empty_state.state.clear();

        store.push("t1", m1);
        store.push("t1", m2);
        store.push("t1", compact_msg);
        store.push("t1", direct_msg);
        store.push("t1", sending_msg);
        store.push("t1", legacy_empty_state);

        // originalText 必须走 queue_input::prompt（优先 inputPrompt）
        let mismatch = begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({"originalText": "渲染后正文", "clientUserMessageId": "c1", "createdAt": 100}),
        )
        .unwrap_err();
        assert_eq!(mismatch.status_code(), 409);
        assert_eq!(mismatch.message, ERR_QUEUE_CONTENT_CHANGED);

        let first = begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({"originalText": "用户原始输入", "clientUserMessageId": "c1", "createdAt": 100}),
        )
        .unwrap();
        assert!(first.mutated);
        assert_eq!(first.response["editState"], "editing");
        assert_eq!(first.response["messageId"], "m1");
        assert_eq!(first.response["message"]["text"], "用户原始输入");

        // 同会话同消息重复 begin_edit：200 幂等且 mutated = false
        let replay = begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({"originalText": "用户原始输入", "clientUserMessageId": "c1", "createdAt": 100}),
        )
        .unwrap();
        assert!(!replay.mutated);
        assert_eq!(replay.response["editState"], "editing");
        assert_eq!(replay.response["messageId"], "m1");

        // 异消息复用 editId：409 "编辑标识已使用"
        let same_thread_other_msg = begin_edit(
            &mut store,
            "t1",
            "m2",
            "e1",
            &json!({"originalText": "第二条", "clientUserMessageId": "c2", "createdAt": 200}),
        )
        .unwrap_err();
        assert_eq!(same_thread_other_msg.status_code(), 409);
        assert_eq!(same_thread_other_msg.message, ERR_EDIT_ID_USED);

        // 跨会话复用 editId：409 "编辑标识不属于此会话"
        let cross_thread = begin_edit(
            &mut store,
            "t2",
            "m1",
            "e1",
            &json!({"originalText": "用户原始输入", "clientUserMessageId": "c1", "createdAt": 100}),
        )
        .unwrap_err();
        assert_eq!(cross_thread.status_code(), 409);
        assert_eq!(cross_thread.message, ERR_EDIT_ID_WRONG_THREAD);

        // 缺目标与直发保护项：409 "队列消息已变化"
        for missing_id in ["no-such", "md"] {
            let err = begin_edit(
                &mut store,
                "t1",
                missing_id,
                "e-miss",
                &json!({"originalText": "直发保护项", "clientUserMessageId": "cd", "createdAt": 400}),
            )
            .unwrap_err();
            assert_eq!(err.status_code(), 409);
            assert_eq!(err.message, ERR_QUEUE_MESSAGE_CHANGED);
        }

        // sending 状态不可编辑：409 "消息正在编辑、发送或等待核对"
        let busy = begin_edit(
            &mut store,
            "t1",
            "ms",
            "e-busy",
            &json!({"originalText": "发送中", "clientUserMessageId": "cs", "createdAt": 500}),
        )
        .unwrap_err();
        assert_eq!(busy.status_code(), 409);
        assert_eq!(busy.message, ERR_QUEUE_MESSAGE_BUSY);

        // 压缩项：400 "排队压缩不能编辑，只能删除或调整顺序"
        let compact_err = begin_edit(
            &mut store,
            "t1",
            "mc",
            "e-compact",
            &json!({"originalText": "压缩上下文", "clientUserMessageId": "cc", "createdAt": 300}),
        )
        .unwrap_err();
        assert_eq!(compact_err.status_code(), 400);
        assert_eq!(compact_err.message, ERR_COMPACT_NOT_EDITABLE);

        // 旧存档空状态 "" 视为可编辑，且允许同会话并发编辑多条消息
        let legacy_ok = begin_edit(
            &mut store,
            "t1",
            "m_empty",
            "e-empty",
            &json!({"originalText": "旧存档空状态", "clientUserMessageId": "ce", "createdAt": 600}),
        )
        .unwrap();
        assert!(legacy_ok.mutated);
        assert_eq!(legacy_ok.response["editState"], "editing");
    }

    #[test]
    fn begin_edit_checks_expected_image_sources() {
        let mut store = MockStore::default();
        let img = sample_inline_png("a.png", 10);
        let src = crate::queue_input::image_source(&img);
        let mut msg = MockMessage::new("m1", "带图", "c1", 10);
        msg.payload["images"] = json!([img]);
        store.push("t1", msg);

        let err = begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({
                "originalText": "带图",
                "clientUserMessageId": "c1",
                "createdAt": 10,
                "expectedImageSources": ["inline:wrong"],
            }),
        )
        .unwrap_err();
        assert_eq!(err.status_code(), 409);
        assert_eq!(err.message, ERR_QUEUE_IMAGES_CHANGED);

        let ok = begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({
                "originalText": "带图",
                "clientUserMessageId": "c1",
                "createdAt": 10,
                "expectedImageSources": [src],
            }),
        )
        .unwrap();
        assert!(ok.mutated);
    }

    #[test]
    fn commit_edit_validates_clone_before_mutation_dedups_retained_and_splits_result() {
        let mut store = MockStore {
            paused: true,
            ..Default::default()
        };
        let img1 = sample_inline_png("one.png", 1);
        let img2 = json!({ "localPath": "/tmp/staged-two.png", "name": "two.png" });
        let src1 = crate::queue_input::image_source(&img1);
        let src2 = crate::queue_input::image_source(&img2);
        let mut m1 = MockMessage::new("m1", "第一条", "c1", 10);
        m1.payload["images"] = json!([img1.clone(), img2.clone()]);
        let m2 = MockMessage::new("m2", "第二条", "c2", 20);
        store.push("t1", m1);
        store.push("t1", m2);

        // 缺 editId 返回 409 "队列编辑已失效"
        let missing_err = commit_edit(&mut store, "t1", "missing", &json!({"prompt": "x"}))
            .unwrap_err()
            .downcast::<ApiError>()
            .unwrap();
        assert_eq!(missing_err.status_code(), 409);
        assert_eq!(missing_err.message, ERR_EDIT_EXPIRED);

        begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({"originalText": "第一条", "clientUserMessageId": "c1", "createdAt": 10}),
        )
        .unwrap();

        // retainedImageSources 查重：重复条目返回 409 "保留图片的来源已变化"，且队列槽位未脏
        let dup_err = commit_edit(
            &mut store,
            "t1",
            "e1",
            &json!({
                "prompt": "改后",
                "retainedImageSources": [&src1, &src1],
            }),
        )
        .unwrap_err()
        .downcast::<ApiError>()
        .unwrap();
        assert_eq!(dup_err.status_code(), 409);
        assert_eq!(dup_err.message, ERR_RETAINED_IMAGES_CHANGED);
        assert_eq!(store.find_message("t1", "m1").unwrap().state(), "editing");
        assert_eq!(
            store.find_message("t1", "m1").unwrap().payload()["prompt"],
            "第一条"
        );

        // validate_merged_input_images 拦截合并后超 8 张图片，且保持零脏写
        let extra_seven: Vec<Value> = (0..7)
            .map(|idx| sample_inline_png(&format!("extra-{idx}.png"), idx + 20))
            .collect();
        let over_limit_err = commit_edit(
            &mut store,
            "t1",
            "e1",
            &json!({
                "prompt": "超图",
                "retainedImageSources": [&src1, &src2],
                "images": extra_seven,
            }),
        )
        .unwrap_err()
        .downcast::<ApiError>()
        .unwrap();
        assert_eq!(over_limit_err.status_code(), 400);
        assert_eq!(store.find_message("t1", "m1").unwrap().state(), "editing");
        assert!(store.committed_hooks.is_empty());

        // 后端自定义校验失败同样不得脏写队列槽位或编辑记录
        store.reject_payload_message = Some("后端校验拦截".to_owned());
        let backend_err = commit_edit(
            &mut store,
            "t1",
            "e1",
            &json!({
                "prompt": "被后端拦截",
                "retainedImageSources": [&src2],
            }),
        )
        .unwrap_err()
        .downcast::<ApiError>()
        .unwrap();
        assert_eq!(backend_err.status_code(), 400);
        assert_eq!(backend_err.message, "后端校验拦截");
        assert_eq!(store.find_message("t1", "m1").unwrap().state(), "editing");
        assert_eq!(
            store.find_message("t1", "m1").unwrap().payload()["prompt"],
            "第一条"
        );
        store.reject_payload_message = None;

        // 正常提交：即时响应含 message（且在解除整队暂停后渲染），持久 edit.result 精简且释放 original.payload
        let add_img = sample_inline_png("new.png", 99);
        let commit_payload = json!({
            "prompt": "提交后的正文",
            "retainedImageSources": [&src2],
            "images": [add_img],
        });
        let committed = commit_edit(&mut store, "t1", "e1", &commit_payload).unwrap();
        assert!(committed.mutated);
        assert_eq!(committed.response["editState"], "committed");
        assert_eq!(committed.response["messageId"], "m1");
        assert_eq!(committed.response["message"]["text"], "提交后的正文");
        assert_eq!(committed.response["message"]["paused"], false);
        assert!(!store.paused);
        assert_eq!(store.find_message("t1", "m2").unwrap().state(), "paused");
        assert_eq!(store.compact_calls, 1);

        let saved_edit = store.get_edit("e1").unwrap();
        assert_eq!(saved_edit.state, "committed");
        assert!(saved_edit.result.get("message").is_none());
        assert_eq!(saved_edit.result["editState"], "committed");
        assert_eq!(saved_edit.original.payload, Value::Null);

        let committed_images = store.find_message("t1", "m1").unwrap().payload()["images"]
            .as_array()
            .unwrap();
        assert_eq!(committed_images.len(), 2);
        assert_eq!(committed_images[0]["localPath"], "/tmp/staged-two.png");
        assert_eq!(committed_images[1]["name"], "new.png");

        // 同指纹幂等重放：200 且 mutated = false，返回精简 result
        let replay = commit_edit(&mut store, "t1", "e1", &commit_payload).unwrap();
        assert!(!replay.mutated);
        assert_eq!(replay.response["editState"], "committed");
        assert!(replay.response.get("message").is_none());

        // 异指纹提交：409 "此次编辑已按其他内容完成"
        let conflict = commit_edit(&mut store, "t1", "e1", &json!({"prompt": "另一份内容"}))
            .unwrap_err()
            .downcast::<ApiError>()
            .unwrap();
        assert_eq!(conflict.status_code(), 409);
        assert_eq!(conflict.message, ERR_EDIT_CONFLICT);
    }

    #[test]
    fn cancel_edit_normalizes_paused_state_and_enforces_terminal_conflict() {
        let mut store = MockStore::default();
        let mut m1 = MockMessage::new("m1", "原内容", "c1", 10);
        m1.state = "paused".to_owned();
        m1.manual_paused = true;
        m1.reason = "已暂停自动发送，点击重试恢复".to_owned();
        store.push("t1", m1);

        begin_edit(
            &mut store,
            "t1",
            "m1",
            "e-cancel",
            &json!({"originalText": "原内容", "clientUserMessageId": "c1", "createdAt": 10}),
        )
        .unwrap();

        // 编辑期间队列进入系统暂停：取消后原手动暂停项须经 normalize_canceled_message 升级为系统暂停
        store.paused = true;
        let cancel_payload = json!({"editId": "e-cancel"});
        let outcome = cancel_edit(&mut store, "t1", "e-cancel", &cancel_payload).unwrap();
        assert!(outcome.mutated);
        assert_eq!(outcome.response["editState"], "canceled");
        assert_eq!(outcome.response["messageId"], "m1");
        let restored = store.find_message("t1", "m1").unwrap();
        assert_eq!(restored.state, "paused");
        assert!(!restored.manual_paused);
        assert_eq!(restored.reason, "原队列已暂停，请手动重试");
        assert_eq!(
            store.get_edit("e-cancel").unwrap().original.payload,
            Value::Null
        );

        // 同指纹幂等重放
        let replay = cancel_edit(&mut store, "t1", "e-cancel", &cancel_payload).unwrap();
        assert!(!replay.mutated);
        assert_eq!(replay.response["editState"], "canceled");

        // 终态冲突：对已 canceled 的编辑提交 editQueued 返 409 "此次编辑已按其他内容完成"
        let conflict = commit_edit(&mut store, "t1", "e-cancel", &json!({"prompt": "新内容"}))
            .unwrap_err()
            .downcast::<ApiError>()
            .unwrap();
        assert_eq!(conflict.status_code(), 409);
        assert_eq!(conflict.message, ERR_EDIT_CONFLICT);

        // 跨会话 cancel 返回 409 "编辑标识不属于此会话"
        let wrong_thread = cancel_edit(&mut store, "t2", "e-cancel", &cancel_payload).unwrap_err();
        assert_eq!(wrong_thread.status_code(), 409);
        assert_eq!(wrong_thread.message, ERR_EDIT_ID_WRONG_THREAD);
    }

    #[test]
    fn dismiss_edit_requires_confirmed_and_finished_and_returns_missing() {
        let mut store = MockStore::default();
        store.push("t1", MockMessage::new("m1", "正文", "c1", 10));
        begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({"originalText": "正文", "clientUserMessageId": "c1", "createdAt": 10}),
        )
        .unwrap();

        // !confirmed 返 409 "编辑尚未结束，不能清除取回草稿"
        let unconfirmed = dismiss_edit(&mut store, "t1", "e1", false).unwrap_err();
        assert_eq!(unconfirmed.status_code(), 409);
        assert_eq!(unconfirmed.message, ERR_DISMISS_UNFINISHED);

        // confirmed=true 但仍处于 editing 返 409 "编辑尚未结束，不能清除取回草稿"
        let still_editing = dismiss_edit(&mut store, "t1", "e1", true).unwrap_err();
        assert_eq!(still_editing.status_code(), 409);
        assert_eq!(still_editing.message, ERR_DISMISS_UNFINISHED);

        // 跨会话返 409
        let cross_thread = dismiss_edit(&mut store, "t2", "e1", true).unwrap_err();
        assert_eq!(cross_thread.status_code(), 409);
        assert_eq!(cross_thread.message, ERR_EDIT_ID_WRONG_THREAD);

        // 取消结束后 dismiss 成功，统一返 editState: "missing"
        cancel_edit(&mut store, "t1", "e1", &json!({"editId": "e1"})).unwrap();
        let dismissed = dismiss_edit(&mut store, "t1", "e1", true).unwrap();
        assert!(dismissed.mutated);
        assert_eq!(dismissed.response["editState"], "missing");
        assert!(store.get_edit("e1").is_none());

        // 对缺失项幂等返回 editState: "missing" 且 mutated = false
        let missing = dismiss_edit(&mut store, "t1", "e1", true).unwrap();
        assert!(!missing.mutated);
        assert_eq!(missing.response["editState"], "missing");
    }

    #[test]
    fn snapshot_and_state_view_return_unified_superset_fields() {
        let mut store = MockStore::default();
        let mut m1 = MockMessage::new("m1", "渲染正文", "c1", 11);
        m1.payload["inputPrompt"] = json!("原始草稿");
        let m2 = MockMessage::new("m2", "第二条", "c2", 22);
        let m3 = MockMessage::new("m3", "他会话", "c3", 33);
        store.push("t1", m1);
        store.push("t1", m2);
        store.push("t2", m3);

        begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({"originalText": "原始草稿", "clientUserMessageId": "c1", "createdAt": 11}),
        )
        .unwrap();
        begin_edit(
            &mut store,
            "t1",
            "m2",
            "e2",
            &json!({"originalText": "第二条", "clientUserMessageId": "c2", "createdAt": 22}),
        )
        .unwrap();
        begin_edit(
            &mut store,
            "t2",
            "m3",
            "e3",
            &json!({"originalText": "他会话", "clientUserMessageId": "c3", "createdAt": 33}),
        )
        .unwrap();
        commit_edit(&mut store, "t1", "e2", &json!({"prompt": "改完第二条"})).unwrap();

        let snap_edits = build_queued_edits_snapshot(store.edit_refs(), "t1", false);
        assert_eq!(snap_edits.len(), 1);
        assert_eq!(snap_edits[0]["editId"], "e1");
        assert_eq!(snap_edits[0]["messageId"], "m1");
        assert_eq!(snap_edits[0]["state"], "editing");
        assert_eq!(snap_edits[0]["editState"], "editing");
        assert_eq!(snap_edits[0]["originalText"], "原始草稿");
        assert_eq!(snap_edits[0]["createdAt"], 11);
        assert_eq!(snap_edits[0]["message"]["id"], "m1");

        // editing 态只读视图
        let base_snap = json!({"ok": true, "threadId": "t1", "queueRevision": 3});
        let e1_ref = store
            .edit_refs()
            .into_iter()
            .find(|item| item.edit_id == "e1");
        let editing_view =
            build_queue_edit_state_view(base_snap.clone(), "t1", "e1", e1_ref, false).unwrap();
        assert_eq!(editing_view["editId"], "e1");
        assert_eq!(editing_view["messageId"], "m1");
        assert_eq!(editing_view["editState"], "editing");
        assert_eq!(editing_view["canResume"], true);
        assert_eq!(editing_view["canDismiss"], false);
        assert_eq!(editing_view["operationPending"], false);
        assert_eq!(editing_view["operationFingerprint"], Value::Null);
        assert_eq!(editing_view["draftText"], "原始草稿");
        assert_eq!(editing_view["message"]["id"], "m1");
        assert_eq!(editing_view["result"], Value::Null);

        // committed 态（原载荷已压缩为 Null）只读视图
        let e2_ref = store
            .edit_refs()
            .into_iter()
            .find(|item| item.edit_id == "e2");
        let committed_view =
            build_queue_edit_state_view(base_snap.clone(), "t1", "e2", e2_ref, false).unwrap();
        assert_eq!(committed_view["editState"], "committed");
        assert_eq!(committed_view["messageId"], "m2");
        assert_eq!(committed_view["canResume"], false);
        assert_eq!(committed_view["canDismiss"], true);
        assert!(committed_view["operationFingerprint"].is_string());
        assert_eq!(committed_view["message"], Value::Null);
        assert_eq!(committed_view["draftText"], "");
        assert_eq!(committed_view["result"]["editState"], "committed");

        // missing 态只读视图
        let missing_view = build_queue_edit_state_view::<MockMessage>(
            base_snap.clone(),
            "t1",
            "missing",
            None,
            false,
        )
        .unwrap();
        assert_eq!(missing_view["editId"], "missing");
        assert_eq!(missing_view["messageId"], Value::Null);
        assert_eq!(missing_view["editState"], "missing");
        assert_eq!(missing_view["canResume"], false);
        assert_eq!(missing_view["canDismiss"], true);
        assert_eq!(missing_view["operationPending"], false);
        assert_eq!(missing_view["operationFingerprint"], Value::Null);
        assert_eq!(missing_view["message"], Value::Null);
        assert_eq!(missing_view["draftText"], "");
        assert_eq!(missing_view["result"], Value::Null);

        // 跨会话只读视图返 409
        let e3_ref = store
            .edit_refs()
            .into_iter()
            .find(|item| item.edit_id == "e3");
        let wrong_thread =
            build_queue_edit_state_view(base_snap, "t1", "e3", e3_ref, false).unwrap_err();
        assert_eq!(wrong_thread.status_code(), 409);
        assert_eq!(wrong_thread.message, ERR_EDIT_ID_WRONG_THREAD);
    }

    #[test]
    fn compact_edits_map_retains_256_completed_and_never_evicts_editing() {
        let mut map: BTreeMap<String, QueuedEditRecord<MockMessage>> = BTreeMap::new();
        for idx in 0..270_u32 {
            let id = format!("done-{idx:04}");
            let state = if idx % 2 == 0 {
                EDIT_STATE_COMMITTED
            } else {
                EDIT_STATE_CANCELED
            };
            map.insert(
                id,
                QueuedEditRecord {
                    thread_id: "t1".to_owned(),
                    message_id: format!("m-{idx}"),
                    state: state.to_owned(),
                    original: MockMessage::new(&format!("m-{idx}"), "大载荷", "c", idx as u64),
                    result: json!({"ok": true, "editState": state}),
                    fingerprint: Some(format!("fp-{idx}")),
                },
            );
        }
        for idx in 0..3_u32 {
            let id = format!("active-{idx}");
            map.insert(
                id,
                QueuedEditRecord {
                    thread_id: "t1".to_owned(),
                    message_id: format!("a-{idx}"),
                    state: EDIT_STATE_EDITING.to_owned(),
                    original: MockMessage::new(&format!("a-{idx}"), "保留正文", "ca", idx as u64),
                    result: Value::Null,
                    fingerprint: None,
                },
            );
        }

        compact_edits_map(
            &mut map,
            |record| &record.state,
            |record| record.original.payload = Value::Null,
        );

        let active_count = map
            .values()
            .filter(|record| record.state == EDIT_STATE_EDITING)
            .count();
        let completed_count = map
            .values()
            .filter(|record| record.state != EDIT_STATE_EDITING)
            .count();
        assert_eq!(active_count, 3);
        assert_eq!(completed_count, MAX_COMPLETED_QUEUE_EDITS);
        assert!(!map.contains_key("done-0000"));
        assert!(!map.contains_key("done-0013"));
        assert!(map.contains_key("done-0014"));
        assert!(map.contains_key("done-0269"));
        assert_eq!(map["done-0269"].original.payload, Value::Null);
        assert_eq!(map["active-0"].original.payload["prompt"], "保留正文");
    }

    #[test]
    fn return_draft_preflight_and_commit_validate_all_boundaries() {
        let msg = MockMessage::new("m1", "取回正文", "cid-1", 777);
        assert!(validate_return_draft_preflight(&msg, &json!({})).is_ok());
        assert!(
            validate_return_draft_preflight(
                &msg,
                &json!({"expectedClientUserMessageId": null, "expectedCreatedAt": null})
            )
            .is_ok()
        );
        assert!(
            validate_return_draft_preflight(
                &msg,
                &json!({"expectedClientUserMessageId": "cid-1", "expectedCreatedAt": 777})
            )
            .is_ok()
        );

        let cid_err = validate_return_draft_preflight(
            &msg,
            &json!({"expectedClientUserMessageId": "cid-other"}),
        )
        .unwrap_err();
        assert_eq!(cid_err.status_code(), 409);
        assert_eq!(cid_err.message, ERR_QUEUE_CONTENT_CHANGED);

        let ts_err =
            validate_return_draft_preflight(&msg, &json!({"expectedCreatedAt": 888})).unwrap_err();
        assert_eq!(ts_err.status_code(), 409);
        assert_eq!(ts_err.message, ERR_QUEUE_CONTENT_CHANGED);

        let mut compact = msg.clone();
        compact.compact = true;
        let compact_err = validate_return_draft_preflight(&compact, &json!({})).unwrap_err();
        assert_eq!(compact_err.status_code(), 400);
        assert_eq!(compact_err.message, ERR_COMPACT_NOT_EDITABLE);

        let mut direct = msg.clone();
        direct.direct = true;
        let direct_err = validate_return_draft_preflight(&direct, &json!({})).unwrap_err();
        assert_eq!(direct_err.status_code(), 409);
        assert_eq!(direct_err.message, ERR_QUEUE_MESSAGE_CHANGED);

        let mut busy = msg.clone();
        busy.state = "unknown".to_owned();
        let busy_err = validate_return_draft_preflight(&busy, &json!({})).unwrap_err();
        assert_eq!(busy_err.status_code(), 409);
        assert_eq!(busy_err.message, ERR_QUEUE_MESSAGE_BUSY);

        // commit 二次校验
        assert!(validate_return_draft_commit(&msg, 777, msg.payload()).is_ok());
        let changed_ts = validate_return_draft_commit(&msg, 778, msg.payload()).unwrap_err();
        assert_eq!(changed_ts.status_code(), 409);
        assert_eq!(changed_ts.message, ERR_QUEUE_CONTENT_CHANGED);

        let changed_payload =
            validate_return_draft_commit(&msg, 777, &json!({"prompt": "已改"})).unwrap_err();
        assert_eq!(changed_payload.status_code(), 409);
        assert_eq!(changed_payload.message, ERR_QUEUE_CONTENT_CHANGED);

        let commit_compact =
            validate_return_draft_commit(&compact, 777, compact.payload()).unwrap_err();
        assert_eq!(commit_compact.status_code(), 400);
        assert_eq!(commit_compact.message, ERR_COMPACT_NOT_EDITABLE);

        // 旧存档空状态 "" 在预检与提交二次校验中均放行（R33-Q32）
        let mut legacy_empty = msg.clone();
        legacy_empty.state.clear();
        assert!(validate_return_draft_preflight(&legacy_empty, &json!({})).is_ok());
        assert!(validate_return_draft_commit(&legacy_empty, 777, legacy_empty.payload()).is_ok());

        let commit_busy = validate_return_draft_commit(&busy, 777, busy.payload()).unwrap_err();
        assert_eq!(commit_busy.status_code(), 409);
        assert_eq!(commit_busy.message, ERR_QUEUE_MESSAGE_BUSY);
    }

    #[tokio::test]
    async fn restage_return_draft_succeeds_and_cleans_up_on_auth_failure() {
        let (dir, auth) = crate::tests::service_dispatch_fixture().await;
        let payload = json!({
            "prompt": "带附件取回草稿",
            "clientUserMessageId": "cid-restage",
            "images": [sample_inline_png("draft.png", 42)],
        });
        let (restaged, created_at, returned_payload) =
            restage_return_draft(dir.path().to_path_buf(), &auth, payload.clone(), 999)
                .await
                .unwrap();
        assert_eq!(created_at, 999);
        assert_eq!(returned_payload, payload);
        assert_eq!(restaged.draft["prompt"], "带附件取回草稿");
        let staged_images = restaged.draft["images"].as_array().unwrap();
        assert_eq!(staged_images.len(), 1);
        restaged.cleanup_orphans();

        // 撤销当前设备授权后再次暂存：必须失败并自动清理本次生成的孤儿文件
        auth.controller
            .auth
            .revoke_device(&auth.controller.state_dir, &auth.device.id)
            .await
            .unwrap();
        let failed = restage_return_draft(dir.path().to_path_buf(), &auth, payload, 999).await;
        assert!(failed.is_err());
    }
}
