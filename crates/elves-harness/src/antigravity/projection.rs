//! Antigravity ACP 协议载荷与 Elves 会话模型的纯映射函数。

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::super::ApiError;

/// 归一化 `session/list` 或只读本地索引返回的 cwd：
/// - 仅在带 `file://`（不区分大小写）或 `/<drive>%3a` / `/<drive>:/` 等 URI 形态时做百分号解码，保证对已归一化路径幂等，不破坏目录名里的字面 `%20` 等片段；
/// - 兼容 `file://localhost/...`、Windows UNC `file://server/share/...` 以及 POSIX/WSL 路径；
/// - 拒绝包含 `\0` 的非法路径。
pub(crate) fn normalize_acp_cwd(raw: &str, is_wsl: bool) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return String::new();
    }
    let has_file_scheme =
        trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("file://");
    let has_encoded_drive = trimmed.len() >= 5
        && trimmed.as_bytes()[0] == b'/'
        && trimmed.as_bytes()[1].is_ascii_alphabetic()
        && trimmed.as_bytes()[2..5].eq_ignore_ascii_case(b"%3a");
    let has_slash_drive = trimmed.starts_with('/')
        && trimmed.len() >= 3
        && trimmed.as_bytes()[1].is_ascii_alphabetic()
        && trimmed.as_bytes()[2] == b':';

    if is_wsl {
        if !has_file_scheme {
            return trimmed.to_owned();
        }
        let after_scheme = &trimmed[7..];
        let path_part = if after_scheme.len() >= 10
            && after_scheme[..10].eq_ignore_ascii_case("localhost/")
        {
            &after_scheme[9..]
        } else {
            after_scheme
        };
        let decoded = percent_decode(path_part);
        return if decoded.contains('\0') {
            String::new()
        } else {
            decoded
        };
    }

    if has_file_scheme {
        let after_scheme = &trimmed[7..];
        let (unc_host, path_part) = if let Some(rest) = after_scheme.strip_prefix('/') {
            (None, rest)
        } else if after_scheme.len() >= 10
            && after_scheme[..10].eq_ignore_ascii_case("localhost/")
        {
            (None, &after_scheme[10..])
        } else if let Some((host, rest)) = after_scheme.split_once('/')
            && !host.is_empty()
        {
            (Some(host), rest)
        } else {
            (None, after_scheme)
        };
        let decoded_path = percent_decode(path_part);
        if decoded_path.contains('\0') {
            return String::new();
        }
        if let Some(host) = unc_host {
            let decoded_host = percent_decode(host);
            if decoded_host.is_empty() || decoded_host.contains('\0') {
                return String::new();
            }
            return format!("\\\\{}\\{}", decoded_host, decoded_path.replace('/', "\\"));
        }
        let win_candidate = if decoded_path.starts_with('/')
            && decoded_path.len() >= 3
            && decoded_path.as_bytes()[1].is_ascii_alphabetic()
            && decoded_path.as_bytes()[2] == b':'
        {
            &decoded_path[1..]
        } else {
            decoded_path.as_str()
        };
        if win_candidate.len() >= 2
            && win_candidate.as_bytes()[0].is_ascii_alphabetic()
            && win_candidate.as_bytes()[1] == b':'
        {
            let drive = (win_candidate.as_bytes()[0] as char).to_ascii_uppercase();
            let rest = win_candidate[1..].replace('/', "\\");
            return format!("{drive}{rest}");
        }
        return decoded_path;
    }

    let decoded = if has_encoded_drive || has_slash_drive {
        percent_decode(trimmed)
    } else {
        trimmed.to_owned()
    };
    if decoded.contains('\0') {
        return String::new();
    }
    let win_candidate = if decoded.starts_with('/')
        && decoded.len() >= 3
        && decoded.as_bytes()[1].is_ascii_alphabetic()
        && decoded.as_bytes()[2] == b':'
    {
        &decoded[1..]
    } else {
        decoded.as_str()
    };
    if win_candidate.len() >= 2
        && win_candidate.as_bytes()[0].is_ascii_alphabetic()
        && win_candidate.as_bytes()[1] == b':'
    {
        let drive = (win_candidate.as_bytes()[0] as char).to_ascii_uppercase();
        let rest = win_candidate[1..].replace('/', "\\");
        return format!("{drive}{rest}");
    }
    decoded
}

/// 归一化 ACP 工具载荷中的文件路径：
/// Windows 下的 `agy acp` 常返回 `/E:/code/...`、`/e%3A/code/...` 或 `file:///E:/code/...` 形式，
/// 需转为 `E:\code\...` 才能与 `rawInput.Path` 去重，并让前端正确剥离项目根目录显示相对路径；
/// POSIX / WSL 绝对路径（如 `/home/...`、`/tmp/...`）原样保留。
pub(crate) fn normalize_acp_file_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let has_uri_prefix = trimmed.starts_with("file://");
    let has_encoded_drive = trimmed.len() >= 5
        && trimmed.as_bytes()[0] == b'/'
        && trimmed.as_bytes()[1].is_ascii_alphabetic()
        && trimmed.as_bytes()[2..5].eq_ignore_ascii_case(b"%3a");
    let decoded = if has_uri_prefix || has_encoded_drive {
        percent_decode(trimmed)
    } else {
        trimmed.to_owned()
    };
    let stripped = if has_uri_prefix {
        decoded
            .strip_prefix("file:///")
            .or_else(|| decoded.strip_prefix("file://"))
            .unwrap_or(&decoded)
    } else {
        decoded.as_str()
    };
    let win_candidate = if stripped.starts_with('/')
        && stripped.len() >= 3
        && stripped.as_bytes()[1].is_ascii_alphabetic()
        && stripped.as_bytes()[2] == b':'
    {
        &stripped[1..]
    } else {
        stripped
    };
    if win_candidate.len() >= 2
        && win_candidate.as_bytes()[0].is_ascii_alphabetic()
        && win_candidate.as_bytes()[1] == b':'
    {
        let drive = (win_candidate.as_bytes()[0] as char).to_ascii_uppercase();
        let rest = win_candidate[1..].replace('/', "\\");
        return format!("{drive}{rest}");
    }
    stripped.to_owned()
}

pub(super) fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((h << 4) | l);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// 提取 ACP `_meta.antigravity.tier` 中的官方订阅等级信息。
pub(crate) fn extract_tier(value: &Value) -> Option<Value> {
    let tier = &value["_meta"]["antigravity"]["tier"];
    if !tier.is_object() {
        return None;
    }
    let name = tier["name"].as_str().map(str::trim).unwrap_or("");
    let id = tier["id"].as_str().map(str::trim).unwrap_or("");
    if name.is_empty() && id.is_empty() {
        return None;
    }
    Some(json!({
        "id": id,
        "name": if name.is_empty() { id } else { name },
        "upgradeUri": tier["upgradeUri"].as_str().unwrap_or("")
    }))
}

/// 判断 `agy acp` 版本是否支持运行中直接以 `session/prompt` 引导（1.5.0+）。
pub(crate) fn supports_prompt_steering(init: &Value) -> bool {
    let Some(version) = init["agentInfo"]["version"].as_str() else {
        return false;
    };
    let mut parts = version
        .trim()
        .split('.')
        .filter_map(|p| p.parse::<u64>().ok());
    let major = parts.next().unwrap_or(0);
    let minor = parts.next().unwrap_or(0);
    (major, minor) >= (1, 5)
}

/// 判断 `agy acp` 在 `initialize` 握手中是否宣告了标准 ACP `session/fork` 能力（`sessionCapabilities.fork`）。
/// 只依据官方协议宣告判断，不按版本号猜测，旧版 CLI 未宣告时自动关闭分支入口。
pub(crate) fn supports_session_fork(init: &Value) -> bool {
    let caps = &init["agentCapabilities"];
    let session_caps = caps
        .get("sessionCapabilities")
        .or_else(|| caps.get("session_capabilities"));
    session_caps
        .and_then(|value| value.get("fork"))
        .is_some_and(|value| value.is_object() || value == &Value::Bool(true))
}

/// 判断 `agy acp` 在 `initialize` 握手中是否宣告了 `_meta.antigravity.systemPrompt.append` 能力。
/// 侧边会话依赖此能力在每次 `session/fork`、`session/resume`、`session/load` 注入任务边界提示词，
/// 防止模型把父会话历史误认为当前主任务；未明确宣告时必须 fail-closed 关闭侧边入口。
pub(crate) fn supports_system_prompt_append(init: &Value) -> bool {
    let caps = &init["agentCapabilities"];
    caps.pointer("/_meta/antigravity/systemPrompt/append")
        .and_then(Value::as_bool)
        == Some(true)
}

/// 判断 `agy acp` 是否同时具备侧边会话所需的 `session/fork` 与 `systemPrompt.append` 两项官方能力。
pub(crate) fn supports_side_threads(init: &Value) -> bool {
    supports_session_fork(init) && supports_system_prompt_append(init)
}

/// 从 ACP `session/new` 或 `session/load` 的 `configOptions` 与 `models` 构造 Elves 模型目录。
pub(crate) fn normalize_models_from_setup(setup: &Value) -> Value {
    let config_options = setup["configOptions"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let model_opt = config_options.iter().find(|opt| {
        opt["id"] == "model" || opt["category"] == "model"
    });
    let thought_opt = config_options.iter().find(|opt| {
        opt["category"] == "thought_level" || opt["id"] == "thought_level"
    });
    let mode_opt = config_options.iter().find(|opt| {
        opt["category"] == "mode" || opt["id"] == "mode"
    });

    let global_efforts: Vec<String> = thought_opt
        .map(extract_select_option_values)
        .unwrap_or_default();
    let available_model_ids: Vec<String> = setup["models"]["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["modelId"].as_str().map(str::to_owned))
        .collect();

    let mut rows = Vec::new();
    let mut seen = std::collections::HashSet::new();

    if let Some(opt) = model_opt {
        for (value, name, description) in extract_select_options(opt) {
            if value.is_empty() || !seen.insert(value.clone()) {
                continue;
            }
            let efforts = infer_model_efforts(&value, &available_model_ids, &global_efforts);
            rows.push(json!({
                "id": value,
                "model": value,
                "displayName": if name.is_empty() { value.clone() } else { name },
                "description": description,
                "supportedReasoningEfforts": efforts.into_iter().map(|e| json!({"reasoningEffort": e})).collect::<Vec<_>>(),
            }));
        }
    } else if let Some(available) = setup["models"]["availableModels"].as_array() {
        for entry in available {
            let Some(value) = entry["modelId"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if !seen.insert(value.to_owned()) {
                continue;
            }
            let name = entry["name"].as_str().unwrap_or(value);
            rows.push(json!({
                "id": value,
                "model": value,
                "displayName": name,
                "description": entry["description"].clone(),
                "supportedReasoningEfforts": [],
            }));
        }
    }

    let default_model = model_opt
        .and_then(|opt| opt["currentValue"].as_str())
        .or_else(|| setup["models"]["currentModelId"].as_str())
        .or_else(|| rows.first().and_then(|r| r["model"].as_str()))
        .unwrap_or("")
        .to_owned();
    let default_effort = thought_opt
        .and_then(|opt| opt["currentValue"].as_str())
        .unwrap_or("")
        .to_owned();

    let mut permission_modes = Vec::new();
    if let Some(modes) = setup["modes"]["availableModes"].as_array() {
        for mode in modes {
            if let Some(id) = mode["id"]
                .as_str()
                .filter(|s| matches!(*s, "default" | "accept-edits" | "auto"))
            {
                permission_modes.push(id.to_owned());
            }
        }
    } else if let Some(opt) = mode_opt {
        permission_modes = extract_select_option_values(opt)
            .into_iter()
            .filter(|s| matches!(s.as_str(), "default" | "accept-edits" | "auto"))
            .collect();
    }
    if permission_modes.is_empty() {
        permission_modes = vec!["default".into(), "accept-edits".into(), "auto".into()];
    }
    // 用户要求去除计划模式、增加无限制模式（经官方 `agy acp --dangerously-skip-permissions` 实现）。
    permission_modes.push("bypassPermissions".into());

    json!({
        "ok": true,
        "backend": "antigravity",
        "data": rows,
        "catalogComplete": true,
        "defaultModel": default_model,
        "defaultReasoningEffort": default_effort,
        "permissionModes": permission_modes,
        // session/new 响应不含 availableCommands，原生 /goal 必须待 ACP available_commands_update 实测确认，此处默认 false。
        "nativeCapabilities": {
            "goal": false,
            "compact": true
        }
    })
}

fn extract_select_options(opt: &Value) -> Vec<(String, String, Value)> {
    let mut out = Vec::new();
    let Some(options) = opt["options"].as_array() else {
        return out;
    };
    for entry in options {
        if let Some(nested) = entry["options"].as_array() {
            for item in nested {
                if let Some(val) = item["value"].as_str() {
                    out.push((
                        val.trim().to_owned(),
                        item["name"].as_str().unwrap_or(val).trim().to_owned(),
                        item["description"].clone(),
                    ));
                }
            }
        } else if let Some(val) = entry["value"].as_str() {
            out.push((
                val.trim().to_owned(),
                entry["name"].as_str().unwrap_or(val).trim().to_owned(),
                entry["description"].clone(),
            ));
        }
    }
    out
}

fn extract_select_option_values(opt: &Value) -> Vec<String> {
    extract_select_options(opt)
        .into_iter()
        .map(|(v, _, _)| v)
        .filter(|v| !v.is_empty())
        .collect()
}

/// 根据 `models.availableModels` 中该模型家族实际存在的思考深度变体推导每个模型的支持等级；
/// 若 ACP 未提供平铺变体，则沿用当前会话返回的 `thought_level` 选项。
fn infer_model_efforts(
    model_id: &str,
    available_model_ids: &[String],
    global_efforts: &[String],
) -> Vec<String> {
    if available_model_ids.is_empty() {
        return global_efforts.to_vec();
    }
    let known_order = ["low", "medium", "high", "xhigh", "max"];
    let prefix = format!("{model_id}-");
    let mut matched = Vec::new();
    for level in known_order {
        let candidate = format!("{prefix}{level}");
        if available_model_ids.iter().any(|id| id == &candidate) {
            matched.push(level.to_owned());
        }
    }
    if !matched.is_empty() {
        return matched;
    }
    // 若模型 ID 本身已在 availableModels 中作为独立条目（无思考变体，如 orchestrator / gpt-oss），不虚构等级。
    if available_model_ids.iter().any(|id| id == model_id) {
        return Vec::new();
    }
    global_efforts.to_vec()
}

/// 快速校验 Antigravity 输入载荷（用于排队编辑与 `/rewind` 前置核验，避免提前执行耗时图片压缩）。
pub(crate) fn validate_prompt_inputs(
    payload: &Value,
    supports_image: bool,
) -> anyhow::Result<()> {
    let has_prompt = payload["prompt"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty());
    let images = payload["images"].as_array();
    let has_images = images.is_some_and(|items| !items.is_empty());
    if !has_prompt && !has_images {
        return Err(ApiError::new(400, "请输入消息或添加图片").into());
    }
    for image in images.into_iter().flatten() {
        if !supports_image {
            return Err(ApiError::new(400, "当前 Antigravity ACP 实例未宣告图片输入能力").into());
        }
        crate::image_adapter::validate_entry_readable(
            image,
            crate::image_adapter::ImageTarget::Antigravity,
        )?;
    }
    Ok(())
}

/// 将 Elves 发送载荷转换为 ACP `session/prompt` 的 `ContentBlock[]`。
/// 支持统一暂存原图（localPath）与内联图片，超 10 MiB 或 GIF 格式自动无感压缩/转码，不改磁盘原图。
pub(crate) fn build_prompt_blocks(
    payload: &Value,
    supports_image: bool,
) -> anyhow::Result<Vec<Value>> {
    let mut blocks = Vec::new();
    if let Some(prompt) = payload["prompt"].as_str().filter(|s| !s.trim().is_empty()) {
        blocks.push(json!({ "type": "text", "text": prompt }));
    }
    let images: Vec<_> = payload["images"].as_array().into_iter().flatten().collect();
    let budget = crate::image_adapter::per_image_budget(
        crate::image_adapter::ImageTarget::Antigravity,
        images.len(),
    );
    for image in images {
        if !supports_image {
            return Err(ApiError::new(400, "当前 Antigravity ACP 实例未宣告图片输入能力").into());
        }
        let adapted = crate::image_adapter::adapt_image_entry(
            image,
            crate::image_adapter::ImageTarget::Antigravity,
            budget,
        )?;
        blocks.push(json!({
            "type": "image",
            "data": adapted.base64_data(),
            "mimeType": adapted.mime,
        }));
    }
    if blocks.is_empty() {
        return Err(ApiError::new(400, "请输入消息或添加图片").into());
    }
    Ok(blocks)
}

pub(crate) async fn build_prompt_blocks_async(
    payload: &Value,
    supports_image: bool,
) -> anyhow::Result<Vec<Value>> {
    let payload = payload.clone();
    tokio::task::spawn_blocking(move || build_prompt_blocks(&payload, supports_image))
        .await
        .map_err(|_| ApiError::new(503, "适配 Antigravity 图片任务已中断"))?
}

/// `apply_session_update` 产生的副作用，用于推送 Elves SSE 事件与更新会话元数据。
#[derive(Default)]
pub(crate) struct UpdateEffect {
    pub changed_items: Vec<Value>,
    /// 本帧切入新文本或工具时顺带收尾的前序 `inProgress` 文本项（`agentMessage`/`reasoning`），
    /// 须同步通过 `item/updated` 下发前端，避免中间思考卡片持续转圈直到整轮结束重载。
    pub closed_items: Vec<Value>,
    pub plan_changed: Option<Vec<Value>>,
    pub token_usage: Option<Value>,
    pub title_updated: Option<String>,
    pub config_options_updated: Option<Value>,
    pub mode_updated: Option<String>,
    pub first_token_at_ms: Option<u64>,
    pub related_threads_changed: bool,
}

/// 将单条 ACP `session/update` 通知投影到当前 Elves `turn` 中。
pub(crate) fn apply_session_update(
    turn: &mut Value,
    update: &Value,
    now_ms: u64,
) -> UpdateEffect {
    let mut effect = UpdateEffect::default();
    let kind = update["sessionUpdate"].as_str().unwrap_or("");
    match kind {
        "agent_message_chunk" | "agent_message" => {
            let text = extract_content_text(&update["content"]);
            if text.is_empty() {
                return effect;
            }
            if let Some(error_message) = extract_acp_error_chunk(&text) {
                // 用户要求所有报错均须独立成行并以独立红色报错行展示，不得拼入上一条助手回复末尾：
                // 官方 `agy acp`（sendStepUpdatesForGen）会将错误步骤格式化为 `\n⚠ %s\n` 经正文流下发，
                // 此处先收尾前序进行中正文/思考项，再拆分为独立 error 项（不计入生成速率，回放帧不伪造时间）。
                let skip_timestamps = turn["_agyReplayedWithoutTimestamps"] == true;
                let items = ensure_items_array(turn);
                let end = timeline_end(items);
                effect.closed_items.extend(close_in_progress_text_items(&mut items[..end]));
                let mut item = json!({
                    "id": next_projected_item_id(items, "agy-error-"),
                    "type": "error",
                    "source": "antigravity",
                    "message": error_message,
                    "nativeMessage": error_message,
                });
                if !skip_timestamps && now_ms > 0 {
                    item["recordedAtMs"] = json!(now_ms);
                }
                items.insert(end, item.clone());
                effect.changed_items.push(item);
                return effect;
            }
            if kind == "agent_message_chunk" {
                crate::generation_metrics::update_turn(turn, |timing| timing.token(now_ms));
            }
            if turn["firstTokenAtMs"].is_null() {
                turn["firstTokenAtMs"] = json!(now_ms);
                effect.first_token_at_ms = Some(now_ms);
            }
            let items = ensure_items_array(turn);
            let end = timeline_end(items);
            let append_existing = end > 0
                && items[end - 1]["type"] == "agentMessage"
                && items[end - 1]["status"] == "inProgress";
            if append_existing {
                let last = &mut items[end - 1];
                let mut current = last["text"].as_str().unwrap_or("").to_owned();
                current.push_str(&text);
                last["text"] = json!(current);
                effect.changed_items.push(last.clone());
            } else {
                effect.closed_items.extend(close_in_progress_text_items(&mut items[..end]));
                let item_id = next_projected_item_id(items, "agy-msg-");
                let item = json!({
                    "id": item_id,
                    "type": "agentMessage",
                    "text": text,
                    "status": "inProgress",
                    "startedAtMs": now_ms,
                });
                items.insert(end, item.clone());
                effect.changed_items.push(item);
            }
        }
        "agent_thought_chunk" | "agent_thought" => {
            let text = extract_content_text(&update["content"]);
            if text.is_empty() {
                return effect;
            }
            if kind == "agent_thought_chunk" {
                crate::generation_metrics::update_turn(turn, |timing| timing.token(now_ms));
            }
            if turn["firstTokenAtMs"].is_null() {
                turn["firstTokenAtMs"] = json!(now_ms);
                effect.first_token_at_ms = Some(now_ms);
            }
            let items = ensure_items_array(turn);
            let end = timeline_end(items);
            let append_existing = end > 0
                && items[end - 1]["type"] == "reasoning"
                && items[end - 1]["status"] == "inProgress";
            if append_existing {
                let last = &mut items[end - 1];
                let mut current = last["content"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                current.push_str(&text);
                last["content"] = json!([current]);
                effect.changed_items.push(last.clone());
            } else {
                effect.closed_items.extend(close_in_progress_text_items(&mut items[..end]));
                let item_id = next_projected_item_id(items, "agy-thought-");
                let item = json!({
                    "id": item_id,
                    "type": "reasoning",
                    "summary": [],
                    "content": [text],
                    "status": "inProgress",
                    "startedAtMs": now_ms,
                });
                items.insert(end, item.clone());
                effect.changed_items.push(item);
            }
        }
        "tool_call" | "tool_call_update" => {
            let Some(tool_call_id) = update["toolCallId"].as_str().filter(|s| !s.is_empty()) else {
                return effect;
            };
            // 只用新工具调用切开输出区间；后台工具迟到的完成更新不能截断正在生成的新回复。
            // 用户要求按每步真实模型吐字时间算速度：非终态新 tool_call 到达时刻代表模型刚吐完工具参数、工具尚未执行，
            // 若本步已有首个流式分片则先将尾边界推进到 now_ms 再封口；直接终态的 tool_call_update 只封口不延长，绝不混入工具执行耗时。
            if !turn["items"].as_array().into_iter().flatten().any(|item| item["id"] == format!("agy-tool-{tool_call_id}")) {
                let terminal = matches!(
                    update["status"].as_str(),
                    Some("completed" | "failed" | "cancelled" | "canceled" | "declined" | "denied")
                );
                if kind == "tool_call" && !terminal && now_ms > 0 {
                    crate::generation_metrics::update_turn(turn, |timing| timing.end_at_tool_dispatch(now_ms));
                } else {
                    crate::generation_metrics::update_turn(turn, |timing| timing.boundary());
                }
            }
            let items = ensure_items_array(turn);
            let end = timeline_end(items);
            effect.closed_items.extend(close_in_progress_text_items(&mut items[..end]));
            let item_id = format!("agy-tool-{tool_call_id}");
            let existing_idx = items.iter().position(|item| item["id"] == item_id);
            let existing = existing_idx.and_then(|idx| items.get(idx)).cloned();
            let prev_subagent_id = existing
                .as_ref()
                .and_then(|item| item["_agySubagentNativeId"].as_str())
                .map(str::to_owned);
            let prev_tool_status = existing
                .as_ref()
                .and_then(|item| item["status"].as_str())
                .map(str::to_owned);
            let prev_has_question_answers = existing
                .as_ref()
                .and_then(|item| item.get("questionAnswers"))
                .is_some_and(Value::is_array);
            let mut projected = project_tool_call(&item_id, existing.as_ref(), update, now_ms);
            let mut replaced_fallback_in_place = false;
            if !prev_has_question_answers
                && projected["type"] == "dynamicToolCall"
                && projected["tool"] == "ask_question"
                && projected["status"] == "completed"
            {
                // 若提交答复时曾插入过临时兜底项（agy-question-reply-*），原生 ask_question 完成到达后
                // 仅按严格题干序列精准匹配并替换对应单条兜底项；绝不按题数盲删，避免误删同轮更早的其它问答。
                if projected["questionAnswers"].is_array() {
                    if let Some(fallback_idx) = find_matching_agy_question_fallback(items, &projected) {
                        if existing_idx.is_none() {
                            items[fallback_idx] = projected.clone();
                            replaced_fallback_in_place = true;
                        } else {
                            items.remove(fallback_idx);
                        }
                    }
                } else if existing_idx.is_none() {
                    // 原生完成更新缺失或不可解析 rawOutput 时，按 arguments.questions 精准匹配并继承已确认答复，
                    // 原位替换兜底项，避免同时残留空工具卡与兜底气泡。
                    let arg_titles = extract_question_titles_from_args(&projected["arguments"]);
                    if let Some(fallback_idx) =
                        find_matching_agy_question_fallback_by_titles(items, &arg_titles)
                    {
                        if let Some(prev_answers) = items[fallback_idx]
                            .get("questionAnswers")
                            .filter(|val| val.is_array())
                            .cloned()
                        {
                            projected["questionAnswers"] = prev_answers;
                            items[fallback_idx] = projected.clone();
                            replaced_fallback_in_place = true;
                        }
                    }
                }
            }
            if !replaced_fallback_in_place {
                if let Some(idx) = items.iter().position(|item| item["id"] == item_id) {
                    items[idx] = projected.clone();
                } else {
                    let insert_at = timeline_end(items);
                    items.insert(insert_at, projected.clone());
                }
            }
            if projected["type"] == "collabAgentToolCall"
                && projected["_agySubagentNativeId"].is_string()
                && projected["_agySubagentNativeId"].as_str() != prev_subagent_id.as_deref()
            {
                effect.related_threads_changed = true;
            }
            if projected["type"] == "dynamicToolCall"
                && ((matches!(
                    projected["tool"].as_str(),
                    Some("manage_subagents" | "send_message")
                ) && projected["status"] == "completed")
                    || (projected["tool"].as_str() == Some("run_workflow")
                        && projected["status"].as_str() != prev_tool_status.as_deref()))
            {
                effect.related_threads_changed = true;
            }
            // agy acp 通过 `update_steps` 工具调用更新步骤清单而不单独发 `sessionUpdate: "plan"`；
            // 从未失败的 `update_steps` 同步更新 `turn["plan"]`，保持任务清单实时可见且与历史恢复一致。
            if projected["type"] == "dynamicToolCall"
                && projected["tool"] == "update_steps"
                && projected["status"] != "failed"
                && let Some(steps) = projected["arguments"]["steps"].as_array()
            {
                let plan = normalize_plan_entries(steps);
                turn["plan"] = json!(plan);
                effect.plan_changed = Some(plan);
            }
            effect.changed_items.push(projected);
        }
        "plan" | "plan_update" => {
            if let Some(entries) = update["entries"].as_array() {
                let plan = normalize_plan_entries(entries);
                turn["plan"] = json!(plan);
                effect.plan_changed = Some(plan);
            }
        }
        "usage_update" => {
            // ACP usage_update 常仅携带 {used, size} 标志前序模型步骤刚结算；
            // 同步切开输出区间使该步生成耗时落入 completed_ms，避免随后长工具或后台任务等待时未封口。
            if update["inputTokens"].is_u64()
                || update["outputTokens"].is_u64()
                || update["used"].is_u64()
            {
                crate::generation_metrics::update_turn(turn, |timing| timing.boundary());
            }
            if let Some(usage) = normalize_usage_update(update) {
                effect.token_usage = Some(usage);
            }
        }
        "session_info_update" => {
            if let Some(title) = update["title"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                effect.title_updated = Some(title.to_owned());
            }
        }
        "config_option_update" => {
            if update["configOptions"].is_array() {
                effect.config_options_updated = Some(update["configOptions"].clone());
            }
        }
        "current_mode_update" => {
            if let Some(mode_id) = update["currentModeId"]
                .as_str()
                .or_else(|| update["modeId"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                effect.mode_updated = Some(mode_id.to_owned());
            }
        }
        _ => {}
    }
    effect
}

/// 停止后短冷却窗内的残余帧投影：
/// 连续流式文本/思考分片直接追加到同类型末项并维持 `completed`，避免逐分片裂变成大量碎片气泡且不遗留 `inProgress`；
/// 独立 ACP 错误帧与工具更新沿用常规投影。
pub(crate) fn apply_session_update_in_cooldown(
    turn: &mut Value,
    update: &Value,
    now_ms: u64,
) -> UpdateEffect {
    let mut effect = UpdateEffect::default();
    let kind = update["sessionUpdate"].as_str().unwrap_or("");
    match kind {
        "agent_message_chunk" | "agent_message" => {
            let text = extract_content_text(&update["content"]);
            if text.is_empty() {
                return effect;
            }
            if extract_acp_error_chunk(&text).is_some() {
                return apply_session_update(turn, update, now_ms);
            }
            let items = ensure_items_array(turn);
            if items.last().is_some_and(|item| item["type"] == "agentMessage") {
                let last = items.last_mut().unwrap();
                let mut current = last["text"].as_str().unwrap_or("").to_owned();
                current.push_str(&text);
                last["text"] = json!(current);
                last["status"] = json!("completed");
                if last["sentAtMs"].is_null() {
                    let ts = last["startedAtMs"].as_u64().filter(|&v| v > 0).unwrap_or(now_ms);
                    if ts > 0 {
                        last["sentAtMs"] = json!(ts);
                    }
                }
                effect.changed_items.push(last.clone());
            } else {
                effect.closed_items.extend(close_in_progress_text_items(items));
                let item_id = format!("agy-msg-{}", items.len() + 1);
                let mut item = json!({
                    "id": item_id,
                    "type": "agentMessage",
                    "text": text,
                    "status": "completed",
                    "startedAtMs": now_ms,
                });
                if now_ms > 0 {
                    item["sentAtMs"] = json!(now_ms);
                }
                items.push(item.clone());
                effect.changed_items.push(item);
            }
            effect
        }
        "agent_thought_chunk" | "agent_thought" => {
            let text = extract_content_text(&update["content"]);
            if text.is_empty() {
                return effect;
            }
            let items = ensure_items_array(turn);
            if items.last().is_some_and(|item| item["type"] == "reasoning") {
                let last = items.last_mut().unwrap();
                let mut current = last["content"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                current.push_str(&text);
                last["content"] = json!([current]);
                last["status"] = json!("completed");
                effect.changed_items.push(last.clone());
            } else {
                effect.closed_items.extend(close_in_progress_text_items(items));
                let item_id = format!("agy-thought-{}", items.len() + 1);
                let item = json!({
                    "id": item_id,
                    "type": "reasoning",
                    "summary": [],
                    "content": [text],
                    "status": "completed",
                    "startedAtMs": now_ms,
                });
                items.push(item.clone());
                effect.changed_items.push(item);
            }
            effect
        }
        _ => apply_session_update(turn, update, now_ms),
    }
}

fn extract_acp_error_chunk(text: &str) -> Option<&str> {
    // 严格匹配官方 `agy acp` `(*Server).sendStepUpdatesForGen` 的 `fmt.Sprintf("\n⚠ %s\n", msg)` 包装，
    // 保留错误正文内部的原始空白与换行，避免误拆普通回复中夹带的 `⚠`。
    let body = text.strip_prefix("\n⚠ ")?.strip_suffix('\n')?;
    (!body.trim().is_empty()).then_some(body)
}

fn ensure_items_array(turn: &mut Value) -> &mut Vec<Value> {
    if !turn["items"].is_array() {
        turn["items"] = json!([]);
    }
    turn["items"].as_array_mut().unwrap()
}

/// 返回当前轮次正式时间线的尾部索引（跳过末尾尚未被原生消费落盘的 `pendingSteering: true` 引导条目）。
/// 用户要求（2026-12-07）：Antigravity 运行中引导采用双层状态模型、不强杀当前慢步骤，1:1 对齐 Antigravity App 外发版；
/// 慢步骤未结束前，旧步骤后续流式产出的思考、工具、正文与错误必须插在待生效引导之前，待原生消费落盘后再原地转正。
pub(crate) fn timeline_end(items: &[Value]) -> usize {
    let mut end = items.len();
    while end > 0 && items[end - 1]["pendingSteering"] == true {
        end -= 1;
    }
    end
}

fn next_projected_item_id(items: &[Value], prefix: &str) -> String {
    let mut seq = items.len() + 1;
    loop {
        let candidate = format!("{prefix}{seq}");
        if !items.iter().any(|item| item["id"] == candidate) {
            return candidate;
        }
        seq += 1;
    }
}

pub(crate) fn close_in_progress_text_items(items: &mut [Value]) -> Vec<Value> {
    let mut closed = Vec::new();
    for item in items.iter_mut() {
        if matches!(item["type"].as_str(), Some("agentMessage" | "reasoning"))
            && item["status"] == "inProgress"
        {
            item["status"] = json!("completed");
            // 用户要求 Antigravity 助手回复与 Codex/Claude 一致展示真实时间：
            // 流式期间不提前写 sentAtMs，仅在正文结束并转为终态时按已观测的 startedAtMs 落位。
            if item["type"] == "agentMessage"
                && item["sentAtMs"].is_null()
                && let Some(started) = item["startedAtMs"].as_u64().filter(|&v| v > 0)
            {
                item["sentAtMs"] = json!(started);
            }
            closed.push(item.clone());
        }
    }
    closed
}

pub(crate) fn finalize_turn_items(turn: &mut Value, failed: bool, interrupted: bool, now_ms: u64) {
    crate::generation_metrics::update_turn(turn, |timing| timing.finish());
    let skip_timestamps = turn["_agyReplayedWithoutTimestamps"] == true;
    let terminal = if interrupted {
        "interrupted"
    } else if failed {
        "failed"
    } else {
        "completed"
    };
    if let Some(items) = turn["items"].as_array_mut() {
        for item in items.iter_mut() {
            // 轮次收尾（完成/失败/中断）时统一清除尚未由转录观察器提前晋升的 pendingSteering 标记，
            // 确保非活跃历史轮次中所有已确认引导均按正式用户消息展示。
            if item["pendingSteering"] == true
                && let Some(obj) = item.as_object_mut()
            {
                obj.remove("pendingSteering");
            }
            // 已拿到原生子智能体 ID 或工具调用已受理完成（待异步回填原生 ID）的 collabAgentToolCall
            // 生命周期独立于父轮结束/失败/中断，不能在父轮收尾时误覆写其状态（真实终态由子转录核对同步）；
            // 尚未建成的调用仍照常收尾。
            if item["type"] == "collabAgentToolCall"
                && (item["_agySubagentNativeId"].is_string()
                    || item["agentThreadId"].is_string()
                    || item["_agySpawnAccepted"] == true)
            {
                continue;
            }
            if item["status"] == "inProgress" || item["status"] == "pending" {
                item["status"] = json!(terminal);
                if item["completedAtMs"].is_null() {
                    item["completedAtMs"] = json!(now_ms);
                }
                // 与 Codex/Claude 对齐：助手回复仅在退出流式态进入终态时落位 sentAtMs，
                // 优先采用回复开始时刻 startedAtMs，缺失时才回退至本轮原生收尾时刻 now_ms；
                // 无原生时间戳的 ACP session/load 回放轮次严禁把回放时刻写入 sentAtMs。
                if !skip_timestamps
                    && item["type"] == "agentMessage"
                    && item["delivery"] != "async"
                    && item["sentAtMs"].is_null()
                {
                    let observed = item["startedAtMs"]
                        .as_u64()
                        .filter(|&v| v > 0)
                        .unwrap_or(now_ms);
                    if observed > 0 {
                        item["sentAtMs"] = json!(observed);
                    }
                }
            }
        }
    }
}

pub(super) fn extract_content_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_owned();
    }
    if let Some(text) = content["text"].as_str() {
        return text.to_owned();
    }
    if let Some(arr) = content.as_array() {
        let mut combined = String::new();
        for entry in arr {
            if let Some(text) = entry["text"].as_str() {
                combined.push_str(text);
            } else if let Some(text) = entry["content"]["text"].as_str() {
                combined.push_str(text);
            }
        }
        return combined;
    }
    String::new()
}

fn normalize_tool_status(raw: Option<&str>, fallback: &str) -> &'static str {
    match raw {
        Some("pending") => "inProgress",
        Some("in_progress" | "inProgress") => "inProgress",
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled" | "canceled") => "interrupted",
        _ => match fallback {
            "completed" => "completed",
            "failed" => "failed",
            "interrupted" => "interrupted",
            _ => "inProgress",
        },
    }
}

/// 归一化 ACP `plan` / `plan_update` 及 `update_steps` 工具传入的步骤清单条目。
pub(crate) fn normalize_plan_entries(entries: &[Value]) -> Vec<Value> {
    entries
        .iter()
        .filter_map(|entry| {
            let step = entry["content"]
                .as_str()
                .or_else(|| entry["step"].as_str())
                .or_else(|| entry["title"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let status = match entry["status"].as_str().unwrap_or("pending") {
                "completed" | "done" => "completed",
                "in_progress" | "inProgress" => "inProgress",
                "cancelled" | "canceled" | "skipped" => "cancelled",
                "failed" => "failed",
                _ => "pending",
            };
            Some(json!({ "step": step, "status": status }))
        })
        .collect()
}

fn is_valid_tool_identifier(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | ':'))
}

/// 解析 ACP 工具调用的规范原生工具名：
/// `agy acp` 通常不传 `name` 字段，而是发 `"Run update_steps"` / `"File /E:/..."` 形式的 `title`，
/// 需要还原为裸原生工具名才能命中前端 `antigravityToolPresentation` 与 MCP/网页搜索专用条目。
fn resolve_acp_tool_name(
    update: &Value,
    existing: Option<&Value>,
    kind: &str,
    title: &str,
    raw_input: &Value,
) -> String {
    if let Some(name) = update["name"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return name.to_owned();
    }
    if let Some(rest) = title.strip_prefix("Run ").map(str::trim)
        && is_valid_tool_identifier(rest)
    {
        return rest.to_owned();
    }
    if kind == "read"
        && (raw_input["Path"].is_string()
            || raw_input["AbsolutePath"].is_string()
            || raw_input["File"].is_string()
            || raw_input["path"].is_string()
            || title.starts_with("File "))
    {
        return "read_file".to_owned();
    }
    if kind == "search" {
        if raw_input["SearchPath"].is_string() && raw_input["Query"].is_string() {
            return "grep_search".to_owned();
        }
        if raw_input["SearchDirectory"].is_string() && raw_input["Pattern"].is_string() {
            return "find_by_name".to_owned();
        }
        if raw_input["DirectoryPath"].is_string() {
            return "list_dir".to_owned();
        }
        if raw_input["query"].is_string() || title.ends_with(" on Web") {
            return "search_web".to_owned();
        }
    }
    if kind == "fetch" && raw_input["Url"].is_string() {
        return "read_url_content".to_owned();
    }
    if kind == "edit" {
        if (raw_input["Target"].is_string() && raw_input["Replacement"].is_string())
            || raw_input["Edits"].is_array()
            || raw_input["edits"].is_array()
        {
            return "edit_file".to_owned();
        }
        if raw_input["TargetContent"].is_string() && raw_input["ReplacementContent"].is_string() {
            return "replace_file_content".to_owned();
        }
        if raw_input["ReplacementChunks"].is_array() {
            return "multi_replace_file_content".to_owned();
        }
        if raw_input["Content"].is_string() || raw_input["CodeContent"].is_string() {
            return "write_file".to_owned();
        }
    }
    if let Some(prev) = existing
        .and_then(|item| item["tool"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return prev.to_owned();
    }
    title.to_owned()
}

fn split_mcp_tool_name(name: &str) -> Option<(String, String)> {
    let stripped = name
        .strip_prefix("mcp__")
        .or_else(|| name.strip_prefix("mcp_"))?;
    if stripped.is_empty() {
        return None;
    }
    let (server, tool) = stripped
        .split_once("__")
        .or_else(|| stripped.split_once('_'))
        .unwrap_or(("mcp", stripped));
    if server.is_empty() || tool.is_empty() {
        return None;
    }
    Some((server.to_owned(), tool.to_owned()))
}

fn extract_web_search_query(raw_input: &Value, title: &str, existing: Option<&Value>) -> String {
    if let Some(q) = raw_input["query"]
        .as_str()
        .or_else(|| raw_input["Query"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return q.to_owned();
    }
    if let Some(q) = existing
        .and_then(|e| e["query"].as_str().or_else(|| e["action"]["query"].as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return q.to_owned();
    }
    let stripped = title.strip_suffix(" on Web").unwrap_or(title).trim();
    serde_json::from_str::<String>(stripped)
        .unwrap_or_else(|_| stripped.trim_matches('"').to_owned())
}

fn project_tool_call(
    item_id: &str,
    existing: Option<&Value>,
    update: &Value,
    now_ms: u64,
) -> Value {
    let kind = update["kind"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| existing.and_then(|e| e["_acpKind"].as_str()).filter(|s| !s.is_empty()))
        .unwrap_or("other");
    let title = update["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| existing.and_then(|e| e["_acpTitle"].as_str()).filter(|s| !s.is_empty()))
        .unwrap_or("工具调用");
    let status = normalize_tool_status(
        update["status"].as_str(),
        existing
            .and_then(|e| e["status"].as_str())
            .unwrap_or("inProgress"),
    );
    let raw_input = if !update["rawInput"].is_null() {
        update["rawInput"].clone()
    } else {
        existing
            .and_then(|e| e.get("_acpRawInput").cloned())
            .unwrap_or(Value::Null)
    };
    let raw_output = if !update["rawOutput"].is_null() {
        update["rawOutput"].clone()
    } else {
        existing
            .and_then(|e| e.get("_acpRawOutput").cloned())
            .unwrap_or(Value::Null)
    };
    let tool_name = resolve_acp_tool_name(update, existing, kind, title, &raw_input);
    let started_at = existing
        .and_then(|e| e["startedAtMs"].as_u64())
        .unwrap_or(now_ms);
    let completed_at = if matches!(status, "completed" | "failed" | "interrupted") {
        Some(
            existing
                .and_then(|e| e["completedAtMs"].as_u64())
                .unwrap_or(now_ms),
        )
    } else {
        None
    };

    let content_text = extract_tool_content_text(&update["content"]);
    // 用户要求读取附件与 Codex 一致：locations 仅表示工具访问的位置，不是修改证据。
    // 只有 edit 工具可用 rawInput / locations 补齐缺失 diff；明确 read/search 即使返回差异预览也不表示修改文件。
    let (diff_changes, diff_from_content) = if matches!(kind, "read" | "search") {
        (Vec::new(), false)
    } else {
        extract_tool_diffs(
            &update["content"],
            if kind == "edit" { &update["locations"] } else { &Value::Null },
            if kind == "edit" { &raw_input } else { &Value::Null },
            &tool_name,
        )
    };

    if kind == "execute" {
        let command = raw_input["CommandLine"]
            .as_str()
            .or_else(|| raw_input["command_line"].as_str())
            .or_else(|| raw_input["commandLine"].as_str())
            .or_else(|| raw_input["command"].as_str())
            .or_else(|| existing.and_then(|e| e["command"].as_str()))
            .unwrap_or(title);
        let cwd = raw_input["Cwd"]
            .as_str()
            .or_else(|| raw_input["WorkingDirectory"].as_str())
            .or_else(|| raw_input["cwd"].as_str())
            .or_else(|| existing.and_then(|e| e["cwd"].as_str()))
            .unwrap_or("");
        let output = extract_command_output(&raw_output, &content_text, existing);
        let exit_code = raw_output["exitCode"]
            .as_i64()
            .or_else(|| raw_output["exit_code"].as_i64())
            .or_else(|| existing.and_then(|e| e["exitCode"].as_i64()));
        let mut item = json!({
            "id": item_id,
            "type": "commandExecution",
            "command": command,
            "cwd": cwd,
            "aggregatedOutput": output,
            "status": status,
            "startedAtMs": started_at,
            "_acpKind": kind,
            "_acpTitle": title,
            "_acpRawInput": raw_input,
            "_acpRawOutput": raw_output,
        });
        if let Some(code) = exit_code {
            item["exitCode"] = json!(code);
        }
        if let Some(at) = completed_at {
            item["completedAtMs"] = json!(at);
        }
        return item;
    }

    if tool_name == "search_web" {
        let query = extract_web_search_query(&raw_input, title, existing);
        let content_items = extract_tool_content_items(&update["content"], &raw_output, existing);
        let mut item = json!({
            "id": item_id,
            "type": "webSearch",
            "source": "antigravity",
            "query": query,
            "action": { "type": "search", "query": query },
            "status": status,
            "contentItems": content_items,
            "startedAtMs": started_at,
            "_acpKind": kind,
            "_acpTitle": title,
            "_acpRawInput": raw_input,
            "_acpRawOutput": raw_output,
        });
        if let Some(at) = completed_at {
            item["completedAtMs"] = json!(at);
        }
        return item;
    }

    // 编辑类调用失败或中断时未实际落盘：对齐 Claude 投影，降级为通用工具卡片保留原生报错原文，不混入已编辑文件。
    let edit_terminal_error = (kind == "edit" || !diff_changes.is_empty())
        && matches!(status, "failed" | "interrupted");
    if (kind == "edit" || !diff_changes.is_empty()) && !edit_terminal_error {
        let existing_changes = existing
            .and_then(|e| e["changes"].as_array().cloned())
            .unwrap_or_default();
        let existing_has_diff = changes_have_diff(&existing_changes);
        let incoming_has_diff = changes_have_diff(&diff_changes);
        // 避免后续仅带 locations 的完成更新覆盖先前已提取的真实 diff；
        // 来自 ACP content[].diff 的整文件精确差异优先于先前的 rawInput 局部差异。
        let existing_from_content = existing_changes_from_content(existing);
        let (changes, from_content) = if diff_changes.is_empty() {
            (existing_changes, existing_from_content)
        } else if !existing_has_diff
            || (incoming_has_diff && (diff_from_content || !existing_from_content))
        {
            (diff_changes, diff_from_content)
        } else {
            (existing_changes, existing_from_content)
        };
        let mut item = json!({
            "id": item_id,
            "type": "fileChange",
            "changes": changes,
            "status": status,
            "startedAtMs": started_at,
            "_acpKind": kind,
            "_acpTitle": title,
            "_acpRawInput": raw_input,
            "_acpRawOutput": raw_output,
        });
        if from_content {
            item["_acpDiffFromContent"] = json!(true);
        }
        if let Some(at) = completed_at {
            item["completedAtMs"] = json!(at);
        }
        return item;
    }

    let mut arguments = if let Some(obj) = raw_input.as_object() {
        Value::Object(obj.clone())
    } else {
        json!({})
    };
    if arguments["title"].is_null() {
        arguments["title"] = json!(title);
    }
    if matches!(
        tool_name.as_str(),
        "read_file" | "edit_file" | "write_file" | "replace_file_content" | "multi_replace_file_content" | "write_to_file"
    ) && let Some(raw_path) = arguments["Path"]
        .as_str()
        .or_else(|| arguments["TargetFile"].as_str())
        .or_else(|| arguments["path"].as_str())
        .or_else(|| title.strip_prefix("File ").map(str::trim))
        .filter(|s| !s.is_empty())
    {
        arguments["Path"] = json!(normalize_acp_file_path(raw_path));
    }

    let content_items = extract_tool_content_items(&update["content"], &raw_output, existing);

    if let Some((server, mcp_tool)) = split_mcp_tool_name(&tool_name) {
        let mut item = json!({
            "id": item_id,
            "type": "mcpToolCall",
            "source": "antigravity",
            "server": server,
            "tool": mcp_tool,
            "arguments": arguments,
            "status": status,
            "startedAtMs": started_at,
            "_acpKind": kind,
            "_acpTitle": title,
            "_acpRawInput": raw_input,
            "_acpRawOutput": raw_output,
        });
        if !content_items.is_empty() || status == "failed" {
            item["result"] = json!({
                "content": content_items,
                "isError": status == "failed",
            });
        }
        if let Some(at) = completed_at {
            item["completedAtMs"] = json!(at);
        }
        return item;
    }

    let result_text = if !content_text.is_empty() {
        content_text
    } else if let Some(text) = raw_output.as_str() {
        text.to_owned()
    } else if !raw_output.is_null() && !raw_output.as_object().is_some_and(serde_json::Map::is_empty) {
        serde_json::to_string_pretty(&raw_output).unwrap_or_default()
    } else {
        existing
            .and_then(|e| e["result"]["text"].as_str())
            .unwrap_or("")
            .to_owned()
    };
    if tool_name == "invoke_subagent"
        || existing.is_some_and(|item| item["type"] == "collabAgentToolCall")
    {
        let display_name = existing
            .and_then(|item| item["displayName"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "子智能体")
            .map(str::to_owned)
            .unwrap_or_else(|| super::subagents::display_name_from_args(&arguments));
        let prev_spawn_accepted = existing.is_some_and(|item| item["_agySpawnAccepted"] == true);
        let child_native = super::subagents::extract_created_subagent_id(&result_text)
            .or_else(|| {
                raw_output
                    .as_str()
                    .and_then(super::subagents::extract_created_subagent_id)
            })
            .or_else(|| {
                raw_output["conversationId"]
                    .as_str()
                    .filter(|s| super::subagents::valid_segment(s))
                    .map(str::to_owned)
            })
            .or_else(|| {
                if status == "failed" && !prev_spawn_accepted {
                    None
                } else {
                    existing
                        .and_then(|item| item["_agySubagentNativeId"].as_str())
                        .map(str::to_owned)
                }
            });
        let spawn_accepted = status == "completed" || prev_spawn_accepted;
        // `invoke_subagent` 返回 `conversationId` 仅表示子智能体已受理并启动，绝不代表它已执行完毕。
        let display_status = if status == "failed" {
            "failed"
        } else if status == "interrupted" {
            "interrupted"
        } else {
            "active"
        };
        let mut item = json!({
            "id": item_id,
            "type": "collabAgentToolCall",
            "source": "antigravity",
            "tool": "spawn_agent",
            "displayName": display_name,
            "displayStatus": display_status,
            "arguments": arguments,
            "status": if display_status == "active" { "inProgress" } else { status },
            "startedAtMs": started_at,
            "_acpKind": kind,
            "_acpTitle": title,
            "_acpRawInput": raw_input,
            "_acpRawOutput": raw_output,
        });
        if spawn_accepted && display_status == "active" {
            item["_agySpawnAccepted"] = json!(true);
            let spawn_done = existing
                .and_then(|e| e["_agySpawnCompletedAtMs"].as_u64())
                .or(completed_at)
                .unwrap_or(now_ms);
            item["_agySpawnCompletedAtMs"] = json!(spawn_done);
        }
        if let Some(child) = child_native {
            item["_agySubagentNativeId"] = json!(child);
        }
        if !result_text.is_empty() {
            item["result"] = json!({ "text": result_text });
        }
        // 运行中的子代理不写入对外 completedAtMs，避免与前端 completedItem 及历史指纹语义冲突；
        // 仅在调用失败/中断或后续子转录核对出真实终态时落位 completedAtMs。
        if display_status != "active"
            && let Some(at) = completed_at
        {
            item["completedAtMs"] = json!(at);
        }
        return item;
    }

    let mut item = json!({
        "id": item_id,
        "type": "dynamicToolCall",
        "source": "antigravity",
        "tool": tool_name,
        "arguments": arguments,
        "status": status,
        "success": status != "failed",
        "contentItems": content_items,
        "startedAtMs": started_at,
        "_acpKind": kind,
        "_acpTitle": title,
        "_acpRawInput": raw_input,
        "_acpRawOutput": raw_output,
    });
    if !result_text.is_empty() {
        item["result"] = json!({ "text": result_text });
    }
    let prev_confirmed_answers = existing
        .and_then(|prev| prev.get("questionAnswers"))
        .filter(|val| val.is_array())
        .cloned();
    let effective_ask_question = tool_name == "ask_question" || prev_confirmed_answers.is_some();
    if effective_ask_question {
        let ask_output_text = raw_output["output"]
            .as_str()
            .or_else(|| raw_output["text"].as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&result_text);
        // 用户要求补齐 Antigravity 问答用户气泡：从原生 ask_question 完成输出解析结构化问答；
        // 一旦条目已确认答复，即使后续收到 in_progress/pending 或工具名回退更新，也不得清空已确认的 questionAnswers 或回退已完成态。
        if status == "completed"
            && let Some(answers) =
                super::elicitation::parse_ask_question_answers(&arguments, ask_output_text)
        {
            item["tool"] = json!("ask_question");
            item["questionAnswers"] = json!(answers);
        } else if let Some(prev_answers) = prev_confirmed_answers {
            item["tool"] = json!("ask_question");
            item["questionAnswers"] = prev_answers;
            if status != "completed" {
                item["status"] = json!("completed");
                item["success"] = json!(true);
            }
        }
    }
    if let Some(at) = completed_at {
        item["completedAtMs"] = json!(at);
    }
    item
}

pub(crate) fn extract_question_titles_from_args(args: &Value) -> Vec<String> {
    let Some(raw) = args.get("questions") else {
        return Vec::new();
    };
    let parsed: Vec<Value> = if let Some(arr) = raw.as_array() {
        arr.clone()
    } else if let Some(raw_str) = raw.as_str() {
        serde_json::from_str::<Vec<Value>>(raw_str).unwrap_or_default()
    } else {
        Vec::new()
    };
    parsed
        .iter()
        .filter_map(|q| q["question"].as_str().map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_owned)
        .collect()
}

pub(crate) fn extract_question_titles_from_answers(answers: &[Value]) -> Vec<String> {
    answers
        .iter()
        .filter_map(|entry| {
            entry["question"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_owned)
        .collect()
}

fn find_matching_agy_question_fallback_by_titles(
    items: &[Value],
    target_titles: &[String],
) -> Option<usize> {
    if target_titles.is_empty() {
        return None;
    }
    for (idx, candidate) in items.iter().enumerate().rev() {
        if !candidate["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("agy-question-reply-"))
        {
            continue;
        }
        let Some(answers) = candidate["questionAnswers"].as_array() else {
            continue;
        };
        if extract_question_titles_from_answers(answers) == target_titles {
            return Some(idx);
        }
    }
    None
}

/// 当原生 `ask_question` 工具完成并带 `questionAnswers` 到达时，按严格题干序列定位同轮中对应的单条
/// `agy-question-reply-*` 临时兜底项索引；绝不凭题数盲删，避免误删同轮其它已确认问答，且支持乱序到达去重。
fn find_matching_agy_question_fallback(items: &[Value], projected: &Value) -> Option<usize> {
    let target_answers = projected["questionAnswers"].as_array()?;
    let target_titles = extract_question_titles_from_answers(target_answers);
    find_matching_agy_question_fallback_by_titles(items, &target_titles)
}

#[cfg(test)]
mod attachment_tests {
    use super::*;

    #[test]
    fn attachment_read_locations_do_not_become_file_changes_and_keep_native_tool_name() {
        let started = project_tool_call("read", None, &json!({
            "kind":"read","name":"read_file","title":"File /tmp/sample.md","status":"in_progress",
            "rawInput":{"Path":"/tmp/sample.md","StartLine":1,"EndLine":1},
            "locations":[{"path":"/tmp/sample.md"}]
        }), 10);
        assert_eq!(started["type"], "dynamicToolCall");
        assert_eq!(started["tool"], "read_file");
        assert_eq!(started["arguments"]["Path"], "/tmp/sample.md");
        assert!(started["changes"].is_null());
        let completed = project_tool_call("read", Some(&started),
            &json!({"status":"completed","rawOutput":"first line","locations":[{"path":"/tmp/sample.md"}]}), 20);
        assert_eq!(completed["type"], "dynamicToolCall");
        assert_eq!(completed["tool"], "read_file");
        assert_eq!(completed["result"]["text"], "first line");
        assert_eq!(completed["completedAtMs"], 20);
        for kind in ["read", "search"] {
            let preview = project_tool_call("preview", None, &json!({"kind":kind,
                "locations":[{"path":"/tmp/sample.md"}],
                "content":[{"type":"diff","path":"/tmp/sample.md","oldText":"a","newText":"b"}]}), 1);
            assert_eq!(preview["type"], "dynamicToolCall");
        }
    }

    #[test]
    fn attachment_edits_keep_location_fallback_and_actual_diff() {
        let update = project_tool_call("edit", None, &json!({"kind":"edit",
            "locations":[{"path":"/tmp/sample.md"}]}), 1);
        assert_eq!(update["type"], "fileChange");
        assert_eq!(update["changes"][0]["path"], "/tmp/sample.md");
        let diff = project_tool_call("edit", None, &json!({"kind":"other",
            "content":[{"type":"diff","path":"/tmp/sample.md","oldText":"a","newText":"b"}]}), 1);
        assert_eq!(diff["type"], "fileChange");
        assert_eq!(
            diff["changes"][0]["diff"].as_str().unwrap(),
            "@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file"
        );
    }

    #[test]
    fn agy_file_change_emits_standard_hunks_past_line_60_and_raw_content_for_adds() {
        let mut old_lines: Vec<String> = (1..=80).map(|i| format!("line-{i}")).collect();
        let mut new_lines = old_lines.clone();
        new_lines[67] = "line-68-updated".into();
        new_lines.insert(68, "line-68-added".into());
        old_lines.push(String::new());
        new_lines.push(String::new());
        let old_text = old_lines.join("\n");
        let new_text = new_lines.join("\n");

        let edit = project_tool_call(
            "agy-edit-1",
            None,
            &json!({
                "kind": "edit",
                "name": "edit_file",
                "status": "completed",
                "content": [{
                    "type": "diff",
                    "path": "/E:/code/repo/src/activity.js",
                    "oldText": old_text,
                    "newText": new_text,
                }],
            }),
            100,
        );
        assert_eq!(edit["type"], "fileChange");
        assert_eq!(edit["changes"][0]["path"], r"E:\code\repo\src\activity.js");
        assert_eq!(edit["changes"][0]["kind"], "update");
        let diff = edit["changes"][0]["diff"].as_str().unwrap();
        assert!(diff.starts_with("@@ -65,7 +65,8 @@\n"), "应输出带精确行号的 unified hunk: {diff}");
        assert!(diff.contains("-line-68\n+line-68-updated\n+line-68-added\n"));
        assert!(!diff.contains("line-1\n"), "不得输出与修改无关的前 60 行");

        // 新建文件（oldText 为空且非 update 工具）保留原始正文，不夹带 --- / +++ 伪头。
        let add = project_tool_call(
            "agy-add-1",
            None,
            &json!({
                "kind": "edit",
                "name": "write_file",
                "status": "completed",
                "rawInput": {"Path": "E:\\code\\repo\\src\\fresh.rs", "Content": "fn a() {}\nfn b() {}\n"},
                "content": [{
                    "type": "diff",
                    "path": "/E:/code/repo/src/fresh.rs",
                    "oldText": "",
                    "newText": "fn a() {}\nfn b() {}\n",
                }],
            }),
            200,
        );
        assert_eq!(add["changes"][0]["path"], r"E:\code\repo\src\fresh.rs");
        assert_eq!(add["changes"][0]["kind"], "add");
        assert_eq!(add["changes"][0]["diff"], "fn a() {}\nfn b() {}\n");
    }

    #[test]
    fn agy_ask_question_preserves_confirmed_answers_and_dedups_strictly_by_titles() {
        let mut turn = json!({
            "id": "turn-ask",
            "status": "inProgress",
            "items": [
                {
                    "id": "agy-question-reply-req1",
                    "type": "dynamicToolCall",
                    "source": "antigravity",
                    "tool": "ask_question",
                    "status": "completed",
                    "questionAnswers": [{"question": "选择方案？", "answer": "方案 A"}]
                },
                {
                    "id": "agy-question-reply-req2",
                    "type": "dynamicToolCall",
                    "source": "antigravity",
                    "tool": "ask_question",
                    "status": "completed",
                    "questionAnswers": [{"question": "确认发布？", "answer": "立即发布"}]
                }
            ]
        });

        // 1) 第二题以无 rawOutput 的 completed 到达：仅按题干精准匹配 req2，继承答复并原位替换，不误删同样为 1 题的 req1。
        apply_session_update(&mut turn, &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-2",
            "name": "ask_question",
            "title": "ask_question",
            "status": "completed",
            "rawInput": { "questions": [{"question": "确认发布？", "options": ["立即发布", "暂缓"]}] }
        }), 200);
        let items = turn["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "agy-question-reply-req1", "不同题干的更早问答气泡绝不可被误删");
        assert_eq!(items[1]["id"], "agy-tool-tc-2");
        assert_eq!(items[1]["questionAnswers"], json!([{"question": "确认发布？", "answer": "立即发布"}]));

        // 2) 已确认气泡收到乱序 in_progress 或工具名变更更新时，不得丢失 questionAnswers 或回退为 inProgress。
        apply_session_update(&mut turn, &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-2",
            "name": "interaction_confirm",
            "status": "in_progress"
        }), 250);
        assert_eq!(turn["items"][1]["status"], "completed");
        assert_eq!(turn["items"][1]["tool"], "ask_question");
        assert_eq!(turn["items"][1]["questionAnswers"], json!([{"question": "确认发布？", "answer": "立即发布"}]));

        // 3) 第一题以 rawOutput 对象格式后到（乱序完成）：跨过 tc-2 精准原位替换 req1。
        apply_session_update(&mut turn, &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-1",
            "name": "ask_question",
            "status": "completed",
            "rawInput": { "questions": [{"question": "选择方案？", "options": ["方案 A", "方案 B"]}] },
            "rawOutput": { "output": "A1: 1" }
        }), 300);
        let items_after = turn["items"].as_array().unwrap();
        assert_eq!(items_after.len(), 2);
        assert_eq!(items_after[0]["id"], "agy-tool-tc-1", "应保持原时间线位置原位替换兜底项");
        assert_eq!(items_after[0]["questionAnswers"], json!([{"question": "选择方案？", "answer": "方案 A"}]));
        assert_eq!(items_after[1]["id"], "agy-tool-tc-2");
    }

    #[test]
    fn agy_large_file_edit_falls_back_to_raw_input_and_preserves_diff_across_location_updates() {
        // 大文件编辑时 ACP 仅提供 rawInput 与 locations（省略 content[].diff），应从 Target/Replacement 还原标准 diff。
        let started = project_tool_call(
            "agy-big-1",
            None,
            &json!({
                "kind": "edit",
                "name": "edit_file",
                "status": "in_progress",
                "rawInput": {
                    "Path": "E:\\code\\repo\\scripts\\big.test.mjs",
                    "Target": "const a = 1;\nconst b = 2;\n",
                    "Replacement": "const a = 1;\nconst b = 20;\nconst c = 30;\n",
                },
                "locations": [{"path": "/E:/code/repo/scripts/big.test.mjs"}],
            }),
            100,
        );
        assert_eq!(started["changes"][0]["path"], r"E:\code\repo\scripts\big.test.mjs");
        assert_eq!(
            started["changes"][0]["diff"],
            "@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 20;\n+const c = 30;"
        );

        // 后续完成更新仅带 locations 且无 content，不得把已有 diff 覆盖成空串。
        let completed = project_tool_call(
            "agy-big-1",
            Some(&started),
            &json!({
                "status": "completed",
                "locations": [{"path": "/E:/code/repo/scripts/big.test.mjs"}],
            }),
            200,
        );
        assert_eq!(completed["status"], "completed");
        assert_eq!(completed["changes"][0]["diff"], started["changes"][0]["diff"]);

        // 若收到来自 ACP content[].diff 的整文件精确 diff，应升级覆盖先前的 rawInput 局部 diff，
        // 且此后即使再收到无 content 的完成包也必须继续保留整文件精确 diff。
        let upgraded = project_tool_call(
            "agy-big-1",
            Some(&started),
            &json!({
                "status": "in_progress",
                "content": [{
                    "type": "diff",
                    "path": "/E:/code/repo/scripts/big.test.mjs",
                    "oldText": "h1\nh2\nh3\nh4\nconst a = 1;\nconst b = 2;\n",
                    "newText": "h1\nh2\nh3\nh4\nconst a = 1;\nconst b = 20;\nconst c = 30;\n",
                }],
            }),
            150,
        );
        assert!(upgraded["changes"][0]["diff"].as_str().unwrap().starts_with("@@ -3,4 +3,5 @@\n"));
        let final_update = project_tool_call(
            "agy-big-1",
            Some(&upgraded),
            &json!({
                "status": "completed",
                "locations": [{"path": "/E:/code/repo/scripts/big.test.mjs"}],
            }),
            250,
        );
        assert_eq!(final_update["changes"][0]["diff"], upgraded["changes"][0]["diff"]);
    }

    #[test]
    fn normalize_acp_file_path_strips_windows_uri_slash_and_preserves_posix_paths() {
        assert_eq!(normalize_acp_file_path("/E:/code/repo/a.rs"), r"E:\code\repo\a.rs");
        assert_eq!(normalize_acp_file_path("/e%3A/code/repo/a.rs"), r"E:\code\repo\a.rs");
        assert_eq!(normalize_acp_file_path("file:///c:/Users/a/b.md"), r"C:\Users\a\b.md");
        assert_eq!(normalize_acp_file_path("e:/code/repo/a.rs"), r"E:\code\repo\a.rs");
        assert_eq!(normalize_acp_file_path("/home/alice/repo/a.rs"), "/home/alice/repo/a.rs");
        assert_eq!(normalize_acp_file_path("/tmp/100%25.txt"), "/tmp/100%25.txt");
    }

    #[test]
    fn agy_acp_resolves_native_tool_names_web_search_mcp_and_content_items() {
        // 1. read_file（ACP 无 name 字段且 title 为 "File /E:/..."）应还原 tool="read_file" 并写入 contentItems。
        let read_item = project_tool_call(
            "agy-tool-read",
            None,
            &json!({
                "kind": "read",
                "title": "File /E:/code/repo/src/lib.rs",
                "status": "completed",
                "rawInput": { "Path": "E:\\code\\repo\\src\\lib.rs", "StartLine": 1, "EndLine": 10 },
                "rawOutput": "1: fn main() {}",
            }),
            100,
        );
        assert_eq!(read_item["type"], "dynamicToolCall");
        assert_eq!(read_item["tool"], "read_file");
        assert_eq!(read_item["arguments"]["Path"], r"E:\code\repo\src\lib.rs");
        assert_eq!(read_item["contentItems"][0]["type"], "text");
        assert_eq!(read_item["contentItems"][0]["text"], "1: fn main() {}");

        // 2. "Run manage_task" 应剥离 "Run " 前缀命中前端 antigravityToolPresentation。
        let manage_item = project_tool_call(
            "agy-tool-manage",
            None,
            &json!({
                "kind": "other",
                "title": "Run manage_task",
                "status": "completed",
                "rawInput": { "Action": "status", "TaskId": "t-1" },
                "content": [
                    { "type": "resource", "resource": { "text": "task output" } },
                    { "type": "resource_link", "uri": "file:///tmp/log.txt", "name": "log.txt" }
                ],
            }),
            110,
        );
        assert_eq!(manage_item["tool"], "manage_task");
        assert_eq!(manage_item["contentItems"].as_array().unwrap().len(), 2);
        assert_eq!(manage_item["contentItems"][0]["text"], "task output");
        assert_eq!(manage_item["contentItems"][1]["type"], "resource_link");

        // 3. 网页搜索（kind="search" + query）应投影为 webSearch 并补齐 action.query 与 contentItems。
        let web_item = project_tool_call(
            "agy-tool-web",
            None,
            &json!({
                "kind": "search",
                "title": "\"rust myers diff\" on Web",
                "status": "completed",
                "rawInput": { "query": "rust myers diff" },
                "content": [{ "type": "content", "content": { "type": "text", "text": "Search summary" } }],
            }),
            120,
        );
        assert_eq!(web_item["type"], "webSearch");
        assert_eq!(web_item["source"], "antigravity");
        assert_eq!(web_item["query"], "rust myers diff");
        assert_eq!(web_item["action"]["query"], "rust myers diff");
        assert_eq!(web_item["contentItems"][0]["text"], "Search summary");

        // 4. MCP 工具（"Run mcp__figma__get_design"）应投影为 mcpToolCall 并填充 result.content。
        let mcp_item = project_tool_call(
            "agy-tool-mcp",
            None,
            &json!({
                "kind": "other",
                "title": "Run mcp__figma__get_design",
                "status": "completed",
                "rawInput": { "fileKey": "abc" },
                "rawOutput": "design-ok",
            }),
            130,
        );
        assert_eq!(mcp_item["type"], "mcpToolCall");
        assert_eq!(mcp_item["source"], "antigravity");
        assert_eq!(mcp_item["server"], "figma");
        assert_eq!(mcp_item["tool"], "get_design");
        assert_eq!(mcp_item["result"]["content"][0]["text"], "design-ok");
        assert_eq!(mcp_item["result"]["isError"], false);
    }

    #[test]
    fn agy_acp_failed_edit_preserves_error_and_update_steps_syncs_turn_plan() {
        // 1. 失败的 edit_file 改为通用工具卡片保留原生报错原文，不混入 fileChange。
        let started = project_tool_call(
            "agy-edit-fail",
            None,
            &json!({
                "kind": "edit",
                "title": "File /E:/code/repo/a.txt",
                "status": "in_progress",
                "rawInput": { "Path": "E:\\code\\repo\\a.txt", "Target": "old", "Replacement": "new" },
            }),
            100,
        );
        assert_eq!(started["type"], "fileChange");
        let failed = project_tool_call(
            "agy-edit-fail",
            Some(&started),
            &json!({
                "status": "failed",
                "rawOutput": "target content not found in the file",
            }),
            120,
        );
        assert_eq!(failed["type"], "dynamicToolCall");
        assert_eq!(failed["tool"], "edit_file");
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["success"], false);
        assert_eq!(failed["arguments"]["Path"], r"E:\code\repo\a.txt");
        assert_eq!(failed["contentItems"][0]["text"], "target content not found in the file");

        // 2. "Run update_steps" 同步写入 turn["plan"] 与 effect.plan_changed（支持 done/skipped 映射）。
        let mut turn = json!({ "id": "t-plan", "status": "inProgress", "items": [] });
        let effect = apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "steps_1",
                "kind": "other",
                "title": "Run update_steps",
                "status": "completed",
                "rawInput": {
                    "steps": [
                        { "title": "审计投影", "status": "done" },
                        { "title": "修复问题", "status": "in_progress" },
                        { "title": "跳过旧项", "status": "skipped" }
                    ]
                }
            }),
            200,
        );
        assert_eq!(effect.changed_items[0]["tool"], "update_steps");
        let plan = effect.plan_changed.expect("update_steps 应触发 plan_changed");
        assert_eq!(plan.len(), 3);
        assert_eq!(plan[0], json!({ "step": "审计投影", "status": "completed" }));
        assert_eq!(plan[1], json!({ "step": "修复问题", "status": "inProgress" }));
        assert_eq!(plan[2], json!({ "step": "跳过旧项", "status": "cancelled" }));
        assert_eq!(turn["plan"], json!(plan));
    }

    #[test]
    fn agy_acp_command_fallbacks_empty_field_guard_replay_turns_and_edit_approval() {
        // 1. commandExecution 兜底纯字符串 rawOutput 及空字符串 kind/title 防覆盖。
        let cmd_start = project_tool_call(
            "agy-cmd-1",
            None,
            &json!({
                "kind": "execute",
                "title": "cargo test",
                "status": "in_progress",
                "rawInput": { "CommandLine": "cargo test" },
            }),
            10,
        );
        let cmd_done = project_tool_call(
            "agy-cmd-1",
            Some(&cmd_start),
            &json!({
                "kind": "",
                "title": "",
                "status": "failed",
                "rawOutput": "command timed out",
            }),
            20,
        );
        assert_eq!(cmd_done["type"], "commandExecution");
        assert_eq!(cmd_done["command"], "cargo test");
        assert_eq!(cmd_done["aggregatedOutput"], "command timed out");

        // 2. collect_replay_turns：连续离散 user_message 分轮，分片 user_message_chunk 合并。
        let turns = collect_replay_turns(
            &[
                json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "第一轮被取消" } }),
                json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "第二轮" } }),
                json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "补充" } }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "收到" } }),
            ],
            500,
        );
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0]["items"][0]["content"][0]["text"], "第一轮被取消");
        assert_eq!(turns[1]["items"][0]["content"][0]["text"], "第二轮补充");
        assert_eq!(turns[1]["items"][1]["text"], "收到");

        // 3. map_permission_request：kind="edit" 映射为 item/fileChange/requestApproval 且归一化路径。
        let mapped_edit = map_permission_request(
            "antigravity-s1",
            "req-edit",
            &json!({
                "toolCall": {
                    "toolCallId": "call-edit-1",
                    "kind": "edit",
                    "title": "File /E:/code/repo/src/app.rs",
                    "locations": [{ "path": "/E:/code/repo/src/app.rs" }]
                },
                "options": [
                    { "optionId": "allow_1", "kind": "allow_once", "name": "允许" },
                    { "optionId": "deny_1", "kind": "reject_once", "name": "拒绝" }
                ]
            }),
        );
        assert!(!mapped_edit.is_user_input);
        assert_eq!(mapped_edit.elves_request["method"], "item/fileChange/requestApproval");
        assert_eq!(mapped_edit.elves_request["params"]["path"], r"E:\code\repo\src\app.rs");
    }
}

fn extract_command_output(raw_output: &Value, content_text: &str, existing: Option<&Value>) -> String {
    if let Some(text) = raw_output["combinedOutput"]
        .as_str()
        .or_else(|| raw_output["combined_output"].as_str())
        .or_else(|| raw_output["output"].as_str())
        .or_else(|| raw_output.as_str())
        .filter(|s| !s.is_empty())
    {
        return text.to_owned();
    }
    let stdout = raw_output["stdout"].as_str().unwrap_or("");
    let stderr = raw_output["stderr"].as_str().unwrap_or("");
    if !stdout.is_empty() || !stderr.is_empty() {
        return match (stdout.is_empty(), stderr.is_empty()) {
            (false, false) => format!("{stdout}\n{stderr}"),
            (false, true) => stdout.to_owned(),
            _ => stderr.to_owned(),
        };
    }
    if !content_text.is_empty() {
        return content_text.to_owned();
    }
    existing
        .and_then(|e| e["aggregatedOutput"].as_str())
        .unwrap_or("")
        .to_owned()
}

fn push_tool_content_part(entry: &Value, parts: &mut Vec<Value>) {
    let block = if entry["type"] == "content" {
        &entry["content"]
    } else {
        entry
    };
    match block["type"].as_str() {
        Some("image") => {
            if let (Some(data), Some(mime)) = (block["data"].as_str(), block["mimeType"].as_str())
                && !data.is_empty()
                && !mime.is_empty()
            {
                parts.push(json!({ "type": "image", "data": data, "mimeType": mime }));
            }
        }
        Some("resource" | "embedded_resource") => {
            if let Some(text) = block["resource"]["text"].as_str().filter(|s| !s.is_empty()) {
                parts.push(json!({ "type": "text", "text": text }));
            }
        }
        Some("resource_link") => {
            if block["uri"].is_string() || block["name"].is_string() || block["title"].is_string() {
                parts.push(json!({
                    "type": "resource_link",
                    "uri": block["uri"],
                    "name": block["name"],
                    "title": block["title"],
                    "description": block["description"],
                }));
            }
        }
        _ => {
            let text = extract_content_text(block);
            if !text.is_empty() {
                parts.push(json!({ "type": "text", "text": text }));
            }
        }
    }
}

/// 将 ACP `tool_call` / `tool_call_update` 的 `content` 与 `rawOutput` 投影为前端 `toolResultParts`
/// 可直接渲染的 `contentItems`（文本、图片、嵌入资源及资源链接），避免展开工具卡时显示空结果。
fn extract_tool_content_items(
    content: &Value,
    raw_output: &Value,
    existing: Option<&Value>,
) -> Vec<Value> {
    let mut parts = Vec::new();
    for entry in content.as_array().into_iter().flatten() {
        if entry["type"] == "diff" {
            continue;
        }
        push_tool_content_part(entry, &mut parts);
    }
    if !parts.is_empty() {
        return parts;
    }
    if let Some(text) = raw_output.as_str().filter(|s| !s.is_empty()) {
        return vec![json!({ "type": "text", "text": text })];
    }
    if !raw_output.is_null() && !raw_output.as_object().is_some_and(serde_json::Map::is_empty) {
        let pretty = serde_json::to_string_pretty(raw_output).unwrap_or_default();
        if !pretty.is_empty() {
            return vec![json!({ "type": "text", "text": pretty })];
        }
    }
    if let Some(prev) = existing
        .and_then(|e| {
            e["contentItems"]
                .as_array()
                .or_else(|| e["result"]["content"].as_array())
        })
        .filter(|arr| !arr.is_empty())
    {
        return prev.clone();
    }
    Vec::new()
}

fn extract_tool_content_text(content: &Value) -> String {
    let mut parts = Vec::new();
    for entry in content.as_array().into_iter().flatten() {
        if entry["type"] == "diff" {
            continue;
        }
        let block = if entry["type"] == "content" {
            &entry["content"]
        } else {
            entry
        };
        if matches!(block["type"].as_str(), Some("resource" | "embedded_resource")) {
            if let Some(text) = block["resource"]["text"].as_str().filter(|s| !s.is_empty()) {
                parts.push(text.to_owned());
            }
        } else if block["type"] == "resource_link" {
            let line: Vec<&str> = [
                block["title"].as_str().or_else(|| block["name"].as_str()),
                block["uri"].as_str(),
                block["description"].as_str(),
            ]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect();
            if !line.is_empty() {
                parts.push(line.join("\n"));
            }
        } else {
            let text = extract_content_text(block);
            if !text.is_empty() {
                parts.push(text);
            }
        }
    }
    parts.join("\n")
}

const MAX_PROJECTED_DIFF_BYTES: usize = 512 * 1024;
const MAX_MYERS_EDIT_DISTANCE: usize = 2048;
const UNIFIED_DIFF_CONTEXT_LINES: usize = 3;

fn changes_have_diff(changes: &[Value]) -> bool {
    changes.iter().any(|change| {
        change["diff"]
            .as_str()
            .is_some_and(|diff| !diff.trim().is_empty())
    })
}

fn existing_changes_from_content(existing: Option<&Value>) -> bool {
    existing.is_some_and(|item| item["_acpDiffFromContent"] == true)
}

fn is_explicit_update_tool(tool_name: &str, raw_input: &Value) -> bool {
    matches!(
        tool_name,
        "edit_file" | "replace_file_content" | "multi_replace_file_content"
    ) || raw_input["Append"] == true
        || raw_input["Target"].is_string()
        || raw_input["Edits"].is_array()
        || raw_input["edits"].is_array()
        || raw_input["TargetContent"].is_string()
        || raw_input["ReplacementChunks"].is_array()
}

fn extract_tool_diffs(
    content: &Value,
    locations: &Value,
    raw_input: &Value,
    tool_name: &str,
) -> (Vec<Value>, bool) {
    let mut changes: Vec<Value> = Vec::new();
    // agy 1.5.22 单次原子多段 `edit_file` 会在 `content` 中为同一文件下发多个 `type: "diff"` 块；
    // 按归一化路径合并同文件的多个 update hunk，避免 `changes[]` 重复列出同一文件。
    // 同时单调递增无行号 hunk 的合成基准行号（next_old_base, line_delta），避免同轮多次 fileChange 合并统计时
    // 因多 hunk 共用 `@@ -1,...` 互相抵消；任一单 hunk 超 512 KiB 时立即标 overflowed 并置空 diff，绝不产出残缺 diff。
    let mut update_index_by_path: BTreeMap<String, (usize, bool, usize, isize)> = BTreeMap::new();
    for entry in content.as_array().into_iter().flatten() {
        if entry["type"] == "diff"
            && let Some(raw_path) = entry["path"].as_str().filter(|s| !s.is_empty())
        {
            let path = normalize_acp_file_path(raw_path);
            let old_text = entry["oldText"].as_str().unwrap_or("");
            let new_text = entry["newText"].as_str().unwrap_or("");
            if let Some((idx, overflowed, next_old_base, line_delta)) =
                update_index_by_path.get_mut(&path)
            {
                if *overflowed {
                    continue;
                }
                let old_base = *next_old_base;
                let new_base = old_base.saturating_add_signed(*line_delta).max(1);
                let old_lines_len = split_diff_lines(old_text).0.len();
                let new_lines_len = split_diff_lines(new_text).0.len();
                // 预留 1 行未修改原始行作为合成 hunk 间隔，避免同轮多 patch 合并统计时跨 hunk 抵消。
                *next_old_base = old_base.saturating_add(old_lines_len).saturating_add(1);
                *line_delta =
                    line_delta.saturating_add(new_lines_len as isize - old_lines_len as isize);
                match build_unified_diff_with_starts_checked(old_text, new_text, old_base, new_base)
                {
                    UnifiedDiffOutcome::Unchanged => {}
                    UnifiedDiffOutcome::Overflow => {
                        *overflowed = true;
                        changes[*idx]["diff"] = json!("");
                    }
                    UnifiedDiffOutcome::Diff(hunk) => {
                        let prev = changes[*idx]["diff"].as_str().unwrap_or("");
                        let combined_len = if prev.is_empty() {
                            hunk.len()
                        } else {
                            prev.len() + 1 + hunk.len()
                        };
                        if combined_len <= MAX_PROJECTED_DIFF_BYTES {
                            let merged = if prev.is_empty() {
                                hunk
                            } else {
                                format!("{prev}\n{hunk}")
                            };
                            changes[*idx]["diff"] = json!(merged);
                        } else {
                            *overflowed = true;
                            changes[*idx]["diff"] = json!("");
                        }
                    }
                }
                continue;
            }
            // 与 Codex/Claude 及前端 edited-files.js 对齐：
            // - 新建文件（add）的 diff 保留原始文件正文，便于前端按真实行数统计并与同轮后续 update 合并；
            // - 更新文件（update）必须输出含标准 `@@ -a,b +c,d @@` 块头的行级 unified diff，避免被误计为 +0 -0。
            let is_add = old_text.is_empty() && !is_explicit_update_tool(tool_name, raw_input);
            let (kind, diff, initial_overflow) = if is_add {
                let raw = if new_text.len() <= MAX_PROJECTED_DIFF_BYTES {
                    new_text.to_owned()
                } else {
                    String::new()
                };
                ("add", raw, false)
            } else {
                match build_unified_diff_with_starts_checked(old_text, new_text, 1, 1) {
                    UnifiedDiffOutcome::Diff(s) => ("update", s, false),
                    UnifiedDiffOutcome::Unchanged => ("update", String::new(), false),
                    UnifiedDiffOutcome::Overflow => ("update", String::new(), true),
                }
            };
            let idx = changes.len();
            changes.push(json!({
                "path": path,
                "kind": kind,
                "diff": diff,
            }));
            if kind == "update" {
                let old_lines_len = split_diff_lines(old_text).0.len();
                let new_lines_len = split_diff_lines(new_text).0.len();
                let next_old_base = 1usize.saturating_add(old_lines_len).saturating_add(1);
                let line_delta = new_lines_len as isize - old_lines_len as isize;
                update_index_by_path.insert(path, (idx, initial_overflow, next_old_base, line_delta));
            }
        }
    }
    if !changes.is_empty() {
        return (changes, true);
    }
    // 大文件（如 >1MB）编辑时 `agy acp` 会省略 `content[].diff`，此时回退利用 rawInput 里的精确修改参数。
    let fallback = build_changes_from_tool_input(tool_name, raw_input);
    if !fallback.is_empty() {
        return (fallback, false);
    }
    for loc in locations.as_array().into_iter().flatten() {
        if let Some(raw_path) = loc["path"].as_str().filter(|s| !s.is_empty()) {
            changes.push(json!({
                "path": normalize_acp_file_path(raw_path),
                "kind": "update",
                "diff": "",
            }));
        }
    }
    (changes, false)
}

/// 从 Antigravity 编辑工具输入（ACP `rawInput` 或本地转录 `args`）构造标准 `fileChange.changes`。
/// 覆盖 `edit_file`、`write_file` / `write_to_file`、`replace_file_content`、`multi_replace_file_content`。
pub(crate) fn build_changes_from_tool_input(tool_name: &str, input: &Value) -> Vec<Value> {
    if !input.is_object() {
        return Vec::new();
    }
    let raw_path = input["Path"]
        .as_str()
        .or_else(|| input["TargetFile"].as_str())
        .or_else(|| input["path"].as_str())
        .unwrap_or("");
    let path = normalize_acp_file_path(raw_path);
    if path.is_empty() {
        return Vec::new();
    }

    if let (Some(target), Some(replacement)) =
        (input["Target"].as_str(), input["Replacement"].as_str())
    {
        return vec![json!({
            "path": path,
            "kind": "update",
            "diff": build_unified_diff(target, replacement, 1),
        })];
    }

    // agy 1.5.22 `edit_file` 支持 `Edits: [{ Target, Replacement }]` 单次原子多段编辑，
    // 供本地转录回放与 ACP >1MB 大文件兜底还原完整多 hunk diff；单调推进合成基准行号并显式传递单 hunk 超限，
    // 避免多 hunk 错位抵消或静默丢弃超限改动导致错误统计。
    if let Some(edits) = input["Edits"]
        .as_array()
        .or_else(|| input["edits"].as_array())
        .filter(|arr| !arr.is_empty())
    {
        let mut hunks = Vec::new();
        let mut matched_pair = false;
        let mut overflowed = false;
        let mut total_bytes = 0usize;
        let mut next_old_base = 1usize;
        let mut line_delta: isize = 0;
        for edit in edits {
            let Some(target) = edit["Target"].as_str().or_else(|| edit["target"].as_str()) else {
                continue;
            };
            let Some(replacement) = edit["Replacement"]
                .as_str()
                .or_else(|| edit["replacement"].as_str())
            else {
                continue;
            };
            matched_pair = true;
            if overflowed {
                continue;
            }
            let old_base = next_old_base;
            let new_base = old_base.saturating_add_signed(line_delta).max(1);
            let old_lines_len = split_diff_lines(target).0.len();
            let new_lines_len = split_diff_lines(replacement).0.len();
            next_old_base = old_base.saturating_add(old_lines_len).saturating_add(1);
            line_delta = line_delta.saturating_add(new_lines_len as isize - old_lines_len as isize);
            match build_unified_diff_with_starts_checked(target, replacement, old_base, new_base) {
                UnifiedDiffOutcome::Unchanged => {}
                UnifiedDiffOutcome::Overflow => {
                    overflowed = true;
                }
                UnifiedDiffOutcome::Diff(hunk) => {
                    let added = if hunks.is_empty() {
                        hunk.len()
                    } else {
                        1 + hunk.len()
                    };
                    if total_bytes.saturating_add(added) > MAX_PROJECTED_DIFF_BYTES {
                        overflowed = true;
                    } else {
                        total_bytes += added;
                        hunks.push(hunk);
                    }
                }
            }
        }
        if matched_pair {
            let diff = if overflowed {
                String::new()
            } else {
                hunks.join("\n")
            };
            return vec![json!({
                "path": path,
                "kind": "update",
                "diff": diff,
            })];
        }
    }

    if let (Some(target), Some(replacement)) = (
        input["TargetContent"].as_str(),
        input["ReplacementContent"].as_str(),
    ) {
        let start_line = input["StartLine"]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .filter(|&v| v > 0)
            .unwrap_or(1);
        return vec![json!({
            "path": path,
            "kind": "update",
            "diff": build_unified_diff(target, replacement, start_line),
        })];
    }

    if let Some(chunks) = input["ReplacementChunks"].as_array().filter(|arr| !arr.is_empty()) {
        let mut hunks = Vec::new();
        let mut overflowed = false;
        let mut line_delta: isize = 0;
        let mut prev_start = 0usize;
        for chunk in chunks {
            let Some(target) = chunk["TargetContent"].as_str() else {
                continue;
            };
            let Some(replacement) = chunk["ReplacementContent"].as_str() else {
                continue;
            };
            let old_base = chunk["StartLine"]
                .as_u64()
                .and_then(|v| usize::try_from(v).ok())
                .filter(|&v| v > 0)
                .unwrap_or(1);
            let new_base = if old_base >= prev_start {
                old_base.saturating_add_signed(line_delta).max(1)
            } else {
                old_base
            };
            prev_start = old_base;
            match build_unified_diff_with_starts_checked(target, replacement, old_base, new_base) {
                UnifiedDiffOutcome::Unchanged => {}
                UnifiedDiffOutcome::Overflow => {
                    overflowed = true;
                    break;
                }
                UnifiedDiffOutcome::Diff(chunk_diff) => {
                    let (old_lines, _) = split_diff_lines(target);
                    let (new_lines, _) = split_diff_lines(replacement);
                    line_delta += new_lines.len() as isize - old_lines.len() as isize;
                    hunks.push(chunk_diff);
                }
            }
        }
        let diff = if overflowed {
            String::new()
        } else {
            let combined = hunks.join("\n");
            if combined.len() <= MAX_PROJECTED_DIFF_BYTES {
                combined
            } else {
                String::new()
            }
        };
        return vec![json!({
            "path": path,
            "kind": "update",
            "diff": diff,
        })];
    }

    let is_write_tool = matches!(tool_name, "write_file" | "write_to_file")
        || input["Content"].is_string()
        || input["CodeContent"].is_string();
    if is_write_tool {
        let content = input["Content"]
            .as_str()
            .or_else(|| input["CodeContent"].as_str())
            .unwrap_or("");
        if input["Append"] == true {
            return vec![json!({
                "path": path,
                "kind": "update",
                "diff": build_unified_diff("", content, 1),
            })];
        }
        if input["Overwrite"] == true {
            // 缺少覆盖前原文时无法确认是新建还是改写，不把整份覆盖伪报为全量新增。
            return vec![json!({
                "path": path,
                "kind": "update",
                "diff": "",
            })];
        }
        let raw = if content.len() <= MAX_PROJECTED_DIFF_BYTES {
            content.to_owned()
        } else {
            String::new()
        };
        return vec![json!({
            "path": path,
            "kind": "add",
            "diff": raw,
        })];
    }

    Vec::new()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DiffOp {
    Equal(usize, usize),
    Delete(usize),
    Insert(usize),
}

fn split_diff_lines(text: &str) -> (Vec<(String, bool)>, bool) {
    if text.is_empty() {
        return (Vec::new(), true);
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let has_trailing_nl = normalized.ends_with('\n');
    let body = normalized.strip_suffix('\n').unwrap_or(&normalized);
    let raw: Vec<&str> = body.split('\n').collect();
    let total = raw.len();
    let lines = raw
        .into_iter()
        .enumerate()
        .map(|(idx, line)| (line.to_owned(), idx + 1 < total || has_trailing_nl))
        .collect();
    (lines, has_trailing_nl)
}

fn myers_diff_ops(a: &[(String, bool)], b: &[(String, bool)]) -> Vec<DiffOp> {
    let n = a.len();
    let m = b.len();
    if n == 0 {
        return (0..m).map(DiffOp::Insert).collect();
    }
    if m == 0 {
        return (0..n).map(DiffOp::Delete).collect();
    }
    let max_d = (n + m).min(MAX_MYERS_EDIT_DISTANCE);
    let mut trace: Vec<Vec<usize>> = Vec::new();
    let mut found_d: Option<usize> = None;

    for d in 0..=max_d {
        let mut cur = vec![0usize; 2 * d + 1];
        let d_isize = d as isize;
        let mut k = -d_isize;
        while k <= d_isize {
            let mut x = if d == 0 {
                0
            } else {
                let prev = &trace[d - 1];
                let prev_offset = (d - 1) as isize;
                let get_prev = |pk: isize| prev[(pk + prev_offset) as usize];
                if k == -d_isize || (k != d_isize && get_prev(k - 1) < get_prev(k + 1)) {
                    get_prev(k + 1)
                } else {
                    get_prev(k - 1) + 1
                }
            };
            let mut y = (x as isize - k) as usize;
            while x < n && y < m && a[x] == b[y] {
                x += 1;
                y += 1;
            }
            cur[(k + d_isize) as usize] = x;
            if x >= n && y >= m {
                found_d = Some(d);
                break;
            }
            k += 2;
        }
        trace.push(cur);
        if found_d.is_some() {
            break;
        }
    }

    let Some(final_d) = found_d else {
        // 极端整文件大重写超出 Myers 步数预算时，退化为单块完整替换，仍保留合法 hunk 块头供前端精确统计。
        let mut ops = Vec::with_capacity(n + m);
        ops.extend((0..n).map(DiffOp::Delete));
        ops.extend((0..m).map(DiffOp::Insert));
        return ops;
    };

    let mut x = n;
    let mut y = m;
    let mut rev_ops = Vec::with_capacity(n + m);
    for d in (1..=final_d).rev() {
        let prev = &trace[d - 1];
        let prev_offset = (d - 1) as isize;
        let get_prev = |pk: isize| prev[(pk + prev_offset) as usize];
        let d_isize = d as isize;
        let k = x as isize - y as isize;
        let prev_k = if k == -d_isize || (k != d_isize && get_prev(k - 1) < get_prev(k + 1)) {
            k + 1
        } else {
            k - 1
        };
        let prev_x = get_prev(prev_k);
        let prev_y = (prev_x as isize - prev_k) as usize;
        while x > prev_x && y > prev_y {
            x -= 1;
            y -= 1;
            rev_ops.push(DiffOp::Equal(x, y));
        }
        if x == prev_x {
            y -= 1;
            rev_ops.push(DiffOp::Insert(y));
        } else {
            x -= 1;
            rev_ops.push(DiffOp::Delete(x));
        }
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        rev_ops.push(DiffOp::Equal(x, y));
    }
    rev_ops.reverse();
    rev_ops
}

enum UnifiedDiffOutcome {
    Unchanged,
    Diff(String),
    Overflow,
}

/// 生成符合标准 unified diff 语法（带 `@@ -oldStart,oldLines +newStart,newLines @@` 块头与上下文）的差异文本，
/// 供前端 `edited-files.js` 精确解析增删行数、合并同轮多次修改并展示实际变更片段。
pub(crate) fn build_unified_diff(old_text: &str, new_text: &str, start_line: usize) -> String {
    let base = start_line.max(1);
    match build_unified_diff_with_starts_checked(old_text, new_text, base, base) {
        UnifiedDiffOutcome::Diff(out) => out,
        UnifiedDiffOutcome::Unchanged | UnifiedDiffOutcome::Overflow => String::new(),
    }
}

fn build_unified_diff_with_starts_checked(
    old_text: &str,
    new_text: &str,
    old_base_line: usize,
    new_base_line: usize,
) -> UnifiedDiffOutcome {
    let (old_lines, _) = split_diff_lines(old_text);
    let (new_lines, _) = split_diff_lines(new_text);

    let mut prefix = 0usize;
    let min_len = old_lines.len().min(new_lines.len());
    while prefix < min_len && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut old_end = old_lines.len();
    let mut new_end = new_lines.len();
    while old_end > prefix && new_end > prefix && old_lines[old_end - 1] == new_lines[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
    }
    if prefix == old_end && prefix == new_end {
        return UnifiedDiffOutcome::Unchanged;
    }

    let mid_ops = myers_diff_ops(&old_lines[prefix..old_end], &new_lines[prefix..new_end]);
    let suffix_len = old_lines.len() - old_end;
    let mut ops = Vec::with_capacity(prefix + mid_ops.len() + suffix_len);
    for i in 0..prefix {
        ops.push(DiffOp::Equal(i, i));
    }
    for op in mid_ops {
        ops.push(match op {
            DiffOp::Equal(oi, ni) => DiffOp::Equal(prefix + oi, prefix + ni),
            DiffOp::Delete(oi) => DiffOp::Delete(prefix + oi),
            DiffOp::Insert(ni) => DiffOp::Insert(prefix + ni),
        });
    }
    for s in 0..suffix_len {
        ops.push(DiffOp::Equal(old_end + s, new_end + s));
    }

    // 按标准 3 行上下文聚合成若干 hunk，相邻或重叠窗口自动合并。
    let mut hunk_ranges: Vec<(usize, usize)> = Vec::new();
    let mut idx = 0usize;
    while idx < ops.len() {
        if matches!(ops[idx], DiffOp::Equal(_, _)) {
            idx += 1;
            continue;
        }
        let change_start = idx;
        while idx < ops.len() && !matches!(ops[idx], DiffOp::Equal(_, _)) {
            idx += 1;
        }
        let start = change_start.saturating_sub(UNIFIED_DIFF_CONTEXT_LINES);
        let end = (idx + UNIFIED_DIFF_CONTEXT_LINES).min(ops.len());
        if let Some(last) = hunk_ranges.last_mut()
            && start <= last.1
        {
            last.1 = last.1.max(end);
        } else {
            hunk_ranges.push((start, end));
        }
    }

    // 预计算每个 op 之前的 old/new 行偏移，便于准确填写每个 hunk 的起始行号。
    let mut old_before = vec![0usize; ops.len() + 1];
    let mut new_before = vec![0usize; ops.len() + 1];
    for (i, op) in ops.iter().enumerate() {
        old_before[i + 1] = old_before[i] + usize::from(!matches!(op, DiffOp::Insert(_)));
        new_before[i + 1] = new_before[i] + usize::from(!matches!(op, DiffOp::Delete(_)));
    }

    let mut out = String::new();
    for (hunk_idx, (start, end)) in hunk_ranges.into_iter().enumerate() {
        let old_count = old_before[end] - old_before[start];
        let new_count = new_before[end] - new_before[start];
        let old_start = if old_count == 0 {
            old_before[start] + old_base_line - 1
        } else {
            old_before[start] + old_base_line
        };
        let new_start = if new_count == 0 {
            new_before[start] + new_base_line - 1
        } else {
            new_before[start] + new_base_line
        };
        if hunk_idx > 0 {
            out.push('\n');
        }
        out.push_str(&format!(
            "@@ -{old_start},{old_count} +{new_start},{new_count} @@"
        ));
        for &op in &ops[start..end] {
            match op {
                DiffOp::Equal(oi, _) => {
                    let (ref line, has_nl) = old_lines[oi];
                    out.push('\n');
                    out.push(' ');
                    out.push_str(line);
                    if !has_nl {
                        out.push_str("\n\\ No newline at end of file");
                    }
                }
                DiffOp::Delete(oi) => {
                    let (ref line, has_nl) = old_lines[oi];
                    out.push('\n');
                    out.push('-');
                    out.push_str(line);
                    if !has_nl {
                        out.push_str("\n\\ No newline at end of file");
                    }
                }
                DiffOp::Insert(ni) => {
                    let (ref line, has_nl) = new_lines[ni];
                    out.push('\n');
                    out.push('+');
                    out.push_str(line);
                    if !has_nl {
                        out.push_str("\n\\ No newline at end of file");
                    }
                }
            }
            if out.len() > MAX_PROJECTED_DIFF_BYTES {
                // 不截断半个 hunk 破坏 unified diff 语法，超限时显式返回 Overflow 以便多 hunk 合并整份置空。
                return UnifiedDiffOutcome::Overflow;
            }
        }
    }
    UnifiedDiffOutcome::Diff(out)
}

/// 判定 ACP `available_commands_update` 是否唯一宣告了原生内置 `/goal` 命令。
/// 用户确认方案 A（2026-12-01）：参考 T3 Code 与 Orca，原生目标能力必须由 ACP 动态探测确认，
/// 且当用户定义了同名自定义 `goal` 命令导致重名冲突（出现多条 `goal`）时关闭原生目标，避免误触发。
/// 兼容 ACP 名称带前导 `/`（如 `"/goal"`）或无前导 `/`（如 `"goal"`）两种写法。
pub(crate) fn has_native_goal_command(commands: &[Value]) -> bool {
    let mut goal_count = 0usize;
    for cmd in commands {
        let Some(name) = cmd["name"].as_str().map(|s| s.trim().trim_start_matches('/')) else {
            continue;
        };
        if name.eq_ignore_ascii_case("goal") {
            goal_count += 1;
        }
    }
    goal_count == 1
}

/// 归一化 ACP `available_commands_update` 命令列表为 Elves 斜杠技能结构
/// （自动过滤与内置菜单重复的 `goal`/`compact`，以及已统一从输入区移除的 `fork`）。
pub(crate) fn normalize_available_commands(commands: &[Value]) -> Vec<Value> {
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for cmd in commands {
        let Some(name) = cmd["name"]
            .as_str()
            .map(|s| s.trim().trim_start_matches('/'))
            .filter(|s| super::local_store::valid_slash_command_name(s))
        else {
            continue;
        };
        let key = name.to_ascii_lowercase();
        // 用户要求（2026-12-07）：统一去除输入区 `/fork` 命令，同步过滤原生命令列表中的 `fork`。
        if matches!(key.as_str(), "goal" | "compact" | "fork") || !seen.insert(key) {
            continue;
        }
        out.push(json!({
            "name": name,
            "command": name,
            "path": format!("antigravity-skill:{name}"),
            "description": cmd["description"].as_str().unwrap_or("").trim(),
            "argumentHint": cmd["input"]["hint"].as_str().unwrap_or("").trim(),
            "backend": "antigravity",
            "source": "antigravity",
        }));
    }
    out
}

/// 将 ACP `usage_update` 通知转换为 Elves `tokenUsage` 结构；当同时存在 `used` 与 `totalTokens` 时优先采用单次上下文占用 `used`。
pub(crate) fn normalize_usage_update(value: &Value) -> Option<Value> {
    let size = value["size"].as_u64();
    let used = value["used"].as_u64();
    let input = value["inputTokens"].as_u64();
    let output = value["outputTokens"].as_u64();
    let cached = value["cachedReadTokens"]
        .as_u64()
        .or_else(|| value["cachedInputTokens"].as_u64());
    let thought = value["thoughtTokens"]
        .as_u64()
        .or_else(|| value["reasoningOutputTokens"].as_u64());
    let total = used
        .or_else(|| value["totalTokens"].as_u64())
        .or_else(|| match (input, cached, output) {
            (Some(i), Some(c), Some(o)) => i.checked_add(c)?.checked_add(o),
            _ => None,
        });
    if total.is_none() && size.is_none() && input.is_none() && output.is_none() {
        return None;
    }
    let mut usage = json!({
        "last": {
            "totalTokens": total,
            "inputTokens": input,
            "outputTokens": output,
            "cachedInputTokens": cached,
            "reasoningOutputTokens": thought,
        },
        "total": {
            "totalTokens": total,
            "inputTokens": input,
            "outputTokens": output,
            "cachedInputTokens": cached,
            "reasoningOutputTokens": thought,
        }
    });
    if let Some(window) = size.filter(|&w| w > 0) {
        usage["modelContextWindow"] = json!(window);
        usage["modelContextWindowSource"] = json!({"kind": "native", "key": "acp.usage_update.size"});
    }
    Some(usage)
}

/// 从 `PromptResponse.usage` 中仅提取显式单次上下文占用（`used`）或原生窗口容量（`size`）。
///
/// 原因：ACP `PromptResponse.usage` 的 `inputTokens`/`cachedReadTokens`/`outputTokens`/`totalTokens`
/// 是整轮所有模型调用的累计总和（手动 `/compact` 时则是压缩前摘要输入输出），绝不能覆盖单次请求上下文占用 `last.totalTokens`。
pub(crate) fn normalize_context_usage_from_prompt(value: &Value) -> Option<Value> {
    let used = value["used"].as_u64();
    let window = value["size"].as_u64().filter(|&w| w > 0);
    if used.is_none() && window.is_none() {
        return None;
    }
    let mut usage = json!({
        "last": {
            "totalTokens": used,
        },
        "total": {
            "totalTokens": used,
        }
    });
    if let Some(window) = window {
        usage["modelContextWindow"] = json!(window);
        usage["modelContextWindowSource"] = json!({"kind": "native", "key": "acp.usage_update.size"});
    }
    Some(usage)
}

/// 判断两份最终输出给前端的 `tokenUsage` 视图在上下文环可见口径上是否变化，避免仅补充明细字段时反复广播。
pub(crate) fn context_usage_display_changed(before: &Value, after: &Value) -> bool {
    before["last"]["totalTokens"].as_u64() != after["last"]["totalTokens"].as_u64()
        || before["modelContextWindow"].as_u64() != after["modelContextWindow"].as_u64()
}

/// 合并已有 `tokenUsage` 与新到达的 `usage_update` / 本地转录单步用量，
/// 保证不含 `size` 的记录不会冲掉 `usage_update` 已提供的原生 `modelContextWindow`。
pub(crate) fn merge_token_usage(existing: &Value, incoming: &Value, fallback_model: &str) -> Value {
    let mut merged = incoming.clone();
    // 新到达的原生容量记下所属模型，供后续判断本地转录默认表值是否属于同一模型。
    if merged["modelContextWindowSource"]["kind"] == "native"
        && merged["modelContextWindowSource"]["model"].is_null()
        && !fallback_model.trim().is_empty()
    {
        merged["modelContextWindowSource"]["model"] = json!(fallback_model);
    }
    if !merged["modelContextWindow"].is_u64() {
        if existing["modelContextWindow"].as_u64().is_some_and(|w| w > 0) {
            merged["modelContextWindow"] = existing["modelContextWindow"].clone();
            if !existing["modelContextWindowSource"].is_null() {
                merged["modelContextWindowSource"] = existing["modelContextWindowSource"].clone();
            }
        } else if let Some(window) = super::local_store::known_antigravity_context_window(fallback_model) {
            merged["modelContextWindow"] = json!(window);
            merged["modelContextWindowSource"] = json!({"kind": "model-default", "key": fallback_model});
        }
    } else if merged["modelContextWindowSource"]["kind"] == "model-default"
        && existing["modelContextWindowSource"]["kind"] == "native"
        && existing["modelContextWindow"].as_u64().is_some_and(|w| w > 0)
        && native_window_matches_model(
            &existing["modelContextWindowSource"],
            merged["modelContextWindowSource"]["key"].as_str().unwrap_or(fallback_model),
        )
    {
        // 用户要求（2026-12-07）：agy Claude 执行中 ACP 实测 1M，空闲后本地转录同步曾用默认表 200k 覆盖。
        // 同一模型已有原生 `acp.usage_update.size` 时，默认表值无论是否相等都不得覆盖原生容量与来源；
        // 仅在切换到其他模型（原生来源记录的模型不同）时才采用新模型的默认表值。
        merged["modelContextWindow"] = existing["modelContextWindow"].clone();
        merged["modelContextWindowSource"] = existing["modelContextWindowSource"].clone();
    }
    if merged["last"]["totalTokens"].as_u64().is_none()
        && existing["last"]["totalTokens"].as_u64().unwrap_or(0) > 0
    {
        merged["last"] = existing["last"].clone();
    }
    merged
}

/// 判断原生容量来源是否属于指定模型（忽略大小写与 `-high` 等思考深度后缀）；
/// 旧版本持久化的原生来源未记录模型时视为同一模型，优先保留实测值。
fn native_window_matches_model(native_source: &Value, model: &str) -> bool {
    let Some(native_model) = native_source["model"].as_str().filter(|m| !m.trim().is_empty()) else {
        return true;
    };
    let base = |m: &str| super::local_store::split_model_effort(&m.trim().to_ascii_lowercase()).0;
    model.trim().is_empty() || base(native_model) == base(model)
}

/// 将 Antigravity 实例的「上下文大小」设置叠加到输出给前端的 `tokenUsage` 视图上：
/// - 持久化与内存中的 `Conversation::token_usage` 始终保留原生模型窗口，确保调大或清空设置时能恢复原生容量；
/// - 输出到会话编辑区上下文圆圈和会话指标时，取 `min(设置值, 原生窗口)`，避免小窗口模型（如 200k）误显示为 600k。
pub(crate) fn apply_configured_context_window(
    token_usage: &Value,
    fallback_model: &str,
    configured_window: Option<u64>,
) -> Value {
    let Some(configured) = configured_window.filter(|&w| w > 0) else {
        return token_usage.clone();
    };
    if !token_usage.is_object() {
        return token_usage.clone();
    }
    let mut effective = token_usage.clone();
    let native_window = effective["modelContextWindow"]
        .as_u64()
        .filter(|&w| w > 0)
        .or_else(|| super::local_store::known_antigravity_context_window(fallback_model));
    let target = match native_window {
        Some(native) => configured.min(native),
        None => configured,
    };
    let should_override = native_window.is_none_or(|native| target < native);
    if should_override {
        effective["modelContextWindow"] = json!(target);
        effective["modelContextWindowSource"] = match native_window {
            Some(native) => json!({
                "kind": "instance-setting",
                "key": "contextWindow",
                "nativeWindow": native,
            }),
            None => json!({
                "kind": "instance-setting",
                "key": "contextWindow",
            }),
        };
    } else if !effective["modelContextWindow"].is_u64()
        && let Some(native) = native_window
    {
        effective["modelContextWindow"] = json!(native);
        effective["modelContextWindowSource"] =
            json!({"kind": "model-default", "key": fallback_model});
    }
    effective
}

/// 将 ACP `session/request_permission` 映射为 Elves 审批或用户提问请求。
#[derive(Clone)]
pub(crate) struct MappedPermission {
    pub elves_request: Value,
    pub is_user_input: bool,
    pub tool_call_id: String,
    pub options: Vec<(String, String, String)>, // (optionId, kind, name)
}

pub(crate) fn map_permission_request(
    thread_id: &str,
    request_id: &str,
    params: &Value,
) -> MappedPermission {
    let tool_call = &params["toolCall"];
    let tool_call_id = tool_call["toolCallId"]
        .as_str()
        .unwrap_or(request_id)
        .to_owned();
    let title = tool_call["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Antigravity 请求确认");
    let mut seen_option_ids = std::collections::BTreeSet::new();
    let options: Vec<(String, String, String)> = params["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|opt| {
            let id = opt["optionId"].as_str()?.trim();
            if id.is_empty() || !seen_option_ids.insert(id.to_owned()) {
                return None;
            }
            let kind = opt["kind"].as_str().unwrap_or("").trim().to_owned();
            let name = opt["name"].as_str().unwrap_or(id).trim().to_owned();
            Some((id.to_owned(), kind, name))
        })
        .collect();

    // 参考 T3 AntigravityProtocol.ts：toolCallId 以 `interaction_` 开头表示原生交互式提问。
    if tool_call_id.starts_with("interaction_") && !options.is_empty() {
        let question_options: Vec<Value> = options
            .iter()
            .map(|(id, _, name)| {
                json!({
                    "value": id,
                    "label": name,
                    "description": name,
                })
            })
            .collect();
        let elves_request = json!({
            "id": request_id,
            "method": "item/tool/requestUserInput",
            "params": {
                "threadId": thread_id,
                "questions": [{
                    "id": tool_call_id,
                    "header": "Antigravity 提问",
                    "question": title,
                    "options": question_options,
                    "optionsOnly": true,
                }]
            }
        });
        return MappedPermission {
            elves_request,
            is_user_input: true,
            tool_call_id,
            options,
        };
    }

    let raw_input = &tool_call["rawInput"];
    let mut decisions = Vec::new();
    if options
        .iter()
        .any(|(_, kind, _)| kind.starts_with("allow") && kind != "allow_always")
    {
        decisions.push("accept");
    }
    if options.iter().any(|(_, kind, _)| kind == "allow_always") {
        decisions.push("acceptForSession");
    }
    if options.iter().any(|(_, kind, _)| kind.starts_with("reject")) {
        decisions.push("decline");
    }
    decisions.push("cancel");
    if decisions.len() == 1 && !options.is_empty() {
        decisions.insert(0, "accept");
    }
    // agy 1.5.23 对 Ask 规则与 force_ask 钩子收紧了持久授权范围并下发具名选项；
    // 透传 `nativeOptions` 供前端在确认与按钮提示中展示原生作用域并按精确 `optionId` 回传。
    let native_options: Vec<Value> = options
        .iter()
        .filter_map(|(id, kind, name)| {
            let mapped_decision = match kind.as_str() {
                "allow_once" => "accept",
                "allow_always" => "acceptForSession",
                "reject_once" | "reject_always" => "decline",
                _ if kind.starts_with("allow") => "accept",
                _ if kind.starts_with("reject") => "decline",
                _ => return None,
            };
            Some(json!({
                "optionId": id,
                "kind": kind,
                "name": name,
                "decision": mapped_decision,
            }))
        })
        .collect();

    let is_file_edit = tool_call["kind"].as_str() == Some("edit");
    let mut elves_request = if is_file_edit {
        let raw_path = raw_input["Path"]
            .as_str()
            .or_else(|| raw_input["TargetFile"].as_str())
            .or_else(|| raw_input["path"].as_str())
            .or_else(|| {
                tool_call["locations"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|loc| loc["path"].as_str())
            })
            .or_else(|| title.strip_prefix("File ").map(str::trim))
            .unwrap_or("");
        let path = normalize_acp_file_path(raw_path);
        let reason = if path.is_empty() {
            title.to_owned()
        } else {
            format!("修改文件：{path}")
        };
        json!({
            "id": request_id,
            "method": "item/fileChange/requestApproval",
            "params": {
                "threadId": thread_id,
                "path": path,
                "reason": reason,
                "availableDecisions": decisions,
            }
        })
    } else {
        let command = raw_input["CommandLine"]
            .as_str()
            .or_else(|| raw_input["commandLine"].as_str())
            .or_else(|| raw_input["command"].as_str())
            .unwrap_or(title);
        json!({
            "id": request_id,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": thread_id,
                "command": command,
                "reason": title,
                "availableDecisions": decisions,
            }
        })
    };
    if !native_options.is_empty() {
        elves_request["params"]["nativeOptions"] = json!(native_options);
    }
    MappedPermission {
        elves_request,
        is_user_input: false,
        tool_call_id,
        options,
    }
}

/// 将 Elves 用户决策映射为 ACP `RequestPermissionResponse`。
pub(crate) fn build_permission_response(
    mapped: &MappedPermission,
    action: &str,
    payload: &Value,
) -> Value {
    if mapped.is_user_input && action == "answer" {
        // 共享前端与 Claude 一致以 response.answers 提交；ACP 选项提问不支持任意自由文本。
        let answers = payload.get("response").unwrap_or(payload).get("answers").unwrap_or(&Value::Null);
        let selected_val = answers
            .get(&mapped.tool_call_id)
            .and_then(|entry| {
                entry
                    .as_str()
                    .or_else(|| entry["answers"].as_array()?.first()?.as_str())
                    .or_else(|| entry.as_array()?.first()?.as_str())
            })
            .map(str::trim);
        if let Some(val) = selected_val {
            if let Some((opt_id, _, _)) = mapped
                .options
                .iter()
                .find(|(id, _, name)| id == val || name == val)
            {
                return json!({ "outcome": { "outcome": "selected", "optionId": opt_id } });
            }
        }
        return json!({ "outcome": { "outcome": "cancelled" } });
    }

    let decision = payload["decision"].as_str().unwrap_or("cancel");
    if decision == "cancel" {
        return json!({ "outcome": { "outcome": "cancelled" } });
    }
    // 前端按原生选项回传精确 `optionId` 时优先命中对应原生项，并严格按 `kind` 校验权限边界：
    // - `accept` 绝不允许命中 `allow_always`（防止单次批准越权升级为持久授权）；
    // - `acceptForSession` 严格限定为 `allow_always`（防止单次项冒充会话授权）；
    // - `decline` 当存在 `reject_once` 时禁止静默升级为 `reject_always`。
    if let Some(requested_opt_id) = payload["optionId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some((opt_id, kind, _)) = mapped
            .options
            .iter()
            .find(|(id, _, _)| id == requested_opt_id)
    {
        let direction_ok = match decision {
            "accept" => {
                kind == "allow_once"
                    || (kind.starts_with("allow") && kind != "allow_always")
                    || (kind.is_empty()
                        && !mapped
                            .options
                            .iter()
                            .any(|(_, k, _)| k.starts_with("allow") || k.starts_with("reject")))
            }
            "acceptForSession" => kind == "allow_always",
            "decline" => {
                kind == "reject_once"
                    || (kind.starts_with("reject")
                        && (kind != "reject_always"
                            || !mapped.options.iter().any(|(_, k, _)| k == "reject_once")))
            }
            _ => false,
        };
        if direction_ok {
            return json!({ "outcome": { "outcome": "selected", "optionId": opt_id } });
        }
    }
    let target_kind = match decision {
        "accept" => Some("allow_once"),
        "acceptForSession" => Some("allow_always"),
        "decline" => Some("reject_once"),
        _ => None,
    };
    if let Some(kind) = target_kind {
        if let Some((opt_id, _, _)) = mapped.options.iter().find(|(_, k, _)| k == kind) {
            return json!({ "outcome": { "outcome": "selected", "optionId": opt_id } });
        }
        if decision == "accept"
            && let Some((opt_id, _, _)) = mapped
                .options
                .iter()
                .find(|(_, k, _)| k.starts_with("allow") && k != "allow_always")
                .or_else(|| {
                    // 仅当全部选项均未宣告 allow*/reject* kind 时才回退首项；绝不把 accept 越权升级为 allow_always 或误选 reject*。
                    (!mapped
                        .options
                        .iter()
                        .any(|(_, k, _)| k.starts_with("allow") || k.starts_with("reject")))
                    .then(|| mapped.options.first())
                    .flatten()
                })
        {
            return json!({ "outcome": { "outcome": "selected", "optionId": opt_id } });
        }
        if decision == "decline"
            && let Some((opt_id, _, _)) = mapped
                .options
                .iter()
                .find(|(_, k, _)| k.starts_with("reject"))
        {
            return json!({ "outcome": { "outcome": "selected", "optionId": opt_id } });
        }
    }
    json!({ "outcome": { "outcome": "cancelled" } })
}

/// 将 `session/load` 回放通知流组装为历史轮次列表（若 ACP 返回了回放帧）。
pub(crate) fn collect_replay_turns(updates: &[Value], now_ms: u64) -> Vec<Value> {
    let mut turns: Vec<Value> = Vec::new();
    for update in updates {
        let kind = update["sessionUpdate"].as_str().unwrap_or("");
        if matches!(kind, "user_message_chunk" | "user_message") {
            let text = extract_content_text(&update["content"]);
            if text.is_empty() {
                continue;
            }
            // 只有流式分片 `user_message_chunk` 才应追加到同一用户消息泡；
            // 离散完整 `user_message` 即使上一轮未产生助手回复（如中断空轮），也必须另起新轮次。
            let append_user = kind == "user_message_chunk"
                && turns.last().is_some_and(|t| {
                    t["items"]
                        .as_array()
                        .is_some_and(|items| items.len() == 1 && items[0]["type"] == "userMessage")
                });
            if append_user {
                let last = turns.last_mut().unwrap();
                let mut current = last["items"][0]["content"][0]["text"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                current.push_str(&text);
                last["items"][0]["content"][0]["text"] = json!(current);
            } else {
                let turn_id = format!("agy-replay-{}", turns.len() + 1);
                let msg_id = format!("{turn_id}-user");
                // ACP session/load 回放帧不含原生消息时间戳；标记 _agyReplayedWithoutTimestamps，
                // 禁止将回放时钟 now_ms 伪造成历史 userMessage/agentMessage 的 sentAtMs。
                turns.push(json!({
                    "id": turn_id,
                    "status": "completed",
                    "_agyReplayedWithoutTimestamps": true,
                    "items": [{
                        "id": msg_id,
                        "type": "userMessage",
                        "content": [{ "type": "text", "text": text }],
                    }]
                }));
            }
        } else if !turns.is_empty() {
            let last = turns.last_mut().unwrap();
            let _ = apply_session_update(last, update, now_ms);
        }
    }
    for turn in &mut turns {
        finalize_turn_items(turn, false, false, now_ms);
        if let Some(items) = turn["items"].as_array_mut() {
            for item in items.iter_mut() {
                if let Some(obj) = item.as_object_mut() {
                    obj.remove("sentAtMs");
                }
            }
        }
    }
    turns
}

fn estimate_turn_steps(turn: &Value) -> Option<u64> {
    // 与 Codex/Claude 一致，“步”只取真实模型调用次数，不从工具或正文片段推算。
    turn["_acpUsage"]["steps"].as_u64()
}

/// 计算单会话累计统计指标，完整对齐 Elves 输入区左下 `#session-metrics` 字段契约。
pub(crate) fn compute_session_metrics(
    turns: &[Value],
    token_usage: &Value,
    fallback_model: &str,
    now_ms: u64,
) -> Value {
    compute_session_metrics_with_passive(turns, token_usage, fallback_model, now_ms, None)
}

/// 在 `compute_session_metrics` 基础上支持传入当前活跃的被动唤醒 `(turn_id, started_at_ms)`，
/// 使被动唤醒期间的 `durationMs` 按本次唤醒墙钟实时推进（与正文活动耗时同口径），避免冻结在唤醒前旧终态。
pub(crate) fn compute_session_metrics_with_passive(
    turns: &[Value],
    token_usage: &Value,
    fallback_model: &str,
    now_ms: u64,
    passive_wakeup: Option<(&str, u64)>,
) -> Value {
    let mut total_input = Some(0u64);
    let mut total_output = Some(0u64);
    let mut total_cached = Some(0u64);
    let mut total_thought = Some(0u64);
    let mut cumulative_total = Some(0u64);
    let mut has_turn_usage = false;
    let mut session_billing_parts = Vec::new();
    let mut session_billing_complete = true;
    for turn in turns {
        // UI-002：某些轮次有数字不等于覆盖全会话。旧轮缺用量或解析出现缺口时，
        // 保留可确认的本轮明细，但累计不能跳过缺口后继续宣称完整。
        if turn["_agyUsageIncomplete"] == true
            || (!turn["_acpUsage"].is_object() && turn["_agyNoModelUsage"] != true)
        {
            cumulative_total = None;
            total_input = None;
            total_output = None;
            total_cached = None;
            total_thought = None;
            session_billing_complete = false;
        }
        if let Some(u) = turn.get("_acpUsage").filter(|v| v.is_object()) {
            let step_in = super::transcript_metrics::input(u);
            let cached = u["cachedReadTokens"]
                .as_u64()
                .or_else(|| u["cachedInputTokens"].as_u64());
            has_turn_usage = true;
            let add = |sum: Option<u64>, value: Option<u64>| sum.zip(value).and_then(|(s,v)|s.checked_add(v));
            cumulative_total = add(cumulative_total, super::transcript_metrics::total(u));
            total_input = add(total_input, step_in);
            total_output = add(total_output, u["outputTokens"].as_u64());
            total_cached = add(total_cached, cached);
            total_thought = add(total_thought, u["thoughtTokens"].as_u64());
            if session_billing_complete
                && u["billingComplete"] != false
                && let Some(items) = u["billingParts"].as_array()
                && session_billing_parts.len() + items.len() <= crate::session_metrics_cost::MAX_PARTS
            {
                session_billing_parts.extend(items.iter().cloned());
            } else {
                session_billing_complete = false;
            }
        }
    }
    // 新轮次只返回已确认的数据；共享前端在尚无本轮实测值时保留上一轮显示及其原 turnId。
    let Some(turn) = turns.last() else {
        return Value::Null;
    };
    let Some(turn_id) = turn["id"].as_str().filter(|s| !s.is_empty()) else {
        return Value::Null;
    };

    let mut metrics = json!({
        "source": "antigravity-acp",
        "turnId": turn_id,
    });
    if let Some(total) = cumulative_total.filter(|_| has_turn_usage) {
        metrics["totalTokens"] = json!(total);
        // 账号页使用会话累计，输入区使用本轮；分开保存，避免修正本轮缓存时改变账号页统计口径。
        if has_turn_usage {
            metrics["sessionTokens"] = json!({"inputTokens":total_input,"outputTokens":total_output,
                "cachedInputTokens":total_cached,"reasoningTokens":total_thought});
        }
    }
    if cumulative_total.is_none() {
        metrics["totalTokens"] = Value::Null;
        metrics["totalIncomplete"] = json!(true);
    }
    if let Some(steps) = estimate_turn_steps(turn) {
        metrics["steps"] = json!(steps);
    }

    let last_usage = turn.get("_acpUsage").filter(|v| v.is_object());
    let mut turn_out_for_speed = 0u64;
    if let Some(u) = last_usage {
        let turn_cached = u["cachedReadTokens"]
            .as_u64()
            .or_else(|| u["cachedInputTokens"].as_u64());
        let turn_in = super::transcript_metrics::input(u);
        let turn_out = u["outputTokens"].as_u64();
        turn_out_for_speed = turn_out.unwrap_or(0);
        metrics["turnTokens"] = json!(super::transcript_metrics::total(u));
        metrics["inputTokens"] = json!(turn_in);
        metrics["outputTokens"] = json!(turn_out);
        metrics["cachedInputTokens"] = json!(turn_cached);
        if let Some((input,cached)) = turn_in.zip(turn_cached).filter(|(i,c)| *i > 0 && c <= i) {
            metrics["cacheHitRate"] = json!(cached as f64 / input as f64);
        }
    }

    let start_ms = turn["turnStartedAtMs"]
        .as_u64()
        .or_else(|| turn["createdAt"].as_u64())
        .filter(|&t| t > 0);
    let historical = turn["_nativeRequestTimestamps"] == true
        || turn_id.starts_with("agy-local-turn-");
    let first_ms = turn["firstTokenAtMs"].as_u64().filter(|&t| t > 0 && !historical);
    let observed = last_usage.and_then(|u| u["lastResponseObservedAtMs"].as_u64()
        .or_else(|| (u["source"] != "transcript").then(|| u["lastObservedAtMs"].as_u64()).flatten()));
    let completed_ms = turn["turnCompletedAtMs"]
        .as_u64()
        .or_else(|| turn["completedAt"].as_u64())
        .filter(|&t| t > 0 && !historical);
    // 用户要求“本轮耗时”与“速度分母”解耦：
    // - 本轮耗时在执行中按真实墙钟 now_ms 推进（不再停留在末次模型响应时刻），完成后冻结为终态；
    // - 速度优先由下方 apply_turn 按生成耗时计算，缺失可靠生成耗时时回退至 completed_ms.or(observed) 跨度，不随轮询延长分母且不隐藏速度。
    let speed_end_ms = completed_ms.or(observed);
    let duration_end_ms = completed_ms
        .or_else(|| {
            (turn["status"] == "inProgress" && !historical)
                .then_some(now_ms)
                .filter(|&now| start_ms.is_some_and(|start| now > start))
        })
        .or(observed);

    if let (Some(start), Some(first)) = (start_ms, first_ms)
        && first >= start
    {
        metrics["firstTokenMs"] = json!(first - start);
    }
    if let Some((_, started)) = passive_wakeup.filter(|(tid, started)| *tid == turn_id && *started > 0) {
        // 独占被动唤醒分支：时钟回拨时绝不穿透回唤醒前旧主轮耗时，仅 > 0ms 输出与常规分支一致。
        if now_ms > started {
            metrics["durationMs"] = json!(now_ms - started);
        }
    } else if let (Some(start), Some(end)) = (start_ms, duration_end_ms)
        && end >= start
    {
        let duration = end - start;
        if duration > 0 {
            metrics["durationMs"] = json!(duration);
        }
    }
    if let (Some(start), Some(end)) = (start_ms, speed_end_ms)
        && end > start
        && turn_out_for_speed > 0
        && let Some(speed) = crate::generation_metrics::compute_speed(turn_out_for_speed, end - start)
    {
        metrics["tokensPerSecond"] = json!(speed);
    }
    crate::generation_metrics::apply_turn(turn, &mut metrics);

    // 推断缓存过期倒计时（仅基于最后一次真实模型响应时间计算，轮询不会续期）。
    if let Some(u) = last_usage {
        let model = u["model"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_model);
        // 与速度使用同一次真实用量观测；原生请求开始时间不能充当缓存完成时间。
        let observed_at = observed.or(speed_end_ms).filter(|&t| t > 0 && !historical);
        if let Some(at) = observed_at
            && !model.is_empty()
        {
            let cache_evidence = json!({
                "inputTokens": u["inputTokens"].as_u64().unwrap_or(0),
                "cachedInputTokens": u["cachedReadTokens"]
                    .as_u64()
                    .or_else(|| u["cachedInputTokens"].as_u64())
                    .unwrap_or(0),
            });
            // 传入 `"antigravity"` 协议标识以启用 `elves_core::cache_expiry` 中 AGY Gemini 15 分钟默认窗口
            // （Claude 与 GPT 沿用原默认规则不做调整）。
            if let Some(expiry) = elves_core::cache_expiry::infer_cache_expiry(
                "antigravity",
                model,
                &json!({}),
                &cache_evidence,
                at,
                None,
            ) {
                metrics["cacheModel"] = json!(model);
                metrics["cacheObservedAtMs"] = json!(expiry.observed_at_ms);
                metrics["cacheTtlMs"] = json!(expiry.ttl_ms);
                metrics["cacheExpiresAtMs"] = json!(expiry.expires_at_ms);
                metrics["cacheRemainingMs"] = json!(expiry.expires_at_ms.saturating_sub(now_ms));
                metrics["cacheExpirySource"] = json!(expiry.source);
            }
        }
    }

    if token_usage["modelContextWindow"].is_u64() {
        metrics["modelContextWindow"] = token_usage["modelContextWindow"].clone();
    } else if let Some(window) = super::local_store::known_antigravity_context_window(fallback_model) {
        metrics["modelContextWindow"] = json!(window);
    }
    if let Some(usage) = last_usage {
        // ACP 汇总不能代替逐次调用的模型和上下文；无转录明细时仅展示 Token，不猜测费用。
        crate::session_metrics_cost::attach(
            &mut metrics, usage["billingParts"].clone(), usage["billingComplete"] != false,
        );
    }
    crate::session_metrics_cost::attach_session(
        &mut metrics,
        json!(session_billing_parts),
        has_turn_usage && cumulative_total.is_some() && session_billing_complete,
    );
    metrics
}

/// 聚合所有 Antigravity 会话中来自 ACP 的累计 Token 用量（按实例维度）。
pub(crate) fn aggregate_instance_acp_tokens(
    conversations: &BTreeMap<String, Value>,
) -> Value {
    let mut sessions = 0u64;
    let mut input = Some(0u64);
    let mut output = Some(0u64);
    let mut cached = Some(0u64);
    let mut thought = Some(0u64);
    for entry in conversations.values() {
        sessions += 1;
        let totals = entry.get("sessionTokens").filter(|value| value.is_object()).unwrap_or(entry);
        let add = |sum: Option<u64>, key: &str| {
            if entry["totalIncomplete"] == true { None }
            else { sum.zip(totals[key].as_u64()).and_then(|(a,b)| a.checked_add(b)) }
        };
        input = add(input, "inputTokens");
        output = add(output, "outputTokens");
        cached = add(cached, "cachedInputTokens");
        thought = add(thought, "reasoningTokens");
    }
    json!({
        "sessions": sessions,
        "totalTokens": input.zip(output).and_then(|(i,o)| i.checked_add(o)),
        "totalIncomplete": input.is_none() || output.is_none(),
        "inputTokens": input,
        "outputTokens": output,
        "cachedInputTokens": cached,
        "reasoningTokens": thought,
    })
}

#[cfg(test)]
mod generation_tests {
    use super::*;

    #[test]
    fn generation_timing_agy_ignores_tool_results_polling_and_terminal_delay() {
        let mut turn = json!({"id":"turn","status":"inProgress","items":[],
            "_generationTiming":crate::generation_metrics::GenerationTiming::new("turn")});
        let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
        apply_session_update(&mut turn, &chunk("agent_thought_chunk","think"), 1000);
        apply_session_update(&mut turn, &chunk("agent_message_chunk","answer"), 1300);
        // 非终态新 tool_call 到达代表模型刚吐完工具调用参数（工具尚未执行），将尾边界推进至 9000ms 再封口（8000ms）；
        // 随后 9000..30000 的工具执行与下一步首字等待仍完全不计入。
        apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"tool","status":"in_progress"}), 9000);
        apply_session_update(&mut turn, &chunk("agent_message_chunk","next"), 30000);
        apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call_update","toolCallId":"tool","status":"completed"}), 31000);
        apply_session_update(&mut turn, &chunk("agent_message_chunk","done"), 32000);
        finalize_turn_items(&mut turn, false, false, 99999);
        let value = compute_session_metrics(&[turn.clone()], &Value::Null, "", 100000);
        assert_eq!(value["generationDurationMs"], 10000);
        assert_eq!(compute_session_metrics(&[turn], &Value::Null, "", 200000)["generationDurationMs"], 10000);
    }

    #[test]
    fn generation_timing_agy_pairs_visible_steps_and_excludes_silent_tool_steps_and_ahead_transcript() {
        let mut turn = json!({
            "id": "turn",
            "status": "inProgress",
            "turnStartedAtMs": 1_000,
            "items": [],
            "_generationTiming": crate::generation_metrics::GenerationTiming::new("turn"),
        });
        let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
        // 第 1 步（静默纯工具步：无任何思考或正文分片，输出 4000 token）
        apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"silent-1","status":"in_progress"}), 10_000);
        apply_session_update(&mut turn, &json!({"sessionUpdate":"usage_update","used":20_000,"size":1_000_000}), 11_000);
        // 第 2 步（有思考 + 发起工具，4s，输出 400 token）
        apply_session_update(&mut turn, &chunk("agent_thought_chunk", "plan"), 20_000);
        apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"vis-1","status":"in_progress"}), 24_000);
        apply_session_update(&mut turn, &json!({"sessionUpdate":"usage_update","used":30_000,"size":1_000_000}), 25_000);
        // 第 3 步（正在流式输出 39s 尚未封口，但本地转录已抢先落盘该步 6000 token）
        apply_session_update(&mut turn, &chunk("agent_message_chunk", "part1"), 30_000);
        apply_session_update(&mut turn, &chunk("agent_message_chunk", "part2"), 69_000);
        turn["_acpUsage"] = json!({
            "inputTokens": 50_000,
            "outputTokens": 10_400, // 4000 (静默) + 400 (第2步) + 6000 (第3步抢先落盘)
            "cachedReadTokens": 40_000,
            "steps": 3,
            "visibleStreamComplete": true,
            "visibleStreamStepOutputs": [400, 6_000],
            "lastObservedAtMs": 69_000,
            "model": "gemini-4-neon",
        });
        // 运行中：只配对双方都已结算的第 2 步 (400 / 4s = 100 tk/s)，
        // 弹窗生成耗时同步显示 4s（绝不显示 43s 并把第 3 步 6000 token 除进 4s 虚高成 2600 tk/s）。
        let mid = compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 70_000);
        assert_eq!(mid["generationDurationMs"], 4_000);
        assert_eq!(mid["tokensPerSecond"], 100.0);

        // 轮次结束：第 3 步 39s 封口，配对 (400 + 6000) / (4s + 39s) = 6400 / 43s，仍剔除静默第 1 步的 4000 token。
        turn["status"] = json!("completed");
        turn["turnCompletedAtMs"] = json!(70_000);
        finalize_turn_items(&mut turn, false, false, 70_000);
        let done = compute_session_metrics(&[turn], &Value::Null, "gemini-4-neon", 71_000);
        assert_eq!(done["generationDurationMs"], 43_000);
        let expected = 6_400.0 / 43.0;
        assert!((done["tokensPerSecond"].as_f64().unwrap() - expected).abs() < 1e-6);
    }

    #[test]
    fn generation_timing_agy_prompt_summary_never_divides_full_output_by_single_visible_segment() {
        let mut turn = json!({
            "id": "turn-edited",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "turnCompletedAtMs": 29_425,
            "items": [],
            "_generationTiming": crate::generation_metrics::GenerationTiming::new("turn-edited"),
        });
        let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
        // 前 2 步为静默纯工具步（无流式输出），仅第 3 步有 843ms 可见最终回复。
        apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"t1","status":"in_progress"}), 5_000);
        apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"t2","status":"in_progress"}), 15_000);
        apply_session_update(&mut turn, &chunk("agent_message_chunk", "done-1"), 28_150);
        apply_session_update(&mut turn, &chunk("agent_message_chunk", "done-2"), 28_993);
        finalize_turn_items(&mut turn, false, false, 29_425);

        // PromptResponse.usage 先到达：含前 2 步静默工具在内的整轮输出 616，但无 visibleStreamComplete。
        turn["_acpUsage"] = json!({
            "inputTokens": 762_552,
            "outputTokens": 616,
            "cachedReadTokens": 503_961,
            "source": "prompt",
            "promptScope": "single",
            "turnId": "turn-edited",
            "lastObservedAtMs": 29_425,
            "model": "gemini-4-neon",
        });
        let before_transcript = compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 30_000);
        assert_eq!(before_transcript["generationDurationMs"], 843);
        let fallback_tps = before_transcript["tokensPerSecond"].as_f64().unwrap();
        assert!(
            fallback_tps < 50.0,
            "source=prompt 整轮汇总绝不能拿 616 除以单步 843ms 暴涨至 731 tk/s，实际 {fallback_tps}"
        );

        // 转录刷盘提供逐照明细后，按可见步 (256, 843ms) 精确配对。
        turn["_acpUsage"]["source"] = json!("transcript");
        turn["_acpUsage"]["visibleStreamComplete"] = json!(true);
        turn["_acpUsage"]["visibleStreamStepOutputs"] = json!([256]);
        let after_transcript = compute_session_metrics(&[turn], &Value::Null, "gemini-4-neon", 31_000);
        assert_eq!(after_transcript["generationDurationMs"], 843);
        let expected = 256.0 / 0.843;
        assert!((after_transcript["tokensPerSecond"].as_f64().unwrap() - expected).abs() < 1e-6);
    }

    #[test]
    fn generation_timing_agy_does_not_time_imported_full_messages_or_incomplete_restarts() {
        let mut old = json!({"id":"old","items":[]});
        apply_session_update(&mut old, &json!({"sessionUpdate":"agent_message","content":{"type":"text","text":"history"}}), 1000);
        assert!(compute_session_metrics(&[old], &Value::Null, "", 10000)["generationDurationMs"].is_null());
        let mut current = json!({"id":"current","items":[],
            "_generationTiming":crate::generation_metrics::GenerationTiming::new("current")});
        apply_session_update(&mut current, &json!({"sessionUpdate":"agent_message_chunk","content":{"text":"x"}}), 1000);
        crate::generation_metrics::update_turn(&mut current, |timing| timing.disconnect());
        finalize_turn_items(&mut current, false, true, 9000);
        assert!(compute_session_metrics(&[current], &Value::Null, "", 10000)["generationDurationMs"].is_null());
    }
}

#[cfg(test)]
mod metrics_tests {
    use super::*;

    #[test]
    fn agy_metrics_missing_old_turn_keeps_current_usage_but_not_false_total() {
        let turns = vec![json!({"id":"old","items":[{"type":"userMessage"}]}),
            json!({"id":"current","_acpUsage":{"inputTokens":210,"cachedReadTokens":45,
                "outputTokens":25,"totalTokens":280}})];
        let metrics = compute_session_metrics(&turns, &Value::Null, "", 1000);
        assert_eq!(metrics["turnTokens"], 280);
        assert!(metrics["totalTokens"].is_null());
        assert_eq!(metrics["totalIncomplete"], true);
        let aggregate = aggregate_instance_acp_tokens(&BTreeMap::from([("session".into(), metrics)]));
        assert!(aggregate["totalTokens"].is_null(), "实例本地汇总不能把未知会话补零");
        assert_eq!(aggregate["totalIncomplete"], true);
    }

    #[test]
    fn agy_metrics_context_updates_are_not_billable_tokens_or_model_steps() {
        let usage = normalize_usage_update(&json!({"used": 12000, "size": 100000})).unwrap();
        let turns = vec![json!({"id":"current","status":"inProgress","turnStartedAtMs":1000,
            "items":[{"type":"agentMessage","text":"native output"},{"type":"commandExecution","id":"tool"}]})];
        let metrics = compute_session_metrics(&turns, &usage, "gemini-4-neon", 3000);
        assert!(metrics["totalTokens"].is_null(), "上下文占用不能充当累计 Token");
        assert!(metrics["steps"].is_null(), "正文和工具数量不能推算模型调用次数");
    }

    #[test]
    fn agy_metrics_live_speed_uses_observed_usage_time_instead_of_poll_time() {
        let turn = json!({"id":"current","status":"inProgress","turnStartedAtMs":1000,
            "firstTokenAtMs":1200,"_acpUsage":{"inputTokens":100,"outputTokens":60,
                "cachedReadTokens":20,"lastObservedAtMs":3000,"model":"gemini-4-neon","steps":1}});
        let first = compute_session_metrics(&[turn.clone()], &Value::Null, "", 4000);
        let later = compute_session_metrics(&[turn], &Value::Null, "", 9000);
        assert_eq!(first["tokensPerSecond"], 30.0);
        assert_eq!(later["tokensPerSecond"], first["tokensPerSecond"], "等待工具或轮询不能改变已观测速度");
        assert_eq!(first["cacheObservedAtMs"], 3000);
        assert_eq!(first["cacheTtlMs"], 900_000, "AGY Gemini 缓存倒计时应为 15 分钟");
        assert_eq!(first["cacheExpiresAtMs"], 3000 + 900_000);
        assert_eq!(later["cacheExpiresAtMs"], first["cacheExpiresAtMs"], "轮询不能延长缓存倒计时");

        let claude_turn = json!({"id":"current-claude","status":"inProgress","turnStartedAtMs":1000,
            "_acpUsage":{"inputTokens":2048,"outputTokens":60,
                "cachedReadTokens":20,"lastObservedAtMs":3000,"model":"claude-sonnet-5-5-high","steps":1}});
        let claude_metrics = compute_session_metrics(&[claude_turn], &Value::Null, "", 4000);
        assert_eq!(claude_metrics["cacheTtlMs"], 300_000, "AGY Claude 缓存倒计时保持 5 分钟不变");
        assert_eq!(claude_metrics["cacheExpiresAtMs"], 3000 + 300_000);
    }

    #[test]
    fn agy_metrics_live_duration_advances_during_wait_and_speed_prefers_generation_time() {
        let mut turn = json!({
            "id": "current",
            "status": "inProgress",
            "turnStartedAtMs": 1_000_000,
            "_acpUsage": {
                "inputTokens": 100_000,
                "outputTokens": 20_000,
                "cachedReadTokens": 90_000,
                "lastObservedAtMs": 1_673_000,
                "model": "gemini-4-neon",
                "steps": 26
            },
            "_generationTiming": crate::generation_metrics::GenerationTiming::new("current"),
            "items": []
        });
        let chunk = |text| json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}});
        apply_session_update(&mut turn, &chunk("part1"), 1_010_000);
        apply_session_update(&mut turn, &chunk("part2"), 1_210_000);
        // 仅携带 {used, size} 的 usage_update 也应封口本步生成耗时（200s），避免后续等待影响速度。
        apply_session_update(&mut turn, &json!({"sessionUpdate":"usage_update","used":120_000,"size":1_000_000}), 1_673_000);
        // 30 分钟后台等待后（总已运行 41m03s = 2_463_000ms）：
        let metrics = compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 3_463_000);
        assert_eq!(metrics["durationMs"], 2_463_000, "运行中本轮耗时应跟随墙钟推进，而非冻结在 11m13s");
        assert_eq!(metrics["generationDurationMs"], 200_000);
        assert_eq!(metrics["tokensPerSecond"], 100.0, "速度应按纯生成耗时 20000 / 200s = 100tk/s 计算");

        // 若新步正在流式输出但尚未结算 outputTokens，速度仍以已封口段（200s）计算，不产生临时稀释。
        apply_session_update(&mut turn, &chunk("streaming"), 3_464_000);
        apply_session_update(&mut turn, &chunk("more"), 3_564_000);
        let during_stream = compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 3_564_000);
        assert_eq!(during_stream["tokensPerSecond"], 100.0);

        // R1-P1-4：主轮终态后进入被动唤醒，durationMs 应按被动唤醒墙钟推进，且 invalidate() 防止用旧生成耗时除以合并 outputTokens 虚高速度。
        turn["status"] = json!("completed");
        turn["turnCompletedAtMs"] = json!(3_600_000);
        finalize_turn_items(&mut turn, false, false, 3_600_000);
        crate::generation_metrics::update_turn(&mut turn, |timing| timing.invalidate());
        turn["_acpUsage"]["outputTokens"] = json!(52_000);
        let passive = compute_session_metrics_with_passive(
            &[turn.clone()],
            &Value::Null,
            "gemini-4-neon",
            4_030_000,
            Some(("current", 4_000_000)),
        );
        assert_eq!(passive["durationMs"], 30_000, "被动唤醒期间应按本次唤醒起点推进墙钟");
        assert!(passive["generationDurationMs"].is_null(), "被动唤醒追加输出后旧生成计时应失效隐藏");
        assert_eq!(passive["tokensPerSecond"], 20.0, "应安全回退至 52000 / 2600s = 20tk/s，绝不隐藏速度");

        // R2-P2-2：被动唤醒时刻相同（0ms）或时钟回拨（now_ms < started）绝不穿透回唤醒前旧主轮耗时。
        let passive_zero = compute_session_metrics_with_passive(
            &[turn.clone()],
            &Value::Null,
            "gemini-4-neon",
            4_000_000,
            Some(("current", 4_000_000)),
        );
        assert!(passive_zero["durationMs"].is_null());
        let passive_skew = compute_session_metrics_with_passive(
            &[turn],
            &Value::Null,
            "gemini-4-neon",
            3_999_000,
            Some(("current", 4_000_000)),
        );
        assert!(passive_skew["durationMs"].is_null(), "时钟回拨不得穿透回旧主轮耗时");
    }

    #[test]
    fn agy_metrics_partial_usage_does_not_invent_cache_hits() {
        let normalized = normalize_usage_update(&json!({"inputTokens":100,"outputTokens":10})).unwrap();
        assert!(normalized["last"]["cachedInputTokens"].is_null());
        assert!(normalized["last"]["totalTokens"].is_null(), "缺失缓存量时不能把输入输出之和当完整总量");
    }

    #[test]
    fn agy_metrics_explicit_zero_context_replaces_the_previous_usage() {
        let old = normalize_usage_update(&json!({"used":1200,"size":10000})).unwrap();
        let zero = normalize_usage_update(&json!({"used":0,"size":10000})).unwrap();
        assert_eq!(merge_token_usage(&old, &zero, "")["last"]["totalTokens"], 0);
        let window_only = normalize_usage_update(&json!({"size":20000})).unwrap();
        assert_eq!(merge_token_usage(&old, &window_only, "")["last"]["totalTokens"], 1200);
    }

    #[test]
    fn agy_metrics_history_timestamps_do_not_claim_stream_latency() {
        let native = super::super::local_store::parse_transcript_jsonl(concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"history\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":100,\"cache_read_tokens\":20,\"output_tokens\":10}\n"
        ), "test");
        let metrics = compute_session_metrics(&native.turns, &native.token_usage, &native.model, 10000);
        assert_eq!(metrics["turnTokens"], 130);
        assert!(metrics["firstTokenMs"].is_null());
        assert!(metrics["durationMs"].is_null());
        assert!(metrics["tokensPerSecond"].is_null());
        assert!(metrics["cacheObservedAtMs"].is_null(), "请求开始时间不能当作缓存写入或读取完成时间");
    }

    #[test]
    fn session_metrics_antigravity_separates_current_turn_and_session_totals() {
        let turns = vec![
            json!({"id":"first","_acpUsage":{"inputTokens":100,"uncachedInputTokens":60,
                "cachedReadTokens":40,"outputTokens":10,"totalTokens":110}}),
            json!({"id":"last","_acpUsage":{"inputTokens":200,"uncachedInputTokens":50,
                "cachedReadTokens":150,"outputTokens":20,"totalTokens":220}}),
        ];
        let metrics = compute_session_metrics(&turns, &Value::Null, "model", 1000);
        assert_eq!(metrics["inputTokens"], 200);
        assert_eq!(metrics["cachedInputTokens"], 150);
        assert_eq!(metrics["turnTokens"], 220);
        assert_eq!(metrics["totalTokens"], 330);
        let aggregate = aggregate_instance_acp_tokens(&BTreeMap::from([("session".into(), metrics)]));
        assert_eq!(aggregate["inputTokens"], 300);
        assert_eq!(aggregate["cachedInputTokens"], 190);
        assert_eq!(aggregate["totalTokens"], 330);
    }

    #[test]
    fn configured_context_window_uses_min_of_setting_and_native_window() {
        let gemini_1m = normalize_usage_update(&json!({"used": 150_000, "size": 1_048_576})).unwrap();
        let capped = apply_configured_context_window(&gemini_1m, "gemini-4-neon-high", Some(600_000));
        assert_eq!(capped["modelContextWindow"], 600_000);
        assert_eq!(capped["modelContextWindowSource"]["kind"], "instance-setting");
        assert_eq!(capped["modelContextWindowSource"]["nativeWindow"], 1_048_576);
        // 清空配置或配置值大于原生窗口时保持原生容量（如 200k 模型不被 600k 设置放大）。
        let restored = apply_configured_context_window(&gemini_1m, "gemini-4-neon-high", None);
        assert_eq!(restored["modelContextWindow"], 1_048_576);
        let claude_200k = normalize_usage_update(&json!({"used": 50_000, "size": 200_000})).unwrap();
        let kept = apply_configured_context_window(&claude_200k, "claude-sonnet-4-6", Some(600_000));
        assert_eq!(kept["modelContextWindow"], 200_000);
        assert_eq!(kept["modelContextWindowSource"]["kind"], "native");
        // 原生未返回 size 时按已知模型默认窗口与设置值取较小值；未知模型直接采用设置值。
        let no_size = json!({"last": {"totalTokens": 30_000}});
        let known_small = apply_configured_context_window(&no_size, "claude-sonnet-4-6", Some(600_000));
        assert_eq!(known_small["modelContextWindow"], 200_000);
        let unknown_model = apply_configured_context_window(&no_size, "custom-unknown-model", Some(600_000));
        assert_eq!(unknown_model["modelContextWindow"], 600_000);
        // 无用量数据时保持 Null，不虚构上下文占用。
        assert!(apply_configured_context_window(&Value::Null, "gemini-4-neon-high", Some(600_000)).is_null());
    }

    #[test]
    fn agy_prompt_response_cumulative_usage_does_not_overwrite_context_occupancy() {
        // 同时出现 used 与 totalTokens 时优先取单次上下文占用 used，不被累计总量遮蔽。
        let mixed = normalize_usage_update(&json!({
            "used": 349_666,
            "totalTokens": 1_727_496,
            "size": 1_048_576,
        }))
        .unwrap();
        assert_eq!(mixed["last"]["totalTokens"], 349_666);
        assert_eq!(mixed["modelContextWindow"], 1_048_576);

        // PromptResponse.usage 为整轮多步累计总和（不含 used/size），不能生成上下文占用覆盖。
        let cumulative_prompt = json!({
            "inputTokens": 14_023,
            "cachedReadTokens": 1_707_895,
            "outputTokens": 5_578,
            "totalTokens": 1_727_496,
        });
        assert!(normalize_context_usage_from_prompt(&cumulative_prompt).is_none());

        // 仅含 size 的回执合并时须保留已有单步占用。
        let size_only = normalize_context_usage_from_prompt(&json!({"size": 1_048_576})).unwrap();
        let kept = merge_token_usage(&mixed, &size_only, "gemini-4-neon");
        assert_eq!(kept["last"]["totalTokens"], 349_666);
        assert_eq!(kept["modelContextWindow"], 1_048_576);

        // 本地转录同窗口默认来源合并时保留原生 acp.usage_update.size 来源标记。
        let from_transcript = json!({
            "last": { "totalTokens": 349_666 },
            "modelContextWindow": 1_048_576,
            "modelContextWindowSource": { "kind": "model-default", "key": "gemini-4-neon" },
        });
        let merged = merge_token_usage(&mixed, &from_transcript, "gemini-4-neon");
        assert_eq!(merged["modelContextWindowSource"]["kind"], "native");
        assert!(!context_usage_display_changed(&mixed, &merged));
    }

    #[test]
    fn agy_claude_native_window_is_not_overwritten_by_transcript_default() {
        // 默认表：第 5 代 Claude 按 agy ACP 实测 1M，旧代 Claude 仍为 200k。
        use super::super::local_store::known_antigravity_context_window as table;
        assert_eq!(table("claude-opus-5-5-high"), Some(1_000_000));
        assert_eq!(table("claude-sonnet-5-5"), Some(1_000_000));
        assert_eq!(table("claude-sonnet-4-6"), Some(200_000));
        assert_eq!(table("claude-3-5-sonnet"), Some(200_000));

        // 执行中收到 ACP 原生容量，记录所属模型。
        let live = normalize_usage_update(&json!({"used": 120_000, "size": 1_000_000})).unwrap();
        let live = merge_token_usage(&Value::Null, &live, "claude-opus-5-5");
        assert_eq!(live["modelContextWindowSource"]["model"], "claude-opus-5-5");

        // 空闲后本地转录同步给出同模型（带思考深度后缀）的不同默认值，仍保留原生 1M。
        let from_transcript = json!({
            "last": { "totalTokens": 130_000 },
            "modelContextWindow": 200_000,
            "modelContextWindowSource": { "kind": "model-default", "key": "claude-opus-5-5-high" },
        });
        let merged = merge_token_usage(&live, &from_transcript, "claude-opus-5-5");
        assert_eq!(merged["modelContextWindow"], 1_000_000);
        assert_eq!(merged["modelContextWindowSource"]["kind"], "native");
        assert_eq!(merged["last"]["totalTokens"], 130_000);

        // 切换到其他模型后，采用新模型的默认值，不沿用旧模型的原生容量。
        let switched = json!({
            "last": { "totalTokens": 10_000 },
            "modelContextWindow": 1_048_576,
            "modelContextWindowSource": { "kind": "model-default", "key": "gemini-4-neon-high" },
        });
        let merged = merge_token_usage(&live, &switched, "gemini-4-neon");
        assert_eq!(merged["modelContextWindow"], 1_048_576);
        assert_eq!(merged["modelContextWindowSource"]["kind"], "model-default");
    }

    #[test]
    fn agy_live_message_timestamps_only_commit_on_completion_and_never_fabricate_on_replay() {
        let mut turn = json!({
            "id": "agy-turn-1",
            "status": "inProgress",
            "turnStartedAtMs": 1_700_000_000_000u64,
            "items": [{
                "id": "agy-turn-1-user",
                "type": "userMessage",
                "content": [{ "type": "text", "text": "查一下" }],
                "sentAtMs": 1_700_000_000_000u64,
            }],
        });

        // 1) 流式首段回复：有 startedAtMs，但未完成前绝不提前写入 sentAtMs。
        let _ = apply_session_update(
            &mut turn,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "先检查" } }),
            1_700_000_001_000,
        );
        assert_eq!(turn["items"][1]["status"], "inProgress");
        assert_eq!(turn["items"][1]["startedAtMs"], 1_700_000_001_000u64);
        assert!(turn["items"][1].get("sentAtMs").is_none());

        // 2) 中途发起工具调用：前序正文转为 completed 并落位 sentAtMs = startedAtMs。
        let _ = apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call-1",
                "kind": "execute",
                "title": "echo ok",
                "status": "in_progress",
            }),
            1_700_000_002_000,
        );
        assert_eq!(turn["items"][1]["status"], "completed");
        assert_eq!(turn["items"][1]["sentAtMs"], 1_700_000_001_000u64);

        // 3) 最终回复流式输出期间无 sentAtMs，轮次收尾后落位为 startedAtMs。
        let _ = apply_session_update(
            &mut turn,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "已完成" } }),
            1_700_000_003_500,
        );
        assert_eq!(turn["items"][3]["status"], "inProgress");
        assert!(turn["items"][3].get("sentAtMs").is_none());

        finalize_turn_items(&mut turn, false, false, 1_700_000_005_000);
        assert_eq!(turn["items"][3]["status"], "completed");
        assert_eq!(turn["items"][3]["sentAtMs"], 1_700_000_003_500u64);
        assert_eq!(turn["items"][3]["completedAtMs"], 1_700_000_005_000u64);

        // 4) ACP session/load 回放不含原生时间戳：即使中途经历工具切换与收尾，也绝不写入回放时钟 now_ms。
        let replayed = collect_replay_turns(
            &[
                json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "历史问题" } }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "过渡说明" } }),
                json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "kind": "read", "title": "read", "status": "completed" }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "最终结论" } }),
            ],
            1_799_999_999_000,
        );
        assert_eq!(replayed.len(), 1);
        assert_eq!(replayed[0]["_agyReplayedWithoutTimestamps"], true);
        for item in replayed[0]["items"].as_array().unwrap() {
            assert!(
                item.get("sentAtMs").is_none(),
                "ACP 回放轮次项 {} 不应伪造 sentAtMs",
                item["id"]
            );
        }
    }

    #[test]
    fn acp_error_chunk_splits_into_standalone_error_item_without_merging_into_reply() {
        let mut turn = json!({
            "id": "agy-turn-err-split",
            "status": "inProgress",
            "turnStartedAtMs": 1_700_000_000_000u64,
            "items": [{
                "id": "agy-turn-err-split-user",
                "type": "userMessage",
                "content": [{ "type": "text", "text": "启动多轮subagent" }],
                "sentAtMs": 1_700_000_000_000u64,
            }],
        });

        let _ = apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "\n\n第 1 轮后端与前端双路对抗审查 subagent 已并行启动，等待审查结果返回。"
                }
            }),
            1_700_000_001_000,
        );
        assert_eq!(turn["items"][1]["type"], "agentMessage");
        assert_eq!(turn["items"][1]["status"], "inProgress");

        // 官方 agy acp 将错误步骤包装为 `\n⚠ %s\n` 经 agent_message_chunk 下发：
        // 必须先收尾前序正文并拆出独立 error 项，绝不能拼进上一条回复末尾。
        let err_msg = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
        let err_effect = apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": format!("\n⚠ {err_msg}\n") }
            }),
            1_700_000_460_000,
        );
        assert_eq!(err_effect.closed_items.len(), 1);
        assert_eq!(err_effect.closed_items[0]["id"], "agy-msg-2");
        assert_eq!(err_effect.closed_items[0]["status"], "completed");
        assert_eq!(err_effect.closed_items[0]["sentAtMs"], 1_700_000_001_000u64);
        assert_eq!(
            turn["items"][1]["text"],
            "\n\n第 1 轮后端与前端双路对抗审查 subagent 已并行启动，等待审查结果返回。"
        );
        assert_eq!(err_effect.changed_items.len(), 1);
        assert_eq!(turn["items"][2]["id"], "agy-error-3");
        assert_eq!(turn["items"][2]["type"], "error");
        assert_eq!(turn["items"][2]["source"], "antigravity");
        assert_eq!(turn["items"][2]["message"], err_msg);
        assert_eq!(turn["items"][2]["nativeMessage"], err_msg);
        assert_eq!(turn["items"][2]["recordedAtMs"], 1_700_000_460_000u64);

        // 报错之后若自动重试恢复并产出新正文，须新建独立 agentMessage，且普通正文中的 `⚠` 不得误判为报错帧。
        let _ = apply_session_update(
            &mut turn,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "已恢复，注意：" } }),
            1_700_000_465_000,
        );
        let _ = apply_session_update(
            &mut turn,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "⚠ 请核对代理区域" } }),
            1_700_000_466_000,
        );
        assert_eq!(turn["items"][3]["id"], "agy-msg-4");
        assert_eq!(turn["items"][3]["type"], "agentMessage");
        assert_eq!(turn["items"][3]["text"], "已恢复，注意：⚠ 请核对代理区域");

        // ACP session/load 回放中的错误帧同样拆为独立 error 项，且不伪造 recordedAtMs。
        let replayed = collect_replay_turns(
            &[
                json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "继续" } }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "处理中" } }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("\n⚠ {err_msg}\n") } }),
            ],
            1_799_999_999_000,
        );
        assert_eq!(replayed[0]["items"][1]["type"], "agentMessage");
        assert_eq!(replayed[0]["items"][1]["text"], "处理中");
        assert_eq!(replayed[0]["items"][2]["type"], "error");
        assert_eq!(replayed[0]["items"][2]["message"], err_msg);
        assert!(replayed[0]["items"][2].get("recordedAtMs").is_none());
    }

    #[test]
    fn edit_file_multi_edits_and_multi_diff_hunks_merge_per_path() {
        // 1) agy 1.5.22 `edit_file` Edits 数组兜底/本地转录投影
        let changes = build_changes_from_tool_input(
            "edit_file",
            &json!({
                "Path": "/repo/src/lib.rs",
                "Edits": [
                    { "Target": "let a = 1;\n", "Replacement": "let a = 2;\n" },
                    { "Target": "let b = 3;\n", "Replacement": "let b = 4;\n" }
                ]
            }),
        );
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0]["path"], "/repo/src/lib.rs");
        assert_eq!(changes[0]["kind"], "update");
        let diff = changes[0]["diff"].as_str().unwrap();
        assert!(diff.contains("-let a = 1;") && diff.contains("+let a = 2;"), "{diff}");
        assert!(diff.contains("-let b = 3;") && diff.contains("+let b = 4;"), "{diff}");

        // 2) agy 1.5.22 ACP `content` 为同一路径下发多个 diff hunk 时须合并为单条路径变更
        let (merged, from_content) = extract_tool_diffs(
            &json!([
                { "type": "diff", "path": "/repo/src/lib.rs", "oldText": "foo\n", "newText": "bar\n" },
                { "type": "diff", "path": "/repo/src/lib.rs", "oldText": "baz\n", "newText": "qux\n" },
                { "type": "diff", "path": "/repo/src/other.rs", "oldText": "x\n", "newText": "y\n" }
            ]),
            &json!([]),
            &json!({ "Path": "/repo/src/lib.rs", "Edits": [] }),
            "edit_file",
        );
        assert!(from_content);
        assert_eq!(merged.len(), 2, "同路径多个 diff hunk 应合并为一条变更");
        assert_eq!(merged[0]["path"], "/repo/src/lib.rs");
        let merged_diff = merged[0]["diff"].as_str().unwrap();
        assert!(merged_diff.contains("-foo") && merged_diff.contains("+bar"), "{merged_diff}");
        assert!(merged_diff.contains("-baz") && merged_diff.contains("+qux"), "{merged_diff}");
        assert_eq!(merged[1]["path"], "/repo/src/other.rs");
    }

    #[test]
    fn permission_request_exposes_native_options_and_honors_explicit_option_id() {
        let mapped = map_permission_request(
            "antigravity-t1",
            "req-1",
            &json!({
                "toolCall": {
                    "toolCallId": "call-1",
                    "kind": "execute",
                    "title": "Run git status",
                    "rawInput": { "CommandLine": "git status" }
                },
                "options": [
                    { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
                    { "optionId": "allow_session", "kind": "allow_always", "name": "Allow for this conversation" },
                    { "optionId": "allow_rule", "kind": "allow_always", "name": "Always allow git status" },
                    { "optionId": "reject_once", "kind": "reject_once", "name": "Deny" }
                ]
            }),
        );
        let native_opts = mapped.elves_request["params"]["nativeOptions"]
            .as_array()
            .expect("应透传 nativeOptions");
        assert_eq!(native_opts.len(), 4);
        assert_eq!(native_opts[1]["optionId"], "allow_session");
        assert_eq!(native_opts[2]["name"], "Always allow git status");

        // 指定第二个 allow_always 的 optionId 时应精确返回该项，而非退回第一个 allow_always。
        let resp = build_permission_response(
            &mapped,
            "approve",
            &json!({ "decision": "acceptForSession", "optionId": "allow_rule" }),
        );
        assert_eq!(resp["outcome"]["outcome"], "selected");
        assert_eq!(resp["outcome"]["optionId"], "allow_rule");

        // 方向冲突时不得误选（例如 decline 带 allow_once 的 optionId）。
        let mismatched = build_permission_response(
            &mapped,
            "approve",
            &json!({ "decision": "decline", "optionId": "allow_once" }),
        );
        assert_eq!(mismatched["outcome"]["optionId"], "reject_once");

        // cancel 必须优先返回 cancelled。
        let cancelled = build_permission_response(
            &mapped,
            "approve",
            &json!({ "decision": "cancel", "optionId": "allow_once" }),
        );
        assert_eq!(cancelled["outcome"]["outcome"], "cancelled");

        // 严禁权限边界越权：accept 携带 allow_always 必须回落到 allow_once；acceptForSession 携带 allow_once 必须回落到 allow_always。
        let escalated_accept = build_permission_response(
            &mapped,
            "approve",
            &json!({ "decision": "accept", "optionId": "allow_session" }),
        );
        assert_eq!(escalated_accept["outcome"]["optionId"], "allow_once");
        let downgraded_session = build_permission_response(
            &mapped,
            "approve",
            &json!({ "decision": "acceptForSession", "optionId": "allow_once" }),
        );
        assert_eq!(downgraded_session["outcome"]["optionId"], "allow_session");

        // reject_always 排在 reject_once 之前且包含重复 optionId 时：去重且 decline 不得静默升级为 reject_always。
        let mapped_reject_order = map_permission_request(
            "antigravity-t1",
            "req-2",
            &json!({
                "toolCall": {
                    "toolCallId": "call-2",
                    "kind": "execute",
                    "title": "Run rm",
                    "rawInput": { "CommandLine": "rm -rf tmp" }
                },
                "options": [
                    { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
                    { "optionId": "allow_once", "kind": "allow_once", "name": "Duplicate" },
                    { "optionId": "reject_always", "kind": "reject_always", "name": "Always deny" },
                    { "optionId": "reject_once", "kind": "reject_once", "name": "Deny once" }
                ]
            }),
        );
        assert_eq!(mapped_reject_order.options.len(), 3, "重复 optionId 必须去重");
        let safe_decline = build_permission_response(
            &mapped_reject_order,
            "approve",
            &json!({ "decision": "decline", "optionId": "reject_always" }),
        );
        assert_eq!(
            safe_decline["outcome"]["optionId"], "reject_once",
            "存在 reject_once 时 decline 不得静默升级为 reject_always"
        );

        // 仅有 allow_always + reject_once（无 allow_once）时，单次 accept 必须取消，绝不得越权落入 allow_always 或误选 reject_once。
        let only_always = map_permission_request(
            "antigravity-t1",
            "req-3",
            &json!({
                "toolCall": { "toolCallId": "call-3", "kind": "execute", "title": "Run cmd" },
                "options": [
                    { "optionId": "allow_rule", "kind": "allow_always", "name": "Always allow" },
                    { "optionId": "reject_once", "kind": "reject_once", "name": "Deny" }
                ]
            }),
        );
        let blocked_escalation = build_permission_response(
            &only_always,
            "approve",
            &json!({ "decision": "accept" }),
        );
        assert_eq!(
            blocked_escalation["outcome"]["outcome"], "cancelled",
            "缺少 allow_once 时 accept 绝不得回退到 allow_always"
        );
        let only_reject = map_permission_request(
            "antigravity-t1",
            "req-4",
            &json!({
                "toolCall": { "toolCallId": "call-4", "kind": "execute", "title": "Run cmd" },
                "options": [
                    { "optionId": "reject_once", "kind": "reject_once", "name": "Deny" }
                ]
            }),
        );
        let blocked_wrong_dir = build_permission_response(
            &only_reject,
            "approve",
            &json!({ "decision": "accept" }),
        );
        assert_eq!(
            blocked_wrong_dir["outcome"]["outcome"], "cancelled",
            "仅有 reject_once 时 accept 绝不得回退选中 reject_once"
        );
    }

    #[test]
    fn multi_hunk_diff_overflow_clears_entire_diff_and_advances_line_starts_monotonically() {
        // 1) 单 hunk 超 512 KiB 时，即使同文件另有 1 行小修改，也不得产出残缺 diff。
        let huge = "a".repeat(MAX_PROJECTED_DIFF_BYTES + 1024);
        let (overflow_first, _) = extract_tool_diffs(
            &json!([
                { "type": "diff", "path": "/repo/big.txt", "oldText": "old", "newText": huge },
                { "type": "diff", "path": "/repo/big.txt", "oldText": "x", "newText": "y" }
            ]),
            &Value::Null,
            &json!({ "Path": "/repo/big.txt", "Edits": [] }),
            "edit_file",
        );
        assert_eq!(overflow_first[0]["diff"], "", "首 hunk 超限时整文件 diff 必须安全置空");

        let (overflow_second, _) = extract_tool_diffs(
            &json!([
                { "type": "diff", "path": "/repo/big.txt", "oldText": "x", "newText": "y" },
                { "type": "diff", "path": "/repo/big.txt", "oldText": "old", "newText": huge }
            ]),
            &Value::Null,
            &json!({ "Path": "/repo/big.txt", "Edits": [] }),
            "edit_file",
        );
        assert_eq!(overflow_second[0]["diff"], "", "后续 hunk 超限时整文件 diff 必须安全置空");

        let edits_overflow = build_changes_from_tool_input(
            "edit_file",
            &json!({
                "Path": "/repo/big.txt",
                "Edits": [
                    { "Target": "x", "Replacement": "y" },
                    { "Target": "old", "Replacement": huge }
                ]
            }),
        );
        assert_eq!(edits_overflow[0]["diff"], "", "Edits 任一 hunk 超限时 diff 必须安全置空");

        // 2) 同文件多段 edit_file 合成基准行号必须单调递增并保留至少 1 行未触及间隔，避免跨 hunk 抵消。
        let edits_multi = build_changes_from_tool_input(
            "edit_file",
            &json!({
                "Path": "/repo/src/a.rs",
                "Edits": [
                    { "Target": "a", "Replacement": "a\nx" },
                    { "Target": "x", "Replacement": "" }
                ]
            }),
        );
        let diff_str = edits_multi[0]["diff"].as_str().unwrap();
        let headers: Vec<&str> = diff_str.lines().filter(|l| l.starts_with("@@ ")).collect();
        assert_eq!(headers.len(), 2, "{diff_str}");
        assert!(headers[0].starts_with("@@ -1,"), "{headers:?}");
        assert!(headers[1].starts_with("@@ -3,"), "第二个 hunk 行号必须预留 1 行未触及原始行间隔：{headers:?}");

        // 3) 失败/中断的多段 edit_file（仅提供 Edits 数组）降级为 dynamicToolCall 时必须保留 edit_file 工具名并归一化路径。
        let failed_edit = project_tool_call(
            "agy-tool-edit-fail",
            None,
            &json!({
                "toolCallId": "edit-fail",
                "kind": "edit",
                "title": "File /E:/repo/src/a.rs",
                "status": "failed",
                "rawInput": {
                    "Path": "/E:/repo/src/a.rs",
                    "Edits": [{ "Target": "old", "Replacement": "new" }]
                }
            }),
            1000,
        );
        assert_eq!(failed_edit["type"], "dynamicToolCall");
        assert_eq!(failed_edit["tool"], "edit_file");
        assert_eq!(failed_edit["arguments"]["Path"], r"E:\repo\src\a.rs");
    }

    #[test]
    fn run_workflow_emits_related_threads_changed_on_in_progress_and_terminal_transitions() {
        let mut turn = json!({ "id": "turn-1", "items": [] });
        let start_effect = apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "wf-1",
                "title": "run_workflow",
                "status": "in_progress",
                "rawInput": { "Description": "fan out" }
            }),
            1000,
        );
        assert!(
            start_effect.related_threads_changed,
            "run_workflow 进入 inProgress 时必须发出 related_threads_changed"
        );
        let dup_effect = apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "wf-1",
                "title": "run_workflow",
                "status": "in_progress"
            }),
            1100,
        );
        assert!(
            !dup_effect.related_threads_changed,
            "run_workflow 同状态重复更新不重复刷屏"
        );
        let fail_effect = apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "wf-1",
                "title": "run_workflow",
                "status": "failed"
            }),
            1200,
        );
        assert!(
            fail_effect.related_threads_changed,
            "run_workflow 转为 failed 终态时也必须发出 related_threads_changed"
        );
    }

    #[test]
    fn normalize_available_commands_filters_goal_compact_and_fork() {
        let out = normalize_available_commands(&[
            json!({ "name": "goal", "description": "Set goal" }),
            json!({ "name": "compact", "description": "Compact context" }),
            json!({ "name": "/fork", "description": "Fork chat" }),
            json!({ "name": "FORK", "description": "Fork chat uppercase" }),
            json!({ "name": "review", "description": "Code review", "input": { "hint": "[path]" } }),
        ]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["name"], "review");
        assert_eq!(out[0]["argumentHint"], "[path]");
    }
}
