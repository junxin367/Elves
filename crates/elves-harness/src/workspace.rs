//! 根据会话后端确认的工作目录，提供只读文件和多仓库 Git 视图。
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::fs::{File, Metadata};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use axum::Json;
use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use elves_core::paths::safe_relative_path;
use elves_core::strip_verbatim_prefix;
use futures_util::{StreamExt, stream};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use super::{ApiError, HarnessAuthorization, WebState};

mod fs_policy;
pub(crate) mod html_preview;
pub(crate) mod index_service;
pub(super) mod live;
pub(crate) mod path_security;
pub(super) mod preview;

use fs_policy::{
    EntryTarget, StrictWorkspacePathKind, canonical_target_allowed, classify_entry, open_local,
    probe_strict_workspace_kind, resolve_branch_dir, safe_local_path, tracked_local_target,
};
pub(crate) use index_service::WorkspaceIndexService;
use path_security::{PathAccessPolicy, is_potentially_sensitive_relative};

const MAX_STATUS_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILES: usize = 2_000;
const MAX_PATHS_EXIST_BATCH: usize = 64;
const MAX_REQUESTED_PATH_BYTES: usize = 16 * 1024;
const PATHS_EXIST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_DIFF_BYTES: usize = 4 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 8 * 1024;
const MAX_SAFE_DIRECTORY_BYTES: usize = 64 * 1024;
const MAX_SAFE_DIRECTORIES: usize = 256;
const SAFE_DIRECTORY_CACHE_TTL: Duration = Duration::from_secs(5);
// 用户要求优化会话右键菜单「引用」项判断速度：为 resolve_workspace_root 增加带本地 .git 与规范路径核验的短期内存缓存，
// 避免每次 /api/workspace/file-capabilities 或 paths-exist 探测重复拉起 git rev-parse --show-toplevel 子进程。
const WORKSPACE_ROOT_CACHE_TTL: Duration = Duration::from_secs(30);
const WORKSPACE_ROOT_CACHE_MAX_ENTRIES: usize = 128;
// 桌面端文件右键依次触发 file-capabilities 与 open-in-targets；按 (路径, 长度, 修改时间) 短期缓存磁盘分类结果，
// 消除第二次重复打开文件读头判型的磁盘 IO，文件任何改动都会因 len/modified 变化立即失效。
const DISK_FILE_CAPS_CACHE_TTL: Duration = Duration::from_secs(15);
const DISK_FILE_CAPS_CACHE_MAX_ENTRIES: usize = 256;
const GIT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(40);
// 多仓库按目录发现，最多扫描 2 万个目录、10 万个目录项或 5 秒；
// 用户要求变更列表最多同时读取 6 个仓库；完整列表限 1 万项，避免大工作区拖垮手机与电脑端。
const MAX_REPOSITORIES: usize = 256;
const MAX_REPOSITORY_DIRECTORIES: usize = 20_000;
const MAX_REPOSITORY_ENTRIES: usize = 100_000;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(30);
// 用户选择方案 A：行内 `@` 工作区文件/目录模糊检索常量与缓存预算。
const MENTION_SEARCH_DEFAULT_LIMIT: usize = 60;
const MENTION_SEARCH_MAX_LIMIT: usize = 100;
const MENTION_SEARCH_REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const MENTION_INDEX_BUILD_TIMEOUT: Duration = Duration::from_secs(4);
const MENTION_SCAN_MIN_TIMEOUT: Duration = Duration::from_millis(1_500);
const MENTION_GIT_LS_TIMEOUT: Duration = Duration::from_millis(3_500);
const MENTION_GIT_STATUS_TIMEOUT: Duration = Duration::from_millis(1_200);
#[cfg(test)]
const MAX_MENTION_BFS_DIRECTORIES: usize = 15_000;
#[cfg(test)]
const MAX_MENTION_INDEX_ENTRIES: usize = 80_000;
const MAX_WORKSPACE_FILES: usize = 10_000;
const REPOSITORY_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(5);
const REPOSITORY_LIST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangeEntry {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    status: String,
    section: String,
}

struct Snapshot {
    files: Vec<ChangeEntry>,
    truncated: bool,
}

struct Repository {
    root: PathBuf,
    head: Option<String>,
    authorization: HarnessAuthorization,
}

#[derive(Clone)]
struct WorkspaceRepositories {
    root: PathBuf,
    paths: Vec<String>,
    truncated: bool,
}

struct GitOutput {
    bytes: Vec<u8>,
    stderr: Vec<u8>,
    success: bool,
    exit_code: Option<i32>,
    truncated: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct SafeDirectoryCacheKey {
    home: Option<OsString>,
    userprofile: Option<OsString>,
    xdg_config_home: Option<OsString>,
    global_stamps: Vec<Option<(u64, Option<SystemTime>)>>,
}

struct SafeDirectoryCache {
    key: SafeDirectoryCacheKey,
    loaded_at: Instant,
    entries: Vec<String>,
}

static SAFE_DIRECTORY_CACHE: OnceLock<tokio::sync::Mutex<Option<SafeDirectoryCache>>> =
    OnceLock::new();

#[derive(Clone, PartialEq, Eq)]
struct GitMarkerFingerprint {
    is_dir: bool,
    len: u64,
    modified: Option<SystemTime>,
}

#[derive(Clone)]
struct WorkspaceRootCacheEntry {
    root: PathBuf,
    canonical_cwd: PathBuf,
    is_git_repo: bool,
    git_marker: Option<GitMarkerFingerprint>,
    loaded_at: Instant,
}

static WORKSPACE_ROOT_CACHE: OnceLock<std::sync::Mutex<HashMap<PathBuf, WorkspaceRootCacheEntry>>> =
    OnceLock::new();

#[derive(Clone, PartialEq, Eq, Hash)]
struct DiskFileCapsCacheKey {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

#[derive(Clone)]
struct DiskFileCapsCacheEntry {
    caps: preview::DiskFileCapabilities,
    loaded_at: Instant,
}

static DISK_FILE_CAPS_CACHE: OnceLock<
    std::sync::Mutex<HashMap<DiskFileCapsCacheKey, DiskFileCapsCacheEntry>>,
> = OnceLock::new();

#[derive(Clone, Debug, PartialEq, Eq)]
struct Blob {
    oid: String,
    mode: String,
    size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    size: u64,
    modified: Option<SystemTime>,
    resolved_path: Option<PathBuf>,
}

/// 变更或文件单侧内容的强类型分类：将普通文件字节、Git 120000 符号链接目标路径文本、
/// 缺失与不支持对象在类型层隔离，避免扩展名检测误把符号链接目标当图片/SVG 解析。
enum SideKind {
    Absent,
    RegularFile { bytes: Vec<u8>, truncated: bool },
    SymlinkTarget { target: Vec<u8>, truncated: bool },
    Unsupported,
}

struct Side {
    size: u64,
    kind: SideKind,
    stamp: Option<FileStamp>,
}

impl Side {
    fn absent() -> Self {
        Self {
            size: 0,
            kind: SideKind::Absent,
            stamp: None,
        }
    }

    fn unsupported() -> Self {
        Self {
            size: 0,
            kind: SideKind::Unsupported,
            stamp: None,
        }
    }

    fn regular(size: u64, bytes: Vec<u8>, truncated: bool, stamp: Option<FileStamp>) -> Self {
        Self {
            size,
            kind: SideKind::RegularFile { bytes, truncated },
            stamp,
        }
    }

    fn symlink_target(size: u64, target: Vec<u8>, truncated: bool) -> Self {
        Self {
            size,
            kind: SideKind::SymlinkTarget { target, truncated },
            stamp: None,
        }
    }

    fn exists(&self) -> bool {
        !matches!(self.kind, SideKind::Absent)
    }

    fn is_truncated(&self) -> bool {
        matches!(
            self.kind,
            SideKind::RegularFile {
                truncated: true,
                ..
            } | SideKind::SymlinkTarget {
                truncated: true,
                ..
            }
        )
    }

    fn is_unsupported(&self) -> bool {
        matches!(self.kind, SideKind::Unsupported)
    }

    fn is_symlink_target(&self) -> bool {
        matches!(self.kind, SideKind::SymlinkTarget { .. })
    }

    fn bytes(&self) -> &[u8] {
        match &self.kind {
            SideKind::RegularFile { bytes, .. } => bytes,
            SideKind::SymlinkTarget { target, .. } => target,
            SideKind::Absent | SideKind::Unsupported => &[],
        }
    }

    fn into_bytes(self) -> Vec<u8> {
        match self.kind {
            SideKind::RegularFile { bytes, .. } => bytes,
            SideKind::SymlinkTarget { target, .. } => target,
            SideKind::Absent | SideKind::Unsupported => Vec::new(),
        }
    }

    fn public(&self, image: bool, path: &str) -> Value {
        let (mime, data_url) = match &self.kind {
            SideKind::Absent => (None, None),
            SideKind::Unsupported => (Some("application/octet-stream"), None),
            SideKind::SymlinkTarget { target, truncated } => {
                let mime = if !*truncated && is_text(target) {
                    "text/plain"
                } else {
                    "application/octet-stream"
                };
                (Some(mime), None)
            }
            SideKind::RegularFile { bytes, truncated } => {
                let svg = svg_preview_bytes(path, bytes);
                let mime = raster_mime(bytes)
                    .or_else(|| raster_extension_mime(path))
                    .or_else(|| svg.map(|_| "image/svg+xml"))
                    .unwrap_or(if !*truncated && is_text(bytes) {
                        "text/plain"
                    } else {
                        "application/octet-stream"
                    });
                let data_url = if image && !*truncated {
                    if let Some(mime) = raster_mime(bytes) {
                        Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
                    } else {
                        svg.map(|raw| format!("data:image/svg+xml;base64,{}", STANDARD.encode(raw)))
                    }
                } else {
                    None
                };
                (Some(mime), data_url)
            }
        };
        json!({
            "exists": self.exists(),
            "mime": mime,
            "size": self.size,
            "dataUrl": data_url,
        })
    }
}

struct ChangeSides {
    before_blob: Option<Blob>,
    after_blob: Option<Blob>,
    tracked_file: bool,
    before: Side,
    after: Side,
}

// 用户要求（UI-005）：变更右键菜单与变更详情页共用同一套变更两侧分类真源，
// 确保“可否打开差异预览”的探测与实际 Git 差异渲染永不漂移。
enum ChangeDiffClass {
    Unsupported(&'static str),
    ImagePreview,
    ImageUnsupported(&'static str),
    Binary(&'static str),
    TextTooLarge(&'static str),
    TextDiff,
}

impl ChangeDiffClass {
    fn can_preview(&self) -> bool {
        matches!(self, Self::ImagePreview | Self::TextDiff)
    }
}

fn classify_change_sides(
    before: &Side,
    after: &Side,
    old_path: &str,
    path: &str,
) -> ChangeDiffClass {
    // Git 120000 符号链接侧在类型上属于 SideKind::SymlinkTarget，不按图片/SVG 扩展名做魔数或 SVG 安全校验。
    let symlink_diff = before.is_symlink_target() || after.is_symlink_target();
    let image = !symlink_diff
        && [(before, old_path), (after, path)]
            .iter()
            .any(|(side, p)| raster_mime(side.bytes()).is_some() || raster_extension(p));
    let svg = !symlink_diff
        && [(before, old_path), (after, path)]
            .iter()
            .any(|(side, p)| svg_preview_bytes(p, side.bytes()).is_some());
    let unsafe_svg = !symlink_diff
        && [(before, old_path), (after, path)].iter().any(|(side, p)| {
            is_svg_path(p)
                && matches!(
                    &side.kind,
                    SideKind::RegularFile {
                        bytes,
                        truncated: false
                    } if svg_preview_bytes(p, bytes).is_none()
                )
        });
    let truncated = before.is_truncated() || after.is_truncated();
    if !before.exists() && !after.exists() {
        ChangeDiffClass::Unsupported("该变更两侧均不存在可预览的文件内容。")
    } else if before.is_unsupported() || after.is_unsupported() {
        ChangeDiffClass::Unsupported("目录、子模块和操作系统特殊文件不提供差异预览。")
    } else if unsafe_svg {
        ChangeDiffClass::Unsupported("SVG 包含不安全内容，暂不提供预览。")
    } else if svg {
        if truncated {
            ChangeDiffClass::ImageUnsupported("图片超过每侧 4 MiB 的预览上限，仅显示类型和大小。")
        } else {
            ChangeDiffClass::ImagePreview
        }
    } else if image {
        if truncated {
            ChangeDiffClass::ImageUnsupported("图片超过每侧 4 MiB 的预览上限，仅显示类型和大小。")
        } else if [before, after]
            .iter()
            .any(|side| side.exists() && raster_mime(side.bytes()).is_none())
        {
            ChangeDiffClass::ImageUnsupported(
                "文件内容不是受支持的 PNG、JPEG、GIF、WebP 或 ICO 图片。",
            )
        } else {
            ChangeDiffClass::ImagePreview
        }
    } else if truncated {
        ChangeDiffClass::Unsupported(
            "文件超过每侧 4 MiB 的读取上限，不生成内容预览，仅显示类型和大小；请在电脑端查看完整差异。",
        )
    } else if !is_text(before.bytes()) || !is_text(after.bytes()) {
        ChangeDiffClass::Binary("该资源为二进制文件，无法显示文本差异。")
    } else if before.size > MAX_TEXT_BYTES as u64 || after.size > MAX_TEXT_BYTES as u64 {
        ChangeDiffClass::TextTooLarge(
            "文本超过每侧 4 MiB 的差异上限，不生成文本差异，仅显示类型和大小；请在电脑端查看完整差异。",
        )
    } else {
        ChangeDiffClass::TextDiff
    }
}

/// 从工作区读请求中解析并剥离可选 `passive` 标记，避免触发 `http_api::workspace_identity` 未知键拦截。
pub(super) fn take_passive_flag(payload: &mut Value) -> Result<Option<bool>, ApiError> {
    let Some(obj) = payload.as_object_mut() else {
        return Ok(None);
    };
    match obj.remove("passive") {
        None => Ok(None),
        Some(Value::Bool(flag)) => Ok(Some(flag)),
        Some(_) => Err(ApiError::new(400, "工作区唤醒策略参数无效")),
    }
}

/// 按是否被动恢复/后台扫描选择 WSL 唤醒策略（OPT-046 1-c1）：
/// - 被动恢复、静默复核与后台扫描统一 `RequireRunning`（Stopped 零唤醒）；
/// - 用户主动浏览、刷新或 `@` 检索使用 `AllowWake(UserExplicitWorkspaceRead)`。
pub(super) fn workspace_wake_policy(passive: bool) -> crate::wsl_gateway::WakePolicy {
    if passive {
        crate::wsl_gateway::WakePolicy::RequireRunning
    } else {
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
        )
    }
}

pub(super) fn wsl_stopped_api_error(err: crate::wsl_gateway::WslStoppedError) -> ApiError {
    ApiError::new(
        503,
        format!("WSL 发行版 {} 当前已停止，暂不自动唤醒", err.distro),
    )
}

/// 对工作区根 `cwd` 与可选请求路径执行 9P UNC 唤醒门控（非 WSL UNC 路径零开销放行）。
pub(super) async fn check_workspace_wsl_paths(
    cwd: &Path,
    extra_requested: Option<&str>,
    policy: crate::wsl_gateway::WakePolicy,
) -> Result<(), crate::wsl_gateway::WslStoppedError> {
    crate::wsl_gateway::guard_wsl_unc_path(cwd, policy).await?;
    if let Some(raw) = extra_requested.filter(|s| !s.is_empty()) {
        crate::wsl_gateway::guard_wsl_unc_path(Path::new(raw), policy).await?;
    }
    Ok(())
}

async fn authorize_workspace_passive_policy(
    state: &WebState,
    device: crate::Device,
    payload: &mut Value,
    default_passive: bool,
) -> Result<(HarnessAuthorization, crate::wsl_gateway::WakePolicy), ApiError> {
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let explicit_passive = take_passive_flag(payload)?;
    let wake_policy = workspace_wake_policy(explicit_passive.unwrap_or(default_passive));
    Ok((authorization, wake_policy))
}

async fn wsl_stopped_offline_response(
    authorization: &HarnessAuthorization,
    if_revision: Option<&str>,
    fallback: Value,
) -> Result<Value, ApiError> {
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    if let Some(rev) = if_revision {
        return Ok(json!({
            "ok": true,
            "notModified": true,
            "revision": rev,
            "wslStopped": true,
            "offline": true,
        }));
    }
    Ok(fallback)
}

pub(super) async fn context_value(
    state: &WebState,
    device: crate::Device,
    mut payload: Value,
) -> Result<Value, ApiError> {
    // 用户确认（OPT-046 1-c1）：新建页分支轮询属于被动读取，默认 RequireRunning 绝不唤醒停机 WSL。
    let (authorization, wake_policy) =
        authorize_workspace_passive_policy(state, device, &mut payload, true).await?;
    // 新建会话只读取所选项目的真实分支；继续由原生项目身份确定目录，不接受客户端传入 cwd。
    let cwd =
        super::workspace_context_with_policy(state, &payload, &authorization, wake_policy).await?;
    if let Err(stopped) = check_workspace_wsl_paths(&cwd, None, wake_policy).await {
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        let root_text = strip_verbatim_prefix(&cwd, false)
            .to_string_lossy()
            .replace('\\', "/");
        return Ok(json!({
            "ok": true,
            "root": root_text,
            "git": {"branch": null, "detachedHead": null, "unavailable": true},
            "wslStopped": true,
            "offline": true,
            "message": format!("WSL 发行版 {} 当前已停止，暂不自动唤醒", stopped.distro),
        }));
    }
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let root = resolve_workspace_root_with_policy(cwd, &authorization, wake_policy).await?;
        let git = branch_metadata(&root, &authorization).await;
        let root_text = strip_verbatim_prefix(&root, false)
            .to_string_lossy()
            .replace('\\', "/");
        Ok::<_, ApiError>(json!({"ok": true, "root": root_text, "git": git}))
    })
    .await
    .map_err(|_| ApiError::new(504, "读取项目分支超时，请稍后重试"))??;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(result)
}

pub(super) async fn context(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(context_value(&state, device, payload).await?))
}

pub(super) async fn changes_value(
    state: &WebState,
    device: crate::Device,
    mut payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let explicit_passive = take_passive_flag(&mut payload)?;
    let if_revision = requested_revision(&payload)?;
    let all_repositories = match payload.get("allRepositories") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(ApiError::new(400, "多仓库读取选项无效")),
    };
    let (live, fresh) = live_options(&payload)?;
    // 用户确认（OPT-046 1-c1 / MUST-3）：前端 `buildLiveBody` 在首次主动点击“变更”按钮（无 `ifRevision`）
    // 时也携带 `live: true`，因此默认仅当 `!fresh && if_revision.is_some()` 才判定为被动静默复核（走 RequireRunning）；
    // 首次无缓存主动打开（`ifRevision == None`）与手动刷新（`fresh == true`）走 AllowWake(UserExplicitWorkspaceRead)。
    let passive = explicit_passive.unwrap_or(!fresh && if_revision.is_some());
    let wake_policy = workspace_wake_policy(passive);
    let cwd =
        super::workspace_context_with_policy(state, &payload, &authorization, wake_policy).await?;
    if let Err(stopped) = check_workspace_wsl_paths(&cwd, None, wake_policy).await {
        return wsl_stopped_offline_response(
            &authorization,
            if_revision,
            json!({
                "ok": true,
                "files": [],
                "truncated": false,
                "wslStopped": true,
                "offline": true,
                "message": format!(
                    "WSL 发行版 {} 当前已停止，暂不自动唤醒；点击刷新可唤醒并读取变更",
                    stopped.distro
                ),
            }),
        )
        .await;
    }
    let cache_scope = if authorization.is_desktop_channel() {
        "desktop"
    } else {
        "remote"
    };
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        if live {
            let root = resolve_workspace_root_with_policy(cwd.clone(), &authorization, wake_policy)
                .await?;
            return state
                .controller
                .workspace
                .changes()
                .read(
                    root.clone(),
                    format!("{cache_scope}:list:{all_repositories}"),
                    fresh,
                    std::sync::Arc::downgrade(&state.controller),
                    || async {
                        if all_repositories {
                            state
                                .controller
                                .workspace
                                .changes()
                                .repositories(root, wake_policy)
                                .await?
                                .listing(&authorization)
                                .await
                        } else {
                            read_changes(cwd, false, &authorization).await
                        }
                    },
                )
                .await;
        }
        // 新页面显式请求多仓库；旧页面仍接收单仓库格式，避免同名文件被旧客户端错配预览。
        read_changes(cwd, all_repositories, &authorization).await
    })
    .await
    .map_err(|_| ApiError::new(504, "读取 Git 变更超时，请稍后刷新"))??;
    let result = live_revision_payload(result, if_revision)?;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(result)
}

pub(super) async fn changes(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(changes_value(&state, device, payload).await?))
}

async fn read_changes(
    cwd: PathBuf,
    all: bool,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    if all {
        WorkspaceRepositories::discover(cwd, authorization)
            .await?
            .listing(authorization)
            .await
    } else {
        Repository::discover(cwd, authorization.clone())
            .await?
            .listing()
            .await
    }
}

fn live_options(payload: &Value) -> Result<(bool, bool), ApiError> {
    let flag = |key| match payload.get(key) {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        _ => Err(ApiError::new(400, "变更刷新选项无效")),
    };
    Ok((flag("live")?, flag("fresh")?))
}

fn live_revision_payload(mut result: Value, revision: Option<&str>) -> Result<Value, ApiError> {
    // 监听信息不参与内容版本，监听重建或定时核对不能让相同内容重新渲染。
    let mut metadata = serde_json::Map::new();
    for key in ["watchId", "watchVersion", "watchDirty", "watchIntervalMs"] {
        if let Some(value) = result.as_object_mut().and_then(|o| o.remove(key)) {
            metadata.insert(key.into(), value);
        }
    }
    let mut result = revision_payload(result, revision)?;
    if let Some(obj) = result.as_object_mut() {
        obj.extend(metadata);
    }
    Ok(result)
}

pub(super) async fn change_value(
    state: &WebState,
    device: crate::Device,
    mut payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let explicit_passive = take_passive_flag(&mut payload)?;
    let if_revision = requested_revision(&payload)?;
    let repository = match payload.get("repository") {
        None => None,
        Some(Value::String(path)) if path.is_empty() || safe_relative_path(path) => {
            Some(path.clone())
        }
        Some(_) => return Err(ApiError::new(400, "仓库路径无效，请从变更列表重新选择")),
    };
    let path = payload
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| safe_relative_path(path))
        .ok_or_else(|| ApiError::new(400, "文件路径无效，请从变更列表重新选择"))?
        .to_owned();
    let section = payload
        .get("section")
        .and_then(Value::as_str)
        .filter(|section| matches!(*section, "staged" | "unstaged" | "untracked"))
        .ok_or_else(|| ApiError::new(400, "变更分区无效"))?
        .to_owned();
    let (live, fresh) = live_options(&payload)?;
    // 用户确认（OPT-046 1-c1 / MUST-3）：git diff 首次无缓存主动点击（无 `ifRevision`）即使带 `live: true`
    // 也走 AllowWake；仅 `!fresh && if_revision.is_some()` 或显式 `passive: true` 才走 RequireRunning 零唤醒。
    let passive = explicit_passive.unwrap_or(!fresh && if_revision.is_some());
    let wake_policy = workspace_wake_policy(passive);
    let cwd =
        super::workspace_context_with_policy(state, &payload, &authorization, wake_policy).await?;
    if let Err(stopped) = check_workspace_wsl_paths(&cwd, None, wake_policy).await {
        return wsl_stopped_offline_response(
            &authorization,
            if_revision,
            json!({
                "ok": true,
                "kind": "unsupported",
                "path": path,
                "section": section,
                "wslStopped": true,
                "offline": true,
                "message": format!(
                    "WSL 发行版 {} 当前已停止，暂不自动唤醒；点击刷新可唤醒并查看差异",
                    stopped.distro
                ),
            }),
        )
        .await;
    }
    let cache_scope = if authorization.is_desktop_channel() {
        "desktop"
    } else {
        "remote"
    };
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let live_root = if live {
            Some(
                resolve_workspace_root_with_policy(cwd.clone(), &authorization, wake_policy)
                    .await?,
            )
        } else {
            None
        };
        let key =
            serde_json::to_string(&(cache_scope, "detail", &repository, &section, &path)).unwrap();
        let read = || async {
            let workspace_root = if repository.is_some() {
                Some(
                    resolve_workspace_root_with_policy(cwd.clone(), &authorization, wake_policy)
                        .await?,
                )
            } else {
                None
            };
            let repo = if let (Some(root), Some(path)) = (&workspace_root, &repository) {
                repository_in_workspace(root, path, &authorization).await?
            } else {
                Repository::discover(cwd, authorization.clone()).await?
            };
            let snapshot = repo.snapshot().await?;
            let entry = snapshot
                .files
                .into_iter()
                .find(|entry| entry.path == path && entry.section == section)
                .ok_or_else(|| ApiError::new(409, "该文件的变更状态已更新，请刷新变更列表"))?;
            let mut detail = repo.detail(&entry).await?;
            detail["git"] = branch_metadata(&repo.root, &authorization).await;
            if let Some(root) = workspace_root {
                detail["root"] = json!(root.to_string_lossy());
                detail["repository"] = json!(repository);
            }
            Ok::<_, ApiError>(detail)
        };
        if let Some(root) = live_root {
            state
                .controller
                .workspace
                .changes()
                .read(
                    root,
                    key,
                    fresh,
                    std::sync::Arc::downgrade(&state.controller),
                    read,
                )
                .await
        } else {
            read().await
        }
    })
    .await
    .map_err(|_| ApiError::new(504, "读取文件差异超时，请稍后重试"))??;
    let result = live_revision_payload(result, if_revision)?;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(result)
}

pub(super) async fn change(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(change_value(&state, device, payload).await?))
}

pub(super) async fn files_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    browse_workspace_value(state, device, payload, false).await
}

pub(super) async fn file_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    browse_workspace_value(state, device, payload, true).await
}

pub(super) async fn files(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(
        browse_workspace_value(&state, device, payload, false).await?,
    ))
}

pub(super) async fn file(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(
        browse_workspace_value(&state, device, payload, true).await?,
    ))
}

pub(super) async fn open_browser(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    // 用户要求统一收口宿主机应用唤醒边界（P0-4）：系统默认浏览器打开与 Open in 一致，仅向 Elves 本机客户端开放。
    if !super::open_in::available(&state, &device) {
        return Err(ApiError::new(
            403,
            "仅 Elves 本机客户端支持调用系统默认浏览器打开文件",
        ));
    }
    let authorization = state.authorization(device, Some("openFileInBrowser"));
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let requested = payload
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| is_valid_requested_path(path))
        .ok_or_else(|| ApiError::new(400, "文件路径无效"))?
        .to_owned();
    let path_base = parse_path_base(&payload)?;
    let mut identity = payload.clone();
    if let Some(obj) = identity.as_object_mut() {
        obj.remove("pathBase");
    }
    let (cwd, context) = super::workspace_file_context(&state, &identity, &authorization).await?;
    let target = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (root, path, _) = resolve_file_target_with_registered_projects(
            &state,
            cwd,
            &context,
            &requested,
            false,
            path_base,
            &authorization,
        )
        .await?;
        let policy = PathAccessPolicy::for_workspace_request(
            &state,
            Some(&context),
            Some(&root),
            &authorization,
        )
        .await;
        policy
            .run_blocking(move || local_browser_file_url(&root, &path))
            .await
            .map_err(|_| ApiError::new(503, "无法确认项目文件路径"))?
    })
    .await
    .map_err(|_| ApiError::new(504, "确认项目文件超时，请重试"))??;
    // 浏览器启动是本机操作：沿用设备及只读策略，启动前再次核对授权，不读取文件正文或重试打开；
    // permit.commit 仅覆盖浏览器启动瞬间并立即释放全局授权锁，随后在锁外等待浏览器窗口激活。
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::authorization_error)?;
    let outcome = tokio::task::spawn_blocking(move || {
        let pending =
            permit.commit(|| start_system_browser(&target).map_err(anyhow::Error::from))?;
        Ok::<_, anyhow::Error>(pending.wait_foreground())
    })
    .await
    .map_err(|_| ApiError::new(503, "无法启动系统默认浏览器"))?
    .map_err(super::authorization_error)?;
    Ok(no_store(
        json!({"ok": true, "foreground": outcome.foreground}),
    ))
}

fn local_browser_file_url(root: &Path, requested: &str) -> Result<reqwest::Url, ApiError> {
    let relative = project_relative_path(root, requested, false)?;
    // 复用文件预览的根目录与本机/同 WSL 目标校验；只取原文件地址，不写临时副本或受 4 MiB 预览限制。
    let mut file =
        open_local(root, &relative)?.ok_or_else(|| ApiError::new(404, "文件不存在或已被删除"))?;
    // 服务端二次兜底：禁止慢网兜底菜单或 Markdown 预览页右键通过 file:// 拉起含脚本/外链的不安全 SVG。
    if is_svg_path(&relative) {
        let mut bytes = Vec::new();
        file.by_ref()
            .take(MAX_IMAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ApiError::new(503, "无法读取 SVG 文件"))?;
        if bytes.len() > MAX_IMAGE_BYTES || svg_preview_bytes(&relative, &bytes).is_none() {
            return Err(ApiError::new(
                422,
                "SVG 包含不安全内容或超出安全预算，暂不支持在浏览器中打开",
            ));
        }
    }
    let clean_target = strip_verbatim_prefix(&root.join(relative), false);
    reqwest::Url::from_file_path(clean_target)
        .map_err(|_| ApiError::new(422, "无法转换本地文件地址"))
}

pub(super) fn open_in_file_path(root: &Path, relative: &str) -> Result<PathBuf, ApiError> {
    // 正文 Open in 只使用同一会话允许读取的原文件；复用已打开句柄与本机/同 WSL 目标校验，不读取或复制正文。
    let _file =
        open_local(root, relative)?.ok_or_else(|| ApiError::new(404, "文件不存在或已被删除"))?;
    Ok(root.join(relative))
}

fn probe_disk_file_cached(
    file: &mut File,
    root: &Path,
    relative: &str,
) -> Result<preview::DiskFileCapabilities, ApiError> {
    let cache_key = safe_local_path(root, relative).ok().and_then(|resolved| {
        let meta = file.metadata().ok()?;
        Some(DiskFileCapsCacheKey {
            path: resolved,
            len: meta.len(),
            modified: meta.modified().ok(),
        })
    });
    if let Some(key) = &cache_key {
        let cache = DISK_FILE_CAPS_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let guard = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = guard.get(key)
            && entry.loaded_at.elapsed() < DISK_FILE_CAPS_CACHE_TTL
        {
            return Ok(entry.caps);
        }
    }
    let caps = preview::probe_disk_file(file, relative)?;
    if let Some(key) = cache_key {
        let cache = DISK_FILE_CAPS_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let mut guard = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, existing| existing.loaded_at.elapsed() < DISK_FILE_CAPS_CACHE_TTL);
        if guard.len() >= DISK_FILE_CAPS_CACHE_MAX_ENTRIES
            && !guard.contains_key(&key)
            && let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, value)| value.loaded_at)
                .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest_key);
        }
        guard.insert(
            key,
            DiskFileCapsCacheEntry {
                caps,
                loaded_at: Instant::now(),
            },
        );
    }
    Ok(caps)
}

// 用户要求（UI-005）：文件级「打开方式」按真实内容区分文本类与非文本类，复用同一份能力探测，不另写后缀表。
pub(super) fn file_open_in_is_text(root: &Path, relative: &str) -> Result<bool, ApiError> {
    let mut file =
        open_local(root, relative)?.ok_or_else(|| ApiError::new(404, "文件不存在或已被删除"))?;
    Ok(probe_disk_file_cached(&mut file, root, relative)?.is_text_like)
}

fn empty_file_capabilities() -> Value {
    json!({
        "ok": true,
        "exists": false,
        "canPreview": false,
        "canOpenBrowserDesktop": false,
        "canOpenBrowserAndroid": false,
        "canReveal": false,
        "canOpenIn": false,
        "openInCategory": "none",
        "size": null,
    })
}

fn probe_disk_capabilities_json(root: &Path, relative: &str) -> Result<Value, ApiError> {
    // 用户要求直接预览目录路径时展示目录列表：目录（含符号链接目录）支持预览，但不开放浏览器/应用打开或按文件定位。
    if let Ok(resolved) = safe_local_path(root, relative)
        && let Ok(metadata) = std::fs::metadata(&resolved)
        && metadata.is_dir()
    {
        return Ok(json!({
            "ok": true,
            "exists": true,
            "kind": "directory",
            "canPreview": true,
            "canOpenBrowserDesktop": false,
            "canOpenBrowserAndroid": false,
            "canReveal": false,
            "canOpenIn": false,
            "openInCategory": "none",
            "size": null,
        }));
    }
    match open_local(root, relative) {
        Ok(Some(mut file)) => {
            let caps = probe_disk_file_cached(&mut file, root, relative)?;
            Ok(json!({
                "ok": true,
                "exists": true,
                "kind": "file",
                "canPreview": caps.can_preview,
                "canOpenBrowserDesktop": caps.can_open_browser_desktop,
                "canOpenBrowserAndroid": caps.can_open_browser_android,
                "canReveal": true,
                "canOpenIn": true,
                "openInCategory": if caps.is_text_like { "text" } else { "nonText" },
                "size": caps.size,
            }))
        }
        Ok(None) => Ok(empty_file_capabilities()),
        Err(error) if matches!(error.status_code(), 403 | 404 | 422) => {
            Ok(empty_file_capabilities())
        }
        Err(error) => Err(error),
    }
}

// 用户要求（UI-005）：会话、文件与变更三处右键菜单按真实能力隐藏不适用项。
// 本只读接口返回对象能力布尔值（不返回正文或本机路径），变更项同时区分“Git 差异预览能力”与“磁盘原件访问能力”。
pub(super) async fn file_capabilities_value(
    state: &WebState,
    device: crate::Device,
    mut payload: Value,
) -> Result<Value, ApiError> {
    let (authorization, wake_policy) =
        authorize_workspace_passive_policy(state, device, &mut payload, true).await?;
    let obj = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "文件能力查询参数无效"))?;
    if obj.keys().any(|key| {
        !matches!(
            key.as_str(),
            "threadId" | "projectId" | "path" | "kind" | "section" | "repository" | "pathBase"
        )
    }) {
        return Err(ApiError::new(400, "文件能力查询包含不支持的参数"));
    }
    let kind = match obj.get("kind") {
        None => "file",
        Some(Value::String(value)) if matches!(value.as_str(), "file" | "change") => value.as_str(),
        Some(_) => return Err(ApiError::new(400, "文件能力查询类型无效")),
    };
    if kind == "file" && (obj.contains_key("section") || obj.contains_key("repository")) {
        return Err(ApiError::new(400, "文件能力查询包含不支持的参数"));
    }
    if kind == "change" && obj.contains_key("pathBase") {
        return Err(ApiError::new(400, "变更能力查询不支持 pathBase 参数"));
    }
    let path_base = parse_path_base(&payload)?;
    let requested = obj
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| is_valid_requested_path(path))
        .ok_or_else(|| ApiError::new(400, "文件路径无效"))?
        .to_owned();
    let mut identity = serde_json::Map::new();
    if let Some(value) = obj.get("threadId") {
        identity.insert("threadId".into(), value.clone());
    }
    if let Some(value) = obj.get("projectId") {
        identity.insert("projectId".into(), value.clone());
    }
    let identity = Value::Object(identity);
    // 统一在 kind 分流前先核验会话/项目身份参数，避免 kind=change + 非法相对路径跳过身份校验返回 200。
    super::workspace_identity(&identity)?;

    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        if kind == "change" {
            let section = obj
                .get("section")
                .and_then(Value::as_str)
                .filter(|value| matches!(*value, "staged" | "unstaged" | "untracked"))
                .ok_or_else(|| ApiError::new(400, "变更分区无效"))?
                .to_owned();
            let repository = match obj.get("repository") {
                None => None,
                Some(Value::String(value)) if value.is_empty() || safe_relative_path(value) => {
                    Some(value.clone())
                }
                Some(_) => return Err(ApiError::new(400, "仓库路径无效")),
            };
            if !safe_relative_path(&requested) {
                return Ok::<_, ApiError>(empty_file_capabilities());
            }
            let cwd =
                super::workspace_context_with_policy(state, &identity, &authorization, wake_policy)
                    .await?;
            if check_workspace_wsl_paths(&cwd, None, wake_policy)
                .await
                .is_err()
            {
                let mut offline = empty_file_capabilities();
                offline["wslStopped"] = json!(true);
                offline["offline"] = json!(true);
                return Ok::<_, ApiError>(offline);
            }
            let repo = match async {
                if let Some(repo_path) = &repository {
                    let workspace_root =
                        resolve_workspace_root_with_policy(cwd, &authorization, wake_policy)
                            .await?;
                    repository_in_workspace(&workspace_root, repo_path, &authorization).await
                } else {
                    Repository::discover(cwd, authorization.clone()).await
                }
            }
            .await
            {
                Ok(repo) => repo,
                Err(error) if matches!(error.status_code(), 403 | 404 | 409 | 422) => {
                    return Ok::<_, ApiError>(empty_file_capabilities());
                }
                Err(error) => return Err(error),
            };
            let repo_root = repo.root.clone();
            let rel = requested.clone();
            let policy = PathAccessPolicy::for_workspace_request(
                state,
                None,
                Some(&repo.root),
                &authorization,
            )
            .await;
            // 并行执行 Git 差异可预览判定与磁盘原件能力探测，缩短变更项右键响应耗时。
            let (preview_res, disk_res) = tokio::join!(
                repo.change_can_preview(&requested, &section),
                policy.run_blocking(move || probe_disk_capabilities_json(&repo_root, &rel))
            );
            let can_preview = match preview_res {
                Ok(value) => value,
                Err(error) if matches!(error.status_code(), 403 | 404 | 409 | 422) => false,
                Err(error) => return Err(error),
            };
            let mut disk = disk_res.map_err(|_| ApiError::new(503, "无法确认文件能力"))??;
            // 变更列表的「打开文件 / 独立窗口打开」取决于 Git 差异可读性（文本或图片 <= 4 MiB），
            // 与磁盘原件是否存在及原件自身格式能力分开计算。
            disk["canPreview"] = json!(can_preview);
            return Ok(disk);
        }

        let (cwd, context) = super::workspace_file_context_with_policy(
            state,
            &identity,
            &authorization,
            wake_policy,
        )
        .await?;
        if check_workspace_wsl_paths(&cwd, Some(&requested), wake_policy)
            .await
            .is_err()
        {
            let mut offline = empty_file_capabilities();
            offline["wslStopped"] = json!(true);
            offline["offline"] = json!(true);
            return Ok(offline);
        }
        let (root, relative, outside_workspace) =
            match resolve_file_target_with_registered_projects_policy(
                state,
                FileTargetResolveRequest {
                    cwd,
                    context: &context,
                    requested: &requested,
                    allow_root: false,
                    base: path_base,
                    authorization: &authorization,
                    wake_policy,
                },
            )
            .await
            {
                Ok(target) => target,
                // 含 .. 越界、.git、工作区根路径、WSL 越界等均统一返回无可用磁盘能力，避免前端回退到乐观静态规则。
                Err(error) if matches!(error.status_code(), 400 | 403 | 404 | 422) => {
                    return Ok(empty_file_capabilities());
                }
                Err(error) => return Err(error),
            };
        let rel_for_quote = relative.clone();
        let policy = PathAccessPolicy::for_workspace_request(
            state,
            Some(&context),
            Some(&root),
            &authorization,
        )
        .await;
        let mut caps = policy
            .run_blocking(move || probe_disk_capabilities_json(&root, &relative))
            .await
            .map_err(|_| ApiError::new(503, "无法确认文件能力"))??;
        if let Some(obj) = caps.as_object_mut() {
            // OPT-011：向右键菜单权威透出工作区内外边界与工作区根相对路径（项目外严禁返回路径防泄漏），
            // 解决 Git 子目录会话正文链接相对路径基准错位及目录/文件区分问题。
            obj.insert("outsideWorkspace".into(), json!(outside_workspace));
            if !outside_workspace
                && obj.get("exists") == Some(&Value::Bool(true))
                && !rel_for_quote.is_empty()
            {
                obj.insert("workspaceRelativePath".into(), json!(rel_for_quote));
            }
        }
        Ok(caps)
    })
    .await
    .map_err(|_| ApiError::new(504, "确认文件能力超时"))??;
    let mut result = result;
    // Android 内置浏览器读取路由 GET /api/workspace/view/{threadId}/{path} 仅支持已有会话，新建页（无 threadId）不可用。
    if identity.get("threadId").is_none() {
        result["canOpenBrowserAndroid"] = json!(false);
    }
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(result)
}

pub(super) async fn file_capabilities(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(
        file_capabilities_value(&state, device, payload).await?,
    ))
}

fn is_absolute_workspace_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let bytes = normalized.as_bytes();
    normalized.starts_with('/')
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'/')
}

struct CancelGuard(Arc<AtomicBool>);

impl Drop for CancelGuard {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

enum ClassifiedPathExistTarget {
    Workspace(String),
    ExternalAbsolute(String),
    Invalid,
}

fn classify_paths_exist_targets(
    cwd: &Path,
    workspace_root: &Path,
    unique_paths: Vec<String>,
    path_base: PathBase,
) -> (Vec<(String, ClassifiedPathExistTarget)>, bool) {
    let mut classified = Vec::with_capacity(unique_paths.len());
    let mut needs_harness_roots = false;
    for requested in unique_paths {
        let effective = match path_base {
            PathBase::WorkspaceRoot => requested.clone(),
            PathBase::SessionCwd => resolve_relative_against_cwd(cwd, &requested),
        };
        let target = match project_relative_path(workspace_root, &effective, false) {
            Ok(relative) => ClassifiedPathExistTarget::Workspace(relative),
            Err(error) if error.status_code() == 403 && is_absolute_workspace_path(&effective) => {
                needs_harness_roots = true;
                ClassifiedPathExistTarget::ExternalAbsolute(effective)
            }
            Err(_) => ClassifiedPathExistTarget::Invalid,
        };
        classified.push((requested, target));
    }
    (classified, needs_harness_roots)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PathsExistRequest {
    #[serde(default, rename = "threadId")]
    pub thread_id: Option<Value>,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<Value>,
    #[serde(default)]
    pub paths: Option<Value>,
    #[serde(default, rename = "pathBase")]
    pub path_base: Option<Value>,
    #[serde(default, rename = "includeDirectories")]
    pub include_directories: bool,
}

#[cfg(test)]
fn evaluate_paths_exist_batch(
    workspace_root: &Path,
    harness_roots: Vec<PathBuf>,
    classified: Vec<(String, ClassifiedPathExistTarget)>,
    // 本机客户端可查看本机任意位置的文件（见 local_unrestricted_target），正文里的外部绝对路径据此确认存在；其他设备为 false。
    local_unrestricted: bool,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<serde_json::Map<String, Value>, ApiError> {
    evaluate_paths_exist_batch_with_options(
        workspace_root,
        harness_roots,
        classified,
        local_unrestricted,
        false,
        None,
        cancelled,
        deadline,
    )
    .map(|(results, _)| results)
}

#[allow(clippy::too_many_arguments)]
fn evaluate_paths_exist_batch_with_options(
    workspace_root: &Path,
    harness_roots: Vec<PathBuf>,
    classified: Vec<(String, ClassifiedPathExistTarget)>,
    // 本机客户端可查看本机任意位置的文件（见 local_unrestricted_target），正文里的外部绝对路径据此确认存在；其他设备为 false。
    local_unrestricted: bool,
    include_directories: bool,
    hot_snapshot: Option<&index_service::WorkspaceSnapshot>,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<
    (
        serde_json::Map<String, Value>,
        serde_json::Map<String, Value>,
    ),
    ApiError,
> {
    // 惰性规范化：仅当批次内实际出现未命中 `WorkspaceSnapshot` 内存快路径的目标时才首次调用 `canonicalize`，
    // 避免常规热命中批次在每次调用时无谓损耗多次磁盘元数据系统调用。
    let mut raw_harness_roots = Some(harness_roots);
    let mut prepared_harness_roots: Option<Vec<(PathBuf, Option<PathBuf>)>> = None;
    let mut canonical_workspace_root: Option<Option<PathBuf>> = None;
    let active_policy = path_security::current_thread_policy();
    let root_denied =
        !active_policy.is_desktop() && active_policy.denies_lexical_path(workspace_root);
    let root_overlaps_state_dir = active_policy.root_overlaps_state_dir(workspace_root);

    let mut map = serde_json::Map::with_capacity(classified.len());
    let mut kinds = if include_directories {
        serde_json::Map::with_capacity(classified.len())
    } else {
        serde_json::Map::new()
    };
    for (requested, target) in classified {
        if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
            return Err(ApiError::new(503, "路径存在性校验超时，请稍后重试"));
        }
        if include_directories {
            if !root_denied
                && !root_overlaps_state_dir
                && let ClassifiedPathExistTarget::Workspace(ref relative) = target
                && let Some(entry) =
                    hot_snapshot.and_then(|snapshot| snapshot.lookup_relative(relative))
                && entry.is_within_workspace()
                && !entry.is_symlink()
                && !is_potentially_sensitive_relative(relative)
            {
                let kind_label = if entry.is_dir() { "directory" } else { "file" };
                map.insert(requested.clone(), Value::Bool(true));
                kinds.insert(requested, Value::String(kind_label.to_owned()));
                continue;
            }
            let kind = match target {
                ClassifiedPathExistTarget::Workspace(relative) => {
                    if root_denied {
                        None
                    } else {
                        let canon_opt = canonical_workspace_root.get_or_insert_with(|| {
                            std::fs::canonicalize(workspace_root)
                                .ok()
                                .filter(|canon| canon.is_dir())
                        });
                        canon_opt.as_deref().and_then(|canon_root| {
                            probe_strict_workspace_kind(workspace_root, canon_root, &relative)
                        })
                    }
                }
                ClassifiedPathExistTarget::ExternalAbsolute(_)
                | ClassifiedPathExistTarget::Invalid => None,
            };
            match kind {
                Some(StrictWorkspacePathKind::File) => {
                    map.insert(requested.clone(), Value::Bool(true));
                    kinds.insert(requested, Value::String("file".to_owned()));
                }
                Some(StrictWorkspacePathKind::Directory) => {
                    map.insert(requested.clone(), Value::Bool(true));
                    kinds.insert(requested, Value::String("directory".to_owned()));
                }
                None => {
                    map.insert(requested, Value::Bool(false));
                }
            }
            continue;
        }
        let exists = match target {
            ClassifiedPathExistTarget::Workspace(relative) => {
                if root_denied {
                    false
                } else if !root_overlaps_state_dir
                    && let Some(entry) =
                        hot_snapshot.and_then(|snapshot| snapshot.lookup_relative(&relative))
                    && !entry.is_symlink()
                    && entry.is_within_workspace()
                    && !is_potentially_sensitive_relative(&relative)
                {
                    !entry.is_dir()
                } else {
                    open_local(workspace_root, &relative).is_ok_and(|file| file.is_some())
                }
            }
            ClassifiedPathExistTarget::ExternalAbsolute(effective) => {
                let roots = prepared_harness_roots.get_or_insert_with(|| {
                    prepare_harness_roots_lazy(raw_harness_roots.take().unwrap_or_default())
                });
                let mut matched = false;
                for (raw_root, canonical_root) in roots.iter() {
                    match project_relative_path(raw_root, &effective, false) {
                        Ok(relative) => {
                            if let Some(canonical) = canonical_root {
                                matched = open_local(canonical, &relative)
                                    .is_ok_and(|file| file.is_some());
                            }
                            break;
                        }
                        Err(error) if error.status_code() == 403 => continue,
                        Err(_) => break,
                    }
                }
                if !matched && local_unrestricted {
                    let unc_allowed = crate::wsl_gateway::guard_wsl_unc_path_sync(
                        Path::new(&effective),
                        crate::wsl_gateway::WakePolicy::RequireRunning,
                    )
                    .is_ok();
                    if unc_allowed {
                        matched = local_unrestricted_target(workspace_root, &effective)
                            .and_then(|(root, name)| open_local(&root, &name))
                            .is_ok_and(|file| file.is_some());
                    }
                }
                matched
            }
            ClassifiedPathExistTarget::Invalid => false,
        };
        map.insert(requested, Value::Bool(exists));
    }
    Ok((map, kinds))
}

fn prepare_harness_roots_lazy(roots: Vec<PathBuf>) -> Vec<(PathBuf, Option<PathBuf>)> {
    roots
        .into_iter()
        .map(|raw_root| {
            // OPT-046：paths-exist 属于被动校验，访问 WSL UNC 引擎根前必须先经 RequireRunning 9P 门控。
            let canonical = if crate::wsl_gateway::guard_wsl_unc_path_sync(
                &raw_root,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .is_err()
            {
                None
            } else {
                std::fs::canonicalize(&raw_root).ok().filter(|canon| {
                    canon.is_dir() && is_allowed_local_or_same_wsl(&raw_root, canon)
                })
            };
            (raw_root, canonical)
        })
        .collect()
}

/// 纯内存零线程切换短路：当整批 `paths-exist` 目标全部命中新鲜 `WorkspaceSnapshot`（或明确属于 `Invalid`）时直接返回，
/// 省去 `spawn_blocking` 线程调度与任何文件系统系统调用。
fn try_resolve_paths_exist_all_hot(
    classified: &[(String, ClassifiedPathExistTarget)],
    include_directories: bool,
    snapshot: &index_service::WorkspaceSnapshot,
) -> Option<(
    serde_json::Map<String, Value>,
    serde_json::Map<String, Value>,
)> {
    let mut map = serde_json::Map::with_capacity(classified.len());
    let mut kinds = if include_directories {
        serde_json::Map::with_capacity(classified.len())
    } else {
        serde_json::Map::new()
    };
    for (requested, target) in classified {
        match target {
            ClassifiedPathExistTarget::Workspace(relative) => {
                let entry = snapshot.lookup_relative(relative)?;
                if entry.is_symlink()
                    || !entry.is_within_workspace()
                    || is_potentially_sensitive_relative(relative)
                {
                    return None;
                }
                if include_directories {
                    let kind_label = if entry.is_dir() { "directory" } else { "file" };
                    map.insert(requested.clone(), Value::Bool(true));
                    kinds.insert(requested.clone(), Value::String(kind_label.to_owned()));
                } else {
                    map.insert(requested.clone(), Value::Bool(!entry.is_dir()));
                }
            }
            ClassifiedPathExistTarget::ExternalAbsolute(_) if include_directories => {
                map.insert(requested.clone(), Value::Bool(false));
            }
            ClassifiedPathExistTarget::ExternalAbsolute(_) => return None,
            ClassifiedPathExistTarget::Invalid => {
                map.insert(requested.clone(), Value::Bool(false));
            }
        }
    }
    Some((map, kinds))
}

// 用户选择方案 2：正文隐式文件引用批量存在性校验接口（只读），避免把无协议网址、示例路径或不存在的外部路径误标为本地文件链接。
// 严格复用工作区根与所属引擎目录边界及 open_local 重解析点/常规文件校验，仅返回 path -> bool 布尔映射，不返回正文或本机路径；
// 并通过有界排队信号量（将工作区根、引擎目录探测与阻塞磁盘检查一并限流，避免 429 触发前端 3 倍重试与全站线路熔断）、
// Drop 取消守卫及 15s deadline 防止大批量或并发取消造成阻塞池放大。
pub(super) async fn paths_exist_value(
    state: &WebState,
    device: crate::Device,
    mut payload: Value,
) -> Result<Value, ApiError> {
    let (authorization, wake_policy) =
        authorize_workspace_passive_policy(state, device, &mut payload, true).await?;
    let obj = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "路径存在性查询参数无效"))?;
    if obj.keys().any(|key| {
        !matches!(
            key.as_str(),
            "threadId" | "projectId" | "paths" | "pathBase" | "includeDirectories"
        )
    }) {
        return Err(ApiError::new(400, "路径存在性查询包含不支持的参数"));
    }
    let req: PathsExistRequest = serde_json::from_value(payload)
        .map_err(|_| ApiError::new(400, "路径存在性查询参数无效"))?;
    let path_base = parse_path_base_value(req.path_base.as_ref())?;
    let include_directories = req.include_directories;
    let raw_paths = req
        .paths
        .as_ref()
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty() && items.len() <= MAX_PATHS_EXIST_BATCH)
        .ok_or_else(|| ApiError::new(400, "待校验路径列表无效或超过单次上限"))?;
    let mut unique_paths = Vec::with_capacity(raw_paths.len());
    let mut seen = HashSet::with_capacity(raw_paths.len());
    for item in raw_paths {
        let path = item
            .as_str()
            .filter(|value| is_valid_requested_path(value))
            .ok_or_else(|| ApiError::new(400, "待校验路径包含无效项"))?;
        if seen.insert(path.to_owned()) {
            unique_paths.push(path.to_owned());
        }
    }
    let mut identity = serde_json::Map::new();
    if let Some(value) = req.thread_id {
        identity.insert("threadId".into(), value);
    }
    if let Some(value) = req.project_id {
        identity.insert("projectId".into(), value);
    }
    let identity = Value::Object(identity);
    super::workspace_identity(&identity)?;

    let deadline = Instant::now() + PATHS_EXIST_TIMEOUT;
    let (results, kinds) =
        tokio::time::timeout(PATHS_EXIST_TIMEOUT, async {
            // 先获取有界排队许可再执行 git/WSL/磁盘探测；排队超时或通道关闭时返回应用层 503，
            // 避免返回 429 触发前端 WS->HTTP->次通道 3 倍重试及全站线路 15-60s 熔断。
            let permit = state
                .controller
                .workspace
                .acquire_paths_exist_slot()
                .await
                .map_err(|_| ApiError::new(503, "路径存在性校验繁忙，请稍后重试"))?;
            let (cwd, context) = super::workspace_file_context_with_policy(
                state,
                &identity,
                &authorization,
                wake_policy,
            )
            .await?;
            if check_workspace_wsl_paths(&cwd, None, wake_policy)
                .await
                .is_err()
            {
                let mut map = serde_json::Map::with_capacity(unique_paths.len());
                for requested in unique_paths {
                    map.insert(requested, Value::Bool(false));
                }
                return Ok::<_, ApiError>((map, serde_json::Map::new()));
            }
            let workspace_root =
                match resolve_workspace_root_with_policy(cwd.clone(), &authorization, wake_policy)
                    .await
                {
                    Ok(root) => root,
                    // 对齐 resolve_file_target_with_base / file_capabilities_value：工作区根不可解析时直接返回全 false，绝不落入引擎目录。
                    Err(error) if matches!(error.status_code(), 403 | 404 | 422) => {
                        let mut map = serde_json::Map::with_capacity(unique_paths.len());
                        for requested in unique_paths {
                            map.insert(requested, Value::Bool(false));
                        }
                        return Ok::<_, ApiError>((map, serde_json::Map::new()));
                    }
                    // Git 10s 超时归口为应用层 503，在 HTTP 路径命中 featureReadFailure，避免慢仓库触发次通道重试与全站线路熔断。
                    Err(error) if error.status_code() == 504 => {
                        return Err(ApiError::new(503, error.message));
                    }
                    Err(error) => return Err(error),
                };
            let (classified, needs_harness_roots) =
                classify_paths_exist_targets(&cwd, &workspace_root, unique_paths, path_base);
            let current_topo = state
                .controller
                .workspace
                .changes()
                .current_topology(&workspace_root)
                .await;
            let hot_snapshot = state
                .controller
                .workspace
                .path_index()
                .peek_fresh(&workspace_root, current_topo);
            let policy = PathAccessPolicy::for_workspace_request(
                state,
                Some(&context),
                Some(&workspace_root),
                &authorization,
            )
            .await;
            let root_denied = !policy.is_desktop() && policy.denies_lexical_path(&workspace_root);
            let root_overlaps_state_dir = policy.root_overlaps_state_dir(&workspace_root);
            if !root_denied
                && !root_overlaps_state_dir
                && let Some(ref snapshot) = hot_snapshot
                && let Some(resolved) =
                    try_resolve_paths_exist_all_hot(&classified, include_directories, snapshot)
            {
                return Ok::<_, ApiError>(resolved);
            }
            // 工作区已解析成功时，引擎目录查询（含 WSL 子进程探测）严格沿用 wake_policy（被动 paths-exist 为 RequireRunning 零唤醒），
            // 任意失败均降级为空列表，避免单条外部示例路径毒死整批工作区文件。
            let harness_roots = if needs_harness_roots && !include_directories {
                super::preferences::harness_file_roots_with_policy(&context, wake_policy)
                    .await
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let cancelled = Arc::new(AtomicBool::new(false));
            let _cancel_guard = CancelGuard(cancelled.clone());
            let local_unrestricted = is_local_desktop(&authorization);
            policy
                .run_blocking(move || {
                    let _permit = permit;
                    evaluate_paths_exist_batch_with_options(
                        &workspace_root,
                        harness_roots,
                        classified,
                        local_unrestricted,
                        include_directories,
                        hot_snapshot.as_ref(),
                        &cancelled,
                        deadline,
                    )
                })
                .await
                .map_err(|_| ApiError::new(503, "无法确认路径存在性"))?
        })
        .await
        .map_err(|_| ApiError::new(503, "路径存在性校验超时，请稍后重试"))??;

    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    if include_directories {
        Ok(json!({
            "ok": true,
            "results": results,
            "kinds": kinds,
        }))
    } else {
        Ok(json!({
            "ok": true,
            "results": results,
        }))
    }
}

pub(super) async fn paths_exist(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(paths_exist_value(&state, device, payload).await?))
}

fn start_system_browser(
    target: &reqwest::Url,
) -> Result<crate::desktop_launch::PendingForeground, ApiError> {
    use crate::desktop_launch::{
        ForegroundPolicy, LaunchAction, LaunchError, LaunchRequest, start_visible_app,
    };

    // 用户要求统一治理 Harness 唤醒外部程序逻辑：使用共享 desktop_launch 启动系统默认浏览器并前置窗口，
    // 原文件仍以 file:// 地址单独传入，保留既有只读/授权/重解析点校验，不走内置浏览器或临时副本。
    start_visible_app(&LaunchRequest {
        action: LaunchAction::DefaultBrowserUrl {
            url: target.as_str().to_owned(),
        },
        foreground_policy: ForegroundPolicy::BrowserOrSingleInstanceFallback,
        title_hint: None,
    })
    .map_err(|error| match error {
        LaunchError::UnsupportedPlatform(message) => ApiError::new(501, message),
        LaunchError::InvalidUrl(message) => ApiError::new(422, message),
        LaunchError::DefaultBrowserUnavailable(message) => ApiError::new(503, message),
        LaunchError::NoFileAssociation(message) => ApiError::new(503, message),
        LaunchError::LaunchFailed(_) => {
            ApiError::new(503, "无法启动系统默认浏览器，请检查其安装状态")
        }
    })
}

/// 为无缓存的只读静态/预览响应写入统一安全头（`no-store`、`nosniff`、`no-referrer`），
/// 由 Android `workspace::view` 与本机桌面端 `workspace::html_preview` 共用单一真源。
pub(super) fn apply_no_store_safe_headers(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
}

pub(super) async fn view(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath((thread_id, requested)): AxumPath<(String, String)>,
) -> Result<Response, ApiError> {
    if !matches!(thread_id.len(), 1..=120)
        || !thread_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(ApiError::new(400, "会话标识无效"));
    }
    if requested.is_empty() || requested.len() > 16 * 1024 {
        return Err(ApiError::new(400, "文件路径无效"));
    }
    let device = super::authorized(&state, &headers).await?;
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let payload = json!({"threadId": thread_id});
    let (cwd, context) = super::workspace_file_context(&state, &payload, &authorization).await?;
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (root, path, _) = resolve_file_target_with_registered_projects(
            &state,
            cwd,
            &context,
            &requested,
            false,
            PathBase::WorkspaceRoot,
            &authorization,
        )
        .await?;
        let policy = PathAccessPolicy::for_workspace_request(
            &state,
            Some(&context),
            Some(&root),
            &authorization,
        )
        .await;
        policy
            .run_blocking(move || {
                let side = read_local(&root, &path)?;
                if !side.exists() {
                    return Err(ApiError::new(404, "文件不存在或已被删除"));
                }
                if side.is_unsupported() {
                    return Err(ApiError::new(
                        422,
                        "目录或操作系统特殊文件不能在浏览器中打开",
                    ));
                }
                if side.is_truncated() {
                    return Err(ApiError::new(413, "文件超过 4 MiB，暂不提供浏览器打开"));
                }
                Ok((path, side.into_bytes()))
            })
            .await
            .map_err(|_| ApiError::new(503, "读取项目文件失败"))?
    })
    .await
    .map_err(|_| ApiError::new(504, "读取项目文件超时，请重试"))??;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let (path, bytes) = result;
    let (content_type, html) = browser_file_mime(&path, &bytes);
    let mut response = Response::new(Body::from(bytes));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    apply_no_store_safe_headers(headers);
    if html {
        // 安卓浏览器需要渲染文件自带的样式和脚本；此专用策略经全局中间件原样保留，
        // 同时保留独立来源沙箱与禁止嵌套、连接和提交的边界，不向文件开放工作区身份。
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "sandbox allow-scripts; default-src 'self' data: blob:; \
                 style-src 'self' 'unsafe-inline' data:; \
                 script-src 'self' 'unsafe-inline' 'unsafe-eval'; \
                 img-src 'self' data: blob:; font-src 'self' data:; \
                 connect-src 'none'; frame-src 'none'; object-src 'none'; \
                 base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
            ),
        );
    } else if content_type == "image/svg+xml" {
        // 非 HTML 的可激活文档（SVG/XML）必须显式带无脚本沙箱 CSP，杜绝回落到含 script-src 'self' 的全局应用策略触发同源 XSS。
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
            ),
        );
    } else {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("sandbox; default-src 'none'; frame-ancestors 'none'"),
        );
    }
    Ok(response)
}

async fn browse_workspace_value(
    state: &WebState,
    device: crate::Device,
    mut payload: Value,
    content: bool,
) -> Result<Value, ApiError> {
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let explicit_passive = take_passive_flag(&mut payload)?;
    let revision = requested_revision(&payload)?;
    let requested = payload.get("path").and_then(Value::as_str).unwrap_or("");
    let query = payload
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let include_ignored = match payload.get("includeIgnored") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(ApiError::new(400, "文件搜索条件无效")),
    };
    if payload.get("path").is_some_and(|value| !value.is_string()) || requested.len() > 16 * 1024 {
        return Err(ApiError::new(400, "文件路径无效"));
    }
    if payload.get("query").is_some_and(|value| !value.is_string()) || query.len() > 256 {
        return Err(ApiError::new(400, "文件搜索条件无效"));
    }
    let (_, fresh) = live_options(&payload)?;
    let passive = if fresh {
        false
    } else {
        explicit_passive.unwrap_or(revision.is_some() && query.trim().is_empty())
    };
    let wake_policy = workspace_wake_policy(passive);
    let (cwd, context) =
        super::workspace_file_context_with_policy(state, &payload, &authorization, wake_policy)
            .await?;
    if let Err(stopped) = check_workspace_wsl_paths(&cwd, Some(requested), wake_policy).await {
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        if let Some(rev) = revision {
            return Ok(json!({
                "ok": true,
                "notModified": true,
                "revision": rev,
                "wslStopped": true,
                "offline": true,
            }));
        }
        return Ok(if content {
            json!({
                "ok": true,
                "kind": "unsupported",
                "path": requested,
                "truncated": false,
                "wslStopped": true,
                "offline": true,
                "message": format!(
                    "WSL 发行版 {} 当前已停止，暂不自动唤醒；点击刷新可唤醒并读取文件",
                    stopped.distro
                ),
            })
        } else {
            json!({
                "ok": true,
                "path": requested,
                "files": [],
                "truncated": false,
                "wslStopped": true,
                "offline": true,
                "message": format!(
                    "WSL 发行版 {} 当前已停止，暂不自动唤醒；点击刷新可唤醒并浏览目录",
                    stopped.distro
                ),
            })
        });
    }
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (root, path, outside_workspace) = resolve_file_target_with_registered_projects_policy(
            state,
            FileTargetResolveRequest {
                cwd,
                context: &context,
                requested,
                allow_root: !content,
                base: PathBase::WorkspaceRoot,
                authorization: &authorization,
                wake_policy,
            },
        )
        .await?;
        let policy = PathAccessPolicy::for_workspace_request(
            state,
            Some(&context),
            Some(&root),
            &authorization,
        )
        .await;
        let watch = live::FileWatch::start(state, &payload, &root, outside_workspace).await?;
        // 架构级分流：文件检索独立走统一 `WorkspaceIndexService` 内存快照与可取消打分快路径，
        // 不再在每次按键搜索时拉起 `branch_metadata` 与 `populate_directory_branches` 子仓库 Git 子进程。
        if !content && !query.trim().is_empty() {
            let value =
                search_workspace_files_fast(state, &root, &query, include_ignored, &policy).await?;
            return Ok::<_, ApiError>(watch.attach(value));
        }
        let (mut value, root, branch_directory) = policy
            .run_blocking(move || {
                let mut value = if content {
                    project_file_content(&root, &path)?
                } else {
                    project_directory(&root, &path)?
                };
                if content && let Some(obj) = value.as_object_mut() {
                    // OPT-011 隐私边界：由后端权威告知前端当前目标是否位于项目工作区外（含本机任意文件与引擎目录文件），
                    // 防止项目外文件划词被误标为当前工作区相对路径。
                    obj.insert("outsideWorkspace".into(), json!(outside_workspace));
                }
                // 复用 fs_policy::resolve_branch_dir 统一计算文件/目录的 Git 分支解析物理目录。
                let branch_directory =
                    resolve_branch_dir(&root, &path, !content || value["kind"] == "directory");
                Ok::<_, ApiError>((value, root, branch_directory))
            })
            .await
            .map_err(|_| ApiError::new(503, "读取项目文件失败"))??;
        let (git, ()) = tokio::join!(
            branch_metadata(&branch_directory, &authorization),
            populate_directory_branches(&mut value, &root, &authorization),
        );
        value["git"] = git;
        Ok::<_, ApiError>(watch.attach(value))
    })
    .await
    .map_err(|_| ApiError::new(504, "读取项目文件超时，请重试"))??;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    live_revision_payload(result, revision)
}

// 统一校验本机磁盘路径与同一 WSL 发行版 UNC 路径，禁止普通 SMB/网络路径或跨发行版越界。
fn is_allowed_local_or_same_wsl(anchor: &Path, candidate: &Path) -> bool {
    super::canonical_path_is_local(candidate)
        || super::preferences::wsl_distribution(anchor).is_some_and(|distribution| {
            super::preferences::wsl_distribution(candidate)
                .is_some_and(|name| name.eq_ignore_ascii_case(&distribution))
        })
}

fn workspace_root_matches(cwd: &Path, root: &Path) -> bool {
    cwd.starts_with(root) && is_allowed_local_or_same_wsl(cwd, root)
}

// 显式区分相对路径的解析基准：文件树/变更默认基于工作区根（workspace），正文文件引用基于会话当前工作目录（cwd）；
// 两种基准最终都经过同一套 workspace_root / harness_file_roots 边界与符号链接检查，不再依赖前端拼装宿主机绝对路径。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PathBase {
    WorkspaceRoot,
    SessionCwd,
}

/// 校验工作区接口传入的请求路径：非空白、字节长度不超过 16 KiB 且不含 NUL（`\0`）字符。
pub(crate) fn is_valid_requested_path(path: &str) -> bool {
    !path.trim().is_empty() && path.len() <= MAX_REQUESTED_PATH_BYTES && !path.contains('\0')
}

/// 将相对路径列表按给定根目录展开为候选绝对路径集合：
/// 依次收集 `root.join(rel)`、规范根 `canon_root.join(rel)`，并对目标本体做 `canonicalize`
/// （仅当规范目标仍位于 `canon_root` 内时纳入，防止软链接或 `..` 越界逃逸）。
pub(crate) fn expand_contained_relative_paths(root: &Path, rels: &[String], out: &mut Vec<String>) {
    let canon_root = std::fs::canonicalize(root).ok();
    for rel in rels {
        let joined = root.join(rel);
        out.push(joined.to_string_lossy().into_owned());
        if let Some(canon) = &canon_root {
            out.push(canon.join(rel).to_string_lossy().into_owned());
            // 对工作区内软链接文件本体同步做 canonicalize，匹配写入时解析出的真实物理目标路径。
            if let Ok(canon_target) = std::fs::canonicalize(&joined)
                && canon_target.starts_with(canon)
            {
                out.push(canon_target.to_string_lossy().into_owned());
            }
        }
    }
}

/// 校验路径的任意规范组件是否为 `.git`（忽略 ASCII 大小写），用于阻断 `.git` 内部元数据访问。
pub(crate) fn path_has_git_component(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component,
            std::path::Component::Normal(name) if name.eq_ignore_ascii_case(".git")
        )
    })
}

/// 计算工作区预览租约的设备归属摘要键（绑定设备 ID、访问密钥 ID 与令牌哈希）。
pub(crate) fn preview_owner_key(auth: &HarnessAuthorization) -> String {
    elves_core::sha256_hex(&format!(
        "{}:{}:{}",
        auth.device.id, auth.device.key_id, auth.device.token_hash
    ))
}

pub(in crate::workspace) fn parse_path_base(payload: &Value) -> Result<PathBase, ApiError> {
    parse_path_base_value(payload.get("pathBase"))
}

fn parse_path_base_value(value: Option<&Value>) -> Result<PathBase, ApiError> {
    match value {
        None => Ok(PathBase::WorkspaceRoot),
        Some(Value::String(value)) if value == "workspace" => Ok(PathBase::WorkspaceRoot),
        Some(Value::String(value)) if value == "cwd" => Ok(PathBase::SessionCwd),
        Some(_) => Err(ApiError::new(400, "文件路径基准参数无效")),
    }
}

pub(super) fn resolve_relative_against_cwd(cwd: &Path, requested: &str) -> String {
    let path = requested.replace('\\', "/");
    if path.starts_with('/') || path.as_bytes().get(1) == Some(&b':') {
        return path;
    }
    // 保留 .. 交由既有越界规则拒绝，只折叠无害的 . 段。
    let relative = path
        .split('/')
        .filter(|part| *part != ".")
        .collect::<Vec<_>>()
        .join("/");
    let base = strip_verbatim_prefix(cwd, false)
        .to_string_lossy()
        .replace('\\', "/");
    let base = base.trim_end_matches(['/', '\\']);
    if relative.is_empty() {
        base.to_owned()
    } else {
        format!("{base}/{relative}")
    }
}

#[cfg(test)]
async fn resolve_file_target_with_base(
    cwd: PathBuf,
    context: &Value,
    requested: &str,
    allow_root: bool,
    base: PathBase,
    authorization: &HarnessAuthorization,
) -> Result<(PathBuf, String), ApiError> {
    resolve_file_target_with_scope_policy(FileTargetResolveRequest {
        cwd,
        context,
        requested,
        allow_root,
        base,
        authorization,
        wake_policy: crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
        ),
    })
    .await
    .map(|(root, path, _)| (root, path))
}

/// 内部底层解析参数包（避免超长参数列表与 `#[allow]`）。
pub(in crate::workspace) struct FileTargetResolveRequest<'a> {
    cwd: PathBuf,
    context: &'a Value,
    requested: &'a str,
    allow_root: bool,
    base: PathBase,
    authorization: &'a HarnessAuthorization,
    wake_policy: crate::wsl_gateway::WakePolicy,
}

async fn resolve_file_target_with_scope_policy(
    req: FileTargetResolveRequest<'_>,
) -> Result<(PathBuf, String, bool), ApiError> {
    let FileTargetResolveRequest {
        cwd,
        context,
        requested,
        allow_root,
        base,
        authorization,
        wake_policy,
    } = req;
    let effective = match base {
        PathBase::WorkspaceRoot => requested.to_owned(),
        PathBase::SessionCwd => resolve_relative_against_cwd(&cwd, requested),
    };
    let root = resolve_workspace_root_with_policy(cwd, authorization, wake_policy).await?;
    match project_relative_path(&root, &effective, allow_root) {
        Ok(path) => return Ok((root, path, false)),
        // 文件树仍以会话项目为根；仅外部文件引用扩展到所属引擎目录。
        Err(error) if error.status_code() == 403 && !allow_root => {}
        Err(error) => return Err(error),
    }
    let local_desktop = is_local_desktop(authorization);
    // 本机客户端的兜底不依赖引擎目录：引擎目录探测失败（如实例身份变化）时仍可继续查看本机文件；其他设备照常返回错误。
    let roots = match super::preferences::harness_file_roots_with_policy(context, wake_policy).await
    {
        Ok(roots) => roots,
        Err(_) if local_desktop => Vec::new(),
        Err(error) => return Err(error),
    };
    let policy =
        PathAccessPolicy::from_authorization(authorization, Some(context), Some(&root)).await;
    policy
        .run_blocking(move || match harness_file_target(&roots, &effective) {
            Err(error) if local_desktop && error.status_code() == 403 => {
                local_unrestricted_target(&root, &effective).map(|(r, p)| (r, p, true))
            }
            Ok((r, p)) => Ok((r, p, true)),
            Err(error) => Err(error),
        })
        .await
        .map_err(|_| ApiError::new(503, "无法确认会话引擎文件路径"))?
}

/// 跨项目只读单文件兜底校验：当当前工作区与引擎目录均返回 403 且目标为绝对路径时，
/// 先按词法路径前缀/盘符/WSL 发行版预筛选已登记本地项目，再核验目标位于安全边界内（拒绝 `..`、`.git` 与软链接逃逸及指向 `.git` 的软链接），
/// 使所有单文件预览、媒体流、浏览器打开与打开方式入口对跨项目 `@file` 保持同一安全口径。
pub(super) async fn resolve_file_target_with_registered_projects(
    state: &WebState,
    cwd: PathBuf,
    context: &Value,
    requested: &str,
    allow_root: bool,
    base: PathBase,
    authorization: &HarnessAuthorization,
) -> Result<(PathBuf, String, bool), ApiError> {
    resolve_file_target_with_registered_projects_policy(
        state,
        FileTargetResolveRequest {
            cwd,
            context,
            requested,
            allow_root,
            base,
            authorization,
            wake_policy: crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
            ),
        },
    )
    .await
}

pub(in crate::workspace) async fn resolve_file_target_with_registered_projects_policy(
    state: &WebState,
    req: FileTargetResolveRequest<'_>,
) -> Result<(PathBuf, String, bool), ApiError> {
    let requested = req.requested;
    let allow_root = req.allow_root;
    let context = req.context;
    let authorization = req.authorization;
    let wake_policy = req.wake_policy;
    match resolve_file_target_with_scope_policy(req).await {
        Ok(found) => return Ok(found),
        Err(error) if error.status_code() == 403 && !allow_root => {
            let trimmed = requested.trim();
            let unified = trimmed.replace('\\', "/");
            let bytes = unified.as_bytes();
            let is_win_abs = bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && bytes[2] == b'/';
            let is_posix_or_unc = unified.starts_with('/');
            if !is_win_abs && !is_posix_or_unc {
                return Err(error);
            }
            let registered_roots = state.controller.registered_local_project_roots().await;
            let session_wsl_distro = context["wslDistribution"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if let Some((root, rel, _)) = match_registered_project_absolute_target_policy(
                &registered_roots,
                &unified,
                session_wsl_distro.as_deref(),
                authorization,
                wake_policy,
            )
            .await
            {
                return Ok((root, rel, true));
            }
            Err(error)
        }
        Err(error) => Err(error),
    }
}

/// 核验绝对路径是否位于任一已登记本地受信任项目安全边界内（含词法预筛选、规范化与 `.git` 软链接防护），
/// 返回 `(proj_root, rel, canonical_target_without_verbatim)`，供只读文件访问与 Codex `editMessage` 保留跨项目 mention 共用。
pub(super) async fn match_registered_project_absolute_target(
    registered_roots: &[PathBuf],
    unified_requested: &str,
    session_wsl_distro: Option<&str>,
    authorization: &HarnessAuthorization,
) -> Option<(PathBuf, String, PathBuf)> {
    match_registered_project_absolute_target_policy(
        registered_roots,
        unified_requested,
        session_wsl_distro,
        authorization,
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
        ),
    )
    .await
}

async fn match_registered_project_absolute_target_policy(
    registered_roots: &[PathBuf],
    unified_requested: &str,
    session_wsl_distro: Option<&str>,
    authorization: &HarnessAuthorization,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Option<(PathBuf, String, PathBuf)> {
    // 剥离非磁盘根/非 `/` 根的目录尾随 `/`，确保跨项目目录路径（如 `E:/projA/docs/`）经 `project_relative_path` 正常命中，
    // 同时单独项目根 `E:/projA/` 剥尾后因 `rel.is_empty()` 仍按 `allow_root == false` 安全拒绝。
    let trimmed_req = strip_non_root_trailing_slashes(unified_requested);
    for candidate_cwd in registered_roots {
        let Some(mapped) =
            map_cross_project_requested_for_root(trimmed_req, candidate_cwd, session_wsl_distro)
        else {
            continue;
        };
        // 词法预筛选：仅当目标路径与候选项目位于同一盘符或同一 WSL 发行版（或存在祖先/包含可能）时才触发 resolve_workspace_root。
        if !lexically_compatible_root(candidate_cwd, &mapped) {
            continue;
        }
        let Ok(proj_root) =
            resolve_workspace_root_with_policy(candidate_cwd.clone(), authorization, wake_policy)
                .await
        else {
            continue;
        };
        let mapped_for_root =
            match map_cross_project_requested_for_root(trimmed_req, &proj_root, session_wsl_distro)
            {
                Some(v) => v,
                None => continue,
            };
        let proj_root_clone = proj_root.clone();
        let policy =
            PathAccessPolicy::from_authorization(authorization, None, Some(&proj_root)).await;
        let check = policy
            .run_blocking(move || {
                let rel = project_relative_path(&proj_root_clone, &mapped_for_root, false)?;
                if rel.is_empty()
                    || rel.split('/').any(|seg| seg.eq_ignore_ascii_case(".git"))
                {
                    return Err(ApiError::new(403, "不允许访问 .git 内部路径"));
                }
                if path_security::current_policy_denies_lexical_target(&proj_root_clone, &rel) {
                    return Err(ApiError::new(403, "不允许访问受保护的凭据或配置路径"));
                }
                let canon_root = std::fs::canonicalize(&proj_root_clone)
                    .map_err(|_| ApiError::new(404, "项目工作目录不可用"))?;
                let canon_target = std::fs::canonicalize(proj_root_clone.join(&rel))
                    .map_err(|_| ApiError::new(404, "文件不存在"))?;
                if !canon_target.starts_with(&canon_root) {
                    return Err(ApiError::new(403, "符号链接目标超出已登记项目范围"));
                }
                if canon_target
                    .strip_prefix(&canon_root)
                    .ok()
                    .is_none_or(|stripped| {
                        stripped.components().any(|comp| {
                            matches!(comp, std::path::Component::Normal(name) if name.eq_ignore_ascii_case(".git"))
                        })
                    })
                {
                    return Err(ApiError::new(403, "不允许访问 .git 内部元数据路径"));
                }
                if !canonical_target_allowed(&proj_root_clone, &canon_target) {
                    return Err(ApiError::new(403, "不允许访问受保护或超出授权范围的路径"));
                }
                let clean_target = strip_windows_verbatim_prefix(canon_target);
                Ok::<_, ApiError>((proj_root_clone, rel, clean_target))
            })
            .await;
        if let Ok(Ok(found)) = check {
            return Some(found);
        }
    }
    None
}

fn strip_non_root_trailing_slashes(unified: &str) -> &str {
    // 保留单独 `/` 及 Windows 盘符根 `E:/` 的尾随斜杠，仅剥离非根目录（如 `E:/projA/docs/`）的尾随 `/` 或 `\`。
    let trimmed = unified.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "/";
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        // 还原为带单斜杠的盘符根（若原串本身是 `E:/`），保持绝对盘符形态。
        return &unified[..3.min(unified.len())];
    }
    trimmed
}

fn lexically_compatible_root(candidate_root: &Path, mapped_requested: &str) -> bool {
    let root_str = candidate_root.to_string_lossy().replace('\\', "/");
    let req_str = mapped_requested.replace('\\', "/");
    if cfg!(windows) {
        let root_wsl = super::preferences::wsl_distribution(candidate_root);
        let req_lower = req_str.to_ascii_lowercase();
        let req_wsl = if req_lower.starts_with("//wsl.localhost/") {
            req_str["//wsl.localhost/".len()..]
                .split('/')
                .next()
                .map(str::to_owned)
        } else if req_lower.starts_with("//wsl$/") {
            req_str["//wsl$/".len()..]
                .split('/')
                .next()
                .map(str::to_owned)
        } else {
            None
        };
        if root_wsl.is_some() || req_wsl.is_some() {
            return root_wsl
                .as_deref()
                .zip(req_wsl.as_deref())
                .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
        }
        let rb = root_str.as_bytes();
        let qb = req_str.as_bytes();
        if rb.len() >= 2 && rb[1] == b':' && qb.len() >= 2 && qb[1] == b':' {
            return rb[0].eq_ignore_ascii_case(&qb[0]);
        }
        return false;
    }
    root_str.starts_with('/') && req_str.starts_with('/')
}

fn map_cross_project_requested_for_root(
    unified_requested: &str,
    proj_root: &Path,
    session_wsl_distro: Option<&str>,
) -> Option<String> {
    let root_wsl_distro = if cfg!(windows) {
        super::preferences::wsl_distribution(proj_root)
    } else {
        None
    };
    let lower = unified_requested.to_ascii_lowercase();
    // `/mnt/<drive>/...` 映射到 Windows 盘符项目
    if root_wsl_distro.is_none()
        && lower.starts_with("/mnt/")
        && unified_requested.len() > 6
        && unified_requested.as_bytes()[5].is_ascii_alphabetic()
        && unified_requested.as_bytes()[6] == b'/'
    {
        let drive = (unified_requested.as_bytes()[5] as char).to_ascii_uppercase();
        return Some(format!("{drive}:{}", &unified_requested[6..]));
    }
    // Linux `/...` 路径仅当会话所属 WSL 发行版与该 WSL 项目一致时，映射为 Windows WSL UNC 路径
    if cfg!(windows)
        && unified_requested.starts_with('/')
        && !unified_requested.starts_with("//")
        && let Some(proj_distro) = root_wsl_distro.as_deref()
        && session_wsl_distro.is_some_and(|sd| sd.eq_ignore_ascii_case(proj_distro))
    {
        return super::preferences::wsl_path(proj_distro, unified_requested)
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
    }
    Some(unified_requested.to_owned())
}

fn strip_windows_verbatim_prefix(canonical_target: PathBuf) -> PathBuf {
    // Windows `canonicalize` 会附带 `\\?\` / `\\?\UNC\` 前缀；统一转换为常规盘符或 UNC 路径以匹配 Codex mention 与前后端比对。
    canonical_target
        .to_str()
        .and_then(|s| {
            if let Some(unc) = s
                .strip_prefix(r"\\?\UNC\")
                .or_else(|| s.strip_prefix(r"\\?\unc\"))
            {
                return Some(PathBuf::from(format!(r"\\{unc}")));
            }
            s.strip_prefix(r"\\?\")
                .filter(|rest| {
                    let bytes = rest.as_bytes();
                    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
                })
                .map(PathBuf::from)
        })
        .unwrap_or(canonical_target)
}

fn resolve_strict_workspace_target_sync(
    root: &Path,
    canonical_root: &Path,
    relative: &str,
    expected_is_dir: Option<bool>,
) -> Result<PathBuf, ApiError> {
    let normalized = project_relative_path(root, relative, false)?;
    if normalized
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg.eq_ignore_ascii_case(".git"))
    {
        return Err(ApiError::new(403, "引用路径超出当前工作区安全范围"));
    }
    if path_security::current_policy_denies_lexical_target(root, &normalized) {
        return Err(ApiError::new(403, "不允许引用受保护的凭据或配置路径"));
    }
    let candidate = root.join(&normalized);
    let canonical_target = std::fs::canonicalize(&candidate)
        .map_err(|_| ApiError::new(404, "工作区引用目标不存在或无法读取"))?;
    if !canonical_target.starts_with(canonical_root) {
        return Err(ApiError::new(
            403,
            "符号链接目标位于当前工作区外，已拒绝原位引用",
        ));
    }
    if canonical_target
        .strip_prefix(canonical_root)
        .ok()
        .is_none_or(path_has_git_component)
    {
        return Err(ApiError::new(403, "不允许引用 .git 内部元数据路径"));
    }
    if !canonical_target_allowed(root, &canonical_target) {
        return Err(ApiError::new(403, "不允许引用受保护或超出授权范围的路径"));
    }
    let meta = std::fs::metadata(&canonical_target)
        .map_err(|_| ApiError::new(403, "无法读取引用目标属性"))?;
    match expected_is_dir {
        Some(true) => {
            if !meta.is_dir() {
                return Err(ApiError::new(422, "引用目标不是有效目录"));
            }
        }
        Some(false) => {
            if !meta.is_file() {
                return Err(ApiError::new(422, "引用目标不是常规文件"));
            }
        }
        None => {
            if !meta.is_file() && !meta.is_dir() {
                return Err(ApiError::new(422, "引用目标不是常规文件或目录"));
            }
        }
    }
    Ok(strip_windows_verbatim_prefix(canonical_target))
}

/// OPT-011 Codex 原位工作区整文件/目录引用严格解析器：
/// 仅限当前会话项目物理工作区根内部，拒绝任何工作区外软链接/重解析点逃逸、`.git` 内部路径及操作系统特殊文件；
/// 支持按 `allow_dir` 校验常规文件或目录，不回退引擎目录或本机任意文件。
#[allow(dead_code)]
pub(super) async fn resolve_strict_workspace_quote_target(
    cwd: PathBuf,
    relative: &str,
    allow_dir: bool,
    authorization: &HarnessAuthorization,
) -> Result<PathBuf, ApiError> {
    let root = resolve_workspace_root(cwd, authorization).await?;
    let relative = relative.to_owned();
    let policy = PathAccessPolicy::from_authorization(authorization, None, Some(&root)).await;
    policy
        .run_blocking(move || {
            let canonical_root = std::fs::canonicalize(&root)
                .map_err(|_| ApiError::new(404, "当前工作区目录不存在或无法读取"))?;
            resolve_strict_workspace_target_sync(&root, &canonical_root, &relative, Some(allow_dir))
        })
        .await
        .map_err(|_| ApiError::new(503, "校验工作区引用路径失败"))?
}

/// 用户选择方案 A：Codex 工作区提及批量严格解析器（单次 `resolve_workspace_root` + 单次 `run_blocking`）：
/// - `expected_is_dir == None` 时允许常规文件或目录，`Some(true/false)` 严格匹配目录或常规文件；
/// - 全部目标严格校验位于 `canonical_root` 内且不在 `.git` 或当前策略禁区内；单条不存在或越界时静默跳过不阻断整批发送。
pub(super) async fn resolve_strict_workspace_targets_batch(
    cwd: PathBuf,
    items: Vec<(String, Option<bool>)>,
    authorization: &HarnessAuthorization,
) -> Result<Vec<(String, PathBuf)>, ApiError> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let root = resolve_workspace_root(cwd, authorization).await?;
    let policy = PathAccessPolicy::from_authorization(authorization, None, Some(&root)).await;
    policy
        .run_blocking(move || {
            let canonical_root = std::fs::canonicalize(&root)
                .map_err(|_| ApiError::new(404, "当前工作区目录不存在或无法读取"))?;
            let mut resolved = Vec::with_capacity(items.len());
            for (rel, expected_is_dir) in items {
                if let Ok(full_path) = resolve_strict_workspace_target_sync(
                    &root,
                    &canonical_root,
                    &rel,
                    expected_is_dir,
                ) {
                    resolved.push((rel, full_path));
                }
            }
            Ok::<_, ApiError>(resolved)
        })
        .await
        .map_err(|_| ApiError::new(503, "批量校验工作区引用路径失败"))?
}

// 是否为 Elves 本机桌面通道授权：与 `PathAccessPolicy` 共用 `HarnessAuthorization::is_desktop_channel()` 单一真源。
fn is_local_desktop(authorization: &HarnessAuthorization) -> bool {
    authorization.is_desktop_channel()
}

// 用户要求（2026-12-06）：放开「只能查看当前会话项目或所属引擎目录内的文件」限制，Elves 本机客户端可查看本机任意位置的文件。
// 适用条件：仅本机客户端设备（is_local_desktop），且只在路径既不在会话项目内、也不在所属引擎目录内时兜底；
// 网页、PWA、Android 等远程设备仍只能访问项目与所属引擎目录，避免远程设备读到本机凭据（如各 CLI 的 auth.json、settings.json）。
// 必须保留的约束：路径不得含 `..` 段；Windows 上不接受无盘符的 `/...` 写法（会被当成当前盘根目录）；目标必须在本机磁盘或
// 与会话相同的 WSL 发行版内（拒绝 SMB 网络路径与跨发行版）；`.git` 内部路径、设备/管道等特殊文件继续由
// safe_local_path / open_local 统一拒绝，这里不另写一套；不能指定磁盘根目录本身。
// 返回值沿用 (逻辑根, 相对路径)：以目标的父目录为逻辑根、文件名为相对路径，使读取、预览、浏览器打开与 Open in
// 的后续处理与项目内文件完全一致。远程设备的范围规则见 harness_file_target，本函数不改变它。
fn local_unrestricted_target(
    workspace_root: &Path,
    requested: &str,
) -> Result<(PathBuf, String), ApiError> {
    let outside = || ApiError::new(403, "只能查看当前会话项目或所属引擎目录内的文件");
    let path = normalize_requested_path(workspace_root, requested)?;
    // 盘符写法必须是 `X:/...`；`C:config.toml` 这类“当前盘相对路径”不是绝对路径。
    let has_drive = path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && path.as_bytes().get(1) == Some(&b':')
        && path.as_bytes().get(2) == Some(&b'/');
    let rooted = path.starts_with('/');
    if !(has_drive || rooted) || (cfg!(windows) && rooted && !path.starts_with("//")) {
        return Err(outside());
    }
    // 双斜杠开头只可能是 UNC：仅同一 WSL 发行版之外的一律视为网络路径，先于任何磁盘访问拒绝，避免连接远端共享。
    if path.starts_with("//") && super::preferences::wsl_distribution(Path::new(&path)).is_none() {
        return Err(ApiError::new(403, "不预览网络路径或 Git 内部文件"));
    }
    if path.split('/').any(|part| part == "..") {
        return Err(ApiError::new(400, "文件路径无效，不能包含 .. 路径段"));
    }
    let trimmed = path.trim_end_matches('/');
    let Some(split) = trimmed.rfind('/') else {
        return Err(ApiError::new(400, "文件路径无效，不能指定磁盘根目录"));
    };
    let (parent, name) = (&trimmed[..split], &trimmed[split + 1..]);
    if name.is_empty() {
        return Err(ApiError::new(400, "文件路径无效，不能指定磁盘根目录"));
    }
    let root = PathBuf::from(if parent.is_empty() {
        "/".to_owned()
    } else if parent.ends_with(':') {
        format!("{parent}/")
    } else {
        parent.to_owned()
    });
    let canonical = std::fs::canonicalize(&root)
        .map_err(|_| ApiError::new(404, "文件所在目录不存在或无法读取"))?;
    if !canonical.is_dir() || !is_allowed_local_or_same_wsl(workspace_root, &canonical) {
        return Err(ApiError::new(
            403,
            "只能查看本机磁盘或会话所属 WSL 发行版内的文件",
        ));
    }
    safe_local_path(&canonical, name)?;
    Ok((root, name.to_owned()))
}

fn harness_file_target(roots: &[PathBuf], requested: &str) -> Result<(PathBuf, String), ApiError> {
    for root in roots {
        let path = match project_relative_path(root, requested, false) {
            Ok(path) => path,
            Err(error) if error.status_code() == 403 => continue,
            Err(error) => return Err(error),
        };
        let canonical = std::fs::canonicalize(root)
            .map_err(|_| ApiError::new(404, "会话引擎目录不存在或无法读取"))?;
        if !canonical.is_dir() || !is_allowed_local_or_same_wsl(root, &canonical) {
            return Err(ApiError::new(403, "会话引擎目录不可访问"));
        }
        // 用户要求扩展 harness 文件访问并放开符号链接/重解析点预览：允许链接指向本机或同 WSL 真实目标，
        // 仍继续拒绝路径穿越（..）、网络路径与 .git 内部文件；返回匹配到的逻辑根以避免向前端暴露不可二次请求的 canonical 路径。
        safe_local_path(&canonical, &path)?;
        return Ok((root.to_path_buf(), path));
    }
    Err(ApiError::new(
        403,
        "只能查看当前会话项目或所属引擎目录内的文件",
    ))
}

async fn branch_metadata(root: &Path, authorization: &HarnessAuthorization) -> Value {
    let result = async {
        let branch = git(
            root,
            &["symbolic-ref", "--quiet", "--short", "HEAD"],
            16 * 1024,
            authorization,
        )
        .await?;
        if branch.truncated {
            return Err(ApiError::new(503, "Git 分支名称超过读取上限"));
        }
        if is_dubious_ownership_error(&branch) {
            return Err(ApiError::new(
                503,
                "Git 因目录所有权校验拒绝读取，请在 Git 全局配置中添加 safe.directory",
            ));
        }
        if branch.success {
            let name = String::from_utf8(branch.bytes)
                .map_err(|_| ApiError::new(422, "Git 分支名称编码无法识别"))?;
            let name = name.trim_end_matches(['\r', '\n']);
            if name.is_empty() || name.chars().any(char::is_control) {
                return Err(ApiError::new(503, "Git 分支名称无效"));
            }
            // symbolic-ref 也支持尚未产生首次提交的分支，不能将这类仓库误判为非 Git 目录。
            return Ok(json!({"branch": name, "detachedHead": null}));
        }
        let head = git(
            root,
            &["rev-parse", "--verify", "--quiet", "HEAD"],
            256,
            authorization,
        )
        .await?;
        if head.truncated {
            return Err(ApiError::new(503, "Git HEAD 超过读取上限"));
        }
        if is_dubious_ownership_error(&head) {
            return Err(ApiError::new(
                503,
                "Git 因目录所有权校验拒绝读取，请在 Git 全局配置中添加 safe.directory",
            ));
        }
        let success = head.success;
        let head = String::from_utf8_lossy(&head.bytes).trim().to_owned();
        if success && !valid_oid(&head) {
            return Err(ApiError::new(503, "Git HEAD 无效"));
        }
        Ok::<_, ApiError>(json!({
            "branch": null,
            "detachedHead": success.then_some(head),
        }))
    }
    .await;
    // 分支是补充展示信息，读取失败不能破坏原有文件和变更能力；外层仍须重新核对授权。
    result.unwrap_or_else(|_| json!({"branch": null, "detachedHead": null, "unavailable": true}))
}

async fn populate_directory_branches(
    value: &mut Value,
    root: &Path,
    authorization: &HarnessAuthorization,
) {
    let Some(files) = value.get_mut("files").and_then(Value::as_array_mut) else {
        return;
    };
    let mut paths = Vec::new();
    for (index, file) in files.iter_mut().enumerate() {
        if !file.get("repository").is_some_and(Value::is_object) {
            continue;
        }
        file["repository"]["git"] = json!({"unavailable": true});
        if paths.len() < MAX_REPOSITORIES
            && let Some(path) = file.get("path").and_then(Value::as_str)
        {
            paths.push((index, path.to_owned()));
        }
    }
    // 用户要求每个仓库行显示自己的分支，分支变化也必须进入目录 revision。
    // 复用 256 仓库上限、4 个并发及 GIT_TIMEOUT 共享预算；失败仅影响标签，不阻断文件列表。
    let deadline = tokio::time::Instant::now() + GIT_TIMEOUT;
    let reads = paths.into_iter().map(|(index, path)| async move {
        let result = tokio::time::timeout_at(deadline, async {
            if tokio::time::Instant::now() >= deadline {
                return Err(ApiError::new(504, "仓库分支读取超时"));
            }
            // 复用目录边界与独立仓库校验，避免仓库被删除后借用父仓库的分支。
            let repository = repository_in_workspace(root, &path, authorization).await?;
            Ok::<_, ApiError>(branch_metadata(&repository.root, authorization).await)
        })
        .await;
        let git = match result {
            Ok(Ok(git)) => git,
            _ => json!({"unavailable": true}),
        };
        (index, git)
    });
    let mut reads = stream::iter(reads).buffered(4);
    while let Some((index, git)) = reads.next().await {
        files[index]["repository"]["git"] = git;
    }
}

// 将 \\wsl$\<发行版>\... 形式的 WSL UNC 路径换算为同一发行版内的显示路径。
fn wsl_unc_display(candidate: &str, distribution: &str) -> Result<String, ApiError> {
    let linux = format!(
        "/{}",
        candidate
            .trim_start_matches('/')
            .split('/')
            .skip(2)
            .collect::<Vec<_>>()
            .join("/")
    );
    let wsl = super::preferences::wsl_path(distribution, &linux)?;
    Ok(strip_verbatim_prefix(&wsl, false)
        .to_string_lossy()
        .replace('\\', "/"))
}

// 把客户端提交的路径归一化为统一的显示写法（正斜杠、去掉 \\?\ 前缀，并按 root 所在环境换算 /mnt/<盘符> 与 WSL UNC）。
// 只做写法归一，不做范围判断；范围由 project_relative_path / local_unrestricted_target 各自负责。
fn normalize_requested_path(root: &Path, requested: &str) -> Result<String, ApiError> {
    let mut path = requested.replace('\\', "/");
    if path.starts_with("//?/") {
        path = path[4..].to_owned();
        if let Some(unc) = path.strip_prefix("UNC/") {
            path = format!("//{unc}");
        }
    }
    if path.starts_with('/') && path.as_bytes().get(2) == Some(&b':') {
        path.remove(0);
    }
    // 用户要求 Linux 文件引用、/mnt/<盘符> 和 WSL UNC 都识别为同一项目；最终仍做完整根目录和路径穿越校验。
    if cfg!(windows) && path.starts_with('/') && !path.starts_with("//") {
        if let Some(distribution) = super::preferences::wsl_distribution(root) {
            let wsl = super::preferences::wsl_path(&distribution, &path)?;
            path = strip_verbatim_prefix(&wsl, false)
                .to_string_lossy()
                .replace('\\', "/");
        } else if path.starts_with("/mnt/")
            && path.as_bytes().get(5).is_some_and(u8::is_ascii_alphabetic)
            && path.as_bytes().get(6) == Some(&b'/')
        {
            path = format!("{}:/{}", &path[5..6], &path[7..]);
        }
    }
    if cfg!(windows)
        && let Some(distribution) = super::preferences::wsl_distribution(root)
        && let Some(request_distribution) = super::preferences::wsl_distribution(Path::new(&path))
        && distribution.eq_ignore_ascii_case(&request_distribution)
    {
        path = wsl_unc_display(&path, &distribution)?;
    }
    Ok(path)
}

fn project_relative_path(
    root: &Path,
    requested: &str,
    allow_root: bool,
) -> Result<String, ApiError> {
    let mut path = normalize_requested_path(root, requested)?;
    let mut root_name = strip_verbatim_prefix(root, false)
        .to_string_lossy()
        .replace('\\', "/");
    // 同步归一化 \\wsl$\<distro>\... 与大小写不同的 WSL UNC 根，避免同发行版根目录前缀比较失配误返 403。
    if cfg!(windows)
        && let Some(distribution) = super::preferences::wsl_distribution(root)
    {
        root_name = wsl_unc_display(&root_name, &distribution)?;
    }
    let absolute = path.starts_with('/') || path.as_bytes().get(1) == Some(&b':');
    if absolute {
        let equal = |left: &str, right: &str| {
            if cfg!(windows) && super::preferences::wsl_distribution(root).is_none() {
                left.eq_ignore_ascii_case(right)
            } else {
                left == right
            }
        };
        if equal(&path, &root_name) {
            path.clear();
        } else if root_name.ends_with('/')
            && path
                .get(..root_name.len())
                .is_some_and(|prefix| equal(prefix, &root_name))
        {
            // 盘符根目录（E:/）、Unix 根目录（/）与 WSL 根目录已带尾斜杠，不再额外要求下一个字符为 '/'。
            path = path[root_name.len()..].to_owned();
        } else if !root_name.ends_with('/')
            && path
                .get(..root_name.len())
                .is_some_and(|prefix| equal(prefix, &root_name))
            && path.as_bytes().get(root_name.len()) == Some(&b'/')
        {
            path = path[root_name.len() + 1..].to_owned();
        } else {
            return Err(ApiError::new(403, "只能查看当前会话项目内的文件"));
        }
    }
    while path.starts_with("./") {
        path = path[2..].to_owned();
    }
    if allow_root && path.is_empty() {
        return Ok(path);
    }
    if !safe_relative_path(&path) {
        return Err(ApiError::new(400, "文件路径无效，不能越出当前项目"));
    }
    Ok(path)
}

fn project_directory(root: &Path, relative: &str) -> Result<Value, ApiError> {
    let active_policy = path_security::current_thread_policy();
    if !active_policy.is_desktop() && active_policy.denies_lexical_path(root) {
        return Err(ApiError::new(403, "不允许访问受保护的目录"));
    }
    let path = if relative.is_empty() {
        root.to_owned()
    } else {
        safe_local_path(root, relative)?
    };
    let dir_canon = std::fs::canonicalize(&path).ok();
    let entries =
        std::fs::read_dir(&path).map_err(|_| ApiError::new(404, "目录不存在或无法读取"))?;
    let mut files = Vec::new();
    let mut truncated = false;
    for entry in entries {
        let entry = entry.map_err(|_| ApiError::new(403, "无法读取目录内容"))?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let child = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if !safe_relative_path(&child) {
            continue;
        }
        if path_security::current_policy_denies_lexical_target(root, &child) {
            continue;
        }
        if files.len() == MAX_FILES {
            truncated = true;
            break;
        }
        let entry_path = entry.path();
        let target = classify_entry(root, &entry_path, false)
            .map_err(|_| ApiError::new(409, "目录内容已更新，请重新打开"))?;
        let (kind, size, is_symlink_entry) = match target {
            EntryTarget::Directory { is_symlink, .. } => ("directory", None, is_symlink),
            EntryTarget::File { size, is_symlink } => ("file", Some(size), is_symlink),
            EntryTarget::Unsupported => ("unsupported", None, false),
        };
        // 浏览符号链接/目录联接内部时，常规子文件/子目录须按真实物理目录 `dir_canon.join(&name)` 复核访问策略，
        // 防止 `alias_claude -> ~/.claude` 等链接目录在远程文件树与目录预览中暴露受保护凭据子项。
        if !is_symlink_entry
            && matches!(
                target,
                EntryTarget::File { .. } | EntryTarget::Directory { .. }
            )
            && dir_canon
                .as_ref()
                .is_none_or(|dir| !active_policy.allows_canonical(root, &dir.join(&name)))
        {
            continue;
        }
        let mut file = json!({"name": name, "path": child, "kind": kind, "size": size});
        // 普通文件夹继续显示“文件夹”；.git 目录或文件才表示独立仓库，符号链接/目录联接不参与子仓库识别。
        if kind == "directory" && !is_symlink_entry && has_repository_marker(&entry_path) {
            file["repository"] = json!({"name": name});
        }
        files.push(file);
    }
    // 复核目录解析目标未在读取期间被替换为网络路径或 .git 内部目录。
    if !relative.is_empty() {
        safe_local_path(root, relative)?;
    }
    let root_text = strip_verbatim_prefix(root, false)
        .to_string_lossy()
        .replace('\\', "/");
    Ok(json!({"ok": true, "root": root_text, "path": relative,
        "files": files, "truncated": truncated}))
}

pub(super) fn project_directory_preview(
    root: &Path,
    relative: &str,
) -> Result<Option<Value>, ApiError> {
    let resolved = safe_local_path(root, relative)?;
    match std::fs::metadata(&resolved) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Ok(None),
    }
    let listing = project_directory(root, relative)?;
    let files = listing["files"].clone();
    let count = files.as_array().map_or(0, Vec::len);
    let truncated = listing["truncated"].as_bool().unwrap_or(false);
    let root_display = listing["root"].clone();
    let version_payload = json!({
        "root": &root_display,
        "path": relative,
        "files": &files,
        "truncated": truncated,
    });
    let file_version = format!(
        "{:x}",
        Sha256::digest(version_payload.to_string().as_bytes())
    );
    Ok(Some(json!({
        "ok": true,
        "root": root_display,
        "path": relative,
        "kind": "directory",
        "size": 0,
        "format": "目录",
        "fileVersion": file_version,
        "files": files,
        "count": count,
        "truncated": truncated,
    })))
}

async fn search_workspace_files_fast(
    state: &WebState,
    root: &Path,
    query: &str,
    include_ignored: bool,
    policy: &PathAccessPolicy,
) -> Result<Value, ApiError> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let _cancel_guard = CancelGuard(cancelled.clone());
    let changes_reg = state.controller.workspace.changes();
    let snapshot = state
        .controller
        .workspace
        .path_index()
        .get_or_build(
            root,
            index_service::IndexScanLimits::production(),
            SEARCH_TIMEOUT,
            cancelled.clone(),
            || changes_reg.current_topology(root),
        )
        .await?;
    let hot_changes = changes_reg
        .hot_change_statuses(root, policy.is_desktop())
        .await;
    let cached_git_status = if hot_changes.is_none() {
        let topo = changes_reg.current_topology(root).await;
        state
            .controller
            .workspace
            .path_index()
            .peek_fresh_git_status(root, topo)
    } else {
        None
    };
    let root_buf = root.to_path_buf();
    let query_owned = query.to_owned();
    let rank_cancelled = cancelled.clone();
    policy
        .run_blocking(move || {
            format_project_search_from_snapshot(
                &root_buf,
                &query_owned,
                include_ignored,
                &snapshot,
                hot_changes.as_ref(),
                cached_git_status.as_ref(),
                Some(&rank_cancelled),
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "搜索项目文件失败"))?
}

#[cfg(test)]
fn project_search(root: &Path, query: &str) -> Result<Value, ApiError> {
    let cancelled = AtomicBool::new(false);
    let build = index_service::scan_workspace_snapshot(
        root,
        index_service::IndexScanLimits::production(),
        &cancelled,
        Instant::now() + SEARCH_TIMEOUT,
    )?;
    let snapshot = index_service::WorkspaceSnapshot::from_build(build, None);
    format_project_search_from_snapshot(root, query, false, &snapshot, None, None, None)
}

/// 单次索引检索期间的路径可见性校验器（供文件面板搜索与 `@` 提及检索共用）：
/// - 构造时预判工作区根自身是否命中远程敏感禁区（如会话 cwd 直接位于 `~/.ssh` / `~/.elves`），禁止枚举敏感根；
/// - 常规条目在非敏感名热路径直接零 I/O 放行，命中潜在敏感文件名时走词法禁区校验；
/// - 穿过符号链接/重解析点的条目（`is_symlink() == true`）一律核验真实物理路径；非叶子链接的常规子文件按父目录记忆化 `canonicalize`，避免大型链接目录下重复系统调用。
pub(super) struct WorkspaceIndexEntryFilter<'a> {
    root: &'a Path,
    policy: &'a PathAccessPolicy,
    root_denied: bool,
    root_overlaps_state_dir: bool,
    parent_canon_cache: HashMap<String, Option<PathBuf>>,
}

impl<'a> WorkspaceIndexEntryFilter<'a> {
    pub(super) fn new(root: &'a Path, policy: &'a PathAccessPolicy) -> Self {
        let root_denied = !policy.is_desktop() && policy.denies_lexical_path(root);
        let root_overlaps_state_dir = policy.root_overlaps_state_dir(root);
        Self {
            root,
            policy,
            root_denied,
            root_overlaps_state_dir,
            parent_canon_cache: HashMap::new(),
        }
    }

    pub(super) fn is_allowed(&mut self, entry: &index_service::IndexedPathEntry) -> bool {
        if self.root_denied {
            return false;
        }
        let rel = entry.path();
        if (self.root_overlaps_state_dir || is_potentially_sensitive_relative(rel))
            && self.policy.denies_lexical_target(self.root, rel)
        {
            return false;
        }
        if entry.is_symlink() || (!self.policy.is_desktop() && !entry.is_within_workspace()) {
            if !entry.is_leaf_symlink()
                && let Some((parent_rel, file_name)) = rel.rsplit_once('/')
            {
                let parent_canon = self
                    .parent_canon_cache
                    .entry(parent_rel.to_owned())
                    .or_insert_with(|| std::fs::canonicalize(self.root.join(parent_rel)).ok());
                return parent_canon.as_ref().is_some_and(|dir| {
                    self.policy
                        .allows_canonical(self.root, &dir.join(file_name))
                });
            }
            return std::fs::canonicalize(self.root.join(rel))
                .is_ok_and(|canon| self.policy.allows_canonical(self.root, &canon));
        }
        true
    }
}

fn format_project_search_from_snapshot(
    root: &Path,
    raw_query: &str,
    include_ignored: bool,
    snapshot: &index_service::WorkspaceSnapshot,
    hot_changes: Option<&HashMap<String, String>>,
    cached_git_status: Option<&index_service::CachedGitStatusSnapshot>,
    cancelled: Option<&AtomicBool>,
) -> Result<Value, ApiError> {
    let query_display = index_service::fold_lowercase(raw_query.trim());
    let active_policy = path_security::current_thread_policy();
    let mut entry_filter = WorkspaceIndexEntryFilter::new(root, &active_policy);
    let outcome = index_service::rank_entries(
        &snapshot.entries,
        index_service::RankSearchParams {
            consumer: index_service::SearchConsumer::FilesPanel,
            query: raw_query,
            limit: MAX_FILES,
            include_ignored,
            is_changed: |path| {
                hot_changes.is_some_and(|map| map.contains_key(path))
                    || cached_git_status.is_some_and(|cached| cached.contains_changed_path(path))
            },
            is_allowed: |entry| entry_filter.is_allowed(entry),
            cancelled,
        },
    );
    if outcome.cancelled {
        return Err(ApiError::new(503, "工作区文件检索已取消，请稍后重试"));
    }
    let effective_ignored = include_ignored || outcome.auto_included_ignored;
    // P1-1 修复：`truncated` 仅表达「当前搜索匹配数超过 2000 条展示上限」；
    // 背景忽略目录（如大体积 temp/）自身的扫描上限通过独立 `indexTruncated` 暴露，绝不在仅命中 1 条文件时误报 2000 项截断。
    let truncated = outcome.total_matches > MAX_FILES;
    let index_truncated = snapshot.truncated_for(effective_ignored);
    let mut files = Vec::with_capacity(outcome.indices.len());
    for idx in outcome.indices {
        let entry = &snapshot.entries[idx];
        let mut item = serde_json::Map::with_capacity(5);
        item.insert("name".into(), json!(entry.name()));
        item.insert("path".into(), json!(entry.path()));
        item.insert(
            "kind".into(),
            json!(if entry.is_dir() { "directory" } else { "file" }),
        );
        if !entry.is_dir() {
            item.insert("size".into(), json!(entry.size()));
        }
        if entry.is_ignored() {
            item.insert("ignored".into(), json!(true));
        }
        files.push(Value::Object(item));
    }
    Ok(json!({
        "ok": true,
        "root": strip_verbatim_prefix(root, false).to_string_lossy().replace('\\', "/"),
        "path": "",
        "query": query_display,
        "files": files,
        "truncated": truncated,
        "indexTruncated": index_truncated,
        "includeIgnored": include_ignored,
        "autoIncludedIgnored": outcome.auto_included_ignored,
        "ignoredMatchCount": outcome.ignored_match_count,
    }))
}

fn project_file_content(root: &Path, path: &str) -> Result<Value, ApiError> {
    // 用户要求直接预览目录路径时返回目录列表（含符号链接目录），与文件预览接口保持一致。
    if let Some(directory) = project_directory_preview(root, path)? {
        return Ok(directory);
    }
    let log = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("log"));
    let side = read_local_with_prefix(root, path, log)?;
    file_content_from_side(root, path, log, side)
}

fn file_content_from_side(
    root: &Path,
    path: &str,
    log: bool,
    side: Side,
) -> Result<Value, ApiError> {
    if !side.exists() {
        return Err(ApiError::new(404, "文件不存在或已被删除"));
    }
    let side_truncated = side.is_truncated();
    let bytes = side.bytes();
    let root_text = strip_verbatim_prefix(root, false)
        .to_string_lossy()
        .replace('\\', "/");
    let mut result = json!({"ok": true, "root": root_text, "path": path,
        "size": side.size, "kind": "unsupported", "truncated": side_truncated});
    if side.is_unsupported() {
        result["message"] = json!("设备、管道等操作系统特殊文件不提供内容预览");
    } else if log {
        // 用户要求 .log 可读取预览：沿用目录边界和 4 MiB 读取上限，大日志仅取前缀，
        // 兼容 UTF-8 与带 BOM 的 UTF-16；不能仅因日志扩展名就把二进制强制当正文。
        if let Some(text) = log_preview_text(bytes, side_truncated) {
            let mut end = text.len().min(MAX_TEXT_BYTES);
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            let truncated = side_truncated || end < text.len();
            result["kind"] = json!("text");
            result["text"] = json!(&text[..end]);
            result["truncated"] = json!(truncated);
            if truncated {
                result["message"] = json!("日志较大，仅显示前 4 MiB 内容");
            }
        } else {
            result["kind"] = json!("binary");
            result["message"] =
                json!("日志内容无法按文本读取，请使用 UTF-8 或带 BOM 的 UTF-16 编码");
        }
    } else if side_truncated {
        result["message"] = json!("文件超过 4 MiB，暂不提供内容预览");
    } else if let Some(mime) = raster_mime(bytes) {
        result["kind"] = json!("image");
        result["mime"] = json!(mime);
        result["dataUrl"] = json!(format!("data:{mime};base64,{}", STANDARD.encode(bytes)));
    } else if let Some(svg) = svg_preview_bytes(path, bytes) {
        result["kind"] = json!("image");
        result["mime"] = json!("image/svg+xml");
        result["dataUrl"] = json!(format!(
            "data:image/svg+xml;base64,{}",
            STANDARD.encode(svg)
        ));
    } else if is_svg_path(path) {
        result["message"] = json!("SVG 包含不安全内容，暂不提供预览");
    } else if raster_extension(path) {
        result["message"] = json!("文件内容不是受支持的 PNG、JPEG、GIF、WebP 或 ICO 图片");
    } else if let Some(preview) = super::document_preview::preview(path, bytes) {
        // 用户要求表格、文档可在线读取；复用相同的目录边界、4 MiB 限额和授权复核，不上传第三方。
        for (key, value) in preview.as_object().expect("document preview object") {
            result[key] = value.clone();
        }
    } else if is_text(bytes) {
        let text = std::str::from_utf8(bytes).expect("validated UTF-8");
        let mut end = text.len().min(MAX_TEXT_BYTES);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        result["kind"] = json!("text");
        result["text"] = json!(&text[..end]);
        result["truncated"] = json!(end < text.len());
        if end < text.len() {
            result["message"] = json!("文件较大，仅显示前 4 MiB 内容");
        }
    } else {
        result["kind"] = json!("binary");
        result["message"] = json!("此文件为二进制格式，暂不支持内容预览");
    }
    Ok(result)
}

fn log_preview_text(bytes: &[u8], truncated: bool) -> Option<String> {
    let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little_endian = bytes[0] == 0xff;
        let source = &bytes[2..];
        if source.len() % 2 != 0 && !truncated {
            return None;
        }
        let mut units: Vec<u16> = source
            .chunks_exact(2)
            .map(|pair| {
                if little_endian {
                    u16::from_le_bytes([pair[0], pair[1]])
                } else {
                    u16::from_be_bytes([pair[0], pair[1]])
                }
            })
            .collect();
        // 有界读取可能切在代理对中间，只允许丢弃截断前缀末尾的不完整字符。
        if truncated
            && units
                .last()
                .is_some_and(|unit| (0xd800..=0xdbff).contains(unit))
        {
            units.pop();
        }
        String::from_utf16(&units).ok()?
    } else {
        let source = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        let text = match std::str::from_utf8(source) {
            Ok(text) => text,
            Err(error) if truncated && error.error_len().is_none() => {
                std::str::from_utf8(&source[..error.valid_up_to()]).ok()?
            }
            Err(_) => return None,
        };
        text.to_owned()
    };
    (!text.contains('\0')).then_some(text)
}

fn no_store(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

fn requested_revision(payload: &Value) -> Result<Option<&str>, ApiError> {
    match payload.get("ifRevision") {
        None => Ok(None),
        Some(Value::String(revision))
            if revision.len() == 64
                && revision
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')) =>
        {
            Ok(Some(revision))
        }
        Some(_) => Err(ApiError::new(
            400,
            "ifRevision 必须是 64 位小写十六进制 SHA-256 版本",
        )),
    }
}

fn revision_payload(mut payload: Value, if_revision: Option<&str>) -> Result<Value, ApiError> {
    let object = payload
        .as_object_mut()
        .ok_or_else(|| ApiError::new(503, "变更响应格式无效"))?;
    // A revision describes the complete visible response, including its root,
    // diff text and image data URLs. Never hash a previous revision into itself.
    object.remove("revision");
    let root = object
        .get("root")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(503, "变更响应缺少仓库目录"))?
        .to_owned();
    let bytes =
        serde_json::to_vec(&payload).map_err(|_| ApiError::new(503, "无法生成变更内容版本"))?;
    let revision = format!("{:x}", Sha256::digest(bytes));
    if if_revision == Some(revision.as_str()) {
        return Ok(json!({
            "ok": true,
            "notModified": true,
            "revision": revision,
            "root": root,
        }));
    }
    payload["revision"] = json!(revision);
    Ok(payload)
}

/// 组装本机/WSL 会话的工作区上下文响应（Claude 与 Antigravity 共用唯一实现）。
/// 本机实例不返回空串 `wslDistribution` / `wslUser`，避免上层文件浏览误走 `preferences::wsl_path("")`。
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_local_session_workspace_context(
    thread_id: &str,
    backend: &str,
    instance_id: &str,
    cwd: &str,
    linux_cwd: &str,
    is_local: bool,
    distribution: &str,
    user: &str,
    project_id: Option<&Value>,
) -> Value {
    let wsl_distribution = if is_local {
        Value::Null
    } else {
        json!(distribution)
    };
    let wsl_user = if is_local { Value::Null } else { json!(user) };
    match project_id {
        Some(project_id) => json!({
            "ok": true,
            "threadId": thread_id,
            "hostId": "local",
            "backend": backend,
            "instanceId": instance_id,
            "cwd": cwd,
            "linuxCwd": linux_cwd,
            "wslDistribution": wsl_distribution,
            "wslUser": wsl_user,
            "projectId": project_id,
        }),
        None => json!({
            "ok": true,
            "threadId": thread_id,
            "cwd": cwd,
            "linuxCwd": linux_cwd,
            "wslDistribution": wsl_distribution,
            "wslUser": wsl_user,
            "instanceId": instance_id,
            "hostId": "local",
            "backend": backend,
        }),
    }
}

mod git;
pub(crate) use git::resolve_workspace_root;
use git::*;
mod preview_media;
use preview_media::*;

mod mention_index;
pub(super) use mention_index::*;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod expand_contained_relative_paths_tests {
    use super::expand_contained_relative_paths;

    #[test]
    fn expand_contained_relative_paths_collects_contained_and_rejects_escaped_targets() {
        let outer = tempfile::tempdir().unwrap();
        let root = outer.path().join("workspace");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let inside = root.join("sub").join("inside.txt");
        let outside = outer.path().join("outside.txt");
        std::fs::write(&inside, b"ok").unwrap();
        std::fs::write(&outside, b"secret").unwrap();

        let canon_root = std::fs::canonicalize(&root).unwrap();
        let canon_inside = std::fs::canonicalize(&inside).unwrap();
        for (rel, expected_len, expect_canon_inside) in [
            ("sub/inside.txt", 3usize, true),
            ("../outside.txt", 2usize, false),
            ("sub/missing.txt", 2usize, false),
        ] {
            let mut out = Vec::new();
            expand_contained_relative_paths(&root, &[rel.to_owned()], &mut out);
            assert_eq!(out.len(), expected_len, "rel={rel}, out={out:?}");
            assert_eq!(out[0], root.join(rel).to_string_lossy().into_owned());
            assert_eq!(out[1], canon_root.join(rel).to_string_lossy().into_owned());
            if expect_canon_inside {
                assert_eq!(out[2], canon_inside.to_string_lossy().into_owned());
            }
        }

        let missing_root = outer.path().join("missing-root");
        let mut out = Vec::new();
        expand_contained_relative_paths(&missing_root, &["a.txt".to_owned()], &mut out);
        assert_eq!(
            out,
            vec![missing_root.join("a.txt").to_string_lossy().into_owned()]
        );
    }
}
