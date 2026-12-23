//! 跨实例扩展矩阵（MCP 与 Skills 共用）的实例目标发现、路径规范化、WSL 分组与安全子进程传输辅助。
use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use serde_json::{Value, json};

use super::http::ExtensionError;
use crate::{ApiError, HarnessAuthorization, preferences, wsl_python};

pub(crate) const WSL_MAX_STDERR_BYTES: usize = 8 * 1024;

/// 单实例写入完成后的回执（含最新修订号及顺带产出的该实例完整快照，
/// 供 `toggle` / `toggleBatch` / `sync` 在读缓存命中时原地增量更新，避免重扫全部 WSL 实例）。
pub(crate) struct WrittenInstanceSnapshot<S> {
    pub revision: String,
    pub snapshot: Option<S>,
}

pub(crate) fn backend_rank(backend: &str) -> u8 {
    match backend {
        "codex" => 0,
        "claude" => 1,
        "antigravity" => 2,
        _ => 99,
    }
}

pub(crate) fn backend_short_name(backend: &str) -> String {
    match backend {
        "codex" => "Codex".into(),
        "claude" => "Claude".into(),
        "antigravity" => "Antigravity".into(),
        other => other.to_owned(),
    }
}

/// 去掉 Windows 扩展/NT 设备路径前缀（`\\?\`、`\??\`）并归一化为用于展示与比较的路径字符串。
pub(crate) fn strip_windows_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\??\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else if let Some(rest) = trimmed.strip_prefix(r"\??\") {
        rest.to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// 统一正斜杠、剥离 Windows 扩展前缀并保留盘符根 `/`（供跨平台与 Windows 专用规范键共用）。
pub(crate) fn normalize_slash_and_trim(raw: &str) -> String {
    let stripped = strip_windows_prefix(raw).replace('\\', "/");
    if stripped.len() > 3 || !stripped.ends_with(":/") {
        stripped.trim_end_matches('/').to_owned()
    } else {
        stripped
    }
}

/// 生成跨平台可比对的规范路径键（R24-Q4：统一斜杠、去除 Windows 扩展前缀、保留盘符根 `/`；仅在 Windows 忽略大小写）。
pub(crate) fn normalized_path_key(raw: &str) -> String {
    let trimmed = normalize_slash_and_trim(raw);
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed
    }
}

/// 解析目标 Claude 实例是否配置了自定义 `CLAUDE_CONFIG_DIR` 覆盖目录。
pub(crate) fn claude_config_dir_override(env: &preferences::Environment) -> Option<String> {
    let claude_home = env.claude_home.trim();
    if claude_home.is_empty() {
        return None;
    }
    let default_dir = format!("{}/.claude", env.home.trim_end_matches(['/', '\\']));
    if normalized_path_key(claude_home) == normalized_path_key(&default_dir) {
        None
    } else {
        Some(claude_home.to_owned())
    }
}

/// 跨实例扩展同步目标的统一宿主元信息外壳（MCP 与 Skills 共用 9 个基础字段与方案 B+ 排序，
/// 各自差异路径与策略放在 `extra` 中并经 `Deref` 透传访问）。
#[derive(Debug, Clone)]
pub(crate) struct ExtensionTarget<Extra> {
    pub id: String,
    pub name: String,
    pub backend: String,
    pub label: String,
    pub environment_id: String,
    pub distribution: String,
    pub user: String,
    pub is_wsl: bool,
    pub hidden_in_sidebar: bool,
    pub extra: Extra,
}

impl<Extra> std::ops::Deref for ExtensionTarget<Extra> {
    type Target = Extra;

    fn deref(&self) -> &Self::Target {
        &self.extra
    }
}

impl<Extra> std::ops::DerefMut for ExtensionTarget<Extra> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.extra
    }
}

/// 根据已检测环境过滤全部「已安装且 `ready`」的同步目标实例（排除未接入的 WSL Codex），
/// 构造业务附加元数据后按方案 B+ 确定性五键排序：本机 Windows 在前，其后按 WSL 发行版名分组，同环境内 Codex -> Claude -> Antigravity。
pub(crate) fn collect_sorted_targets<Extra, F>(
    environments: &[preferences::Environment],
    enabled_sidebar_ids: Option<&HashSet<String>>,
    mut build_extra: F,
) -> Vec<ExtensionTarget<Extra>>
where
    F: FnMut(&str, &preferences::Environment, bool) -> Option<Extra>,
{
    let mut targets = Vec::new();
    for instance in crate::instances::catalog(environments) {
        if !instance.installed || !instance.ready {
            continue;
        }
        let Some(env) = environments
            .iter()
            .find(|e| e.id == instance.environment_id && e.error.is_none())
        else {
            continue;
        };
        let is_wsl = !env.distribution.is_empty();
        // 未接入的 WSL Codex 已在 `instance.ready == false` 时被过滤；此处再次兜底仅允许本机 Codex。
        if instance.backend == "codex" && is_wsl {
            continue;
        }
        let Some(extra) = build_extra(&instance.backend, env, is_wsl) else {
            continue;
        };
        let hidden_in_sidebar =
            enabled_sidebar_ids.is_some_and(|enabled| !enabled.contains(&instance.id));
        targets.push(ExtensionTarget {
            id: instance.id,
            name: backend_short_name(&instance.backend),
            backend: instance.backend,
            label: instance.label,
            environment_id: instance.environment_id,
            distribution: env.distribution.clone(),
            user: env.user.clone(),
            is_wsl,
            hidden_in_sidebar,
            extra,
        });
    }

    targets.sort_by(|a, b| {
        a.is_wsl
            .cmp(&b.is_wsl)
            .then_with(|| {
                a.distribution
                    .to_ascii_lowercase()
                    .cmp(&b.distribution.to_ascii_lowercase())
            })
            .then_with(|| backend_rank(&a.backend).cmp(&backend_rank(&b.backend)))
            .then_with(|| a.user.cmp(&b.user))
            .then_with(|| a.id.cmp(&b.id))
    });
    targets
}

pub(crate) fn use_wsl_subprocess(is_wsl: bool) -> bool {
    is_wsl && cfg!(windows)
}

pub(crate) type WslGroupedTargets<T> = BTreeMap<(String, String), Vec<(usize, T)>>;

/// 将目标列表按本机与 WSL `(distribution, user)` 批次切分，便于同一 WSL 用户单次进程批量读取。
pub(crate) fn partition_local_and_wsl_targets<Extra: Clone>(
    targets: &[ExtensionTarget<Extra>],
) -> (
    Vec<(usize, ExtensionTarget<Extra>)>,
    WslGroupedTargets<ExtensionTarget<Extra>>,
) {
    let mut local_jobs = Vec::new();
    let mut wsl_groups: WslGroupedTargets<ExtensionTarget<Extra>> = BTreeMap::new();
    for (idx, target) in targets.iter().enumerate() {
        if use_wsl_subprocess(target.is_wsl) {
            wsl_groups
                .entry((target.distribution.clone(), target.user.clone()))
                .or_default()
                .push((idx, target.clone()));
        } else {
            local_jobs.push((idx, target.clone()));
        }
    }
    (local_jobs, wsl_groups)
}

/// 将并发返回的本机与 WSL 批次快照按原始 `targets` 顺序装配，缺失槽位使用 `make_fallback` 填充。
pub(crate) fn assemble_ordered_snapshots<T, S>(
    targets: &[T],
    local_results: Vec<(usize, S)>,
    wsl_batch_results: Vec<Vec<(usize, S)>>,
    make_fallback: impl Fn(&T) -> S,
) -> Vec<S> {
    let mut ordered: Vec<Option<S>> = (0..targets.len()).map(|_| None).collect();
    for (idx, snap) in local_results {
        ordered[idx] = Some(snap);
    }
    for batch in wsl_batch_results {
        for (idx, snap) in batch {
            ordered[idx] = Some(snap);
        }
    }
    ordered
        .into_iter()
        .enumerate()
        .map(|(idx, opt)| opt.unwrap_or_else(|| make_fallback(&targets[idx])))
        .collect()
}

pub(crate) fn validate_wsl_env(distribution: &str, user: &str) -> bool {
    preferences::valid_distribution_name(distribution) && !user.is_empty() && !user.contains('\0')
}

pub(crate) enum WslSpawnError {
    InvalidEnv,
    SpawnFailed,
}

/// 按统一配置无窗口启动 WSL Python `stdin` 引导子进程（R24-Q4：统一开启 `capture_stderr: true` 以保留诊断详情）。
pub(crate) fn spawn_wsl_python_script(
    distribution: &str,
    user: &str,
    script: &wsl_python::CachedScript,
) -> Result<tokio::process::Child, WslSpawnError> {
    if !validate_wsl_env(distribution, user) {
        return Err(WslSpawnError::InvalidEnv);
    }
    let mut command = wsl_python::build_wsl_python_command(&wsl_python::WslPythonCommandOptions {
        distribution,
        user,
        cd: None,
        login_shell: false,
        python_args: &["-u"],
        script_label: script.label(),
        capture_stderr: true,
    });
    command.spawn().map_err(|_| WslSpawnError::SpawnFailed)
}

/// 构造 WSL 批量读取请求中的 `targets` 数组条目（自动附带 Claude `claudeConfigDir`）。
pub(crate) fn build_wsl_batch_targets<T>(
    group: &[(usize, T)],
    extract: impl Fn(&T) -> (&str, &str, Option<&str>),
) -> Vec<Value> {
    group
        .iter()
        .map(|(_, target)| {
            let (id, backend, claude_override) = extract(target);
            let mut item = json!({
                "key": id,
                "target": backend,
            });
            if backend == "claude" {
                item["claudeConfigDir"] = json!(claude_override.unwrap_or(""));
            }
            item
        })
        .collect()
}

pub(crate) fn format_wsl_nonzero_exit(
    base_message: String,
    output: &wsl_python::RunOutput,
) -> String {
    let diag = wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
    if diag.is_empty() {
        base_message
    } else {
        format!("{base_message}（{diag}）")
    }
}

/// 跨实例扩展 WSL 批量只读查询参数与业务错误文案配置（MCP 与 Skills 共用）。
pub(crate) struct WslBatchReadSpec<'a> {
    pub distribution: &'a str,
    pub user: &'a str,
    pub script: &'a wsl_python::CachedScript,
    pub req: &'a Value,
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    /// 业务对象名（如 `"配置"` / `"Skills 目录"`），用于超时与 IO 失败提示。
    pub read_subject: &'a str,
    /// 非零退出码的访问目标文案（如 `"配置目录"` / `" Skills 目录"`）。
    pub access_target: &'a str,
    /// 输出超限提示中的返回物名（如 `"MCP 配置"` / `"Skills 扫描结果"`）。
    pub stdout_limit_subject: &'a str,
    /// JSON 解析失败提示中的响应名（如 `"MCP 配置"` / `"Skills 扫描"`）。
    pub response_subject: &'a str,
    /// `ok != true` 且未带 `message` 时的默认报错文案。
    pub default_fail_message: &'a str,
}

/// 在同一 WSL `(distribution, user)` 内执行单次 Python 批量只读查询（MCP 与 Skills 共用）：
/// 统一完成无窗口 spawn 错误映射、`stdin` 编码、`run_child_with_stdin` 超时/超限/IO 错误映射（R24-Q4）、
/// 非零退出码 `format_wsl_nonzero_exit` 诊断摘要、JSON 响应解析与 `ok != true` 校验，返回 `results` 对象映射。
pub(crate) async fn run_wsl_batch_read(
    spec: &WslBatchReadSpec<'_>,
) -> Result<serde_json::Map<String, Value>, ExtensionError> {
    let distribution = spec.distribution;
    if !validate_wsl_env(distribution, spec.user) {
        return Err(ExtensionError::new(400, "WSL 实例环境信息无效"));
    }
    let req_bytes = serde_json::to_vec(spec.req).unwrap_or_default();
    let output = crate::wsl_worker::run_pooled_script(&crate::wsl_worker::PooledScriptRequest {
        distribution,
        user: spec.user,
        cd: None,
        login_shell: false,
        script: spec.script,
        script_args: &[],
        stdin_bytes: &req_bytes,
        timeout: spec.timeout,
        max_stdout_bytes: spec.max_stdout_bytes,
        max_stderr_bytes: WSL_MAX_STDERR_BYTES,
        logger: None,
    })
    .await
    .map_err(|err| match err {
        wsl_python::RunError::Timeout(_) => ExtensionError::new(
            504,
            format!("读取 WSL 发行版 {distribution} {}超时", spec.read_subject),
        ),
        wsl_python::RunError::StdoutLimitExceeded { .. } => {
            // R24-Q4：准确区分扫描/读取响应超限与 WSL 未运行，便于排查大配置或大目录问题。
            ExtensionError::new(
                503,
                format!(
                    "WSL 发行版 {distribution} 返回的 {}超出大小上限",
                    spec.stdout_limit_subject
                ),
            )
        }
        wsl_python::RunError::Io(_) => ExtensionError::new(
            503,
            format!("无法读取 WSL 发行版 {distribution} {}", spec.read_subject),
        ),
    })?;
    if !output.status.success() {
        return Err(ExtensionError::new(
            503,
            format_wsl_nonzero_exit(
                format!(
                    "WSL 发行版 {distribution} 未运行或无法访问{}",
                    spec.access_target
                ),
                &output,
            ),
        ));
    }
    let mut response: Value = serde_json::from_slice(&output.stdout).map_err(|_| {
        ExtensionError::new(
            503,
            format!(
                "WSL 发行版 {distribution} 返回的 {}响应无效",
                spec.response_subject
            ),
        )
    })?;
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        return Err(ExtensionError::new(
            code,
            response["message"]
                .as_str()
                .unwrap_or(spec.default_fail_message),
        ));
    }
    let results = response
        .as_object_mut()
        .and_then(|obj| obj.remove("results"))
        .and_then(|val| match val {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default();
    Ok(results)
}

#[derive(Debug)]
pub(crate) enum WslWriteError {
    InvalidEnv,
    SpawnFailed,
    BeforeDispatch(ApiError),
    OutcomeUnknown(String),
    RevisionConflict {
        instance_id: String,
        message: String,
    },
    Status {
        code: u16,
        message: String,
    },
}

impl WslWriteError {
    /// 将 WSL 写入传输错误统一映射为扩展矩阵 `ExtensionError`，
    /// 保留状态码、`revisionConflict` / `outcomeUnknown` 与 `conflict_instance_id`。
    /// `spawn_failed_subject` 为 `Some(subject)` 时拼接「无法启动 WSL 发行版 … 的 {subject}」，
    /// 为 `None` 时使用通用不可访问或未安装 python3 提示。
    pub(crate) fn into_extension_error(
        self,
        distribution: &str,
        spawn_failed_subject: Option<&str>,
    ) -> ExtensionError {
        match self {
            Self::InvalidEnv => ExtensionError::new(400, "WSL 实例环境信息无效"),
            Self::SpawnFailed => {
                let message = match spawn_failed_subject {
                    Some(subject) => format!("无法启动 WSL 发行版 {distribution} 的 {subject}"),
                    None => format!("WSL 发行版 {distribution} 不可访问或未安装 python3"),
                };
                ExtensionError::new(503, message)
            }
            Self::BeforeDispatch(api) => ExtensionError::from(api),
            Self::OutcomeUnknown(msg) => ExtensionError::outcome_unknown(msg),
            Self::RevisionConflict {
                instance_id,
                message,
            } => ExtensionError::revision_conflict(Some(instance_id), message),
            Self::Status { code, message } => ExtensionError::new(code, message),
        }
    }
}

pub(crate) fn normalize_wsl_error_status(code: u16) -> u16 {
    if [400, 403, 409, 413, 422, 503].contains(&code) {
        code
    } else {
        503
    }
}

/// 解析 WSL JSON 写回执中的失败结构（统一 409/revisionConflict 与状态码白名单）。
pub(crate) fn parse_wsl_write_response(
    response: Value,
    instance_id: &str,
    default_fail_message: &str,
) -> Result<Value, WslWriteError> {
    if response["ok"] == true {
        return Ok(response);
    }
    let code = response["code"].as_u64().unwrap_or(503) as u16;
    let msg = response["message"]
        .as_str()
        .unwrap_or(default_fail_message)
        .to_owned();
    if code == 409 || response["errorCode"].as_str() == Some("revisionConflict") {
        return Err(WslWriteError::RevisionConflict {
            instance_id: instance_id.to_owned(),
            message: msg,
        });
    }
    Err(WslWriteError::Status {
        code: normalize_wsl_error_status(code),
        message: msg,
    })
}

/// 在授权守卫保护下执行 WSL Python JSON 写操作（R24-Q4：MCP 与 Skills 统一走
/// `wsl_python::run_child_with_guarded_stdin`，提供单一总超时、有界并发读写、超时强杀与 stderr 诊断）。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_wsl_guarded_json_write(
    distribution: &str,
    user: &str,
    instance_id: &str,
    label: &str,
    unknown_subject: &str,
    default_fail_message: &str,
    script: &wsl_python::CachedScript,
    req: &Value,
    authorization: &HarnessAuthorization,
    timeout: Duration,
    max_stdout_bytes: usize,
) -> Result<Value, WslWriteError> {
    if !validate_wsl_env(distribution, user) {
        return Err(WslWriteError::InvalidEnv);
    }
    let req_bytes = serde_json::to_vec(req).unwrap_or_default();
    let unknown = |detail: Option<String>| {
        let msg = match detail.filter(|d| !d.is_empty()) {
            Some(d) => format!("无法确认 {label} 的{unknown_subject}，请重新读取核对（{d}）"),
            None => format!("无法确认 {label} 的{unknown_subject}，请重新读取核对"),
        };
        WslWriteError::OutcomeUnknown(msg)
    };
    let output = match crate::wsl_worker::run_pooled_script_guarded(
        &crate::wsl_worker::PooledScriptRequest {
            distribution,
            user,
            cd: None,
            login_shell: false,
            script,
            script_args: &[],
            stdin_bytes: &req_bytes,
            timeout,
            max_stdout_bytes,
            max_stderr_bytes: WSL_MAX_STDERR_BYTES,
            logger: None,
        },
        authorization,
    )
    .await
    {
        Ok(out) => out,
        Err(wsl_python::GuardedRunError::BeforeDispatch(failure)) => {
            return Err(WslWriteError::BeforeDispatch(crate::authorization_error(
                failure,
            )));
        }
        Err(wsl_python::GuardedRunError::AfterDispatch(err)) => {
            return Err(unknown(Some(err.to_string())));
        }
    };
    if !output.status.success() {
        let diag = wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
        return Err(unknown((!diag.is_empty()).then_some(diag)));
    }
    let response: Value = serde_json::from_slice(&output.stdout).map_err(|_| unknown(None))?;
    parse_wsl_write_response(response, instance_id, default_fail_message)
}

pub(crate) enum PermissionsSaveError {
    Conflict {
        instance_id: String,
        message: String,
    },
    Api(ApiError),
    Other(anyhow::Error),
}

/// 统一映射本机 `permissions::save_file` 错误（R24-Q4：409 冲突始终保留 `conflict_instance_id`）。
pub(crate) fn map_permissions_save_error(
    err: anyhow::Error,
    instance_id: &str,
    label: &str,
) -> PermissionsSaveError {
    if let Some(api_err) = err.downcast_ref::<ApiError>() {
        if api_err.status_code() == 409 {
            return PermissionsSaveError::Conflict {
                instance_id: instance_id.to_owned(),
                message: format!("{label} 已在外部变化，请重新读取核对"),
            };
        }
        return PermissionsSaveError::Api(api_err.clone());
    }
    PermissionsSaveError::Other(err)
}
