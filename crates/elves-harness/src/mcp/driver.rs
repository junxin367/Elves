//! 三端原生 MCP 配置无损 Codec 与 Windows ↔ WSL stdio 投影（纯函数，零 I/O）。
//!
//! 架构原则：真实写入与「查看原生映射」共用本模块的同一组 Codec，保证所见即所写。
use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::model::{
    BackendExtras, McpError, McpServer, McpTransport, NativeServerEntry, RemoteSpec, StdioSpec,
    is_windows_only_command, is_windows_path, unwrap_cmd_c_inner, unwrap_windows_cmd_wrapper,
    windows_drive_path_to_wsl, wsl_mnt_path_to_windows,
};

const WSL_CMD_EXE: &str = "/mnt/c/Windows/System32/cmd.exe";
const WSL_POWERSHELL_EXE: &str = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

/// 经 Windows ↔ WSL 自动跨系统投影后的完整 stdio 落盘参数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProjectedStdio {
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: Option<String>,
}

/// 将规范 `cwd` 投影至目标环境：
/// - 投影至 WSL：Windows 盘符路径自动转为 `/mnt/<盘符>/...`，无法映射的 UNC/反斜杠路径省略；
/// - 投影至 Windows：WSL `/mnt/<盘符>/...` 自动还原为盘符路径，纯 Linux 路径省略，防止 `chdir` 报 ENOENT。
/// 真实写入与 `entry_drifted_from_registry` 共用此函数，确保预览、落盘与漂移判定完全一致。
pub(crate) fn project_cwd_for_target(cwd: Option<&str>, is_wsl: bool) -> Option<String> {
    let trimmed = cwd?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if is_wsl {
        if let Some(wsl_path) = windows_drive_path_to_wsl(trimmed) {
            return Some(wsl_path);
        }
        if is_windows_path(trimmed) {
            return None;
        }
        return Some(trimmed.to_owned());
    }
    if let Some(win_path) = wsl_mnt_path_to_windows(trimmed) {
        return Some(win_path);
    }
    if trimmed.starts_with('/') {
        return None;
    }
    Some(trimmed.to_owned())
}

fn convert_arg_win_paths_to_wsl(arg: &str) -> String {
    if let Some(wsl) = windows_drive_path_to_wsl(arg) {
        return wsl;
    }
    if let Some((flag, value)) = arg.split_once('=')
        && !flag.is_empty()
        && let Some(wsl) = windows_drive_path_to_wsl(value)
    {
        return format!("{flag}={wsl}");
    }
    arg.to_owned()
}

/// 当 WSL 通过跨系统互操作调用 Windows `.exe` / `.cmd` / `.bat` / `.ps1` 时，
/// 自动把 `env` 中的全部变量名补齐到 `WSLENV`，确保环境变量（如 API Key）真实传入宿主机 Windows 进程。
fn merge_wslenv(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    if env.is_empty() {
        return BTreeMap::new();
    }
    let mut out = env.clone();
    let existing_key = out
        .keys()
        .find(|k| k.eq_ignore_ascii_case("WSLENV"))
        .cloned();
    let mut entries: Vec<String> = existing_key
        .as_deref()
        .and_then(|k| out.get(k))
        .map(|raw| {
            raw.split(':')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut seen: std::collections::HashSet<String> = entries
        .iter()
        .map(|e| e.split('/').next().unwrap_or(e).to_ascii_lowercase())
        .collect();
    let mut added = false;
    for key in env.keys() {
        if key.eq_ignore_ascii_case("WSLENV") || key.contains(':') || key.contains('/') {
            continue;
        }
        if seen.insert(key.to_ascii_lowercase()) {
            entries.push(key.clone());
            added = true;
        }
    }
    if added {
        let target_key = existing_key.unwrap_or_else(|| "WSLENV".to_owned());
        out.insert(target_key, entries.join(":"));
    }
    out
}

fn project_windows_command_to_wsl(cmd: &str, args: &[String]) -> (String, Vec<String>) {
    let trimmed = cmd.trim();
    let lower = trimmed.to_ascii_lowercase();
    let base = trimmed
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    if lower.ends_with(".cmd") || lower.ends_with(".bat") {
        // WSL binfmt_misc 仅直接执行 PE .exe，.cmd/.bat 经 cmd.exe /d /c call 转发，
        // 使用 call 可避免路径与参数同时带空格时触发 cmd.exe 首尾引号剥离缺陷。
        let mut out_args = Vec::with_capacity(args.len() + 4);
        out_args.push("/d".to_owned());
        out_args.push("/c".to_owned());
        out_args.push("call".to_owned());
        out_args.push(trimmed.to_owned());
        out_args.extend(args.iter().cloned());
        return (WSL_CMD_EXE.to_owned(), out_args);
    }
    if lower.ends_with(".ps1") {
        let mut out_args = Vec::with_capacity(args.len() + 5);
        out_args.push("-NoProfile".to_owned());
        out_args.push("-ExecutionPolicy".to_owned());
        out_args.push("Bypass".to_owned());
        out_args.push("-File".to_owned());
        out_args.push(trimmed.to_owned());
        out_args.extend(args.iter().cloned());
        return (WSL_POWERSHELL_EXE.to_owned(), out_args);
    }
    if matches!(base.as_str(), "cmd" | "cmd.exe") {
        let resolved = windows_drive_path_to_wsl(trimmed).unwrap_or_else(|| WSL_CMD_EXE.to_owned());
        return (resolved, args.to_vec());
    }
    if matches!(base.as_str(), "powershell" | "powershell.exe") {
        let resolved =
            windows_drive_path_to_wsl(trimmed).unwrap_or_else(|| WSL_POWERSHELL_EXE.to_owned());
        return (resolved, args.to_vec());
    }
    if matches!(
        base.as_str(),
        "cscript" | "cscript.exe" | "wscript" | "wscript.exe"
    ) {
        let exe = if base.ends_with(".exe") {
            base
        } else {
            format!("{base}.exe")
        };
        let resolved = windows_drive_path_to_wsl(trimmed)
            .unwrap_or_else(|| format!("/mnt/c/Windows/System32/{exe}"));
        return (resolved, args.to_vec());
    }
    if let Some(wsl_path) = windows_drive_path_to_wsl(trimmed) {
        return (wsl_path, args.to_vec());
    }
    (trimmed.to_owned(), args.to_vec())
}

/// 将规范 `StdioSpec` 自动投影为目标环境（Windows 本机或 WSL）实际落盘的 `(command, args, env, cwd)`。
///
/// 用户要求（2026-12-07）：跨系统适配由程序自动处理，不要求用户手动填写 WSL 覆盖命令：
/// - Windows -> WSL：跨平台 `cmd /c npx/uvx/...` 剥离包装走 WSL 原生命令并转换参数盘符路径；
///   Windows `.exe` / `.cmd` / `.bat` / `.ps1` 自动通过 WSL 互操作（`/mnt/<盘符>/...` 或 `cmd.exe /d /c call`）
///   执行，并自动补齐 `WSLENV` 转发环境变量；
/// - WSL -> Windows：若命令源自 `/mnt/<盘符>/...` 或 `cmd.exe /d /c call <win>`，自动还原为原生 Windows 路径。
pub(crate) fn project_stdio_spec(
    server: &McpServer,
    is_wsl: bool,
) -> Result<ProjectedStdio, McpError> {
    let stdio = server
        .stdio
        .as_ref()
        .ok_or_else(|| McpError::new(400, "stdio 传输缺少启动命令"))?;
    let cwd = project_cwd_for_target(stdio.cwd.as_deref(), is_wsl);
    if !is_wsl {
        // WSL -> Windows 反向还原：若仓库中存的是 WSL 互操作命令，同步到 Windows 时自动还原为原生命令。
        if stdio.command.trim().eq_ignore_ascii_case(WSL_CMD_EXE)
            && let Some((inner_cmd, inner_args)) = unwrap_cmd_c_inner(&stdio.command, &stdio.args)
            && is_windows_only_command(&inner_cmd)
        {
            let mut env = stdio.env.clone();
            env.retain(|k, _| !k.eq_ignore_ascii_case("WSLENV"));
            return Ok(ProjectedStdio {
                command: inner_cmd,
                args: inner_args,
                env,
                cwd,
            });
        }
        if let Some(win_cmd) = wsl_mnt_path_to_windows(&stdio.command) {
            let mut env = stdio.env.clone();
            env.retain(|k, _| !k.eq_ignore_ascii_case("WSLENV"));
            return Ok(ProjectedStdio {
                command: win_cmd,
                args: stdio.args.clone(),
                env,
                cwd,
            });
        }
        return Ok(ProjectedStdio {
            command: stdio.command.clone(),
            args: stdio.args.clone(),
            env: stdio.env.clone(),
            cwd,
        });
    }

    // 1. `cmd /c npx ...` 等跨平台工具包装 -> 剥离包装，使用 WSL 原生工具并转换 Windows 盘符参数。
    if let Some((unwrapped_cmd, unwrapped_args)) =
        unwrap_windows_cmd_wrapper(&stdio.command, &stdio.args)
    {
        let converted_args = unwrapped_args
            .iter()
            .map(|a| convert_arg_win_paths_to_wsl(a))
            .collect();
        return Ok(ProjectedStdio {
            command: unwrapped_cmd,
            args: converted_args,
            env: stdio.env.clone(),
            cwd,
        });
    }

    // 2. `cmd /c <win.exe | win.cmd | win.bat | win.ps1> ...` -> 剥离外层冗余 cmd /c 后统一按 Windows 命令投影。
    if let Some((inner_cmd, inner_args)) = unwrap_cmd_c_inner(&stdio.command, &stdio.args)
        && is_windows_only_command(&inner_cmd)
    {
        let (command, args) = project_windows_command_to_wsl(&inner_cmd, &inner_args);
        return Ok(ProjectedStdio {
            command,
            args,
            env: merge_wslenv(&stdio.env),
            cwd,
        });
    }

    // 3. Windows 专有命令（盘符路径、.exe、.cmd、.bat、.ps1、powershell/cmd 等）-> WSL 互操作自动执行 + WSLENV。
    if is_windows_only_command(&stdio.command) {
        let (command, args) = project_windows_command_to_wsl(&stdio.command, &stdio.args);
        return Ok(ProjectedStdio {
            command,
            args,
            env: merge_wslenv(&stdio.env),
            cwd,
        });
    }

    // 4. 已经是原生可移植命令（如 npx / uvx / codegraph / /usr/local/bin/node）：保留命令，仅转换参数中的盘符路径。
    let converted_args = stdio
        .args
        .iter()
        .map(|a| convert_arg_win_paths_to_wsl(a))
        .collect();
    Ok(ProjectedStdio {
        command: stdio.command.clone(),
        args: converted_args,
        env: stdio.env.clone(),
        cwd,
    })
}

/// 兼容旧调用点：仅返回投影后的 `(command, args)`。
pub(crate) fn project_stdio_for_target(
    server: &McpServer,
    is_wsl: bool,
) -> Result<(String, Vec<String>), McpError> {
    let projected = project_stdio_spec(server, is_wsl)?;
    Ok((projected.command, projected.args))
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

pub(crate) fn parse_codex_toml(
    text: &str,
) -> Result<BTreeMap<String, NativeServerEntry>, McpError> {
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
                }),
                remote: None,
                backend_extras: BackendExtras {
                    codex: extras,
                    ..BackendExtras::default()
                },
                updated_at: elves_core::now_ms_i64(),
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
                updated_at: elves_core::now_ms_i64(),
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
            if let Some(mcp_table) = doc
                .get_mut("mcp_servers")
                .and_then(|v| v.as_table_like_mut())
            {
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
            let Some(mcp_table) = doc
                .get_mut("mcp_servers")
                .and_then(|v| v.as_table_like_mut())
            else {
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
            let projected = project_stdio_spec(server, false)?;
            table.insert("command", toml_edit::value(projected.command));
            if !projected.args.is_empty() {
                let mut arr = toml_edit::Array::new();
                for arg in projected.args {
                    arr.push(arg);
                }
                table.insert("args", toml_edit::Item::Value(toml_edit::Value::Array(arr)));
            }
            if let Some(cwd) = projected.cwd {
                table.insert("cwd", toml_edit::value(cwd));
            }
            if !projected.env.is_empty() {
                let mut env_tbl = toml_edit::Table::new();
                for (k, v) in &projected.env {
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

pub(crate) fn parse_claude_json(
    text: &str,
) -> Result<BTreeMap<String, NativeServerEntry>, McpError> {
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
                }),
                remote: None,
                backend_extras: BackendExtras {
                    claude: extras,
                    ..BackendExtras::default()
                },
                updated_at: elves_core::now_ms_i64(),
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
                updated_at: elves_core::now_ms_i64(),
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
            let projected = project_stdio_spec(server, is_wsl)?;
            obj.insert("type".into(), json!("stdio"));
            obj.insert("command".into(), json!(projected.command));
            if !projected.args.is_empty() {
                obj.insert("args".into(), json!(projected.args));
            }
            if let Some(cwd) = projected.cwd {
                obj.insert("cwd".into(), json!(cwd));
            }
            if !projected.env.is_empty() {
                obj.insert("env".into(), json!(projected.env));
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
                }),
                remote: None,
                backend_extras: BackendExtras {
                    antigravity: extras,
                    ..BackendExtras::default()
                },
                updated_at: elves_core::now_ms_i64(),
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
                updated_at: elves_core::now_ms_i64(),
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
            let projected = project_stdio_spec(server, is_wsl)?;
            obj.insert("command".into(), json!(projected.command));
            if !projected.args.is_empty() {
                obj.insert("args".into(), json!(projected.args));
            }
            if let Some(cwd) = projected.cwd {
                obj.insert("cwd".into(), json!(cwd));
            }
            if !projected.env.is_empty() {
                obj.insert("env".into(), json!(projected.env));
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
