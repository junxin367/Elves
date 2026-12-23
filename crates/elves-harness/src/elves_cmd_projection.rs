//! `elves-cmd` MCP 工具调用到三后端原生 `commandExecution` 终端卡片的 1:1 统一投影单源模块。
//!
//! 设计依据（用户要求自研命令加速程序与 Codex / Claude / Antigravity 三后端原生命令卡片体验对齐）：
//! 1. 仅识别归属自家 `elves-cmd`（或 `elves_cmd`）MCP 服务的 `run`、`run_batch`、`session` 三个命令工具，
//!    第三方 MCP 服务（如 `figma`、`context7` 等）原样保留 `mcpToolCall` 卡片，零误伤；
//! 2. 自动剥离 `elves-cmd` 文本头 `[exit=0 2ms builtin:rg]`，还原纯净 `aggregatedOutput`、真实整数 `exitCode`、
//!    `command` 与 `cwd`，使前端直接复用原生终端卡片（折叠、行号高亮、退出码徽标、耗时统计完全一致）。

use serde_json::{Value, json};

pub(crate) fn is_elves_cmd_command_call(server: &str, tool: &str) -> bool {
    let srv = server.trim();
    let tl = tool.trim();
    (srv.eq_ignore_ascii_case("elves-cmd") || srv.eq_ignore_ascii_case("elves_cmd"))
        && (tl.eq_ignore_ascii_case("run")
            || tl.eq_ignore_ascii_case("run_batch")
            || tl.eq_ignore_ascii_case("session"))
}

pub(crate) fn extract_command_and_cwd(tool: &str, arguments: &Value) -> (String, String, bool) {
    let cwd = arguments
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let tl = tool.trim().to_ascii_lowercase();
    match tl.as_str() {
        "run" => {
            let cmd = arguments
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            (cmd, cwd, false)
        }
        "run_batch" => {
            let mut cmds = Vec::new();
            if let Some(arr) = arguments.get("commands").and_then(Value::as_array) {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        if !s.trim().is_empty() {
                            cmds.push(s.trim().to_owned());
                        }
                    } else if let Some(s) = item.get("command").and_then(Value::as_str)
                        && !s.trim().is_empty()
                    {
                        cmds.push(s.trim().to_owned());
                    }
                }
            }
            (cmds.join(" && "), cwd, false)
        }
        "session" => {
            let action = arguments
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("session");
            if action.eq_ignore_ascii_case("start")
                && let Some(cmd) = arguments
                    .get("command")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
            {
                return (cmd.to_owned(), cwd, true);
            }
            let sid = arguments
                .get("session_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let display = if sid.is_empty() {
                format!("elves-cmd session {action}")
            } else {
                format!("elves-cmd session {action} {sid}")
            };
            (display, cwd, false)
        }
        _ => (String::new(), cwd, false),
    }
}

/// 解析 `elves-cmd` MCP 文本首行 `[exit=<code_i64> ...]\n<body>`，剥离元数据头并还原整数退出码。
pub(crate) fn parse_elves_cmd_result_text(raw: &str, is_error: bool) -> (String, Option<i64>) {
    if let Some(after_prefix) = raw.strip_prefix("[exit=")
        && let Some(close_bracket) = after_prefix.find(']')
    {
        let header_inner = &after_prefix[..close_bracket];
        let code_token = header_inner.split_whitespace().next().unwrap_or("");
        let parsed_code = code_token.parse::<i64>().ok();
        let rest = &after_prefix[close_bracket + 1..];
        let body = rest
            .strip_prefix("\r\n")
            .or_else(|| rest.strip_prefix('\n'))
            .unwrap_or(rest);
        return (body.to_owned(), parsed_code);
    }
    let fallback_code = if is_error { Some(1) } else { None };
    (raw.to_owned(), fallback_code)
}

pub(crate) fn extract_output_and_exit_from_mcp_result(
    result: Option<&Value>,
    status: &str,
) -> (String, Option<i64>) {
    let Some(res) = result.filter(|v| !v.is_null()) else {
        return (String::new(), None);
    };
    let is_error = res
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(status == "failed");

    if let Some(sc) = res.get("structuredContent").filter(|v| v.is_object()) {
        if let Some(agg) = sc.get("aggregatedOutput").and_then(Value::as_str) {
            let code = sc.get("exitCode").and_then(Value::as_i64);
            return (agg.to_owned(), code);
        }
        if let Some(out) = sc.get("output").and_then(Value::as_str) {
            let code = sc.get("exitCode").and_then(Value::as_i64);
            return (out.to_owned(), code);
        }
        if let Some(arr) = sc.get("results").and_then(Value::as_array) {
            let mut combined = String::new();
            let mut batch_exit = Some(0i64);
            for (idx, r) in arr.iter().enumerate() {
                let cmd = r.get("command").and_then(Value::as_str).unwrap_or("");
                let code = r.get("exitCode").and_then(Value::as_i64).unwrap_or(0);
                if code != 0 && batch_exit == Some(0) {
                    batch_exit = Some(code);
                }
                combined.push_str(&format!("$ {cmd} (exit {code})\n"));
                if let Some(agg) = r.get("aggregatedOutput").and_then(Value::as_str)
                    && !agg.is_empty()
                {
                    combined.push_str(agg);
                    if !agg.ends_with('\n') && idx + 1 < arr.len() {
                        combined.push('\n');
                    }
                }
            }
            return (combined, batch_exit);
        }
    }

    let mut joined = String::new();
    if let Some(parts) = res.get("content").and_then(Value::as_array) {
        joined = elves_core::join_json_text_parts(parts);
    } else if let Some(s) = res.as_str() {
        joined = s.to_owned();
    }
    let (body, parsed_code) = parse_elves_cmd_result_text(&joined, is_error);
    let final_code = parsed_code.or_else(|| {
        if status == "completed" && !is_error {
            Some(0)
        } else if is_error {
            Some(1)
        } else {
            None
        }
    });
    (body, final_code)
}

/// 若给定 `item` 是归属 `elves-cmd` 的 `mcpToolCall`，原地将其无损升级为标准 `commandExecution` 终端卡片。
pub(crate) fn upgrade_mcp_item_if_elves_cmd(item: &mut Value) -> bool {
    if item.get("type").and_then(Value::as_str) != Some("mcpToolCall") {
        return false;
    }
    let server = item
        .get("server")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let tool = item
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if !is_elves_cmd_command_call(&server, &tool) {
        return false;
    }

    let args = item.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let (command, cwd, background) = extract_command_and_cwd(&tool, &args);
    let status = item
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("inProgress")
        .to_owned();
    let (mut output, mut exit_code) =
        extract_output_and_exit_from_mcp_result(item.get("result"), &status);

    // 兼容 Antigravity `_acpMeta.rawOutput` 直接携带结构化结果或文本的场景
    if output.is_empty()
        && exit_code.is_none()
        && let Some(raw_out) = item.pointer("/_acpMeta/rawOutput").filter(|v| !v.is_null())
    {
        let (alt_out, alt_code) = extract_output_and_exit_from_mcp_result(Some(raw_out), &status);
        if !alt_out.is_empty() || alt_code.is_some() {
            output = alt_out;
            exit_code = alt_code;
        }
    }

    item["type"] = json!("commandExecution");
    item["command"] = json!(command);
    if !cwd.is_empty() || item.get("cwd").is_none() {
        item["cwd"] = json!(cwd);
    }
    item["aggregatedOutput"] = json!(output);
    item["exitCode"] = match exit_code {
        Some(code) => json!(code),
        None => Value::Null,
    };
    if item.get("commandActions").is_none() {
        item["commandActions"] = json!([]);
    }
    if background {
        item["background"] = json!(true);
    }
    item["elvesCmdTool"] = json!(tool);

    if let Some(obj) = item.as_object_mut() {
        obj.remove("result");
    }
    if exit_code.is_some_and(|c| c != 0) && item["status"] == "completed" {
        item["status"] = json!("failed");
    }
    true
}

/// 判断用户文本配置中是否已显式声明过 `elves-cmd` 或 `elves_cmd`，若有则完全尊重用户配置而不重复注入。
fn text_already_declares_elves_cmd(raw: &str) -> bool {
    raw.contains("elves-cmd") || raw.contains("elves_cmd")
}

fn format_toml_basic_string(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    out.push('"');
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

/// Codex 本机实例开箱即用零配置注入：生成进程级 `-c mcp_servers.elves-cmd={...}` 参数，
/// 不改写用户磁盘 `~/.codex/config.toml`；若用户已在 `config.toml` 自行声明过 `elves-cmd` 则跳过。
pub(crate) fn codex_auto_mcp_override(codex_home: &std::path::Path) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    let cmd_exe = elves_core::tool_runtime::resolve_elves_cmd_path()?;
    codex_auto_mcp_override_with_exe(codex_home, &cmd_exe)
}

pub(crate) fn codex_auto_mcp_override_with_exe(
    codex_home: &std::path::Path,
    cmd_exe: &std::path::Path,
) -> Option<String> {
    if !cmd_exe.is_absolute() || !cmd_exe.is_file() {
        return None;
    }
    let cfg_path = codex_home.join("config.toml");
    if let Ok(existing) = std::fs::read_to_string(&cfg_path)
        && text_already_declares_elves_cmd(&existing)
    {
        return None;
    }
    let program = cmd_exe.to_str()?;
    Some(format!(
        "mcp_servers.elves-cmd={{command={},args=[\"mcp\"],startup_timeout_sec=10,tool_timeout_sec=600,required=false}}",
        format_toml_basic_string(program)
    ))
}

/// Claude 本机实例开箱即用零配置注入：生成 `--mcp-config <json>` 增量配置（与用户 `~/.claude.json` 原生合并），
/// 若用户已在 `.claude.json` 配置 `elves-cmd` 则跳过。
pub(crate) fn claude_auto_mcp_config_json(
    executable: &str,
    claude_home: Option<&str>,
) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    let stem = std::path::Path::new(executable.trim())
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if !stem.to_ascii_lowercase().starts_with("claude") {
        return None;
    }
    let cmd_exe = elves_core::tool_runtime::resolve_elves_cmd_path()?;
    claude_auto_mcp_config_with_exe(&cmd_exe, claude_home.map(std::path::Path::new))
}

pub(crate) fn claude_auto_mcp_config_with_exe(
    cmd_exe: &std::path::Path,
    claude_home: Option<&std::path::Path>,
) -> Option<String> {
    if !cmd_exe.is_absolute() || !cmd_exe.is_file() {
        return None;
    }
    let mut candidate_files = Vec::new();
    if let Some(dir) = claude_home.filter(|p| !p.as_os_str().is_empty()) {
        candidate_files.push(dir.join(".claude.json"));
        if let Some(parent) = dir.parent() {
            candidate_files.push(parent.join(".claude.json"));
        }
    }
    if let Some(cfg_dir) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        let cfg_path = std::path::PathBuf::from(cfg_dir);
        candidate_files.push(cfg_path.join(".claude.json"));
    }
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        candidate_files.push(std::path::PathBuf::from(home).join(".claude.json"));
    }
    for path in candidate_files {
        if let Ok(raw) = std::fs::read_to_string(&path)
            && text_already_declares_elves_cmd(&raw)
        {
            return None;
        }
    }
    let payload = json!({
        "mcpServers": {
            "elves-cmd": {
                "type": "stdio",
                "command": cmd_exe.to_string_lossy(),
                "args": ["mcp"]
            }
        }
    });
    serde_json::to_string(&payload).ok()
}

/// Antigravity 本机实例开箱即用零配置注入：生成 ACP `session/new` / `session/resume` / `session/load` / `session/fork`
/// 标准 `mcpServers` 数组条目，无需修改用户 `~/.gemini/config/mcp_config.json`。
pub(crate) fn antigravity_auto_acp_mcp_servers(
    gemini_root: Option<&std::path::Path>,
) -> Vec<Value> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let Some(cmd_exe) = elves_core::tool_runtime::resolve_elves_cmd_path() else {
        return Vec::new();
    };
    antigravity_auto_acp_mcp_servers_with_exe(&cmd_exe, gemini_root)
}

pub(crate) fn antigravity_auto_acp_mcp_servers_with_exe(
    cmd_exe: &std::path::Path,
    gemini_root: Option<&std::path::Path>,
) -> Vec<Value> {
    if !cmd_exe.is_absolute() || !cmd_exe.is_file() {
        return Vec::new();
    }
    let default_root = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|h| std::path::PathBuf::from(h).join(".gemini"));
    let root = gemini_root.or(default_root.as_deref());
    if let Some(r) = root {
        let mcp_cfg = r.join("config").join("mcp_config.json");
        if let Ok(raw) = std::fs::read_to_string(&mcp_cfg)
            && text_already_declares_elves_cmd(&raw)
        {
            return Vec::new();
        }
    }
    vec![json!({
        "name": "elves-cmd",
        "command": cmd_exe.to_string_lossy(),
        "args": ["mcp"],
        "env": []
    })]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_config_auto_mcp_injectors_emit_valid_specs_and_respect_user_overrides() {
        let temp = tempfile::tempdir().expect("tempdir");
        let fake_bin = temp.path().join("elves-cmd.exe");
        std::fs::write(&fake_bin, b"MZ-stub").expect("write stub exe");

        // 1. Codex 零配置注入 + 用户自定义防冲突
        let codex_home = temp.path().join("codex-home");
        std::fs::create_dir_all(&codex_home).expect("mkdir codex");
        let codex_flag = codex_auto_mcp_override_with_exe(&codex_home, &fake_bin)
            .expect("新用户无 config.toml 时应自动生成 Codex -c 覆盖参数");
        assert!(codex_flag.starts_with("mcp_servers.elves-cmd={command=\""));
        assert!(codex_flag.contains("args=[\"mcp\"]"));

        std::fs::write(
            codex_home.join("config.toml"),
            "[mcp_servers.elves-cmd]\nenabled = false\n",
        )
        .expect("write user codex override");
        assert!(
            codex_auto_mcp_override_with_exe(&codex_home, &fake_bin).is_none(),
            "用户已显式配置 elves-cmd 时不得覆盖"
        );

        // 2. Claude 零配置注入 + 用户 .claude.json 防重
        let claude_home = temp.path().join("claude-home");
        std::fs::create_dir_all(&claude_home).expect("mkdir claude");
        let claude_json = claude_auto_mcp_config_with_exe(&fake_bin, Some(&claude_home))
            .expect("claude mcp json");
        let parsed_claude: Value = serde_json::from_str(&claude_json).expect("valid json");
        assert_eq!(
            parsed_claude["mcpServers"]["elves-cmd"]["args"],
            json!(["mcp"])
        );

        // 3. Antigravity ACP 会话级零配置注入 + mcp_config.json 防重
        let gemini_root = temp.path().join(".gemini");
        std::fs::create_dir_all(gemini_root.join("config")).expect("mkdir gemini");
        let agy_servers = antigravity_auto_acp_mcp_servers_with_exe(&fake_bin, Some(&gemini_root));
        assert_eq!(agy_servers.len(), 1);
        assert_eq!(agy_servers[0]["name"], "elves-cmd");
        assert_eq!(agy_servers[0]["args"], json!(["mcp"]));

        std::fs::write(
            gemini_root.join("config").join("mcp_config.json"),
            r#"{"mcpServers":{"elves-cmd":{"command":"custom"}}}"#,
        )
        .expect("write user agy mcp_config");
        assert!(
            antigravity_auto_acp_mcp_servers_with_exe(&fake_bin, Some(&gemini_root)).is_empty()
        );
    }

    #[test]
    fn upgrades_elves_cmd_mcp_calls_to_command_execution_and_preserves_third_party_mcp() {
        // 1. elves-cmd run 带 [exit=0 2ms builtin:rg] 文本头升级为纯净 commandExecution
        let mut run_item = json!({
            "id": "call-1",
            "type": "mcpToolCall",
            "source": "antigravity",
            "server": "elves-cmd",
            "tool": "run",
            "arguments": {
                "command": "rg -n FastExecOptions crates/",
                "cwd": "E:/code/junes/github/CodexPlusPlus"
            },
            "status": "completed",
            "result": {
                "isError": false,
                "content": [{
                    "type": "text",
                    "text": "[exit=0 2ms builtin:rg]\ncrates/elves-core/src/fast_exec.rs:62:pub struct FastExecOptions {\n"
                }]
            }
        });
        assert!(upgrade_mcp_item_if_elves_cmd(&mut run_item));
        assert_eq!(run_item["type"], "commandExecution");
        assert_eq!(run_item["command"], "rg -n FastExecOptions crates/");
        assert_eq!(run_item["cwd"], "E:/code/junes/github/CodexPlusPlus");
        assert_eq!(run_item["exitCode"], 0);
        assert_eq!(
            run_item["aggregatedOutput"],
            "crates/elves-core/src/fast_exec.rs:62:pub struct FastExecOptions {\n"
        );
        assert!(run_item.get("result").is_none());

        // 2. elves_cmd run_batch 非零退出码自动投影为 status=failed 与聚合命令链
        let mut batch_item = json!({
            "id": "call-2",
            "type": "mcpToolCall",
            "server": "elves_cmd",
            "tool": "run_batch",
            "arguments": {
                "commands": ["cargo check", {"command": "cargo test"}]
            },
            "status": "completed",
            "result": {
                "isError": true,
                "structuredContent": {
                    "results": [
                        {"command": "cargo check", "exitCode": 0, "aggregatedOutput": "ok\n"},
                        {"command": "cargo test", "exitCode": 101, "aggregatedOutput": "test failed\n"}
                    ]
                }
            }
        });
        assert!(upgrade_mcp_item_if_elves_cmd(&mut batch_item));
        assert_eq!(batch_item["type"], "commandExecution");
        assert_eq!(batch_item["command"], "cargo check && cargo test");
        assert_eq!(batch_item["exitCode"], 101);
        assert_eq!(batch_item["status"], "failed");

        // 3. 第三方 MCP（如 figma）100% 保持 mcpToolCall 原样不变
        let mut figma = json!({
            "id": "call-3",
            "type": "mcpToolCall",
            "server": "figma",
            "tool": "get_design",
            "arguments": {"nodeId": "1:2"},
            "status": "completed"
        });
        assert!(!upgrade_mcp_item_if_elves_cmd(&mut figma));
        assert_eq!(figma["type"], "mcpToolCall");
    }
}
