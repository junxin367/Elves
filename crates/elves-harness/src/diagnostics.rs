use super::*;
use elves_core::{now_ms, sha256_hex};

// 用户要求延长手机日志留存；与 Android DiagnosticsStore 和网页 diagnostics.js 同步为 10,000 条 / 4 MiB。
const MAX_BUNDLE_BYTES: usize = 4 * 1024 * 1024;
const MAX_EVENTS: usize = 10_000;
// 上传请求另留 64 KiB 给 requestId 和 JSON 封装；只扩大诊断路由，不改变会话发送限制。
pub(super) const MAX_BODY_BYTES: usize = MAX_BUNDLE_BYTES + 64 * 1024;
const REQUEST_LIFETIME_MS: u64 = 120_000;
const MIN_UPLOAD_INTERVAL_MS: u64 = 5_000;
const MAX_JSON_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    request_id: String,
    expires_at_ms: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    device_id: String,
    request_id: String,
    received_at_ms: u64,
    bundle: Value,
}

impl Report {
    fn metadata(&self) -> Value {
        json!({
            "deviceId":self.device_id,
            "requestId":self.request_id,
            "receivedAtMs":self.received_at_ms,
            "capturedAtMs":self.bundle["capturedAtMs"],
            "eventCount":self.bundle["events"].as_array().map_or(0, Vec::len),
            "app":self.bundle["app"],
        })
    }
}

#[derive(Default)]
struct StateData {
    pending: HashMap<String, Pending>,
}

#[derive(Default)]
pub(super) struct Diagnostics {
    state: Mutex<StateData>,
}

impl Diagnostics {
    pub(super) async fn pending_for(&self, device_id: &str) -> Option<Value> {
        let mut state = self.state.lock().await;
        if state
            .pending
            .get(device_id)
            .is_some_and(|pending| pending.expires_at_ms <= now_ms())
        {
            state.pending.remove(device_id);
        }
        state.pending.get(device_id).map(|pending| {
            json!({"deviceId":device_id,"requestId":pending.request_id,"expiresAtMs":pending.expires_at_ms})
        })
    }
}

fn integer(value: &Value) -> Option<Value> {
    value
        .as_u64()
        .filter(|value| *value <= MAX_JSON_INTEGER)
        .map(Value::from)
}

fn host(value: &str) -> Option<String> {
    if value.len() > 2048 || value.contains('\\') {
        return None;
    }
    let url = reqwest::Url::parse(&if value.contains("://") {
        value.to_owned()
    } else {
        format!("https://{value}")
    })
    .ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let name = url.host_str()?;
    if name.len() > 160 {
        return None;
    }
    let result = match url.port() {
        Some(port) => format!("{name}:{port}"),
        None => name.to_owned(),
    };
    (result.len() <= 160).then_some(result)
}

fn path(value: &str) -> Option<String> {
    if value.len() > 2048 || value.contains('\\') {
        return None;
    }
    let owned;
    let value = if value.starts_with("http://") || value.starts_with("https://") {
        owned = reqwest::Url::parse(value).ok()?;
        owned.path()
    } else {
        value.split(['?', '#']).next()?
    };
    let value = value
        .strip_prefix("/files/")
        .map_or_else(|| value.to_owned(), |name| format!("/{name}"));
    if is_static_web_asset_path(&value) || value == "/index.html" {
        return Some(value);
    }
    if value == "<other>" {
        return Some("/other".into());
    }
    if matches!(
        value.as_str(),
        "/api/connect"
            | "/api/login-status"
            | "/api/session"
            | "/api/logout"
            | "/api/channels"
            | "/api/channel-events"
            | "/api/events"
            | "/api/events/ws"
            | "/api/diagnostics"
            | "/api/diagnostics/send-timing"
            | "/api/settings/environments"
            | "/api/settings/instructions"
            | "/api/settings/permissions"
            | "/api/settings/instance"
            | "/api/settings/instance-api"
            | "/api/settings/mcp"
            | "/api/settings/skills"
            | "/api/settings/conversation-naming"
            | "/api/settings/shared"
            | "/api/settings/claude-recap"
            | "/api/settings/prompt-optimization"
            | "/api/workspace/context"
            | "/api/workspace/changes"
            | "/api/workspace/change"
            | "/api/workspace/files"
            | "/api/workspace/file"
            | "/api/workspace/preview"
            | "/api/workspace/file-capabilities"
            | "/api/workspace/paths-exist"
            | "/api/workspace/mention-search"
            | "/api/workspace/html-preview-session"
            | "/api/workspace/open-browser"
            | "/api/workspace/open-in-targets"
            | "/api/workspace/open-in"
            | "/api/workspace/open-agy-onboarding"
            | "/api/browser/tunnel"
            | "/api/input-files"
            | "/api/receipts"
            | "/other"
            | "/api/images/:id"
            | "/api/images/:id/thumbnail"
            | "/api/videos/:id"
            | "/api/videos/:id/poster"
    ) {
        return Some(value);
    }
    if let Some(action) = value.strip_prefix("/api/read/")
        && matches!(
            action,
            "sidebar"
                | "history"
                | "thread"
                | "models"
                | "skills"
                | "queue"
                | "queueEdit"
                | "sendState"
                | "promptOptimization"
                | "notifications"
                // 定时消息读取故障需要区分接口；只保留固定路径，不记录查询参数、请求体或消息正文。
                | "scheduledMessages"
                | "relatedThreads"
                | "workspaceContext"
                | "projectTrust"
                | "claudeUsage"
                | "antigravityUsage"
                | "sessionMetrics"
                | "sidePresence"
                | "backgroundTasks"
                | "backgroundTaskDetail"
                | "backgroundTaskRecords"
                | "newSessionDefaults"
                | "fast"
                | "harnessDiagnostics"
        )
    {
        return Some(value);
    }
    if let Some(action) = value.strip_prefix("/api/action/")
        && matches!(
            action,
            "send"
                | "create"
                | "createSideThread"
                | "closeSideThread"
                | "persistSideThread"
                | "deleteThread"
                | "stop"
                | "approve"
                | "answer"
                | "optimizePrompt"
                | "cancelPromptOptimize"
                | "compact"
                | "markRead"
                | "markUnread"
                | "removeQueued"
                | "pauseQueued"
                | "resumeQueued"
                | "reorderQueued"
                | "beginQueuedEdit"
                | "editQueued"
                | "cancelQueuedEdit"
                | "dismissQueuedEdit"
                | "steerQueued"
                | "editMessage"
                | "forkThread"
                | "retryTurn"
                | "warmSession"
                | "setPermissions"
                | "setFast"
                | "releaseExternalHolders"
                | "stopBackgroundTask"
                | "clearRecentPriority"
                | "createScheduledMessage"
                | "updateScheduledMessage"
                | "cancelScheduledMessage"
                | "withdrawScheduledMessage"
                | "abandonReceipt"
                | "nameConversation"
                | "openWorkspace"
                | "harnessDiagnostics"
                | "pinProject"
                | "removeProject"
                | "pinThread"
                | "sort"
                | "rename"
                | "setGoal"
                | "updateGoal"
        )
    {
        return Some(value);
    }
    if channels::media_path(&axum::http::Method::GET, &value) {
        let (kind, suffix) = if value.starts_with("/api/images/") {
            (
                "images",
                value.strip_suffix("/thumbnail").map(|_| "/thumbnail"),
            )
        } else {
            ("videos", value.strip_suffix("/poster").map(|_| "/poster"))
        };
        return Some(format!("/api/{kind}/:id{}", suffix.unwrap_or("")));
    }
    None
}

fn string_field(key: &str, value: &str) -> Option<String> {
    if value.len() > 160 {
        return None;
    }
    let allowed = match key {
        "host" | "originHost" => return host(value),
        "path" => return path(value),
        "method" => matches!(
            value,
            "GET" | "HEAD" | "POST" | "OPTIONS" | "PUT" | "PATCH" | "DELETE"
        ),
        "theme" | "previousTheme" | "targetTheme" => matches!(value, "light" | "dark"),
        "themeMode" => matches!(value, "auto" | "manual"),
        "decision" => matches!(value, "pending" | "cancelled" | "applied"),
        "mime" => matches!(
            value,
            "application/json"
                | "application/javascript"
                | "application/octet-stream"
                | "application/manifest+json"
                | "text/javascript"
                | "text/html"
                | "text/css"
                | "text/plain"
                | "text/event-stream"
                | "image/jpeg"
                | "image/png"
                | "image/webp"
                | "image/gif"
                | "image/avif"
                | "image/svg+xml"
                | "video/mp4"
                | "video/webm"
                | "video/ogg"
                | "audio/mpeg"
                | "audio/mp4"
                | "audio/webm"
                | "unknown"
                | "other"
        ),
        "errorType" => matches!(
            value,
            "Error"
                | "TypeError"
                | "NetworkError"
                | "TimeoutError"
                | "AbortError"
                | "SecurityError"
                | "SyntaxError"
                | "RangeError"
                | "ReferenceError"
                | "URIError"
                | "EvalError"
                | "DOMException"
                | "HttpError"
                | "IOException"
                | "InterruptedIOException"
                | "FileNotFoundException"
                | "SSLException"
                | "SSLHandshakeException"
                | "RemoteException"
                | "MissingWebViewPackageException"
                | "BindException"
                | "UnsupportedOperationException"
                | "Exception"
                | "NullPointerException"
                | "ClassCastException"
                | "IndexOutOfBoundsException"
                | "ArrayIndexOutOfBoundsException"
                | "NoSuchElementException"
                | "ConcurrentModificationException"
                | "UnknownHostException"
                | "SocketTimeoutException"
                | "ConnectException"
                | "IllegalStateException"
                | "IllegalArgumentException"
                | "SecurityException"
                | "RuntimeException"
                | "CancelledException"
                | "JSONException"
                | "unknown"
                | "http"
                | "network"
                | "timeout"
                | "abort"
                | "ssl"
                | "renderer"
                | "resource"
                | "parse"
        ),
        "readyState" => matches!(value, "loading" | "interactive" | "complete"),
        "imageKind" => matches!(
            value,
            "image"
                | "thumbnail"
                | "poster"
                | "inline"
                | "remote"
                | "attachment"
                | "markdown"
                | "preview"
                | "unknown"
                | "full"
                | "video"
        ),
        "network" => matches!(
            value,
            "wifi"
                | "cellular"
                | "ethernet"
                | "bluetooth"
                | "vpn"
                | "none"
                | "unknown"
                | "slow-2g"
                | "2g"
                | "3g"
                | "4g"
                | "5g"
                | "online"
                | "offline"
                | "other"
        ),
        // These fields contain identifiers generated by the app, never error messages.
        "version" | "versionName" | "resourceVersion" | "webViewVersion" => {
            elves_core::is_ascii_token(value, 160, false, b"_-.")
        }
        "requestId" => elves_core::is_ascii_token(value, 80, false, b"_-"),
        "threadId" => elves_core::is_ascii_token(value, 120, false, b"_-"),
        "blockedBy" => matches!(
            value,
            "ready"
                | "delete"
                | "busy"
                | "stopping"
                | "compaction-edit"
                | "compaction-scope"
                | "compaction-unknown"
                | "compaction-pending"
                | "compaction-unsupported"
                | "offline"
                | "read-only"
                | "images-unsupported"
                | "project-required"
                | "goal"
                | "images-loading"
                | "pending-receipt"
                | "empty"
                | "thread-not-loaded"
                | "message-edit"
                | "queue-edit-loading"
        ),
        "reason" => matches!(
            value,
            "success"
                | "cancelled"
                | "timeout"
                | "response-read-failed"
                | "http-error"
                | "network-error"
                | "manual"
                | "visibility"
                | "online"
                | "offline"
                | "pagehide"
                | "upload-failed"
                | "unsupported"
                | "native-failed"
                | "unknown"
                | "startup-timeout"
                | "load-failed"
                | "ssl-failed"
                | "renderer-crashed"
                | "renderer-killed"
                | "local-read-failed"
                | "select-failed"
                | "auth-required"
                | "logged-out"
                | "invalid-response"
                | "invalid-content-type"
                | "unchanged"
                | "downloaded"
                | "failed"
                | "ready"
                | "bridge-unavailable"
                | "export-failed"
                | "snapshot-failed"
                | "login-failed"
                | "login-success"
                | "cookie-failed"
                | "origin-changed"
                | "error"
                | "unhandled-rejection"
                | "remote"
                | "hidden"
                | "visible"
                | "event"
                | "request"
                | "response"
                | "api"
                | "image"
                | "reload"
                | "reconnect"
                | "auth-lost"
                | "cors-blocked"
                | "corp-blocked"
                | "net-failed"
                | "console-error"
                | "stream-open"
                | "stream-error"
                | "poll"
                | "replace"
                | "heartbeat"
                | "worker-timeout"
                | "worker-response-timeout"
                | "all-channels-disconnected"
                | "route-change"
                | "socket-open-timeout"
                | "socket-idle-timeout"
                | "handshake-invalid"
                | "page-resume"
                | "startup"
                | "sensor"
                | "timer"
                | "origin-mismatch"
                | "missing-fields"
                | "write-rejected"
                | "readback-missing"
                | "synced"
                | "stale-callback"
                | "bridge-unsupported"
                | "http-auth"
                | "invalid-payload"
                | "generation-mismatch"
                | "waiting-dom"
                | "attempt"
                | "dom-not-ready"
                | "missing-password"
                | "ambiguous-password"
                | "install"
        ),
        "phase" => matches!(
            value,
            "create"
                | "start"
                | "open"
                | "close"
                | "retry"
                | "resume"
                | "pause"
                | "stop"
                | "destroy"
                | "login"
                | "page"
                | "ready"
                | "authenticated"
                | "check"
                | "download"
                | "select"
                | "rollback"
                | "request"
                | "response"
                | "end"
                | "failure"
                | "success"
                | "pending"
                | "failed"
                | "complete"
                | "before"
                | "after"
                | "body"
                | "install"
                | "capture"
        ),
        "routeName" => matches!(
            value,
            "zrok"
                | "ngrok"
                | "local-browser"
                | "proxy-config"
                | "invalid-target"
                | "not-matched"
                | "computer"
                | "device"
                | "prepare"
                | "profile"
                | "authority"
                | "session"
                | "preferences"
                | "proxy"
                | "proxy-all"
                | "webview"
                | "ready"
                | "document-request"
                | "document-response"
                | "document-body"
                | "document-policy"
                | "document-authorization"
                | "capacity"
                | "main-frame"
                | "stale-callback"
        ),
        _ => false,
    };
    allowed.then(|| value.to_owned())
}

fn field(key: &str, value: &Value) -> Option<Value> {
    // 用户上传的恢复诊断须跨三端完整保留；白名单与网页及 Android 同步，不接纳原始错误文案或凭证。
    match key {
        "errorCode" => value
            .as_i64()
            .filter(|value| (-1000..=1000).contains(value))
            .map(Value::from),
        "durationMs" | "lux" | "rawLux" | "previousLux" | "effectiveLightLux" => value
            .as_f64()
            .filter(|number| {
                number.is_finite() && *number >= 0.0 && *number <= MAX_JSON_INTEGER as f64
            })
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number),
        // 自动主题偏移保留有符号小数，原阈值共用 0～40 整数边界；与网页、Android 同步。
        "themeLuxShift" => value
            .as_f64()
            .filter(|number| number.is_finite() && number.abs() <= MAX_JSON_INTEGER as f64)
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number),
        "lightLux" | "darkLux" => value.as_u64().filter(|value| *value <= 40).map(Value::from),
        "readyState" if value.is_number() => {
            value.as_u64().filter(|value| *value <= 4).map(Value::from)
        }
        "status" => value
            .as_u64()
            .filter(|value| *value == 0 || (100..=599).contains(value))
            .map(Value::from),
        "closeCode" => value
            .as_u64()
            .filter(|value| *value <= 65_535)
            .map(Value::from),
        "port" => value
            .as_u64()
            .filter(|value| (1..=65_535).contains(value))
            .map(Value::from),
        "delayMs" => value
            .as_u64()
            .filter(|value| *value <= 86_400_000)
            .map(Value::from),
        "attempt" => value
            .as_u64()
            .filter(|value| *value <= 10_000)
            .map(Value::from),
        "backgroundMs" => integer(value),
        "localHour" => value.as_u64().filter(|value| *value <= 23).map(Value::from),
        "count" => value
            .as_u64()
            .filter(|value| *value <= 10_000)
            .map(Value::from),
        "sensorCount" => value.as_u64().filter(|value| *value <= 64).map(Value::from),
        "timezoneOffsetMinutes" => value
            .as_i64()
            .filter(|value| (-840..=840).contains(value))
            .map(Value::from),
        "bytes" | "sdk" | "generation" | "expectedBytes" | "loadedBytes" | "versionCode"
        | "line" | "width" | "height" | "draftChars" | "attachmentCount" | "stableMs"
        | "sampleAgeMs" | "themeSequence" => integer(value),
        "visible" | "online" | "pageLeaving" | "connected" | "wasClean" | "isTrusted"
        | "supported" | "registered" => value.as_bool().map(Value::Bool),
        _ => value
            .as_str()
            .and_then(|value| string_field(key, value))
            .map(Value::String),
    }
}

fn sanitize_bundle(value: &Value) -> Result<Value, ApiError> {
    if serde_json::to_vec(value)
        .map_err(|_| ApiError::new(400, "诊断数据格式无效"))?
        .len()
        > MAX_BUNDLE_BYTES
    {
        return Err(ApiError::new(413, "诊断报告超过 4 MiB"));
    }
    let captured_at =
        integer(&value["capturedAtMs"]).ok_or_else(|| ApiError::new(400, "诊断采集时间无效"))?;
    let events = value["events"]
        .as_array()
        .filter(|events| events.len() <= MAX_EVENTS)
        .ok_or_else(|| ApiError::new(400, "诊断事件最多 10000 条"))?;
    let app = value["app"]
        .as_object()
        .ok_or_else(|| ApiError::new(400, "诊断应用信息无效"))?;
    if value["schemaVersion"].as_u64() != Some(1) {
        return Err(ApiError::new(400, "不支持的诊断数据版本"));
    }
    let app = app
        .iter()
        .filter(|(key, _)| {
            matches!(
                key.as_str(),
                "versionName"
                    | "versionCode"
                    | "sdk"
                    | "webViewVersion"
                    | "resourceVersion"
                    | "originHost"
                    | "generation"
            )
        })
        .filter_map(|(key, value)| field(key, value).map(|value| (key.clone(), value)))
        .collect::<serde_json::Map<_, _>>();
    let events = events
        .iter()
        .map(|event| {
            let name = event["name"]
                .as_str()
                .filter(|name| elves_core::is_ascii_token(name, 64, false, b"_-."))
                .ok_or_else(|| ApiError::new(400, "诊断事件名称无效"))?;
            let source = event["source"]
                .as_str()
                .filter(|source| matches!(*source, "web" | "native"))
                .ok_or_else(|| ApiError::new(400, "诊断事件来源无效"))?;
            let time =
                integer(&event["timeMs"]).ok_or_else(|| ApiError::new(400, "诊断事件时间无效"))?;
            let fields = event["fields"]
                .as_object()
                .ok_or_else(|| ApiError::new(400, "诊断事件字段无效"))?;
            let fields = fields
                .iter()
                .filter(|(key, _)| {
                    matches!(
                        key.as_str(),
                        "host"
                            | "path"
                            | "method"
                            | "status"
                            | "durationMs"
                            | "bytes"
                            | "mime"
                            | "errorType"
                            | "errorCode"
                            | "reason"
                            | "visible"
                            | "online"
                            | "pageLeaving"
                            | "connected"
                            | "wasClean"
                            | "isTrusted"
                            | "closeCode"
                            | "port"
                            | "delayMs"
                            | "backgroundMs"
                            | "attempt"
                            | "draftChars"
                            | "attachmentCount"
                            | "version"
                            | "resourceVersion"
                            | "sdk"
                            | "webViewVersion"
                            | "generation"
                            | "routeName"
                            | "readyState"
                            | "expectedBytes"
                            | "loadedBytes"
                            | "phase"
                            | "imageKind"
                            | "requestId"
                            | "threadId"
                            | "blockedBy"
                            | "network"
                            | "line"
                            | "width"
                            | "height"
                            // 用户要求从上报还原切换光照；名称与值校验必须同时放行，不能只扩展 field()。
                            | "lux"
                            | "rawLux"
                            | "previousLux"
                            | "lightLux"
                            | "darkLux"
                            | "effectiveLightLux"
                            | "themeLuxShift"
                            | "sampleAgeMs"
                            | "stableMs"
                            | "themeSequence"
                            | "localHour"
                            | "timezoneOffsetMinutes"
                            | "supported"
                            | "registered"
                            | "count"
                            | "sensorCount"
                            | "theme"
                            | "previousTheme"
                            | "targetTheme"
                            | "themeMode"
                            | "decision"
                    )
                })
                .filter_map(|(key, value)| field(key, value).map(|value| (key.clone(), value)))
                .collect::<serde_json::Map<_, _>>();
            Ok(json!({"timeMs":time,"source":source,"name":name,"fields":fields}))
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    let bundle = json!({"schemaVersion":1,"capturedAtMs":captured_at,"app":app,"events":events});
    if serde_json::to_vec(&bundle)
        .map_err(|_| ApiError::new(400, "诊断数据格式无效"))?
        .len()
        > MAX_BUNDLE_BYTES
    {
        return Err(ApiError::new(413, "诊断报告超过 4 MiB"));
    }
    Ok(bundle)
}

fn report_path(directory: &FsPath, device_id: &str) -> PathBuf {
    directory.join(format!("{}.json", sha256_hex(device_id)))
}

fn read_report(directory: &FsPath, device_id: &str) -> anyhow::Result<Option<Report>> {
    let path = report_path(directory, device_id);
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        metadata.is_file()
            && !metadata.file_type().is_symlink()
            && metadata.len() <= (MAX_BUNDLE_BYTES + 4096) as u64,
        "诊断报告文件无效"
    );
    let mut report: Report = serde_json::from_slice(&std::fs::read(path)?)?;
    anyhow::ensure!(
        report.device_id == device_id
            && elves_core::is_ascii_token(&report.request_id, 80, false, b"_-"),
        "诊断报告设备信息无效"
    );
    report.bundle = sanitize_bundle(&report.bundle)?;
    Ok(Some(report))
}

fn prune_reports(directory: &FsPath, active: &[String]) -> anyhow::Result<()> {
    std::fs::create_dir_all(directory)?;
    let allowed = active
        .iter()
        .take(MAX_DEVICES)
        .map(|id| format!("{}.json", sha256_hex(id)))
        .collect::<HashSet<_>>();
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        // Only clean files owned by this module.
        let owned = name.strip_suffix(".json").or_else(|| {
            // atomic_write 中断留下的临时文件：`<摘要>.json.<进程号>-<序号>.tmp`，旧版本为 `<摘要>.json.tmp`。
            let (stem, tag) = name.strip_suffix(".tmp")?.split_once(".json")?;
            (tag.is_empty()
                || tag.strip_prefix('.').is_some_and(|tag| {
                    !tag.is_empty()
                        && tag
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || byte == b'-')
                }))
            .then_some(stem)
        });
        if owned.is_some_and(|stem| stem.len() == 64 && stem.bytes().all(|b| b.is_ascii_hexdigit()))
            && !allowed.contains(name.as_ref())
        {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

impl HarnessController {
    async fn local_admin_read_authorization(
        self: &Arc<Self>,
    ) -> anyhow::Result<HarnessAuthorization> {
        let device = self
            .auth
            .desktop_device_snapshot()
            .await
            .context("Elves 本机桌面身份尚未初始化，请先打开一次 Elves 窗口后再执行本机快照")?;
        Ok(HarnessAuthorization {
            controller: self.clone(),
            desktop_channel: device.key_id == desktop::DEVICE_KEY_ID,
            device,
            write_action: None,
            request_id: None,
        })
    }

    pub(super) async fn diagnostics_admin(
        self: &Arc<Self>,
        payload: Value,
    ) -> anyhow::Result<Value> {
        let mode = payload["mode"].as_str().context("缺少诊断操作模式")?;
        if mode == "audit" {
            return Ok(json!({
                "status":"ok","processId":std::process::id(),"buildId":crate::assets::DIAGNOSTIC_BUILD_ID,
                "serviceConnected":self.engines.is_harness_connected(),
                "execution":self.engines.codex().audit.snapshot()
            }));
        }
        if mode == "harnessSnapshot" {
            // 仅供本机回环 /admin/diagnostics（Bearer Token 鉴权、拒收 Origin）调用，不开放给远程网页或 Android。
            if !payload["threadId"].is_null()
                && notification_thread_id(&payload["threadId"]).is_none()
            {
                return Err(ApiError::new(400, "待检查的 threadId 格式无效").into());
            }
            let authorization = self.local_admin_read_authorization().await?;
            let snapshot = self.harness_diagnostics(&payload, &authorization).await?;
            return Ok(json!({
                "status": "ok",
                "snapshot": snapshot,
            }));
        }
        if mode == "inspectThread" {
            let thread_id = notification_thread_id(&payload["threadId"])
                .ok_or_else(|| ApiError::new(400, "待检查的 threadId 缺失或格式无效"))?;
            if crate::antigravity::Antigravity::is_subagent_id(thread_id) {
                return Err(ApiError::new(
                    400,
                    "子智能体为只读派生视图，请传入主会话 threadId 执行 inspectThread",
                )
                .into());
            }
            if crate::antigravity::Antigravity::owns_id(thread_id) {
                let inspection = self
                    .engines
                    .antigravity()
                    .admin_inspect_thread(thread_id)
                    .await?;
                return Ok(json!({
                    "status": "ok",
                    "backend": "antigravity",
                    "inspection": inspection,
                }));
            }
            let authorization = self.local_admin_read_authorization().await?;
            let snapshot = self
                .harness_diagnostics(&json!({ "threadId": thread_id }), &authorization)
                .await?;
            return Ok(json!({
                "status": "ok",
                "backend": if crate::claude::Claude::owns_id(thread_id) { "claude" } else { "codex" },
                "inspection": snapshot["target"],
                "runtime": snapshot["runtime"],
            }));
        }
        if mode == "reloadThreadFromDisk" {
            let thread_id = notification_thread_id(&payload["threadId"])
                .ok_or_else(|| ApiError::new(400, "待重载的 threadId 缺失或格式无效"))?;
            if crate::antigravity::Antigravity::is_subagent_id(thread_id) {
                return Err(
                    ApiError::new(400, "子智能体为只读派生视图，不支持在线磁盘重载").into(),
                );
            }
            if !crate::antigravity::Antigravity::owns_id(thread_id) {
                return Err(ApiError::new(400, "在线磁盘重载目前仅支持 Antigravity 会话").into());
            }
            let result = self
                .engines
                .antigravity()
                .admin_reload_thread_from_disk(thread_id)
                .await?;
            return Ok(json!({
                "status": "ok",
                "result": result,
            }));
        }
        if mode == "rebindAntigravityNativeId" {
            let thread_id = notification_thread_id(&payload["threadId"])
                .ok_or_else(|| ApiError::new(400, "待重绑的 threadId 缺失或格式无效"))?;
            if crate::antigravity::Antigravity::is_subagent_id(thread_id) {
                return Err(
                    ApiError::new(400, "子智能体为只读派生视图，不支持重绑 nativeId").into(),
                );
            }
            if !crate::antigravity::Antigravity::owns_id(thread_id) {
                return Err(ApiError::new(400, "仅支持重绑 Antigravity 会话的 nativeId").into());
            }
            let new_native_id = payload["newNativeId"]
                .as_str()
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| ApiError::new(400, "缺少目标 newNativeId"))?;
            let reason = payload["reason"].as_str();
            let result = self
                .engines
                .antigravity()
                .admin_rebind_native_id(thread_id, new_native_id, reason)
                .await?;
            return Ok(json!({
                "status": "ok",
                "result": result,
            }));
        }
        self.reload_access_key().await?;
        let active = self.auth.active_remote_devices_for_diagnostics().await;
        let active_ids = active.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>();
        let mut diagnostics = self.tunnel.diagnostics().state.lock().await;
        diagnostics
            .pending
            .retain(|id, pending| active_ids.contains(id) && pending.expires_at_ms > now_ms());
        let directory = self.state_dir.join("remote-client-diagnostics");
        if mode == "request" {
            let device_id = payload["deviceId"].as_str().context("缺少设备 ID")?;
            anyhow::ensure!(
                active_ids.iter().any(|id| id == device_id),
                "设备授权已撤销或过期"
            );
            let reused = diagnostics.pending.contains_key(device_id);
            let pending = diagnostics
                .pending
                .entry(device_id.to_owned())
                .or_insert_with(|| Pending {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    expires_at_ms: now_ms() + REQUEST_LIFETIME_MS,
                })
                .clone();
            if !reused {
                self.publish_event(json!({
                    "method":"remote/diagnosticsRequested",
                    "params":{"deviceId":device_id,"requestId":pending.request_id,"expiresAtMs":pending.expires_at_ms}
                }));
            }
            return Ok(json!({
                "status":"ok","deviceId":device_id,"requestId":pending.request_id,
                "expiresAtMs":pending.expires_at_ms,"pending":true,"reused":reused
            }));
        }
        anyhow::ensure!(matches!(mode, "list" | "read"), "不支持的诊断操作模式");
        let requested_device = if mode == "read" {
            let id = payload["deviceId"]
                .as_str()
                .context("缺少设备 ID")?
                .to_owned();
            anyhow::ensure!(active_ids.contains(&id), "设备授权已撤销或过期");
            Some(id)
        } else {
            None
        };
        let read_ids = requested_device.iter().cloned().collect::<Vec<_>>();
        let read_ids = if mode == "list" {
            active_ids.clone()
        } else {
            read_ids
        };
        let reports = tokio::task::spawn_blocking(move || {
            prune_reports(&directory, &active_ids)?;
            Ok::<_, anyhow::Error>(
                read_ids
                    .into_iter()
                    .map(|id| {
                        // A corrupt old report must not hide the other devices.
                        let report = read_report(&directory, &id).ok().flatten();
                        (id, report)
                    })
                    .collect::<HashMap<_, _>>(),
            )
        })
        .await??;
        if let Some(device_id) = requested_device {
            return Ok(json!({
                "status":"ok","deviceId":device_id,"report":reports.get(&device_id).and_then(Option::as_ref),
                "pending":diagnostics.pending.get(&device_id)
            }));
        }
        Ok(json!({
            "status":"ok",
            "devices":active.iter().map(|(id,name)| json!({
                "deviceId":id,"name":name,
                "report":reports.get(id).and_then(Option::as_ref).map(Report::metadata),
                "pending":diagnostics.pending.get(id),
            })).collect::<Vec<_>>()
        }))
    }
}

pub(super) async fn upload(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let device = authorized(&state, &headers).await?;
    // Media credentials never carry diagnostics, even if this handler is reused directly.
    if state.desktop {
        return Err(ApiError::new(403, "本机客户端不使用远程诊断上传通道"));
    }
    if channels::media_authorization(&headers) {
        return Err(ApiError::new(403, "媒体凭证不支持诊断上传"));
    }
    let request_id = payload["requestId"]
        .as_str()
        .filter(|id| elves_core::is_ascii_token(id, 80, false, b"_-"))
        .ok_or_else(|| ApiError::new(400, "诊断请求 ID 无效"))?
        .to_owned();
    let bundle = sanitize_bundle(&payload["bundle"])?;
    let authorization = state.controller.authorization(device.clone(), None);
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(authorization_error)?;
    let active = permit
        ._auth
        .as_ref()
        .ok_or_else(|| ApiError::new(403, "远程设备授权缺失"))?
        .devices
        .iter()
        .filter(|current| current.expires_at_ms > now_ms() && current.key_id == device.key_id)
        .take(MAX_DEVICES)
        .map(|device| device.id.clone())
        .collect::<Vec<_>>();
    let mut diagnostics = state.controller.tunnel.diagnostics().state.lock().await;
    diagnostics
        .pending
        .retain(|id, pending| active.contains(id) && pending.expires_at_ms > now_ms());
    let requested = diagnostics
        .pending
        .get(&device.id)
        .is_some_and(|pending| pending.request_id == request_id);
    let report = Report {
        device_id: device.id.clone(),
        request_id: request_id.clone(),
        received_at_ms: now_ms(),
        bundle,
    };
    let directory = state.controller.state_dir.join("remote-client-diagnostics");
    let received_at_ms = report.received_at_ms;
    tokio::task::spawn_blocking(move || {
        permit.commit(|| {
            if !requested
                && read_report(&directory, &report.device_id)
                    .ok()
                    .flatten()
                    .is_some_and(|previous| {
                        report
                            .received_at_ms
                            .saturating_sub(previous.received_at_ms)
                            < MIN_UPLOAD_INTERVAL_MS
                    })
            {
                return Err(ApiError::new(429, "诊断上传过于频繁，请稍后再试").into());
            }
            prune_reports(&directory, &active)?;
            crate::settings::atomic_write(
                &report_path(&directory, &report.device_id),
                &serde_json::to_vec(&report)?,
            )?;
            Ok(())
        })
    })
    .await
    .map_err(|_| ApiError::new(500, "诊断报告保存失败"))?
    .map_err(|error| {
        error
            .downcast_ref::<ApiError>()
            .cloned()
            .unwrap_or_else(|| ApiError::new(500, "诊断报告保存失败"))
    })?;
    if requested {
        diagnostics.pending.remove(&device.id);
    }
    Ok(Json(
        json!({"ok":true,"requestId":request_id,"receivedAtMs":received_at_ms}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use elves_core::{now_ms, sha256_hex};

    struct OfflineBridge;

    #[async_trait]
    impl TestRemoteBackend for OfflineBridge {
        async fn call(&self, _action: &str, _payload: Value) -> anyhow::Result<Value> {
            anyhow::bail!("诊断测试不调用桌面桥接")
        }
    }

    fn bundle() -> Value {
        let mut bundle = json!({
            "schemaVersion":1,"capturedAtMs":123,
            "app":{"versionName":"0.0.10","versionCode":10,"sdk":35,
                "webViewVersion":"131.0.0","resourceVersion":"abc123",
                "originHost":"https://user:password@mobile.example:443/home?token=secret#fragment",
                "generation":2,"token":"secret","localPath":"C:\\private\\file"},
            "events":[{"timeMs":123,"source":"web","name":"http.failed",
                "fields":{"host":"https://user:secret@mobile.example/?token=private",
                    "path":"/api/read/history?token=private#secret",
                    "method":"POST","status":502,"durationMs":1.25,"bytes":42,
                    "reason":"response-read-failed","errorType":"TypeError",
                    "line":12,"width":50,"height":80,
                    "Cookie":"secret","token":"private","body":"private",
                    "message":"Error: secret","stack":"private",
                    "phase":"complete","routeName":"zrok","online":true,
                    "threadId":"thread_123-abc","blockedBy":"pending-receipt",
                    "pageLeaving":false,"connected":true,"draftChars":18,"attachmentCount":2,
                    "readyState":1}}]
        });
        let fields = &mut bundle["events"][0]["fields"];
        fields["wasClean"] = json!(true);
        fields["isTrusted"] = json!(false);
        fields["closeCode"] = json!(1006);
        fields["delayMs"] = json!(250);
        fields["backgroundMs"] = json!(MAX_JSON_INTEGER);
        fields["attempt"] = json!(3);
        bundle
    }

    fn theme_bundle() -> Value {
        let mut value = bundle();
        value["events"].as_array_mut().unwrap().extend([
            json!({"timeMs":124,"source":"web","name":"theme.transition","fields":{
                "theme":"dark","previousTheme":"light","targetTheme":"dark","themeMode":"auto",
                "themeSequence":1,"decision":"applied","reason":"sensor","phase":"after",
                "lux":9.75,"previousLux":45.125,"supported":true,"sampleAgeMs":2000,
                "stableMs":5000,"localHour":21,"timezoneOffsetMinutes":-480,"visible":true,
                "lightLux":40,"darkLux":10,"effectiveLightLux":41.25,"themeLuxShift":1.25
            }}),
            json!({"timeMs":125,"source":"native","name":"theme.sensor","fields":{
                "supported":true,"registered":true,"lux":10.01,"sampleAgeMs":500,
                "visible":true,"count":1
            }}),
        ]);
        value
    }

    fn test_state() -> (tempfile::TempDir, WebState, HeaderMap, HeaderMap) {
        let temp_root = FsPath::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
        std::fs::create_dir_all(&temp_root).unwrap();
        let directory = tempfile::Builder::new()
            .prefix("remote-diagnostics-")
            .tempdir_in(temp_root)
            .unwrap();
        crate::tests::install_test_access_key(directory.path());
        let controller = HarnessController::with_test_backend(
            Arc::new(OfflineBridge),
            directory.path().to_owned(),
        )
        .unwrap();
        controller.publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            ..Default::default()
        });
        controller.tunnel.set_running(true);
        let mut auth = controller.auth.try_lock_state_for_test().unwrap();
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        let mut headers = Vec::new();
        for (id, token) in [
            ("device-a", "diagnostics-token-a"),
            ("device-b", "diagnostics-token-b"),
        ] {
            auth.devices.push(Device {
                id: id.into(),
                name: id.into(),
                token_hash: sha256_hex(token),
                client_id_hash: String::new(),
                created_at_ms: now_ms(),
                expires_at_ms: now_ms() + 1_000_000,
                last_seen_at_ms: now_ms(),
                key_id: key_id.clone(),
                public_origin: None,
            });
            let mut header = HeaderMap::new();
            header.insert(
                header::COOKIE,
                HeaderValue::from_str(&format!("{COOKIE_NAME}={token}")).unwrap(),
            );
            headers.push(header);
        }
        drop(auth);
        (
            directory,
            WebState {
                desktop: false,
                controller,
                settings: RemoteAccessSettings::default(),
            },
            headers.remove(0),
            headers.remove(0),
        )
    }

    #[test]
    fn diagnostics_sanitizes_fields_and_enforces_schema_size_and_event_limits() {
        let clean = sanitize_bundle(&bundle()).unwrap();
        assert_eq!(clean["app"]["originHost"], "mobile.example");
        assert_eq!(clean["events"][0]["fields"]["host"], "mobile.example");
        assert_eq!(clean["events"][0]["fields"]["path"], "/api/read/history");
        let mut scheduled = bundle();
        scheduled["events"][0]["fields"]["path"] =
            json!("/api/read/scheduledMessages?prompt=private#secret");
        scheduled["events"][0]["fields"]["prompt"] = json!("private");
        let scheduled = sanitize_bundle(&scheduled).unwrap();
        let fields = &scheduled["events"][0]["fields"];
        assert_eq!(fields["path"], "/api/read/scheduledMessages");
        assert!(
            fields.get("body").is_none()
                && fields.get("prompt").is_none()
                && fields.get("message").is_none()
        );
        assert_eq!(clean["events"][0]["fields"]["durationMs"], 1.25);
        assert_eq!(clean["events"][0]["fields"]["width"], 50);
        for key in [
            "threadId",
            "blockedBy",
            "pageLeaving",
            "connected",
            "wasClean",
            "isTrusted",
            "draftChars",
            "attachmentCount",
            "readyState",
        ] {
            assert_eq!(
                clean["events"][0]["fields"][key],
                bundle()["events"][0]["fields"][key]
            );
        }
        for thread_id in ["a".to_owned(), "A0_-".repeat(30)] {
            assert_eq!(field("threadId", &json!(thread_id)), Some(json!(thread_id)));
        }
        for thread_id in [
            json!(""),
            json!("a".repeat(121)),
            json!("thread.with.dot"),
            json!("thread/private"),
            json!("会话"),
            json!("thread?token=private"),
            json!("thread\nprivate"),
            json!("thread\n"),
            json!("thread\r"),
            json!("thread\u{2028}"),
            json!("thread\u{2029}"),
            json!(false),
            json!(123),
            Value::Null,
        ] {
            assert!(field("threadId", &thread_id).is_none());
        }
        for blocked_by in [
            "ready",
            "delete",
            "busy",
            "stopping",
            "compaction-edit",
            "compaction-scope",
            "compaction-unknown",
            "compaction-pending",
            "compaction-unsupported",
            "offline",
            "read-only",
            "images-unsupported",
            "project-required",
            "goal",
            "images-loading",
            "pending-receipt",
            "empty",
            "thread-not-loaded",
            "message-edit",
            "queue-edit-loading",
        ] {
            assert_eq!(
                field("blockedBy", &json!(blocked_by)),
                Some(json!(blocked_by))
            );
        }
        for invalid in [
            json!(""),
            json!("arbitrary-private-text"),
            json!("ready?token=private"),
            json!(false),
            json!(0),
            Value::Null,
        ] {
            assert!(field("blockedBy", &invalid).is_none());
        }
        for key in ["pageLeaving", "connected"] {
            for valid in [true, false] {
                assert_eq!(field(key, &json!(valid)), Some(json!(valid)));
            }
            for invalid in [json!("true"), json!(0), Value::Null, json!({})] {
                assert!(field(key, &invalid).is_none());
            }
        }
        for key in ["wasClean", "isTrusted"] {
            for valid in [true, false] {
                assert_eq!(field(key, &json!(valid)), Some(json!(valid)));
            }
            for invalid in [json!("true"), json!(0), Value::Null, json!({})] {
                assert!(field(key, &invalid).is_none());
            }
        }
        for key in ["draftChars", "attachmentCount"] {
            for valid in [0, 1, MAX_JSON_INTEGER] {
                assert_eq!(field(key, &json!(valid)), Some(json!(valid)));
            }
            for invalid in [
                json!(-1),
                json!(0.5),
                json!(MAX_JSON_INTEGER + 1),
                json!("12"),
                json!(true),
                Value::Null,
            ] {
                assert!(field(key, &invalid).is_none());
            }
        }
        for (key, maximum) in [
            ("closeCode", 65_535),
            ("delayMs", 86_400_000),
            ("backgroundMs", MAX_JSON_INTEGER),
            ("attempt", 10_000),
        ] {
            for valid in [0, 1, maximum] {
                assert_eq!(field(key, &json!(valid)), Some(json!(valid)));
            }
            for invalid in [
                json!(-1),
                json!(maximum + 1),
                json!(0.5),
                json!("12"),
                json!(true),
                Value::Null,
            ] {
                assert!(field(key, &invalid).is_none(), "非法 {key}: {invalid}");
            }
        }
        for reason in [
            "stream-open",
            "stream-error",
            "poll",
            "replace",
            "heartbeat",
            "worker-timeout",
            "worker-response-timeout",
            "all-channels-disconnected",
            "route-change",
            "socket-open-timeout",
            "socket-idle-timeout",
            "handshake-invalid",
            "page-resume",
            "startup",
        ] {
            assert_eq!(field("reason", &json!(reason)), Some(json!(reason)));
        }
        for phase in ["open", "close", "retry"] {
            assert_eq!(field("phase", &json!(phase)), Some(json!(phase)));
        }
        for event_name in ["ws.open", "worker.reconnect"] {
            let mut stream_event = bundle();
            stream_event["events"][0]["name"] = json!(event_name);
            stream_event["events"][0]["fields"]["reason"] = json!("stream-error");
            stream_event["events"][0]["fields"]["phase"] = json!("retry");
            let clean = sanitize_bundle(&stream_event).unwrap();
            assert_eq!(clean["events"][0]["name"], event_name);
            assert_eq!(clean["events"][0]["fields"]["reason"], "stream-error");
            assert_eq!(clean["events"][0]["fields"]["phase"], "retry");
        }
        for ready_state in [
            json!(0),
            json!(1),
            json!(2),
            json!(3),
            json!(4),
            json!("loading"),
            json!("interactive"),
            json!("complete"),
        ] {
            assert_eq!(field("readyState", &ready_state), Some(ready_state));
        }
        for invalid in [
            json!(-1),
            json!(5),
            json!(1.5),
            json!("1"),
            json!("arbitrary-private-text"),
            json!(true),
            Value::Null,
        ] {
            assert!(field("readyState", &invalid).is_none());
        }
        for stage_name in [
            "session",
            "proxy-all",
            "document-request",
            "document-response",
            "document-body",
            "document-policy",
            "document-authorization",
            "capacity",
            "main-frame",
            "stale-callback",
        ] {
            let mut stage = bundle();
            stage["events"][0]["fields"]["routeName"] = json!(stage_name);
            assert_eq!(
                sanitize_bundle(&stage).unwrap()["events"][0]["fields"]["routeName"],
                stage_name
            );
        }
        let mut route_with_port = bundle();
        route_with_port["events"][0]["fields"]["port"] = json!(45221);
        assert_eq!(
            sanitize_bundle(&route_with_port).unwrap()["events"][0]["fields"]["port"],
            45221
        );
        for invalid_port in [json!(0), json!(65_536), json!(-1), json!("45221")] {
            assert!(field("port", &invalid_port).is_none());
        }
        assert_eq!(path("<other>"), Some("/other".into()));
        assert_eq!(path("/other"), Some("/other".into()));
        for browser_reason in [
            "origin-mismatch",
            "missing-fields",
            "write-rejected",
            "readback-missing",
            "synced",
            "stale-callback",
            "bridge-unsupported",
            "http-auth",
            "invalid-payload",
            "generation-mismatch",
            "waiting-dom",
            "attempt",
            "dom-not-ready",
            "missing-password",
            "ambiguous-password",
            "install",
        ] {
            assert_eq!(
                field("reason", &json!(browser_reason)),
                Some(json!(browser_reason))
            );
        }
        for browser_phase in ["install", "capture"] {
            assert_eq!(
                field("phase", &json!(browser_phase)),
                Some(json!(browser_phase))
            );
        }
        let text = serde_json::to_string(&clean).unwrap();
        for private in [
            "secret",
            "private",
            "password",
            "Cookie",
            "token",
            "localPath",
            "stack",
        ] {
            assert!(
                !text.contains(private),
                "诊断报告包含未允许的数据: {private}"
            );
        }
        assert_eq!(sanitize_bundle(&clean).unwrap(), clean);
        let mut invalid = bundle();
        invalid["events"][0]["name"] = json!("bad event");
        assert_eq!(sanitize_bundle(&invalid).unwrap_err().status_code(), 400);
        invalid = bundle();
        let mut small_event = invalid["events"][0].clone();
        small_event["fields"] = json!({});
        for count in [400, MAX_EVENTS] {
            invalid["events"] = json!(vec![small_event.clone(); count]);
            let clean = sanitize_bundle(&invalid).unwrap();
            assert_eq!(clean["events"].as_array().unwrap().len(), count);
            if count == MAX_EVENTS {
                assert!(serde_json::to_vec(&invalid).unwrap().len() > 256 * 1024);
            }
        }
        invalid["events"] = json!(vec![small_event; MAX_EVENTS + 1]);
        assert_eq!(sanitize_bundle(&invalid).unwrap_err().status_code(), 400);
        invalid = bundle();
        invalid["unknown"] = json!("x".repeat(MAX_BUNDLE_BYTES));
        assert_eq!(sanitize_bundle(&invalid).unwrap_err().status_code(), 413);
        invalid = bundle();
        invalid["events"][0]["fields"]["reason"] = json!("raw_error_with_secret");
        invalid["events"][0]["fields"]["errorType"] = json!("IOException: password=secret");
        invalid["events"][0]["fields"]["path"] = json!("C:\\private\\image.png");
        invalid["events"][0]["fields"]["bytes"] = json!(-1);
        invalid["events"][0]["fields"]["threadId"] = json!("private?token=secret");
        invalid["events"][0]["fields"]["blockedBy"] = json!("raw_error_with_secret");
        invalid["events"][0]["fields"]["pageLeaving"] = json!("false");
        invalid["events"][0]["fields"]["connected"] = json!(1);
        invalid["events"][0]["fields"]["wasClean"] = json!("true");
        invalid["events"][0]["fields"]["isTrusted"] = json!(1);
        invalid["events"][0]["fields"]["closeCode"] = json!(65_536);
        invalid["events"][0]["fields"]["delayMs"] = json!(86_400_001);
        invalid["events"][0]["fields"]["backgroundMs"] = json!(MAX_JSON_INTEGER + 1);
        invalid["events"][0]["fields"]["attempt"] = json!(10_001);
        invalid["events"][0]["fields"]["phase"] = json!("arbitrary-private-phase");
        invalid["events"][0]["fields"]["draftChars"] = json!(0.5);
        invalid["events"][0]["fields"]["attachmentCount"] = json!(MAX_JSON_INTEGER + 1);
        let clean = sanitize_bundle(&invalid).unwrap();
        assert!(clean["events"][0]["fields"].get("reason").is_none());
        assert!(clean["events"][0]["fields"].get("errorType").is_none());
        assert!(clean["events"][0]["fields"].get("path").is_none());
        assert!(clean["events"][0]["fields"].get("bytes").is_none());
        for key in [
            "threadId",
            "blockedBy",
            "pageLeaving",
            "connected",
            "wasClean",
            "isTrusted",
            "closeCode",
            "delayMs",
            "backgroundMs",
            "attempt",
            "phase",
            "draftChars",
            "attachmentCount",
        ] {
            assert!(clean["events"][0]["fields"].get(key).is_none());
        }
        assert_eq!(
            path("/api/images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/thumbnail?channel_token=secret"),
            Some("/api/images/:id/thumbnail".into())
        );
    }

    #[test]
    fn diagnostics_preserves_theme_evidence_and_rejects_invalid_values() {
        let input = theme_bundle();
        let clean = sanitize_bundle(&input).unwrap();
        assert_eq!(clean["events"][1], input["events"][1]);
        assert_eq!(clean["events"][2], input["events"][2]);
        assert_eq!(sanitize_bundle(&clean).unwrap(), clean);
        for key in ["lux", "rawLux", "previousLux", "effectiveLightLux"] {
            for valid in [0.0, 9.99, 10.01, 44.99, 45.125, MAX_JSON_INTEGER as f64] {
                assert_eq!(field(key, &json!(valid)), Some(json!(valid)));
            }
            for invalid in [
                json!(-0.01),
                json!(MAX_JSON_INTEGER + 1),
                json!("10"),
                json!(true),
                Value::Null,
            ] {
                assert!(field(key, &invalid).is_none(), "非法 {key}: {invalid}");
            }
        }
        for key in ["stableMs", "sampleAgeMs", "themeSequence"] {
            for valid in [0, 1, MAX_JSON_INTEGER] {
                assert_eq!(field(key, &json!(valid)), Some(json!(valid)));
            }
            for invalid in [
                json!(-1),
                json!(0.5),
                json!(MAX_JSON_INTEGER + 1),
                json!("1"),
                Value::Null,
            ] {
                assert!(field(key, &invalid).is_none());
            }
        }
        for (key, minimum, maximum) in [
            ("localHour", 0, 23),
            ("timezoneOffsetMinutes", -840, 840),
            ("count", 0, 10_000),
            ("sensorCount", 0, 64),
            ("lightLux", 0, 40),
            ("darkLux", 0, 40),
        ] {
            for valid in [minimum, maximum] {
                assert_eq!(field(key, &json!(valid)), Some(json!(valid)));
            }
            for invalid in [
                json!(minimum - 1),
                json!(maximum + 1),
                json!(0.5),
                json!("1"),
                Value::Null,
            ] {
                assert!(field(key, &invalid).is_none());
            }
        }
        for valid in [
            -(MAX_JSON_INTEGER as f64),
            -8.125,
            0.0,
            8.125,
            MAX_JSON_INTEGER as f64,
        ] {
            assert_eq!(field("themeLuxShift", &json!(valid)), Some(json!(valid)));
        }
        for invalid in [
            json!(-(MAX_JSON_INTEGER as f64) - 1.0),
            json!(MAX_JSON_INTEGER + 1),
            json!("8"),
            json!(true),
            Value::Null,
        ] {
            assert!(field("themeLuxShift", &invalid).is_none());
        }
        for key in ["supported", "registered"] {
            assert_eq!(field(key, &json!(true)), Some(json!(true)));
            assert_eq!(field(key, &json!(false)), Some(json!(false)));
            for invalid in [json!(1), json!("true"), Value::Null] {
                assert!(field(key, &invalid).is_none());
            }
        }
        for (key, values) in [
            ("theme", vec!["light", "dark"]),
            ("previousTheme", vec!["light", "dark"]),
            ("targetTheme", vec!["light", "dark"]),
            ("themeMode", vec!["auto", "manual"]),
            ("decision", vec!["pending", "cancelled", "applied"]),
            ("reason", vec!["sensor", "timer"]),
            ("phase", vec!["before", "after"]),
        ] {
            for value in values {
                assert_eq!(field(key, &json!(value)), Some(json!(value)));
            }
            for invalid in [json!("private-text"), json!(true), Value::Null] {
                assert!(field(key, &invalid).is_none());
            }
        }
    }

    #[tokio::test]
    async fn diagnostics_request_upload_read_rate_limit_expiry_and_revocation() {
        let (directory, state, headers_a, headers_b) = test_state();
        let controller = &state.controller;
        let mut events = controller.tunnel.subscribe_events();
        let first = controller
            .admin(
                "diagnostics",
                json!({"mode":"request","deviceId":"device-b"}),
            )
            .await
            .unwrap();
        let repeated = controller
            .admin(
                "diagnostics",
                json!({"mode":"request","deviceId":"device-b"}),
            )
            .await
            .unwrap();
        assert_eq!(first["requestId"], repeated["requestId"]);
        assert_eq!(repeated["reused"], true);
        assert_eq!(
            controller
                .tunnel
                .diagnostics()
                .pending_for("device-b")
                .await
                .unwrap()["requestId"],
            first["requestId"]
        );
        assert!(
            controller
                .tunnel
                .diagnostics()
                .pending_for("device-a")
                .await
                .is_none()
        );
        assert_eq!(
            events.recv().await.unwrap()["method"],
            "remote/diagnosticsRequested"
        );
        assert!(events.try_recv().is_err());
        assert!(
            controller
                .admin(
                    "diagnostics",
                    json!({"mode":"request","deviceId":"unknown"})
                )
                .await
                .is_err()
        );
        let response = upload(
            State(state.clone()),
            headers_a.clone(),
            Json(json!({
                "requestId":first["requestId"],"deviceId":"device-b","bundle":bundle()
            })),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(response["ok"], true);
        let read_a = controller
            .admin("diagnostics", json!({"mode":"read","deviceId":"device-a"}))
            .await
            .unwrap();
        assert_eq!(read_a["report"]["deviceId"], "device-a");
        let read_b = controller
            .admin("diagnostics", json!({"mode":"read","deviceId":"device-b"}))
            .await
            .unwrap();
        assert!(read_b["report"].is_null());
        assert_eq!(read_b["pending"]["requestId"], first["requestId"]);
        let rate = upload(
            State(state.clone()),
            headers_a.clone(),
            Json(json!({"requestId":"manual-2","bundle":bundle()})),
        )
        .await
        .unwrap_err();
        assert_eq!(rate.status_code(), 429);
        let requested_a = controller
            .admin(
                "diagnostics",
                json!({"mode":"request","deviceId":"device-a"}),
            )
            .await
            .unwrap();
        let _ = upload(
            State(state.clone()),
            headers_a.clone(),
            Json(json!({"requestId":requested_a["requestId"],"bundle":theme_bundle()})),
        )
        .await
        .unwrap();
        let read_a = controller
            .admin("diagnostics", json!({"mode":"read","deviceId":"device-a"}))
            .await
            .unwrap();
        assert!(read_a["pending"].is_null());
        assert!(
            controller
                .tunnel
                .diagnostics()
                .pending_for("device-a")
                .await
                .is_none()
        );
        assert_eq!(read_a["report"]["requestId"], requested_a["requestId"]);
        assert_eq!(
            read_a["report"]["bundle"]["events"][1],
            theme_bundle()["events"][1]
        );
        assert_eq!(
            read_a["report"]["bundle"]["events"][2],
            theme_bundle()["events"][2]
        );
        controller
            .tunnel
            .diagnostics()
            .state
            .lock()
            .await
            .pending
            .get_mut("device-b")
            .unwrap()
            .expires_at_ms = 0;
        let expired = controller
            .admin("diagnostics", json!({"mode":"list"}))
            .await
            .unwrap();
        assert!(
            expired["devices"]
                .as_array()
                .unwrap()
                .iter()
                .find(|device| device["deviceId"] == "device-b")
                .unwrap()["pending"]
                .is_null()
        );
        let fresh_b = controller
            .admin(
                "diagnostics",
                json!({"mode":"request","deviceId":"device-b"}),
            )
            .await
            .unwrap();
        assert_ne!(fresh_b["requestId"], first["requestId"]);
        let _ = upload(
            State(state.clone()),
            headers_b.clone(),
            Json(json!({"requestId":fresh_b["requestId"],"bundle":bundle()})),
        )
        .await
        .unwrap();
        assert!(
            report_path(
                &directory.path().join("remote-client-diagnostics"),
                "device-b"
            )
            .is_file()
        );
        controller
            .admin("revoke", json!({"deviceId":"device-b"}))
            .await
            .unwrap();
        assert_eq!(
            upload(
                State(state.clone()),
                headers_b,
                Json(json!({"requestId":"revoked","bundle":bundle()}))
            )
            .await
            .unwrap_err()
            .status_code(),
            401
        );
        assert!(
            controller
                .admin("diagnostics", json!({"mode":"read","deviceId":"device-b"}))
                .await
                .is_err()
        );
        let listed = controller
            .admin("diagnostics", json!({"mode":"list"}))
            .await
            .unwrap();
        assert_eq!(listed["devices"].as_array().unwrap().len(), 1);
        assert!(
            !report_path(
                &directory.path().join("remote-client-diagnostics"),
                "device-b"
            )
            .exists()
        );
    }

    #[tokio::test]
    async fn diagnostics_http_preserves_auth_origin_body_and_media_ticket_boundaries() {
        let (_directory, state, headers, _) = test_state();
        let controller = state.controller.clone();
        controller
            .tunnel
            .set_public_origin_for_test(Some("https://diagnostics.shares.zrok.io".into()));
        *controller.tunnel.channels().secondary.write().unwrap() =
            Some("https://diagnostics.ngrok-free.app".into());
        let discovery = channels::discover(State(state.clone()), headers.clone())
            .await
            .unwrap()
            .0;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = web_router(
            controller,
            RemoteAccessSettings {
                enabled: true,
                port: address.port(),
                ..Default::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://{address}/api/diagnostics");
        for (token, origin, expected) in [
            (None, "https://diagnostics.ngrok-free.app", 401),
            (
                Some(format!(
                    "Media {}",
                    discovery["mediaToken"].as_str().unwrap()
                )),
                "https://diagnostics.shares.zrok.io",
                403,
            ),
            (
                Some(format!("Bearer {}", discovery["token"].as_str().unwrap())),
                "https://attacker.example",
                403,
            ),
        ] {
            let mut request = client
                .post(&url)
                .header("Host", "diagnostics.ngrok-free.app")
                .header("Origin", origin);
            if let Some(token) = token {
                request = request.header("Authorization", token);
            }
            // Rejected before JSON parsing or collecting an oversized body.
            let response = request.body("invalid json").send().await.unwrap();
            assert_eq!(response.status().as_u16(), expected);
        }
        let oversized = client
            .post(&url)
            .header("Host", "diagnostics.ngrok-free.app")
            .header("Origin", "https://diagnostics.shares.zrok.io")
            .bearer_auth(discovery["token"].as_str().unwrap())
            .header("Content-Type", "application/json")
            .body("x".repeat(MAX_BODY_BYTES + 1))
            .send()
            .await
            .unwrap();
        assert_eq!(oversized.status().as_u16(), 413);
        let mut retained = bundle();
        retained["events"] = json!(
            (0..MAX_EVENTS)
                .map(|index| json!({
                    "timeMs":index,"source":"web","name":"http.complete",
                    "fields":{"path":"/api/read/history","phase":"complete","status":200}
                }))
                .collect::<Vec<_>>()
        );
        assert!(serde_json::to_vec(&retained).unwrap().len() > 512 * 1024);
        let response = client
            .post(&url)
            .header("Host", "diagnostics.ngrok-free.app")
            .header("Origin", "https://diagnostics.shares.zrok.io")
            .bearer_auth(discovery["token"].as_str().unwrap())
            .json(&json!({"requestId":"http-manual","bundle":retained}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "https://diagnostics.shares.zrok.io"
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.json::<Value>().await.unwrap()["ok"], true);
        let stored = state
            .controller
            .admin("diagnostics", json!({"mode":"read","deviceId":"device-a"}))
            .await
            .unwrap();
        let stored_events = stored["report"]["bundle"]["events"].as_array().unwrap();
        assert_eq!(stored_events.len(), MAX_EVENTS);
        assert_eq!(stored_events[0]["timeMs"], 0);
        assert_eq!(stored_events[MAX_EVENTS - 1]["timeMs"], MAX_EVENTS - 1);
        assert!(!channels::read_path(
            &axum::http::Method::POST,
            "/api/diagnostics"
        ));
        assert!(channels::request_path(
            &axum::http::Method::POST,
            "/api/diagnostics"
        ));
        server.abort();
    }

    #[tokio::test]
    async fn diagnostics_admin_validates_thread_ids_and_rejects_subagents_or_wrong_backend() {
        let (_directory, state, _, _) = test_state();
        let controller = &state.controller;

        // 1) harnessSnapshot 拒绝非法 threadId
        let err = controller
            .admin(
                "diagnostics",
                json!({ "mode": "harnessSnapshot", "threadId": "../evil" }),
            )
            .await
            .unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().unwrap().status_code(), 400);

        // 2) inspectThread / reloadThreadFromDisk / rebindAntigravityNativeId 拒绝非法 ID 与子智能体 ID
        let subagent_id = "antigravity-agent-parent1__child1";
        for payload in [
            json!({ "mode": "inspectThread", "threadId": "bad/id" }),
            json!({ "mode": "inspectThread", "threadId": subagent_id }),
            json!({ "mode": "reloadThreadFromDisk", "threadId": "bad/id" }),
            json!({ "mode": "reloadThreadFromDisk", "threadId": subagent_id }),
            json!({ "mode": "reloadThreadFromDisk", "threadId": "codex-thread-1" }),
            json!({ "mode": "rebindAntigravityNativeId", "threadId": "bad/id", "newNativeId": "abc" }),
            json!({ "mode": "rebindAntigravityNativeId", "threadId": subagent_id, "newNativeId": "abc" }),
            json!({ "mode": "rebindAntigravityNativeId", "threadId": "claude-thread-1", "newNativeId": "abc" }),
            json!({ "mode": "rebindAntigravityNativeId", "threadId": "antigravity-missing" }),
        ] {
            let err = controller
                .admin("diagnostics", payload.clone())
                .await
                .unwrap_err();
            assert_eq!(
                err.downcast_ref::<ApiError>().unwrap().status_code(),
                400,
                "应以 400 拒绝无效维护请求：{payload}"
            );
        }
    }

    #[test]
    fn diagnostics_retains_new_api_path_whitelists() {
        for (raw, expected) in [
            (
                "/api/read/antigravityUsage?force=1#frag",
                "/api/read/antigravityUsage",
            ),
            ("/api/read/claudeUsage?scope=all", "/api/read/claudeUsage"),
            (
                "/api/read/workspaceContext?threadId=t1",
                "/api/read/workspaceContext",
            ),
            ("/api/action/forkThread", "/api/action/forkThread"),
            (
                "/api/action/harnessDiagnostics",
                "/api/action/harnessDiagnostics",
            ),
            (
                "/api/workspace/mention-search?q=secret",
                "/api/workspace/mention-search",
            ),
            ("/api/workspace/open-in", "/api/workspace/open-in"),
            ("/api/settings/environments", "/api/settings/environments"),
            ("/api/settings/skills", "/api/settings/skills"),
        ] {
            assert_eq!(
                path(raw),
                Some(expected.to_owned()),
                "路径白名单应保留 {raw}"
            );
        }
        for rejected in [
            "/api/read/unknownSecret",
            "/api/action/unknownDanger",
            "/api/settings/privateKey",
            "/api/workspace/arbitrary",
        ] {
            assert_eq!(path(rejected), None, "未知路径必须继续过滤：{rejected}");
        }
    }
}
