//! 三端原生 MCP 配置无损 Codec 与 Windows ↔ WSL stdio 投影（纯函数，零 I/O）。
//!
//! 架构原则：真实写入与「查看原生映射」共用本模块的同一组 Codec，保证所见即所写。
use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::model::{
    BackendExtras, McpError, McpServer, McpTransport, NativeServerEntry, RemoteSpec, StdioSpec,
    is_windows_path, now_ms, requires_wsl_override, unwrap_windows_cmd_wrapper,
};

/// 将规范 `cwd` 投影至目标环境：WSL 侧自动省略 Windows 盘符/反斜杠路径，防止 Linux 启动时 `chdir` 报 ENOENT；
/// 真实写入与 `entry_drifted_from_registry` 共用此函数，确保预览、落盘与漂移判定完全一致。
pub(crate) fn project_cwd_for_target(cwd: Option<&str>, is_wsl: bool) -> Option<String> {
    let trimmed = cwd?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if is_wsl && is_windows_path(trimmed) {
        return None;
    }
    Some(trimmed.to_owned())
}

/// 将规范 `StdioSpec` 投影为目标环境（Windows 本机或 WSL）实际落盘的 `(command, args)`。
pub(crate) fn project_stdio_for_target(
    server: &McpServer,
    is_wsl: bool,
) -> Result<(String, Vec<String>), McpError> {
    let stdio = server
        .stdio
        .as_ref()
        .ok_or_else(|| McpError::new(400, "stdio 传输缺少启动命令"))?;
    if !is_wsl {
        return Ok((stdio.command.clone(), stdio.args.clone()));
    }
    if let Some(wsl_cmd) = stdio.wsl_command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let args = stdio
            .wsl_args
            .clone()
            .unwrap_or_else(|| stdio.args.clone());
        return Ok((wsl_cmd.to_owned(), args));
    }
    if let Some((unwrapped_cmd, unwrapped_args)) =
        unwrap_windows_cmd_wrapper(&stdio.command, &stdio.args)
    {
        return Ok((unwrapped_cmd, unwrapped_args));
    }
    if requires_wsl_override(server) {
        return Err(McpError::with_code(
            422,
            "wslCommandRequired",
            format!(
                "「{}」使用 Windows 专有路径，请先在编辑弹窗中填写「WSL 覆盖命令」后再勾选 WSL 实例",
                server.id
            ),
        ));
    }
    Ok((stdio.command.clone(), stdio.args.clone()))
}

/* ============================================================================
   1. Codex TOML Codec（~/.codex/config.toml）
   ============================================================================ */

const CODEX_MANAGED_KEYS: &[&str] = &[
    "command",
    "args",
    "env",
    "cwd",
    "url",
    "http_headers",
    "enabled",
    "type",
];

pub(crate) fn parse_codex_toml(text: &str) -> Result<BTreeMap<String, NativeServerEntry>, McpError> {
    let clean = text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return Ok(BTreeMap::new());
    }
    let root: Value = toml::from_str(clean)
        .map_err(|_| McpError::new(422, "Codex config.toml 格式无效，未覆盖原文件"))?;
    let Some(servers) = root.get("mcp_servers") else {
        return Ok(BTreeMap::new());
    };
    let Some(map) = servers.as_object() else {
        return Err(McpError::new(
            422,
            "Codex config.toml 中的 mcp_servers 必须为表结构",
        ));
    };
    let mut out = BTreeMap::new();
    for (id, value) in map {
        let Some(obj) = value.as_object() else {
            continue;
        };
        let enabled = obj.get("enabled").and_then(Value::as_bool) != Some(false);
        let mut extras = Map::new();
        for (k, v) in obj {
            if !CODEX_MANAGED_KEYS.contains(&k.as_str()) {
                extras.insert(k.clone(), v.clone());
            }
        }
        let server = if let Some(cmd) = obj
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            McpServer {
                id: id.clone(),
                transport: McpTransport::Stdio,
                stdio: Some(StdioSpec {
                    command: cmd.to_owned(),
                    args: extract_string_vec(obj.get("args")),
                    env: extract_string_map(obj.get("env")),
                    cwd: obj
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned),
                    wsl_command: None,
                    wsl_args: None,
                }),
                remote: None,
                backend_extras: BackendExtras {
                    codex: extras,
                    ..BackendExtras::default()
                },
                updated_at: now_ms(),
            }
        } else if let Some(url) = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let transport = if obj.get("type").and_then(Value::as_str) == Some("sse") {
                McpTransport::Sse
            } else {
                McpTransport::Http
            };
            McpServer {
                id: id.clone(),
                transport,
                stdio: None,
                remote: Some(RemoteSpec {
                    url: url.to_owned(),
                    headers: extract_string_map(obj.get("http_headers")),
                }),
                backend_extras: BackendExtras {
                    codex: extras,
                    ..BackendExtras::default()
                },
                updated_at: now_ms(),
            }
        } else {
            continue;
        };
        out.insert(id.clone(), NativeServerEntry { enabled, server });
    }
    Ok(out)
}

pub(crate) fn apply_codex_toml(
    text: &str,
    id: &str,
    server: Option<&McpServer>,
) -> Result<String, McpError> {
    let clean = text.trim_start_matches('\u{feff}');
    let mut doc = clean
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| McpError::new(422, "Codex config.toml 格式无效，未覆盖原文件"))?;

    match server {
        None => {
            if let Some(mcp_table) = doc.get_mut("mcp_servers").and_then(|v| v.as_table_like_mut()) {
                mcp_table.remove(id);
            }
        }
        Some(server) => {
            let entry_table = build_codex_toml_table(server)?;
            if !doc.contains_key("mcp_servers") {
                let mut parent = toml_edit::Table::new();
                parent.set_implicit(true);
                doc.insert("mcp_servers", toml_edit::Item::Table(parent));
            }
            let Some(mcp_table) = doc.get_mut("mcp_servers").and_then(|v| v.as_table_like_mut()) else {
                return Err(McpError::new(
                    422,
                    "Codex config.toml 中的 mcp_servers 必须为表结构",
                ));
            };
            mcp_table.insert(id, toml_edit::Item::Table(entry_table));
        }
    }

    Ok(preserve_text_style(text, &doc.to_string()))
}

fn build_codex_toml_table(server: &McpServer) -> Result<toml_edit::Table, McpError> {
    let mut table = toml_edit::Table::new();
    match server.transport {
        McpTransport::Stdio => {
            let (command, args) = project_stdio_for_target(server, false)?;
            let stdio = server
                .stdio
                .as_ref()
                .ok_or_else(|| McpError::new(400, "stdio 传输缺少启动命令"))?;
            table.insert("command", toml_edit::value(command));
            if !args.is_empty() {
                let mut arr = toml_edit::Array::new();
                for arg in args {
                    arr.push(arg);
                }
                table.insert("args", toml_edit::Item::Value(toml_edit::Value::Array(arr)));
            }
            if let Some(cwd) = stdio.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                table.insert("cwd", toml_edit::value(cwd));
            }
            if !stdio.env.is_empty() {
                let mut env_tbl = toml_edit::Table::new();
                for (k, v) in &stdio.env {
                    env_tbl.insert(k, toml_edit::value(v.clone()));
                }
                table.insert("env", toml_edit::Item::Table(env_tbl));
            }
        }
        McpTransport::Http | McpTransport::Sse => {
            let remote = server
                .remote
                .as_ref()
                .ok_or_else(|| McpError::new(400, "http / sse 传输缺少服务地址"))?;
            table.insert("url", toml_edit::value(remote.url.clone()));
            if !remote.headers.is_empty() {
                let mut headers_tbl = toml_edit::Table::new();
                for (k, v) in &remote.headers {
                    headers_tbl.insert(k, toml_edit::value(v.clone()));
                }
                table.insert("http_headers", toml_edit::Item::Table(headers_tbl));
            }
        }
    }
    for (k, v) in &server.backend_extras.codex {
        if CODEX_MANAGED_KEYS.contains(&k.as_str()) {
            continue;
        }
        if let Some(item) = json_to_toml_item(v) {
            table.insert(k, item);
        }
    }
    Ok(table)
}

fn json_to_toml_item(value: &Value) -> Option<toml_edit::Item> {
    match value {
        Value::Bool(b) => Some(toml_edit::value(*b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(toml_edit::value(i))
            } else {
                n.as_f64().map(toml_edit::value)
            }
        }
        Value::String(s) => Some(toml_edit::value(s.clone())),
        Value::Array(items) => {
            let mut arr = toml_edit::Array::new();
            for item in items {
                let toml_edit::Item::Value(v) = json_to_toml_item(item)? else {
                    return None;
                };
                arr.push(v);
            }
            Some(toml_edit::Item::Value(toml_edit::Value::Array(arr)))
        }
        Value::Object(map) => {
            let mut tbl = toml_edit::Table::new();
            for (k, v) in map {
                if let Some(child) = json_to_toml_item(v) {
                    tbl.insert(k, child);
                }
            }
            Some(toml_edit::Item::Table(tbl))
        }
        Value::Null => None,
    }
}

/* ============================================================================
   2. Claude JSON Codec（~/.claude.json 或 $CLAUDE_CONFIG_DIR/.claude.json）
   ============================================================================ */

const CLAUDE_MANAGED_KEYS: &[&str] = &["type", "command", "args", "env", "cwd", "url", "headers"];

pub(crate) fn parse_claude_json(text: &str) -> Result<BTreeMap<String, NativeServerEntry>, McpError> {
    let clean = text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return Ok(BTreeMap::new());
    }
    let document: Value = serde_json::from_str(clean)
        .map_err(|_| McpError::new(422, "Claude .claude.json 格式无效，未覆盖原文件"))?;
    let Some(obj) = document.as_object() else {
        return Err(McpError::new(422, "Claude .claude.json 必须为 JSON 对象"));
    };
    match obj.get("mcpServers") {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(Value::Object(map)) => Ok(parse_claude_servers_map(map)),
        Some(_) => Err(McpError::new(
            422,
            "Claude .claude.json 中的 mcpServers 必须为对象",
        )),
    }
}

pub(crate) fn parse_claude_servers_map(
    map: &Map<String, Value>,
) -> BTreeMap<String, NativeServerEntry> {
    let mut out = BTreeMap::new();
    for (id, value) in map {
        let Some(obj) = value.as_object() else {
            continue;
        };
        let mut extras = Map::new();
        for (k, v) in obj {
            if !CLAUDE_MANAGED_KEYS.contains(&k.as_str()) {
                extras.insert(k.clone(), v.clone());
            }
        }
        let kind = obj.get("type").and_then(Value::as_str);
        let server = if kind == Some("stdio")
            || (kind.is_none() && obj.get("command").and_then(Value::as_str).is_some())
        {
            let Some(cmd) = obj
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            McpServer {
                id: id.clone(),
                transport: McpTransport::Stdio,
                stdio: Some(StdioSpec {
                    command: cmd.to_owned(),
                    args: extract_string_vec(obj.get("args")),
                    env: extract_string_map(obj.get("env")),
                    cwd: obj
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned),
                    wsl_command: None,
                    wsl_args: None,
                }),
                remote: None,
                backend_extras: BackendExtras {
                    claude: extras,
                    ..BackendExtras::default()
                },
                updated_at: now_ms(),
            }
        } else if let Some(url) = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let transport = if kind == Some("sse") {
                McpTransport::Sse
            } else {
                McpTransport::Http
            };
            McpServer {
                id: id.clone(),
                transport,
                stdio: None,
                remote: Some(RemoteSpec {
                    url: url.to_owned(),
                    headers: extract_string_map(obj.get("headers")),
                }),
                backend_extras: BackendExtras {
                    claude: extras,
                    ..BackendExtras::default()
                },
                updated_at: now_ms(),
            }
        } else {
            continue;
        };
        out.insert(
            id.clone(),
            NativeServerEntry {
                enabled: true,
                server,
            },
        );
    }
    out
}

pub(crate) fn build_claude_entry(server: &McpServer, is_wsl: bool) -> Result<Value, McpError> {
    let mut obj = Map::new();
    match server.transport {
        McpTransport::Stdio => {
            let (command, args) = project_stdio_for_target(server, is_wsl)?;
            let stdio = server
                .stdio
                .as_ref()
                .ok_or_else(|| McpError::new(400, "stdio 传输缺少启动命令"))?;
            obj.insert("type".into(), json!("stdio"));
            obj.insert("command".into(), json!(command));
            if !args.is_empty() {
                obj.insert("args".into(), json!(args));
            }
            if let Some(cwd) = project_cwd_for_target(stdio.cwd.as_deref(), is_wsl) {
                obj.insert("cwd".into(), json!(cwd));
            }
            if !stdio.env.is_empty() {
                obj.insert("env".into(), json!(stdio.env));
            }
        }
        McpTransport::Http | McpTransport::Sse => {
            let remote = server
                .remote
                .as_ref()
                .ok_or_else(|| McpError::new(400, "http / sse 传输缺少服务地址"))?;
            obj.insert("type".into(), json!(server.transport.as_str()));
            obj.insert("url".into(), json!(remote.url));
            if !remote.headers.is_empty() {
                obj.insert("headers".into(), json!(remote.headers));
            }
        }
    }
    for (k, v) in &server.backend_extras.claude {
        if !CLAUDE_MANAGED_KEYS.contains(&k.as_str()) {
            obj.insert(k.clone(), v.clone());
        }
    }
    Ok(Value::Object(obj))
}

pub(crate) fn apply_claude_json(
    text: &str,
    id: &str,
    server: Option<&McpServer>,
    is_wsl: bool,
) -> Result<String, McpError> {
    let entry = match server {
        Some(srv) => Some(build_claude_entry(srv, is_wsl)?),
        None => None,
    };
    apply_json_mcp_servers(text, id, entry, "Claude .claude.json")
}

/* ============================================================================
   3. Antigravity JSON Codec（~/.gemini/config/mcp_config.json）
   ============================================================================ */

const ANTIGRAVITY_MANAGED_KEYS: &[&str] = &[
    "command",
    "args",
    "env",
    "cwd",
    "serverUrl",
    "url",
    "headers",
    "disabled",
    "enabled",
    "type",
];

pub(crate) fn parse_antigravity_json(
    text: &str,
) -> Result<BTreeMap<String, NativeServerEntry>, McpError> {
    let clean = text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return Ok(BTreeMap::new());
    }
    let document: Value = serde_json::from_str(clean)
        .map_err(|_| McpError::new(422, "Antigravity mcp_config.json 格式无效，未覆盖原文件"))?;
    let Some(obj) = document.as_object() else {
        return Err(McpError::new(
            422,
            "Antigravity mcp_config.json 必须为 JSON 对象",
        ));
    };
    match obj.get("mcpServers") {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(Value::Object(map)) => Ok(parse_antigravity_servers_map(map)),
        Some(_) => Err(McpError::new(
            422,
            "Antigravity mcp_config.json 中的 mcpServers 必须为对象",
        )),
    }
}

pub(crate) fn parse_antigravity_servers_map(
    map: &Map<String, Value>,
) -> BTreeMap<String, NativeServerEntry> {
    let mut out = BTreeMap::new();
    for (id, value) in map {
        let Some(obj) = value.as_object() else {
            continue;
        };
        let enabled = if let Some(disabled) = obj.get("disabled").and_then(Value::as_bool) {
            !disabled
        } else if let Some(enabled) = obj.get("enabled").and_then(Value::as_bool) {
            enabled
        } else {
            true
        };
        let mut extras = Map::new();
        for (k, v) in obj {
            if !ANTIGRAVITY_MANAGED_KEYS.contains(&k.as_str()) {
                extras.insert(k.clone(), v.clone());
            }
        }
        let server = if let Some(cmd) = obj
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            McpServer {
                id: id.clone(),
                transport: McpTransport::Stdio,
                stdio: Some(StdioSpec {
                    command: cmd.to_owned(),
                    args: extract_string_vec(obj.get("args")),
                    env: extract_string_map(obj.get("env")),
                    cwd: obj
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned),
                    wsl_command: None,
                    wsl_args: None,
                }),
                remote: None,
                backend_extras: BackendExtras {
                    antigravity: extras,
                    ..BackendExtras::default()
                },
                updated_at: now_ms(),
            }
        } else if let Some(url) = obj
            .get("serverUrl")
            .and_then(Value::as_str)
            .or_else(|| obj.get("url").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let transport = if obj.get("type").and_then(Value::as_str) == Some("sse") {
                McpTransport::Sse
            } else {
                McpTransport::Http
            };
            McpServer {
                id: id.clone(),
                transport,
                stdio: None,
                remote: Some(RemoteSpec {
                    url: url.to_owned(),
                    headers: extract_string_map(obj.get("headers")),
                }),
                backend_extras: BackendExtras {
                    antigravity: extras,
                    ..BackendExtras::default()
                },
                updated_at: now_ms(),
            }
        } else {
            continue;
        };
        out.insert(id.clone(), NativeServerEntry { enabled, server });
    }
    out
}

pub(crate) fn build_antigravity_entry(server: &McpServer, is_wsl: bool) -> Result<Value, McpError> {
    let mut obj = Map::new();
    match server.transport {
        McpTransport::Stdio => {
            let (command, args) = project_stdio_for_target(server, is_wsl)?;
            let stdio = server
                .stdio
                .as_ref()
                .ok_or_else(|| McpError::new(400, "stdio 传输缺少启动命令"))?;
            obj.insert("command".into(), json!(command));
            if !args.is_empty() {
                obj.insert("args".into(), json!(args));
            }
            if let Some(cwd) = project_cwd_for_target(stdio.cwd.as_deref(), is_wsl) {
                obj.insert("cwd".into(), json!(cwd));
            }
            if !stdio.env.is_empty() {
                obj.insert("env".into(), json!(stdio.env));
            }
        }
        McpTransport::Http | McpTransport::Sse => {
            let remote = server
                .remote
                .as_ref()
                .ok_or_else(|| McpError::new(400, "http / sse 传输缺少服务地址"))?;
            // Antigravity 原生键固定为 serverUrl，不写入无关 type 字段。
            obj.insert("serverUrl".into(), json!(remote.url));
            if !remote.headers.is_empty() {
                obj.insert("headers".into(), json!(remote.headers));
            }
        }
    }
    for (k, v) in &server.backend_extras.antigravity {
        if !ANTIGRAVITY_MANAGED_KEYS.contains(&k.as_str()) {
            obj.insert(k.clone(), v.clone());
        }
    }
    Ok(Value::Object(obj))
}

pub(crate) fn apply_antigravity_json(
    text: &str,
    id: &str,
    server: Option<&McpServer>,
    is_wsl: bool,
) -> Result<String, McpError> {
    let entry = match server {
        Some(srv) => Some(build_antigravity_entry(srv, is_wsl)?),
        None => None,
    };
    apply_json_mcp_servers(text, id, entry, "Antigravity mcp_config.json")
}

/* ============================================================================
   通用 JSON 写入与三端预览生成（所见即所写）
   ============================================================================ */

fn apply_json_mcp_servers(
    text: &str,
    id: &str,
    entry: Option<Value>,
    label: &str,
) -> Result<String, McpError> {
    let clean = text.trim_start_matches('\u{feff}');
    let mut document: Value = if clean.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(clean)
            .map_err(|_| McpError::new(422, format!("{label} 格式无效，未覆盖原文件")))?
    };
    let Some(root) = document.as_object_mut() else {
        return Err(McpError::new(422, format!("{label} 必须为 JSON 对象")));
    };
    match entry {
        Some(value) => {
            let servers = root
                .entry("mcpServers".to_owned())
                .or_insert_with(|| json!({}));
            let Some(map) = servers.as_object_mut() else {
                return Err(McpError::new(
                    422,
                    format!("{label} 中的 mcpServers 必须为对象"),
                ));
            };
            map.insert(id.to_owned(), value);
        }
        None => {
            if let Some(servers) = root.get_mut("mcpServers") {
                if let Some(map) = servers.as_object_mut() {
                    map.remove(id);
                } else if !servers.is_null() {
                    return Err(McpError::new(
                        422,
                        format!("{label} 中的 mcpServers 必须为对象"),
                    ));
                }
            }
        }
    }
    let mut rendered = serde_json::to_string_pretty(&document)
        .map_err(|_| McpError::new(500, format!("序列化 {label} 失败")))?;
    rendered.push('\n');
    Ok(preserve_text_style(text, &rendered))
}

fn preserve_text_style(original: &str, rendered: &str) -> String {
    let mut output = rendered.to_owned();
    if original.contains("\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if original.starts_with('\u{feff}') && !output.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    output
}

fn extract_string_vec(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(ToOwned::to_owned)
        .collect()
}

fn extract_string_map(value: Option<&Value>) -> BTreeMap<String, String> {
    value
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| {
            let key = k.trim();
            if key.is_empty() {
                return None;
            }
            v.as_str().map(|s| (key.to_owned(), s.to_owned()))
        })
        .collect()
}

/// 生成三端原生映射预览片段（直接复用真实写入 Codec，杜绝预览与实际落盘漂移）。
pub(crate) fn render_native_previews(server: &McpServer, is_wsl_preview: bool) -> Value {
    let codex = apply_codex_toml("", &server.id, Some(server))
        .unwrap_or_else(|e| format!("# {}", e.message));
    let claude = apply_claude_json("", &server.id, Some(server), is_wsl_preview)
        .unwrap_or_else(|e| format!("// {}", e.message));
    let antigravity = apply_antigravity_json("", &server.id, Some(server), is_wsl_preview)
        .unwrap_or_else(|e| format!("// {}", e.message));
    json!({
        "codexToml": codex.trim_end(),
        "claudeJson": claude.trim_end(),
        "antigravityJson": antigravity.trim_end(),
    })
}
