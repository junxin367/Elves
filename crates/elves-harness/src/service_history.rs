//! 独立 app-server 历史的状态与时间转换；不读取桌面快照。
use serde_json::{Value, json};

use crate::item_ref::{ItemRef, TurnRef, value_status_str};

fn lifecycle_status(value: &Value) -> Option<&str> {
    value_status_str(value)
}

const UNIX_SECONDS_LIMIT: u64 = 100_000_000_000;

fn timestamp_ms(value: &Value) -> Option<u64> {
    if let Some(value) = value.as_u64().filter(|value| *value > 0) {
        return Some(if value < UNIX_SECONDS_LIMIT {
            value.saturating_mul(1000)
        } else {
            value
        });
    }
    value
        .as_f64()
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| {
            if value < UNIX_SECONDS_LIMIT as f64 {
                (value * 1000.0).round() as u64
            } else {
                value.round() as u64
            }
        })
}

fn milliseconds_value(value: &Value) -> Option<u64> {
    if let Some(value) = value.as_u64().filter(|value| *value > 0) {
        return Some(value);
    }
    value
        .as_f64()
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.round() as u64)
}

fn timestamp_by_id(value: &Value, id: &str) -> Option<u64> {
    value.get(id).and_then(milliseconds_value)
}

fn turn_started_at_ms(turn: &Value) -> Option<u64> {
    milliseconds_value(&turn["turnStartedAtMs"]).or_else(|| timestamp_ms(&turn["startedAt"]))
}

fn turn_completed_at_ms(turn: &Value) -> Option<u64> {
    milliseconds_value(&turn["turnCompletedAtMs"])
        .or_else(|| timestamp_ms(&turn["completedAt"]))
        .or_else(|| milliseconds_value(&turn["completedAtMs"]))
}

fn is_meaningful_error(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
        _ => true,
    }
}

pub(crate) fn parse_http_status_value(value: &Value) -> Option<u16> {
    let code = value
        .as_u64()
        .and_then(|v| u16::try_from(v).ok())
        .or_else(|| value.as_str()?.trim().parse::<u16>().ok())?;
    (400..=599).contains(&code).then_some(code)
}

/// 从 `"API Error:"` 或 `"API error:"` 前缀后的文本中提取 3 位 400～599 HTTP 状态码。
pub(crate) fn parse_api_error_http_status(text: &str) -> Option<u16> {
    let trimmed = text.trim();
    let rest = trimmed
        .strip_prefix("API Error:")
        .or_else(|| trimmed.strip_prefix("API error:"))
        .map(str::trim_start)?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.len() == 3
        && let Ok(code) = digits.parse::<u16>()
        && (400..=599).contains(&code)
    {
        return Some(code);
    }
    None
}

fn parse_http_status_from_text(raw: &str, depth: u8) -> Option<u16> {
    if depth >= 3 {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("api error:"))
        && let Some(rest) = trimmed.get(10..)
    {
        let token = rest
            .trim_start()
            .split(|c: char| !c.is_ascii_digit())
            .next()?;
        if let Ok(code) = token.parse::<u16>()
            && (400..=599).contains(&code)
        {
            return Some(code);
        }
    }
    if let Some(start) = trimmed.find('{')
        && let Ok(parsed) = serde_json::from_str::<Value>(&trimmed[start..])
        && let Some(code) = extract_error_http_status_inner(&parsed, depth + 1)
    {
        return Some(code);
    }
    None
}

fn extract_error_http_status_inner(error: &Value, depth: u8) -> Option<u16> {
    if depth >= 3 {
        return None;
    }
    if let Some(text) = error.as_str() {
        return parse_http_status_from_text(text, depth);
    }
    let is_local_fallback = error["statusCodeSource"].as_str() == Some("localFallback");
    // 本地兜底状态码（如 AGY -32603 本地映射的 503）不得当作真实上游 HTTP 码，
    // 仅允许读取显式 upstreamStatusCode 或继续解包内层原文。
    let pointers: &[&str] = if is_local_fallback {
        &["/upstreamStatusCode"]
    } else {
        &[
            "/upstreamStatusCode",
            "/statusCode",
            "/status_code",
            "/httpStatusCode",
            "/http_status_code",
            "/status",
            "/error/statusCode",
            "/error/status_code",
            "/error/status",
            "/error/code",
            "/codexErrorInfo/httpConnectionFailed/httpStatusCode",
            "/codexErrorInfo/responseStreamConnectionFailed/httpStatusCode",
            "/codexErrorInfo/responseStreamDisconnected/httpStatusCode",
            "/codexErrorInfo/responseTooManyFailedAttempts/httpStatusCode",
            "/codex_error_info/http_connection_failed/http_status_code",
            "/codex_error_info/response_stream_connection_failed/http_status_code",
            "/codex_error_info/response_stream_disconnected/http_status_code",
            "/codex_error_info/response_too_many_failed_attempts/http_status_code",
            "/code",
        ]
    };
    for ptr in pointers {
        if let Some(code) = error.pointer(ptr).and_then(parse_http_status_value) {
            // 424（BACKEND_AUTH_REQUIRED_STATUS）是 Elves 本地隔离码，不是真实上游 HTTP 状态码。
            if *ptr != "/upstreamStatusCode" && code == crate::BACKEND_AUTH_REQUIRED_STATUS {
                continue;
            }
            return Some(code);
        }
    }
    for ptr in ["/nativeMessage", "/message", "/error/message"] {
        if let Some(text) = error.pointer(ptr).and_then(Value::as_str)
            && let Some(code) = parse_http_status_from_text(text, depth)
        {
            return Some(code);
        }
    }
    None
}

fn extract_error_http_status(error: &Value) -> Option<u16> {
    extract_error_http_status_inner(error, 0)
}

const MAX_ERROR_TEXT_DEPTH: u8 = 8;

/// 计费/余额/磁盘配额排除短语（规范化形式：小写、`-`/`_`/连续空白已折叠为单空格）。
/// 即便错误携带 429 或 quota/limit 字样，命中以下短语时仍须归类为普通失败 `failed`，不得误标为 `rateLimit`。
/// 与前端 `assets/harness/features/sidebar/list-state.js::BILLING_EXCLUSION_PHRASES` 保持 1:1 镜像，
/// 由 `scripts/harness-core-primitives.test.mjs` 跨语言契约单测强制防漂移。
pub(crate) const BILLING_EXCLUSION_PHRASES: &[&str] = &[
    "insufficient quota",
    "insufficientquota",
    "insufficient balance",
    "insufficientbalance",
    "insufficient credits",
    "insufficientcredits",
    "credit balance",
    "billing not active",
    "billing error",
    "disk quota",
    "account balance",
    "account credit",
    "account has zero balance",
    "account has insufficient balance",
    "account out of credits",
    "account is out of credits",
    "account credit depleted",
    "余额不足",
];

/// 限流信号短语（规范化形式：小写、`-`/`_`/连续空白已折叠为单空格）。
/// 在排除鉴权/4xx 非限流码及计费余额错误后，HTTP 429 或命中任一短语即归类为 `rateLimit`。
/// 与前端 `assets/harness/features/sidebar/list-state.js::RATE_LIMIT_SIGNAL_PHRASES` 保持 1:1 镜像，
/// 由 `scripts/harness-core-primitives.test.mjs` 跨语言契约单测强制防漂移。
pub(crate) const RATE_LIMIT_SIGNAL_PHRASES: &[&str] = &[
    "rate limit",
    "ratelimit",
    "too many requests",
    "usage limit",
    "usagelimitexceeded",
    "quota exceeded",
    "quota exhausted",
    "resource exhausted",
    "retry after",
    "throttl",
    "限流",
    "频率限制",
    "请求过于频繁",
    "额度已满",
    "额度用尽",
];

/// 将限流/账单分类文本归一化：统一小写，并将 `-`、`_` 与任意连续空白折叠为单个空格。
/// 与前端 `assets/harness/features/sidebar/list-state.js::normalizeRateLimitText` 保持 1:1 等价。
fn normalize_rate_limit_text(raw: &str) -> String {
    let mut normalized = String::with_capacity(raw.len());
    let mut pending_space = false;
    for ch in raw.chars() {
        if ch == '-' || ch == '_' || ch.is_whitespace() {
            if !normalized.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            normalized.push(' ');
            pending_space = false;
        }
        for lower in ch.to_lowercase() {
            normalized.push(lower);
        }
    }
    normalized
}

/// 按 JSON 字段边界逐段提取可分类文本（仅收集字符串值及 Codex 变体键，不将无关对象键名或相邻字段拼成一整串），
/// 避免如 `{"account_id":"1","code":"rate_limit_exceeded","hint":"see credits page"}` 跨字段误命中账户余额排除词。
fn collect_error_text_segments(value: &Value, depth: u8, out: &mut Vec<String>) {
    if depth >= MAX_ERROR_TEXT_DEPTH {
        return;
    }
    match value {
        Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return;
            }
            // 若字符串内嵌 JSON 对象（如 `API Error: 429 {"error":{...}}`），拆分前缀与结构化值，保持字段隔离。
            if depth + 1 < MAX_ERROR_TEXT_DEPTH
                && let Some(start) = trimmed.find('{')
                && let Ok(parsed) = serde_json::from_str::<Value>(&trimmed[start..])
                && parsed.is_object()
            {
                let prefix = trimmed[..start].trim();
                if !prefix.is_empty() {
                    let normalized = normalize_rate_limit_text(prefix);
                    if !normalized.is_empty() {
                        out.push(normalized);
                    }
                }
                collect_error_text_segments(&parsed, depth + 1, out);
                return;
            }
            let normalized = normalize_rate_limit_text(trimmed);
            if !normalized.is_empty() {
                out.push(normalized);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_error_text_segments(item, depth + 1, out);
            }
        }
        Value::Object(map) => {
            for (key, val) in map {
                // Codex `codexErrorInfo` / `codex_error_info` 可能以单键对象携带枚举变体名（如 `{"usageLimitExceeded": {}}`）。
                if matches!(key.as_str(), "codexErrorInfo" | "codex_error_info")
                    && let Some(variant_map) = val.as_object()
                {
                    for variant_key in variant_map.keys() {
                        let normalized = normalize_rate_limit_text(variant_key);
                        if !normalized.is_empty() {
                            out.push(normalized);
                        }
                    }
                }
                collect_error_text_segments(val, depth + 1, out);
            }
        }
        _ => {}
    }
}

pub(crate) fn is_rate_limit_error(error: &Value) -> bool {
    if error["backendAuthRequired"] == true
        || parse_http_status_value(&error["statusCode"])
            == Some(crate::BACKEND_AUTH_REQUIRED_STATUS)
        || parse_http_status_value(&error["code"]) == Some(crate::BACKEND_AUTH_REQUIRED_STATUS)
    {
        return false;
    }
    let status = extract_error_http_status(error);
    if matches!(status, Some(400 | 401 | 402 | 403)) {
        return false;
    }
    let mut segments = Vec::new();
    collect_error_text_segments(error, 0, &mut segments);
    // 计费余额不足/鉴权受限即使带 429 或 quota/limit 字样，也不得误标为“触发流量限制”；
    // 逐片段匹配规范化词表，前后端 1:1 镜像，避免不同分隔符遗漏或跨 JSON 字段误排。
    if segments.iter().any(|segment| {
        BILLING_EXCLUSION_PHRASES
            .iter()
            .any(|phrase| segment.contains(phrase))
    }) {
        return false;
    }
    status == Some(429)
        || segments.iter().any(|segment| {
            RATE_LIMIT_SIGNAL_PHRASES
                .iter()
                .any(|phrase| segment.contains(phrase))
        })
}

fn compact_outcome_error(error: &Value) -> Value {
    if !is_meaningful_error(error) {
        return Value::Null;
    }
    if serde_json::to_vec(error).is_ok_and(|bytes| bytes.len() <= 1024) {
        return error.clone();
    }
    let message = error
        .as_str()
        .or_else(|| error["nativeMessage"].as_str())
        .or_else(|| error["message"].as_str())
        .unwrap_or("");
    let truncated: String = message.chars().take(240).collect();
    let mut summary = json!({ "message": truncated });
    for field in [
        "source",
        "statusCode",
        "statusCodeSource",
        "upstreamStatusCode",
        "code",
        "errorCode",
    ] {
        if let Some(val) = error.get(field).filter(|v| !v.is_null()) {
            summary[field] = val.clone();
        }
    }
    summary
}

/// 识别 Antigravity 官方 `agy acp` 拆出的尾部 `error` 项（仅看末项，中途出现 error 但正常收尾的轮次不算失败）。
/// 与 `antigravity::editable_last_message` / `turn_ended_with_acp_error_key` 保持同一判定口径。
fn trailing_antigravity_error(turn: &Value) -> Option<Value> {
    let last_item = TurnRef::new(turn).items().last()?;
    if !last_item.is_type("error") || last_item.source() != Some("antigravity") {
        return None;
    }
    let last_raw = last_item.as_value();
    let mut summary = json!({ "source": "antigravity" });
    for field in [
        "message",
        "nativeMessage",
        "statusCode",
        "statusCodeSource",
        "upstreamStatusCode",
        "code",
        "errorCode",
    ] {
        if let Some(val) = last_raw.get(field).filter(|v| !v.is_null()) {
            summary[field] = val.clone();
        }
    }
    Some(summary)
}

/// 三实例（Codex、Claude、Antigravity）共用的末轮结果投影：
/// 仅在会话空闲且末轮已退出流式态时返回 `lastTurnOutcome`，用于左侧列表与侧边标签红三角（执行失败/触发流量限制）持久化及优先事项异常保护（标题区已按 UI-001 去除状态图标）；
/// 新一轮开始、活动态或未知终态返回 `Null`；服务重启或用户取消产生的 `interrupted` 轮保留中断语义，不因提示性 `error` 强挂红三角。
/// 同时识别 Antigravity 末轮由 ACP 错误帧拆出的尾部 `{"type":"error","source":"antigravity"}` 项，避免会话列表误标为“已完成”。
pub(crate) fn latest_turn_outcome<T: std::borrow::Borrow<Value>>(
    turns: &[T],
    active: bool,
) -> Value {
    if active {
        return Value::Null;
    }
    let Some(turn) = turns.last().map(std::borrow::Borrow::borrow) else {
        return Value::Null;
    };
    let turn_ref = TurnRef::new(turn);
    let raw_status = turn_ref.status_str().unwrap_or("completed");
    if matches!(
        raw_status,
        "inProgress" | "pending" | "active" | "running" | "unknown"
    ) {
        return Value::Null;
    }
    let turn_error = turn.get("error").filter(|error| is_meaningful_error(error));
    let trailing_error = if turn_error.is_none() {
        trailing_antigravity_error(turn)
    } else {
        None
    };
    let effective_error = turn_error.or(trailing_error.as_ref());
    let has_error = effective_error.is_some();
    let is_interrupted = matches!(raw_status, "interrupted" | "cancelled" | "canceled");
    let effective_status = if is_interrupted {
        "interrupted"
    } else if has_error {
        "failed"
    } else {
        raw_status
    };
    let kind = if is_interrupted {
        "interrupted"
    } else if effective_status != "failed" {
        "completed"
    } else if effective_error.is_some_and(is_rate_limit_error) {
        "rateLimit"
    } else {
        "failed"
    };
    let mut outcome = json!({
        "turnId": turn_ref.turn_id(),
        "status": effective_status,
        "kind": kind,
        "error": if let Some(error) = effective_error {
            compact_outcome_error(error)
        } else {
            Value::Null
        },
    });
    if let Some(completed_at_ms) = turn_completed_at_ms(turn) {
        outcome["completedAtMs"] = json!(completed_at_ms);
    }
    outcome
}

pub(crate) fn turn_outcome_is_failed(outcome: &Value) -> bool {
    matches!(outcome["kind"].as_str(), Some("failed" | "rateLimit"))
        || outcome["status"] == "failed"
}

/// 按挂起请求的原生方法名精确派生 `status.activeFlags`（`waitingOnApproval` / `waitingOnUserInput`），
/// 避免把问答回复或未知类型请求硬编码猜成审批。
pub(crate) fn waiting_active_flags_from_requests(requests: &[Value]) -> Vec<&'static str> {
    let mut approval = false;
    let mut reply = false;
    for request in requests {
        match request["method"].as_str() {
            Some(
                "item/commandExecution/requestApproval"
                | "item/fileChange/requestApproval"
                | "item/permissions/requestApproval",
            ) => approval = true,
            Some("item/tool/requestUserInput" | "remote/requestUserInputAsync") => reply = true,
            _ => {}
        }
    }
    let mut flags = Vec::new();
    if approval {
        flags.push("waitingOnApproval");
    }
    if reply {
        flags.push("waitingOnUserInput");
    }
    flags
}

/// 将挂起审批/提问请求统一脱敏后写入会话视图，非空时同步写入 `waiting` 状态与 `priority.attentionState`。
pub(crate) fn apply_waiting_requests(view: &mut Value, mut requests: Vec<Value>) {
    for request in &mut requests {
        crate::public_sanitize::sanitize_public_request(request);
    }
    if !requests.is_empty() {
        let flags = waiting_active_flags_from_requests(&requests);
        let status = json!({ "type": "waiting", "activeFlags": flags });
        view["status"] = status.clone();
        if !view["priority"].is_object() {
            view["priority"] = json!({});
        }
        view["priority"]["status"] = status;
        // 保留 waiting 执行/删除保护；网页再按请求方法选择审批或回复图标。
        view["priority"]["attentionState"] = json!("waiting");
    }
    view["requests"] = json!(requests);
}

/// 判断原生 `status.activeFlags` 是否包含等待审批（`waitingOnApproval`）或等待用户输入（`waitingOnUserInput`）标记。
pub(crate) fn status_has_waiting_active_flags(status: &Value) -> bool {
    status["activeFlags"].as_array().is_some_and(|flags| {
        flags
            .iter()
            .any(|flag| flag == "waitingOnApproval" || flag == "waitingOnUserInput")
    })
}

fn is_streaming_item(item: ItemRef<'_>) -> bool {
    matches!(
        item.status_str(),
        Some("inProgress" | "pending" | "active" | "running")
    )
}

pub(crate) fn project_message_timestamps(turn: &mut Value) {
    let turn_started_at_ms = turn_started_at_ms(turn);
    let turn_completed_at_ms = turn_completed_at_ms(turn);
    let aeon_assistant_started_at_ms_by_id = turn["aeonAssistantMessageStartedAtMsById"].clone();
    let assistant_started_at_ms_by_id = turn["assistantMessageStartedAtMsById"].clone();
    let final_assistant_started_at_ms = milliseconds_value(&turn["finalAssistantStartedAtMs"]);
    let Some(items) = turn["items"].as_array_mut() else {
        return;
    };
    let first_user_id = items.iter().map(ItemRef::new).find_map(|item| {
        matches!(item.kind(), Some("userMessage" | "steeringUserMessage"))
            .then(|| item.id())
            .flatten()
            .map(str::to_owned)
    });
    let assistant_ids: Vec<String> = items
        .iter()
        .map(ItemRef::new)
        .filter(|item| item.is_type("agentMessage"))
        .filter_map(|item| item.id().map(str::to_owned))
        .collect();
    let last_assistant_id = assistant_ids.last().cloned();

    // 用户要求 Codex、Claude 与 Antigravity 的消息操作栏统一显示真实时间；
    // 只使用原生消息/轮次时间，绝不用页面渲染或回放时刻补造时间。
    // 同时须避免对仍在流式输出（inProgress/pending/active/running）的 agentMessage 提前投影 sentAtMs，
    // 否则前端 features/messages/message-actions.js 在未可复制前会提前渲染出仅含时间的残缺操作栏。
    for item in items {
        let item_ref = ItemRef::new(item);
        let item_type = item_ref.kind();
        let id = item_ref.id().unwrap_or_default();
        let existing = milliseconds_value(&item["sentAtMs"])
            .or_else(|| milliseconds_value(&item["messageMetadata"]["sentAtMs"]));
        let sent_at_ms = match item_type {
            Some("userMessage" | "steeringUserMessage") => existing
                .or_else(|| milliseconds_value(&item["startedAtMs"]))
                .or_else(|| {
                    (first_user_id.as_deref() == Some(id))
                        .then_some(turn_started_at_ms)
                        .flatten()
                }),
            Some("agentMessage") if item["delivery"] != "async" && !is_streaming_item(item_ref) => {
                existing
                    .or_else(|| milliseconds_value(&item["startedAtMs"]))
                    .or_else(|| timestamp_by_id(&aeon_assistant_started_at_ms_by_id, id))
                    .or_else(|| timestamp_by_id(&assistant_started_at_ms_by_id, id))
                    .or_else(|| {
                        (last_assistant_id.as_deref() == Some(id))
                            .then_some(final_assistant_started_at_ms)
                            .flatten()
                    })
                    // 部分服务版本只提供轮次结束时间；这是原生生命周期时间，仍优于隐藏消息时间。
                    .or_else(|| {
                        (last_assistant_id.as_deref() == Some(id))
                            .then_some(turn_completed_at_ms)
                            .flatten()
                    })
            }
            _ => None,
        };
        if let Some(sent_at_ms) = sent_at_ms {
            item["sentAtMs"] = json!(sent_at_ms);
        }
    }
}

pub fn normalize_history_turn(mut turn: Value) -> Value {
    let running = matches!(
        lifecycle_status(&turn["status"]),
        Some("inProgress" | "active" | "running")
    );
    let completed_ids = turn["completedItemIds"].as_object().cloned();
    for item in turn["items"].as_array_mut().into_iter().flatten() {
        let Some(_) = item.as_object() else { continue };
        let raw_status = lifecycle_status(&item["status"]).map(str::to_string);
        let terminal_status = raw_status.as_deref().filter(|status| {
            matches!(
                *status,
                "completed" | "failed" | "interrupted" | "cancelled" | "canceled"
            )
        });
        let completed_by_id = item["id"]
            .as_str()
            .and_then(|id| completed_ids.as_ref().and_then(|ids| ids.get(id)))
            == Some(&Value::Bool(true));
        let has_completed_time = item["completedAtMs"].as_u64().is_some();
        let has_error = item.get("error").is_some_and(|error| {
            !error.is_null() && error != false && error.as_str().is_none_or(|text| !text.is_empty())
        });
        let outcome_failed = item["success"] == false
            || item["result"]["isError"] == true
            || has_error
            || item["exitCode"].as_i64().is_some_and(|code| code != 0);
        let has_outcome = item["success"].is_boolean()
            || item["exitCode"].as_i64().is_some()
            || item["result"]["isError"].is_boolean()
            || has_error;
        let complete =
            terminal_status.is_some() || completed_by_id || has_completed_time || has_outcome;
        let known_pending = running
            && (item["startedAtMs"].as_u64().is_some()
                || completed_ids.is_some() && item["id"].as_str().is_some_and(|id| !id.is_empty()));
        // 原生完成标记才是执行结果依据；工具声明的时长、经过时间或轮次结束均不能证明成功。
        let status = if let Some(status) = terminal_status.filter(|status| *status != "completed") {
            status
        } else if complete {
            if outcome_failed {
                "failed"
            } else {
                "completed"
            }
        } else if let Some(status) = raw_status.as_deref().filter(|status| !status.is_empty()) {
            status
        } else if known_pending {
            "inProgress"
        } else {
            "unknown"
        };
        item["status"] = json!(status);
        item["remoteItemCompleted"] = json!(complete);
    }
    project_message_timestamps(&mut turn);
    turn
}

/// 统一解析三端历史分页条数参数 `limit`：
/// - `null` / 缺省返回 `default_limit`（兼容旧调用与测试）；
/// - 正整数在 `u64` 上先钳位至 `1..=20` 再转 `usize`（防止 32 位截断）；
/// - `0`、负数、浮点、字符串、布尔、对象一律返回错误（由外层映射为 HTTP 400）。
pub fn parse_history_page_limit(
    value: &Value,
    default_limit: usize,
) -> Result<usize, &'static str> {
    match value {
        Value::Null => Ok(default_limit),
        Value::Number(n) => match n.as_u64() {
            Some(v) if v >= 1 => Ok(usize::try_from(v.clamp(1, 20)).unwrap_or(20)),
            _ => Err("历史分页条数无效"),
        },
        _ => Err("历史分页条数无效"),
    }
}

pub(crate) struct TurnItemsMessages {
    pub(crate) invalid_turn_id: &'static str,
    pub(crate) invalid_item_cursor: &'static str,
    pub(crate) turn_not_found: &'static str,
}

/// 按 `payload["turnId"]` 从内存轮次切片定位单轮并构造 `scope = "items"` 响应，
/// 使主会话与子代理正文内失效图片可单轮重试恢复。
/// 若 `payload["turnId"]` 为 null 则返回 `Ok(None)`，由调用方继续常规历史分页；
/// 命中轮次通过 `project_turn` 惰性投影，不按后端名分支。
pub(crate) fn resolve_turn_items_from_slice<'a, T, F>(
    turns: &'a [T],
    thread_id: &str,
    backend: &str,
    payload: &Value,
    messages: TurnItemsMessages,
    project_turn: F,
) -> anyhow::Result<Option<Value>>
where
    T: std::borrow::Borrow<Value>,
    F: FnOnce(usize, &'a Value) -> anyhow::Result<std::borrow::Cow<'a, Value>>,
{
    if payload["turnId"].is_null() {
        return Ok(None);
    }
    let turn_id = payload["turnId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| crate::api_error::ApiError::new(400, messages.invalid_turn_id))?;
    if !payload["itemCursor"].is_null() {
        return Err(crate::api_error::ApiError::new(400, messages.invalid_item_cursor).into());
    }
    let (seq, turn) = turns
        .iter()
        .enumerate()
        .find(|(_, turn)| turn.borrow()["id"] == turn_id)
        .map(|(seq, turn)| (seq, turn.borrow()))
        .ok_or_else(|| crate::api_error::ApiError::new(404, messages.turn_not_found))?;
    let projected = project_turn(seq, turn)?;
    let items = projected["items"].as_array().cloned().unwrap_or_default();
    Ok(Some(json!({
        "ok": true,
        "scope": "items",
        "threadId": thread_id,
        "turnId": turn_id,
        "data": items,
        "itemsPageComplete": true,
        "itemsComplete": true,
        "itemsNextCursor": Value::Null,
        "transcriptEvents": [],
        "backend": backend,
    })))
}

/// 构造只读子代理模型列表响应：从 `thread["model"]` 提取非空模型元数据，不触发 CLI/ACP 启动。
pub(crate) fn build_subagent_models_response(thread: &Value, backend: &str) -> Value {
    let data: Vec<Value> = thread["model"]
        .as_str()
        .filter(|model| !model.is_empty())
        .map(|model| {
            json!({
                "id": model,
                "model": model,
                "displayName": model,
                "supportedReasoningEfforts": [],
            })
        })
        .into_iter()
        .collect();
    json!({
        "ok": true,
        "backend": backend,
        "readOnly": true,
        "data": data,
        "defaultModel": thread["model"],
        "defaultReasoningEffort": thread["reasoningEffort"],
    })
}

fn is_terminal_lifecycle_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("completed" | "failed" | "interrupted" | "declined" | "cancelled" | "canceled")
    )
}

fn is_active_lifecycle_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("inProgress" | "active" | "running" | "pending")
    )
}

/// 前后端完全同构的指纹条目完成态判定（与前端 live-store.js `isFingerprintItemCompleted` 一一对应）：
/// 1. 显式进行中状态优先判未完成（避免 AGY 子代理卡片含工具完成时间戳 completedAtMs 但状态仍为 inProgress 时误判）；
/// 2. 兼容终态枚举、remoteItemCompleted、completedAtMs 及 contextCompaction.completed；
/// 3. 终态轮次中缺失原生 status 的纯展示类消息按终态口径计，消除 Codex latest_turn 与 SSE/history 的状态分裂。
fn fingerprint_item_completed(item: ItemRef<'_>, turn_terminal: bool) -> bool {
    let raw = item.as_value();
    let status = item.status_str();
    if is_active_lifecycle_status(status) {
        return false;
    }
    if raw["remoteItemCompleted"] == true
        || is_terminal_lifecycle_status(status)
        || raw["completedAtMs"].is_number()
        || item.is_type("goalCompleted")
        || (item.is_type("contextCompaction") && raw["completed"] == true)
    {
        return true;
    }
    turn_terminal
        && matches!(
            item.kind(),
            Some(
                "userMessage"
                    | "agentMessage"
                    | "reasoning"
                    | "plan"
                    | "modelChanged"
                    | "modelRerouted"
                    | "claudeLocalCommand"
                    | "claudeNotice"
                    | "claudeTaskNotification"
            )
        )
}

fn is_subagent_fingerprint_item(item: ItemRef<'_>) -> bool {
    matches!(
        item.kind(),
        Some("collabAgentToolCall" | "subAgentActivity" | "multiAgentAction")
    )
}

fn is_inline_meta_event_item(item: ItemRef<'_>) -> bool {
    matches!(item.kind(), Some("modelChanged" | "modelRerouted"))
}

fn utf16_len(text: Option<&str>) -> usize {
    text.map_or(0, |s| s.encode_utf16().count())
}

fn reasoning_parts_utf16_len(parts: &Value) -> usize {
    match parts {
        Value::String(s) => s.encode_utf16().count(),
        Value::Array(arr) => arr
            .iter()
            .map(|part| match part {
                Value::String(s) => s.encode_utf16().count(),
                Value::Object(map) => utf16_len(map.get("text").and_then(Value::as_str)),
                _ => 0,
            })
            .sum(),
        _ => 0,
    }
}

/// 计算单条消息的可见流式文本 UTF-16 长度（与前端 JS `String.length` 精确一致），
/// 用于检测同一 `inProgress` 条目在后端已继续流式增长但前端漏帧的场景。
fn item_visible_content_len(item: &Value) -> usize {
    let mut total = utf16_len(item["text"].as_str()) + utf16_len(item["aggregatedOutput"].as_str());
    if item["type"] == "reasoning" {
        total += reasoning_parts_utf16_len(&item["summary"]);
        total += reasoning_parts_utf16_len(&item["content"]);
    }
    total
}

/// 统一构造三端 `/api/read/thread` 的轻量 `historyFingerprint`，供前端多会话实时状态池静默核对：
/// - 覆盖轮次数、末轮 ID 与归一化状态、末轮核心条目数（排除仅由 transcriptEvents 注入的 modelChanged/modelRerouted）、
///   末条 ID/归一化状态/UTF-16 文本长度；
/// - 额外携带末轮非终态条数 `incompleteItemCount`（捕捉并发非末条完成）、
///   压缩条目数 `checkpointCount`（捕捉自动压缩插入）及三端子代理卡片状态摘要 `subagentStates`；
/// - `truncatable` 标记末轮是否会被服务端单轮消息分页截断（如 Codex 超过 40 条），防止分页轮次假阴性误重拉。
pub fn build_history_fingerprint(
    turn_count: Option<usize>,
    latest_turn: Option<&Value>,
    truncatable: bool,
) -> Value {
    let latest_turn_ref = latest_turn.map(TurnRef::new);
    let latest_turn_status = latest_turn_ref.and_then(TurnRef::status_str);
    let turn_terminal = is_terminal_lifecycle_status(latest_turn_status);
    let core_items: Vec<ItemRef<'_>> = latest_turn_ref
        .map(|turn| {
            turn.items()
                .filter(|item| !is_inline_meta_event_item(*item))
                .collect()
        })
        .unwrap_or_default();
    let last_item = core_items.last().copied();
    let incomplete_item_count = core_items
        .iter()
        .copied()
        .filter(|item| !fingerprint_item_completed(*item, turn_terminal))
        .count();
    let checkpoint_count = core_items
        .iter()
        .filter(|item| item.is_type("contextCompaction"))
        .count();
    let latest_item_content_len =
        last_item.map_or(0, |item| item_visible_content_len(item.as_value()));
    let subagent_states: Vec<Value> = core_items
        .iter()
        .copied()
        .filter(|item| is_subagent_fingerprint_item(*item))
        .map(|item| {
            let raw = item.as_value();
            let states_obj = raw
                .get("agentsStates")
                .and_then(Value::as_object)
                .or_else(|| raw.get("agents_states").and_then(Value::as_object));
            let mut agents: Vec<(&str, &str)> = states_obj
                .into_iter()
                .flatten()
                .map(|(k, v)| {
                    let st = v
                        .as_str()
                        .or_else(|| lifecycle_status(&v["status"]))
                        .unwrap_or("");
                    (k.as_str(), st)
                })
                .collect();
            agents.sort_unstable();
            json!({
                "id": raw.get("id").cloned().unwrap_or(Value::Null),
                "status": item.status_str().map(Value::from).unwrap_or(Value::Null),
                "displayStatus": item.display_status_str().map(Value::from).unwrap_or(Value::Null),
                "agentThreadId": item.agent_thread_id().map(Value::from).unwrap_or(Value::Null),
                "agents": agents.into_iter().map(|(k, st)| json!([k, st])).collect::<Vec<_>>(),
            })
        })
        .collect();
    let mut fp = json!({
        "turnCount": turn_count.map(Value::from).unwrap_or(Value::Null),
        "latestTurnId": latest_turn
            .and_then(|turn| turn.get("id").or_else(|| turn.get("turnId")))
            .cloned()
            .unwrap_or(Value::Null),
        "latestTurnStatus": latest_turn_status.map(Value::from).unwrap_or(Value::Null),
        "latestItemCount": core_items.len(),
        "latestItemId": last_item.and_then(|item| item.as_value().get("id")).cloned().unwrap_or(Value::Null),
        "latestItemStatus": last_item
            .and_then(ItemRef::status_str)
            .map(Value::from)
            .unwrap_or(Value::Null),
        "incompleteItemCount": incomplete_item_count,
        "latestItemContentLen": latest_item_content_len,
        "checkpointCount": checkpoint_count,
        "truncatable": truncatable,
    });
    if !subagent_states.is_empty() {
        fp["subagentStates"] = Value::Array(subagent_states);
    }
    fp
}

/// 三实例统一的目标完成/取消事件项构造契约（Codex / Claude / Antigravity 共用单一字段口径）。
#[derive(Default)]
pub(crate) struct GoalCompletedSpec<'a> {
    pub id: String,
    pub backend: &'a str,
    pub outcome: &'a str,
    pub objective: Option<&'a str>,
    pub reason: Option<&'a str>,
    pub completed_at_ms: Option<u64>,
    pub duration_ms: Option<u64>,
    pub duration_source: Option<&'a str>,
    pub tokens_used: Option<u64>,
    pub iterations: Option<u64>,
    pub goal_created_at: Option<u64>,
}

pub(crate) fn build_goal_completed_item(spec: GoalCompletedSpec<'_>) -> Value {
    let mut item = json!({
        "id": spec.id,
        "type": "goalCompleted",
        "backend": spec.backend,
        "outcome": spec.outcome,
        "remoteInlineEvent": true,
    });
    if let Some(created) = spec.goal_created_at.filter(|&v| v > 0) {
        item["goalCreatedAt"] = json!(created);
    }
    if let Some(obj) = spec.objective.map(str::trim).filter(|s| !s.is_empty()) {
        item["objective"] = json!(obj);
    }
    if let Some(reason) = spec.reason.map(str::trim).filter(|s| !s.is_empty()) {
        item["reason"] = json!(reason);
    }
    if let Some(at) = spec.completed_at_ms.filter(|&v| v > 0) {
        item["completedAtMs"] = json!(at);
    }
    if let Some(ms) = spec
        .duration_ms
        .filter(|&v| v > 0 || spec.duration_source == Some("native"))
    {
        item["durationMs"] = json!(ms);
        if let Some(src) = spec.duration_source.filter(|s| !s.is_empty()) {
            item["durationSource"] = json!(src);
        }
    }
    if let Some(tokens) = spec.tokens_used.filter(|&v| v > 0) {
        item["tokensUsed"] = json!(tokens);
    }
    if let Some(iterations) = spec.iterations.filter(|&v| v > 0) {
        item["iterations"] = json!(iterations);
    }
    item
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_tool_status_uses_completion_dictionary_and_times_instead_of_requested_duration() {
        let sleep = json!({
            "id":"sleep-tool","type":"sleep","durationMs":15000,"startedAtMs":1793490014982u64
        });
        let turn = json!({
            "turnId":"turn","status":"inProgress","completedItemIds":{},"items":[sleep]
        });
        let active = normalize_history_turn(turn.clone());
        assert_eq!(active["items"][0]["status"], "inProgress");
        assert_eq!(active["items"][0]["remoteItemCompleted"], false);
        assert_eq!(active["items"][0]["durationMs"], 15000);
        assert!(turn["items"][0].get("status").is_none());
        assert!(active["items"][0].get("completedAtMs").is_none());

        let mut by_id = turn.clone();
        by_id["completedItemIds"]["sleep-tool"] = json!(true);
        let completed = normalize_history_turn(by_id);
        assert_eq!(completed["items"][0]["status"], "completed");
        assert_eq!(completed["items"][0]["remoteItemCompleted"], true);
        let mut by_time = turn;
        by_time["items"][0]["completedAtMs"] = json!(1793490029985u64);
        let completed = normalize_history_turn(by_time);
        assert_eq!(completed["items"][0]["status"], "completed");
        assert_eq!(completed["items"][0]["startedAtMs"], 1793490014982u64);
        assert_eq!(completed["items"][0]["completedAtMs"], 1793490029985u64);
    }

    #[test]
    fn native_message_timestamps_project_real_user_and_assistant_times() {
        let projected = normalize_history_turn(json!({
            "turnId":"turn","status":"completed",
            "turnStartedAtMs":1000,"turnCompletedAtMs":5000,
            "assistantMessageStartedAtMsById":{"answer":3200},
            "items":[
                {"id":"user","type":"userMessage","content":[]},
                {"id":"answer","type":"agentMessage","text":"完成"},
                {"id":"async","type":"agentMessage","delivery":"async","text":"后台通知"}
            ]
        }));
        assert_eq!(projected["items"][0]["sentAtMs"], 1000);
        assert_eq!(projected["items"][1]["sentAtMs"], 3200);
        assert!(projected["items"][2].get("sentAtMs").is_none());

        let preserved = normalize_history_turn(json!({
            "turnId":"turn","status":"completed",
            "turnStartedAtMs":1000,"turnCompletedAtMs":5000,
            "finalAssistantStartedAtMs":3300,
            "items":[
                {"id":"user","type":"userMessage","sentAtMs":1500,"content":[]},
                {"id":"answer","type":"agentMessage","startedAtMs":2800,"text":"完成"}
            ]
        }));
        assert_eq!(preserved["items"][0]["sentAtMs"], 1500);
        assert_eq!(preserved["items"][1]["sentAtMs"], 2800);

        let final_fallback = normalize_history_turn(json!({
            "turnId":"turn","status":"completed",
            "turnStartedAtMs":1000,"turnCompletedAtMs":5000,
            "finalAssistantStartedAtMs":3300,
            "items":[
                {"id":"user","type":"userMessage","content":[]},
                {"id":"answer","type":"agentMessage","text":"完成"}
            ]
        }));
        assert_eq!(final_fallback["items"][1]["sentAtMs"], 3300);

        let mut streaming = json!({
            "id":"streaming","status":"inProgress",
            "turnStartedAtMs":1000,
            "items":[
                {"id":"user","type":"userMessage","content":[]},
                {"id":"prev","type":"agentMessage","status":"completed","startedAtMs":1500,"text":"前序"},
                {"id":"live","type":"agentMessage","status":"inProgress","startedAtMs":2200,"text":"输出中"}
            ]
        });
        project_message_timestamps(&mut streaming);
        assert_eq!(streaming["items"][0]["sentAtMs"], 1000);
        assert_eq!(streaming["items"][1]["sentAtMs"], 1500);
        assert!(
            streaming["items"][2].get("sentAtMs").is_none(),
            "流式输出中的 agentMessage 不得提前投影 sentAtMs"
        );
    }

    #[test]
    fn native_tool_status_preserves_failed_and_interrupted_outcomes_and_rejects_unknown_success() {
        for item in [
            json!({"id":"tool","type":"commandExecution","status":"completed","exitCode":7}),
            json!({"id":"tool","type":"dynamicToolCall","success":false}),
            json!({"id":"tool","type":"mcpToolCall","result":{"isError":true,"content":[]}}),
            json!({"id":"tool","type":"customTool","error":{"message":"actual failure"}}),
        ] {
            let projected = normalize_history_turn(json!({
                "status":"completed","completedItemIds":{"tool":true},"items":[item]
            }));
            assert_eq!(projected["items"][0]["status"], "failed");
            assert_eq!(projected["items"][0]["remoteItemCompleted"], true);
        }
        let interrupted = normalize_history_turn(json!({
            "status":"interrupted","completedItemIds":{"tool":true},"items":[{
                "id":"tool","type":"commandExecution","status":"interrupted","exitCode":130
            }]
        }));
        assert_eq!(interrupted["items"][0]["status"], "interrupted");
        assert_eq!(interrupted["items"][0]["exitCode"], 130);
        for status in ["completed", "failed", "interrupted"] {
            let unknown = normalize_history_turn(json!({
                "status":status,"completedItemIds":{},"items":[{
                    "id":"tool","type":"sleep","durationMs":1,"startedAtMs":1000
                }]
            }));
            assert_eq!(unknown["items"][0]["status"], "unknown");
            assert_eq!(unknown["items"][0]["remoteItemCompleted"], false);
        }
        let malformed_ids = normalize_history_turn(json!({
            "status":"inProgress","completedItemIds":["tool"],"items":[{"id":"tool","type":"sleep"}]
        }));
        assert_eq!(malformed_ids["items"][0]["status"], "unknown");
        assert_eq!(malformed_ids["items"][0]["remoteItemCompleted"], false);
        let explicit = normalize_history_turn(json!({
            "status":"inProgress","items":[{
                "id":"tool","type":"customTool","status":{"type":"inProgress"}
            }]
        }));
        assert_eq!(explicit["items"][0]["status"], "inProgress");
    }

    #[test]
    fn latest_turn_outcome_and_waiting_flags_align_across_instances() {
        // 1) 普通失败与 429/RESOURCE_EXHAUSTED 限流分类。
        let failed = latest_turn_outcome(
            &[json!({
                "id": "turn-fail",
                "status": "failed",
                "turnCompletedAtMs": 5000,
                "error": { "source": "claude", "statusCode": 500, "message": "upstream failed" }
            })],
            false,
        );
        assert_eq!(failed["turnId"], "turn-fail");
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["kind"], "failed");
        assert_eq!(failed["completedAtMs"], 5000);
        assert!(turn_outcome_is_failed(&failed));

        let rate_limited = latest_turn_outcome(
            &[json!({
                "id": "turn-quota",
                "status": "failed",
                "turnCompletedAtMs": 6000,
                "error": { "source": "antigravity", "nativeMessage": "RESOURCE_EXHAUSTED" }
            })],
            false,
        );
        assert_eq!(rate_limited["kind"], "rateLimit");
        assert!(turn_outcome_is_failed(&rate_limited));

        // 2) 新一轮开始或活动态立即清除旧异常标志。
        assert!(
            latest_turn_outcome(
                &[json!({
                    "id": "turn-fail",
                    "status": "failed",
                    "error": { "message": "boom" }
                })],
                true,
            )
            .is_null()
        );
        assert!(
            latest_turn_outcome(
                &[json!({ "id": "turn-live", "status": "inProgress" })],
                false,
            )
            .is_null()
        );

        // 3) 末轮成功不再标记失败；超长 error 仅保留精简摘要防止撑爆侧栏。
        let ok = latest_turn_outcome(
            &[
                json!({ "id": "t1", "status": "failed", "error": { "message": "old" } }),
                json!({ "id": "t2", "status": "completed", "turnCompletedAtMs": 7000 }),
            ],
            false,
        );
        assert_eq!(ok["status"], "completed");
        assert_eq!(ok["kind"], "completed");
        assert!(!turn_outcome_is_failed(&ok));

        let huge = "x".repeat(4096);
        let compact = latest_turn_outcome(
            &[json!({
                "id": "t-huge",
                "status": "failed",
                "error": {
                    "source": "antigravity",
                    "statusCode": 503,
                    "statusCodeSource": "localFallback",
                    "message": huge
                }
            })],
            false,
        );
        assert_eq!(compact["kind"], "failed");
        assert_eq!(compact["error"]["statusCodeSource"], "localFallback");
        assert!(serde_json::to_vec(&compact["error"]).unwrap().len() < 1024);

        // 4) 嵌套 JSON 壳、API Error 前缀、计费余额不足不误判限流、空错误过滤与重启中断轮语义。
        assert_eq!(
            latest_turn_outcome(
                &[json!({
                    "id": "t-nested",
                    "status": "failed",
                    "error": { "message": "{\"error\":{\"status\":429,\"message\":\"slow down\"}}" }
                })],
                false,
            )["kind"],
            "rateLimit"
        );
        assert_eq!(
            latest_turn_outcome(
                &[json!({
                    "id": "t-api-prefix",
                    "status": "failed",
                    "error": { "message": "API Error: 429 overloaded" }
                })],
                false,
            )["kind"],
            "rateLimit"
        );
        assert_eq!(
            latest_turn_outcome(
                &[json!({
                    "id": "t-local-429",
                    "status": "failed",
                    "error": { "statusCode": 429, "statusCodeSource": "localFallback", "message": "internal error" }
                })],
                false,
            )["kind"],
            "failed"
        );
        assert_eq!(
            latest_turn_outcome(
                &[json!({
                    "id": "t-billing",
                    "status": "failed",
                    "error": { "statusCode": 429, "message": "You exceeded your current quota: insufficient_quota" }
                })],
                false,
            )["kind"],
            "failed"
        );
        assert_eq!(
            latest_turn_outcome(
                &[json!({
                    "id": "t-403",
                    "status": "failed",
                    "error": { "statusCode": 403, "message": "quota forbidden" }
                })],
                false,
            )["kind"],
            "failed"
        );
        let empty_err = latest_turn_outcome(
            &[json!({ "id": "t-empty-err", "status": "completed", "error": {} })],
            false,
        );
        assert_eq!(empty_err["status"], "completed");
        assert!(empty_err["error"].is_null());
        assert!(
            latest_turn_outcome(&[json!({ "id": "t-unk", "status": "unknown" })], false).is_null()
        );
        let restarted = latest_turn_outcome(
            &[json!({
                "id": "t-restart",
                "status": "interrupted",
                "error": { "message": "服务曾重启，请核对上下文后继续；未自动重发消息" }
            })],
            false,
        );
        assert_eq!(restarted["status"], "interrupted");
        assert_eq!(restarted["kind"], "interrupted");
        assert!(!turn_outcome_is_failed(&restarted));

        // 4.5) Antigravity 尾部 ACP 错误项投影：尾部 error 标为失败/限流，中途 error 但正常收尾仍为完成，interrupted 保持中断语义。
        let agy_tail_err = latest_turn_outcome(
            &[json!({
                "id": "t-agy-tail-err",
                "status": "completed",
                "error": null,
                "turnCompletedAtMs": 8100,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] },
                    { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "FAILED_PRECONDITION (code 400): region unsupported" }
                ]
            })],
            false,
        );
        assert_eq!(agy_tail_err["status"], "failed");
        assert_eq!(agy_tail_err["kind"], "failed");
        assert_eq!(agy_tail_err["completedAtMs"], 8100);
        assert_eq!(agy_tail_err["error"]["source"], "antigravity");
        assert!(turn_outcome_is_failed(&agy_tail_err));

        let agy_tail_rl = latest_turn_outcome(
            &[json!({
                "id": "t-agy-tail-rl",
                "status": "completed",
                "error": null,
                "items": [
                    { "id": "agy-error-2", "type": "error", "source": "antigravity", "nativeMessage": "RESOURCE_EXHAUSTED: quota exceeded" }
                ]
            })],
            false,
        );
        assert_eq!(agy_tail_rl["status"], "failed");
        assert_eq!(agy_tail_rl["kind"], "rateLimit");
        assert!(turn_outcome_is_failed(&agy_tail_rl));

        let agy_mid_err = latest_turn_outcome(
            &[json!({
                "id": "t-agy-mid-err",
                "status": "completed",
                "error": null,
                "items": [
                    { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "transient" },
                    { "id": "agy-msg-3", "type": "agentMessage", "status": "completed", "text": "ok" }
                ]
            })],
            false,
        );
        assert_eq!(agy_mid_err["status"], "completed");
        assert_eq!(agy_mid_err["kind"], "completed");
        assert!(agy_mid_err["error"].is_null());
        assert!(!turn_outcome_is_failed(&agy_mid_err));

        let agy_interrupted_err = latest_turn_outcome(
            &[json!({
                "id": "t-agy-int",
                "status": "interrupted",
                "error": null,
                "items": [
                    { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "cancelled" }
                ]
            })],
            false,
        );
        assert_eq!(agy_interrupted_err["status"], "interrupted");
        assert_eq!(agy_interrupted_err["kind"], "interrupted");
        assert!(!turn_outcome_is_failed(&agy_interrupted_err));

        // 5) 挂起请求精确派生审批/回复 activeFlags，未知方法不猜成审批。
        assert_eq!(
            waiting_active_flags_from_requests(&[
                json!({ "method": "item/tool/requestUserInput" })
            ]),
            vec!["waitingOnUserInput"]
        );
        assert_eq!(
            waiting_active_flags_from_requests(&[
                json!({ "method": "remote/requestUserInputAsync" })
            ]),
            vec!["waitingOnUserInput"]
        );
        assert_eq!(
            waiting_active_flags_from_requests(&[
                json!({ "method": "item/permissions/requestApproval" })
            ]),
            vec!["waitingOnApproval"]
        );
        assert_eq!(
            waiting_active_flags_from_requests(&[
                json!({ "method": "item/tool/requestUserInput" }),
                json!({ "method": "item/commandExecution/requestApproval" }),
            ]),
            vec!["waitingOnApproval", "waitingOnUserInput"]
        );
        assert!(
            waiting_active_flags_from_requests(&[json!({ "method": "custom/unknownRequest" })])
                .is_empty()
        );
    }

    #[test]
    fn history_fingerprint_and_limit_validation() {
        assert_eq!(parse_history_page_limit(&Value::Null, 10), Ok(10));
        assert_eq!(parse_history_page_limit(&json!(4), 10), Ok(4));
        assert_eq!(parse_history_page_limit(&json!(99), 10), Ok(20));
        assert_eq!(parse_history_page_limit(&json!(1u64 << 33), 10), Ok(20));
        for bad in [
            json!(0),
            json!(-3),
            json!(4.5),
            json!("4"),
            json!(false),
            json!({}),
        ] {
            assert!(
                parse_history_page_limit(&bad, 10).is_err(),
                "应拒绝非法 limit: {bad}"
            );
        }

        let turn = json!({
            "id": "turn-1",
            "status": { "type": "inProgress" },
            "items": [
                { "id": "u-1", "type": "userMessage", "status": "completed" },
                {
                    "id": "sub-1",
                    "type": "collabAgentToolCall",
                    "status": "inProgress",
                    "agentsStates": { "child-a": { "status": "active" } }
                },
                { "id": "cmp-1", "type": "contextCompaction", "status": "completed" },
                { "id": "a-1", "type": "agentMessage", "status": "inProgress", "text": "中文abc" }
            ]
        });
        let fp = build_history_fingerprint(Some(3), Some(&turn), true);
        assert_eq!(fp["turnCount"], 3);
        assert_eq!(fp["latestTurnId"], "turn-1");
        assert_eq!(fp["latestTurnStatus"], "inProgress");
        assert_eq!(fp["latestItemCount"], 4);
        assert_eq!(fp["latestItemId"], "a-1");
        assert_eq!(fp["latestItemStatus"], "inProgress");
        assert_eq!(fp["incompleteItemCount"], 2);
        assert_eq!(fp["checkpointCount"], 1);
        assert_eq!(fp["latestItemContentLen"], 5);
        assert_eq!(fp["truncatable"], true);
        assert_eq!(fp["subagentStates"][0]["id"], "sub-1");
        assert_eq!(
            fp["subagentStates"][0]["agents"],
            json!([["child-a", "active"]])
        );

        // 2) 校验三端完成态契约、内联元事件过滤与子代理状态字节序/字段对齐：
        // - AGY collabAgentToolCall 带 completedAtMs 但 status=inProgress 必须判未完成；
        // - Claude claudeLocalCommand 仅带 completedAtMs 无 status 必须判已完成；
        // - Codex 终态轮次缺失 status 的 userMessage/agentMessage 判已完成；
        // - modelChanged / modelRerouted 排除在 latestItemCount 之外；
        // - subagentStates 支持 agents_states、裸字符串状态、UTF-8 字节序（'B' < 'a'）、displayStatus 与 agentThreadId。
        let agy_active_sub = json!({
            "id": "turn-2",
            "status": "completed",
            "items": [
                { "id": "u-2", "type": "userMessage" },
                { "id": "mc-1", "type": "modelChanged", "model": "gpt-5" },
                { "id": "mr-1", "type": "modelRerouted", "model": "gpt-5" },
                { "id": "cmd-1", "type": "claudeLocalCommand", "completedAtMs": 2000 },
                { "id": "dec-1", "type": "commandExecution", "status": "declined" },
                {
                    "id": "sub-agy",
                    "type": "collabAgentToolCall",
                    "status": "inProgress",
                    "displayStatus": "active",
                    "agentThreadId": "antigravity-agent-p__c",
                    "completedAtMs": 1500,
                    "agentsStates": null,
                    "agents_states": { "a-agent": "active", "B-agent": { "status": "completed" } }
                },
                { "id": "a-2", "type": "agentMessage", "text": "done" }
            ]
        });
        let fp2 = build_history_fingerprint(Some(2), Some(&agy_active_sub), false);
        assert_eq!(
            fp2["latestItemCount"], 5,
            "modelChanged/modelRerouted 不应计入核心条目数"
        );
        assert_eq!(
            fp2["incompleteItemCount"], 1,
            "仅 status=inProgress 的 sub-agy 未完成；其余终态消息与 completedAtMs 命令均判已完成"
        );
        assert_eq!(fp2["subagentStates"][0]["displayStatus"], "active");
        assert_eq!(
            fp2["subagentStates"][0]["agentThreadId"],
            "antigravity-agent-p__c"
        );
        assert_eq!(
            fp2["subagentStates"][0]["agents"],
            json!([["B-agent", "completed"], ["a-agent", "active"]]),
            "子代理映射必须按确定性字节序排序且兼容裸字符串状态"
        );
    }

    #[test]
    fn rate_limit_classifier_handles_case_insensitive_api_error_codex_usage_limit_and_billing_exclusions()
     {
        // 1) ASCII 大小写混合的 "API error: 429 ..." 必须识别为限流（修复漏判）。
        for raw in [
            "API error: 429 overloaded",
            "aPi ErRoR: 429 temporarily throttled",
            "API ERROR:   429 upstream busy",
        ] {
            assert_eq!(
                parse_http_status_from_text(raw, 0),
                Some(429),
                "应解析 429 状态码: {raw}"
            );
            assert!(
                is_rate_limit_error(&json!({ "message": raw })),
                "应识别为限流: {raw}"
            );
        }

        // 2) ASCII 大小写混合的 "API error: 401/403 rate limit ..." 必须识别 4xx 鉴权失败并拒绝限流（修复误判），
        //    同时多字节前缀与短文本不得触发 UTF-8 切片 panic。
        for raw in [
            "API error: 401 rate limit header invalid",
            "API Error: 403 rate limit policy blocked",
            "api Error: 400 too many requests parameter invalid",
        ] {
            assert!(
                !is_rate_limit_error(&json!({ "message": raw })),
                "4xx 非限流状态码不得被文案误判为限流: {raw}"
            );
        }
        assert_eq!(parse_http_status_from_text("中API error: 429", 0), None);
        assert_eq!(parse_http_status_from_text("API", 0), None);

        // 3) Codex 原生 `codexErrorInfo: "usageLimitExceeded"` 与 `"usage-limit"` 必须识别为限流。
        for payload in [
            json!({ "codexErrorInfo": "usageLimitExceeded", "message": "reached plan cap" }),
            json!({ "message": "upstream usage-limit reached, retry later" }),
        ] {
            assert!(is_rate_limit_error(&payload), "应识别为限流: {payload}");
            assert_eq!(
                latest_turn_outcome(
                    &[json!({ "id": "t-rl", "status": "failed", "error": payload })],
                    false,
                )["kind"],
                "rateLimit"
            );
        }

        // 4) 计费/余额不足排除词（含下划线与空格三对写法）即使携带 429 或 quota exceeded 字样也不得误判为限流。
        for payload in [
            json!({ "statusCode": 429, "code": "billing_error", "message": "quota exceeded" }),
            json!({ "statusCode": 429, "message": "Insufficient quota for current plan" }),
            json!({ "statusCode": 429, "error": { "code": "insufficient_balance", "message": "rate limit" } }),
            json!({ "statusCode": 429, "message": "Insufficient balance, please recharge" }),
            json!({ "statusCode": 429, "message": "request rejected: insufficient_credits" }),
            json!({ "statusCode": 429, "message": "Insufficient credits" }),
        ] {
            assert!(
                !is_rate_limit_error(&payload),
                "计费/余额错误不得误判为限流: {payload}"
            );
            assert_eq!(
                latest_turn_outcome(
                    &[json!({ "id": "t-bill", "status": "failed", "error": payload })],
                    false,
                )["kind"],
                "failed"
            );
        }
    }

    #[test]
    fn rate_limit_classifier_normalization_canonical_phrases_and_cross_field_isolation() {
        // 1) 规范词典自检：所有词条必须非空、无重复，且自身即已处于归一化形式（防止手误写入未归一化的 `_`/`-`/大写词条）。
        for (name, list) in [
            ("BILLING_EXCLUSION_PHRASES", BILLING_EXCLUSION_PHRASES),
            ("RATE_LIMIT_SIGNAL_PHRASES", RATE_LIMIT_SIGNAL_PHRASES),
        ] {
            assert!(!list.is_empty(), "{name} 不得为空");
            let mut seen = std::collections::HashSet::new();
            for phrase in list {
                assert!(!phrase.is_empty(), "{name} 不得含空词条");
                assert_eq!(
                    normalize_rate_limit_text(phrase),
                    *phrase,
                    "{name} 词条必须已是归一化规范形式: {phrase:?}"
                );
                assert!(seen.insert(*phrase), "{name} 不得含重复词条: {phrase:?}");
            }
        }

        // 2) 分隔符归一化（空格/下划线/连字符/多空白）、中文限流词、throttl、retry-after 及跨字段 JSON 防误排正例。
        for (label, payload) in [
            (
                "quota_exhausted 下划线",
                json!({ "code": "quota_exhausted", "message": "temporary limit" }),
            ),
            (
                "quota-exhausted 连字符",
                json!({ "message": "upstream quota-exhausted, try again" }),
            ),
            (
                "quota-exceeded 连字符",
                json!({ "message": "daily quota-exceeded" }),
            ),
            (
                "usage_limit 下划线",
                json!({ "message": "workspace usage_limit hit" }),
            ),
            (
                "codexErrorInfo 对象变体 usageLimitExceeded",
                json!({ "codexErrorInfo": { "usageLimitExceeded": { "resetsAt": 1700000000 } }, "message": "cap" }),
            ),
            (
                "resource-exhausted 连字符",
                json!({ "message": "RESOURCE-EXHAUSTED: slow down" }),
            ),
            (
                "retry-after / retry_after / retry after",
                json!({ "message": "Please retry-after 30s" }),
            ),
            (
                "retry_after 下划线",
                json!({ "message": "backoff retry_after=15" }),
            ),
            (
                "throttl 词根",
                json!({ "code": "ThrottlingException", "message": "request throttled" }),
            ),
            ("中文：限流", json!({ "message": "当前请求已触发限流" })),
            (
                "中文：频率限制",
                json!({ "message": "超出接口频率限制，请稍后" }),
            ),
            (
                "中文：请求过于频繁",
                json!({ "message": "请求过于频繁，请稍后再试" }),
            ),
            ("中文：额度已满", json!({ "message": "当前窗口额度已满" })),
            ("中文：额度用尽", json!({ "message": "临时额度用尽" })),
            (
                "跨字段 account_id + credits 防误排（对象）",
                json!({
                    "account_id": "1",
                    "code": "rate_limit_exceeded",
                    "hint": "see credits page"
                }),
            ),
            (
                "跨字段 account_id + 429 + credit faq 防误排（对象）",
                json!({
                    "account_id": "acct_1",
                    "statusCode": 429,
                    "message": "Too many requests; see credit faq"
                }),
            ),
            (
                "跨字段 account_id + 429 + credit faq 防误排（内嵌 JSON 字符串）",
                json!({
                    "message": "{\"account_id\":\"acct_1\",\"statusCode\":429,\"message\":\"Too many requests; see credit faq\"}"
                }),
            ),
            (
                "对象键 account_balance 不得误排真实 429",
                json!({
                    "account_balance": 42.5,
                    "statusCode": 429,
                    "message": "Too many requests"
                }),
            ),
        ] {
            assert!(is_rate_limit_error(&payload), "{label} 应判为 rateLimit");
            assert_eq!(
                latest_turn_outcome(
                    &[json!({ "id": "t-rl-sym", "status": "failed", "error": payload })],
                    false,
                )["kind"],
                "rateLimit",
                "{label} 的 latest_turn_outcome 应判为 rateLimit"
            );
        }

        // 3) 账单/余额/账户额度排除词全分隔符变体与明确账户短语（即便带 429/限流词也必须归类为 failed）。
        for (label, payload) in [
            (
                "insufficient-quota 连字符",
                json!({ "statusCode": 429, "message": "insufficient-quota for workspace" }),
            ),
            (
                "insufficientQuota 驼峰连写",
                json!({ "statusCode": 429, "code": "insufficientQuota", "message": "too many requests" }),
            ),
            (
                "insufficient-balance 连字符",
                json!({ "statusCode": 429, "message": "insufficient-balance" }),
            ),
            (
                "insufficient-credits 连字符",
                json!({ "statusCode": 429, "message": "insufficient-credits" }),
            ),
            (
                "billing-error 连字符",
                json!({ "statusCode": 429, "code": "billing-error", "message": "rate limit" }),
            ),
            (
                "billing-not-active 连字符",
                json!({ "statusCode": 429, "code": "billing-not-active", "message": "quota exceeded" }),
            ),
            (
                "disk-quota / disk_quota",
                json!({ "statusCode": 429, "message": "write failed: disk-quota exceeded" }),
            ),
            (
                "Your account has zero balance",
                json!({ "statusCode": 429, "message": "Your account has zero balance" }),
            ),
            (
                "Your account has insufficient balance",
                json!({ "statusCode": 429, "message": "Your account has insufficient balance" }),
            ),
            (
                "Account credit depleted",
                json!({ "statusCode": 429, "message": "Account credit depleted" }),
            ),
            (
                "Account balance is low",
                json!({ "statusCode": 429, "message": "Account balance is low" }),
            ),
            (
                "Account out of credits",
                json!({ "statusCode": 429, "message": "Account out of credits" }),
            ),
            (
                "Your account is out of credits",
                json!({ "statusCode": 429, "message": "Your account is out of credits" }),
            ),
            (
                "中文账户余额不足叠加额度用尽",
                json!({ "statusCode": 429, "message": "账户余额不足，额度用尽请充值" }),
            ),
            (
                "424 字符串状态码 + rate limit",
                json!({ "statusCode": "424", "message": "rate limit exceeded" }),
            ),
            (
                "402 Payment Required + quota exceeded",
                json!({ "statusCode": 402, "message": "quota exceeded" }),
            ),
        ] {
            assert!(
                !is_rate_limit_error(&payload),
                "{label} 必须被排除，不得误判为 rateLimit"
            );
            assert_eq!(
                latest_turn_outcome(
                    &[json!({ "id": "t-bill-sym", "status": "failed", "error": payload })],
                    false,
                )["kind"],
                "failed",
                "{label} 的 latest_turn_outcome 必须判为 failed"
            );
        }
    }

    #[test]
    fn parse_http_status_value_accepts_4xx_5xx_numbers_and_trimmed_strings_and_rejects_invalid() {
        for (value, expected) in [
            (json!(400), Some(400)),
            (json!(429), Some(429)),
            (json!(500), Some(500)),
            (json!(599), Some(599)),
            (json!("400"), Some(400)),
            (json!(" 429 "), Some(429)),
            (json!("\t500\n"), Some(500)),
            (json!("  599  "), Some(599)),
            (json!(200), None),
            (json!(399), None),
            (json!(600), None),
            (json!(0), None),
            (json!(-429), None),
            (json!(70_000), None),
            (json!(429.0), None),
            (json!("200"), None),
            (json!("399"), None),
            (json!("600"), None),
            (json!("0"), None),
            (json!("-429"), None),
            (json!("70000"), None),
            (json!(""), None),
            (json!("   "), None),
            (json!("abc"), None),
            (json!("429ms"), None),
            (json!("HTTP 429"), None),
            (Value::Null, None),
            (json!(true), None),
            (json!(false), None),
            (json!({}), None),
            (json!([]), None),
        ] {
            assert_eq!(
                parse_http_status_value(&value),
                expected,
                "unexpected parse_http_status_value result for {value}"
            );
        }
    }

    #[test]
    fn status_has_waiting_active_flags_detects_only_waiting_flags() {
        for (status, expected) in [
            (json!({"activeFlags": ["waitingOnApproval"]}), true),
            (json!({"activeFlags": ["waitingOnUserInput"]}), true),
            (json!({"activeFlags": ["other", "waitingOnApproval"]}), true),
            (json!({"activeFlags": ["running"]}), false),
            (json!({"activeFlags": []}), false),
            (json!({"activeFlags": "waitingOnApproval"}), false),
            (json!({"type": "waiting"}), false),
            (Value::Null, false),
        ] {
            assert_eq!(status_has_waiting_active_flags(&status), expected);
        }
    }

    #[test]
    fn resolve_turn_items_from_slice_validates_and_projects_lazily() {
        let turns = vec![
            json!({"id": "t-0", "items": [{"type": "userMessage", "text": "a"}]}),
            json!({"id": "t-1", "items": [{"type": "agentMessage", "text": "b"}]}),
        ];
        let msgs = || TurnItemsMessages {
            invalid_turn_id: "bad-turn",
            invalid_item_cursor: "bad-cursor",
            turn_not_found: "missing-turn",
        };
        assert_eq!(
            resolve_turn_items_from_slice(&turns, "th-1", "claude", &json!({}), msgs(), |_, _| {
                unreachable!("null turnId must not project")
            })
            .unwrap(),
            None
        );
        for (payload, expected_status, expected_msg) in [
            (json!({"turnId": ""}), 400u16, "bad-turn"),
            (json!({"turnId": 123}), 400, "bad-turn"),
            (
                json!({"turnId": "t-1", "itemCursor": "0"}),
                400,
                "bad-cursor",
            ),
            (json!({"turnId": "t-9"}), 404, "missing-turn"),
        ] {
            let err = resolve_turn_items_from_slice(
                &turns,
                "th-1",
                "antigravity",
                &payload,
                msgs(),
                |_, _| unreachable!("error path must not project"),
            )
            .unwrap_err();
            let api = err.downcast_ref::<crate::api_error::ApiError>().unwrap();
            assert_eq!(api.status_code(), expected_status);
            assert_eq!(api.message, expected_msg);
        }
        let mut projected_seq = None;
        let out = resolve_turn_items_from_slice(
            &turns,
            "th-1",
            "claude",
            &json!({"turnId": "t-1"}),
            msgs(),
            |seq, turn| {
                projected_seq = Some(seq);
                let mut cloned = turn.clone();
                cloned["items"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"type": "projected"}));
                Ok(std::borrow::Cow::Owned(cloned))
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(projected_seq, Some(1));
        assert_eq!(
            out,
            json!({
                "ok": true,
                "scope": "items",
                "threadId": "th-1",
                "turnId": "t-1",
                "data": [{"type": "agentMessage", "text": "b"}, {"type": "projected"}],
                "itemsPageComplete": true,
                "itemsComplete": true,
                "itemsNextCursor": Value::Null,
                "transcriptEvents": [],
                "backend": "claude",
            })
        );
    }

    #[test]
    fn build_subagent_models_response_handles_present_empty_and_missing_models() {
        for (thread, backend, expected_len, expected_default) in [
            (
                json!({"model": "claude-sonnet", "reasoningEffort": "high"}),
                "claude",
                1usize,
                json!("claude-sonnet"),
            ),
            (
                json!({"model": "", "reasoningEffort": "medium"}),
                "antigravity",
                0,
                json!(""),
            ),
            (json!({}), "antigravity", 0, Value::Null),
        ] {
            let resp = build_subagent_models_response(&thread, backend);
            assert_eq!(resp["ok"], true);
            assert_eq!(resp["backend"], backend);
            assert_eq!(resp["readOnly"], true);
            assert_eq!(resp["data"].as_array().unwrap().len(), expected_len);
            assert_eq!(resp["defaultModel"], expected_default);
            assert_eq!(resp["defaultReasoningEffort"], thread["reasoningEffort"]);
            if expected_len == 1 {
                assert_eq!(
                    resp["data"][0],
                    json!({
                        "id": "claude-sonnet",
                        "model": "claude-sonnet",
                        "displayName": "claude-sonnet",
                        "supportedReasoningEfforts": [],
                    })
                );
            }
        }
    }

    #[test]
    fn parse_api_error_http_status_handles_prefixes_digit_lengths_and_bounds() {
        for (raw, expected) in [
            ("API Error: 400 bad request", Some(400)),
            ("API error: 429 rate limited", Some(429)),
            ("  API Error:   529 {\"type\":\"overloaded\"}  ", Some(529)),
            ("API error: 599", Some(599)),
            ("API Error: 399 too low", None),
            ("API Error: 600 too high", None),
            ("API Error: 42 short", None),
            ("API Error: 0429 four digits", None),
            ("API Error: 4290 four digits", None),
            ("api error: 429 lowercase prefix", None),
            ("API ERROR: 500 uppercase prefix", None),
            ("Error: 500 wrong prefix", None),
            ("API Error: abc", None),
            ("", None),
        ] {
            assert_eq!(
                parse_api_error_http_status(raw),
                expected,
                "unexpected parse_api_error_http_status result for {raw:?}"
            );
        }
    }
}
