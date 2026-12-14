use super::*;

pub(crate) const MAX_NOTIFICATION_SEQUENCE: u64 = 9_007_199_254_740_991;

pub(crate) fn notification_epoch(value: &Value) -> Option<&str> {
    value.as_str().filter(|epoch| {
        !epoch.is_empty()
            && epoch.len() <= 120
            && epoch
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

pub(crate) fn notification_sequence(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|sequence| *sequence <= MAX_NOTIFICATION_SEQUENCE)
}

pub(crate) fn notification_thread_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        !id.is_empty()
            && id.len() <= 120
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

pub(crate) fn parse_enabled_instance_ids(payload: &Value) -> Result<Option<Vec<String>>, ApiError> {
    payload
        .get("enabledInstanceIds")
        .filter(|value| !value.is_null())
        .map(|value| {
            let values = value
                .as_array()
                .filter(|values| values.len() <= 128)
                .ok_or_else(|| ApiError::new(400, "启用实例列表无效"))?;
            values
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .filter(|id| !id.is_empty() && id.len() <= 160)
                        .map(str::to_owned)
                        .ok_or_else(|| ApiError::new(400, "启用实例标识无效"))
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()
}

pub(crate) fn validate_background_task(action: &str, payload: &Value) -> Result<(), ApiError> {
    let detail = matches!(action, "backgroundTaskDetail" | "stopBackgroundTask");
    let stop = action == "stopBackgroundTask";
    let valid = |v: &Value| {
        v.as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
    };
    if notification_thread_id(&payload["threadId"]).is_none()
        || detail && !valid(&payload["taskId"])
        || stop && !valid(&payload["token"])
        || payload.as_object().is_none_or(|m| {
            m.keys()
                .any(|k| !(k == "threadId" || detail && k == "taskId" || stop && k == "token"))
        })
    {
        return Err(ApiError::new(400, "后台任务身份参数无效"));
    }
    Ok(())
}

pub(crate) fn validate_related_threads_payload(
    action: &str,
    payload: &Value,
) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "关联会话参数无效"))?;
    let close = action == "closeSideThread";
    let create = action == "createSideThread";
    if close && object.len() != 2
        || object.keys().any(|key| {
            key != "threadId"
                && !(close && key == "parentThreadId"
                    || create && matches!(key.as_str(), "model" | "reasoningEffort"))
        })
        || notification_thread_id(&payload["threadId"]).is_none()
        || close
            && (notification_thread_id(&payload["parentThreadId"]).is_none()
                || payload["threadId"] == payload["parentThreadId"])
    {
        return Err(ApiError::new(400, "关联会话标识无效"));
    }
    // 用户要求继承模型与深度；创建入口只新增这两项选择，权限仍从父会话读取。
    // 模型名限制为 256 个 UTF-8 字节，避免误把大段文本当作模型 ID；与 app.js 的创建请求字段同步核对。
    if create
        && (object.get("model").is_some_and(|model| {
            model.as_str().is_none_or(|value| {
                value.trim().is_empty() || value.len() > 256 || value.chars().any(char::is_control)
            })
        }) || object.get("reasoningEffort").is_some_and(|effort| {
            !effort.is_null()
                && !matches!(
                    effort.as_str(),
                    Some("none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")
                )
        }))
    {
        return Err(ApiError::new(400, "侧边会话的模型或思考深度选择无效"));
    }
    Ok(())
}

pub(crate) fn validate_notifications_payload(payload: &Value) -> Result<(), ApiError> {
    let valid = payload.as_object().is_some_and(|object| {
        object.is_empty()
            || object.len() == 2
                && notification_epoch(&payload["epoch"]).is_some()
                && notification_sequence(&payload["cursor"]).is_some()
    });
    if !valid {
        return Err(ApiError::new(400, "通知游标无效"));
    }
    Ok(())
}

pub(crate) fn valid_notification_event(event: &Value, epoch: Option<&str>, cursor: u64) -> bool {
    let Some(object) = event.as_object() else {
        return false;
    };
    let Some(event_epoch) = notification_epoch(&event["epoch"]) else {
        return false;
    };
    let Some(sequence) = notification_sequence(&event["sequence"])
        .filter(|sequence| *sequence > 0 && *sequence <= cursor)
    else {
        return false;
    };
    let identity = format!("{event_epoch}:{sequence}");
    if object.len() != 9
        || epoch.is_some_and(|epoch| epoch != event_epoch)
        || event["id"].as_str() != Some(identity.as_str())
        || notification_thread_id(&event["threadId"]).is_none()
        || !matches!(
            event["kind"].as_str(),
            Some("approval" | "question" | "completed" | "failed")
        )
        || !event["title"].as_str().is_some_and(|title| {
            !title.is_empty()
                && title.chars().count() <= 160
                && !title.chars().any(char::is_control)
        })
        || notification_sequence(&event["createdAtMs"]).is_none()
    {
        return false;
    }
    match event["action"].as_str() {
        Some("notify") => event["notificationId"].as_str() == Some(identity.as_str()),
        Some("dismiss") => {
            matches!(event["kind"].as_str(), Some("approval" | "question"))
                && event["notificationId"].as_str().is_some_and(|id| {
                    id.strip_prefix(&format!("{event_epoch}:"))
                        .and_then(|number| number.parse::<u64>().ok())
                        .is_some_and(|number| {
                            number > 0
                                && number < sequence
                                && id == format!("{event_epoch}:{number}")
                        })
                })
        }
        _ => false,
    }
}

pub(crate) fn validate_notifications_response(
    value: &Value,
    request: &Value,
) -> Result<(), ApiError> {
    let invalid = || ApiError::new(503, "通知元数据暂时不可用，请重试连接");
    let object = value.as_object().ok_or_else(invalid)?;
    let epoch = notification_epoch(&value["notificationEpoch"]).ok_or_else(invalid)?;
    let cursor = notification_sequence(&value["notificationCursor"]).ok_or_else(invalid)?;
    let reset = value["reset"].as_bool().ok_or_else(invalid)?;
    let truncated = value["truncated"].as_bool().ok_or_else(invalid)?;
    let pending = value["pending"].as_array().ok_or_else(invalid)?;
    let events = value["events"].as_array().ok_or_else(invalid)?;
    if object.len() != 8
        || value["ok"] != true
        || value["schemaVersion"] != 1
        || events.len() > 256
        || reset && (!events.is_empty() || truncated)
        || request["epoch"].as_str() != Some(epoch) && !reset
        || !reset
            && request["cursor"]
                .as_u64()
                .is_some_and(|previous| previous > cursor)
    {
        return Err(invalid());
    }
    let mut pending_ids = HashSet::new();
    for event in pending {
        if !valid_notification_event(event, Some(epoch), cursor)
            || event["action"] != "notify"
            || !matches!(event["kind"].as_str(), Some("approval" | "question"))
            || !pending_ids.insert(event["notificationId"].as_str().unwrap_or(""))
        {
            return Err(invalid());
        }
    }
    let mut previous = if reset {
        0
    } else {
        request["cursor"].as_u64().unwrap_or(0)
    };
    for event in events {
        if !valid_notification_event(event, Some(epoch), cursor)
            || event["sequence"]
                .as_u64()
                .is_none_or(|sequence| sequence <= previous)
        {
            return Err(invalid());
        }
        previous = event["sequence"].as_u64().unwrap();
    }
    Ok(())
}

pub(crate) fn read_json_response(value: Value, accept_gzip: bool) -> Result<Response, ApiError> {
    let mut bytes =
        serde_json::to_vec(&value).map_err(|_| ApiError::new(500, "无法编码会话数据"))?;
    let mut compressed = false;
    if accept_gzip && bytes.len() >= 1024 {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        if encoder.write_all(&bytes).is_ok() {
            if let Ok(encoded) = encoder.finish() {
                if encoded.len() < bytes.len() {
                    bytes = encoded;
                    compressed = true;
                }
            }
        }
    }
    let length = bytes.len();
    let mut response = Body::from(bytes).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string())
            .expect("serialized JSON length should be a valid header value"),
    );
    if compressed {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    Ok(response)
}

pub(crate) fn prompt_optimization_request_id(
    device_id: &str,
    request_id: &str,
) -> Result<String, ApiError> {
    if request_id.is_empty()
        || request_id.len() > 100
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err(ApiError::new(400, "提示词优化请求 ID 无效"));
    }
    Ok(elves_core::sha256_hex(format!(
        "prompt-optimize:{device_id}:{request_id}"
    )))
}

pub(crate) fn validate_prompt_optimization_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "提示词优化参数无效"))?;
    // 提示词优化统一按设置中的实例与模型执行，不再接受客户端透传 model 或其他设置覆盖字段。
    if object
        .keys()
        .any(|key| !["input", "recentContext"].contains(&key.as_str()))
    {
        return Err(ApiError::new(400, "提示词优化参数包含不支持的字段"));
    }
    if payload["input"]
        .as_str()
        .is_none_or(|input| input.trim().is_empty() || input.chars().count() > 100_000)
    {
        return Err(ApiError::new(400, "提示词为空或过长"));
    }
    if let Some(context) = payload.get("recentContext") {
        let context = context
            .as_object()
            .ok_or_else(|| ApiError::new(400, "最近一轮上下文无效"))?;
        if context
            .keys()
            .any(|key| !["user", "assistant"].contains(&key.as_str()))
            || ["user", "assistant"]
                .iter()
                .any(|key| context.get(*key).is_none_or(|value| !value.is_string()))
        {
            return Err(ApiError::new(400, "最近一轮上下文无效"));
        }
    }
    Ok(())
}

pub(crate) fn validate_compaction_queue_send_payload(
    action: &str,
    payload: &Value,
) -> Result<(), ApiError> {
    let Some(queue_only) = payload.get("queueOnly") else {
        return Ok(());
    };
    if !queue_only.is_boolean() {
        return Err(ApiError::new(400, "排队发送参数无效"));
    }
    if action != "send" || payload["goalMode"] == true {
        return Err(ApiError::new(400, "排队发送参数仅适用于普通消息"));
    }
    Ok(())
}

pub(crate) fn validate_scheduled_message_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "定时消息参数无效"))?;
    if object.keys().any(|key| {
        ![
            "threadId",
            "sendAtMs",
            "scheduledAtMs",
            "composerDraft",
            "prompt",
            "clientUserMessageId",
            "skills",
            "images",
            "files",
            "quotes",
            "model",
            "reasoningEffort",
            "instanceId",
            "permissionMode",
            "goalMode",
        ]
        .contains(&key.as_str())
    }) {
        return Err(ApiError::new(400, "定时消息包含不支持的字段"));
    }
    if payload["goalMode"] == true {
        return Err(ApiError::new(400, "目标模式不支持定时发送"));
    }
    queue_input::validate_draft(payload)?;
    if payload["sendAtMs"].as_u64().is_none()
        || notification_thread_id(&payload["threadId"]).is_none()
    {
        return Err(ApiError::new(400, "定时消息时间或会话 ID 无效"));
    }
    Ok(())
}

pub(crate) fn validate_fast_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "Fast 参数无效"))?;
    if matches!(action, "send" | "create") {
        // 用户要求 Fast 只改变当前会话的发送档位；拒绝字符串等隐式真值，不能误开启。
        if object
            .get("fastMode")
            .is_some_and(|enabled| !enabled.is_boolean())
        {
            return Err(ApiError::new(400, "Fast 开关参数无效"));
        }
        return Ok(());
    }
    if object
        .get("model")
        .and_then(Value::as_str)
        .is_none_or(|model| model.trim().is_empty() || model.len() > 256)
    {
        return Err(ApiError::new(400, "Fast 模型参数无效"));
    }
    // 新建页只读取模型能力，不伪造会话 ID；写入必须使用原生会话身份，和 native requiredId 保持一致。
    if object.get("threadId").is_some_and(|id| {
        id.as_str().is_none_or(|id| {
            id.is_empty()
                || id.len() > 120
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
    }) || action == "setFast" && !object.contains_key("threadId")
    {
        return Err(ApiError::new(400, "Fast 会话 ID 无效"));
    }
    if action == "setFast"
        && object
            .get("enabled")
            .is_none_or(|enabled| !enabled.is_boolean())
    {
        return Err(ApiError::new(400, "Fast 开关参数无效"));
    }
    Ok(())
}

pub(crate) fn validate_goal_composer_payload(
    action: &str,
    payload: &Value,
) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "目标提交参数无效"))?;
    if object
        .get("goalMode")
        .is_some_and(|mode| !mode.is_boolean())
    {
        return Err(ApiError::new(400, "目标模式参数无效"));
    }
    let goal_mode = object.get("goalMode") == Some(&Value::Bool(true));
    if action == "send" && goal_mode {
        return Err(ApiError::new(400, "目标必须通过目标提交入口发送"));
    }
    if action != "setGoal" && !(action == "create" && goal_mode) {
        return Ok(());
    }
    if !goal_mode {
        return Err(ApiError::new(400, "目标提交需要启用目标模式"));
    }
    let target_field = if action == "setGoal" {
        "threadId"
    } else {
        "projectId"
    };
    if object.keys().any(|key| {
        ![
            target_field,
            "prompt",
            "goalMode",
            "skills",
            "images",
            "files",
            "model",
            "reasoningEffort",
            "backend",
            "instanceId",
        ]
        .contains(&key.as_str())
            && !(action == "create" && key == "fastMode")
            && key != "permissionMode"
            && !(action == "create"
                && payload["backend"] == "claude"
                && matches!(key.as_str(), "trustProject" | "expectedProjectPath"))
    }) {
        return Err(ApiError::new(400, "目标提交包含不支持的字段"));
    }
    let valid_id = |value: &str| {
        !value.is_empty()
            && value.len() <= 120
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    };
    if action == "setGoal" {
        if object
            .get("threadId")
            .and_then(Value::as_str)
            .is_none_or(|id| !valid_id(id))
        {
            return Err(ApiError::new(400, "会话 ID 无效"));
        }
    } else if object.get("projectId").is_some_and(|value| {
        !value.is_null()
            && value
                .as_str()
                .is_none_or(|id| !id.is_empty() && !valid_id(id))
    }) {
        return Err(ApiError::new(400, "项目 ID 无效"));
    }
    validate_input_images(payload)?;
    let has_images = object
        .get("images")
        .and_then(Value::as_array)
        .is_some_and(|images| !images.is_empty())
        || object
            .get("files")
            .and_then(Value::as_array)
            .is_some_and(|files| !files.is_empty());
    if object
        .get("prompt")
        .and_then(Value::as_str)
        .is_none_or(|prompt| prompt.len() > 128 * 1024 || prompt.trim().is_empty() && !has_images)
    {
        return Err(ApiError::new(400, "目标不能为空或超过 128 KiB"));
    }
    if object.get("skills").is_some_and(|skills| {
        skills.as_array().is_none_or(|skills| {
            skills.len() > 16
                || skills.iter().any(|skill| {
                    skill.as_object().is_none_or(|object| {
                        object
                            .keys()
                            .any(|key| !["name", "path"].contains(&key.as_str()))
                            || object
                                .get("name")
                                .and_then(Value::as_str)
                                .is_none_or(|name| name.is_empty() || name.len() > 256)
                            || object
                                .get("path")
                                .and_then(Value::as_str)
                                .is_none_or(|path| path.is_empty() || path.len() > 4096)
                    })
                })
        })
    }) {
        return Err(ApiError::new(400, "Skill 选择无效，最多选择 16 项"));
    }
    for (field, limit) in [("model", 256), ("reasoningEffort", 32)] {
        if object.get(field).is_some_and(|value| {
            value
                .as_str()
                .is_none_or(|text| text.trim().is_empty() || text.len() > limit)
        }) {
            return Err(ApiError::new(400, "目标模型或思考深度无效"));
        }
    }
    Ok(())
}

pub(crate) fn validate_goal_update_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "目标编辑参数无效"))?;
    const ALLOWED_FIELDS: [&str; 6] = [
        "threadId",
        "objective",
        "expectedCreatedAt",
        "expectedObjective",
        "expectedStatus",
        "operation",
    ];
    if object
        .keys()
        .any(|key| !ALLOWED_FIELDS.contains(&key.as_str()))
    {
        return Err(ApiError::new(400, "目标编辑包含不支持的字段"));
    }
    let operation = match object.get("operation") {
        None => "edit",
        Some(Value::String(operation))
            if matches!(operation.as_str(), "edit" | "pause" | "resume" | "delete") =>
        {
            operation.as_str()
        }
        _ => return Err(ApiError::new(400, "目标操作无效")),
    };
    let thread_id = object
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "会话 ID 无效"))?;
    if thread_id.is_empty()
        || thread_id.len() > 120
        || !thread_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(ApiError::new(400, "会话 ID 无效"));
    }
    let objective = object
        .get("objective")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "目标内容不能为空或超过 16 KiB"))?;
    if objective.trim().is_empty() || objective.trim().len() > 16 * 1024 {
        return Err(ApiError::new(400, "目标内容不能为空或超过 16 KiB"));
    }
    let expected_objective = object
        .get("expectedObjective")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "目标编辑基线无效"))?;
    if expected_objective.trim().is_empty() || expected_objective.trim().len() > 16 * 1024 {
        return Err(ApiError::new(400, "目标编辑基线无效"));
    }
    if object
        .get("expectedCreatedAt")
        .and_then(Value::as_u64)
        .is_none_or(|value| value > 9_007_199_254_740_991)
    {
        return Err(ApiError::new(400, "目标编辑基线无效"));
    }
    if !matches!(
        object.get("expectedStatus").and_then(Value::as_str),
        Some("active" | "paused" | "blocked" | "budgetLimited" | "usageLimited")
    ) {
        return Err(ApiError::new(400, "目标编辑基线无效"));
    }
    if operation != "edit" && objective != expected_objective {
        return Err(ApiError::new(400, "目标控制操作不能修改目标内容"));
    }
    let expected_status = object.get("expectedStatus").and_then(Value::as_str);
    if operation == "pause" && expected_status != Some("active")
        || operation == "resume" && !matches!(expected_status, Some("paused" | "blocked"))
    {
        return Err(ApiError::new(400, "当前目标状态不支持此操作"));
    }
    Ok(())
}

pub(crate) fn validate_delete_thread_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .filter(|object| {
            object.contains_key("threadId")
                && (object.len() == 1
                    || object.len() == 2 && object.get("permanent") == Some(&Value::Bool(true)))
        })
        .ok_or_else(|| {
            ApiError::new(400, "永久删除参数只允许包含 threadId 和显式 permanent=true")
        })?;
    let thread_id = object
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "永久删除需要已创建完成的本机会话 ID"))?;
    if object.contains_key("permanent")
        && !claude::Claude::owns_id(thread_id)
        && !antigravity::Antigravity::owns_id(thread_id)
    {
        return Err(ApiError::new(400, "Codex 删除参数只允许包含 threadId"));
    }
    if !claude::Claude::owns_id(thread_id)
        && !antigravity::Antigravity::owns_id(thread_id)
        && (thread_id.len() != 36 || uuid::Uuid::parse_str(thread_id).is_err())
    {
        return Err(ApiError::new(400, "永久删除需要已创建完成的本机会话 ID"));
    }
    Ok(())
}

pub(crate) fn validate_input_images(payload: &Value) -> Result<(), ApiError> {
    validate_input_images_inner(payload, false)
}

pub(crate) fn validate_merged_input_images(payload: &Value) -> Result<(), ApiError> {
    validate_input_images_inner(payload, true)
}

pub(crate) fn validate_input_images_inner(
    payload: &Value,
    allow_local_path: bool,
) -> Result<(), ApiError> {
    let Some(images) = payload.get("images") else {
        return Ok(());
    };
    let images = images
        .as_array()
        .ok_or_else(|| ApiError::new(400, "图片附件参数无效"))?;
    if images.len() > MAX_INPUT_IMAGE_COUNT {
        return Err(ApiError::new(
            400,
            format!("每条消息最多添加 {MAX_INPUT_IMAGE_COUNT} 张图片"),
        ));
    }
    let mut total = 0usize;
    for image in images {
        let object = image
            .as_object()
            .ok_or_else(|| ApiError::new(400, "图片附件参数无效"))?;
        if object.contains_key("staged") {
            desktop_images::validate_ref(image)?;
            continue;
        }
        if allow_local_path && object.contains_key("localPath") {
            if image["localPath"].as_str().is_none_or(str::is_empty) {
                return Err(ApiError::new(400, "暂存图片路径无效"));
            }
            continue;
        }
        if object
            .keys()
            .any(|key| !matches!(key.as_str(), "name" | "mime" | "dataUrl" | "size"))
        {
            return Err(ApiError::new(400, "图片附件包含不支持的字段"));
        }
        let name = image["name"]
            .as_str()
            .ok_or_else(|| ApiError::new(400, "图片名称无效"))?;
        if name.is_empty()
            || name.len() > 255
            || name
                .chars()
                .any(|character| character.is_control() || character == '\u{7f}')
        {
            return Err(ApiError::new(400, "图片名称无效"));
        }
        let mime = image["mime"]
            .as_str()
            .ok_or_else(|| ApiError::new(400, "图片类型无效"))?;
        let source = image["dataUrl"]
            .as_str()
            .ok_or_else(|| ApiError::new(400, "图片内容无效"))?;
        let loaded = decode_data_image(source, MAX_INPUT_IMAGE_BYTES)?;
        if loaded.mime != mime {
            return Err(ApiError::new(400, "图片类型与实际内容不一致"));
        }
        if image["size"].as_u64() != Some(loaded.bytes.len() as u64) {
            return Err(ApiError::new(400, "图片大小与实际内容不一致"));
        }
        total = total.saturating_add(loaded.bytes.len());
        if total > MAX_INPUT_IMAGES_TOTAL_BYTES {
            return Err(ApiError::new(413, "图片总大小不能超过 12 MiB"));
        }
    }
    Ok(())
}

/// 用户拍板（OPT-003）：校验 `sendMode`（`"queue" | "steer"`）仅允许用于普通 `send`，
/// 且 `"steer"` 与 `queueOnly: true`、`goalMode: true` 严格互斥；旧客户端及定时消息到期不传该字段时默认按 `"queue"` 处理。
pub(crate) fn validate_send_mode_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let Some(raw) = payload.get("sendMode") else {
        return Ok(());
    };
    if raw.is_null() {
        return Ok(());
    }
    if action != "send" {
        return Err(ApiError::new(400, "仅普通发送操作支持指定 sendMode"));
    }
    let Some(mode) = raw.as_str() else {
        return Err(ApiError::new(400, "会话发送方式 sendMode 无效"));
    };
    if !matches!(mode, "queue" | "steer") {
        return Err(ApiError::new(
            400,
            "会话发送方式 sendMode 仅支持 queue 或 steer",
        ));
    }
    if mode == "steer" && (payload["queueOnly"] == true || payload["goalMode"] == true) {
        return Err(ApiError::new(400, "压缩排队或目标模式不支持直接引导发送"));
    }
    Ok(())
}

/// 用户要求（2026-12-10）：校验队列位置锚点 `queueInsertBeforeIds` 仅允许用于普通 `send`（非目标模式），
/// 为长度不超过 100 的非空消息 ID 字符串数组；缺省或为 `null` 时按队尾普通入队处理。
pub(crate) fn validate_queue_insert_anchor_payload(
    action: &str,
    payload: &Value,
) -> Result<(), ApiError> {
    let Some(raw) = payload.get("queueInsertBeforeIds") else {
        return Ok(());
    };
    if raw.is_null() {
        return Ok(());
    }
    if action != "send" || payload["goalMode"] == true {
        return Err(ApiError::new(400, "仅普通发送操作支持指定队列位置锚点"));
    }
    let Some(ids) = raw.as_array() else {
        return Err(ApiError::new(400, "队列位置锚点 queueInsertBeforeIds 无效"));
    };
    if ids.len() > crate::queue_input::MAX_QUEUE_INSERT_BEFORE_IDS {
        return Err(ApiError::new(400, "队列位置锚点数量超出上限"));
    }
    if ids.iter().any(|entry| {
        entry
            .as_str()
            .is_none_or(|id| id.is_empty() || id.len() > 128 || id.chars().any(char::is_control))
    }) {
        return Err(ApiError::new(400, "队列位置锚点包含无效消息标识"));
    }
    Ok(())
}

pub(crate) fn validate_queued_action_payload(
    action: &str,
    payload: &Value,
) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "队列消息参数无效"))?;
    let reading = action == "queue";
    let checking = action == "queueEdit";
    let confirming_send = action == "sendState";
    let reordering = action == "reorderQueued";
    let beginning = action == "beginQueuedEdit";
    let editing = action == "editQueued";
    let canceling = action == "cancelQueuedEdit";
    let dismissing = action == "dismissQueuedEdit";
    let session_editing = editing && object.contains_key("editId");
    if editing && !session_editing && object.contains_key("images") {
        return Err(ApiError::new(
            409,
            "旧版队列编辑不支持新增图片，请刷新后重试",
        ));
    }
    let fields: &[&str] = if confirming_send {
        &["threadId", "clientUserMessageId"]
    } else if checking {
        &["threadId", "editId"]
    } else if dismissing {
        &["threadId", "editId", "confirmed"]
    } else if reading {
        &["threadId"]
    } else if reordering {
        &["threadId", "messageIds", "expectedMessageIds"]
    } else if beginning {
        &[
            "threadId",
            "messageId",
            "originalText",
            "clientUserMessageId",
            "createdAt",
            "editId",
            "expectedImageSources",
        ]
    } else if session_editing {
        &[
            "threadId",
            "editId",
            "prompt",
            "retainedImageSources",
            "images",
            "files",
            "skills",
            "quotes",
            "composerDraft",
            "retainedFileSources",
        ]
    } else if editing {
        &[
            "threadId",
            "messageId",
            "prompt",
            "originalText",
            "clientUserMessageId",
            "createdAt",
        ]
    } else if canceling {
        &["threadId", "editId"]
    } else {
        &["threadId", "messageId"]
    };
    if object.keys().any(|key| !fields.contains(&key.as_str())) {
        return Err(ApiError::new(400, "队列消息包含不支持的字段"));
    }
    let id_fields: &[&str] = if confirming_send {
        &["threadId", "clientUserMessageId"]
    } else if checking || dismissing {
        &["threadId", "editId"]
    } else if reading {
        &["threadId"]
    } else if reordering {
        &["threadId"]
    } else if beginning {
        &["threadId", "messageId", "clientUserMessageId", "editId"]
    } else if session_editing || canceling {
        &["threadId", "editId"]
    } else if editing {
        &["threadId", "messageId", "clientUserMessageId"]
    } else {
        &["threadId", "messageId"]
    };
    for field in id_fields {
        let id = object
            .get(*field)
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::new(400, "队列消息身份无效"))?;
        if id.is_empty()
            || id.len() > 120
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err(ApiError::new(400, "队列消息身份无效"));
        }
    }
    if dismissing && object.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(ApiError::new(400, "请先核对队列和会话，再结束待确认编辑"));
    }
    if reordering {
        let message_ids = object
            .get("messageIds")
            .and_then(Value::as_array)
            .ok_or_else(|| ApiError::new(400, "队列排序参数无效"))?;
        let expected_message_ids = object
            .get("expectedMessageIds")
            .and_then(Value::as_array)
            .ok_or_else(|| ApiError::new(400, "队列排序参数无效"))?;
        if message_ids.is_empty() || message_ids.len() != expected_message_ids.len() {
            return Err(ApiError::new(400, "队列排序必须包含相同的消息"));
        }
        let validate_ids = |ids: &[Value]| -> Result<HashSet<String>, ApiError> {
            let mut seen = HashSet::with_capacity(ids.len());
            for value in ids {
                let id = value
                    .as_str()
                    .ok_or_else(|| ApiError::new(400, "队列消息身份无效"))?;
                if id.is_empty()
                    || id.len() > 120
                    || !id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                    || !seen.insert(id.to_string())
                {
                    return Err(ApiError::new(400, "队列消息身份无效"));
                }
            }
            Ok(seen)
        };
        let message_ids = validate_ids(message_ids)?;
        let expected_message_ids = validate_ids(expected_message_ids)?;
        if message_ids != expected_message_ids {
            return Err(ApiError::new(400, "队列排序必须包含相同的消息"));
        }
    }
    if beginning || editing && !session_editing {
        if object.get("createdAt").and_then(Value::as_u64).is_none()
            || object
                .get("originalText")
                .and_then(Value::as_str)
                .is_none_or(|text| text.len() > 128 * 1024)
        {
            return Err(ApiError::new(400, "队列消息编辑基线无效"));
        }
    }
    for field in ["expectedImageSources", "retainedImageSources"] {
        let Some(sources) = object.get(field) else {
            continue;
        };
        let sources = sources
            .as_array()
            .ok_or_else(|| ApiError::new(400, "队列图片 source 参数无效"))?;
        if sources.len() > MAX_INPUT_IMAGE_COUNT {
            return Err(ApiError::new(400, "队列图片 source 参数无效"));
        }
        let mut seen = HashSet::with_capacity(sources.len());
        for source in sources {
            let source = source
                .as_str()
                .ok_or_else(|| ApiError::new(400, "队列图片 source 参数无效"))?;
            if source.is_empty()
                || source.len() > 32_767
                || source
                    .chars()
                    .any(|character| character.is_control() || character == '\u{7f}')
                || !seen.insert(source)
            {
                return Err(ApiError::new(400, "队列图片 source 参数无效"));
            }
        }
    }
    if editing {
        let prompt = object
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::new(400, "消息不能为空或超过 128 KiB"))?;
        if prompt.len() > 128 * 1024 {
            return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
        }
        if session_editing {
            queue_input::validate_draft(payload)?;
            validate_input_images(payload)?;
            let retained_count = object
                .get("retainedImageSources")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let added_count = object
                .get("images")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            if retained_count + added_count > MAX_INPUT_IMAGE_COUNT {
                return Err(ApiError::new(
                    400,
                    format!("每条消息最多保留或新增 {MAX_INPUT_IMAGE_COUNT} 张图片"),
                ));
            }
            if prompt.trim().is_empty()
                && retained_count + added_count == 0
                && !payload["files"]
                    .as_array()
                    .is_some_and(|files| !files.is_empty())
                && !payload["retainedFileSources"]
                    .as_array()
                    .is_some_and(|files| !files.is_empty())
                && !quote_refs::has_quotes(payload)
            {
                return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
            }
        } else if prompt.trim().is_empty() {
            return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::notification_thread_id;
    use serde_json::json;

    #[test]
    fn notification_thread_id_accepts_ascii_alphanumeric_underscore_and_hyphen() {
        assert_eq!(notification_thread_id(&json!("a")), Some("a"));
        assert_eq!(
            notification_thread_id(&json!("thread_123-ABC")),
            Some("thread_123-ABC")
        );
        assert_eq!(notification_thread_id(&json!("_-09aZ")), Some("_-09aZ"));
    }

    #[test]
    fn notification_thread_id_enforces_length_bounds() {
        let max_len_id = "a".repeat(120);
        let over_len_id = "a".repeat(121);

        assert_eq!(
            notification_thread_id(&json!(max_len_id)),
            Some(max_len_id.as_str())
        );
        assert_eq!(notification_thread_id(&json!(over_len_id)), None);
        assert_eq!(notification_thread_id(&json!("")), None);
    }

    #[test]
    fn notification_thread_id_rejects_invalid_chars_and_non_string_values() {
        for invalid in [
            json!("thread/1"),
            json!("thread:1"),
            json!("thread 1"),
            json!("会话_1"),
            json!("thread.1"),
            json!("thread\n1"),
            json!(null),
            json!(true),
            json!(123),
            json!(["thread_1"]),
            json!({"id": "thread_1"}),
        ] {
            assert_eq!(notification_thread_id(&invalid), None, "input={invalid:?}");
        }
    }
}
