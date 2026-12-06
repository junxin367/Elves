//! 本机 Harness 的工作区打开能力，不依赖 Codex App、管理器或桌面桥接。
use std::path::{Path, PathBuf};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::{ApiError, WebState};

#[cfg(windows)]
mod windows;

const DESKTOP_ONLY: &str = "仅 Elves 本机客户端支持打开工作区应用";
const DEFAULT_FILE_APP: &str = "defaultApp";

pub(super) fn available(state: &WebState, device: &super::Device) -> bool {
    // 用户要求远程 PC 和手机屏蔽宿主机应用入口；必须同时核对真实本机监听与本机授权，不能相信客户端标记。
    state.desktop && device.key_id == super::desktop::DEVICE_KEY_ID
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

#[derive(Clone, Copy, Debug)]
struct TargetSpec {
    id: &'static str,
    label: &'static str,
    file_mode: FileTargetMode,
    requires_wsl_session: bool,
    export_native_icon: bool,
}

const TARGET_SPECS: &[TargetSpec] = &[
    TargetSpec {
        id: "vscode",
        label: "VS Code",
        file_mode: FileTargetMode::FileTextEditor,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "visualStudio",
        label: "Visual Studio",
        file_mode: FileTargetMode::FileTextEditor,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    // 用户要求补齐本机 Codex 菜单中的 IDEA、WSL 和 PowerShell；前端应用 ID 列表须同步维护。
    TargetSpec {
        id: "intellij",
        label: "IntelliJ IDEA",
        file_mode: FileTargetMode::FileTextEditor,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "sublimeText",
        label: "Sublime Text",
        file_mode: FileTargetMode::FileTextEditor,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "githubDesktop",
        label: "GitHub Desktop",
        file_mode: FileTargetMode::DirOnly,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "fileManager",
        label: "File Explorer",
        file_mode: FileTargetMode::FileReveal,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "gitBash",
        label: "Git Bash",
        file_mode: FileTargetMode::DirOnly,
        requires_wsl_session: false,
        export_native_icon: true,
    },
    TargetSpec {
        id: "cmder",
        label: "Cmder",
        file_mode: FileTargetMode::DirOnly,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "rider",
        label: "Rider",
        file_mode: FileTargetMode::FileTextEditor,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "powershell",
        label: "PowerShell",
        file_mode: FileTargetMode::DirOnly,
        requires_wsl_session: false,
        export_native_icon: false,
    },
    TargetSpec {
        id: "wsl",
        label: "WSL",
        file_mode: FileTargetMode::DirOnly,
        requires_wsl_session: true,
        export_native_icon: true,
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
    wsl_session: Option<WslSession>,
    file: Option<FileTarget>,
}

#[derive(Debug)]
struct FileTarget {
    root: PathBuf,
    relative: String,
    requested: String,
}

#[derive(Debug, Clone)]
pub(super) struct WslSession {
    pub instance_id: String,
    pub distribution: String,
    pub user: String,
    pub linux_cwd: String,
    pub executable: String,
    pub arguments: Vec<String>,
    pub window_title: String,
}

/// 会话此刻由谁持有，决定“在 WSL 打开”能否直接进行。
///
/// 用户要求：别的应用已持有时不能抢占；由 Elves 自己持有时先弹窗询问是否关闭当前会话占用，
/// 确认后同步关闭 Elves 的占用再打开 WSL 里的 CLI 会话；Elves 自己的会话正在执行时不能关闭。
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
            .filter(|path| {
                !path.trim().is_empty() && path.len() <= 16 * 1024 && !path.contains('\0')
            })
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
    root: &Path,
    metadata: &Value,
    payload: &Value,
    authorization: &super::HarnessAuthorization,
) -> Result<Option<FileTarget>, ApiError> {
    let Some(requested) = requested_file(payload)? else {
        return Ok(None);
    };
    // 相对路径统一经 workspace::PathBase::SessionCwd 以当前会话工作目录解析；绝对路径及 WSL 映射沿用项目/所属引擎边界。
    let (root, relative) = super::workspace::resolve_file_target_with_base(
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
    tokio::task::spawn_blocking(move || {
        super::workspace::open_in_file_path(&file.root, &file.relative)?;
        Ok(Some(file))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法确认所选文件"))?
}

fn response(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

#[cfg(not(windows))]
fn application_for(_: &Path, _: &str, _: Option<&WslSession>) -> Option<Application> {
    None
}

#[cfg(windows)]
fn application_for(
    root: &Path,
    target: &str,
    wsl_session: Option<&WslSession>,
) -> Option<Application> {
    let spec = target_spec(target)?;
    // 用户要求 WSL 菜单只属于实际由 WSL 实例执行且可恢复的当前对话，不能靠项目目录或本机装有 wsl.exe 判定。
    if spec.requires_wsl_session && wsl_session.is_none() {
        return None;
    }
    windows::find_application(spec.id, root).map(|executable| Application {
        target: spec.id,
        label: spec.label,
        executable,
        wsl_session: spec
            .requires_wsl_session
            .then(|| wsl_session.cloned())
            .flatten(),
        file: None,
    })
}

#[cfg(not(windows))]
fn applications(_: &Path, _: Option<&WslSession>) -> Vec<Application> {
    Vec::new()
}

#[cfg(windows)]
fn applications(root: &Path, wsl_session: Option<&WslSession>) -> Vec<Application> {
    TARGET_SPECS
        .iter()
        .filter_map(|spec| application_for(root, spec.id, wsl_session))
        .collect()
}

#[cfg(windows)]
fn application_icon(application: &Application) -> Option<String> {
    // 用户要求 Git 与 WSL 显示已安装程序自身图标；仅传 PNG 数据，不公开安装路径。
    target_spec(application.target)
        .is_some_and(|spec| spec.export_native_icon)
        .then(|| windows::icon_data(&application.executable))
        .flatten()
}

#[cfg(not(windows))]
fn application_icon(_: &Application) -> Option<String> {
    None
}

async fn wsl_session(
    state: &WebState,
    identity: &Value,
    metadata: &Value,
) -> Result<Option<(WslSession, Occupancy)>, ApiError> {
    let Some(thread_id) = identity["threadId"].as_str() else {
        return Ok(None);
    };
    // 用户要求本机 Claude 会话在 Open in 菜单中隐藏 WSL 项，保留 VS Code / PowerShell / 文件资源管理器等本机目录打开，
    // 本期不做本机终端 `claude --resume` 接管；仅 WSL Claude（`claude:wsl:*`）展示 WSL 终端会话入口。
    if metadata["backend"] != "claude"
        || !metadata["instanceId"]
            .as_str()
            .is_some_and(|id| id.starts_with("claude:wsl:"))
    {
        return Ok(None);
    }
    let session = state
        .controller
        .claude
        .open_in_session(thread_id)
        .await
        .map_err(|error| ApiError::new(409, &format!("无法确认 WSL 会话：{error}")))?;
    if let Some((session, _)) = &session
        && (metadata["instanceId"] != session.instance_id
            || metadata["wslDistribution"] != session.distribution
            || metadata["wslUser"] != session.user
            || metadata["linuxCwd"] != session.linux_cwd)
    {
        return Err(ApiError::new(409, "WSL 会话实例已变化，请重新打开菜单"));
    }
    Ok(session)
}

fn build_file_target_entries(apps: Vec<Application>, is_text_like: bool, include_default_app: bool) -> Vec<Value> {
    let mut targets: Vec<Value> = if is_text_like {
        apps.into_iter()
            .filter(|app| {
                target_spec(app.target)
                    .is_some_and(|spec| spec.file_mode == FileTargetMode::FileTextEditor)
            })
            .map(|app| {
                let mut value = json!({"target": app.target, "label": app.label, "available": true});
                if let Some(icon) = application_icon(&app) {
                    value["icon"] = json!(icon);
                }
                value
            })
            .collect()
    } else {
        Vec::new()
    };
    if include_default_app {
        // 用户要求仅在正文/文件/变更右键的打开方式添加此项；按 Codex App 放在 VS Code 之后，缺少 VS Code（或非文本文件）时置于首项。
        let index = targets
            .iter()
            .position(|item| item["target"] == "vscode")
            .map_or(0, |index| index + 1);
        targets.insert(
            index,
            json!({"target": DEFAULT_FILE_APP, "label": "Default app", "available": true}),
        );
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
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let identity = identity(&payload, false)?;
    let (root, metadata) = super::workspace_file_context(state, &identity, &authorization).await?;
    let file = resolve_file(&root, &metadata, &payload, &authorization).await?;
    // 用户要求文件/变更列表与会话正文共用同款右键菜单，新建页按 projectId 指定文件时同样经 resolve_file 校验边界后提供 Default app。
    let include_default_app = cfg!(windows) && file.is_some();
    // 文件级「打开方式」已去除 WSL 终端入口，仅目录/会话级菜单才探测 WSL 占用状态，避免 WSL 会话波动阻断文件打开方式。
    let (wsl_session, occupancy) = if file.is_none() {
        match wsl_session(state, &identity, &metadata).await? {
            Some((session, occupancy)) => (Some(session), Some(occupancy)),
            None => (None, None),
        }
    } else {
        (None, None)
    };
    let result = tokio::task::spawn_blocking(move || -> Result<Value, ApiError> {
        let targets: Vec<_> = if let Some(file_target) = file.as_ref() {
            // 文件右键菜单：按真实内容区分文本类与非文本类，只列适用打开程序；目录/会话/项目菜单走下方 else 保持全量应用不变。
            let is_text_like =
                super::workspace::file_open_in_is_text(&file_target.root, &file_target.relative)?;
            build_file_target_entries(applications(&root, None), is_text_like, include_default_app)
        } else {
            applications(&root, wsl_session.as_ref())
                .into_iter()
                .map(|app| {
                    let mut value =
                        json!({"target": app.target, "label": app.label, "available": true});
                    if let Some(icon) = application_icon(&app) {
                        value["icon"] = json!(icon);
                    }
                    if target_spec(app.target).is_some_and(|spec| spec.requires_wsl_session)
                        && let Some(occupancy) = occupancy
                    {
                        // 网页据此决定直接打开、先弹窗确认关闭 Elves 的占用，还是提示已被其他应用占用；启动时服务端会再次核对。
                        value["occupancy"] = json!(occupancy.as_str());
                    }
                    value
                })
                .collect()
        };
        // 只公开应用 ID、名称、程序图标 PNG 和原生确认的目录，不向网页暴露安装路径。
        let mut value = json!({"ok": true, "root": display_path(&root), "targets": targets});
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
    let authorization = state
        .controller
        .authorization(device, Some("openWorkspace"));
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
    let file = resolve_file(&root, &metadata, &payload, authorization).await?;
    let mut result = json!({"ok": true, "root": display_path(&root), "target": target});
    if let Some(file) = &file {
        result["path"] = json!(file.requested);
    }
    let (root, application) = if target == DEFAULT_FILE_APP {
        // 文件关联由 Windows 在打开原文件时决定，不探测其他应用，也不涉及 WSL 会话恢复。
        (root, None)
    } else {
        // 仅声明 requires_wsl_session 的目标探测 WSL 会话身份与外部占用，避免其他目标被 WSL 会话波动误拦 409。
        let needs_wsl_session = target_spec(target).is_some_and(|spec| spec.requires_wsl_session);
        let (wsl_session, occupancy) = if needs_wsl_session {
            match wsl_session(&state, &identity, &metadata).await? {
                Some((session, occupancy)) => (Some(session), Some(occupancy)),
                None => (None, None),
            }
        } else {
            (None, None)
        };
        let mut release = false;
        if needs_wsl_session
            && let Some(occupancy) = occupancy
        {
            // 用户要求：已被其他应用打开的会话不能抢占；Elves 自己占用时必须先经用户确认再关闭，旧网页不带确认也不会被静默释放。
            match occupancy {
                Occupancy::External => {
                    return Err(ApiError::new(
                        409,
                        "该会话已在另一个应用中打开，请先在那边关闭会话，或在会话输入区点“关闭其他占用”",
                    ));
                }
                Occupancy::HarnessBusy => {
                    return Err(ApiError::new(
                        409,
                        "会话正在执行任务，无法关闭占用。请先停止任务或等待完成后再打开 WSL",
                    ));
                }
                Occupancy::HarnessIdle if payload["releaseHarness"] != true => {
                    return Err(ApiError::new(
                        409,
                        "该会话正由 Elves 占用，请确认关闭占用后再打开 WSL",
                    ));
                }
                Occupancy::HarnessIdle => release = true,
                Occupancy::Free => {}
            }
        }
        if release {
            // 先复核授权，再同步关闭 Elves 对会话的占用；关闭失败时不启动 WSL，会话保持原样。
            authorization
                .prepare_dispatch()
                .await
                .map_err(super::authorization_error)?;
            let thread_id = identity["threadId"].as_str().expect("validated thread");
            state
                .controller
                .claude
                .release_for_terminal(thread_id)
                .await
                .map_err(|error| ApiError::new(409, &format!("无法关闭会话占用：{error}")))?;
        }
        let target = target.to_owned();
        tokio::task::spawn_blocking(move || {
            // 直接按选定 target 定位可执行文件，避免打开资源管理器时额外扫描全部 IDE 与终端安装目录。
            let application = application_for(&root, &target, wsl_session.as_ref())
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
                    application.file = file;
                    start_launch(&application, &root)
                }
                None => start_default_file(
                    &root,
                    file.as_ref().ok_or_else(default_app_requires_file)?,
                ),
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

fn display_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned()
    }
}

#[cfg(windows)]
fn start_launch(
    application: &Application,
    root: &Path,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    windows::start_launch(application, root)
}

#[cfg(not(windows))]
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

#[cfg(not(windows))]
fn start_default_file(
    _: &Path,
    _: &FileTarget,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    Err(ApiError::new(
        422,
        "仅 Windows 支持使用系统默认应用打开文件",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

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
            assert_eq!(error.code, 403);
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
        ] {
            assert!(validate_open(&payload).is_err(), "{payload}");
        }
        for payload in [
            json!({"threadId":"main","path":"src/app.ts","target":"wsl"}),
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
                    wsl_session: None,
                    file: None,
                })
                .collect()
        };

        let text_targets = build_file_target_entries(all_apps(), true, true);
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
                "rider"
            ],
            "文本文件仅保留文本编辑器与紧随 VS Code 后的 Default app，去除 File Explorer 与仓库/终端工具"
        );
        for excluded in ["fileManager", "githubDesktop", "gitBash", "cmder", "powershell", "wsl"] {
            assert!(!text_ids.contains(&excluded), "文件打开方式不应包含 {excluded}");
        }

        // 无 VS Code 时 Default app 置于首项
        let without_vscode: Vec<Application> = all_apps()
            .into_iter()
            .filter(|app| app.target != "vscode")
            .collect();
        let text_no_vscode = build_file_target_entries(without_vscode, true, true);
        let no_vscode_ids: Vec<&str> = text_no_vscode
            .iter()
            .map(|item| item["target"].as_str().unwrap())
            .collect();
        assert_eq!(
            no_vscode_ids,
            vec![DEFAULT_FILE_APP, "visualStudio", "intellij", "sublimeText", "rider"]
        );

        // 非文本文件仅保留 Default app
        let non_text = build_file_target_entries(all_apps(), false, true);
        let non_text_ids: Vec<&str> = non_text
            .iter()
            .map(|item| item["target"].as_str().unwrap())
            .collect();
        assert_eq!(non_text_ids, vec![DEFAULT_FILE_APP]);
    }
}
