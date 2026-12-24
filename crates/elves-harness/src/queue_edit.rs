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

/// 统一实现 `QueuedEditMessage` 基础字段转发，消除三端队列消息与测试桩的样板重复。
#[macro_export]
macro_rules! impl_queued_edit_message_fields {
    (
        is_direct: $is_direct:expr,
        apply_committed_payload: |$self_apply:ident, $payload_arg:ident| $apply_body:block,
        render_view: |$self_view:ident, $paused_arg:ident| $view_body:block $(,)?
    ) => {
        fn message_id(&self) -> &str {
            &self.id
        }

        fn payload(&self) -> &serde_json::Value {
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
            let fn_direct: fn(&Self) -> bool = $is_direct;
            fn_direct(self)
        }

        fn apply_committed_payload(&mut self, $payload_arg: serde_json::Value) {
            let $self_apply = self;
            $apply_body
        }

        fn render_view(&self, $paused_arg: bool) -> serde_json::Value {
            let $self_view = self;
            $view_body
        }
    };
}

/// 统一实现 `QueuedEditStore` 的共享查找/标记/读取/裁剪方法，保留各后端独有的 `put_edit` / `remove_edit` / 校验与暂停钩子。
#[macro_export]
macro_rules! impl_queued_edit_store_common {
    () => {
        fn is_queue_paused(&self) -> bool {
            self.paused
        }

        fn native_paths(&self) -> bool {
            true
        }

        fn find_message(&self, _thread_id: &str, message_id: &str) -> Option<&Self::Message> {
            $crate::queue_edit::find_queue_message(&self.messages, message_id)
        }

        fn mark_message_editing(
            &mut self,
            _thread_id: &str,
            message_id: &str,
        ) -> Result<(), $crate::ApiError> {
            $crate::queue_edit::mark_queue_message_editing(&mut self.messages, message_id)
        }

        fn replace_editing_message(
            &mut self,
            _thread_id: &str,
            message_id: &str,
            replacement: Self::Message,
        ) -> Result<(), $crate::ApiError> {
            $crate::queue_edit::replace_queue_editing_message(
                &mut self.messages,
                message_id,
                replacement,
            )
        }

        fn get_edit(
            &self,
            edit_id: &str,
        ) -> Option<$crate::queue_edit::QueuedEditRecord<Self::Message>> {
            $crate::queue_edit::get_queue_edit_record(&self.edits, edit_id, |edit| {
                (
                    edit.state.as_str(),
                    &edit.original,
                    &edit.result,
                    edit.fingerprint.as_deref(),
                )
            })
        }

        fn compact_completed_edits(&mut self) {
            $crate::queue_edit::compact_edits_map(
                &mut self.edits,
                |edit| edit.state.as_str(),
                |edit| edit.original.payload = serde_json::Value::Null,
            );
        }
    };
}
const ERR_EDIT_CONFLICT: &str = "此次编辑已按其他内容完成";
const ERR_EDITING_MESSAGE_CHANGED: &str = "编辑中的消息已变化";
const ERR_RETAINED_IMAGES_CHANGED: &str = "保留图片的来源已变化";
const ERR_DISMISS_UNFINISHED: &str = "编辑尚未结束";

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

pub(crate) fn find_queue_message<'a, M: QueuedEditMessage>(
    messages: &'a [M],
    message_id: &str,
) -> Option<&'a M> {
    messages.iter().find(|m| m.message_id() == message_id)
}

pub(crate) fn mark_queue_message_editing<M>(
    messages: &mut [M],
    message_id: &str,
) -> Result<(), ApiError>
where
    M: QueuedEditMessage + crate::queue_input::QueueMessageAccess,
{
    let slot = messages
        .iter_mut()
        .find(|m| m.message_id() == message_id)
        .ok_or_else(|| ApiError::new(409, ERR_QUEUE_MESSAGE_CHANGED))?;
    *slot.as_queue_message_mut().state = EDIT_STATE_EDITING.into();
    Ok(())
}

pub(crate) fn replace_queue_editing_message<M: QueuedEditMessage>(
    messages: &mut [M],
    message_id: &str,
    replacement: M,
) -> Result<(), ApiError> {
    let slot = messages
        .iter_mut()
        .find(|m| m.message_id() == message_id && m.state() == EDIT_STATE_EDITING)
        .ok_or_else(|| ApiError::new(409, ERR_EDITING_MESSAGE_CHANGED))?;
    *slot = replacement;
    Ok(())
}

pub(crate) fn get_queue_edit_record<E, M: QueuedEditMessage>(
    edits: &BTreeMap<String, E>,
    edit_id: &str,
    extract: impl FnOnce(&E) -> (&str, &M, &Value, Option<&str>),
) -> Option<QueuedEditRecord<M>> {
    let edit = edits.get(edit_id)?;
    let (state, original, result, fingerprint) = extract(edit);
    Some(QueuedEditRecord {
        thread_id: String::new(),
        message_id: original.message_id().to_owned(),
        state: state.to_owned(),
        original: original.clone(),
        result: result.clone(),
        fingerprint: fingerprint.map(str::to_owned),
    })
}

pub(crate) fn normalize_paused_canceled_message<M: crate::queue_input::QueueMessageAccess>(
    queue_paused: bool,
    skip_direct: bool,
    message: &mut M,
) {
    let fields = message.as_queue_message_mut();
    if queue_paused
        && (!skip_direct || !fields.direct)
        && (fields.state.is_empty()
            || *fields.state == "queued"
            || (*fields.state == "paused" && *fields.manual_paused))
    {
        let was_manual = *fields.manual_paused;
        *fields.state = "paused".into();
        *fields.manual_paused = false;
        if was_manual || fields.reason.is_empty() {
            *fields.reason = "原队列已暂停，请手动重试".into();
        }
    }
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
/// - `!confirmed` 或记录仍处于 `"editing"` 均返回 409 `"编辑尚未结束"`；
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

/// 校验 `removeQueued(returnDraft=true)` 目标消息当前允许取回编辑（非直发隐藏项、处于可编辑状态且非压缩项）。
fn validate_return_draft_editable<M: QueuedEditMessage>(msg: &M) -> Result<(), ApiError> {
    if msg.is_direct() {
        return Err(ApiError::new(409, ERR_QUEUE_MESSAGE_CHANGED));
    }
    if !is_editable_queue_state(msg.state()) {
        return Err(ApiError::new(409, ERR_QUEUE_MESSAGE_BUSY));
    }
    if msg.is_compact() {
        return Err(ApiError::new(400, ERR_COMPACT_NOT_EDITABLE));
    }
    Ok(())
}

/// 预检 `removeQueued(returnDraft=true)` 目标消息状态、压缩标记与客户端期望身份。
pub(crate) fn validate_return_draft_preflight<M: QueuedEditMessage>(
    msg: &M,
    payload: &Value,
) -> Result<(), ApiError> {
    validate_return_draft_editable(msg)?;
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
    validate_return_draft_editable(msg)?;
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
        crate::impl_queued_edit_message_fields!(
            is_direct: |s| s.direct,
            apply_committed_payload: |s, payload| {
                s.payload = payload;
                s.state = "queued".to_owned();
                s.reason.clear();
                s.manual_paused = false;
            },
            render_view: |s, queue_paused| {
                json!({
                    "id": s.id,
                    "text": crate::queue_input::prompt(&s.payload),
                    "state": s.state,
                    "paused": s.state == "paused" || queue_paused,
                    "manualPaused": s.state == "paused" && s.manual_paused,
                    "reason": s.reason,
                    "createdAt": s.created_at,
                })
            },
        );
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
    fn begin_edit_cases() {
        let mut store = MockStore::default();
        let img = sample_inline_png("a.png", 10);
        let src = crate::queue_input::image_source(&img);

        let mut m1 = MockMessage::new("m1", "渲染后正文", "c1", 100);
        m1.payload["inputPrompt"] = json!("用户原始输入");
        m1.payload["images"] = json!([img]);
        let m2 = MockMessage::new("m2", "第二条", "c2", 200);
        let mut compact_msg = MockMessage::new("mc", "压缩上下文", "cc", 300);
        compact_msg.compact = true;
        let mut direct_msg = MockMessage::new("md", "直发保护项", "cd", 400);
        direct_msg.direct = true;
        let mut sending_msg = MockMessage::new("ms", "发送中", "cs", 500);
        sending_msg.state = "sending".to_owned();
        let mut legacy_empty = MockMessage::new("m_empty", "旧存档空状态", "ce", 600);
        legacy_empty.state.clear();

        for msg in [m1, m2, compact_msg, direct_msg, sending_msg, legacy_empty] {
            store.push("t1", msg);
        }

        let valid_m1 = json!({
            "originalText": "用户原始输入",
            "clientUserMessageId": "c1",
            "createdAt": 100,
            "expectedImageSources": [src],
        });
        for (thread, msg_id, edit_id, payload, expect_err) in [
            (
                "t1",
                "m1",
                "e1",
                json!({"originalText": "渲染后正文", "clientUserMessageId": "c1", "createdAt": 100}),
                Some((409, ERR_QUEUE_CONTENT_CHANGED)),
            ),
            (
                "t1",
                "m1",
                "e1",
                json!({
                    "originalText": "用户原始输入",
                    "clientUserMessageId": "c1",
                    "createdAt": 100,
                    "expectedImageSources": ["inline:wrong"],
                }),
                Some((409, ERR_QUEUE_IMAGES_CHANGED)),
            ),
            ("t1", "m1", "e1", valid_m1.clone(), None),
            ("t1", "m1", "e1", valid_m1.clone(), None),
            (
                "t1",
                "m2",
                "e1",
                json!({"originalText": "第二条", "clientUserMessageId": "c2", "createdAt": 200}),
                Some((409, ERR_EDIT_ID_USED)),
            ),
            (
                "t2",
                "m1",
                "e1",
                valid_m1,
                Some((409, ERR_EDIT_ID_WRONG_THREAD)),
            ),
            (
                "t1",
                "no-such",
                "e-miss",
                json!({"originalText": "x", "clientUserMessageId": "cd", "createdAt": 400}),
                Some((409, ERR_QUEUE_MESSAGE_CHANGED)),
            ),
            (
                "t1",
                "md",
                "e-direct",
                json!({"originalText": "直发保护项", "clientUserMessageId": "cd", "createdAt": 400}),
                Some((409, ERR_QUEUE_MESSAGE_CHANGED)),
            ),
            (
                "t1",
                "ms",
                "e-busy",
                json!({"originalText": "发送中", "clientUserMessageId": "cs", "createdAt": 500}),
                Some((409, ERR_QUEUE_MESSAGE_BUSY)),
            ),
            (
                "t1",
                "mc",
                "e-compact",
                json!({"originalText": "压缩上下文", "clientUserMessageId": "cc", "createdAt": 300}),
                Some((400, ERR_COMPACT_NOT_EDITABLE)),
            ),
            (
                "t1",
                "m_empty",
                "e-empty",
                json!({"originalText": "旧存档空状态", "clientUserMessageId": "ce", "createdAt": 600}),
                None,
            ),
        ] {
            let outcome = begin_edit(&mut store, thread, msg_id, edit_id, &payload);
            if let Some((status, msg)) = expect_err {
                let err = outcome.unwrap_err();
                assert_eq!(err.status_code(), status);
                assert_eq!(err.message, msg);
            } else {
                let ok = outcome.unwrap();
                assert_eq!(ok.response["editState"], "editing");
                assert_eq!(ok.response["messageId"], msg_id);
            }
        }
        assert!(
            !begin_edit(
                &mut store,
                "t1",
                "m_empty",
                "e-empty",
                &json!({"originalText": "旧存档空状态", "clientUserMessageId": "ce", "createdAt": 600}),
            )
            .unwrap()
            .mutated
        );
    }

    #[test]
    fn commit_edit_cases() {
        let mut store = MockStore {
            paused: true,
            ..Default::default()
        };
        let img1 = sample_inline_png("one.png", 1);
        let img2 = json!({ "localPath": "/tmp/staged-two.png", "name": "two.png" });
        let src1 = crate::queue_input::image_source(&img1);
        let src2 = crate::queue_input::image_source(&img2);
        let mut m1 = MockMessage::new("m1", "第一条", "c1", 10);
        m1.payload["images"] = json!([img1, img2]);
        store.push("t1", m1);
        store.push("t1", MockMessage::new("m2", "第二条", "c2", 20));

        let missing = commit_edit(&mut store, "t1", "missing", &json!({"prompt": "x"}))
            .unwrap_err()
            .downcast::<ApiError>()
            .unwrap();
        assert_eq!(
            (missing.status_code(), missing.message.as_str()),
            (409, ERR_EDIT_EXPIRED)
        );

        begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({"originalText": "第一条", "clientUserMessageId": "c1", "createdAt": 10}),
        )
        .unwrap();

        let extra_seven: Vec<Value> = (0..7)
            .map(|idx| sample_inline_png(&format!("extra-{idx}.png"), idx + 20))
            .collect();
        for (reject_msg, payload, status, err_msg) in [
            (
                None,
                json!({"prompt": "改后", "retainedImageSources": [&src1, &src1]}),
                409,
                Some(ERR_RETAINED_IMAGES_CHANGED),
            ),
            (
                None,
                json!({"prompt": "超图", "retainedImageSources": [&src1, &src2], "images": extra_seven}),
                400,
                None,
            ),
            (
                Some("后端校验拦截"),
                json!({"prompt": "被后端拦截", "retainedImageSources": [&src2]}),
                400,
                Some("后端校验拦截"),
            ),
        ] {
            store.reject_payload_message = reject_msg.map(str::to_owned);
            let err = commit_edit(&mut store, "t1", "e1", &payload)
                .unwrap_err()
                .downcast::<ApiError>()
                .unwrap();
            assert_eq!(err.status_code(), status);
            if let Some(expected) = err_msg {
                assert_eq!(err.message, expected);
            }
            assert_eq!(store.find_message("t1", "m1").unwrap().state(), "editing");
            assert_eq!(
                store.find_message("t1", "m1").unwrap().payload()["prompt"],
                "第一条"
            );
            assert!(store.committed_hooks.is_empty());
        }
        store.reject_payload_message = None;

        let commit_payload = json!({
            "prompt": "提交后的正文",
            "retainedImageSources": [&src2],
            "images": [sample_inline_png("new.png", 99)],
        });
        let committed = commit_edit(&mut store, "t1", "e1", &commit_payload).unwrap();
        assert!(committed.mutated);
        assert_eq!(committed.response["editState"], "committed");
        assert_eq!(committed.response["message"]["text"], "提交后的正文");
        assert_eq!(committed.response["message"]["paused"], false);
        assert!(!store.paused);
        assert_eq!(store.find_message("t1", "m2").unwrap().state(), "paused");
        assert_eq!(store.compact_calls, 1);
        let saved = store.get_edit("e1").unwrap();
        assert!(saved.result.get("message").is_none());
        assert_eq!(saved.original.payload, Value::Null);
        assert_eq!(
            store.find_message("t1", "m1").unwrap().payload()["images"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        let replay = commit_edit(&mut store, "t1", "e1", &commit_payload).unwrap();
        assert!(!replay.mutated);
        assert!(replay.response.get("message").is_none());

        let conflict = commit_edit(&mut store, "t1", "e1", &json!({"prompt": "另一份内容"}))
            .unwrap_err()
            .downcast::<ApiError>()
            .unwrap();
        assert_eq!(
            (conflict.status_code(), conflict.message.as_str()),
            (409, ERR_EDIT_CONFLICT)
        );
    }

    #[test]
    fn cancel_edit_cases() {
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
        store.paused = true;
        let payload = json!({"editId": "e-cancel"});

        let outcome = cancel_edit(&mut store, "t1", "e-cancel", &payload).unwrap();
        assert!(outcome.mutated);
        assert_eq!(outcome.response["editState"], "canceled");
        let restored = store.find_message("t1", "m1").unwrap();
        assert_eq!(
            (restored.state.as_str(), restored.manual_paused),
            ("paused", false)
        );
        assert_eq!(
            store.get_edit("e-cancel").unwrap().original.payload,
            Value::Null
        );

        assert!(
            !cancel_edit(&mut store, "t1", "e-cancel", &payload)
                .unwrap()
                .mutated
        );
        let wrong_thread = cancel_edit(&mut store, "t2", "e-cancel", &payload).unwrap_err();
        assert_eq!(
            (wrong_thread.status_code(), wrong_thread.message.as_str()),
            (409, ERR_EDIT_ID_WRONG_THREAD)
        );
        let conflict = commit_edit(&mut store, "t1", "e-cancel", &json!({"prompt": "新内容"}))
            .unwrap_err()
            .downcast::<ApiError>()
            .unwrap();
        assert_eq!(
            (conflict.status_code(), conflict.message.as_str()),
            (409, ERR_EDIT_CONFLICT)
        );
    }

    #[test]
    fn dismiss_edit_cases() {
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

        for (thread, confirmed, expect_msg) in [
            ("t1", false, ERR_DISMISS_UNFINISHED),
            ("t1", true, ERR_DISMISS_UNFINISHED),
            ("t2", true, ERR_EDIT_ID_WRONG_THREAD),
        ] {
            let err = dismiss_edit(&mut store, thread, "e1", confirmed).unwrap_err();
            assert_eq!((err.status_code(), err.message.as_str()), (409, expect_msg));
        }

        cancel_edit(&mut store, "t1", "e1", &json!({"editId": "e1"})).unwrap();
        for expect_mutated in [true, false] {
            let ok = dismiss_edit(&mut store, "t1", "e1", true).unwrap();
            assert_eq!(ok.mutated, expect_mutated);
            assert_eq!(ok.response["editState"], "missing");
        }
        assert!(store.get_edit("e1").is_none());
    }

    #[test]
    fn edit_views_cases() {
        let mut store = MockStore::default();
        let mut m1 = MockMessage::new("m1", "渲染正文", "c1", 11);
        m1.payload["inputPrompt"] = json!("原始草稿");
        store.push("t1", m1);
        store.push("t1", MockMessage::new("m2", "第二条", "c2", 22));
        store.push("t2", MockMessage::new("m3", "他会话", "c3", 33));

        for (thread, msg_id, edit_id, text, cid, ts) in [
            ("t1", "m1", "e1", "原始草稿", "c1", 11),
            ("t1", "m2", "e2", "第二条", "c2", 22),
            ("t2", "m3", "e3", "他会话", "c3", 33),
        ] {
            begin_edit(
                &mut store,
                thread,
                msg_id,
                edit_id,
                &json!({"originalText": text, "clientUserMessageId": cid, "createdAt": ts}),
            )
            .unwrap();
        }
        commit_edit(&mut store, "t1", "e2", &json!({"prompt": "改完第二条"})).unwrap();

        let snap_edits = build_queued_edits_snapshot(store.edit_refs(), "t1", false);
        assert_eq!(snap_edits.len(), 1);
        assert_eq!(
            (
                snap_edits[0]["editId"].as_str(),
                snap_edits[0]["messageId"].as_str(),
                snap_edits[0]["editState"].as_str(),
                snap_edits[0]["originalText"].as_str(),
            ),
            (Some("e1"), Some("m1"), Some("editing"), Some("原始草稿"))
        );

        let base_snap = json!({"ok": true, "threadId": "t1", "queueRevision": 3});
        for (edit_id, expected_state, msg_id, can_resume, can_dismiss, draft, has_msg, has_fp) in [
            (
                "e1",
                "editing",
                Some("m1"),
                true,
                false,
                "原始草稿",
                true,
                false,
            ),
            ("e2", "committed", Some("m2"), false, true, "", false, true),
            ("missing", "missing", None, false, true, "", false, false),
        ] {
            let refs = store.edit_refs();
            let entry = refs.into_iter().find(|item| item.edit_id == edit_id);
            let view = build_queue_edit_state_view(base_snap.clone(), "t1", edit_id, entry, false)
                .unwrap();
            assert_eq!(view["editState"], expected_state);
            assert_eq!(view["messageId"].as_str(), msg_id);
            assert_eq!(view["canResume"], can_resume);
            assert_eq!(view["canDismiss"], can_dismiss);
            assert_eq!(view["draftText"], draft);
            assert_eq!(view["message"].is_object(), has_msg);
            assert_eq!(view["operationFingerprint"].is_string(), has_fp);
        }

        let refs = store.edit_refs();
        let e3_ref = refs.into_iter().find(|item| item.edit_id == "e3");
        let wrong = build_queue_edit_state_view(base_snap, "t1", "e3", e3_ref, false).unwrap_err();
        assert_eq!(
            (wrong.status_code(), wrong.message.as_str()),
            (409, ERR_EDIT_ID_WRONG_THREAD)
        );
    }

    #[test]
    fn compact_edits_map_retains_256_completed_and_never_evicts_editing() {
        let mut map: BTreeMap<String, QueuedEditRecord<MockMessage>> = BTreeMap::new();
        for idx in 0..270_u32 {
            let state = if idx % 2 == 0 {
                EDIT_STATE_COMMITTED
            } else {
                EDIT_STATE_CANCELED
            };
            map.insert(
                format!("done-{idx:04}"),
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
            map.insert(
                format!("active-{idx}"),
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

        assert_eq!(
            map.values()
                .filter(|r| r.state == EDIT_STATE_EDITING)
                .count(),
            3
        );
        assert_eq!(
            map.values()
                .filter(|r| r.state != EDIT_STATE_EDITING)
                .count(),
            MAX_COMPLETED_QUEUE_EDITS
        );
        assert!(!map.contains_key("done-0000") && !map.contains_key("done-0013"));
        assert!(map.contains_key("done-0014") && map.contains_key("done-0269"));
        assert_eq!(map["done-0269"].original.payload, Value::Null);
        assert_eq!(map["active-0"].original.payload["prompt"], "保留正文");
    }

    #[test]
    fn return_draft_validation_cases() {
        let make = |state: &str, compact: bool, direct: bool| {
            let mut m = MockMessage::new("m1", "取回正文", "cid-1", 777);
            m.state = state.to_owned();
            m.compact = compact;
            m.direct = direct;
            m
        };

        for (msg, payload, expected_err) in [
            (make("queued", false, false), json!({}), None),
            (
                make("queued", false, false),
                json!({"expectedClientUserMessageId": null, "expectedCreatedAt": null}),
                None,
            ),
            (
                make("queued", false, false),
                json!({"expectedClientUserMessageId": "cid-1", "expectedCreatedAt": 777}),
                None,
            ),
            (make("", false, false), json!({}), None),
            (
                make("queued", false, false),
                json!({"expectedClientUserMessageId": "cid-other"}),
                Some((409, ERR_QUEUE_CONTENT_CHANGED)),
            ),
            (
                make("queued", false, false),
                json!({"expectedCreatedAt": 888}),
                Some((409, ERR_QUEUE_CONTENT_CHANGED)),
            ),
            (
                make("queued", true, false),
                json!({}),
                Some((400, ERR_COMPACT_NOT_EDITABLE)),
            ),
            (
                make("queued", false, true),
                json!({}),
                Some((409, ERR_QUEUE_MESSAGE_CHANGED)),
            ),
            (
                make("unknown", false, false),
                json!({}),
                Some((409, ERR_QUEUE_MESSAGE_BUSY)),
            ),
        ] {
            let actual = validate_return_draft_preflight(&msg, &payload);
            match expected_err {
                None => assert!(actual.is_ok()),
                Some((code, text)) => {
                    let err = actual.unwrap_err();
                    assert_eq!((err.status_code(), err.message.as_str()), (code, text));
                }
            }
        }

        let base = make("queued", false, false);
        for (msg, ts, payload, expected_err) in [
            (base.clone(), 777, base.payload().clone(), None),
            (make("", false, false), 777, base.payload().clone(), None),
            (
                base.clone(),
                778,
                base.payload().clone(),
                Some((409, ERR_QUEUE_CONTENT_CHANGED)),
            ),
            (
                base.clone(),
                777,
                json!({"prompt": "已改"}),
                Some((409, ERR_QUEUE_CONTENT_CHANGED)),
            ),
            (
                make("queued", true, false),
                777,
                base.payload().clone(),
                Some((400, ERR_COMPACT_NOT_EDITABLE)),
            ),
            (
                make("unknown", false, false),
                777,
                base.payload().clone(),
                Some((409, ERR_QUEUE_MESSAGE_BUSY)),
            ),
        ] {
            let actual = validate_return_draft_commit(&msg, ts, &payload);
            match expected_err {
                None => assert!(actual.is_ok()),
                Some((code, text)) => {
                    let err = actual.unwrap_err();
                    assert_eq!((err.status_code(), err.message.as_str()), (code, text));
                }
            }
        }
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
