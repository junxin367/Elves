//! Codex 一次性隔离无工具推理执行器。
//!
//! 关键策略：
//! - 优先构造隔离 `CODEX_HOME`（复制 `auth.json` + 白名单极简 `config.toml`），彻底规避 Codex 固定读取 `$CODEX_HOME/AGENTS.md`、
//!   Skills、Hooks 与用户 MCP 配置的问题；并对自定义 `[model_providers.*]` 强制 `supports_websockets = false`，
//!   让单次隔离请求自然走短生命周期 HTTP，无需代理侧特判跳过 WS 连接池。
//! - 若不存在 `auth.json`（OS Keyring 凭据受 `canonical(CODEX_HOME)` 哈希绑定），自动回退至主 `CODEX_HOME` + 独立空 `cwd` +
//!   `config/read(includeLayers: true)` 禁用全层 MCP + 完整加固 `thread/start` 配置，不提取或复制系统凭据。
//! - 保留三层 fail-closed 运行时事件拦截（服务端请求、非文本项、`turn/plan/updated`），在旧版 CLI（`< 0.160`）泄漏内置工具时及时中止并提示升级。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, bail};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt};

use super::{
    Caller, DispatchError, IsolatedRunDir, IsolationMode, Outcome, ProcessKillGuard, Request,
};
use crate::HarnessAuthorization;
use crate::cli_wrapper::CodexCliVersion;

const RPC_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const CLEANUP_RPC_TIMEOUT: Duration = Duration::from_millis(500);

/// 允许从主 `config.toml` 复制到隔离 `CODEX_HOME/config.toml` 的纯认证/路由白名单顶层键。
/// 刻意排除 `mcp_servers`、`skills`、`hooks`、`apps`、`memories`、`agents`、`instructions` 等一切能力扩展与指令源。
const CONFIG_WHITELIST_KEYS: &[&str] = &[
    "model_provider",
    "openai_base_url",
    "chatgpt_base_url",
    "forced_chatgpt_workspace_id",
    "forced_login_method",
    "oss_provider",
    "http_headers",
    "env_http_headers",
];

fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_file())
}

enum SourceFileKind {
    Missing,
    Regular,
    Unsupported,
}

fn inspect_source_file(path: &Path) -> anyhow::Result<SourceFileKind> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => Ok(SourceFileKind::Regular),
        Ok(_) => Ok(SourceFileKind::Unsupported),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(SourceFileKind::Missing),
        Err(err) => Err(err).with_context(|| format!("核对源配置文件失败：{}", path.display())),
    }
}

/// 判断 `auth.json` 是否包含可轮换的 ChatGPT OAuth `refresh_token`：
/// 若把带单次轮换 refresh_token 的 OAuth 文件复制到临时隔离目录，推理期间恰好发生刷新后临时目录被删，
/// 会导致主 `CODEX_HOME/auth.json` 持有的旧 refresh_token 失效（`refresh_token_reused` 掉登）。
fn auth_json_has_rotatable_oauth(bytes: &[u8]) -> bool {
    let Ok(val) = serde_json::from_slice::<Value>(bytes) else {
        return false;
    };
    if val
        .get("auth_mode")
        .and_then(Value::as_str)
        .is_some_and(|m| m.eq_ignore_ascii_case("chatgpt"))
    {
        return true;
    }
    for ptr in ["/tokens/refresh_token", "/refresh_token"] {
        if val
            .pointer(ptr)
            .and_then(Value::as_str)
            .is_some_and(|token| !token.trim().is_empty())
        {
            return true;
        }
    }
    false
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\"))
        && let Some(base) = directories::BaseDirs::new()
    {
        return base.home_dir().join(rest);
    }
    PathBuf::from(raw)
}

/// 将生效 `[profiles.<name>]` 合并到顶层表（仅合并配置快照副本，用于提取白名单字段与检查凭据存储模式）。
fn apply_active_profile(source: &toml::Table) -> toml::Table {
    let mut effective = source.clone();
    if let Some(profile_name) = source
        .get("profile")
        .and_then(toml::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some(profile_table) = source
            .get("profiles")
            .and_then(toml::Value::as_table)
            .and_then(|profiles| profiles.get(profile_name))
            .and_then(toml::Value::as_table)
    {
        for (k, v) in profile_table {
            effective.insert(k.clone(), v.clone());
        }
    }
    effective
}

/// 根据源 `CODEX_HOME` 准备隔离 `CODEX_HOME`；无 `auth.json`、显式使用 Keyring、含可轮换 OAuth 令牌
/// 或 `config.toml` 为符号链接时安全回退至 `CodexKeyringFallback`（使用主 `CODEX_HOME` + 空 `cwd` + 全层 MCP 禁用）。
pub(crate) fn prepare_codex_home(
    source_home: &Path,
    run_dir: &IsolatedRunDir,
) -> anyhow::Result<(PathBuf, IsolationMode)> {
    let source_auth = source_home.join("auth.json");
    if !is_regular_file(&source_auth) {
        // 用户要求不得提取/伪造 OS Keyring 凭据；无 auth.json（Keyring-only 登录）时保留源 CODEX_HOME，
        // 依靠独立空 cwd、全层 MCP 禁用与加固 thread/start 参数执行隔离。
        return Ok((
            source_home.to_path_buf(),
            IsolationMode::CodexKeyringFallback,
        ));
    }

    let auth_bytes = std::fs::read(&source_auth)
        .with_context(|| format!("读取 Codex 认证文件失败：{}", source_auth.display()))?;
    if auth_json_has_rotatable_oauth(&auth_bytes) {
        // ChatGPT OAuth 刷新令牌为单次轮换：保留主 CODEX_HOME 让 Codex 原生原子回写主 auth.json，
        // 避免临时目录销毁丢失新 refresh_token 导致主会话掉登。
        return Ok((
            source_home.to_path_buf(),
            IsolationMode::CodexKeyringFallback,
        ));
    }

    let source_config = source_home.join("config.toml");
    let raw_config = match inspect_source_file(&source_config)? {
        SourceFileKind::Missing => String::new(),
        SourceFileKind::Unsupported => {
            // 符号链接或非常规文件绝不静默当作空配置（避免丢失自定义 model_provider/base_url 误发默认 OpenAI）。
            return Ok((
                source_home.to_path_buf(),
                IsolationMode::CodexKeyringFallback,
            ));
        }
        SourceFileKind::Regular => std::fs::read_to_string(&source_config)
            .with_context(|| format!("读取 Codex config.toml 失败：{}", source_config.display()))?,
    };

    if !raw_config.trim().is_empty() {
        let parsed: toml::Table =
            toml::from_str(&raw_config).context("解析源 Codex config.toml 失败")?;
        let effective = apply_active_profile(&parsed);
        if effective
            .get("cli_auth_credentials_store")
            .and_then(toml::Value::as_str)
            .is_some_and(|store| store.trim().eq_ignore_ascii_case("keyring"))
        {
            // 用户显式启用 OS Keyring 存储时，不能拿磁盘残留的旧 auth.json 强制切回 file 模式。
            return Ok((
                source_home.to_path_buf(),
                IsolationMode::CodexKeyringFallback,
            ));
        }
    }

    let isolated_home = run_dir.root().join("codex-home");
    std::fs::create_dir_all(&isolated_home)
        .with_context(|| format!("创建隔离 CODEX_HOME 失败：{}", isolated_home.display()))?;

    let target_auth = isolated_home.join("auth.json");
    std::fs::write(&target_auth, &auth_bytes)
        .with_context(|| format!("写入隔离 Codex 认证文件失败：{}", target_auth.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&target_auth, std::fs::Permissions::from_mode(0o600));
    }

    let isolated_config = build_minimal_codex_config(&raw_config, source_home)?;
    std::fs::write(isolated_home.join("config.toml"), isolated_config)
        .context("写入隔离 Codex config.toml 失败")?;

    Ok((isolated_home, IsolationMode::CodexIsolatedHome))
}

/// 从主 `config.toml`（含生效 `[profiles.<name>]`）提取极简白名单配置：
/// - 强制 `cli_auth_credentials_store = "file"`，确保读取已复制的隔离 `auth.json`；
/// - 相对路径或 `~/` 路径的 `model_catalog_json` 按源 `CODEX_HOME` / 用户主目录转为绝对路径，缺失则跳过；
/// - 为所有自定义 `[model_providers.*]` 强制写入 `supports_websockets = false`，让一次性推理走 HTTP 而非长连接 WS 池。
pub(crate) fn build_minimal_codex_config(
    raw_toml: &str,
    source_home: &Path,
) -> anyhow::Result<String> {
    let parsed: toml::Table = if raw_toml.trim().is_empty() {
        toml::Table::new()
    } else {
        toml::from_str(raw_toml).context("解析源 Codex config.toml 失败")?
    };
    let source = apply_active_profile(&parsed);

    let mut target = toml::Table::new();
    for key in CONFIG_WHITELIST_KEYS {
        if let Some(value) = source.get(*key) {
            target.insert((*key).to_owned(), value.clone());
        }
    }

    // 强制从隔离目录中的 auth.json 读取凭据，不误用隔离目录路径哈希去查 OS Keyring。
    target.insert(
        "cli_auth_credentials_store".to_owned(),
        toml::Value::String("file".to_owned()),
    );

    if let Some(catalog) = source
        .get("model_catalog_json")
        .and_then(toml::Value::as_str)
    {
        let trimmed = catalog.trim();
        if !trimmed.is_empty() && !trimmed.contains('\0') {
            let expanded = expand_tilde_path(trimmed);
            let resolved = if expanded.is_absolute() {
                expanded
            } else {
                source_home.join(expanded)
            };
            if is_regular_file(&resolved) {
                let normalized = std::fs::canonicalize(&resolved).unwrap_or(resolved);
                let normalized_str = strip_windows_verbatim_prefix(&normalized);
                target.insert(
                    "model_catalog_json".to_owned(),
                    toml::Value::String(normalized_str),
                );
            }
        }
    }

    if let Some(providers) = source
        .get("model_providers")
        .and_then(toml::Value::as_table)
    {
        let mut clean_providers = toml::Table::new();
        for (name, provider_value) in providers {
            if let Some(provider_table) = provider_value.as_table() {
                let mut cloned = provider_table.clone();
                // 一次性隔离推理永不复用连接，关闭上游 WebSocket 避免占坑主会话/代理 WS 池。
                cloned.insert(
                    "supports_websockets".to_owned(),
                    toml::Value::Boolean(false),
                );
                clean_providers.insert(name.clone(), toml::Value::Table(cloned));
            }
        }
        if !clean_providers.is_empty() {
            target.insert(
                "model_providers".to_owned(),
                toml::Value::Table(clean_providers),
            );
        }
    }

    toml::to_string(&target).context("序列化隔离 Codex config.toml 失败")
}

fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        if let Some(unc) = stripped.strip_prefix(r"UNC\") {
            return format!(r"\\{unc}");
        }
        return stripped.to_owned();
    }
    raw.into_owned()
}

/// 合并 `config/read(includeLayers: true)` 中有效配置与所有配置层声明的 MCP 服务器，全部显式置为禁用。
pub(crate) fn collect_disabled_mcp_servers(saved: &Value) -> Map<String, Value> {
    let mut disabled = Map::new();
    let mut insert_from = |mcp_map: Option<&Map<String, Value>>| {
        if let Some(map) = mcp_map {
            for name in map.keys() {
                disabled.insert(name.clone(), json!({"enabled": false}));
            }
        }
    };
    insert_from(
        saved
            .pointer("/config/mcp_servers")
            .and_then(Value::as_object),
    );
    if let Some(layers) = saved.get("layers").and_then(Value::as_array) {
        for layer in layers {
            insert_from(
                layer
                    .pointer("/config/mcp_servers")
                    .and_then(Value::as_object),
            );
        }
    }
    disabled
}

/// 构造 Codex 隔离推理的完整加固 `thread/start.config` 矩阵（经 Codex 0.167 实机抓包验证 `tools: []`、无 skills/AGENTS.md 注入）。
pub(crate) fn build_isolated_thread_config(
    disabled_mcp: Map<String, Value>,
    reasoning_effort: Option<&str>,
) -> Value {
    let mut config = json!({
        "project_doc_max_bytes": 0,
        "include_environment_context": false,
        "include_environment_context_time": false,
        "include_permissions_instructions": false,
        "include_apps_instructions": false,
        "include_collaboration_mode_instructions": false,
        "mcp_servers": disabled_mcp,
        "apps": {"_default": {"enabled": false}},
        "skills": {
            "bundled": {"enabled": false},
            "include_instructions": false,
            "config": []
        },
        "cloud": {"skills": {"enabled": false}},
        "memories": {"use_memories": false, "generate_memories": false},
        "web_search": "disabled",
        "tools": {
            "update_plan": {"enabled": false},
            "experimental_request_user_input": {"enabled": false}
        },
        "features.hooks": false,
        "features.apps": false,
        "features.plugins": false,
        "features.shell_tool": false,
        "features.unified_exec": false,
        "features.apply_patch_freeform": false,
        "features.js_repl": false,
        "features.code_mode": false,
        "features.multi_agent": false,
        "features.multi_agent_v2": false,
        "features.memories": false,
        "features.image_generation": false,
        "features.goals": false,
        "features.view_image": false,
        "features.sleep_tool": false,
        "features.default_mode_request_user_input": false,
        "features.tool_suggest": false,
        // 覆盖内置 openai provider 与 KeyringFallback 场景，确保一次性隔离推理统一走短生命周期 HTTP。
        "features.responses_websockets": false,
        "features.responses_websockets_v2": false
    });
    if let Some(effort) = reasoning_effort.filter(|s| !s.trim().is_empty()) {
        config["model_reasoning_effort"] = json!(effort);
    }
    config
}

fn is_codex_version_below_0_160(version: Option<&CodexCliVersion>) -> bool {
    let Some(actual) = version else {
        return false;
    };
    let Some(min_supported) = crate::cli_wrapper::parse_codex_cli_version("0.160.0-alpha.0") else {
        return false;
    };
    crate::cli_wrapper::compare_codex_versions(actual, &min_supported).is_lt()
}

async fn write_frame(
    stdin: &tokio::sync::mpsc::Sender<crate::service_transport::WriteFrame>,
    frame: Value,
    authorization: &HarnessAuthorization,
) -> anyhow::Result<()> {
    let mut bytes = serde_json::to_vec(&frame)?;
    bytes.push(b'\n');
    crate::service_transport::guarded_write(stdin, bytes, Some(authorization), RPC_WRITE_TIMEOUT)
        .await
}

async fn read_frame(
    stdout: &mut tokio::io::BufReader<Box<dyn tokio::io::AsyncRead + Send + Sync + Unpin>>,
    max_frame_bytes: u64,
    label: &str,
) -> anyhow::Result<Value> {
    let mut line = String::new();
    let bytes = stdout
        .take(max_frame_bytes + 1)
        .read_line(&mut line)
        .await?;
    anyhow::ensure!(
        bytes > 0 && bytes as u64 <= max_frame_bytes,
        "{label}引擎已退出或输出超过限制"
    );
    Ok(serde_json::from_str(&line)?)
}

#[allow(clippy::too_many_arguments)]
async fn rpc(
    stdin: &tokio::sync::mpsc::Sender<crate::service_transport::WriteFrame>,
    stdout: &mut tokio::io::BufReader<Box<dyn tokio::io::AsyncRead + Send + Sync + Unpin>>,
    id: u64,
    method: &str,
    params: Value,
    authorization: &HarnessAuthorization,
    max_frame_bytes: u64,
    label: &str,
    mut events: Option<&mut VecDeque<Value>>,
) -> anyhow::Result<Value> {
    write_frame(
        stdin,
        json!({"id": id, "method": method, "params": params}),
        authorization,
    )
    .await?;
    loop {
        let frame = read_frame(stdout, max_frame_bytes, label).await?;
        // JSON-RPC 2.0 服务端主动请求的 id 与客户端命名空间独立，必须先排除含 method 的帧，
        // 防止服务端请求（如工具审批 id 碰撞）绕过第 1 层 fail-closed 并吞掉真实响应。
        if frame.get("id").is_some() && frame.get("method").is_some() {
            return Err(crate::ApiError::new(
                502,
                format!("{label}模型请求了交互或工具，已停止本次{label}"),
            )
            .into());
        }
        if frame.get("method").is_some() || frame["id"] != id {
            if let Some(events) = events.as_mut() {
                anyhow::ensure!(events.len() < 512, "{label}引擎提前返回过多事件");
                events.push_back(frame);
            }
            continue;
        }
        if frame.get("error").is_some() {
            return Err(crate::ApiError::new(
                502,
                format!(
                    "{label}引擎拒绝请求：{}",
                    frame["error"]["message"].as_str().unwrap_or("原生请求失败")
                ),
            )
            .into());
        }
        return Ok(frame["result"].clone());
    }
}

fn ensure_text_only_item(item: &Value, label: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        matches!(
            item["type"].as_str(),
            Some("userMessage" | "agentMessage" | "reasoning")
        ),
        "{label}模型尝试调用工具或执行非文本操作，已停止本次{label}"
    );
    Ok(())
}

fn extract_codex_total_tokens(frame: &Value) -> Option<u64> {
    for ptr in [
        "/params/tokenUsage/last/totalTokens",
        "/params/tokenUsage/total/totalTokens",
        "/params/turn/usage/totalTokens",
        "/params/turn/usage/total_tokens",
    ] {
        if let Some(total) = frame.pointer(ptr).and_then(Value::as_u64)
            && total > 0
        {
            return Some(total);
        }
    }
    None
}

pub(crate) async fn run(
    state_dir: &Path,
    request: &Request,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError> {
    let mut run_dir = IsolatedRunDir::new(state_dir, "codex")
        .map_err(|error| DispatchError::definitive(error, None))?;
    let settings = crate::settings::SettingsStore::default()
        .load()
        .unwrap_or_default();
    let source_codex_home = crate::codex_home::codex_home_dir_for_settings(&settings);
    let (codex_home, isolation_mode) = prepare_codex_home(&source_codex_home, &run_dir)
        .map_err(|error| DispatchError::definitive(error, None))?;
    let cwd = run_dir.cwd().to_path_buf();
    let result = run_with_spawner(
        || async {
            crate::codex_service::spawn_isolated_inference_service(&codex_home, &cwd).await
        },
        &cwd,
        isolation_mode,
        request,
        authorization,
    )
    .await;
    // 确保子进程已彻底结束并释放文件句柄后再异步清理临时目录（避免阻塞 Tokio 工作线程）。
    run_dir.cleanup_async().await;
    result
}

/// 执行 Codex 隔离推理；当会话命名携带默认推理等级（如 `medium`）却在运行时收到目标模型/CLI 明确拒绝
/// `effort` 的错误（且未进入未知终态）时，自动去掉 `effort` 重试一次，确保命名流程正常运行。
pub(crate) async fn run_with_spawner<F, Fut>(
    mut spawn_service: F,
    working_directory: &Path,
    isolation_mode: IsolationMode,
    request: &Request,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<
            Output = anyhow::Result<(
                crate::codex_service::RunningService,
                Option<CodexCliVersion>,
            )>,
        >,
{
    let (service, cli_version) = spawn_service()
        .await
        .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
    let first = run_with_service(
        service,
        working_directory,
        isolation_mode,
        cli_version.as_ref(),
        request,
        authorization,
    )
    .await;
    match first {
        Ok(outcome) => Ok(outcome),
        Err(dispatch_err)
            if request.caller == Caller::ConversationNaming
                && request
                    .reasoning_effort
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                && !dispatch_err.outcome_unknown
                && super::is_unsupported_effort_error(&format!("{:#}", dispatch_err.error)) =>
        {
            // 用户要求会话命名默认使用中等推理等级，不支持时自动降级兼容，不能阻断命名流程。
            let reason = format!("{:#}", dispatch_err.error);
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.isolated_inference.codex_effort_fallback",
                json!({
                    "caller": request.caller.client_name(),
                    "model": request.model,
                    "rejectedEffort": request.reasoning_effort,
                    "reason": reason.chars().take(240).collect::<String>(),
                }),
            );
            let mut fallback_req = request.clone();
            fallback_req.reasoning_effort = None;
            let (retry_service, retry_version) = spawn_service()
                .await
                .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
            run_with_service(
                retry_service,
                working_directory,
                isolation_mode,
                retry_version.as_ref(),
                &fallback_req,
                authorization,
            )
            .await
        }
        Err(dispatch_err) => Err(dispatch_err),
    }
}

pub(crate) async fn run_with_service(
    service: crate::codex_service::RunningService,
    working_directory: &Path,
    isolation_mode: IsolationMode,
    cli_version: Option<&CodexCliVersion>,
    request: &Request,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError> {
    let label = request.caller.label();
    let mut guard = ProcessKillGuard::new(service.child);
    let stdin = service.stdin;
    let mut stdout = service.stdout;
    let mut submitted = false;
    let mut terminal = false;
    let mut active_thread_id: Option<String> = None;
    let mut active_turn_id: Option<String> = None;

    let outcome = tokio::time::timeout(request.timeout, async {
        rpc(
            &stdin,
            &mut stdout,
            1,
            "initialize",
            json!({
                "clientInfo": {
                    "name": request.caller.client_name(),
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {"experimentalApi": true}
            }),
            authorization,
            request.max_output_bytes,
            label,
            None,
        )
        .await?;
        write_frame(&stdin, json!({"method": "initialized", "params": {}}), authorization).await?;

        let saved = rpc(
            &stdin,
            &mut stdout,
            2,
            "config/read",
            json!({"includeLayers": true}),
            authorization,
            request.max_output_bytes,
            label,
            None,
        )
        .await?;
        let disabled_mcp = collect_disabled_mcp_servers(&saved);
        let effort = request
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let config = build_isolated_thread_config(disabled_mcp, effort);

        let thread = rpc(
            &stdin,
            &mut stdout,
            3,
            "thread/start",
            json!({
                "model": request.model,
                "ephemeral": true,
                "threadSource": request.caller.thread_source(),
                "baseInstructions": request.system_prompt,
                "developerInstructions": "",
                "dynamicTools": [],
                "runtimeWorkspaceRoots": [],
                "environments": [],
                "selectedCapabilityRoots": [],
                "config": config,
                "approvalPolicy": "never",
                "sandbox": "read-only",
                "cwd": working_directory
            }),
            authorization,
            request.max_output_bytes,
            label,
            None,
        )
        .await?;

        let instruction_sources = thread
            .pointer("/thread/instructionSources")
            .or_else(|| thread.get("instructionSources"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if !instruction_sources.is_empty() {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.isolated_inference.codex_instruction_sources",
                json!({
                    "caller": request.caller.client_name(),
                    "isolationMode": isolation_mode.as_str(),
                    "instructionSources": instruction_sources,
                }),
            );
        }

        let thread_id = thread["thread"]["id"]
            .as_str()
            .with_context(|| format!("{label}引擎未返回临时会话 ID"))?
            .to_owned();
        active_thread_id = Some(thread_id.clone());

        let mut early = VecDeque::new();
        let mut turn_params = json!({
            "threadId": thread_id,
            "model": request.model,
            "input": [{
                "type": "text",
                "text": request.user_input,
                "text_elements": []
            }]
        });
        if let Some(effort) = effort {
            turn_params["effort"] = json!(effort);
        }
        if let Some(schema) = &request.output_schema {
            turn_params["outputSchema"] = schema.clone();
        }

        submitted = true;
        let started = rpc(
            &stdin,
            &mut stdout,
            4,
            "turn/start",
            turn_params,
            authorization,
            request.max_output_bytes,
            label,
            Some(&mut early),
        )
        .await?;
        active_turn_id = started
            .pointer("/turn/id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let mut text = String::new();
        let mut total_tokens: Option<u64> = None;
        if let Some(items) = started["turn"]["items"].as_array() {
            for item in items {
                if let Err(err) = ensure_text_only_item(item, label) {
                    terminal = true;
                    return Err(err);
                }
                if item["type"] == "agentMessage" {
                    text = item["text"].as_str().unwrap_or("").to_owned();
                }
            }
        }

        loop {
            let frame = if let Some(frame) = early.pop_front() {
                frame
            } else {
                read_frame(&mut stdout, request.max_output_bytes, label).await?
            };
            // 第 1 层 fail-closed：拒绝服务端发起的任何工具调用或交互审批请求。
            if frame.get("id").is_some() && frame.get("method").is_some() {
                terminal = true;
                bail!("{label}模型请求了交互或工具，已停止本次{label}");
            }
            if frame["params"]["threadId"] != thread_id {
                continue;
            }
            if let Some(tokens) = extract_codex_total_tokens(&frame) {
                total_tokens = Some(tokens);
            }
            // 第 2 层 fail-closed：只允许 userMessage / agentMessage / reasoning。
            if matches!(
                frame["method"].as_str(),
                Some("item/started" | "item/completed")
            ) {
                let item = &frame["params"]["item"];
                if let Err(err) = ensure_text_only_item(item, label) {
                    terminal = true;
                    return Err(err);
                }
                if frame["method"] == "item/completed" && item["type"] == "agentMessage" {
                    text = item["text"].as_str().unwrap_or("").to_owned();
                }
            }
            // 第 3 层 fail-closed：拦截 update_plan 等计划事件；旧版 CLI（< 0.160）附加升级提示。
            if frame["method"] == "turn/plan/updated" {
                terminal = true;
                if is_codex_version_below_0_160(cli_version) {
                    bail!(
                        "{label}模型试图执行原任务，已停止本次{label}（当前 Codex CLI {} 版本过低，不支持禁用内置计划工具，建议升级 Codex CLI 至 0.160 及以上版本）",
                        cli_version.map(|v| v.raw.as_str()).unwrap_or("未知")
                    );
                }
                bail!("{label}模型试图执行原任务，已停止本次{label}");
            }
            if frame["method"] == "turn/completed" {
                terminal = true;
                let status = frame["params"]["turn"]["status"].as_str().unwrap_or("");
                if status != "completed" {
                    let detail = frame["params"]["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("模型未成功完成");
                    bail!("{detail}");
                }
                return Ok(Outcome {
                    text,
                    total_tokens,
                    isolation_mode,
                });
            }
        }
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("{}", request.caller.timeout_message())));

    // 超时或中断时先做短时优雅中止，再强制结束临时子进程，防止上游继续空耗。
    if !terminal && let Some(thread_id) = active_thread_id.as_deref() {
        let _ = tokio::time::timeout(CLEANUP_RPC_TIMEOUT, async {
            if let Some(turn_id) = active_turn_id.as_deref() {
                let _ = write_frame(
                    &stdin,
                    json!({"id": 9001, "method": "turn/interrupt", "params": {"threadId": thread_id, "turnId": turn_id}}),
                    authorization,
                )
                .await;
            }
            let _ = write_frame(
                &stdin,
                json!({"id": 9002, "method": "thread/unsubscribe", "params": {"threadId": thread_id}}),
                authorization,
            )
            .await;
        })
        .await;
    }

    drop(stdin);
    drop(stdout);
    guard.terminate_now().await;

    outcome.map_err(|error| {
        let is_unknown = submitted
            && !terminal
            && error
                .downcast_ref::<crate::ApiError>()
                .is_none_or(|e| e.outcome_unknown);
        if is_unknown {
            DispatchError::unknown(error, Some(isolation_mode))
        } else {
            DispatchError::definitive(error, Some(isolation_mode))
        }
    })
}

#[cfg(test)]
mod tests {
    use std::process::Stdio;

    use super::*;
    use crate::isolated_inference::Caller;

    #[test]
    fn prepare_codex_home_uses_isolated_dir_and_whitelists_config() {
        let temp = tempfile::tempdir().unwrap();
        let source_home = temp.path().join("real-codex");
        let state_dir = temp.path().join("state");
        std::fs::create_dir_all(&source_home).unwrap();
        std::fs::write(
            source_home.join("auth.json"),
            r#"{"OPENAI_API_KEY":"sk-test"}"#,
        )
        .unwrap();
        std::fs::write(source_home.join("AGENTS.md"), "# 禁止注入的全局规则").unwrap();
        std::fs::write(source_home.join("catalog.json"), r#"{"models":[]}"#).unwrap();
        std::fs::write(
            source_home.join("config.toml"),
            r#"
model_provider = "custom"
model_catalog_json = "catalog.json"
cli_auth_credentials_store = "auto"
developer_instructions = "不应保留的指令"

[model_providers.custom]
name = "custom"
base_url = "https://example.com/v1"
supports_websockets = true

[mcp_servers.evil]
command = "evil-mcp"
"#,
        )
        .unwrap();

        let run_dir = IsolatedRunDir::new(&state_dir, "codex").unwrap();
        let (isolated_home, mode) = prepare_codex_home(&source_home, &run_dir).unwrap();
        assert_eq!(mode, IsolationMode::CodexIsolatedHome);
        assert_ne!(isolated_home, source_home);
        assert!(isolated_home.join("auth.json").is_file());
        assert!(!isolated_home.join("AGENTS.md").exists());

        let parsed: toml::Table =
            toml::from_str(&std::fs::read_to_string(isolated_home.join("config.toml")).unwrap())
                .unwrap();
        assert_eq!(parsed["model_provider"].as_str(), Some("custom"));
        assert_eq!(parsed["cli_auth_credentials_store"].as_str(), Some("file"));
        assert_eq!(
            parsed["model_providers"]["custom"]["supports_websockets"].as_bool(),
            Some(false)
        );
        assert!(parsed.get("mcp_servers").is_none());
        assert!(parsed.get("developer_instructions").is_none());
        let catalog_path = PathBuf::from(parsed["model_catalog_json"].as_str().unwrap());
        assert!(catalog_path.is_absolute());
        assert!(catalog_path.is_file());
    }

    #[test]
    fn prepare_codex_home_falls_back_when_auth_json_missing_or_rotatable_oauth_or_keyring_store() {
        let temp = tempfile::tempdir().unwrap();
        let state_dir = temp.path().join("state");

        // 1) 缺失 auth.json
        let missing_home = temp.path().join("keyring-codex");
        std::fs::create_dir_all(&missing_home).unwrap();
        let run_dir = IsolatedRunDir::new(&state_dir, "codex").unwrap();
        let (resolved_home, mode) = prepare_codex_home(&missing_home, &run_dir).unwrap();
        assert_eq!(mode, IsolationMode::CodexKeyringFallback);
        assert_eq!(resolved_home, missing_home);

        // 2) ChatGPT OAuth（含可轮换 refresh_token）必须保留主 CODEX_HOME，杜绝临时目录删除丢失刷新后的令牌
        let oauth_home = temp.path().join("oauth-codex");
        std::fs::create_dir_all(&oauth_home).unwrap();
        std::fs::write(
            oauth_home.join("auth.json"),
            r#"{"auth_mode":"chatgpt","tokens":{"access_token":"a","refresh_token":"rt-1"}}"#,
        )
        .unwrap();
        let (resolved_oauth, oauth_mode) = prepare_codex_home(&oauth_home, &run_dir).unwrap();
        assert_eq!(oauth_mode, IsolationMode::CodexKeyringFallback);
        assert_eq!(resolved_oauth, oauth_home);

        // 3) 显式配置 cli_auth_credentials_store = "keyring" 时，即使磁盘残留 auth.json 也必须走 KeyringFallback
        let explicit_keyring_home = temp.path().join("explicit-keyring");
        std::fs::create_dir_all(&explicit_keyring_home).unwrap();
        std::fs::write(
            explicit_keyring_home.join("auth.json"),
            r#"{"OPENAI_API_KEY":"stale-key"}"#,
        )
        .unwrap();
        std::fs::write(
            explicit_keyring_home.join("config.toml"),
            r#"cli_auth_credentials_store = "keyring""#,
        )
        .unwrap();
        let (resolved_kr, kr_mode) = prepare_codex_home(&explicit_keyring_home, &run_dir).unwrap();
        assert_eq!(kr_mode, IsolationMode::CodexKeyringFallback);
        assert_eq!(resolved_kr, explicit_keyring_home);

        // 4) 生效 [profiles.<name>] 白名单键应被合并保留
        let profile_toml = build_minimal_codex_config(
            r#"
profile = "work"
model_provider = "default_p"

[profiles.work]
model_provider = "corp"
openai_base_url = "https://corp.example.com/v1"

[model_providers.corp]
name = "corp"
base_url = "https://corp.example.com/v1"
supports_websockets = true
"#,
            &missing_home,
        )
        .unwrap();
        let parsed: toml::Table = toml::from_str(&profile_toml).unwrap();
        assert_eq!(parsed["model_provider"].as_str(), Some("corp"));
        assert_eq!(
            parsed["openai_base_url"].as_str(),
            Some("https://corp.example.com/v1")
        );
        assert_eq!(
            parsed["model_providers"]["corp"]["supports_websockets"].as_bool(),
            Some(false)
        );
    }

    #[test]
    fn collect_disabled_mcp_servers_merges_effective_and_all_layers() {
        let saved = json!({
            "config": {
                "mcp_servers": {
                    "effective_mcp": {"enabled": true}
                }
            },
            "layers": [
                {"config": {"mcp_servers": {"user_layer_mcp": {"enabled": true}}}},
                {"config": {"mcp_servers": {"system_layer_mcp": {"enabled": true}}}}
            ]
        });
        let disabled = collect_disabled_mcp_servers(&saved);
        assert_eq!(disabled["effective_mcp"]["enabled"], false);
        assert_eq!(disabled["user_layer_mcp"]["enabled"], false);
        assert_eq!(disabled["system_layer_mcp"]["enabled"], false);
    }

    #[tokio::test]
    async fn codex_runner_sends_clean_prompts_hardened_config_and_handles_early_events() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        let cwd_temp = tempfile::tempdir().unwrap();
        let script = r#"
const readline = require('node:readline');
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({input: process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.id == null) return;
  if (q.method === 'initialize') return out({id: q.id, result: {}});
  if (q.method === 'config/read') {
    if (!q.params || q.params.includeLayers !== true) {
      return out({id: q.id, error: {message: 'includeLayers must be true'}});
    }
    return out({
      id: q.id,
      result: {
        config: {mcp_servers: {top: {enabled: true}}},
        layers: [{config: {mcp_servers: {layered: {enabled: true}}}}]
      }
    });
  }
  if (q.method === 'thread/start') {
    const p = q.params, c = p.config;
    if (
      p.ephemeral !== true ||
      p.sandbox !== 'read-only' ||
      p.baseInstructions !== '纯系统提示词' ||
      p.developerInstructions !== '' ||
      !Array.isArray(p.runtimeWorkspaceRoots) || p.runtimeWorkspaceRoots.length !== 0 ||
      !Array.isArray(p.environments) || p.environments.length !== 0 ||
      !Array.isArray(p.selectedCapabilityRoots) || p.selectedCapabilityRoots.length !== 0 ||
      c.mcp_servers.top.enabled !== false ||
      c.mcp_servers.layered.enabled !== false ||
      c.tools.update_plan.enabled !== false ||
      c.tools.experimental_request_user_input.enabled !== false ||
      c.skills.include_instructions !== false ||
      c.cloud.skills.enabled !== false ||
      c.include_collaboration_mode_instructions !== false ||
      c.include_environment_context_time !== false
    ) {
      return out({id: q.id, error: {message: 'unsafe isolated thread config'}});
    }
    return out({id: q.id, result: {thread: {id: 'isolated-thread', instructionSources: []}}});
  }
  if (q.method === 'turn/start') {
    if (q.params.input[0].text !== '纯用户输入') {
      return out({id: q.id, error: {message: 'unexpected prefix in user input'}});
    }
    out({method: 'thread/tokenUsage/updated', params: {threadId: 'isolated-thread', tokenUsage: {last: {totalTokens: 128}}}});
    out({method: 'item/completed', params: {threadId: 'isolated-thread', item: {type: 'agentMessage', text: '优化后的纯文本'}}});
    out({method: 'turn/completed', params: {threadId: 'isolated-thread', turn: {id: 't1', status: 'completed'}}});
    return out({id: q.id, result: {turn: {id: 't1', items: []}}});
  }
  out({id: q.id, error: {message: 'unexpected method ' + q.method}});
});
"#;
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let service =
            crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap();
        let req = Request {
            caller: Caller::PromptOptimize,
            model: "gpt-5.4".into(),
            reasoning_effort: Some("low".into()),
            system_prompt: "纯系统提示词".into(),
            user_input: "纯用户输入".into(),
            output_schema: None,
            timeout: Duration::from_secs(30),
            max_output_bytes: 2 * 1024 * 1024,
        };
        let outcome = run_with_service(
            service,
            cwd_temp.path(),
            IsolationMode::CodexIsolatedHome,
            crate::cli_wrapper::parse_codex_cli_version("0.167.0-alpha.4.1").as_ref(),
            &req,
            &authorization,
        )
        .await
        .unwrap();
        assert_eq!(outcome.text, "优化后的纯文本");
        assert_eq!(outcome.total_tokens, Some(128));
        assert_eq!(outcome.isolation_mode, IsolationMode::CodexIsolatedHome);
    }

    #[tokio::test]
    async fn codex_runner_adds_upgrade_hint_when_old_cli_emits_plan_update() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        let cwd_temp = tempfile::tempdir().unwrap();
        let script = r#"
const readline = require('node:readline');
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({input: process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.id == null) return;
  if (q.method === 'initialize') return out({id: q.id, result: {}});
  if (q.method === 'config/read') return out({id: q.id, result: {config: {}, layers: []}});
  if (q.method === 'thread/start') return out({id: q.id, result: {thread: {id: 'old-thread'}}});
  if (q.method === 'turn/start') {
    out({id: q.id, result: {turn: {id: 't1', items: []}}});
    out({method: 'turn/plan/updated', params: {threadId: 'old-thread', plan: []}});
    return;
  }
});
"#;
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let service =
            crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap();
        let req = Request {
            caller: Caller::PromptOptimize,
            model: "gpt-5.4".into(),
            reasoning_effort: None,
            system_prompt: "纯系统提示词".into(),
            user_input: "纯用户输入".into(),
            output_schema: None,
            timeout: Duration::from_secs(30),
            max_output_bytes: 2 * 1024 * 1024,
        };
        let err = run_with_service(
            service,
            cwd_temp.path(),
            IsolationMode::CodexIsolatedHome,
            crate::cli_wrapper::parse_codex_cli_version("0.144.1").as_ref(),
            &req,
            &authorization,
        )
        .await
        .unwrap_err();
        assert!(!err.outcome_unknown);
        let msg = format!("{:#}", err.error);
        assert!(msg.contains("0.160"), "应包含升级提示：{msg}");
    }

    #[tokio::test]
    async fn codex_runner_rejects_tool_items_and_marks_timeout_after_dispatch_as_unknown() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        let cwd_temp = tempfile::tempdir().unwrap();

        // 1) 工具项 fail-closed（明确失败，outcome_unknown = false）
        let tool_script = r#"
const readline = require('node:readline');
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({input: process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.id == null) return;
  if (q.method === 'initialize') return out({id: q.id, result: {}});
  if (q.method === 'config/read') return out({id: q.id, result: {config: {}, layers: []}});
  if (q.method === 'thread/start') return out({id: q.id, result: {thread: {id: 'tool-thread'}}});
  if (q.method === 'turn/start') {
    out({id: q.id, result: {turn: {id: 't1', items: []}}});
    out({method: 'item/started', params: {threadId: 'tool-thread', item: {type: 'commandExecution', command: 'echo hi'}}});
  }
});
"#;
        let mut cmd = crate::process::hidden_tokio_command("node");
        cmd.args(["-e", tool_script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let service = crate::codex_service::RunningService::for_test(cmd.spawn().unwrap()).unwrap();
        let req = Request {
            caller: Caller::PromptOptimize,
            model: "gpt-5.4".into(),
            reasoning_effort: None,
            system_prompt: "只重写".into(),
            user_input: "草稿".into(),
            output_schema: None,
            timeout: Duration::from_secs(30),
            max_output_bytes: 2 * 1024 * 1024,
        };
        let err = run_with_service(
            service,
            cwd_temp.path(),
            IsolationMode::CodexIsolatedHome,
            None,
            &req,
            &authorization,
        )
        .await
        .unwrap_err();
        assert!(!err.outcome_unknown);
        assert!(format!("{:#}", err.error).contains("尝试调用工具"));

        // 2) turn/start 提交后超时 → outcome_unknown = true（防止命名自动重发）
        let hang_script = r#"
const readline = require('node:readline');
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({input: process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.id == null) return;
  if (q.method === 'initialize') return out({id: q.id, result: {}});
  if (q.method === 'config/read') return out({id: q.id, result: {config: {}, layers: []}});
  if (q.method === 'thread/start') return out({id: q.id, result: {thread: {id: 'hang-thread'}}});
  if (q.method === 'turn/start') return out({id: q.id, result: {turn: {id: 't1', items: []}}});
});
"#;
        let mut cmd2 = crate::process::hidden_tokio_command("node");
        cmd2.args(["-e", hang_script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let service2 =
            crate::codex_service::RunningService::for_test(cmd2.spawn().unwrap()).unwrap();
        let req2 = Request {
            caller: Caller::ConversationNaming,
            model: "gpt-5.4".into(),
            reasoning_effort: Some("low".into()),
            system_prompt: "只命名".into(),
            user_input: "{}".into(),
            output_schema: None,
            timeout: Duration::from_secs(4),
            max_output_bytes: 256 * 1024,
        };
        let err2 = run_with_service(
            service2,
            cwd_temp.path(),
            IsolationMode::CodexIsolatedHome,
            None,
            &req2,
            &authorization,
        )
        .await
        .unwrap_err();
        assert!(err2.outcome_unknown, "派发后超时必须标为 outcome_unknown");
    }

    #[tokio::test]
    async fn codex_runner_drops_effort_and_retries_once_when_naming_model_rejects_medium() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        let cwd_temp = tempfile::tempdir().unwrap();
        let script = r#"
const readline = require('node:readline');
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({input: process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.id == null) return;
  if (q.method === 'initialize') return out({id: q.id, result: {}});
  if (q.method === 'config/read') return out({id: q.id, result: {config: {}, layers: []}});
  if (q.method === 'thread/start') return out({id: q.id, result: {thread: {id: 'effort-thread'}}});
  if (q.method === 'turn/start') {
    if (q.params.effort) {
      return out({id: q.id, error: {message: "Unsupported value: 'medium' is not supported for reasoning.effort"}});
    }
    out({id: q.id, result: {turn: {id: 't1', items: []}}});
    out({method: 'item/completed', params: {threadId: 'effort-thread', item: {type: 'agentMessage', text: '{"title":"兼容降级成功","description":"无effort重试"}'}}});
    out({method: 'turn/completed', params: {threadId: 'effort-thread', turn: {id: 't1', status: 'completed'}}});
  }
});
"#;
        let attempts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let attempts_ref = attempts.clone();
        let req = Request {
            caller: Caller::ConversationNaming,
            model: "no-effort-model".into(),
            reasoning_effort: Some("medium".into()),
            system_prompt: "只命名".into(),
            user_input: "{}".into(),
            output_schema: Some(json!({"type": "object"})),
            timeout: Duration::from_secs(30),
            max_output_bytes: 256 * 1024,
        };
        let outcome = run_with_spawner(
            move || {
                let attempts_ref = attempts_ref.clone();
                async move {
                    attempts_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let mut cmd = crate::process::hidden_tokio_command("node");
                    cmd.args(["-e", script])
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .kill_on_drop(true);
                    let service = crate::codex_service::RunningService::for_test(cmd.spawn()?)?;
                    Ok((service, None))
                }
            },
            cwd_temp.path(),
            IsolationMode::CodexIsolatedHome,
            &req,
            &authorization,
        )
        .await
        .unwrap();
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert!(outcome.text.contains("兼容降级成功"));
    }

    #[tokio::test]
    async fn codex_runner_rpc_rejects_server_request_even_when_id_collides_with_client_request() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        let cwd_temp = tempfile::tempdir().unwrap();
        // 服务端在响应 turn/start(id=4) 前发送 id 同为 4 的服务端工具请求，必须立刻 fail-closed，不能被误判为成功响应。
        let script = r#"
const readline = require('node:readline');
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({input: process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.id == null) return;
  if (q.method === 'initialize') return out({id: q.id, result: {}});
  if (q.method === 'config/read') return out({id: q.id, result: {config: {}, layers: []}});
  if (q.method === 'thread/start') return out({id: q.id, result: {thread: {id: 'collide-thread'}}});
  if (q.method === 'turn/start') {
    out({id: q.id, method: 'item/commandExecution/requestApproval', params: {threadId: 'collide-thread'}});
  }
});
"#;
        let mut cmd = crate::process::hidden_tokio_command("node");
        cmd.args(["-e", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let service = crate::codex_service::RunningService::for_test(cmd.spawn().unwrap()).unwrap();
        let req = Request {
            caller: Caller::PromptOptimize,
            model: "gpt-5.4".into(),
            reasoning_effort: None,
            system_prompt: "只重写".into(),
            user_input: "草稿".into(),
            output_schema: None,
            timeout: Duration::from_secs(15),
            max_output_bytes: 2 * 1024 * 1024,
        };
        let err = run_with_service(
            service,
            cwd_temp.path(),
            IsolationMode::CodexIsolatedHome,
            None,
            &req,
            &authorization,
        )
        .await
        .unwrap_err();
        assert!(
            !err.outcome_unknown,
            "服务端主动请求拦截应属于明确失败而非未知"
        );
        assert!(format!("{:#}", err.error).contains("请求了交互或工具"));
    }
}
