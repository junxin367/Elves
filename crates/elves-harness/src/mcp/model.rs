//! 跨实例统一 MCP 规范数据模型、参数校验与脱敏辅助（纯内存，零 I/O）。
use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub(crate) const REGISTRY_VERSION: u32 = 1;
pub(crate) const MAX_SERVERS: usize = 256;
pub(crate) const MAX_ID_LEN: usize = 128;
pub(crate) const MAX_TEXT_LEN: usize = 4096;
pub(crate) const MAX_ARGS: usize = 128;
pub(crate) const MAX_KV_ENTRIES: usize = 128;

#[derive(Debug, Clone)]
pub(crate) struct McpError {
    api: super::super::ApiError,
    pub error_code: Option<&'static str>,
    pub conflict_instance_id: Option<String>,
}

impl std::ops::Deref for McpError {
    type Target = super::super::ApiError;

    fn deref(&self) -> &Self::Target {
        &self.api
    }
}

impl McpError {
    pub fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            api: super::super::ApiError::new(code, message),
            error_code: None,
            conflict_instance_id: None,
        }
    }

    pub fn revision_conflict(instance_id: Option<String>, message: impl Into<String>) -> Self {
        Self {
            api: super::super::ApiError::new(409, message),
            error_code: Some("revisionConflict"),
            conflict_instance_id: instance_id,
        }
    }

    pub fn outcome_unknown(message: impl Into<String>) -> Self {
        Self {
            api: super::super::ApiError::new(503, message).with_outcome_unknown(true),
            error_code: Some("outcomeUnknown"),
            conflict_instance_id: None,
        }
    }

    pub(crate) fn into_api_error(self) -> super::super::ApiError {
        self.api
    }
}

impl crate::extension_store::http::ExtensionErrorMeta for McpError {
    fn is_cache_invalidating(&self) -> bool {
        self.error_code == Some("revisionConflict") || self.outcome_unknown
    }

    fn revision_conflict_err(instance_id: String, message: String) -> Self {
        Self::revision_conflict(Some(instance_id), message)
    }
}

impl axum::response::IntoResponse for McpError {
    fn into_response(self) -> axum::response::Response {
        let error_code = self.error_code;
        let conflict_instance_id = self.conflict_instance_id.clone();
        crate::extension_store::http::extension_error_response(
            self.into_api_error(),
            error_code,
            conflict_instance_id,
        )
    }
}

impl From<super::super::ApiError> for McpError {
    fn from(error: super::super::ApiError) -> Self {
        let error_code = crate::extension_store::http::api_error_code(&error);
        Self {
            api: error,
            error_code,
            conflict_instance_id: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum McpTransport {
    Stdio,
    Http,
    Sse,
}

impl McpTransport {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
            Self::Sse => "sse",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StdioSpec {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSpec {
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

/// 按后端无损留存导入时的原生扩展字段（如 Codex `bearer_token_env_var` / `startup_timeout_sec`，
/// Antigravity `timeoutSeconds`），防止统一编辑或跨实例同步时静默丢失原配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackendExtras {
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub codex: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub claude: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub antigravity: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpServer {
    pub id: String,
    pub transport: McpTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdio: Option<StdioSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<RemoteSpec>,
    #[serde(default)]
    pub backend_extras: BackendExtras,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegistryDocument {
    pub version: u32,
    #[serde(default)]
    pub servers: BTreeMap<String, McpServer>,
}

impl Default for RegistryDocument {
    fn default() -> Self {
        Self {
            version: REGISTRY_VERSION,
            servers: BTreeMap::new(),
        }
    }
}

/// 单个已接入 MCP 目标实例的配置文件路径元数据。
#[derive(Debug, Clone)]
pub(crate) struct McpTargetMeta {
    pub config_path_display: String,
    pub local_path: PathBuf,
    pub claude_config_dir_override: Option<String>,
}

/// 单个已接入目标实例的解析信息（仅纳入已安装且 `ready` 的实例）。
pub(crate) type InstanceTarget = crate::extension_store::transport::ExtensionTarget<McpTargetMeta>;

/// 从单个实例原生配置文件解析出的活态 MCP 条目。
#[derive(Debug, Clone)]
pub(crate) struct NativeServerEntry {
    pub enabled: bool,
    pub server: McpServer,
}

/// 单个实例原生配置文件的并发读取快照。
#[derive(Debug, Clone)]
pub(crate) struct NativeInstanceSnapshot {
    pub target: InstanceTarget,
    pub available: bool,
    pub error: Option<String>,
    pub revision: String,
    pub entries: BTreeMap<String, NativeServerEntry>,
}

impl crate::extension_store::InstanceSnapshotId for NativeInstanceSnapshot {
    fn instance_id(&self) -> &str {
        &self.target.id
    }
}

pub(crate) fn validate_server_id(id: &str) -> Result<(), McpError> {
    if id.is_empty()
        || id.len() > MAX_ID_LEN
        || matches!(id, "." | "..")
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@'))
    {
        return Err(McpError::new(
            400,
            "服务名称仅允许字母、数字及 - _ . @，长度 1～128 字符",
        ));
    }
    Ok(())
}

fn validate_plain_text(value: &str, field: &str, allow_empty: bool) -> Result<(), McpError> {
    if (!allow_empty && value.trim().is_empty())
        || value.len() > MAX_TEXT_LEN
        || value.chars().any(|c| c.is_control() && c != '\t')
    {
        return Err(McpError::new(400, format!("{field}格式无效或超出长度上限")));
    }
    Ok(())
}

fn validate_kv_map(
    map: &BTreeMap<String, String>,
    field: &str,
    strict_env_key: bool,
) -> Result<(), McpError> {
    if map.len() > MAX_KV_ENTRIES {
        return Err(McpError::new(
            400,
            format!("{field}最多支持 {MAX_KV_ENTRIES} 项"),
        ));
    }
    for (key, value) in map {
        let trimmed = key.trim();
        if trimmed.is_empty()
            || trimmed.len() > 256
            || trimmed.chars().any(char::is_control)
            || (strict_env_key
                && !trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')))
        {
            return Err(McpError::new(400, format!("{field}键名「{key}」无效")));
        }
        validate_plain_text(value, field, true)?;
    }
    Ok(())
}

pub(crate) fn validate_server(server: &McpServer) -> Result<(), McpError> {
    validate_server_id(&server.id)?;
    match server.transport {
        McpTransport::Stdio => {
            let stdio = server
                .stdio
                .as_ref()
                .ok_or_else(|| McpError::new(400, "stdio 传输必须填写启动命令"))?;
            validate_plain_text(&stdio.command, "启动命令", false)?;
            if stdio.args.len() > MAX_ARGS {
                return Err(McpError::new(
                    400,
                    format!("启动参数最多支持 {MAX_ARGS} 项"),
                ));
            }
            for arg in &stdio.args {
                validate_plain_text(arg, "启动参数", true)?;
            }
            validate_kv_map(&stdio.env, "环境变量", true)?;
            if let Some(cwd) = &stdio.cwd {
                validate_plain_text(cwd, "工作目录", false)?;
            }
        }
        McpTransport::Http | McpTransport::Sse => {
            let remote = server
                .remote
                .as_ref()
                .ok_or_else(|| McpError::new(400, "http / sse 传输必须填写服务地址"))?;
            validate_plain_text(&remote.url, "服务地址", false)?;
            let trimmed = remote.url.trim();
            if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
                return Err(McpError::new(
                    400,
                    "服务地址必须以 http:// 或 https:// 开头",
                ));
            }
            validate_kv_map(&remote.headers, "请求头", false)?;
        }
    }
    Ok(())
}

/// 从请求体解析规范化 `McpServer`，严格裁剪空白并剔除无关传输分支。
pub(crate) fn parse_server_input(value: &Value) -> Result<McpServer, McpError> {
    let obj = value
        .as_object()
        .ok_or_else(|| McpError::new(400, "MCP 配置参数必须为对象"))?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_owned();
    let transport = match obj
        .get("transport")
        .and_then(Value::as_str)
        .unwrap_or("stdio")
    {
        "stdio" => McpTransport::Stdio,
        "http" => McpTransport::Http,
        "sse" => McpTransport::Sse,
        _ => return Err(McpError::new(400, "传输类型仅支持 stdio、http 或 sse")),
    };

    let mut server = match transport {
        McpTransport::Stdio => {
            let command = obj
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                .to_owned();
            let args = parse_string_array(obj.get("args"))?;
            let env = parse_string_map(obj.get("env"))?;
            let cwd = obj
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            McpServer {
                id,
                transport,
                stdio: Some(StdioSpec {
                    command,
                    args,
                    env,
                    cwd,
                }),
                remote: None,
                backend_extras: BackendExtras::default(),
                updated_at: now_ms(),
            }
        }
        McpTransport::Http | McpTransport::Sse => {
            let url = obj
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                .to_owned();
            let headers = parse_string_map(obj.get("headers"))?;
            McpServer {
                id,
                transport,
                stdio: None,
                remote: Some(RemoteSpec { url, headers }),
                backend_extras: BackendExtras::default(),
                updated_at: now_ms(),
            }
        }
    };
    if let Some(extras) = obj.get("backendExtras")
        && let Ok(parsed) = serde_json::from_value::<BackendExtras>(extras.clone())
    {
        server.backend_extras = parsed;
    }
    validate_server(&server)?;
    Ok(server)
}

fn parse_string_array(value: Option<&Value>) -> Result<Vec<String>, McpError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let arr = value
        .as_array()
        .ok_or_else(|| McpError::new(400, "参数列表必须为字符串数组"))?;
    arr.iter()
        .map(|item| {
            item.as_str()
                .map(ToOwned::to_owned)
                .ok_or_else(|| McpError::new(400, "参数项必须为字符串"))
        })
        .collect()
}

fn parse_string_map(value: Option<&Value>) -> Result<BTreeMap<String, String>, McpError> {
    let Some(value) = value else {
        return Ok(BTreeMap::new());
    };
    if value.is_null() {
        return Ok(BTreeMap::new());
    }
    let obj = value
        .as_object()
        .ok_or_else(|| McpError::new(400, "键值对必须为对象"))?;
    let mut out = BTreeMap::new();
    for (key, item) in obj {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            continue;
        }
        let val = item
            .as_str()
            .ok_or_else(|| McpError::new(400, format!("键「{trimmed}」对应的值必须为字符串")))?;
        out.insert(trimmed.to_owned(), val.to_owned());
    }
    Ok(out)
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 跨平台工具白名单：Windows 侧若写作 `cmd /c npx ...`，投影至 WSL 时可自动剥离 `cmd /c` 改用 WSL 原生工具。
const PORTABLE_WRAPPED_TOOLS: &[&str] = &[
    "npx", "uvx", "node", "npm", "pnpm", "bun", "bunx", "python", "python3", "uv", "docker", "deno",
];

/// 解析 `cmd /c [call] <inner> ...` 包装，返回内部命令与参数（不限工具白名单）。
pub(crate) fn unwrap_cmd_c_inner(command: &str, args: &[String]) -> Option<(String, Vec<String>)> {
    let base = command
        .trim()
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(command)
        .to_ascii_lowercase();
    if !matches!(base.as_str(), "cmd" | "cmd.exe") {
        return None;
    }
    let mut idx = 0;
    let mut saw_c = false;
    while idx < args.len() {
        let lower = args[idx].to_ascii_lowercase();
        if lower == "/c" {
            idx += 1;
            saw_c = true;
            break;
        }
        if lower.starts_with('/') {
            idx += 1;
            continue;
        }
        return None;
    }
    if !saw_c {
        return None;
    }
    if args
        .get(idx)
        .is_some_and(|tok| tok.eq_ignore_ascii_case("call"))
        && idx + 1 < args.len()
    {
        idx += 1;
    }
    let inner_cmd = args.get(idx)?.trim();
    if inner_cmd.is_empty() {
        return None;
    }
    Some((inner_cmd.to_owned(), args[idx + 1..].to_vec()))
}

/// 判断 `cmd /c <tool> ...` 是否为可自动剥离的跨平台包装命令。
pub(crate) fn unwrap_windows_cmd_wrapper(
    command: &str,
    args: &[String],
) -> Option<(String, Vec<String>)> {
    let (inner_cmd, inner_args) = unwrap_cmd_c_inner(command, args)?;
    if is_windows_only_command(&inner_cmd) {
        return None;
    }
    let inner_lower = inner_cmd.to_ascii_lowercase();
    if !PORTABLE_WRAPPED_TOOLS.contains(&inner_lower.as_str()) {
        return None;
    }
    // WSL Linux 区分大小写，解包可移植工具名统一转为小写（如 `cmd /c NPX` -> `npx`）。
    Some((inner_lower, inner_args))
}

/// Windows 侧等价命令归一化（仅用于差异比对，不改变实际落盘命令）：
/// 用户要求实际数据相同、仅配置写法不同时不暴露伪差异，因此将 `cmd /c npx ...` 与 `npx ...`
/// （白名单可移植工具）在比对时统一归约为 `(tool_lower, args)`。
pub(crate) fn canonical_windows_portable_command(
    command: &str,
    args: &[String],
) -> (String, Vec<String>) {
    if let Some((inner_cmd, inner_args)) = unwrap_windows_cmd_wrapper(command, args) {
        return (inner_cmd, inner_args);
    }
    let trimmed = command.trim();
    let lower = trimmed.to_ascii_lowercase();
    if PORTABLE_WRAPPED_TOOLS.contains(&lower.as_str()) {
        return (lower, args.to_vec());
    }
    (trimmed.to_owned(), args.to_vec())
}

/// 判断路径文本是否为 Windows 专有路径（盘符、UNC 或反斜杠）。
pub(crate) fn is_windows_path(value: &str) -> bool {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    let has_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    has_drive || trimmed.contains('\\')
}

/// 将 Windows 盘符路径（如 `C:\nvm4w\nodejs\node.exe` 或 `E:/code/app`）转为 WSL `/mnt/<盘符>/...` 路径。
pub(crate) fn windows_drive_path_to_wsl(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || !matches!(bytes[2], b'\\' | b'/')
    {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let rest = trimmed[2..].replace('\\', "/").trim_matches('/').to_owned();
    if rest.is_empty() {
        Some(format!("/mnt/{drive}"))
    } else {
        Some(format!("/mnt/{drive}/{rest}"))
    }
}

/// 将 WSL 挂载路径（如 `/mnt/c/nvm4w/nodejs/node.exe`）还原为 Windows 盘符路径（`C:\nvm4w\nodejs\node.exe`）。
pub(crate) fn wsl_mnt_path_to_windows(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let rest = trimmed.strip_prefix("/mnt/")?;
    let bytes = rest.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_uppercase();
    if bytes.len() == 1 {
        return Some(format!("{drive}:\\"));
    }
    if bytes[1] != b'/' {
        return None;
    }
    let tail = rest[2..].trim_start_matches('/').replace('/', "\\");
    if tail.is_empty() {
        Some(format!("{drive}:\\"))
    } else {
        Some(format!("{drive}:\\{tail}"))
    }
}

/// 判断命令是否为 Windows 专有路径、可执行后缀或裸 Windows Shell（如 `cmd` / `powershell`）。
pub(crate) fn is_windows_only_command(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    let lower = trimmed.to_ascii_lowercase();
    let base = trimmed
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    is_windows_path(trimmed)
        || lower.ends_with(".exe")
        || lower.ends_with(".bat")
        || lower.ends_with(".cmd")
        || lower.ends_with(".ps1")
        || matches!(base.as_str(), "cmd" | "powershell" | "wscript" | "cscript")
}

/// 将 URL 查询参数值脱敏用于列表预览（如 `mcp.exa.ai/mcp?exaApiKey=•••`）。
pub(crate) fn mask_url_preview(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let Some((base, query)) = stripped.split_once('?') else {
        return stripped.to_owned();
    };
    let keys: Vec<String> = query
        .split('&')
        .filter_map(|pair| {
            let key = pair.split('=').next().unwrap_or("").trim();
            if key.is_empty() {
                None
            } else {
                Some(format!("{key}=•••"))
            }
        })
        .collect();
    if keys.is_empty() {
        base.to_owned()
    } else {
        format!("{base}?{}", keys.join("&"))
    }
}
