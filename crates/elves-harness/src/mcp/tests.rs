use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::driver::{
    JsonMcpCodec, apply_codex_toml, apply_json_mcp, parse_codex_toml, parse_json_mcp_servers,
    project_stdio_for_target, project_stdio_spec, render_native_previews,
};
use super::model::{
    BackendExtras, InstanceTarget, McpServer, McpTransport, NativeInstanceSnapshot, RemoteSpec,
    StdioSpec, mask_url_preview,
};
use super::reconcile::{
    build_matrix_response, entry_drifted_from_registry, preflight_mcp_target_snapshot,
};
use super::registry;
use super::transport::{resolve_targets, write_instance_entries_batch};
use crate::preferences::Environment;

fn sample_stdio(id: &str, cmd: &str, args: &[&str]) -> McpServer {
    McpServer {
        id: id.into(),
        transport: McpTransport::Stdio,
        stdio: Some(StdioSpec {
            command: cmd.into(),
            args: args.iter().map(|s| (*s).to_owned()).collect(),
            env: BTreeMap::from([("API_SECRET".into(), "super-secret-env-val".into())]),
            cwd: None,
        }),
        remote: None,
        backend_extras: BackendExtras::default(),
        updated_at: 1000,
    }
}

fn sample_http(id: &str, url: &str) -> McpServer {
    McpServer {
        id: id.into(),
        transport: McpTransport::Http,
        stdio: None,
        remote: Some(RemoteSpec {
            url: url.into(),
            headers: BTreeMap::from([("Authorization".into(), "Bearer secret-header-tok".into())]),
        }),
        backend_extras: BackendExtras::default(),
        updated_at: 1000,
    }
}

#[test]
fn codex_toml_preserves_comments_crlf_bom_and_extras() {
    let original = "\u{feff}# 顶部注释\r\n[features]\r\nhooks = true\r\n\r\n[mcp_servers.exa]\r\nurl = \"https://mcp.exa.ai/mcp\"\r\nbearer_token_env_var = \"EXA_TOKEN\"\r\nstartup_timeout_sec = 30\r\nenabled = false\r\n";
    let parsed = parse_codex_toml(original).expect("parse codex");
    assert_eq!(parsed.len(), 1);
    let exa = &parsed["exa"];
    assert!(!exa.enabled, "enabled = false 应解析为已关闭");
    assert_eq!(
        exa.server.backend_extras.codex.get("bearer_token_env_var"),
        Some(&json!("EXA_TOKEN"))
    );
    assert_eq!(
        exa.server.backend_extras.codex.get("startup_timeout_sec"),
        Some(&json!(30))
    );

    // 重新启用时应移除 enabled = false 并保留注释、BOM、CRLF 与 extras
    let reenabled = apply_codex_toml(original, "exa", Some(&exa.server)).expect("apply codex");
    assert!(reenabled.starts_with('\u{feff}'));
    assert!(reenabled.contains("\r\n"));
    assert!(reenabled.contains("# 顶部注释"));
    assert!(reenabled.contains("[features]"));
    assert!(reenabled.contains("bearer_token_env_var = \"EXA_TOKEN\""));
    assert!(reenabled.contains("startup_timeout_sec = 30"));
    assert!(!reenabled.contains("enabled = false"));

    let reparsed = parse_codex_toml(&reenabled).expect("reparse");
    assert!(reparsed["exa"].enabled);

    // 取消勾选移除条目，但保留其他段与注释
    let removed = apply_codex_toml(&reenabled, "exa", None).expect("remove codex");
    assert!(removed.contains("# 顶部注释"));
    assert!(removed.contains("[features]"));
    assert!(parse_codex_toml(&removed).unwrap().is_empty());
}

#[test]
fn claude_json_preserves_unrelated_keys_and_roundtrips() {
    let original = r#"{
  "oauthAccount": {"emailAddress": "dev@example.com"},
  "projects": {"/work/demo": {"hasTrustDialogAccepted": true}},
  "mcpServers": {
    "existing": {"type": "http", "url": "https://old.example/mcp"}
  }
}
"#;
    let srv = sample_stdio("context7", "npx", &["-y", "@upstash/context7-mcp"]);
    let updated = apply_json_mcp(
        original,
        "context7",
        Some(&srv),
        false,
        JsonMcpCodec::Claude,
    )
    .expect("add claude");
    let doc: Value = serde_json::from_str(&updated).unwrap();
    assert_eq!(doc["oauthAccount"]["emailAddress"], "dev@example.com");
    assert_eq!(
        doc["projects"]["/work/demo"]["hasTrustDialogAccepted"],
        true
    );
    assert_eq!(
        doc["mcpServers"]["existing"]["url"],
        "https://old.example/mcp"
    );
    assert_eq!(doc["mcpServers"]["context7"]["type"], "stdio");
    assert_eq!(doc["mcpServers"]["context7"]["command"], "npx");
    assert_eq!(
        doc["mcpServers"]["context7"]["env"]["API_SECRET"],
        "super-secret-env-val"
    );

    let parsed = parse_json_mcp_servers(&updated, JsonMcpCodec::Claude).unwrap();
    assert!(parsed.contains_key("existing"));
    assert!(parsed.contains_key("context7"));
    assert!(parsed["context7"].enabled);

    let removed = apply_json_mcp(&updated, "context7", None, false, JsonMcpCodec::Claude)
        .expect("remove claude");
    let doc2: Value = serde_json::from_str(&removed).unwrap();
    assert!(doc2["mcpServers"].get("context7").is_none());
    assert!(doc2["mcpServers"].get("existing").is_some());
    assert_eq!(doc2["oauthAccount"]["emailAddress"], "dev@example.com");
}

#[test]
fn antigravity_json_uses_server_url_without_type_and_preserves_timeout() {
    let original = r#"{
  "mcpServers": {
    "figma": {
      "serverUrl": "https://mcp.figma.com/mcp",
      "headers": {"X-Test": "1"},
      "timeoutSeconds": 45,
      "disabled": true
    }
  }
}
"#;
    let parsed = parse_json_mcp_servers(original, JsonMcpCodec::Antigravity).unwrap();
    assert!(!parsed["figma"].enabled);
    assert_eq!(
        parsed["figma"]
            .server
            .backend_extras
            .antigravity
            .get("timeoutSeconds"),
        Some(&json!(45))
    );

    let enabled_text = apply_json_mcp(
        original,
        "figma",
        Some(&parsed["figma"].server),
        false,
        JsonMcpCodec::Antigravity,
    )
    .unwrap();
    let doc: Value = serde_json::from_str(&enabled_text).unwrap();
    let entry = doc["mcpServers"]["figma"].as_object().unwrap();
    assert_eq!(
        entry.get("serverUrl"),
        Some(&json!("https://mcp.figma.com/mcp"))
    );
    assert!(entry.get("url").is_none(), "Antigravity 不应写入 url 键");
    assert!(entry.get("type").is_none(), "Antigravity 不应写入 type 键");
    assert!(
        entry.get("disabled").is_none(),
        "重新开启后应移除 disabled 键"
    );
    assert_eq!(entry.get("timeoutSeconds"), Some(&json!(45)));

    let reparsed = parse_json_mcp_servers(&enabled_text, JsonMcpCodec::Antigravity).unwrap();
    assert!(reparsed["figma"].enabled);
}

#[test]
fn windows_to_wsl_stdio_projection_auto_adapts_cross_platform_and_windows_commands() {
    // 1. cmd /c npx ...：Windows 保持原样，WSL 自动剥离 cmd /c 并转换参数中的盘符路径
    let wrapped = sample_stdio(
        "context7",
        "cmd",
        &["/c", "npx", "-y", "@upstash/context7-mcp"],
    );
    let (win_cmd, win_args) = project_stdio_for_target(&wrapped, false).unwrap();
    assert_eq!(win_cmd, "cmd");
    assert_eq!(win_args, vec!["/c", "npx", "-y", "@upstash/context7-mcp"]);
    let (wsl_cmd, wsl_args) = project_stdio_for_target(&wrapped, true).unwrap();
    assert_eq!(wsl_cmd, "npx");
    assert_eq!(wsl_args, vec!["-y", "@upstash/context7-mcp"]);

    // 2. Windows 盘符 .exe 路径（如 uv.exe / gitnest-mcp.exe）：WSL 自动转 /mnt/<drive>/... + WSLENV
    let mut win_exe = sample_stdio(
        "pal",
        "C:\\Users\\junes\\.local\\bin\\uv.exe",
        &[
            "run",
            "--directory",
            "E:\\code\\junes\\github\\pal-mcp-server",
            "pal-mcp-server",
        ],
    );
    win_exe
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("OPENAI_API_KEY".into(), "sk-test".into());
    win_exe.stdio.as_mut().unwrap().cwd = Some("E:\\code\\junes\\github\\pal-mcp-server".into());
    let projected_exe = project_stdio_spec(&win_exe, true).unwrap();
    assert_eq!(
        projected_exe.command,
        "/mnt/c/Users/junes/.local/bin/uv.exe"
    );
    assert_eq!(
        projected_exe.args,
        vec![
            "run",
            "--directory",
            "E:\\code\\junes\\github\\pal-mcp-server",
            "pal-mcp-server"
        ]
    );
    assert_eq!(
        projected_exe.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );
    assert_eq!(
        projected_exe.env.get("WSLENV").map(String::as_str),
        Some("API_SECRET:OPENAI_API_KEY")
    );
    assert_eq!(
        projected_exe.cwd.as_deref(),
        Some("/mnt/e/code/junes/github/pal-mcp-server")
    );
    // 落盘后反解析与漂移检测严格一致（零假漂移）
    let wsl_pal_json =
        apply_json_mcp("", "pal", Some(&win_exe), true, JsonMcpCodec::Claude).unwrap();
    let reparsed_pal = parse_json_mcp_servers(&wsl_pal_json, JsonMcpCodec::Claude).unwrap();
    assert!(!entry_drifted_from_registry(
        &win_exe,
        &reparsed_pal["pal"].server,
        "claude",
        true
    ));

    // 3. Windows .cmd / .bat（含空格与中文路径）：经 cmd.exe /d /c call 自动转发，支持参数带空格
    let win_cmd_shim = sample_stdio(
        "wechat-devtools",
        "E:\\Program Files (x86)\\Tencent\\微信web开发者工具\\wechatide.cmd",
        &["mcp", "--flag with space"],
    );
    let projected_cmd = project_stdio_spec(&win_cmd_shim, true).unwrap();
    assert_eq!(projected_cmd.command, "/mnt/c/Windows/System32/cmd.exe");
    assert_eq!(
        projected_cmd.args,
        vec![
            "/d",
            "/c",
            "call",
            "E:\\Program Files (x86)\\Tencent\\微信web开发者工具\\wechatide.cmd",
            "mcp",
            "--flag with space",
        ]
    );
    // 反向投影回 Windows 时自动解包还原为原生 .cmd 路径
    let wsl_wechat_json = apply_json_mcp(
        "",
        "wechat-devtools",
        Some(&win_cmd_shim),
        true,
        JsonMcpCodec::Antigravity,
    )
    .unwrap();
    let parsed_wsl_wechat =
        parse_json_mcp_servers(&wsl_wechat_json, JsonMcpCodec::Antigravity).unwrap();
    let restored_win =
        project_stdio_spec(&parsed_wsl_wechat["wechat-devtools"].server, false).unwrap();
    assert_eq!(
        restored_win.command,
        "E:\\Program Files (x86)\\Tencent\\微信web开发者工具\\wechatide.cmd"
    );
    assert_eq!(restored_win.args, vec!["mcp", "--flag with space"]);

    // 4. cmd /c E:\tools\my.exe 与 powershell / .ps1 自动适配
    let wrapped_exe = sample_stdio(
        "win-cmd",
        "cmd",
        &["/c", "E:\\tools\\my.exe", "--port", "9000"],
    );
    let (wsl_wrapped_exe, wsl_wrapped_args) = project_stdio_for_target(&wrapped_exe, true).unwrap();
    assert_eq!(wsl_wrapped_exe, "/mnt/e/tools/my.exe");
    assert_eq!(wsl_wrapped_args, vec!["--port", "9000"]);
    let bare_ps = sample_stdio("win-ps", "powershell", &["-File", "script.ps1"]);
    let (wsl_ps, wsl_ps_args) = project_stdio_for_target(&bare_ps, true).unwrap();
    assert_eq!(
        wsl_ps,
        "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
    );
    assert_eq!(wsl_ps_args, vec!["-File", "script.ps1"]);
    let direct_ps1 = sample_stdio("win-ps1", "E:\\scripts\\run.ps1", &["--serve"]);
    let (wsl_ps1, wsl_ps1_args) = project_stdio_for_target(&direct_ps1, true).unwrap();
    assert_eq!(
        wsl_ps1,
        "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
    );
    assert_eq!(
        wsl_ps1_args,
        vec![
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            "E:\\scripts\\run.ps1",
            "--serve"
        ]
    );

    // 6. 大写可移植命令（cmd /c NPX）投影到 WSL 应转小写避免 Linux ENOENT
    let upper_wrapped = sample_stdio("upper-npx", "cmd", &["/c", "NPX", "-y", "demo-mcp"]);
    let (wsl_upper_cmd, wsl_upper_args) = project_stdio_for_target(&upper_wrapped, true).unwrap();
    assert_eq!(wsl_upper_cmd, "npx");
    assert_eq!(wsl_upper_args, vec!["-y", "demo-mcp"]);

    // 7. Windows 盘符 cwd 在 WSL 自动转为 /mnt/<drive>/...，纯 UNC 路径省略，且不误判漂移
    let mut with_win_cwd = sample_stdio("cwd-demo", "uvx", &["mcp-server-fetch"]);
    with_win_cwd.stdio.as_mut().unwrap().cwd = Some("E:\\Projects\\mcp".into());
    let wsl_json = apply_json_mcp(
        "",
        "cwd-demo",
        Some(&with_win_cwd),
        true,
        JsonMcpCodec::Claude,
    )
    .unwrap();
    let wsl_doc: Value = serde_json::from_str(&wsl_json).unwrap();
    assert_eq!(
        wsl_doc["mcpServers"]["cwd-demo"]["cwd"],
        "/mnt/e/Projects/mcp"
    );
    let reparsed_wsl = parse_json_mcp_servers(&wsl_json, JsonMcpCodec::Claude).unwrap();
    assert!(!entry_drifted_from_registry(
        &with_win_cwd,
        &reparsed_wsl["cwd-demo"].server,
        "claude",
        true
    ));
    let mut with_unc_cwd = sample_stdio("unc-demo", "uvx", &["mcp-server-fetch"]);
    with_unc_cwd.stdio.as_mut().unwrap().cwd = Some("\\\\server\\share\\mcp".into());
    let unc_json = apply_json_mcp(
        "",
        "unc-demo",
        Some(&with_unc_cwd),
        true,
        JsonMcpCodec::Claude,
    )
    .unwrap();
    let unc_doc: Value = serde_json::from_str(&unc_json).unwrap();
    assert!(unc_doc["mcpServers"]["unc-demo"].get("cwd").is_none());

    // 8. Claude 严格区分 http vs sse 漂移，而 Codex/Antigravity 容忍远程 http/sse 差异
    let http_srv = sample_http("remote-proto", "https://demo.example/mcp");
    let mut sse_srv = http_srv.clone();
    sse_srv.transport = McpTransport::Sse;
    assert!(entry_drifted_from_registry(
        &http_srv, &sse_srv, "claude", false
    ));
    assert!(!entry_drifted_from_registry(
        &http_srv, &sse_srv, "codex", false
    ));
    assert!(!entry_drifted_from_registry(
        &http_srv,
        &sse_srv,
        "antigravity",
        false
    ));
}

#[test]
fn native_preview_matches_real_codecs() {
    let srv = sample_http("exa-search", "https://mcp.exa.ai/mcp?exaApiKey=secret123");
    let previews = render_native_previews(&srv, false);
    assert_eq!(
        previews["codexToml"].as_str().unwrap(),
        apply_codex_toml("", "exa-search", Some(&srv))
            .unwrap()
            .trim_end()
    );
    assert_eq!(
        previews["claudeJson"].as_str().unwrap(),
        apply_json_mcp("", "exa-search", Some(&srv), false, JsonMcpCodec::Claude)
            .unwrap()
            .trim_end()
    );
    assert_eq!(
        previews["antigravityJson"].as_str().unwrap(),
        apply_json_mcp(
            "",
            "exa-search",
            Some(&srv),
            false,
            JsonMcpCodec::Antigravity
        )
        .unwrap()
        .trim_end()
    );
    assert!(
        previews["antigravityJson"]
            .as_str()
            .unwrap()
            .contains("\"serverUrl\"")
    );
    assert_eq!(
        mask_url_preview("https://mcp.exa.ai/mcp?exaApiKey=secret123&mode=fast"),
        "mcp.exa.ai/mcp?exaApiKey=•••&mode=•••"
    );
}

#[test]
fn remote_matrix_view_strictly_redacts_all_secrets_and_discovery() {
    let mut doc = super::model::RegistryDocument::default();
    let srv_stdio = sample_stdio("tapd", "uvx", &["mcp-server-tapd"]);
    let srv_http = sample_http("exa", "https://mcp.exa.ai/mcp?exaApiKey=top-secret-query");
    doc.servers.insert(srv_stdio.id.clone(), srv_stdio.clone());
    doc.servers.insert(srv_http.id.clone(), srv_http.clone());

    let target = crate::extension_store::tests::local_target(
        "claude",
        "Claude",
        super::model::McpTargetMeta {
            config_path_display: "C:/Users/demo/.claude.json".into(),
            local_path: std::path::PathBuf::from("C:/Users/demo/.claude.json"),
            claude_config_dir_override: None,
        },
    );
    let mut entries = BTreeMap::new();
    entries.insert(
        "tapd".into(),
        super::model::NativeServerEntry {
            enabled: true,
            server: srv_stdio,
        },
    );
    entries.insert(
        "unmanaged-secret".into(),
        super::model::NativeServerEntry {
            enabled: true,
            server: sample_http(
                "unmanaged-secret",
                "https://priv.internal/mcp?key=never-leak",
            ),
        },
    );
    // 非法原生 ID（含空格）应被发现列表过滤，防止默认全选导入报 400
    entries.insert(
        "invalid space id".into(),
        super::model::NativeServerEntry {
            enabled: true,
            server: sample_stdio("invalid space id", "npx", &["-y", "bad"]),
        },
    );
    let snapshots = vec![NativeInstanceSnapshot {
        target,
        available: true,
        error: None,
        revision: "rev-1".into(),
        entries,
    }];

    // 本机桌面视图包含完整字段与未纳管发现项
    let desktop = build_matrix_response(&doc, "reg-1", &snapshots, true, false);
    assert_eq!(desktop["desktopManagement"], true);
    assert_eq!(desktop["remoteMasked"], false);
    assert_eq!(desktop["discovered"].as_array().unwrap().len(), 1);
    assert_eq!(
        desktop["instances"][0]["configPath"],
        "C:/Users/demo/.claude.json"
    );

    // 远程网页视图严格硬脱敏：零密钥、零命令、零路径、零 discovered
    let remote = build_matrix_response(&doc, "reg-1", &snapshots, false, false);
    assert_eq!(remote["desktopManagement"], false);
    assert_eq!(remote["remoteMasked"], true);
    assert!(remote["discovered"].as_array().unwrap().is_empty());
    let serialized = serde_json::to_string(&remote).unwrap();
    for forbidden in [
        "super-secret-env-val",
        "secret-header-tok",
        "top-secret-query",
        "never-leak",
        "mcp-server-tapd",
        "C:/Users/demo/.claude.json",
        "unmanaged-secret",
    ] {
        assert!(
            !serialized.contains(forbidden),
            "远程脱敏响应绝不能包含敏感文本: {forbidden}"
        );
    }
    let row = remote["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "tapd")
        .unwrap();
    assert_eq!(row["enabled"]["claude:local"], true);
    assert!(row.get("command").is_none());
    assert!(row.get("env").is_none());
    assert!(row.get("url").is_none());
    assert!(row.get("headers").is_none());
}

#[test]
fn resolve_targets_filters_unadapted_wsl_codex_and_orders_groups_deterministically() {
    let local_home = if cfg!(windows) {
        "C:/Users/junes"
    } else {
        "/home/local-junes"
    };
    let mut wsl_debian_exes = BTreeMap::new();
    wsl_debian_exes.insert("claude".into(), "/usr/bin/claude".into());

    let mut envs = crate::extension_store::tests::local_and_ubuntu_envs(local_home);
    envs.push(Environment {
        id: "wsl:Debian".into(),
        label: "WSL · Debian".into(),
        distribution: "Debian".into(),
        user: "dev".into(),
        home: "/home/dev".into(),
        claude_executable: "/usr/bin/claude".into(),
        executables: wsl_debian_exes,
        configured: false,
        error: None,
        codex_home: "/home/dev/.codex".into(),
        claude_home: "/home/dev/.custom-claude".into(),
    });

    let targets = resolve_targets(&envs, None);
    let summary: Vec<(String, String, bool)> = targets
        .iter()
        .map(|t| (t.backend.clone(), t.distribution.clone(), t.is_wsl))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("codex".into(), "".into(), false),
            ("claude".into(), "".into(), false),
            ("antigravity".into(), "".into(), false),
            ("claude".into(), "Debian".into(), true),
            ("claude".into(), "Ubuntu".into(), true),
            ("antigravity".into(), "Ubuntu".into(), true),
        ]
    );
    // 验证 CLAUDE_CONFIG_DIR 覆盖路径解析准确
    let debian = targets.iter().find(|t| t.distribution == "Debian").unwrap();
    assert_eq!(
        debian.claude_config_dir_override.as_deref(),
        Some("/home/dev/.custom-claude")
    );
    assert_eq!(
        debian.config_path_display,
        "/home/dev/.custom-claude/.claude.json"
    );
    let ubuntu_claude = targets
        .iter()
        .find(|t| t.distribution == "Ubuntu" && t.backend == "claude")
        .unwrap();
    assert!(ubuntu_claude.claude_config_dir_override.is_none());
    assert_eq!(
        ubuntu_claude.config_path_display,
        "/home/junes/.claude.json"
    );
}

#[test]
fn registry_read_missing_file_returns_empty_and_stable_revision() {
    let dir = tempfile::tempdir().unwrap();
    let (doc1, rev1) = registry::read(dir.path()).unwrap();
    let (doc2, rev2) = registry::read(dir.path()).unwrap();
    assert!(doc1.servers.is_empty());
    assert_eq!(doc1, doc2);
    assert_eq!(rev1, rev2);
    assert!(!rev1.is_empty());
    // 未显式写入时不应凭空创建 mcp-registry.json
    assert!(!registry::registry_path(dir.path()).exists());
}

#[test]
fn drift_noise_reduction_and_unmanaged_only_discovery_with_multi_source_selection() {
    use super::reconcile::describe_entry_diffs;

    // 1) Windows 侧 cmd /c <portable> 与裸可移植命令等价，不产生伪差异
    let bare_npx = sample_stdio(
        "sequential-thinking",
        "npx",
        &["-y", "@modelcontextprotocol/server-sequential-thinking"],
    );
    let wrapped_npx = sample_stdio(
        "sequential-thinking",
        "cmd",
        &[
            "/c",
            "npx",
            "-y",
            "@modelcontextprotocol/server-sequential-thinking",
        ],
    );
    assert!(!entry_drifted_from_registry(
        &bare_npx,
        &wrapped_npx,
        "claude",
        false
    ));
    assert!(!entry_drifted_from_registry(
        &wrapped_npx,
        &bare_npx,
        "codex",
        false
    ));

    // 2) Codex node_repl 的动态命名管道环境变量 SKY_CUA_NATIVE_PIPE_DIRECTORY 变化不判为漂移，但其他 env 变更仍会检出
    let mut node_reg = sample_stdio("node_repl", "C:\\Program Files\\node_repl.exe", &[]);
    node_reg.stdio.as_mut().unwrap().env.insert(
        "SKY_CUA_NATIVE_PIPE_DIRECTORY".into(),
        "\\\\.\\pipe\\codex-computer-use-1111".into(),
    );
    let mut node_native = node_reg.clone();
    node_native.stdio.as_mut().unwrap().env.insert(
        "SKY_CUA_NATIVE_PIPE_DIRECTORY".into(),
        "\\\\.\\pipe\\codex-computer-use-2222".into(),
    );
    assert!(!entry_drifted_from_registry(
        &node_reg,
        &node_native,
        "codex",
        false
    ));
    node_native
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("API_SECRET".into(), "changed-secret".into());
    let env_diffs = describe_entry_diffs(&node_reg, &node_native, "codex", false);
    assert_eq!(env_diffs, vec!["环境变量不同（API_SECRET）"]);

    // 3) 已纳管项即使存在跨端差异也不进入 discovered；仅记录到桌面端 instanceDiffs 且远程端严格剥离
    let mut doc = super::model::RegistryDocument::default();
    let managed_tapd = sample_stdio("mcp-server-tapd", "uvx", &["mcp-server-tapd"]);
    doc.servers
        .insert(managed_tapd.id.clone(), managed_tapd.clone());

    let mut drifted_tapd = managed_tapd.clone();
    drifted_tapd
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("API_SECRET".into(), "other-token-value".into());

    let mut new_multi_a = sample_stdio("new-shared", "uvx", &["new-shared"]);
    new_multi_a
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("API_SECRET".into(), "token-from-codex".into());
    let mut new_multi_b = sample_stdio("new-shared", "uvx", &["new-shared"]);
    new_multi_b
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("API_SECRET".into(), "token-from-claude".into());

    let new_same_win = sample_stdio("new-equiv", "cmd", &["/c", "npx", "-y", "demo-mcp"]);
    let new_same_wsl = sample_stdio("new-equiv", "npx", &["-y", "demo-mcp"]);

    let make_target = |id: &str, backend: &str, is_wsl: bool| InstanceTarget {
        id: id.into(),
        backend: backend.into(),
        name: backend.into(),
        label: id.into(),
        environment_id: if is_wsl { "wsl:u" } else { "local" }.into(),
        distribution: if is_wsl { "u" } else { "" }.into(),
        user: if is_wsl { "junes" } else { "" }.into(),
        is_wsl,
        hidden_in_sidebar: false,
        extra: super::model::McpTargetMeta {
            config_path_display: "/cfg".into(),
            local_path: std::path::PathBuf::from("/cfg"),
            claude_config_dir_override: None,
        },
    };

    let snapshots = vec![
        NativeInstanceSnapshot {
            target: make_target("codex:local", "codex", false),
            available: true,
            error: None,
            revision: "r1".into(),
            entries: BTreeMap::from([
                (
                    "mcp-server-tapd".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: managed_tapd,
                    },
                ),
                (
                    "new-shared".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: new_multi_a,
                    },
                ),
                (
                    "new-equiv".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: new_same_win,
                    },
                ),
            ]),
        },
        NativeInstanceSnapshot {
            target: make_target("claude:local", "claude", false),
            available: true,
            error: None,
            revision: "r2".into(),
            entries: BTreeMap::from([
                (
                    "mcp-server-tapd".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: drifted_tapd,
                    },
                ),
                (
                    "new-shared".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: new_multi_b,
                    },
                ),
            ]),
        },
        NativeInstanceSnapshot {
            target: make_target("claude:wsl:u:junes", "claude", true),
            available: true,
            error: None,
            revision: "r3".into(),
            entries: BTreeMap::from([(
                "new-equiv".into(),
                super::model::NativeServerEntry {
                    enabled: true,
                    server: new_same_wsl,
                },
            )]),
        },
    ];

    let desktop = build_matrix_response(&doc, "reg-1", &snapshots, true, false);
    let discovered = desktop["discovered"].as_array().unwrap();
    let discovered_ids: Vec<&str> = discovered
        .iter()
        .map(|d| d["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        discovered_ids,
        vec!["new-equiv", "new-shared"],
        "已纳管的 mcp-server-tapd 不得进入 discovered"
    );

    let equiv = discovered.iter().find(|d| d["id"] == "new-equiv").unwrap();
    assert_eq!(
        equiv["hasSourceDiff"], false,
        "Windows cmd /c npx 与 WSL npx 投影等价，不标记多源差异"
    );

    let shared = discovered.iter().find(|d| d["id"] == "new-shared").unwrap();
    assert_eq!(shared["hasSourceDiff"], true);
    assert_eq!(shared["sourceOptions"].as_array().unwrap().len(), 2);
    assert_eq!(shared["sourceOptions"][0]["variantLabel"], "凭据版本 A");
    assert_eq!(shared["sourceOptions"][1]["variantLabel"], "凭据版本 B");
    let shared_json = serde_json::to_string(shared).unwrap();
    assert!(
        !shared_json.contains("token-from-codex") && !shared_json.contains("token-from-claude"),
        "发现载荷不得泄露凭据明文"
    );

    // 桌面端 servers 行按需携带 instanceDiffs，远程端彻底剥离
    let desktop_row = desktop["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "mcp-server-tapd")
        .unwrap();
    assert_eq!(desktop_row["instanceDiffs"].as_array().unwrap().len(), 1);
    assert_eq!(
        desktop_row["instanceDiffs"][0]["instanceId"],
        "claude:local"
    );
    assert_eq!(
        desktop_row["instanceDiffs"][0]["summary"],
        json!(["环境变量不同（API_SECRET）"])
    );

    let remote = build_matrix_response(&doc, "reg-1", &snapshots, false, false);
    assert!(remote["discovered"].as_array().unwrap().is_empty());
    let remote_row = remote["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "mcp-server-tapd")
        .unwrap();
    assert!(remote_row.get("instanceDiffs").is_none());
    let remote_text = serde_json::to_string(&remote).unwrap();
    assert!(
        !remote_text.contains("other-token-value") && !remote_text.contains("token-from-codex")
    );

    // 4) 跨平台（Windows Claude sse vs WSL Antigravity http）必须检出协议差异，且等价 WSLENV/cwd 不产生假凭据版本标签
    let make_remote = |transport: McpTransport| super::model::McpServer {
        id: "remote-cross".into(),
        transport,
        stdio: None,
        remote: Some(super::model::RemoteSpec {
            url: "https://mcp.example.com/sse".into(),
            headers: BTreeMap::new(),
        }),
        backend_extras: Default::default(),
        updated_at: 0,
    };
    let win_claude_sse = make_remote(McpTransport::Sse);
    let wsl_agy_http = make_remote(McpTransport::Http);
    let mut win_exe = sample_stdio("exe-tool", "C:\\tools\\app.exe", &["--a"]);
    win_exe
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("API_KEY".into(), "same-key".into());
    win_exe.stdio.as_mut().unwrap().cwd = Some("C:\\work".into());
    let mut wsl_exe = sample_stdio("exe-tool", "/mnt/c/tools/app.exe", &["--b"]);
    wsl_exe
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("API_KEY".into(), "same-key".into());
    wsl_exe
        .stdio
        .as_mut()
        .unwrap()
        .env
        .insert("WSLENV".into(), "API_KEY".into());
    wsl_exe.stdio.as_mut().unwrap().cwd = Some("/mnt/c/work".into());

    let cross_snapshots = vec![
        NativeInstanceSnapshot {
            target: make_target("claude:local", "claude", false),
            available: true,
            error: None,
            revision: "r1".into(),
            entries: BTreeMap::from([
                (
                    "remote-cross".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: win_claude_sse,
                    },
                ),
                (
                    "exe-tool".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: win_exe,
                    },
                ),
            ]),
        },
        NativeInstanceSnapshot {
            target: make_target("antigravity:wsl:u:junes", "antigravity", true),
            available: true,
            error: None,
            revision: "r2".into(),
            entries: BTreeMap::from([
                (
                    "remote-cross".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: wsl_agy_http,
                    },
                ),
                (
                    "exe-tool".into(),
                    super::model::NativeServerEntry {
                        enabled: true,
                        server: wsl_exe,
                    },
                ),
            ]),
        },
    ];
    let cross_res = build_matrix_response(
        &super::model::RegistryDocument::default(),
        "reg-2",
        &cross_snapshots,
        true,
        false,
    );
    let cross_disc = cross_res["discovered"].as_array().unwrap();
    let remote_cross = cross_disc
        .iter()
        .find(|d| d["id"] == "remote-cross")
        .unwrap();
    assert_eq!(
        remote_cross["hasSourceDiff"], true,
        "Windows Claude sse 与 WSL Antigravity http 不可漏判协议差异"
    );
    let exe_tool = cross_disc.iter().find(|d| d["id"] == "exe-tool").unwrap();
    assert_eq!(exe_tool["hasSourceDiff"], true);
    assert_eq!(
        exe_tool["sourceOptions"][0]["variantLabel"], "",
        "等价的 WSLENV 与 /mnt 盘符工作目录不得生成假凭据版本标签"
    );
    assert_eq!(exe_tool["sourceOptions"][1]["variantLabel"], "");
}

#[test]
fn apply_json_mcp_handles_claude_and_antigravity_codecs_and_errors() {
    let srv = sample_http("exa", "https://mcp.exa.ai/mcp");
    let cases = [
        (
            "claude",
            JsonMcpCodec::Claude,
            "url",
            true,
            "Claude .claude.json",
        ),
        (
            "antigravity",
            JsonMcpCodec::Antigravity,
            "serverUrl",
            false,
            "Antigravity mcp_config.json",
        ),
    ];
    for (label, codec, url_key, has_type, err_label) in cases {
        let added = apply_json_mcp("", "exa", Some(&srv), false, codec).expect(label);
        let doc: Value = serde_json::from_str(&added).unwrap();
        assert_eq!(doc["mcpServers"]["exa"][url_key], "https://mcp.exa.ai/mcp");
        assert_eq!(doc["mcpServers"]["exa"].get("type").is_some(), has_type);

        let removed = apply_json_mcp(&added, "exa", None, false, codec).expect(label);
        let doc2: Value = serde_json::from_str(&removed).unwrap();
        assert!(doc2["mcpServers"].get("exa").is_none(), "{label}");

        let err = apply_json_mcp("{invalid", "exa", Some(&srv), false, codec).unwrap_err();
        assert_eq!(err.status_code(), 422, "{label}");
        assert!(err.message.contains(err_label), "{label}: {}", err.message);
    }
}

#[test]
fn preflight_mcp_target_snapshot_covers_offline_dedup_filter_conflict_and_wsl_stdio() {
    use std::collections::HashSet;

    let srv = sample_stdio("demo", "npx", &["-y", "demo-mcp"]);
    let bad_stdio = McpServer {
        id: "bad".into(),
        transport: McpTransport::Stdio,
        stdio: None,
        remote: None,
        backend_extras: BackendExtras::default(),
        updated_at: 1000,
    };
    let make_snap = |id: &str, available: bool, is_wsl: bool, rev: &str| NativeInstanceSnapshot {
        target: InstanceTarget {
            id: id.into(),
            name: id.into(),
            backend: "claude".into(),
            label: id.into(),
            environment_id: if is_wsl {
                "wsl:u".into()
            } else {
                "local".into()
            },
            distribution: if is_wsl { "u".into() } else { String::new() },
            user: String::new(),
            is_wsl,
            hidden_in_sidebar: false,
            extra: super::model::McpTargetMeta {
                config_path_display: "/tmp/.claude.json".into(),
                local_path: std::path::PathBuf::from("/tmp/.claude.json"),
                claude_config_dir_override: None,
            },
        },
        available,
        error: (!available).then(|| "离线原因".into()),
        revision: rev.into(),
        entries: BTreeMap::new(),
    };

    let offline_snap = make_snap("claude:wsl:u", false, true, "");
    let online_local = make_snap("claude:local", true, false, "rev-1");
    let online_wsl = make_snap("claude:wsl:u", true, true, "rev-2");
    let revs = BTreeMap::from([
        ("claude:local".into(), "rev-1".into()),
        ("claude:wsl:u".into(), "rev-expected".into()),
    ]);

    // 1. 离线跳过：不传 seen_offline 每次追加，传入 seen_offline 跨服务去重
    let mut skipped_no_dedup = Vec::new();
    assert!(
        !preflight_mcp_target_snapshot(
            &offline_snap,
            &srv,
            &revs,
            "保存",
            &mut skipped_no_dedup,
            None,
            |_| true,
        )
        .unwrap()
    );
    assert!(
        !preflight_mcp_target_snapshot(
            &offline_snap,
            &srv,
            &revs,
            "同步",
            &mut skipped_no_dedup,
            None,
            |_| true,
        )
        .unwrap()
    );
    assert_eq!(skipped_no_dedup.len(), 2);

    let mut skipped_dedup = Vec::new();
    let mut seen_offline = HashSet::new();
    for _ in 0..2 {
        assert!(
            !preflight_mcp_target_snapshot(
                &offline_snap,
                &srv,
                &revs,
                "导入",
                &mut skipped_dedup,
                Some(&mut seen_offline),
                |_| true,
            )
            .unwrap()
        );
    }
    assert_eq!(skipped_dedup.len(), 1);
    assert_eq!(skipped_dedup[0]["reason"], "离线原因");

    // 2. 条件跳过、正常通过、冲突动作词与 WSL stdio 投影失败
    let mut skipped = Vec::new();
    assert!(
        !preflight_mcp_target_snapshot(
            &online_local,
            &srv,
            &revs,
            "保存",
            &mut skipped,
            None,
            |_| false,
        )
        .unwrap()
    );
    assert!(
        preflight_mcp_target_snapshot(
            &online_local,
            &srv,
            &revs,
            "保存",
            &mut skipped,
            None,
            |_| true,
        )
        .unwrap()
    );

    for action in ["保存", "同步", "导入"] {
        let err = preflight_mcp_target_snapshot(
            &online_wsl,
            &srv,
            &revs,
            action,
            &mut skipped,
            None,
            |_| true,
        )
        .unwrap_err();
        assert_eq!(err.status_code(), 409);
        assert!(err.message.contains(action), "应包含动作词 {action}");
    }

    let empty_revs = BTreeMap::new();
    let wsl_err = preflight_mcp_target_snapshot(
        &online_wsl,
        &bad_stdio,
        &empty_revs,
        "导入",
        &mut skipped,
        None,
        |_| true,
    )
    .unwrap_err();
    assert_eq!(wsl_err.status_code(), 400);
}

#[tokio::test]
async fn write_instance_entries_batch_respects_server_option_and_lock_policy() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let cfg_path = dir.path().join("mcp_config.json");
    let initial = "{\n  \"mcpServers\": {}\n}\n";
    std::fs::write(&cfg_path, initial).unwrap();
    let rev0 = registry::compute_revision(true, initial.as_bytes());

    let controller = crate::HarnessController::new(state_dir).unwrap();
    controller.auth.set_desktop_running_for_test(true);
    let device = crate::Device {
        id: "test-mcp-batch".into(),
        name: "Test MCP Batch".into(),
        token_hash: "tok".into(),
        created_at_ms: 1,
        expires_at_ms: u64::MAX,
        last_seen_at_ms: 1,
        key_id: crate::desktop::DEVICE_KEY_ID.into(),
        public_origin: None,
        client_id_hash: String::new(),
    };
    controller
        .auth
        .set_desktop_device_for_test(Some(device.clone()))
        .await;
    let auth = controller.authorization(device, Some("mcpSettings"));

    let inst_id = format!("antigravity:test-batch-{}", uuid::Uuid::new_v4());
    let target = InstanceTarget {
        id: inst_id.clone(),
        name: "Antigravity".into(),
        backend: "antigravity".into(),
        label: "Antigravity".into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        extra: super::model::McpTargetMeta {
            config_path_display: cfg_path.display().to_string(),
            local_path: cfg_path.clone(),
            claude_config_dir_override: None,
        },
    };
    let srv = sample_http("demo", "https://mcp.example/mcp");

    // 1. lock_per_instance = false：即使外部持有单实例锁，upsert 写入也能直接完成
    let held_lock = super::mcp_store().instance_lock(&inst_id);
    let held_guard = held_lock.lock_owned().await;
    let snap0 = NativeInstanceSnapshot {
        target: target.clone(),
        available: true,
        error: None,
        revision: rev0,
        entries: BTreeMap::new(),
    };
    let res_write = write_instance_entries_batch(&[snap0], "demo", Some(&srv), false, &auth).await;
    assert_eq!(res_write.len(), 1);
    let written = res_write[0].2.as_ref().expect("upsert write ok");
    let rev1 = written.revision.clone();
    assert!(
        std::fs::read_to_string(&cfg_path)
            .unwrap()
            .contains("https://mcp.example/mcp")
    );

    // 2. lock_per_instance = true：必须等待外部单实例锁释放后才能执行写入
    let snap1 = NativeInstanceSnapshot {
        target: target.clone(),
        available: true,
        error: None,
        revision: rev1,
        entries: BTreeMap::new(),
    };
    let release_task = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        drop(held_guard);
    });
    let started = std::time::Instant::now();
    let res_locked = write_instance_entries_batch(&[snap1], "demo", None, true, &auth).await;
    let elapsed = started.elapsed();
    release_task.await.unwrap();
    assert!(
        elapsed >= std::time::Duration::from_millis(45),
        "lock_per_instance=true 应等待单实例锁释放，实际仅耗时 {elapsed:?}"
    );
    assert!(res_locked[0].2.is_ok(), "delete write ok");
    assert!(
        !std::fs::read_to_string(&cfg_path)
            .unwrap()
            .contains("https://mcp.example/mcp")
    );
}
