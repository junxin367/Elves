//! 本机 Harness 的工作区打开能力，不依赖 Codex App、管理器或桌面桥接。
use std::path::{Path, PathBuf};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use elves_core::strip_verbatim_prefix;
use serde_json::{Value, json};

use super::{ApiError, WebState};

#[cfg(any(target_os = "macos", test))]
pub(crate) mod macos;
#[cfg(windows)]
pub(crate) mod windows;

const DESKTOP_ONLY: &str = "仅 Elves 本机客户端支持打开工作区应用";
const DEFAULT_FILE_APP: &str = "defaultApp";

pub(super) fn available(state: &WebState, device: &super::Device) -> bool {
    // 用户要求远程 PC 和手机屏蔽宿主机应用入口；必须同时核对受支持的本机平台、真实本机监听与本机授权，不能相信客户端标记。
    (cfg!(windows) || cfg!(target_os = "macos"))
        && state.desktop
        && device.key_id == super::desktop::DEVICE_KEY_ID
}

// 用户确认 UI-005 精简口径：将全部工作区应用收敛为单一声明式能力表，
// 统一驱动目录/会话级列表、文件级「打开方式」过滤、open-in 校验与 WSL 会话探测，避免分散硬编码漂移。
// - DirOnly：仅用于目录/会话/项目菜单（GitHub Desktop / 终端 / WSL），拒绝带 path 的单文件 open-in；
// - FileReveal：一级菜单「在 File Explorer 打开」定位文件，不重复出现在「打开方式」子菜单；
// - FileTextEditor：文本类文件「打开方式」编辑器，允许带 path 直接打开单文件。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FileTargetMode {
    DirOnly,
    FileReveal,
    FileTextEditor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TargetKind {
    Standard,
    /// 纯 WSL 系统终端：只进入对应 WSL 发行版、用户与工作目录，不启动 CLI 会话，也不触发会话占用检测。
    WslShell,
    /// 实例 CLI 会话入口：本机与 WSL 会话统一归入对应实例入口，点击后直接恢复当前会话。
    SessionCli(&'static str),
}

#[derive(Clone, Copy, Debug)]
struct TargetSpec {
    id: &'static str,
    label: &'static str,
    file_mode: FileTargetMode,
    kind: TargetKind,
}

const TARGET_SPECS: &[TargetSpec] = &[
    TargetSpec {
        id: "vscode",
        label: "VS Code",
        file_mode: FileTargetMode::FileTextEditor,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "visualStudio",
        label: "Visual Studio",
        file_mode: FileTargetMode::FileTextEditor,
        kind: TargetKind::Standard,
    },
    // 用户要求补齐本机 Codex 菜单中的 IDEA、WSL 和 PowerShell；前端应用 ID 列表须同步维护。
    TargetSpec {
        id: "intellij",
        label: "IntelliJ IDEA",
        file_mode: FileTargetMode::FileTextEditor,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "sublimeText",
        label: "Sublime Text",
        file_mode: FileTargetMode::FileTextEditor,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "githubDesktop",
        label: "GitHub Desktop",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "fileManager",
        label: "File Explorer",
        file_mode: FileTargetMode::FileReveal,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "gitBash",
        label: "Git Bash",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "cmder",
        label: "Cmder",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "rider",
        label: "Rider",
        file_mode: FileTargetMode::FileTextEditor,
        kind: TargetKind::Standard,
    },
    // 用户要求 Open in 支持打开 Winc 编辑器（目录/会话与文本文件打开方式共用，前后端应用 ID 列表同步维护）。
    TargetSpec {
        id: "winc",
        label: "Winc",
        file_mode: FileTargetMode::FileTextEditor,
        kind: TargetKind::Standard,
    },
    TargetSpec {
        id: "powershell",
        label: "PowerShell",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::Standard,
    },
    // 用户要求：
    // 1) 为 WSL 实例提供独立的 WSL 入口（企鹅图标），点击只进入对应 WSL 系统终端；
    // 2) 无论本机还是 WSL，实例 CLI 入口归属当前会话；图标只取真正的 CLI，不取启动宿主。
    TargetSpec {
        id: "wsl",
        label: "WSL",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::WslShell,
    },
    TargetSpec {
        id: "codexCli",
        label: "Codex CLI",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::SessionCli("codex"),
    },
    TargetSpec {
        id: "claudeCli",
        label: "Claude CLI",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::SessionCli("claude"),
    },
    TargetSpec {
        id: "antigravityCli",
        label: "Antigravity CLI",
        file_mode: FileTargetMode::DirOnly,
        kind: TargetKind::SessionCli("antigravity"),
    },
];

fn target_spec(id: &str) -> Option<&'static TargetSpec> {
    TARGET_SPECS.iter().find(|spec| spec.id == id)
}

#[derive(Debug)]
struct Application {
    target: &'static str,
    label: &'static str,
    executable: PathBuf,
    wsl_shell: Option<WslShellContext>,
    cli_session: Option<CliSession>,
    file: Option<FileTarget>,
}

#[derive(Debug)]
struct FileTarget {
    root: PathBuf,
    relative: String,
    requested: String,
}

#[derive(Debug, Clone)]
pub(super) struct WslShellContext {
    pub distribution: String,
    pub user: String,
    pub linux_cwd: String,
}

#[derive(Debug, Clone)]
pub(super) enum CliSessionLaunch {
    Wsl {
        distribution: String,
        user: String,
        linux_cwd: String,
        executable: String,
    },
    Local {
        executable: PathBuf,
    },
}

#[derive(Debug, Clone)]
pub(super) struct CliSession {
    pub backend: &'static str,
    pub instance_id: String,
    pub launch: CliSessionLaunch,
    pub arguments: Vec<String>,
    pub window_title: String,
}

/// 会话此刻由谁持有，决定“在终端 / WSL 打开”能否直接进行。
///
/// 用户要求：别的应用已持有时不能抢占；由 Elves 自己持有时先弹窗询问是否关闭当前会话占用，
/// 确认后同步关闭 Elves 的占用再打开对应终端里的 CLI 会话；Elves 自己的会话正在执行时不能关闭。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Occupancy {
    /// 没有进程持有，可直接打开。
    Free,
    /// Elves 自己的 CLI 持有且空闲：用户确认后关闭这份占用再打开。
    HarnessIdle,
    /// Elves 自己的 CLI 正在执行、等待审批问答或有后台任务：不能关闭。
    HarnessBusy,
    /// 别的应用（终端、旧版 Elves 的后台任务等）持有：不能抢占。
    External,
}

impl Occupancy {
    fn as_str(self) -> &'static str {
        match self {
            Self::Free => "free",
            Self::HarnessIdle => "harnessIdle",
            Self::HarnessBusy => "harnessBusy",
            Self::External => "external",
        }
    }
}

pub(crate) const TERMINAL_BUSY_MESSAGE: &str =
    "会话正在执行任务，无法关闭占用。请先停止任务或等待完成后再在终端打开";
pub(crate) const TERMINAL_EXTERNAL_OCCUPIED_MESSAGE: &str =
    "该会话已在另一个应用中打开，请先在那边关闭会话后再试";

/// 清洗会话标题并拼接绑定原生会话 ID 前 8 个字符的终端窗口标题，防止同目录多对话窗口误激活。
pub(crate) fn format_cli_window_title(
    brand_label: &str,
    raw_title: &str,
    native_id: &str,
) -> String {
    let title: String = raw_title
        .chars()
        .filter(|value| !value.is_control())
        .take(80)
        .collect();
    let short_id: String = native_id.chars().take(8).collect();
    format!("{brand_label} · {title} [{short_id}]")
}

/// 统一构造并校验本机或 WSL 实例的 CLI 会话启动描述（Antigravity 与 Claude 共用）。
pub(crate) fn build_local_or_wsl_cli_launch(
    is_local: bool,
    executable: &str,
    distribution: &str,
    user: &str,
    linux_cwd: &str,
) -> Option<CliSessionLaunch> {
    if is_local {
        let path = PathBuf::from(executable);
        if !path.is_absolute() || !path.is_file() {
            return None;
        }
        Some(CliSessionLaunch::Local { executable: path })
    } else {
        if !linux_cwd.starts_with('/') || linux_cwd.contains('\0') {
            return None;
        }
        Some(CliSessionLaunch::Wsl {
            distribution: distribution.to_owned(),
            user: user.to_owned(),
            linux_cwd: linux_cwd.to_owned(),
            executable: executable.to_owned(),
        })
    }
}

/// 释放终端占用前统一校验外部占用与 Elves 自身忙碌态（先外部占用、后自身忙碌）。
pub(crate) fn ensure_terminal_release_allowed(
    external_occupied: bool,
    busy: bool,
) -> Result<(), ApiError> {
    if external_occupied {
        return Err(ApiError::new(409, TERMINAL_EXTERNAL_OCCUPIED_MESSAGE));
    }
    if busy {
        return Err(ApiError::new(409, TERMINAL_BUSY_MESSAGE));
    }
    Ok(())
}

fn single_file_root<'a>(session_root: &'a Path, file_target: Option<&'a FileTarget>) -> &'a Path {
    file_target.map_or(session_root, |f| f.root.as_path())
}

fn identity(payload: &Value, opening: bool) -> Result<Value, ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "打开工作区参数无效"))?;
    // 用户要求正文文件复用 Open in；只允许会话/项目身份、文件引用路径和固定应用 ID，不能传 cwd、程序或命令参数。
    if object.keys().any(|key| {
        !matches!(key.as_str(), "threadId" | "projectId" | "path")
            && !(opening && matches!(key.as_str(), "target" | "releaseHarness"))
    }) {
        return Err(ApiError::new(400, "只能通过会话或项目标识打开工作区"));
    }
    let mut context = object.clone();
    context.remove("target");
    context.remove("releaseHarness");
    requested_file(payload)?;
    super::workspace_identity(&Value::Object(context))
}

fn requested_file(payload: &Value) -> Result<Option<&str>, ApiError> {
    match payload.get("path") {
        None => Ok(None),
        Some(value) => value
            .as_str()
            .filter(|path| crate::workspace::is_valid_requested_path(path))
            .map(Some)
            .ok_or_else(|| ApiError::new(400, "文件路径无效")),
    }
}

fn default_app_requires_file() -> ApiError {
    ApiError::new(400, "Default app 仅支持打开已指定路径的工作区文件")
}

#[cfg(test)]
fn file_reference_path(cwd: &Path, requested: &str) -> String {
    super::workspace::resolve_relative_against_cwd(cwd, requested)
}

async fn resolve_file(
    state: &WebState,
    root: &Path,
    metadata: &Value,
    payload: &Value,
    authorization: &super::HarnessAuthorization,
) -> Result<Option<FileTarget>, ApiError> {
    let Some(requested) = requested_file(payload)? else {
        return Ok(None);
    };
    // 相对路径统一经 workspace::PathBase::SessionCwd 以当前会话工作目录解析；绝对路径及 WSL 映射沿用项目/所属引擎/已登记本地项目边界。
    let (root, relative, _) = super::workspace::resolve_file_target_with_registered_projects(
        state,
        root.to_owned(),
        metadata,
        requested,
        false,
        super::workspace::PathBase::SessionCwd,
        authorization,
    )
    .await?;
    let file = FileTarget {
        root,
        relative,
        requested: requested.to_owned(),
    };
    crate::workspace::path_security::PathAccessPolicy::desktop()
        .run_blocking(move || {
            super::workspace::open_in_file_path(&file.root, &file.relative)?;
            Ok(Some(file))
        })
        .await
        .map_err(|_| ApiError::new(503, "无法确认所选文件"))?
}

fn response(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

#[cfg(target_os = "macos")]
fn application_for(
    _: &Path,
    target: &str,
    _: Option<&WslShellContext>,
    cli_session: Option<&CliSession>,
) -> Option<Application> {
    let spec = target_spec(target)?;
    match spec.kind {
        // macOS 不存在 WSL 环境，严禁进入任何 WSL 分支。
        TargetKind::WslShell => None,
        TargetKind::SessionCli(backend) => {
            let session = cli_session.filter(|session| session.backend == backend)?;
            match &session.launch {
                CliSessionLaunch::Wsl { .. } => None,
                CliSessionLaunch::Local { executable } => {
                    if !executable.is_absolute() || !executable.is_file() {
                        return None;
                    }
                    let terminal_app = macos::find_terminal_app()?;
                    Some(Application {
                        target: spec.id,
                        label: spec.label,
                        executable: terminal_app,
                        wsl_shell: None,
                        cli_session: Some(session.clone()),
                        file: None,
                    })
                }
            }
        }
        TargetKind::Standard => macos::find_application(spec.id).map(|executable| {
            let label = macos::display_label(spec.id, &executable, spec.label);
            Application {
                target: spec.id,
                label,
                executable,
                wsl_shell: None,
                cli_session: None,
                file: None,
            }
        }),
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn application_for(
    _: &Path,
    _: &str,
    _: Option<&WslShellContext>,
    _: Option<&CliSession>,
) -> Option<Application> {
    None
}

#[cfg(windows)]
fn application_for(
    root: &Path,
    target: &str,
    wsl_shell: Option<&WslShellContext>,
    cli_session: Option<&CliSession>,
) -> Option<Application> {
    let spec = target_spec(target)?;
    match spec.kind {
        TargetKind::WslShell => {
            // 用户要求为 WSL 实例单独提供纯 WSL 系统入口：仅对实际运行在 WSL 的会话展示，点击只进入对应 WSL 系统目录。
            let shell = wsl_shell?;
            let executable = windows::find_application("wsl", root)?;
            Some(Application {
                target: spec.id,
                label: spec.label,
                executable,
                wsl_shell: Some(shell.clone()),
                cli_session: None,
                file: None,
            })
        }
        TargetKind::SessionCli(backend) => {
            // 用户要求实例 CLI 会话入口无论本机或 WSL 均归入对应实例（Codex / Claude / Antigravity），
            // 严格校验当前会话归属，不能混用其他实例或借用目录推断。
            let session = cli_session.filter(|session| session.backend == backend)?;
            let executable = match &session.launch {
                CliSessionLaunch::Wsl { .. } => windows::find_application("wsl", root)?,
                CliSessionLaunch::Local { executable } => (executable.is_absolute()
                    && executable.is_file())
                .then(|| executable.clone())?,
            };
            Some(Application {
                target: spec.id,
                label: spec.label,
                executable,
                wsl_shell: None,
                cli_session: Some(session.clone()),
                file: None,
            })
        }
        TargetKind::Standard => {
            windows::find_application(spec.id, root).map(|executable| Application {
                target: spec.id,
                label: spec.label,
                executable,
                wsl_shell: None,
                cli_session: None,
                file: None,
            })
        }
    }
}

#[cfg(target_os = "macos")]
fn applications(
    root: &Path,
    wsl_shell: Option<&WslShellContext>,
    cli_session: Option<&CliSession>,
) -> Vec<Application> {
    TARGET_SPECS
        .iter()
        .filter_map(|spec| application_for(root, spec.id, wsl_shell, cli_session))
        .collect()
}

#[cfg(not(any(windows, target_os = "macos")))]
fn applications(_: &Path, _: Option<&WslShellContext>, _: Option<&CliSession>) -> Vec<Application> {
    Vec::new()
}

#[cfg(windows)]
fn applications(
    root: &Path,
    wsl_shell: Option<&WslShellContext>,
    cli_session: Option<&CliSession>,
) -> Vec<Application> {
    TARGET_SPECS
        .iter()
        .filter_map(|spec| application_for(root, spec.id, wsl_shell, cli_session))
        .collect()
}

#[cfg(windows)]
fn application_icon(application: &Application) -> Option<String> {
    // 用户要求所有 Open in 项优先显示实际程序原图标；WSL 中的 CLI 没有 Windows EXE，
    // 不得误用 wsl.exe、终端或脚本宿主的图标。无图标不影响应用可用性。
    let program = match application.cli_session.as_ref().map(|s| &s.launch) {
        Some(CliSessionLaunch::Wsl { .. }) => return None,
        Some(CliSessionLaunch::Local { executable }) => executable,
        None => &application.executable,
    };
    windows::icon_data(program).or_else(|| {
        if application.target == "wsl" {
            windows::wsl_fallback_icon()
        } else {
            None
        }
    })
}

#[cfg(not(windows))]
fn application_icon(_: &Application) -> Option<String> {
    None
}

#[cfg(windows)]
pub(super) fn explorer_icon() -> Option<String> {
    windows::file_manager_executable().and_then(|path| windows::icon_data(&path))
}

#[cfg(windows)]
pub(super) fn wsl_icon() -> Option<String> {
    // 用户要求 MCP 与 Skills 环境分组中的 WSL 企鹅图标与 Open in 的原生 WSL 图标统一，
    // 优先复用 Open in 同一 wsl.exe 解析与缓存路径；若 PATH 命中无内嵌图标的 WindowsApps 桩文件，则回退到系统/安装目录 wsl.exe。
    windows::find_application("wsl", Path::new(""))
        .and_then(|path| windows::icon_data(&path))
        .or_else(windows::wsl_fallback_icon)
}

fn target_entry(id: &str, label: &str, icon: Option<String>) -> Value {
    let mut value = json!({"target": id, "label": label, "available": true});
    if let Some(icon) = icon {
        value["icon"] = json!(icon);
    }
    value
}

fn wsl_shell_context(identity: &Value, metadata: &Value) -> Option<WslShellContext> {
    identity["threadId"].as_str()?;
    let instance_id = metadata["instanceId"].as_str()?;
    if !instance_id.contains(":wsl:") {
        return None;
    }
    let distribution = metadata["wslDistribution"]
        .as_str()
        .filter(|value| super::preferences::valid_distribution_name(value))?;
    let user = metadata["wslUser"].as_str().unwrap_or("");
    if user.contains('\0') {
        return None;
    }
    let linux_cwd = metadata["linuxCwd"]
        .as_str()
        .filter(|value| value.starts_with('/') && !value.contains('\0'))?;
    Some(WslShellContext {
        distribution: distribution.to_owned(),
        user: user.to_owned(),
        linux_cwd: linux_cwd.to_owned(),
    })
}

async fn cli_session(
    state: &WebState,
    identity: &Value,
    metadata: &Value,
    launch_backend: Option<&str>,
) -> Result<Option<(CliSession, Occupancy)>, ApiError> {
    let Some(thread_id) = identity["threadId"].as_str() else {
        return Ok(None);
    };
    let backend = metadata["backend"].as_str().unwrap_or("codex");
    // 用户要求 Open in 继承被打开会话的权限。菜单预读不探测权限，点击时按服务端身份重读，
    // 在释放原会话占用前拒绝错投的 CLI 和无法确认的权限，不接受网页传入的启动参数。
    if launch_backend.is_some_and(|requested| requested != backend) {
        return Err(ApiError::new(409, "会话实例已变化，请重新打开菜单"));
    }
    let mut session = match backend {
        "claude" => state
            .controller
            .engines
            .claude()
            .open_in_session(thread_id, launch_backend.is_some())
            .await
            .map_err(|error| ApiError::new(409, &format!("无法确认 Claude 会话：{error}")))?,
        "antigravity" => state
            .controller
            .engines
            .antigravity()
            .open_in_session(thread_id, launch_backend.is_some())
            .await
            .map_err(|error| ApiError::new(409, &format!("无法确认 Antigravity 会话：{error}")))?,
        "codex" => state
            .controller
            .engines
            .codex()
            .open_in_session(thread_id)
            .await
            .map_err(|error| ApiError::new(409, &format!("无法确认 Codex 会话：{error}")))?,
        _ => None,
    };
    if let Some((session, _)) = &mut session {
        if let Some(meta_instance) = metadata["instanceId"].as_str()
            && meta_instance != session.instance_id
        {
            return Err(ApiError::new(409, "会话实例已变化，请重新打开菜单"));
        }
        if let CliSessionLaunch::Wsl {
            distribution,
            user,
            linux_cwd,
            ..
        } = &session.launch
            && (metadata["wslDistribution"] != *distribution
                || metadata["wslUser"] != *user
                || metadata["linuxCwd"] != *linux_cwd)
        {
            return Err(ApiError::new(409, "WSL 会话实例已变化，请重新打开菜单"));
        }
        if launch_backend == Some("codex") {
            let selection = state.controller.engines.permissions().get(thread_id).await;
            session
                .arguments
                .extend(super::permissions::codex_cli_permissions(
                    &session.instance_id,
                    selection.as_ref(),
                )?);
        }
    }
    Ok(session)
}

fn build_file_target_entries(
    apps: Vec<Application>,
    is_text_like: bool,
    default_file: Option<&Path>,
) -> Vec<Value> {
    let mut targets: Vec<Value> = if is_text_like {
        apps.into_iter()
            .filter(|app| {
                target_spec(app.target)
                    .is_some_and(|spec| spec.file_mode == FileTargetMode::FileTextEditor)
            })
            .map(|app| target_entry(app.target, app.label, application_icon(&app)))
            .collect()
    } else {
        Vec::new()
    };
    if let Some(_path) = default_file {
        // 用户要求仅在正文/文件/变更右键的打开方式添加此项；按 Codex App 放在 VS Code 之后，缺少 VS Code（或非文本文件）时置于首项。
        let index = targets
            .iter()
            .position(|item| item["target"] == "vscode")
            .map_or(0, |index| index + 1);
        #[cfg(windows)]
        let icon = windows::default_app_icon(_path);
        #[cfg(not(windows))]
        let icon = None;
        targets.insert(index, target_entry(DEFAULT_FILE_APP, "Default app", icon));
    }
    targets
}

pub(super) async fn targets_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    if !available(state, &device) {
        return Err(ApiError::new(403, DESKTOP_ONLY));
    }
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let identity = identity(&payload, false)?;
    let (root, metadata) = super::workspace_file_context(state, &identity, &authorization).await?;
    let file = resolve_file(state, &root, &metadata, &payload, &authorization).await?;
    // 文件级「打开方式」不含会话 CLI 与 WSL 系统入口，仅目录/会话级菜单才解析 WSL 身份与会话占用状态。
    let wsl_shell = if file.is_none() {
        wsl_shell_context(&identity, &metadata)
    } else {
        None
    };
    let (cli_session, occupancy) = if file.is_none() {
        match cli_session(state, &identity, &metadata, None).await? {
            Some((session, occupancy)) => (Some(session), Some(occupancy)),
            None => (None, None),
        }
    } else {
        (None, None)
    };
    let result = crate::workspace::path_security::PathAccessPolicy::desktop()
        .run_blocking(move || -> Result<Value, ApiError> {
            let targets: Vec<_> = if let Some(file_target) = file.as_ref() {
                // 文件右键菜单：按真实内容区分文本类与非文本类，只列适用打开程序；目录/会话/项目菜单走下方 else 保持全量应用不变。
                let is_text_like = super::workspace::file_open_in_is_text(
                    &file_target.root,
                    &file_target.relative,
                )?;
                // Default app 跟随本次已通过 resolve_file 校验的原文件；不同文件的关联图标不能互用。
                let path = file_target.root.join(&file_target.relative);
                build_file_target_entries(
                    applications(single_file_root(&root, Some(file_target)), None, None),
                    is_text_like,
                    (cfg!(windows) || cfg!(target_os = "macos")).then_some(path.as_path()),
                )
            } else {
                applications(&root, wsl_shell.as_ref(), cli_session.as_ref())
                    .into_iter()
                    .map(|app| {
                        let mut value = target_entry(app.target, app.label, application_icon(&app));
                        if target_spec(app.target)
                            .is_some_and(|spec| matches!(spec.kind, TargetKind::SessionCli(_)))
                            && let Some(occupancy) = occupancy
                        {
                            // 仅实例 CLI 会话入口携带会话占用状态；纯 WSL 终端入口只进系统 shell，不参与会话占用锁定。
                            value["occupancy"] = json!(occupancy.as_str());
                        }
                        value
                    })
                    .collect()
            };
            // 只公开应用 ID、名称、程序图标 PNG 和原生确认的目录，不向网页暴露安装路径。
            let root_text = strip_verbatim_prefix(&root, false)
                .to_string_lossy()
                .into_owned();
            let mut value = json!({"ok": true, "root": root_text, "targets": targets});
            if let Some(file) = file {
                value["path"] = json!(file.requested);
            }
            Ok(value)
        })
        .await
        .map_err(|_| ApiError::new(503, "无法检测可用的工作区应用"))??;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(result)
}

pub(super) async fn targets(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(response(targets_value(&state, device, payload).await?))
}

pub(super) async fn open(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    if !available(&state, &device) {
        return Err(ApiError::new(403, DESKTOP_ONLY));
    }
    let authorization = state.authorization(device, Some("openWorkspace"));
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    validate_open(&payload)?;
    let request_id = headers
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let result = state
        .controller
        .execute(
            authorization.device.clone(),
            request_id,
            "openWorkspace".into(),
            payload,
        )
        .await?;
    Ok(response(result))
}

fn validate_open_agy_onboarding(payload: &Value) -> Result<&str, ApiError> {
    let Some(object) = payload.as_object() else {
        return Err(ApiError::new(400, "打开引导终端参数无效"));
    };
    if object.keys().any(|key| key != "threadId") {
        return Err(ApiError::new(400, "打开引导终端仅接受会话标识"));
    }
    let Some(thread_id) = object
        .get("threadId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Err(ApiError::new(400, "缺少 Antigravity 会话标识"));
    };
    if !crate::antigravity::Antigravity::owns_id(thread_id) {
        return Err(ApiError::new(
            400,
            "仅 Antigravity 会话支持打开首次引导终端",
        ));
    }
    if crate::antigravity::Antigravity::is_subagent_id(thread_id) {
        return Err(ApiError::new(400, "子智能体会话不支持打开首次引导终端"));
    }
    Ok(thread_id)
}

/// 用户主动点击编辑框“打开终端完成引导”时，在本机打开可见终端启动对应实例的纯 `agy` 完成首次引导。
/// 安全边界：仅允许 Windows 本机桌面端且非只读授权调用，且仅按 `threadId` 由服务端解析实例，不接收路径或命令参数。
pub(super) async fn open_agy_onboarding(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    if !available(&state, &device) {
        return Err(ApiError::new(
            403,
            "仅 Elves 本机客户端支持打开 Antigravity 引导终端",
        ));
    }
    let authorization = state.authorization(device, Some("openAgyOnboarding"));
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let thread_id = validate_open_agy_onboarding(&payload)?;
    let config = state
        .controller
        .engines
        .antigravity()
        .onboarding_config(thread_id)
        .await
        .map_err(|err| match err.downcast::<ApiError>() {
            Ok(api_err) => api_err,
            Err(other) => ApiError::new(409, format!("无法确认 Antigravity 实例：{other}")),
        })?;
    #[cfg(windows)]
    {
        let (foreground, instance_label) = windows::launch_agy_onboarding(
            &config,
            &state.controller.state_dir,
            state.controller.engines.antigravity().clone(),
        )
        .await?;
        Ok(response(json!({
            "ok": true,
            "launched": true,
            "foreground": foreground,
            "instanceLabel": instance_label,
            "message": format!("已在终端启动 Antigravity CLI（{instance_label}），请完成首次引导并关闭终端后点击发送重试。")
        })))
    }
    #[cfg(target_os = "macos")]
    {
        let (foreground, instance_label) = macos::launch_agy_onboarding(
            &config,
            &state.controller.state_dir,
            state.controller.engines.antigravity().clone(),
        )
        .await?;
        Ok(response(json!({
            "ok": true,
            "launched": true,
            "foreground": foreground,
            "instanceLabel": instance_label,
            "message": format!("已在终端启动 Antigravity CLI（{instance_label}），请完成首次引导并关闭终端后点击发送重试。")
        })))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = config;
        Err(ApiError::new(
            400,
            "当前平台暂不支持自动打开引导终端，请复制命令手动运行",
        ))
    }
}

fn validate_open(payload: &Value) -> Result<Value, ApiError> {
    let identity = identity(payload, true)?;
    let is_file = requested_file(payload)?.is_some();
    match payload["target"].as_str() {
        Some(DEFAULT_FILE_APP) => {
            if !is_file {
                return Err(default_app_requires_file());
            }
        }
        Some(target) => {
            let Some(spec) = target_spec(target) else {
                return Err(ApiError::new(400, "请选择可用的工作区应用"));
            };
            // 用户确认 UI-005 文件级收口：按单一能力表放行 FileReveal / FileTextEditor，拒绝 DirOnly 目录/仓库/终端目标。
            if is_file && spec.file_mode == FileTargetMode::DirOnly {
                return Err(ApiError::new(400, "所选应用不支持直接打开单个文件"));
            }
        }
        None => return Err(ApiError::new(400, "请选择可用的工作区应用")),
    }
    Ok(identity)
}

pub(super) async fn dispatch(
    payload: Value,
    authorization: &super::HarnessAuthorization,
) -> Result<Value, ApiError> {
    // 通用 action 也可能直接到达这里；旧网页缓存或手工 RPC 不能绕过远程入口限制。
    if authorization.device.key_id != super::desktop::DEVICE_KEY_ID {
        return Err(ApiError::new(403, DESKTOP_ONLY));
    }
    let identity = validate_open(&payload)?;
    // 这里只复用目录解析；启动权限始终由原请求的 authorization 和实时策略复核。
    let state = WebState {
        desktop: false,
        controller: authorization.controller.clone(),
        settings: Default::default(),
    };
    let target = payload["target"].as_str().expect("validated target");
    let (root, metadata) = super::workspace_file_context(&state, &identity, authorization).await?;
    let file = resolve_file(&state, &root, &metadata, &payload, authorization).await?;
    let root_text = strip_verbatim_prefix(&root, false)
        .to_string_lossy()
        .into_owned();
    let mut result = json!({"ok": true, "root": root_text, "target": target});
    if let Some(file) = &file {
        result["path"] = json!(file.requested);
    }
    let (root, application) = if target == DEFAULT_FILE_APP {
        // 文件关联由 Windows 在打开原文件时决定，不探测其他应用，也不涉及 WSL 会话恢复。
        (root, None)
    } else {
        // 仅实例 CLI 会话目标探测会话身份与外部占用；纯 WSL 入口只进入 WSL 系统目录，不探测或拦截 CLI 占用。
        let target_spec_ref = target_spec(target);
        let cli_backend = target_spec_ref.and_then(|spec| match spec.kind {
            TargetKind::SessionCli(backend) => Some(backend),
            _ => None,
        });
        let needs_wsl_shell = target_spec_ref.is_some_and(|spec| spec.kind == TargetKind::WslShell);
        let target_label = target_spec_ref.map_or("终端", |spec| spec.label);
        let wsl_shell = needs_wsl_shell
            .then(|| wsl_shell_context(&identity, &metadata))
            .flatten();
        let (cli_session, occupancy) = if cli_backend.is_some() {
            match cli_session(&state, &identity, &metadata, cli_backend).await? {
                Some((session, occupancy)) => (Some(session), Some(occupancy)),
                None => (None, None),
            }
        } else {
            (None, None)
        };
        let mut release = false;
        if let Some(occupancy) = occupancy {
            // 用户要求：已被其他应用打开的会话不能抢占；Elves 自己占用时必须先经用户确认再关闭，旧网页不带确认也不会被静默释放。
            let is_claude = cli_session
                .as_ref()
                .is_some_and(|session| session.backend == "claude");
            match occupancy {
                Occupancy::External => {
                    return Err(ApiError::new(
                        409,
                        if is_claude {
                            "该会话已在另一个应用中打开，请先在那边关闭会话，或在会话输入区点“关闭其他占用”"
                        } else {
                            "该会话已在另一个应用中打开，请先在那边关闭会话后再试"
                        },
                    ));
                }
                Occupancy::HarnessBusy => {
                    return Err(ApiError::new(
                        409,
                        format!(
                            "会话正在执行任务，无法关闭占用。请先停止任务或等待完成后再打开 {target_label}"
                        ),
                    ));
                }
                Occupancy::HarnessIdle if payload["releaseHarness"] != true => {
                    return Err(ApiError::new(
                        409,
                        format!("该会话正由 Elves 占用，请确认关闭占用后再打开 {target_label}"),
                    ));
                }
                Occupancy::HarnessIdle => release = true,
                Occupancy::Free => {}
            }
        }
        if release {
            // 先复核授权，再同步关闭 Elves 对会话的占用；关闭失败时不启动终端，会话保持原样。
            authorization
                .prepare_dispatch()
                .await
                .map_err(super::authorization_error)?;
            let thread_id = identity["threadId"].as_str().expect("validated thread");
            let backend = cli_session
                .as_ref()
                .map_or("codex", |session| session.backend);
            match backend {
                "claude" => {
                    state
                        .controller
                        .engines
                        .claude()
                        .release_for_terminal(thread_id)
                        .await
                }
                "antigravity" => {
                    state
                        .controller
                        .engines
                        .antigravity()
                        .release_for_terminal(thread_id)
                        .await
                }
                "codex" => {
                    state
                        .controller
                        .engines
                        .codex()
                        .release_for_terminal(thread_id)
                        .await
                }
                _ => Ok(()),
            }
            .map_err(|error| ApiError::new(409, &format!("无法关闭会话占用：{error}")))?;
        }
        let target = target.to_owned();
        let file_probe_root = file.as_ref().map(|f| f.root.clone());
        tokio::task::spawn_blocking(move || {
            // 直接按选定 target 定位可执行文件，跨项目单文件优先按目标文件真实根目录探测。
            let probe_root = file_probe_root.as_deref().unwrap_or(&root);
            let application = application_for(
                probe_root,
                &target,
                wsl_shell.as_ref(),
                cli_session.as_ref(),
            )
            .ok_or_else(|| ApiError::new(409, "该应用已不可用，请重新选择打开方式"))?;
            Ok::<_, ApiError>((root, Some(application)))
        })
        .await
        .map_err(|_| ApiError::new(503, "无法确认工作区应用"))??
    };
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::authorization_error)?;
    // 启动前重新检测应用、复核授权；permit.commit 仅覆盖进程启动瞬间并立即释放全局授权锁，
    // 随后在锁外等待前台激活，避免最多 3 秒的窗口轮询阻塞其他并发请求的鉴权与发送。
    let outcome = tokio::task::spawn_blocking(move || {
        let pending = permit.commit(|| {
            match application {
                Some(mut application) => {
                    let launch_root = single_file_root(&root, file.as_ref()).to_path_buf();
                    application.file = file;
                    start_launch(&application, &launch_root)
                }
                None => {
                    let file_target = file.as_ref().ok_or_else(default_app_requires_file)?;
                    start_default_file(&file_target.root, file_target)
                }
            }
            .map_err(anyhow::Error::from)
        })?;
        Ok::<_, anyhow::Error>(pending.wait_foreground())
    })
    .await
    .map_err(|_| ApiError::new(503, "无法启动工作区应用"))?
    .map_err(super::authorization_error)?;
    // 用户要求打开后显示在前台且去除“未能确认切到前台/在任务栏查看”提示：
    // 仍如实回执 foreground 状态，激活未确认时不返回 warning，也不触发重复启动。
    result["foreground"] = json!(outcome.foreground);
    Ok(result)
}

#[cfg(windows)]
fn start_launch(
    application: &Application,
    root: &Path,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    windows::start_launch(application, root)
}

#[cfg(target_os = "macos")]
fn start_launch(
    application: &Application,
    root: &Path,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    macos::start_launch(application, root)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn start_launch(
    _: &Application,
    _: &Path,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    Err(ApiError::new(422, "当前服务系统不支持打开工作区应用"))
}

#[cfg(windows)]
fn start_default_file(
    root: &Path,
    file: &FileTarget,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    windows::start_default_file(root, file)
}

#[cfg(target_os = "macos")]
fn start_default_file(
    root: &Path,
    file: &FileTarget,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    macos::start_default_file(root, file)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn start_default_file(
    _: &Path,
    _: &FileTarget,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    Err(ApiError::new(422, "当前系统不支持使用系统默认应用打开文件"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn open_in_rejects_wrong_cli_before_loading_or_releasing_the_session() {
        let (_dir, auth) = crate::tests::service_dispatch_fixture().await;
        let state = WebState {
            desktop: true,
            controller: auth.controller.clone(),
            settings: Default::default(),
        };
        let error = cli_session(
            &state,
            &json!({"threadId":"other"}),
            &json!({"backend":"claude"}),
            Some("codex"),
        )
        .await
        .unwrap_err();
        assert_eq!(error.status_code(), 409);
        assert_eq!(error.message, "会话实例已变化，请重新打开菜单");
    }

    #[tokio::test]
    async fn remote_open_workspace_action_is_rejected_before_engine_lookup() {
        let (_directory, authorization) = crate::tests::service_dispatch_fixture().await;
        for payload in [
            json!({"threadId":"unknown-session","path":"src/app.ts","target":"fileManager"}),
            json!({"threadId":"unknown-session","path":"src/app.ts","target":DEFAULT_FILE_APP}),
            json!({"projectId":"project-1","target":"fileManager"}),
        ] {
            let error = authorization
                .controller
                .call_authorized("openWorkspace", payload, &authorization)
                .await
                .unwrap_err();
            let error = error.downcast_ref::<ApiError>().unwrap();
            assert_eq!(error.status_code(), 403);
            assert_eq!(error.message, DESKTOP_ONLY);
        }
    }

    #[test]
    fn file_open_in_accepts_only_identity_path_and_known_target() {
        let payload = json!({"threadId":"main","path":"src/app.ts","target":"vscode"});
        assert_eq!(validate_open(&payload).unwrap(), json!({"threadId":"main"}));
        assert_eq!(requested_file(&payload).unwrap(), Some("src/app.ts"));
        for payload in [
            json!({"threadId":"main","path":null,"target":"vscode"}),
            json!({"threadId":"main","path":"","target":"vscode"}),
            json!({"threadId":"main","path":"src/app.ts","target":"unknown"}),
            json!({"threadId":"main","path":"src/app.ts","target":"vscode","cwd":"E:/other"}),
            json!({"threadId":"main","path":"src/app.ts","target":"vscode","arguments":["--execute"]}),
            json!({"threadId":"main","target":"codexCli","permissionMode":"full-access"}),
        ] {
            assert!(validate_open(&payload).is_err(), "{payload}");
        }
        for payload in [
            json!({"threadId":"main","path":"src/app.ts","target":"wsl"}),
            json!({"threadId":"main","path":"src/app.ts","target":"codexCli"}),
            json!({"threadId":"main","path":"src/app.ts","target":"claudeCli"}),
            json!({"threadId":"main","path":"src/app.ts","target":"antigravityCli"}),
            json!({"threadId":"main","path":"src/app.ts","target":"githubDesktop"}),
            json!({"threadId":"main","path":"src/app.ts","target":"powershell"}),
            json!({"threadId":"main","path":"src/app.ts","target":"gitBash"}),
            json!({"threadId":"main","path":"src/app.ts","target":"cmder"}),
        ] {
            assert!(
                validate_open(&payload).is_err(),
                "文件级打开方式须拒绝目录/仓库/终端目标：{payload}"
            );
        }
        assert!(
            validate_open(&json!({"threadId":"main","path":"src/app.ts","target":"fileManager"}))
                .is_ok(),
            "一级在 File Explorer 打开须放行 fileManager"
        );
        assert!(validate_open(&json!({"threadId":"main","target":"vscode"})).is_ok());
        assert!(validate_open(&json!({"threadId":"main","target":"winc"})).is_ok());
        let winc_file = json!({"threadId":"main","path":"src/app.ts","target":"winc"});
        assert!(validate_open(&winc_file).is_ok());
        assert_eq!(
            validate_open(&json!({"projectId":"project-1","target":"fileManager"})).unwrap(),
            json!({"projectId":"project-1"})
        );
        for payload in [
            json!({"projectId":"project-1","target":"fileManager","cwd":"E:/other"}),
            json!({"projectId":"project-1","threadId":"main","target":"fileManager"}),
        ] {
            assert!(validate_open(&payload).is_err(), "{payload}");
        }
        assert!(
            validate_open(
                &json!({"threadId":"main","path":"./README.md","target":DEFAULT_FILE_APP})
            )
            .is_ok()
        );
        assert!(
            validate_open(
                &json!({"projectId":"fixture","path":"./README.md","target":DEFAULT_FILE_APP})
            )
            .is_ok()
        );
        for payload in [
            json!({"threadId":"main","target":DEFAULT_FILE_APP}),
            json!({"threadId":"main","path":"","target":DEFAULT_FILE_APP}),
            json!({"projectId":"fixture","target":DEFAULT_FILE_APP}),
            json!({"projectId":"fixture","path":"","target":DEFAULT_FILE_APP}),
        ] {
            assert!(validate_open(&payload).is_err(), "{payload}");
        }
    }

    #[test]
    fn open_agy_onboarding_only_accepts_antigravity_thread_id() {
        assert_eq!(
            validate_open_agy_onboarding(&json!({"threadId":"antigravity-1234"})).unwrap(),
            "antigravity-1234"
        );
        for payload in [
            json!({}),
            json!({"threadId":""}),
            json!({"threadId":"claude-1234"}),
            json!({"threadId":"codex-1234"}),
            json!({"threadId":"antigravity-agent-00000000-0000-4000-8000-000000000001__00000000-0000-4000-8000-000000000002"}),
            json!({"threadId":"antigravity-1234","executable":"cmd.exe"}),
            json!({"threadId":"antigravity-1234","cwd":"C:/"}),
        ] {
            assert!(validate_open_agy_onboarding(&payload).is_err(), "{payload}");
        }
    }

    #[test]
    fn relative_file_references_are_based_on_session_cwd_instead_of_git_root() {
        let cwd = Path::new(r"E:\repo\packages\client");
        assert_eq!(
            file_reference_path(cwd, "src/app.ts").replace('\\', "/"),
            "E:/repo/packages/client/src/app.ts"
        );
        assert_eq!(
            file_reference_path(cwd, "./README.md").replace('\\', "/"),
            "E:/repo/packages/client/README.md"
        );
        assert_eq!(
            file_reference_path(cwd, r"src\app.ts").replace('\\', "/"),
            "E:/repo/packages/client/src/app.ts"
        );
        assert_eq!(
            file_reference_path(cwd, "/home/junes/app.ts"),
            "/home/junes/app.ts"
        );
        assert!(
            file_reference_path(cwd, "../private.txt").contains("/../"),
            "不能抹掉 .. 绕过现有文件边界检查"
        );
    }

    #[test]
    fn file_open_in_targets_keep_only_editors_for_text_and_only_default_app_for_non_text() {
        let all_apps = || -> Vec<Application> {
            TARGET_SPECS
                .iter()
                .map(|spec| Application {
                    target: spec.id,
                    label: spec.label,
                    executable: PathBuf::from("nonexistent.exe"),
                    wsl_shell: None,
                    cli_session: None,
                    file: None,
                })
                .collect()
        };

        let file = Some(Path::new("example.elves_openin_unknown"));
        let text_targets = build_file_target_entries(all_apps(), true, file);
        let text_ids: Vec<&str> = text_targets
            .iter()
            .map(|item| item["target"].as_str().unwrap())
            .collect();
        assert_eq!(
            text_ids,
            vec![
                "vscode",
                DEFAULT_FILE_APP,
                "visualStudio",
                "intellij",
                "sublimeText",
                "rider",
                "winc"
            ],
            "文本文件仅保留文本编辑器与紧随 VS Code 后的 Default app，去除 File Explorer 与仓库/终端工具"
        );
        for excluded in [
            "fileManager",
            "githubDesktop",
            "gitBash",
            "cmder",
            "powershell",
            "wsl",
        ] {
            assert!(
                !text_ids.contains(&excluded),
                "文件打开方式不应包含 {excluded}"
            );
        }

        // 无 VS Code 时 Default app 置于首项
        let without_vscode: Vec<Application> = all_apps()
            .into_iter()
            .filter(|app| app.target != "vscode")
            .collect();
        let text_no_vscode = build_file_target_entries(without_vscode, true, file);
        let no_vscode_ids: Vec<&str> = text_no_vscode
            .iter()
            .map(|item| item["target"].as_str().unwrap())
            .collect();
        assert_eq!(
            no_vscode_ids,
            vec![
                DEFAULT_FILE_APP,
                "visualStudio",
                "intellij",
                "sublimeText",
                "rider",
                "winc"
            ]
        );

        // 非文本文件仅保留 Default app
        let non_text = build_file_target_entries(all_apps(), false, file);
        let non_text_ids: Vec<&str> = non_text
            .iter()
            .map(|item| item["target"].as_str().unwrap())
            .collect();
        assert_eq!(non_text_ids, vec![DEFAULT_FILE_APP]);
    }

    #[cfg(windows)]
    #[test]
    fn wsl_icon_matches_open_in_wsl_target_when_available() {
        let icon = wsl_icon();
        if let Some(exe) = windows::find_application("wsl", Path::new("")) {
            let app = Application {
                target: "wsl",
                label: "WSL",
                executable: exe,
                wsl_shell: None,
                cli_session: None,
                file: None,
            };
            let target_icon = application_icon(&app);
            assert_eq!(icon, target_icon);
            if let Some(data_url) = icon {
                assert!(data_url.starts_with("data:image/png;base64,"));
            }
        }
    }

    #[test]
    fn ui027_13_single_file_root_prefers_file_target_root() {
        let session_root = Path::new("/proj-main");
        let file_target = FileTarget {
            root: PathBuf::from(r"\\wsl.localhost\Ubuntu\home\u\proj-wsl"),
            relative: "src/app.rs".into(),
            requested: "src/app.rs".into(),
        };
        assert_eq!(
            single_file_root(session_root, Some(&file_target)),
            file_target.root.as_path()
        );
        assert_eq!(single_file_root(session_root, None), session_root);
    }
}
