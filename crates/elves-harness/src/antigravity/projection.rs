//! Antigravity ACP 协议载荷与 Elves 会话模型的纯映射函数。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use elves_protocol_types::{ItemMapMut, ItemMut, ItemRef, PayloadRef, TurnMut, TurnRef};
use serde_json::{Value, json};

use super::super::ApiError;
pub(crate) use super::media::PromptCapabilities;

fn attach_acp_tool_meta(
    item: &mut Value,
    kind: &str,
    title: &str,
    raw_input: Value,
    raw_output: Value,
) {
    let mut item_mut = ItemMut::new(item);
    item_mut.set_acp_kind(kind);
    item_mut.set_acp_title(title);
    item_mut.set_acp_raw_input(raw_input);
    item_mut.set_acp_raw_output(raw_output);
}

/// 若工具条目 `contentItems` 恰好为单条非空文本项 `[{"type":"text","text":T}]`，返回该文本引用。
/// 供 M6 终态 `dynamicToolCall` 去重后，在迟到更新、子代理读取与 `task_notices` 中无损回退读取。
pub(super) fn single_text_content_item(item: &Value) -> Option<&str> {
    let items = item.get("contentItems")?.as_array()?;
    if items.len() != 1 {
        return None;
    }
    let only = &items[0];
    if only.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    only.get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// 判断单条 `dynamicToolCall` 是否包含可安全去重的冗余副本（MEM-001 M6）：
/// 仅当所属轮次与条目均已终结、且 `contentItems` 为唯一非空文本 `T` 时，检查 `_acpRawOutput` 与 `result.text`
/// 是否与 `T` 逐字一致，避免无变化轮次触发写时复制。
pub(super) fn turn_has_redundant_settled_dynamic_tool_text(turn: &Value) -> bool {
    if !matches!(
        turn.get("status").and_then(Value::as_str),
        Some("completed" | "failed" | "interrupted")
    ) {
        return false;
    }
    let Some(items) = turn.get("items").and_then(Value::as_array) else {
        return false;
    };
    items
        .iter()
        .any(dynamic_tool_item_has_redundant_settled_text)
}

fn raw_output_matches_settled_text(raw: &Value, text: &str) -> bool {
    raw.as_str() == Some(text)
        || ((raw.is_object() || raw.is_array())
            && serde_json::to_string_pretty(raw).ok().as_deref() == Some(text))
}

fn dynamic_tool_item_has_redundant_settled_text(item: &Value) -> bool {
    if item.get("type").and_then(Value::as_str) != Some("dynamicToolCall")
        || !matches!(
            item.get("status").and_then(Value::as_str),
            Some("completed" | "failed" | "interrupted")
        )
    {
        return false;
    }
    let Some(text) = single_text_content_item(item) else {
        return false;
    };
    let raw_dup = ItemRef::new(item)
        .acp_raw_output()
        .is_some_and(|raw| raw_output_matches_settled_text(raw, text));
    let result_dup = item
        .get("result")
        .and_then(Value::as_object)
        .is_some_and(|obj| obj.len() == 1 && obj.get("text").and_then(Value::as_str) == Some(text));
    raw_dup || result_dup
}

/// MEM-001 M6 终态工具结果去重：对已终结轮次中已终结的 `dynamicToolCall`，
/// 保留唯一文本真源 `contentItems[0].text`，移除逐字重复的 `_acpRawOutput` 与仅含 `text` 的 `result`。
/// 返回实际移除的冗余字段总数。
pub(super) fn dedup_settled_dynamic_tool_calls_in_turn(turn: &mut Value) -> usize {
    if !matches!(
        turn.get("status").and_then(Value::as_str),
        Some("completed" | "failed" | "interrupted")
    ) {
        return 0;
    }
    let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) else {
        return 0;
    };
    dedup_settled_dynamic_tool_items(items)
}

fn dedup_settled_dynamic_tool_items(items: &mut [Value]) -> usize {
    let mut removed = 0usize;
    for item in items.iter_mut() {
        if item.get("type").and_then(Value::as_str) != Some("dynamicToolCall")
            || !matches!(
                item.get("status").and_then(Value::as_str),
                Some("completed" | "failed" | "interrupted")
            )
        {
            continue;
        }
        let Some(text) = single_text_content_item(item).map(str::to_owned) else {
            continue;
        };
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let mut item_map = ItemMapMut::new(obj);
        let raw_dup = item_map
            .acp_raw_output()
            .is_some_and(|raw| raw_output_matches_settled_text(raw, text.as_str()));
        if raw_dup && item_map.remove_acp_raw_output().is_some() {
            removed += 1;
        }
        let result_dup = obj
            .get("result")
            .and_then(Value::as_object)
            .is_some_and(|res| {
                res.len() == 1 && res.get("text").and_then(Value::as_str) == Some(text.as_str())
            });
        if result_dup && obj.remove("result").is_some() {
            removed += 1;
        }
    }
    removed
}

/// 归一化 `session/list` 或只读本地索引返回的 cwd：
/// - 仅在带 `file://`（不区分大小写）或 `/<drive>%3a` / `/<drive>:/` 等 URI 形态时做百分号解码，保证对已归一化路径幂等，不破坏目录名里的字面 `%20` 等片段；
/// - 兼容 `file://localhost/...`、Windows UNC `file://server/share/...` 以及 POSIX/WSL 路径；
/// - 拒绝包含 `\0` 的非法路径。
pub(crate) fn normalize_acp_cwd(raw: &str, is_wsl: bool) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return String::new();
    }
    let has_file_scheme = trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("file://");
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
        let path_part =
            if after_scheme.len() >= 10 && after_scheme[..10].eq_ignore_ascii_case("localhost/") {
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
        } else if after_scheme.len() >= 10 && after_scheme[..10].eq_ignore_ascii_case("localhost/")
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
/// POSIX / WSL 绝对路径（含 `file:///home/...`、`file://localhost/home/...`）保留前导 `/`；
/// Windows UNC `file://server/share/...` 还原为 `\\server\share\...`。
pub(crate) fn normalize_acp_file_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let has_uri_prefix = trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("file://");
    let has_encoded_drive = trimmed.len() >= 5
        && trimmed.as_bytes()[0] == b'/'
        && trimmed.as_bytes()[1].is_ascii_alphabetic()
        && trimmed.as_bytes()[2..5].eq_ignore_ascii_case(b"%3a");
    let decoded = if has_uri_prefix || has_encoded_drive {
        percent_decode(trimmed)
    } else {
        trimmed.to_owned()
    };
    if has_uri_prefix {
        let after_scheme = &decoded[7..];
        let local_path = if let Some(rest) = after_scheme.strip_prefix('/') {
            // `file:///C:/...` -> `C:/...`；`file:///home/...` -> `/home/...`
            if rest.len() >= 2
                && rest.as_bytes()[0].is_ascii_alphabetic()
                && rest.as_bytes()[1] == b':'
            {
                let drive = (rest.as_bytes()[0] as char).to_ascii_uppercase();
                let tail = rest[1..].replace('/', "\\");
                return format!("{drive}{tail}");
            }
            return format!("/{rest}");
        } else if after_scheme.len() >= 10 && after_scheme[..10].eq_ignore_ascii_case("localhost/")
        {
            let rest = &after_scheme[10..];
            if rest.len() >= 2
                && rest.as_bytes()[0].is_ascii_alphabetic()
                && rest.as_bytes()[1] == b':'
            {
                let drive = (rest.as_bytes()[0] as char).to_ascii_uppercase();
                let tail = rest[1..].replace('/', "\\");
                return format!("{drive}{tail}");
            }
            return format!("/{rest}");
        } else if let Some((host, rest)) = after_scheme.split_once('/')
            && !host.is_empty()
        {
            return format!("\\\\{}\\{}", host, rest.replace('/', "\\"));
        } else {
            after_scheme
        };
        return local_path.to_owned();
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

/// 1.5.28 新增能力最低版本门槛：
/// - `agy login` / `agy login --status` / `agy logout` 顶层认证子命令；
/// - `agy acp` `session/fork` 按轮次分叉（`_meta.jetbrains.air.fork.messageId`）。
pub(crate) const AGY_1_5_28_MIN_VERSION: (u64, u64, u64) = (1, 5, 28);

/// 判断 `agy acp` 版本是否支持运行中直接以 `session/prompt` 引导（1.5.0+）。
pub(crate) fn supports_prompt_steering(init: &Value) -> bool {
    let Some((major, minor, _)) = init["agentInfo"]["version"]
        .as_str()
        .and_then(crate::instance_settings::runtime::parse_semver_display)
        .map(|(ver, _)| ver)
    else {
        return false;
    };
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

/// 判断 `agy acp` 是否支持按早期历史轮次分叉（`sessionCapabilities.fork` 且 `agentInfo.version >= 1.5.28`）。
/// 官方 1.5.28 在 `agent_message_chunk`/`agent_thought_chunk` 下发 `step-<N>` 格式的 `messageId`，
/// 并在 `session/fork` 中接受 `_meta.jetbrains.air.fork.messageId`，但未在 `agentCapabilities` 新增独立能力开关。
pub(crate) fn supports_session_fork_at_turn(init: &Value) -> bool {
    supports_session_fork(init)
        && init["agentInfo"]["version"]
            .as_str()
            .and_then(crate::instance_settings::runtime::parse_semver_display)
            .map(|(ver, _)| ver)
            .is_some_and(|ver| ver >= AGY_1_5_28_MIN_VERSION)
}

/// 从持久化的 `CachedCatalog.agent_info` 判定该实例是否支持 `agy 1.5.28+` 历史轮次分叉。
pub(crate) fn agent_info_supports_1_5_28(agent_info: &Value) -> Option<bool> {
    agent_info["version"]
        .as_str()
        .and_then(crate::instance_settings::runtime::parse_semver_display)
        .map(|(ver, _)| ver >= AGY_1_5_28_MIN_VERSION)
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
    let model_opt = config_options
        .iter()
        .find(|opt| opt["id"] == "model" || opt["category"] == "model");
    let thought_opt = config_options
        .iter()
        .find(|opt| opt["category"] == "thought_level" || opt["id"] == "thought_level");
    let mode_opt = config_options
        .iter()
        .find(|opt| opt["category"] == "mode" || opt["id"] == "mode");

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

/// 面向 ACP `session/prompt` 与本地 `userMessage` 存储的统一构造结果。
#[derive(Clone, Debug)]
pub(crate) struct BuiltPrompt {
    /// 实际发往 `agy acp` `session/prompt` 的 `ContentBlock[]`。
    pub blocks: Vec<Value>,
    /// 实际发往 `agy acp` 的文本正文（不含已直传多模态文件路径，仅含干净正文 + 回退文件路径）。
    pub acp_text: Option<String>,
    /// 本次走 ACP 原生多模态直传的暂存文件条目（`{ kind, name, path, size }`）。
    pub inline_files: Vec<Value>,
}

/// 快速校验 Antigravity 输入载荷（用于排队编辑与 `/rewind` 前置核验，避免提前执行耗时图片压缩）。
pub(crate) fn validate_prompt_inputs(payload: &Value, supports_image: bool) -> anyhow::Result<()> {
    validate_prompt_inputs_with_caps(
        payload,
        PromptCapabilities {
            image: supports_image,
            audio: true,
            embedded_context: true,
        },
    )
}

/// 与外部非图媒体共存时，为每张保留图片预留的最小压缩预算下限（64 KiB），
/// 用于 `/rewind` 前置校验及动态扣减图片预算，防止不可逆回退后才因 30 MiB 共享上限报错。
const MIN_ADAPTED_IMAGE_BYTES: usize = 64 * 1024;

struct PlannedExternalMedia<'a> {
    transport: super::media::AcpMediaTransport,
    mime: &'a str,
    uri: &'a str,
    data: &'a str,
}

/// 前置校验（`validate_prompt_inputs_with_caps`）与真正派发（`build_prompt_for_dispatch`）共用的
/// 单一真源预算规划结果，确保两处能力判定、外媒 20/30 MiB 校验与单图共享预算完全一致、绝不漂移。
struct PromptMediaPlan<'a> {
    images: Vec<&'a Value>,
    files: Vec<&'a Value>,
    external_media: Vec<PlannedExternalMedia<'a>>,
    external_total_bytes: usize,
    per_image_budget: usize,
}

fn plan_prompt_media<'a>(
    payload: &'a Value,
    caps: PromptCapabilities,
) -> anyhow::Result<PromptMediaPlan<'a>> {
    let has_prompt = payload["prompt"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty());
    let images: Vec<&Value> = payload["images"].as_array().into_iter().flatten().collect();
    let files: Vec<&Value> = payload["files"].as_array().into_iter().flatten().collect();
    let external_entries: Vec<&Value> = PayloadRef::new(payload)
        .agy_external_media_blocks()
        .into_iter()
        .flatten()
        .collect();
    if !has_prompt && images.is_empty() && files.is_empty() && external_entries.is_empty() {
        return Err(ApiError::new(400, "请输入消息或添加附件").into());
    }
    if !images.is_empty() && !caps.image {
        return Err(ApiError::new(400, "当前 Antigravity ACP 实例未宣告图片输入能力").into());
    }

    let mut external_total_bytes = 0usize;
    let mut external_media = Vec::with_capacity(external_entries.len());
    for entry in external_entries {
        let mime = entry["mimeType"].as_str().unwrap_or("");
        let data = entry["data"].as_str().unwrap_or("");
        let uri = entry["uri"].as_str().unwrap_or("");
        let byte_len = entry["byteLen"]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .unwrap_or(0);
        let Some(transport) = super::media::transport_for_non_image_mime(mime) else {
            return Err(
                ApiError::new(409, "该外部消息包含不受支持的多模态附件，无法保留编辑").into(),
            );
        };
        if !super::media::capability_allows(caps, transport) {
            return Err(ApiError::new(
                409,
                "当前 Antigravity ACP 实例未宣告该外部媒体所需的输入能力，已取消编辑以避免丢失附件",
            )
            .into());
        }
        if data.is_empty() || byte_len == 0 || byte_len > super::media::ANTIGRAVITY_MAX_MEDIA_BYTES
        {
            return Err(ApiError::new(
                409,
                "该外部消息附带的多模态附件体积无效或超过 20 MiB 上限，已取消编辑以避免丢失附件",
            )
            .into());
        }
        external_total_bytes = external_total_bytes.saturating_add(byte_len);
        if external_total_bytes > super::media::ANTIGRAVITY_MAX_TOTAL_MEDIA_BYTES {
            return Err(ApiError::new(
                409,
                "该外部消息附带的多模态附件总大小超过 30 MiB 上限，已取消编辑以避免丢失附件",
            )
            .into());
        }
        external_media.push(PlannedExternalMedia {
            transport,
            mime,
            uri,
            data,
        });
    }

    let per_image_budget = if images.is_empty() {
        0
    } else {
        let remaining_for_images =
            super::media::ANTIGRAVITY_MAX_TOTAL_MEDIA_BYTES.saturating_sub(external_total_bytes);
        let min_needed = images.len().saturating_mul(MIN_ADAPTED_IMAGE_BYTES);
        if remaining_for_images < min_needed {
            return Err(ApiError::new(
                409,
                "该外部消息附带的图片与多模态媒体合计超过 30 MiB 上限，已取消编辑以避免丢失附件",
            )
            .into());
        }
        let default_budget = crate::image_adapter::per_image_budget(
            crate::image_adapter::ImageTarget::Antigravity,
            images.len(),
        );
        default_budget.min(remaining_for_images / images.len())
    };

    Ok(PromptMediaPlan {
        images,
        files,
        external_media,
        external_total_bytes,
        per_image_budget,
    })
}

/// 按完整 `PromptCapabilities` 快速校验 Antigravity 输入载荷（含文件附件与 `/rewind` 外部多模态还原块）。
/// 复用 `plan_prompt_media` 单一真源规划，与 `build_prompt_for_dispatch` 保持完全一致的能力与预算口径。
pub(crate) fn validate_prompt_inputs_with_caps(
    payload: &Value,
    caps: PromptCapabilities,
) -> anyhow::Result<()> {
    let plan = plan_prompt_media(payload, caps)?;
    for image in plan.images {
        crate::image_adapter::validate_entry_readable_with_budget(
            image,
            crate::image_adapter::ImageTarget::Antigravity,
            plan.per_image_budget,
        )?;
    }
    Ok(())
}

/// 从 `payload["_agyExternalMediaBlocks"]` 提取回写到 `userMessage["_agyExternalMedia"]` 的轻量元数据，
/// 使外部音频/视频/PDF 经 `/rewind`（含 `ClearedToNewSession` 换绑）重发后仍可支持再次编辑。
pub(crate) fn external_media_metadata_from_payload(payload: &Value) -> Vec<Value> {
    PayloadRef::new(payload)
        .agy_external_media_blocks()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let mime = entry["mimeType"].as_str().filter(|s| !s.is_empty())?;
            let file_name = entry["fileName"].as_str().filter(|s| !s.is_empty())?;
            let mut item = json!({
                "mimeType": mime,
                "fileName": file_name,
            });
            if let Some(source_native) = entry["sourceNativeId"].as_str().filter(|s| !s.is_empty())
            {
                item["sourceNativeId"] = json!(source_native);
            }
            Some(item)
        })
        .collect()
}

/// 统一构造 Elves 存储层 `userMessage["content"]`：
/// - 文本块使用与 `agy acp` 完全一致的 `acp_text`（已直传媒体不拼路径），保证 `/rewind`、本地转录同步与回执 1-to-1 对齐；
/// - 已直传的音频/视频/PDF 文件以带 `acpMedia: true` 标记的 `mention` 存入，供前端无感展示文件胶囊及 `/rewind` 编辑完整保留；
/// - 经 `/rewind` 保留的外部非图媒体以 `externalAcpMedia: true`（不设 `acpMedia: true`）存入，保证展示与引导媒体计数对齐且不触发暂存目录核对误报。
pub(crate) fn build_user_message_content(
    acp_text: Option<&str>,
    payload: &Value,
    inline_files: &[Value],
) -> Vec<Value> {
    let mut content = Vec::new();
    if let Some(text) = acp_text.filter(|s| !s.trim().is_empty()) {
        content.push(json!({ "type": "text", "text": text }));
    }
    for image in payload["images"].as_array().into_iter().flatten() {
        if let Some(path) = image["localPath"].as_str() {
            // 统一暂存原图直接记为 localImage 路径引用，既避免 SQLite 存档存入巨型 Base64，也由历史投影统一注册缩略图。
            content.push(json!({ "type": "localImage", "path": path }));
        } else if let Some(url) = image["dataUrl"].as_str() {
            content.push(json!({ "type": "image", "url": url }));
        }
    }
    for file in inline_files {
        if let (Some(name), Some(path)) = (
            file["name"].as_str().filter(|s| !s.is_empty()),
            file["path"].as_str().filter(|s| !s.is_empty()),
        ) {
            content.push(json!({
                "type": "mention",
                "kind": file["kind"].as_str().unwrap_or("file"),
                "name": name,
                "path": path,
                "size": file["size"].as_u64().unwrap_or(0),
                "acpMedia": true,
            }));
        }
    }
    for entry in PayloadRef::new(payload)
        .agy_external_media_blocks()
        .into_iter()
        .flatten()
    {
        if let Some(file_name) = entry["fileName"].as_str().filter(|s| !s.is_empty()) {
            let mut mention = json!({
                "type": "mention",
                "kind": "file",
                "name": file_name,
                "path": "",
                "externalAcpMedia": true,
            });
            if let Some(mime) = entry["mimeType"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                mention["mime"] = json!(mime);
            }
            content.push(mention);
        }
    }
    content
}

/// 将 Elves 发送载荷转换为 ACP `session/prompt` 所需的 `BuiltPrompt`：
/// - 图片按 30 MiB 共享总预算与单图 10 MiB 上限无感压缩/转码，绝不改写磁盘暂存原图；
/// - 音频/视频/PDF 附件按用户要求无感路由：满足实例能力、`<= 20 MiB`、剩余 `30 MiB` 总预算与容器完整性校验时
///   走 ACP 原生 `audio` / `resource(blob)` 直传并从正文省略其路径；否则静默回退到本地路径文本。
pub(crate) fn build_prompt_for_dispatch(
    state_dir: Option<&Path>,
    payload: &Value,
    caps: PromptCapabilities,
) -> anyhow::Result<BuiltPrompt> {
    let plan = plan_prompt_media(payload, caps)?;
    let raw_prompt = payload["prompt"].as_str().unwrap_or("");
    let all_file_paths: Vec<String> = plan
        .files
        .iter()
        .filter_map(|f| {
            f["path"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect();
    // 若 `payload["prompt"]` 末尾已由 `input_files::append_paths` 拼接了本次全部文件路径，先剥离以得到纯净用户正文，
    // 随后仅将真正回退到本地路径的文件重新拼回，避免直传媒体在正文中重复附带路径诱发模型额外 `read_file`。
    let (base_prompt, stripped_all_paths) = if !all_file_paths.is_empty()
        && let Some((stripped, attached)) = crate::input_files::bridged_paths(raw_prompt)
        && attached == all_file_paths
    {
        (stripped, true)
    } else {
        (raw_prompt, false)
    };

    // 1) 直接复用 `plan_prompt_media` 已校验的外部非图多模态附件与已扣减预算。
    let mut used_media_bytes = plan.external_total_bytes;
    let mut media_blocks: Vec<Value> = plan
        .external_media
        .into_iter()
        .map(|entry| {
            super::media::build_media_block(
                entry.transport,
                entry.mime,
                entry.uri,
                entry.data.to_owned(),
            )
        })
        .collect();

    // 2) 适配图片：严格使用 `plan.per_image_budget`（单图 10 MiB 上限与扣除外部媒体后的共享 30 MiB 均分预算）。
    let mut image_blocks = Vec::with_capacity(plan.images.len());
    for image in plan.images {
        let adapted = crate::image_adapter::adapt_image_entry(
            image,
            crate::image_adapter::ImageTarget::Antigravity,
            plan.per_image_budget,
        )?;
        used_media_bytes = used_media_bytes.saturating_add(adapted.bytes.len());
        image_blocks.push(json!({
            "type": "image",
            "data": adapted.base64_data(),
            "mimeType": adapted.mime,
        }));
    }

    let mut inline_files = Vec::new();
    let mut fallback_paths = Vec::new();
    for file in plan.files {
        let remaining =
            super::media::ANTIGRAVITY_MAX_TOTAL_MEDIA_BYTES.saturating_sub(used_media_bytes);
        if let Some(dir) = state_dir
            && let Some((block, byte_len, record)) =
                super::media::try_build_staged_media_block(dir, file, caps, remaining)
        {
            used_media_bytes = used_media_bytes.saturating_add(byte_len);
            media_blocks.push(block);
            inline_files.push(record);
        } else if let Some(path) = file["path"].as_str().filter(|s| !s.is_empty()) {
            fallback_paths.push(path.to_owned());
        }
    }

    let final_text = if !fallback_paths.is_empty() {
        let already_appended = !stripped_all_paths
            && crate::input_files::bridged_paths(base_prompt)
                .is_some_and(|(_, existing)| existing == fallback_paths);
        if already_appended {
            base_prompt.to_owned()
        } else {
            crate::input_files::format_bridged_paths_text(base_prompt, &fallback_paths)
        }
    } else {
        base_prompt.to_owned()
    };
    let acp_text = (!final_text.trim().is_empty()).then_some(final_text);

    let mut blocks = Vec::with_capacity(1 + image_blocks.len() + media_blocks.len());
    if let Some(text) = &acp_text {
        blocks.push(json!({ "type": "text", "text": text }));
    }
    blocks.extend(image_blocks);
    blocks.extend(media_blocks);
    if blocks.is_empty() {
        return Err(ApiError::new(400, "请输入消息或添加附件").into());
    }
    Ok(BuiltPrompt {
        blocks,
        acp_text,
        inline_files,
    })
}

/// 兼容旧调用点与单元测试：不启用暂存区多模态直传，仅按 `supports_image` 构造 ACP `ContentBlock[]`。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn build_prompt_blocks(
    payload: &Value,
    supports_image: bool,
) -> anyhow::Result<Vec<Value>> {
    build_prompt_for_dispatch(
        None,
        payload,
        PromptCapabilities::image_only(supports_image),
    )
    .map(|built| built.blocks)
}

pub(crate) async fn build_prompt_for_dispatch_async(
    state_dir: PathBuf,
    payload: &Value,
    caps: PromptCapabilities,
) -> anyhow::Result<BuiltPrompt> {
    let payload = payload.clone();
    tokio::task::spawn_blocking(move || build_prompt_for_dispatch(Some(&state_dir), &payload, caps))
        .await
        .map_err(|_| ApiError::new(503, "适配 Antigravity 媒体任务已中断"))?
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

/// 裁剪并校验 `agy acp 1.5.28+` 轮次分叉 `messageId`（非空、≤ 64 字节、不含控制字符）。
pub(super) fn normalize_message_id(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    elves_core::is_single_line_text(trimmed, Some(64), false).then_some(trimmed)
}

/// 将单条 ACP `session/update` 通知投影到当前 Elves `turn` 中。
pub(crate) fn apply_session_update(turn: &mut Value, update: &Value, now_ms: u64) -> UpdateEffect {
    let mut effect = UpdateEffect::default();
    let kind = update["sessionUpdate"].as_str().unwrap_or("");
    // 1.5.28+ `agy acp` 在 `agent_message_chunk` / `agent_thought_chunk` 上附带 step 级 `messageId`（如 `step-12`），
    // 记录到所属轮次供 `_meta.jetbrains.air.fork.messageId` 历史按轮分叉直接复用。
    if matches!(
        kind,
        "agent_message_chunk" | "agent_message" | "agent_thought_chunk" | "agent_thought"
    ) && let Some(mid) = update["messageId"].as_str().and_then(normalize_message_id)
    {
        TurnMut::new(turn).set_agy_fork_message_id(mid);
    }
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
                let skip_timestamps = TurnRef::new(turn).agy_replayed_without_timestamps();
                let Some(items) = ensure_items_array(turn) else {
                    return effect;
                };
                let end = timeline_end(items);
                effect
                    .closed_items
                    .extend(close_in_progress_text_items(&mut items[..end]));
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
            let Some(items) = ensure_items_array(turn) else {
                return effect;
            };
            append_projected_text_chunk(items, &mut effect, text, now_ms, false, false);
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
            let Some(items) = ensure_items_array(turn) else {
                return effect;
            };
            append_projected_text_chunk(items, &mut effect, text, now_ms, true, false);
        }
        "tool_call" | "tool_call_update" => {
            let Some(tool_call_id) = update["toolCallId"].as_str().filter(|s| !s.is_empty()) else {
                return effect;
            };
            // 只用新工具调用切开输出区间；后台工具迟到的完成更新不能截断正在生成的新回复。
            // 用户要求「生成耗时」包含工具参数输出；这里不是请求速度的分母。非终态新 tool_call 到达时工具尚未执行，
            // 若本步已有首个流式分片则先将尾边界推进到 now_ms 再封口；直接终态的 tool_call_update 只封口不延长，绝不混入工具执行耗时。
            if !turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|item| item["id"] == format!("agy-tool-{tool_call_id}"))
            {
                let terminal = matches!(
                    update["status"].as_str(),
                    Some("completed" | "failed" | "cancelled" | "canceled" | "declined" | "denied")
                );
                if kind == "tool_call" && !terminal && now_ms > 0 {
                    crate::generation_metrics::update_turn(turn, |timing| {
                        timing.end_at_tool_dispatch(now_ms)
                    });
                } else {
                    crate::generation_metrics::update_turn(turn, |timing| timing.boundary());
                }
            }
            let Some(items) = ensure_items_array(turn) else {
                return effect;
            };
            let end = timeline_end(items);
            let item_id = format!("agy-tool-{tool_call_id}");
            let existing_idx = items.iter().position(|item| item["id"] == item_id);
            effect
                .closed_items
                .extend(close_in_progress_text_items_with_phase(
                    &mut items[..end],
                    existing_idx.is_none().then_some("commentary"),
                ));
            let existing = existing_idx.and_then(|idx| items.get(idx)).cloned();
            let prev_subagent_id = existing
                .as_ref()
                .and_then(|item| ItemRef::new(item).agy_subagent_native_id())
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
                    if let Some(fallback_idx) =
                        find_matching_agy_question_fallback(items, &projected)
                    {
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
                && ItemRef::new(&projected).agy_subagent_native_id().is_some()
                && ItemRef::new(&projected).agy_subagent_native_id() != prev_subagent_id.as_deref()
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
            // turnUsage 是本轮累计；携带它的通知只能用顶层 used / size 更新单次上下文圆环。
            effect.token_usage = if update["_meta"]["antigravity"]["turnUsage"].is_object() {
                normalize_context_usage_from_prompt(update)
            } else {
                normalize_usage_update(update)
            };
        }
        "session_info_update" => {
            if let Some(title) = update["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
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
    // 1.5.28+ `agy acp` 在 `agent_message_chunk` / `agent_thought_chunk` 上附带 step 级 `messageId`（如 `step-12`），
    // 记录到所属轮次供 `_meta.jetbrains.air.fork.messageId` 历史按轮分叉直接复用。
    if matches!(
        kind,
        "agent_message_chunk" | "agent_message" | "agent_thought_chunk" | "agent_thought"
    ) && let Some(mid) = update["messageId"].as_str().and_then(normalize_message_id)
    {
        TurnMut::new(turn).set_agy_fork_message_id(mid);
    }
    match kind {
        "agent_message_chunk" | "agent_message" => {
            let text = extract_content_text(&update["content"]);
            if text.is_empty() {
                return effect;
            }
            if extract_acp_error_chunk(&text).is_some() {
                return apply_session_update(turn, update, now_ms);
            }
            let Some(items) = ensure_items_array(turn) else {
                return effect;
            };
            append_projected_text_chunk(items, &mut effect, text, now_ms, false, true);
            effect
        }
        "agent_thought_chunk" | "agent_thought" => {
            let text = extract_content_text(&update["content"]);
            if text.is_empty() {
                return effect;
            }
            let Some(items) = ensure_items_array(turn) else {
                return effect;
            };
            append_projected_text_chunk(items, &mut effect, text, now_ms, true, true);
            effect
        }
        _ => apply_session_update(turn, update, now_ms),
    }
}

/// 将单条流式正文（`agentMessage`）或思考（`reasoning`）分片投影到轮次 `items` 列表。
///
/// 精确保留常规投影（`cooldown = false`）与停止冷却窗投影（`cooldown = true`）的全部格式与边界语义：
/// - 常规模式在 `timeline_end(items)`（待生效引导条目之前）仅续接 `inProgress` 末项，新建时用 `next_projected_item_id` 且状态为 `inProgress`；
/// - 冷却窗模式直接在列表末尾续接同类型末项（不限 `inProgress`）并收口为 `completed`，新建时用 `format!("{prefix}{}", items.len() + 1)`；
///   仅 `agentMessage` 在冷却窗写入 `sentAtMs`。
fn append_projected_text_chunk(
    items: &mut Vec<Value>,
    effect: &mut UpdateEffect,
    text: String,
    now_ms: u64,
    reasoning: bool,
    cooldown: bool,
) {
    let end = if cooldown {
        items.len()
    } else {
        timeline_end(items)
    };
    let item_type = if reasoning {
        "reasoning"
    } else {
        "agentMessage"
    };
    let append_existing = end > 0
        && items[end - 1]["type"] == item_type
        && (cooldown || items[end - 1]["status"] == "inProgress");
    if append_existing {
        let last = &mut items[end - 1];
        if reasoning {
            let mut current = last["content"]
                .as_array()
                .and_then(|arr| arr.first())
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            current.push_str(&text);
            last["content"] = json!([current]);
        } else {
            let mut current = last["text"].as_str().unwrap_or("").to_owned();
            current.push_str(&text);
            last["text"] = json!(current);
        }
        if cooldown {
            last["status"] = json!("completed");
            if !reasoning && last["sentAtMs"].is_null() {
                let ts = last["startedAtMs"]
                    .as_u64()
                    .filter(|&v| v > 0)
                    .unwrap_or(now_ms);
                if ts > 0 {
                    last["sentAtMs"] = json!(ts);
                }
            }
        }
        effect.changed_items.push(last.clone());
    } else {
        effect
            .closed_items
            .extend(close_in_progress_text_items(&mut items[..end]));
        let prefix = if reasoning {
            "agy-thought-"
        } else {
            "agy-msg-"
        };
        let item_id = if cooldown {
            format!("{prefix}{}", items.len() + 1)
        } else {
            next_projected_item_id(items, prefix)
        };
        let status = if cooldown { "completed" } else { "inProgress" };
        let item = if reasoning {
            json!({
                "id": item_id,
                "type": "reasoning",
                "summary": [],
                "content": [text],
                "status": status,
                "startedAtMs": now_ms,
            })
        } else {
            let mut item = json!({
                "id": item_id,
                "type": "agentMessage",
                "text": text,
                "status": status,
                "startedAtMs": now_ms,
            });
            if cooldown && now_ms > 0 {
                item["sentAtMs"] = json!(now_ms);
            }
            item
        };
        items.insert(end, item.clone());
        effect.changed_items.push(item);
    }
}

fn extract_acp_error_chunk(text: &str) -> Option<&str> {
    // 严格匹配官方 `agy acp` `(*Server).sendStepUpdatesForGen` 的 `fmt.Sprintf("\n⚠ %s\n", msg)` 包装，
    // 保留错误正文内部的原始空白与换行，避免误拆普通回复中夹带的 `⚠`。
    let body = text.strip_prefix("\n⚠ ")?.strip_suffix('\n')?;
    (!body.trim().is_empty()).then_some(body)
}

fn ensure_items_array(turn: &mut Value) -> Option<&mut Vec<Value>> {
    let map = turn.as_object_mut()?;
    let entry = map.entry("items").or_insert_with(|| json!([]));
    if !entry.is_array() {
        *entry = json!([]);
    }
    entry.as_array_mut()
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

/// 将单个处于未定态的条目落定为终态 `terminal`，并在需要时补齐 `completedAtMs` 与助手消息的 `sentAtMs`。
///
/// - 用户要求 Antigravity 助手回复与 Codex/Claude 一致展示真实时间：
///   流式期间不提前写 `sentAtMs`，仅在正文结束进入终态时优先按已观测的 `startedAtMs` 落位；
/// - `completed_at_ms`：`Some(ms)` 时在 `completedAtMs` 为空时写入 `ms`，`None` 时不写入；
/// - `sent_at_fallback_ms`：`Some(fallback)` 时对 `agentMessage`（`skip_async_delivery` 为真时排除 `delivery == "async"`）
///   按 `startedAtMs > 0` 优先、缺失时回退至 `fallback` 写入 `sentAtMs`（仅结果 `> 0` 时写入）；
///   `None` 时禁止写入 `sentAtMs`（如无原生时间戳的 ACP `session/load` 回放轮次）。
pub(super) fn settle_item_terminal_status(
    item: &mut Value,
    terminal: &str,
    completed_at_ms: Option<u64>,
    sent_at_fallback_ms: Option<u64>,
    skip_async_delivery: bool,
) {
    item["status"] = json!(terminal);
    if let Some(now_ms) = completed_at_ms
        && item["completedAtMs"].is_null()
    {
        item["completedAtMs"] = json!(now_ms);
    }
    if let Some(fallback_ms) = sent_at_fallback_ms
        && item["type"] == "agentMessage"
        && (!skip_async_delivery || item["delivery"] != "async")
        && item["sentAtMs"].is_null()
    {
        let observed = item["startedAtMs"]
            .as_u64()
            .filter(|&v| v > 0)
            .unwrap_or(fallback_ms);
        if observed > 0 {
            item["sentAtMs"] = json!(observed);
        }
    }
}

/// 若条目是进行中的正文/思考条目（`agentMessage` / `reasoning` 且 `status == "inProgress"`），
/// 将其收尾为 `completed` 并按 `startedAtMs` 补齐 `sentAtMs`，返回是否发生了状态变更。
pub(super) fn try_close_in_progress_text_item(item: &mut Value) -> bool {
    if !matches!(item["type"].as_str(), Some("agentMessage" | "reasoning"))
        || item["status"] != "inProgress"
    {
        return false;
    }
    settle_item_terminal_status(item, "completed", None, Some(0), false);
    true
}

pub(crate) fn close_in_progress_text_items(items: &mut [Value]) -> Vec<Value> {
    close_in_progress_text_items_with_phase(items, None)
}

fn close_in_progress_text_items_with_phase(
    items: &mut [Value],
    agent_phase: Option<&str>,
) -> Vec<Value> {
    let mut closed = Vec::new();
    for item in items.iter_mut() {
        if try_close_in_progress_text_item(item) {
            if let Some(phase) = agent_phase
                && item["type"] == "agentMessage"
                && item["phase"].is_null()
            {
                item["phase"] = json!(phase);
            }
            closed.push(item.clone());
        }
    }
    closed
}

/// 用户要求前序波次已完结的主回复不得在后续后台异步唤醒续跑时被降级收进「用时」折叠组：
/// 当主 `session/prompt` 或被动唤醒波次无错、非中断地自然收尾，且该波次最后一个实质步骤为非空终态 `agentMessage`
///（其后无未结算工具调用）时，将其封口为 `phase = "final_answer"` 与 `waveCompleted = true`，并记录本波次耗时。
pub(crate) fn mark_settled_wave_terminal_reply(
    turn: &mut Value,
    wave_started_at_ms: Option<u64>,
    completed_at_ms: Option<u64>,
) -> Option<Value> {
    let turn_duration_ms = turn["durationMs"].as_u64();
    let items = turn["items"].as_array_mut()?;
    let end = timeline_end(items);
    let target_idx = (0..end).rev().find(|&idx| {
        !matches!(
            items[idx]["type"].as_str(),
            Some(
                "goalCompleted"
                    | "contextCompaction"
                    | "modelChanged"
                    | "modelRerouted"
                    | "backgroundTaskContinuation"
            )
        )
    })?;
    let has_prior_wave = items[..target_idx]
        .iter()
        .any(|it| it["waveCompleted"] == true);
    let item = &mut items[target_idx];
    if item["type"] != "agentMessage"
        || item["status"] != "completed"
        || item["delivery"] == "async"
        || item["phase"] == "commentary"
    {
        return None;
    }
    let text = item["text"].as_str().unwrap_or("");
    let (cleaned, _) = super::turn_sync::strip_goal_sentinel_markers(text);
    if cleaned.trim().is_empty() {
        return None;
    }
    let mut changed = false;
    if item["phase"] != "final_answer" {
        item["phase"] = json!("final_answer");
        changed = true;
    }
    if item["waveCompleted"] != true {
        item["waveCompleted"] = json!(true);
        changed = true;
    }
    if item["waveDurationMs"].is_null() {
        let observed_dur = (!has_prior_wave)
            .then_some(turn_duration_ms)
            .flatten()
            .or_else(|| {
                let end_ms = completed_at_ms.or_else(|| item["completedAtMs"].as_u64())?;
                let start_ms = wave_started_at_ms?;
                (start_ms > 0 && end_ms >= start_ms).then_some(end_ms - start_ms)
            });
        if let Some(dur) = observed_dur {
            item["waveDurationMs"] = json!(dur);
            changed = true;
        }
    }
    changed.then(|| item.clone())
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct PromptOkOutcome {
    pub(super) status: &'static str,
    pub(super) failed: bool,
    pub(super) interrupted: bool,
    pub(super) usage: Option<Value>,
}

/// 解析 ACP `session/prompt` 正常返回载荷的终止状态与 `usage` 对象。
/// 停止通知写入成功也不等于轮次已取消；仅原生 `stopReason` 为 `cancelled` / `canceled` 时判为 `interrupted`，
/// 其余情况保留原生完成结果。
pub(super) fn parse_prompt_ok_outcome(value: &Value) -> PromptOkOutcome {
    let stop = value["stopReason"].as_str().unwrap_or("end_turn");
    let interrupted = matches!(stop, "cancelled" | "canceled");
    let usage = value.get("usage").filter(|u| u.is_object()).cloned();
    PromptOkOutcome {
        status: if interrupted {
            "interrupted"
        } else {
            "completed"
        },
        failed: false,
        interrupted,
        usage,
    }
}

pub(crate) fn finalize_turn_items(turn: &mut Value, failed: bool, interrupted: bool, now_ms: u64) {
    crate::generation_metrics::update_turn(turn, |timing| timing.finish());
    let skip_timestamps = TurnRef::new(turn).agy_replayed_without_timestamps();
    let terminal = if interrupted {
        "interrupted"
    } else if failed {
        "failed"
    } else {
        "completed"
    };
    if let Some(items) = turn["items"].as_array_mut() {
        for item in items.iter_mut() {
            // 阶段 0.6-1 / 0.6-2（R5）：不得在此处不核对就盲目清除 pendingSteering 标记；
            // 所有待生效引导由 finish_turn_checking_missing_session 在收尾前按 2.1 核对后统一归位或退回排队区。
            // 已拿到原生子智能体 ID 或工具调用已受理完成（待异步回填原生 ID）的 collabAgentToolCall
            // 生命周期独立于父轮结束/失败/中断，不能在父轮收尾时误覆写其状态（真实终态由子转录核对同步）；
            // 尚未建成的调用仍照常收尾。
            if item["type"] == "collabAgentToolCall"
                && (ItemRef::new(item).agy_subagent_native_id().is_some()
                    || item["agentThreadId"].is_string()
                    || ItemRef::new(item).agy_spawn_accepted())
            {
                continue;
            }
            if item["status"] == "inProgress" || item["status"] == "pending" {
                settle_item_terminal_status(
                    item,
                    terminal,
                    Some(now_ms),
                    (!skip_timestamps).then_some(now_ms),
                    true,
                );
            }
        }
        // MEM-001 M6：轮次收尾后对已终结 `dynamicToolCall` 移除逐字重复的 `_acpRawOutput` 与 `result.text`。
        let _ = dedup_settled_dynamic_tool_items(items);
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
    if let Some(name) = update["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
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

fn has_explicit_command_line(raw_input: &Value) -> bool {
    ["CommandLine", "command_line", "commandLine", "command"]
        .iter()
        .any(|key| {
            raw_input[*key]
                .as_str()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
        })
}

fn read_mcp_meta_field(raw_input: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| super::subagents::unwrap_arg_string(&raw_input[*key]))
}

/// 识别 ACP 工具调用是否为 MCP 工具（覆盖 `agy acp` 以 `kind: "execute"` + `title: "MCP Tool <name>"`
/// 下发的 `call_mcp_tool`），避免被误投影为 `commandExecution` 导致标题/展开卡字号、图标与前缀偏离其他 MCP 工具。
fn resolve_acp_mcp_target(
    update: &Value,
    existing: Option<&Value>,
    tool_name: &str,
    title: &str,
    raw_input: &Value,
) -> Option<(String, String)> {
    let existing_mcp = existing.filter(|e| e["type"] == "mcpToolCall");
    if existing_mcp.is_none() && has_explicit_command_line(raw_input) {
        return None;
    }
    let title_mcp_tool = title
        .trim()
        .strip_prefix("MCP Tool ")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let input_server = read_mcp_meta_field(raw_input, &["ServerName", "server_name", "server"]);
    let input_tool = read_mcp_meta_field(raw_input, &["ToolName", "tool_name", "tool"]);

    if let Some(prev) = existing_mcp {
        let server = prev["server"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(input_server)
            .unwrap_or_else(|| "mcp".to_owned());
        let tool = prev["tool"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(input_tool)
            .or_else(|| title_mcp_tool.map(str::to_owned))
            .unwrap_or_else(|| "tool".to_owned());
        return Some((server, tool));
    }

    if let Some((server, mcp_tool)) = split_mcp_tool_name(tool_name) {
        return Some((server, mcp_tool));
    }

    let explicit_call_mcp = update["name"]
        .as_str()
        .map(str::trim)
        .is_some_and(|n| n == "call_mcp_tool")
        || tool_name == "call_mcp_tool";
    let has_server_and_tool = input_server.is_some() && input_tool.is_some();
    if title_mcp_tool.is_some() || explicit_call_mcp || has_server_and_tool {
        let server = input_server.unwrap_or_else(|| "mcp".to_owned());
        let tool = input_tool
            .or_else(|| title_mcp_tool.map(str::to_owned))
            .unwrap_or_else(|| "call_mcp_tool".to_owned());
        return Some((server, tool));
    }
    None
}

fn extract_command_output_wrapper(raw_output: &Value) -> Option<String> {
    let obj = raw_output.as_object()?;
    if obj.is_empty() {
        return None;
    }
    const ALLOWED_KEYS: &[&str] = &[
        "output",
        "combinedOutput",
        "combined_output",
        "stdout",
        "stderr",
        "exitCode",
        "exit_code",
    ];
    if !obj.keys().all(|k| ALLOWED_KEYS.contains(&k.as_str())) {
        return None;
    }
    let text = extract_command_output(raw_output, "", None);
    (!text.is_empty()).then_some(text)
}

fn extract_mcp_content_items(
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
    if let Some(text) = extract_command_output_wrapper(raw_output) {
        return vec![json!({ "type": "text", "text": text })];
    }
    extract_tool_content_items(content, raw_output, existing)
}

fn build_mcp_tool_item(
    item_id: &str,
    server: String,
    mcp_tool: String,
    kind: &str,
    title: &str,
    status: &str,
    started_at: u64,
    completed_at: Option<u64>,
    raw_input: Value,
    raw_output: Value,
    content: &Value,
    existing: Option<&Value>,
) -> Value {
    let mut arguments = if let Some(obj) = raw_input.as_object() {
        Value::Object(obj.clone())
    } else {
        json!({})
    };
    if arguments["title"].is_null() {
        arguments["title"] = json!(title);
    }
    let content_items = extract_mcp_content_items(content, &raw_output, existing);
    let mut item = json!({
        "id": item_id,
        "type": "mcpToolCall",
        "source": "antigravity",
        "server": server,
        "tool": mcp_tool,
        "arguments": arguments,
        "status": status,
        "startedAtMs": started_at,
    });
    attach_acp_tool_meta(&mut item, kind, title, raw_input, raw_output);
    if !content_items.is_empty() || status == "failed" {
        item["result"] = json!({
            "content": content_items,
            "isError": status == "failed",
        });
    }
    if let Some(at) = completed_at {
        item["completedAtMs"] = json!(at);
    }
    item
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
        .and_then(|e| {
            e["query"]
                .as_str()
                .or_else(|| e["action"]["query"].as_str())
        })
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
        .or_else(|| {
            existing
                .and_then(|e| ItemRef::new(e).acp_kind())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("other");
    let title = update["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            existing
                .and_then(|e| ItemRef::new(e).acp_title())
                .filter(|s| !s.is_empty())
        })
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
            .and_then(|e| ItemRef::new(e).acp_raw_input().cloned())
            .unwrap_or(Value::Null)
    };
    let raw_output = if !update["rawOutput"].is_null() {
        update["rawOutput"].clone()
    } else {
        existing
            .and_then(|e| {
                ItemRef::new(e).acp_raw_output().cloned().or_else(|| {
                    (e["type"] == "dynamicToolCall")
                        .then(|| single_text_content_item(e).map(|t| Value::String(t.to_owned())))
                        .flatten()
                })
            })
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
            if kind == "edit" {
                &update["locations"]
            } else {
                &Value::Null
            },
            if kind == "edit" {
                &raw_input
            } else {
                &Value::Null
            },
            &tool_name,
        )
    };

    // MCP 工具判定须先于 `kind == "execute"`：agy acp 会把 `call_mcp_tool` 标为 `kind: "execute"` + `title: "MCP Tool <name>"`。
    if let Some((server, mcp_tool)) =
        resolve_acp_mcp_target(update, existing, &tool_name, title, &raw_input)
    {
        return build_mcp_tool_item(
            item_id,
            server,
            mcp_tool,
            kind,
            title,
            status,
            started_at,
            completed_at,
            raw_input,
            raw_output,
            &update["content"],
            existing,
        );
    }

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
        // 用户要求（2026-12-29）：显式 IsDaemon: true 守护命令透传公开 isDaemon: true 字段（不被 public_sanitize 剥离），
        // 避免前端等待进度投影把守护进程存活期间的正式状态汇报误折入过程组。
        let is_daemon = super::task_notices::is_daemon_command_args(&raw_input)
            || existing.is_some_and(|e| e["isDaemon"] == true);
        let mut item = json!({
            "id": item_id,
            "type": "commandExecution",
            "command": command,
            "cwd": cwd,
            "aggregatedOutput": output,
            "status": status,
            "startedAtMs": started_at,
        });
        attach_acp_tool_meta(&mut item, kind, title, raw_input, raw_output);
        if is_daemon {
            item["isDaemon"] = json!(true);
        }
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
        });
        attach_acp_tool_meta(&mut item, kind, title, raw_input, raw_output);
        if let Some(at) = completed_at {
            item["completedAtMs"] = json!(at);
        }
        return item;
    }

    // 编辑类调用失败或中断时未实际落盘：对齐 Claude 投影，降级为通用工具卡片保留原生报错原文，不混入已编辑文件。
    let edit_terminal_error =
        (kind == "edit" || !diff_changes.is_empty()) && matches!(status, "failed" | "interrupted");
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
        });
        attach_acp_tool_meta(&mut item, kind, title, raw_input, raw_output);
        if from_content {
            ItemMut::new(&mut item).set_acp_diff_from_content(true);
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
        "read_file"
            | "edit_file"
            | "write_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "write_to_file"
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

    let result_text = if !content_text.is_empty() {
        content_text
    } else if let Some(text) = raw_output.as_str() {
        text.to_owned()
    } else if !raw_output.is_null()
        && !raw_output
            .as_object()
            .is_some_and(serde_json::Map::is_empty)
    {
        serde_json::to_string_pretty(&raw_output).unwrap_or_default()
    } else {
        existing
            .and_then(|e| {
                e["result"]["text"]
                    .as_str()
                    .or_else(|| single_text_content_item(e))
            })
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
        let prev_spawn_accepted =
            existing.is_some_and(|item| ItemRef::new(item).agy_spawn_accepted());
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
                        .and_then(|item| ItemRef::new(item).agy_subagent_native_id())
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
        });
        attach_acp_tool_meta(&mut item, kind, title, raw_input, raw_output);
        if spawn_accepted && display_status == "active" {
            let mut item_mut = ItemMut::new(&mut item);
            item_mut.set_agy_spawn_accepted(true);
            let spawn_done = existing
                .and_then(|e| ItemRef::new(e).agy_spawn_completed_at_ms())
                .or(completed_at)
                .unwrap_or(now_ms);
            item_mut.set_agy_spawn_completed_at_ms(spawn_done);
        }
        if let Some(child) = child_native {
            ItemMut::new(&mut item).set_agy_subagent_native_id(child);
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
    });
    attach_acp_tool_meta(&mut item, kind, title, raw_input, raw_output);
    if !result_text.is_empty() {
        item["result"] = json!({ "text": result_text });
    }
    // 用户要求父轮交回控制权但原生定时等待不被回收。仅 ACP 明确确认登记才保护；
    // 轮次统一收尾生成的 completed 或单纯收到工具参数均不是登记回执。
    if item["tool"] == "schedule"
        && (update["status"] == "completed"
            || existing.is_some_and(|old| ItemRef::new(old).agy_timer_accepted()))
        && !matches!(status, "failed" | "interrupted")
    {
        ItemMut::new(&mut item).set_agy_timer_accepted(true);
    }
    let prev_confirmed_answers = existing
        .and_then(|prev| prev.get("questionAnswers"))
        .filter(|val| val.is_array())
        .cloned();
    let effective_ask_question = tool_name == "ask_question" || prev_confirmed_answers.is_some();
    if effective_ask_question {
        let ask_output_text = ItemRef::new(&item)
            .acp_raw_output()
            .and_then(|raw| raw["output"].as_str().or_else(|| raw["text"].as_str()))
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

pub(crate) fn extract_question_titles(entries: &[Value]) -> Vec<String> {
    entries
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
    extract_question_titles(&parsed)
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
        if extract_question_titles(answers) == target_titles {
            return Some(idx);
        }
    }
    None
}

/// 当原生 `ask_question` 工具完成并带 `questionAnswers` 到达时，按严格题干序列定位同轮中对应的单条
/// `agy-question-reply-*` 临时兜底项索引；绝不凭题数盲删，避免误删同轮其它已确认问答，且支持乱序到达去重。
fn find_matching_agy_question_fallback(items: &[Value], projected: &Value) -> Option<usize> {
    let target_answers = projected["questionAnswers"].as_array()?;
    let target_titles = extract_question_titles(target_answers);
    find_matching_agy_question_fallback_by_titles(items, &target_titles)
}

#[cfg(test)]
mod attachment_tests;

fn extract_command_output(
    raw_output: &Value,
    content_text: &str,
    existing: Option<&Value>,
) -> String {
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
    if !raw_output.is_null()
        && !raw_output
            .as_object()
            .is_some_and(serde_json::Map::is_empty)
    {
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
        if matches!(
            block["type"].as_str(),
            Some("resource" | "embedded_resource")
        ) {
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
    existing.is_some_and(|item| ItemRef::new(item).acp_diff_from_content())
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
                update_index_by_path
                    .insert(path, (idx, initial_overflow, next_old_base, line_delta));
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

    if let Some(chunks) = input["ReplacementChunks"]
        .as_array()
        .filter(|arr| !arr.is_empty())
    {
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
        let Some(name) = cmd["name"]
            .as_str()
            .map(|s| s.trim().trim_start_matches('/'))
        else {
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

/// 从单条 ACP `session/update` 帧提取 `available_commands_update`，
/// 返回归一化后的斜杠命令列表及是否唯一宣告原生 `/goal` 命令。
pub(crate) fn extract_available_commands_update(frame: &Value) -> Option<(Vec<Value>, bool)> {
    if frame["method"] != "session/update" {
        return None;
    }
    let update = &frame["params"]["update"];
    if update["sessionUpdate"] != "available_commands_update" {
        return None;
    }
    let list = update["availableCommands"].as_array()?;
    Some((
        normalize_available_commands(list),
        has_native_goal_command(list),
    ))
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
    let total =
        used.or_else(|| value["totalTokens"].as_u64())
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
        usage["modelContextWindowSource"] =
            json!({"kind": "native", "key": "acp.usage_update.size"});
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
        usage["modelContextWindowSource"] =
            json!({"kind": "native", "key": "acp.usage_update.size"});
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
        if existing["modelContextWindow"]
            .as_u64()
            .is_some_and(|w| w > 0)
        {
            merged["modelContextWindow"] = existing["modelContextWindow"].clone();
            if !existing["modelContextWindowSource"].is_null() {
                merged["modelContextWindowSource"] = existing["modelContextWindowSource"].clone();
            }
        } else if let Some(window) =
            super::local_store::known_antigravity_context_window(fallback_model)
        {
            merged["modelContextWindow"] = json!(window);
            merged["modelContextWindowSource"] =
                json!({"kind": "model-default", "key": fallback_model});
        }
    } else if merged["modelContextWindowSource"]["kind"] == "model-default"
        && existing["modelContextWindowSource"]["kind"] == "native"
        && existing["modelContextWindow"]
            .as_u64()
            .is_some_and(|w| w > 0)
        && native_window_matches_model(
            &existing["modelContextWindowSource"],
            merged["modelContextWindowSource"]["key"]
                .as_str()
                .unwrap_or(fallback_model),
        )
    {
        // 用户要求（2026-12-07）：agy Claude 执行中 ACP 实测 1M，空闲后本地转录同步曾用默认表 200k 覆盖。
        // 同一模型已有原生 `acp.usage_update.size` 时，默认表值无论是否相等都不得覆盖原生容量与来源；
        // 仅在切换到其他模型（原生来源记录的模型不同）时才采用新模型的默认表值。
        merged["modelContextWindow"] = existing["modelContextWindow"].clone();
        merged["modelContextWindowSource"] = existing["modelContextWindowSource"].clone();
    }
    if merged["last"]["totalTokens"].as_u64().is_none() && existing["last"]["totalTokens"].is_u64()
    {
        merged["last"] = existing["last"].clone();
    }
    merged
}

/// 压缩阶段只合并会话模型的容量，不让摘要调用的输入、输出或独立模型窗口覆盖原会话。
pub(super) fn merge_compaction_window(
    existing: &mut Value,
    usage: &Value,
    model: &str,
    standalone: bool,
) {
    let size = if standalone {
        Value::Null
    } else {
        usage["size"].clone()
    };
    let incoming =
        normalize_context_usage_from_prompt(&json!({"size":size})).unwrap_or_else(|| json!({}));
    let merged = merge_token_usage(existing, &incoming, model);
    if merged["modelContextWindow"].is_u64() {
        existing["modelContextWindow"] = merged["modelContextWindow"].clone();
        existing["modelContextWindowSource"] = merged["modelContextWindowSource"].clone();
    }
}

/// 判断原生容量来源是否属于指定模型（忽略大小写与 `-high` 等思考深度后缀）；
/// 旧版本持久化的原生来源未记录模型时视为同一模型，优先保留实测值。
fn native_window_matches_model(native_source: &Value, model: &str) -> bool {
    let Some(native_model) = native_source["model"]
        .as_str()
        .filter(|m| !m.trim().is_empty())
    else {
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

/// Antigravity 审批投影时的会话与运行时权限上下文，用于生成审批卡顶部同行内联提示 `approvalHeaderHint`。
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct AgyPermissionRequestContext<'a> {
    pub requested_mode: Option<&'a str>,
    pub runtime_skip_permissions: bool,
    pub runtime_effective_mode: Option<&'a str>,
}

/// 将 ACP `session/request_permission` 映射为 Elves 审批或用户提问请求。
#[derive(Clone)]
pub(crate) struct MappedPermission {
    pub elves_request: Value,
    pub is_user_input: bool,
    pub tool_call_id: String,
    pub options: Vec<(String, String, String)>, // (optionId, kind, name)
    pub(crate) raw_params: Value,
    pub(crate) auto_review_desc: Option<String>,
    pub(crate) first_file_path: Option<String>,
}

impl MappedPermission {
    /// 运行中切换会话权限后，按最新会话/运行时权限上下文原地刷新挂起审批的 `approvalHeaderHint` 与 `approvalDescription`。
    /// 返回 `true` 表示展示字段发生变化，需同步刷新挂起请求列表。
    pub(crate) fn refresh_approval_header_hint(
        &mut self,
        ctx: AgyPermissionRequestContext<'_>,
    ) -> bool {
        if self.is_user_input {
            return false;
        }
        let has_allow_always = self
            .options
            .iter()
            .any(|(_, kind, _)| kind == "allow_always");
        let header_hint = crate::approval_view::resolve_agy_approval_header_hint(
            &self.raw_params,
            ctx.requested_mode,
            ctx.runtime_skip_permissions,
            ctx.runtime_effective_mode,
            has_allow_always,
            self.first_file_path.as_deref(),
        );
        let Some(params) = self.elves_request["params"].as_object_mut() else {
            return false;
        };
        let old_hint = params.get("approvalHeaderHint").cloned();
        let old_desc = params.get("approvalDescription").cloned();
        let title_trimmed = params
            .get("approvalTitle")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned();
        // 用户定稿：当顶部身份行已有内联原因提示时，清空 `approvalDescription` 避免原因在两行重复显示；
        // 无顶部提示时按常规 autoReview 副标题规则恢复。
        if let Some(hint) = header_hint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            params.insert("approvalHeaderHint".into(), json!(hint));
            params.remove("approvalDescription");
        } else {
            params.remove("approvalHeaderHint");
            if let Some(desc) = self
                .auto_review_desc
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != title_trimmed)
            {
                params.insert("approvalDescription".into(), json!(desc));
            } else {
                params.remove("approvalDescription");
            }
        }
        params.get("approvalHeaderHint") != old_hint.as_ref()
            || params.get("approvalDescription") != old_desc.as_ref()
    }
}

#[cfg(test)]
pub(crate) fn map_permission_request(
    thread_id: &str,
    request_id: &str,
    params: &Value,
) -> MappedPermission {
    map_permission_request_with_context(
        thread_id,
        request_id,
        params,
        AgyPermissionRequestContext::default(),
    )
}

pub(crate) fn map_permission_request_with_context(
    thread_id: &str,
    request_id: &str,
    params: &Value,
    ctx: AgyPermissionRequestContext<'_>,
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
            raw_params: params.clone(),
            auto_review_desc: None,
            first_file_path: None,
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
    if options
        .iter()
        .any(|(_, kind, _)| kind.starts_with("reject"))
    {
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
    let mcp_server = raw_input["ServerName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mcp_tool = raw_input["ToolName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let is_mcp_tool = tool_call["name"].as_str() == Some("call_mcp_tool")
        || (mcp_server.is_some() && mcp_tool.is_some())
        || title.starts_with("MCP Tool ");

    let (auto_review_desc, auto_review_high_risk) =
        match crate::approval_view::format_agy_auto_review_reason(params) {
            Some((reason, high)) => (Some(reason), high),
            None => (None, false),
        };

    let mut approval_files = Vec::new();
    let (approval_category, approval_title, approval_command, mut elves_request) = if is_mcp_tool {
        let unified_title =
            crate::approval_view::format_mcp_approval_title(mcp_server, mcp_tool, title);
        let req = json!({
            "id": request_id,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": thread_id,
                "reason": unified_title,
                "availableDecisions": decisions,
            }
        });
        ("mcp", unified_title, None, req)
    } else if is_file_edit {
        let mut seen_paths = std::collections::BTreeSet::new();
        if let Some(content_items) = tool_call["content"].as_array() {
            for item in content_items {
                if item["type"].as_str() != Some("diff") {
                    continue;
                }
                let Some(raw_path) = item["path"].as_str().filter(|s| !s.trim().is_empty()) else {
                    continue;
                };
                let normalized = normalize_acp_file_path(raw_path);
                if normalized.is_empty() || !seen_paths.insert(normalized.clone()) {
                    continue;
                }
                let stats = crate::approval_view::compute_diff_line_stats(
                    None,
                    None,
                    item["oldText"].as_str(),
                    item["newText"].as_str(),
                );
                approval_files.push(crate::approval_view::ApprovalFileItem {
                    path: normalized,
                    added: stats.map(|(a, _)| a),
                    deleted: stats.map(|(_, d)| d),
                });
            }
        }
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
        if !path.is_empty() && seen_paths.insert(path.clone()) {
            approval_files.push(crate::approval_view::ApprovalFileItem {
                path: path.clone(),
                added: None,
                deleted: None,
            });
        }
        if let Some(locations) = tool_call["locations"].as_array() {
            for loc in locations {
                let Some(loc_raw) = loc["path"].as_str().filter(|s| !s.trim().is_empty()) else {
                    continue;
                };
                let loc_path = normalize_acp_file_path(loc_raw);
                if !loc_path.is_empty() && seen_paths.insert(loc_path.clone()) {
                    approval_files.push(crate::approval_view::ApprovalFileItem {
                        path: loc_path,
                        added: None,
                        deleted: None,
                    });
                }
            }
        }
        let reason = if path.is_empty() {
            title.to_owned()
        } else {
            format!("修改文件：{path}")
        };
        let req = json!({
            "id": request_id,
            "method": "item/fileChange/requestApproval",
            "params": {
                "threadId": thread_id,
                "path": path,
                "reason": reason,
                "availableDecisions": decisions,
            }
        });
        ("file", "允许修改以下文件？".to_owned(), None, req)
    } else {
        let command = raw_input["CommandLine"]
            .as_str()
            .or_else(|| raw_input["commandLine"].as_str())
            .or_else(|| raw_input["command"].as_str())
            .unwrap_or(title);
        let req = json!({
            "id": request_id,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": thread_id,
                "command": command,
                "reason": title,
                "availableDecisions": decisions,
            }
        });
        (
            "command",
            "允许运行此命令？".to_owned(),
            Some(command.to_owned()),
            req,
        )
    };
    if !native_options.is_empty() {
        elves_request["params"]["nativeOptions"] = json!(native_options);
    }

    // OPT-020：为 Antigravity 一对一构建统一 `approvalOptions`（含多个 `allow_always` 与解除屏蔽的 `reject_always`），
    // 并把 `cancel`（取消本轮）归位至左侧负向轨道。
    let mut approval_options = Vec::new();
    let mut allow_primary_set = false;
    let mut deny_primary_set = false;
    for (id, kind, name) in &options {
        match kind.as_str() {
            "allow_once" => {
                let is_primary = !allow_primary_set;
                allow_primary_set = true;
                approval_options.push(crate::approval_view::PublicApprovalOption {
                    option_id: id.clone(),
                    track: "allow",
                    scope: "once",
                    primary: is_primary,
                    danger: false,
                    label: "允许一次".into(),
                    title: None,
                    description: Some("仅本次生效".into()),
                    payload: json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                });
            }
            "allow_always" => {
                let trimmed = name.trim();
                let generic = matches!(
                    trimmed.to_ascii_lowercase().as_str(),
                    "always allow" | "allow always" | "allow_always" | "always"
                );
                let (label, opt_title) = if generic || trimmed.is_empty() {
                    ("始终允许同类操作".to_owned(), None)
                } else {
                    let short = crate::approval_view::truncate_inline(trimmed, 64);
                    let full = (short != trimmed).then(|| trimmed.to_owned());
                    (short, full)
                };
                approval_options.push(crate::approval_view::PublicApprovalOption {
                    option_id: id.clone(),
                    track: "allow",
                    scope: "persist",
                    primary: false,
                    danger: false,
                    label,
                    title: opt_title,
                    description: Some("写入持久放行规则".into()),
                    payload: json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                });
            }
            "reject_once" => {
                let is_primary = !deny_primary_set;
                deny_primary_set = true;
                approval_options.push(crate::approval_view::PublicApprovalOption {
                    option_id: id.clone(),
                    track: "deny",
                    scope: "once",
                    primary: is_primary,
                    danger: false,
                    label: "拒绝".into(),
                    title: None,
                    description: Some("仅拒绝本次，继续当前轮次".into()),
                    payload: json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                });
            }
            "reject_always" => {
                let trimmed = name.trim();
                let generic = matches!(
                    trimmed.to_ascii_lowercase().as_str(),
                    "always deny" | "reject always" | "reject_always" | "always reject"
                );
                let (label, opt_title) = if generic || trimmed.is_empty() {
                    ("始终拒绝同类操作".to_owned(), None)
                } else {
                    let short = crate::approval_view::truncate_inline(trimmed, 64);
                    let full = (short != trimmed).then(|| trimmed.to_owned());
                    (short, full)
                };
                approval_options.push(crate::approval_view::PublicApprovalOption {
                    option_id: id.clone(),
                    track: "deny",
                    scope: "persist",
                    primary: false,
                    danger: true,
                    label,
                    title: opt_title,
                    description: Some("后续自动拦截".into()),
                    payload: json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                });
            }
            other if other.starts_with("allow") => {
                let is_primary = !allow_primary_set;
                allow_primary_set = true;
                approval_options.push(crate::approval_view::PublicApprovalOption {
                    option_id: id.clone(),
                    track: "allow",
                    scope: "once",
                    primary: is_primary,
                    danger: false,
                    label: if name.trim().is_empty() {
                        "允许一次".into()
                    } else {
                        name.trim().to_owned()
                    },
                    title: None,
                    description: Some("仅本次生效".into()),
                    payload: json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                });
            }
            other if other.starts_with("reject") => {
                let is_primary = !deny_primary_set;
                deny_primary_set = true;
                approval_options.push(crate::approval_view::PublicApprovalOption {
                    option_id: id.clone(),
                    track: "deny",
                    scope: "once",
                    primary: is_primary,
                    danger: false,
                    label: if name.trim().is_empty() {
                        "拒绝".into()
                    } else {
                        name.trim().to_owned()
                    },
                    title: None,
                    description: Some("仅拒绝本次，继续当前轮次".into()),
                    payload: json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                });
            }
            _ => {}
        }
    }
    approval_options.push(crate::approval_view::PublicApprovalOption {
        option_id: "__cancel__".into(),
        track: "deny",
        scope: "cancel",
        primary: false,
        danger: true,
        label: "取消本轮".into(),
        title: None,
        description: Some("中止当前轮次".into()),
        payload: json!({ "outcome": { "outcome": "cancelled" } }),
    });

    let has_allow_always = options.iter().any(|(_, kind, _)| kind == "allow_always");
    // 多文件审批时优先匹配首个命中敏感受保护路径的文件，防止前序普通文件掩盖后续敏感文件。
    let matched_sensitive_file = approval_files
        .iter()
        .find(|f| crate::approval_view::is_agy_sensitive_protected_path(&f.path))
        .or_else(|| approval_files.first())
        .map(|f| f.path.clone());
    // 用户定稿（2026-12-25）：无限制强制询问与待生效提示内联在顶部身份行 `approvalHeaderHint`，
    // 不占 `approvalDescription` 副标题行；常规模式继续保留原有 `auto_review_desc`。
    let header_hint = crate::approval_view::resolve_agy_approval_header_hint(
        params,
        ctx.requested_mode,
        ctx.runtime_skip_permissions,
        ctx.runtime_effective_mode,
        has_allow_always,
        matched_sensitive_file.as_deref(),
    );
    let description = if header_hint.is_some() {
        None
    } else {
        auto_review_desc.clone()
    };

    let view = crate::approval_view::ApprovalViewSpec {
        category: approval_category,
        title: approval_title,
        description,
        header_hint,
        risk_level: if auto_review_high_risk {
            "high"
        } else {
            "normal"
        },
        default_to_no: false,
        command: approval_command,
        files: approval_files,
        options: approval_options,
    };
    view.apply_to_request(&mut elves_request);
    // Antigravity 的 `PendingRequest::view()` 直接对外暴露 `elves_request`，因此立即剥离顶层私有键，
    // 防止 `_elvesApprovalPayloads` 泄漏；回复校验统一以 `mapped.options` 为权威白名单。
    crate::public_sanitize::sanitize_public_request(&mut elves_request);

    MappedPermission {
        elves_request,
        is_user_input: false,
        tool_call_id,
        options,
        raw_params: params.clone(),
        auto_review_desc,
        first_file_path: matched_sensitive_file,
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
        let answers = payload
            .get("response")
            .unwrap_or(payload)
            .get("answers")
            .unwrap_or(&Value::Null);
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
    if decision == "cancel" || payload["optionId"].as_str() == Some("__cancel__") {
        return json!({ "outcome": { "outcome": "cancelled" } });
    }
    // 前端按原生选项回传精确 `optionId` 时优先命中对应原生项，并严格按 `kind` 校验权限边界：
    // - `accept` 绝不允许命中 `allow_always`（防止单次批准越权升级为持久授权）；
    // - `acceptForSession` 严格限定为 `allow_always`（防止单次项冒充会话授权）；
    // - `decline` 当存在 `reject_once` 时禁止静默升级为 `reject_always`；
    // - `declineAlways`（OPT-020 左侧二级菜单显式「始终拒绝」）严格限定为 `reject_always`。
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
            "declineAlways" => kind == "reject_always",
            _ => false,
        };
        if direction_ok {
            return json!({ "outcome": { "outcome": "selected", "optionId": opt_id } });
        }
    }
    if decision == "declineAlways" {
        if let Some((opt_id, _, _)) = mapped.options.iter().find(|(_, k, _)| k == "reject_always") {
            return json!({ "outcome": { "outcome": "selected", "optionId": opt_id } });
        }
        return json!({ "outcome": { "outcome": "cancelled" } });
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

fn extract_replay_user_media_parts(content: &Value) -> Vec<Value> {
    let entries: Vec<&Value> = if let Some(arr) = content.as_array() {
        arr.iter().collect()
    } else if content.is_object() {
        vec![content]
    } else {
        return Vec::new();
    };
    let mut parts = Vec::new();
    for entry in entries {
        let block = if entry["type"].is_string() {
            entry
        } else if entry["content"]["type"].is_string() {
            &entry["content"]
        } else {
            continue;
        };
        match block["type"].as_str() {
            Some("image") => {
                let mime = block["mimeType"].as_str().unwrap_or("").trim();
                let lower_mime = mime.to_ascii_lowercase();
                if lower_mime.starts_with("image/")
                    && lower_mime.len() > "image/".len()
                    && let Some(data) = block["data"].as_str().filter(|d| !d.is_empty())
                {
                    parts.push(json!({
                        "type": "image",
                        "url": format!("data:{mime};base64,{data}"),
                    }));
                }
            }
            Some("audio") => {
                let mime = block["mimeType"].as_str().unwrap_or("").trim();
                let lower_mime = mime.to_ascii_lowercase();
                if lower_mime.starts_with("audio/")
                    && lower_mime.len() > "audio/".len()
                    && block["data"].as_str().is_some_and(|d| !d.is_empty())
                {
                    let ext = lower_mime
                        .split('/')
                        .nth(1)
                        .and_then(|s| s.split(';').next())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("audio");
                    parts.push(json!({
                        "type": "mention",
                        "kind": "file",
                        "name": format!("音频附件.{ext}"),
                        "path": "",
                    }));
                }
            }
            Some("resource") => {
                let res = &block["resource"];
                let mime = res["mimeType"].as_str().unwrap_or("").trim();
                let lower_mime = mime.to_ascii_lowercase();
                if lower_mime.starts_with("image/") && lower_mime.len() > "image/".len() {
                    if let Some(data) = res["blob"].as_str().filter(|d| !d.is_empty()) {
                        parts.push(json!({
                            "type": "image",
                            "url": format!("data:{mime};base64,{data}"),
                        }));
                    }
                } else if super::media::is_supported_acp_media_mime(mime) {
                    let raw_uri = res["uri"].as_str().unwrap_or("");
                    let normalized = normalize_acp_file_path(raw_uri);
                    let name = normalized
                        .rsplit(['/', '\\'])
                        .next()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            if lower_mime == "application/pdf" {
                                "PDF 附件.pdf".to_owned()
                            } else if lower_mime.starts_with("video/") {
                                "视频附件.mp4".to_owned()
                            } else {
                                "音频附件".to_owned()
                            }
                        });
                    parts.push(json!({
                        "type": "mention",
                        "kind": "file",
                        "name": name,
                        "path": normalized,
                    }));
                }
            }
            _ => {}
        }
    }
    parts
}

/// 将 `session/load` 回放通知流组装为历史轮次列表（若 ACP 返回了回放帧）。
/// 同时兼容文本与多模态非文本块（图片 / 音频 / 视频 / PDF），避免纯媒体用户轮次在回放时被静默丢弃。
pub(crate) fn collect_replay_turns(updates: &[Value], now_ms: u64) -> Vec<Value> {
    let mut turns: Vec<Value> = Vec::new();
    for update in updates {
        let kind = update["sessionUpdate"].as_str().unwrap_or("");
        if matches!(kind, "user_message_chunk" | "user_message") {
            let text = extract_content_text(&update["content"]);
            let media_parts = extract_replay_user_media_parts(&update["content"]);
            if text.is_empty() && media_parts.is_empty() {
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
                if let Some(parts) = last["items"][0]["content"].as_array_mut() {
                    if !text.is_empty() {
                        if let Some(first_text) = parts.iter_mut().find(|p| p["type"] == "text") {
                            let mut current = first_text["text"].as_str().unwrap_or("").to_owned();
                            current.push_str(&text);
                            first_text["text"] = json!(current);
                        } else {
                            parts.insert(0, json!({ "type": "text", "text": text }));
                        }
                    }
                    parts.extend(media_parts);
                }
            } else {
                let turn_id = format!("agy-replay-{}", turns.len() + 1);
                let msg_id = format!("{turn_id}-user");
                let mut content = Vec::with_capacity(1 + media_parts.len());
                if !text.is_empty() {
                    content.push(json!({ "type": "text", "text": text }));
                }
                content.extend(media_parts);
                // ACP session/load 回放帧不含原生消息时间戳；标记 _agyReplayedWithoutTimestamps，
                // 禁止将回放时钟 now_ms 伪造成历史 userMessage/agentMessage 的 sentAtMs。
                let mut turn = json!({
                    "id": turn_id,
                    "status": "completed",
                    "items": [{
                        "id": msg_id,
                        "type": "userMessage",
                        "content": content,
                    }]
                });
                TurnMut::new(&mut turn).set_agy_replayed_without_timestamps(true);
                turns.push(turn);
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
    TurnRef::new(turn)
        .acp_usage()
        .and_then(|u| u["steps"].as_u64())
}

/// 计算单会话累计统计指标，完整对齐 Elves 输入区左下 `#session-metrics` 字段契约。
pub(crate) fn compute_session_metrics<T: std::borrow::Borrow<Value>>(
    turns: &[T],
    token_usage: &Value,
    fallback_model: &str,
    now_ms: u64,
) -> Value {
    compute_session_metrics_with_passive(turns, token_usage, fallback_model, now_ms, None)
}

/// 在 `compute_session_metrics` 基础上支持传入当前活跃的被动唤醒 `(turn_id, started_at_ms)`，
/// 使被动唤醒期间的 `durationMs` 按本次唤醒墙钟实时推进（与正文活动耗时同口径），避免冻结在唤醒前旧终态。
pub(crate) fn compute_session_metrics_with_passive<T: std::borrow::Borrow<Value>>(
    turns: &[T],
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
        let turn = turn.borrow();
        // UI-002：某些轮次有数字不等于覆盖全会话。旧轮缺用量或解析出现缺口时，
        // 保留可确认的本轮明细，但累计不能跳过缺口后继续宣称完整。
        let turn_ref = TurnRef::new(turn);
        if turn_ref.agy_usage_incomplete()
            || (!turn_ref.has_acp_usage() && !turn_ref.agy_no_model_usage())
        {
            cumulative_total = None;
            total_input = None;
            total_output = None;
            total_cached = None;
            total_thought = None;
            session_billing_complete = false;
        }
        if let Some(u) = TurnRef::new(turn).acp_usage().filter(|v| v.is_object()) {
            let step_in = super::transcript_metrics::input(u);
            let cached = u["cachedReadTokens"]
                .as_u64()
                .or_else(|| u["cachedInputTokens"].as_u64());
            has_turn_usage = true;
            let add = |sum: Option<u64>, value: Option<u64>| {
                sum.zip(value).and_then(|(s, v)| s.checked_add(v))
            };
            cumulative_total = add(cumulative_total, super::transcript_metrics::total(u));
            total_input = add(total_input, step_in);
            total_output = add(total_output, u["outputTokens"].as_u64());
            total_cached = add(total_cached, cached);
            total_thought = add(total_thought, u["thoughtTokens"].as_u64());
            if session_billing_complete
                && u["billingComplete"] != false
                && let Some(items) = u["billingParts"].as_array()
                && session_billing_parts.len() + items.len()
                    <= crate::session_metrics_cost::MAX_PARTS
            {
                session_billing_parts.extend(items.iter().cloned());
            } else {
                session_billing_complete = false;
            }
        }
    }
    // 新轮次只返回已确认的数据；共享前端在尚无本轮实测值时保留上一轮显示及其原 turnId。
    let Some(turn) = turns.last().map(std::borrow::Borrow::borrow) else {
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

    let last_usage = TurnRef::new(turn).acp_usage().filter(|v| v.is_object());
    if let Some(u) = last_usage {
        let turn_cached = u["cachedReadTokens"]
            .as_u64()
            .or_else(|| u["cachedInputTokens"].as_u64());
        let turn_in = super::transcript_metrics::input(u);
        let turn_out = u["outputTokens"].as_u64();
        metrics["turnTokens"] = json!(super::transcript_metrics::total(u));
        metrics["inputTokens"] = json!(turn_in);
        metrics["outputTokens"] = json!(turn_out);
        metrics["cachedInputTokens"] = json!(turn_cached);
        if let Some((input, cached)) = turn_in.zip(turn_cached).filter(|(i, c)| *i > 0 && c <= i) {
            metrics["cacheHitRate"] = json!(cached as f64 / input as f64);
        }
    }

    let start_ms = turn["turnStartedAtMs"]
        .as_u64()
        .or_else(|| turn["createdAt"].as_u64())
        .filter(|&t| t > 0);
    let historical = TurnRef::new(turn).has_native_request_timestamps()
        || turn_id.starts_with("agy-local-turn-");
    let first_ms = turn["firstTokenAtMs"]
        .as_u64()
        .filter(|&t| t > 0 && !historical);
    let observed = last_usage.and_then(|u| {
        u["lastResponseObservedAtMs"].as_u64().or_else(|| {
            (u["source"] != "transcript")
                .then(|| u["lastObservedAtMs"].as_u64())
                .flatten()
        })
    });
    let completed_ms = turn["turnCompletedAtMs"]
        .as_u64()
        .or_else(|| turn["completedAt"].as_u64())
        .filter(|&t| t > 0 && !historical);
    // 用户要求“本轮耗时”与“速度分母”解耦：
    // - 本轮耗时在执行中按真实墙钟 now_ms 推进（不再停留在末次模型响应时刻），完成后冻结为终态；
    // - 速度只由所属原生请求库结算，不用本轮墙钟或流式输出跨度兜底。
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
    if let Some((_, started)) =
        passive_wakeup.filter(|(tid, started)| *tid == turn_id && *started > 0)
    {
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
    crate::generation_metrics::apply_turn(turn, &mut metrics);

    // 推断缓存过期倒计时（仅基于最后一次真实模型响应时间计算，轮询不会续期）。
    if let Some(u) = last_usage {
        let model = u["model"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_model);
        // 原生请求开始时间不能充当缓存完成时间。
        let observed_at = observed.or(completed_ms).filter(|&t| t > 0 && !historical);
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
    } else if let Some(window) =
        super::local_store::known_antigravity_context_window(fallback_model)
    {
        metrics["modelContextWindow"] = json!(window);
    }
    if let Some(usage) = last_usage {
        // 用户要求（2026-12-09）：本轮金额与整会话累计金额统一口径。已完成轮次保留单次 ACP prompt 汇总
        // （无转录逐调用 billingParts）时，复用 prompt_billing_part 按汇总自带型号和分项数量计价
        // （缺单次上下文由 session_metrics_cost::part_rate 统一按基础档估算），不再让本轮金额和模型标题置空为“—”；
        // 原生转录覆盖为逐调用 billingParts 后自动切回逐调用精确分档计价。
        if usage["billingComplete"] != false
            && usage["billingParts"]
                .as_array()
                .is_some_and(|parts| !parts.is_empty())
        {
            crate::session_metrics_cost::attach(&mut metrics, usage["billingParts"].clone(), true);
        } else if let Some(part) = super::transcript_metrics::prompt_billing_part(usage) {
            crate::session_metrics_cost::attach(&mut metrics, json!([part]), true);
        } else {
            crate::session_metrics_cost::attach(
                &mut metrics,
                usage["billingParts"].clone(),
                usage["billingComplete"] != false,
            );
        }
    }
    crate::session_metrics_cost::attach_session(
        &mut metrics,
        json!(session_billing_parts),
        has_turn_usage && cumulative_total.is_some() && session_billing_complete,
    );
    if !session_billing_complete && has_turn_usage && cumulative_total.is_some() {
        let mut book = crate::session_metrics_cost::SessionBill::default();
        let complete = turns
            .iter()
            .filter_map(|turn| {
                TurnRef::new(turn.borrow())
                    .acp_usage()
                    .filter(|u| u.is_object())
            })
            .all(|u| super::transcript_metrics::add_session_bill(&mut book, u).is_some());
        book.attach(&mut metrics, complete);
    }
    metrics
}

/// 聚合所有 Antigravity 会话中来自 ACP 的累计 Token 用量（按实例维度）。
pub(crate) fn aggregate_instance_acp_tokens(conversations: &BTreeMap<String, Value>) -> Value {
    let mut sessions = 0u64;
    let mut input = Some(0u64);
    let mut output = Some(0u64);
    let mut cached = Some(0u64);
    let mut thought = Some(0u64);
    for entry in conversations.values() {
        sessions += 1;
        let totals = entry
            .get("sessionTokens")
            .filter(|value| value.is_object())
            .unwrap_or(entry);
        let add = |sum: Option<u64>, key: &str| {
            if entry["totalIncomplete"] == true {
                None
            } else {
                sum.zip(totals[key].as_u64())
                    .and_then(|(a, b)| a.checked_add(b))
            }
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
mod generation_tests;

#[cfg(test)]
mod metrics_tests;

#[cfg(test)]
mod multimodal_tests {
    use super::*;
    use base64::Engine as _;

    fn make_valid_mp4_bytes() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&20u32.to_be_bytes());
        out.extend_from_slice(b"ftyp");
        out.extend_from_slice(b"isom\x00\x00\x02\x00isom");
        out.extend_from_slice(&16u32.to_be_bytes());
        out.extend_from_slice(b"moov");
        out.extend_from_slice(&8u32.to_be_bytes());
        out.extend_from_slice(b"mvhd");
        out
    }

    fn stage_file_in_state_dir(
        state_dir: &Path,
        batch_id: &str,
        index: usize,
        name: &str,
        bytes: &[u8],
    ) -> PathBuf {
        let owner = elves_core::sha256_hex("test-device");
        let batch_dir = state_dir
            .join("desktop-input-files")
            .join(&owner)
            .join(batch_id);
        let slot_dir = batch_dir.join(index.to_string());
        std::fs::create_dir_all(&slot_dir).unwrap();
        let file_path = slot_dir.join(name);
        std::fs::write(&file_path, bytes).unwrap();
        let manifest_path = batch_dir.join("inputs.json");
        let mut entries: Vec<Value> = if manifest_path.exists() {
            serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap()
        } else {
            Vec::new()
        };
        if entries.len() <= index {
            entries.resize(index + 1, json!(null));
        }
        entries[index] = json!({
            "kind": "file",
            "name": name,
            "size": bytes.len() as u64,
            "staged": {
                "id": batch_id,
                "index": index,
                "entries": 1
            }
        });
        std::fs::write(&manifest_path, serde_json::to_vec(&entries).unwrap()).unwrap();
        file_path
    }

    #[test]
    fn seamless_routing_inlines_valid_media_and_silently_falls_back_on_limits_or_bad_containers() {
        let dir = tempfile::tempdir().unwrap();
        let batch_id = "11111111-2222-4333-8444-555555555501";
        let audio_path = stage_file_in_state_dir(
            dir.path(),
            batch_id,
            0,
            "voice.mp3",
            b"ID3\x03\x00\x00\x00\x00\x00\x00frame",
        );
        let video_path =
            stage_file_in_state_dir(dir.path(), batch_id, 1, "demo.mp4", &make_valid_mp4_bytes());
        let pdf_path = stage_file_in_state_dir(
            dir.path(),
            batch_id,
            2,
            "spec.pdf",
            b"%PDF-1.7\n1 0 obj\n%%EOF",
        );
        // 缺少 moov 的损坏 MP4 应静默回退本地路径，而非报错阻塞
        let broken_mp4_path = stage_file_in_state_dir(
            dir.path(),
            batch_id,
            3,
            "broken.mp4",
            b"\x00\x00\x00\x14ftypisom\x00\x00\x02\x00isom",
        );
        let text_path = stage_file_in_state_dir(dir.path(), batch_id, 4, "readme.txt", b"hello");

        let paths: Vec<String> = [
            &audio_path,
            &video_path,
            &pdf_path,
            &broken_mp4_path,
            &text_path,
        ]
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
        let mut payload = json!({
            "prompt": "帮我分析这些附件",
            "files": [
                { "kind": "file", "name": "voice.mp3", "size": 15, "path": paths[0] },
                { "kind": "file", "name": "demo.mp4", "size": 36, "path": paths[1] },
                { "kind": "file", "name": "spec.pdf", "size": 22, "path": paths[2] },
                { "kind": "file", "name": "broken.mp4", "size": 20, "path": paths[3] },
                { "kind": "file", "name": "readme.txt", "size": 5, "path": paths[4] },
            ]
        });
        crate::input_files::append_paths(&mut payload, paths.clone());

        let caps = PromptCapabilities {
            image: true,
            audio: true,
            embedded_context: true,
        };
        let built = build_prompt_for_dispatch(Some(dir.path()), &payload, caps).unwrap();
        assert_eq!(built.inline_files.len(), 3);
        // 文本块仅保留回退的两个文件（broken.mp4 与 readme.txt），不再重复拼接已直传媒体路径
        let acp_text = built.acp_text.as_deref().unwrap();
        assert!(acp_text.starts_with("帮我分析这些附件"));
        assert!(!acp_text.contains("voice.mp3"));
        assert!(!acp_text.contains("demo.mp4"));
        assert!(!acp_text.contains("spec.pdf"));
        assert!(acp_text.contains("broken.mp4"));
        assert!(acp_text.contains("readme.txt"));

        // ACP blocks: 1 text + 1 audio + 2 resource(blob)
        assert_eq!(built.blocks.len(), 4);
        assert_eq!(built.blocks[0]["type"], "text");
        assert_eq!(built.blocks[1]["type"], "audio");
        assert_eq!(built.blocks[1]["mimeType"], "audio/mpeg");
        assert_eq!(built.blocks[2]["type"], "resource");
        assert_eq!(built.blocks[2]["resource"]["mimeType"], "video/mp4");
        assert!(
            built.blocks[2]["resource"]["blob"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        );
        assert_eq!(built.blocks[3]["type"], "resource");
        assert_eq!(built.blocks[3]["resource"]["mimeType"], "application/pdf");

        // 构造 userMessage 并通过 input_files::project_file_message / retain_history_files 核对无感投影与编辑保留
        let mut user_item = json!({
            "type": "userMessage",
            "content": build_user_message_content(built.acp_text.as_deref(), &payload, &built.inline_files),
        });
        assert!(crate::input_files::project_file_message(
            dir.path(),
            &mut user_item
        ));
        assert_eq!(user_item["displayText"], "帮我分析这些附件");
        assert_eq!(user_item["fileAttachments"].as_array().unwrap().len(), 5);
        let retained = crate::input_files::retain_history_files(
            dir.path(),
            &user_item,
            &json!({ "prompt": "修改后的问题" }),
        )
        .unwrap();
        assert_eq!(retained["files"].as_array().unwrap().len(), 5);
        assert_eq!(retained["inputPrompt"], "修改后的问题");

        // 旧版 agy 未宣告 audio 与 embeddedContext 时，全部文件静默回退本地路径，不报错
        let old_caps = PromptCapabilities {
            image: true,
            audio: false,
            embedded_context: false,
        };
        let fallback_built =
            build_prompt_for_dispatch(Some(dir.path()), &payload, old_caps).unwrap();
        assert!(fallback_built.inline_files.is_empty());
        assert_eq!(fallback_built.blocks.len(), 1);
        assert_eq!(fallback_built.blocks[0]["type"], "text");
        let fallback_text = fallback_built.acp_text.as_deref().unwrap();
        assert!(fallback_text.contains("voice.mp3"));
        assert!(fallback_text.contains("demo.mp4"));
        assert!(fallback_text.contains("spec.pdf"));
    }

    #[test]
    fn pure_media_prompt_and_replay_preserve_non_text_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let pdf_path = stage_file_in_state_dir(
            dir.path(),
            "11111111-2222-4333-8444-555555555502",
            0,
            "only.pdf",
            b"%PDF-1.7\n1 0 obj\n%%EOF",
        );
        let path_str = pdf_path.to_string_lossy().into_owned();
        let mut payload = json!({
            "prompt": "",
            "files": [{ "kind": "file", "name": "only.pdf", "size": 22, "path": path_str }]
        });
        crate::input_files::append_paths(&mut payload, vec![path_str.clone()]);
        validate_prompt_inputs(&payload, true).unwrap();

        let caps = PromptCapabilities {
            image: true,
            audio: true,
            embedded_context: true,
        };
        let built = build_prompt_for_dispatch(Some(dir.path()), &payload, caps).unwrap();
        assert!(built.acp_text.is_none());
        assert_eq!(built.blocks.len(), 1);
        assert_eq!(built.blocks[0]["type"], "resource");
        assert_eq!(built.blocks[0]["resource"]["mimeType"], "application/pdf");

        // session/load 回放纯音频 + 纯视频/PDF 用户消息不再被静默跳过
        let sample_b64 = base64::engine::general_purpose::STANDARD.encode(b"data");
        let turns = collect_replay_turns(
            &[
                json!({
                    "sessionUpdate": "user_message",
                    "content": [{ "type": "audio", "mimeType": "audio/mpeg", "data": sample_b64 }]
                }),
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "已听完音频" }
                }),
                json!({
                    "sessionUpdate": "user_message",
                    "content": [{
                        "type": "resource",
                        "resource": {
                            "uri": "file:///C:/tmp/clip.mp4",
                            "mimeType": "video/mp4",
                            "blob": sample_b64
                        }
                    }]
                }),
            ],
            1234,
        );
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0]["items"][0]["type"], "userMessage");
        assert_eq!(turns[0]["items"][0]["content"][0]["type"], "mention");
        assert_eq!(turns[1]["items"][0]["content"][0]["name"], "clip.mp4");
    }

    #[test]
    fn shared_30mib_budget_falls_back_overflow_media_while_keeping_smaller_media_inline() {
        let dir = tempfile::tempdir().unwrap();
        let batch_id = "11111111-2222-4333-8444-555555555503";
        // 构造两个 16 MiB 的合法 PDF（各自 <= 20 MiB，但合计 32 MiB > 30 MiB）再加一个 1 KiB 的合法音频：
        // 第一个 16 MiB PDF 走直传，第二个 16 MiB PDF 超出剩余 14 MiB 静默回退路径，第三个小音频仍可走直传。
        let mut big_pdf = vec![b' '; 16 * 1024 * 1024];
        big_pdf[..9].copy_from_slice(b"%PDF-1.7\n");
        let pdf1 = stage_file_in_state_dir(dir.path(), batch_id, 0, "first.pdf", &big_pdf);
        let pdf2 = stage_file_in_state_dir(dir.path(), batch_id, 1, "second.pdf", &big_pdf);
        let small_mp3 = stage_file_in_state_dir(
            dir.path(),
            batch_id,
            2,
            "tiny.mp3",
            b"ID3\x03\x00\x00\x00\x00\x00\x00tiny",
        );
        let paths: Vec<String> = [&pdf1, &pdf2, &small_mp3]
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        let mut payload = json!({
            "prompt": "汇总文档与语音",
            "files": [
                { "kind": "file", "name": "first.pdf", "size": big_pdf.len() as u64, "path": paths[0] },
                { "kind": "file", "name": "second.pdf", "size": big_pdf.len() as u64, "path": paths[1] },
                { "kind": "file", "name": "tiny.mp3", "size": 14, "path": paths[2] },
            ]
        });
        crate::input_files::append_paths(&mut payload, paths);
        let caps = PromptCapabilities {
            image: true,
            audio: true,
            embedded_context: true,
        };
        let built = build_prompt_for_dispatch(Some(dir.path()), &payload, caps).unwrap();
        assert_eq!(built.inline_files.len(), 2);
        assert_eq!(built.inline_files[0]["name"], "first.pdf");
        assert_eq!(built.inline_files[1]["name"], "tiny.mp3");
        let acp_text = built.acp_text.as_deref().unwrap();
        assert!(!acp_text.contains("first.pdf"));
        assert!(acp_text.contains("second.pdf"));
        assert!(!acp_text.contains("tiny.mp3"));
        assert_eq!(built.blocks.len(), 3);
        assert_eq!(built.blocks[1]["type"], "resource");
        assert_eq!(built.blocks[2]["type"], "audio");
    }

    #[test]
    fn external_media_rewind_enforces_precheck_budget_and_preserves_display_and_metadata() {
        let caps = PromptCapabilities {
            image: true,
            audio: true,
            embedded_context: true,
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(b"%PDF-1.7\n1 0 obj\n%%EOF");
        // 两个 16 MiB 外部 PDF 合计 32 MiB > 30 MiB，必须在 `/rewind` 前置校验即被拦截
        let oversized = json!({
            "prompt": "编辑后正文",
            "_agyExternalMediaBlocks": [
                { "mimeType": "application/pdf", "fileName": "a.pdf", "sourceNativeId": "11111111-2222-4333-8444-555555555555", "uri": "file:///a.pdf", "data": b64, "byteLen": 16 * 1024 * 1024 },
                { "mimeType": "application/pdf", "fileName": "b.pdf", "sourceNativeId": "11111111-2222-4333-8444-555555555555", "uri": "file:///b.pdf", "data": b64, "byteLen": 16 * 1024 * 1024 },
            ]
        });
        assert!(validate_prompt_inputs_with_caps(&oversized, caps).is_err());

        // 单个合法外部 PDF：前置通过、userMessage 保留只读展示项（不含 acpMedia）并延续元数据供二次编辑
        let valid = json!({
            "prompt": "",
            "_agyExternalMediaBlocks": [
                { "mimeType": "application/pdf", "fileName": "doc.pdf", "sourceNativeId": "11111111-2222-4333-8444-555555555555", "uri": "file:///doc.pdf", "data": b64, "byteLen": 22 }
            ]
        });
        validate_prompt_inputs_with_caps(&valid, caps).unwrap();
        let content = build_user_message_content(None, &valid, &[]);
        assert_eq!(content.len(), 1);
        assert_eq!(content[0]["type"], "mention");
        assert_eq!(content[0]["name"], "doc.pdf");
        assert_eq!(content[0]["externalAcpMedia"], true);
        assert!(content[0].get("acpMedia").is_none());
        let meta = external_media_metadata_from_payload(&valid);
        assert_eq!(meta.len(), 1);
        assert_eq!(meta[0]["fileName"], "doc.pdf");
        assert_eq!(
            meta[0]["sourceNativeId"],
            "11111111-2222-4333-8444-555555555555"
        );

        // 核验 file:// URI 归一化保留 POSIX 前导 / 与 Windows UNC 前缀，且不破坏盘符路径
        assert_eq!(
            normalize_acp_file_path("file:///home/u/.gemini/a.mp4"),
            "/home/u/.gemini/a.mp4"
        );
        assert_eq!(
            normalize_acp_file_path("file:///mnt/c/tmp/%E6%B5%8B%E8%AF%95.pdf"),
            "/mnt/c/tmp/测试.pdf"
        );
        assert_eq!(
            normalize_acp_file_path("file://fileserver/share/clip%201.mp4"),
            r"\\fileserver\share\clip 1.mp4"
        );
        assert_eq!(
            normalize_acp_file_path("file:///C:/tmp/clip.mp4"),
            r"C:\tmp\clip.mp4"
        );

        // 单一真源验证：26 MiB 外部 PDF（拆分 2 个 13 MiB）+ 5 MiB 合法内联 BMP（超出剩余 4 MiB 共享预算），
        // 在 `validate_prompt_inputs_with_caps` 前置校验阶段即被拦下，无需等到派发或不可逆 `/rewind` 之后。
        let mut bmp_5mib = vec![0u8; 5 * 1024 * 1024];
        bmp_5mib[0] = b'B';
        bmp_5mib[1] = b'M';
        let bmp_url = format!(
            "data:image/bmp;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&bmp_5mib)
        );
        let shared_overflow = json!({
            "prompt": "混合超限",
            "images": [{ "dataUrl": bmp_url }],
            "_agyExternalMediaBlocks": [
                { "mimeType": "application/pdf", "fileName": "p1.pdf", "uri": "file:///p1.pdf", "data": b64, "byteLen": 13 * 1024 * 1024 },
                { "mimeType": "application/pdf", "fileName": "p2.pdf", "uri": "file:///p2.pdf", "data": b64, "byteLen": 13 * 1024 * 1024 },
            ]
        });
        let err = validate_prompt_inputs_with_caps(&shared_overflow, caps).unwrap_err();
        assert!(err.to_string().contains("30 MiB"));
    }
}
