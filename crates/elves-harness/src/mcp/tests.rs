use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::driver::{
    apply_antigravity_json, apply_claude_json, apply_codex_toml, parse_antigravity_json,
    parse_claude_json, parse_codex_toml, project_stdio_for_target, render_native_previews,
};
use super::model::{
    BackendExtras, InstanceTarget, McpServer, McpTransport, NativeInstanceSnapshot, RemoteSpec,
    StdioSpec, mask_url_preview, requires_wsl_override,
};
use super::reconcile::{build_matrix_response, entry_drifted_from_registry};
use super::registry;
use super::transport::resolve_targets;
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
            wsl_command: None,
            wsl_args: None,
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
    let updated = apply_claude_json(original, "context7", Some(&srv), false).expect("add claude");
    let doc: Value = serde_json::from_str(&updated).unwrap();
    assert_eq!(doc["oauthAccount"]["emailAddress"], "dev@example.com");
    assert_eq!(doc["projects"]["/work/demo"]["hasTrustDialogAccepted"], true);
    assert_eq!(doc["mcpServers"]["existing"]["url"], "https://old.example/mcp");
    assert_eq!(doc["mcpServers"]["context7"]["type"], "stdio");
    assert_eq!(doc["mcpServers"]["context7"]["command"], "npx");
    assert_eq!(doc["mcpServers"]["context7"]["env"]["API_SECRET"], "super-secret-env-val");

    let parsed = parse_claude_json(&updated).unwrap();
    assert!(parsed.contains_key("existing"));
    assert!(parsed.contains_key("context7"));
    assert!(parsed["context7"].enabled);

    let removed = apply_claude_json(&updated, "context7", None, false).expect("remove claude");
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
    let parsed = parse_antigravity_json(original).unwrap();
    assert!(!parsed["figma"].enabled);
    assert_eq!(
        parsed["figma"].server.backend_extras.antigravity.get("timeoutSeconds"),
        Some(&json!(45))
    );

    let enabled_text =
        apply_antigravity_json(original, "figma", Some(&parsed["figma"].server), false).unwrap();
    let doc: Value = serde_json::from_str(&enabled_text).unwrap();
    let entry = doc["mcpServers"]["figma"].as_object().unwrap();
    assert_eq!(entry.get("serverUrl"), Some(&json!("https://mcp.figma.com/mcp")));
    assert!(entry.get("url").is_none(), "Antigravity 不应写入 url 键");
    assert!(entry.get("type").is_none(), "Antigravity 不应写入 type 键");
    assert!(entry.get("disabled").is_none(), "重新开启后应移除 disabled 键");
    assert_eq!(entry.get("timeoutSeconds"), Some(&json!(45)));

    let reparsed = parse_antigravity_json(&enabled_text).unwrap();
    assert!(reparsed["figma"].enabled);
}

#[test]
fn windows_to_wsl_stdio_projection_unwraps_cmd_and_guards_windows_paths() {
    // 1. cmd /c npx ...：Windows 保持原样，WSL 自动剥离 cmd /c
    let wrapped = sample_stdio("context7", "cmd", &["/c", "npx", "-y", "@upstash/context7-mcp"]);
    assert!(!requires_wsl_override(&wrapped));
    let (win_cmd, win_args) = project_stdio_for_target(&wrapped, false).unwrap();
    assert_eq!(win_cmd, "cmd");
    assert_eq!(win_args, vec!["/c", "npx", "-y", "@upstash/context7-mcp"]);
    let (wsl_cmd, wsl_args) = project_stdio_for_target(&wrapped, true).unwrap();
    assert_eq!(wsl_cmd, "npx");
    assert_eq!(wsl_args, vec!["-y", "@upstash/context7-mcp"]);

    // 2. Windows 盘符 exe 路径未填覆盖：阻止同步到 WSL 并返回结构化 wslCommandRequired
    let mut win_only = sample_stdio(
        "gitnest",
        "E:\\Program Files\\GitNest\\gitnest-mcp.exe",
        &["--stdio"],
    );
    assert!(requires_wsl_override(&win_only));
    let err = project_stdio_for_target(&win_only, true).unwrap_err();
    assert_eq!(err.code, 422);
    assert_eq!(err.error_code, Some("wslCommandRequired"));

    // 3. 填写 wslCommand 后：WSL 走覆盖命令，Windows 保持原路径
    win_only.stdio.as_mut().unwrap().wsl_command = Some("/usr/local/bin/gitnest-mcp".into());
    assert!(!requires_wsl_override(&win_only));
    let (wsl_cmd2, wsl_args2) = project_stdio_for_target(&win_only, true).unwrap();
    assert_eq!(wsl_cmd2, "/usr/local/bin/gitnest-mcp");
    assert_eq!(wsl_args2, vec!["--stdio"]);
    let (win_cmd2, _) = project_stdio_for_target(&win_only, false).unwrap();
    assert_eq!(win_cmd2, "E:\\Program Files\\GitNest\\gitnest-mcp.exe");

    // 4. 裸 Windows shell（cmd / powershell）与包装 Windows 专有命令不可穿透到 WSL
    let bare_cmd = sample_stdio("win-cmd", "cmd", &["/c", "E:\\tools\\my.exe"]);
    assert!(requires_wsl_override(&bare_cmd));
    assert_eq!(
        project_stdio_for_target(&bare_cmd, true).unwrap_err().error_code,
        Some("wslCommandRequired")
    );
    let bare_ps = sample_stdio("win-ps", "powershell", &["-File", "script.ps1"]);
    assert!(requires_wsl_override(&bare_ps));

    // 5. 大写可移植命令（cmd /c NPX）投影到 WSL 应转小写避免 Linux ENOENT
    let upper_wrapped = sample_stdio("upper-npx", "cmd", &["/c", "NPX", "-y", "demo-mcp"]);
    assert!(!requires_wsl_override(&upper_wrapped));
    let (wsl_upper_cmd, wsl_upper_args) = project_stdio_for_target(&upper_wrapped, true).unwrap();
    assert_eq!(wsl_upper_cmd, "npx");
    assert_eq!(wsl_upper_args, vec!["-y", "demo-mcp"]);

    // 6. Windows 盘符 cwd 在 Windows 保留、投影至 WSL 时自动省略，且不误判漂移
    let mut with_win_cwd = sample_stdio("cwd-demo", "uvx", &["mcp-server-fetch"]);
    with_win_cwd.stdio.as_mut().unwrap().cwd = Some("E:\\Projects\\mcp".into());
    let wsl_json = apply_claude_json("", "cwd-demo", Some(&with_win_cwd), true).unwrap();
    let wsl_doc: Value = serde_json::from_str(&wsl_json).unwrap();
    assert!(wsl_doc["mcpServers"]["cwd-demo"].get("cwd").is_none());
    let reparsed_wsl = parse_claude_json(&wsl_json).unwrap();
    assert!(!entry_drifted_from_registry(
        &with_win_cwd,
        &reparsed_wsl["cwd-demo"].server,
        "claude",
        true
    ));

    // 7. Claude 严格区分 http vs sse 漂移，而 Codex/Antigravity 容忍远程 http/sse 差异
    let http_srv = sample_http("remote-proto", "https://demo.example/mcp");
    let mut sse_srv = http_srv.clone();
    sse_srv.transport = McpTransport::Sse;
    assert!(entry_drifted_from_registry(&http_srv, &sse_srv, "claude", false));
    assert!(!entry_drifted_from_registry(&http_srv, &sse_srv, "codex", false));
    assert!(!entry_drifted_from_registry(&http_srv, &sse_srv, "antigravity", false));
}

#[test]
fn native_preview_matches_real_codecs() {
    let srv = sample_http("exa-search", "https://mcp.exa.ai/mcp?exaApiKey=secret123");
    let previews = render_native_previews(&srv, false);
    assert_eq!(
        previews["codexToml"].as_str().unwrap(),
        apply_codex_toml("", "exa-search", Some(&srv)).unwrap().trim_end()
    );
    assert_eq!(
        previews["claudeJson"].as_str().unwrap(),
        apply_claude_json("", "exa-search", Some(&srv), false).unwrap().trim_end()
    );
    assert_eq!(
        previews["antigravityJson"].as_str().unwrap(),
        apply_antigravity_json("", "exa-search", Some(&srv), false).unwrap().trim_end()
    );
    assert!(previews["antigravityJson"].as_str().unwrap().contains("\"serverUrl\""));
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

    let target = InstanceTarget {
        id: "claude:local".into(),
        backend: "claude".into(),
        name: "Claude".into(),
        label: "Claude".into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        config_path_display: "C:/Users/demo/.claude.json".into(),
        local_path: std::path::PathBuf::from("C:/Users/demo/.claude.json"),
        claude_config_dir_override: None,
    };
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
            server: sample_http("unmanaged-secret", "https://priv.internal/mcp?key=never-leak"),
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
    assert_eq!(desktop["instances"][0]["configPath"], "C:/Users/demo/.claude.json");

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
    let row = remote["servers"].as_array().unwrap().iter().find(|r| r["id"] == "tapd").unwrap();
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
    let mut local_exes = BTreeMap::new();
    local_exes.insert("codex".into(), format!("{local_home}/bin/codex"));
    local_exes.insert("claude".into(), format!("{local_home}/bin/claude"));
    local_exes.insert("antigravity".into(), format!("{local_home}/bin/agy"));

    let mut wsl_ubuntu_exes = BTreeMap::new();
    wsl_ubuntu_exes.insert("codex".into(), "/usr/bin/codex".into()); // 未接入 WSL Codex，必须过滤
    wsl_ubuntu_exes.insert("claude".into(), "/usr/bin/claude".into());
    wsl_ubuntu_exes.insert("antigravity".into(), "/usr/bin/agy".into());

    let mut wsl_debian_exes = BTreeMap::new();
    wsl_debian_exes.insert("claude".into(), "/usr/bin/claude".into());

    let envs = vec![
        Environment {
            id: "wsl:Ubuntu".into(),
            label: "WSL · Ubuntu".into(),
            distribution: "Ubuntu".into(),
            user: "junes".into(),
            home: "/home/junes".into(),
            claude_executable: "/usr/bin/claude".into(),
            executables: wsl_ubuntu_exes,
            configured: true,
            error: None,
            codex_home: "/home/junes/.codex".into(),
            claude_home: "/home/junes/.claude".into(),
        },
        Environment {
            id: "local".into(),
            label: "本机".into(),
            distribution: String::new(),
            user: String::new(),
            home: local_home.into(),
            claude_executable: format!("{local_home}/bin/claude"),
            executables: local_exes,
            configured: false,
            error: None,
            codex_home: format!("{local_home}/.codex"),
            claude_home: format!("{local_home}/.claude"),
        },
        Environment {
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
        },
    ];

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
    assert_eq!(debian.config_path_display, "/home/dev/.custom-claude/.claude.json");
    let ubuntu_claude = targets
        .iter()
        .find(|t| t.distribution == "Ubuntu" && t.backend == "claude")
        .unwrap();
    assert!(ubuntu_claude.claude_config_dir_override.is_none());
    assert_eq!(ubuntu_claude.config_path_display, "/home/junes/.claude.json");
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
